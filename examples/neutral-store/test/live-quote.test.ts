import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createQuoteSession, formatAmount, toReportingNumber } from '@openlup/platform/storefront';
import { projectStarterQuoteView } from '../host/quote-view.ts';
import { checkQuoteResponseParity, createStarterQuoteSession } from '../shared/selection-entry.ts';
import type { Cart } from '../shared/offer.ts';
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
