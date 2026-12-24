import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createQuoteSession, formatAmount, toDisplayAmount, toReportingNumber } from '@openlup/platform/storefront';
import { fixtureQuote } from '../host/fixture-quote.ts';
import { selectDemoConfiguration } from './fixtures/demo-store.ts';
import { act, requestLiveQuote } from '../shared/transport.ts';
import { projectStarterQuoteView } from '../host/quote-view.ts';
import { createNativeQuoteService } from '../host/quote-composition.ts';
import { checkoutQuoteReview } from '../shared/operation-types.ts';
import { checkQuoteResponseParity, createStarterQuoteSession, deriveQuotePresentation } from '../shared/selection-entry.ts';
import { selectionCadence, selectionMode } from '../shared/cart-draft.ts';
import { checkoutSubscriptionOfferVersion, type Cart, type CheckoutSelection } from '../shared/offer.ts';
import { createCardPaymentElementBinding, cardOnlyPaymentElementOptions } from '../shared/payment-element.ts';

function sampleQuoteView(overrides: Partial<Parameters<typeof projectStarterQuoteView>[0]> = {}) {
  return projectStarterQuoteView({
    mode: 'one_time',
    currency: 'USD',
    subtotalMinor: 12000,
    discountMinor: 0,
    modeDiscountMinor: 0,
    shippingMinor: 1500,
    totalMinor: 13500,
    cadenceDays: null,
    lines: [{ sku: 'ASTER-DAWN-60', quantity: 1, lineMinor: 12000 }],
    validUntil: '2030-01-15T12:00:00.000Z',
    termsRevision: '2026-01',
    ...overrides,
  });
}

test('server quote projection and createQuoteSession uphold the seven quote rules', async () => {
  let nowMs = Date.parse('2030-01-15T10:00:00.000Z');
  let resolveFirst!: (value: { ok: true; quote: unknown }) => void;
  let call = 0;

  const session = createQuoteSession<{ sku: string; qty: number; mode: 'one_time' | 'subscription' }>({
    clock: { now: () => nowMs },
    requestKeyFor: req => `${req.sku}:${req.qty}:${req.mode}`,
    fetchQuote: async req => {
      call += 1;
      if (call === 1) {
        return new Promise(resolve => { resolveFirst = resolve; });
      }
      if (req.qty === 99) {
        return { ok: false, code: 'starter_quote_unavailable' };
      }
      return {
        ok: true,
        quote: sampleQuoteView({
          mode: req.mode,
          cadenceDays: req.mode === 'subscription' ? 30 : null,
          totalMinor: req.mode === 'subscription' ? 11500 : 13500,
          ...(req.mode === 'subscription' ? { secondTotalMinor: 10500 } : {}),
          notAcceptableReason: null,
        }),
      };
    },
  });

  // Rule 1 & 2: slow superseded response is discarded and request change clears prior totals immediately.
  const firstPending = session.refresh({ sku: 'ASTER-DAWN-60', qty: 1, mode: 'one_time' });
  const second = await session.refresh({ sku: 'ASTER-DAWN-60', qty: 2, mode: 'subscription' });
  resolveFirst({ ok: true, quote: sampleQuoteView({ totalMinor: 99999 }) });
  await firstPending;
  assert.equal(session.getSnapshot().quote?.mode, 'subscription');
  assert.equal(second.status, 'current');
  assert.equal(second.quote?.disclosures.length, 3);
  assert.ok(formatAmount(second.quote!.total, { locale: 'en' }).includes('115'));

  // Rule 4: identical request key reuses cached quote without fetching again.
  const callsBeforeReuse = call;
  await session.refresh({ sku: 'ASTER-DAWN-60', qty: 2, mode: 'subscription' });
  assert.equal(call, callsBeforeReuse);

  // Rule 5 & 6: consent binds to terms, unlocks submit for subscription, and clears on expiry or refusal.
  assert.equal(session.setConsent(true).canSubmit, true);
  nowMs = Date.parse('2030-01-15T12:00:01.000Z');
  const expired = session.checkExpiry();
  assert.equal(expired.status, 'expired');
  assert.equal(expired.quote, null);
  assert.equal(expired.consentAccepted, false);
  assert.equal(expired.canSubmit, false);

  // Rule 3: refusal fails closed with null quote (never zero/free pricing).
  nowMs = Date.parse('2030-01-15T10:00:00.000Z');
  const refused = await session.refresh({ sku: 'ASTER-DAWN-60', qty: 99, mode: 'one_time' });
  assert.equal(refused.status, 'unavailable');
  assert.equal(refused.quote, null);
  assert.equal(refused.errorCode, 'starter_quote_unavailable');

  // Rule 7: submit price-moved refusal clears assent without triggering auto-retry.
  const ready = await session.refresh({ sku: 'ASTER-DAWN-60', qty: 2, mode: 'subscription' });
  assert.equal(ready.status, 'current');
  session.setConsent(true);
  const callsBeforeRefusal = call;
  const afterRefusal = session.handleSubmitRefusal('starter_quote_price_changed');
  assert.equal(afterRefusal.consentAccepted, false);
  assert.equal(afterRefusal.canSubmit, false);
  assert.equal(call, callsBeforeRefusal);

  session.dispose();
});

