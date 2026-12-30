import { isOfferQuoteView } from '../client/live-quote.ts';
import { dispatchAction, pendingBindings } from '../host/bindings.ts';
import { composeCatalogueStorefront } from '../host/catalogue-storefront.ts';
import { test } from 'node:test';
import { once } from 'node:events';
import { createApplication } from '../host/server.ts';
import assert from 'node:assert/strict';
import type { Pool } from 'pg';
import { ACQUISITION_TERMS_CAPABILITY, selectAcquisitionTerms, digestSubscriptionPricePolicy, AcquisitionTermsError, CommerceQuoteError, CommerceQuoteCatalogReadError, type CreateQuoteResponse } from '@openlup/platform/pricing';
import { createFixtureBindings, storefrontFixtureStates } from '@openlup/platform/storefront/testing';
import { createPromotionQuoteAcceptance } from '@openlup/platform/promotions';
import type { PromotionRow } from '@openlup/core/promo';
import { createHash, randomUUID } from 'node:crypto';
import { canonicalCatalogDraftJson, type NeutralSkuEnvelopeV1 } from '@openlup/platform/catalog';
import { documentDigest, editorDocuments, verifySizedProductDocument, type MixedProductRead } from '../host/editor-catalogue.ts';
import { configurations } from '../owned/store.config.ts';
import { demoConfigurations, selectDemoConfiguration } from './fixtures/demo-store.ts';
import { createAcquisitionFinancialPolicy } from '../owned/acquisition-policy.ts';
import { offerCapabilities } from '../host/offer-capabilities.ts';
import { demoBundlePromotion } from '../shared/quote-config.ts';
import { composePurchaseCapabilities } from '../host/purchase-composition.ts';
import { fixtureActions } from '../host/fixture-actions.ts';
import { fixtureQuote } from '../host/fixture-quote.ts';
import { editorQuotePorts } from '../host/editor-ports.ts';
import { createNativeQuoteService, quoteDocumentVerifier, quoteFailure } from '../host/quote-composition.ts';
import { quoteRefusalCopy, isQuoteRefusalCode } from '../owned/quote-copy.ts';
import { createAcquisitionRenewalBinding, type AcquisitionPredecessors } from '../host/acquisition-predecessors.ts';
import { checkQuoteResponseParity } from '../shared/selection-entry.ts';
import { emptyCart, isRecord, validateCart } from '../shared/offer.ts';
import { assertConfig } from '../shared/config.ts';
import { routes } from '../shared/routes.ts';
import { isPolish } from '../shared/locales.ts';
import { createCheckoutReview } from '../shared/checkout-review.ts';
import { checkoutQuoteReview, managedOperations } from '../shared/operation-types.ts';
import { range } from '../shared/policy.ts';
import { admitsLine } from '../shared/subscription-offer.ts';

const original = selectDemoConfiguration();
// The native PostgreSQL tests check the privacy delay. These fixtures assert outcomes and effects.
const config = { ...original, purchase: { ...original.purchase, responseFloorMs: 0 } };
const cart = { schemaVersion: 1, configuration: config.id, mode: 'subscription', cadenceDays: config.offer.defaultCadenceDays,
  lines: [{ sku: config.offer.products[0]!.sku, quantity: 1 }] };
const context = { config, actor: { customerRef: null, operatorRef: null }, commandKey: 'fictional-command-0001' };
const payload = { cart, configuration: config.id, country: config.market.country, locale: config.market.defaultLocale,
  termsAccepted: true, termsRevision: config.legal.revision, email: 'buyer@example.test', firstName: 'Example',
  lastName: 'Buyer', phone: '00000', line1: '1 Example Lane', postalCode: '00000', city: 'Example' };
const unavailable: AcquisitionPredecessors = {
  eligibility() { throw new Error('eligibility must not run'); }, checkout() { throw new Error('draft must not run'); },
};

// These databases keep the same time as the test clock unless a test sets another one.
const databaseClock = (sql: string, at = new Date().toISOString()) =>
  sql.includes('AS as_of') ? { rows: [{ as_of: at }] } : undefined;

test('quote failures preserve exact public reasons without exposing arbitrary details', () => {
  for (const reason of ['base_price_not_found', 'subscription_price_policy_not_effective', 'active_price_list_ambiguous']) {
    assert.equal(quoteFailure(new CommerceQuoteError('PRICE_NOT_CONFIGURED', 'private query', { reason, sql: 'private SQL' })), reason);
    assert.ok(isQuoteRefusalCode(reason));
    for (const locale of config.market.locales) assert.ok(quoteRefusalCopy[locale][reason as keyof typeof quoteRefusalCopy[typeof locale]].length > 20);
  }
  for (const error of [new Error('starter_private_query: secret'), new Error('base_price_private_payload'), new Error('catalog_private_payload'),
    new CommerceQuoteError('PRICE_NOT_CONFIGURED', 'private query', { reason: 'unknown: secret' }),
    new CommerceQuoteError('PRICING_INVARIANT_VIOLATION', 'private query', { reason: 'base_price_not_found' }),
    { code: 'PRICE_NOT_CONFIGURED', details: { reason: 'base_price_not_found' } }]) {
    assert.equal(quoteFailure(error), 'starter_quote_unavailable');
  }
  for (const code of ['host_binding_required', 'purchase_mode_unavailable', 'cadence_unavailable', 'starter_quote_refresh_required',
    'catalog_authority_unavailable', 'starter_acquisition_eligibility_binding_required', 'starter_acquisition_admission_binding_required']) {
    assert.equal(quoteFailure(new Error(code)), code);
  }
  assert.equal(isQuoteRefusalCode('toString'), false);
});

test('mixed-store preview preserves one-time quotes and explains the missing subscription binding', async () => {
  for (const config of [...Object.values(demoConfigurations), ...Object.values(configurations)]) {
    const { classic } = config.subscriptionOffers;
    const units = Math.max(config.offer.minUnits, classic.checkoutMinimumBaseUnits ?? classic.minimumBaseUnits);
    const product = config.offer.products.find(item => item.permittedPurchaseModes.includes('one_time'));
    const recurring = config.offer.products.find(item => item.permittedPurchaseModes.includes('subscription')
      && admitsLine(classic, item.sku, config.offer.defaultCadenceDays, units));
    // An owner can sell in one mode only; the demo stores sell in both.
    if (!product || !recurring) continue;
    const selected = { ...cart,configuration: config.id,cadenceDays: config.offer.defaultCadenceDays,
      lines: [{ sku: recurring.sku,quantity: units }] };
    const once = { ...selected, mode: 'one_time', cadenceDays: null, lines: [{ sku: product.sku, quantity: config.offer.minUnits }] };
    const oneTime = await dispatchAction(pendingBindings(), 'offer.validate', { cart: once }, { ...context, config });
    const missing = offerCapabilities(config, { cart: once, payment: 'missing' });
    assert.equal(missing.quote.eligibility, 'eligible');
    assert.equal(missing.purchase.missingBinding, 'paymentChannel');
    assert.equal(missing.purchase.eligibility, 'blocked');
    assert.ok(oneTime.ok); assert.ok(isOfferQuoteView(oneTime.value));
    assert.deepEqual(await dispatchAction(pendingBindings(), 'checkout.create',
      { ...payload, cart: once, configuration: config.id, termsRevision: config.legal.revision },
      { ...context, config }), { ok: false, code: 'host_binding_required' });
    assert.equal(oneTime.value.lines[0]!.unitMinor, product.unitPrice.amountMinor);
    assert.deepEqual(await dispatchAction(pendingBindings(), 'offer.validate',
      { cart: selected,acquisitionCapability: ACQUISITION_TERMS_CAPABILITY }, { ...context,config }), { ok: false,code: 'host_binding_required' });
  }
});

for (const capability of [undefined, 'wrong-protocol']) {
  test(`unsupported acquisition caller refuses quote and checkout before effects: ${capability}`, async () => {
    let effects = 0;
    const query = async (sql: string) => {
      if (/pg_advisory|commerce_order_draft_receipts/.test(sql)) return { rows: [] };
      effects++;
      throw new Error('no effect expected');
    };
    const db = { query, async connect() { return { query, release() {} }; } } as unknown as Pool;
    const quotes = createNativeQuoteService(db, unavailable);
    const input = { ...payload, ...(capability ? { acquisitionCapability: capability } : {}) };
    const predicted = offerCapabilities(config, { cart, acquisitionCapability: capability, payment: 'provider' });
    assert.equal(predicted.quote.reason, 'acquisition_terms_capability_required');
    assert.equal(predicted.purchase.eligibility, 'blocked');
    await assert.rejects(quotes.quote(input,context), (error: unknown) => error instanceof AcquisitionTermsError
      && error.reason === 'acquisition_terms_capability_required');
    const contacts = { ensureContactClient: async () => { effects++; throw new Error('contact must not run'); } };
    const actions = composePurchaseCapabilities(db, contacts as never, undefined, {} as never, { predecessors: unavailable });
    assert.deepEqual(await actions['checkout.create']!(input,context), { ok: false, code: 'acquisition_terms_capability_required' });
    assert.equal(effects,0);
    assert.deepEqual(await dispatchAction(pendingBindings(),'offer.validate',input,context), { ok: false,code: 'acquisition_terms_capability_required' });
    assert.deepEqual(await dispatchAction(pendingBindings(),'checkout.create',input,context), { ok: false,code: 'acquisition_terms_capability_required' });
    const state = storefrontFixtureStates.find(item => item.id === 'checkout.consent_required')!;
    const script = createFixtureBindings({ state: state.id, clock: { now: () => state.clock }, identifierSeed: state.seed });
    const fixture = fixtureActions(script, context.commandKey, config, state.clock, false);
    assert.deepEqual(await dispatchAction(fixture.bindings, 'checkout.create', input, context),
      { ok: false, code: 'acquisition_terms_capability_required' });
  });
}

test('cart validation is separate from prices and rejects unknown products without a quote', () => {
  const selected = validateCart(config,cart);
  assert.ok(selected.ok); assert.equal(Object.hasOwn(selected,'quote'),false);
  assert.equal(validateCart(config,{ ...cart,lines: [{ sku: 'UNKNOWN',quantity: 1 }] }).ok,false);
});

test('retained-terms binding refuses incomplete accepted quotes before native writes', async () => {
  let writes = 0;
  const binding = createAcquisitionRenewalBinding({ query: async () => { writes++; } } as unknown as Pool);
  assert.throws(() => binding.assertAvailable(),/starter_quote_refresh_required/);
  await assert.rejects(binding.activate({} as never),/starter_quote_refresh_required/);
  assert.equal(writes,0);
});

function row(): PromotionRow {
  return { id: 'fictional-acquisition', status: 'active', name: 'First subscription offer', code: null,
    trigger_type: 'automatic', discount_type: 'percentage', discount_value: 24, applies_to_kind: 'order_total',
    applies_to_payload: { cart_mode: 'subscription',acquisitionTerms: { schemaVersion: ACQUISITION_TERMS_CAPABILITY,
      revision: 'fictional-v1', delivery2DiscountBps: 1200 } }, stacking_rule: 'exclusive',eligibility: { first_subscription_purchase: true },
    region_availability: ['ZZ'],valid_from: '2000-01-01T00:00:00.000Z',valid_to: null,
    redemption_limit_global: null,redemption_limit_per_customer: 1,
    ...{ promotion_engine_version: 'promotion-engine.v2',benefit_lane: 'product',benefit_kind: 'target_percentage',
      benefit_value_bps: 2400,benefit_value_minor: null,v2_mirror_of: null } };
}

test('configured standalone policy refuses damaged metadata, overlaps and ineffective history', () => {
  const policy = createAcquisitionFinancialPolicy(); const offer = row(); const at = '2026-01-01T00:00:00.000Z';
  const selected = selectAcquisitionTerms([offer],at,'ZZ',policy)!;
  assert.equal(selected.kind,'v2_standalone'); assert.equal(selected.terms.delivery2DiscountBps,1200);
  const corrupt = structuredClone(offer); corrupt.applies_to_payload.acquisitionTerms = {};
  assert.throws(() => selectAcquisitionTerms([corrupt],at,'ZZ',policy),/acquisition_terms_invalid/);
  assert.throws(() => selectAcquisitionTerms([offer,{ ...offer,id: 'other' }],at,'ZZ',policy),/acquisition_terms_ambiguous/);
  assert.throws(() => selectAcquisitionTerms([{ ...offer,valid_from: '2999-01-01T00:00:00.000Z' }],at,'ZZ',policy),/acquisition_terms_not_effective/);
});

test('acceptance binds request, current money, policy, second promise and delivery terms at equal totals', () => {
  const helper = createPromotionQuoteAcceptance<{ promoCodes: string[]; cart: unknown; pricingPolicy: string }>({ projectRequest: value => value });
  const terms = selectAcquisitionTerms([row()],'2026-01-01T00:00:00.000Z','ZZ',createAcquisitionFinancialPolicy())!.terms;
  const money = { amountMinor: 760,currency: 'XTS' };
  const quote = { currency: 'XTS',taxIncluded: true as const,lines: [],discounts: [],subtotalGross: money,
    discountTotalGross: { ...money,amountMinor: 0 },totalGross: money,netTotal: money,taxTotal: { ...money,amountMinor: 0 },
    context: { mode: 'subscription' as const,promoCodes: [],pricingPolicy: { offerPolicyVersion: 'commerce.offer-policy.v2',promotionEngineVersion: 'promotion-engine.v2' } } };
  const keyring = { current: 'fixture-only-acceptance-key-00000000000000' };
  const request = { promoCodes: [],cart,pricingPolicy: 'commerce.offer-policy.v2' };
  const shippingTerms = { version: 'shipping-threshold.v1' as const,currency: 'XTS',flatMinor: 0,freeThresholdMinor: 0 };
  const input = { request,quote,acquisitionTerms: terms,shippingTerms,keyring,now: new Date('2026-01-01T00:00:00.000Z') };
  const token = helper.issuePromotionQuoteAcceptance(input)!;
  const accepted = { ...input,token,expectedTotal: money };
  assert.equal(helper.verifyPromotionQuoteAcceptance(accepted),true);
  assert.equal(helper.verifyPromotionQuoteAcceptance({ ...accepted,acquisitionTerms: { ...terms,delivery2DiscountBps: 1300 } }),false);
  assert.equal(helper.verifyPromotionQuoteAcceptance({ ...accepted,shippingTerms: { ...shippingTerms,freeThresholdMinor: 1 } }),false);
  assert.equal(helper.verifyPromotionQuoteAcceptance({ ...accepted,request: { ...request,cart: { ...cart,cadenceDays: 14 } } }),false);
  assert.equal(helper.verifyPromotionQuoteAcceptance({ ...accepted,quote: { ...quote,totalGross: { ...money,amountMinor: 759 } } }),false);
  assert.equal(helper.verifyPromotionQuoteAcceptance({ ...accepted,request: { ...request,pricingPolicy: 'commerce.offer-policy.v1' } }),false);
});


test('damaged quote projections withhold amounts rather than displaying zero or free shipping', () => {
  const view = { lines: [{ sku: 'EXAMPLE',quantity: 1,baseUnitMinor: 1000,unitMinor: 950,lineMinor: 950 }],
    subtotalMinor: 950,discountMinor: 190,modeDiscountMinor: 50,shippingMinor: 0,totalMinor: 760,
    currency: 'XTS',mode: 'subscription',cadenceDays: 28 };
  assert.equal(isOfferQuoteView(view),true);
  for (const damaged of [{ ...view,shippingMinor: undefined },{ ...view,totalMinor: 0 },
    { ...view,lines: [{ ...view.lines[0],unitMinor: undefined }] },{ ...view,subtotalMinor: NaN }]) {
    assert.equal(isOfferQuoteView(damaged),false);
  }
});


test('configured native shipping reaches the installed graph rather than an interim refusal', async () => {
  const changed = structuredClone(config); changed.offer.shippingMinor = 640;
  let reads = 0;
  const db = { query: async (sql: string) => { reads++; return databaseClock(sql) ?? assert.fail('synthetic_database_boundary'); } } as unknown as Pool;
  const quotes = createNativeQuoteService(db,unavailable);
  await assert.rejects(quotes.quote({ cart: { ...cart,mode: 'one_time',cadenceDays: null } },{ ...context,config: changed }),/catalog_authority_unavailable/);
  assert.ok(reads > 0);
});

