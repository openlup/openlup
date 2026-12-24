import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test, type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { checkoutQuoteReview } from '../shared/operation-types.ts';
import { createCheckoutReview } from '../shared/checkout-review.ts';
import { isOfferQuoteView } from '../client/live-quote.ts';
import type { ActionInput, ActionResult } from '../shared/api.ts';
import { buildRoscaDisclosure } from '../shared/rosca-disclosure.ts';
import { createQuoteAcceptance } from '../client/quote-acceptance.ts';
import { actionForm, readPanel } from '../client/forms.ts';
import { button } from '../client/dom.ts';
import { configuration } from '../client/api.ts';
import type { PageContext } from '../client/context.ts';
import { selectDemoConfiguration } from './fixtures/demo-store.ts';
import { dispatchAction, pendingBindings } from '../host/bindings.ts';

const config = selectDemoConfiguration();
const now = Date.parse('2026-01-01T10:00:00Z');
const quote = {
  mode: 'subscription' as const, cadenceDays: 28, currency: config.market.currency,
  lines: [{ sku: config.offer.products[0]!.sku, quantity: 1, unitMinor: 100, lineMinor: 100, baseUnitMinor: 120 }],
  subtotalMinor: 100, discountMinor: 10, modeDiscountMinor: 20, shippingMinor: 0, totalMinor: 90,
  expectedTotal: { amountMinor: 90, currency: config.market.currency }, secondTotalMinor: 95,
  acquisitionTerms: { schemaVersion: 'subscription-acquisition.v1', revision: 'offer-v1',
    initialDiscountBps: 1000, delivery2DiscountBps: 500, effectiveFrom: '2026-01-01T00:00:00Z', effectiveTo: null },
  observedAt: new Date(now).toISOString(), validUntil: new Date(now + 1000).toISOString(), quoteAcceptance: 'reviewed-token',
};
const equal = { ...quote, observedAt: new Date(now + 100).toISOString(),
  validUntil: new Date(now + 2000).toISOString(), quoteAcceptance: 'new-token' };

const unsigned = { ...quote, secondTotalMinor: undefined, acquisitionTerms: undefined, quoteAcceptance: null };
const oneTime = { ...unsigned, mode: 'one_time', cadenceDays: null };

async function fixture(t: TestContext, { initial = quote, render = true, integrated = false, taxExclusiveFixture = false }: {
  initial?: typeof quote | typeof unsigned | typeof oneTime; render?: boolean; integrated?: boolean; taxExclusiveFixture?: boolean;
} = {}) {
  class Element extends EventTarget {
    isConnected = true;
    checked = false;
    className = '';
    name = '';
    value = '';
    hidden = false;
    disabled = false;
    parentElement: Element | null = null;
    attributes = new Map<string, string>();
    children: Element[] = [];
    append() {}
    appendChild(child: Element) { child.parentElement = this; this.children.push(child); }
    replaceChildren() {}
    setAttribute(name: string, value: string) {
      if (name === 'name' || name === 'value') this[name] = value;
      this.attributes.set(name, value);
    }
    getAttribute(name: string) { return this.attributes.get(name); }
    removeAttribute(name: string) { this.attributes.delete(name); }
    reportValidity() { return true; }
    matches() { return this.disabled || this.closest()?.disabled === true; }
    closest(): Element | null { return this.className === 'lock' ? this : this.parentElement?.closest() ?? null; }
    contains() { return false; }
    all(): Element[] { return this.children.flatMap(child => [child, ...child.all()]); }
    control(name: string) { return this.all().find(child => child.name === name); }
    querySelector(): Element | typeof fallbackConsent;
    querySelector(selector: string): Element | typeof fallbackConsent | null | undefined;
    querySelector(selector?: string) {
      if (selector === 'button[type="submit"]') return this.all().find(child => child.getAttribute('type') === 'submit');
      if (selector === '[data-quote-payable]' || selector === 'dl') return null;
      return this.control('termsAccepted') ?? fallbackConsent;
    }
    querySelectorAll() { return []; }
  }
  const fallbackConsent = { checked: false };
  let email = '';
  const cart = { mode: initial.mode, cadenceDays: initial.cadenceDays, lines: initial.lines };
  for (const [key, value] of Object.entries({
    Node: Element, FormData: class extends FormData {
      constructor(_form: unknown) { super(); if (email) this.set('email', email); }
    },
    document: {
      createElement: () => new Element(), createTextNode: () => new Element(),
      querySelector: (selector: string) => taxExclusiveFixture && selector === '[data-openlup-fixture-banner]' ? new Element() : null,
    },
  })) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => { if (previous) Object.defineProperty(globalThis, key, previous); else Reflect.deleteProperty(globalThis, key); });
  }
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now });
  const requests: { url: string; body: string; key: string; resolve: (response: Response) => void; reject: (error: Error) => void }[] = [];
  t.mock.method(globalThis, 'fetch', (url: string, input: { body: string; headers: Record<string, string> }) =>
    new Promise<Response>((resolve, reject) => requests.push({ url, body: input.body, key: input.headers['Idempotency-Key']!, resolve, reject })));
  const summary = new Element();
  const displayed: unknown[] = [];
  const context = { config: taxExclusiveFixture ? { ...config, purchase: { ...config.purchase, taxBasis: 'tax_exclusive' } } : config,
    locale: config.market.defaultLocale, getCart: () => cart,
    fragments: { checkoutSummary: (_context: PageContext, value: unknown) => { displayed.push(value); return new Element(); } },
    money: String, t: String } as unknown as PageContext;
  const states: Array<{ quoteRendered: boolean; consentChecked: boolean }> = [];
  const controller = createQuoteAcceptance(context, summary as unknown as HTMLElement, {
    onStateChange: state => { states.push(state); },
  });
  if (integrated) email = 'buyer@example.test';
  const form = integrated ? actionForm(context, {
    operation: 'checkout.create', submit: 'placeOrder', input: controller.input, prepare: controller.prepare, onRefusal: controller.refused,
    fields: [{ name: 'email', label: 'email', value: email }, { name: 'termsAccepted', label: 'termsAccept', type: 'checkbox' }],
  }) as unknown as Element : new Element();
  const consent = form.querySelector();
  function setConsent(checked: boolean) {
    consent.checked = checked;
    const event = new Event('change');
    Object.defineProperty(event, 'target', { value: { name: 'termsAccepted' } });
    form.dispatchEvent(event);
  }
  const accept = () => setConsent(true);
  const input = { ...controller.input(), termsAccepted: true, ...(email ? { email } : {}) };
  const reply = (index: number, value: unknown) => requests[index]!.resolve(Response.json({ ok: true, value }));
  controller.attach(form as unknown as HTMLElement);
  await setImmediate();
  if (render) {
    reply(0, initial);
    await setImmediate();
    accept();
  }
  return { form, controller, consent, accept, setConsent, input, reply, requests, displayed, states,
    editEmail(value: string) {
      email = value;
      const field = form.control('email');
      if (field) field.value = value;
      form.dispatchEvent(new Event('input'));
      form.dispatchEvent(new Event('change'));
    },
    async submit() { form.dispatchEvent(new Event('submit')); await setImmediate(); },
  };
}

