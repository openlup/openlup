-- Call under the subscription lock. In READ COMMITTED this query sees
-- earlier writers that committed during the lock wait. Compare with the
-- transaction clock, also used by the created_at defaults.
CREATE FUNCTION public.subscription_assert_pause_request_clock(p_subscription_id uuid, p_requested_at timestamptz)
RETURNS void
LANGUAGE plpgsql VOLATILE
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NOT isfinite(p_requested_at) THEN
    RAISE EXCEPTION 'subscription_command_invalid_input' USING ERRCODE = '22023';
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.subscription_pause_windows w
    WHERE w.subscription_id = p_subscription_id
      AND isfinite(w.starts_at) AND isfinite(w.created_at) AND w.starts_at <= now()
      AND (w.starts_at, w.created_at) > (p_requested_at, now())
  ) OR EXISTS (
    SELECT 1 FROM public.subscription_events e
    WHERE e.subscription_id = p_subscription_id
      AND e.event_type IN (
        'subscription.customer_self_service.pause',
        'subscription.customer_self_service.resume',
        'subscription.customer_self_service.cancel',
        'subscription.customer_self_service.reactivate',
        'subscription.customer_self_service.set_pause_resume_date',
        'subscription.system.auto_resume',
        'dunning_ladder_exhausted',
        'subscription.paused'
      )
      AND isfinite(e.occurred_at) AND isfinite(e.created_at) AND e.occurred_at <= now()
      AND (e.occurred_at, e.created_at) > (p_requested_at, now())
  ) THEN
    RAISE EXCEPTION 'subscription_command_stale_request_clock' USING ERRCODE = '22023';
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION public.subscription_assert_pause_request_clock(uuid,timestamptz) FROM PUBLIC;

DO $$ BEGIN
 IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='service_role') THEN
  EXECUTE 'GRANT EXECUTE ON FUNCTION public.subscription_assert_pause_request_clock(uuid,timestamptz) TO service_role';
 END IF;
END; $$;

CREATE OR REPLACE FUNCTION public.subscription_pause_close_recovery(
 p_client_id uuid,p_key text,p_subscription_id uuid,p_requested_at timestamptz
) RETURNS void LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE s public.subscriptions; closed_ids uuid[];
BEGIN
 -- Invalid transitions and completed replays are answered by the caller.
 IF p_key IS NULL OR char_length(btrim(p_key))<8 THEN RETURN; END IF;
 SELECT * INTO s FROM public.subscriptions WHERE id=p_subscription_id AND client_id=p_client_id FOR UPDATE;
 IF NOT FOUND OR s.status<>'active' OR EXISTS(SELECT 1 FROM public.subscription_events
   WHERE subscription_id=s.id AND idempotency_key=p_key) THEN RETURN; END IF;
 PERFORM public.subscription_assert_pause_request_clock(s.id,p_requested_at);
 WITH closed AS (UPDATE public.subscription_dunning_cases SET status='paused',next_retry_at=NULL,updated_at=p_requested_at
  WHERE subscription_id=s.id AND status='open' RETURNING id)
 SELECT coalesce(array_agg(id),ARRAY[]::uuid[]) INTO closed_ids FROM closed;
 UPDATE public.commerce_checkout_recovery_tokens token SET revoked_at=p_requested_at
  WHERE token.revoked_at IS NULL AND token.order_id IN (SELECT orders.id FROM public.commerce_orders orders
   JOIN public.subscription_dunning_cases cases ON cases.cycle_id=orders.subscription_cycle_id WHERE cases.id=ANY(closed_ids));
 UPDATE public.subscription_dunning_notifications SET status='skipped',error='subscription_paused',recovery_url_path=NULL,updated_at=p_requested_at
  WHERE case_id=ANY(closed_ids) AND status='queued';
 PERFORM public.subscription_terminalize_unpaid_artifacts(s.id,p_requested_at,'subscription_paused','skipped');
END;
$$;