test('forged fresh cadence/SKU/quantity refuse quote and checkout with zero writes', async () => {
  let writes = 0;
  const query = async (sql: string) => {
    if (!sql.trimStart().startsWith('SELECT')) writes++;
    return databaseClock(sql) ?? { rows: [] };
  };
  const db = { query, async connect() { return { query, release() {} }; } } as unknown as Pool;
  const quotes = createNativeQuoteService(db,unavailable);
  const actions = composePurchaseCapabilities(db,{} as never,undefined,{} as never,{ predecessors: unavailable });
  const bindings = { ...pendingBindings(),actions };
  for (const [selected,code] of [
    [{ ...cart,cadenceDays: 35 },'cadence_unavailable'],
    [{ ...cart,lines: [{ sku: 'UNKNOWN',quantity: 1 }] },'unknown_sku'],
    [{ ...cart,lines: [{ sku: cart.lines[0]!.sku,quantity: 13 }] },'quantity_invalid'],
  ] as const) {
    const input = { ...payload,cart: selected,acquisitionCapability: ACQUISITION_TERMS_CAPABILITY,
      expectedTotal: { amountMinor: 1000, currency: config.market.currency } };
    await assert.rejects(quotes.quote(input,context),{ message: code });
    const result = await dispatchAction(bindings,'checkout.create',input,context);
    assert.deepEqual(result,code !== 'unknown_sku' ? { ok: false,code } : { ok: false,code,fix: 'Remove the named product.',
      issues: [{ path: 'cart.lines.0',code: 'product_not_sold',subject: 'UNKNOWN',message: isPolish(config.market.defaultLocale)
        ? 'UNKNOWN: już nie do kupienia. Usuń produkt.' : 'UNKNOWN: no longer sold. Remove the product.' }] });
  }
  assert.equal(writes,0);
});

test('a failed published catalogue page rolls back and releases the only checkout connection', async () => {
  const events: string[] = [];
  const connection = {
    async query(sql: string) {
      if (sql.includes('pg_advisory_lock')) events.push('lock');
      else if (sql.includes('pg_advisory_unlock')) events.push('unlock');
      else if (sql.includes('commerce_order_draft_receipts')) events.push('receipt');
      else if (sql === 'BEGIN' || sql === 'ROLLBACK') events.push(sql);
      else if (sql.startsWith('SET TRANSACTION')) {
        events.push('page');
        throw new Error('offline catalogue');
      } else assert.fail('Unexpected checkout effect');
      return { rows: [] };
    },
    release() { events.push('release'); },
  };
  const db = { async connect() { events.push('connect'); return connection; } } as unknown as Pool;
  const actions = composePurchaseCapabilities(db, {} as never, undefined, {} as never, { predecessors: unavailable });
  const { resolveCatalogue } = composeCatalogueStorefront({ async run() { assert.fail('No spare pool slot'); } });
  const result = await dispatchAction({ ...pendingBindings(), actions, resolveCatalogue }, 'checkout.create', {
    ...payload, cart: { ...cart, mode: 'one_time', cadenceDays: null, lines: [{ sku: 'PUBLISHED', quantity: 1 }] },
    expectedTotal: { amountMinor: 1000, currency: config.market.currency },
  }, context);
  assert.deepEqual(events, ['connect', 'lock', 'receipt', 'BEGIN', 'page', 'ROLLBACK', 'unlock', 'release']);
  assert.ok(!result.ok && result.status === 503);
});

test('fresh published one-time checkout admits resolved catalogue SKUs and still enforces expected total without querying the removed authority block', async () => {
  const publishedSku = 'PUBLISHED-ONE-TIME-SKU';
  const { db, actor, reprice } = freshQuoteFixture(undefined, publishedSku);
  const seenQueries: string[] = [];
  const wrappedQuery = async (sql: string, values?: unknown[]) => {
    seenQueries.push(sql);
    return db.query(sql, values);
  };
  const wrappedDb = { query: wrappedQuery, async connect() { return { query: wrappedQuery, release() {} }; } } as unknown as Pool;
  const sku = cart.lines[0]!.sku;
  const seedProduct = config.offer.products.find(item => item.sku === sku)!;
  const publishedProduct = { ...seedProduct, sku: publishedSku, permittedPurchaseModes: ['one_time' as const], minQuantity: 1 };
  const actions = composePurchaseCapabilities(wrappedDb, {} as never, async () => ({ allowed: false }),
    {} as never, { predecessors: unavailable });
  const bindings = {
    ...pendingBindings(),
    actions,
    resolveCatalogue: async () => ({ ok: true as const, value: { products: [...config.offer.products, publishedProduct] } }),
  };
  const actorContext = { ...context, actor };
  const oneTimeCart = { ...cart, mode: 'one_time' as const, cadenceDays: null, lines: [{ sku: publishedSku, quantity: 1 }] };
  const baseInput = { ...payload, cart: oneTimeCart };

  // Missing expectedTotal is refused before reading catalogue prices.
  assert.deepEqual(await dispatchAction(bindings, 'checkout.create', baseInput, actorContext),
    { ok: false, code: 'starter_expected_total_required' });
  assert.equal(seenQueries.some(sql => sql.includes('catalog_admission_requires_quote_authority')), false);

  // Stale/mismatched expectedTotal refuses with starter_quote_price_changed, never catalog_admission_quote_authority_required.
  const stale = await dispatchAction(bindings, 'checkout.create',
    { ...baseInput, expectedTotal: { amountMinor: 999, currency: config.market.currency } }, actorContext);
  assert.deepEqual(stale, { ok: false, code: 'starter_quote_price_changed' });

  // After repricing, the previous total is refused; matching the new total passes price verification to rate limiting.
  const quoted = await dispatchAction(bindings, 'offer.validate', { cart: oneTimeCart }, actorContext);
  assert.equal(quoted.ok, true);
  const firstTotal = (quoted.value as { expectedTotal: { amountMinor: number; currency: string } }).expectedTotal;
  reprice(1250);
  assert.deepEqual(await dispatchAction(bindings, 'checkout.create',
    { ...baseInput, expectedTotal: firstTotal }, actorContext), { ok: false, code: 'starter_quote_price_changed' });
  const repriced = await dispatchAction(bindings, 'offer.validate', { cart: oneTimeCart }, actorContext);
  assert.equal(repriced.ok, true);
  const newTotal = (repriced.value as { expectedTotal: { amountMinor: number; currency: string } }).expectedTotal;
  assert.notEqual(newTotal.amountMinor, firstTotal.amountMinor);
  assert.deepEqual(await dispatchAction(bindings, 'checkout.create',
    { ...baseInput, expectedTotal: newTotal }, actorContext), { ok: false, code: 'starter_attempt_limited' });
  assert.equal(seenQueries.some(sql => sql.includes('catalog_admission_requires_quote_authority')), false);
});

test('a product that the operator stopped selling in a mode is named in the price refusal and at checkout', async () => {
  const { db, actor, sold } = freshQuoteFixture(), { sku } = cart.lines[0]!, product = config.offer.products.find(item => item.sku === sku)!;
  const actions = composePurchaseCapabilities(db, {} as never, async () => ({ allowed: false }), {} as never, { predecessors: unavailable });
  const bindings = { ...pendingBindings(), actions, resolveCatalogue: async () => ({ ok: true as const, value: { products: [...config.offer.products] } }) };
  const once = { ...cart, mode: 'one_time' as const, cadenceDays: null }, { locales } = config.market;
  const quote = (selected: object, locale: typeof locales[number]) => dispatchAction(bindings, 'offer.validate',
    { cart: selected, locale, acquisitionCapability: ACQUISITION_TERMS_CAPABILITY }, { ...context, actor });
  const text = { one_time: ['not sold as a one-time purchase now. Choose another purchase option or remove the product.', 'sprzedaż jednorazowa jest teraz wyłączona. Wybierz inny sposób zakupu lub usuń produkt.'],
    subscription: ['not sold as a subscription now. Choose another purchase option or remove the product.', 'sprzedaż w subskrypcji jest teraz wyłączona. Wybierz inny sposób zakupu lub usuń produkt.'] };
  Object.assign(sold, { oneTime: false, subscription: false });
  for (const locale of locales) for (const selected of [once, cart]) {
    const refusal = { ok: false, code: 'purchase_mode_unavailable', fix: 'Choose another purchase mode for the named product, or remove it.',
      issues: [{ path: 'cart.lines.0', code: 'product_not_sold', subject: sku, message: `${product.name[locale]}: ${text[selected === once ? 'one_time' : 'subscription'][isPolish(locale) ? 1 : 0]}` }] };
    assert.deepEqual(await quote(selected, locale), refusal);
    if (selected === once) assert.deepEqual(await dispatchAction(bindings, 'checkout.create', { ...payload, cart: selected, locale,
      expectedTotal: { amountMinor: 1, currency: config.market.currency } }, { ...context, actor }), refusal);
  }
});

test('a refusal names the line and the mode that is not sold, also for one product on two lines and in a box', async () => {
  const store = structuredClone(config), { sku, name } = store.offer.products[0]!, locale = store.market.defaultLocale;
  Object.assign(store.offer, { purchaseSelectionVersion: 2, minUnits: 1, maxUnits: 12 });
  store.quote.acquisition.enabled = false;
  store.offer.bundleOffers = [{ code: 'PAIR', title: { en: 'Pair', pl: 'Para' }, permittedPurchaseModes: ['one_time', 'subscription'], contents: [{ sku, quantity: 2 }], fixtureTargetMinor: 5000 }];
  const actions = { 'offer.validate': async () => assert.fail('a refused cart reached the quote') };
  const once = { lineKey: 'today', mode: 'one_time', sku, quantity: 1 }, monthly = { ...once, lineKey: 'monthly', mode: 'subscription' };
  const pl = isPolish(locale), text = { one_time: pl ? 'sprzedaż jednorazowa' : 'one-time purchase', subscription: pl ? 'w subskrypcji' : 'subscription' };
  for (const [unsold, lines, path] of [
    ['subscription', [once, monthly], 'cart.lines.1'], ['one_time', [monthly, once], 'cart.lines.1'], ['one_time', [once, monthly], 'cart.lines.0'],
    ['subscription', [once, { lineKey: 'box', mode: 'subscription', quantity: 1, bundle: { code: 'PAIR' } }], 'cart.lines'],
  ] as const) {
    for (const product of store.offer.products) product.permittedPurchaseModes = [unsold === 'one_time' ? 'subscription' : 'one_time'];
    const selection = { schemaVersion: 2, configuration: store.id, lines, subscription: { offerVersion: 'classic', cadenceDays: store.offer.defaultCadenceDays } };
    const answer = await dispatchAction({ ...pendingBindings(), actions, sandboxPayments: true }, 'offer.validate', { cart: selection, locale, acquisitionCapability: ACQUISITION_TERMS_CAPABILITY }, { ...context, config: store });
    assert.ok(!answer.ok);
    const [issue] = answer.issues ?? [];
    assert.deepEqual([answer.code, issue?.path, issue?.subject], ['purchase_mode_unavailable', path, sku], `${unsold} ${path}`);
    assert.ok(issue!.message!.startsWith(name[locale]) && issue!.message!.includes(text[unsold]), issue!.message);
  }
});

test('a catalogue product that is no longer sold in a mode, or at all, is named in the price refusal and at checkout', async () => {
  const { db, actor } = freshQuoteFixture(), sku = 'PUBLISHED-ONCE', listed = { ...config.offer.products[0]!, sku, permittedPurchaseModes: ['one_time' as const] };
  const actions = composePurchaseCapabilities(db, {} as never, async () => ({ allowed: false }), {} as never, { predecessors: unavailable });
  const locale = config.market.defaultLocale, pl = isPolish(locale);
  for (const [products, code, message] of [
    [[...config.offer.products, listed], 'purchase_mode_unavailable', `${listed.name[locale]}: ${pl ? 'sprzedaż w subskrypcji jest teraz wyłączona. Wybierz inny sposób zakupu lub usuń produkt.'
      : 'not sold as a subscription now. Choose another purchase option or remove the product.'}`],
    [[...config.offer.products], 'unknown_sku', `${sku}: ${pl ? 'już nie do kupienia. Usuń produkt.' : 'no longer sold. Remove the product.'}`],
  ] as const) {
    const bindings = { ...pendingBindings(), actions, resolveCatalogue: async () => ({ ok: true as const, value: { products: [...products] } }) };
    const input = { cart: { ...cart, lines: [{ sku, quantity: 6 }] }, locale, acquisitionCapability: ACQUISITION_TERMS_CAPABILITY };
    const refusal = { ok: false, code, issues: [{ path: 'cart.lines.0', code: 'product_not_sold', subject: sku, message }] };
    for (const [operation, extra] of [['offer.validate', {}], ['checkout.create', { ...payload, expectedTotal: { amountMinor: 1, currency: config.market.currency } }]] as const) {
      const { fix, ...answer } = await dispatchAction(bindings, operation, { ...extra, ...input }, { ...context, actor }) as Record<string, unknown>;
      assert.deepEqual([answer, typeof fix], [refusal, 'string'], operation);
    }
  }
});

for (const narrowing of ['withdrawn offers', 'lowered quantity and line limits']) {
test(`authenticated completed order read and receipt replay survive ${narrowing} and still compare structural identity`, async () => {
  const { createHash } = await import('node:crypto');
  const { canonicalCatalogDraftJson } = await import('@openlup/platform/catalog');
  const { pricingPolicy } = await import('../host/quote-composition.ts');
  const { starterTermsAdmission } = await import('../host/editor-ports.ts');
  const { demoIdentifier } = await import('../host/editor-catalogue.ts');
  const acceptedCart = { ...cart, lines: config.offer.products.slice(0, 2).map(product => ({ sku: product.sku, quantity: 2 })) };
  assert.ok(validateCart(config, acceptedCart).ok);
  const changed = structuredClone(config);
  if (narrowing === 'withdrawn offers') changed.subscriptionOffers.classic.bySku = {};
  else {
    changed.offer.maxUnits = 1;
    const plan = changed.subscriptionOffers.classic;
    Object.assign(plan, { minimumBaseUnits: 1, checkoutMinimumBaseUnits: 1, maximumUnits: 1, maximumBaseLines: 1, maximumAddonLines: 1 });
    plan.bySku = Object.fromEntries(Object.keys(plan.bySku).map(sku => [sku, [{ days: plan.days, quantities: range(1, 1, 1) }]]));
  }
  assertConfig(changed);
  assert.equal(validateCart(changed, acceptedCart).ok, false);
  const actor = { principalRef: '00000000-0000-4000-8000-000000000001',customerRef: '00000000-0000-4000-8000-000000000002',operatorRef: null };
  const input = { ...payload,cart: acceptedCart,acquisitionCapability: ACQUISITION_TERMS_CAPABILITY };
  const checkout = Object.fromEntries(['configuration','country','termsRevision','firstName','lastName','phone','line1','line2','city','postalCode']
    .map(key => [key,input[key as keyof typeof input] ?? null]).concat([['email',payload.email],['purchaser',actor.customerRef]]));
  const identity = createHash('sha256').update(canonicalCatalogDraftJson({ mode: acceptedCart.mode,cadenceDays: acceptedCart.cadenceDays,
    lines: acceptedCart.lines,promoCodes: [],pricingPolicy,acquisitionCapability: ACQUISITION_TERMS_CAPABILITY,checkout })).digest('hex');
  const money = { amountMinor: 1000,currency: 'XTS' };
  const snapshot = { quote: { lines: [],subtotalGross: money,totalGross: money,discountTotalGross: { ...money,amountMinor: 0 },currency: 'XTS',
    context: { mode: 'subscription',cadenceDays: acceptedCart.cadenceDays,starterRequest: identity } } };
  const storedOrder = { snapshot,completed: true,owned: true,submit: null,fingerprint:'a'.repeat(32),id: '00000000-0000-4000-8000-000000000003',client_id: actor.customerRef,
    status: 'paid',total_amount_minor: 1000,currency_code: 'XTS' };
  let writes = 0;
  let receiptAvailable = true;
  let activationPending = false;
  const query = async (sql: string) => {
    if (!sql.trimStart().startsWith('SELECT')) writes++;
    const clock = databaseClock(sql);
    if (clock) return clock;
    if (sql.includes('SELECT email')) return { rows: [{ email: payload.email }] };
    if (sql.includes('public.subscription_activations')) return { rows: activationPending ? [{ id: 'pending' }] : [] };
    if (sql.includes('commerce_order_draft_receipts')) return { rows: receiptAvailable ? [storedOrder] : [] };
    if (sql.includes('FROM public.commerce_orders WHERE id=$1')) return { rows: [storedOrder] };
    // isInitialCheckoutOrder's canonical kind fence.
    return { rows: [{ initial_checkout: true }] };
  };
  const db = { query, async connect() { return { query, release() {} }; } } as unknown as Pool;
  const actions = composePurchaseCapabilities(db,{} as never,undefined,{} as never,{ predecessors: unavailable });
  const bindings = { ...pendingBindings(),actions };
  const result = await dispatchAction(bindings,'checkout.create',input,{ ...context,config: changed,actor });
  assert.deepEqual(result,{ ok: true,value: { orderRef: '00000000-0000-4000-8000-000000000003',status: 'paid',total: money },replayed: true });
  assert.deepEqual(await dispatchAction(bindings,'checkout.create',{ ...input, expectedTotal: money },
    { ...context,config: changed,actor }), result);
  activationPending = true;
  assert.deepEqual(await dispatchAction(bindings,'checkout.create',input,{ ...context,config: changed,actor }),
    { ...result, value: { ...result.value, activationPending: true } });
  activationPending = false;
  // A pre-submit-digest receipt can prove only the normalized starter request.
  const withdrawn = structuredClone(changed);
  withdrawn.offer.products = [];
  withdrawn.subscriptionEditing.catalogue = [];
  const offline = { ...bindings, resolveCatalogue: async () => assert.fail('Receipt replay must not read the catalogue') };
  const historical = { ...input, cart: { ...acceptedCart, lines: acceptedCart.lines.map(line => ({ ...line, planId: 'legacy' })) } };
  assert.deepEqual(await dispatchAction(offline,'checkout.create',historical,{ ...context,config: withdrawn,actor }), result);
  const read = await dispatchAction(bindings,'checkout.read',{ orderRef: storedOrder.id },{ ...context,config: changed,actor });
  assert.deepEqual(read,{ ok: true,value: result.ok && result.value });
  const conflict = await dispatchAction(bindings,'checkout.create',{ ...input,cart: { ...acceptedCart,cadenceDays: acceptedCart.cadenceDays! + 1 } },{ ...context,config: changed,actor });
  assert.deepEqual(conflict,{ ok: false,code: 'starter_command_conflict' });
  receiptAvailable = false;
  const fresh = await dispatchAction(bindings,'checkout.create',{ ...input, expectedTotal: money },
    { ...context,config: changed,actor,commandKey: 'fresh-after-narrowing' });
  assert.deepEqual(fresh,{ ok: false,code: narrowing === 'withdrawn offers' ? 'quantity_invalid' : 'cart_invalid' });
  const terms = { subscriptionId: 'fixture',nominalPlanDays: acceptedCart.cadenceDays!,cadenceDays: acceptedCart.cadenceDays!,
    base: acceptedCart.lines.map(line => ({ sku: line.sku,variantId: demoIdentifier(config,'sku',line.sku),qty: line.quantity })),addons: [] };
  await assert.rejects(async () => starterTermsAdmission(db,changed,'classic')(terms),/subscription_reprice_terms_not_admitted/);
  assert.equal(writes,0);
});
}

