import { test } from 'node:test';
import assert from 'node:assert/strict';
import { configurations } from '../owned/store.config.ts';
import { selectDemoConfiguration } from './fixtures/demo-store.ts';
import { reviewFor } from '../host/renewal-review.ts';
import { configuredLocales } from '../shared/locales.ts';
import { routes } from '../shared/routes.ts';
import {
  cardReplacement, savedMethodUsage, type CardChange, addressRemedy, careEffect, chargeTimingDate, createCareWriteTracker, evaluateStarterSubscriptionAction, friendlyAccountError, needsUSAddressRegion,
  normalizeOptionalFields, requiresChargeTimingConfirmation, resolveOrderRecoveryRoute, resolvePostAuthDestination, safeAccountReturn,
  orderFacts, readRecoveryView, recoverSubscriptionPayment, recoveryDetail, refundFacts, renewalFacts, rescheduleDays, shouldInvalidateSaveOffer, startOrderRecovery, submitCareCommand, timelineEventLabel,
} from '../shared/account-client.ts';
import { operationTypes } from '../shared/operation-types.ts';
import type { PortalSubscription } from '../shared/renewal-config.ts';

test('renewal review gives separate remedies and keeps provider detail out of account facts', () => {
  for (const [failure_code, issue] of [
    ['soft_retry_delayed', 'transient'], ['sca_required', 'confirmation'],
    ['fix_and_retry_customer_action', 'method'], ['mandate_dead', 'method'],
    ['payment_method_revoked', 'method'], ['hard_do_not_retry', 'final'],
    ['tax_deferral_cap_exceeded', 'tax'], ['inventory_unavailable', 'stock'],
    ['delivery_alignment_blocked', 'delivery'], ['arbitrary_provider_detail', 'unclassified'],
  ]) {
    const row = { id: 'renewal-1', failure_code, eligible_at: '2027-01-03T00:00:00Z' };
    const base = { operationId: row.id, netFixed: false, nextRetryAt: null };
    assert.deepEqual(reviewFor({ ...row, state: 'review_required' }), { ...base, issue });
    assert.deepEqual(reviewFor({ ...row, state: 'retry_processing' }), { ...base, issue: 'unresolved' });
    assert.deepEqual(reviewFor({ ...row, state: 'delivery_hold' }), { ...base, issue: 'delivery' });
  }
  // A decline without a usable reason needs the customer only when tax on top rules out a retry.
  for (const [net_fixed, issue] of [[true, 'final'], [false, 'unclassified']] as const) {
    assert.deepEqual(reviewFor({ id: 'renewal-1', failure_code: 'indeterminate', state: 'review_required', net_fixed }),
      { operationId: 'renewal-1', netFixed: net_fixed, nextRetryAt: null, issue });
  }
  // Only the customer allows the next charge after a payment that nobody could find.
  for (const [retry_route, issue] of [['retry', 'unclassified'], ['customer', 'confirmation'], ['authorized', 'confirmation']] as const) {
    assert.equal(reviewFor({ id: 'renewal-1', failure_code: 'indeterminate', state: 'review_required', net_fixed: false, retry_route }).issue, issue);
  }
  for (const [net_declined, issue] of [[true, 'final'], [false, 'unclassified']] as const) {
    assert.equal(reviewFor({ id: 'renewal-1', failure_code: 'provider_webhook_failed', state: 'review_required', net_fixed: true, net_declined }).issue, issue);
  }
  for (const failure_code of ['payment_outcome_unconfirmed', 'failure_evidence_inconsistent', 'attempt_history_gap', 'legacy_carrier', 'refused_method_unknown']) {
    assert.deepEqual(reviewFor({ id: 'renewal-1', failure_code, state: 'review_required' }),
      { operationId: 'renewal-1', netFixed: false, nextRetryAt: null, issue: 'unresolved' });
  }
});

test('renewal facts give the customer a matching reference, with timing only when eligible', () => {
  for (const locale of Object.values(configurations)[0]!.market.locales) {
    const pl = (locale as string) === 'pl';
    const sub = { status: 'active', editCutoffAt: null, nextCharge: null };
    const review = { operationId: 'renewal-1', issue: 'transient' as const, netFixed: false, nextRetryAt: '2027-01-03T00:00:00Z' };
    const facts = (item: NonNullable<PortalSubscription['review']>) => renewalFacts({ ...sub, review: item }, locale).join(' ');
    const scheduled = facts(review);
    assert.match(scheduled, pl ? /Najbliższa możliwa próba/ : /Next eligible attempt/);
    const manual = facts({ ...review, netFixed: true, nextRetryAt: null });
    assert.match(manual, pl ? /nie zostanie ponowiona automatycznie/ : /No automatic retry/);
    const usable = (healthState: string, issue: 'transient' | 'final', pausable = true) => renewalFacts({ ...sub, payment: { healthState },
      review: { ...review, netFixed: true, nextRetryAt: null, issue } }, locale, pausable).join(' ');
    const pause = pl ? /Wstrzymaj subskrypcję/ : /Pause the subscription/, reorder = pl ? /złóż nowe zamówienie z inną kartą/ : /place a new order with another card/;
    assert.match(usable('healthy', 'transient'), pause);
    // The pause helps only with a card that can pay later, and only where the store offers it.
    for (const text of [usable('method_expiring', 'transient'), usable('healthy', 'final'), usable('healthy', 'transient', false)]) {
      assert.match(text, reorder); assert.doesNotMatch(text, pause);
    }
    const confirm = facts({ ...review, issue: 'confirmation', nextRetryAt: null });
    assert.match(confirm, pl ? /linku do płatności/ : /payment link/);
    const pending = facts({ ...review, netFixed: true, issue: 'unresolved', nextRetryAt: null });
    assert.match(pending, pl ? /Poczekaj na weryfikację/ : /Wait for verification/);
    assert.match(pending, pl ? /Sklep sprawdza to u dostawcy płatności/ : /The store asks the payment provider/);
    // Nobody knows yet whether the customer paid.
    assert.doesNotMatch(pending, pl ? /nie pobrano|nowe zamówienie/ : /not charged|new order/);
    for (const text of [manual, confirm, pending]) {
      assert.match(text, /renewal-1/);
      assert.doesNotMatch(text, /2027|Next eligible attempt|Najbliższa możliwa próba/);
    }
  }
});