const exclusiveOneTime = { ...oneTime, taxIncluded: false, taxMinor: 5, totalMinor: 95,
  expectedTotal: { ...oneTime.expectedTotal, amountMinor: 95 } };

test('exclusive one-time review retains a native signature and accepts unsigned scripted prices', () => {
  const token = 'us-order-v1.' + 'a'.repeat(64);
  const review = (quoteAcceptance: unknown) => checkoutQuoteReview({ ...exclusiveOneTime, validUntil: undefined, quoteAcceptance });
  assert.equal(review(null)?.acceptance, null);
  assert.equal(review(token)?.acceptance, token);
  assert.equal(review('us-order-v1.invalid'), undefined);
  assert.equal(review(undefined), undefined);
  assert.equal(checkoutQuoteReview({ ...oneTime, validUntil: undefined, quoteAcceptance: token }), undefined);
});

for (const [label, initial, refreshed, taxExclusiveFixture] of [
  ['subscription', quote, equal, false],
  ['tax-exclusive fixture one-time', exclusiveOneTime, { ...exclusiveOneTime, validUntil: equal.validUntil }, true],
] as const) {
  for (const timing of ['submit during edit', 'recheck during edit', 'recheck during submit'] as const) {
    test(`managed ${label}: ${timing} with an equivalent refresh`, async t => {
      const { consent, setConsent, controller, reply, requests, displayed, states, editEmail, submit } =
        await fixture(t, { initial, integrated: true, taxExclusiveFixture });
      if (timing === 'recheck during submit') await submit();
      else editEmail('buyer@example.test ');
      assert.equal(requests.length, 2);
      assert.equal(requests[1]!.body, requests[0]!.body);
      assert.equal(consent.checked, true);

      const submitDuringEdit = timing === 'submit during edit';
      if (submitDuringEdit) {
        await submit();
        assert.equal(requests.length, 3);
      } else {
        setConsent(false);
        assert.equal(consent.checked, false);
        setConsent(true);
        assert.equal(states.at(-1)?.quoteRendered, false);
      }

      reply(1, refreshed);
      await setImmediate();
      assert.equal(consent.checked, true);
      if (!submitDuringEdit) {
        assert.equal(requests.length, 2);
        await submit();
        assert.equal(requests.length, 3);
      }
      reply(2, refreshed);
      await setImmediate();
      assert.deepEqual(requests.map(request => request.url.split('/').at(-1)),
        ['offer.validate', 'offer.validate', 'offer.validate', 'checkout.create']);
      assert.equal(requests[2]!.body, requests[0]!.body);
      assert.equal(new Set(requests.map(request => request.key)).size, 4);
      assert.ok(requests.every(request => request.key));
      assert.equal(requests[3]!.body, JSON.stringify({
        email: 'buyer@example.test', termsAccepted: true, ...controller.input(), locale: config.market.defaultLocale,
        ...(initial.mode === 'subscription' ? { quoteAcceptance: initial.quoteAcceptance } : {}),
        expectedTotal: initial.expectedTotal,
      }));
      // The end arrives on the clock of this device, counted from the send time, without the host's own reading.
      const shown = ({ observedAt, ...offer }: { observedAt: string; validUntil: string }) =>
        ({ ...offer, validUntil: new Date(now + Date.parse(offer.validUntil) - Date.parse(observedAt)).toISOString() });
      const [first, next] = [shown(initial), shown(refreshed)];
      assert.equal(JSON.stringify(displayed), JSON.stringify(submitDuringEdit ? [first, next] : [first, next, next]));
      assert.equal(consent.checked, true);
      reply(3, null);
      await setImmediate();
    });
  }
}

