import { operationTypes } from '../shared/operation-types.ts';
import { createHash } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { composeRenewalSandbox } from './renewal-sandbox.ts';
import { retryHours, sandboxRetryMethod } from './renewal-review.ts';
import { careTransaction } from './account-renewal.ts';
import { ensureStarterRenewalEvidence } from './acquisition-predecessors.ts';
import type { StoreConfig } from '../shared/config.ts';
import { createNativeRenewalCodec, createPostgresRetryStore } from '@openlup/platform/subscriptions';
import type { ApplicationBindings, ActionContext } from './bindings.ts';
import { isUuid, sameUuid } from './recurring-fence.ts';

const refused = (code = 'starter_recovery_unavailable') => ({ ok: false as const, code });
export const isRecoveryToken = (value: unknown): value is string => operationTypes['payment.recover'].input.shape.token.safeParse(value, { jitless: true }).success;

/** Positive ownership chain. Neither URL shape nor order mode establishes it. */
async function readOwned(db: PoolClient, tokenHash: string, context: ActionContext) {
  return (await db.query(`SELECT token.id AS token_id, orders.id AS order_id, cases.id AS case_id,
      obligation.id AS obligation_id, operation.id AS operation_id, subscription.id AS subscription_id,
      subscription.status AS subscription_status, cases.status AS case_status, obligation.state,
      orders.total_amount_minor, orders.currency_code,
      operation.cycle_snapshot->'pricingSnapshot'->>'pricingMode' AS pricing_mode,
      operation.cycle_snapshot->>'settlementChannelKey' AS frozen_channel,
      operation.cycle_snapshot->>'authorizationRef' AS frozen_authorization,
      EXISTS (${sandboxRetryMethod('operation')}) AS sandbox_ready,
      public.subscription_retry_decision(obligation.id,now())->>'route' AS route,
      obligation.retry_attempt, cases.retry_attempt AS case_attempt,
      greatest(obligation.next_retry_at,obligation.renewal_quarantined_until) AS eligible_at,
      CASE WHEN obligation.state='prepared' AND terms.settlement_channel_key='sandbox'
        THEN public.payment_simulator_read_attempt(intent.id,NULL)->>'requestKey'=prep.input->>'idempotencyKey'
        ELSE false END AS dispatched,
      orders.status AS order_status, intent.status AS intent_status, obligation.next_retry_at,
      token.revoked_at IS NULL AND token.expires_at>clock_timestamp() AS active_token,
      method.health_state,method.method_ref,method.evidence_ref,
      terms.settlement_channel_key,terms.authorization_ref,terms.unattended_charge_authorized_at,
      grant_row.method_ref AS granted_method, grant_row.id AS authorization_id,grant_row.token_id=token.id AS grant_token,
      to_char(grant_row.authorized_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS authorized_at,
      receipt.id IS NOT NULL AS scheduled,
      to_char(clock_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS server_now
    FROM public.commerce_checkout_recovery_tokens token
    JOIN public.commerce_orders orders ON orders.id=token.order_id AND orders.client_id=token.client_id
    JOIN public.subscription_cycles cycle ON cycle.id=orders.subscription_cycle_id
    JOIN public.subscription_renewal_operations operation ON operation.id=cycle.renewal_operation_id
    JOIN public.subscriptions subscription ON subscription.id=cycle.subscription_id
      AND subscription.id=operation.subscription_id AND subscription.client_id=token.client_id
    JOIN public.clients client ON client.id=subscription.client_id
    JOIN public.subscription_retry_obligations obligation ON obligation.renewal_operation_id=operation.id
      AND obligation.cycle_id=cycle.id AND obligation.order_id=orders.id AND obligation.subscription_id=subscription.id
    JOIN public.subscription_dunning_cases cases ON cases.id=obligation.case_id
      AND cases.cycle_id=cycle.id AND cases.subscription_id=subscription.id AND cases.client_id=token.client_id
    JOIN public.commerce_settlement_intents intent ON intent.id=obligation.settlement_intent_id
      AND intent.order_id=orders.id AND intent.renewal_operation_id=operation.id
    LEFT JOIN public.subscription_method_states method ON method.subscription_id=subscription.id
    LEFT JOIN public.subscription_renewal_terms terms ON terms.subscription_id=subscription.id
    LEFT JOIN public.subscription_retry_recovery_authorizations grant_row ON grant_row.obligation_id=obligation.id
      AND grant_row.retry_attempt=obligation.retry_attempt
    LEFT JOIN public.subscription_retry_receipts prep ON prep.obligation_id=obligation.id
      AND prep.kind='prepare' AND prep.attempt_sequence=obligation.attempt_sequence
    LEFT JOIN public.subscription_retry_receipts receipt ON receipt.obligation_id=obligation.id
      AND receipt.kind='schedule' AND receipt.receipt_key='starter-recovery:'||grant_row.id::text
      AND receipt.input->>'authorizationId'=grant_row.id::text
    WHERE token.token_hash=$1 AND token.client_id=$2::uuid AND client.principal_id=$3::uuid`,
  [tokenHash, context.actor.customerRef, context.actor.principalRef])).rows[0] ?? null;
}

