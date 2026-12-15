-- Physical purchase lines retain their own keys and prices. The order and its
-- receipt keep the commercial identity of each share in context.bundleAllocations.
-- A template carries only recurring shares. The existing SKU-unique term lines
-- continue to project quantities for stock protection and the catalogue census.
ALTER TABLE public.subscription_renewal_terms ADD COLUMN bundle_template jsonb;

-- Repeat the integer Hamilton allocation against the live reference prices.
-- Each round either pins at least one floor or verifies the exact split.
CREATE FUNCTION public.commerce_bundle_split_matches(p_components jsonb,p_target bigint)
RETURNS boolean LANGUAGE plpgsql IMMUTABLE SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  pinned jsonb:='{}';
  remaining numeric:=p_target;
  prices jsonb;
  floors jsonb;
  reference numeric;
BEGIN
  SELECT sum((c->>'qty')::numeric*(c->>'reference')::numeric) INTO reference
  FROM jsonb_array_elements(p_components) c;
  IF reference IS NULL OR reference<=0 OR p_target IS NULL OR p_target NOT BETWEEN 1 AND reference THEN RETURN false; END IF;
  LOOP
    WITH open AS (
      SELECT c->>'sku' AS sku,(c->>'qty')::numeric*(c->>'reference')::numeric AS weight,
        CASE WHEN (c->>'reference')::numeric>0 THEN (c->>'qty')::numeric ELSE 0 END AS minimum
      FROM jsonb_array_elements(p_components) c WHERE NOT pinned ? (c->>'sku')
    ), fractions AS (
      SELECT *,div(weight*remaining,sum(weight) OVER ()) AS base,mod(weight*remaining,sum(weight) OVER ()) AS rest FROM open
    ), allocated AS (
      SELECT *,base+CASE WHEN row_number() OVER (ORDER BY rest DESC,sku COLLATE "C")
        <=remaining-sum(base) OVER () THEN 1 ELSE 0 END AS share FROM fractions
    )
    SELECT jsonb_object_agg(sku,share),jsonb_object_agg(sku,minimum) FILTER (WHERE share<minimum)
      INTO prices,floors FROM allocated;
    IF prices IS NULL THEN RETURN false; END IF;
    EXIT WHEN floors IS NULL;
    pinned:=pinned||floors;
    remaining:=remaining-(SELECT sum(value::numeric) FROM jsonb_each(floors));
    IF remaining<0 THEN RETURN false; END IF;
  END LOOP;
  prices:=prices||pinned;
  RETURN NOT EXISTS (
    SELECT 1 FROM jsonb_array_elements(p_components) c
    CROSS JOIN LATERAL (SELECT (prices->>(c->>'sku'))::bigint AS amount,(c->>'qty')::bigint AS qty) d
    WHERE c->'splits' IS DISTINCT FROM CASE WHEN amount%qty=0 THEN jsonb_build_array(jsonb_build_array(amount/qty,qty))
      ELSE jsonb_build_array(jsonb_build_array(amount/qty+1,amount%qty),jsonb_build_array(amount/qty,qty-amount%qty)) END
  );
END;
$$;

-- Called on fresh drafts and edits only. Held locks last until the surrounding
-- transaction commits. Replay and activation use the original receipt instead.
CREATE FUNCTION public.commerce_validate_bundle_allocations(p_draft jsonb)
RETURNS text[] LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  allocations jsonb:=p_draft#>'{context,bundleAllocations}';
  selection jsonb:=p_draft#>'{context,purchaseSelection,lines}';
  result text[];
  batch record;
  offer public.catalog_bundles;
  price public.catalog_bundle_prices;
  rules jsonb;
  components jsonb;
  evaluated_at timestamptz;