function headless(t: TestContext, overrides: Partial<Parameters<typeof createCheckoutReview>[0]> = {}) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now });
  type Options = Parameters<typeof createCheckoutReview>[0];
  const views: Parameters<Options['render']>[0][] = [];
  const states: Parameters<Options['onStateChange']>[0][] = [];
  const requests: { input: ActionInput; resolve: (result: ActionResult) => void }[] = [];
  const disclosure = { locale: config.market.defaultLocale, legalRevision: config.legal.revision,
    money: String, cancelPath: '/account#subscriptions' };
  const review = createCheckoutReview({
    currency: config.market.currency, bindCheckoutScope: true, requireDisclosure: false, revalidateOneTime: false,
    disclosure, isQuote: isOfferQuoteView, isActive: () => true,
    validate: input => new Promise(resolve => requests.push({ input, resolve })),
    render: view => { views.push(view); }, onStateChange: state => { states.push(state); }, onClear() {}, onWithdraw() {},
    ...overrides,
  });
  const reply = (index: number, value: unknown) => requests[index]!.resolve({ ok: true, value });
  const ready = () => {
    const view = [...views].reverse().find(item => item.kind !== 'refresh_notice');
    assert.ok(view?.kind === 'ready');
    return view;
  };
  function present() {
    const { revision } = ready();
    review.markPresented(revision);
    return revision;
  }
  function accept() {
    const revision = present();
    review.setConsent(revision, true);
    return revision;
  }
  return { review, views, requests, reply, disclosure, ready, present, accept, states };
}

const input = { email: '  buyer@example.test ', termsAccepted: true, locale: config.market.defaultLocale };

test('an edit withdraws prior consent but keeps a tick given while the unchanged terms are still shown', async t => {
  const { review, reply, present, accept, states } = headless(t);
  const loaded = review.refresh(input);
  reply(0, quote);
  assert.equal(await loaded, true);
  const revision = accept();
  const edited = review.refresh({ ...input, city: 'Other City' });
  assert.equal(states.at(-1)?.consentChecked, false);
  review.setConsent(revision, true);
  reply(1, equal);
  assert.equal(await edited, true);
  assert.equal(present(), revision);
  assert.equal(states.at(-1)?.consentChecked, true);
  assert.equal(states.at(-1)?.quoteRendered, true);
});

test('a tick given during an edit does not survive terms that changed', async t => {
  const { review, reply, ready, present, states } = headless(t);
  const loaded = review.refresh(input);
  reply(0, quote);
  assert.equal(await loaded, true);
  const revision = present();
  const edited = review.refresh({ ...input, city: 'Other City' });
  review.setConsent(revision, true);
  reply(1, { ...quote, secondTotalMinor: 100 });
  assert.equal(await edited, true);
  assert.notEqual(ready().revision, revision);
  assert.equal(states.at(-1)?.consentChecked, false);
});

test('a change to regular terms alone invalidates consent and an incomplete or inconsistent notice cannot be accepted', async t => {
  const { review, reply, disclosure, accept, states, views } = headless(t, { requireDisclosure: true });
  const offer = (regularCadenceDays: number) => {
    const value = { ...quote, renewalSchedule: { version: 1 as const, revision: (regularCadenceDays === 28 ? 'a' : 'b').repeat(64),
      changesAfterSecond: true, nextTotalMinor: 95, nextShippingMinor: 0, regularTotalMinor: 100,
      regularShippingMinor: 0, regularCadenceDays } };
    const { renderedDisclosure, disclosureVersion } = buildRoscaDisclosure({ quote: value, ...disclosure });
    return { ...value, renewalNotice: { renderedDisclosure, disclosureVersion } };
  };
  const initial = offer(28), changed = offer(56);
  const loaded = review.refresh(input);
  reply(0, initial);
  assert.equal(await loaded, true);
  accept();
  const prepared = review.prepare(input, 'subscription');
  reply(1, changed);
  assert.equal(await prepared, null);
  assert.equal(states.at(-1)?.consentChecked, false);
  let index = 2;
  for (const inconsistent of [{ ...changed, renewalNotice: undefined }, { ...changed, renewalNotice: initial.renewalNotice },
    { ...changed, secondTotalMinor: 96 }, { ...changed, renewalSchedule: { ...changed.renewalSchedule, regularTotalMinor: 101 } }]) {
    const loading = review.refresh(input);
    reply(index++, inconsistent);
    assert.equal(await loading, false);
    assert.equal(views.at(-1)?.kind, 'unavailable');
  }
});

test('an all-one-time line selection submits the reviewed token, while version 1 keeps its existing body', async t => {
  const { review, reply, accept } = headless(t);
  const cart = { schemaVersion: 2, configuration: config.id,
    lines: [{ lineKey: 'a', sku: quote.lines[0]!.sku, quantity: 1, mode: 'one_time' }] };
  const payload = { ...input, cart };
  const pending = review.refresh(payload);
  reply(0, { ...oneTime, purchaseSelection: cart, quoteAcceptance: 'line-selection',
    lines: [{ ...oneTime.lines[0], ...cart.lines[0] }] });
  assert.equal(await pending, true);
  accept();
  assert.deepEqual(await review.prepare(payload, 'one_time'), { ...payload, expectedTotal: quote.expectedTotal, quoteAcceptance: 'line-selection' });
});

