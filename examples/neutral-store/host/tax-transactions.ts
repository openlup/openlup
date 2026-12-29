import { isDeepStrictEqual } from 'node:util';
import { orderOwner } from './job-admission.ts';
import type { Pool, PoolClient } from 'pg';
import type { PgQueryExecutor } from '@openlup/platform/data';
import {
  CAPTURE_REVIEW_RESULT_KIND,
  createPostgresOrderRefunds,
  type OrderRefundCommand,
  type OrderRefundReceipt,
  PROTECTED_FAILURE_RESULT_KIND,
  type NormalizedProviderPaymentWebhook,
  type PaymentWebhookControlPort,
} from '@openlup/platform/payments';
import { makeTaxQuoteRequest, verifyTaxQuoteRequest, verifyTaxQuoteResult } from '@openlup/platform/tax';
import { buildTaxPostingSnapshot, resolveSubscriptionDestinationForTax, stripePaymentCapabilities } from './us-exclusive-tax.ts';
import { makeStripeTaxRequestDigest, verifyRenewalTaxProbe } from '@openlup/platform/tax/stripe';
import { taxReverseRequestV1Schema, type TaxQuoteRequestV1, type TaxQuoteResultV1, type TaxCapabilitiesV1, type TaxCommitRequestV1, type TaxReverseRequestV1 } from '@openlup/platform/tax/contracts';
import type { CommittedUsTaxOriginal, CommittedUsTaxUnit, PersistedTaxPostingSnapshot, UsTaxLifecycleBridge } from './us-exclusive-tax.ts';
import { isRecord } from '../shared/offer.ts';

export { verifyRenewalTaxProbe };

