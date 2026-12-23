import { createPostgresTransactionRunner } from '@openlup/platform/data';
import { createPostgresPaymentMethodStore, createPostgresPaymentWebhookMethodRefPort } from '@openlup/platform/payments';
import type { PaymentAdapter } from '@openlup/platform/payments/contracts';
import type { SubscriptionQueryExecutor } from '@openlup/platform/subscriptions';
import type { Pool } from 'pg';
import type { StoreConfig } from '../shared/config.ts';
import { isRecord } from '../shared/offer.ts';
import { paidActivationGaps, repairableHere, repairPaidActivation, starterOrder } from './acquisition-predecessors.ts';
import { mixedPaymentScope } from './us-exclusive-tax.ts';

type LoadAdapter = () => Promise<PaymentAdapter | undefined>;
type Pending = 'payment_evidence_missing' | 'provider_readback_unavailable' | 'provider_method_missing'
  | 'activation_refused' | 'renewal_attachment_pending' | 'activation_failed' | 'operator_review_required';

/** The settled attempt with its signed successes, oldest first. One without a provider time never settles. A redelivery uses the same event keys. */
async function signedCapture(db: Pool, config: StoreConfig, orderRef: string) {
  const { rows } = await db.query<{ id: string; client_id: string; channel_key: string; amount: number; currency: string; history: unknown }>(
    `SELECT i.id, o.client_id, i.channel_key, i.amount_minor::float8 AS amount, i.currency_code AS currency,
        public.commerce_checkout_payment_guidance_snapshot(o.id,i.id,NULL) AS history
      FROM public.commerce_orders o JOIN public.commerce_settlement_intents i ON i.order_id=o.id
      WHERE o.id=$1::uuid AND i.status='settled' AND i.channel_key<>'sandbox'
        AND ${starterOrder('$2')} AND ${repairableHere('$3')}`, [orderRef, `starter-demo:${config.id}`, mixedPaymentScope(config) ?? null]);
  const intent = rows[0];
  if (rows.length !== 1 || !intent || !isRecord(intent.history) || !Array.isArray(intent.history.attempts)) return null;
  for (const attempt of intent.history.attempts.filter(isRecord)) {
    if (typeof attempt.providerPaymentId !== 'string' || !Array.isArray(attempt.evidence)) continue;
    const signed = attempt.evidence.flatMap(item => isRecord(item) && isRecord(item.openlupEvidence)
      && item.openlupEvidence.outcome === 'succeeded' && typeof item.openlupEvidence.providerOccurredAt === 'string' ? [{ payload: item, eventId: String(item.openlupEvidence.providerEventId), occurredAt: item.openlupEvidence.providerOccurredAt }] : []).reverse();
    const [first] = signed;
    if (first) return { intent, attemptRef: String(attempt.id), paymentRef: attempt.providerPaymentId, first, signed };
  }
  return null;
}

/** A purchase whose every subscription has started. Nothing may replace or detach its card any more. */
export async function startedPurchase(db: Pool, config: StoreConfig, orderRef: string) {
  const { rows: [started] } = await db.query<{ id: string }>(`SELECT a.subscription_id AS id FROM public.subscription_activations a
    JOIN public.subscription_renewal_terms t ON t.subscription_id=a.subscription_id JOIN public.commerce_orders o ON o.id=a.order_id
    WHERE a.order_id=$1::uuid AND ${starterOrder('$2')} AND a.state='active' AND NOT EXISTS (
      SELECT FROM public.subscription_purchase_group_links(a.order_id,NULL) g WHERE g.status NOT IN ('active','refunded'))`, [orderRef, `starter-demo:${config.id}`]);
  return started ? { renewalAttachment: 'complete', subscriptionId: started.id } : null;
}

/** Whether any card, also a removed one, belongs to the subscription. */
const hasCard = async (db: SubscriptionQueryExecutor, subscriptionId: string) => (await db.query(
  'SELECT public.subscription_method_has_recorded_ref($1::uuid) AS recorded', [subscriptionId])).rows[0]?.recorded === true;

/** Whether a further success event may save its card. A started purchase that has its card needs nothing. */
export async function savesPaymentCard(db: Pool, config: StoreConfig, orderRef: string) {
  const started = await startedPurchase(db, config, orderRef);
  return !started || !await hasCard(db, started.subscriptionId);
}

/** A success event can save its card just after a repair started the purchase, which detaches the card from the
 * subscription. Attach it again. A subscription that has any card, also one that the buyer removed, keeps it. */
export async function keepStartedCard(db: Pool, config: StoreConfig, orderRef: string,
  event: Parameters<ReturnType<typeof createPostgresPaymentWebhookMethodRefPort>['upsertFromWebhook']>[0]) {
  const card = event.reusableMethod;
  const started = card && await startedPurchase(db, config, orderRef);
  if (!card || !started) return;
  await createPostgresTransactionRunner(db).withTransaction(async locked => {
    await locked.query('SELECT 1 FROM public.subscriptions WHERE id=$1::uuid FOR UPDATE', [started.subscriptionId]);
    if (await hasCard(locked, started.subscriptionId)) return;
    const saved = await createPostgresPaymentMethodStore(locked).read(event.provider, card.providerMethodRef);
    // While it was detached, another purchase can have taken its place as the default card. A removed card has another status.
    if (saved?.status !== 'active' || saved.client_id !== card.clientId || saved.subscription_id) return;
    await createPostgresPaymentWebhookMethodRefPort(locked).upsertFromWebhook({ ...event, providerEventId: `${event.providerEventId}:started`,
      reusableMethod: { ...card, subscriptionId: started.subscriptionId } });
  });
}

