import { test } from 'node:test';
import { buildRoscaDisclosure } from '../shared/rosca-disclosure.ts';
import { projectStarterQuoteView } from '../host/quote-view.ts';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { toReportingNumber } from '@openlup/platform/storefront';
import type { OfferQuote } from '../shared/offer.ts';
import type { PromotionRow } from '@openlup/core/promo';
import { createDbBackedCommerceQuotePort, ACQUISITION_TERMS_CAPABILITY,
  type AcquisitionQuoteRequest, type QuoteShippingPromotionInput } from '@openlup/platform/pricing';
import { createQuotePromoDiscounts, createQuotePromotionV2,
  createQuoteAutomaticPromotions, createQuotePromotionCodeAdjustments, createQuoteShippingPromotions,
  type QuoteShippingPromotionsDeps, type CommercePromoDataPort } from '@openlup/platform/promotions';
import { configurations } from '../owned/store.config.ts';
import { createAcquisitionFinancialPolicy } from '../owned/acquisition-policy.ts';
import { createQuoteShipping as shipping } from '../owned/quote-shipping.ts';
import { guardQuoteShipping, makeRenewalSchedule, pricingPolicy, projectQuote } from '../host/quote-composition.ts';
import type { StoreConfig } from '../shared/config.ts';

// Synthetic offline facts; real package promotion and money algorithms run below.
const atTime = '2000-01-02T00:00:00.000Z';
// Pin the inputs covered by the byte transcript. An adopter can revise its live
// shipping policy without changing the historical example or its effective date.
function pinnedExample(source: StoreConfig): StoreConfig {
  const config = { ...source, market: { ...source.market }, purchase: { ...source.purchase }, offer: { ...source.offer },
    quote: { ...source.quote, policy: { ...source.quote.policy }, acquisition: { ...source.quote.acquisition } } };
  Object.assign(config.market, { country: 'ZZ', currency: 'XTS', locales: ['en', 'pl'], defaultLocale: 'en' });
  config.purchase.tax = { vatRateBps: 0, category: 'standard', legalBasis: 'Fictional local demonstration' };
  config.offer.shippingMinor = 640;
  config.offer.freeShippingFromMinor = 1000;
  config.quote.policy = { revisionNo: 1, channel: 'D2C', effectiveFrom: '2000-01-01T00:00:00.000Z' };
  config.quote.acquisition.minimumProductPayableMinor = 1;
  return config;
}
const demoProfiles = Object.values(configurations).map(pinnedExample);
assert.ok(demoProfiles.length, 'At least one store configuration is required');

test('the shipping example is independent of a later store policy, price threshold and market', () => {
  const current = Object.values(configurations)[0]!;
  const changed: StoreConfig = { ...current, market: { ...current.market, country: 'US', currency: 'USD' },
    offer: { ...current.offer, shippingMinor: 500, freeShippingFromMinor: 6000 },
    quote: { ...current.quote, policy: { ...current.quote.policy, revisionNo: 2, effectiveFrom: '2026-01-01T00:00:00.000Z' } } };
  assert.deepEqual(pinnedExample(changed), pinnedExample(current));
  assert.equal(changed.offer.freeShippingFromMinor, 6000);
});

function promotions(config: StoreConfig, kind: 'none' | 'product' | 'shipping' | 'acquisition'): PromotionRow[] {
  if (kind === 'none') return [];
  return [{ id: `fixture-${kind}`, name: kind, status: 'active', code: null, trigger_type: 'automatic',
    discount_type: kind === 'shipping' ? 'free_shipping' : 'percentage', discount_value: kind === 'acquisition' ? 24 : 10,
    applies_to_kind: 'order_total', stacking_rule: 'exclusive', eligibility: kind === 'acquisition' ? { first_subscription_purchase: true } : {},
    applies_to_payload: kind === 'acquisition' ? { cart_mode: 'subscription', acquisitionTerms: {
      schemaVersion: ACQUISITION_TERMS_CAPABILITY, revision: 'fixture-v1', delivery2DiscountBps: 1200 } } : {},
    region_availability: [config.market.country], valid_from: config.quote.policy.effectiveFrom, valid_to: null,
    redemption_limit_global: null, redemption_limit_per_customer: kind === 'acquisition' ? 1 : null,
    ...{ promotion_engine_version: 'promotion-engine.v2', benefit_lane: kind === 'shipping' ? 'shipping' : 'product',
      benefit_kind: kind === 'shipping' ? 'free_shipping' : 'target_percentage',
      benefit_value_bps: kind === 'acquisition' ? 2400 : 1000, benefit_value_minor: null, v2_mirror_of: null } }];
}

