-- A renewal payment without a final result ends by itself: the worker asks the provider, and these functions tell it which
-- payments to ask about and attach what the provider names. The four replaced functions keep their rights and signatures.
-- openlup:allow-grant: service-only payment triage and attachment; browser and PUBLIC access is revoked.

-- The payments to ask about now. `open` has no final result, `refused` can still turn out to be paid, `closed` can hold money
-- that this renewal does not need. The pause between two questions grows with the time since the payment opened.
-- `p_asked_since` adds every payment that was not asked after that time. Without a channel it reads every provider.
-- `events` holds each payment that a signed event named for this renewal, with the refusal when its last event was one.
CREATE FUNCTION public.subscription_renewal_payments_due(p_now timestamptz,p_channel text,p_limit integer,p_asked_since timestamptz DEFAULT NULL)
RETURNS TABLE(operation_id uuid,subscription_id uuid,intent_id uuid,phase text,since timestamptz,asked timestamptz,answer text,events jsonb)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  WITH payments AS (
    SELECT op.id,op.subscription_id AS subscription,i.id AS intent,i.status='settled' AS settled,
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
        CASE WHEN e.event_type='payment.failed' THEN coalesce(e.payload#>>'{openlupEvidence,refusal,code}','indeterminate') END AS refusal
      FROM public.payment_provider_attempt_evidence e WHERE e.settlement_intent_id=intent AND e.signature_verified AND e.provider_payment_id IS NOT NULL
        AND e.event_type IN ('payment.succeeded','payment.failed','payment.requires_action')
      ORDER BY e.provider_payment_id,e.source_evidence->>'observedAt' DESC NULLS LAST,e.created_at DESC) latest),'[]') FROM known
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
  IF s.id IS NULL OR i.status IN ('settled','cancelled') OR o.status IN ('cancelled','expired') OR i.channel_key IS DISTINCT FROM p_provider
    OR op.state NOT IN ('attempt_prepared','refused') THEN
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
        'providerIdempotencyKey',coalesce(sent->>'providerIdempotencyKey',op.identity_key||':'||p_provider),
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

-- A renewal with sales tax on top is retried and paid by link like any other, with the tax that its order already fixed.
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
  success_seen boolean;
BEGIN
  SELECT * INTO o FROM public.subscription_retry_obligations WHERE id=p_obligation;
  IF NOT FOUND OR o.state='recovered' THEN RETURN NULL; END IF;
  IF o.state='prepared' THEN RETURN '{"route":"reconcile","reconcileReason":"prepared"}'::jsonb; END IF;
  -- Verified success or capture review for any attempt on this intent means
  -- the outcome is unconfirmed, whatever history or carrier gap also exists.
  success_seen:=EXISTS (SELECT FROM public.payment_provider_attempt_evidence e WHERE e.settlement_intent_id=o.settlement_intent_id
      AND e.signature_verified AND e.event_type='payment.succeeded')
    OR EXISTS (SELECT FROM public.payment_provider_attempts a WHERE a.settlement_intent_id=o.settlement_intent_id
      AND public.payment_provider_capture_review_required(o.settlement_intent_id,a.id));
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
  IF sequence_no<>o.attempt_sequence+1 THEN RETURN jsonb_build_object('route','reconcile','reconcileReason',
    CASE WHEN success_seen THEN 'payment_outcome_unconfirmed' ELSE 'attempt_history_gap' END); END IF;
  dispatch_at:=greatest(p_now,o.next_retry_at,o.renewal_quarantined_until);
  -- A refusal that the provider states keeps the ordinary schedule, also without a cause. Only the customer allows the next
  -- charge after a payment that nobody could find, and after a restored store learned a refusal that its backup did not have.
  needs_grant:=o.retry_attempt>=4 OR coalesce(failure->>'reason'='provider_payment_unconfirmed',false) OR EXISTS (SELECT FROM public.subscription_events held
    WHERE held.subscription_id=o.subscription_id AND held.idempotency_key='renewal-payment-held:'||o.renewal_operation_id||':'||o.attempt_sequence)
    OR coalesce(code IN ('hard_do_not_retry','mandate_dead','fix_and_retry_customer_action','sca_required'),false);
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

