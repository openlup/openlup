-- One decision before and after the provider marker. Only the private
-- dispatch gate can exclude one identified, still unsent payment attempt.
CREATE FUNCTION public.subscription_retry_at_marker(p_obligation uuid,p_now timestamptz,p_method text,p_marker uuid)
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
  sale_retry jsonb;
  escalated record;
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
  -- reconcile it, exposing an escalated timeout explicitly while keeping
  -- dispatch validation strict.
  IF o.state='prepared' AND p_method IS NULL THEN
    SELECT e.escalated_at, e.escalation_reason, COALESCE(p.created_at, o.updated_at) AS prepared_at
      INTO escalated
      FROM public.subscription_retry_prepared_escalations e
      LEFT JOIN public.subscription_retry_receipts p
        ON p.obligation_id=o.id AND p.kind='prepare' AND p.attempt_sequence=o.attempt_sequence
     WHERE e.obligation_id=o.id AND e.attempt_sequence=o.attempt_sequence;
    IF FOUND THEN
      RETURN jsonb_build_object(
        'route','reconcile',
        'reconcileReason','prepared_timeout_escalated',
        'escalatedAt',escalated.escalated_at,
        'escalationReason',escalated.escalation_reason,
        'preparedAt',escalated.prepared_at
      );
    END IF;
    RETURN '{"route":"reconcile","reconcileReason":"prepared"}'::jsonb;
  END IF;
  -- Do not spend the promised rung while a different session can collect.
  IF EXISTS (
    SELECT FROM public.payment_provider_states s JOIN public.payment_provider_attempts a ON a.settlement_intent_id=s.id
    WHERE s.subscription_cycle_id=o.cycle_id AND a.id IS DISTINCT FROM p_marker
      AND a.status NOT IN ('blocked_preflight','failed','cancelled','expired')
  ) THEN
    RETURN '{"route":"reconcile","reconcileReason":"payment_outcome_unconfirmed"}'::jsonb;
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
        AND a.status='failed'
        -- A stopped worker may have no prepared provider row. Only the
        -- renewal attachment path can reconstruct that missing attempt.
        AND (a.request_payload->>'providerFlow' IN ('off_session_payment','recurring_charge')
          OR (NOT (a.request_payload ? 'providerFlow') AND a.request_payload->>'purpose'='renewal-unattended'
            AND a.response_payload @> '{"providerCall":false,"savedLate":true}'::jsonb
            AND a.request_payload->>'orderRef'=o.order_id::text
            AND NOT EXISTS (SELECT FROM public.payment_provider_transitions t
              WHERE t.payment_attempt_id=a.id AND t.reason IN
                ('provider_attempt_prepared','provider_attempt_recorded','provider_preflight_blocked'))))
        AND NOT EXISTS (SELECT FROM public.payment_provider_transitions t
          WHERE t.settlement_intent_id=s.id AND t.payment_attempt_id=a.id AND t.reason='provider_attempt_prepared'
            AND (t.payload->>'providerFlow' IN ('off_session_payment','recurring_charge')) IS NOT TRUE)
        AND CASE WHEN p_marker IS NULL THEN s.status='failed' AND (rung.attempt_sequence<>last_failure OR a.id=s.active_attempt_id)
          ELSE s.status='processing' AND s.active_attempt_id=p_marker AND a.id<>p_marker END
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
    sale_retry:=public.renewal_sale_retry_state(o.id,p_method IS NOT NULL,p_marker);
    IF sale_retry->>'route'='reconcile' THEN RETURN sale_retry; END IF;
    IF sale_retry IS NULL OR NOT public.subscription_method_uses_recorded_refs(o.subscription_id)
      OR p_now IS NULL OR p_now<floor_at OR clock_timestamp()<floor_at THEN
      RETURN jsonb_build_object('route','manual','failureClass',code);
    END IF;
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
  -- Keep recovery scheduling, legacy candidates and unauthenticated method
  -- reads manual. Only the opted-in queue understands the verification hint.
  IF sale_retry IS NOT NULL THEN
    IF needs_grant OR bound OR candidate IS NULL OR (candidate<>ALL(refused)) IS NOT TRUE
      OR (p_method IS NOT NULL AND (candidate<>p_method OR sale_retry->>'step'<>'bound')) THEN
      RETURN jsonb_build_object('route','manual','failureClass',code);
    END IF;
    IF p_method IS NULL THEN
      RETURN jsonb_build_object('route','manual','failureClass',code,'saleRetry',sale_retry);
    END IF;
    IF prepared.id IS NOT NULL THEN
      IF prepared.receipt_key IS DISTINCT FROM 'sale-retry:'||(sale_retry->>'generation') THEN RETURN NULL; END IF;
      RETURN '{"route":"reconcile","reconcileReason":"prepared"}'::jsonb;
    END IF;
    RETURN jsonb_build_object('route','retry','failureClass',code,'saleRetry',sale_retry);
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

