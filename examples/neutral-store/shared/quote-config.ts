import { starterDiagnostic } from './refusals.ts';
import { contains, type SubscriptionOffer } from './subscription-offer.ts';
/** Application values; protocols and money algorithms remain package-owned. */
export interface QuoteConfiguration {
  policy: { revisionNo: number; effectiveFrom: string; channel: 'D2C' };
  document: { schemaId: string; revisionNo: number; sourceRef: string };
  acquisition: {
    revision: string; label: string; enabled: boolean; effectiveFrom: string; effectiveTo: string | null;
    initialDiscountBps: number; delivery2DiscountBps: number; minimumProductPayableMinor: number;
    graduationCadenceDays: number;
    /** Operator approval for one retired, inactive database row. Never accept from the buyer. */
    retiredVersion?: string;
  };
}

export const demoPriceValidFrom = '2000-01-01T00:00:00.000Z';

export function demoAcquisitionPromotion(configuration: string, country: string, offer: QuoteConfiguration['acquisition'], schemaVersion: string) {
  const regionAvailability = [country];
  return { id: `demo-acquisition:${configuration}`, status: offer.enabled ? 'active' : 'paused', name: offer.label, code: null,
    trigger_type: 'automatic', discount_type: 'percentage', discount_value: offer.initialDiscountBps / 100,
    applies_to_kind: 'order_total', applies_to_payload: { cart_mode: 'subscription', acquisitionTerms: {
      schemaVersion, revision: offer.revision, delivery2DiscountBps: offer.delivery2DiscountBps } },
    stacking_rule: 'exclusive', eligibility: { first_subscription_purchase: true }, region_availability: regionAvailability,
    valid_from: offer.effectiveFrom, valid_to: offer.effectiveTo, redemption_limit_global: null, redemption_limit_per_customer: 1,
    promotion_engine_version: 'promotion-engine.v2', benefit_lane: 'product', benefit_kind: 'target_percentage',
    benefit_value_bps: offer.initialDiscountBps, benefit_value_minor: null, v2_mirror_of: null } as const;
}

/** The demonstration bundle is installed as a legacy promotion. */
export function demoBundlePromotion(configuration: string, country: string, validFrom = demoPriceValidFrom) {
  const regionAvailability = [country];
  const discountBps = 500;
  return { id: `demo-bundle:${configuration}`, name: 'Demo one-time bundle', status: 'active',
    trigger_type: 'automatic', code: null, discount_type: 'percentage', discount_value: discountBps / 100,
    applies_to_kind: 'order_total', applies_to_payload: { cart_mode: 'one_time' },
    stacking_rule: 'stackable_with_any', eligibility: { min_cart_minor: 12000 }, region_availability: regionAvailability,
    valid_from: validFrom, valid_to: null, promotion_engine_version: 'promotion-engine.v1',
    benefit_lane: 'product', benefit_kind: 'percentage', benefit_value_bps: discountBps, benefit_value_minor: null,
    v2_mirror_of: null, redemption_limit_global: null, redemption_limit_per_customer: null } as const;
}

export function assertQuoteConfiguration(config: QuoteConfiguration, plan: SubscriptionOffer): void {
  const { policy, document, acquisition: offer } = config;
  if (policy.channel !== 'D2C' || !Number.isSafeInteger(policy.revisionNo) || policy.revisionNo < 1
    || !Number.isFinite(Date.parse(policy.effectiveFrom)) || !document.schemaId.trim() || !document.sourceRef.trim()
    || !Number.isSafeInteger(document.revisionNo) || document.revisionNo < 1
    || !offer.revision.trim() || !offer.label.trim() || typeof offer.enabled !== 'boolean'
    || !Number.isFinite(Date.parse(offer.effectiveFrom))
    || (offer.effectiveTo !== null && (!Number.isFinite(Date.parse(offer.effectiveTo)) || Date.parse(offer.effectiveTo) <= Date.parse(offer.effectiveFrom)))
    || !Number.isSafeInteger(offer.initialDiscountBps) || offer.initialDiscountBps <= 0 || offer.initialDiscountBps >= 10000
    || !Number.isSafeInteger(offer.delivery2DiscountBps) || offer.delivery2DiscountBps < 0 || offer.delivery2DiscountBps > 10000
    || !Number.isSafeInteger(offer.minimumProductPayableMinor) || offer.minimumProductPayableMinor < 1
    || (offer.retiredVersion !== undefined && (offer.enabled || !/^[0-9a-f]{64}$/.test(offer.retiredVersion)))
    || !contains(plan.days,offer.graduationCadenceDays)) throw starterDiagnostic('starter_quote_configuration_invalid');
}
