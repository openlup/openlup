import { createHash } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import type { StoreConfig } from '../shared/config.ts';
import { readSubscriptionRetrySchedulePolicy } from '@openlup/platform/subscriptions';
import { createPostgresCommerceSettlementReadPort } from '@openlup/platform/commerce/server/postgres';
import type { OperationValue } from '../shared/api.ts';
import type { PortalSubscription } from '../shared/renewal-config.ts';

/** SQL: the saved card is the one that the last payment of this renewal refused for good. It is never charged for this renewal again. */
export const refusedCard = (subscription: string, intent: string, decision: string) => `(public.subscription_method_uses_recorded_refs(${subscription})
  AND ${decision}->>'failureClass' IN ('hard_do_not_retry','mandate_dead') AND public.subscription_method_health_read(${subscription})->>'provider_method_ref'
    =public.payment_provider_attempt_read(${intent},NULL)#>>'{requestPayload,paymentMethodRef}')`;

/** SQL: the last payment of this case ended without an answer from the provider. */
export const unconfirmedPayment = (cases: string) => `coalesce(${cases}.failure_reason='provider_payment_unconfirmed',false)`;

// A refused original can outlive a recovered retry. Only the current unpaid
// obligation can establish a schedule. The retry owner still rechecks at dispatch.
// The actor-scoped panels and original order evidence reader request the
// projection. Historic databases remain readable without the new functions.
export async function saleReviewAvailable(db: { query(sql: string): Promise<{ rows: Record<string, unknown>[] }> }) {
  const { rows } = await db.query("SELECT to_regprocedure('public.renewal_sale_capture(uuid)') IS NOT NULL AS installed");
  return rows[0]?.installed === true;
}