test('refund balances keep review open and distinguish the original order from the held group', () => {
  for (const locale of Object.values(configurations)[0]!.market.locales) {
    const pl = (locale as string) === 'pl';
    assert.deepEqual(refundFacts({}, locale), []);
    const order = { currency: 'USD', remainingMinor: null, groups: [] };
    const pending = refundFacts({ refundBalance: { ...order, status: 'tax_review' } }, locale);
    assert.match(pending[0]!, pl ? /Korekta/ : /Tax correction/);
    assert.match(pending[1]!, pl ? /nieznane/ : /unknown/);
    const groups = [{ cadenceDays: 56, remainingMinor: 1073 }];
    const lines = refundFacts({ refundBalance: { ...order, status: 'confirmed', remainingMinor: 6436, groups } }, locale);
    assert.match(lines[0]!, /64[.,]36/);
    assert.match(lines[1]!, /56.*10[.,]73/);
    assert.equal(lines.length, 2);
    const total = { currency: 'USD', amountMinor: 6436 };
    const held = orderFacts({
      orderId: 'purchase', orderRef: 'purchase', status: 'paid', createdAt: '2026-01-01T00:00:00Z',
      recoverableCheckout: false, fulfillment: null, total,
      lines: [{ lineId: 'line', title: 'Items', skuId: null, quantity: 1, unitPrice: total, total }],
      groups: [{ cadenceDays: 56, status: 'refund_required' }],
      refunds: [{ status: 'settled', currency: 'USD', amountMinor: 1073, positions: [
        { sourceOrdinal: 1, lineKey: 'line', quantity: 1, amountMinor: 1073, vatRateBps: 725, netDeltaMinor: -1000, taxDeltaMinor: -73 },
      ] }],
      refundBalance: { currency: 'USD', status: 'confirmed', remainingMinor: 5363, taxCorrectionMinor: 73,
        groups: [{ cadenceDays: 56, remainingMinor: 0 }] },
    }, locale).join('\n');
    assert.match(held, pl ? /56.*Wstrzymano do czasu rozliczenia zwrotu/ : /56.*On hold for refund reconciliation/);
    assert.match(held, pl ? /Zwrócono pieniądze.*10[.,]73/ : /Refunded.*10[.,]73/);
    assert.match(held, pl ? /Potwierdzona korekta podatku.*0[.,]73/ : /Confirmed tax correction.*0[.,]73/);
    assert.match(held, /56.*0[.,]00/);
  }
});

const baseSub: PortalSubscription = {
  subscriptionId: 'sub-1', status: 'active', nextCycleAt: '2026-12-20T12:00:00.000Z',
  editCutoffAt: '2026-12-18T12:00:00.000Z', blocker: null, action: null,
  payment: { healthState: 'healthy' }, pause: null, winback: null, saveOfferGeneration: 'a'.repeat(64),
};

for (const locale of configuredLocales) test(`${locale}: renewal card carries delivery through account.read and keeps fixed payments separate`, () => {
  const estimate = { chargeAt: baseSub.nextCycleAt, source: 'retained_terms', currency: 'USD', amountMinor: 4400,
    itemAmountMinor: 3600, shippingMinor: 800, discountMinor: 0, amountBasis: 'exclusive', taxStatus: 'pending' };
  const schema = operationTypes['account.read'].result.shape.renewal.unwrap().shape.subscriptions.element.shape.nextCharge;
  const nextCharge = schema.parse(estimate);
  assert.deepEqual(nextCharge, estimate);
  const card = (charge: ReturnType<typeof schema.parse>, status = 'active') =>
    renewalFacts({ ...baseSub, status, nextCharge: charge }, locale).join(' ');
  const pl = (locale as string) === 'pl';
  const lines = card(nextCharge);
  assert.match(lines, pl ? /przed.*podatkiem.*44,00/ : /before.*tax.*44[.,]00/);
  assert.match(lines, /36[.,]00/);
  assert.match(lines, pl ? /Dostawa.*8,00/ : /Shipping.*8[.,]00/);
  const gross = card(schema.parse({ ...estimate, amountBasis: 'inclusive', taxStatus: 'included', amountMinor: 3099,
    itemAmountMinor: 3600, shippingMinor: 0, discountMinor: 501 }));
  assert.match(gross, pl ? /Szacunkowo z ewentualnym podatkiem.*30,99/ : /Estimate including any tax.*30[.,]99/);
  assert.match(gross, pl ? /Rabat.*5,01/ : /Discount.*5[.,]01/);
  assert.match(gross, pl ? /Dostawa.*0,00/ : /Shipping.*0[.,]00/);
  assert.equal(card(nextCharge, 'cancelled'), '');
  assert.match(card(null), pl ? /nieznana/ : /unknown/);
  const claim = schema.parse({ ...estimate, source: 'frozen_claim', amountMinor: 4719, taxMinor: 319,
    amountBasis: 'inclusive', taxStatus: 'fixed' });
  assert.match(card(claim), pl ? /Ustalona kwota odnowienia.*47,19/ : /Fixed renewal amount.*47[.,]19/);
  assert.doesNotMatch(card(claim), /payment|płatność|estimate|szacunkowo/i);
  assert.doesNotMatch(careEffect({ ...baseSub, nextCharge: claim }, 'skip', locale), /47[.,]19/);
  const pending = card(schema.parse({ ...estimate, source: 'frozen_obligation', amountMinor: 4719, taxMinor: 319,
    amountBasis: 'inclusive', taxStatus: 'fixed' }));
  assert.match(pending, pl ? /Oczekująca płatność.*47,19/ : /Pending payment.*47[.,]19/);
  assert.doesNotMatch(pending, /estimate|szacunkowo|44[.,]00/i);
});

for (const locale of configuredLocales) test(`${locale}: address remedies distinguish cycle locks and invalid inputs from payment and offer errors`, () => {
  const expected = {
    en: { lock: /locked.*after processing/u, address: /address/u, saved: /Reload/u, region: /state or region/u, payment: /payment method/u },
    pl: { lock: /zablokowana.*po zakończeniu przetwarzania/u, address: /adres/u, saved: /Wczytaj/u, region: /stan lub region/u, payment: /metodę płatności/u },
  }[locale];
  for (const [op, lock] of [['subscription.address', 'payment_blocked'], ['subscription.savedAddress', 'starter_payment_blocked']] as const) {
    assert.match(addressRemedy(op, lock, locale)!, expected.lock);
    assert.match(addressRemedy(op, 'starter_input_invalid', locale)!, expected.address);
    assert.equal(addressRemedy(op, 'starter_subscription_stale', locale), undefined);
  }
  assert.match(addressRemedy('subscription.savedAddress', 'starter_address_invalid', locale)!, expected.saved);
  assert.match(addressRemedy('subscription.address', 'starter_input_invalid', locale)!, expected.region);
  assert.equal(addressRemedy('subscription.acceptSaveOffer', 'starter_input_invalid', locale), undefined);
  assert.equal(addressRemedy('subscription.command', 'payment_blocked', locale), undefined);
  assert.match(friendlyAccountError('payment_blocked', locale), expected.payment);
});

test('save-offer invalidates on generation drift or non-cancellable status', () => {
  assert.equal(shouldInvalidateSaveOffer('a'.repeat(64), 'a'.repeat(64), 'active'), false);
  assert.equal(shouldInvalidateSaveOffer('a'.repeat(64), 'b'.repeat(64), 'active'), true);
  assert.equal(shouldInvalidateSaveOffer('a'.repeat(64), 'a'.repeat(64), 'cancelled'), true);
});

test('single-flight care write tracker reuses identical idempotency key on uncertain outcome retry', async () => {
  const keys = ['k-1111111111111111', 'k-2222222222222222'];
  const dispatched: { key: string; op: string }[] = [];
  let failNext = true, changes = 0;
  const tracker = createCareWriteTracker(async (op, _input, key) => {
    dispatched.push({ op, key });
    return failNext ? { ok: false, code: 'starter_transport_unavailable', status: 503 } : { ok: true, value: {} };
  }, () => keys.shift(), () => { changes += 1; });
  const first = await tracker.submit('subscription.cancelDirect', { subscriptionRef: 'sub-1' });
  assert.equal(first.ok, true);
  assert.equal(first.ok && first.uncertain, true);
  assert.equal(tracker.has('subscription.cancelDirect'), true);
  const dup = await tracker.submit('subscription.cancelDirect', { subscriptionRef: 'sub-1' });
  assert.equal(dup.ok, false);
  assert.equal('busy' in dup && dup.busy, true);
  failNext = false;
  const retry = await tracker.retry('subscription.cancelDirect');
  assert.equal(retry?.ok, true);
  assert.equal(retry?.ok && retry.uncertain, false);
  assert.deepEqual(dispatched.map(d => d.key), ['k-1111111111111111', 'k-1111111111111111']);
  assert.equal(tracker.has('subscription.cancelDirect'), false);
  assert.equal(changes, 4);
});

