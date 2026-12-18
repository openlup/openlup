import * as accountSchemas from '../shared/account-operation-schemas.ts';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { ACQUISITION_TERMS_CAPABILITY } from '@openlup/platform/pricing/contracts';
import type { createFixtureBindings } from '@openlup/platform/storefront/testing';
import type { ActionBinding, ApplicationBindings } from './bindings.ts';
import { pendingBindings } from './bindings.ts';
import { buildHostCapabilities, createMemoryOtpPort, createMockOauthProvider } from './auth-routes.ts';
import { createSessions } from './sessions.ts';
import type { ActionInput, ActionResult } from '../shared/api.ts';
import { fixtureRefusal, type StoreConfig } from '../shared/config.ts';
import { isRecord, matchesExpectedTotal, parseCart, type Cart } from '../shared/offer.ts';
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

export function fixtureActions(script: Script, sessionId: string, config: StoreConfig, clock: number, resumesHandoff: boolean,
  elementSelection?: string, timeline?: string, options?: { includeCheckoutScope?: boolean; isolateOrders?: boolean }) {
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
  actions['offer.validate'] = async input => {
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
      methods: [{ id: '66666666-6666-4666-8666-666666666666', brand: 'card', last4: '4242', expMonth: 12, expYear: 2029, isDefault: true }],
      setupAvailable: true,
    });
    actions['account.paymentMethodSetup'] = async () => success({
      status: 'ready',
      setupToken: 'fixture-setup-token',
    });
    actions['account.deliveryAlignmentConfirm'] = async () => {
      if (effectiveTimeline !== 'delivery_late') {
        return refused('delivery_alignment_replacement_not_delivered');
      }
      return success({ outcome: 'aligned', state: 'aligned', nextCycleAt: iso(config.offer.defaultCadenceDays) });
    };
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
      ? refused('starter_checkout_not_payable') : success(view, true);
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
      const product = config.offer.products.find(item => item.permittedPurchaseModes.includes('one_time')) ?? config.offer.products[0];
      const mode = product?.permittedPurchaseModes.includes('one_time') ? 'one_time' : product?.permittedPurchaseModes[0];
      const seeded = product && mode
        ? await quote({ schemaVersion: 1, configuration: config.id, mode,
            cadenceDays: mode === 'subscription' ? config.offer.defaultCadenceDays : null,
            lines: [{ sku: product.sku, quantity: config.offer.minUnits }] }) : undefined;
      return present(result.value, true, false, seeded?.ok ? amountsOf(seeded.value) : undefined).token!;
    },
  };
}
