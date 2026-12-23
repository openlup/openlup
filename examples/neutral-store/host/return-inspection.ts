import type { Pool } from 'pg';
import type { OperationValue } from '../shared/api.ts';
import { returnRecordReceiptInput } from '../shared/operator-operation-schemas.ts';
import type { ReturnStockBinding } from './return-stock.ts';

type Review = NonNullable<OperationValue<'operator.returnInspect'>['review']>;
type Position = Review['positions'][number];

// Refund summaries identify a source ordinal, not a physical item. A subset
// of a split ordinal could belong to a different paid item. Return NULL for
// the entire match in that case, including when checking a buyer notice.
export const returnQuantities = `(
  SELECT CASE WHEN bool_and(items=1 OR qty=paid) THEN jsonb_object_agg(ordinal,qty) END
  FROM (
    SELECT coalesce(i.source_line_ordinal,i.line_ordinal) AS ordinal, count(*) AS items,
      sum(i.quantity) AS paid, sum((l->>'quantity')::int) AS qty
    FROM public.commerce_order_items i
    LEFT JOIN jsonb_array_elements(contents->'lines') l ON i.id=(l->>'orderItemId')::uuid
    WHERE i.order_id=o.id GROUP BY 1 HAVING count(l)>0
  ) positions)`;

// Both the queue and the detail must agree on when money is reconciled.
// A matching amount or a refunded order status alone cannot identify a return.
export function receivedReturns(forOrder = false) {
  return `
  SELECT a.*, coalesce(a.balance->>'status'='confirmed' AND a.balance->>'currency'=a.currency_code AND
    CASE WHEN a.refund_mode='full' AND a.whole_order THEN a.balance->>'remainingMinor'='0'
    WHEN count(*) OVER (
      PARTITION BY a.order_id,a.refund_mode,a.refund_amount_minor,a.quantities)=1 THEN
      (SELECT count(*)=1 FROM jsonb_array_elements(a.refunds) f
        WHERE f->>'status'='settled' AND f->>'currency'=a.currency_code
          AND (a.refund_mode='full' OR (f->>'amountMinor')::bigint=a.refund_amount_minor) AND a.quantities=(
            SELECT jsonb_object_agg(p->>'sourceOrdinal',p->'quantity')
            FROM jsonb_array_elements(f->'positions') p))
    ELSE false END, false) AS settled
  FROM (
    SELECT r.id,r.order_id,r.refund_mode,r.refund_amount_minor,o.currency_code,
      (contents->>'receivedAt')::timestamptz AS received,
      public.payment_order_refunds(o.id) AS refunds, public.payment_order_refund_balance(o.id) AS balance,
      (SELECT jsonb_object_agg(i.id,i.quantity) FROM public.commerce_order_items i WHERE i.order_id=o.id)
        = (SELECT jsonb_object_agg(l->>'orderItemId',l->'quantity') FROM jsonb_array_elements(contents->'lines') l) AS whole_order,
      ${returnQuantities} AS quantities
    FROM public.commerce_return_requests r JOIN public.commerce_orders o ON o.id=r.order_id
    CROSS JOIN LATERAL public.commerce_return_contents(r.id) contents
    WHERE r.status='approved' AND r.refund_mode IN ('partial','full') AND contents->>'receivedAt' IS NOT NULL
      ${forOrder ? 'AND r.order_id=target.order_id' : ''}
  ) a`;
}

