import * as accountSchemas from '../shared/account-operation-schemas.ts';
import { createHash } from 'node:crypto';
import { ACQUISITION_TERMS_CAPABILITY } from '@openlup/platform/pricing/contracts';
import type { createFixtureBindings } from '@openlup/platform/storefront/testing';
import type { ActionBinding, ApplicationBindings } from './bindings.ts';
import { pendingBindings } from './bindings.ts';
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
  elementSelection?: string) {
  const cardRetry = elementSelection === 'state:checkout.declined_retry_same_attempt';
  const commands = new Map<string, { subject: string; selection?: string }>();
  type Total = { amountMinor: number; currency: string };
  type Amounts = { total: Total; tax?: Total };
  const amountsOf = (value: Extract<Awaited<ReturnType<typeof fixtureQuote>>, { ok: true }>['value']): Amounts => ({
    total: value.expectedTotal,
    ...(value.taxIncluded ? {} : { tax: { amountMinor: value.taxMinor, currency: value.currency } }),
  });
  const orders = new Map<string, { subject: string; orderId: string; embedded: boolean; amounts?: Amounts }>();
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
  const bindings = { ...pendingBindings(), actions };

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
      ...(includeElement && (handoff || (embedded && amounts?.tax)) ? amounts : {}),
      ...(includeElement && handoff ? { paymentHandoff: handoff } : {}),
    };
  }

  async function readOrder(orderRef: string) {
    const order = orders.get(orderRef);
    if (!order) return null;
    const result = await script.status(order);
    return result.ok ? result.value : null;
  }

  async function read(input: ActionInput) {
    const orderRef = typeof input.token === 'string' ? byToken.get(input.token) : undefined;
    if (orderRef === undefined || (input.orderRef !== undefined && orderRef !== input.orderRef)) return null;
    return readOrder(orderRef);
  }

  // The price-change script changes one shipping unit so the buyer can review the new total.
  const quote = (cart: unknown) => {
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
      termsRevision: config.legal.revision,
    });
  };
  const checkoutScope = digest(JSON.stringify([config.id, sessionId]));
  actions['offer.validate'] = async input => {
    if (quoteScriptState.quoteRefused) return refused('starter_quote_unavailable');
    const result = await quote(input.cart);
    return result.ok && input.checkoutScope === true ? success({ ...result.value, checkoutScope }) : result;
  };
  if (elementSelection === 'state:account.signed_in') {
    // The host chooses these bindings only after resolving an origin-scoped fixture session cookie.
    bindings.authenticate = async () => ({ customerRef: sessionId, principalRef: sessionId, operatorRef: null });
    actions['account.read'] = async input => {
      const product = config.offer.products.find(item => item.permittedPurchaseModes.includes('subscription'));
      if (!product) return { ok: false, code: 'starter_fixture_subscription_product_required',
        fix: 'Use a store configuration with a product that permits subscription purchases.', docs: actionAdmissionDocs };
      const account = script.readAccount({ sku: product.sku, title: product.name[config.market.defaultLocale],
        cadenceDays: config.offer.defaultCadenceDays });
      if (!account) return refused('customer_session_required');
      const { subscriptionId, status, nextCycleAt, cadenceDays, line } = account;
      const parsed = accountSchemas.accountReadInput.safeParse(input);
      if (!parsed.success) return refused('starter_input_invalid');
      const { saveOfferFor } = parsed.data;
      if (saveOfferFor !== undefined && saveOfferFor !== subscriptionId) return refused('starter_subscription_not_found');
      const subscription = { subscriptionId, status, nextCycleAt, editCutoffAt: null };
      return success({
        profile: { clientId: 'fixture-customer', email: 'buyer@example.test', firstName: null, lastName: null, lifecycleStage: 'customer' },
        subscriptionControl: null,
        renewal: { subscriptions: [{ ...subscription, shippingSavedAddressId: null, blocker: null, pause: null,
          winback: null, chargeAt: null, nextCharge: null, promisedArrival: { available: false }, action: null, payment: null,
          deliveryAlignment: null, effectiveAddress: null, saveOfferGeneration: null }] },
        ...(input.saveOfferFor !== undefined ? { saveOffer: null } : {}),
        subscriptionEditors: [{ ...subscription, cadenceDays, templateVersion: 1, recurringTotal: null,
          compositionConstraint: null, offerVersion: 'classic', canEditUpcomingPackage: false, editBlockedReason: null,
          lines: [{ lineId: `${subscriptionId}-line`, variantId: line.sku, sku: line.sku, title: line.title,
            qty: line.quantity, isAddon: false, sortOrder: 0, unitPrice: null, lineSubtotal: null }] }],
        accountEvents: [], fullProjection: { ok: false, code: 'starter_account_projection_binding_required' },
      } satisfies OperationValue<'account.read'>);
    };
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
    const resultQuote = retainedSelection ? undefined : await quote(input.cart);
    if (resultQuote && !resultQuote.ok) return resultQuote;
    if ((resultQuote?.value.mode ?? (isRecord(input.cart) ? input.cart.mode : undefined)) === 'subscription'
      && input.acquisitionCapability !== ACQUISITION_TERMS_CAPABILITY)
      return refused('acquisition_terms_capability_required');
    if (typeof input.email !== 'string' || input.email.length > config.purchase.inputLimits.email
      || !/^[\x21-\x7e]+@[\x21-\x7e]+$/u.test(input.email)) return refused('starter_email_invalid');
    if (input.termsAccepted !== true || input.termsRevision !== config.legal.revision) return refused('starter_terms_required');
    const subject = recorded?.subject ?? input.email.trim().toLowerCase();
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
    const { value, replayed } = result;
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
    const supported = script.outcomes.capabilities;
    const outcome = input.outcome === 'refused' ? 'declined' : input.outcome === 'indeterminate' ? 'pending'
      : input.outcome === 'captured' ? supported.find(value => value === 'activation_pending' || value === 'settled_after_element_return'
        || value === (snapshot.attemptStatus === 'processing' ? 'settled_after_pending' : 'settled')) : undefined;
    const key = JSON.stringify([snapshot.orderId, commandKey]);
    const fingerprint = JSON.stringify([input.outcome, input.attemptRef]);
    const prior = outcomes.get(key);
    if (prior) return prior.fingerprint === fingerprint ? prior.answer : refused('starter_checkout_changed');
    if (present(snapshot).status !== 'pending_payment') return unavailable();
    if (!outcome || !supported.includes(outcome)) return refused('storefront_fixture_outcome_refused');
    if (input.attemptRef !== undefined && (!snapshot.attemptId || digest(snapshot.attemptId) !== input.attemptRef)) return unavailable();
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

  return {
    bindings,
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
      // A staged card order had no checkout submit. Freeze its seeded one-time quote once.
      const product = config.offer.products.find(item => item.permittedPurchaseModes.includes('one_time'));
      const seeded = product && (result.value.action?.kind === 'embedded' || cardRetry)
        ? await quote({ schemaVersion: 1, configuration: config.id, mode: 'one_time', cadenceDays: null,
            lines: [{ sku: product.sku, quantity: config.offer.minUnits }] }) : undefined;
      return present(result.value, true, false, seeded?.ok ? amountsOf(seeded.value) : undefined).token!;
    },
  };
}