test('expired stamped checkout replays the saved pending and completed purchase', async t => {
  const { createHash, randomUUID } = await import('node:crypto');
  const { canonicalCatalogDraftJson } = await import('@openlup/platform/catalog');
  const { pricingPolicy } = await import('../host/quote-composition.ts');
  const digest = (value: unknown) => createHash('sha256').update(canonicalCatalogDraftJson(value)).digest('hex');
  const actor = { ...context.actor, principalRef: '00000000-0000-4000-8000-000000000001',
    customerRef: '00000000-0000-4000-8000-000000000002', requesterKey: 'a'.repeat(64) };
  // A version 4 key has a continuation, so a changed payload is named instead of conflicting.
  const keyed = { ...context, actor, commandKey: randomUUID() as string };
  const key = 'checkout:' + createHash('sha256').update(JSON.stringify([actor.principalRef, keyed.commandKey])).digest('hex');
  const checkout = { configuration: payload.configuration, country: payload.country, termsRevision: payload.termsRevision,
    firstName: payload.firstName, lastName: payload.lastName, phone: payload.phone, line1: payload.line1, line2: null,
    city: payload.city, postalCode: payload.postalCode, email: payload.email, purchaser: actor.customerRef };
  const request = { mode: cart.mode, cadenceDays: cart.cadenceDays, lines: cart.lines, promoCodes: [], pricingPolicy,
    acquisitionCapability: ACQUISITION_TERMS_CAPABILITY, checkout };
  const money = { amountMinor: 1000, currency: config.market.currency };
  const tax = { ...config.purchase.tax, included: true as const, country: config.market.country,
    netAmount: money, vatAmount: { ...money, amountMinor: 0 }, grossAmount: money };
  const acquisitionTerms = selectAcquisitionTerms([row()],'2026-01-01T00:00:00.000Z','ZZ',createAcquisitionFinancialPolicy())!.terms;
  const snapshot = { contractVersion: 'commerce.v0' as const, quote: { currency: money.currency, taxIncluded: true as const, discounts: [],
    lines: [{ ...cart.lines[0]!, productSlug: config.offer.products[0]!.slug, unitPriceGross: money, lineSubtotalGross: money, tax }],
    subtotalGross: money, netTotal: money, taxTotal: tax.vatAmount, discountTotalGross: tax.vatAmount, totalGross: money,
    context: { mode: 'subscription' as const, cadenceDays: cart.cadenceDays, promoCodes: [], starterRequest: digest(request), acquisitionTerms } } };
  const issuer = createPromotionQuoteAcceptance<typeof request & { pricePolicyBasis?: null[] }>({ projectRequest: value => value });
  const keyring = { current: 'fixture-only-acceptance-key-00000000000000' };
  const signed = { request, quote: snapshot.quote, acquisitionTerms, keyring };
  const token = issuer.issuePromotionQuoteAcceptance({ ...signed, now: new Date('2026-01-01T00:00:00.000Z') })!;
  assert.equal(issuer.verifyPromotionQuoteAcceptanceWithOutcome({
    ...signed, token, expectedTotal: money, now: new Date('2026-01-05T00:00:00.000Z'),
  }).reason,'expired');
  const original = { ...payload, acquisitionCapability: ACQUISITION_TERMS_CAPABILITY, expectedTotal: money };
  const scope = { schemaVersion: 1, ownerNamespace: 'starter-demo:' + config.id, clientId: actor.customerRef, actorRef: actor.principalRef,
    lane: 'starter-checkout', requestKey: key, acceptanceTokenDigest: digest(token) };
  const submit = { ...scope, submitDigest: digest(['catalog.checkout-submit.v1', scope, original]) };
  const stored = { id: '00000000-0000-4000-8000-000000000003', client_id: actor.customerRef, owned: true,
    status: 'pending_payment', total_amount_minor: money.amountMinor, currency_code: money.currency, completed: false,
    created_at: '2026-01-01T00:00:00.000Z', snapshot: snapshot as CreateQuoteResponse,
    submit: { ...submit, acceptanceTokenDigest: submit.acceptanceTokenDigest as string | null },
    fingerprint: 'b'.repeat(32) };
  const resumable = ['commerce_register_order_destination','fulfillment_record_stock_current','fulfillment_reserve_purchase_order_items',
    'subscription_declare_provisional_activation','commerce_open_settlement_intent'];
  const effects: string[] = [], unexpected: string[] = [], receiptCalls: unknown[][] = [];
  let stockFailure: unknown, stockRows: { sku: string }[] = [];
  let receiptMismatch = false;
  let receiptExpired = false;
  let savedQuoteChecks = 0;
  const query = async (sql: string, args: unknown[] = []) => {
    const clock = databaseClock(sql);
    if (clock) return clock;
    if (sql.includes('SELECT email')) return { rows: [{ email: payload.email }] };
    if (sql.includes('pg_advisory')) return { rows: [] };
    if (sql.includes('commerce_order_draft_receipts')) return { rows: [stored] };
    if (sql.includes('catalog_admission_replay_order_draft')) {
      receiptCalls.push(args);
      if (receiptExpired) throw Object.assign(new Error('commerce_order_draft_expired'), { code: '40001' });
      if (receiptMismatch || args[3] !== stored.submit.submitDigest) throw Object.assign(new Error('receipt conflict'), { code: '23505' });
      return { rows: [] };
    }
    if (sql.includes('initial_checkout')) return { rows: [{ initial_checkout: true }] };
    if (sql.includes('FROM public.commerce_orders WHERE id=$1')) return { rows: [stored] };
    if (sql.includes('FROM public.commerce_order_items')) return { rows: [{ id: stored.id, sku_id: stored.id, quantity: 1 }] };
    if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') return { rows: [] };
    if (sql.startsWith('SELECT sku FROM public.fulfillment_stock_current')) return { rows: stockRows };
    if (sql.startsWith('SELECT 1 FROM public.fulfillment_stock_current')) return { rows: stockRows.filter(row => row.sku === args[1]) };
    const step = resumable.find(name => sql.includes(name));
    if (!step) { unexpected.push(sql); throw new Error('Live quote or unexpected effect'); }
    effects.push(step);
    if (step === 'fulfillment_record_stock_current' && stockFailure) throw stockFailure;
    if (step === 'fulfillment_reserve_purchase_order_items') return { rows: [{ result: {
      status: 'reserved', replayed: true, reservations: [{ orderItemId: stored.id, status: 'reserved', replayed: true }],
    } }] };
    return { rows: [{ result: {}, response: {} }] };
  };
  const db = { query, async connect() { return { query, release() {} }; } } as unknown as Pool;
  const predecessors = { ...unavailable, checkout: () => ({ async createOrderDraft() { assert.fail('Draft already exists'); } }) };
  const renewal = { assertAvailable(saved: unknown) { savedQuoteChecks++; assert.equal(saved,snapshot); },
    async activate() { assert.fail('Purchase has not been paid'); } };
  const issued: string[] = [];
  let issueFailure = false;
  const recovery = { tokens: { async issue(input: { rawToken: string }) {
    if (issueFailure) throw new Error('checkout_recovery_storage_failed');
    issued.push(input.rawToken); return '00000000-0000-4000-8000-000000000009';
  },
    async readExpiry() { return '2099-01-02T00:00:00.000Z'; } }, async deliver() { assert.fail('A repeat never sends mail'); } };
  const metered: unknown[][] = [];
  const limiter = async (...input: unknown[]) => { metered.push(input); return { allowed: true }; };
  const actions = composePurchaseCapabilities(db,{} as never,limiter,recovery as never,{ predecessors, renewal, keyring });
  const replay = (input: Record<string, unknown>, at = keyed) => actions['checkout.create']!(input,at);
  const input = { ...original, quoteAcceptance: token };
  // A repeat without the reviewed total is a changed payload under a continuable key.
  const { expectedTotal: _expectedTotal, ...withoutTotal } = input;
  assert.deepEqual(await replay(withoutTotal), { ok: false, code: 'starter_checkout_changed' });
  // A validly signed acceptance for different terms is a changed payload, not a corrupted one.
  const otherTerms = issuer.issuePromotionQuoteAcceptance({ ...signed, request: { ...request, pricePolicyBasis: [null] },
    quote: { ...snapshot.quote, totalGross: { ...money, amountMinor: money.amountMinor + 1 } } })!;
  for (const changed of [{ termsAccepted: false }, { quoteAcceptance: token + 'a' }, { quoteAcceptance: otherTerms }, { expectedTotal: { ...money, amountMinor: 1001 } },
    { cart: { ...cart, cadenceDays: cart.cadenceDays! + 1 } }, { termsRevision: 'different-terms' }]) {
    assert.deepEqual(await replay({ ...input, ...changed }),{ ok: false,code: 'starter_checkout_changed' });
  }
  assert.deepEqual(effects,[]);
  assert.equal(savedQuoteChecks,0);
  assert.equal(receiptCalls.length,0);
  assert.equal(metered.length,7);
  assert.ok(metered.every(([, intent]) => (intent as { contact: { email: string } }).contact.email === `replay:${key}`));
  // A key that is not a version 4 UUID has no continuation and keeps the released conflict.
  assert.deepEqual(await replay(input,{ ...keyed, commandKey: 'fictional-command-0001' }),{ ok: false,code: 'starter_command_conflict' });
  assert.equal(receiptCalls.length,1);
  receiptCalls.length = 0;
  // An equal digest still checks receipt integrity.
  receiptMismatch = true;
  assert.deepEqual(await replay(input),{ ok: false,code: 'starter_command_conflict' });
  receiptMismatch = false;
  // An invalidated draft receipt is a closed order under a continuable key; other keys keep the released code.
  receiptExpired = true;
  assert.deepEqual(await replay(input),{ ok: false,code: 'starter_checkout_not_payable' });
  assert.deepEqual(await replay(input,{ ...keyed, commandKey: 'fictional-command-0001' }),{ ok: false,code: 'commerce_order_draft_expired' });
  receiptExpired = false;
  // Even a replayed hold still marked as reserved cannot reopen payment past its original deadline.
  stored.created_at = new Date(Date.now() - config.purchase.reservationMinutes * 60_000).toISOString();
  assert.deepEqual(await replay(input), { ok: false, code: 'starter_checkout_not_payable' });
  assert.deepEqual(effects, resumable.slice(0, 3));
  assert.equal(savedQuoteChecks, 1);
  savedQuoteChecks = 0;
  effects.length = 0;
  stored.created_at = new Date().toISOString();
  receiptCalls.length = 0;
  assert.equal(issued.length,0);
  const withToken = (result: Awaited<ReturnType<typeof replay>>) => {
    assert.ok(result.ok && isRecord(result.value) && typeof result.value.token === 'string', JSON.stringify(result));
    assert.equal(result.value.token, issued.at(-1));
    const { token: _token, ...value } = result.value;
    return { ...result, value };
  };
  const response = { ok: true,value: { orderRef: stored.id,status: stored.status,total: money },replayed: true };
  assert.deepEqual(withToken(await replay(input)),response);
  assert.deepEqual(effects,resumable);
  stored.completed = true;
  assert.deepEqual(withToken(await replay(input)),response);
  assert.deepEqual(effects,resumable);
  // A refreshed acceptance for the same stored terms is the same intent.
  const refreshed = issuer.issuePromotionQuoteAcceptance({ ...signed, request: { ...request, pricePolicyBasis: [null] } })!;
  assert.notEqual(refreshed, token);
  assert.deepEqual(withToken(await replay({ ...input, quoteAcceptance: refreshed })),response);
  assert.deepEqual(effects,resumable);
  assert.equal(issued.length,3);
  assert.deepEqual(receiptCalls,Array.from({ length: 3 }, () => [key, actor.customerRef, scope.lane, submit.submitDigest]));
  assert.equal(savedQuoteChecks,1);
  // A repeat whose link cannot be issued re-reads the order once and changes nothing.
  issueFailure = true;
  assert.deepEqual(await replay(input),{ ok: false,code: 'starter_purchase_unavailable' });
  issueFailure = false;
  assert.deepEqual(effects,resumable);
  stored.completed = false;
  const message = 'fulfillment_stock_current_idempotency_conflict';
  const outcomes = [];
  const expected = [];
  for (const [failure, code] of [
    [Object.assign(new Error(message), { code: '23505', detail: 'openlup:stock_current:replay_conflict' }), 'starter_command_conflict'],
    [Object.assign(new Error(message), { code: '23505' }), 'starter_purchase_unavailable'],
    [{ name: 'FulfillmentStockReplayConflictError', message, code: '23505' }, 'starter_purchase_unavailable'],
  ] as const) {
    stockFailure = failure;
    effects.length = 0;
    outcomes.push(await replay(input));
    expected.push({ ok: false, code });
    assert.deepEqual(effects, resumable.slice(0, 2));
  }
  assert.deepEqual(outcomes, expected);
  // A product with a stock row needs no first value, so the changed configuration that failed above is not even compared.
  stockRows = cart.lines.map(({ sku }) => ({ sku }));
  effects.length = 0;
  assert.deepEqual(withToken(await replay(input)), response);
  assert.deepEqual(effects, resumable.filter(step => step !== 'fulfillment_record_stock_current'));
  stockRows = [];
  // A pre-existing one-time order can carry a stamp from before totals were required.
  const { quoteAcceptance: _acceptance, ...selection } = withoutTotal;
  const legacy = { ...selection, cart: { ...cart, mode: 'one_time', cadenceDays: null } };
  const legacyScope = { ...scope, acceptanceTokenDigest: null };
  stored.submit = { ...legacyScope, submitDigest: digest(['catalog.checkout-submit.v1', legacyScope, legacy]) };
  const { acquisitionTerms: _terms, ...legacyContext } = snapshot.quote.context;
  const legacyRequest = { ...request, mode: 'one_time' as const, cadenceDays: null };
  const legacyQuoteContext = { ...legacyContext, mode: legacyRequest.mode, cadenceDays: legacyRequest.cadenceDays,
    starterRequest: digest(legacyRequest) };
  stored.snapshot = { ...snapshot, quote: { ...snapshot.quote, context: legacyQuoteContext } };
  effects.length = 0;
  stockFailure = undefined;
  // Adding a total to a draft stored without one changes the payload: named under a continuable key.
  assert.deepEqual(await replay({ ...legacy, expectedTotal: money }), { ok: false, code: 'starter_checkout_changed' });
  assert.deepEqual(await replay({ ...legacy, expectedTotal: money }, { ...keyed, commandKey: 'fictional-command-0001' }),
    { ok: false, code: 'starter_command_conflict' });
  assert.deepEqual(withToken(await replay(legacy)), response);
  assert.deepEqual(effects, resumable.filter(step => step !== 'subscription_declare_provisional_activation'));
  stored.completed = true;
  effects.length = 0;
  assert.deepEqual(withToken(await replay(legacy)), response);
  assert.deepEqual(effects, []);
  const server = createApplication({ ...pendingBindings(), actions, authenticate: async () => actor }, config, 0).listen(0, '127.0.0.1');
  t.after(() => { server.close(); });
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const post = (body: unknown) => fetch(origin + '/api/actions/checkout.create', { method: 'POST',
    headers: { origin, 'X-Starter-Request': '1', 'Idempotency-Key': keyed.commandKey, 'Content-Type': 'application/json' },
    body: JSON.stringify(body) });
  const retained = await post(legacy);
  assert.equal(retained.status, 200);
  assert.deepEqual(withToken(await retained.json()), response);
  const addedTotal = await post({ ...legacy, expectedTotal: money });
  assert.equal(addedTotal.status, 409);
  assert.deepEqual(await addedTotal.json(), { ok: false, code: 'starter_checkout_changed' });
  // Historical v1 accepted extras. Only the exact original selection may recover this stamped order.
  const historical = { ...legacy, cart: { ...legacy.cart, lines: legacy.cart.lines.map(line => ({ ...line, modeAtLine: 'subscription' })) } };
  assert.deepEqual(await (await post(historical)).json(), { ok: false, code: 'starter_checkout_changed' });
  stored.submit = { ...legacyScope, submitDigest: digest(['catalog.checkout-submit.v1', legacyScope, historical]) };
  assert.deepEqual(withToken(await (await post(historical)).json()), response);
  stored.status = 'paid';
  assert.deepEqual(await (await post(legacy)).json(), { ok: false, code: 'starter_checkout_paid' });
  assert.deepEqual(effects, []);
  assert.deepEqual(unexpected,[]);
});

