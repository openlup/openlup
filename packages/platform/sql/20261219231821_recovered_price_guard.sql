-- Initial sandbox renewals use the renewal ledger, not checkout capture events.
-- Prove the original retained agreement and the paid obligation independently.
CREATE OR REPLACE FUNCTION public.catalog_price_setup_renewal_verified(p_order_id uuid)
RETURNS boolean LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  witness record;
  frozen jsonb;
  facts jsonb;
  money jsonb;
  shipping_terms jsonb;
BEGIN
  SELECT o.client_id, o.currency_code, o.total_amount_minor, o.paid_at, c.id AS cycle_id,
    op.id, op.state, op.terminal_at, op.subscription_id, op.scheduled_at, op.cycle_number, op.identity_key, op.operation_fingerprint,
    op.external_attempt_ref, op.cycle_snapshot, first_cycle.id AS activation_cycle, r.purchase_facts
  INTO witness
  FROM public.commerce_orders o
  JOIN public.subscription_cycles c ON c.id=o.subscription_cycle_id AND c.renewal_operation_id=o.renewal_operation_id
  JOIN public.subscription_renewal_operations op ON op.id=c.renewal_operation_id AND op.subscription_id=c.subscription_id
    AND op.scheduled_at=c.scheduled_at AND op.operation_fingerprint=c.renewal_operation_fingerprint
  JOIN public.subscriptions sub ON sub.id=op.subscription_id AND sub.client_id=o.client_id
  JOIN public.subscription_activations a ON a.subscription_id=sub.id AND a.client_id=sub.client_id AND a.state='active'
  JOIN public.subscription_renewal_attachments r ON r.order_id=a.order_id AND r.subscription_id=sub.id
  JOIN public.commerce_orders original ON original.id=a.order_id AND original.client_id=sub.client_id
  JOIN public.subscription_cycles first_cycle ON first_cycle.id=original.subscription_cycle_id
    AND first_cycle.subscription_id=sub.id AND first_cycle.status='paid' AND first_cycle.scheduled_at=a.activated_at
  WHERE o.id=p_order_id AND o.status IN ('paid','fulfillment_pending','fulfilled') AND isfinite(o.paid_at)
    AND o.recreated_from_order_id IS NULL AND o.recovery_root_order_id IS NULL
    AND o.money_version IS NULL AND o.tax_minor=0 AND o.tax_calculation_id IS NULL
    AND o.catalog_acceptance IS NOT DISTINCT FROM op.catalog_acceptance
    AND op.catalog_acceptance IS NOT DISTINCT FROM original.catalog_acceptance
    AND (op.catalog_acceptance IS NULL OR op.catalog_acceptance_fingerprint=op.operation_fingerprint)
    AND o.renewal_operation_fingerprint=op.operation_fingerprint AND o.metadata->>'source'='subscription.renewal'
    AND o.metadata->>'renewalIdentityKey'=op.identity_key AND o.metadata->>'renewalOperationFingerprint'=op.operation_fingerprint
    AND o.metadata->'cycleSnapshot'=op.cycle_snapshot
    AND NOT o.metadata ?| ARRAY['quoteSnapshot','orderDraftSnapshot','catalogAdmissionSubmit','renewalOperationId']
    AND (NOT o.metadata ? 'pricingMode' OR o.metadata->>'pricingMode'='gross_fixed')
    AND c.status='paid' AND op.terminal_outcome=op.state AND ((op.state='succeeded' AND op.terminal_at=o.paid_at)
      OR (op.state='refused' AND isfinite(op.terminal_at)))
    AND op.identity_key=public.subscription_renewal_identity(sub.id,c.scheduled_at)
    AND op.external_attempt_ref LIKE 'sandbox-renewal:'||op.id::text||':%'
    AND isfinite(op.attempt_prepared_at) AND isfinite(op.external_attempt_acknowledged_at)
    AND isfinite(r.completed_at) AND first_cycle.renewal_operation_id IS NULL
    AND NOT EXISTS (SELECT FROM public.subscription_cycle_preparations WHERE order_id=o.id);
  IF NOT FOUND THEN RETURN false; END IF;

  frozen := witness.cycle_snapshot;
  facts := witness.purchase_facts;
  shipping_terms := facts#>'{renewalTerms,shippingTerms}';
  money := public.catalog_price_setup_order_inputs(p_order_id);
  -- Compare the frozen registration, never today's editable prices or next date.
  IF NOT COALESCE(
    facts @> jsonb_build_object('settlementChannelKey','sandbox','currency',witness.currency_code,
      'acquisitionRef',null,'renewalTerms',jsonb_build_object('version','native.renewal-terms.v1'))
    AND NOT (facts->'renewalTerms') ?| ARRAY['starterPack','linePricing']
    AND (NOT (facts->'renewalTerms') ? 'pricingMode' OR facts#>>'{renewalTerms,pricingMode}'='gross_fixed')
    AND nullif(btrim(facts->>'authorizationRef'),'') IS NOT NULL
    AND public.commerce_checkout_recovery_try_timestamptz(facts->>'unattendedChargeAuthorizedAt') <= witness.scheduled_at
    AND frozen @> jsonb_build_object('contractVersion','platform.subscription.renewal.v1',
      'frozenRevision','native.purchase-renewal.v2','frozenFingerprint',witness.operation_fingerprint,
      'subscriptionId',witness.subscription_id,'clientId',witness.client_id,'settlementChannelKey','sandbox',
      'authorizationRef',facts->'authorizationRef','payerAccountRef',facts->'payerAccountRef',
      'unattendedChargeAuthorizedAt',facts->'unattendedChargeAuthorizedAt','stockSourceKey',facts->'stockSourceKey',
      'cycleNumber',witness.cycle_number,'retryAttempt',0,'externalAttemptSequence',0,
      'scheduledAt',to_char(witness.scheduled_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
      'currency',witness.currency_code,'totalAmountMinor',witness.total_amount_minor)
    AND frozen->'cycle'=jsonb_build_object('status','correlated','nativeRenewalCounter',witness.cycle_number,
      'logicalCycleNumber',witness.cycle_number::bigint+1,'activationCycleId',witness.activation_cycle,
      'evidenceRef','native-activation:'||witness.activation_cycle::text||':paid:'||witness.cycle_number::text)
    AND frozen->'templateSnapshot'=jsonb_build_object('templateId',facts->'templateId','version',1,
      'cadenceDays',facts->'cadenceDays','lines',facts->'lines')
    AND frozen#>'{orderSnapshot,lines}'=facts->'lines' AND frozen->'lines'=facts->'lines'
    AND frozen#>'{orderSnapshot,acquisitionRef}'='null'::jsonb
    AND frozen->'pricingSnapshot'=jsonb_strip_nulls(jsonb_build_object('agreementPolicy','lock_until_edit',
      'proration','none','currency',witness.currency_code,'totalAmountMinor',money->'total',
      'shippingAmountMinor',money->'shipping','shippingTerms',shipping_terms,'productSubtotalAmountMinor',money->'subtotal',
      'discountAmountMinor',0,'linePricing','[]'::jsonb))
    AND money->'shipping'=facts->'shippingAmountMinor' AND money->'discount'='0'::jsonb
    AND money->'shippingDiscount'='0'::jsonb
    AND witness.operation_fingerprint=encode(sha256(convert_to(
      public.catalog_publication_canonical(frozen - 'frozenFingerprint',0),'UTF8')),'hex'),false)
  THEN RETURN false; END IF;

  IF NOT (SELECT bool_and(i.line_amount_minor=i.quantity::numeric*i.unit_amount_minor
      AND (i.source_line_ordinal,i.catalog_unit_amount_minor,i.catalog_line_amount_minor,
        i.promotion_discount_allocated_minor,i.promotion_allocation_fingerprint) IS NULL)
    AND jsonb_agg(jsonb_build_object('lineOrdinal',i.line_ordinal,'sku',sku.sku,'quantity',i.quantity,
      'unitAmountMinor',i.unit_amount_minor) ORDER BY i.line_ordinal)=frozen->'lines'
    FROM public.commerce_order_items i LEFT JOIN public.catalog_skus sku ON sku.id=i.sku_id
    WHERE i.order_id=p_order_id) IS TRUE THEN RETURN false; END IF;

  IF witness.state='refused' THEN
    -- A recovered obligation retains the original refusal. Only the matching
    -- retry preparation, applied truth and captured attempt prove later success.
    RETURN EXISTS (
      SELECT FROM public.subscription_retry_obligations debt
      JOIN public.commerce_settlement_intents i ON i.id=debt.settlement_intent_id AND i.order_id=debt.order_id
      JOIN public.subscription_retry_receipts prep ON prep.obligation_id=debt.id
        AND prep.kind='prepare' AND prep.attempt_sequence=debt.attempt_sequence
      JOIN public.subscription_retry_receipts paid ON paid.obligation_id=debt.id
        AND paid.kind='recovery' AND paid.attempt_sequence=debt.attempt_sequence
      JOIN public.payment_simulator_attempts a ON a.settlement_intent_id=i.id AND a.is_active AND a.state='captured'
      JOIN public.payment_simulator_observations e ON e.id=a.last_observation_id AND e.attempt_id=a.id
      JOIN public.payment_truth_events v ON v.settlement_intent_id=i.id AND v.ingest_idempotency_key=paid.receipt_key
      JOIN public.commerce_settlement_transitions t ON t.id=v.settlement_transition_id AND t.intent_id=i.id
      JOIN public.subscription_renewal_outcomes obs ON obs.renewal_operation_id=witness.id
        AND obs.event_key='sandbox-observation:'||witness.id::text
      JOIN public.subscription_renewal_outcomes declined ON declined.renewal_operation_id=witness.id
        AND declined.event_key=witness.identity_key||':provider-refusal'
      WHERE debt.renewal_operation_id=witness.id AND debt.order_id=p_order_id AND debt.subscription_id=witness.subscription_id
        AND debt.cycle_id=witness.cycle_id AND debt.state='recovered' AND debt.next_retry_at IS NULL
        AND debt.cycle_snapshot=frozen AND debt.identity_key=witness.identity_key
        AND debt.logical_cycle_number=witness.cycle_number::bigint+1
        AND debt.operation_fingerprint=witness.operation_fingerprint AND debt.scheduled_at=witness.scheduled_at
        AND debt.attempt_sequence=1 AND debt.retry_attempt=1
        AND obs.outcome='refused' AND declined.outcome=obs.outcome AND declined.occurred_at=witness.terminal_at
        AND obs.external_ref=witness.external_attempt_ref AND declined.external_ref=obs.external_ref
        AND obs.operation_fingerprint=witness.operation_fingerprint AND declined.operation_fingerprint=obs.operation_fingerprint
        AND (SELECT count(*) FROM public.subscription_renewal_outcomes WHERE renewal_operation_id=witness.id)=2
        AND i.channel_key='sandbox' AND i.status='settled' AND i.settled_at=witness.paid_at
        AND i.renewal_operation_id=witness.id AND i.renewal_operation_fingerprint=witness.operation_fingerprint
        AND i.external_ref=witness.external_attempt_ref AND i.open_idempotency_key=witness.identity_key||':settlement'
        AND i.amount_minor=witness.total_amount_minor AND i.currency_code=witness.currency_code
        AND prep.input @> jsonb_build_object('orderRef',p_order_id,'paymentIntentId',i.id,
          'amountMinor',i.amount_minor,'currency',i.currency_code,'idempotencyKey',a.request_key,
          'providerRequestFingerprint',a.request_fingerprint,'paymentMethodRef',a.method_ref,'methodEvidenceRef',a.method_evidence_ref)
        -- Replay returns the stored preparation, including its frozen request.
        AND prep.result=jsonb_build_object('execute',true,'replayed',false,'obligationId',debt.id,
          'attemptSequence',debt.attempt_sequence,'cycleId',witness.cycle_id,'orderId',p_order_id,
          'settlementIntentId',i.id,'identityKey',witness.identity_key,
          'operationFingerprint',witness.operation_fingerprint,'snapshot',frozen,'request',prep.input)
        AND a.authorization_ref=frozen->>'authorizationRef'
        AND a.unattended_charge_authorized_at=public.commerce_checkout_recovery_try_timestamptz(frozen->>'unattendedChargeAuthorizedAt')
        AND a.payer_account_ref IS NOT DISTINCT FROM frozen->>'payerAccountRef'
        AND e.outcome='captured' AND e.occurred_at=witness.paid_at AND v.source_event_id='sandbox:'||e.id::text
        AND paid.input @> jsonb_build_object('prepareKey',prep.receipt_key,'externalRef',a.id,'amountMinor',i.amount_minor,
          'currency',i.currency_code,'attemptRef',a.id,'sourceKind','accepted_event','sourceReference',e.id,
          'observedStatus','captured','payloadFingerprint',e.event_fingerprint,'evidenceKey',v.source_event_id)
        -- Recovery replays a serialized obligation. Bind its immutable identity
        -- without comparing mutable fields or session-formatted timestamps.
        AND paid.result @> jsonb_build_object('id',debt.id,'state','recovered','order_id',debt.order_id,'cycle_id',debt.cycle_id,
          'renewal_operation_id',debt.renewal_operation_id,'subscription_id',debt.subscription_id,
          'settlement_intent_id',debt.settlement_intent_id,'identity_key',debt.identity_key,
          'logical_cycle_number',debt.logical_cycle_number,'operation_fingerprint',debt.operation_fingerprint,
          'retry_attempt',debt.retry_attempt,'attempt_sequence',debt.attempt_sequence)
        AND paid.result->'cycle_snapshot'=frozen
        AND v.state='settled' AND v.outcome='captured' AND v.review_required_at IS NULL AND v.settled_at=witness.paid_at
        AND v.amount_minor=i.amount_minor AND v.currency_code=i.currency_code AND v.occurred_at=e.occurred_at
        AND v.event_fingerprint=encode(sha256(convert_to(jsonb_build_object('operationId',witness.id,'input',paid.input)::text,'UTF8')),'hex')
        AND v.source_evidence=paid.input||jsonb_build_object('renewalOperationId',witness.id,'operationFingerprint',witness.operation_fingerprint)
        AND t.payload->'sourceEvidence'=v.source_evidence AND t.payload->>'paymentTruthEventId'=v.id::text
        AND t.to_status='settled' AND t.outcome='succeeded' AND t.occurred_at=witness.paid_at
        AND (SELECT count(*) FROM public.payment_truth_events WHERE settlement_intent_id=i.id)=1
        -- A later reconciliation can contradict capture without reopening the event.
        AND NOT EXISTS (SELECT FROM public.payment_truth_reconciliation_evidence WHERE event_id=v.id)
        AND (SELECT count(*) FROM public.commerce_settlement_transitions WHERE intent_id=i.id AND outcome='succeeded')=1
        AND NOT EXISTS (SELECT FROM public.payment_simulator_attempts WHERE settlement_intent_id=i.id AND id<>a.id)
        AND NOT EXISTS (SELECT FROM public.payment_simulator_observations WHERE attempt_id=a.id AND id<>e.id AND outcome<>'indeterminate'));
  END IF;

  -- Both records are mandatory. A sibling's receipt, retry or separate capture cannot settle this attempt.
  RETURN EXISTS (
    SELECT FROM public.commerce_settlement_intents i
    JOIN public.commerce_settlement_transitions t ON t.intent_id=i.id AND t.outcome='succeeded' AND t.to_status='settled'
    JOIN public.subscription_renewal_outcomes obs ON obs.renewal_operation_id=witness.id
      AND obs.event_key='sandbox-observation:'||witness.id::text
    JOIN public.subscription_renewal_outcomes receipt ON receipt.renewal_operation_id=witness.id
      AND receipt.event_key=witness.identity_key||':provider-success:'||witness.external_attempt_ref
    JOIN public.subscription_events paid ON paid.subscription_id=witness.subscription_id
      AND paid.event_type='subscription.cycle_settled' AND paid.idempotency_key=t.idempotency_key||':subscription'
    WHERE i.order_id=p_order_id AND i.channel_key='sandbox' AND i.status='settled'
      AND i.renewal_operation_id=witness.id AND i.renewal_operation_fingerprint=witness.operation_fingerprint
      AND i.external_ref=witness.external_attempt_ref AND i.open_idempotency_key=witness.identity_key||':settlement'
      AND i.amount_minor=witness.total_amount_minor AND i.currency_code=witness.currency_code AND i.settled_at=witness.paid_at
      AND obs.operation_fingerprint=witness.operation_fingerprint AND obs.external_ref=i.external_ref
      AND obs.outcome='succeeded' AND obs.occurred_at=i.settled_at
      AND receipt.operation_fingerprint=obs.operation_fingerprint AND receipt.external_ref=obs.external_ref
      AND receipt.outcome=obs.outcome AND receipt.occurred_at=obs.occurred_at
      AND t.idempotency_key=receipt.event_key||':settlement' AND t.occurred_at=i.settled_at
      AND t.payload=jsonb_build_object('renewalOperationId',witness.id,
        'renewalOperationFingerprint',witness.operation_fingerprint,'reason',null)
      AND paid.occurred_at=i.settled_at AND paid.payload=jsonb_build_object(
        'cycleId',witness.cycle_id,'orderId',p_order_id,'settlementId',i.id)
      AND (SELECT count(*) FROM public.subscription_renewal_outcomes WHERE renewal_operation_id=witness.id)=2
      AND (SELECT count(*) FROM public.commerce_settlement_transitions WHERE intent_id=i.id AND outcome='succeeded')=1
      AND NOT EXISTS (SELECT FROM public.payment_truth_events WHERE settlement_intent_id=i.id));
EXCEPTION WHEN data_exception OR check_violation THEN RETURN false;
  WHEN SQLSTATE '55000' THEN
    IF SQLERRM <> 'catalog_price_setup_native_order_domain_unverified' THEN RAISE; END IF;
    RETURN false;
END;
$$;