export interface TaxTransactionRecord {
  id: string;
  orderId: string;
  taxCalculationId: string | null;
  status: 'pending' | 'committed' | 'reversed';
  providerTransactionRef: string | null;
  providerReversalRef: string | null;
  committedAt: string | null;
  reversedAt: string | null;
  replayed?: boolean;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export async function recordPendingTaxTransaction(
  db: PgQueryExecutor,
  orderId: string,
  taxCalculationId: string | null,
): Promise<TaxTransactionRecord> {
  const { rows } = await db.query(
    'SELECT public.tax_transaction_record_pending($1::uuid, $2::uuid) AS row',
    [orderId, taxCalculationId],
  );
  return rows[0]?.row as TaxTransactionRecord;
}

export async function readTaxTransaction(
  db: PgQueryExecutor,
  orderId: string,
): Promise<TaxTransactionRecord | null> {
  const { rows } = await db.query(
    'SELECT public.tax_transaction_read($1::uuid) AS row',
    [orderId],
  );
  return (rows[0]?.row as TaxTransactionRecord | null | undefined) ?? null;
}

interface OrderTaxRow {
  successor?: { installationRef: string; snapshot: PersistedTaxPostingSnapshot; capturedAt: string; result: Extract<TaxQuoteResultV1, { kind: 'final' }> };
  id: string;
  status: string;
  currency_code: string;
  total_amount_minor: number | string;
  tax_calculation_id: string | null;
  subscription_cycle_id: string | null;
  metadata: Record<string, unknown> | null;
}

function isSubscriptionOrder(order: OrderTaxRow): boolean {
  if (order.subscription_cycle_id !== null) return true;
  const quoteSnapshot = isRecord(order.metadata) && isRecord(order.metadata.quoteSnapshot) ? order.metadata.quoteSnapshot : null;
  const quote = quoteSnapshot && isRecord(quoteSnapshot.quote) ? quoteSnapshot.quote : null;
  const context = quote && isRecord(quote.context) ? quote.context : null;
  return context?.mode === 'subscription';
}

function readTaxEvidenceDigest(order: OrderTaxRow): string | null {
  const quoteSnapshot = isRecord(order.metadata) && isRecord(order.metadata.quoteSnapshot) ? order.metadata.quoteSnapshot : null;
  const quote = quoteSnapshot && isRecord(quoteSnapshot.quote) ? quoteSnapshot.quote : null;
  const context = quote && isRecord(quote.context) ? quote.context : null;
  if (typeof context?.taxEvidenceDigest === 'string' && context.taxEvidenceDigest.length > 0) {
    return context.taxEvidenceDigest;
  }
  const cycleSnapshot = isRecord(order.metadata) && isRecord(order.metadata.cycleSnapshot) ? order.metadata.cycleSnapshot : null;
  const pricingSnapshot = cycleSnapshot && isRecord(cycleSnapshot.pricingSnapshot) ? cycleSnapshot.pricingSnapshot : null;
  return typeof pricingSnapshot?.taxEvidenceDigest === 'string' && pricingSnapshot.taxEvidenceDigest.length > 0
    ? pricingSnapshot.taxEvidenceDigest
    : null;
}

function nonEmptyText(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function nonNegativeMinor(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function parsePersistedTaxPostingSnapshot(raw: unknown): PersistedTaxPostingSnapshot | null {
  if (!isRecord(raw) || !isRecord(raw.scope)) return null;
  const { scope } = raw;
  if (
    !nonEmptyText(scope.adapter)
    || !nonEmptyText(scope.adapterVersion)
    || !nonEmptyText(scope.accountRef)
    || (scope.mode !== 'test' && scope.mode !== 'live')
    || !nonEmptyText(raw.calculationRef)
    || !nonEmptyText(raw.evidenceDigest)
    || !nonEmptyText(raw.taxDate)
    || !nonEmptyText(raw.calculatedAt)
    || !nonEmptyText(raw.expiresAt)
    || !nonEmptyText(raw.currency)
    || !nonNegativeMinor(raw.payableMinor)
    || typeof raw.reportable !== 'boolean'
    || !Array.isArray(raw.lines)
  ) {
    return null;
  }
  const lines: Array<{
    lineKey: string;
    originalPositionRef: string;
    taxClass: string;
    netMinor: number;
    taxMinor: number;
  }> = [];
  for (const item of raw.lines) {
    if (
      !isRecord(item)
      || !nonEmptyText(item.lineKey)
      || !nonEmptyText(item.originalPositionRef)
      || !nonEmptyText(item.taxClass)
      || !nonNegativeMinor(item.netMinor)
      || !nonNegativeMinor(item.taxMinor)
    ) {
      return null;
    }
    lines.push({
      lineKey: item.lineKey,
      originalPositionRef: item.originalPositionRef,
      taxClass: item.taxClass,
      netMinor: item.netMinor,
      taxMinor: item.taxMinor,
    });
  }
  let shipping: PersistedTaxPostingSnapshot['shipping'] = null;
  if (raw.shipping !== null && raw.shipping !== undefined) {
    if (
      !isRecord(raw.shipping)
      || !nonEmptyText(raw.shipping.originalPositionRef)
      || !nonEmptyText(raw.shipping.taxClass)
      || !nonNegativeMinor(raw.shipping.netMinor)
      || !nonNegativeMinor(raw.shipping.taxMinor)
    ) {
      return null;
    }
    shipping = {
      originalPositionRef: raw.shipping.originalPositionRef,
      taxClass: raw.shipping.taxClass,
      netMinor: raw.shipping.netMinor,
      taxMinor: raw.shipping.taxMinor,
    };
  }
  return {
    scope: {
      adapter: scope.adapter,
      adapterVersion: scope.adapterVersion,
      accountRef: scope.accountRef,
      mode: scope.mode,
    },
    calculationRef: raw.calculationRef,
    evidenceDigest: raw.evidenceDigest,
    taxDate: raw.taxDate,
    calculatedAt: raw.calculatedAt,
    expiresAt: raw.expiresAt,
    currency: raw.currency,
    payableMinor: raw.payableMinor,
    reportable: raw.reportable,
    lines,
    shipping,
  };
}

function matchesOrderPostingSnapshot(order: OrderTaxRow, persisted: PersistedTaxPostingSnapshot | null): persisted is PersistedTaxPostingSnapshot {
  if (!persisted) return false;
  const orderTotalMinor = Number(order.total_amount_minor);
  if (persisted.currency !== order.currency_code || persisted.payableMinor !== orderTotalMinor) return false;
  const positions = persisted.shipping ? [...persisted.lines, persisted.shipping] : persisted.lines;
  // Only a reportable snapshot is posted position by position; a non-reportable one may carry payable fees outside its positions.
  if (persisted.reportable
    && positions.reduce((sum, position) => sum + position.netMinor + position.taxMinor, 0) !== persisted.payableMinor) return false;
  const cycleSnapshot = isRecord(order.metadata) && isRecord(order.metadata.cycleSnapshot) ? order.metadata.cycleSnapshot : null;
  const pricingSnapshot = cycleSnapshot && isRecord(cycleSnapshot.pricingSnapshot) ? cycleSnapshot.pricingSnapshot : null;
  const cycleDigest = typeof pricingSnapshot?.taxEvidenceDigest === 'string' && pricingSnapshot.taxEvidenceDigest.length > 0
    ? pricingSnapshot.taxEvidenceDigest
    : null;
  if (order.successor) return isDeepStrictEqual(order.successor.snapshot, persisted);
  if (cycleDigest && persisted.evidenceDigest !== cycleDigest) return false;
  const quoteSnapshot = isRecord(order.metadata) && isRecord(order.metadata.quoteSnapshot) ? order.metadata.quoteSnapshot : null;
  const quote = quoteSnapshot && isRecord(quoteSnapshot.quote) ? quoteSnapshot.quote : null;
  const quoteContext = quote && isRecord(quote.context) ? quote.context : null;
  const quoteCalcId = typeof quoteContext?.taxCalculationId === 'string' ? quoteContext.taxCalculationId : null;
  if (quoteContext?.taxPostingSnapshot === undefined) {
    if (quoteCalcId && order.tax_calculation_id && quoteCalcId !== order.tax_calculation_id) return false;
    return true;
  }
  // A checkout snapshot travels in the accepted quote. Its context digest seals the platform
  // evaluation, not the adapter evidence, so bind the snapshot to the quote's calculation and tax.
  if (quoteCalcId === null || quoteCalcId !== order.tax_calculation_id) return false;
  const taxTotal = isRecord(quote?.taxTotal) ? quote.taxTotal : null;
  if (taxTotal?.currency !== persisted.currency
    || taxTotal.amountMinor !== positions.reduce((sum, position) => sum + position.taxMinor, 0)) return false;
  return persisted.shipping === null || persisted.shipping.originalPositionRef === `shipping:${persisted.calculationRef}`;
}

export function readPersistedTaxPostingSnapshot(order: Pick<OrderTaxRow, 'metadata'>): PersistedTaxPostingSnapshot | null {
  const quoteSnapshot = isRecord(order.metadata) && isRecord(order.metadata.quoteSnapshot) ? order.metadata.quoteSnapshot : null;
  const quote = quoteSnapshot && isRecord(quoteSnapshot.quote) ? quoteSnapshot.quote : null;
  const context = quote && isRecord(quote.context) ? quote.context : null;
  const fromQuote = parsePersistedTaxPostingSnapshot(context?.taxPostingSnapshot);
  if (fromQuote) return fromQuote;
  const cycleSnapshot = isRecord(order.metadata) && isRecord(order.metadata.cycleSnapshot) ? order.metadata.cycleSnapshot : null;
  const pricingSnapshot = cycleSnapshot && isRecord(cycleSnapshot.pricingSnapshot) ? cycleSnapshot.pricingSnapshot : null;
  return parsePersistedTaxPostingSnapshot(pricingSnapshot?.taxPostingSnapshot);
}

function readTransactionRef(order: OrderTaxRow): string {
  if (isRecord(order.metadata) && typeof order.metadata.renewalIdentityKey === 'string' && order.metadata.renewalIdentityKey.trim().length > 0) {
    return order.metadata.renewalIdentityKey.trim();
  }
  return `sale:${order.id}`;
}

function buildCommittedOriginal(input: {
  providerTransactionRef: string;
  positions?: readonly { originalPositionRef: string; postedPositionRef: string }[];
  snapshot: PersistedTaxPostingSnapshot;
  marketPack: Pick<UsTaxLifecycleBridge['marketPack'], 'taxCodes'>;
}): CommittedUsTaxOriginal {
  const { providerTransactionRef, positions, snapshot, marketPack } = input;
  const postedByOriginal = positions ? new Map(positions.map(pos => [pos.originalPositionRef, pos.postedPositionRef])) : null;
  const units: CommittedUsTaxUnit[] = [];

  for (let index = 0; index < snapshot.lines.length; index += 1) {
    const line = snapshot.lines[index]!;
    const postedPositionRef = postedByOriginal
      ? postedByOriginal.get(line.originalPositionRef)
      : `hydrated_line:${providerTransactionRef}:${index}`;
    const taxCode = marketPack.taxCodes[line.taxClass];
    if (!postedPositionRef || !taxCode) {
      throw new Error('tax_transaction_position_mapping_incomplete');
    }
    units.push({
      kind: 'line',
      originalPositionRef: line.originalPositionRef,
      postedPositionRef,
      taxCode,
      remainingNetMinor: line.netMinor,
      remainingTaxMinor: line.taxMinor,
    });
  }

  if (snapshot.shipping) {
    const shippingPostedRef = postedByOriginal
      ? postedByOriginal.get(snapshot.shipping.originalPositionRef)
      : `hydrated_ship:${providerTransactionRef}`;
    if (shippingPostedRef) {
      const taxCode = marketPack.taxCodes[snapshot.shipping.taxClass];
      if (!taxCode) {
        throw new Error('tax_transaction_shipping_mapping_incomplete');
      }
      units.push({
        kind: 'shipping',
        originalPositionRef: snapshot.shipping.originalPositionRef,
        postedPositionRef: shippingPostedRef,
        taxCode,
        remainingNetMinor: snapshot.shipping.netMinor,
        remainingTaxMinor: snapshot.shipping.taxMinor,
      });
    }
  }

  return {
    id: providerTransactionRef,
    scope: snapshot.scope,
    currency: snapshot.currency,
    taxDate: snapshot.taxDate,
    payableMinor: snapshot.payableMinor,
    refundedMinor: 0,
    units,
  };
}

type Final = Extract<TaxQuoteResultV1, { kind: 'final' }>;
type Reader = Parameters<typeof resolveSubscriptionDestinationForTax>[0];

export async function restoreRenewalTaxRequest(db: Reader, subscription: string, sealed: { request: TaxQuoteRequestV1; result: Final }, orderId?: string) {
  const { input, key, inputDigest } = sealed.request;
  const location = await resolveSubscriptionDestinationForTax(db, subscription, orderId);
  if (!location || location.countryCode !== 'US') return;
  const { line1, line2, city, subdivisionCode, postalCode, countryCode } = location;
  const address = { line1, ...(line2 ? { line2 } : {}), city, subdivisionCode, postalCode, countryCode };
  const request = makeTaxQuoteRequest(key, { ...input, destination: { ...input.destination, address } });
  if (request.inputDigest !== inputDigest || verifyTaxQuoteRequest(request) || verifyTaxQuoteResult(request, sealed.result)) return;
  return { request, result: sealed.result };
}

// Rebuild only from the frozen destination after capture. A later change of
// the subscription address must not change the transaction being reported.
async function restoreSaleQuote(db: Reader, orderId: string, digest: string, result: Final) {
  const { rows } = await db.query(
    `SELECT sc.subscription_id, public.tax_calculation_read_probe_v1(o.tax_calculation_id,$2) proof
     FROM public.commerce_orders o JOIN public.subscription_cycles sc ON sc.id=o.subscription_cycle_id
     WHERE o.id=$1`, [orderId, digest]);
  const sealed = rows[0]?.proof as { request: TaxQuoteRequestV1; result: Final } | null;
  const subscription = rows[0]?.subscription_id;
  if (!sealed || typeof subscription !== 'string') return;
  const source = await restoreRenewalTaxRequest(db, subscription, sealed, orderId);
  if (!source) return;
  const request = makeTaxQuoteRequest(source.request.key, { ...source.request.input, taxDate: result.evidence.taxDate });
  if (verifyTaxQuoteRequest(request) || verifyTaxQuoteResult(request, result)) return;
  return { request, result, closed: false };
}

async function readOrder(db: PgQueryExecutor, orderId: string): Promise<OrderTaxRow | null> {
  if (!UUID_PATTERN.test(orderId)) return null;
  const { rows } = await db.query(
    `SELECT id, status, currency_code, total_amount_minor, tax_calculation_id, subscription_cycle_id, metadata
     FROM public.commerce_orders
     WHERE id = $1::uuid`,
    [orderId],
  );
  const order = rows[0] as unknown as OrderTaxRow | undefined;
  if (!order?.subscription_cycle_id || !order.tax_calculation_id) return order ?? null;
  const installed = await db.query("SELECT to_regprocedure('public.renewal_sale_capture(uuid)') IS NOT NULL AS installed");
  if (installed.rows[0]?.installed !== true) return order;
  const { rows: [result] } = await db.query('SELECT public.renewal_sale_capture($1::uuid) AS sale', [order.id]);
  if (result?.sale === null) return order;
  // Never fall back to a predecessor cached by the original quote process.
  const capture = result?.sale as { kind: string; installationRef: string; capturedAt: string; version: {
    result: Extract<TaxQuoteResultV1, { kind: 'final' }>; captureBefore: string; postBefore: string;
  } } | undefined;
  const original = readPersistedTaxPostingSnapshot(order);
  if (capture?.kind !== 'verified' || typeof capture.installationRef !== 'string' || !capture.installationRef.trim()
    || !matchesOrderPostingSnapshot(order, original)) throw new Error('tax_transaction_capture_review');
  const { evidence, evidenceDigest, money } = capture.version.result;
  const received = Date.parse(capture.capturedAt);
  const refs = new Map(evidence.providerLines?.map(line => [line.lineKey, line.providerLineRef]));
  if (!isDeepStrictEqual(original.scope, evidence.scope) || money.payableMinor !== original.payableMinor
    || refs.size !== original.lines.length || !original.reportable
    || !(received >= Date.parse(evidence.calculatedAt) && received < Date.parse(capture.version.captureBefore))
    || evidence.expiresAt !== capture.version.postBefore) throw new Error('tax_transaction_capture_review');
  // The sale owner required byte-equivalent component money and coverage.
  // Only provider references and calculation times come from the successor.
  const snapshot = { ...original, evidenceDigest, calculationRef: evidence.calculationRef,
    taxDate: evidence.taxDate, calculatedAt: evidence.calculatedAt, expiresAt: evidence.expiresAt,
    lines: original.lines.map(line => {
      const originalPositionRef = refs.get(line.lineKey);
      if (!originalPositionRef) throw new Error('tax_transaction_position_mapping_incomplete');
      return { ...line, originalPositionRef };
    }),
    shipping: original.shipping && { ...original.shipping, originalPositionRef: 'shipping:' + evidence.calculationRef },
  };
  return { ...order, successor: { installationRef: capture.installationRef, snapshot, result: capture.version.result, capturedAt: new Date(received).toISOString() } };
}

// Read both parts at the same database snapshot after the host has authorized this order.
export async function readOrderRefundDetail(db: PgQueryExecutor, orderId: string) {
  const { rows: [row] } = await db.query(
    'SELECT public.payment_order_refunds($1) AS refunds, public.payment_order_refund_balance($1) AS balance', [orderId]);
  return {
    ...(Array.isArray(row?.refunds) ? { refunds: row.refunds } : {}),
    ...(row?.balance ? { refundBalance: row.balance } : {}),
  };
}

export function usesRefundPositions(order: Pick<OrderTaxRow, 'metadata'>) {
  const snapshot = order.metadata?.quoteSnapshot;
  const quote = isRecord(snapshot) ? snapshot.quote : null;
  const context = isRecord(quote) ? quote.context : null;
  if (!isRecord(context) || context.paymentChannel !== stripePaymentCapabilities.providerKind) return false;
  const selection = context.purchaseSelection;
  return isRecord(selection) && Array.isArray(selection.lines)
    && (Array.isArray(context.renewalGroups) || selection.lines.some(line => isRecord(line) && line.mode === 'one_time'))
    && selection.lines.some(line => isRecord(line) && line.mode === 'subscription');
}

/**
 * Authorized operator composition over an auto-committing executor. Only the
 * refund ledger can allocate a verified increase. Retry the same command after
 * an interrupted reply so the adapter looks up the original reporting effect.
 */
export async function reconcileStripeOrderRefund({ db, command, taxLifecycle }: {
  db: PgQueryExecutor;
  command: OrderRefundCommand & { providerEventId: string };
  taxLifecycle: Pick<UsTaxLifecycleBridge, 'reserveReverse' | 'offline' | 'reportingInstallationRef'> & {
    marketPack: Pick<UsTaxLifecycleBridge['marketPack'], 'taxCodes'>;
    taxAdapter: Pick<UsTaxLifecycleBridge['taxAdapter'], 'reverse'> & {
      capabilities(): Pick<TaxCapabilitiesV1, 'scope' | 'posting' | 'reversals' | 'recovery'>;
    };
  };
}): Promise<OrderRefundReceipt> {
  const order = await readOrder(db, command.orderId);
  const snapshot = order && reversiblePosting(order, taxLifecycle, 'lines');
  if (!order || !snapshot || !usesRefundPositions(order)) throw new Error('tax_transaction_increment_unsupported');
  const receipt = await createPostgresOrderRefunds({ db, adapter: {
    capabilities: { ...stripePaymentCapabilities, supportedCurrencies: [snapshot.currency] },
  } }).recordExternal(command);
  if (receipt.status !== 'settled' || !receipt.correction) throw new Error('tax_transaction_refund_unproven');
  await reverseIncrement(db, order.id, snapshot, taxLifecycle, receipt.correction);
  return receipt;
}

type RefundCorrection = NonNullable<OrderRefundReceipt['correction']>;
type ReversalLifecycle = Parameters<typeof reconcileStripeOrderRefund>[0]['taxLifecycle'];

/** The posted basis of an order whose refunds this tax connection can reverse, or null. */
function reversiblePosting(order: OrderTaxRow, taxLifecycle: Pick<ReversalLifecycle, 'offline' | 'reportingInstallationRef'>
  & { taxAdapter: Pick<ReversalLifecycle['taxAdapter'], 'capabilities'> }, mode: 'lines' | 'full') {
  if (order.successor && (taxLifecycle.offline !== false
    || taxLifecycle.reportingInstallationRef !== order.successor.installationRef)) return null;
  const snapshot = order.successor?.snapshot ?? readPersistedTaxPostingSnapshot(order);
  const capabilities = taxLifecycle.taxAdapter.capabilities();
  return matchesOrderPostingSnapshot(order, snapshot) && snapshot.reportable && snapshot.currency === 'USD' && snapshot.scope.mode === 'test'
    && !taxLifecycle.offline && isDeepStrictEqual(capabilities.scope, snapshot.scope) && capabilities.posting === 'provider'
    && capabilities.reversals.includes(mode) && capabilities.recovery.includes('reverse') ? snapshot : null;
}

/** Post one settled refund at the tax provider. A repeat looks up the first request before it sends the same one again. */
async function reverseIncrement(db: PgQueryExecutor, orderId: string, snapshot: PersistedTaxPostingSnapshot,
  taxLifecycle: Omit<ReversalLifecycle, 'offline'>, correction: RefundCorrection): Promise<void> {
  if (correction.currency !== snapshot.currency || correction.toMinor > snapshot.payableMinor) throw new Error('tax_transaction_refund_unproven');
  const advance = async (digest: string | null, reversal: string | null) => {
    const { rows } = await db.query('SELECT public.tax_transaction_refund_increment($1,$2,$3,$4) AS step',
      [orderId, correction.reversalRef, digest, reversal]);
    return rows[0]?.step as { action: 'posted' | 'apply' | 'recover' } | { action: 'prepare'; originalRef: string;
      positions: { originalPositionRef: string; postedPositionRef: string }[];
      prior: typeof correction.positions };
  };
  const basis = await advance(null, null);
  if (basis.action === 'posted') return;
  if (basis.action !== 'prepare') throw new Error('tax_transaction_refund_unproven');
  const original = buildCommittedOriginal({ providerTransactionRef: basis.originalRef, positions: basis.positions,
    snapshot, marketPack: taxLifecycle.marketPack });
  const units = new Map(original.units.map(unit => [unit.originalPositionRef, unit]));
  for (const delta of basis.prior) {
    const unit = units.get(delta.originalPositionRef);
    if (!unit) throw new Error('tax_transaction_position_mapping_incomplete');
    unit.remainingNetMinor += delta.netDeltaMinor;
    unit.remainingTaxMinor += delta.taxDeltaMinor;
  }
  original.refundedMinor = correction.fromMinor;
  if (original.units.reduce((sum, u) => sum + u.remainingNetMinor + u.remainingTaxMinor, 0)
      !== original.payableMinor - original.refundedMinor
    || original.units.some(u => !nonNegativeMinor(u.remainingNetMinor) || !nonNegativeMinor(u.remainingTaxMinor))
    || correction.positions.some(delta => {
      const unit = units.get(delta.originalPositionRef);
      return !unit || -delta.netDeltaMinor > unit.remainingNetMinor || -delta.taxDeltaMinor > unit.remainingTaxMinor;
    })) throw new Error('tax_transaction_refund_unproven');

  const request = taxReverseRequestV1Schema.parse({ ...correction, scope: original.scope, originalRef: original.id,
    mode: 'lines', intent: 'apply' });
  const digest = makeStripeTaxRequestDigest({ operation: 'reverse', request, refundEvidenceRef: request.refundEvidenceRef, original });
  const { action } = await advance(digest, null);
  if (action === 'posted') return;
  if (action !== 'apply' && action !== 'recover') throw new Error('tax_transaction_refund_unproven');
  const send = (intent: 'apply' | 'recover') => {
    const reserved = { ...request, intent };
    taxLifecycle.reserveReverse(reserved, original, new Date(Date.now() + 60_000).toISOString());
    return answerInTime(taxLifecycle.taxAdapter.reverse(reserved));
  };
  let result = await send(action);
  // The first request may never have reached the provider. The provider accepts one reversal per
  // reference, so sending the same request again cannot reverse the tax twice.
  if (action === 'recover' && result.kind !== 'reversed') result = await send('apply');
  if (result.kind !== 'reversed' || !isDeepStrictEqual(result.positions, request.positions)
    || !nonEmptyText(result.providerReversalRef) || (await advance(digest, result.providerReversalRef)).action !== 'posted') {
    throw new Error('tax_transaction_reverse_unconfirmed');
  }
}

/** A tax call that takes longer counts as a lost reply, so a hanging provider holds no order for good. A repeat sends the same request. */
async function answerInTime<T>(call: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error('tax_call_timed_out')), 30_000); });
  try { return await Promise.race([call, late]); }
  finally { clearTimeout(timer); }
}

