// The fixed store that managed tests use when an assertion depends on exact products, prices or policy.
// It never reads the configuration in owned/, so a store owner can change that without changing these results.
// Only the languages follow owned/market.config.ts, because the managed request schemas accept no others.
// Tests about the running store import owned/store.config.ts instead.
import { market } from '../../owned/market.config.ts';
import type { StorefrontProofFile } from '@openlup/platform/lifecycle';
import { demoRecoveryConfiguration } from '../../shared/recovery-config.ts';
import { starterPolicyRevision, type StoreConfig } from '../../shared/config.ts';
import type { QuoteConfiguration } from '../../shared/quote-config.ts';
import { assertSubscriptionOffer, type SubscriptionOffers } from '../../shared/subscription-offer.ts';
import { choice, choices, set, range, type Numbers } from '../../shared/policy.ts';

const renewalNoticeCopy = {
  en: {
    paid: { subject: 'Order payment confirmed', order: 'Order', item: 'Item', quantity: 'Quantity',
      subtotal: 'Subtotal', discount: 'Discount', total: 'Total' },
    minorUnits: 'minor units', cause: 'Payment information', needsConfirmation: 'This payment needs confirmation.',
    cannotRecur: 'This method cannot be used for an unattended payment.', methodDead: 'This payment method is no longer available.',
    methodDataInvalid: 'The payment method details need attention.', methodMissing: 'A payment method is missing.',
    payment_failed: 'Payment needs attention', payment_expired: 'Payment still needs attention',
    payment_recovery: 'Your payment repair link', payment_recovered: 'Payment confirmed',
    lifecycle: 'Subscription update', active: 'Your subscription remains active.',
    amount: 'Amount', retry: 'Next scheduled payment attempt', charge: 'Charge date',
    repair: 'Repair this payment', expires: 'Link expires', unknown: 'Not available',
    status: 'Current subscription status', addressApplied: 'The address change applied.',
    addressNextParcel: 'The address change applies from the next parcel.',
    address: 'A future address change does not move a parcel already being prepared.',
  },
  pl: {
    paid: { subject: 'Płatność za zamówienie potwierdzona', order: 'Zamówienie', item: 'Pozycja', quantity: 'Liczba',
      subtotal: 'Suma częściowa', discount: 'Rabat', total: 'Razem' },
    minorUnits: 'jednostki mniejsze', cause: 'Informacja o płatności', needsConfirmation: 'Ta płatność wymaga potwierdzenia.',
    cannotRecur: 'Ta metoda nie obsługuje płatności bez udziału klienta.', methodDead: 'Ta metoda płatności nie jest już dostępna.',
    methodDataInvalid: 'Dane metody płatności wymagają uwagi.', methodMissing: 'Brakuje metody płatności.',
    payment_failed: 'Płatność wymaga uwagi', payment_expired: 'Płatność nadal wymaga uwagi',
    payment_recovery: 'Link do naprawy płatności', payment_recovered: 'Płatność potwierdzona',
    lifecycle: 'Aktualizacja subskrypcji', active: 'Twoja subskrypcja pozostaje aktywna.',
    amount: 'Kwota', retry: 'Następna zaplanowana próba płatności', charge: 'Data obciążenia',
    repair: 'Napraw tę płatność', expires: 'Link wygasa', unknown: 'Brak danych',
    status: 'Bieżący stan subskrypcji', addressApplied: 'Zmiana adresu została zastosowana.',
    addressNextParcel: 'Zmiana adresu dotyczy następnej paczki.',
    address: 'Zmiana przyszłego adresu nie przenosi paczki, która jest już przygotowywana.',
  },
};

function demoRenewal(configuration: string) {
  return { subscriptionCare: demoSubscriptionCare(), enabled: false, retryBackoffHours: [24, 48, 72], retryMaxAgeHours: 72, usSaleRetry: false, population: `demo:${configuration}`, cadenceSeconds: 90,
    batchLimit: 10, leaseSeconds: 180, sandbox: { initial: 'declined', retry: 'succeeded' },
    recovery: { activeGraceSeconds: 21600, exhaustedTtlSeconds: 86400 },
    notices: { locale: market.defaultLocale, countryLocales: {}, copy: renewalNoticeCopy } };
}

