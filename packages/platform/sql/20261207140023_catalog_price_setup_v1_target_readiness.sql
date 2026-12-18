-- Reuse the legacy gross price shape to detect a newly unready v1 target.

CREATE FUNCTION public.catalog_legacy_gross_price_reasons(
  p_skus uuid[], list_id uuid, settlement_region text, settlement_currency text, p_at timestamptz) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
DECLARE history bigint; policies bigint; well_formed boolean; discount integer; quantum integer; result jsonb;
BEGIN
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
REVOKE ALL ON FUNCTION public.catalog_legacy_gross_price_reasons(uuid[],uuid,text,text,timestamptz) FROM PUBLIC;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='anon') THEN
  EXECUTE 'REVOKE ALL ON FUNCTION public.catalog_legacy_gross_price_reasons(uuid[],uuid,text,text,timestamptz) FROM anon';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='authenticated') THEN
  EXECUTE 'REVOKE ALL ON FUNCTION public.catalog_legacy_gross_price_reasons(uuid[],uuid,text,text,timestamptz) FROM authenticated';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='service_role') THEN
  EXECUTE 'REVOKE ALL ON FUNCTION public.catalog_legacy_gross_price_reasons(uuid[],uuid,text,text,timestamptz) FROM service_role';
END IF; END; $$;

CREATE OR REPLACE FUNCTION public.catalog_publication_price_reasons(p_skus uuid[],p_at timestamptz) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
DECLARE settlement_region text; settlement_currency text; list_id uuid; lists bigint;
 basis text; verdict jsonb; result jsonb;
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
 RETURN public.catalog_legacy_gross_price_reasons(p_skus,list_id,settlement_region,settlement_currency,p_at);
END;
$$;

CREATE OR REPLACE FUNCTION public.catalog_price_setup_mutate_claimed(p_claim jsonb, p_at timestamptz, p_publication jsonb) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_now timestamptz := p_at;
  v_actor uuid;
  v_is_v2 boolean;
  v_basis text;
  v_kind text;
  v_verdict jsonb;
  v_command jsonb;
  v_saved public.catalog_price_setup_receipts%ROWTYPE;
  v_key text;
  v_variant_id uuid;
  v_list_id uuid;
  v_unit_price_minor integer;
  v_expected_entry_id uuid;
  v_expected_unit_price_minor integer;
  v_sku public.catalog_skus%ROWTYPE;
  v_list public.price_lists%ROWTYPE;
  v_refusal text;
  v_current public.price_entries%ROWTYPE;
  v_current_count integer;
  v_pending_count integer;
  v_entry_id uuid;
  v_before jsonb;
  v_legacy_target_ready boolean := false;
  v_after jsonb;
  v_added jsonb;
  v_response jsonb;