test('post-auth destination rejects external or non-account redirects and prioritizes recovery token', () => {
  const locale = Object.values(configurations)[0]!.market.defaultLocale;
  const account = routes.account[locale];
  const cart = routes.cart[locale];
  assert.equal(resolvePostAuthDestination(locale, 'https://evil.example/account', null), account);
  assert.equal(resolvePostAuthDestination(locale, '//evil.example', null), account);
  assert.equal(resolvePostAuthDestination(locale, '/admin', null), account);
  assert.equal(resolvePostAuthDestination(locale, `${account}?sub=s1`, null), `${account}?sub=s1`);
  assert.equal(resolvePostAuthDestination(locale, `${cart}?mode=subscription`, null), `${cart}?mode=subscription`);
  assert.equal(resolvePostAuthDestination(locale, `${account}?sub=s1`, 'A'.repeat(43)), routes.repair[locale]);
  const order = '44444444-4444-4444-8444-444444444444';
  const continuation = safeAccountReturn(locale, '?order=' + order + '&token=drop');
  assert.equal(continuation, account + '?order=' + order);
  assert.equal(resolvePostAuthDestination(locale, continuation, null), continuation);
  assert.equal(safeAccountReturn(locale, '?order=invalid'), account);
  assert.equal(safeAccountReturn(locale, '?sub=s1&other=drop'), `${account}?sub=s1`);
  assert.equal(resolveOrderRecoveryRoute({ orderId: 'o-1', status: 'dunning_retry' }, locale), `${routes.repair[locale]}?orderRef=o-1`);
  assert.equal(resolveOrderRecoveryRoute({ orderId: 'o-2', status: 'paid', paymentStatus: 'settled' }, locale), null);
});

for (const locale of configuredLocales) test(`${locale}: expired-payment resume confirms the same cadence date as the review, even after a missed cycle`, () => {
  const now = Date.parse('2027-01-01T12:00:00Z');
  for (const [next, expected] of [['2027-01-08', '2027-01-08'], ['2026-12-25', '2027-02-19']] as const) {
    const sub = { ...baseSub, status: 'paused', action: { blockedReason: 'payment_expired' },
      nextCycleAt: next + 'T12:00:00Z', cadenceDays: 56 };
    const date = new Date(expected + 'T12:00:00Z').toLocaleDateString(locale, { dateStyle: 'medium' });
    assert.equal(chargeTimingDate(sub, 'resume', 2, locale, now), date);
    assert.ok(careEffect(sub, 'resume', locale, now).includes(date));
    assert.equal(chargeTimingDate(sub, 'reactivate', 2, locale, now),
      new Date('2027-01-03T12:00:00Z').toLocaleDateString(locale, { dateStyle: 'medium' }));
  }
});

test('charge-timing confirmation blocks order_now and reactivate unless explicitly confirmed', async () => {
  assert.equal(requiresChargeTimingConfirmation(baseSub, 'order_now'), true);
  assert.equal(requiresChargeTimingConfirmation({ action: { blockedReason: 'payment_expired' } }, 'resume'), true);
  assert.equal(requiresChargeTimingConfirmation(baseSub, 'pause'), false);
  let calls = 0;
  const blocked = await submitCareCommand(baseSub, 'order_now', { subscriptionRef: 'sub-1', action: 'order_now' }, false,
    async () => { calls += 1; return { ok: true, value: {} }; });
  assert.equal(blocked.ok, false);
  assert.equal(calls, 0);
  const admitted = await submitCareCommand(baseSub, 'order_now', { subscriptionRef: 'sub-1', action: 'order_now' }, true,
    async () => { calls += 1; return { ok: true, value: {} }; });
  assert.equal(admitted.ok, true);
  assert.equal(calls, 1);
});

test('availability, empty optional null mapping, order recovery fallback and buyer copy never expose internal codes', async () => {
  const config = Object.values(configurations)[0]!;
  const locale = config.market.defaultLocale;
  const av = evaluateStarterSubscriptionAction(baseSub, {
    subscriptionId: 'sub-1', status: 'active', nextCycleAt: baseSub.nextCycleAt, editCutoffAt: baseSub.editCutoffAt,
    cadenceDays: config.offer.defaultCadenceDays, templateVersion: 1, recurringTotal: null,
    compositionConstraint: null, offerVersion: 'classic', canEditUpcomingPackage: true, editBlockedReason: null, lines: [],
  }, 'pause', config, '2026-12-10T12:00:00.000Z');
  assert.equal(av.enabled, true);
  assert.deepEqual(normalizeOptionalFields({ recipientName: 'A', line2: '', phone: '1' }, ['recipientName', 'phone']),
    { recipientName: 'A', line2: null, phone: '1' });
  assert.equal(typeof needsUSAddressRegion(config), 'boolean');
  assert.doesNotMatch(friendlyAccountError('starter_save_offer_unavailable', locale), /\bstarter_/u);
  assert.ok(timelineEventLabel('delivery_late', locale).length > 3);
  const out = await startOrderRecovery('ord-1', config.id, routes.completion[locale], () => {},
    async () => ({ ok: true, value: { recoverable: false, fallback: 'fresh_checkout' } }));
  assert.deepEqual(out, { handedOff: false, fallbackRoute: 'builder' });
});

test('a recovery link answered with a review phase sends the buyer to support, never to an authorized retry', async () => {
  const config = Object.values(configurations)[0]!;
  const locale = config.market.defaultLocale;
  const token = 'a'.repeat(43), sent: unknown[] = [];
  const original = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage');
  Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: { getItem: () => token } });
  try {
    const renewal = { orderRef: 'ord-1', subscriptionRef: 'sub-1', failedAttempts: 1, automaticRetryLimit: 4, nextRetryAt: null,
      total: { amountMinor: 200, currency: 'USD' } };
    const recover = (phase?: string) => recoverSubscriptionPayment('authorize', locale, config, async (op, input) => {
      sent.push({ op, input });
      return { ok: true, value: { state: 'authorized_retry', renewal: { ...renewal, ...(phase ? { phase } : {}) } } };
    });
    assert.equal(await recover('review_required'), 'support');
    assert.equal(await recover('processing'), 'authorized_retry');
    assert.deepEqual(sent[0], { op: 'payment.recover', input: { token, action: 'authorize', locale, includeDetails: true } });
  } finally {
    if (original) Object.defineProperty(globalThis, 'sessionStorage', original);
    else Reflect.deleteProperty(globalThis, 'sessionStorage');
  }
});