function freshQuoteFixture(
  onQuery: (sql: string, values: unknown[]) => unknown = () => assert.fail('unexpected checkout query'),
  skuOverride?: string,
) {
  const baseSku = cart.lines[0]!.sku;
  const baseItem = editorDocuments(config).find(entry => entry.document.variants.some(variant => variant.sku === baseSku))!;
  const doc = structuredClone(baseItem.document);
  const variant = doc.variants.find(entry => entry.sku === baseSku)!;
  const sku = skuOverride ?? baseSku;
  variant.sku = sku;
  const item = { ...baseItem, document: doc, digest: skuOverride ? documentDigest(doc) : baseItem.digest };
  const clientId = '00000000-0000-4000-8000-000000000002', orderId = '00000000-0000-4000-8000-000000000003';
  const listId = '00000000-0000-4000-8000-000000000004', priceId = '00000000-0000-4000-8000-000000000005';
  const actor = { ...context.actor, customerRef: clientId, principalRef: '00000000-0000-4000-8000-000000000001', requesterKey: 'b'.repeat(64) };
  const validFrom = '2000-01-01T00:00:00Z';
  const sold = { oneTime: true, subscription: true };
  let price = 1000, active: PromotionRow | undefined, databaseAt: string | undefined, paidSubscriptions = 0, catalogueReads = 0, policies: Record<string, unknown>[] = [];
  const query = async (sql: string, values: unknown[] = []) => {
    const clock = databaseClock(sql, databaseAt);
    if (clock) return clock;
    if (sql.includes('SELECT email')) return { rows: [{ email: payload.email }] };
    if (/pg_advisory|commerce_order_draft_receipts/u.test(sql)) return { rows: [] };
    if (sql.includes('AS derived,') || sql.includes('s.sellable_standalone AS once') || sql.includes('JOIN public.catalog_bundle_components')) return onQuery(sql, values);
    if (sql.includes('FROM public.catalog_skus AS sku')) {
      catalogueReads++;
      return { rows: [{
        product_id: item.productId, product_slug: item.document.productSlug, primary_sku_id: variant.skuId, current_document_revision_id: item.id,
        sku_id: variant.skuId, sku_product_id: item.productId, sku_code: sku, net_content_unscaled: variant.physical.netWeightG,
        sku_status: 'active', sellable_one_time: sold.oneTime, sellable_subscription: sold.subscription, is_addon: false, asset_ref: null,
        document_revision_id: item.id, document_product_id: item.productId, document_revision_no: item.document.revisionNo,
        document_schema_id: item.document.schemaVersion, document_ref: item.id, document_source_ref: item.document.sourceRef, document_digest: item.digest,
      }] };
    }
    if (sql.includes('FROM public.catalog_sku_identifiers')) return { rows: [{
      catalog_sku_id: variant.skuId, issuer: variant.physical.issuer, identifier_kind: 'gtin',
      normalized_value: variant.physical.unitGtin, pack_kind: 'unit', quantity: 1, is_primary: true,
    }] };
    if (sql.includes('revision_document_payload')) return { rows: [{
      product_id: item.productId, product_slug: item.document.productSlug, product_status: 'active', current_document_revision_id: item.id,
      revision_id: item.id, revision_product_id: item.productId, revision_no: item.document.revisionNo,
      revision_schema_id: item.document.schemaVersion, revision_document_payload: item.document, revision_digest: item.digest,
    }] };
    if (sql.includes('FROM public.price_lists')) return { rows: [{ id: listId, valid_from: validFrom, valid_to: null }] };
    if (sql.includes('FROM public.subscription_price_policy_revisions')) return { rows: policies };
    if (sql.includes('FROM public.price_entries')) return { rows: [{
      id: priceId, price_list_id: listId, variant_id: variant.skuId, mode: values[2], min_qty: 1,
      unit_price_minor: price, amount_kind: 'gross', valid_from: validFrom, valid_to: null,
    }] };
    if (sql.startsWith('SELECT d.definition,d.active')) return { rows: [] };
    if (sql.includes('commerce_promotion_schedule_managed')) return { rows: active
      ? [{ promotion_id: active.id, definition: active, active: true, managed: null }] : [] };
    if (sql.includes('commerce_promotion_active_definitions')) return { rows: [{ result: active ? [active] : [] }] };
    if (sql.includes('commerce_promotion_paid_order_counts')) return { rows: [{ result: { oneTime: 0, subscription: paidSubscriptions } }] };
    if (sql.includes('commerce_promotion_redemption_counts')) return { rows: [] };
    return onQuery(sql, values);
  };
  const db = { query, async connect() { return { query, release() {} }; } } as unknown as Pool;
  return { db, actor, clientId, orderId, validFrom, listId, sold, reads: () => catalogueReads,
    setDatabaseTime(at?: string) { databaseAt = at; },
    setPolicies(rows: Record<string, unknown>[]) { policies = rows; },
    reprice(amount: number) { price = amount; }, enableSignedTerms(paid = 0) { active = row(); paidSubscriptions = paid; },
    setCoupon(promotion: PromotionRow) { active = promotion; } };
}

async function tenPercentPolicy(listId: string) {
  const id = '00000000-0000-4000-8000-000000000006';
  const effectiveFrom = '2000-01-01T00:00:00.000Z';
  const effectiveTo = '2099-01-01T00:00:00.000Z';
  const digest = await digestSubscriptionPricePolicy({
    id, revisionNo: 1, priceListId: listId, regionCode: config.market.country, currency: config.market.currency,
    channel: 'D2C', discountBps: 1000, roundingQuantumMinor: 10, roundingRule: 'FLOOR_TO_QUANTUM',
    effectiveFrom, effectiveTo: null,
  });
  return { id, revision_no: 1, price_list_id: listId, region_code: config.market.country, currency: config.market.currency,
    channel: 'D2C', discount_bps: 1000, rounding_quantum_minor: 10, rounding_rule: 'FLOOR_TO_QUANTUM',
    effective_from: effectiveFrom, effective_to: effectiveTo, digest, closed_from_open: true };
}

const publishedRevision = { skuId: '00000000-0000-4000-8000-000000000011', revisionId: '00000000-0000-4000-8000-000000000012',
  revision: 1, digest: 'a'.repeat(64) };

// Exercise the published template independently of the seed products' quantity rules.
const publishedSku = 'PUBLISHED-RECURRING';
const publishedCart = { ...cart, lines: [{ sku: publishedSku, quantity: 6 }] };
const publishedOffer = {
  quoteProducts: [...config.offer.products, { ...config.offer.products[0]!, sku: publishedSku,
    recurring: { minQuantity: 1, maxQuantity: config.offer.maxUnits, cadenceDays: [...config.offer.cadenceDays],
      unitPrice: { amountMinor: 900, currency: config.market.currency } } }],
  recurringRevisions: { [publishedSku]: publishedRevision },
};

for (const returning of [false, true]) {
  test(`published v1 review prepares signed ordinary terms for ${returning ? 'a returning subscriber' : 'a store without a campaign'}`, async t => {
    const { db, actor, enableSignedTerms, listId, setPolicies } = freshQuoteFixture(undefined, publishedSku);
    setPolicies([await tenPercentPolicy(listId)]);
    const owned = structuredClone(config);
    if (returning) enableSignedTerms(1);
    else owned.quote.acquisition.enabled = false;
    const quotes = createNativeQuoteService(db, unavailable, { current: 'fixture-only-acceptance-key-00000000000000' });
    const selected = { ...payload, cart: publishedCart, acquisitionCapability: ACQUISITION_TERMS_CAPABILITY };
    const scope = { ...context, actor, config: owned, ...publishedOffer };
    const reviewed = await quotes.quote(selected, scope);
    const wire = managedOperations['offer.validate'].wire.parse(quotes.public(reviewed));
    assert.ok(wire.quoteAcceptance && wire.renewalNotice);
    assert.equal(wire.acquisitionTerms, undefined);
    assert.equal(checkoutQuoteReview({ ...wire, quoteAcceptance: 'invalid' }), undefined);
    assert.equal(checkoutQuoteReview({ ...wire, renewalNotice: undefined }), undefined);
    const { locale } = selected, currency = wire.currency;
    const intl = new Intl.NumberFormat(locale, { style: 'currency', currency });
    let revision = 0;
    const review = createCheckoutReview({
      currency, bindCheckoutScope: false, revalidateOneTime: true, requireDisclosure: true,
      disclosure: { locale, legalRevision: owned.legal.revision, cancelPath: routes.account[locale] + '#subscriptions',
        money: minor => intl.format(minor / 100) },
      validate: async input => ({ ok: true, value: managedOperations['offer.validate'].wire.parse(quotes.public(await quotes.quote(input, scope))) }),
      isQuote: isOfferQuoteView, isActive: () => true, onClear() {}, onWithdraw() {}, onStateChange() {},
      render(view) { if (view.kind === 'ready') revision = view.revision; },
    });
    t.after(() => review.dispose());
    assert.equal(await review.refresh(selected), true);
    review.markPresented(revision);
    review.setConsent(revision, true);
    const prepared = await review.prepare(selected, 'subscription');
    assert.ok(prepared);
    assert.equal(prepared.renderedDisclosure, wire.renewalNotice.renderedDisclosure);
    quotes.verify(reviewed, prepared);
    assert.throws(() => quotes.verify(reviewed, { ...prepared, quoteAcceptance: null }), /starter_quote_refresh_required/);
  });
}

test('a same-price removal and reissue after the catalogue read rolls back the fresh draft under its lock', async () => {
  const events: string[] = [];
  const { skuId, digest } = publishedRevision;
  const productId = '00000000-0000-4000-8000-000000000013';
  const reissued = { ...publishedRevision, revision: 3, revisionId: '00000000-0000-4000-8000-000000000014' };
  const member = { skuId, skuCode: publishedSku, productId, productSlug: 'article', netWeightG: 100,
    sellableStandalone: true, sellableInSubscription: true, presentation: { title: 'Article' }, logisticsRef: null,
    head: { publicationId: productId, revision: 3, documentDigest: digest },
    document: { id: productId, productId, revisionNo: 1, schemaId: 'test:doc', documentRef: 'test:doc', sourceRef: 'test:source', digest },
    skuRevision: reissued };
  const { db, actor, listId, setPolicies } = freshQuoteFixture((sql, values) => {
    if (sql.includes('catalog_offer_memberships_page')) {
      events.push(String(values[0]));
      return { rows: [{ result: { kind: 'page', value: { protocol: 'governed', headDigest: digest, items: [member], nextCursor: null } } }] };
    }
    if (sql.includes('min_order_qty')) return { rows: [{ id: skuId, sku: publishedSku, min_order_qty: 1 }] };
    events.push(sql);
    return { rows: [] };
  }, publishedSku);
  setPolicies([await tenPercentPolicy(listId)]);
  const owned = structuredClone(config);
  owned.quote.acquisition.enabled = false;
  const keyring = { current: 'fixture-only-acceptance-key-00000000000000' };
  const checkout: AcquisitionPredecessors['checkout'] = pool => ({ async createOrderDraft() {
    const session = await pool.connect();
    await session.query('BEGIN ISOLATION LEVEL READ COMMITTED');
    try {
      events.push('draft locked');
      await session.query('COMMIT');
      assert.fail('stale draft committed');
    } catch (error) {
      await session.query('ROLLBACK');
      throw error;
    } finally { session.release(); }
  } });
  const actions = composePurchaseCapabilities(db, {} as never, async () => ({ allowed: true }), {} as never,
    { predecessors: { ...unavailable, checkout }, keyring });
  const selected = { ...payload, cart: publishedCart, acquisitionCapability: ACQUISITION_TERMS_CAPABILITY };
  const scope = { ...context, actor, config: owned };
  const quotes = createNativeQuoteService(db, unavailable, keyring);
  const review = { ...scope, ...publishedOffer };
  const value = quotes.public(await quotes.quote(selected, review));
  const accepted = { ...selected, ...value.renewalNotice, quoteAcceptance: value.quoteAcceptance, expectedTotal: value.expectedTotal };
  const updated = await quotes.quote(selected, { ...review, recurringRevisions: { [publishedSku]: reissued } });
  assert.throws(() => quotes.verify(updated, accepted), /starter_quote_refresh_required/);
  const result = await actions['checkout.create']!(accepted, { ...scope, async resolveCheckoutCatalogue() {
    events.push('page read');
    return { ok: true, value: { products: publishedOffer.quoteProducts }, recurringRevisions: publishedOffer.recurringRevisions };
  } });
  assert.deepEqual(result, { ok: false, code: 'starter_quote_refresh_required' });
  const stockRead = ["BEGIN READ ONLY; SET LOCAL statement_timeout = '1s'", 'SELECT clock_timestamp() AS at', 'ROLLBACK'];
  assert.deepEqual(events, ['page read', ...stockRead, 'BEGIN ISOLATION LEVEL READ COMMITTED', 'draft locked', 'starter-classic-v1', 'classic', 'ROLLBACK']);
});

test('published renewal review keeps the quoted edit deadline and distinguishes one-time merchandise from payable totals', async () => {
  const { db, actor, enableSignedTerms, listId, setPolicies } = freshQuoteFixture(undefined, publishedSku);
  setPolicies([await tenPercentPolicy(listId)]);
  enableSignedTerms();
  const quotes = createNativeQuoteService(db, unavailable, { current: 'fixture-only-acceptance-key-00000000000000' });
  const review = (editWindowHours: number) => ({ ...context, actor, ...publishedOffer,
    config: { ...config, subscriptionCreation: { ...config.subscriptionCreation, editWindowHours } } });
  for (const locale of config.market.locales) {
    const input = { cart: publishedCart, locale, acquisitionCapability: ACQUISITION_TERMS_CAPABILITY };
    const native = await quotes.quote(input, review(48));
    const value = quotes.public(native);
    const wire = managedOperations['offer.validate'].wire.parse(value);
    assert.equal(wire.oneTimeSubtotalMinor, 6000);
    assert.equal(wire.renewalSchedule?.editWindowHours, 48);
    assert.equal(value.totalMinor, 4560 + value.shippingMinor);
    assert.equal(value.secondTotalMinor, 5280 + value.renewalSchedule!.nextShippingMinor);
    assert.equal(value.renewalSchedule?.regularTotalMinor, 5400 + value.renewalSchedule!.regularShippingMinor);
    assert.ok(value.renewalNotice);
    const notice = value.renewalNotice.renderedDisclosure;
    assert.ok(notice.includes(isPolish(locale) ? '48 godz.' : '48 hours'));
    assert.ok(notice.includes(isPolish(locale) ? 'Po aktywacji' : 'After activation'));
    assert.ok(notice.includes(isPolish(locale) ? `${cart.cadenceDays} dniach od płatności` : `${cart.cadenceDays} days after payment`));
    assert.doesNotMatch(JSON.stringify(value.quote), /recurringBindings|recurringReview/);
    const accepted = { quoteAcceptance: native.token, expectedTotal: value.expectedTotal };
    const replay = await quotes.quote(input, review(24), native.snapshot);
    quotes.verify(replay, accepted);
    assert.deepEqual(quotes.public(replay).renewalNotice, value.renewalNotice);
    const changed = await quotes.quote(input, review(24));
    assert.notEqual(quotes.public(changed).renewalNotice?.disclosureVersion, value.renewalNotice.disclosureVersion);
    assert.throws(() => quotes.verify(changed, accepted), /starter_quote_refresh_required/);
  }
  const once = quotes.public(await quotes.quote({ cart: { ...publishedCart, mode: 'one_time', cadenceDays: null } }, review(48)));
  assert.equal(once.oneTimeSubtotalMinor, undefined);
  assert.equal(once.renewalNotice, undefined);
  assert.equal(once.expectedTotal.amountMinor, 6000 + once.shippingMinor);
});

