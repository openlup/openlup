CREATE OR REPLACE FUNCTION public.subscription_retry_apply_failure(p_operation_id uuid,p_key text,p_input jsonb,p_cadence jsonb)
RETURNS jsonb LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE op public.subscription_renewal_operations; o public.subscription_retry_obligations;
 r public.subscription_retry_receipts; c public.subscription_cycles; i public.commerce_settlement_intents;
 at_time timestamptz := (p_input->>'occurredAt')::timestamptz; seq integer := (p_input->>'attemptSequence')::integer;
 next_time timestamptz; result jsonb; hours numeric;
BEGIN
 PERFORM 1 FROM public.subscriptions WHERE id=(SELECT subscription_id FROM public.subscription_renewal_operations WHERE id=p_operation_id) FOR UPDATE;
 SELECT * INTO op FROM public.subscription_renewal_operations WHERE id=p_operation_id FOR UPDATE;
 IF op.id IS NULL OR at_time IS NULL OR seq IS NULL OR btrim(COALESCE(p_key,''))='' OR
  btrim(COALESCE(p_input->>'evidenceKey',''))='' OR (p_input->>'firstRecordedAt')::timestamptz IS NULL OR
  (p_input->>'logicalCycleNumber')::integer IS NULL OR (p_input->>'logicalCycleNumber')::integer<1 THEN
  RAISE EXCEPTION 'subscription_retry_invalid_input' USING ERRCODE='22023'; END IF;
 SELECT * INTO o FROM public.subscription_retry_obligations WHERE renewal_operation_id=op.id FOR UPDATE;
 SELECT * INTO r FROM public.subscription_retry_receipts WHERE receipt_key=p_key;
 IF r.id IS NOT NULL THEN
  IF r.obligation_id IS DISTINCT FROM o.id OR r.kind<>'failure' OR r.input<>p_input THEN RAISE EXCEPTION 'subscription_retry_replay_conflict' USING ERRCODE='23505'; END IF;
  RETURN r.result;
 END IF;
 SELECT * INTO c FROM public.subscription_cycles WHERE renewal_operation_id=op.id FOR UPDATE;
 SELECT * INTO i FROM public.commerce_settlement_intents WHERE renewal_operation_id=op.id FOR UPDATE;
 IF p_input->>'reason'='provider_execution_indeterminate' THEN
  RAISE EXCEPTION 'subscription_retry_definite_decline_required' USING ERRCODE='22023'; END IF;
 IF c.id IS NULL OR i.id IS NULL OR c.status<>'payment_pending' OR i.status='settled' THEN
  RAISE EXCEPTION 'subscription_retry_not_unpaid' USING ERRCODE='22023'; END IF;
 INSERT INTO public.subscription_retry_obligations(renewal_operation_id,subscription_id,cycle_id,order_id,settlement_intent_id,
  logical_cycle_number,identity_key,operation_fingerprint,scheduled_at,cycle_snapshot)
 VALUES(op.id,op.subscription_id,c.id,i.order_id,i.id,(p_input->>'logicalCycleNumber')::integer,
  op.identity_key,op.operation_fingerprint,op.scheduled_at,op.cycle_snapshot)
 ON CONFLICT (renewal_operation_id) DO NOTHING;
 SELECT * INTO o FROM public.subscription_retry_obligations WHERE renewal_operation_id=op.id FOR UPDATE;
 SELECT * INTO r FROM public.subscription_retry_receipts WHERE receipt_key=p_key;
 IF r.id IS NOT NULL THEN
  IF r.obligation_id<>o.id OR r.kind<>'failure' OR r.input<>p_input THEN RAISE EXCEPTION 'subscription_retry_replay_conflict' USING ERRCODE='23505'; END IF;
  RETURN r.result;
 END IF;
 IF o.attempt_sequence<>seq OR o.logical_cycle_number<>(p_input->>'logicalCycleNumber')::integer OR o.state='recovered' OR
  EXISTS(SELECT 1 FROM public.subscription_retry_receipts WHERE obligation_id=o.id AND kind='failure' AND
   (attempt_sequence=seq OR input->>'evidenceKey'=p_input->>'evidenceKey')) THEN
  RAISE EXCEPTION 'subscription_retry_attempt_conflict' USING ERRCODE='23505'; END IF;
 IF seq=0 THEN
  IF op.state='attempt_prepared' THEN
   PERFORM public.commerce_record_subscription_renewal_outcome(op.id,p_key,op.operation_fingerprint,'refused',
    op.external_attempt_ref,p_input->>'reason',at_time);
  ELSIF op.state<>'refused' OR NOT EXISTS(SELECT 1 FROM public.subscription_renewal_outcomes
   WHERE renewal_operation_id=op.id AND outcome='refused') OR op.attempt_prepared_at IS NULL THEN
   RAISE EXCEPTION 'subscription_retry_definite_decline_required' USING ERRCODE='22023';
  ELSE
   at_time:=op.terminal_at;
  END IF;
 ELSE
  IF o.state<>'prepared' OR btrim(COALESCE(p_input->>'externalRef',''))='' OR
   btrim(COALESCE(p_input->>'evidenceKey',''))='' OR (p_input->>'firstRecordedAt')::timestamptz IS NULL THEN RAISE EXCEPTION 'subscription_retry_not_prepared' USING ERRCODE='22023'; END IF;
  -- As on the M07 truth rail, attempt evidence does not replace the
  -- aggregate's write-once external handle.
  PERFORM public.commerce_record_settlement(p_key||':settlement',i.id,'failed',NULL,p_input,at_time);
  UPDATE public.fulfillment_inventory_reservations SET status='released',terminal_reason='settlement_refused',updated_at=at_time
   WHERE renewal_operation_id=op.id AND status='committed';
 END IF;
 -- Trusted timing configuration never changes the terminating failure class.
 -- Receipt replay above retains the originally accepted schedule.
 IF jsonb_typeof(p_cadence) IS DISTINCT FROM 'object'
  OR (p_cadence - 'backoffHours') <> '{}'::jsonb
  OR jsonb_typeof(p_cadence->'backoffHours') IS DISTINCT FROM 'array' THEN
  RAISE EXCEPTION 'subscription_retry_cadence_invalid' USING ERRCODE='22023';
 END IF;
 FOR result IN SELECT value FROM jsonb_array_elements(p_cadence->'backoffHours') LOOP
  IF jsonb_typeof(result)<>'number' THEN
   RAISE EXCEPTION 'subscription_retry_cadence_invalid' USING ERRCODE='22023';
  END IF;
  hours := result::text::numeric;
  IF hours<=0 OR hours>2147483647 THEN
   RAISE EXCEPTION 'subscription_retry_cadence_invalid' USING ERRCODE='22023';
  END IF;
 END LOOP;
 hours := (p_cadence->'backoffHours'->>o.retry_attempt)::numeric;
 next_time := CASE WHEN (p_input->>'failureClass' IN ('soft_retryable','soft_retry_delayed')) IS NOT TRUE
  OR p_input->>'reason' IN ('payment_method_revoked','payment_method_requires_action','off_session_sca_required','payment_method_invalid','missing_provider_method_ref')
  OR hours IS NULL OR o.retry_attempt>=3 THEN NULL
  WHEN p_input->>'failureClass'='soft_retry_delayed' THEN
    at_time+greatest(hours,(ARRAY[24,72,168])[o.retry_attempt+1])*interval '1 hour'
  ELSE at_time+hours*interval '1 hour' END;
 UPDATE public.subscription_retry_obligations SET retry_attempt=retry_attempt+1,state='waiting',next_retry_at=next_time,
  failure_class=p_input->>'failureClass',failure_reason=p_input->>'reason',failed_at=at_time,updated_at=at_time WHERE id=o.id RETURNING * INTO o;
 result:=to_jsonb(o);
 INSERT INTO public.subscription_retry_receipts(obligation_id,receipt_key,kind,attempt_sequence,input,result)
 VALUES(o.id,p_key,'failure',seq,p_input,result);
 RETURN result;
