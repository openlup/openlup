import { referenceCardProvider } from '../host/us-exclusive-tax.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { configurations } from '../owned/store.config.ts';
import { selectDemoConfiguration } from './fixtures/demo-store.ts';
import { configuredLocales } from '../shared/locales.ts';
import { assertConfig } from '../shared/config.ts';
import { createInitialPurchaseActivation, isAcceptedSubscriptionPurchase, retainedQuoteTerms } from '../host/acquisition-predecessors.ts';
import type { Pool } from 'pg';
import type { CreateQuoteResponse } from '@openlup/platform/pricing';

/** A stand-in database: a connection for a transaction answers like the pool. */
const poolOf = (stub: { query: (sql: string, values?: unknown[]) => Promise<unknown> }) =>
  ({ ...stub, async connect() { return { ...stub, release() {}, on() {}, listeners: () => [] }; } }) as unknown as Pool;

for (const original of Object.values(configurations)) {
  test(`${original.id}: validates owned creation inputs independently of identity`, () => {
    const config = structuredClone(original);
    config.id = 'synthetic-creation-owner';
    // The donor's 72-hour literal remains a supported choice for every adopter.
    for (const editWindowHours of [1, 24, 72, 720]) {
      config.subscriptionCreation = { editWindowHours };
      assert.doesNotThrow(() => assertConfig(config));
    }
    for (const editWindowHours of [0, 721, 1.5, NaN, Infinity]) {
      config.subscriptionCreation = { editWindowHours };
      assert.throws(() => assertConfig(config), /starter_subscription_creation_invalid/);
    }
  });
}

for (const editWindowHours of [24, 72]) test(`ordinary and acquisition activation opt in with ${editWindowHours} hours`, async () => {
  const seen: { sql: string; values: unknown[] | undefined }[] = [];
  const db = poolOf({ async query(sql: string, values?: unknown[]) {
    seen.push({ sql, values });
    if (sql.includes('subscription_register_renewal_purchase')) throw new Error('synthetic_registration_unavailable');
    if (sql.includes('SELECT cadence_days')) return { rows: [{ cadence_days: 28 }] };
    if (sql.includes('SELECT i.channel_key')) return { rows: [{ channel_key: 'sandbox', client_id: clientId }] };
    return { rows: [{ response: {} }] };
  } });
  let acquisitionHours: number | undefined;
  const activation = createInitialPurchaseActivation(db, { assertAvailable() {}, async activate(input) {
    acquisitionHours = input.editWindowHours; return 'complete';
  } });
  const input = { orderId: '00000000-0000-4000-8000-000000000001', capturedReference: 'fixture', currency: 'XXX',
    methodFacts: { authorizationRef: 'fixture', unattendedChargeAuthorizedAt: new Date(0).toISOString(), payerAccountRef: null,
      methodRef: 'fixture', methodEvidenceRef: 'fixture' }, stockSourceKey: 'fixture', templateId: 'fixture', editWindowHours };
  const quote = { quote: { context: {}, currency: 'XXX', lines: [] } } as unknown as CreateQuoteResponse;
  await activation.activate({ ...input, acceptedQuote: quote });
  assert.equal(seen.find(call => call.sql.includes('captured_payment_with_edit_window'))?.values?.[3], editWindowHours);
  await activation.activate({ ...input, acceptedQuote: { quote: { context: { acquisitionTerms: {} } } } as unknown as CreateQuoteResponse });
  assert.equal(acquisitionHours, editWindowHours);
});