BEGIN
  v_actor := auth.uid();
  v_command := (p_claim->>'canonicalCommand')::jsonb;
  v_is_v2 := v_command->'schemaVersion' = '2'::jsonb;
  v_kind := v_command->>'amountKind';
  v_key := v_command->>'commandKey';
  v_variant_id := (v_command->>'variantId')::uuid;
  v_list_id := (v_command->>'priceListId')::uuid;
  v_unit_price_minor := (v_command->>'unitPriceMinor')::integer;
  v_expected_entry_id := (v_command #>> '{expected,entryId}')::uuid;
  v_expected_unit_price_minor := (v_command #>> '{expected,unitPriceMinor}')::integer;
  SELECT * INTO v_saved FROM public.catalog_price_setup_receipts
  WHERE scope = 'catalog.price_setup.base' AND idempotency_key = v_key;
  IF NOT FOUND OR v_actor IS NULL OR v_saved.status <> 'in_progress'
    OR v_saved.metadata IS DISTINCT FROM jsonb_build_object('actorId', v_actor, 'variantId', v_variant_id, 'priceListId', v_list_id)
    OR v_saved.request_fingerprint IS DISTINCT FROM p_claim->>'fingerprint'
    OR v_saved.request_fingerprint IS DISTINCT FROM encode(sha256(convert_to(p_claim->>'canonicalCommand', 'UTF8')), 'hex') THEN
    RAISE EXCEPTION 'catalog_price_setup_claim_mismatch' USING ERRCODE = '55000';
  END IF;

  IF p_publication IS NOT NULL THEN
    -- The publication decision already holds the whole-plan price fence.
    v_basis := v_command->>'expectedListAmountBasis';
    IF p_publication #>> '{previous,entryId}' IS NOT NULL THEN
      SELECT * INTO STRICT v_current FROM public.price_entries WHERE id=(p_publication #>> '{previous,entryId}')::uuid;
    END IF;
  ELSE
    IF v_is_v2 AND p_at IS NULL THEN
      PERFORM public.catalog_price_setup_lock_context(v_list_id, v_variant_id);
      LOCK TABLE public.commerce_settings, public.price_lists, public.subscription_price_policy_revisions IN SHARE MODE NOWAIT;
      LOCK TABLE public.price_entries IN SHARE ROW EXCLUSIVE MODE NOWAIT;
      PERFORM 1 FROM public.price_entries
        WHERE price_list_id=v_list_id AND variant_id=v_variant_id ORDER BY id FOR NO KEY UPDATE NOWAIT;
      v_now := clock_timestamp();
    END IF;

    -- 5. The target: a SKU that is not archived, and the active list of the
    -- settlement region and currency.
    SELECT * INTO v_sku FROM public.catalog_skus WHERE id = v_variant_id;
    SELECT * INTO v_list FROM public.price_lists WHERE id = v_list_id;
    v_refusal := CASE
      WHEN v_sku.id IS NULL THEN 'sku_not_found'
      WHEN v_sku.status = 'archived' THEN 'sku_archived'
      WHEN v_list.id IS NULL THEN 'price_list_not_found'
      WHEN v_list.status <> 'active' OR v_list.region_code <> public.catalog_price_setup_region_code()
        OR v_list.currency <> public.catalog_price_setup_settlement_currency()
        OR v_list.valid_from > v_now OR (v_list.valid_to IS NOT NULL AND v_list.valid_to <= v_now)
        THEN 'price_list_not_active'
    END;

    IF v_refusal IS NULL AND v_is_v2 THEN
      v_verdict := public.catalog_publication_decide_prices_v2(NULL,NULL,NULL,NULL,
        jsonb_build_object('lane','immediate','operation',v_command,'sku',to_jsonb(v_sku)),v_now);
      v_refusal := v_verdict->>'reason';
      v_basis := v_verdict->>'amountBasis';
    ELSIF v_refusal IS NULL THEN
      -- 6. One command at a time for this list and SKU, and a row lock against
      -- other writers of its open base rows.
      PERFORM public.catalog_price_setup_lock_context(v_list_id, v_variant_id);
      SELECT amount_basis INTO v_basis FROM public.price_lists WHERE id=v_list_id FOR SHARE;
      IF v_basis = 'tax_exclusive' THEN
        v_refusal := 'catalog_price_setup_basis_mismatch';
      ELSE
        PERFORM 1 FROM public.price_entries entry
        WHERE entry.price_list_id = v_list_id AND entry.variant_id = v_variant_id
          AND entry.mode = 'one_time' AND entry.min_qty = 1 AND entry.active = true
          AND (entry.valid_to IS NULL OR entry.valid_to > v_now)
        FOR NO KEY UPDATE;

        -- 7. The state: at most one effective base, and none starting now or later.
        SELECT count(*) FILTER (WHERE entry.valid_from <= v_now),
          count(*) FILTER (WHERE entry.valid_from >= v_now)
        INTO v_current_count, v_pending_count
        FROM public.price_entries entry
        WHERE entry.price_list_id = v_list_id AND entry.variant_id = v_variant_id
          AND entry.mode = 'one_time' AND entry.min_qty = 1 AND entry.active = true
          AND (entry.valid_to IS NULL OR entry.valid_to > v_now);
        IF v_current_count > 1 THEN
          v_refusal := 'base_price_ambiguous';
        END IF;
      END IF;
    END IF;

    IF v_refusal IS NOT NULL THEN
      DELETE FROM public.catalog_price_setup_receipts
      WHERE scope = 'catalog.price_setup.base' AND idempotency_key = v_key;
      RETURN jsonb_build_object('outcome', CASE WHEN v_refusal='expected_state_mismatch' THEN 'conflict'
        ELSE 'validation_issue' END, 'reason', v_refusal);
    END IF;

    SELECT * INTO v_current FROM public.price_entries entry
    WHERE entry.price_list_id = v_list_id AND entry.variant_id = v_variant_id
      AND entry.mode = 'one_time' AND entry.min_qty = 1 AND entry.active = true
      AND entry.valid_from <= v_now AND (entry.valid_to IS NULL OR entry.valid_to > v_now);
    IF NOT v_is_v2 AND (v_pending_count > 0
      OR v_current.id IS DISTINCT FROM v_expected_entry_id
      OR v_current.unit_price_minor IS DISTINCT FROM v_expected_unit_price_minor) THEN
      RAISE EXCEPTION 'catalog_price_setup_expected_state_mismatch' USING ERRCODE = '40001';
    END IF;

    -- 8. The readiness verdict before the write.
    v_before := public.commerce_offer_policy_v2_readiness();
    IF NOT v_is_v2 AND (v_before->'reasons') ? 'catalog_1490_legacy_1340_invalid'
      AND v_sku.status = 'active' AND NOT v_sku.is_addon
      AND (v_sku.sellable_standalone OR v_sku.sellable_in_subscription)
      AND v_list_id = (
        SELECT id FROM public.price_lists
        WHERE region_code = v_list.region_code AND currency = v_list.currency AND status = 'active'
          AND valid_from <= v_now AND (valid_to IS NULL OR valid_to > v_now)
        ORDER BY created_at DESC, id DESC LIMIT 1
      ) THEN
      v_legacy_target_ready := public.catalog_legacy_gross_price_reasons(
        ARRAY[v_variant_id], v_list_id, v_list.region_code, v_list.currency, v_now
      ) #> '{0,reasons}' = '[]'::jsonb;
    END IF;

  END IF;

  -- 9. Close the current base and insert its replacement at the same instant.
  IF v_current.id IS NOT NULL THEN
    UPDATE public.price_entries SET active = false, valid_to = v_now, updated_at = v_now
    WHERE id = v_current.id;
  END IF;
  INSERT INTO public.price_entries (price_list_id, variant_id, mode, min_qty,
    unit_price_minor, amount_kind, active, valid_from)
  VALUES (v_list_id, v_variant_id, 'one_time', 1, v_unit_price_minor, v_kind, true, v_now)
  RETURNING id INTO v_entry_id;

  IF p_publication IS NULL THEN
    IF v_is_v2 THEN
      v_verdict := public.catalog_publication_decide_prices_v2(NULL,NULL,NULL,NULL,
        jsonb_build_object('lane','immediate','operation',v_command,'sku',to_jsonb(v_sku),'written',true),v_now);
      v_refusal := coalesce(v_verdict->>'reason',v_verdict #>> '{targets,0,reason}');
      IF v_refusal IS NOT NULL OR v_verdict #> '{targets,0,previous}' IS DISTINCT FROM
        jsonb_build_object('entryId',v_entry_id,'unitPriceMinor',v_unit_price_minor,'amountKind',v_kind) THEN
        RAISE EXCEPTION 'catalog_price_setup_readiness_would_fail' USING ERRCODE='55000',
          DETAIL=jsonb_build_array(coalesce(v_refusal,'catalog_publication_sku_price_not_ready'))::text;
      END IF;
    END IF;

    -- An existing catalogue reason can hide a regression in the v1 target.
    IF v_legacy_target_ready AND public.catalog_legacy_gross_price_reasons(
      ARRAY[v_variant_id], v_list_id, v_list.region_code, v_list.currency, v_now
    ) #> '{0,reasons}' IS DISTINCT FROM '[]'::jsonb THEN
      RAISE EXCEPTION 'catalog_price_setup_readiness_would_fail'
        USING ERRCODE = '55000', DETAIL = '["catalog_1490_legacy_1340_invalid"]';
    END IF;

    -- 10. Refuse a change after which the gate reports a reason it did not report
    -- before. An unrelated reason that was already there neither blocks the change
    -- nor hides one the change adds.
    v_after := public.commerce_offer_policy_v2_readiness();
    SELECT COALESCE(jsonb_agg(reason.code ORDER BY reason.n), '[]'::jsonb) INTO v_added
    FROM jsonb_array_elements_text(v_after->'reasons') WITH ORDINALITY AS reason(code, n)
    WHERE NOT ((v_before->'reasons') ? reason.code)
      -- The per-target verdict owns the edited base. The historical aggregate
      -- sees the closed row as inactive before the replacement's start.
      AND NOT (v_is_v2 AND reason.code='catalog_1490_legacy_1340_invalid');
    IF jsonb_array_length(v_added) > 0 THEN
      RAISE EXCEPTION 'catalog_price_setup_readiness_would_fail'
        USING ERRCODE = '55000', DETAIL = v_added::text;
    END IF;

  END IF;

  -- 11. Complete the receipt with the response a replay returns.
  v_response := jsonb_build_object('outcome', 'committed', 'receipt', jsonb_build_object(
    'commandKey', v_key, 'variantId', v_variant_id, 'priceListId', v_list_id,
    'actorId', v_actor,
    'previous', CASE WHEN v_current.id IS NULL THEN NULL ELSE jsonb_build_object(
      'entryId', v_current.id, 'unitPriceMinor', v_current.unit_price_minor,
      'validFrom', v_current.valid_from) || CASE WHEN v_is_v2 THEN jsonb_build_object('amountKind',v_current.amount_kind)
        ELSE '{}'::jsonb END END,
    'current', jsonb_build_object('entryId', v_entry_id,
      'unitPriceMinor', v_unit_price_minor, 'validFrom', v_now)
      || CASE WHEN v_is_v2 THEN jsonb_build_object('amountKind',v_kind) ELSE '{}'::jsonb END)
    || CASE WHEN v_is_v2 THEN jsonb_build_object('amountBasis',v_basis) ELSE '{}'::jsonb END);
  UPDATE public.catalog_price_setup_receipts
  SET status = 'completed', response_payload = v_response,
      metadata = CASE WHEN p_publication IS NULL THEN metadata
        ELSE metadata || jsonb_build_object('publicationId',p_publication->'publicationId') END
  WHERE scope = 'catalog.price_setup.base' AND idempotency_key = v_key;
  RETURN v_response;
END;
$$;
