import { resolveNativePurchaseGroupRefund, resumeNativePurchaseGroups } from '@openlup/platform/subscriptions';
import type { Pool } from 'pg';
import type { OperationValue } from '../shared/api.ts';
import { groupActivationExecutor, groupPaymentReconciled, preparePaidActivation } from './acquisition-predecessors.ts';
import { mixedPaymentScope } from './us-exclusive-tax.ts';
import type { StoreConfig } from '../shared/config.ts';

type Activation = OperationValue<'operator.omsGroupActivation'>;
type Group = Activation['groups'][number];

// Only a paid starter order in this installation can supply a repair target.
// Use the original physical positions, including all components of a box.
export async function inspectGroupActivation(pool: Pool, config: StoreConfig, orderId: string, operator: boolean) {
  const { rows } = await pool.query<Omit<Group, 'canHold'> & { payment: Activation['payment']; sandbox: boolean; scoped: boolean }>(`
    SELECT g.cadence_days AS "cadenceDays", g.status, g.subscription_id AS "subscriptionId", g.failure_code AS "failureCode",
      i.channel_key='sandbox' AS sandbox,
      (i.channel_key=o.metadata#>>'{quoteSnapshot,quote,context,paymentChannel}'
        AND o.metadata#>'{quoteSnapshot,quote,context,paymentScope}'=$3::jsonb) IS TRUE AS scoped,
      jsonb_build_object('intentId', i.id, 'amountMinor', i.amount_minor, 'currency', i.currency_code,
        'settledAt', i.settled_at, 'events', ARRAY(
          SELECT jsonb_build_object('occurredAt', e.occurred_at, 'outcome', e.outcome)
          FROM public.payment_truth_events e WHERE e.settlement_intent_id=i.id
          ORDER BY e.occurred_at DESC, e.id LIMIT 20)) AS payment,
      ARRAY(SELECT jsonb_build_object('sourceOrdinal', n, 'quantity', item->'quantity')
        FROM jsonb_array_elements(o.metadata#>'{orderDraftSnapshot,lines}') WITH ORDINALITY AS lines(item,n)
        WHERE n=ANY(g.source_ordinals) ORDER BY n) AS positions
    FROM public.commerce_orders o
    JOIN public.subscription_activations a ON a.order_id=o.id AND a.client_id=o.client_id
    JOIN public.commerce_settlement_intents i ON i.order_id=o.id AND i.status='settled'
    CROSS JOIN LATERAL public.subscription_purchase_group_links(o.id,NULL) g
    WHERE o.id=$1 AND o.status IN ('paid','fulfillment_pending','fulfilled')
      AND (i.amount_minor,i.currency_code)=(o.total_amount_minor,o.currency_code) AND i.settled_at IS NOT NULL
      AND EXISTS (SELECT FROM public.payment_truth_events e WHERE e.settlement_intent_id=i.id
        AND e.state='settled' AND e.outcome='captured')
      AND o.metadata#>>'{quoteSnapshot,quote,context,starterRequest}' IS NOT NULL
      AND (o.metadata#>>'{catalogAdmissionSubmit,ownerNamespace}'=$2 OR
        (NOT o.metadata ? 'catalogAdmissionSubmit' AND EXISTS (SELECT FROM public.fulfillment_inventory_reservations f
          WHERE f.purchase_order_id=o.id AND f.source_key=$2)))
    ORDER BY g.cadence_days`, [orderId, 'starter-demo:' + config.id, mixedPaymentScope(config) ?? null]);
  const first = rows[0];
  if (!first || rows.some(row => row.payment.intentId !== first.payment.intentId)) return null;
  const { sandbox, payment } = first;
  const scoped = sandbox || first.scoped;
  const groups = rows.map(({ payment: _payment, sandbox: _sandbox, scoped: _scoped, ...group }) => ({
    ...group, canHold: scoped && operator && group.status === 'pending',
  }));
  const pending = groups.filter(group => group.status === 'pending');
  // Registration commits all groups before any child can be attempted.
  const attempted = groups.some(group => group.subscriptionId || group.failureCode);
  const reconciled = sandbox || !pending.length || (scoped && await groupPaymentReconciled(pool, orderId, payment.intentId));
  const register = !attempted && pending.length && operator && scoped && reconciled
    ? await preparePaidActivation(pool, config, orderId).catch(() => null) : null;
  let blocker: Activation['blocker'] = null;
  if (!pending.length) {
    if (groups.some(group => group.status === 'refund_required')) blocker = 'refund_required';
  } else if (!scoped) blocker = 'payment_scope_mismatch';
  else if (!operator) blocker = 'operator_required';
  else if (!reconciled) blocker = 'refund_reconciliation_required';
  else if (!attempted && !register) blocker = 'purchase_evidence_missing';
  else if (pending.some(group => group.failureCode === 'payment_method_unavailable')) blocker = 'payment_method_unavailable';
  else if (pending.some(group => group.failureCode === 'refund_reconciliation_required')) blocker = 'refund_reconciliation_required';
  const activation: Activation = { payment, groups, blocker,
    nextAction: blocker ? 'escalate' : pending.length ? 'repair' : 'complete' };
  return { activation, register, sandbox };
}

export async function repairGroups(pool: Pool, orderId: string,
  state: NonNullable<Awaited<ReturnType<typeof inspectGroupActivation>>>, holdDays?: number) {
  if (holdDays !== undefined) {
    await resolveNativePurchaseGroupRefund(pool, orderId, holdDays);
    return;
  }
  // With no visible attempt the worker may already have committed registration.
  // Resume first. Only the native precondition refusal permits registration.
  const executor = state.sandbox ? pool : groupActivationExecutor(pool, orderId, state.activation.payment.intentId);
  try { await resumeNativePurchaseGroups(executor, orderId); }
  catch (error) {
    if (!state.register || !(error instanceof Error) || error.message !== 'subscription_purchase_groups_not_ready') throw error;
    await state.register();
  }
}
