import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import type { ActionInput, ActionResult, ManagedOperation, Operation } from '../shared/api.ts';
import { createCheckoutFlow, recoveryLineage, type CheckoutFlow, type CheckoutFlowOptions, type PaymentAction, type ReviewInput } from '../shared/checkout-flow.ts';
import { completionHandoffPath, createCredentialStore, handoffToCompletion, purchaseRecordKey } from '../shared/checkout-credentials.ts';
import { receiptAccountPath } from '../shared/checkout-browser.ts';
import { act } from '../shared/transport.ts';
import { sameCart, supportsDiscountCode } from '../shared/cart-draft.ts';
import { routes } from '../shared/routes.ts';
import { checkoutPending, checkoutRecordKey } from '../shared/storefront-bindings.ts';
import { buildRoscaDisclosure } from '../shared/rosca-disclosure.ts';
import { isOfferQuoteView } from '../client/live-quote.ts';
import { demoStorefrontProof, selectDemoConfiguration } from './fixtures/demo-store.ts';
import { createFixtureBindings } from '@openlup/platform/storefront/testing';
import { dispatchAction } from '../host/bindings.ts';
import { fixtureActions } from '../host/fixture-actions.ts';
import { parseSelectionEntry } from '../shared/selection-entry.ts';
import { isRecord } from '../shared/offer.ts';
import { ACQUISITION_TERMS_CAPABILITY } from '@openlup/platform/pricing';

const config = selectDemoConfiguration();
const locale = config.market.defaultLocale;
const now = Date.parse('2026-01-01T10:00:00Z');
const cart = { schemaVersion: 1 as const, configuration: config.id, mode: 'one_time' as const, cadenceDays: null,
  lines: [{ sku: config.offer.products[0]!.sku, quantity: 1 }] };
const buyer = { firstName: ' Ada ', lastName: 'Buyer', email: 'buyer@example.test', phone: '+48500100200', line1: 'Street 1',
  line2: '', city: 'City', postalCode: '00-001' };
const quote = {
  mode: 'one_time', cadenceDays: null, currency: config.market.currency,
  lines: [{ sku: cart.lines[0]!.sku, quantity: 1, unitMinor: 100, lineMinor: 100, baseUnitMinor: 120 }],
  subtotalMinor: 100, discountMinor: 0, modeDiscountMinor: 0, shippingMinor: 0, totalMinor: 100,
  expectedTotal: { amountMinor: 100, currency: config.market.currency }, quoteAcceptance: null,
  validUntil: new Date(now + 60_000).toISOString(), checkoutScope: 'scope-1',
};
/** The same selection after a price change. */
const repriced = { ...quote, totalMinor: 120, lines: [{ ...quote.lines[0]!, unitMinor: 120, lineMinor: 120 }], subtotalMinor: 120,
  expectedTotal: { amountMinor: 120, currency: config.market.currency } };
const pending = (orderRef: string, token = 'token-1') => ({ orderRef, token, status: 'pending_payment' });
const settle = async () => { for (let turn = 0; turn < 30; turn++) await setImmediate(); };
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
// Native order and attempt references are UUIDs with letters, so a change of case is visible.
const native = (n: number) => `abcdef00-0000-4000-8000-${String(n).padStart(12, '0')}`;

interface Call { operation: Operation; body: string; key: string; timeoutMs?: number; scope?: string; record?: string | null }
type Reply = ActionResult | ((input: ActionInput, call: Call) => ActionResult | Promise<ActionResult>);

/** A flow over scripted host replies: each operation answers from its queue, the last answer repeating. */
function harness(t: TestContext, options: {
  entry: CheckoutFlowOptions['entry'];
  replies: Partial<Record<Operation, readonly Reply[]>>;
  credential?: Record<string, string>;
  tab?: Map<string, string>;
  tabFailure?: (method: 'get' | 'set' | 'remove', key: string) => boolean;
  embeddedBrowser?: boolean;
  config?: typeof config;
  sandbox?: Pick<CheckoutFlowOptions, 'sandboxPayments' | 'sandboxEligibility'>;
  onPaid?: CheckoutFlowOptions['onPaid'];
  transport?: CheckoutFlowOptions['transport'];
}) {
  const store = options.config ?? config;
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now });
  const calls: Call[] = [];
  const tab = options.tab ?? new Map<string, string>();
  const credentialData = new Map<string, string>();
  if (options.credential) credentialData.set(purchaseRecordKey(store.id), JSON.stringify(options.credential));
  const failing = options.tabFailure ?? (() => false);
  const tabStorage = {
    getItem: (key: string) => { if (failing('get', key)) throw new Error('blocked'); return tab.get(key) ?? null; },
    setItem: (key: string, value: string) => { if (failing('set', key)) throw new Error('blocked'); tab.set(key, value); },
    removeItem: (key: string) => { if (failing('remove', key)) throw new Error('blocked'); tab.delete(key); },
  };
  const credentials = createCredentialStore(() => ({
    getItem: key => credentialData.get(key) ?? null, setItem: (key, value) => { credentialData.set(key, value); },
    removeItem: key => { credentialData.delete(key); },
  }));
  let ids = 0;
  const timers: Array<{ callback: () => void; ms: number }> = [];
  const visibility = new Set<(event: { type: string }) => void>();
  const page = { visibilityState: 'visible',
    addEventListener(type: string, listener: (event: { type: string }) => void) { if (type === 'visibilitychange') visibility.add(listener); },
    removeEventListener(_type: string, listener: (event: { type: string }) => void) { visibility.delete(listener); } };
  const replies = new Map(Object.entries(options.replies).map(([operation, queue]) => [operation, [...queue!]]));
  const flow = createCheckoutFlow({
    config: store, locale, money: String, cancelPath: '/account#subscriptions', entry: options.entry,
    transport: options.transport ?? (async (operation, input, key, timeoutMs, scope) => {
      const call: Call = { operation, body: JSON.stringify(input), key, ...(timeoutMs === undefined ? {} : { timeoutMs }),
        ...(scope === undefined ? {} : { scope }), record: tab.get(checkoutRecordKey(store.id)) ?? null };
      calls.push(call);
      const queue = replies.get(operation);
      if (!queue?.length) return { ok: false, code: 'starter_test_unscripted' };
      const reply = queue.length > 1 ? queue.shift()! : queue[0]!;
      return typeof reply === 'function' ? await reply(input, call) : reply;
    }),
    credentials,
    tabStorage: () => tabStorage,
    nextId: () => uuid(++ids),
    timers: { setTimeout: (callback, ms) => timers.push({ callback, ms }), clearTimeout() {}, now: () => Date.now() },
    events: { document: page,
      window: { addEventListener() {}, removeEventListener() {} } },
    embeddedBrowser: options.embeddedBrowser ?? false,
    ...options.sandbox ?? { sandboxPayments: true },
    isQuote: isOfferQuoteView,
    ...(options.onPaid ? { onPaid: options.onPaid } : {}),
  });
  t.after(() => flow.dispose());
  return { flow, calls, tab, credentialData, credentials, timers,
    ops: () => calls.map(call => call.operation),
    /** Runs the timers due now: the status machine's next loop reading. */
    async tick() { for (const timer of timers.splice(0)) timer.callback(); await settle(); },
    /** Hides and shows the page. Hiding clears the status machine's timer, which `clearTimeout` here does not. */
    async comeBack() {
      for (const state of ['hidden', 'visible']) { page.visibilityState = state; for (const listener of [...visibility]) listener({ type: 'visibilitychange' }); }
      timers.length = 0;
      await settle();
    } };
}

/** Review, present and assent, as the managed form does before its first submit. */
async function reviewed(flow: CheckoutFlow, input: ReviewInput = { cart, buyer }) {
  await flow.updateReview(input);
  await settle();
  const review = flow.getSnapshot().review;
  assert.equal(review.kind, 'ready');
  flow.markReviewPresented(review.revision);
  flow.setConsent(review.revision, true);
  return review.revision;
}

const creates = (calls: Call[]) => calls.filter(call => call.operation === 'checkout.create');

test('a shortage shows in the review and the refusal, but not while an order from this tab is open', async t => {
  const stock = [{ sku: quote.lines[0]!.sku, wanted: 2, available: 1 }], message = 'Only 1 left.';
  const issues = [{ path: 'cart.lines.0.quantity', code: 'insufficient_stock', subject: stock[0]!.sku, message }];
  const { flow, tab } = harness(t, { entry: { kind: 'checkout', mode: 'one_time' }, replies: {
    'offer.validate': [{ ok: true, value: { ...quote, stock } }],
    'checkout.create': [{ ok: false, code: 'quantity_invalid', issues }, { ok: true, value: pending('order-1') }],
  } });
  const pendingHere = () => checkoutPending(() => ({ getItem: key => tab.get(key) ?? null }) as Storage, config.id);
  flow.begin();
  await reviewed(flow);
  assert.deepEqual(flow.getSnapshot().review.quote?.stock, stock);
  await flow.placeOrder();
  await settle();
  assert.deepEqual(flow.getSnapshot().checkout!.output, { kind: 'refusal', code: 'quantity_invalid', explanation: message, issues });
  assert.deepEqual([pendingHere(), flow.getSnapshot().checkout!.submitDisabled], [false, false]);
  await flow.placeOrder();
  await settle();
  assert.equal(pendingHere(), true);
  await flow.updateReview({ cart, buyer });
  await settle();
  assert.equal(flow.getSnapshot().review.quote?.stock, undefined);
});

test('a one-time create sends the reviewed body under the stored key, written before dispatch with its scope', async t => {
  const { flow, calls, tab } = harness(t, { entry: { kind: 'checkout', mode: 'one_time' }, replies: {
    'offer.validate': [{ ok: true, value: quote }], 'checkout.create': [{ ok: true, value: pending('order-1') }],
  } });
  flow.begin();
  await reviewed(flow);
  // The review reads the normalized buyer input in sorted order, bound to the checkout scope.
  assert.deepEqual(JSON.parse(calls[0]!.body), { acquisitionCapability: 'subscription-acquisition.v1', cart, checkoutScope: true,
    city: 'City', configuration: config.id, country: config.market.country, email: 'buyer@example.test', firstName: 'Ada',
    lastName: 'Buyer', line1: 'Street 1', line2: '', locale, phone: '+48500100200', postalCode: '00-001', termsRevision: config.legal.revision });
  await flow.placeOrder();
  await settle();
  const [create] = creates(calls);
  const reviewedBody = { firstName: 'Ada', lastName: 'Buyer', email: 'buyer@example.test', phone: '+48500100200', line1: 'Street 1',
    line2: '', city: 'City', postalCode: '00-001', termsAccepted: true, cart, configuration: config.id, country: config.market.country,
    termsRevision: config.legal.revision, acquisitionCapability: 'subscription-acquisition.v1' };
  // The managed form's field order, then locale, then the prepared payment terms; the scope travels in its header.
  assert.equal(create!.body, JSON.stringify({ ...reviewedBody, locale, expectedTotal: quote.expectedTotal }));
  assert.equal(create!.scope, 'scope-1');
  const record = JSON.parse(create!.record!);
  assert.equal(create!.key, record.id);
  assert.deepEqual(record, { v: 1, id: record.id, fingerprint: JSON.stringify(reviewedBody), sentAt: now, checkoutScope: 'scope-1' });
  assert.deepEqual(JSON.parse(tab.get(checkoutRecordKey(config.id))!), { ...record, ordered: true, orderRef: 'order-1' });
  assert.equal(flow.getSnapshot().checkout!.links.content.kind, 'link');
});

test('the paid order hands back the cart it was placed from, once, and no other order does', async t => {
  const tab = new Map<string, string>(), paid: unknown[] = [];
  const order = native(1);
  const checkout = harness(t, { entry: { kind: 'checkout', mode: 'one_time' }, tab, onPaid: value => paid.push(value), replies: {
    'offer.validate': [{ ok: true, value: quote }], 'checkout.create': [{ ok: true, value: pending(order) }],
  } });
  checkout.flow.begin();
  await reviewed(checkout.flow);
  await checkout.flow.placeOrder();
  await settle();
  assert.equal(paid.length, 0);
  t.mock.timers.reset();
  const completion = async (orderRef: string) => {
    const next = harness(t, { entry: { kind: 'completion' }, tab, onPaid: value => paid.push(value),
      credential: { orderRef, token: 'token-1' }, replies: {
        'checkout.recovery': [{ ok: false, code: 'starter_recovery_unavailable' }],
        'checkout.read': [{ ok: true, value: { orderRef, status: 'paid' } }] } });
    next.flow.begin();
    await settle();
    assert.equal(next.flow.getSnapshot().payment.kind, 'paid');
    t.mock.timers.reset();
  };
  await completion(native(2));
  assert.equal(paid.length, 0);
  await completion(order);
  await completion(order);
  assert.deepEqual(paid, [cart]);
});

test('a create answered paid releases the cart it sent', async t => {
  const paid: unknown[] = [];
  const { flow } = harness(t, { entry: { kind: 'checkout', mode: 'one_time' }, onPaid: value => paid.push(value), replies: {
    'offer.validate': [{ ok: true, value: quote }], 'checkout.create': [{ ok: true, value: { ...pending(native(1)), status: 'paid' } }],
  } });
  flow.begin();
  await reviewed(flow);
  await flow.placeOrder();
  await settle();
  assert.deepEqual(paid, [cart]);
});

test('an order first learned by resuming an unanswered create never takes a cart', async t => {
  const paid: unknown[] = [];
  const { flow, tab } = harness(t, { entry: { kind: 'checkout', mode: 'one_time' }, onPaid: value => paid.push(value), replies: {
    'offer.validate': [{ ok: true, value: quote }], 'checkout.create': [{ ok: false, code: 'starter_transport_unavailable' }],
    'checkout.continuation': [{ ok: true, value: { ...pending(native(1)), status: 'paid' } }],
    'checkout.read': [{ ok: true, value: { orderRef: native(1), status: 'paid' } }],
  } });
  flow.begin();
  await reviewed(flow);
  await flow.placeOrder();
  await flow.resume();
  await settle();
  assert.equal(paid.length, 0);
  assert.equal(tab.has(`neutral-store:ordered-cart:v1:${config.id}`), false);
});

for (const choice of ['resume', 'startOver'] as const) {
  test(`${choice} reading the order paid keeps the cart for the next purchase`, async t => {
    const paid: unknown[] = [];
    const order = native(1);
    const { flow } = harness(t, { entry: { kind: 'checkout', mode: 'one_time' }, onPaid: value => paid.push(value), replies: {
      'offer.validate': [{ ok: true, value: quote }], 'checkout.create': [{ ok: true, value: pending(order) }],
      'checkout.continuation': [{ ok: true, value: { orderRef: order, status: 'paid', abandoned: false } }],
      'checkout.read': [{ ok: true, value: { orderRef: order, status: 'paid' } }],
    } });
    flow.begin();
    await reviewed(flow);
    await flow.placeOrder();
    await flow[choice]();
    await settle();
    assert.equal(paid.length, 0);
  });
}