export interface TaxTransactionWebhookProcessor {
  onPaymentSucceeded(input: {
    orderId: string;
    captureEvidenceRef: string;
    occurredAt: string;
  }): Promise<{ action: string; row?: TaxTransactionRecord | null }>;
  onPaymentRefunded(input: {
    orderId: string;
    refundKind: 'full' | 'partial' | null | undefined;
    operationId: string;
    refundEvidenceRef: string;
    occurredAt: string;
  }): Promise<{ action: string; row?: TaxTransactionRecord | null }>;
}

/**
 * Idempotent tax transaction lifecycle coordinator driven by verified payment webhooks.
 * - `payment.succeeded`: commits tax calculation once via `taxAdapter.commit` and persists via `tax_transaction_commit`.
 * - Mixed and grouped provider refunds require explicit reconciliation of each paid increment.
 * - Other `payment.refunded` (`full`): reverses committed tax transaction once via `taxAdapter.reverse` and persists via `tax_transaction_reverse`.
 * - `payment.refunded` (`partial`): explicit NO-OP (tax transaction remains `committed`, zero provider reversal calls).
 * - Subscription orders: skipped by default; when `includeSubscriptions` is true, commits/reverses both initial and renewal subscription orders idempotently.
 */
export function createTaxTransactionWebhookProcessor(deps: {
  db: PgQueryExecutor;
  taxLifecycle: UsTaxLifecycleBridge;
  includeSubscriptions?: boolean;
  now?: () => Date;
}): TaxTransactionWebhookProcessor {
  const { db, taxLifecycle, includeSubscriptions = false, now = () => new Date() } = deps;

  return {
    async onPaymentSucceeded(input) {
      const order = await readOrder(db, input.orderId);
      if (!order || (!includeSubscriptions && isSubscriptionOrder(order)) || !order.tax_calculation_id) {
        return { action: 'skipped_ineligible_order' };
      }
      // Strict idempotency guard: once committed or reversed, never invoke taxAdapter.commit again.
      const existing = await readTaxTransaction(db, order.id);
      if (existing && (existing.status === 'committed' || existing.status === 'reversed')) {
        return { action: 'already_committed', row: existing };
      }
      const evidenceDigest = readTaxEvidenceDigest(order);
      let postingSnapshot = order.successor?.snapshot ?? taxLifecycle.getPostingSnapshot(order.tax_calculation_id, evidenceDigest);
      if (order.successor) {
        const caps = taxLifecycle.taxAdapter.capabilities();
        if (taxLifecycle.offline !== false || taxLifecycle.reportingInstallationRef !== order.successor.installationRef
          || !isDeepStrictEqual(caps.scope, order.successor.snapshot.scope)
          || caps.posting !== 'provider' || !caps.recovery.includes('commit')) throw new Error('tax_transaction_capture_review');
        const accepted = evidenceDigest && await restoreSaleQuote(db, order.id, evidenceDigest, order.successor.result);
        if (!accepted || !isDeepStrictEqual(buildTaxPostingSnapshot(accepted), postingSnapshot)) {
          throw new Error('tax_transaction_accepted_quote_missing');
        }
        taxLifecycle.hydrateAccepted?.(accepted);
        taxLifecycle.hydratePostingSnapshot(order.tax_calculation_id, order.successor.snapshot);
      }
      if (!postingSnapshot) {
        const persisted = readPersistedTaxPostingSnapshot(order);
        if (matchesOrderPostingSnapshot(order, persisted)) {
          taxLifecycle.hydratePostingSnapshot(order.tax_calculation_id, persisted);
          postingSnapshot = persisted;
        }
      }
      if (!postingSnapshot) {
        throw new Error('tax_transaction_accepted_quote_missing');
      }
      if (!postingSnapshot.reportable) {
        return { action: 'skipped_non_reportable', row: existing };
      }

      const taxDateSec = Math.floor(Date.parse(postingSnapshot.taxDate) / 1000);
      const calculatedAtMs = Date.parse(postingSnapshot.calculatedAt);
      const expiresAtMs = Date.parse(postingSnapshot.expiresAt);
      const expiresSec = Math.floor(expiresAtMs / 1000);
      const minPostedSec = Math.max(taxDateSec, Math.ceil(calculatedAtMs / 1000));
      const occurredMs = Date.parse(order.successor?.capturedAt ?? input.occurredAt);
      if (!Number.isFinite(occurredMs)) throw new Error('tax_transaction_capture_time_invalid');
      // Only recorded facts decide these times. A provider can refuse a repeat whose times changed.
      const postedSec = order.successor ? Math.ceil(occurredMs / 1000) : Math.max(minPostedSec, Math.min(Math.floor(occurredMs / 1000), expiresSec - 1));
      let currentNow = now();
      const waitMs = postedSec * 1000 - currentNow.getTime() + 10;
      if (waitMs > 10) {
        if (waitMs > 1500) throw new Error('tax_transaction_posting_not_due');
        await new Promise(resolve => setTimeout(resolve, waitMs));
        currentNow = now();
        // The clock can step back during the wait.
        if (currentNow.getTime() < postedSec * 1000) throw new Error('tax_transaction_posting_not_due');
      }
      const postedMs = postedSec * 1000;
      const postedAt = new Date(postedMs).toISOString();
      const capturedMs = order.successor ? occurredMs : Math.max(calculatedAtMs, Math.min(occurredMs, postedMs, expiresAtMs - 1000));
      const capturedAt = new Date(capturedMs).toISOString();
      if (order.successor && (postedSec < minPostedSec || postedSec >= expiresSec)) throw new Error('tax_transaction_capture_review');
      const sendBefore = order.successor ? postingSnapshot.expiresAt
        : new Date(Math.max(currentNow.getTime() + 60_000, expiresAtMs)).toISOString();

      const commitRequest: TaxCommitRequestV1 = {
        calculationRef: {
          scope: postingSnapshot.scope,
          ref: postingSnapshot.calculationRef,
          evidenceDigest: postingSnapshot.evidenceDigest,
        },
        transactionRef: readTransactionRef(order),
        postedAt,
        capturedAt,
        captureEvidenceRef: input.captureEvidenceRef,
        intent: 'apply',
      };
      // A full refund can be recorded after the sale was selected, also during the wait above. A refund recorded by hand
      // brings no event that reverses a sale, so read the order again as the last step before the send. From here the posting is under way.
      if (!usesRefundPositions(order) && (await readOrder(db, order.id))?.status === 'refunded') return { action: 'skipped_refunded_order' };
      taxLifecycle.reserveCommit(
        commitRequest,
        {
          ref: input.captureEvidenceRef,
          currency: postingSnapshot.currency,
          payableMinor: postingSnapshot.payableMinor,
          capturedAt,
        },
        sendBefore,
      );

      const commitResult = await answerInTime(taxLifecycle.taxAdapter.commit(commitRequest));
      if (commitResult.kind !== 'committed') {
        throw new Error(`tax_transaction_commit_failed:${commitResult.code}`);
      }

      // Keep the posted positions with the order. Another process can receive the refund and must name the same lines.
      if (!usesRefundPositions(order)) {
        await db.query("UPDATE public.commerce_orders SET metadata=metadata||jsonb_build_object('taxSalePositions',$2::jsonb) WHERE id=$1::uuid",
          [order.id, JSON.stringify(commitResult.positions)]);
      }
      const args = [order.id, commitResult.providerTransactionRef, postedAt, order.tax_calculation_id];
      const { rows } = usesRefundPositions(order)
        ? await db.query('SELECT public.tax_transaction_commit_positions($1,$2,$3,$4,$5) AS row',
          [...args, JSON.stringify(commitResult.positions)])
        : await db.query('SELECT public.tax_transaction_commit($1::uuid, $2::text, $3::timestamptz, $4::uuid) AS row', args);
      const row = rows[0]?.row as TaxTransactionRecord;

      taxLifecycle.recordCommitted(
        order.id,
        buildCommittedOriginal({
          providerTransactionRef: commitResult.providerTransactionRef,
          positions: commitResult.positions,
          snapshot: postingSnapshot,
          marketPack: taxLifecycle.marketPack,
        }),
      );
      return { action: 'committed', row };
    },

    async onPaymentRefunded(input) {
      // Partial refunds MUST be a NO-OP for tax reversal: tax_transactions remains 'committed'.
      if (input.refundKind !== 'full') {
        return { action: 'skipped_partial_refund' };
      }
      const order = await readOrder(db, input.orderId);
      if (!order || (!includeSubscriptions && isSubscriptionOrder(order)) || !order.tax_calculation_id) {
        return { action: 'skipped_ineligible_order' };
      }
      // A cumulative charge total alone never identifies the paid positions.
      if (usesRefundPositions(order)) return { action: 'awaiting_refund_positions' };
      const existing = await readTaxTransaction(db, order.id);
      if (!existing) {
        return { action: 'skipped_no_transaction' };
      }
      // Strict idempotency guard: once reversed, never invoke taxAdapter.reverse again.
      if (existing.status === 'reversed') {
        return { action: 'already_reversed', row: existing };
      }
      if (existing.status !== 'committed' || !existing.providerTransactionRef) {
        return { action: 'skipped_not_committed', row: existing };
      }
      if (order.successor && !reversiblePosting(order, taxLifecycle, 'full')) throw new Error('tax_transaction_capture_review');
      let original = taxLifecycle.getCommitted(order.id);
      if (!original || original.id !== existing.providerTransactionRef) {
        const evidenceDigest = readTaxEvidenceDigest(order);
        const cached = order.successor?.snapshot ?? taxLifecycle.getPostingSnapshot(order.tax_calculation_id, evidenceDigest);
        const persisted = cached ?? readPersistedTaxPostingSnapshot(order);
        if (cached || matchesOrderPostingSnapshot(order, persisted)) {
          const posted = isRecord(order.metadata) ? order.metadata.taxSalePositions : undefined;
          original = buildCommittedOriginal({
            providerTransactionRef: existing.providerTransactionRef,
            ...(Array.isArray(posted) && posted.length ? { positions: posted } : {}),
            snapshot: persisted!,
            marketPack: taxLifecycle.marketPack,
          });
          taxLifecycle.hydrateCommittedOriginal(order.id, original);
        }
      }
      if (!original || original.id !== existing.providerTransactionRef) {
        throw new Error('tax_transaction_committed_snapshot_missing');
      }

      const currentNow = now();
      const sendBefore = new Date(currentNow.getTime() + 60_000).toISOString();
      const reverseRequest: TaxReverseRequestV1 = {
        scope: original.scope,
        originalRef: original.id,
        reversalRef: `refund:${order.id}:${input.operationId}`,
        refundEvidenceRef: input.refundEvidenceRef,
        currency: original.currency,
        fromMinor: 0,
        toMinor: original.payableMinor,
        intent: 'apply',
        mode: 'full',
        positions: original.units.map(unit => ({
          originalPositionRef: unit.originalPositionRef,
          netDeltaMinor: unit.remainingNetMinor === 0 ? 0 : -unit.remainingNetMinor,
          taxDeltaMinor: unit.remainingTaxMinor === 0 ? 0 : -unit.remainingTaxMinor,
          feeDeltaMinor: 0 as const,
        })),
      };
      taxLifecycle.reserveReverse(reverseRequest, original, sendBefore);

      const reverseResult = await answerInTime(taxLifecycle.taxAdapter.reverse(reverseRequest));
      if (reverseResult.kind !== 'reversed') {
        throw new Error(`tax_transaction_reverse_failed:${reverseResult.code}`);
      }

      const reversedAt = Number.isFinite(Date.parse(input.occurredAt))
        ? new Date(Date.parse(input.occurredAt)).toISOString()
        : currentNow.toISOString();
      const { rows } = await db.query(
        'SELECT public.tax_transaction_reverse($1::uuid, $2::text, $3::timestamptz) AS row',
        [order.id, reverseResult.providerReversalRef, reversedAt],
      );
      return { action: 'reversed', row: rows[0]?.row as TaxTransactionRecord };
    },
  };
}

