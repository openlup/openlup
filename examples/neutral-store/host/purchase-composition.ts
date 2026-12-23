import { assertRecurringRevisions } from './catalogue-storefront.ts';
import { checkCareRevision, CareRefusal } from './account-renewal.ts';
import * as accountSchemas from '../shared/account-operation-schemas.ts';
import { operationTypes } from '../shared/operation-types.ts';
import { isConfiguredLocale, type Locale } from '../shared/locales.ts';
import { buildRoscaDisclosure } from '../shared/rosca-disclosure.ts';
import { buyerPaymentAddress, routes } from '../shared/routes.ts';
import { mintSandboxContinuation, sandboxDisabledRefusal } from './checkout-recovery.ts';
import { isInitialCheckoutOrder, sameUuid } from './recurring-fence.ts';
import { createHash } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { setTimeout } from 'node:timers/promises';
import type { PostgresContactClientRegistrar } from '@openlup/platform/identity';
import { createPostgresCheckoutRateLimit, createCheckoutAttemptBindings, admitCheckoutAttempt, admitCheckoutReplay, type CheckoutRateLimit } from './checkout-attempts.ts';
import { installedAcquisitionPredecessors, hasOriginalCardReview, paidOrderState, createInitialPurchaseActivation, createAcquisitionRenewalBinding, type AcquisitionPredecessors, type AcquisitionRenewalBinding } from './acquisition-predecessors.ts';
import { createNativeQuoteService, governedCheckoutRefusal, isInclusiveQuoteSnapshot, quoteDiagnostic, type QuoteDiagnosticSink, quoteFailure } from './quote-composition.ts';
import { declaredMixedChannel, offlineCardProvider, referenceCardProvider, matchesMixedPaymentScope, mixedPaymentScope, validateSubdivisionCode, type UsExclusiveQuoteBindings } from './us-exclusive-tax.ts';
import { createAcquisitionFinancialPolicy } from '../owned/acquisition-policy.ts';
import type { PromotionAcceptanceKeyring } from '@openlup/platform/promotions';
import { createPostgresDestinationPort } from '@openlup/platform/commerce/server/destinations';
import { createPostgresNativeCheckoutHostPort, type CreateExclusiveQuoteResponse } from '@openlup/platform/commerce/server/native-checkout';
import {
  assertGovernedSubscriptionOffer,
  assertSubscriptionDisclosure,
  createPostgresNativeCheckoutSubscriptionPort,
  type ValidatedSubscriptionDisclosure,
} from '@openlup/platform/subscriptions';
import { createPostgresPurchaseReservationPort, createPostgresAbandonedCheckoutCompensationPort } from '@openlup/platform/inventory';
import { createPostgresFulfillmentStockSyncPort, FulfillmentStockReplayConflictError } from '@openlup/platform/fulfillment';
import { createPostgresSandboxPaymentSimulator, selectCheckoutMethodFamily, type PostgresProviderPaymentRail } from '@openlup/platform/payments';
import type { PaymentMethodHandoff } from '@openlup/platform/payments/contracts';
import type { PaymentFailureClass } from '@openlup/core/payment';
import { recordPendingTaxTransaction } from './tax-transactions.ts';
import { ACQUISITION_TERMS_CAPABILITY, type CreateQuoteResponse } from '@openlup/platform/pricing';
import { unsupportedSelection, type ApplicationBindings, type ActionContext } from './bindings.ts';
import { bindCatalogueOffers, checkoutOfferContext, parseCheckoutCart, selectionPaymentRestriction, isRecord, matchesExpectedTotal, type ExpectedTotal } from '../shared/offer.ts';
import { catalogAdmissionRefusal, generateCheckoutRecoveryToken } from '@openlup/platform/commerce/server';
import { readCheckoutGuidance } from './checkout-recovery.ts';
import type { PurchaseRecovery } from './checkout-recovery.ts';
import { canonicalCatalogDraftJson } from '@openlup/platform/catalog';
import { checkoutLateCreateMs } from '../shared/api.ts';

const refused = (code: string) => code === governedCheckoutRefusal.code ? governedCheckoutRefusal : { ok: false as const, code };
const success = (value: unknown) => ({ ok: true as const, value });
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const uuid = (value: unknown): value is string => typeof value === 'string'
  && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
