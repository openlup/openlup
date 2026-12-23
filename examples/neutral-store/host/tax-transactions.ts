import { isDeepStrictEqual } from 'node:util';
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
import { stripePaymentCapabilities } from './us-exclusive-tax.ts';
import { makeStripeTaxRequestDigest } from '@openlup/platform/tax/stripe';
import { taxReverseRequestV1Schema, type TaxCapabilitiesV1, type TaxCommitRequestV1, type TaxReverseRequestV1 } from '@openlup/platform/tax/contracts';
import type { CommittedUsTaxOriginal, CommittedUsTaxUnit, PersistedTaxPostingSnapshot, UsTaxLifecycleBridge } from './us-exclusive-tax.ts';
import { isRecord } from '../shared/offer.ts';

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

export function readPersistedTaxPostingSnapshot(order: OrderTaxRow): PersistedTaxPostingSnapshot | null {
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

async function readOrder(db: PgQueryExecutor, orderId: string): Promise<OrderTaxRow | null> {
  if (!UUID_PATTERN.test(orderId)) return null;
  const { rows } = await db.query(
    `SELECT id, status, currency_code, total_amount_minor, tax_calculation_id, subscription_cycle_id, metadata
     FROM public.commerce_orders
     WHERE id = $1::uuid`,
    [orderId],
  );
  return (rows[0] as unknown as OrderTaxRow | undefined) ?? null;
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

function usesRefundPositions(order: Pick<OrderTaxRow, 'metadata'>) {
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
  taxLifecycle: Pick<UsTaxLifecycleBridge, 'reserveReverse' | 'offline'> & {
    marketPack: Pick<UsTaxLifecycleBridge['marketPack'], 'taxCodes'>;
    taxAdapter: Pick<UsTaxLifecycleBridge['taxAdapter'], 'reverse'> & {
      capabilities(): Pick<TaxCapabilitiesV1, 'scope' | 'posting' | 'reversals' | 'recovery'>;
    };
  };
}): Promise<OrderRefundReceipt> {
  const order = await readOrder(db, command.orderId);
  const snapshot = order && readPersistedTaxPostingSnapshot(order);
  const capabilities = taxLifecycle.taxAdapter.capabilities();
  if (!order || !usesRefundPositions(order) || !matchesOrderPostingSnapshot(order, snapshot)
    || !snapshot.reportable || snapshot.currency !== 'USD' || snapshot.scope.mode !== 'test'
    || taxLifecycle.offline || !isDeepStrictEqual(capabilities.scope, snapshot.scope)
    || capabilities.posting !== 'provider' || !capabilities.reversals.includes('lines')
    || !capabilities.recovery.includes('reverse')) {
    throw new Error('tax_transaction_increment_unsupported');
  }
  const receipt = await createPostgresOrderRefunds({ db, adapter: {
    capabilities: { ...stripePaymentCapabilities, supportedCurrencies: [snapshot.currency] },
  } }).recordExternal(command);
  const { correction } = receipt;
  if (receipt.status !== 'settled' || !correction || correction.currency !== snapshot.currency
    || correction.toMinor > snapshot.payableMinor) throw new Error('tax_transaction_refund_unproven');

  const advance = async (digest: string | null, reversal: string | null) => {
    const { rows } = await db.query('SELECT public.tax_transaction_refund_increment($1,$2,$3,$4) AS step',
      [order.id, receipt.id, digest, reversal]);
    return rows[0]?.step as { action: 'posted' | 'apply' | 'recover' } | { action: 'prepare'; originalRef: string;
      positions: { originalPositionRef: string; postedPositionRef: string }[];
      prior: typeof correction.positions };
  };
  const basis = await advance(null, null);
  if (basis.action === 'posted') return receipt;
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
  if (action === 'posted') return receipt;
  if (action !== 'apply' && action !== 'recover') throw new Error('tax_transaction_refund_unproven');
  const reserved = { ...request, intent: action };
  taxLifecycle.reserveReverse(reserved, original, new Date(Date.now() + 60_000).toISOString());
  const result = await taxLifecycle.taxAdapter.reverse(reserved);
  if (result.kind !== 'reversed' || !isDeepStrictEqual(result.positions, request.positions)
    || !nonEmptyText(result.providerReversalRef) || (await advance(digest, result.providerReversalRef)).action !== 'posted') {
    throw new Error('tax_transaction_reverse_unconfirmed');
  }
  return receipt;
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
      let postingSnapshot = taxLifecycle.getPostingSnapshot(order.tax_calculation_id, evidenceDigest);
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
      const occurredMs = Date.parse(input.occurredAt);
      if (!Number.isFinite(occurredMs)) throw new Error('tax_transaction_capture_time_invalid');
      // Only recorded facts decide these times. A provider can refuse a repeat whose times changed.
      const postedSec = Math.max(minPostedSec, Math.min(Math.floor(occurredMs / 1000), expiresSec - 1));
      let currentNow = now();
      const waitMs = postedSec * 1000 - currentNow.getTime() + 10;
      if (waitMs > 10) {
        if (waitMs > 1500) throw new Error('tax_transaction_posting_not_due');
        await new Promise(resolve => setTimeout(resolve, waitMs));
        currentNow = now();
      }
      const postedMs = postedSec * 1000;
      const postedAt = new Date(postedMs).toISOString();
      const capturedMs = Math.max(calculatedAtMs, Math.min(occurredMs, postedMs, expiresAtMs - 1000));
      const capturedAt = new Date(capturedMs).toISOString();
      const sendBefore = new Date(Math.max(currentNow.getTime() + 60_000, expiresAtMs)).toISOString();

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

      const commitResult = await taxLifecycle.taxAdapter.commit(commitRequest);
      if (commitResult.kind !== 'committed') {
        throw Object.assign(new Error(`tax_transaction_commit_failed:${commitResult.code}`),
          { effect: 'effect' in commitResult ? commitResult.effect : undefined });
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
      let original = taxLifecycle.getCommitted(order.id);
      if (!original || original.id !== existing.providerTransactionRef) {
        const evidenceDigest = readTaxEvidenceDigest(order);
        const cached = taxLifecycle.getPostingSnapshot(order.tax_calculation_id, evidenceDigest);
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

      const reverseResult = await taxLifecycle.taxAdapter.reverse(reverseRequest);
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

type UnpostedSale = { id: string; status: string; source_event_id: string | null; occurred_at: Date | null;
  metadata: OrderTaxRow['metadata']; sent: boolean; posted: boolean; starting: boolean };
type RefundInput = Parameters<TaxTransactionWebhookProcessor['onPaymentRefunded']>[0];

/** Paid orders whose sale is not posted yet: one order, or all of them. A refunded order needs no posting, with
 * two exceptions. An earlier send can have reached the tax provider, and then its reversal is due too. A mixed or
 * grouped order needs its posted sale, because the operator refund procedure corrects it position by position.
 * `starting` marks a first purchase with a subscription or renewal group that has not started yet. A group that an
 * operator handed to refund no longer counts: its refund corrects a posted sale, so waiting for it would block both.
 * A signed payment event names the capture, as in earlier releases, so a sale whose reply they lost repeats unchanged. */
async function unpostedSales(db: PgQueryExecutor, orderId: string | null) {
  const { rows } = await db.query(
    `SELECT o.id, o.status, o.metadata, o.metadata ? 'taxSaleSentAt' AS sent, tax.status='committed' AS posted,
       truth.source_event_id, truth.occurred_at, CASE WHEN EXISTS (SELECT FROM public.subscription_purchase_group_links(o.id,NULL))
         THEN EXISTS (SELECT FROM public.subscription_purchase_group_links(o.id,NULL) g WHERE g.status='pending')
         ELSE EXISTS (SELECT FROM public.subscription_activations a
           WHERE a.order_id=o.id AND a.state IN ('provisional','active') AND NOT EXISTS (
             SELECT FROM public.subscription_renewal_terms t WHERE t.subscription_id=a.subscription_id)) END AS starting
     FROM public.commerce_orders o
     LEFT JOIN LATERAL (SELECT coalesce(
         substring(t.ingest_idempotency_key from '^provider-webhook:[^:]+:(.+):apply:truth$'),t.source_event_id) AS source_event_id, t.occurred_at FROM public.commerce_settlement_intents i
       JOIN public.payment_truth_events t ON t.settlement_intent_id=i.id
       WHERE i.order_id=o.id AND i.status='settled' AND t.state='settled' AND t.outcome='captured'
       ORDER BY t.created_at, t.id LIMIT 1) truth ON true
     CROSS JOIN LATERAL (SELECT coalesce(public.tax_transaction_read(o.id)->>'status','pending') AS status) tax
     WHERE o.tax_calculation_id IS NOT NULL
       AND ((o.status IN ('paid','fulfillment_pending','fulfilled') AND tax.status='pending')
         OR (o.status='refunded' AND tax.status IN ('pending','committed')))
       AND ($1::uuid IS NULL OR o.id=$1::uuid)
     ORDER BY o.paid_at, o.id`,
    [orderId],
  );
  return (rows as unknown as UnpostedSale[]).filter(sale => sale.status !== 'refunded'
    || (usesRefundPositions(sale) ? !sale.posted : sale.sent || sale.posted));
}

const refusedCommit = 'tax_transaction_commit_failed:';
// The adapter states that it did not take the sale. A reference conflict proves the opposite.
const notTaken = new Set(['tax_invalid_input', 'tax_scope_mismatch', 'tax_class_missing', 'tax_rule_missing', 'tax_coverage_undeclared',
  'tax_coverage_inconsistent', 'tax_breakdown_incomplete', 'tax_amount_out_of_range', 'tax_calculation_unusable', 'tax_calculation_expired',
  'tax_calculation_closed', 'tax_close_not_eligible', 'tax_operation_unsupported', 'tax_reversal_unsubstantiated'].map(code => refusedCommit + code));
const notSent = new Set(['payment_truth_event_not_found', 'tax_transaction_accepted_quote_missing',
  'tax_transaction_capture_time_invalid', 'tax_transaction_posting_not_due']);
const uncertain = new Set(['tax_posting_in_progress', 'tax_sale_awaiting_activation', 'tax_refund_awaiting_provider_event', ...['tax_reference_conflict',
  'tax_coverage_evidence_unavailable', 'tax_fiscal_validity_unavailable', 'tax_adapter_unavailable'].map(code => refusedCommit + code)]);

/** Adapter exceptions can carry provider text, so only a known code leaves this module. */
function postingReason(error: unknown): string {
  const code = error instanceof Error ? error.message : '';
  return notTaken.has(code) || notSent.has(code) || uncertain.has(code) ? code : 'tax_posting_failed';
}

/** Post sales and reversals for one order at a time, across the webhook, redeliveries and every worker. */
export function createTaxPosting({ pool, taxLifecycle, includeSubscriptions }: {
  pool: Pool; taxLifecycle: UsTaxLifecycleBridge; includeSubscriptions: boolean;
}) {
  // The holder runs its statements on the locked connection, so it never waits for a second one.
  async function withOrder<T>(orderId: string, waitMs: number, work: (db: PoolClient, processor: TaxTransactionWebhookProcessor) => Promise<T>) {
    const key = ['starter-tax-sale:' + orderId], deadline = Date.now() + waitMs;
    for (;;) {
      const db = await pool.connect();
      let broken: Error | undefined;
      try {
        if ((await db.query('SELECT pg_try_advisory_lock(hashtextextended($1,0)) AS held', key)).rows[0]?.held === true) {
          try { return await work(db, createTaxTransactionWebhookProcessor({ db, taxLifecycle, includeSubscriptions })); }
          finally {
            await db.query('SELECT pg_advisory_unlock(hashtextextended($1,0))', key).catch((error: Error) => { broken = error; });
          }
        }
      } finally { db.release(broken); }
      if (Date.now() >= deadline) throw new Error('tax_posting_in_progress');
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  }

  // Record the send first. A lost reply must stay distinguishable from a sale that was never sent.
  async function send(db: PoolClient, processor: TaxTransactionWebhookProcessor, sale: UnpostedSale) {
    if (!sale.source_event_id || !sale.occurred_at) throw new Error('payment_truth_event_not_found');
    // The same statement checks for a refund, which can commit after the sale was read.
    const first = (await db.query(`UPDATE public.commerce_orders SET metadata=metadata||jsonb_build_object('taxSaleSentAt',now())
      WHERE id=$1::uuid AND NOT metadata ? 'taxSaleSentAt' AND (status<>'refunded' OR $2) RETURNING id`,
    [sale.id, usesRefundPositions(sale)])).rows.length === 1;
    if (!first && !sale.sent) return { action: 'refunded_before_posting' };
    const nothingSent = async () => {
      await db.query("UPDATE public.commerce_orders SET metadata=metadata-'taxSaleSentAt' WHERE id=$1::uuid", [sale.id]);
    };
    try {
      const result = await processor.onPaymentSucceeded({
        orderId: sale.id, captureEvidenceRef: `capture:${sale.source_event_id}`, occurredAt: sale.occurred_at.toISOString(),
      });
      // The accepted calculation never becomes reportable, so no earlier attempt sent the sale either.
      if (result.action === 'skipped_non_reportable' || (first && result.action.startsWith('skipped_'))) await nothingSent();
      return result;
    } catch (error) {
      const code = postingReason(error);
      const untouched = error instanceof Error && 'effect' in error && error.effect === 'none';
      if (first && (untouched || notTaken.has(code) || notSent.has(code))) await nothingSent();
      throw error;
    }
  }

  return {
    /** Try to post the sale of one settled payment now. The paid order is the durable duty, and the worker retries it. */
    async postPaidOrder(paymentIntentId: string): Promise<void> {
      const { rows } = await pool.query('SELECT order_id FROM public.commerce_settlement_intents WHERE id=$1::uuid', [paymentIntentId]);
      const orderId: unknown = rows[0]?.order_id;
      if (typeof orderId !== 'string' || !(await unpostedSales(pool, orderId)).length) return;
      await withOrder(orderId, 0, async (db, processor) => {
        for (const sale of await unpostedSales(db, orderId)) if (sale.status !== 'refunded' && !sale.starting) await send(db, processor, sale);
      });
    },

    /** One worker pass. It covers a refused posting, a payment settled by readback and an event that is never delivered again. */
    async postUnposted() {
      let posted = 0;
      const unposted: { orderRef: string; reason: string }[] = [];
      for (const { id } of await unpostedSales(pool, null)) {
        try {
          posted += await withOrder(id, 0, async (db, processor) => {
            // Another process can have posted or refunded the order since the list was read.
            const [sale] = await unpostedSales(db, id);
            if (!sale) return 0;
            // Only the refund event carries the reversal that must follow this sale.
            if (sale.status === 'refunded' && !usesRefundPositions(sale)) throw new Error('tax_refund_awaiting_provider_event');
            if (sale.status !== 'refunded' && sale.starting) throw new Error('tax_sale_awaiting_activation');
            return (await send(db, processor, sale)).action === 'committed' ? 1 : 0;
          });
        } catch (error) { unposted.push({ orderRef: id, reason: postingReason(error) }); }
      }
      return { posted, unposted };
    },

    /** A refund before any send leaves nothing to report. After an unknown send, replay the sale and then reverse it. */
    async refund(input: RefundInput) {
      if (input.refundKind !== 'full') return { action: 'skipped_partial_refund' };
      return withOrder(input.orderId, 10_000, async (db, processor) => {
        for (const sale of await unpostedSales(db, input.orderId)) if (sale.status === 'refunded' && sale.sent && !sale.posted) await send(db, processor, sale);
        return processor.onPaymentRefunded(input);
      });
    },
  };
}

/** Wrap a payment rail's webhook control port so verified full refunds drive the tax reversal. Sales post after activation. */
export function composeWebhookWithTaxLifecycle(
  db: PgQueryExecutor,
  taxPosting: Pick<ReturnType<typeof createTaxPosting>, 'refund'>,
  inner?: (event: NormalizedProviderPaymentWebhook, control: PaymentWebhookControlPort) => PaymentWebhookControlPort,
): (event: NormalizedProviderPaymentWebhook, control: PaymentWebhookControlPort) => PaymentWebhookControlPort {
  return (event, control) => {
    const target = inner ? inner(event, control) : control;
    if (!target.applyPaymentResult) return target;
    return {
      ...target,
      async applyPaymentResult(applyInput) {
        const applied = await target.applyPaymentResult!(applyInput);
        if (applied.kind === CAPTURE_REVIEW_RESULT_KIND || applied.kind === PROTECTED_FAILURE_RESULT_KIND) {
          return applied;
        }
        if (applyInput.resultStatus !== 'refunded' && applyInput.resultStatus !== 'partially_refunded') return applied;
        const { rows } = await db.query(
          'SELECT order_id FROM public.commerce_settlement_intents WHERE id = $1::uuid',
          [applyInput.paymentIntentId],
        );
        const orderId = typeof rows[0]?.order_id === 'string' ? rows[0].order_id : null;
        if (!orderId) return applied;

        const opId = refundOperationId(event);
        await taxPosting.refund({
          orderId,
          refundKind: applyInput.resultStatus === 'refunded' ? 'full' : 'partial',
          operationId: opId,
          refundEvidenceRef: `refund:${opId}`,
          occurredAt: applyInput.occurredAt,
        });
        return applied;
      },
    };
  };
}