function dependencies(config: StoreConfig, rows: PromotionRow[], read = () => {}) {
  const promoDataPort: CommercePromoDataPort = {
    listActivePromotions: async () => { read(); return rows; },
    countPaidOrders: async () => { read(); return 0; },
    countPaidOrdersByMode: async () => { read(); return { oneTime: 0, subscription: 0 }; },
    redemptionCounts: async () => { read(); return new Map(); },
    deviceFirstOrderRedeemed: async () => { read(); return false; },
  };
  const acquisition = { financialPolicy: createAcquisitionFinancialPolicy(), capability: (input: AcquisitionQuoteRequest) => input.acquisitionCapability };
  const promotionCustomerSemantic = () => undefined;
  const promo = createQuotePromoDiscounts({ acquisition, promotionCustomerSemantic });
  const v2 = createQuotePromotionV2({ ...promo, acquisition, promotionCustomerSemantic,
    minimumProductPayableMinor: config.quote.acquisition.minimumProductPayableMinor });
  const automatic = createQuoteAutomaticPromotions<AcquisitionQuoteRequest>({ ...promo, ...v2, acquisition, resolveEmailEligibility: () => true });
  const codes = createQuotePromotionCodeAdjustments({ minimumProductPayableMinor: config.quote.acquisition.minimumProductPayableMinor });
  return { ...automatic, ...codes, promoDataPort };
}

function request(mode: 'one_time' | 'subscription'): AcquisitionQuoteRequest {
  return { mode, cadenceDays: mode === 'subscription' ? 28 : null, lines: [{ sku: 'ITEM', quantity: 1 }],
    promoCodes: [], acquisitionCapability: ACQUISITION_TERMS_CAPABILITY };
}

function quote<Request extends AcquisitionQuoteRequest>(config: StoreConfig, deps: QuoteShippingPromotionsDeps<Request>, unitPriceMinor: number,
  hook = shipping(config, deps)) {
  const tax = { included: true as const, country: config.market.country, ...config.purchase.tax };
  return createDbBackedCommerceQuotePort({
    taxProfile: tax, supportedTaxProfiles: [tax], regionCode: config.market.country, currency: config.market.currency,
    now: () => atTime, isStrictD1Quote: false, hasPromotionCodePort: false,
    quoteCatalogReadPort: { listQuoteCatalogItems: async () => [{ skuId: 'sku', skuCode: 'ITEM', variantId: 'variant',
      productSlug: 'item', netWeightG: 100, isAddon: false, sellability: { oneTime: true, subscription: true },
      documentRevision: { id: null, digest: null } }] },
    pricingResolverPort: { resolvePrice: async input => ({ variantId: input.variantId, mode: input.mode,
      currency: config.market.currency, unitPriceMinor, priceEntryId: 'price', priceListId: 'list', amountKind: 'gross',
      resolvedAt: atTime, matchedMinQty: 1 }) },
    lineContext: () => ({}), quoteContext: (input: Request) => () => ({ mode: input.mode, cadenceDays: input.cadenceDays ?? null, promoCodes: input.promoCodes }),
    ...deps, ...hook,
  });
}