const orderId = '00000000-0000-4000-8000-000000000001';
const clientId = '00000000-0000-4000-8000-000000000002';
const subscriptionId = '00000000-0000-4000-8000-000000000003';
const at = new Date(0).toISOString();
const disclosure = { disclosureVersion: 'terms-v1', renderedDisclosure: 'Original accepted terms', pricingMode: 'gross_fixed', acceptedAt: at };
function paidInput(promotion: boolean, channel = 'demo-provider') {
  const quoteLine = { sku: 'A', quantity: 1, unitPriceGross: { amountMinor: 100 }, lineSubtotalGross: { amountMinor: 100 }, catalogFacts: { version: 'catalog_facts_v2' } };
  const promo = {
    acquisitionTerms: { sourcePromotionId: 'original', delivery2DiscountBps: 1200 },
    starterRenewalTerms: {
      version: 'native.renewal-terms.v1', minimumPayableMinor: 1, normalCadenceDays: [28],
      linePricing: [{ sku: 'A', quantity: 1, unitAmountMinor: 100, isAddon: false, quoteLine }],
      starterPack: { schemaVersion: '1', starterIntervalDays: 56, basisTemplateVersion: 1,
        delivery2: { discountBps: 1200, basisSubtotalMinor: 100, discountMinor: 12 },
        graduation: { cadenceDays: 28, lines: [{ sku: 'A', qty: 1, sortOrder: 0, isAddon: false, quoteLine }] } },
    },
  };
  return {
    orderId, clientId, capturedReference: 'paid', currency: 'XXX', settlementChannelKey: channel,
    acceptedQuote: { quote: { currency: 'XXX', lines: [quoteLine], subtotalGross: { amountMinor: 100 },
      context: { mode: 'subscription', cadenceDays: 56, termsDisclosure: disclosure, ...(promotion ? promo : {}) },
    } } as unknown as CreateQuoteResponse,
    methodFacts: { authorizationRef: 'verified', unattendedChargeAuthorizedAt: at, payerAccountRef: 'owner',
      methodRef: 'method', methodEvidenceRef: 'evidence' }, stockSourceKey: 'fixture', templateId: 'fixture',
  };
}

test('delayed capture uses the accepted edit window for ordinary and introductory subscriptions', async () => {
  const hours: unknown[] = [];
  const db = poolOf({ async query(sql: string, values?: unknown[]) {
    if (sql.includes('SELECT cadence_days')) return { rows: [{ cadence_days: 56 }] };
    if (sql.includes('SELECT i.channel_key')) return { rows: [{ channel_key: 'sandbox', client_id: clientId }] };
    if (sql.includes('captured_payment_with_edit_window')) hours.push(values?.[3]);
    if (sql.includes('subscription_terms_acceptance_record')) return { rows: [{ row: { clientId, orderId, subscriptionId, ...disclosure } }] };
    if (sql.includes('SELECT sku.id')) return { rows: [] };
    return { rows: [{ response: { subscriptionId } }] };
  } });
  const activation = createInitialPurchaseActivation(db);
  for (const promo of [false, true]) {
    const input = { ...paidInput(promo, 'sandbox'), editWindowHours: 24 };
    Object.assign(input.acceptedQuote.quote.context!, { recurringReview: { editWindowHours: 48 } });
    await activation.activate(input);
    Object.assign(input.acceptedQuote.quote.context!, { recurringReview: {} });
    await assert.rejects(activation.activate(input), /starter_quote_refresh_required/);
  }
  assert.deepEqual(hours, [48, 48]);
});

for (const promo of [true, false]) for (const channel of ['demo-provider', 'sandbox']) {
  test(`paid activation preserves channel and consent before completion: promo=${promo} channel=${channel}`, async () => {
    const seen: string[] = [];
    let evidence: unknown[] | undefined;
    let facts: Record<string, unknown> | undefined;
    const db = poolOf({ async query(sql: string, values?: unknown[]) {
      if (sql.includes('SELECT cadence_days')) return { rows: [{ cadence_days: 56 }] };
      if (sql.includes('SELECT i.channel_key')) return { rows: [{ channel_key: channel, client_id: clientId }] };
      if (sql.includes('subscription_register_renewal_purchase')) {
        facts = JSON.parse(String(values![1]));
        seen.push('register');
      }
      if (sql.includes('subscription_activate_from_captured_payment')) seen.push('activate');
      if (sql.includes('subscription_terms_acceptance_record')) {
        evidence = values;
        seen.push('consent');
        return { rows: [{ row: { clientId, orderId, subscriptionId, ...disclosure } }] };
      }
      if (sql.includes('subscription_complete_renewal_attachment')) seen.push('complete');
      if (sql.includes('SELECT sku.id')) return { rows: [] };
      return { rows: [{ response: { subscriptionId } }] };
    } });
    const result = await createInitialPurchaseActivation(db).activateWithResult(paidInput(promo, channel));
    assert.equal(facts?.settlementChannelKey, channel);
    assert.equal(facts?.methodEvidenceRef, 'evidence');
    assert.equal(facts?.acquisitionRef, promo ? 'original' : null);
    assert.deepEqual(result, { subscriptionId, renewalAttachment: 'complete' });
    assert.deepEqual(evidence, [clientId, orderId, subscriptionId, disclosure.disclosureVersion, disclosure.renderedDisclosure, 'gross_fixed', at]);
    assert.deepEqual(seen, ['register', 'activate', 'consent', 'complete']);
  });
}

