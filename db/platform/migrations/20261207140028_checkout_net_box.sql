-- Revalidate allocated net amounts, keep discounts on the extra and retain the box across edits.
CREATE OR REPLACE FUNCTION public.commerce_validate_bundle_allocations(p_draft jsonb)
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
  net boolean:=coalesce(p_draft->'taxIncluded'='false'::jsonb,false);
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

CREATE OR REPLACE FUNCTION public.commerce_checkout_us_mixed_v1(p_draft jsonb,p_client uuid)
RETURNS void LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  ctx jsonb:=p_draft->'context';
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
    OR ctx ? 'renewalGroups'
    OR (ctx ? 'bundleAllocations' AND EXISTS (
      SELECT FROM jsonb_array_elements(ctx#>'{purchaseSelection,lines}') item
      WHERE (item->>'mode'='subscription') IS DISTINCT FROM EXISTS (
        SELECT FROM jsonb_array_elements(ctx->'bundleAllocations') part WHERE part->'lineKey'=item->'lineKey')))
    OR NOT coalesce(ctx#>'{purchaseSelection,lines}' @> '[{"mode":"one_time"},{"mode":"subscription"}]',false)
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
  -- The quote binds one price list and the ordered one-time entries. Lock before
  -- resolving the winning tier so a new entry cannot race the order insert.
  IF ctx ? 'bundleAllocations' OR discount IS NOT NULL OR pin#>'{composition,planInput,selected}' IS NOT NULL THEN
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
    OR (p_draft->'taxIncluded' IS DISTINCT FROM 'true'::jsonb AND NOT coalesce(
      p_draft->'taxIncluded'='false'::jsonb AND (context->>'paymentChannel'='offline_card' OR context ? 'paymentScope')
        AND context->>'pricingMode'='net_fixed' AND p_draft->>'currency'='USD',false))
    OR (p_draft->'taxIncluded'='true'::jsonb AND (context->>'paymentChannel'='offline_card' OR context ? 'paymentScope'))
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

CREATE OR REPLACE FUNCTION public.commerce_create_promoted_order_draft_with_outbox(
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
  v_response jsonb;
  v_order_id uuid;
  v_discount jsonb;
  v_definition public.commerce_promotion_definitions%ROWTYPE;
  v_adjustment public.commerce_order_adjustments%ROWTYPE;
  v_claim public.commerce_promotion_claims%ROWTYPE;
  v_global bigint;
  v_customer bigint;
  v_global_limit integer;
  v_customer_limit integer;
  v_lines bigint;
  v_order_discount bigint;
  v_shipping bigint;
  v_shipping_discount bigint;
  v_tax_included boolean := true;
  v_tax_minor bigint := 0;
  v_tax_text text;
  v_total bigint;
  v_shipping_terms jsonb;
  v_allocation_fingerprint text;
  v_extra integer;
BEGIN
  v_response := public.catalog_admission_replay_order_draft(p_idempotency_key, p_client_id, 'native-draft',
    md5(p_quote_snapshot::text || '|' || p_order_draft_snapshot::text || '|' || coalesce(p_client_id::text, '')));
  IF v_response IS NOT NULL THEN RETURN v_response; END IF;
  PERFORM public.catalog_admission_check_legacy_draft(p_idempotency_key,p_order_draft_snapshot,p_client_id,false);

  SELECT COALESCE(sum((line.value#>>'{lineSubtotalGross,amountMinor}')::bigint), 0)
    INTO v_lines
    FROM jsonb_array_elements(p_order_draft_snapshot->'lines') AS line(value);
  SELECT
    COALESCE(sum((discount.value->>'amountOffMinor')::bigint)
      FILTER (WHERE discount.value->>'appliesTo' <> 'shipping'), 0),
    COALESCE(sum((discount.value->>'amountOffMinor')::bigint)
      FILTER (WHERE discount.value->>'appliesTo' = 'shipping'), 0)
    INTO v_order_discount, v_shipping_discount
    FROM jsonb_array_elements(COALESCE(p_order_draft_snapshot->'discounts', '[]'::jsonb))
      AS discount(value);
  v_shipping := COALESCE((p_order_draft_snapshot#>>'{totals,shippingGross,amountMinor}')::bigint, 0);
  IF v_shipping_discount IS DISTINCT FROM
      COALESCE((p_order_draft_snapshot#>>'{totals,shippingDiscountGross,amountMinor}')::bigint, 0)
    OR v_order_discount IS DISTINCT FROM
      (p_order_draft_snapshot#>>'{totals,discountTotalGross,amountMinor}')::bigint
    OR v_lines IS DISTINCT FROM
      (p_order_draft_snapshot#>>'{totals,subtotalGross,amountMinor}')::bigint THEN
    RAISE EXCEPTION 'commerce_order_draft_money_components_mismatch' USING ERRCODE = '22023';
  END IF;
  IF EXISTS (
    SELECT 1 FROM jsonb_array_elements(COALESCE(p_order_draft_snapshot->'discounts', '[]'::jsonb))
      AS discount(value)
    WHERE discount.value->>'appliesTo' = 'line'
  ) THEN
    RAISE EXCEPTION 'commerce_promotion_line_allocation_unsupported' USING ERRCODE = '22023';
  END IF;
  v_tax_included := CASE
    WHEN p_order_draft_snapshot->'taxIncluded' = 'false'::jsonb THEN false
    ELSE true
  END;
  IF NOT v_tax_included THEN
    v_tax_text := NULLIF(p_order_draft_snapshot#>>'{totals,taxTotal,amountMinor}', '');
    IF v_tax_text IS NOT NULL THEN
      IF NOT pg_catalog.pg_input_is_valid(v_tax_text, 'pg_catalog.int4') THEN
        RAISE EXCEPTION 'commerce_order_draft_money_components_mismatch' USING ERRCODE = '22023';
      END IF;
      v_tax_minor := v_tax_text::integer;
      IF v_tax_minor < 0 THEN
        RAISE EXCEPTION 'commerce_order_draft_money_components_mismatch' USING ERRCODE = '22023';
      END IF;
    END IF;
  END IF;
  v_shipping_terms := p_order_draft_snapshot#>'{context,shippingTerms}';
  IF v_shipping_terms IS NOT NULL THEN
    IF jsonb_typeof(v_shipping_terms) IS DISTINCT FROM 'object'
      OR v_shipping_terms - ARRAY['version','currency','flatMinor','freeThresholdMinor'] <> '{}'::jsonb
      OR v_shipping_terms->>'version' IS DISTINCT FROM 'shipping-threshold.v1'
      OR v_shipping_terms->>'currency' IS DISTINCT FROM p_order_draft_snapshot->>'currency'
      OR COALESCE(v_shipping_terms->>'flatMinor','') !~ '^[0-9]{1,10}$'
      OR COALESCE(v_shipping_terms->>'freeThresholdMinor','') !~ '^[0-9]{1,10}$' THEN
      RAISE EXCEPTION 'commerce_order_draft_money_components_mismatch' USING ERRCODE = '22023';
    END IF;
    IF (v_shipping_terms->>'flatMinor')::bigint > 2147483647
      OR (v_shipping_terms->>'freeThresholdMinor')::bigint > 2147483647
      OR v_shipping IS DISTINCT FROM (CASE
        WHEN v_lines - v_order_discount >= (v_shipping_terms->>'freeThresholdMinor')::bigint THEN 0
        ELSE (v_shipping_terms->>'flatMinor')::bigint END) THEN
      RAISE EXCEPTION 'commerce_order_draft_money_components_mismatch' USING ERRCODE = '22023';
    END IF;
  END IF;
  v_total := v_lines + v_shipping - v_order_discount - v_shipping_discount + v_tax_minor;
  IF v_total IS DISTINCT FROM
      (p_order_draft_snapshot#>>'{totals,totalGross,amountMinor}')::bigint THEN
    RAISE EXCEPTION 'commerce_order_draft_money_equation_mismatch' USING ERRCODE = '22023';
  END IF;
  IF v_total <= 0 THEN
    RAISE EXCEPTION 'commerce_zero_payable_order_unsupported' USING ERRCODE = '22023';
  END IF;

  v_response := public.commerce_create_order_draft_with_outbox(
    p_idempotency_key, p_quote_snapshot, p_order_draft_snapshot, p_client_id
  );
  IF (v_response#>>'{orderDraft,replayed}')::boolean THEN RETURN v_response; END IF;
  v_order_id := replace(v_response#>>'{orderDraft,orderId}', 'order_', '')::uuid;
  v_allocation_fingerprint := encode(sha256(convert_to(
    p_order_draft_snapshot::text || '|effective-line-allocation.v1', 'UTF8'
  )), 'hex');

  IF v_order_discount > 0 THEN
    -- The mixed tax quote has already verified one discounted loose position.
    IF NOT v_tax_included AND p_order_draft_snapshot#>'{context,purchaseSelection}' IS NOT NULL THEN
      SELECT n INTO STRICT v_extra FROM jsonb_array_elements(p_order_draft_snapshot#>'{context,purchaseSelection,lines}')
        WITH ORDINALITY AS item(l,n) WHERE l->>'mode'='one_time';
    END IF;
    DELETE FROM public.commerce_order_items WHERE order_id = v_order_id;
    WITH source_lines AS (
      SELECT
        line.ordinality::integer AS source_ordinal,
        line.value->>'sku' AS sku,
        (line.value->>'quantity')::integer AS quantity,
        (line.value#>>'{unitPriceGross,amountMinor}')::bigint AS catalog_unit,
        (line.value#>>'{lineSubtotalGross,amountMinor}')::bigint AS catalog_line
      FROM jsonb_array_elements(p_order_draft_snapshot->'lines')
        WITH ORDINALITY AS line(value, ordinality)
    ), bases AS (
      SELECT source.*,
        CASE WHEN v_extra IS NULL THEN div(v_order_discount::numeric * source.catalog_line, v_lines)::bigint
          WHEN source.source_ordinal=v_extra THEN v_order_discount ELSE 0 END AS discount_base,
        CASE WHEN v_extra IS NULL THEN mod(v_order_discount::numeric * source.catalog_line, v_lines)
          ELSE 0 END AS discount_rem
      FROM source_lines AS source
    ), remainder AS (
      SELECT v_order_discount - sum(discount_base) AS cents FROM bases
    ), allocated_lines AS (
      SELECT base.*,
        base.catalog_line - (
          base.discount_base + CASE WHEN row_number() OVER (
            ORDER BY base.discount_rem DESC, base.source_ordinal
          ) <= remainder.cents THEN 1 ELSE 0 END
        ) AS effective_line
      FROM bases AS base CROSS JOIN remainder
    ), split_lines AS (
      SELECT allocated.*,
        allocated.quantity - (allocated.effective_line % allocated.quantity)::integer AS split_quantity,
        allocated.effective_line / allocated.quantity AS effective_unit
      FROM allocated_lines AS allocated
      UNION ALL
      SELECT allocated.*,
        (allocated.effective_line % allocated.quantity)::integer,
        allocated.effective_line / allocated.quantity + 1
      FROM allocated_lines AS allocated
      WHERE allocated.effective_line % allocated.quantity > 0
    ), prepared AS (
      SELECT split.*, sku_row.id AS sku_id,
        row_number() OVER (
          ORDER BY split.source_ordinal, split.effective_unit, split.split_quantity
        )::integer AS final_ordinal
      FROM split_lines AS split
      JOIN public.catalog_skus AS sku_row ON sku_row.sku = split.sku
      WHERE split.split_quantity > 0
    )
    INSERT INTO public.commerce_order_items (
      order_id, sku_id, line_ordinal, quantity, unit_amount_minor, line_amount_minor,
      source_line_ordinal, catalog_unit_amount_minor, catalog_line_amount_minor,
      promotion_discount_allocated_minor, promotion_allocation_fingerprint
    )
    SELECT
      v_order_id, prepared.sku_id, prepared.final_ordinal,
      prepared.split_quantity, prepared.effective_unit,
      prepared.effective_unit * prepared.split_quantity,
      prepared.source_ordinal, prepared.catalog_unit,
      prepared.catalog_unit * prepared.split_quantity,
      (prepared.catalog_unit - prepared.effective_unit) * prepared.split_quantity,
      v_allocation_fingerprint
    FROM prepared ORDER BY prepared.final_ordinal;
  END IF;

  IF v_shipping > 0 THEN
    INSERT INTO public.commerce_order_adjustments (
      order_id, kind, scope, amount_minor
    ) VALUES (v_order_id, 'shipping_charge', 'shipping', v_shipping);
  END IF;

  FOR v_discount IN
    SELECT value FROM jsonb_array_elements(COALESCE(p_order_draft_snapshot->'discounts', '[]'::jsonb))
    WHERE value ? 'promotionId' AND COALESCE((value->>'amountOffMinor')::bigint, 0) > 0
    ORDER BY value->>'promotionId'
  LOOP
    SELECT * INTO v_definition
    FROM public.commerce_promotion_lock_definition(v_discount->>'promotionId');
    IF v_definition.promotion_id IS NULL OR NOT v_definition.active OR v_definition.definition->>'status' <> 'active' THEN
      RAISE EXCEPTION 'commerce_promotion_definition_not_active' USING ERRCODE = '40001';
    END IF;
    v_global_limit := NULLIF(v_definition.definition->>'redemption_limit_global', '')::integer;
    v_customer_limit := NULLIF(v_definition.definition->>'redemption_limit_per_customer', '')::integer;
    SELECT count(*) FILTER (WHERE status IN ('reserved', 'redeemed')),
      count(*) FILTER (WHERE status IN ('reserved', 'redeemed') AND client_id = p_client_id)
    INTO v_global, v_customer FROM public.commerce_promotion_claims
    WHERE promotion_id = v_definition.promotion_id;
    IF v_global_limit IS NOT NULL AND v_global >= v_global_limit THEN
      RAISE EXCEPTION 'commerce_promotion_global_limit_reached' USING ERRCODE = '40001';
    END IF;
    IF v_customer_limit IS NOT NULL AND p_client_id IS NULL THEN
      RAISE EXCEPTION 'commerce_promotion_client_required' USING ERRCODE = '22023';
    END IF;
    IF v_customer_limit IS NOT NULL AND v_customer >= v_customer_limit THEN
      RAISE EXCEPTION 'commerce_promotion_customer_limit_reached' USING ERRCODE = '40001';
    END IF;
    INSERT INTO public.commerce_order_adjustments (
      order_id, kind, scope, amount_minor, promotion_id, definition_fingerprint
    ) VALUES (
      v_order_id, 'promotion_discount', v_discount->>'appliesTo',
      (v_discount->>'amountOffMinor')::bigint,
      v_definition.promotion_id, v_definition.definition_fingerprint
    ) RETURNING * INTO v_adjustment;
    INSERT INTO public.commerce_promotion_claims (
      promotion_id, definition_fingerprint, adjustment_id,
      order_id, client_id, amount_off_minor, expires_at
    ) VALUES (
      v_definition.promotion_id, v_definition.definition_fingerprint, v_adjustment.id,
      v_order_id, p_client_id, v_adjustment.amount_minor,
      now() + make_interval(hours => public.promotion_claim_hold_hours_read())
    ) RETURNING * INTO v_claim;
    INSERT INTO public.commerce_promotion_claim_events (claim_id, event_key, transition)
    VALUES (v_claim.id, 'reserved:' || v_order_id::text, 'reserved');
  END LOOP;
  RETURN v_response;
END;
$$;

CREATE OR REPLACE FUNCTION public.subscription_edit_bundle_template(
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
  net_fixed boolean;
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
  -- Substitution changes the future physical units, never the agreed net price
  -- or the tax basis. The next cycle obtains its own destination tax.
  net_fixed:=coalesce(public.subscription_renewal_purchase_terms(s.id)#>>'{renewalTerms,pricingMode}'='net_fixed',false);
  IF (p_draft->'taxIncluded'='false'::jsonb) IS DISTINCT FROM net_fixed THEN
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
  -- Keep the catalogue locks. Only a new order needs a final tax calculation.
  PERFORM public.catalog_admission_check_legacy_draft(event_key,p_draft,p_client_id,false);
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
  IF proposed IS NULL OR (net_fixed AND
    (SELECT sum((l->>'quantity')::bigint*(l->>'unitAmountMinor')::bigint) FROM jsonb_array_elements(proposed->'lines') l)
      IS DISTINCT FROM
    (SELECT sum((l->>'quantity')::bigint*(l->>'unitAmountMinor')::bigint) FROM jsonb_array_elements(t.bundle_template->'lines') l)
  ) OR NOT EXISTS(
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

-- The invoker cannot read terminal tax rows. Return only the totals and
-- cutoff of a verified final quote for this occurrence and physical basket.
CREATE FUNCTION public.subscription_renewal_box_tax_v1(p_client_id uuid, p_price_ref text, p_snapshot jsonb)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  pricing jsonb:=p_snapshot->'pricingSnapshot';
  calculation uuid:=(p_snapshot->>'taxCalculationId')::uuid;
  sealed jsonb;
  proof jsonb;
  delivery jsonb;
  posted_lines jsonb;
BEGIN
  SELECT public.tax_calculation_terminal_v1(t)#>'{outcome,quote}' INTO sealed
    FROM public.tax_calculations t
    JOIN public.clients c ON c.id=(t.identity->>'clientId')::uuid
    JOIN public.clients buyer ON buyer.id=p_client_id
    WHERE t.calculation_id=calculation AND t.state='terminal'
      AND (c.id=buyer.id OR (buyer.principal_id IS NULL AND c.acquisition_source='guest-quote'))
      AND t.pin#>>'{composition,planInput,price,priceEvidenceRef}'=p_price_ref;
  IF sealed IS NULL THEN RETURN NULL; END IF;
  -- The posting reader also verifies the adapter money and privacy state.
  proof:=public.tax_calculation_read_posting_v1(calculation,sealed->>'quoteDigest');
  delivery:=sealed#>'{deliveryBuckets,0}';
  IF proof IS NULL OR NOT sealed @> '{"status":"final","amountBasis":"exclusive","mode":"subscription","feeTotal":0}'
    OR sealed#>>'{price,priceEvidenceRef}' IS DISTINCT FROM p_price_ref
    OR sealed->'currency' IS DISTINCT FROM pricing->'currency'
    OR sealed#>'{cadence,days}' IS DISTINCT FROM p_snapshot#>'{templateSnapshot,cadenceDays}'
    OR jsonb_array_length(sealed->'deliveryBuckets') IS DISTINCT FROM 1
    OR delivery->>'kind' IS DISTINCT FROM 'shipping'
    OR jsonb_array_length(delivery->'parts') IS DISTINCT FROM 1
    OR delivery#>'{parts,0,netMinor}' IS DISTINCT FROM pricing->'shippingAmountMinor'
    OR jsonb_array_length(sealed->'lines') IS DISTINCT FROM jsonb_array_length(p_snapshot->'lines')
    OR EXISTS (
      SELECT FROM jsonb_array_elements(sealed->'lines') WITH ORDINALITY AS priced(l,n)
      JOIN jsonb_array_elements(p_snapshot->'lines') WITH ORDINALITY AS current_lines(q,n) USING(n)
      WHERE (l->'sourceOrdinal',l->'sku',l->'quantity',l->'unitBasisMinor',l->>'mode',l->'netMinor')
        IS DISTINCT FROM (q->'lineOrdinal',q->'sku',q->'quantity',q->'unitAmountMinor','subscription',
          to_jsonb((q->>'quantity')::bigint*(q->>'unitAmountMinor')::bigint))
    )
    OR pricing->'taxCalculationRef' IS DISTINCT FROM proof->'calculationRef'
    OR pricing->'taxEvidenceDigest' IS DISTINCT FROM proof->'evidenceDigest'
    OR (pricing->>'taxCalculationExpiresAt')::timestamptz IS DISTINCT FROM (proof->>'expiresAt')::timestamptz
  THEN RETURN NULL; END IF;
  SELECT jsonb_agg(jsonb_build_object('lineKey',l->'lineKey','taxClass',l->'taxClassKey',
    'netMinor',l->'netMinor','taxMinor',l->'taxMinor','originalPositionRef',coalesce(ref->'providerLineRef',l->'lineKey'))
    ORDER BY n) INTO posted_lines
    FROM jsonb_array_elements(sealed->'lines') WITH ORDINALITY AS priced(l,n)
    LEFT JOIN jsonb_array_elements(proof->'providerLines') ref ON ref->'lineKey'=l->'lineKey';
  IF pricing->'taxPostingSnapshot' IS DISTINCT FROM (proof-'providerLines') || jsonb_build_object(
      'currency',sealed->'currency','payableMinor',sealed->'payableMinor','lines',posted_lines,'shipping',jsonb_build_object(
        'taxClass',delivery->'taxClassKey','originalPositionRef','shipping:'||(proof->>'calculationRef'),
        'netMinor',delivery#>'{parts,0,netMinor}','taxMinor',delivery#>'{parts,0,taxMinor}'))
  THEN RETURN NULL; END IF;
  RETURN jsonb_build_object('netTotal',sealed->'netTotal','taxTotal',sealed->'taxTotal',
    'payableMinor',sealed->'payableMinor','expiresAt',sealed#>'{taxEvidence,expiresAt}');
END;
$$;

REVOKE ALL ON FUNCTION public.subscription_renewal_box_tax_v1(uuid, text, jsonb) FROM PUBLIC;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
  EXECUTE 'REVOKE ALL ON FUNCTION public.subscription_renewal_box_tax_v1(uuid, text, jsonb) FROM anon';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
  EXECUTE 'REVOKE ALL ON FUNCTION public.subscription_renewal_box_tax_v1(uuid, text, jsonb) FROM authenticated';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
  EXECUTE 'REVOKE ALL ON FUNCTION public.subscription_renewal_box_tax_v1(uuid, text, jsonb) FROM service_role';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
  EXECUTE 'GRANT EXECUTE ON FUNCTION public.subscription_renewal_box_tax_v1(uuid, text, jsonb) TO service_role';
END IF; END; $$;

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
  IF v_template IS NOT NULL THEN
    v_purchase:=public.subscription_renewal_purchase_terms(v_subscription_id);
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
