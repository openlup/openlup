-- Only a newly admitted sale has this private record. The original calculation
-- and all failure and preparation receipts remain the historical facts.
ALTER TABLE public.tax_transactions ADD COLUMN renewal_retry jsonb;

-- Recompute the binding from the actual purchase, subscription and method.
-- This routine is internal to the definer functions below.
CREATE FUNCTION public.renewal_sale_binding(p_intent uuid, p_lock boolean) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  scope jsonb := public.commerce_checkout_payment_scope_v1(p_intent);
  sale record;
  m public.payment_method_refs;
  terms public.subscription_renewal_terms;
  snap jsonb;
  pricing jsonb;
  tax jsonb;
BEGIN
  -- Recovering the sealed input takes the existing privacy lock. Reporting
  -- snapshots that cannot take it must stay on the manual path.
  IF current_setting('transaction_isolation')<>'read committed'
    OR current_setting('transaction_read_only')<>'off' THEN RETURN NULL; END IF;
  IF (scope @> '{"mode":"test","methodKey":"card","currency":"USD"}') IS NOT TRUE THEN RETURN NULL; END IF;
  SELECT i.order_id,i.amount_minor,op.id,op.subscription_id,op.operation_fingerprint,op.cycle_snapshot,
    s.client_id,ord.tax_calculation_id,ord.tax_minor,c.id AS cycle
    INTO sale FROM public.commerce_settlement_intents i
    JOIN public.payment_provider_states ps ON ps.id=i.id AND ps.target_kind='subscription_cycle'
    JOIN public.subscription_renewal_operations op ON op.id=i.renewal_operation_id
    JOIN public.subscriptions s ON s.id=op.subscription_id AND s.status='active'
    JOIN public.subscription_cycles c ON c.renewal_operation_id=op.id AND c.subscription_id=s.id AND c.status='payment_pending'
    JOIN public.commerce_orders ord ON ord.id=i.order_id AND ord.renewal_operation_id=op.id AND ord.subscription_cycle_id=c.id
    JOIN public.tax_transactions t ON t.order_id=ord.id AND t.status='pending' AND t.tax_calculation_id=ord.tax_calculation_id
    WHERE i.id=p_intent AND i.status IN ('created','failed') AND ord.status='pending_payment'
      AND i.renewal_operation_fingerprint=op.operation_fingerprint AND c.renewal_operation_fingerprint=op.operation_fingerprint
      -- The cycle already exists. Observe the current promise and captured
      -- holds without issuing or consuming a new-cycle admission receipt.
      AND s.next_cycle_at=op.scheduled_at AND NOT EXISTS (
        SELECT FROM public.subscription_delivery_alignment_cases ac
        WHERE ac.subscription_id=s.id AND ac.state IN ('protected','manual_review'))
      AND c.scheduled_at=op.scheduled_at AND op.scheduled_at<=clock_timestamp()
      AND i.channel_key=scope->>'channelKey' AND i.channel_key=scope->>'providerKey'
      AND i.currency_code='USD' AND ord.currency_code='USD' AND i.amount_minor=ord.total_amount_minor
      AND i.amount_minor>0 AND ord.client_id=s.client_id AND ps.subscription_id=s.id AND ps.subscription_cycle_id=c.id
      AND ord.metadata->'cycleSnapshot'=op.cycle_snapshot AND ord.renewal_operation_fingerprint=op.operation_fingerprint
      AND t.refund_posting IS NULL AND t.provider_transaction_ref IS NULL AND t.provider_reversal_ref IS NULL;
  IF NOT FOUND THEN RETURN NULL; END IF;
  snap:=sale.cycle_snapshot;
  pricing:=snap->'pricingSnapshot';
  IF (pricing->>'pricingMode'='net_fixed' AND pricing->>'currency'='USD'
    AND pricing->'totalAmountMinor'=to_jsonb(sale.amount_minor) AND pricing->'taxAmountMinor'=to_jsonb(sale.tax_minor)
    AND snap->>'taxCalculationId'=sale.tax_calculation_id::text AND pricing->'taxCalculationId'=snap->'taxCalculationId'
    AND pricing#>>'{taxPostingSnapshot,evidenceDigest}'=pricing->>'taxEvidenceDigest'
    AND pricing#>'{taxPostingSnapshot,reportable}'='true'::jsonb
    AND pricing#>>'{taxPostingSnapshot,scope,mode}'='test' AND snap->>'settlementChannelKey'=scope->>'channelKey'
    AND snap->>'currency'='USD' AND snap->'totalAmountMinor'=pricing->'totalAmountMinor') IS NOT TRUE THEN RETURN NULL; END IF;

  IF p_lock THEN
    SELECT * INTO terms FROM public.subscription_renewal_terms WHERE subscription_id=sale.subscription_id FOR SHARE NOWAIT;
    SELECT * INTO m FROM public.payment_method_refs WHERE id=public.subscription_active_method_id(sale.subscription_id) FOR SHARE NOWAIT;
  ELSE
    SELECT * INTO terms FROM public.subscription_renewal_terms WHERE subscription_id=sale.subscription_id;
    SELECT * INTO m FROM public.payment_method_refs WHERE id=public.subscription_active_method_id(sale.subscription_id);
  END IF;
  -- The privacy seal can wait past credential expiry. Take it before
  -- sampling eligibility, including on post-write validation.
  tax:=public.tax_calculation_read_probe_v1(sale.tax_calculation_id,pricing->>'taxEvidenceDigest');
  IF (m.client_id=sale.client_id AND m.method_kind='card' AND m.provider_kind=terms.settlement_channel_key
    AND m.active AND m.status='active' AND m.provider_kind=scope->>'providerKey'
    AND m.provider_customer_ref IS NOT NULL AND m.provider_customer_ref=terms.payer_account_ref
    AND terms.payer_account_ref=snap->>'payerAccountRef' AND terms.authorization_ref=snap->>'authorizationRef'
    AND terms.delivery_admission='allowed' AND terms.currency_code='USD'
    AND date_trunc('milliseconds',terms.unattended_charge_authorized_at)=(snap->>'unattendedChargeAuthorizedAt')::timestamptz
    AND terms.unattended_charge_authorized_at<=clock_timestamp()
    AND public.subscription_method_chargeable_unattended(sale.subscription_id,clock_timestamp())) IS NOT TRUE THEN RETURN NULL; END IF;

  -- Use the coverage owner's lock so a newly published revision cannot
  -- race the last check. Never create a destination during a retry.
  IF p_lock THEN
    IF NOT pg_try_advisory_xact_lock_shared(hashtextextended(jsonb_build_array(
      'openlup:tax-coverage:v1',scope->>'installationRef',tax#>>'{result,evidence,scope,accountRef}')::text,0))
      THEN RETURN NULL; END IF;
    PERFORM 1 FROM public.subscriptions WHERE id=sale.subscription_id AND shipping_saved_address_id IS NULL FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RETURN NULL; END IF;
    PERFORM 1 FROM public.commerce_destination_bindings WHERE subscription_id=sale.subscription_id FOR SHARE NOWAIT;
    IF (public.commerce_read_destination('subscription',sale.subscription_id)->>'destinationId'
      =snap#>>'{orderSnapshot,shippingAddressRef}') IS NOT TRUE THEN RETURN NULL; END IF;
  END IF;
  IF ((SELECT revision FROM public.tax_coverage_read_v1(scope->>'installationRef',tax#>>'{result,evidence,scope,accountRef}')
         ORDER BY sequence_no DESC LIMIT 1)
      =tax#>>'{request,input,coverage,revision}'
    AND tax#>'{result,evidence,scope}'=pricing#>'{taxPostingSnapshot,scope}'
    AND tax#>>'{result,evidence,calculationRef}'=pricing->>'taxCalculationRef'
    AND tax#>'{result,money,payableMinor}'=pricing->'totalAmountMinor'
    AND tax#>'{result,money,taxTotal}'=pricing->'taxAmountMinor'
    AND tax#>>'{request,input,market}'='US' AND tax#>>'{request,input,currency}'='USD'
    AND EXISTS (SELECT FROM public.tax_calculations t WHERE t.calculation_id=sale.tax_calculation_id
      AND t.identity->>'installationRef'=scope->>'installationRef')) IS NOT TRUE THEN RETURN NULL; END IF;
  RETURN jsonb_build_object('scope',scope,'taxScope',pricing#>'{taxPostingSnapshot,scope}',
    'method',m.id,'order',sale.order_id,'cycle',sale.cycle,'intent',p_intent,'operation',sale.id,
    'original',pricing->'taxEvidenceDigest','revision',encode(sha256(convert_to(jsonb_build_array(
      snap,m.provider_method_ref,m.provider_customer_ref,m.provider_mandate_ref,m.consent_snapshot,
      extract(epoch FROM m.updated_at),extract(epoch FROM m.last_event_at),extract(epoch FROM m.activated_event_at),
      extract(epoch FROM terms.unattended_charge_authorized_at),sale.operation_fingerprint,
      (SELECT e.id FROM public.subscription_events e WHERE e.subscription_id=sale.subscription_id
        AND e.event_type='subscription.destination_subdivision_updated'
        AND e.payload->>'futureDestinationId'=snap#>>'{orderSnapshot,shippingAddressRef}'
        ORDER BY e.occurred_at DESC,e.id DESC LIMIT 1))::text,'UTF8')),'hex'));
END;
$$;
REVOKE ALL ON FUNCTION public.renewal_sale_binding(uuid,boolean) FROM PUBLIC;

-- The decision checks normalized refusal evidence independently. This binds
-- the provider requests, exact rung, original promise and refreshed proof.
CREATE FUNCTION public.renewal_sale_retry_state(p_obligation uuid, p_lock boolean, p_marker uuid DEFAULT NULL) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  o public.subscription_retry_obligations;
  rec jsonb;
  token jsonb;
  history text;
  attempts uuid[];
  names text[];
  due timestamptz;
  stage integer;
  checked_at timestamptz;
  claim jsonb;
  winner jsonb;
BEGIN
  SELECT * INTO o FROM public.subscription_retry_obligations WHERE id=p_obligation;
  stage:=o.attempt_sequence-CASE WHEN o.state='prepared' THEN 1 ELSE 0 END;
  SELECT t.renewal_retry INTO rec FROM public.tax_transactions t
    JOIN public.subscription_renewal_operations op ON op.id=o.renewal_operation_id AND op.state='refused'
    WHERE t.order_id=o.order_id AND t.status='pending' AND op.cycle_snapshot=o.cycle_snapshot
      AND op.subscription_id=o.subscription_id AND op.operation_fingerprint=o.operation_fingerprint
      AND op.scheduled_at=o.scheduled_at AND op.identity_key=o.identity_key AND o.retry_attempt=stage+1 AND stage BETWEEN 0 AND 2
      AND o.case_id IS NULL AND o.state IN ('waiting','prepared') AND o.method_recovery_authority_id IS NULL
      AND NOT EXISTS (SELECT FROM public.subscription_retry_recovery_authorizations a WHERE a.obligation_id=o.id);
  IF rec ? 'paymentUnconfirmed' THEN
    RETURN '{"route":"reconcile","reconcileReason":"payment_outcome_unconfirmed"}'::jsonb;
  END IF;
  IF rec IS NULL OR rec ? 'withdrawn' OR rec ? 'held' THEN RETURN NULL; END IF;
  IF rec->'binding' IS DISTINCT FROM public.renewal_sale_binding(o.settlement_intent_id,p_lock)
    OR rec#>>'{binding,cycle}' IS DISTINCT FROM o.cycle_id::text
    OR rec#>>'{binding,operation}' IS DISTINCT FROM o.renewal_operation_id::text
    OR rec#>>'{binding,order}' IS DISTINCT FROM o.order_id::text THEN RETURN NULL; END IF;

  -- Lock the parent of the settlement review journal as well.
  -- Either foreign key can be absent. Fence both parents before the
  -- final read and include even orphan observations by every saved name.
  IF p_lock THEN
    PERFORM 1 FROM public.subscriptions WHERE id=o.subscription_id FOR UPDATE NOWAIT;
    PERFORM 1 FROM public.commerce_settlement_intents WHERE id=o.settlement_intent_id FOR UPDATE NOWAIT;
    PERFORM 1 FROM public.payment_provider_attempts WHERE settlement_intent_id=o.settlement_intent_id
      ORDER BY id FOR UPDATE NOWAIT;
  END IF;
  SELECT array_agg(DISTINCT a.id),array_agg(DISTINCT name) FILTER (WHERE name<>'')
    INTO attempts,names FROM public.payment_provider_attempts a
    CROSS JOIN LATERAL unnest(ARRAY[a.provider_attempt_id,a.provider_session_id,a.response_payload->>'providerAttemptId']) name
    WHERE a.settlement_intent_id=o.settlement_intent_id;
  -- The settlement worker also records follow-ups on waiting obligations.
  -- Its "refused" summary may contain unfinished or unnamed payments. Accept
  -- only the complete set of known references at that observation's rung.
  -- A closed answer is not proof of zero. The worker must still verify each
  -- remote payment before binding and again before dispatch.
  IF EXISTS (
    SELECT FROM public.payment_provider_reconciliation_runs r
    LEFT JOIN public.subscription_retry_receipts observed ON observed.obligation_id=o.id
      AND observed.kind='failure' AND observed.input->>'paymentAttemptId'=r.payment_attempt_id::text
    WHERE (r.payment_intent_id=o.settlement_intent_id OR r.payment_attempt_id=ANY(attempts)
        OR (r.provider=rec#>>'{binding,scope,providerKey}' AND r.provider_payment_id=ANY(names))) AND (
      r.payment_intent_id=o.settlement_intent_id AND r.payment_attempt_id=ANY(attempts) AND
      observed.attempt_sequence BETWEEN 0 AND stage AND r.provider=observed.input->>'provider'
      AND r.correction_status='observed' AND (
        -- The operator recorder can report failed while storing pending.
        -- Only the renewal binding's exact soft refusal can corroborate
        -- a failed read. An operator audit or generic label cannot.
        (r.provider_status='failed' AND r.idempotency_key ~ ('^provider-read:'||r.payment_attempt_id||':[0-9a-f]{64}$')
          AND EXISTS (SELECT FROM public.payment_provider_attempts a
            WHERE a.id=r.payment_attempt_id AND a.settlement_intent_id=o.settlement_intent_id
              AND r.provider_payment_id=coalesce(a.provider_attempt_id,a.response_payload->>'providerAttemptId')
              AND r.payload=jsonb_build_object(
                'final',true,'observedMoney',jsonb_build_object('amountMinor',a.amount_minor,'currency',a.currency),
                'providerOccurredAt',r.payload->'providerOccurredAt','refusal',r.payload->'refusal')
              AND jsonb_typeof(r.payload->'providerOccurredAt') IN ('string','null')
              AND r.payload#>>'{refusal,code}'=observed.input->>'failureClass'
              AND (NOT (r.payload->'refusal' ? 'adviceCode') OR r.payload#>>'{refusal,adviceCode}'='try_again_later')
              AND jsonb_typeof(r.payload#>'{refusal,hints}')='array'
              AND r.payload#>'{refusal,hints}' <@ CASE WHEN observed.input->>'failureClass'='soft_retry_delayed'
                THEN '["transient","limitExceeded"]'::jsonb ELSE '["transient"]'::jsonb END
              AND (r.payload->'refusal')-ARRAY['code','hints','adviceCode']='{}'::jsonb))
        OR (r.provider_status='refused' AND r.local_status='failed'
          AND r.provider_payment_id IS NULL
          AND r.payload=jsonb_build_object('source','renewal_payment_settle','complete',true,'payments',r.payload->'payments')
          AND CASE WHEN jsonb_typeof(r.payload->'payments')='array' THEN
            jsonb_array_length(r.payload->'payments')=observed.attempt_sequence+1 AND
            (SELECT count(DISTINCT a.id) FROM jsonb_array_elements(r.payload->'payments') answer
              JOIN public.payment_provider_attempts a ON a.settlement_intent_id=o.settlement_intent_id
                AND answer->>'reference'=coalesce(a.provider_attempt_id,a.response_payload->>'providerAttemptId')
              JOIN public.subscription_retry_receipts prior ON prior.obligation_id=o.id AND prior.kind='failure'
                AND prior.input->>'paymentAttemptId'=a.id::text AND prior.attempt_sequence<=observed.attempt_sequence
              WHERE answer=jsonb_build_object('reference',answer->>'reference','state','refused',
                  'failureClass',prior.input->>'failureClass')
                OR (answer=jsonb_build_object('reference',answer->>'reference','state','closed')
                  AND rec->'versions'->prior.attempt_sequence->>'closeDigest' ~ '^[0-9a-f]{64}$'))=observed.attempt_sequence+1
          ELSE false END)
      )) IS NOT TRUE)
    -- Same outstanding second-payment reviews as subscription_renewal_payments_due.
    OR EXISTS (SELECT FROM public.subscription_events review WHERE review.subscription_id=o.subscription_id
      AND review.event_type='subscription.renewal_payment_review' AND review.payload->>'renewalOperationId'=o.renewal_operation_id::text
      AND NOT EXISTS (SELECT FROM public.subscription_events returned WHERE returned.subscription_id=o.subscription_id
        AND returned.idempotency_key='renewal-payment-returned:'||o.renewal_operation_id||':'||(review.payload->>'providerPaymentRef')))
    OR EXISTS (SELECT FROM public.payment_provider_attempt_evidence e
      WHERE e.signature_verified AND (e.settlement_intent_id=o.settlement_intent_id OR e.payment_attempt_id=ANY(attempts)
          OR (e.provider=rec#>>'{binding,scope,providerKey}' AND e.provider_payment_id=ANY(names)))
        AND NOT EXISTS (SELECT FROM public.payment_provider_attempts a
          WHERE e.event_type='payment.failed' AND e.settlement_intent_id=o.settlement_intent_id
            AND a.id=e.payment_attempt_id AND a.settlement_intent_id=o.settlement_intent_id
            AND a.provider=e.provider AND e.provider_payment_id=coalesce(a.provider_attempt_id,a.response_payload->>'providerAttemptId')
            AND e.processing_status='processed'))
    THEN RETURN '{"route":"reconcile","reconcileReason":"payment_outcome_unconfirmed"}'::jsonb; END IF;

  SELECT (r.result->>'next_retry_at')::timestamptz INTO due FROM public.subscription_retry_receipts r
    WHERE r.obligation_id=o.id AND r.kind='failure' AND r.attempt_sequence=stage;
  IF due IS NULL OR NOT isfinite(due) OR (o.state='waiting' AND o.next_retry_at IS DISTINCT FROM due)
    OR (SELECT count(*) FROM public.payment_provider_attempts WHERE settlement_intent_id=o.settlement_intent_id AND id IS DISTINCT FROM p_marker)<>stage+1
    THEN RETURN NULL; END IF;

  SELECT encode(sha256(convert_to(jsonb_agg(jsonb_build_array(a.id,r.id,a.request_payload,a.response_payload,
      a.provider_attempt_id,r.input,r.result->'next_retry_at') ORDER BY r.attempt_sequence)::text,'UTF8')),'hex')
    INTO history FROM public.subscription_retry_receipts r
    JOIN public.payment_provider_attempts a ON a.id::text=r.input->>'paymentAttemptId'
    JOIN public.payment_method_refs m ON m.id::text=rec#>>'{binding,method}'
    WHERE r.obligation_id=o.id AND r.kind='failure' AND r.attempt_sequence BETWEEN 0 AND stage
      AND r.input->>'failureClass' IN ('soft_retryable','soft_retry_delayed')
      AND a.settlement_intent_id=o.settlement_intent_id AND a.provider=m.provider_kind AND a.status='failed'
      AND a.currency='USD' AND to_jsonb(a.amount_minor)=o.cycle_snapshot->'totalAmountMinor'
      AND a.request_payload->>'providerFlow'='off_session_payment'
      AND a.request_payload->>'clientId'=m.client_id::text AND a.request_payload#>>'{storedMethod,reference}'=m.provider_method_ref
      AND a.request_payload->'paymentScope'=rec#>'{binding,scope}'
      AND a.request_payload#>>'{providerAccount,accountRef}'=rec#>>'{binding,scope,accountRef}'
      AND a.request_payload#>>'{providerAccount,mode}'='test' AND a.request_payload->>'mode'='test'
      AND a.request_payload->>'paymentMethodRef'=m.provider_method_ref
      AND a.request_payload->>'customerRef'=m.provider_customer_ref
      AND a.request_payload->>'providerRequestFingerprint'=o.operation_fingerprint
      AND a.request_payload->>'orderRef'=o.order_id::text AND a.request_payload->>'purpose'='renewal-unattended'
      AND (a.provider_attempt_id IS NOT NULL OR a.response_payload->'providerDeclined'='true'::jsonb)
      AND (a.provider_attempt_id IS NULL OR a.response_payload->>'providerAttemptId' IS NULL
        OR a.provider_attempt_id=a.response_payload->>'providerAttemptId')
      AND nullif(btrim(coalesce(a.provider_attempt_id,a.response_payload->>'providerAttemptId')),'') IS NOT NULL
    HAVING count(DISTINCT a.id)=stage+1
      AND count(DISTINCT coalesce(a.provider_attempt_id,a.response_payload->>'providerAttemptId'))=stage+1;
  checked_at:=clock_timestamp();
  IF history IS NULL OR checked_at<due OR checked_at>due+make_interval(hours=>(rec#>>'{policy,maxAgeHours}')::integer)
    OR o.renewal_quarantined_until>checked_at
    OR EXISTS (SELECT FROM public.subscription_events held WHERE held.subscription_id=o.subscription_id
      AND held.idempotency_key LIKE 'renewal-payment-held:'||o.renewal_operation_id||':%') THEN RETURN NULL; END IF;

  token:=jsonb_build_object('attempt',stage,'history',history,'policy',rec#>'{policy,digest}');
  claim:=rec->'claim';
  winner:=rec->'versions'->stage;
  IF winner IS NULL THEN
    IF o.state<>'waiting' OR jsonb_array_length(rec->'versions')<>stage THEN RETURN NULL; END IF;
    RETURN token || jsonb_build_object('step','verify');
  END IF;
  IF (claim->'token')-'step' IS DISTINCT FROM token OR winner->'generation' IS DISTINCT FROM claim->'generation'
    OR jsonb_array_length(rec->'versions')<>stage+1
    OR checked_at<(claim->>'taxDate')::timestamptz
    OR checked_at+((rec#>>'{policy,captureMs}')::integer*interval '1 millisecond')>=(winner->>'captureBefore')::timestamptz
    OR checked_at+(((rec#>>'{policy,captureMs}')::bigint+greatest(1000,(rec#>>'{policy,postingMs}')::bigint))*interval '1 millisecond')>=(winner->>'postBefore')::timestamptz
    THEN RETURN NULL; END IF;
  RETURN token || jsonb_build_object('step','bound','generation',claim->'generation');
END;
$$;
REVOKE ALL ON FUNCTION public.renewal_sale_retry_state(uuid,boolean,uuid) FROM PUBLIC;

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
    WHERE s.subscription_cycle_id=o.cycle_id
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
        AND a.status='failed' AND s.status='failed'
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
    sale_retry:=public.renewal_sale_retry_state(o.id,p_method IS NOT NULL);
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

CREATE OR REPLACE FUNCTION public.subscription_retry_job_candidates(p_now timestamptz,p_limit integer,p_population text)
RETURNS TABLE (id uuid, renewal_operation_id uuid, state text, attempt_sequence integer, cycle_snapshot jsonb,
  failure_key text, failure_input jsonb, failure_propagation_pending boolean, prepare_key text, preparation jsonb)
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  WITH eligible AS (
    SELECT o.id,o.renewal_operation_id,o.state,o.attempt_sequence,o.next_retry_at,op.cycle_snapshot,
      CASE WHEN o.state='prepared' THEN 0 WHEN o.next_retry_at<=p_now THEN 1 ELSE 2 END AS lane,
      poll.available_at AS last_readback_deadline,
      latest.receipt_key AS failure_key,latest.input AS failure_input,
      (op.cycle_snapshot#>>'{pricingSnapshot,pricingMode}' IS DISTINCT FROM 'net_fixed' AND latest.receipt_key IS NOT NULL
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
      AND CASE WHEN op.cycle_snapshot#>>'{pricingSnapshot,pricingMode}'='net_fixed' THEN
        EXISTS (SELECT FROM public.tax_transactions tx WHERE tx.order_id=o.order_id
          AND p_population='sale-retry:'||(tx.renewal_retry#>>'{policy,digest}')
          AND ((o.state='prepared' AND (poll.available_at IS NULL OR poll.available_at<=p_now))
            OR (o.state='waiting' AND o.next_retry_at<=p_now
              AND public.subscription_retry_decision(o.id,p_now)#>>'{saleRetry,step}'='bound')))
        ELSE ((o.state='prepared' AND (poll.available_at IS NULL OR poll.available_at<=p_now))
        OR (o.state='waiting' AND ((o.next_retry_at<=p_now AND public.subscription_retry_decision(o.id,p_now)->>'route' IN ('retry','authorized'))
          OR (latest.receipt_key IS NOT NULL AND (c.id IS NULL OR c.retry_attempt<(latest.result->>'retry_attempt')::integer))))) END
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

CREATE OR REPLACE FUNCTION public.subscription_retry_prepare(p_operation_id uuid,p_key text,p_input jsonb,p_now timestamptz DEFAULT now())
RETURNS jsonb LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE o public.subscription_retry_obligations; op public.subscription_renewal_operations; r public.subscription_retry_receipts;
 a public.subscription_retry_recovery_authorizations; real_authority public.payment_method_recovery_authorities; real_method boolean; reservation public.fulfillment_inventory_reservations;
 line record; available bigint; committed bigint; result jsonb; method public.payment_method_refs; recovery_token public.commerce_checkout_recovery_tokens;
BEGIN
 PERFORM 1 FROM public.subscriptions WHERE id=(SELECT subscription_id FROM public.subscription_renewal_operations WHERE id=p_operation_id) FOR UPDATE;
 SELECT * INTO op FROM public.subscription_renewal_operations WHERE id=p_operation_id FOR UPDATE;
 SELECT * INTO o FROM public.subscription_retry_obligations WHERE renewal_operation_id=op.id FOR UPDATE;
 SELECT * INTO r FROM public.subscription_retry_receipts WHERE receipt_key=p_key;
 IF r.id IS NOT NULL THEN
  IF r.obligation_id<>o.id OR r.kind<>'prepare' OR r.input<>p_input THEN RAISE EXCEPTION 'subscription_retry_replay_conflict' USING ERRCODE='23505'; END IF;
  RETURN r.result||jsonb_build_object('execute',false,'replayed',true);
 END IF;
 IF o.id IS NULL OR o.state<>'waiting' OR o.next_retry_at IS NULL OR o.next_retry_at>p_now OR o.renewal_quarantined_until>p_now OR
  NOT EXISTS(SELECT 1 FROM public.subscriptions WHERE id=o.subscription_id AND status='active') OR
  NOT EXISTS(SELECT 1 FROM public.subscription_cycles WHERE id=o.cycle_id AND status='payment_pending') OR
  NOT EXISTS(SELECT 1 FROM public.commerce_settlement_intents WHERE id=o.settlement_intent_id AND status='failed') OR
  btrim(COALESCE(p_input->>'idempotencyKey',''))='' OR btrim(COALESCE(p_input->>'providerIdempotencyKey',''))='' OR
  COALESCE(p_input->>'providerRequestFingerprint','') !~ '^[0-9a-f]{64}$' OR
  p_input->>'paymentIntentId' IS DISTINCT FROM o.settlement_intent_id::text OR
  p_input->>'orderRef' IS DISTINCT FROM o.order_id::text OR
  (p_input->>'amountMinor')::bigint IS DISTINCT FROM (o.cycle_snapshot->>'totalAmountMinor')::bigint OR
  p_input->>'currency' IS DISTINCT FROM o.cycle_snapshot->>'currency' OR
  EXISTS(SELECT 1 FROM public.subscription_retry_receipts WHERE kind='prepare' AND (input->>'idempotencyKey'=p_input->>'idempotencyKey' OR input->>'providerIdempotencyKey'=p_input->>'providerIdempotencyKey')) OR btrim(COALESCE(p_input->>'paymentMethodRef',''))='' THEN
  RAISE EXCEPTION 'subscription_retry_not_due_or_ambiguous' USING ERRCODE='22023'; END IF;
 real_method:=public.subscription_method_uses_recorded_refs(o.subscription_id);
 IF real_method THEN
  SELECT recorded.* INTO real_authority FROM jsonb_populate_record(NULL::public.payment_method_recovery_authorities,public.payment_method_recovery_authority_read(o.method_recovery_authority_id)) recorded
   WHERE recorded.retry_attempt=o.retry_attempt;
  IF (o.retry_attempt>=4 OR o.failure_class='hard_do_not_retry') AND (real_authority.id IS NULL OR real_authority.retry_attempt<>o.retry_attempt OR real_authority.dispatch_key IS NOT NULL) THEN
   RAISE EXCEPTION 'subscription_retry_recovery_not_authorized' USING ERRCODE='22023'; END IF;
  SELECT * INTO recovery_token FROM public.commerce_checkout_recovery_tokens WHERE id=real_authority.token_id FOR UPDATE;
  SELECT * INTO method FROM jsonb_populate_record(NULL::public.payment_method_refs,
   public.payment_method_ref_for_subscription_read(o.subscription_id,p_input->>'paymentMethodRef',p_now));
  IF method.id IS NULL THEN
   RAISE EXCEPTION 'subscription_missing_payment_method_ref' USING ERRCODE='22023'; END IF;
  IF NOT public.subscription_method_chargeable_unattended(o.subscription_id,p_now) OR
   (real_authority.id IS NOT NULL AND (real_authority.retry_attempt<>o.retry_attempt OR real_authority.dispatch_key IS NOT NULL OR real_authority.method_ref IS DISTINCT FROM p_input->>'paymentMethodRef' OR real_authority.method_id IS DISTINCT FROM method.id OR recovery_token.id IS NULL OR recovery_token.revoked_at IS NOT NULL OR recovery_token.expires_at<=p_now OR real_authority.revoked_at IS NOT NULL)) THEN
   RAISE EXCEPTION 'subscription_retry_method_mismatch'; END IF;
 ELSE
 SELECT * INTO a FROM public.subscription_retry_recovery_authorizations WHERE obligation_id=o.id AND retry_attempt=o.retry_attempt FOR UPDATE;
 IF (o.retry_attempt>=4 OR o.failure_class='hard_do_not_retry') AND (a.id IS NULL OR a.consumed_at IS NOT NULL) THEN
  RAISE EXCEPTION 'subscription_retry_recovery_not_authorized' USING ERRCODE='22023'; END IF;
 IF a.id IS NOT NULL AND (a.method_ref IS DISTINCT FROM p_input->>'paymentMethodRef' OR
  NOT EXISTS(SELECT 1 FROM public.subscription_method_states WHERE subscription_id=o.subscription_id AND health_state='healthy')) THEN RAISE EXCEPTION 'subscription_retry_method_mismatch'; END IF;
 END IF;
 IF (public.subscription_retry_decision(o.id,p_now,p_input->>'paymentMethodRef')->>'route' IN ('retry','authorized')) IS NOT TRUE THEN
  RAISE EXCEPTION 'subscription_retry_recovery_not_authorized' USING ERRCODE='22023'; END IF;
 IF NOT real_method AND p_input ? 'methodEvidenceRef' AND NOT EXISTS (
  SELECT FROM public.subscription_method_states WHERE subscription_id=o.subscription_id AND evidence_ref=p_input->>'methodEvidenceRef') THEN
  RAISE EXCEPTION 'subscription_retry_recovery_not_authorized' USING ERRCODE='22023'; END IF;
 SELECT * INTO reservation FROM public.fulfillment_inventory_reservations WHERE renewal_operation_id=op.id FOR UPDATE;
 IF reservation.id IS NULL OR reservation.operation_fingerprint<>o.operation_fingerprint THEN RAISE EXCEPTION 'subscription_retry_stock_binding_missing'; END IF;
 PERFORM stock.sku FROM public.fulfillment_stock_current stock JOIN public.fulfillment_inventory_reservation_lines l ON l.sku=stock.sku
  WHERE l.reservation_id=reservation.id AND stock.source_key=reservation.source_key ORDER BY stock.sku FOR UPDATE OF stock;
 IF o.cycle_snapshot#>>'{pricingSnapshot,pricingMode}'='net_fixed' THEN
  p_now:=clock_timestamp();
 END IF;
 FOR line IN SELECT * FROM public.fulfillment_inventory_reservation_lines WHERE reservation_id=reservation.id ORDER BY sku LOOP
  SELECT LEAST(for_sale_quantity,sale_ceiling) INTO available FROM public.fulfillment_stock_current WHERE source_key=reservation.source_key AND sku=line.sku
   AND inventory_class='sellable' AND stale_after>p_now;
  SELECT COALESCE(sum(l.quantity),0) INTO committed FROM public.fulfillment_inventory_reservation_lines l
   JOIN public.fulfillment_inventory_reservations rr ON rr.id=l.reservation_id WHERE rr.source_key=reservation.source_key AND l.sku=line.sku
   AND rr.id<>reservation.id AND (rr.status='committed' OR (rr.status='held' AND rr.expires_at>p_now));
  IF available IS NULL OR available-committed<line.quantity THEN RAISE EXCEPTION 'subscription_retry_inventory_unavailable' USING ERRCODE='23514'; END IF;
 END LOOP;
 IF o.cycle_snapshot#>>'{pricingSnapshot,pricingMode}'='net_fixed' THEN
  -- Stock locks can outlive a tax window. Bind the winning receipt to this
  -- generation after the last wait and before changing stock or the obligation.
  IF p_key IS DISTINCT FROM 'sale-retry:'||(public.subscription_retry_decision(o.id,clock_timestamp(),p_input->>'paymentMethodRef')#>>'{saleRetry,generation}')
   OR p_input->>'idempotencyKey' IS DISTINCT FROM p_key
   OR p_input->>'providerIdempotencyKey' IS DISTINCT FROM p_key
   OR p_input->>'providerRequestFingerprint' IS DISTINCT FROM o.operation_fingerprint THEN
   RAISE EXCEPTION 'subscription_retry_recovery_not_authorized' USING ERRCODE='22023';
  END IF;
 END IF;
 UPDATE public.fulfillment_inventory_reservations SET status='committed',expires_at=NULL,terminal_reason=NULL,updated_at=p_now WHERE id=reservation.id;
 UPDATE public.subscription_retry_obligations SET state='prepared',attempt_sequence=attempt_sequence+1,next_retry_at=NULL,updated_at=p_now WHERE id=o.id RETURNING * INTO o;
 UPDATE public.subscription_retry_recovery_authorizations SET consumed_at=p_now WHERE id=a.id;
 IF real_authority.id IS NOT NULL THEN PERFORM public.payment_method_recovery_authority_freeze(real_authority.id,p_operation_id,p_key,p_input->>'paymentMethodRef',p_now); END IF;
 result:=jsonb_build_object('execute',true,'replayed',false,'obligationId',o.id,'attemptSequence',o.attempt_sequence,
  'cycleId',o.cycle_id,'orderId',o.order_id,'settlementIntentId',o.settlement_intent_id,'identityKey',o.identity_key,
  'operationFingerprint',o.operation_fingerprint,'snapshot',o.cycle_snapshot,'request',p_input);
 INSERT INTO public.subscription_retry_receipts(obligation_id,receipt_key,kind,attempt_sequence,input,result)
 VALUES(o.id,p_key,'prepare',o.attempt_sequence,p_input,result);
 IF o.cycle_snapshot#>>'{pricingSnapshot,pricingMode}'='net_fixed' AND
   public.subscription_retry_decision(o.id,clock_timestamp(),p_input->>'paymentMethodRef')->>'reconcileReason' IS DISTINCT FROM 'prepared' THEN
  RAISE EXCEPTION 'subscription_retry_recovery_not_authorized' USING ERRCODE='22023';
 END IF;
 RETURN result;
END;
$$;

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
  sale_retry boolean := false;
  locked_obligation uuid;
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
  IF payment_scope IS NOT NULL THEN
    -- This only passes the scoped single-key filter. The ordinary receipt,
    -- aggregate and locked decision below still own replay and dispatch.
    sale_retry:=EXISTS (SELECT FROM public.subscription_retry_obligations o
      JOIN public.subscription_retry_receipts r ON r.obligation_id=o.id AND r.kind='prepare'
        AND r.attempt_sequence=o.attempt_sequence AND r.receipt_key=p_idempotency_key
      JOIN public.tax_transactions t ON t.order_id=o.order_id AND t.renewal_retry#>'{binding,scope}'=payment_scope
      JOIN public.payment_method_refs m ON m.id::text=t.renewal_retry#>>'{binding,method}'
      WHERE o.settlement_intent_id=p_settlement_intent_id AND o.state='prepared'
        AND o.cycle_snapshot#>>'{pricingSnapshot,pricingMode}'='net_fixed'
        AND p_provider_flow='off_session_payment'
        AND (NOT p_request_payload ? 'providerAccount' OR p_request_payload->'providerAccount'=
          jsonb_build_object('accountRef',payment_scope->'accountRef','mode','test'))
        AND p_payment_method_ref=m.provider_method_ref AND m.provider_customer_ref=p_request_payload->>'customerRef'
        AND p_request_payload->>'orderRef'=o.order_id::text AND p_request_payload->>'clientId'=m.client_id::text
        AND p_request_payload#>>'{storedMethod,reference}'=p_payment_method_ref AND NOT v_inline_retry
        AND p_provider_request_fingerprint=o.operation_fingerprint AND p_provider_idempotency_key=p_idempotency_key
        AND p_idempotency_key='sale-retry:'||(t.renewal_retry#>>'{claim,generation}'));
  END IF;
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
    OR (NOT sale_retry AND EXISTS (SELECT FROM public.payment_provider_attempts a WHERE a.settlement_intent_id=p_settlement_intent_id
      AND a.idempotency_key IS DISTINCT FROM p_idempotency_key)
      AND NOT EXISTS (SELECT FROM public.payment_provider_attempts a JOIN public.tax_transactions t ON t.order_id=(
        SELECT i.order_id FROM public.commerce_settlement_intents i WHERE i.id=p_settlement_intent_id)
        WHERE a.settlement_intent_id=p_settlement_intent_id AND a.idempotency_key=p_idempotency_key AND t.renewal_retry IS NOT NULL
          AND EXISTS (SELECT FROM public.payment_provider_receipts r WHERE r.scope=v_scope AND r.idempotency_key=p_idempotency_key)))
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
  -- Both lanes hold the subscription lock. Exact receipts and verified
  -- success have already replayed. A matching active attempt replays below.
  IF v_intent.target_kind='subscription_cycle' AND EXISTS (
    SELECT FROM public.payment_provider_states s JOIN public.payment_provider_attempts a ON a.settlement_intent_id=s.id
    WHERE s.subscription_cycle_id=v_intent.subscription_cycle_id
      AND a.status NOT IN ('blocked_preflight','failed','cancelled','expired')
      AND (a.id IS DISTINCT FROM v_intent.active_attempt_id
        OR (p_provider_flow IN ('off_session_payment','recurring_charge')
          AND (a.request_payload->>'providerFlow' IN ('off_session_payment','recurring_charge')) IS NOT TRUE))
  ) THEN
    RAISE EXCEPTION 'payment_control_renewal_attempt_unresolved' USING ERRCODE='55000';
  END IF;

  IF v_intent.active_attempt_id IS NOT NULL THEN
   SELECT * INTO v_active_attempt FROM public.payment_provider_attempts WHERE id=v_intent.active_attempt_id FOR UPDATE;
   IF FOUND AND v_active_attempt.status NOT IN ('blocked_preflight','failed','cancelled','expired') THEN
    RETURN jsonb_set(public.payment_provider_attempt_read(v_intent.id,v_active_attempt.id),'{paymentAttempt,replayed}','true'::jsonb,false);
   END IF;
  END IF;

  -- Aggregate and predecessor locks are held. Re-read the exact frozen
  -- request and refusal history here, after replay but before dispatch.
  IF v_intent.target_kind='subscription_cycle' AND (
    v_intent.status='failed' OR v_intent.settlement_status='failed'
    OR EXISTS (SELECT FROM public.subscription_retry_obligations WHERE settlement_intent_id=v_intent.id)
  ) THEN
    -- A payer-present request cannot consume the automatic prepare receipt.
    IF p_provider_flow NOT IN ('off_session_payment','recurring_charge') THEN
      RAISE EXCEPTION 'subscription_retry_recovery_not_authorized' USING ERRCODE='22023';
    END IF;
    -- Method rotation can commit independently of the aggregate. Lock the
    -- addressed credential without waiting behind a concurrent lifecycle event.
    IF public.subscription_method_has_recorded_ref(v_intent.subscription_id) THEN
      PERFORM 1 FROM public.payment_method_refs m
        WHERE m.id=public.subscription_active_method_id(v_intent.subscription_id)
          AND m.provider_kind=p_provider AND m.provider_method_ref=p_payment_method_ref
          AND (NOT (v_request_payload ? 'customerRef')
            OR m.provider_customer_ref IS NOT DISTINCT FROM v_request_payload->>'customerRef')
          AND public.subscription_method_chargeable_unattended(v_intent.subscription_id,clock_timestamp())
        FOR SHARE NOWAIT;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'subscription_retry_recovery_not_authorized' USING ERRCODE='22023';
      END IF;
    END IF;
    SELECT o.id INTO locked_obligation FROM public.subscription_retry_obligations o
      JOIN public.subscription_retry_receipts r ON r.obligation_id=o.id AND r.kind='prepare'
        AND r.attempt_sequence=o.attempt_sequence
      JOIN public.subscription_cycles c ON c.id=o.cycle_id AND c.status='payment_pending'
      JOIN public.subscription_renewal_operations op ON op.id=o.renewal_operation_id AND op.state='refused'
      WHERE o.settlement_intent_id=v_intent.id AND o.state='prepared'
        AND o.subscription_id=v_intent.subscription_id AND o.cycle_id=v_intent.subscription_cycle_id
        AND o.order_id=v_intent.order_id AND o.renewal_operation_id=v_order.renewal_operation_id
        AND v_intent.status='failed' AND v_intent.settlement_status='failed'
        AND v_active_attempt.status='failed' AND v_active_attempt.provider=p_provider
        AND r.input->>'idempotencyKey'=p_idempotency_key
        AND r.input->>'providerIdempotencyKey'=p_provider_idempotency_key
        AND r.input->>'paymentMethodRef'=p_payment_method_ref
        AND r.input->>'providerRequestFingerprint'=p_provider_request_fingerprint
        AND CASE WHEN o.cycle_snapshot#>>'{pricingSnapshot,pricingMode}'='net_fixed' THEN sale_retry
          ELSE public.subscription_retry_decision(o.id,clock_timestamp(),p_payment_method_ref)->>'reconcileReason'='prepared' END
      FOR UPDATE OF o,c;
    -- The lock may have waited while another worker escalated the same
    -- sequence without updating the obligation tuple. Decide only now.
    IF NOT FOUND OR (sale_retry AND public.subscription_retry_decision(locked_obligation,clock_timestamp(),p_payment_method_ref)
      ->>'reconcileReason' IS DISTINCT FROM 'prepared') THEN
      RAISE EXCEPTION 'subscription_retry_recovery_not_authorized' USING ERRCODE='22023';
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

  -- A write can itself block. Validate the same pinned sale after the
  -- final write, ignoring only the attempt this transaction just inserted.
  IF sale_retry AND public.renewal_sale_retry_state(locked_obligation,true,v_attempt.id)->>'step' IS DISTINCT FROM 'bound' THEN
    RAISE EXCEPTION 'subscription_retry_recovery_not_authorized' USING ERRCODE='22023';
  END IF;
  RETURN v_response;
END;
$$;

-- Trusted server boundary. The adapter verifies the close, the full pair of
-- quotes and the independent validity attestation. This transaction owns
-- identity, sequence and time. No external call runs with these locks.
CREATE FUNCTION public.renewal_sale_retry(p_intent uuid,p_action text,p_input jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  sale public.tax_transactions;
  o public.subscription_retry_obligations;
  rec jsonb;
  binding jsonb;
  policy jsonb;
  token jsonb;
  claim jsonb;
  prior jsonb;
  proof jsonb;
  evidence jsonb;
  original jsonb;
  marked timestamptz;
  probe_at timestamptz;
  predecessor text;
BEGIN
  IF p_action='read' THEN
    SELECT t.renewal_retry INTO rec FROM public.tax_transactions t
      JOIN public.commerce_settlement_intents i ON i.order_id=t.order_id
      WHERE i.id=p_intent AND t.renewal_retry#>>'{binding,intent}'=p_intent::text;
    RETURN rec;
  END IF;
  PERFORM public.payment_provider_lock_aggregate(p_intent);
  SELECT * INTO o FROM public.subscription_retry_obligations WHERE settlement_intent_id=p_intent FOR UPDATE;
  SELECT t.* INTO sale FROM public.tax_transactions t
    JOIN public.commerce_settlement_intents i ON t.order_id=i.order_id WHERE i.id=p_intent FOR UPDATE OF t;
  IF NOT FOUND THEN RETURN NULL; END IF;
  rec:=sale.renewal_retry;
  IF p_action='enroll' THEN
    IF rec IS NOT NULL OR o.id IS NOT NULL OR EXISTS (
      SELECT FROM public.payment_provider_attempts WHERE settlement_intent_id=p_intent)
      OR NOT EXISTS (SELECT FROM public.subscription_renewal_operations op
        JOIN public.commerce_settlement_intents i ON i.renewal_operation_id=op.id
        WHERE i.id=p_intent AND op.state='attempt_prepared') THEN RETURN NULL; END IF;
    binding:=public.renewal_sale_binding(p_intent,true);
    policy:=p_input->'policy';
    IF (binding IS NOT NULL AND binding->'scope'=p_input->'paymentScope'
      AND binding->'taxScope'=p_input->'taxScope'
      AND policy-ARRAY['digest','maxAgeHours','captureMs','postingMs','leaseSeconds','probeLimit']='{}'::jsonb
      AND jsonb_typeof(policy->'leaseSeconds')='number' AND policy->>'leaseSeconds' ~ '^[1-9][0-9]{1,3}$'
      AND (policy->>'leaseSeconds')::integer BETWEEN 60 AND 3600
      AND jsonb_typeof(policy->'probeLimit')='number' AND policy->>'probeLimit' ~ '^[1-3]$'
      AND (policy->>'maxAgeHours')::integer BETWEEN 1 AND 8760
      AND jsonb_typeof(policy->'digest')='string' AND policy->>'digest' ~ '^[0-9a-f]{64}$'
      AND jsonb_typeof(policy->'maxAgeHours')='number' AND policy->>'maxAgeHours' ~ '^[1-9][0-9]{0,3}$'
      AND jsonb_typeof(policy->'captureMs')='number' AND policy->>'captureMs' ~ '^[1-9][0-9]{0,7}$'
      AND jsonb_typeof(policy->'postingMs')='number' AND policy->>'postingMs' ~ '^[1-9][0-9]{0,7}$') IS NOT TRUE THEN RETURN NULL; END IF;
    rec:=jsonb_build_object('binding',binding,'policy',policy,'versions','[]'::jsonb);
  ELSIF rec IS NULL OR rec#>>'{binding,intent}' IS DISTINCT FROM p_intent::text
    OR p_input->'digest' IS DISTINCT FROM rec#>'{policy,digest}' THEN
    RETURN NULL;
  ELSIF p_action='disable' THEN
    rec:=rec||'{"withdrawn":true}'::jsonb;
  ELSIF p_action='hold' AND p_input->>'generation'=rec#>>'{claim,generation}' THEN
    rec:=rec||'{"held":true}'::jsonb;
    IF p_input->'unconfirmed'='true'::jsonb THEN
      rec:=rec||'{"paymentUnconfirmed":true}'::jsonb;
    END IF;
  ELSE
    claim:=rec->'claim';
    prior:=rec->'versions'->-1;
    proof:=p_input->'proof';
    IF p_action='bind' AND proof=prior AND p_input->'generation'=prior->'generation' THEN RETURN rec; END IF;
    IF o.id IS NULL OR sale.status<>'pending' OR o.state<>'waiting' THEN RETURN NULL; END IF;
    token:=public.subscription_retry_decision(o.id,clock_timestamp())->'saleRetry';
    IF token->>'step' IS DISTINCT FROM 'verify'
      OR token IS DISTINCT FROM public.renewal_sale_retry_state(o.id,true) THEN RETURN NULL; END IF;
    original:=public.tax_calculation_read_probe_v1(sale.tax_calculation_id,rec#>>'{binding,original}');
    IF original IS NULL THEN RETURN NULL; END IF;
    marked:=clock_timestamp();
    predecessor:=coalesce(prior#>>'{result,evidenceDigest}',rec#>>'{binding,original}');
    IF p_action='claim' THEN
      IF claim#>'{token,attempt}'=token->'attempt' THEN
        IF claim->'token' IS DISTINCT FROM token OR marked<(claim->>'leaseUntil')::timestamptz THEN RETURN NULL; END IF;
        IF (claim->>'tries')::integer>=(rec#>>'{policy,probeLimit}')::integer THEN
          UPDATE public.tax_transactions SET renewal_retry=rec||'{"held":true}'::jsonb WHERE id=sale.id;
          RETURN NULL;
        END IF;
        claim:=claim||jsonb_build_object('tries',(claim->>'tries')::integer+1);
      ELSE
        probe_at:=date_trunc('second',marked);
        IF probe_at<=coalesce(prior#>>'{result,evidence,taxDate}',original#>>'{request,input,taxDate}')::timestamptz THEN RETURN NULL; END IF;
        claim:=jsonb_build_object('token',token,'tries',1,'predecessor',predecessor,
          'taxDate',to_char(probe_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS".000Z"'));
      END IF;
      claim:=claim||jsonb_build_object('generation',gen_random_uuid(),'leaseUntil',marked+make_interval(secs=>(rec#>>'{policy,leaseSeconds}')::integer));
      rec:=rec||jsonb_build_object('claim',claim);
    ELSIF p_action IN ('check','bind') AND claim->'token'=token AND claim->>'predecessor'=predecessor
      AND p_input->>'generation'=claim->>'generation' AND marked<(claim->>'leaseUntil')::timestamptz THEN
      IF p_action='check' THEN RETURN rec; END IF;
      evidence:=proof#>'{result,evidence}';
      IF (proof->'generation'=claim->'generation' AND proof->>'predecessor'=predecessor
        AND proof->>'closeDigest' ~ '^[0-9a-f]{64}$' AND proof->>'proofDigest' ~ '^[0-9a-f]{64}$'
        AND proof#>>'{result,kind}'='final' AND proof#>'{result,money}'=original#>'{result,money}'
        AND proof#>>'{result,evidenceDigest}' ~ '^[0-9a-f]{64}$'
        AND proof#>>'{result,evidenceDigest}'<>predecessor
        AND evidence->>'status'='final' AND evidence->'scope'=rec#>'{binding,taxScope}'
        AND evidence->'taxDate'=claim->'taxDate' AND evidence->>'inputDigest' ~ '^[0-9a-f]{64}$'
        AND evidence->'requestKey'=original#>'{request,key}' AND evidence->'inputDigest'<>original#>'{request,inputDigest}'
        AND NOT EXISTS (SELECT FROM jsonb_array_elements(rec->'versions') v
          WHERE v#>'{result,evidence,inputDigest}'=evidence->'inputDigest')
        AND evidence->'destinationDigest'=original#>'{result,evidence,destinationDigest}'
        AND btrim(evidence->>'calculationRef')<>'' AND evidence->'calculationRef'<>original#>'{result,evidence,calculationRef}'
        AND NOT EXISTS (SELECT FROM jsonb_array_elements(rec->'versions') v
          WHERE v#>'{result,evidence,calculationRef}'=evidence->'calculationRef')
        AND proof->'postBefore'=evidence->'expiresAt'
        AND isfinite((proof->>'postBefore')::timestamptz)
        AND (proof->>'captureBefore')::timestamptz<=(proof->>'postBefore')::timestamptz
        AND (evidence->>'calculatedAt')::timestamptz BETWEEN (claim->>'taxDate')::timestamptz AND marked
        AND NOT jsonb_path_exists(proof,'$.**.address')
        AND proof-ARRAY['generation','predecessor','closeDigest','proofDigest','captureBefore','postBefore','result']='{}'::jsonb
        ) IS NOT TRUE THEN RETURN NULL; END IF;
      rec:=jsonb_set(rec,'{versions}',(rec->'versions')||jsonb_build_array(proof));
    ELSE
      RETURN NULL;
    END IF;
  END IF;
  UPDATE public.tax_transactions SET renewal_retry=rec WHERE id=sale.id;
  IF p_action IN ('claim','bind') AND (
    public.renewal_sale_retry_state(o.id,true)->>'step' IS DISTINCT FROM CASE WHEN p_action='bind' THEN 'bound' ELSE 'verify' END
    OR clock_timestamp()>=(claim->>'leaseUntil')::timestamptz) THEN
    RAISE EXCEPTION 'renewal_sale_retry_window_closed' USING ERRCODE='22023';
  END IF;
  RETURN rec;
END;
$$;
REVOKE ALL ON FUNCTION public.renewal_sale_retry(uuid,text,jsonb) FROM PUBLIC;

DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
  EXECUTE 'REVOKE ALL ON FUNCTION public.renewal_sale_binding(uuid,boolean), public.renewal_sale_retry_state(uuid,boolean,uuid), public.renewal_sale_retry(uuid,text,jsonb) FROM anon';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
  EXECUTE 'REVOKE ALL ON FUNCTION public.renewal_sale_binding(uuid,boolean), public.renewal_sale_retry_state(uuid,boolean,uuid), public.renewal_sale_retry(uuid,text,jsonb) FROM authenticated';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
  EXECUTE 'REVOKE ALL ON FUNCTION public.renewal_sale_binding(uuid,boolean), public.renewal_sale_retry_state(uuid,boolean,uuid), public.renewal_sale_retry(uuid,text,jsonb) FROM service_role';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
  EXECUTE 'GRANT EXECUTE ON FUNCTION public.renewal_sale_retry(uuid,text,jsonb) TO service_role';
END IF; END; $$;
