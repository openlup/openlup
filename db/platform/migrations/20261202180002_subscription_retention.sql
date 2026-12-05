-- Native preset expansion, in-place date edits and current-window timers.
ALTER TABLE public.subscription_pause_windows
  DROP CONSTRAINT subscription_pause_windows_pause_preset_check;
ALTER TABLE public.subscription_pause_windows
  ADD CONSTRAINT subscription_pause_windows_pause_preset_check
    CHECK (pause_preset IN ('2_weeks', '1_month', 'indefinite', '2_months'));

CREATE FUNCTION public.subscription_pause_preset_duration(preset text, terms jsonb)
RETURNS interval LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $$
  SELECT CASE preset
    WHEN '2_weeks' THEN make_interval(days => (terms->>'pauseDays')::integer)
    WHEN '1_month' THEN make_interval(months => (terms->>'pauseMonths')::integer)
    WHEN '2_months' THEN interval '61 days'
  END;
$$;
REVOKE ALL ON FUNCTION public.subscription_pause_preset_duration(text,jsonb) FROM PUBLIC;

-- A later lifecycle transition or window supersedes even a row still marked open.
CREATE FUNCTION public.subscription_pause_window_is_current(candidate public.subscription_pause_windows)
RETURNS boolean LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $$
  WITH opening AS (
    SELECT e.payload->'priorAtPauseStart' AS prior
    FROM public.subscription_events e WHERE e.id=candidate.event_id
  )
  SELECT candidate.resumed_at IS NULL
    AND NOT EXISTS (
      SELECT 1 FROM public.subscription_pause_windows newer
      LEFT JOIN opening ON true
      WHERE newer.subscription_id = candidate.subscription_id
        AND newer.id <> candidate.id
        AND ((newer.starts_at, newer.created_at) > (candidate.starts_at, candidate.created_at)
          OR ((newer.starts_at, newer.created_at) = (candidate.starts_at, candidate.created_at)
            AND CASE WHEN opening.prior IS NOT NULL THEN NOT (opening.prior->'windows' ? newer.id::text)
              ELSE newer.resumed_at IS NULL OR newer.resumed_at > candidate.starts_at END))
    )
    AND NOT EXISTS (
      SELECT 1 FROM public.subscription_events transition
      LEFT JOIN opening ON true
      WHERE transition.subscription_id = candidate.subscription_id
        AND transition.id IS DISTINCT FROM candidate.event_id
        AND transition.event_type IN (
          'subscription.customer_self_service.pause', 'subscription.customer_self_service.resume',
          'subscription.customer_self_service.cancel', 'subscription.customer_self_service.reactivate',
          'subscription.system.auto_resume', 'dunning_ladder_exhausted', 'subscription.paused'
        )
        AND ((transition.occurred_at, transition.created_at) > (candidate.starts_at, candidate.created_at)
          OR ((transition.occurred_at, transition.created_at) = (candidate.starts_at, candidate.created_at)
            AND CASE WHEN opening.prior IS NOT NULL THEN NOT (opening.prior->'events' ? transition.id::text)
              -- An old window can prove its own close, even without the new ordering evidence.
              ELSE NOT EXISTS (
                SELECT 1 FROM public.subscription_pause_windows closed
                WHERE closed.subscription_id=candidate.subscription_id
                  AND closed.resumed_at<=candidate.starts_at
                  AND (closed.event_id=transition.id OR (
                    transition.event_type='subscription.customer_self_service.resume'
                    AND closed.resumed_at=transition.occurred_at
                    AND (closed.starts_at,closed.created_at)<=(candidate.starts_at,candidate.created_at)))
              ) END))
    );
$$;
REVOKE ALL ON FUNCTION public.subscription_pause_window_is_current(public.subscription_pause_windows) FROM PUBLIC;

DO $$ BEGIN
 IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='service_role') THEN
  EXECUTE 'GRANT EXECUTE ON FUNCTION public.subscription_pause_preset_duration(text,jsonb), public.subscription_pause_window_is_current(public.subscription_pause_windows) TO service_role';
 END IF;
END; $$;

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

