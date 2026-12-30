-- The accepted basket is the buyer's original pair of lines. The purchase
-- selection instead identifies each priced component for stock and refunds.
CREATE FUNCTION public.commerce_checkout_gross_box_v1(p_context jsonb, p_currency text)
RETURNS boolean LANGUAGE sql IMMUTABLE SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
  WITH declared AS (
    SELECT * FROM jsonb_array_elements(CASE WHEN jsonb_typeof(p_context#>'{bundleSelection,lines}') = 'array'
      THEN p_context#>'{bundleSelection,lines}' END)
  ), parts AS (
    SELECT * FROM jsonb_array_elements(CASE WHEN jsonb_typeof(p_context->'bundleAllocations') = 'array'
      THEN p_context->'bundleAllocations' END)
  ), physical AS (
    SELECT * FROM jsonb_array_elements(CASE WHEN jsonb_typeof(p_context#>'{purchaseSelection,lines}') = 'array'
      THEN p_context#>'{purchaseSelection,lines}' END)
  )
  SELECT COALESCE(
    p_context->>'mode' = 'one_time'
    AND p_context->'promoCodes' = '[]'::jsonb
    AND NOT p_context ?| ARRAY['taxPostingSnapshot','acquisitionTerms','renewalGroups']
    AND p_context->>'selectionAcceptanceDigest' ~ '^[0-9a-f]{64}$'
    AND p_context#>'{purchaseSelection,schemaVersion}' = '2'::jsonb
    AND p_context#>'{bundleSelection,schemaVersion}' = '2'::jsonb
    AND p_context#>'{bundleSelection,configuration}' = p_context#>'{purchaseSelection,configuration}'
    AND (p_context->'bundleSelection') - ARRAY['schemaVersion','configuration','lines'] = '{}'::jsonb
    AND NOT p_context->'purchaseSelection' ? 'subscription'
    AND (SELECT count(*) FROM declared) = 2
    AND EXISTS (
      SELECT FROM declared box, declared extra
      WHERE box.value @> '{"mode":"one_time","quantity":1}' AND box.value - ARRAY['lineKey','mode','quantity','bundle'] = '{}'::jsonb
        AND (box.value->'bundle') - ARRAY['code','choices'] = '{}'::jsonb
        AND jsonb_typeof(box.value#>'{bundle,code}') = 'string'
        AND box.value#>>'{bundle,code}' ~ '^[A-Za-z0-9._:-]{1,128}$'
        AND extra.value @> '{"mode":"one_time","quantity":1}' AND NOT extra.value ? 'bundle'
        AND jsonb_typeof(extra.value->'sku') = 'string'
        AND box.value->'lineKey' <> extra.value->'lineKey'
        AND (SELECT bool_and((part->'bundleLineKey',part->'bundleCode',part->'bundleIndex')
          IS NOT DISTINCT FROM (box.value->'lineKey',box.value#>'{bundle,code}','1'::jsonb)) FROM parts AS p(part))
        -- Compare the frozen choice as a set. Split prices may produce several
        -- rows per SKU. Only allocated rows count, never a loose unit of that SKU.
        AND (NOT box.value->'bundle' ? 'choices' OR
          (SELECT jsonb_agg(choice ORDER BY choice->>'sku') FROM jsonb_array_elements(
            CASE WHEN jsonb_typeof(box.value#>'{bundle,choices}') = 'array' THEN box.value#>'{bundle,choices}' END) choice)
          = (SELECT jsonb_agg(to_jsonb(units) ORDER BY sku) FROM (
              SELECT item->>'sku' AS sku, sum(CASE WHEN item->>'quantity' ~ '^[1-9][0-9]?$'
                THEN (item->>'quantity')::int END) AS quantity
              FROM physical line(item) WHERE EXISTS (SELECT FROM parts WHERE parts.value->'lineKey' = item->'lineKey')
              GROUP BY 1
            ) units))
        -- The existing allocation validator checks every allocated key against
        -- the priced selection and catalogue. Only the exact extra may remain.
        AND (SELECT jsonb_agg(item) FROM physical line(item)
          WHERE NOT EXISTS (SELECT FROM parts WHERE parts.value->'lineKey' = item->'lineKey')) = jsonb_build_array(extra.value))
    AND EXISTS (SELECT FROM public.payment_provider_profile(p_context->>'paymentChannel') profile
      WHERE profile.provider = p_context->>'paymentChannel' AND profile.refund_kind = 'cumulative-snapshot'
        AND profile.refund_event_money_original AND profile.requires_attempt_truth AND profile.one_time_flow = 'one_time_payment')
    AND p_context->'paymentScope' = jsonb_build_object(
      'installationRef',p_context#>>'{paymentScope,installationRef}','accountRef',p_context#>>'{paymentScope,accountRef}',
      'providerKey',p_context->>'paymentChannel','channelKey',p_context->>'paymentChannel',
      'mode','test','currency',p_currency,'methodKey','card')
    AND btrim(p_context#>>'{paymentScope,accountRef}') <> ''
    AND btrim(p_context#>>'{paymentScope,installationRef}') <> '', false)
$$;

REVOKE ALL ON FUNCTION public.commerce_checkout_gross_box_v1(jsonb,text) FROM PUBLIC;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='anon') THEN
  EXECUTE 'REVOKE ALL ON FUNCTION public.commerce_checkout_gross_box_v1(jsonb,text) FROM anon';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='authenticated') THEN
  EXECUTE 'REVOKE ALL ON FUNCTION public.commerce_checkout_gross_box_v1(jsonb,text) FROM authenticated';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='service_role') THEN
  EXECUTE 'GRANT EXECUTE ON FUNCTION public.commerce_checkout_gross_box_v1(jsonb,text) TO service_role';
END IF; END; $$;

CREATE OR REPLACE FUNCTION public.commerce_checkout_purchase_selection_v2(p_quote_snapshot jsonb,p_draft jsonb)
RETURNS jsonb LANGUAGE plpgsql IMMUTABLE SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  quote jsonb:=p_quote_snapshot->'quote';
  context jsonb:=p_draft->'context';
  selection jsonb:=context->'purchaseSelection';
  plan jsonb:=selection->'subscription';
  scoped_gross boolean:=p_draft->'taxIncluded' = 'true'::jsonb AND context ? 'paymentScope';
  market text:=p_draft#>>'{lines,0,tax,country}';
  recurring boolean;
  component text;
BEGIN
  IF selection IS NULL AND quote#>'{context,purchaseSelection}' IS NULL
    AND context->'bundleAllocations' IS NULL AND quote#>'{context,bundleAllocations}' IS NULL THEN RETURN NULL; END IF;
  IF jsonb_typeof(selection) IS DISTINCT FROM 'object'
    OR selection->'schemaVersion' IS DISTINCT FROM '2'::jsonb
    OR (p_draft->'taxIncluded' IS DISTINCT FROM 'true'::jsonb AND NOT coalesce(
      p_draft->'taxIncluded'='false'::jsonb AND (context->>'paymentChannel'='offline_card' OR context ? 'paymentScope')
        AND context->>'pricingMode'='net_fixed' AND p_draft->>'currency'='USD',false))
    OR (p_draft->'taxIncluded'='true'::jsonb AND (context ? 'paymentScope' OR context->>'paymentChannel' <> 'sandbox')
      AND NOT public.commerce_checkout_gross_box_v1(context,p_draft->>'currency'))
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
  -- The host quotes every position against one inclusive market. A currency
  -- or two identical copies of the same draft cannot establish that market.
  IF scoped_gross AND (
    (market COLLATE "C" ~ '^[A-Z]{2}$' AND market <> 'US') IS NOT TRUE
    OR context ? 'taxCalculationId'
    OR coalesce(context->'pricingMode','"gross_fixed"'::jsonb) <> '"gross_fixed"'::jsonb
    OR coalesce(context->'amountBasis','"inclusive"'::jsonb) <> '"inclusive"'::jsonb
    OR jsonb_typeof(p_draft->'discounts') IS DISTINCT FROM 'array'
    OR EXISTS (SELECT FROM jsonb_array_elements(p_draft->'discounts') d WHERE d->>'code' IS NOT NULL)
  ) THEN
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
      OR (scoped_gross AND (line#>'{tax,country}' IS DISTINCT FROM to_jsonb(market)
        OR line#>'{tax,included}' IS DISTINCT FROM 'true'::jsonb
        OR line#>'{catalogFacts,basePriceEntryId}' IS DISTINCT FROM line#>'{catalogFacts,resolvedPriceEntryId}'))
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
    OR NOT coalesce((
      p_draft->'discounts'='[]'::jsonb AND p_draft#>'{totals,discountTotalGross,amountMinor}'='0'::jsonb
    ) OR (
      p_draft->'taxIncluded'='false'::jsonb AND jsonb_array_length(p_draft->'discounts')=1
      AND p_draft#>'{discounts,0}' @> '{"appliesTo":"order_total","reasonCode":"promotion_v2:fixed_amount"}'
      AND NOT (p_draft#>'{discounts,0}' ? 'code') AND (p_draft#>>'{discounts,0,amountOffMinor}')::bigint>0
      AND p_draft#>'{discounts,0,amountOffMinor}'=p_draft#>'{totals,discountTotalGross,amountMinor}'
    ),false)
    OR coalesce(p_draft#>'{totals,shippingDiscountGross,amountMinor}','0'::jsonb)<>'0'::jsonb) THEN
    RAISE EXCEPTION 'commerce_order_draft_mixed_promotion_unsupported' USING ERRCODE='22023';
  END IF;
  RETURN selection;
END;
$$;

CREATE OR REPLACE FUNCTION public.commerce_validate_bundle_allocations(p_draft jsonb)
RETURNS text[] LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  allocations jsonb:=p_draft#>'{context,bundleAllocations}';
  selection jsonb:=p_draft#>'{context,purchaseSelection,lines}';
  result text[];
  batch record;
  promotion_id_input text;
  offer public.catalog_bundles;
  price public.catalog_bundle_prices;
  rules jsonb;
  components jsonb;
  evaluated_at timestamptz;
  net boolean:=coalesce(p_draft->'taxIncluded'='false'::jsonb,false);
  scoped_gross boolean:=p_draft->'taxIncluded' = 'true'::jsonb AND p_draft->'context' ? 'paymentScope';
  basis text:=CASE WHEN net THEN 'net' ELSE 'gross' END;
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
    WHERE bp.bundle_id=offer.id AND bp.mode IN (batch.mode,'any') AND bp.active AND bp.amount_kind=basis AND bp.target_price_minor>0
      AND bp.valid_from<=evaluated_at AND (bp.valid_to IS NULL OR bp.valid_to>evaluated_at)
      AND pl.status='active' AND pl.currency=p_draft->>'currency' AND coalesce(pl.amount_basis,'tax_inclusive')=
        CASE WHEN net THEN 'tax_exclusive' ELSE 'tax_inclusive' END
      AND (NOT net OR (pl.region_code='US' AND batch.mode='subscription'))
      AND (NOT scoped_gross OR pl.region_code=p_draft#>>'{lines,0,tax,country}')
      AND pl.valid_from<=evaluated_at AND (pl.valid_to IS NULL OR pl.valid_to>evaluated_at)
      AND bp.price_list_id=(SELECT p.price_list_id FROM public.price_entries p
        WHERE p.id::text=batch.parts#>>'{0,facts,resolvedPriceEntryId}')
    ORDER BY (bp.mode=batch.mode) DESC,bp.valid_from DESC,bp.id LIMIT 1 FOR SHARE OF pl;
    IF NOT FOUND OR to_jsonb(price.id) IS DISTINCT FROM batch.identity->'priceId'
      OR EXISTS(SELECT FROM public.catalog_bundle_prices bp WHERE bp.bundle_id=offer.id AND bp.id<>price.id
        AND bp.price_list_id=price.price_list_id AND bp.mode=price.mode AND bp.amount_kind=basis AND bp.active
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
          WHERE p.variant_id=sku.id AND p.price_list_id=price.price_list_id AND p.active AND p.amount_kind=basis
            AND (CASE WHEN net THEN p.mode='one_time' ELSE p.mode IN (batch.mode,'any') END) AND p.min_qty=1
            AND p.valid_from<=evaluated_at AND (p.valid_to IS NULL OR p.valid_to>evaluated_at)
          ORDER BY (p.mode=batch.mode) DESC,p.id LIMIT 1 FOR SHARE
        ) ref ON true
        WHERE product.id IS NULL OR c.id IS NULL OR ref.id IS NULL OR ref.unit_price_minor<=0
          OR (SELECT count(*) FROM public.price_entries p WHERE p.variant_id=sku.id
            AND p.price_list_id=price.price_list_id AND p.active AND p.amount_kind=basis AND p.min_qty=1
            AND p.mode=(SELECT x.mode FROM public.price_entries x WHERE x.id=ref.id)
            AND p.valid_from<=evaluated_at AND (p.valid_to IS NULL OR p.valid_to>evaluated_at))<>1
          OR (net AND (part#>'{facts,basePriceEntryId}' IS DISTINCT FROM to_jsonb(ref.id)
            OR part#>'{facts,baseUnitAmountMinor}' IS DISTINCT FROM to_jsonb(ref.unit_price_minor)
            OR part#>'{facts,documentRevisionId}' IS DISTINCT FROM to_jsonb(product.current_document_revision_id)))
          OR part->'reference' IS DISTINCT FROM to_jsonb(ref.unit_price_minor)
          OR part#>>'{facts,version}' IS DISTINCT FROM 'catalog_facts_v1'
          OR part#>'{facts,skuId}' IS DISTINCT FROM to_jsonb(sku.id)
          OR part#>'{facts,resolvedPriceEntryId}' IS DISTINCT FROM to_jsonb(ref.id)
          OR part#>'{facts,resolvedUnitAmountMinor}' IS DISTINCT FROM part->'unit'
          OR part#>'{facts,resolvedLineAmountMinor}' IS DISTINCT FROM to_jsonb((part->>'unit')::numeric*(part->>'qty')::numeric)
          OR part#>'{facts,currency}' IS DISTINCT FROM p_draft->'currency'
      ) THEN RAISE EXCEPTION 'commerce_order_draft_catalog_price_changed' USING ERRCODE='22023'; END IF;

    -- The unallocated position can share a SKU with the box. Bind its own
    -- frozen entry to the same locked list before the legacy price check.
    IF scoped_gross AND NOT EXISTS (
      SELECT FROM jsonb_array_elements(selection) WITH ORDINALITY AS selected(item,i)
      JOIN jsonb_array_elements(p_draft->'lines') WITH ORDINALITY AS priced(line,i) USING (i)
      JOIN public.catalog_skus sku ON sku.sku=item->>'sku'
      JOIN public.price_entries entry ON entry.variant_id=sku.id AND entry.price_list_id=price.price_list_id
      WHERE item->>'lineKey' <> ALL(result) AND entry.active AND entry.mode='one_time'
        AND entry.min_qty=1 AND entry.amount_kind='gross' AND entry.valid_from<=evaluated_at
        AND (entry.valid_to IS NULL OR entry.valid_to>evaluated_at)
        AND line#>'{catalogFacts,skuId}'=to_jsonb(sku.id)
        AND line#>'{catalogFacts,resolvedPriceEntryId}'=to_jsonb(entry.id)
        AND line#>'{catalogFacts,baseUnitAmountMinor}'=to_jsonb(entry.unit_price_minor)
        AND line#>'{unitPriceGross,amountMinor}'=to_jsonb(entry.unit_price_minor)
      FOR SHARE OF entry
    ) THEN RAISE EXCEPTION 'commerce_order_draft_catalog_price_changed' USING ERRCODE='22023'; END IF;

    SELECT jsonb_agg(to_jsonb(piece) ORDER BY sku) INTO components FROM (
      SELECT part->>'sku' AS sku,sum((part->>'qty')::int) AS qty,min((part->>'reference')::bigint) AS reference,
        jsonb_agg(jsonb_build_array(part->'unit',part->'qty') ORDER BY (part->>'unit')::bigint DESC) AS splits
      FROM jsonb_array_elements(batch.parts) part GROUP BY 1
    ) piece;
    rules:=offer.composition_constraint;
    -- The locked offer decides whether a fresh scoped gross box requires choices.
    -- The frozen quantities are checked separately without re-reading this catalogue.
    IF scoped_gross
      AND (rules <> '{}'::jsonb) IS DISTINCT FROM EXISTS (
        SELECT FROM jsonb_array_elements(p_draft#>'{context,bundleSelection,lines}') line
        WHERE line->>'lineKey' = batch.parent AND line->'bundle' ? 'choices'
      ) THEN
      RAISE EXCEPTION 'commerce_order_draft_invalid_purchase_selection' USING ERRCODE='22023';
    END IF;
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
  -- A coupon ID alone must not qualify as a code-free adjustment. Lock in
  -- host order on fresh admission only. Replay uses the original reservation.
  IF scoped_gross THEN
    FOR promotion_id_input IN SELECT d->>'promotionId' FROM jsonb_array_elements(p_draft->'discounts') d
      ORDER BY (d->>'promotionId') COLLATE "C"
    LOOP
      IF NOT EXISTS (SELECT FROM public.commerce_promotion_lock_definition(promotion_id_input) promo
        WHERE promo.definition->>'trigger_type' IN ('automatic','referral') AND promo.definition->>'code' IS NULL) THEN
        RAISE EXCEPTION 'commerce_order_draft_invalid_purchase_selection' USING ERRCODE='22023';
      END IF;
    END LOOP;
  END IF;
  RETURN result;
END;
$$;

CREATE OR REPLACE FUNCTION public.catalog_price_setup_provider_capture_verified(p_order uuid)
RETURNS boolean LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  sale record;
  part record;
  balance jsonb;
  quote jsonb;
  returned bigint := 0;
  expected jsonb;
  verified jsonb := '[]';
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
      AND CASE WHEN o.metadata#>'{quoteSnapshot,quote,context,paymentScope}' IS NULL THEN
        NOT a.request_payload ? 'paymentScope'
      ELSE
        public.commerce_checkout_gross_box_v1(o.metadata#>'{quoteSnapshot,quote,context}',i.currency_code)
        AND a.request_payload->'paymentScope' = o.metadata#>'{quoteSnapshot,quote,context,paymentScope}'
        AND a.provider = a.request_payload#>>'{paymentScope,providerKey}'
        AND e.payload->'providerAccountRef' = a.request_payload#>'{paymentScope,accountRef}'
        AND e.payload->'livemode' = 'false'::jsonb
      END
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
    RETURN balance IS NULL AND extra_events = 0 AND (NOT sale.frozen->'context' ? 'purchaseSelection'
      OR sale.frozen->'context' ? 'paymentScope');
  END IF;

  -- Only direct gross purchases have this proof. Never infer an allocation
  -- from the order total or a return.
  quote := sale.frozen;
  IF balance->>'status' IS DISTINCT FROM 'confirmed'
    OR (sale.order_status = 'refunded') IS DISTINCT FROM (sale.status = 'refunded')
    OR quote->'taxIncluded' IS DISTINCT FROM 'true'::jsonb
    OR (quote->'context' ? 'purchaseSelection' AND quote#>'{context,purchaseSelection,schemaVersion}' IS DISTINCT FROM '2'::jsonb)
    OR quote->'context' ? 'taxPostingSnapshot'
    OR (quote->'context' ?| ARRAY['bundleSelection','bundleAllocations'] AND NOT quote->'context' ? 'paymentScope')
  THEN RETURN false; END IF;

  -- A settled request uniquely owns its refund evidence, which in turn
  -- uniquely owns the signed event. Require the exact attempt and account.
  FOR part IN
    SELECT r.*, e.id AS event_id, e.provider_event_id, e.source_evidence->>'observedAt' AS observed_at,
      f.created_at AS evidence_at, f.observation_kind AS kind
    FROM public.payment_order_refund_requests r
    JOIN public.payment_refund_evidence f ON f.id = r.evidence_id AND f.status = 'accepted'
      AND f.event_id = sale.truth_id AND f.payment_intent_id = sale.intent AND f.payment_attempt_id = sale.attempt
      AND f.provider_reference = sale.remote AND f.currency = sale.currency
      AND f.amount_minor = CASE f.observation_kind WHEN 'event-delta' THEN r.amount_minor ELSE r.from_minor + r.amount_minor END
    JOIN public.payment_provider_attempt_evidence e ON e.id = f.source_evidence_id
      AND e.settlement_intent_id = sale.intent AND e.payment_attempt_id = sale.attempt
      AND e.provider = sale.provider AND e.provider_payment_id = sale.remote
      AND (f.observation_kind = 'cumulative-snapshot' OR e.provider_event_id = f.operation_id)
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
      AND CASE f.observation_kind WHEN 'cumulative-snapshot' THEN
        e.payload#>'{openlupEvidence,refund}' = jsonb_build_object('kind','cumulative-snapshot','operationId',f.operation_id,
          'originalPaymentMoney',jsonb_build_object('amountMinor',sale.total,'currency',sale.currency),
          'refundedMoney',jsonb_build_object('amountMinor',f.amount_minor,'currency',sale.currency))
      ELSE (
        e.payload#>'{openlupEvidence,refund}' = jsonb_build_object('kind','event-delta','operationId',r.provider_ref,
          'originalPaymentMoney',jsonb_build_object('amountMinor',sale.total,'currency',sale.currency),
          'refundedMoney',jsonb_build_object('amountMinor',r.amount_minor,'currency',sale.currency))
        OR (r.from_minor = 0 AND r.amount_minor = sale.total
          AND e.payload#>'{openlupEvidence,refund}' = jsonb_build_object('kind','full-reversal','reason','refund',
            'operationId',r.provider_ref,'originalPaymentMoney',jsonb_build_object('amountMinor',sale.total,'currency',sale.currency)))
      ) END
    WHERE r.intent_id = sale.intent AND r.status = 'settled' AND nullif(btrim(r.provider_ref),'') IS NOT NULL
    ORDER BY r.from_minor
  LOOP
    IF part.from_minor <> returned THEN RETURN false; END IF;
    returned := returned + part.amount_minor;
    -- Ingress classifies each delta on its own. If several deltas exhaust the
    -- charge, reconciliation closes the order with the same event a second time.
    closes := returned = sale.total AND part.from_minor > 0 AND part.kind = 'event-delta';
    IF (SELECT count(*) FROM (VALUES
          ('provider-webhook:' || sale.provider || ':' || part.provider_event_id || ':apply',
            CASE WHEN part.from_minor = 0 THEN 'succeeded' ELSE 'partially_refunded' END,
            CASE WHEN part.amount_minor = sale.total OR (part.kind = 'cumulative-snapshot' AND returned = sale.total)
              THEN 'refunded' ELSE 'partially_refunded' END,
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

    -- Replay each interval through the ledger's own allocation, starting from
    -- the positions of the intervals before it.
    IF part.target->>'kind' NOT IN ('remaining','lines') THEN RETURN false; END IF;
    BEGIN
      expected := public.payment_order_refund_positions_after(p_order,part.target,verified);
    EXCEPTION WHEN SQLSTATE '22023' THEN RETURN false;
    END;
    IF part.positions IS DISTINCT FROM expected OR part.amount_minor IS DISTINCT FROM
      (SELECT sum((p->>'amountMinor')::bigint) FROM jsonb_array_elements(expected) p)
    THEN RETURN false; END IF;
    verified := verified || expected;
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
        INTO review FROM jsonb_each(context) WHERE key IN ('purchaseSelection','bundleSelection','bundleAllocations')
          OR (context ? 'paymentScope' AND key IN ('paymentChannel','paymentScope'));
        canonical_review := public.catalog_publication_canonical(review,0);
        IF canonical_review::jsonb IS DISTINCT FROM review
          OR context->'selectionAcceptanceDigest' IS DISTINCT FROM
            to_jsonb(encode(sha256(convert_to(canonical_review,'UTF8')), 'hex'))
        THEN RETURN false; END IF;
        IF public.commerce_checkout_purchase_selection_v2(snapshot,draft) IS NULL THEN RETURN false; END IF;
      EXCEPTION WHEN data_exception OR check_violation THEN RETURN false;
      END;
    ELSIF context ? 'promotionAcceptanceDigest' THEN
      IF context#>>'{pricingPolicy,promotionEngineVersion}' IS DISTINCT FROM 'promotion-engine.v2'
        OR draft->'taxIncluded' IS DISTINCT FROM 'true'::jsonb
        OR NOT COALESCE(submit->>'acceptanceTokenDigest' ~ '^[0-9a-f]{64}$', false)
        OR NOT COALESCE(submit->>'submitDigest' ~ '^[0-9a-f]{64}$', false)
        OR NOT COALESCE(context->>'promotionDigest' ~ '^[0-9a-f]{64}$', false)
        OR NULLIF(draft#>>'{discounts,0,code}', '') IS NULL
        OR jsonb_array_length(draft->'discounts') <> 1
        OR context->'promoCodes' IS DISTINCT FROM jsonb_build_array(draft#>'{discounts,0,code}')
        OR draft#>>'{discounts,0,appliesTo}' IS DISTINCT FROM 'order_total'
      THEN RETURN false; END IF;
      BEGIN
        review := jsonb_build_array('promotion-acceptance.v1', submit - 'legacyReviewEvidence',
          context - 'promotionAcceptanceDigest');
        canonical_review := public.catalog_publication_canonical(review,0);
        IF canonical_review::jsonb IS DISTINCT FROM review
          OR context->'promotionAcceptanceDigest' IS DISTINCT FROM
            to_jsonb(encode(sha256(convert_to(canonical_review,'UTF8')), 'hex'))
        THEN RETURN false; END IF;
      EXCEPTION WHEN data_exception OR check_violation THEN RETURN false;
      END;
    ELSIF submit->'acceptanceTokenDigest' IS DISTINCT FROM 'null'::jsonb THEN RETURN false;
    END IF;
  END IF;

  IF NOT (SELECT count(*) = 1 AND bool_and(e.idempotency_key IS NOT DISTINCT FROM receipt.idempotency_key
    AND e.created_at = o.created_at
    AND (e.metadata->>'boundary') IS NOT DISTINCT FROM 'commerce_create_order_draft_with_outbox'
    AND ((NOT direct_subscription AND (mode <> 'one_time'
        OR NOT context ?| ARRAY['purchaseSelection','promotionAcceptanceDigest']))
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
      AND (NOT context ? 'paymentScope' OR public.commerce_checkout_gross_box_v1(context,o.currency_code))
      AND public.catalog_price_setup_provider_capture_verified(o.id), false);
  END IF;
  IF context ? 'paymentScope' OR NOT public.catalog_price_setup_simulator_refund_verified(o.id) THEN RETURN false; END IF;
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