test('card payment element binding enforces card-only options and forwards confirmation lifecycle', async () => {
  const listeners = new Map<string, () => void>();
  const createdElements: unknown[] = [];
  let unmounted = false;
  const originalDocument = globalThis.document;
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: {
      documentElement: { lang: 'en' },
      createElement(tag: string) {
        return {
          tagName: tag.toUpperCase(),
          type: '',
          textContent: '',
          disabled: false,
          attributes: new Map<string, string>(),
          setAttribute(name: string, value: string) { this.attributes.set(name, value); },
          addEventListener(type: string, fn: () => void) { listeners.set(type, fn); },
          removeEventListener(type: string) { listeners.delete(type); },
          remove() {},
        };
      },
    },
  });
  try {
    const binding = createCardPaymentElementBinding(async () => ({
      elements: () => ({
        create(type, options) {
          createdElements.push({ type, options });
          return { mount() {}, unmount() { unmounted = true; } };
        },
      }),
      confirmPayment: async () => ({ error: undefined }),
    }));
    const views: string[] = [];
    const results: unknown[] = [];
    const mounted = await binding.mount({
      container: { replaceChildren() {} } as unknown as HTMLElement,
      payload: 'secret_test',
      onView: view => views.push(view),
      onResult: result => results.push(result),
    });
    assert.deepEqual(views, ['ready']);
    assert.deepEqual(createdElements, [{ type: 'payment', options: cardOnlyPaymentElementOptions }]);
    await listeners.get('click')?.();
    assert.deepEqual(results, [{ kind: 'submitted' }]);
    mounted.unmount();
    assert.equal(unmounted, true);
  } finally {
    Object.defineProperty(globalThis, 'document', { configurable: true, value: originalDocument });
  }
});

test('checkQuoteResponseParity rejects currency, mode, cadence, SKU, and quantity drift', () => {
  const cart: Cart = {
    schemaVersion: 1,
    configuration: 'supplements',
    mode: 'subscription',
    cadenceDays: 30,
    lines: [{ sku: 'ASTER-DAWN-60', quantity: 2 }],
  };
  const validOffer = {
    currency: 'USD',
    mode: 'subscription' as const,
    cadenceDays: 30,
    subtotalMinor: 2000,
    discountMinor: 200,
    modeDiscountMinor: 200,
    shippingMinor: 500,
    totalMinor: 2300,
    lines: [{ sku: 'ASTER-DAWN-60', quantity: 2, baseUnitMinor: 1000, unitMinor: 1000, lineMinor: 2000 }],
    quoteView: sampleQuoteView({
      mode: 'subscription',
      cadenceDays: 30,
      totalMinor: 2300,
      subtotalMinor: 2000,
      discountMinor: 200,
      modeDiscountMinor: 200,
      shippingMinor: 500,
      lines: [{ sku: 'ASTER-DAWN-60', quantity: 2, lineMinor: 2000 }],
    }),
  };
  assert.equal(checkQuoteResponseParity(validOffer, cart, 'USD').ok, true);
  assert.deepEqual(checkQuoteResponseParity(validOffer, cart, 'EUR'), { ok: false, code: 'quote_mismatch' });
  assert.deepEqual(checkQuoteResponseParity({ ...validOffer, mode: 'one_time' }, cart, 'USD'), { ok: false, code: 'quote_mismatch' });
  assert.deepEqual(checkQuoteResponseParity({ ...validOffer, cadenceDays: 14 }, cart, 'USD'), { ok: false, code: 'quote_mismatch' });
  assert.deepEqual(
    checkQuoteResponseParity({
      ...validOffer,
      lines: [{ sku: 'OTHER-SKU', quantity: 2, baseUnitMinor: 1000, unitMinor: 1000, lineMinor: 2000 }],
    }, cart, 'USD'),
    { ok: false, code: 'quote_mismatch' },
  );
  assert.deepEqual(
    checkQuoteResponseParity({
      ...validOffer,
      subtotalMinor: 1000,
      totalMinor: 1300,
      lines: [{ sku: 'ASTER-DAWN-60', quantity: 1, baseUnitMinor: 1000, unitMinor: 1000, lineMinor: 1000 }],
    }, cart, 'USD'),
    { ok: false, code: 'quote_mismatch' },
  );
});

