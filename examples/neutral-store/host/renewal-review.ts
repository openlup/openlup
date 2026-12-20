import type { Pool, PoolClient } from 'pg';
import type { StoreConfig } from '../shared/config.ts';
import { readSubscriptionRetrySchedulePolicy } from '@openlup/platform/subscriptions';
import type { PortalSubscription } from '../shared/renewal-config.ts';

// A refused original can outlive a recovered retry. Only the current unpaid
// obligation can establish a schedule. The retry owner still rechecks at dispatch.
export const renewalReview = `WITH cases AS (
  SELECT op.id, op.subscription_id, sc.id AS cycle_id, c.email, c.id AS client_id, c.principal_id, r.retry_attempt,
         r.id AS obligation_id, r.attempt_sequence,
         CASE WHEN decision->>'methodUnavailable' = 'true' THEN 'payment_method_unavailable'
              ELSE COALESCE(decision->>'failureClass', r.failure_class, op.terminal_reason) END AS failure_code,
         coalesce(op.cycle_snapshot#>>'{pricingSnapshot,pricingMode}'='net_fixed',false) AS net_fixed,
         GREATEST(op.updated_at, r.updated_at) AS updated_at,
         CASE WHEN op.state = 'attempt_prepared' OR decision->>'route' = 'reconcile' THEN 'retry_processing'
              WHEN op.state = 'claimed' THEN 'delivery_hold'
              WHEN r.id IS NULL THEN 'refused'
              WHEN r.next_retry_at IS NULL OR s.status <> 'active'
                OR d.status IS DISTINCT FROM 'open' OR d.retry_attempt <> r.retry_attempt
                OR (decision->>'route' IN ('retry','authorized')) IS NOT TRUE
                THEN 'review_required'
              ELSE 'retry_scheduled' END AS state,
         GREATEST(r.next_retry_at, r.renewal_quarantined_until) AS eligible_at
    FROM public.subscription_renewal_operations op
    JOIN public.subscriptions s ON s.id = op.subscription_id
    JOIN public.clients c ON c.id = s.client_id
    LEFT JOIN public.subscription_cycles sc ON sc.renewal_operation_id = op.id
    LEFT JOIN public.subscription_retry_obligations r ON r.renewal_operation_id = op.id
    LEFT JOIN public.subscription_dunning_cases d ON d.id = r.case_id
    LEFT JOIN public.commerce_settlement_intents i ON i.renewal_operation_id = op.id
    LEFT JOIN LATERAL public.subscription_retry_decision(r.id,now()) decision ON true
   WHERE s.status <> 'cancelled' AND (op.state IN ('refused','attempt_prepared') OR
     (op.state='claimed' AND s.status='active' AND op.scheduled_at=s.next_cycle_at AND EXISTS (
       SELECT FROM public.subscription_delivery_alignment_cases ac WHERE ac.subscription_id=s.id
          AND ac.observed_next_cycle_at=op.scheduled_at AND ac.state IN ('protected','manual_review'))))
     AND (sc.status = 'payment_pending' OR (
       sc.id IS NULL AND s.status = 'active' AND op.scheduled_at = s.next_cycle_at
       AND coalesce(op.terminal_reason,'') NOT IN ('subscription_paused', 'subscription_resumed', 'subscription_cancelled')
       AND NOT EXISTS (SELECT 1 FROM public.subscription_stock_wait_cases w
                        WHERE w.renewal_operation_id = op.id AND w.state = 'closed'
                          AND w.block_reason = 'schedule_superseded')
     ))
     AND (i.status IS DISTINCT FROM 'settled' OR r.state = 'prepared')
     AND (r.id IS NULL OR r.state IN ('waiting','prepared'))
     AND (d.id IS NULL OR d.status IN ('open', 'expired'))
)`;

// Only bounded remedies and the local support reference cross the customer boundary.
type Review = NonNullable<PortalSubscription['review']>;
function renewalIssue(row: Record<string, unknown>): Review['issue'] {
  if (row.state === 'retry_processing') return 'unresolved';
  if (row.state === 'delivery_hold') return 'delivery';
  switch (row.failure_code) {
    case 'inventory_unavailable': case 'reservation_expired': case 'insufficient_atp': return 'stock';
    case 'delivery_alignment_blocked': case 'delivery_alignment_manual_review': return 'delivery';
    case 'tax_calculation_unavailable': case 'tax_calculation_expired': case 'tax_deferral_cap_exceeded': return 'tax';
    case 'sca_required': case 'payment_method_requires_action': return 'confirmation';
    case 'mandate_dead': case 'fix_and_retry_customer_action': case 'payment_method_invalid':
    case 'payment_method_revoked': case 'missing_provider_method_ref': case 'payment_method_unavailable': return 'method';
    case 'hard_do_not_retry': return 'final';
    case 'soft_retryable': case 'soft_retry_delayed': case 'temporary': return 'transient';
    default: return 'unclassified';
  }
}

export function reviewFor(row: Record<string, unknown>): Review {
  return { operationId: String(row.id), issue: renewalIssue(row), netFixed: row.net_fixed === true,
    nextRetryAt: row.state === 'retry_scheduled' ? new Date(row.eligible_at as string | Date).toISOString() : null };
}

export async function retryHours(db: Pool | PoolClient, config: StoreConfig) {
  return config.policyAuthority === 'database'
    ? (await readSubscriptionRetrySchedulePolicy(db)).backoffHours : config.renewal.retryBackoffHours;
}

/** The sandbox can dispatch only a method installed by its trusted host. */
export const sandboxRetryReady = `EXISTS (
  SELECT FROM public.subscription_renewal_operations operation
    JOIN public.subscription_renewal_terms terms ON terms.subscription_id=operation.subscription_id
    JOIN public.subscription_method_states m ON m.subscription_id=terms.subscription_id
    WHERE operation.id=page.id AND terms.settlement_channel_key='sandbox'
      AND operation.cycle_snapshot->>'settlementChannelKey'=terms.settlement_channel_key
      AND operation.cycle_snapshot->>'authorizationRef'=terms.authorization_ref
      AND terms.unattended_charge_authorized_at IS NOT NULL
      AND NOT public.subscription_method_uses_recorded_refs(m.subscription_id)
      AND m.health_state='healthy' AND m.method_ref LIKE 'sandbox:%' AND m.evidence_ref LIKE 'sandbox:%'
)`;
