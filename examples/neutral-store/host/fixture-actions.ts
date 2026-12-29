import * as accountSchemas from '../shared/account-operation-schemas.ts';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { env } from 'node:process';
import { ACQUISITION_TERMS_CAPABILITY } from '@openlup/platform/pricing/contracts';
import { COMMERCE_CONTRACT_VERSION } from '@openlup/platform/commerce';
import {
  OmsExportRowLimitExceededError,
  formatOmsOrdersCsv,
} from '@openlup/platform/commerce/server';
import type { createFixtureBindings } from '@openlup/platform/storefront/testing';
import type { ActionBinding, ApplicationBindings } from './bindings.ts';
import { pendingBindings } from './bindings.ts';
import { buildHostCapabilities, createMemoryOtpPort, createMockOauthProvider } from './auth-routes.ts';
import { createSessions } from './sessions.ts';
import type { ActionInput, ActionResult } from '../shared/api.ts';
import { fixtureRefusal, type StoreConfig } from '../shared/config.ts';
import { isRecord, matchesExpectedTotal, parseCart, type Cart } from '../shared/offer.ts';
import { defaultSellableCart } from '../shared/selection-entry.ts';
import { operationTypes, type OperationValue } from '../shared/operation-types.ts';
import { fixtureQuote } from './fixture-quote.ts';
import { actionAdmissionDocs } from './origin-policy.ts';

type Script = ReturnType<typeof createFixtureBindings>;
type Snapshot = Extract<Awaited<ReturnType<Script['status']>>, { ok: true }>['value'];
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const success = (value: unknown, replayed?: boolean): ActionResult => ({ ok: true, value, ...(replayed ? { replayed } : {}) });
const refused = (code: string): ActionResult => ({ ok: false, code });
const unavailable = () => refused('starter_recovery_unavailable');
const expired = () => refused('starter_recovery_expired');
const attemptState = (snapshot: Snapshot) =>
  snapshot.attemptStatus === 'failed' ? 'refused' : snapshot.attemptStatus === 'processing' ? 'indeterminate' : 'dispatched';
const selectionKey = (cart: Cart) => JSON.stringify({
  ...cart, lines: [...cart.lines].sort((a, b) => a.sku.localeCompare(b.sku)),
});

/** Applies validated live stock quantities in fixture preview mode without mutating owned configuration files. */
export function applyFixtureLiveStock(config: StoreConfig, raw = env.OPENLUP_STOREFRONT_LIVE_STOCK): StoreConfig {
  if (!raw) return config;
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return config; }
  if (!isRecord(parsed)) return config;
  const entries = Object.entries(parsed);
  if (!entries.length || entries.some(([, qty]) => typeof qty !== 'number' || !Number.isInteger(qty) || qty < 0 || qty > 2_147_483_647)) {
    return config;
  }
  const base = config.purchase.stock.quantities;
  const next = { ...base };
  let changed = false;
  for (const [sku, qty] of entries) {
    if (Object.hasOwn(base, sku) && base[sku] !== qty) {
      next[sku] = qty as number;
      changed = true;
    }
  }
  return changed ? { ...config, purchase: { ...config.purchase, stock: { ...config.purchase.stock, quantities: next } } } : config;
}