test('a quote uses the database time and keeps an explicit time', async () => {
  const future = '2040-01-01T00:00:00.000123Z', past = '1999-01-01T00:00:00.000Z';
  const { db, actor, setDatabaseTime, listId, setPolicies } = freshQuoteFixture();
  setPolicies([await tenPercentPolicy(listId)]);
  const quotes = createNativeQuoteService(db, unavailable);
  const input = { ...payload, cart: { ...cart, mode: 'one_time', cadenceDays: null } }, scope = { ...context, actor };
  const editor = () => editorQuotePorts(db, config).quotePort.createServerAuthoritativeQuote({
    mode: 'subscription', cadenceDays: cart.cadenceDays, promoCodes: [], lines: cart.lines,
  });
  const time = (quoted: { quote: { lines: { catalogFacts?: { atTime: string } | undefined }[] } }) => quoted.quote.lines[0]!.catalogFacts?.atTime;
  setDatabaseTime(future);
  const quoted = await quotes.quote(input, scope);
  assert.deepEqual([quoted.atTime, time(quoted.snapshot), time(await editor())], [future, future, future]);
  // The fixture price starts in 2000, so an earlier database time refuses it.
  setDatabaseTime(past);
  await assert.rejects(quotes.quote(input, scope), { code: 'PRICE_NOT_CONFIGURED' });
  await assert.rejects(editor(), { code: 'PRICE_NOT_CONFIGURED' });
  const explicit = await quotes.quote(input, scope, undefined, '2035-01-01T00:00:00.000Z');
  assert.equal(time(explicit.snapshot), '2035-01-01T00:00:00.000Z');

  // Without a database time there is no quote and no answer from the application clock.
  const broken = freshQuoteFixture();
  const query = async (sql: string, values?: unknown[]) => sql.includes('AS as_of') ? { rows: [] } : broken.db.query(sql, values);
  await assert.rejects(createNativeQuoteService({ query } as never, unavailable).quote(input, { ...context, actor: broken.actor }), (error: unknown) => {
    assert.equal(quoteFailure(error), 'starter_quote_unavailable');
    return true;
  });
});

test('editor quote retains the digest of a policy originally signed with an open end', async () => {
  const { db, listId, setPolicies } = freshQuoteFixture();
  const policy = await tenPercentPolicy(listId);
  const editorQuote = () => editorQuotePorts(db, config).quotePort.createQuote({
    mode: 'subscription', cadenceDays: cart.cadenceDays, promoCodes: [], lines: cart.lines,
  });
  setPolicies([policy]);
  const result = await editorQuote();
  assert.equal(result.quote.lines[0]!.unitPriceGross.amountMinor, 900);
  setPolicies([{ ...policy, closed_from_open: false }]);
  await assert.rejects(editorQuote(), (error: unknown) =>
    error instanceof CommerceQuoteError && error.code === 'PRICE_NOT_CONFIGURED'
      && error.details.reason === 'subscription_price_policy_original_tuple_unverified');
});

test('native bundle acceptance binds the revision and the physical allocations across replay', async () => {
  const owned = structuredClone(config), sku = cart.lines[0]!.sku;
  const card = { code: 'PAIR', title: { en: 'Pair', pl: 'Para' }, permittedPurchaseModes: ['one_time', 'subscription'] as const,
    contents: [{ sku, quantity: 2 }] };
  owned.offer.purchaseSelectionVersion = 2;
  owned.offer.bundleOffers = [card];
  owned.offer.shippingMinor = 0;
  owned.quote.acquisition.enabled = false;
  assertConfig(owned);
  let revision = '1', stock = 4;
  const stockTimes: string[] = [];
  const bundleId = '00000000-0000-4000-8000-000000000006';
  const physical = owned.offer.products[0]!.physical.primaryUnitIdentifier!;
  const { db, reprice } = freshQuoteFixture((sql, values) => {
    if (sql.includes('to_regprocedure')) return { rows: [{ installed: true }] };
    if (sql.includes('FROM public.catalog_bundles')) return { rows: [{
      code: card.code, id: bundleId, title: 'Pair', mode: values[3], region_code: owned.market.country,
      currency: owned.market.currency, target_price_minor: 7799, composition_constraint: {}, fulfillment_mode: 'virtual', revision,
      price_list_id: '00000000-0000-4000-8000-000000000004', price_id: '00000000-0000-4000-8000-000000000007',
    }] };
    if (sql.includes('JOIN public.catalog_bundle_components')) return { rows: [{
      bundle_id: bundleId, sku, quantity: 2, is_addon: false, sku_status: 'active', product_status: 'active',
      net_weight_g: 10, sellable_standalone: true, sellable_in_subscription: true, document_ready: true,
      reference_price_count: 1, reference_unit_price_minor: 3900, identifiers: [{ issuer: physical.issuer,
        kind: 'gtin', normalizedValue: physical.value, packKind: 'unit', packQuantity: 1, isPrimary: true }],
    }] };
    if (sql.includes('inventory_new_purchase_stock_read')) stockTimes.push(String(values[2]));
    if (sql.includes('inventory_new_purchase_stock_read')) return { rows: [{ response: [{ sku, stale: false,
      activeHolds: 0, safetyStock: 0, available: stock, renewalDemand: 0, source: 'provider', excludedOrderHolds: 0,
      availableForNewPurchases: stock }] }] };
    assert.fail('unexpected checkout query');
  });
  reprice(3900);
  const keyring = { current: 'fixture-only-acceptance-key-00000000000000' };
  const quotes = createNativeQuoteService(db, unavailable, keyring);
  const actor = { ...context, config: owned };
  const selection = { schemaVersion: 2 as const, configuration: owned.id,
    lines: [{ lineKey: 'pair', mode: 'one_time' as const, bundle: { code: card.code }, quantity: 2 }] };
  const input = { cart: selection };
  const quote = () => quotes.quote(input, actor);
  const boxAndExtra = { ...selection, lines: [{ ...selection.lines[0]!, quantity: 1 },
    { lineKey: 'extra', sku, mode: 'one_time' as const, quantity: 1 }] };
  const predicted = offerCapabilities(owned, { cart: boxAndExtra, payment: 'sandbox' });
  assert.equal(predicted.quote.eligibility, 'eligible');
  assert.equal(predicted.purchase.runtime, 'unknown');
  const boxed = await quotes.quote({ cart: boxAndExtra }, actor);
  assert.ok(checkQuoteResponseParity(quotes.public(boxed), boxAndExtra).ok);
  assert.deepEqual(boxed.projection.lines.map(line => line.bundleLineKey ?? line.lineKey), ['pair', 'pair', 'extra']);
  assert.equal(boxed.projection.renewalSchedule, undefined);
  // A proposal cannot verify the host's card account or installed writer.
  const external = offerCapabilities(owned, { cart: boxAndExtra, payment: 'provider' });
  assert.equal(external.quote.eligibility, 'unknown');
  assert.equal(external.purchase.runtime, 'unknown');
  assert.equal(external.purchase.missingBinding, 'grossBoxPayment');
  for (const lines of [selection.lines, [{ ...boxAndExtra.lines[0]!, quantity: 2 }, boxAndExtra.lines[1]!],
    [boxAndExtra.lines[0]!, { ...boxAndExtra.lines[1]!, quantity: 2 }]]) {
    assert.equal(offerCapabilities(owned, { cart: { ...selection, lines }, payment: 'provider' }).purchase.reason, 'v2_sandbox_only');
  }
  const net = structuredClone(owned);
  Object.assign(net.market, { country: 'US', currency: 'USD' });
  Object.assign(net.purchase, { taxBasis: 'tax_exclusive', taxExclusive: { mode: 'test' } });
  const excluded = offerCapabilities(net, { cart: boxAndExtra, payment: 'provider' });
  assert.equal(excluded.quote.reason, 'exclusive_tax');
  assert.equal(excluded.purchase.reason, 'exclusive_tax');
  let admissions = 0;
  const actions = composePurchaseCapabilities(db, {} as never, async () => { admissions++; return { allowed: false }; },
    {} as never, { predecessors: unavailable, keyring, channelKey: 'card_gateway', sandboxWrites: false });
  const externalHost = { ...pendingBindings(), actions, sandboxPayments: false };
  const fresh = { ...payload, cart: boxAndExtra, expectedTotal: quotes.public(boxed).expectedTotal, quoteAcceptance: boxed.token };
  const refused = { ok: false, code: 'purchase_mode_unavailable' };
  assert.deepEqual(await dispatchAction(externalHost, 'offer.validate', { cart: boxAndExtra }, actor), refused);
  assert.deepEqual(await dispatchAction(externalHost, 'checkout.create', fresh, actor), refused);
  assert.equal(admissions, 0);

  const coupon = { cart: boxAndExtra, promoCodes: ['SAVE'] };
  assert.equal(offerCapabilities(owned, { ...coupon, payment: 'sandbox' }).purchase.reason, 'starter_promotion_codes_unsupported');
  await assert.rejects(quotes.quote(coupon, actor), /starter_promotion_codes_unsupported/);

  // Stock freshness follows the application clock, also when the database is years ahead.
  const ahead = createNativeQuoteService({ query: async (sql: string, values?: unknown[]) =>
    databaseClock(sql, '2060-01-01T00:00:00.000000Z') ?? await db.query(sql, values) } as typeof db, unavailable, keyring);
  stockTimes.length = 0;
  await ahead.quote(input, actor);
  assert.ok(stockTimes.length > 0);
  for (const time of stockTimes) assert.ok(Math.abs(Date.parse(time) - Date.now()) < 60_000, time);

  const first = await quote();
  assert.ok(checkQuoteResponseParity(quotes.public(first), selection).ok);
  assert.deepEqual(first.projection.lines.map(line => line.unitMinor), [3900,3899,3900,3899]);
  const accepted = { quoteAcceptance: first.token, expectedTotal: { amountMinor: 15598, currency: 'XTS' } };
  quotes.verify(await quote(), accepted);
  revision = '2';
  const changed = await quote();
  assert.throws(() => quotes.verify(changed, accepted), /starter_quote_refresh_required/);
  stock = 3;
  await assert.rejects(quote(), /bundle_stock_unavailable/);
  delete owned.offer.bundleOffers;
  // A stored quote needs no clock.
  const timeless = createNativeQuoteService({ query: async (sql: string, values?: unknown[]) =>
    sql.includes('AS as_of') ? { rows: [] } : await db.query(sql, values) } as typeof db, unavailable, keyring);
  const replay = await timeless.quote(input, actor, first.snapshot);
  quotes.verify(replay, accepted);
  assert.deepEqual(replay.projection, first.projection);
});

test('native, replayed and fixture notices link to the configured account when the requested language is disabled', async () => {
  const { db } = freshQuoteFixture();
  const quotes = createNativeQuoteService(db, unavailable);
  const atTime = '2035-01-01T00:00:00.000Z';
  for (const defaultLocale of config.market.locales) {
    const owned = structuredClone(config);
    owned.market = { ...owned.market, locales: [defaultLocale], defaultLocale };
    const locale = ({ en: 'pl', pl: 'en' } as const)[defaultLocale];
    const input = { cart, locale, acquisitionCapability: ACQUISITION_TERMS_CAPABILITY };
    const native = await quotes.quote(input, { ...context, config: owned }, undefined, atTime);
    const replay = await quotes.quote(input, { ...context, config: owned }, native.snapshot, atTime);
    const fixture = await fixtureQuote(owned, cart, Date.parse(atTime), 0, undefined, { locale });
    assert.ok(fixture.ok);
    for (const value of [quotes.public(native), quotes.public(replay), fixture.value]) {
      assert.ok(value.renewalNotice?.renderedDisclosure.includes(routes.account[defaultLocale] + '#subscriptions'));
    }
  }
});

test('disabled acquisition refuses a remaining campaign before offering a subscription price', async () => {
  const owned = structuredClone(config);
  owned.quote.acquisition.enabled = false;
  const input = { cart, acquisitionCapability: ACQUISITION_TERMS_CAPABILITY };
  for (const active of [false, true]) {
    const quotes = createNativeQuoteService({ async query(sql, values) {
      assert.match(sql, /FROM public.commerce_promotion_definitions/);
      assert.deepEqual(values, [`demo-acquisition:${owned.id}`, owned.market.country]);
      return { rows: [{ active }] };
    } }, unavailable);
    await assert.rejects(quotes.quote(input, { ...context, config: owned }, undefined, '2035-01-01T00:00:00.000Z'),
      (error: unknown) => quoteFailure(error) === 'acquisition_terms_not_effective');
  }
});

test('fixture and native subscription quotes refuse a subtotal below the minimum payable', async () => {
  const { db } = freshQuoteFixture();
  const owned = structuredClone(config);
  owned.offer.products[0]!.unitPrice.amountMinor = 1053;
  owned.quote.acquisition.enabled = false;
  owned.quote.acquisition.minimumProductPayableMinor = 1001;
  const atTime = '2035-01-01T00:00:00.000Z';
  const input = { cart, acquisitionCapability: ACQUISITION_TERMS_CAPABILITY };
  const quotes = createNativeQuoteService(db, unavailable);
  await assert.rejects(quotes.quote(input, { ...context, config: owned }, undefined, atTime),
    (error: unknown) => error instanceof RangeError && quoteFailure(error) === 'starter_quote_unavailable');
  assert.deepEqual(await fixtureQuote(owned, cart, Date.parse(atTime)), { ok: false, code: 'starter_quote_unavailable' });

  owned.quote.acquisition.minimumProductPayableMinor = 1000;
  const native = await quotes.quote(input, { ...context, config: owned }, undefined, atTime);
  const fixture = await fixtureQuote(owned, cart, Date.parse(atTime));
  assert.ok(fixture.ok);
  assert.deepEqual(fixture.value.expectedTotal, { amountMinor: 1000, currency: 'XTS' });
  assert.deepEqual(fixture.value.expectedTotal, native.snapshot.quote.totalGross);
  assert.equal(fixture.value.discountMinor, 0);
  assert.equal(fixture.value.discountMinor, native.projection.discountMinor);
});

test('native inclusive quotes refuse reaching the never-free threshold while preserving explicit thresholds at equality', async () => {
  const { db, reprice } = freshQuoteFixture();
  const never = 2_147_483_647;
  const owned = structuredClone(config);
  owned.offer.shippingMinor = 500;
  owned.offer.minUnits = 1;
  owned.quote.acquisition.enabled = false;
  const once = { ...cart, mode: 'one_time' as const, cadenceDays: null, lines: [{ sku: cart.lines[0]!.sku, quantity: 1 }] };
  const atTime = '2035-01-01T00:00:00.000Z';
  const quotes = createNativeQuoteService(db, unavailable);

  owned.offer.freeShippingFromMinor = never;
  reprice(never - 1);
  const below = await quotes.quote({ cart: once }, { ...context, config: owned }, undefined, atTime);
  assert.equal(below.projection.shippingMinor, 500);

  reprice(never);
  await assert.rejects(quotes.quote({ cart: once }, { ...context, config: owned }, undefined, atTime),
    (error: unknown) => quoteFailure(error) === 'starter_quote_unavailable');

  // Explicit threshold at equality grants free delivery.
  owned.offer.freeShippingFromMinor = never - 1;
  reprice(never - 1);
  const explicit = await quotes.quote({ cart: once }, { ...context, config: owned }, undefined, atTime);
  assert.equal(explicit.projection.shippingMinor, 0);

  // Zero flat shipping at MAX_MINOR succeeds with 0 shipping.
  owned.offer.freeShippingFromMinor = never;
  owned.offer.shippingMinor = 0;
  reprice(never);
  const freeFlat = await quotes.quote({ cart: once }, { ...context, config: owned }, undefined, atTime);
  assert.equal(freeFlat.projection.shippingMinor, 0);
});

test('one-time coupon review survives V2 scheduling limits but refuses stale, recurring and net submissions before payment', async () => {
  const { db, actor, setCoupon, reprice } = freshQuoteFixture();
  const owned = structuredClone(config);
  owned.offer.purchaseSelectionVersion = 2;
  const scope = { ...context, actor, config: owned };
  const once = { ...cart, mode: 'one_time', cadenceDays: null };
  const promoCodes = ['SAVE'];
  setCoupon({ ...demoBundlePromotion(config.id, config.market.country), id: 'existing-code', trigger_type: 'coupon_code',
    code: 'SAVE', eligibility: {}, stacking_rule: 'exclusive', redemption_limit_global: 8 });
  const keyring = { current: 'fixture-only-acceptance-key-00000000000000' };
  let admitted = 0;
  const actions = composePurchaseCapabilities(db, {} as never, async () => { admitted++; return { allowed: false }; },
    {} as never, { predecessors: unavailable, keyring });
  const offered = offerCapabilities(owned, { cart: once, payment: 'provider', promoCodes });
  assert.equal(offered.operatorEdit.reason, 'v2_scheduling_unavailable');
  assert.equal(offered.quote.eligibility, 'eligible');
  assert.equal(offered.purchase.eligibility, 'eligible');
  assert.equal(offered.purchase.runtime, 'unknown');
  const input = { ...payload, cart: once, promoCodes };
  const quotes = createNativeQuoteService(db, unavailable, keyring);
  const review = quotes.public(await quotes.quote(input, scope));
  assert.equal(review.discountMinor, 50);
  assert.ok(review.quoteAcceptance);
  const accepted = { ...input, expectedTotal: review.expectedTotal, quoteAcceptance: review.quoteAcceptance };
  const submit = actions['checkout.create']!;
  reprice(1250);
  assert.deepEqual(await submit(accepted, scope), { ok: false, code: 'starter_quote_refresh_required' });
  reprice(1000);
  const us = structuredClone(owned);
  us.purchase.taxBasis = 'tax_exclusive';
  Object.assign(us.market, { country: 'US', currency: 'USD' });
  us.quote.acquisition.enabled = true;
  const subscription = { cart, acquisitionCapability: ACQUISITION_TERMS_CAPABILITY };
  // Hold cadence constant to isolate the net welcome-terms refusal across owned markets.
  const { set } = await import('../shared/subscription-offer.ts');
  const plan = us.subscriptionOffers.classic;
  plan.days = set(28);
  plan.defaultDays = 28;
  plan.bySku = { [cart.lines[0]!.sku]: [{ days: plan.days, quantities: set(1) }] };
  Object.assign(us.offer, { cadenceDays: [28], defaultCadenceDays: 28 });
  const usAddress = { country: 'US', subdivisionCode: 'NY' };
  const bindings = { ...pendingBindings(), actions };
  for (const [profile, proposal, code] of [
    [owned, { ...subscription, promoCodes }, 'starter_promotion_codes_unsupported'],
    [us, { cart: once, promoCodes }, 'starter_promotion_codes_unsupported'],
    [us, { ...subscription, cart: { ...cart, cadenceDays: 28 } }, 'subscription_intro_or_trial_unsupported'],
  ] as const) {
    const blocked = offerCapabilities(profile, { ...proposal, payment: 'provider' });
    assert.equal(blocked.quote.reason, code);
    assert.equal(blocked.purchase.eligibility, 'blocked');
    const refusal = { ok: false, code };
    const call = { ...scope, config: profile };
    const invalid = { ...payload, ...proposal, expectedTotal: review.expectedTotal, ...(profile === us && usAddress) };
    assert.deepEqual(await dispatchAction(bindings, 'offer.validate', proposal, call), refusal);
    assert.deepEqual(await dispatchAction(bindings, 'checkout.create', invalid, call), refusal);
  }
  assert.equal(admitted, 0);
  // Stop a matching review at the first gate after quote verification, before any order or payment.
  assert.deepEqual(await submit(accepted, scope), { ok: false, code: 'starter_attempt_limited' });
  assert.equal(admitted, 1);
});

