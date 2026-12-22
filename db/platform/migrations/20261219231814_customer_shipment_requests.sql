-- The host verifies the customer or staff session before reading request receipts.
CREATE FUNCTION public.customer_shipment_requests()
RETURNS TABLE (id uuid, client_id uuid, entity_id uuid, occurred_at timestamptz, kind text,
  command_digest bytea, details_digest bytea, topic text, next_cycle_at text, suggested_at text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
SELECT r.id, r.client_id, r.entity_id, r.occurred_at, r.entity_type,
  sha256(convert_to(r.payload->>'idempotencyKey','UTF8')),
  sha256(convert_to((r.payload - 'idempotencyKey')::text,'UTF8')),
  r.payload->>'topic', r.payload->>'nextCycleAt', d.payload->>'suggestedAt'
FROM public.customer_account_events r
LEFT JOIN public.customer_account_events d ON d.client_id=r.client_id AND d.entity_id=r.id
  AND d.event_type='operator.support_reviewed' AND d.entity_type='forwarded' AND r.payload->>'topic'='date'
WHERE r.event_type='customer.support_requested' AND r.entity_type='shipment';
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
