-- Restricted receipt projection. The application authenticates each customer or operator.
CREATE FUNCTION public.customer_support_receipts()
RETURNS TABLE (id uuid, client_id uuid, entity_id uuid, occurred_at timestamptz, kind text,
  command_digest bytea, details_digest bytea)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
SELECT id, client_id, entity_id, occurred_at, 'invoice'::text AS kind,
  sha256(convert_to(payload->>'idempotencyKey','UTF8')) AS command_digest,
  sha256(convert_to((payload - 'invoiceRef' - 'idempotencyKey')::text,'UTF8')) AS details_digest
FROM public.customer_account_events
WHERE event_type='customer.invoice_correction_requested' AND entity_type='accounting_document'
UNION ALL
SELECT id, client_id, entity_id, occurred_at, entity_type,
  sha256(convert_to(payload->>'idempotencyKey','UTF8')), NULL::bytea
FROM public.customer_account_events
WHERE (event_type='customer.support_requested' AND entity_type IN ('address','export','erasure'))
   OR (event_type='operator.support_reviewed' AND entity_type IN ('declined','forwarded'));
$$;

REVOKE ALL ON FUNCTION public.customer_support_receipts() FROM PUBLIC;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
  EXECUTE 'REVOKE ALL ON FUNCTION public.customer_support_receipts() FROM anon';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
  EXECUTE 'REVOKE ALL ON FUNCTION public.customer_support_receipts() FROM authenticated';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
  EXECUTE 'GRANT EXECUTE ON FUNCTION public.customer_support_receipts() TO service_role';
END IF; END; $$;