function demoSubscriptionCare() {
  return { enabled: true, batchLimit: 25, leaseSeconds: 180, recovered: { windowSeconds: 172800 },
    terms: { pauseDays: 14, pauseMonths: 1, slideMinDays: 3, slideMaxDays: 60,
      orderNowDelayMinutes: 5, reactivateDelayDays: 2 },
    retentionReasons: ['too_much_product', 'delivery_issue', 'too_expensive', 'not_a_good_fit', 'other'],
    retention: { offerByReason: { too_much_product: 'skip', delivery_issue: 'reschedule' }, defaultOffer: 'pause', pausePreset: '1_month' },
    actions: { active: ['skip', 'slide', 'order_now', 'pause', 'cancel'], paused: ['resume', 'cancel'], cancelled: ['reactivate'],
      whilePaymentBlocked: ['pause', 'cancel'], whilePaymentExpired: ['cancel', 'resume'] },
    pausePresets: choice('2_weeks', '2_weeks', '1_month', 'indefinite'),
    rescheduleOfferDays: 14,
    dispatch: { leaseSeconds: 60, maxAttempts: 6, transientBackoffSeconds: 900 },
    notices: { renewalMinSeconds: 259200, renewalMaxSeconds: 432000, ordinaryFreshnessSeconds: 432000,
      starterFreshnessSeconds: 86400, pauseWindowSeconds: 259200, atRiskMinDays: 2, atRiskMaxDays: 5,
      atRiskMaxDaysPerCause: 2, operatorLeaseSeconds: 300, operatorMaxAttempts: 6,
      operatorHorizonSeconds: 82800, operatorTransientBackoffSeconds: 600 } };
}

const quote: QuoteConfiguration = {
  policy: { revisionNo: 1, effectiveFrom: '2000-01-01T00:00:00.000Z', channel: 'D2C' },
  document: { schemaId: 'neutral-store-product.v1', revisionNo: 1, sourceRef: 'demonstration-catalogue-v1' },
  acquisition: { revision: 'demo-acquisition-v1', label: 'First subscription offer', enabled: true,
    effectiveFrom: '2000-01-01T00:00:00.000Z', effectiveTo: null,
    initialDiscountBps: 2400, delivery2DiscountBps: 1200, minimumProductPayableMinor: 1, graduationCadenceDays: 28 },
};

/** Explicit SKU expansion: new catalogue variants receive no commercial admission automatically. */
function offers(days: Numbers, defaultDays: number, skus: readonly string[]): SubscriptionOffers {
  const common = { days, defaultDays, maximumUnits: 1782, maximumBaseLines: 6, maximumAddonLines: 12,
    bySku: Object.fromEntries(skus.map(sku => [sku, [{ days, quantities: range(1, 99, 1) }]])) };
  return { classic: { ...common, minimumBaseUnits: 6, checkoutMinimumBaseUnits: 1 }, sized: { ...common, minimumBaseUnits: 6 } };
}

const defaultRenewalProtectionPayload = { renewalProtectionDays: 14 } as const;
const defaultCheckoutRecoveryRemindersPayload = {
  abandonedCart: [{ stage: 'first', afterHours: 1 }, { stage: 'gentle', afterHours: 24 }, { stage: 'last', afterHours: 72 }],
  checkoutRecovery: [{ stage: 'first', afterHours: 1 }, { stage: 'last', afterHours: 20 }],
} as const;
const defaultRenewalProtection = { revision: starterPolicyRevision(defaultRenewalProtectionPayload), ...defaultRenewalProtectionPayload };
const defaultCheckoutRecoveryReminders = {
  revision: starterPolicyRevision(defaultCheckoutRecoveryRemindersPayload),
  abandonedCart: defaultCheckoutRecoveryRemindersPayload.abandonedCart,
  checkoutRecovery: defaultCheckoutRecoveryRemindersPayload.checkoutRecovery,
};

