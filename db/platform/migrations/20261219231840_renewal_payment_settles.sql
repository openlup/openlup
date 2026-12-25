-- A renewal payment without a final result ends by itself: the worker asks the provider, and these functions tell it which
-- payments to ask about and attach what the provider names. The two replaced functions keep their rights and signatures.
-- openlup:allow-grant: service-only payment triage and attachment; browser and PUBLIC access is revoked.

-- The payments to ask about now. `open` has no final result, `refused` can still turn out to be paid, `closed` can hold money
-- that this renewal does not need. The pause between two questions grows with the time since the payment opened.
-- `p_asked_since` adds every payment that was not asked after that time. Without a channel it reads every provider.
-- `events` holds each payment that a signed event named for this renewal, with the refusal when its last event was one.
-- `returned` names each payment about which a signed event says that all its money went back.
CREATE FUNCTION public.subscription_renewal_payments_due(p_now timestamptz,p_channel text,p_limit integer,p_asked_since timestamptz DEFAULT NULL)
RETURNS TABLE(operation_id uuid,subscription_id uuid,intent_id uuid,phase text,since timestamptz,asked timestamptz,answer text,events jsonb,returned jsonb)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  WITH payments AS (
    SELECT op.id,op.subscription_id AS subscription,i.id AS intent,i.amount_minor AS amount,i.status='settled' AS settled,
      CASE WHEN i.status IN ('settled','cancelled') OR o.status IN ('cancelled','expired') THEN 'closed'
        WHEN retry.state='waiting' THEN 'refused' ELSE 'open' END AS phase,
      CASE WHEN i.status IN ('settled','cancelled') OR o.status IN ('cancelled','expired') THEN coalesce(retry.updated_at,op.terminal_at,o.updated_at)
        WHEN retry.state='waiting' THEN retry.failed_at WHEN retry.state='prepared' THEN retry.updated_at ELSE op.attempt_prepared_at END AS since,
      (SELECT count(*) FROM public.payment_provider_attempts a WHERE a.settlement_intent_id=i.id) AS attempts,
      EXISTS (SELECT FROM public.subscription_events review WHERE review.subscription_id=op.subscription_id
        AND review.event_type='subscription.renewal_payment_review' AND review.payload->>'renewalOperationId'=op.id::text
        AND NOT EXISTS (SELECT FROM public.subscription_events returned WHERE returned.subscription_id=op.subscription_id
          AND returned.idempotency_key='renewal-payment-returned:'||op.id||':'||(review.payload->>'providerPaymentRef'))) AS surplus
    FROM public.subscription_renewal_operations op
    JOIN public.commerce_settlement_intents i ON i.renewal_operation_id=op.id
    JOIN public.commerce_orders o ON o.id=i.order_id
    LEFT JOIN public.subscription_retry_obligations retry ON retry.renewal_operation_id=op.id
    WHERE op.attempt_prepared_at IS NOT NULL AND op.cycle_snapshot->>'settlementChannelKey'<>'sandbox'
      AND (p_channel IS NULL OR op.cycle_snapshot->>'settlementChannelKey'=p_channel)
  ), known AS (
    SELECT p.*,run.checked_at AS last,run.provider_status AS answer FROM payments p
    LEFT JOIN LATERAL (SELECT r.checked_at,r.provider_status FROM public.payment_provider_reconciliation_runs r
      WHERE r.payment_intent_id=p.intent AND r.checked_at>=p.since AND r.payload->>'source'='renewal_payment_settle'
      ORDER BY r.checked_at DESC,r.id LIMIT 1) run ON true
    WHERE isfinite(p_now) AND (p.phase='open' OR p.surplus
      OR (p.phase='refused' AND p.since>p_now-interval '30 days')
      OR (p.phase='closed' AND (p.attempts>1 OR NOT p.settled) AND p.since>p_now-interval '3 days'))
  )
  SELECT id,subscription,intent,known.phase,known.since,last,known.answer,
    coalesce((SELECT jsonb_agg(jsonb_build_object('reference',reference,'refusal',refusal)) FROM (SELECT DISTINCT ON (e.provider_payment_id) e.provider_payment_id AS reference,
        CASE WHEN e.event_type='payment.failed' THEN coalesce(e.payload#>'{openlupEvidence,refusal}','{"code":"indeterminate"}') END AS refusal
      FROM public.payment_provider_attempt_evidence e WHERE e.settlement_intent_id=intent AND e.signature_verified AND e.provider_payment_id IS NOT NULL
        AND e.event_type IN ('payment.succeeded','payment.failed','payment.requires_action')
      ORDER BY e.provider_payment_id,e.source_evidence->>'observedAt' DESC NULLS LAST,e.created_at DESC) latest),'[]'),
    coalesce((SELECT jsonb_agg(DISTINCT back.provider_payment_id) FROM public.payment_provider_attempt_evidence back
      WHERE back.settlement_intent_id=intent AND back.signature_verified AND back.provider_payment_id IS NOT NULL AND back.event_type='payment.refunded'
        AND coalesce((back.payload#>>'{openlupEvidence,refund,refundedMoney,amountMinor}')::bigint,back.amount_minor)>=amount),'[]') FROM known
  WHERE (p_asked_since IS NOT NULL AND coalesce(last<p_asked_since,true))
    OR p_now>=coalesce(last,known.since)+least(greatest((coalesce(last,known.since)-known.since)/4,
        CASE WHEN known.phase='open' OR surplus THEN interval '1 minute' ELSE interval '1 hour' END),
      CASE WHEN known.phase='open' THEN interval '6 hours' ELSE interval '24 hours' END)
  ORDER BY known.phase<>'open',last NULLS FIRST,known.since,id LIMIT greatest(p_limit,0);
$$;

-- Makes the payment that the provider names the active attempt of its renewal, before its result is applied. Without a
-- reference it takes the attempt of the open charge, or adds the one that a stopped process never saved. The caller holds
-- the proof and applies the result in the same transaction.
CREATE FUNCTION public.subscription_renewal_payment_attach(p_operation uuid,p_provider text,p_reference text DEFAULT NULL,p_account jsonb DEFAULT NULL)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE i public.commerce_settlement_intents; o public.commerce_orders; op public.subscription_renewal_operations;
  s public.payment_provider_states; a public.payment_provider_attempts; sent jsonb; method jsonb; own_key text; earlier jsonb;
BEGIN
  IF p_operation IS NULL OR nullif(btrim(p_provider),'') IS NULL OR btrim(p_reference)='' OR char_length(p_reference)>240 THEN
    RAISE EXCEPTION 'subscription_renewal_payment_invalid_input' USING ERRCODE='22023'; END IF;
  PERFORM public.payment_provider_lock_aggregate(id) FROM public.commerce_settlement_intents WHERE renewal_operation_id=p_operation;
  SELECT * INTO op FROM public.subscription_renewal_operations WHERE id=p_operation;
  SELECT * INTO i FROM public.commerce_settlement_intents WHERE renewal_operation_id=p_operation;
  SELECT * INTO o FROM public.commerce_orders WHERE id=i.order_id;
  SELECT * INTO s FROM public.payment_provider_states WHERE id=i.id FOR UPDATE;
  -- A channel has the host's own name, not the provider's. A renewal of the sandbox, or one with a payment of another
  -- provider, takes no payment of this one.
  IF s.id IS NULL OR i.status IN ('settled','cancelled') OR o.status IN ('cancelled','expired') OR i.channel_key='sandbox'
    OR op.state NOT IN ('attempt_prepared','refused')
    OR EXISTS (SELECT FROM public.payment_provider_attempts other WHERE other.settlement_intent_id=i.id AND other.provider<>p_provider) THEN
    RAISE EXCEPTION 'subscription_renewal_payment_closed' USING ERRCODE='55000'; END IF;
  SELECT r.input INTO sent FROM public.subscription_retry_receipts r JOIN public.subscription_retry_obligations retry ON retry.id=r.obligation_id
    WHERE retry.renewal_operation_id=op.id AND retry.state='prepared' AND r.kind='prepare' AND r.attempt_sequence=retry.attempt_sequence;
  own_key:=coalesce(sent->>'idempotencyKey',op.identity_key||':initial');
  -- One payment can have two names: the reference that the store reads it by, and the one in the provider's events.
  SELECT * INTO a FROM public.payment_provider_attempts candidate WHERE settlement_intent_id=i.id AND provider=p_provider AND CASE
      WHEN p_reference IS NULL THEN idempotency_key=own_key
      ELSE p_reference IN (provider_attempt_id,provider_session_id,response_payload->>'providerAttemptId')
        OR coalesce(provider_attempt_id,response_payload->>'providerAttemptId') IS NULL END
    ORDER BY coalesce(p_reference IN (provider_attempt_id,provider_session_id,response_payload->>'providerAttemptId'),false) DESC,
      id=s.active_attempt_id DESC,created_at DESC,id LIMIT 1 FOR UPDATE;
  IF NOT FOUND THEN
    method:=public.subscription_method_health_read(op.subscription_id);
    SELECT request_payload INTO earlier FROM public.payment_provider_attempts WHERE settlement_intent_id=i.id ORDER BY created_at DESC,id LIMIT 1;
    INSERT INTO public.payment_provider_attempts(settlement_intent_id,payment_id,provider,idempotency_key,status,amount_minor,currency,request_payload,response_payload)
    VALUES(i.id,s.payment_id,p_provider,CASE WHEN p_reference IS NULL OR NOT EXISTS (SELECT FROM public.payment_provider_attempts
        WHERE settlement_intent_id=i.id AND idempotency_key=own_key) THEN own_key ELSE op.identity_key||':found:'||p_reference END,
      'created',i.amount_minor,i.currency_code,jsonb_strip_nulls(jsonb_build_object('orderRef',o.id,'purpose','renewal-unattended',
        'paymentScope',public.commerce_checkout_payment_scope_v1(i.id),
        'providerIdempotencyKey',coalesce(sent->>'providerIdempotencyKey',op.identity_key||':'||i.channel_key),
        'providerRequestFingerprint',coalesce(sent->>'providerRequestFingerprint',op.operation_fingerprint),
        'paymentMethodRef',coalesce(sent->>'paymentMethodRef',earlier->>'paymentMethodRef',method->>'provider_method_ref'),
        'customerRef',coalesce(earlier->>'customerRef',method->>'provider_customer_ref'))),
      '{"providerCall":false,"savedLate":true}')
    RETURNING * INTO a;
  END IF;
  -- A lost reply also lost the account that a later close of this payment needs.
  UPDATE public.payment_provider_attempts SET provider_attempt_id=coalesce(provider_attempt_id,p_reference),
    request_payload=jsonb_strip_nulls(jsonb_build_object('providerAccount',p_account))||request_payload,
    response_payload=response_payload||jsonb_build_object('referenceSavedLate',p_reference IS NOT NULL),updated_at=now()
    WHERE id=a.id AND provider_attempt_id IS NULL;
  UPDATE public.payment_provider_states SET active_attempt_id=a.id,updated_at=now() WHERE id=s.id AND active_attempt_id IS DISTINCT FROM a.id;
  RETURN a.id;
END;
$$;

REVOKE ALL ON FUNCTION public.subscription_renewal_payments_due(timestamptz,text,integer,timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.subscription_renewal_payment_attach(uuid,text,text,jsonb) FROM PUBLIC;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='anon') THEN
  EXECUTE 'REVOKE ALL ON FUNCTION public.subscription_renewal_payments_due(timestamptz,text,integer,timestamptz),
    public.subscription_renewal_payment_attach(uuid,text,text,jsonb) FROM anon';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='authenticated') THEN
  EXECUTE 'REVOKE ALL ON FUNCTION public.subscription_renewal_payments_due(timestamptz,text,integer,timestamptz),
    public.subscription_renewal_payment_attach(uuid,text,text,jsonb) FROM authenticated';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='service_role') THEN
  EXECUTE 'GRANT EXECUTE ON FUNCTION public.subscription_renewal_payments_due(timestamptz,text,integer,timestamptz),
    public.subscription_renewal_payment_attach(uuid,text,text,jsonb) TO service_role';
END IF; END; $$;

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
  prepared public.subscription_retry_receipts;
  promised_at timestamptz;
  due_at timestamptz;
  floor_at timestamptz;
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
  FOR rung IN SELECT r.attempt_sequence,r.input,r.result,p.input AS preparation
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
    IF sequence_no=last_failure THEN
      promised_at:=(rung.result->>'next_retry_at')::timestamptz;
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
    -- The original classifier could grant a soft label from generic advice
    -- or an attempt number. Recheck retained execution and observation facts
    -- before selection and again when a prepared attempt is about to dispatch.
    IF code IN ('soft_retryable','soft_retry_delayed') AND EXISTS (
      SELECT FROM (
        SELECT attempt.response_payload AS payload,NULL::jsonb AS refusal,false AS collected
        UNION ALL SELECT e.payload,e.payload#>'{openlupEvidence,refusal}',false
          FROM public.payment_provider_attempt_evidence e
          WHERE e.settlement_intent_id=o.settlement_intent_id AND e.payment_attempt_id=attempt.id
            AND e.provider=attempt.provider AND e.signature_verified AND e.event_type='payment.failed'
        UNION ALL SELECT coalesce(r.payload->'providerPayload',r.payload),r.payload->'refusal',
            r.provider_status='succeeded' OR r.payload->>'normalizedStatus'='succeeded'
          FROM public.payment_provider_reconciliation_runs r
          WHERE r.payment_intent_id=o.settlement_intent_id AND r.payment_attempt_id=attempt.id
            AND r.provider=attempt.provider AND (r.provider_status IN ('failed','succeeded')
              OR r.payload->>'normalizedStatus' IN ('failed','succeeded'))
      ) retained
      CROSS JOIN LATERAL (SELECT payload->'failureEvidence' AS diagnostic,
        coalesce(payload->'providerErrorCodes','[]'::jsonb) AS errors) recorded
      WHERE collected OR payload ? 'declineEvidence'
        OR (payload->>'providerDeclined'='true' AND payload->>'providerStatus' NOT IN ('requires_payment_method','failed'))
        OR payload->>'status' IN ('pending','processing','succeeded')
        OR payload->>'failureClass'<>code OR payload->>'adviceCode'<>'try_again_later'
        OR refusal->>'code'<>code OR refusal->>'adviceCode'<>'try_again_later'
        OR NOT coalesce(refusal->'hints','[]') <@ CASE WHEN code='soft_retry_delayed'
          THEN '["transient","limitExceeded"]'::jsonb ELSE '["transient"]'::jsonb END
        OR (diagnostic IS NOT NULL AND (diagnostic->'refusalVerified' IS DISTINCT FROM 'true'::jsonb
          OR diagnostic->>'disposition'='unreadable' OR diagnostic->>'adviceCode'<>'try_again_later'
          OR diagnostic->>'adviceOrigin'='inferred'))
        OR jsonb_typeof(errors)<>'array'
        OR EXISTS (
          SELECT FROM jsonb_array_elements_text(
            CASE WHEN jsonb_typeof(errors)='array' THEN errors ELSE '[]' END
            || jsonb_build_array(nullif(diagnostic->>'code',refusal->>'code'),diagnostic->>'declineCode',
              payload->>'lastPaymentErrorCode',payload->>'declineCode')) codes(value)
          WHERE value NOT IN ('provider_declined','card_declined','generic_decline','do_not_honor','approve_with_id',
            'insufficient_funds','issuer_not_available','processing_error','reenter_transaction','try_again_later')
            AND NOT (code='soft_retry_delayed' AND value IN ('card_velocity_exceeded','withdrawal_count_limit_exceeded')))
    ) THEN
      RETURN '{"route":"reconcile","reconcileReason":"failure_evidence_inconsistent"}'::jsonb;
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
  -- Prepare clears the live timer. Its as-of time must have satisfied the
  -- original promise, even if an older method observation moved the timer.
  -- Reuse the waiting checks below, with the frozen grant on this sequence.
  floor_at:=greatest(promised_at,
    CASE WHEN code='soft_retry_delayed' AND o.retry_attempt BETWEEN 1 AND 3
      THEN o.failed_at+(ARRAY[24,72,168])[o.retry_attempt]*interval '1 hour' END);
  due_at:=o.next_retry_at;
  IF o.state='prepared' THEN
    SELECT * INTO prepared FROM public.subscription_retry_receipts
      WHERE obligation_id=o.id AND kind='prepare' AND attempt_sequence=o.attempt_sequence;
    IF NOT FOUND OR prepared.input->>'paymentMethodRef' IS DISTINCT FROM p_method
      OR p_now IS NULL OR o.renewal_quarantined_until>p_now
      OR o.updated_at<floor_at OR o.retry_attempt<>sequence_no
      OR o.failure_reason IS DISTINCT FROM failure->>'reason'
      OR EXISTS (SELECT FROM public.subscription_retry_prepared_escalations
        WHERE obligation_id=o.id AND attempt_sequence=o.attempt_sequence) THEN
      RETURN '{"route":"reconcile","reconcileReason":"payment_outcome_unconfirmed"}'::jsonb;
    END IF;
    -- Hold the authorization and token through the provider attempt write.
    -- Refuse contention rather than waiting behind a concurrent revocation.
    PERFORM 1 FROM public.payment_method_recovery_authorities a
      JOIN public.commerce_checkout_recovery_tokens t ON t.id=a.token_id
      WHERE a.id=o.method_recovery_authority_id AND a.retry_attempt=o.retry_attempt
      FOR SHARE OF a,t NOWAIT;
    IF FOUND AND NOT public.subscription_method_uses_recorded_refs(o.subscription_id) THEN
      RETURN '{"route":"reconcile","reconcileReason":"payment_outcome_unconfirmed"}'::jsonb;
    END IF;
    PERFORM 1 FROM public.subscription_retry_recovery_authorizations a
      JOIN public.commerce_checkout_recovery_tokens t ON t.id=a.token_id
      WHERE a.obligation_id=o.id AND a.retry_attempt=o.retry_attempt
      FOR SHARE OF a,t NOWAIT;
    IF FOUND AND public.subscription_method_uses_recorded_refs(o.subscription_id) THEN
      RETURN '{"route":"reconcile","reconcileReason":"payment_outcome_unconfirmed"}'::jsonb;
    END IF;
    due_at:=promised_at;
  END IF;
  IF o.cycle_snapshot#>>'{pricingSnapshot,pricingMode}'='net_fixed' THEN
    RETURN jsonb_build_object('route','manual','failureClass',code);
  END IF;
  dispatch_at:=greatest(p_now,due_at,o.renewal_quarantined_until,
    CASE WHEN prepared.id IS NOT NULL THEN o.updated_at END);
  IF code IN ('sca_required','fix_and_retry_customer_action') OR o.failure_reason IN
    ('payment_method_revoked','payment_method_requires_action','off_session_sca_required','payment_method_invalid','missing_provider_method_ref') THEN
    RETURN jsonb_build_object('route','customer','failureClass',code);
  END IF;
  -- A shortened timer cannot admit selection or locked preparation before
  -- the receipt and delayed floor. Preserve ordinary future classifications.
  IF o.state='waiting' AND ((p_method IS NOT NULL AND p_now IS NULL)
    OR (coalesce(due_at,dispatch_at)<floor_at AND (p_now IS NULL OR p_now<floor_at))) THEN
    RETURN jsonb_build_object('route','manual','failureClass',code);
  END IF;
  -- Only the customer allows the next charge after a payment that nobody could find, and after a restored store learned a
  -- refusal that its backup did not have.
  needs_grant:=o.retry_attempt NOT BETWEEN 1 AND 3 OR due_at IS NULL OR promised_at IS NULL
    OR (code IN ('soft_retryable','soft_retry_delayed')) IS NOT TRUE
    OR coalesce(failure->>'reason'='provider_payment_unconfirmed',false) OR EXISTS (SELECT FROM public.subscription_events held
      WHERE held.subscription_id=o.subscription_id AND held.idempotency_key='renewal-payment-held:'||o.renewal_operation_id||':'||last_failure);
  -- An earlier rung's pointer is inert. Any grant on this rung must survive
  -- the same checks as freeze, even when the last failure was temporary.
  IF public.subscription_method_uses_recorded_refs(o.subscription_id) THEN
    SELECT * INTO recorded FROM public.payment_method_refs WHERE id=public.subscription_active_method_id(o.subscription_id);
    candidate:=recorded.provider_method_ref;
    SELECT a.case_id=o.case_id AND a.subscription_id=o.subscription_id AND a.cycle_id=o.cycle_id
      AND a.order_id=o.order_id AND a.used_at>=o.failed_at AND a.scheduled_at IS NOT NULL
      AND a.dispatch_key IS NOT DISTINCT FROM prepared.receipt_key
      AND a.revoked_at IS NULL AND a.method_id=recorded.id AND a.method_ref=candidate
      AND t.order_id=o.order_id AND t.revoked_at IS NULL AND t.expires_at>dispatch_at INTO valid
    FROM public.payment_method_recovery_authorities a LEFT JOIN public.commerce_checkout_recovery_tokens t ON t.id=a.token_id
    WHERE a.id=o.method_recovery_authority_id AND a.retry_attempt=o.retry_attempt;
    bound:=FOUND;
    IF NOT public.subscription_method_chargeable_unattended(o.subscription_id,dispatch_at) THEN candidate:=NULL; END IF;
  ELSE
    -- Only preparation and dispatch supply a method. Never wait behind a transition
    -- holding the mirror while its event needs the subscription lock.
    IF p_method IS NOT NULL THEN
      SELECT * INTO sandbox FROM public.subscription_method_states WHERE subscription_id=o.subscription_id FOR SHARE NOWAIT;
    ELSE
      SELECT * INTO sandbox FROM public.subscription_method_states WHERE subscription_id=o.subscription_id;
    END IF;
    -- The fallback redeems its token at authorization, then consumes the
    -- authorization at prepare. The schedule belongs to the preceding failure.
    SELECT a.method_ref,(a.consumed_at IS NULL)=(prepared.id IS NULL) AND a.authorized_at>=o.failed_at
      AND (prepared.id IS NULL OR a.consumed_at BETWEEN a.authorized_at AND o.updated_at)
      AND EXISTS(SELECT FROM public.commerce_checkout_recovery_tokens t WHERE t.id=a.token_id
        AND t.order_id=o.order_id AND t.revoked_at=a.authorized_at AND t.expires_at>dispatch_at)
      AND r.id IS NOT NULL AND sandbox.health_state='healthy'
      AND (sandbox.method_ref IS NULL OR sandbox.method_ref=a.method_ref)
      AND (sandbox.evidence_ref IS NULL OR sandbox.evidence_ref=a.method_evidence_ref) INTO candidate,valid
    FROM public.subscription_retry_recovery_authorizations a
    LEFT JOIN public.subscription_retry_receipts r ON r.obligation_id=a.obligation_id AND r.kind='schedule'
      AND r.input->>'authorizationId'=a.id::text AND r.attempt_sequence=last_failure
    WHERE a.obligation_id=o.id AND a.retry_attempt=o.retry_attempt;
    bound:=FOUND;
    IF prepared.id IS NOT NULL AND prepared.input ? 'methodEvidenceRef'
      AND sandbox.evidence_ref IS DISTINCT FROM prepared.input->>'methodEvidenceRef' THEN
      RETURN '{"route":"reconcile","reconcileReason":"payment_outcome_unconfirmed"}'::jsonb;
    END IF;
    IF NOT bound THEN
      -- A legacy subscription may have no mirror. Explicitly unhealthy methods cannot dispatch.
      IF sandbox.subscription_id IS NOT NULL AND sandbox.health_state IS DISTINCT FROM 'healthy' THEN
        candidate:=NULL;
      ELSIF prepared.id IS NULL AND sandbox.method_ref IS NULL AND cardinality(refused)=0 THEN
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
  ELSIF prepared.id IS NOT NULL THEN
    RETURN '{"route":"reconcile","reconcileReason":"prepared"}'::jsonb;
  ELSE
    route:=CASE WHEN needs_grant THEN 'authorized' ELSE 'retry' END;
  END IF;
  RETURN jsonb_build_object('route',route,'failureClass',code);
END;
$$;

CREATE OR REPLACE FUNCTION public.payment_order_refund_balance(p_order uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  purchase public.commerce_orders;
  intent public.commerce_settlement_intents;
  provider_status text;
  settled bigint;
  simulated bigint;
  tax_correction bigint;
  pending boolean;
  uncertain boolean;
  held boolean;
  observed jsonb;
  unmatched boolean;
  progress text;
  remaining bigint;
  positions jsonb;
  balances jsonb;
BEGIN
  SELECT * INTO purchase FROM public.commerce_orders WHERE id=p_order;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT * INTO intent FROM public.commerce_settlement_intents i
    WHERE i.status='settled' AND i.order_id=p_order;
  SELECT s.status INTO provider_status FROM public.payment_provider_states s WHERE s.id=intent.id;
  SELECT coalesce(sum(r.amount_minor) FILTER (WHERE r.status='settled'),0),
    bool_or(r.status='pending'),bool_or(r.status='unknown')
    INTO settled,pending,uncertain FROM public.payment_order_refund_requests r WHERE r.intent_id=intent.id;
  SELECT coalesce(sum(r.amount_minor),0) INTO simulated
    FROM public.payment_simulator_refunds r WHERE r.intent_id=intent.id;
  settled:=settled+simulated;
  SELECT EXISTS (SELECT FROM public.subscription_purchase_groups g
    WHERE g.order_id=p_order AND g.status IN ('refund_required','refunded') AND g.sandbox_refund IS NULL) INTO held;
  observed:=public.payment_refund_readback(intent.id);
  -- Signed ingress may have committed even if application was refused.
  SELECT EXISTS (SELECT FROM public.payment_provider_attempt_evidence e
    WHERE e.settlement_intent_id=intent.id AND e.signature_verified AND (e.event_type='payment.disputed'
      OR (e.event_type='payment.refunded' AND (observed->'providerEventIds' ? e.provider_event_id) IS NOT TRUE))
      -- An event of a proven second payment of this renewal says nothing about its order.
      AND NOT EXISTS (SELECT FROM public.subscription_renewal_operations op JOIN public.subscription_events review ON review.subscription_id=op.subscription_id
        WHERE op.id=purchase.renewal_operation_id AND review.event_type='subscription.renewal_payment_review'
          AND review.payload->>'renewalOperationId'=op.id::text AND review.payload->'proved' ? e.provider_payment_id))
    INTO unmatched;
  IF NOT (held OR settled>0 OR coalesce(pending,false) OR coalesce(uncertain,false) OR unmatched
    OR observed IS NOT NULL OR purchase.status='refunded'
    OR coalesce(provider_status IN ('partially_refunded','refunded','disputed'),false)) THEN RETURN NULL; END IF;

  IF purchase.renewal_operation_id IS NOT NULL OR unmatched OR uncertain OR intent.id IS NULL
    OR (intent.amount_minor,intent.currency_code) IS DISTINCT FROM (purchase.total_amount_minor,purchase.currency_code)
    OR settled>intent.amount_minor OR settled-simulated<>coalesce((observed->>'refundCents')::bigint,0)
    OR (simulated>0 AND intent.channel_key<>'sandbox')
    OR (purchase.status='refunded' AND settled<>intent.amount_minor)
    OR (intent.channel_key<>'sandbox' AND provider_status IS DISTINCT FROM
      CASE WHEN settled=intent.amount_minor THEN 'refunded' WHEN settled>0 THEN 'partially_refunded' ELSE 'succeeded' END)
  THEN progress:='payment_review';
  ELSIF pending THEN progress:='payment_pending';
  ELSE
    progress:='confirmed';
    remaining:=intent.amount_minor-settled;
    IF held AND remaining>0 THEN
      positions:=public.payment_order_refund_positions(p_order,'{"kind":"remaining"}');
      IF remaining IS DISTINCT FROM (SELECT sum((p->>'amountMinor')::bigint) FROM jsonb_array_elements(positions) p) THEN
        progress:='payment_review';
        remaining:=NULL;
      END IF;
    END IF;
  END IF;

  -- reversedMinor tracks gross money. Count only the tax deltas of
  -- settled positions acknowledged by this sale's reversal receipts.
  IF progress='confirmed' AND settled>0
    AND purchase.metadata#>'{quoteSnapshot,quote,context,taxPostingSnapshot}' IS NOT NULL THEN
    SELECT -sum((p->>'taxDeltaMinor')::bigint) INTO tax_correction
    FROM public.tax_transactions t
    JOIN public.payment_order_refund_requests r ON r.intent_id=intent.id AND r.status='settled'
      AND t.refund_posting->'reversals' ? r.id::text
    CROSS JOIN LATERAL jsonb_array_elements(r.positions) p
    WHERE t.order_id=p_order AND t.tax_calculation_id=purchase.tax_calculation_id
      AND (t.refund_posting->>'reversedMinor')::bigint=settled
      AND t.status=CASE WHEN settled=intent.amount_minor THEN 'reversed' ELSE 'committed' END
    HAVING sum((p->>'amountMinor')::bigint)=settled;
    -- A whole refund of an order without a selection has one full reversal.
    IF tax_correction IS NULL AND settled=intent.amount_minor
      AND public.payment_order_refund_tax(p_order)->>'mode'='full' THEN
      SELECT -sum((p->>'taxDeltaMinor')::bigint) INTO tax_correction
      FROM public.tax_transactions t
      JOIN public.payment_order_refund_requests r ON r.intent_id=intent.id AND r.status='settled' AND r.provider_ref IS NOT NULL
      CROSS JOIN LATERAL jsonb_array_elements(r.positions) p
      WHERE t.order_id=p_order AND t.tax_calculation_id=purchase.tax_calculation_id AND t.status='reversed'
      HAVING sum((p->>'amountMinor')::bigint)=settled;
    END IF;
    IF tax_correction IS NULL THEN
      progress:='tax_review';
      remaining:=NULL;
    END IF;
  END IF;

  IF held THEN
    SELECT jsonb_agg(jsonb_build_object('cadenceDays',g.cadence_days,'remainingMinor',
      CASE WHEN remaining IS NOT NULL THEN (SELECT coalesce(sum((p->>'amountMinor')::bigint),0)
        FROM jsonb_array_elements(positions) p WHERE (p->>'sourceOrdinal')::int=ANY(g.source_ordinals)) END)
      ORDER BY g.cadence_days) INTO balances
    FROM public.subscription_purchase_groups g WHERE g.order_id=p_order
      AND g.status IN ('refund_required','refunded') AND g.sandbox_refund IS NULL;
  END IF;
  RETURN jsonb_build_object('status',progress,'remainingMinor',remaining,'currency',purchase.currency_code,
    'groups',coalesce(balances,'[]'::jsonb))
    || CASE WHEN tax_correction IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('taxCorrectionMinor',tax_correction) END;
END;
$$;