test('default shipping quote bytes, threshold, promotions and retained terms are unchanged', async () => {
  for (const config of demoProfiles) {
    const transcript = [];
    for (const mode of ['one_time', 'subscription'] as const) {
      for (const amount of [999, 1000, 1001]) {
        const snapshot = await quote(config, dependencies(config, []), amount).createServerAuthoritativeQuote(request(mode), { pricingPolicy });
        assert.equal(snapshot.quote.totalGross.amountMinor, amount + (amount < 1000 ? 640 : 0));
        assert.deepEqual(snapshot.quote.context.shippingTerms, { version: 'shipping-threshold.v1', currency: config.market.currency,
          flatMinor: config.offer.shippingMinor, freeThresholdMinor: config.offer.freeShippingFromMinor });
        transcript.push(snapshot);
      }
    }
    for (const kind of ['product', 'shipping', 'acquisition'] as const) {
      const snapshot = await quote(config, dependencies(config, promotions(config, kind)), kind === 'shipping' ? 900 : 1100)
        .createServerAuthoritativeQuote(request(kind === 'acquisition' ? 'subscription' : 'one_time'), { pricingPolicy });
      assert.ok(snapshot.quote.discounts.length > 0);
      assert.equal(snapshot.quote.totalGross.amountMinor, kind === 'product' ? 1630 : kind === 'shipping' ? 900 : 1476);
      if (kind === 'acquisition') {
        assert.equal(snapshot.quote.context.acquisitionTerms?.delivery2DiscountBps, 1200);
        assert.equal(projectQuote(snapshot, config.quote.acquisition.minimumProductPayableMinor).secondTotalMinor, 1608);
      }
      transcript.push(snapshot);
    }
    // Hash JSON.stringify bytes, including ordering, omitted fields, all money and terms.
    assert.equal(createHash('sha256').update(JSON.stringify(transcript)).digest('hex'), '0528bd19da3dcb2e0f589904e23330148f3d831e2c96b77966d42406d2a65fd5');
  }
});

interface DestinationRequest extends AcquisitionQuoteRequest { checkout: Record<string, unknown> }
function offlineShipping(config: StoreConfig, deps: QuoteShippingPromotionsDeps<DestinationRequest>, io: { carrier: number }) {
  // An application binds this resolver inside its owned factory. Country admission
  // precedes the offline carrier and all promotion ports, including database reads.
  const resolver = async (input: QuoteShippingPromotionInput<DestinationRequest>) => {
    if (input.request.checkout.country !== config.market.country) throw new Error('fixture_country_unsupported');
    io.carrier++;
    const rateMinor = 720;
    return shipping({ ...config, offer: { ...config.offer, shippingMinor: rateMinor } }, deps)
      .resolveQuoteShippingPromotions(input);
  };
  return shipping(config, deps, resolver);
}

test('owned offline adapter rate reaches both quote totals and retains promotion and shipping terms', async () => {
  const config = demoProfiles[0]!;
  for (const mode of ['one_time', 'subscription'] as const) {
    let reads = 0;
    const io = { carrier: 0 };
    const deps = dependencies(config, promotions(config, 'product'), () => { reads++; });
    const hook = offlineShipping(config, deps, io);
    const port = quote<DestinationRequest>(config, deps, 1100, hook);
    const snapshot = await port.createServerAuthoritativeQuote({ ...request(mode), checkout: { country: config.market.country } }, { pricingPolicy });
    assert.equal(snapshot.quote.shippingGross?.amountMinor, 720);
    assert.equal(snapshot.quote.discountTotalGross.amountMinor, 110);
    assert.equal(snapshot.quote.totalGross.amountMinor, 1710);
    assert.equal(snapshot.quote.context.shippingTerms?.flatMinor, 720);
    assert.equal(snapshot.quote.context.shippingTerms?.freeThresholdMinor, 1000);
    assert.equal(io.carrier, 1);
    assert.ok(reads > 0);
  }
});

test('unsupported country refuses at the owned resolver boundary with zero carrier or data-port I/O', async () => {
  const config = demoProfiles[0]!;
  let reads = 0;
  const io = { carrier: 0 };
  const hook = offlineShipping(config, dependencies(config, [], () => { reads++; }), io);
  for (const mode of ['one_time', 'subscription'] as const) {
    await assert.rejects(hook.resolveQuoteShippingPromotions({ request: { ...request(mode), checkout: { country: 'UNSUPPORTED' } },
      options: { pricingPolicy }, regionCode: config.market.country, currency: config.market.currency,
      referenceProductMinor: 1100, subtotalGrossMinor: 1100, atTime }), /fixture_country_unsupported/);
  }
  assert.equal(reads, 0);
  assert.equal(io.carrier, 0);
});