const inputs = {
  supplements: {
    id: 'supplements',
    mode: 'demo',
    inventory: { renewalProtection: structuredClone(defaultRenewalProtection) },
    checkoutRecoveryReminders: structuredClone(defaultCheckoutRecoveryReminders),
    subscriptionCreation: { editWindowHours: 72 },
    subscriptionOffers: offers(set(28, 56), 28, ['ASTER-DAWN-60', 'ASTER-DAWN-60-L', 'ASTER-DAWN-60-EXTRA',
      'ASTER-NOON-60', 'ASTER-NOON-60-L', 'ASTER-DUSK-30', 'ASTER-DUSK-30-L']),
    quote: quote,
    renewal: demoRenewal('supplements'),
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
      inputLimits: { text: 200, postalCode: 32, email: 160, name: 64, phone: 32 }, reservationMinutes: 30,
      contact: { acquisitionSource: 'local-demonstration', lifecycleStage: 'lead' }, responseFloorMs: 150,
      attemptLimits: { windowMs: 180000, maxPerRequester: 36, maxPerEmail: 12, retentionMs: 900000, maxEntries: 2000 },
      stock: { quantities: { 'ASTER-DAWN-60': 1000, 'ASTER-NOON-60': 1000, 'ASTER-DUSK-30': 1000 },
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
  coffee: {
    id: 'coffee',
    mode: 'demo',
    inventory: { renewalProtection: structuredClone(defaultRenewalProtection) },
    checkoutRecoveryReminders: structuredClone(defaultCheckoutRecoveryReminders),
    subscriptionCreation: { editWindowHours: 72 },
    subscriptionOffers: offers(set(14, 28, 56), 28, ['PEBBLE-LIGHT-250', 'PEBBLE-LIGHT-250-L', 'PEBBLE-LIGHT-250-EXTRA',
      'PEBBLE-MEDIUM-250', 'PEBBLE-MEDIUM-250-L', 'PEBBLE-DARK-250', 'PEBBLE-DARK-250-L']),
    quote: quote,
    renewal: demoRenewal('coffee'),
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
};

function subscriptionEditing(products: typeof inputs[keyof typeof inputs]['offer']['products'], offers: SubscriptionOffers) {
  const catalogue = products.flatMap((product, index) => {
    const primary = { ...product, groupKey: product.sku, physicalSize: 250, demandPerUnit: 40,
      exclusions: index === 2 ? ['demo-restricted'] : [] as string[], isAddon: false,stockQuantity: 1000 };
    return [primary, { ...primary, sku: `${product.sku}-L`, slug: `${product.slug}-large`,
      physicalSize: 500, demandPerUnit: 80, contents: '500 g',
      unitPrice: { ...product.unitPrice, amountMinor: product.unitPrice.amountMinor * 2 } }];
  });
  const basis = products[0]!;
  catalogue.push({ ...basis, sku: `${basis.sku}-EXTRA`, slug: `${basis.slug}-extra`,
    title: 'Extra container', name: { en: 'Extra container', pl: 'Dodatkowy pojemnik' },
    description: { en: 'A fictional optional extra.', pl: 'Fikcyjny dodatek opcjonalny.' },
    groupKey: `${basis.sku}-EXTRA`, physicalSize: 100, demandPerUnit: 10, exclusions: [], isAddon: true,stockQuantity: 1000,
    contents: '100 g', unitPrice: { ...basis.unitPrice, amountMinor: 500 } });
  for (const offer of Object.values(offers)) assertSubscriptionOffer(offer,catalogue.map(product => product.sku));
  const maximumQuantity = (offer: SubscriptionOffers['classic']) => Math.max(1,...Object.values(offer.bySku)
    .flatMap(rules => rules.flatMap(rule => choices(rule.quantities))));
  return { minimumBaseUnits: offers.classic.minimumBaseUnits, planDays: choices(offers.classic.preferredDays ?? offers.classic.days),
    maximumBaseLines: offers.classic.maximumBaseLines, maximumAddonLines: offers.classic.maximumAddonLines, maximumQuantity: maximumQuantity(offers.classic),
    sized: { offer: offers.sized, minimumCoreUnits: offers.sized.minimumBaseUnits, maximumCoreLines: offers.sized.maximumBaseLines,
      maximumAddonLines: offers.sized.maximumAddonLines, maximumQuantity: maximumQuantity(offers.sized),
      allowedCadences: choices(offers.sized.days), maximumExclusions: 32, maximumCatalogExclusions: 32,
      fixedThroughCycle: 2, graduationCycle: 3, preferredSize: 250, nominalSizes: [250, 500],
      portionModes: { full: { mode: 'full', factor: 1 }, reduced: { mode: 'reduced', factor: 0.5 } } },
    subject: { revision: 1, dailyNeed: 20, currentExclusions: [], inheritedExclusions: ['demo-restricted'] }, catalogue };
}

function storeConfiguration(input: typeof inputs[keyof typeof inputs]) {
  const { classic } = input.subscriptionOffers;
  return { ...input, offer: { ...input.offer, cadenceDays: choices(classic.checkoutDays ?? classic.days), defaultCadenceDays: classic.defaultDays },
    subscriptionEditing: subscriptionEditing(input.offer.products, input.subscriptionOffers) };
}
// The store's own language registry can be narrower than the two languages used here, so its types cannot describe this data.
export const demoConfigurations = Object.fromEntries(Object.entries(inputs)
  .map(([id, input]) => [id, storeConfiguration(input)])) as unknown as Record<string, StoreConfig>;

export function selectDemoConfiguration(id = 'supplements'): StoreConfig {
  const config = demoConfigurations[id];
  if (!config) throw new Error('demo_configuration_unknown');
  return config;
}

/** The proof file the demo store ships. */
export const demoStorefrontProof: StorefrontProofFile = {
  formatVersion: 1,
  configurations: ['supplements'],
  widths: [1280],
  routes: {
    surfaces: { product: '/products', cart: '/cart', checkout: '/checkout', account: '/account' },
    selectionEntry: {
      one_time: '/cart?mode=one_time&line=ASTER-DAWN-60%3A1',
      subscription: '/cart?mode=subscription&line=ASTER-DAWN-60%3A1',
    },
  },
  changedPayloadPolicy: 'refuse_changed',
  autoProgress: [],
  recheck: 'npm run proof:postgres -- --scenario {scenario}',
};

/** The shipped `savedAddressValidation` of owned/acquisition-policy.ts. */
export function demoSavedAddressValidation(country: string) {
  return { country, countryAliases: ['example'], phonePrefix: '1',
    local: {
      // Five digits, or ZIP+4; nine digits typed without the hyphen get one.
      normalizePostalCode: (value: string) => value.replace(/\s/g, '').replace(/^(\d{5})(\d{4})$/, '$1-$2'),
      isValidPostalCode: (value: string) => /^\d{5}(-\d{4})?$/.test(value),
      normalizePhone: (value: string) => {
        const digits = value.replace(/[\s().+-]/g, '');
        return /^\d{10}$/.test(digits) ? `+1${digits}` : /^1\d{10}$/.test(digits) ? `+${digits}` : null;
      },
    },
    normalizeTaxId: (value: string | null) => (value ?? '').replace(/\D/g, '') || null,
    isValidTaxId: (value: string) => country.trim().toUpperCase() === 'US'
      ? /^\d{2}-?\d{7}$/.test(value) && !['00','07','08','09','17','18','19','28','29','49','69','70','78','79','89','96','97'].includes(value.replace(/-/g,'').slice(0,2)) && value.replace(/-/g,'').slice(2) !== '0000000'
      : /^\d{10}$/.test(value) && value !== '0000000000'
      && [6,5,7,2,3,4,5,6,7].reduce((sum, weight, index) => sum + weight * Number(value[index]), 0) % 11 === Number(value[9]),
    messages: { name: 'Invalid recipient', country: 'Invalid country', phone: 'Invalid phone', postalCode: 'Invalid postal code', taxId: 'Invalid demonstration tax identifier' } };
}
