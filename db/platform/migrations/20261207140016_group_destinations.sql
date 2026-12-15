-- An active group inherits the shared checkout destination until it makes
-- its own selection. Lock and recheck the original order and activation.
CREATE OR REPLACE FUNCTION public.subscription_destination_v2_origins(p_id uuid)
RETURNS public.subscription_activations[] LANGUAGE sql STABLE SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
  SELECT ARRAY(SELECT a FROM public.subscription_activations a WHERE (a.subscription_id = p_id
    OR EXISTS (SELECT 1 FROM public.subscription_purchase_group_links(NULL,p_id) g
      WHERE g.order_id=a.order_id AND g.status='active')) AND a.state = 'active' LIMIT 2);
$$;

-- Legacy claims resolve the same acquisition after any saved address or
-- direct subscription binding. A shipment keeps its own frozen document.
CREATE OR REPLACE FUNCTION public.commerce_read_destination(p_scope text,p_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE d public.commerce_destinations; o public.commerce_orders; s public.subscriptions;
 v_id uuid; v_client uuid; v_order uuid; origins public.subscription_activations[]; a public.subscription_activations;
 op public.subscription_renewal_operations; v_ref text; saved public.customer_saved_addresses;
BEGIN
 IF p_scope IS NULL OR p_scope NOT IN ('order','subscription','shipment') OR p_id IS NULL THEN
  RAISE EXCEPTION 'commerce_destination_invalid_scope' USING ERRCODE='22023'; END IF;
 IF p_scope='shipment' THEN
  PERFORM pg_advisory_xact_lock(hashtextextended('native-dispatch|'||p_id::text,0));
  SELECT order_id INTO v_order FROM public.fulfillment_shipments WHERE id=p_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'commerce_destination_parent_missing' USING ERRCODE='22023'; END IF;
  SELECT client_id INTO v_client FROM public.commerce_orders WHERE id=v_order;
  SELECT destination_id INTO v_id FROM public.commerce_destination_bindings WHERE shipment_id=p_id;
  IF v_id IS NULL THEN
   v_id:=(public.commerce_read_destination('order',v_order)->>'destinationId')::uuid;
   INSERT INTO public.commerce_destination_bindings(shipment_id,destination_id) VALUES(p_id,v_id);
  END IF;
 ELSIF p_scope='subscription' THEN
  SELECT * INTO s FROM public.subscriptions WHERE id=p_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'commerce_destination_parent_missing' USING ERRCODE='22023'; END IF;
  v_client:=s.client_id;
  IF s.shipping_saved_address_id IS NOT NULL THEN
   SELECT * INTO saved FROM public.customer_saved_addresses WHERE id=s.shipping_saved_address_id AND client_id=s.client_id;
   IF NOT FOUND THEN RAISE EXCEPTION 'commerce_destination_owner_mismatch' USING ERRCODE='22023'; END IF;
   -- A claim freezes a new immutable document; canonical bytes are never saved-row identity.
   INSERT INTO public.commerce_destinations(client_id,address)
   VALUES(s.client_id,jsonb_build_object('savedAddressId',saved.id,'recipientName',saved.recipient_name,
    'line1',saved.line1,'line2',saved.line2,'city',saved.city,'postalCode',saved.postal_code,'country',saved.country,
    'contactPhone',saved.contact_phone,'label',saved.label,'companyName',saved.company_name,'taxId',saved.tax_id,
    'deliveryNotes',saved.delivery_notes,'courierInstructions',saved.courier_instructions)) RETURNING * INTO d;
   RETURN jsonb_build_object('destinationId',d.id,'revision',d.revision,'clientId',d.client_id,'address',d.address);
  END IF;
  SELECT destination_id INTO v_id FROM public.commerce_destination_bindings WHERE subscription_id=p_id;
  IF v_id IS NULL THEN
   origins:=public.subscription_destination_v2_origins(p_id);
   IF cardinality(origins)>1 THEN RAISE EXCEPTION 'commerce_destination_origin_ambiguous' USING ERRCODE='23505'; END IF;
   IF cardinality(origins)=1 THEN
    a:=origins[1];
    SELECT * INTO o FROM public.commerce_orders WHERE id=a.order_id;
    IF a.client_id IS DISTINCT FROM v_client OR o.client_id IS DISTINCT FROM v_client THEN
     RAISE EXCEPTION 'commerce_destination_owner_mismatch' USING ERRCODE='22023'; END IF;
    SELECT id INTO v_id FROM public.commerce_destinations WHERE purchase_order_id=a.order_id;
   END IF;
  END IF;
 ELSE
  SELECT * INTO o FROM public.commerce_orders WHERE id=p_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'commerce_destination_parent_missing' USING ERRCODE='22023'; END IF;
  v_client:=o.client_id;
  SELECT destination_id INTO v_id FROM public.commerce_destination_bindings WHERE order_id=p_id;
  IF v_id IS NULL AND o.renewal_operation_id IS NOT NULL THEN
   SELECT * INTO op FROM public.subscription_renewal_operations WHERE id=o.renewal_operation_id;
   IF NOT FOUND OR op.operation_fingerprint IS DISTINCT FROM o.renewal_operation_fingerprint
    OR NOT EXISTS(SELECT 1 FROM public.subscriptions WHERE id=op.subscription_id AND client_id=v_client)
    OR NOT EXISTS(SELECT 1 FROM public.subscription_cycles WHERE id=o.subscription_cycle_id
      AND subscription_id=op.subscription_id AND renewal_operation_id=op.id
      AND renewal_operation_fingerprint=op.operation_fingerprint) THEN
    RAISE EXCEPTION 'commerce_destination_owner_mismatch' USING ERRCODE='22023'; END IF;
   v_ref:=op.cycle_snapshot#>>'{orderSnapshot,shippingAddressRef}';
   BEGIN v_id:=v_ref::uuid;
   EXCEPTION WHEN invalid_text_representation THEN
    RAISE EXCEPTION 'commerce_destination_frozen_ref_invalid' USING ERRCODE='22023'; END;
  ELSIF v_id IS NULL THEN
   SELECT id INTO v_id FROM public.commerce_destinations WHERE purchase_order_id=p_id;
  END IF;
 END IF;
 IF v_id IS NULL THEN RAISE EXCEPTION 'commerce_destination_unavailable' USING ERRCODE='22023'; END IF;
 SELECT * INTO d FROM public.commerce_destinations WHERE id=v_id;
 IF NOT FOUND OR d.client_id IS DISTINCT FROM v_client THEN
  RAISE EXCEPTION 'commerce_destination_owner_mismatch' USING ERRCODE='22023'; END IF;
 RETURN jsonb_build_object('destinationId',d.id,'revision',d.revision,'clientId',d.client_id,'address',d.address);
END; $$;

-- Lock the actual activation identified by the census. Its subscription_id
-- is the first activated child, which may be a sibling of the caller. The
-- subsequent census rechecks the caller's link under the order lock.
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
      AND subscription_id = v_origin.subscription_id
      AND client_id = v_client AND state = 'active' FOR SHARE;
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
      AND subscription_id = v_origin.subscription_id
      AND client_id = v_client AND state = 'active' FOR SHARE;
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

CREATE OR REPLACE FUNCTION public.subscription_destination_v2_current_for_edit(p_ctx jsonb, p_id uuid)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_client uuid := (p_ctx->>'clientId')::uuid;
  v_origins public.subscription_activations[];
  v_origin public.subscription_activations;
  v_snapshot uuid;
  v_bound boolean;
  v_unavailable constant jsonb := public.commerce_destination_v2_refusal('subscription_unavailable', 'subscriptionId');
BEGIN
  SELECT snapshot_ref INTO v_snapshot FROM public.subscription_destination_v2_selections WHERE subscription_id = p_id;
  IF FOUND THEN
    PERFORM 1 FROM public.commerce_destination_v2_documents WHERE snapshot_ref = v_snapshot FOR SHARE;
    RETURN public.subscription_destination_v2_current(p_ctx, p_id, ARRAY[]::public.subscription_activations[]);
  END IF;
  v_origins := public.subscription_destination_v2_origins(p_id);
  IF cardinality(v_origins) = 0 THEN RETURN '{}'::jsonb; END IF;
  IF cardinality(v_origins) <> 1 OR (v_origins[1]).client_id IS DISTINCT FROM v_client THEN RETURN v_unavailable; END IF;
  v_origin := v_origins[1];
  -- Order-first operations can already own the origin while waiting on the edit's parent guards.
  BEGIN
    PERFORM 1 FROM public.commerce_orders WHERE id = v_origin.order_id AND client_id = v_client FOR SHARE NOWAIT;
    IF NOT FOUND THEN RETURN v_unavailable; END IF;
    PERFORM 1 FROM public.subscription_activations WHERE id = v_origin.id AND order_id = v_origin.order_id
      AND subscription_id = v_origin.subscription_id
      AND client_id = v_client AND state = 'active' FOR SHARE NOWAIT;
    IF NOT FOUND THEN RETURN v_unavailable; END IF;
    SELECT snapshot_ref INTO v_snapshot FROM public.commerce_destination_v2_order_bindings
      WHERE order_id = v_origin.order_id FOR SHARE NOWAIT;
    v_bound := FOUND;
    IF v_bound THEN
      PERFORM 1 FROM public.commerce_destination_v2_documents WHERE snapshot_ref = v_snapshot
        AND client_id = v_client AND owner_scope = p_ctx->'owner' FOR SHARE NOWAIT;
      IF NOT FOUND THEN RETURN v_unavailable; END IF;
    END IF;
  EXCEPTION WHEN lock_not_available THEN
    RETURN public.commerce_destination_v2_refusal('busy', 'subscriptionId') ||
      '{"observed":"The acquisition evidence is locked.","cause":"Editing requires immediate shared locks on acquisition evidence."}'::jsonb;
  END;
  -- Recensus once all available guards are held, including when the binding was absent.
  v_origins := public.subscription_destination_v2_origins(p_id);
  IF cardinality(v_origins) <> 1 OR (v_origins[1]).id IS DISTINCT FROM v_origin.id THEN RETURN v_unavailable; END IF;
  IF NOT v_bound THEN RETURN '{}'::jsonb; END IF;
  RETURN public.subscription_destination_v2_current(p_ctx, p_id, v_origins);
END;
$$;

CREATE OR REPLACE FUNCTION public.customer_renewal_delivery_selection(p_subscription uuid,p_metadata jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE selection jsonb; owner_id uuid;
BEGIN
 p_metadata:=coalesce(p_metadata,'{}');
 IF p_metadata ? 'selectedDelivery' OR p_metadata#>'{runtimeFinalize,selectedDelivery}' IS NOT NULL THEN RETURN p_metadata; END IF;
 SELECT client_id INTO owner_id FROM public.subscriptions WHERE id=p_subscription;
 SELECT jsonb_build_object('kind',p.delivery_kind,'deliveryKind',p.delivery_kind,'providerKind',p.provider_ref,
  'carrierKind',p.carrier_kind,'carrierCode',p.carrier_code,'serviceCode',p.service_code,
  'pickupPoint',CASE WHEN p.delivery_kind='parcel-locker' THEN jsonb_build_object('id',p.pickup_point_id,'provider',p.carrier_kind,'name',p.pickup_point_name,'address',p.pickup_point_address) ELSE 'null'::jsonb END)
 INTO selection FROM public.customer_delivery_preferences p WHERE client_id=owner_id AND scope IN ('subscription','any')
 AND (delivery_kind='courier' OR (pickup_point_id IS NOT NULL AND pickup_point_name IS NOT NULL AND pickup_point_address IS NOT NULL))
 ORDER BY CASE scope WHEN 'subscription' THEN 0 ELSE 1 END,last_selected_at DESC,updated_at DESC LIMIT 1;
 IF selection IS NULL OR jsonb_typeof(selection)<>'object' THEN
  SELECT coalesce(o.metadata->'selectedDelivery',o.metadata#>'{runtimeFinalize,selectedDelivery}') INTO selection
  FROM public.commerce_orders o WHERE o.client_id=owner_id AND
   (EXISTS(SELECT 1 FROM public.subscription_cycles c WHERE c.id=o.subscription_cycle_id AND c.subscription_id=p_subscription)
    OR EXISTS(SELECT 1 FROM public.subscription_activations a WHERE a.order_id=o.id AND a.subscription_id=p_subscription)
    OR EXISTS(SELECT 1 FROM public.subscription_purchase_group_links(o.id,p_subscription) WHERE status='active'))
   AND (o.metadata ? 'selectedDelivery' OR o.metadata#>'{runtimeFinalize,selectedDelivery}' IS NOT NULL) ORDER BY o.created_at ASC LIMIT 1;
 END IF;
 IF selection IS NOT NULL AND jsonb_typeof(selection)='object' THEN RETURN p_metadata||jsonb_build_object('selectedDelivery',selection); END IF;
 RETURN p_metadata;
END; $$;
