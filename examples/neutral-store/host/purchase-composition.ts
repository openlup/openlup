import { assertRecurringRevisions, automaticAlignmentAvailable, stockShortages } from './catalogue-storefront.ts';
import { checkCareRevision, CareRefusal } from './account-renewal.ts';
import * as accountSchemas from '../shared/account-operation-schemas.ts';
import { operationTypes } from '../shared/operation-types.ts';
import { isConfiguredLocale, type Locale } from '../shared/locales.ts';
import { buildRoscaDisclosure } from '../shared/rosca-disclosure.ts';
import { isPolish, routes } from '../shared/routes.ts';
import { mintSandboxContinuation, sandboxDisabledRefusal } from './checkout-recovery.ts';
import { isInitialCheckoutOrder, sameUuid } from './recurring-fence.ts';
import { createHash } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { setTimeout } from 'node:timers/promises';
import type { PostgresContactClientRegistrar } from '@openlup/platform/identity';
import { createPostgresCheckoutRateLimit, createCheckoutAttemptBindings, admitCheckoutAttempt, admitCheckoutReplay, type CheckoutRateLimit } from './checkout-attempts.ts';
import { installedAcquisitionPredecessors, hasOriginalCardReview, paidOrderState, createInitialPurchaseActivation, createAcquisitionRenewalBinding, type AcquisitionPredecessors, type AcquisitionRenewalBinding } from './acquisition-predecessors.ts';
import { databaseTime } from './bundle-cards.ts';
import { createNativeQuoteService, governedCheckoutRefusal, isInclusiveQuoteSnapshot, quoteDiagnostic, type QuoteDiagnosticSink, quoteFailure } from './quote-composition.ts';
import { declaredMixedChannel, offlineCardProvider, referenceCardProvider, matchesMixedPaymentScope, mixedPaymentScope, namesTaxAddress, validateSubdivisionCode, type UsExclusiveQuoteBindings } from './us-exclusive-tax.ts';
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
import { createPostgresSandboxPaymentSimulator, type PostgresProviderPaymentRail } from '@openlup/platform/payments';
import { recordPendingTaxTransaction } from './tax-transactions.ts';
import { ACQUISITION_TERMS_CAPABILITY, CommerceQuoteError, type CreateQuoteResponse } from '@openlup/platform/pricing';
import { messageLocale, unsoldRefusal, unsupportedSelection, type ApplicationBindings, type ActionContext } from './bindings.ts';
import { bindCatalogueOffers, checkoutOfferContext, parseCheckoutCart, selectionPaymentRestriction, isRecord, matchesExpectedTotal, shortageText, usablePostalCode, type ExpectedTotal, type StockShortage } from '../shared/offer.ts';
import { catalogAdmissionRefusal, generateCheckoutRecoveryToken } from '@openlup/platform/commerce/server';
import { readCheckoutGuidance } from './checkout-recovery.ts';
import { recordOrderContact } from './order-mail.ts';
import type { PurchaseRecovery } from './checkout-recovery.ts';
import { canonicalCatalogDraftJson } from '@openlup/platform/catalog';
import { checkoutLateCreateMs } from '../shared/api.ts';
import type { StarterCatalogueItem } from '../shared/catalogue-products.ts';

