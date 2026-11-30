-- Exclusive pricing evidence for activation and a typed basis refusal for v1 preview.

CREATE OR REPLACE FUNCTION public.catalog_price_setup_preview(
  p_variant_id uuid, p_price_list_id uuid, p_unit_price_minor integer DEFAULT NULL) RETURNS jsonb
    LANGUAGE plpgsql VOLATILE SECURITY DEFINER
    SET search_path = pg_catalog, pg_temp
    AS $$
DECLARE
  v_now timestamptz := statement_timestamp();
  v_sku public.catalog_skus%ROWTYPE;
  v_list public.price_lists%ROWTYPE;
  v_gate_list_id uuid;
  v_current public.price_entries%ROWTYPE;
  v_current_count integer;
  v_pending_count integer;
  v_history_count integer;
  v_policy_count integer;
  v_policy public.subscription_price_policy_revisions%ROWTYPE;
  v_stored_count integer;
  v_stored_minor integer;
  v_subscription jsonb;
  v_readiness jsonb;
  v_proposed jsonb;
  v_result jsonb;
BEGIN
  PERFORM public.catalog_price_setup_require_human_admin();
  IF p_unit_price_minor IS NOT NULL AND p_unit_price_minor < 1 THEN
    RETURN jsonb_build_object('outcome', 'validation_issue', 'reason', 'unit_price_invalid');
  END IF;
  SELECT * INTO v_sku FROM public.catalog_skus WHERE id = p_variant_id;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('outcome', 'validation_issue', 'reason', 'sku_not_found');
  END IF;
  SELECT * INTO v_list FROM public.price_lists WHERE id = p_price_list_id;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('outcome', 'validation_issue', 'reason', 'price_list_not_found');
  END IF;

  IF v_list.amount_basis = 'tax_exclusive' THEN
    IF p_unit_price_minor IS NOT NULL THEN
      IF v_sku.status = 'archived' THEN
        RETURN jsonb_build_object('outcome', 'validation_issue', 'reason', 'sku_archived');
      ELSIF v_list.status <> 'active' OR v_list.region_code <> public.catalog_price_setup_region_code()
        OR v_list.currency <> public.catalog_price_setup_settlement_currency()
        OR v_list.valid_from > v_now OR (v_list.valid_to IS NOT NULL AND v_list.valid_to <= v_now) THEN
        RETURN jsonb_build_object('outcome', 'validation_issue', 'reason', 'price_list_not_active');
      END IF;
    END IF;
    RETURN jsonb_build_object('outcome', 'validation_issue', 'reason', 'catalog_price_setup_basis_mismatch');
  END IF;

  -- The list the readiness gate reads.
  SELECT id INTO v_gate_list_id FROM public.price_lists
  WHERE region_code = public.catalog_price_setup_region_code()
    AND currency = public.catalog_price_setup_settlement_currency() AND status = 'active'
    AND valid_from <= v_now AND (valid_to IS NULL OR valid_to > v_now)
  ORDER BY created_at DESC, id DESC LIMIT 1;

  -- The SKU's open one-time rows at minimum quantity one on this list: effective
  -- ones, and ones starting now or later, which apply refuses to overtake.
  SELECT count(*) FILTER (WHERE entry.valid_from <= v_now),
    count(*) FILTER (WHERE entry.valid_from >= v_now)
  INTO v_current_count, v_pending_count
  FROM public.price_entries entry
  WHERE entry.price_list_id = v_list.id AND entry.variant_id = v_sku.id
    AND entry.mode = 'one_time' AND entry.min_qty = 1 AND entry.active = true
    AND (entry.valid_to IS NULL OR entry.valid_to > v_now);
  IF v_current_count = 1 THEN
    SELECT * INTO v_current FROM public.price_entries entry
    WHERE entry.price_list_id = v_list.id AND entry.variant_id = v_sku.id
      AND entry.mode = 'one_time' AND entry.min_qty = 1 AND entry.active = true
      AND entry.valid_from <= v_now AND (entry.valid_to IS NULL OR entry.valid_to > v_now);
  END IF;

  -- The subscription price as the runtime authority resolves it on this list:
  -- derived once the list has D2C policy history, stored as its own row before.
  SELECT count(*), count(*) FILTER (WHERE policy.effective_from <= v_now
      AND (policy.effective_to IS NULL OR policy.effective_to > v_now))
  INTO v_history_count, v_policy_count
  FROM public.subscription_price_policy_revisions policy
  WHERE policy.price_list_id = v_list.id AND policy.region_code = v_list.region_code
    AND policy.currency = v_list.currency AND policy.channel = 'D2C';
  IF v_history_count > 0 AND v_policy_count = 1 THEN
    SELECT * INTO v_policy FROM public.subscription_price_policy_revisions policy
    WHERE policy.price_list_id = v_list.id AND policy.region_code = v_list.region_code
      AND policy.currency = v_list.currency AND policy.channel = 'D2C'
      AND policy.effective_from <= v_now
      AND (policy.effective_to IS NULL OR policy.effective_to > v_now);
    v_subscription := jsonb_build_object('kind', 'derived', 'revisionId', v_policy.id,
      'discountBps', v_policy.discount_bps,
      'roundingQuantumMinor', v_policy.rounding_quantum_minor,
      'derivedUnitPriceMinor',
        ((v_current.unit_price_minor::bigint * (10000 - v_policy.discount_bps)) / 10000
          / v_policy.rounding_quantum_minor) * v_policy.rounding_quantum_minor);
  ELSIF v_history_count > 0 THEN
    v_subscription := jsonb_build_object('kind', 'unresolved', 'reason',
      CASE WHEN v_policy_count = 0 THEN 'subscription_policy_not_effective'
        ELSE 'subscription_policy_ambiguous' END);
  ELSE
    SELECT count(*), min(entry.unit_price_minor) INTO v_stored_count, v_stored_minor
    FROM public.price_entries entry
    WHERE entry.price_list_id = v_list.id AND entry.variant_id = v_sku.id
      AND entry.mode = 'subscription' AND entry.min_qty = 1 AND entry.active = true
      AND entry.valid_from <= v_now AND (entry.valid_to IS NULL OR entry.valid_to > v_now);
    v_subscription := CASE WHEN v_stored_count = 1
      THEN jsonb_build_object('kind', 'stored', 'unitPriceMinor', v_stored_minor)
      ELSE jsonb_build_object('kind', 'unresolved', 'reason',
        CASE WHEN v_stored_count = 0 THEN 'subscription_price_not_found'
          ELSE 'subscription_price_ambiguous' END)
    END;
  END IF;

  v_readiness := public.commerce_offer_policy_v2_readiness();

  IF p_unit_price_minor IS NOT NULL THEN
    -- Refuse what apply would refuse for this target and state.
    IF v_sku.status = 'archived' THEN
      RETURN jsonb_build_object('outcome', 'validation_issue', 'reason', 'sku_archived');
    ELSIF v_list.status <> 'active' OR v_list.region_code <> public.catalog_price_setup_region_code()
      OR v_list.currency <> public.catalog_price_setup_settlement_currency()
      OR v_list.valid_from > v_now OR (v_list.valid_to IS NOT NULL AND v_list.valid_to <= v_now) THEN
      RETURN jsonb_build_object('outcome', 'validation_issue', 'reason', 'price_list_not_active');
    ELSIF v_current_count > 1 THEN
      RETURN jsonb_build_object('outcome', 'validation_issue', 'reason', 'base_price_ambiguous');
    ELSIF v_pending_count > 0 THEN
      RETURN jsonb_build_object('outcome', 'conflict', 'reason', 'expected_state_mismatch');
    END IF;
    -- Perform apply's write, read the gate, then roll the write back.
    BEGIN
      UPDATE public.price_entries SET active = false, valid_to = v_now, updated_at = v_now
      WHERE id = v_current.id;
      INSERT INTO public.price_entries (price_list_id, variant_id, mode, min_qty,
        unit_price_minor, amount_kind, active, valid_from)
      VALUES (v_list.id, v_sku.id, 'one_time', 1, p_unit_price_minor, 'gross', true, v_now);
      v_proposed := public.commerce_offer_policy_v2_readiness();
      RAISE EXCEPTION 'catalog_price_setup_preview_rolled_back';
    EXCEPTION WHEN raise_exception THEN
      IF SQLERRM <> 'catalog_price_setup_preview_rolled_back' THEN
        RAISE;
      END IF;
    END;
  END IF;

  v_result := jsonb_build_object(
    'outcome', 'preview',
    'variantId', v_sku.id,
    'priceListId', v_list.id,
    'inGate', v_sku.status = 'active' AND v_sku.is_addon = false
      AND (v_sku.sellable_standalone OR v_sku.sellable_in_subscription)
      AND v_list.id IS NOT DISTINCT FROM v_gate_list_id,
    'current', CASE WHEN v_current.id IS NULL THEN NULL ELSE jsonb_build_object(
      'entryId', v_current.id, 'unitPriceMinor', v_current.unit_price_minor,
      'validFrom', v_current.valid_from) END,
    'currentCount', v_current_count,
    'subscription', v_subscription,
    'readiness', jsonb_build_object(
      'ready', v_readiness->'ready', 'reasons', v_readiness->'reasons'));
  IF p_unit_price_minor IS NOT NULL THEN
    v_result := v_result || jsonb_build_object('proposed', jsonb_build_object(
      'unitPriceMinor', p_unit_price_minor,
      'readiness', jsonb_build_object(
        'ready', v_proposed->'ready', 'reasons', v_proposed->'reasons')));
  END IF;
  RETURN v_result;