CREATE OR REPLACE FUNCTION public.subscription_apply_lifecycle_action(
  p_client_id uuid,
  p_idempotency_key text,
  p_subscription_id uuid,
  p_action text,
  p_payload jsonb,
  p_requested_at timestamptz,
  p_terms jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_subscription public.subscriptions%ROWTYPE;
  v_existing public.subscription_events%ROWTYPE;
  v_payload jsonb := COALESCE(p_payload, '{}'::jsonb);
  v_reason text := NULLIF(v_payload->>'reason', '');
  v_preset text := COALESCE(NULLIF(v_payload->>'pausePreset', ''), 'indefinite');
  v_outcome text;
  v_event_id uuid;
  v_target timestamptz;
  v_ends_at timestamptz;
  v_reschedule_tz text;
  term_key text;
  v_prior_at_pause_start jsonb;
BEGIN
  IF p_action IS NULL OR p_action NOT IN
    ('pause', 'resume', 'skip_next_cycle', 'slide_next_cycle', 'cancel')
  THEN
    RAISE EXCEPTION 'subscription_lifecycle_unsupported_action' USING ERRCODE = '22023';
  END IF;

  -- Long enough that a caller cannot reach it by accident: an idempotency key short enough
  -- to collide is worse than no key, because it silently suppresses a real second request.
  IF p_idempotency_key IS NULL OR char_length(btrim(p_idempotency_key)) < 8 THEN
    RAISE EXCEPTION 'subscription_lifecycle_invalid_idempotency_key' USING ERRCODE = '22023';
  END IF;

  IF p_client_id IS NULL
    OR NOT EXISTS (SELECT 1 FROM public.clients client WHERE client.id = p_client_id)
  THEN
    RAISE EXCEPTION 'subscription_lifecycle_not_found' USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_subscription
    FROM public.subscriptions
   WHERE id = p_subscription_id
     AND client_id = p_client_id
   FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'subscription_lifecycle_forbidden' USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_existing
    FROM public.subscription_events
   WHERE subscription_id = p_subscription_id
     AND idempotency_key = p_idempotency_key;

  IF FOUND THEN
    v_outcome := 'replayed';
    v_event_id := v_existing.id;
  ELSE
  IF p_terms IS NULL OR jsonb_typeof(p_terms) IS DISTINCT FROM 'object'
    OR p_terms - ARRAY['pauseDays','pauseMonths','slideMinDays','slideMaxDays','orderNowDelayMinutes','reactivateDelayDays'] <> '{}'::jsonb
    OR NOT (p_terms ?& ARRAY['pauseDays','pauseMonths','slideMinDays','slideMaxDays','orderNowDelayMinutes','reactivateDelayDays']) THEN
    RAISE EXCEPTION 'subscription_command_invalid_input' USING ERRCODE='22023';
  END IF;
  FOR term_key IN SELECT jsonb_object_keys(p_terms) LOOP
    IF jsonb_typeof(p_terms->term_key) IS DISTINCT FROM 'number'
      OR NOT coalesce(p_terms->>term_key ~ '^[1-9][0-9]*$',false)
      OR (p_terms->>term_key)::numeric > 2147483647 THEN
      RAISE EXCEPTION 'subscription_command_invalid_input' USING ERRCODE='22023';
    END IF;
  END LOOP;
  IF (p_terms->>'slideMinDays')::integer > (p_terms->>'slideMaxDays')::integer THEN
    RAISE EXCEPTION 'subscription_command_invalid_input' USING ERRCODE='22023';
  END IF;
  IF p_action = 'pause' THEN
    IF v_subscription.status <> 'active'
      OR v_preset NOT IN ('2_weeks', '1_month', '2_months', 'indefinite')
    THEN
      RAISE EXCEPTION 'subscription_lifecycle_invalid_transition' USING ERRCODE = '22023';
    END IF;
    PERFORM public.subscription_assert_pause_request_clock(p_subscription_id, p_requested_at);
    v_ends_at := p_requested_at + public.subscription_pause_preset_duration(v_preset, p_terms);
    -- Request time and transaction time can both tie. Record which rows were
    -- already present at that instant while holding the subscription lock.
    SELECT jsonb_build_object(
      'windows', COALESCE((
        SELECT jsonb_agg(w.id ORDER BY w.id) FROM public.subscription_pause_windows w
        WHERE w.subscription_id=p_subscription_id AND w.starts_at=p_requested_at AND w.created_at=now()
      ), '[]'::jsonb),
      'events', COALESCE((
        SELECT jsonb_agg(e.id ORDER BY e.id) FROM public.subscription_events e
        WHERE e.subscription_id=p_subscription_id AND e.occurred_at=p_requested_at AND e.created_at=now()
      ), '[]'::jsonb)
    ) INTO v_prior_at_pause_start;
    UPDATE public.subscriptions
       SET status = 'paused', updated_at = p_requested_at
     WHERE id = p_subscription_id
     RETURNING * INTO v_subscription;
    INSERT INTO public.subscription_pause_windows
      (subscription_id, pause_preset, starts_at, ends_at, reason, idempotency_key)
    VALUES (p_subscription_id, v_preset, p_requested_at, v_ends_at, v_reason, p_idempotency_key);
  ELSIF p_action = 'resume' THEN
    IF v_subscription.status <> 'paused' THEN
      RAISE EXCEPTION 'subscription_lifecycle_invalid_transition' USING ERRCODE = '22023';
    END IF;
    PERFORM public.subscription_assert_pause_request_clock(p_subscription_id, p_requested_at);
    IF NOT EXISTS(SELECT 1 FROM public.subscription_dunning_cases WHERE subscription_id=p_subscription_id AND status='open') THEN
      PERFORM public.subscription_terminalize_unpaid_artifacts(p_subscription_id,p_requested_at,'subscription_resumed','skipped');
    END IF;
    -- A subscription paused across one or more due dates resumes onto the next date the
    -- cadence would have produced, not onto a date in the past and not onto "today plus a
    -- cadence" -- whole cadences forward keeps every later date on the original grid.
    v_target := v_subscription.next_cycle_at;
    IF v_target IS NOT NULL AND v_target <= p_requested_at THEN
      v_target := v_target + ((
        floor(
          extract(epoch FROM (p_requested_at - v_target)) / (v_subscription.cadence_days * 86400.0)
        )::bigint + 1
      ) * v_subscription.cadence_days || ' days')::interval;
    END IF;
    UPDATE public.subscriptions
       SET status = 'active', next_cycle_at = v_target, updated_at = p_requested_at
     WHERE id = p_subscription_id
     RETURNING * INTO v_subscription;
    UPDATE public.subscription_pause_windows
       SET resumed_at = p_requested_at, updated_at = p_requested_at
     WHERE subscription_id = p_subscription_id
       AND resumed_at IS NULL;
  ELSIF p_action = 'cancel' THEN
    IF v_subscription.status NOT IN ('active', 'paused') THEN
      RAISE EXCEPTION 'subscription_lifecycle_invalid_transition' USING ERRCODE = '22023';
    END IF;
    PERFORM public.subscription_assert_pause_request_clock(p_subscription_id, p_requested_at);
    UPDATE public.subscriptions
       SET status = 'cancelled',
           ended_at = COALESCE(ended_at, p_requested_at),
           cancellation_reason = COALESCE(NULLIF(v_payload #>> '{survey,reasonCode}', ''), v_reason),
           updated_at = p_requested_at
     WHERE id = p_subscription_id
     RETURNING * INTO v_subscription;
  ELSIF p_action = 'skip_next_cycle' THEN
    IF v_subscription.status <> 'active' OR v_subscription.next_cycle_at IS NULL THEN
      RAISE EXCEPTION 'subscription_lifecycle_invalid_skip' USING ERRCODE = '22023';
    END IF;
    IF p_requested_at > v_subscription.next_cycle_at-make_interval(hours=>v_subscription.edit_window_hours) THEN
      RAISE EXCEPTION 'subscription_edit_window_closed' USING ERRCODE='22023';
    END IF;
    PERFORM public.subscription_lifecycle_assert_unlocked_cycle(
      p_subscription_id, v_subscription.next_cycle_at
    );
    UPDATE public.subscriptions
       SET next_cycle_at =
             v_subscription.next_cycle_at + (v_subscription.cadence_days || ' days')::interval,
           updated_at = p_requested_at
     WHERE id = p_subscription_id
     RETURNING * INTO v_subscription;
  ELSE
    v_reschedule_tz := public.subscription_reschedule_timezone_read();
    v_target := NULLIF(v_payload->>'newNextCycleAt', '')::timestamptz;
    IF v_subscription.status = 'active'
      AND v_subscription.next_cycle_at IS NOT NULL
      AND v_target IS NOT NULL
      AND (v_target AT TIME ZONE v_reschedule_tz)::date
          = (v_subscription.next_cycle_at AT TIME ZONE v_reschedule_tz)::date
    THEN
      v_outcome := 'noop';
    ELSE
      -- Near enough and the cycle is already being prepared; far enough and the customer is
      -- not rescheduling a delivery, they are abandoning it -- that is what pause is for.
      IF v_subscription.status <> 'active'
        OR v_target IS NULL
        OR v_target < p_requested_at + make_interval(days=>(p_terms->>'slideMinDays')::integer)
        OR v_target > p_requested_at + make_interval(days=>(p_terms->>'slideMaxDays')::integer)
      THEN
        RAISE EXCEPTION 'subscription_lifecycle_invalid_slide' USING ERRCODE = '22023';
      END IF;
      IF p_requested_at > v_subscription.next_cycle_at-make_interval(hours=>v_subscription.edit_window_hours) THEN
        RAISE EXCEPTION 'subscription_edit_window_closed' USING ERRCODE='22023';
      END IF;
      PERFORM public.subscription_lifecycle_assert_unlocked_cycle(
        p_subscription_id, v_subscription.next_cycle_at
      );
      UPDATE public.subscriptions
         SET next_cycle_at = v_target, updated_at = p_requested_at
       WHERE id = p_subscription_id
       RETURNING * INTO v_subscription;
    END IF;
  END IF;

  END IF;

  IF v_outcome IS NULL THEN
    INSERT INTO public.subscription_events
      (subscription_id, event_type, idempotency_key, payload, occurred_at)
    VALUES (
      p_subscription_id,
      'subscription.customer_self_service.' || p_action,
      p_idempotency_key,
      jsonb_build_object('action', p_action, 'payload', v_payload, 'reason', v_reason)
        || CASE WHEN p_action='pause' THEN jsonb_build_object('priorAtPauseStart', v_prior_at_pause_start)
           ELSE '{}'::jsonb END,
      p_requested_at
    )
    RETURNING id INTO v_event_id;
    UPDATE public.subscription_pause_windows
       SET event_id = v_event_id, updated_at = p_requested_at
     WHERE subscription_id = p_subscription_id
       AND idempotency_key = p_idempotency_key;
    v_outcome := 'applied';
  END IF;

  RETURN jsonb_build_object(
    'contractVersion', 'platform.subscription.lifecycle.v1',
    'subscriptionAction', jsonb_build_object(
      'subscriptionId', p_subscription_id,
      'action', p_action,
      'status', v_outcome,
      'subscriptionStatus', v_subscription.status,
      'nextCycleAt', v_subscription.next_cycle_at,
      'eventId', v_event_id
    )
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.subscription_command_apply(
 p_actor_id uuid,p_client_id uuid,p_key text,p_subscription_id uuid,p_action text,
 p_payload jsonb,p_now timestamptz,p_terms jsonb
) RETURNS jsonb LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
<<apply_command>>
DECLARE
 s public.subscriptions%ROWTYPE; r public.subscription_command_receipts%ROWTYPE;
 q public.subscription_edit_quotes%ROWTYPE; command jsonb; fingerprint text; quote_fingerprint text; answer jsonb;
 reason text; event_id uuid; event_key text; line jsonb; target timestamptz; outcome text:='applied'; term_key text;
 pause_window public.subscription_pause_windows%ROWTYPE; pause_duration interval;
 v_acceptance jsonb; v_basket jsonb;
 v_reschedule_tz text;
 lifecycle_replay boolean := false;
BEGIN
 IF p_actor_id IS NULL OR p_client_id IS NULL OR p_now IS NULL OR NOT isfinite(p_now)
  OR p_key IS NULL OR p_key<>btrim(p_key) OR char_length(p_key) NOT BETWEEN 8 AND 180
  OR p_payload IS NULL OR jsonb_typeof(p_payload)<>'object' OR p_action IS NULL THEN
  RAISE EXCEPTION 'subscription_command_invalid_input' USING ERRCODE='22023';
 END IF;
 command:=jsonb_build_object('clientId',p_client_id,'subscriptionId',p_subscription_id,'action',p_action,'payload',p_payload);
 fingerprint:=encode(sha256(convert_to(command::text,'UTF8')),'hex');
 quote_fingerprint:=encode(sha256(convert_to(jsonb_set(command,'{payload}',p_payload-'acceptedQuoteHash')::text,'UTF8')),'hex');
 PERFORM pg_advisory_xact_lock(hashtextextended(p_actor_id::text||':'||p_key,0));
 SELECT * INTO s FROM public.subscriptions WHERE id=p_subscription_id AND client_id=p_client_id FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'subscription_command_forbidden' USING ERRCODE='22023'; END IF;
 SELECT * INTO r FROM public.subscription_command_receipts WHERE actor_id=p_actor_id AND idempotency_key=p_key FOR UPDATE;
 IF FOUND THEN
  IF r.command_fingerprint<>(CASE WHEN r.status='previewed' THEN quote_fingerprint ELSE fingerprint END)
   OR r.quote_hash IS DISTINCT FROM (p_payload->>'acceptedQuoteHash') THEN
   RETURN jsonb_build_object('status','refused','reason','subscription_command_idempotency_conflict');
  END IF;
  IF r.status<>'previewed' THEN
   IF r.status='refused' THEN RETURN r.result; END IF;
   RETURN r.result||jsonb_build_object('status','replayed','originalStatus',r.status);
  END IF;
 END IF;
 event_key:='command:'||encode(sha256(convert_to(p_actor_id::text||':'||p_key,'UTF8')),'hex');
 BEGIN
  IF p_action IN ('pause','resume','skip_next_cycle','slide_next_cycle','cancel','order_now','reactivate','set_pause_resume_date') THEN
  IF p_terms IS NULL OR jsonb_typeof(p_terms) IS DISTINCT FROM 'object'
    OR p_terms - ARRAY['pauseDays','pauseMonths','slideMinDays','slideMaxDays','orderNowDelayMinutes','reactivateDelayDays'] <> '{}'::jsonb
    OR NOT (p_terms ?& ARRAY['pauseDays','pauseMonths','slideMinDays','slideMaxDays','orderNowDelayMinutes','reactivateDelayDays']) THEN
    RAISE EXCEPTION 'subscription_command_invalid_input' USING ERRCODE='22023';
  END IF;
  FOR term_key IN SELECT jsonb_object_keys(p_terms) LOOP
    IF jsonb_typeof(p_terms->term_key) IS DISTINCT FROM 'number'
      OR NOT coalesce(p_terms->>term_key ~ '^[1-9][0-9]*$',false)
      OR (p_terms->>term_key)::numeric > 2147483647 THEN
      RAISE EXCEPTION 'subscription_command_invalid_input' USING ERRCODE='22023';
    END IF;
  END LOOP;
  IF (p_terms->>'slideMinDays')::integer > (p_terms->>'slideMaxDays')::integer THEN
    RAISE EXCEPTION 'subscription_command_invalid_input' USING ERRCODE='22023';
  END IF;
  END IF;
  IF p_action='set_pause_resume_date' THEN
   IF p_payload->>'actorKind' IS DISTINCT FROM 'customer' OR NOT EXISTS (
    SELECT 1 FROM public.clients c WHERE c.id=s.client_id AND c.principal_id=p_actor_id
   ) THEN
    RAISE EXCEPTION 'subscription_command_pause_date_forbidden' USING ERRCODE='22023';
   END IF;
   -- Preserve existing collisions and protect retained raw-key pause replay
   -- across the actor's subscriptions, since date-edit receipts are actor-wide.
   IF EXISTS (SELECT 1 FROM public.subscription_events e
    WHERE e.idempotency_key=event_key AND (e.subscription_id=s.id OR
      COALESCE(e.payload->'commandKeyIdentity',e.payload#>'{payload,commandKeyIdentity}')
        =jsonb_build_object('derivation','principal-sha256.v1','actorId',p_actor_id))
      OR e.subscription_id=s.id AND e.idempotency_key=p_key
        AND starts_with(e.event_type,'subscription.customer_self_service.'))
    OR EXISTS (SELECT 1 FROM public.subscriptions owned
      JOIN public.subscription_events e ON e.subscription_id=owned.id
      WHERE owned.client_id=s.client_id AND e.idempotency_key=p_key
        AND e.event_type='subscription.customer_self_service.pause' AND e.payload->>'action'='pause'
        AND COALESCE(e.payload->'commandKeyIdentity',e.payload#>'{payload,commandKeyIdentity}') IS NULL) THEN
    RAISE EXCEPTION 'subscription_command_idempotency_conflict' USING ERRCODE='22023';
   END IF;
  END IF;
  IF p_action IN ('pause','resume','cancel') THEN
   SELECT EXISTS (SELECT 1 FROM public.subscription_events e
    WHERE e.subscription_id=s.id AND e.idempotency_key=event_key) INTO lifecycle_replay;
  END IF;
  IF p_action='pause' AND NOT lifecycle_replay THEN
   IF s.status='active' AND COALESCE(NULLIF(p_payload->>'pausePreset',''),'indefinite')
     NOT IN ('2_weeks','1_month','2_months','indefinite') THEN
    RAISE EXCEPTION 'subscription_lifecycle_invalid_transition' USING ERRCODE='22023';
   END IF;
   PERFORM public.subscription_pause_close_recovery(p_client_id,event_key,s.id,p_now);
  END IF;
  IF p_action<>'cancel' AND NOT lifecycle_replay
   AND EXISTS(SELECT 1 FROM public.subscription_dunning_cases WHERE subscription_id=s.id AND status='open') THEN
   RAISE EXCEPTION 'subscription_command_payment_blocked' USING ERRCODE='22023';
  END IF;
  -- Take the same subscription lock as claim first, then the future
  -- terms and every line. A previously deferred operation keeps its snapshot.
  PERFORM 1 FROM public.subscription_renewal_terms WHERE subscription_id=s.id FOR UPDATE;
  PERFORM 1 FROM public.subscription_renewal_term_lines WHERE subscription_id=s.id ORDER BY line_ordinal FOR UPDATE;
  IF p_action='slide_next_cycle' THEN
   v_reschedule_tz:=public.subscription_reschedule_timezone_read();
  END IF;
  -- Existing preparation owns the operation before it inserts a cycle. Do
  -- not wait in the reverse lock order: refuse a busy operation, or a live
  -- pre-payment lease whose worker could still prepare after this command.
  IF p_action IN ('cancel','resume','skip_next_cycle','slide_next_cycle','order_now','reactivate') AND NOT lifecycle_replay
   AND NOT (p_action='slide_next_cycle'
     AND ((p_payload->>'newNextCycleAt')::timestamptz AT TIME ZONE v_reschedule_tz)::date
       =(s.next_cycle_at AT TIME ZONE v_reschedule_tz)::date) THEN
   BEGIN
    PERFORM 1 FROM public.subscription_renewal_operations WHERE subscription_id=s.id ORDER BY id FOR UPDATE NOWAIT;
   EXCEPTION WHEN lock_not_available THEN
    RAISE EXCEPTION 'subscription_command_operation_busy' USING ERRCODE='22023';
   END;
   IF EXISTS(SELECT 1 FROM public.subscription_renewal_operations WHERE subscription_id=s.id
     AND (state='attempt_prepared' OR (state IN ('claimed','reserved') AND lease_expires_at>p_now))) THEN
    RAISE EXCEPTION 'subscription_command_payment_blocked' USING ERRCODE='22023';
   END IF;
  END IF;
  IF p_action IN ('update_bundle','resize_bundle','update_package_template','update_plan_length','add_addon','remove_addon','update_addon_quantity') THEN
   IF NOT (CASE WHEN public.subscription_method_uses_recorded_refs(s.id) THEN public.subscription_method_chargeable_unattended(s.id,now()) ELSE EXISTS(SELECT 1 FROM public.subscription_method_states ms WHERE ms.subscription_id=s.id AND ms.health_state='healthy') END) THEN
    RAISE EXCEPTION 'subscription_command_payment_blocked' USING ERRCODE='22023';
   END IF;
   SELECT * INTO q FROM public.subscription_edit_quotes WHERE subscription_id=s.id AND idempotency_key=event_key FOR UPDATE;
   IF NOT FOUND OR q.quote_hash IS DISTINCT FROM (p_payload->>'acceptedQuoteHash') THEN
    RAISE EXCEPTION 'subscription_edit_quote_required' USING ERRCODE='22023';
   END IF;
   IF q.request_fingerprint<>quote_fingerprint OR s.template_version<>q.expected_template_version THEN
    RAISE EXCEPTION 'subscription_edit_stale_template' USING ERRCODE='22023';
   END IF;
   IF q.status<>'previewed' OR q.expires_at<=p_now THEN RAISE EXCEPTION 'subscription_edit_quote_expired' USING ERRCODE='22023'; END IF;
   IF s.status<>'active' OR s.next_cycle_at IS NULL OR p_now>=s.next_cycle_at-make_interval(hours=>s.edit_window_hours) THEN
    RAISE EXCEPTION 'subscription_edit_window_closed' USING ERRCODE='22023';
   END IF;
   PERFORM public.subscription_lifecycle_assert_unlocked_cycle(s.id,s.next_cycle_at);
   IF NOT EXISTS(SELECT 1 FROM public.subscription_renewal_terms WHERE subscription_id=s.id AND currency_code=q.currency_code) THEN
    RAISE EXCEPTION 'subscription_command_renewal_terms_missing' USING ERRCODE='22023';
   END IF;
   IF (SELECT jsonb_agg(jsonb_build_object('lineOrdinal',(v->>'sortOrder')::integer+1,'sku',sku.sku,
      'quantity',(v->>'quantity')::integer,'unitAmountMinor',(v->>'unitPriceMinor')::bigint) ORDER BY (v->>'sortOrder')::integer)
      FROM jsonb_array_elements(q.proposed_lines) v JOIN public.catalog_skus sku ON sku.id=(v->>'variantId')::uuid)
     =(SELECT jsonb_agg(jsonb_build_object('lineOrdinal',line_ordinal,'sku',sku,'quantity',quantity,'unitAmountMinor',unit_amount_minor)
       ORDER BY line_ordinal) FROM public.subscription_renewal_term_lines WHERE subscription_id=s.id)
    AND s.cadence_days=q.proposed_cadence_days AND q.proposed_lines=(SELECT COALESCE(jsonb_agg(jsonb_build_object(
     'variantId',variant_id,'quantity',quantity,'isAddon',is_addon,'sortOrder',sort_order,'unitPriceMinor',unit_price_minor,'currency',currency_code)
     ORDER BY sort_order,id),'[]') FROM public.subscription_lines WHERE subscription_id=s.id) THEN
    outcome:='noop';
   ELSE
    v_acceptance:=p_payload->'catalogAcceptance';
    IF v_acceptance IS NOT NULL THEN
     PERFORM public.catalog_acceptance_assert_v2(v_acceptance);
     SELECT jsonb_object_agg(k.sku,(v->>'quantity')::integer) INTO v_basket
     FROM jsonb_array_elements(q.proposed_lines) v JOIN public.catalog_skus k ON k.id=(v->>'variantId')::uuid;
     IF NOT public.catalog_acceptance_roster_valid_v2(v_acceptance,v_basket) THEN
      RAISE EXCEPTION 'catalog_acceptance_line_mismatch' USING ERRCODE='22023',
       HINT='Preview the current template and apply its quote with the matching SKU revisions.';
     END IF;
    END IF;
    DELETE FROM public.subscription_lines WHERE subscription_id=s.id;
    FOR line IN SELECT value FROM jsonb_array_elements(q.proposed_lines) LOOP
     INSERT INTO public.subscription_lines(subscription_id,variant_id,quantity,sort_order,is_addon,unit_price_minor,currency_code,catalog_sku_revision_id)
      VALUES(s.id,(line->>'variantId')::uuid,(line->>'quantity')::integer,(line->>'sortOrder')::integer,
       (line->>'isAddon')::boolean,(line->>'unitPriceMinor')::bigint,q.currency_code,
       (SELECT (ref->>'skuRevisionId')::uuid FROM jsonb_array_elements(v_acceptance->'lines') ref
        WHERE (ref->>'skuId')::uuid=(line->>'variantId')::uuid));
    END LOOP;
    DELETE FROM public.subscription_renewal_term_lines WHERE subscription_id=s.id;
    INSERT INTO public.subscription_renewal_term_lines(subscription_id,line_ordinal,sku,quantity,unit_amount_minor)
     SELECT s.id,(v->>'sortOrder')::integer+1,sku.sku,(v->>'quantity')::integer,(v->>'unitPriceMinor')::bigint
      FROM jsonb_array_elements(q.proposed_lines) v JOIN public.catalog_skus sku ON sku.id=(v->>'variantId')::uuid;
    UPDATE public.subscription_renewal_terms SET updated_at=p_now,catalog_acceptance=v_acceptance WHERE subscription_id=s.id;
    UPDATE public.subscriptions SET cadence_days=q.proposed_cadence_days,template_version=template_version+1,updated_at=p_now
     WHERE id=s.id RETURNING * INTO s;
   END IF;
  ELSIF p_action='set_pause_resume_date' THEN
   IF COALESCE(p_payload->>'mode','') NOT IN ('set','extend')
    OR p_payload-ARRAY['actorKind','mode','pausePreset'] <> '{}'::jsonb THEN
    RAISE EXCEPTION 'subscription_command_invalid_pause_resume_mode' USING ERRCODE='22023';
   END IF;
   pause_duration:=public.subscription_pause_preset_duration(p_payload->>'pausePreset',p_terms);
   IF (p_payload->>'mode'='set' AND pause_duration IS NULL)
    OR (p_payload->>'mode'='extend' AND p_payload ? 'pausePreset') THEN
    RAISE EXCEPTION 'subscription_command_invalid_pause_resume_preset' USING ERRCODE='22023';
   END IF;
   IF s.status<>'paused' THEN
    RAISE EXCEPTION 'subscription_command_invalid_pause_resume_status' USING ERRCODE='22023';
   END IF;
   SELECT * INTO pause_window FROM public.subscription_pause_windows w
    WHERE w.subscription_id=s.id AND w.resumed_at IS NULL AND public.subscription_pause_window_is_current(w)
    ORDER BY w.starts_at DESC,w.created_at DESC,w.id LIMIT 1 FOR UPDATE;
   IF NOT FOUND OR pause_window.starts_at>p_now THEN
    RAISE EXCEPTION 'subscription_command_invalid_pause_resume_window' USING ERRCODE='22023';
   END IF;
   IF p_payload->>'mode'='set' THEN
    IF pause_window.pause_preset<>'indefinite' OR pause_window.ends_at IS NOT NULL THEN
     RAISE EXCEPTION 'subscription_command_invalid_pause_resume_requires_indefinite' USING ERRCODE='22023';
    END IF;
    pause_window.pause_preset:=p_payload->>'pausePreset';
    pause_window.ends_at:=p_now+pause_duration;
   ELSE
    IF pause_window.pause_preset='indefinite' OR pause_window.ends_at IS NULL THEN
     RAISE EXCEPTION 'subscription_command_invalid_pause_resume_requires_dated' USING ERRCODE='22023';
    END IF;
    pause_window.ends_at:=greatest(pause_window.ends_at,p_now)+interval '14 days';
   END IF;
   PERFORM public.subscription_assert_pause_request_clock(s.id,p_now);
   -- Give fixed-snapshot writers a serialization conflict even for a date-only edit.
   UPDATE public.subscriptions SET updated_at=updated_at WHERE id=s.id;
   UPDATE public.subscription_pause_windows w SET pause_preset=pause_window.pause_preset,
    ends_at=pause_window.ends_at,updated_at=p_now WHERE w.id=pause_window.id;
   INSERT INTO public.subscription_events(subscription_id,event_type,idempotency_key,payload,occurred_at)
    VALUES(s.id,'subscription.customer_self_service.set_pause_resume_date',event_key,
     jsonb_build_object('action',p_action,'payload',p_payload,'pauseWindowId',pause_window.id,
      'pausePreset',pause_window.pause_preset,'resumeAt',pause_window.ends_at),p_now)
    RETURNING id INTO event_id;
  ELSIF p_action IN ('order_now','reactivate') THEN
   IF p_payload->'confirmedChargeTiming' IS DISTINCT FROM 'true'::jsonb THEN
    RAISE EXCEPTION 'subscription_command_charge_timing_not_confirmed' USING ERRCODE='22023';
   END IF;
   IF NOT (CASE WHEN public.subscription_method_uses_recorded_refs(s.id) THEN public.subscription_method_chargeable_unattended(s.id,now()) ELSE EXISTS(SELECT 1 FROM public.subscription_method_states ms WHERE ms.subscription_id=s.id AND ms.health_state='healthy') END)
    OR NOT EXISTS(SELECT 1 FROM public.subscription_renewal_terms WHERE subscription_id=s.id) THEN
    RAISE EXCEPTION 'subscription_command_payment_blocked' USING ERRCODE='22023';
   END IF;
   IF (p_action='order_now' AND (s.status<>'active' OR s.next_cycle_at IS NULL))
    OR (p_action='reactivate' AND s.status<>'cancelled') THEN
    RAISE EXCEPTION 'subscription_lifecycle_invalid_transition' USING ERRCODE='22023';
   END IF;
   PERFORM public.subscription_lifecycle_assert_unlocked_cycle(s.id,s.next_cycle_at);
   IF p_action='order_now' AND p_now>s.next_cycle_at-make_interval(hours=>s.edit_window_hours) THEN
    RAISE EXCEPTION 'subscription_edit_window_closed' USING ERRCODE='22023';
   END IF;
   target:=p_now+CASE p_action WHEN 'order_now' THEN make_interval(mins=>(p_terms->>'orderNowDelayMinutes')::integer)
    ELSE make_interval(days=>(p_terms->>'reactivateDelayDays')::integer) END;
   IF p_action='reactivate' THEN
    PERFORM public.subscription_assert_pause_request_clock(s.id,p_now);
    UPDATE public.subscription_dunning_notifications SET status='skipped',recovery_url_path=NULL,
     error='subscription_cancelled',updated_at=p_now WHERE status='queued' AND case_id IN
      (SELECT id FROM public.subscription_dunning_cases WHERE subscription_id=s.id AND status='expired');
    UPDATE public.commerce_checkout_recovery_tokens SET revoked_at=p_now WHERE revoked_at IS NULL AND order_id IN
      (SELECT orders.id FROM public.commerce_orders orders JOIN public.subscription_dunning_cases cases
        ON cases.cycle_id=orders.subscription_cycle_id WHERE cases.subscription_id=s.id AND cases.status='expired');
    UPDATE public.subscription_dunning_cases SET status='cancelled',next_retry_at=NULL,expired_at=NULL,updated_at=p_now
     WHERE subscription_id=s.id AND status='expired';
   END IF;
   UPDATE public.subscriptions SET status='active',next_cycle_at=target,ended_at=NULL,cancellation_reason=NULL,
    template_version=template_version+CASE WHEN p_action='reactivate' THEN 1 ELSE 0 END,updated_at=p_now WHERE id=s.id RETURNING * INTO s;
  ELSIF p_action IN ('pause','resume','skip_next_cycle','slide_next_cycle','cancel') THEN
   IF p_action='cancel' AND NOT lifecycle_replay THEN
    IF EXISTS(SELECT 1 FROM public.subscription_renewal_operations WHERE subscription_id=s.id
      AND attempt_prepared_at IS NOT NULL AND state NOT IN ('succeeded','refused'))
     OR EXISTS(SELECT 1 FROM public.subscription_retry_obligations WHERE subscription_id=s.id AND state='prepared') THEN
     RAISE EXCEPTION 'subscription_command_payment_blocked' USING ERRCODE='22023';
    END IF;
    IF s.status NOT IN ('active','paused') THEN
     RAISE EXCEPTION 'subscription_lifecycle_invalid_transition' USING ERRCODE='22023';
    END IF;
    PERFORM public.subscription_assert_pause_request_clock(s.id,p_now);
    UPDATE public.subscription_dunning_notifications SET status='skipped',recovery_url_path=NULL,
     error='subscription_cancelled',updated_at=p_now WHERE status='queued' AND case_id IN
      (SELECT id FROM public.subscription_dunning_cases WHERE subscription_id=s.id AND status IN ('open','expired'));
    UPDATE public.commerce_checkout_recovery_tokens SET revoked_at=p_now WHERE revoked_at IS NULL AND order_id IN
      (SELECT orders.id FROM public.commerce_orders orders JOIN public.subscription_dunning_cases cases
        ON cases.cycle_id=orders.subscription_cycle_id WHERE cases.subscription_id=s.id AND cases.status IN ('open','expired'));
    UPDATE public.subscription_dunning_cases SET status='cancelled',next_retry_at=NULL,expired_at=NULL,updated_at=p_now
     WHERE subscription_id=s.id AND status IN ('open','expired');
   END IF;
   IF p_action IN ('skip_next_cycle','slide_next_cycle') AND NOT (CASE WHEN public.subscription_method_uses_recorded_refs(s.id)
    THEN public.subscription_method_chargeable_unattended(s.id,now()) ELSE EXISTS(
     SELECT 1 FROM public.subscription_method_states WHERE subscription_id=s.id AND health_state='healthy') END) THEN
    RAISE EXCEPTION 'subscription_command_payment_blocked' USING ERRCODE='22023';
   END IF;
   -- Do not move away from a current payment obligation on resume.
   IF p_action='resume' AND NOT lifecycle_replay AND s.status='paused' THEN
    PERFORM public.subscription_assert_pause_request_clock(s.id,p_now);
    PERFORM public.subscription_terminalize_unpaid_artifacts(s.id,p_now,'subscription_resumed','skipped');
   END IF;
   IF p_action='resume' AND NOT lifecycle_replay THEN PERFORM public.subscription_lifecycle_assert_unlocked_cycle(s.id,s.next_cycle_at); END IF;
   IF p_action='resume' AND NOT lifecycle_replay AND s.status='paused' THEN
    UPDATE public.subscription_dunning_notifications SET status='skipped',recovery_url_path=NULL,
     error='subscription_resumed',updated_at=p_now WHERE status='queued' AND case_id IN
      (SELECT id FROM public.subscription_dunning_cases WHERE subscription_id=s.id AND status='expired');
    UPDATE public.commerce_checkout_recovery_tokens SET revoked_at=p_now WHERE revoked_at IS NULL AND order_id IN
      (SELECT orders.id FROM public.commerce_orders orders JOIN public.subscription_dunning_cases cases
        ON cases.cycle_id=orders.subscription_cycle_id WHERE cases.subscription_id=s.id AND cases.status='expired');
    UPDATE public.subscription_dunning_cases SET status='cancelled',next_retry_at=NULL,expired_at=NULL,updated_at=p_now
     WHERE subscription_id=s.id AND status='expired';
   END IF;
   IF p_action='cancel' AND NOT lifecycle_replay THEN
    -- Operation locks above fence every worker; only elapsed, never-prepared
    -- obligations may be cancelled here. Paid/ambiguous commitments stay owned.
    UPDATE public.fulfillment_inventory_reservations stock_hold SET status='released',expires_at=NULL,
     terminal_reason='subscription_cancelled',updated_at=p_now
     FROM public.subscription_renewal_operations op WHERE op.subscription_id=s.id
      AND stock_hold.renewal_operation_id=op.id AND stock_hold.status='held'
      AND op.state IN ('claimed','reserved') AND op.attempt_prepared_at IS NULL
      AND op.external_attempt_ref IS NULL;
    UPDATE public.subscription_renewal_operations SET state='refused',terminal_outcome='refused',
     terminal_reason='subscription_cancelled',terminal_at=p_now,updated_at=p_now
     WHERE subscription_id=s.id AND state IN ('claimed','reserved') AND attempt_prepared_at IS NULL
      AND external_attempt_ref IS NULL;
   END IF;
   answer:=public.subscription_apply_lifecycle_action(p_client_id,event_key,s.id,p_action,p_payload,p_now,p_terms);
   IF p_action='cancel' AND answer#>>'{subscriptionAction,status}'='applied' THEN
    PERFORM public.subscription_terminalize_unpaid_artifacts(s.id,p_now,'subscription_cancelled','cancelled');
   END IF;
   outcome:=answer#>>'{subscriptionAction,status}';
   event_id:=(answer#>>'{subscriptionAction,eventId}')::uuid;
   SELECT * INTO s FROM public.subscriptions WHERE id=s.id;
  ELSE
   RAISE EXCEPTION 'subscription_command_unsupported_action' USING ERRCODE='22023';
  END IF;
  IF answer IS NULL AND event_id IS NULL AND outcome='applied' THEN
   INSERT INTO public.subscription_events(subscription_id,event_type,idempotency_key,payload,occurred_at,catalog_acceptance,catalog_basket)
    VALUES(s.id,'subscription.customer_self_service.'||p_action,event_key,jsonb_build_object('action',p_action,'payload',p_payload,
     'priceAgreementPolicy',jsonb_build_object('kind','lock_until_edit','proration','none','cycleEffect','future_unlocked_cycles_only')),p_now,v_acceptance,v_basket)
    RETURNING id INTO event_id;
  END IF;
  IF q.id IS NOT NULL AND outcome='applied' THEN
   UPDATE public.subscription_edit_quotes SET status='accepted',accepted_event_id=event_id,accepted_at=p_now WHERE id=q.id;
  END IF;
  answer:=jsonb_build_object('status',outcome,'subscriptionId',s.id,'action',p_action,'subscriptionStatus',s.status,
   'nextCycleAt',s.next_cycle_at,'templateVersion',s.template_version,'eventId',event_id);
 EXCEPTION WHEN SQLSTATE '22023' OR invalid_text_representation OR numeric_value_out_of_range THEN
  GET STACKED DIAGNOSTICS reason=MESSAGE_TEXT;
  IF SQLSTATE = '22023' AND reason = 'subscription_reschedule_timezone_policy_invalid' THEN
   RAISE;
  END IF;
  answer:=jsonb_build_object('status','refused','reason',reason);
 END;
 IF p_action='set_pause_resume_date' AND answer->>'status'='refused' THEN
  RETURN answer;
 END IF;
 IF r.id IS NULL THEN
  INSERT INTO public.subscription_command_receipts(actor_id,idempotency_key,subscription_id,client_id,command_fingerprint,command,quote_hash,result,status)
   VALUES(p_actor_id,p_key,s.id,p_client_id,fingerprint,command,p_payload->>'acceptedQuoteHash',answer,answer->>'status');
 ELSE
  UPDATE public.subscription_command_receipts SET command_fingerprint=fingerprint,command=apply_command.command,result=answer,status=answer->>'status'
   WHERE id=r.id;
 END IF;
 RETURN answer;
END;
$$;

CREATE OR REPLACE FUNCTION public.customer_support_apply_subscription_action_v1(
  p_operator_id uuid,
  p_subscription_id uuid,
  p_action text,
  p_payload jsonb,
  p_expected_version integer,
  p_idempotency_key text,
  p_now timestamptz
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_existing public.customer_support_subscription_commands%ROWTYPE;
  v_subscription public.subscriptions%ROWTYPE;
  v_subject public.clients%ROWTYPE;
  v_owner public.subscription_command_receipts%ROWTYPE;
  v_payload jsonb := COALESCE(p_payload, '{}'::jsonb);
  v_now timestamptz := COALESCE(p_now, now());
  v_fingerprint text;
  v_owner_key text;
  v_slide_min_days integer := 3;
  v_slide_max_days integer;
  v_slide_target timestamptz;
  v_reschedule_tz text;
  v_refusal_code text;
  v_outcome text;
  v_response jsonb;
  v_delegate jsonb;
  v_reason text;
  v_pause_enabled boolean := true;
BEGIN
  PERFORM public.communications_require_active_operator(p_operator_id);
  IF EXISTS (SELECT 1 FROM public.platform_control_operators WHERE principal_id = p_operator_id)
     OR NOT public.platform_human_membership_is_administrator(p_operator_id) THEN
    RAISE EXCEPTION 'customer_support_command_requires_human' USING ERRCODE = '42501';
  END IF;
  IF p_subscription_id IS NULL
     OR COALESCE(p_action, '') NOT IN ('pause', 'resume', 'slide_next_cycle', 'change_shipping_address')
     OR jsonb_typeof(v_payload) <> 'object'
     OR p_expected_version IS NULL OR p_expected_version < 1
     OR char_length(btrim(COALESCE(p_idempotency_key, ''))) NOT BETWEEN 8 AND 200
     OR NOT isfinite(v_now) THEN
    RAISE EXCEPTION 'customer_support_subscription_command_invalid' USING ERRCODE = '22023';
  END IF;
  IF v_payload ? 'slideMinDays' THEN
    IF COALESCE(v_payload->>'slideMinDays', '') !~ '^[0-9]{1,3}$' THEN
      RAISE EXCEPTION 'customer_support_subscription_command_invalid' USING ERRCODE = '22023';
    END IF;
    v_slide_min_days := (v_payload->>'slideMinDays')::integer;
    IF v_slide_min_days < 1 OR v_slide_min_days > 365 THEN
      RAISE EXCEPTION 'customer_support_subscription_command_invalid' USING ERRCODE = '22023';
    END IF;
  END IF;
  v_fingerprint := encode(sha256(convert_to(
    'subscription_action|' || p_action || '|' || p_subscription_id::text || '|'
    || p_expected_version::text || '|' || v_payload::text, 'utf8')), 'hex');
  PERFORM pg_advisory_xact_lock(hashtextextended('customer-support-subscription:' || p_idempotency_key, 0));
  SELECT * INTO v_existing FROM public.customer_support_subscription_commands
    WHERE idempotency_key = p_idempotency_key;
  IF FOUND THEN
    IF v_existing.payload_fingerprint <> v_fingerprint
       OR v_existing.operator_id <> p_operator_id
       OR v_existing.target_id <> p_subscription_id
       OR v_existing.command_kind <> 'subscription_action' THEN
      RAISE EXCEPTION 'customer_support_idempotency_conflict' USING ERRCODE = '23505';
    END IF;
    IF v_existing.response->>'outcome' IN ('refused', 'conflict') THEN
      RETURN v_existing.response;
    END IF;
    RETURN jsonb_set(v_existing.response, '{outcome}', '"replayed"'::jsonb, true);
  END IF;
  v_slide_max_days := public.account_support_operator_slide_max_days_read();
  IF v_payload ? 'slideMinDays' THEN
    IF (v_slide_max_days <= 99 AND COALESCE(v_payload->>'slideMinDays', '') !~ '^[0-9]{1,2}$')
       OR v_slide_min_days > v_slide_max_days THEN
      RAISE EXCEPTION 'customer_support_subscription_command_invalid' USING ERRCODE = '22023';
    END IF;
  END IF;
  -- A namespaced digest maps the entire support key, including spaces, without
  -- truncating its 200-character domain into the owner's 180-character domain.
  v_owner_key := 'm12-support:' || encode(sha256(convert_to(p_idempotency_key, 'utf8')), 'hex');
  -- Match the owner's actor/key-before-subscription lock order.
  PERFORM pg_advisory_xact_lock(hashtextextended(p_operator_id::text || ':' || v_owner_key, 0));
  SELECT * INTO v_subscription FROM public.subscriptions
    WHERE id = p_subscription_id FOR UPDATE;
  IF NOT FOUND THEN
    v_refusal_code := 'subscription_not_found';
  ELSE
    SELECT * INTO v_subject FROM public.clients
      WHERE id = v_subscription.client_id FOR SHARE;
    IF NOT FOUND THEN
      v_refusal_code := 'subject_not_found';
    ELSIF v_subject.principal_id IS NULL THEN
      v_refusal_code := 'subject_account_unlinked';
    END IF;
  END IF;
  IF v_refusal_code IS NULL AND v_subscription.template_version <> p_expected_version THEN
    v_refusal_code := 'version_conflict';
  END IF;
  -- No address engine is installed here; the typed native port normally refuses
  -- before SQL. Direct trusted SQL callers receive the same capability refusal.
  IF v_refusal_code IS NULL AND p_action = 'change_shipping_address' THEN
    v_refusal_code := 'operator_subscription_authority_unavailable';
  END IF;
  IF v_refusal_code IS NULL AND p_action = 'slide_next_cycle' THEN
    v_reschedule_tz := public.subscription_reschedule_timezone_read();
    BEGIN
      v_slide_target := NULLIF(v_payload->>'newNextCycleAt', '')::timestamptz;
    EXCEPTION WHEN others THEN
      v_slide_target := NULL;
    END;
    IF v_slide_target IS NULL THEN
      v_refusal_code := 'slide_target_invalid';
    ELSIF v_subscription.status <> 'active' OR v_subscription.next_cycle_at IS NULL THEN
      v_refusal_code := 'slide_not_available';
    ELSIF v_slide_target < v_now + make_interval(days => v_slide_min_days)
       OR v_slide_target > v_now + make_interval(days => v_slide_max_days) THEN
      v_refusal_code := 'slide_out_of_window';
    ELSIF (v_slide_target AT TIME ZONE v_reschedule_tz)::date = (v_subscription.next_cycle_at AT TIME ZONE v_reschedule_tz)::date THEN
      v_outcome := 'noop';
    ELSIF v_slide_target < v_now + interval '3 days' THEN
      v_refusal_code := 'operator_subscription_authority_unavailable';
    END IF;
  END IF;
  -- Admission to an existing owner capability, never terminalization in M12.
  -- Open dunning is delegated so its existing payment_blocked refusal survives.
  IF v_refusal_code IS NULL AND p_action = 'resume' AND v_subscription.status = 'paused'
     AND NOT EXISTS (SELECT 1 FROM public.subscription_dunning_cases
       WHERE subscription_id = p_subscription_id AND status = 'open')
     AND ((SELECT status FROM public.subscription_dunning_cases
       WHERE subscription_id = p_subscription_id ORDER BY opened_at DESC, id DESC LIMIT 1) = 'expired'
       OR EXISTS (SELECT 1 FROM public.subscription_cycles WHERE subscription_id = p_subscription_id
         AND status = 'payment_pending')) THEN
    v_refusal_code := 'operator_subscription_authority_unavailable';
  END IF;
  IF v_refusal_code IS NULL AND p_action = 'pause' THEN
    IF NOT v_pause_enabled THEN
      v_refusal_code := 'operator_subscription_authority_unavailable';
    ELSIF EXISTS (SELECT 1 FROM public.subscription_renewal_operations
      WHERE subscription_id = p_subscription_id AND state = 'attempt_prepared') THEN
      -- The existing owner pause dispatch does not supply the donor attempt fence.
      v_refusal_code := 'operator_subscription_authority_unavailable';
    END IF;
  END IF;
  IF v_refusal_code IS NULL AND v_outcome IS DISTINCT FROM 'noop' THEN
    v_delegate := public.subscription_command_apply(
      p_operator_id, v_subject.id, v_owner_key, p_subscription_id, p_action,
      (v_payload - 'slideMinDays') || jsonb_build_object('actorKind', 'operator', 'operatorId', p_operator_id),
      v_now,
      jsonb_build_object(
        'pauseDays', 14,
        'pauseMonths', 1,
        'slideMinDays', v_slide_min_days,
        'slideMaxDays', v_slide_max_days,
        'orderNowDelayMinutes', 5,
        'reactivateDelayDays', 2
      ));
    SELECT * INTO v_owner FROM public.subscription_command_receipts
      WHERE actor_id = p_operator_id AND idempotency_key = v_owner_key;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'customer_support_owner_receipt_invalid' USING ERRCODE = '55000';
    END IF;
    IF v_delegate->>'status' = 'refused' THEN
      v_reason := v_delegate->>'reason';
      v_refusal_code := CASE v_reason
        WHEN 'subscription_command_stale_request_clock' THEN 'invalid_pause_request_clock'
        WHEN 'subscription_command_payment_blocked' THEN 'payment_blocked'
        WHEN 'subscription_command_operation_busy' THEN 'payment_blocked'
        WHEN 'subscription_lifecycle_payment_blocked' THEN 'payment_blocked'
        WHEN 'subscription_lifecycle_invalid_transition' THEN 'invalid_transition'
        WHEN 'subscription_lifecycle_invalid_slide' THEN 'slide_out_of_window'
        WHEN 'subscription_command_idempotency_conflict' THEN 'idempotency_conflict'
        ELSE NULL END;
      IF v_refusal_code = 'idempotency_conflict' THEN
        RAISE EXCEPTION 'customer_support_idempotency_conflict' USING ERRCODE = '23505';
      END IF;
      IF v_refusal_code IS NULL THEN
        RAISE EXCEPTION 'customer_support_owner_receipt_invalid' USING ERRCODE = '55000';
      END IF;
    ELSIF v_delegate->>'status' IS NULL OR v_delegate->>'status' NOT IN ('applied', 'noop', 'replayed') THEN
      RAISE EXCEPTION 'customer_support_owner_receipt_invalid' USING ERRCODE = '55000';
    ELSE
      v_outcome := v_delegate->>'status';
      v_response := jsonb_build_object('outcome', v_outcome, 'action', p_action,
        'subscriptionId', p_subscription_id, 'subscriptionStatus', v_delegate->'subscriptionStatus',
        'nextCycleAt', v_delegate->'nextCycleAt', 'templateVersion', v_delegate->'templateVersion',
        'eventId', v_delegate->'eventId', 'appliedBy', NULL);
    END IF;
  END IF;
  IF v_refusal_code IS NOT NULL THEN
    v_outcome := CASE WHEN v_refusal_code = 'version_conflict' THEN 'conflict' ELSE 'refused' END;
    v_response := jsonb_build_object('outcome', v_outcome, 'action', p_action,
      'subscriptionId', p_subscription_id, 'refusalCode', v_refusal_code);
  ELSIF v_outcome = 'noop' AND v_response IS NULL THEN
    v_response := jsonb_build_object('outcome', 'noop', 'action', p_action,
      'subscriptionId', p_subscription_id, 'subscriptionStatus', v_subscription.status,
      'nextCycleAt', v_subscription.next_cycle_at, 'templateVersion', v_subscription.template_version);
  END IF;
  IF v_owner.id IS NOT NULL THEN
    v_response := v_response || jsonb_build_object('ownerReceipt', jsonb_build_object(
      'id', v_owner.id, 'actorId', v_owner.actor_id, 'idempotencyKey', v_owner.idempotency_key,
      'commandFingerprint', v_owner.command_fingerprint, 'result', v_owner.result));
  END IF;
  INSERT INTO public.customer_support_subscription_commands
    (idempotency_key, payload_fingerprint, operator_id, subject_id, target_id, command_kind, response, created_at)
  VALUES (p_idempotency_key, v_fingerprint, p_operator_id, COALESCE(v_subject.id, v_subscription.client_id),
    p_subscription_id, 'subscription_action', v_response, v_now);
  INSERT INTO public.customer_support_subscription_audit_events
    (operator_id, subject_id, target_id, command_kind, requested_action, idempotency_key,
     outcome, refusal_code, value_before, value_after, occurred_at)
  VALUES (p_operator_id, COALESCE(v_subject.id, v_subscription.client_id), p_subscription_id,
    'subscription_action', p_action, p_idempotency_key, v_outcome, v_refusal_code,
    v_payload->>'newNextCycleAt', v_response->>'nextCycleAt', v_now);
  RETURN v_response;
END;
$$;