test('a resume that falls back to reading the paid order keeps the cart too', async t => {
  const paid: unknown[] = [];
  const order = native(1);
  const { flow, ops } = harness(t, { entry: { kind: 'checkout', mode: 'one_time' }, onPaid: value => paid.push(value), replies: {
    'offer.validate': [{ ok: true, value: quote }], 'checkout.create': [{ ok: true, value: pending(order) }],
    'checkout.continuation': [{ ok: false, code: 'starter_checkout_not_payable' }],
    'checkout.read': [{ ok: true, value: { orderRef: order, status: 'paid' } }],
  } });
  flow.begin();
  await reviewed(flow);
  await flow.placeOrder();
  await flow.resume();
  await settle();
  assert.equal(ops().includes('checkout.read'), true);
  assert.equal(paid.length, 0);
});

test('a reloaded cart is still the ordered cart', () => {
  const ordered = { schemaVersion: 2, configuration: config.id, lines: [{ sku: 'A', quantity: 1, mode: 'one_time', lineKey: 'a' }] };
  const reloaded = { configuration: config.id, schemaVersion: 2, lines: [{ lineKey: 'a', sku: 'A', quantity: 1, mode: 'one_time' }] };
  assert.equal(sameCart(ordered as never, reloaded as never), true);
  assert.equal(sameCart(ordered as never, { ...reloaded, lines: [{ ...reloaded.lines[0]!, quantity: 2 }] } as never), false);
});

test('a checkout cannot place an undiscounted order when the host ignores its code', async t => {
  const { flow, calls } = harness(t, { entry: { kind: 'checkout', mode: 'one_time' }, replies: {
    'offer.validate': [{ ok: true, value: quote }],
  } });
  flow.begin();
  await flow.updateReview({ cart, buyer: { ...buyer, promoCode: 'SAVE10' } });
  await settle();
  assert.equal(flow.getSnapshot().review.kind, 'unavailable');
  await flow.placeOrder();
  assert.equal(creates(calls).length, 0);
});

test('code input follows the one-time gross SKU boundary in both cart versions', () => {
  const sku = { ...cart.lines[0]!, lineKey: 'item', mode: 'one_time' as const };
  const selection = { schemaVersion: 2 as const, configuration: cart.configuration, lines: [sku] };
  assert.equal(supportsDiscountCode(cart, config), true);
  assert.equal(supportsDiscountCode(selection, config), true);
  assert.equal(supportsDiscountCode({ ...selection, lines: [{ ...sku, mode: 'subscription' }] }, config), false);
  assert.equal(supportsDiscountCode({ ...cart, mode: 'subscription' }, config), false);
  const net = structuredClone(config);
  Object.assign(net.purchase, { taxBasis: 'tax_exclusive' });
  assert.equal(supportsDiscountCode(selection, net), false);
});

test('one code travels with the signed review and the accepted order', async t => {
  const token = "review." + "a".repeat(43);
  const { flow, calls } = harness(t, { entry: { kind: 'checkout', mode: 'one_time' }, replies: {
    'offer.validate': [{ ok: true, value: { ...quote, taxIncluded: true, discountMinor: 10, totalMinor: 90, expectedTotal: { ...quote.expectedTotal, amountMinor: 90 }, quoteAcceptance: token } }],
    'checkout.create': [{ ok: true, value: pending('order-1') }],
  } });
  flow.begin();
  await reviewed(flow, { cart, buyer: { ...buyer, promoCode: ' SAVE10 ' } });
  assert.deepEqual(JSON.parse(calls[0]!.body).promoCodes, ['SAVE10']);
  await flow.placeOrder();
  const body = JSON.parse(creates(calls)[0]!.body);
  assert.deepEqual(body.promoCodes, ['SAVE10']);
  assert.equal(body.quoteAcceptance, token);
});

test('an uncertain create replays its exact body and key, and a buyer repeat sends the same bytes again', async t => {
  const { flow, calls } = harness(t, { entry: { kind: 'checkout', mode: 'one_time' }, replies: {
    'offer.validate': [{ ok: true, value: quote }, { ok: true, value: repriced }],
    'checkout.create': [{ ok: false, code: 'starter_transport_unavailable' }, { ok: false, code: 'starter_transport_unavailable' },
      { ok: true, value: pending('order-1') }],
  } });
  flow.begin();
  await reviewed(flow);
  await flow.placeOrder();
  await settle();
  // The controller repeats the lost create once, with the same bytes and key.
  assert.equal(creates(calls).length, 2);
  assert.equal(flow.getSnapshot().checkout!.panel.shown, true);
  // The price moves before the buyer repeats: the repeat still sends the prepared body, never one rebuilt from a new review.
  await flow.updateReview({ cart, buyer });
  await settle();
  const review = flow.getSnapshot().review;
  flow.markReviewPresented(review.revision);
  flow.setConsent(review.revision, true);
  const validations = calls.filter(call => call.operation === 'offer.validate').length;
  await flow.placeOrder();
  await settle();
  const sent = creates(calls);
  assert.equal(sent.length, 3);
  assert.deepEqual(new Set(sent.map(call => call.key)).size, 1, 'one key for the purchase');
  assert.deepEqual(new Set(sent.map(call => call.body)).size, 1, 'one body for the purchase');
  assert.deepEqual(new Set(sent.map(call => call.scope)).size, 1, 'one scope for the purchase');
  // The repeat reuses the prepared body: no new review.
  assert.equal(calls.filter(call => call.operation === 'offer.validate').length, validations);
});

test('changed details after an uncertain create dispatch nothing and name the earlier purchase', async t => {
  const { flow, calls } = harness(t, { entry: { kind: 'checkout', mode: 'one_time' }, replies: {
    'offer.validate': [{ ok: true, value: quote }],
    'checkout.create': [{ ok: false, code: 'starter_transport_unavailable' }],
  } });
  flow.begin();
  await reviewed(flow);
  await flow.placeOrder();
  await settle();
  const before = creates(calls).length;
  await reviewed(flow, { cart, buyer: { ...buyer, email: 'other@example.test' } });
  await flow.placeOrder();
  await settle();
  assert.equal(creates(calls).length, before, 'no create for changed details');
  const view = flow.getSnapshot().checkout!;
  assert.equal(flow.getSnapshot().status, 'details_changed');
  assert.deepEqual(view.output.kind === 'answer' && view.output.lines.text, 'changedUnconfirmed');
});

test('an unreadable stored record refuses before dispatch; unavailable tab storage keeps the purchase in memory', async t => {
  await t.test('unreadable', async t => {
    // A store id no earlier test read: the tab storage remembers each record it read in this document.
    const other = { ...config, id: `${config.id}-unreadable` };
    const tab = new Map([[checkoutRecordKey(other.id), JSON.stringify({ v: 1, id: uuid(900) })]]);
    const { flow, calls } = harness(t, { entry: { kind: 'checkout', mode: 'one_time' }, tab, config: other,
      replies: { 'offer.validate': [{ ok: true, value: quote }], 'checkout.create': [{ ok: true, value: pending('order-1') }] },
      // The storage probe passes, but the stored record cannot be read.
      tabFailure: (method, key) => method === 'get' && key === checkoutRecordKey(other.id) });
    flow.begin();
    await settle();
    assert.equal(flow.getSnapshot().checkout!.storageNotice, 'starter_checkout_storage_unreadable');
    await reviewed(flow, { cart: { ...cart, configuration: other.id, lines: [{ sku: other.offer.products[0]!.sku, quantity: 1 }] }, buyer });
    await flow.placeOrder();
    await settle();
    assert.deepEqual(creates(calls), []);
    assert.equal(flow.getSnapshot().checkout!.submitDisabled, true);
  });
  await t.test('readable after a later failure', async t => {
    let broken = false;
    const { flow, calls } = harness(t, { entry: { kind: 'checkout', mode: 'one_time' },
      replies: { 'offer.validate': [{ ok: true, value: quote }], 'checkout.create': [{ ok: true, value: pending('order-1') }] },
      tabFailure: () => broken });
    flow.begin();
    await reviewed(flow);
    broken = true;
    await flow.placeOrder();
    await settle();
    // Nothing is sent while tab storage refuses the write; the purchase moves to page memory under its key.
    assert.equal(creates(calls).length, 0);
    assert.deepEqual(flow.getSnapshot().checkout!.output, { kind: 'storage_refused', code: 'starter_checkout_storage_unavailable',
      text: 'starter_checkout_storage_unavailable' });
    await flow.placeOrder();
    await settle();
    assert.equal(creates(calls).length, 1);
    assert.equal(creates(calls)[0]!.record, null, 'the record lives in page memory');
  });
  await t.test('unavailable', async t => {
    const { flow, calls } = harness(t, { entry: { kind: 'checkout', mode: 'one_time' },
      replies: { 'offer.validate': [{ ok: true, value: quote }], 'checkout.create': [{ ok: true, value: pending('order-1') }] },
      tabFailure: () => true });
    flow.begin();
    assert.equal(flow.getSnapshot().checkout!.storageNotice, 'starter_storage_unavailable');
    await reviewed(flow);
    await flow.placeOrder();
    await settle();
    assert.equal(creates(calls).length, 1);
    assert.equal(creates(calls)[0]!.record, null, 'the record lives in page memory');
  });
});

test('a definite price refusal re-reviews and needs fresh assent before a create under the same key', async t => {
  const { flow, calls } = harness(t, { entry: { kind: 'checkout', mode: 'one_time' }, replies: {
    'offer.validate': [{ ok: true, value: quote }, { ok: true, value: repriced }],
    'checkout.create': [{ ok: false, code: 'starter_quote_price_changed', status: 409 }, { ok: true, value: pending('order-1') }],
  } });
  flow.begin();
  await reviewed(flow);
  await flow.placeOrder();
  await settle();
  const review = flow.getSnapshot().review;
  assert.equal(review.kind, 'ready');
  assert.equal(review.consent, false, 'the refusal withdrew assent');
  flow.markReviewPresented(review.revision);
  await flow.placeOrder();
  await settle();
  assert.equal(creates(calls).length, 1, 'no create before fresh assent');
  flow.setConsent(review.revision, true);
  await flow.placeOrder();
  await settle();
  const sent = creates(calls);
  assert.equal(sent.length, 2);
  assert.equal(sent[1]!.key, sent[0]!.key);
  assert.deepEqual(JSON.parse(sent[1]!.body).expectedTotal, repriced.expectedTotal);
});

// A stale subscription review: the reviewed acquisition total expired, or a create was refused for a refresh.
const subscriptionCart = { ...cart, mode: 'subscription' as const, cadenceDays: 28 };
const subscriptionQuote = {
  ...quote, mode: 'subscription' as const, cadenceDays: 28, secondTotalMinor: 95, quoteAcceptance: 'reviewed-token',
  acquisitionTerms: { schemaVersion: 'subscription-acquisition.v1', revision: 'offer-v1', initialDiscountBps: 1000,
    delivery2DiscountBps: 500, effectiveFrom: '2026-01-01T00:00:00Z', effectiveTo: null },
  validUntil: new Date(now + 1000).toISOString(),
};

for (const taxIncluded of [true, false]) for (const minutes of [-60, -2, 0, 2, 60]) {
  test(`checkout judges a ${taxIncluded ? 'tax-inclusive' : 'tax-exclusive'} offer by its own lifetime with the buyer's clock ${minutes} minutes off`, async t => {
    const { flow, calls } = harness(t, { entry: { kind: 'checkout', mode: 'one_time' }, transport: act, replies: {
      'checkout.create': [{ ok: true, value: pending('order-1') }] } });
    // The host's clock is right and the device's is not. The answer takes 5 seconds.
    const offset = minutes * 60_000, sent: string[] = [];
    t.mock.method(globalThis, 'fetch', async (url: string) => {
      sent.push(url.split('/').at(-1)!);
      if (!url.endsWith('offer.validate')) return Response.json({ ok: true, value: pending('order-1') });
      const observed = Date.now() - offset;
      t.mock.timers.tick(5000);
      return Response.json({ ok: true, value: { ...quote, taxIncluded, taxMinor: 0,
        observedAt: new Date(observed).toISOString(), validUntil: new Date(observed + 60_000).toISOString() } });
    });
    flow.begin();
    await reviewed(flow);
    assert.equal(flow.getSnapshot().review.canPlaceOrder, true);
    t.mock.timers.tick(54_999);
    assert.equal(flow.getSnapshot().review.canPlaceOrder, true);
    t.mock.timers.tick(1);
    // The offer ended: the assent for it is gone and Place order reads a new review. It creates nothing.
    assert.deepEqual([flow.getSnapshot().review.kind, flow.getSnapshot().review.canPlaceOrder], ['refresh_required', false]);
    await flow.placeOrder();
    await settle();
    assert.deepEqual(sent, ['offer.validate', 'offer.validate']);
    assert.deepEqual([flow.getSnapshot().review.kind, flow.getSnapshot().review.consent], ['ready', false]);
    flow.markReviewPresented(flow.getSnapshot().review.revision);
    flow.setConsent(flow.getSnapshot().review.revision, true);
    await flow.placeOrder();
    await settle();
    assert.equal(sent.at(2), 'checkout.create');
    assert.equal(calls.length, 0);
  });
}

for (const mode of ['one_time', 'subscription'] as const) test(`${mode}: no order is placed at a total that was shown for another address`, async t => {
  const terms = { taxIncluded: false, ...(mode === 'subscription' && { ...subscriptionQuote, validUntil: new Date(now + 120_000).toISOString() }) };
  const total = (taxMinor: number) => ({ ...quote, ...terms, taxMinor, totalMinor: quote.totalMinor + taxMinor,
    expectedTotal: { ...quote.expectedTotal, amountMinor: quote.totalMinor + taxMinor } });
  const { flow, calls } = harness(t, { entry: { kind: 'checkout', mode }, replies: {
    'offer.validate': [input => ({ ok: true, value: total(input.postalCode === buyer.postalCode ? 8 : 7) })],
    'checkout.create': [{ ok: true, value: pending('order-1') }] } });
  const selected = mode === 'subscription' ? subscriptionCart : cart;
  flow.begin();
  await reviewed(flow, { cart: selected, buyer });
  // The form records the other address without a new price, as a client does while its form is incomplete.
  await flow.updateReview({ cart: selected, buyer: { ...buyer, postalCode: '00-002' } }, { refresh: false });
  assert.equal(flow.getSnapshot().review.quote?.taxMinor, 8, 'the earlier tax is still shown');
  await flow.placeOrder();
  await settle();
  assert.equal(creates(calls).length, 0);
  const { review } = flow.getSnapshot();
  assert.deepEqual([review.quote?.taxMinor, review.consent], [7, false], 'the new total needs new assent');
  flow.markReviewPresented(review.revision);
  flow.setConsent(review.revision, true);
  await flow.placeOrder();
  await settle();
  assert.deepEqual(creates(calls).map(call => JSON.parse(call.body).expectedTotal), [total(7).expectedTotal]);
});