function refundOperationId(event: NormalizedProviderPaymentWebhook): string {
  const evidence = isRecord(event.rawPayload.openlupEvidence) ? event.rawPayload.openlupEvidence : null;
  const refund = evidence && isRecord(evidence.refund) ? evidence.refund : null;
  if (typeof refund?.operationId === 'string' && refund.operationId.trim().length > 0) {
    return refund.operationId.trim();
  }
  return event.providerEventId;
}

/** The order itself shows that its sale has no tax and no fee to report, also after the buyer's tax calculation was erased. */
function carriesNoTax(order: Pick<OrderTaxRow, 'metadata'>) {
  const sale = readPersistedTaxPostingSnapshot(order);
  return sale !== null && !sale.reportable
    && sale.payableMinor === [...sale.lines, ...(sale.shipping ? [sale.shipping] : [])].reduce((sum, position) => sum + position.netMinor, 0);
}

/** Leave out sales that need no tax record. The snapshot in the order decides. An order from an earlier release can lack it.
 * Only then the database proves the stored calculation again, which is far too slow to ask for every order on every pass. */
async function needingRecord<T extends Pick<OrderTaxRow, 'metadata'> & { id: string }>(db: PgQueryExecutor, orders: T[]): Promise<T[]> {
  const undecided = orders.filter(order => !readPersistedTaxPostingSnapshot(order)).map(({ id }) => id);
  const { rows } = undecided.length
    ? await db.query('SELECT id FROM unnest($1::uuid[]) id WHERE public.tax_calculation_order_exempt(id)', [undecided]) : { rows: [] };
  const exempt = new Set(rows.map(row => row.id));
  return orders.filter(order => !carriesNoTax(order) && !exempt.has(order.id));
}

