import { formatCurrencyMinor } from '@openlup/platform/market-packs';
import { operationTypes } from '../shared/operation-types.ts';
import type { Locale } from '../shared/locales.ts';
import { createPrivateCapture, type PrivateCapture } from './private-capture.ts';
import { mailedLinkRefusal, readContactAddress, type LinkContactRefusal } from './order-mail.ts';
import type { PostgresCheckoutRecoveryTokenPort } from '@openlup/platform/commerce/server';
import type { ActionContext } from './bindings.ts';
import type { ActionInput, ActionResult } from '../shared/api.ts';
import { checkoutCompletionUrl } from '../shared/routes.ts';

export interface CheckoutRecoveryMessage {
  kind: 'checkout-recovery';
  email: string;
  subject: string;
  body: string;
  completionUrl: string;
  expiresAt: string;
  orderRef: string;
}
export interface PurchaseRecovery {
  tokens: PostgresCheckoutRecoveryTokenPort;
  deliver(input: { email: string; rawToken: string; orderRef: string; expiresAt: string; context: ActionContext; locale: Locale;
    total?: { currency: string; amountMinor: number } }): Promise<void>;
}

/** Private delivery artifact, separate from authentication challenges and logs. */
export function createCheckoutRecoveryDelivery(origin: string,
  capture: (message: CheckoutRecoveryMessage) => Promise<void> = captureRecoveryMessage): PurchaseRecovery['deliver'] {
  return async ({ email, rawToken, orderRef, expiresAt, context, locale: language, total }) => {
    const copy = context.config.purchase.recoveryMessage;
    const completionUrl = checkoutCompletionUrl(origin, language, rawToken);
    await capture({ kind: 'checkout-recovery', email, subject: copy.subject[language],
      body: [copy.body[language], completionUrl.href, `${copy.expiryLabel[language]} ${expiresAt}`,
        `${copy.orderLabel[language]} ${orderRef}`,
        ...(total ? [`${context.config.renewal.notices.copy[language].amount}: ${formatCurrencyMinor(total.amountMinor, { currency: total.currency, locale: language })}`] : [])].join('\n'),
      completionUrl: completionUrl.href, expiresAt, orderRef });
  };
}
async function captureRecoveryMessage(message: CheckoutRecoveryMessage): Promise<void> {
  const capture = createPrivateCapture();
  const key = `checkout-recovery:${message.orderRef.toLowerCase()}`;
  await capture.writeOnce(key, { ...message });
  const committed = await capture.read(key);
  if (!committed) throw new Error('starter_private_capture_unavailable');
}

/** For an order from an earlier release, the immutable capture is the frozen re-quote email source.
 * Missing, erased, malformed or foreign captures are never repaired from a profile. */
export async function readFrozenCheckoutEmail(orderRef: string, capture = createPrivateCapture()): Promise<string | null> {
  try {
    const value = await capture.read(`checkout-recovery:${orderRef.toLowerCase()}`);
    if (!value || typeof value !== 'object' || Array.isArray(value)
      || value.kind !== 'checkout-recovery' || value.orderRef !== orderRef.toLowerCase()
      || typeof value.email !== 'string' || value.email !== value.email.trim().toLowerCase()
      || value.email.length > 160 || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(value.email)) return null;
    return value.email;
  } catch { return null; }
}

/** The address of the original checkout, or null when a new price for the order must be refused. */
export const originalCheckoutEmail = (pool: Pool, orderId: string, capture?: PrivateCapture) =>
  readContactAddress(pool, orderId, root => readFrozenCheckoutEmail(root, capture));

import type { PromotionAcceptanceKeyring } from '@openlup/platform/promotions';
import type { Pool } from 'pg';
import type { SandboxPaymentAttempt } from '@openlup/platform/payments/contracts';
import type { PgGatewayClient, PostgresRoleFreeTransactionLane } from '@openlup/platform/data';
import { catalogAdmissionRefusal, readAuthorizedPaymentRecovery, createPostgresPaymentRecoveryGuidancePort, createCheckoutRecoveryInspection, createExpiredCheckoutRecoveryService, createPostgresCheckoutRecoveryOrderPort,
  createPostgresExpiredCheckoutRecoveryPort, createPostgresExpiredCheckoutDraftPort, createPostgresExpiredCheckoutRuntime,
  createPostgresExpiredCheckoutCompensation, checkoutRecoveryExecutionFingerprint, ExpiredCheckoutRecoveryError,
  classifyCheckoutRecoveryTokenState, type NativeCheckoutRecoveryOrder, type CheckoutRecoveryInspectionResult } from '@openlup/platform/commerce/server';
import { normalizeSandboxPaymentRecoveryEvidence, createPostgresProviderExpiredCheckoutSafety, createPostgresSandboxExpiredCheckoutSafety, createPostgresSandboxPaymentSimulator } from '@openlup/platform/payments';
import { createPostgresNativeCheckoutHostPort } from '@openlup/platform/commerce/server/native-checkout';
import { createPostgresNativeCheckoutSubscriptionPort } from '@openlup/platform/subscriptions';
import { createPostgresPurchaseReservationPort } from '@openlup/platform/inventory';
import { createNativeQuoteService, governedCheckoutRefusal, isInclusiveQuoteSnapshot } from './quote-composition.ts';
import { installedAcquisitionPredecessors, createInitialPurchaseActivation, paidOrderState } from './acquisition-predecessors.ts';
import { createAcquisitionFinancialPolicy, checkoutLinkPolicy } from '../owned/acquisition-policy.ts';
import { isRecord } from '../shared/offer.ts';
import { sameUuid, isInitialCheckoutOrder } from './recurring-fence.ts';
import type { ApplicationBindings } from './bindings.ts';

