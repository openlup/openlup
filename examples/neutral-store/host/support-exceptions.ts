import { renewalReview } from './renewal-review.ts';
import type { Pool } from 'pg';
import type { OperationInput, OperationValue } from '../shared/api.ts';
import { exceptionsResult } from '../shared/operator-operation-schemas.ts';

type Page = OperationValue<'operator.exceptionsList'>;
type Item = Page['items'][number];

// One snapshot, including the owner's refund reconciliation and grouped activation
// decisions. Never read private provider or purchase-group tables directly.
const queue = `
${renewalReview()}, faults(kind,source,opened,order_id,client_id,subscription_id) AS (
  SELECT 'payment', i.id, min(e.occurred_at), i.order_id, NULL::uuid, NULL::uuid
  FROM public.payment_truth_events e JOIN public.commerce_settlement_intents i ON i.id=e.settlement_intent_id
  WHERE e.state='open' AND e.outcome='indeterminate' AND i.status<>'settled'
  GROUP BY i.id
  UNION ALL
  SELECT DISTINCT 'net_review', r.id, r.updated_at, NULL::uuid, r.client_id, r.subscription_id
  FROM cases r WHERE r.net_fixed
  UNION ALL
  SELECT 'activation', o.id, coalesce(o.paid_at,o.created_at), o.id, NULL, NULL
  FROM public.commerce_orders o
  WHERE o.status IN ('paid','fulfillment_pending','fulfilled','refunded') AND (
    EXISTS (SELECT FROM public.subscription_purchase_group_links(o.id,NULL) g WHERE g.status IN ('pending','refund_required'))
    OR (o.status<>'refunded' AND EXISTS (SELECT FROM public.subscription_activations a
      WHERE a.order_id=o.id AND a.state='provisional')
      AND NOT EXISTS (SELECT FROM public.subscription_purchase_group_links(o.id,NULL))))
  UNION ALL
  SELECT 'delivery', f.id, f.updated_at, f.order_id, NULL, NULL
  FROM public.fulfillment_shipments f JOIN public.commerce_orders parent ON parent.id=f.order_id
  WHERE parent.status NOT IN ('cancelled','refunded')
    AND (f.status IN ('exception','cancelled') OR (f.replaces_shipment_id IS NOT NULL
      AND (f.status<>'delivered' OR f.delivered_at IS NULL)))
    AND NOT EXISTS (SELECT FROM public.fulfillment_shipments successor WHERE successor.replaces_shipment_id=f.id)
  UNION ALL
  SELECT 'stock', w.id, w.opened_at, w.order_id, w.client_id, w.subscription_id
  FROM public.subscription_stock_wait_cases w WHERE w.state='waiting'
  UNION ALL
  SELECT 'hold', h.id, h.created_at, h.order_id, NULL, NULL
  FROM public.commerce_order_holds h WHERE h.status='active'
  UNION ALL
  SELECT 'refund', o.id, coalesce(o.refunded_at,o.updated_at), o.id, NULL, NULL
  FROM public.payment_order_refund_review_orders() r JOIN public.commerce_orders o ON o.id=r.order_id
  UNION ALL
  SELECT 'document', d.id, min(failure.opened), d.order_id, NULL, NULL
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
  SELECT f.kind, f.kind||':'||f.source AS reference, f.order_id AS "orderId",
    coalesce(f.client_id,o.client_id) AS "customerId", coalesce(f.subscription_id,c.subscription_id,a.subscription_id) AS "subscriptionId",
    CASE WHEN f.order_id IS NULL THEN 'inspect_customer' ELSE 'inspect_order' END AS action,
    CASE WHEN f.kind IN ('payment','net_review','refund') THEN 'payments' WHEN f.kind='activation' THEN 'subscriptions'
         WHEN f.kind='document' THEN 'accounting' ELSE 'fulfillment' END AS team,
    CASE WHEN urgent THEN 'P1' ELSE 'P2' END AS priority,
    date_trunc('milliseconds',opened) + CASE WHEN urgent THEN interval '1 hour' ELSE interval '4 hours' END AS due
  FROM faults f LEFT JOIN public.commerce_orders o ON o.id=f.order_id
  LEFT JOIN public.subscription_cycles c ON c.id=o.subscription_cycle_id
  LEFT JOIN public.subscription_activations a ON a.order_id=o.id
  CROSS JOIN LATERAL (SELECT f.kind IN ('payment','net_review','refund','activation') AS urgent) policy
)
SELECT * FROM projected
WHERE ($1::text IS NULL OR ($1='order' AND "orderId"=$2) OR ($1='customer' AND "customerId"=$2)
  OR ($1='subscription' AND ("subscriptionId"=$2 OR EXISTS (
    SELECT FROM public.subscription_purchase_group_links("orderId",$2) g WHERE g.order_id="orderId"))))
AND ($3::timestamptz IS NULL OR (due,reference)>($3,$4::text))
ORDER BY due,reference LIMIT $5`;

export async function readExceptions(pool: Pool, { scope, after, limit = 25 }: OperationInput<'operator.exceptionsList'>): Promise<Page> {
  const { rows } = await pool.query<Omit<Item, 'dueAt'> & { due: Date }>(queue,
    [scope?.kind, scope?.id, after?.dueAt, after?.reference, limit + 1]);
  const items = rows.slice(0, limit).map(({ due, ...row }) => ({ ...row, dueAt: due.toISOString() }));
  const last = items.at(-1);
  return exceptionsResult.parse({ items, next: last && rows.length > limit ? { dueAt: last.dueAt, reference: last.reference } : null });
}
