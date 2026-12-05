import { createHash } from 'node:crypto';
import { evaluatePromos, evaluatePromotionAdjustmentsV2, promoEligibilityFailure, type PromoEvaluationCart } from '@openlup/core/promo';
import { ACQUISITION_TERMS_CAPABILITY, calculateIncludedVat, composeCommerceQuoteMoneyV2, planCommerceQuoteMoneyV2, quoteDigest,
  type PlanCommerceQuoteMoneyV2Input } from '@openlup/platform/pricing';
import type { StoreConfig } from '../shared/config.ts';
import { evaluateOffer } from '../shared/offer.ts';
import { demoAcquisitionPromotion, demoBundlePromotion } from '../shared/quote-config.ts';

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
function fixtureId(value: unknown) {
  const hex = digest(value);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

export function fixtureQuote(config: StoreConfig, cart: unknown, clock: number, shippingAdjustment = 0) {
  const result = evaluateOffer(config, cart);
  if (!result.ok) return { ok: false as const, code: result.issues[0]!.code };
  const { currency, mode, cadenceDays, subtotalMinor, modeDiscountMinor } = result.quote;
  const { vatRateBps, category: taxClassKey, legalBasis } = config.purchase.tax;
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
    return { ok: false as const, code: 'starter_quote_unavailable' };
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
  const destinationDigest = digest([assignmentRef, jurisdictionRef]);
  const fiscalDigest = digest([destinationDigest, config.purchase.tax]);
  const lines = result.quote.lines.map(({ sku, quantity, unitMinor }, index) => ({
    lineKey: sku, sourceOrdinal: index + 1, sku, quantity, unitBasisMinor: unitMinor,
    mode, amountKind: 'gross' as const, taxClassKey, assignmentRef,
  }));
  const baseline: PlanCommerceQuoteMoneyV2Input['baseline'] = {
    amountBasis: 'inclusive', deliverySelectionRef, feeLines: [], delivery: shippingMinor === 0 ? [] : [{
      bucketKey: 'shipping', kind: 'shipping', amountMinor: shippingMinor, taxClassKey, assignmentRef,
      carrierRef: 'fixture:carrier', serviceRef: deliverySelectionRef, separatelyStated: true,
      cost: { ref: 'fixture:shipping', currency, amountMinor: shippingMinor },
    }],
  };
  const planInput: PlanCommerceQuoteMoneyV2Input = {
    currency, listBasis: 'inclusive', engine: 'promotion-engine.v2', lines, baseline,
    price: { priceListRef: policyRevision, priceContextDigest: digest([config.id, mode, cadenceDays, lines]),
      priceEvidenceRef: 'fixture:owned-prices', classMapRevision: assignmentRef },
    ...(adjustmentRef === undefined ? {} : { selected: { ...baseline, adjustments: [{
      appliesTo: 'order_total', amountOffMinor: discountMinor, adjustmentRef, evidenceRef: adjustmentRef,
      target: { lineKeys: lines.map(line => line.lineKey) },
    }] } }),
  };
  const planned = planCommerceQuoteMoneyV2(planInput);
  if (planned.kind === 'refused') return { ok: false as const, code: 'starter_quote_unavailable' };
  const resolution = { assignmentRef, policyRevision, sourceRef: legalBasis, effective: { from: taxDate } };
  const composed = composeCommerceQuoteMoneyV2({
    planInput, allocationIds: planned.plan.components.flatMap(({ ref, allocations }) =>
      allocations.map(({ sequence }) => ({ ref, sequence, allocationId: fixtureId([ref, sequence]) }))),
    facts: { catalogueEvidenceRef: 'fixture:owned-catalogue', mode,
      ...(cadenceDays === null ? {} : { cadence: { schemaVersion: 1, kind: 'fixed_days', days: cadenceDays } }),
      destination: { snapshotRef: fixtureId(destinationDigest), schemaVersion: 2, destinationDigest, policyRevision },
      coverageDigest: fiscalDigest,
      paymentLimits: { profileRef: 'fixture:sandbox', revision: policyRevision, channelKey: 'sandbox', currency,
        minMinor: 1, maxMinor: Number.MAX_SAFE_INTEGER },
    },
    taxEvidence: { kind: 'fiscal_profile', calculationId: fixtureId([fiscalDigest, clock]), evidenceDigest: fiscalDigest,
      taxDate, expiresAt: new Date(clock + 3_600_000).toISOString() },
    fiscal: planned.plan.components.flatMap(({ ref }) => ref.kind === 'merchandise' ? [{ ref, rateBps: vatRateBps }] : []),
    positions: planned.plan.components.flatMap(({ ref, preDiscountMinor }) => preDiscountMinor === 0 ? [] : [{ ref, position: {
      positionRef: `${ref.kind}:${ref.sourceOrdinal}`, jurisdictionRef, level: 'country', taxKind: 'vat',
      taxabilityReason: taxClassKey, ruleRef: legalBasis, resolution, resolutionDigest: digest(resolution),
    } }]),
  });
  if (composed.kind === 'refused') return { ok: false as const, code: 'starter_quote_unavailable' };
  const unsigned = { ...composed.money, contractVersion: 'commerce.v1', schemaVersion: 2,
    quoteId: fixtureId(composed.moneyDigest), status: 'estimate', moneyDigest: composed.moneyDigest } as const;
  const { payableMinor: totalMinor } = composed.money;
  // The installed inclusive quote splits original lines, the total discount, and shipping separately.
  const vat = (grossMinor: number) => calculateIncludedVat(grossMinor, vatRateBps).vatMinor;
  const taxMinor = result.quote.lines.reduce((sum, line) => sum + vat(line.lineMinor), 0)
    - vat(discountMinor) + vat(shippingMinor);
  return { ok: true as const, value: { ...result.quote, discountMinor, shippingMinor, totalMinor, taxMinor, taxIncluded: true,
    quote: { ...unsigned, quoteDigest: quoteDigest('commerce.quote.v2', unsigned) },
    expectedTotal: { amountMinor: totalMinor, currency }, quoteAcceptance: null } };
}
