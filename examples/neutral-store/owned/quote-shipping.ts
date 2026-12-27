import { createQuoteShippingPromotions, type QuoteShippingPromotionsDeps } from '@openlup/platform/promotions';
import type { CreateQuoteRequest } from '@openlup/platform/pricing';
import type { StoreConfig } from '../shared/config.ts';

const defaultResolvers = new WeakMap<object, StoreConfig>();

export function ownsDefaultShipping(resolver: object, config: StoreConfig) {
  return defaultResolvers.get(resolver) === config;
}

/** Application-owned shipping composition; keep carrier configuration and adapters here. */
export function createQuoteShipping<Request extends CreateQuoteRequest & { visitorId?: string }>(
  config: StoreConfig,
  deps: Omit<QuoteShippingPromotionsDeps<Request>, 'commerceSettingsPort'>,
  resolver?: ReturnType<typeof createQuoteShippingPromotions<Request>>['resolveQuoteShippingPromotions'],
): ReturnType<typeof createQuoteShippingPromotions<Request>> {
  if (resolver) return { resolveQuoteShippingPromotions: resolver };
  const shipping = createQuoteShippingPromotions({ ...deps,
    commerceSettingsPort: { getShippingSettings: async () => ({ legacyFlatMinor: 0, policy: { version: 'shipping-policy.v1',
      current: { enabled: true, flatMinor: config.offer.shippingMinor, freeThresholdMinor: config.offer.freeShippingFromMinor,
        effectiveFrom: config.quote.policy.effectiveFrom } } }) } });
  const resolveQuoteShippingPromotions: typeof shipping.resolveQuoteShippingPromotions = async input => {
    // Saved delivery terms compare with "from this amount". Refuse orders that reach the "never free" sentinel (`shared/offer-estimate.ts`).
    const neverFree = 2_147_483_647;
    if (config.offer.shippingMinor > 0 && config.offer.freeShippingFromMinor === neverFree
      && input.subtotalGrossMinor >= neverFree && Date.parse(input.atTime) >= Date.parse(config.quote.policy.effectiveFrom)) {
      throw new Error('starter_quote_unavailable');
    }
    const result = await shipping.resolveQuoteShippingPromotions(input);
    const terms = result.shippingTerms;
    if (terms && terms.flatMinor > 0 && terms.freeThresholdMinor === neverFree && input.subtotalGrossMinor >= neverFree) {
      throw new Error('starter_quote_unavailable');
    }
    return result;
  };
  defaultResolvers.set(resolveQuoteShippingPromotions, config);
  return { resolveQuoteShippingPromotions };
}