test('an old payment link says that a newer one was sent, and other refusals keep their text', async t => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage');
  Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: { getItem: () => 'a'.repeat(43), setItem() {}, removeItem() {} } });
  t.after(() => original ? Object.defineProperty(globalThis, 'sessionStorage', original) : Reflect.deleteProperty(globalThis, 'sessionStorage'));
  for (const locale of configuredLocales) {
    const pl = (locale as string) === 'pl';
    for (const [code, state, text] of [
      ['starter_recovery_link_replaced', 'unavailable', pl ? /nowszy link.+najnowszą wiadomość/u : /newer link.+latest message/u],
      ['starter_recovery_unavailable', 'unavailable', pl ? /Poproś obsługę o nowy link/u : /Ask support for a fresh link/u],
      ['customer_session_required', 'login_required', /^$/u],
    ] as const) {
      t.mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify({ ok: false, code }), { status: 400, headers: { 'content-type': 'application/json' } }));
      const view = await readRecoveryView('read', locale);
      assert.equal(view.state, state);
      assert.match(recoveryDetail(view, locale), text);
    }
    const renewal = { orderRef: 'order', subscriptionRef: 'subscription', failedAttempts: 1, automaticRetryLimit: 3, nextRetryAt: null, total: { amountMinor: 100, currency: 'USD' } };
    const card = pl ? /wymień ją i otwórz ten link ponownie/u : /replace it and open this link again/u;
    assert.match(recoveryDetail({ state: 'method_unavailable', renewal }, locale), card);
    assert.match(recoveryDetail({ state: 'method_unavailable', renewal }, locale), pl ? /Anuluj subskrypcję .+ nowe zamówienie z inną kartą/u : /Cancel the subscription .+ new order with another card/u);
    assert.doesNotMatch(recoveryDetail({ state: 'awaiting_confirmation', renewal }, locale), card);
  }
});

test('canRestoreAccountCart blocks groups carts when independentRenewals off, acquisition on, or any group cadence missing (UI-P2-16)', async () => {
  const { canRestoreAccountCart } = await import('../client/account-cart.ts');
  const base = structuredClone(Object.values(configurations)[0]!);
  const [c1, c2] = [14, 28];
  base.offer.purchaseSelectionVersion = 2;
  base.offer.independentRenewals = true;
  base.offer.cadenceDays = [c1, c2];
  base.quote.acquisition.enabled = false;
  const sku = base.offer.products[0]!.sku;
  const sku2 = (base.offer.products[1] ?? base.offer.products[0])!.sku;
  const grouped = {
    schemaVersion: 2 as const, configuration: base.id,
    lines: [
      { lineKey: 'a', sku, quantity: 1, mode: 'subscription' as const },
      { lineKey: 'b', sku: sku2, quantity: 1, mode: 'subscription' as const },
    ],
    subscription: {
      offerVersion: 'classic' as const, cadenceDays: c1,
      groups: [{ cadenceDays: c1, lineKeys: ['a'] }, { cadenceDays: c2, lineKeys: ['b'] }],
    },
  };
  assert.equal(canRestoreAccountCart(base, grouped), true);
  assert.equal(canRestoreAccountCart({ ...base, offer: { ...base.offer, independentRenewals: false } }, grouped), false);
  assert.equal(canRestoreAccountCart({ ...base, quote: { ...base.quote, acquisition: { ...base.quote.acquisition, enabled: true } } }, grouped), false);
  assert.equal(canRestoreAccountCart({ ...base, offer: { ...base.offer, cadenceDays: [c1] } }, grouped), false);
});

test('isSplitShoppingClient covers checkout, cart, builder, catalog, and product prefixes across locales (UI-P2-17)', async () => {
  const { isSplitShoppingClient } = await import('../client/account-cart.ts');
  const market = Object.values(configurations)[0]!.market;
  const shoppingPrefixes = market.locales.flatMap(loc => [
    routes.checkout[loc], routes.cart[loc], routes.builder[loc], routes.catalog[loc], `${routes.catalog[loc]}/coffee-bean`,
  ]);
  for (const prefix of shoppingPrefixes) {
    assert.equal(isSplitShoppingClient([prefix], market), true, prefix);
  }
  const safePrefixes = [undefined, [], ...market.locales.flatMap(loc => [[routes.home[loc]], [routes.account[loc]], [routes.terms[loc]]])] as const;
  for (const prefix of safePrefixes) {
    assert.equal(isSplitShoppingClient(prefix ? [...prefix] : undefined, market), false, String(prefix));
  }
});

type FakeListener = (event: { type: string; target: unknown }) => void;
class FakeNode {
  tagName: string;
  className = '';
  textContent = '';
  disabled = false;
  hidden = false;
  value = '';
  min = '';
  max = '';
  type = '';
  name = '';
  selectedIndex = 0;
  isConnected = true;
  attributes = new Map<string, string>();
  children: FakeNode[] = [];
  listeners = new Map<string, FakeListener[]>();
  constructor(tag: string) { this.tagName = tag.toUpperCase(); }
  setAttribute(k: string, v: string) {
    this.attributes.set(k, v);
    if (k === 'name') this.name = v;
    if (k === 'value') this.value = v;
  }
  getAttribute(k: string) { return this.attributes.get(k) ?? null; }
  removeAttribute(k: string) { this.attributes.delete(k); }
  appendChild(node: FakeNode) { this.children.push(node); return node; }
  append(...nodes: Array<FakeNode | string | null | undefined>) {
    for (const n of nodes) if (n) this.children.push(typeof n === 'string' ? new FakeNode('#text') : n);
  }
  replaceChildren(...nodes: Array<FakeNode | string | null | undefined>) {
    this.children = [];
    for (const n of nodes) if (n) {
      if (typeof n === 'string') { const t = new FakeNode('#text'); t.textContent = n; this.children.push(t); }
      else this.children.push(n);
    }
  }
  addEventListener(type: string, fn: FakeListener) {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }
  removeEventListener(type: string, fn: FakeListener) {
    this.listeners.set(type, (this.listeners.get(type) ?? []).filter(item => item !== fn));
  }
  dispatch(type: string, target: unknown = this) {
    for (const fn of this.listeners.get(type) ?? []) fn({ type, target });
  }
  click() { this.dispatch('click'); }
  setCustomValidity() {}
  reportValidity() { return true; }
  contains() { return false; }
  querySelectorAll() { return []; }
  closest() { return null; }
}

function withDomStub<T>(run: (helpers: {
  findAll: (root: unknown, pred: (node: FakeNode) => boolean) => FakeNode[];
}) => Promise<T> | T): Promise<T> | T {
  const findAll = (node: unknown, pred: (n: FakeNode) => boolean): FakeNode[] => {
    if (!(node instanceof FakeNode)) return [];
    const out: FakeNode[] = pred(node) ? [node] : [];
    for (const child of node.children) out.push(...findAll(child, pred));
    return out;
  };
  const saved = ['Node', 'document', 'window', 'location', 'history', 'fetch'].map(k => [k, Object.getOwnPropertyDescriptor(globalThis, k)] as const);
  const listeners = new Map<string, Array<(e: unknown) => void>>();
  const fakeDoc = {
    documentElement: { lang: 'en' },
    activeElement: null,
    createElement: (tag: string) => new FakeNode(tag),
    createTextNode: (text: string) => { const n = new FakeNode('#text'); n.textContent = text; return n; },
    querySelector: () => null,
  };
  const fakeWin = {
    addEventListener: (t: string, fn: (e: unknown) => void) => { listeners.set(t, [...(listeners.get(t) ?? []), fn]); },
    removeEventListener: (t: string, fn: (e: unknown) => void) => { listeners.set(t, (listeners.get(t) ?? []).filter(f => f !== fn)); },
  };
  Object.defineProperty(globalThis, 'Node', { configurable: true, value: FakeNode });
  Object.defineProperty(globalThis, 'document', { configurable: true, value: fakeDoc });
  Object.defineProperty(globalThis, 'window', { configurable: true, value: fakeWin });
  Object.defineProperty(globalThis, 'location', { configurable: true, value: { pathname: '/cart', search: '', hash: '' } });
  Object.defineProperty(globalThis, 'history', { configurable: true, value: { replaceState() {} } });
  const finish = () => {
    for (const [k, d] of saved) {
      if (d) Object.defineProperty(globalThis, k, d); else Reflect.deleteProperty(globalThis, k);
    }
  };
    try {
      const res = run({ findAll });
      if (res && typeof (res as Promise<unknown>).then === 'function') {
        return (res as Promise<T>).then(async value => {
          await new Promise(r => setTimeout(r, 10));
          return value;
        }).finally(finish);
      }
      finish();
      return res;
    } catch (err) {
      finish();
      throw err;
    }
}