type UnpostedSale = { id: string; source_event_id: string | null; occurred_at: Date | null };
type RefundInput = Parameters<TaxTransactionWebhookProcessor['onPaymentRefunded']>[0];

/** Leave out the orders that another demo sold in the same database. Its own worker posts them. */
const ownSales = (others: readonly string[], values: string) => others.length
  ? ` AND coalesce(${orderOwner('o')},'')<>ALL(${values}::text[])` : '';

/** Paid orders whose sale is not posted yet: one order, or all of them. A fully refunded order needs no posting.
 * An order cancelled after its payment does, until the money is returned.
 * A mixed or grouped order does, because the operator refund procedure corrects its posted sale position by position.
 * A sale that its own tax calculation decided not to report has nothing to post and nothing to reverse.
 * The settled payment event names the capture, so every repeat sends the same request. */
async function unpostedSales(db: PgQueryExecutor, orderId: string | null, others: readonly string[] = []) {
  const { rows } = await db.query(
    `SELECT o.id, o.status, o.metadata, truth.source_event_id, truth.occurred_at
     FROM public.commerce_orders o
     LEFT JOIN LATERAL (SELECT coalesce(
         substring(t.ingest_idempotency_key from '^provider-webhook:[^:]+:(.+):apply:truth$'),t.source_event_id) AS source_event_id, t.occurred_at FROM public.commerce_settlement_intents i
       JOIN public.payment_truth_events t ON t.settlement_intent_id=i.id
       WHERE i.order_id=o.id AND i.status='settled' AND t.state='settled' AND t.outcome='captured'
       ORDER BY t.created_at, t.id LIMIT 1) truth ON true
     WHERE o.tax_calculation_id IS NOT NULL AND (o.status IN ('paid','fulfillment_pending','fulfilled','refunded')
         OR (o.status='cancelled' AND truth.source_event_id IS NOT NULL))
       AND coalesce(public.tax_transaction_read(o.id)->>'status','pending')='pending'
       AND ($1::uuid IS NULL OR o.id=$1::uuid)${ownSales(others, '$2')}
     ORDER BY o.paid_at, o.id`,
    [orderId, ...(others.length ? [others] : [])],
  );
  return needingRecord(db, (rows as unknown as (UnpostedSale & Pick<OrderTaxRow, 'status' | 'metadata'>)[])
    .filter(sale => sale.status !== 'refunded' || usesRefundPositions(sale)));
}

