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
import { refusedCard, unconfirmedPayment } from './renewal-review.ts';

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
      public.subscription_retry_decision(obligation.id,now())->>'reconcileReason' AS reconcile_reason,
      obligation.retry_attempt, cases.retry_attempt AS case_attempt,
      greatest(obligation.next_retry_at,obligation.renewal_quarantined_until) AS eligible_at,
      CASE WHEN obligation.state='prepared' AND terms.settlement_channel_key='sandbox'
        THEN public.payment_simulator_read_attempt(intent.id,NULL)->>'requestKey'=prep.input->>'idempotencyKey'
        ELSE false END AS dispatched,
      orders.status AS order_status, intent.status AS intent_status, obligation.next_retry_at,
      token.revoked_at IS NULL AND token.expires_at>clock_timestamp() AS active_token,
      -- A recorded provider method and its confirmation have their own owner. The mirror below serves the simulator.
      saved.recorded, saved.card,
      CASE WHEN saved.recorded THEN CASE WHEN saved.card->>'subscription_id'=subscription.id::text
        AND public.subscription_method_chargeable_unattended(subscription.id,now()) THEN 'healthy' END ELSE method.health_state END AS health_state,
      -- SQL never charges a card again after a refusal for good. Say so before the customer confirms it.
      ${refusedCard('subscription.id', 'intent.id', 'public.subscription_retry_decision(obligation.id,now())')} AS card_refused, ${unconfirmedPayment('cases')} AS unconfirmed,
      CASE WHEN saved.recorded THEN saved.card->>'provider_method_ref' ELSE method.method_ref END AS method_ref,
      CASE WHEN saved.recorded THEN saved.card->>'id' ELSE method.evidence_ref END AS evidence_ref,
      saved.recorded AND token.revoked_at IS NOT NULL AND EXISTS (SELECT FROM public.commerce_checkout_recovery_tokens newer
        WHERE newer.order_id=orders.id AND newer.client_id=token.client_id AND newer.id<>token.id
          AND newer.revoked_at IS NULL AND newer.expires_at>clock_timestamp()) AS replaced,
      terms.settlement_channel_key,terms.authorization_ref,terms.unattended_charge_authorized_at,
      coalesce(grant_row.method_ref,confirmed.method_ref) AS granted_method, coalesce(grant_row.id,confirmed.id) AS authorization_id,
      coalesce(grant_row.token_id,confirmed.token_id)=token.id AS grant_token,
      to_char(grant_row.authorized_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS authorized_at,
      receipt.id IS NOT NULL OR confirmed.scheduled_at IS NOT NULL AS scheduled,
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
    CROSS JOIN LATERAL (SELECT uses.recorded, CASE WHEN uses.recorded THEN public.payment_method_ref_read(health->>'provider_kind',health->>'provider_method_ref') END AS card
      FROM public.subscription_method_uses_recorded_refs(subscription.id) uses(recorded), public.subscription_method_health_read(subscription.id) health) saved
    -- Only a confirmation through this very link counts. A newer link revokes it, and the customer confirms again.
    LEFT JOIN LATERAL jsonb_to_record(public.payment_method_recovery_authority_read(obligation.method_recovery_authority_id))
      confirmed(id uuid, token_id uuid, case_id uuid, retry_attempt integer, method_ref text, scheduled_at timestamptz, revoked_at timestamptz)
      ON saved.recorded AND confirmed.token_id=token.id AND confirmed.case_id=cases.id AND confirmed.retry_attempt=obligation.retry_attempt AND confirmed.revoked_at IS NULL
    WHERE token.token_hash=$1 AND token.client_id=$2::uuid AND client.principal_id=$3::uuid`,
  [tokenHash, context.actor.customerRef, context.actor.principalRef])).rows[0] ?? null;
}

/** SQL accepts a confirmation only for a card whose recorded consent names this recovery case. Nothing else of the card changes. */
async function nameCaseInConsent(db: PoolClient, { card, case_id, token_id }: { card: Record<string, unknown>; case_id: string; token_id: string }) {
  await db.query('SELECT public.payment_method_ref_upsert($1,$2::uuid,$3::uuid,$4,$5,$6,$7,$8,$9,$10::boolean,$11::timestamptz,$12::jsonb,$13::jsonb)', [
    `starter-recovery-method:${token_id}`, card.client_id, card.subscription_id, card.provider_kind, card.method_kind, card.provider_customer_ref,
    card.provider_method_ref, card.provider_mandate_ref, card.status, card.active, card.expires_at, { recoveryCaseId: case_id }, card.raw_provider_payload]);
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
            total: { amountMinor: Number(row.total_amount_minor), currency: row.currency_code }, ...(phase ? { phase } : {}),
            ...(row.unconfirmed && state !== 'recovered' ? { unconfirmed: true } : {}) } } : {}) } });
        if (row.replaced && row.state === 'waiting') return refused('starter_recovery_link_replaced');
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
        // Never authorize or start a payment beside an earlier one. The worker asks the provider about one that may be paid.
        if (row.route === 'reconcile' && row.state === 'waiting')
          return success('authorized_retry', row.reconcile_reason === 'payment_outcome_unconfirmed' ? 'processing' : 'review_required');
        if (!['retry', 'customer'].includes(row.route) || row.case_attempt !== row.retry_attempt
          || (payload.expectedAttempt !== undefined && payload.expectedAttempt !== row.retry_attempt)
          || row.pricing_mode === 'net_fixed' || row.active_token !== true || row.subscription_status !== 'active' || row.case_status !== 'open'
          || row.state !== 'waiting' || row.order_status !== 'pending_payment' || row.intent_status !== 'failed') return refused();
        if (row.health_state !== 'healthy' || row.card_refused || !row.method_ref || !row.evidence_ref
          || (channelKey === 'sandbox' && !row.sandbox_ready)
          || row.settlement_channel_key !== channelKey || row.frozen_channel !== channelKey
          || row.frozen_authorization !== row.authorization_ref || !row.authorization_ref || !row.unattended_charge_authorized_at) {
          return success('method_unavailable');
        }
        // A payment that nobody could find has no retry date and no used-up ladder. It waits for this confirmation.
        if (payload.action === 'read') return success(row.next_retry_at === null && !row.unconfirmed ? 'exhausted' : 'awaiting_confirmation');
        const store = createPostgresRetryStore(db);
        if (row.recorded) await nameCaseInConsent(db, row);
        const authorization = await store.authorizeRecovery(row.operation_id, row.token_id, row.method_ref, row.evidence_ref, row.server_now);
        if (!isUuid(authorization.id) || !sameUuid(authorization.token_id, row.token_id)
          || !(row.recorded ? sameUuid(authorization.case_id, row.case_id) : sameUuid(authorization.obligation_id, row.obligation_id))) return refused();
        const at = row.recorded ? row.server_now : (await readOwned(db, hash, context))?.authorized_at;
        if (!at) return refused();
        const scheduled = await store.scheduleRecovery(row.operation_id, `starter-recovery:${authorization.id}`, authorization.id, at);
        if (scheduled.scheduled !== true || (!row.recorded && !sameUuid(scheduled.obligationId, row.obligation_id))) return refused();
        row = await readOwned(db, hash, context);
        if (row?.scheduled !== true || !sameUuid(row.authorization_id, authorization.id) || !eligible()) return refused();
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