test('a stale subscription review lets Place order read a fresh review, which needs fresh assent before a create', async t => {
  const scheduled = { ...subscriptionQuote, renewalSchedule: { version: 1 as const, revision: 'a'.repeat(64),
    changesAfterSecond: true, nextTotalMinor: 95, nextShippingMinor: 0, regularTotalMinor: 100,
    regularShippingMinor: 0, regularCadenceDays: 28 } };
  const renewalNotice = buildRoscaDisclosure({ quote: scheduled, locale, legalRevision: config.legal.revision,
    money: String, cancelPath: '/account#subscriptions' });
  const initial = { ...scheduled, renewalNotice };
  const fresh = { ...initial, quoteAcceptance: 'fresh-token', validUntil: new Date(now + 120_000).toISOString() };
  for (const refusal of [undefined, 'starter_quote_refresh_required', 'subscription_disclosure_mismatch',
    'subscription_disclosure_required', 'subscription_disclosure_too_large', 'starter_terms_required']) {
    await t.test(refusal ?? 'the reviewed total expires', async t => {
      const { flow, calls } = harness(t, { entry: { kind: 'checkout', mode: 'subscription' }, replies: {
        // A refused create was prepared by one more read of the same review.
        'offer.validate': [...refusal ? [{ ok: true, value: initial } as const] : [], { ok: true, value: initial }, { ok: true, value: fresh }],
        'checkout.create': [...refusal ? [{ ok: false, code: refusal, status: 409 } as const] : [],
          { ok: true, value: pending('order-1') }],
      } });
      flow.begin();
      const first = await reviewed(flow, { cart: subscriptionCart, buyer });
      if (refusal) await flow.placeOrder();
      else t.mock.timers.tick(1001);
      await settle();
      const stale = flow.getSnapshot();
      assert.equal(stale.review.kind, 'refresh_required');
      assert.equal(stale.review.consent, false, 'assent was withdrawn');
      assert.equal(stale.review.disclosure, null);
      if (refusal) assert.equal(JSON.parse(creates(calls)[0]!.body).renderedDisclosure, renewalNotice.renderedDisclosure);
      assert.equal(stale.checkout!.submitDisabled, false, 'Place order stays available to read a fresh review');
      const sent = creates(calls).length;
      // The buyer edits nothing: Place order reads a fresh review of the same details and creates nothing.
      await flow.placeOrder();
      await settle();
      const review = flow.getSnapshot().review;
      assert.equal(review.kind, 'ready');
      assert.ok(review.revision > first, 'a new revision');
      assert.deepEqual([review.consent, review.canPlaceOrder], [false, false]);
      assert.equal(creates(calls).length, sent, 'no create before fresh assent');
      flow.markReviewPresented(review.revision);
      flow.setConsent(first, true);
      assert.equal(flow.getSnapshot().review.canPlaceOrder, false, 'the previous review cannot reapply consent');
      flow.setConsent(review.revision, true);
      await flow.placeOrder();
      await settle();
      const created = creates(calls);
      assert.equal(created.length, sent + 1);
      if (refusal) assert.equal(created[1]!.key, created[0]!.key);
      assert.equal(JSON.parse(created.at(-1)!.body).quoteAcceptance, 'fresh-token');
    });
  }
});

// Completion: the read sequence and its authority.

const latest = native(2), original = native(1), attempt = native(3);
const recovery = (value: Record<string, unknown>): ActionResult => ({ ok: true, value: { originalOrderRef: original, latestOrderRef: latest, ...value } });

test('only an inspected continuation can present the original card without a new review', async t => {
  const order = { ...pending(latest), total: quote.expectedTotal,
    paymentHandoff: { kind: 'client-confirmed', clientSecret: 'transient-card', attemptRef: attempt }, originalReviewAccepted: true };
  const inspected = { orderRef: latest, attemptRef: null, state: null, paymentBlocked: false };
  await t.test('a different subscription form cannot withdraw the original review or inherit its consent', async t => {
    const tab = new Map([[checkoutRecordKey(config.id), JSON.stringify({ v: 1, id: uuid(900), sentAt: now })]]);
    const { flow, calls } = harness(t, { entry: { kind: 'checkout', mode: 'subscription' }, tab, replies: {
      'checkout.continuation': [{ ok: true, replayed: true, value: order }], 'checkout.payment': [{ ok: true, value: inspected }],
      'checkout.read': [{ ok: true, value: { orderRef: latest, status: 'paid' } }],
      'offer.validate': [{ ok: false, code: 'starter_quote_unavailable' }],
    } });
    flow.begin();
    await flow.resume();
    await flow.updateReview({ cart: subscriptionCart, buyer });
    const payment = flow.getSnapshot().payment;
    assert.ok(payment.kind === 'card');
    assert.equal(flow.getSnapshot().review.consent, false);
    assert.equal(flow.getSnapshot().checkout?.submitDisabled, true);
    assert.equal(flow.getSnapshot().checkout?.resumedPayment, true);
    payment.card.recordReturn();
    await settle();
    await flow.updateReview({ cart: subscriptionCart, buyer });
    assert.equal(flow.getSnapshot().payment.kind, 'paid');
    assert.equal(flow.getSnapshot().checkout?.resumedPayment, true);
    assert.equal(creates(calls).length, 0);
  });
  for (const [label, inspection, show] of [
    ['native provider has no sandbox attempt', { ok: true, value: inspected }, true],
    ['inspection lost', { ok: false, code: 'starter_transport_unavailable' }, false],
    ['inspection refused', { ok: false, code: 'starter_continuation_required' }, false],
    ['payment blocked', { ok: true, value: { ...inspected, paymentBlocked: true } }, false],
    ['already captured', { ok: true, value: { ...inspected, state: 'captured' } }, false],
    ['another order', { ok: true, value: { ...inspected, orderRef: original } }, false],
    ['another attempt', { ok: true, value: { ...inspected, attemptRef: native(4) } }, false],
  ] as const) {
    await t.test(label, async t => {
      const tab = new Map([[checkoutRecordKey(config.id), JSON.stringify({ v: 1, id: uuid(900), sentAt: now })]]);
      const { flow, ops, credentialData } = harness(t, { entry: { kind: 'checkout', mode: null }, tab, replies: {
        'checkout.continuation': [{ ok: true, replayed: true, value: order }], 'checkout.payment': [inspection],
      } });
      flow.begin();
      await flow.resume();
      assert.deepEqual(ops(), ['checkout.continuation', 'checkout.payment']);
      const payment = flow.getSnapshot().payment;
      assert.equal(payment.kind === 'card', show);
      if (payment.kind === 'card') assert.deepEqual([payment.card.orderRef, payment.card.attemptRef, payment.card.amount],
        [latest, attempt, order.total]);
      assert.equal([...tab.values(), ...credentialData.values()].join('').includes('transient-card'), false);
    });
  }
});

test('admitted recovery inspects the authorized latest order and shows its attempt controls without an order read', async t => {
  const { flow, calls, ops } = harness(t, { entry: { kind: 'completion' }, credential: { orderRef: original, token: 'token-1' }, replies: {
    'checkout.recovery': [recovery({ recoverable: true })],
    'checkout.payment': [{ ok: true, value: { orderRef: latest, attemptRef: attempt, state: 'dispatched', methodKey: 'primary', continuationAvailable: true } }],
  } });
  flow.begin();
  await settle();
  assert.deepEqual(ops(), ['checkout.recovery', 'checkout.payment']);
  assert.deepEqual(JSON.parse(calls[1]!.body), { action: 'inspect', orderRef: latest, token: 'token-1' });
  const payment = flow.getSnapshot().payment;
  assert.equal(payment.kind, 'attempt');
  assert.deepEqual(payment.kind === 'attempt' && payment.actions.map(action => action.kind), ['simulate']);
});

test('fixture recovery falls through to the order read, then inspects the verified pending order', async t => {
  const { flow, calls, ops } = harness(t, { entry: { kind: 'completion' }, credential: { token: 'token-1' }, replies: {
    'checkout.recovery': [{ ok: true, value: { recoverable: false } }],
    'checkout.read': [{ ok: true, value: { orderRef: 'digest-1', status: 'pending_payment' } }],
    'checkout.payment': [{ ok: true, value: { methodKey: null } }],
  } });
  flow.begin();
  await settle();
  assert.deepEqual(ops(), ['checkout.recovery', 'checkout.read', 'checkout.payment']);
  assert.deepEqual(JSON.parse(calls[2]!.body), { action: 'inspect', token: 'token-1', orderRef: 'digest-1' });
  const payment = flow.getSnapshot().payment;
  assert.equal(payment.kind === 'awaiting_payment' && payment.view, 'form');
  assert.deepEqual(payment.kind === 'awaiting_payment' && payment.actions.map(action => action.kind), ['pay', 'simulate']);
});

test('a signed-in customer without a token reads the order, then its payment without a token, and gets no settlement control', async t => {
  const { flow, calls, ops } = harness(t, { entry: { kind: 'completion' }, credential: { orderRef: latest }, replies: {
    'checkout.read': [{ ok: true, value: { orderRef: latest.toUpperCase(), status: 'pending_payment' } }],
    'checkout.payment': [{ ok: true, value: { orderRef: latest, attemptRef: attempt, state: 'indeterminate', paymentBlocked: false, readerAuthority: 'customer' } }],
  } });
  flow.begin();
  await settle();
  assert.deepEqual(ops(), ['checkout.read', 'checkout.payment']);
  assert.deepEqual(JSON.parse(calls[1]!.body), { action: 'inspect', orderRef: latest.toUpperCase() });
  const payment = flow.getSnapshot().payment;
  assert.equal(payment.kind === 'attempt' && payment.view, 'customer');
  assert.deepEqual(payment.kind === 'attempt' && payment.actions, []);
});

test('a signed-in customer without a token whose payment settles during a status read never sees the payment form', async t => {
  const own = (state: string, paymentBlocked: boolean): Reply => ({ ok: true, value: { orderRef: latest, attemptRef: attempt, state, paymentBlocked, readerAuthority: 'customer' } });
  const order = (status: string): Reply => ({ ok: true, value: { orderRef: latest, status } });
  const refused: Reply = { ok: false, code: 'starter_continuation_required' };
  const open = (st: TestContext, orders: readonly Reply[], payments: readonly Reply[]) => harness(st, { entry: { kind: 'completion' },
    credential: { orderRef: latest }, replies: { 'checkout.read': orders, 'checkout.payment': payments } });
  const form = 'awaiting_payment', pending = order('pending_payment'), paid = order('paid');
  await t.test('a captured payment is being confirmed until its order reads paid, on the first load and in the loop', async st => {
    for (const first of [[], [own('dispatched', false)]]) {
      const { flow, tick } = open(st, [...first, own('captured', true)].map(() => pending).concat(paid), [...first, own('captured', true)]);
      flow.begin();
      await settle();
      if (first.length) await tick();
      const waiting = flow.getSnapshot().payment;
      assert.deepEqual(waiting.kind === 'attempt' && [waiting.view, waiting.anchor, waiting.actions], ['confirming', 'awaiting_authority', []]);
      await tick();
      assert.equal(flow.getSnapshot().payment.kind, 'paid');
      st.mock.timers.reset();
    }
  });
  await t.test('a payment read refused on the first load reads the order anew', async st => {
    const { flow, ops } = open(st, [pending, paid], [refused]);
    flow.begin();
    await settle();
    assert.equal(flow.getSnapshot().payment.kind, 'paid');
    assert.deepEqual(ops(), ['checkout.read', 'checkout.payment', 'checkout.read']);
  });
  await t.test('an order still open after a refused payment read keeps the form', async st => {
    const { flow, ops } = open(st, [pending], [refused]);
    flow.begin();
    await settle();
    assert.equal(flow.getSnapshot().payment.kind, form);
    assert.deepEqual(ops(), ['checkout.read', 'checkout.payment', 'checkout.read']);
  });
});