test('fresh checkout enforces total shape, signed-verifier precedence and exact money', async t => {
  const now = Date.parse('2026-01-01T00:00:00Z');
  t.mock.timers.enable({ apis: ['Date'], now });
  const { db, actor, clientId, reads, reprice, enableSignedTerms } = freshQuoteFixture();
  const keyring = { current: 'fixture-only-acceptance-key-00000000000000' };
  const predecessors = { ...unavailable, eligibility: () => ({ resolve: async () => ({ clientId }) }) };
  const quotes = createNativeQuoteService(db, predecessors, keyring);
  let attempts = 0;
  const actions = composePurchaseCapabilities(db, {} as never, async () => { attempts++; return { allowed: false }; },
    {} as never, { predecessors, keyring });
  const actorContext = { ...context, actor };
  const submit = (input: Record<string, unknown>) => actions['checkout.create']!(input, actorContext);
  const expectedTotal = { amountMinor: 1000, currency: config.market.currency };
  const wrongCurrency = expectedTotal.currency === 'USD' ? 'EUR' : 'USD';
  const priceChanged = { ok: false, code: 'starter_quote_price_changed' };
  const refreshRequired = { ok: false, code: 'starter_quote_refresh_required' };
  for (const mode of ['one_time', 'subscription']) {
    const input = { ...payload, cart: { ...cart, mode, cadenceDays: mode === 'one_time' ? null : cart.cadenceDays },
      acquisitionCapability: ACQUISITION_TERMS_CAPABILITY, quoteAcceptance: 'invalid' };
    const before = reads();
    for (const value of [undefined, null, [], { ...expectedTotal, extra: true },
      ...[-1, 1.5, 2 ** 53, '1000'].map(amountMinor => ({ ...expectedTotal, amountMinor })),
      ...['pln', 'PLNX'].map(currency => ({ ...expectedTotal, currency }))]) {
      assert.deepEqual(await submit({ ...input, ...(value === undefined ? {} : { expectedTotal: value }) }),
        { ok: false, code: 'starter_expected_total_required' });
    }
    assert.equal(reads(), before);
    const observed = await quotes.quote(input, actorContext);
    const displayed = observed.snapshot.quote.totalGross;
    assert.equal(observed.terms, undefined);
    if (mode === 'subscription') {
      const current = { ...input, quoteAcceptance: null, expectedTotal: displayed };
      assert.deepEqual(await submit(current), { ok: false, code: 'subscription_disclosure_required' });
    }
    assert.deepEqual(await submit({ ...input, expectedTotal: { ...displayed, amountMinor: 0 } }), priceChanged);
    assert.deepEqual(await submit({ ...input, expectedTotal: { ...displayed, currency: wrongCurrency } }), priceChanged);
    reprice(1137);
    assert.deepEqual(await submit({ ...input, expectedTotal: displayed }), priceChanged);
    reprice(1000);
  }
  enableSignedTerms();
  const input = { ...payload, acquisitionCapability: ACQUISITION_TERMS_CAPABILITY };
  const reviewed = await quotes.quote(input, actorContext);
  assert.ok(reviewed.token);
  const money = reviewed.snapshot.quote.totalGross;
  const signed = { ...input, quoteAcceptance: reviewed.token, expectedTotal: money };
  const presented = quotes.public(reviewed);
  assert.ok(presented.renewalNotice);
  const { readCheckoutQuote } = await import('../shared/operation-types.ts');
  assert.deepEqual(readCheckoutQuote(JSON.parse(JSON.stringify(presented)))?.renewalSchedule, presented.renewalSchedule);
  const wrong = { ...presented.renewalNotice, renderedDisclosure: presented.renewalNotice.renderedDisclosure + '!' };
  assert.deepEqual(await submit({ ...signed, ...wrong }), { ok: false, code: 'subscription_disclosure_mismatch' });
  assert.deepEqual(await submit(signed), { ok: false, code: 'subscription_disclosure_required' });
  assert.deepEqual(await submit({ ...signed, expectedTotal: null, quoteAcceptance: 'invalid' }),
    { ok: false, code: 'starter_expected_total_required' });
  assert.deepEqual(await submit({ ...signed, expectedTotal: { ...money, amountMinor: money.amountMinor + 1 } }), refreshRequired);
  assert.deepEqual(await submit({ ...signed, expectedTotal: { ...money, currency: wrongCurrency } }), refreshRequired);
  reprice(1137);
  assert.deepEqual(await submit({ ...signed, quoteAcceptance: 'invalid' }), refreshRequired);
  t.mock.timers.setTime(now + 3_600_000);
  assert.deepEqual(await submit(signed), refreshRequired);
  assert.equal(attempts, 0);
});

test('fresh checkout compensates a rejected stock write before reading or reserving order items', async () => {
  const effects: string[] = [];
  const compensation: unknown[][] = [];
  const never: string[] = [];
  const stockLocks: unknown[][] = [];
  let inStockSeed = false;
  const driver = Object.assign(new Error('fulfillment_stock_current_idempotency_conflict'),
    { code: '23505', detail: 'openlup:stock_current:replay_conflict' });
  const { db, actor, clientId, orderId, validFrom } = freshQuoteFixture((sql, values) => {
    if (sql.includes('initial_checkout')) return { rows: [{ initial_checkout: true }] };
    if (sql.includes('FROM public.commerce_orders WHERE id=$1')) return { rows: [{
      id: orderId, client_id: clientId, status: 'pending_payment', created_at: validFrom,
    }] };
    if (sql.includes('commerce_register_order_destination')) { effects.push('destination'); return { rows: [{ result: {} }] }; }
    if (sql.startsWith('SELECT sku FROM public.fulfillment_stock_current')) return { rows: [] };
    if (sql === 'BEGIN') { inStockSeed = true; effects.push('stock_begin'); return { rows: [] }; }
    if (inStockSeed && sql.startsWith('SELECT 1 FROM public.fulfillment_stock_current')) { effects.push('stock_recheck'); return { rows: [] }; }
    if (inStockSeed && sql === 'ROLLBACK') { inStockSeed = false; effects.push('stock_rollback'); return { rows: [] }; }
    if (sql.includes('fulfillment_record_stock_current')) { effects.push('stock'); throw driver; }
    if (sql.includes('commerce_cancel_abandoned_purchase_checkout')) {
      effects.push('compensation');
      compensation.push(values);
      return { rows: [{ result: { cancelled: true } }] };
    }
    never.push(sql);
    throw new Error('unexpected checkout query');
  });
  const baseConnect = db.connect.bind(db);
  const trackedDb = {
    query: db.query.bind(db),
    async connect() {
      const client = await baseConnect();
      const rawQuery = client.query.bind(client);
      return {
        ...client,
        query: (sql: string, values?: unknown[]) => {
          if (typeof sql === 'string' && sql.includes('pg_advisory_xact_lock')) {
            effects.push('stock_lock');
            stockLocks.push(values ?? []);
          }
          return rawQuery(sql as never, values as never);
        },
        release: client.release.bind(client),
      };
    },
  } as unknown as Pool;
  const checkout: AcquisitionPredecessors['checkout'] = () => ({ async createOrderDraft({ idempotencyKey, quoteSnapshot }) {
    effects.push('create');
    return { contractVersion: quoteSnapshot.contractVersion, orderDraft: {
      orderId: `order_${orderId}`, status: 'draft', paymentStatus: 'not_started', idempotencyKey, quoteSnapshot, replayed: false,
    } };
  } });
  const actions = composePurchaseCapabilities(trackedDb, {} as never, async () => ({ allowed: true }), {} as never,
    { predecessors: { ...unavailable, checkout } });
  const oneTimeCart = { ...cart, mode: 'one_time', cadenceDays: null };
  const input = { ...payload, cart: oneTimeCart };
  const quote = await createNativeQuoteService(trackedDb, unavailable).quote(input, { ...context, actor });
  const result = await actions['checkout.create']!({ ...input, expectedTotal: quote.snapshot.quote.totalGross }, { ...context, actor });
  // Only the stock read before the draft, whose failure does not stop the checkout.
  assert.deepEqual(never, ["BEGIN READ ONLY; SET LOCAL statement_timeout = '1s'", 'ROLLBACK']);
  assert.deepEqual(result, { ok: false, code: 'starter_command_conflict' });
  assert.deepEqual(stockLocks, [[`starter-stock:${oneTimeCart.lines[0]!.sku}`]]);
  assert.deepEqual(effects, ['create', 'destination', 'stock_begin', 'stock_lock', 'stock_recheck', 'stock', 'stock_rollback', 'compensation']);
  assert.equal(compensation.length, 1);
  assert.deepEqual(compensation[0]?.slice(1, 3), [orderId, 'checkout_failed_before_dispatch']);
});

test('full-result admission covers exact/frozen unchanged base and add-ons, identity and installed-minimum drift', async () => {
  const { starterTermsAdmission } = await import('../host/editor-ports.ts');
  const { demoIdentifier } = await import('../host/editor-catalogue.ts');
  const { set, range } = await import('../shared/subscription-offer.ts');
  const configured = structuredClone(config);
  for (const plan of Object.values(configured.subscriptionOffers)) {
    plan.days = set(28,56); plan.defaultDays = 28;
    plan.bySku = Object.fromEntries(configured.subscriptionEditing.catalogue.map(product => [product.sku,[{ days: plan.days,quantities: range(1,99,1) }]]));
  }
  const sku = configured.offer.products[0]!.sku, extra = `${sku}-EXTRA`;
  const line = (sku: string,qty: number) => ({ sku,qty,variantId: demoIdentifier(configured,'sku',sku) });
  let minimum = String(configured.subscriptionOffers.classic.minimumBaseUnits),writes = 0;
  const db = { query: async (sql: string) => {
    if (!sql.trimStart().startsWith('SELECT')) writes++;
    if (sql.includes('FROM public.catalog_skus')) return { rows: [sku, extra].map(sku => ({ id: demoIdentifier(configured,'sku',sku), sku })) };
    return { rows: [{ value_text: minimum }] };
  } } as unknown as Pool;
  const terms = { subscriptionId: 'fixture',nominalPlanDays: 28,cadenceDays: 28,base: [line(sku,6)],addons: [line(extra,2)] };
  let available = 1, stale = false;
  const stockCalls: string[] = [];
  const stockDb = { query: async (sql: string, values?: unknown[]) => {
    if (sql.includes('FROM public.fulfillment_stock_current')) {
      assert.deepEqual(values, [`starter-demo:${configured.id}`, [sku]]);
      assert.match(sql, /ORDER BY sku FOR UPDATE/);
      stockCalls.push('lock');
      return { rows: [{ sku }] };
    }
    if (sql.includes('FROM public.subscription_lines')) return { rows: [
      { variant_id: terms.base[0]!.variantId, units: 6 }, { variant_id: terms.addons[0]!.variantId, units: 2 },
    ] };
    if (sql.includes('inventory_new_purchase_stock_read')) {
      stockCalls.push('read');
      return { rows: [{ response: [{ sku, source: 'provider', stale,
        availableForNewPurchases: available, activeHolds: 0, safetyStock: 0, available, renewalDemand: 0, excludedOrderHolds: 0 }] }] };
    }
    return db.query(sql);
  } } as unknown as Pool;
  const { editorQuotePorts } = await import('../host/editor-ports.ts');
  const review = editorQuotePorts(stockDb, configured).admitSubscriptionTerms;
  const increased = { ...terms, base: [line(sku, 7)] };
  await review(increased);
  assert.deepEqual(stockCalls, ['lock', 'read']);
  stale = true;
  await assert.rejects(async () => review(increased), /subscription_edit_inventory_unavailable/);
  stale = false; available = 0;
  await assert.rejects(async () => review(increased), /subscription_edit_inventory_unavailable/);
  stockCalls.length = 0;
  await review(terms);
  await review({ ...terms, addons: [line(extra, 1)] });
  assert.deepEqual(stockCalls, []);
  for (const mode of ['classic','sized'] as const) {
    const admit = starterTermsAdmission(db,configured,mode);
    await admit(terms);
    configured.subscriptionOffers[mode].bySku = { [sku]: [{ days: set(28,56),quantities: set(6) }],
      [extra]: [{ days: set(28,56),quantities: set(2) }] };
    for (const invalid of [{ ...terms,cadenceDays: 35 },{ ...terms,nominalPlanDays: 35 },
      { ...terms,base: [line(sku,7)] },{ ...terms,addons: [line(extra,3)] },
      { ...terms,base: [{ ...line(sku,6),variantId: demoIdentifier(configured,'sku','OTHER') }] }]) {
      await assert.rejects(async () => admit(invalid),/subscription_reprice_terms_not_admitted/);
    }
    minimum = '5'; await assert.rejects(async () => admit(terms),/subscription_reprice_terms_not_admitted/);
    minimum = String(configured.subscriptionOffers.classic.minimumBaseUnits);
  }
  assert.equal(writes,0);
});

function exactCatalogRefusal(refusal: { code: string; path?: string; fix?: string }) {
  return (error: unknown) => {
    assert.ok(error instanceof Error);
    const proto = Object.getPrototypeOf(error);
    if ('path' in refusal) {
      assert.deepStrictEqual(Reflect.ownKeys(proto), ['constructor']);
      assert.equal(proto.constructor.name, 'MixedProductDocumentError');
      assert.equal(Object.getPrototypeOf(proto), CommerceQuoteCatalogReadError.prototype);
    } else {
      assert.equal(proto, CommerceQuoteCatalogReadError.prototype);
    }
    const actual = Object.fromEntries(Reflect.ownKeys(error)
      .filter(key => key !== 'stack')
      .map(key => [key, Reflect.get(error, key)]));
    assert.deepStrictEqual(actual, { message: refusal.code, name: 'CommerceQuoteCatalogReadError', ...refusal });
    return true;
  };
}

function documentFixture() {
  const config = selectDemoConfiguration();
  const { id: revisionId, document: gramDocument } = editorDocuments(config)[0]!;
  const gram = gramDocument.variants[0]!;
  const sibling = { ...gram, skuId: 'f0000000-0000-4000-8000-000000000001', sku: 'LIQUID',
    physical: { netContent: { dimension: 'volume' as const, unit: 'openlup:ml', unscaled: '295735295625', scale: 12 },
      issuer: 'example:gtin', unitGtin: '5901234123457' } };
  const document = { ...gramDocument, variants: [gram, sibling] };
  const documentRevision = { id: revisionId, digest: documentDigest(document), productId: document.productId,
    schemaId: document.schemaVersion, revisionNo: document.revisionNo, sourceRef: document.sourceRef, documentRef: 'example:document' };
  const envelope: NeutralSkuEnvelopeV1 = { contractVersion: 'catalog.foundation.v1',
    product: { id: document.productId, slug: document.productSlug, primarySkuId: gram.skuId },
    sku: { id: gram.skuId, productId: document.productId, code: gram.sku, isAddon: false, assetRef: null,
      netContent: { unscaled: gram.physical.netWeightG, scale: 0, unit: 'openlup:g' },
      sellability: { status: 'active', subscription: true, oneTime: true } },
    documentRevision, identifiers: [{ issuer: gram.physical.issuer, normalizedValue: gram.physical.unitGtin,
      isPrimary: true, kind: 'gtin', packKind: 'unit', packQuantity: 1 }] };
  const operation = {};
  const mixed: MixedProductRead & { primaryUnitGtin: typeof gram.physical } = {
    operation, primaryUnitGtin: gram.physical,
    evidence: { operation, productId: document.productId, documentRevisionId: revisionId, documentDigest: documentRevision.digest,
      siblings: [{ skuId: sibling.skuId, sku: sibling.sku, netContent: structuredClone(sibling.physical.netContent),
        primaryUnitGtin: { issuer: sibling.physical.issuer, unitGtin: sibling.physical.unitGtin }, issuingDraft: {
        draftId: 'f0000000-0000-4000-8000-000000000002', revision: 1, commandKey: 'example:bottle', fingerprint: 'a'.repeat(64),
      } }] },
  };
  const quote = quoteDocumentVerifier(document.schemaVersion);
  const sized = (value: unknown, read?: typeof mixed) => verifySizedProductDocument(value, document.schemaVersion, {
    skuId: gram.skuId, sku: gram.sku, productId: document.productId, netWeightG: gram.physical.netWeightG,
    documentRevisionId: revisionId, documentDigest: documentRevision.digest,
  }, read);
  return { gram, gramDocument, sibling, document, documentRevision, envelope, mixed, quote, sized };
}

