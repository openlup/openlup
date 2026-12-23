import { z } from 'zod';

export const shipmentTopic = z.enum(['item', 'quantity', 'cadence', 'date', 'address']);
const cycle = z.iso.datetime({ offset: true }).max(32).refine(value => !/\.\d{7}/u.test(value));
const suggestedAt = z.iso.datetime({ precision: 3 });
const shipment = z.strictObject({ subscriptionId: z.uuid(), nextCycleAt: cycle });
export const customerSupportInput = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('list'), shipment: shipment.optional() }),
  shipment.extend({ action: z.literal('shipment'), topic: shipmentTopic }),
  z.strictObject({ action: z.literal('address'), orderRef: z.uuid() }),
  z.strictObject({ action: z.literal('export') }),
  z.strictObject({ action: z.literal('erasure') }),
]);
// Position after the last row of a page: pending first, then newest first.
export const supportCursor = z.strictObject({ decided: z.boolean(), requestedAt: z.iso.datetime(), requestId: z.uuid() });
export const operatorSupportInput = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('list'), dateFor: z.uuid().optional(), requestId: z.uuid().optional(), after: supportCursor.optional() }),
  z.strictObject({ action: z.literal('forwarded'), dateFor: z.uuid().optional(), requestId: z.uuid(), suggestedAt: suggestedAt.optional() }),
  z.strictObject({ action: z.literal('declined'), dateFor: z.uuid().optional(), requestId: z.uuid() }),
]);
const receipt = z.strictObject({
  requestId: z.uuid(), requestedAt: z.iso.datetime(), status: z.enum(['pending', 'forwarded', 'declined']),
  actor: z.enum(['customer', 'operator']),
});
export const supportResult = z.strictObject({ requests: z.array(z.discriminatedUnion('kind', [
  receipt.extend({ kind: z.enum(['invoice', 'address', 'export', 'erasure']),
    entityId: z.uuid().nullable(), invoiceOrderRef: z.uuid().optional() }),
  receipt.extend({ kind: z.literal('shipment'), entityId: z.uuid(), nextCycleAt: cycle, topic: shipmentTopic,
    suggestedAt: suggestedAt.optional(), invoiceOrderRef: z.never().optional() })
    .refine(row => !row.suggestedAt || row.topic === 'date' && row.status === 'forwarded'),
])), next: supportCursor.nullable() });
export type SupportCursor = z.infer<typeof supportCursor>;
export type SupportRequest = z.infer<typeof supportResult>['requests'][number];
export type DateSuggestion = { requestId: string; entityId: string; nextCycleAt: string; suggestedAt: string };
export function shipmentTopics(pl: boolean) {
  return pl ? { item: 'Produkt', quantity: 'Liczba sztuk', cadence: 'Częstotliwość', date: 'Termin', address: 'Adres' }
    : { item: 'Item', quantity: 'Quantity', cadence: 'Frequency', date: 'Date', address: 'Address' };
}
/** `when` shows a timestamp to a buyer. The operator reads the original. */
export function describeRequest(r: SupportRequest, pl: boolean, when = (value: string) => value) {
  if (r.kind === 'shipment') {
    const status = pl ? {
      pending: 'Zgłoszenie czeka na ocenę sklepu.',
      forwarded: 'Obsługa przekazała sprawę dalej. Zmiana wymaga osobnego potwierdzenia przez klienta.',
      declined: 'Obsługa odrzuciła prośbę.',
    } : {
      pending: 'Awaiting store review.',
      forwarded: 'Staff forwarded the request. The buyer must review and confirm any change separately.',
      declined: 'Staff declined the request.',
    };
    return [pl ? 'Jedna przesyłka' : 'One shipment', shipmentTopics(pl)[r.topic],
      (pl ? 'Odnowienie ' : 'Renewal ') + when(r.nextCycleAt), (pl ? 'Subskrypcja ' : 'Subscription ') + r.entityId,
      (pl ? 'Zgłoszenie ' : 'Request ') + r.requestId, when(r.requestedAt), status[r.status],
      r.suggestedAt && (pl ? 'Proponowany termin ' : 'Suggested date ') + when(r.suggestedAt)].filter(Boolean).join(' · ');
  }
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
  return [name, r.requestId, r.entityId, when(r.requestedAt), status[r.status]].filter(Boolean).join(' · ');
}