export function fixtureActions(script: Script, sessionId: string, rawConfig: StoreConfig, clock: number, resumesHandoff: boolean,
  elementSelection?: string, timeline?: string, options?: { includeCheckoutScope?: boolean; isolateOrders?: boolean }) {
  const config = applyFixtureLiveStock(rawConfig);
  const interactive = !elementSelection?.startsWith('scenario:');
  const cardRetry = elementSelection === 'state:checkout.declined_retry_same_attempt';
  const commands = new Map<string, { subject: string; selection?: string }>();
  type Total = { amountMinor: number; currency: string };
  type Amounts = { total: Total; tax?: Total; mode?: 'one_time' | 'subscription'; cadenceDays?: number };
  const amountsOf = (value: Extract<Awaited<ReturnType<typeof fixtureQuote>>, { ok: true }>['value']): Amounts => ({
    total: value.expectedTotal,
    ...(value.taxIncluded ? {} : { tax: { amountMinor: value.taxMinor, currency: value.currency } }),
    ...(value.mode === 'subscription'
      ? { mode: 'subscription' as const, ...(value.cadenceDays ? { cadenceDays: value.cadenceDays } : {}) }
      : { mode: 'one_time' as const }),
  });
  const orders = new Map<string, { subject: string; orderId: string; embedded: boolean; amounts?: Amounts }>();
  const interactiveSnapshots = new Map<string, Snapshot>();
  const byToken = new Map<string, string>();
  const paymentCommands = new Map<string, string>();
  let priceChanged = false;
  const quoteScriptState = {
    expired: elementSelection === 'state:cart.stale_quote',
    priceMovement: elementSelection === 'state:cart.price_changed' ? ('pending_refresh' as 'none' | 'pending_refresh' | 'reviewed') : ('none' as const),
    quoteRefused: elementSelection === 'state:cart.quote_refused',
    signInRequired: elementSelection === 'state:cart.sign_in_before_recurring_assent',
    emptySelection: elementSelection === 'state:cart.empty_selection',
    unsellableLine: elementSelection === 'state:cart.unsellable_line',
    modeSwitchConflict: elementSelection === 'state:cart.mode_switch_conflict',
  };
  if (quoteScriptState.priceMovement === 'pending_refresh') priceChanged = true;
  const outcomes = new Map<string, { fingerprint: string; answer: Promise<ActionResult> }>();
  const actions: ApplicationBindings['actions'] = {};
  // The preview binds only the scripted payment simulator, including for opt-in v2 baskets.
  const bindings = { ...pendingBindings(), actions, ...(config.offer.purchaseSelectionVersion === 2 ? { sandboxPayments: true } : {}) };

  function present(snapshot: Snapshot, includeToken = false, includeElement = false, initialAmounts?: Amounts) {
    const orderRef = digest(snapshot.orderId);
    const token = 'rcv_' + createHash('sha256').update(JSON.stringify([sessionId, snapshot.orderId])).digest('base64url');
    const saved = orders.get(orderRef);
    const amounts = saved?.amounts ?? initialAmounts;
    const handoff = snapshot.action?.kind === 'embedded' && snapshot.attemptId && elementSelection
      ? { kind: 'client-confirmed', clientSecret: `${elementSelection}:${snapshot.action.actionToken}`,
        attemptRef: digest(snapshot.attemptId) }
      : undefined;
    const embedded = saved?.embedded === true || handoff !== undefined;
    orders.set(orderRef, { subject: snapshot.subject, orderId: snapshot.orderId, embedded, ...(amounts ? { amounts } : {}) });
    byToken.set(token, orderRef);
    return {
      orderRef, ...(includeToken ? { token } : {}), createdAt: snapshot.createdAt, updatedAt: snapshot.updatedAt,
      status: snapshot.state === 'paid' || snapshot.state === 'paid_pending_activation' ? 'paid'
        : snapshot.state === 'expired' ? 'expired' : 'pending_payment',
      ...(snapshot.state === 'paid_pending_activation' ? { activationPending: true } : {}),
      ...(snapshot.state === 'awaiting_authority' || snapshot.state === 'declined' ? { attemptState: attemptState(snapshot) } : {}),
      ...(!cardRetry && snapshot.action?.kind !== 'embedded' ? { sandboxPayment: true } : {}),
      ...(amounts ? amounts : {}),
      ...(includeElement && handoff ? { paymentHandoff: handoff } : {}),
    };
  }

  async function readOrder(orderRef: string) {
    const order = orders.get(orderRef);
    if (!order) return null;
    if (interactive && interactiveSnapshots.has(order.orderId)) {
      return interactiveSnapshots.get(order.orderId)!;
    }
    const result = await script.status(order);
    return result.ok ? result.value : null;
  }

  async function read(input: ActionInput) {
    const orderRef = typeof input.token === 'string' ? byToken.get(input.token) : undefined;
    if (orderRef === undefined || (input.orderRef !== undefined && orderRef !== input.orderRef)) return null;
    return readOrder(orderRef);
  }

  // The price-change script changes one shipping unit so the buyer can review the new total.
  const quote = (cart: unknown, input?: ActionInput) => {
    const validUntil = quoteScriptState.expired ? '1970-01-01T00:00:00.000Z' : null;
    const notAcceptableReason = quoteScriptState.emptySelection ? 'selection_empty'
      : quoteScriptState.unsellableLine ? 'selection_unsellable'
      : quoteScriptState.modeSwitchConflict ? 'mode_switch_conflict'
      : quoteScriptState.signInRequired ? 'sign_in_required'
      : quoteScriptState.priceMovement === 'pending_refresh' ? 'quote_price_changed'
      : null;
    return fixtureQuote(config, cart, clock, Number(priceChanged), undefined, {
      validUntil,
      notAcceptableReason,
      ...(input?.locale === 'en' || input?.locale === 'pl' ? { locale: input.locale } : {}),
      hasSubdivision: typeof input?.subdivisionCode === 'string' && input.subdivisionCode.trim() !== '',
      termsRevision: config.legal.revision,
    });
  };
  const checkoutScope = digest(JSON.stringify([config.id, sessionId]));
  // With delivery alignment the buyer pages sell only what the catalogue answers. The preview sells every configured product.
  if (config.purchase.deliveryAlignment) {
    const catalogue = { ok: true as const, value: { products: [...config.offer.products] } };
    actions['storefront.catalogue'] = async () => catalogue;
    Object.assign(bindings, { resolveSaleCatalogue: async () => catalogue } satisfies Partial<ApplicationBindings>);
  }
  actions['offer.validate'] = async input => {
    if (Array.isArray(input.promoCodes) && input.promoCodes.length) return refused('starter_promotion_codes_unsupported');
    if (quoteScriptState.quoteRefused) return refused('starter_quote_unavailable');
    const result = await quote(input.cart, input);
    return result.ok && options?.includeCheckoutScope !== false && input.checkoutScope === true
      ? success({ ...result.value, checkoutScope })
      : result;
  };
  if (elementSelection?.startsWith('state:account.')) {
    const effectiveTimeline = elementSelection === 'state:account.signed_in' ? timeline : elementSelection.slice('state:account.'.length);
    // The host chooses these bindings only after resolving an origin-scoped fixture session cookie.
    bindings.authenticate = async () => ({ customerRef: sessionId, principalRef: sessionId, operatorRef: null });
    const evId = (n: number) => `22222222-2222-4222-8222-${String(n).padStart(12, '0')}`;
    const iso = (offsetDays: number) => new Date(clock + offsetDays * 86_400_000).toISOString();
    const saveGen = digest(`offer:${sessionId}`);
    let localStatus: string | undefined, localNextCycleAt: string | null | undefined, pauseDetail: Record<string, unknown> | null = null;
    const lifecycleReply = (originalState: string, nextCycleAt: string | null, revision: string, evNum: number) => success({
      outcome: 'applied', actorId: '11111111-1111-4111-8111-111111111111', idempotencyKey: 'fixture', commandFingerprint: saveGen,
      subscriptionId: '11111111-1111-4111-8111-111111111111', originalState, nextCycleAt, revision, eventId: evId(evNum),
    });
    const buildEvents = (subId: string) => !effectiveTimeline ? [] : [
      { eventId: evId(1), eventType: 'subscription_activated', entityType: 'subscription', entityId: subId, occurredAt: iso(-14) },
      ...(effectiveTimeline === 'renewal_upcoming' ? [{ eventId: evId(2), eventType: 'renewal_upcoming', entityType: 'subscription', entityId: subId, occurredAt: iso(-2) }] : []),
      ...(effectiveTimeline === 'renewal_refused' || effectiveTimeline === 'repaired' ? [{ eventId: evId(2), eventType: 'renewal_upcoming', entityType: 'subscription', entityId: subId, occurredAt: iso(-4) }, { eventId: evId(3), eventType: 'renewal_refused', entityType: 'subscription', entityId: subId, occurredAt: iso(-2) }] : []),
      ...(effectiveTimeline === 'repaired' ? [{ eventId: evId(4), eventType: 'payment_repaired', entityType: 'subscription', entityId: subId, occurredAt: iso(-1) }] : []),
      ...(effectiveTimeline === 'delivery_late' ? [{ eventId: evId(2), eventType: 'delivery_late', entityType: 'subscription', entityId: subId, occurredAt: iso(-2) }, { eventId: evId(3), eventType: 'cycle_aligned', entityType: 'subscription', entityId: subId, occurredAt: iso(-1) }] : []),
    ];
    actions['account.read'] = async input => {
      const product = config.offer.products.find(item => item.permittedPurchaseModes.includes('subscription'));
      if (!product) return { ok: false, code: 'starter_fixture_subscription_product_required',
        fix: 'Use a store configuration with a product that permits subscription purchases.', docs: actionAdmissionDocs };
      const account = script.readAccount({ sku: product.sku, title: product.name[config.market.defaultLocale],
        cadenceDays: config.offer.defaultCadenceDays });
      if (!account) return refused('customer_session_required');
      const { subscriptionId, cadenceDays, line } = account;
      const parsed = accountSchemas.accountReadInput.safeParse(input);
      if (!parsed.success) return refused('starter_input_invalid');
      const { saveOfferFor } = parsed.data;
      if (saveOfferFor !== undefined && saveOfferFor !== subscriptionId) return refused('starter_subscription_not_found');
      const status = localStatus ?? account.status;
      const nextCycleAt = localNextCycleAt !== undefined ? localNextCycleAt
        : effectiveTimeline === 'delivery_late' ? iso(cadenceDays + 4) : account.nextCycleAt;
      const subscription = { subscriptionId, status, nextCycleAt, editCutoffAt: iso(cadenceDays - 3) };
      const refusedRenewal = effectiveTimeline === 'renewal_refused';
      const hasSaveOffer = Boolean(effectiveTimeline) && status !== 'cancelled';
      return success({
        profile: { clientId: 'fixture-customer', email: 'buyer@example.test', firstName: 'Jan', lastName: 'Kowalski', lifecycleStage: 'customer' },
        subscriptionControl: null,
        renewal: { subscriptions: [{ ...subscription, shippingSavedAddressId: null, blocker: null, pause: pauseDetail,
          winback: null, chargeAt: nextCycleAt, nextCharge: nextCycleAt ? { ...product.unitPrice, source: 'subscription_schedule', chargeAt: nextCycleAt } : null,
          promisedArrival: { available: false },
          action: refusedRenewal ? { subscriptionId: '11111111-1111-4111-8111-111111111111', orderId: null,
            blockedReason: 'payment_blocked', failureCause: 'method_dead', recoveryEligible: true, dueAt: iso(0), nextRetryAt: iso(1) } : null,
          payment: { healthState: refusedRenewal ? 'blocked' : 'healthy', unattendedChargeAuthorizedAt: iso(-14), stockWaitState: null },
          deliveryAlignment: effectiveTimeline === 'delivery_late' ? { state: 'protected' } : { state: 'aligned' },
          effectiveAddress: null, saveOfferGeneration: hasSaveOffer ? saveGen : null }] },
        ...(saveOfferFor !== undefined ? { saveOffer: !hasSaveOffer ? null : {
          subscriptionRef: subscriptionId, generation: saveGen, kind: 'pause', preselectedPausePreset: '1_month',
          pausePresets: [{ pausePreset: '2_weeks', duration: { unit: 'days', value: 14 } },
            { pausePreset: '1_month', duration: { unit: 'months', value: 1 } }, { pausePreset: 'indefinite', duration: { unit: 'indefinite' } }],
        } } : {}),
        subscriptionEditors: [{ ...subscription, cadenceDays, templateVersion: 1, recurringTotal: product.unitPrice,
          compositionConstraint: null, offerVersion: 'classic', canEditUpcomingPackage: !refusedRenewal && status === 'active',
          editBlockedReason: refusedRenewal ? 'payment_blocked' : null,
          lines: [{ lineId: `${subscriptionId}-line`, variantId: line.sku, sku: line.sku, title: line.title,
            qty: line.quantity, isAddon: false, sortOrder: 0, unitPrice: product.unitPrice, lineSubtotal: product.unitPrice }] }],
        accountEvents: buildEvents(subscriptionId), fullProjection: { ok: false, code: 'starter_account_projection_binding_required' },
      } satisfies OperationValue<'account.read'>);
    };
    actions['account.orders'] = async input => {
      const product = config.offer.products.find(item => item.permittedPurchaseModes.includes('subscription')) ?? config.offer.products[0]!;
      const allOrders = [
        { orderId: '33333333-3333-4333-8333-333333333333',
          status: effectiveTimeline === 'renewal_refused' ? 'pending_payment' : 'paid',
          total: product.unitPrice, createdAt: iso(-14), recoverableCheckout: effectiveTimeline === 'renewal_refused' },
        { orderId: '44444444-4444-4444-8444-444444444444',
          status: 'paid',
          total: product.unitPrice, createdAt: iso(-44), recoverableCheckout: false },
      ];
      const limit = typeof input.limit === 'number' && Number.isInteger(input.limit) ? Math.min(input.limit, 50) : undefined;
      const offset = typeof input.cursor === 'string' ? Number(input.cursor) || 0 : 0;
      const filtered = typeof input.statusFilter === 'string' && input.statusFilter
        ? allOrders.filter(o => o.status === input.statusFilter)
        : allOrders;
      if (limit !== undefined) {
        const slice = filtered.slice(offset, offset + limit);
        const nextCursor = offset + slice.length < filtered.length ? String(offset + slice.length) : null;
        return success({ orders: slice, nextCursor, totalCount: filtered.length });
      }
      return success({ orders: [allOrders[0]!] });
    };
    actions['account.orderDetail'] = async input => {
      const orderRef = typeof input.orderRef === 'string' ? input.orderRef : '33333333-3333-4333-8333-333333333333';
      const product = config.offer.products.find(item => item.permittedPurchaseModes.includes('subscription')) ?? config.offer.products[0]!;
      return success({
        order: {
          orderId: orderRef,
          orderRef,
          orderNumber: `OL-${orderRef.slice(0, 6).toUpperCase()}`,
          status: effectiveTimeline === 'renewal_refused' ? 'pending_payment' : 'paid',
          paymentStatus: effectiveTimeline === 'renewal_refused' ? 'failed' : 'settled',
          fulfillmentStatus: effectiveTimeline === 'delivery_late' ? 'delivered' : 'in_transit',
          total: product.unitPrice,
          subtotal: product.unitPrice,
          discount: { amountMinor: 0, currency: product.unitPrice.currency },
          shipping: { amountMinor: 0, currency: product.unitPrice.currency },
          tax: { amountMinor: 0, currency: product.unitPrice.currency },
          createdAt: iso(-14),
          recoverableCheckout: effectiveTimeline === 'renewal_refused',
          lines: [{
            lineId: `${orderRef}-line-1`,
            skuId: product.sku,
            title: product.name[config.market.defaultLocale],
            quantity: 1,
            unitPrice: product.unitPrice,
            total: product.unitPrice,
          }],
          fulfillment: {
            fulfillmentOrderId: '55555555-5555-4555-8555-555555555555',
            status: effectiveTimeline === 'delivery_late' ? 'delivered' : 'in_transit',
            trackingNumber: 'TRK-FIXTURE-001',
            trackingUrl: null,
            trackingTimeline: [
              { eventType: 'label_created', label: 'Label created', occurredAt: iso(-12) },
              { eventType: effectiveTimeline === 'delivery_late' ? 'delivered' : 'in_transit',
                label: effectiveTimeline === 'delivery_late' ? 'Delivered' : 'In transit', occurredAt: iso(-2) },
            ],
          },
          ...(effectiveTimeline === 'activation_gap'
            ? { paidActivationGaps: [{ orderId: orderRef, paidAt: iso(-14) }] } : {}),
        },
      });
    };
    actions['account.paymentMethods'] = async () => success({
      methods: [{ id: '66666666-6666-4666-8666-666666666666', brand: 'card', last4: '4242', expMonth: 12, expYear: 2029, isDefault: null }],
      setupAvailable: false,
    });
    actions['account.paymentMethodSetup'] = async () => success({
      status: 'unconfigured', reasonCode: 'native_prepared_attempt_store_unsupported',
    });
    actions['account.deliveryAlignmentConfirm'] = async () => refused('delivery_alignment_replacement_not_delivered');
    actions['subscription.command'] = async input => {
      if (input.action === 'pause') { localStatus = 'paused'; pauseDetail = { pausePreset: input.pausePreset ?? '1_month', pauseStartedAt: iso(0), pauseEndsAt: iso(30) }; }
      else if (input.action === 'resume') { localStatus = 'active'; pauseDetail = null; }
      else if (input.action === 'skip') localNextCycleAt = iso(config.offer.defaultCadenceDays * 2);
      else if (input.action === 'slide' && typeof input.newNextCycleAt === 'string') localNextCycleAt = input.newNextCycleAt;
      return lifecycleReply(localStatus ?? 'active', localNextCycleAt ?? iso(config.offer.defaultCadenceDays), '1', 9);
    };
    actions['subscription.cancelDirect'] = async () => { localStatus = 'cancelled'; return lifecycleReply('cancelled', null, '2', 10); };
    actions['subscription.acceptSaveOffer'] = async input => {
      localStatus = input.kind === 'pause' ? 'paused' : 'active';
      return lifecycleReply(localStatus, iso(config.offer.defaultCadenceDays), '2', 11);
    };
    actions['subscription.cancelFeedback'] = async () => success({ status: 'recorded' });
  }
  actions['checkout.create'] = async (input, { commandKey, checkoutScope: reviewedScope }) => {
    if (Array.isArray(input.promoCodes) && input.promoCodes.length) return refused('starter_promotion_codes_unsupported');
    if (reviewedScope !== undefined && reviewedScope !== checkoutScope) return refused('starter_checkout_review_session_changed');
    const recorded = commands.get(commandKey);
    const exclusive = config.purchase.taxBasis === 'tax_exclusive';
    const selection = exclusive ? parseCart(config.id, input.cart) : undefined;
    if (selection && !selection.ok) return refused(selection.issues[0]!.code);
    const selected = selection && selectionKey(selection.cart);
    // A changed selection follows current admission, even under update_in_place.
    // Pricing for the latest accepted selection cannot replace its frozen amounts.
    const retainedSelection = recorded && exclusive && selected === recorded.selection;
    const acceptedPrice = priceChanged;
    const resultQuote = retainedSelection ? undefined : await quote(input.cart, input);
    if (resultQuote && !resultQuote.ok) return resultQuote;
    if ((resultQuote?.value.mode ?? (isRecord(input.cart) ? input.cart.mode : undefined)) === 'subscription'
      && input.acquisitionCapability !== ACQUISITION_TERMS_CAPABILITY)
      return refused('acquisition_terms_capability_required');
    if (typeof input.email !== 'string' || input.email.length > config.purchase.inputLimits.email
      || !/^[\x21-\x7e]+@[\x21-\x7e]+$/u.test(input.email)) return refused('starter_email_invalid');
    if (input.termsAccepted !== true || input.termsRevision !== config.legal.revision) return refused('starter_terms_required');
    const emailSubject = input.email.trim().toLowerCase();
    const subject = recorded?.subject ?? (options?.isolateOrders ? `${emailSubject}:${commandKey}` : emailSubject);
    const fingerprint = digest(JSON.stringify(input, (_key, value: unknown) => isRecord(value)
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) : value));
    // Once admitted, the fixture script owns replay and changed-payload policy.
    if (!recorded && resultQuote) {
      const reviewedTotal = operationTypes['checkout.create'].input.shape.expectedTotal.safeParse(input.expectedTotal, { jitless: true });
      if (!reviewedTotal.success) {
        return { ok: false, ...fixtureRefusal('starter_expected_total_required',
          'Checkout received a missing or invalid expectedTotal.',
          'A fresh checkout requires the displayed amountMinor as a nonnegative safe integer and currency as three uppercase letters.',
          'Submit the displayed amountMinor and currency in expectedTotal.', 'Retry checkout with the corrected request.') };
      }
      const total = resultQuote.value.expectedTotal;
      if (!matchesExpectedTotal(reviewedTotal.data, total)) {
        return { ok: false, ...fixtureRefusal('starter_quote_price_changed',
          `Checkout received ${reviewedTotal.data.amountMinor} ${reviewedTotal.data.currency}; the current quote is ${total.amountMinor} ${total.currency} (minor units).`,
          'The submitted total differs from the payable quote.',
          'Refresh the quote and re-accept the displayed total.', 'Retry checkout after accepting the refreshed total.') };
      }
      if (resultQuote.value.purchaseSelection && input.quoteAcceptance !== resultQuote.value.quoteAcceptance) {
        return refused('starter_quote_refresh_required');
      }
    }
    const result = await script.create({ subject, commandKey, fingerprint, consentAccepted: true, priceAccepted: acceptedPrice });
    if (!result.ok) {
      if (result.code === 'storefront_fixture_price_changed') {
        priceChanged = true;
        return refused('starter_quote_price_changed');
      }
      return refused(result.code === 'storefront_fixture_payload_changed' ? 'starter_checkout_changed' : result.code);
    }
    commands.set(commandKey, selected === undefined ? { subject } : { subject, selection: selected });
    const initialAmounts = !result.replayed && resultQuote ? amountsOf(resultQuote.value) : undefined;
    return success(present(result.value, true, true, initialAmounts), result.replayed);
  };

  actions['checkout.continuation'] = async (input, { commandKey }) => {
    if (input.checkoutScope !== undefined && input.checkoutScope !== checkoutScope) return refused('starter_checkout_session_changed');
    if (input.action !== 'resume' && input.action !== 'abandon') return refused('starter_input_invalid');
    const subject = commands.get(commandKey)?.subject;
    const order = subject === undefined ? null : await script.status({ subject, commandKey });
    if (!order?.ok) return input.action === 'resume' ? refused('starter_checkout_not_found') : success({ abandoned: false, ...(input.checkoutScope === undefined ? {} : { checkoutScope }) });
    const view = present(order.value, input.action === 'resume', input.action === 'resume');
    if (input.action === 'resume') return view.status === 'expired'
      ? refused('starter_checkout_not_payable')
      // The host attests the review it accepted at create, so a resumed payment form opens without a second assent.
      : success({ ...view, ...(view.paymentHandoff ? { originalReviewAccepted: true as const } : {}) }, true);
    if (view.status === 'paid') return refused('starter_checkout_paid');
    return view.status === 'expired' ? success({ abandoned: false, orderRef: view.orderRef, status: view.status })
      : refused('starter_checkout_not_abandonable');
  };

  actions['checkout.read'] = async input => {
    const snapshot = await read(input);
    if (!snapshot) return unavailable();
    return snapshot.state === 'recovery_link_expired' ? expired() : success(present(snapshot, false, true));
  };
  actions['checkout.recovery'] = async input => {
    const snapshot = input.action === 'inspect' ? await read(input) : null;
    if (!snapshot) return unavailable();
    // Let the status reader continue to the order and attempt reads. A refusal stops its polling loop.
    return snapshot.state === 'recovery_link_expired' ? expired() : success({ recoverable: false });
  };
  actions['checkout.payment'] = async input => {
    const snapshot = input.action === 'inspect' ? await read(input) : null;
    if (!snapshot) return unavailable();
    if (snapshot.state === 'recovery_link_expired') return expired();
    if (snapshot.attemptId === null) return success({ methodKey: null });
    const canRetry = snapshot.attemptStatus === 'failed';
    const action = resumesHandoff && snapshot.attemptStatus === 'requires_action' ? snapshot.action : null;
    return success({ orderRef: digest(snapshot.orderId), attemptRef: digest(snapshot.attemptId),
      state: attemptState(snapshot), methodKey: 'primary', canInlineRetry: canRetry && !cardRetry,
      ...(canRetry && cardRetry ? { canCardRetry: true } : {}),
      ...(action ? { action } : {}) });
  };

  async function pay(snapshot: Snapshot | null, input: ActionInput, commandKey: string, inlineRetry = false): Promise<ActionResult> {
    if (!snapshot) return unavailable();
    const key = JSON.stringify([snapshot.orderId, commandKey]);
    const fingerprint = JSON.stringify([input.expectedAttemptRef, input.executionRail, input.methodKey, input.retryRequestId]);
    const prior = paymentCommands.get(key);
    if (prior !== undefined && prior !== fingerprint) return refused('starter_checkout_changed');
    if (prior === undefined) {
      if (present(snapshot).status !== 'pending_payment') return refused('starter_checkout_not_payable');
      if (input.expectedAttemptRef !== undefined && (!snapshot.attemptId || digest(snapshot.attemptId) !== input.expectedAttemptRef
        || (inlineRetry && snapshot.attemptStatus !== 'failed'))) {
        return refused('starter_checkout_changed');
      }
      paymentCommands.set(key, fingerprint);
    }
    const result = await script.pay({ subject: snapshot.subject, orderId: snapshot.orderId, commandKey,
      ...(cardRetry ? { actionKind: 'embedded' } : {}) });
    if (!result.ok) return refused(result.code);
    let { value } = result;
    const { replayed } = result;
    if (interactive && interactiveSnapshots.has(snapshot.orderId)) {
      const priorSnapshot = interactiveSnapshots.get(snapshot.orderId)!;
      if (priorSnapshot.attemptStatus === 'failed' || priorSnapshot.attemptId === null) {
        const nextAttemptId = `${priorSnapshot.orderId}-interactive-attempt-${paymentCommands.size}`;
        const updatedSnapshot: Snapshot = {
          ...priorSnapshot,
          state: 'awaiting_payment',
          attemptId: nextAttemptId,
          attemptStatus: 'requires_action',
          action: cardRetry
            ? { kind: 'embedded', provider: 'fixture', actionToken: `${nextAttemptId}-action` }
            : { kind: 'redirect', url: `https://fixture.invalid/payment/${encodeURIComponent(nextAttemptId)}` },
        };
        interactiveSnapshots.set(snapshot.orderId, updatedSnapshot);
        value = updatedSnapshot;
      } else {
        value = priorSnapshot;
      }
    }
    const attempt = inlineRetry && value.attemptId ? { attemptRef: digest(value.attemptId), state: attemptState(value) } : {};
    return success({ ...present(value), ...(cardRetry ? {} : { action: value.action }), ...attempt }, replayed);
  }
  actions['checkout.tokenPay'] = async (input, { commandKey }) => pay(await read(input), input, commandKey);
  actions['checkout.inlineRetry'] = async (input, { commandKey }) => {
    if (typeof input.orderRef !== 'string' || typeof input.expectedAttemptRef !== 'string'
      || typeof input.retryRequestId !== 'string' || !input.retryRequestId.trim()) return refused('starter_input_invalid');
    // The active fixture session owns the order referenced by the inline form.
    return pay(await readOrder(input.orderRef), input, commandKey, true);
  };

  const simulate: ActionBinding = async (input, { commandKey }) => {
    const snapshot = await read(input);
    if (!snapshot) return unavailable();
    const key = JSON.stringify([snapshot.orderId, commandKey]);
    const fingerprint = JSON.stringify([input.outcome, input.attemptRef]);
    const prior = outcomes.get(key);
    if (prior) return prior.fingerprint === fingerprint ? prior.answer : refused('starter_checkout_changed');
    if (present(snapshot).status !== 'pending_payment') return unavailable();
    if (input.attemptRef !== undefined && (!snapshot.attemptId || digest(snapshot.attemptId) !== input.attemptRef)) return unavailable();
    if (interactive) {
      if (snapshot.state === 'recovery_link_expired') {
        return refused('starter_recovery_expired');
      }
      if (snapshot.attemptStatus === 'failed' || cardRetry || snapshot.action?.kind === 'embedded'
        || (input.outcome !== 'captured' && input.outcome !== 'refused' && input.outcome !== 'expired' && input.outcome !== 'indeterminate')) {
        return refused('storefront_fixture_outcome_refused');
      }
      const answer = (async () => {
        let base = snapshot;
        if (base.attemptId === null) {
          const paid = await script.pay({ subject: base.subject, orderId: base.orderId, commandKey });
          if (paid.ok) base = paid.value;
        }
        const nextSnapshot: Snapshot = {
          ...base,
          attemptId: base.attemptId ?? `${base.orderId}-interactive-attempt`,
          updatedAt: new Date(clock).toISOString(),
          state: input.outcome === 'captured' ? 'paid'
            : input.outcome === 'refused' ? 'declined'
            : input.outcome === 'expired' ? 'expired'
            : 'awaiting_authority',
          attemptStatus: input.outcome === 'captured' ? 'succeeded'
            : input.outcome === 'indeterminate' ? 'processing'
            : 'failed',
          action: input.outcome === 'indeterminate' ? base.action : null,
        };
        interactiveSnapshots.set(snapshot.orderId, nextSnapshot);
        return success(present(nextSnapshot, false, true));
      })();
      outcomes.set(key, { fingerprint, answer });
      return answer;
    }
    const supported = script.outcomes.capabilities;
    const outcome = input.outcome === 'refused' ? 'declined' : input.outcome === 'indeterminate' ? 'pending'
      : input.outcome === 'captured' ? supported.find(value => value === 'activation_pending' || value === 'settled_after_element_return'
        || value === (snapshot.attemptStatus === 'processing' ? 'settled_after_pending' : 'settled')) : undefined;
    if (!outcome || !supported.includes(outcome)) return refused('storefront_fixture_outcome_refused');
    const answer = (async () => {
      if (snapshot.attemptId === null) await script.pay({ subject: snapshot.subject, orderId: snapshot.orderId, commandKey });
      try { await script.outcomes.produce(outcome, { subject: snapshot.subject }); }
      catch { return refused('storefront_fixture_outcome_refused'); }
      const current = await script.status(snapshot);
      return current.ok ? success(present(current.value)) : refused(current.code);
    })();
    outcomes.set(key, { fingerprint, answer });
    return answer;
  };
  actions['payment.simulate'] = simulate;
  actions['checkout.paymentSimulate'] = simulate;

  const fixtureSessions = createSessions(false);
  const previousAuthenticate = bindings.authenticate;
  bindings.authenticate = async request => {
    const found = await Promise.resolve(fixtureSessions.read(request));
    if (found?.session.kind === 'operator') {
      return {
        customerRef: null,
        operatorRef: found.session.principalId,
        principalRef: found.session.principalId,
        sessionToken: found.token,
      };
    }
    if (found?.session.kind === 'customer') {
      return {
        customerRef: found.session.principalId,
        operatorRef: null,
        principalRef: found.session.principalId,
        sessionToken: found.token,
      };
    }
    return previousAuthenticate(request);
  };

  // Fixture-mode stateful in-memory store for Round 2 Admin OMS & Operations Workspace.
  const fxIso = (offsetDays: number) => new Date(clock + offsetDays * 86_400_000).toISOString();
  const fxOrder1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
  const fxOrder2 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2';
  const fxClient1 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1';
  const fxSub1 = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1';
  const fxOpId1 = 'dddddddd-dddd-4ddd-8ddd-ddddddddddd1';
  const fxAdmin1 = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1';
  const fxReturn1 = 'ffffffff-ffff-4fff-8fff-fffffffffff1';
  const fxOutbox1 = '99999999-9999-4999-8999-999999999991';
  const fxDsar1 = '77777777-7777-4777-8777-777777777771';
  const fxCurrency = config.market.currency;
  const fxProduct = config.offer.products[0]!;
  const fxUnitMinor = fxProduct.unitPrice.amountMinor;

  const fxHolds: Array<{ id: string; orderId: string; status: 'active' | 'released'; reason: StoreConfig['orderControls']['holdReasons'][number]['code']; note: string | null; createdAt: string; releasedAt: string | null }> = [
    { id: '12121212-1212-4121-8121-121212121212', orderId: fxOrder2, status: 'active', reason: 'manual_support', note: 'Address verification needed', createdAt: fxIso(-2), releasedAt: null },
  ];
  const fxOps: Array<{ id: string; orderId: string; type: 'hold_created' | 'support_note'; holdId: string | null; actorUserId: string | null; occurredAt: string; payload: Record<string, unknown> }> = [
    { id: '23232323-2323-4232-8232-232323232323', orderId: fxOrder2, type: 'hold_created', holdId: '12121212-1212-4121-8121-121212121212', actorUserId: fxAdmin1, occurredAt: fxIso(-2), payload: { reason: 'manual_support' } },
  ];
  let fxCustomerEmail = 'buyer@example.test';
  let fxSubStatus = 'active';
  let fxSubNextCycleAt: string | null = fxIso(14);
  let fxDunningQueued = false;
  let fxReturnStatus: 'requested' | 'approved' | 'rejected' | 'refund_recorded' = 'requested';
  let fxDsarStatus = 'pending';
  const fxOperators: Array<{ principalId: string; email: string; role: string; membershipState: string; invitationPhase: string | null; createdAt: string }> = [
    { principalId: fxAdmin1, email: 'admin@example.test', role: 'admin', membershipState: 'active', invitationPhase: null, createdAt: fxIso(-30) },
  ];

  const makeFxMoney = (amountMinor: number) => ({ amountMinor, currency: fxCurrency });
  const makeFxSummaryCounts = (items: Array<{ activeHoldCount: number; paymentStatus: string }>) => ({
    needsAttention: items.filter(i => i.activeHoldCount > 0 || i.paymentStatus === 'failed').length,
    activeHold: items.filter(i => i.activeHoldCount > 0).length,
    readyForFulfillment: items.filter(i => i.activeHoldCount === 0 && i.paymentStatus === 'succeeded').length,
    paymentIssues: items.filter(i => i.paymentStatus === 'failed').length,
    inventoryRisk: 0,
    fulfillmentBlocked: items.filter(i => i.activeHoldCount > 0).length,
    fulfillmentExceptions: 0,
    invoiceIssues: 0,
  });

  const fxOrdersData = () => {
    const base: Array<{
      orderId: string;
      orderNumber: string;
      status: 'paid' | 'pending_payment' | 'fulfilled';
      mode: 'one_time' | 'subscription_cycle';
      paymentStatus: 'succeeded' | 'failed';
      fulfillmentStatus: 'packed' | 'label_created' | null;
      createdAt: string;
    }> = [
      { orderId: fxOrder1, orderNumber: 'OL-1001', status: 'paid', mode: 'subscription_cycle', paymentStatus: 'succeeded', fulfillmentStatus: 'packed', createdAt: fxIso(-1) },
      { orderId: fxOrder2, orderNumber: 'OL-1002', status: 'pending_payment', mode: 'subscription_cycle', paymentStatus: 'failed', fulfillmentStatus: null, createdAt: fxIso(-2) },
    ];
    return base.map(o => {
      const holds = fxHolds.filter(h => h.orderId === o.orderId);
      const activeHolds = holds.filter(h => h.status === 'active');
      const money = makeFxMoney(fxUnitMinor);
      return {
        orderId: o.orderId,
        orderNumber: o.orderNumber,
        clientId: fxClient1,
        customer: { id: fxClient1, email: fxCustomerEmail, firstName: 'Jan', lastName: 'Kowalski', phone: null, lifecycleStage: 'customer' },
        status: o.status,
        mode: o.mode,
        paymentMethodLabel: 'Card',
        paymentProvider: 'sandbox',
        paymentStatus: o.paymentStatus,
        inventoryStatus: 'reserved' as const,
        fulfillmentStatus: o.fulfillmentStatus,
        customerFulfillmentStep: o.fulfillmentStatus === 'packed' ? 'packing' as const : 'accepted' as const,
        accountingStatus: 'not_requested',
        providerOpsStatus: 'none',
        providerOpsSla: null,
        providerOrderId: null,
        attentionReason: (activeHolds.length > 0 ? 'active_hold' : o.paymentStatus === 'failed' ? 'payment_required' : 'none') as 'active_hold' | 'payment_required' | 'none',
        nextAction: (activeHolds.length > 0 ? 'release_hold' : o.paymentStatus === 'failed' ? 'review_payment' : 'none') as 'release_hold' | 'review_payment' | 'none',
        activeHoldCount: activeHolds.length,
        activeHoldReasons: activeHolds.map(h => h.reason),
        fulfillmentHealthDigest: { healthStatus: 'ok' as const, attentionReasons: [] },
        total: money,
        pricingSummary: {
          subtotal: money,
          productDiscount: makeFxMoney(0),
          shipping: makeFxMoney(0),
          shippingDiscount: makeFxMoney(0),
          discountTotal: makeFxMoney(0),
          finalTotal: money,
          source: 'order_columns' as const,
        },
        createdAt: o.createdAt,
        updatedAt: o.createdAt,
      };
    });
  };

  const matchingOrders = (payload: ActionInput) => {
    let items = fxOrdersData();
    const search = typeof payload.search === 'string' ? payload.search.trim().toLowerCase() : '';
    const status = typeof payload.status === 'string' ? payload.status : '';
    if (status) items = items.filter(i => i.status === status);
    if (search) items = items.filter(i => (i.orderNumber ?? '').toLowerCase().includes(search) || i.orderId.includes(search) || (i.customer?.email ?? '').toLowerCase().includes(search));
    if (payload.mode) items = items.filter(i => i.mode === payload.mode);
    if (typeof payload.from === 'string') items = items.filter(i => Date.parse(i.createdAt) >= Date.parse(String(payload.from)));
    if (typeof payload.to === 'string') items = items.filter(i => Date.parse(i.createdAt) <= Date.parse(String(payload.to)));
    return payload.sort === 'created_asc' || payload.sort === 'updated_asc' ? items.reverse() : items;
  };
  actions['operator.omsListOrders'] = async payload => {
    const matches = matchingOrders(payload);
    const page = Number(payload.page ?? 1), pageSize = Number(payload.pageSize ?? 25);
    const items = matches.slice((page - 1) * pageSize, page * pageSize);
    const paid = items.filter(i => i.paymentStatus === 'succeeded');
    const gmv = paid.reduce((sum, i) => sum + i.total.amountMinor, 0);
    return success({
      contractVersion: COMMERCE_CONTRACT_VERSION,
      orders: items,
      summaryCounts: makeFxSummaryCounts(items),
      summaryTotals: {
        gmv: makeFxMoney(gmv),
        aov: makeFxMoney(paid.length ? Math.round(gmv / paid.length) : 0),
        orderCount: paid.length,
        paidSubscriptionCycleCount: paid.filter(i => i.mode === 'subscription_cycle').length,
      },
      totalCount: matches.length, page, pageSize,
    });
  };

  actions['operator.omsGetOrderDetail'] = async payload => {
    const orderId = typeof payload.orderId === 'string' ? payload.orderId : fxOrder1;
    const item = fxOrdersData().find(o => o.orderId === orderId);
    if (!item) return refused('starter_order_not_found');
    const holds = fxHolds.filter(h => h.orderId === orderId);
    const operations = fxOps.filter(op => op.orderId === orderId);
    const activeHolds = holds.filter(h => h.status === 'active');
    const money = item.total;
    const zero = makeFxMoney(0);
    return success({
      contractVersion: COMMERCE_CONTRACT_VERSION,
      order: {
        ...item,
        ...(orderId === fxOrder1 ? {
          purchaseLines: [
            { lineKey: 'b1_1_1', sku: 'A', quantity: 1, mode: 'subscription', cadenceDays: 28 },
            { lineKey: 'b1_1_2', sku: 'B', quantity: 1, mode: 'subscription', cadenceDays: 28 },
            { lineKey: 'extra', sku: 'A', quantity: 1, mode: 'one_time' },
          ],
          bundleComponents: ['b1_1_1', 'b1_1_2'].map(lineKey => ({ lineKey, bundleCode: 'PAIR', bundleLineKey: 'set', bundleIndex: 1 })),
          paymentEvents: [{ outcome: 'captured', occurredAt: item.createdAt }],
        } : {}),
        shippingAddress: { id: '31313131-3131-4313-8313-313131313131', label: 'Home', line1: '100 Fixture Ave', line2: null, city: 'Warsaw', postalCode: '00-001', country: config.market.country, recipientName: 'Jan Kowalski', contactPhone: null, companyName: null, taxId: null, deliveryNotes: null, courierInstructions: null },
        billingAddress: null,
        deliverySelection: null,
        lines: [{
          id: '41414141-4141-4414-8414-414141414141',
          skuId: '51515151-5151-4515-8515-515151515151',
          sku: fxProduct.sku,
          title: fxProduct.name[config.market.defaultLocale],
          quantity: 1,
          unitPrice: money,
          total: money,
          discountAllocated: zero,
          effectiveTotal: money,
          effectiveNet: money,
          vatRateBps: 0,
          productSnapshot: {},
          variantSnapshot: null,
        }],
        groups: [{ cadenceDays: 28, subscriptionId: fxSub1, cycleId: null, status: orderId === fxOrder1 ? 'active' : null,
          subscriptionStatus: fxSubStatus, nextCycleAt: fxSubStatus === 'active' ? fxSubNextCycleAt : null }],
        subscription: { subscriptionId: fxSub1, subscriptionCycleId: orderId === fxOrder1 ? '71717171-7171-4717-8717-717171717171' : null,
          subscriptionCycleStatus: orderId === fxOrder1 ? 'paid' : null,
          nextCycleAt: fxSubStatus === 'active' ? fxSubNextCycleAt : null, cyclePaidAt: null },
        fulfillmentEligibility: { allowed: activeHolds.length === 0 && item.paymentStatus === 'succeeded', reason: activeHolds.length > 0 ? 'active_hold' : null },
        inventory: { status: 'reserved' as const, reservationId: null, reservationStatus: 'reserved' as const, expiresAt: null, locationId: null, locationCode: null },
        fulfillment: {
          fulfillmentOrderId: item.fulfillmentStatus ? '61616161-6161-4616-8616-616161616161' : null,
          status: item.fulfillmentStatus,
          providerKind: item.fulfillmentStatus ? 'standard' : null,
          latestOperationType: item.fulfillmentStatus ? 'packed' : null,
          latestOperationAt: item.createdAt,
          providerTrackingId: null,
          trackingUrl: null,
          carrierKind: null,
          service: null,
          trackingReferences: [],
          trackingTimeline: [],
          providerEvidence: [],
        },
        fulfillmentHealth: {
          healthStatus: 'ok' as const,
          attentionReasons: [],
          oldestAgeSeconds: null,
          opaqueIds: { orderId, fulfillmentOrderId: null, outboxEventId: null, dispatchRefFulfillmentOrderId: null, latestEvidenceFulfillmentOrderId: null },
        },
        accounting: { status: 'not_requested', invoiceId: null, invoiceRef: null, providerKind: null, providerInvoiceNumber: null, outboxStatus: null, outboxAttemptCount: null, outboxNextAttemptAt: null, outboxLastError: null, recoveryGuidance: 'none' as const, updatedAt: null },
        actionEligibility: {
          addNote: { allowed: true, reason: null },
          createHold: { allowed: !activeHolds.length, reason: activeHolds.length ? 'order_already_on_hold' : null },
          releaseHold: { allowed: activeHolds.length > 0, reason: activeHolds.length > 0 ? null : 'no_active_hold' },
          createFulfillment: { allowed: activeHolds.length === 0 && item.paymentStatus === 'succeeded', reason: activeHolds.length > 0 ? 'active_hold' : null },
          updateShippingAddress: { allowed: item.status !== 'fulfilled', reason: null },
          recordLabel: { allowed: item.fulfillmentStatus === 'packed', reason: null },
          handOff: { allowed: item.fulfillmentStatus === 'label_created', reason: null },
          recordTrackingEvent: { allowed: false, reason: 'not_handed_over' },
          cancelFulfillment: { allowed: Boolean(item.fulfillmentStatus), reason: null },
          cancelOrder: { allowed: false, reason: 'starter_binding_unavailable' },
          markRefunded: { allowed: false, reason: 'starter_binding_unavailable' },
        },
        holds,
        operations,
        payment: { intentId: orderId === fxOrder1 ? '72727272-7272-4727-8727-727272727272' : null, paymentId: null, status: item.paymentStatus, activeAttemptId: null, providerPaymentId: null, updatedAt: item.createdAt },
        paymentAttempts: [],
        paymentTransitions: [],
        communicationDeliveries: [],
      },
    });
  };

  actions['operator.omsAddNote'] = async (payload, context) => {
    const orderId = String(payload.orderId);
    const id = randomUUID();
    const op = {
      id,
      orderId,
      type: 'support_note' as const,
      holdId: null,
      actorUserId: context.actor.operatorRef ?? fxAdmin1,
      occurredAt: new Date().toISOString(),
      payload: { note: String(payload.note), visibility: payload.visibility === 'customer' ? 'customer' : 'internal' },
    };
    fxOps.unshift(op);
    return success({ contractVersion: COMMERCE_CONTRACT_VERSION, operation: op, replayed: false });
  };

  actions['operator.omsExportCsv'] = async payload => {
    const items = matchingOrders(payload);
    const totalCount = payload.mode === 'subscription_cycle' && payload.status === 'refunded' ? 5001 : items.length;
    try {
      const csv = formatOmsOrdersCsv(items, { totalCount });
      return success({ filename: 'oms-orders-fixture.csv', contentType: 'text/csv; charset=utf-8' as const, rowCount: items.length, csv });
    } catch (error) {
      if (error instanceof OmsExportRowLimitExceededError) return refused(error.code);
      throw error;
    }
  };

  actions['operator.hold'] = async payload => {
    const choice = config.orderControls.holdReasons.find(item => item.code === payload.reason);
    if (!choice) return refused('starter_input_invalid');
    const hold = { id: randomUUID(), orderId: String(payload.orderRef), status: 'active' as const, reason: choice.code,
      note: typeof payload.note === 'string' ? payload.note : null, createdAt: fxIso(0), releasedAt: null };
    fxHolds.unshift(hold);
    return success({ contractVersion: COMMERCE_CONTRACT_VERSION, hold, operationId: randomUUID(), replayed: false });
  };
  actions['operator.release'] = async payload => {
    const holdRef = String(payload.holdRef);
    const h = fxHolds.find(item => item.id === holdRef);
    if (!h) return refused('starter_order_hold_conflict');
    h.status = 'released';
    h.releasedAt = fxIso(0);
    return success({ contractVersion: COMMERCE_CONTRACT_VERSION, hold: h, operationId: randomUUID(), replayed: false });
  };

  actions['operator.customersList'] = async () => success({
    customers: [{ customerId: fxClient1, email: fxCustomerEmail, firstName: 'Jan', lastName: 'Kowalski', phone: null, lifecycleStage: 'customer', subscriptionCount: 1, orderCount: 2, createdAt: fxIso(-30) }],
    totalCount: 1,
    page: 1,
    pageSize: 25,
  });
  actions['operator.customerDetail'] = async () => success({
    customer: { customerId: fxClient1, principalId: fxClient1, email: fxCustomerEmail, firstName: 'Jan', lastName: 'Kowalski', phone: null, lifecycleStage: 'customer', createdAt: fxIso(-30) },
    subscriptions: [{ subscriptionId: fxSub1, revision: digest(JSON.stringify([fxSub1, fxSubStatus, fxSubNextCycleAt])), status: fxSubStatus, cadenceDays: config.offer.defaultCadenceDays, nextCycleAt: fxSubNextCycleAt }],
    orders: fxOrdersData().map(o => ({ orderId: o.orderId, orderNumber: o.orderNumber, status: o.status, totalMinor: o.total.amountMinor, currency: o.total.currency, createdAt: o.createdAt })),
    consent: { marketingEmail: null },
  });
  actions['operator.customerCorrectEmail'] = async payload => {
    const previousEmail = fxCustomerEmail;
    fxCustomerEmail = String(payload.newEmail).trim().toLowerCase();
    await Promise.resolve(fixtureSessions.revokeByPrincipal(fxClient1));
    return success({ customerId: String(payload.customerId), previousEmail, email: fxCustomerEmail, sessionsRevoked: true });
  };

  actions['operator.subscriptionPause'] = async () => { fxSubStatus = 'paused'; return success({ subscriptionId: fxSub1, status: fxSubStatus, nextCycleAt: fxSubNextCycleAt, updated: true as const }); };
  actions['operator.subscriptionResume'] = async () => { fxSubStatus = 'active'; return success({ subscriptionId: fxSub1, status: fxSubStatus, nextCycleAt: fxSubNextCycleAt, updated: true as const }); };
  actions['operator.subscriptionCancel'] = async () => { fxSubStatus = 'cancelled'; return success({ subscriptionId: fxSub1, status: fxSubStatus, nextCycleAt: fxSubNextCycleAt, updated: true as const }); };
  actions['operator.subscriptionNextDate'] = async payload => { fxSubNextCycleAt = String(payload.nextCycleAt); return success({ subscriptionId: fxSub1, status: fxSubStatus, nextCycleAt: fxSubNextCycleAt, updated: true as const }); };

  actions['operator.dunningList'] = async () => success({
    items: [{ operationId: fxOpId1, subscriptionId: fxSub1, cycleId: null, customerEmail: fxCustomerEmail,
      state: fxDunningQueued ? 'retry_queued' : 'retry_scheduled', failureCode: 'soft_retryable', issue: fxDunningQueued ? 'unresolved' : 'transient', netFixed: false, attemptCount: 2,
      retryEligible: !fxDunningQueued, nextRetryAt: fxDunningQueued ? null : fxIso(-1), updatedAt: fxIso(-1) }],
    totalCount: 1,
    page: 1,
    pageSize: 25,
  });
  actions['operator.dunningRetry'] = async payload => { fxDunningQueued = true; return success({ operationId: String(payload.operationId), status: 'retry_queued', queued: true }); };

  actions['operator.adminList'] = async () => success({ operators: fxOperators });
  actions['operator.adminInvite'] = async payload => {
    const item = { principalId: randomUUID(), email: String(payload.email).trim().toLowerCase(), role: String(payload.role ?? 'admin'), membershipState: 'invited', invitationPhase: 'invited', createdAt: fxIso(0) };
    fxOperators.unshift(item);
    return success({ principalId: item.principalId, email: item.email, role: item.role, membershipState: 'invited' });
  };
  actions['operator.adminRemove'] = async payload => {
    const idx = fxOperators.findIndex(o => o.principalId === payload.principalId);
    if (idx >= 0) fxOperators[idx] = { ...fxOperators[idx]!, membershipState: 'revoked' };
    await Promise.resolve(fixtureSessions.revokeByPrincipal(String(payload.principalId)));
    return success({ principalId: String(payload.principalId), membershipState: 'revoked', sessionsRevoked: true });
  };
  actions['operator.workspaceMetadata'] = async (_payload, context) => success({
    operator: { principalId: context.actor.operatorRef ?? fxAdmin1, email: 'admin@example.test', role: 'admin' },
    capabilities: { returns: true, communications: true, privacyDsar: true, settings: true, diagnostics: true,
      dunningRetry: true, returnDecideStock: false, returnIssueRefund: true, privacyApproveExport: true, privacyExecuteErasure: true,
      adminInvite: true, adminRemove: true },
    storeAdminActions: [{ id: 'refresh-diagnostics', label: 'Run store health snapshot', operation: 'operator.systemDiagnostics', scope: 'global' }],
  });

  actions['operator.returnsList'] = async () => success({ returns: [{ returnRequestId: fxReturn1, orderId: fxOrder1, lines: [], receivedAt: null, status: fxReturnStatus, reasonCode: 'damaged', requestedAt: fxIso(-3), updatedAt: fxIso(-1) }], totalCount: 1, page: 1, pageSize: 25 });
  actions['operator.returnInspect'] = async () => success({ returnRequestId: fxReturn1, orderId: fxOrder1, lines: [], receivedAt: null, status: fxReturnStatus, reasonCode: 'damaged', customerNote: 'Box crushed', adminNote: null, refundAmountMinor: fxUnitMinor, currency: fxCurrency, requestedAt: fxIso(-3), updatedAt: fxIso(-1) });
  actions['operator.returnApprove'] = async () => { fxReturnStatus = 'approved'; return success({ returnRequestId: fxReturn1, status: 'approved', replayed: false }); };
  actions['operator.returnReject'] = async () => { fxReturnStatus = 'rejected'; return success({ returnRequestId: fxReturn1, status: 'rejected', replayed: false }); };
  actions['operator.returnRecordReceipt'] = async () => refused('starter_return_receive_unavailable');
  actions['operator.returnDecideStock'] = async () => refused('return_stock_owner_required');
  let fxRefundedMinor = 0;
  actions['operator.refundPreview'] = async payload => {
    const target = (payload.target ?? { kind: 'remaining' }) as { kind: string; lines?: { quantity: number }[] };
    const left = fxUnitMinor - fxRefundedMinor;
    return success({ orderId: String(payload.orderRef), currency: fxCurrency, paidMinor: fxUnitMinor, refundedMinor: fxRefundedMinor,
      lines: [{ sourceOrdinal: 1, sku: null, title: 'Sample item', paidQuantity: 1, refundableQuantity: left ? 1 : 0 }],
      blocked: left ? null : 'refunded', offer: left ? { target, amountMinor: left, refundedMinor: fxRefundedMinor } : null,
      simulated: true, wholeOnly: false, subscription: false, approvedMinor: null, found: [] });
  };
  actions['operator.refundOrder'] = async payload => {
    if (payload.refundedMinor !== fxRefundedMinor) return refused('order_refund_amount_changed');
    fxRefundedMinor += Number(payload.amountMinor);
    return success({ orderId: String(payload.orderRef), status: 'settled', amountMinor: Number(payload.amountMinor), currency: fxCurrency });
  };
  actions['operator.refundCheck'] = async payload => success({ orderId: String(payload.orderRef), status: null, tax: null });
  actions['operator.returnLinkRefund'] = async () => refused('order_refund_return_open');
  actions['operator.returnIssueRefund'] = async payload => { fxReturnStatus = 'refund_recorded'; return success({ returnRequestId: String(payload.returnRef), status: 'refund_recorded', refundedAmountMinor: Number(payload.amountMinor ?? fxUnitMinor) }); };

  actions['operator.commsHistory'] = async () => success({ items: [] });
  actions['operator.commsCopy'] = async () => refused('starter_outbox_read_only');
  actions['operator.commsPreview'] = async () => refused('starter_template_preview_unavailable');
  actions['operator.commsOutboxList'] = async () => success({ items: [{ outboxId: fxOutbox1, eventType: 'order.paid', status: 'failed', attempts: 1, lastError: 'smtp_timeout', createdAt: fxIso(-1) }] });
  actions['operator.commsOutboxReplay'] = async () => refused('starter_outbox_read_only');

  actions['operator.privacyListRequests'] = async () => success({ requests: [{ requestId: fxDsar1, kind: 'export', subjectId: fxClient1, status: fxDsarStatus, requestedAt: fxIso(-1), completedAt: fxDsarStatus === 'pending' ? null : fxIso(0) }] });
  actions['operator.privacyApproveExport'] = async payload => { fxDsarStatus = 'export_approved'; return success({ requestId: String(payload.requestId), status: fxDsarStatus, completedAt: fxIso(0) }); };
  actions['operator.privacyExecuteErasure'] = async payload => { fxDsarStatus = 'erasure_completed'; return success({ requestId: String(payload.requestId), status: fxDsarStatus, completedAt: fxIso(0) }); };

  actions['operator.settingsRead'] = async () => success({
    configurationId: config.id,
    marketCountry: config.market.country,
    currency: fxCurrency,
    locales: [...config.market.locales],
    holdReasons: config.orderControls.holdReasons.map(r => ({ code: r.code })),
    returnReasons: config.returns.reasons.map(r => ({ code: r.code })),
    defaultCadenceDays: config.offer.defaultCadenceDays,
  });
  actions['operator.catalogStockList'] = async ({ includeSku }) => success({
    items: [...new Set([...config.offer.products.map(product => product.sku),
      ...(typeof includeSku === 'string' ? [includeSku] : [])])].map(sku => {
      const availableQuantity = Object.hasOwn(config.purchase.stock.quantities, sku) ? config.purchase.stock.quantities[sku] ?? null : null;
      return { sku, availableQuantity, source: availableQuantity === null ? null : 'fixture',
        stale: false, updatedAt: null, ageSeconds: null };
    }),
  });
  actions['operator.stockCount'] = async ({ sku, quantity }) => success({ sku, quantity });
  actions['operator.systemDiagnostics'] = async () => success({
    access: { mode: 'fixture', omsAddNote: true, customerCorrectEmail: true, notificationOperator: false },
    checkedAt: fxIso(0),
    pendingOutboxCount: 0,
    failedRenewalCount: fxDunningQueued ? 0 : 1,
    activeHoldsCount: fxHolds.filter(h => h.status === 'active').length,
    activeOperatorsCount: fxOperators.filter(o => o.membershipState === 'active').length,
  });
  const fixtureOtpSecret = randomBytes(32).toString('hex');
  const deliveredFixtureOtps: Array<{ kind: 'customer' | 'operator'; email: string; code: string; expiresAt: string }> = [];
  const fixtureSocialProviders = [createMockOauthProvider({ id: 'fixture-oidc', label: 'Continue with SSO' })];
  const customerOtp = createMemoryOtpPort({
    kind: 'customer',
    sessions: fixtureSessions,
    hmacSecret: fixtureOtpSecret,
    onDelivered: entry => { deliveredFixtureOtps.push(entry); },
  });
  const operatorOtp = createMemoryOtpPort({
    kind: 'operator',
    sessions: fixtureSessions,
    hmacSecret: fixtureOtpSecret,
    defaultRole: 'admin',
    onDelivered: entry => { deliveredFixtureOtps.push(entry); },
  });
  bindings.authHandlers = {
    customerOtp,
    operatorOtp,
    oauthProviders: fixtureSocialProviders,
    oauthCookieSecret: fixtureOtpSecret,
    secureCookies: false,
    capabilities: buildHostCapabilities({
      paymentMethods: true,
      invoices: true,
      consentHistory: true,
      privacyDsar: true,
      deliveryAlignment: true,
      subscriptions: true,
      customerOtp: true,
      operatorOtp: true,
      oauthProviders: elementSelection === 'state:account.social_linked' || elementSelection === 'state:account.otp_challenge'
        ? fixtureSocialProviders : [],
    }),
    async issueOauthSession({ provider, email }) {
      const issued = await fixtureSessions.issuer('customer').issue({
        principalId: randomUUID(),
        email,
        authMethod: `oauth:${provider}`,
      });
      return { ...issued, cookie: fixtureSessions.cookie(issued.accessToken) };
    },
  };
  return {
    bindings,
    deliveredFixtureOtps,
    async produceOutcome(outcome: string, subject: string) {
      await script.outcomes.produce(outcome, { subject });
      if (outcome === 'quote_expired') quoteScriptState.expired = true;
      else if (outcome === 'quote_price_changed') { priceChanged = true; quoteScriptState.priceMovement = 'pending_refresh'; }
      else if (outcome === 'quote_refused') quoteScriptState.quoteRefused = true;
      else if (outcome === 'quote_disclosures') {
        quoteScriptState.signInRequired = false;
        quoteScriptState.modeSwitchConflict = false;
      } else if (outcome === 'sign_in_required') quoteScriptState.signInRequired = true;
      else if (outcome === 'empty_selection') quoteScriptState.emptySelection = true;
      else if (outcome === 'unsellable_line') quoteScriptState.unsellableLine = true;
      else if (outcome === 'mode_switch_conflict') quoteScriptState.modeSwitchConflict = true;
    },
    resolveOutcome(action: string) {
      if (action === 'refresh_quote') {
        quoteScriptState.expired = false;
        quoteScriptState.quoteRefused = false;
        if (quoteScriptState.priceMovement === 'pending_refresh') quoteScriptState.priceMovement = 'reviewed';
      } else if (action === 'sign_in') {
        quoteScriptState.signInRequired = false;
      } else if (action === 'edit_selection') {
        quoteScriptState.emptySelection = false;
        quoteScriptState.unsellableLine = false;
      } else if (action === 'choose_purchase_mode') {
        quoteScriptState.modeSwitchConflict = false;
      }
    },
    async stage(state: string) {
      const result = await script.create({ subject: 'address', commandKey: state, fingerprint: state });
      if (!result.ok) throw new Error(result.code);
      // Freeze a deterministic baseline quote so payment-status always displays the order total (R-02).
      const cart = defaultSellableCart(config, 'one_time', null);
      const seeded = cart.lines.length ? await quote(cart) : undefined;
      return present(result.value, true, false, seeded?.ok ? amountsOf(seeded.value) : undefined).token!;
    },
  };
}