async function authenticateRecoveryDraft(pool: Pool, order: NativeCheckoutRecoveryOrder, rootId: string) {
  const key = order.recreatedFromOrderId ? `checkout-recovery-recreate:${order.recreatedFromOrderId}` : null;
  const row = (await pool.query<{ governed: boolean; quote_matches: boolean }>(`SELECT (
    o.catalog_acceptance IS NOT NULL
  ) AS governed, r.response_payload#>'{orderDraft,quoteSnapshot}'=o.metadata->'quoteSnapshot' AS quote_matches
  FROM public.commerce_orders o JOIN public.commerce_order_draft_receipts r ON r.order_id=o.id
  WHERE o.id=$1 AND o.client_id=$2 AND coalesce(o.recovery_root_order_id,o.id)=$3
    AND o.recreated_from_order_id IS NOT DISTINCT FROM $4::uuid
    AND ($5::text IS NULL OR r.idempotency_key=$5)
    AND (o.catalog_receipt_key IS NULL OR o.catalog_receipt_key=r.idempotency_key)
    AND (o.metadata#>>'{catalogAdmissionSubmit,requestKey}' IS NULL OR o.metadata#>>'{catalogAdmissionSubmit,requestKey}'=r.idempotency_key)
    AND r.response_payload#>>'{orderDraft,idempotencyKey}'=r.idempotency_key
    AND r.response_payload#>>'{orderDraft,orderId}'='order_'||o.id::text
    AND r.request_fingerprint=md5((r.response_payload#>'{orderDraft,quoteSnapshot}')::text||'|'||(o.metadata->'orderDraftSnapshot')::text||'|'||o.client_id::text)
    AND ($4::uuid IS NULL OR EXISTS (SELECT 1 FROM public.commerce_orders source
      WHERE source.id=$4 AND source.client_id=o.client_id AND coalesce(source.recovery_root_order_id,source.id)=$3))`,
  [order.orderId, order.clientId, rootId, order.recreatedFromOrderId, key])).rows[0];
  return row ?? null;
}

async function authenticateRecoveryIntent(pool: Pool, order: NativeCheckoutRecoveryOrder, channelKey = 'sandbox') {
  const { rows } = await pool.query(`SELECT 1 FROM public.commerce_settlement_intents
    WHERE id=$1 AND order_id=$2 AND channel_key=$4 AND open_idempotency_key=$3`,
  [order.paymentIntentId, order.orderId, `checkout-recovery-recreate:${order.recreatedFromOrderId}:payment-intent`, channelKey]);
  return rows.length === 1;
}

/** Content-specific refusal stays in the application, before quote/provider/draft work. */
export function supportsRecovery(order: NativeCheckoutRecoveryOrder): boolean {
  const snapshot = order.quoteSnapshot;
  const context = isRecord(snapshot) && isRecord(snapshot.quote) && isRecord(snapshot.quote.context) ? snapshot.quote.context : null;
  return !(context?.offerVersion === 'sized.v1' && context.starterPack != null);
}

/** The dispatched replacement execution belongs to its lineage and durable receipt,
 * independently of the original order's continuation lifetime. */
export function matchesRecreatedPaymentReceipt(order: NativeCheckoutRecoveryOrder, attempt: SandboxPaymentAttempt | null): attempt is SandboxPaymentAttempt {
  return !!attempt && !!order.recreatedFromOrderId && sameUuid(attempt.orderId, order.orderId)
    && sameUuid(attempt.settlementIntentId, order.paymentIntentId)
    && attempt.requestKey === `checkout-recovery-recreate:${order.recreatedFromOrderId}:payment-execution`;
}
export function recreatedExecutionForInspection(order: NativeCheckoutRecoveryOrder, attempt: SandboxPaymentAttempt | null, result: CheckoutRecoveryInspectionResult) {
  if (('terminalStatus' in result && result.terminalStatus) || order.status !== 'pending_payment' || order.technicallyExpired
    || !matchesRecreatedPaymentReceipt(order, attempt) || attempt.state === 'captured' || attempt.latestObservation?.outcome === 'captured'
    || attempt.orderStatus !== 'pending_payment' || attempt.settlementStatus === 'succeeded') return null;
  return { latestOrderRef: order.orderId, attemptRef: attempt.id, state: attempt.state };
}

/** A host that mounts a provider rail or selects another channel never runs sandbox simulator writes. */
export const sandboxDisabledRefusal = {
  ok: false, code: 'starter_sandbox_disabled',
  message: 'Sandbox payment simulation is disabled because this host selects a payment provider rail. Pay through the configured provider flow, or recheck on an isolated sandbox host.',
} as const;
/** Composition options shared by the starter's sandbox payment owners. `sandboxWrites` defaults to true. */
export interface SandboxWriteOptions { sandboxWrites?: boolean; capture?: PrivateCapture }