REVOKE ALL ON FUNCTION public.subscription_retry_at_marker(uuid,timestamptz,text,uuid) FROM PUBLIC;
CREATE OR REPLACE FUNCTION public.subscription_retry_decision(p_obligation uuid,p_now timestamptz,p_method text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  RETURN public.subscription_retry_at_marker(p_obligation,p_now,p_method,NULL);
END;
$$;

-- Run once, only from the live winner, after both preparations commit.
-- A lost reply consumes this right. Reconciliation never calls this function.
CREATE FUNCTION public.renewal_sale_dispatch(p_intent uuid,p_attempt uuid,p_generation uuid,p_digest text,p_deadline timestamptz)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  o public.subscription_retry_obligations;
  rec jsonb;
  winner jsonb;
  key text := 'sale-retry:'||p_generation;
  method text;
  reservation public.fulfillment_inventory_reservations;
  line record;
  available bigint;
  committed bigint;
  checked_at timestamptz;
BEGIN
  PERFORM public.payment_provider_lock_aggregate(p_intent);
  SELECT debt.* INTO o FROM public.subscription_retry_obligations debt
    JOIN public.subscription_cycles c ON c.id=debt.cycle_id
    WHERE debt.settlement_intent_id=p_intent AND debt.state='prepared'
      AND debt.cycle_snapshot#>>'{pricingSnapshot,pricingMode}'='net_fixed'
    FOR UPDATE OF debt,c;
  IF NOT FOUND THEN RETURN false; END IF;
  SELECT renewal_retry INTO rec FROM public.tax_transactions WHERE order_id=o.order_id FOR UPDATE;
  winner:=rec->'versions'->-1;
  IF (rec#>>'{policy,digest}'=p_digest AND winner->>'generation'=p_generation::text
    AND NOT coalesce(rec->'dispatches','{}'::jsonb) ? p_generation::text) IS NOT TRUE THEN RETURN false; END IF;
  PERFORM 1 FROM public.subscription_retry_readback_leases WHERE obligation_id=o.id
    AND attempt_sequence=o.attempt_sequence AND available_at=p_deadline FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  SELECT r.input->>'paymentMethodRef' INTO method FROM public.subscription_retry_receipts r
    JOIN public.subscription_retry_receipts failure ON failure.obligation_id=o.id
      AND failure.kind='failure' AND failure.attempt_sequence=o.attempt_sequence-1
      AND p_deadline<=(failure.result->>'next_retry_at')::timestamptz+make_interval(hours=>(rec#>>'{policy,maxAgeHours}')::integer)
    JOIN public.payment_provider_states s ON s.id=p_intent AND s.status='processing' AND s.payment_status='pending'
    JOIN public.payment_provider_attempts a ON a.id=s.active_attempt_id AND a.payment_id=s.payment_id AND a.settlement_intent_id=s.id
    JOIN public.payment_provider_receipts marker ON marker.scope='commerce.payment_attempt.prepare_provider'
      AND marker.status='completed' AND marker.idempotency_key=a.idempotency_key
      AND marker.response_payload#>>'{paymentAttempt,id}'=a.id::text
      AND marker.response_payload#>>'{paymentAttempt,paymentIntentId}'=p_intent::text
    WHERE r.obligation_id=o.id AND r.kind='prepare' AND r.attempt_sequence=o.attempt_sequence
      AND r.receipt_key=key AND a.idempotency_key=key AND a.id=p_attempt
      AND a.status='created' AND a.provider_attempt_id IS NULL AND a.provider_session_id IS NULL
      AND a.response_payload='{"providerCallPlanned":true,"providerCall":false}'::jsonb
      AND a.provider=rec#>>'{binding,scope,providerKey}' AND a.currency='USD'
      AND to_jsonb(a.amount_minor)=r.input->'amountMinor'
      AND a.request_payload->'paymentScope'=rec#>'{binding,scope}'
      AND a.request_payload->>'providerIdempotencyKey'=key
      AND a.request_payload->>'providerRequestFingerprint'=o.operation_fingerprint
      AND a.request_payload->>'paymentMethodRef'=r.input->>'paymentMethodRef'
      AND a.request_payload->>'customerRef'=o.cycle_snapshot->>'payerAccountRef'
      AND a.request_payload->>'orderRef'=o.order_id::text
    FOR UPDATE OF s,a,marker,r;
  IF method IS NULL THEN RETURN false; END IF;

  SELECT * INTO reservation FROM public.fulfillment_inventory_reservations
    WHERE renewal_operation_id=o.renewal_operation_id AND operation_fingerprint=o.operation_fingerprint
      AND status='committed' FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  PERFORM stock.sku FROM public.fulfillment_stock_current stock
    JOIN public.fulfillment_inventory_reservation_lines l ON l.sku=stock.sku
    WHERE l.reservation_id=reservation.id AND stock.source_key=reservation.source_key
    ORDER BY stock.sku FOR UPDATE OF stock;
  FOR line IN SELECT * FROM public.fulfillment_inventory_reservation_lines WHERE reservation_id=reservation.id ORDER BY sku LOOP
    SELECT least(for_sale_quantity,sale_ceiling) INTO available FROM public.fulfillment_stock_current
      WHERE source_key=reservation.source_key AND sku=line.sku AND inventory_class='sellable' AND stale_after>=p_deadline;
    SELECT sum(l.quantity) INTO committed FROM public.fulfillment_inventory_reservation_lines l
      JOIN public.fulfillment_inventory_reservations rr ON rr.id=l.reservation_id
      WHERE rr.source_key=reservation.source_key AND l.sku=line.sku
        AND (rr.status='committed' OR (rr.status='held' AND rr.expires_at>clock_timestamp()));
    IF available IS NULL OR committed IS NULL OR available<committed THEN RETURN false; END IF;
  END LOOP;
  IF NOT FOUND OR EXISTS (SELECT FROM public.payment_provider_attempt_evidence e
    WHERE e.settlement_intent_id=p_intent AND e.payment_attempt_id=p_attempt)
    OR EXISTS (SELECT FROM public.payment_provider_reconciliation_runs r WHERE r.payment_intent_id=p_intent
      AND (r.payment_attempt_id=p_attempt OR r.provider_status='succeeded' OR r.payload->>'normalizedStatus'='succeeded'))
    -- The sale checks use the database clock. Check method expiry at
    -- the last possible response as well as at the current instant.
    OR public.subscription_retry_at_marker(o.id,p_deadline,method,p_attempt)->>'reconcileReason'
      IS DISTINCT FROM 'prepared' THEN RETURN false; END IF;
  checked_at:=clock_timestamp();
  -- The rail may receive the committed result at any point before the
  -- lease expires. Keep both margins even for the last permitted send.
  IF (isfinite(p_deadline) AND checked_at<p_deadline AND p_deadline<=checked_at+interval '30 seconds'
    AND p_deadline+((rec#>>'{policy,captureMs}')::integer*interval '1 millisecond')<(winner->>'captureBefore')::timestamptz
    AND p_deadline+(((rec#>>'{policy,captureMs}')::integer+greatest(1000,(rec#>>'{policy,postingMs}')::integer))*interval '1 millisecond')<(winner->>'postBefore')::timestamptz
    ) IS NOT TRUE THEN RETURN false; END IF;
  UPDATE public.tax_transactions SET renewal_retry=jsonb_set(rec,'{dispatches}',
    coalesce(rec->'dispatches','{}'::jsonb)||jsonb_build_object(p_generation::text,jsonb_build_object(
      'sequence',o.attempt_sequence,'attempt',p_attempt,'proof',winner->'proofDigest','at',checked_at)))
    WHERE order_id=o.order_id;
  IF NOT FOUND THEN RETURN false; END IF;
  -- The update can itself wait. Roll the stamp back if the live deadline,
  -- stock or the shared sale authority expired in the meantime.
  IF public.renewal_sale_retry_state(o.id,true,p_attempt)->>'step' IS DISTINCT FROM 'bound'
    OR clock_timestamp()>=p_deadline THEN
    RAISE EXCEPTION 'renewal_sale_retry_window_closed' USING ERRCODE='22023';
  END IF;
  RETURN true;
END;
$$;
REVOKE ALL ON FUNCTION public.renewal_sale_dispatch(uuid,uuid,uuid,text,timestamptz) FROM PUBLIC;

-- Null keeps the original sale path. Once rebound, an uncertain capture
-- must never fall back to the original calculation, even after restart.
CREATE FUNCTION public.renewal_sale_capture(p_order uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  rec jsonb;
  winner jsonb;
  sent jsonb;
  captured timestamptz;
BEGIN
  SELECT renewal_retry INTO rec FROM public.tax_transactions WHERE order_id=p_order;
  winner:=rec->'versions'->-1;
  IF winner IS NULL THEN RETURN NULL; END IF;
  sent:=rec->'dispatches'->(winner->>'generation');
  SELECT c.captured_at INTO captured FROM public.payment_read_capture_time(p_order,NULL) c
    JOIN public.commerce_settlement_intents i ON i.id=c.intent_id AND i.order_id=p_order AND i.status='settled'
    JOIN public.payment_provider_states s ON s.id=i.id AND s.status IN ('succeeded','partially_refunded','refunded')
    JOIN public.payment_provider_attempts a ON a.id=s.active_attempt_id AND a.settlement_intent_id=i.id AND a.payment_id=s.payment_id
    -- An intent-level webhook may have attached a late payment without
    -- proving that the winning attempt created that provider reference.
    JOIN public.payment_provider_receipts finalized ON finalized.scope='commerce.payment_attempt.finalize_provider'
      AND finalized.idempotency_key=a.idempotency_key||':finalize' AND finalized.status='completed'
      AND finalized.response_payload#>>'{paymentAttempt,id}'=a.id::text
      AND finalized.response_payload#>>'{paymentAttempt,paymentIntentId}'=i.id::text
      AND finalized.response_payload#>>'{paymentAttempt,providerAttemptId}'=a.provider_attempt_id
    JOIN public.payment_provider_attempt_evidence e ON e.id=c.evidence_id AND e.payment_attempt_id=a.id
    JOIN public.subscription_retry_obligations o ON o.settlement_intent_id=i.id AND o.state='recovered'
    JOIN public.subscription_retry_receipts paid ON paid.obligation_id=o.id AND paid.kind='recovery'
      AND paid.attempt_sequence=o.attempt_sequence AND paid.input->>'prepareKey'=a.idempotency_key
    JOIN public.payment_truth_events v ON v.id=c.truth_id AND v.ingest_idempotency_key=paid.receipt_key
    JOIN public.payment_provider_transitions t ON t.settlement_intent_id=i.id AND t.payment_attempt_id=a.id
      AND t.provider_event_id=e.id AND t.transition_kind='business_result' AND t.reason='state_changed' AND t.to_status='succeeded'
    WHERE c.kind='authoritative' AND c.route='signed_webhook' AND c.payment_mode='test'
      AND c.provider=i.channel_key AND a.provider=c.provider AND c.provider=rec#>>'{binding,scope,providerKey}'
      AND e.payload->'providerAccountRef'=rec#>'{binding,scope,accountRef}'
      AND a.request_payload->'paymentScope'=rec#>'{binding,scope}'
      AND i.id::text=rec#>>'{binding,intent}' AND a.id::text=sent->>'attempt'
      AND o.attempt_sequence::text=sent->>'sequence' AND sent->'proof'=winner->'proofDigest'
      AND a.idempotency_key='sale-retry:'||(winner->>'generation') AND a.status='succeeded'
      AND a.provider_attempt_id=e.provider_payment_id AND a.provider_attempt_id=s.provider_payment_id
      AND (a.amount_minor,a.currency)=(i.amount_minor,i.currency_code)
      AND (e.amount_minor,e.currency)=(i.amount_minor,i.currency_code)
      AND paid.input->>'attemptRef'=a.id::text AND paid.input->>'evidenceKey'='provider:'||e.id::text
      AND paid.input->>'externalRef'=a.provider_attempt_id
      AND c.captured_at>=date_trunc('second',(sent->>'at')::timestamptz)
      AND c.captured_at>=(winner#>>'{result,evidence,calculatedAt}')::timestamptz
      AND c.captured_at<(winner->>'captureBefore')::timestamptz
      AND NOT EXISTS (SELECT FROM public.payment_provider_attempt_evidence other
        WHERE other.settlement_intent_id=i.id AND other.signature_verified AND other.event_type='payment.succeeded'
          AND (other.payment_attempt_id IS DISTINCT FROM a.id OR other.provider_payment_id IS DISTINCT FROM a.provider_attempt_id));
  IF captured IS NULL THEN RETURN '{"kind":"review"}'::jsonb; END IF;
  RETURN jsonb_build_object('kind','verified','capturedAt',captured,'version',winner,
    'installationRef',rec#>>'{binding,scope,installationRef}');
END;
$$;
REVOKE ALL ON FUNCTION public.renewal_sale_capture(uuid) FROM PUBLIC;

DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
  EXECUTE 'REVOKE ALL ON FUNCTION public.subscription_retry_at_marker(uuid,timestamptz,text,uuid), public.renewal_sale_dispatch(uuid,uuid,uuid,text,timestamptz), public.renewal_sale_capture(uuid) FROM anon';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
  EXECUTE 'REVOKE ALL ON FUNCTION public.subscription_retry_at_marker(uuid,timestamptz,text,uuid), public.renewal_sale_dispatch(uuid,uuid,uuid,text,timestamptz), public.renewal_sale_capture(uuid) FROM authenticated';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
  EXECUTE 'REVOKE ALL ON FUNCTION public.subscription_retry_at_marker(uuid,timestamptz,text,uuid), public.renewal_sale_dispatch(uuid,uuid,uuid,text,timestamptz), public.renewal_sale_capture(uuid) FROM service_role';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
  EXECUTE 'GRANT EXECUTE ON FUNCTION public.renewal_sale_dispatch(uuid,uuid,uuid,text,timestamptz), public.renewal_sale_capture(uuid) TO service_role';
END IF; END; $$;
