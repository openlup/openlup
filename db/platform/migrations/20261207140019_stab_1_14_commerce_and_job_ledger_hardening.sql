-- STAB-1.14 R2a native SQL hardening:
--   1. DB-1: subscription_write_purchase_group avoids scalar cardinality_violation on Hamilton price-split bundles.
--   2. DB-2: catalog_bound_obligations_v2 handles single-attachment virtual bundle templates without false 'unknown'.
--   3. DB-3: platform_job_runs_prune partial composite index + single-pass per-job latest-run protection.
--   4. DB-4: subscription_delivery_alignment_open_exception_case and _on_delivery guard group-links EXECUTE privilege.
--   5. SQL-P2-2: payment_order_refund_positions falls back to quantity/equal shipping weights on 0-minor items.
--   6. SQL-P2-3: subscription_complete_renewal_attachment locks subscriptions before commerce_orders and guards bundle lines.
--   7. SQL-P2-4: subscription_delivery_alignment_on_group_activation handles fulfillment_exception holds.
--   8. P3 #10: subscription_edit_bundle_template enforces read-committed isolation and 50ms lock_timeout cap.
--   9. P3 #11: platform_runtime_identity_matches reads active count and row atomically in one statement.

CREATE INDEX IF NOT EXISTS idx_platform_job_runs_prune_keep
  ON public.platform_job_runs (job_name, status, started_at DESC, id DESC)
  WHERE status IN ('success', 'failed');