test('projectStarterQuoteView derives recurringTotal, termsRevision and localized disclosures for tax-exclusive subscriptions', () => {
  const view = projectStarterQuoteView({
    mode: 'subscription',
    currency: 'USD',
    locale: 'pl',
    subtotalMinor: 10000,
    discountMinor: 1000,
    modeDiscountMinor: 1000,
    shippingMinor: 500,
    taxMinor: 800,
    taxIncluded: false,
    totalMinor: 10300,
    cadenceDays: 30,
    lines: [{ sku: 'ASTER-DAWN-60', quantity: 1, lineMinor: 10000 }],
    termsRevision: '2030-01',
  });
  assert.equal(view.termsRevision, '2030-01');
  assert.ok(view.recurringTotal !== null);
  assert.equal(toReportingNumber(view.recurringTotal), 9500);
  assert.equal(view.disclosures[0]?.termsRevision, '2030-01');
  assert.match(view.disclosures[0]?.summary ?? '', /nale\u017cny podatek przy odnowieniu/u);

  const explicitSecond = projectStarterQuoteView({
    mode: 'subscription',
    currency: 'USD',
    locale: 'en',
    subtotalMinor: 10000,
    discountMinor: 1000,
    modeDiscountMinor: 1000,
    shippingMinor: 500,
    taxMinor: 800,
    taxIncluded: false,
    totalMinor: 10300,
    secondTotalMinor: 8800,
    cadenceDays: 30,
    lines: [{ sku: 'ASTER-DAWN-60', quantity: 1, lineMinor: 10000 }],
    termsRevision: '2030-01',
  });
  assert.equal(toReportingNumber(explicitSecond.recurringTotal!), 8800);
});

test('the quote session and live preview request renewal disclosures in the storefront locale', async t => {
  const config = selectDemoConfiguration();
  const cadenceDays = config.offer.cadenceDays.find(days => days !== config.quote.acquisition.graduationCadenceDays)
    ?? config.offer.defaultCadenceDays;
  const cart: Cart = { schemaVersion: 1, configuration: config.id, mode: 'subscription', cadenceDays,
    lines: config.offer.products.slice(0, 2).map(({ sku }) => ({ sku, quantity: 1 })) };
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const input = JSON.parse(String(init.body));
    return Response.json(await fixtureQuote(config, input.cart, Date.UTC(2035, 0, 1), 0, undefined, { locale: input.locale }));
  });

  for (const locale of config.market.locales) {
    const expected = new RegExp({
      pl: `Trzecie obciążenie po kolejnych ${cadenceDays} dniach`,
      en: `Third charge after another ${cadenceDays} days`,
    }[locale], 'u');
    const session = createStarterQuoteSession({ locale, expectedCurrency: config.market.currency });
    t.after(() => session.dispose());
    const snapshot = await session.refresh(cart);
    assert.match(snapshot.quote?.disclosures.find(item => item.kind === 'regular')?.summary ?? '', expected);

    const preview = await requestLiveQuote(cart, config.market.currency, locale);
    assert.ok(preview.ok);
    const checked = checkQuoteResponseParity(preview.quote, cart, config.market.currency);
    assert.ok(checked.ok);
    assert.match(checked.quoteView.disclosures.find(item => item.kind === 'regular')?.summary ?? '', expected);
  }
});