test('productPage validates via validateCheckoutCart, cartPage uses replace navigation, and builderPage deduplicates offer.validate (UI-P2-18 & P3)', async () => {
  await withDomStub(async ({ findAll }) => {
    const { productPage, cartPage, builderPage } = await import('../client/pages/storefront.ts');
    const { copy } = await import('../owned/copy.ts');
    const { fragments } = await import('../owned/fragments.ts');
    const cfg = structuredClone(selectDemoConfiguration());
    const locale = cfg.market.defaultLocale;
    cfg.offer.purchaseSelectionVersion = 2;
    cfg.offer.minUnits = 1;
    cfg.offer.maxUnits = 3;
    cfg.offer.bundleSales = true;
    const sku = cfg.offer.products[0]!.sku;
    const secondProduct = cfg.offer.products[1] ?? cfg.offer.products[0]!;
    cfg.offer.bundleOffers = [{
      code: 'PAIR', title: { en: 'Pair', pl: 'Para' }, permittedPurchaseModes: ['one_time'],
      contents: [{ sku, quantity: 2 }], fixtureTargetMinor: 5000,
    }];
    let cartState: unknown = {
      schemaVersion: 2, configuration: cfg.id,
      lines: [{ lineKey: 'b1', mode: 'one_time', quantity: 1, bundle: { code: 'PAIR' } }],
    };
    const navigations: Array<{ path: string; options: unknown }> = [];
    const fetchCalls: string[] = [];
    Object.defineProperty(globalThis, 'fetch', {
      configurable: true,
      value: async (url: string) => {
        fetchCalls.push(String(url));
        return Response.json({ ok: false, code: 'starter_quote_unavailable' });
      },
    });
    const makeCtx = (routeKey: 'product' | 'cart' | 'builder', slug?: string) => {
      const disposers: Array<() => void> = [];
      return {
        disposers,
        ctx: {
          config: cfg, locale, route: { key: routeKey, locale, ...(slug ? { slug } : {}) },
          query: new URLSearchParams(), fragments, catalogueProducts: cfg.offer.products, catalogueSettled: true,
          t: (k: keyof typeof copy[typeof locale]) => copy[locale][k],
          money: (a: number) => String(a),
          getCart: () => structuredClone(cartState) as never,
          setCart: (next: unknown) => { cartState = next; },
          navigate: (path: string, options?: unknown) => { navigations.push({ path, options }); },
          onDispose: (cb: () => void) => { disposers.push(cb); },
        },
      };
    };

    // UI-P2-18: bundle (2 physical units) + 2 loose units exceeds maxUnits=3 even though line.quantity sum is 3.
    const pdp = makeCtx('product', secondProduct.slug);
    const pdpEl = productPage(pdp.ctx as never);
    const qtyInput = findAll(pdpEl, n => n.tagName === 'INPUT')[0]!;
    qtyInput.value = '2';
    findAll(pdpEl, n => n.tagName === 'BUTTON')[0]!.click();
    assert.ok(findAll(pdpEl, n => n.tagName === 'CODE' && n.children.some(c => c.textContent === 'maximum_units')).length > 0);
    assert.equal((cartState as { lines: unknown[] }).lines.length, 1);

    // The merchant picks codes. Only the selected product and available cards can add a bundle.
    const first = cfg.offer.products[0]!;
    const detail = makeCtx('product', first.slug).ctx;
    const cards = (ctx: typeof detail) => findAll(productPage(ctx as never), n => n.getAttribute('data-bundle-code') !== null);
    const { offerIntro, productCard, checkoutSummary } = fragments;
    const withoutHook = { offerIntro, productCard, checkoutSummary };
    assert.equal(cards({ ...detail, fragments: withoutHook }).length, 0);
    const fixed = cfg.offer.bundleOffers;
    cfg.offer.bundleOffers = [fixed[0]!, { ...fixed[0]!, code: 'SECOND' }];
    const placement = { ...fragments, productBundleCodes: (selected: string) => selected === sku ? ['PAIR', 'PAIR', 'UNKNOWN'] : ['UNKNOWN'] };
    const withOffers = { ...detail, fragments: placement };
    assert.equal(cards({ ...withOffers, catalogueSettled: false }).length, 0);
    assert.equal(cards({ ...withOffers, catalogueProducts: [] }).length, 0);
    const failed = { ...withOffers, catalogueError: 'starter_catalogue_unavailable' };
    assert.equal(cards(failed).length, 0);
    const unknown = { ...fragments, productBundleCodes: () => ['UNKNOWN'] };
    assert.equal(cards({ ...detail, fragments: unknown }).length, 0);
    const prev = cartState;
    cartState = { schemaVersion: 2, configuration: cfg.id, lines: [] };
    const mounted = cards(withOffers);
    assert.equal(mounted.length, 1);
    assert.equal(mounted[0]!.getAttribute('data-bundle-code'), 'PAIR');
    findAll(mounted[0], n => n.tagName === 'BUTTON')[0]!.click();
    assert.deepEqual((cartState as { lines: { bundle: unknown }[] }).lines[0]?.bundle, { code: 'PAIR' });
    cartState = prev;
    cfg.offer.bundleSales = false;
    assert.equal(cards(withOffers).length, 0);
    cfg.offer.bundleSales = true;
    const siblingSku = sku === 'OTHER' ? 'OTHER-2' : 'OTHER';
    const missingSku = sku === 'UNKNOWN' ? 'UNKNOWN-2' : 'UNKNOWN';
    const siblings = [first, { ...first, sku: siblingSku, variantTitle: 'Other' }];
    // Even a hook returning PAIR for every SKU cannot place it on an unrelated sibling.
    const all = { ...fragments, productBundleCodes: () => ['PAIR'] };
    const shared = { ...withOffers, fragments: all, catalogueProducts: siblings };
    assert.equal(cards(shared).length, 0);
    const select = (value: string) => cards({ ...shared, query: new URLSearchParams({ sku: value }) });
    assert.equal(select(siblingSku).length, 0);
    assert.equal(select(missingSku).length, 0);
    assert.equal(select(sku).length, 1);
    cfg.offer.bundleOffers = [{
      ...fixed[0]!, contents: { pricing: 'fixed', groups: [{ quantity: 1, skus: [sku] }] },
    }];
    assert.equal(select(sku).length, 1);
    assert.equal(select(siblingSku).length, 0);
    cfg.offer.bundleOffers = [{
      ...fixed[0]!, contents: { pricing: 'fixed', groups: [{ quantity: 2, skus: [sku, siblingSku] }],
        limits: { [sku]: 1, [siblingSku]: 1 } },
    }];
    const capped = select(sku)[0]!;
    const slots = findAll(capped, n => n.getAttribute('data-bundle-slot') !== null);
    assert.equal(slots.length, 2);
    for (const slot of slots) {
      assert.equal(findAll(slot, n => /max\. 1|maks\. 1/.test(n.textContent)).length, 2);
      slot.value = siblingSku;
    }
    const buy = findAll(capped, n => n.tagName === 'BUTTON')[0]!;
    buy.click();
    assert.equal(cartState, prev);
    const message = findAll(capped, n => n.getAttribute('role') === 'status')[0]!;
    const text = findAll(message, n => n.tagName === '#TEXT').map(node => node.textContent).join('');
    assert.ok(text.includes(siblingSku));
    assert.match(text, /max\. 1.*Choose|maks\. 1.*Wybierz/);
    slots[0]!.value = sku;
    cartState = { schemaVersion: 2, configuration: cfg.id, lines: [] };
    buy.click();
    assert.deepEqual((cartState as { lines: { bundle: unknown }[] }).lines[0]?.bundle,
      { code: 'PAIR', choices: [{ sku, quantity: 1 }, { sku: siblingSku, quantity: 1 }] });
    cartState = prev;
    const siblingCard = { ...fixed[0]!, contents: [{ sku: siblingSku, quantity: 2 }] };
    cfg.offer.bundleOffers = [siblingCard, { ...siblingCard, code: 'SECOND' }];
    const forOther = { ...fragments, productBundleCodes: (selected: string) => selected === siblingSku ? ['SECOND', 'PAIR', 'SECOND'] : [] };
    const other = cards({ ...shared, fragments: forOther, query: new URLSearchParams({ sku: siblingSku }) });
    assert.deepEqual(other.map(card => card.getAttribute('data-bundle-code')), ['PAIR', 'SECOND']);
    cfg.offer.bundleOffers = fixed;

    // P3: cartPage reopen (remove) and demoReset both pass { replace: true }.
    const cartCtx = makeCtx('cart');
    const cartEl = cartPage(cartCtx.ctx as never);
    const removeBtn = findAll(cartEl, n => n.tagName === 'BUTTON' && n.children.some(c => c.textContent === copy[locale].remove))[0]!;
    removeBtn.click();
    const resetBtn = findAll(cartEl, n => n.tagName === 'BUTTON' && n.children.some(c => c.textContent === copy[locale].demoReset))[0]!;
    resetBtn.click();
    for (const d of cartCtx.disposers) d();
    assert.deepEqual(navigations, [
      { path: routes.cart[locale], options: { replace: true } },
      { path: routes.cart[locale], options: { replace: true } },
    ]);

    // The host names the product that it no longer sells as wanted. The general text of the code must not hide it.
    const answering = globalThis.fetch;
    Object.defineProperty(globalThis, 'fetch', { configurable: true, value: async () => Response.json({ ok: false, code: 'purchase_mode_unavailable',
      issues: [{ path: 'cart.lines.0', code: 'product_not_sold', subject: sku, message: 'The sentence of the host' }] }) });
    cartState = { schemaVersion: 1, configuration: cfg.id, mode: 'one_time', cadenceDays: null, lines: [{ sku, quantity: 1 }] };
    const refused = makeCtx('cart');
    const refusedEl = cartPage(refused.ctx as never);
    for (let turn = 0; turn < 20; turn++) await new Promise(resolve => setImmediate(resolve));
    const told = findAll(refusedEl, n => n.textContent.includes('The sentence of the host')).length;
    for (const d of refused.disposers) d();
    assert.ok(told > 0);
    Object.defineProperty(globalThis, 'fetch', { configurable: true, value: answering });

    // P3: builderPage deduplicates identical input + change payloads.
    cartState = {
      schemaVersion: 1, configuration: cfg.id, mode: 'one_time', cadenceDays: null,
      lines: [{ sku, quantity: cfg.offer.minUnits }],
    };
    fetchCalls.length = 0;
    const builderCtx = makeCtx('builder');
    const form = builderPage(builderCtx.ctx as never) as unknown as {
      dispatch: (type: string) => void;
    };
    const initialCalls = fetchCalls.length;
    assert.equal(initialCalls, 1);
    form.dispatch('input');
    form.dispatch('change');
    assert.equal(fetchCalls.length, initialCalls);
    for (const d of builderCtx.disposers) d();
  });
});

