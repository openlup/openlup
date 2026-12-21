import { z } from 'zod';

export const customerSupportInput = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('list') }),
  z.strictObject({ action: z.literal('address'), orderRef: z.uuid() }),
  z.strictObject({ action: z.literal('export') }),
  z.strictObject({ action: z.literal('erasure') }),
]);
// Position after the last row of a page: pending first, then newest first.
export const supportCursor = z.strictObject({ decided: z.boolean(), requestedAt: z.iso.datetime(), requestId: z.uuid() });
export const operatorSupportInput = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('list'), requestId: z.uuid().optional(), after: supportCursor.optional() }),
  z.strictObject({ action: z.enum(['forwarded', 'declined']), requestId: z.uuid() }),
]);
export const supportResult = z.strictObject({ requests: z.array(z.strictObject({
  requestId: z.uuid(), kind: z.enum(['invoice', 'address', 'export', 'erasure']),
  entityId: z.uuid().nullable(), requestedAt: z.iso.datetime(), status: z.enum(['pending', 'forwarded', 'declined']),
  actor: z.enum(['customer', 'operator']), invoiceOrderRef: z.uuid().optional(),
})), next: supportCursor.nullable() });
export type SupportCursor = z.infer<typeof supportCursor>;
export type SupportRequest = z.infer<typeof supportResult>['requests'][number];
export function describeRequest(r: SupportRequest, pl: boolean) {
  const name = pl ? { invoice: 'Korekta faktury', address: 'Zmiana adresu', export: 'Eksport', erasure: 'Usunięcie danych' }[r.kind]
    : { invoice: 'Invoice correction', address: 'Address correction', export: 'Export', erasure: 'Erasure' }[r.kind];
  const status = pl ? {
    pending: 'Klient zgłosił prośbę. Oczekuje na ocenę sklepu.',
    forwarded: 'Obsługa przekazała sprawę dalej. Poczekaj na potwierdzenie realizacji.',
    declined: 'Obsługa odrzuciła prośbę. Skontaktuj się ze sklepem.',
  } : {
    pending: 'Customer submitted. Awaiting store review.',
    forwarded: 'Staff forwarded. Wait for confirmation of completion.',
    declined: 'Staff declined. Contact the store.',
  };
  return [name, r.requestId, r.entityId, r.requestedAt, status[r.status]].filter(Boolean).join(' · ');
}