CREATE OR REPLACE FUNCTION public.platform_job_runs_prune(
  p_older_than_days integer DEFAULT 30,
  p_batch_limit integer DEFAULT 1000,
  p_protected_run_ids uuid[] DEFAULT ARRAY[]::uuid[]
)
RETURNS TABLE (
  deleted_count integer,
  remaining_eligible integer
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_cutoff timestamptz;
  v_protected uuid[];
  v_deleted integer := 0;
  v_remaining integer := 0;
BEGIN
  IF p_older_than_days IS NULL OR p_older_than_days < 1 OR p_older_than_days > 3650 THEN
    RAISE EXCEPTION 'platform_job_runs_prune_invalid_retention_days' USING ERRCODE = '22023';
  END IF;

  IF p_batch_limit IS NULL OR p_batch_limit < 1 OR p_batch_limit > 10000 THEN
    RAISE EXCEPTION 'platform_job_runs_prune_invalid_batch_limit' USING ERRCODE = '22023';
  END IF;

  v_cutoff := pg_catalog.now() - pg_catalog.make_interval(days => p_older_than_days);

  SELECT COALESCE(
           pg_catalog.array_agg(protected_id) FILTER (WHERE protected_id IS NOT NULL),
           ARRAY[]::uuid[]
         )
    INTO v_protected
    FROM (
      SELECT pg_catalog.unnest(
               pg_catalog.array_remove(COALESCE(p_protected_run_ids, ARRAY[]::uuid[]), NULL)
             ) AS protected_id
      UNION ALL
      SELECT kept.keep_id
        FROM public.platform_job_controls AS c
        LEFT JOIN LATERAL (
          SELECT latest_s.id
            FROM public.platform_job_runs AS latest_s
           WHERE latest_s.job_name = c.job_name
             AND latest_s.status = 'success'
           ORDER BY latest_s.started_at DESC, latest_s.id DESC
           LIMIT 1
        ) AS keep_success ON true
        LEFT JOIN LATERAL (
          SELECT latest_f.id
            FROM public.platform_job_runs AS latest_f
           WHERE latest_f.job_name = c.job_name
             AND latest_f.status = 'failed'
           ORDER BY latest_f.started_at DESC, latest_f.id DESC
           LIMIT 1
        ) AS keep_failed ON true
       CROSS JOIN LATERAL (
         VALUES (keep_success.id), (keep_failed.id)
       ) AS kept(keep_id)
       WHERE kept.keep_id IS NOT NULL
    ) AS all_protected;

  WITH candidate_ids AS (
    SELECT r.id
      FROM public.platform_job_runs AS r
     WHERE r.status IN ('success', 'failed', 'skipped')
       AND r.started_at < v_cutoff
       AND NOT (r.id = ANY (v_protected))
       AND NOT EXISTS (
         SELECT 1
           FROM public.platform_job_controls AS c
          WHERE c.job_name = r.job_name
            AND (c.last_run_id = r.id OR c.lease_token = r.id)
       )
     ORDER BY r.started_at ASC, r.id ASC
     LIMIT p_batch_limit
     FOR UPDATE OF r SKIP LOCKED
  ),
  deleted_rows AS (
    DELETE FROM public.platform_job_runs AS target
     USING candidate_ids
     WHERE target.id = candidate_ids.id
     RETURNING target.id
  )
  SELECT pg_catalog.count(*)::integer
    INTO v_deleted
    FROM deleted_rows;

  SELECT pg_catalog.count(*)::integer
    INTO v_remaining
    FROM public.platform_job_runs AS r
   WHERE r.status IN ('success', 'failed', 'skipped')
     AND r.started_at < v_cutoff
     AND NOT (r.id = ANY (v_protected))
     AND NOT EXISTS (
       SELECT 1
         FROM public.platform_job_controls AS c
        WHERE c.job_name = r.job_name
          AND (c.last_run_id = r.id OR c.lease_token = r.id)
     );

  RETURN QUERY SELECT v_deleted, v_remaining;
END;
$$;

CREATE OR REPLACE FUNCTION public.platform_runtime_identity_matches(
  p_expected_identity_key text,
  p_expected_environment_class text DEFAULT NULL,
  p_expected_host text DEFAULT NULL
)
RETURNS TABLE (
  matched boolean,
  status text,
  active_count integer,
  recorded_environment_class text,
  recorded_host text
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_active_count integer := 0;
  v_identity_key text;
  v_environment_class text;
  v_recorded_host text;
  v_expected_key text := pg_catalog.btrim(COALESCE(p_expected_identity_key, ''));
  v_expected_env text := NULLIF(pg_catalog.btrim(COALESCE(p_expected_environment_class, '')), '');
  v_expected_host text := NULLIF(pg_catalog.btrim(COALESCE(p_expected_host, '')), '');
BEGIN
  IF v_expected_key = '' THEN
    RAISE EXCEPTION 'platform_runtime_identity_expected_key_required' USING ERRCODE = '22023';
  END IF;

  SELECT pg_catalog.count(*)::integer,
         pg_catalog.min(r.identity_key),
         pg_catalog.min(r.environment_class),
         pg_catalog.min(r.expected_host)
    INTO v_active_count, v_identity_key, v_environment_class, v_recorded_host
    FROM public.platform_runtime_identity AS r
   WHERE r.active = true;

  IF v_active_count = 0 THEN
    RETURN QUERY SELECT false, 'unseeded'::text, 0, NULL::text, NULL::text;
    RETURN;
  END IF;

  IF v_active_count > 1 THEN
    RETURN QUERY SELECT false, 'ambiguous'::text, v_active_count, NULL::text, NULL::text;
    RETURN;
  END IF;

  IF v_identity_key = v_expected_key
     AND (v_expected_env IS NULL OR v_environment_class = v_expected_env)
     AND (v_expected_host IS NULL OR pg_catalog.lower(v_recorded_host) = pg_catalog.lower(v_expected_host)) THEN
    RETURN QUERY SELECT true, 'matched'::text, 1, v_environment_class, v_recorded_host;
    RETURN;
  END IF;

  RETURN QUERY SELECT false, 'mismatch'::text, 1, v_environment_class, v_recorded_host;
END;
$$;

CREATE OR REPLACE FUNCTION public.subscription_complete_renewal_attachment(p_order_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE v_row public.subscription_renewal_attachments; v_activation public.subscription_activations; v_facts jsonb; v_acceptance jsonb; v_order public.commerce_orders; v_basket jsonb; v_template jsonb; v_subscription_id uuid;
BEGIN
  SELECT COALESCE(r.subscription_id, a.subscription_id)
    INTO v_subscription_id
    FROM public.commerce_orders o
    LEFT JOIN public.subscription_renewal_attachments r ON r.order_id = o.id
    LEFT JOIN public.subscription_activations a ON a.order_id = o.id
   WHERE o.id = p_order_id;
  IF v_subscription_id IS NOT NULL THEN
    PERFORM 1 FROM public.subscriptions WHERE id = v_subscription_id FOR UPDATE;
  END IF;
  SELECT * INTO v_order FROM public.commerce_orders WHERE id=p_order_id FOR UPDATE;
  v_acceptance:=v_order.catalog_acceptance;
  SELECT * INTO v_activation FROM public.subscription_activations WHERE order_id=p_order_id FOR UPDATE;
  SELECT * INTO v_row FROM public.subscription_renewal_attachments WHERE order_id=p_order_id FOR UPDATE;
  IF NOT FOUND OR v_row.subscription_id IS NULL OR v_activation.state IS DISTINCT FROM 'active' OR v_row.purchase_facts IS NULL THEN
    RAISE EXCEPTION 'subscription_renewal_attachment_not_ready' USING ERRCODE='22023'; END IF;
  IF v_row.completed_at IS NOT NULL THEN
    RETURN jsonb_build_object('subscriptionId',v_row.subscription_id,'replayed',true); END IF;
  IF v_subscription_id IS DISTINCT FROM v_row.subscription_id THEN
    PERFORM 1 FROM public.subscriptions WHERE id = v_row.subscription_id FOR UPDATE NOWAIT;
  END IF;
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
    IF v_template IS NOT NULL AND v_acceptance IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM public.subscription_lines l WHERE l.subscription_id = v_row.subscription_id) THEN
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
BEGIN
  SELECT metadata#>'{quoteSnapshot,quote}',total_amount_minor INTO quote,charge
    FROM public.commerce_orders WHERE id=p_order_id;
  IF quote->'taxIncluded' IS DISTINCT FROM 'true'::jsonb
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
    VALUES(contract,purchase.currency_code,facts->>'stockSourceKey','sandbox',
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
  INSERT INTO public.subscription_method_states(subscription_id,health_state,method_ref,evidence_ref)
    VALUES(contract,'healthy',facts->>'methodRef',facts->>'methodEvidenceRef');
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
  'public.subscription_activations'::regclass,'public.subscription_purchase_groups'::regclass,'public.subscription_renewal_attachments'::regclass,'public.subscription_renewal_operations'::regclass,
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
 -- After capture, groups have independent obligations. The template census
 -- above covers active children. A refund request alone releases nothing.
 FOR item IN SELECT g.*,o.metadata,o.catalog_acceptance,s.template_version,t.bundle_template
  FROM public.subscription_purchase_groups g JOIN public.commerce_orders o ON o.id=g.order_id
  LEFT JOIN public.subscriptions s ON s.id=g.subscription_id
  LEFT JOIN public.subscription_renewal_terms t ON t.subscription_id=g.subscription_id
  WHERE g.status<>'refunded'
 LOOP
  IF public.catalog_order_evidence_v2(item.order_id,item.metadata,item.catalog_acceptance,true) IS NULL THEN
   unknown:=true; CONTINUE;
  END IF;
  IF item.status='active' THEN
   purchase_basket:=public.catalog_retained_basket_v2(item.purchase_facts->'lines',true);
   IF item.bundle_template IS NULL THEN
    IF NOT public.subscription_catalog_purchase_handoff(item.subscription_id,item.template_version,purchase_basket) THEN unknown:=true; END IF;
   ELSIF public.catalog_retained_basket_v2(item.bundle_template->'lines',true) IS DISTINCT FROM
    (SELECT jsonb_object_agg(l.sku,l.quantity) FROM public.subscription_renewal_term_lines l WHERE l.subscription_id=item.subscription_id)
   THEN unknown:=true; END IF;
  ELSIF EXISTS(SELECT FROM jsonb_array_elements(item.metadata#>'{orderDraftSnapshot,lines}') WITH ORDINALITY AS lines(l,i)
    WHERE i=ANY(item.source_ordinals) AND l->>'sku'=sku.sku) THEN
   obligations:=obligations||jsonb_build_array(jsonb_build_object('family','pending_activation','sourceId',item.order_id,
    'subscriptionId',NULL,'skuId',sku.id,'skuCode',sku.sku,'skuRevisionId',NULL));
  END IF;
 END LOOP;
 -- The pending order and its activation/attachment are alternative entry points
 -- to the same handoff. An attachment marker alone is insufficient.
 FOR item IN SELECT o.id,o.metadata,o.catalog_acceptance,a.subscription_id,s.template_version,t.purchase_facts,o AS original_order,
  r.bundle_template,
  a.state='active' AND t.completed_at IS NOT NULL AND t.subscription_id=a.subscription_id
   AND r.subscription_id IS NOT NULL
   AS handed_off
  FROM public.commerce_orders o
  LEFT JOIN public.subscription_activations a ON a.order_id=o.id
  LEFT JOIN public.subscription_renewal_attachments t ON t.order_id=o.id
  LEFT JOIN public.subscriptions s ON s.id=a.subscription_id
  LEFT JOIN public.subscription_renewal_terms r ON r.subscription_id=a.subscription_id
  WHERE NOT EXISTS(SELECT FROM public.subscription_purchase_groups g WHERE g.order_id=o.id)
   AND ((t.order_id IS NOT NULL AND t.completed_at IS NULL) OR a.state<>'compensated'
   OR (a.order_id IS NULL AND o.renewal_operation_id IS NULL AND o.status='pending_payment'))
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
   ELSIF item.bundle_template IS NULL THEN
    IF NOT public.subscription_catalog_purchase_handoff(item.subscription_id,item.template_version,purchase_basket) THEN unknown:=true; END IF;
   ELSIF public.catalog_retained_basket_v2(item.bundle_template->'lines',true) IS DISTINCT FROM
    (SELECT jsonb_object_agg(l.sku,l.quantity) FROM public.subscription_renewal_term_lines l WHERE l.subscription_id=item.subscription_id)
   THEN unknown:=true; END IF;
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

CREATE OR REPLACE FUNCTION public.subscription_delivery_alignment_open_exception_case()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_mode text;
  v_order public.commerce_orders%ROWTYPE;
  v_cycle public.subscription_delivery_alignment_cycles%ROWTYPE;
  v_subscription public.subscriptions%ROWTYPE;
  v_fulfillment public.fulfillment_shipments%ROWTYPE;
  v_found boolean;
  v_cycles uuid[];
  v_cycle_id uuid;
BEGIN
  IF NEW.reason <> 'fulfillment_exception' OR NEW.status <> 'active' THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.reason = 'fulfillment_exception' AND OLD.status = 'active' THEN
    RETURN NEW;
  END IF;

  SELECT mode INTO v_mode FROM public.subscription_delivery_alignment_control WHERE singleton = true;
  IF COALESCE(v_mode, 'off') = 'off' THEN
    RETURN NEW;
  END IF;

  SELECT * INTO v_order FROM public.commerce_orders WHERE id = NEW.order_id;
  IF NOT FOUND OR v_order.subscription_cycle_id IS NULL THEN
    RETURN NEW;
  END IF;
  -- Keep the original order cycle first. Every shipment command already
  -- locks that subscription before the parcel. Only an activated child can
  -- extend this list, and a later renewal order has no purchase groups.
  v_cycles := ARRAY[v_order.subscription_cycle_id];
  IF v_order.metadata#>'{orderDraftSnapshot,context,renewalGroups}' IS NOT NULL
     AND has_function_privilege('public.subscription_purchase_group_links(uuid,uuid)', 'EXECUTE') THEN
    v_cycles := v_cycles || ARRAY(
      SELECT cycle_id FROM public.subscription_purchase_group_links(v_order.id, NULL)
       WHERE status = 'active' AND cycle_id <> v_order.subscription_cycle_id
       ORDER BY subscription_id
    );
  END IF;
  FOREACH v_cycle_id IN ARRAY v_cycles LOOP
    v_found := false;
    SELECT * INTO v_cycle FROM public.subscription_delivery_alignment_cycles WHERE id = v_cycle_id;
    IF v_cycle_id <> v_order.subscription_cycle_id THEN
      v_cycle.cycle_number := 0;
    END IF;
    SELECT * INTO v_subscription FROM public.subscriptions WHERE id = v_cycle.subscription_id FOR UPDATE;
    IF NOT FOUND OR v_subscription.status <> 'active' OR v_cycle.status IS DISTINCT FROM 'paid' THEN
      CONTINUE;
    END IF;

    FOR v_fulfillment IN
      SELECT * FROM public.fulfillment_shipments
       WHERE order_id = v_order.id
       ORDER BY created_at ASC, id ASC
    LOOP
      v_found := true;
      PERFORM public.subscription_delivery_alignment_upsert_case(
        v_fulfillment.id, v_order.id, v_subscription.id, v_cycle.id,
        v_cycle.cycle_number, v_mode, 'fulfillment_exception', v_subscription.next_cycle_at
      );
    END LOOP;
    IF NOT v_found THEN
      PERFORM public.subscription_delivery_alignment_upsert_case(
        NULL, v_order.id, v_subscription.id, v_cycle.id,
        v_cycle.cycle_number, v_mode, 'missing_fulfillment',
        v_subscription.next_cycle_at,
        CASE WHEN v_mode = 'shadow' THEN NULL ELSE 'fulfillment_exception_without_fulfillment' END
      );
    END IF;
  END LOOP;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.subscription_delivery_alignment_on_delivery()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_case public.subscription_delivery_alignment_cases%ROWTYPE;
  v_inherited_case_id uuid;
  v_order public.commerce_orders%ROWTYPE;
  v_subscription public.subscriptions%ROWTYPE;
  v_open_dunning boolean;
  v_artifact_reason text;
  v_latest_delivered_at timestamptz;
  v_target timestamptz;
  v_predecessor_number integer;
  v_qualified_arrival boolean;
  v_group_cycle uuid;
  v_cycle_id uuid;
  v_cycles uuid[];
BEGIN
  IF NEW.delivered_at IS NULL
     OR (TG_OP = 'UPDATE' AND OLD.delivered_at IS NOT DISTINCT FROM NEW.delivered_at)
  THEN
    RETURN NEW;
  END IF;

  -- Derive the aggregate from the fulfillment's order, then lock it before
  -- examining its ledger. This fence is required even when there is no case
  -- yet: otherwise delivery could return on an empty lookup while concurrent
  -- admission creates protection from the not-yet-committed delivery.
  SELECT * INTO v_order
    FROM public.commerce_orders
   WHERE id = NEW.order_id
     AND subscription_cycle_id IS NOT NULL;
  IF NOT FOUND THEN
    RETURN NEW;
  END IF;

  -- Keep the original order cycle first. Every shipment command already
  -- locks that subscription before the parcel. Only an activated child can
  -- extend this list, and a later renewal order has no purchase groups.
  v_cycles := ARRAY[v_order.subscription_cycle_id];
  IF v_order.metadata#>'{orderDraftSnapshot,context,renewalGroups}' IS NOT NULL
     AND has_function_privilege('public.subscription_purchase_group_links(uuid,uuid)', 'EXECUTE') THEN
    v_cycles := v_cycles || ARRAY(
      SELECT cycle_id FROM public.subscription_purchase_group_links(v_order.id, NULL)
       WHERE status = 'active' AND cycle_id <> v_order.subscription_cycle_id
       ORDER BY subscription_id
    );
  END IF;
  FOREACH v_cycle_id IN ARRAY v_cycles LOOP
    v_qualified_arrival := false;
    SELECT * INTO v_subscription
      FROM public.subscriptions
     WHERE id = (SELECT subscription_id FROM public.subscription_cycles WHERE id = v_cycle_id)
     FOR UPDATE;
    IF NOT FOUND THEN
      CONTINUE;
    END IF;

    -- The original view numbers only the anchor activation. Exclude the
    -- child's exact first cycle from unknown-history checks on later orders.
    v_group_cycle := NULL;
    IF has_function_privilege('public.subscription_purchase_group_links(uuid,uuid)', 'EXECUTE') THEN
      SELECT cycle_id INTO v_group_cycle FROM public.subscription_purchase_group_links(NULL, v_subscription.id)
       WHERE status = 'active';
    END IF;

    -- Admission or exception evidence may have changed the case while this
    -- transaction waited for the aggregate, so take the case lock only now.
    SELECT * INTO v_case
      FROM public.subscription_delivery_alignment_cases
     WHERE shipment_id = NEW.id AND subscription_id = v_subscription.id
     FOR UPDATE;

    -- A replacement parcel is created after the case was already open, so it never
    -- carries a case of its own. It is the arrival the customer is actually
    -- waiting for, so it settles the case its predecessor opened on the same
    -- order. An open case is preferred because that is the one holding the
    -- renewal. Ordinary parcels never enter this branch: they replace nothing.
    IF NOT FOUND AND NEW.replaces_shipment_id IS NOT NULL THEN
      SELECT id INTO v_inherited_case_id
        FROM public.subscription_delivery_alignment_cases
       WHERE predecessor_order_id = NEW.order_id AND subscription_id = v_subscription.id
       ORDER BY (state IN ('protected', 'manual_review')) DESC, created_at ASC, id ASC
       LIMIT 1;
      IF v_inherited_case_id IS NOT NULL THEN
        SELECT * INTO v_case
          FROM public.subscription_delivery_alignment_cases
         WHERE id = v_inherited_case_id
         FOR UPDATE;
      END IF;
    END IF;
    IF v_case.id IS NULL OR v_case.state = 'shadow' THEN
      -- A refused claim may have left admission with no case or only shadow cases.
      <<qualify_arrival>>
      BEGIN
        -- Plan the optional fallback only under its existing execution and table
        -- rights. A narrow fulfillment login must still record the arrival.
        IF NOT (
          has_function_privilege('public.subscription_delivery_alignment_get_mode()', 'EXECUTE')
          AND has_function_privilege('public.subscription_delivery_alignment_upsert_case(uuid,uuid,uuid,uuid,integer,text,text,timestamptz,text)', 'EXECUTE')
          AND has_table_privilege('public.subscription_delivery_alignment_control', 'SELECT')
          AND has_table_privilege('public.subscription_renewal_terms', 'SELECT')
          AND has_table_privilege('public.subscription_renewal_operations', 'SELECT')
          AND has_table_privilege('public.subscription_dunning_cases', 'SELECT')
          AND has_table_privilege('public.subscription_delivery_alignment_cycles', 'SELECT')
          AND has_table_privilege('public.fulfillment_shipments', 'SELECT')
          AND has_table_privilege('public.subscription_delivery_alignment_cases', 'SELECT')
          AND NOT EXISTS (
            SELECT FROM unnest(ARRAY['shipment_id', 'predecessor_order_id', 'subscription_id', 'predecessor_cycle_id',
              'predecessor_cycle_number', 'captured_mode', 'state', 'evidence_kind', 'observed_next_cycle_at',
              'manual_review_reason', 'metadata']) AS required(column_name)
            WHERE NOT has_column_privilege('public.subscription_delivery_alignment_cases', column_name, 'INSERT')
          )
          AND NOT EXISTS (
            SELECT FROM unnest(ARRAY['updated_at', 'observed_next_cycle_at', 'evidence_kind', 'state', 'captured_mode',
              'manual_review_reason', 'delivered_at', 'aligned_next_cycle_at', 'aligned_at']) AS required(column_name)
            WHERE NOT has_column_privilege('public.subscription_delivery_alignment_cases', column_name, 'UPDATE')
          )
          AND has_column_privilege('public.subscriptions', 'next_cycle_at', 'UPDATE')
          AND has_column_privilege('public.subscriptions', 'updated_at', 'UPDATE')
        ) THEN
          EXIT qualify_arrival;
        END IF;

        IF (TG_OP = 'UPDATE' AND OLD.delivered_at IS NOT NULL)
          OR v_subscription.status <> 'active'
          OR EXISTS (SELECT 1 FROM public.fulfillment_shipments WHERE replaces_shipment_id = NEW.id)
          OR v_subscription.next_cycle_at IS NULL
          OR public.subscription_delivery_alignment_get_mode() IS DISTINCT FROM 'auto_align'
          OR NOT EXISTS (SELECT 1 FROM public.subscription_renewal_terms
                         WHERE subscription_id = v_subscription.id AND delivery_admission = 'allowed')
          OR EXISTS (SELECT 1 FROM public.subscription_renewal_operations
                     WHERE subscription_id = v_subscription.id AND scheduled_at = v_subscription.next_cycle_at)
          OR EXISTS (SELECT 1 FROM public.subscription_delivery_alignment_cases
                     WHERE predecessor_order_id = v_order.id AND subscription_id = v_subscription.id AND state <> 'shadow')
          OR EXISTS (SELECT 1 FROM public.subscription_dunning_cases
                     WHERE subscription_id = v_subscription.id AND status IN ('open', 'expired'))
        THEN
          EXIT qualify_arrival;
        END IF;

        SELECT CASE WHEN id = v_group_cycle THEN 0 ELSE cycle_number END INTO v_predecessor_number
          FROM public.subscription_delivery_alignment_cycles
         WHERE id = v_cycle_id AND (order_id = v_order.id OR id = v_group_cycle) AND status = 'paid';
        IF v_predecessor_number IS NULL OR EXISTS (
          SELECT 1 FROM public.subscription_delivery_alignment_cycles c
           WHERE c.subscription_id = v_subscription.id
             AND (c.cycle_number > v_predecessor_number
               OR (c.cycle_number IS NULL AND c.id <> v_cycle_id AND c.id IS DISTINCT FROM v_group_cycle)
               OR (c.status = 'paid' AND c.cycle_number = v_predecessor_number AND c.order_id IS DISTINCT FROM v_order.id))
        ) OR EXISTS (
          SELECT 1 FROM public.subscription_delivery_alignment_cases c
           WHERE c.subscription_id = v_subscription.id AND c.state IN ('protected', 'manual_review')
             AND (c.predecessor_cycle_number IS NULL OR c.predecessor_cycle_number >= v_predecessor_number)
        ) THEN
          EXIT qualify_arrival;
        END IF;

        SELECT max(parcel.delivered_at) INTO v_latest_delivered_at
          FROM public.fulfillment_shipments parcel
         WHERE parcel.order_id = v_order.id
           AND NOT EXISTS (SELECT 1 FROM public.fulfillment_shipments successor
                            WHERE successor.replaces_shipment_id = parcel.id)
        HAVING count(*) = count(parcel.delivered_at);
        IF v_latest_delivered_at IS NULL OR v_latest_delivered_at <= v_subscription.next_cycle_at THEN
          EXIT qualify_arrival;
        END IF;

        PERFORM public.subscription_delivery_alignment_upsert_case(
          COALESCE(v_case.shipment_id, NEW.id), v_order.id, v_subscription.id, v_cycle_id,
          v_predecessor_number, 'auto_align', 'overdue_renewal', v_subscription.next_cycle_at);
        SELECT * INTO v_case FROM public.subscription_delivery_alignment_cases
         WHERE shipment_id = COALESCE(v_case.shipment_id, NEW.id) AND subscription_id = v_subscription.id;
        v_qualified_arrival := true;
      END qualify_arrival;
      IF v_case.id IS NULL THEN
        CONTINUE;
      END IF;
    END IF;

    UPDATE public.subscription_delivery_alignment_cases
       SET delivered_at = LEAST(COALESCE(delivered_at, NEW.delivered_at), NEW.delivered_at),
           updated_at = now()
     WHERE id = v_case.id
     RETURNING * INTO v_case;

    -- Outstanding means the customer is still waiting for it. A parcel that
    -- another row supersedes through replaces_shipment_id has been
    -- answered by that replacement, and when it was lost its delivered_at stays
    -- null for ever - counting it would hold this case open for ever with it.
    IF EXISTS (
      SELECT 1 FROM public.fulfillment_shipments outstanding
       WHERE outstanding.order_id = v_case.predecessor_order_id
         AND outstanding.delivered_at IS NULL
         AND NOT EXISTS (
           SELECT 1 FROM public.fulfillment_shipments successor
            WHERE successor.replaces_shipment_id = outstanding.id
         )
    ) THEN
      CONTINUE;
    END IF;

    IF v_subscription.status <> 'active' THEN
      UPDATE public.subscription_delivery_alignment_cases
         SET state = CASE WHEN state = 'protected' THEN 'released' ELSE state END,
             updated_at = now()
       WHERE predecessor_order_id = v_case.predecessor_order_id AND subscription_id = v_subscription.id;
      CONTINUE;
    END IF;

    SELECT EXISTS (
      SELECT 1 FROM public.subscription_dunning_cases
       WHERE subscription_id = v_subscription.id
         AND status IN ('open', 'expired')
    ) INTO v_open_dunning;
    IF v_open_dunning THEN
      UPDATE public.subscription_delivery_alignment_cases
         SET state = CASE WHEN state = 'protected' THEN 'manual_review' ELSE state END,
             manual_review_reason = CASE WHEN state = 'protected' THEN 'open_dunning' ELSE manual_review_reason END,
             updated_at = now()
       WHERE predecessor_order_id = v_case.predecessor_order_id AND subscription_id = v_subscription.id;
      CONTINUE;
    END IF;

    SELECT CASE
      WHEN EXISTS (
        SELECT 1 FROM public.subscription_delivery_alignment_cycles successor
        JOIN public.subscription_renewal_operations operation ON operation.id = successor.renewal_operation_id
        WHERE successor.subscription_id = v_subscription.id
          AND (successor.cycle_number > v_case.predecessor_cycle_number OR (successor.cycle_number IS NULL AND successor.id <> v_case.predecessor_cycle_id
               AND successor.id IS DISTINCT FROM v_group_cycle))
          AND operation.attempt_prepared_at IS NOT NULL
      ) THEN 'existing_provider_attempt'
      WHEN EXISTS (
        SELECT 1 FROM public.subscription_delivery_alignment_cycles successor
        WHERE successor.subscription_id = v_subscription.id
          AND (successor.cycle_number > v_case.predecessor_cycle_number
               OR (successor.cycle_number IS NULL AND successor.id <> v_case.predecessor_cycle_id
               AND successor.id IS DISTINCT FROM v_group_cycle))
      ) THEN 'renewal_cycle_already_created'
      ELSE NULL
    END INTO v_artifact_reason;

    IF v_artifact_reason IS NOT NULL THEN
      UPDATE public.subscription_delivery_alignment_cases
         SET state = CASE WHEN state = 'protected' THEN 'manual_review' ELSE state END,
             manual_review_reason = CASE WHEN state = 'protected' THEN v_artifact_reason ELSE manual_review_reason END,
             updated_at = now()
       WHERE predecessor_order_id = v_case.predecessor_order_id AND subscription_id = v_subscription.id;
      CONTINUE;
    END IF;

    IF v_case.state <> 'protected' THEN
      CONTINUE;
    END IF;
    IF v_case.captured_mode = 'protect' THEN
      UPDATE public.subscription_delivery_alignment_cases
         SET state = CASE WHEN state = 'protected' THEN 'released' ELSE state END,
             updated_at = now()
       WHERE predecessor_order_id = v_case.predecessor_order_id AND subscription_id = v_subscription.id;
      CONTINUE;
    END IF;
    IF v_case.captured_mode <> 'auto_align' THEN
      CONTINUE;
    END IF;

    -- With a split shipment, delivery events can arrive in either chronology.
    -- Preserve the interval from the last parcel delivered, not necessarily from
    -- the final webhook processed by this transaction.
    IF NOT v_qualified_arrival THEN
      SELECT max(delivered_at) INTO v_latest_delivered_at
        FROM public.fulfillment_shipments
       WHERE order_id = v_case.predecessor_order_id;
    END IF;
    v_target := v_latest_delivered_at + make_interval(days => v_subscription.cadence_days);
    UPDATE public.subscriptions
       SET next_cycle_at = CASE
             WHEN next_cycle_at IS NULL THEN v_target
             ELSE GREATEST(next_cycle_at, v_target)
           END,
           updated_at = now()
     WHERE id = v_subscription.id
     RETURNING next_cycle_at INTO v_target;

    UPDATE public.subscription_delivery_alignment_cases
       SET state = CASE WHEN state = 'protected' OR (v_qualified_arrival AND state = 'shadow') THEN 'aligned' ELSE state END,
           aligned_next_cycle_at = CASE WHEN state = 'protected' OR (v_qualified_arrival AND state = 'shadow')
                                       THEN v_target ELSE aligned_next_cycle_at END,
           aligned_at = CASE WHEN state = 'protected' OR (v_qualified_arrival AND state = 'shadow') THEN now() ELSE aligned_at END,
           updated_at = now()
     WHERE predecessor_order_id = v_case.predecessor_order_id AND subscription_id = v_subscription.id;
  END LOOP;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.subscription_delivery_alignment_on_group_activation()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_subscription public.subscriptions%ROWTYPE;
  v_mode text;
  v_shipment uuid;
  v_delivered_at timestamptz;
  v_target timestamptz;
  v_has_exception_hold boolean := false;
  v_has_active_exception_hold boolean := false;
  v_fulfillment public.fulfillment_shipments%ROWTYPE;
BEGIN
  IF NEW.status <> 'active' OR (TG_OP = 'UPDATE' AND OLD.status = 'active') THEN
    RETURN NEW;
  END IF;
  -- Activation holds the order. A competing delivery can need its FK lock,
  -- so leave the duty pending for retry instead of waiting on that parcel.
  PERFORM 1 FROM public.fulfillment_shipments WHERE order_id = NEW.order_id ORDER BY id FOR UPDATE NOWAIT;
  IF NOT FOUND THEN
    RETURN NEW;
  END IF;
  v_mode := public.subscription_delivery_alignment_get_mode();
  IF v_mode IS NULL OR v_mode NOT IN ('protect', 'auto_align') THEN
    RETURN NEW;
  END IF;
  SELECT * INTO v_subscription FROM public.subscriptions WHERE id = NEW.subscription_id FOR UPDATE;
  IF v_subscription.status <> 'active' OR v_subscription.next_cycle_at IS NULL
    OR NOT EXISTS (SELECT 1 FROM public.subscription_renewal_terms
                    WHERE subscription_id = NEW.subscription_id AND delivery_admission = 'allowed')
  THEN
    RETURN NEW;
  END IF;
  SELECT EXISTS (
           SELECT 1 FROM public.commerce_order_holds h
            WHERE h.order_id = NEW.order_id AND h.reason = 'fulfillment_exception'
         ),
         EXISTS (
           SELECT 1 FROM public.commerce_order_holds h
            WHERE h.order_id = NEW.order_id AND h.reason = 'fulfillment_exception'
              AND h.status = 'active' AND h.released_at IS NULL
         )
    INTO v_has_exception_hold, v_has_active_exception_hold;
  IF EXISTS (
    SELECT 1 FROM public.fulfillment_shipments p
     WHERE p.order_id = NEW.order_id AND p.delivered_at IS NULL
       AND NOT EXISTS (SELECT 1 FROM public.fulfillment_shipments r WHERE r.replaces_shipment_id = p.id)
  ) THEN
    IF v_has_active_exception_hold THEN
      FOR v_fulfillment IN
        SELECT p.* FROM public.fulfillment_shipments p
         WHERE p.order_id = NEW.order_id
           AND NOT EXISTS (SELECT 1 FROM public.fulfillment_shipments r WHERE r.replaces_shipment_id = p.id)
         ORDER BY p.created_at ASC, p.id ASC
      LOOP
        PERFORM public.subscription_delivery_alignment_upsert_case(
          v_fulfillment.id, NEW.order_id, NEW.subscription_id, NEW.cycle_id, 0,
          v_mode, 'fulfillment_exception', v_subscription.next_cycle_at
        );
      END LOOP;
    END IF;
    RETURN NEW;
  END IF;
  IF v_mode IS DISTINCT FROM 'auto_align' THEN
    RETURN NEW;
  END IF;
  SELECT id, delivered_at INTO v_shipment, v_delivered_at
    FROM public.fulfillment_shipments p
   WHERE order_id = NEW.order_id
     AND delivered_at IS NOT NULL
     AND (delivered_at > v_subscription.next_cycle_at OR v_has_exception_hold)
     AND NOT EXISTS (SELECT 1 FROM public.fulfillment_shipments r WHERE r.replaces_shipment_id = p.id)
   ORDER BY delivered_at DESC, id LIMIT 1;
  IF NOT FOUND THEN
    RETURN NEW;
  END IF;
  PERFORM public.subscription_delivery_alignment_upsert_case(
    v_shipment, NEW.order_id, NEW.subscription_id, NEW.cycle_id, 0,
    'auto_align',
    CASE WHEN v_has_exception_hold THEN 'fulfillment_exception' ELSE 'overdue_renewal' END,
    v_subscription.next_cycle_at
  );
  UPDATE public.subscriptions
     SET next_cycle_at = GREATEST(next_cycle_at, v_delivered_at + make_interval(days => cadence_days)), updated_at = now()
   WHERE id = NEW.subscription_id RETURNING next_cycle_at INTO v_target;
  UPDATE public.subscription_delivery_alignment_cases
     SET state = 'aligned', delivered_at = v_delivered_at, aligned_next_cycle_at = v_target,
         aligned_at = now(), updated_at = now()
   WHERE shipment_id = v_shipment AND subscription_id = NEW.subscription_id AND state = 'protected';
  RETURN NEW;
END;
$$;