test('R-08: createStarterQuoteSession enforces expectedCurrency parity against host response', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response(JSON.stringify({
    ok: true,
    value: {
      mode: 'one_time',
      currency: 'USD',
      cadenceDays: null,
      totalMinor: 2500,
      subtotalMinor: 2000,
      discountMinor: 0,
      modeDiscountMinor: 0,
      shippingMinor: 500,
      lines: [{ sku: 'ASTER-DAWN-60', quantity: 1, baseUnitMinor: 2000, unitMinor: 2000, lineMinor: 2000 }],
      quoteView: sampleQuoteView({ currency: 'USD', totalMinor: 2500, subtotalMinor: 2000, discountMinor: 0, shippingMinor: 500 }),
    },
  }), { status: 200, headers: { 'content-type': 'application/json' } })) as typeof fetch;
  try {
    const session = createStarterQuoteSession({
      clock: { now: () => Date.parse('2030-01-15T10:00:00.000Z') },
      expectedCurrency: 'EUR',
    });
    const snap = await session.refresh({
      schemaVersion: 1,
      configuration: 'supplements',
      mode: 'one_time',
      cadenceDays: null,
      lines: [{ sku: 'ASTER-DAWN-60', quantity: 1 }],
    });
    assert.equal(snap.status, 'unavailable');
    assert.equal(snap.errorCode, 'quote_mismatch');
    session.dispose();
  } finally {
    globalThis.fetch = originalFetch;
  }
});

for (const pending of [null, 'tax_calculated_at_address'] as const) test(`a different server total for the same subscription requires review before fresh consent (${pending ?? 'final total'})`, async () => {
  const originalFetch = globalThis.fetch;
  const cart: Cart = { schemaVersion: 1, configuration: 'supplements', mode: 'subscription', cadenceDays: 30,
    lines: [{ sku: 'ASTER-DAWN-60', quantity: 1 }] };
  let price = 12000;
  globalThis.fetch = async () => {
    const value = { mode: 'subscription' as const, currency: 'USD', cadenceDays: 30, totalMinor: price + 1500,
      secondTotalMinor: price + 1500, subtotalMinor: price, discountMinor: 0, modeDiscountMinor: 0, shippingMinor: 1500,
      taxIncluded: pending === null, lines: [{ ...cart.lines[0]!, baseUnitMinor: price, unitMinor: price, lineMinor: price }] };
    return Response.json({ ok: true, value: { ...value, quoteView: { ...sampleQuoteView(value), notAcceptableReason: pending } } });
  };
  const taxPending: unknown[] = [];
  const session = createStarterQuoteSession({ clock: { now: () => Date.parse('2030-01-15T10:00:00.000Z') },
    onAnswer: (_cart, answer) => { taxPending.push(answer.taxPendingAddress); } });
  try {
    await session.refresh(cart);
    // Before the address the buyer can go on to checkout, but cannot order yet.
    assert.equal(session.setConsent(true).canSubmit, pending === null);
    price += 137;
    const changed = await session.refresh(cart, { force: true });
    assert.partialDeepStrictEqual(deriveQuotePresentation(cart, true, changed), { anchor: 'quote_price_changed', offers: ['refresh_quote'] });
    assert.equal(session.setConsent(true).canSubmit, false);
    // One refresh is enough: the same total opens the way to checkout again.
    const reviewed = await session.refresh(cart, { force: true });
    assert.partialDeepStrictEqual(deriveQuotePresentation(cart, true, reviewed), { anchor: 'consent_required', offers: ['proceed_to_checkout'] });
    assert.equal(session.setConsent(true).canSubmit, pending === null);
    // The page can say that tax comes later in each of the three states.
    assert.deepEqual(taxPending, Array(3).fill(pending !== null));
  } finally {
    session.dispose();
    globalThis.fetch = originalFetch;
  }
});