const refused = (code: string) => code === governedCheckoutRefusal.code ? governedCheckoutRefusal : { ok: false as const, code };
/** An impossible postal code is refused before a price or an order exists. An estimate may leave it out. */
function postalRefusal(payload: Record<string, unknown>, context: ActionContext) {
  const { postalCode } = payload;
  if (typeof postalCode !== 'string' || !postalCode.trim() || usablePostalCode(context.config, postalCode)) return;
  return { ...refused('starter_input_invalid'), fix: 'Send a US postal code with five digits, or nine as 12345-6789.',
    issues: [{ path: 'postalCode', code: 'postal_code_invalid', message: isPolish(messageLocale(payload, context))
      ? 'Podaj kod pocztowy USA z pięciu cyfr, na przykład 10001.' : 'Enter a US postal code with five digits, for example 10001.' }] };
}
/** A quote failure, with the product that the store does not sell as wanted. */
function quoteRefusal(error: unknown, payload: Record<string, unknown>, context: ActionContext) {
  if (error instanceof CommerceQuoteError && error.code === 'UNKNOWN_SKU')
    return unsoldRefusal(error.details.mode ? 'purchase_mode_unavailable' : 'unknown_sku', error.details, payload, context);
  return unsoldRefusal(quoteFailure(error), error instanceof Error && isRecord(error.cause) ? error.cause : {}, payload, context);
}
function shortageRefusal(short: readonly StockShortage[], cartLines: readonly object[], payload: Record<string, unknown>, context: ActionContext) {
  const products: readonly StarterCatalogueItem[] = context.quoteProducts ?? context.config.offer.products, locale = messageLocale(payload, context);
  const minimum = (sku: string) => products.find(item => item.sku === sku)?.minQuantity ?? 1;
  const issues = short.map(({ sku, available }) => {
    const product = products.find(item => item.sku === sku), index = cartLines.findIndex(line => 'sku' in line && line.sku === sku);
    return { path: index < 0 ? 'cart.lines' : `cart.lines.${index}.quantity`, code: 'insufficient_stock', subject: sku,
      message: `${product?.name[locale] ?? sku}: ${shortageText(available, minimum(sku), locale)}` };
  });
  const lowerable = short.some(({ sku, available }) => available >= Math.max(1, minimum(sku)));
  return { ...refused('quantity_invalid'), issues, fix: (lowerable ? 'Lower the quantity of each named product to what is left, or remove it' : 'Remove each named product')
    + ', and review the price again. '
    + 'If you already sent this order, repeat it with the same Idempotency-Key.' };
}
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

const checkoutLane = 'starter-checkout';
const paidStatuses: readonly unknown[] = ['paid', 'fulfillment_pending', 'fulfilled'];
/** An interrupted creation may still resume. An incomplete order younger than
 * this may still be creating, so abandon waits for it to stall. A code constant. */
