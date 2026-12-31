import type { StoreBrief } from '@openlup/platform/lifecycle/contracts';
import type { StoreConfig } from '../shared/config.ts';
import type { SubscriptionOffers } from '../shared/subscription-offer.ts';
import { range, set } from '../shared/policy.ts';

type StoreInput = Omit<StoreConfig, 'offer'> & { offer: Omit<StoreConfig['offer'], 'cadenceDays' | 'defaultCadenceDays'> };
/** The browser accepts no empty threshold. The largest one means that delivery is never free (`shared/offer-estimate.ts`). */
const neverFree = 2_147_483_647;
const portion = 40;
/** The type follows the languages in `owned/market.config.ts`, and a brief has English only. */
const english = { locales: ['en'], defaultLocale: 'en' } as unknown as Pick<StoreConfig['market'], 'locales' | 'defaultLocale'>;

/** Turns a checked brief into this store. The command gives each product a `gtin` first. `base` supplies every setting that a brief does not have. */
export function storeFromBrief(brief: StoreBrief, key: string, base: Omit<StoreInput, 'subscriptionEditing'>): StoreInput {
  const { store, brand, market, plans, shipping, target, tax, providers } = brief;
  // The brief has English only. The store serves English only; the second entry satisfies the shared type.
  const text = (value: string) => ({ en: value, pl: value });
  const days = plans ? set(...plans.cadencesDays as [number, ...number[]]) : set(30), defaultDays = plans?.defaultCadenceDays ?? 30;
  const sold = brief.products.filter(product => product.subscribable).map(({ sku }) => sku);
  const common = { days, defaultDays, minimumBaseUnits: 1, maximumUnits: 1782, maximumBaseLines: 12, maximumAddonLines: 12,
    bySku: Object.fromEntries(sold.map(sku => [sku, [{ days, quantities: range(1, 99, 1) }]])) };
  const subscriptionOffers: SubscriptionOffers = { classic: common, sized: common };
  const products = brief.products.map((product): StoreConfig['offer']['products'][number] => {
    const oneTime = product.oneTime ?? true;
    const modes: ('one_time' | 'subscription')[] = product.permittedPurchaseModes?.length
      ? [...product.permittedPurchaseModes]
      : [...(oneTime ? ['one_time' as const] : []), ...(product.subscribable ? ['subscription' as const] : [])];
    return {
      sku: product.sku, slug: product.slug, title: product.name,
      physical: { netContent: { dimension: 'mass', unit: 'openlup:g', unscaled: String(product.netWeightG), scale: 0 },
        primaryUnitIdentifier: { scheme: 'gs1:gtin', issuer: store.id, value: product.gtin! } },
      name: text(product.name), description: text(product.description), details: text(product.details),
      media: product.image ?? '/media/product.svg', mediaAlt: text(product.imageAlt ?? product.name),
      contents: product.contents, unitPrice: { amountMinor: product.priceMinor, currency: market.currency },
      permittedPurchaseModes: modes,
      ...(product.warning ? { prop65Warning: product.warning } : {}),
    };
  });
  const hasOneTime = products.some(product => product.permittedPurchaseModes.includes('one_time'));
  const allOneTime = products.every(product => product.permittedPurchaseModes.includes('one_time'));
  const hasSubscription = products.some(product => product.permittedPurchaseModes.includes('subscription'));
  const leadingMode = brief.offer?.leadingMode ?? (allOneTime ? 'one_time' : 'subscription');
  const commercialProfile = brief.offer?.profile
    ?? (!hasSubscription ? 'one_time_only' : leadingMode === 'subscription' ? 'subscription_first' : 'one_time_with_subscriptions');
  const permittedPurchaseModes = brief.offer?.permittedPurchaseModes?.length
    ? [...brief.offer.permittedPurchaseModes]
    : [...(hasOneTime ? ['one_time' as const] : []), ...(hasSubscription ? ['subscription' as const] : [])];
  const offerBody = commercialProfile === 'one_time_only'
    ? 'Choose products and quantities.'
    : commercialProfile === 'subscription_first'
      ? (hasOneTime ? 'Subscribe and choose how often it arrives, or buy once.' : 'Subscribe and choose how often it arrives.')
      : 'Buy once, or subscribe and choose how often it arrives.';
  const usExclusiveLocalTable = tax.mode === 'us_exclusive_test_table' && providers.tax === 'local-test-table';
  const taxChannel = providers.payments === 'simulator' ? 'sandbox' : providers.payments;
  const { taxBasis: _baseTaxBasis, taxExclusive: _baseTaxExclusive, ...basePurchase } = base.purchase;
  const sizes = [...new Set(brief.products.map(product => product.netWeightG))] as [number, ...number[]];
  const lines = { maximumBaseLines: common.maximumBaseLines, maximumAddonLines: common.maximumAddonLines, maximumQuantity: 99 };
  return {
    ...base, id: store.id, mode: store.mode, soleStore: key, supportEmail: brand.supportEmail,
    briefProviders: { ...providers },
    ...(brief.operator ? { intendedOperatorEmail: brief.operator.email } : {}),
    ...(target.publicOrigin ? { publicOrigin: target.publicOrigin } : {}),
    brand: { name: brand.name, strapline: text(brand.strapline), description: text(brand.description) },
    theme: brand.colors,
    copy: { heroTitle: text(brand.hero.title), heroBody: text(brand.hero.body),
      offerTitle: text('Choose your products'), offerBody: text(offerBody) },
    media: { hero: brand.hero.image ?? '/media/product.svg', heroAlt: text(brand.hero.alt) },
    market: { country: market.country, currency: market.currency, timezone: market.timezone, ...english },
    subscriptionOffers,
    // The brief has no introductory discount, so it stays off. The other fields must be valid even then.
    quote: { ...base.quote, document: { ...base.quote.document, sourceRef: 'store-brief-v1' },
      acquisition: { ...base.quote.acquisition, enabled: false, graduationCadenceDays: defaultDays } },
    renewal: { ...base.renewal, population: `store:${store.id}` },
    offer: { layout: 'cards', minUnits: 1, maxUnits: 12, shippingMinor: shipping.flatMinor,
      freeShippingFromMinor: shipping.freeFromMinor ?? neverFree,
      subscriptionDiscountBps: plans?.discountBps ?? 0, subscriptionRoundingQuantumMinor: 1,
      commercialProfile, leadingMode, permittedPurchaseModes, products },
    purchase: { ...basePurchase,
      recoveryMessage: { ...basePurchase.recoveryMessage, subject: text(`Complete your ${brand.name.replace(/\s*\n\s*/gu, ' ')} order`), // A mail subject has one line.
        body: text('Use this private link to view your order and complete its payment.') },
      contact: { ...basePurchase.contact, acquisitionSource: 'store' },
      stock: { ...basePurchase.stock, quantities: Object.fromEntries(brief.products.map(({ sku, stock }) => [sku, stock])), syncRunId: 'store-brief-v1' },
      tax: { ...basePurchase.tax, legalBasis: usExclusiveLocalTable
        ? 'US destination sales tax (local test table)'
        : 'Sales tax is not calculated. Test orders only.' },
      ...(usExclusiveLocalTable ? {
        taxBasis: 'tax_exclusive' as const,
        taxExclusive: {
          installationRef: `starter-demo:${store.id}`,
          accountRef: `local-test-table:${store.id}`,
          mode: 'test' as const,
          channelKey: taxChannel,
          providerKey: taxChannel,
          paymentAccountRef: `acct_test_${store.id}`,
          market: market.country,
          shipFromRef: 'origin-us-ny',
          policyRevision: 'us-local-test-table-v1',
          classMapRevision: 'us-local-test-table-class-map-v1',
          defaultTaxClassKey: 'standard',
          shippingTaxClassKey: 'shipping',
          carrierRef: 'carrier-us',
          serviceRef: 'ground',
          registeredSubdivisions: ['NY', 'CA', 'OR', 'DE', 'NH', 'MT', 'AK'],
          origin: {
            line1: '100 Warehouse Way',
            city: 'Albany',
            postalCode: '12207',
            countryCode: 'US',
            subdivisionCode: 'NY',
          },
        },
      } : {}) },
    returns: { reasons: brief.returns?.reasons
      ? brief.returns.reasons.map(({ code, label }) => ({ code, label: text(label) }))
      : base.returns.reasons },
    legal: { ...base.legal, revision: 'brief-1', returnsDays: brief.returns?.days ?? base.legal.returnsDays },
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
