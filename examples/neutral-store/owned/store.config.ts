import { market } from './market.config.ts';
import { quoteConfigurations } from './quote.config.ts';
import { demoRenewalConfig } from './renewal.config.ts';
import { demoRecoveryConfiguration } from '../shared/recovery-config.ts';
import { starterPolicyRevision, type StoreConfig } from '../shared/config.ts';
import type { SubscriptionOffers } from '../shared/subscription-offer.ts';
import { choices, set, range, type Numbers } from '../shared/policy.ts';
import { subscriptionEditing } from './subscription-editing.ts';
import { brief, briefKey } from './brief.ts';
import { storeFromBrief } from './brief-store.ts';
import type { StoreBrief } from '@openlup/platform/lifecycle/contracts';

/** Explicit SKU expansion: new catalogue variants receive no commercial admission automatically. */
function offers(days: Numbers, defaultDays: number, skus: readonly string[]): SubscriptionOffers {
  const common = { days, defaultDays, maximumUnits: 1782, maximumBaseLines: 6, maximumAddonLines: 12,
    bySku: Object.fromEntries(skus.map(sku => [sku, [{ days, quantities: range(1, 99, 1) }]])) };
  return { classic: { ...common, minimumBaseUnits: 6, checkoutMinimumBaseUnits: 1 }, sized: { ...common, minimumBaseUnits: 6 } };
}

/** Neutral starter policy defaults shared across stores; editing them here updates stores built from a brief too. */
const defaultRenewalProtectionPayload = { renewalProtectionDays: 14 } as const;
const defaultCheckoutRecoveryRemindersPayload = {
  abandonedCart: [{ stage: 'first', afterHours: 1 }, { stage: 'gentle', afterHours: 24 }, { stage: 'last', afterHours: 72 }],
  checkoutRecovery: [{ stage: 'first', afterHours: 1 }, { stage: 'last', afterHours: 20 }],
} as const;
const storeDefaults = {
  inventory: { renewalProtection: { revision: starterPolicyRevision(defaultRenewalProtectionPayload), ...defaultRenewalProtectionPayload } },
  checkoutRecoveryReminders: { revision: starterPolicyRevision(defaultCheckoutRecoveryRemindersPayload),
    abandonedCart: defaultCheckoutRecoveryRemindersPayload.abandonedCart,
    checkoutRecovery: defaultCheckoutRecoveryRemindersPayload.checkoutRecovery },
  subscriptionCreation: { editWindowHours: 72 },
  purchase: {
    inputLimits: { text: 200, postalCode: 32, email: 160, name: 64, phone: 32 }, reservationMinutes: 30,
    responseFloorMs: 150,
    attemptLimits: { windowMs: 180000, maxPerRequester: 36, maxPerEmail: 12, retentionMs: 900000, maxEntries: 2000 },
    tax: { vatRateBps: 0, category: 'standard' },
    sandbox: { dunningTemplateSlug: 'starter-sandbox-refused', recoveryTemplateSlug: 'starter-sandbox-recovered', recoveryUrlPath: '/payment-repair' },
  },
  returns: { reasons: [{ code: 'changed_mind', label: { en: 'Changed my mind', pl: 'Zmiana decyzji' } },
    { code: 'damaged', label: { en: 'Damaged item', pl: 'Uszkodzony produkt' } }] },
  orderControls: {
    holdReasons: [
      { code: 'payment_not_succeeded', label: { en: 'Payment review', pl: 'Weryfikacja płatności' } },
      { code: 'inventory_review', label: { en: 'Inventory review', pl: 'Weryfikacja zapasu' } },
      { code: 'risk_review', label: { en: 'Risk review', pl: 'Weryfikacja ryzyka' } },
      { code: 'address_review', label: { en: 'Address review', pl: 'Weryfikacja adresu' } },
      { code: 'fulfillment_exception', label: { en: 'Fulfillment exception', pl: 'Wyjątek realizacji' } },
      { code: 'manual_support', label: { en: 'Manual support', pl: 'Obsługa ręczna' } },
    ],
  },
  legal: { returnsDays: 14 },
  features: { reviews: true, acquisition: true, research: true, partners: true, risk: false, normalizedIngest: true },
} as const;

