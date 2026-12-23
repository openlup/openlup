import type { PgQueryExecutor } from '@openlup/platform/data';
import { createPostgresOrderRefunds, previewOrderRefund, refundSimulatedOrder,
  type NormalizedProviderPaymentWebhook, type OrderRefundConfirmation, type OrderRefundTarget, type PaymentWebhookControlPort,
} from '@openlup/platform/payments';
import type { Pool } from 'pg';
import type { OperationValue } from '../shared/api.ts';
import { isRecord } from '../shared/offer.ts';
import { inspectReturn } from './return-inspection.ts';
import { usesRefundPositions, type createTaxPosting } from './tax-transactions.ts';

type Preview = OperationValue<'operator.refundPreview'>;
type Blocked = NonNullable<Preview['blocked']>;
type RefundAdapter = Parameters<typeof createPostgresOrderRefunds>[0]['adapter'];
interface RefundRail { provider: string; mode: 'live' | 'test'; adapter: RefundAdapter }
type Refusal = { ok: false; code: string };

const refusal = (error: unknown): Refusal => {
  if (error instanceof Error && error.message.startsWith('payment_refund_')) {
    return { ok: false, code: error.message === 'payment_refund_amount_changed' ? 'order_refund_amount_changed' : 'order_refund_review_required' };
  }
  throw error;
};

export type RefundTax = Pick<ReturnType<typeof createTaxPosting>, 'corrects' | 'correct' | 'postPaidOrder'>;

/**
 * Every tab uses the same key for a return. A refused attempt moved no money, so the next one
 * takes the next key. An open or settled attempt always answers with its own receipt.
 */
export async function requestNextKey<T extends { status: string }>(key: string, send: (key: string) => Promise<T>): Promise<T> {
  let receipt = await send(key);
  for (let attempt = 2; receipt.status === 'refused' && 'replayed' in receipt && receipt.replayed === true && attempt <= 50; attempt++) {
    receipt = await send(key + ':' + attempt);
  }
  return receipt;
}

const orderSql = `SELECT o.id,o.status,o.currency_code,o.total_amount_minor::float8 AS total,o.metadata,
    o.renewal_operation_id IS NOT NULL AS renewal, o.subscription_cycle_id IS NOT NULL AS subscription,
    i.channel_key, i.status AS intent_status, (public.payment_refund_readback(i.id)->>'refundCents')::float8 AS observed, public.payment_order_refund_balance(o.id) AS balance,
    i.id AS intent_id, public.payment_order_refund_tax(o.id) AS tax,
    public.payment_order_refund_corrections(o.id)<>'[]'::jsonb AS correction_due,
    coalesce(public.payment_order_refunds(o.id),'[]'::jsonb) AS refunds,
    EXISTS (SELECT FROM public.subscription_purchase_group_links(o.id,NULL) g WHERE g.status<>'active') AS group_open,
    ARRAY(SELECT jsonb_build_object('sourceOrdinal',l.ordinal,'sku',s.sku,'title',s.title,'paidQuantity',l.paid,
        'refundableQuantity',l.paid-coalesce(b.used,0))
      FROM (SELECT coalesce(source_line_ordinal,line_ordinal) AS ordinal,sum(quantity)::int AS paid,(array_agg(sku_id))[1] AS sku_id
        FROM public.commerce_order_items WHERE order_id=o.id GROUP BY 1) l
      LEFT JOIN public.catalog_skus s ON s.id=l.sku_id
      LEFT JOIN (SELECT (p->>'sourceOrdinal')::int AS ordinal,sum((p->>'quantity')::int)::int AS used
        FROM jsonb_array_elements(coalesce(public.payment_order_refunds(o.id),'[]'::jsonb)) r, jsonb_array_elements(r->'positions') p
        WHERE r->>'status'='settled' GROUP BY 1) b USING(ordinal) ORDER BY l.ordinal) AS lines
  FROM public.commerce_orders o LEFT JOIN public.commerce_settlement_intents i ON i.order_id=o.id
  WHERE o.id=$1::uuid`;

/**
 * One refund for the order drawer and for a received return. The payment that
 * captured the order decides the way back: the simulator records it at once,
 * a provider adapter sends it and its signed event settles it. Authorize first.
 */
