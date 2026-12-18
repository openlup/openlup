-- The terminal quote owns the payment tuple. Legacy selection receipts remain
-- on their original channel. Renewal attempts inherit the first purchase.
CREATE FUNCTION public.commerce_checkout_payment_scope_v1(p_intent uuid)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT o.metadata#>'{quoteSnapshot,quote,context,paymentScope}'
    FROM public.commerce_settlement_intents i LEFT JOIN public.payment_provider_states ps ON ps.id=i.id
    JOIN public.commerce_orders o ON o.id=CASE WHEN ps.target_kind='subscription_cycle' THEN
      (SELECT a.order_id FROM public.subscription_activations a WHERE a.subscription_id=ps.subscription_id)
      ELSE i.order_id END
    WHERE i.id=p_intent AND o.metadata#>>'{quoteSnapshot,quote,context,paymentChannel}'=o.metadata#>>'{quoteSnapshot,quote,context,paymentScope,channelKey}'
      AND o.metadata#>'{quoteSnapshot,quote,context,purchaseSelection}' IS NOT NULL
$$;
REVOKE ALL ON FUNCTION public.commerce_checkout_payment_scope_v1(uuid) FROM PUBLIC;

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
  disclosure jsonb:=ctx->'termsDisclosure';
BEGIN
  IF calculation IS NULL OR p_client IS NULL OR (ctx->>'paymentChannel' IS DISTINCT FROM 'offline_card'
    AND NOT EXISTS (SELECT FROM public.payment_provider_profile(ctx->>'paymentChannel') profile
      WHERE profile.provider=ctx->>'paymentChannel' AND profile.refund_kind='cumulative-snapshot'
        AND profile.refund_event_money_original AND profile.requires_attempt_truth))
    OR ctx->>'pricingMode' IS DISTINCT FROM 'net_fixed' OR ctx->>'amountBasis' IS DISTINCT FROM 'exclusive'
    OR ctx ?| ARRAY['bundleAllocations','renewalGroups','allocations']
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
    OR pin#>'{composition,planInput,selected}' IS NOT NULL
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
           (l->'unitBasisMinor',l->'netMinor',l->'taxMinor',l->'lineTotalMinor')
        OR q#>'{tax,netAmount}' IS DISTINCT FROM q->'lineSubtotalGross'
        OR NOT coalesce(q->'tax' @> '{"country":"US","included":false}',false)
    ) THEN
    RAISE EXCEPTION 'commerce_order_draft_tax_quote_mismatch' USING ERRCODE='22023';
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
    OR p_draft->'discounts' IS DISTINCT FROM '[]'::jsonb
    OR p_draft#>'{totals,discountTotalGross,amountMinor}' IS DISTINCT FROM '0'::jsonb
    OR coalesce(p_draft#>'{totals,shippingDiscountGross,amountMinor}','0'::jsonb)<>'0'::jsonb) THEN
    RAISE EXCEPTION 'commerce_order_draft_mixed_promotion_unsupported' USING ERRCODE='22023';
  END IF;
  RETURN selection;
END;
$$;
CREATE OR REPLACE FUNCTION public.subscription_renewal_registration__purchase_selection(p_order public.commerce_orders,p_facts jsonb)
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
    -- Only legacy inclusive purchases may omit the pricing mode.
    OR (CASE WHEN draft->'taxIncluded'='false'::jsonb THEN
         p_facts#>>'{renewalTerms,pricingMode}' IS DISTINCT FROM 'net_fixed'
         OR p_facts->>'settlementChannelKey' IS DISTINCT FROM
           coalesce(draft#>>'{context,paymentScope,channelKey}','card_gateway')
       ELSE coalesce(p_facts#>'{renewalTerms,pricingMode}','"gross_fixed"'::jsonb) <> '"gross_fixed"'::jsonb END)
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
CREATE OR REPLACE FUNCTION public.commerce_checkout_offline_card_method(p_intent uuid)
RETURNS text LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT min(m.provider_method_ref)
  FROM public.commerce_settlement_intents i
  JOIN public.commerce_orders o ON o.id=i.order_id
  JOIN public.payment_truth_events t ON t.settlement_intent_id=i.id
    AND t.state='settled' AND t.outcome='captured' AND t.source_evidence->>'sourceKind'='accepted_event'
  JOIN public.payment_provider_attempt_evidence e ON e.settlement_intent_id=i.id
    AND e.payment_attempt_id::text=t.source_evidence->>'attemptRef' AND e.provider=i.channel_key
    AND e.signature_verified AND e.event_type='payment.succeeded'
  JOIN public.payment_provider_attempts a ON a.id=e.payment_attempt_id AND a.settlement_intent_id=i.id
    AND a.provider=e.provider AND a.provider_attempt_id=e.provider_payment_id
    AND a.request_payload->>'mode'='test' AND a.request_payload->>'purpose'='initial'
  JOIN public.payment_method_ref_receipts r ON r.scope='commerce.payment_method_ref.upsert'
    AND r.idempotency_key='provider-webhook:'||e.provider||':'||e.provider_event_id||':method-ref'
    AND r.response_payload#>>'{paymentMethodRef,clientId}'=o.client_id::text
  JOIN public.payment_method_refs m ON m.id::text=r.response_payload#>>'{paymentMethodRef,id}'
    AND m.provider_kind=i.channel_key AND m.client_id=o.client_id AND m.method_kind='card'
    AND m.status='active' AND m.active AND (m.expires_at IS NULL OR m.expires_at>now())
  WHERE i.id=p_intent AND i.status='settled' AND ((i.channel_key='card_gateway' AND o.metadata#>>'{quoteSnapshot,quote,context,paymentChannel}'='offline_card')
      OR (i.channel_key=o.metadata#>>'{quoteSnapshot,quote,context,paymentScope,channelKey}'
        AND i.channel_key=o.metadata#>>'{quoteSnapshot,quote,context,paymentChannel}'
        AND a.request_payload->'paymentScope'=o.metadata#>'{quoteSnapshot,quote,context,paymentScope}'
        AND e.payload->>'providerAccountRef'=a.request_payload#>>'{paymentScope,accountRef}'
        AND e.payload->'livemode'='false'::jsonb))
    AND o.metadata#>'{quoteSnapshot,quote,context,purchaseSelection}' IS NOT NULL
  HAVING count(DISTINCT m.id)=1
$$;
CREATE OR REPLACE FUNCTION public.payment_order_refund_positions(p_order_id uuid, p_target jsonb)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  quote jsonb;
  requested jsonb;
  remaining boolean;
  positions jsonb;
  shipping bigint;
  prior_delivery bigint;
  charge bigint;
  posting jsonb;
  delivery jsonb;
BEGIN
  SELECT metadata#>'{quoteSnapshot,quote}',total_amount_minor INTO quote,charge
    FROM public.commerce_orders WHERE id=p_order_id;
  IF quote->'taxIncluded'='false'::jsonb AND (quote#>>'{context,paymentChannel}'='offline_card' OR quote#>'{context,paymentScope}' IS NOT NULL) THEN
    posting := quote#>'{context,taxPostingSnapshot}';
    IF jsonb_typeof(posting->'lines') IS DISTINCT FROM 'array'
      OR (posting->>'payableMinor')::bigint IS DISTINCT FROM charge THEN
      RAISE EXCEPTION 'payment_refund_unsupported_order' USING ERRCODE='22023';
    END IF;
  END IF;
  IF (posting IS NULL AND quote->'taxIncluded' IS DISTINCT FROM 'true'::jsonb)
    OR quote#>'{context,purchaseSelection,schemaVersion}' IS DISTINCT FROM '2'::jsonb
    OR p_target IS NULL OR jsonb_typeof(p_target) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'payment_refund_unsupported_order' USING ERRCODE='22023';
  END IF;
  remaining := p_target='{"kind":"remaining"}'::jsonb;
  requested := CASE WHEN remaining THEN '[]'::jsonb ELSE p_target->'lines' END;
  IF NOT remaining AND (p_target->>'kind' IS DISTINCT FROM 'lines' OR p_target-ARRAY['kind','lines'] <> '{}'
    OR jsonb_typeof(requested) IS DISTINCT FROM 'array' OR jsonb_array_length(requested) NOT BETWEEN 1 AND 50
    OR EXISTS (SELECT 1 FROM jsonb_array_elements(requested) t
      WHERE t-ARRAY['sourceOrdinal','quantity'] <> '{}' OR jsonb_typeof(t->'sourceOrdinal') IS DISTINCT FROM 'number'
        OR jsonb_typeof(t->'quantity') IS DISTINCT FROM 'number' OR t->>'sourceOrdinal' !~ '^[1-9][0-9]{0,8}$'
        OR t->>'quantity' !~ '^[1-9][0-9]{0,8}$')
    OR (SELECT count(DISTINCT t->>'sourceOrdinal') FROM jsonb_array_elements(requested) t) <> jsonb_array_length(requested)) THEN
    RAISE EXCEPTION 'payment_refund_invalid_target' USING ERRCODE='22023';
  END IF;
  shipping := coalesce((quote#>>'{shippingGross,amountMinor}')::bigint,0)
    - coalesce((quote#>>'{shippingDiscountGross,amountMinor}')::bigint,0);
  -- Exclusive orders retain net item amounts. Allocate the posted tax by cumulative
  -- quantity so separate unit refunds exhaust the original penny exactly.
  IF posting IS NOT NULL THEN
    delivery := posting->'shipping';
    IF (SELECT sum((l->>'netMinor')::bigint+(l->>'taxMinor')::bigint)
        FROM jsonb_array_elements(posting->'lines') l)
        +coalesce((delivery->>'netMinor')::bigint,0)+coalesce((delivery->>'taxMinor')::bigint,0)
        IS DISTINCT FROM charge THEN
      RAISE EXCEPTION 'payment_refund_amount_mismatch' USING ERRCODE='22023';
    END IF;
    WITH previous AS (
      SELECT (p->>'sourceOrdinal')::int AS ordinal,sum((p->>'quantity')::int) AS used
      FROM public.commerce_settlement_intents i JOIN public.payment_order_refund_requests r ON r.intent_id=i.id
      CROSS JOIN LATERAL jsonb_array_elements(r.positions) p
      WHERE i.order_id=p_order_id AND r.status='settled' GROUP BY 1
    ), paid AS (
      SELECT k AS ordinal,l AS position,o.quantity AS qty,coalesce(h.used,0) AS used,
        CASE WHEN remaining THEN o.quantity-coalesce(h.used,0) ELSE (t->>'quantity')::int END AS units,
        (l->>'netMinor')::numeric AS net,(l->>'taxMinor')::numeric AS tax
      FROM jsonb_array_elements(posting->'lines') WITH ORDINALITY AS lines(l,k)
      JOIN public.commerce_order_items o ON o.order_id=p_order_id AND o.line_ordinal=k
      LEFT JOIN previous h ON h.ordinal=k
      LEFT JOIN jsonb_array_elements(requested) t ON (t->>'sourceOrdinal')::int=k
    ), deltas AS (
      SELECT *,round(net*(used+units)/qty)-round(net*used/qty) AS n,
        round(tax*(used+units)/qty)-round(tax*used/qty) AS v
      FROM paid WHERE units>0 AND used+units<=qty
    )
    SELECT coalesce(jsonb_agg(jsonb_build_object('sourceOrdinal',ordinal,'lineKey',position->>'lineKey',
      'originalPositionRef',position->>'originalPositionRef','quantity',units,'amountMinor',n+v,
      'vatRateBps',quote->'lines'->(ordinal::int-1)#>'{tax,vatRateBps}','netDeltaMinor',-n,
      'taxDeltaMinor',-v) ORDER BY ordinal),'[]'::jsonb) INTO positions FROM deltas;
    IF NOT remaining AND jsonb_array_length(positions)<>jsonb_array_length(requested) THEN
      RAISE EXCEPTION 'payment_refund_quantity_exceeded' USING ERRCODE='22023';
    END IF;
    IF remaining AND shipping>0 THEN
      positions := positions || jsonb_build_array(jsonb_build_object('sourceOrdinal',0,'lineKey','delivery',
        'originalPositionRef',delivery->>'originalPositionRef','quantity',1,
        'amountMinor',shipping+(delivery->>'taxMinor')::bigint,
        'vatRateBps',least(10000,round((delivery->>'taxMinor')::numeric*10000/shipping)),
        'netDeltaMinor',-shipping,'taxDeltaMinor',-(delivery->>'taxMinor')::bigint));
    END IF;
    RETURN positions;
  END IF;
  IF shipping<0 OR charge IS DISTINCT FROM
    (SELECT sum(line_amount_minor)+shipping FROM public.commerce_order_items WHERE order_id=p_order_id) THEN
    RAISE EXCEPTION 'payment_refund_amount_mismatch' USING ERRCODE='22023';
  END IF;
  WITH previous AS (
    SELECT (p->>'sourceOrdinal')::int AS ordinal,sum((p->>'quantity')::int) AS used,
      sum((p->>'amountMinor')::bigint) AS gross
    FROM public.commerce_settlement_intents i
    JOIN public.payment_order_refund_requests r ON r.intent_id=i.id
    CROSS JOIN LATERAL jsonb_array_elements(r.positions) p
    WHERE i.order_id=p_order_id AND r.status='settled' GROUP BY 1
  ), physical AS (
    SELECT coalesce(source_line_ordinal,line_ordinal) AS ordinal,quantity,unit_amount_minor,
      sum(quantity) OVER (PARTITION BY coalesce(source_line_ordinal,line_ordinal) ORDER BY line_ordinal) AS last_unit
    FROM public.commerce_order_items WHERE order_id=p_order_id
  ), wanted AS (
    SELECT f.*,coalesce(h.used,0) AS used,coalesce(h.gross,0) AS gross,
      CASE WHEN remaining THEN max(last_unit) OVER (PARTITION BY f.ordinal)-coalesce(h.used,0)
        ELSE (t->>'quantity')::int END AS units
    FROM physical f LEFT JOIN previous h USING(ordinal)
    LEFT JOIN jsonb_array_elements(requested) t ON (t->>'sourceOrdinal')::int=f.ordinal
  ), shares AS (
    SELECT ordinal,units,gross,
      sum(unit_amount_minor*greatest(0,least(last_unit,used+units)-greatest(last_unit-quantity,used))) AS amount,
      (quote->'lines'->(ordinal-1)#>>'{tax,vatRateBps}')::int AS rate,
      quote#>'{context,purchaseSelection,lines}'->(ordinal-1)->>'lineKey' AS line_key
    FROM wanted WHERE units>0 GROUP BY ordinal,units,gross,used HAVING used+units<=max(last_unit)
  ), deltas AS (
    SELECT *,round(gross*10000/(10000+rate))-round((gross+amount)*10000/(10000+rate)) AS net_delta FROM shares
    WHERE rate BETWEEN 0 AND 10000 AND nullif(line_key,'') IS NOT NULL
  )
  SELECT coalesce(jsonb_agg(jsonb_build_object('sourceOrdinal',ordinal,'lineKey',line_key,
    'quantity',units,'amountMinor',amount,'vatRateBps',rate,'netDeltaMinor',net_delta,
    'taxDeltaMinor',-amount-net_delta) ORDER BY ordinal),'[]'::jsonb) INTO positions FROM deltas;
  IF NOT remaining AND jsonb_array_length(positions)<>jsonb_array_length(requested) THEN
    RAISE EXCEPTION 'payment_refund_quantity_exceeded' USING ERRCODE='22023';
  END IF;

  -- Delivery is refunded once, with the remaining balance. Follow invoice
  -- apportionment by VAT rate, including the all-merchandise-discounted and zero-minor cases.
  IF remaining AND shipping>0 THEN
    SELECT coalesce(sum((p->>'amountMinor')::bigint),0) INTO prior_delivery
      FROM public.commerce_settlement_intents i JOIN public.payment_order_refund_requests r ON r.intent_id=i.id
      CROSS JOIN LATERAL jsonb_array_elements(r.positions) p
      WHERE i.order_id=p_order_id AND r.status='settled' AND p->>'sourceOrdinal'='0';
    IF prior_delivery=0 THEN
      WITH raw_weights AS (
        SELECT (quote->'lines'->(coalesce(source_line_ordinal,line_ordinal)-1)#>>'{tax,vatRateBps}')::int AS rate,
          sum(CASE WHEN charge>shipping THEN line_amount_minor ELSE coalesce(catalog_line_amount_minor,line_amount_minor) END) AS money_weight,
          sum(quantity) AS qty_weight
        FROM public.commerce_order_items WHERE order_id=p_order_id GROUP BY 1
      ), weights AS (
        SELECT rate,
          CASE WHEN sum(money_weight) OVER ()>0 THEN money_weight
            WHEN sum(qty_weight) OVER ()>0 THEN qty_weight
            ELSE 1 END AS weight
        FROM raw_weights
      ), base AS (
        SELECT rate,div(shipping*weight,sum(weight) OVER ()) AS part,mod(shipping*weight,sum(weight) OVER ()) AS rem
        FROM weights WHERE weight>0
      ), amounts AS (
        SELECT rate,part+CASE WHEN row_number() OVER (ORDER BY rem DESC,rate)<=shipping-sum(part) OVER () THEN 1 ELSE 0 END AS amount FROM base
      )
      SELECT positions || coalesce(jsonb_agg(jsonb_build_object('sourceOrdinal',0,'lineKey','delivery:'||rate,
        'quantity',1,'amountMinor',amount,'vatRateBps',rate,'netDeltaMinor',-round(amount*10000/(10000+rate)),
        'taxDeltaMinor',round(amount*10000/(10000+rate))-amount) ORDER BY rate),'[]'::jsonb)
      INTO positions FROM amounts WHERE amount>0 AND rate BETWEEN 0 AND 10000;
    END IF;
  END IF;
  RETURN positions;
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
    OR EXISTS (SELECT FROM public.payment_provider_attempts a WHERE a.settlement_intent_id=p_settlement_intent_id
      AND a.idempotency_key IS DISTINCT FROM p_idempotency_key)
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
  IF v_intent.active_attempt_id IS NOT NULL THEN
   SELECT * INTO v_active_attempt FROM public.payment_provider_attempts WHERE id=v_intent.active_attempt_id FOR UPDATE;
   IF FOUND AND v_active_attempt.status NOT IN ('blocked_preflight','failed','cancelled','expired') THEN
    RETURN jsonb_set(public.payment_provider_attempt_read(v_intent.id,v_active_attempt.id),'{paymentAttempt,replayed}','true'::jsonb,false);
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

  RETURN v_response;
END;
$$;
CREATE OR REPLACE FUNCTION public.payment_provider_event_ingest(
  p_provider text,
  p_provider_event_id text,
  p_event_type text,
  p_provider_payment_id text,
  p_settlement_intent_id uuid,
  p_payment_attempt_id uuid,
  p_amount_minor integer,
  p_currency text,
  p_signature_verified boolean,
  p_payload jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_attempt public.payment_provider_attempts%ROWTYPE;
  payment_scope jsonb;
  v_settlement_intent_id uuid := p_settlement_intent_id;
  v_payment_attempt_id uuid := p_payment_attempt_id;
  v_event public.payment_provider_attempt_evidence%ROWTYPE;
  v_replayed boolean := false;
  v_truth jsonb := p_payload -> '__paymentTruth';
  v_captured_amount_basis text := v_truth ->> 'capturedAmountBasis';
  v_event_fingerprint text := v_truth ->> 'fingerprint';
  v_source_evidence jsonb := COALESCE(v_truth -> 'evidence', '{}'::jsonb);
BEGIN
  IF p_provider IS NULL OR btrim(p_provider) = ''
    OR p_provider_event_id IS NULL OR btrim(p_provider_event_id) = ''
    OR p_event_type NOT IN (
      'payment.requires_action',
      'payment.succeeded',
      'payment.failed',
      'payment.refunded',
      'payment.disputed',
      'setup.succeeded',
      'setup.failed',
      'setup.requires_action'
    )
    OR p_signature_verified IS DISTINCT FROM true
    OR (v_captured_amount_basis IS NOT NULL AND (
      v_captured_amount_basis <> 'provider_capture_v1' OR p_event_type <> 'payment.succeeded'
      OR p_amount_minor IS NULL OR p_amount_minor <= 0 OR p_currency IS NULL
    ))
    OR (v_truth IS NOT NULL AND jsonb_typeof(v_truth) <> 'object')
    OR (v_event_fingerprint IS NOT NULL AND v_event_fingerprint !~ '^[0-9a-f]{64}$')
    OR (v_truth IS NOT NULL AND (
      v_event_fingerprint IS NULL
      OR jsonb_typeof(v_source_evidence) <> 'object'
    ))
  THEN
    RAISE EXCEPTION 'payment_control_event_invalid_or_unverified' USING ERRCODE = '22023';
  END IF;

  IF v_payment_attempt_id IS NULL AND p_provider_payment_id IS NOT NULL THEN
    SELECT *
      INTO v_attempt
      FROM public.payment_provider_attempts
     WHERE provider = p_provider
       AND provider_attempt_id = p_provider_payment_id
     ORDER BY created_at DESC
     LIMIT 1;

    IF FOUND THEN
      v_payment_attempt_id := v_attempt.id;
      v_settlement_intent_id := COALESCE(v_settlement_intent_id, v_attempt.settlement_intent_id);
    END IF;
  END IF;

  payment_scope:=public.commerce_checkout_payment_scope_v1(v_settlement_intent_id);
  IF payment_scope IS NOT NULL AND p_event_type IN ('payment.succeeded','payment.failed','payment.requires_action') AND (
    p_provider IS DISTINCT FROM payment_scope->>'providerKey'
    OR (p_event_type='payment.succeeded' AND p_payload->'cardOnly' IS DISTINCT FROM 'true'::jsonb)
    OR p_payload->'livemode' IS DISTINCT FROM 'false'::jsonb
    OR p_payload->'providerAccountRef' IS DISTINCT FROM payment_scope->'accountRef'
    OR NOT EXISTS (
      SELECT FROM public.payment_provider_attempts a JOIN public.commerce_settlement_intents i ON i.id=a.settlement_intent_id
        WHERE a.id=v_payment_attempt_id AND i.id=v_settlement_intent_id AND a.provider=p_provider
          AND a.provider_attempt_id=p_provider_payment_id AND a.request_payload->'paymentScope'=payment_scope
          AND i.amount_minor=p_amount_minor AND i.currency_code=p_currency)
  ) THEN
    RAISE EXCEPTION 'payment_provider_scope_mismatch' USING ERRCODE='22023';
  END IF;
  INSERT INTO public.payment_provider_attempt_evidence (
    provider,
    provider_event_id,
    event_type,
    processing_status,
    payload,
    error,
    settlement_intent_id,
    payment_attempt_id,
    provider_payment_id,
    amount_minor,
    currency,
    signature_verified,
    received_via,
    event_fingerprint,
    captured_amount_basis,
    source_evidence
  )
  VALUES (
    p_provider,
    p_provider_event_id,
    p_event_type,
    'received',
    COALESCE(p_payload, '{}'::jsonb) - '__paymentTruth',
    '{}'::jsonb,
    v_settlement_intent_id,
    v_payment_attempt_id,
    p_provider_payment_id,
    p_amount_minor,
    p_currency,
    true,
    'payment.control.v0',
    v_event_fingerprint,
    v_captured_amount_basis,
    v_source_evidence
  )
  ON CONFLICT (provider, provider_event_id) DO NOTHING
  RETURNING * INTO v_event;

  IF NOT FOUND THEN
    v_replayed := true;
    SELECT *
      INTO v_event
      FROM public.payment_provider_attempt_evidence
     WHERE provider = p_provider
       AND provider_event_id = p_provider_event_id
     FOR UPDATE;

    IF v_event.event_fingerprint IS NOT NULL
      AND v_event_fingerprint IS NOT NULL
      AND v_event_fingerprint IS DISTINCT FROM v_event.event_fingerprint
    THEN
      RAISE EXCEPTION 'commerce_payment_event_idempotency_conflict'
        USING ERRCODE = '23505';
    END IF;

    IF v_event.event_fingerprint IS NULL AND v_event_fingerprint IS NOT NULL THEN
      UPDATE public.payment_provider_attempt_evidence
         SET event_fingerprint = v_event_fingerprint,
             source_evidence = v_source_evidence
       WHERE id = v_event.id
       RETURNING * INTO v_event;
    END IF;
  END IF;

  RETURN jsonb_build_object(
    'contractVersion', 'commerce.v0',
    'paymentEvent', jsonb_build_object(
      'id', v_event.id,
      'provider', p_provider,
      'providerEventId', p_provider_event_id,
      'eventType', p_event_type,
      'paymentIntentId', v_event.settlement_intent_id,
      'paymentAttemptId', v_event.payment_attempt_id,
      'eventFingerprint', v_event.event_fingerprint,
      'occurredAt', v_event.source_evidence->>'observedAt',
      'replayed', v_replayed
    )
  );
END;
$$;
CREATE OR REPLACE FUNCTION public.payment_refund_apply_result(
 p_idempotency_key text,p_payment_intent_id uuid,p_payment_event_id uuid,p_result_status text,
 p_occurred_at timestamptz,p_failure_reason text,p_failure_class text,p_failure_class_decided_by text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE i public.commerce_settlement_intents; s public.payment_provider_states; a public.payment_provider_attempts;
 e public.payment_provider_attempt_evidence; purchase public.commerce_orders; held record; accepted jsonb;
 amount bigint; fingerprint text; receipt public.payment_provider_receipts; kind text:='state_changed';
 payment_scope jsonb; capture_charge jsonb;
 target_status text; answer jsonb; financial jsonb;
BEGIN
 IF p_idempotency_key IS NULL OR length(p_idempotency_key)<8 OR btrim(p_idempotency_key)=''
  OR p_payment_intent_id IS NULL OR p_result_status IS NULL OR p_result_status NOT IN ('refunded','partially_refunded','disputed')
  OR p_occurred_at IS NULL THEN RAISE EXCEPTION 'payment_control_result_invalid_input' USING ERRCODE='22023'; END IF;
 PERFORM public.payment_provider_lock_aggregate(p_payment_intent_id);
 fingerprint:=md5(p_payment_intent_id::text||'|'||COALESCE(p_payment_event_id::text,'')||'|'||p_result_status||'|'||p_occurred_at::text||'|'||COALESCE(p_failure_reason,'')||CASE WHEN p_failure_class IS NULL THEN '' ELSE '|failure_class='||p_failure_class END);
 SELECT * INTO receipt FROM public.payment_provider_receipts WHERE scope='commerce.payment_result.apply' AND idempotency_key=p_idempotency_key FOR UPDATE;
 IF FOUND THEN
  IF receipt.status='completed' AND receipt.request_fingerprint=fingerprint AND receipt.response_payload IS NOT NULL THEN
   RETURN jsonb_set(receipt.response_payload,'{paymentResult,replayed}','true'::jsonb,false); END IF;
  RAISE EXCEPTION 'payment_control_result_idempotency_conflict' USING ERRCODE='23505'; END IF;
 SELECT * INTO i FROM public.commerce_settlement_intents WHERE id=p_payment_intent_id;
 SELECT * INTO s FROM public.payment_provider_states WHERE id=p_payment_intent_id FOR UPDATE;
 SELECT * INTO a FROM public.payment_provider_attempts WHERE id=s.active_attempt_id AND settlement_intent_id=i.id FOR UPDATE;
 IF a.id IS NULL THEN RAISE EXCEPTION 'payment_control_result_active_attempt_not_found' USING ERRCODE='22023'; END IF;
 IF s.status NOT IN ('succeeded','partially_refunded','refunded','disputed') THEN
  RAISE EXCEPTION 'payment_control_result_refund_or_dispute_requires_success' USING ERRCODE='22023'; END IF;
 SELECT * INTO purchase FROM public.commerce_orders WHERE id=i.order_id;
 payment_scope:=public.commerce_checkout_payment_scope_v1(i.id);
 -- Renewal cycle snapshots do not carry the initial order's refundable positions.
 IF payment_scope IS NOT NULL AND s.target_kind='subscription_cycle' AND p_result_status<>'disputed' THEN
  RAISE EXCEPTION 'payment_renewal_refund_positions_required' USING ERRCODE='22023'; END IF;
 IF payment_scope IS NOT NULL AND p_payment_event_id IS NULL THEN
  RAISE EXCEPTION 'payment_refund_evidence_required' USING ERRCODE='22023'; END IF;
 IF p_payment_event_id IS NOT NULL THEN
  SELECT * INTO e FROM public.payment_provider_attempt_evidence WHERE id=p_payment_event_id FOR UPDATE;
  IF e.id IS NULL OR e.settlement_intent_id IS DISTINCT FROM i.id THEN
   RAISE EXCEPTION 'payment_control_result_event_mismatch' USING ERRCODE='22023'; END IF;
  IF e.payment_attempt_id IS NULL THEN RAISE EXCEPTION 'payment_control_result_attempt_unresolved' USING ERRCODE='22023'; END IF;
  IF e.payment_attempt_id IS DISTINCT FROM a.id THEN RAISE EXCEPTION 'payment_control_result_attempt_mismatch' USING ERRCODE='22023'; END IF;
  IF e.currency IS NOT NULL AND e.currency<>i.currency_code THEN
   RAISE EXCEPTION 'payment_control_result_currency_mismatch' USING ERRCODE='22023'; END IF;
  -- A scoped checkout needs the signed capture for this exact payment. A
  -- snapshot on a different charge cannot start a second cumulative series.
  IF payment_scope IS NOT NULL THEN
   IF i.status<>'settled' OR i.channel_key IS DISTINCT FROM a.provider
    OR payment_scope->>'providerKey' IS DISTINCT FROM a.provider
    OR payment_scope->>'mode' IS DISTINCT FROM 'test'
    OR jsonb_typeof(payment_scope->'accountRef') IS DISTINCT FROM 'string'
    OR nullif(btrim(payment_scope->>'accountRef'),'') IS NULL
    OR e.provider IS DISTINCT FROM a.provider OR e.provider_payment_id IS DISTINCT FROM a.provider_attempt_id
    OR e.signature_verified IS NOT TRUE OR e.currency IS DISTINCT FROM i.currency_code
    OR e.payload->'livemode' IS DISTINCT FROM 'false'::jsonb
    OR e.payload->'providerAccountRef' IS DISTINCT FROM payment_scope->'accountRef'
    OR e.event_type IS DISTINCT FROM (CASE WHEN p_result_status='disputed' THEN 'payment.disputed' ELSE 'payment.refunded' END)
    OR public.payment_provider_capture_review_required(i.id,a.id) THEN
    RAISE EXCEPTION 'payment_refund_capture_unproven' USING ERRCODE='22023';
   END IF;
   SELECT c.payload->'providerChargeId' INTO capture_charge
    FROM public.payment_truth_events t JOIN public.payment_provider_attempt_evidence c
      ON c.settlement_intent_id=t.settlement_intent_id AND t.source_event_id='provider:'||c.id::text
      AND t.source_evidence->>'sourceKind'='accepted_event' AND t.source_evidence->>'sourceReference'=c.id::text
      AND t.source_evidence->>'attemptRef'=a.id::text AND t.source_evidence->>'payloadFingerprint'=c.event_fingerprint
    WHERE t.settlement_intent_id=i.id AND t.state='settled' AND t.outcome='captured' AND t.review_required_at IS NULL
      AND t.amount_minor=i.amount_minor AND t.currency_code=i.currency_code
      AND c.payment_attempt_id=a.id AND c.provider=e.provider AND c.provider_payment_id=e.provider_payment_id
      AND c.signature_verified AND c.event_type='payment.succeeded' AND c.captured_amount_basis='provider_capture_v1'
      AND c.amount_minor=i.amount_minor AND c.currency=i.currency_code
      AND c.payload->'livemode'=e.payload->'livemode' AND c.payload->'providerAccountRef'=e.payload->'providerAccountRef';
   IF NOT FOUND OR (p_result_status<>'disputed' AND (
      s.status='disputed' OR EXISTS (
        SELECT FROM public.payment_provider_attempt_evidence d
        WHERE d.settlement_intent_id=i.id AND d.payment_attempt_id=a.id AND d.signature_verified
          AND d.event_type='payment.disputed' AND d.provider=e.provider AND d.provider_payment_id=e.provider_payment_id
          AND d.payload->'livemode'=e.payload->'livemode' AND d.payload->'providerAccountRef'=e.payload->'providerAccountRef')
      OR jsonb_typeof(capture_charge) IS DISTINCT FROM 'string'
      OR nullif(btrim(capture_charge#>>'{}'),'') IS NULL
      OR e.payload#>'{openlupEvidence,refund,operationId}' IS DISTINCT FROM capture_charge
      OR e.payload#>(SELECT refund_operation_path FROM public.payment_provider_profile(e.provider)) IS DISTINCT FROM capture_charge
      OR e.payload#>>'{openlupEvidence,refund,kind}' IS DISTINCT FROM 'cumulative-snapshot'
      OR e.payload#>'{openlupEvidence,refund,originalPaymentMoney}' IS DISTINCT FROM
        jsonb_build_object('amountMinor',i.amount_minor,'currency',i.currency_code)
      OR e.payload#>'{openlupEvidence,refund,refundedMoney}' IS DISTINCT FROM
        jsonb_build_object('amountMinor',e.payload#>(SELECT refund_amount_path FROM public.payment_provider_profile(e.provider)),
          'currency',i.currency_code))) THEN
    RAISE EXCEPTION 'payment_refund_capture_unproven' USING ERRCODE='22023';
   END IF;
  END IF;
  IF p_result_status IN ('refunded','partially_refunded') THEN
   amount:=CASE WHEN (SELECT refund_kind FROM public.payment_provider_profile(e.provider))='cumulative-snapshot' AND e.payload#>>(SELECT refund_amount_path FROM public.payment_provider_profile(e.provider)) ~ '^[0-9]{1,10}$'
    THEN (e.payload#>>(SELECT refund_amount_path FROM public.payment_provider_profile(e.provider)))::bigint
    WHEN e.payload#>>'{openlupEvidence,refund,kind}'='event-delta' THEN
     CASE WHEN e.payload#>>'{openlupEvidence,refund,refundedMoney,amountMinor}' ~ '^[0-9]{1,10}$'
      THEN (e.payload#>>'{openlupEvidence,refund,refundedMoney,amountMinor}')::bigint END
    ELSE e.amount_minor END;
   IF (SELECT refund_status_match FROM public.payment_provider_profile(e.provider)) AND ((p_result_status='refunded') IS DISTINCT FROM (amount=i.amount_minor)) THEN
    RAISE EXCEPTION 'payment_control_result_refund_snapshot_unproven' USING ERRCODE='22023'; END IF;
   accepted:=public.payment_refund_evidence_record(e.id,e.provider_payment_id,amount,e.currency);
   IF (SELECT refund_ignore_old FROM public.payment_provider_profile(e.provider)) AND (accepted->>'status'='ignored' OR (s.status='refunded' AND p_result_status='partially_refunded')) THEN
    kind:=(SELECT refund_ignored_kind FROM public.payment_provider_profile(e.provider)); END IF;
  END IF;
 END IF;
 target_status:=CASE WHEN kind LIKE 'ignored%' THEN s.status ELSE p_result_status END;
 IF kind='state_changed' THEN
  UPDATE public.payment_provider_states SET status=p_result_status,payment_status=p_result_status,
   metadata=metadata||jsonb_build_object('paymentStatus',p_result_status,'source','payment.control.v0'),updated_at=now() WHERE id=s.id;
  IF p_result_status='refunded' THEN
   IF e.id IS NOT NULL THEN UPDATE public.payment_provider_attempt_evidence SET processed_at=now(),processing_status='processed' WHERE id=e.id; END IF;
   UPDATE public.commerce_orders SET status='refunded',metadata=metadata||jsonb_build_object(
    'paymentStatus','refunded','source','payment.control.v0'),updated_at=now() WHERE id=purchase.id;
   IF purchase.subscription_cycle_id IS NULL OR EXISTS(SELECT 1 FROM public.subscription_activations activation
    JOIN public.subscriptions sub ON sub.id=activation.subscription_id
    WHERE activation.order_id=purchase.id) THEN
    FOR held IN SELECT id FROM public.fulfillment_inventory_reservations WHERE purchase_order_id=purchase.id AND status IN ('held','committed') ORDER BY id FOR UPDATE LOOP
     PERFORM public.fulfillment_release_purchase_reservation('payment-refund:'||held.id,held.id,
      CASE WHEN purchase.subscription_cycle_id IS NULL THEN 'one_time_order_refunded' ELSE 'subscription_activation_refunded' END,'{}'::jsonb,p_occurred_at);
    END LOOP;
   END IF;
   financial:=public.commerce_order_provider_refund_evidence(purchase.id);
   IF financial IS NOT NULL AND financial->>'currency'=purchase.currency_code AND purchase.metadata->>'source' IS DISTINCT FROM 'admin_manual_refund' THEN
    INSERT INTO public.outbox_events(aggregate_type,aggregate_id,event_type,idempotency_key,payload,metadata)
    VALUES('commerce_order',purchase.id,'commerce.order.refund_processed','order_refund_processed:'||purchase.id,
     financial||jsonb_build_object('orderId','order_'||purchase.id,'orderUuid',purchase.id,'occurredAt',p_occurred_at),
     jsonb_build_object('source','payment_refund_apply_result')) ON CONFLICT(event_type,idempotency_key) DO NOTHING;
   END IF;
  END IF;
 END IF;
 IF e.id IS NOT NULL THEN UPDATE public.payment_provider_attempt_evidence SET processed_at=now(),
  processing_status=CASE WHEN kind LIKE 'ignored%' THEN 'ignored' ELSE 'processed' END WHERE id=e.id; END IF;
 IF p_failure_class IS NOT NULL THEN UPDATE public.payment_provider_attempts SET failure_class=p_failure_class,
  response_payload=response_payload||CASE WHEN p_failure_class_decided_by IS NULL THEN '{}'::jsonb
   ELSE jsonb_build_object('failureClassDecidedBy',p_failure_class_decided_by) END WHERE id=a.id; END IF;
 INSERT INTO public.payment_provider_transitions(settlement_intent_id,payment_attempt_id,provider_event_id,transition_kind,
  from_status,to_status,reason,idempotency_key,occurred_at,payload)
 VALUES(i.id,a.id,e.id,CASE WHEN p_result_status='disputed' THEN 'dispute' ELSE 'refund' END,s.status,target_status,kind,
  p_idempotency_key||':payment_result',p_occurred_at,jsonb_build_object('orderId',purchase.id,'resultStatus',p_result_status,'source','payment.control.v0'));
 answer:=jsonb_build_object('contractVersion','commerce.v0','paymentResult',jsonb_build_object('paymentIntentId',i.id,
  'paymentAttemptId',a.id,'paymentId',s.payment_id,'orderId',purchase.id,'status',target_status,'kind',kind,'idempotencyKey',p_idempotency_key,'replayed',false));
 INSERT INTO public.payment_provider_receipts(scope,idempotency_key,request_fingerprint,status,response_payload,metadata)
 VALUES('commerce.payment_result.apply',p_idempotency_key,fingerprint,'completed',answer,jsonb_build_object('paymentIntentId',i.id,'paymentAttemptId',a.id));
 RETURN answer;
END;
$$;

CREATE OR REPLACE FUNCTION public.payment_order_refund(
  p_order_id uuid, p_key text, p_provider text, p_action text, p_target jsonb,
  p_event text, p_ref text, p_currencies text[]
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  intent public.commerce_settlement_intents;
  state public.payment_provider_states;
  attempt public.payment_provider_attempts;
  purchase public.commerce_orders;
  request public.payment_order_refund_requests;
  event public.payment_refund_evidence;
  operation text;
  confirmed_key text;
  refund jsonb;
  recorded bigint;
  observed bigint;
  increase bigint;
  pending boolean;
  parts jsonb;
  dispatch boolean := false;
  replay boolean := false;
BEGIN
  SELECT * INTO intent FROM public.commerce_settlement_intents WHERE order_id=p_order_id;
  IF intent.id IS NULL OR p_action IS NULL OR p_action NOT IN ('reserve','accept','refuse','reconcile','external')
    OR nullif(btrim(p_key),'') IS NULL OR length(p_key) NOT BETWEEN 8 AND 256 THEN
    RAISE EXCEPTION 'payment_refund_invalid_request' USING ERRCODE='22023';
  END IF;
  PERFORM public.payment_provider_lock_aggregate(intent.id);
  SELECT * INTO intent FROM public.commerce_settlement_intents WHERE order_id=p_order_id;
  SELECT * INTO purchase FROM public.commerce_orders WHERE id=p_order_id;
  SELECT * INTO state FROM public.payment_provider_states WHERE id=intent.id FOR UPDATE;
  SELECT * INTO attempt FROM public.payment_provider_attempts WHERE id=state.active_attempt_id AND settlement_intent_id=intent.id;
  IF intent.status<>'settled' OR purchase.total_amount_minor<>intent.amount_minor OR purchase.currency_code<>intent.currency_code
    OR state.id IS NULL OR state.status NOT IN ('succeeded','partially_refunded','refunded')
    OR attempt.id IS NULL OR attempt.provider IS DISTINCT FROM p_provider OR nullif(btrim(attempt.provider_attempt_id),'') IS NULL
    OR attempt.currency<>intent.currency_code OR attempt.amount_minor<>intent.amount_minor THEN
    RAISE EXCEPTION 'payment_refund_capture_unproven' USING ERRCODE='22023';
  END IF;
  -- Ingress commits before application. A signed dispute may still be
  -- awaiting review, e.g. when only part of the charge is disputed.
  IF purchase.metadata#>'{quoteSnapshot,quote,context,paymentScope}' IS NOT NULL AND EXISTS (
    SELECT FROM public.payment_provider_attempt_evidence d
    WHERE d.settlement_intent_id=intent.id AND d.payment_attempt_id=attempt.id AND d.signature_verified
      AND d.event_type='payment.disputed' AND d.provider=p_provider AND d.provider_payment_id=attempt.provider_attempt_id
      AND d.payload->'livemode'='false'::jsonb
      AND d.payload->'providerAccountRef'=purchase.metadata#>'{quoteSnapshot,quote,context,paymentScope,accountRef}') THEN
    RAISE EXCEPTION 'payment_refund_capture_unproven' USING ERRCODE='22023';
  END IF;
  SELECT * INTO request FROM public.payment_order_refund_requests WHERE intent_id=intent.id AND idempotency_key=p_key;
  IF request.id IS NOT NULL AND p_action IN ('reserve','external') AND request.target IS DISTINCT FROM p_target THEN
    RAISE EXCEPTION 'payment_refund_idempotency_conflict' USING ERRCODE='23505';
  END IF;
  IF p_action IN ('external','reconcile') THEN
    SELECT r.* INTO event FROM public.payment_refund_evidence r
      JOIN public.payment_provider_attempt_evidence e ON e.id=r.source_evidence_id
      WHERE r.payment_intent_id=intent.id AND r.payment_attempt_id=attempt.id AND r.status='accepted'
        AND r.currency=intent.currency_code AND r.provider_reference=attempt.provider_attempt_id
        AND e.provider=p_provider AND e.provider_event_id=p_event AND e.event_type='payment.refunded'
        AND e.signature_verified AND e.processing_status='processed';
    IF event.id IS NULL THEN
      RAISE EXCEPTION 'payment_refund_evidence_required' USING ERRCODE='22023';
    END IF;
    SELECT coalesce(e.payload#>>'{openlupEvidence,refund,operationId}',e.provider_event_id),e.payload->>'refundIdempotencyKey',
      e.payload#>'{openlupEvidence,refund}'
      INTO operation,confirmed_key,refund
      FROM public.payment_provider_attempt_evidence e WHERE e.id=event.source_evidence_id;
    -- A full reversal has no refundedMoney. Only a refund of the entire
    -- original charge can represent that observation in the delta ledger.
    IF refund IS NOT NULL AND (
      jsonb_typeof(refund->'operationId')='string' AND btrim(refund->>'operationId')<>''
      AND refund#>'{originalPaymentMoney,amountMinor}'=to_jsonb(intent.amount_minor)
      AND refund#>>'{originalPaymentMoney,currency}'=intent.currency_code
      AND CASE
        WHEN refund->>'kind' IN ('event-delta','cumulative-snapshot') THEN
          refund->>'kind'=event.observation_kind
          AND refund#>'{refundedMoney,amountMinor}'=to_jsonb(event.amount_minor)
          AND refund#>>'{refundedMoney,currency}'=event.currency
        WHEN refund->>'kind'='full-reversal' THEN
          refund->>'reason'='refund' AND NOT (refund ? 'refundedMoney')
          AND event.observation_kind='event-delta' AND event.amount_minor=intent.amount_minor
        ELSE false
      END
    ) IS NOT TRUE THEN RAISE EXCEPTION 'payment_refund_evidence_mismatch' USING ERRCODE='22023'; END IF;
    increase := event.amount_minor;
    IF event.observation_kind='cumulative-snapshot' THEN
      SELECT increase-coalesce(max(amount_minor),0) INTO increase FROM public.payment_refund_evidence
        WHERE payment_intent_id=intent.id AND payment_attempt_id=attempt.id AND operation_id=event.operation_id
          AND status='accepted' AND amount_minor<event.amount_minor;
    END IF;
  END IF;
  IF request.id IS NOT NULL AND (p_action='reserve' OR (p_action IN ('reconcile','external') AND request.status='settled')) THEN
    IF event.id IS NOT NULL AND request.evidence_id IS DISTINCT FROM event.id THEN
      RAISE EXCEPTION 'payment_refund_idempotency_conflict' USING ERRCODE='23505';
    END IF;
    replay := true;
  ELSIF p_action IN ('accept','refuse') THEN
    IF request.id IS NULL OR (p_action='accept' AND nullif(btrim(p_ref),'') IS NULL) THEN
      RAISE EXCEPTION 'payment_refund_invalid_response' USING ERRCODE='22023';
    END IF;
    IF request.status='unknown' THEN
      UPDATE public.payment_order_refund_requests SET status=CASE WHEN p_action='accept' THEN 'pending' ELSE 'refused' END,
        provider_ref=p_ref WHERE id=request.id RETURNING * INTO request;
    END IF;
  ELSIF p_action='reconcile' THEN
    IF request.id IS NULL OR request.status NOT IN ('pending','unknown') OR request.amount_minor<>increase
      OR p_ref IS DISTINCT FROM operation OR (request.provider_ref IS NOT NULL AND request.provider_ref<>operation)
      OR (request.status='unknown' AND confirmed_key IS DISTINCT FROM request.id::text)
      OR event.observation_kind<>'event-delta' THEN
      RAISE EXCEPTION 'payment_refund_evidence_mismatch' USING ERRCODE='22023';
    END IF;
    UPDATE public.payment_order_refund_requests SET status='settled',evidence_id=event.id,provider_ref=operation
      WHERE id=request.id RETURNING * INTO request;
  ELSE
    SELECT coalesce(sum(amount_minor) FILTER (WHERE status='settled'),0),coalesce(bool_or(status IN ('pending','unknown')),false)
      INTO recorded,pending FROM public.payment_order_refund_requests WHERE intent_id=intent.id;
    observed := coalesce((public.payment_refund_readback(intent.id)->>'refundCents')::bigint,0);
    -- The correction interval starts at the preceding verified snapshot.
    -- A later increment cannot consume a position before a missing allocation,
    -- even if the two increments happen to have identical amounts.
    IF purchase.metadata#>'{quoteSnapshot,quote,context,paymentScope}' IS NOT NULL THEN
      IF p_action<>'external' OR event.observation_kind IS DISTINCT FROM 'cumulative-snapshot'
        OR NOT EXISTS (SELECT FROM public.payment_provider_transitions x WHERE x.settlement_intent_id=intent.id
          AND x.payment_attempt_id=attempt.id AND x.provider_event_id=event.source_evidence_id
          AND x.transition_kind='refund' AND x.reason='state_changed')
        OR public.payment_provider_capture_review_required(intent.id,attempt.id) THEN
        RAISE EXCEPTION 'payment_refund_reconciliation_required' USING ERRCODE='22023';
      END IF;
      IF recorded+increase<>event.amount_minor THEN
        RAISE EXCEPTION 'payment_refund_increment_out_of_order' USING ERRCODE='22023';
      END IF;
    END IF;
    IF pending OR request.id IS NOT NULL OR observed>intent.amount_minor THEN
      RAISE EXCEPTION 'payment_refund_reconciliation_required' USING ERRCODE='22023';
    END IF;
    IF p_action='reserve' THEN
      IF purchase.status NOT IN ('paid','fulfillment_pending','fulfilled') OR state.status='refunded'
        OR (intent.currency_code=ANY(p_currencies)) IS NOT TRUE
        OR (SELECT refund_kind FROM public.payment_provider_profile(p_provider))='cumulative-snapshot'
        OR observed<>recorded OR (state.status='partially_refunded' AND observed=0)
        OR EXISTS (SELECT 1 FROM public.payment_provider_attempt_evidence e WHERE e.settlement_intent_id=intent.id
          AND e.event_type IN ('payment.refunded','payment.disputed') AND e.signature_verified
          AND e.processing_status NOT IN ('processed','ignored')) THEN
        RAISE EXCEPTION 'payment_refund_reconciliation_required' USING ERRCODE='22023';
      END IF;
      dispatch := true;
    END IF;
    parts := public.payment_order_refund_positions(p_order_id,p_target);
    SELECT sum((p->>'amountMinor')::bigint) INTO request.amount_minor FROM jsonb_array_elements(parts) p;
    IF coalesce(request.amount_minor,0)<=0 OR request.amount_minor+recorded>intent.amount_minor
      OR (p_target->>'kind'='remaining' AND request.amount_minor+recorded<>intent.amount_minor) THEN
      RAISE EXCEPTION 'payment_refund_balance_exceeded' USING ERRCODE='22023';
    END IF;
    IF p_action='external' AND (request.amount_minor<>increase OR recorded+increase>observed) THEN
      RAISE EXCEPTION 'payment_refund_evidence_mismatch' USING ERRCODE='22023';
    END IF;
    INSERT INTO public.payment_order_refund_requests(intent_id,idempotency_key,target,status,from_minor,amount_minor,positions,evidence_id,provider_ref)
      VALUES(intent.id,p_key,p_target,CASE WHEN dispatch THEN 'unknown' ELSE 'settled' END,recorded,request.amount_minor,parts,event.id,
        CASE WHEN event.observation_kind='event-delta' THEN operation END)
      RETURNING * INTO request;
  END IF;
  -- Verified event deltas are classified individually. When allocation of the
  -- last delta exactly exhausts capture, close through the existing aggregate
  -- transition so its order, release and notification duties remain atomic.
  IF NOT replay AND event.id IS NOT NULL AND state.status='partially_refunded'
    AND event.observation_kind='event-delta' AND request.from_minor+request.amount_minor=intent.amount_minor
    AND (public.payment_refund_readback(intent.id)->>'refundCents')::bigint=intent.amount_minor THEN
    PERFORM public.payment_refund_apply_result('order-refund-complete:'||request.id,intent.id,
      event.source_evidence_id,'refunded',event.created_at,NULL,NULL,NULL);
  END IF;
  RETURN jsonb_build_object('id',request.id,'status',request.status,'amountMinor',request.amount_minor,
    'fromMinor',request.from_minor,'currency',intent.currency_code,'positions',request.positions,
    'dispatch',dispatch,'providerPaymentRef',attempt.provider_attempt_id,'replayed',replay,'evidenceId',request.evidence_id);
END;
$$;

-- Keep the provider's original posted-line IDs alongside the tax sale. A new
-- process cannot reconstruct those IDs from calculation line references.
ALTER TABLE public.tax_transactions ADD COLUMN refund_posting jsonb;

CREATE FUNCTION public.tax_transaction_commit_positions(
  p_order uuid,p_provider text,p_at timestamptz,p_calculation uuid,p_positions jsonb
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  receipt jsonb;
BEGIN
  IF jsonb_typeof(p_positions) IS DISTINCT FROM 'array' OR jsonb_array_length(p_positions)=0
    OR (SELECT count(DISTINCT nullif(btrim(p->>'postedPositionRef'),'')) FROM jsonb_array_elements(p_positions) p)
      <>jsonb_array_length(p_positions)
    OR (SELECT count(DISTINCT nullif(btrim(p->>'originalPositionRef'),'')) FROM jsonb_array_elements(p_positions) p)
      <>jsonb_array_length(p_positions) THEN
    RAISE EXCEPTION 'tax_transaction_position_mapping_incomplete' USING ERRCODE='22023';
  END IF;
  receipt:=public.tax_transaction_commit(p_order,p_provider,p_at,p_calculation);
  UPDATE public.tax_transactions SET refund_posting=coalesce(refund_posting,
      jsonb_build_object('positions',p_positions,'reversedMinor',0,'reversals','{}'::jsonb))
    WHERE order_id=p_order AND (refund_posting IS NULL OR refund_posting->'positions'=p_positions);
  IF NOT FOUND THEN RAISE EXCEPTION 'tax_transaction_conflict' USING ERRCODE='23505'; END IF;
  RETURN receipt;
END;
$$;
REVOKE ALL ON FUNCTION public.tax_transaction_commit_positions(uuid,text,timestamptz,uuid,jsonb) FROM PUBLIC;

-- Read the paid basis, reserve one send, then acknowledge the exact request.
-- A lost reply permits lookup only. The last increment closes the original sale
-- atomically with its acknowledgement, without sending a second full reversal.
CREATE FUNCTION public.tax_transaction_refund_increment(
  p_order uuid,p_refund uuid,p_digest text,p_reversal text
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  sale public.tax_transactions;
  request public.payment_order_refund_requests;
  posting jsonb;
  total bigint;
  prior jsonb;
  pending jsonb;
BEGIN
  -- Allocation and reporting are separate commits. Serialize a fresh send
  -- with payment transitions, including a dispute since allocation.
  IF p_digest IS NOT NULL AND p_reversal IS NULL THEN
    PERFORM public.payment_provider_lock_aggregate(i.id) FROM public.commerce_settlement_intents i
      JOIN public.payment_order_refund_requests r ON r.intent_id=i.id
      WHERE i.order_id=p_order AND r.id=p_refund;
  END IF;
  SELECT * INTO sale FROM public.tax_transactions WHERE order_id=p_order FOR UPDATE;
  posting:=sale.refund_posting;
  SELECT r.* INTO request
    FROM public.payment_order_refund_requests r JOIN public.commerce_settlement_intents i ON i.id=r.intent_id
    JOIN public.commerce_orders o ON o.id=i.order_id AND o.tax_calculation_id=sale.tax_calculation_id
    JOIN public.payment_refund_evidence e ON e.id=r.evidence_id AND e.payment_intent_id=i.id
    JOIN public.payment_provider_states s ON s.id=i.id AND s.active_attempt_id=e.payment_attempt_id
    WHERE i.order_id=p_order AND i.status='settled'
      AND i.channel_key=o.metadata#>>'{quoteSnapshot,quote,context,paymentScope,providerKey}'
      AND o.metadata#>>'{quoteSnapshot,quote,context,paymentChannel}'=i.channel_key
      AND o.metadata#>>'{quoteSnapshot,quote,context,paymentScope,mode}'='test'
      AND r.id=p_refund AND r.status='settled' AND e.status='accepted'
      AND e.observation_kind='cumulative-snapshot' AND e.amount_minor=r.from_minor+r.amount_minor
      AND (p_reversal IS NOT NULL OR (s.status IN ('partially_refunded','refunded')
        AND NOT public.payment_provider_capture_review_required(i.id,e.payment_attempt_id)
        AND NOT EXISTS (
          SELECT FROM public.payment_provider_attempt_evidence d WHERE d.settlement_intent_id=i.id
            AND d.payment_attempt_id=e.payment_attempt_id AND d.signature_verified
            AND d.event_type='payment.disputed' AND d.provider=i.channel_key AND d.provider_payment_id=e.provider_reference
            AND d.payload->'livemode'='false'::jsonb
            AND d.payload->'providerAccountRef'=o.metadata#>'{quoteSnapshot,quote,context,paymentScope,accountRef}')));
  IF NOT FOUND OR posting IS NULL THEN
    RAISE EXCEPTION 'tax_transaction_refund_unproven' USING ERRCODE='22023';
  END IF;
  IF posting->'reversals' ? p_refund::text THEN
    IF p_reversal IS NOT NULL AND posting#>>ARRAY['reversals',p_refund::text] IS DISTINCT FROM p_reversal THEN
      RAISE EXCEPTION 'tax_transaction_conflict' USING ERRCODE='23505';
    END IF;
    RETURN '{"action":"posted"}'::jsonb;
  END IF;
  SELECT amount_minor INTO total FROM public.commerce_settlement_intents WHERE id=request.intent_id;
  IF sale.status<>'committed' OR (posting->>'reversedMinor')::bigint<>request.from_minor
    OR request.from_minor+request.amount_minor>total THEN
    RAISE EXCEPTION 'tax_transaction_refund_out_of_order' USING ERRCODE='22023';
  END IF;
  IF p_digest IS NULL AND p_reversal IS NULL THEN
    SELECT coalesce(jsonb_agg(p),'[]'::jsonb) INTO prior FROM public.payment_order_refund_requests r
      CROSS JOIN LATERAL jsonb_array_elements(r.positions) p
      WHERE r.intent_id=request.intent_id AND posting->'reversals' ? r.id::text;
    RETURN jsonb_build_object('action','prepare','originalRef',sale.provider_transaction_ref,
      'positions',posting->'positions','prior',prior);
  END IF;
  pending:=jsonb_build_object('refund',p_refund,'digest',p_digest);
  IF p_digest IS NULL OR p_digest !~ '^[a-f0-9]{64}$' OR
      ((posting ? 'pending' OR p_reversal IS NOT NULL) AND posting->'pending' IS DISTINCT FROM pending) THEN
    RAISE EXCEPTION 'tax_transaction_conflict' USING ERRCODE='23505';
  END IF;
  IF p_reversal IS NULL THEN
    IF posting ? 'pending' THEN RETURN '{"action":"recover"}'::jsonb; END IF;
    UPDATE public.tax_transactions SET refund_posting=jsonb_set(posting,'{pending}',pending) WHERE id=sale.id;
    RETURN '{"action":"apply"}'::jsonb;
  END IF;
  IF length(btrim(p_reversal)) NOT BETWEEN 1 AND 255 OR EXISTS (
    SELECT FROM jsonb_each_text(posting->'reversals') WHERE value=p_reversal
  ) THEN RAISE EXCEPTION 'tax_transaction_conflict' USING ERRCODE='23505'; END IF;
  UPDATE public.tax_transactions SET refund_posting=jsonb_set(posting-'pending',
    ARRAY['reversals',p_refund::text],to_jsonb(p_reversal))
    ||jsonb_build_object('reversedMinor',request.from_minor+request.amount_minor) WHERE id=sale.id;
  IF request.from_minor+request.amount_minor=total THEN
    PERFORM public.tax_transaction_reverse(p_order,p_reversal,now());
  END IF;
  RETURN '{"action":"posted"}'::jsonb;
END;
$$;
REVOKE ALL ON FUNCTION public.tax_transaction_refund_increment(uuid,uuid,text,text) FROM PUBLIC;

DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='anon') THEN
  EXECUTE 'REVOKE ALL ON FUNCTION public.commerce_checkout_payment_scope_v1(uuid), public.tax_transaction_commit_positions(uuid,text,timestamptz,uuid,jsonb), public.tax_transaction_refund_increment(uuid,uuid,text,text) FROM anon';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='authenticated') THEN
  EXECUTE 'REVOKE ALL ON FUNCTION public.commerce_checkout_payment_scope_v1(uuid), public.tax_transaction_commit_positions(uuid,text,timestamptz,uuid,jsonb), public.tax_transaction_refund_increment(uuid,uuid,text,text) FROM authenticated';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='service_role') THEN
  EXECUTE 'GRANT EXECUTE ON FUNCTION public.commerce_checkout_payment_scope_v1(uuid), public.tax_transaction_commit_positions(uuid,text,timestamptz,uuid,jsonb), public.tax_transaction_refund_increment(uuid,uuid,text,text) TO service_role';
END IF; END; $$;
