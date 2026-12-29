import { singleActivationPending } from './acquisition-predecessors.ts';
import { openReturns } from './return-inspection.ts';
import { renewalReview } from './renewal-review.ts';
import type { ClientBase, Pool } from 'pg';
import type { OperationInput, OperationValue } from '../shared/api.ts';
import { exceptionsResult } from '../shared/operator-operation-schemas.ts';

type Page = OperationValue<'operator.exceptionsList'>;
type Item = Page['items'][number];

// The five minutes of the run that asked for this payment ended, and the renewal has no final result. A saved reference
// is no result. A later run takes a new lease, so the time of the attempt decides and not that lease alone.
// A retry is unconfirmed five minutes after it was prepared, also when it never reached the provider.
const unconfirmedRenewals = `(SELECT op.*, coalesce(sent.created_at,op.attempt_prepared_at) AS opened, coalesce(sent.id,op.id)::text AS witness
  FROM public.subscription_renewal_operations op
  LEFT JOIN public.subscription_retry_obligations retry ON retry.renewal_operation_id=op.id AND retry.state='prepared'
  LEFT JOIN public.subscription_retry_receipts sent ON sent.obligation_id=retry.id AND sent.kind='prepare' AND sent.attempt_sequence=retry.attempt_sequence
  WHERE (op.state='attempt_prepared' AND (op.lease_expires_at<=now() OR op.attempt_prepared_at<op.claimed_at))
    OR sent.created_at<now()-interval '5 minutes') op`;

/** How many cases of the kind `renewal_unconfirmed` this database has. */
export const countUnconfirmedRenewals = async (db: Pick<ClientBase, 'query'>): Promise<number> =>
  (await db.query(`SELECT count(*)::int AS n FROM ${unconfirmedRenewals}`)).rows[0].n;