export function composeOrderRefunds(pool: Pool, rail?: RefundRail, taxPosting?: RefundTax) {
  const adapter = rail?.adapter;
  // Store refunds are proven with test accounts only. A live payment keeps the provider's own dashboard.
  const sends = rail?.mode === 'test' && adapter?.capabilities.refundCreate === 'supported'
    && adapter.capabilities.refundObservation === 'supported';
  const refunds = adapter && createPostgresOrderRefunds({ db: pool, adapter });

  async function read(orderId: string) {
    const row = (await pool.query(orderSql, [orderId])).rows[0];
    if (!row) return null;
    const quote = isRecord(row.metadata?.quoteSnapshot) ? row.metadata.quoteSnapshot.quote : null;
    const simulated = row.channel_key === 'sandbox';
    const settled = row.refunds.filter((refund: { status: string }) => refund.status === 'settled')
      .reduce((sum: number, refund: { amountMinor: number }) => sum + refund.amountMinor, 0);
    const open = row.refunds.find((refund: { status: string }) => refund.status !== 'settled')?.status;
    const exclusive = isRecord(quote) && quote.taxIncluded === false;
    const taxItems = exclusive && usesRefundPositions({ metadata: row.metadata });
    // The store sends such a refund only when its own tax connection can follow it.
    const tax: { mode: 'lines' | 'full'; state: string } | null = exclusive && row.tax && sends && row.channel_key === rail?.provider
      && await taxPosting?.corrects(row.id) ? row.tax : null;
    const blocked: Blocked | null = open === 'pending' || open === 'unknown' ? open
      : row.metadata?.source === 'admin_manual_refund' ? 'recorded'
      // The provider confirmed money that no store refund explains.
      : (row.observed ?? 0) > settled ? (!exclusive ? 'observed' : taxItems ? 'tax_items_observed' : 'tax_provider_observed')
      // A refund that the store sent stays here until its tax is reversed, also while the tax connection is missing.
      : row.correction_due ? 'tax_correction' : row.tax?.state === 'correction_pending' ? 'tax_items_observed'
      : row.status === 'refunded' ? (settled === row.total ? 'refunded' : 'review')
      : row.intent_status !== 'settled' || !['paid', 'fulfillment_pending', 'fulfilled'].includes(row.status) ? 'unpaid'
      // Signed evidence that was not applied, such as a dispute, comes before any advice to refund elsewhere.
      : !row.group_open && row.balance?.status === 'payment_review' ? 'review'
      : simulated && (row.renewal || exclusive) ? (row.renewal ? 'renewal_simulator' : 'tax_simulator')
      : row.renewal ? 'renewal' : exclusive && !tax ? (taxItems ? 'tax_items' : 'tax_provider')
      : tax?.state === 'sale_pending' ? 'tax_sale' : tax?.state === 'review' ? 'tax_items'
      : !simulated && (!sends || row.channel_key !== rail?.provider) ? 'provider'
      : row.group_open ? 'group'
      : row.balance && row.balance.status !== 'confirmed' ? 'review' : null;
    return { row, simulated, settled, blocked, taxFollows: tax !== null, wholeOnly: tax?.mode === 'full' };
  }

  /** A return names the whole order or its received items. The operator never types an ID or a quantity for it. */
  async function readReturn(returnRef: string, orderId: string): Promise<{ target: OrderRefundTarget } | { blocked: Blocked }> {
    const inspection = await inspectReturn(pool, returnRef, true);
    if (!inspection?.approved || inspection.row.order_id !== orderId || inspection.decision === 'none') return { blocked: 'return_open' };
    const { row } = inspection;
    if (inspection.decision === 'awaiting_receipt') return { blocked: 'return_waiting' };
    if (row.settled) return { blocked: 'refunded' };
    if (row.refund_mode === 'full' && row.whole_order) return { target: { kind: 'remaining' } };
    if (!row.quantities) return { blocked: 'return_items' };
    return { target: { kind: 'lines', lines: Object.entries(row.quantities as Record<string, number>)
      .map(([ordinal, quantity]) => ({ sourceOrdinal: Number(ordinal), quantity })).sort((a, b) => a.sourceOrdinal - b.sourceOrdinal) } };
  }

  return {
    async preview(input: { orderId: string; returnRef?: string; target?: OrderRefundTarget }): Promise<{ ok: true; value: Preview } | Refusal> {
      const order = await read(input.orderId);
      if (!order) return { ok: false, code: 'starter_order_not_found' };
      const { row, simulated, settled } = order;
      const returned = order.blocked || !input.returnRef ? null : await readReturn(input.returnRef, row.id);
      let blocked = order.blocked ?? (returned && 'blocked' in returned ? returned.blocked : null);
      const target: OrderRefundTarget = returned && 'target' in returned ? returned.target : input.target ?? { kind: 'remaining' };
      if (!blocked && order.wholeOnly && target.kind === 'lines') blocked = 'tax_part';
      let offer: Preview['offer'] = null;
      if (!blocked) {
        try {
          const { amountMinor, refundedMinor } = await previewOrderRefund(pool, { orderId: row.id, target });
          const { rows: [approval] } = input.returnRef
            ? await pool.query('SELECT refund_amount_minor::float8 AS amount FROM public.commerce_return_requests WHERE id=$1 AND refund_mode=$2',
              [input.returnRef, 'partial']) : { rows: [] };
          if (approval && approval.amount !== amountMinor) blocked = 'return_amount';
          else if (amountMinor > 0) offer = { target: target as NonNullable<Preview['offer']>['target'], amountMinor, refundedMinor };
        } catch (error) {
          const { code } = refusal(error);
          if (input.target) return { ok: false, code };
          blocked = 'review';
        }
      }
      return { ok: true, value: { orderId: row.id, currency: row.currency_code, paidMinor: row.total, refundedMinor: settled,
        lines: row.lines, blocked, offer, simulated, wholeOnly: order.wholeOnly,
        subscription: row.subscription } };
    },

    async refund(input: { orderId: string; returnRef?: string; target: OrderRefundTarget; confirmed: OrderRefundConfirmation; commandKey: string }) {
      const order = await read(input.orderId);
      if (!order) return { ok: false, code: 'starter_order_not_found' } satisfies Refusal;
      // A repeated click finds its refund already open or settled. Only the ledger can tell it from a new request.
      if (order.blocked && !['pending', 'unknown', 'refunded', 'tax_correction'].includes(order.blocked)) {
        return { ok: false, code: 'order_refund_review_required' } satisfies Refusal;
      }
      const idempotencyKey = input.returnRef ? 'return:' + input.returnRef : 'order:' + input.commandKey;
      const command = { orderId: order.row.id as string, idempotencyKey, target: input.target, confirmed: input.confirmed };
      try {
        if (input.returnRef && !order.blocked) {
          const returned = await readReturn(input.returnRef, order.row.id);
          if (JSON.stringify('target' in returned ? returned.target : null) !== JSON.stringify(input.target)
            && !('blocked' in returned && returned.blocked === 'refunded')) {
            return { ok: false, code: 'order_refund_review_required' } satisfies Refusal;
          }
        }
        const send = async (key: string) => order.simulated ? refundSimulatedOrder(pool, { ...command, idempotencyKey: key })
          : sends && refunds ? refunds.request({ ...command, idempotencyKey: key, taxFollows: order.taxFollows }) : { status: 'unsupported' as const };
        const receipt = await (input.returnRef ? requestNextKey(idempotencyKey, send) : send(idempotencyKey));
        if (receipt.status === 'unsupported') return { ok: false, code: 'order_refund_review_required' } satisfies Refusal;
        // The signed event can settle the refund before this reply. A tax failure stays listed and is tried again.
        if (receipt.status === 'settled') await taxPosting?.correct(command.orderId).catch(() => undefined);
        return { ok: true as const, replayed: receipt.replayed, receiptId: receipt.id,
          value: { orderId: command.orderId, status: receipt.status, amountMinor: receipt.amountMinor, currency: receipt.currency } };
      } catch (error) { return refusal(error); }
    },

    /** Ask the provider about an unanswered refund, match an applied event and finish its tax. Sends no money. */
    async check(orderId: string) {
      try {
        const before = await read(orderId);
        const receipt = await refunds?.recheck({ orderId });
        if (before?.blocked === 'tax_sale') await taxPosting?.postPaidOrder(before.row.intent_id).catch(() => undefined);
        await taxPosting?.correct(orderId).catch(() => undefined);
        const after = await read(orderId);
        const tax = after?.blocked === 'tax_correction' || after?.blocked === 'tax_sale' ? 'pending' as const
          : before?.blocked === 'tax_correction' || before?.blocked === 'tax_sale' ? 'done' as const : null;
        return { ok: true as const, value: { orderId, status: receipt?.status ?? null, tax } };
      } catch (error) { return refusal(error); }
    },
  };
}
export type OrderRefunds = ReturnType<typeof composeOrderRefunds>;

/** Settle the open request once its signed refund event has been applied. A repeated event finds nothing left to do. */
export function settleRefundWebhook(db: PgQueryExecutor, adapter: RefundAdapter,
  event: NormalizedProviderPaymentWebhook, control: PaymentWebhookControlPort): PaymentWebhookControlPort {
  if (event.eventType !== 'payment.refunded' || !control.applyPaymentResult) return control;
  const refunds = createPostgresOrderRefunds({ db, adapter });
  return { ...control, async applyPaymentResult(input) {
    const applied = await control.applyPaymentResult!(input);
    const { rows: [row] } = await db.query('SELECT order_id FROM public.commerce_settlement_intents WHERE id=$1::uuid', [input.paymentIntentId]);
    if (typeof row?.order_id === 'string') {
      // An event that does not match the request leaves it open for review.
      await refunds.settle({ orderId: row.order_id }).catch(refusal);
    }
    return applied;
  } };
}