/** Fully refunded orders whose sale is posted, or was never confirmed, and has no reversal. The refund procedure for
 * mixed and grouped orders lists its own corrections. */
async function unreversedRefunds(db: PgQueryExecutor, others: readonly string[]) {
  const { rows } = await db.query(
    `SELECT o.id, o.metadata, public.tax_transaction_read(o.id)->>'status' AS tax FROM public.commerce_orders o
     WHERE o.tax_calculation_id IS NOT NULL AND o.status='refunded'
       AND public.tax_transaction_read(o.id)->>'status' IS DISTINCT FROM 'reversed'${ownSales(others, '$1')}
     ORDER BY o.paid_at, o.id`, others.length ? [others] : []);
  const open = await needingRecord(db, (rows as unknown as (Pick<OrderTaxRow, 'metadata'> & { id: string; tax: string | null })[])
    .filter(order => !usesRefundPositions(order)));
  return open.map(({ id, tax }) => ({ orderRef: id, reason: tax === 'committed' ? 'tax_reversal_missing' : 'tax_sale_unconfirmed' }));
}

type StoreCorrection = { orderId: string; mode: 'lines' | 'full'; id: string; currency: string; fromMinor: number; amountMinor: number;
  positions: { originalPositionRef: string; netDeltaMinor: number; taxDeltaMinor: number }[]; evidenceId: string; operationId: string; occurredAt: string };

/** Settled refunds that the store sent and whose tax reversal is missing: one order, or all of them. */
async function storeCorrections(db: PgQueryExecutor, orderId: string | null, others: readonly string[] = []) {
  const { rows } = await db.query(
    `SELECT c.due FROM jsonb_array_elements(public.payment_order_refund_corrections($1::uuid)) WITH ORDINALITY AS c(due,n)
     JOIN public.commerce_orders o ON o.id=(c.due->>'orderId')::uuid${ownSales(others, '$2')} ORDER BY c.n`,
    [orderId, ...(others.length ? [others] : [])]);
  return rows.map(row => row.due as StoreCorrection);
}

const refusedCommit = 'tax_transaction_commit_failed:';
/** Refusals. The other failures leave open whether the tax provider holds the sale. */
const notTaken = new Set(['payment_truth_event_not_found', 'tax_transaction_accepted_quote_missing', 'tax_sale_not_postable',
  'tax_transaction_capture_time_invalid',
  ...['tax_invalid_input', 'tax_scope_mismatch', 'tax_class_missing', 'tax_rule_missing', 'tax_coverage_undeclared',
    'tax_coverage_inconsistent', 'tax_breakdown_incomplete', 'tax_amount_out_of_range', 'tax_calculation_unusable', 'tax_calculation_expired',
    'tax_calculation_closed', 'tax_close_not_eligible', 'tax_operation_unsupported', 'tax_reversal_unsubstantiated'].map(code => refusedCommit + code)]);