export const checkoutIncompleteAbandonMs = 60_000;
const checkoutDigest = (document: unknown) => createHash('sha256').update(canonicalCatalogDraftJson(document), 'utf8').digest('hex');
/** A repeat passes the acceptance digest stored with the first order. A fresh create passes one only for an acceptance it verified. */
function originalSubmit(payload: Record<string, unknown>, context: ActionContext, clientId: string, key: string, email: string,
  acceptanceTokenDigest: string | null) {
  const { quoteAcceptance: _presented, ...selection } = payload;
  const scope = {
    schemaVersion: 1, ownerNamespace: source(context), clientId, lane: checkoutLane, requestKey: key,
    ...(context.actor.principalRef ? { actorRef: context.actor.principalRef } : {}),
    acceptanceTokenDigest,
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

type CardHandoff = { kind: 'client-confirmed'; clientSecret: string; attemptRef: string };
const liveIntentStatuses = ['created', 'requires_action', 'processing'];
const liveAttemptStatuses = ['sent_to_provider', 'requires_action', 'processing'];

/**
 * The card handoff for the caller's unpaid order: the client secret of the order's one provider
 * attempt, read back from the provider and never stored. A live attempt is handed back as it is.
 * After a recorded decline the provider still takes another card on that same attempt, as the
 * checkout page already allows in place, so a reload or resume gets the same attempt back. No
 * second provider attempt is opened, so a buyer can never pay twice. Nothing is offered once a
 * capture on the intent would not pay the order: a closed or expired order, or a cancelled intent.
 */
export async function readActiveCardHandoff(
  db: Pick<PoolClient, 'query'>,
  paymentRail: PostgresProviderPaymentRail | undefined,
  orderId: string,
  clientId: string,
  amountMinor: number,
  currency: string,
  existingIntentId?: string,
  intentChannelKey?: string,
  reviewed?: QuoteSnapshot,
): Promise<CardHandoff | undefined> {
  if (!paymentRail || paymentRail.adapter.capabilities.readback !== 'supported' || !paymentRail.adapter.readbackPort) {
    return undefined;
  }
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
    const context = reviewed?.quote.context;
    const expectedScope = context && 'paymentScope' in context ? context.paymentScope : undefined;
    const declined = priorAttempt?.intentStatus === 'failed' && priorAttempt.paymentAttempt.status === 'failed';
    if (
      !priorAttempt
      || priorAttempt.captureReviewRequired
      || canonicalCatalogDraftJson(priorAttempt.requestPayload.paymentScope ?? null) !== canonicalCatalogDraftJson(expectedScope ?? null)
      || !sameUuid(priorAttempt.orderId, orderId)
      || priorAttempt.settlementStatus === 'settled' || priorAttempt.settlementStatus === 'cancelled'
      || !sameUuid(priorAttempt.requestPayload.clientId, clientId)
      || !(declined || (liveIntentStatuses.includes(priorAttempt.intentStatus)
        && liveAttemptStatuses.includes(priorAttempt.paymentAttempt.status)))
      || !priorAttempt.paymentAttempt.providerAttemptId
    ) {
      return undefined;
    }
    // The platform's own answer to "would a capture on this intent be held instead of paying the order".
    const { rows: [state] } = await db.query<{ review: boolean }>(
      'SELECT public.payment_provider_capture_requires_review($1::uuid) AS review', [intentId]);
    if (state?.review !== false) return undefined;
    const observed = await paymentRail.adapter.readbackPort.readPayment({
      identity: {
        provider: paymentRail.provider,
        providerPaymentRef: priorAttempt.paymentAttempt.providerAttemptId,
        intentRef: intentId,
        attemptRef: priorAttempt.paymentAttempt.id,
      },
      expectedMoney: { amountMinor, currency },
      purpose: 'active_checkout',
    });
    // A declined intent that takes another card reads back as failed with its handoff; nothing else does.
    if (
      (observed.kind === 'pending' || (declined && observed.kind === 'failed'))
      && observed.handoff?.kind === 'client-confirmed'
      && observed.observedMoney.amountMinor === amountMinor
      && observed.observedMoney.currency === currency
      && typeof observed.handoff.payload === 'string'
      && observed.handoff.payload.length > 0
    ) {
      return {
        kind: 'client-confirmed' as const,
        clientSecret: observed.handoff.payload as string,
        attemptRef: priorAttempt.paymentAttempt.id,
      };
    }
    return undefined;
  } catch {
    return undefined;
  }
}

/** Existing request admission precedes each action; ownership is derived here. */
export function composePurchaseCapabilities(db: Pool, contacts: PostgresContactClientRegistrar, checkRateLimit: CheckoutRateLimit | undefined, recovery: PurchaseRecovery, quoteOptions: { onQuoteDiagnostic?: QuoteDiagnosticSink; predecessors?: AcquisitionPredecessors; keyring?: PromotionAcceptanceKeyring; renewal?: AcquisitionRenewalBinding; exclusiveTax?: UsExclusiveQuoteBindings; channelKey?: string; paymentRail?: PostgresProviderPaymentRail; sandboxWrites?: boolean; offlineMixedCard?: boolean; grossBoxPayment?: { installationRef: string; accountRef: string }; bindContact?(session: PoolClient): PostgresContactClientRegistrar } = {}): ApplicationBindings['actions'] {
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
  const grossBoxScope = (config: ActionContext['config']) => {
    const binding = quoteOptions.grossBoxPayment;
    if (typeof binding?.installationRef !== 'string' || !binding.installationRef.trim()
      || typeof binding.accountRef !== 'string' || !binding.accountRef.trim() || quoteOptions.sandboxWrites !== false
      || !quoteOptions.keyring || config.purchase.taxBasis === 'tax_exclusive' || config.market.country === 'US'
      || channelKey !== referenceCardProvider || paymentRail?.provider !== channelKey || paymentRail.mode !== 'test') return;
    const { adapter } = paymentRail;
    if (adapter.accountScope?.mode !== 'test' || adapter.accountScope.accountRef !== binding.accountRef
      || adapter.capabilities.providerKind !== channelKey || !adapter.capabilities.supportedCurrencies?.includes(config.market.currency)
      || adapter.capabilities.readback !== 'supported' || typeof adapter.readbackPort?.readPayment !== 'function'
      || typeof adapter.verifyPort?.verifyAndNormalize !== 'function') return;
    return { installationRef: binding.installationRef, accountRef: binding.accountRef, currency: config.market.currency,
      mode: 'test', channelKey, providerKey: channelKey, methodKey: 'card' } as const;
  };
  const reviewedCard = (config: ActionContext['config'], context: Record<string, unknown>, inclusive: boolean) => {
    if (!inclusive) return stripeReady(config, context) ? mixedPaymentScope(config) : undefined;
    const scope = grossBoxScope(config);
    return scope && context.paymentChannel === scope.channelKey && context.paymentScope
      && canonicalCatalogDraftJson(scope) === canonicalCatalogDraftJson(context.paymentScope) ? scope : undefined;
  };
  type Receipt = { selection_channel: SelectionChannel; snapshot: QuoteSnapshot };
  const matchesReceipt = (order: Receipt, config: ActionContext['config']) => {
    const channel = order.selection_channel;
    if (channel === referenceCardProvider) return !!reviewedCard(config, { ...order.snapshot.quote.context }, isInclusiveQuoteSnapshot(order.snapshot));
    return channel === offlineCardProvider ? offlineCard : !channel || quoteOptions.sandboxWrites;
  };
  const receiptRail = (order: Receipt, config: ActionContext['config']) =>
    order.selection_channel === 'sandbox' || !matchesReceipt(order, config) ? undefined : paymentRail;
  const stripeInstalled = async (session: Pick<PoolClient, 'query'>) =>
    (await session.query("SELECT to_regprocedure('public.commerce_checkout_payment_scope_v1(uuid)') IS NOT NULL AS installed")).rows[0]?.installed === true;
  const predecessors = quoteOptions.predecessors ?? installedAcquisitionPredecessors();
  const renewal = quoteOptions.renewal ?? createAcquisitionRenewalBinding(db);
  const activation = createInitialPurchaseActivation(db, renewal);
  const quotes = createNativeQuoteService(db, predecessors, quoteOptions.keyring, quoteOptions.exclusiveTax, grossBoxScope);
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
  // Separate counts: product lists must not use up the calls that may reach the paid tax service, nor push them out.
  type PriceBuckets = Map<string, { count: number; resetAt: number }>;
  const estimateBuckets: PriceBuckets = new Map(), taxedBuckets: PriceBuckets = new Map();
  /** Admits a price call with null, or answers the milliseconds until the next one is admitted. */
  const admitOfferValidate = (payload: Record<string, unknown>, context: ActionContext): number | null => {
    const now = Date.now(), windowMs = context.config.purchase.attemptLimits.windowMs;
    const isTaxExclusive = context.config.purchase.taxBasis === 'tax_exclusive' || Boolean(context.config.purchase.taxExclusive);
    const taxed = isTaxExclusive && namesTaxAddress(payload), offerValidateBuckets = taxed ? taxedBuckets : estimateBuckets;
    const maxRequests = taxed
      ? Math.max(context.config.purchase.attemptLimits.maxPerRequester * 4, 60)
      : Math.max(context.config.purchase.attemptLimits.maxPerRequester * 40, 1200);
    const maxEntries = Math.max(context.config.purchase.attemptLimits.maxEntries, 256);
    const key = context.actor.requesterKey ?? context.actor.customerRef ?? 'anonymous';
    const current = offerValidateBuckets.get(key);
    if (current && current.resetAt > now) {
      if (current.count >= maxRequests) return current.resetAt - now;
      current.count += 1;
      offerValidateBuckets.delete(key);
      offerValidateBuckets.set(key, current);
      return null;
    }
    if (current) offerValidateBuckets.delete(key);
    for (const [bucketKey, bucket] of offerValidateBuckets) {
      if (bucket.resetAt <= now || offerValidateBuckets.size >= maxEntries) offerValidateBuckets.delete(bucketKey);
      else break;
    }
    offerValidateBuckets.set(key, { count: 1, resetAt: now + windowMs });
    return null;
  };
  const report = (stage: Parameters<typeof quoteDiagnostic>[1], error: unknown) => {
    try {
      if (quoteOptions.onQuoteDiagnostic) void Promise.resolve(quoteOptions.onQuoteDiagnostic(quoteDiagnostic(error, stage))).catch(() => undefined);
    } catch { /* Diagnostics cannot change a buyer response or interrupt compensation. */ }
  };
  actions['offer.validate'] = async (payload, context) => {
    const waitMs = admitOfferValidate(payload, context);
    if (waitMs !== null) {
      const minutes = Math.ceil(waitMs / 60_000), locale = messageLocale(payload, context);
      return { ...refused('starter_attempt_limited'), fix: `Try again in ${minutes} min.`,
        message: isPolish(locale) ? `Zbyt wiele zapytań o cenę. Spróbuj ponownie za ${minutes} min.` : `Too many price requests. Try again in ${minutes} min.` };
    }
    const postal = postalRefusal(payload, context);
    if (postal) return postal;
    try {
      const parsed = parseCheckoutCart(context.config.id, payload.cart);
      if (parsed.ok && parsed.cart.mode === 'subscription' && context.config.purchase.deliveryAlignment === 'auto_align'
        && !await automaticAlignmentAvailable(db)) return refused('purchase_mode_unavailable');
      if (parsed.ok && parsed.selection && quoteOptions.sandboxWrites === false
        && selectionPaymentRestriction(context.config, false, parsed.selection, !!grossBoxScope(context.config))) return refused('purchase_mode_unavailable');
      if (parsed.ok && parsed.selection && context.config.purchase.taxExclusive?.channelKey === referenceCardProvider
        && (!stripeReady(context.config) || !quoteOptions.keyring || !quoteOptions.exclusiveTax || !await stripeInstalled(db))) {
        return refused('purchase_mode_unavailable');
      }
      const quote = quotes.public(await quotes.quote(payload, context));
      // Added after signing: a shortage changes neither the price nor the acceptance.
      const short = await stockShortages(() => db.connect(), context.config, quote.lines);
      return success({ ...quote, ...(short.length && { stock: short }), ...(payload.checkoutScope === true && { checkoutScope: checkoutScope(context) }) });
    } catch (error) { report('offer', error); return quoteRefusal(error, payload, context); }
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
    const boundQuotes = createNativeQuoteService(draftSession, predecessors, quoteOptions.keyring, quoteOptions.exclusiveTax, grossBoxScope);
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
    let acceptanceTokenDigest: string | null = null;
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
        // An inclusive order that needed no acceptance ignores one here too, as its first request did.
        let acceptanceDigest: string | null = null;
        const stored = isRecord(priorOrder.submit) ? priorOrder.submit : undefined;
        if (stored && (typeof stored.acceptanceTokenDigest === 'string' || stored.acceptanceTokenDigest === null)) {
          acceptanceDigest = stored.acceptanceTokenDigest;
          const presented = typeof payload.quoteAcceptance === 'string' ? checkoutDigest(payload.quoteAcceptance) : null;
          if (presented !== acceptanceDigest && !(acceptanceDigest === null && isInclusiveQuoteSnapshot(prior))) {
            try {
              // The database time judges when the review of a mixed tax order ends.
              const atTime = isInclusiveQuoteSnapshot(prior) ? undefined : await databaseTime(draftSession);
              boundQuotes.verify(await boundQuotes.quote(payload, context, prior, atTime), payload);
            }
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
        if (requireAlignment && !await automaticAlignmentAvailable(draftSession)) return refused('purchase_mode_unavailable');
        if (offer.selection) {
          if (selectionPaymentRestriction(context.config, quoteOptions.sandboxWrites, offer.selection, !!grossBoxScope(context.config))) return refused('purchase_mode_unavailable');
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
        if (payload.termsAccepted !== true) return refused('starter_terms_required');
        const postal = postalRefusal(payload, context);
        if (postal) return postal;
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
          priorOrder.snapshot,
        );
        return {
          ...success({
            ...present(priorOrder),
            token: issued.token,
            ...(paymentHandoff && matchesReceipt(priorOrder, context.config) ? { paymentHandoff } : {}),
          }),
          replayed: true,
        };
      }
      observed ??= await boundQuotes.quote(payload, context, prior, undefined, offerContext, { requireDestination: true });
      if (!prior && payload.termsRevision !== context.config.legal.revision) return refused('starter_terms_required');
      if (!prior && payload.country !== context.config.market.country) return refused('starter_input_invalid');
      if (expectedTotal) {
        if (boundQuotes.verify(observed, payload)) acceptanceTokenDigest = checkoutDigest(payload.quoteAcceptance);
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
      // Nothing is written yet. The reservation still decides between two buyers of the last unit.
      if (!priorOrder) {
        const short = await stockShortages(async () => ({ query: heldSession.query.bind(heldSession) }), context.config, observed.projection.lines);
        if (short.length) return shortageRefusal(short, (offer.selection ?? offer.cart).lines, payload, context);
      }
    } catch (error) {
      report('draft_review', error);
      const reason = catalogAdmissionRefusal(error);
      if (reason) return refused(reason);
      // Under a continuable key an invalidated draft is a closed order, as for checkout.continuation.
      if (error instanceof Error && error.message === 'commerce_order_draft_expired') {
        return refused(continuable(context.commandKey) ? 'starter_checkout_not_payable' : error.message);
      }
      if (isRecord(error) && (error.code === '23505' || error.message === 'starter_command_conflict')) return refused('starter_command_conflict');
      return quoteRefusal(error, payload, context);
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
    const submit = originalSubmit(payload, context, contact.clientId, key, email, acceptanceTokenDigest);
    // Bind the verified review to this submission before the native writer freezes
    // the same context in the quote, draft, receipt and creation event.
    if (!priorOrder && expectedTotal && offer.selection && offer.cart.mode === 'one_time'
      && isInclusiveQuoteSnapshot(quoteSnapshot) && quoteSnapshot.quote.context && submit.acceptanceTokenDigest) {
      const facts = quoteSnapshot.quote.context;
      const selectionFacts = Object.fromEntries(Object.entries(facts)
        .filter(([key]) => ['purchaseSelection', 'bundleSelection', 'bundleAllocations'].includes(key)
          || ('paymentScope' in facts && (key === 'paymentChannel' || key === 'paymentScope'))));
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
          // Without an admitted shop address there is no contact to keep. The purchase goes on.
          if (context.actor.requestOrigin) await recordOrderContact(session, heldKey,
            { email, locale: String(payload.locale), origin: context.actor.requestOrigin });
          if (requireAlignment) {
            // Share the row with other checkouts, but serialize the operator's UPDATE through this draft's COMMIT.
            const { rows } = await session.query('SELECT mode FROM public.subscription_delivery_alignment_control WHERE singleton FOR SHARE');
            if (rows[0]?.mode !== 'auto_align' || !await automaticAlignmentAvailable(session)) throw new DeliveryAlignmentUnavailable('purchase_mode_unavailable');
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
      const configuredSkus: string[] = [...new Set<string>(quote.lines.map(line => String(line.sku))
        .filter(sku => context.config.purchase.stock.quantities[sku] !== undefined))].sort();
      if (configuredSkus.length) {
        const { rows: stocked } = await session.query<{ sku: string }>('SELECT sku FROM public.fulfillment_stock_current WHERE source_key=$1 AND sku=ANY($2::text[])',
          [source(context), configuredSkus]);
        const recorded = new Set(stocked.map(row => row.sku));
        for (const sku of configuredSkus) {
          // The configured quantity is only a first value. A stock row holds a later count or an earlier first value, and it stays.
          if (recorded.has(sku)) continue;
          const configuredQuantity = context.config.purchase.stock.quantities[sku]!;
          await session.query('BEGIN');
          try {
            // Take the same per-SKU lock as operator.stockCount and the installer before re-checking absence.
            await session.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`starter-stock:${sku}`]);
            const { rows: existing } = await session.query('SELECT 1 FROM public.fulfillment_stock_current WHERE source_key=$1 AND sku=$2',
              [source(context), sku]);
            if (!existing.length) {
              await stock.recordProviderStockCurrent({ requestKey: `starter-stock:${sku}`, snapshot: {
                providerRef: context.config.purchase.stock.providerRef, collectedAt: context.config.purchase.stock.collectedAt, sourceRevision: null,
                revisionSource: 'collection', quantityKind: 'snapshot', skuRef: sku,
                totalQuantity: configuredQuantity, forSaleQuantity: configuredQuantity, reservedOrUnavailableQuantity: 0, syncRunId: context.config.purchase.stock.syncRunId,
              }, inventoryClass: 'sellable', lastSyncedAt: context.config.purchase.stock.collectedAt, staleAfter: context.config.purchase.stock.staleAfter });
            }
            await session.query('COMMIT');
          } catch (error) {
            await session.query('ROLLBACK').catch(() => {});
            throw error;
          }
        }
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
      let paymentHandoff: { kind: 'client-confirmed'; clientSecret: string; attemptRef: string } | undefined;
      const inclusive = isInclusiveQuoteSnapshot(quoteSnapshot);
      const scoped = quoteContext?.purchaseSelection && (inclusive || quoteContext.paymentChannel === referenceCardProvider);
      const currentScope = () => quoteContext && reviewedCard(context.config, quoteContext, inclusive);
      if (paymentRail && current.status === 'pending_payment') {
        const paymentScope = scoped ? currentScope() : undefined;
        if (scoped && !paymentScope) {
          return refused('purchase_mode_unavailable');
        }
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
        if (scoped && !currentScope()) return refused('purchase_mode_unavailable');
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
            methodSelection: { family: 'card' },
          });
          if (execution.handoff?.kind === 'client-confirmed') {
            paymentHandoff = {
              kind: 'client-confirmed',
              clientSecret: execution.handoff.payload as string,
              attemptRef: attempt.paymentAttemptId,
            };
          }
        } else {
          paymentHandoff = await readActiveCardHandoff(
            db,
            paymentRail,
            orderId,
            current.client_id,
            quote.totalMinor,
            quote.currency,
            openedIntent.id,
            channelKey,
            quoteSnapshot,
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
        ...(paymentHandoff && (!scoped || currentScope()) ? { paymentHandoff } : {}),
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
  /** Continue or abandon the order under a checkout key without re-sending its details.
   * A guest is authorised by the key value alone; a signed-in key is derived from the principal. */
  actions['checkout.continuation'] = async (payload, context) => {
    const started = performance.now();
    let session: PoolClient | undefined;
    let locked = false;
    const key = command(context, 'checkout');
    try {
      if (!only(payload, ['action', 'checkoutScope']) || (payload.action !== 'resume' && payload.action !== 'abandon')
        || !isConfiguredLocale(payload.locale, context.config.market) || !continuable(context.commandKey)) return refused('starter_input_invalid');
      const scope = payload.checkoutScope === undefined ? undefined : checkoutScope(context);
      if (payload.checkoutScope !== scope) return refused('starter_checkout_session_changed');
      // Every step runs on the session holding the key lock, so the answer agrees with a create holding it.
      session = await db.connect();
      await session.query('SELECT pg_advisory_lock(hashtextextended($1,0))', [key]);
      locked = true;
      return await continueCheckout(session, payload.action, key, context, scope);
    } catch (error) { return failure(error); }
    finally {
      if (session) {
        try { if (locked) await session.query('SELECT pg_advisory_unlock(hashtextextended($1,0))', [key]); session.release(); }
        catch { session.release(true); }
      }
      await setTimeout(Math.max(0, context.config.purchase.responseFloorMs - (performance.now() - started)));
    }
  };
  async function continueCheckout(session: PoolClient, action: 'resume' | 'abandon', key: string, context: ActionContext, scope?: string) {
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
    if (action === 'resume') {
      if (!payable) return refused('starter_checkout_not_payable');
      if (!order.completed) return refused('starter_checkout_in_progress');
      if (!admitted) return { ...success(present(order)), replayed: true };
      const issued = await continuationToken(session, order.id);
      if (issued.refusal) return issued.refusal;
      const paymentHandoff = await readActiveCardHandoff(
        session,
        hasOriginalCardReview(order.snapshot) ? receiptRail(order, context.config) : undefined,
        order.id,
        order.client_id,
        Number(order.total_amount_minor),
        order.currency_code,
        undefined,
        channelKey,
        order.snapshot,
      );
      return {
        ...success({
          ...present(order),
          token: issued.token,
          ...(paymentHandoff && matchesReceipt(order, context.config) ? { paymentHandoff, originalReviewAccepted: true } : {}),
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
  actions['checkout.read'] = async (payload, context) => {
    if (!only(payload, ['orderRef', 'token'])) return refused('starter_input_invalid');
    if (context.actor.customerRef && payload.token === undefined) {
      const order = await authorizedOrder(payload, context);
      return order ? checkoutStatus(present(order)) : refused('starter_order_not_found');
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
      ...(recoveryGuidance ? { recoveryGuidance } : {}) });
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