test('tax that arrives with the address, or waits for a new one, is not a changed price', async () => {
  const originalFetch = globalThis.fetch;
  const cart: Cart = { schemaVersion: 1, configuration: 'supplements', mode: 'subscription', cadenceDays: 30,
    lines: [{ sku: 'ASTER-DAWN-60', quantity: 1 }] };
  let taxMinor: number | undefined;
  globalThis.fetch = async () => {
    const totalMinor = 13500 + (taxMinor ?? 0);
    const value = { mode: 'subscription' as const, currency: 'USD', cadenceDays: 30, totalMinor, secondTotalMinor: totalMinor,
      subtotalMinor: 12000, discountMinor: 0, modeDiscountMinor: 0, shippingMinor: 1500, taxIncluded: false,
      ...(taxMinor === undefined ? {} : { taxMinor }),
      lines: [{ ...cart.lines[0]!, baseUnitMinor: 12000, unitMinor: 12000, lineMinor: 12000 }] };
    return Response.json({ ok: true, value: { ...value, quoteView: { ...sampleQuoteView(value),
      notAcceptableReason: taxMinor === undefined ? 'tax_calculated_at_address' : null } } });
  };
  const session = createStarterQuoteSession({ clock: { now: () => Date.parse('2030-01-15T10:00:00.000Z') } });
  try {
    const totals: unknown[] = [];
    for (taxMinor of [undefined, 900, undefined]) {
      const shown = await session.refresh(cart, { force: true });
      totals.push(shown.quote?.total);
      assert.partialDeepStrictEqual(deriveQuotePresentation(cart, true, shown), { anchor: 'consent_required', offers: ['proceed_to_checkout'] });
    }
    assert.notDeepEqual(totals[0], totals[1]);
    assert.deepEqual(totals[0], totals[2]);
  } finally {
    session.dispose();
    globalThis.fetch = originalFetch;
  }
});