test('quote and sized verify the same mixed document for its gram selection', async () => {
  const { gram, document, envelope, mixed, quote, sized } = documentFixture();
  await quote(document, envelope, mixed);
  assert.deepEqual(sized(document, mixed), gram);
  const refusal = exactCatalogRefusal({ code: 'catalog_document_schema_invalid' });
  await assert.rejects(quote(document, envelope), refusal);
  assert.throws(() => sized(document), refusal);
});

type Fixture = ReturnType<typeof documentFixture>;
const badEvidence: Record<string, (fixture: Fixture) => void> = {
  operation: ({ mixed }) => { mixed.evidence.operation = {}; },
  product: ({ mixed }) => { mixed.evidence.productId = 'other'; },
  revision: ({ mixed }) => { mixed.evidence.documentRevisionId = 'other'; },
  id: ({ mixed }) => { mixed.evidence.siblings[0]!.skuId = 'other'; },
  code: ({ mixed }) => { mixed.evidence.siblings[0]!.sku = 'OTHER'; },
  duplicateId: ({ mixed }) => { mixed.evidence.siblings = [...mixed.evidence.siblings, { ...mixed.evidence.siblings[0]! }]; },
  duplicateCode: ({ sibling, document, documentRevision, mixed }) => {
    const skuId = 'f0000000-0000-4000-8000-000000000003';
    document.variants.push({ ...sibling, skuId });
    mixed.evidence.siblings = [...mixed.evidence.siblings, { ...mixed.evidence.siblings[0]!, skuId }];
    mixed.evidence.documentDigest = documentRevision.digest = documentDigest(document);
  },
  malformedRow: ({ mixed }) => { Reflect.deleteProperty(mixed.evidence.siblings[0]!, 'skuId'); },
  missing: ({ mixed }) => { mixed.evidence.siblings = []; },
  extra: ({ mixed }) => { mixed.evidence.siblings = [...mixed.evidence.siblings, { ...mixed.evidence.siblings[0]!, skuId: 'other', sku: 'OTHER' }]; },
  term: ({ mixed }) => { mixed.evidence.siblings[0]!.netContent.unscaled = '295735295626'; },
  gtin: ({ mixed }) => { mixed.evidence.siblings[0]!.primaryUnitGtin.unitGtin = '5901234123464'; },
  issuer: ({ mixed }) => { mixed.evidence.siblings[0]!.primaryUnitGtin.issuer = 'example:other'; },
  openArm: ({ sibling, document, documentRevision, mixed }) => {
    Object.assign(sibling.physical, { netWeightG: 1 });
    mixed.evidence.documentDigest = documentRevision.digest = documentDigest(document);
  },
};
for (const [name, mutate] of Object.entries(badEvidence)) test(`quote and sized refuse mixed document ${name}`, async () => {
  const fixture = documentFixture();
  mutate(fixture);
  const { document, envelope, mixed, quote, sized } = fixture;
  const refusal = exactCatalogRefusal({ code: 'catalog_document_schema_invalid', path: 'documentRevision',
    fix: 'Recover the admitted document and its revision.' });
  await assert.rejects(quote(document, envelope, mixed), refusal);
  assert.throws(() => sized(document, mixed), refusal);
});

test('application_document_path_is_byte_identical', async () => {
  const { gram, gramDocument, sibling, document, documentRevision, envelope, mixed, quote, sized } = documentFixture();
  Object.assign(sibling.physical, { extra: true });
  const digestRefusal = exactCatalogRefusal({ code: 'catalog_document_digest_mismatch', path: 'documentRevision.digest',
    fix: 'Replay the original document bytes and digest.' });
  await assert.rejects(quote(document, envelope, mixed), digestRefusal);
  assert.throws(() => sized(document, mixed), digestRefusal);
  const malformed = { ...gramDocument, variants: [{ ...gram, demandPerUnit: 0 }] };
  const legacySchemaRefusal = exactCatalogRefusal({ code: 'catalog_document_schema_invalid' });
  await assert.rejects(quote(malformed, envelope), legacySchemaRefusal);
  assert.throws(() => sized(malformed), legacySchemaRefusal);
  await assert.rejects(quote(gramDocument, envelope), exactCatalogRefusal({ code: 'catalog_document_digest_mismatch' }));
  assert.throws(() => sized(gramDocument), /subscription_reprice_sized_catalog_facts_unreadable/u);
  documentRevision.digest = documentDigest(gramDocument);
  await quote(gramDocument, envelope);
  assert.deepEqual(sized(gramDocument), gram);
});

test('published identity precedes digest and damage can be restored from retained evidence', async () => {
  const { quote, envelope } = documentFixture();
  const ref = envelope.documentRevision;
  ref.schemaId = 'fixture:product@1';
  const retained = { schemaId: ref.schemaId, documentRef: ref.documentRef, productSlug: envelope.product.slug,
    revisionNo: ref.revisionNo, authored: { names: ['Léon', '雪'], flags: [true, null] } };
  const hash = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');
  const saved = canonicalCatalogDraftJson(retained);
  ref.digest = hash(saved);
  const refusal = (digest: boolean) => (error: unknown) => {
    assert.ok(error instanceof CommerceQuoteCatalogReadError);
    assert.equal(Object.getPrototypeOf(error), CommerceQuoteCatalogReadError.prototype);
    assert.deepEqual(Reflect.ownKeys(error).filter(key => key !== 'stack'),
      ['message', 'code', 'name', 'path', 'observed', 'causeText', 'fix', 'recheck']);
    const code = digest ? 'catalog_document_digest_mismatch' : 'catalog_document_schema_invalid';
    assert.equal(error.message, code);
    assert.deepEqual(Object.fromEntries(Object.entries(error)), {
      code, name: 'CommerceQuoteCatalogReadError', path: digest ? 'documentRevision.digest' : 'documentRevision',
      observed: digest ? 'The canonical document has a different digest.' : 'The published document identity or encoding is invalid.',
      causeText: 'The stored document does not match the admitted revision.',
      fix: 'Restore the admitted revision from a verified backup.', recheck: 'Repeat the original quote.',
    });
    return true;
  };
  await quote(JSON.parse(saved), envelope);
  for (const replacement of [
    { schemaId: 'another' }, { productSlug: 'another' }, { revisionNo: 0 }, { revisionNo: ref.revisionNo + 1 },
    { revisionNo: 2_147_483_648 }, { documentRef: null }, { documentRef: 'wrong-but-hashed' },
  ]) {
    const damaged = { ...retained, ...replacement };
    ref.digest = hash(canonicalCatalogDraftJson(damaged));
    await assert.rejects(quote(damaged, envelope), refusal(false));
    ref.digest = '0'.repeat(64);
    await assert.rejects(quote(damaged, envelope), refusal(false));
  }
  ref.digest = hash(saved);
  await assert.rejects(quote({ ...retained, authored: { flags: [] } }, envelope), refusal(true));
  await quote(JSON.parse(saved), envelope);

  const emptyArray = (depth: number) => Array.from({ length: depth - 1 }).reduce<unknown>(inner => [inner], []);
  const withinDepth = { ...retained, authored: emptyArray(47) };
  ref.digest = hash(canonicalCatalogDraftJson(withinDepth));
  await quote(withinDepth, envelope);
  await assert.rejects(quote({ ...retained, authored: emptyArray(48) }, envelope), refusal(false));
  for (const authored of [Infinity, -0, { value: '\u0000' }, { value: '\ud800' }])
    await assert.rejects(quote({ ...retained, authored }, envelope), refusal(false));

  const empty = canonicalCatalogDraftJson({ ...retained, authored: '' });
  for (const bytes of [1_048_576, 1_048_577]) {
    const padding = bytes - Buffer.byteLength(empty, 'utf8');
    const value = 'é'.repeat(Math.floor(padding / 2)) + 'a'.repeat(padding % 2);
    const exact = canonicalCatalogDraftJson({ ...retained, authored: 'PLACEHOLDER' }).replace('PLACEHOLDER', value);
    assert.equal(Buffer.byteLength(exact, 'utf8'), bytes);
    ref.digest = hash(exact);
    if (bytes === 1_048_576) await quote(JSON.parse(exact), envelope);
    else await assert.rejects(quote(JSON.parse(exact), envelope), refusal(false));
  }
});

test('package editor reconstructs copies, immutable choices and loose repeats without changing order history', async () => {
  const { packageFromTemplate, sameBundleVersion } = await import('../host/bundle-editor.ts');
  const { expandCheckoutBundles } = await import('@openlup/platform/catalog');
  const mode = 'subscription' as const;
  const lines = [
    { mode, lineKey: 'pair', quantity: 2, bundle: { code: 'pick', choices: [{ sku: 'A', quantity: 2 }] } },
    { mode, lineKey: 'locked', quantity: 1, bundle: { code: 'locked', choices: [{ sku: 'A', quantity: 2 }] } },
    { mode, lineKey: 'fixed', quantity: 1, bundle: { code: 'fixed' } },
    { mode, lineKey: 'extra', quantity: 1, sku: 'A' },
  ];
  const offers = ['pick', 'locked', 'fixed'].map(code => ({
    mode, code, title: code, bundleId: code, priceId: 'price', revision: '1', targetPriceMinor: 7799,
    components: [{ sku: 'A', quantity: 2, unitPriceMinor: 3900 }],
    ...(code === 'fixed' ? {} : { choice: { groups: [{ quantity: 2, skus: ['A'] }], editable: code === 'pick', pricing: 'fixed' as const } }),
  }));
  const expanded = expandCheckoutBundles({ lines, offers });
  const retained = { purchaseSelection: { schemaVersion: 2 as const, configuration: 'demo', lines: expanded.lines },
    bundleAllocations: expanded.bundleAllocations,
    linePricing: expanded.lines.map((line, i) => ({ quoteLine: {}, unitAmountMinor: expanded.bundlePricing[i]?.unitGrossMinor ?? (line.sku === 'A' ? 3900 : 0) })) };
  const unchanged = structuredClone(retained);
  const pkg = packageFromTemplate(retained, ['pick'], 'XTS', ['pick', 'locked']);
  assert.deepEqual(pkg.bundles.map(item => item.editable), [true, false, false]);
  const prior = pkg.bundleRefs.get('pair')!;
  assert.ok(sameBundleVersion(prior, offers[0]!));
  for (const change of [{ revision: '2' }, { priceId: 'new-price' }, { bundleId: 'replaced' }]) {
    assert.equal(sameBundleVersion(prior, { ...offers[0]!, ...change }), false);
  }
  assert.deepEqual(pkg.cart.lines, [lines[3], ...lines.slice(0, 3)]);
  assert.equal(pkg.subtotal, 4 * 7799 + 3900);
  assert.deepEqual(retained, unchanged);
});

test('editBundle overrides servicing v2/acquisition flags and uses quoteProducts for published SKUs (UI-2)', async () => {
  const { editBundle } = await import('../host/bundle-editor.ts');
  const { expandCheckoutBundles } = await import('@openlup/platform/catalog');
  const owned = structuredClone(config);
  const published = { ...owned.offer.products[0]!, sku: 'PUBLISHED-LOOSE-SKU' };
  const baseSku = owned.offer.products[0]!.sku;
  const rule = [{ days: owned.subscriptionOffers.classic.days, quantities: range(1, 99, 1) }];
  owned.subscriptionOffers.classic = {
    ...owned.subscriptionOffers.classic,
    bySku: { ...owned.subscriptionOffers.classic.bySku, [baseSku]: rule, [published.sku]: rule },
  };
  const bundleId = '11111111-1111-4111-8111-111111111111';
  const subId = '22222222-2222-4222-8222-222222222222';
  const kit = {
    code: 'pick', title: { en: 'Pick', pl: 'Wybierz' }, permittedPurchaseModes: ['subscription'] as const,
    contents: { pricing: 'fixed' as const, groups: [{ quantity: 1, skus: [baseSku] }] },
  };
  owned.offer.bundleOffers = [kit];
  delete owned.offer.purchaseSelectionVersion;
  owned.quote.acquisition.enabled = true;
  const lines = [
    { mode: 'subscription' as const, lineKey: 'box', quantity: 1, bundle: { code: 'pick', choices: [{ sku: baseSku, quantity: 1 }] } },
    { mode: 'subscription' as const, lineKey: 'loose', quantity: owned.subscriptionOffers.classic.minimumBaseUnits, sku: published.sku },
  ];
  const expanded = expandCheckoutBundles({
    lines,
    offers: [{
      mode: 'subscription', code: 'pick', title: 'Pick', bundleId, priceId: 'price', revision: '1',
      targetPriceMinor: 3900, components: [{ sku: baseSku, quantity: 1, unitPriceMinor: 3900 }],
      choice: { groups: [{ quantity: 1, skus: [baseSku] }], editable: true, pricing: 'fixed' },
    }],
  });
  const template = {
    purchaseSelection: {
      schemaVersion: 2 as const, configuration: owned.id,
      lines: expanded.lines,
      subscription: { offerVersion: 'classic' as const, cadenceDays: owned.offer.defaultCadenceDays },
    },
    bundleAllocations: expanded.bundleAllocations,
    linePricing: expanded.lines.map(() => ({ quoteLine: {}, unitAmountMinor: 3900 })),
  };
  const db = {
    async query(sql: string) {
      const clock = databaseClock(sql);
      if (clock) return clock;
      if (sql.includes('FROM public.subscription_renewal_terms')) {
        return {
          rows: [{
            subscription_id: subId, currency_code: owned.market.currency, template,
            facts: { shippingMinor: 0, freeThresholdMinor: 0, discountBps: 0 },
            choices: { [bundleId]: true },
          }],
        };
      }
      if (sql.includes('FROM public.commerce_settings')) {
        return { rows: [{ value_text: String(owned.subscriptionOffers.classic.minimumBaseUnits) }] };
      }
      if (sql.includes('commerce_checkout_purchase_selection_v2')) return { rows: [{ installed: true }] };
      if (sql.includes('FROM public.catalog_bundles')) throw new Error('reached_bundle_expansion');
      return { rows: [] };
    },
  } as unknown as Parameters<typeof editBundle>[0];
  const request = {
    subscriptionId: subId, expectedTemplateVersion: 1, action: 'edit_checkout_bundle' as const,
    bundleLineKey: 'box', choices: [{ sku: baseSku, quantity: 1 }],
  };
  const read = async (packages: Map<string, { bundle?: { recurringTotal: { amountMinor: number; currency: string } } | null }>) => [{
    subscriptionId: subId, status: 'active', cadenceDays: owned.offer.defaultCadenceDays,
    nextCycleAt: '2030-01-15T00:00:00.000Z', editCutoffAt: '2030-01-12T00:00:00.000Z',
    templateVersion: 1, compositionConstraint: null, offerVersion: 'classic' as const,
    canEditUpcomingPackage: true, editBlockedReason: null,
    recurringTotal: packages.get(subId)?.bundle?.recurringTotal ?? null,
    lines: [],
  }];
  await assert.rejects(
    editBundle(db, {
      ...context, config: owned,
      actor: { customerRef: 'cust-1', principalRef: 'prin-1', operatorRef: null },
      quoteProducts: [...owned.offer.products, published],
    }, 'preview', request, undefined, read as never),
    { message: 'reached_bundle_expansion' },
  );
  await assert.rejects(
    editBundle(db, {
      ...context, config: owned,
      actor: { customerRef: 'cust-1', principalRef: 'prin-1', operatorRef: null },
    }, 'preview', request, undefined, read as never),
    { message: 'unknown_sku' },
  );
});