test('a payment read refused while the action of the shown attempt is in flight does not discard its answer', async t => {
  const refused: ActionResult = { ok: false, code: 'starter_recovery_unavailable' };
  let answer: (result: ActionResult) => void = () => {};
  const { flow, tick } = harness(t, { entry: { kind: 'completion' }, credential: { orderRef: original, token: 'token-1' }, replies: {
    'checkout.recovery': [recovery({ recoverable: true }), recovery({ recoverable: true }), recovery({ recoverable: true }), recovery({ recoverable: false, terminalStatus: 'paid' })],
    'checkout.payment': [{ ok: true, value: { orderRef: latest, attemptRef: attempt, state: 'dispatched', methodKey: 'primary', paymentBlocked: false, continuationAvailable: true } }, refused],
    'checkout.paymentSimulate': [() => new Promise<ActionResult>(resolve => { answer = resolve; })],
  } });
  flow.begin();
  await settle();
  const shown = flow.getSnapshot().payment;
  assert.ok(shown.kind === 'attempt' && shown.actions[0]?.kind === 'simulate');
  const sent = flow.performPaymentAction({ id: shown.actions[0]!.id, kind: 'simulate', outcome: 'captured' });
  await tick();
  assert.equal(flow.getSnapshot().payment.kind, 'attempt');
  answer({ ok: true, value: { orderRef: latest, attemptRef: attempt, state: 'captured' } });
  await sent;
  await settle();
  assert.equal(flow.getSnapshot().payment.kind, 'paid');

  // Which read names the order: the recovery, the order read, or the order read after a recovery that does not name it open.
  const dispatched: ActionResult = { ok: true, value: { orderRef: latest, attemptRef: attempt, state: 'dispatched', methodKey: 'primary', paymentBlocked: false, continuationAvailable: true } };
  const inspected = (value: Record<string, unknown>) => recovery({ originalOrderRef: latest, ...value });
  const payable = inspected({ recoverable: true }), paidRecovery = inspected({ recoverable: false, terminalStatus: 'paid' });
  const unnamed: ActionResult = { ok: true, value: { recoverable: false } }, notOpen = inspected({ recoverable: false });
  const order = (status: string): ActionResult => ({ ok: true, value: { orderRef: latest, status } });
  const branches = {
    'the recovery branch': { first: payable, open: payable, paid: paidRecovery },
    'an order that can be recreated': { first: payable, open: inspected({ recoverable: true, recoveryKind: 'recreate_expired' }), paid: paidRecovery },
    'the order branch': { first: unnamed, open: unnamed, paid: unnamed },
    'an order the recovery does not name open': { first: notOpen, open: notOpen, paid: notOpen },
  } satisfies Record<string, Record<string, ActionResult>>;
  t.mock.timers.reset();
  for (const [branch, answers] of Object.entries(branches)) for (const reading of ['loop', 'return', 'action'] as const) {
    const inFlight = async (st: TestContext, paidOnRefusal = false, orderRead = order('pending_payment')) => {
      st.after(() => st.mock.timers.reset());
      const host: Record<'recovery' | 'order' | 'payment', ActionResult> = { recovery: answers.first, order: order('pending_payment'), payment: dispatched };
      const paid = () => { host.recovery = answers.paid; host.order = order('paid'); host.payment = refused; };
      let resolve!: (result: ActionResult) => void, reject!: (error: Error) => void;
      const run = harness(st, { entry: { kind: 'completion' }, credential: { orderRef: latest, token: 'token-1' }, replies: {
        'checkout.recovery': [() => host.recovery],
        'checkout.read': [() => host.order],
        'checkout.payment': [() => { const answer = host.payment; if (!answer.ok && paidOnRefusal) paid(); return answer; }],
        'checkout.paymentSimulate': [() => new Promise<ActionResult>((done, fail) => { resolve = done; reject = fail; })],
      } });
      run.flow.begin();
      await settle();
      const shown = run.flow.getSnapshot().payment;
      assert.ok(shown.kind === 'attempt' && shown.actions[0]?.kind === 'simulate');
      const sent = run.flow.performPaymentAction({ id: shown.actions[0].id, kind: 'simulate', outcome: 'captured' });
      await settle();
      host.recovery = answers.open;
      host.payment = refused;
      host.order = orderRead;
      if (reading === 'loop') await run.tick();
      else if (reading === 'return') await run.comeBack();
      else { run.timers.length = 0; await run.flow.checkStatus(); await settle(); }
      return { ...run, host, paid, sent, view: run.flow.getSnapshot().paymentView, resolve, reject };
    };
    const output = (flow: CheckoutFlow) => {
      const view = flow.getSnapshot().payment;
      assert.ok(view.kind === 'attempt' && view.actions[0]?.kind === 'simulate', `the attempt view stays: ${view.kind}`);
      return view.actions[0].states.captured;
    };
    await t.test(`${branch}, ${reading} reading: a captured answer applies`, async st => {
      const { flow, sent, paid, resolve } = await inFlight(st);
      assert.equal(output(flow).busy, true);
      paid();
      resolve({ ok: true, value: { orderRef: latest, attemptRef: attempt, state: 'captured' } });
      await sent;
      await settle();
      assert.equal(flow.getSnapshot().payment.kind, 'paid');
    });
    if (branch === 'an order the recovery does not name open') await t.test(`${branch}, ${reading} reading: a refused order read keeps the view too`, async st => {
      const { flow, sent, paid, resolve } = await inFlight(st, false, refused);
      assert.equal(output(flow).busy, true);
      paid();
      resolve({ ok: true, value: { orderRef: latest, attemptRef: attempt, state: 'captured' } });
      await sent;
      await settle();
      assert.equal(flow.getSnapshot().payment.kind, 'paid');
    });
    for (const failure of ['refused', 'thrown'] as const) await t.test(`${branch}, ${reading} reading: a ${failure} answer is shown and the page reads on`, async st => {
      const { flow, ops, sent, host, tick, resolve, reject, paid } = await inFlight(st);
      const paymentReads = () => ops().filter(operation => operation === 'checkout.payment').length;
      assert.equal(output(flow).busy, true);
      await tick();
      assert.equal(output(flow).busy, true, 'a further reading keeps the view too');
      if (failure === 'refused') resolve({ ok: false, code: 'starter_checkout_changed' }); else reject(new Error('lost'));
      await sent;
      await settle();
      assert.deepEqual([output(flow).busy, output(flow).output.kind], [false, 'refusal']);
      host.payment = dispatched;
      const before = paymentReads();
      await tick();
      assert.equal(output(flow).output.kind, 'refusal');
      assert.equal(paymentReads(), before + 1, 'the refusal from before the answer is not used after it');
      paid();
      await tick();
      assert.equal(flow.getSnapshot().payment.kind, 'paid');
    });
    await t.test(`${branch}, ${reading} reading: an order paid by then is shown at once`, async st => {
      const { flow } = await inFlight(st, true);
      assert.equal(flow.getSnapshot().payment.kind, 'paid');
    });
  }
});

test('a terminal order ends the order branch before any payment read, with a sparse matching read', async t => {
  const { flow, ops, tab } = harness(t, { entry: { kind: 'completion' }, credential: { orderRef: latest, token: 'token-1' },
    tab: new Map([[checkoutRecordKey(config.id), JSON.stringify({ v: 1, id: uuid(900), ordered: true, orderRef: latest })]]),
    replies: { 'checkout.recovery': [{ ok: false, code: 'starter_recovery_unavailable' }],
      'checkout.read': [{ ok: true, value: { orderRef: latest, status: 'paid' } }] } });
  flow.begin();
  await settle();
  assert.deepEqual(ops(), ['checkout.recovery', 'checkout.read']);
  assert.equal(flow.getSnapshot().payment.kind, 'paid');
  assert.equal(tab.has(checkoutRecordKey(config.id)), false, 'the matching paid read settles the record');
});

test('a signed-in customer read of a fulfillment_pending or fulfilled order settles as paid without a payment read', async t => {
  for (const status of ['fulfillment_pending', 'fulfilled'] as const) {
    await t.test(status, async t => {
      const { flow, ops, tab } = harness(t, { entry: { kind: 'completion' }, credential: { orderRef: latest },
        tab: new Map([[checkoutRecordKey(config.id), JSON.stringify({ v: 1, id: uuid(901), ordered: true, orderRef: latest })]]),
        replies: { 'checkout.read': [{ ok: true, value: { orderRef: latest, status } }] } });
      flow.begin();
      await settle();
      assert.deepEqual(ops(), ['checkout.read']);
      assert.equal(flow.getSnapshot().payment.kind, 'paid');
      assert.equal(tab.has(checkoutRecordKey(config.id)), false, `the matching ${status} read settles the record`);
    });
  }
});

for (const [label, credential, replies, readValid = false] of [
  ['a foreign order read', { orderRef: latest, token: 'token-1' }, {
    'checkout.recovery': [{ ok: false, code: 'starter_recovery_unavailable' }],
    'checkout.read': [{ ok: true, value: { orderRef: native(9), status: 'paid' } }] }],
  ['an order read without identity', { orderRef: latest, token: 'token-1' }, {
    'checkout.recovery': [{ ok: false, code: 'starter_recovery_unavailable' }],
    'checkout.read': [{ ok: true, value: { status: 'paid' } }] }],
  ['an order read without a credential', {}, { 'checkout.read': [{ ok: true, value: { orderRef: latest, status: 'paid' } }] }],
  ['a recovery from another origin', { orderRef: native(8), token: 'token-1' }, {
    'checkout.recovery': [recovery({ terminalStatus: 'paid' })] }],
  ['a recovery without lineage', { token: 'token-1' }, { 'checkout.recovery': [{ ok: true, value: { terminalStatus: 'paid' } }] }],
  ['a recreated execution of another order', { token: 'token-1' }, {
    'checkout.recovery': [recovery({ recreatedExecution: { latestOrderRef: native(9), attemptRef: attempt, state: 'dispatched' } })] }],
  ['a payment read of another order', { token: 'token-1' }, {
    'checkout.recovery': [recovery({ recoverable: true })],
    'checkout.payment': [{ ok: true, value: { orderRef: native(9), attemptRef: attempt, state: 'refused', methodKey: 'primary' } }] }],
  ['a payment read with unnamed attempt facts', { orderRef: latest, token: 'token-1' }, {
    'checkout.recovery': [{ ok: false, code: 'starter_recovery_unavailable' }],
    'checkout.read': [{ ok: true, value: { orderRef: latest, status: 'pending_payment' } }],
    'checkout.payment': [{ ok: true, value: { attemptRef: attempt, state: 'refused', methodKey: 'primary' } }] }, true],
] as const) {
  test(`${label} shows the recovery-unavailable refusal and keeps nothing from the answer`, async t => {
    const record = JSON.stringify({ v: 1, id: uuid(900), ordered: true, orderRef: latest });
    const { flow, tab, credentialData } = harness(t, { entry: { kind: 'completion' }, credential: credential as Record<string, string>,
      replies: replies as unknown as Partial<Record<Operation, readonly Reply[]>>, tab: new Map([[checkoutRecordKey(config.id), record]]) });
    const stored = credentialData.get(purchaseRecordKey(config.id));
    flow.begin();
    await settle();
    const payment = flow.getSnapshot().payment;
    assert.deepEqual(payment.kind === 'refused' && [payment.copy, payment.code], ['recoveryUnavailable', 'starter_recovery_unavailable']);
    assert.equal(tab.get(checkoutRecordKey(config.id)), record, 'the record is not retired');
    // Only an authorized order read teaches the order state; a refused answer teaches nothing.
    if (!readValid) assert.equal(tab.has(`neutral-store:checkout-order-state:v1:${config.id}`), false, 'no order state is learned');
    assert.equal(credentialData.get(purchaseRecordKey(config.id)), stored, 'no credential is remembered');
  });
}

test('a refused attempt offers the card retry with the token first, then the inline retry, then the bearer retry', async t => {
  const refused = (facts: Record<string, unknown>): ActionResult => ({ ok: true, value: { orderRef: latest, attemptRef: attempt, state: 'refused', methodKey: 'primary', ...facts } });
  const cases = [
    [{ canCardRetry: true, canInlineRetry: true }, 'retry_card', { orderRef: latest, token: 'token-1', expectedAttemptRef: attempt, locale }, 'checkout.tokenPay'],
    [{ canInlineRetry: true }, 'retry_inline', { methodKey: 'secondary', orderRef: latest, expectedAttemptRef: attempt, retryRequestId: uuid(4),
      // Three reads took identifiers 1 to 3; the offered control generated the fourth as its retry request ID.
      executionRail: 'sandbox', locale }, 'checkout.inlineRetry'],
    [{}, 'retry_token', { methodKey: 'secondary', token: 'token-1', executionRail: 'sandbox', locale }, 'checkout.tokenPay'],
  ] as const;
  for (const [facts, kind, body, operation] of cases) {
    await t.test(kind, async t => {
      const { flow, calls } = harness(t, { entry: { kind: 'completion' }, credential: { orderRef: latest, token: 'token-1' }, replies: {
        'checkout.recovery': [{ ok: false, code: 'starter_recovery_unavailable' }],
        'checkout.read': [{ ok: true, value: { orderRef: latest, status: 'pending_payment' } }],
        'checkout.payment': [refused(facts)],
        [operation]: [{ ok: false, code: 'starter_checkout_changed' } as const],
      } });
      flow.begin();
      await settle();
      const payment = flow.getSnapshot().payment;
      const action = payment.kind === 'attempt' ? payment.actions[0]! : undefined;
      assert.equal(action?.kind, kind);
      await flow.performPaymentAction(kind === 'retry_card' ? { id: action!.id, kind } : { id: action!.id, kind, methodKey: 'secondary' } as never);
      const sent = calls.filter(call => call.operation === operation);
      assert.equal(sent.length, 1);
      assert.equal(sent[0]!.body, JSON.stringify(body));
    });
  }
});

test('a provider address reaches the buyer only from an answer bound to this order on a provider rail', async t => {
  const destination = 'https://provider.example.test/pay/1';
  const inspection = { orderRef: latest, attemptRef: attempt, state: 'awaiting_payment', methodKey: 'primary', canInlineRetry: false,
    action: { kind: 'redirect', url: destination } };
  const redirectOf = (flow: CheckoutFlow) => {
    const payment = flow.getSnapshot().payment;
    assert.ok(payment.kind === 'awaiting_payment' && payment.view === 'redirect', JSON.stringify(payment));
    return payment;
  };
  const refusedOf = (flow: CheckoutFlow) => {
    const payment = flow.getSnapshot().payment;
    return [payment.kind, 'code' in payment ? payment.code : undefined, 'destination' in payment];
  };
  // The host's answer decides the rail; the sandbox display setting, which the managed pages always turn on, never does.
  const providerOnly = [
    ['a provider-only owned host', { sandboxPayments: false, sandboxEligibility: 'answer' as const }, {}],
    ['a managed host without sandbox payments', { sandboxPayments: false }, {}],
    ['an owned page showing sandbox controls on a provider-only host', { sandboxPayments: true, sandboxEligibility: 'answer' as const }, {}],
    ['a managed page showing sandbox controls on a provider-only host', { sandboxPayments: true }, {}],
  ] as const;
  const sandboxRail = [
    ['an owned host that admits the sandbox rail', { sandboxPayments: false, sandboxEligibility: 'answer' as const }, { sandboxPayment: true }],
    ['a managed host that admits the sandbox rail', { sandboxPayments: true }, { sandboxPayment: true }],
    ['a managed page hiding sandbox controls on a sandbox host', { sandboxPayments: false }, { sandboxPayment: true }],
  ] as const;
  const run = (t: TestContext, sandbox: Pick<CheckoutFlowOptions, 'sandboxPayments' | 'sandboxEligibility'>, read: object, payment: object,
    tokenPay?: Reply) => harness(t, { entry: { kind: 'completion' }, credential: { orderRef: latest, token: 'token-1' }, sandbox, replies: {
    'checkout.recovery': [{ ok: false, code: 'starter_recovery_unavailable' }],
    'checkout.read': [{ ok: true, value: { orderRef: latest, status: 'pending_payment', ...read } }],
    'checkout.payment': [{ ok: true, value: payment }, { ok: true, value: { orderRef: latest, methodKey: null } }],
    ...(tokenPay ? { 'checkout.tokenPay': [tokenPay] } : {}),
  } });
  // A provider rail: the bound answer's address is the buyer's continuation, with no sandbox payment.
  for (const [name, sandbox, read] of providerOnly) await t.test(`${name} links the address of a bound answer`, async t => {
    const { flow, ops } = run(t, sandbox, read, inspection);
    flow.begin();
    await settle();
    const payment = redirectOf(flow);
    assert.equal(payment.destination, destination);
    assert.deepEqual(payment.actions, []);
    assert.ok(!ops().includes('checkout.tokenPay'));
  });
  // An answer that names no order, or no attempt, is not bound to this payment: on a provider rail it is refused.
  for (const [name, sandbox, read] of providerOnly) {
    for (const [unbound, payment] of [
      ['no order or attempt', { state: 'awaiting_payment', methodKey: 'primary', action: inspection.action }],
      ['no attempt', { orderRef: latest, state: 'awaiting_payment', methodKey: 'primary', action: inspection.action }],
    ] as const) await t.test(`${name} refuses an answer naming ${unbound}`, async t => {
      const { flow } = run(t, sandbox, read, payment);
      flow.begin();
      await settle();
      assert.deepEqual(refusedOf(flow), ['refused', 'starter_recovery_unavailable', false]);
    });
  }
  // The sandbox rail ignores the address, bound or not: the sandbox payment continues, as the hosted scenarios need.
  for (const [name, sandbox, read] of sandboxRail) {
    for (const [binding, payment] of [['a bound', inspection], ['an unbound', { state: 'awaiting_payment', methodKey: 'primary', action: inspection.action }]] as const) {
      await t.test(`${name} offers the sandbox payment for ${binding} answer and shows no address`, async t => {
        const { flow, ops } = run(t, sandbox, read, payment);
        flow.begin();
        await settle();
        const shown = redirectOf(flow);
        assert.ok(!('destination' in shown), JSON.stringify(shown));
        assert.deepEqual(shown.actions.map(action => [action.kind, 'anchor' in action ? action.anchor : undefined]), [['pay', 'continue_payment']]);
        assert.ok(!ops().includes('checkout.tokenPay'));
      });
    }
  }
  // A sandbox payment's answer naming a provider address, for this order or another, is ignored: the page reads again.
  for (const [name, orderRef] of [['this order', latest], ['another order', native(9)]] as const) {
    await t.test(`a sandbox payment answer naming a provider address for ${name} leads to a read`, async t => {
      const { flow, ops } = run(t, { sandboxPayments: true }, { sandboxPayment: true }, inspection,
        { ok: true, value: { orderRef, status: 'pending_payment', attemptRef: attempt, action: { kind: 'redirect', url: destination } } });
      flow.begin();
      await settle();
      const pay = redirectOf(flow).actions.find(action => action.kind === 'pay')!;
      await flow.performPaymentAction({ id: pay.id, kind: 'pay', methodKey: 'primary' });
      await settle();
      const payment = flow.getSnapshot().payment;
      assert.ok(!('destination' in payment), JSON.stringify(payment));
      assert.deepEqual(ops().filter(operation => operation === 'checkout.payment').length, 2);
    });
  }
});

