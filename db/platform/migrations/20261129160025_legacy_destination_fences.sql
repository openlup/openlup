-- A same-order retained binding survives destination scrub and selects the retained workflow.
CREATE OR REPLACE FUNCTION public.commerce_oms_resolve_delivery_contact_v1(p_order_id uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE purchase public.commerce_orders; parcel public.fulfillment_shipments;
 customer public.clients; prior public.fulfillment_parcel_contacts; override_contact public.fulfillment_order_contacts;
 destination public.commerce_destinations; renewal public.subscription_renewal_operations;
 destination_id uuid; address jsonb; result jsonb; contact jsonb; baseline jsonb;
 scope text; frozen boolean; canonical boolean; refusal_hint text;
BEGIN
 IF p_order_id IS NULL THEN RAISE EXCEPTION 'commerce_oms_delivery_contact_invalid_input' USING ERRCODE='22023'; END IF;
 SELECT * INTO purchase FROM public.commerce_orders WHERE id=p_order_id;
 IF NOT FOUND THEN RAISE EXCEPTION 'commerce_oms_shipping_address_order_not_found' USING ERRCODE='22023'; END IF;
 SELECT * INTO parcel FROM public.fulfillment_shipments WHERE order_id=p_order_id ORDER BY sequence_no DESC,id DESC LIMIT 1;
 SELECT * INTO override_contact FROM public.fulfillment_order_contacts WHERE order_id=p_order_id;
 SELECT * INTO prior FROM public.fulfillment_parcel_contacts WHERE shipment_id=parcel.id;
 IF override_contact.erased_at IS NOT NULL OR prior.erased_at IS NOT NULL
  OR EXISTS(SELECT 1 FROM public.identity_privacy_erasures WHERE client_id=purchase.client_id) THEN
  RAISE EXCEPTION 'fulfillment_contact_erased' USING ERRCODE='55000'; END IF;
 baseline:=purchase.metadata#>'{runtimeFinalize,deliveryContact}';
 canonical:=override_contact.order_id IS NOT NULL OR purchase.metadata ? 'deliveryContactOverride'
  OR coalesce(purchase.metadata->'runtimeFinalize','{}') ? 'deliveryContact';
 scope:=CASE WHEN parcel.id IS NOT NULL AND prior.shipment_id IS NOT NULL THEN 'parcel'
  WHEN parcel.id IS NOT NULL THEN 'legacy_inferred'
  WHEN override_contact.order_id IS NOT NULL OR purchase.metadata ? 'deliveryContactOverride' THEN 'order_override'
  WHEN coalesce(purchase.metadata->'runtimeFinalize','{}') ? 'deliveryContact' THEN 'baseline'
  ELSE 'legacy_inferred' END;
 frozen:=scope IN ('parcel','order_override','baseline');
 contact:=CASE scope WHEN 'parcel' THEN prior.contact
  WHEN 'order_override' THEN CASE WHEN override_contact.order_id IS NOT NULL THEN override_contact.contact ELSE purchase.metadata->'deliveryContactOverride' END
  WHEN 'baseline' THEN baseline ELSE NULL END;
 -- Frozen authority never falls back to mutable customer or destination rows.
 IF NOT frozen AND NOT canonical THEN
  IF parcel.id IS NOT NULL THEN
   BEGIN address:=public.commerce_view_shipment_destination(parcel.id)->'address';
   EXCEPTION WHEN invalid_parameter_value THEN
    GET STACKED DIAGNOSTICS refusal_hint=PG_EXCEPTION_HINT;
    IF SQLERRM='commerce_destination_unavailable' AND refusal_hint='Use the authorized retained destination workflow.' THEN
     RAISE EXCEPTION 'fulfillment_contact_not_recorded' USING ERRCODE='22023', HINT=refusal_hint; END IF;
    RAISE;
   END;
  ELSE
   SELECT b.destination_id INTO destination_id FROM public.commerce_destination_bindings b WHERE b.order_id=p_order_id;
   IF destination_id IS NULL AND purchase.renewal_operation_id IS NOT NULL THEN
    SELECT * INTO renewal FROM public.subscription_renewal_operations WHERE id=purchase.renewal_operation_id;
    IF NOT FOUND OR renewal.operation_fingerprint IS DISTINCT FROM purchase.renewal_operation_fingerprint
     OR NOT EXISTS(SELECT 1 FROM public.subscriptions WHERE id=renewal.subscription_id AND client_id=purchase.client_id)
     OR NOT EXISTS(SELECT 1 FROM public.subscription_cycles WHERE id=purchase.subscription_cycle_id AND subscription_id=renewal.subscription_id
      AND renewal_operation_id=renewal.id AND renewal_operation_fingerprint=renewal.operation_fingerprint) THEN
     RAISE EXCEPTION 'commerce_destination_owner_mismatch' USING ERRCODE='22023'; END IF;
    BEGIN destination_id:=(renewal.cycle_snapshot#>>'{orderSnapshot,shippingAddressRef}')::uuid;
    EXCEPTION WHEN invalid_text_representation THEN RAISE EXCEPTION 'commerce_destination_frozen_ref_invalid' USING ERRCODE='22023'; END;
   ELSIF destination_id IS NULL THEN
    SELECT id INTO destination_id FROM public.commerce_destinations WHERE purchase_order_id=p_order_id;
   END IF;
   IF destination_id IS NULL THEN RAISE EXCEPTION 'commerce_destination_unavailable' USING ERRCODE='22023'; END IF;
   SELECT * INTO destination FROM public.commerce_destinations WHERE id=destination_id;
   IF NOT FOUND OR destination.client_id IS DISTINCT FROM purchase.client_id THEN
    RAISE EXCEPTION 'commerce_destination_owner_mismatch' USING ERRCODE='22023'; END IF;
   address:=destination.address;
  END IF;
  SELECT * INTO customer FROM public.clients WHERE id=purchase.client_id;
 END IF;
 result:=public.fulfillment_delivery_contact_resolution(jsonb_build_object(
  'frozenContactPresent',frozen,'frozenContact',contact,'orderCanonicalPresent',canonical,
  'selectedDeliveryCandidates',jsonb_build_array(parcel.metadata->'selectedDelivery',purchase.metadata->'selectedDelivery',purchase.metadata#>'{runtimeFinalize,selectedDelivery}',address->'selectedDelivery'),
  'channelOrderSnapshot',purchase.metadata->'channelOrderSnapshot',
  'recipientCandidates',CASE WHEN address ? 'savedAddressId' AND address->>'recipientName' IS NULL THEN jsonb_build_array(address->>'recipientName')
   ELSE jsonb_build_array(address->>'recipientName',concat_ws(' ',customer.first_name,customer.last_name),address->>'label') END,
  'phoneCandidates',jsonb_build_array(address->>'contactPhone',customer.phone),'legacyClientEmail',customer.email,
  'line1',address->>'line1','line2',address->>'line2','city',address->>'city','postalCode',address->>'postalCode','country',address->>'country',
  'deliveryInstructions',address->>'deliveryNotes','courierInstructions',address->>'courierInstructions'));
 contact:=result->'contact';
 IF result->>'disposition'='order_canonical_without_frozen' OR jsonb_typeof(contact) IS DISTINCT FROM 'object'
  OR contact->>'schemaVersion' IS DISTINCT FROM '1' OR coalesce(contact->>'revision','') !~ '^[1-9][0-9]*$'
  OR nullif(btrim(contact->>'source'),'') IS NULL THEN contact:=NULL; END IF;
 IF NOT frozen AND NOT canonical AND NOT coalesce((result->>'destinationComplete')::boolean,false) THEN
  RAISE EXCEPTION 'fulfillment_contact_not_recorded' USING ERRCODE='22023'; END IF;
 IF jsonb_typeof(baseline) IS DISTINCT FROM 'object' OR baseline->>'schemaVersion' IS DISTINCT FROM '1'
  OR coalesce(baseline->>'revision','') !~ '^[1-9][0-9]*$' OR nullif(btrim(baseline->>'source'),'') IS NULL THEN baseline:=NULL; END IF;
 IF EXISTS(SELECT 1 FROM public.commerce_destination_v2_order_bindings WHERE order_id=p_order_id) THEN
  RAISE EXCEPTION 'fulfillment_contact_not_recorded' USING ERRCODE='22023', HINT='Use the authorized retained destination workflow.'; END IF;
 RETURN jsonb_build_object('resolutionVersion',1,'scope',scope,'baseline',baseline,'contact',contact,
  'contactDigest',CASE WHEN contact IS NOT NULL THEN md5(contact::text) ELSE NULL END);
END; $$;

CREATE OR REPLACE FUNCTION public.commerce_oms_update_shipping_address(p_key text,p_order_id uuid,p_contact jsonb,p_actor_id uuid,p_metadata jsonb DEFAULT '{}')
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE receipt public.fulfillment_contact_correction_receipts; purchase public.commerce_orders; parcel public.fulfillment_shipments;
 operation public.commerce_order_operations; fingerprint text; latest_id uuid; resolution jsonb; current_contact jsonb; corrected jsonb;
 expected_revision integer; expected_digest text; revision integer; scope text; payload jsonb; response jsonb;
BEGIN
 SET LOCAL lock_timeout = '3s';
 IF p_key IS NULL OR btrim(p_key)='' OR length(p_key)<8 OR p_order_id IS NULL OR p_actor_id IS NULL
  OR jsonb_typeof(p_contact) IS DISTINCT FROM 'object'
  OR nullif(btrim(p_contact->>'recipientName'),'') IS NULL OR nullif(btrim(p_contact->>'contactEmail'),'') IS NULL
  OR nullif(btrim(p_contact->>'contactPhone'),'') IS NULL OR nullif(btrim(p_contact->>'line1'),'') IS NULL
  OR nullif(btrim(p_contact->>'city'),'') IS NULL OR nullif(btrim(p_contact->>'postalCode'),'') IS NULL
  OR nullif(btrim(p_contact->>'country'),'') IS NULL
  OR (coalesce(p_metadata,'{}') ? '_deliveryContactExpectedRevision' AND coalesce(p_metadata->>'_deliveryContactExpectedRevision','') !~ '^[1-9][0-9]*$')
  OR (coalesce(p_metadata,'{}') ? '_deliveryContactExpectedDigest' AND coalesce(p_metadata->>'_deliveryContactExpectedDigest','') !~ '^[0-9a-f]{32}$') THEN
  RAISE EXCEPTION 'commerce_oms_shipping_address_invalid_input' USING ERRCODE='22023'; END IF;
 expected_revision:=(p_metadata->>'_deliveryContactExpectedRevision')::integer;
 expected_digest:=p_metadata->>'_deliveryContactExpectedDigest';
 fingerprint:=md5(p_order_id::text||'|'||p_contact::text||'|'||p_actor_id::text||'|'||coalesce(p_metadata,'{}')::text);
 SELECT * INTO receipt FROM public.fulfillment_contact_correction_receipts WHERE idempotency_key=p_key FOR UPDATE;
 IF FOUND THEN
  IF receipt.erased_at IS NOT NULL OR EXISTS(SELECT 1 FROM public.identity_privacy_erasures WHERE client_id=receipt.client_id) THEN
   RAISE EXCEPTION 'fulfillment_contact_erased' USING ERRCODE='55000'; END IF;
  IF receipt.request_fingerprint=fingerprint AND receipt.response_payload IS NOT NULL THEN
   IF EXISTS(SELECT 1 FROM public.commerce_destination_v2_order_bindings WHERE order_id=receipt.order_id) THEN
    RAISE EXCEPTION 'fulfillment_contact_not_recorded' USING ERRCODE='22023', HINT='Use the authorized retained destination workflow.'; END IF;
   RETURN receipt.response_payload||jsonb_build_object('replayed',true,'result','replayed'); END IF;
  RAISE EXCEPTION 'commerce_oms_shipping_address_idempotency_conflict' USING ERRCODE='23505';
 END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('commerce-order-delivery|'||p_order_id::text,0));
 SELECT * INTO purchase FROM public.commerce_orders WHERE id=p_order_id;
 IF NOT FOUND THEN RAISE EXCEPTION 'commerce_oms_shipping_address_order_not_found' USING ERRCODE='22023'; END IF;
 SELECT * INTO parcel FROM public.fulfillment_shipments WHERE order_id=p_order_id ORDER BY sequence_no DESC,id DESC LIMIT 1;
 IF parcel.id IS NOT NULL THEN
  PERFORM pg_advisory_xact_lock(hashtextextended('native-dispatch|'||parcel.id::text,0));
  SELECT * INTO parcel FROM public.fulfillment_shipments WHERE id=parcel.id FOR UPDATE;
  SELECT * INTO purchase FROM public.commerce_orders WHERE id=p_order_id FOR UPDATE;
  SELECT id INTO latest_id FROM public.fulfillment_shipments WHERE order_id=p_order_id ORDER BY sequence_no DESC,id DESC LIMIT 1;
  IF purchase.id IS NULL OR parcel.order_id IS DISTINCT FROM purchase.id OR latest_id IS DISTINCT FROM parcel.id THEN
   RAISE EXCEPTION 'commerce_oms_delivery_contact_stale_revision' USING ERRCODE='40001'; END IF;
  PERFORM id FROM public.fulfillment_dispatch_refs WHERE shipment_id=parcel.id ORDER BY id FOR UPDATE;
  IF EXISTS(SELECT 1 FROM public.fulfillment_dispatch_refs WHERE shipment_id=parcel.id AND (status<>'draft' OR external_ref IS NOT NULL))
   OR EXISTS(SELECT 1 FROM public.shipment_external_refs WHERE shipment_id=parcel.id AND ref_role='dispatch')
   OR parcel.status NOT IN ('created','packed','label_pending') THEN
   RAISE EXCEPTION 'commerce_oms_delivery_contact_submission_started' USING ERRCODE='55000'; END IF;
  scope:='parcel';
 ELSE
  SELECT * INTO purchase FROM public.commerce_orders WHERE id=p_order_id FOR UPDATE;
  IF EXISTS(SELECT 1 FROM public.fulfillment_shipments WHERE order_id=p_order_id) THEN
   RAISE EXCEPTION 'commerce_oms_delivery_contact_stale_revision' USING ERRCODE='40001'; END IF;
  scope:='order';
 END IF;
 PERFORM id FROM public.clients WHERE id=purchase.client_id FOR KEY SHARE;
 IF EXISTS(SELECT 1 FROM public.identity_privacy_erasures WHERE client_id=purchase.client_id)
  OR EXISTS(SELECT 1 FROM public.fulfillment_order_contacts WHERE order_id=p_order_id AND erased_at IS NOT NULL)
  OR EXISTS(SELECT 1 FROM public.fulfillment_parcel_contacts WHERE shipment_id=parcel.id AND erased_at IS NOT NULL) THEN
  RAISE EXCEPTION 'fulfillment_contact_erased' USING ERRCODE='55000'; END IF;
 IF current_setting('transaction_isolation')<>'read committed' THEN
  RAISE EXCEPTION 'destination_isolation_unsupported' USING ERRCODE='22023', HINT='Retry the legacy write in a READ COMMITTED transaction.'; END IF;
 IF EXISTS(SELECT 1 FROM public.commerce_destination_v2_order_bindings WHERE order_id=p_order_id) THEN
  RAISE EXCEPTION 'fulfillment_contact_not_recorded' USING ERRCODE='22023', HINT='Use the authorized retained destination workflow.'; END IF;
 resolution:=public.commerce_oms_resolve_delivery_contact_v1(p_order_id);
 current_contact:=resolution->'contact';
 IF jsonb_typeof(current_contact) IS DISTINCT FROM 'object' OR coalesce(current_contact->>'revision','') !~ '^[1-9][0-9]*$' THEN
  RAISE EXCEPTION 'commerce_oms_delivery_contact_stale_revision' USING ERRCODE='40001'; END IF;
 revision:=(current_contact->>'revision')::integer;
 IF (expected_revision IS NOT NULL AND expected_revision IS DISTINCT FROM revision)
  OR (expected_digest IS NOT NULL AND expected_digest IS DISTINCT FROM md5(current_contact::text)) THEN
  RAISE EXCEPTION 'commerce_oms_delivery_contact_stale_revision' USING ERRCODE='40001'; END IF;
 corrected:=current_contact||jsonb_build_object('source',CASE WHEN scope='parcel' THEN 'oms_parcel_correction' ELSE 'oms_order_override' END,
  'revision',revision+1,'recipientName',btrim(p_contact->>'recipientName'),'contactEmail',btrim(lower(p_contact->>'contactEmail')),
  'contactPhone',btrim(p_contact->>'contactPhone'),'line1',btrim(p_contact->>'line1'),
  'line2',CASE WHEN p_contact ? 'line2' THEN nullif(btrim(p_contact->>'line2'),'') ELSE current_contact->>'line2' END,
  'city',btrim(p_contact->>'city'),'postalCode',btrim(p_contact->>'postalCode'),'country',upper(btrim(p_contact->>'country')),
  'deliveryInstructions',CASE WHEN p_contact ? 'deliveryInstructions' THEN nullif(btrim(p_contact->>'deliveryInstructions'),'') ELSE current_contact->>'deliveryInstructions' END,
  'courierInstructions',CASE WHEN p_contact ? 'courierInstructions' THEN nullif(btrim(p_contact->>'courierInstructions'),'') ELSE current_contact->>'courierInstructions' END);
 -- Claim only after every fence. A refused call leaves no receipt or audit row.
 INSERT INTO public.fulfillment_contact_correction_receipts(idempotency_key,order_id,client_id,shipment_id,request_fingerprint)
 VALUES(p_key,p_order_id,purchase.client_id,parcel.id,fingerprint);
 IF scope='parcel' THEN
  INSERT INTO public.fulfillment_parcel_contacts(shipment_id,client_id,contact) VALUES(parcel.id,purchase.client_id,corrected)
  ON CONFLICT(shipment_id) DO UPDATE SET contact=EXCLUDED.contact;
  -- Existing claim/begin fences compare this operational revision under the same lock.
  UPDATE public.fulfillment_dispatch_contexts SET contact_revision=jsonb_build_object(
   'schemaVersion',corrected->'schemaVersion','source',corrected->'source','revision',corrected->'revision') WHERE shipment_id=parcel.id;
 ELSE
  INSERT INTO public.fulfillment_order_contacts(order_id,client_id,contact) VALUES(p_order_id,purchase.client_id,corrected)
  ON CONFLICT(order_id) DO UPDATE SET contact=EXCLUDED.contact,updated_at=now();
 END IF;
 payload:=jsonb_build_object('scope',scope,'beforeRevision',revision,'afterRevision',revision+1,'contactDigest',md5(corrected::text),
  'metadata',coalesce(p_metadata,'{}')-'_deliveryContactExpectedRevision'-'_deliveryContactExpectedDigest','source','commerce.oms.v0');
 INSERT INTO public.commerce_order_operations(order_id,actor_id,operation_type,source,idempotency_key,payload)
 VALUES(p_order_id,p_actor_id,'shipping_address_updated','commerce.oms.v0',p_key||':operation',payload) RETURNING * INTO operation;
 response:=jsonb_build_object('contractVersion','commerce.v0','result','applied','scope',scope,'deliveryContact',corrected,
  'operation',jsonb_build_object('id',operation.id,'orderId',operation.order_id,'type',operation.operation_type,'holdId',operation.hold_id,
   'actorUserId',operation.actor_id,'occurredAt',operation.occurred_at,'payload',operation.payload),
  'address',jsonb_build_object('recipientName',corrected->>'recipientName','contactEmail',corrected->>'contactEmail','contactPhone',corrected->>'contactPhone',
   'line1',corrected->>'line1','line2',corrected->>'line2','city',corrected->>'city','postalCode',corrected->>'postalCode','country',corrected->>'country'),'replayed',false);
 UPDATE public.fulfillment_contact_correction_receipts SET response_payload=response,updated_at=now() WHERE idempotency_key=p_key;
 RETURN response;
END; $$;

CREATE OR REPLACE FUNCTION public.commerce_view_shipment_destination(p_shipment_id uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE d public.commerce_destinations; o public.commerce_orders; op public.subscription_renewal_operations;
 v_order uuid; v_id uuid; v_pinned boolean;
BEGIN
 IF p_shipment_id IS NULL THEN RAISE EXCEPTION 'commerce_destination_invalid_scope' USING ERRCODE='22023'; END IF;
 SELECT order_id INTO v_order FROM public.fulfillment_shipments WHERE id=p_shipment_id;
 IF NOT FOUND THEN RAISE EXCEPTION 'commerce_destination_parent_missing' USING ERRCODE='22023'; END IF;
 SELECT * INTO o FROM public.commerce_orders WHERE id=v_order;
 IF NOT FOUND THEN RAISE EXCEPTION 'commerce_destination_parent_missing' USING ERRCODE='22023'; END IF;
 IF EXISTS(SELECT 1 FROM public.commerce_destination_v2_order_bindings WHERE order_id=v_order) THEN
  RAISE EXCEPTION 'commerce_destination_unavailable' USING ERRCODE='22023', HINT='Use the authorized retained destination workflow.'; END IF;
 SELECT destination_id INTO v_id FROM public.commerce_destination_bindings WHERE shipment_id=p_shipment_id;
 v_pinned:=v_id IS NOT NULL;
 IF NOT v_pinned THEN
  SELECT destination_id INTO v_id FROM public.commerce_destination_bindings WHERE order_id=v_order;
  IF v_id IS NULL AND o.renewal_operation_id IS NOT NULL THEN
   SELECT * INTO op FROM public.subscription_renewal_operations WHERE id=o.renewal_operation_id;
   IF NOT FOUND OR op.operation_fingerprint IS DISTINCT FROM o.renewal_operation_fingerprint
    OR NOT EXISTS(SELECT 1 FROM public.subscriptions WHERE id=op.subscription_id AND client_id=o.client_id)
    OR NOT EXISTS(SELECT 1 FROM public.subscription_cycles WHERE id=o.subscription_cycle_id
      AND subscription_id=op.subscription_id AND renewal_operation_id=op.id
      AND renewal_operation_fingerprint=op.operation_fingerprint) THEN
    RAISE EXCEPTION 'commerce_destination_owner_mismatch' USING ERRCODE='22023'; END IF;
   BEGIN v_id:=(op.cycle_snapshot#>>'{orderSnapshot,shippingAddressRef}')::uuid;
   EXCEPTION WHEN invalid_text_representation THEN
    RAISE EXCEPTION 'commerce_destination_frozen_ref_invalid' USING ERRCODE='22023'; END;
  ELSIF v_id IS NULL THEN
   SELECT id INTO v_id FROM public.commerce_destinations WHERE purchase_order_id=v_order;
  END IF;
 END IF;
 IF v_id IS NULL THEN RAISE EXCEPTION 'commerce_destination_unavailable' USING ERRCODE='22023'; END IF;
 SELECT * INTO d FROM public.commerce_destinations WHERE id=v_id;
 IF NOT FOUND OR d.client_id IS DISTINCT FROM o.client_id THEN
  RAISE EXCEPTION 'commerce_destination_owner_mismatch' USING ERRCODE='22023'; END IF;
 RETURN pg_catalog.jsonb_build_object('destinationId',d.id,'revision',d.revision,'clientId',d.client_id,'address',d.address,'pinned',v_pinned);
END; $$;

CREATE OR REPLACE FUNCTION public.commerce_read_destination(p_scope text,p_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE d public.commerce_destinations; o public.commerce_orders; s public.subscriptions;
 v_checked boolean:=false;
 v_id uuid; v_client uuid; v_order uuid; v_count integer; a public.subscription_activations;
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
   -- Wait for any concurrent retained binding, then observe it in a fresh snapshot.
   PERFORM id FROM public.commerce_orders WHERE id=v_order FOR UPDATE;
   IF current_setting('transaction_isolation')<>'read committed' THEN
    RAISE EXCEPTION 'destination_isolation_unsupported' USING ERRCODE='22023', HINT='Retry the legacy write in a READ COMMITTED transaction.'; END IF;
   IF EXISTS(SELECT 1 FROM public.commerce_destination_v2_order_bindings WHERE order_id=v_order) THEN
    RAISE EXCEPTION 'commerce_destination_unavailable' USING ERRCODE='22023', HINT='Use the authorized retained destination workflow.'; END IF;
   v_checked:=true;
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
   SELECT count(*) INTO v_count FROM public.subscription_activations WHERE subscription_id=p_id AND state='active';
   IF v_count>1 THEN RAISE EXCEPTION 'commerce_destination_origin_ambiguous' USING ERRCODE='23505'; END IF;
   IF v_count=1 THEN
    SELECT * INTO a FROM public.subscription_activations WHERE subscription_id=p_id AND state='active';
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
 IF NOT v_checked AND EXISTS(SELECT 1 FROM public.commerce_destination_v2_order_bindings WHERE order_id=coalesce(v_order,o.id)) THEN
  RAISE EXCEPTION 'commerce_destination_unavailable' USING ERRCODE='22023', HINT='Use the authorized retained destination workflow.'; END IF;
 RETURN jsonb_build_object('destinationId',d.id,'revision',d.revision,'clientId',d.client_id,'address',d.address);
END; $$;

CREATE OR REPLACE FUNCTION public.commerce_register_order_destination(p_key text,p_order_id uuid,p_address jsonb,p_now timestamptz DEFAULT now())
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE d public.commerce_destinations; o public.commerce_orders; doc jsonb:='{}'; k text; value text; fp text;
BEGIN
 IF p_key IS NULL OR p_key<>btrim(p_key) OR length(p_key) NOT BETWEEN 8 AND 200
  OR p_now IS NULL OR NOT isfinite(p_now) OR p_order_id IS NULL OR jsonb_typeof(p_address) IS DISTINCT FROM 'object' THEN
  RAISE EXCEPTION 'commerce_destination_registration_invalid' USING ERRCODE='22023'; END IF;
 fp:=encode(sha256(convert_to(jsonb_build_object('orderId',p_order_id,'address',p_address)::text,'UTF8')),'hex');
 PERFORM pg_advisory_xact_lock(hashtextextended('commerce-destination:'||p_key,0));
 SELECT * INTO d FROM public.commerce_destinations WHERE registration_key=p_key;
 IF FOUND THEN
  IF d.registration_fingerprint<>fp OR d.purchase_order_id<>p_order_id THEN
   RAISE EXCEPTION 'commerce_destination_idempotency_conflict' USING ERRCODE='23505'; END IF;
  PERFORM id FROM public.commerce_orders WHERE id=p_order_id FOR UPDATE;
  IF current_setting('transaction_isolation')<>'read committed' THEN
   RAISE EXCEPTION 'destination_isolation_unsupported' USING ERRCODE='22023', HINT='Retry the legacy write in a READ COMMITTED transaction.'; END IF;
  IF EXISTS(SELECT 1 FROM public.commerce_destination_v2_order_bindings WHERE order_id=p_order_id) THEN
   RAISE EXCEPTION 'commerce_destination_registration_unavailable' USING ERRCODE='22023', HINT='Use the authorized retained destination workflow.'; END IF;
  RETURN jsonb_build_object('destinationId',d.id,'revision',d.revision,'clientId',d.client_id,'address',d.address);
 END IF;
 SELECT * INTO o FROM public.commerce_orders WHERE id=p_order_id FOR UPDATE;
 IF NOT FOUND OR o.client_id IS NULL OR o.renewal_operation_id IS NOT NULL OR o.status NOT IN ('pending_payment','paid') THEN
  RAISE EXCEPTION 'commerce_destination_registration_unavailable' USING ERRCODE='22023'; END IF;
 IF p_address-ARRAY['recipientName','line1','line2','city','postalCode','country','contactPhone','label','companyName','taxId','deliveryNotes','courierInstructions']<>'{}'::jsonb THEN
  RAISE EXCEPTION 'commerce_destination_address_invalid' USING ERRCODE='22023'; END IF;
 FOREACH k IN ARRAY ARRAY['recipientName','line1','line2','city','postalCode','country','contactPhone','label','companyName','taxId','deliveryNotes','courierInstructions'] LOOP
  value:=btrim(p_address->>k);
  IF k IN ('recipientName','line1','city','postalCode','country') OR p_address->k IS DISTINCT FROM 'null'::jsonb AND p_address ? k THEN
   IF jsonb_typeof(p_address->k) IS DISTINCT FROM 'string' OR length(value) NOT BETWEEN
    (CASE WHEN k='country' THEN 2 ELSE 1 END) AND (CASE WHEN k='country' THEN 3 WHEN k='postalCode' THEN 32 WHEN k IN ('contactPhone','taxId') THEN 64 WHEN k IN ('deliveryNotes','courierInstructions') THEN 500 ELSE 200 END) THEN
    RAISE EXCEPTION 'commerce_destination_address_invalid' USING ERRCODE='22023'; END IF;
  END IF;
  doc:=doc||jsonb_build_object(k,CASE WHEN k='country' THEN upper(value) ELSE value END);
 END LOOP;
 IF current_setting('transaction_isolation')<>'read committed' THEN
  RAISE EXCEPTION 'destination_isolation_unsupported' USING ERRCODE='22023', HINT='Retry the legacy write in a READ COMMITTED transaction.'; END IF;
 IF EXISTS(SELECT 1 FROM public.commerce_destination_v2_order_bindings WHERE order_id=p_order_id) THEN
  RAISE EXCEPTION 'commerce_destination_registration_unavailable' USING ERRCODE='22023', HINT='Use the authorized retained destination workflow.'; END IF;
 INSERT INTO public.commerce_destinations(client_id,address,purchase_order_id,registration_key,registration_fingerprint,created_at)
 VALUES(o.client_id,doc,o.id,p_key,fp,p_now) RETURNING * INTO d;
 INSERT INTO public.commerce_destination_bindings(order_id,destination_id,updated_at) VALUES(o.id,d.id,p_now);
 RETURN public.commerce_read_destination('order',o.id);
END; $$;

CREATE OR REPLACE FUNCTION public.subscription_change_shipping_destination(
 p_actor_id uuid,p_client_id uuid,p_key text,p_subscription_id uuid,p_payload jsonb,p_expected_version integer,p_now timestamptz DEFAULT now())
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE s public.subscriptions; r public.subscription_command_receipts; sh public.fulfillment_shipments;
 doc jsonb:='{}'; input jsonb; fp text; k text; value text; v_id uuid; event_id uuid;
 v_old uuid; v_operator boolean; answer jsonb; reason text; parcel_reason text; moved boolean:=false;
BEGIN
 IF p_actor_id IS NULL OR p_client_id IS NULL OR p_subscription_id IS NULL OR p_key IS NULL
  OR p_key<>btrim(p_key) OR length(p_key) NOT BETWEEN 8 AND 180 OR p_expected_version IS NULL OR p_expected_version<1
  OR p_now IS NULL OR NOT isfinite(p_now) OR jsonb_typeof(p_payload) IS DISTINCT FROM 'object' THEN
  RAISE EXCEPTION 'subscription_command_invalid_input' USING ERRCODE='22023'; END IF;
 v_operator:=p_payload->>'actorKind'='operator';
 IF coalesce(v_operator,false) THEN
  PERFORM public.communications_require_active_operator(p_actor_id);
  IF EXISTS(SELECT 1 FROM public.platform_control_operators WHERE principal_id=p_actor_id)
   OR NOT public.platform_human_membership_is_administrator(p_actor_id) THEN
   RAISE EXCEPTION 'customer_support_command_requires_human' USING ERRCODE='42501'; END IF;
 ELSIF NOT EXISTS(SELECT 1 FROM public.clients WHERE id=p_client_id AND principal_id=p_actor_id) THEN
  RAISE EXCEPTION 'subscription_command_forbidden' USING ERRCODE='42501';
 END IF;
 input:=jsonb_build_object('clientId',p_client_id,'subscriptionId',p_subscription_id,
  'action','change_shipping_address','payload',p_payload,'expectedVersion',p_expected_version);
 fp:=encode(sha256(convert_to(input::text,'UTF8')),'hex');
 PERFORM pg_advisory_xact_lock(hashtextextended(p_actor_id::text||':'||p_key,0));
 SELECT * INTO s FROM public.subscriptions WHERE id=p_subscription_id AND client_id=p_client_id FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'subscription_command_forbidden' USING ERRCODE='42501'; END IF;
 SELECT * INTO r FROM public.subscription_command_receipts WHERE actor_id=p_actor_id AND idempotency_key=p_key FOR UPDATE;
 IF FOUND THEN
  IF r.command_fingerprint<>fp THEN RAISE EXCEPTION 'subscription_command_idempotency_conflict' USING ERRCODE='23505'; END IF;
  IF r.status='refused' THEN RETURN r.result; END IF;
  RETURN r.result||jsonb_build_object('replayed',true);
 END IF;
 BEGIN
  IF s.template_version<>p_expected_version THEN reason:='version_conflict';
  ELSIF s.status NOT IN ('active','paused') THEN reason:='invalid_transition';
  ELSIF p_payload-ARRAY['newAddress','reason','actorKind']<>'{}'::jsonb
   OR coalesce(p_payload->>'actorKind','customer') NOT IN ('customer','operator')
   OR jsonb_typeof(p_payload->'newAddress') IS DISTINCT FROM 'object'
   OR (p_payload->'newAddress')-ARRAY['recipientName','line1','line2','city','postalCode','country','contactPhone']<>'{}'::jsonb THEN reason:='invalid_address'; END IF;
  IF reason IS NOT NULL THEN RAISE EXCEPTION '%',reason USING ERRCODE='P0001'; END IF;
  FOREACH k IN ARRAY ARRAY['recipientName','line1','line2','city','postalCode','country','contactPhone','label','companyName','taxId','deliveryNotes','courierInstructions'] LOOP
   value:=btrim(p_payload->'newAddress'->>k);
   IF k IN ('recipientName','line1','city','postalCode','country') OR p_payload->'newAddress' ? k THEN
    IF jsonb_typeof(p_payload->'newAddress'->k) IS DISTINCT FROM 'string' OR length(value) NOT BETWEEN
     (CASE WHEN k='country' THEN 2 ELSE 1 END) AND (CASE WHEN k='country' THEN 3 WHEN k='postalCode' THEN 32 WHEN k='contactPhone' THEN 64 ELSE 200 END) THEN
     RAISE EXCEPTION 'invalid_address' USING ERRCODE='P0001'; END IF;
   END IF;
   doc:=doc||jsonb_build_object(k,CASE WHEN k='country' THEN upper(value) ELSE value END);
  END LOOP;
  -- Address, unlike other commands, is allowed during dunning without a method.
  -- A claimed native snapshot owns the next cycle before its cycle row exists.
  IF EXISTS(SELECT 1 FROM public.subscription_renewal_operations WHERE subscription_id=s.id
   AND scheduled_at=s.next_cycle_at AND state IN ('claimed','reserved','attempt_prepared')) THEN
   RAISE EXCEPTION 'payment_blocked' USING ERRCODE='P0001'; END IF;
  BEGIN PERFORM public.subscription_lifecycle_assert_unlocked_cycle(s.id,s.next_cycle_at);
  EXCEPTION WHEN invalid_parameter_value THEN
   IF SQLERRM<>'subscription_lifecycle_payment_blocked' THEN RAISE; END IF;
   RAISE EXCEPTION 'payment_blocked' USING ERRCODE='P0001'; END;
  INSERT INTO public.commerce_destinations(client_id,address,created_at) VALUES(s.client_id,doc,p_now) RETURNING id INTO v_id;
  INSERT INTO public.commerce_destination_bindings(subscription_id,destination_id,updated_at) VALUES(s.id,v_id,p_now)
   ON CONFLICT(subscription_id) DO UPDATE SET destination_id=EXCLUDED.destination_id,updated_at=EXCLUDED.updated_at;
  UPDATE public.subscriptions SET shipping_saved_address_id=NULL,updated_at=p_now WHERE id=s.id;
  SELECT parcel.* INTO sh FROM public.fulfillment_shipments parcel
   JOIN public.commerce_orders o ON o.id=parcel.order_id JOIN public.subscription_cycles c ON c.id=o.subscription_cycle_id
   WHERE c.subscription_id=s.id AND o.client_id=s.client_id ORDER BY o.created_at DESC,parcel.sequence_no DESC,parcel.id DESC LIMIT 1;
  parcel_reason:=CASE WHEN sh.id IS NULL THEN 'no_current_parcel' WHEN NOT coalesce(v_operator,false) THEN 'customer_future_only' ELSE NULL END;
  IF sh.id IS NOT NULL THEN
   PERFORM pg_advisory_xact_lock(hashtextextended('native-dispatch|'||sh.id::text,0));
   SELECT * INTO sh FROM public.fulfillment_shipments WHERE id=sh.id FOR UPDATE;
   PERFORM id FROM public.commerce_orders WHERE id=sh.order_id FOR UPDATE;
   IF current_setting('transaction_isolation')<>'read committed' THEN
    RAISE EXCEPTION 'destination_isolation_unsupported' USING ERRCODE='22023', HINT='Retry the legacy write in a READ COMMITTED transaction.'; END IF;
   IF EXISTS(SELECT 1 FROM public.commerce_destination_v2_order_bindings WHERE order_id=sh.order_id) THEN
    parcel_reason:='retained_destination';
   ELSE
    BEGIN v_old:=(public.commerce_read_destination('shipment',sh.id)->>'destinationId')::uuid;
    EXCEPTION WHEN invalid_parameter_value THEN
     IF SQLERRM<>'commerce_destination_unavailable' THEN RAISE; END IF;
    END;
   END IF;
   IF parcel_reason IS NULL THEN
    IF EXISTS(SELECT 1 FROM public.fulfillment_dispatch_refs WHERE shipment_id=sh.id)
     OR EXISTS(SELECT 1 FROM public.commerce_fulfillment_provider_commands WHERE shipment_id=sh.id)
     OR EXISTS(SELECT 1 FROM public.fulfillment_provider_attempts WHERE shipment_id=sh.id) THEN parcel_reason:='dispatch_owned';
    ELSIF sh.status NOT IN ('created','packed','label_pending') THEN parcel_reason:='status_ineligible';
    ELSE
     INSERT INTO public.commerce_destination_bindings(order_id,destination_id,updated_at) VALUES(sh.order_id,v_id,p_now)
      ON CONFLICT(order_id) DO UPDATE SET destination_id=EXCLUDED.destination_id,updated_at=EXCLUDED.updated_at;
     INSERT INTO public.commerce_destination_bindings(shipment_id,destination_id,updated_at) VALUES(sh.id,v_id,p_now)
      ON CONFLICT(shipment_id) DO UPDATE SET destination_id=EXCLUDED.destination_id,updated_at=EXCLUDED.updated_at;
     UPDATE public.fulfillment_dispatch_contexts SET contact_revision=jsonb_build_object('schemaVersion',1,'source','commerce-destination:'||v_id::text,'revision',1) WHERE shipment_id=sh.id;
     moved:=true;
    END IF;
   END IF;
  END IF;
  INSERT INTO public.subscription_events(subscription_id,event_type,idempotency_key,payload,occurred_at)
   VALUES(s.id,'subscription.customer_self_service.change_shipping_address','command:'||encode(sha256(convert_to(p_actor_id::text||':'||p_key,'UTF8')),'hex'),
    jsonb_build_object('action','change_shipping_address','payload',jsonb_build_object('shippingAddressId',v_id)
     ||CASE WHEN p_payload ? 'reason' THEN jsonb_build_object('reason',p_payload->'reason') ELSE '{}'::jsonb END,
     'reason',NULLIF(p_payload->>'reason',''),
     'actorKind',CASE WHEN coalesce(v_operator,false) THEN 'operator' ELSE 'customer' END,'actorId',p_actor_id,
     'outcome',CASE WHEN moved THEN 'applied' ELSE 'applied_from_next_parcel' END,
     'appliesFrom',CASE WHEN moved THEN 'current_parcel' ELSE 'next_parcel' END,'futureDestinationId',v_id,
     'priceAgreementPolicy',jsonb_build_object('kind','lock_until_edit','proration','none','cycleEffect','future_unlocked_cycles_only')),p_now) RETURNING id INTO event_id;
  INSERT INTO public.outbox_events(aggregate_type,aggregate_id,event_type,idempotency_key,payload,metadata)
   VALUES('subscription',s.id,'subscription.address_changed','subscription.address_changed:'||event_id::text,
    jsonb_build_object('clientId',s.client_id,'subscriptionId',s.id,'action','change_shipping_address','nextCycleAt',s.next_cycle_at,
     'occurredAt',p_now,'sourceEventId',event_id,'outcome',CASE WHEN moved THEN 'applied' ELSE 'applied_from_next_parcel' END,
     'appliesFrom',CASE WHEN moved THEN 'current_parcel' ELSE 'next_parcel' END,'futureDestinationId',v_id),
    jsonb_build_object('source','subscription_change_shipping_destination')) ON CONFLICT(event_type,idempotency_key) DO NOTHING;
  answer:=jsonb_build_object('outcome',CASE WHEN moved THEN 'applied' ELSE 'applied_from_next_parcel' END,
   'appliesFrom',CASE WHEN moved THEN 'current_parcel' ELSE 'next_parcel' END,'futureDestinationId',v_id,'replayed',false,
   'subscriptionStatus',s.status,'nextCycleAt',s.next_cycle_at,'templateVersion',s.template_version,'eventId',event_id,'appliedBy',CASE WHEN coalesce(v_operator,false) THEN 'customer_self_service_delegate' END,
   'currentParcel',jsonb_build_object('outcome',CASE WHEN moved THEN 'updated' ELSE 'skipped' END,'reason',parcel_reason,
    'orderId',sh.order_id,'shipmentId',sh.id,'destinationId',CASE WHEN moved THEN v_id ELSE v_old END));
 EXCEPTION WHEN raise_exception THEN
  IF SQLERRM NOT IN ('version_conflict','invalid_transition','invalid_address','payment_blocked') THEN RAISE; END IF;
  reason:=SQLERRM;
  answer:=jsonb_build_object('outcome',CASE WHEN reason='version_conflict' THEN 'conflict' ELSE 'refused' END,'refusalCode',reason,'replayed',false);
 END;
 INSERT INTO public.subscription_command_receipts(actor_id,idempotency_key,subscription_id,client_id,command_fingerprint,command,result,status,created_at)
 VALUES(p_actor_id,p_key,s.id,s.client_id,fp,input-'payload'||jsonb_build_object('payloadFingerprint',encode(sha256(convert_to(p_payload::text,'UTF8')),'hex')),
  answer,CASE WHEN answer->>'outcome' IN ('refused','conflict') THEN 'refused' ELSE 'applied' END,p_now);
 RETURN answer;
END; $$;