test('guest one_time quotes resolve canonical eligibility and promotion limit exhaustion maps to starter_quote_refresh_required', async () => {
  const seenEmails: string[] = [];
  const db = {
    query: async (sql: string) => {
      const clock = databaseClock(sql);
      if (clock) return clock;
      if (sql.includes('commerce_promotion_active_definitions')) return { rows: [{ result: [] }] };
      if (sql.includes('commerce_promotion_paid_order_counts')) return { rows: [{ result: { oneTime: 0, subscription: 0 } }] };
      if (sql.includes('commerce_promotion_redemption_counts')) return { rows: [] };
      if (sql.includes('FROM public.catalog_skus')) {
        return { rows: [{ sku: cart.lines[0]!.sku, status: 'active', sellable_standalone: true, sellable_in_subscription: true, price_minor: 1000, currency: config.market.currency }] };
      }
      if (sql.includes('FROM public.price_lists')) return { rows: [{ id: randomUUID(), currency: config.market.currency, region_code: config.market.country }] };
      if (sql.includes('FROM public.price_entries')) return { rows: [{ variant_id: randomUUID(), unit_price_minor: 1000 }] };
      if (sql.includes('FROM public.commerce_settings')) return { rows: [] };
      return { rows: [] };
    },
  } as unknown as Pool;
  const eligibility: AcquisitionPredecessors['eligibility'] = () => ({
    async resolve(email: string | null) {
      if (email) seenEmails.push(email);
      return { clientId: null, source: 'anonymous', matchKind: null };
    },
  });
  await createNativeQuoteService(db, { ...unavailable, eligibility }).quote(
    { ...payload, cart: { ...cart, mode: 'one_time', cadenceDays: null }, email: 'Guest+OneTime@Example.COM' },
    context,
  ).catch(() => undefined);
  assert.deepEqual(seenEmails, ['guest+onetime@example.com']);

  for (const sqlMessage of ['commerce_promotion_global_limit_reached', 'commerce_promotion_customer_limit_reached'] as const) {
    const { db: checkoutDb, actor: checkoutActor } = freshQuoteFixture(() => ({ rows: [] }));
    const actions = composePurchaseCapabilities(
      checkoutDb,
      {} as never,
      async () => ({ allowed: true }),
      {} as never,
      {
        predecessors: {
          ...unavailable,
          checkout: () => ({
            async createOrderDraft() {
              throw Object.assign(new Error(sqlMessage), { code: '40001' });
            },
          }),
        },
      },
    );
    const oneTimeCart = { ...cart, mode: 'one_time' as const, cadenceDays: null };
    const input = { ...payload, cart: oneTimeCart };
    const quote = await createNativeQuoteService(checkoutDb, unavailable).quote(input, { ...context, actor: checkoutActor });
    const result = await actions['checkout.create']!(
      { ...input, expectedTotal: quote.snapshot.quote.totalGross },
      { ...context, actor: checkoutActor, commandKey: crypto.randomUUID() },
    );
    assert.deepEqual(result, { ok: false, code: 'starter_quote_refresh_required' });
  }
});

test('native version cards admit one active code, preserve each eligible mode and replay without a live card', async t => {
  const { resolveBundleCards, matchesAdmittedBox } = await import('../host/bundle-cards.ts');
  const { resolveCheckoutBundles } = await import('@openlup/platform/catalog');
  const { bundleCards, saleBundleCards, bundleSlots, addBundle } = await import('../shared/cart-draft.ts');
  const owned = structuredClone(config), sku = cart.lines[0]!.sku;
  const fixed = { code: 'PAIR', title: { en: 'Pair', pl: 'Para' }, permittedPurchaseModes: ['one_time'] as const,
    contents: [{ sku, quantity: 2 }] };
  const family = { ...fixed, code: 'PICK', nativeVersions: ['PICK-A', 'PICK-B'], permittedPurchaseModes: ['one_time', 'subscription'] as const,
    contents: { pricing: 'fixed' as const, groups: [{ quantity: 2, skus: [owned.offer.products[1]!.sku] }] } };
  owned.offer.purchaseSelectionVersion = 2;
  owned.offer.shippingMinor = 0;
  owned.quote.acquisition.enabled = owned.features.acquisition = false;
  owned.offer.bundleOffers = [fixed, family];
  assertConfig(owned);
  for (const nativeVersions of [[], ['PICK-A', 'PICK-A'], ['PAIR'], ['bad code']]) {
    assert.throws(() => assertConfig({ ...owned, offer: { ...owned.offer, bundleOffers: [fixed, { ...family, nativeVersions }] } }));
  }
  assert.throws(() => assertConfig({ ...owned, offer: { ...owned.offer, bundleOffers: [{ ...fixed, nativeVersions: ['B'] }] } }));
  const original = JSON.stringify(owned);
  assert.deepEqual(bundleCards(owned), [fixed]);
  const other = owned.offer.products[1]!.sku;
  const capped = { ...fixed, contents: { pricing: 'fixed' as const, groups: [{ quantity: 2, skus: [sku, other] }],
    limits: { [sku]: 1, [other]: 1 } } };
  const cappedConfig = { ...owned, offer: { ...owned.offer, bundleOffers: [capped] } };
  assert.deepEqual(bundleSlots(capped), [[sku, other], [other, sku]]);
  assert.equal(addBundle(cappedConfig, emptyCart(cappedConfig), capped, 'one_time', [sku, sku]), undefined);
  const bundleId = '00000000-0000-4000-8000-000000000006';
  const physical = owned.offer.products[0]!.physical.primaryUnitIdentifier!;
  const target = { id: '00000000-0000-4000-8000-000000000007', bundle_id: bundleId, mode: 'any', target_price_minor: 7799 };
  let override = false, ambiguous = '', priceId = target.id, amount = target.target_price_minor;
  let revision = '1', expandedId = bundleId;
  let fallback = false, active = ['PICK-B'], recurring = true, reads = 0, currentCode = 'PICK-B';
  const { db, reprice, setDatabaseTime, actor: customer } = freshQuoteFixture((sql, values) => {
    if (sql.includes('AS derived,')) return { rows: [{ id: 'list', region_code: owned.market.country,
      effective: true, amount_basis: 'tax_inclusive', derived: false }] };
    if (sql.includes('s.sellable_standalone AS once')) return { rows: [{ sku, ready: true, once: true, recurring: true,
      identifiers: [{ issuer: physical.issuer, kind: 'gtin', normalizedValue: physical.value, packKind: 'unit', packQuantity: 1, isPrimary: true }],
      entries: [{ mode: 'one_time', kind: 'gross', amount: 3900 }, { mode: fallback ? 'any' : 'subscription', kind: 'gross', amount: 3900 },
        ...(ambiguous ? [{ mode: ambiguous, kind: 'net', amount: 3900 }] : [])] }] };
    if (sql.includes('FROM public.catalog_bundle_prices')) return { rows: override
      ? [target, { ...target, id: 'other', mode: 'subscription' }] : [target] };
    if (sql.includes('to_regprocedure')) return { rows: [{ installed: true }] };
    if (sql.includes('FROM public.catalog_bundles') && !sql.includes('catalog_bundle_prices')) {
      reads++;
      assert.deepEqual(values, [family.nativeVersions]);
      return { rows: active.map(code => ({ code, id: bundleId, revision: '1' })) };
    }
    if (sql.includes('FROM public.catalog_bundles')) return { rows: !recurring && values[3] === 'subscription' ? [] : [{
      code: currentCode, id: expandedId, title: 'Choose', mode: values[3], region_code: owned.market.country,
      currency: owned.market.currency, target_price_minor: amount, fulfillment_mode: 'virtual', revision,
      composition_constraint: { kind: 'choice', version: 1, data: { editable: true, pricing: 'fixed', groups: [{ quantity: 2, skus: [sku] }] } },
      price_list_id: '00000000-0000-4000-8000-000000000004', price_id: priceId,
    }] };
    if (sql.includes('JOIN public.catalog_bundle_components')) return { rows: [{
      bundle_id: expandedId, sku, quantity: 2, is_addon: false, sku_status: 'active', product_status: 'active',
      net_weight_g: 10, sellable_standalone: true, sellable_in_subscription: true, document_ready: true,
      reference_price_count: 1, reference_unit_price_minor: 3900, identifiers: [{ issuer: physical.issuer,
        kind: 'gtin', normalizedValue: physical.value, packKind: 'unit', packQuantity: 1, isPrimary: true }],
    }] };
    if (sql.includes('inventory_new_purchase_stock_read')) return { rows: [{ response: [{ sku, stale: false,
      activeHolds: 0, safetyStock: 0, available: 2, renewalDemand: 0, source: 'provider', excludedOrderHolds: 0,
      availableForNewPurchases: 2 }] }] };
    assert.fail('unexpected checkout query');
  });
  assert.equal(await resolveBundleCards(db, config), config);
  assert.equal(reads, 0);
  reprice(3900);
  const projected = await resolveBundleCards(db, owned);
  assertConfig(projected);
  assert.deepEqual(bundleCards(projected).map(card => card.code), ['PAIR', 'PICK-B']);
  assert.deepEqual(bundleCards(projected)[1]?.permittedPurchaseModes, family.permittedPurchaseModes);
  // Offered boxes use the database time unless the caller gives one.
  const databaseAt = '2040-01-01T00:00:00.000123Z', explicit = '2035-01-01T00:00:00.000Z', times: unknown[] = [];
  const observed = { query(sql: string, values: unknown[] = []) {
    if (sql.includes('FROM public.catalog_bundle_prices')) times.push(...values.filter(value => typeof value === 'string' && /^\d{4}-/.test(value)));
    return db.query(sql, values);
  } };
  setDatabaseTime(databaseAt);
  await resolveBundleCards(observed, owned);
  await resolveBundleCards(observed, owned, explicit);
  assert.deepEqual(times, [databaseAt, explicit]);
  const untimed = { async query(sql: string, values?: unknown[]) { return sql.includes('AS as_of') ? { rows: [] } : db.query(sql, values); } };
  assert.deepEqual(bundleCards(await resolveBundleCards(untimed, owned)), [fixed]);
  setDatabaseTime();
  override = true;
  assert.deepEqual(bundleCards(await resolveBundleCards(db, owned)), [fixed]);
  override = false;
  priceId = 'other';
  assert.deepEqual(bundleCards(await resolveBundleCards(db, owned)), [fixed]);
  priceId = target.id;
  amount++;
  assert.deepEqual(bundleCards(await resolveBundleCards(db, owned)), [fixed]);
  amount = target.target_price_minor;
  ambiguous = 'one_time';
  assert.deepEqual(bundleCards(await resolveBundleCards(db, owned)), [fixed]);
  ambiguous = 'subscription';
  assert.deepEqual(bundleCards(await resolveBundleCards(db, owned))[1]?.permittedPurchaseModes, ['one_time']);
  ambiguous = '';
  fallback = true;
  assert.deepEqual(bundleCards(await resolveBundleCards(db, owned))[1]?.permittedPurchaseModes, ['one_time']);
  fallback = false;
  const keyring = { current: 'fixture-only-acceptance-key-00000000000000' };
  const quotes = createNativeQuoteService(db, unavailable, keyring);
  const actions = composePurchaseCapabilities(db, {} as never, async () => ({ allowed: false }), {} as never,
    { predecessors: unavailable, keyring, sandboxWrites: true });
  const bindings = { ...pendingBindings(), actions, sandboxPayments: true, resolveBundleCards: (source: typeof config) => resolveBundleCards(db, source) };
  const server = createApplication(bindings, owned, 0).listen(0, '127.0.0.1');
  t.after(() => { server.close(); });
  await once(server, 'listening');
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/config`;
  const listed = async () => bundleCards((await (await fetch(url)).json()).config).map(card => card.code);
  assert.deepEqual(await listed(), ['PAIR', 'PICK-B']);
  const actor = { ...context, actor: customer, config: owned };
  const selection = (code: string, selected = sku) => ({ cart: { schemaVersion: 2, configuration: owned.id,
    lines: [{ lineKey: 'box', mode: 'one_time', bundle: { code, choices: [{ sku: selected, quantity: 2 }] }, quantity: 1 }] } });
  const input = selection('PICK-B');
  assert.ok(!JSON.stringify(projected).includes(target.id));
  const line = { ...input.cart.lines[0]!, mode: 'one_time' as const, quantity: 2 };
  const expansion = await resolveCheckoutBundles(db, { lines: [line], atTime: new Date().toISOString(),
    currency: owned.market.currency, regionCode: owned.market.country,
    readStock: async () => new Map([[sku, { stale: false, availableForNewPurchases: 4 }]]) });
  const matches = () => matchesAdmittedBox(bundleCards(projected)[1]!, line, expansion);
  assert.ok(matches());
  expansion.bundleAllocations.at(-1)!.priceId = 'other';
  assert.ok(!matches());
  const sale = structuredClone(owned);
  sale.purchase.deliveryAlignment = 'auto_align';
  const products = [{ ...owned.offer.products[0]!, permittedPurchaseModes: ['one_time' as const] }];
  const restricted = await resolveBundleCards(db, sale, undefined, undefined, undefined, products);
  const admittedCard = saleBundleCards(restricted, products)[1]!;
  assert.deepEqual(admittedCard.permittedPurchaseModes, ['one_time']);
  assert.equal(matchesAdmittedBox(admittedCard, line, expansion), false);
  assert.deepEqual(saleBundleCards(restricted, []), []);
  assert.equal(restricted.offer.products, sale.offer.products);
  // The live component is still published after leaving the seed configuration.
  const removed = structuredClone(sale);
  removed.offer.bundleOffers = [family];
  removed.offer.products = removed.offer.products.filter(item => item.sku !== sku);
  delete removed.purchase.stock.quantities[sku];
  assertConfig(removed);
  assert.deepEqual(bundleCards(await resolveBundleCards(db, removed)), []);
  const publishedOnly = await resolveBundleCards(db, removed, undefined, undefined, undefined, products);
  assert.deepEqual(saleBundleCards(publishedOnly, products), []);
  assertConfig(publishedOnly);
  const oneTimeOnly = structuredClone(sale);
  oneTimeOnly.offer.products = oneTimeOnly.offer.products.map(item => item.sku === sku ? products[0]! : item);
  assertConfig(oneTimeOnly);
  const broader = await resolveBundleCards(db, oneTimeOnly, undefined, undefined, undefined, sale.offer.products);
  assert.deepEqual(bundleCards(broader)[1]?.permittedPurchaseModes, ['one_time']);
  expansion.bundleAllocations.at(-1)!.priceId = target.id;
  assert.ok(matchesAdmittedBox(admittedCard, line, expansion));
  // Changing the distribution keeps the whole cart total but breaks both individual targets.
  expansion.bundlePricing[0]!.unitGrossMinor--;
  expansion.bundlePricing.at(-1)!.unitGrossMinor++;
  assert.ok(!matches());
  // Change only the second read. All four stale projections still have identical physical choices.
  for (const change of [
    () => { priceId = '00000000-0000-4000-8000-000000000008'; },
    () => { amount--; },
    () => { revision = '2'; },
    () => { expandedId = '00000000-0000-4000-8000-000000000009'; },
  ]) {
    const interleaved = { ...bindings, async resolveBundleCards(source: typeof config) {
      const current = await resolveBundleCards(db, source);
      change();
      return current;
    } };
    assert.deepEqual(await dispatchAction(interleaved, 'offer.validate', input, actor),
      { ok: false, code: 'starter_quote_refresh_required' });
    priceId = target.id;
    amount = target.target_price_minor;
    revision = '1';
    expandedId = bundleId;
  }
  await assert.rejects(quotes.quote(selection('PICK-A'), actor), /purchase_mode_unavailable/);
  await assert.rejects(quotes.quote(selection('PICK'), actor), /purchase_mode_unavailable/);
  await assert.rejects(quotes.quote(selection('PICK-B', family.contents.groups[0]!.skus[0]), actor), /cart_invalid/);
  recurring = false;
  assert.deepEqual(bundleCards(await resolveBundleCards(db, owned))[1]?.permittedPurchaseModes, ['one_time']);
  const acceptedInput = { ...payload, ...input };
  const first = await quotes.quote(acceptedInput, actor);
  assert.deepEqual(first.projection.lines.map(line => line.unitMinor), [3900, 3899]);
  assert.ok((await dispatchAction(bindings, 'offer.validate', input, actor)).ok);
  const create = () => dispatchAction(bindings, 'checkout.create', { ...payload, ...input, quoteAcceptance: first.token,
    expectedTotal: { currency: owned.market.currency, amountMinor: 7799 } }, actor);
  // Matching the acceptance reaches the rate limit. Switching to a clone refuses before that gate.
  assert.deepEqual(await create(), { ok: false, code: 'starter_attempt_limited' });
  currentCode = 'PICK-A';
  active = [currentCode];
  assert.deepEqual(await listed(), ['PAIR', 'PICK-A']);
  assert.deepEqual(await create(), { ok: false, code: 'purchase_mode_unavailable' });
  currentCode = 'PICK-B';
  for (active of [[], ['PICK-A'], ['PICK-A','PICK-B']]) {
    assert.deepEqual(bundleCards(await resolveBundleCards(db, owned)), [fixed]);
    await assert.rejects(quotes.quote(input, actor), /purchase_mode_unavailable/);
  }
  const before = reads;
  assert.deepEqual((await quotes.quote(acceptedInput, actor, first.snapshot)).projection, first.projection);
  assert.equal(reads, before);
  active = ['PICK-B'];
  assert.deepEqual(await listed(), ['PAIR', 'PICK-B']);
  assert.equal(JSON.stringify(owned), original);
});
