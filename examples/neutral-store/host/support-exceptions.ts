import { singleActivationPending } from './acquisition-predecessors.ts';
import { receivedReturns } from './return-inspection.ts';
import { renewalReview } from './renewal-review.ts';
import type { ClientBase, Pool } from 'pg';
import type { OperationInput, OperationValue } from '../shared/api.ts';
import { exceptionsResult } from '../shared/operator-operation-schemas.ts';

type Page = OperationValue<'operator.exceptionsList'>;
type Item = Page['items'][number];

// The run that asked for this payment ended or took longer than its five minutes, and the renewal has no final result. A
// saved reference is no result. The job ledger says when the pass that asked ended; one job runs the renewals and their
// payment retries. While a pass from that time still holds its job, only the lease decides. A pass that died holds nothing
// once the next one starts. A later run takes a new lease, so the time of the attempt decides and not that lease alone.
const unconfirmedRenewal = `op.state='attempt_prepared' AND (op.lease_expires_at<=now() OR op.attempt_prepared_at<op.claimed_at
  OR (EXISTS (SELECT FROM public.platform_job_runs run WHERE run.job_name LIKE 'subscription-renewal:%'
      AND run.started_at<=op.attempt_prepared_at AND run.finished_at>=op.attempt_prepared_at)
    AND NOT EXISTS (SELECT FROM public.platform_job_controls job JOIN public.platform_job_runs run ON run.id=job.lease_token
      WHERE job.job_name LIKE 'subscription-renewal:%' AND run.started_at<=op.attempt_prepared_at)))`;

/** How many cases of the kind `renewal_unconfirmed` this database has. */
export const countUnconfirmedRenewals = async (db: Pick<ClientBase, 'query'>): Promise<number> =>
  (await db.query(`SELECT count(*)::int AS n FROM public.subscription_renewal_operations op WHERE ${unconfirmedRenewal}`)).rows[0].n;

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
  SELECT 'renewal_unconfirmed', op.id, op.attempt_prepared_at, i.order_id, s.client_id, op.subscription_id, op.id::text
  FROM public.subscription_renewal_operations op JOIN public.subscriptions s ON s.id=op.subscription_id
  LEFT JOIN public.commerce_settlement_intents i ON i.renewal_operation_id=op.id
  WHERE ${unconfirmedRenewal}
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
  FROM (${receivedReturns()}) r WHERE NOT r.settled
  UNION ALL
  SELECT 'document', d.id, min(failure.opened), d.order_id, NULL, NULL, d.id::text
  FROM public.accounting_documents d JOIN (
    SELECT id AS document_id, coalesce(submission_updated_at, updated_at) AS opened
    FROM public.accounting_documents WHERE submission_state='rejected'
    UNION ALL
    SELECT document_id, updated_at FROM public.accounting_document_requests WHERE status='failed'
    UNION ALL
    SELECT document_id, updated_at FROM public.accounting_document_deliveries WHERE status IN ('failed','abandoned')
  ) failure ON failure.document_id=d.id
  GROUP BY d.id
), projected AS (
  SELECT f.kind, f.witness, date_trunc('milliseconds',f.opened) AS evidence, f.kind||':'||f.source AS reference, f.order_id AS "orderId",
    coalesce(f.client_id,o.client_id) AS "customerId", coalesce(f.subscription_id,c.subscription_id,a.subscription_id) AS "subscriptionId",
    CASE WHEN f.order_id IS NULL THEN 'inspect_customer' ELSE 'inspect_order' END AS action,
    CASE WHEN f.kind IN ('payment','net_review','renewal_unconfirmed','refund') THEN 'payments' WHEN f.kind='activation' THEN 'subscriptions'
         WHEN f.kind='document' THEN 'accounting' ELSE 'fulfillment' END AS team,
    CASE WHEN urgent THEN 'P1' ELSE 'P2' END AS priority,
    date_trunc('milliseconds',opened) + CASE WHEN urgent THEN interval '1 hour' ELSE interval '4 hours' END AS due
  FROM faults f LEFT JOIN public.commerce_orders o ON o.id=f.order_id
  LEFT JOIN public.subscription_cycles c ON c.id=o.subscription_cycle_id
  LEFT JOIN public.subscription_activations a ON a.order_id=o.id
  CROSS JOIN LATERAL (SELECT f.kind IN ('payment','net_review','renewal_unconfirmed','refund','activation') AS urgent) policy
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
  type Row = Omit<Item, 'dueAt' | 'evidenceAt'> & { deadline: Date; due: Date; evidence: Date; witness: string };
  const page = (rows: Row[], staff?: Page['staff'], order?: 'source') => {
    const items = rows.slice(0, limit).map(({ deadline, due: _due, evidence, witness: _witness, ...row }) =>
      ({ ...row, dueAt: deadline.toISOString(), evidenceAt: evidence.toISOString() }));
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