/** This route authorizes/schedules only. The native retry driver owns execution. */
export function composeAuthenticatedRecovery(pool: Pool, options?: { channelKey?: string }): ApplicationBindings['actions'] {
  const channelKey = options?.channelKey ?? 'sandbox';
  return {
    'payment.recover': async (payload, context) => {
      if (!context.actor.customerRef || !context.actor.principalRef) return refused('customer_session_required');
      if (Object.keys(payload).some(key => !['locale', 'token', 'action', 'orderRef', 'caseRef', 'operationRef', 'includeDetails', 'expectedAttempt'].includes(key))
        || !isRecoveryToken(payload.token)
        || !operationTypes['payment.recover'].input.shape.action.safeParse(String(payload.action ?? 'authorize'), { jitless: true }).success
        || ['orderRef', 'caseRef', 'operationRef'].some(key => payload[key] !== undefined && !isUuid(payload[key]))) return refused();
      const hash = createHash('sha256').update(payload.token).digest('hex');
      const db = await pool.connect();
      try {
        await db.query('BEGIN');
        let row = await readOwned(db, hash, context);
        if (!row) return refused();
        // Same owner order as the native recovery lane; re-read after all locks.
        await db.query('SELECT id FROM public.subscriptions WHERE id=$1 FOR UPDATE', [row.subscription_id]);
        await db.query('SELECT id FROM public.subscription_retry_obligations WHERE id=$1 FOR UPDATE', [row.obligation_id]);
        await db.query('SELECT id FROM public.subscription_dunning_cases WHERE id=$1 FOR UPDATE', [row.case_id]);
        await db.query('SELECT id FROM public.commerce_orders WHERE id=$1 FOR UPDATE', [row.order_id]);
        await db.query('SELECT id FROM public.commerce_checkout_recovery_tokens WHERE id=$1 FOR UPDATE', [row.token_id]);
        row = await readOwned(db, hash, context);
        if (!row || (payload.orderRef !== undefined && !sameUuid(payload.orderRef, row.order_id))
          || (payload.caseRef !== undefined && !sameUuid(payload.caseRef, row.case_id))
          || (payload.operationRef !== undefined && !sameUuid(payload.operationRef, row.operation_id))) return refused();
        const limit = (await retryHours(db, context.config)).length;
        const eligible = () => row.state === 'waiting' && row.next_retry_at && row.retry_attempt === row.case_attempt
          && (channelKey !== 'sandbox' || row.sandbox_ready)
          && row.health_state === 'healthy' && (!row.authorization_id || row.granted_method === row.method_ref)
          && ['retry', 'authorized'].includes(row.route);
        const success = (state: string, phase?: string) => ({ ok: true as const, value: { state,
          ...(payload.includeDetails === true ? { renewal: { orderRef: row.order_id, subscriptionRef: row.subscription_id,
            failedAttempts: row.retry_attempt, automaticRetryLimit: limit,
            nextRetryAt: eligible() && (state === 'awaiting_confirmation' || phase === 'scheduled') ? row.eligible_at.toISOString() : null,
            total: { amountMinor: Number(row.total_amount_minor), currency: row.currency_code }, ...(phase ? { phase } : {}) } } : {}) } });
        // A fresh link sees the same attempt. Only the original grant can reconcile an inactive link.
        if (!row.active_token && !(row.grant_token && row.scheduled)) return refused();
        if (row.authorization_id && !row.scheduled) return refused();
        if (row.authorization_id || row.state === 'prepared' || row.state === 'recovered') {
          if (row.state === 'recovered' && row.case_status === 'recovered'
            && ['paid', 'fulfillment_pending', 'fulfilled'].includes(row.order_status) && row.intent_status === 'settled') return success('recovered');
          if (row.subscription_status !== 'active' || row.case_status !== 'open' || row.order_status !== 'pending_payment'
            || row.intent_status === 'settled' || row.pricing_mode === 'net_fixed') return success('authorized_retry', 'review_required');
          if (row.state === 'prepared') return success('authorized_retry', row.dispatched ? 'dispatched' : 'processing');
          return success('authorized_retry', eligible() ? 'scheduled' : 'review_required');
        }
        // Unsettled evidence about an earlier attempt needs a person. Never authorize or start a payment.
        if (row.route === 'reconcile' && row.state === 'waiting') return success('authorized_retry', 'review_required');
        if (!['retry', 'customer'].includes(row.route) || row.case_attempt !== row.retry_attempt
          || (payload.expectedAttempt !== undefined && payload.expectedAttempt !== row.retry_attempt)
          || row.pricing_mode === 'net_fixed' || row.active_token !== true || row.subscription_status !== 'active' || row.case_status !== 'open'
          || row.state !== 'waiting' || row.order_status !== 'pending_payment' || row.intent_status !== 'failed') return refused();
        if (row.health_state !== 'healthy' || !row.method_ref || !row.evidence_ref
          || (channelKey === 'sandbox' && !row.sandbox_ready)
          || row.settlement_channel_key !== channelKey || row.frozen_channel !== channelKey
          || row.frozen_authorization !== row.authorization_ref || !row.authorization_ref || !row.unattended_charge_authorized_at) {
          return success('method_unavailable');
        }
        if (payload.action === 'read') return success(row.next_retry_at === null ? 'exhausted' : 'awaiting_confirmation');
        const store = createPostgresRetryStore(db);
        const authorization = await store.authorizeRecovery(row.operation_id, row.token_id, row.method_ref, row.evidence_ref, row.server_now);
        if (!isUuid(authorization.id) || !sameUuid(authorization.token_id, row.token_id)
          || !sameUuid(authorization.obligation_id, row.obligation_id)) return refused();
        const authorized = await readOwned(db, hash, context);
        if (!authorized?.authorized_at) return refused();
        const scheduled = await store.scheduleRecovery(row.operation_id, `starter-recovery:${authorization.id}`,
          authorization.id, authorized.authorized_at);
        if (scheduled.scheduled !== true || !sameUuid(scheduled.obligationId, row.obligation_id)) return refused();
        row = await readOwned(db, hash, context);
        if (row?.scheduled !== true || !eligible()) return refused();
        await db.query('COMMIT');
        return success('authorized_retry', 'scheduled');
      } catch { return refused(); }
      finally { await db.query('ROLLBACK').catch(() => {}); db.release(); }
    },
  };
}

