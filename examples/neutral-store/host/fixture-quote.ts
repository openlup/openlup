import { createHash } from 'node:crypto';
import { expandCheckoutBundles, type CheckoutBundleExpansion, type CheckoutBundleOffer } from '@openlup/platform/catalog';
import { evaluatePromos, evaluatePromotionAdjustmentsV2, promoEligibilityFailure, type PromoEvaluationCart } from '@openlup/core/promo';
import { ACQUISITION_TERMS_CAPABILITY, calculateIncludedVat, composeCommerceQuoteMoneyV2, planCommerceQuoteMoneyV2, quoteDigest,
  type CommerceQuoteMoneyV2Plan, type PlanCommerceQuoteMoneyV2Input } from '@openlup/platform/pricing';
import { assertGovernedSubscriptionOffer, GovernedSubscriptionPolicyError } from '@openlup/platform/subscriptions';
import { resolveThresholdShipping } from '@openlup/platform/shipping';
import type { QuoteNotAcceptableReason } from '@openlup/platform/storefront';
import { localRateTable, makeTaxQuoteRequest, verifyTaxQuoteResult } from '@openlup/platform/tax';
import type { StoreConfig } from '../shared/config.ts';
import { resolveLocale } from '../shared/locales.ts';
import { evaluateOffer, isRecord, parseCheckoutCart, validateCheckoutCart, type OfferEstimate, type OfferResult, type RenewalSchedule } from '../shared/offer.ts';
import { estimateOffer, reachesNeverFree } from '../shared/offer-estimate.ts';
import { demoAcquisitionPromotion, demoBundlePromotion } from '../shared/quote-config.ts';
import { projectBundleAllocation, makeRenewalSchedule, renewalNotice } from './quote-composition.ts';
import { projectStarterQuoteView } from './quote-view.ts';

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
function fixtureId(value: unknown) {
  const hex = digest(value);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

const unavailable = () => ({ ok: false as const, code: 'starter_quote_unavailable' });
const fixtureTaxClass = 'fixture:standard';
const fixtureJurisdiction = 'fixture:jurisdiction';
const taxLifetimeMs = 3_600_000;

async function exclusiveEvidence(market: string, planned: CommerceQuoteMoneyV2Plan, taxDate: string,
  destination: { snapshotRef: string; destinationDigest: string; policyRevision: string },
  rateTable: typeof localRateTable) {
  const { currency } = planned;
  const { policyRevision } = destination;
  const scope = { adapter: 'local-rate-table', adapterVersion: '1', accountRef: 'fixture:tax', mode: 'test' } as const;
  const coordinates = { jurisdiction: fixtureJurisdiction, taxKind: 'sales_tax' };
  const effective = { from: taxDate };
  const cell = { ...coordinates, level: 'country', sourcing: 'destination' } as const;
  const lines = planned.lines.map(({ lineKey, sku, mode, taxClassKey, assignmentRef }) =>
    ({ lineKey, sku, mode, taxClass: taxClassKey, assignmentRef }));
  const delivery = planned.winner.delivery.map(({ bucketKey, carrierRef, serviceRef, cost, separatelyStated, taxClassKey, assignmentRef }) =>
    ({ bucketKey, carrierRef, serviceRef, cost, separatelyStated, taxClass: taxClassKey, assignmentRef }));
  try {
    const input: Parameters<typeof makeTaxQuoteRequest>[1] = {
      scope, market, currency, purpose: 'estimate', taxDate, policyRevision, classMapRevision: planned.price.classMapRevision,
      destination: { snapshotRef: destination.snapshotRef, digest: destination.destinationDigest, policyRevision,
        address: { line1: '1 Example Lane', city: 'Example', postalCode: '00000', countryCode: 'XX' } },
      shipFromRef: 'fixture:origin', money: { ...planned.moneyInput, amountBasis: 'exclusive' }, lines, delivery,
      required: [
        ...lines.map(({ lineKey }) => ({ ...cell, target: { kind: 'line' as const, key: lineKey } })),
        ...delivery.map(({ bucketKey }) => ({ ...cell, target: { kind: 'delivery' as const, key: bucketKey } })),
      ],
      coverage: { schemaVersion: 1, accountRef: scope.accountRef, revision: 'fixture:coverage',
        declarations: [{ ...coordinates, effective, actorRef: 'fixture:tax', recordedAt: taxDate, status: 'registered' }] },
    };
    const request = makeTaxQuoteRequest(`fixture:${digest(input)}`, input);
    const table = rateTable({
      scope, market, currency, now: () => taxDate, rounding: 'half_up_largest_remainder',
      calculationLifetimeMs: taxLifetimeMs, validityWindowMs: taxLifetimeMs,
      rules: [{ ...coordinates, effective, taxClass: fixtureTaxClass, kind: 'rate', ratePercent: '7.5',
        ruleRef: 'fixture:rate', legalBasisRef: 'fixture:fictional-tax' }],
      registrations: [{ ...coordinates, effective, state: 'active', evidenceRef: 'fixture:registration' }],
    });
    const result = await table.quote(request);
    if (result.kind !== 'estimate' || verifyTaxQuoteResult(request, result)) return null;
    const { evidence, evidenceDigest } = result;
    return {
      coverageDigest: evidence.coverage.digest,
      composition: {
        verifiedMoney: result.money, feeLines: [],
        positions: evidence.positions.tax.map(({ cell, ratePercent: _rate, ...meta }) => ({
          ...meta, jurisdictionRef: cell.jurisdiction, level: cell.level, taxKind: cell.taxKind,
        })),
        taxEvidence: { kind: 'tax_calculation' as const, calculationId: fixtureId(evidence.calculationRef),
          evidenceDigest, taxDate: evidence.taxDate, expiresAt: evidence.expiresAt },
      },
    };
  } catch {
    return null;
  }
}

// The fixture composes discounts and delivery below, once for the whole basket.
type FixtureEstimate = Extract<OfferResult, { ok: false }>
  | { ok: true; quote: Omit<OfferEstimate, 'discountMinor' | 'shippingMinor' | 'totalMinor'> };
function fixtureBundles(config: StoreConfig): CheckoutBundleOffer[] {
  return (config.offer.bundleOffers ?? []).flatMap(card => card.permittedPurchaseModes.map(mode => {
    const choice = 'groups' in card.contents ? { pricing: card.contents.pricing, editable: false,
      groups: card.contents.groups.map(group => ({ quantity: group.quantity, skus: [...group.skus] })) } : undefined;
    const contents = 'groups' in card.contents
      ? card.contents.groups.flatMap(group => group.skus.map(sku => ({ sku, quantity: group.quantity })))
      : card.contents;
    const components = contents.map(item => ({ ...item, unitPriceMinor: estimateOffer(config, mode, [item]).lines[0]!.unitMinor }));
    const targetPriceMinor = card.fixtureTargetMinor ?? components.reduce((sum, item) => sum + item.unitPriceMinor * item.quantity, 0);
    return { code: card.code, title: card.title[config.market.defaultLocale], mode, bundleId: fixtureId(card.code),
      priceId: fixtureId([card.code, mode, targetPriceMinor]), revision: digest(card), components, targetPriceMinor,
      ...(choice ? { choice } : {}) };
  }));
}

function fixtureEstimate(config: StoreConfig, input: unknown): FixtureEstimate {
  if (!isRecord(input) || input.schemaVersion !== 2) return evaluateOffer(config, input);
  const parsed = validateCheckoutCart(config, input);
  if (!parsed.ok) return parsed;
  const { cart, selection } = parsed;
  if (!selection) return { ok: false, issues: [{ code: 'cart_invalid' }] };
  let expanded: CheckoutBundleExpansion | undefined;
  if (selection.lines.some(line => line.bundle)) {
    try { expanded = expandCheckoutBundles({ lines: selection.lines, offers: fixtureBundles(config) }); }
    catch { return { ok: false, issues: [{ code: 'cart_invalid' }] }; }
    const demand = new Map<string, number>();
    for (const item of expanded.lines) {
      const count = (demand.get(item.sku) ?? 0) + item.quantity;
      if (count > (config.purchase.stock.quantities[item.sku] ?? 0)) return { ok: false, issues: [{ code: 'purchase_mode_unavailable' }] };
      demand.set(item.sku, count);
    }
  }
  const physical = expanded?.lines ?? selection.lines.filter(line => !line.bundle);
  let modeDiscountMinor = 0;
  const lines = physical.map(line => {
    const estimate = estimateOffer(config, line.mode, [line]).lines[0]!;
    modeDiscountMinor += (estimate.baseUnitMinor - estimate.unitMinor) * line.quantity;
    const allocation = expanded?.bundleAllocations.find(item => item.lineKey === line.lineKey);
    const unitMinor = expanded?.bundlePricing.find(item => item.lineKey === line.lineKey)?.unitGrossMinor ?? estimate.unitMinor;
    return { ...estimate, lineKey: line.lineKey, mode: line.mode, ...projectBundleAllocation(allocation),
      unitMinor, lineMinor: unitMinor * line.quantity };
  });
  const subtotalMinor = lines.reduce((sum, line) => sum + line.lineMinor, 0);
  if (![subtotalMinor, modeDiscountMinor, ...lines.map(line => line.lineMinor)].every(Number.isSafeInteger)) {
    return { ok: false, issues: [{ code: 'amount_overflow' }] };
  }
  return { ok: true, quote: { purchaseSelection: selection, mode: cart.mode, cadenceDays: cart.cadenceDays,
    currency: config.market.currency, lines, subtotalMinor, modeDiscountMinor } };
}

export async function fixtureQuote(config: StoreConfig, cart: unknown, clock: number, shippingAdjustment = 0,
  rateTable = localRateTable, quoteOptions: {
    validUntil?: string | null; notAcceptableReason?: QuoteNotAcceptableReason | null; termsRevision?: string | null;
    locale?: 'en' | 'pl'; hasSubdivision?: boolean;
  } = {}) {
  const result = fixtureEstimate(config, cart);
  if (!result.ok) return { ok: false as const, code: result.issues[0]!.code };
  const { currency, mode, cadenceDays, subtotalMinor, modeDiscountMinor, purchaseSelection } = result.quote;
  const exclusive = config.purchase.taxBasis === 'tax_exclusive';
  const amountBasis = exclusive ? 'exclusive' : 'inclusive';
  const { vatRateBps, category, legalBasis } = config.purchase.tax;
  const taxClassKey = exclusive ? fixtureTaxClass : category;
  const jurisdictionRef = config.market.country;
  const acquisition = config.quote.acquisition;
  const taxDate = new Date(clock).toISOString();
  const acquisitionEnabled = mode === 'subscription' && acquisition.enabled;
  if (acquisitionEnabled && (clock < Date.parse(acquisition.effectiveFrom)
    || (acquisition.effectiveTo !== null && clock >= Date.parse(acquisition.effectiveTo)))) {
    return { ok: false as const, code: 'acquisition_terms_not_effective' };
  }
  const referenceProductMinor = subtotalMinor + modeDiscountMinor;
  if (!Number.isSafeInteger(referenceProductMinor) || subtotalMinor < acquisition.minimumProductPayableMinor) {
    return unavailable();
  }
  // The retained threshold policy accepts 32-bit product totals, including the undiscounted regular cycle.
  if (mode === 'subscription' && subtotalMinor > 2_147_483_647) return unavailable();
  // Fixture sessions start with no paid subscription history.
  const promotionCart: PromoEvaluationCart = { region_code: jurisdictionRef, cart_mode: mode, cart_subtotal_minor: subtotalMinor,
    shipping_amount_minor: config.offer.shippingMinor, client_orders_count: 0, applied_codes: [] };
  const initialOffer = demoAcquisitionPromotion(config.id, jurisdictionRef, acquisition, ACQUISITION_TERMS_CAPABILITY);
  const benefit = (valueBps: number, shippingMinor: number) => evaluatePromotionAdjustmentsV2({
    purchaseScope: 'subscription_initial', referenceProductMinor, currentProductMinor: subtotalMinor,
    shippingMinor, minimumProductPayableMinor: acquisition.minimumProductPayableMinor,
  }, [{
    promotionId: 'fixture:acquisition', name: acquisition.label, source: 'automatic', scopes: ['subscription_initial'],
    kind: 'target_percentage', lane: 'product', valueBps,
  }]);
  const acquisitionAdjustment = acquisitionEnabled && promoEligibilityFailure(initialOffer, promotionCart, taxDate) === null
    ? benefit(acquisition.initialDiscountBps, config.offer.shippingMinor).adjustments[0] : undefined;
  const bundleAdjustment = mode === 'one_time' && !config.soleStore ? evaluatePromos({
    now: taxDate, candidates: [demoBundlePromotion(config.id, jurisdictionRef)], cart: promotionCart,
  })[0] : undefined;
  const discountMinor = acquisitionAdjustment?.amountOffMinor ?? bundleAdjustment?.amount_off_minor ?? 0;
  const adjustmentRef = acquisitionAdjustment?.promotionId ?? bundleAdjustment?.promotion_id;
  const productPayableMinor = subtotalMinor - discountMinor;
  const { shippingMinor: flatShippingMinor, fixtureSubscriptionFreeShippingFromMinor } = config.offer;
  const freeShippingFromMinor = !exclusive && !purchaseSelection && mode === 'subscription'
    ? fixtureSubscriptionFreeShippingFromMinor ?? config.offer.freeShippingFromMinor
    : config.offer.freeShippingFromMinor;
  const shipping = clock < Date.parse(config.quote.policy.effectiveFrom) ? undefined : {
    version: 'shipping-threshold.v1' as const, currency, flatMinor: flatShippingMinor, freeThresholdMinor: freeShippingFromMinor,
  };
  if (reachesNeverFree(shipping, subtotalMinor)) return unavailable();
  const shippingMinor = (shipping && productPayableMinor < freeShippingFromMinor ? flatShippingMinor : 0) + shippingAdjustment;
  const assignmentRef = 'fixture:fiscal-profile';
  const deliverySelectionRef = 'fixture:delivery';
  const policyRevision = `fixture:${config.quote.policy.revisionNo}`;
  const destinationDigest = digest([assignmentRef, exclusive ? fixtureJurisdiction : jurisdictionRef]);
  const destination = { snapshotRef: fixtureId(destinationDigest), schemaVersion: 2 as const, destinationDigest, policyRevision };
  const lines: PlanCommerceQuoteMoneyV2Input['lines'] = result.quote.lines.map(({ sku, quantity, unitMinor, lineKey, mode: lineMode }, index) => ({
    lineKey: lineKey ?? sku, sourceOrdinal: index + 1, sku, quantity, unitBasisMinor: unitMinor,
    mode: lineMode ?? mode, amountKind: exclusive ? 'net' : 'gross', taxClassKey, assignmentRef,
  }));
  const baseline: PlanCommerceQuoteMoneyV2Input['baseline'] = {
    amountBasis, deliverySelectionRef, feeLines: [], delivery: shippingMinor === 0 ? [] : [{
      bucketKey: 'shipping', kind: 'shipping', amountMinor: shippingMinor, taxClassKey, assignmentRef,
      carrierRef: 'fixture:carrier', serviceRef: deliverySelectionRef, separatelyStated: true,
      cost: { ref: 'fixture:shipping', currency, amountMinor: shippingMinor },
    }],
  };
  const planInput: PlanCommerceQuoteMoneyV2Input = {
    currency, listBasis: amountBasis, engine: 'promotion-engine.v2', lines, baseline,
    price: { priceListRef: policyRevision, priceContextDigest: digest([config.id, mode, cadenceDays, lines]),
      priceEvidenceRef: 'fixture:owned-prices', classMapRevision: assignmentRef },
    ...(adjustmentRef === undefined ? {} : { selected: { ...baseline, adjustments: [{
      appliesTo: 'order_total', amountOffMinor: discountMinor, adjustmentRef, evidenceRef: adjustmentRef,
      target: { lineKeys: lines.map(line => line.lineKey) },
    }] } }),
  };
  const planned = planCommerceQuoteMoneyV2(planInput);
  if (planned.kind === 'refused') return unavailable();
  const facts = {
    catalogueEvidenceRef: 'fixture:owned-catalogue', mode,
    ...(cadenceDays === null ? {} : { cadence: { schemaVersion: 1 as const, kind: 'fixed_days' as const, days: cadenceDays } }),
    destination,
  };
  const paymentLimits = { profileRef: 'fixture:sandbox', revision: policyRevision, channelKey: 'sandbox', currency,
    minMinor: 1, maxMinor: Number.MAX_SAFE_INTEGER };
  const assembly = { planInput, allocationIds: planned.plan.components.flatMap(({ ref, allocations }) =>
    allocations.map(({ sequence }) => ({ ref, sequence, allocationId: fixtureId([ref, sequence]) }))) };
  let composed;
  if (exclusive) {
    const verified = await exclusiveEvidence(config.id, planned, taxDate, destination, rateTable);
    if (!verified) return unavailable();
    composed = composeCommerceQuoteMoneyV2({
      ...assembly, ...verified.composition, facts: { ...facts, coverageDigest: verified.coverageDigest, paymentLimits },
    });
  } else {
    const fiscalDigest = digest([destinationDigest, config.purchase.tax]);
    const resolution = { assignmentRef, policyRevision, sourceRef: legalBasis, effective: { from: taxDate } };
    composed = composeCommerceQuoteMoneyV2({
      ...assembly, facts: { ...facts, coverageDigest: fiscalDigest, paymentLimits },
      taxEvidence: { kind: 'fiscal_profile', calculationId: fixtureId([fiscalDigest, clock]), evidenceDigest: fiscalDigest,
        taxDate, expiresAt: new Date(clock + taxLifetimeMs).toISOString() },
      fiscal: planned.plan.components.flatMap(({ ref }) => ref.kind === 'merchandise' ? [{ ref, rateBps: vatRateBps }] : []),
      positions: planned.plan.components.flatMap(({ ref, preDiscountMinor }) => preDiscountMinor === 0 ? [] : [{ ref, position: {
        positionRef: `${ref.kind}:${ref.sourceOrdinal}`, jurisdictionRef, level: 'country', taxKind: 'vat',
        taxabilityReason: taxClassKey, ruleRef: legalBasis, resolution, resolutionDigest: digest(resolution),
      } }]),
    });
  }
  if (composed.kind === 'refused') return unavailable();
  const unsigned = { ...composed.money, contractVersion: 'commerce.v1', schemaVersion: 2,
    quoteId: fixtureId(composed.moneyDigest), status: 'estimate', moneyDigest: composed.moneyDigest } as const;
  const { payableMinor: totalMinor } = composed.money;
  // The installed inclusive quote splits original lines, the total discount, and shipping separately.
  const vat = (grossMinor: number) => calculateIncludedVat(grossMinor, vatRateBps).vatMinor;
  const taxMinor = exclusive ? composed.money.taxTotal : result.quote.lines.reduce((sum, line) => sum + vat(line.lineMinor), 0)
    - vat(discountMinor) + vat(shippingMinor);
  const validUntil = quoteOptions.validUntil !== undefined ? quoteOptions.validUntil : null;
  const locale = resolveLocale(quoteOptions.locale, config.market);
  const termsRevision = quoteOptions.termsRevision ?? config.legal.revision;
  const renewing = purchaseSelection ? result.quote.lines.filter(line => line.mode === 'subscription') : result.quote.lines;
  const groups = purchaseSelection?.subscription?.groups?.map(group => {
    const matched = renewing.filter(line => group.lineKeys.includes((line.bundleLineKey ?? line.lineKey)!));
    const productMinor = matched.reduce((sum, line) => sum + line.lineMinor, 0);
    const groupShippingMinor = shipping ? resolveThresholdShipping(shipping, productMinor).grossMinor : shippingMinor;
    return {
      cadenceDays: group.cadenceDays,
      lineKeys: matched.map(line => line.lineKey!),
      productMinor,
      shippingMinor: groupShippingMinor,
      totalMinor: productMinor + groupShippingMinor,
    };
  });
  const renewalSchedule: RenewalSchedule | undefined = mode === 'subscription' && cadenceDays !== null ? (groups ? {
    version: 1 as const, groups, changesAfterSecond: false, regularCadenceDays: cadenceDays,
    nextTotalMinor: groups[0]!.totalMinor, nextShippingMinor: groups[0]!.shippingMinor,
    regularTotalMinor: groups[0]!.totalMinor, regularShippingMinor: groups[0]!.shippingMinor,
    revision: digest([currency, !exclusive, totalMinor, taxMinor, shippingMinor, shipping ?? null, purchaseSelection, groups, result.quote.lines]),
  } : makeRenewalSchedule({
    currency, taxIncluded: !exclusive, taxMinor, totalMinor, lines: renewing, shippingMinor, shipping, cadenceDays,
    ...(purchaseSelection ? { selection: purchaseSelection } : {}),
    regularCadenceDays: acquisitionAdjustment ? acquisition.graduationCadenceDays : cadenceDays,
    nextProductMinor: acquisitionAdjustment ? benefit(acquisition.delivery2DiscountBps, 0).productPayableMinor
      : renewing.reduce((sum, line) => sum + line.lineMinor, 0),
  })) : undefined;
  const value = {
    ...result.quote,
    ...(renewalSchedule ? { renewalSchedule } : {}),
    discountMinor,
    shippingMinor,
    totalMinor,
    taxMinor,
    taxIncluded: !exclusive,
    ...(exclusive ? { productPayableMinor: composed.money.lines.reduce((net, line) => net + line.netMinor, 0) } : {}),
    quote: { ...unsigned, quoteDigest: quoteDigest('commerce.quote.v2', unsigned) },
    expectedTotal: { amountMinor: totalMinor, currency },
    // This marker is reproducible only for a matching scripted quote. It is not a native receipt.
    quoteAcceptance: purchaseSelection ? `fixture:${digest([purchaseSelection, composed.moneyDigest, renewalSchedule?.revision,
      termsRevision, ...result.quote.lines.flatMap(line => line.bundleRevision ? [line.bundleRevision] : [])])}` : null,
    ...(validUntil !== null ? { validUntil } : {}),
  };
  return {
    ok: true as const,
    value: {
      ...value,
      ...(renewalSchedule && (!exclusive || quoteOptions.hasSubdivision)
        ? { renewalNotice: renewalNotice(value, locale, termsRevision) } : {}),
      quoteView: projectStarterQuoteView({
        ...value,
        locale,
        taxIncluded: !exclusive,
        validUntil,
        termsRevision,
        notAcceptableReason: quoteOptions.notAcceptableReason ?? null,
      }),
    },
  };
}

/** Planning only. Never returns an acceptance token or authorizes a split or a live checkout. */
export async function previewCheckoutOptions(config: StoreConfig, input: unknown, clock: number) {
  const profile = { scope: 'fixture' as const, configuration: config.id, country: config.market.country,
    currency: config.market.currency, taxBasis: config.purchase.taxBasis, acquisition: config.quote.acquisition.enabled,
    selectionVersion: config.offer.purchaseSelectionVersion ?? 1 };
  const parsed = parseCheckoutCart(config.id, input);
  if (!parsed.ok) return { ...profile, code: parsed.issues[0]!.code, options: [] };
  const selection = parsed.selection;
  const mixed = selection?.subscription && selection.lines.some(line => line.mode === 'one_time');
  const orders = async (carts: unknown[]) => {
    const demand = new Map<string, number>();
    const summaries: { totalMinor: number; shippingMinor: number; recurringConsentRequired: boolean; disclosure: string | undefined }[] = [];
    for (const cart of carts) {
      const admitted = validateCheckoutCart(config, cart);
      if (!admitted.ok) return { code: admitted.issues[0]!.code };
      if (admitted.cart.mode === 'subscription' && config.purchase.taxBasis === 'tax_exclusive') {
        try {
          assertGovernedSubscriptionOffer({ pricingMode: 'net_fixed', cadenceDays: admitted.cart.cadenceDays ?? 0,
            hasAcquisitionTerms: config.quote.acquisition.enabled });
        } catch (error) {
          if (error instanceof GovernedSubscriptionPolicyError) return { code: error.code };
          throw error;
        }
      }
      const quote = await fixtureQuote(config, cart, clock, 0, localRateTable, { hasSubdivision: true });
      if (!quote.ok) return { code: quote.code };
      for (const line of quote.value.lines) {
        const count = (demand.get(line.sku) ?? 0) + line.quantity;
        const stock = config.purchase.stock.quantities[line.sku];
        if (stock === undefined || count > stock) return { code: 'stock_unavailable' };
        demand.set(line.sku, count);
      }
      summaries.push({ totalMinor: quote.value.totalMinor, shippingMinor: quote.value.shippingMinor,
        recurringConsentRequired: admitted.cart.mode === 'subscription',
        disclosure: quote.value.renewalNotice?.renderedDisclosure });
    }
    return { option: { orderCount: carts.length, orders: summaries } };
  };
  const single = await orders([input]);
  const options = single.option ? [single.option] : [];
  // A v1 alternative cannot preserve box choices or independent schedules.
  if (mixed && selection && !selection.subscription?.groups && !selection.lines.some(line => line.bundle)) {
    const separate = await orders((['subscription', 'one_time'] as const).map(mode => ({
      schemaVersion: 1, configuration: config.id, mode,
      cadenceDays: mode === 'subscription' ? selection.subscription!.cadenceDays : null,
      lines: selection.lines.flatMap(line => !line.bundle && line.mode === mode ? [{ sku: line.sku, quantity: line.quantity }] : []),
    })));
    if (separate.option) options.push(separate.option);
  }
  return { ...profile, ...(single.code ? { code: single.code } : {}), options,
    splitRequiresApproval: options.some(option => option.orderCount > 1) };
}