test('a provider continuation keeps a replacement payable and refuses an address that is not a provider address', async t => {
  const destination = 'https://provider.example.test/replacement';
  const replacement = { latestOrderRef: latest, attemptRef: attempt, state: 'dispatched' };
  const inspection = (url: string) => ({ orderRef: latest, attemptRef: attempt, state: 'dispatched', paymentBlocked: false, canTokenPay: false,
    continuationAvailable: false, methodKey: null, canInlineRetry: false, action: { kind: 'redirect', url } });
  const pages = [['owned', { sandboxPayments: false, sandboxEligibility: 'answer' as const }], ['managed', { sandboxPayments: true }]] as const;
  // A replacement whose provider action has no method: the provider address is the buyer's continuation.
  for (const [page, sandbox] of pages) await t.test(`a replacement on a provider rail, ${page}`, async t => {
    const { flow } = harness(t, { entry: { kind: 'completion' }, credential: { token: 'token-1' }, sandbox, replies: {
      'checkout.recovery': [recovery({ recoverable: false, recreatedExecution: replacement })],
      'checkout.payment': [{ ok: true, value: inspection(destination) }],
    } });
    flow.begin();
    await settle();
    const payment = flow.getSnapshot().payment;
    assert.deepEqual(payment.kind === 'awaiting_payment' && [payment.view, payment.destination], ['redirect', destination], JSON.stringify(payment));
  });
  // The same attempt and order written in upper case are the same references, as everywhere else in the flow.
  for (const [page, sandbox] of pages) await t.test(`a replacement whose reply writes its references in upper case, ${page}`, async t => {
    const { flow } = harness(t, { entry: { kind: 'completion' }, credential: { token: 'token-1' }, sandbox, replies: {
      'checkout.recovery': [recovery({ recoverable: false, recreatedExecution: replacement })],
      'checkout.payment': [{ ok: true, value: { ...inspection(destination), orderRef: latest.toUpperCase(), attemptRef: attempt.toUpperCase() } }],
    } });
    flow.begin();
    await settle();
    const payment = flow.getSnapshot().payment;
    assert.deepEqual(payment.kind === 'awaiting_payment' && [payment.view, payment.destination], ['redirect', destination], JSON.stringify(payment));
  });
  // A replacement whose provider action has a method still accepts only the named attempt and leaves another attempt waiting.
  for (const [page, sandbox] of pages) {
    await t.test(`a replacement with a method whose reply names the same attempt, ${page}`, async t => {
      const { flow } = harness(t, { entry: { kind: 'completion' }, credential: { token: 'token-1' }, sandbox, replies: {
        'checkout.recovery': [recovery({ recoverable: false, recreatedExecution: replacement })],
        'checkout.payment': [{ ok: true, value: { ...inspection(destination), methodKey: 'card' } }],
      } });
      flow.begin();
      await settle();
      const payment = flow.getSnapshot().payment;
      assert.deepEqual(payment.kind === 'awaiting_payment' && [payment.view, payment.destination], ['redirect', destination], JSON.stringify(payment));
    });
    for (const methodKey of ['card', 'primary'] as const) {
      await t.test(`a replacement with methodKey ${methodKey} whose reply names another attempt, ${page}`, async t => {
        const { flow } = harness(t, { entry: { kind: 'completion' }, credential: { token: 'token-1' }, sandbox, replies: {
          'checkout.recovery': [recovery({ recoverable: false, recreatedExecution: replacement })],
          'checkout.payment': [{ ok: true, value: { ...inspection(destination), methodKey, attemptRef: native(8) } }],
        } });
        flow.begin();
        await settle();
        const payment = flow.getSnapshot().payment;
        assert.deepEqual(payment.kind === 'attempt' && [payment.view, payment.attempt.attemptRef], ['recreated', attempt], JSON.stringify(payment));
        assert.ok(!('destination' in payment), JSON.stringify(payment));
      });
    }
  }
  // A reply that names another attempt, or another order, than the recovery names is never the buyer's continuation: the
  // named attempt stays waiting with no link, and a reply of another order is refused like any read of another order.
  for (const [page, sandbox] of pages) {
    for (const url of [destination, '/provider']) {
      await t.test(`a replacement whose reply names another attempt, ${url}, ${page}`, async t => {
        const { flow } = harness(t, { entry: { kind: 'completion' }, credential: { token: 'token-1' }, sandbox, replies: {
          'checkout.recovery': [recovery({ recoverable: false, recreatedExecution: replacement })],
          'checkout.payment': [{ ok: true, value: { ...inspection(url), attemptRef: native(8) } }],
        } });
        flow.begin();
        await settle();
        const payment = flow.getSnapshot().payment;
        assert.deepEqual(payment.kind === 'attempt' && [payment.view, payment.attempt.attemptRef], ['recreated', attempt], JSON.stringify(payment));
        assert.ok(!('destination' in payment), JSON.stringify(payment));
      });
    }
    await t.test(`a replacement whose reply names another order, ${page}`, async t => {
      const { flow } = harness(t, { entry: { kind: 'completion' }, credential: { token: 'token-1' }, sandbox, replies: {
        'checkout.recovery': [recovery({ recoverable: false, recreatedExecution: replacement })],
        'checkout.payment': [{ ok: true, value: { ...inspection(destination), orderRef: native(9) } }],
      } });
      flow.begin();
      await settle();
      const payment = flow.getSnapshot().payment;
      assert.deepEqual(payment.kind === 'refused' && payment.code, 'starter_recovery_unavailable', JSON.stringify(payment));
    });
  }
  // The sandbox rail keeps the replacement's settlement controls.
  await t.test('a replacement on the sandbox rail', async t => {
    const { flow } = harness(t, { entry: { kind: 'completion' }, credential: { token: 'token-1' }, replies: {
      'checkout.recovery': [recovery({ recoverable: false, recreatedExecution: replacement, sandboxPayment: true })],
      'checkout.payment': [{ ok: true, value: inspection(destination) }],
    } });
    flow.begin();
    await settle();
    const payment = flow.getSnapshot().payment;
    assert.equal(payment.kind === 'attempt' && payment.view, 'recreated');
    assert.ok('actions' in payment && payment.actions.some(action => action.kind === 'simulate'));
  });
  // An address that is not an absolute provider address is refused, never shown as a payment with nothing to do.
  for (const [page, sandbox] of pages) {
    for (const url of ['/provider', 'javascript:void(0)']) {
      await t.test(`an order with ${url}, ${page}`, async t => {
        const { flow } = harness(t, { entry: { kind: 'completion' }, credential: { orderRef: latest, token: 'token-1' }, sandbox, replies: {
          'checkout.recovery': [{ ok: false, code: 'starter_recovery_unavailable' }],
          'checkout.read': [{ ok: true, value: { orderRef: latest, status: 'pending_payment' } }],
          'checkout.payment': [{ ok: true, value: { ...inspection(url), methodKey: 'primary' } }],
        } });
        flow.begin();
        await settle();
        const payment = flow.getSnapshot().payment;
        assert.deepEqual(payment.kind === 'refused' && [payment.copy, payment.code], ['recoveryUnavailable', 'starter_recovery_unavailable'],
          JSON.stringify(payment));
      });
      await t.test(`a replacement with ${url}, ${page}`, async t => {
        const { flow } = harness(t, { entry: { kind: 'completion' }, credential: { token: 'token-1' }, sandbox, replies: {
          'checkout.recovery': [recovery({ recoverable: false, recreatedExecution: replacement })],
          'checkout.payment': [{ ok: true, value: inspection(url) }],
        } });
        flow.begin();
        await settle();
        const payment = flow.getSnapshot().payment;
        assert.deepEqual(payment.kind === 'refused' && [payment.copy, payment.code], ['recoveryUnavailable', 'starter_recovery_unavailable'],
          JSON.stringify(payment));
      });
    }
  }
});

// The repository's fixture answers a sandbox payment with its scripted provider address; on the sandbox rail that address
// is ignored, and the page reads the attempt again and offers its settlement, as the hosted scenarios need.
test('a sandbox payment of a fixture order reads the attempt again and settles it, whatever address its answer names', async t => {
  const store = selectDemoConfiguration(demoStorefrontProof.configurations[0]);
  const clock = Date.UTC(2035, 0, 1);
  for (const [scenario, mode, outcomes, end] of [
    ['paid_pending_activation', 'subscription', ['captured'], 'paid_pending_activation'],
    ['reload_pending_attempt', 'one_time', ['indeterminate', 'captured'], 'paid'],
  ] as const) {
    for (const owned of [false, true]) await t.test(`${scenario}, ${owned ? 'owned' : 'managed'}`, async t => {
      const script = createFixtureBindings({ scenario, clock: { now: () => clock }, identifierSeed: scenario });
      const { bindings } = fixtureActions(script, `session-${scenario}`, store, clock, false, `scenario:${scenario}`);
      const act = (operation: ManagedOperation, input: ActionInput, commandKey: string) =>
        dispatchAction(bindings, operation, input, { config: store, commandKey, actor: { customerRef: null, operatorRef: null } });
      const parsed = parseSelectionEntry(store, new URL(demoStorefrontProof.routes!.selectionEntry![mode]!, 'https://example.test').searchParams);
      assert.ok(parsed.kind === 'read');
      const selection = { cart: parsed.candidate, email: 'buyer@example.test', termsAccepted: true, termsRevision: store.legal.revision,
        acquisitionCapability: ACQUISITION_TERMS_CAPABILITY };
      const quote = await act('offer.validate', selection, 'quote-key');
      assert.ok(quote.ok && isRecord(quote.value), JSON.stringify(quote));
      const created = await act('checkout.create', { ...selection, expectedTotal: quote.value.expectedTotal }, 'create-key');
      assert.ok(created.ok && isRecord(created.value), JSON.stringify(created));
      const { orderRef, token } = created.value as { orderRef: string; token: string };
      const host: Reply = (input, call) => act(call.operation as ManagedOperation, input, call.key);
      const { flow, ops } = harness(t, { entry: { kind: 'completion' }, config: store, credential: { orderRef, token },
        ...(owned ? { sandbox: { sandboxPayments: true, sandboxEligibility: 'answer' as const } } : {}),
        replies: Object.fromEntries(['checkout.recovery', 'checkout.read', 'checkout.payment', 'checkout.tokenPay',
          'checkout.paymentSimulate', 'payment.simulate'].map(operation => [operation, [host]])) });
      flow.begin();
      await settle();
      const form = flow.getSnapshot().payment;
      const pay = 'actions' in form ? form.actions.find(action => action.kind === 'pay') : undefined;
      assert.ok(pay, JSON.stringify(form));
      await flow.performPaymentAction({ id: pay.id, kind: 'pay', methodKey: 'primary' });
      await settle();
      for (const outcome of outcomes) {
        const shown = flow.getSnapshot().payment;
        assert.ok(shown.kind === 'attempt' && !('destination' in shown), JSON.stringify(shown));
        const simulate = shown.actions.find(action => action.kind === 'simulate');
        assert.ok(simulate, 'the attempt offers its sandbox settlement');
        await flow.performPaymentAction({ id: simulate.id, kind: 'simulate', outcome });
        await settle();
      }
      assert.equal(flow.getSnapshot().payment.kind, end);
      assert.ok(ops().filter(operation => operation === 'checkout.read').length >= 2, 'the payment answer is followed by a read');
    });
  }
});

test('an action form keeps its key for the same input, takes a new one for a changed input or after a reset, and ignores stale ids', async t => {
  const { flow, calls } = harness(t, { entry: { kind: 'completion' }, credential: { orderRef: latest, token: 'token-1' }, replies: {
    'checkout.recovery': [{ ok: false, code: 'starter_recovery_unavailable' }],
    'checkout.read': [{ ok: true, value: { orderRef: latest, status: 'pending_payment' } }],
    'checkout.payment': [{ ok: true, value: { methodKey: null } }],
    'checkout.tokenPay': [{ ok: false, code: 'starter_transport_unavailable' }],
  } });
  flow.begin();
  await settle();
  const payment = flow.getSnapshot().payment;
  const pay = payment.kind === 'awaiting_payment' ? payment.actions.find(action => action.kind === 'pay')! : undefined;
  assert.ok(pay);
  await flow.performPaymentAction({ id: pay.id, kind: 'pay', methodKey: 'primary' });
  await flow.performPaymentAction({ id: pay.id, kind: 'pay', methodKey: 'primary' });
  await flow.performPaymentAction({ id: pay.id, kind: 'pay', methodKey: 'secondary' });
  flow.forgetPaymentAction({ id: pay.id });
  await flow.performPaymentAction({ id: pay.id, kind: 'pay', methodKey: 'secondary' });
  await flow.performPaymentAction({ id: 'stale', kind: 'pay', methodKey: 'primary' });
  await flow.performPaymentAction({ id: pay.id, kind: 'retry_token', methodKey: 'primary' });
  const keys = calls.filter(call => call.operation === 'checkout.tokenPay').map(call => call.key);
  assert.equal(keys.length, 4);
  assert.equal(keys[0], keys[1]);
  assert.equal(new Set(keys).size, 3);
});