// One snapshot, including the owner's refund reconciliation and grouped activation
// decisions. Never read private provider or purchase-group tables directly.
export const exceptionSources = `
${renewalReview()}, faults(kind,source,opened,order_id,client_id,subscription_id,witness) AS (
  SELECT 'payment', i.id, min(e.occurred_at), i.order_id, NULL::uuid, NULL::uuid,
    i.id::text
  FROM public.payment_truth_events e JOIN public.commerce_settlement_intents i ON i.id=e.settlement_intent_id
  WHERE e.state='open' AND e.outcome='indeterminate' AND i.status<>'settled'
  GROUP BY i.id
  UNION ALL
  SELECT DISTINCT 'net_review', r.id, r.updated_at, NULL::uuid, r.client_id, r.subscription_id,
    jsonb_build_array(r.cycle_id,r.obligation_id,r.attempt_sequence,r.state)::text
  FROM cases r WHERE r.net_fixed
  UNION ALL
  -- Without a proof the payment can be the booked one under another name. The store returns nothing for it.
  SELECT CASE WHEN review.payload ? 'proved' THEN 'payment_return' ELSE 'payment_check' END, review.id, review.occurred_at, i.order_id, NULL::uuid, review.subscription_id, review.payload->>'providerPaymentRef'
  FROM public.subscription_events review JOIN public.commerce_settlement_intents i ON i.renewal_operation_id::text=review.payload->>'renewalOperationId'
  WHERE review.event_type='subscription.renewal_payment_review' AND i.status IN ('settled','cancelled')
    AND (review.payload ? 'proved' OR NOT EXISTS (SELECT FROM public.subscription_events proved WHERE proved.subscription_id=review.subscription_id AND proved.event_type=review.event_type
      AND proved.payload->>'renewalOperationId'=review.payload->>'renewalOperationId' AND proved.payload->'proved' ? (review.payload->>'providerPaymentRef')))
    AND NOT EXISTS (SELECT FROM public.subscription_events returned WHERE returned.subscription_id=review.subscription_id
      AND returned.idempotency_key='renewal-payment-returned:'||i.renewal_operation_id||':'||(review.payload->>'providerPaymentRef'))
  UNION ALL
  SELECT 'renewal_unconfirmed', op.id, op.opened, i.order_id, s.client_id, op.subscription_id, op.witness
  FROM ${unconfirmedRenewals} JOIN public.subscriptions s ON s.id=op.subscription_id
  LEFT JOIN public.commerce_settlement_intents i ON i.renewal_operation_id=op.id
  UNION ALL
  SELECT 'activation', o.id, coalesce(o.paid_at,o.created_at), o.id, NULL, NULL, o.id::text
  FROM public.commerce_orders o
  WHERE o.status IN ('paid','fulfillment_pending','fulfilled','refunded') AND (
    EXISTS (SELECT FROM public.subscription_purchase_group_links(o.id,NULL) g WHERE g.status IN ('pending','refund_required'))
    OR ${singleActivationPending('$1')})
  UNION ALL
  SELECT 'delivery', f.id, f.updated_at, f.order_id, NULL, NULL, f.id::text
  FROM public.fulfillment_shipments f JOIN public.commerce_orders parent ON parent.id=f.order_id
  WHERE parent.status NOT IN ('cancelled','refunded')
    AND (f.status IN ('exception','cancelled') OR (f.replaces_shipment_id IS NOT NULL
      AND (f.status<>'delivered' OR f.delivered_at IS NULL)))
    AND NOT EXISTS (SELECT FROM public.fulfillment_shipments successor WHERE successor.replaces_shipment_id=f.id)
  UNION ALL
  SELECT 'stock', w.id, w.opened_at, w.order_id, w.client_id, w.subscription_id, w.id::text
  FROM public.subscription_stock_wait_cases w WHERE w.state='waiting'
  UNION ALL
  SELECT 'hold', h.id, h.created_at, h.order_id, NULL, NULL, h.id::text
  FROM public.commerce_order_holds h WHERE h.status='active'
  UNION ALL
  SELECT 'refund', o.id, coalesce(o.refunded_at,o.updated_at), o.id, NULL, NULL,
    encode(sha256(convert_to(jsonb_build_array(o.status,public.payment_order_refunds(o.id))::text,'UTF8')),'hex')
  FROM public.payment_order_refund_review_orders() r JOIN public.commerce_orders o ON o.id=r.order_id
  UNION ALL
  SELECT 'refund', r.id, r.received, r.order_id, NULL, NULL, r.id::text
  FROM (${openReturns}) r
  UNION ALL
  -- A legacy claim can store infinity or a year outside the ISO contract.
  -- Keep the fault and a stable cursor. Allow four hours for the source target.
  SELECT 'document', d.id, coalesce(
    min(failure.opened) FILTER (WHERE failure.opened >= timestamptz '0001-01-01 00:00+00'
      AND failure.opened < timestamptz '9999-12-31 20:00+00'),
    CASE WHEN d.created_at >= timestamptz '0001-01-01 00:00+00'
      AND d.created_at < timestamptz '9999-12-31 20:00+00' THEN d.created_at END,
    timestamptz 'epoch'
  ), d.order_id, NULL, NULL, d.id::text
  FROM public.accounting_documents d
  JOIN public.support_document_faults(NULL,statement_timestamp()) failure ON failure.document_id=d.id
  GROUP BY d.id
), projected AS (
  SELECT f.kind, f.witness, date_trunc('milliseconds',f.opened) AS evidence, f.kind||':'||f.source AS reference, f.order_id AS "orderId",
    CASE WHEN f.kind IN ('payment_return','payment_check') THEN f.witness END AS payment,
    coalesce(f.client_id,o.client_id) AS "customerId", coalesce(f.subscription_id,c.subscription_id,a.subscription_id) AS "subscriptionId",
    CASE WHEN f.order_id IS NULL THEN 'inspect_customer' ELSE 'inspect_order' END AS action,
    CASE WHEN f.kind IN ('payment','net_review','payment_return','payment_check','renewal_unconfirmed','refund') THEN 'payments' WHEN f.kind='activation' THEN 'subscriptions'
         WHEN f.kind='document' THEN 'accounting' ELSE 'fulfillment' END AS team,
    CASE WHEN urgent THEN 'P1' ELSE 'P2' END AS priority,
    date_trunc('milliseconds',opened) + CASE WHEN urgent THEN interval '1 hour' ELSE interval '4 hours' END AS due
  FROM faults f LEFT JOIN public.commerce_orders o ON o.id=f.order_id
  LEFT JOIN public.subscription_cycles c ON c.id=o.subscription_cycle_id
  LEFT JOIN public.subscription_activations a ON a.order_id=o.id
  CROSS JOIN LATERAL (SELECT f.kind IN ('payment','net_review','payment_return','payment_check','renewal_unconfirmed','refund','activation') AS urgent) policy
)`;