CREATE OR REPLACE FUNCTION public.customer_subscription_pause_as_actor(
  p_subscription_id uuid,
  p_idempotency_key text,
  p_pause_preset text DEFAULT 'indefinite',
  p_reason text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_principal_id uuid;
  v_client_id uuid;
  v_command_key text;
  v_key_identity jsonb;
  v_existing public.subscription_events%ROWTYPE;
BEGIN
  IF p_idempotency_key IS NULL
    OR p_idempotency_key <> btrim(p_idempotency_key)
    OR char_length(p_idempotency_key) NOT BETWEEN 8 AND 180
  THEN
    RAISE EXCEPTION 'subscription_lifecycle_invalid_idempotency_key' USING ERRCODE = '22023';
  END IF;
  IF starts_with(p_idempotency_key, 'command:') THEN
    RAISE EXCEPTION 'subscription_command_reserved_idempotency_key' USING ERRCODE = '22023';
  END IF;

  IF p_pause_preset IS NULL
    OR p_pause_preset NOT IN ('2_weeks', '1_month', '2_months', 'indefinite')
  THEN
    RAISE EXCEPTION 'subscription_lifecycle_invalid_transition' USING ERRCODE = '22023';
  END IF;

  IF p_reason IS NOT NULL
    AND (btrim(p_reason) = '' OR char_length(p_reason) > 500)
  THEN
    RAISE EXCEPTION 'subscription_lifecycle_invalid_transition' USING ERRCODE = '22023';
  END IF;

  v_principal_id := auth.uid();
  IF v_principal_id IS NULL THEN
    RAISE EXCEPTION 'subscription_lifecycle_not_found' USING ERRCODE = '22023';
  END IF;

  SELECT client.id
    INTO v_client_id
    FROM public.clients AS client
   WHERE client.principal_id = v_principal_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'subscription_lifecycle_not_found' USING ERRCODE = '22023';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(v_principal_id::text||':'||p_idempotency_key,0));

  -- Serialize ownership, legacy replay and the lifecycle write on the same row.
  PERFORM 1 FROM public.subscriptions
   WHERE id = p_subscription_id AND client_id = v_client_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'subscription_lifecycle_forbidden' USING ERRCODE = '22023';
  END IF;
  IF EXISTS (SELECT 1 FROM public.subscription_command_receipts r
    WHERE r.actor_id=v_principal_id AND r.idempotency_key=p_idempotency_key
      AND r.command->>'action'='set_pause_resume_date' AND r.status='applied') THEN
    RAISE EXCEPTION 'subscription_lifecycle_idempotency_conflict' USING ERRCODE = '23505';
  END IF;
  v_command_key := 'command:' || encode(sha256(convert_to(
    v_principal_id::text || ':' || p_idempotency_key, 'UTF8')), 'hex');
  v_key_identity := jsonb_build_object('derivation', 'principal-sha256.v1', 'actorId', v_principal_id);
  SELECT * INTO v_existing FROM public.subscription_events
   WHERE subscription_id = p_subscription_id AND idempotency_key = v_command_key;
  IF FOUND THEN
    IF COALESCE(v_existing.payload->'commandKeyIdentity', v_existing.payload#>'{payload,commandKeyIdentity}') IS DISTINCT FROM v_key_identity THEN
      RAISE EXCEPTION 'subscription_command_ambiguous_idempotency_key' USING ERRCODE = '23505';
    END IF;
    IF v_existing.event_type <> 'subscription.customer_self_service.pause'
      OR v_existing.payload->>'action' IS DISTINCT FROM 'pause'
    THEN
      RAISE EXCEPTION 'subscription_lifecycle_idempotency_conflict' USING ERRCODE = '23505';
    END IF;
  ELSE
    SELECT * INTO v_existing FROM public.subscription_events
     WHERE subscription_id = p_subscription_id AND idempotency_key = p_idempotency_key;
    IF FOUND THEN
      IF COALESCE(v_existing.payload->'commandKeyIdentity', v_existing.payload#>'{payload,commandKeyIdentity}') IS NOT NULL THEN
        RAISE EXCEPTION 'subscription_command_ambiguous_idempotency_key' USING ERRCODE = '23505';
      END IF;
      IF starts_with(v_existing.event_type, 'subscription.customer_self_service.') THEN
        IF v_existing.event_type <> 'subscription.customer_self_service.pause'
          OR v_existing.payload->>'action' IS DISTINCT FROM 'pause'
        THEN
          RAISE EXCEPTION 'subscription_lifecycle_idempotency_conflict' USING ERRCODE = '23505';
        END IF;
      ELSE
        -- A system row at the raw key belongs to its producer, never this command.
        v_existing := NULL;
      END IF;
    END IF;
  END IF;

  IF EXISTS (SELECT 1 FROM public.subscription_edit_quotes
    WHERE subscription_id = p_subscription_id AND idempotency_key = v_command_key
      AND command_key_identity IS DISTINCT FROM v_key_identity)
  THEN
    RAISE EXCEPTION 'subscription_command_ambiguous_idempotency_key' USING ERRCODE = '23505';
  END IF;
  IF EXISTS (SELECT 1 FROM public.subscription_edit_quotes
    WHERE subscription_id = p_subscription_id
      AND (idempotency_key = v_command_key
        OR (idempotency_key = p_idempotency_key AND command_key_identity IS NULL)))
  THEN
    RAISE EXCEPTION 'subscription_lifecycle_idempotency_conflict' USING ERRCODE = '23505';
  END IF;
  IF v_existing.id IS NOT NULL THEN
    -- Only a proved same-action event supplies the replay identity.
    IF EXISTS (SELECT 1 FROM public.subscription_command_receipts r
    WHERE r.actor_id=v_principal_id AND r.idempotency_key=p_idempotency_key
      AND r.command->>'action'='set_pause_resume_date' AND r.status='applied') THEN
    RAISE EXCEPTION 'subscription_lifecycle_idempotency_conflict' USING ERRCODE = '23505';
  END IF;
  v_command_key := v_existing.idempotency_key;
  END IF;

  PERFORM public.subscription_pause_close_recovery(v_client_id,v_command_key,p_subscription_id,statement_timestamp());

  -- Closing an unpaid order queues this deferred invoker check. Fire it while
  -- the fixed actor wrapper still has owner authority, then restore deferral.
  -- No item or adjustment rows are written by the closure.
  SET CONSTRAINTS public.trg_commerce_orders_line_sum IMMEDIATE;
  SET CONSTRAINTS public.trg_commerce_orders_line_sum DEFERRED;

  RETURN public.subscription_apply_lifecycle_action(
    v_client_id,
    v_command_key,
    p_subscription_id,
    'pause',
    jsonb_build_object('pausePreset', p_pause_preset, 'reason', p_reason, 'commandKeyIdentity', v_key_identity),
    statement_timestamp()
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
  IF p_action='pause' THEN
   PERFORM public.subscription_pause_close_recovery(p_client_id,event_key,s.id,p_now);
  END IF;
  IF p_action<>'cancel' AND EXISTS(SELECT 1 FROM public.subscription_dunning_cases WHERE subscription_id=s.id AND status='open') THEN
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
  IF p_action IN ('cancel','resume','skip_next_cycle','slide_next_cycle','order_now','reactivate')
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
   UPDATE public.subscriptions SET status='active',next_cycle_at=target,ended_at=NULL,cancellation_reason=NULL,
    template_version=template_version+CASE WHEN p_action='reactivate' THEN 1 ELSE 0 END,updated_at=p_now WHERE id=s.id RETURNING * INTO s;
  ELSIF p_action IN ('pause','resume','skip_next_cycle','slide_next_cycle','cancel') THEN
   IF p_action='cancel' THEN
    IF EXISTS(SELECT 1 FROM public.subscription_renewal_operations WHERE subscription_id=s.id
      AND attempt_prepared_at IS NOT NULL AND state NOT IN ('succeeded','refused'))
     OR EXISTS(SELECT 1 FROM public.subscription_retry_obligations WHERE subscription_id=s.id AND state='prepared') THEN
     RAISE EXCEPTION 'subscription_command_payment_blocked' USING ERRCODE='22023';
    END IF;
    UPDATE public.subscription_dunning_notifications SET status='skipped',recovery_url_path=NULL,
     error='subscription_cancelled',updated_at=p_now WHERE status='queued' AND case_id IN
      (SELECT id FROM public.subscription_dunning_cases WHERE subscription_id=s.id AND status='open');
    UPDATE public.commerce_checkout_recovery_tokens SET revoked_at=p_now WHERE revoked_at IS NULL AND order_id IN
      (SELECT orders.id FROM public.commerce_orders orders JOIN public.subscription_dunning_cases cases
        ON cases.cycle_id=orders.subscription_cycle_id WHERE cases.subscription_id=s.id AND cases.status='open');
    UPDATE public.subscription_dunning_cases SET status='cancelled',next_retry_at=NULL,updated_at=p_now
     WHERE subscription_id=s.id AND status='open';
   END IF;
   IF p_action IN ('skip_next_cycle','slide_next_cycle') AND NOT (CASE WHEN public.subscription_method_uses_recorded_refs(s.id)
    THEN public.subscription_method_chargeable_unattended(s.id,now()) ELSE EXISTS(
     SELECT 1 FROM public.subscription_method_states WHERE subscription_id=s.id AND health_state='healthy') END) THEN
    RAISE EXCEPTION 'subscription_command_payment_blocked' USING ERRCODE='22023';
   END IF;
   -- Do not move away from a current payment obligation on resume.
   IF p_action='resume' AND s.status='paused' THEN
    PERFORM public.subscription_terminalize_unpaid_artifacts(s.id,p_now,'subscription_resumed','skipped');
   END IF;
   IF p_action='resume' THEN PERFORM public.subscription_lifecycle_assert_unlocked_cycle(s.id,s.next_cycle_at); END IF;
   IF p_action='cancel' THEN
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
   IF p_action='cancel' THEN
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

CREATE OR REPLACE FUNCTION public.subscription_auto_resume_due(
  p_limit integer,
  p_now timestamptz DEFAULT now()
)
RETURNS jsonb
LANGUAGE plpgsql
SET search_path = public, pg_catalog, pg_temp
AS $$
DECLARE
 v_row record; v_window public.subscription_pause_windows;
 v_subscription public.subscriptions; v_next_cycle_at timestamptz;
 v_event_id uuid; v_scanned integer:=0; v_resumed integer:=0;
 v_skipped integer:=0; v_failed integer:=0;
BEGIN
 FOR v_row IN
  SELECT w.id AS pause_window_id,w.subscription_id
  FROM public.subscription_pause_windows w JOIN public.subscriptions s ON s.id=w.subscription_id
  WHERE s.status='paused' AND w.resumed_at IS NULL AND w.ends_at IS NOT NULL AND w.ends_at<=p_now
   AND public.subscription_pause_window_is_current(w)
  ORDER BY w.ends_at,w.id
  LIMIT LEAST(GREATEST(COALESCE(p_limit,100),1),500)
  FOR UPDATE OF s SKIP LOCKED
 LOOP
  BEGIN
   SELECT * INTO v_window FROM public.subscription_pause_windows w WHERE w.id=v_row.pause_window_id
    FOR UPDATE SKIP LOCKED;
   IF NOT FOUND THEN CONTINUE; END IF;
   v_scanned:=v_scanned+1;
   IF v_window.ends_at IS NULL OR v_window.ends_at>p_now
    OR NOT public.subscription_pause_window_is_current(v_window) THEN
    v_skipped:=v_skipped+1;
    CONTINUE;
   END IF;
   SELECT * INTO v_subscription FROM public.subscriptions WHERE id=v_row.subscription_id FOR UPDATE;
   IF NOT FOUND OR v_subscription.status<>'paused'
    OR NOT (CASE WHEN public.subscription_method_uses_recorded_refs(v_row.subscription_id) THEN public.subscription_method_chargeable_unattended(v_row.subscription_id,now()) ELSE EXISTS(SELECT 1 FROM public.subscription_method_states ms WHERE ms.subscription_id=v_row.subscription_id AND ms.health_state='healthy') END)
    OR v_subscription.next_cycle_at IS NULL OR coalesce(v_subscription.cadence_days,0)<=0
    OR NOT EXISTS(SELECT 1 FROM public.subscription_lines l WHERE l.subscription_id=v_row.subscription_id)
    OR EXISTS(SELECT 1 FROM public.subscription_dunning_cases c WHERE c.subscription_id=v_row.subscription_id AND c.status='open')
    OR EXISTS(SELECT 1 FROM public.subscription_cycles c WHERE c.subscription_id=v_row.subscription_id
      AND c.status='paid' AND c.scheduled_at=v_subscription.next_cycle_at)
    -- The native obligation keeps retry/failed state on a payment_pending cycle.
    OR EXISTS(SELECT 1 FROM public.subscription_cycles c WHERE c.subscription_id=v_row.subscription_id AND c.status='payment_pending')
    OR EXISTS(SELECT 1 FROM public.commerce_orders o LEFT JOIN public.subscription_cycles c ON c.id=o.subscription_cycle_id
      WHERE (c.subscription_id=v_row.subscription_id
       OR EXISTS(SELECT 1 FROM public.subscription_renewal_operations op WHERE op.id=o.renewal_operation_id AND op.subscription_id=v_row.subscription_id)
       OR EXISTS(SELECT 1 FROM public.subscription_activations a WHERE a.order_id=o.id AND a.subscription_id=v_row.subscription_id))
       AND o.status IN ('paid','fulfillment_pending','fulfilled')
       AND ((c.subscription_id=v_row.subscription_id AND c.scheduled_at=v_subscription.next_cycle_at)
        OR (o.subscription_cycle_id IS NULL AND (
         EXISTS(SELECT 1 FROM public.subscription_renewal_operations op WHERE op.id=o.renewal_operation_id
          AND op.state NOT IN ('succeeded','refused'))
         OR EXISTS(SELECT 1 FROM public.subscription_activations a WHERE a.order_id=o.id
          AND a.state NOT IN ('active','compensated'))))))
   THEN
    v_skipped:=v_skipped+1;
    CONTINUE;
   END IF;
   v_next_cycle_at:=GREATEST(v_subscription.next_cycle_at+(v_window.ends_at-v_window.starts_at),p_now);
   INSERT INTO public.subscription_events(subscription_id,event_type,idempotency_key,payload,occurred_at)
   VALUES(v_row.subscription_id,'subscription.system.auto_resume','subscription_auto_resume:'||v_row.pause_window_id::text,
    jsonb_build_object('action','auto_resume','pauseWindowId',v_row.pause_window_id,'pausePreset',v_window.pause_preset,
     'resumeAt',v_window.ends_at,'nextCycleAt',v_next_cycle_at,'policy',jsonb_build_object(
      'requiresPaymentMethod',true,'blocksOpenDunning',true,'blocksLockedUpcomingCycle',true)),p_now)
   ON CONFLICT(subscription_id,idempotency_key) DO NOTHING RETURNING id INTO v_event_id;
   IF NOT FOUND THEN
    v_skipped:=v_skipped+1;
    CONTINUE;
   END IF;
   UPDATE public.subscriptions SET status='active',next_cycle_at=v_next_cycle_at,updated_at=p_now WHERE id=v_row.subscription_id;
   UPDATE public.subscription_pause_windows SET resumed_at=p_now,updated_at=p_now,event_id=coalesce(v_event_id,event_id)
    WHERE id=v_row.pause_window_id AND resumed_at IS NULL;
   v_resumed:=v_resumed+1;
  EXCEPTION WHEN OTHERS THEN
   v_failed:=v_failed+1;
  END;
 END LOOP;
 RETURN jsonb_build_object('ok',v_failed=0,'scanned',v_scanned,'resumed',v_resumed,'skippedRows',v_skipped,'failed',v_failed);
END;
$$;

CREATE OR REPLACE FUNCTION public.dunning_lifecycle_pause_reminder_dispatch(p_limit integer,p_pause_window_seconds integer)
RETURNS jsonb LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  due record;
  window_key text;
  date_edited boolean;
  covered boolean;
  inserted integer;
  scanned integer := 0;
  queued integer := 0;
  skipped integer := 0;
  failed integer := 0;
BEGIN
  IF p_pause_window_seconds IS NULL OR p_pause_window_seconds<=0 THEN RAISE EXCEPTION 'subscription_notice_options_invalid'; END IF;
  FOR due IN
    SELECT w.id,w.subscription_id,w.ends_at,public.subscription_pause_reminder_facts(w.id) AS facts
    FROM public.subscription_pause_windows w JOIN public.subscriptions s ON s.id=w.subscription_id
    WHERE s.status='paused' AND w.ends_at>now() AND w.ends_at<=now()+make_interval(secs=>p_pause_window_seconds)
      AND public.subscription_pause_window_is_current(w)
    ORDER BY w.ends_at,w.id LIMIT greatest(coalesce(p_limit,0),0)
  LOOP
    scanned := scanned + 1;
    window_key := 'subscription_pause_reminder:'||due.id::text;
    date_edited := EXISTS (
      SELECT 1 FROM public.subscription_events edit WHERE edit.subscription_id=due.subscription_id
        AND edit.event_type='subscription.customer_self_service.set_pause_resume_date'
        AND edit.payload->>'pauseWindowId'=due.id::text
    );
    BEGIN
      covered := EXISTS (
        SELECT 1 FROM public.outbox_events legacy
        WHERE legacy.event_type='subscription.pause_reminder_due' AND legacy.idempotency_key=window_key
          AND CASE WHEN legacy.event_type='subscription.pause_reminder_due' AND legacy.idempotency_key=window_key THEN
            CASE WHEN legacy.payload->>'pauseEndsAt' IS NULL THEN NOT date_edited
              ELSE (legacy.payload->>'pauseEndsAt')::timestamptz=due.ends_at END
            ELSE false END
      ) OR EXISTS (
        SELECT 1 FROM public.subscription_events legacy
        WHERE legacy.subscription_id=due.subscription_id AND legacy.event_type='subscription.pause_reminder_due'
          AND legacy.idempotency_key='pause-reminder:'||due.id::text
          AND CASE WHEN legacy.subscription_id=due.subscription_id AND legacy.event_type='subscription.pause_reminder_due'
            AND legacy.idempotency_key='pause-reminder:'||due.id::text THEN
            CASE WHEN legacy.payload->>'pauseEndsAt' IS NULL THEN NOT date_edited
              ELSE (legacy.payload->>'pauseEndsAt')::timestamptz=due.ends_at END
            ELSE false END
      );
    EXCEPTION WHEN data_exception THEN
      -- A bad legacy timestamp belongs to this window, including bad zone offsets.
      failed := failed + 1;
      CONTINUE;
    END;
    IF covered OR (NOT date_edited AND EXISTS (
      SELECT 1 FROM public.subscription_reminder_ledger legacy
      WHERE legacy.subscription_id=due.subscription_id AND legacy.reminder_kind='pause_ending'
        AND legacy.reminder_day=(due.ends_at AT TIME ZONE 'UTC')::date
    )) THEN
      skipped := skipped + 1;
      CONTINUE;
    END IF;
    INSERT INTO public.outbox_events(aggregate_type,aggregate_id,event_type,idempotency_key,payload)
    VALUES ('subscription_notice',due.subscription_id,'subscription.pause_reminder_due',
      window_key||':'||extract(epoch FROM due.ends_at)::text,due.facts)
    ON CONFLICT(event_type,idempotency_key) DO NOTHING;
    GET DIAGNOSTICS inserted = ROW_COUNT;
    queued := queued + inserted;
    skipped := skipped + 1 - inserted;
  END LOOP;
  RETURN jsonb_build_object('ok',failed=0,'scanned',scanned,'queued',queued,'sent',0,'skipped',skipped,'failed',failed);
END;
$$;

CREATE OR REPLACE VIEW public.subscription_retention_outcomes AS
 SELECT e.id AS event_id,e.subscription_id,e.event_type,e.occurred_at,
 nullif(e.payload#>>'{payload,survey,reasonCode}','') AS cancel_reason_code,
 nullif(e.payload#>>'{payload,survey,comment}','') AS cancel_comment,
 nullif(e.payload#>>'{payload,survey,acceptedSaveOfferId}','') AS accepted_save_offer_id,
 nullif(e.payload#>>'{payload,saveOffer,offerId}','') AS save_offer_id,
 nullif(e.payload#>>'{payload,saveOffer,kind}','') AS save_offer_kind,
 CASE e.payload#>>'{payload,saveOffer,accepted}' WHEN 'true' THEN true WHEN 'false' THEN false ELSE NULL END AS save_offer_accepted,
 nullif(e.payload#>>'{payload,saveOffer,externalOfferRef}','') AS external_offer_ref
 FROM public.subscription_events e
 WHERE e.event_type = 'subscription.customer_self_service.set_pause_resume_date'
    OR (e.event_type IN ('subscription.customer_self_service.cancel','subscription.customer_self_service.pause')
      AND (e.payload#>'{payload,survey}' IS NOT NULL OR e.payload#>'{payload,saveOffer}' IS NOT NULL))
    OR (e.event_type IN ('subscription.customer_self_service.skip_next_cycle',
       'subscription.customer_self_service.slide_next_cycle','subscription.customer_self_service.resize_bundle')
      AND (jsonb_typeof(e.payload#>'{payload,survey}') = 'object'
        OR jsonb_typeof(e.payload#>'{payload,saveOffer}') = 'object'));