test('an answer to a send the buyer edited after dispatch applies nothing and reads nothing', async t => {
  for (const [label, editAfterSend] of [['edited', true], ['unedited', false]] as const) {
    await t.test(label, async t => {
      let release: (result: ActionResult) => void = () => {};
      const { flow, ops } = harness(t, { entry: { kind: 'completion' }, credential: { orderRef: latest, token: 'token-1' }, replies: {
        'checkout.recovery': [{ ok: false, code: 'starter_recovery_unavailable' }],
        'checkout.read': [{ ok: true, value: { orderRef: latest, status: 'pending_payment' } }],
        'checkout.payment': [{ ok: true, value: { methodKey: null } }],
        'checkout.tokenPay': [() => new Promise<ActionResult>(resolve => { release = resolve; })],
      } });
      flow.begin();
      await settle();
      const before = flow.getSnapshot();
      const pay = before.payment.kind === 'awaiting_payment' ? before.payment.actions.find(action => action.kind === 'pay')! : undefined;
      assert.ok(pay);
      const sent = flow.performPaymentAction({ id: pay.id, kind: 'pay', methodKey: 'primary' });
      await settle();
      // The buyer selects another method while the payment is held; then the earlier answer arrives.
      if (editAfterSend) flow.editPaymentAction({ id: pay.id });
      release({ ok: true, value: { orderRef: latest, attemptRef: attempt, state: 'dispatched' } });
      await sent;
      await settle();
      const after = flow.getSnapshot();
      if (editAfterSend) {
        assert.deepEqual(ops(), ['checkout.recovery', 'checkout.read', 'checkout.payment', 'checkout.tokenPay'], 'no follow-up read');
        assert.equal(after.paymentView, before.paymentView, 'the view is not replaced');
        const kept = after.payment.kind === 'awaiting_payment' ? after.payment.actions.find(action => action.id === pay.id) : undefined;
        assert.deepEqual(kept && 'state' in kept && kept.state, { busy: false, output: { kind: 'loading' } });
      } else {
        // The control: an answer to the unedited send replaces the view and reads the status again.
        assert.deepEqual(ops().slice(3), ['checkout.tokenPay', 'checkout.recovery', 'checkout.read', 'checkout.payment']);
        assert.notEqual(after.paymentView, before.paymentView);
      }
    });
  }
});

test('each buyer-link send and send again carries a fresh key and an empty payload', async t => {
  const { flow, calls } = harness(t, { entry: { kind: 'completion' }, credential: { orderRef: latest, token: 'token-1' }, embeddedBrowser: true, replies: {
    'checkout.recovery': [{ ok: false, code: 'starter_recovery_unavailable' }],
    'checkout.read': [{ ok: true, value: { orderRef: latest, status: 'pending_payment' } }],
    'checkout.payment': [{ ok: true, value: { orderRef: latest, attemptRef: attempt, state: 'dispatched', methodKey: 'primary', continuationAvailable: true } }],
    'checkout.paymentLink': [{ ok: true, value: {} }],
  } });
  flow.begin();
  await settle();
  const link = () => {
    const payment = flow.getSnapshot().payment;
    return (payment.kind === 'attempt' ? payment.actions.find(action => action.kind === 'buyer_link') : undefined) as Extract<PaymentAction, { kind: 'buyer_link' }>;
  };
  await flow.performPaymentAction({ id: link().id, kind: 'buyer_link' });
  assert.equal(link().sent, true);
  await flow.performPaymentAction({ id: link().id, kind: 'buyer_link' });
  const sent = calls.filter(call => call.operation === 'checkout.paymentLink');
  assert.deepEqual(sent.map(call => call.body), ['{}', '{}']);
  assert.notEqual(sent[0]!.key, sent[1]!.key);
});

test('a card return is recorded once and schedules exactly one authoritative card read', async t => {
  const order = { ...pending(latest), total: { amountMinor: 100, currency: 'USD' }, tax: { amountMinor: 8, currency: 'USD' },
    paymentHandoff: { kind: 'client-confirmed', clientSecret: 'secret', attemptRef: attempt } };
  const { flow, ops, tab } = harness(t, { entry: { kind: 'completion' }, credential: { orderRef: latest, token: 'token-1' }, replies: {
    'checkout.recovery': [{ ok: false, code: 'starter_recovery_unavailable' }],
    'checkout.read': [{ ok: true, value: order }, { ok: true, value: pending(latest) }],
  } });
  flow.begin();
  await settle();
  assert.deepEqual(ops(), ['checkout.recovery', 'checkout.read'], 'an embedded handoff ends the order branch before any payment read');
  const shown = flow.getSnapshot().payment;
  assert.equal(shown.kind, 'card');
  const card = shown.kind === 'card' ? shown.card : undefined;
  assert.deepEqual([card?.amount, card?.tax, card?.payload], [order.total, order.tax, 'secret']);
  const first = card!.recordReturn();
  await settle();
  assert.equal(first.accepted, true);
  assert.deepEqual(ops(), ['checkout.recovery', 'checkout.read', 'checkout.read']);
  assert.equal(flow.getSnapshot().payment.kind, 'awaiting_authority');
  assert.ok(tab.get(`neutral-store:card-return:v1:${config.id}:${latest}`)?.includes(attempt));
  const duplicate = card!.recordReturn();
  await settle();
  assert.equal(duplicate.accepted, false);
  assert.equal(ops().length, 3, 'a duplicate return schedules nothing');
  flow.dispose();
  assert.equal(card!.recordReturn().accepted, false);
});

test('a card return after the page is gone records nothing and reads nothing', async t => {
  const order = { ...pending(latest), total: { amountMinor: 100, currency: 'USD' },
    paymentHandoff: { kind: 'client-confirmed', clientSecret: 'secret', attemptRef: attempt } };
  const { flow, ops, tab } = harness(t, { entry: { kind: 'completion' }, credential: { orderRef: latest, token: 'token-1' }, replies: {
    'checkout.recovery': [{ ok: false, code: 'starter_recovery_unavailable' }], 'checkout.read': [{ ok: true, value: order }] } });
  flow.begin();
  await settle();
  const shown = flow.getSnapshot().payment;
  const card = shown.kind === 'card' ? shown.card : undefined;
  flow.dispose();
  assert.equal(card!.recordReturn().accepted, false);
  await settle();
  assert.equal(ops().length, 2);
  assert.equal(tab.has(`neutral-store:card-return:v1:${config.id}:${latest}`), false);
});

test('a card without a verified total is unavailable and mounts nothing', async t => {
  const order = { ...pending(latest), total: { amountMinor: 1.5, currency: 'USD' },
    paymentHandoff: { kind: 'client-confirmed', clientSecret: 'secret' } };
  const { flow, ops } = harness(t, { entry: { kind: 'completion' }, credential: { orderRef: latest, token: 'token-1' }, replies: {
    'checkout.recovery': [{ ok: false, code: 'starter_recovery_unavailable' }], 'checkout.read': [{ ok: true, value: order }] } });
  flow.begin();
  await settle();
  const shown = flow.getSnapshot().payment;
  assert.deepEqual(shown.kind === 'card' && [shown.card.amount, shown.card.recordReturn().accepted], [null, true]);
  await settle();
  assert.equal(ops().length, 2);
});

test('each sandbox outcome group posts its own operation from its own branch, one group per view, and success reads again', async t => {
  const simulateOf = (flow: CheckoutFlow) => {
    const payment = flow.getSnapshot().payment;
    const groups = 'actions' in payment ? payment.actions.filter(action => action.kind === 'simulate') : [];
    assert.equal(groups.length, 1, 'one group per view');
    assert.deepEqual(groups[0]!.kind === 'simulate' && groups[0]!.outcomes, ['captured', 'refused', 'expired', 'indeterminate']);
    return groups[0]!;
  };
  const cases = [
    ['recreated attempt', { token: 'token-1' }, {
      'checkout.recovery': [recovery({ recreatedExecution: { latestOrderRef: latest, attemptRef: attempt, state: 'dispatched' } })],
      'checkout.payment': [{ ok: true, value: { orderRef: latest, methodKey: null } }],
    }, 'checkout.recoverySimulate', { token: 'token-1', orderRef: latest, attemptRef: attempt, outcome: 'captured', locale }],
    ['pending attempt', { orderRef: latest, token: 'token-1' }, {
      'checkout.recovery': [{ ok: false, code: 'starter_recovery_unavailable' }],
      'checkout.read': [{ ok: true, value: { orderRef: latest, status: 'pending_payment' } }],
      'checkout.payment': [{ ok: true, value: { orderRef: latest, attemptRef: attempt, state: 'dispatched', methodKey: 'primary' } }],
    }, 'checkout.paymentSimulate', { orderRef: latest, token: 'token-1', attemptRef: attempt, outcome: 'captured', locale }],
    ['order without an attempt', { orderRef: latest, token: 'token-1' }, {
      'checkout.recovery': [{ ok: false, code: 'starter_recovery_unavailable' }],
      'checkout.read': [{ ok: true, value: { orderRef: latest, status: 'pending_payment' } }],
      'checkout.payment': [{ ok: true, value: { methodKey: null } }],
    }, 'payment.simulate', { orderRef: latest, token: 'token-1', outcome: 'captured', locale }],
  ] as const;
  for (const [label, credential, replies, operation, body] of cases) {
    await t.test(label, async t => {
      const { flow, calls, ops } = harness(t, { entry: { kind: 'completion' }, credential: credential as Record<string, string>,
        replies: { ...replies, [operation]: [{ ok: true, value: {} }] } as unknown as Partial<Record<Operation, readonly Reply[]>> });
      flow.begin();
      await settle();
      const group = simulateOf(flow);
      const before = ops().length;
      await flow.performPaymentAction({ id: group.id, kind: 'simulate', outcome: 'captured' });
      const sent = calls.filter(call => call.operation.endsWith('imulate'));
      assert.deepEqual(sent.map(call => [call.operation, JSON.parse(call.body)]), [[operation, body]]);
      // The answer asks the status machine for a read: only read operations follow the simulation.
      await settle();
      const after = ops().slice(before + 1);
      assert.ok(after.length > 0, 'a read follows');
      assert.ok(after.every(item => ['checkout.recovery', 'checkout.read', 'checkout.payment'].includes(item)), after.join());
    });
  }
});

test('the owned gate offers sandbox outcomes when the host marks the payment eligible, and for a replacement only then', async t => {
  const recreated = { latestOrderRef: latest, attemptRef: attempt, state: 'dispatched' };
  const replacement = (flag: object) => ({
    'checkout.recovery': [recovery({ recreatedExecution: recreated, ...flag })],
    'checkout.payment': [{ ok: true, value: { orderRef: latest, methodKey: null } }],
  });
  const pending = (flag: object) => ({
    'checkout.recovery': [{ ok: false, code: 'starter_recovery_unavailable' }],
    'checkout.read': [{ ok: true, value: { orderRef: latest, status: 'pending_payment', ...flag } }],
    'checkout.payment': [{ ok: true, value: { orderRef: latest, attemptRef: attempt, state: 'dispatched', methodKey: 'primary' } }],
  });
  const eligible = { sandboxPayment: true };
  const cases = [
    ['a replacement the host marks eligible', true, replacement(eligible), true],
    ['a replacement without the mark, whatever the configuration says', true, replacement({}), false],
    ['a pending attempt the host marks eligible without sandbox configuration', false, pending(eligible), true],
    ['a pending attempt under sandbox configuration', true, pending({}), true],
    ['a pending attempt with neither', false, pending({}), false],
  ] as const;
  for (const [label, sandboxPayments, replies, offered] of cases) {
    await t.test(label, async t => {
      const credential = 'checkout.read' in replies ? { orderRef: latest, token: 'token-1' } : { token: 'token-1' };
      const { flow } = harness(t, { entry: { kind: 'completion' }, credential,
        replies: replies as unknown as Partial<Record<Operation, readonly Reply[]>>, sandbox: { sandboxPayments, sandboxEligibility: 'answer' } });
      flow.begin();
      await settle();
      const payment = flow.getSnapshot().payment;
      assert.equal(payment.kind, 'attempt');
      assert.equal('actions' in payment && payment.actions.some(action => action.kind === 'simulate'), offered);
    });
  }
  // The host recreates only with sandbox writes, so the attempt a recovery payment started offers its outcomes.
  await t.test('the attempt a recovery payment started', async t => {
    const { flow } = harness(t, { entry: { kind: 'completion' }, credential: { token: 'token-1' }, sandbox: { sandboxPayments: false, sandboxEligibility: 'answer' },
      replies: {
        // As the host answers a recreation: the same original order and the new replacement as the latest one.
        'checkout.recovery': [recovery({ recoverable: true, recoveryKind: 'recreate_expired' }),
          recovery({ latestOrderRef: native(4), attemptRef: attempt, state: 'dispatched' })],
        'checkout.payment': [{ ok: true, value: { orderRef: latest, attemptRef: null, state: null, paymentBlocked: false, canTokenPay: false,
          continuationAvailable: false, methodKey: null, canInlineRetry: false } }],
      } as unknown as Partial<Record<Operation, readonly Reply[]>> });
    flow.begin();
    await settle();
    const offered = flow.getSnapshot().payment;
    const recreate = 'actions' in offered ? offered.actions.find(action => action.kind === 'recreate') : undefined;
    assert.ok(recreate);
    await flow.performPaymentAction({ id: recreate.id, kind: 'recreate' });
    const started = flow.getSnapshot().payment;
    assert.equal(started.kind === 'attempt' && started.view, 'recreated');
    assert.ok('actions' in started && started.actions.some(action => action.kind === 'simulate'));
  });
  // The managed pages keep their policy: the configuration alone decides, for a replacement too.
  const { flow } = harness(t, { entry: { kind: 'completion' }, credential: { token: 'token-1' },
    replies: replacement({}) as unknown as Partial<Record<Operation, readonly Reply[]>> });
  flow.begin();
  await settle();
  const payment = flow.getSnapshot().payment;
  assert.ok('actions' in payment && payment.actions.some(action => action.kind === 'simulate'));
});

