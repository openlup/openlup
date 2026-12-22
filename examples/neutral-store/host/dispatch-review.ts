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
    EXISTS (SELECT FROM public.fulfillment_dispatch_refs d
      JOIN public.fulfillment_ports p ON p.port_key=s.port_key
      JOIN public.fulfillment_dispatch_contexts ctx ON ctx.shipment_id=d.shipment_id
      WHERE d.shipment_id=s.id AND d.order_id=o.id AND d.status='draft' AND d.mode<>'shadow'
        AND s.status IN ('created','label_pending') AND p.routable
        AND ctx.contact_revision=d.evidence->'contactRevision'
        AND NOT ctx.withheld AND ctx.provider_ref=d.evidence->>'providerRef') AS draft_ready,
    ARRAY(SELECT CASE WHEN c.status='submitting' AND (s.status='cancelled' OR (c.claim_expires_at > now()) IS NOT TRUE)
        THEN 'uncertain' ELSE c.status END
      FROM public.commerce_fulfillment_provider_commands c WHERE c.shipment_id=s.id
        AND (c.status NOT IN ('queued','retry_wait','claimed') OR
          (s.status<>'cancelled' AND public.fulfillment_order_has_destination_v2(c.shipment_id,c.order_id) IS FALSE
            AND ((c.status IN ('queued','retry_wait') AND c.attempt_count<c.retry_budget)
              OR (c.status='claimed' AND c.claim_expires_at>now()))))) AS commands,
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
    || (current.external_dispatch && ref?.status !== 'created')
    || (ref?.status === 'submitting' && current.shipment_status === 'cancelled')
    || (ref?.status === 'draft' && (ref.provider_order_id != null || commands.includes('submitting') || commands.includes('confirmed'))))
    return { route: 'reconcile', ...references };
  if (!ref && commands.includes('confirmed')) return tracking;
  if (!ref && commands.some(status => ['queued', 'claimed', 'submitting', 'retry_wait'].includes(status)))
    return { route: 'wait', ...references };
  if (!candidate) return ref ? tracking : { route: 'inspect' };
  const { recoveryPosture, outboxEventId } = candidate;
  // A draft still needs permission to begin. An existing submission may already have reached the carrier.
  if (ref?.status === 'draft' && (!current.draft_ready || activeIds.size)) return { route: 'inspect', ...references };
  const route = recoveryPosture === 'wait_for_existing_automation' ? 'wait'
    : candidate.recommendedAction === 'inspect_missing_dispatch_ref' ? 'inspect'
    : current.id ? 'reconcile' : activeIds.size ? 'hold'
    : recoveryPosture === 'automatic_local_requeue_safe' && outboxEventId ? 'local' : 'inspect';
  return { route, ...references };
}