export function composeExpiredRecovery(pool: Pool, lane: Pick<PostgresRoleFreeTransactionLane, 'run'>, tokens: PurchaseRecovery['tokens'], keyring?: PromotionAcceptanceKeyring, options?: { channelKey?: string } & SandboxWriteOptions): ApplicationBindings['actions'] {
  const channelKey = options?.channelKey ?? 'sandbox';
  const sandboxWrites = options?.sandboxWrites ?? true;
  const capture = options?.capture;
  const reader = createPostgresCheckoutRecoveryOrderPort(pool);
  const activation = createInitialPurchaseActivation(pool);
  const refuse = (reason: string) => ({ ok: false as const, code: `starter_recovery_${reason}` });
  /** The one owner of every recovery action; `checkout.recovery` names the action in its body, `checkout.recoverySimulate` is the simulate. */
  const recovery = async (payload: ActionInput, context: ActionContext, action: 'inspect' | 'pay' | 'simulate'): Promise<ActionResult> => {
    if (action === 'simulate' && !sandboxWrites) return sandboxDisabledRefusal;
    if (Object.keys(payload).some(key => !['locale','token','orderRef','attemptRef','outcome'].includes(key))
      || typeof payload.token !== 'string'
      || !operationTypes['checkout.recovery'].input.options[0].shape.token.safeParse(payload.token, { jitless: true }).success) return refuse('unavailable');
    const predecessors = installedAcquisitionPredecessors();
    const service = createExpiredCheckoutRecoveryService({
      supports: supportsRecovery,
      quoteRequest: order => order,
      quotePort: { async createQuote(order) {
        const frozen = order.quoteSnapshot!;
        const email = await originalCheckoutEmail(pool, order.orderId, capture);
        if (!email) throw new ExpiredCheckoutRecoveryError('unavailable');
        const mode = order.mode === 'subscription_cycle' ? 'subscription' : 'one_time';
        const result = await createNativeQuoteService(pool, predecessors, keyring).quote({ email,
          ...(mode === 'subscription' ? { acquisitionCapability: 'subscription-acquisition.v1' } : {}),
          cart: { schemaVersion: 1, configuration: context.config.id, mode, cadenceDays: order.cadenceDays,
            lines: frozen.quote.lines.map(line => ({ sku: line.sku, quantity: line.quantity })) } },
        { ...context, actor: { customerRef: null, operatorRef: null } });
        if (!isInclusiveQuoteSnapshot(result.snapshot)) throw new ExpiredCheckoutRecoveryError('unavailable');
        return result.snapshot;
      } },
      orderDraftPort: createPostgresExpiredCheckoutDraftPort(pool, predecessors.checkout(pool, {
        regionCode: context.config.market.country, financialPolicy: createAcquisitionFinancialPolicy(),
        isAcquisitionDiscount: discount => discount.promotionId === `demo-acquisition:${context.config.id}` })),
      recoveryPort: createPostgresExpiredCheckoutRecoveryPort(pool, checkoutLinkPolicy),
      paymentSafetyPort: createPostgresSandboxExpiredCheckoutSafety(pool),
      runtimePort: createPostgresExpiredCheckoutRuntime(lane, {
        stockSourceKey: `starter-demo:${context.config.id}`, reservationLifetimeMs: context.config.purchase.reservationMinutes * 60000,
        channelKey, verifyPriorPayment: (input, db) => createPostgresSandboxExpiredCheckoutSafety(db).verifyPriorPayment(input),
        reserveOrderItems: (input, db) => createPostgresPurchaseReservationPort(db).reserveOrderItems(input),
        startPayment: (input, db) => createPostgresSandboxPaymentSimulator(db, context.config.purchase.sandbox).beginAttempt({
          idempotencyKey: input.idempotencyKey, settlementIntentId: input.settlementIntentId,
          requestFingerprint: checkoutRecoveryExecutionFingerprint(input), at: new Date().toISOString() }),
      }), compensationPort: createPostgresExpiredCheckoutCompensation(lane),
    });
    const subscriptionHost = createPostgresNativeCheckoutSubscriptionPort(pool);
    const bearer = await tokens.inspect(payload.token);
    if (!bearer || classifyCheckoutRecoveryTokenState(bearer.tokenState) === 'refused') return refuse('unavailable');
    const rawToken = payload.token;
    // An expired link answers only an eligible recreation, a valid pending receipt, or this refusal,
    // so its answers never tell a paid order from an unpaid one.
    const expiredLink = classifyCheckoutRecoveryTokenState(bearer.tokenState) === 'expired_policy';
    /** An order-state refusal stands only for a link that a fresh read, after every order read, finds current
     * for the same order and client. A link that expired in between answers the uniform expiry refusal. */
    const linkRefusal = async (current: ActionResult): Promise<ActionResult> => {
      const fresh = expiredLink ? null : await tokens.inspect(rawToken);
      const state = expiredLink ? 'expired_policy' : fresh && sameUuid(fresh.orderId, bearer.orderId) && sameUuid(fresh.clientId, bearer.clientId)
        ? classifyCheckoutRecoveryTokenState(fresh.tokenState) : 'refused';
      return state === 'continuation' ? current : refuse(state === 'expired_policy' ? 'expired' : 'unavailable');
    };
    const paidRefusal = () => linkRefusal(refuse('paid'));
    const original = await reader.getRecoveryOrder({ orderId: bearer.orderId });
    const latest = await reader.getLatestRecoveryOrder!({ orderId: bearer.orderId });
    if (!original || !latest || !sameUuid(original.clientId, bearer.clientId) || !sameUuid(latest.clientId, bearer.clientId)) return refuse('unavailable');
    const rootId = original.recoveryRootOrderId ?? original.orderId;
    if (!sameUuid(latest.recoveryRootOrderId ?? latest.orderId, rootId)
      || (payload.orderRef !== undefined && !sameUuid(payload.orderRef, latest.orderId))) return refuse('unavailable');
    const originalDraft = await authenticateRecoveryDraft(pool, original, rootId);
    if (!originalDraft) return refuse('unavailable');
    const latestDraft = original.orderId === latest.orderId ? originalDraft : await authenticateRecoveryDraft(pool, latest, rootId);
    if (!latestDraft) return refuse('unavailable');
    const lineage = { originalOrderRef: original.orderId, latestOrderRef: latest.orderId };
    // Native initial activation attaches a paid first cycle. Its authoritative paid presentation is distinct from renewal mutation admission.
    if (action === 'inspect' && latest.paymentIntentStatus === 'succeeded'
      && ['paid','fulfillment_pending','fulfilled'].includes(latest.status)
      && await isInitialCheckoutOrder(pool, original.orderId) && await isInitialCheckoutOrder(pool, latest.orderId)) {
      const paid = await paidOrderState(pool, latest.orderId);
      return linkRefusal({ ok: true, value: { ...lineage, recoverable: false, terminalStatus: 'paid', ...paid } });
    }
    // An attached cycle means the order was paid. The simulate refuses it like any settled attempt.
    if (original.subscriptionCycleId !== null || latest.subscriptionCycleId !== null)
      return action === 'simulate' ? refuse('unavailable') : linkRefusal(refuse('unavailable'));
    // A keyed selection needs fresh buyer review. Never propose that review while
    // the original payment may still settle, or rebuild its lines as a v1 cart.
    const snapshot = latest.quoteSnapshot;
    if ((latest.technicallyExpired || latest.status === 'expired') && isRecord(snapshot) && isRecord(snapshot.quote) && isRecord(snapshot.quote.context)
      && Object.hasOwn(snapshot.quote.context, 'purchaseSelection')) {
      if (action === 'simulate') return refuse('unavailable');
      if (expiredLink) return refuse('expired');
      const safety = channelKey === 'sandbox' ? createPostgresSandboxExpiredCheckoutSafety(pool)
        : createPostgresProviderExpiredCheckoutSafety(pool);
      const prior = await safety.verifyPriorPayment(latest).catch(() => 'unavailable');
      if (prior === 'paid' && action === 'pay') return paidRefusal();
      if (prior !== 'safe' || !latest.technicallyExpired || !latestDraft.quote_matches || !['expired', 'cancelled'].includes(latest.status))
        return linkRefusal(refuse('payment_unresolved'));
      // Native inspection still owns eligibility, the episode window and the keyed quote refusal.
    }
    if (latestDraft.governed && latest.technicallyExpired
      && (latest.status === 'expired' || latest.status === 'cancelled') && action !== 'simulate') {
      // The governed refusal means "not paid", so an expired link answers like its paid counterpart.
      return linkRefusal(governedCheckoutRefusal);
    }
    const simulator = createPostgresSandboxPaymentSimulator(pool, context.config.purchase.sandbox);
    const activeAttempt = latest.recreatedFromOrderId && latest.paymentIntentId
      ? await simulator.readAttempt({ settlementIntentId: latest.paymentIntentId }) : null;
    if (latest.recreatedFromOrderId && latest.paymentIntentId && !await authenticateRecoveryIntent(pool, latest, channelKey)) return refuse('unavailable');
    // Only the original execution can be replayed here. Later attempts belong to the ordinary retry owner.
    const executionAttempt = matchesRecreatedPaymentReceipt(latest, activeAttempt) ? activeAttempt : null;
    if (executionAttempt && executionAttempt.requestFingerprint !== checkoutRecoveryExecutionFingerprint({ idempotencyKey: executionAttempt.requestKey,
      settlementIntentId: executionAttempt.settlementIntentId, orderId: latest.orderId, clientId: latest.clientId })) return refuse('unavailable');
    const inspection = createCheckoutRecoveryInspection({ tokenPort: tokens, orderPort: reader,
      validation: { validate: async order => sameUuid(order.orderId, latest.orderId) && latestDraft.quote_matches && service.validate(order) },
      recoveryWindowMs: checkoutLinkPolicy.recoveryWindowMs,
      clientHasLiveOrPendingSubscription: ({ clientId }) => subscriptionHost.clientHasLiveOrPendingSubscription(clientId) });
    /** A receipt from the earlier snapshot stands only while a fresh read of the same order and attempt still admits it. */
    const currentReceipt = async (result: CheckoutRecoveryInspectionResult) => {
      if (!executionAttempt || !recreatedExecutionForInspection(latest, executionAttempt, result)) return null;
      const order = await reader.getRecoveryOrder({ orderId: latest.orderId });
      const attempt = order?.paymentIntentId ? await simulator.readAttempt({ settlementIntentId: order.paymentIntentId }) : null;
      return order && sameUuid(order.clientId, latest.clientId) && attempt?.id === executionAttempt.id
        ? recreatedExecutionForInspection(order, attempt, result) : null;
    };
    if (action === 'inspect') {
      const result = await inspection.inspect({ token: payload.token, capabilities: ['recreate_expired_order'] });
      const recreatedExecution = await currentReceipt(result);
      if (!result.recoverable && !recreatedExecution) {
        const refused = await linkRefusal({ ok: true, value: null });
        if (!refused.ok) return refused;
      }
      return { ok: true, value: { ...result, ...lineage, ...(recreatedExecution ? { recreatedExecution } : {}),
        ...(recreatedExecution && sandboxWrites ? { sandboxPayment: true } : {}) } };
    }
    try {
      if (action === 'pay') {
        if (['paid', 'fulfillment_pending', 'fulfilled'].includes(latest.status) || activeAttempt?.state === 'captured') return await paidRefusal();
        // A dispatched replacement replays its exact receipt, never another attempt or the source's continuation.
        if (latest.status === 'pending_payment' && latest.recreatedFromOrderId) {
          const receipt = await currentReceipt({ recoverable: false, fallback: 'fresh_checkout' });
          return receipt ? { ok: true, replayed: true, value: { ...lineage, ...receipt } } : linkRefusal(refuse('unavailable'));
        }
        // Recreation starts a sandbox simulator attempt, so a disabled host refuses before any order write.
        // Receipt replay above stays available; an expired link still answers like a paid one.
        if (!sandboxWrites) return linkRefusal(sandboxDisabledRefusal);
        const admitted = await inspection.inspect({ token: payload.token, capabilities: ['recreate_expired_order'] });
        if (!admitted.recoverable || admitted.recoveryKind !== 'recreate_expired' || !sameUuid(admitted.order.orderId, latest.orderId))
          return linkRefusal(refuse('terminalStatus' in admitted && admitted.terminalStatus === 'order_changed' ? 'order_changed' : 'unavailable'));
        const attempt = await service.recreate({ order: latest, clientId: bearer.clientId });
        const replacement = await reader.getLatestRecoveryOrder!({ orderId: original.orderId });
        if (!replacement || replacement.orderId === original.orderId) return refuse('unavailable');
        // A concurrent replay may already have settled the new attempt, so answer its current state and latest outcome.
        // A paid snapshot has no open intent, so the attempt is read by its own intent and identity.
        const current = await simulator.readAttempt({ settlementIntentId: attempt.settlementIntentId, attemptId: attempt.id });
        const state = current?.id === attempt.id ? current.latestObservation?.outcome ?? current.state : attempt.state;
        const answer = { ok: true as const, value: { ...lineage, latestOrderRef: replacement.orderId, attemptRef: attempt.id, state } };
        // The dispatched receipt is the eligible recreation itself. A settled outcome is no longer a pending receipt,
        // so it needs the same fresh current-link check as every other disclosing answer.
        return state === attempt.state ? answer : linkRefusal(answer);
      }
      // Only the durable attempt started by expired recreation is eligible here. No attempt creation or retry.
      if (!latest.recreatedFromOrderId || !sameUuid(payload.orderRef, latest.orderId) || !latest.paymentIntentId) return refuse('unavailable');
      const attempt = executionAttempt;
      if (!matchesRecreatedPaymentReceipt(latest, attempt) || !sameUuid(payload.attemptRef, attempt.id)
        || !recreatedExecutionForInspection(latest, attempt, { recoverable: false, fallback: 'fresh_checkout' })) return refuse('unavailable');
      if (!operationTypes['checkout.recoverySimulate'].input.shape.outcome.safeParse(payload.outcome, { jitless: true }).success)
        return refuse('unavailable');
      const outcome = payload.outcome as 'captured' | 'refused' | 'expired' | 'indeterminate';
      const acceptedQuote = latest.quoteSnapshot as CreateQuoteResponse;
      if (outcome === 'captured') activation.assertCaptureAvailable(acceptedQuote);
      const observation = await simulator.recordObservation({ attemptId: attempt.id,
        idempotencyKey: `starter-recreated:${attempt.id}:${outcome}`, outcome, occurredAt: attempt.dispatchedAt });
      const accepted = await simulator.ingress.receive({ rawBody: new TextEncoder().encode(JSON.stringify({
        settlementIntentId: latest.paymentIntentId, attemptId: attempt.id, observationId: observation.id })), headers: {}, receivedAt: attempt.dispatchedAt });
      if (accepted.status !== 200) return refuse('unavailable');
      if (outcome === 'captured' && latest.mode === 'subscription_cycle') {
        await activation.activate({ editWindowHours: context.config.subscriptionCreation.editWindowHours, orderId: latest.orderId, acceptedQuote, currency: latest.currency,
          capturedReference: latest.paymentIntentId, methodFacts: attempt.methodFacts,
          stockSourceKey: `starter-demo:${context.config.id}`, templateId: `starter:${context.config.id}` });
      }
      return { ok: true, value: { ...lineage, state: outcome } };
    } catch (error) {
      if (action === 'simulate') return refuse('unavailable');
      const admission = catalogAdmissionRefusal(error);
      if (admission) return admission === governedCheckoutRefusal.code ? governedCheckoutRefusal : { ok: false as const, code: admission };
      if (error instanceof ExpiredCheckoutRecoveryError) return error.reason === 'paid' ? await paidRefusal() : refuse(error.reason);
      throw error;
    }
  };
  return {
    'checkout.recovery': async (payload, context) => {
      const { action, ...rest } = payload;
      if (action !== 'inspect' && action !== 'pay' && action !== 'simulate') return refuse('unavailable');
      return recovery(rest, context, action);
    },
    // The sandbox simulate has its own operation, so every `checkout.recovery` request is a read or a payment.
    'checkout.recoverySimulate': async (payload, context) => recovery(payload, context, 'simulate'),
  };
}