test('a recovery payment answer outside the inspected lineage is refused before it shows an attempt or a control', async t => {
  for (const [name, answer] of [
    ['a foreign original order', { originalOrderRef: native(7), latestOrderRef: native(8) }],
    ['the inspected order as the latest', { originalOrderRef: original, latestOrderRef: latest }],
    ['no latest order', { originalOrderRef: original }],
  ] as const) {
    for (const managed of [true, false]) await t.test(`${name}, ${managed ? 'managed' : 'owned'}`, async t => {
      const { flow } = harness(t, { entry: { kind: 'completion' }, credential: { orderRef: original, token: 'token-1' },
        ...(managed ? {} : { sandbox: { sandboxPayments: true, sandboxEligibility: 'answer' as const } }),
        replies: {
          'checkout.recovery': [recovery({ recoverable: true, recoveryKind: 'recreate_expired' }),
            { ok: true, value: { ...answer, attemptRef: attempt, state: 'refused', canTokenPay: true } }],
          'checkout.payment': [{ ok: true, value: { orderRef: latest, attemptRef: null, state: null, paymentBlocked: false, canTokenPay: false,
            continuationAvailable: false, methodKey: null, canInlineRetry: false } }],
        } as unknown as Partial<Record<Operation, readonly Reply[]>> });
      flow.begin();
      await settle();
      const offered = flow.getSnapshot().payment;
      const recreate = 'actions' in offered ? offered.actions.find(action => action.kind === 'recreate') : undefined;
      assert.ok(recreate);
      await flow.performPaymentAction({ id: recreate.id, kind: 'recreate' });
      const refused = flow.getSnapshot().payment;
      assert.deepEqual({ kind: refused.kind, code: 'code' in refused ? refused.code : undefined },
        { kind: 'refused', code: 'starter_recovery_unavailable' }, managed ? 'managed' : 'owned');
      assert.ok(!('actions' in refused) && !('attempt' in refused));
    });
  }
});

for (const mode of ['subscription', 'one-time'] as const) test(`a guest whose ${mode} payment settles during a status read sees the paid order`, async t => {
  const dispatched = { orderRef: latest, attemptRef: attempt, state: 'dispatched', methodKey: 'primary', paymentBlocked: false, continuationAvailable: true };
  const payable = recovery({ recoverable: true });
  const paid = recovery({ recoverable: false, terminalStatus: 'paid', ...(mode === 'subscription' ? { activationPending: true } : {}) });
  const paidKind = mode === 'subscription' ? 'paid_pending_activation' : 'paid';
  const blocked = { ok: true as const, value: { ...dispatched, state: 'captured', paymentBlocked: true, continuationAvailable: false } };
  const refused = { ok: false as const, code: 'starter_recovery_unavailable' };
  const open = (st: TestContext, recoveries: readonly Reply[], payments: readonly Reply[], extra: Partial<Record<Operation, readonly Reply[]>> = {}) =>
    harness(st, { entry: { kind: 'completion' }, credential: { orderRef: original, token: 'token-1' },
      replies: { 'checkout.recovery': recoveries, 'checkout.payment': payments, ...extra } });
  const orderAndPayment = ['checkout.recovery', 'checkout.payment'];
  const shownKinds = (flow: CheckoutFlow) => {
    const kinds = new Set<string>();
    flow.subscribe(() => { kinds.add(flow.getSnapshot().payment.kind); });
    return kinds;
  };

  // A refusal reads the order anew at once. A capture is no refusal: the page waits for the next reading.
  for (const [name, answer, readings] of [['refused', refused, 1], ['blocked', blocked, 2]] as const) await t.test(`the payment read is ${name} after the order read payable`, async st => {
    const { flow, tick } = open(st, [payable, payable, paid], [{ ok: true, value: dispatched }, answer]);
    flow.begin();
    await settle();
    assert.equal(flow.getSnapshot().payment.kind, 'attempt');
    for (let reading = 0; reading < readings; reading++) await tick();
    assert.equal(flow.getSnapshot().payment.kind, paidKind);
  });
  await t.test('the capture is recorded before the order reads paid: the page confirms the payment and the reads go on', async st => {
    const { flow, tick } = open(st, [payable, payable, payable, paid], [{ ok: true, value: dispatched }, blocked]);
    flow.begin();
    await settle();
    for (let reading = 0; reading < 2; reading++) {
      await tick();
      const waiting = flow.getSnapshot().payment;
      assert.deepEqual(waiting.kind === 'attempt' && [waiting.view, waiting.actions], ['confirming', []]);
    }
    await tick();
    assert.equal(flow.getSnapshot().payment.kind, paidKind);
  });
  await t.test('a capture found while an action is in flight keeps its view, so the answer still applies', async st => {
    let answer!: (result: ActionResult) => void;
    const { flow, tick } = open(st, [payable, payable, payable, paid], [{ ok: true, value: dispatched }, blocked],
      { 'checkout.paymentSimulate': [() => new Promise<ActionResult>(resolve => { answer = resolve; })] });
    flow.begin();
    await settle();
    const shown = flow.getSnapshot().payment;
    const simulate = 'actions' in shown ? shown.actions.find(action => action.kind === 'simulate') : undefined;
    assert.ok(simulate);
    void flow.performPaymentAction({ id: simulate.id, kind: 'simulate', outcome: 'captured' });
    await settle();
    await tick();
    const kept = flow.getSnapshot().payment;
    assert.equal(kept.kind === 'attempt' && kept.view, 'attempt');
    answer({ ok: true, value: { orderRef: latest, attemptRef: attempt, state: 'captured' } });
    await settle();
    const confirming = flow.getSnapshot().payment;
    assert.equal(confirming.kind === 'attempt' && confirming.view, 'confirming', 'the action read the status at once');
    await tick();
    assert.equal(flow.getSnapshot().payment.kind, paidKind);
  });
  await t.test('the payment is captured, then refused as the order turns paid: no refusal is ever shown', async st => {
    const { flow, tick, ops } = open(st, [payable, payable, payable, paid], [{ ok: true, value: dispatched }, blocked, refused]);
    const kinds = shownKinds(flow);
    flow.begin();
    await settle();
    await tick();
    await tick();
    assert.equal(flow.getSnapshot().payment.kind, paidKind);
    assert.equal(kinds.has('refused'), false);
    assert.deepEqual(ops(), [...orderAndPayment, ...orderAndPayment, ...orderAndPayment, 'checkout.recovery']);
  });
  await t.test('a captured payment is still being confirmed after the last loop reading', async st => {
    const { flow, tick, ops } = open(st, [payable], [blocked]);
    const kinds = shownKinds(flow);
    flow.begin();
    await settle();
    for (let reading = 0; reading < 60; reading++) await tick();
    const reads = ops().length;
    await tick();
    assert.equal(ops().length, reads, 'the loop has ended');
    const waiting = flow.getSnapshot().payment;
    assert.equal(waiting.kind === 'attempt' && waiting.view, 'confirming');
    assert.deepEqual([...kinds].filter(kind => kind !== 'loading'), ['attempt']);
  });
  await t.test('a page opened while the payment settles waits for its outcome, with no control, and then shows it', async st => {
    const { flow, tick } = open(st, [payable, paid], [blocked]);
    flow.begin();
    await settle();
    const waiting = flow.getSnapshot().payment;
    assert.deepEqual(waiting.kind === 'attempt' && [waiting.anchor, waiting.actions], ['awaiting_authority', []]);
    await tick();
    assert.equal(flow.getSnapshot().payment.kind, paidKind);
  });
  for (const [name, answer] of [['refused', refused],
    ['blocked without a payment on its way', { ok: true as const, value: { ...dispatched, state: 'expired', paymentBlocked: true } }]] as const) await t.test(`a payment read ${name}, then an order still open, ends in the refusal, with no further read`, async st => {
    const { flow, tick, ops } = open(st, [payable], [{ ok: true, value: dispatched }, answer]);
    flow.begin();
    await settle();
    await tick();
    assert.equal(flow.getSnapshot().payment.kind, 'refused');
    await tick();
    assert.deepEqual(ops(), [...orderAndPayment, ...orderAndPayment, 'checkout.recovery']);
  });
  await t.test('a refused payment read, then a refused order read, ends in the refusal of the order read', async st => {
    const { flow, tick, ops } = open(st, [payable, payable, { ok: false, code: 'starter_recovery_expired' }], [{ ok: true, value: dispatched }, refused]);
    flow.begin();
    await settle();
    await tick();
    const shown = flow.getSnapshot().payment;
    assert.deepEqual(shown.kind === 'refused' && [shown.copy, shown.code], ['recoveryExpired', 'starter_recovery_expired']);
    await tick();
    assert.deepEqual(ops(), [...orderAndPayment, ...orderAndPayment, 'checkout.recovery']);
  });
  await t.test('a refused payment read of an expired order that can be recreated offers it at once', async st => {
    const { flow, tick, ops } = open(st, [payable, recovery({ recoverable: true, recoveryKind: 'recreate_expired' })], [{ ok: true, value: dispatched }, refused]);
    const kinds = shownKinds(flow);
    flow.begin();
    await settle();
    await tick();
    const shown = flow.getSnapshot().payment;
    assert.equal(shown.kind === 'awaiting_payment' && shown.view, 'recreate');
    assert.equal(kinds.has('refused'), false);
    assert.deepEqual(ops(), [...orderAndPayment, ...orderAndPayment]);
  });
  // Both cases first leave a doubt: the payment read refuses, and the order read after it gets no answer.
  const cut = { ok: false as const, code: 'starter_transport_unavailable' };
  await t.test('a doubt about one payment is not applied after a new payment action', async st => {
    const { flow, tick, ops } = open(st, [payable, payable, cut, payable], [{ ok: true, value: dispatched }, refused, { ok: true, value: dispatched }],
      { 'checkout.paymentSimulate': [{ ok: true, value: { orderRef: latest, attemptRef: attempt, state: 'indeterminate' } }] });
    const kinds = shownKinds(flow);
    flow.begin();
    await settle();
    await tick();
    const shown = flow.getSnapshot().payment;
    const simulate = 'actions' in shown ? shown.actions.find(action => action.kind === 'simulate') : undefined;
    assert.ok(simulate);
    await flow.performPaymentAction({ id: simulate.id, kind: 'simulate', outcome: 'indeterminate' });
    await settle();
    assert.equal(flow.getSnapshot().payment.kind, 'attempt');
    assert.equal(kinds.has('refused'), false);
    assert.deepEqual(ops().slice(-3), ['checkout.paymentSimulate', ...orderAndPayment], 'the action reads the payment itself');
  });
  await t.test('a doubt about one order is not applied to another', async st => {
    const other = native(9);
    const { flow, tick, ops } = open(st, [payable, payable, cut, recovery({ recoverable: true, latestOrderRef: other })],
      [{ ok: true, value: dispatched }, refused, { ok: true, value: { ...dispatched, orderRef: other } }]);
    const kinds = shownKinds(flow);
    flow.begin();
    await settle();
    await tick();
    await tick();
    const shown = flow.getSnapshot().payment;
    assert.equal(shown.kind === 'attempt' && shown.attempt.orderRef, other);
    assert.equal(kinds.has('refused'), false);
    assert.deepEqual(ops().slice(-2), orderAndPayment);
  });

  // A host that takes `ms` for each request; a request that outlasts its timeout is cut without an answer.
  const slow = (st: TestContext, ms: number, replies: readonly ActionResult[]): Reply[] => replies.map(reply => (_input, call) => {
    const cut = call.timeoutMs !== undefined && call.timeoutMs < ms;
    st.mock.timers.tick(cut ? call.timeoutMs! : ms);
    return cut ? { ok: false, code: 'starter_transport_unavailable' } : reply;
  });
  await t.test('slow host: an expired order that can be recreated offers its control after two requests', async st => {
    const { flow, ops } = open(st, slow(st, 800, [recovery({ recoverable: true, recoveryKind: 'recreate_expired' })]),
      slow(st, 800, [{ ok: true, value: { ...dispatched, state: 'expired', paymentBlocked: true, continuationAvailable: false } }]));
    flow.begin();
    await settle();
    const payment = flow.getSnapshot().payment;
    assert.deepEqual('actions' in payment && payment.actions.map(action => action.kind), ['recreate']);
    assert.deepEqual(ops(), ['checkout.recovery', 'checkout.payment']);
  });
  // At 800 ms the later order read fits the budget; at 1200 ms it is cut, and the next reading's order read settles it.
  for (const [ms, readings] of [[800, 1], [1_200, 2]] as const) await t.test(`slow host, ${ms} ms: a refused payment read of an open order ends in the refusal, and stops`, async st => {
    const { flow, tick, ops } = open(st, slow(st, ms, [payable]), slow(st, ms, [{ ok: true, value: dispatched }, refused]));
    flow.begin();
    await settle();
    for (let reading = 1; reading <= readings; reading++) {
      assert.equal(flow.getSnapshot().payment.kind, 'attempt');
      await tick();
    }
    assert.equal(flow.getSnapshot().payment.kind, 'refused');
    assert.equal(ops().filter(operation => operation === 'checkout.payment').length, 2, 'the refused payment is not read again');
    const reads = ops().length;
    await tick();
    assert.equal(ops().length, reads);
  });
  // At 800 ms the second order read fits the budget; at 1200 ms it is cut, and the next reading finds the paid order.
  for (const ms of [800, 1_200]) for (const [name, answer] of [['refused', refused], ['blocked', { ok: true as const, value: { ...dispatched, state: 'expired', paymentBlocked: true } }]] as const) {
    await t.test(`slow host, ${ms} ms: a payment read ${name} as the payment settles ends on the paid order, never the refusal`, async st => {
      const { flow, tick } = open(st, slow(st, ms, ms === 800 ? [payable, payable, paid] : [payable, payable, payable, paid]),
        slow(st, ms, [{ ok: true, value: dispatched }, answer]));
      const kinds = shownKinds(flow);
      flow.begin();
      await settle();
      await tick();
      await tick();
      assert.equal(flow.getSnapshot().payment.kind, paidKind);
      assert.equal(kinds.has('refused'), false);
    });
  }
  // The host can read the order while its first cycle is attached: not recoverable, and not named paid yet.
  await t.test('an order that is not recoverable without a named end is still read once more before a refusal', async st => {
    const { flow, tick } = open(st, [payable, recovery({ recoverable: false, fallback: 'customer_account' }), paid], [{ ok: true, value: dispatched }, refused]);
    const kinds = shownKinds(flow);
    flow.begin();
    await settle();
    await tick();
    assert.equal(flow.getSnapshot().payment.kind, paidKind);
    assert.equal(kinds.has('refused'), false);
  });

  // The host's own order of events, as host/checkout-recovery.ts answers: the attempt is captured before request `captured`
  // and the order is paid before request `paidAt`. A paid subscription order has a cycle, and its payment read is refused.
  await t.test('wherever the settlement falls among the requests, the page ends paid and never shows a refusal', async st => {
    for (const ms of [0, 100, 800]) for (let paidAt = 0; paidAt <= 9; paidAt++) for (let captured = 0; captured <= paidAt; captured++) {
      await st.test(`${ms} ms, captured before request ${captured}, paid before request ${paidAt}`, async run => {
        let request = 0;
        const answering = (answer: (state: 'open' | 'captured' | 'paid') => ActionResult): Reply[] => [(_input, call) => {
          const state = request >= paidAt ? 'paid' : request >= captured ? 'captured' : 'open';
          request += 1;
          const late = call.timeoutMs !== undefined && call.timeoutMs < ms;
          run.mock.timers.tick(late ? call.timeoutMs! : ms);
          return late ? cut : answer(state);
        }];
        const { flow, tick } = open(run, answering(state => state === 'paid' ? paid : payable),
          answering(state => state === 'open' ? { ok: true, value: dispatched } : state === 'paid' && mode === 'subscription' ? refused : blocked),
          { 'checkout.read': answering(state => ({ ok: true, value: { orderRef: original, status: state === 'paid' ? 'paid' : 'pending_payment',
            ...(state === 'paid' && mode === 'subscription' ? { activationPending: true } : {}) } })) });
        const kinds = shownKinds(flow);
        flow.begin();
        await settle();
        for (let reading = 0; reading < 8; reading++) await tick();
        assert.equal(flow.getSnapshot().payment.kind, paidKind);
        assert.deepEqual([...kinds].filter(kind => !['loading', 'attempt', paidKind].includes(kind)), []);
      });
    }
  });
});

