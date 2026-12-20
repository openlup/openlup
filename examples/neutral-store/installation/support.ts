// The installer owns the view. Preserve restricted access to event bodies.
export const installSupportView = (runtimeRole: string) => `
CREATE OR REPLACE VIEW public.starter_support_v1 WITH (security_barrier=true) AS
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
REVOKE ALL ON public.starter_support_v1 FROM PUBLIC;
GRANT SELECT ON public.starter_support_v1 TO "${runtimeRole.replaceAll('"', '""')}";
`;