/** Optional exact-order guidance. Absence or failure preserves the ordinary reader. */
export async function readCheckoutGuidance(pool: Pool, tokens: PurchaseRecovery['tokens'], rawToken: string,
  order: { id: string; client_id: string }, channelKey = 'sandbox') {
  try {
    const intent = await createPostgresNativeCheckoutHostPort(pool).readSettlementIntent({ orderId: order.id, channelKey });
    if (!intent) return undefined;
    const result = await readAuthorizedPaymentRecovery({ request: { orderId: order.id, clientId: order.client_id, paymentIntentId: intent.id },
      claims: null, authorization: `Bearer ${rawToken}`, deps: { tokenPort: tokens,
        port: createPostgresPaymentRecoveryGuidancePort(pool, normalizeSandboxPaymentRecoveryEvidence) } });
    return result?.guidance ?? undefined;
  } catch { return undefined; }
}


import { createCheckoutRecoveryTokenPay, createCheckoutRecoveryPayService, withCheckoutRecoveryPaymentHold,
  createCheckoutInlineRecovery, createCheckoutPaymentContinuationCodec, mintPaymentContinuationOnFreshAction,
  createCheckoutPaymentLinkHandler, createPostgresBuyerCheckoutLinkPort, CheckoutLinkNotRecoverableError } from '@openlup/platform/commerce/server';
