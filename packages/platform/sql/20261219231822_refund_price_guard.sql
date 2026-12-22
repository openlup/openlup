-- Retain the original capture and receipt proof even after the current
-- provider state records a partial or final refund.
CREATE OR REPLACE FUNCTION public.catalog_price_setup_provider_capture_verified(p_order uuid)
RETURNS boolean LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  sale record;
  part record;
  balance jsonb;
  quote jsonb;
  unit_price bigint;
  quantity integer;
  rate integer;
  shipping bigint;
  used integer := 0;
  units integer;
  returned bigint := 0;
  expected jsonb;
  net_delta numeric;
  matched integer := 0;
  transitions integer := 0;
  closes boolean;
  extra_events bigint;
BEGIN
  SELECT i.id AS intent, i.amount_minor AS total, i.currency_code AS currency,
    a.id AS attempt, a.provider, a.provider_attempt_id AS remote, s.payment_id, s.status,
    e.id AS capture, e.payload->'providerAccountRef' AS account, c.truth_id,
    o.status AS order_status, o.metadata#>'{quoteSnapshot,quote}' AS frozen
    INTO sale
    FROM public.payment_read_capture_time(p_order,NULL) c
    JOIN public.commerce_orders o ON o.id = c.order_id
    JOIN public.commerce_settlement_intents i ON i.id = c.intent_id AND i.order_id = o.id
    JOIN public.payment_provider_states s ON s.id = i.id AND s.target_kind = 'one_time_order'
    JOIN public.payment_provider_attempts a ON a.id = s.active_attempt_id
      AND a.settlement_intent_id = i.id AND a.payment_id = s.payment_id
    JOIN public.payment_provider_attempt_evidence e ON e.id = c.evidence_id AND e.payment_attempt_id = a.id
    JOIN public.payment_provider_transitions t ON t.settlement_intent_id = i.id
      AND t.payment_attempt_id = a.id AND t.provider_event_id = e.id
      AND t.transition_kind = 'business_result' AND t.reason = 'state_changed' AND t.to_status = 'succeeded'
    JOIN public.payment_provider_receipts r ON r.scope = 'commerce.payment_result.apply'
      AND r.status = 'completed' AND t.idempotency_key = r.idempotency_key || ':payment_result'
    JOIN public.payment_truth_events v ON v.id = c.truth_id AND v.ingest_idempotency_key = r.idempotency_key || ':truth'
    WHERE v.event_fingerprint = encode(sha256(convert_to(jsonb_build_object(
        'eventId',e.id,'intentId',i.id,'attemptId',a.id,'outcome','captured')::text,'UTF8')),'hex')
      AND o.id = p_order AND c.kind = 'authoritative' AND c.route = 'signed_webhook' AND c.payment_mode = 'test'
      AND c.captured_at = o.paid_at AND t.occurred_at = c.captured_at AND e.processed_at IS NOT NULL
      AND i.channel_key = c.provider AND s.provider = c.provider AND a.provider = c.provider
      AND s.provider_payment_id = a.provider_attempt_id AND btrim(a.provider_attempt_id) <> ''
      AND s.status IN ('succeeded','partially_refunded','refunded') AND s.payment_status = s.status AND a.status = 'succeeded'
      AND (a.amount_minor,a.currency) = (i.amount_minor,i.currency_code)
      AND (e.amount_minor,e.currency) = (i.amount_minor,i.currency_code)
      AND a.request_payload @> jsonb_build_object('clientId',o.client_id,'orderRef',o.id,
        'mode','test','purpose','initial','orderMode','one_time','amountMinor',i.amount_minor,'currency',i.currency_code)
      AND NOT a.request_payload ? 'paymentScope'
      AND r.response_payload->'paymentResult' = jsonb_build_object('paymentIntentId',i.id,'paymentAttemptId',a.id,
        'paymentId',s.payment_id,'orderId',o.id,'status','succeeded','kind','state_changed',
        'idempotencyKey',r.idempotency_key,'replayed',false)
      -- A later read can disagree without changing settled truth. Neither
      -- reconciliation store guarantees a verified account and captured money.
      AND NOT EXISTS (SELECT FROM public.payment_truth_reconciliation_evidence x WHERE x.event_id = c.truth_id)
      AND NOT EXISTS (
        SELECT FROM public.payment_provider_reconciliation_runs x
        WHERE x.payment_intent_id = i.id OR x.payment_attempt_id = a.id
          OR (x.provider = a.provider AND x.provider_payment_id = a.provider_attempt_id)
      )
      AND NOT EXISTS (SELECT FROM public.payment_truth_events x WHERE x.settlement_intent_id = i.id AND x.id <> c.truth_id)
      AND NOT EXISTS (SELECT FROM public.payment_provider_attempts x WHERE x.settlement_intent_id = i.id AND x.id <> a.id);
  IF NOT FOUND THEN RETURN false; END IF;
  SELECT count(*) INTO extra_events FROM public.payment_provider_attempt_evidence x
    WHERE x.id <> sale.capture AND (x.settlement_intent_id = sale.intent OR x.payment_attempt_id = sale.attempt
      OR (x.provider = sale.provider AND x.provider_payment_id = sale.remote));
  balance := public.payment_order_refund_balance(p_order);
  IF sale.status = 'succeeded' THEN
    RETURN balance IS NULL AND extra_events = 0 AND NOT sale.frozen->'context' ? 'purchaseSelection';
  END IF;

  -- Only direct, reviewed gross selections with one uniform item price have
  -- this proof. Never infer an allocation from the order total or a return.
  quote := sale.frozen;
  IF balance->>'status' IS DISTINCT FROM 'confirmed'
    OR (sale.order_status = 'refunded') IS DISTINCT FROM (sale.status = 'refunded')
    OR quote#>'{context,purchaseSelection,schemaVersion}' IS DISTINCT FROM '2'::jsonb
    OR quote->'context' ?| ARRAY['bundleSelection','bundleAllocations','taxPostingSnapshot']
    OR quote->'discounts' IS DISTINCT FROM '[]'::jsonb OR jsonb_array_length(quote->'lines') <> 1
  THEN RETURN false; END IF;
  SELECT i.quantity, i.unit_amount_minor INTO quantity, unit_price
    FROM public.commerce_order_items i WHERE i.order_id = p_order AND i.line_ordinal = 1;
  rate := (quote#>>'{lines,0,tax,vatRateBps}')::integer;
  shipping := (quote#>>'{shippingGross,amountMinor}')::bigint;
  IF NOT COALESCE(rate BETWEEN 0 AND 10000 AND unit_price > 0 AND shipping >= 0
    AND quantity * unit_price + shipping = sale.total, false) THEN RETURN false; END IF;

  -- A settled request uniquely owns its refund evidence, which in turn
  -- uniquely owns the signed event. Require the exact attempt and account.
  FOR part IN
    SELECT r.*, e.id AS event_id, e.provider_event_id, e.source_evidence->>'observedAt' AS observed_at,
      f.created_at AS evidence_at
    FROM public.payment_order_refund_requests r
    JOIN public.payment_refund_evidence f ON f.id = r.evidence_id AND f.status = 'accepted'
      AND f.event_id = sale.truth_id AND f.payment_intent_id = sale.intent AND f.payment_attempt_id = sale.attempt
      AND f.observation_kind = 'event-delta' AND f.provider_reference = sale.remote
      AND f.currency = sale.currency AND f.amount_minor = r.amount_minor
    JOIN public.payment_provider_attempt_evidence e ON e.id = f.source_evidence_id
      AND e.settlement_intent_id = sale.intent AND e.payment_attempt_id = sale.attempt
      AND e.provider = sale.provider AND e.provider_payment_id = sale.remote AND e.provider_event_id = f.operation_id
      AND e.received_via = 'payment.control.v0' AND e.processed_at IS NOT NULL
      AND e.signature_verified AND e.event_type = 'payment.refunded' AND e.processing_status = 'processed'
      -- Verified ingress carries the original charge at the top level.
      AND e.amount_minor = sale.total AND e.currency = sale.currency
      AND e.payload @> jsonb_build_object('providerPaymentId',sale.remote,'amountMinor',sale.total,'currency',sale.currency,
        'openlupEvidence',jsonb_build_object('kind','money','outcome','refunded','provider',sale.provider,
          'providerEventId',e.provider_event_id,'providerPaymentRef',sale.remote,'fingerprint',e.event_fingerprint,
          'money',jsonb_build_object('amountMinor',sale.total,'currency',sale.currency)))
      AND e.event_fingerprint IS NOT NULL AND e.source_evidence @> jsonb_build_object(
        'sourceKind','accepted_event','sourceReference',e.provider_event_id,'observedStatus',e.event_type,
        'observedAt',e.payload#>'{openlupEvidence,providerOccurredAt}')
      AND (NOT e.payload ? 'refundIdempotencyKey' OR e.payload->'refundIdempotencyKey' = to_jsonb(r.id))
      AND e.payload->'livemode' = 'false'::jsonb AND e.payload->'providerAccountRef' = sale.account
      -- The ledger also records a whole refund as one delta. Its signed
      -- full-reversal envelope has no refundedMoney and cannot cover a partial.
      AND (
        e.payload#>'{openlupEvidence,refund}' = jsonb_build_object('kind','event-delta','operationId',r.provider_ref,
          'originalPaymentMoney',jsonb_build_object('amountMinor',sale.total,'currency',sale.currency),
          'refundedMoney',jsonb_build_object('amountMinor',r.amount_minor,'currency',sale.currency))
        OR (r.from_minor = 0 AND r.amount_minor = sale.total
          AND e.payload#>'{openlupEvidence,refund}' = jsonb_build_object('kind','full-reversal','reason','refund',
            'operationId',r.provider_ref,'originalPaymentMoney',jsonb_build_object('amountMinor',sale.total,'currency',sale.currency)))
      )
    WHERE r.intent_id = sale.intent AND r.status = 'settled' AND nullif(btrim(r.provider_ref),'') IS NOT NULL
    ORDER BY r.from_minor
  LOOP
    IF part.from_minor <> returned THEN RETURN false; END IF;
    returned := returned + part.amount_minor;
    -- Ingress classifies each delta on its own. If several deltas exhaust the
    -- charge, reconciliation closes the order with the same event a second time.
    closes := returned = sale.total AND part.from_minor > 0;
    IF (SELECT count(*) FROM (VALUES
          ('provider-webhook:' || sale.provider || ':' || part.provider_event_id || ':apply',
            CASE WHEN part.from_minor = 0 THEN 'succeeded' ELSE 'partially_refunded' END,
            CASE WHEN part.amount_minor = sale.total THEN 'refunded' ELSE 'partially_refunded' END,
            part.observed_at::timestamptz),
          (CASE WHEN closes THEN 'order-refund-complete:' || part.id END,
            'partially_refunded','refunded',part.evidence_at)
        ) AS step(key,prior,result,at_time)
        JOIN public.payment_provider_transitions t ON t.idempotency_key = step.key || ':payment_result'
          AND t.settlement_intent_id = sale.intent AND t.payment_attempt_id = sale.attempt
          AND t.provider_event_id = part.event_id AND t.transition_kind = 'refund' AND t.reason = 'state_changed'
          AND t.from_status = step.prior AND t.to_status = step.result AND t.occurred_at = step.at_time
        JOIN public.payment_provider_receipts receipt ON receipt.scope = 'commerce.payment_result.apply'
          AND receipt.status = 'completed' AND receipt.idempotency_key = step.key
          AND receipt.response_payload->'paymentResult' = jsonb_build_object('paymentIntentId',sale.intent,
            'paymentAttemptId',sale.attempt,'paymentId',sale.payment_id,'orderId',p_order,
            'status',step.result,'kind','state_changed','idempotencyKey',step.key,'replayed',false)
      ) <> 1 + closes::integer THEN RETURN false; END IF;
    transitions := transitions + 1 + closes::integer;

    -- Reconstruct each interval against the frozen item, including the owner's
    -- cumulative VAT rounding. Only the final remaining request owns delivery.
    expected := '[]'::jsonb;
    IF part.target = '{"kind":"remaining"}'::jsonb THEN
      units := quantity - used;
    ELSE
      units := (part.target#>>'{lines,0,quantity}')::integer;
      IF units IS NULL OR units <= 0 OR units > quantity - used OR part.target IS DISTINCT FROM
        jsonb_build_object('kind','lines','lines',jsonb_build_array(jsonb_build_object('sourceOrdinal',1,'quantity',units)))
      THEN RETURN false; END IF;
    END IF;
    IF units > 0 THEN
      net_delta := round(used * unit_price * 10000::numeric / (10000 + rate))
        - round((used + units) * unit_price * 10000::numeric / (10000 + rate));
      expected := jsonb_build_array(jsonb_build_object('sourceOrdinal',1,
        'lineKey',quote#>>'{context,purchaseSelection,lines,0,lineKey}','quantity',units,
        'amountMinor',units * unit_price,'vatRateBps',rate,'netDeltaMinor',net_delta,
        'taxDeltaMinor',-units * unit_price - net_delta));
      used := used + units;
    END IF;
    IF part.target->>'kind' = 'remaining' AND shipping > 0 THEN
      net_delta := -round(shipping * 10000::numeric / (10000 + rate));
      expected := expected || jsonb_build_array(jsonb_build_object('sourceOrdinal',0,'lineKey','delivery:' || rate,
        'quantity',1,'amountMinor',shipping,'vatRateBps',rate,'netDeltaMinor',net_delta,'taxDeltaMinor',-shipping-net_delta));
    END IF;
    IF part.positions IS DISTINCT FROM expected OR part.amount_minor IS DISTINCT FROM
      (SELECT sum((p->>'amountMinor')::bigint) FROM jsonb_array_elements(expected) p)
    THEN RETURN false; END IF;
    matched := matched + 1;
  END LOOP;
  -- Reject unmatched ingress, duplicate allocations, gaps and open reversals.
  RETURN COALESCE(matched = extra_events AND returned BETWEEN 1 AND sale.total
    AND transitions = (SELECT count(*) FROM public.payment_provider_transitions t
      WHERE t.settlement_intent_id = sale.intent AND t.transition_kind IN ('refund','dispute'))
    AND (returned = sale.total) = (sale.status = 'refunded')
    AND balance @> jsonb_build_object('remainingMinor',sale.total - returned,'currency',sale.currency)
    AND public.payment_refund_readback(sale.intent) @> jsonb_build_object('refundCents',returned,'currency',sale.currency), false);
EXCEPTION WHEN data_exception THEN RETURN false;
END;
$$;

CREATE OR REPLACE FUNCTION public.catalog_price_setup_order_protection_verified(
  p_order_id uuid, p_claims jsonb, p_truth jsonb, p_acquisition jsonb
) RETURNS boolean LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  o record;
  receipt record;
  intent record;
  settlement record;
  capture record;
  snapshot jsonb;
  quote jsonb;
  draft jsonb;
  context jsonb;
  submit jsonb;
  review jsonb;
  canonical_review text;
  shipping_terms jsonb;
  money jsonb;
  mode text;
  direct_subscription boolean;
  disclosure jsonb;
  subtotal numeric;
  product_discount numeric;
  shipping_discount numeric;
  shipping bigint;
  allocation_fingerprint text;
BEGIN
  SELECT id, client_id, metadata, catalog_acceptance, catalog_receipt_key, subscription_cycle_id,
    renewal_operation_id, recreated_from_order_id, recovery_root_order_id, created_at, paid_at,
    status, currency_code, total_amount_minor
  INTO o FROM public.commerce_orders WHERE id = p_order_id;
  IF NOT FOUND OR NOT COALESCE(isfinite(o.paid_at), false) OR o.status NOT IN ('paid','fulfillment_pending','fulfilled','refunded')
    OR o.catalog_acceptance IS NOT NULL OR o.renewal_operation_id IS NOT NULL
    OR o.recreated_from_order_id IS NOT NULL OR o.recovery_root_order_id IS NOT NULL
    OR o.metadata ? 'renewalOperationId' THEN RETURN false; END IF;

  snapshot := o.metadata->'quoteSnapshot';
  quote := snapshot->'quote';
  draft := o.metadata->'orderDraftSnapshot';
  context := draft->'context';
  submit := o.metadata->'catalogAdmissionSubmit';
  mode := context->>'mode';
  IF snapshot->>'contractVersion' IS DISTINCT FROM 'commerce.v0'
    OR draft->>'contractVersion' IS DISTINCT FROM 'commerce.v0'
    OR draft->>'source' IS DISTINCT FROM 'commerce.order_draft.bff.v0'
    OR draft->>'status' IS DISTINCT FROM 'draft'
    OR draft->>'paymentStatus' IS DISTINCT FROM 'not_started'
    OR jsonb_typeof(context) IS DISTINCT FROM 'object' OR context IS DISTINCT FROM quote->'context'
    OR NOT COALESCE(mode IN ('one_time', 'subscription'), false)
    OR NOT COALESCE(context->'pricingPolicy' @> '{"offerPolicyVersion":"commerce.offer-policy.v1","promotionEngineVersion":"promotion-engine.v1"}'
      OR context->'pricingPolicy' @> '{"offerPolicyVersion":"commerce.offer-policy.v2","promotionEngineVersion":"promotion-engine.v2"}', false)
    OR context ? 'renewalOperationId'
    OR o.currency_code IS NULL OR quote->>'currency' IS DISTINCT FROM o.currency_code
    OR draft->>'currency' IS DISTINCT FROM o.currency_code
    OR jsonb_typeof(draft->'lines') IS DISTINCT FROM 'array' OR draft->'lines' IS DISTINCT FROM quote->'lines'
    OR jsonb_typeof(draft->'discounts') IS DISTINCT FROM 'array' OR draft->'discounts' IS DISTINCT FROM quote->'discounts'
    OR NOT COALESCE(o.total_amount_minor BETWEEN 1 AND 2147483647, false) THEN RETURN false; END IF;

  SELECT idempotency_key, request_fingerprint, response_payload, created_at, count(*) OVER() AS copies
  INTO receipt FROM public.commerce_order_draft_receipts
  WHERE order_id = o.id AND invalidated_at IS NULL LIMIT 1;
  IF NOT FOUND OR receipt.copies <> 1 OR receipt.created_at IS DISTINCT FROM o.created_at
    OR receipt.idempotency_key LIKE 'checkout-recovery-recreate:%'
    OR (o.catalog_receipt_key IS NOT NULL AND o.catalog_receipt_key <> receipt.idempotency_key)
    OR receipt.request_fingerprint IS DISTINCT FROM md5(snapshot::text || '|' || draft::text || '|' || COALESCE(o.client_id::text, ''))
    OR receipt.response_payload IS DISTINCT FROM jsonb_build_object('contractVersion','commerce.v0',
      'orderDraft',jsonb_build_object('orderId','order_' || o.id::text, 'status','draft', 'paymentStatus','not_started',
        'idempotencyKey',receipt.idempotency_key, 'quoteSnapshot',snapshot, 'replayed',false))
    OR NOT public.catalog_admission_submit_valid(submit, o.client_id, receipt.idempotency_key) THEN RETURN false; END IF;
  direct_subscription := mode = 'subscription' AND NOT context ? 'acquisitionTerms';
  -- The selection review is frozen by the trusted checkout after verification.
  -- Reuse the draft validator without consulting current bundle prices.
  IF mode = 'one_time' THEN
    IF context ? 'subscriptionAcceptanceDigest' OR o.subscription_cycle_id IS NOT NULL
      OR context ?| ARRAY['acquisitionTerms','starterPack','starterRenewalTerms','renewalTerms'] THEN RETURN false; END IF;
    IF context ?| ARRAY['purchaseSelection','bundleAllocations','bundleSelection','selectionAcceptanceDigest'] THEN
      IF context#>>'{pricingPolicy,promotionEngineVersion}' IS DISTINCT FROM 'promotion-engine.v2'
        OR draft->'taxIncluded' IS DISTINCT FROM 'true'::jsonb
        OR jsonb_typeof(submit->'acceptanceTokenDigest') IS DISTINCT FROM 'string'
        OR jsonb_typeof(submit->'submitDigest') IS DISTINCT FROM 'string'
      THEN RETURN false; END IF;
      BEGIN
        -- Match the host's original submit and preserve absent versus null selection fields.
        SELECT jsonb_build_array('selection-acceptance.v1', submit - 'legacyReviewEvidence', jsonb_object_agg(key,value))
        INTO review FROM jsonb_each(context) WHERE key IN ('purchaseSelection','bundleSelection','bundleAllocations');
        canonical_review := public.catalog_publication_canonical(review,0);
        IF canonical_review::jsonb IS DISTINCT FROM review
          OR context->'selectionAcceptanceDigest' IS DISTINCT FROM
            to_jsonb(encode(sha256(convert_to(canonical_review,'UTF8')), 'hex'))
        THEN RETURN false; END IF;
        IF public.commerce_checkout_purchase_selection_v2(snapshot,draft) IS NULL THEN RETURN false; END IF;
      EXCEPTION WHEN data_exception OR check_violation THEN RETURN false;
      END;
    ELSIF submit->'acceptanceTokenDigest' IS DISTINCT FROM 'null'::jsonb THEN RETURN false;
    END IF;
  END IF;

  IF NOT (SELECT count(*) = 1 AND bool_and(e.idempotency_key IS NOT DISTINCT FROM receipt.idempotency_key
    AND e.created_at = o.created_at
    AND (e.metadata->>'boundary') IS NOT DISTINCT FROM 'commerce_create_order_draft_with_outbox'
    AND ((NOT direct_subscription AND (mode <> 'one_time' OR NOT context ? 'purchaseSelection'))
      OR e.payload IS NOT DISTINCT FROM jsonb_build_object('orderId','order_' || o.id::text,'orderUuid',o.id,
        'quoteSnapshot',snapshot,'orderDraftSnapshot',draft)
      OR (e.payload = '{}'::jsonb AND e.status IN ('processed','discarded')
        AND e.metadata->>'retentionCompactedBy' = 'commerce_outbox_compact_terminal'
        AND e.metadata->>'retentionCompactedStatus' = e.status::text
        AND e.metadata->>'retentionCompactedAt' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]{1,6})?(Z|[+-][0-9]{2}:[0-9]{2})$'
        AND isfinite(public.commerce_checkout_recovery_try_timestamptz(e.metadata->>'retentionCompactedAt')))) IS TRUE)
    FROM public.outbox_events e
    WHERE e.aggregate_type = 'commerce_order' AND e.aggregate_id = o.id AND e.event_type = 'commerce.order_draft.created')
  THEN RETURN false; END IF;

  IF mode = 'subscription' THEN
    IF context#>>'{pricingPolicy,promotionEngineVersion}' IS DISTINCT FROM 'promotion-engine.v2'
      OR context->>'acquisitionCapability' IS DISTINCT FROM 'subscription-acquisition.v1'
    THEN RETURN false; END IF;
    IF direct_subscription THEN
      -- A plain checkout has no promotion token. The host freezes the disclosure
      -- it verified, including the schedule and legal revisions, with this submit.
      disclosure := context->'termsDisclosure';
      IF p_acquisition IS NOT NULL OR p_claims IS DISTINCT FROM '[]'::jsonb
        OR draft->'discounts' IS DISTINCT FROM '[]'::jsonb OR draft->'taxIncluded' IS DISTINCT FROM 'true'::jsonb
        OR context->'promoCodes' IS DISTINCT FROM '[]'::jsonb
        OR context ?| ARRAY['starterPack','starterRenewalTerms','renewalTerms','purchaseSelection','bundleSelection',
          'bundleAllocations','selectionAcceptanceDigest','renewalGroups','recurringBindings','recurringReview']
        OR submit->'acceptanceTokenDigest' IS DISTINCT FROM 'null'::jsonb
        OR jsonb_typeof(submit->'submitDigest') IS DISTINCT FROM 'string'
        OR NOT COALESCE(context->>'renewalScheduleRevision' ~ '^[0-9a-f]{64}$', false)
        OR NULLIF(btrim(context->>'renewalLegalRevision'),'') IS NULL
        OR disclosure->>'disclosureVersion' IS DISTINCT FROM
          'rosca-arl-v1:' || (context->>'renewalScheduleRevision') || ':' || (context->>'renewalLegalRevision')
        OR disclosure->>'pricingMode' IS DISTINCT FROM 'gross_fixed'
      THEN RETURN false; END IF;
      BEGIN
        review := jsonb_build_array('subscription-acceptance.v1', submit - 'legacyReviewEvidence',
          context - 'subscriptionAcceptanceDigest');
        canonical_review := public.catalog_publication_canonical(review,0);
        IF canonical_review::jsonb IS DISTINCT FROM review
          OR context->'subscriptionAcceptanceDigest' IS DISTINCT FROM
            to_jsonb(encode(sha256(convert_to(canonical_review,'UTF8')), 'hex'))
        THEN RETURN false; END IF;
      EXCEPTION WHEN data_exception OR check_violation THEN RETURN false;
      END;
    ELSIF context ? 'subscriptionAcceptanceDigest'
      OR NOT COALESCE(submit->>'acceptanceTokenDigest' ~ '^[0-9a-f]{64}$', false)
      OR p_acquisition->>'kind' IS DISTINCT FROM 'v2_standalone'
      OR context->'acquisitionTerms' IS DISTINCT FROM
        (p_acquisition - ARRAY['kind','legacyPairCount','standaloneCount','nextBoundaryAt'])
    THEN RETURN false; END IF;
  END IF;

  BEGIN
    money := public.catalog_price_setup_order_inputs(o.id);
  EXCEPTION WHEN SQLSTATE '55000' THEN
    IF SQLERRM <> 'catalog_price_setup_native_order_domain_unverified' THEN RAISE; END IF;
    RETURN false;
  END;
  IF NOT public.catalog_price_setup_frozen_order_money_matches(money, draft->'totals', o.currency_code)
    OR NOT public.catalog_price_setup_frozen_order_money_matches(money, quote, o.currency_code)
    OR draft->'taxIncluded' IS DISTINCT FROM quote->'taxIncluded'
    OR draft#>'{totals,netTotal}' IS DISTINCT FROM quote->'netTotal'
    OR draft#>'{totals,taxTotal}' IS DISTINCT FROM quote->'taxTotal'
  THEN RETURN false; END IF;

  -- Validate JSON amounts before arithmetic or typed expansion.
  IF EXISTS (SELECT 1 FROM jsonb_array_elements(draft->'lines') l(line)
    CROSS JOIN LATERAL (VALUES (line->'quantity', 1),
      (line#>'{unitPriceGross,amountMinor}', 0), (line#>'{lineSubtotalGross,amountMinor}', 0)
    ) AS field(value, minimum)
    WHERE NOT COALESCE(CASE WHEN jsonb_typeof(value) = 'number'
      THEN value::numeric BETWEEN minimum AND 2147483647 AND trunc(value::numeric) = value::numeric END, false)
      OR jsonb_typeof(line->'sku') IS DISTINCT FROM 'string' OR line->>'sku' = ''
      OR line#>>'{unitPriceGross,currency}' IS DISTINCT FROM o.currency_code
      OR line#>>'{lineSubtotalGross,currency}' IS DISTINCT FROM o.currency_code)
    OR EXISTS (SELECT 1 FROM jsonb_array_elements(draft->'discounts') d(discount)
      WHERE jsonb_typeof(discount->'promotionId') IS DISTINCT FROM 'string' OR discount->>'promotionId' = ''
        OR NOT COALESCE(discount->>'appliesTo' IN ('order_total','shipping'), false)
        OR NOT COALESCE(CASE WHEN jsonb_typeof(discount->'amountOffMinor') = 'number'
          THEN (discount->'amountOffMinor')::numeric BETWEEN 1 AND 2147483647
            AND trunc((discount->'amountOffMinor')::numeric) = (discount->'amountOffMinor')::numeric END, false))
  THEN RETURN false; END IF;
  IF EXISTS (SELECT 1 FROM jsonb_array_elements(draft->'discounts') d
    GROUP BY d->>'promotionId' HAVING count(*) <> 1) THEN RETURN false; END IF;

  SELECT sum((line#>'{lineSubtotalGross,amountMinor}')::numeric) INTO subtotal
  FROM jsonb_array_elements(draft->'lines') l(line);
  SELECT COALESCE(sum((d->'amountOffMinor')::numeric) FILTER (WHERE d->>'appliesTo' = 'order_total'), 0),
    COALESCE(sum((d->'amountOffMinor')::numeric) FILTER (WHERE d->>'appliesTo' = 'shipping'), 0)
  INTO product_discount, shipping_discount FROM jsonb_array_elements(draft->'discounts') d;
  shipping := (money->>'shipping')::bigint;
  IF to_jsonb(subtotal) IS DISTINCT FROM money->'subtotal'
    OR to_jsonb(product_discount) IS DISTINCT FROM money->'discount'
    OR to_jsonb(shipping_discount) IS DISTINCT FROM money->'shippingDiscount'
    OR subtotal - product_discount + shipping - shipping_discount <> o.total_amount_minor
  THEN RETURN false; END IF;

  shipping_terms := context->'shippingTerms';
  IF shipping_terms IS NOT NULL THEN
    IF jsonb_typeof(shipping_terms) IS DISTINCT FROM 'object'
      OR shipping_terms - ARRAY['version','currency','flatMinor','freeThresholdMinor'] <> '{}'::jsonb
      OR shipping_terms->>'version' IS DISTINCT FROM 'shipping-threshold.v1'
      OR shipping_terms->>'currency' IS DISTINCT FROM o.currency_code
      OR EXISTS (SELECT 1 FROM (VALUES (shipping_terms->'flatMinor'), (shipping_terms->'freeThresholdMinor')) field(value)
        WHERE NOT COALESCE(CASE WHEN jsonb_typeof(value) = 'number'
          THEN value::numeric BETWEEN 0 AND 2147483647 AND trunc(value::numeric) = value::numeric END, false))
    THEN RETURN false; END IF;
    -- Shipping is computed after non-shipping discounts.
    IF shipping <> (CASE WHEN subtotal - product_discount >= (shipping_terms->'freeThresholdMinor')::numeric
      THEN 0 ELSE (shipping_terms->'flatMinor')::numeric END) THEN RETURN false; END IF;
  END IF;

  allocation_fingerprint := encode(sha256(convert_to(draft::text || '|effective-line-allocation.v1','UTF8')), 'hex');
  IF EXISTS (
    WITH expected AS (
      SELECT ordinal, line->>'sku' AS sku, (line->'quantity')::numeric AS quantity,
        (line#>'{unitPriceGross,amountMinor}')::numeric AS unit_price,
        (line#>'{lineSubtotalGross,amountMinor}')::numeric AS gross
      FROM jsonb_array_elements(draft->'lines') WITH ORDINALITY AS l(line, ordinal)
    ), stored AS (
      SELECT COALESCE(i.source_line_ordinal, i.line_ordinal) AS ordinal, sku.sku,
        sum(i.quantity) AS quantity, COALESCE(i.catalog_unit_amount_minor, i.unit_amount_minor) AS unit_price,
        sum(COALESCE(i.catalog_line_amount_minor, i.line_amount_minor)) AS gross,
        bool_and(CASE WHEN product_discount = 0 THEN
          (i.source_line_ordinal, i.catalog_unit_amount_minor, i.catalog_line_amount_minor,
            i.promotion_discount_allocated_minor, i.promotion_allocation_fingerprint) IS NULL
          ELSE i.promotion_allocation_fingerprint IS NOT DISTINCT FROM allocation_fingerprint END) AS allocation_valid
      FROM public.commerce_order_items i LEFT JOIN public.catalog_skus sku ON sku.id = i.sku_id
      WHERE i.order_id = o.id GROUP BY 1, 2, 4
    )
    SELECT 1 FROM expected e FULL JOIN stored s USING (ordinal, sku, unit_price)
    WHERE (e.quantity, e.gross) IS DISTINCT FROM (s.quantity, s.gross)
      OR e.gross <> e.unit_price * e.quantity OR s.allocation_valid IS DISTINCT FROM true
  ) THEN RETURN false; END IF;

  IF (SELECT count(*) FROM public.commerce_order_adjustments WHERE order_id = o.id)
      <> jsonb_array_length(draft->'discounts') + (CASE WHEN shipping > 0 THEN 1 ELSE 0 END)
    OR (shipping > 0 AND NOT EXISTS (SELECT 1 FROM public.commerce_order_adjustments
      WHERE order_id = o.id AND kind = 'shipping_charge' AND scope = 'shipping' AND amount_minor = shipping
        AND promotion_id IS NULL AND definition_fingerprint IS NULL))
    OR jsonb_array_length(p_claims) IS DISTINCT FROM jsonb_array_length(draft->'discounts')
  THEN RETURN false; END IF;

  IF EXISTS (
    SELECT 1 FROM jsonb_array_elements(draft->'discounts') d
    LEFT JOIN public.commerce_order_adjustments a ON a.order_id = o.id AND a.kind = 'promotion_discount'
      AND a.promotion_id = d->>'promotionId' AND a.scope = d->>'appliesTo'
      AND a.amount_minor = (d->'amountOffMinor')::numeric AND a.definition_fingerprint ~ '^[0-9a-f]{64}$'
    LEFT JOIN jsonb_to_recordset(p_claims) c(adjustment_id uuid, order_id uuid, client_id uuid, promotion_id text,
      definition_fingerprint text, amount_off_minor bigint, status text, reserved_at timestamptz, redeemed_at timestamptz,
      released_at timestamptz, release_reason text, event_count bigint, reserved_count bigint, redeemed_count bigint)
      ON c.adjustment_id = a.id
    WHERE a.id IS NULL OR (c.order_id, c.client_id, c.promotion_id, c.definition_fingerprint, c.amount_off_minor,
      c.status, c.reserved_at, c.redeemed_at, c.event_count, c.reserved_count, c.redeemed_count)
      IS DISTINCT FROM (o.id, o.client_id, a.promotion_id, a.definition_fingerprint, a.amount_minor,
      'redeemed'::text, o.created_at, o.paid_at, 2::bigint, 1::bigint, 1::bigint)
      OR c.released_at IS NOT NULL OR c.release_reason IS NOT NULL
  ) THEN RETURN false; END IF;

  SELECT id, channel_key, external_ref, settled_at, amount_minor, currency_code INTO intent
  FROM public.commerce_settlement_intents WHERE order_id = o.id AND status = 'settled';
  IF NOT FOUND OR (intent.settled_at, intent.amount_minor, intent.currency_code)
    IS DISTINCT FROM (o.paid_at, o.total_amount_minor, o.currency_code) THEN RETURN false; END IF;
  IF intent.channel_key <> 'sandbox' THEN
    RETURN COALESCE(mode = 'one_time' AND draft->'taxIncluded' = 'true'::jsonb
      AND NOT context ? 'paymentScope'
      AND public.catalog_price_setup_provider_capture_verified(o.id), false);
  END IF;
  IF o.status = 'refunded' THEN RETURN false; END IF;
  SELECT id, idempotency_key, payload, occurred_at, count(*) OVER() AS copies INTO settlement
  FROM public.commerce_settlement_transitions WHERE intent_id = intent.id AND to_status = 'settled' AND outcome = 'succeeded'
  LIMIT 1;
  IF NOT FOUND OR settlement.copies <> 1 OR settlement.occurred_at IS DISTINCT FROM o.paid_at THEN RETURN false; END IF;

  SELECT a.id AS attempt_id, e.id AS observation_id, e.created_at,
    a.authorization_ref, a.unattended_charge_authorized_at, a.payer_account_ref, a.method_ref, a.method_evidence_ref
  INTO capture
  FROM public.payment_simulator_attempts a
  JOIN public.payment_simulator_observations e ON e.id = a.last_observation_id AND e.attempt_id = a.id
  WHERE a.settlement_intent_id = intent.id AND a.is_active AND a.state = 'captured'
    AND e.outcome = 'captured' AND e.occurred_at = o.paid_at
    AND settlement.idempotency_key = 'sandbox:ingest:' || e.id::text || ':settlement';
  IF NOT FOUND THEN RETURN false; END IF;

  -- Earlier indeterminate observations can share the terminal transition.
  -- The transition identifies the only primary capture.
  IF NOT (
    SELECT count(*) FILTER (WHERE t.id::text = settlement.payload->>'paymentTruthEventId') = 1
      AND bool_and(COALESCE(
        (t.settlement_intent_id, t.settlement_transition_id, t.state, t.outcome, t.amount_minor, t.currency_code, t.settled_at)
          = (intent.id, settlement.id, 'settled'::text, 'captured'::text, intent.amount_minor, intent.currency_code, intent.settled_at)
        AND t.review_required_at IS NULL
        AND t.source_event_id = 'sandbox:' || e.id::text
        AND t.ingest_idempotency_key = 'sandbox:ingest:' || e.id::text
        AND t.occurred_at = e.occurred_at
        AND t.source_evidence - 'observedAt' = jsonb_build_object('sourceKind','accepted_event', 'sourceReference',e.id,
          'observedStatus',e.outcome, 'payloadFingerprint',e.event_fingerprint, 'attemptRef',capture.attempt_id)
        AND CASE WHEN t.source_evidence->>'observedAt' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]+)?(Z|[+-][0-9]{2}:[0-9]{2})$'
          AND pg_input_is_valid(t.source_evidence->>'observedAt', 'timestamptz')
          THEN (t.source_evidence->>'observedAt')::timestamptz = e.occurred_at END
        -- The truth rail hashes the normalized event, including the observation
        -- fingerprint. A co-settled row keeps the hash of its original outcome.
        AND t.event_fingerprint = encode(sha256(convert_to(format(
          '{"amountMinor":%s,"currency":%s,"evidence":{"attemptRef":%s,"observedAt":%s,"observedStatus":%s,"payloadFingerprint":%s,"sourceKind":"accepted_event","sourceReference":%s},"failure":null,"occurredAt":%s,"outcome":%s,"settlementIntentId":%s,"sourceEventId":%s}',
          t.amount_minor, to_json(t.currency_code), to_json(capture.attempt_id), t.source_evidence->'observedAt',
          to_json(e.outcome), to_json(e.event_fingerprint), to_json(e.id), t.source_evidence->'observedAt',
          to_json(e.outcome), to_json(intent.id), to_json(t.source_event_id)), 'UTF8')), 'hex')
        AND CASE WHEN t.id::text = settlement.payload->>'paymentTruthEventId' THEN
          e.id = capture.observation_id AND t.source_evidence = settlement.payload->'sourceEvidence'
        ELSE e.outcome = 'indeterminate' AND e.created_at <= capture.created_at
          AND e.occurred_at <= intent.settled_at END, false))
    FROM jsonb_to_recordset(p_truth) AS t(id uuid, source_event_id text, event_fingerprint text,
      ingest_idempotency_key text, settlement_intent_id uuid, settlement_transition_id uuid, state text, outcome text,
      amount_minor bigint, currency_code text, source_evidence jsonb, review_required_at timestamptz,
      occurred_at timestamptz, settled_at timestamptz)
    LEFT JOIN public.payment_simulator_observations e
      ON e.attempt_id = capture.attempt_id AND e.id = CASE
        WHEN pg_input_is_valid(t.source_evidence->>'sourceReference', 'uuid') THEN (t.source_evidence->>'sourceReference')::uuid END
    WHERE t.id::text = settlement.payload->>'paymentTruthEventId' OR t.outcome = 'captured'
      OR t.settlement_transition_id = settlement.id OR t.review_required_at IS NOT NULL
  ) THEN RETURN false; END IF;

  IF direct_subscription THEN
    -- Use the immutable registration, never the editable live subscription.
    RETURN EXISTS (SELECT 1 FROM public.subscription_activations a
      JOIN public.subscription_cycles c ON c.id = o.subscription_cycle_id AND c.subscription_id = a.subscription_id
      JOIN public.subscription_terms_acceptances t ON t.order_id = o.id AND t.subscription_id = a.subscription_id
      JOIN public.subscription_renewal_attachments r ON r.order_id = o.id AND r.subscription_id = a.subscription_id
      WHERE a.order_id = o.id AND a.client_id = o.client_id AND a.state = 'active' AND a.activated_at = intent.settled_at
        AND a.payment_fingerprint = encode(sha256(convert_to(COALESCE(intent.external_ref, intent.id::text), 'UTF8')), 'hex')
        AND to_jsonb(a.cadence_days) = context->'cadenceDays' AND c.status = 'paid' AND c.scheduled_at = o.paid_at
        AND t.client_id = o.client_id AND t.pricing_mode = 'gross_fixed'
        AND t.disclosure_version = disclosure->>'disclosureVersion' AND t.rendered_disclosure = disclosure->>'renderedDisclosure'
        AND isfinite(t.accepted_at) AND t.accepted_at <= o.paid_at
        AND t.accepted_at = public.commerce_checkout_recovery_try_timestamptz(disclosure->>'acceptedAt')
        AND isfinite(r.completed_at)
        AND r.purchase_facts->'authorizationRef' = to_jsonb(capture.authorization_ref)
        AND r.purchase_facts->'payerAccountRef' = COALESCE(to_jsonb(capture.payer_account_ref), 'null'::jsonb)
        AND r.purchase_facts->'methodRef' = to_jsonb(capture.method_ref)
        AND r.purchase_facts->'methodEvidenceRef' = to_jsonb(capture.method_evidence_ref)
        AND r.purchase_facts->>'unattendedChargeAuthorizedAt' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]{1,6})?(Z|[+-][0-9]{2}:[0-9]{2})$'
        AND public.commerce_checkout_recovery_try_timestamptz(r.purchase_facts->>'unattendedChargeAuthorizedAt')
          = capture.unattended_charge_authorized_at
        AND r.purchase_facts @> jsonb_build_object('settlementChannelKey','sandbox','acquisitionRef',null,
          'currency',o.currency_code,'cadenceDays',a.cadence_days,'shippingAmountMinor',shipping)
        AND r.purchase_facts->'renewalTerms' = jsonb_strip_nulls(jsonb_build_object(
          'version','native.renewal-terms.v1','shippingTerms',shipping_terms))
        AND r.purchase_facts->'lines' = (SELECT jsonb_agg(jsonb_build_object('lineOrdinal',ordinal,
          'sku',line->'sku','quantity',line->'quantity','unitAmountMinor',line#>'{unitPriceGross,amountMinor}') ORDER BY ordinal)
          FROM jsonb_array_elements(draft->'lines') WITH ORDINALITY AS l(line,ordinal)));
  END IF;
  IF mode = 'subscription' THEN
    RETURN EXISTS (SELECT 1 FROM public.subscription_activations a
      JOIN public.subscription_cycles cycle ON cycle.id = o.subscription_cycle_id AND cycle.subscription_id = a.subscription_id
      WHERE a.order_id = o.id AND a.client_id = o.client_id AND a.state = 'active' AND a.activated_at = intent.settled_at)
      AND (SELECT count(*) = 1 FROM jsonb_to_recordset(p_claims) c(promotion_id text, definition_fingerprint text)
        JOIN public.commerce_promotion_definitions p USING (promotion_id, definition_fingerprint)
        WHERE p.promotion_id = p_acquisition->>'sourcePromotionId');
  END IF;
  RETURN true;
END;
$$;