BEGIN
  IF allocations IS NULL THEN RETURN ARRAY[]::text[]; END IF;
  IF jsonb_typeof(allocations) IS DISTINCT FROM 'array' OR jsonb_array_length(allocations) NOT BETWEEN 1 AND 50
    OR jsonb_typeof(selection) IS DISTINCT FROM 'array'
    OR EXISTS (SELECT FROM jsonb_array_elements(allocations) a
      WHERE jsonb_typeof(a) IS DISTINCT FROM 'object'
        OR a-ARRAY['lineKey','bundleLineKey','bundleIndex','bundleCode','bundleId','revision','priceId','referenceUnitPriceMinor']<>'{}'::jsonb
        OR jsonb_typeof(a->'bundleLineKey') IS DISTINCT FROM 'string' OR a->>'bundleLineKey' !~ '^[A-Za-z0-9_-]{1,64}$'
        OR jsonb_typeof(a->'bundleIndex') IS DISTINCT FROM 'number' OR a->>'bundleIndex' !~ '^[1-9][0-9]?$'
        OR EXISTS(SELECT FROM jsonb_array_elements(selection) l WHERE l->'lineKey'=a->'bundleLineKey')
        OR NOT EXISTS(SELECT FROM jsonb_array_elements(selection) l WHERE l->'lineKey'=a->'lineKey'))
    OR EXISTS(SELECT FROM jsonb_array_elements(allocations) a GROUP BY a->'lineKey' HAVING count(*)>1)
    OR EXISTS(SELECT FROM jsonb_array_elements(allocations) a JOIN jsonb_array_elements(selection) l
      ON l->'lineKey'=a->'lineKey' GROUP BY a->'bundleLineKey'
      HAVING count(DISTINCT (a-ARRAY['lineKey','bundleIndex','referenceUnitPriceMinor'],l->'mode'))<>1
        OR max((a->>'bundleIndex')::integer)<>count(DISTINCT a->'bundleIndex')) THEN
    RAISE EXCEPTION 'commerce_order_draft_invalid_purchase_selection' USING ERRCODE='22023';
  END IF;
  SELECT array_agg(a->>'lineKey') INTO result FROM jsonb_array_elements(allocations) a;
  PERFORM 1 FROM public.catalog_bundles b WHERE EXISTS(
    SELECT FROM jsonb_array_elements(allocations) a WHERE a->>'bundleId'=b.id::text) ORDER BY b.id FOR SHARE;
  PERFORM 1 FROM public.catalog_bundle_prices bp WHERE EXISTS(
    SELECT FROM jsonb_array_elements(allocations) a WHERE a->>'bundleId'=bp.bundle_id::text) ORDER BY bp.id FOR SHARE;
  PERFORM 1 FROM public.catalog_products product JOIN public.catalog_skus sku ON sku.product_id=product.id
    WHERE EXISTS(SELECT FROM jsonb_array_elements(selection) item WHERE item->>'sku'=sku.sku)
    ORDER BY product.id,sku.id FOR SHARE OF product,sku;
  evaluated_at:=clock_timestamp();
  FOR batch IN
    SELECT a->>'bundleLineKey' AS parent,(a->>'bundleIndex')::integer AS instance,
      (jsonb_agg(a)->0) AS identity,l->>'mode' AS mode,
      jsonb_agg(jsonb_build_object('sku',l->'sku','qty',l->'quantity','unit',q#>'{unitPriceGross,amountMinor}',
        'facts',q->'catalogFacts','reference',a->'referenceUnitPriceMinor')) AS parts
    FROM jsonb_array_elements(selection) WITH ORDINALITY AS selected(l,i)
    JOIN jsonb_array_elements(p_draft->'lines') WITH ORDINALITY AS priced(q,i) USING (i)
    JOIN jsonb_array_elements(allocations) a ON a->'lineKey'=l->'lineKey'
    GROUP BY 1,2,4
  LOOP
    SELECT * INTO offer FROM public.catalog_bundles b
      WHERE to_jsonb(b.id)=batch.identity->'bundleId' AND to_jsonb(b.code)=batch.identity->'bundleCode'
        AND b.fulfillment_mode='virtual' AND b.status='active'
        AND to_jsonb((extract(epoch FROM b.updated_at)*1000000)::bigint::text)=batch.identity->'revision';
    IF NOT FOUND THEN RAISE EXCEPTION 'commerce_order_draft_catalog_price_changed' USING ERRCODE='22023'; END IF;
    SELECT bp.* INTO price FROM public.catalog_bundle_prices bp
    JOIN public.price_lists pl ON pl.id=bp.price_list_id
    WHERE bp.bundle_id=offer.id AND bp.mode IN (batch.mode,'any') AND bp.active AND bp.amount_kind='gross' AND bp.target_price_minor>0
      AND bp.valid_from<=evaluated_at AND (bp.valid_to IS NULL OR bp.valid_to>evaluated_at)
      AND pl.status='active' AND pl.currency=p_draft->>'currency' AND coalesce(pl.amount_basis,'tax_inclusive')='tax_inclusive'
      AND pl.valid_from<=evaluated_at AND (pl.valid_to IS NULL OR pl.valid_to>evaluated_at)
      AND bp.price_list_id=(SELECT p.price_list_id FROM public.price_entries p
        WHERE p.id::text=batch.parts#>>'{0,facts,resolvedPriceEntryId}')
    ORDER BY (bp.mode=batch.mode) DESC,bp.valid_from DESC,bp.id LIMIT 1 FOR SHARE OF pl;
    IF NOT FOUND OR to_jsonb(price.id) IS DISTINCT FROM batch.identity->'priceId'
      OR EXISTS(SELECT FROM public.catalog_bundle_prices bp WHERE bp.bundle_id=offer.id AND bp.id<>price.id
        AND bp.price_list_id=price.price_list_id AND bp.mode=price.mode AND bp.amount_kind='gross' AND bp.active
        AND bp.target_price_minor>0 AND bp.valid_from<=evaluated_at AND (bp.valid_to IS NULL OR bp.valid_to>evaluated_at))
      OR EXISTS(SELECT FROM public.catalog_bundle_components c WHERE c.bundle_id=offer.id AND c.is_addon)
      OR EXISTS (
        SELECT FROM jsonb_array_elements(batch.parts) part
        LEFT JOIN public.catalog_skus sku ON sku.sku=part->>'sku' AND sku.status='active'
          AND coalesce(sku.publication_facts->>'lifecycleState','active')='active'
          AND CASE WHEN batch.mode='subscription' THEN sku.sellable_in_subscription ELSE sku.sellable_standalone END
        LEFT JOIN public.catalog_products product ON product.id=sku.product_id AND product.status='active'
          AND coalesce(product.publication_facts->>'lifecycleState','active')='active'
        LEFT JOIN public.catalog_bundle_components c ON c.catalog_sku_id=sku.id AND c.bundle_id=offer.id
        LEFT JOIN LATERAL (
          SELECT p.id,p.unit_price_minor FROM public.price_entries p
          WHERE p.variant_id=sku.id AND p.price_list_id=price.price_list_id AND p.active AND p.amount_kind='gross'
            AND p.mode IN (batch.mode,'any') AND p.min_qty=1
            AND p.valid_from<=evaluated_at AND (p.valid_to IS NULL OR p.valid_to>evaluated_at)
          ORDER BY (p.mode=batch.mode) DESC,p.id LIMIT 1 FOR SHARE
        ) ref ON true
        WHERE product.id IS NULL OR c.id IS NULL OR ref.id IS NULL OR ref.unit_price_minor<=0
          OR (SELECT count(*) FROM public.price_entries p WHERE p.variant_id=sku.id
            AND p.price_list_id=price.price_list_id AND p.active AND p.amount_kind='gross' AND p.min_qty=1
            AND p.mode=(SELECT x.mode FROM public.price_entries x WHERE x.id=ref.id)
            AND p.valid_from<=evaluated_at AND (p.valid_to IS NULL OR p.valid_to>evaluated_at))<>1
          OR part->'reference' IS DISTINCT FROM to_jsonb(ref.unit_price_minor)
          OR part#>>'{facts,version}' IS DISTINCT FROM 'catalog_facts_v1'
          OR part#>'{facts,skuId}' IS DISTINCT FROM to_jsonb(sku.id)
          OR part#>'{facts,resolvedPriceEntryId}' IS DISTINCT FROM to_jsonb(ref.id)
          OR part#>'{facts,resolvedUnitAmountMinor}' IS DISTINCT FROM part->'unit'
          OR part#>'{facts,resolvedLineAmountMinor}' IS DISTINCT FROM to_jsonb((part->>'unit')::numeric*(part->>'qty')::numeric)
          OR part#>'{facts,currency}' IS DISTINCT FROM p_draft->'currency'
      ) THEN RAISE EXCEPTION 'commerce_order_draft_catalog_price_changed' USING ERRCODE='22023'; END IF;

    SELECT jsonb_agg(to_jsonb(piece) ORDER BY sku) INTO components FROM (
      SELECT part->>'sku' AS sku,sum((part->>'qty')::int) AS qty,min((part->>'reference')::bigint) AS reference,
        jsonb_agg(jsonb_build_array(part->'unit',part->'qty') ORDER BY (part->>'unit')::bigint DESC) AS splits
      FROM jsonb_array_elements(batch.parts) part GROUP BY 1
    ) piece;
    rules:=offer.composition_constraint;
    IF EXISTS(
      SELECT FROM public.catalog_bundle_components c JOIN public.catalog_skus k ON k.id=c.catalog_sku_id
      LEFT JOIN jsonb_array_elements(components) item ON item->>'sku'=k.sku
      WHERE c.bundle_id=offer.id AND (coalesce((item->>'qty')::int,0)>c.quantity
        OR (item IS NOT NULL AND (item->>'qty')::int<k.min_order_qty)
        OR (rules='{}'::jsonb AND (item->>'qty')::int IS DISTINCT FROM c.quantity))
    ) OR (rules<>'{}'::jsonb AND (
      rules->>'kind' IS DISTINCT FROM 'choice' OR rules->'version' IS DISTINCT FROM '1'::jsonb
      OR NOT coalesce(rules#>>'{data,pricing}' IN ('fixed','sum'),false)
      OR jsonb_typeof(rules#>'{data,editable}') IS DISTINCT FROM 'boolean'
      OR jsonb_typeof(rules#>'{data,groups}') IS DISTINCT FROM 'array'
      OR EXISTS(SELECT FROM jsonb_array_elements(rules#>'{data,groups}') g
        WHERE jsonb_typeof(g->'quantity') IS DISTINCT FROM 'number' OR g->>'quantity' !~ '^[1-9][0-9]?$'
          OR g->'quantity' IS DISTINCT FROM (SELECT to_jsonb(sum((item->>'qty')::integer))
            FROM jsonb_array_elements(components) item WHERE g->'skus' ? (item->>'sku')))
      OR (SELECT jsonb_agg(code ORDER BY code) FROM jsonb_array_elements(rules#>'{data,groups}') g
          CROSS JOIN jsonb_array_elements_text(g->'skus') code) IS DISTINCT FROM
        (SELECT jsonb_agg(k.sku ORDER BY k.sku) FROM public.catalog_bundle_components c
          JOIN public.catalog_skus k ON k.id=c.catalog_sku_id WHERE c.bundle_id=offer.id)
    )) OR NOT public.commerce_bundle_split_matches(components,CASE WHEN rules#>>'{data,pricing}'='sum'
      THEN (SELECT sum((c->>'qty')::bigint*(c->>'reference')::bigint)::bigint FROM jsonb_array_elements(components) c)
      ELSE price.target_price_minor END) THEN
      RAISE EXCEPTION 'commerce_order_draft_catalog_price_changed' USING ERRCODE='22023';
    END IF;
  END LOOP;
  RETURN result;
END;
$$;

CREATE OR REPLACE FUNCTION public.commerce_checkout_purchase_selection_v2(p_quote_snapshot jsonb,p_draft jsonb)
RETURNS jsonb LANGUAGE plpgsql IMMUTABLE SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  quote jsonb:=p_quote_snapshot->'quote';
  context jsonb:=p_draft->'context';
  selection jsonb:=context->'purchaseSelection';
  plan jsonb:=selection->'subscription';
  recurring boolean;
  component text;
BEGIN
  IF selection IS NULL AND quote#>'{context,purchaseSelection}' IS NULL
    AND context->'bundleAllocations' IS NULL AND quote#>'{context,bundleAllocations}' IS NULL THEN RETURN NULL; END IF;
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
    HAVING count(*)<>count(DISTINCT item->>'lineKey')
  ) OR EXISTS (
    SELECT 1 FROM jsonb_array_elements(selection->'lines') item
    WHERE NOT EXISTS (SELECT 1 FROM jsonb_array_elements(context->'bundleAllocations') part
      WHERE part->'lineKey'=item->'lineKey')
    GROUP BY item->'sku',item->'mode' HAVING count(*)>1
  ) OR (context ? 'bundleAllocations' AND (
    context ? 'starterPack' OR context#>'{starterRenewalTerms,starterPack}' IS NOT NULL)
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
  v_bundle_keys text[];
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
    OR p_quote_snapshot#>'{quote,context,purchaseSelection}' IS NOT NULL
    OR p_order_draft_snapshot#>'{context,bundleAllocations}' IS NOT NULL
    OR p_quote_snapshot#>'{quote,context,bundleAllocations}' IS NOT NULL THEN
    v_selection:=public.commerce_checkout_purchase_selection_v2(p_quote_snapshot,p_order_draft_snapshot);
  END IF;
  v_bundle_keys:=public.commerce_validate_bundle_allocations(p_order_draft_snapshot);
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
    -- Only a validated whole instance can supply a split component amount.
    IF v_selection->'lines'->(v_line_ordinal-1)->>'lineKey'=ANY(v_bundle_keys) THEN CONTINUE; END IF;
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

-- The accepted selection and source prices are checked a second time by
-- subscription_renewal_registration__purchase_selection against the receipt.
-- Its equality check proves every ordinal and bounds the recurring subtotal.
CREATE FUNCTION public.subscription_validate_purchase_lines(p_order public.commerce_orders,p_facts jsonb)
RETURNS void LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
DECLARE item jsonb;
BEGIN
  IF p_order.metadata#>'{orderDraftSnapshot,context,bundleAllocations}' IS NULL THEN
    PERFORM public.subscription_renewal_registration__validate_lines(p_facts);
    RETURN;
  END IF;
  IF jsonb_array_length(p_facts->'lines') NOT BETWEEN 1 AND 50
    OR p_facts#>'{renewalTerms,starterPack}' IS NOT NULL THEN
    RAISE EXCEPTION 'subscription_renewal_purchase_invalid' USING ERRCODE='22023';
  END IF;
  FOR item IN SELECT value FROM jsonb_array_elements(p_facts->'lines') LOOP
    PERFORM public.subscription_renewal_registration__validate_lines(jsonb_set(p_facts,'{lines}',jsonb_build_array(item)));
  END LOOP;
END;
$$;

-- Preserve the purchased source ordinals, even when today's extra came first.
CREATE FUNCTION public.subscription_bundle_template(p_draft jsonb)
RETURNS jsonb LANGUAGE sql IMMUTABLE SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
  SELECT CASE WHEN count(part)>0 THEN jsonb_build_object(
    'purchaseSelection',jsonb_set(p_draft#>'{context,purchaseSelection}','{lines}',jsonb_agg(item ORDER BY ord)),
    'bundleAllocations',jsonb_agg(part ORDER BY ord) FILTER (WHERE part IS NOT NULL),
    'lines',jsonb_agg(jsonb_build_object('lineOrdinal',ord,'sku',item->'sku','quantity',item->'quantity',
      'unitAmountMinor',line#>'{unitPriceGross,amountMinor}') ORDER BY ord),
    'linePricing',jsonb_agg(jsonb_build_object('sku',item->'sku','quantity',item->'quantity',
      'unitAmountMinor',line#>'{unitPriceGross,amountMinor}','isAddon',false,
      'quoteLine',line||CASE WHEN part IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('bundleAllocation',part) END)
      ORDER BY ord)) END
  FROM jsonb_array_elements(p_draft#>'{context,purchaseSelection,lines}') WITH ORDINALITY AS selected(item,ord)
  JOIN jsonb_array_elements(p_draft->'lines') WITH ORDINALITY AS priced(line,ord) USING(ord)
  LEFT JOIN jsonb_array_elements(p_draft#>'{context,bundleAllocations}') part ON part->'lineKey'=item->'lineKey'
  WHERE item->>'mode'='subscription';
$$;

-- In a split template the aggregate is a stock projection only. Its price
-- records the reference basis. Claim admission checks exact allocated money.
CREATE FUNCTION public.subscription_project_bundle_stock(p_subscription_id uuid,p_template jsonb)
RETURNS void LANGUAGE sql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
  INSERT INTO public.subscription_renewal_term_lines(subscription_id,line_ordinal,sku,quantity,unit_amount_minor)
    SELECT p_subscription_id,min((l->>'lineOrdinal')::int),l->>'sku',sum((l->>'quantity')::int),
      max(coalesce((p#>>'{quoteLine,bundleAllocation,referenceUnitPriceMinor}')::bigint,(l->>'unitAmountMinor')::bigint))
    FROM jsonb_array_elements(p_template->'lines') WITH ORDINALITY AS lines(l,ord)
    JOIN jsonb_array_elements(p_template->'linePricing') WITH ORDINALITY AS prices(p,ord) USING(ord)
    GROUP BY l->>'sku';
$$;

CREATE OR REPLACE FUNCTION public.subscription_register_renewal_purchase(p_order_id uuid, p_facts jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_locked record;
  v_result jsonb;
BEGIN
  SELECT * INTO v_locked FROM public.subscription_renewal_registration__lock(p_order_id);
  PERFORM public.subscription_register_renewal_purchase__validate(p_facts, v_locked.v_order, v_locked.v_activation);
  PERFORM public.subscription_validate_purchase_lines(v_locked.v_order,p_facts);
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
  PERFORM public.subscription_validate_purchase_lines(v_locked.v_order,p_facts);
  p_facts := public.subscription_register_renewal_purchase_with_shipping__normalize(p_facts, v_locked.v_activation);
  PERFORM public.subscription_renewal_registration__purchase_selection(v_locked.v_order,p_facts);
  v_result := public.subscription_register_renewal_purchase_with_shipping__store(p_order_id, p_facts, v_locked.v_activation);
  RETURN v_result;
END;
$$;

CREATE OR REPLACE FUNCTION public.subscription_complete_renewal_attachment(p_order_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE v_row public.subscription_renewal_attachments; v_activation public.subscription_activations; v_facts jsonb; v_acceptance jsonb; v_order public.commerce_orders; v_basket jsonb; v_template jsonb;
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
  IF v_order.metadata#>'{orderDraftSnapshot,context,bundleAllocations}' IS NOT NULL THEN
    v_template:=public.subscription_bundle_template(v_order.metadata->'orderDraftSnapshot');
  END IF;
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
    -- Keep governed SKU revisions on a single inventory row per SKU.
    IF v_template IS NOT NULL AND v_acceptance IS NOT NULL THEN
      INSERT INTO public.subscription_lines(subscription_id,variant_id,quantity,sort_order,is_addon,unit_price_minor,currency_code)
      SELECT v_row.subscription_id,k.id,sum((l->>'quantity')::integer),min((l->>'lineOrdinal')::integer)-1,false,
        max(coalesce((p#>>'{quoteLine,bundleAllocation,referenceUnitPriceMinor}')::bigint,(l->>'unitAmountMinor')::bigint)),
        v_facts->>'currency'
      FROM jsonb_array_elements(v_template->'lines') WITH ORDINALITY AS lines(l,ord)
      JOIN jsonb_array_elements(v_template->'linePricing') WITH ORDINALITY AS prices(p,ord) USING(ord)
      JOIN public.catalog_skus k ON k.sku=l->>'sku' GROUP BY k.id;
    END IF;
    -- Native activation leaves the first template empty. Use the same frozen
    -- lines as the renewal terms and bind them before making completion durable.
    PERFORM 1 FROM public.subscriptions WHERE id=v_row.subscription_id FOR UPDATE;
    IF v_template IS NULL AND NOT EXISTS(SELECT 1 FROM public.subscription_lines WHERE subscription_id=v_row.subscription_id) THEN
      INSERT INTO public.subscription_lines(subscription_id,variant_id,quantity,sort_order,is_addon,unit_price_minor,currency_code)
      SELECT v_row.subscription_id,k.id,(l->>'quantity')::integer,(l->>'lineOrdinal')::integer-1,
        coalesce((SELECT (p->>'isAddon')::boolean FROM jsonb_array_elements(v_facts#>'{renewalTerms,linePricing}') p
          WHERE p->>'sku'=l->>'sku'),false),(l->>'unitAmountMinor')::bigint,v_facts->>'currency'
      FROM jsonb_array_elements(v_facts->'lines') l JOIN public.catalog_skus k ON k.sku=l->>'sku';
    END IF;
    PERFORM public.catalog_bind_template_v2(v_row.subscription_id,v_acceptance,v_basket);
  END IF;
  INSERT INTO public.subscription_renewal_terms(subscription_id,currency_code,stock_source_key,settlement_channel_key,
    unattended_charge_authorized_at,authorization_ref,payer_account_ref,catalog_acceptance,bundle_template)
    VALUES(v_row.subscription_id,v_facts->>'currency',v_facts->>'stockSourceKey',v_facts->>'settlementChannelKey',
      (v_facts->>'unattendedChargeAuthorizedAt')::timestamptz,v_facts->>'authorizationRef',v_facts->>'payerAccountRef',v_acceptance,v_template);
  IF v_template IS NOT NULL THEN
    PERFORM public.subscription_project_bundle_stock(v_row.subscription_id,v_template);
  ELSE
  INSERT INTO public.subscription_renewal_term_lines(subscription_id,line_ordinal,sku,quantity,unit_amount_minor)
    SELECT v_row.subscription_id,(value->>'lineOrdinal')::integer,value->>'sku',(value->>'quantity')::integer,
      (value->>'unitAmountMinor')::bigint FROM jsonb_array_elements(v_facts->'lines');
  END IF;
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

-- Only the trusted host may apply an already reviewed replacement. Replay is
-- authenticated by owner, key and submitted draft before current eligibility.
CREATE FUNCTION public.subscription_edit_bundle_template(
  p_subscription_id uuid,p_client_id uuid,p_expected_version integer,p_draft jsonb,p_idempotency_key text
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  s public.subscriptions;
  t public.subscription_renewal_terms;
  previous public.subscription_events;
  fingerprint text:=encode(sha256(convert_to(jsonb_build_array(p_expected_version,coalesce(p_draft#>'{context,bundleEditRequest}',p_draft))::text,'UTF8')),'hex');
  event_key text:='bundle-edit:'||p_idempotency_key;
  proposed jsonb;
  chosen jsonb;
  keyset text[];
  minimum_text text;
  demand record;
BEGIN
  SELECT * INTO s FROM public.subscriptions WHERE id=p_subscription_id AND client_id=p_client_id FOR UPDATE;
  IF NOT FOUND OR p_idempotency_key IS NULL OR length(btrim(p_idempotency_key)) NOT BETWEEN 1 AND 120 THEN
    RAISE EXCEPTION 'subscription_edit_bundle_not_allowed' USING ERRCODE='22023';
  END IF;
  SELECT * INTO previous FROM public.subscription_events WHERE subscription_id=s.id AND idempotency_key=event_key;
  IF FOUND THEN
    IF previous.event_type<>'subscription.bundle_template_changed' OR previous.payload->>'fingerprint' IS DISTINCT FROM fingerprint THEN
      RAISE EXCEPTION 'subscription_edit_idempotency_conflict' USING ERRCODE='23505';
    END IF;
    RETURN jsonb_build_object('replay',true,'templateVersion',previous.payload->'templateVersion');
  END IF;
  IF s.status<>'active' OR s.template_version IS DISTINCT FROM p_expected_version THEN
    RAISE EXCEPTION 'subscription_edit_stale_template' USING ERRCODE='22023';
  END IF;
  IF s.next_cycle_at IS NULL OR clock_timestamp()>=s.next_cycle_at-make_interval(hours=>s.edit_window_hours)
    OR EXISTS (SELECT FROM public.subscription_renewal_operations WHERE subscription_id=s.id AND scheduled_at=s.next_cycle_at)
    OR EXISTS (SELECT FROM public.subscription_cycles WHERE subscription_id=s.id AND scheduled_at=s.next_cycle_at
      AND status IN ('payment_pending','paid','retry_scheduled')) THEN
    RAISE EXCEPTION 'subscription_edit_window_closed' USING ERRCODE='22023';
  END IF;
  PERFORM public.subscription_lifecycle_assert_unlocked_cycle(s.id,s.next_cycle_at);
  SELECT * INTO t FROM public.subscription_renewal_terms WHERE subscription_id=s.id FOR UPDATE;
  IF NOT FOUND OR t.bundle_template IS NULL OR t.catalog_acceptance IS NOT NULL
    OR t.currency_code IS DISTINCT FROM p_draft->>'currency' THEN
    RAISE EXCEPTION 'subscription_edit_price_context_missing' USING ERRCODE='22023';
  END IF;
  chosen:=public.commerce_checkout_purchase_selection_v2(
    jsonb_build_object('quote',p_draft||(p_draft->'totals')),p_draft);
  IF chosen IS NULL OR chosen->'configuration' IS DISTINCT FROM t.bundle_template#>'{purchaseSelection,configuration}'
    OR chosen#>'{subscription,cadenceDays}' IS DISTINCT FROM to_jsonb(s.cadence_days)
    OR EXISTS(SELECT FROM jsonb_array_elements(p_draft->'lines') q
      WHERE (q#>>'{lineSubtotalGross,amountMinor}')::numeric IS DISTINCT FROM
        (q->>'quantity')::numeric*(q#>>'{unitPriceGross,amountMinor}')::numeric)
    OR chosen->'lines' @> '[{"mode":"one_time"}]'::jsonb
    OR p_draft->'discounts' IS DISTINCT FROM '[]'::jsonb
    OR p_draft#>'{totals,discountTotalGross,amountMinor}' IS DISTINCT FROM '0'::jsonb THEN
    RAISE EXCEPTION 'subscription_edit_bundle_not_allowed' USING ERRCODE='22023';
  END IF;
  PERFORM public.catalog_admission_check_legacy_draft(event_key,p_draft,p_client_id,true);
  keyset:=public.commerce_validate_bundle_allocations(p_draft);
  -- Lock the installed servicing rule through the write. A completed command
  -- replays above even if the shop later changes its minimum.
  SELECT value_text INTO minimum_text FROM public.commerce_settings
    WHERE key='subscription_minimum_base_units' FOR SHARE;
  IF minimum_text IS NULL OR minimum_text !~ '^[1-9][0-9]{0,9}$' OR (length(minimum_text)=10 AND minimum_text>'2147483647') THEN
    RAISE EXCEPTION 'subscription_reprice_minimum_base_units_unavailable' USING ERRCODE='22023';
  END IF;
  IF p_draft#>>'{context,bundleEditMinimumBaseUnits}' IS DISTINCT FROM minimum_text THEN
    RAISE EXCEPTION 'subscription_reprice_terms_not_admitted' USING ERRCODE='22023';
  END IF;
  IF (SELECT sum((l->>'quantity')::integer) FROM jsonb_array_elements(chosen->'lines') l)<minimum_text::bigint THEN
    RAISE EXCEPTION 'subscription_edit_below_minimum_order_units' USING ERRCODE='22023';
  END IF;
  proposed:=public.subscription_bundle_template(p_draft);
  -- A fixed sibling may stay on the plan. Compare its commercial identity,
  -- physical contents and allocated money independently of regenerated keys.
  IF proposed IS NULL OR NOT EXISTS(
    SELECT FROM jsonb_array_elements(proposed->'bundleAllocations') a
    JOIN public.catalog_bundles b ON b.id::text=a->>'bundleId'
    WHERE b.composition_constraint#>'{data,editable}'='true'::jsonb
  ) OR EXISTS(
    WITH immutable AS (
      SELECT source,part->>'bundleLineKey' AS parent,part->>'bundleIndex' AS instance,
        p->>'sku' AS sku,p->'quantity' AS qty,p->'unitAmountMinor' AS unit
      FROM (VALUES ('old',t.bundle_template),('new',proposed)) AS versions(source,doc)
      CROSS JOIN jsonb_array_elements(doc->'linePricing') p
      CROSS JOIN LATERAL (SELECT p#>'{quoteLine,bundleAllocation}' AS part) AS allocation
      JOIN public.catalog_bundles b ON b.id::text=part->>'bundleId'
      WHERE b.composition_constraint#>'{data,editable}' IS DISTINCT FROM 'true'::jsonb
    )
    SELECT FROM immutable GROUP BY parent,instance,sku,qty,unit
    HAVING count(*) FILTER(WHERE source='old')<>count(*) FILTER(WHERE source='new')
  ) OR EXISTS(
    WITH prior AS (
      SELECT DISTINCT a-ARRAY['lineKey','referenceUnitPriceMinor'] AS ref FROM jsonb_array_elements(t.bundle_template->'bundleAllocations') a
    ), fresh AS (
      SELECT DISTINCT a-ARRAY['lineKey','referenceUnitPriceMinor'] AS ref FROM jsonb_array_elements(proposed->'bundleAllocations') a
    )
    SELECT FROM prior FULL JOIN fresh USING(ref) WHERE prior.ref IS NULL OR fresh.ref IS NULL
  ) OR EXISTS(
    WITH prior AS (
      SELECT l->>'lineKey' AS key,l,p->'unitAmountMinor' AS price
      FROM jsonb_array_elements(t.bundle_template#>'{purchaseSelection,lines}') WITH ORDINALITY AS old_lines(l,i)
      JOIN jsonb_array_elements(t.bundle_template->'linePricing') WITH ORDINALITY AS old_prices(p,i) USING(i)
      WHERE NOT (p->'quoteLine' ? 'bundleAllocation')
    ), fresh AS (
      SELECT l->>'lineKey' AS key,l,p->'unitAmountMinor' AS price
      FROM jsonb_array_elements(chosen->'lines') WITH ORDINALITY AS new_lines(l,i)
      JOIN jsonb_array_elements(proposed->'linePricing') WITH ORDINALITY AS new_prices(p,i) USING(i)
      WHERE NOT l->>'lineKey'=ANY(keyset)
    )
    SELECT FROM prior FULL JOIN fresh USING(key) WHERE (prior.l,prior.price) IS DISTINCT FROM (fresh.l,fresh.price)
  ) THEN RAISE EXCEPTION 'subscription_edit_bundle_not_allowed' USING ERRCODE='22023'; END IF;

  IF NOT pg_try_advisory_xact_lock(846832106,1) THEN
    RAISE EXCEPTION 'inventory_admission_busy' USING ERRCODE='55P03';
  END IF;
  FOR demand IN SELECT l->>'sku' AS sku,sum((l->>'quantity')::int) AS qty
    FROM jsonb_array_elements(proposed->'lines') l GROUP BY 1 ORDER BY 1
  LOOP
    PERFORM 1 FROM public.fulfillment_stock_current WHERE source_key=t.stock_source_key AND sku=demand.sku FOR UPDATE;
    IF NOT FOUND OR (public.inventory_available_to_promise(t.stock_source_key,demand.sku,clock_timestamp(),true)
      ->>'available_quantity')::bigint < demand.qty THEN
      RAISE EXCEPTION 'subscription_edit_inventory_unavailable' USING ERRCODE='22023';
    END IF;
  END LOOP;
  IF clock_timestamp()>=s.next_cycle_at-make_interval(hours=>s.edit_window_hours) THEN
    RAISE EXCEPTION 'subscription_edit_window_closed' USING ERRCODE='22023';
  END IF;
  DELETE FROM public.subscription_renewal_term_lines WHERE subscription_id=s.id;
  PERFORM public.subscription_project_bundle_stock(s.id,proposed);
  UPDATE public.subscription_renewal_terms SET bundle_template=proposed,updated_at=clock_timestamp() WHERE subscription_id=s.id;
  UPDATE public.subscriptions SET template_version=template_version+1,updated_at=clock_timestamp() WHERE id=s.id RETURNING * INTO s;
  INSERT INTO public.subscription_events(subscription_id,event_type,idempotency_key,payload)
  VALUES(s.id,'subscription.bundle_template_changed',event_key,jsonb_build_object('fingerprint',fingerprint,
    'templateVersion',s.template_version,'before',t.bundle_template,'after',proposed));
  RETURN jsonb_build_object('templateVersion',s.template_version,'replay',false);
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
  IF v_template IS NOT NULL THEN
    v_purchase:=public.subscription_renewal_purchase_terms(v_subscription_id);
    v_shipping_terms:=v_purchase#>'{renewalTerms,shippingTerms}';
    SELECT sum((l->>'quantity')::bigint*(l->>'unitAmountMinor')::bigint) INTO v_subtotal
      FROM jsonb_array_elements(v_template->'lines') l;
    v_shipping:=CASE WHEN v_shipping_terms IS NULL THEN (v_purchase->>'shippingAmountMinor')::bigint
      WHEN v_subtotal >= (v_shipping_terms->>'freeThresholdMinor')::bigint THEN 0
      ELSE (v_shipping_terms->>'flatMinor')::bigint END;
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
      OR p_cycle_snapshot#>'{pricingSnapshot,totalAmountMinor}' IS DISTINCT FROM to_jsonb(v_subtotal+v_shipping)
      OR p_cycle_snapshot->'totalAmountMinor' IS DISTINCT FROM to_jsonb(v_subtotal+v_shipping)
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

CREATE OR REPLACE FUNCTION public.fulfillment_reserve_subscription_renewal(
  p_operation_id uuid,
  p_claim_token uuid,
  p_hold_seconds integer DEFAULT 900,
  p_now timestamptz DEFAULT now()
)
RETURNS jsonb
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_operation public.subscription_renewal_operations%ROWTYPE;
  v_reservation public.fulfillment_inventory_reservations%ROWTYPE;
  v_line jsonb;
  v_source text;
  v_sku text;
  v_quantity integer;
  v_available integer;
BEGIN
  IF p_operation_id IS NULL OR p_claim_token IS NULL
    OR p_hold_seconds IS NULL OR p_hold_seconds NOT BETWEEN 60 AND 86400
  THEN
    RAISE EXCEPTION 'fulfillment_renewal_reservation_invalid_input' USING ERRCODE = '22023';
  END IF;

DECLARE prior_ms integer;
BEGIN
  IF pg_catalog.current_setting('transaction_isolation')<>'read committed' THEN
    RAISE EXCEPTION 'inventory_admission_isolation_unsupported' USING ERRCODE='22023';
  END IF;
  IF NOT pg_catalog.pg_try_advisory_xact_lock(846832106,1) THEN
    RAISE EXCEPTION 'inventory_admission_busy' USING ERRCODE='55P03';
  END IF;
  SELECT setting::integer INTO prior_ms FROM pg_catalog.pg_settings WHERE name='lock_timeout';
  PERFORM pg_catalog.set_config('lock_timeout',CASE WHEN prior_ms=0 THEN '50' ELSE least(prior_ms,50)::text END,true);
END;
  SELECT * INTO v_operation FROM public.subscription_renewal_operations
   WHERE id = p_operation_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'fulfillment_renewal_reservation_operation_not_found' USING ERRCODE = '22023';
  END IF;
  IF v_operation.claim_token <> p_claim_token
    OR v_operation.lease_expires_at <= COALESCE(p_now, now())
  THEN
    RAISE EXCEPTION 'fulfillment_renewal_reservation_stale_claim' USING ERRCODE = '40001';
  END IF;

  SELECT * INTO v_reservation FROM public.fulfillment_inventory_reservations
   WHERE renewal_operation_id = p_operation_id FOR UPDATE;
  IF FOUND THEN
    IF v_reservation.operation_fingerprint <> v_operation.operation_fingerprint THEN
      RAISE EXCEPTION 'fulfillment_renewal_reservation_fingerprint_conflict' USING ERRCODE = '23505';
    END IF;
    IF v_reservation.status = 'held'
      AND v_reservation.expires_at <= COALESCE(p_now, now())
      AND v_operation.state = 'reserved'
    THEN
      UPDATE public.fulfillment_inventory_reservations
         SET status = 'expired', expires_at = NULL,
             terminal_reason = 'reservation_expired', updated_at = COALESCE(p_now, now())
       WHERE id = v_reservation.id
       RETURNING * INTO v_reservation;
      UPDATE public.subscription_renewal_operations
         SET state = 'refused', terminal_outcome = 'refused',
             terminal_reason = 'reservation_expired', terminal_at = COALESCE(p_now, now()),
             updated_at = COALESCE(p_now, now())
       WHERE id = p_operation_id RETURNING * INTO v_operation;
      INSERT INTO public.subscription_renewal_outcomes (
        renewal_operation_id, operation_fingerprint, event_key, outcome, reason, occurred_at
      ) VALUES (
        p_operation_id, v_operation.operation_fingerprint,
        v_operation.identity_key || ':reservation-expired', 'refused',
        'reservation_expired', COALESCE(p_now, now()));
      RETURN jsonb_build_object(
        'reserved', false, 'replayed', true, 'reservationId', v_reservation.id,
        'status', 'expired', 'reason', 'reservation_expired');
    END IF;
    RETURN jsonb_build_object(
      'reserved', v_reservation.status IN ('held', 'committed', 'consumed'),
      'replayed', true, 'reservationId', v_reservation.id,
      'status', v_reservation.status, 'reason', v_reservation.terminal_reason);
  END IF;

  IF v_operation.state <> 'claimed' THEN
    RAISE EXCEPTION 'fulfillment_renewal_reservation_invalid_state' USING ERRCODE = '22023';
  END IF;
  v_source := v_operation.cycle_snapshot->>'stockSourceKey';
  IF v_source IS NULL OR v_source !~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$' THEN
    RAISE EXCEPTION 'fulfillment_renewal_reservation_invalid_snapshot' USING ERRCODE = '22023';
  END IF;

  -- Lock all stock rows in a deterministic order before computing ATP, so two different
  -- operations containing the same SKUs cannot both spend the same observed availability.
  PERFORM stock.sku
    FROM public.fulfillment_stock_current stock
    JOIN jsonb_array_elements(v_operation.cycle_snapshot->'lines') line
      ON stock.source_key = v_source AND stock.sku = line->>'sku'
   ORDER BY stock.sku
   FOR UPDATE OF stock;

  FOR v_line IN SELECT jsonb_build_object('sku',l->>'sku','quantity',sum((l->>'quantity')::integer))
    FROM jsonb_array_elements(v_operation.cycle_snapshot->'lines') l GROUP BY l->>'sku' ORDER BY l->>'sku'
  LOOP
    v_sku := v_line->>'sku';
    BEGIN v_quantity := (v_line->>'quantity')::integer;
    EXCEPTION WHEN invalid_text_representation OR numeric_value_out_of_range THEN
      RAISE EXCEPTION 'fulfillment_renewal_reservation_invalid_snapshot' USING ERRCODE = '22023';
    END;
    IF btrim(COALESCE(v_sku, '')) = '' OR v_quantity < 1 THEN
      RAISE EXCEPTION 'fulfillment_renewal_reservation_invalid_snapshot' USING ERRCODE = '22023';
    END IF;

    SELECT (public.inventory_available_to_promise(v_source,v_sku,COALESCE(p_now,now()),true)
      ->>'available_quantity')::integer INTO v_available;
    IF v_available < v_quantity THEN
      UPDATE public.subscription_renewal_operations
         SET state = 'refused', terminal_outcome = 'refused',
             terminal_reason = 'inventory_unavailable', terminal_at = COALESCE(p_now, now()),
             updated_at = COALESCE(p_now, now())
       WHERE id = p_operation_id RETURNING * INTO v_operation;
      INSERT INTO public.subscription_renewal_outcomes (
        renewal_operation_id, operation_fingerprint, event_key, outcome, reason, occurred_at
      ) VALUES (
        p_operation_id, v_operation.operation_fingerprint,
        v_operation.identity_key || ':inventory', 'refused', 'inventory_unavailable',
        COALESCE(p_now, now()));
      RETURN jsonb_build_object(
        'reserved', false, 'replayed', false, 'reservationId', NULL,
        'status', 'refused', 'reason', 'inventory_unavailable');
    END IF;
  END LOOP;

  INSERT INTO public.fulfillment_inventory_reservations (
    renewal_operation_id, operation_fingerprint, source_key, expires_at, created_at, updated_at
  ) VALUES (
    p_operation_id, v_operation.operation_fingerprint, v_source,
    COALESCE(p_now, now()) + make_interval(secs => p_hold_seconds),
    COALESCE(p_now, now()), COALESCE(p_now, now())
  ) RETURNING * INTO v_reservation;

  FOR v_line IN SELECT jsonb_build_object('sku',l->>'sku','quantity',sum((l->>'quantity')::integer))
    FROM jsonb_array_elements(v_operation.cycle_snapshot->'lines') l GROUP BY l->>'sku' ORDER BY l->>'sku'
  LOOP
    INSERT INTO public.fulfillment_inventory_reservation_lines (
      reservation_id, operation_fingerprint, sku, quantity
    ) VALUES (
      v_reservation.id, v_operation.operation_fingerprint,
      v_line->>'sku', (v_line->>'quantity')::integer);
  END LOOP;

  UPDATE public.subscription_renewal_operations
     SET state = 'reserved', updated_at = COALESCE(p_now, now())
   WHERE id = p_operation_id;
  RETURN jsonb_build_object(
    'reserved', true, 'replayed', false, 'reservationId', v_reservation.id,
    'status', 'held', 'reason', NULL);
END;
$$;

CREATE OR REPLACE FUNCTION public.subscription_stock_wait_recover_refusal(p_operation_id uuid,p_fingerprint text,p_worker text,p_now timestamptz DEFAULT now())
RETURNS jsonb LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE s public.subscriptions; op public.subscription_renewal_operations; c public.subscription_stock_wait_cases;
 r public.fulfillment_inventory_reservations; deficits jsonb; token uuid:=gen_random_uuid();
BEGIN
DECLARE prior_ms integer;
BEGIN
  IF pg_catalog.current_setting('transaction_isolation')<>'read committed' THEN
    RAISE EXCEPTION 'inventory_admission_isolation_unsupported' USING ERRCODE='22023';
  END IF;
  IF NOT pg_catalog.pg_try_advisory_xact_lock(846832106,1) THEN
    RAISE EXCEPTION 'inventory_admission_busy' USING ERRCODE='55P03';
  END IF;
  SELECT setting::integer INTO prior_ms FROM pg_catalog.pg_settings WHERE name='lock_timeout';
  PERFORM pg_catalog.set_config('lock_timeout',CASE WHEN prior_ms=0 THEN '50' ELSE least(prior_ms,50)::text END,true);
END;
 SELECT * INTO s FROM public.subscriptions WHERE id=(SELECT subscription_id FROM public.subscription_renewal_operations WHERE id=p_operation_id) FOR UPDATE;
 SELECT * INTO op FROM public.subscription_renewal_operations WHERE id=p_operation_id FOR UPDATE;
 SELECT * INTO c FROM public.subscription_stock_wait_cases WHERE renewal_operation_id=p_operation_id FOR UPDATE;
 SELECT * INTO r FROM public.fulfillment_inventory_reservations WHERE renewal_operation_id=p_operation_id FOR UPDATE;
 IF op.id IS NULL OR s.status<>'active' OR s.next_cycle_at IS DISTINCT FROM op.scheduled_at OR
  op.operation_fingerprint IS DISTINCT FROM p_fingerprint OR btrim(COALESCE(p_worker,''))='' OR
  (c.id IS NOT NULL AND (c.fingerprint<>op.operation_fingerprint OR c.cycle_snapshot<>op.cycle_snapshot OR c.identity_key<>op.identity_key OR c.state='closed')) THEN
  RAISE EXCEPTION 'stock_wait_binding_changed' USING ERRCODE='22023'; END IF;
 IF c.state='stock_secured' AND op.state='reserved' AND r.status='held' AND r.expires_at>p_now AND op.lease_expires_at>p_now THEN
  RETURN public.subscription_renewal_operation_response(op,false,true,'stock_secured'); END IF;
 IF NOT COALESCE(((op.state='refused' AND op.terminal_reason IN ('inventory_unavailable','reservation_expired')) OR
  (op.state='reserved' AND c.state='stock_secured' AND r.status='held')),false) OR op.lease_expires_at>p_now OR
  op.attempt_prepared_at IS NOT NULL OR op.external_attempt_ref IS NOT NULL OR op.external_attempt_acknowledged_at IS NOT NULL OR
  EXISTS(SELECT 1 FROM public.subscription_cycles WHERE renewal_operation_id=op.id) OR
  EXISTS(SELECT 1 FROM public.commerce_orders WHERE renewal_operation_id=op.id) OR
  EXISTS(SELECT 1 FROM public.commerce_settlement_intents WHERE renewal_operation_id=op.id) OR
  EXISTS(SELECT 1 FROM public.subscription_renewal_outcomes WHERE renewal_operation_id=op.id AND
   (outcome<>'refused' OR reason IS NULL OR reason NOT IN ('inventory_unavailable','reservation_expired') OR external_ref IS NOT NULL
    OR operation_fingerprint<>op.operation_fingerprint OR event_key NOT IN (op.identity_key||':inventory',op.identity_key||':reservation-expired'))) OR
  (r.id IS NOT NULL AND (r.operation_fingerprint<>p_fingerprint OR r.source_key IS DISTINCT FROM op.cycle_snapshot->>'stockSourceKey' OR (r.status NOT IN ('expired','released') AND NOT (r.status='held' AND c.state='stock_secured')))) THEN
  RAISE EXCEPTION 'stock_wait_recovery_provider_owned_or_not_eligible' USING ERRCODE='22023'; END IF;
 deficits:=public.subscription_stock_wait_deficits(op.cycle_snapshot,op.id,p_now);
 INSERT INTO public.subscription_stock_wait_cases(subscription_id,client_id,renewal_operation_id,scheduled_at,cycle_number,state,due_snapshot,cycle_snapshot,fingerprint,identity_key,deficits,opened_at,last_checked_at)
 VALUES(s.id,s.client_id,op.id,op.scheduled_at,op.cycle_number,'waiting',to_jsonb(op),op.cycle_snapshot,op.operation_fingerprint,op.identity_key,deficits,p_now,p_now)
 ON CONFLICT(subscription_id,scheduled_at) DO UPDATE SET deficits=EXCLUDED.deficits,last_checked_at=p_now RETURNING * INTO c;
 IF jsonb_array_length(deficits)>0 THEN
  UPDATE public.subscription_stock_wait_cases SET state='waiting',block_reason='inventory_unavailable' WHERE id=c.id RETURNING * INTO c;
  PERFORM public.subscription_stock_wait_enqueue(c,'started');
  RETURN jsonb_build_object('waiting',true,'caseId',c.id,'deficits',deficits);
 END IF;
 -- All effects inside this block roll back on a stock shortage. The wait row
 -- remains outside it; prior commitments are never released to try another SKU.
 BEGIN
  -- The base stock rail uses one local refusal key per schedule/reason. Archive
  -- those exact non-payment receipts before clearing them for this bounded
  -- reset, so a later expiry can reuse the original key without a unique-key
  -- failure. Provider/money outcomes are rejected above and never removed.
  UPDATE public.subscription_stock_wait_cases SET refusal_observations=refusal_observations||
   COALESCE((SELECT jsonb_agg(to_jsonb(observation) ORDER BY occurred_at,id) FROM public.subscription_renewal_outcomes observation WHERE renewal_operation_id=op.id),'[]'::jsonb)
   WHERE id=c.id;
  DELETE FROM public.subscription_renewal_outcomes WHERE renewal_operation_id=op.id;
  UPDATE public.subscription_renewal_operations SET state='claimed',terminal_outcome=NULL,terminal_reason=NULL,terminal_at=NULL,
   claim_token=token,claim_generation=claim_generation+1,claimed_by=p_worker,claimed_at=p_now,lease_expires_at=p_now+interval '5 minutes',updated_at=p_now WHERE id=op.id;
  IF r.id IS NULL THEN
   IF NOT (public.fulfillment_reserve_subscription_renewal(op.id,token,900,p_now)->>'reserved')::boolean THEN
    RAISE EXCEPTION 'stock_wait_atomic_shortage' USING ERRCODE='23514'; END IF;
  ELSE
   -- Restore exactly the expired reservation's original frozen lines.
   IF (SELECT jsonb_agg(jsonb_build_object('sku',sku,'quantity',quantity) ORDER BY sku) FROM public.fulfillment_inventory_reservation_lines WHERE reservation_id=r.id)
    IS DISTINCT FROM (SELECT jsonb_agg(jsonb_build_object('sku',sku,'quantity',quantity) ORDER BY sku)
      FROM (SELECT l->>'sku' AS sku,sum((l->>'quantity')::integer) AS quantity
        FROM jsonb_array_elements(op.cycle_snapshot->'lines') l GROUP BY 1) frozen) THEN
    RAISE EXCEPTION 'stock_wait_reservation_snapshot_mismatch'; END IF;
   UPDATE public.fulfillment_inventory_reservations SET status='held',expires_at=p_now+interval '15 minutes',terminal_reason=NULL,updated_at=p_now WHERE id=r.id;
   UPDATE public.subscription_renewal_operations SET state='reserved' WHERE id=op.id;
  END IF;
 EXCEPTION WHEN check_violation THEN
  IF SQLERRM<>'stock_wait_atomic_shortage' THEN RAISE; END IF;
  UPDATE public.subscription_stock_wait_cases SET block_reason='inventory_unavailable',state='waiting' WHERE id=c.id;
  RETURN jsonb_build_object('waiting',true,'caseId',c.id);
 END;
 UPDATE public.subscription_stock_wait_cases SET state='stock_secured',deficits='[]',block_reason=NULL,
  stock_secured_at=COALESCE(stock_secured_at,p_now),last_checked_at=p_now WHERE id=c.id;
 SELECT * INTO op FROM public.subscription_renewal_operations WHERE id=op.id;
 RETURN public.subscription_renewal_operation_response(op,true,false,'stock_secured')||jsonb_build_object('waiting',false,'caseId',c.id);
END;
$$;

REVOKE ALL ON FUNCTION public.commerce_bundle_split_matches(jsonb,bigint),
  public.commerce_validate_bundle_allocations(jsonb),
  public.subscription_validate_purchase_lines(public.commerce_orders,jsonb),
  public.subscription_bundle_template(jsonb),
  public.subscription_project_bundle_stock(uuid,jsonb),
  public.subscription_edit_bundle_template(uuid,uuid,integer,jsonb,text) FROM PUBLIC;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='anon') THEN
  EXECUTE 'REVOKE ALL ON FUNCTION public.commerce_bundle_split_matches(jsonb,bigint),
  public.commerce_validate_bundle_allocations(jsonb),
  public.subscription_validate_purchase_lines(public.commerce_orders,jsonb),
  public.subscription_bundle_template(jsonb),
  public.subscription_project_bundle_stock(uuid,jsonb),
  public.subscription_edit_bundle_template(uuid,uuid,integer,jsonb,text) FROM anon';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='authenticated') THEN
  EXECUTE 'REVOKE ALL ON FUNCTION public.commerce_bundle_split_matches(jsonb,bigint),
  public.commerce_validate_bundle_allocations(jsonb),
  public.subscription_validate_purchase_lines(public.commerce_orders,jsonb),
  public.subscription_bundle_template(jsonb),
  public.subscription_project_bundle_stock(uuid,jsonb),
  public.subscription_edit_bundle_template(uuid,uuid,integer,jsonb,text) FROM authenticated';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='service_role') THEN
  EXECUTE 'REVOKE ALL ON FUNCTION public.commerce_bundle_split_matches(jsonb,bigint),
  public.commerce_validate_bundle_allocations(jsonb),
  public.subscription_validate_purchase_lines(public.commerce_orders,jsonb),
  public.subscription_bundle_template(jsonb),
  public.subscription_project_bundle_stock(uuid,jsonb),
  public.subscription_edit_bundle_template(uuid,uuid,integer,jsonb,text) FROM service_role';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='service_role') THEN
  EXECUTE 'GRANT EXECUTE ON FUNCTION public.commerce_validate_bundle_allocations(jsonb),
    public.subscription_edit_bundle_template(uuid,uuid,integer,jsonb,text) TO service_role';
END IF; END; $$;