test('R-11: tax_calculated_at_address omits $0.00 tax and allows checkout entry while enforcing recurring consent', async () => {
  const view = projectStarterQuoteView({
    mode: 'subscription',
    currency: 'USD',
    locale: 'en',
    subtotalMinor: 3900,
    discountMinor: 0,
    modeDiscountMinor: 0,
    shippingMinor: 500,
    taxIncluded: false,
    totalMinor: 4400,
    secondTotalMinor: 4400,
    cadenceDays: 30,
    lines: [{ sku: 'ASTER-DAWN-60', quantity: 1, lineMinor: 3900 }],
    notAcceptableReason: 'tax_calculated_at_address',
  });
  assert.equal(view.notAcceptableReason, 'tax_calculated_at_address');
  assert.equal(view.derivedAmounts?.tax, undefined);
  const cart = { schemaVersion: 1 as const, configuration: 'supplements', mode: 'subscription' as const, cadenceDays: 30, lines: [{ sku: 'ASTER-DAWN-60', quantity: 1 }] };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response(JSON.stringify({
    ok: true,
    value: {
      mode: 'subscription',
      currency: 'USD',
      cadenceDays: 30,
      totalMinor: 4400,
      subtotalMinor: 3900,
      discountMinor: 0,
      modeDiscountMinor: 0,
      shippingMinor: 500,
      lines: [{ sku: 'ASTER-DAWN-60', quantity: 1, baseUnitMinor: 3900, unitMinor: 3900, lineMinor: 3900 }],
      quoteView: view,
    },
  }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })) as typeof globalThis.fetch;
  try {
    const session = createStarterQuoteSession({ expectedCurrency: 'USD' });
    const initial = await session.refresh(cart);
    assert.equal(initial.status, 'current');
    assert.equal(initial.acceptable, false);
    assert.equal(initial.canSubmit, false);
    assert.equal(initial.consentAccepted, false);
    const unconsented = deriveQuotePresentation(cart, true, initial);
    assert.equal(unconsented.anchor, 'consent_required');
    assert.equal(unconsented.showTotals, true);
    const afterConsent = session.setConsent(true);
    assert.equal(afterConsent.consentAccepted, true);
    assert.equal(afterConsent.acceptable, false);
    assert.equal(afterConsent.canSubmit, false);
    assert.equal(session.getSubmitTerms(), null);
    const consented = deriveQuotePresentation(cart, true, afterConsent);
    assert.equal(consented.anchor, 'quote_ready');
    assert.ok(consented.offers.includes('proceed_to_checkout'));
    session.dispose();
  } finally {
    globalThis.fetch = originalFetch;
  }

  const quotedNoAddr = createNativeQuoteService({} as never, {} as never);
  const baseObserved = {
    request: { promoCodes: [] },
    terms: undefined,
    token: null,
    termsRevision: 'demo-1',
    locale: 'en' as const,
    projection: {
      mode: 'subscription' as const,
      currency: 'USD',
      subtotalMinor: 3900,
      discountMinor: 0,
      modeDiscountMinor: 0,
      shippingMinor: 500,
      taxMinor: 0,
      taxIncluded: false,
      totalMinor: 4400,
      secondTotalMinor: 4400,
      cadenceDays: 28,
      lines: [{ sku: 'ASTER-DAWN-60', quantity: 1, baseUnitMinor: 3900, unitMinor: 3900, lineMinor: 3900 }],
    },
    snapshot: {
      quote: {
        taxIncluded: false,
        totalGross: { amountMinor: 4400, currency: 'USD' },
        lines: [{ sku: 'ASTER-DAWN-60', quantity: 1, catalogFacts: {} }],
        context: {},
      },
    },
  };
  const pendingView = quotedNoAddr.public(baseObserved as never);
  assert.equal((pendingView as { taxMinor?: number }).taxMinor, undefined);
  assert.equal(Object.hasOwn(pendingView, 'taxMinor'), false);
  assert.equal(pendingView.quoteView.derivedAmounts?.tax, undefined);
  assert.equal(pendingView.quoteView.notAcceptableReason, 'tax_calculated_at_address');

  const resolvedView = quotedNoAddr.public({
    ...baseObserved,
    projection: { ...baseObserved.projection, taxMinor: 352, totalMinor: 4752,
      renewalSchedule: { version: 1, revision: 'a'.repeat(64), changesAfterSecond: false, nextTotalMinor: 4400, regularTotalMinor: 4400,
        nextShippingMinor: 500, regularShippingMinor: 500, regularCadenceDays: 28 } },
    snapshot: {
      quote: {
        ...baseObserved.snapshot.quote,
        totalGross: { amountMinor: 4752, currency: 'USD' },
        context: { taxCalculationId: 'calc-ny-1', subdivisionCode: 'NY' },
      },
    },
  } as never);
  assert.equal(pendingView.renewalNotice, undefined);
  assert.match(resolvedView.renewalNotice!.renderedDisclosure, /39\.00/);
  assert.match(resolvedView.renewalNotice!.renderedDisclosure, /5\.00/);
  assert.match(resolvedView.renewalNotice!.renderedDisclosure, /47\.52/);
  assert.equal((resolvedView as { taxMinor?: number }).taxMinor, 352);
  assert.deepEqual(resolvedView.quoteView.derivedAmounts?.tax, toDisplayAmount(352, 'USD'));
  assert.equal(resolvedView.quoteView.notAcceptableReason, null);
});

test('R-23: checkoutQuoteReview enforces bounded 15m TTL when validUntil omitted and rejects expired quotes', () => {
  const oneTimeOk = checkoutQuoteReview({
    totalMinor: 2500,
    currency: 'USD',
    expectedTotal: { amountMinor: 2500, currency: 'USD' },
    quoteAcceptance: null,
  });
  assert.ok(oneTimeOk);
  assert.equal(Number.isFinite(oneTimeOk.validUntil), true);
  assert.ok(oneTimeOk.validUntil > Date.now() && oneTimeOk.validUntil <= Date.now() + 16 * 60_000);

  const expired = checkoutQuoteReview({
    totalMinor: 2500,
    currency: 'USD',
    expectedTotal: { amountMinor: 2500, currency: 'USD' },
    quoteAcceptance: null,
    validUntil: '2000-01-01T00:00:00.000Z',
  });
  assert.equal(expired, undefined);
});