test('same totals and SKU cannot hide a changed renewal assignment or a v2 downgrade', async t => {
  const { review, reply, accept, requests, states } = headless(t);
  const cart = { schemaVersion: 2, configuration: config.id, subscription: { offerVersion: 'classic', cadenceDays: 28 },
    lines: ['subscription', 'one_time'].map((mode, i) => ({ sku: quote.lines[0]!.sku, quantity: 1, lineKey: String(i), mode })) };
  const payload = { ...input, cart };
  const mixed = { ...unsigned, purchaseSelection: cart, quoteAcceptance: 'mixed',
    lines: cart.lines.map(line => ({ ...line, unitMinor: 50, baseUnitMinor: 50, lineMinor: 50 })) };
  const pending = review.refresh(payload);
  assert.deepEqual(requests[0]!.input.cart, cart);
  assert.equal(requests[0]!.input.locale, input.locale);
  reply(0, mixed);
  assert.equal(await pending, true);
  accept();
  const changed = structuredClone(mixed);
  changed.purchaseSelection.lines.reverse();
  changed.lines[0]!.mode = 'one_time';
  changed.lines[1]!.mode = 'subscription';
  const attempt = review.prepare(payload, 'subscription');
  reply(1, changed);
  assert.equal(await attempt, null);
  assert.equal(states.at(-1)?.consentChecked, false);
  const downgraded = review.refresh(payload);
  reply(2, unsigned);
  assert.equal(await downgraded, false);
  const otherKey = structuredClone(mixed);
  otherKey.purchaseSelection.lines[0]!.lineKey = 'other';
  const rebound = review.refresh(payload);
  reply(3, otherKey);
  assert.equal(await rebound, false);
});

test('one-time submit binds presentation and consent to normalized buyer input, without refreshing', async t => {
  const { review, reply, ready, requests } = headless(t);
  const loaded = review.refresh(input);
  assert.deepEqual(requests[0]!.input, { email: 'buyer@example.test', checkoutScope: true, locale: input.locale });
  reply(0, { ...oneTime, checkoutScope: 'reviewed-scope' });
  assert.equal(await loaded, true);
  const { revision } = ready();
  review.setConsent(revision, true);
  assert.equal(await review.prepare(input, 'one_time'), null);
  review.markPresented(revision);
  assert.equal(await review.prepare(input, 'one_time'), null);
  review.setConsent(revision, true);
  const submitted = { ...input, email: 'buyer@example.test' };
  assert.deepEqual(await review.prepare(submitted, 'one_time'), {
    ...submitted, expectedTotal: oneTime.expectedTotal, checkoutScope: 'reviewed-scope',
  });
  assert.equal(requests.length, 1);

  const pending = review.refresh(input);
  assert.equal(await review.prepare(submitted, 'one_time'), null);
  assert.equal(requests.length, 2);
  reply(1, oneTime);
  assert.equal(await pending, true);

  const changed = review.prepare({ ...input, email: 'other@example.test' }, 'one_time');
  assert.equal(requests.length, 3);
  reply(2, oneTime);
  assert.equal(await changed, null);
  const refreshed = ready();
  assert.notEqual(refreshed.revision, revision);
  review.markPresented(refreshed.revision);
  review.setConsent(revision, true);
  assert.equal(await review.prepare({ ...input, email: 'other@example.test' }, 'one_time'), null);
});

test('tax-exclusive fixture one-time reviews revalidate at submit', async t => {
  const { review, reply, accept, present, requests } = headless(t, { revalidateOneTime: true });
  const loaded = review.refresh(input);
  reply(0, oneTime);
  await loaded;
  const unpresented = review.prepare(input, 'one_time');
  assert.equal(requests.length, 2);
  reply(1, oneTime);
  assert.equal(await unpresented, null);

  const revision = accept();
  const prepared = review.prepare(input, 'one_time');
  reply(2, oneTime);
  assert.deepEqual(await prepared, { ...input, expectedTotal: oneTime.expectedTotal });
  assert.equal(present(), revision);
});

for (const validity of [500, 2000]) test(`equivalent refresh at ${validity} ms retains reviewed fields and original deadline`, async t => {
  const { review, reply, accept, present, ready, views, disclosure, states } = headless(t, { requireDisclosure: true });
  const scoped = { ...quote, checkoutScope: 'reviewed-scope' };
  const loaded = review.refresh(input);
  reply(0, scoped);
  await loaded;
  const revision = accept();
  const shown = buildRoscaDisclosure({ ...disclosure, quote: scoped });
  assert.deepEqual(ready().disclosure, shown);
  const prepared = review.prepare(input, 'subscription');
  reply(1, { ...equal, checkoutScope: scoped.checkoutScope, validUntil: new Date(now + validity).toISOString() });
  await Promise.resolve();
  assert.equal(present(), revision);
  assert.deepEqual(await prepared, {
    ...input, quoteAcceptance: quote.quoteAcceptance, expectedTotal: quote.expectedTotal, checkoutScope: scoped.checkoutScope,
    disclosureVersion: shown.disclosureVersion, renderedDisclosure: shown.renderedDisclosure,
  });
  t.mock.timers.tick(999);
  assert.equal(states.at(-1)!.consentChecked, true);
  t.mock.timers.tick(1);
  assert.equal(views.at(-1)!.kind, 'refresh');
  assert.equal(states.at(-1)!.consentChecked, false);
});

