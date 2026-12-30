import { isRecord } from './route-table.ts';

/**
 * Moves the end of a quote to the clock of this device, so that every later check compares like with like. Each call
 * sends one uncached request and the host reads its clock for that request, so the send time is never later than the
 * host's reading: an offer cannot live longer here than there, also after a slow answer. `observedAt` is removed. The
 * end is no longer a host time then, and no second conversion can move it.
 */
export function quoteOnDeviceClock(value: unknown, sentAt: number): unknown {
  const observed = isRecord(value) && typeof value.observedAt === 'string' ? Date.parse(value.observedAt) : NaN;
  if (!isRecord(value) || !Number.isFinite(observed)) return value;
  const moved = <T extends Record<string, unknown>>(record: T): T => {
    const until = typeof record.validUntil === 'string' ? Date.parse(record.validUntil) : NaN;
    return Number.isFinite(until) ? { ...record, validUntil: new Date(until - observed + sentAt).toISOString() } : record;
  };
  const { observedAt: _hostTime, ...quote } = moved(value);
  return { ...quote, ...(isRecord(value.quoteView) ? { quoteView: moved(value.quoteView) } : {}) };
}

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
