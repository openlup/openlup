CREATE OR REPLACE FUNCTION public.catalog_admission_write_governed_draft(p_key text,p_client uuid,p_payload jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
 original jsonb:=p_payload->'original'; snapshot jsonb:=p_payload->'quoteSnapshot'; quote jsonb:=snapshot->'quote';
 draft jsonb:=p_payload->'draft'; evidence jsonb:=p_payload->'evidence'; bindings jsonb:=evidence->'lineBindings';
 phase jsonb:=p_payload->'phase'; submit jsonb:=p_payload->'submit'; context jsonb:=quote->'context'; totals jsonb:=draft->'totals';
 acquisition jsonb:=context->'acquisitionTerms'; payable jsonb:=submit->'reviewedPayable'; v_currency text:=quote->>'currency';
 at_text text:=context->>'atTime'; at_time timestamptz; key_lock bigint:=hashtextextended(p_key,0);
 list_id uuid; facts jsonb; line jsonb; binding jsonb; selected jsonb; money jsonb; field text;
 base public.price_entries; actual public.price_entries; expected_prices integer[]; position integer;
 page jsonb; cursor_value jsonb; heads jsonb:='{}'; declaring jsonb; selected_ref jsonb; acceptance jsonb; basket jsonb;
 definition public.commerce_promotion_definitions; discount jsonb; fingerprints jsonb:='{}';
 subtotal bigint:=0; product_discount bigint; shipping bigint; shipping_discount bigint; total bigint;
 order_id uuid; fingerprint text; response jsonb;
 order_owner oid; marker_oid oid;
BEGIN
 <<validate>>
 BEGIN
  IF jsonb_typeof(p_payload) IS DISTINCT FROM 'object'
   OR NOT p_payload ?& ARRAY['original','quoteSnapshot','draft','evidence','renewalTerms','phase','submit']
   OR p_payload - ARRAY['original','quoteSnapshot','draft','evidence','renewalTerms','phase','submit'] <> '{}'::jsonb
   OR octet_length(p_payload::text)>1048576 OR p_client IS NULL OR p_key IS NULL OR octet_length(p_key) NOT BETWEEN 8 AND 120
   OR p_key COLLATE "C" ~ '[^!-~]' OR (v_currency COLLATE "C" ~ '^[A-Z]{3}$') IS DISTINCT FROM true
   OR (original->'key',original->'clientId',original#>'{contact,purchaser}',original->'purpose',original->'lane',original#>'{consent,accepted}')
      IS DISTINCT FROM (to_jsonb(p_key),to_jsonb(p_client),to_jsonb(p_client),'"offer-review"'::jsonb,'"starter-checkout"'::jsonb,'true'::jsonb)
   OR (original->'actorRef',original->'ownerNamespace',original->'lane',original->'offer') IS DISTINCT FROM
      (submit->'actorRef',submit->'ownerNamespace',submit->'lane',evidence->'offer')
   OR (original#>'{selection,mode}',original#>'{selection,cadenceDays}',original#>'{selection,acquisitionCapability}',original#>'{selection,promoCodes}')
      IS DISTINCT FROM ('"subscription"'::jsonb,context->'cadenceDays','"subscription-acquisition.v1"'::jsonb,'[]'::jsonb)
   OR (context->'mode',context->'promoCodes',context->'acquisitionCapability')
      IS DISTINCT FROM ('"subscription"'::jsonb,'[]'::jsonb,'"subscription-acquisition.v1"'::jsonb)
   OR (context->>'cadenceDays' ~ '^[1-9][0-9]{0,3}$') IS DISTINCT FROM true
   OR NOT public.catalog_admission_evidence_valid(evidence)
   OR evidence->'offer' IS NULL OR evidence ?| ARRAY['quoteRef','acceptanceTokenDigest','legacyReviewEvidence']
   OR evidence->'quoteDigest' IS DISTINCT FROM submit->'ownerQuoteDigest'
   OR jsonb_typeof(submit) IS DISTINCT FROM 'object' OR
      NOT submit ?& ARRAY['schemaVersion','ownerNamespace','actorRef','clientId','lane','requestKey','acceptanceTokenDigest','submitDigest','ownerQuoteDigest','reviewedPayable']
   OR (submit->'requestKey',submit->'clientId') IS DISTINCT FROM (to_jsonb(p_key),to_jsonb(p_client))
   OR jsonb_typeof(submit->'submitDigest') IS DISTINCT FROM 'string' OR jsonb_typeof(submit->'acceptanceTokenDigest') IS DISTINCT FROM 'string'
   OR jsonb_typeof(submit->'ownerQuoteDigest') IS DISTINCT FROM 'string'
   OR submit ? 'legacyReviewEvidence' OR (submit->>'acceptanceTokenDigest' ~ '^[0-9a-f]{64}$') IS DISTINCT FROM true
   OR NOT public.catalog_admission_submit_valid(submit-ARRAY['ownerQuoteDigest','reviewedPayable'],p_client,p_key)
   OR (jsonb_typeof(context->'atTime')='string' AND at_text COLLATE "C" ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$'
       AND pg_input_is_valid(at_text,'timestamptz')) IS DISTINCT FROM true
  THEN EXIT validate; END IF;
  at_time:=at_text::timestamptz;
  IF to_char(at_time AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')<>at_text
   OR at_time<date_trunc('milliseconds',transaction_timestamp()) OR at_time>clock_timestamp()
   OR (snapshot->'contractVersion',draft->'contractVersion',draft->'source',draft->'status',draft->'paymentStatus',quote->'taxIncluded')
     IS DISTINCT FROM ('"commerce.v0"'::jsonb,'"commerce.v0"'::jsonb,'"commerce.order_draft.bff.v0"'::jsonb,'"draft"'::jsonb,'"not_started"'::jsonb,'true'::jsonb)
   OR (draft->'context',draft->'currency',draft->'taxIncluded',draft->'lines',draft->'discounts',payable) IS DISTINCT FROM
     (context,quote->'currency',quote->'taxIncluded',quote->'lines',quote->'discounts',quote->'totalGross')
   OR phase IS DISTINCT FROM p_payload#>'{renewalTerms,phase}'
   OR (CASE WHEN phase='{"applicability":"absent"}' THEN NOT evidence ? 'graduation'
     WHEN phase->>'applicability'='certified' THEN evidence->'graduation'=
      jsonb_build_object('lineBindings',phase->'lineBindings','phaseDigest',phase->'phaseDigest')
       AND jsonb_typeof(phase->'basis')='object' ELSE false END) IS DISTINCT FROM true
   OR jsonb_typeof(draft->'lines') IS DISTINCT FROM 'array' OR jsonb_typeof(draft->'discounts') IS DISTINCT FROM 'array'
   OR jsonb_typeof(original#>'{selection,lines}') IS DISTINCT FROM 'array'
   OR NOT (pg_input_is_valid(acquisition->>'effectiveFrom','timestamptz')
      AND (acquisition->'effectiveTo'='null' OR pg_input_is_valid(acquisition->>'effectiveTo','timestamptz'))) IS TRUE
  THEN EXIT validate; END IF;
  IF (acquisition->>'effectiveFrom')::timestamptz>at_time OR NOT isfinite((acquisition->>'effectiveFrom')::timestamptz)
   OR (acquisition->>'effectiveTo')::timestamptz<=at_time OR NOT coalesce(isfinite((acquisition->>'effectiveTo')::timestamptz),true)
   OR jsonb_typeof(context->'cadenceDays') IS DISTINCT FROM 'number' OR (context->>'cadenceDays')::integer>3660
   OR jsonb_array_length(bindings)<>2 OR jsonb_array_length(draft->'lines')<>2
   OR jsonb_array_length(original#>'{selection,lines}')<>2 OR jsonb_array_length(draft->'discounts')>20
   OR bindings#>'{0,skuId}'=bindings#>'{1,skuId}'
   OR NOT ((bindings#>>'{0,source}',bindings#>>'{1,source}') IN (('fresh','legacy'),('legacy','fresh')))
  THEN EXIT validate; END IF;

  FOREACH field IN ARRAY ARRAY['subtotalGross','discountTotalGross','totalGross','netTotal','taxTotal','shippingGross','shippingDiscountGross'] LOOP
   money:=quote->field;
   IF money IS DISTINCT FROM totals->field THEN EXIT validate; END IF;
   IF money IS NULL AND field IN ('shippingGross','shippingDiscountGross') THEN CONTINUE; END IF;
   IF (jsonb_typeof(money)='object' AND money - ARRAY['currency','amountMinor']='{}'
    AND money->'currency'=to_jsonb(v_currency) AND jsonb_typeof(money->'amountMinor')='number'
    AND money->>'amountMinor' ~ '^(0|[1-9][0-9]{0,15})$') IS DISTINCT FROM true THEN EXIT validate; END IF;
   IF (money->>'amountMinor')::bigint>9007199254740991 THEN EXIT validate; END IF;
  END LOOP;
  total:=(payable->>'amountMinor')::bigint;
  shipping:=coalesce((totals#>>'{shippingGross,amountMinor}')::bigint,0);
  IF total<1 OR shipping>2147483647 THEN EXIT validate; END IF;

  IF current_setting('transaction_isolation')<>'repeatable read' OR current_setting('transaction_read_only')<>'off'
   OR NOT EXISTS (SELECT 1 FROM pg_locks WHERE locktype='advisory' AND granted AND mode='ExclusiveLock' AND pid=pg_backend_pid()
      AND classid=((key_lock>>32)&4294967295)::oid AND objid=(key_lock&4294967295)::oid AND objsubid=1)
   OR (SELECT count(*) FROM pg_locks WHERE pid=pg_backend_pid() AND locktype='relation' AND mode='ShareLock' AND granted
       AND relation IN ('public.identity_privacy_erasures'::regclass,'public.catalog_products'::regclass,
        'public.catalog_skus'::regclass,'public.catalog_publication_heads'::regclass,'public.price_lists'::regclass,
        'public.price_entries'::regclass,'public.subscription_price_policy_revisions'::regclass))<>7
  THEN RAISE EXCEPTION 'catalog_admission_fence_unavailable' USING ERRCODE='55000',
    HINT='Check the native binding, connection/TLS, privileges and migrations.'; END IF;
  IF NOT EXISTS (SELECT 1 FROM public.clients WHERE id=p_client AND to_jsonb(principal_id)=original->'actorRef')
    OR EXISTS (SELECT 1 FROM public.commerce_order_draft_receipts WHERE idempotency_key=p_key)
  THEN EXIT validate; END IF;

  FOR position IN 0..1 LOOP
   line:=draft->'lines'->position; binding:=bindings->position; facts:=line->'catalogFacts';
   IF (binding->'skuCode',binding->'quantity',binding->'mode',binding->'skuId',to_jsonb(at_text),to_jsonb(v_currency))
     IS DISTINCT FROM (line->'sku',line->'quantity',facts->'mode',facts->'skuId',facts->'atTime',facts->'currency')
    OR binding->>'mode'<>'subscription' OR (binding->>'skuCode' ~ '^[A-Za-z0-9._:-]{1,128}$') IS DISTINCT FROM true
    OR (binding->>'quantity')::integer NOT BETWEEN 1 AND 99
    OR NOT pg_input_is_valid(line->>'quantity','integer') IS TRUE
    OR (original#>'{selection,lines}')->position IS DISTINCT FROM jsonb_build_object('sku',line->'sku','quantity',line->'quantity')
    OR (facts->>'version' IN ('catalog_facts_v1','catalog_facts_v2')) IS DISTINCT FROM true
    OR NOT pg_input_is_valid(facts->>'basePriceEntryId','uuid') IS TRUE
    OR EXISTS (SELECT 1 FROM (VALUES (line->'unitPriceGross',facts->'resolvedUnitAmountMinor'),
       (line->'lineSubtotalGross',facts->'resolvedLineAmountMinor')) m(value,observed)
      WHERE (jsonb_typeof(value)='object' AND value-ARRAY['amountMinor','currency']='{}'
       AND value->'currency'=to_jsonb(v_currency) AND jsonb_typeof(value->'amountMinor')='number'
       AND pg_input_is_valid(value->>'amountMinor','integer') AND value->'amountMinor'=observed) IS DISTINCT FROM true)
   THEN EXIT validate; END IF;
   IF (line#>>'{unitPriceGross,amountMinor}')::integer<0 OR (line#>>'{lineSubtotalGross,amountMinor}')::bigint
     <> (line->>'quantity')::bigint*(line#>>'{unitPriceGross,amountMinor}')::integer THEN EXIT validate; END IF;
   subtotal:=subtotal+(line#>>'{lineSubtotalGross,amountMinor}')::integer;
   IF NOT EXISTS (SELECT 1 FROM public.catalog_skus s JOIN public.catalog_products p ON p.id=s.product_id
     WHERE s.id=(binding->>'skuId')::uuid AND s.sku=binding->>'skuCode' AND s.status='active' AND p.status='active'
      AND s.sellable_in_subscription AND (line->>'quantity')::integer>=s.min_order_qty AND s.is_addon=(binding->>'role'='addon'))
   THEN RAISE EXCEPTION 'catalog_admission_line_ineligible' USING ERRCODE='22023',HINT='Use a selection supported on this installation.'; END IF;
   SELECT b.* INTO base FROM public.price_entries b JOIN public.price_lists l ON l.id=b.price_list_id
    WHERE b.id=(facts->>'basePriceEntryId')::uuid AND to_jsonb(b.id)=facts->'basePriceEntryId'
    AND b.variant_id=(binding->>'skuId')::uuid AND b.active
    AND b.mode='one_time' AND b.min_qty=1 AND b.amount_kind='gross' AND to_jsonb(b.unit_price_minor)=facts->'baseUnitAmountMinor'
    AND b.valid_from<=at_time AND (b.valid_to IS NULL OR b.valid_to>at_time) AND l.status='active' AND l.currency=v_currency
    AND l.region_code=original#>>'{contact,country}' AND l.valid_from<=at_time AND (l.valid_to IS NULL OR l.valid_to>at_time);
   IF NOT FOUND OR (list_id IS NOT NULL AND list_id<>base.price_list_id) THEN
    RAISE EXCEPTION 'commerce_order_draft_catalog_price_changed' USING ERRCODE='22023'; END IF;
   list_id:=base.price_list_id;
   IF facts->>'version'='catalog_facts_v2' THEN
    expected_prices:=coalesce(expected_prices,public.catalog_admission_derived_subscription_prices(v_currency,snapshot,draft,at_time));
    IF expected_prices[position+1] IS DISTINCT FROM (line#>>'{unitPriceGross,amountMinor}')::integer THEN
     RAISE EXCEPTION 'commerce_order_draft_catalog_price_changed' USING ERRCODE='22023'; END IF;
   ELSE
    SELECT p.* INTO actual FROM public.price_entries p JOIN public.price_lists l ON l.id=p.price_list_id
     WHERE p.id=CASE WHEN pg_input_is_valid(facts->>'resolvedPriceEntryId','uuid') THEN (facts->>'resolvedPriceEntryId')::uuid END
      AND p.price_list_id=list_id AND p.variant_id=base.variant_id AND p.active AND p.amount_kind='gross' AND p.mode IN ('subscription','any')
      AND p.min_qty<=(line->>'quantity')::integer AND p.valid_from<=at_time AND (p.valid_to IS NULL OR p.valid_to>at_time)
      AND l.status='active' AND l.currency=v_currency AND l.valid_from<=at_time AND (l.valid_to IS NULL OR l.valid_to>at_time)
      AND to_jsonb(p.id)=facts->'resolvedPriceEntryId' AND to_jsonb(p.unit_price_minor)=facts->'resolvedUnitAmountMinor';
    IF NOT FOUND
     OR EXISTS (SELECT 1 FROM public.subscription_price_policy_revisions r WHERE r.price_list_id=list_id
      AND r.channel='D2C' AND r.effective_from<=at_time AND (r.effective_to IS NULL OR r.effective_to>at_time))
    THEN RAISE EXCEPTION 'commerce_order_draft_catalog_price_changed' USING ERRCODE='22023'; END IF;
   END IF;
   IF binding->>'source'='fresh' THEN selected:=binding;
   ELSIF public.catalog_admission_requires_quote_authority(ARRAY[binding->>'skuCode'],evidence#>>'{offer,version}') THEN
    RAISE EXCEPTION 'catalog_admission_line_ineligible' USING ERRCODE='22023',HINT='Use a selection supported on this installation.';
   END IF;
  END LOOP;

  FOR position IN 1..20 LOOP
   page:=public.catalog_offer_memberships_page(evidence#>>'{offer,version}',
    jsonb_strip_nulls(jsonb_build_object('selectedSkuId',selected->'skuId','continuation',cursor_value)),100,'admission_issue');
   IF page->>'kind' IS DISTINCT FROM 'page' THEN
    RAISE EXCEPTION 'catalog_admission_membership_authority_unavailable' USING ERRCODE='22023',
     HINT='Use a selection supported on this installation.'; END IF;
   heads:=heads||coalesce((SELECT jsonb_object_agg(h->>'productId',h) FROM jsonb_array_elements(page#>'{value,consultedHeads}') h),'{}');
   declaring:=coalesce(declaring,(SELECT row FROM jsonb_array_elements(page#>'{value,issues}') row WHERE row->>'kind'='declaring'));
   cursor_value:=page#>'{value,nextCursor}';
   EXIT WHEN cursor_value='null';
  END LOOP;
  IF cursor_value IS DISTINCT FROM 'null'::jsonb OR declaring->'skuRevisionId' IS DISTINCT FROM selected->'skuRevisionId'
   OR (SELECT jsonb_agg(value ORDER BY key COLLATE "C") FROM jsonb_each(heads)) IS DISTINCT FROM evidence->'consultedHeads'
  THEN RAISE EXCEPTION 'catalog_admission_membership_authority_unavailable' USING ERRCODE='22023',
    HINT='Use a selection supported on this installation.'; END IF;
  SELECT jsonb_build_object('schemaVersion',2,'skuId',r.sku_id,'skuCode',r.sku_code,'skuRevisionId',r.id,
    'publicationHead',declaring-ARRAY['kind','productId','skuRevisionId'],'typeRef',p.canonical_state::jsonb#>'{product,type}',
    'definitionDigest',p.canonical_state::jsonb#>'{product,definitionDigest}','optionDigest',r.full_facts::jsonb->'optionDigest',
    'netContent',r.full_facts::jsonb->'netContent') || CASE WHEN r.full_facts::jsonb ? 'demandPolicyRef'
     THEN jsonb_build_object('demandPolicyRef',r.full_facts::jsonb->'demandPolicyRef') ELSE '{}'::jsonb END
  INTO selected_ref FROM public.catalog_sku_revisions r JOIN public.catalog_publications p ON p.id=r.publication_id
   WHERE r.id=(selected->>'skuRevisionId')::uuid;
  acceptance:=jsonb_build_object('schemaVersion',2,'lines',jsonb_build_array(selected_ref),'admission',evidence);
  PERFORM public.catalog_acceptance_assert_v2(acceptance);
  basket:=public.catalog_retained_basket_v2(draft->'lines',true);

  IF EXISTS (SELECT 1 FROM jsonb_array_elements(draft->'discounts') d WHERE (CASE WHEN jsonb_typeof(d)='object' THEN
    d-ARRAY['promotionId','appliesTo','amountOffMinor','reasonCode','code','label','customerSemantic']='{}'
    AND jsonb_typeof(d->'promotionId')='string' AND d->>'promotionId' COLLATE "C" ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$'
    AND d->>'appliesTo' IN ('order_total','shipping') AND jsonb_typeof(d->'amountOffMinor')='number'
    AND d->>'amountOffMinor' ~ '^[1-9][0-9]{0,9}$' AND pg_input_is_valid(d->>'amountOffMinor','integer')
    AND public.catalog_publication_text_valid(d->'reasonCode',120,true) AND (NOT d ? 'code' OR d->'code'='null')
    END) IS DISTINCT FROM true)
   OR EXISTS (SELECT 1 FROM jsonb_array_elements(draft->'discounts') d GROUP BY d->>'promotionId' HAVING count(*)>1)
  THEN EXIT validate; END IF;
  SELECT coalesce(sum(amount_minor) FILTER (WHERE scope='order_total'),0),coalesce(sum(amount_minor) FILTER (WHERE scope='shipping'),0)
   INTO product_discount,shipping_discount FROM (
    SELECT d->>'appliesTo' scope,(d->>'amountOffMinor')::bigint amount_minor FROM jsonb_array_elements(draft->'discounts') d
   ) amounts;
  IF subtotal IS DISTINCT FROM (totals#>>'{subtotalGross,amountMinor}')::bigint
   OR product_discount IS DISTINCT FROM (totals#>>'{discountTotalGross,amountMinor}')::bigint
   OR shipping_discount IS DISTINCT FROM coalesce((totals#>>'{shippingDiscountGross,amountMinor}')::bigint,0)
   OR product_discount>subtotal OR shipping_discount>shipping OR total<>subtotal-product_discount+shipping-shipping_discount
   OR total<>(totals#>>'{netTotal,amountMinor}')::bigint+(totals#>>'{taxTotal,amountMinor}')::bigint
  THEN EXIT validate; END IF;
  FOR discount IN SELECT value FROM jsonb_array_elements(draft->'discounts') ORDER BY value->>'promotionId' COLLATE "C" LOOP
   SELECT * INTO definition FROM public.commerce_promotion_lock_definition(discount->>'promotionId');
   IF definition.promotion_id IS NULL OR NOT definition.active OR definition.definition->>'status' IS DISTINCT FROM 'active'
    OR definition.definition->>'trigger_type' IS DISTINCT FROM 'automatic' OR definition.definition->'eligibility' IS DISTINCT FROM '{}'
    OR definition.definition->>'applies_to_kind' IS DISTINCT FROM 'order_total'
    OR NOT coalesce(definition.definition->'applies_to_payload' IN ('{}','{"cart_mode":"subscription"}'),false)
    OR NOT coalesce(definition.definition->'region_availability' @> jsonb_build_array(original#>'{contact,country}'),false)
    OR definition.definition_fingerprint IS DISTINCT FROM encode(sha256(convert_to(definition.definition::text,'UTF8')),'hex')
    OR definition.definition->>'redemption_limit_global' IS NOT NULL OR definition.definition->>'redemption_limit_per_customer' IS NOT NULL
    OR (definition.definition->>'discount_type'='free_shipping') IS DISTINCT FROM (discount->>'appliesTo'='shipping')
    OR NOT pg_input_is_valid(definition.definition->>'valid_from','timestamptz') IS TRUE
    OR (definition.definition->>'valid_to' IS NOT NULL AND NOT pg_input_is_valid(definition.definition->>'valid_to','timestamptz'))
   THEN RAISE EXCEPTION 'commerce_promotion_definition_not_active' USING ERRCODE='40001'; END IF;
   IF (definition.definition->>'valid_from')::timestamptz>at_time OR NOT isfinite((definition.definition->>'valid_from')::timestamptz)
     OR (definition.definition->>'valid_to')::timestamptz<=at_time OR NOT coalesce(isfinite((definition.definition->>'valid_to')::timestamptz),true)
   THEN RAISE EXCEPTION 'commerce_promotion_definition_not_active' USING ERRCODE='40001'; END IF;
   fingerprints:=fingerprints||jsonb_build_object(definition.promotion_id,definition.definition_fingerprint);
  END LOOP;

  fingerprint:=md5(snapshot::text||'|'||draft::text||'|'||p_client::text);
  order_id:=gen_random_uuid();
  response:=jsonb_build_object('contractVersion','commerce.v0','orderDraft',jsonb_build_object(
   'orderId','order_'||order_id::text,'status','draft','paymentStatus','not_started','idempotencyKey',p_key,'quoteSnapshot',snapshot,'replayed',false));
  -- Only this invocation may issue evidence for its newly allocated order.
  SELECT relowner INTO order_owner FROM pg_class WHERE oid='public.commerce_orders'::regclass;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE oid=order_owner AND rolname=current_user)
   OR to_regclass('pg_temp.catalog_admission_owner_origin_writes') IS NOT NULL
   OR EXISTS (SELECT 1 FROM pg_type WHERE typnamespace=pg_my_temp_schema()
    AND typname='catalog_admission_owner_origin_writes') THEN
   RAISE EXCEPTION 'catalog_acceptance_immutable' USING ERRCODE='55000', CONSTRAINT='catalog_owner_origin',
    HINT='Drop or rename the caller''s temporary relation pg_temp.catalog_admission_owner_origin_writes, or use a fresh session, then retry.';
  END IF;
  CREATE TEMP TABLE pg_temp.catalog_admission_owner_origin_writes (order_id uuid PRIMARY KEY) USING heap ON COMMIT DROP;
  marker_oid:=to_regclass('pg_temp.catalog_admission_owner_origin_writes');
  IF NOT EXISTS (
   SELECT 1 FROM pg_class c JOIN pg_attribute a ON a.attrelid=c.oid
   WHERE c.oid=marker_oid AND c.relnamespace=pg_my_temp_schema() AND c.relkind='r'
    AND c.relpersistence='t' AND c.relowner=order_owner AND c.relnatts=1
    AND a.attnum=1 AND NOT a.attisdropped AND a.attname='order_id' AND a.atttypid='uuid'::regtype
    AND NOT EXISTS (SELECT 1 FROM aclexplode(coalesce(c.relacl,acldefault('r',order_owner))) WHERE grantee<>order_owner)
    AND NOT EXISTS (SELECT 1 FROM aclexplode(a.attacl) WHERE grantee<>order_owner)
  ) THEN
   RAISE EXCEPTION 'catalog_acceptance_immutable' USING ERRCODE='55000', CONSTRAINT='catalog_owner_origin',
    HINT='The marker inherited a grant from the order owner''s default privileges. Inspect pg_default_acl and use ALTER DEFAULT PRIVILEGES to revoke the order owner''s default table grants to other roles that apply to temporary tables, then retry.';
  END IF;
  INSERT INTO pg_temp.catalog_admission_owner_origin_writes VALUES (order_id);
  INSERT INTO public.commerce_orders(id,client_id,status,currency_code,total_amount_minor,created_at,updated_at,
   catalog_acceptance,catalog_basket,catalog_receipt_key,metadata)
  VALUES(order_id,p_client,'pending_payment',v_currency,total,at_time,at_time,acceptance,basket,p_key,jsonb_build_object(
   'paymentStatus','not_started','quoteSnapshot',snapshot,'orderDraftSnapshot',draft,
   'catalogAdmissionSubmit',submit-ARRAY['reviewedPayable','ownerQuoteDigest'],
   'catalogAdmissionOwnerOrigin',jsonb_build_object('schemaVersion',1,'orderId',order_id,'receiptKey',p_key,
    'nativeFingerprint',fingerprint,'ownerQuoteDigest',evidence->'quoteDigest')));
  INSERT INTO public.commerce_order_items(order_id,sku_id,line_ordinal,quantity,unit_amount_minor,line_amount_minor,created_at,
   source_line_ordinal,catalog_unit_amount_minor,catalog_line_amount_minor,promotion_discount_allocated_minor,promotion_allocation_fingerprint)
  SELECT order_id,c.sku_id,c.line_ordinal,c.quantity,c.unit_amount_minor,c.line_amount_minor,at_time,
   c.source_line_ordinal,c.catalog_unit_amount_minor,c.catalog_line_amount_minor,c.promotion_discount_allocated_minor,c.promotion_allocation_fingerprint
  FROM public.catalog_admission_governed_companions(draft,bindings) c WHERE c.line_ordinal IS NOT NULL ORDER BY c.line_ordinal;
  WITH adjustments AS (
   INSERT INTO public.commerce_order_adjustments(order_id,kind,scope,amount_minor,promotion_id,definition_fingerprint,created_at)
   SELECT order_id,c.kind,c.scope,c.amount_minor,c.promotion_id,fingerprints->>c.promotion_id,at_time
   FROM public.catalog_admission_governed_companions(draft,bindings) c WHERE c.kind IS NOT NULL RETURNING *
  ), claims AS (
   INSERT INTO public.commerce_promotion_claims(promotion_id,definition_fingerprint,adjustment_id,order_id,client_id,amount_off_minor,
    reserved_at,expires_at,updated_at)
   SELECT a.promotion_id,a.definition_fingerprint,a.id,a.order_id,p_client,a.amount_minor,at_time,
    at_time+make_interval(hours=>public.promotion_claim_hold_hours_read()),at_time FROM adjustments a WHERE a.promotion_id IS NOT NULL
   RETURNING id
  )
  INSERT INTO public.commerce_promotion_claim_events(claim_id,event_key,transition,occurred_at)
   SELECT id,'reserved:'||order_id::text,'reserved',at_time FROM claims;
  INSERT INTO public.outbox_events(aggregate_type,aggregate_id,event_type,idempotency_key,payload,metadata,created_at,available_at)
  VALUES('commerce_order',order_id,'commerce.order_draft.created',p_key,jsonb_build_object(
   'orderId','order_'||order_id::text,'orderUuid',order_id,'quoteSnapshot',snapshot,'orderDraftSnapshot',draft),
   jsonb_build_object('boundary','catalog_admission_write_governed_draft'),at_time,at_time);
  INSERT INTO public.commerce_order_draft_receipts(idempotency_key,request_fingerprint,order_id,response_payload,created_at)
  VALUES(p_key,fingerprint,order_id,response,at_time);
  DROP TABLE pg_temp.catalog_admission_owner_origin_writes;
  PERFORM public.catalog_order_acceptance_final(order_id);
  RETURN response;
 END validate;
 RAISE EXCEPTION 'catalog_admission_evidence_binding_mismatch' USING ERRCODE='22023',
  HINT='Recover the original purchase evidence with its owner and replay the original request.';
END;
$$;