END;
$$;

CREATE OR REPLACE FUNCTION public.catalog_publication_price_reasons(p_skus uuid[],p_at timestamptz) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
DECLARE settlement_region text; settlement_currency text; list_id uuid; lists bigint; history bigint; policies bigint;
 basis text; verdict jsonb;
 well_formed boolean; discount integer; quantum integer; result jsonb;
BEGIN
 -- A value-returning projection of the keys and grammar owned by the native settlement readers.
 SELECT max(value_text) FILTER (WHERE key='settlement_region'),max(value_text) FILTER (WHERE key='settlement_currency')
 INTO settlement_region,settlement_currency FROM public.commerce_settings WHERE key IN ('settlement_region','settlement_currency');
 IF p_at IS NULL OR settlement_region IS NULL OR settlement_region !~ '^[A-Z]{2}$'
  OR settlement_currency IS NULL OR settlement_currency !~ '^[A-Z]{3}$' THEN
  RETURN '{"kind":"refusal","reason":"inconsistent_evidence","detail":"catalog_price_setup_settlement_context_unverified"}';
 END IF;
 SELECT count(*),(array_agg(l.id ORDER BY l.created_at DESC,l.id DESC))[1],
  (array_agg(l.amount_basis ORDER BY l.created_at DESC,l.id DESC))[1] INTO lists,list_id,basis FROM public.price_lists l
 WHERE l.region_code=settlement_region AND l.currency=settlement_currency AND l.status='active'
  AND l.valid_from<=p_at AND (l.valid_to IS NULL OR l.valid_to>p_at);
 IF lists>1 THEN RETURN '{"kind":"refusal","reason":"inconsistent_evidence","detail":"active_price_list_ambiguous"}'; END IF;
 IF basis='tax_exclusive' THEN
  -- The snapshot certifies the live rows before requesting price evidence.
  SELECT jsonb_agg(jsonb_build_object('skuId',s.id,
    'requiredModes',CASE WHEN s.sellable_in_subscription THEN '["one_time","subscription"]'::jsonb ELSE '["one_time"]'::jsonb END,
    'skuFacts',jsonb_build_object('status',s.status,'isAddon',s.is_addon,
      'sellableStandalone',s.sellable_standalone,'sellableInSubscription',s.sellable_in_subscription)) ORDER BY s.id)
  INTO result FROM public.catalog_skus s WHERE s.id=ANY(p_skus);
  verdict := public.catalog_publication_target_price_verdict(result,p_at);
  SELECT jsonb_agg(jsonb_build_object('skuId',v->'skuId','reasons',
    CASE WHEN v->>'reason' IS NULL THEN '[]'::jsonb ELSE jsonb_build_array(v->'reason') END) ORDER BY position)
  INTO result FROM jsonb_array_elements(verdict->'targets') WITH ORDINALITY AS t(v,position);
  RETURN jsonb_build_object('priceContext',verdict-'targets','items',result);
 END IF;
 -- History has no time filter. A closed open-ended revision keeps its actual end and hashes its original null end.
 SELECT count(*),count(*) FILTER (WHERE w.effective),coalesce(bool_and(p.rounding_rule='FLOOR_TO_QUANTUM'
   AND p.rounding_quantum_minor>0 AND p.discount_bps BETWEEN 0 AND 10000
   AND p.digest=public.catalog_price_setup_policy_digest(p.id,p.revision_no,p.price_list_id,p.region_code,p.currency,p.channel,
    p.effective_from,CASE WHEN p.closed_from_open THEN NULL ELSE p.effective_to END,p.discount_bps,p.rounding_quantum_minor,p.rounding_rule))
  FILTER (WHERE w.effective),false),min(p.discount_bps) FILTER (WHERE w.effective),min(p.rounding_quantum_minor) FILTER (WHERE w.effective)
 INTO history,policies,well_formed,discount,quantum
 FROM public.subscription_price_policy_revisions p
 CROSS JOIN LATERAL (SELECT p.effective_from<=p_at AND (p.effective_to IS NULL OR p.effective_to>p_at) AS effective) w
 WHERE p.price_list_id=list_id AND p.region_code=settlement_region AND p.currency=settlement_currency AND p.channel='D2C';
 -- One result per requested SKU, keyed and ordered by its ID.
 SELECT coalesce(jsonb_agg(jsonb_build_object('skuId',s.id,'reasons',
   CASE WHEN coalesce(e.base_entries=1 AND e.base_valid=1 AND ((history=0 AND e.subscription_entries=1 AND e.subscription_valid=1)
     OR (history>0 AND policies=1 AND well_formed AND e.subscription_entries=0
      AND CASE WHEN quantum>0 THEN e.base_minor::bigint*(10000-discount)/10000/quantum*quantum END>0)),false)
    THEN '[]'::jsonb ELSE '["price_readiness_missing"]'::jsonb END
   || CASE WHEN e.shape_invalid THEN '["price_shape_invalid"]'::jsonb ELSE '[]'::jsonb END) ORDER BY s.id),'[]'::jsonb) INTO result
 FROM unnest(p_skus) AS s(id) CROSS JOIN LATERAL (
  SELECT count(*) FILTER (WHERE x.mode='one_time' AND x.min_qty=1) AS base_entries,
   count(*) FILTER (WHERE x.mode='one_time' AND x.min_qty=1 AND x.amount_kind='gross' AND x.unit_price_minor>0) AS base_valid,
   min(x.unit_price_minor) FILTER (WHERE x.mode='one_time' AND x.min_qty=1) AS base_minor,
   count(*) FILTER (WHERE x.mode='subscription') AS subscription_entries,
   count(*) FILTER (WHERE x.mode='subscription' AND x.min_qty=1 AND x.amount_kind='gross' AND x.unit_price_minor>0) AS subscription_valid,
   coalesce(bool_or(x.mode='any' OR x.amount_kind<>'gross' OR x.min_qty<>1),false) AS shape_invalid
  FROM public.price_entries x WHERE x.price_list_id=list_id AND x.variant_id=s.id AND x.active
   AND x.valid_from<=p_at AND (x.valid_to IS NULL OR x.valid_to>p_at) AND x.mode IN ('one_time','subscription','any')
 ) e;
 RETURN result;
