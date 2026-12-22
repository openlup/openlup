-- Initial sandbox renewals use the renewal ledger, not checkout capture events.
-- Prove the original retained agreement and the paid obligation independently.
CREATE FUNCTION public.catalog_price_setup_renewal_verified(p_order_id uuid)
RETURNS boolean LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  witness record;
  frozen jsonb;
  facts jsonb;
  money jsonb;
  shipping_terms jsonb;
BEGIN
  SELECT o.client_id, o.currency_code, o.total_amount_minor, o.paid_at, c.id AS cycle_id,
    op.id, op.subscription_id, op.scheduled_at, op.cycle_number, op.identity_key, op.operation_fingerprint,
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
    AND c.status='paid' AND op.state='succeeded' AND op.terminal_outcome='succeeded' AND op.terminal_at=o.paid_at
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

REVOKE ALL ON FUNCTION public.catalog_price_setup_renewal_verified(uuid) FROM PUBLIC;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
  EXECUTE 'REVOKE ALL ON FUNCTION public.catalog_price_setup_renewal_verified(uuid) FROM anon';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
  EXECUTE 'REVOKE ALL ON FUNCTION public.catalog_price_setup_renewal_verified(uuid) FROM authenticated';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
  EXECUTE 'REVOKE ALL ON FUNCTION public.catalog_price_setup_renewal_verified(uuid) FROM service_role';
END IF; END; $$;

CREATE OR REPLACE FUNCTION public.catalog_price_setup_assert_order_guards(p_at timestamptz) RETURNS void
 LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  o record;
  acquisition jsonb;
BEGIN
  IF p_at IS NULL THEN RAISE EXCEPTION 'catalog_price_setup_native_order_admission_unverified' USING ERRCODE = '55000'; END IF;
  FOR o IN
    WITH candidates AS MATERIALIZED (
      SELECT id, metadata, created_at, status, paid_at, subscription_cycle_id, catalog_acceptance,
        renewal_operation_id, recreated_from_order_id, recovery_root_order_id
      FROM public.commerce_orders WHERE created_at >= p_at - interval '24 hours' AND created_at <= p_at
        AND status IN ('paid','fulfillment_pending','fulfilled','refunded')
    ), claim_rows AS (
      SELECT c.id, c.adjustment_id, c.order_id, c.client_id, c.promotion_id, c.definition_fingerprint, c.amount_off_minor,
        c.status, c.reserved_at, c.redeemed_at, c.released_at, c.release_reason, count(e.claim_id) AS event_count,
        count(*) FILTER (WHERE e.transition = 'reserved' AND e.event_key = 'reserved:' || candidate.id::text
          AND e.occurred_at = candidate.created_at) AS reserved_count,
        count(*) FILTER (WHERE e.transition = 'redeemed' AND e.event_key = 'redeemed:paid') AS redeemed_count
      FROM candidates candidate JOIN public.commerce_promotion_claims c ON c.order_id = candidate.id
      LEFT JOIN public.commerce_promotion_claim_events e ON e.claim_id = c.id
      GROUP BY c.id
    ), claims AS (
      SELECT order_id, jsonb_agg(to_jsonb(claim_rows)) AS data FROM claim_rows GROUP BY order_id
    ), truth_rows AS (
      SELECT i.order_id, t.id, t.source_event_id, t.event_fingerprint, t.ingest_idempotency_key,
        t.settlement_intent_id, t.settlement_transition_id, t.state, t.outcome, t.amount_minor, t.currency_code,
        t.source_evidence, t.review_required_at, t.occurred_at, t.settled_at
      FROM candidates candidate JOIN public.commerce_settlement_intents i ON i.order_id = candidate.id
      JOIN public.payment_truth_events t ON t.settlement_intent_id = i.id
      WHERE i.channel_key = 'sandbox' AND i.status = 'settled'
    ), truth AS (
      SELECT order_id, jsonb_agg(to_jsonb(truth_rows) - 'order_id') AS data FROM truth_rows GROUP BY order_id
    )
    SELECT candidate.*, COALESCE(claims.data,'[]'::jsonb) AS claims, COALESCE(truth.data,'[]'::jsonb) AS truth,
      candidate.metadata#>'{quoteSnapshot,quote,context}' AS context
    FROM candidates candidate LEFT JOIN claims ON claims.order_id = candidate.id LEFT JOIN truth ON truth.order_id = candidate.id
  LOOP
    PERFORM public.catalog_price_setup_order_policy_pair(o.metadata);
    acquisition := NULL;
    IF o.status <> 'refunded' AND isfinite(o.paid_at) AND o.subscription_cycle_id IS NOT NULL
      AND o.catalog_acceptance IS NULL AND o.renewal_operation_id IS NULL
      AND o.recreated_from_order_id IS NULL AND o.recovery_root_order_id IS NULL
      AND o.context->>'mode' = 'subscription'
      AND o.context#>>'{pricingPolicy,promotionEngineVersion}' = 'promotion-engine.v2'
      AND o.context->>'acquisitionCapability' = 'subscription-acquisition.v1'
      AND jsonb_typeof(o.context->'acquisitionTerms') = 'object'
      AND o.metadata#>>'{catalogAdmissionSubmit,acceptanceTokenDigest}' ~ '^[0-9a-f]{64}$'
      AND jsonb_array_length(o.claims) > 0 AND jsonb_array_length(o.truth) > 0
    THEN
      BEGIN
        acquisition := public.catalog_price_setup_acquisition_terms(o.created_at);
      EXCEPTION WHEN SQLSTATE '22023' OR SQLSTATE '55000' THEN
        IF NOT ((SQLSTATE = '22023' AND SQLERRM = 'acquisition_terms_invalid')
          OR (SQLSTATE = '55000' AND SQLERRM IN ('acquisition_terms_ambiguous','acquisition_terms_not_effective')))
        THEN RAISE; END IF;
      END;
    END IF;
    IF o.renewal_operation_id IS NOT NULL THEN
      IF o.claims='[]'::jsonb AND public.catalog_price_setup_renewal_verified(o.id) THEN CONTINUE; END IF;
    ELSIF public.catalog_price_setup_order_protection_verified(o.id, o.claims, o.truth, acquisition) THEN CONTINUE;
    END IF;
    IF jsonb_array_length(o.claims) > 0 THEN
      RAISE EXCEPTION 'catalog_price_setup_native_order_claim_guard_unverified' USING ERRCODE = '55000';
    END IF;
    IF o.context#>>'{pricingPolicy,promotionEngineVersion}' = 'promotion-engine.v2' THEN
      RAISE EXCEPTION 'catalog_price_setup_native_order_guard_unverified' USING ERRCODE = '55000';
    END IF;
    RAISE EXCEPTION 'catalog_price_setup_native_order_admission_unverified' USING ERRCODE = '55000';
  END LOOP;
END;
$$;