test('the first invoice, second shipment and regular terms remain distinct across both review surfaces', async () => {
  const config = demoProfiles[0]!;
  const snapshot = await quote(config, dependencies(config, promotions(config, 'acquisition')), 1100)
    .createServerAuthoritativeQuote({ ...request('subscription'), cadenceDays: 56 }, { pricingPolicy });
  const result = projectQuote(snapshot, config.quote.acquisition.minimumProductPayableMinor, 28);
  assert.equal(result.totalMinor, 1476);
  assert.equal(result.secondTotalMinor, 1608);
  for (const locale of config.market.locales) {
    const terms = buildRoscaDisclosure({ quote: result, locale, legalRevision: 'test', money: String, cancelPath: '/account' });
    assert.match(terms.renderedDisclosure, /1608/);
    assert.match(terms.renderedDisclosure, /1100/);
    assert.match(terms.renderedDisclosure, /56/);
    assert.match(terms.renderedDisclosure, /28/);
    assert.doesNotMatch(terms.renderedDisclosure, /Recurring total: 1476|Kwota odnowienia: 1476/);
    assert.equal(result.renewalSchedule?.nextShippingMinor, 640);
    assert.equal(result.renewalSchedule?.regularShippingMinor, 0);
    const cart = projectStarterQuoteView({ ...result, locale });
    assert.equal(cart.disclosures.find(row => row.kind === 'regular')?.cadenceDays, 28);
    assert.notEqual(terms.disclosureVersion, buildRoscaDisclosure({
      quote: projectQuote(snapshot, config.quote.acquisition.minimumProductPayableMinor, 56),
      locale, legalRevision: 'test', money: String, cancelPath: '/account',
    }).disclosureVersion);
  }
});

test('USD delivery threshold applies separately to the initial order and each recurring basket', async () => {
  const config = structuredClone(demoProfiles[0]!);
  config.market.currency = 'USD';
  config.offer.freeShippingFromMinor = 6000;
  config.offer.shippingMinor = 640;
  for (const productMinor of [5999, 6000, 6001]) {
    const gross = productMinor + (productMinor < 6000 ? 640 : 0);
    const order = await quote(config, dependencies(config, []), productMinor)
      .createServerAuthoritativeQuote(request('one_time'), { pricingPolicy });
    assert.deepEqual(order.quote.totalGross, { currency: 'USD', amountMinor: gross });
    // The one-time item brings today's order above the threshold in all three cases.
    const renewal = makeRenewalSchedule({
      currency: 'USD', taxIncluded: true, taxMinor: 0, shippingMinor: 0, totalMinor: productMinor + 500,
      shipping: order.quote.context.shippingTerms, nextProductMinor: productMinor, cadenceDays: 28, regularCadenceDays: 28,
      lines: [{ sku: 'A', quantity: 1, unitMinor: productMinor }],
    });
    assert.equal(renewal.nextTotalMinor, gross);
    assert.equal(renewal.regularTotalMinor, gross);
  }
});

