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
 -- A cancelled order may retain the same contact digest. Check the locked
 -- order for new writes only, after receipt replay and privacy fences.
 IF purchase.status='cancelled' THEN
  RAISE EXCEPTION 'commerce_oms_shipping_address_order_cancelled' USING ERRCODE='55000'; END IF;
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