test('activation refuses a channel different from the one already settled before recording any fact', async () => {
  const db = poolOf({ async query(sql: string) {
    if (sql.includes('SELECT cadence_days')) return { rows: [{ cadence_days: 56 }] };
    if (sql.includes('SELECT i.channel_key')) return { rows: [{ channel_key: 'demo-provider', client_id: clientId }] };
    assert.fail('must not write facts for a different channel');
  } });
  await assert.rejects(createInitialPurchaseActivation(db).activate(paidInput(true, 'another-provider')),
    /starter_subscription_settlement_mismatch/);
});

test('a provider without unattended payments refuses a fresh subscription before opening the order', async () => {
  const { composePurchaseCapabilities } = await import('../host/purchase-composition.ts');
  const config = selectDemoConfiguration();
  let writes = 0;
  const query = async (sql: string) => {
    if (/pg_advisory|commerce_order_draft_receipts/.test(sql)) return { rows: [] };
    writes++;
    throw new Error('unexpected write');
  };
  const db = { query, async connect() { return { query, release() {} }; } } as unknown as Pool;
  const actions = composePurchaseCapabilities(db, {} as never, undefined, {} as never, {
    paymentRail: { provider: 'demo-provider', adapter: {
      capabilities: { providerKind: 'demo-provider', supportedCurrencies: ['XTS'], unattended: 'unsupported' },
    } } as never,
  });
  for (const sku of [config.offer.products[0]!.sku, 'NEW-GOVERNED-SIZE']) {
    const result = await actions['checkout.create']!({
      locale: config.market.defaultLocale, configuration: config.id, email: 'test@example.invalid', firstName: 'Example', lastName: 'Buyer',
      country: config.market.country, line1: '1 Example Lane', city: 'Example', postalCode: '00000', phone: '00000',
      termsAccepted: true, termsRevision: config.legal.revision, acquisitionCapability: 'subscription-acquisition.v1',
      cart: { schemaVersion: 1, configuration: config.id, mode: 'subscription', cadenceDays: config.offer.defaultCadenceDays,
        lines: [{ sku, quantity: 6 }] },
    }, { config, actor: { customerRef: null, operatorRef: null }, commandKey: 'fixture-no-automatic-payments-' + sku });
    assert.deepEqual(result, { ok: false, code: 'purchase_mode_unavailable' });
  }
  assert.equal(writes, 0);
});

test('an older native installation cannot create a mixed US order with only the inclusive selection routine', async () => {
  const { composePurchaseCapabilities } = await import('../host/purchase-composition.ts');
  const config = structuredClone(selectDemoConfiguration());
  Object.assign(config.market, { country: 'US', currency: 'USD' });
  Object.assign(config.purchase, { taxBasis: 'tax_exclusive', taxExclusive: { mode: 'test', channelKey: 'card_gateway', providerKey: 'card_gateway' } });
  config.offer.purchaseSelectionVersion = 2;
  const calls: string[] = [];
  const db = { async connect() { return { release() {}, async query(sql: string) {
    if (/pg_advisory|commerce_order_draft_receipts/.test(sql)) return { rows: [] };
    calls.push(sql);
    return { rows: [{ installed: sql.includes('commerce_checkout_purchase_selection_v2') }] };
  } }; } } as unknown as Pool;
  const actions = composePurchaseCapabilities(db, {} as never, undefined, {} as never, {
    offlineMixedCard: true, exclusiveTax: { offline: true } as never, keyring: { current: 'x'.repeat(32) },
    paymentRail: { provider: 'card_gateway', mode: 'test', adapter: {
      capabilities: { unattended: 'supported', readback: 'supported' },
    } } as never,
  });
  const result = await actions['checkout.create']!({
    locale: config.market.defaultLocale, configuration: config.id, email: 'test@example.invalid', firstName: 'Example', lastName: 'Buyer',
    country: 'US', subdivisionCode: 'CA', line1: '1 Example Lane', city: 'Example', postalCode: '94105', phone: '00000',
    cart: { ...acceptedMixedPurchase().selection, configuration: config.id },
  }, { config, actor: { customerRef: null, operatorRef: null }, commandKey: 'fixture-old-install' });
  assert.deepEqual(result, { ok: false, code: 'purchase_mode_unavailable' });
  assert.equal(calls.length, 1);
  assert.match(calls[0]!, /commerce_checkout_us_mixed_v1/);
});