for (const [label, value] of [
  ['money', { ...equal, totalMinor: 91, shippingMinor: 1, expectedTotal: { ...equal.expectedTotal, amountMinor: 91 } }],
  ['line amounts', { ...equal, lines: [{ ...equal.lines[0]!, unitMinor: 101, lineMinor: 101 }], subtotalMinor: 101, discountMinor: 11 }],
  ['mode', { ...equal, mode: 'one_time' }],
  ['cadence', { ...equal, cadenceDays: 56 }],
  ['tax basis', { ...equal, taxIncluded: false, taxMinor: 0 }],
  ['tax amount', { ...equal, taxMinor: 1 }],
  ['scope', { ...equal, checkoutScope: 'new-scope' }],
  ['second total', { ...equal, secondTotalMinor: 94 }],
  ['acquisition policy', { ...equal, acquisitionTerms: { ...equal.acquisitionTerms, effectiveTo: '2026-02-01T00:00:00Z' } }],
] as const) test(`changed ${label} demands fresh presentation and assent`, async t => {
  const { review, reply, accept, present, states } = headless(t);
  const loaded = review.refresh(input);
  reply(0, quote);
  await loaded;
  const initial = accept();
  const prepared = review.prepare(input, 'subscription');
  reply(1, value);
  await Promise.resolve();
  assert.notEqual(present(), initial);
  review.setConsent(initial, true);
  assert.equal(await prepared, null);
  assert.equal(states.at(-1)!.consentChecked, false);
});

for (const [label, value] of [
  ['missing token', { ...equal, quoteAcceptance: undefined }],
  ['invalid payable', { ...equal, expectedTotal: { ...equal.expectedTotal, amountMinor: 89 } }],
  ['wrong currency', { ...oneTime, currency: 'XXX', expectedTotal: { ...oneTime.expectedTotal, currency: 'XXX' } }],
  ['fractional total', { ...oneTime, totalMinor: 90.5, expectedTotal: { ...oneTime.expectedTotal, amountMinor: 90.5 } }],
] as const) test(`${label} withholds acceptance`, async t => {
  const { review, reply, views } = headless(t);
  const loaded = review.refresh(input);
  reply(0, value);
  assert.equal(await loaded, false);
  assert.equal(views.at(-1)!.kind, 'unavailable');
});

test('an unavailable review explains only what the buyer can correct', async t => {
  const { review, requests, views } = headless(t);
  for (const [refusal, explanation] of [
    [{ code: 'starter_input_invalid', issues: [{ path: 'postalCode', code: 'postal_code_invalid', message: 'Enter five digits.' }] }, 'Enter five digits.'],
    [{ code: 'starter_attempt_limited', message: 'Try again in 3 min.' }, 'Try again in 3 min.'],
    [{ code: 'catalog_admission_quote_authority_required', message: 'A technical sentence.' }, undefined],
    [{ code: 'starter_input_invalid', issues: [{ path: 'cart', code: 'invalid_type', message: 'A technical sentence.' }] }, undefined],
  ] as const) {
    const loading = review.refresh(input);
    requests.at(-1)!.resolve({ ok: false, ...refusal });
    assert.equal(await loading, false);
    assert.deepEqual(views.at(-1), { kind: 'unavailable', code: refusal.code, ...(explanation && { explanation }) });
  }
});

test('stale replies, expiry during refresh and disposal cannot revive a review', async t => {
  const { review, reply, accept, ready, views } = headless(t);
  const old = review.refresh(input);
  const latest = review.refresh({ ...input, email: 'other@example.test' });
  reply(1, quote);
  assert.equal(await latest, true);
  const revision = accept();
  reply(0, { ...quote, secondTotalMinor: 97 });
  assert.equal(await old, false);
  assert.equal(ready().revision, revision);
  const expiring = review.prepare({ ...input, email: 'other@example.test' }, 'subscription');
  t.mock.timers.tick(1000);
  reply(2, equal);
  await Promise.resolve();
  assert.notEqual(ready().revision, revision);
  assert.equal(await expiring, null);

  const disposed = review.refresh(input);
  review.dispose();
  const before = views.length;
  reply(3, equal);
  assert.equal(await disposed, false);
  t.mock.timers.tick(5000);
  assert.equal(views.length, before);
  assert.equal(await review.prepare(input, 'subscription'), null);
});

test('term-less subscriptions keep null acceptance and the displayed payable', async t => {
  const { review, reply, accept, present } = headless(t);
  const loaded = review.refresh(input);
  reply(0, unsigned);
  await loaded;
  accept();
  const prepared = review.prepare(input, 'subscription');
  reply(1, unsigned);
  await Promise.resolve();
  present();
  assert.deepEqual(await prepared, { ...input, quoteAcceptance: null, expectedTotal: unsigned.expectedTotal });
});

test('oversized UTF-8 disclosure withholds subscription acceptance', async t => {
  const { review, reply, views } = headless(t, { requireDisclosure: true, disclosure: {
    locale: config.market.defaultLocale, legalRevision: 'v1', cancelPath: '/account#subscriptions', money: () => 'é'.repeat(33_000),
  } });
  const loaded = review.refresh(input);
  reply(0, unsigned);
  assert.equal(await loaded, false);
  assert.equal(views.at(-1)!.kind, 'unavailable');
});

const needsRefresh = ['starter_quote_refresh_required', 'acquisition_terms_changed', 'starter_terms_required',
  'subscription_disclosure_required', 'subscription_disclosure_mismatch', 'subscription_disclosure_too_large'];
