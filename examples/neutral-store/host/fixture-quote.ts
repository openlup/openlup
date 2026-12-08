import { createHash } from 'node:crypto';
import { evaluatePromos, evaluatePromotionAdjustmentsV2, promoEligibilityFailure, type PromoEvaluationCart } from '@openlup/core/promo';
import { ACQUISITION_TERMS_CAPABILITY, calculateIncludedVat, composeCommerceQuoteMoneyV2, planCommerceQuoteMoneyV2, quoteDigest,
  type CommerceQuoteMoneyV2Plan, type PlanCommerceQuoteMoneyV2Input } from '@openlup/platform/pricing';
import type { QuoteNotAcceptableReason } from '@openlup/platform/storefront';
import { localRateTable, makeTaxQuoteRequest, verifyTaxQuoteResult } from '@openlup/platform/tax';
import type { StoreConfig } from '../shared/config.ts';
import { evaluateOffer } from '../shared/offer.ts';
import { demoAcquisitionPromotion, demoBundlePromotion } from '../shared/quote-config.ts';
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

export async function fixtureQuote(config: StoreConfig, cart: unknown, clock: number, shippingAdjustment = 0,
  rateTable = localRateTable, quoteOptions: { validUntil?: string | null; notAcceptableReason?: QuoteNotAcceptableReason | null; termsRevision?: string | null } = {}) {
  const result = evaluateOffer(config, cart);
  if (!result.ok) return { ok: false as const, code: result.issues[0]!.code };
  const { currency, mode, cadenceDays, subtotalMinor, modeDiscountMinor } = result.quote;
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
  // Fixture sessions start with no paid subscription history.
  const promotionCart: PromoEvaluationCart = { region_code: jurisdictionRef, cart_mode: mode, cart_subtotal_minor: subtotalMinor,
    shipping_amount_minor: config.offer.shippingMinor, client_orders_count: 0, applied_codes: [] };
  const initialOffer = demoAcquisitionPromotion(config.id, jurisdictionRef, acquisition, ACQUISITION_TERMS_CAPABILITY);
  const acquisitionAdjustment = acquisitionEnabled && promoEligibilityFailure(initialOffer, promotionCart, taxDate) === null
    ? evaluatePromotionAdjustmentsV2({ purchaseScope: 'subscription_initial', referenceProductMinor,
      currentProductMinor: subtotalMinor, shippingMinor: config.offer.shippingMinor,
      minimumProductPayableMinor: acquisition.minimumProductPayableMinor }, [{
      promotionId: 'fixture:acquisition', name: acquisition.label, source: 'automatic', scopes: ['subscription_initial'],
      kind: 'target_percentage', lane: 'product', valueBps: acquisition.initialDiscountBps,
    }]).adjustments[0]
    : undefined;
  const bundleAdjustment = mode === 'one_time' ? evaluatePromos({
    now: taxDate, candidates: [demoBundlePromotion(config.id, jurisdictionRef)], cart: promotionCart,
  })[0] : undefined;
  const discountMinor = acquisitionAdjustment?.amountOffMinor ?? bundleAdjustment?.amount_off_minor ?? 0;
  const adjustmentRef = acquisitionAdjustment?.promotionId ?? bundleAdjustment?.promotion_id;
  const productPayableMinor = subtotalMinor - discountMinor;
  const { freeShippingFromMinor, shippingMinor: flatShippingMinor } = config.offer;
  const shippingMinor = (clock < Date.parse(config.quote.policy.effectiveFrom) || productPayableMinor >= freeShippingFromMinor
    ? 0 : flatShippingMinor) + shippingAdjustment;
  const assignmentRef = 'fixture:fiscal-profile';
  const deliverySelectionRef = 'fixture:delivery';
  const policyRevision = `fixture:${config.quote.policy.revisionNo}`;
  const destinationDigest = digest([assignmentRef, exclusive ? fixtureJurisdiction : jurisdictionRef]);
  const destination = { snapshotRef: fixtureId(destinationDigest), schemaVersion: 2 as const, destinationDigest, policyRevision };
  const lines: PlanCommerceQuoteMoneyV2Input['lines'] = result.quote.lines.map(({ sku, quantity, unitMinor }, index) => ({
    lineKey: sku, sourceOrdinal: index + 1, sku, quantity, unitBasisMinor: unitMinor,
    mode, amountKind: exclusive ? 'net' : 'gross', taxClassKey, assignmentRef,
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
  const value = {
    ...result.quote,
    discountMinor,
    shippingMinor,
    totalMinor,
    taxMinor,
    taxIncluded: !exclusive,
    ...(exclusive ? { productPayableMinor: composed.money.lines.reduce((net, line) => net + line.netMinor, 0) } : {}),
    quote: { ...unsigned, quoteDigest: quoteDigest('commerce.quote.v2', unsigned) },
    expectedTotal: { amountMinor: totalMinor, currency },
    quoteAcceptance: null,
    ...(validUntil !== null ? { validUntil } : {}),
  };
  return {
    ok: true as const,
    value: {
      ...value,
      quoteView: projectStarterQuoteView({
        ...value,
        locale: config.market.defaultLocale,
        taxIncluded: !exclusive,
        validUntil,
        termsRevision: quoteOptions.termsRevision ?? config.legal.revision,
        notAcceptableReason: quoteOptions.notAcceptableReason ?? null,
      }),
    },
  };
}