test('bundle servicing identifies pre-tax amounts only for exclusive pricing', async () => {
  await withDomStub(async ({ findAll }) => {
    const { appendBundleTaxNotice } = await import('../client/editors/view.ts');
    const config = structuredClone(Object.values(configurations)[0]!);
    const notice = { en: 'tax at each renewal', pl: 'przy każdym odnowieniu' };
    for (const locale of config.market.locales) {
      const card = document.createElement('section');
      config.purchase.taxBasis = 'tax_inclusive';
      appendBundleTaxNotice({ config, locale }, card);
      assert.equal(findAll(card, node => node.tagName === 'P').length, 0);
      config.purchase.taxBasis = 'tax_exclusive';
      appendBundleTaxNotice({ config, locale }, card);
      assert.equal(findAll(card, node => node.tagName === 'P').length, 1);
      assert.equal(findAll(card, node => node.textContent.includes(notice[locale])).length, 1);
    }
  });
});

test('classicEditorPage bundleEditor guards async handlers on dispose and replaces a single error slot (P3)', async () => {
  await withDomStub(async ({ findAll }) => {
    const { classicEditorPage } = await import('../client/pages/classic-editor.ts');
    const { copy } = await import('../owned/copy.ts');
    const { fragments } = await import('../owned/fragments.ts');
    const cfg = structuredClone(Object.values(configurations)[0]!);
    const locale = cfg.market.defaultLocale;
    const skuA = cfg.offer.products[0]!.sku;
    const skuB = cfg.offer.products[1]?.sku ?? `${skuA}-ALT`;
    if (!cfg.offer.products[1]) cfg.offer.products = [...cfg.offer.products, { ...cfg.offer.products[0]!, sku: skuB }];
    cfg.offer.bundleOffers = [{
      code: 'PICK', title: { en: 'Pick', pl: 'Wybierz' }, permittedPurchaseModes: ['subscription'],
      contents: { pricing: 'fixed', groups: [{ quantity: 1, skus: [skuA, skuB] }] },
    }];
    const subId = '11111111-1111-4111-8111-111111111111';
    let resolveCommand!: (res: Response) => void;
    let commandPhase: 'fail' | 'hang' = 'fail';
    Object.defineProperty(globalThis, 'fetch', {
      configurable: true,
      value: async (url: string) => {
        if (String(url).endsWith('account.read')) {
          return Response.json({
            ok: true,
            value: {
              subscriptionEditors: [{
                subscriptionId: subId, status: 'active', cadenceDays: cfg.offer.defaultCadenceDays,
                nextCycleAt: '2030-01-15T00:00:00.000Z', editCutoffAt: '2030-01-12T00:00:00.000Z',
                templateVersion: 1, compositionConstraint: null, offerVersion: 'classic',
                canEditUpcomingPackage: true, editBlockedReason: null,
                recurringTotal: { amountMinor: 5000, currency: cfg.market.currency },
                bundles: [{ lineKey: 'b1', code: 'PICK', quantity: 1, editable: true, choices: [{ sku: skuA, quantity: 1 }],
                  groups: [{ quantity: 1, skus: [skuA, skuB] }], limits: { [skuA]: 1, [skuB]: 1 } }],
                lines: [],
              }],
            },
          });
        }
        if (String(url).endsWith('subscription.preview')) {
          return Response.json({
            ok: true,
            value: { action: 'edit_checkout_bundle', subscriptionId: subId, templateVersion: 1, quoteAcceptance: 'tok-1',
              newTotal: { amountMinor: 5000, currency: cfg.market.currency }, currentTotal: { amountMinor: 5000, currency: cfg.market.currency },
              shipping: { currentMinor: 0, proposedMinor: 0 }, taxMinor: 0, effectiveCycleAt: '2030-01-15T00:00:00.000Z' },
          });
        }
        if (commandPhase === 'hang') {
          return new Promise<Response>(resolve => { resolveCommand = resolve; });
        }
        return Response.json({ ok: false, code: 'subscription_edit_window_closed' });
      },
    });
    const disposers: Array<() => void> = [];
    const navigated: string[] = [];
    const root = classicEditorPage({
      config: cfg, locale, route: { key: 'classicEdit', locale },
      query: new URLSearchParams(`subscription=${subId}`), fragments,
      catalogueProducts: cfg.offer.products, catalogueSettled: true,
      t: (k: keyof typeof copy[typeof locale]) => copy[locale][k], money: (a: number) => String(a),
      getCart: () => ({ schemaVersion: 1, configuration: cfg.id, mode: 'one_time', cadenceDays: null, lines: [] }),
      setCart: () => {}, navigate: (path: string) => { navigated.push(path); },
      onDispose: (cb: () => void) => { disposers.push(cb); },
    } as never);
    await new Promise(r => setTimeout(r, 20));

    const select = findAll(root, n => n.tagName === 'SELECT')[0]!;
    select.value = skuB;
    select.dispatch('change');
    const reviewBtn = findAll(root, n => n.tagName === 'BUTTON')[0]!;
    reviewBtn.click();
    await new Promise(r => setTimeout(r, 20));

    const confirmBtn = findAll(root, n => n.tagName === 'BUTTON').at(-1)!;
    confirmBtn.click();
    await new Promise(r => setTimeout(r, 20));
    assert.equal(findAll(root, n => n.tagName === 'BUTTON').length, 1);
    reviewBtn.click();
    await new Promise(r => setTimeout(r, 20));
    findAll(root, n => n.tagName === 'BUTTON').at(-1)!.click();
    await new Promise(r => setTimeout(r, 20));
    // Single error slot: repeated save failures never stack multiple alerts.
    assert.equal(findAll(root, n => n.getAttribute('role') === 'alert').length, 1);

    // Active guard on dispose prevents navigation after unmount.
    commandPhase = 'hang';
    reviewBtn.click();
    await new Promise(r => setTimeout(r, 20));
    findAll(root, n => n.tagName === 'BUTTON').at(-1)!.click();
    await new Promise(r => setTimeout(r, 10));
    for (const d of disposers) d();
    resolveCommand(Response.json({ ok: true, value: { status: 'applied', subscriptionId: subId, action: 'edit_checkout_bundle', templateVersion: 2 } }));
    await new Promise(r => setTimeout(r, 20));
    assert.deepEqual(navigated, []);
  });
});

