-- The host verifies the customer or staff session before reading request receipts.
CREATE FUNCTION public.customer_shipment_requests()
RETURNS TABLE (id uuid, client_id uuid, entity_id uuid, occurred_at timestamptz, kind text,
  command_digest bytea, details_digest bytea, topic text, next_cycle_at text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
SELECT id, client_id, entity_id, occurred_at, entity_type,
  sha256(convert_to(payload->>'idempotencyKey','UTF8')),
  sha256(convert_to((payload - 'idempotencyKey')::text,'UTF8')),
  payload->>'topic', payload->>'nextCycleAt'
FROM public.customer_account_events
WHERE event_type='customer.support_requested' AND entity_type='shipment';
$$;

REVOKE ALL ON FUNCTION public.customer_shipment_requests() FROM PUBLIC;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
  EXECUTE 'REVOKE ALL ON FUNCTION public.customer_shipment_requests() FROM anon';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
  EXECUTE 'REVOKE ALL ON FUNCTION public.customer_shipment_requests() FROM authenticated';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
  EXECUTE 'GRANT EXECUTE ON FUNCTION public.customer_shipment_requests() TO service_role';
END IF; END; $$;