END;
$$;

CREATE OR REPLACE FUNCTION public.subscription_retry_decision(p_obligation uuid,p_now timestamptz,p_method text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  o public.subscription_retry_obligations;
  failure jsonb;
  code text;
  evidence_code text;
  route text;
  rung record;
  sequence_no integer:=0;
  last_failure integer;
  refused text[]:='{}';
  candidate text;
  dispatch_at timestamptz;
  needs_grant boolean;
  bound boolean;
  valid boolean;
  recorded public.payment_method_refs;
  sandbox public.subscription_method_states;
  attempt public.payment_provider_attempts;
  success_seen boolean;
BEGIN
  SELECT * INTO o FROM public.subscription_retry_obligations WHERE id=p_obligation;
  IF NOT FOUND OR o.state='recovered' THEN RETURN NULL; END IF;
  -- Verified success or capture review for any attempt on this intent means
  -- the outcome is unconfirmed, whatever history or carrier gap also exists.
  success_seen:=EXISTS (SELECT FROM public.payment_provider_attempt_evidence e WHERE e.settlement_intent_id=o.settlement_intent_id
      AND e.signature_verified AND e.event_type='payment.succeeded')
    OR EXISTS (SELECT FROM public.payment_provider_attempts a WHERE a.settlement_intent_id=o.settlement_intent_id
      AND public.payment_provider_capture_review_required(o.settlement_intent_id,a.id));
  IF success_seen OR o.failure_reason='provider_execution_indeterminate' THEN
    RETURN '{"route":"reconcile","reconcileReason":"payment_outcome_unconfirmed"}'::jsonb;
  END IF;
  -- A prepared attempt owns a new sequence but has no outcome yet. Reads
  -- reconcile it. A dispatch must revalidate the preceding refusal history.
  IF o.state='prepared' AND p_method IS NULL THEN
    RETURN '{"route":"reconcile","reconcileReason":"prepared"}'::jsonb;
  END IF;
  last_failure:=o.attempt_sequence-CASE WHEN o.state='prepared' THEN 1 ELSE 0 END;
  -- Replay immutable failures in sequence, including the original. Only the
  -- last attempt must still be active. A later soft failure cannot erase a stop.
  FOR rung IN SELECT r.attempt_sequence,r.input,p.input AS preparation
    FROM public.subscription_retry_receipts r LEFT JOIN public.subscription_retry_receipts p
      ON p.obligation_id=r.obligation_id AND p.kind='prepare' AND p.attempt_sequence=r.attempt_sequence
    WHERE r.obligation_id=o.id AND r.kind='failure' ORDER BY r.attempt_sequence LOOP
    failure:=rung.input;
    code:=failure->>'failureClass';
    IF rung.attempt_sequence<>sequence_no OR (sequence_no>0 AND rung.preparation IS NULL)
      OR (sequence_no=last_failure AND code IS DISTINCT FROM o.failure_class) THEN
      RETURN jsonb_build_object('route','reconcile','reconcileReason',
        CASE WHEN success_seen THEN 'payment_outcome_unconfirmed' ELSE 'attempt_history_gap' END);
    END IF;
    sequence_no:=sequence_no+1;
    IF NOT (failure ? 'paymentAttemptId') THEN
      IF failure->>'reason'='provider_webhook_failed' OR EXISTS (
        SELECT FROM public.payment_provider_states WHERE id=o.settlement_intent_id) THEN
        RETURN jsonb_build_object('route','reconcile','reconcileReason',
          CASE WHEN success_seen THEN 'payment_outcome_unconfirmed' ELSE 'legacy_carrier' END);
      END IF;
      IF code IN ('hard_do_not_retry','mandate_dead') AND rung.attempt_sequence>0 THEN
        refused:=array_append(refused,rung.preparation->>'paymentMethodRef');
      END IF;
      CONTINUE;
    END IF;
    SELECT a.* INTO attempt FROM public.payment_provider_states s
      JOIN public.payment_provider_attempts a ON a.settlement_intent_id=s.id AND a.payment_id=s.payment_id
      WHERE s.id=o.settlement_intent_id AND a.id::text=failure->>'paymentAttemptId'
        AND s.id::text=failure->>'paymentIntentId' AND a.provider=failure->>'provider'
        AND a.status='failed' AND s.status='failed'
        AND (rung.attempt_sequence<>last_failure OR a.id=s.active_attempt_id)
        AND (rung.attempt_sequence=0 OR (a.idempotency_key=rung.preparation->>'idempotencyKey'
          AND a.request_payload->>'paymentMethodRef'=rung.preparation->>'paymentMethodRef'));
    IF NOT FOUND OR public.payment_provider_capture_review_required(o.settlement_intent_id,attempt.id)
      OR EXISTS (SELECT FROM public.payment_provider_attempt_evidence e WHERE e.settlement_intent_id=o.settlement_intent_id
        AND e.signature_verified AND e.event_type='payment.succeeded') THEN
      RETURN '{"route":"reconcile","reconcileReason":"payment_outcome_unconfirmed"}'::jsonb;
    END IF;
    -- The verified webhook carrier historically omitted the class on apply.
    -- Only its exact accepted event can supply the missing neutral verdict.
    IF failure->>'reason'='provider_webhook_failed' THEN
      SELECT e.payload#>>'{openlupEvidence,refusal,code}' INTO evidence_code
      FROM public.payment_provider_attempt_evidence e
      WHERE e.settlement_intent_id=o.settlement_intent_id AND e.payment_attempt_id=attempt.id
        AND e.provider=attempt.provider AND e.provider_payment_id=attempt.provider_attempt_id
        AND e.id::text=failure->>'evidenceKey' AND e.signature_verified AND e.processing_status='processed'
        AND e.event_type='payment.failed' AND e.payload#>>'{openlupEvidence,kind}'='money'
        AND e.payload#>>'{openlupEvidence,outcome}'='failed'
        AND e.payload#>>'{openlupEvidence,fingerprint}'=e.event_fingerprint;
      IF NOT FOUND OR (evidence_code IS NOT NULL AND (evidence_code NOT IN
        ('hard_do_not_retry','mandate_dead','fix_and_retry_customer_action','sca_required','soft_retryable','soft_retry_delayed','indeterminate')
        OR (code IS NOT NULL AND code<>evidence_code))) THEN
        RETURN '{"route":"reconcile","reconcileReason":"failure_evidence_inconsistent"}'::jsonb;
      END IF;
      code:=coalesce(code,evidence_code);
    END IF;
    -- A later signal cannot replace the receipt or authorize a fresh charge.
    IF (attempt.failure_class IS NOT NULL AND attempt.failure_class IS DISTINCT FROM code)
      OR EXISTS (SELECT FROM public.payment_provider_attempt_evidence e
        WHERE e.settlement_intent_id=o.settlement_intent_id AND e.payment_attempt_id=attempt.id
          AND e.signature_verified AND e.event_type='payment.failed'
          AND e.payload#>>'{openlupEvidence,refusal,code}' IS NOT NULL
          AND e.payload#>>'{openlupEvidence,refusal,code}' IS DISTINCT FROM code) THEN
      RETURN '{"route":"reconcile","reconcileReason":"failure_evidence_inconsistent"}'::jsonb;
    END IF;
    IF code IN ('hard_do_not_retry','mandate_dead') THEN
      IF nullif(btrim(attempt.request_payload->>'paymentMethodRef'),'') IS NULL THEN
        RETURN '{"route":"reconcile","reconcileReason":"refused_method_unknown"}'::jsonb;
      END IF;
      refused:=array_append(refused,attempt.request_payload->>'paymentMethodRef');
    END IF;
  END LOOP;
  IF sequence_no<>last_failure+1 THEN RETURN jsonb_build_object('route','reconcile','reconcileReason',
    CASE WHEN success_seen THEN 'payment_outcome_unconfirmed' ELSE 'attempt_history_gap' END); END IF;
  IF o.state='prepared' THEN
    IF (p_method<>ALL(refused)) IS NOT TRUE OR o.renewal_quarantined_until>p_now OR EXISTS (
      SELECT FROM public.payment_method_recovery_authorities a
      LEFT JOIN public.commerce_checkout_recovery_tokens t ON t.id=a.token_id
      WHERE a.id=o.method_recovery_authority_id AND a.retry_attempt=o.retry_attempt
        AND (a.revoked_at IS NOT NULL OR a.method_ref IS DISTINCT FROM p_method
          OR a.dispatch_key IS NULL OR t.id IS NULL OR t.revoked_at IS NOT NULL OR t.expires_at<=p_now)
    ) THEN RETURN '{"route":"reconcile","reconcileReason":"payment_outcome_unconfirmed"}'::jsonb; END IF;
    RETURN '{"route":"reconcile","reconcileReason":"prepared"}'::jsonb;
  END IF;
  IF o.cycle_snapshot#>>'{pricingSnapshot,pricingMode}'='net_fixed' THEN
    RETURN jsonb_build_object('route','manual','failureClass',code);
  END IF;
  dispatch_at:=greatest(p_now,o.next_retry_at,o.renewal_quarantined_until);
  IF code IN ('sca_required','fix_and_retry_customer_action') OR o.failure_reason IN
    ('payment_method_revoked','payment_method_requires_action','off_session_sca_required','payment_method_invalid','missing_provider_method_ref') THEN
    RETURN jsonb_build_object('route','customer','failureClass',code);
  END IF;
  IF code='soft_retry_delayed' AND o.retry_attempt BETWEEN 1 AND 3
    AND o.next_retry_at<o.failed_at+(ARRAY[24,72,168])[o.retry_attempt]*interval '1 hour' THEN
    RETURN jsonb_build_object('route','manual','failureClass',code);
  END IF;
  needs_grant:=o.retry_attempt>=4 OR o.next_retry_at IS NULL
    OR (code IN ('soft_retryable','soft_retry_delayed')) IS NOT TRUE;
  -- An earlier rung's pointer is inert. Any grant on this rung must survive
  -- the same checks as freeze, even when the last failure was temporary.
  IF public.subscription_method_uses_recorded_refs(o.subscription_id) THEN
    SELECT * INTO recorded FROM public.payment_method_refs WHERE id=public.subscription_active_method_id(o.subscription_id);
    candidate:=recorded.provider_method_ref;
    SELECT a.case_id=o.case_id AND a.subscription_id=o.subscription_id AND a.cycle_id=o.cycle_id
      AND a.order_id=o.order_id AND a.used_at IS NOT NULL AND a.scheduled_at IS NOT NULL
      AND a.dispatch_key IS NULL AND a.revoked_at IS NULL AND a.method_id=recorded.id AND a.method_ref=candidate
      AND t.order_id=o.order_id AND t.revoked_at IS NULL AND t.expires_at>dispatch_at INTO valid
    FROM public.payment_method_recovery_authorities a LEFT JOIN public.commerce_checkout_recovery_tokens t ON t.id=a.token_id
    WHERE a.id=o.method_recovery_authority_id AND a.retry_attempt=o.retry_attempt;
    bound:=FOUND;
    IF NOT public.subscription_method_chargeable_unattended(o.subscription_id,dispatch_at) THEN candidate:=NULL; END IF;
  ELSE
    -- Only fresh prepare supplies a method. Never wait behind a transition
    -- holding the mirror while its event needs the subscription lock.
    IF p_method IS NOT NULL THEN
      SELECT * INTO sandbox FROM public.subscription_method_states WHERE subscription_id=o.subscription_id FOR SHARE NOWAIT;
    ELSE
      SELECT * INTO sandbox FROM public.subscription_method_states WHERE subscription_id=o.subscription_id;
    END IF;
    SELECT a.method_ref,a.consumed_at IS NULL AND a.authorized_at>=o.failed_at
      AND EXISTS(SELECT FROM public.commerce_checkout_recovery_tokens t WHERE t.id=a.token_id
        AND t.order_id=o.order_id AND t.expires_at>dispatch_at)
      AND r.id IS NOT NULL AND sandbox.health_state='healthy'
      AND (sandbox.method_ref IS NULL OR sandbox.method_ref=a.method_ref)
      AND (sandbox.evidence_ref IS NULL OR sandbox.evidence_ref=a.method_evidence_ref) INTO candidate,valid
    FROM public.subscription_retry_recovery_authorizations a
    LEFT JOIN public.subscription_retry_receipts r ON r.obligation_id=a.obligation_id AND r.kind='schedule'
      AND r.input->>'authorizationId'=a.id::text AND r.attempt_sequence=o.attempt_sequence
    WHERE a.obligation_id=o.id AND a.retry_attempt=o.retry_attempt;
    bound:=FOUND;
    IF NOT bound THEN
      -- A legacy subscription may have no mirror. Explicitly unhealthy methods cannot dispatch.
      IF sandbox.subscription_id IS NOT NULL AND sandbox.health_state IS DISTINCT FROM 'healthy' THEN
        candidate:=NULL;
      ELSIF sandbox.method_ref IS NULL AND cardinality(refused)=0 THEN
        RETURN jsonb_build_object('route',CASE WHEN needs_grant THEN 'customer' ELSE 'retry' END,'failureClass',code);
      ELSE
        candidate:=coalesce(sandbox.method_ref,p_method);
      END IF;
    END IF;
  END IF;
  IF candidate IS NULL OR (candidate<>ALL(refused)) IS NOT TRUE OR (p_method IS NOT NULL AND candidate<>p_method)
    OR ((needs_grant OR bound) AND valid IS NOT TRUE) THEN
    IF NOT needs_grant THEN RETURN jsonb_build_object('route','customer','failureClass',code,'methodUnavailable',true); END IF;
    route:='customer';
  ELSE
    route:=CASE WHEN needs_grant THEN 'authorized' ELSE 'retry' END;
  END IF;
  RETURN jsonb_build_object('route',route,'failureClass',code);
END;
$$;

CREATE OR REPLACE FUNCTION public.subscription_try_schedule_recovery_retry(p_case_id uuid,p_payment_method_ref text,p_requested_at timestamptz DEFAULT now(),p_entry text DEFAULT 'recovery_redeem')
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE case_row public.subscription_dunning_cases; subscription public.subscriptions; cycle public.subscription_cycles;
 obligation public.subscription_retry_obligations; method public.payment_method_refs; authority public.payment_method_recovery_authorities;
 admission text; bound public.payment_method_recovery_authorities; hint uuid; event_key text; inserted boolean;
BEGIN
 IF p_case_id IS NULL OR nullif(btrim(p_payment_method_ref),'') IS NULL OR p_requested_at IS NULL OR p_entry IS NULL OR p_entry NOT IN ('recovery_redeem','method_ref_webhook') THEN
  RAISE EXCEPTION 'subscription_recovery_retry_invalid_input' USING ERRCODE='22023'; END IF;
 SELECT subscription_id INTO hint FROM public.subscription_dunning_cases WHERE id=p_case_id;
 IF NOT FOUND THEN RETURN jsonb_build_object('scheduled',false,'reason','case_not_found'); END IF;
 SELECT * INTO subscription FROM public.subscriptions WHERE id=hint FOR UPDATE;
 SELECT * INTO case_row FROM public.subscription_dunning_cases WHERE id=p_case_id FOR UPDATE;
 IF case_row.status<>'open' OR subscription.status<>'active' THEN RETURN jsonb_build_object('scheduled',false,'reason','recovery_not_ready'); END IF;
 SELECT * INTO cycle FROM public.subscription_cycles WHERE id=case_row.cycle_id AND subscription_id=subscription.id FOR UPDATE;
 SELECT * INTO obligation FROM public.subscription_retry_obligations WHERE cycle_id=cycle.id AND case_id=case_row.id FOR UPDATE;
 IF cycle.id IS NULL OR cycle.status<>'payment_pending' THEN RETURN jsonb_build_object('scheduled',false,'reason','cycle_not_retryable'); END IF;
 IF obligation.id IS NULL THEN RETURN jsonb_build_object('scheduled',false,'reason','recovery_not_ready'); END IF;
 -- Native unpaid retries retain payment_pending; the waiting obligation owns the ladder.
 IF obligation.state<>'waiting' THEN
  RETURN jsonb_build_object('scheduled',false,'reason','cycle_not_retryable'); END IF;
 SELECT * INTO method FROM public.payment_method_refs WHERE id=public.subscription_active_method_id(subscription.id) AND client_id=subscription.client_id
  AND provider_method_ref=btrim(p_payment_method_ref) AND active AND status='active' AND (expires_at IS NULL OR expires_at>now()) ORDER BY updated_at DESC LIMIT 1;
 IF NOT FOUND THEN RETURN jsonb_build_object('scheduled',false,'reason','recovery_not_ready'); END IF;
 SELECT a.* INTO authority FROM public.payment_method_recovery_authorities a JOIN public.commerce_checkout_recovery_tokens t ON t.id=a.token_id
  WHERE a.case_id=case_row.id AND a.subscription_id=subscription.id AND a.client_id=subscription.client_id AND a.cycle_id=cycle.id
   AND a.purpose='repair_payment' AND a.used_at IS NOT NULL AND a.revoked_at IS NULL AND t.revoked_at IS NULL AND t.expires_at>p_requested_at
   AND a.retry_attempt=obligation.retry_attempt AND a.method_ref=method.provider_method_ref AND a.method_id=method.id ORDER BY a.used_at DESC,a.id DESC LIMIT 1 FOR UPDATE OF a,t;
 admission:=public.subscription_retry_decision(obligation.id,p_requested_at)->>'route';
 IF admission='reconcile' THEN
  RETURN jsonb_build_object('scheduled',false,'reason','recovery_reconciliation_required'); END IF;
 -- Net-priced renewals stay with an operator; prepare refuses them.
 IF admission='manual' THEN
  RETURN jsonb_build_object('scheduled',false,'reason','recovery_manual_review'); END IF;
 -- Observing a method alone neither schedules nor advances a payment.
 IF authority.id IS NULL OR authority.used_at<obligation.failed_at
   OR obligation.failure_class IN ('sca_required','fix_and_retry_customer_action')
   OR method.consent_snapshot->>'recoveryCaseId' IS DISTINCT FROM case_row.id::text
   OR authority.scheduled_at IS NOT NULL THEN
  RETURN jsonb_build_object('scheduled',false,'reason','recovery_not_ready'); END IF;
 event_key:='payment-recovery-retry:'||case_row.id::text;
 -- A predecessor may already have used the case key for a bare method webhook.
 IF obligation.next_retry_at IS NULL OR obligation.retry_attempt>=4 OR admission='customer' THEN event_key:=event_key||':token:'||authority.token_id::text;
 ELSIF authority.id IS NOT NULL AND obligation.method_recovery_authority_id IS NOT NULL AND obligation.method_recovery_authority_id<>authority.id THEN
  SELECT * INTO bound FROM public.payment_method_recovery_authorities WHERE id=obligation.method_recovery_authority_id AND case_id=case_row.id FOR UPDATE;
  IF bound.retry_attempt IS DISTINCT FROM obligation.retry_attempt OR bound.id IS NULL OR bound.dispatch_key IS NULL THEN
   event_key:=event_key||':token:'||authority.token_id::text;
  END IF;
 END IF;
 INSERT INTO public.subscription_events(subscription_id,event_type,idempotency_key,payload,occurred_at)
 VALUES(subscription.id,'subscription.retry_scheduled',event_key,jsonb_build_object('caseId',case_row.id,'source','subscription.payment_recovery',
  'reason','payment_method_recovered','entry',p_entry,'recoveryTokenId',authority.token_id),p_requested_at)
 ON CONFLICT ON CONSTRAINT subscription_events_subscription_id_idempotency_key_key DO NOTHING;
 inserted:=FOUND;
 IF NOT inserted THEN RETURN jsonb_build_object('scheduled',false,'reason','already_scheduled'); END IF;
 IF authority.id IS NOT NULL THEN
  UPDATE public.payment_method_recovery_authorities SET scheduled_at=now(),method_id=method.id WHERE id=authority.id;
  UPDATE public.subscription_retry_obligations SET method_recovery_authority_id=authority.id WHERE id=obligation.id;
 END IF;
 INSERT INTO public.subscription_method_states(subscription_id,health_state,method_ref,evidence_ref,method_kind,provider_kind)
 VALUES(subscription.id,'healthy',CASE WHEN method.subscription_id IS NOT NULL THEN method.provider_method_ref END,method.id::text,method.method_kind,method.provider_kind)
 ON CONFLICT(subscription_id) DO UPDATE SET method_ref=excluded.method_ref,evidence_ref=excluded.evidence_ref,method_kind=excluded.method_kind,provider_kind=excluded.provider_kind,updated_at=now();
 UPDATE public.subscription_retry_obligations SET next_retry_at=greatest(now(),p_requested_at,obligation.next_retry_at,obligation.renewal_quarantined_until),updated_at=now() WHERE id=obligation.id;
 UPDATE public.subscription_dunning_cases SET next_retry_at=greatest(now(),p_requested_at,obligation.next_retry_at,obligation.renewal_quarantined_until),updated_at=now() WHERE id=case_row.id;
 RETURN jsonb_build_object('scheduled',true,'entry',p_entry,'reason','ready');
END; $$;

CREATE OR REPLACE FUNCTION public.subscription_retry_schedule_recovery(p_operation_id uuid,p_key text,p_authorization_id uuid,p_now timestamptz DEFAULT now())
RETURNS jsonb LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE o public.subscription_retry_obligations; a public.subscription_retry_recovery_authorizations; r public.subscription_retry_receipts; input jsonb; real_authority public.payment_method_recovery_authorities;
BEGIN
 PERFORM 1 FROM public.subscriptions WHERE id=(SELECT subscription_id FROM public.subscription_renewal_operations WHERE id=p_operation_id) FOR UPDATE;
 SELECT * INTO o FROM public.subscription_retry_obligations WHERE renewal_operation_id=p_operation_id FOR UPDATE;
 SELECT * INTO real_authority FROM jsonb_populate_record(NULL::public.payment_method_recovery_authorities,public.payment_method_recovery_authority_read(p_authorization_id));
 IF real_authority.id IS NOT NULL AND real_authority.case_id=o.case_id THEN
  RETURN public.subscription_try_schedule_recovery_retry(o.case_id,real_authority.method_ref,p_now,'recovery_redeem');
 END IF;
 input:=jsonb_build_object('authorizationId',p_authorization_id,'now',p_now);
 SELECT * INTO r FROM public.subscription_retry_receipts WHERE receipt_key=p_key;
 IF r.id IS NOT NULL THEN
  IF r.obligation_id<>o.id OR r.kind<>'schedule' OR r.input<>input THEN RAISE EXCEPTION 'subscription_retry_replay_conflict' USING ERRCODE='23505'; END IF;
  RETURN r.result;
 END IF;
 SELECT * INTO a FROM public.subscription_retry_recovery_authorizations WHERE id=p_authorization_id FOR UPDATE;
 IF public.subscription_retry_decision(o.id,p_now)->>'route' IN ('manual','reconcile')
  OR o.failure_class IN ('sca_required','fix_and_retry_customer_action')
  OR NOT EXISTS(SELECT FROM public.commerce_checkout_recovery_tokens t WHERE t.id=a.token_id AND t.order_id=o.order_id
    AND t.expires_at>greatest(p_now,o.next_retry_at,o.renewal_quarantined_until))
  OR o.id IS NULL OR o.state<>'waiting' OR a.obligation_id IS DISTINCT FROM o.id OR a.retry_attempt<>o.retry_attempt OR a.consumed_at IS NOT NULL OR
  public.subscription_method_uses_recorded_refs(o.subscription_id) OR
  NOT EXISTS(SELECT 1 FROM public.subscription_method_states WHERE subscription_id=o.subscription_id AND health_state='healthy') THEN
  RAISE EXCEPTION 'subscription_retry_recovery_not_authorized' USING ERRCODE='22023'; END IF;
 -- Receipt first: a failed schedule write rolls the receipt back too.
 INSERT INTO public.subscription_retry_receipts(obligation_id,receipt_key,kind,attempt_sequence,input,result)
 VALUES(o.id,p_key,'schedule',o.attempt_sequence,input,jsonb_build_object('scheduled',true,'obligationId',o.id));
 UPDATE public.subscription_retry_obligations SET next_retry_at=greatest(p_now,o.next_retry_at,o.renewal_quarantined_until),updated_at=p_now WHERE id=o.id;
 UPDATE public.subscription_dunning_cases SET next_retry_at=greatest(p_now,o.next_retry_at,o.renewal_quarantined_until),updated_at=p_now WHERE id=o.case_id AND status='open';
 RETURN jsonb_build_object('scheduled',true,'obligationId',o.id);
END;
$$;

CREATE OR REPLACE FUNCTION public.dunning_lifecycle_handle_failure(
  p_case_id uuid,
  p_occurred_at timestamptz,
  p_failure_class text,
  p_failure_reason text,
  p_retry_attempt integer,
  p_next_retry_at timestamptz,
  p_template_slug text,
  p_recovery_url_path text
)
RETURNS jsonb
LANGUAGE plpgsql
SET search_path = public, pg_catalog, pg_temp
AS $$
DECLARE
  v_case public.subscription_dunning_cases;
  v_notification_id uuid;
  v_event_id uuid;
  v_event_key text;
  v_at timestamptz := COALESCE(p_occurred_at, now());
BEGIN
  SELECT * INTO v_case FROM public.subscription_dunning_cases WHERE id = p_case_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'subscription_dunning_case_not_found';
  END IF;
  IF v_case.status <> 'open' THEN
    RETURN jsonb_build_object(
      'caseId', v_case.id, 'caseStatus', v_case.status, 'paused', false, 'terminal', true
    );
  END IF;

  -- A customer action is still open even when there is no automatic charge.
  IF p_next_retry_at IS NOT NULL OR (p_retry_attempt BETWEEN 1 AND 3
    AND (p_failure_class IN ('soft_retryable','soft_retry_delayed','hard_do_not_retry')) IS NOT TRUE) THEN
    UPDATE public.subscription_dunning_cases
    SET retry_attempt = GREATEST(COALESCE(p_retry_attempt, v_case.retry_attempt + 1), 1),
        next_retry_at = p_next_retry_at,
        failure_class = COALESCE(p_failure_class, failure_class),
        failure_reason = COALESCE(p_failure_reason, failure_reason),
        updated_at = v_at
    WHERE id = v_case.id
    RETURNING * INTO v_case;

    v_notification_id := public.dunning_lifecycle_queue_notice(
      v_case.id, 'payment_failed', p_template_slug, v_case.retry_attempt, p_recovery_url_path
    );
    RETURN jsonb_build_object(
      'caseId', v_case.id, 'caseStatus', v_case.status, 'notificationId', v_notification_id,
      'retryAttempt', v_case.retry_attempt, 'paused', false, 'terminal', false
    );
  END IF;

  UPDATE public.subscription_dunning_cases
  SET retry_attempt = GREATEST(COALESCE(p_retry_attempt, v_case.retry_attempt), v_case.retry_attempt),
      next_retry_at = NULL,
      failure_class = COALESCE(p_failure_class, failure_class),
      failure_reason = COALESCE(p_failure_reason, failure_reason),
      updated_at = v_at
  WHERE id = v_case.id
  RETURNING * INTO v_case;

  v_notification_id := public.dunning_lifecycle_queue_notice(
    v_case.id, 'payment_expired', p_template_slug, 0, p_recovery_url_path
  );

  v_event_key := 'dunning-exhausted:' || v_case.id::text;
  -- A pre-upgrade customer row must neither block nor suppress system evidence.
  WHILE EXISTS (SELECT 1 FROM public.subscription_events
    WHERE subscription_id = v_case.subscription_id AND idempotency_key = v_event_key
      AND event_type <> 'dunning_ladder_exhausted')
  LOOP
    v_event_key := 'system:' || v_event_key;
  END LOOP;
  INSERT INTO public.subscription_events (
    subscription_id, event_type, idempotency_key, payload, occurred_at
  ) VALUES (
    v_case.subscription_id, 'dunning_ladder_exhausted',
    v_event_key,
    jsonb_build_object('caseId', v_case.id, 'retryAttempt', v_case.retry_attempt),
    v_at
  )
  ON CONFLICT ON CONSTRAINT subscription_events_subscription_id_idempotency_key_key DO NOTHING
  RETURNING id INTO v_event_id;

  RETURN jsonb_build_object(
    'caseId', v_case.id, 'caseStatus', v_case.status, 'notificationId', v_notification_id,
    'retryAttempt', v_case.retry_attempt, 'paused', false,
    'pauseWindowId', NULL, 'terminal', true
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.payment_reconciliation_open_dunning_from_failed_result(
 p_idempotency_key text,p_payment_intent_id uuid,p_provider_event_id text,p_failure_reason text,
 p_occurred_at timestamptz,p_failure_class text,p_failed_payment_attempt_id uuid,
 p_template text,p_recovery_path text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE s public.payment_provider_states; i public.commerce_settlement_intents;
 obligation public.subscription_retry_obligations; failure public.subscription_retry_receipts;
 existing_case public.subscription_dunning_cases; attribution public.payment_dunning_case_attribution;
 receipt public.payment_provider_receipts; result jsonb; fingerprint text;
 rung integer; rung_count integer; case_result jsonb; recovery_token text; recovery_path text; token_expiry timestamptz;
BEGIN
 IF p_idempotency_key IS NULL OR length(p_idempotency_key)<8 OR btrim(p_idempotency_key)=''
  OR p_payment_intent_id IS NULL THEN
  RAISE EXCEPTION 'subscription_webhook_dunning_invalid_input' USING ERRCODE='22023'; END IF;
 PERFORM public.payment_provider_lock_aggregate(p_payment_intent_id);
 SELECT * INTO i FROM public.commerce_settlement_intents WHERE id=p_payment_intent_id;
 SELECT * INTO s FROM public.payment_provider_states WHERE id=p_payment_intent_id FOR UPDATE;
 IF s.id IS NULL THEN RAISE EXCEPTION 'subscription_webhook_dunning_intent_not_found' USING ERRCODE='22023'; END IF;
 IF s.subscription_cycle_id IS NULL THEN
  RETURN jsonb_build_object('subscriptionWebhookDunning',jsonb_build_object('opened',false,'replayed',false,'reason','not_subscription_cycle')); END IF;
 SELECT * INTO obligation FROM public.subscription_retry_obligations
  WHERE settlement_intent_id=i.id AND renewal_operation_id=i.renewal_operation_id
   AND cycle_id=s.subscription_cycle_id AND subscription_id=s.subscription_id AND order_id=i.order_id FOR UPDATE;
 IF obligation.id IS NULL OR obligation.retry_attempt<1 OR obligation.state='recovered'
  OR NOT EXISTS(SELECT 1 FROM public.subscriptions sub JOIN public.subscription_cycles c ON c.subscription_id=sub.id
   WHERE sub.id=s.subscription_id AND sub.status='active' AND c.id=s.subscription_cycle_id AND c.status='payment_pending') THEN
  RETURN jsonb_build_object('subscriptionWebhookDunning',jsonb_build_object('opened',false,'replayed',false,'reason','not_dunning_eligible')); END IF;
 SELECT min((r.result->>'retry_attempt')::integer),count(DISTINCT r.result->>'retry_attempt')
 INTO rung,rung_count FROM public.subscription_retry_receipts r
 JOIN public.payment_provider_attempts a ON a.id=p_failed_payment_attempt_id AND a.settlement_intent_id=i.id
 WHERE r.obligation_id=obligation.id AND r.kind='failure'
  AND r.input->>'paymentIntentId'=i.id::text AND r.input->>'paymentAttemptId'=a.id::text
  AND r.input->>'paymentId'=s.payment_id::text AND r.input->>'subscriptionCycleId'=s.subscription_cycle_id::text
  AND r.input->>'renewalOperationId'=i.renewal_operation_id::text
  AND r.result->>'retry_attempt' ~ '^[1-9][0-9]{0,8}$'
  AND EXISTS(SELECT 1 FROM public.payment_provider_transitions t WHERE t.settlement_intent_id=i.id
   AND t.payment_attempt_id=a.id AND t.transition_kind='business_result' AND t.to_status='failed'
   AND t.reason NOT LIKE 'ignored%' AND t.payload->>'retryFailureKey'=r.receipt_key)
  -- Correlate this delivery independently of the original failure's receipt.
  -- A duplicate webhook transition does not repeat the original truth key.
  AND (p_provider_event_id IS NULL OR EXISTS(
   SELECT 1 FROM public.payment_provider_transitions observed
   JOIN public.payment_provider_attempt_evidence e ON e.id=observed.provider_event_id
   WHERE observed.settlement_intent_id=i.id AND observed.payment_attempt_id=a.id
    AND observed.transition_kind='business_result' AND observed.to_status='failed'
    AND e.provider_event_id=p_provider_event_id AND e.settlement_intent_id=i.id AND e.payment_attempt_id=a.id));
 IF p_failed_payment_attempt_id IS NULL OR rung_count<>1 THEN
  RAISE EXCEPTION 'subscription_dunning_failed_attempt_unattributed' USING ERRCODE='55000'; END IF;
 SELECT * INTO failure FROM public.subscription_retry_receipts r WHERE r.obligation_id=obligation.id AND r.kind='failure'
  AND r.input->>'paymentAttemptId'=p_failed_payment_attempt_id::text AND (r.result->>'retry_attempt')::integer=rung ORDER BY r.id LIMIT 1;
 fingerprint:=md5(i.id::text||'|'||p_failed_payment_attempt_id::text||'|'||rung::text||'|'||
  COALESCE(p_failure_reason,'')||'|'||COALESCE(p_occurred_at::text,''));
 SELECT * INTO receipt FROM public.payment_provider_receipts WHERE scope='subscription.dunning.failure'
  AND idempotency_key=p_idempotency_key FOR UPDATE;
 IF FOUND THEN
  IF receipt.status='completed' AND receipt.request_fingerprint=fingerprint AND receipt.response_payload IS NOT NULL THEN
   RETURN jsonb_set(receipt.response_payload,'{subscriptionWebhookDunning,replayed}','true'::jsonb,false); END IF;
  RAISE EXCEPTION 'subscription_dunning_idempotency_conflict' USING ERRCODE='23505'; END IF;
 SELECT * INTO existing_case FROM public.subscription_dunning_cases WHERE cycle_id=s.subscription_cycle_id FOR UPDATE;
 IF FOUND THEN
  SELECT * INTO attribution FROM public.payment_dunning_case_attribution WHERE case_id=existing_case.id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'subscription_dunning_case_unattributed' USING ERRCODE='55000'; END IF;
  IF attribution.failed_payment_attempt_id=p_failed_payment_attempt_id OR rung<existing_case.retry_attempt THEN
   IF attribution.failure_observation_result IS NULL THEN
    RAISE EXCEPTION 'subscription_dunning_replay_unavailable' USING ERRCODE='55000'; END IF;
   result:=jsonb_set(attribution.failure_observation_result,'{subscriptionWebhookDunning,replayed}','true'::jsonb,false);
  ELSIF rung=existing_case.retry_attempt THEN
   RAISE EXCEPTION 'subscription_dunning_failed_attempt_ambiguous' USING ERRCODE='55000'; END IF;
 END IF;
 IF result IS NULL THEN
  IF rung IS DISTINCT FROM obligation.retry_attempt THEN
   RAISE EXCEPTION 'subscription_dunning_failed_attempt_rung_mismatch' USING ERRCODE='55000'; END IF;
  IF existing_case.id IS NOT NULL AND obligation.case_id IS DISTINCT FROM existing_case.id THEN
   RAISE EXCEPTION 'subscription_dunning_case_unattributed' USING ERRCODE='55000'; END IF;
  case_result:=public.subscription_retry_open_case(i.renewal_operation_id,p_template,p_recovery_path);
  token_expiry:=now()+CASE WHEN obligation.next_retry_at IS NULL AND rung>=4
   THEN interval '30 days' ELSE interval '14 days' END;
  recovery_token:='rcv_'||replace(gen_random_uuid()::text,'-','')||replace(gen_random_uuid()::text,'-','');
  PERFORM public.dunning_lifecycle_issue_recovery_token((case_result->>'caseId')::uuid,
   encode(sha256(convert_to(recovery_token,'UTF8')),'hex'),token_expiry);
  recovery_path:=p_recovery_path||CASE WHEN position('?' IN p_recovery_path)>0 THEN '&' ELSE '?' END||'token='||recovery_token;
  UPDATE public.subscription_dunning_notifications SET recovery_url_path=recovery_path
   WHERE case_id=(case_result->>'caseId')::uuid AND recipient_kind='customer' AND id=(case_result->>'notificationId')::uuid;
  result:=jsonb_build_object('subscriptionWebhookDunning',jsonb_build_object('opened',true,'replayed',false,
   'caseId',case_result->>'caseId','subscriptionId',s.subscription_id,'cycleId',s.subscription_cycle_id,
   'orderId',i.order_id,'paymentIntentId',i.id,'retryAttempt',rung,'nextRetryAt',failure.result->'next_retry_at'));
  INSERT INTO public.payment_dunning_case_attribution(case_id,failed_payment_attempt_id,failure_receipt_id,failure_observation_result)
  VALUES((case_result->>'caseId')::uuid,p_failed_payment_attempt_id,failure.id,result)
  ON CONFLICT(case_id) DO UPDATE SET failed_payment_attempt_id=EXCLUDED.failed_payment_attempt_id,
   failure_receipt_id=EXCLUDED.failure_receipt_id,failure_observation_result=EXCLUDED.failure_observation_result,updated_at=now();
 END IF;
 INSERT INTO public.payment_provider_receipts(scope,idempotency_key,request_fingerprint,status,response_payload,metadata)
 VALUES('subscription.dunning.failure',p_idempotency_key,fingerprint,'completed',result,
  jsonb_build_object('failedPaymentAttemptId',p_failed_payment_attempt_id,'failureReceiptId',failure.id));
 RETURN result;
END;
$$;
