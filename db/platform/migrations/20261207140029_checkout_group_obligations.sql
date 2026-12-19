-- A renewal inherits its own initial purchase's scoped payment rail.
CREATE OR REPLACE FUNCTION public.commerce_checkout_payment_scope_v1(p_intent uuid)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT o.metadata#>'{quoteSnapshot,quote,context,paymentScope}'
    FROM public.commerce_settlement_intents i LEFT JOIN public.payment_provider_states ps ON ps.id=i.id
    JOIN public.commerce_orders o ON o.id=CASE WHEN ps.target_kind='subscription_cycle' THEN
      coalesce((SELECT a.order_id FROM public.subscription_activations a WHERE a.subscription_id=ps.subscription_id),
        (public.subscription_renewal_purchase_terms(ps.subscription_id)#>>'{purchaseGroup,orderId}')::uuid)
      ELSE i.order_id END
    WHERE i.id=p_intent AND o.metadata#>>'{quoteSnapshot,quote,context,paymentChannel}'=o.metadata#>>'{quoteSnapshot,quote,context,paymentScope,channelKey}'
      AND o.metadata#>'{quoteSnapshot,quote,context,purchaseSelection}' IS NOT NULL
$$;

CREATE OR REPLACE FUNCTION public.commerce_checkout_us_mixed_v1(p_draft jsonb,p_client uuid)
RETURNS void LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  ctx jsonb:=p_draft->'context';
  grouped boolean:=ctx ? 'renewalGroups';
  posting jsonb:=ctx->'taxPostingSnapshot';
  calculation uuid:=(ctx->>'taxCalculationId')::uuid;
  proof jsonb;
  sealed jsonb;
  pin jsonb;
  delivery jsonb;
  posted_lines jsonb;
  discount jsonb:=p_draft#>'{discounts,0}';
  extra jsonb;
  extra_prices uuid[];
  evaluated_at timestamptz;
  reduction jsonb;
  disclosure jsonb:=ctx->'termsDisclosure';
BEGIN
  IF calculation IS NULL OR p_client IS NULL OR (ctx->>'paymentChannel' IS DISTINCT FROM 'offline_card'
    AND NOT EXISTS (SELECT FROM public.payment_provider_profile(ctx->>'paymentChannel') profile
      WHERE profile.provider=ctx->>'paymentChannel' AND profile.refund_kind='cumulative-snapshot'
        AND profile.refund_event_money_original AND profile.requires_attempt_truth))
    OR ctx->>'pricingMode' IS DISTINCT FROM 'net_fixed' OR ctx->>'amountBasis' IS DISTINCT FROM 'exclusive'
    OR (grouped AND (ctx->>'paymentChannel'='offline_card' OR NOT (ctx ? 'paymentScope')
      OR jsonb_typeof(ctx->'renewalGroups') IS DISTINCT FROM 'array' OR discount IS NOT NULL
      OR EXISTS (SELECT FROM jsonb_array_elements(ctx#>'{purchaseSelection,lines}') item
        WHERE item->>'mode' IS DISTINCT FROM 'subscription')))
    OR (NOT grouped AND ctx ? 'bundleAllocations' AND EXISTS (
      SELECT FROM jsonb_array_elements(ctx#>'{purchaseSelection,lines}') item
      WHERE (item->>'mode'='subscription') IS DISTINCT FROM EXISTS (
        SELECT FROM jsonb_array_elements(ctx->'bundleAllocations') part WHERE part->'lineKey'=item->'lineKey')))
    OR (NOT grouped AND NOT coalesce(ctx#>'{purchaseSelection,lines}' @> '[{"mode":"one_time"},{"mode":"subscription"}]',false))
    OR p_draft->>'currency' IS DISTINCT FROM 'USD'
    OR disclosure->>'pricingMode' IS DISTINCT FROM 'net_fixed'
    OR nullif(btrim(disclosure->>'renderedDisclosure'),'') IS NULL
    OR nullif(btrim(disclosure->>'disclosureVersion'),'') IS NULL
    OR NOT coalesce(pg_input_is_valid(disclosure->>'acceptedAt','timestamptz'),false) THEN
    RAISE EXCEPTION 'commerce_order_draft_invalid_purchase_selection' USING ERRCODE='22023';
  END IF;

  -- Verify the terminal adapter money, erasure status and provider references
  -- through the existing tax owner before comparing the v0 projection.
  proof:=public.tax_calculation_read_posting_v1(calculation,ctx->>'quoteDigest');
  SELECT public.tax_calculation_terminal_v1(t)#>'{outcome,quote}',t.pin INTO sealed,pin
    FROM public.tax_calculations t JOIN public.clients c ON c.id=(t.identity->>'clientId')::uuid
    WHERE t.calculation_id=calculation AND (c.id=p_client OR c.acquisition_source='guest-quote');
  delivery:=sealed#>'{deliveryBuckets,0}';
  IF proof IS NULL OR sealed IS NULL OR proof->>'reportable' IS DISTINCT FROM 'true'
    OR proof#>>'{scope,mode}' IS DISTINCT FROM 'test'
    OR pin#>>'{request,input,market}' IS DISTINCT FROM 'US'
    OR NOT coalesce(pin#>'{composition,limits}' @> '{"mode":"test","methodKey":"card","currency":"USD"}',false)
    OR (CASE WHEN ctx->>'paymentChannel'<>'offline_card' THEN
      (ctx->'paymentScope') IS DISTINCT FROM jsonb_build_object(
        'installationRef',pin#>'{composition,limits,installationRef}','accountRef',pin#>'{composition,limits,accountRef}',
        'providerKey',ctx->>'paymentChannel','channelKey',ctx->>'paymentChannel','methodKey','card','currency','USD','mode','test')
      OR nullif(btrim(ctx#>>'{paymentScope,accountRef}'),'') IS NULL
      OR nullif(btrim(ctx#>>'{paymentScope,installationRef}'),'') IS NULL
      OR NOT ((pin#>'{composition,limits}') @> (ctx->'paymentScope'))
    ELSE ctx ? 'paymentScope' OR NOT (pin#>'{composition,limits}' @> '{"channelKey":"card_gateway","providerKey":"card_gateway"}')
    END)
    -- A proposed promotion may have lost to free shipping. Only the sealed
    -- winner can reduce the price, and only on a single loose extra.
    OR EXISTS (SELECT FROM jsonb_array_elements(sealed->'lines') l
      WHERE l->'preDiscountMinor' IS DISTINCT FROM l->'netMinor'
        AND (l->>'mode'<>'one_time' OR discount IS NULL))
    OR ctx->'shippingTerms' IS DISTINCT FROM (pin#>'{composition,planInput,baseline,delivery,0,threshold}') ||
      '{"version":"shipping-threshold.v1","currency":"USD"}'::jsonb
    OR NOT sealed @> '{"status":"final","currency":"USD","amountBasis":"exclusive","mode":"subscription",
      "cadence":{"kind":"fixed_days"},"feeLines":[]}'
    OR sealed#>'{cadence,days}' IS DISTINCT FROM ctx->'cadenceDays'
    OR (sealed#>>'{taxEvidence,expiresAt}')::timestamptz<=clock_timestamp()
    OR (ctx->'destination',ctx->'moneyDigest',ctx->'taxEvidenceDigest') IS DISTINCT FROM
      (sealed->'destination',sealed->'moneyDigest',sealed#>'{taxEvidence,evidenceDigest}')
    OR (p_draft#>'{totals,netTotal,amountMinor}',p_draft#>'{totals,taxTotal,amountMinor}',p_draft#>'{totals,totalGross,amountMinor}')
      IS DISTINCT FROM (sealed->'netTotal',sealed->'taxTotal',sealed->'payableMinor')
    OR jsonb_array_length(sealed->'deliveryBuckets')<>1 OR delivery->>'kind'<>'shipping'
    OR jsonb_array_length(delivery->'parts')<>1
    OR coalesce(p_draft#>'{totals,shippingGross,amountMinor}','0') IS DISTINCT FROM delivery#>'{parts,0,netMinor}'
    OR jsonb_array_length(sealed->'lines') IS DISTINCT FROM jsonb_array_length(p_draft->'lines')
    OR EXISTS (
      SELECT FROM jsonb_array_elements(sealed->'lines') WITH ORDINALITY AS priced(l,n)
      JOIN jsonb_array_elements(p_draft->'lines') WITH ORDINALITY AS projected(q,n) USING(n)
      JOIN jsonb_array_elements(ctx#>'{purchaseSelection,lines}') WITH ORDINALITY AS selected(s,n) USING(n)
      WHERE (l->'lineKey',l->'mode',l->'sku',l->'quantity',l->'sourceOrdinal') IS DISTINCT FROM
        (s->'lineKey',s->'mode',s->'sku',s->'quantity',to_jsonb(n))
        OR (q#>'{unitPriceGross,amountMinor}',q#>'{lineSubtotalGross,amountMinor}',q#>'{tax,vatAmount,amountMinor}',
            q#>'{tax,grossAmount,amountMinor}') IS DISTINCT FROM
           (l->'unitBasisMinor',l->'preDiscountMinor',l->'taxMinor',l->'lineTotalMinor')
        OR q#>'{tax,netAmount,amountMinor}' IS DISTINCT FROM l->'netMinor'
        OR q#>'{tax,netAmount,currency}' IS DISTINCT FROM sealed->'currency'
        OR NOT coalesce(q->'tax' @> '{"country":"US","included":false}',false)
    ) THEN
    RAISE EXCEPTION 'commerce_order_draft_tax_quote_mismatch' USING ERRCODE='22023';
  END IF;
  IF grouped THEN
    -- Bind every physical line's cadence, including secondary children, to the
    -- sealed quote. The 014 insert trigger checks coverage, amounts and boxes.
    IF pin#>'{composition,planInput,selected}' IS NOT NULL
      OR sealed#>>'{price,priceEvidenceRef}' IS DISTINCT FROM 'group-cadences:'||encode(sha256(convert_to(
        array_to_json(ARRAY(SELECT (g->>'cadenceDays')::integer
          FROM jsonb_array_elements(sealed->'lines') WITH ORDINALITY AS priced(l,n)
          JOIN jsonb_array_elements(ctx->'renewalGroups') g ON g->'lineKeys' ? (l->>'lineKey')
          ORDER BY n))::text,'UTF8')),'hex') THEN
      RAISE EXCEPTION 'commerce_order_draft_invalid_renewal_groups' USING ERRCODE='22023';
    END IF;
  ELSIF ctx ? 'bundleAllocations' OR discount IS NOT NULL OR pin#>'{composition,planInput,selected}' IS NOT NULL THEN
    -- Lock before resolving the winning tier so a new entry cannot race the order insert.
    IF NOT coalesce(pg_input_is_valid(sealed#>>'{price,priceListRef}','uuid'),false) THEN
      RAISE EXCEPTION 'commerce_order_draft_catalog_price_changed' USING ERRCODE='22023';
    END IF;
    PERFORM public.catalog_admission_lock_checkout_price((sealed#>>'{price,priceListRef}')::uuid,ARRAY(
      SELECT sku.id FROM public.catalog_skus sku JOIN jsonb_array_elements(sealed->'lines') l
        ON sku.sku=l->>'sku' WHERE l->>'mode'='one_time' ORDER BY sku.id FOR SHARE OF sku));
    evaluated_at:=clock_timestamp();
    SELECT array_agg(winner.id ORDER BY n) INTO extra_prices
    FROM jsonb_array_elements(sealed->'lines') WITH ORDINALITY AS priced(l,n)
    LEFT JOIN LATERAL (
      SELECT p.id,p.unit_price_minor,p.price_list_id FROM public.catalog_skus sku
      JOIN public.price_entries p ON p.variant_id=sku.id
      JOIN public.price_lists pl ON pl.id=p.price_list_id
      WHERE sku.sku=l->>'sku' AND sku.status='active' AND sku.sellable_standalone
        AND p.active AND p.amount_kind='net' AND p.mode IN ('one_time','any') AND p.min_qty<=(l->>'quantity')::int
        AND p.valid_from<=evaluated_at AND (p.valid_to IS NULL OR p.valid_to>evaluated_at)
        AND pl.status='active' AND pl.currency='USD' AND pl.region_code='US' AND pl.amount_basis='tax_exclusive'
        AND pl.valid_from<=evaluated_at AND (pl.valid_to IS NULL OR pl.valid_to>evaluated_at)
      ORDER BY (p.mode='one_time') DESC,p.min_qty DESC,p.id LIMIT 1
    ) winner ON to_jsonb(winner.unit_price_minor)=l->'unitBasisMinor'
      AND to_jsonb(winner.price_list_id)=sealed#>'{price,priceListRef}'
    WHERE l->>'mode'='one_time';
    IF array_position(extra_prices,NULL) IS NOT NULL OR sealed#>>'{price,priceEvidenceRef}' IS DISTINCT FROM
      'extra-prices:'||encode(sha256(convert_to(array_to_json(extra_prices)::text,'UTF8')),'hex') THEN
      RAISE EXCEPTION 'commerce_order_draft_catalog_price_changed' USING ERRCODE='22023';
    END IF;
  END IF;
  IF discount IS NULL THEN
    IF ctx ? 'allocations' THEN
      RAISE EXCEPTION 'commerce_order_draft_mixed_promotion_unsupported' USING ERRCODE='22023';
    END IF;
  ELSE
    SELECT l INTO extra FROM jsonb_array_elements(sealed->'lines') l WHERE l->>'mode'='one_time';
    reduction:=extra#>'{discountAllocations,0}';
    IF (SELECT count(*) FROM jsonb_array_elements(sealed->'lines') l WHERE l->>'mode'='one_time')<>1
      OR extra->'quantity' IS DISTINCT FROM '1'::jsonb OR (extra->>'netMinor')::bigint<=0
      OR jsonb_array_length(extra->'discountAllocations') IS DISTINCT FROM 1
      OR reduction->'adjustmentRef' IS DISTINCT FROM discount->'promotionId'
      OR reduction->'basisReductionMinor' IS DISTINCT FROM discount->'amountOffMinor'
      OR ctx->'allocations' IS DISTINCT FROM jsonb_build_array(jsonb_build_object(
        'lineKey',extra->'lineKey','adjustmentRef',reduction->'adjustmentRef',
        'evidenceRef',reduction->'evidenceRef','basisReductionMinor',reduction->'basisReductionMinor'))
      OR NOT EXISTS (SELECT FROM public.commerce_promotion_lock_definition(discount->>'promotionId') d
        WHERE d.active AND d.definition @> '{"status":"active","trigger_type":"automatic","code":null,
          "promotion_engine_version":"promotion-engine.v2","benefit_lane":"product","benefit_kind":"fixed_amount",
          "stacking_rule":"exclusive","applies_to_kind":"order_total","discount_type":"fixed_amount"}'
          AND d.definition->'id'=discount->'promotionId' AND d.definition->'region_availability' ? 'US'
          AND (d.definition->>'valid_from')::timestamptz<=clock_timestamp()
          AND ((d.definition->>'valid_to') IS NULL OR (d.definition->>'valid_to')::timestamptz>=clock_timestamp())
          AND d.definition->'eligibility'='{}'::jsonb
          AND d.definition->'applies_to_payload'=jsonb_build_object('cart_mode','mixed_extra','sku',extra->'sku')
          AND d.definition->'benefit_value_minor'=discount->'amountOffMinor'
          AND d.definition->'discount_value'=discount->'amountOffMinor') THEN
      RAISE EXCEPTION 'commerce_order_draft_mixed_promotion_unsupported' USING ERRCODE='22023';
    END IF;
  END IF;
  SELECT jsonb_agg(jsonb_build_object('lineKey',l->'lineKey','taxClass',l->'taxClassKey',
    'netMinor',l->'netMinor','taxMinor',l->'taxMinor','originalPositionRef',coalesce(ref->'providerLineRef',l->'lineKey'))
    ORDER BY n) INTO posted_lines
    FROM jsonb_array_elements(sealed->'lines') WITH ORDINALITY AS priced(l,n)
    LEFT JOIN jsonb_array_elements(proof->'providerLines') ref ON ref->'lineKey'=l->'lineKey';
  IF EXISTS (
    SELECT FROM jsonb_array_elements(posted_lines || jsonb_build_array(posting->'shipping')) item
    GROUP BY item->>'originalPositionRef' HAVING count(*)>1 OR nullif(btrim(item->>'originalPositionRef'),'') IS NULL
  ) OR posting IS DISTINCT FROM (proof-'providerLines') || jsonb_build_object('currency','USD',
      'payableMinor',sealed->'payableMinor','lines',posted_lines,'shipping',jsonb_build_object(
        'taxClass',delivery->'taxClassKey','originalPositionRef','shipping:'||(proof->>'calculationRef'),
        'netMinor',delivery#>'{parts,0,netMinor}','taxMinor',delivery#>'{parts,0,taxMinor}')) THEN
    RAISE EXCEPTION 'commerce_order_draft_tax_quote_mismatch' USING ERRCODE='22023';
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION public.subscription_claim_due_renewal(
  p_identity_key text,
  p_operation_fingerprint text,
  p_cycle_snapshot jsonb,
  p_worker_id text,
  p_lease_seconds integer DEFAULT 300,
  p_now timestamptz DEFAULT now()
)
RETURNS jsonb
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_subscription_id uuid;
  v_scheduled_at timestamptz;
  v_cycle_number integer;
  v_acceptance jsonb;
  v_template jsonb;
  v_currency text;
  v_purchase jsonb;
  v_shipping_terms jsonb;
  v_subtotal bigint;
  v_shipping bigint;
  v_tax bigint:=0;
  v_money jsonb;
  v_destination text;
  v_build_template_version integer;
  v_versioned boolean;
  v_snapshot_version jsonb;
  v_subscription public.subscriptions%ROWTYPE;
  v_operation public.subscription_renewal_operations%ROWTYPE;
BEGIN
  IF p_cycle_snapshot->>'contractVersion' = 'platform.subscription.renewal.claim-build.v1' THEN
    IF jsonb_typeof(p_cycle_snapshot->'buildTemplateVersion') = 'number'
      AND pg_input_is_valid(p_cycle_snapshot->>'buildTemplateVersion', 'integer')
    THEN
      v_build_template_version := (p_cycle_snapshot->>'buildTemplateVersion')::integer;
    END IF;
    p_cycle_snapshot := p_cycle_snapshot->'cycleSnapshot';
  END IF;

  IF p_identity_key IS NULL OR p_operation_fingerprint !~ '^[0-9a-f]{64}$'
    OR p_cycle_snapshot IS NULL OR jsonb_typeof(p_cycle_snapshot) <> 'object'
    OR p_cycle_snapshot->>'contractVersion' <> 'platform.subscription.renewal.v1'
    OR btrim(COALESCE(p_worker_id, '')) = ''
    OR p_lease_seconds IS NULL OR p_lease_seconds NOT BETWEEN 30 AND 3600
  THEN
    RAISE EXCEPTION 'subscription_renewal_claim_invalid_input' USING ERRCODE = '22023';
  END IF;

  BEGIN
    v_subscription_id := (p_cycle_snapshot->>'subscriptionId')::uuid;
    v_scheduled_at := (p_cycle_snapshot->>'scheduledAt')::timestamptz;
    v_cycle_number := (p_cycle_snapshot->>'cycleNumber')::integer;
  EXCEPTION WHEN invalid_text_representation OR numeric_value_out_of_range THEN
    RAISE EXCEPTION 'subscription_renewal_claim_invalid_snapshot' USING ERRCODE = '22023';
  END;

  IF v_cycle_number < 1
    OR p_identity_key <> public.subscription_renewal_identity(v_subscription_id, v_scheduled_at)
    OR jsonb_typeof(p_cycle_snapshot->'lines') <> 'array'
    OR jsonb_array_length(p_cycle_snapshot->'lines') = 0
    OR p_cycle_snapshot->>'currency' !~ '^[A-Z]{3}$'
    OR (p_cycle_snapshot->>'totalAmountMinor')::bigint < 1
  THEN
    RAISE EXCEPTION 'subscription_renewal_claim_invalid_snapshot' USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_subscription
    FROM public.subscriptions
   WHERE id = v_subscription_id
   FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'subscription_renewal_claim_not_due' USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_operation
    FROM public.subscription_renewal_operations
   WHERE subscription_id = v_subscription_id AND scheduled_at = v_scheduled_at
   FOR UPDATE;

  IF FOUND THEN
    IF v_operation.identity_key <> p_identity_key
      OR v_operation.operation_fingerprint <> p_operation_fingerprint
      OR v_operation.cycle_snapshot <> p_cycle_snapshot
    THEN
      RAISE EXCEPTION 'subscription_renewal_claim_idempotency_conflict' USING ERRCODE = '23505';
    END IF;
    IF v_operation.state IN ('succeeded', 'refused') THEN
      RETURN public.subscription_renewal_operation_response(v_operation, false, true, 'terminal');
    END IF;
  END IF;

  -- Historical terminal truth survives schedule advancement and cancellation.
  -- Nonterminal/new work still needs the original eligibility under both locks.
  IF v_subscription.status <> 'active'
    OR v_subscription.next_cycle_at IS DISTINCT FROM v_scheduled_at
    OR v_subscription.next_cycle_at > COALESCE(p_now, now())
  THEN
    RAISE EXCEPTION 'subscription_renewal_claim_not_due' USING ERRCODE = '22023';
  END IF;

  IF v_operation.id IS NOT NULL THEN
    IF v_operation.lease_expires_at > COALESCE(p_now, now()) THEN
      RETURN public.subscription_renewal_operation_response(v_operation, false, true, 'lease_active');
    END IF;
    UPDATE public.subscription_renewal_operations
       SET claim_token = gen_random_uuid(),
           claim_generation = claim_generation + 1,
           claimed_by = p_worker_id,
           claimed_at = COALESCE(p_now, now()),
           lease_expires_at = COALESCE(p_now, now()) + make_interval(secs => p_lease_seconds),
           updated_at = COALESCE(p_now, now())
     WHERE id = v_operation.id
     RETURNING * INTO v_operation;
    RETURN public.subscription_renewal_operation_response(v_operation, true, true, 'lease_taken_over');
  END IF;

  -- Run the proof inside the invoker RPC so its existing grants authorize
  -- the same calls. Only versioned billing or a positive legacy build version
  -- can furnish evidence here. Keep the billing fields in sync with capture.
  v_versioned := p_cycle_snapshot ?| ARRAY['frozenRevision', 'templateSnapshot'];
  IF (v_versioned OR v_build_template_version > 0) AND (CASE
    WHEN jsonb_typeof(p_cycle_snapshot->'lines') = 'array'
      AND pg_input_is_valid(p_cycle_snapshot->>'totalAmountMinor', 'bigint') THEN
      btrim(p_cycle_snapshot->>'settlementChannelKey') <> ''
      AND p_cycle_snapshot->>'currency' ~ '^[A-Z]{3}$'
      AND (p_cycle_snapshot->>'totalAmountMinor')::bigint > 0
      AND jsonb_array_length(p_cycle_snapshot->'lines') > 0
      AND NOT EXISTS (
        SELECT 1 FROM jsonb_array_elements(p_cycle_snapshot->'lines') AS line(value)
         WHERE (CASE
           WHEN pg_input_is_valid(value->>'quantity', 'integer')
             AND pg_input_is_valid(value->>'unitAmountMinor', 'bigint')
           THEN btrim(value->>'sku') <> ''
             AND (value->>'quantity')::integer > 0
             AND (value->>'unitAmountMinor')::bigint >= 0
         END) IS NOT TRUE
      )
    ELSE false
  END) THEN
    IF v_versioned THEN
      v_snapshot_version := jsonb_path_query_first(p_cycle_snapshot, 'strict $.templateSnapshot.version ? (
        @.type() == "number" && @ > 0 && @ <= 2147483647 && @.floor() == @
      )', '{}'::jsonb, true);
      IF v_snapshot_version IS NULL THEN
        RAISE EXCEPTION 'subscription_renewal_claim_invalid_snapshot' USING ERRCODE = '22023';
      END IF;
    END IF;
    IF (v_versioned AND v_snapshot_version <> to_jsonb(v_subscription.template_version))
      OR (NOT v_versioned AND v_subscription.template_version > v_build_template_version)
    THEN
      RAISE EXCEPTION 'subscription_renewal_snapshot_stale' USING ERRCODE = '22023',
        DETAIL = '/cycleSnapshot',
        HINT = 'Re-read the due subscription and rebuild its cycle snapshot before claiming again.';
    END IF;
  END IF;

  SELECT catalog_acceptance,bundle_template,currency_code INTO v_acceptance,v_template,v_currency
    FROM public.subscription_renewal_terms WHERE subscription_id=v_subscription_id;
  -- Recompute the accepted amount under the subscription lock, independently of the worker.
  v_purchase:=public.subscription_renewal_purchase_terms(v_subscription_id);
  IF v_template IS NULL AND v_purchase ? 'purchaseGroup' AND v_purchase#>>'{renewalTerms,pricingMode}'='net_fixed' THEN
    -- A plain child uses its own retained lines and the same sealed tax proof as a box.
    SELECT jsonb_build_object('lines',jsonb_agg(jsonb_build_object('lineOrdinal',l.line_ordinal,
      'sku',l.sku,'quantity',l.quantity,'unitAmountMinor',l.unit_amount_minor) ORDER BY l.line_ordinal),
      'linePricing',coalesce(v_purchase#>'{renewalTerms,linePricing}','[]'::jsonb)) INTO v_template
      FROM public.subscription_renewal_term_lines l WHERE l.subscription_id=v_subscription_id;
  END IF;
  IF v_template IS NOT NULL THEN
    v_shipping_terms:=v_purchase#>'{renewalTerms,shippingTerms}';
    SELECT sum((l->>'quantity')::bigint*(l->>'unitAmountMinor')::bigint) INTO v_subtotal
      FROM jsonb_array_elements(v_template->'lines') l;
    v_shipping:=CASE WHEN v_shipping_terms IS NULL THEN (v_purchase->>'shippingAmountMinor')::bigint
      WHEN v_subtotal >= (v_shipping_terms->>'freeThresholdMinor')::bigint THEN 0
      ELSE (v_shipping_terms->>'flatMinor')::bigint END;
    -- The template holds net unit prices. Charge only the tax from a sealed,
    -- final calculation for the current recurring basket and retained shipping.
    IF v_purchase#>>'{renewalTerms,pricingMode}'='net_fixed' THEN
      v_destination:=public.commerce_read_destination('subscription',v_subscription_id)->>'destinationId';
      v_money:=public.subscription_renewal_box_tax_v1(v_subscription.client_id,
        p_identity_key||':v'||v_subscription.template_version||':'||v_destination,p_cycle_snapshot);
      IF v_money IS NULL OR v_money->'netTotal' IS DISTINCT FROM to_jsonb(v_subtotal+v_shipping)
        OR p_cycle_snapshot->'clientId' IS DISTINCT FROM to_jsonb(v_subscription.client_id)
        OR p_cycle_snapshot#>>'{orderSnapshot,shippingAddressRef}' IS DISTINCT FROM v_destination
        OR p_cycle_snapshot#>'{templateSnapshot,cadenceDays}' IS DISTINCT FROM to_jsonb(v_subscription.cadence_days)
        OR ((v_money->>'expiresAt')::timestamptz > greatest(clock_timestamp(),p_now)) IS NOT TRUE
        OR p_cycle_snapshot->>'pricingMode' IS DISTINCT FROM 'net_fixed'
        OR p_cycle_snapshot#>>'{pricingSnapshot,pricingMode}' IS DISTINCT FROM 'net_fixed'
        OR p_cycle_snapshot#>'{pricingSnapshot,taxCalculationId}' IS DISTINCT FROM p_cycle_snapshot->'taxCalculationId'
        OR p_cycle_snapshot#>'{pricingSnapshot,taxAmountMinor}' IS DISTINCT FROM v_money->'taxTotal'
        OR p_cycle_snapshot->'taxMinor' IS DISTINCT FROM v_money->'taxTotal'
        OR p_cycle_snapshot->'totalAmountMinor' IS DISTINCT FROM v_money->'payableMinor'
      THEN RAISE EXCEPTION 'subscription_renewal_snapshot_stale' USING ERRCODE='22023'; END IF;
      v_tax:=(v_money->>'taxTotal')::bigint;
    END IF;
    IF v_shipping IS NULL OR p_cycle_snapshot->>'currency' IS DISTINCT FROM v_currency
      OR p_cycle_snapshot#>>'{pricingSnapshot,currency}' IS DISTINCT FROM v_currency
      OR p_cycle_snapshot#>'{templateSnapshot,version}' IS DISTINCT FROM to_jsonb(v_subscription.template_version)
      OR p_cycle_snapshot->'lines' IS DISTINCT FROM v_template->'lines'
      OR p_cycle_snapshot#>'{orderSnapshot,lines}' IS DISTINCT FROM v_template->'lines'
      OR p_cycle_snapshot#>'{templateSnapshot,lines}' IS DISTINCT FROM v_template->'lines'
      OR p_cycle_snapshot#>'{pricingSnapshot,linePricing}' IS DISTINCT FROM v_template->'linePricing'
      OR p_cycle_snapshot#>'{pricingSnapshot,discountAmountMinor}' IS DISTINCT FROM '0'::jsonb
      OR p_cycle_snapshot#>'{pricingSnapshot,productSubtotalAmountMinor}' IS DISTINCT FROM to_jsonb(v_subtotal)
      OR p_cycle_snapshot#>'{pricingSnapshot,shippingTerms}' IS DISTINCT FROM v_shipping_terms
      OR p_cycle_snapshot#>'{pricingSnapshot,shippingAmountMinor}' IS DISTINCT FROM to_jsonb(v_shipping)
      OR p_cycle_snapshot#>'{pricingSnapshot,totalAmountMinor}' IS DISTINCT FROM to_jsonb(v_subtotal+v_shipping+v_tax)
      OR p_cycle_snapshot->'totalAmountMinor' IS DISTINCT FROM to_jsonb(v_subtotal+v_shipping+v_tax)
    THEN RAISE EXCEPTION 'subscription_renewal_snapshot_stale' USING ERRCODE='22023'; END IF;
  END IF;
  IF v_acceptance IS NOT NULL AND (
     p_cycle_snapshot#>'{templateSnapshot,version}' IS DISTINCT FROM to_jsonb(v_subscription.template_version)
     OR public.catalog_retained_basket_v2(p_cycle_snapshot->'lines',true) IS DISTINCT FROM (
       SELECT jsonb_object_agg(sku,quantity) FROM (
        SELECT sku,sum(quantity) AS quantity FROM public.subscription_renewal_term_lines
        WHERE subscription_id=v_subscription_id GROUP BY sku) lines)
     OR EXISTS(SELECT 1 FROM public.subscription_lines l
      WHERE l.subscription_id=v_subscription_id AND l.catalog_sku_revision_id IS DISTINCT FROM (
       SELECT (ref->>'skuRevisionId')::uuid FROM jsonb_array_elements(v_acceptance->'lines') ref WHERE ref->'skuId'=to_jsonb(l.variant_id)))
   ) THEN RAISE EXCEPTION 'catalog_acceptance_line_mismatch' USING ERRCODE='22023',
   HINT='Rebuild the cycle snapshot from the current due subscription before retrying.'; END IF;

  INSERT INTO public.subscription_renewal_operations (
    subscription_id, scheduled_at, cycle_number, identity_key, operation_fingerprint,
    catalog_acceptance, catalog_acceptance_fingerprint, cycle_snapshot, claim_token, claimed_by, claimed_at, lease_expires_at, updated_at
  ) VALUES (
    v_subscription_id, v_scheduled_at, v_cycle_number, p_identity_key,
    p_operation_fingerprint, v_acceptance,
    CASE WHEN v_acceptance IS NOT NULL THEN p_operation_fingerprint END,
    p_cycle_snapshot, gen_random_uuid(), p_worker_id,
    COALESCE(p_now, now()), COALESCE(p_now, now()) + make_interval(secs => p_lease_seconds),
    COALESCE(p_now, now())
  ) RETURNING * INTO v_operation;
  RETURN public.subscription_renewal_operation_response(v_operation, true, false, 'claimed');
END;
$$;
-- One captured card may serve multiple consented schedules. The grouped
-- receipt owns the reference, separate from the legacy single-subscription
-- owner on the credential. Revocation must affect all linked duties.
ALTER TABLE public.subscription_purchase_groups
  ADD COLUMN payment_method_ref_id uuid REFERENCES public.payment_method_refs(id);
CREATE INDEX subscription_purchase_groups_method ON public.subscription_purchase_groups(payment_method_ref_id)
  WHERE payment_method_ref_id IS NOT NULL;

-- A method switch, mirror repair or later delivery may deactivate the card,
-- but may not move the account credential to one child or another customer.
CREATE FUNCTION public.subscription_guard_group_method() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NOT EXISTS (SELECT FROM public.subscription_purchase_groups WHERE payment_method_ref_id=OLD.id) THEN
    RETURN NEW;
  END IF;
  IF (NEW.subscription_id,NEW.client_id,NEW.provider_kind,NEW.method_kind,NEW.provider_customer_ref,NEW.provider_method_ref)
      IS DISTINCT FROM
     (OLD.subscription_id,OLD.client_id,OLD.provider_kind,OLD.method_kind,OLD.provider_customer_ref,OLD.provider_method_ref) THEN
    RAISE EXCEPTION 'subscription_group_method_bound' USING ERRCODE='22023';
  END IF;
  -- The locked row wins over a stale lifecycle read or another success event.
  -- Neither supplies new authority to reactivate a revoked group credential.
  IF NOT OLD.active AND NEW.active THEN RETURN OLD; END IF;
  NEW.expires_at:=coalesce(NEW.expires_at,OLD.expires_at);
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.subscription_guard_group_method() FROM PUBLIC;
CREATE TRIGGER subscription_guard_group_method BEFORE UPDATE ON public.payment_method_refs
  FOR EACH ROW EXECUTE FUNCTION public.subscription_guard_group_method();

-- Resolve an active method only through the individual assignment or the
-- exact frozen group link. The account default is never a fallback.
CREATE FUNCTION public.subscription_active_method_id(p_subscription_id uuid)
RETURNS uuid LANGUAGE sql STABLE SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
  SELECT m.id FROM public.subscriptions s
    LEFT JOIN public.subscription_purchase_groups g ON g.subscription_id=s.id AND g.status='active'
    JOIN public.payment_method_refs m ON m.client_id=s.client_id AND m.status='active' AND m.active AND
      ((g.payment_method_ref_id IS NULL AND m.subscription_id=s.id)
        OR (g.payment_method_ref_id=m.id AND m.subscription_id IS NULL
          AND m.provider_kind=g.purchase_facts->>'settlementChannelKey'
          AND m.provider_method_ref=g.purchase_facts->>'methodRef'
          AND m.provider_customer_ref=g.purchase_facts->>'payerAccountRef'))
    WHERE s.id=p_subscription_id
$$;
REVOKE ALL ON FUNCTION public.subscription_active_method_id(uuid) FROM PUBLIC;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='anon') THEN
  EXECUTE 'REVOKE ALL ON FUNCTION public.subscription_guard_group_method(),
    public.subscription_active_method_id(uuid) FROM anon';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='authenticated') THEN
  EXECUTE 'REVOKE ALL ON FUNCTION public.subscription_guard_group_method(),
    public.subscription_active_method_id(uuid) FROM authenticated';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='service_role') THEN
  EXECUTE 'REVOKE ALL ON FUNCTION public.subscription_guard_group_method(),
    public.subscription_active_method_id(uuid) FROM service_role';
END IF; END; $$;

-- Account default rotation must not deactivate a captured group credential.
CREATE OR REPLACE FUNCTION public.payment_method_ref_upsert(
 p_idempotency_key text,p_client_id uuid,p_subscription_id uuid,p_provider_kind text,p_method_kind text,
 p_provider_customer_ref text,p_provider_method_ref text,p_provider_mandate_ref text,p_status text,p_active boolean,
 p_expires_at timestamptz,p_consent_snapshot jsonb,p_raw_provider_payload jsonb
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE scope_key constant text:='commerce.payment_method_ref.upsert'; fingerprint text;
 receipt public.payment_method_ref_receipts; method public.payment_method_refs; target_id uuid; inserted boolean; response jsonb;
BEGIN
 IF p_idempotency_key IS NULL OR btrim(p_idempotency_key)='' OR p_client_id IS NULL OR p_provider_kind IS NULL OR btrim(p_provider_kind)=''
  OR p_method_kind NOT IN ('card','blik_payid','wallet','alias') OR p_provider_method_ref IS NULL OR btrim(p_provider_method_ref)=''
  OR p_status NOT IN ('pending_verification','active','inactive','expired','revoked') THEN
  RAISE EXCEPTION 'payment_method_ref_invalid_input' USING ERRCODE='22023'; END IF;
 IF p_active AND p_status<>'active' THEN RAISE EXCEPTION 'payment_method_ref_active_requires_active_status' USING ERRCODE='22023'; END IF;
 IF p_active AND p_expires_at IS NOT NULL AND p_expires_at<=now() THEN RAISE EXCEPTION 'payment_method_ref_expired_cannot_be_active' USING ERRCODE='22023'; END IF;
 fingerprint:=md5(concat_ws('|',p_client_id::text,coalesce(p_subscription_id::text,''),btrim(p_provider_kind),p_method_kind,
  coalesce(p_provider_customer_ref,''),btrim(p_provider_method_ref),coalesce(p_provider_mandate_ref,''),p_status,p_active::text,coalesce(p_expires_at::text,'')));
 SELECT * INTO receipt FROM public.payment_method_ref_receipts WHERE scope=scope_key AND idempotency_key=p_idempotency_key FOR UPDATE;
 IF FOUND THEN
  IF receipt.request_fingerprint IS DISTINCT FROM fingerprint THEN RAISE EXCEPTION 'payment_method_ref_idempotency_conflict' USING ERRCODE='23505'; END IF;
  RETURN jsonb_set(receipt.response_payload,'{paymentMethodRef,replayed}','true'::jsonb,true);
 END IF;
 IF p_active AND p_subscription_id IS NULL THEN
  -- Serialize account rotations and capture binding before locking methods.
  PERFORM 1 FROM public.clients WHERE id=p_client_id FOR NO KEY UPDATE;
 ELSIF p_active THEN
  -- The unique active subscription index requires rotating before insert.
  SELECT id INTO target_id FROM public.payment_method_refs WHERE provider_kind=btrim(p_provider_kind) AND provider_method_ref=btrim(p_provider_method_ref);
  UPDATE public.payment_method_refs SET active=false,deactivated_at=now(),updated_at=now()
   WHERE id IS DISTINCT FROM target_id AND subscription_id=p_subscription_id;
 END IF;
 INSERT INTO public.payment_method_refs(client_id,subscription_id,provider_kind,method_kind,provider_customer_ref,provider_method_ref,
  provider_mandate_ref,status,active,expires_at,consent_snapshot,raw_provider_payload)
 VALUES(p_client_id,p_subscription_id,btrim(p_provider_kind),p_method_kind,p_provider_customer_ref,btrim(p_provider_method_ref),
  p_provider_mandate_ref,p_status,p_active,p_expires_at,coalesce(p_consent_snapshot,'{}'::jsonb),coalesce(p_raw_provider_payload,'{}'::jsonb))
 ON CONFLICT(provider_kind,provider_method_ref) DO UPDATE SET client_id=excluded.client_id,subscription_id=excluded.subscription_id,
  method_kind=excluded.method_kind,provider_customer_ref=excluded.provider_customer_ref,provider_mandate_ref=excluded.provider_mandate_ref,
  status=excluded.status,active=excluded.active,expires_at=excluded.expires_at,
  consent_snapshot=public.payment_method_refs.consent_snapshot||excluded.consent_snapshot,raw_provider_payload=excluded.raw_provider_payload,
  updated_at=now(),deactivated_at=CASE WHEN excluded.active THEN NULL ELSE public.payment_method_refs.deactivated_at END
 RETURNING xmax=0 INTO inserted;
 SELECT * INTO method FROM public.payment_method_refs WHERE provider_kind=btrim(p_provider_kind) AND provider_method_ref=btrim(p_provider_method_ref);
 response:=jsonb_build_object('paymentMethodRef',jsonb_build_object('id',method.id,'clientId',method.client_id,'subscriptionId',method.subscription_id,
  'providerKind',method.provider_kind,'methodKind',method.method_kind,'providerMethodRef',method.provider_method_ref,'status',method.status,'active',method.active,'replayed',NOT inserted));
 INSERT INTO public.payment_method_ref_receipts(scope,idempotency_key,request_fingerprint,response_payload) VALUES(scope_key,p_idempotency_key,fingerprint,response);
 IF method.active AND method.subscription_id IS NULL THEN
  -- Bind the captured method in the same transaction as its verified receipt.
  -- Terms acceptance and registration may be interrupted after this commit.
  -- A refund fence blocks activation only. Every group needs the paid order's
  -- method evidence so a pending sibling can still register on replay.
  IF method.method_kind='card' AND starts_with(p_idempotency_key,'provider-webhook:'||method.provider_kind||':')
    AND right(p_idempotency_key,length(':method-ref'))=':method-ref' THEN
   UPDATE public.subscription_purchase_groups g SET payment_method_ref_id=method.id
     FROM public.payment_provider_attempt_evidence e
     JOIN public.commerce_settlement_intents i ON i.id=e.settlement_intent_id
     WHERE e.provider=method.provider_kind
       AND e.provider_event_id=substr(left(p_idempotency_key,-length(':method-ref')),length('provider-webhook:'||method.provider_kind||':')+1)
       AND e.signature_verified AND e.event_type='payment.succeeded'
       AND i.channel_key=method.provider_kind AND i.order_id=g.order_id
       AND g.payment_method_ref_id IS NULL AND g.purchase_facts IS NULL
       AND public.commerce_checkout_offline_card_method(i.id)=method.provider_method_ref;
  END IF;
  -- A group refresh is independent of the customer's ordinary default.
  IF NOT EXISTS (SELECT FROM public.subscription_purchase_groups WHERE payment_method_ref_id=method.id) THEN
   UPDATE public.payment_method_refs SET active=false,deactivated_at=now(),updated_at=now()
     WHERE id<>method.id AND client_id=method.client_id AND subscription_id IS NULL
       AND NOT EXISTS (SELECT FROM public.subscription_purchase_groups g WHERE g.payment_method_ref_id=payment_method_refs.id);
  END IF;
 END IF;
 RETURN response;
END; $$;

CREATE OR REPLACE FUNCTION public.payment_method_ref_switch_active(p_idempotency_key text,p_method_ref_id uuid,p_subscription_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE method public.payment_method_refs;
BEGIN
 IF p_idempotency_key IS NULL OR btrim(p_idempotency_key)='' OR p_method_ref_id IS NULL THEN RAISE EXCEPTION 'payment_method_ref_switch_invalid_input' USING ERRCODE='22023'; END IF;
 IF p_subscription_id IS NULL THEN
  PERFORM 1 FROM public.clients WHERE id=(SELECT client_id FROM public.payment_method_refs WHERE id=p_method_ref_id) FOR NO KEY UPDATE;
 END IF;
 SELECT * INTO method FROM public.payment_method_refs WHERE id=p_method_ref_id FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'payment_method_ref_not_found' USING ERRCODE='22023'; END IF;
 IF method.status<>'active' OR (method.expires_at IS NOT NULL AND method.expires_at<=now()) THEN RAISE EXCEPTION 'payment_method_ref_cannot_become_active' USING ERRCODE='22023'; END IF;
 UPDATE public.payment_method_refs SET active=false,deactivated_at=now(),updated_at=now() WHERE id<>method.id AND
  ((p_subscription_id IS NOT NULL AND subscription_id=p_subscription_id) OR (p_subscription_id IS NULL AND client_id=method.client_id AND subscription_id IS NULL
      AND NOT EXISTS (SELECT FROM public.subscription_purchase_groups g WHERE g.payment_method_ref_id=method.id)
      AND NOT EXISTS (SELECT FROM public.subscription_purchase_groups g WHERE g.payment_method_ref_id=payment_method_refs.id)));
 UPDATE public.payment_method_refs SET active=true,subscription_id=coalesce(p_subscription_id,subscription_id),deactivated_at=NULL,updated_at=now()
 WHERE id=method.id RETURNING * INTO method;
 RETURN jsonb_build_object('paymentMethodRef',jsonb_build_object('id',method.id,'subscriptionId',method.subscription_id,'providerKind',method.provider_kind,
  'methodKind',method.method_kind,'providerMethodRef',method.provider_method_ref,'active',method.active));
END; $$;

CREATE OR REPLACE FUNCTION public.subscription_method_has_recorded_ref(p_subscription_id uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
 SELECT EXISTS(SELECT 1 FROM public.payment_method_refs WHERE subscription_id=p_subscription_id)
   OR EXISTS(SELECT FROM public.subscription_purchase_groups WHERE subscription_id=p_subscription_id AND payment_method_ref_id IS NOT NULL);
$$;

CREATE OR REPLACE FUNCTION public.subscription_method_chargeable_unattended(p_subscription_id uuid,p_as_of timestamptz DEFAULT now())
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
 SELECT EXISTS(SELECT 1 FROM public.payment_method_refs m
  WHERE m.id=public.subscription_active_method_id(p_subscription_id) AND m.status='active' AND m.active AND
   (m.consent_snapshot->>'recurringModel'='O' OR (m.consent_snapshot->>'recurringModel' IS NULL AND m.method_kind='card')) AND (m.expires_at IS NULL OR m.expires_at>p_as_of));
$$;

CREATE OR REPLACE FUNCTION public.subscription_method_health_read(p_subscription_id uuid)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
 WITH policy AS MATERIALIZED (
  SELECT public.payment_method_expiry_warning_days_read() AS warning_days
 )
 SELECT to_jsonb(h) || CASE WHEN EXISTS (
   SELECT FROM public.subscription_purchase_groups g
   WHERE g.subscription_id=h.subscription_id AND g.payment_method_ref_id=h.payment_method_ref_id
 ) THEN '{"groupMethod":true}'::jsonb ELSE '{}'::jsonb END FROM (
  SELECT s.id AS subscription_id,s.client_id,s.status AS subscription_status,s.next_cycle_at,m.id AS payment_method_ref_id,
   m.provider_kind,m.method_kind,m.provider_method_ref,m.provider_customer_ref,m.consent_snapshot,m.expires_at AS method_expires_at,
   CASE WHEN m.id IS NULL THEN 'method_missing'
    WHEN m.consent_snapshot->>'recurringModel' IS NOT NULL AND m.consent_snapshot->>'recurringModel'<>'O' THEN 'mandate_not_chargeable_unattended'
    WHEN m.consent_snapshot->>'recurringModel' IS NULL AND m.method_kind<>'card' THEN 'mandate_not_chargeable_unattended'
    WHEN m.expires_at IS NOT NULL AND m.expires_at<=now()+make_interval(days => p.warning_days) THEN 'method_expiring'
    ELSE 'healthy' END AS health_state,false AS narrow_activation_gap
  FROM policy p
  CROSS JOIN public.subscriptions s
  LEFT JOIN public.payment_method_refs m ON m.id=public.subscription_active_method_id(s.id)
  WHERE s.status='active' AND s.id=p_subscription_id
 ) h;
$$;

CREATE OR REPLACE FUNCTION public.payment_method_ref_for_subscription_read(p_subscription_id uuid,p_method_ref text,p_as_of timestamptz)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE method public.payment_method_refs; result jsonb;
BEGIN
 SELECT m.* INTO method FROM public.payment_method_refs m
 WHERE m.id=public.subscription_active_method_id(p_subscription_id) AND m.provider_method_ref=p_method_ref AND m.active AND m.status='active'
  AND (m.expires_at IS NULL OR m.expires_at>p_as_of) FOR SHARE OF m;
 -- Rotation does not take the subscription lock. Re-read eligibility after acquiring the method lock.
 SELECT to_jsonb(m) INTO result FROM public.payment_method_refs m
 WHERE m.id=method.id AND m.id=public.subscription_active_method_id(p_subscription_id) AND m.provider_method_ref=p_method_ref AND m.active AND m.status='active'
  AND (m.expires_at IS NULL OR m.expires_at>p_as_of);
 RETURN result;
END;
$$;

CREATE OR REPLACE FUNCTION public.subscription_try_schedule_recovery_retry(p_case_id uuid,p_payment_method_ref text,p_requested_at timestamptz DEFAULT now(),p_entry text DEFAULT 'recovery_redeem')
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE case_row public.subscription_dunning_cases; subscription public.subscriptions; cycle public.subscription_cycles;
 obligation public.subscription_retry_obligations; method public.payment_method_refs; authority public.payment_method_recovery_authorities;
 bound public.payment_method_recovery_authorities; hint uuid; event_key text; inserted boolean;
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
 IF authority.id IS NULL THEN
  IF p_entry<>'method_ref_webhook' OR obligation.next_retry_at IS NULL OR obligation.retry_attempt>=4 OR obligation.failure_class='hard_do_not_retry' OR method.updated_at<case_row.opened_at THEN
   RETURN jsonb_build_object('scheduled',false,'reason','recovery_not_ready'); END IF;
 ELSE
  IF method.consent_snapshot->>'recoveryCaseId' IS DISTINCT FROM case_row.id::text OR authority.scheduled_at IS NOT NULL THEN
   RETURN jsonb_build_object('scheduled',false,'reason','recovery_not_ready'); END IF;
 END IF;
 event_key:='payment-recovery-retry:'||case_row.id::text;
 IF obligation.next_retry_at IS NULL OR obligation.retry_attempt>=4 THEN event_key:=event_key||':token:'||authority.token_id::text;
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

CREATE OR REPLACE FUNCTION public.payment_method_recovery_authority_bind(p_operation_id uuid,p_token_id uuid,p_method text,p_evidence text,p_now timestamptz)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE o public.subscription_retry_obligations; t public.commerce_checkout_recovery_tokens;
 real_authority public.payment_method_recovery_authorities; method public.payment_method_refs;
BEGIN
 IF p_now IS NULL THEN RAISE EXCEPTION 'subscription_retry_recovery_not_authorized' USING ERRCODE='22023'; END IF;
 PERFORM 1 FROM public.subscriptions WHERE id=(SELECT subscription_id FROM public.subscription_renewal_operations WHERE id=p_operation_id) FOR UPDATE;
 SELECT * INTO o FROM public.subscription_retry_obligations WHERE renewal_operation_id=p_operation_id FOR UPDATE;

  SELECT * INTO t FROM public.commerce_checkout_recovery_tokens WHERE id=p_token_id FOR UPDATE;
  SELECT * INTO real_authority FROM public.payment_method_recovery_authorities WHERE token_id=p_token_id FOR UPDATE;
  SELECT mr.* INTO method FROM public.payment_method_refs mr
   WHERE mr.id=public.subscription_active_method_id(o.subscription_id) AND mr.provider_method_ref=p_method AND mr.active AND mr.status='active' AND (mr.expires_at IS NULL OR mr.expires_at>p_now);
  IF o.id IS NULL OR o.case_id IS NULL OR o.state<>'waiting' OR t.id IS NULL OR t.order_id<>o.order_id OR t.client_id IS DISTINCT FROM method.client_id OR
   t.revoked_at IS NOT NULL OR t.expires_at<=p_now OR real_authority.id IS NULL OR real_authority.case_id<>o.case_id OR real_authority.cycle_id<>o.cycle_id OR
   real_authority.revoked_at IS NOT NULL OR method.id IS NULL OR btrim(coalesce(p_evidence,''))='' OR
   NOT EXISTS(SELECT 1 FROM public.subscription_dunning_cases WHERE id=o.case_id AND status='open') THEN
   RAISE EXCEPTION 'subscription_retry_recovery_not_authorized' USING ERRCODE='22023'; END IF;
  IF real_authority.used_at IS NOT NULL THEN
   IF real_authority.retry_attempt IS DISTINCT FROM o.retry_attempt OR real_authority.method_ref IS DISTINCT FROM p_method OR real_authority.method_id IS DISTINCT FROM method.id OR real_authority.method_evidence_ref IS DISTINCT FROM p_evidence THEN
    RAISE EXCEPTION 'subscription_retry_authorization_conflict' USING ERRCODE='23505'; END IF;
   RETURN to_jsonb(real_authority);
  END IF;
  UPDATE public.payment_method_recovery_authorities SET used_at=p_now,retry_attempt=o.retry_attempt,method_ref=p_method,method_id=method.id,method_evidence_ref=p_evidence WHERE id=real_authority.id RETURNING * INTO real_authority;
  RETURN to_jsonb(real_authority);
END; $$;

CREATE OR REPLACE FUNCTION public.subscription_register_purchase_groups(
  p_key text,p_order_id uuid,p_fingerprint text,p_edit_window_hours integer,p_facts jsonb)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  purchase public.commerce_orders;
  activation public.subscription_activations;
  acceptance uuid;
  disclosure jsonb;
  intent public.commerce_settlement_intents;
  attempt public.payment_simulator_attempts;
  card public.payment_method_refs;
  duty public.subscription_purchase_groups;
  plan jsonb;
  facts jsonb;
  lines jsonb;
  pricing jsonb;
BEGIN
  SELECT * INTO purchase FROM public.commerce_orders WHERE id=p_order_id FOR UPDATE;
  -- A delayed first callback may arrive after dispatch. The captured intent,
  -- declaration, immutable receipt and method still have to agree.
  SELECT * INTO activation FROM public.subscription_activations WHERE order_id=p_order_id FOR UPDATE;
  SELECT * INTO intent FROM public.commerce_settlement_intents WHERE order_id=p_order_id FOR UPDATE;
  IF intent.channel_key='sandbox' THEN
    SELECT * INTO attempt FROM public.payment_simulator_attempts
      WHERE settlement_intent_id=intent.id AND is_active AND state='captured';
  ELSIF intent.channel_key=purchase.metadata#>>'{orderDraftSnapshot,context,paymentScope,channelKey}'
    AND intent.currency_code='USD'
    AND purchase.metadata#>>'{orderDraftSnapshot,context,paymentScope,mode}'='test' THEN
    -- Resolve the captured attempt, signed event, account and receipt together.
    -- The caller cannot nominate another saved card owned by the same client.
    SELECT * INTO card FROM public.payment_method_refs m
      WHERE m.client_id=purchase.client_id AND m.subscription_id IS NULL
        AND m.provider_kind=intent.channel_key AND m.method_kind='card'
        AND m.provider_method_ref=public.commerce_checkout_offline_card_method(intent.id)
        AND m.provider_customer_ref IS NOT NULL AND m.active AND m.status='active'
        AND (m.expires_at IS NULL OR m.expires_at>now())
        AND coalesce(m.consent_snapshot->>'recurringModel','O')='O' FOR SHARE;
  END IF;
  PERFORM public.subscription_activation__check_edit_window(p_edit_window_hours);
  disclosure:=purchase.metadata#>'{orderDraftSnapshot,context,termsDisclosure}';
  SELECT id INTO acceptance FROM public.subscription_terms_acceptances
    WHERE order_id=p_order_id AND client_id=purchase.client_id AND subscription_id IS NULL AND pricing_mode=CASE WHEN card.id IS NULL THEN 'gross_fixed' ELSE 'net_fixed' END
      AND disclosure_version=disclosure->>'disclosureVersion' AND rendered_disclosure=disclosure->>'renderedDisclosure'
      AND pricing_mode=disclosure->>'pricingMode' AND accepted_at=(disclosure->>'acceptedAt')::timestamptz;
  IF acceptance IS NULL OR activation.id IS NULL
    OR (activation.state='compensated' AND EXISTS (SELECT FROM public.subscription_purchase_groups
      WHERE order_id=p_order_id AND status<>'refunded'))
    OR activation.client_id IS DISTINCT FROM purchase.client_id OR p_key IS NULL OR length(btrim(p_key))<8
    OR purchase.status NOT IN ('paid','fulfillment_pending','fulfilled')
    OR NOT EXISTS(SELECT FROM public.subscription_purchase_groups WHERE order_id=p_order_id)
    OR intent.status IS DISTINCT FROM 'settled'
    OR (intent.amount_minor,intent.currency_code) IS DISTINCT FROM (purchase.total_amount_minor,purchase.currency_code)
    OR (attempt.id IS NULL AND card.id IS NULL)
    OR p_facts->>'settlementChannelKey' IS DISTINCT FROM intent.channel_key
    OR p_facts->'acquisitionRef' IS DISTINCT FROM 'null'::jsonb OR p_facts#>'{renewalTerms,starterPack}' IS NOT NULL THEN
    RAISE EXCEPTION 'subscription_purchase_groups_not_ready' USING ERRCODE='22023';
  END IF;
  IF p_fingerprint IS DISTINCT FROM encode(sha256(convert_to(coalesce(intent.external_ref,intent.id::text),'UTF8')),'hex') THEN
    RAISE EXCEPTION 'subscription_activation_payment_fingerprint_conflict' USING ERRCODE='23505';
  END IF;
  IF activation.state='provisional' AND EXISTS (SELECT FROM public.subscription_activations
      WHERE activation_idempotency_key=p_key) THEN
    RAISE EXCEPTION 'subscription_activation_key_conflict' USING ERRCODE='23505';
  END IF;
  PERFORM public.subscription_register_renewal_purchase_with_shipping__validate(p_facts,purchase,activation);
  PERFORM public.subscription_validate_purchase_lines(purchase,p_facts);
  p_facts:=public.subscription_register_renewal_purchase_with_shipping__normalize(p_facts,activation);
  IF (p_facts->>'authorizationRef',p_facts->>'methodRef',p_facts->>'methodEvidenceRef',p_facts->>'payerAccountRef',
      (p_facts->>'unattendedChargeAuthorizedAt')::timestamptz) IS DISTINCT FROM
    (CASE WHEN card.id IS NULL THEN attempt.authorization_ref ELSE 'payment-intent:'||intent.id END,
      coalesce(attempt.method_ref,card.provider_method_ref),
      coalesce(attempt.method_evidence_ref,card.id::text),coalesce(attempt.payer_account_ref,card.provider_customer_ref),
      CASE WHEN card.id IS NULL THEN attempt.unattended_charge_authorized_at ELSE (disclosure->>'acceptedAt')::timestamptz END) THEN
    RAISE EXCEPTION 'subscription_renewal_purchase_conflict' USING ERRCODE='23505';
  END IF;
  PERFORM public.subscription_renewal_registration__purchase_selection(purchase,p_facts);
  IF purchase.catalog_acceptance IS NOT NULL THEN PERFORM public.catalog_order_acceptance_final(p_order_id); END IF;
  FOR duty IN SELECT * FROM public.subscription_purchase_groups WHERE order_id=p_order_id ORDER BY cadence_days FOR UPDATE LOOP
    IF duty.payment_method_ref_id IS DISTINCT FROM card.id THEN
      RAISE EXCEPTION 'subscription_renewal_purchase_conflict' USING ERRCODE='23505';
    END IF;
    SELECT p INTO STRICT plan FROM jsonb_array_elements(purchase.metadata#>'{orderDraftSnapshot,context,renewalGroups}') p
      WHERE p->'cadenceDays'=to_jsonb(duty.cadence_days);
    SELECT jsonb_agg(l ORDER BY i),jsonb_agg(p ORDER BY i) FILTER (WHERE p IS NOT NULL) INTO lines,pricing
      FROM jsonb_array_elements(p_facts->'lines') WITH ORDINALITY AS purchased(l,i)
      LEFT JOIN jsonb_array_elements(p_facts#>'{renewalTerms,linePricing}') WITH ORDINALITY AS prices(p,i) USING(i)
      WHERE (l->>'lineOrdinal')::integer=ANY(duty.source_ordinals);
    facts:=p_facts||jsonb_build_object('cadenceDays',duty.cadence_days,'shippingAmountMinor',plan->'shippingMinor','lines',lines);
    IF pricing IS NOT NULL THEN facts:=jsonb_set(facts,'{renewalTerms,linePricing}',pricing); END IF;
    IF duty.purchase_facts IS NOT NULL THEN
      IF (duty.purchase_facts,duty.acceptance_id,duty.edit_window_hours) IS DISTINCT FROM
        (facts,acceptance,coalesce(p_edit_window_hours,72)) THEN
        RAISE EXCEPTION 'subscription_renewal_purchase_conflict' USING ERRCODE='23505';
      END IF;
      -- Registration and activation commit separately. If another order won
      -- the key in between, retry only the key after checking the frozen facts.
      IF activation.state='provisional' AND EXISTS (SELECT FROM public.subscription_activations
          WHERE activation_idempotency_key=duty.activation_key) THEN
        UPDATE public.subscription_purchase_groups SET activation_key=p_key
          WHERE order_id=p_order_id AND cadence_days=duty.cadence_days;
      END IF;
    ELSIF activation.state<>'compensated' THEN
      UPDATE public.subscription_purchase_groups SET purchase_facts=facts,acceptance_id=acceptance,
        activation_key=p_key,edit_window_hours=coalesce(p_edit_window_hours,72)
        WHERE order_id=p_order_id AND cadence_days=duty.cadence_days;
    END IF;
  END LOOP;
END;
$$;

CREATE OR REPLACE FUNCTION public.subscription_write_purchase_group(
  purchase public.commerce_orders,duty public.subscription_purchase_groups,paid_at timestamptz)
RETURNS uuid LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  draft jsonb:=purchase.metadata->'orderDraftSnapshot';
  facts jsonb:=duty.purchase_facts;
  template jsonb;
  basket jsonb;
  accepted jsonb;
  contract uuid;
  initial_cycle uuid;
  due_at timestamptz:=paid_at+duty.cadence_days*interval '24 hours';
  event_key text:='purchase:'||purchase.id||':'||duty.cadence_days;
BEGIN
  IF draft#>'{context,bundleAllocations}' IS NOT NULL THEN
    draft:=jsonb_set(draft,'{context,purchaseSelection,subscription,cadenceDays}',to_jsonb(duty.cadence_days));
    SELECT public.subscription_bundle_template(jsonb_set(draft,'{context,purchaseSelection,lines}',
      jsonb_agg(CASE WHEN i=ANY(duty.source_ordinals) THEN item ELSE item||'{"mode":"one_time"}'::jsonb END ORDER BY i)))
      INTO template FROM jsonb_array_elements(draft#>'{context,purchaseSelection,lines}') WITH ORDINALITY AS selected(item,i);
  END IF;
  IF purchase.catalog_acceptance IS NOT NULL THEN
    basket:=public.catalog_retained_basket_v2(facts->'lines',true);
    SELECT CASE WHEN count(*)>0 THEN jsonb_build_object('schemaVersion',2,'lines',jsonb_agg(ref ORDER BY i)) END
      INTO accepted FROM jsonb_array_elements(purchase.catalog_acceptance->'lines') WITH ORDINALITY AS refs(ref,i)
      WHERE basket ? (ref->>'skuCode');
  END IF;
  INSERT INTO public.subscriptions(client_id,status,cadence_days,next_cycle_at,started_at,edit_window_hours)
    VALUES(purchase.client_id,'active',duty.cadence_days,due_at,paid_at,duty.edit_window_hours) RETURNING id INTO contract;
  INSERT INTO public.subscription_cycles(subscription_id,scheduled_at,status)
    VALUES(contract,paid_at,'paid') RETURNING id INTO initial_cycle;
  INSERT INTO public.subscription_renewal_terms(subscription_id,currency_code,stock_source_key,settlement_channel_key,
    unattended_charge_authorized_at,authorization_ref,payer_account_ref,catalog_acceptance,bundle_template)
    VALUES(contract,purchase.currency_code,facts->>'stockSourceKey',facts->>'settlementChannelKey',
      (facts->>'unattendedChargeAuthorizedAt')::timestamptz,facts->>'authorizationRef',facts->>'payerAccountRef',accepted,template);
  IF template IS NOT NULL THEN
    PERFORM public.subscription_project_bundle_stock(contract,template);
  ELSE
    INSERT INTO public.subscription_renewal_term_lines(subscription_id,line_ordinal,sku,quantity,unit_amount_minor)
      SELECT contract,(l->>'lineOrdinal')::integer,l->>'sku',(l->>'quantity')::integer,(l->>'unitAmountMinor')::bigint
      FROM jsonb_array_elements(facts->'lines') l;
  END IF;
  IF template IS NULL OR accepted IS NOT NULL THEN
    INSERT INTO public.subscription_lines(subscription_id,variant_id,quantity,sort_order,is_addon,unit_price_minor,currency_code)
      SELECT contract,k.id,l.quantity,l.line_ordinal-1,
        CASE WHEN template IS NOT NULL THEN false
          ELSE coalesce((SELECT bool_or((p->>'isAddon')::boolean)
            FROM jsonb_array_elements(facts#>'{renewalTerms,linePricing}') p WHERE p->>'sku'=l.sku),false) END,
        l.unit_amount_minor,purchase.currency_code
      FROM public.subscription_renewal_term_lines l JOIN public.catalog_skus k ON k.sku=l.sku
      WHERE l.subscription_id=contract;
    PERFORM public.catalog_bind_template_v2(contract,accepted,basket);
  END IF;
  -- A legacy repair may claim the raw mirror as a subscription credential.
  -- For a shared card retain only its ID and use the exact group link instead.
  INSERT INTO public.subscription_method_states(subscription_id,health_state,method_ref,evidence_ref,method_kind,provider_kind)
    VALUES(contract,'healthy',CASE WHEN duty.payment_method_ref_id IS NULL THEN facts->>'methodRef' END,
      facts->>'methodEvidenceRef',CASE WHEN duty.payment_method_ref_id IS NOT NULL THEN 'card' END,
      CASE WHEN duty.payment_method_ref_id IS NOT NULL THEN facts->>'settlementChannelKey' END);
  INSERT INTO public.subscription_method_state_events(event_key,subscription_id,input)
    VALUES(event_key,contract,jsonb_build_object('methodRef',facts->>'methodRef','healthState','healthy',
      'evidenceRef',facts->>'methodEvidenceRef'));
  UPDATE public.subscription_purchase_groups SET status='active',subscription_id=contract,cycle_id=initial_cycle,failure_code=NULL
    WHERE order_id=purchase.id AND cadence_days=duty.cadence_days;
  SELECT next_cycle_at INTO due_at FROM public.subscriptions WHERE id=contract;
  INSERT INTO public.subscription_events(subscription_id,event_type,idempotency_key,payload,occurred_at)
    VALUES(contract,'subscription.activated',event_key,jsonb_build_object('orderId',purchase.id,
      'cadenceDays',duty.cadence_days,'nextCycleAt',due_at,'repaired',duty.failure_code IS NOT NULL),paid_at);
  RETURN initial_cycle;
END;
$$;

CREATE OR REPLACE FUNCTION public.subscription_resume_purchase_groups(p_order_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  purchase public.commerce_orders;
  activation public.subscription_activations;
  intent public.commerce_settlement_intents;
  duty public.subscription_purchase_groups;
  initial_cycle uuid;
  replay boolean:=true;
  failed_constraint text;
  result jsonb;
BEGIN
  SELECT * INTO purchase FROM public.commerce_orders WHERE id=p_order_id FOR UPDATE;
  SELECT * INTO activation FROM public.subscription_activations WHERE order_id=p_order_id FOR UPDATE;
  SELECT * INTO intent FROM public.commerce_settlement_intents WHERE order_id=p_order_id FOR UPDATE;
  IF NOT EXISTS(SELECT FROM public.subscription_purchase_groups WHERE order_id=p_order_id)
    OR EXISTS(SELECT FROM public.subscription_purchase_groups WHERE order_id=p_order_id AND status<>'refunded'
      AND (purchase_facts IS NULL OR activation.state='compensated'))
    OR activation.id IS NULL OR purchase.client_id IS DISTINCT FROM activation.client_id
    OR intent.status IS DISTINCT FROM 'settled' OR intent.channel_key IS NULL
    OR (intent.channel_key<>'sandbox'
      AND intent.channel_key IS DISTINCT FROM purchase.metadata#>>'{orderDraftSnapshot,context,paymentScope,channelKey}')
    OR EXISTS (SELECT FROM public.subscription_purchase_groups g WHERE g.order_id=p_order_id AND g.status='pending'
      AND (g.purchase_facts->>'settlementChannelKey' IS DISTINCT FROM intent.channel_key
        OR (g.payment_method_ref_id IS NOT NULL) IS DISTINCT FROM (intent.channel_key<>'sandbox'))) THEN
    RAISE EXCEPTION 'subscription_purchase_groups_not_ready' USING ERRCODE='22023';
  END IF;
  FOR duty IN SELECT * FROM public.subscription_purchase_groups WHERE order_id=p_order_id AND status='pending'
    ORDER BY (cadence_days=activation.cadence_days) DESC,cadence_days FOR UPDATE LOOP
    IF purchase.status NOT IN ('paid','fulfillment_pending','fulfilled') OR EXISTS(
      SELECT FROM public.payment_order_refund_requests r CROSS JOIN LATERAL jsonb_array_elements(r.positions) pos
      WHERE r.intent_id=intent.id AND r.status<>'refused' AND (pos->>'sourceOrdinal')::integer=ANY(duty.source_ordinals)
    ) THEN
      UPDATE public.subscription_purchase_groups SET failure_code='refund_reconciliation_required'
        WHERE order_id=p_order_id AND cadence_days=duty.cadence_days;
      CONTINUE;
    END IF;
    IF duty.payment_method_ref_id IS NOT NULL THEN
      -- A previous callback may have registered the duty before revocation.
      PERFORM 1 FROM public.payment_method_refs m WHERE m.id=duty.payment_method_ref_id
        AND m.client_id=purchase.client_id AND m.subscription_id IS NULL AND m.provider_kind=intent.channel_key
        AND m.provider_method_ref=public.commerce_checkout_offline_card_method(intent.id)
        AND m.provider_customer_ref=duty.purchase_facts->>'payerAccountRef' AND m.active AND m.status='active'
        AND (m.expires_at IS NULL OR m.expires_at>now())
        AND coalesce(m.consent_snapshot->>'recurringModel','O')='O' FOR SHARE;
      IF NOT FOUND THEN
        UPDATE public.subscription_purchase_groups SET failure_code='payment_method_unavailable'
          WHERE order_id=p_order_id AND cadence_days=duty.cadence_days;
        CONTINUE;
      END IF;
    END IF;
    BEGIN
      initial_cycle:=public.subscription_write_purchase_group(purchase,duty,intent.settled_at);
      IF activation.state='provisional' THEN
        UPDATE public.commerce_orders SET subscription_cycle_id=initial_cycle WHERE id=p_order_id;
        UPDATE public.subscription_activations SET state='active',activated_at=intent.settled_at,
          subscription_id=(SELECT subscription_id FROM public.subscription_cycles WHERE id=initial_cycle),
          activation_idempotency_key=duty.activation_key,repaired=duty.failure_code IS NOT NULL,
          payment_fingerprint=encode(sha256(convert_to(coalesce(intent.external_ref,intent.id::text),'UTF8')),'hex')
          WHERE order_id=p_order_id RETURNING * INTO activation;
      END IF;
      replay:=false;
    EXCEPTION WHEN data_exception OR integrity_constraint_violation OR raise_exception OR lock_not_available THEN
      GET STACKED DIAGNOSTICS failed_constraint=CONSTRAINT_NAME;
      IF failed_constraint='subscription_activations_activation_idempotency_key_key' THEN
        RAISE EXCEPTION 'subscription_activation_key_conflict' USING ERRCODE='23505';
      END IF;
      UPDATE public.subscription_purchase_groups SET failure_code=SQLSTATE
        WHERE order_id=p_order_id AND cadence_days=duty.cadence_days;
    END;
  END LOOP;
  SELECT jsonb_agg(jsonb_build_object('cadenceDays',cadence_days,'status',status,'failureCode',failure_code,
    'subscriptionId',subscription_id,'cycleId',cycle_id,'sourceOrdinals',source_ordinals)
    ORDER BY (cadence_days=activation.cadence_days) DESC,cadence_days)
    INTO result FROM public.subscription_purchase_groups WHERE order_id=p_order_id;
  RETURN jsonb_build_object('activation',public.subscription_activation_answer(activation,replay),'groups',result);
END;
$$;