for (const code of ['starter_expected_total_required', 'starter_quote_price_changed',
  'starter_checkout_review_session_changed', ...needsRefresh]) {
  test(`${code} retires consent and supersedes pending replies`, async t => {
    const { review, requests, reply, accept, states, views } = headless(t);
    const loaded = review.refresh(input);
    reply(0, quote);
    await loaded;
    accept();
    const stale = review.refresh(input);
    review.refused(code, 'subscription', () => input);
    assert.equal(states.at(-1)!.consentChecked, false);
    reply(1, equal);
    assert.equal(await stale, false);
    if (needsRefresh.includes(code)) {
      assert.equal(views.at(-1)!.kind, 'refresh');
      assert.equal(requests.length, 2);
    } else {
      assert.deepEqual(requests[2]!.input, requests[0]!.input);
      reply(2, equal);
      await Promise.resolve();
      assert.equal(views.at(-1)!.kind, 'ready');
      assert.equal(states.at(-1)!.consentChecked, false);
    }
  });
}

test('a headless estimate stays displayable and withholds prepared checkout fields', async t => {
  const { review, reply, views, requests } = headless(t);
  const estimate = { ...oneTime, quoteAcceptance: undefined, expectedTotal: undefined };
  const loaded = review.refresh(input);
  reply(0, estimate);
  assert.equal(await loaded, false);
  assert.deepEqual(views.at(-1), { kind: 'estimate', quote: estimate });
  assert.equal(await review.prepare(input, 'one_time'), null);
  assert.equal(requests.length, 1);
});

test('the database-free checkout displays its estimate without submitting a purchase', async t => {
  const { form, consent, displayed, reply, requests, editEmail, submit } = await fixture(t, { initial: oneTime, render: false, integrated: true });
  const estimate = await dispatchAction(pendingBindings(), 'offer.validate', {
    cart: { schemaVersion: 1, configuration: config.id, mode: 'one_time', cadenceDays: null,
      lines: [{ sku: config.offer.products[0]!.sku, quantity: config.offer.minUnits }] },
  }, { config, actor: { customerRef: null, operatorRef: null }, commandKey: 'preview-fixture' });
  assert.ok(estimate.ok);
  reply(0, estimate.value);
  await setImmediate();
  assert.deepEqual(displayed, [estimate.value]);
  assert.equal(consent.checked, false);
  assert.equal(form.control('termsAccepted')!.parentElement!.hidden, true);
  for (let click = 0; click < 3; click++) await submit();
  assert.equal(requests.length, 1);
  editEmail('other@example.test');
  reply(1, oneTime);
  await setImmediate();
  assert.equal(form.control('termsAccepted')!.parentElement!.hidden, false);
  assert.equal(consent.checked, false);
  await submit();
  assert.equal(requests.length, 2);
});

test('checkout limits document the kept key after a total refusal and exact uncertain retry', async () => {
  const limits = (await readFile(new URL('../docs/limits.md', import.meta.url), 'utf8')).replace(/\s+/gu, ' ');
  assert.match(limits, /Keep the command key after a definitive total refusal and reconfirm under it/u);
  assert.match(limits, /A page that retires the key accepts that an earlier create still in flight under the old key can place a second order/u);
  assert.match(limits, /uncertain retry keeps the exact payload and command key/u);
  assert.match(limits, /a refusal still counts toward the attempt limit/u);
});

test('one-time quote refresh refusal clears consent and refreshes review', async t => {
  const { controller, consent, reply, requests } = await fixture(t, { initial: oneTime });
  controller.refused('starter_quote_refresh_required');
  assert.equal(consent.checked, false);
  assert.ok(requests[1]!.url.endsWith('offer.validate'));
  reply(1, oneTime);
  await setImmediate();
  assert.equal(consent.checked, false);
});

for (const code of ['starter_expected_total_required', 'starter_quote_price_changed']) {
  test(`a definitive ${code} clears consent and refreshes review`, async t => {
    const { controller, consent, requests } = await fixture(t, { initial: oneTime });
    controller.refused(code);
    assert.equal(consent.checked, false);
    assert.ok(requests.at(-1)!.url.endsWith('offer.validate'));
  });

  test(`a stale definitive ${code} keeps the key of the exact uncertain retry and refreshes review`, async t => {
    const { consent, accept, editEmail, reply, requests, submit } = await fixture(t, { initial: oneTime, integrated: true });
    await submit();
    editEmail('another@example.test');
    editEmail('buyer@example.test');
    reply(3, { ...oneTime, shippingMinor: 5, totalMinor: 95,
      expectedTotal: { ...oneTime.expectedTotal, amountMinor: 95 } });
    requests[1]!.reject(new Error('transport lost'));
    await setImmediate();
    accept();
    await submit();
    assert.deepEqual([requests[4]!.url, requests[4]!.body, requests[4]!.key], [requests[1]!.url, requests[1]!.body, requests[1]!.key]);
    editEmail('another@example.test');
    editEmail('buyer@example.test');
    reply(6, oneTime);
    await setImmediate();
    accept();
    requests[4]!.resolve(Response.json({ ok: false, code }, { status: 409 }));
    await setImmediate();
    assert.equal(consent.checked, false);
    assert.ok(requests[7]!.url.endsWith('offer.validate'));
    if (code === 'starter_expected_total_required') {
      requests[7]!.resolve(Response.json({ ok: false, code: 'base_price_not_found' }, { status: 409 }));
      await setImmediate();
      await submit();
      assert.ok(requests[8]?.url.endsWith('offer.validate'));
      assert.equal(requests[8]!.body, requests[7]!.body);
      reply(8, oneTime);
    } else {
      reply(7, oneTime);
    }
    await setImmediate();
    await submit();
    assert.equal(requests.filter(request => request.url.endsWith('checkout.create')).length, 2);
    accept();
    await submit();
    const renewed = requests.at(-1)!;
    assert.ok(renewed.url.endsWith('checkout.create'));
    assert.equal(renewed.body, requests[1]!.body);
    // The refusal wrote nothing, so the reconfirmed create keeps the purchase's key.
    assert.equal(renewed.key, requests[1]!.key);
    renewed.resolve(Response.json({ ok: true, value: null }));
  });
}

