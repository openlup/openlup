-- Only the fresh native writer checks a live quote. Activation and refunds use
-- the original immutable receipt even after the tax calculation has expired.
CREATE FUNCTION public.commerce_checkout_us_mixed_v1(p_draft jsonb,p_client uuid)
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
  IF calculation IS NULL OR p_client IS NULL OR ctx->>'paymentChannel' IS DISTINCT FROM 'offline_card'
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
    OR NOT coalesce(pin#>'{composition,limits}' @>
      '{"mode":"test","channelKey":"card_gateway","providerKey":"card_gateway","methodKey":"card","currency":"USD"}',false)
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
REVOKE ALL ON FUNCTION public.commerce_checkout_us_mixed_v1(jsonb,uuid) FROM PUBLIC;

-- Every fresh legacy draft takes the same catalogue locks. The lock argument is
-- kept for the installed invokers and no longer selects the lock policy.
CREATE OR REPLACE FUNCTION public.catalog_admission_check_legacy_draft(
  p_key text, p_draft jsonb, p_client uuid, p_lock boolean
) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_skus text[] := ARRAY(SELECT line->>'sku' FROM pg_catalog.jsonb_array_elements(
    CASE WHEN pg_catalog.jsonb_typeof(p_draft->'lines')='array' THEN p_draft->'lines' ELSE '[]'::pg_catalog.jsonb END) AS line);
BEGIN
  PERFORM 1 FROM public.clients WHERE id=p_client FOR KEY SHARE;
  PERFORM 1 FROM public.catalog_skus WHERE sku=ANY(v_skus) ORDER BY id FOR KEY SHARE;
  PERFORM public.catalog_admission_lock_shared();
  -- A caller's older transaction snapshot must not hide a concurrent issue.
  IF current_setting('transaction_isolation') IN ('repeatable read','serializable') THEN
    PERFORM 1 FROM public.catalog_products p WHERE id IN (
      SELECT product_id FROM public.catalog_skus WHERE sku=ANY(v_skus)
    ) ORDER BY p.id FOR NO KEY UPDATE;
  END IF;
  IF public.catalog_admission_requires_quote_authority(v_skus,
      coalesce(p_draft#>>'{context,offerVersion,version}',p_draft#>>'{context,offerVersion}'))
    OR EXISTS (
      SELECT 1 FROM public.commerce_orders source_order
      WHERE source_order.id = CASE WHEN p_key ~ '^checkout-recovery-recreate:[a-f0-9-]{36}$'
        AND pg_catalog.pg_input_is_valid(pg_catalog.split_part(p_key,':',2),'pg_catalog.uuid')
        THEN pg_catalog.split_part(p_key,':',2)::pg_catalog.uuid END
        AND source_order.client_id OPERATOR(pg_catalog.=) p_client
        AND source_order.catalog_acceptance IS NOT NULL
    ) THEN
    RAISE EXCEPTION 'catalog_admission_quote_authority_required' USING ERRCODE = '55000',
      HINT = 'Governed checkout is unavailable for this selection. Use a supported offer or replay the original request.';
  END IF;
  -- The nested order writer passes true, after taking the receipt lock.
  IF p_lock AND p_draft#>'{context,purchaseSelection}' IS NOT NULL AND p_draft->'taxIncluded'='false'::jsonb THEN
    PERFORM public.commerce_checkout_us_mixed_v1(p_draft,p_client);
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
      p_draft->'taxIncluded'='false'::jsonb AND context->>'paymentChannel'='offline_card'
        AND context->>'pricingMode'='net_fixed' AND p_draft->>'currency'='USD',false))
    OR (p_draft->'taxIncluded'='true'::jsonb AND context->>'paymentChannel'='offline_card')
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
         OR p_facts->>'settlementChannelKey' IS DISTINCT FROM 'card_gateway'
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

-- Recover the card saved by the verified capture. Never select the buyer's latest method.
CREATE FUNCTION public.commerce_checkout_offline_card_method(p_intent uuid)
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
  WHERE i.id=p_intent AND i.status='settled' AND i.channel_key='card_gateway'
    AND o.metadata#>>'{quoteSnapshot,quote,context,paymentChannel}'='offline_card'
    AND o.metadata#>'{quoteSnapshot,quote,context,purchaseSelection}' IS NOT NULL
  HAVING count(DISTINCT m.id)=1
$$;
REVOKE ALL ON FUNCTION public.commerce_checkout_offline_card_method(uuid) FROM PUBLIC;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='anon') THEN
  EXECUTE 'REVOKE ALL ON FUNCTION public.commerce_checkout_offline_card_method(uuid), public.commerce_checkout_us_mixed_v1(jsonb,uuid) FROM anon';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='authenticated') THEN
  EXECUTE 'REVOKE ALL ON FUNCTION public.commerce_checkout_offline_card_method(uuid), public.commerce_checkout_us_mixed_v1(jsonb,uuid) FROM authenticated';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='service_role') THEN
  EXECUTE 'REVOKE ALL ON FUNCTION public.commerce_checkout_us_mixed_v1(jsonb,uuid) FROM service_role';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='service_role') THEN
  EXECUTE 'GRANT EXECUTE ON FUNCTION public.commerce_checkout_offline_card_method(uuid) TO service_role';
END IF; END; $$;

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
  IF quote->'taxIncluded'='false'::jsonb AND quote#>>'{context,paymentChannel}'='offline_card' THEN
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

-- Keep provider posting references on the private correction receipt only.
CREATE OR REPLACE FUNCTION public.payment_order_refunds(p_order_id uuid)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT jsonb_agg(jsonb_build_object('status',r.status,'amountMinor',r.amount_minor,
    'currency',i.currency_code,'positions',(
      SELECT jsonb_agg(p-'originalPositionRef' ORDER BY n)
      FROM jsonb_array_elements(r.positions) WITH ORDINALITY AS parts(p,n)
    )) ORDER BY r.created_at,r.id)
  FROM public.commerce_settlement_intents i JOIN public.payment_order_refund_requests r ON r.intent_id=i.id
  WHERE i.order_id=p_order_id AND r.status<>'refused'
$$;
