-- Opt in by retaining the same source selection in both native checkout documents.
-- The array index binds each opaque key to a priced source line. A key never selects a price.
CREATE FUNCTION public.commerce_checkout_purchase_selection_v2(p_quote_snapshot jsonb,p_draft jsonb)
RETURNS jsonb LANGUAGE plpgsql IMMUTABLE SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  quote jsonb:=p_quote_snapshot->'quote';
  context jsonb:=p_draft->'context';
  selection jsonb:=context->'purchaseSelection';
  plan jsonb:=selection->'subscription';
  recurring boolean;
  component text;
BEGIN
  IF selection IS NULL AND quote#>'{context,purchaseSelection}' IS NULL THEN RETURN NULL; END IF;
  IF jsonb_typeof(selection) IS DISTINCT FROM 'object'
    OR selection->'schemaVersion' IS DISTINCT FROM '2'::jsonb
    OR p_draft->'taxIncluded' IS DISTINCT FROM 'true'::jsonb
    OR selection - ARRAY['schemaVersion','configuration','lines','subscription'] <> '{}'::jsonb
    OR jsonb_typeof(selection->'configuration') IS DISTINCT FROM 'string'
    OR selection->>'configuration' !~ '^[A-Za-z0-9_-]{1,64}$'
    OR jsonb_typeof(selection->'lines') IS DISTINCT FROM 'array'
    OR jsonb_typeof(p_draft->'lines') IS DISTINCT FROM 'array'
    OR jsonb_array_length(selection->'lines') NOT BETWEEN 1 AND 50
    OR jsonb_array_length(selection->'lines') IS DISTINCT FROM jsonb_array_length(p_draft->'lines')
    OR (quote->'context',quote->'lines',quote->'discounts',quote->'currency',quote->'taxIncluded') IS DISTINCT FROM
       (context,p_draft->'lines',p_draft->'discounts',p_draft->'currency',p_draft->'taxIncluded') THEN
    RAISE EXCEPTION 'commerce_order_draft_invalid_purchase_selection' USING ERRCODE='22023';
  END IF;
  FOREACH component IN ARRAY ARRAY['subtotalGross','discountTotalGross','shippingGross','shippingDiscountGross',
                                    'totalGross','netTotal','taxTotal'] LOOP
    IF quote->component IS DISTINCT FROM p_draft->'totals'->component THEN
      RAISE EXCEPTION 'commerce_order_draft_invalid_purchase_selection' USING ERRCODE='22023';
    END IF;
  END LOOP;
  IF EXISTS (
    SELECT 1 FROM jsonb_array_elements(selection->'lines') WITH ORDINALITY AS selected(item,ordinal)
    JOIN jsonb_array_elements(p_draft->'lines') WITH ORDINALITY AS priced(line,ordinal) USING (ordinal)
    WHERE jsonb_typeof(item) IS DISTINCT FROM 'object'
      OR item - ARRAY['lineKey','sku','quantity','mode'] <> '{}'::jsonb
      OR jsonb_typeof(item->'lineKey') IS DISTINCT FROM 'string' OR item->>'lineKey' !~ '^[A-Za-z0-9_-]{1,64}$'
      OR jsonb_typeof(item->'sku') IS DISTINCT FROM 'string' OR item->>'sku' !~ '^[A-Za-z0-9._:-]{1,160}$'
      OR jsonb_typeof(item->'quantity') IS DISTINCT FROM 'number' OR item->>'quantity' !~ '^[1-9][0-9]?$'
      OR NOT coalesce(item->>'mode' IN ('one_time','subscription'),false)
      OR (item->'sku',item->'quantity') IS DISTINCT FROM (line->'sku',line->'quantity')
      OR jsonb_typeof(line#>'{unitPriceGross,amountMinor}') IS DISTINCT FROM 'number'
      OR jsonb_typeof(line#>'{lineSubtotalGross,amountMinor}') IS DISTINCT FROM 'number'
      OR line#>'{unitPriceGross,currency}' IS DISTINCT FROM p_draft->'currency'
      OR line#>'{lineSubtotalGross,currency}' IS DISTINCT FROM p_draft->'currency'
      OR (line ? 'catalogFacts' AND (line#>'{catalogFacts,mode}' IS DISTINCT FROM item->'mode'
        OR (line#>>'{catalogFacts,version}'='catalog_facts_v2' AND item->>'mode'<>'subscription')))
  ) OR EXISTS (
    SELECT 1 FROM jsonb_array_elements(selection->'lines') item
    HAVING count(*)<>count(DISTINCT item->>'lineKey') OR count(*)<>count(DISTINCT (item->>'sku',item->>'mode'))
  ) THEN
    RAISE EXCEPTION 'commerce_order_draft_invalid_purchase_selection' USING ERRCODE='22023';
  END IF;
  recurring:=(selection->'lines') @> '[{"mode":"subscription"}]'::jsonb;
  IF recurring IS DISTINCT FROM (plan IS NOT NULL)
    OR context->>'mode' IS DISTINCT FROM (CASE WHEN recurring THEN 'subscription' ELSE 'one_time' END)
    OR (NOT recurring AND context->'cadenceDays'<>'null'::jsonb)
    OR (recurring AND (
      jsonb_typeof(plan) IS DISTINCT FROM 'object' OR plan - ARRAY['offerVersion','cadenceDays'] <> '{}'::jsonb
      OR plan->>'offerVersion' IS DISTINCT FROM 'classic'
      OR jsonb_typeof(plan->'cadenceDays') IS DISTINCT FROM 'number'
      OR plan->>'cadenceDays' !~ '^[1-9][0-9]{0,3}$' OR (plan->>'cadenceDays')::numeric>3660
      OR context->'cadenceDays' IS DISTINCT FROM plan->'cadenceDays')) THEN
    RAISE EXCEPTION 'commerce_order_draft_invalid_purchase_selection' USING ERRCODE='22023';
  END IF;
  IF recurring AND (selection->'lines') @> '[{"mode":"one_time"}]'::jsonb AND (
    coalesce(context->'promoCodes','[]'::jsonb)<>'[]'::jsonb OR context ?| ARRAY['acquisitionTerms','starterPack']
    OR context#>'{starterRenewalTerms,starterPack}' IS NOT NULL
    OR p_draft->'discounts' IS DISTINCT FROM '[]'::jsonb
    OR p_draft#>'{totals,discountTotalGross,amountMinor}' IS DISTINCT FROM '0'::jsonb
    OR coalesce(p_draft#>'{totals,shippingDiscountGross,amountMinor}','0'::jsonb)<>'0'::jsonb) THEN
    RAISE EXCEPTION 'commerce_order_draft_mixed_promotion_unsupported' USING ERRCODE='22023';
  END IF;
  RETURN selection;
END;
$$;

-- Called under the original order and activation locks. Retain the whole receipt,
-- including one-time items. Derive a separate renewal basket only after proving
-- every paid item and its original source ordinal against the immutable quote.
CREATE FUNCTION public.subscription_renewal_registration__purchase_selection(p_order public.commerce_orders,p_facts jsonb)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  snapshot jsonb:=p_order.metadata->'quoteSnapshot';
  draft jsonb:=p_order.metadata->'orderDraftSnapshot';
  selection jsonb:=public.commerce_checkout_purchase_selection_v2(snapshot,draft);
  receipt public.commerce_order_draft_receipts;
  source_lines jsonb;
  paid_lines jsonb;
  expected_lines jsonb;
  expected_pricing jsonb;
  actual_pricing jsonb;
  shipping_terms jsonb:=draft#>'{context,shippingTerms}';
  recurring_subtotal numeric;
  expected_shipping numeric;
BEGIN
  SELECT * INTO receipt FROM public.commerce_order_draft_receipts WHERE order_id=p_order.id;
  IF selection IS NULL AND receipt.response_payload#>'{orderDraft,quoteSnapshot,quote,context,purchaseSelection}' IS NULL THEN
    RETURN NULL;
  END IF;
  IF selection IS NULL OR NOT (selection ? 'subscription')
    OR receipt.response_payload#>'{orderDraft,quoteSnapshot}' IS DISTINCT FROM snapshot
    OR receipt.request_fingerprint IS DISTINCT FROM md5(snapshot::text||'|'||draft::text||'|'||coalesce(p_order.client_id::text,''))
    OR draft#>'{totals,totalGross}' IS DISTINCT FROM jsonb_build_object('amountMinor',p_order.total_amount_minor,'currency',p_order.currency_code)
    OR p_facts->>'currency' IS DISTINCT FROM p_order.currency_code
    -- A missing renewal pricing mode retains the paid gross basis.
    OR coalesce(p_facts#>'{renewalTerms,pricingMode}','"gross_fixed"'::jsonb) <> '"gross_fixed"'::jsonb
    OR p_facts#>'{renewalTerms,shippingTerms}' IS DISTINCT FROM shipping_terms
    OR p_facts->'cadenceDays' IS DISTINCT FROM selection#>'{subscription,cadenceDays}'
    OR public.catalog_order_evidence_v2(p_order.id,p_order.metadata,p_order.catalog_acceptance,false) IS NULL
    OR ((selection->'lines') @> '[{"mode":"one_time"}]'::jsonb AND (
      p_facts->'acquisitionRef' IS DISTINCT FROM 'null'::jsonb OR p_facts#>'{renewalTerms,starterPack}' IS NOT NULL)) THEN
    RAISE EXCEPTION 'subscription_renewal_purchase_selection_mismatch' USING ERRCODE='22023';
  END IF;

  -- Compare the original source prices, never current prices or publication eligibility.
  SELECT jsonb_agg(jsonb_build_array(ordinal,item->'sku',item->'quantity',line#>'{unitPriceGross,amountMinor}',
      line#>'{lineSubtotalGross,amountMinor}') ORDER BY ordinal),
    jsonb_agg(jsonb_build_object('lineOrdinal',ordinal,'sku',item->'sku','quantity',item->'quantity',
      'unitAmountMinor',line#>'{unitPriceGross,amountMinor}') ORDER BY ordinal) FILTER (WHERE item->>'mode'='subscription'),
    jsonb_agg(jsonb_build_object('sku',item->'sku','quantity',item->'quantity','unitAmountMinor',line#>'{unitPriceGross,amountMinor}',
      'quoteLine',line) ORDER BY ordinal) FILTER (WHERE item->>'mode'='subscription'),
    sum((item->>'quantity')::numeric * (line#>>'{unitPriceGross,amountMinor}')::numeric) FILTER (WHERE item->>'mode'='subscription')
  INTO source_lines,expected_lines,expected_pricing,recurring_subtotal
  FROM jsonb_array_elements(selection->'lines') WITH ORDINALITY AS selected(item,ordinal)
  JOIN jsonb_array_elements(draft->'lines') WITH ORDINALITY AS priced(line,ordinal) USING (ordinal);

  -- Flat shipping and the acquisition writer retain the paid charge. Otherwise
  -- only recurring items count towards the accepted free shipping threshold.
  expected_shipping:=CASE
    WHEN shipping_terms IS NULL OR jsonb_typeof(draft#>'{context,acquisitionTerms}')='object' THEN
      coalesce((draft#>>'{totals,shippingGross,amountMinor}')::numeric,0)
        - coalesce((draft#>>'{totals,shippingDiscountGross,amountMinor}')::numeric,0)
    WHEN recurring_subtotal >= (shipping_terms->>'freeThresholdMinor')::numeric THEN 0
    ELSE (shipping_terms->>'flatMinor')::numeric END;
  IF p_facts->'shippingAmountMinor' IS DISTINCT FROM to_jsonb(expected_shipping) THEN
    RAISE EXCEPTION 'subscription_renewal_purchase_selection_mismatch' USING ERRCODE='22023';
  END IF;

  -- The promoted writer may split a source into two effective prices. Reassemble
  -- only that source, without duplicating its VAT allocation or grouping by SKU alone.
  SELECT jsonb_agg(jsonb_build_array(ordinal,sku,quantity,unit,subtotal) ORDER BY ordinal) INTO paid_lines
  FROM (
    SELECT coalesce(i.source_line_ordinal,i.line_ordinal) ordinal,k.sku,sum(i.quantity) quantity,
      coalesce(i.catalog_unit_amount_minor,i.unit_amount_minor) unit,
      sum(coalesce(i.catalog_line_amount_minor,i.line_amount_minor)) subtotal
    FROM public.commerce_order_items i JOIN public.catalog_skus k ON k.id=i.sku_id
    WHERE i.order_id=p_order.id
    GROUP BY 1,2,4
    HAVING bool_and((i.source_line_ordinal IS NOT NULL) = ((draft#>>'{totals,discountTotalGross,amountMinor}')::bigint>0))
  ) items;

  IF p_facts#>'{renewalTerms,linePricing}' IS NOT NULL THEN
    SELECT jsonb_agg(price-'isAddon' ORDER BY ordinal) INTO actual_pricing
    FROM jsonb_array_elements(p_facts#>'{renewalTerms,linePricing}') WITH ORDINALITY AS pricing(price,ordinal);
    IF actual_pricing IS DISTINCT FROM expected_pricing THEN
      RAISE EXCEPTION 'subscription_renewal_purchase_selection_mismatch' USING ERRCODE='22023';
    END IF;
  END IF;
  IF p_facts->'lines' IS DISTINCT FROM expected_lines OR paid_lines IS DISTINCT FROM source_lines OR EXISTS (
    SELECT 1 FROM jsonb_array_elements(p_order.catalog_acceptance#>'{admission,lineBindings}') binding
    WHERE binding->'mode' IS DISTINCT FROM selection->'lines'->((binding->>'sourceOrdinal')::integer-1)->'mode'
  ) THEN
    RAISE EXCEPTION 'subscription_renewal_purchase_selection_mismatch' USING ERRCODE='22023';
  END IF;
  RETURN public.catalog_retained_basket_v2(expected_lines,true);
END;
$$;

REVOKE ALL ON FUNCTION public.commerce_checkout_purchase_selection_v2(jsonb,jsonb),
  public.subscription_renewal_registration__purchase_selection(public.commerce_orders,jsonb) FROM PUBLIC;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='anon') THEN
  EXECUTE 'REVOKE ALL ON FUNCTION public.commerce_checkout_purchase_selection_v2(jsonb,jsonb),
    public.subscription_renewal_registration__purchase_selection(public.commerce_orders,jsonb) FROM anon';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='authenticated') THEN
  EXECUTE 'REVOKE ALL ON FUNCTION public.commerce_checkout_purchase_selection_v2(jsonb,jsonb),
    public.subscription_renewal_registration__purchase_selection(public.commerce_orders,jsonb) FROM authenticated';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='service_role') THEN
  EXECUTE 'REVOKE ALL ON FUNCTION public.commerce_checkout_purchase_selection_v2(jsonb,jsonb),
    public.subscription_renewal_registration__purchase_selection(public.commerce_orders,jsonb) FROM service_role';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='service_role') THEN
  EXECUTE 'GRANT EXECUTE ON FUNCTION public.commerce_checkout_purchase_selection_v2(jsonb,jsonb) TO service_role';
END IF; END; $$;

-- Preserve native replay before fresh validation, including the original v1 fingerprint.
CREATE OR REPLACE FUNCTION public.commerce_create_order_draft_with_outbox(
  p_idempotency_key text,
  p_quote_snapshot jsonb,
  p_order_draft_snapshot jsonb,
  p_client_id uuid DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_fingerprint text;
  v_order_id uuid;
  v_response jsonb;
  v_line jsonb;
  v_line_ordinal integer := 0;
  v_sku_id uuid;
  v_expected_price integer;
  v_quantity integer;
  v_unit_price integer;
  v_line_amount integer;
  v_mode text;
  v_selection jsonb;
  v_currency text;
  v_total bigint;
  v_pricing_at timestamptz;
  v_derived_prices integer[];
  v_tax_included boolean := true;
  v_tax_minor integer := 0;
  v_tax_text text;
  v_tax_calculation_id uuid;
  v_tax_calc_text text;
BEGIN
  IF p_idempotency_key IS NULL
     OR char_length(btrim(p_idempotency_key)) NOT BETWEEN 8 AND 120 THEN
    RAISE EXCEPTION 'commerce_order_draft_invalid_idempotency_key' USING ERRCODE = '22023';
  END IF;
  IF p_quote_snapshot IS NULL OR jsonb_typeof(p_quote_snapshot) <> 'object'
     OR p_order_draft_snapshot IS NULL OR jsonb_typeof(p_order_draft_snapshot) <> 'object'
     OR p_order_draft_snapshot->>'contractVersion' <> 'commerce.v0'
     OR p_order_draft_snapshot->>'source' <> 'commerce.order_draft.bff.v0'
     OR p_order_draft_snapshot->>'status' <> 'draft'
     OR p_order_draft_snapshot->>'paymentStatus' <> 'not_started'
     OR jsonb_typeof(p_order_draft_snapshot->'lines') <> 'array'
     OR jsonb_array_length(p_order_draft_snapshot->'lines') = 0 THEN
    RAISE EXCEPTION 'commerce_order_draft_invalid_snapshot' USING ERRCODE = '22023';
  END IF;
  IF p_client_id IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM public.clients WHERE id = p_client_id) THEN
    RAISE EXCEPTION 'commerce_order_draft_unknown_client' USING ERRCODE = '22023';
  END IF;

  v_mode := COALESCE(p_order_draft_snapshot#>>'{context,mode}', 'one_time');
  IF v_mode NOT IN ('one_time', 'subscription') THEN
    RAISE EXCEPTION 'commerce_order_draft_invalid_mode' USING ERRCODE = '22023';
  END IF;
  v_currency := p_order_draft_snapshot->>'currency';
  v_tax_included := CASE
    WHEN p_order_draft_snapshot->'taxIncluded' = 'false'::jsonb THEN false
    ELSE true
  END;
  IF NOT v_tax_included THEN
    v_tax_text := NULLIF(p_order_draft_snapshot#>>'{totals,taxTotal,amountMinor}', '');
    IF v_tax_text IS NOT NULL THEN
      IF NOT pg_catalog.pg_input_is_valid(v_tax_text, 'pg_catalog.int4') THEN
        RAISE EXCEPTION 'commerce_order_draft_invalid_snapshot' USING ERRCODE = '22023';
      END IF;
      v_tax_minor := v_tax_text::integer;
      IF v_tax_minor < 0 THEN
        RAISE EXCEPTION 'commerce_order_draft_invalid_snapshot' USING ERRCODE = '22023';
      END IF;
    END IF;
  END IF;
  v_tax_calc_text := NULLIF(p_order_draft_snapshot#>>'{context,taxCalculationId}', '');
  IF v_tax_calc_text IS NOT NULL THEN
    IF NOT pg_catalog.pg_input_is_valid(v_tax_calc_text, 'pg_catalog.uuid') THEN
      RAISE EXCEPTION 'commerce_order_draft_invalid_snapshot' USING ERRCODE = '22023';
    END IF;
    v_tax_calculation_id := v_tax_calc_text::uuid;
  END IF;

  v_fingerprint := md5(
    p_quote_snapshot::text || '|' || p_order_draft_snapshot::text || '|'
    || COALESCE(p_client_id::text, '')
  );

  v_response := public.catalog_admission_replay_order_draft(p_idempotency_key, p_client_id, 'native-draft', v_fingerprint);
  IF v_response IS NOT NULL THEN RETURN v_response; END IF;
  PERFORM public.catalog_admission_check_legacy_draft(p_idempotency_key,p_order_draft_snapshot,p_client_id,true);

  IF p_order_draft_snapshot#>'{context,purchaseSelection}' IS NOT NULL
    OR p_quote_snapshot#>'{quote,context,purchaseSelection}' IS NOT NULL THEN
    v_selection:=public.commerce_checkout_purchase_selection_v2(p_quote_snapshot,p_order_draft_snapshot);
  END IF;
  v_pricing_at := now();
  v_total := (p_order_draft_snapshot#>>'{totals,totalGross,amountMinor}')::bigint;
  FOR v_line IN
    SELECT value FROM jsonb_array_elements(p_order_draft_snapshot->'lines')
  LOOP
    v_line_ordinal := v_line_ordinal + 1;
    v_quantity := (v_line->>'quantity')::integer;
    v_unit_price := (v_line#>>'{unitPriceGross,amountMinor}')::integer;
    v_line_amount := (v_line#>>'{lineSubtotalGross,amountMinor}')::integer;
    IF v_quantity <= 0 OR v_unit_price < 0 OR v_line_amount <> v_quantity * v_unit_price THEN
      RAISE EXCEPTION 'commerce_order_draft_invalid_line' USING ERRCODE = '22023';
    END IF;

    -- Derived prices are indexed by full source ordinal, even when the first line is purchased once.
    IF v_selection IS NOT NULL THEN v_mode:=(v_selection->'lines'->(v_line_ordinal-1))->>'mode'; END IF;
    IF v_line_ordinal=1 AND (v_mode='subscription' OR v_selection ? 'subscription') AND (
      (p_order_draft_snapshot->'lines') @> '[{"catalogFacts":{"version":"catalog_facts_v2"}}]'::jsonb
      OR (p_quote_snapshot#>'{quote,lines}') @> '[{"catalogFacts":{"version":"catalog_facts_v2"}}]'::jsonb
    ) THEN
      v_derived_prices := public.catalog_admission_derived_subscription_prices(
        v_currency, p_quote_snapshot, p_order_draft_snapshot, v_pricing_at
      );
    END IF;
    IF v_mode = 'subscription' THEN
      IF v_derived_prices IS NOT NULL AND (
        v_line#>>'{catalogFacts,version}' = 'catalog_facts_v2'
        OR ((p_quote_snapshot#>'{quote,lines}') -> (v_line_ordinal - 1))#>>'{catalogFacts,version}' = 'catalog_facts_v2'
      ) THEN
        IF v_derived_prices[v_line_ordinal] IS NULL OR v_derived_prices[v_line_ordinal] IS DISTINCT FROM v_unit_price
          OR NOT EXISTS (
            SELECT 1 FROM public.price_entries b
            JOIN public.price_lists l ON l.id = b.price_list_id
            WHERE b.id = CASE WHEN pg_catalog.pg_input_is_valid(v_line#>>'{catalogFacts,basePriceEntryId}', 'pg_catalog.uuid')
              THEN (v_line#>>'{catalogFacts,basePriceEntryId}')::uuid END
              AND ((v_tax_included AND COALESCE(l.amount_basis, 'tax_inclusive') = 'tax_inclusive')
                OR (NOT v_tax_included AND l.amount_basis = 'tax_exclusive'))
          ) THEN
          RAISE EXCEPTION 'commerce_order_draft_catalog_price_changed' USING ERRCODE = '22023';
        END IF;
        CONTINUE;
      END IF;
    END IF;

    SELECT sku.id, price.unit_price_minor
      INTO v_sku_id, v_expected_price
      FROM public.catalog_skus AS sku
      JOIN public.catalog_products AS product
        ON product.id = sku.product_id AND product.status = 'active'
      JOIN public.price_entries AS price
        ON price.variant_id = sku.id
       AND price.active
       AND price.mode IN (v_mode, 'any')
       AND price.min_qty <= v_quantity
       AND price.valid_from <= now()
       AND (price.valid_to IS NULL OR price.valid_to > now())
      JOIN public.price_lists AS price_list
        ON price_list.id = price.price_list_id
       AND price_list.status = 'active'
       AND price_list.currency = v_currency
       AND price_list.valid_from <= now()
       AND (price_list.valid_to IS NULL OR price_list.valid_to > now())
       AND price.amount_kind = CASE COALESCE(price_list.amount_basis, 'tax_inclusive')
             WHEN 'tax_exclusive' THEN 'net'
             ELSE 'gross'
           END
       AND (
         (v_tax_included AND COALESCE(price_list.amount_basis, 'tax_inclusive') = 'tax_inclusive')
         OR (NOT v_tax_included AND price_list.amount_basis = 'tax_exclusive')
       )
     WHERE sku.sku = v_line->>'sku'
       AND sku.status = 'active'
       AND COALESCE(product.publication_facts->>'lifecycleState', 'active') = 'active'
       AND COALESCE(sku.publication_facts->>'lifecycleState', 'active') = 'active'
       AND v_quantity >= sku.min_order_qty
       AND (v_mode <> 'subscription' OR sku.sellable_in_subscription)
       AND (v_mode <> 'one_time' OR sku.sellable_standalone)
     ORDER BY (price.mode = v_mode) DESC, price.min_qty DESC, price.id
     LIMIT 1;
    IF NOT FOUND OR v_expected_price <> v_unit_price THEN
      RAISE EXCEPTION 'commerce_order_draft_catalog_price_changed' USING ERRCODE = '22023';
    END IF;
  END LOOP;

  INSERT INTO public.commerce_orders (
    client_id, status, currency_code, total_amount_minor, tax_minor, tax_calculation_id, metadata
  ) VALUES (
    p_client_id, 'pending_payment', v_currency, v_total, v_tax_minor, v_tax_calculation_id,
    jsonb_build_object(
      'paymentStatus', 'not_started',
      'quoteSnapshot', p_quote_snapshot,
      'orderDraftSnapshot', p_order_draft_snapshot
    )
  ) RETURNING id INTO v_order_id;

  v_line_ordinal := 0;
  FOR v_line IN
    SELECT value FROM jsonb_array_elements(p_order_draft_snapshot->'lines')
  LOOP
    v_line_ordinal := v_line_ordinal + 1;
    SELECT id INTO v_sku_id FROM public.catalog_skus WHERE sku = v_line->>'sku';
    v_quantity := (v_line->>'quantity')::integer;
    v_unit_price := (v_line#>>'{unitPriceGross,amountMinor}')::integer;
    v_line_amount := (v_line#>>'{lineSubtotalGross,amountMinor}')::integer;
    INSERT INTO public.commerce_order_items (
      order_id, sku_id, line_ordinal, quantity, unit_amount_minor, line_amount_minor
    ) VALUES (
      v_order_id, v_sku_id, v_line_ordinal, v_quantity, v_unit_price, v_line_amount
    );
  END LOOP;

  v_response := jsonb_build_object(
    'contractVersion', 'commerce.v0',
    'orderDraft', jsonb_build_object(
      'orderId', 'order_' || v_order_id::text,
      'status', 'draft',
      'paymentStatus', 'not_started',
      'idempotencyKey', p_idempotency_key,
      'quoteSnapshot', p_quote_snapshot,
      'replayed', false
    )
  );

  INSERT INTO public.outbox_events (
    aggregate_type, aggregate_id, event_type, idempotency_key, payload, metadata
  ) VALUES (
    'commerce_order', v_order_id, 'commerce.order_draft.created', p_idempotency_key,
    jsonb_build_object(
      'orderId', 'order_' || v_order_id::text,
      'orderUuid', v_order_id,
      'quoteSnapshot', p_quote_snapshot,
      'orderDraftSnapshot', p_order_draft_snapshot
    ),
    jsonb_build_object('boundary', 'commerce_create_order_draft_with_outbox')
  );

  INSERT INTO public.commerce_order_draft_receipts (
    idempotency_key, request_fingerprint, order_id, response_payload
  ) VALUES (
    p_idempotency_key, v_fingerprint, v_order_id, v_response
  );
  RETURN v_response;
END;
$$;

CREATE OR REPLACE FUNCTION public.subscription_register_renewal_purchase(p_order_id uuid, p_facts jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_locked record;
  v_result jsonb;
BEGIN
  SELECT * INTO v_locked FROM public.subscription_renewal_registration__lock(p_order_id);
  PERFORM public.subscription_register_renewal_purchase__validate(p_facts, v_locked.v_order, v_locked.v_activation);
  PERFORM public.subscription_renewal_registration__validate_lines(p_facts);
  PERFORM public.subscription_renewal_registration__purchase_selection(v_locked.v_order,p_facts);
  v_result := public.subscription_register_renewal_purchase__store(p_order_id, p_facts, v_locked.v_activation);
  RETURN v_result;
END;
$$;

CREATE OR REPLACE FUNCTION public.subscription_register_renewal_purchase_with_shipping(p_order_id uuid, p_facts jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_locked record;
  v_result jsonb;
BEGIN
  SELECT * INTO v_locked FROM public.subscription_renewal_registration__lock(p_order_id);
  PERFORM public.subscription_register_renewal_purchase_with_shipping__validate(p_facts, v_locked.v_order, v_locked.v_activation);
  PERFORM public.subscription_renewal_registration__validate_lines(p_facts);
  p_facts := public.subscription_register_renewal_purchase_with_shipping__normalize(p_facts, v_locked.v_activation);
  PERFORM public.subscription_renewal_registration__purchase_selection(v_locked.v_order,p_facts);
  v_result := public.subscription_register_renewal_purchase_with_shipping__store(p_order_id, p_facts, v_locked.v_activation);
  RETURN v_result;
END;
$$;

CREATE OR REPLACE FUNCTION public.subscription_complete_renewal_attachment(p_order_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE v_row public.subscription_renewal_attachments; v_activation public.subscription_activations; v_facts jsonb; v_acceptance jsonb; v_order public.commerce_orders; v_basket jsonb;
BEGIN
  SELECT * INTO v_order FROM public.commerce_orders WHERE id=p_order_id FOR UPDATE;
  v_acceptance:=v_order.catalog_acceptance;
  SELECT * INTO v_activation FROM public.subscription_activations WHERE order_id=p_order_id FOR UPDATE;
  SELECT * INTO v_row FROM public.subscription_renewal_attachments WHERE order_id=p_order_id FOR UPDATE;
  IF NOT FOUND OR v_row.subscription_id IS NULL OR v_activation.state IS DISTINCT FROM 'active' OR v_row.purchase_facts IS NULL THEN
    RAISE EXCEPTION 'subscription_renewal_attachment_not_ready' USING ERRCODE='22023'; END IF;
  IF v_row.completed_at IS NOT NULL THEN
    RETURN jsonb_build_object('subscriptionId',v_row.subscription_id,'replayed',true); END IF;
  v_facts:=v_row.purchase_facts;
  v_basket:=public.subscription_renewal_registration__purchase_selection(v_order,v_facts);
  IF v_acceptance IS NOT NULL THEN
    IF v_activation.subscription_id IS DISTINCT FROM v_row.subscription_id THEN
      RAISE EXCEPTION 'catalog_acceptance_line_mismatch' USING ERRCODE='22023',
      HINT='Use the pending attachment for the original activated order.'; END IF;
    PERFORM public.catalog_order_acceptance_final(p_order_id);
    IF v_basket IS NULL THEN
      v_basket:=public.catalog_order_basket_v2(p_order_id,v_order.metadata,false);
    ELSE
      -- The original admission (including its order-wide digest) stays on the order.
      -- Bind only the issuing references of governed recurring SKUs to the template.
      SELECT CASE WHEN count(*)>0 THEN jsonb_build_object('schemaVersion',2,'lines',jsonb_agg(ref ORDER BY ordinal)) END
        INTO v_acceptance FROM jsonb_array_elements(v_acceptance->'lines') WITH ORDINALITY AS refs(ref,ordinal)
        WHERE v_basket ? (ref->>'skuCode');
    END IF;
    IF v_basket IS NULL OR v_basket IS DISTINCT FROM public.catalog_retained_basket_v2(v_facts->'lines',true) THEN
      RAISE EXCEPTION 'catalog_acceptance_line_mismatch' USING ERRCODE='22023',
      HINT='Register renewal purchase facts with the original accepted draft SKU codes and quantities before activation.'; END IF;
    -- Native activation leaves the first template empty. Use the same frozen
    -- lines as the renewal terms and bind them before making completion durable.
    PERFORM 1 FROM public.subscriptions WHERE id=v_row.subscription_id FOR UPDATE;
    IF NOT EXISTS(SELECT 1 FROM public.subscription_lines WHERE subscription_id=v_row.subscription_id) THEN
      INSERT INTO public.subscription_lines(subscription_id,variant_id,quantity,sort_order,is_addon,unit_price_minor,currency_code)
      SELECT v_row.subscription_id,k.id,(l->>'quantity')::integer,(l->>'lineOrdinal')::integer-1,
        coalesce((SELECT (p->>'isAddon')::boolean FROM jsonb_array_elements(v_facts#>'{renewalTerms,linePricing}') p
          WHERE p->>'sku'=l->>'sku'),false),(l->>'unitAmountMinor')::bigint,v_facts->>'currency'
      FROM jsonb_array_elements(v_facts->'lines') l JOIN public.catalog_skus k ON k.sku=l->>'sku';
    END IF;
    PERFORM public.catalog_bind_template_v2(v_row.subscription_id,v_acceptance,v_basket);
  END IF;
  INSERT INTO public.subscription_renewal_terms(subscription_id,currency_code,stock_source_key,settlement_channel_key,
    unattended_charge_authorized_at,authorization_ref,payer_account_ref,catalog_acceptance)
    VALUES(v_row.subscription_id,v_facts->>'currency',v_facts->>'stockSourceKey',v_facts->>'settlementChannelKey',
      (v_facts->>'unattendedChargeAuthorizedAt')::timestamptz,v_facts->>'authorizationRef',v_facts->>'payerAccountRef',v_acceptance);
  INSERT INTO public.subscription_renewal_term_lines(subscription_id,line_ordinal,sku,quantity,unit_amount_minor)
    SELECT v_row.subscription_id,(value->>'lineOrdinal')::integer,value->>'sku',(value->>'quantity')::integer,
      (value->>'unitAmountMinor')::bigint FROM jsonb_array_elements(v_facts->'lines');
  INSERT INTO public.subscription_method_states(subscription_id,health_state,method_ref,evidence_ref)
    VALUES(v_row.subscription_id,'healthy',v_facts->>'methodRef',v_facts->>'methodEvidenceRef');
  IF v_facts->>'settlementChannelKey'<>'sandbox' THEN
    PERFORM public.payment_method_ref_switch_active('purchase:'||p_order_id::text,(v_facts->>'methodEvidenceRef')::uuid,v_row.subscription_id);
    PERFORM public.payment_method_ref_link_subscription_mirror('purchase:'||p_order_id::text,v_row.subscription_id,(v_facts->>'methodEvidenceRef')::uuid);
  END IF;
  INSERT INTO public.subscription_method_state_events(event_key,subscription_id,input)
    VALUES('purchase:'||p_order_id::text,v_row.subscription_id,jsonb_build_object('methodRef',v_facts->>'methodRef',
      'healthState','healthy','evidenceRef',v_facts->>'methodEvidenceRef'));
  UPDATE public.subscription_renewal_attachments SET completed_at=now() WHERE order_id=p_order_id;
  RETURN jsonb_build_object('subscriptionId',v_row.subscription_id,'replayed',false);
END; $$;

-- Keep the physical order outstanding until delivery. Only the completed handoff
-- follows the recurring projection through subsequent edits and graduations.
CREATE OR REPLACE FUNCTION public.catalog_bound_obligations_v2(p_sku_id uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE sku public.catalog_skus%ROWTYPE; obligations jsonb := '[]'; item record;
 marker jsonb; graduation jsonb; line jsonb; basis integer; codes text[]; manifest jsonb;
 basket jsonb; purchase_basket jsonb; unknown boolean := false;
BEGIN
 -- A filtered or non-owner read cannot prove absence.
 IF EXISTS(SELECT 1 FROM pg_class c WHERE c.oid=ANY(ARRAY[
  'public.catalog_products'::regclass,'public.catalog_skus'::regclass,'public.catalog_publications'::regclass,'public.catalog_publication_heads'::regclass,'public.catalog_sku_revisions'::regclass,
  'public.subscriptions'::regclass,'public.subscription_lines'::regclass,'public.subscription_renewal_terms'::regclass,'public.subscription_renewal_term_lines'::regclass,
  'public.subscription_activations'::regclass,'public.subscription_renewal_attachments'::regclass,'public.subscription_renewal_operations'::regclass,
  'public.subscription_renewal_outcomes'::regclass,'public.subscription_cycles'::regclass,'public.commerce_orders'::regclass,'public.commerce_order_items'::regclass,
  'public.commerce_order_draft_receipts'::regclass,
  'public.commerce_settlement_intents'::regclass,'public.commerce_order_holds'::regclass,'public.fulfillment_inventory_reservations'::regclass,
  'public.fulfillment_shipments'::regclass,'public.fulfillment_parcel_reservation_sets'::regclass,'public.fulfillment_parcel_lines'::regclass,
  'public.subscription_stock_wait_cases'::regclass,'public.subscription_events'::regclass,'public.subscription_edit_quotes'::regclass,
  'public.subscription_quote_previews'::regclass,'public.subscription_command_receipts'::regclass])
  AND (row_security_active(c.oid) OR NOT pg_has_role(current_user,c.relowner,'USAGE'))) THEN
  RETURN jsonb_build_object('schemaVersion',2,'outcome','unavailable','reason','catalog_obligation_evidence_unavailable');
 END IF;
 SELECT * INTO sku FROM public.catalog_skus WHERE id=p_sku_id;
 IF NOT FOUND THEN
  RETURN jsonb_build_object('schemaVersion',2,'outcome','unknown','reason','catalog_obligation_evidence_unknown');
 END IF;
 SELECT public.catalog_publication_read_manifest(p.product_id,p.canonical_state,p.digest) INTO manifest
 FROM public.catalog_publications p JOIN public.catalog_publication_heads h
  ON (h.product_id,h.publication_id,h.revision)=(p.product_id,p.id,p.revision)
 WHERE p.product_id=sku.product_id;
 IF manifest->'schemaVersion' IS DISTINCT FROM '3'::jsonb
  OR NOT EXISTS(SELECT 1 FROM jsonb_array_elements(manifest->'skus') e WHERE e->'skuId'=to_jsonb(sku.id)
   AND public.catalog_publication_read_sku_revision(sku.product_id,e)->>'code'=sku.sku)
 THEN
  RETURN jsonb_build_object('schemaVersion',2,'outcome','unknown','reason','catalog_obligation_evidence_unknown');
 END IF;
 IF EXISTS(SELECT 1 FROM public.subscriptions s
  LEFT JOIN public.subscription_renewal_terms t ON t.subscription_id=s.id
  WHERE s.status IN ('active','paused') AND (
   (t.subscription_id IS NULL AND NOT EXISTS(SELECT 1 FROM public.subscription_lines l WHERE l.subscription_id=s.id))
   OR (t.subscription_id IS NOT NULL AND (
      NOT EXISTS(SELECT 1 FROM public.subscription_renewal_term_lines l WHERE l.subscription_id=s.id)
      OR EXISTS(SELECT 1 FROM public.subscription_renewal_term_lines l WHERE l.subscription_id=s.id
       AND NOT EXISTS(SELECT 1 FROM public.catalog_skus k WHERE k.sku=l.sku)))))) THEN unknown:=true; END IF;
 FOR item IN
  SELECT s.id,sl.catalog_sku_revision_id AS revision FROM public.subscriptions s JOIN public.subscription_lines sl ON sl.subscription_id=s.id
   WHERE s.status IN ('active','paused') AND sl.variant_id=sku.id
  UNION
  SELECT s.id,NULL::uuid FROM public.subscriptions s JOIN public.subscription_renewal_term_lines tl ON tl.subscription_id=s.id
   WHERE s.status IN ('active','paused') AND tl.sku=sku.sku
 LOOP
  obligations:=obligations||jsonb_build_array(jsonb_build_object('family','template','sourceId',item.id,'subscriptionId',item.id,'skuId',sku.id,'skuCode',sku.sku,'skuRevisionId',item.revision));
 END LOOP;
 -- The pending order and its activation/attachment are alternative entry points
 -- to the same handoff. An attachment marker alone is insufficient.
 FOR item IN SELECT o.id,o.metadata,o.catalog_acceptance,a.subscription_id,s.template_version,t.purchase_facts,o AS original_order,
  a.state='active' AND t.completed_at IS NOT NULL AND t.subscription_id=a.subscription_id
   AND EXISTS(SELECT 1 FROM public.subscription_renewal_terms r WHERE r.subscription_id=a.subscription_id)
   AS handed_off
  FROM public.commerce_orders o
  LEFT JOIN public.subscription_activations a ON a.order_id=o.id
  LEFT JOIN public.subscription_renewal_attachments t ON t.order_id=o.id
  LEFT JOIN public.subscriptions s ON s.id=a.subscription_id
  WHERE (t.order_id IS NOT NULL AND t.completed_at IS NULL) OR a.state<>'compensated'
   OR (a.order_id IS NULL AND o.renewal_operation_id IS NULL AND o.status='pending_payment')
 LOOP
  IF item.handed_off AND (item.metadata#>'{orderDraftSnapshot,context,purchaseSelection}' IS NOT NULL
      OR item.metadata#>'{quoteSnapshot,quote,context,purchaseSelection}' IS NOT NULL) THEN
   basket:=public.subscription_renewal_registration__purchase_selection(item.original_order,item.purchase_facts);
  ELSE
   basket:=public.catalog_order_evidence_v2(item.id,item.metadata,item.catalog_acceptance,true);
  END IF;
  IF basket IS NULL THEN unknown:=true; CONTINUE; END IF;
  IF item.handed_off THEN
   purchase_basket:=public.catalog_retained_basket_v2(item.purchase_facts->'lines',true);
   IF purchase_basket IS DISTINCT FROM basket THEN unknown:=true;
   ELSIF NOT public.subscription_catalog_purchase_handoff(item.subscription_id,item.template_version,purchase_basket) THEN unknown:=true;
   END IF;
   CONTINUE;
  END IF;
  IF basket ? sku.sku THEN
   obligations:=obligations||jsonb_build_array(jsonb_build_object('family','pending_activation','sourceId',item.id,'subscriptionId',item.subscription_id,'skuId',sku.id,'skuCode',sku.sku,'skuRevisionId',NULL));
  END IF;
 END LOOP;
 IF EXISTS(SELECT 1 FROM public.subscription_cycles c WHERE c.renewal_operation_id IS NULL
  AND c.status IN ('planned','payment_pending','retry_scheduled')
  AND NOT EXISTS(SELECT 1 FROM public.commerce_orders o WHERE o.subscription_cycle_id=c.id AND o.status<>'cancelled'
   AND (o.status<>'pending_payment' OR o.catalog_acceptance IS NOT NULL OR o.metadata#>'{quoteSnapshot,quote,lines}' IS NOT NULL
    OR o.metadata#>'{orderDraftSnapshot,lines}' IS NOT NULL OR o.metadata#>'{orderSnapshot,lines}' IS NOT NULL
    OR EXISTS(SELECT 1 FROM public.commerce_order_draft_receipts r WHERE r.order_id=o.id)))) THEN unknown:=true; END IF;
 FOR item IN SELECT op.id,op.subscription_id,op.cycle_snapshot,op.operation_fingerprint FROM public.subscription_renewal_operations op
  JOIN public.subscriptions s ON s.id=op.subscription_id
  WHERE op.state NOT IN ('succeeded','refused')
   OR EXISTS(SELECT 1 FROM public.subscription_cycles c WHERE c.renewal_operation_id=op.id AND c.status IN ('planned','payment_pending','retry_scheduled'))
   OR (op.state='refused' AND op.terminal_reason IN ('inventory_unavailable','reservation_expired')
    AND s.status='active' AND s.next_cycle_at=op.scheduled_at AND op.attempt_prepared_at IS NULL
    AND op.external_attempt_ref IS NULL AND op.external_attempt_acknowledged_at IS NULL
    AND NOT EXISTS(SELECT 1 FROM public.subscription_cycles c WHERE c.renewal_operation_id=op.id)
    AND NOT EXISTS(SELECT 1 FROM public.commerce_orders o WHERE o.renewal_operation_id=op.id)
    AND NOT EXISTS(SELECT 1 FROM public.commerce_settlement_intents i WHERE i.renewal_operation_id=op.id)
    AND NOT EXISTS(SELECT 1 FROM public.subscription_renewal_outcomes r WHERE r.renewal_operation_id=op.id
      AND (r.outcome<>'refused' OR r.reason IS NULL OR r.reason NOT IN ('inventory_unavailable','reservation_expired') OR r.external_ref IS NOT NULL
       OR r.operation_fingerprint<>op.operation_fingerprint OR r.event_key NOT IN (op.identity_key||':inventory',op.identity_key||':reservation-expired'))))
 LOOP
  codes:=public.catalog_frozen_basket_codes_v2(item.cycle_snapshot);
 IF codes IS NULL THEN unknown:=true;
  ELSIF sku.sku=ANY(codes) THEN
   obligations:=obligations||jsonb_build_array(jsonb_build_object('family','frozen_renewal','sourceId',item.id,'subscriptionId',item.subscription_id,'skuId',sku.id,'skuCode',sku.sku,'skuRevisionId',NULL));
  END IF;
 END LOOP;
 IF EXISTS(SELECT 1 FROM public.commerce_orders o WHERE o.status IN ('paid','fulfillment_pending','fulfilled')
  AND public.catalog_order_evidence_v2(o.id,o.metadata,o.catalog_acceptance,false) IS NULL) THEN unknown:=true; END IF;
 -- The order item (never order status) owns the unit of discharge.
 FOR item IN SELECT DISTINCT o.id,c.subscription_id FROM public.commerce_orders o
  LEFT JOIN public.subscription_cycles c ON c.id=o.subscription_cycle_id
  JOIN public.commerce_order_items i ON i.order_id=o.id
  WHERE o.status IN ('paid','fulfillment_pending','fulfilled') AND i.sku_id=sku.id
   AND i.quantity IS DISTINCT FROM (SELECT sum(l.quantity) FROM public.fulfillment_parcel_lines l
     JOIN public.fulfillment_parcel_reservation_sets b ON b.shipment_id=l.shipment_id AND b.order_id=o.id
     JOIN public.fulfillment_shipments p ON p.id=l.shipment_id AND p.order_id=o.id
     WHERE l.order_item_id=i.id AND l.sku_id=sku.id AND l.sku=sku.sku AND p.delivered_at IS NOT NULL
      AND NOT EXISTS(SELECT 1 FROM public.fulfillment_shipments successor WHERE successor.replaces_shipment_id=p.id))
 LOOP
  obligations:=obligations||jsonb_build_array(jsonb_build_object('family','outstanding_order','sourceId',item.id,'subscriptionId',item.subscription_id,'skuId',sku.id,'skuCode',sku.sku,'skuRevisionId',NULL));
 END LOOP;
 FOR item IN SELECT p.id,c.subscription_id,
  (SELECT bool_and(coalesce(b.order_id=p.order_id AND i.order_id=p.order_id AND predecessor.order_id=p.order_id AND k.id=i.sku_id AND l.sku_id=k.id
    AND l.sku=k.sku AND l.quantity<=i.quantity,false))
   FROM public.fulfillment_parcel_lines l JOIN public.fulfillment_parcel_reservation_sets b ON b.shipment_id=l.shipment_id
   JOIN public.commerce_order_items i ON i.id=l.order_item_id LEFT JOIN public.catalog_skus k ON k.id=i.sku_id
   WHERE l.shipment_id=p.id) AND NOT EXISTS(
    SELECT 1 FROM public.commerce_order_items i WHERE i.order_id=p.order_id AND i.sku_id IS NOT NULL
     AND i.quantity IS DISTINCT FROM (SELECT sum(l.quantity) FROM public.fulfillment_parcel_lines l
      WHERE l.shipment_id=p.id AND l.order_item_id=i.id)) AS attributed,
  EXISTS(SELECT 1 FROM public.fulfillment_parcel_lines l WHERE l.shipment_id=p.id AND l.sku_id=sku.id) AS matches
  FROM public.fulfillment_shipments p JOIN public.fulfillment_shipments predecessor ON predecessor.id=p.replaces_shipment_id
  JOIN public.commerce_orders o ON o.id=p.order_id LEFT JOIN public.subscription_cycles c ON c.id=o.subscription_cycle_id
  WHERE p.delivered_at IS NULL AND NOT EXISTS(SELECT 1 FROM public.fulfillment_shipments next WHERE next.replaces_shipment_id=p.id)
 LOOP
  IF item.attributed IS DISTINCT FROM true OR NOT EXISTS(
   SELECT 1 FROM public.fulfillment_shipments p JOIN public.commerce_orders o ON o.id=p.order_id
    WHERE p.id=item.id AND public.catalog_order_evidence_v2(o.id,o.metadata,o.catalog_acceptance,false) IS NOT NULL
  ) THEN unknown:=true;
  ELSIF item.matches THEN
   obligations:=obligations||jsonb_build_array(jsonb_build_object('family','replacement','sourceId',item.id,'subscriptionId',item.subscription_id,'skuId',sku.id,'skuCode',sku.sku,'skuRevisionId',NULL));
  END IF;
 END LOOP;
 FOR item IN SELECT w.id,w.subscription_id,w.cycle_snapshot,w.fingerprint,
  op.subscription_id=w.subscription_id AND op.scheduled_at=w.scheduled_at AND op.cycle_number=w.cycle_number
    AND op.cycle_snapshot=w.cycle_snapshot AND op.operation_fingerprint=w.fingerprint AND op.identity_key=w.identity_key AS bound,
  w.state='resumed' AND EXISTS(
   SELECT 1 FROM public.commerce_orders o JOIN public.subscription_cycles c ON c.id=o.subscription_cycle_id
   JOIN public.fulfillment_shipments p ON p.id=w.fulfillment_id AND p.order_id=o.id AND p.replaces_shipment_id IS NULL
   WHERE o.id=w.order_id AND c.id=w.cycle_id AND c.subscription_id=w.subscription_id AND c.renewal_operation_id=w.renewal_operation_id
    AND o.renewal_operation_id=w.renewal_operation_id AND o.status IN ('paid','fulfillment_pending','fulfilled') AND c.status='paid'
    AND p.status NOT IN ('cancelled','exception')
    AND EXISTS(SELECT 1 FROM public.commerce_settlement_intents i WHERE i.order_id=o.id AND i.status='settled')
    AND EXISTS(SELECT 1 FROM public.fulfillment_inventory_reservations r WHERE r.renewal_operation_id=w.renewal_operation_id AND r.status='consumed')
    AND NOT EXISTS(SELECT 1 FROM public.commerce_order_holds h WHERE h.order_id=o.id AND h.status='active')
    AND public.catalog_order_evidence_v2(o.id,o.metadata,o.catalog_acceptance,false)=public.catalog_retained_basket_v2(w.cycle_snapshot->'lines')) AS handed_off
  FROM public.subscription_stock_wait_cases w LEFT JOIN public.subscription_renewal_operations op ON op.id=w.renewal_operation_id
  WHERE w.state IN ('waiting','stock_secured','resumed')
 LOOP
  codes:=public.catalog_frozen_basket_codes_v2(item.cycle_snapshot);
  IF item.bound IS DISTINCT FROM true OR codes IS NULL THEN unknown:=true;
  ELSIF item.handed_off IS DISTINCT FROM true AND sku.sku=ANY(codes) THEN
   obligations:=obligations||jsonb_build_array(jsonb_build_object('family','stock_wait','sourceId',item.id,'subscriptionId',item.subscription_id,'skuId',sku.id,'skuCode',sku.sku,'skuRevisionId',NULL));
  END IF;
 END LOOP;
 FOR item IN SELECT a.order_id AS id,a.subscription_id,a.purchase_facts,s.template_version FROM public.subscription_renewal_attachments a
  JOIN public.subscriptions s ON s.id=a.subscription_id WHERE s.status IN ('active','paused') AND a.purchase_facts#>'{renewalTerms,starterPack}' IS NOT NULL
 LOOP
  marker:=item.purchase_facts#>'{renewalTerms,starterPack}';
  graduation:=marker->'graduation';
  codes:=public.catalog_retained_basket_codes_v2(graduation->'lines');
  IF jsonb_typeof(marker) IS DISTINCT FROM 'object' OR marker->'schemaVersion' IS DISTINCT FROM '"1"'::jsonb
   OR marker - ARRAY['schemaVersion','basisTemplateVersion','starterIntervalDays','delivery2','graduation'] <> '{}'::jsonb
   OR jsonb_typeof(marker->'basisTemplateVersion') IS DISTINCT FROM 'number' OR marker->>'basisTemplateVersion' !~ '^[1-9][0-9]{0,9}$'
   OR jsonb_typeof(marker->'starterIntervalDays') IS DISTINCT FROM 'number' OR marker->>'starterIntervalDays' !~ '^[1-9][0-9]{0,9}$'
   OR jsonb_typeof(graduation) IS DISTINCT FROM 'object' OR graduation - ARRAY['cadenceDays','sizeConstraint','lines'] <> '{}'::jsonb
   OR jsonb_typeof(graduation->'cadenceDays') IS DISTINCT FROM 'number' OR graduation->>'cadenceDays' !~ '^[1-9][0-9]{0,9}$'
   OR (graduation ? 'sizeConstraint' AND jsonb_typeof(graduation->'sizeConstraint') IS DISTINCT FROM 'object')
   OR codes IS NULL OR EXISTS(SELECT FROM unnest(codes) code WHERE NOT EXISTS(SELECT FROM public.catalog_skus k WHERE k.sku=code)) THEN unknown:=true; CONTINUE; END IF;
  IF (marker->>'basisTemplateVersion')::bigint>2147483647 OR (marker->>'starterIntervalDays')::bigint>2147483647
   OR (graduation->>'cadenceDays')::bigint>2147483647 THEN unknown:=true; CONTINUE; END IF;
  FOR line IN SELECT value FROM jsonb_array_elements(graduation->'lines') LOOP
   IF line - ARRAY['sku','qty','sortOrder','isAddon','quoteLine'] <> '{}'::jsonb
    OR jsonb_typeof(line->'sku') IS DISTINCT FROM 'string' OR jsonb_typeof(line->'qty') IS DISTINCT FROM 'number'
    OR line->>'qty' !~ '^[1-9][0-9]?$'
    OR jsonb_typeof(line->'sortOrder') IS DISTINCT FROM 'number' OR line->>'sortOrder' !~ '^(0|[1-9][0-9]{0,15})$'
    OR jsonb_typeof(line->'isAddon') IS DISTINCT FROM 'boolean' OR jsonb_typeof(line->'quoteLine') IS DISTINCT FROM 'object'
    OR ((line->'quoteLine') ? 'sku' AND line#>'{quoteLine,sku}' IS DISTINCT FROM line->'sku')
    OR ((line->'quoteLine') ? 'quantity' AND line#>'{quoteLine,quantity}' IS DISTINCT FROM line->'qty') THEN unknown:=true; EXIT; END IF;
  END LOOP;
  IF unknown THEN CONTINUE; END IF;
  basis:=(marker->>'basisTemplateVersion')::integer;
  IF basis<>item.template_version THEN
   IF basis<item.template_version AND public.subscription_catalog_basis_transition(item.subscription_id,basis)->>'kind' IN ('edit','graduation') THEN CONTINUE; END IF;
   unknown:=true; CONTINUE;
  END IF;
  IF sku.sku=ANY(codes) THEN
   obligations:=obligations||jsonb_build_array(jsonb_build_object('family','graduation','sourceId',item.id,'subscriptionId',item.subscription_id,'skuId',sku.id,'skuCode',sku.sku,'skuRevisionId',NULL));
  END IF;
 END LOOP;
 IF unknown THEN RETURN jsonb_build_object('schemaVersion',2,'outcome','unknown','reason','catalog_obligation_evidence_unknown'); END IF;
 RETURN jsonb_build_object('schemaVersion',2,'outcome','complete','obligations',
  (SELECT coalesce(jsonb_agg(value ORDER BY value->>'family',value->>'sourceId',value->>'skuRevisionId'),'[]'::jsonb)
   FROM jsonb_array_elements(obligations)));
EXCEPTION WHEN insufficient_privilege THEN
 RETURN jsonb_build_object('schemaVersion',2,'outcome','unavailable','reason','catalog_obligation_evidence_unavailable');
WHEN data_exception OR check_violation THEN
 RETURN jsonb_build_object('schemaVersion',2,'outcome','unknown','reason','catalog_obligation_evidence_unknown');
END;
$$;

CREATE OR REPLACE FUNCTION public.commerce_prepare_expired_checkout_recovery(
  p_idempotency_key text,p_source_order_id uuid,p_replacement_order_id uuid,p_recovery_window_ms bigint,p_now timestamptz)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE source public.commerce_orders%ROWTYPE; replacement public.commerce_orders%ROWTYPE;
 activation public.subscription_activations%ROWTYPE; intent public.commerce_settlement_intents%ROWTYPE;
 attempt public.payment_simulator_attempts%ROWTYPE; root_id uuid; q jsonb; fingerprint jsonb; first_fingerprint jsonb;
BEGIN
 IF p_idempotency_key IS NULL OR length(btrim(p_idempotency_key))<8 OR p_source_order_id IS NULL
  OR p_replacement_order_id IS NULL OR p_source_order_id=p_replacement_order_id
  OR p_recovery_window_ms IS NULL OR p_recovery_window_ms<=0 OR p_now IS NULL OR NOT isfinite(p_now) THEN
  RAISE EXCEPTION 'commerce_expired_recovery_invalid_input' USING ERRCODE='22023'; END IF;
 SELECT * INTO source FROM public.commerce_orders WHERE id=p_source_order_id FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'commerce_expired_recovery_source_not_found' USING ERRCODE='22023'; END IF;
 SELECT * INTO replacement FROM public.commerce_orders WHERE id=p_replacement_order_id FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'commerce_expired_recovery_replacement_not_found' USING ERRCODE='22023'; END IF;
 -- Linked replay precedes fresh admission, even after compensation or payment.
 IF replacement.recreated_from_order_id=source.id THEN
  IF source.client_id IS NULL OR replacement.client_id IS DISTINCT FROM source.client_id
   OR replacement.metadata->>'recoveryIdempotencyKey' IS DISTINCT FROM p_idempotency_key
   OR NOT EXISTS(SELECT 1 FROM public.commerce_order_draft_receipts r
     WHERE r.order_id=replacement.id AND r.idempotency_key=p_idempotency_key) THEN
   RAISE EXCEPTION 'commerce_expired_recovery_replacement_invalid' USING ERRCODE='22023'; END IF;
  RETURN jsonb_build_object('contractVersion','commerce.v0','replacementOrderId',replacement.id,'replayed',true); END IF;
 -- A linked replacement is permanent, even while its draft remains unstarted.
 IF replacement.recovery_root_order_id IS NOT NULL OR replacement.recreated_from_order_id IS NOT NULL THEN
  RAISE EXCEPTION 'commerce_expired_recovery_replacement_invalid' USING ERRCODE='22023'; END IF;
 IF EXISTS(SELECT 1 FROM public.commerce_orders WHERE recreated_from_order_id=source.id AND id<>replacement.id) THEN
  RAISE EXCEPTION 'commerce_expired_recovery_source_already_recreated' USING ERRCODE='23505'; END IF;
 IF source.subscription_cycle_id IS NOT NULL OR replacement.subscription_cycle_id IS NOT NULL THEN
  RAISE EXCEPTION 'commerce_expired_recovery_renewal_unsupported' USING ERRCODE='22023'; END IF;
 IF replacement.status<>'pending_payment' OR replacement.client_id IS DISTINCT FROM source.client_id
  OR source.client_id IS NULL OR NOT EXISTS(SELECT 1 FROM public.commerce_order_draft_receipts r
    WHERE r.order_id=replacement.id AND r.idempotency_key=p_idempotency_key AND r.invalidated_at IS NULL)
  OR jsonb_typeof(replacement.metadata->'quoteSnapshot') IS DISTINCT FROM 'object'
  OR jsonb_typeof(replacement.metadata->'orderDraftSnapshot') IS DISTINCT FROM 'object'
  OR EXISTS(SELECT 1 FROM public.commerce_settlement_intents WHERE order_id=replacement.id)
  OR EXISTS(SELECT 1 FROM public.fulfillment_inventory_reservations WHERE purchase_order_id=replacement.id)
  OR EXISTS(SELECT 1 FROM public.subscription_activations WHERE order_id=replacement.id) THEN
  RAISE EXCEPTION 'commerce_expired_recovery_replacement_invalid' USING ERRCODE='22023'; END IF;
 -- An authenticated source's retained acceptance stays protected by its owner origin.
 IF source.catalog_acceptance IS NOT NULL THEN
  RAISE EXCEPTION 'catalog_admission_quote_authority_required' USING ERRCODE='55000',
    HINT='Governed checkout is unavailable for this selection. Use a supported offer or replay the original request.'; END IF;
 -- The order locks serialize the binding's foreign key. Read in a fresh snapshot after waiting.
 -- Fresh recreation cannot carry keyed line roles or their accepted renewal schedule.
 IF source.metadata#>'{quoteSnapshot,quote,context,purchaseSelection}' IS NOT NULL
  OR source.metadata#>'{orderDraftSnapshot,context,purchaseSelection}' IS NOT NULL
  OR replacement.metadata#>'{quoteSnapshot,quote,context,purchaseSelection}' IS NOT NULL
  OR replacement.metadata#>'{orderDraftSnapshot,context,purchaseSelection}' IS NOT NULL
  OR current_setting('transaction_isolation') <> 'read committed' OR EXISTS (
   SELECT FROM public.commerce_destination_v2_order_bindings WHERE order_id IN (source.id,replacement.id)) THEN
  RAISE EXCEPTION 'commerce_expired_recovery_source_not_eligible' USING ERRCODE='22023'; END IF;
 -- Take blocking aggregate locks before deciding the current recovery deadline.
 SELECT * INTO activation FROM public.subscription_activations WHERE order_id=source.id FOR UPDATE;
 PERFORM id FROM public.commerce_settlement_intents WHERE order_id=source.id ORDER BY id FOR UPDATE;
 PERFORM a.id FROM public.payment_simulator_attempts a JOIN public.commerce_settlement_intents i ON i.id=a.settlement_intent_id
  WHERE i.order_id=source.id ORDER BY a.id FOR UPDATE OF a;
 PERFORM e.id FROM public.payment_simulator_observations e JOIN public.payment_simulator_attempts a ON a.id=e.attempt_id
  JOIN public.commerce_settlement_intents i ON i.id=a.settlement_intent_id WHERE i.order_id=source.id ORDER BY e.id FOR UPDATE OF e;
 PERFORM e.id FROM public.payment_truth_events e JOIN public.commerce_settlement_intents i ON i.id=e.settlement_intent_id
  WHERE i.order_id=source.id ORDER BY e.id FOR UPDATE OF e;
 IF source.created_at+make_interval(secs=>p_recovery_window_ms::pg_catalog.float8/1000)<GREATEST(p_now,clock_timestamp()) THEN
  RAISE EXCEPTION 'commerce_expired_recovery_window_elapsed' USING ERRCODE='22023'; END IF;
 IF NOT COALESCE(((source.status='expired' AND source.metadata->>'paymentStatus'='expired'
    AND source.metadata->>'source'='checkout_reservation_expiry' AND activation.id IS NULL
    AND COALESCE(source.metadata#>>'{orderDraftSnapshot,context,mode}',source.metadata#>>'{quoteSnapshot,quote,context,mode}','one_time')<>'subscription')
  OR (source.status='cancelled' AND source.metadata->>'subscriptionActivation'='abandoned'
    AND source.metadata->>'source'='initial_checkout_sweep' AND source.metadata->>'paymentStatus'='cancelled'
    AND activation.state='compensated' AND activation.client_id=source.client_id)),false)
  OR source.metadata ? 'manualOrderCancellation' THEN
  RAISE EXCEPTION 'commerce_expired_recovery_source_not_eligible' USING ERRCODE='22023'; END IF;
 IF jsonb_typeof(source.metadata->'quoteSnapshot') IS DISTINCT FROM 'object'
  OR NOT EXISTS(SELECT 1 FROM public.commerce_destination_bindings b JOIN public.commerce_destinations d ON d.id=b.destination_id
   WHERE b.order_id=source.id AND d.client_id=source.client_id)
  OR EXISTS(SELECT 1 FROM public.fulfillment_inventory_reservations WHERE purchase_order_id=source.id AND status IN ('held','committed')) THEN
  RAISE EXCEPTION 'commerce_expired_recovery_source_not_eligible' USING ERRCODE='22023'; END IF;
 SELECT * INTO intent FROM public.commerce_settlement_intents WHERE order_id=source.id;
 IF intent.id IS NOT NULL AND intent.channel_key<>'sandbox' AND NOT EXISTS(SELECT 1 FROM public.payment_provider_states WHERE id=intent.id) THEN
  RAISE EXCEPTION 'native_prepared_attempt_store_unsupported' USING ERRCODE='22023'; END IF;
 IF intent.id IS NOT NULL AND intent.channel_key<>'sandbox' AND NOT EXISTS(
  SELECT 1 FROM public.payment_provider_states s JOIN public.payment_provider_attempts a ON a.id=s.active_attempt_id
  JOIN public.payment_provider_attempt_evidence e ON e.payment_attempt_id=a.id AND e.settlement_intent_id=s.id
  WHERE s.id=intent.id AND a.settlement_intent_id=s.id AND a.status IN ('failed','expired') AND e.signature_verified IS TRUE
   AND e.provider=a.provider AND e.provider_payment_id=a.provider_attempt_id AND e.event_type='payment.failed'
   AND (e.amount_minor IS NULL OR e.amount_minor=0 OR e.amount_minor=intent.amount_minor)
   AND (e.currency IS NULL OR e.currency=intent.currency_code)) THEN
  RAISE EXCEPTION 'commerce_expired_recovery_payment_unavailable' USING ERRCODE='22023'; END IF;
 IF EXISTS(SELECT 1 FROM public.payment_provider_attempts pa JOIN public.payment_provider_attempt_evidence pe
   ON pe.payment_attempt_id=pa.id AND pe.settlement_intent_id=pa.settlement_intent_id
   WHERE pa.settlement_intent_id=intent.id AND pe.provider=pa.provider AND pe.provider_payment_id=pa.provider_attempt_id
    AND pe.signature_verified IS TRUE AND pe.event_type='payment.succeeded')
  OR intent.status='settled' OR EXISTS(SELECT 1 FROM public.payment_truth_events e JOIN public.commerce_settlement_intents i
   ON i.id=e.settlement_intent_id WHERE i.order_id=source.id AND e.outcome='captured')
  OR EXISTS(SELECT 1 FROM public.payment_simulator_attempts a WHERE a.settlement_intent_id=intent.id AND a.state='captured') THEN
  RAISE EXCEPTION 'commerce_expired_recovery_money_moved' USING ERRCODE='23505'; END IF;
 SELECT * INTO attempt FROM public.payment_simulator_attempts WHERE settlement_intent_id=intent.id AND is_active;
 IF intent.id IS NULL OR (intent.channel_key='sandbox' AND (attempt.id IS NULL OR attempt.state NOT IN ('refused','expired')
  OR attempt.last_observation_id IS NULL OR NOT EXISTS(SELECT 1 FROM public.payment_simulator_observations e
    WHERE e.id=attempt.last_observation_id AND e.attempt_id=attempt.id AND e.outcome=attempt.state)))
  OR intent.amount_minor IS DISTINCT FROM source.total_amount_minor OR intent.currency_code IS DISTINCT FROM source.currency_code
  OR EXISTS(SELECT 1 FROM public.payment_truth_events WHERE settlement_intent_id=intent.id AND outcome='indeterminate' AND state='open' AND review_required_at IS NULL) THEN
  RAISE EXCEPTION 'commerce_expired_recovery_payment_unavailable' USING ERRCODE='22023'; END IF;
 IF (source.currency_code,source.total_amount_minor,source.tax_minor) IS DISTINCT FROM (replacement.currency_code,replacement.total_amount_minor,replacement.tax_minor)
  OR EXISTS((SELECT sku_id,quantity,unit_amount_minor,line_amount_minor FROM public.commerce_order_items WHERE order_id=source.id
      EXCEPT SELECT sku_id,quantity,unit_amount_minor,line_amount_minor FROM public.commerce_order_items WHERE order_id=replacement.id)
    UNION ALL (SELECT sku_id,quantity,unit_amount_minor,line_amount_minor FROM public.commerce_order_items WHERE order_id=replacement.id
      EXCEPT SELECT sku_id,quantity,unit_amount_minor,line_amount_minor FROM public.commerce_order_items WHERE order_id=source.id)) THEN
  RAISE EXCEPTION 'commerce_expired_recovery_order_changed' USING ERRCODE='23505'; END IF;
 -- Compare the existing commercial fields, excluding transient quote identity.
 FOR q IN SELECT value FROM jsonb_array_elements(jsonb_build_array(
   source.metadata#>'{quoteSnapshot,quote}',replacement.metadata#>'{quoteSnapshot,quote}')) LOOP
  IF jsonb_typeof(q) IS DISTINCT FROM 'object' OR jsonb_typeof(q->'lines') IS DISTINCT FROM 'array' THEN
   RAISE EXCEPTION 'commerce_expired_recovery_order_changed' USING ERRCODE='23505'; END IF;
  fingerprint:=jsonb_build_object('currency',q->'currency','lines',(
    SELECT jsonb_agg(jsonb_build_object('sku',line->'sku','productSlug',line->'productSlug','quantity',line->'quantity',
     'unitPriceGross',line->'unitPriceGross','lineSubtotalGross',line->'lineSubtotalGross','tax',line->'tax') ORDER BY ordinal)
     FROM jsonb_array_elements(q->'lines') WITH ORDINALITY AS l(line,ordinal)),
   'discounts',q->'discounts','subtotalGross',q->'subtotalGross','discountTotalGross',q->'discountTotalGross',
   'shippingGross',q->'shippingGross','shippingDiscountGross',q->'shippingDiscountGross',
   'shippingTerms',CASE WHEN q#>'{context,shippingTerms}' IS NULL THEN NULL ELSE jsonb_build_object(
     'version',q#>'{context,shippingTerms,version}','currency',q#>'{context,shippingTerms,currency}',
     'flatMinor',q#>'{context,shippingTerms,flatMinor}','freeThresholdMinor',q#>'{context,shippingTerms,freeThresholdMinor}') END,
   'totalGross',q->'totalGross','netTotal',q->'netTotal','taxTotal',q->'taxTotal',
   'mode',q#>'{context,mode}','cadenceDays',q#>'{context,cadenceDays}','sizeConstraint',q#>'{context,sizeConstraint}');
  IF first_fingerprint IS NULL THEN first_fingerprint:=fingerprint;
  ELSIF first_fingerprint IS DISTINCT FROM fingerprint THEN
   RAISE EXCEPTION 'commerce_expired_recovery_order_changed' USING ERRCODE='23505'; END IF;
 END LOOP;
 -- This is a fresh declaration: the locked replacement has no activation and
 -- its client and key were checked above. Stay on the fixed owner search path.
 IF activation.id IS NOT NULL THEN
  INSERT INTO public.subscription_activations(order_id,client_id,cadence_days,state,declare_idempotency_key,declared_at)
   VALUES(replacement.id,replacement.client_id,activation.cadence_days,'provisional',p_idempotency_key||':declare',p_now);
 END IF;
 root_id:=COALESCE(source.recovery_root_order_id,source.id);
 UPDATE public.commerce_orders SET recovery_root_order_id=root_id,recreated_from_order_id=source.id,
  metadata=metadata||jsonb_build_object('recreatedFromOrderId',source.id,'recoveryRootOrderId',root_id,
   'recoveryReason','expired_checkout_recreate','recoveryIdempotencyKey',p_idempotency_key,
   'runtimeFinalize',COALESCE(source.metadata->'runtimeFinalize','{}'::pg_catalog.jsonb))||
   CASE WHEN jsonb_typeof(source.metadata#>'{runtimeFinalize,invoiceBuyerSnapshot}')='object'
    AND source.metadata#>'{runtimeFinalize,invoiceBuyerSnapshot}'<>'{}'::jsonb
    THEN jsonb_build_object('invoiceBuyerSnapshot',source.metadata#>'{runtimeFinalize,invoiceBuyerSnapshot}')
    WHEN source.metadata ? 'invoiceBuyerSnapshot'
    THEN jsonb_build_object('invoiceBuyerSnapshot',source.metadata->'invoiceBuyerSnapshot')
    WHEN jsonb_typeof(source.metadata#>'{runtimeFinalize,invoiceBuyerSnapshot}')='object'
    THEN jsonb_build_object('invoiceBuyerSnapshot',source.metadata#>'{runtimeFinalize,invoiceBuyerSnapshot}')
    ELSE '{}'::pg_catalog.jsonb END,
  updated_at=p_now WHERE id=replacement.id;
 RETURN jsonb_build_object('contractVersion','commerce.v0','replacementOrderId',replacement.id,'replayed',false);
END;
$$;