export function renewalReview(sandboxOnly = false, maxAgeHours?: number, sales?: boolean, enabled = false) {
  const unavailable = sandboxOnly ? `r.state='waiting' AND NOT EXISTS (${sandboxRetryMethod('op')})` : 'false';
  // The host charges no provider retry after this age. The customer's confirmation sets a new date.
  const overdue = maxAgeHours === undefined ? 'false' : `coalesce(r.state='waiting' AND op.cycle_snapshot->>'settlementChannelKey'<>'sandbox'
    AND r.next_retry_at<now()-make_interval(hours=>${Number(maxAgeHours)}),false)`;
  // The customer confirmed this attempt, and the saved card is usable. The route says whether the confirmation still works, as in the run.
  const confirmed = `coalesce((public.payment_method_recovery_authority_read(r.method_recovery_authority_id)->>'retry_attempt')::integer=r.retry_attempt
    AND public.subscription_method_chargeable_unattended(s.id,now()),false)`;
  // A stale operation must never turn a frozen net-price obligation into an automatic retry.
  const manual = `coalesce(op.cycle_snapshot#>>'{pricingSnapshot,pricingMode}'='net_fixed',false)
           OR coalesce(r.cycle_snapshot#>>'{pricingSnapshot,pricingMode}'='net_fixed',false)`;
  // Staff cancelled the unpaid order after the decline. The retry decision then knows no outcome, but the provider's
  // refusal stands. With any sign of a collected payment the outcome stays unknown.
  const dropped = `coalesce((${manual}) AND r.state='waiting' AND i.status='cancelled'
    AND EXISTS (SELECT FROM public.commerce_orders o WHERE o.id=r.order_id AND o.status='cancelled')
    AND EXISTS (SELECT FROM public.payment_provider_attempt_read(i.id,NULL) attempt WHERE attempt#>>'{paymentAttempt,status}'='failed'
      AND attempt->>'observedSuccess'='false' AND attempt->>'captureReviewRequired'='false'),false)`;
  const paidReview = sales ? `(r.state='recovered' AND i.status='settled' AND i.order_id=r.order_id
    AND r.settlement_intent_id=i.id AND sc.id=r.cycle_id AND r.subscription_id=s.id AND sc.subscription_id=s.id
    AND sale->'versions'->-1 IS NOT NULL AND public.tax_transaction_read(i.order_id)->>'status'='pending')` : 'false';
  const details = sales === undefined ? '' : `now() AS observed_at, ${sales ? `
    ${enabled === true ? 'true' : 'false'} AS sale_enabled, sale IS NOT NULL AS enrolled, sale->>'held'='true' AS held, sale->>'withdrawn'='true' AS withdrawn,
    (sale#>>'{claim,leaseUntil}')::timestamptz<=now()
      AND sale#>'{claim,token,attempt}'=decision#>'{saleRetry,attempt}'
      AND (sale#>>'{claim,tries}')::int >= (sale#>>'{policy,probeLimit}')::int AS lease_exhausted,
    decision#>>'{saleRetry,step}' AS sale_step,
    encode(sha256(convert_to(sale::text,'UTF8')),'hex') AS sale_revision,
    ${paidReview} AS paid_review,` : 'false AS sale_supported,'}`;
  return `WITH cases AS (
  SELECT op.id, op.subscription_id, sc.id AS cycle_id, c.email, c.id AS client_id, c.principal_id, r.retry_attempt,
         ${details} r.id AS obligation_id, r.attempt_sequence,
         CASE WHEN d.subscription_id=s.id AND d.client_id=c.id AND d.cycle_id=sc.id
           AND sc.subscription_id=s.id AND r.subscription_id=s.id AND r.cycle_id=sc.id
           AND r.order_id=i.order_id AND r.settlement_intent_id=i.id THEN d.id END AS case_id,
         decision->>'route' AS retry_route,
         CASE WHEN ${paidReview} THEN 'posting_pending'
              WHEN ${dropped} THEN COALESCE(r.failure_class, op.terminal_reason)
              WHEN decision->>'route' = 'reconcile' AND decision->>'reconcileReason' <> 'prepared' THEN decision->>'reconcileReason'
              WHEN decision->>'methodUnavailable' = 'true' OR (${unavailable}) THEN 'payment_method_unavailable'
              WHEN decision->>'route' IN ('retry','authorized') AND ${overdue} THEN 'retry_overdue'
              ELSE COALESCE(decision->>'failureClass', r.failure_class, op.terminal_reason) END AS failure_code,
         NOT (${unavailable}) AND ${confirmed} AS confirmed,
         public.payment_method_recovery_authority_read(r.method_recovery_authority_id)->>'token_id' AS confirmed_token,
         CASE WHEN public.subscription_method_uses_recorded_refs(s.id) THEN ${refusedCard('s.id', 'i.id', 'decision')} END AS card_refused,
         (${manual}) AS net_fixed,
         -- The same condition as the notice of a declined renewal with tax on top.
         ${dropped} OR coalesce((${manual}) AND r.state='waiting' AND i.status='failed' AND decision->>'route'='manual',false) AS net_declined,
         i.order_id, i.amount_minor, i.currency_code,
         GREATEST(op.updated_at, r.updated_at) AS updated_at,
         decision->>'escalatedAt' AS escalated_at,
         decision->>'escalationReason' AS escalation_reason,
         decision->>'preparedAt' AS prepared_at,
         -- Only an in-flight attempt is processing. Other reconcile and escalated timeout causes need review.
         CASE WHEN ${paidReview} THEN 'review_required'
              WHEN decision->>'route' = 'reconcile'
                AND decision->>'reconcileReason' = 'prepared_timeout_escalated' THEN 'review_required'
              WHEN op.state = 'attempt_prepared' OR (decision->>'route' = 'reconcile'
                AND coalesce(decision->>'reconcileReason', 'prepared') = 'prepared') THEN 'retry_processing'
              WHEN op.state = 'claimed' THEN 'delivery_hold'
              WHEN r.id IS NULL THEN 'refused'
              WHEN (${manual}) OR r.next_retry_at IS NULL OR s.status <> 'active'
                OR (i.id=r.settlement_intent_id AND i.order_id=r.order_id AND sc.id=r.cycle_id
                    AND r.subscription_id=op.subscription_id) IS NOT TRUE
                OR d.status IS DISTINCT FROM 'open' OR d.retry_attempt <> r.retry_attempt
                OR (decision->>'route' IN ('retry','authorized')) IS NOT TRUE OR (${unavailable}) OR ${overdue}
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
    ${sales ? "LEFT JOIN LATERAL public.renewal_sale_retry(i.id,'read','{}') sale ON true" : ''}
   WHERE ${paidReview} OR (s.status <> 'cancelled' AND (op.state IN ('refused','attempt_prepared') OR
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
     AND (d.id IS NULL OR d.status IN ('open', 'expired')))
)`;
}

// A support read requires the communications roster in addition to the admin session.
// An interrupted automatic notice can be replaced. A buyer decision still
// applies to this attempt after authorization revokes the link.
export async function readRecoveryCase(db: Pool | PoolClient, actor: string, operationId: string, sandboxOnly = false, maxAgeHours?: number) {
  await db.query('SELECT public.communications_require_active_operator($1)', [actor]);
  const { rows } = await db.query(`${renewalReview(sandboxOnly, maxAgeHours)}
    SELECT r.*, false AS retry_eligible, 1 AS total_count,
      CASE WHEN r.confirmed AND r.state='retry_scheduled' THEN 'confirmed'
           WHEN (d.status='open' AND s.status='active' AND c.lifecycle_stage IN ('customer','lead')
            AND d.retry_attempt=r.retry_attempt AND o.status='pending_payment' AND i.status='failed'
            AND NOT r.net_fixed AND r.retry_route IN ('retry','customer','authorized')
            AND (r.failure_code IS DISTINCT FROM 'payment_method_unavailable' OR r.confirmed)
            AND NOT EXISTS (SELECT FROM public.subscription_retry_recovery_authorizations a
              WHERE a.obligation_id=r.obligation_id AND a.retry_attempt=r.retry_attempt)
            AND EXISTS (SELECT FROM public.subscription_dunning_notifications n WHERE n.case_id=d.id
              AND n.notification_kind='payment_failed' AND n.recipient_kind='customer')) IS NOT TRUE THEN 'review'
           -- A later decline makes a token that nobody receives. Only a message that is not older than the token carries it.
           -- The link of a confirmation that ended cannot be used again.
           WHEN EXISTS (SELECT FROM public.commerce_checkout_recovery_tokens t
              JOIN public.subscription_dunning_notifications n ON n.case_id=d.id AND n.created_at>=t.created_at
                AND n.notification_kind='payment_recovery' AND n.recipient_kind='customer'
              WHERE t.order_id=o.id AND t.client_id=r.client_id AND t.revoked_at IS NULL AND t.expires_at>clock_timestamp()
                AND t.id::text IS DISTINCT FROM r.confirmed_token) THEN 'existing'
           ELSE 'eligible' END AS link
    FROM cases r JOIN public.subscription_dunning_cases d ON d.id=r.case_id
    JOIN public.subscriptions s ON s.id=r.subscription_id
    JOIN public.clients c ON c.id=r.client_id
    JOIN public.commerce_orders o ON o.id=r.order_id AND o.client_id=c.id AND o.subscription_cycle_id=r.cycle_id
    JOIN public.commerce_settlement_intents i ON i.order_id=o.id AND i.renewal_operation_id=r.id
    WHERE r.id=$1`, [operationId]);
  return rows.length === 1 ? rows[0] : null;
}

// Only bounded remedies and the local support reference cross the customer boundary.
type Review = NonNullable<PortalSubscription['review']>;
// Reconcile causes from subscription_retry_decision; the provider must settle the attempt first.
const reconcileCauses = new Set(['payment_outcome_unconfirmed', 'failure_evidence_inconsistent', 'attempt_history_gap',
  'legacy_carrier', 'refused_method_unknown', 'prepared_timeout_escalated']);
function renewalIssue(row: Record<string, unknown>): Review['issue'] {
  if (row.state === 'retry_processing' || reconcileCauses.has(String(row.failure_code))) return 'unresolved';
  if (row.state === 'delivery_hold') return 'delivery';
  // A replaced card only waits for the customer.
  if (['hard_do_not_retry', 'mandate_dead'].includes(String(row.failure_code)) && typeof row.card_refused === 'boolean') return row.card_refused ? 'final' : 'confirmation';
  switch (row.failure_code) {
    case 'inventory_unavailable': case 'reservation_expired': case 'insufficient_atp': return 'stock';
    case 'delivery_alignment_blocked': case 'delivery_alignment_manual_review': return 'delivery';
    case 'tax_calculation_unavailable': case 'tax_calculation_expired': case 'tax_deferral_cap_exceeded': return 'tax';
    case 'sca_required': case 'payment_method_requires_action': return 'confirmation';
    case 'mandate_dead': case 'fix_and_retry_customer_action': case 'payment_method_invalid':
    case 'payment_method_revoked': case 'missing_provider_method_ref': case 'payment_method_unavailable': return 'method';
    case 'hard_do_not_retry': return 'final';
    case 'soft_retryable': case 'soft_retry_delayed': case 'temporary': return 'transient';
    // A decline without a usable reason. With tax on top the customer has to act on it. A payment that nobody could find needs the customer's confirmation.
    case 'indeterminate': return row.net_fixed === true ? 'final' : ['customer', 'authorized'].includes(String(row.retry_route)) ? 'confirmation' : 'unclassified';
    // The provider can also report a decline without any reason, for example when the payment is canceled there.
    default: return row.net_declined === true ? 'final' : 'unclassified';
  }
}

// A verification slot is never permission to charge. No collection command
// is exposed here, even when the previous calculation has been replaced.
export function saleReview(row: Record<string, unknown>): Review['sale'] {
  if (!row.observed_at || !row.obligation_id || row.net_fixed !== true || row.currency_code !== 'USD'
    || !Number.isSafeInteger(Number(row.amount_minor)) || Number(row.amount_minor) <= 0) return;
  const collection = row.paid_review ? 'received' : renewalIssue(row) === 'unresolved' ? 'unconfirmed' : 'unpaid';
  const reason = collection === 'received' ? 'posting_pending'
    : collection === 'unconfirmed' ? 'payment_unconfirmed'
    : row.sale_supported === false ? 'unsupported' : !row.enrolled ? 'missing_binding'
    : row.withdrawn || row.sale_enabled !== true ? 'withdrawn' : row.held ? 'evidence_unverified'
    : row.lease_exhausted && row.sale_step !== 'bound' ? 'verification_failed'
    : row.sale_step ? 'verification_pending' : 'evidence_unverified';
  const action = collection === 'received' ? 'review_tax' : collection === 'unconfirmed' ? 'reconcile'
    : reason === 'verification_pending' ? 'verify' : 'inspect';
  const nextEligibleAt = action === 'verify' && row.eligible_at ? new Date(row.eligible_at as string | Date).toISOString() : null;
  const revision = createHash('sha256').update(JSON.stringify([row.obligation_id, row.attempt_sequence, row.sale_revision,
    row.state, row.failure_code, row.updated_at ? new Date(row.updated_at as string | Date).toISOString() : null,
    Number(row.amount_minor), row.currency_code, collection, reason, nextEligibleAt])).digest('hex');
  return { obligationId: String(row.obligation_id), amountMinor: Number(row.amount_minor), currency: 'USD',
    observedAt: new Date(row.observed_at as string | Date).toISOString(), revision, collection,
    tax: collection === 'received' ? 'review' : row.sale_step === 'bound' ? 'verified' : 'unverified',
    reason, nextEligibleAt, actor: action === 'verify' ? 'worker' : 'operator', action };
}

export function reviewFor(row: Record<string, unknown>): Review {
  const sale = saleReview(row);
  return { ...(sale ? { sale } : {}), operationId: String(row.id), issue: row.paid_review ? 'tax' : renewalIssue(row), netFixed: row.net_fixed === true,
    nextRetryAt: row.state === 'retry_scheduled' ? new Date(row.eligible_at as string | Date).toISOString() : null };
}

export async function retryHours(db: Pool | PoolClient, config: StoreConfig) {
  return config.policyAuthority === 'database'
    ? (await readSubscriptionRetrySchedulePolicy(db)).backoffHours : config.renewal.retryBackoffHours;
}

/** Match payment_simulator_begin_attempt before committing a preparation. */
export function sandboxRetryMethod(operation: 'op' | 'operation' | 'page') {
  return `SELECT m.method_ref,m.evidence_ref FROM public.subscription_renewal_terms terms
    JOIN public.subscription_method_states m ON m.subscription_id=terms.subscription_id
    WHERE terms.subscription_id=${operation}.subscription_id AND terms.settlement_channel_key='sandbox'
      AND ${operation}.cycle_snapshot->>'settlementChannelKey'=terms.settlement_channel_key
      AND ${operation}.cycle_snapshot->>'authorizationRef'=terms.authorization_ref AND terms.authorization_ref LIKE 'sandbox:%'
      AND (${operation}.cycle_snapshot->'payerAccountRef'='null'::jsonb OR ${operation}.cycle_snapshot->>'payerAccountRef' LIKE 'sandbox:%')
      AND isfinite(terms.unattended_charge_authorized_at)
      AND CASE WHEN pg_input_is_valid(${operation}.cycle_snapshot->>'unattendedChargeAuthorizedAt','timestamptz')
        THEN isfinite((${operation}.cycle_snapshot->>'unattendedChargeAuthorizedAt')::timestamptz) ELSE false END
      AND NOT public.subscription_method_uses_recorded_refs(m.subscription_id)
      AND m.health_state='healthy' AND m.method_ref LIKE 'sandbox:%' AND m.evidence_ref LIKE 'sandbox:%'`;
}

export type RecoveryReporting = {
  pool: Pool;
  scope: Parameters<typeof createPostgresCommerceSettlementReadPort>[1];
};
type RecoveryPage = NonNullable<OperationValue<'operator.dunningList'>['recovery']>;
type RecoveryRow = RecoveryPage['obligations'][number];

// Read the original obligation and its settlement batch in one snapshot.
// Count neither message attempts nor authorizations as paid renewals.
export async function readRecoveryPage({ pool, scope }: RecoveryReporting, page: number, size: number): Promise<RecoveryPage> {
  const db = await pool.connect();
  try {
    await db.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const { rows } = await db.query(`SELECT o.id, o.renewal_operation_id, o.order_id, o.cycle_id, o.settlement_intent_id,
        i.amount_minor AS amount, i.currency_code, i.channel_key,
        -- A later retry can change the active attempt and a late success can
        -- change its status. Match only the original receipt's verified event.
        CASE WHEN first_failure.input->>'reason'='provider_webhook_failed' THEN (
          SELECT e.payload#>>'{openlupEvidence,refusal,code}'
          FROM public.payment_provider_states s
          JOIN public.payment_provider_attempts a ON a.settlement_intent_id=s.id AND a.payment_id=s.payment_id
          JOIN public.payment_provider_attempt_evidence e ON e.settlement_intent_id=s.id AND e.payment_attempt_id=a.id
            AND e.provider=a.provider AND e.provider_payment_id=a.provider_attempt_id
          WHERE s.id=o.settlement_intent_id AND s.id::text=first_failure.input->>'paymentIntentId'
            AND a.id::text=first_failure.input->>'paymentAttemptId' AND a.provider=first_failure.input->>'provider'
            AND e.id::text=first_failure.input->>'evidenceKey' AND e.signature_verified AND e.processing_status='processed'
            AND e.event_type='payment.failed' AND e.payload#>>'{openlupEvidence,kind}'='money'
            AND e.payload#>>'{openlupEvidence,outcome}'='failed'
            AND e.payload#>>'{openlupEvidence,fingerprint}'=e.event_fingerprint
            AND e.payload#>>'{openlupEvidence,refusal,code}' IN ('hard_do_not_retry','mandate_dead','sca_required',
              'fix_and_retry_customer_action','soft_retryable','soft_retry_delayed','indeterminate')
            AND (first_failure.input->>'failureClass' IS NULL
              OR first_failure.input->>'failureClass'=e.payload#>>'{openlupEvidence,refusal,code}')
            AND (a.failure_class IS NULL OR a.failure_class=e.payload#>>'{openlupEvidence,refusal,code}')
        ) ELSE first_failure.result->>'failure_class' END AS failure_code,
        -- Nobody could find this payment, so the customer confirms the next one.
        CASE WHEN first_failure.input->>'reason'='provider_payment_unconfirmed' THEN 'customer' END AS retry_route,
        greatest(0,floor(extract(epoch FROM now()-coalesce((first_failure.result->>'failed_at')::timestamptz,o.created_at)))) AS age,
        CASE WHEN c.status='paused' OR sc.status='skipped' THEN 'paused'
             WHEN c.status='cancelled' OR sc.status='cancelled' OR i.status='cancelled' THEN 'cancelled'
             WHEN o.state<>'waiting' OR i.status<>'failed' OR sc.status<>'payment_pending'
               OR c.status IS DISTINCT FROM 'open' OR c.retry_attempt<>o.retry_attempt
               OR public.subscription_retry_decision(o.id,now())->>'route' IN ('manual','reconcile') THEN 'unresolved'
             WHEN o.next_retry_at IS NULL THEN 'exhausted' ELSE 'outstanding' END AS state,
        prep.receipt_key=recovery.input->>'prepareKey' AND (
          prep.receipt_key='operator-dunning:'||o.id::text||':'||o.attempt_sequence
          OR prep.receipt_key ~ ('^operator-dunning:[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}:'||o.id::text||':'||o.attempt_sequence||'$')
        ) AS assisted
      FROM public.subscription_retry_obligations o
      JOIN public.subscription_cycles sc ON sc.id=o.cycle_id
      JOIN public.commerce_settlement_intents i ON i.id=o.settlement_intent_id
      LEFT JOIN public.subscription_dunning_cases c ON c.id=o.case_id
      LEFT JOIN public.subscription_retry_receipts first_failure ON first_failure.obligation_id=o.id
        AND first_failure.kind='failure' AND first_failure.attempt_sequence=0
      LEFT JOIN public.subscription_retry_receipts prep ON prep.obligation_id=o.id
        AND prep.kind='prepare' AND prep.attempt_sequence=o.attempt_sequence
      LEFT JOIN public.subscription_retry_receipts recovery ON recovery.obligation_id=o.id
        AND recovery.kind='recovery' AND recovery.attempt_sequence=o.attempt_sequence
      ORDER BY o.created_at,o.id LIMIT $1 OFFSET $2`, [size, (page-1)*size]);
    const totalCount = (await db.query('SELECT count(*)::int AS n FROM public.subscription_retry_obligations')).rows[0].n;
    const reader = createPostgresCommerceSettlementReadPort(db, scope);
    const payments = rows.length ? (await reader.read(rows.map(row => row.order_id))).rows : [];
    const obligations = rows.map<RecoveryRow>(row => {
      const payment = payments.find(item => item.orderId === row.order_id)!;
      const paid = payment.eligible && payment.intentId === row.settlement_intent_id && payment.renewalId === row.renewal_operation_id
        && payment.cycleId === row.cycle_id && payment.currency === row.currency_code && payment.capturedMinor === row.amount;
      const state = paid ? (row.assisted ? 'operator_assisted' : 'recovered') : row.state;
      return { obligationId: row.id, operationId: row.renewal_operation_id, orderId: row.order_id, state,
        cause: renewalIssue(row), channel: row.channel_key, currency: row.currency_code, amountMinor: row.amount,
        ageSeconds: ['outstanding','exhausted','unresolved'].includes(state) ? Number(row.age) : null,
        refundedMinor: paid ? payment.refundedMinor : null, afterRefundMinor: paid ? payment.capturedLessEvidencedRefundMinor : null };
    });
    const pageTotals: RecoveryPage['pageTotals'] = [];
    const add = (a: string | null, b: string | null) => a === null || b === null ? null : String(BigInt(a) + BigInt(b));
    for (const row of obligations) {
      const { cause, channel, currency, state, amountMinor, refundedMinor, afterRefundMinor, ageSeconds } = row;
      const total = pageTotals.find(t => t.cause === cause && t.channel === channel && t.currency === currency && t.state === state);
      if (!total) pageTotals.push({ cause, channel, currency, state, amountMinor, refundedMinor, afterRefundMinor,
        oldestAgeSeconds: ageSeconds, count: 1 });
      else {
        total.count++;
        total.amountMinor = String(BigInt(total.amountMinor) + BigInt(amountMinor));
        total.refundedMinor = add(total.refundedMinor, refundedMinor);
        total.afterRefundMinor = add(total.afterRefundMinor, afterRefundMinor);
        if (ageSeconds !== null) total.oldestAgeSeconds = Math.max(total.oldestAgeSeconds ?? 0, ageSeconds);
      }
    }
    return { mode: scope.mode, totalCount, obligations, pageTotals };
  } finally {
    try { await db.query('ROLLBACK'); } finally { db.release(); }
  }
}