test('a marked purchase cannot finish attaching without the correct accepted schedule', async () => {
  const calls: string[] = [];
  const marked = { renewalScheduleRevision: 'schedule', renewalLegalRevision: 'v1' };
  const db = poolOf({ async query(sql: string) {
    if (sql.includes('SELECT cadence_days')) return { rows: [{ cadence_days: 56 }] };
    if (sql.includes('SELECT i.channel_key')) return { rows: [{ channel_key: 'demo-provider', client_id: clientId }] };
    if (sql.includes('subscription_terms_acceptance_record')) calls.push('record');
    if (sql.includes('subscription_complete_renewal_attachment')) calls.push('complete');
    return { rows: [{ response: { subscriptionId } }] };
  } });
  for (const promotion of [true, false]) for (const termsDisclosure of [undefined, disclosure]) {
    const order = paidInput(promotion);
    const context = order.acceptedQuote.quote.context as { termsDisclosure?: unknown };
    Object.assign(context, marked);
    if (!termsDisclosure) delete context.termsDisclosure;
    assert.deepEqual(await createInitialPurchaseActivation(db).activateWithResult(order),
      { subscriptionId, renewalAttachment: 'pending' });
  }
  assert.deepEqual(calls, []);
});

test('reconciliation inspects only this subscription and keeps unrelated legacy purchases eligible', async () => {
  const { ensureStarterRenewalEvidence } = await import('../host/acquisition-predecessors.ts');
  const original = { order_id: orderId, client_id: clientId, subscription_id: subscriptionId, versioned: false, channel_key: 'demo-provider',
    settlement_channel_key: 'demo-provider', disclosure, tax_included: true };
  const saved = [{ orderId, clientId, subscriptionId, ...disclosure }];
  const check = (row: unknown, acceptances: unknown[] = saved) => ensureStarterRenewalEvidence({ async query(sql: string, values: unknown[]) {
    assert.match(sql, /^SELECT /u);
    if (sql.includes('subscription_terms_acceptance_list')) {
      assert.deepEqual(values, [clientId, orderId, null]);
      return { rows: [{ rows: acceptances }] };
    }
    assert.deepEqual(values, [subscriptionId]);
    return { rows: row ? [row] : [] };
  } } as unknown as Pool, subscriptionId);
  const legal = 'a'.repeat(150);
  const versioned = { ...original, versioned: true, schedule: 'schedule', legal };
  assert.equal(await check({ ...versioned, disclosure: null }, []), 'subscription_disclosure_required');
  assert.equal(await check(versioned), 'subscription_disclosure_mismatch');
  const current = { ...disclosure, disclosureVersion: `rosca-arl-v1:schedule:${legal}`.slice(0, 128) };
  assert.equal(await check({ ...versioned, disclosure: current }, [{ ...saved[0], ...current }]), null);
  assert.equal(await check({ ...versioned, legal: 'next', disclosure: current }, [{ ...saved[0], ...current }]),
    'subscription_disclosure_mismatch');
  assert.equal(await check(undefined), null);
  assert.equal(await check(original), null);
  assert.equal(await check({ ...original, disclosure: null }, []), null);
  assert.equal(await check({ ...original, disclosure: null, tax_included: false }, []), 'subscription_disclosure_required');
  assert.equal(await check({ ...original, settlement_channel_key: 'sandbox' }), 'starter_subscription_settlement_mismatch');
  assert.equal(await check(original, []), 'subscription_disclosure_required');
  assert.equal(await check(original, [{ ...saved[0], subscriptionId: '00000000-0000-4000-8000-000000000004' }]), 'subscription_disclosure_mismatch');
  assert.equal(await check({ ...original, disclosure: null, has_evidence: true }, []), 'subscription_disclosure_required');
  for (const invalid of [{ disclosureVersion: 'rosca-arl-v1:' }, { acceptedAt: '2024-01-02' }, { renderedDisclosure: 'a'.repeat(65_537) }]) {
    const malformed = { ...disclosure, disclosureVersion: 'rosca-arl-v1:old', ...invalid };
    assert.equal(await check({ ...original, disclosure: malformed }, []), 'subscription_disclosure_required');
  }
  assert.equal(await check(original, [{ ...saved[0], renderedDisclosure: 'Changed' }]), 'subscription_disclosure_mismatch');
  assert.equal(await check(original, [{ ...saved[0], acceptedAt: new Date(1).toISOString() }]), 'subscription_disclosure_mismatch');
});