/** The two shipped demos. Change them here, or replace them with one store from a brief: `./lifecycle up --brief <file>`. */
const inputs = {
  supplements: {
    id: 'supplements',
    mode: 'demo',
    inventory: structuredClone(storeDefaults.inventory),
    checkoutRecoveryReminders: structuredClone(storeDefaults.checkoutRecoveryReminders),
    subscriptionCreation: { ...storeDefaults.subscriptionCreation },
    subscriptionOffers: offers(set(28, 56), 28, ['ASTER-DAWN-60', 'ASTER-DAWN-60-L', 'ASTER-DAWN-60-EXTRA',
      'ASTER-NOON-60', 'ASTER-NOON-60-L', 'ASTER-DUSK-30', 'ASTER-DUSK-30-L']),
    quote: quoteConfigurations.supplements,
    renewal: demoRenewalConfig('supplements'),
    recovery: structuredClone(demoRecoveryConfiguration),
    brand: {
      name: 'Aster Goods',
      strapline: { en: 'A fictional everyday collection', pl: 'Fikcyjna kolekcja na co dzień' },
      description: {
        en: 'A demonstration supplement catalogue. No health claims or consumption advice.',
        pl: 'Demonstracyjny katalog suplementów. Bez oświadczeń zdrowotnych i porad dotyczących spożycia.',
      },
    },
    theme: { ink: '#222b2a', paper: '#f7f7f2', accent: '#3d6657', accentInk: '#ffffff', border: '#ccd6cf' },
    copy: {
      heroTitle: { en: 'A small collection. Your own routine.', pl: 'Mała kolekcja. Twój własny rytm.' },
      heroBody: {
        en: 'Explore fictional products, choose a box and try a sandbox purchase. Nothing is charged or shipped.',
        pl: 'Poznaj fikcyjne produkty, skomponuj pakiet i wypróbuj zakup testowy. Bez obciążenia i wysyłki.',
      },
      offerTitle: { en: 'Build your collection', pl: 'Skomponuj swoją kolekcję' },
      offerBody: { en: 'Choose products and a purchase frequency.', pl: 'Wybierz produkty i częstotliwość zakupu.' },
    },
    media: {
      hero: '/media/collection.svg',
      heroAlt: { en: 'Three illustrated fictional containers', pl: 'Trzy ilustracje fikcyjnych opakowań' },
    },
    market: { country: 'ZZ', currency: 'XTS', timezone: 'UTC', ...market },
    offer: {
      layout: 'cards',
      minUnits: 1,
      maxUnits: 12,
      shippingMinor: 640,
      freeShippingFromMinor: 1000,
      subscriptionDiscountBps: 500, subscriptionRoundingQuantumMinor: 10,
      products: [
        {
          sku: 'ASTER-DAWN-60', slug: 'dawn', title: 'Dawn',
          physical: { netContent: { dimension: 'mass', unit: 'openlup:g', unscaled: '250', scale: 0 },
            primaryUnitIdentifier: { scheme: 'gs1:gtin', issuer: 'demo', value: '0000000000017' } },
          name: { en: 'Dawn', pl: 'Świt' },
          description: { en: 'A fictional supplement in a simple amber container.', pl: 'Fikcyjny suplement w prostym bursztynowym opakowaniu.' },
          details: { en: 'Demonstration product. The label is fictional and gives no consumption instructions.', pl: 'Produkt demonstracyjny. Etykieta jest fikcyjna i nie zawiera zaleceń spożycia.' },
          media: '/media/dawn.svg', mediaAlt: { en: 'Illustrated Dawn container', pl: 'Ilustracja opakowania Świt' },
          contents: '60', unitPrice: { amountMinor: 3900, currency: 'XTS' },
          permittedPurchaseModes: ['one_time', 'subscription'],
        },
        {
          sku: 'ASTER-NOON-60', slug: 'noon', title: 'Noon',
          physical: { netContent: { dimension: 'mass', unit: 'openlup:g', unscaled: '250', scale: 0 },
            primaryUnitIdentifier: { scheme: 'gs1:gtin', issuer: 'demo', value: '0000000000024' } },
          name: { en: 'Noon', pl: 'Południe' },
          description: { en: 'A fictional supplement with a pale green label.', pl: 'Fikcyjny suplement z jasnozieloną etykietą.' },
          details: { en: 'An inert catalogue example for testing product selection, prices and recurring orders.', pl: 'Przykład katalogowy do testowania wyboru produktów, cen i zamówień cyklicznych.' },
          media: '/media/noon.svg', mediaAlt: { en: 'Illustrated Noon container', pl: 'Ilustracja opakowania Południe' },
          contents: '60', unitPrice: { amountMinor: 4500, currency: 'XTS' },
          permittedPurchaseModes: ['one_time', 'subscription'],
        },
        {
          sku: 'ASTER-DUSK-30', slug: 'dusk', title: 'Dusk',
          physical: { netContent: { dimension: 'mass', unit: 'openlup:g', unscaled: '250', scale: 0 },
            primaryUnitIdentifier: { scheme: 'gs1:gtin', issuer: 'demo', value: '0000000000031' } },
          name: { en: 'Dusk', pl: 'Zmierzch' },
          description: { en: 'A fictional supplement with a muted blue label.', pl: 'Fikcyjny suplement ze stonowaną niebieską etykietą.' },
          details: { en: 'No medical benefit is implied. No physical product is supplied by this application.', pl: 'Nie przypisujemy produktowi korzyści medycznych. Aplikacja nie dostarcza fizycznych produktów.' },
          media: '/media/dusk.svg', mediaAlt: { en: 'Illustrated Dusk container', pl: 'Ilustracja opakowania Zmierzch' },
          contents: '30', unitPrice: { amountMinor: 2900, currency: 'XTS' },
          permittedPurchaseModes: ['one_time', 'subscription'],
        },
      ],
    },
    purchase: {
      recoveryMessage: {
        subject: { en: 'Complete your demonstration purchase', pl: 'Dokończ zakup demonstracyjny' },
        body: { en: 'Use this private link to view your order and complete its sandbox payment.', pl: 'Użyj prywatnego linku, aby zobaczyć zamówienie i dokończyć płatność testową.' },
        expiryLabel: { en: 'Link expires at:', pl: 'Link wygasa:' },
        orderLabel: { en: 'Order:', pl: 'Zamówienie:' },
      },
      ...structuredClone(storeDefaults.purchase),
      contact: { acquisitionSource: 'local-demonstration', lifecycleStage: 'lead' },
      stock: { quantities: { 'ASTER-DAWN-60': 1000, 'ASTER-NOON-60': 1000, 'ASTER-DUSK-30': 1000 },
        collectedAt: '2000-01-01T00:00:00.000Z', staleAfter: '3000-01-01T00:00:00.000Z', providerRef: 'starter-sandbox', syncRunId: 'starter-demo-v1' },
      tax: { ...storeDefaults.purchase.tax, legalBasis: 'Fictional local demonstration' },
    },
    documents: { sandbox: { enabled: true, providerRef: 'captured-demo' } },
    returns: structuredClone(storeDefaults.returns),
    orderControls: structuredClone(storeDefaults.orderControls),
    legal: { revision: 'demo-1', ...storeDefaults.legal },
    features: { ...storeDefaults.features },
  },
  coffee: {
    id: 'coffee',
    mode: 'demo',
    inventory: structuredClone(storeDefaults.inventory),
    checkoutRecoveryReminders: structuredClone(storeDefaults.checkoutRecoveryReminders),
    subscriptionCreation: { editWindowHours: 72 },
    subscriptionOffers: offers(set(14, 28, 56), 28, ['PEBBLE-LIGHT-250', 'PEBBLE-LIGHT-250-L', 'PEBBLE-LIGHT-250-EXTRA',
      'PEBBLE-MEDIUM-250', 'PEBBLE-MEDIUM-250-L', 'PEBBLE-DARK-250', 'PEBBLE-DARK-250-L']),
    quote: quoteConfigurations.coffee,
    renewal: demoRenewalConfig('coffee'),
    recovery: structuredClone(demoRecoveryConfiguration),
    brand: {
      name: 'Pebble Coffee',
      strapline: { en: 'A fictional coffee shelf', pl: 'Fikcyjna półka z kawą' },
      description: {
        en: 'A demonstration coffee catalogue using the same commerce and subscription engine.',
        pl: 'Demonstracyjny katalog kawy korzystający z tego samego silnika sprzedaży i subskrypcji.',
      },
    },
    theme: { ink: '#352e2a', paper: '#fbf7ef', accent: '#805139', accentInk: '#ffffff', border: '#d9cdbf' },
    copy: {
      heroTitle: { en: 'Choose your next fictional coffee.', pl: 'Wybierz swoją kolejną fikcyjną kawę.' },
      heroBody: {
        en: 'Three illustrative roasts, one shared engine. Try a single order or a recurring box in the sandbox.',
        pl: 'Trzy przykładowe palenia, jeden wspólny silnik. Wypróbuj zakup jednorazowy lub cykliczny pakiet w piaskownicy.',
      },
      offerTitle: { en: 'Make a coffee box', pl: 'Skomponuj pakiet kawy' },
      offerBody: { en: 'Mix the fictional roasts and choose your frequency.', pl: 'Połącz fikcyjne kawy i wybierz częstotliwość.' },
    },
    media: { hero: '/media/coffee.svg', heroAlt: { en: 'Illustrated coffee bags', pl: 'Ilustracja torebek kawy' } },
    market: { country: 'ZZ', currency: 'XTS', timezone: 'UTC', ...market },
    offer: {
      layout: 'list', minUnits: 1, maxUnits: 12, shippingMinor: 640,
      freeShippingFromMinor: 1000, subscriptionDiscountBps: 500, subscriptionRoundingQuantumMinor: 10,
      products: [
        {
          sku: 'PEBBLE-LIGHT-250', slug: 'light-roast', title: 'Light roast',
          physical: { netContent: { dimension: 'mass', unit: 'openlup:g', unscaled: '250', scale: 0 },
            primaryUnitIdentifier: { scheme: 'gs1:gtin', issuer: 'demo', value: '0000000000048' } },
          name: { en: 'Light roast', pl: 'Jasne palenie' },
          description: { en: 'A fictional light roast in a paper bag.', pl: 'Fikcyjna jasno palona kawa w papierowej torebce.' },
          details: { en: 'Illustrative whole-bean coffee. No actual origin, certification or stock is claimed.', pl: 'Przykładowa kawa ziarnista. Bez deklaracji rzeczywistego pochodzenia, certyfikacji lub zapasu.' },
          media: '/media/light.svg', mediaAlt: { en: 'Illustrated light roast bag', pl: 'Ilustracja torebki jasnego palenia' },
          contents: '250 g', unitPrice: { amountMinor: 4200, currency: 'XTS' },
          permittedPurchaseModes: ['one_time', 'subscription'],
        },
        {
          sku: 'PEBBLE-MEDIUM-250', slug: 'medium-roast', title: 'Medium roast',
          physical: { netContent: { dimension: 'mass', unit: 'openlup:g', unscaled: '250', scale: 0 },
            primaryUnitIdentifier: { scheme: 'gs1:gtin', issuer: 'demo', value: '0000000000055' } },
          name: { en: 'Medium roast', pl: 'Średnie palenie' },
          description: { en: 'A fictional medium roast for your demonstration box.', pl: 'Fikcyjna średnio palona kawa do demonstracyjnego pakietu.' },
          details: { en: 'Use this product to test mixed boxes and recurring cadence. No real coffee is supplied.', pl: 'Ten produkt służy do testowania pakietów mieszanych i częstotliwości. Nie dostarczamy rzeczywistej kawy.' },
          media: '/media/medium.svg', mediaAlt: { en: 'Illustrated medium roast bag', pl: 'Ilustracja torebki średniego palenia' },
          contents: '250 g', unitPrice: { amountMinor: 4600, currency: 'XTS' },
          permittedPurchaseModes: ['one_time', 'subscription'],
        },
        {
          sku: 'PEBBLE-DARK-250', slug: 'dark-roast', title: 'Dark roast',
          physical: { netContent: { dimension: 'mass', unit: 'openlup:g', unscaled: '250', scale: 0 },
            primaryUnitIdentifier: { scheme: 'gs1:gtin', issuer: 'demo', value: '0000000000062' } },
          name: { en: 'Dark roast', pl: 'Ciemne palenie' },
          description: { en: 'A fictional dark roast with an illustrated label.', pl: 'Fikcyjna ciemno palona kawa z ilustrowaną etykietą.' },
          details: { en: 'The product, media and prices are fictional demonstration data.', pl: 'Produkt, ilustracje i ceny są fikcyjnymi danymi demonstracyjnymi.' },
          media: '/media/dark.svg', mediaAlt: { en: 'Illustrated dark roast bag', pl: 'Ilustracja torebki ciemnego palenia' },
          contents: '250 g', unitPrice: { amountMinor: 4900, currency: 'XTS' },
          permittedPurchaseModes: ['one_time', 'subscription'],
        },
      ],
    },
    purchase: {
      recoveryMessage: {
        subject: { en: 'Complete your demonstration purchase', pl: 'Dokończ zakup demonstracyjny' },
        body: { en: 'Use this private link to view your order and complete its sandbox payment.', pl: 'Użyj prywatnego linku, aby zobaczyć zamówienie i dokończyć płatność testową.' },
        expiryLabel: { en: 'Link expires at:', pl: 'Link wygasa:' },
        orderLabel: { en: 'Order:', pl: 'Zamówienie:' },
      },
      inputLimits: { text: 200, postalCode: 32, email: 160, name: 64, phone: 32 }, reservationMinutes: 30,
      contact: { acquisitionSource: 'local-demonstration', lifecycleStage: 'lead' }, responseFloorMs: 150,
      attemptLimits: { windowMs: 180000, maxPerRequester: 36, maxPerEmail: 12, retentionMs: 900000, maxEntries: 2000 },
      stock: { quantities: { 'PEBBLE-LIGHT-250': 1000, 'PEBBLE-MEDIUM-250': 1000, 'PEBBLE-DARK-250': 1000 },
        collectedAt: '2000-01-01T00:00:00.000Z', staleAfter: '3000-01-01T00:00:00.000Z', providerRef: 'starter-sandbox', syncRunId: 'starter-demo-v1' },
      tax: { vatRateBps: 0, category: 'standard', legalBasis: 'Fictional local demonstration' },
      sandbox: { dunningTemplateSlug: 'starter-sandbox-refused', recoveryTemplateSlug: 'starter-sandbox-recovered', recoveryUrlPath: '/payment-repair' },
    },
    documents: { sandbox: { enabled: true, providerRef: 'captured-demo' } },
    returns: { reasons: [{ code: 'changed_mind', label: { en: 'Changed my mind', pl: 'Zmiana decyzji' } },
      { code: 'damaged', label: { en: 'Damaged item', pl: 'Uszkodzony produkt' } }] },
    orderControls: { holdReasons: [
      { code: 'payment_not_succeeded', label: { en: 'Payment review', pl: 'Weryfikacja płatności' } },
      { code: 'inventory_review', label: { en: 'Inventory review', pl: 'Weryfikacja zapasu' } },
      { code: 'risk_review', label: { en: 'Risk review', pl: 'Weryfikacja ryzyka' } },
      { code: 'address_review', label: { en: 'Address review', pl: 'Weryfikacja adresu' } },
      { code: 'fulfillment_exception', label: { en: 'Fulfillment exception', pl: 'Wyjątek realizacji' } },
      { code: 'manual_support', label: { en: 'Manual support', pl: 'Obsługa ręczna' } },
    ] },
    legal: { revision: 'demo-1', returnsDays: 14 },
    features: { reviews: true, acquisition: true, research: true, partners: true, risk: false, normalizedIngest: true },
  },
} satisfies Record<string, Omit<StoreConfig, 'subscriptionEditing' | 'offer'> & { offer: Omit<StoreConfig['offer'], 'cadenceDays' | 'defaultCadenceDays'> }>;