for (const code of ['starter_expected_total_required', 'starter_quote_price_changed']) {
  test(`a form without a continuation reconfirms a changed total after ${code} under the same key`, async t => {
    const { consent, accept, reply, requests, submit } = await fixture(t, { initial: oneTime, integrated: true });
    await submit();
    const refused = requests[1]!;
    assert.ok(refused.url.endsWith('checkout.create'));
    refused.resolve(Response.json({ ok: false, code }, { status: 409 }));
    await setImmediate();
    assert.equal(consent.checked, false);
    assert.ok(requests[2]!.url.endsWith('offer.validate'));
    const changed = { ...oneTime, lines: [{ ...oneTime.lines[0]!, unitMinor: 130, lineMinor: 130 }], subtotalMinor: 130, totalMinor: 120,
      expectedTotal: { amountMinor: 120, currency: config.market.currency } };
    reply(2, changed);
    await setImmediate();
    await setImmediate();
    accept();
    await submit();
    const reconfirmed = requests.at(-1)!;
    assert.ok(reconfirmed.url.endsWith('checkout.create'));
    assert.deepEqual(JSON.parse(reconfirmed.body).expectedTotal, changed.expectedTotal);
    // The prepared payload changed only by its reviewed total; the purchase, and so its key, is the same.
    assert.equal(reconfirmed.key, refused.key);
    reconfirmed.resolve(Response.json({ ok: true, value: null }));
  });
}

test('quote-acceptance dispose clears the expiry timer and context.onDispose wires it on unmount', async t => {
  const { controller, consent } = await fixture(t, { initial: quote });
  assert.equal(consent.checked, true);
  let clearTimeoutCalls = 0;
  const origClearTimeout = globalThis.clearTimeout;
  t.mock.method(globalThis, 'clearTimeout', (...args: Parameters<typeof clearTimeout>) => {
    clearTimeoutCalls += 1;
    return origClearTimeout(...args);
  });
  controller.dispose();
  assert.equal(consent.checked, false);
  assert.ok(clearTimeoutCalls >= 1, 'dispose clears the pending expiry timer');
  // Advance past validUntil: disposed controller must not fire its cleared expiry timer.
  t.mock.timers.tick(5_000);
  assert.equal(consent.checked, false);

  // Verify context.onDispose registers cleanup automatically.
  const disposers: Array<() => void> = [];
  let summaryCleared = 0;
  const summary = { replaceChildren() { summaryCleared += 1; }, append() {} } as unknown as HTMLElement;
  const ctx = {
    config, locale: config.market.defaultLocale,
    getCart: () => ({ mode: quote.mode, cadenceDays: quote.cadenceDays, lines: quote.lines }),
    fragments: { checkoutSummary: () => ({ replaceChildren() {}, append() {} }) },
    money: String, t: String,
    onDispose: (cb: () => void) => { disposers.push(cb); },
  } as unknown as PageContext;
  createQuoteAcceptance(ctx, summary);
  assert.equal(disposers.length, 1);
  disposers[0]!();
  assert.equal(summaryCleared, 0);
});

test('starter button, actionForm and readPanel catch rejected async handlers without unhandledRejection', async t => {
  const rejections: unknown[] = [];
  const onRejection = (reason: unknown) => { rejections.push(reason); };
  process.on('unhandledRejection', onRejection);
  t.after(() => { process.off('unhandledRejection', onRejection); });

  const { form } = await fixture(t, { initial: oneTime, render: false });
  const errors: unknown[] = [];
  const btn = button('Run', async () => { throw new Error('boom'); }, undefined, err => { errors.push(err); });
  btn.dispatchEvent(new Event('click'));
  await setImmediate();
  assert.equal(errors.length, 1);
  assert.equal(rejections.length, 0);

  const ctx = {
    config, locale: config.market.defaultLocale,
    getCart: () => ({ mode: oneTime.mode, cadenceDays: oneTime.cadenceDays, lines: oneTime.lines }),
    money: String, t: String,
  } as unknown as PageContext;

  let replacedOutput = false;
  const failingForm = actionForm(ctx, {
    submit: 'placeOrder',
    prepare: async () => { throw new Error('prepare failed'); },
    send: async () => null,
  }) as unknown as typeof form;
  const outputNode = failingForm.children.at(-1)!;
  const origReplace = outputNode.replaceChildren.bind(outputNode);
  outputNode.replaceChildren = (...args: unknown[]) => { replacedOutput = true; return origReplace(...(args as [])); };
  const submitEvent = new Event('submit', { cancelable: true });
  failingForm.dispatchEvent(submitEvent);
  await setImmediate();
  assert.equal(replacedOutput, true);
  assert.equal(rejections.length, 0);

  // readPanel catches unexpected rejections and re-enables its button.
  t.mock.method(globalThis, 'fetch', () => Promise.reject(new Error('network down')));
  const panel = readPanel(ctx, 'status', 'storefront.catalogue') as unknown as typeof form;
  const reloadBtn = panel.children[1]! as unknown as { disabled?: boolean; dispatchEvent: (e: Event) => boolean };
  reloadBtn.dispatchEvent(new Event('click'));
  await setImmediate();
  assert.equal(reloadBtn.disabled, false);
  assert.equal(rejections.length, 0);
});