function acceptedMixedPurchase() {
  const purchase = paidInput(false);
  const quote = purchase.acceptedQuote.quote;
  const selection = {
    schemaVersion: 2, configuration: 'demo-us',
    lines: [{ lineKey: 'today', sku: 'A', quantity: 1, mode: 'one_time' },
      { lineKey: 'recurring', sku: 'A', quantity: 1, mode: 'subscription' }],
    subscription: { offerVersion: 'classic', cadenceDays: 56 },
  };
  quote.lines.unshift({ ...quote.lines[0]!, unitPriceGross: { amountMinor: 130, currency: 'XXX' },
    lineSubtotalGross: { amountMinor: 130, currency: 'XXX' } });
  quote.subtotalGross.amountMinor = 230;
  quote.shippingGross = { amountMinor: 0, currency: 'XXX' };
  const shippingTerms = { version: 'shipping-threshold.v1', currency: 'XXX', freeThresholdMinor: 200, flatMinor: 30 };
  Object.assign(quote.context!, { purchaseSelection: selection, shippingTerms });
  return { purchase, selection, shippingTerms };
}

test('mixed activation uses only the accepted ordinal and re-evaluates the shipping threshold after a one-time unit leaves', async () => {
  const { purchase, selection, shippingTerms } = acceptedMixedPurchase();
  const registrations: unknown[] = [];
  const db = poolOf({ async query(sql: string, values?: unknown[]) {
    if (sql.includes('SELECT cadence_days')) return { rows: [{ cadence_days: 56 }] };
    if (sql.includes('SELECT i.channel_key')) return { rows: [{ channel_key: purchase.settlementChannelKey, client_id: clientId }] };
    if (sql.includes('subscription_register_renewal_purchase')) registrations.push(JSON.parse(String(values![1])));
    if (sql.includes('subscription_terms_acceptance_record')) return { rows: [{ row: { clientId, orderId, subscriptionId, ...disclosure } }] };
    if (sql.includes('SELECT sku.id')) return { rows: [] };
    return { rows: [{ response: { subscriptionId } }] };
  } });
  assert.equal(isAcceptedSubscriptionPurchase(purchase.acceptedQuote), true);
  for (const freeThresholdMinor of [200, 100]) {
    shippingTerms.freeThresholdMinor = freeThresholdMinor;
    assert.equal(await createInitialPurchaseActivation(db).activate(purchase), 'complete');
    assert.deepEqual(registrations.at(-1), {
      ...purchase.methodFacts, unattendedChargeAuthorizedAt: '1970-01-01T00:00:00.000000Z',
      settlementChannelKey: purchase.settlementChannelKey, stockSourceKey: 'fixture', templateId: 'fixture', cadenceDays: 56, currency: 'XXX',
      shippingAmountMinor: freeThresholdMinor === 200 ? 30 : 0, acquisitionRef: null,
      renewalTerms: { version: 'native.renewal-terms.v1', shippingTerms },
      lines: [{ lineOrdinal: 2, sku: 'A', quantity: 1, unitAmountMinor: 100 }],
    });
  }
  const promo = paidInput(true);
  Object.assign(promo.acceptedQuote.quote.context!, { purchaseSelection: selection });
  promo.acceptedQuote.quote.lines = purchase.acceptedQuote.quote.lines;
  assert.throws(() => retainedQuoteTerms(promo.acceptedQuote), /starter_quote_refresh_required/);
});

