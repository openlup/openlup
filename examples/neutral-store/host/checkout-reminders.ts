import type { Pool } from 'pg';
import { readCheckoutRecoveryReminderObservation } from '@openlup/platform/commerce/server';
import { evaluateCommunicationPolicy } from '@openlup/platform/communications';
import { checkoutRecoverySchedule, checkoutWavePolicy } from '../owned/acquisition-policy.ts';
import type { StoreConfig } from '../shared/config.ts';

type Schedule = StoreConfig['checkoutRecoveryReminders'];

// The starter has no verified draft marketing permission binding. A newsletter
// flag, account or captured address cannot supply it.
export function previewCheckoutReminders(schedule: Pick<Schedule, 'revision' | 'abandonedCart'> & {
  checkoutRecovery: readonly { stage: string; afterHours: number }[];
}) {
  const { checkoutSeconds, activitySeconds } = checkoutWavePolicy;
  const marketing = evaluateCommunicationPolicy({ purpose: 'marketing_newsletter', recipientKind: 'customer', permission: null });
  return {
    revision: schedule.revision,
    enabled: checkoutRecoverySchedule.enabled,
    draftMarketing: { enabled: false, reason: marketing.reason, requires: 'verified_recipient_permission_for_draft_recovery',
      inactiveWaves: schedule.abandonedCart },
    pendingPayment: { checkoutSeconds, activitySeconds,
      waves: schedule.checkoutRecovery.map((wave, i) => ({ ...wave, requiresConfirmedFirst: i > 0,
        insideCheckout: wave.afterHours * 3600 < checkoutSeconds })) },
  };
}

export function assertReminderSchedule(config: StoreConfig, schedule: Schedule) {
  const expected = config.checkoutRecoveryReminders;
  if (config.policyAuthority !== 'database' && (schedule.revision !== expected.revision
    || (['abandonedCart', 'checkoutRecovery'] as const).some(key =>
      schedule[key].length !== expected[key].length || schedule[key].some((wave, i) =>
        wave.stage !== expected[key][i]?.stage || wave.afterHours !== expected[key][i]?.afterHours)))) {
    throw new Error('starter_installed_policy_drift');
  }
}

/** Read the same owner the native wave producer uses. Existing episodes retain their installed pins. */
export async function reminderCapabilities(executor: Pool, config: StoreConfig, policy: typeof checkoutWavePolicy) {
  const observed = await readCheckoutRecoveryReminderObservation(executor, policy);
  if ('refusal' in observed) throw new Error(observed.refusal);
  if (observed.present) {
    assertReminderSchedule(config, observed.value);
    return previewCheckoutReminders(observed.value);
  }
  if (config.policyAuthority !== 'database') throw new Error('starter_installed_policy_drift');
  const { abandonedCart, checkoutRecovery } = observed.effective;
  if (!checkoutRecovery) throw new Error('checkout_recovery_policy_invalid');
  return previewCheckoutReminders({ revision: 'default', abandonedCart, checkoutRecovery });
}

/** A draft alone grants no transactional authority. A request to send a link takes precedence
 * over the automatic nudge. Operator issuance also revokes earlier links in copy-only mode. */
export async function reminderSuppression(executor: Pool, orderId: string, requested: boolean) {
  const row = (await executor.query(`SELECT o.status, o.paid_at, i.status AS payment,
    EXISTS (SELECT FROM public.commerce_checkout_recovery_tokens t WHERE t.order_id=o.id
      AND t.revoked_at IS NOT NULL) AS rotated,
    EXISTS (SELECT FROM public.outbox_events e WHERE e.aggregate_type='commerce_order'
      AND e.aggregate_id=o.id AND e.event_type='commerce.checkout_recovery'
      AND e.metadata->>'source' IN ('admin_payment_link','buyer_payment_link')) AS requested,
    EXISTS (SELECT FROM public.outbox_events e WHERE e.aggregate_type='commerce_order'
      AND e.aggregate_id=o.id AND e.event_type='commerce.payment.failed'
      AND (e.status IN ('pending','processing','failed') OR
        e.processed_at>clock_timestamp()-make_interval(secs=>$2))) AS decline
    FROM public.commerce_orders o LEFT JOIN public.commerce_settlement_intents i ON i.order_id=o.id
    WHERE o.id=$1`, [orderId, checkoutWavePolicy.activitySeconds])).rows[0];
  if (!row || row.paid_at || row.payment === 'settled') return 'order_not_recoverable';
  if (row.status === 'pending_payment' && !row.payment) return 'draft_marketing_disabled';
  if (requested) return null;
  if (row.status !== 'pending_payment') return 'order_not_pending_payment';
  if (row.payment !== 'created' && row.payment !== 'failed') return 'payment_unavailable';
  if (row.rotated || row.requested) return 'requested_link_precedence';
  return row.decline ? 'decline_notice_precedence' : null;
}
