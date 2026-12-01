import type { PgQueryExecutor } from '@openlup/platform/data';
import {
  CAPTURE_REVIEW_RESULT_KIND,
  PROTECTED_FAILURE_RESULT_KIND,
  type NormalizedProviderPaymentWebhook,
  type PaymentWebhookControlPort,
} from '@openlup/platform/payments';
import type { TaxCommitRequestV1, TaxReverseRequestV1 } from '@openlup/platform/tax/contracts';
import type { CommittedUsTaxOriginal, CommittedUsTaxUnit, UsTaxLifecycleBridge } from './us-exclusive-tax.ts';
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

function readTransactionRef(order: OrderTaxRow): string {
  if (isRecord(order.metadata) && typeof order.metadata.renewalIdentityKey === 'string' && order.metadata.renewalIdentityKey.trim().length > 0) {
    return order.metadata.renewalIdentityKey.trim();
  }
  return `sale:${order.id}`;
}

function buildCommittedOriginal(input: {
  providerTransactionRef: string;
  positions: readonly { originalPositionRef: string; postedPositionRef: string }[];
  accepted: NonNullable<ReturnType<UsTaxLifecycleBridge['getAcceptedByEvidenceDigest']>>;
  marketPack: UsTaxLifecycleBridge['marketPack'];
}): CommittedUsTaxOriginal {
  const { providerTransactionRef, positions, accepted, marketPack } = input;
  const { request, result } = accepted;
  const postedByOriginal = new Map(positions.map(pos => [pos.originalPositionRef, pos.postedPositionRef]));
  const providerLineByKey = new Map((result.evidence.providerLines ?? []).map(line => [line.lineKey, line.providerLineRef]));
  const units: CommittedUsTaxUnit[] = [];

  for (const line of request.input.lines) {
    const component = result.money.components.find(
      item => item.ref.kind === 'merchandise' && item.ref.lineKey === line.lineKey,
    );
    const originalPositionRef = providerLineByKey.get(line.lineKey) ?? line.lineKey;
    const postedPositionRef = originalPositionRef ? postedByOriginal.get(originalPositionRef) : undefined;
    const taxCode = marketPack.taxCodes[line.taxClass];
    if (!component || !originalPositionRef || !postedPositionRef || !taxCode) {
      throw new Error('tax_transaction_position_mapping_incomplete');
    }
    units.push({
      kind: 'line',
      originalPositionRef,
      postedPositionRef,
      taxCode,
      remainingNetMinor: component.final.netMinor,
      remainingTaxMinor: component.final.taxMinor,
    });
  }

  const shippingOriginalRef = `shipping:${result.evidence.calculationRef}`;
  const shippingPostedRef = postedByOriginal.get(shippingOriginalRef);
  if (shippingPostedRef) {
    const deliveryComponent = result.money.components.find(item => item.ref.kind === 'delivery');
    const deliveryInput = request.input.delivery[0];
    const taxCode = deliveryInput ? marketPack.taxCodes[deliveryInput.taxClass] : undefined;
    if (!deliveryComponent || !taxCode) {
      throw new Error('tax_transaction_shipping_mapping_incomplete');
    }
    units.push({
      kind: 'shipping',
      originalPositionRef: shippingOriginalRef,
      postedPositionRef: shippingPostedRef,
      taxCode,
      remainingNetMinor: deliveryComponent.final.netMinor,
      remainingTaxMinor: deliveryComponent.final.taxMinor,
    });
  }

  return {
    id: providerTransactionRef,
    scope: result.evidence.scope,
    currency: request.input.currency,
    taxDate: result.evidence.taxDate,
    payableMinor: result.money.payableMinor,
    refundedMinor: 0,
    units,
  };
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
 * - `payment.refunded` (`full`): reverses committed tax transaction once via `taxAdapter.reverse` and persists via `tax_transaction_reverse`.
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

  async function readOrder(orderId: string): Promise<OrderTaxRow | null> {
    if (!UUID_PATTERN.test(orderId)) return null;
    const { rows } = await db.query(
      `SELECT id, status, currency_code, total_amount_minor, tax_calculation_id, subscription_cycle_id, metadata
       FROM public.commerce_orders
       WHERE id = $1::uuid`,
      [orderId],
    );
    return (rows[0] as unknown as OrderTaxRow | undefined) ?? null;
  }

  return {
    async onPaymentSucceeded(input) {
      const order = await readOrder(input.orderId);
      if (!order || (!includeSubscriptions && isSubscriptionOrder(order)) || !order.tax_calculation_id) {
        return { action: 'skipped_ineligible_order' };
      }
      // Strict idempotency guard: once committed or reversed, never invoke taxAdapter.commit again.
      const existing = await readTaxTransaction(db, order.id);
      if (existing && (existing.status === 'committed' || existing.status === 'reversed')) {
        return { action: 'already_committed', row: existing };
      }
      const evidenceDigest = readTaxEvidenceDigest(order);
      const accepted = taxLifecycle.getAcceptedByCalculationId(order.tax_calculation_id)
        ?? (evidenceDigest ? taxLifecycle.getAcceptedByEvidenceDigest(evidenceDigest) : undefined);
      if (!accepted) {
        throw new Error('tax_transaction_accepted_quote_missing');
      }
      const { vector } = accepted.result.evidence.coverage;
      const reportable = vector.some(row => row.decision === 'in_scope_taxed' || row.decision === 'in_scope_exempt')
        && accepted.result.evidence.positions.fees.length === 0
        && !vector.some(row => row.cell.target.kind === 'fee' && row.decision !== 'out_of_scope');
      if (!reportable) {
        return { action: 'skipped_non_reportable', row: existing };
      }

      const taxDateSec = Math.floor(Date.parse(accepted.result.evidence.taxDate) / 1000);
      const calculatedAtMs = Date.parse(accepted.result.evidence.calculatedAt);
      const expiresAtMs = Date.parse(accepted.result.evidence.expiresAt);
      const expiresSec = Math.floor(expiresAtMs / 1000);
      const minPostedSec = Math.max(taxDateSec, Math.ceil(calculatedAtMs / 1000));
      let currentNow = now();
      if (Math.floor(currentNow.getTime() / 1000) < minPostedSec) {
        const waitMs = minPostedSec * 1000 - currentNow.getTime() + 10;
        if (waitMs > 0 && waitMs <= 1500) {
          await new Promise(resolve => setTimeout(resolve, waitMs));
          currentNow = now();
        }
      }
      const nowSec = Math.floor(currentNow.getTime() / 1000);
      const parsedOccurred = Date.parse(input.occurredAt);
      const occurredMs = Number.isFinite(parsedOccurred) ? parsedOccurred : currentNow.getTime();
      const occurredSec = Math.floor(occurredMs / 1000);
      const postedSec = Math.max(minPostedSec, Math.min(nowSec, Math.max(minPostedSec, occurredSec), expiresSec - 1));
      const postedMs = postedSec * 1000;
      const postedAt = new Date(postedMs).toISOString();
      const capturedMs = Math.max(calculatedAtMs, Math.min(occurredMs, postedMs, expiresAtMs - 1000));
      const capturedAt = new Date(capturedMs).toISOString();
      const sendBefore = new Date(Math.max(currentNow.getTime() + 60_000, expiresAtMs)).toISOString();

      const commitRequest: TaxCommitRequestV1 = {
        calculationRef: {
          scope: accepted.result.evidence.scope,
          ref: accepted.result.evidence.calculationRef,
          evidenceDigest: accepted.result.evidenceDigest,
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
          currency: accepted.request.input.currency,
          payableMinor: accepted.result.money.payableMinor,
          capturedAt,
        },
        sendBefore,
      );

      const commitResult = await taxLifecycle.taxAdapter.commit(commitRequest);
      if (commitResult.kind !== 'committed') {
        throw new Error(`tax_transaction_commit_failed:${commitResult.code}`);
      }

      const { rows } = await db.query(
        'SELECT public.tax_transaction_commit($1::uuid, $2::text, $3::timestamptz, $4::uuid) AS row',
        [order.id, commitResult.providerTransactionRef, postedAt, order.tax_calculation_id],
      );
      const row = rows[0]?.row as TaxTransactionRecord;

      taxLifecycle.recordCommitted(
        order.id,
        buildCommittedOriginal({
          providerTransactionRef: commitResult.providerTransactionRef,
          positions: commitResult.positions,
          accepted,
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
      const order = await readOrder(input.orderId);
      if (!order || (!includeSubscriptions && isSubscriptionOrder(order)) || !order.tax_calculation_id) {
        return { action: 'skipped_ineligible_order' };
      }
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
      const original = taxLifecycle.getCommitted(order.id);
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
          netDeltaMinor: -unit.remainingNetMinor,
          taxDeltaMinor: -unit.remainingTaxMinor,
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

/** Wrap a payment rail's webhook control port so verified captures and full refunds drive tax commit/reversal. */
export function composeWebhookWithTaxLifecycle(
  db: PgQueryExecutor,
  taxProcessor: TaxTransactionWebhookProcessor,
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
        if (applyInput.resultStatus !== 'succeeded'
          && applyInput.resultStatus !== 'refunded'
          && applyInput.resultStatus !== 'partially_refunded') {
          return applied;
        }
        const { rows } = await db.query(
          'SELECT order_id FROM public.commerce_settlement_intents WHERE id = $1::uuid',
          [applyInput.paymentIntentId],
        );
        const orderId = typeof rows[0]?.order_id === 'string' ? rows[0].order_id : null;
        if (!orderId) return applied;

        if (applyInput.resultStatus === 'succeeded') {
          await taxProcessor.onPaymentSucceeded({
            orderId,
            captureEvidenceRef: `capture:${event.providerEventId}`,
            occurredAt: applyInput.occurredAt,
          });
        } else if (applyInput.resultStatus === 'refunded' || applyInput.resultStatus === 'partially_refunded') {
          const opId = refundOperationId(event);
          await taxProcessor.onPaymentRefunded({
            orderId,
            refundKind: applyInput.resultStatus === 'refunded' ? 'full' : 'partial',
            operationId: opId,
            refundEvidenceRef: `refund:${opId}`,
            occurredAt: applyInput.occurredAt,
          });
        }
        return applied;
      },
    };
  };
}
