import type { Pool } from 'pg';
import { collectPaidFulfillmentRecoveryCandidates, createPostgresPaidFulfillmentRecoveryOpsPort } from '@openlup/platform/fulfillment';

// Only the existing cancellation or dispatch owner can authorize a write.
// A snapshot mismatch is an instruction to refresh, never permission to requeue.
export async function inspectDispatch(db: { query: Pool['query'] }, order: {
  orderId: string; status: string; activeHoldCount: number;
  holds: readonly { id: string; status: string }[];
  fulfillment: { fulfillmentOrderId: string | null; status: string | null };
}) {
  await db.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
  const { rows } = await db.query(`SELECT o.status, clock_timestamp() AS now, s.id, s.status AS shipment_status,
    s.handed_over_at IS NOT NULL AS handed_over, s.port_key, s.provider_type,
    EXISTS (SELECT FROM public.shipment_external_refs WHERE shipment_id=s.id AND ref_role='dispatch') AS external_dispatch,
    ARRAY(SELECT CASE WHEN status='submitting' AND (claim_expires_at > now()) IS NOT TRUE THEN 'uncertain'
      ELSE status END FROM public.commerce_fulfillment_provider_commands WHERE shipment_id=s.id) AS commands,
    ARRAY(SELECT h.id FROM public.commerce_order_holds h
      WHERE h.order_id=o.id AND h.status='active') AS holds
    FROM public.commerce_orders o LEFT JOIN public.fulfillment_shipments s ON s.order_id=o.id
      AND NOT EXISTS (SELECT FROM public.fulfillment_shipments n WHERE n.replaces_shipment_id=s.id)
    WHERE o.id=$1`, [order.orderId]);
  const current = rows[0];
  const activeIds = new Set(order.holds.filter(hold => hold.status === 'active').map(hold => hold.id));
  if (rows.length !== 1 || current.status !== order.status
    || current.holds.length !== order.activeHoldCount || current.holds.length !== activeIds.size
    || current.holds.some((id: string) => !activeIds.has(id))
    || current.id !== order.fulfillment.fulfillmentOrderId || current.shipment_status !== order.fulfillment.status)
    return { route: 'refresh' };
  const providerRef = current.provider_type ?? '';
  const port = createPostgresPaidFulfillmentRecoveryOpsPort(db, { portKey: current.port_key ?? '', providerRef });
  const criteria = { now: current.now, minimumAgeSeconds: 0 };
  const facts = await port.readRecoveryInputs({ ...criteria, orderIds: [order.orderId], limit: 1 });
  if (facts.orders.length !== 1 || (current.id && !facts.fulfillmentOrders.some(row => row.id === current.id)))
    return { route: 'refresh' };
  // A tracking exception can follow either a label or a manual handoff. Only the latter records handed_over_at.
  const ref = facts.dispatchRefs?.find(row => row.fulfillment_order_id === current.id);
  const tracking = ref?.id ? { route: 'track', dispatchRefId: ref.id } : { route: 'track' };
  if (current.handed_over || ['handed_over', 'in_transit', 'delivered'].includes(current.shipment_status)) return tracking;
  const candidate = collectPaidFulfillmentRecoveryCandidates({ ...facts, ...criteria, providerRef }).candidates
    .find(row => row.fulfillmentOrderId === current.id);
  // The cancellation fence also sees carrier commands and external evidence without a direct dispatch row.
  const commands: string[] = current.commands;
  const references = { ...(ref?.id && { dispatchRefId: ref.id }),
    ...(candidate?.outboxEventId && { outboxEventId: candidate.outboxEventId }) };
  if (commands.some(status => ['uncertain', 'accepted', 'manual_review'].includes(status))
    || (current.external_dispatch && ref?.status !== 'created')) return { route: 'reconcile', ...references };
  if (!ref && commands.includes('confirmed')) return tracking;
  if (!ref && commands.some(status => ['queued', 'claimed', 'submitting', 'retry_wait'].includes(status)))
    return { route: 'wait', ...references };
  if (!candidate) return ref ? tracking : { route: 'inspect' };
  const { recoveryPosture, outboxEventId } = candidate;
  const route = recoveryPosture === 'wait_for_existing_automation' ? 'wait'
    : candidate.recommendedAction === 'inspect_missing_dispatch_ref' ? 'inspect'
    : current.id ? 'reconcile' : activeIds.size ? 'hold'
    : recoveryPosture === 'automatic_local_requeue_safe' && outboxEventId ? 'local' : 'inspect';
  return { route, ...references };
}