test('cart and consent separate each renewal, including bundle components and shipping', () => {
  const part = (lineKey: string, sku: string, unitMinor: number) => ({
    lineKey, sku, quantity: 1, mode: 'subscription' as const, unitMinor, baseUnitMinor: unitMinor, lineMinor: unitMinor,
  });
  const result = {
    mode: 'subscription', cadenceDays: 28, currency: 'USD', taxIncluded: true,
    subtotalMinor: 2400, discountMinor: 0, modeDiscountMinor: 0, shippingMinor: 0, totalMinor: 2400,
    lines: [part('single', 'A', 900), { ...part('a', 'A', 900), bundleLineKey: 'box', bundleIndex: 1 },
      { ...part('b', 'B', 400), bundleLineKey: 'box', bundleIndex: 1 }, { ...part('once', 'C', 200), mode: 'one_time' }],
    purchaseSelection: {
      schemaVersion: 2, configuration: 'test',
      lines: [{ lineKey: 'single', sku: 'A', quantity: 1, mode: 'subscription' },
        { lineKey: 'box', bundle: { code: 'PACK' }, quantity: 1, mode: 'subscription' },
        { lineKey: 'once', sku: 'C', quantity: 1, mode: 'one_time' }],
      subscription: { offerVersion: 'classic', cadenceDays: 28, groups: [
        { cadenceDays: 28, lineKeys: ['single'] }, { cadenceDays: 56, lineKeys: ['box'] },
      ] },
    },
    renewalSchedule: {
      version: 1, revision: 'a'.repeat(64), changesAfterSecond: false, regularCadenceDays: 28,
      nextTotalMinor: 1540, nextShippingMinor: 640, regularTotalMinor: 1540, regularShippingMinor: 640,
      groups: [{ cadenceDays: 28, lineKeys: ['single'], productMinor: 900, shippingMinor: 640, totalMinor: 1540 },
        { cadenceDays: 56, lineKeys: ['a', 'b'], productMinor: 1300, shippingMinor: 0, totalMinor: 1300 }],
    },
  } satisfies OfferQuote;
  for (const locale of demoProfiles[0]!.market.locales) {
    const cart = projectStarterQuoteView({ ...result, locale });
    const rows = cart.disclosures.filter(row => row.kind === 'renewal');
    assert.deepEqual(rows.map(row => [row.cadenceDays, toReportingNumber(row.recurringAmount!)]), [[28, 1540], [56, 1300]]);
    assert.match(rows[0]!.summary, /^A × 1 .*28 .*6[.,]40/u);
    assert.match(rows[1]!.summary, /^PACK × 1 \(A × 1, B × 1\) .*56 .*0[.,]00/u);
    assert.doesNotMatch(JSON.stringify(cart), /every delivery|w każdej paczce/iu);
    const notice = buildRoscaDisclosure({ quote: result, locale, legalRevision: 'test', money: String, cancelPath: '/account' });
    assert.match(notice.renderedDisclosure, /2400.*C × 1.*A × 1 .*28 .*1540 .*640.*PACK × 1 \(A × 1, B × 1\) .*56 .*1300 .*0/u);
    assert.match(notice.renderedDisclosure, /\/account/u);

    const net = { ...result, taxIncluded: false, taxMinor: 160, totalMinor: 2360, subtotalMinor: 2200,
      lines: result.lines.slice(0, 3), purchaseSelection: { ...result.purchaseSelection, lines: result.purchaseSelection.lines.slice(0, 2) } };
    const separate = projectStarterQuoteView({ ...net, locale });
    const consent = buildRoscaDisclosure({ quote: net, locale, legalRevision: 'test', money: String, cancelPath: '/account' });
    assert.equal(consent.pricingMode, 'net_fixed');
    assert.match(consent.renderedDisclosure, /2360.*28 .*1540 .*640.*56 .*1300/u);
    assert.match(consent.renderedDisclosure, /off-session card charges|automatyczne obciążenia karty/u);
    assert.match(consent.renderedDisclosure, /tax at each renewal|podatek przy każdym odnowieniu/u);
    assert.doesNotMatch(consent.renderedDisclosure + JSON.stringify(separate), /include (?:any )?tax|zawierają (?:ewentualny )?podatek/u);
    for (const row of separate.disclosures.filter(row => row.kind === 'renewal')) {
      assert.match(row.summary, /plus applicable tax|plus należny podatek/u);
    }
  }
  // Same SKU and price, different obligation. A swapped physical allocation invalidates consent.
  result.renewalSchedule.groups[0]!.lineKeys = ['a'];
  result.renewalSchedule.groups[1]!.lineKeys = ['single', 'b'];
  assert.throws(() => buildRoscaDisclosure({ quote: result, locale: demoProfiles[0]!.market.defaultLocale,
    legalRevision: 'test', money: String, cancelPath: '/account' }), /subscription_disclosure_mismatch/);
});