/** One administrator-selected sandbox obligation. The scheduled job alone reconciles it. */
export function composeSandboxDunningRetry(pool: Pool, config: StoreConfig) {
  const codec = createNativeRenewalCodec();
  return async ({ operationId, prepareKey, expectedAttempt }: {
    operationId: string; prepareKey: string; expectedAttempt?: number;
  }) => {
    if (!config.renewal.enabled || !expectedAttempt) return refused('starter_dunning_retry_not_due');
    const db = await pool.connect();
    try {
      await db.query('BEGIN');
      await db.query(`SELECT id FROM public.subscriptions WHERE id=(
        SELECT subscription_id FROM public.subscription_renewal_operations WHERE id=$1) FOR UPDATE`, [operationId]);
      const current = (await db.query(`SELECT page.cycle_snapshot, o.id
        FROM public.subscription_renewal_operations page
        JOIN public.subscription_retry_obligations o ON o.renewal_operation_id=page.id AND o.subscription_id=page.subscription_id
        JOIN public.subscription_dunning_cases c ON c.id=o.case_id AND c.retry_attempt=o.retry_attempt
          AND c.status='open' AND c.subscription_id=o.subscription_id AND c.cycle_id=o.cycle_id
        JOIN public.commerce_orders a ON a.id=o.order_id AND a.status='pending_payment'
        WHERE page.id=$1 AND o.state='waiting' AND o.retry_attempt=$2 AND EXISTS (${sandboxRetryMethod('page')})
        FOR UPDATE OF page,o`, [operationId, expectedAttempt])).rows[0];
      if (!current) return refused('starter_dunning_retry_not_due');
      const snapshot = codec.decode(current.cycle_snapshot);
      const store = createPostgresRetryStore(db);
      const row = await store.read(operationId);
      if (!row || snapshot.settlementChannelKey !== 'sandbox' || snapshot.pricingSnapshot.pricingMode === 'net_fixed'
        || snapshot.subscriptionId !== row.subscriptionId || snapshot.cycle.status !== 'correlated'
        || snapshot.cycle.logicalCycleNumber !== row.logicalCycleNumber
        || snapshot.cycle.nativeRenewalCounter !== row.nativeRenewalCounter) return refused('starter_dunning_retry_not_due');
      if (await ensureStarterRenewalEvidence(db, snapshot.subscriptionId)) return refused('starter_dunning_retry_not_due');
      const sandbox = composeRenewalSandbox({ executor: db, withTransaction: careTransaction(pool), codec,
        config: { ...config.renewal, retryBackoffHours: [...await retryHours(db, config)] }, now: () => new Date().toISOString(),
        failureTemplate: config.purchase.sandbox.dunningTemplateSlug, recoveredTemplate: config.purchase.sandbox.recoveryTemplateSlug,
        recoveryPath: config.purchase.sandbox.recoveryUrlPath });
      await sandbox.refresh(operationId);
      const mandate = await sandbox.retry.readFrozenMandate(snapshot);
      const request = sandbox.retry.retryInput(snapshot, row);
      if (!mandate.authorized || !mandate.methodEvidenceRef || mandate.authorizationRef !== snapshot.authorizationRef
        || mandate.paymentMethodRef !== request.paymentMethodRef) return refused('starter_dunning_retry_not_due');
      sandbox.policy.validateInput(request);
      const at = (await db.query('SELECT clock_timestamp()::text AS at')).rows[0].at;
      const prepared = await store.prepare(operationId, prepareKey, {
        paymentIntentId: row.settlementIntentId, orderRef: row.orderId, paymentMethodRef: mandate.paymentMethodRef,
        methodEvidenceRef: mandate.methodEvidenceRef,
        amountMinor: request.amountMinor, currency: request.currency, idempotencyKey: request.executionIdempotencyKey,
        providerIdempotencyKey: request.externalIdempotencyKey, providerRequestFingerprint: request.requestFingerprint,
      }, at);
      if (!prepared.execute || prepared.obligationId !== current.id || prepared.attemptSequence !== row.externalAttemptSequence + 1)
        return refused('starter_dunning_retry_unconfirmed');
      const claim = await db.query('SELECT public.subscription_retry_job_claim_readback($1,$2,clock_timestamp())::text AS deadline',
        [current.id, prepared.attemptSequence]);
      // Prepare locks the reservation and its stock rows. Both it and the lease claim can wait.
      const check = await db.query(`SELECT count(*)=count(s.stale_after) AND min(s.stale_after)>clock_timestamp()
          AND $2::timestamptz>clock_timestamp() AS fresh
        FROM public.fulfillment_inventory_reservations r
        JOIN public.fulfillment_inventory_reservation_lines l ON l.reservation_id=r.id
        LEFT JOIN public.fulfillment_stock_current s ON s.source_key=r.source_key AND s.sku=l.sku
        WHERE r.renewal_operation_id=$1 AND r.status='committed'`, [operationId, claim.rows[0]?.deadline]);
      if (check.rows[0]?.fresh !== true) return refused('starter_dunning_retry_unconfirmed');
      await db.query('COMMIT');
      // A lost reply leaves a prepared claim. Never dispatch a second time.
      await sandbox.retry.payments.execute(request);
      return { ok: true as const, queued: true, status: 'pending' };
    } catch { return refused('starter_dunning_retry_unconfirmed'); }
    finally { await db.query('ROLLBACK').catch(() => {}); db.release(); }
  };
}