-- It lists renewals with sales tax on top too.
CREATE OR REPLACE FUNCTION public.subscription_retry_job_candidates(p_now timestamptz,p_limit integer,p_population text)
RETURNS TABLE (id uuid, renewal_operation_id uuid, state text, attempt_sequence integer, cycle_snapshot jsonb,
  failure_key text, failure_input jsonb, failure_propagation_pending boolean, prepare_key text, preparation jsonb)
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  WITH eligible AS (
    SELECT o.id,o.renewal_operation_id,o.state,o.attempt_sequence,o.next_retry_at,op.cycle_snapshot,
      CASE WHEN o.state='prepared' THEN 0 WHEN o.next_retry_at<=p_now THEN 1 ELSE 2 END AS lane,
      poll.available_at AS last_readback_deadline,
      latest.receipt_key AS failure_key,latest.input AS failure_input,
      (latest.receipt_key IS NOT NULL
        AND (c.id IS NULL OR COALESCE(c.retry_attempt<(latest.result->>'retry_attempt')::integer,true))) AS failure_propagation_pending,
      prep.receipt_key AS prepare_key,prep.result AS preparation
    FROM public.subscription_retry_obligations o
    JOIN public.subscriptions s ON s.id=o.subscription_id AND s.status='active'
    JOIN public.subscription_renewal_operations op ON op.id=o.renewal_operation_id
    JOIN public.subscription_cycles cycle ON cycle.id=o.cycle_id AND cycle.status='payment_pending'
    JOIN public.commerce_settlement_intents intent ON intent.id=o.settlement_intent_id AND intent.status<>'settled'
    LEFT JOIN public.subscription_dunning_cases c ON c.id=o.case_id
    LEFT JOIN LATERAL (SELECT receipt_key,input,result FROM public.subscription_retry_receipts r
      WHERE r.obligation_id=o.id AND r.kind='failure' ORDER BY r.attempt_sequence DESC LIMIT 1) latest ON true
    LEFT JOIN public.subscription_retry_receipts prep ON prep.obligation_id=o.id
      AND prep.kind='prepare' AND prep.attempt_sequence=o.attempt_sequence
    LEFT JOIN public.subscription_retry_readback_leases poll ON poll.obligation_id=o.id
      AND poll.attempt_sequence=o.attempt_sequence
    WHERE isfinite(p_now) AND p_limit>0 AND p_population IS NOT NULL
      AND (o.renewal_quarantined_until IS NULL OR o.renewal_quarantined_until<=p_now)
      AND ((o.state='prepared' AND (poll.available_at IS NULL OR poll.available_at<=p_now))
        OR (o.state='waiting' AND ((o.next_retry_at<=p_now AND public.subscription_retry_decision(o.id,p_now)->>'route' IN ('retry','authorized'))
          OR (latest.receipt_key IS NOT NULL AND (c.id IS NULL OR c.retry_attempt<(latest.result->>'retry_attempt')::integer)))))
  ), lanes AS (
    SELECT DISTINCT lane FROM eligible
  ), turn AS (
    INSERT INTO public.subscription_retry_queue_turns AS turns (population,last_lane)
    SELECT p_population,min(lane) FROM lanes HAVING count(*)>p_limit AND p_limit>0
    ON CONFLICT (population) DO UPDATE SET last_lane=(
      SELECT lane FROM lanes ORDER BY (lane-turns.last_lane+2)%3 LIMIT 1
    )
    RETURNING last_lane
  ), ranked AS (
    SELECT eligible.*, row_number() OVER (PARTITION BY lane
      ORDER BY last_readback_deadline NULLS FIRST,next_retry_at NULLS FIRST,eligible.id) AS position
    FROM eligible
  )
  SELECT ranked.id,ranked.renewal_operation_id,ranked.state,ranked.attempt_sequence,ranked.cycle_snapshot,
    ranked.failure_key,ranked.failure_input,ranked.failure_propagation_pending,ranked.prepare_key,ranked.preparation
  FROM ranked LEFT JOIN turn ON true
  ORDER BY position,(ranked.lane-COALESCE(turn.last_lane,0)+3)%3 LIMIT GREATEST(p_limit,0);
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
 -- An earlier version of the decision left renewals with tax on top to an operator.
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
 -- A card event can have used the key of this case for an early retry. The customer's own confirmation still counts.
 IF authority.id IS NOT NULL AND EXISTS (SELECT FROM public.subscription_events used WHERE used.subscription_id=subscription.id
  AND used.idempotency_key=event_key AND used.payload->>'recoveryTokenId' IS DISTINCT FROM authority.token_id::text) THEN
  event_key:=event_key||':token:'||authority.token_id::text; END IF;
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

