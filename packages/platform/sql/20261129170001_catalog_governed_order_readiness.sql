CREATE FUNCTION public.catalog_price_setup_governed_order_verified(p_order_id uuid, p_claims jsonb, p_truth jsonb) RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  o public.commerce_orders%ROWTYPE;
  receipt public.commerce_order_draft_receipts%ROWTYPE;
  origin jsonb; admission jsonb; snapshot jsonb; quote jsonb; draft jsonb; context jsonb; submit jsonb; money jsonb;
  intent record; settlement record; capture record;
BEGIN
  IF p_claims IS DISTINCT FROM '[]'::jsonb THEN RETURN false; END IF; -- check G0-claims
  IF jsonb_typeof(p_truth) IS DISTINCT FROM 'array' THEN RETURN false; END IF; -- check G0-array
  IF EXISTS (
    SELECT 1 FROM jsonb_array_elements(p_truth) AS rows(v)
    WHERE CASE WHEN jsonb_typeof(v) = 'object' THEN v - ARRAY[
      'id','source_event_id','event_fingerprint','ingest_idempotency_key','settlement_intent_id','settlement_transition_id',
      'state','outcome','amount_minor','currency_code','source_evidence','review_required_at','occurred_at','settled_at'
    ] <> '{}'::jsonb ELSE true END
  ) THEN RETURN false; END IF; -- check G0-object
  IF EXISTS (
    SELECT 1 FROM jsonb_array_elements(p_truth) AS rows(v)
    WHERE NOT COALESCE(jsonb_typeof(v->'amount_minor') = 'number' AND pg_input_is_valid(v->>'amount_minor','bigint'),false)
      OR EXISTS (
        SELECT 1 FROM jsonb_each(v) AS field(k, value)
        WHERE k <> 'amount_minor' AND value <> 'null'::jsonb
          AND NOT COALESCE(CASE
            WHEN k = 'source_evidence' THEN jsonb_typeof(value) = 'object'
            WHEN jsonb_typeof(value) <> 'string' THEN false
            WHEN k IN ('id','settlement_intent_id','settlement_transition_id') THEN pg_input_is_valid(value#>>'{}','uuid')
            WHEN k IN ('review_required_at','occurred_at','settled_at') THEN
              CASE WHEN pg_input_is_valid(value#>>'{}','timestamptz') THEN isfinite((value#>>'{}')::timestamptz) END
            ELSE true END,false)
      )
  ) THEN RETURN false; END IF; -- check G0-types

  SELECT * INTO o FROM public.commerce_orders WHERE id = p_order_id;
  IF NOT FOUND OR NOT COALESCE(jsonb_typeof(o.catalog_acceptance) = 'object'
    AND o.status IN ('paid','fulfillment_pending','fulfilled') AND isfinite(o.created_at) AND isfinite(o.paid_at)
    AND o.currency_code IS NOT NULL AND o.total_amount_minor BETWEEN 1 AND 2147483647
    AND o.subscription_cycle_id IS NULL AND o.renewal_operation_id IS NULL AND o.recreated_from_order_id IS NULL
    AND o.recovery_root_order_id IS NULL AND NOT o.metadata ? 'renewalOperationId',false)
  THEN RETURN false; END IF; -- check G1

  origin := o.metadata->'catalogAdmissionOwnerOrigin';
  IF jsonb_typeof(origin) IS DISTINCT FROM 'object' THEN RETURN false; END IF; -- check G2-object
  IF NOT COALESCE(origin - ARRAY['schemaVersion','orderId','receiptKey','nativeFingerprint','ownerQuoteDigest'] = '{}'::jsonb
    AND origin->'schemaVersion' = '1'::jsonb AND origin->'orderId' = to_jsonb(o.id::text)
    AND origin->'receiptKey' = to_jsonb(o.catalog_receipt_key)
    AND jsonb_typeof(origin->'nativeFingerprint') = 'string' AND origin->>'nativeFingerprint' ~ '^[0-9a-f]{32}$'
    AND jsonb_typeof(origin->'ownerQuoteDigest') = 'string' AND origin->>'ownerQuoteDigest' ~ '^[0-9a-f]{64}$',false)
  THEN RETURN false; END IF; -- check G2-fields

  IF NOT COALESCE(o.catalog_acceptance->'schemaVersion' = '2'::jsonb
    AND o.catalog_acceptance - ARRAY['schemaVersion','lines','admission'] = '{}'::jsonb
    AND jsonb_typeof(o.catalog_acceptance->'lines') = 'array',false)
  THEN RETURN false; END IF; -- check G3-acceptance
  admission := o.catalog_acceptance->'admission';
  IF NOT COALESCE(jsonb_typeof(admission) = 'object'
    AND NOT admission ?| ARRAY['offer','graduation','acceptanceTokenDigest','legacyReviewEvidence','quoteRef'],false)
  THEN RETURN false; END IF; -- check G3-shape
  IF NOT COALESCE(public.catalog_admission_evidence_valid(admission)
    AND admission->'quoteDigest' = origin->'ownerQuoteDigest',false)
  THEN RETURN false; END IF; -- check G3-evidence
  IF EXISTS (SELECT 1 FROM jsonb_array_elements(admission->'lineBindings') b
    WHERE (b->'mode',b->'role',b->'source') IS DISTINCT FROM ('"one_time"'::jsonb,'"core"'::jsonb,'"fresh"'::jsonb))
  THEN RETURN false; END IF; -- check G3-mode
  IF jsonb_array_length(admission->'lineBindings') <> jsonb_array_length(o.catalog_acceptance->'lines')
  THEN RETURN false; END IF; -- check G3-length
  IF EXISTS (
    SELECT 1 FROM (
      SELECT b AS line, true AS binding FROM jsonb_array_elements(admission->'lineBindings') b
      UNION ALL SELECT r, false FROM jsonb_array_elements(o.catalog_acceptance->'lines') r
    ) roster
    GROUP BY line->'skuId',line->'skuCode',line->'skuRevisionId'
    HAVING count(*) FILTER (WHERE binding) <> 1 OR count(*) FILTER (WHERE NOT binding) <> 1
  ) THEN RETURN false; END IF; -- check G3-roster

  snapshot := o.metadata->'quoteSnapshot'; quote := snapshot->'quote';
  draft := o.metadata->'orderDraftSnapshot'; context := quote->'context'; submit := o.metadata->'catalogAdmissionSubmit';
  IF NOT COALESCE(jsonb_typeof(context) = 'object' AND context = draft->'context'
    AND context->'mode' = '"one_time"'::jsonb AND COALESCE(context->'cadenceDays','null'::jsonb) = 'null'::jsonb
    AND NOT context ?| ARRAY['acquisitionTerms','starterPack','starterRenewalTerms','renewalTerms','offerVersion','renewalOperationId'],false)
  THEN RETURN false; END IF; -- check G4-context
  IF NOT COALESCE(context->'pricingPolicy' @> '{"offerPolicyVersion":"commerce.offer-policy.v1","promotionEngineVersion":"promotion-engine.v1"}'
    OR context->'pricingPolicy' @> '{"offerPolicyVersion":"commerce.offer-policy.v2","promotionEngineVersion":"promotion-engine.v2"}',false)
  THEN RETURN false; END IF; -- check G4-pair
  IF NOT COALESCE(quote->>'currency' = o.currency_code AND draft->>'currency' = o.currency_code
    AND public.catalog_admission_submit_valid(submit,o.client_id,o.catalog_receipt_key)
    AND submit->'acceptanceTokenDigest' = 'null'::jsonb,false)
  THEN RETURN false; END IF; -- check G4-submit
  SELECT * INTO receipt FROM public.commerce_order_draft_receipts WHERE order_id = o.id;
  IF NOT FOUND OR NOT COALESCE(receipt.invalidated_at IS NULL AND receipt.idempotency_key = o.catalog_receipt_key
    AND receipt.created_at = o.created_at AND receipt.idempotency_key NOT LIKE 'checkout-recovery-recreate:%',false)
  THEN RETURN false; END IF; -- check G4-receipt
  IF NOT COALESCE(receipt.request_fingerprint = origin->>'nativeFingerprint'
    AND receipt.request_fingerprint = md5(snapshot::text || '|' || draft::text || '|' || COALESCE(o.client_id::text,''))
    AND receipt.response_payload = jsonb_build_object('contractVersion','commerce.v0','orderDraft',
      jsonb_build_object('orderId','order_'||o.id::text,'status','draft','paymentStatus','not_started',
        'idempotencyKey',receipt.idempotency_key,'quoteSnapshot',snapshot,'replayed',false)),false)
  THEN RETURN false; END IF; -- check G4-fingerprint
  IF (quote->'discounts',draft->'discounts') IS DISTINCT FROM ('[]'::jsonb,'[]'::jsonb)
    OR EXISTS (SELECT 1 FROM public.commerce_order_adjustments WHERE order_id = o.id AND kind <> 'shipping_charge')
  THEN RETURN false; END IF; -- check G5

  BEGIN
    money := public.catalog_price_setup_order_inputs(o.id);
  EXCEPTION WHEN SQLSTATE '55000' THEN
    IF SQLERRM <> 'catalog_price_setup_native_order_domain_unverified' THEN RAISE; END IF;
    money := NULL;
  END;
  IF NOT COALESCE(money IS NOT NULL
    AND public.catalog_price_setup_frozen_order_money_matches(money,draft->'totals',o.currency_code)
    AND public.catalog_price_setup_frozen_order_money_matches(money,quote,o.currency_code)
    AND draft->'taxIncluded' IS NOT DISTINCT FROM quote->'taxIncluded'
    AND draft#>'{totals,netTotal}' IS NOT DISTINCT FROM quote->'netTotal'
    AND draft#>'{totals,taxTotal}' IS NOT DISTINCT FROM quote->'taxTotal',false)
  THEN RETURN false; END IF; -- check G6

  SELECT id, settled_at, amount_minor, currency_code INTO intent
  FROM public.commerce_settlement_intents WHERE order_id = o.id AND channel_key = 'sandbox' AND status = 'settled';
  IF NOT FOUND OR (intent.settled_at, intent.amount_minor, intent.currency_code)
    IS DISTINCT FROM (o.paid_at, o.total_amount_minor, o.currency_code) THEN RETURN false; END IF; -- check G7-intent
  SELECT id, idempotency_key, payload, occurred_at, count(*) OVER() AS copies INTO settlement
  FROM public.commerce_settlement_transitions WHERE intent_id = intent.id AND to_status = 'settled' AND outcome = 'succeeded'
  LIMIT 1;
  IF NOT FOUND OR settlement.copies <> 1 OR settlement.occurred_at IS DISTINCT FROM o.paid_at THEN RETURN false; END IF; -- check G7-transition

  SELECT a.id AS attempt_id, e.id AS observation_id, e.created_at INTO capture
  FROM public.payment_simulator_attempts a
  JOIN public.payment_simulator_observations e ON e.id = a.last_observation_id AND e.attempt_id = a.id
  WHERE a.settlement_intent_id = intent.id AND a.is_active AND a.state = 'captured'
    AND e.outcome = 'captured' AND e.occurred_at = o.paid_at
    AND settlement.idempotency_key = 'sandbox:ingest:' || e.id::text || ':settlement';
  IF NOT FOUND THEN RETURN false; END IF; -- check G7-attempt

  -- Earlier indeterminate observations can share the terminal transition.
  -- The transition identifies the only primary capture.
  IF NOT COALESCE((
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
      OR t.settlement_transition_id = settlement.id OR t.review_required_at IS NOT NULL OR t.state = 'settled'
  ), false) THEN RETURN false; END IF; -- check G7-truth

  RETURN true;
END;
$$;
REVOKE ALL ON FUNCTION public.catalog_price_setup_governed_order_verified(uuid,jsonb,jsonb) FROM PUBLIC;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='anon') THEN EXECUTE 'REVOKE ALL ON FUNCTION public.catalog_price_setup_governed_order_verified(uuid,jsonb,jsonb) FROM anon;'; END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='authenticated') THEN EXECUTE 'REVOKE ALL ON FUNCTION public.catalog_price_setup_governed_order_verified(uuid,jsonb,jsonb) FROM authenticated;'; END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='service_role') THEN EXECUTE 'REVOKE ALL ON FUNCTION public.catalog_price_setup_governed_order_verified(uuid,jsonb,jsonb) FROM service_role;'; END IF; END; $$;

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
    IF public.catalog_price_setup_order_protection_verified(o.id, o.claims, o.truth, acquisition) THEN CONTINUE; END IF;
    IF (CASE WHEN COALESCE(jsonb_typeof(o.metadata) = 'object' AND o.metadata ? 'catalogAdmissionOwnerOrigin', false)
      THEN public.catalog_price_setup_governed_order_verified(o.id, o.claims, o.truth) ELSE false END) THEN CONTINUE; END IF;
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
