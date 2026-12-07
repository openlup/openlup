-- Close historical/imported expired dunning cases on native resume/cancel/reactivate (SUB-2)
-- and close active stock-wait cases on non-stock preflight renewal refusal (SUB-3).
-- Preserves existing signatures, owners, ACLs and search paths.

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
   IF p_action='reactivate' THEN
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
   IF p_action='cancel' THEN
    IF EXISTS(SELECT 1 FROM public.subscription_renewal_operations WHERE subscription_id=s.id
      AND attempt_prepared_at IS NOT NULL AND state NOT IN ('succeeded','refused'))
     OR EXISTS(SELECT 1 FROM public.subscription_retry_obligations WHERE subscription_id=s.id AND state='prepared') THEN
     RAISE EXCEPTION 'subscription_command_payment_blocked' USING ERRCODE='22023';
    END IF;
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
   IF p_action='resume' AND s.status='paused' THEN
    PERFORM public.subscription_terminalize_unpaid_artifacts(s.id,p_now,'subscription_resumed','skipped');
   END IF;
   IF p_action='resume' THEN PERFORM public.subscription_lifecycle_assert_unlocked_cycle(s.id,s.next_cycle_at); END IF;
   IF p_action='resume' AND s.status='paused' THEN
    UPDATE public.subscription_dunning_notifications SET status='skipped',recovery_url_path=NULL,
     error='subscription_resumed',updated_at=p_now WHERE status='queued' AND case_id IN
      (SELECT id FROM public.subscription_dunning_cases WHERE subscription_id=s.id AND status='expired');
    UPDATE public.commerce_checkout_recovery_tokens SET revoked_at=p_now WHERE revoked_at IS NULL AND order_id IN
      (SELECT orders.id FROM public.commerce_orders orders JOIN public.subscription_dunning_cases cases
        ON cases.cycle_id=orders.subscription_cycle_id WHERE cases.subscription_id=s.id AND cases.status='expired');
    UPDATE public.subscription_dunning_cases SET status='cancelled',next_retry_at=NULL,expired_at=NULL,updated_at=p_now
     WHERE subscription_id=s.id AND status='expired';
   END IF;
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

CREATE OR REPLACE FUNCTION public.subscription_refuse_renewal_preflight(
  p_operation_id uuid,
  p_claim_token uuid,
  p_reason text,
  p_occurred_at timestamptz DEFAULT now()
)
RETURNS jsonb
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_operation public.subscription_renewal_operations%ROWTYPE;
  v_now timestamptz := COALESCE(p_occurred_at, now());
  v_stock_wait_escalation boolean := false;
BEGIN
  IF p_operation_id IS NULL OR p_claim_token IS NULL
    OR btrim(COALESCE(p_reason, '')) = '' OR char_length(p_reason) > 180
  THEN
    RAISE EXCEPTION 'subscription_renewal_preflight_refusal_invalid_input' USING ERRCODE = '22023';
  END IF;
  SELECT * INTO v_operation FROM public.subscription_renewal_operations
   WHERE id = p_operation_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'subscription_renewal_preflight_refusal_not_found' USING ERRCODE = '22023';
  END IF;
  IF v_operation.operation_fingerprint IS NULL THEN
    RAISE EXCEPTION 'subscription_renewal_preflight_refusal_fingerprint_missing' USING ERRCODE = '23505';
  END IF;
  IF v_operation.state = 'refused' THEN
    v_stock_wait_escalation :=
      v_operation.terminal_reason IN ('inventory_unavailable', 'reservation_expired')
      AND p_reason NOT IN ('inventory_unavailable', 'reservation_expired')
      AND v_operation.claim_token = p_claim_token
      AND v_operation.lease_expires_at <= v_now
      AND v_operation.attempt_prepared_at IS NULL
      AND v_operation.external_attempt_ref IS NULL
      AND v_operation.external_attempt_acknowledged_at IS NULL
      AND NOT EXISTS (SELECT 1 FROM public.subscription_cycles WHERE renewal_operation_id = v_operation.id)
      AND NOT EXISTS (SELECT 1 FROM public.commerce_orders WHERE renewal_operation_id = v_operation.id)
      AND NOT EXISTS (SELECT 1 FROM public.commerce_settlement_intents WHERE renewal_operation_id = v_operation.id)
      AND NOT EXISTS (
        SELECT 1 FROM public.subscription_renewal_outcomes
         WHERE renewal_operation_id = v_operation.id
           AND (outcome <> 'refused'
             OR reason IS NULL
             OR reason NOT IN ('inventory_unavailable', 'reservation_expired')
             OR external_ref IS NOT NULL
             OR operation_fingerprint <> v_operation.operation_fingerprint
             OR event_key NOT IN (v_operation.identity_key || ':inventory', v_operation.identity_key || ':reservation-expired'))
      );
    IF NOT v_stock_wait_escalation THEN
      RETURN public.subscription_renewal_operation_response(
        v_operation, false, true, 'preflight_refusal_replay');
    END IF;
  ELSIF v_operation.claim_token <> p_claim_token
    OR v_operation.lease_expires_at <= v_now
    OR v_operation.state NOT IN ('claimed', 'reserved')
  THEN
    RAISE EXCEPTION 'subscription_renewal_preflight_refusal_stale_claim' USING ERRCODE = '40001';
  END IF;
  IF p_reason NOT IN ('inventory_unavailable', 'reservation_expired') THEN
    UPDATE public.subscription_stock_wait_cases
       SET state = 'closed',
           closed_at = COALESCE(closed_at, v_now),
           block_reason = p_reason,
           last_checked_at = v_now
     WHERE renewal_operation_id = p_operation_id
       AND state IN ('waiting', 'stock_secured');
  END IF;
  UPDATE public.fulfillment_inventory_reservations
     SET status = 'released', terminal_reason = p_reason,
         expires_at = NULL, updated_at = v_now
   WHERE renewal_operation_id = p_operation_id AND status = 'held';
  INSERT INTO public.subscription_renewal_outcomes (
    renewal_operation_id, operation_fingerprint, event_key, outcome, reason, occurred_at
  ) VALUES (
    v_operation.id, v_operation.operation_fingerprint,
    v_operation.identity_key || ':preflight-refusal', 'refused', p_reason,
    v_now);
  UPDATE public.subscription_renewal_operations
     SET state = 'refused', terminal_outcome = 'refused', terminal_reason = p_reason,
         terminal_at = v_now, updated_at = v_now
   WHERE id = p_operation_id RETURNING * INTO v_operation;
  RETURN public.subscription_renewal_operation_response(
    v_operation, false, false, 'preflight_refused');
END;
$$;