for (const [marker, channel] of [['offline_card', 'card_gateway'], [referenceCardProvider, referenceCardProvider]] as const)
test(`${marker} activation retains only the recurring net price and rejects another settlement channel`, async () => {
  const { purchase, shippingTerms } = acceptedMixedPurchase();
  purchase.settlementChannelKey = channel;
  const quote = purchase.acceptedQuote.quote;
  const terms = { ...disclosure, pricingMode: 'net_fixed' };
  Object.assign(quote, { taxIncluded: false });
  Object.assign(quote.context!, { paymentChannel: marker, termsDisclosure: terms });
  let registered;
  const db = poolOf({ async query(sql: string, values?: unknown[]) {
    if (sql.includes('SELECT cadence_days')) return { rows: [{ cadence_days: 56 }] };
    if (sql.includes('SELECT i.channel_key')) return { rows: [{ channel_key: purchase.settlementChannelKey, client_id: clientId }] };
    if (sql.includes('subscription_register_renewal_purchase')) registered = JSON.parse(String(values![1]));
    if (sql.includes('subscription_terms_acceptance_record')) return { rows: [{ row: { clientId, orderId, subscriptionId, ...terms } }] };
    if (sql.includes('SELECT sku.id')) return { rows: [] };
    return { rows: [{ response: { subscriptionId } }] };
  } });
  assert.equal(await createInitialPurchaseActivation(db).activate(purchase), 'complete');
  assert.deepEqual(registered, {
    ...purchase.methodFacts, unattendedChargeAuthorizedAt: '1970-01-01T00:00:00.000000Z',
    settlementChannelKey: channel, stockSourceKey: 'fixture', templateId: 'fixture', cadenceDays: 56, currency: 'XXX',
    shippingAmountMinor: 30, acquisitionRef: null,
    renewalTerms: { version: 'native.renewal-terms.v1', shippingTerms, pricingMode: 'net_fixed',
      linePricing: [{ sku: 'A', quantity: 1, unitAmountMinor: 100, isAddon: false, quoteLine: quote.lines[1] }] },
    lines: [{ lineOrdinal: 2, sku: 'A', quantity: 1, unitAmountMinor: 100 }],
  });
  purchase.settlementChannelKey = 'sandbox';
  await assert.rejects(createInitialPurchaseActivation(db).activate(purchase), /starter_subscription_settlement_mismatch/);
});

test('both webhook detection and paid activation refuse inconsistent v2 snapshots before writing', async () => {
  const db = poolOf({ async query() { assert.fail('invalid selection must fail before persistence'); } });
  for (const mismatch of ['cadence', 'quantity', 'lineKey', 'mode', 'version']) {
    const { purchase, selection } = acceptedMixedPurchase();
    if (mismatch === 'cadence') selection.subscription.cadenceDays = 28;
    if (mismatch === 'quantity') selection.lines[0]!.quantity = 2;
    if (mismatch === 'lineKey') selection.lines[0]!.lineKey = selection.lines[1]!.lineKey;
    if (mismatch === 'mode') purchase.acceptedQuote.quote.context!.mode = 'one_time';
    if (mismatch === 'version') selection.schemaVersion = 3;
    assert.throws(() => isAcceptedSubscriptionPurchase(purchase.acceptedQuote), /starter_quote_refresh_required/);
    await assert.rejects(createInitialPurchaseActivation(db).activate(purchase), /starter_quote_refresh_required/);
  }
});

const labels = {
  en: { once: 'This order only', recurring: 'Every delivery' },
  pl: { once: 'Tylko w tym zamówieniu', recurring: 'W każdej paczce' },
};

test('receipts show the two roles of a repeated SKU in the purchase order, leaving legacy details unchanged', async () => {
  const { purchaseSummary } = await import('../shared/checkout-browser.ts');
  const { selection } = acceptedMixedPurchase();
  const details = { orderRef: orderId, status: 'paid' };
  for (const locale of configuredLocales) {
    const { once, recurring } = labels[locale];
    assert.deepEqual(purchaseSummary(details, locale), { details, lines: [] });
    assert.deepEqual(purchaseSummary({ ...details, purchaseLines: selection.lines }, locale), {
      details, lines: [{ key: 'today', text: '1 × A — ' + once }, { key: 'recurring', text: '1 × A — ' + recurring }],
    });
  }
});