test('an unresolved order simulation waits for authority and reads once more', async t => {
  const { flow, ops, timers } = harness(t, { entry: { kind: 'completion' }, credential: { orderRef: latest, token: 'token-1' }, replies: {
    'checkout.recovery': [{ ok: false, code: 'starter_recovery_unavailable' }],
    'checkout.read': [{ ok: true, value: { orderRef: latest, status: 'pending_payment' } }],
    'checkout.payment': [{ ok: true, value: { methodKey: null } }],
    'payment.simulate': [{ ok: false, code: 'payment_simulator_attempt_unresolved' }],
  } });
  flow.begin();
  await settle();
  const payment = flow.getSnapshot().payment;
  const group = 'actions' in payment ? payment.actions.find(action => action.kind === 'simulate')! : undefined;
  await flow.performPaymentAction({ id: group!.id, kind: 'simulate', outcome: 'expired' });
  const waiting = flow.getSnapshot().payment;
  assert.deepEqual(waiting.kind === 'awaiting_authority' && [waiting.view, waiting.anchor], ['simulator', 'awaiting_authority']);
  const reads = ops().filter(operation => operation === 'checkout.read').length;
  await settle();
  for (let round = 0; round < 3 && ops().filter(operation => operation === 'checkout.read').length === reads; round++) await (async () => {
    for (const timer of timers.splice(0)) timer.callback();
    await settle();
  })();
  assert.equal(ops().filter(operation => operation === 'checkout.read').length, reads + 1, 'one more authoritative read');
});

test('a paid read that awaits activation names the pending activation without the paid copy', async t => {
  const { flow } = harness(t, { entry: { kind: 'completion' }, credential: { orderRef: latest, token: 'token-1' }, replies: {
    'checkout.recovery': [{ ok: false, code: 'starter_recovery_unavailable' }],
    'checkout.read': [{ ok: true, value: { orderRef: latest, status: 'paid', activationPending: true } }],
  } });
  flow.begin();
  await settle();
  const payment = flow.getSnapshot().payment;
  assert.deepEqual(payment.kind === 'paid_pending_activation' && [payment.anchor, payment.copy], ['paid_pending_activation', false]);
});

for (const pending of [true, false]) {
  test(`recovery reload reports the current paid activation state without another payment (pending=${pending})`, async t => {
    const { flow, ops } = harness(t, { entry: { kind: 'completion' }, credential: { orderRef: original, token: 'token-1' },
      replies: { 'checkout.recovery': [recovery({ terminalStatus: 'paid', recoverable: false,
        ...(pending ? { activationPending: true } : {}) })] } });
    flow.begin();
    await settle();
    const payment = flow.getSnapshot().payment;
    assert.equal(payment.kind, pending ? 'paid_pending_activation' : 'paid');
    assert.ok(payment.kind === 'paid' || payment.kind === 'paid_pending_activation');
    assert.equal(receiptAccountPath(payment.details, '/account'), '/account?order=' + latest);
    assert.deepEqual(ops(), ['checkout.recovery']);
  });
}

test('the receipt links a direct order or a validated paid recovery only', () => {
  const recovered = { originalOrderRef: original, latestOrderRef: latest, terminalStatus: 'paid', recoverable: false };
  assert.equal(receiptAccountPath({ orderRef: original }, '/account'), '/account?order=' + original);
  for (const change of [{ terminalStatus: 'cancelled' }, { recoverable: true }, { originalOrderRef: undefined },
    { paidOrder: { orderId: original } }, { latestOrderRef: latest + '&other=1' }]) {
    assert.equal(receiptAccountPath({ ...recovered, ...change }, '/account'), '/account');
  }
});

test('a reply that arrives after disposal changes nothing and sends nothing', async t => {
  let release!: (value: ActionResult) => void;
  const { flow, ops } = harness(t, { entry: { kind: 'completion' }, credential: { orderRef: latest, token: 'token-1' }, replies: {
    'checkout.recovery': [() => new Promise<ActionResult>(resolve => { release = resolve; })],
    'checkout.read': [{ ok: true, value: { orderRef: latest, status: 'paid' } }],
  } });
  let published = 0;
  flow.subscribe(() => { published += 1; });
  flow.begin();
  await settle();
  const before = { snapshot: flow.getSnapshot(), published };
  flow.dispose();
  release({ ok: false, code: 'starter_recovery_unavailable' });
  await settle();
  assert.deepEqual(ops(), ['checkout.recovery']);
  assert.equal(flow.getSnapshot().payment.kind, before.snapshot.payment.kind);
  assert.equal(published, before.published);
});

test('recovery lineage and non-redirect replacement mismatch fences', async t => {
  const replacement = { latestOrderRef: latest, attemptRef: attempt, state: 'dispatched' };
  const pages = [['owned', { sandboxPayments: false, sandboxEligibility: 'answer' as const }], ['managed', { sandboxPayments: true }]] as const;
  await t.test('paidOrder with mismatched orderRef is rejected', async st => {
    const { flow } = harness(st, { entry: { kind: 'completion' }, credential: { token: 'token-1' }, replies: {
      'checkout.recovery': [recovery({ recoverable: false, paidOrder: { orderId: latest, orderRef: native(9), clientId: 'buyer-1' } })],
    } });
    flow.begin();
    await settle();
    assert.equal(flow.getSnapshot().payment.kind, 'refused');
  });
  await t.test('recoveryLineage rejects mismatched or non-record snapshots and admits matching PostgreSQL order_ prefix', () => {
    for (const bad of [
      { paidOrder: null },
      { order: null },
      { paidOrder: { orderId: native(9), orderRef: latest, clientId: 'buyer-1' } },
      { paidOrder: { orderId: latest, orderRef: `order_${native(9)}`, clientId: 'buyer-1' } },
      { order: { orderId: latest, orderRef: `order_${native(9)}` } },
    ]) {
      assert.equal(recoveryLineage({ originalOrderRef: native(1), latestOrderRef: latest, recoverable: true, ...bad }, native(1)).kind, 'invalid');
    }
    for (const good of [
      { paidOrder: { orderId: latest, orderRef: latest, clientId: 'buyer-1' } },
      { paidOrder: { orderId: latest, orderRef: `order_${latest}`, clientId: 'buyer-1' } },
      { order: { orderId: latest, orderRef: `order_${latest}` } },
    ]) {
      assert.deepEqual(
        recoveryLineage({ originalOrderRef: native(1), latestOrderRef: latest, recoverable: true, ...good }, native(1)),
        { kind: 'valid', original: native(1), latest },
      );
    }
  });
  for (const [page, sandbox] of pages) {
    await t.test(`a replacement whose non-redirect reply names another attempt with a methodKey, ${page}`, async st => {
      const { flow } = harness(st, { entry: { kind: 'completion' }, credential: { token: 'token-1' }, sandbox, replies: {
        'checkout.recovery': [recovery({ recoverable: false, recreatedExecution: replacement })],
        'checkout.payment': [{ ok: true, value: { orderRef: latest, attemptRef: native(8), state: 'dispatched', methodKey: 'primary', canInlineRetry: false } }],
      } });
      flow.begin();
      await settle();
      const payment = flow.getSnapshot().payment;
      assert.deepEqual(payment.kind === 'attempt' && [payment.view, payment.attempt.attemptRef], ['recreated', attempt], JSON.stringify(payment));
    });
  }
});

// The account handoff: the just-issued credential reaches completion with or without tab storage.

test('the account handoff keeps the pair in tab storage, or carries it once in the completion fragment that capture scrubs', async t => {
  const completion = routes.completion[locale];
  const pair = { orderRef: latest, token: 'token-9' };
  await t.test('storage keeps the pair', () => {
    const data = new Map<string, string>();
    const store = createCredentialStore(() => ({ getItem: key => data.get(key) ?? null, setItem: (key, value) => { data.set(key, value); },
      removeItem: key => { data.delete(key); } }));
    const opened: string[] = [];
    handoffToCompletion(store, config.id, pair, completion, path => { opened.push(path); });
    assert.deepEqual(opened, [completion]);
    assert.deepEqual(JSON.parse(data.get(purchaseRecordKey(config.id))!), pair);
  });
  await t.test('storage access and writes throw', () => {
    const blocked = () => { throw new Error('blocked'); };
    const opened: string[] = [];
    handoffToCompletion(createCredentialStore(() => ({ getItem: blocked, setItem: blocked, removeItem: blocked })), config.id, pair, completion,
      path => { opened.push(path); });
    assert.deepEqual(opened, [completionHandoffPath(completion, pair)]);
    // The next document captures the pair before anything reads the address, then scrubs the fragment.
    const url = new URL(opened[0]!, 'http://127.0.0.1');
    const next = createCredentialStore(() => ({ getItem: blocked, setItem: blocked, removeItem: blocked }));
    const replaced: string[] = [];
    next.capture({ pathname: url.pathname, search: url.search, hash: url.hash }, { replaceState: (_state, _title, path) => { replaced.push(String(path)); } });
    assert.deepEqual(replaced, [completion]);
    assert.deepEqual(next.current(config.id), pair);
    // A handoff fragment on any other route grants nothing.
    const other = createCredentialStore(() => ({ getItem: blocked, setItem: blocked, removeItem: blocked }));
    other.capture({ pathname: routes.account[locale], search: '', hash: url.hash }, { replaceState: () => { assert.fail('not on completion'); } });
    assert.equal(other.current(config.id), null);
  });
});

test('payment snapshots carry safe order summary on redirect, recreate and attempt', async t => {
  const total = { amountMinor: 5723, currency: config.market.currency };
  const [page, sandbox] = ['owned', { sandboxPayments: true }] as const;
  await t.test(`redirect carries order total (${page})`, async st => {
    const { flow } = harness(st, { entry: { kind: 'completion' }, credential: { token: 'token-1' }, sandbox, replies: {
      'checkout.read': [{ ok: true, value: { orderRef: latest, status: 'pending_payment', total } }],
      'checkout.payment': [{ ok: true, value: { orderRef: latest, attemptRef: attempt, state: 'dispatched', canTokenPay: false, continuationAvailable: true, methodKey: null, canInlineRetry: false, action: { kind: 'redirect', url: 'https://provider.example.test/pay' } } }],
    } });
    flow.begin();
    await settle();
    const payment = flow.getSnapshot().payment;
    assert.equal(payment.kind, 'awaiting_payment');
    assert.equal(payment.view, 'redirect');
    assert.deepEqual(payment.order?.total, total);
  });
  await t.test(`recreate carries nested recovery order total and preserves it across recreate pay (${page})`, async st => {
    const nestedOrder = { orderId: latest, orderRef: `order_${latest}`, clientId: 'buyer-1', total };
    const { flow } = harness(st, { entry: { kind: 'completion' }, credential: { token: 'token-1' }, sandbox: { sandboxPayments: false }, replies: {
      'checkout.recovery': [
        { ok: true, value: { originalOrderRef: native(1), latestOrderRef: latest, recoverable: true, recoveryKind: 'recreate_expired', order: nestedOrder } },
        { ok: true, value: { originalOrderRef: native(1), latestOrderRef: native(4), attemptRef: attempt, state: 'dispatched' } },
      ],
      'checkout.read': [{ ok: false, code: 'starter_recovery_expired' }],
      'checkout.payment': [{ ok: true, value: { orderRef: latest, attemptRef: null, state: null, canTokenPay: false, continuationAvailable: false, methodKey: null, canInlineRetry: false } }],
    } });
    flow.begin();
    await settle();
    const payment = flow.getSnapshot().payment;
    assert.equal(payment.kind, 'awaiting_payment');
    assert.equal(payment.view, 'recreate');
    assert.deepEqual(payment.order?.total, total);
    if (payment.kind === 'awaiting_payment') {
      const recreateAction = payment.actions.find(item => item.kind === 'recreate');
      assert.ok(recreateAction);
      await flow.performPaymentAction({ id: recreateAction.id, kind: 'recreate' });
      const started = flow.getSnapshot().payment;
      assert.equal(started.kind, 'attempt');
      assert.equal(started.view, 'recreated');
      assert.deepEqual(started.order?.total, total);
    }
  });
  await t.test(`attempt carries order total (${page})`, async st => {
    const { flow } = harness(st, { entry: { kind: 'completion' }, credential: { token: 'token-1' }, sandbox, replies: {
      'checkout.read': [{ ok: true, value: { orderRef: latest, status: 'pending_payment', total } }],
      'checkout.payment': [{ ok: true, value: { orderRef: latest, attemptRef: attempt, state: 'refused', methodKey: 'primary', canInlineRetry: false, canTokenPay: true, continuationAvailable: true } }],
    } });
    flow.begin();
    await settle();
    const payment = flow.getSnapshot().payment;
    assert.equal(payment.kind, 'attempt');
    assert.equal(payment.view, 'attempt');
    assert.deepEqual(payment.order?.total, total);
  });
});

test('unresolved prior payment keeps the expired checkout away from another purchase', async t => {
  const { flow } = harness(t, { entry: { kind: 'completion' }, credential: { token: 'token-1' },
    replies: { 'checkout.recovery': [{ ok: false, code: 'starter_recovery_payment_unresolved' }] } });
  flow.begin();
  await settle();
  const payment = flow.getSnapshot().payment;
  assert.deepEqual(payment.kind === 'refused' && [payment.code, payment.next], ['starter_recovery_payment_unresolved', null]);
});