function configured<Input extends { subscriptionOffers: SubscriptionOffers; offer: object }>(config: Input) {
  const { classic } = config.subscriptionOffers;
  return { ...config, offer: { ...config.offer as Input['offer'], cadenceDays: choices(classic.checkoutDays ?? classic.days), defaultCadenceDays: classic.defaultDays } };
}

/** Neutral starter defaults for stores built from a brief, with no demo catalogue or copy residue. */
function briefBase(storeId: string): Omit<StoreConfig, 'subscriptionEditing' | 'offer'> & { offer: Omit<StoreConfig['offer'], 'cadenceDays' | 'defaultCadenceDays'> } {
  const en = (value: string) => ({ en: value, pl: value });
  return {
    id: storeId, mode: 'test_store',
    inventory: structuredClone(storeDefaults.inventory),
    checkoutRecoveryReminders: structuredClone(storeDefaults.checkoutRecoveryReminders),
    subscriptionCreation: { ...storeDefaults.subscriptionCreation },
    subscriptionOffers: offers(set(30), 30, []),
    quote: { ...structuredClone(quoteConfigurations.supplements),
      document: { ...quoteConfigurations.supplements.document, sourceRef: 'store-brief-v1' },
      acquisition: { ...quoteConfigurations.supplements.acquisition, revision: 'store-brief-acquisition-v1', enabled: false, graduationCadenceDays: 30 } },
    renewal: demoRenewalConfig(storeId), recovery: structuredClone(demoRecoveryConfiguration),
    brand: { name: storeId, strapline: en(''), description: en('') },
    theme: { ink: '#14231b', paper: '#fbfaf6', accent: '#1f6b45', accentInk: '#ffffff', border: '#d9ddd3' },
    copy: { heroTitle: en(''), heroBody: en(''), offerTitle: en(''), offerBody: en('') },
    media: { hero: '/media/product.svg', heroAlt: en('') },
    market: { country: 'US', currency: 'USD', timezone: 'UTC', ...market },
    offer: { layout: 'cards', minUnits: 1, maxUnits: 12, shippingMinor: 0, freeShippingFromMinor: 2_147_483_647,
      subscriptionDiscountBps: 0, subscriptionRoundingQuantumMinor: 1, products: [] },
    purchase: {
      ...structuredClone(storeDefaults.purchase),
      recoveryMessage: { subject: en('Complete your order'), body: en('Use this private link to view your order and complete its payment.'),
        expiryLabel: en('Link expires at:'), orderLabel: en('Order:') },
      contact: { acquisitionSource: 'store', lifecycleStage: 'lead' },
      stock: { quantities: {}, collectedAt: '2000-01-01T00:00:00.000Z', staleAfter: '3000-01-01T00:00:00.000Z', providerRef: 'starter-sandbox', syncRunId: 'store-brief-v1' },
      tax: { ...storeDefaults.purchase.tax, legalBasis: 'Sales tax is not calculated. Test orders only.' } },
    documents: { sandbox: { enabled: true, providerRef: 'captured-store' } },
    returns: structuredClone(storeDefaults.returns),
    orderControls: structuredClone(storeDefaults.orderControls),
    legal: { revision: 'brief-1', ...storeDefaults.legal },
    features: { ...storeDefaults.features, acquisition: false, research: false },
  };
}

/** The store that a checked brief describes. The lifecycle command also calls it before it writes anything. */
export const configurationFromBrief = (value: StoreBrief, key: string): StoreConfig => configured(storeFromBrief(value, key, briefBase(value.store.id)));

/** With a brief, that store is the only configuration, so no demo product can reach its database. */
export const configurations: Record<string, StoreConfig> = brief ? { [brief.store.id]: configurationFromBrief(brief, briefKey) }
  : Object.fromEntries(Object.entries(inputs).map(([id, config]) =>
    [id, { ...configured(config), subscriptionEditing: subscriptionEditing(config.offer.products, config.subscriptionOffers) }]));

/** The application owns its default identity and registry, including additional brands. */
export const defaultConfigurationId: string = brief?.store.id ?? 'supplements';

export function selectConfiguration(id: string = defaultConfigurationId): StoreConfig {
  const config = Object.hasOwn(configurations, id) ? configurations[id] : undefined;
  if (!config) throw new Error('starter_configuration_unknown');
  return config;
}