/** The host reads its clock when the request reaches it, `delayMs` after the browser sent it. The buyer's clock is off by `offsetMs`. */
function hostQuote(t: TestContext, options: { offsetMs: number; delayMs?: number; answerMs?: number; lifetimeMs: number; exclusive?: boolean; cart: CheckoutSelection }) {
  const hostTime = Date.parse('2030-01-01T12:00:00.000Z'), { cart, delayMs = 0, answerMs = 0 } = options;
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: hostTime + options.offsetMs });
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; t.mock.timers.reset(); });
  globalThis.fetch = async () => {
    t.mock.timers.tick(delayMs);
    const at = Date.now() - options.offsetMs, validUntil = new Date(at + options.lifetimeMs).toISOString();
    t.mock.timers.tick(answerMs);
    const mode = selectionMode(cart), subtotalMinor = 12000 * cart.lines.length, totalMinor = subtotalMinor + 1500;
    const value = { mode, currency: 'USD', cadenceDays: selectionCadence(cart), totalMinor, subtotalMinor, discountMinor: 0,
      modeDiscountMinor: 0, shippingMinor: 1500, taxIncluded: !options.exclusive, ...(mode === 'subscription' ? { secondTotalMinor: 13500 } : {}),
      ...(cart.schemaVersion === 2 ? { purchaseSelection: cart } : {}),
      lines: cart.lines.map(line => ({ ...line, baseUnitMinor: 12000, unitMinor: 12000, lineMinor: 12000 })) };
    return Response.json({ ok: true, value: { ...value, expectedTotal: { amountMinor: totalMinor, currency: 'USD' }, quoteAcceptance: null,
      observedAt: new Date(at).toISOString(), validUntil, quoteView: sampleQuoteView({ ...value, validUntil,
        lines: value.lines.map(({ sku, quantity, lineMinor }) => ({ sku: sku!, quantity, lineMinor })),
        // The cart has no address, so a store with separate tax cannot name the tax yet.
        ...(options.exclusive ? { notAcceptableReason: 'tax_calculated_at_address' as const } : {}) }) } });
  };
}
const minute = 60_000;

const unit = { sku: 'ASTER-DAWN-60', quantity: 1 };
const clockCarts: Record<string, CheckoutSelection> = {
  one_time: { schemaVersion: 1, configuration: 'supplements', mode: 'one_time', cadenceDays: null, lines: [unit] },
  subscription: { schemaVersion: 1, configuration: 'supplements', mode: 'subscription', cadenceDays: 30, lines: [unit] },
  mixed: { schemaVersion: 2, configuration: 'supplements', lines: [{ ...unit, lineKey: 'a', mode: 'one_time' }, { ...unit, lineKey: 'b', mode: 'subscription' }],
    subscription: { offerVersion: checkoutSubscriptionOfferVersion, cadenceDays: 30 } },
};

// Without time on the way only the buyer's clock can move the end of an offer, so those cases tell the two causes apart.
for (const [delayMs, answerMs] of [[0, 0], [3000, 2000]] as const) for (const exclusive of [false, true]) for (const [kind, cart] of Object.entries(clockCarts))
for (const offsetMs of [-60 * minute, -2 * minute, 0, 2 * minute, 60 * minute]) {
  const travelMs = delayMs + answerMs;
  test(`a fresh ${kind} offer ${exclusive ? 'with separate tax ' : ''}keeps its own lifetime in the cart and the review with the buyer's clock ${offsetMs / minute} minutes off and ${travelMs / 1000} seconds on the way`, async t => {
    const mode = selectionMode(cart);
    hostQuote(t, { offsetMs, delayMs, answerMs, lifetimeMs: minute, exclusive, cart });
    const session = createStarterQuoteSession();
    t.after(() => session.dispose());
    const sentAt = Date.now();
    assert.equal((await session.refresh(cart)).status, 'current');
    if (mode === 'subscription') assert.equal(session.setConsent(true).consentAccepted, true);
    // Separate tax needs the address first, so such a cart leads to checkout but is not submitted itself.
    assert.equal(session.getSnapshot().canSubmit, !exclusive);
    const proceeds = () => deriveQuotePresentation(cart, true, session.checkExpiry()).offers.includes('proceed_to_checkout');
    // The time on the way is gone: the offer ends 60 seconds after the browser sent the request, and its assent with it.
    t.mock.timers.tick(minute - travelMs - 1);
    assert.equal(session.checkExpiry().status, 'current');
    assert.equal(proceeds(), true);
    t.mock.timers.tick(1);
    assert.equal(proceeds(), false);
    assert.deepEqual([session.checkExpiry().status, session.getSnapshot().consentAccepted, session.getSnapshot().canSubmit], ['expired', false, false]);
    assert.equal(Date.now(), sentAt + minute);
    // A refresh reads a new offer with a new lifetime.
    assert.equal((await session.refresh(cart)).status, 'current');
    if (mode === 'subscription' || cart.schemaVersion === 2) return;
    const review = await requestLiveQuote(cart, 'USD');
    assert.ok(review.ok);
    assert.equal(checkoutQuoteReview(review.quote)?.validUntil, Date.now() - travelMs + minute);
  });
}