const uncertain = new Set(['tax_posting_in_progress', 'tax_call_timed_out', 'tax_transaction_posting_not_due',
  'tax_transaction_capture_review', ...['tax_reference_conflict',
  'tax_coverage_evidence_unavailable', 'tax_fiscal_validity_unavailable', 'tax_adapter_unavailable'].map(code => refusedCommit + code)]);

/** Adapter exceptions can carry provider text, so only a known code leaves this module. */
function postingReason(error: unknown): string {
  const code = error instanceof Error ? error.message : '';
  return notTaken.has(code) || uncertain.has(code) ? code : 'tax_posting_failed';
}

const DEFAULT_MAX_SALES_PER_PASS = 25;
const DEFAULT_MAX_CORRECTIONS_PER_PASS = 25;
const DEFAULT_SALES_BUDGET_MS = 20_000;
const DEFAULT_CORRECTIONS_BUDGET_MS = 20_000;
const MAX_TRACKED_ATTEMPTS = 4096;

export interface TaxPostingPassLimits {
  /** Maximum unposted sales attempted in one worker pass. */
  maxSalesPerPass?: number;
  /** Maximum orders with pending refund corrections attempted in one worker pass. */
  maxCorrectionsPerPass?: number;
  /** Soft elapsed-time budget in milliseconds for unposted sales in one pass. */
  salesBudgetMs?: number;
  /** Soft elapsed-time budget in milliseconds for refund corrections in one pass. */
  correctionsBudgetMs?: number;
  /** Monotonic millisecond clock used for pass budgets. */
  nowMs?: () => number;
}

interface FairnessBucket {
  seq: number;
  preferNewest: boolean;
  lastAttempted: Map<string, number>;
}

interface TaxPostingFairnessState {
  sales: FairnessBucket;
  corrections: FairnessBucket;
}

function createFairnessState(): TaxPostingFairnessState {
  return {
    sales: { seq: 0, preferNewest: false, lastAttempted: new Map() },
    corrections: { seq: 0, preferNewest: false, lastAttempted: new Map() },
  };
}

const sharedPendingSalesFairness = createFairnessState();

function positiveLimit(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) && value >= 1 ? Math.floor(value) : fallback;
}

function nonNegativeBudget(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) && value >= 0 ? value : fallback;
}

function recordAttempt(bucket: FairnessBucket, id: string): void {
  bucket.seq += 1;
  bucket.lastAttempted.delete(id);
  bucket.lastAttempted.set(id, bucket.seq);
  while (bucket.lastAttempted.size > MAX_TRACKED_ATTEMPTS) {
    const oldest = bucket.lastAttempted.keys().next().value;
    if (oldest === undefined) break;
    bucket.lastAttempted.delete(oldest);
  }
}

/**
 * Run one bounded, fair pass over pending order IDs for a single work class (sales or corrections):
 * - Unattempted items run before previously attempted ones so fresh arrivals do not starve behind a failing backlog.
 * - A failure on an unattempted item flips fresh selection between oldest and newest so a cold failing prefix cannot stall fresh arrivals at the tail.
 * - Previously attempted items rotate least-recently-attempted first across passes.
 * - Stops once the item limit or time budget is reached, reporting remaining items with `deferredReason`.
 */
async function runBoundedClassPass(input: {
  ids: readonly string[];
  bucket: FairnessBucket;
  maxItems: number;
  budgetMs: number;
  nowMs: () => number;
  deferredReason: string;
  attempt: (id: string) => Promise<number>;
  failureReason: (error: unknown) => string;
}): Promise<{ completed: number; remaining: { orderRef: string; reason: string }[] }> {
  const { bucket, maxItems, budgetMs, nowMs, deferredReason, attempt, failureReason } = input;
  const fresh: string[] = [];
  const retry: string[] = [];
  for (const id of input.ids) {
    if (bucket.lastAttempted.has(id)) retry.push(id);
    else fresh.push(id);
  }
  retry.sort((a, b) => (bucket.lastAttempted.get(a) ?? 0) - (bucket.lastAttempted.get(b) ?? 0));
  if (retry.length === 0) bucket.preferNewest = false;

  let completed = 0;
  let attempted = 0;
  const remaining: { orderRef: string; reason: string }[] = [];
  const deadline = nowMs() + budgetMs;

  while (attempted < maxItems && (attempted === 0 || nowMs() < deadline)) {
    const fromFresh = fresh.length > 0;
    const id = fromFresh
      ? (bucket.preferNewest ? fresh.pop()! : fresh.shift()!)
      : retry.shift();
    if (id === undefined) break;
    attempted += 1;
    try {
      completed += await attempt(id);
      bucket.lastAttempted.delete(id);
    } catch (error) {
      recordAttempt(bucket, id);
      if (fromFresh) bucket.preferNewest = !bucket.preferNewest;
      remaining.push({ orderRef: id, reason: failureReason(error) });
    }
  }

  for (const id of fresh) remaining.push({ orderRef: id, reason: deferredReason });
  for (const id of retry) remaining.push({ orderRef: id, reason: deferredReason });
  if (remaining.length === 0) bucket.preferNewest = false;
  return { completed, remaining };
}

