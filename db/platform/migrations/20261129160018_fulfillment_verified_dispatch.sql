CREATE OR REPLACE FUNCTION public.fulfillment_native_dispatch_refusal(p_shipment_id uuid,p_provider_key text)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE parcel public.fulfillment_shipments; purchase public.commerce_orders; contact jsonb; resolution jsonb; marked boolean;
BEGIN
 SELECT * INTO parcel FROM public.fulfillment_shipments WHERE id=p_shipment_id;
 SELECT * INTO purchase FROM public.commerce_orders WHERE id=parcel.order_id;
 IF EXISTS(SELECT 1 FROM public.fulfillment_dispatch_refs WHERE shipment_id=parcel.id AND external_ref IS NOT NULL) THEN
  RETURN 'provider_proof_requires_acknowledgement'; END IF;
 IF EXISTS(SELECT 1 FROM public.fulfillment_operator_attempts WHERE shipment_id=parcel.id AND provider_key=p_provider_key AND status='succeeded') THEN
  RETURN 'succeeded_provider_attempt_exists'; END IF;
 IF NOT public.fulfillment_parcel_reservations_covered(parcel.id) THEN RETURN 'dispatch_reservations_not_recorded'; END IF;
 IF NOT public.fulfillment_order_mode_proven(purchase.metadata#>>'{orderDraftSnapshot,context,mode}') THEN RETURN 'order_mode_unproven'; END IF;
 marked:=public.fulfillment_order_has_destination_v2(parcel.id,purchase.id);
 IF NOT marked AND (NOT EXISTS(SELECT 1 FROM public.fulfillment_parcel_contacts c WHERE c.shipment_id=parcel.id AND c.erased_at IS NULL AND jsonb_typeof(c.contact)='object')
  OR EXISTS(SELECT 1 FROM public.identity_privacy_erasures WHERE client_id=purchase.client_id)) THEN RETURN 'not_dispatchable'; END IF;
 IF NOT EXISTS(SELECT 1 FROM public.commerce_settlement_intents WHERE order_id=purchase.id AND status='settled') THEN RETURN 'payment_not_succeeded'; END IF;
 IF purchase.metadata#>>'{orderDraftSnapshot,context,mode}'='subscription_cycle'
  AND NOT EXISTS(SELECT 1 FROM public.subscription_cycles WHERE id=purchase.subscription_cycle_id AND status='paid') THEN RETURN 'subscription_cycle_not_paid'; END IF;
 IF purchase.status NOT IN ('paid','fulfillment_pending') OR parcel.status NOT IN ('created','label_pending')
  OR NOT EXISTS(SELECT 1 FROM public.fulfillment_ports WHERE port_key=parcel.port_key AND routable)
  OR EXISTS(SELECT 1 FROM public.commerce_order_holds WHERE order_id=purchase.id AND status='active')
  OR EXISTS(SELECT 1 FROM public.fulfillment_dispatch_refs WHERE shipment_id=parcel.id AND status<>'draft') THEN RETURN 'not_dispatchable'; END IF;
 IF marked THEN RETURN NULL; END IF;
 contact:=public.fulfillment_resolve_parcel_contact(parcel.id);
 resolution:=public.fulfillment_delivery_contact_resolve(jsonb_build_object('frozenContactPresent',true,'frozenContact',contact));
 IF NOT coalesce((resolution->>'carrierComplete')::boolean,false) OR
  coalesce(contact#>>'{selectedDelivery,providerKind}',contact#>>'{selectedDelivery,providerRef}') IS DISTINCT FROM p_provider_key THEN RETURN 'not_dispatchable'; END IF;
 RETURN NULL;
END; $$;

-- The order strength must cover the write lock acquired by either begin.
CREATE FUNCTION public.fulfillment_prelock_dispatch_order(p_order uuid)
RETURNS void LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
 PERFORM id FROM public.commerce_orders WHERE id=p_order FOR UPDATE NOWAIT;
EXCEPTION WHEN lock_not_available THEN
 RAISE EXCEPTION 'destination_busy' USING ERRCODE='55P03', DETAIL='orderId', HINT='Retry the same scoped operation.';
END; $$;

CREATE FUNCTION public.fulfillment_verified_dispatch_contact(p_shipment uuid,p_order uuid,p_provider text)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
DECLARE contact jsonb; key text;
BEGIN
 contact:=public.fulfillment_verify_marked_parcel_contact(p_shipment,p_order);
 IF contact#>>'{service,providerRef}' IS DISTINCT FROM p_provider THEN RETURN NULL; END IF;
 -- Match the dispatch evidence projection's opaque reference rule.
 FOREACH key IN ARRAY ARRAY['providerRef','carrierRef','serviceRef'] LOOP
  IF jsonb_typeof(contact->'service'->key) IS DISTINCT FROM 'string'
   OR (contact->'service'->>key) COLLATE "C" !~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$' THEN RETURN NULL; END IF;
 END LOOP;
 RETURN contact;
EXCEPTION WHEN invalid_parameter_value THEN
 IF SQLERRM IN ('destination_adapter_unsupported','destination_binding_invalid','destination_evidence_unavailable','destination_contact_incomplete','destination_digest_mismatch') THEN
  RETURN NULL;
 END IF;
 RAISE;
END; $$;

CREATE FUNCTION public.fulfillment_marked_dispatch_decision(p_shipment uuid,p_order uuid,p_provider text,p_revision jsonb,p_phase text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE contact jsonb;
BEGIN
 IF p_phase='edited' OR public.fulfillment_order_has_destination_v2(p_shipment,p_order) THEN
  PERFORM public.fulfillment_prelock_parcel(p_shipment,p_order);
  IF p_phase='lock' THEN RETURN true; END IF;
  IF p_phase IN ('begin','begin_lock') THEN PERFORM public.fulfillment_prelock_dispatch_order(p_order); END IF;
  IF p_phase='begin_lock' THEN RETURN true; END IF;
  IF p_phase IN ('prepare','edited') THEN
   PERFORM public.fulfillment_prelock_parcel_contact(p_shipment,p_order);
   RETURN public.fulfillment_order_has_destination_v2(p_shipment,p_order);
  END IF;
  contact:=public.fulfillment_verified_dispatch_contact(p_shipment,p_order,p_provider);
  IF contact IS NULL OR p_revision IS DISTINCT FROM
    jsonb_build_object('schemaVersion',contact->'schemaVersion','source',contact->'source','revision',contact->'revision') THEN RETURN false; END IF;
  IF p_phase='begin' THEN
   IF public.fulfillment_native_dispatch_refusal(p_shipment,p_provider) IS NOT NULL THEN RETURN false; END IF;
   BEGIN
    PERFORM id FROM public.commerce_fulfillment_provider_commands WHERE shipment_id=p_shipment
     AND provider_kind=p_provider AND command_kind='dispatch_create' ORDER BY id FOR UPDATE NOWAIT;
   EXCEPTION WHEN lock_not_available THEN
    RAISE EXCEPTION 'destination_busy' USING ERRCODE='55P03', DETAIL='shipmentId', HINT='Retry the same scoped operation.';
   END;
  END IF;
  RETURN true;
 END IF;
 RETURN NULL;
END; $$;

CREATE OR REPLACE FUNCTION public.fulfillment_dispatch_claim(p_key text, p_shipment uuid, p_order uuid, p_parcel text, p_mode text, p_evidence jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
DECLARE v_ref public.fulfillment_dispatch_refs%ROWTYPE; v_context public.fulfillment_dispatch_contexts%ROWTYPE; v_replayed boolean;
BEGIN
 PERFORM public.fulfillment_marked_dispatch_decision(p_shipment,p_order,NULL,NULL,'lock');
 PERFORM pg_advisory_xact_lock(hashtextextended('native-dispatch|' || p_shipment::text,0));
 PERFORM id FROM public.fulfillment_shipments WHERE id=p_shipment AND order_id=p_order FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'fulfillment_dispatch_identity_invalid' USING ERRCODE='22023'; END IF;
 SELECT * INTO v_context FROM public.fulfillment_dispatch_contexts WHERE shipment_id=p_shipment FOR UPDATE;
 IF NOT FOUND OR v_context.withheld THEN RETURN jsonb_build_object('kind','refused','refusal',jsonb_build_object('reason','withheld','phase','claim','retryable',false)); END IF;
 IF v_context.provider_ref IS DISTINCT FROM p_evidence->>'providerRef' THEN RETURN jsonb_build_object('kind','refused','refusal',jsonb_build_object('reason','provider_mismatch','phase','claim','retryable',false)); END IF;
 IF v_context.contact_revision IS DISTINCT FROM p_evidence->'contactRevision' THEN
  RETURN jsonb_build_object('kind','refused','refusal',jsonb_build_object('reason','contact_stale','phase','claim','retryable',true));
 END IF;
 IF p_evidence->>'commandFingerprint' IS NULL OR p_evidence->>'commandFingerprint' !~ '^[a-f0-9]{64}$' OR btrim(COALESCE(p_evidence->>'providerRef',''))='' THEN
  RAISE EXCEPTION 'fulfillment_dispatch_evidence_invalid' USING ERRCODE='22023';
 END IF;
 SELECT * INTO v_ref FROM public.fulfillment_dispatch_refs WHERE request_key=p_key OR shipment_id=p_shipment FOR UPDATE;
 v_replayed := FOUND;
 IF v_replayed THEN
  IF v_ref.request_key<>p_key OR v_ref.shipment_id<>p_shipment OR v_ref.order_id<>p_order OR v_ref.parcel_ref IS DISTINCT FROM p_parcel OR v_ref.evidence->>'providerRef' IS DISTINCT FROM p_evidence->>'providerRef' THEN
   RAISE EXCEPTION 'fulfillment_dispatch_key_conflict' USING ERRCODE='23505';
  END IF;
 END IF;
 IF (NOT v_replayed OR (v_ref.status='draft' AND v_ref.external_ref IS NULL))
  AND public.fulfillment_marked_dispatch_decision(p_shipment,p_order,p_evidence->>'providerRef',p_evidence->'contactRevision','claim') IS FALSE THEN
  RETURN jsonb_build_object('kind','refused','refusal',jsonb_build_object('reason','not_dispatchable','phase','claim','retryable',false));
 END IF;
 IF v_replayed THEN
  IF v_ref.status='draft' AND v_ref.external_ref IS NULL THEN
   v_replayed := v_ref.evidence IS NOT DISTINCT FROM p_evidence
    AND (v_ref.mode=p_mode OR (v_ref.mode IN ('stage','live') AND p_mode='shadow'));
   UPDATE public.fulfillment_dispatch_refs SET evidence=p_evidence,
    mode=CASE WHEN v_ref.mode IN ('stage','live') AND p_mode='shadow' THEN v_ref.mode ELSE p_mode END,
    remap_count=CASE WHEN v_ref.evidence IS DISTINCT FROM p_evidence THEN 1 ELSE remap_count END,
    updated_at=CASE WHEN v_replayed THEN updated_at ELSE now() END
    WHERE id=v_ref.id RETURNING * INTO v_ref;
  ELSIF v_ref.evidence->>'commandFingerprint' IS DISTINCT FROM p_evidence->>'commandFingerprint' OR v_ref.mode<>p_mode THEN
   RAISE EXCEPTION 'fulfillment_dispatch_key_conflict' USING ERRCODE='23505';
  END IF;
 ELSE
  INSERT INTO public.fulfillment_dispatch_refs(request_key,shipment_id,order_id,parcel_ref,mode,evidence)
  VALUES(p_key,p_shipment,p_order,p_parcel,p_mode,p_evidence) RETURNING * INTO v_ref;
 END IF;
 RETURN jsonb_build_object('kind','claimed','record',public.fulfillment_dispatch_read(v_ref,v_replayed));
END;
$$;

CREATE OR REPLACE FUNCTION public.fulfillment_dispatch_begin(p_id uuid,p_fingerprint text)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
DECLARE v_ref public.fulfillment_dispatch_refs%ROWTYPE; v_revision jsonb; marked boolean;
BEGIN
 SELECT * INTO v_ref FROM public.fulfillment_dispatch_refs WHERE id=p_id;
 IF NOT FOUND THEN RAISE EXCEPTION 'fulfillment_dispatch_missing' USING ERRCODE='22023'; END IF;
 PERFORM public.fulfillment_marked_dispatch_decision(v_ref.shipment_id,v_ref.order_id,NULL,NULL,'lock');
 PERFORM pg_advisory_xact_lock(hashtextextended('native-dispatch|' || v_ref.shipment_id::text,0));
 PERFORM id FROM public.fulfillment_shipments WHERE id=v_ref.shipment_id FOR UPDATE;
 SELECT * INTO v_ref FROM public.fulfillment_dispatch_refs WHERE id=p_id FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'fulfillment_dispatch_missing' USING ERRCODE='22023'; END IF;
 SELECT contact_revision INTO v_revision FROM public.fulfillment_dispatch_contexts WHERE shipment_id=v_ref.shipment_id FOR UPDATE;
 IF v_ref.status='draft' AND v_revision IS DISTINCT FROM v_ref.evidence->'contactRevision' THEN
  RETURN jsonb_build_object('kind','refused','refusal',jsonb_build_object('reason','contact_stale','phase','begin','retryable',true));
 END IF;
 IF v_ref.evidence->>'commandFingerprint' IS DISTINCT FROM p_fingerprint THEN RAISE EXCEPTION 'fulfillment_dispatch_fingerprint_conflict' USING ERRCODE='23505'; END IF;
 IF v_ref.status<>'draft' THEN RETURN jsonb_build_object('kind','begun','record',public.fulfillment_dispatch_read(v_ref,true),'begun',false,'replayed',true); END IF;
 marked:=public.fulfillment_marked_dispatch_decision(v_ref.shipment_id,v_ref.order_id,v_ref.evidence->>'providerRef',v_ref.evidence->'contactRevision','begin');
 IF marked IS FALSE THEN
  RETURN jsonb_build_object('kind','refused','refusal',jsonb_build_object('reason','not_dispatchable','phase','begin','retryable',false));
 END IF;
 PERFORM id FROM public.commerce_orders WHERE id=v_ref.order_id FOR UPDATE;
 PERFORM id FROM public.fulfillment_shipments WHERE id=v_ref.shipment_id FOR UPDATE;
 IF EXISTS (SELECT 1 FROM public.fulfillment_dispatch_contexts WHERE shipment_id=v_ref.shipment_id AND (withheld OR provider_ref IS DISTINCT FROM v_ref.evidence->>'providerRef'))
 OR NOT EXISTS (SELECT 1 FROM public.commerce_orders WHERE id=v_ref.order_id AND status IN ('paid','fulfillment_pending'))
 OR NOT EXISTS (SELECT 1 FROM public.fulfillment_shipments shipment JOIN public.fulfillment_ports port USING(port_key) WHERE shipment.id=v_ref.shipment_id AND shipment.status IN ('created','label_pending') AND port.routable)
 OR EXISTS (SELECT 1 FROM public.commerce_order_holds WHERE order_id=v_ref.order_id AND status='active') THEN
  RETURN jsonb_build_object('kind','refused','refusal',jsonb_build_object('reason','not_dispatchable','phase','begin','retryable',false));
 END IF;
 IF (public.fulfillment_supersede_no_effect_commands(v_ref.shipment_id,v_ref.evidence->>'providerRef')->>'blockedCount')::integer>0 THEN
  RETURN jsonb_build_object('kind','refused','refusal',jsonb_build_object('reason','not_dispatchable','phase','begin','retryable',false));
 END IF;
 IF v_ref.mode='shadow' THEN RAISE EXCEPTION 'fulfillment_dispatch_shadow_submission' USING ERRCODE='22023'; END IF;
 UPDATE public.fulfillment_dispatch_refs SET status='submitting',outcome=CASE WHEN marked THEN NULL ELSE outcome END,updated_at=now() WHERE id=p_id RETURNING * INTO v_ref;
 RETURN jsonb_build_object('kind','begun','record',public.fulfillment_dispatch_read(v_ref),'begun',true,'replayed',false);
END;
$$;

CREATE OR REPLACE FUNCTION public.fulfillment_native_dispatch_begin(p_id uuid,p_fingerprint text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE ref public.fulfillment_dispatch_refs; purchase public.commerce_orders; reason text; marked boolean;
BEGIN
 SELECT * INTO ref FROM public.fulfillment_dispatch_refs WHERE id=p_id;
 IF NOT FOUND THEN RAISE EXCEPTION 'fulfillment_dispatch_missing' USING ERRCODE='22023'; END IF;
 PERFORM public.fulfillment_marked_dispatch_decision(ref.shipment_id,ref.order_id,NULL,NULL,'lock');
 PERFORM pg_advisory_xact_lock(hashtextextended('native-dispatch|'||ref.shipment_id::text,0));
 PERFORM id FROM public.fulfillment_shipments WHERE id=ref.shipment_id FOR UPDATE;
 SELECT * INTO ref FROM public.fulfillment_dispatch_refs WHERE id=p_id FOR UPDATE;
 IF ref.status<>'draft' THEN RETURN public.fulfillment_dispatch_begin(p_id,p_fingerprint); END IF;
 marked:=public.fulfillment_marked_dispatch_decision(ref.shipment_id,ref.order_id,NULL,NULL,'begin_lock');
 SELECT * INTO purchase FROM public.commerce_orders WHERE id=ref.order_id FOR UPDATE;
 reason:=public.fulfillment_native_dispatch_refusal(ref.shipment_id,ref.evidence->>'providerRef');
 IF reason IS NOT NULL THEN RETURN jsonb_build_object('kind','refused','refusal',jsonb_build_object('reason',reason,'phase','begin','retryable',false)); END IF;
 IF marked IS NULL THEN UPDATE public.fulfillment_dispatch_refs SET outcome=NULL WHERE id=p_id; END IF;
 RETURN public.fulfillment_dispatch_begin(p_id,p_fingerprint);
END; $$;

CREATE FUNCTION public.fulfillment_read_dispatch_candidate(p_shipment_id uuid,p_provider_key text,p_nowait boolean)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
DECLARE parcel public.fulfillment_shipments; purchase public.commerce_orders; ref public.fulfillment_dispatch_refs;
 contact jsonb; lines jsonb; candidate jsonb; reason text; marked boolean;
BEGIN
 SELECT order_id INTO parcel.order_id FROM public.fulfillment_shipments WHERE id=p_shipment_id;
 IF NOT FOUND THEN RAISE EXCEPTION 'fulfillment_preparation_shipment_missing' USING ERRCODE='22023'; END IF;
 marked:=public.fulfillment_order_has_destination_v2(p_shipment_id,parcel.order_id);
 IF marked OR p_nowait THEN PERFORM public.fulfillment_prelock_parcel(p_shipment_id,parcel.order_id); END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('native-dispatch|'||p_shipment_id::text,0));
 SELECT * INTO parcel FROM public.fulfillment_shipments WHERE id=p_shipment_id FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'fulfillment_preparation_shipment_missing' USING ERRCODE='22023'; END IF;
 SELECT * INTO purchase FROM public.commerce_orders WHERE id=parcel.order_id;
 candidate:=jsonb_build_object('requestKey',parcel.create_idempotency_key,'fulfillmentRef',parcel.id,'orderRef',parcel.order_id,
  'orderNumber',purchase.metadata->>'orderNumber','parcelRef',NULL);
 SELECT * INTO ref FROM public.fulfillment_dispatch_refs WHERE shipment_id=parcel.id;
 IF FOUND AND ref.external_ref IS NOT NULL AND ref.status IN ('created','uncertain') AND ref.mode IN ('stage','live') AND ref.evidence->>'providerRef'=p_provider_key THEN
  -- ACK repair needs identity only. It precedes all contact preparation and admission.
  RETURN candidate||jsonb_build_object('recovery',true,'recoveryIdentity',jsonb_build_object(
   'requestKey',ref.request_key,'dispatchRef',ref.id,'fulfillmentRef',ref.shipment_id,'orderRef',ref.order_id,
   'parcelRef',ref.parcel_ref,'externalRef',ref.external_ref,'mode',ref.mode,'providerRef',p_provider_key));
 END IF;
 IF marked OR p_nowait THEN
  PERFORM public.fulfillment_prelock_parcel_contact(parcel.id,parcel.order_id);
  marked:=public.fulfillment_order_has_destination_v2(parcel.id,parcel.order_id);
 END IF;
 IF marked THEN
  contact:=public.fulfillment_verified_dispatch_contact(parcel.id,parcel.order_id,p_provider_key);
  IF contact IS NULL THEN RAISE EXCEPTION 'not_dispatchable' USING ERRCODE='22023'; END IF;
 END IF;
 reason:=public.fulfillment_native_dispatch_refusal(parcel.id,p_provider_key);
 IF reason IS NOT NULL THEN RAISE EXCEPTION '%',reason USING ERRCODE='22023'; END IF;
 IF NOT marked THEN contact:=public.fulfillment_resolve_parcel_contact(parcel.id); END IF;
 SELECT jsonb_agg(jsonb_build_object('skuRef',sku,'title',title,'quantity',quantity,
  'productRef',product_snapshot->>'productRef','packRef',product_snapshot->>'packRef',
  'lotRef',product_snapshot->>CASE WHEN marked THEN 'lotRef' ELSE 'lotNumber' END,'expirationDate',product_snapshot->>'expirationDate') ORDER BY id) INTO lines
 FROM public.fulfillment_parcel_lines WHERE shipment_id=parcel.id;
 IF lines IS NULL THEN RAISE EXCEPTION 'commerce_fulfillment_missing_order_items' USING ERRCODE='22023'; END IF;
 RETURN candidate||jsonb_build_object('contact',contact,'lines',lines)
  ||CASE WHEN marked THEN jsonb_build_object('verifiedDestination',true) ELSE '{}'::jsonb END;
END; $$;

CREATE OR REPLACE FUNCTION public.fulfillment_native_dispatch_read_candidate(p_shipment_id uuid,p_provider_key text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN RETURN public.fulfillment_read_dispatch_candidate(p_shipment_id,p_provider_key,false); END; $$;

CREATE FUNCTION public.fulfillment_native_dispatch_candidates(p_port_key text,p_provider_key text,p_limit integer)
RETURNS TABLE(response jsonb) LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE candidate record; prepared jsonb; emitted integer:=0; later boolean:=false;
BEGIN
 FOR candidate IN
  SELECT s.id FROM public.fulfillment_shipments s JOIN public.commerce_orders o ON o.id=s.order_id
  LEFT JOIN public.fulfillment_dispatch_refs r ON r.shipment_id=s.id
  WHERE s.port_key=p_port_key AND s.status IN ('created','label_pending') AND
  ((r.external_ref IS NOT NULL AND r.mode IN ('stage','live') AND r.status IN ('created','uncertain') AND r.evidence->>'providerRef'=p_provider_key)
  OR (o.status IN ('paid','fulfillment_pending') AND (r.id IS NULL OR (r.status='draft' AND r.external_ref IS NULL))
   AND EXISTS(SELECT 1 FROM public.commerce_settlement_intents i WHERE i.order_id=o.id AND i.status='settled')
   AND NOT EXISTS(SELECT 1 FROM public.commerce_order_holds h WHERE h.order_id=o.id AND h.status='active')))
  ORDER BY s.created_at,s.id
 LOOP
  BEGIN
   prepared:=public.fulfillment_read_dispatch_candidate(candidate.id,p_provider_key,later);
  EXCEPTION WHEN invalid_parameter_value OR lock_not_available THEN
   IF (SQLSTATE='55P03' AND SQLERRM='destination_busy') OR (SQLSTATE='22023' AND SQLERRM IN (
    'not_dispatchable','fulfillment_preparation_shipment_missing','provider_proof_requires_acknowledgement',
    'succeeded_provider_attempt_exists','dispatch_reservations_not_recorded','order_mode_unproven',
    'payment_not_succeeded','subscription_cycle_not_paid','commerce_oms_replacement_delivery_contact_invalid',
    'commerce_fulfillment_missing_order_items')) THEN later:=true; CONTINUE; END IF;
   RAISE;
  END;
  later:=true;
  IF prepared IS NULL THEN CONTINUE; END IF;
  response:=prepared; RETURN NEXT; emitted:=emitted+1;
  IF emitted>=greatest(1,least(coalesce(p_limit,25),100)) THEN EXIT; END IF;
 END LOOP;
END;
$$;

CREATE OR REPLACE FUNCTION public.fulfillment_native_dispatch_candidate_ids(p_port_key text,p_provider_key text,p_limit integer)
RETURNS TABLE(shipment_id uuid) LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
 RETURN QUERY SELECT (response->>'fulfillmentRef')::uuid
 FROM public.fulfillment_native_dispatch_candidates(p_port_key,p_provider_key,p_limit);
END; $$;

CREATE FUNCTION public.fulfillment_dispatch_recover_ack(p_expected jsonb,p_intake_channel text)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
DECLARE ref public.fulfillment_dispatch_refs; accepted jsonb; shipment uuid := (p_expected->>'fulfillmentRef')::uuid;
BEGIN
 IF current_setting('transaction_isolation') <> 'read committed' THEN
  RAISE EXCEPTION 'destination_isolation_unsupported' USING ERRCODE='22023';
 END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('native-dispatch|'||shipment::text,0));
 PERFORM id FROM public.fulfillment_shipments WHERE id=shipment FOR UPDATE;
 SELECT * INTO ref FROM public.fulfillment_dispatch_refs WHERE id=(p_expected->>'dispatchRef')::uuid FOR UPDATE;
 accepted:=ref.acceptance;
 IF NOT FOUND OR ref.mode NOT IN ('stage','live') OR ref.status NOT IN ('created','uncertain')
  OR public.fulfillment_dispatch_read(ref)-'replayed' IS DISTINCT FROM p_expected-ARRAY['replayed','acceptance','outcome']
  OR accepted IS DISTINCT FROM p_expected->'acceptance' OR accepted->>'kind' IS DISTINCT FROM 'accepted'
  OR accepted->'evidence' IS DISTINCT FROM ref.evidence OR accepted->>'externalRef' IS DISTINCT FROM ref.external_ref
  OR btrim(coalesce(ref.external_ref,''))='' OR btrim(coalesce(accepted->>'providerAttemptKey',''))=''
  OR btrim(coalesce(accepted->>'labelKey',''))='' OR accepted->>'providerAttemptKey'=accepted->>'labelKey'
  OR (accepted ? 'receiptKey' AND accepted->'receiptKey' IS DISTINCT FROM accepted->'labelKey') THEN
  RAISE EXCEPTION 'fulfillment_dispatch_ack_key_conflict' USING ERRCODE='23505';
 END IF;
 IF ref.status='uncertain' THEN
  accepted:=accepted||'{"recovery":{"source":"persisted_acceptance","proof":"persisted_external_ref","noProviderPost":true}}'::jsonb;
 END IF;
 RETURN public.fulfillment_dispatch_finish(ref.id,accepted,true,p_intake_channel);
END; $$;

REVOKE ALL ON FUNCTION public.fulfillment_prelock_dispatch_order(uuid), public.fulfillment_verified_dispatch_contact(uuid,uuid,text), public.fulfillment_read_dispatch_candidate(uuid,text,boolean), public.fulfillment_marked_dispatch_decision(uuid,uuid,text,jsonb,text), public.fulfillment_native_dispatch_candidates(text,text,integer), public.fulfillment_dispatch_recover_ack(jsonb,text) FROM PUBLIC;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='anon') THEN
  EXECUTE 'REVOKE ALL ON FUNCTION public.fulfillment_prelock_dispatch_order(uuid), public.fulfillment_verified_dispatch_contact(uuid,uuid,text), public.fulfillment_read_dispatch_candidate(uuid,text,boolean), public.fulfillment_marked_dispatch_decision(uuid,uuid,text,jsonb,text), public.fulfillment_native_dispatch_candidates(text,text,integer), public.fulfillment_dispatch_recover_ack(jsonb,text) FROM anon;';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='authenticated') THEN
  EXECUTE 'REVOKE ALL ON FUNCTION public.fulfillment_prelock_dispatch_order(uuid), public.fulfillment_verified_dispatch_contact(uuid,uuid,text), public.fulfillment_read_dispatch_candidate(uuid,text,boolean), public.fulfillment_marked_dispatch_decision(uuid,uuid,text,jsonb,text), public.fulfillment_native_dispatch_candidates(text,text,integer), public.fulfillment_dispatch_recover_ack(jsonb,text) FROM authenticated;';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='service_role') THEN
  EXECUTE 'REVOKE ALL ON FUNCTION public.fulfillment_prelock_dispatch_order(uuid), public.fulfillment_verified_dispatch_contact(uuid,uuid,text), public.fulfillment_read_dispatch_candidate(uuid,text,boolean) FROM service_role;';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='service_role') THEN
  EXECUTE 'GRANT EXECUTE ON FUNCTION public.fulfillment_marked_dispatch_decision(uuid,uuid,text,jsonb,text), public.fulfillment_native_dispatch_candidates(text,text,integer), public.fulfillment_dispatch_recover_ack(jsonb,text) TO service_role;';
END IF; END; $$;