import type { SandboxMethodFacts } from '@openlup/platform/payments/contracts';
import { createPostgresSandboxCheckoutRecoveryAttemptPort, createPostgresSandboxInlineRecoveryAttemptPort } from '@openlup/platform/payments';
import { sandboxRecoveryPolicy } from '../owned/acquisition-policy.ts';
import { portalResponder } from './e4-composition.ts';
import { isUuid } from './recurring-fence.ts';
import type { CreateQuoteResponse } from '@openlup/platform/pricing';

type DemoMethod = typeof sandboxRecoveryPolicy.methodKeys[number];
export function sandboxRecoveryMethod(facts: SandboxMethodFacts): DemoMethod | null {
  return sandboxRecoveryPolicy.methodKeys.find(key => facts.methodRef === `sandbox:demo:${key}`
    && facts.methodEvidenceRef === `sandbox:demo:${key}:evidence`) ?? null;
}
function sandboxRecoveryFacts(order: NativeCheckoutRecoveryOrder, key: DemoMethod): SandboxMethodFacts {
  return { authorizationRef: `sandbox:demo:${order.orderId}`, unattendedChargeAuthorizedAt: order.createdAt,
    payerAccountRef: null, methodRef: `sandbox:demo:${key}`, methodEvidenceRef: `sandbox:demo:${key}:evidence` };
}