/** Only a version 4 UUID key has a continuation; other released key formats keep their earlier answers. */
const continuable = (value: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
const only = (payload: Record<string, unknown>, fields: string[]) => Object.keys(payload).every(key => key === 'locale' || fields.includes(key));
const text = (value: unknown, max: number): value is string => typeof value === 'string' && value.trim() === value && value.length > 0 && value.length <= max;
/** A consistency check for the continuation lookup, derived from the verified actor. */
const checkoutScope = ({ config, actor }: ActionContext) => hash(['checkout-scope', config.id, actor.principalRef, actor.customerRef]);
const command = (context: ActionContext, operation: string) => `${operation}:${hash([context.actor.principalRef, context.commandKey])}`;
const source = (context: ActionContext) => `starter-demo:${context.config.id}`;
const present = (order: { id: string; status: string; total_amount_minor: number | string; currency_code: string }) => ({ orderRef: order.id, status: order.status,
  total: { amountMinor: Number(order.total_amount_minor), currency: order.currency_code } });

class DeliveryAlignmentUnavailable extends Error {}

async function automaticAlignmentEnabled(db: Pick<PoolClient, 'query'>) {
  const { rows } = await db.query('SELECT public.subscription_delivery_alignment_get_mode() AS mode');
  return rows[0]?.mode === 'auto_align';
}

const checkoutLane = 'starter-checkout';
const paidStatuses: readonly unknown[] = ['paid', 'fulfillment_pending', 'fulfilled'];
/** An interrupted creation may still resume. An incomplete order younger than
 * this may still be creating, so abandon waits for it to stall. A code constant. */
export const checkoutIncompleteAbandonMs = 60_000;
const checkoutDigest = (document: unknown) => createHash('sha256').update(canonicalCatalogDraftJson(document), 'utf8').digest('hex');
/** A repeat passes the acceptance digest stored with the first order; a fresh create hashes the presented one. */
function originalSubmit(payload: Record<string, unknown>, context: ActionContext, clientId: string, key: string, email: string,
  acceptanceTokenDigest?: string | null) {
  const { quoteAcceptance, ...selection } = payload;
  const scope = {
    schemaVersion: 1, ownerNamespace: source(context), clientId, lane: checkoutLane, requestKey: key,
    ...(context.actor.principalRef ? { actorRef: context.actor.principalRef } : {}),
    acceptanceTokenDigest: acceptanceTokenDigest !== undefined ? acceptanceTokenDigest
      : typeof quoteAcceptance === 'string' ? checkoutDigest(quoteAcceptance) : null,
  };
  return { ...scope, submitDigest: checkoutDigest(['catalog.checkout-submit.v1', scope, { ...selection, email }]) };
}

type QuoteSnapshot = CreateQuoteResponse | CreateExclusiveQuoteResponse;
type SelectionChannel = string | null;

async function readOwnedDraft(db: PoolClient, key: string, clientId: string | null, email: string, channelKey = 'sandbox') {
  return (await db.query<{
    id: string; client_id: string; status: string; total_amount_minor: number; currency_code: string;
    owned: boolean; snapshot: QuoteSnapshot; selection_channel: SelectionChannel; completed: boolean; submit: unknown; fingerprint: string;
  }>(`SELECT o.id,o.client_id,o.status,o.total_amount_minor,o.currency_code,
    ($2::uuid IS NOT NULL AND c.id=$2 OR $2::uuid IS NULL AND lower(btrim(c.email))=$3) AS owned,
    o.metadata->'quoteSnapshot' AS snapshot,o.metadata->'catalogAdmissionSubmit' AS submit,r.request_fingerprint AS fingerprint,
    purchase.selection_channel,
    EXISTS (SELECT 1 FROM public.commerce_settlement_intents i WHERE i.order_id=o.id
      AND i.channel_key=coalesce(purchase.selection_channel,$4)
      AND (coalesce(purchase.selection_channel,'sandbox')='sandbox'
        OR public.payment_provider_attempt_read(i.id,NULL) IS NOT NULL)) AS completed
    FROM public.commerce_order_draft_receipts r JOIN public.commerce_orders o ON o.id=r.order_id
    CROSS JOIN LATERAL (SELECT CASE
      WHEN o.metadata#>'{quoteSnapshot,quote,context,purchaseSelection}' IS NULL THEN NULL
      WHEN o.metadata#>>'{quoteSnapshot,quote,context,paymentChannel}'='offline_card' THEN 'card_gateway'
      WHEN o.metadata#>'{quoteSnapshot,quote,context,paymentScope}' IS NOT NULL
        THEN o.metadata#>>'{quoteSnapshot,quote,context,paymentScope,channelKey}'
      ELSE 'sandbox' END AS selection_channel) purchase
    LEFT JOIN public.clients c ON c.id=o.client_id WHERE r.idempotency_key=$1`, [key, clientId, email, channelKey])).rows[0];
}

function legacyReviewEvidence(snapshot: QuoteSnapshot) {
  const context = snapshot.quote.context as Record<string, unknown> | undefined;
  const priceFacts = snapshot.quote.lines.map(line => {
    if (!line.catalogFacts) return { sku: line.sku };
    const { atTime: _time, ...facts } = line.catalogFacts;
    return facts;
  });
  return { identityComparison: 'unavailable',
    priceEvidenceRef: `price.v1:${checkoutDigest(['price.v1', priceFacts])}`,
    policyEvidenceRef: `policy.v1:${checkoutDigest(['policy.v1', context?.pricingPolicy ?? { applicability: 'not_applicable' }])}` };
}

type BuyerHandoff = { kind: 'client-confirmed'; clientSecret: string; attemptRef: string } | { kind: 'redirect'; url: string; attemptRef: string };
/** `live`: the attempt can still take the buyer's payment, or its result has not arrived yet. */
interface OpenPayment { attemptRef: string; live: boolean; handoff?: BuyerHandoff }

/** The provider's next payment step as the buyer's page may receive it. A provider address passes only over `https:` and
 * without user info. It is never stored, and a refused one is never logged. */
function buyerHandoff(handoff: PaymentMethodHandoff | undefined, attemptRef: string): BuyerHandoff | undefined {
  if (handoff?.kind === 'client-confirmed') {
    return typeof handoff.payload === 'string' && handoff.payload.length > 0
      ? { kind: 'client-confirmed', clientSecret: handoff.payload, attemptRef } : undefined;
  }
  if (handoff?.kind !== 'redirect') return undefined;
  const url = buyerPaymentAddress(handoff.url);
  if (url) return { kind: 'redirect', url, attemptRef };
  console.warn('checkout.handoff_refused');
  return undefined;
}

const liveIntentStatuses = ['created', 'requires_action', 'processing'];
// `created`: the call to the provider began and its answer was lost.
const liveAttemptStatuses = ['created', 'sent_to_provider', 'requires_action', 'processing'];

/**
 * The payment step of the caller's unpaid order: the client secret or the address of the order's one provider
 * attempt, read back from the provider and never stored. A live attempt is handed back as it is.
 * After a recorded decline the provider still takes another card on that same attempt, as the
 * checkout page already allows in place, so a reload or resume gets the same attempt back. No
 * second provider attempt is opened, so a buyer can never pay twice. Nothing is offered once a
 * capture on the intent would not pay the order: a closed or expired order, or a cancelled intent.
 */
export async function readActiveCardHandoff(...input: Parameters<typeof readOpenPayment>): Promise<BuyerHandoff | undefined> {
  return (await readOpenPayment(...input))?.handoff;
}

/** The same attempt also when the provider names no step, so a page can wait for its result. */
async function readOpenPayment(
  db: Pick<PoolClient, 'query'>,
  paymentRail: PostgresProviderPaymentRail | undefined,
  orderId: string,
  clientId: string,
  amountMinor: number,
  currency: string,
  existingIntentId?: string,
  intentChannelKey?: string,
): Promise<OpenPayment | undefined> {
  if (!paymentRail) return undefined;
  let open: OpenPayment | undefined;
  try {
    let intentId = existingIntentId;
    if (!intentId) {
      const { rows } = await db.query<{ id: string }>(
        'SELECT id FROM public.commerce_settlement_intents WHERE order_id = $1::uuid AND channel_key = $2 ORDER BY created_at DESC LIMIT 1',
        [orderId, intentChannelKey ?? paymentRail.provider],
      );
      intentId = rows[0]?.id;
    }
    if (!intentId) return undefined;
    const priorAttempt = await paymentRail.readAttempt(intentId);
    const declined = priorAttempt?.intentStatus === 'failed' && priorAttempt.paymentAttempt.status === 'failed';
    if (
      !priorAttempt
      || priorAttempt.captureReviewRequired
      || !sameUuid(priorAttempt.orderId, orderId)
      || priorAttempt.settlementStatus === 'settled' || priorAttempt.settlementStatus === 'cancelled'
      || !sameUuid(priorAttempt.requestPayload.clientId, clientId)
      || !(declined || (liveIntentStatuses.includes(priorAttempt.intentStatus)
        && liveAttemptStatuses.includes(priorAttempt.paymentAttempt.status)))
      || priorAttempt.responsePayload.dispatchKind === 'notDispatched'
    ) {
      return undefined;
    }
    // The platform's own answer to "would a capture on this intent be held instead of paying the order".
    const { rows: [state] } = await db.query<{ review: boolean }>(
      'SELECT public.payment_provider_capture_requires_review($1::uuid) AS review', [intentId]);
    if (state?.review !== false) return undefined;
    open = { attemptRef: priorAttempt.paymentAttempt.id, live: !declined };
    const { capabilities, readbackPort } = paymentRail.adapter, { providerAttemptId } = priorAttempt.paymentAttempt;
    // Without the provider's payment id, or a way to read it, only the signed result can tell what became of this attempt.
    if (!providerAttemptId || capabilities.readback !== 'supported' || !readbackPort) return open;
    const identity = { provider: paymentRail.provider, providerPaymentRef: providerAttemptId, intentRef: intentId, attemptRef: priorAttempt.paymentAttempt.id };
    const observed = await readbackPort.readPayment({
      identity: { ...identity },
      expectedMoney: { amountMinor, currency },
      purpose: 'active_checkout',
    });
    // A declined payment that the buyer can try again reads back as failed with its handoff; nothing else does.
    if (
      (observed.kind === 'pending' || (declined && observed.kind === 'failed'))
      // A page of another payment would take this buyer's money for another order.
      && (Object.keys(identity) as (keyof typeof identity)[]).every(name => observed.identity[name] === identity[name])
      && observed.observedMoney.amountMinor === amountMinor
      && observed.observedMoney.currency === currency
    ) {
      const handoff = buyerHandoff(observed.handoff, open.attemptRef);
      if (handoff) open.handoff = handoff;
    }
    return open;
  } catch {
    return open;
  }
}

/** Existing request admission precedes each action; ownership is derived here. */
export function composePurchaseCapabilities(db: Pool, contacts: PostgresContactClientRegistrar, checkRateLimit: CheckoutRateLimit | undefined, recovery: PurchaseRecovery, quoteOptions: { onQuoteDiagnostic?: QuoteDiagnosticSink; predecessors?: AcquisitionPredecessors; keyring?: PromotionAcceptanceKeyring; renewal?: AcquisitionRenewalBinding; exclusiveTax?: UsExclusiveQuoteBindings; channelKey?: string; paymentRail?: PostgresProviderPaymentRail; sandboxWrites?: boolean; offlineMixedCard?: boolean; bindContact?(session: PoolClient): PostgresContactClientRegistrar } = {}): ApplicationBindings['actions'] {
  let attemptBindings: ReturnType<typeof createCheckoutAttemptBindings> | undefined;
  const channelKey = quoteOptions.channelKey ?? quoteOptions.paymentRail?.provider ?? 'sandbox';
  const paymentRail = quoteOptions.paymentRail;
  const offlineCard = quoteOptions.offlineMixedCard === true && channelKey === offlineCardProvider
    && paymentRail?.provider === channelKey && paymentRail.mode === 'test'
    && paymentRail.adapter.capabilities.unattended === 'supported' && paymentRail.adapter.capabilities.readback === 'supported';
  const stripeReady = (config: ActionContext['config'], context: Record<string, unknown> = {
    paymentChannel: channelKey, paymentScope: mixedPaymentScope(config),
  }) => channelKey === referenceCardProvider && paymentRail?.provider === channelKey && paymentRail.mode === 'test'
    && matchesMixedPaymentScope(context, config, paymentRail.adapter);
  type Receipt = { selection_channel: SelectionChannel; snapshot: QuoteSnapshot };
  const matchesReceipt = (order: Receipt, config: ActionContext['config']) => {
    const channel = order.selection_channel;
    if (channel === referenceCardProvider) return stripeReady(config, { ...order.snapshot.quote.context });
    return channel === offlineCardProvider ? offlineCard : !channel || quoteOptions.sandboxWrites;
  };
  /** The method family the checkout page can show for the mounted rail; null when it has none for this purchase. */
  const methodFamily = (mode: 'one_time' | 'subscription') => {
    if (!paymentRail) return undefined;
    const { captureFlows, readback } = paymentRail.adapter.capabilities;
    // The provider's address is never stored. Without a readback a buyer who reloads could not get back to the payment.
    if (readback !== 'supported' && captureFlows.some(flow => flow.handoff === 'redirect')) return null;
    return selectCheckoutMethodFamily(paymentRail.adapter.capabilities, mode === 'subscription' ? 'subscription_cycle' : 'one_time');
  };
  const receiptRail = (order: Receipt, config: ActionContext['config']) =>
    order.selection_channel === 'sandbox' || !matchesReceipt(order, config) ? undefined : paymentRail;
  const stripeInstalled = async (session: Pick<PoolClient, 'query'>) =>
    (await session.query("SELECT to_regprocedure('public.commerce_checkout_payment_scope_v1(uuid)') IS NOT NULL AS installed")).rows[0]?.installed === true;
  const predecessors = quoteOptions.predecessors ?? installedAcquisitionPredecessors();
  const renewal = quoteOptions.renewal ?? createAcquisitionRenewalBinding(db);
  const activation = createInitialPurchaseActivation(db, renewal);
  const quotes = createNativeQuoteService(db, predecessors, quoteOptions.keyring, quoteOptions.exclusiveTax);
  const checkoutHost = createPostgresNativeCheckoutHostPort(db);
  const subscriptionHost = createPostgresNativeCheckoutSubscriptionPort(db);
  const readOrder = async (id: unknown) => {
    if (!uuid(id)) return null;
    return checkoutHost.readOrder(id);
  };
  const token = (value: unknown): value is string =>
    operationTypes['checkout.read'].input.options[1].shape.token.safeParse(value, { jitless: true }).success;
  const requester = (context: ActionContext) => ({ headers: {}, ...(context.actor.requesterKey ? { requesterKey: context.actor.requesterKey } : {}) });
  /** Every repeat under an existing key is metered in the repeat bucket before it has any effect. */
  const admitRepeat = (session: PoolClient, context: ActionContext, key: string) => admitCheckoutReplay(
    checkRateLimit ?? createPostgresCheckoutRateLimit(session, context.config.purchase.attemptLimits), requester(context), key);
  /** A further continuation link for an unpaid order. Earlier links stay valid; no mail is sent. */
  async function continuationToken(executor: Pick<PoolClient, 'query'>, orderId: string):
    Promise<{ token: string; refusal?: undefined } | { token?: undefined; refusal: ReturnType<typeof refused> }> {
    try {
      const rawToken = generateCheckoutRecoveryToken();
      await recovery.tokens.issue({ orderId, rawToken, expiresAt: '' });
      return { token: rawToken };
    } catch {
      const { rows: [order] } = await executor.query<{ status: string; elapsed: boolean }>(`SELECT status,
        created_at + interval '24 hours' <= clock_timestamp() AS elapsed FROM public.commerce_orders WHERE id=$1`, [orderId]);
      return { refusal: refused(order?.status !== 'pending_payment' ? 'starter_checkout_not_payable'
        : order.elapsed ? 'starter_checkout_expired' : 'starter_purchase_unavailable') };
    }
  }
  const authorizedOrder = async (payload: Record<string, unknown>, context: ActionContext) => {
    if (context.actor.customerRef) {
      let orderId = payload.orderRef;
      if (payload.token !== undefined) {
        if (!token(payload.token)) return null;
        const verified = await recovery.tokens.validate(payload.token);
        if (!verified || (payload.orderRef !== undefined && !sameUuid(payload.orderRef, verified.orderId))
          || !await isInitialCheckoutOrder(db, verified.orderId)) return null;
        orderId = verified.orderId;
      }
      const order = await readOrder(orderId);
      return order && sameUuid(order.client_id, context.actor.customerRef)
        && await isInitialCheckoutOrder(db, order.id) ? order : null;
    }
    if (!token(payload.token)) return null;
    const verified = await recovery.tokens.validate(payload.token);
    if (!verified || (payload.orderRef !== undefined
      && (!uuid(payload.orderRef) || !sameUuid(payload.orderRef, verified.orderId)))) return null;
    const order = await readOrder(verified.orderId);
    return order?.status === 'pending_payment' && sameUuid(order.client_id, verified.clientId)
      && await isInitialCheckoutOrder(db, order.id) ? order : null;
  };
  const address = (payload: Record<string, unknown>, country: string) => ({
    recipientName: `${payload.firstName} ${payload.lastName}`, line1: String(payload.line1),
    ...(payload.line2 ? { line2: String(payload.line2) } : {}), city: String(payload.city),
    postalCode: String(payload.postalCode), country, contactPhone: String(payload.phone),
  });
  const actions: ApplicationBindings['actions'] = {};
  const offerValidateBuckets = new Map<string, { count: number; resetAt: number }>();
  const admitOfferValidate = (context: ActionContext): boolean => {
    const now = Date.now(), windowMs = context.config.purchase.attemptLimits.windowMs;
    const isTaxExclusive = context.config.purchase.taxBasis === 'tax_exclusive' || Boolean(context.config.purchase.taxExclusive);
    const maxRequests = isTaxExclusive
      ? Math.max(context.config.purchase.attemptLimits.maxPerRequester * 4, 60)
      : Math.max(context.config.purchase.attemptLimits.maxPerRequester * 40, 1200);
    const maxEntries = Math.max(context.config.purchase.attemptLimits.maxEntries, 256);
    const key = context.actor.requesterKey ?? context.actor.customerRef ?? 'anonymous';
    const current = offerValidateBuckets.get(key);
    if (current && current.resetAt > now) {
      if (current.count >= maxRequests) return false;
      current.count += 1;
      offerValidateBuckets.delete(key);
      offerValidateBuckets.set(key, current);
      return true;
    }
    if (current) offerValidateBuckets.delete(key);
    for (const [bucketKey, bucket] of offerValidateBuckets) {
      if (bucket.resetAt <= now || offerValidateBuckets.size >= maxEntries) offerValidateBuckets.delete(bucketKey);
      else break;
    }
    offerValidateBuckets.set(key, { count: 1, resetAt: now + windowMs });
    return true;
  };
  const report = (stage: Parameters<typeof quoteDiagnostic>[1], error: unknown) => {
    try {
      if (quoteOptions.onQuoteDiagnostic) void Promise.resolve(quoteOptions.onQuoteDiagnostic(quoteDiagnostic(error, stage))).catch(() => undefined);
    } catch { /* Diagnostics cannot change a buyer response or interrupt compensation. */ }
  };
  actions['offer.validate'] = async (payload, context) => {
    if (!admitOfferValidate(context)) return refused('starter_attempt_limited');
    try {
      const parsed = parseCheckoutCart(context.config.id, payload.cart);
      if (parsed.ok && methodFamily(parsed.cart.mode) === null) return refused('purchase_mode_unavailable');
      if (parsed.ok && parsed.cart.mode === 'subscription' && context.config.purchase.deliveryAlignment === 'auto_align'
        && !await automaticAlignmentEnabled(db)) return refused('purchase_mode_unavailable');
      if (parsed.ok && parsed.selection && context.config.purchase.taxExclusive?.channelKey === referenceCardProvider
        && (!stripeReady(context.config) || !quoteOptions.keyring || !quoteOptions.exclusiveTax || !await stripeInstalled(db))) {
        return refused('purchase_mode_unavailable');
      }
      const quote = quotes.public(await quotes.quote(payload, context));
      return success(payload.checkoutScope === true ? { ...quote, checkoutScope: checkoutScope(context) } : quote);
    } catch (error) { report('offer', error); return refused(quoteFailure(error)); }
  };
  actions['checkout.create'] = async (payload, context) => {
    const started = performance.now();
    const received = context.receivedAt ?? started;
    let draftSession: PoolClient | undefined;
    let key: string | undefined;
    let draftTransaction = false;
    async function releaseDraftSession() {
      const session = draftSession;
      draftSession = undefined;
      if (!session) return;
      try {
        if (draftTransaction) await session.query('ROLLBACK');
        if (key) await session.query('SELECT pg_advisory_unlock(hashtextextended($1,0))', [key]);
        session.release();
      } catch { session.release(true); }
    }
    try {
    if (!only(payload, ['email', 'cart', 'configuration', 'country', 'subdivisionCode', 'termsRevision', 'termsAccepted', 'disclosureVersion', 'renderedDisclosure', 'firstName', 'lastName', 'phone', 'line1', 'line2', 'city', 'postalCode', 'acquisitionCapability', 'quoteAcceptance', 'expectedTotal', 'promoCodes']))
      return unsupportedSelection(payload) ?? refused('starter_input_invalid');
    if (!['firstName', 'lastName', 'phone', 'line1', 'city', 'postalCode'].every(key => text(payload[key], key === 'postalCode' ? context.config.purchase.inputLimits.postalCode
        : key === 'phone' ? context.config.purchase.inputLimits.phone
          : ['firstName', 'lastName'].includes(key) ? context.config.purchase.inputLimits.name : context.config.purchase.inputLimits.text))
      || (payload.line2 !== undefined && (typeof payload.line2 !== 'string' || payload.line2.length > context.config.purchase.inputLimits.text))
      || payload.configuration !== context.config.id || typeof payload.country !== 'string' || !/^[A-Z]{2}$/.test(payload.country)
      || !validateSubdivisionCode(payload.country, payload.subdivisionCode).ok) return refused('starter_input_invalid');
    if (context.checkoutScope !== undefined && context.checkoutScope !== checkoutScope(context)) return refused('starter_checkout_review_session_changed');
    const offer = parseCheckoutCart(context.config.id, payload.cart);
    if (!offer.ok) return refused(offer.issues[0]!.code);
    if (!isConfiguredLocale(payload.locale, context.config.market)) return refused('starter_input_invalid');
    const email = context.actor.customerRef
      ? await checkoutHost.readClientEmail({ clientId: context.actor.customerRef, principalId: context.actor.principalRef! })
      : typeof payload.email === 'string' ? payload.email.trim().toLowerCase() : '';
    if (!text(email, context.config.purchase.inputLimits.email) || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return refused('starter_email_invalid');
    key = command(context, 'checkout');
    draftSession = await db.connect();
    await draftSession.query('SELECT pg_advisory_lock(hashtextextended($1,0))', [key]);
    const boundQuotes = createNativeQuoteService(draftSession, predecessors, quoteOptions.keyring, quoteOptions.exclusiveTax);
    const priorOrder = await readOwnedDraft(draftSession, key, context.actor.customerRef, email, channelKey);
    // A late fresh create could otherwise follow a caller that has already moved on.
    if (!priorOrder && performance.now() - received > checkoutLateCreateMs) return refused('starter_checkout_request_stale');
    const heldSession = draftSession, heldKey = key;
    // A changed payload under a continuable key is metered, never applied, and named by the order's state.
    const changed = async (order: { status: string }) => !await admitRepeat(heldSession, context, heldKey)
      ? refused('starter_attempt_limited') : refused(order.status === 'pending_payment' ? 'starter_checkout_changed'
        : paidStatuses.includes(order.status) ? 'starter_checkout_paid' : 'starter_checkout_not_payable');
    if (priorOrder && !priorOrder.owned) {
      if (continuable(context.commandKey)) return await changed(priorOrder);
      return refused(attemptBindings?.conflicts(context.commandKey, email, context.actor.requesterKey)
        ? 'starter_attempt_limited' : 'starter_command_conflict');
    }
    // A mixed cart also has subscription summary mode. A retained draft keeps its original admission.
    const requireAlignment = !priorOrder && offer.cart.mode === 'subscription' && context.config.purchase.deliveryAlignment === 'auto_align';
    const prior = priorOrder?.snapshot;
    const offerContext = checkoutOfferContext(offer.cart.mode);
    let observed;
    let expectedTotal: ExpectedTotal | undefined;
    let validatedDisclosure: ValidatedSubscriptionDisclosure | undefined;
    try {
      if (priorOrder) {
        // Historical drafts carry the original starter request binding and the
        // native fingerprint. A stamped draft requires its exact submit digest.
        if (!prior) return refused('starter_command_conflict');
        if (priorOrder.submit === null) {
          if (payload.termsAccepted !== true || (offer.cart.mode === 'subscription'
            && payload.acquisitionCapability !== undefined && payload.acquisitionCapability !== ACQUISITION_TERMS_CAPABILITY)) {
            return refused('starter_command_conflict');
          }
          observed = await boundQuotes.quote(payload, context, prior);
        }
        // A repeat admits nothing and never re-prices, so the stored acceptance stands for the same terms.
        // A different acceptance counts as the same intent only if it verifies against the stored snapshot.
        let acceptanceDigest: string | null | undefined;
        const stored = isRecord(priorOrder.submit) ? priorOrder.submit : undefined;
        if (stored && (typeof stored.acceptanceTokenDigest === 'string' || stored.acceptanceTokenDigest === null)) {
          acceptanceDigest = stored.acceptanceTokenDigest;
          const presented = typeof payload.quoteAcceptance === 'string' ? checkoutDigest(payload.quoteAcceptance) : null;
          if (presented !== acceptanceDigest) {
            try { boundQuotes.verify(await boundQuotes.quote(payload, context, prior), payload); }
            catch { acceptanceDigest = presented; }
          }
        }
        const { submitDigest } = originalSubmit(payload, context, priorOrder.client_id, key, email, acceptanceDigest);
        if (stored && continuable(context.commandKey) && submitDigest !== stored.submitDigest) return await changed(priorOrder);
        await draftSession.query('SELECT public.catalog_admission_replay_order_draft($1,$2,$3,$4)',
          [key, priorOrder.client_id, checkoutLane, priorOrder.submit === null ? priorOrder.fingerprint : submitDigest]);
        // A retained receipt survives a host change. Only its original channel may finish opening payment.
        if (!priorOrder.completed && !matchesReceipt(priorOrder, context.config)) return refused('purchase_mode_unavailable');
      } else {
        if (requireAlignment && !await automaticAlignmentEnabled(draftSession)) return refused('purchase_mode_unavailable');
        if (offer.selection) {
          if (selectionPaymentRestriction(context.config, quoteOptions.sandboxWrites)) return refused('purchase_mode_unavailable');
          if (context.config.purchase.taxBasis === 'tax_exclusive') {
            if (!quoteOptions.keyring || !quoteOptions.exclusiveTax
              || declaredMixedChannel(context.config) !== channelKey) return refused('purchase_mode_unavailable');
            if (channelKey === referenceCardProvider) {
              if (!stripeReady(context.config) || !await stripeInstalled(draftSession)) return refused('purchase_mode_unavailable');
            } else {
              if (!offlineCard || !quoteOptions.exclusiveTax.offline) return refused('purchase_mode_unavailable');
              const { rows: [schema] } = await draftSession.query(
                "SELECT to_regprocedure('public.commerce_checkout_us_mixed_v1(jsonb,uuid)') IS NOT NULL AS installed");
              if (!schema?.installed) return refused('purchase_mode_unavailable');
            }
          }
        }
        const unsupported = unsupportedSelection(payload);
        if (unsupported) return unsupported;
        if (offer.cart.mode === 'subscription' && payload.acquisitionCapability !== ACQUISITION_TERMS_CAPABILITY) return refused('acquisition_terms_capability_required');
        // Fresh orders only. Saving a card requires an adapter that can charge it on renewal.
        if (offer.cart.mode === 'subscription' && paymentRail
          && (paymentRail.adapter.capabilities.unattended !== 'supported' || paymentRail.provider !== channelKey)) {
          return refused('purchase_mode_unavailable');
        }
        if (methodFamily(offer.cart.mode) === null) return refused('purchase_mode_unavailable');
        if (payload.termsAccepted !== true) return refused('starter_terms_required');
        if (offer.cart.mode === 'subscription') {
          if (context.config.purchase.taxBasis === 'tax_exclusive') {
            assertGovernedSubscriptionOffer({
              pricingMode: 'net_fixed',
              cadenceDays: offer.cart.cadenceDays ?? 0,
              hasAcquisitionTerms: Boolean(context.config.quote.acquisition.enabled),
              delivery2DiscountBps: context.config.quote.acquisition.enabled ? context.config.quote.acquisition.delivery2DiscountBps : 0,
            });
            validatedDisclosure = assertSubscriptionDisclosure({
              disclosureVersion: payload.disclosureVersion,
              renderedDisclosure: payload.renderedDisclosure,
            });
          } else if (payload.disclosureVersion !== undefined || payload.renderedDisclosure !== undefined) {
            validatedDisclosure = assertSubscriptionDisclosure({
              disclosureVersion: payload.disclosureVersion,
              renderedDisclosure: payload.renderedDisclosure,
            });
          }
        }
        const reviewedTotal = operationTypes['checkout.create'].input.shape.expectedTotal.safeParse(payload.expectedTotal, { jitless: true });
        if (!reviewedTotal.success) return refused('starter_expected_total_required');
        expectedTotal = reviewedTotal.data;
        if (context.resolveCheckoutCatalogue) {
          // Reuse the locked connection. Each catalogue page starts its own read-only snapshot.
          const result = await context.resolveCheckoutCatalogue(context.config, { async run(work) {
            await heldSession.query('BEGIN');
            draftTransaction = true;
            const value = await work(heldSession);
            await heldSession.query('COMMIT');
            draftTransaction = false;
            return value;
          } });
          if (!result.ok) return result;
          context = { ...context, config: bindCatalogueOffers(context.config, result.value.products),
            recurringRevisions: result.recurringRevisions, quoteProducts: result.value.products };
        }
      }
      // The intent is opened after destination, stock hold and provisional activation.
      // Only a completed checkout can bypass resuming those installation-bound steps.
      if (prior && priorOrder?.completed === true) {
        const admitted = await admitRepeat(draftSession, context, key);
        if (!(priorOrder.status === 'pending_payment' || paidStatuses.includes(priorOrder.status)) || !await isInitialCheckoutOrder(draftSession,priorOrder.id)) return refused('starter_checkout_not_payable');
        // A limited repeat still learns that its order exists, without a new link.
        if (!admitted || priorOrder.status !== 'pending_payment') return { ...await checkoutStatus(present(priorOrder), draftSession), replayed: true };
        await releaseDraftSession();
        if (await closeInterruptedPayment(key, priorOrder.id)) return refused('starter_purchase_unavailable');
        const issued = await continuationToken(db, priorOrder.id);
        if (issued.refusal) return issued.refusal;
        const paymentHandoff = await readActiveCardHandoff(
          db,
          receiptRail(priorOrder, context.config),
          priorOrder.id,
          priorOrder.client_id,
          Number(priorOrder.total_amount_minor),
          priorOrder.currency_code,
          undefined,
          channelKey,
        );
        return {
          ...success({
            ...present(priorOrder),
            token: issued.token,
            ...(paymentHandoff ? { paymentHandoff } : {}),
          }),
          replayed: true,
        };
      }
      observed ??= await boundQuotes.quote(payload, context, prior, undefined, offerContext, { requireDestination: true });
      if (!prior && payload.termsRevision !== context.config.legal.revision) return refused('starter_terms_required');
      if (!prior && payload.country !== context.config.market.country) return refused('starter_input_invalid');
      if (expectedTotal) {
        boundQuotes.verify(observed, payload);
        const total = observed.snapshot.quote.totalGross;
        if (!matchesExpectedTotal(expectedTotal, total)) {
          report('draft_review', new Error('starter_quote_price_changed'));
          return refused('starter_quote_price_changed');
        }
      }
      if (!prior && offer.cart.mode === 'subscription') {
        if (!observed.projection.renewalSchedule) return refused('starter_quote_refresh_required');
        const locales: readonly Locale[] = typeof payload.locale === 'string' && isConfiguredLocale(payload.locale, context.config.market)
          ? [payload.locale] : context.config.market.locales;
        const allowedDisclosures = new Set<string>();
        let expectedVersion: string | undefined;
        for (const loc of locales) {
          const intl = new Intl.NumberFormat(loc, { style: 'currency', currency: observed.projection.currency });
          const digits = intl.resolvedOptions().maximumFractionDigits ?? 2;
          const formatters: Array<(minor: number) => string> = [
            minor => intl.format(minor / 10 ** digits),
            ...(observed.projection.currency === 'USD' ? [(minor: number) => `$${(minor / 100).toFixed(2)}`] : []),
          ];
          const cancelPaths = new Set([`${routes.account[loc]}#subscriptions`, '/account#subscriptions']);
          for (const money of formatters) {
            for (const cancelPath of cancelPaths) {
              const built = buildRoscaDisclosure({
                quote: observed.projection, locale: loc, legalRevision: context.config.legal.revision, money, cancelPath,
              });
              expectedVersion ??= built.disclosureVersion;
              allowedDisclosures.add(built.renderedDisclosure);
            }
          }
        }
        validatedDisclosure = assertSubscriptionDisclosure({
          disclosureVersion: payload.disclosureVersion,
          renderedDisclosure: payload.renderedDisclosure,
          expectedVersion,
          allowedDisclosures: [...allowedDisclosures],
        });
      }
      if (observed.terms) renewal.assertAvailable(observed.snapshot);
    } catch (error) {
      report('draft_review', error);
      const reason = catalogAdmissionRefusal(error);
      if (reason) return refused(reason);
      // Under a continuable key an invalidated draft is a closed order, as for checkout.continuation.
      if (error instanceof Error && error.message === 'commerce_order_draft_expired') {
        return refused(continuable(context.commandKey) ? 'starter_checkout_not_payable' : error.message);
      }
      if (isRecord(error) && (error.code === '23505' || error.message === 'starter_command_conflict')) return refused('starter_command_conflict');
      return refused(quoteFailure(error));
    }
    const attemptLimit = checkRateLimit ?? createPostgresCheckoutRateLimit(draftSession, context.config.purchase.attemptLimits);
    if (!await admitCheckoutAttempt(attemptLimit,
      { headers: {}, ...(context.actor.requesterKey ? { requesterKey: context.actor.requesterKey } : {}) },
      // The derived key: a replaced quota callback never receives the header value.
      { idempotencyKey: key, contact: { email } }, 0)) return refused('starter_attempt_limited');
    attemptBindings ??= createCheckoutAttemptBindings(context.config.purchase.attemptLimits);
    const attempt = attemptBindings.bind(context.commandKey, email, context.actor.requesterKey);
    if (!attempt) return refused('starter_attempt_limited');
    const session = draftSession;
    const authorizedClient = priorOrder?.client_id ?? context.actor.customerRef;
    if (!priorOrder && quoteOptions.bindContact) {
      await session.query('BEGIN ISOLATION LEVEL READ COMMITTED');
      draftTransaction = true;
    }
    const registrar = quoteOptions.bindContact?.(session) ?? contacts;
    const contact = await (authorizedClient
      ? Promise.resolve({ ok: true as const, clientId: authorizedClient })
      : registrar.ensureContactClient({ email, ...context.config.purchase.contact,
        profileDefaults: { firstName: String(payload.firstName), lastName: String(payload.lastName),
          phone: String(payload.phone), country: context.config.market.country },
        // The derived key: the header value can address an unpaid order and is never stored.
        journey: { idempotencyKey: key, locale: payload.locale, mode: offer.cart.mode } }));
    if (!contact.ok) return refused('starter_purchase_unavailable');
    const quoteSnapshot = observed.snapshot;
    const recurringPins = 'recurringPins' in observed ? observed.recurringPins : undefined;
    if (validatedDisclosure && !priorOrder) {
      const pricingMode = context.config.purchase.taxBasis === 'tax_exclusive' ? 'net_fixed' as const : 'gross_fixed' as const;
      quoteSnapshot.quote.context = {
        ...(quoteSnapshot.quote.context ?? {}),
        renewalScheduleRevision: observed.projection.renewalSchedule!.revision,
        renewalLegalRevision: context.config.legal.revision.trim() || 'v1',
        termsDisclosure: {
          disclosureVersion: validatedDisclosure.disclosureVersion,
          renderedDisclosure: validatedDisclosure.renderedDisclosure,
          pricingMode,
          acceptedAt: new Date().toISOString(),
        },
      } as NonNullable<typeof quoteSnapshot.quote.context>;
    }
    const quote = observed.projection;
    const shipping = address(payload, context.config.market.country);
    const submit = originalSubmit(payload, context, contact.clientId, key, email);
    // Bind the verified review to this submission before the native writer freezes
    // the same context in the quote, draft, receipt and creation event.
    if (!priorOrder && expectedTotal && offer.selection && offer.cart.mode === 'one_time'
      && isInclusiveQuoteSnapshot(quoteSnapshot) && quoteSnapshot.quote.context && submit.acceptanceTokenDigest) {
      const selectionFacts = Object.fromEntries(Object.entries(quoteSnapshot.quote.context)
        .filter(([key]) => ['purchaseSelection', 'bundleSelection', 'bundleAllocations'].includes(key)));
      const selectionAcceptanceDigest = checkoutDigest(['selection-acceptance.v1', submit, selectionFacts]);
      const reviewed = { ...quoteSnapshot.quote.context, selectionAcceptanceDigest };
      quoteSnapshot.quote.context = reviewed;
    }
    // A reviewed discount code without a purchase selection needs its own record of that review.
    if (!priorOrder && expectedTotal && !offer.selection && offer.cart.mode === 'one_time'
      && 'expectedOneTimePromotion' in observed && observed.expectedOneTimePromotion && observed.request.promoCodes.length === 1
      && isInclusiveQuoteSnapshot(quoteSnapshot) && quoteSnapshot.quote.context && submit.acceptanceTokenDigest) {
      const promotionAcceptanceDigest = checkoutDigest(['promotion-acceptance.v1', submit, quoteSnapshot.quote.context]);
      const reviewed = { ...quoteSnapshot.quote.context, promotionAcceptanceDigest };
      quoteSnapshot.quote.context = reviewed;
    }
    // A plain subscription has no promotion token. Bind its reviewed agreement
    // to the original request, leaving previously frozen orders untouched.
    if (!priorOrder && expectedTotal && validatedDisclosure && !offer.selection && !observed.terms
      && isInclusiveQuoteSnapshot(quoteSnapshot) && quoteSnapshot.quote.context
      && !quoteSnapshot.quote.discounts.length && submit.acceptanceTokenDigest === null) {
      const subscriptionAcceptanceDigest = checkoutDigest(['subscription-acceptance.v1', submit, quoteSnapshot.quote.context]);
      const reviewed = { ...quoteSnapshot.quote.context, subscriptionAcceptanceDigest };
      quoteSnapshot.quote.context = reviewed;
    }
    // Keep the original purchase writer and attach private submit evidence
    // before its COMMIT on the session holding the request key.
    const drafts = predecessors.checkout({ async connect() {
      return { async query(statement, values) {
        if (statement === 'BEGIN ISOLATION LEVEL READ COMMITTED' && draftTransaction) return { rows: [] };
        if (statement === 'COMMIT') {
          if (recurringPins) await assertRecurringRevisions(session, context.config, recurringPins);
          await session.query('SELECT public.catalog_admission_attach_legacy_submit($1,$2,$3)',
            [key, contact.clientId, { ...submit, legacyReviewEvidence: legacyReviewEvidence(quoteSnapshot) }]);
          if (requireAlignment) {
            // Share the row with other checkouts, but serialize the operator's UPDATE through this draft's COMMIT.
            const { rows } = await session.query('SELECT mode FROM public.subscription_delivery_alignment_control WHERE singleton FOR SHARE');
            if (rows[0]?.mode !== 'auto_align') throw new DeliveryAlignmentUnavailable('purchase_mode_unavailable');
          }
        }
        return session.query(statement, values);
      }, release() {} };
    } }, { regionCode: context.config.market.country,
      ...('expectedOneTimePromotion' in observed && observed.expectedOneTimePromotion
        ? { expectedOneTimePromotion: observed.expectedOneTimePromotion } : {}),
      ...(!context.config.quote.acquisition.enabled ? { requireNoAcquisition: {
        promotionId: `demo-acquisition:${context.config.id}`,
        ...(context.config.quote.acquisition.retiredVersion ? { retiredVersion: context.config.quote.acquisition.retiredVersion } : {}),
      } } : {}),
      financialPolicy: createAcquisitionFinancialPolicy(), isAcquisitionDiscount: discount => discount.promotionId === `demo-acquisition:${context.config.id}` });
    let created: { id: string; fresh: boolean } | null = null;
    let writingStock = false;
    try {
      const createdDraft = priorOrder?.id
        ? null
        : isInclusiveQuoteSnapshot(quoteSnapshot)
          ? await drafts.createOrderDraft({ idempotencyKey: key, quoteSnapshot }, { clientId: contact.clientId })
          : drafts.createExclusiveOrderDraft
            ? await drafts.createExclusiveOrderDraft({ idempotencyKey: key, quoteSnapshot }, { clientId: contact.clientId })
            : (() => { throw new Error('starter_purchase_unavailable'); })();
      const orderId = priorOrder?.id ?? createdDraft!.orderDraft.orderId.slice(6);
      created = { id: orderId, fresh: !priorOrder };
      draftTransaction = false;
      // Keep the key lock through the independently committed local steps. A concurrent
      // submit must see the intent or a genuinely interrupted draft, never race the hold.
      const lockedCheckout = createPostgresNativeCheckoutHostPort(session);
      const current = await lockedCheckout.readOrder(orderId);
      if (!current || !await isInitialCheckoutOrder(session, current.id) || !(current.status === 'pending_payment' || paidStatuses.includes(current.status))) return refused('starter_checkout_not_payable');
      // Payment may settle while an interrupted draft is being resumed. Never reopen its intent.
      if (paidStatuses.includes(current.status)) return { ...await checkoutStatus(present(current), session), replayed: !created.fresh };
      const quoteContext = isRecord(quoteSnapshot.quote.context)
        ? (quoteSnapshot.quote.context as Record<string, unknown>)
        : undefined;
      const taxCalcId = typeof quoteContext?.taxCalculationId === 'string' && uuid(quoteContext.taxCalculationId)
        ? quoteContext.taxCalculationId
        : null;
      if (taxCalcId) {
        await recordPendingTaxTransaction(session, orderId, taxCalcId);
      }
      // Replayed registration compares the original immutable address before returning it.
      await createPostgresDestinationPort(session).registerOrder({ idempotencyKey: `${key}:destination`, orderId, address: shipping, now: new Date().toISOString() });
      const stock = createPostgresFulfillmentStockSyncPort(session, { sourceKey: source(context), readLocalInventoryStock: async () => [] });
      writingStock = true;
      for (const line of quote.lines) {
        const configuredQuantity = context.config.purchase.stock.quantities[line.sku];
        if (configuredQuantity === undefined) continue;
        await stock.recordProviderStockCurrent({ requestKey: `starter-stock:${line.sku}`, snapshot: {
          providerRef: context.config.purchase.stock.providerRef, collectedAt: context.config.purchase.stock.collectedAt, sourceRevision: null,
          revisionSource: 'collection', quantityKind: 'snapshot', skuRef: line.sku,
          totalQuantity: configuredQuantity, forSaleQuantity: configuredQuantity, reservedOrUnavailableQuantity: 0, syncRunId: context.config.purchase.stock.syncRunId,
        }, inventoryClass: 'sellable', lastSyncedAt: context.config.purchase.stock.collectedAt, staleAfter: context.config.purchase.stock.staleAfter });
      }
      writingStock = false;
      const items = await lockedCheckout.readOrderItems(orderId);
      const holdDeadline = new Date(current.created_at).getTime() + context.config.purchase.reservationMinutes * 60 * 1000;
      const held = await createPostgresPurchaseReservationPort(session).reserveOrderItems({ idempotencyKey: `${key}:hold`, orderId, stockSourceKey: source(context),
        items: items.map(item => ({ orderItemId: item.id, skuId: item.sku_id, quantity: item.quantity })),
        paymentStatus: 'created', expiresAt: new Date(holdDeadline).toISOString(), now: new Date().toISOString() });
      // Replaying an interrupted creation returns the original holds with their current states and deadline.
      if (Date.now() >= holdDeadline || held.reservations.length !== items.length
        || held.reservations.some(item => item.status !== 'reserved')) return refused('starter_checkout_not_payable');
      if (quote.mode === 'subscription') await createPostgresNativeCheckoutSubscriptionPort(session).declareProvisionalActivation({
        idempotencyKey: `${key}:declare`, orderId, cadenceDays: quote.cadenceDays!, now: new Date().toISOString() });
      let paymentHandoff: BuyerHandoff | undefined;
      if (paymentRail && current.status === 'pending_payment') {
        const scoped = quoteContext?.paymentChannel === referenceCardProvider && quoteContext.purchaseSelection;
        if (scoped && !stripeReady(context.config, quoteContext)) return refused('purchase_mode_unavailable');
        const paymentScope = scoped ? mixedPaymentScope(context.config) : undefined;
        const family = paymentScope ? 'card' : methodFamily(quote.mode);
        if (!family) return refused('purchase_mode_unavailable');
        const openedIntent = await paymentRail.controlFor(session).createIntent({
          idempotencyKey: `${key}:intent`,
          targetKind: 'one_time_order',
          orderId,
          amountMinor: quote.totalMinor,
          currency: quote.currency,
          channelKey,
          metadata: {},
          at: new Date().toISOString(),
        });
        await releaseDraftSession();
        const priorAttempt = await paymentRail.readAttempt(openedIntent.id);
        if (!priorAttempt) {
          const { execution, attempt } = await paymentRail.execute({
            attemptRef: `${key}:attempt`,
            intentRef: openedIntent.id,
            fingerprint: hash([orderId, openedIntent.id, quote.totalMinor, quote.currency, ...(paymentScope ? [paymentScope] : [])]),
            ...(paymentScope ? { paymentScope } : {}),
            providerIdempotencyKey: `${key}:attempt`,
            money: { amountMinor: quote.totalMinor, currency: quote.currency },
            mode: paymentRail.mode,
            purpose: 'initial',
            orderMode: quote.mode === 'subscription' ? 'subscription_cycle' : 'one_time',
            orderRef: orderId,
            clientId: contact.clientId,
            ...(quote.mode === 'subscription' ? { saveForFutureUse: true } : {}),
            methodSelection: { family },
          });
          if (execution.dispatch.kind === 'notDispatched') {
            await closeUnstartedPayment(paymentRail, key, orderId, openedIntent.id, execution.dispatch.evidence.reason.code);
            return refused('starter_purchase_unavailable');
          }
          paymentHandoff = buyerHandoff(execution.handoff, attempt.paymentAttemptId);
        } else {
          if (await closeInterruptedPayment(key, orderId)) return refused('starter_purchase_unavailable');
          paymentHandoff = await readActiveCardHandoff(
            db,
            paymentRail,
            orderId,
            current.client_id,
            quote.totalMinor,
            quote.currency,
            openedIntent.id,
            channelKey,
          );
        }
      } else {
        await lockedCheckout.openSettlementIntent({
          idempotencyKey: `${key}:intent`, orderId, channelKey, amountMinor: quote.totalMinor, currency: quote.currency, now: new Date().toISOString() });
        await releaseDraftSession();
      }
      let recoveryToken: string | undefined;
      if (created.fresh && current.status === 'pending_payment') {
        recoveryToken = generateCheckoutRecoveryToken();
        const tokenId = await recovery.tokens.issue({ orderId, rawToken: recoveryToken, expiresAt: '' });
        const expiresAt = recovery.tokens.readExpiry ? await recovery.tokens.readExpiry(tokenId) : null;
        if (!expiresAt) throw new Error('checkout_recovery_storage_failed');
        // The order and its payment intent are committed. A mailbox outage cannot compensate them.
        try {
          await recovery.deliver({ email, rawToken: recoveryToken, orderRef: orderId,
            expiresAt, context, locale: payload.locale, total: present(current).total });
        } catch { console.warn('checkout.mail_unavailable', orderId); }
      } else if (current.status === 'pending_payment') {
        // A repeat that completed an interrupted creation also gets a way to pay, never a mail.
        const issued = await continuationToken(db, orderId);
        if (issued.refusal) return issued.refusal;
        recoveryToken = issued.token;
      }
      return { ...success({
        ...present(current),
        ...(recoveryToken ? { token: recoveryToken } : {}),
        ...(paymentHandoff ? { paymentHandoff } : {}),
      }), replayed: !created.fresh };
    } catch (error) {
      // Never cancel the canonical order on a changed-input replay, or any error carrying
      // uncertain/in-flight provider dispatch; SQL abandonment compensation also refuses in-flight attempts.
      const reason = !writingStock && isRecord(error) ? error.reason ?? (isRecord(error.details) ? error.details.reason : undefined) : undefined;
      if (created?.fresh && reason !== 'provider_attempt_in_flight' && reason !== 'provider_dispatch_uncertain') {
        await createPostgresAbandonedCheckoutCompensationPort(draftSession ?? db).cancelAbandonedOrder({ idempotencyKey: `${key}:compensate`, orderId: created.id,
          reason: ['journey_consumed', 'checkout_journey_consumed'].includes(String(reason)) ? 'checkout_journey_consumed' : 'checkout_failed_before_dispatch' });
      }
      if (writingStock) return refused(error instanceof FulfillmentStockReplayConflictError ? 'starter_command_conflict' : 'starter_purchase_unavailable');
      report('checkout', error);
      return failure(error);
    }
    } catch (error) { report('checkout', error); return refused(quoteFailure(error)); }
    finally {
      await releaseDraftSession();
      await setTimeout(Math.max(0, context.config.purchase.responseFloorMs - (performance.now() - started)));
    }
  };
  actions['checkout.create'].readsCheckoutReceipt = true;
  /** The provider certainly received nothing. The attempt fails and its order closes together, so the stock is free and the
   * buyer can order again. */
  async function closeUnstartedPayment(rail: PostgresProviderPaymentRail, key: string, orderId: string, intentId: string, failureClass: PaymentFailureClass, held?: PoolClient) {
    const client = held ?? await db.connect();
    try {
      await client.query('BEGIN');
      await rail.controlFor(client).applyPaymentResult({ idempotencyKey: `${key}:attempt:result`, paymentIntentId: intentId, paymentEventId: null,
        resultStatus: 'failed', occurredAt: new Date().toISOString(), failureReason: 'payment_not_started', failureClass, failureClassDecidedBy: 'execution' });
      const { cancelled } = await createPostgresAbandonedCheckoutCompensationPort(client).cancelAbandonedOrder({
        idempotencyKey: `${key}:compensate`, orderId, reason: 'checkout_failed_before_dispatch' });
      if (!cancelled) throw new Error('checkout_compensation_refused');
      await client.query('COMMIT');
    } catch (error) { await client.query('ROLLBACK').catch(() => undefined); throw error; }
    finally { if (!held) client.release(); }
  }
  /** Finishes `closeUnstartedPayment` when the host stopped after the attempt was stored and before its order closed.
   * A caller that holds a connection passes it: waiting for a second one could exhaust the pool. */
  async function closeInterruptedPayment(key: string, orderId: string, held?: PoolClient): Promise<boolean> {
    if (!paymentRail) return false;
    const { rows: [open] } = await (held ?? db).query<{ id: string; attempt: { paymentAttempt: { id: string; status: string }; responsePayload: Record<string, unknown> } | null }>(
      `SELECT id, public.payment_provider_attempt_read(id,NULL) AS attempt FROM public.commerce_settlement_intents
        WHERE order_id=$1::uuid AND channel_key=$2 ORDER BY created_at DESC LIMIT 1`, [orderId, channelKey]);
    const notSent = open?.attempt?.responsePayload.openlupNotSent;
    if (!open?.attempt || !liveAttemptStatuses.includes(open.attempt.paymentAttempt.status) || !isRecord(notSent)
      || notSent.attemptId !== open.attempt.paymentAttempt.id) return false;
    await closeUnstartedPayment(paymentRail, key, orderId, open.id, notSent.code as PaymentFailureClass, held);
    return true;
  }
  /** Continue or abandon the order under a checkout key without re-sending its details.
   * A guest is authorised by the key value alone; a signed-in key is derived from the principal. */
  actions['checkout.continuation'] = async (payload, context) => {
    const started = performance.now();
    let session: PoolClient | undefined;
    let locked = false;
    const key = command(context, 'checkout');
    const release = async () => {
      const held = session;
      session = undefined;
      if (!held) return;
      try { if (locked) await held.query('SELECT pg_advisory_unlock(hashtextextended($1,0))', [key]); held.release(); }
      catch { held.release(true); }
    };
    try {
      if (!only(payload, ['action', 'checkoutScope']) || (payload.action !== 'resume' && payload.action !== 'abandon')
        || !isConfiguredLocale(payload.locale, context.config.market) || !continuable(context.commandKey)) return refused('starter_input_invalid');
      const scope = payload.checkoutScope === undefined ? undefined : checkoutScope(context);
      if (payload.checkoutScope !== scope) return refused('starter_checkout_session_changed');
      // Every decision runs on the session holding the key lock, so the answer agrees with a create holding it.
      session = await db.connect();
      await session.query('SELECT pg_advisory_lock(hashtextextended($1,0))', [key]);
      locked = true;
      return await continueCheckout(session, release, payload.action, key, context, scope);
    } catch (error) { return failure(error); }
    finally {
      await release();
      await setTimeout(Math.max(0, context.config.purchase.responseFloorMs - (performance.now() - started)));
    }
  };
  async function continueCheckout(session: PoolClient, release: () => Promise<void>, action: 'resume' | 'abandon', key: string, context: ActionContext, scope?: string) {
    const order = await readOwnedDraft(session, key, context.actor.customerRef, '', channelKey);
    // A scoped lookup can prove absence only when no draft exists under the key.
    if (scope !== undefined && order && context.actor.customerRef && !order.owned) return refused('starter_checkout_session_changed');
    // An unknown key is answered before metering: guessing a key needs no meter, fresh creates need the budget.
    if (!order || (context.actor.customerRef && !order.owned)) return action === 'resume'
      ? refused('starter_checkout_not_found')
      : success({ abandoned: false, ...(scope === undefined ? {} : { checkoutScope: scope }) });
    const admitted = await admitRepeat(session, context, key);
    if (!admitted && action === 'abandon') return refused('starter_attempt_limited');
    try {
      await session.query('SELECT public.catalog_admission_replay_order_draft($1,$2,$3,$4)', [key, order.client_id, checkoutLane,
        isRecord(order.submit) && typeof order.submit.submitDigest === 'string' ? order.submit.submitDigest : order.fingerprint]);
    } catch (error) {
      // An invalidated draft receipt is a closed order for this operation.
      if (error instanceof Error && error.message === 'commerce_order_draft_expired') return refused('starter_checkout_not_payable');
      if (isRecord(error) && error.code === '23505') return refused('starter_command_conflict');
      throw error;
    }
    const initial = await isInitialCheckoutOrder(session, order.id);
    if (initial && paidStatuses.includes(order.status)) return action === 'resume' ? { ...await checkoutStatus(present(order), session), replayed: true } : refused('starter_checkout_paid');
    const payable = initial && order.status === 'pending_payment';
    if (payable && await closeInterruptedPayment(key, order.id, session)) return action === 'resume'
      ? refused('starter_checkout_not_payable') : success({ abandoned: true, orderRef: order.id });
    if (action === 'resume') {
      if (!payable) return refused('starter_checkout_not_payable');
      if (!order.completed) return refused('starter_checkout_in_progress');
      if (!admitted) return { ...success(present(order)), replayed: true };
      const issued = await continuationToken(session, order.id);
      if (issued.refusal) return issued.refusal;
      // The answer is decided. A slow provider must not keep a connection that a signed payment result may need.
      await release();
      const paymentHandoff = await readActiveCardHandoff(
        db,
        hasOriginalCardReview(order.snapshot) ? receiptRail(order, context.config) : undefined,
        order.id,
        order.client_id,
        Number(order.total_amount_minor),
        order.currency_code,
        undefined,
        channelKey,
      );
      return {
        ...success({
          ...present(order),
          token: issued.token,
          ...(paymentHandoff ? { paymentHandoff, originalReviewAccepted: true } : {}),
        }),
        replayed: true,
      };
    }
    if (!payable) return success({ abandoned: false, orderRef: order.id, status: order.status });
    if (!order.completed) {
      const { rows: [age] } = await session.query<{ young: boolean }>(`SELECT created_at + $2 * interval '1 millisecond' > clock_timestamp()
        AS young FROM public.commerce_orders WHERE id=$1`, [order.id, checkoutIncompleteAbandonMs]);
      if (age?.young !== false) return refused('starter_checkout_in_progress');
    }
    // The expiry sweep's predicate, through its runtime entry: no provider attempt ever and no external reference.
    const { rows: [safety] } = await session.query<{ safe: boolean }>('SELECT public.commerce_checkout_abandonment_safe_runtime($1::uuid) AS safe', [order.id]);
    // A refused predicate and a port that cancels nothing share one answer, read from the order's current state.
    let cancelled = false;
    if (safety?.safe === true) {
      try {
        // A stalled incomplete creation is cancelled too: a later tail cannot hold stock on a cancelled order.
        cancelled = (await createPostgresAbandonedCheckoutCompensationPort(session).cancelAbandonedOrder({
          idempotencyKey: `${key}:start-over`, orderId: order.id, reason: 'checkout_started_over' })).cancelled;
      } catch (error) {
        // The order's subscription link changed while it was being cancelled: nothing moved, so repeating is safe.
        if (isRecord(error) && error.code === '55000') return refused('starter_purchase_unavailable');
        if (!isRecord(error) || !['22023', '23505'].includes(String(error.code))) throw error;
      }
    }
    if (cancelled) return success({ abandoned: true, orderRef: order.id });
    const { rows: [current] } = await session.query<{ status: string }>('SELECT status FROM public.commerce_orders WHERE id=$1', [order.id]);
    return refused(paidStatuses.includes(current?.status) ? 'starter_checkout_paid'
      : current?.status === 'pending_payment' ? 'starter_checkout_not_abandonable' : 'starter_checkout_not_payable');
  }
  // Only call after authorizing the order. Replays use the already locked connection. A paid order can still be waiting
  // for its reusable method, or for the saved agreement to finish attaching the renewal terms.
  async function checkoutStatus(order: { orderRef: string; status: string }, executor: Pick<PoolClient, 'query'> = db) {
    if (!paidStatuses.includes(order.status)) return success(order);
    return success({ ...order, ...await paidOrderState(executor, order.orderRef) });
  }
  /** Only a provider that sends the buyer away is asked on a read: the buyer comes back to a page that holds nothing else.
   * A card form stays with the checkout page, which reads its step under the purchase's key. */
  async function redirectStep(order: { id: string; client_id: string; status: string; total_amount_minor: string | number; currency_code: string }) {
    if (!paymentRail?.adapter.capabilities.captureFlows.some(flow => flow.handoff === 'redirect') || order.status !== 'pending_payment') return {};
    const open = await readOpenPayment(db, paymentRail, order.id, order.client_id, Number(order.total_amount_minor),
      order.currency_code, undefined, channelKey);
    if (open?.handoff?.kind === 'redirect') return { paymentHandoff: open.handoff };
    return open?.live ? { paymentPending: { attemptRef: open.attemptRef } } : {};
  }
  actions['checkout.read'] = async (payload, context) => {
    if (!only(payload, ['orderRef', 'token'])) return refused('starter_input_invalid');
    if (context.actor.customerRef && payload.token === undefined) {
      const order = await authorizedOrder(payload, context);
      return order ? checkoutStatus({ ...present(order), ...await redirectStep(order) }) : refused('starter_order_not_found');
    }
    if (!token(payload.token)) return refused('starter_recovery_unavailable');
    const inspected = await recovery.tokens.inspect(payload.token);
    if (!inspected || (payload.orderRef !== undefined
      && (!uuid(payload.orderRef) || !sameUuid(payload.orderRef, inspected.orderId)))) return refused('starter_recovery_unavailable');
    if (!await isInitialCheckoutOrder(db, inspected.orderId)) return refused('starter_recovery_unavailable');
    if (context.actor.customerRef && !sameUuid(inspected.clientId, context.actor.customerRef)) return refused('starter_order_not_found');
    if (inspected.tokenState === 'revoked') return refused('starter_recovery_unavailable');
    if (inspected.tokenState === 'expired') return refused('starter_recovery_expired');
    if (inspected.status === 'cancelled') return success({ status: 'cancelled', orderRef: inspected.orderId });
    if (inspected.tokenState === 'order_not_recoverable' && paidStatuses.includes(inspected.status)) return checkoutStatus({ status: 'paid', orderRef: inspected.orderId });
    if (inspected.status === 'expired' && inspected.tokenState !== 'revoked') return success({ status: 'expired', orderRef: inspected.orderId });
    if (inspected.tokenState !== 'active' || inspected.status !== 'pending_payment') return refused('starter_recovery_unavailable');
    const order = await authorizedOrder(payload, context);
    if (!order) {
      // Handle a concurrent webhook transition (pending_payment -> paid/cancelled/expired) between inspect() and authorizedOrder().
      const rechecked = await recovery.tokens.inspect(payload.token);
      if (rechecked && sameUuid(rechecked.orderId, inspected.orderId)
        && (payload.orderRef === undefined || (uuid(payload.orderRef) && sameUuid(payload.orderRef, rechecked.orderId)))
        && (!context.actor.customerRef || sameUuid(rechecked.clientId, context.actor.customerRef))) {
        if (rechecked.tokenState === 'revoked') return refused('starter_recovery_unavailable');
        if (rechecked.tokenState === 'expired') return refused('starter_recovery_expired');
        if (rechecked.status === 'cancelled') return success({ status: 'cancelled', orderRef: rechecked.orderId });
        if (rechecked.tokenState === 'order_not_recoverable' && paidStatuses.includes(rechecked.status)) return checkoutStatus({ status: 'paid', orderRef: rechecked.orderId });
        if (rechecked.status === 'expired') return success({ status: 'expired', orderRef: rechecked.orderId });
      }
      return refused('starter_recovery_unavailable');
    }
    const recoveryGuidance = await readCheckoutGuidance(db, recovery.tokens, payload.token, order, channelKey);
    return success({ ...present(order), mode: inspected.mode, cadenceDays: inspected.cadenceDays,
      ...(recoveryGuidance ? { recoveryGuidance } : {}), ...await redirectStep(order) });
  };
  actions['payment.simulate'] = async (payload, context) => {
    if (quoteOptions.sandboxWrites === false) return sandboxDisabledRefusal;
    if (!only(payload, ['orderRef', 'token', 'outcome']) || !operationTypes['payment.simulate'].input.options[0].shape.outcome.safeParse(payload.outcome, { jitless: true }).success)
      return refused('starter_input_invalid');
    const order = await authorizedOrder(payload, context);
    if (!order) return refused('starter_order_not_found');
    // Replacement payments belong exclusively to the recovery transition and its durable attempt receipt.
    if (order.recreated_from_order_id) return refused('starter_recovery_unavailable');
    const intent = await checkoutHost.readSettlementIntent({ orderId: order.id, channelKey: 'sandbox' });
    if (!intent) return refused('starter_sandbox_intent_unavailable');
    try {
      const key = command(context, 'payment');
      const storedQuote = order.metadata.quoteSnapshot as CreateQuoteResponse;
      if (payload.outcome === 'captured') activation.assertCaptureAvailable(storedQuote);
      const simulator = createPostgresSandboxPaymentSimulator(db, context.config.purchase.sandbox);
      const attempt = await simulator.beginAttempt({ settlementIntentId: intent.id, idempotencyKey: key,
        requestFingerprint: hash([order.id, payload.outcome]), at: new Date().toISOString() });
      mintSandboxContinuation(context,quoteOptions.keyring,{orderId:attempt.orderId,clientId:order.client_id,
        paymentIntentId:attempt.settlementIntentId,paymentAttemptId:attempt.id,replayed:attempt.replayed});
      const observation = await simulator.recordObservation({ attemptId: attempt.id, idempotencyKey: `${key}:observation`,
        outcome: payload.outcome as 'captured' | 'refused' | 'expired' | 'indeterminate', occurredAt: attempt.dispatchedAt });
      const accepted = await simulator.ingress.receive({ rawBody: new TextEncoder().encode(JSON.stringify({
        settlementIntentId: intent.id, attemptId: attempt.id, observationId: observation.id })), headers: {}, receivedAt: attempt.dispatchedAt });
      if (accepted.status !== 200) return refused('starter_sandbox_observation_refused');
      let renewalAttachment: string | undefined;
      if (payload.outcome === 'captured') {
        if (!await isInitialCheckoutOrder(db, order.id)) return refused('starter_order_not_found');
        renewalAttachment = await activation.activate({ editWindowHours: context.config.subscriptionCreation.editWindowHours, orderId: order.id, acceptedQuote: storedQuote,
          currency: order.currency_code, capturedReference: intent.external_ref ?? intent.id, methodFacts: attempt.methodFacts,
          stockSourceKey: source(context), templateId: `starter:${context.config.id}` });
      }
      const updated = await readOrder(order.id);
      return { ...success({ ...present(updated!), ...(renewalAttachment ? { renewalAttachment } : {}),
        ...(renewalAttachment === 'pending' ? { activationPending: true } : {}) }), replayed: attempt.replayed };
    } catch (error) { return failure(error); }
  };
  actions['subscription.address'] = async (payload, context) => {
    if (!context.actor.customerRef || !context.actor.principalRef) return refused('customer_session_required');
    const destination = accountSchemas.destinationInput.safeParse(payload);
    if (!destination.success) return refused('starter_input_invalid');
    const { subscriptionRef, recipientName, line1, line2, city, postalCode, phone, countryCode, subdivisionCode } = destination.data;
    const limits = context.config.purchase.inputLimits;
    const subCheck = validateSubdivisionCode(context.config.market.country, subdivisionCode);
    if (![recipientName, line1, city].every(value => text(value, limits.text)) || !text(postalCode, limits.postalCode)
      || !text(phone, limits.phone) || (line2 !== undefined && line2.length > limits.text)
      || countryCode !== context.config.market.country
      || !subCheck.ok) return refused('starter_input_invalid');
    const templateVersion = await subscriptionHost.readTemplateVersion({ subscriptionId: subscriptionRef, clientId: context.actor.customerRef });
    if (templateVersion === null) return refused('starter_subscription_not_found');
    const key = command(context, 'address');
    const priorVersion = await subscriptionHost.readCommandReceiptExpectedVersion({ actorId: context.actor.principalRef, idempotencyKey: key });
    const now = new Date().toISOString();
    const client = await db.connect();
    try {
      await client.query('BEGIN ISOLATION LEVEL READ COMMITTED');
      if (destination.data.careRevision) {
        await checkCareRevision(client, { actorId: context.actor.principalRef, clientId: context.actor.customerRef,
          subscriptionId: subscriptionRef, revision: destination.data.careRevision, key, checkCutoff: true });
      }
      const txDestinations = createPostgresDestinationPort(client);
      const result = await txDestinations.changeShippingAddress({ actorId: context.actor.principalRef, clientId: context.actor.customerRef,
        subscriptionId: subscriptionRef, idempotencyKey: key, expectedVersion: priorVersion ?? templateVersion,
        newAddress: { recipientName, line1, city, postalCode, country: countryCode, contactPhone: phone,
          ...(line2 ? { line2 } : {}) }, now });
      if ('refusalCode' in result) {
        await client.query('ROLLBACK');
        return refused(result.refusalCode);
      }
      const subdivisionKey = `subdivision:${key}`;
      if (result.replayed) {
        const existing = (await client.query<{ subdivision_code: string | null; future_destination_id: string | null }>(
          `SELECT payload->>'subdivisionCode' AS subdivision_code,
                  payload->>'futureDestinationId' AS future_destination_id
             FROM public.subscription_events
            WHERE subscription_id = $1::uuid AND idempotency_key = $2
            LIMIT 1`,
          [subscriptionRef, subdivisionKey],
        )).rows[0];
        const matches = subCheck.value
          ? Boolean(existing
            && existing.subdivision_code === subCheck.value
            && existing.future_destination_id === result.futureDestinationId)
          : !existing;
        if (!matches) {
          await client.query('ROLLBACK');
          return refused('starter_command_conflict');
        }
      } else if (subCheck.value) {
        await client.query(
          `INSERT INTO public.subscription_events (subscription_id, event_type, idempotency_key, payload, occurred_at)
           VALUES ($1::uuid, 'subscription.destination_subdivision_updated', $2, $3::jsonb, $4::timestamptz)`,
          [
            subscriptionRef,
            subdivisionKey,
            JSON.stringify({
              futureDestinationId: result.futureDestinationId,
              countryCode: context.config.market.country,
              subdivisionCode: subCheck.value,
            }),
            now,
          ],
        );
      }
      await client.query('COMMIT');
      return success({ ...result, ...(subCheck.value ? { subdivisionCode: subCheck.value } : {}) });
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      return failure(error);
    } finally {
      client.release();
    }
  };
  return actions;
}

function failure(error: unknown) {
  if (error instanceof CareRefusal || error instanceof DeliveryAlignmentUnavailable) return refused(error.message);
  const admission = catalogAdmissionRefusal(error);
  if (admission) return refused(admission);
  if (error instanceof Error && error.message === 'starter_quote_refresh_required') return refused(error.message);
  if (isRecord(error)) {
    if (error.message === 'acquisition_terms_changed') return refused('starter_quote_refresh_required');
    if (error.message === 'commerce_promotion_global_limit_reached' || error.message === 'commerce_promotion_customer_limit_reached') return refused('starter_quote_refresh_required');
    if (error.name === 'AcquisitionTermsError' && typeof error.reason === 'string' && error.reason.startsWith('acquisition_terms_')) return refused(error.reason);
    if (error.code === '23505' || error.code === '40001' || (isRecord(error.details) && ['23505', '40001'].includes(String(error.details.code)))) return refused('starter_command_conflict');
    if (error.code === '22023' && typeof error.message === 'string' && /^(payment_simulator|commerce_destination|subscription_activation)_/.test(error.message)) return refused(error.message);
    if (error.name === 'CommerceOrderDraftPriceChangedError') return refused('starter_quote_price_changed');
    if (error.name === 'CommerceOrderDraftUnsupportedMoneyError') return refused(`starter_${String(error.reason)}`);
  }
  return refused('starter_purchase_unavailable');
}