test('configuration() attaches a default AbortSignal timeout and composes caller signal', async t => {
  const seenSignals: Array<AbortSignal | undefined> = [];
  t.mock.method(globalThis, 'fetch', (_url: string, init?: RequestInit) => {
    seenSignals.push(init?.signal ?? undefined);
    return Promise.resolve(Response.json({ config }));
  });
  await configuration();
  assert.ok(seenSignals[0] instanceof AbortSignal);
  assert.equal(seenSignals[0]!.aborted, false);

  const caller = new AbortController();
  caller.abort('caller-cancelled');
  await configuration({ signal: caller.signal });
  assert.ok(seenSignals[1] instanceof AbortSignal);
  assert.equal(seenSignals[1]!.aborted, true);
});

test('main.ts wraps route rendering and startup failures in an actionable error fallback', async () => {
  const mainSource = await readFile(new URL('../client/main.ts', import.meta.url), 'utf8');
  const boundary = mainSource.slice(mainSource.indexOf('let content: HTMLElement;'), mainSource.indexOf("const main = el('main'"));
  assert.match(boundary, /^let content: HTMLElement;\s*try\s*\{\s*content = required && sale && !catalogueSettled \? el\('p', \{ role: 'status' \}, context\.t\('loading'\)\) : pages\[route\.key\]\(context\);/);
  assert.match(boundary, /if \(\['invoices', 'classicEdit', 'sizedEdit'\]\.includes\(route\.key\)\) \{\s*context\.onDispose\(watchAccountSession\(\(\) => content\.isConnected\)\);\s*\}\s*\}\s*catch/);
  assert.match(boundary, /catch\s*\{[\s\S]*content = renderErrorFallback\(locale,\s*'starter_render_failed', routes\.home\[locale\]\);\s*\}\s*$/);
  assert.match(mainSource, /renderErrorFallback\(locale,\s*'starter_configuration_unavailable'/);
  assert.match(mainSource, /location\.reload\(\)/);
});

const waitingOneTime = { ...oneTime, taxIncluded: false };
const waitingSubscription = { ...quote, taxIncluded: false, renewalSchedule: { version: 1, revision: 'a'.repeat(64), changesAfterSecond: false,
  nextTotalMinor: 95, regularTotalMinor: 95, nextShippingMinor: 0, regularShippingMinor: 0, regularCadenceDays: 28 } };
for (const [label, waiting] of [['one-time', waitingOneTime], ['subscription with a schedule and no notice yet', waitingSubscription]] as const)
  test(`${label}: separate tax that waits for the address is an estimate until the tax is known`, async t => {
    const { review, reply, views, states, requests, disclosure } = headless(t);
    const empty = review.refresh(input);
    reply(0, waiting);
    assert.equal(await empty, false);
    assert.equal(views.at(-1)?.kind, 'estimate');
    assert.equal(states.at(-1)?.quoteRendered, false);
    // It is no reviewed total: an order is not prepared from it.
    assert.equal(await review.prepare(input, waiting.mode as 'one_time' | 'subscription'), null);
    assert.equal(requests.length, 1);
    // The same cart, now with an address: tax is added to the payable total.
    const taxed = { ...waiting, taxMinor: 5, totalMinor: 95, expectedTotal: { ...waiting.expectedTotal, amountMinor: 95 } };
    const { disclosureVersion, renderedDisclosure } = buildRoscaDisclosure({ ...disclosure, quote: waiting.mode === 'subscription' ? taxed as never : quote });
    const addressed = review.refresh({ ...input, subdivisionCode: 'NY' });
    reply(1, waiting.mode === 'subscription' ? { ...taxed, renewalNotice: { disclosureVersion, renderedDisclosure } } : taxed);
    assert.equal(await addressed, true);
    assert.equal(views.at(-1)?.kind, 'ready');
  });

test('version 2 without an acceptance yet is an estimate, and ready with the same selection once the tax is known', async t => {
  const { review, reply, views } = headless(t);
  const sku = config.offer.products[0]!.sku;
  const cart = { schemaVersion: 2, configuration: config.id, lines: [{ lineKey: 'line-1', sku, quantity: 1, mode: 'one_time' }] };
  const waiting = { ...oneTime, taxIncluded: false, purchaseSelection: cart, quoteAcceptance: null,
    lines: [{ ...oneTime.lines[0]!, lineKey: 'line-1', mode: 'one_time' }] };
  const empty = review.refresh({ ...input, cart });
  reply(0, waiting);
  assert.equal(await empty, false);
  assert.equal(views.at(-1)?.kind, 'estimate');
  const addressed = review.refresh({ ...input, cart, subdivisionCode: 'NY' });
  reply(1, { ...waiting, taxMinor: 5, totalMinor: 95, expectedTotal: { ...waiting.expectedTotal, amountMinor: 95 }, quoteAcceptance: 'us-order-v1.' + 'a'.repeat(64) });
  assert.equal(await addressed, true);
  assert.equal(views.at(-1)?.kind, 'ready');
});