/**
 * Finish one paid purchase whose activation was interrupted. The original payment, quote and consent decide everything.
 * An interruption before the card was saved leaves no card reference in the store, so read it from that same payment.
 * This reads the provider. It never creates, confirms or repeats a payment.
 */
export async function recoverPaidActivation(db: Pool, config: StoreConfig, orderRef: string, loadAdapter: LoadAdapter) {
  const saved = await repairPaidActivation(db, config, orderRef);
  if (saved) return { result: saved };
  // A purchase that already started needs no provider.
  const before = await startedPurchase(db, config, orderRef);
  if (before) return { result: before };
  const capture = await signedCapture(db, config, orderRef);
  if (!capture) return { reason: 'payment_evidence_missing' as Pending };
  const { intent, first: { eventId, occurredAt, payload } } = capture;
  const adapter = await loadAdapter().catch(() => undefined);
  if (!adapter || adapter.capabilities.providerKind !== intent.channel_key || adapter.capabilities.readback !== 'supported') {
    return { reason: 'provider_readback_unavailable' as Pending };
  }
  const expectedMoney = { amountMinor: Number(intent.amount), currency: intent.currency };
  const identity = { provider: intent.channel_key, providerPaymentRef: capture.paymentRef, intentRef: intent.id, attemptRef: capture.attemptRef };
  const observed = await adapter.readbackPort.readPayment({
    identity, expectedMoney, purpose: 'recovery', includeReusableMethod: true,
  }).catch(() => undefined);
  // A remounted adapter can belong to another account. It must report this exact attempt, and the account of the signed payment.
  const account = payload.providerAccountRef;
  if (observed?.kind !== 'succeeded'
    || (Object.keys(identity) as (keyof typeof identity)[]).some(key => observed.identity[key] !== identity[key])
    || (typeof account === 'string' && observed.providerAccountRef !== account)
    || observed.observedMoney.amountMinor !== expectedMoney.amountMinor
    || observed.observedMoney.currency.toUpperCase() !== expectedMoney.currency.toUpperCase()) {
    return { reason: 'provider_readback_unavailable' as Pending };
  }
  const { reusableMethod } = observed;
  if (!reusableMethod) return { reason: 'provider_method_missing' as Pending };
  // The order owns the method, as on the webhook. The original event key makes a later redelivery a replay.
  // The locked order must still be paid: after a refund, this card must not replace the buyer's current one.
  // It must also not have started meanwhile: this write would detach the card from its subscription.
  const written = await createPostgresTransactionRunner(db).withTransaction(async locked => {
    if (!(await locked.query(`SELECT 1 FROM public.commerce_orders
      WHERE id=$1::uuid AND status IN ('paid','fulfillment_pending','fulfilled') FOR UPDATE`, [orderRef])).rows.length) return false;
    if ((await locked.query(`SELECT 1 FROM public.subscription_activations a
      JOIN public.subscription_renewal_terms t ON t.subscription_id=a.subscription_id WHERE a.order_id=$1::uuid`, [orderRef])).rows.length) return false;
    // One card row serves one subscription. Never take the card from another subscription of the buyer.
    if ((await createPostgresPaymentMethodStore(locked).read(intent.channel_key, reusableMethod.providerMethodRef))?.subscription_id) return 'operator_review_required';
    await createPostgresPaymentWebhookMethodRefPort(locked).upsertFromWebhook({
      provider: intent.channel_key, providerEventId: eventId, eventType: 'payment.succeeded', providerPaymentId: capture.paymentRef,
      paymentIntentId: intent.id, paymentAttemptId: capture.attemptRef, ...expectedMoney, occurredAt, rawPayload: payload,
      reusableMethod: { ...reusableMethod, clientId: intent.client_id, subscriptionId: null },
    });
    return true;
  });
  if (written === 'operator_review_required') return { reason: written as Pending };
  if (!written) {
    const meanwhile = await startedPurchase(db, config, orderRef);
    return meanwhile ? { result: meanwhile } : { reason: 'activation_refused' as Pending };
  }
  // An older purchase registered the consent of one signed event. Only that event can continue it.
  for (const [index, event] of capture.signed.entries()) {
    try {
      const result = await repairPaidActivation(db, config, orderRef,
        { eventId: event.eventId, occurredAt: event.occurredAt, methodRef: reusableMethod.providerMethodRef });
      return result ? { result } : { reason: 'activation_refused' as Pending };
    } catch (error) {
      if (!isRecord(error) || error.code !== '23505' || index === capture.signed.length - 1) throw error;
    }
  }
  return { reason: 'activation_refused' as Pending };
}

/** One worker pass over every paid provider purchase that never started. A failure on one order stops no other. */
export async function recoverPaidActivations(db: Pool, config: StoreConfig, loadAdapter: LoadAdapter) {
  let activated = 0, cursor: string | null = null;
  const pending: { orderRef: string; reason: Pending }[] = [];
  do {
    const page: Awaited<ReturnType<typeof paidActivationGaps>> = await paidActivationGaps(db, config, cursor ?? undefined);
    for (const { orderRef, nextAction, sandbox } of page.gaps) {
      if (sandbox) continue;
      if (nextAction !== 'repair-activation') {
        pending.push({ orderRef, reason: 'operator_review_required' });
        continue;
      }
      try {
        const { result, reason } = await recoverPaidActivation(db, config, orderRef, loadAdapter);
        if (result?.renewalAttachment === 'complete') activated += 1;
        else pending.push({ orderRef, reason: reason ?? 'renewal_attachment_pending' });
      } catch { pending.push({ orderRef, reason: 'activation_failed' }); }
    }
    cursor = page.nextCursor;
  } while (cursor);
  return { activated, pending };
}