-- A purchase with a fixed payment scope allowed one payment. Its prepared retry is the second one that it allows.
CREATE OR REPLACE FUNCTION public.payment_provider_attempt_prepare(
  p_idempotency_key text,
  p_settlement_intent_id uuid,
  p_provider text,
  p_provider_idempotency_key text,
  p_provider_request_fingerprint text,
  p_provider_flow text,
  p_payment_method_ref text,
  p_request_payload jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_scope constant text := 'commerce.payment_attempt.prepare_provider';
  v_request_fingerprint text;
  v_existing public.payment_provider_receipts%ROWTYPE;
  v_intent record;
  v_attempt public.payment_provider_attempts%ROWTYPE;
  v_attempt_id uuid;
  v_request_payload jsonb;
  v_response jsonb;
  v_order public.commerce_orders%ROWTYPE;
  v_active_attempt public.payment_provider_attempts%ROWTYPE;
  v_observed_success_attempt public.payment_provider_attempts%ROWTYPE;
  v_subscription_status text;
  payment_scope jsonb;
  v_inline_retry boolean := COALESCE(p_request_payload->>'source','')='commerce.checkout-inline-recovery.prepare.v1';
  v_expected_attempt_id uuid;
  v_hold record;
BEGIN
  IF v_inline_retry THEN
   IF NOT regexp_like(COALESCE(p_request_payload->>'expectedPaymentAttemptId',''),
     '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}$')
    OR NOT regexp_like(COALESCE(p_request_payload->>'retryRequestId',''),
     '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}$')
    OR COALESCE(p_request_payload->>'purchaseContext','') NOT IN ('one_time','subscription_initial') THEN
    RAISE EXCEPTION 'payment_control_inline_retry_invalid_context' USING ERRCODE='22023'; END IF;
   v_expected_attempt_id:=(p_request_payload->>'expectedPaymentAttemptId')::uuid;
  END IF;
  IF p_idempotency_key IS NULL OR btrim(p_idempotency_key) = '' OR length(p_idempotency_key) < 8
    OR p_settlement_intent_id IS NULL
    OR p_provider IS NULL OR btrim(p_provider) = ''
    OR p_provider_idempotency_key IS NULL OR btrim(p_provider_idempotency_key) = ''
    OR p_provider_request_fingerprint IS NULL OR btrim(p_provider_request_fingerprint) = ''
    OR p_provider_flow IS NULL OR btrim(p_provider_flow) = ''
  THEN
    RAISE EXCEPTION 'payment_control_provider_attempt_prepare_invalid_input' USING ERRCODE = '22023';
  END IF;

  IF p_provider_flow NOT IN (
    'one_time_payment',
    'setup_reusable_method',
    'off_session_payment',
    'blik_one_time',
    'blik_one_click',
    'pbl_one_time',
    'blik_recurring_activation',
    'recurring_charge'
  ) THEN
    RAISE EXCEPTION 'payment_control_provider_attempt_prepare_invalid_flow' USING ERRCODE = '22023';
  END IF;

  PERFORM public.payment_provider_lock_aggregate(p_settlement_intent_id);
  payment_scope:=public.commerce_checkout_payment_scope_v1(p_settlement_intent_id);
  IF payment_scope IS NOT NULL AND (
    payment_scope IS DISTINCT FROM p_request_payload->'paymentScope'
    OR p_provider IS DISTINCT FROM payment_scope->>'providerKey'
    OR p_request_payload->>'mode' IS DISTINCT FROM 'test'
    OR NOT EXISTS (
      SELECT FROM public.commerce_settlement_intents i JOIN public.payment_provider_states ps ON ps.id=i.id JOIN public.commerce_orders o ON o.id=i.order_id
      WHERE i.id=p_settlement_intent_id AND i.channel_key=p_provider
        AND p_request_payload->'amountMinor'=to_jsonb(i.amount_minor) AND i.amount_minor=o.total_amount_minor
        AND p_request_payload->>'currency'=i.currency_code AND i.currency_code=o.currency_code
        AND i.currency_code=payment_scope->>'currency'
        AND p_request_payload#>>'{methodSelection,family}'=payment_scope->>'methodKey' AND
        (ps.target_kind='subscription_cycle' AND p_request_payload->>'purpose'='renewal-unattended'
         OR ps.target_kind='one_time_order' AND p_request_payload->>'purpose'='initial'
           AND p_request_payload->>'clientId'=o.client_id::text AND p_request_payload->>'orderRef'=o.id::text))
    OR EXISTS (SELECT FROM public.payment_provider_attempts a WHERE a.settlement_intent_id=p_settlement_intent_id
      AND a.idempotency_key IS DISTINCT FROM p_idempotency_key AND NOT EXISTS (SELECT FROM public.subscription_retry_receipts sent
        JOIN public.subscription_retry_obligations retry ON retry.id=sent.obligation_id AND retry.attempt_sequence=sent.attempt_sequence
        WHERE retry.settlement_intent_id=p_settlement_intent_id AND retry.state='prepared' AND sent.kind='prepare'
          AND sent.input->>'idempotencyKey'=p_idempotency_key))
  ) THEN
    RAISE EXCEPTION 'payment_provider_scope_mismatch' USING ERRCODE='22023';
  END IF;
  v_request_payload := COALESCE(p_request_payload, '{}'::jsonb) || jsonb_build_object(
    'providerIdempotencyKey', p_provider_idempotency_key,
    'providerRequestFingerprint', p_provider_request_fingerprint,
    'providerFlow', p_provider_flow,
    'paymentMethodRef', p_payment_method_ref
  );

  v_request_fingerprint := md5(
    p_settlement_intent_id::text || '|' ||
    p_provider || '|' ||
    p_provider_idempotency_key || '|' ||
    p_provider_request_fingerprint || '|' ||
    p_provider_flow || '|' ||
    COALESCE(p_payment_method_ref, '') || '|' ||
    v_request_payload::text
  );

  IF v_inline_retry AND EXISTS(SELECT 1 FROM public.commerce_settlement_intents i
    JOIN public.commerce_orders o ON o.id=i.order_id WHERE i.id=p_settlement_intent_id
     AND (o.status<>'pending_payment' OR o.metadata->>'paymentStatus'='expired')) THEN
    RAISE EXCEPTION 'payment_control_inline_retry_order_not_payable' USING ERRCODE='55000';
  END IF;

  SELECT *
    INTO v_existing
    FROM public.payment_provider_receipts
   WHERE scope = v_scope
     AND idempotency_key = p_idempotency_key
   FOR UPDATE;

  IF FOUND THEN
    IF v_existing.status = 'completed'
      AND v_existing.request_fingerprint = v_request_fingerprint
      AND v_existing.response_payload IS NOT NULL
    THEN
      v_attempt_id := (v_existing.response_payload -> 'paymentAttempt' ->> 'id')::uuid;
      SELECT *
        INTO v_attempt
        FROM public.payment_provider_attempts
       WHERE id = v_attempt_id;

      IF FOUND THEN
        RETURN jsonb_build_object(
          'contractVersion', 'commerce.v0',
          'paymentAttempt', jsonb_build_object(
            'id', v_attempt.id,
            'paymentIntentId', v_attempt.settlement_intent_id,
            'status', v_attempt.status,
            'provider', v_attempt.provider,
            'providerAttemptId', v_attempt.provider_attempt_id,
            'providerSessionId', v_attempt.provider_session_id,
            'nextActionKind', v_attempt.next_action_kind,
            'idempotencyKey', p_idempotency_key,
            'replayed', true
          )
        );
      END IF;

      RETURN jsonb_set(v_existing.response_payload, '{paymentAttempt,replayed}', 'true'::jsonb, false);
    END IF;

    RAISE EXCEPTION 'payment_control_provider_attempt_prepare_idempotency_conflict' USING ERRCODE = '23505';
  END IF;

  SELECT ps.*,i.amount_minor,i.currency_code AS currency,i.order_id,i.status AS settlement_status
    INTO v_intent FROM public.payment_provider_states ps
    JOIN public.commerce_settlement_intents i ON i.id=ps.id
    WHERE ps.id=p_settlement_intent_id FOR UPDATE OF ps;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'payment_control_provider_attempt_prepare_intent_not_found' USING ERRCODE = '22023';
  END IF;
  IF v_intent.status IN ('succeeded', 'cancelled', 'refunded', 'partially_refunded', 'disputed')
    OR v_intent.settlement_status IN ('settled','cancelled') THEN
    RAISE EXCEPTION 'payment_control_provider_attempt_prepare_intent_not_retryable' USING ERRCODE = '22023';
  END IF;

  -- Exact persisted receipts have already replayed above. A fresh browser key
  -- cannot authorize another provider call while any exact attempt is unresolved.
  SELECT a.* INTO v_observed_success_attempt FROM public.payment_provider_attempts a
  WHERE a.settlement_intent_id=v_intent.id AND a.payment_id=v_intent.payment_id AND EXISTS(
   SELECT 1 FROM public.payment_provider_attempt_evidence e WHERE e.settlement_intent_id=a.settlement_intent_id
    AND e.payment_attempt_id=a.id AND e.provider=a.provider AND e.provider_payment_id=a.provider_attempt_id
    AND e.signature_verified IS TRUE AND e.event_type='payment.succeeded')
  ORDER BY a.created_at DESC,a.id DESC LIMIT 1 FOR UPDATE;
  IF FOUND THEN
   RETURN jsonb_set(public.payment_provider_attempt_read(v_intent.id,v_observed_success_attempt.id),'{paymentAttempt,replayed}','true'::jsonb,false);
  END IF;
  SELECT * INTO v_order FROM public.commerce_orders WHERE id=v_intent.order_id;
  SELECT status INTO v_subscription_status FROM public.subscriptions WHERE id=v_intent.subscription_id;
  IF v_inline_retry THEN
   IF v_order.status<>'pending_payment' OR v_order.metadata->>'paymentStatus'='expired' THEN
    RAISE EXCEPTION 'payment_control_inline_retry_order_not_payable' USING ERRCODE='55000'; END IF;
   IF v_intent.status<>'failed' OR v_intent.active_attempt_id IS DISTINCT FROM v_expected_attempt_id THEN
    RAISE EXCEPTION 'payment_control_inline_retry_predecessor_mismatch' USING ERRCODE='55000'; END IF;
   SELECT * INTO v_active_attempt FROM public.payment_provider_attempts WHERE id=v_expected_attempt_id
    AND settlement_intent_id=v_intent.id AND payment_id=v_intent.payment_id FOR UPDATE;
   IF NOT FOUND OR v_active_attempt.status<>'failed' THEN
    RAISE EXCEPTION 'payment_control_inline_retry_predecessor_mismatch' USING ERRCODE='55000'; END IF;
   IF p_request_payload->>'purchaseContext'='subscription_initial' THEN
    IF NOT EXISTS(SELECT 1 FROM public.subscription_activations activation WHERE activation.order_id=v_order.id
     AND activation.client_id=v_order.client_id AND activation.state='provisional' AND activation.subscription_id IS NULL)
     OR NOT EXISTS(SELECT 1 FROM public.payment_provider_profile(p_provider) policy WHERE policy.initial_flow=p_provider_flow) THEN
     RAISE EXCEPTION 'payment_control_inline_retry_context_mismatch' USING ERRCODE='55000'; END IF;
   ELSIF v_intent.target_kind<>'one_time_order' OR EXISTS(SELECT 1 FROM public.subscription_activations WHERE order_id=v_order.id)
    OR NOT EXISTS(SELECT 1 FROM public.payment_provider_profile(p_provider) policy WHERE policy.one_time_flow=p_provider_flow) THEN
    RAISE EXCEPTION 'payment_control_inline_retry_context_mismatch' USING ERRCODE='55000'; END IF;
  END IF;
  IF v_intent.target_kind='subscription_cycle' AND (v_subscription_status IS NULL OR v_subscription_status<>'active') THEN
   IF NOT EXISTS(SELECT 1 FROM public.payment_provider_attempts WHERE settlement_intent_id=v_intent.id
    AND status NOT IN ('blocked_preflight','failed','cancelled','expired')) THEN
    UPDATE public.payment_provider_states SET status='cancelled',failure_reason='subscription_not_chargeable',updated_at=now()
     WHERE id=v_intent.id AND status IN ('created','failed');
    UPDATE public.commerce_settlement_intents SET status='cancelled',failure_reason='subscription_not_chargeable',updated_at=now()
     WHERE id=v_intent.id AND status IN ('created','failed');
    UPDATE public.subscription_cycles SET status='cancelled',updated_at=now() WHERE id=v_intent.subscription_cycle_id
     AND subscription_id=v_intent.subscription_id AND status IN ('planned','payment_pending');
    UPDATE public.subscription_retry_obligations SET next_retry_at=NULL,updated_at=now() WHERE cycle_id=v_intent.subscription_cycle_id AND state='waiting';
    -- Local renewal preparation commits stock before provider preparation. A
    -- definite no-dispatch refusal belongs to the renewal outcome owner, which
    -- releases that committed reservation as well as terminalizing the operation.
    IF EXISTS(SELECT 1 FROM public.subscription_renewal_operations
      WHERE id=v_order.renewal_operation_id AND state='attempt_prepared') THEN
     PERFORM public.commerce_record_subscription_renewal_outcome(
      v_order.renewal_operation_id,'not-chargeable:'||v_intent.id,
      v_order.renewal_operation_fingerprint,'refused',NULL,'subscription_not_chargeable',now());
     UPDATE public.commerce_settlement_intents SET status='cancelled',failure_reason='subscription_not_chargeable',updated_at=now()
      WHERE id=v_intent.id AND status='failed';
    END IF;
    UPDATE public.commerce_orders SET status='cancelled',updated_at=now(),metadata=metadata||jsonb_build_object('paymentStatus','cancelled','cancelReason','subscription_not_chargeable','source','payment.control.prepare')
     WHERE id=v_intent.order_id AND status='pending_payment';
    FOR v_hold IN SELECT id FROM public.fulfillment_inventory_reservations
     WHERE purchase_order_id=v_intent.order_id AND status='held' ORDER BY id FOR UPDATE LOOP
     PERFORM public.fulfillment_release_purchase_reservation(
      'not-chargeable:'||v_hold.id,v_hold.id,'subscription_not_chargeable','{}'::jsonb,now());
    END LOOP;
   END IF;
   RETURN jsonb_build_object('contractVersion','commerce.v0','paymentAttemptAdmission',jsonb_build_object(
    'status','skipped_not_chargeable','reason','payment_control_subscription_not_chargeable','paymentIntentId',v_intent.id));
  END IF;
  IF v_intent.active_attempt_id IS NOT NULL THEN
   SELECT * INTO v_active_attempt FROM public.payment_provider_attempts WHERE id=v_intent.active_attempt_id FOR UPDATE;
   IF FOUND AND v_active_attempt.status NOT IN ('blocked_preflight','failed','cancelled','expired') THEN
    RETURN jsonb_set(public.payment_provider_attempt_read(v_intent.id,v_active_attempt.id),'{paymentAttempt,replayed}','true'::jsonb,false);
   END IF;
  END IF;

  INSERT INTO public.payment_provider_receipts (
    scope,
    idempotency_key,
    request_fingerprint,
    status,
    metadata
  )
  VALUES (
    v_scope,
    p_idempotency_key,
    v_request_fingerprint,
    'in_progress',
    jsonb_build_object('boundary', 'payment_provider_attempt_prepare')
  );

  INSERT INTO public.payment_provider_attempts (
    settlement_intent_id,
    payment_id,
    provider,
    provider_attempt_id,
    provider_session_id,
    idempotency_key,
    status,
    amount_minor,
    currency,
    next_action_kind,
    request_payload,
    response_payload
  )
  VALUES (
    v_intent.id,
    v_intent.payment_id,
    p_provider,
    NULL,
    NULL,
    p_idempotency_key,
    'created',
    v_intent.amount_minor,
    v_intent.currency,
    NULL,
    v_request_payload,
    jsonb_build_object('providerCallPlanned', true, 'providerCall', false)
  )
  RETURNING * INTO v_attempt;

  UPDATE public.payment_provider_states
     SET active_attempt_id = v_attempt.id,
         status = 'processing',
         updated_at = now()
   WHERE id = v_intent.id;

  UPDATE public.payment_provider_states
     SET payment_status = 'pending',
         provider = p_provider,
         metadata = metadata || jsonb_build_object(
           'paymentIntentId', v_intent.id,
           'paymentAttemptId', v_attempt.id,
           'source', 'payment.control.v0'
         ),
         updated_at = now()
   WHERE payment_id = v_intent.payment_id;

  INSERT INTO public.payment_provider_transitions (
    settlement_intent_id,
    payment_attempt_id,
    transition_kind,
    from_status,
    to_status,
    reason,
    idempotency_key,
    payload
  )
  VALUES (
    v_intent.id,
    v_attempt.id,
    'attempt',
    'created',
    'created',
    'provider_attempt_prepared',
    p_idempotency_key || ':attempt_prepared',
    jsonb_build_object(
      'provider', p_provider,
      'providerIdempotencyKey', p_provider_idempotency_key,
      'providerRequestFingerprint', p_provider_request_fingerprint,
      'providerFlow', p_provider_flow
    )
  )
  ON CONFLICT (idempotency_key) DO NOTHING;

  v_response := jsonb_build_object(
    'contractVersion', 'commerce.v0',
    'paymentAttempt', jsonb_build_object(
      'id', v_attempt.id,
      'paymentIntentId', v_intent.id,
      'status', v_attempt.status,
      'provider', v_attempt.provider,
      'providerAttemptId', v_attempt.provider_attempt_id,
      'providerSessionId', v_attempt.provider_session_id,
      'nextActionKind', v_attempt.next_action_kind,
      'idempotencyKey', p_idempotency_key,
      'replayed', false
    )
  );

  UPDATE public.payment_provider_receipts
     SET status = 'completed',
         response_payload = v_response,
         metadata = metadata || jsonb_build_object('paymentIntentId', v_intent.id, 'paymentAttemptId', v_attempt.id)
   WHERE scope = v_scope
     AND idempotency_key = p_idempotency_key;

  RETURN v_response;
END;
$$;