test('shopper entrypoints and storefront blocks remain isolated from admin workspace and host modules', async () => {
  const { existsSync, readdirSync, readFileSync } = await import('node:fs');
  const { join, resolve } = await import('node:path');
  const starterRoot = resolve(import.meta.dirname, '..');
  const pagesDir = join(starterRoot, 'client/pages');
  const adminDir = join(starterRoot, 'client/admin');
  const templateBlocksDir = join(starterRoot, 'templates/owned-client/unit/src');
  const repoBlocksDir = resolve(starterRoot, '../storefront-fixture-ui/blocks/src');

  const pageFiles = readdirSync(pagesDir).filter(name => /\.(?:ts|tsx)$/u.test(name));
  assert.ok(pageFiles.length > 0, 'client/pages must contain source files');
  for (const file of pageFiles) {
    const text = readFileSync(join(pagesDir, file), 'utf8');
    assert.doesNotMatch(text, /(?:from|import\s*\()\s*['"][^'"]*(?:owned\/host-mount|(?:\.\.\/)+host\/)/u, `${file} must not import host modules`);
    if (file !== 'operator.ts') {
      assert.doesNotMatch(text, /client\/admin|\.\.\/admin\//u, `shopper page ${file} must not import admin workspace`);
    }
  }
  const blockDirs = [templateBlocksDir, ...(existsSync(repoBlocksDir) ? [repoBlocksDir] : [])];
  for (const dir of blockDirs) {
    const blockFiles = readdirSync(dir).filter(name => /\.(?:ts|tsx)$/u.test(name));
    assert.ok(blockFiles.length > 0, `${dir} must contain storefront block files`);
    for (const file of blockFiles) {
      const text = readFileSync(join(dir, file), 'utf8');
      assert.doesNotMatch(text, /(?:client\/admin|owned\/host-mount|\/host\/)/u, `storefront block ${file} must remain isolated`);
    }
  }
  const adminFiles = readdirSync(adminDir).filter(name => /\.ts$/u.test(name));
  assert.ok(adminFiles.length > 0, 'client/admin must contain source files');
  for (const file of adminFiles) {
    const text = readFileSync(join(adminDir, file), 'utf8');
    assert.doesNotMatch(text, /(?:owned\/host-mount|(?:\.\.\/)+host\/)/u, `admin module ${file} must not import host modules`);
  }
});

test('actWithNewKey surfaces starter_request_aborted on caller AbortSignal and starter_transport_unavailable otherwise', async () => {
  const { actWithNewKey } = await import('../shared/transport.ts');
  const originalFetch = globalThis.fetch;
  try {
    Object.defineProperty(globalThis, 'fetch', {
      configurable: true,
      value: (_url: unknown, init?: RequestInit) => new Promise((_resolve, reject) => {
        const signal = init?.signal;
        if (signal?.aborted) {
          reject(new DOMException('Aborted', 'AbortError'));
          return;
        }
        signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
      }),
    });
    const controller = new AbortController();
    const pending = actWithNewKey('account.read', {}, undefined, controller.signal);
    controller.abort();
    assert.deepEqual(await pending, { ok: false, code: 'starter_request_aborted' });

    Object.defineProperty(globalThis, 'fetch', {
      configurable: true,
      value: async () => { throw new Error('network_down'); },
    });
    assert.deepEqual(await actWithNewKey('account.read', {}), { ok: false, code: 'starter_transport_unavailable' });
  } finally {
    Object.defineProperty(globalThis, 'fetch', { configurable: true, value: originalFetch });
  }
});

for (const locale of configuredLocales) test(`${locale}: hosted setup stays transient, needs confirmation and retries the same request after a lost reply`, async t => {
  const expected = {
    en: { terms: /accepted checkout terms/, unusable: /cannot be used for automatic renewals/, revoked: /revoked/, card: /Card ID card/, retry: /Retry/, success: 'Card replaced.' },
    pl: { terms: /zaakceptowane warunki/, unusable: /nie pozwala na automatyczne odnowienia/, revoked: /wycofan|odwołan/, card: /Identyfikator karty card/, retry: /Ponów/, success: 'Karta została wymieniona.' },
  }[locale];
  const calls: Array<{ phase: string; requestId: string }> = [];
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const input = JSON.parse(String(init.body));
    calls.push(input);
    if (calls.length === 3) throw new Error('lost response');
    return Response.json({ ok: true, value: input.phase === 'start'
      ? { status: 'ready', setupUrl: 'https://collect.example.test/start' }
      : { status: 'replaced' } });
  });
  const sub = { subscriptionId: 'original', cardBinding: { kind: 'individual', methodId: 'card' } } as const;
  let previous: CardChange | undefined, reloads = 0;
  const view = (binding: PortalSubscription['cardBinding'] = sub.cardBinding) =>
    cardReplacement({ ...sub, cardBinding: binding }, locale, previous, value => { previous = value; }, () => reloads++)!;
  assert.equal(view({ kind: 'group' }).run, undefined);
  assert.match(view({ kind: 'group' }).hint, expected.terms);
  assert.equal(view({ kind: 'unavailable' }).run, undefined);
  for (const kind of ['group', 'unavailable'] as const) {
    const blocked = view({ kind, unusable: true });
    assert.match(blocked.hint, expected.unusable);
    assert.doesNotMatch(blocked.hint, expected.revoked);
    assert.equal(blocked.run, undefined);
    assert.doesNotMatch(view({ kind }).hint, expected.unusable);
  }
  const subs = [sub, { subscriptionId: 'other', cardBinding: { kind: 'unavailable', methodId: 'second' } }] as const;
  assert.match(view().hint, expected.card);
  assert.match(savedMethodUsage('card', subs, locale), /original/);
  assert.doesNotMatch(savedMethodUsage('card', subs, locale), /other/);
  assert.match(savedMethodUsage('second', subs, locale), /other/);
  assert.equal(savedMethodUsage('default', subs, locale), '');
  await view().run!();
  assert.ok(view().link);
  view().cancel!.run();
  assert.equal(view().link, undefined);
  assert.equal(calls.length, 1);
  await view().run!();
  assert.equal(view({ kind: 'individual', methodId: 'other' }).link, undefined);
  await view().run!();
  assert.equal(reloads, 0);
  assert.match(view().message!, expected.retry);
  assert.equal(view().cancel, undefined);
  await view().run!();
  assert.equal(reloads, 1);
  assert.equal(view({ kind: 'individual', methodId: 'new' }).message, expected.success);
  assert.deepEqual(calls[2], calls[3]);
  assert.deepEqual(calls.map(c => c.phase), ['start', 'start', 'confirm', 'confirm']);
  assert.notEqual(calls[0]!.requestId, calls[1]!.requestId);
  assert.equal(calls[1]!.requestId, calls[2]!.requestId);
  assert.doesNotMatch(JSON.stringify(calls), /collect.example/);
});

test('the reschedule range names only days whose noon the store accepts', () => {
  const terms = { slideMinDays: 3, slideMaxDays: 60 };
  for (const now of [new Date(2026, 11, 23, 9, 30), new Date(2026, 11, 23, 11, 59), new Date(2026, 11, 23, 18), new Date(2026, 2, 27, 23, 50)]) {
    const { min, max } = rescheduleDays(terms, now.getTime());
    for (const day of [min, max]) {
      const [year, month, date] = day.split('-').map(Number), noon = new Date(year!, month! - 1, date, 12).getTime();
      assert.ok(noon >= now.getTime() + 3 * 86400000 && noon <= now.getTime() + 60 * 86400000, day);
    }
    assert.match(min, /^\d{4}-\d{2}-\d{2}$/);
  }
  assert.deepEqual(rescheduleDays(terms, new Date(2026, 11, 23, 9, 30).getTime()), { min: '2026-12-26', max: '2027-02-20' });
});

test('renewal sale exposes only scoped review facts and never an action to charge again', () => {
  const row = { id: '9e42e116-7b6a-40cf-9160-97cb83375013', obligation_id: 'fcf2eb20-94af-494c-bf37-16616ef7ec12',
    net_fixed: true, observed_at: '2040-01-03T00:00:00Z', failure_code: 'soft_retryable', amount_minor: '1205',
    currency_code: 'USD', provider_ref: 'hidden', address: 'hidden', state: 'review_required', enrolled: true, sale_enabled: true };
  const verification = reviewFor({ ...row, sale_step: 'verify' });
  const disabled = reviewFor({ ...row, sale_enabled: false, sale_step: 'bound' });
  assert.equal(disabled.sale?.action, 'inspect');
  assert.equal(disabled.sale?.actor, 'operator');
  assert.equal(disabled.sale?.nextEligibleAt, null);
  assert.equal(reviewFor({ ...row, lease_exhausted: false, sale_step: 'verify' }).sale?.reason, 'verification_pending');
  assert.equal(verification.sale?.amountMinor, 1205);
  assert.equal(verification.sale?.action, 'verify');
  assert.equal(verification.nextRetryAt, null);
  assert.equal(verification.sale?.revision, reviewFor({ ...row, sale_step: 'verify', observed_at: '2040-01-03T01:00:00Z' }).sale?.revision);
  for (const [extra, expected] of [
    [{ sale_supported: false }, 'unsupported'], [{ enrolled: false }, 'missing_binding'], [{ held: true }, 'evidence_unverified'],
    [{ withdrawn: true }, 'withdrawn'], [{ lease_exhausted: true }, 'verification_failed'], [{ state: 'retry_processing' }, 'payment_unconfirmed'],
    [{ paid_review: true }, 'posting_pending'],
  ] as const) {
    const current = reviewFor({ ...row, ...extra });
    assert.equal(current.sale?.reason, expected);
    assert.equal(current.sale?.actor, 'operator');
    assert.equal(current.sale?.nextEligibleAt, null);
    assert.notEqual(current.sale?.revision, verification.sale?.revision);
    assert.doesNotMatch(JSON.stringify(current), /hidden/);
  }
  const received = reviewFor({ ...row, paid_review: true });
  for (const locale of Object.values(configurations)[0]!.market.locales) {
    const facts = { status: 'active', editCutoffAt: null, nextCharge: null } as const;
    const advice = renewalFacts({ ...facts, review: disabled }, locale).join(' ');
    const lines = renewalFacts({ ...facts, review: received }, locale).join(' ');
    assert.match(advice, String(locale) === 'pl' ? /Nie płać ponownie/ : /Do not pay again/);
    assert.match(lines, String(locale) === 'pl' ? /Płatność przyjęta. Sklep sprawdza podatek/ : /Payment received, tax review pending/);
    for (const message of [lines, advice]) {
      assert.doesNotMatch(message, /new order|another card|new card|next eligible|nowe zamówienie|inną kart|nową kart|najbliższa możliwa próba/i);
    }
  }
  assert.equal(reviewFor({ ...row, net_fixed: false }).sale, undefined);
});