/** Exact native attempt execution. No browser assertion establishes payment truth. */
export function composeSandboxRecoveryPayments(pool: Pool, lane: Pick<PostgresRoleFreeTransactionLane,'run'>,
  tokens: PurchaseRecovery['tokens'], keyring?: PromotionAcceptanceKeyring, options?: SandboxWriteOptions): ApplicationBindings['actions'] {
  const sandboxWrites = options?.sandboxWrites ?? true;
  const codec = createCheckoutPaymentContinuationCodec(keyring?.current, { cookieName: sandboxRecoveryPolicy.cookieName,
    executionRails: sandboxRecoveryPolicy.rails });
  const reader = createPostgresCheckoutRecoveryOrderPort(pool);
  const activation = createInitialPurchaseActivation(pool);
  const refused = (code = 'starter_recovery_unavailable') => ({ ok: false as const, code });
  const paymentFailure = (error: unknown): import('../shared/api.ts').ActionResult => {
    const kind = error instanceof Error && 'kind' in error ? error.kind : null;
    return { ...refused(error instanceof Error && error.message.includes('native_prepared_attempt_store_unsupported') ? 'native_prepared_attempt_store_unsupported' : undefined),
      status: kind === 'upstream_unavailable' ? 503 : kind === 'unauthorized' ? 403 : kind === 'bad_request' ? 400 : 409 };
  };
  const fields = (payload: Record<string,unknown>, allowed: string[]) => Object.keys(payload).every(key => key === 'locale' || allowed.includes(key));
  const method = (value: unknown): value is DemoMethod => sandboxRecoveryPolicy.methodKeys.some(key => key === value);
  const hold = { readHolds: async () => [], classify: (_input: unknown) => null, offeredMethods: (_kind: string) => new Set<string>() };
  const blocked = (order: NativeCheckoutRecoveryOrder, attempt: SandboxPaymentAttempt | null) => order.status !== 'pending_payment'
    || order.technicallyExpired || attempt?.state === 'captured' || attempt?.latestObservation?.outcome === 'captured';
  /** The signed-in client's read of its own initial checkout order's attempt, when no token or continuation admits the reader.
   * It never settles, and every refusal is the answer the caller got without it. */
  const ownerRead = async (orderRef: string, context: ActionContext,
    known?: { order: NativeCheckoutRecoveryOrder; attempt: SandboxPaymentAttempt | null }): Promise<ActionResult> => {
    try {
      const order = known?.order ?? await reader.getRecoveryOrder({ orderId: orderRef });
      if (!order || order.subscriptionCycleId !== null || !order.paymentIntentId || !sameUuid(order.clientId, context.actor.customerRef)
        || !await isInitialCheckoutOrder(pool, order.orderId)) return refused('starter_continuation_required');
      const attempt = known ? known.attempt : await createPostgresSandboxPaymentSimulator(pool,context.config.purchase.sandbox)
        .readAttempt({ settlementIntentId: order.paymentIntentId });
      return { ok: true, value: { orderRef: order.orderId, attemptRef: attempt?.id ?? null, state: attempt?.state ?? null,
        paymentBlocked: blocked(order, attempt), readerAuthority: 'customer' } };
    } catch { return refused('starter_continuation_required'); }
  };
  /** The one owner of the payment-attempt read and its sandbox simulate. */
  const payment = async (payload: ActionInput, context: ActionContext, action: 'inspect' | 'simulate'): Promise<ActionResult> => {
    if (action === 'simulate' && !sandboxWrites) return sandboxDisabledRefusal;
    if (!fields(payload,['orderRef','token','attemptRef','outcome']) || !isUuid(payload.orderRef)) return refused('starter_input_invalid');
    const claims = codec?.verifyCookieHeader(context.requestCookie);
    const bound = claims?.orderId === payload.orderRef ? claims : null;
    const inspected = typeof payload.token === 'string' ? await tokens.inspect(payload.token) : null;
    const bearer = inspected && classifyCheckoutRecoveryTokenState(inspected.tokenState) === 'continuation' ? inspected : null;
    // Only a read without a token may fall back to the signed-in client's authority.
    const owner = action === 'inspect' && payload.token === undefined && !!context.actor.customerRef;
    if (!bound && !bearer) return owner ? ownerRead(payload.orderRef, context) : refused('starter_continuation_required');
    try {
      const order = await reader.getRecoveryOrder({ orderId: payload.orderRef });
      if (!order || order.subscriptionCycleId !== null || !order.paymentIntentId
        || order.clientId !== (bound?.clientId ?? bearer?.clientId)) return refused();
      const latest = bearer ? await reader.getLatestRecoveryOrder!({orderId:bearer.orderId}) : null;
      const original = bearer ? await reader.getRecoveryOrder({orderId:bearer.orderId}) : null;
      const tokenBound = !!bearer && !!original && original.subscriptionCycleId === null && original.clientId === order.clientId
        && latest?.orderId === order.orderId && latest.clientId === order.clientId;
      if (!bound && !tokenBound) return refused();
      const simulator = createPostgresSandboxPaymentSimulator(pool,context.config.purchase.sandbox);
      const attempt = await simulator.readAttempt({ settlementIntentId: order.paymentIntentId });
      if (!tokenBound && (!bound || bound.paymentIntentId !== attempt?.settlementIntentId || bound.paymentAttemptId !== attempt?.id))
        return owner ? ownerRead(order.orderId, context, { order, attempt }) : refused('starter_continuation_required');
      if (action === 'inspect') {
        const recovery = await readAuthorizedPaymentRecovery({ request: { orderId: order.orderId, clientId: order.clientId,
          paymentIntentId: order.paymentIntentId, ...(bound ? { journeyId: bound.journeyId } : {}) }, claims: bound,
          authorization: bearer ? `Bearer ${String(payload.token)}` : undefined,
          deps: { tokenPort: tokens, port: createPostgresPaymentRecoveryGuidancePort(pool,normalizeSandboxPaymentRecoveryEvidence) } });
        const paymentBlocked = blocked(order, attempt) || recovery?.snapshot.observedSuccess === true;
        const current = !paymentBlocked && !!attempt && bound?.paymentAttemptId === attempt.id && bound.paymentIntentId === attempt.settlementIntentId;
        const key = attempt ? sandboxRecoveryMethod(attempt.methodFacts) : null;
        return { ok: true, value: { orderRef: order.orderId, attemptRef: attempt?.id ?? null, state: attempt?.state ?? null,
          paymentBlocked, canTokenPay: !paymentBlocked && tokenBound, continuationAvailable: current, methodKey: key, canInlineRetry: current && !!key && attempt?.state === 'refused'
            && !!recovery?.guidance && recovery.guidance.actions.some(step => ['change_instrument','correct_data','change_method'].includes(step)),
          ...(recovery?.guidance ? { recoveryGuidance: recovery.guidance } : {}) } };
      }
      if (!attempt || !sameUuid(payload.attemptRef,attempt.id) || order.status !== 'pending_payment' || order.technicallyExpired
        || attempt.state === 'captured' || attempt.latestObservation?.outcome === 'captured'
        || !operationTypes['checkout.paymentSimulate'].input.options[0].shape.outcome.safeParse(payload.outcome, { jitless: true }).success)
        return refused();
      const outcome = payload.outcome as 'captured'|'refused'|'expired'|'indeterminate';
      const acceptedQuote = order.quoteSnapshot as CreateQuoteResponse;
      // Validate the retained renewal binding before payment truth can become paid.
      if (outcome === 'captured') activation.assertCaptureAvailable(acceptedQuote);
      const observation = await simulator.recordObservation({ attemptId: attempt.id, idempotencyKey: `starter-execution:${attempt.id}:${outcome}`,
        outcome, occurredAt: attempt.dispatchedAt });
      const accepted = await simulator.ingress.receive({ rawBody: new TextEncoder().encode(JSON.stringify({ settlementIntentId: order.paymentIntentId,
        attemptId: attempt.id, observationId: observation.id })), headers: {}, receivedAt: attempt.dispatchedAt });
      if (accepted.status !== 200) return refused();
      if (outcome === 'captured' && order.mode === 'subscription_cycle') {
        await activation.activate({ editWindowHours: context.config.subscriptionCreation.editWindowHours, orderId: order.orderId, acceptedQuote, currency: order.currency,
          capturedReference: order.paymentIntentId, methodFacts: attempt.methodFacts,
          stockSourceKey: `starter-demo:${context.config.id}`, templateId: `starter:${context.config.id}` });
      }
      return { ok: true, value: { orderRef: order.orderId, attemptRef: attempt.id, state: outcome } };
    } catch { return refused(); }
  };
  return {
    'checkout.tokenPay': async (payload, context) => {
      if (!sandboxWrites) return sandboxDisabledRefusal;
      if (!fields(payload,['token','methodKey','executionRail']) || typeof payload.token !== 'string' || !method(payload.methodKey)) return refused('starter_input_invalid');
      if (payload.executionRail !== undefined && payload.executionRail !== 'sandbox') return refused('native_prepared_attempt_store_unsupported');
      try {
        const base = createCheckoutRecoveryPayService(createPostgresSandboxCheckoutRecoveryAttemptPort(pool,context.config.purchase.sandbox));
        const service = createCheckoutRecoveryTokenPay({ tokenPort: tokens, orderPort: reader, payService: withCheckoutRecoveryPaymentHold(base,hold) });
        // Resolve method facts only from the token's real order, never supplied identities.
        const bearer = await tokens.inspect(payload.token);
        if (!bearer || classifyCheckoutRecoveryTokenState(bearer.tokenState) !== 'continuation') return refused();
        const order = await reader.getLatestRecoveryOrder!({ orderId: bearer.orderId });
        if (!order || order.clientId !== bearer.clientId) return refused();
        const result = await service.pay({ token: payload.token, followLatest: true, idempotencyKey: `starter-token-pay:${context.commandKey}`,
          method: sandboxRecoveryFacts(order,payload.methodKey) });
        mintSandboxContinuation(context,keyring,{ ...result, replayed:result.replayed });
        return { ok: true, value: { orderRef: result.orderId, attemptRef: result.paymentAttemptId, state: result.status }, replayed: result.replayed };
      } catch (error) { return paymentFailure(error); }
    },
    'checkout.inlineRetry': async (payload, context) => {
      if (!sandboxWrites) return sandboxDisabledRefusal;
      if (!fields(payload,['orderRef','expectedAttemptRef','retryRequestId','methodKey','executionRail'])
        || !isUuid(payload.orderRef) || !isUuid(payload.expectedAttemptRef) || !isUuid(payload.retryRequestId) || !method(payload.methodKey)) return refused('starter_input_invalid');
      const claims = codec?.verifyCookieHeader(context.requestCookie);
      if (!codec || !claims || claims.orderId !== payload.orderRef || claims.paymentAttemptId !== payload.expectedAttemptRef) return refused('starter_continuation_required');
      try {
        const order = await reader.getRecoveryOrder({ orderId: claims.orderId });
        if (!order) return refused();
        const result = await createCheckoutInlineRecovery({ codec, guidance: { port: createPostgresPaymentRecoveryGuidancePort(pool,normalizeSandboxPaymentRecoveryEvidence) },
          orderPort: reader, attemptPort: createPostgresSandboxInlineRecoveryAttemptPort(pool,{ ...context.config.purchase.sandbox, methodKeyFor: sandboxRecoveryMethod }),
          executionAllowed: input => input.executionRail === 'sandbox' && method(input.methodKey), hold,
        }).retry({ headers: { cookie: context.requestCookie }, orderId: claims.orderId, clientId: claims.clientId,
          paymentIntentId: claims.paymentIntentId, journeyId: claims.journeyId, expectedPaymentAttemptId: payload.expectedAttemptRef,
          retryRequestId: payload.retryRequestId, executionRail: typeof payload.executionRail === 'string' ? payload.executionRail : 'sandbox',
          methodKey: payload.methodKey, method: sandboxRecoveryFacts(order,payload.methodKey) });
        context.setCookie?.(result.setCookie);
        return { ok: true, value: { orderRef: result.result.orderId, attemptRef: result.result.paymentAttemptId, state: result.result.status,
          clientAction: result.result.clientAction }, replayed: result.result.replayed };
      } catch (error) { return paymentFailure(error); }
    },
    'checkout.payment': async (payload, context) => {
      const { action, ...rest } = payload;
      if (action !== 'inspect' && action !== 'simulate') return refused('starter_input_invalid');
      return payment(rest, context, action);
    },
    // The sandbox simulate has its own operation, so every `checkout.payment` request is a read.
    'checkout.paymentSimulate': async (payload, context) => payment(payload, context, 'simulate'),
    'checkout.paymentLink': async (payload, context) => {
      if (!fields(payload,[])) return refused('starter_input_invalid');
      const response = { result: refused() as Awaited<ReturnType<NonNullable<ApplicationBindings['actions']['checkout.paymentLink']>>> };
      let contactRefusal: LinkContactRefusal | undefined;
      const handler = createCheckoutPaymentLinkHandler<typeof response>({ codec, respond: portalResponder,
        createPort: () => ({ async issue(input) {
          contactRefusal = await mailedLinkRefusal(pool, options?.capture ?? createPrivateCapture(), input.orderId);
          if (contactRefusal) throw new CheckoutLinkNotRecoverableError();
          return lane.run(db => createPostgresBuyerCheckoutLinkPort(db as PgGatewayClient,{ lifetimeMs: sandboxRecoveryPolicy.buyerLifetimeMs,
            sendBucketMs: sandboxRecoveryPolicy.buyerSendBucketMs }).issue(input));
        } }) });
      await handler({ method: 'POST', headers: { cookie: context.requestCookie }, body: {} },response);
      return contactRefusal ? refused(contactRefusal) : response.result;
    },
  };
}


/** Called only after the native owner returned a dispatched attempt. */
export function mintSandboxContinuation(context: ActionContext, keyring: PromotionAcceptanceKeyring | undefined,
  result: { orderId:string;clientId:string;paymentIntentId:string;paymentAttemptId:string;replayed:boolean }) {
  const codec=createCheckoutPaymentContinuationCodec(keyring?.current,{cookieName:sandboxRecoveryPolicy.cookieName,executionRails:sandboxRecoveryPolicy.rails});
  if (!codec) return;
  mintPaymentContinuationOnFreshAction({mint:(_res,input)=>context.setCookie?.(codec.issue(input).setCookie),res:{setHeader(){}},
    journeyId:`checkout:${result.orderId}`,clientId:result.clientId,requestRail:'sandbox',
    response:{status:'processing',clientAction:{kind:'none'}},result:{...result,executionRail:'sandbox',continuationActionOrigin:result.replayed?null:'fresh_execution'}},sandboxRecoveryPolicy.rails);
}