const inspectReturnSql = `
  SELECT target.id,target.order_id,target.status,target.reason_code,target.customer_note,target.admin_note,target.requested_at,target.updated_at,
    target.refund_mode,target.decided_by,o.currency_code,o.status AS order_status,o.renewal_operation_id IS NOT NULL AS renewal,
    CASE WHEN target.status='approved' AND target.refund_mode='partial' THEN target.refund_amount_minor
         WHEN target.refund_mode='full' AND a.whole_order THEN o.total_amount_minor END AS refund_amount_minor,
    contents,a.settled,a.whole_order,a.quantities,
    a.quantities=(SELECT jsonb_object_agg(p->>'sourceOrdinal',p->'quantity')
      FROM jsonb_array_elements(a.refunds->0->'positions') p WHERE p->>'sourceOrdinal'<>'0') AS matches_receipt,
    public.payment_order_refunds(o.id) AS refunds, public.payment_order_refund_balance(o.id) AS balance,
    ARRAY(SELECT jsonb_build_object('orderItemId',i.id,'paidQuantity',i.quantity,'sourceOrdinal',s.ordinal,
      'lineKey',paid.key,'box',(SELECT (part->>'bundleCode')||' #'||(part->>'bundleIndex')
        FROM jsonb_array_elements(o.metadata#>'{orderDraftSnapshot,context,bundleAllocations}') part
        WHERE part->>'lineKey'=paid.key))
      FROM jsonb_array_elements(contents->'lines') l JOIN public.commerce_order_items i ON i.id=(l->>'orderItemId')::uuid
      CROSS JOIN LATERAL (SELECT coalesce(i.source_line_ordinal,i.line_ordinal) AS ordinal) s
      CROSS JOIN LATERAL (SELECT o.metadata#>>ARRAY['orderDraftSnapshot','context','purchaseSelection','lines',
        (s.ordinal-1)::text,'lineKey'] AS key) paid
      WHERE i.order_id=o.id ORDER BY i.line_ordinal,i.id) AS positions
  FROM public.commerce_return_requests target JOIN public.commerce_orders o ON o.id=target.order_id
  CROSS JOIN LATERAL public.commerce_return_contents(target.id) contents
  LEFT JOIN LATERAL (${receivedReturns(true)}) a ON a.id=target.id
  WHERE target.id=$1::uuid`;

// A stale detail must pass the same check again on command. Only the live
// payment owner can verify the capture and reserve the transfer atomically.
export async function inspectReturn(pool: Pool, returnRef: string, connected: boolean) {
  const row = (await pool.query(inspectReturnSql, [returnRef])).rows[0];
  if (!row) return null;
  const approved = row.status === 'approved';
  const full = approved && row.refund_mode === 'full' && row.whole_order && row.contents.receivedAt
    && !row.renewal && row.decided_by && connected;
  const decision: Review['decision'] = !approved || row.refund_mode === 'none' ? 'none'
    : !row.contents.receivedAt ? 'awaiting_receipt' : row.settled ? 'settled'
    : full && ['paid', 'fulfilled', 'fulfillment_pending'].includes(row.order_status)
      && !row.balance && !row.refunds?.length ? 'request_remaining' : 'review';

  // A full pending reservation or settled transfer blocks a fresh payout.
  // Only the payment owner can check the original command key for replay.
  const receipt = full && row.matches_receipt && row.refunds?.length === 1 ? row.refunds[0] : null;
  const checkReplay = Boolean(receipt && receipt.currency === row.currency_code && receipt.amountMinor === Number(row.refund_amount_minor)
    && ((receipt.status === 'pending' && row.balance?.status === 'payment_pending')
      || (receipt.status === 'settled' && decision === 'settled')));
  return { row, approved, decision, checkReplay };
}

export async function inspectReceipt(owner: ReturnStockBinding | undefined, request: string,
  contents: Pick<OperationValue<'operator.returnInspect'>, 'lines' | 'receivedAt'>,
  positions: Omit<Position, 'stock'>[], includeCondition: boolean): Promise<Pick<Review, 'receivedCondition' | 'positions'>> {
  // One condition applies to the whole receipt, independently of per-item movements.
  let receivedCondition: Review['receivedCondition'] = null;
  if (includeCondition && contents.receivedAt && owner) {
    try {
      receivedCondition = returnRecordReceiptInput.shape.receivedCondition.safeParse(await owner.readCondition(request)).data ?? null;
    } catch {
      // An unavailable reader leaves the condition unknown.
    }
  }
  const result: Position[] = [];
  for (const position of positions) {
    let stock: Position['stock'] = null;
    const line = contents.lines.find(item => item.orderItemId === position.orderItemId);
    if (line && contents.receivedAt && owner?.readDecision) {
      try {
        const read = await owner.readDecision(request, line.orderItemId);
        if (read?.returnRequestId === request && read.orderItemId === line.orderItemId && read.quantity === line.quantity)
          stock = { disposition: read.disposition, movement: read.movement };
      } catch {
        // A missing warehouse observation cannot erase the physical receipt.
      }
    }
    result.push({ ...position, stock });
  }
  return { ...(includeCondition && { receivedCondition }), positions: result };
}
