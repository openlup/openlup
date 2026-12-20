-- Every reconcile decision names its cause. Routing and other outputs are unchanged.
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
  refused text[]:='{}';
  candidate text;
  dispatch_at timestamptz;
  needs_grant boolean;
  bound boolean;
  valid boolean;
  recorded public.payment_method_refs;
  sandbox public.subscription_method_states;
  attempt public.payment_provider_attempts;
BEGIN
  SELECT * INTO o FROM public.subscription_retry_obligations WHERE id=p_obligation;
  IF NOT FOUND OR o.state='recovered' THEN RETURN NULL; END IF;
  IF o.state='prepared' THEN RETURN '{"route":"reconcile","reconcileReason":"prepared"}'::jsonb; END IF;
  -- Replay immutable failures in sequence, including the original. Only the
  -- last attempt must still be active. A later soft failure cannot erase a stop.
  FOR rung IN SELECT r.attempt_sequence,r.input,p.input AS preparation
    FROM public.subscription_retry_receipts r LEFT JOIN public.subscription_retry_receipts p
      ON p.obligation_id=r.obligation_id AND p.kind='prepare' AND p.attempt_sequence=r.attempt_sequence
    WHERE r.obligation_id=o.id AND r.kind='failure' ORDER BY r.attempt_sequence LOOP
    failure:=rung.input;
    code:=failure->>'failureClass';
    IF rung.attempt_sequence<>sequence_no OR (sequence_no>0 AND rung.preparation IS NULL)
      OR (sequence_no=o.attempt_sequence AND code IS DISTINCT FROM o.failure_class) THEN
      RETURN '{"route":"reconcile","reconcileReason":"attempt_history_gap"}'::jsonb;
    END IF;
    sequence_no:=sequence_no+1;
    IF NOT (failure ? 'paymentAttemptId') THEN
      IF failure->>'reason'='provider_webhook_failed' OR EXISTS (
        SELECT FROM public.payment_provider_states WHERE id=o.settlement_intent_id) THEN
        RETURN '{"route":"reconcile","reconcileReason":"legacy_carrier"}'::jsonb;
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
        AND (rung.attempt_sequence<>o.attempt_sequence OR a.id=s.active_attempt_id)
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
  IF sequence_no<>o.attempt_sequence+1 THEN RETURN '{"route":"reconcile","reconcileReason":"attempt_history_gap"}'::jsonb; END IF;
  IF o.cycle_snapshot#>>'{pricingSnapshot,pricingMode}'='net_fixed' THEN
    RETURN jsonb_build_object('route','manual','failureClass',code);
  END IF;
  dispatch_at:=greatest(p_now,o.next_retry_at,o.renewal_quarantined_until);
  needs_grant:=o.retry_attempt>=4 OR coalesce(code IN ('hard_do_not_retry','mandate_dead','fix_and_retry_customer_action','sca_required'),false);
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
    SELECT a.method_ref,a.consumed_at IS NULL AND r.id IS NOT NULL AND sandbox.health_state='healthy'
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

-- Recovery scheduling names why it waits and never reports a retry that prepare refuses.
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
 IF authority.id IS NULL THEN
  IF p_entry<>'method_ref_webhook' OR obligation.next_retry_at IS NULL OR obligation.retry_attempt>=4 OR admission IS DISTINCT FROM 'retry' OR method.updated_at<case_row.opened_at THEN
   RETURN jsonb_build_object('scheduled',false,'reason','recovery_not_ready'); END IF;
 ELSE
  IF method.consent_snapshot->>'recoveryCaseId' IS DISTINCT FROM case_row.id::text OR authority.scheduled_at IS NOT NULL THEN
   RETURN jsonb_build_object('scheduled',false,'reason','recovery_not_ready'); END IF;
 END IF;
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
 UPDATE public.subscription_retry_obligations SET next_retry_at=now(),renewal_quarantined_until=NULL,renewal_row_error_key=NULL,renewal_row_error_count=0,updated_at=now() WHERE id=obligation.id;
 UPDATE public.subscription_dunning_cases SET next_retry_at=now(),updated_at=now() WHERE id=case_row.id;
 RETURN jsonb_build_object('scheduled',true,'entry',p_entry,'reason','ready');
END; $$;