for (const offsetMs of [-60 * minute, 0, 60 * minute]) test(`an offer that ended on the way is not usable with the buyer's clock ${offsetMs / minute} minutes off`, async t => {
  const cart: Cart = { schemaVersion: 1, configuration: 'supplements', mode: 'one_time', cadenceDays: null, lines: [{ sku: 'ASTER-DAWN-60', quantity: 1 }] };
  hostQuote(t, { offsetMs, answerMs: 15_000, lifetimeMs: 14_000, cart });
  const session = createStarterQuoteSession();
  t.after(() => session.dispose());
  assert.equal((await session.refresh(cart)).canSubmit, false);
  const late = await requestLiveQuote(cart, 'USD');
  assert.ok(late.ok);
  assert.equal(checkoutQuoteReview(late.quote), undefined);
});

test('the end of an offer is moved to the device clock once and is no longer shown as a host time', async t => {
  const cart: Cart = { schemaVersion: 1, configuration: 'supplements', mode: 'one_time', cadenceDays: null, lines: [{ sku: 'ASTER-DAWN-60', quantity: 1 }] };
  hostQuote(t, { offsetMs: 2 * minute, delayMs: 3000, lifetimeMs: minute, cart });
  const sentAt = Date.now();
  const first = await act('offer.validate', { cart }, 'first');
  assert.ok(first.ok);
  const { observedAt, validUntil, quoteView } = first.value as { observedAt?: string; validUntil: string; quoteView: { validUntil: string } };
  assert.equal(observedAt, undefined);
  assert.deepEqual([validUntil, quoteView.validUntil], Array(2).fill(new Date(sentAt + minute).toISOString()));
  // The converted answer goes through the transport again and stays as it is.
  globalThis.fetch = async () => Response.json({ ok: true, value: first.value });
  t.mock.timers.tick(7000);
  assert.deepEqual(await act('offer.validate', { cart }, 'second'), first);
});

test('one offer check sends one request that no cache answers, also when the answer is lost', async t => {
  const cart: Cart = { schemaVersion: 1, configuration: 'supplements', mode: 'one_time', cadenceDays: null, lines: [{ sku: 'ASTER-DAWN-60', quantity: 1 }] };
  const sent: RequestInit[] = [];
  const answers = [() => { throw new TypeError('Failed to fetch'); }, () => new Response('', { status: 503 }), () => Response.json({ ok: false, code: 'starter_quote_unavailable' }, { status: 503 })];
  for (const answer of answers) {
    t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => { sent.push(init); return answer(); });
    assert.equal((await act('offer.validate', { cart }, 'offer')).ok, false);
  }
  assert.deepEqual(sent.map(({ method, cache }) => ({ method, cache })), answers.map(() => ({ method: 'POST', cache: 'no-store' })));
});

test('an equal offer that ends at another time keeps the assent of the buyer', async t => {
  const cart: Cart = { schemaVersion: 1, configuration: 'supplements', mode: 'subscription', cadenceDays: 30, lines: [{ sku: 'ASTER-DAWN-60', quantity: 1 }] };
  hostQuote(t, { offsetMs: -2 * minute, delayMs: 3000, lifetimeMs: minute, cart });
  const session = createStarterQuoteSession();
  t.after(() => session.dispose());
  await session.refresh(cart);
  const before = session.setConsent(true);
  assert.equal(before.canSubmit, true);
  t.mock.timers.tick(1234);
  const after = await session.refresh(cart, { force: true });
  assert.notEqual(after.quote?.validUntil, before.quote?.validUntil);
  assert.deepEqual([after.status, after.consentAccepted, after.canSubmit], ['current', true, true]);
});
