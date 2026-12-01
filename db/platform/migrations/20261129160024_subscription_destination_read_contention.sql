CREATE OR REPLACE FUNCTION public.subscription_destination_v2_read(p_ctx jsonb, p_id uuid, p_binding jsonb,
  p_revision uuid, p_service jsonb, p_recheck boolean)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_client uuid;
  v_origins public.subscription_activations[] := ARRAY[]::public.subscription_activations[];
  v_origin public.subscription_activations;
  v_bound public.commerce_destination_v2_order_bindings;
  v_snapshot uuid;
  v_inherited boolean;
  v_prior_acquisition boolean := false;
  v_doc public.commerce_destination_v2_documents;
  v_current jsonb;
  v_document jsonb;
  v_checked jsonb;
  v_address jsonb;
  v_expected uuid;
  v_selection jsonb;
  v_field text;
  v_unavailable constant jsonb := public.commerce_destination_v2_refusal('subscription_unavailable', 'subscriptionId');
  v_absent constant jsonb := public.commerce_destination_v2_refusal('subscription_selection', 'subscriptionId');
BEGIN
  IF p_id IS NULL THEN RETURN public.commerce_destination_v2_refusal('input', 'subscriptionId'); END IF;
  IF NOT public.commerce_destination_v2_valid_context(p_ctx, p_id) THEN
    RETURN public.commerce_destination_v2_refusal('owner', 'owner');
  END IF;
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RETURN public.commerce_destination_v2_issuance_refusal('isolation');
  END IF;

  v_client := (p_ctx->>'clientId')::uuid;
  LOCK TABLE public.identity_privacy_erasures IN SHARE MODE;
  PERFORM 1 FROM public.subscriptions WHERE id = p_id AND client_id = v_client FOR SHARE;
  IF NOT FOUND THEN RETURN v_unavailable; END IF;
  IF EXISTS (SELECT 1 FROM public.identity_privacy_erasures WHERE client_id = v_client) THEN RETURN v_unavailable; END IF;
  PERFORM 1 FROM public.clients WHERE id = v_client AND principal_id = (p_ctx#>>'{owner,principalRef}')::uuid
    AND NOT metadata ? 'absorption' FOR SHARE;
  IF NOT FOUND THEN RETURN public.commerce_destination_v2_refusal('owner', 'owner'); END IF;

  SELECT snapshot_ref INTO v_snapshot FROM public.subscription_destination_v2_selections
    WHERE subscription_id = p_id FOR SHARE;
  v_inherited := NOT FOUND;
  IF v_inherited THEN
    v_origins := public.subscription_destination_v2_origins(p_id);
    IF cardinality(v_origins) = 0 THEN RETURN v_absent; END IF;
    IF cardinality(v_origins) <> 1 OR (v_origins[1]).client_id IS DISTINCT FROM v_client THEN RETURN v_unavailable; END IF;
    v_origin := v_origins[1];
    -- Pending attachment completion can hold the order while it waits on the subscription.
    BEGIN
      PERFORM 1 FROM public.commerce_orders WHERE id = v_origin.order_id AND client_id = v_client FOR SHARE NOWAIT;
      IF NOT FOUND THEN RETURN v_unavailable; END IF;
    EXCEPTION WHEN lock_not_available THEN
      RAISE EXCEPTION 'destination_busy' USING ERRCODE = '55P03', DETAIL = 'subscriptionId',
        HINT = 'Retry the same scoped operation.';
    END;
    PERFORM 1 FROM public.subscription_activations WHERE id = v_origin.id AND order_id = v_origin.order_id
      AND subscription_id = p_id AND client_id = v_client AND state = 'active' FOR SHARE;
    IF NOT FOUND THEN RETURN v_unavailable; END IF;
    v_origins := public.subscription_destination_v2_origins(p_id);
    IF cardinality(v_origins) <> 1 OR (v_origins[1]).id <> v_origin.id THEN RETURN v_unavailable; END IF;
    SELECT * INTO v_bound FROM public.commerce_destination_v2_order_bindings
      WHERE order_id = v_origin.order_id FOR SHARE;
    IF NOT FOUND THEN
      v_origins := public.subscription_destination_v2_origins(p_id);
      IF cardinality(v_origins) <> 1 OR (v_origins[1]).id IS DISTINCT FROM v_origin.id
        OR (v_origins[1]).client_id IS DISTINCT FROM v_client THEN RETURN v_unavailable; END IF;
      RETURN v_absent;
    END IF;
    IF v_bound.selection IS NULL AND v_bound.service IS NULL THEN RETURN v_unavailable; END IF;
    v_snapshot := v_bound.snapshot_ref;
  END IF;

  -- The retained verifier compares binding pins with the document's issued scope.
  SELECT * INTO v_doc FROM public.commerce_destination_v2_documents
    WHERE snapshot_ref = v_snapshot AND client_id = v_client AND owner_scope = p_ctx->'owner'
      AND evidence_disposition = 'available'
      AND CASE WHEN v_inherited THEN purpose = 'checkout' ELSE scope_ref = p_id AND purpose IS NULL END FOR SHARE;
  IF NOT FOUND THEN RETURN v_unavailable; END IF;
  IF v_inherited THEN
    -- A new activation can commit while the reader waits without changing the locked origin.
    v_origins := public.subscription_destination_v2_origins(p_id);
    IF cardinality(v_origins) <> 1 OR (v_origins[1]).id IS DISTINCT FROM v_origin.id
      OR (v_origins[1]).client_id IS DISTINCT FROM v_client THEN RETURN v_unavailable; END IF;
  END IF;
  v_current := public.subscription_destination_v2_current(p_ctx, p_id, v_origins);
  IF v_current ? 'outcome' OR v_current = '{}'::jsonb THEN RETURN v_unavailable; END IF;

  IF NOT p_recheck AND p_binding IS NULL THEN
    v_expected := v_snapshot;
  ELSE
    IF NOT public.commerce_destination_v2_valid_binding(p_binding) THEN
      RETURN public.commerce_destination_v2_refusal('binding', 'destination');
    END IF;
    v_expected := (p_binding->>'snapshotRef')::uuid;
  END IF;
  LOOP
    BEGIN
      v_checked := public.commerce_destination_v2_check_document(v_doc, 'subscriptionId');
    EXCEPTION WHEN numeric_value_out_of_range THEN
      RETURN v_unavailable;
    END;
    IF v_checked->>'verified' IS DISTINCT FROM 'true' THEN RETURN v_unavailable; END IF;
    IF v_prior_acquisition AND public.classify_order_destination(v_bound.order_id, v_doc, 'acquisition')->>'binding_origin'
      IS DISTINCT FROM 'checkout' THEN RETURN v_unavailable; END IF;
    v_document := v_checked->'document';
    v_address := v_document->'address';
    -- Verify the stored projection as well as its two digests before disclosing coordinates.
    IF jsonb_typeof(v_address) IS DISTINCT FROM 'object' THEN RETURN v_unavailable; END IF;
    IF v_address - ARRAY['line1','line2','city','subdivision','postalCode','country'] <> '{}'::jsonb
      OR public.commerce_destination_v2_validate_projection(jsonb_build_object(
        'policyRef', v_document->'policyRef', 'policyRevision', v_document->'policyRevision',
        'classificationKeys', v_document->'classificationKeys', 'contact', v_document->'contact',
        'address', (v_address - ARRAY['country','subdivision']) || jsonb_build_object('countryCode', v_address->'country')
          || CASE WHEN v_address ? 'subdivision' THEN jsonb_build_object('subdivisionCode', v_address->'subdivision') ELSE '{}'::jsonb END
      )) IS NOT NULL THEN RETURN v_unavailable; END IF;
    EXIT WHEN v_doc.snapshot_ref = v_expected;

    -- A superseded direct document must still belong to this subscription.
    SELECT * INTO v_doc FROM public.commerce_destination_v2_documents
      WHERE snapshot_ref = v_expected AND client_id = v_client AND owner_scope = p_ctx->'owner'
        AND scope_ref = p_id AND purpose IS NULL AND evidence_disposition = 'available' FOR SHARE;
    IF FOUND THEN
      IF v_inherited THEN
        v_origins := public.subscription_destination_v2_origins(p_id);
        IF cardinality(v_origins) <> 1 OR (v_origins[1]).id IS DISTINCT FROM v_origin.id
          OR (v_origins[1]).client_id IS DISTINCT FROM v_client THEN RETURN v_unavailable; END IF;
      END IF;
      CONTINUE;
    END IF;
    IF v_inherited THEN RETURN v_unavailable; END IF;

    -- A direct pointer can supersede inherited evidence. Guard the prior order lineage before its document.
    v_origins := public.subscription_destination_v2_origins(p_id);
    IF cardinality(v_origins) <> 1 OR (v_origins[1]).client_id IS DISTINCT FROM v_client THEN RETURN v_unavailable; END IF;
    v_origin := v_origins[1];
    BEGIN
      PERFORM 1 FROM public.commerce_orders WHERE id = v_origin.order_id AND client_id = v_client FOR SHARE NOWAIT;
      IF NOT FOUND THEN RETURN v_unavailable; END IF;
    EXCEPTION WHEN lock_not_available THEN
      RAISE EXCEPTION 'destination_busy' USING ERRCODE = '55P03', DETAIL = 'subscriptionId',
        HINT = 'Retry the same scoped operation.';
    END;
    PERFORM 1 FROM public.subscription_activations WHERE id = v_origin.id AND order_id = v_origin.order_id
      AND subscription_id = p_id AND client_id = v_client AND state = 'active' FOR SHARE;
    IF NOT FOUND THEN RETURN v_unavailable; END IF;
    SELECT * INTO v_bound FROM public.commerce_destination_v2_order_bindings
      WHERE order_id = v_origin.order_id AND snapshot_ref = v_expected FOR SHARE;
    IF NOT FOUND THEN RETURN v_unavailable; END IF;
    SELECT * INTO v_doc FROM public.commerce_destination_v2_documents
      WHERE snapshot_ref = v_expected AND client_id = v_client AND owner_scope = p_ctx->'owner'
        AND purpose = 'checkout' AND evidence_disposition = 'available' FOR SHARE;
    IF NOT FOUND THEN RETURN v_unavailable; END IF;
    v_origins := public.subscription_destination_v2_origins(p_id);
    IF cardinality(v_origins) <> 1 OR (v_origins[1]).id IS DISTINCT FROM v_origin.id
      OR (v_origins[1]).client_id IS DISTINCT FROM v_client THEN
      RETURN v_unavailable;
    END IF;
    v_prior_acquisition := true;
  END LOOP;

  IF NOT p_recheck AND p_binding IS NULL THEN RETURN v_current; END IF;
  IF p_binding->'destinationDigest' IS DISTINCT FROM v_doc.binding->'destinationDigest' THEN
    RETURN public.commerce_destination_v2_refusal('digest', 'destinationDigest');
  END IF;
  IF p_recheck AND (p_revision IS NULL OR NOT public.subscription_destination_v2_service_valid(p_service)) THEN
    RETURN public.commerce_destination_v2_refusal('binding', CASE WHEN p_revision IS NULL THEN 'destination' ELSE 'selectedDelivery' END);
  END IF;
  v_field := CASE
    WHEN v_expected <> v_snapshot THEN 'destination.snapshotRef'
    WHEN p_binding->'policyRevision' IS DISTINCT FROM v_doc.binding->'policyRevision' THEN 'destination.policyRevision'
    WHEN p_recheck AND to_jsonb(p_revision) IS DISTINCT FROM v_current->'selectionRevision' THEN 'selectionRevision'
    WHEN p_recheck AND p_service IS DISTINCT FROM v_current->'service' THEN 'selectedDelivery'
  END;
  IF v_field IS NOT NULL THEN RETURN public.commerce_destination_v2_refusal('subscription_stale', v_field); END IF;
  v_selection := jsonb_build_object('kind', 'subscription', 'scopeRef', p_id, 'selectionRevision', v_current->'selectionRevision');
  v_current := (v_current - 'selectionRevision') || jsonb_build_object('selection', v_selection);
  IF p_recheck THEN RETURN v_current; END IF;
  RETURN v_current || jsonb_build_object('document', v_document, 'documentDigest', v_doc.document_digest, 'evidenceExpiresAt', NULL);
END;
$$;