test('operator detail reads both modes of A and the one-time B from the original paid selection only', async () => {
  const { operatorPurchaseDetail } = await import('../host/native-composition.ts');
  const { orderResult } = await import('../shared/operator-operation-schemas.ts');
  const { OMS_CONTROL_PLANE_VERSION, omsControlPlaneActions } = await import('@openlup/platform/commerce');
  const { purchaseSummary } = await import('../shared/checkout-browser.ts');
  const { selection } = acceptedMixedPurchase();
  selection.lines.push({ lineKey: 'extra', sku: 'B', quantity: 1, mode: 'one_time' });
  const detail = { contractVersion: OMS_CONTROL_PLANE_VERSION, holds: [], operations: [],
    order: { orderId, status: 'paid', sourceKind: 'native', sourceOrderRef: null, money: null, shipmentStatus: null,
      activeHoldCount: 0, activeHoldReasons: [], actions: omsControlPlaneActions('paid', 0), createdAt: at, updatedAt: at } } as const;
  const original = orderResult.parse(detail);
  let reads = 0;
  const pool = { async query(query: string, values: unknown[]) {
    assert.match(query, /payment_order_refunds\(/);
    assert.doesNotMatch(query, /payment_order_refund_balance/);
    assert.deepEqual(values, [orderId]);
    return { rows: [{ id: 'pending', quote: ++reads === 1 ? {
      context: { purchaseSelection: selection, get bundleAllocations() { throw new Error('summary read bundle allocations'); } },
      lines: selection.lines,
    } : null }] };
  } } as unknown as Pool;
  const shown = orderResult.parse(await operatorPurchaseDetail(pool, original));
  assert.deepEqual(shown, { ...detail, purchaseLines: selection.lines });
  for (const locale of configuredLocales) {
    const { once, recurring } = labels[locale];
    assert.deepEqual(purchaseSummary(shown, locale).lines.map(line => line.text),
      ['1 × A — ' + once, '1 × A — ' + recurring, '1 × B — ' + once]);
  }
  assert.deepEqual(await operatorPurchaseDetail(pool, original), detail);
  const unpaid = orderResult.parse({ ...detail, order: { ...detail.order, status: 'pending_payment' } });
  assert.equal(await operatorPurchaseDetail(pool, unpaid), unpaid);
  assert.equal(reads, 2);
});

test('paid receipts keep each accepted interval even for repeated physical SKUs', async () => {
  const { paidOrderState } = await import('../host/acquisition-predecessors.ts');
  const { purchaseLines } = await import('../shared/account-operation-schemas.ts');
  const { purchaseSummary } = await import('../shared/checkout-browser.ts');
  const { selection } = acceptedMixedPurchase();
  selection.subscription.cadenceDays = 28;
  selection.lines.push({ ...selection.lines[1]!, lineKey: 'component' });
  const renewalGroups = [{ cadenceDays: 28, lineKeys: ['component'] }, { cadenceDays: 56, lineKeys: ['recurring'] }];
  const quote = { context: { purchaseSelection: selection, renewalGroups }, lines: selection.lines };
  const db = poolOf({ async query(sql: string) {
    if (sql.includes('invoicing_duty_readback')) return { rows: [{ response: { orderId, duties: [], captureFaults: [] } }] };
    if (sql.includes('customer_billing_buyer_read')) return { rows: [{ value: null }] };
    if (sql.includes('accounting_documents')) return { rows: [] };
    if (sql.includes('commerce_order_items')) return { rows: quote.lines.map((_, i) => ({ quantity: 1, line_ordinal: i + 1, line_amount_minor: 100 })) };
    if (sql.includes('commerce_orders')) return { rows: [{ quote, principal_id: null, client_id: clientId, email: 'buyer@example.test',
      contact_id: orderId, erased: false, currency_code: 'USD', total_amount_minor: 300, tax_minor: 0, shipping_minor: 0, metadata: { orderDraftSnapshot: quote } }] };
    return { rows: [] };
  } });
  const receipt = await paidOrderState(db, orderId);
  assert.deepEqual(purchaseLines.parse(receipt.purchaseLines), [
    selection.lines[0], { ...selection.lines[1], cadenceDays: 56 }, { ...selection.lines[2], cadenceDays: 28 },
  ]);
  const expected = {
    en: ['1 × A — This order only', '1 × A — Every 56 days', '1 × A — Every 28 days'],
    pl: ['1 × A — Tylko w tym zamówieniu', '1 × A — Co 56 dni', '1 × A — Co 28 dni'],
  };
  for (const locale of configuredLocales) {
    assert.deepEqual(purchaseSummary(receipt, locale).lines.map(line => line.text), expected[locale]);
  }

  const { readOperatorInvoiceSummary } = await import('../host/e4-invoice-summary.ts');
  const { invoiceResult } = await import('../shared/operator-operation-schemas.ts');
  const invoice = await readOperatorInvoiceSummary(db, orderId);
  assert.equal(invoice.kind, 'found');
  assert.deepEqual(invoiceResult.parse(invoice.summary).purchaseLines, receipt.purchaseLines);

  const { createPaidMailHost } = await import('../host/paid-mail.ts');
  const { COMMERCE_ORDER_PAID_EMAIL_EVENT_TYPE: eventType } = await import('@openlup/platform/commerce');
  const config = selectDemoConfiguration();
  let body = '';
  const mail = createPaidMailHost({ executor: db, config, capture: {
    async read() { return null; }, async writeOnce(_key, value) { body = (value as { body: string }).body; },
  } });
  const result = await mail.registry.get(eventType)!.handle({
    id: subscriptionId, aggregate_type: 'commerce_order', aggregate_id: orderId, event_type: eventType,
    idempotency_key: 'order_paid_email:' + orderId, payload: { orderUuid: orderId, orderId: 'order_' + orderId, mode: 'subscription_cycle' },
    metadata: {}, status: 'pending', attempts: 0, error: null, available_at: at, processed_at: null, created_at: at,
  }, new AbortController().signal);
  assert.equal(result.kind, 'processed');
  for (const line of purchaseSummary(receipt, config.renewal.notices.locale).lines) assert.ok(body.includes(line.text.slice(4)), body);
});

test('upcoming reminder uses local cutoff across daylight saving and separates an estimate from prior payment', async () => {
  const { describeUpcoming } = await import('../host/lifecycle-notices.ts');
  const original = selectDemoConfiguration();
  const config = { ...original, market: { ...original.market, timezone: 'America/New_York' } };
  const charge = { amountMinor: 12345, currency: 'USD', shippingMinor: 425, discountMinor: 0,
    previousMinor: 11795, previousDiscount: 550, taxPending: true, cadenceDays: 28, editWindowHours: 24,
    items: [{ sku: 'REFILL', quantity: 2 }] };
  const payload = { renewalAt: '2027-03-14T16:00:00Z', phaseFactsAllowed: true, upcomingCharge: charge };
  const locale = config.renewal.notices.locale;
  const text = describeUpcoming(payload, locale, config).join('\n');
  const fmt = new Intl.DateTimeFormat(locale, { timeZone: config.market.timezone, dateStyle: 'long', timeStyle: 'short' });
  assert.ok(text.includes(fmt.format(new Date('2027-03-14T16:00:00Z'))));
  assert.ok(text.includes(fmt.format(new Date('2027-03-13T16:00:00Z'))));
  const staged = { ...charge, regularAmountMinor: 15678 };
  const { renewalFacts } = await import('../shared/account-client.ts');
  for (const language of configuredLocales) {
    const reminder = describeUpcoming({ ...payload, upcomingCharge: staged }, language, config);
    const card = renewalFacts({ status: 'active', editCutoffAt: null, nextCharge: {
      ...staged, chargeAt: payload.renewalAt, source: 'retained_terms',
    } }, language);
    for (const rows of [card, reminder]) {
      assert.match(rows.join(' '), /123[.,]45/);
      assert.match(rows.join(' '), /156[.,]78/);
    }
  }
  for (const taxStatus of ['included', 'pending'] as const) {
    const regular = renewalFacts({ status: 'active', editCutoffAt: null, nextCharge: {
      ...staged, taxStatus, chargeAt: payload.renewalAt, source: 'retained_terms',
    } }, configuredLocales[0]!).join(' ');
    assert.match(regular, taxStatus === 'included' ? /Regular estimate including any tax|regularna kwota z ewentualnym podatkiem/
      : /Regular estimate before additional tax|regularna kwota przed dodatkowym podatkiem/);
  }
  assert.match(text, /123[.,]45/);
  assert.match(text, /117[.,]95/);
  assert.match(text, /4[.,]25/);
  assert.match(text, /Estimate before tax|Szacunek przed podatkiem/);
  assert.match(text, /previous discount|Poprzedni rabat/);
  assert.match(text, /REFILL × 2/);
  assert.doesNotMatch(text, /12345|11795|T16:00:00Z/);
  assert.throws(() => describeUpcoming({ ...payload, phaseFactsAllowed: false }, locale, config));
  assert.throws(() => describeUpcoming({ ...payload, renewalAt: 'invalid' }, locale, config));
});
