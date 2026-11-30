-- Match the resolver's lock order and refuse contention before its blocking calls.
CREATE FUNCTION public.fulfillment_prelock_parcel(p_shipment_id uuid,p_order_id uuid)
RETURNS void LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NOT pg_try_advisory_xact_lock(hashtextextended('native-dispatch|'||p_shipment_id::text,0)) THEN
    RAISE lock_not_available;
  END IF;
  PERFORM id FROM public.fulfillment_shipments WHERE id=p_shipment_id AND order_id=p_order_id FOR UPDATE NOWAIT;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'destination_evidence_unavailable' USING ERRCODE='22023', DETAIL='shipmentId',
      HINT='Re-obtain evidence through the authenticated owner.';
  END IF;
EXCEPTION WHEN lock_not_available THEN
  RAISE EXCEPTION 'destination_busy' USING ERRCODE='55P03', DETAIL='shipmentId', HINT='Retry the same scoped operation.';
END;
$$;

CREATE FUNCTION public.fulfillment_prelock_parcel_contact(p_shipment_id uuid,p_order_id uuid)
RETURNS void LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  owner_id uuid;
  busy_field text := 'orderId';
BEGIN
  SELECT client_id INTO owner_id FROM public.commerce_orders WHERE id=p_order_id FOR KEY SHARE NOWAIT;
  busy_field := 'shipmentId';
  PERFORM id FROM public.clients WHERE id=owner_id FOR KEY SHARE NOWAIT;
  PERFORM shipment_id FROM public.fulfillment_parcel_contacts WHERE shipment_id=p_shipment_id FOR UPDATE NOWAIT;
EXCEPTION WHEN lock_not_available THEN
  RAISE EXCEPTION 'destination_busy' USING ERRCODE='55P03', DETAIL=busy_field, HINT='Retry the same scoped operation.';
END;
$$;

CREATE FUNCTION public.fulfillment_verify_marked_parcel_contact(p_shipment_id uuid,p_order_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  evidence jsonb;
BEGIN
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'destination_isolation_unsupported' USING ERRCODE = '22023';
  END IF;
  -- An unmarked pair must never enter the legacy resolver or take parcel guards.
  IF public.fulfillment_order_has_destination_v2(p_shipment_id,p_order_id) IS TRUE THEN
    PERFORM public.fulfillment_prelock_parcel(p_shipment_id,p_order_id);
    PERFORM public.fulfillment_prelock_parcel_contact(p_shipment_id,p_order_id);
    IF public.fulfillment_order_has_destination_v2(p_shipment_id,p_order_id) IS TRUE THEN
      evidence := public.fulfillment_resolve_parcel_contact(p_shipment_id);
      -- The frozen contact must carry the typed revision of the installed projection.
      IF evidence @> '{"schemaVersion":2,"source":"destination_binding","revision":1}'::jsonb THEN
        RETURN evidence;
      END IF;
    END IF;
  END IF;
  RAISE EXCEPTION 'destination_evidence_unavailable' USING ERRCODE='22023', DETAIL='shipmentId',
    HINT='Re-obtain evidence through the authenticated owner.';
END;
$$;

REVOKE ALL ON FUNCTION public.fulfillment_prelock_parcel(uuid,uuid), public.fulfillment_prelock_parcel_contact(uuid,uuid), public.fulfillment_verify_marked_parcel_contact(uuid,uuid) FROM PUBLIC;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='anon') THEN
  EXECUTE 'REVOKE ALL ON FUNCTION public.fulfillment_prelock_parcel(uuid,uuid), public.fulfillment_prelock_parcel_contact(uuid,uuid), public.fulfillment_verify_marked_parcel_contact(uuid,uuid) FROM anon;';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='authenticated') THEN
  EXECUTE 'REVOKE ALL ON FUNCTION public.fulfillment_prelock_parcel(uuid,uuid), public.fulfillment_prelock_parcel_contact(uuid,uuid), public.fulfillment_verify_marked_parcel_contact(uuid,uuid) FROM authenticated;';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='service_role') THEN
  EXECUTE 'REVOKE ALL ON FUNCTION public.fulfillment_prelock_parcel(uuid,uuid), public.fulfillment_prelock_parcel_contact(uuid,uuid), public.fulfillment_verify_marked_parcel_contact(uuid,uuid) FROM service_role;';
END IF; END; $$;
