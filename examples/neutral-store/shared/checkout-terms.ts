import { isRecord } from './route-table.ts';

/** Read the host total and review lifetime without pulling the operation registry into a storefront. */
export function checkoutQuoteTotal(quote: {
  totalMinor: number; currency: string; expectedTotal?: unknown; validUntil?: unknown; checkoutScope?: unknown;
}) {
  const total = quote.expectedTotal;
  if (!isRecord(total) || total.amountMinor !== quote.totalMinor || total.currency !== quote.currency) return;
  const validUntil = typeof quote.validUntil === 'string' && quote.validUntil.trim() !== ''
    ? Date.parse(quote.validUntil)
    : Date.now() + 15 * 60_000;
  if (!Number.isFinite(validUntil) || validUntil <= Date.now()) return;
  return { validUntil, total: { amountMinor: quote.totalMinor, currency: quote.currency },
    checkoutScope: typeof quote.checkoutScope === 'string' ? quote.checkoutScope : undefined };
}

export function checkoutPaymentTerms(reviewed: { total: { amountMinor: number; currency: string }; checkoutScope?: string | undefined }) {
  return { expectedTotal: reviewed.total,
    ...(reviewed.checkoutScope === undefined ? {} : { checkoutScope: reviewed.checkoutScope }) };
}