/** Post sales and reversals for one order at a time, across the webhook, redeliveries and every worker. */
export function createTaxPosting({
  pool,
  taxLifecycle,
  includeSubscriptions,
  passLimits,
  fairnessState,
}: {
  pool: Pool;
  taxLifecycle: UsTaxLifecycleBridge;
  includeSubscriptions: boolean;
  passLimits?: TaxPostingPassLimits;
  fairnessState?: TaxPostingFairnessState;
}) {
  const fairness = fairnessState ?? createFairnessState();
  const maxSalesPerPass = positiveLimit(passLimits?.maxSalesPerPass, DEFAULT_MAX_SALES_PER_PASS);
  const maxCorrectionsPerPass = positiveLimit(passLimits?.maxCorrectionsPerPass, DEFAULT_MAX_CORRECTIONS_PER_PASS);
  const salesBudgetMs = nonNegativeBudget(passLimits?.salesBudgetMs, DEFAULT_SALES_BUDGET_MS);
  const correctionsBudgetMs = nonNegativeBudget(passLimits?.correctionsBudgetMs, DEFAULT_CORRECTIONS_BUDGET_MS);
  const nowMs = passLimits?.nowMs ?? (() => performance.now());
  // A holder keeps one connection while the tax provider answers. Two at most leave the rest of the pool to the store.
  let free = 2;
  /** Never waits. A busy order, or a third order, fails here, and the repeated event or the next worker run does the work. */
  async function withOrder<T>(orderId: string, work: (db: PoolClient, processor: TaxTransactionWebhookProcessor) => Promise<T>) {
    if (free === 0) throw new Error('tax_posting_in_progress');
    free -= 1;
    const key = ['starter-tax-sale:' + orderId];
    let broken: Error | undefined, db: PoolClient | undefined;
    try {
      db = await pool.connect();
      if ((await db.query('SELECT pg_try_advisory_lock(hashtextextended($1,0)) AS held', key)).rows[0]?.held !== true) throw new Error('tax_posting_in_progress');
      try { return await work(db, createTaxTransactionWebhookProcessor({ db, taxLifecycle, includeSubscriptions })); }
      finally {
        await db.query('SELECT pg_advisory_unlock(hashtextextended($1,0))', key).catch((error: Error) => { broken = error; });
      }
    } finally { free += 1; db?.release(broken); }
  }

  /** Another process can have posted or refunded the order since it was listed, so read it again under the lock. */
  const post = (orderId: string) => withOrder(orderId, async (db, processor) => {
    const [sale] = await unpostedSales(db, orderId);
    if (!sale) return 0;
    if (!sale.source_event_id || !sale.occurred_at) throw new Error('payment_truth_event_not_found');
    const { action } = await processor.onPaymentSucceeded({
      orderId, captureEvidenceRef: `capture:${sale.source_event_id}`, occurredAt: sale.occurred_at.toISOString(),
    });
    // The sale carries tax that this adapter cannot report, such as a fee. Someone records it at the tax provider by hand.
    if (action === 'skipped_non_reportable') throw new Error('tax_sale_not_postable');
    return action === 'committed' ? 1 : 0;
  });

  /** Correct the tax of every settled store refund of one order, the oldest first. Sends no money. */
  const correct = async (orderId: string): Promise<void> => {
    if (!(await storeCorrections(pool, orderId)).length) return;
    await withOrder(orderId, async (db, processor) => {
      const order = await readOrder(db, orderId);
      for (const due of await storeCorrections(db, orderId)) {
        const snapshot = order && reversiblePosting(order, taxLifecycle, due.mode);
        if (!snapshot) throw new Error('tax_transaction_increment_unsupported');
        if (due.mode === 'full') {
          const { action } = await processor.onPaymentRefunded({ orderId, refundKind: 'full', operationId: due.operationId,
            refundEvidenceRef: `refund:${due.operationId}`, occurredAt: due.occurredAt });
          if (action !== 'reversed' && action !== 'already_reversed') throw new Error('tax_transaction_reverse_unconfirmed');
        } else {
          await reverseIncrement(db, orderId, snapshot, taxLifecycle, { currency: due.currency, fromMinor: due.fromMinor,
            toMinor: due.fromMinor + due.amountMinor, refundEvidenceRef: due.evidenceId, reversalRef: due.id,
            positions: due.positions.map(({ originalPositionRef, netDeltaMinor, taxDeltaMinor }) => (
              { originalPositionRef, netDeltaMinor, taxDeltaMinor, feeDeltaMinor: 0 })) });
        }
      }
    });
  };

  return {
    correct,

    /** Whether this tax connection can follow a refund of the order that the store sends itself. */
    async corrects(orderId: string): Promise<boolean> {
      const order = await readOrder(pool, orderId);
      return !!order && (includeSubscriptions || !isSubscriptionOrder(order))
        && !!reversiblePosting(order, taxLifecycle, usesRefundPositions(order) ? 'lines' : 'full');
    },

    /** Post the sale of one settled payment now. The paid order keeps a refused sale, and the worker posts it later.
     * After a lost reply the provider can hold the sale. An outage, or a clock behind the capture, cannot rule that out for an earlier attempt.
     * All of them throw, so the payment event is delivered again. */
    async postPaidOrder(paymentIntentId: string): Promise<void> {
      const { rows } = await pool.query('SELECT order_id FROM public.commerce_settlement_intents WHERE id=$1::uuid', [paymentIntentId]);
      const orderId: unknown = rows[0]?.order_id;
      if (typeof orderId !== 'string' || !(await unpostedSales(pool, orderId)).length) return;
      try { await post(orderId); }
      catch (error) {
        const code = postingReason(error);
        if (!notTaken.has(code)) throw new Error(code);
      }
    },

    /** One worker pass. It covers a refused posting, a payment settled by readback and an event that is never delivered again. */
    async postUnposted(others: readonly string[] = []) {
      const salesIds = Array.from(new Set((await unpostedSales(pool, null, others)).map(({ id }) => id)));
      const sales = await runBoundedClassPass({
        ids: salesIds,
        bucket: fairness.sales,
        maxItems: maxSalesPerPass,
        budgetMs: salesBudgetMs,
        nowMs,
        deferredReason: 'tax_posting_deferred',
        attempt: post,
        failureReason: postingReason,
      });
      const correctionIds = Array.from(new Set((await storeCorrections(pool, null, others)).map(due => due.orderId)));
      const corrections = await runBoundedClassPass({
        ids: correctionIds,
        bucket: fairness.corrections,
        maxItems: maxCorrectionsPerPass,
        budgetMs: correctionsBudgetMs,
        nowMs,
        deferredReason: 'tax_correction_pending',
        attempt: async orderId => { await correct(orderId); return 1; },
        failureReason: () => 'tax_correction_pending',
      });
      return {
        posted: sales.completed,
        unposted: sales.remaining,
        corrected: corrections.completed,
        uncorrected: corrections.remaining,
        unreversed: await unreversedRefunds(pool, others),
      };
    },

    /** Reverse the sale of a full refund that is already recorded. It throws while the order is busy, so the event comes again. */
    async refund(input: RefundInput) {
      const { rows } = await pool.query('SELECT tax_calculation_id FROM public.commerce_orders WHERE id=$1::uuid', [input.orderId]);
      if (input.refundKind !== 'full' || !rows[0]?.tax_calculation_id) return;
      await withOrder(input.orderId, (_db, processor) => processor.onPaymentRefunded(input));
    },
  };
}

/** One worker pass that composes the tax adapter only for a pending sale or correction, and lists it when the adapter is missing. */
export async function postPendingSales(
  pool: Pool,
  composeTax: () => Promise<UsTaxLifecycleBridge | undefined>,
  others: readonly string[] = [],
  passLimits?: TaxPostingPassLimits,
) {
  const sales = await unpostedSales(pool, null, others), due = new Set((await storeCorrections(pool, null, others)).map(item => item.orderId));
  const taxLifecycle = sales.length || due.size ? await composeTax().catch(() => undefined) : undefined;
  const listed = (ids: Iterable<string>) => Array.from(ids, orderRef => ({ orderRef, reason: 'tax_adapter_unavailable' }));
  if (!taxLifecycle) return { posted: 0, unposted: listed(sales.map(({ id }) => id)), corrected: 0, uncorrected: listed(due), unreversed: await unreversedRefunds(pool, others) };
  return createTaxPosting({
    pool,
    taxLifecycle,
    includeSubscriptions: true,
    ...(passLimits ? { passLimits } : {}),
    fairnessState: sharedPendingSalesFairness,
  }).postUnposted(others);
}

/** Wrap a payment rail's webhook control port so verified full refunds drive the tax reversal. Sales post after activation. */
export function composeWebhookWithTaxLifecycle(
  db: PgQueryExecutor,
  taxPosting: Pick<ReturnType<typeof createTaxPosting>, 'refund'> & Partial<Pick<ReturnType<typeof createTaxPosting>, 'correct'>>,
  inner?: (event: NormalizedProviderPaymentWebhook, control: PaymentWebhookControlPort) => PaymentWebhookControlPort,
): (event: NormalizedProviderPaymentWebhook, control: PaymentWebhookControlPort) => PaymentWebhookControlPort {
  return (event, control) => {
    const target = inner ? inner(event, control) : control;
    if (!target.applyPaymentResult) return target;
    return {
      ...target,
      async applyPaymentResult(applyInput) {
        const applied = await target.applyPaymentResult!(applyInput);
        if (applied.kind === CAPTURE_REVIEW_RESULT_KIND || applied.kind === PROTECTED_FAILURE_RESULT_KIND) return applied;
        if (applyInput.resultStatus !== 'refunded' && applyInput.resultStatus !== 'partially_refunded') return applied;
        const { rows } = await db.query(
          'SELECT order_id FROM public.commerce_settlement_intents WHERE id = $1::uuid',
          [applyInput.paymentIntentId],
        );
        const orderId = typeof rows[0]?.order_id === 'string' ? rows[0].order_id : null;
        if (!orderId) return applied;

        // The money is settled. A failure here repeats the event and never the refund.
        await taxPosting.correct?.(orderId);
        // A partial refund that the store did not send changes no posted sale here.
        if (applyInput.resultStatus !== 'refunded') return applied;
        const opId = refundOperationId(event);
        await taxPosting.refund({
          orderId,
          refundKind: 'full',
          operationId: opId,
          refundEvidenceRef: `refund:${opId}`,
          occurredAt: applyInput.occurredAt,
        });
        return applied;
      },
    };
  };
}
