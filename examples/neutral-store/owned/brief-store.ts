import { catalogInternalGtin } from '@openlup/platform/catalog';
import type { StoreBrief } from '@openlup/platform/lifecycle';
import type { StoreConfig } from '../shared/config.ts';
import type { SubscriptionOffers } from '../shared/subscription-offer.ts';
import { range, set } from '../shared/policy.ts';

type StoreInput = Omit<StoreConfig, 'offer'> & { offer: Omit<StoreConfig['offer'], 'cadenceDays' | 'defaultCadenceDays'> };
/** The browser accepts no empty threshold, so a store without free delivery uses an amount that no order reaches. */
const neverFree = 2_147_483_647;
const portion = 40;
/** The type follows the languages in `owned/market.config.ts`, and a brief has English only. */
const english = { locales: ['en'], defaultLocale: 'en' } as unknown as Pick<StoreConfig['market'], 'locales' | 'defaultLocale'>;

/** Turns a checked brief into this store. `base` supplies every setting that a brief does not have. */
export function storeFromBrief(brief: StoreBrief, base: Omit<StoreInput, 'subscriptionEditing'>): StoreInput {
  const { store, brand, market, plans, shipping, target } = brief;
  // The brief has English only. The store serves English only; the second entry satisfies the shared type.
  const text = (value: string) => ({ en: value, pl: value });
  const days = plans ? set(...plans.cadencesDays as [number, ...number[]]) : set(30), defaultDays = plans?.defaultCadenceDays ?? 30;
  const sold = brief.products.filter(product => product.subscribable).map(({ sku }) => sku);
  const common = { days, defaultDays, minimumBaseUnits: 1, maximumUnits: 1782, maximumBaseLines: 12, maximumAddonLines: 12,
    bySku: Object.fromEntries(sold.map(sku => [sku, [{ days, quantities: range(1, 99, 1) }]])) };
  const subscriptionOffers: SubscriptionOffers = { classic: common, sized: common };
  const products = brief.products.map((product, index): StoreConfig['offer']['products'][number] => ({
    sku: product.sku, slug: product.slug, title: product.name,
    physical: { netContent: { dimension: 'mass', unit: 'openlup:g', unscaled: String(product.netWeightG), scale: 0 },
      // A product without a GS1 number gets one that is valid only inside this store.
      primaryUnitIdentifier: { scheme: 'gs1:gtin', issuer: store.id, value: product.gtin ?? catalogInternalGtin(index + 1) } },
    name: text(product.name), description: text(product.description), details: text(product.details),
    media: product.image ?? '/media/product.svg', mediaAlt: text(product.imageAlt ?? product.name),
    contents: product.contents, unitPrice: { amountMinor: product.priceMinor, currency: market.currency },
    permittedPurchaseModes: product.subscribable ? ['one_time', 'subscription'] : ['one_time'],
    ...(product.warning ? { prop65Warning: product.warning } : {}),
  }));
  const sizes = [...new Set(brief.products.map(product => product.netWeightG))] as [number, ...number[]];
  const lines = { maximumBaseLines: common.maximumBaseLines, maximumAddonLines: common.maximumAddonLines, maximumQuantity: 99 };
  return {
    ...base, id: store.id, mode: store.mode, soleStore: true, supportEmail: brand.supportEmail,
    ...(target.publicOrigin ? { publicOrigin: target.publicOrigin } : {}),
    brand: { name: brand.name, strapline: text(brand.strapline), description: text(brand.description) },
    theme: brand.colors,
    copy: { heroTitle: text(brand.hero.title), heroBody: text(brand.hero.body),
      offerTitle: text('Choose your products'), offerBody: text(plans ? 'Buy once, or subscribe and choose how often it arrives.' : 'Choose products and quantities.') },
    media: { hero: brand.hero.image ?? '/media/product.svg', heroAlt: text(brand.hero.alt) },
    market: { country: market.country, currency: market.currency, timezone: market.timezone, ...english },
    subscriptionOffers,
    // The brief has no introductory discount, so it stays off. The other fields must be valid even then.
    quote: { ...base.quote, document: { ...base.quote.document, sourceRef: 'store-brief-v1' },
      acquisition: { ...base.quote.acquisition, enabled: false, graduationCadenceDays: defaultDays } },
    renewal: { ...base.renewal, population: `store:${store.id}` },
    offer: { layout: 'cards', minUnits: 1, maxUnits: 12, shippingMinor: shipping.flatMinor,
      freeShippingFromMinor: shipping.freeFromMinor ?? neverFree,
      subscriptionDiscountBps: plans?.discountBps ?? 0, subscriptionRoundingQuantumMinor: 1, products },
    purchase: { ...base.purchase,
      recoveryMessage: { ...base.purchase.recoveryMessage, subject: text(`Complete your ${brand.name} order`),
        body: text('Use this private link to view your order and complete its payment.') },
      contact: { ...base.purchase.contact, acquisitionSource: 'store' },
      stock: { ...base.purchase.stock, quantities: Object.fromEntries(brief.products.map(({ sku, stock }) => [sku, stock])), syncRunId: 'store-brief-v1' },
      tax: { ...base.purchase.tax, legalBasis: 'Sales tax is not calculated. Test orders only.' } },
    legal: { ...base.legal, revision: 'brief-1' },
    features: { ...base.features, acquisition: false, research: false },
    subscriptionEditing: { minimumBaseUnits: 1, planDays: plans?.cadencesDays ?? [30], ...lines,
      sized: { offer: subscriptionOffers.sized, minimumCoreUnits: 1, maximumCoreLines: lines.maximumBaseLines,
        maximumAddonLines: lines.maximumAddonLines, maximumQuantity: lines.maximumQuantity,
        allowedCadences: plans?.cadencesDays ?? [30], maximumExclusions: 32, maximumCatalogExclusions: 32,
        fixedThroughCycle: 2, graduationCycle: 3, preferredSize: sizes[0], nominalSizes: sizes,
        portionModes: { full: { mode: 'full', factor: 1 }, reduced: { mode: 'reduced', factor: 0.5 } } },
      subject: { revision: 1, dailyNeed: portion / 2, currentExclusions: [], inheritedExclusions: [] },
      catalogue: products.map((product, index) => ({ ...product, groupKey: product.sku, demandPerUnit: portion, exclusions: [], isAddon: false,
        physicalSize: brief.products[index]!.netWeightG, stockQuantity: brief.products[index]!.stock })) },
  };
}