// Rank by the live occurrence, before pagination. Fetch history only for the visible page.
function queue(staffed: boolean) {
  const deadlines = staffed
    ? `SELECT p.*, date_trunc('milliseconds', coalesce(a.due_at, p.due)) AS deadline
       FROM projected p LEFT JOIN public.support_assignment_open($1) a USING(reference,witness)`
    : 'SELECT p.*, p.due AS deadline FROM projected p';
  return `
SELECT * FROM (${deadlines}) ranked
WHERE ($2::text IS NULL OR ($2='order' AND "orderId"=$3) OR ($2='customer' AND "customerId"=$3)
  OR ($2='subscription' AND ("subscriptionId"=$3 OR EXISTS (
    SELECT FROM public.subscription_purchase_group_links("orderId",$3) g WHERE g.order_id="orderId"))))
AND ($4::timestamptz IS NULL OR (deadline,reference)>($4,$5::text))
AND ($7::timestamptz IS NULL OR deadline <= $7) AND ($8::text IS NULL OR reference=$8)
ORDER BY deadline,reference LIMIT $6`;
}

export async function readExceptions(pool: Pool, { scope, reference, after, dueThrough, limit = 25 }: OperationInput<'operator.exceptionsList'>,
  storeId: string, actorId: string): Promise<Page | null> {
  const values = [storeId, scope?.kind, scope?.id, after?.dueAt, after?.reference, limit + 1, dueThrough, reference];
  type Row = Omit<Item, 'dueAt' | 'evidenceAt' | 'payment'> & { payment: string | null; deadline: Date; due: Date; evidence: Date; witness: string };
  const page = (rows: Row[], staff?: Page['staff'], order?: 'source') => {
    const items = rows.slice(0, limit).map(({ deadline, due: _due, evidence, witness: _witness, payment, ...row }) =>
      ({ ...row, ...(payment ? { payment } : {}), dueAt: deadline.toISOString(), evidenceAt: evidence.toISOString() }));
    const last = items.at(-1);
    return exceptionsResult.parse({ items, ...(staff ? { staff } : {}),
      next: last && rows.length > limit ? { dueAt: last.dueAt, reference: last.reference, ...(order && { order }) } : null });
  };
  try {
    const staff = await readAssignmentStaff(pool, storeId);
    if (!staff) return page((await pool.query<Row>(exceptionSources + queue(false), values)).rows);
    const members = new Set(staff.members.map(member => member.principalId));
    if (!members.has(actorId)) return null;
    if (after?.order !== 'source') {
      const { rows } = await pool.query<Row>(exceptionSources + `
        SELECT p.*,coalesce(public.support_assignment_head($1,p.reference,p.witness),
          '{"status":"unknown","reason":"pending"}'::jsonb) AS assignment
        FROM (${queue(true)}) p ORDER BY deadline,reference`, values);
      for (const row of rows) {
        if (row.assignment?.status === 'assigned' && !members.has(row.assignment.ownerId)) {
          row.assignment = { status: 'unknown', reason: 'unavailable' };
        }
      }
      return page(rows, { ...staff, actorId });
    }
  } catch {
    // Ownership is unknown. Continue below in source order.
  }
  // Never resume an effective-deadline cursor in source order or vice versa. The
  // marked cursor keeps source order, even when ownership is readable again.
  if (dueThrough || (after && after.order !== 'source')) throw new Error('support_queue_unavailable');
  const { rows } = await pool.query<Row>(exceptionSources + queue(false), values);
  return page(rows.map(row => ({ ...row, assignment: { status: 'unknown', reason: 'unavailable' } })), undefined, 'source');
}

export async function readAssignmentStaff(pool: Pool, storeId: string, scheduled = false) {
  const { rows: [result] } = await pool.query<{ staff: Omit<NonNullable<Page['staff']>, 'actorId'> | null }>(
    'SELECT public.support_assignment_staff($1) AS staff', [storeId]);
  const staff = result!.staff;
  if (staff && (!staff.members || staff.members.length > 200 ||
    !staff.members.some(m => m.principalId === staff.supervisorId) ||
    (!scheduled && !staff.members.some(m => m.principalId === staff.leadId)))) {
    throw new Error('support_assignment_unavailable');
  }
  return staff;
}