END;
$$;

CREATE OR REPLACE FUNCTION public.catalog_publication_readiness_snapshot(p_codes text[],p_expected text,p_at timestamptz) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
DECLARE authority jsonb := public.catalog_publication_read_head(); failed jsonb; subjects jsonb; prices jsonb := '[]'; items jsonb; price_context jsonb;
 invalid CONSTANT jsonb := '{"kind":"refusal","reason":"inconsistent_evidence"}';
BEGIN
 IF authority->>'kind'='refusal' THEN RETURN authority; END IF;
 IF authority->>'kind'='legacy' THEN RETURN '{"kind":"refusal","reason":"legacy"}'; END IF;
 IF authority->>'headDigest' IS DISTINCT FROM p_expected THEN RETURN '{"kind":"refusal","reason":"head_moved"}'; END IF;
 -- The head reader authenticated every current manifest in this snapshot. A code is absent only when every
 -- sealed revision is certified and neither a sealed claim nor a governed live SKU has that exact code.
 WITH requested AS MATERIALIZED (
  SELECT code,position FROM unnest(p_codes) WITH ORDINALITY AS input(code,position)
 ), roster AS MATERIALIZED (
  SELECT h.product_id,(r->>'skuId')::uuid AS sku_id,public.catalog_publication_read_sku_revision(h.product_id,r)->>'code' AS code
  FROM public.catalog_publication_heads h JOIN public.catalog_publications p ON (p.product_id,p.id)=(h.product_id,h.publication_id)
  CROSS JOIN LATERAL jsonb_array_elements(p.canonical_state::jsonb->'skus') r
 ), claims AS MATERIALIZED (
  SELECT q.position,q.code,ro.product_id,ro.sku_id,count(ro.sku_id) OVER (PARTITION BY q.position) AS copies
  FROM requested q LEFT JOIN roster ro ON ro.code COLLATE "C"=q.code COLLATE "C"
 ), selected AS MATERIALIZED (
  SELECT c.*,CASE WHEN c.sku_id IS NOT NULL THEN public.catalog_publication_selected_evidence(c.product_id,c.sku_id) END AS e FROM claims c
 )
 SELECT CASE WHEN EXISTS (SELECT 1 FROM roster WHERE code IS NULL) OR EXISTS (SELECT 1 FROM claims WHERE copies>1)
   OR EXISTS (SELECT 1 FROM requested q JOIN public.catalog_skus s ON s.sku COLLATE "C"=q.code COLLATE "C"
    JOIN public.catalog_publication_heads h ON h.product_id=s.product_id
    WHERE NOT EXISTS (SELECT 1 FROM claims c WHERE (c.position,c.product_id,c.sku_id)=(q.position,s.product_id,s.id)))
  THEN invalid ELSE (SELECT coalesce(e,invalid)
   FROM selected WHERE sku_id IS NOT NULL AND e->>'kind' IS DISTINCT FROM 'evidence'
   ORDER BY position LIMIT 1) END,
  (SELECT jsonb_agg(jsonb_build_object('skuCode',code,'productId',product_id,'skuId',sku_id,'evidence',e-'kind') ORDER BY position) FROM selected)
 INTO failed,subjects;
 IF failed IS NOT NULL THEN RETURN failed; END IF;
 -- Use the same full product and SKU roster comparison as the current-publication reader.
 BEGIN
  IF EXISTS (
   WITH selected_manifests AS MATERIALIZED (
    SELECT h.product_id,p.canonical_state::jsonb AS body
    FROM (SELECT DISTINCT (s->>'productId')::uuid AS id FROM jsonb_array_elements(subjects) s WHERE s->>'skuId' IS NOT NULL) selected_product
    JOIN public.catalog_publication_heads h ON h.product_id=selected_product.id
    JOIN public.catalog_publications p ON (p.product_id,p.id,p.revision)=(h.product_id,h.publication_id,h.revision)
   )
   SELECT 1 FROM selected_manifests m
   WHERE public.catalog_publication_live_matches(m.product_id,m.body->'product',m.body->'skus') IS DISTINCT FROM true
  ) THEN RETURN invalid || '{"detail":"catalog_publication_live_drift"}'::jsonb; END IF;
 EXCEPTION WHEN invalid_text_representation OR invalid_parameter_value OR numeric_value_out_of_range THEN
  RETURN invalid;
 END;
 -- An all-absent batch reads no settlement or price rows.
 IF EXISTS (SELECT 1 FROM jsonb_array_elements(subjects) s WHERE jsonb_typeof(s->'skuId')='string') THEN
  prices := public.catalog_publication_price_reasons(ARRAY(SELECT (s->>'skuId')::uuid FROM jsonb_array_elements(subjects) s
   WHERE jsonb_typeof(s->'skuId')='string'),p_at);
  IF prices ? 'priceContext' THEN
   price_context := prices->'priceContext';
   prices := prices->'items';
  ELSIF jsonb_typeof(prices) IS DISTINCT FROM 'array' THEN RETURN prices; END IF;
 END IF;
 SELECT CASE WHEN bool_and(jsonb_typeof(s->'skuId')<>'string' OR price.copies=1) THEN jsonb_agg(jsonb_build_object(
   'skuCode',s->'skuCode','evidence',s->'evidence','priceReasons',coalesce(price.reasons,'[]'::jsonb),'primaryPresent',
   CASE WHEN jsonb_typeof(s->'skuId')='string' THEN EXISTS (SELECT 1 FROM public.catalog_skus k WHERE k.product_id=(s->>'productId')::uuid
    AND k.id::text=s #>> '{evidence,product,primarySkuId}' AND k.status<>'archived'
    AND (s #> '{evidence,product,schemaVersion}' IS DISTINCT FROM '3'::jsonb OR (
      k.publication_facts->>'lifecycleState'='active'
      AND (k.sellable_standalone OR k.sellable_in_subscription)))) END)
   || CASE WHEN price_context IS NOT NULL AND jsonb_typeof(s->'skuId')='string' THEN
    jsonb_build_object('taxClassKey',(SELECT c.key FROM public.catalog_type_versions t
     JOIN public.catalog_tax_classes c ON c.key=t.definition->>'taxClass' AND c.status='active'
     WHERE t.type_key=s #>> '{evidence,product,type,key}' AND t.version=(s #>> '{evidence,product,type,version}')::integer
      AND public.catalog_publication_text_valid(t.definition->'taxClass',120,false)))
   ELSE '{}'::jsonb END ORDER BY x.position) END INTO items
 FROM jsonb_array_elements(subjects) WITH ORDINALITY AS x(s,position)
 LEFT JOIN LATERAL (SELECT count(*) AS copies,(array_agg(r->'reasons'))[1] AS reasons
  FROM jsonb_array_elements(prices) r WHERE r->'skuId'=s->'skuId') price ON true;
 IF items IS NULL THEN RETURN invalid; END IF;
 RETURN jsonb_build_object('kind','batch','value',jsonb_build_object('protocol','governed','headDigest',authority->'headDigest','items',items)
  || CASE WHEN price_context IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('priceContext',price_context) END);
END;
$$;