test('omitted free delivery threshold never grants free shipping at MAX_MINOR across quote shipping, renewal schedules and operator price previews', async () => {
  const { neverFreeFromMinor } = await import('../shared/offer-estimate.ts');
  const { comparePrice } = await import('../host/operator-composition.ts');
  assert.equal(neverFreeFromMinor, 2_147_483_647);
  const config = structuredClone(demoProfiles[0]!);
  config.offer.shippingMinor = 500;
  const runQuote = async (amount: number, threshold: number, shippingMinor = 500, quantity = 1) => {
    const owned = { ...config, offer: { ...config.offer, shippingMinor, freeShippingFromMinor: threshold } };
    const req = { ...request('one_time'), lines: [{ sku: 'ITEM', quantity }] };
    const deps = dependencies(owned, []);
    return quote(owned, deps, amount, guardQuoteShipping(owned, shipping(owned, deps))).createServerAuthoritativeQuote(req, { pricingPolicy });
  };
  assert.equal((await runQuote(neverFreeFromMinor - 1, neverFreeFromMinor)).quote.shippingGross?.amountMinor, 500);
  await assert.rejects(runQuote(neverFreeFromMinor, neverFreeFromMinor), /starter_quote_unavailable/u);
  await assert.rejects(runQuote(1_073_741_824, neverFreeFromMinor, 500, 2), /starter_quote_unavailable/u);
  // Preserved pre-1.23.0 owned/quote-shipping.ts wrappers (raw createQuoteShippingPromotions without the MAX_MINOR guard) still fail closed through guardQuoteShipping, including > MAX_MINOR overflow.
  const legacyOwned = { ...config, offer: { ...config.offer, shippingMinor: 500, freeShippingFromMinor: neverFreeFromMinor } };
  const legacyDeps = dependencies(legacyOwned, []);
  const legacyResolver = createQuoteShippingPromotions({
    ...legacyDeps,
    commerceSettingsPort: { getShippingSettings: async () => ({ legacyFlatMinor: 0, policy: { version: 'shipping-policy.v1',
      current: { enabled: true, flatMinor: legacyOwned.offer.shippingMinor, freeThresholdMinor: legacyOwned.offer.freeShippingFromMinor,
        effectiveFrom: legacyOwned.quote.policy.effectiveFrom } } }) },
  });
  assert.equal(
    (await quote(legacyOwned, legacyDeps, neverFreeFromMinor - 1, guardQuoteShipping(legacyOwned, legacyResolver))
      .createServerAuthoritativeQuote(request('one_time'), { pricingPolicy })).quote.shippingGross?.amountMinor,
    500,
  );
  await assert.rejects(
    quote(legacyOwned, legacyDeps, neverFreeFromMinor, guardQuoteShipping(legacyOwned, legacyResolver))
      .createServerAuthoritativeQuote(request('one_time'), { pricingPolicy }),
    /starter_quote_unavailable/u,
  );
  await assert.rejects(
    quote(legacyOwned, legacyDeps, 1_073_741_824, guardQuoteShipping(legacyOwned, legacyResolver))
      .createServerAuthoritativeQuote({ ...request('one_time'), lines: [{ sku: 'ITEM', quantity: 2 }] }, { pricingPolicy }),
    error => error instanceof Error && error.message === 'starter_quote_unavailable' && error.name !== 'ZodError',
  );
  // Pre-effectiveFrom quotes leave shippingTerms unset and are unaffected by the never-free guard.
  const futurePolicyOwned = { ...legacyOwned, quote: { ...legacyOwned.quote, policy: { ...legacyOwned.quote.policy, effectiveFrom: '2000-01-03T00:00:00.000Z' } } };
  const futureQuote = await quote(futurePolicyOwned, dependencies(futurePolicyOwned, []), neverFreeFromMinor,
    guardQuoteShipping(futurePolicyOwned, shipping(futurePolicyOwned, dependencies(futurePolicyOwned, []))))
    .createServerAuthoritativeQuote(request('one_time'), { pricingPolicy });
  assert.equal(futureQuote.quote.context.shippingTerms, undefined);
  assert.equal(futureQuote.quote.shippingGross?.amountMinor ?? 0, 0);
  // Custom shipping resolvers supplied to createQuoteShipping retain authority to override config.offer terms.
  let customCalled = 0;
  const customResolver = shipping(legacyOwned, legacyDeps, async input => {
    customCalled += 1;
    const base = await createQuoteShippingPromotions({
      ...legacyDeps,
      commerceSettingsPort: { getShippingSettings: async () => ({ legacyFlatMinor: 0, policy: { version: 'shipping-policy.v1',
        current: { enabled: true, flatMinor: 500, freeThresholdMinor: 6000, effectiveFrom: legacyOwned.quote.policy.effectiveFrom } } }) },
    }).resolveQuoteShippingPromotions(input);
    return base;
  });
  const customQuote = await quote(legacyOwned, legacyDeps, neverFreeFromMinor, guardQuoteShipping(legacyOwned, customResolver))
    .createServerAuthoritativeQuote(request('one_time'), { pricingPolicy });
  assert.equal(customCalled, 1);
  assert.equal(customQuote.quote.shippingGross?.amountMinor ?? 0, 0);
  assert.equal(customQuote.quote.context.shippingTerms?.freeThresholdMinor, 6000);
  // Explicit threshold at equality and above still grants free delivery.
  assert.equal((await runQuote(neverFreeFromMinor - 1, neverFreeFromMinor - 1)).quote.shippingGross?.amountMinor ?? 0, 0);
  assert.equal((await runQuote(neverFreeFromMinor, neverFreeFromMinor - 1)).quote.shippingGross?.amountMinor ?? 0, 0);
  // Zero flat shipping has no fee to waive.
  assert.equal((await runQuote(neverFreeFromMinor, neverFreeFromMinor, 0)).quote.shippingGross?.amountMinor ?? 0, 0);

  const neverTerms = { version: 'shipping-threshold.v1' as const, currency: config.market.currency, flatMinor: 500, freeThresholdMinor: neverFreeFromMinor };
  assert.throws(() => makeRenewalSchedule({
    currency: config.market.currency, taxIncluded: true, taxMinor: 0, shippingMinor: 500, totalMinor: neverFreeFromMinor,
    shipping: neverTerms, nextProductMinor: neverFreeFromMinor, cadenceDays: 28, regularCadenceDays: 28,
    lines: [{ sku: 'A', quantity: 1, unitMinor: neverFreeFromMinor }],
  }), /starter_quote_unavailable/u);
  assert.equal(makeRenewalSchedule({
    currency: config.market.currency, taxIncluded: true, taxMinor: 0, shippingMinor: 500, totalMinor: neverFreeFromMinor - 1,
    shipping: neverTerms, nextProductMinor: neverFreeFromMinor - 1, cadenceDays: 28, regularCadenceDays: 28,
    lines: [{ sku: 'A', quantity: 1, unitMinor: neverFreeFromMinor - 1 }],
  }).nextShippingMinor, 500);

  const policy = {
    revisionId: '00000000-0000-4000-8000-000000000001', revisionNo: 1,
    priceListId: '00000000-0000-4000-8000-000000000002', regionCode: config.market.country,
    currency: config.market.currency, channel: 'D2C', digest: 'a'.repeat(64),
    discountBps: 0, roundingQuantumMinor: 1, roundingRule: 'FLOOR_TO_QUANTUM' as const,
    effectiveFrom: atTime, effectiveTo: null, closedFromOpen: false,
  };
  const ctx = (threshold: number, shippingMinor = 500) => ({
    config: { ...config, offer: { ...config.offer, shippingMinor, freeShippingFromMinor: threshold } },
    actor: { customerRef: null, operatorRef: null }, commandKey: 'test',
  });
  assert.deepEqual(comparePrice(neverFreeFromMinor, policy, ctx(neverFreeFromMinor)),
    { base: neverFreeFromMinor, recurring: neverFreeFromMinor, shipping28: 500, shipping56: 500 });
  assert.deepEqual(comparePrice(1_500_000_000, policy, ctx(neverFreeFromMinor)),
    { base: 1_500_000_000, recurring: 1_500_000_000, shipping28: 500, shipping56: 500 });
  assert.deepEqual(comparePrice(neverFreeFromMinor - 1, policy, ctx(neverFreeFromMinor - 1)),
    { base: neverFreeFromMinor - 1, recurring: neverFreeFromMinor - 1, shipping28: 0, shipping56: 0 });
  assert.deepEqual(comparePrice(neverFreeFromMinor - 2, policy, ctx(neverFreeFromMinor - 1)),
    { base: neverFreeFromMinor - 2, recurring: neverFreeFromMinor - 2, shipping28: 500, shipping56: 0 });
});
