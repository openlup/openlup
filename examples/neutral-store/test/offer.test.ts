import { set, range } from '../shared/subscription-offer.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ACQUISITION_TERMS_CAPABILITY } from '@openlup/platform/pricing';
import { createSubscriptionServices, GOVERNED_US_CADENCE_DAYS, NATIVE_SUBSCRIPTION_CAPABILITIES } from '@openlup/platform/subscriptions';
import { offerCapabilities } from '../host/offer-capabilities.ts';
import { fixtureQuote } from '../host/fixture-quote.ts';
import { configurations } from './fixtures/demo-mode.ts';
import { demoConfigurations, selectDemoConfiguration } from './fixtures/demo-store.ts';
import { assertConfig, parseHostArguments, type StoreConfig } from '../shared/config.ts';
import { readStarterDiagnostic } from '../shared/refusals.ts';
import { evaluateOffer, emptyCart, shortageText, taxExclusiveCadenceDays, usablePostalCode, validateCart, type Cart } from '../shared/offer.ts';
import { createBrowserCart } from '../client/cart.ts';
import type { StarterCatalogueItem } from '../shared/catalogue-products.ts';
import { addProduct, createBrowserCart as createOwnedBrowserCart, purchaseHref, withPlan } from '../shared/cart-draft.ts';
import { configureBox, pick } from '../templates/configure-box.ts';

function cart(config: StoreConfig): Cart {
  return { schemaVersion: 1, configuration: config.id, mode: 'one_time', cadenceDays: null,
    lines: [{ sku: config.offer.products[0]!.sku, quantity: 2 }] };
}

test('the main button links a plan that the market permits when tax is added at checkout', () => {
  const store = structuredClone(selectDemoConfiguration()), product = store.offer.products[0]!, { classic } = store.subscriptionOffers;
  product.permittedPurchaseModes = ['subscription'];
  Object.assign(store.offer, { cadenceDays: [30, 45, 60], defaultCadenceDays: 45 });
  Object.assign(classic, { days: set(30, 45, 60), checkoutDays: undefined, defaultDays: 45,
    bySku: { ...classic.bySku, [product.sku]: [{ days: set(30, 45, 60), quantities: range(1, 99, 1) }] } });
  store.quote.acquisition.enabled = false;
  const plan = () => new URL(purchaseHref(store, product, store.market.defaultLocale), 'http://store.example').searchParams.get('cadence');
  assert.equal(plan(), '45');
  store.purchase.taxBasis = 'tax_exclusive';
  assert.equal(plan(), '30');
  Object.assign(classic, { days: set(45) });
  assert.equal(plan(), null, 'without a permitted plan the button opens the plain cart');
  Object.assign(classic, { days: set(30, 45, 60) });
  store.quote.acquisition.enabled = true;
  assert.equal(plan(), null, 'the host refuses every subscription with an introductory offer');
  assert.deepEqual(taxExclusiveCadenceDays, GOVERNED_US_CADENCE_DAYS);
});

test('subscription-first leadingMode leads with subscription on dual-mode SKUs while preserving explicit one-time choices', async () => {
  const store = offerFixture(selectDemoConfiguration());
  store.offer.leadingMode = 'subscription';
  store.offer.commercialProfile = 'subscription_first';
  store.offer.purchaseSelectionVersion = 2;
  store.quote.acquisition.enabled = false;
  const dual = { ...store.offer.products[0]!, permittedPurchaseModes: ['one_time' as const, 'subscription' as const] };
  const oneTimeOnly = { ...store.offer.products[1]!, permittedPurchaseModes: ['one_time' as const] };
  store.offer.products = [dual, oneTimeOnly];

  const locale = store.market.defaultLocale;
  assert.deepEqual(emptyCart(store), {
    schemaVersion: 1, configuration: store.id, mode: 'subscription', cadenceDays: store.offer.defaultCadenceDays, lines: [],
  });
  const href = new URL(purchaseHref(store, dual, locale), 'http://store.example');
  assert.equal(href.searchParams.get('mode'), 'subscription');
  assert.equal(href.searchParams.get('line'), `${dual.sku}:1`);
  assert.equal(href.searchParams.get('cadence'), String(store.offer.defaultCadenceDays));
  const oneTimeHref = new URL(purchaseHref(store, oneTimeOnly, locale), 'http://store.example');
  assert.equal(oneTimeHref.searchParams.get('mode'), 'one_time');
  assert.equal(oneTimeHref.searchParams.get('cadence'), null);

  const addedV1 = addProduct(store, emptyCart(store), dual, 1);
  assert.equal(addedV1.schemaVersion, 1);
  if (addedV1.schemaVersion === 1) {
    assert.equal(addedV1.mode, 'subscription');
    assert.equal(addedV1.cadenceDays, store.offer.defaultCadenceDays);
  }
  const addedV1OneTime = addProduct(store, emptyCart(store), oneTimeOnly, 1);
  assert.equal(addedV1OneTime.schemaVersion, 1);
  if (addedV1OneTime.schemaVersion === 1) {
    assert.equal(addedV1OneTime.mode, 'one_time');
    assert.equal(addedV1OneTime.cadenceDays, null);
  }
  const addedV2 = addProduct(store, withPlan(store, [], store.offer.defaultCadenceDays), dual, 1);
  assert.equal(addedV2.schemaVersion, 2);
  if (addedV2.schemaVersion === 2) {
    assert.equal(addedV2.lines[0]?.mode, 'subscription');
    assert.equal(addedV2.subscription?.cadenceDays, store.offer.defaultCadenceDays);
  }
  const addedV2OneTime = addProduct(store, withPlan(store, []), oneTimeOnly, 1);
  assert.equal(addedV2OneTime.schemaVersion, 2);
  if (addedV2OneTime.schemaVersion === 2) {
    assert.equal(addedV2OneTime.lines[0]?.mode, 'one_time');
    assert.equal(addedV2OneTime.subscription, undefined);
  }

  // configureBox keeps extraSku strictly one_time even when leadingMode is subscription (including US tax_exclusive).
  const boxStore = structuredClone(selectDemoConfiguration());
  boxStore.offer.leadingMode = 'subscription';
  boxStore.offer.commercialProfile = 'subscription_first';
  boxStore.offer.purchaseSelectionVersion = 2;
  boxStore.offer.bundleOffers = [pick];
  boxStore.quote.acquisition.enabled = false;
  const [boxA, boxB, boxC] = boxStore.offer.products;
  assert.ok(boxA && boxB && boxC);
  const boxSlots = [boxA.sku, boxB.sku, boxC.sku, boxC.sku, boxC.sku, boxC.sku];
  const quizSelection = configureBox(boxStore, boxSlots, boxA.sku);
  assert.ok(quizSelection);
  assert.deepEqual(quizSelection.lines.map(({ mode, sku }) => ({ mode, sku })), [
    { mode: 'subscription', sku: undefined },
    { mode: 'one_time', sku: boxA.sku },
  ]);
  const usBoxStore = structuredClone(boxStore);
  Object.assign(usBoxStore.market, { country: 'US', currency: 'USD' });
  Object.assign(usBoxStore.purchase, { taxBasis: 'tax_exclusive', taxExclusive: { mode: 'test' } });
  const usQuizSelection = configureBox(usBoxStore, boxSlots, boxB.sku);
  assert.ok(usQuizSelection);
  assert.equal(usQuizSelection.lines.find(line => line.sku === boxB.sku)?.mode, 'one_time');
  boxStore.offer.products = boxStore.offer.products.map(item =>
    item.sku === boxA.sku ? { ...item, permittedPurchaseModes: ['subscription'] } : item);
  assert.equal(configureBox(boxStore, boxSlots, boxA.sku), undefined);

  // addProduct with explicitMode fails closed without mutating the cart or silently subscribing.
  const subOnly = { ...dual, permittedPurchaseModes: ['subscription' as const] };
  const v2Before = withPlan(store, [], store.offer.defaultCadenceDays);
  const v2Snapshot = structuredClone(v2Before);
  assert.equal(addProduct(store, v2Before, subOnly, 1, 'one_time'), v2Before);
  assert.deepEqual(v2Before, v2Snapshot);

  const emptyV1Before = emptyCart(store);
  const emptyV1Snapshot = structuredClone(emptyV1Before);
  assert.equal(addProduct(store, emptyV1Before, subOnly, 1, 'one_time'), emptyV1Before);
  assert.deepEqual(emptyV1Before, emptyV1Snapshot);

  const nonEmptyV1Sub: Cart = {
    schemaVersion: 1, configuration: store.id, mode: 'subscription', cadenceDays: store.offer.defaultCadenceDays,
    lines: [{ sku: dual.sku, quantity: 1 }],
  };
  const nonEmptyV1Snapshot = structuredClone(nonEmptyV1Sub);
  assert.equal(addProduct(store, nonEmptyV1Sub, dual, 1, 'one_time'), nonEmptyV1Sub);
  assert.deepEqual(nonEmptyV1Sub, nonEmptyV1Snapshot);

  // Explicit one-time selection stays one_time across reload (never silently converted to recurring consent).
  const values = new Map<string, string>();
  const storage: Storage = {
    get length() { return values.size; },
    clear: () => values.clear(),
    getItem: key => values.get(key) ?? null,
    key: index => [...values.keys()][index] ?? null,
    removeItem: key => { values.delete(key); },
    setItem: (key, value) => { values.set(key, value); },
  };
  const events = new EventTarget();
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', { configurable: true, value: {
    localStorage: storage,
    addEventListener: events.addEventListener.bind(events),
    removeEventListener: events.removeEventListener.bind(events),
  } });
  const explicitOneTime: Cart = {
    schemaVersion: 1, configuration: store.id, mode: 'one_time', cadenceDays: null, lines: [{ sku: dual.sku, quantity: 1 }],
  };
  let firstCart: ReturnType<typeof createOwnedBrowserCart> | undefined;
  let reloadedCart: ReturnType<typeof createOwnedBrowserCart> | undefined;
  try {
    firstCart = createOwnedBrowserCart(store, () => {});
    assert.equal(firstCart.get().schemaVersion, 1);
    assert.deepEqual(firstCart.get(), emptyCart(store));
    firstCart.set(explicitOneTime);
    firstCart.close();
    reloadedCart = createOwnedBrowserCart(store, () => {});
    assert.deepEqual(reloadedCart.get(), explicitOneTime);
  } finally {
    firstCart?.close();
    reloadedCart?.close();
    if (previousWindow) Object.defineProperty(globalThis, 'window', previousWindow);
    else Reflect.deleteProperty(globalThis, 'window');
  }

  // Owned-client UnitPrice and HomeView lead with subscription when leadingMode is subscription.
  const { createElement } = await import('react');
  const { renderToString } = await import('react-dom/server');
  const { createServer: createViteServer } = await import('vite');
  const { fileURLToPath } = await import('node:url');
  const unitRoot = fileURLToPath(new URL('../templates/owned-client/unit', import.meta.url));
  const sharedRoot = fileURLToPath(new URL('../shared', import.meta.url));
  const vite = await createViteServer({
    root: unitRoot, configFile: false, server: { middlewareMode: true }, appType: 'custom', logLevel: 'silent',
    resolve: { alias: { '@starter/shared': sharedRoot } },
  });
  try {
    const { HomeView, ProductView } = await vite.ssrLoadModule('/src/storefront-views.tsx') as {
      HomeView: (props: Record<string, unknown>) => React.ReactElement;
      ProductView: (props: Record<string, unknown>) => React.ReactElement;
    };
    const subOffer = { mode: 'subscription', price: '37.00', priceCurrency: store.market.currency,
      url: 'http://store.example/cart?mode=subscription', recurringPrice: '37.00', billingDurationDays: 28 };
    const oneTimeOffer = { mode: 'one_time', price: '39.01', priceCurrency: store.market.currency,
      url: 'http://store.example/cart?mode=one_time' };
    const homeHtml = renderToString(createElement(HomeView, { config: store, locale, products: [dual], catalogueError: null }));
    assert.match(homeHtml, /mode=subscription&amp;line=[^"]*?&amp;cadence=28/u);
    const subFirstPdp = renderToString(createElement(ProductView, {
      config: store, locale, products: [dual], slug: dual.slug, selections: [], catalogueError: null, offers: [oneTimeOffer, subOffer],
    }));
    assert.match(subFirstPdp, /data-openlup-value="unit_price"[^>]*>[^<]*37[.,]00/u);
    assert.match(subFirstPdp, /data-openlup-value="recurring_total"[^>]*>[^<]*37[.,]00/u);
    const oneTimeFirst = { ...store, offer: { ...store.offer, leadingMode: 'one_time' as const } };
    const oneTimeFirstPdp = renderToString(createElement(ProductView, {
      config: oneTimeFirst, locale, products: [dual], slug: dual.slug, selections: [], catalogueError: null, offers: [oneTimeOffer, subOffer],
    }));
    assert.match(oneTimeFirstPdp, /data-openlup-value="unit_price"[^>]*>[^<]*39[.,]01/u);
  } finally {
    await vite.close();
  }
});

test('a shortage says what the buyer can do, by the smallest quantity the store sells', () => {
  assert.equal(shortageText(1, 1, 'en'), 'Only 1 left. Lower the quantity to 1 or remove the product.');
  assert.equal(shortageText(1, 1, 'pl'), 'Dostępne sztuki: 1. Zmniejsz ilość do 1 lub usuń produkt.');
  for (const [available, minimum] of [[0, 1], [0, 0], [2, 3]] as const) assert.equal(shortageText(available, minimum, 'en'), 'Out of stock. Remove the product.');
});

test('only a United States store checks the form of a postal code', () => {
  const us = structuredClone(selectDemoConfiguration());
  us.market.country = 'US';
  for (const [code, usable] of [['10001', true], [' 10001 ', true], ['10001-1234', true], ['100011234', true], ['10001 1234', true],
    ['1000', false], ['10001-', false], ['10001-123', false], ['00-001', false], ['ABC', false]] as const) {
    assert.equal(usablePostalCode(us, code), usable, code);
    assert.equal(usablePostalCode({ ...us, market: { ...us.market, country: 'ZZ' } }, code), true);
  }
  // The price call takes this text before any length limit, so a long one must not take long.
  const started = performance.now();
  assert.equal(usablePostalCode(us, `10001${' '.repeat(60_000)}x`), false);
  assert.ok(performance.now() - started < 200);
});

// Rule tests use the demo store with their own boundaries, so the store's settings can change freely.
function offerFixture(original: StoreConfig): StoreConfig {
  const config = structuredClone(original);
  for (const plan of Object.values(config.subscriptionOffers)) {
    plan.days = set(14,28,56); plan.defaultDays = 28;
    plan.bySku = Object.fromEntries(config.subscriptionEditing.catalogue.map(product => [product.sku,[{ days: plan.days,quantities: range(1,99,1) }]]));
  }
  config.quote.acquisition.graduationCadenceDays = 28;
  Object.assign(config.offer, { minUnits: 1, maxUnits: 12, shippingMinor: 0,
    freeShippingFromMinor: 0, subscriptionDiscountBps: 500, subscriptionRoundingQuantumMinor: 10,
    cadenceDays: [14, 28, 56], defaultCadenceDays: 28 });
  config.offer.products = config.offer.products.map(product => ({ ...product,
    unitPrice: { amountMinor: 3901, currency: config.market.currency },
    permittedPurchaseModes: ['one_time', 'subscription'],
  }));
  return config;
}

for (const original of Object.values(configurations)) {
  test(`${original.id}: current owned demonstration passes startup unchanged`, () => {
    assert.doesNotThrow(() => assertConfig(structuredClone(original)));
  });
}

test('startup accepts 100 cart units and names the refusal at 101', () => {
  const config = offerFixture(Object.values(demoConfigurations)[0]!);
  config.offer.maxUnits = 100;
  assert.doesNotThrow(() => assertConfig(config));
  config.offer.maxUnits = 101;
  assert.throws(() => assertConfig(config), { message: 'starter_units_above_representation' });
});

for (const kind of ['classic', 'sized'] as const) {
  for (const domain of [set, (max: number) => range(1, max, 1)]) {
    test(`${kind}: startup accepts per-SKU ${domain(99).kind} maximum 99 and names the refusal at 100`, () => {
      const config = offerFixture(Object.values(demoConfigurations)[0]!);
      const plan = config.subscriptionOffers[kind];
      const sku = config.subscriptionEditing.catalogue[0]!.sku;
      plan.bySku = { ...plan.bySku, [sku]: [{ days: plan.days, quantities: domain(99) }] };
      assert.doesNotThrow(() => assertConfig(config));
      plan.bySku = { ...plan.bySku, [sku]: [{ days: plan.days, quantities: domain(100) }] };
      assert.throws(() => assertConfig(config), { message: 'starter_units_above_representation' });
    });
  }

  test(`${kind}: startup accepts 50 combined base/add-on lines and names the refusal at 51`, () => {
    const config = offerFixture(Object.values(demoConfigurations)[0]!);
    const plan = config.subscriptionOffers[kind];
    plan.maximumBaseLines = 38;
    plan.maximumAddonLines = 12;
    assert.doesNotThrow(() => assertConfig(config));
    plan.maximumBaseLines++;
    assert.throws(() => assertConfig(config), { message: 'starter_lines_above_representation' });
    plan.maximumBaseLines--;
    plan.maximumAddonLines++;
    assert.throws(() => assertConfig(config), { message: 'starter_lines_above_representation' });
  });
}

test('startup accepts donor quantity range 1..99 with six base and twelve add-on lines', () => {
  const config = offerFixture(Object.values(demoConfigurations)[0]!);
  for (const plan of Object.values(config.subscriptionOffers)) {
    Object.assign(plan, { maximumUnits: 1782, maximumBaseLines: 6, maximumAddonLines: 12 });
    plan.bySku = Object.fromEntries(config.subscriptionEditing.catalogue.map(product =>
      [product.sku, [{ days: plan.days, quantities: range(1, 99, 1) }]]));
  }
  assert.doesNotThrow(() => assertConfig(config));
});

for (const config of Object.values(demoConfigurations).map(offerFixture)) {
  test(`${config.id}: one-time offer uses integer money and configured shipping`, () => {
    assertConfig(config);
    const result = evaluateOffer(config, cart(config));
    assert.equal(result.ok, true);
    if (!result.ok) return;
    const products = config.offer.products[0]!.unitPrice.amountMinor * 2;
    assert.equal(result.quote.subtotalMinor, products);
    assert.equal(result.quote.discountMinor, 0);
    assert.equal(result.quote.totalMinor, products + config.offer.shippingMinor);
    assert.equal(result.quote.cadenceDays, null);
  });

  test(`${config.id}: the same evaluator applies subscription cadence and rounding`, () => {
    const input = { ...cart(config), mode: 'subscription', cadenceDays: config.offer.defaultCadenceDays };
    const result = evaluateOffer(config, input);
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.quote.discountMinor, 0);
    assert.equal(result.quote.lines[0]!.unitMinor, 3700);
    assert.equal(result.quote.subtotalMinor, 7400);
    assert.equal(result.quote.modeDiscountMinor, 402);
    assert.equal(result.quote.cadenceDays, config.offer.defaultCadenceDays);
    assert.equal(result.cart.mode, 'subscription');
  });

  test(`${config.id}: client-supplied prices are ignored`, () => {
    const original = cart(config);
    const tampered = { ...original, totalMinor: 1, discountMinor: 99999,
      lines: [{ ...original.lines[0], unitMinor: 1, lineMinor: 1 }] };
    assert.deepEqual(evaluateOffer(config, tampered), evaluateOffer(config, original));
  });

  for (const quantity of [-1, 0, 1.5, NaN, Infinity, 13]) {
    test(`${config.id}: refuses unsafe quantity ${quantity}`, () => {
      const input = cart(config);
      input.lines[0]!.quantity = quantity;
      const result = evaluateOffer(config, input);
      assert.equal(result.ok, false);
      if (!result.ok) assert.ok(result.issues.some(issue => issue.code === 'quantity_invalid'));
    });
  }

  test(`${config.id}: duplicate SKU cannot evade limits`, () => {
    const input = cart(config);
    input.lines.push({ ...input.lines[0]! });
    const result = evaluateOffer(config, input);
    assert.equal(result.ok, false);
    if (!result.ok) assert.ok(result.issues.some(issue => issue.code === 'duplicate_sku'));
  });

  test(`${config.id}: unknown SKU, wrong configuration and unavailable cadence refuse`, () => {
    assert.equal(evaluateOffer(config, { ...cart(config), configuration: 'other' }).ok, false);
    assert.equal(evaluateOffer(config, { ...cart(config), lines: [{ sku: 'UNKNOWN', quantity: 1 }] }).ok, false);
    assert.equal(evaluateOffer(config, { ...cart(config), mode: 'subscription', cadenceDays: 999 }).ok, false);
  });

  test(`${config.id}: initial and recurring offers charge zero shipping`, () => {
    for (const mode of ['one_time', 'subscription'] as const) {
      const result = evaluateOffer(config, { ...cart(config), mode, cadenceDays: mode === 'subscription' ? 28 : null });
      assert.ok(result.ok);
      assert.equal(result.quote.shippingMinor, 0);
      assert.equal(result.quote.totalMinor, result.quote.subtotalMinor - result.quote.discountMinor);
    }
  });
}

test('customization changes one rule without separate browser/server validators', () => {
  const custom: StoreConfig = offerFixture(Object.values(demoConfigurations)[0]!);
  custom.brand.name = 'Fictional Workshop';
  custom.offer.layout = 'cards';
  custom.offer.minUnits = 3;
  assertConfig(custom);
  const result = evaluateOffer(custom, cart(custom));
  assert.equal(result.ok, false);
  if (!result.ok) assert.ok(result.issues.some(issue => issue.code === 'minimum_units' && issue.limit === 3));
});

test('malformed input and a configuration with unsafe money refuse', () => {
  for (const input of [null, [], '', {}, { lines: [] }]) {
    assert.equal(evaluateOffer(Object.values(demoConfigurations)[0]!, input).ok, false);
  }
  const custom: StoreConfig = offerFixture(Object.values(demoConfigurations)[0]!);
  custom.offer.products[0]!.unitPrice.amountMinor = Number.MAX_SAFE_INTEGER;
  assert.equal(evaluateOffer(custom, cart(custom)).ok, false);
});

for (const original of Object.values(demoConfigurations)) {
  test(`${original.id}: partial browser selections survive reload and storage events below the checkout minimum`, () => {
    const config: StoreConfig = structuredClone(original);
    config.offer.minUnits = 3;
    const values = new Map<string, string>();
    const storage: Storage = {
      get length() { return values.size; },
      clear: () => values.clear(),
      getItem: key => values.get(key) ?? null,
      key: index => [...values.keys()][index] ?? null,
      removeItem: key => { values.delete(key); },
      setItem: (key, value) => { values.set(key, value); },
    };
    const events = new EventTarget();
    const previous = Object.getOwnPropertyDescriptor(globalThis, 'window');
    Object.defineProperty(globalThis, 'window', { configurable: true, value: {
      localStorage: storage,
      addEventListener: events.addEventListener.bind(events),
      removeEventListener: events.removeEventListener.bind(events),
    } });
    const notices: string[] = [];
    const key = `neutral-store:cart:v1:${config.id}`;
    const selected = cart(config);
    const first = createOwnedBrowserCart(config, kind => notices.push(kind));
    let restored: ReturnType<typeof createBrowserCart> | undefined;
    try {
      first.set(selected);
      first.close();
      restored = createBrowserCart(config, kind => notices.push(kind));
      assert.deepEqual(restored.get(), selected);
      assert.equal(notices.includes('cartReset'), false);
      assert.equal(evaluateOffer(config, restored.get()).ok, false);

      const oneUnit = { ...selected, lines: [{ ...selected.lines[0]!, quantity: 1 }] };
      // Extra client prices must not survive canonical restoration of a partial selection.
      const incoming = { ...oneUnit, totalMinor: 1,
        lines: [{ ...oneUnit.lines[0], unitMinor: 1 }] };
      events.dispatchEvent(Object.assign(new Event('storage'), {
        key, storageArea: storage, newValue: JSON.stringify(incoming),
      }));
      assert.deepEqual(restored.get(), oneUnit);
      assert.equal(notices.includes('cartReset'), false);
      assert.ok(notices.includes('storageChanged'));

      events.dispatchEvent(Object.assign(new Event('storage'), {
        key, storageArea: storage, newValue: JSON.stringify({ ...oneUnit,
          lines: [{ sku: 'UNKNOWN', quantity: 1 }] }),
      }));
      assert.deepEqual(restored.get().lines, []);
      assert.ok(notices.includes('cartReset'));

      // A published selection can become unsellable between visits. Only restore
      // its identity and quantities so the buyer can correct or remove the line.
      const published = { ...config.offer.products[0]!, sku: 'PUBLISHED', minQuantity: 2,
        permittedPurchaseModes: ['one_time' as const] };
      const held = { ...selected, lines: [...selected.lines, { sku: published.sku, quantity: 2 }] };
      first.set(held);
      let products: StarterCatalogueItem[] = [...config.offer.products, published];
      const live = createOwnedBrowserCart(config, kind => notices.push(kind), () => products);
      try {
        assert.deepEqual(live.get(), held);
        assert.equal(validateCart(config, live.get(), 'checkout', products).ok, true);
        products = [...config.offer.products, { ...published, minQuantity: 3 }];
        live.reconcile();
        assert.deepEqual(live.get(), held);
        assert.equal(validateCart(config, live.get(), 'checkout', products).ok, false);
        products = [...config.offer.products];
        live.reconcile();
        assert.deepEqual(live.get(), held);
        assert.equal(validateCart(config, live.get(), 'checkout', products).ok, false);
        live.set({ ...held, lines: held.lines.filter(line => line.sku !== published.sku) });
        live.reconcile();
        assert.deepEqual(live.get(), selected);
      } finally { live.close(); }
    } finally {
      first.close();
      restored?.close();
      if (previous) Object.defineProperty(globalThis, 'window', previous);
      else Reflect.deleteProperty(globalThis, 'window');
    }
  });
}

for (const original of Object.values(demoConfigurations)) {
  test(`${original.id}: owned minimum three and threshold 10000 need no managed test edits`, () => {
    const config = offerFixture(original);
    config.offer.minUnits = 3;
    config.offer.freeShippingFromMinor = 10000;
    assertConfig(config);
    const below = evaluateOffer(config, cart(config));
    assert.equal(below.ok, false);
    if (!below.ok) assert.deepEqual(below.issues, [{ code: 'minimum_units', limit: 3 }]);
    const selected = cart(config);
    selected.lines[0]!.quantity = 3;
    const result = evaluateOffer(config, selected);
    assert.ok(result.ok);
    assert.equal(result.quote.subtotalMinor, 11703);
    assert.equal(result.quote.shippingMinor, 0);
    const recurring = evaluateOffer(config, { ...selected, mode: 'subscription', cadenceDays: 28 });
    assert.ok(recurring.ok);
    assert.equal(recurring.quote.discountMinor, 0);
    assert.equal(recurring.quote.modeDiscountMinor, 603);
    assert.equal(recurring.quote.totalMinor, 11100);
  });
}


for (const id of ['', 'Upper', 'two words', '../escape', '-prefix', 'suffix-', 'two--dashes', 'x'.repeat(81)]) {
  test(`configuration refuses a non-slug identity: ${id}`, () => {
    const config = offerFixture(Object.values(demoConfigurations)[0]!);
    config.id = id;
    assert.throws(() => assertConfig(config), { message: 'starter_configuration_invalid' });
  });
}

test('configuration accepts a third fictional slug without changing the shared type', () => {
  const config = offerFixture(Object.values(demoConfigurations)[0]!);
  config.id = 'harbor-objects';
  assertConfig(config);
  assert.ok(evaluateOffer(config, cart(config)).ok);
});


test('host arguments have a non-secret loopback default and explicit configuration, port and listen', () => {
  assert.deepEqual(parseHostArguments([]), { configuration: undefined, port: 4319, listen: '127.0.0.1' });
  assert.deepEqual(parseHostArguments(['--configuration', 'harbor-objects', '--port', '4321', '--listen', '0.0.0.0']),
    { configuration: 'harbor-objects', port: 4321, listen: '0.0.0.0' });
});

test('host arguments accept private file paths and a static root', () => {
  assert.deepEqual(parseHostArguments(['--quote-acceptance-key-file', '/private/quote-key.json',
    '--catalogue-publication-password-file', '/private/publication-password',
    '--database-url-file', '/private/runtime-url', '--static-root', './client-build']), {
    configuration: undefined, port: 4319, listen: '127.0.0.1', quoteAcceptanceKeyFile: '/private/quote-key.json',
    cataloguePublicationPasswordFile: '/private/publication-password', databaseUrlFile: '/private/runtime-url', staticRoot: './client-build',
  });
});

for (const [args, code] of [
  [['--unknown', 'value'], 'starter_argument_unknown'],
  [['--port'], 'starter_argument_value_required'],
  [['--static-root'], 'starter_argument_value_required'],
  [['--managed-cutover-file'], 'starter_argument_value_required'],
  [['--managed-cutover-file', 'release.json'], 'starter_cutover_database_required'],
  [['--managed-cutover-file', 'release.json', '--data-mode', 'fixture'], 'starter_cutover_database_required'],
  [['--managed-cutover-file', 'release.json', '--database-url-file', 'runtime', '--static-root', './other'], 'starter_cutover_database_required'],
  [['--database-url-file', '--port', '4319'], 'starter_argument_value_required'],
  [['--database-url-file', 'runtime-url', '--database-url', 'postgresql://starter_runtime@database/neutral_store'], 'starter_database_url_options_conflict'],
  [['--database-url', 'postgresql://starter_runtime@database/neutral_store', '--database-url-file', 'runtime-url'], 'starter_database_url_options_conflict'],
  [['--configuration', '--port', '4319'], 'starter_argument_value_required'],
  [['--port', 'NaN'], 'starter_port_invalid'],
  [['--port', '4e3'], 'starter_port_invalid'],
  [['--port', '4319.5'], 'starter_port_invalid'],
  [['--port', '80'], 'starter_port_invalid'],
  [['--port', '65536'], 'starter_port_invalid'],
  [['--listen', '192.0.2.1'], 'starter_listen_invalid'],
  [['--port', '4319', '--port', '4320'], 'starter_argument_duplicate'],
] as const) {
  test(`host arguments refuse ${args.join(' ')}`, () => {
    assert.throws(() => parseHostArguments(args), { message: new RegExp(`^${code}\\nObserved: .+\\nCause: .+\\nFix: .+\\nRecheck: .+`, 'u') });
  });
}

test('fictional market formats validate without a named deployment market', () => {
  const config = structuredClone(Object.values(demoConfigurations)[0]!);
  config.market = { country: 'ZZ', currency: 'XTS', timezone: 'UTC', locales: config.market.locales, defaultLocale: config.market.defaultLocale };
  for (const product of config.offer.products) product.unitPrice.currency = 'XTS';
  assertConfig(config);
  for (const market of [{ ...config.market, currency: 'bad' }, { ...config.market, country: 'bad' },
    { ...config.market, timezone: 'Invalid/Timezone' }]) {
    assert.throws(() => assertConfig({ ...config, market }), { message: 'starter_market_invalid' });
  }
});


for (const original of Object.values(demoConfigurations)) test(`${original.id}: admission independently enforces native cadence, line and quantity bounds`, () => {
  const config = offerFixture(original);
  config.subscriptionOffers.classic.days = set(90);
  config.subscriptionOffers.classic.bySku = { [config.offer.products[0]!.sku]: [{ days: set(90),quantities: set(1,2) }] };
  config.offer.maxUnits = 100;
  const input = { ...cart(config), mode: 'subscription', cadenceDays: 90 };
  assert.ok(evaluateOffer(config, input).ok);
  assert.deepEqual(evaluateOffer(config, { ...input, cadenceDays: 91 }), { ok: false, issues: [{ code: 'cadence_unavailable' }] });
  assert.equal(evaluateOffer(config, { ...input, lines: [{ sku: config.offer.products[0]!.sku, quantity: 100 }] }).ok, false);
  config.offer.products = Array.from({ length: 51 }, (_, index) => ({ ...config.offer.products[0]!, sku: `BOUND-${index}` }));
  assert.deepEqual(evaluateOffer(config, { ...input, lines: config.offer.products.map(product => ({ sku: product.sku, quantity: 1 })) }),
    { ok: false, issues: [{ code: 'cart_invalid' }] });
});

test('graduation checks servicing cadence without widening checkout choices', () => {
  const config = offerFixture(Object.values(demoConfigurations)[0]!);
  config.subscriptionOffers.classic.checkoutDays = set(14,21);
  config.subscriptionOffers.classic.days = set(14,21,28);
  const selected = { ...cart(config),mode: 'subscription',cadenceDays: 28 };
  assert.equal(validateCart(config,selected).ok,false);
  assert.equal(validateCart(config,selected,'graduation').ok,true);
});

test('a v2 selection has stable keys, distinct purchase modes and exactly one plan when needed', async () => {
  const { parseCheckoutCart } = await import('../shared/offer.ts');
  const configuration = 'supplements';
  const a = { lineKey: 'a', mode: 'subscription', quantity: 1, sku: 'A' };
  const b = { ...a, lineKey: 'b', mode: 'one_time' };
  const subscription = { offerVersion: 'classic', cadenceDays: 28 };
  const selection = { schemaVersion: 2, configuration, lines: [a, b], subscription };
  const parse = (patch: Record<string, unknown>) => parseCheckoutCart(configuration, { ...selection, ...patch });
  const result = parse({});
  assert.equal(result.ok, true);
  assert.deepEqual(result.selection, selection);
  assert.equal(result.cart.mode, 'subscription');
  assert.equal(result.cart.cadenceDays, 28);
  assert.equal(parse({ lines: [b, { ...a, quantity: 2 }] }).ok, true);
  assert.equal(parseCheckoutCart(configuration, { schemaVersion: 2, configuration, lines: [b] }).ok, true);
  for (const patch of [
    { lines: [b] }, { subscription: null }, { subscription: { ...subscription, cadenceDays: 0 } },
    { lines: [a, { ...b, lineKey: 'a' }] }, { lines: [a, { ...b, mode: 'subscription' }] },
    { lines: [{ ...a, lineKey: '' }] }, { lines: [{ ...a, quantity: -1 }] },
    { lines: [a, { ...b, bundle: 'kit' }] }, { lines: [a, { ...b, mode: 'trial' }] },
    { lines: [{ ...a, cadenceDays: 14 }] }, { subscription: { ...subscription, next: 14 } },
    { currency: 'USD' }, { mode: 'one_time' }, { subscriptions: [subscription] },
    { configuration: 'different' }, { schemaVersion: 1 },
  ]) assert.equal(parse(patch).ok, false, JSON.stringify(patch));
});

test('local V2 quotes preserve extras and intervals without promising a payment or renewal', async () => {
  const config = offerFixture(selectDemoConfiguration());
  const [a, b] = config.offer.products;
  const short = { lineKey: 'short', sku: a!.sku, mode: 'subscription', quantity: 2 } as const;
  const long = { ...short, lineKey: 'long', sku: b!.sku };
  const extra = { ...long, lineKey: 'extra', mode: 'one_time' } as const;
  config.offer.purchaseSelectionVersion = 2;
  config.offer.independentRenewals = true;
  config.quote.acquisition.enabled = false;
  config.renewal.enabled = false;
  const mixed = withPlan(config, [short, extra], 28);
  const groups = withPlan(config, [short, long], 28, { key: 'long', days: 56 });
  const predict = (cart: typeof mixed) => offerCapabilities(config, { cart, payment: 'sandbox',
    acquisitionCapability: ACQUISITION_TERMS_CAPABILITY });
  const now = Date.parse(config.quote.acquisition.effectiveFrom);
  async function price(selection: typeof mixed) {
    const { display, quote, purchase } = predict(selection);
    assert.equal(display.eligibility, 'eligible');
    assert.equal(quote.eligibility, 'eligible');
    assert.equal(purchase.eligibility, 'eligible');
    assert.equal(purchase.runtime, 'unknown');
    const priced = await fixtureQuote(config, structuredClone(selection), now);
    assert.ok(priced.ok);
    assert.deepEqual(priced.value.purchaseSelection, selection);
    return priced.value;
  }
  const initial = await price(mixed);
  const schedule = initial.renewalSchedule!;
  assert.equal(schedule.nextTotalMinor - schedule.nextShippingMinor, initial.lines[0]!.lineMinor);
  const separate = await price(groups);
  assert.deepEqual(separate.renewalSchedule?.groups?.map(({ cadenceDays, lineKeys }) => ({ cadenceDays, lineKeys })),
    groups.subscription!.groups);
  config.offer.independentRenewals = false;
  assert.equal(predict(groups).quote.reason, 'independent_disabled');
  assert.deepEqual(await fixtureQuote(config, groups, now), { ok: false, code: 'purchase_mode_unavailable' });
  config.offer.independentRenewals = true;
  config.quote.acquisition.enabled = true;
  for (const selection of [mixed, groups]) {
    const blocked = predict(selection);
    assert.equal(blocked.quote.reason, 'acquisition_enabled');
    assert.equal(blocked.purchase.eligibility, 'blocked');
    assert.deepEqual(await fixtureQuote(config, selection, now), { ok: false, code: 'purchase_mode_unavailable' });
  }
  const single = withPlan(config, [short], 28);
  const offered = predict(single);
  assert.ok((await price(single)).discountMinor > 0);
  assert.equal(offered.renewal.reason, 'renewal_disabled');
  assert.equal(offered.recovery.reason, 'renewal_disabled');
  const services = createSubscriptionServices({ enabled: config.renewal.enabled, capabilities: NATIVE_SUBSCRIPTION_CAPABILITIES,
    readiness: async () => assert.fail('disabled job must skip readiness'),
    run: async () => assert.fail('disabled job must skip renewals and retries') });
  assert.deepEqual(await services.run(), { kind: 'refused', code: 'disabled' });
});

test('a refused configuration names the rejected field and keeps its code', () => {
  // The rules hold for every store. This takes the configuration that the owner has and fixes the values that the cases rely on.
  const store = structuredClone(Object.values(configurations)[0]!);
  store.offer = { ...store.offer, minUnits: 1, maxUnits: 20, cadenceDays: [30, 60], defaultCadenceDays: 30, subscriptionDiscountBps: 1000,
    subscriptionRoundingQuantumMinor: 100, bundleOffers: [], products: [{ ...store.offer.products[0]!, sku: 'FIRST', slug: 'first',
      permittedPurchaseModes: ['one_time', 'subscription'], unitPrice: { currency: store.market.currency, amountMinor: 9900 } }] };
  store.purchase.stock.quantities = { FIRST: 1 };
  delete store.purchase.taxBasis;
  assert.doesNotThrow(() => assertConfig(store));
  const changed = (...edits: [path: string, value: unknown][]) => {
    const config = structuredClone(store);
    for (const [path, value] of edits) {
      const keys = path.split('.'), last = keys.pop()!;
      const target = keys.reduce((node, key) => Reflect.get(node, key) as object, config as object);
      Reflect.set(target, last, value);
    }
    return config;
  };
  const { products } = store.offer;
  const cases: [code: string, path: string, ...edits: [path: string, value: unknown][]][] = [
    ['starter_configuration_invalid', 'policyAuthority', ['policyAuthority', 'file']],
    ['starter_configuration_invalid', 'demoDiagnostics', ['demoDiagnostics', 'true']],
    ['starter_configuration_invalid', 'id', ['id', 'Bad Id']],
    ['starter_configuration_invalid', 'id', ['id', 'bad--id']],
    ['starter_configuration_invalid', 'legal.revision', ['legal.revision', ' r1'], ['brand.name', undefined]],
    ['starter_subscription_creation_invalid', 'subscriptionCreation.editWindowHours', ['subscriptionCreation.editWindowHours', 0]],
    ['inventory_renewal_protection_policy_invalid', 'inventory.renewalProtection.renewalProtectionDays', ['inventory.renewalProtection.renewalProtectionDays', 0]],
    ['inventory_renewal_protection_policy_invalid', 'inventory.renewalProtection.revision', ['inventory.renewalProtection.revision', ' ']],
    ['starter_configuration_invalid', 'legal.revision', ['legal.revision', ' r1']],
    ['starter_configuration_invalid', 'features.risk', ['features.risk', true]],
    ['starter_configuration_invalid', 'offer.bundleSales', ['offer.bundleSales', 'yes']],
    ['starter_configuration_invalid', 'offer.independentRenewals', ['offer.independentRenewals', 'yes']],
    ['starter_market_invalid', 'market.country', ['market.country', 'usa']],
    ['starter_market_invalid', 'market.timezone', ['market.timezone', 'Mars/Base']],
    ['starter_market_invalid', 'market.timezone', ['market.timezone', 'America/New_york']],
    ['starter_theme_invalid', 'theme.accent', ['theme.accent', 'red']],
    ['starter_offer_invalid', 'offer.shippingMinor', ['offer.shippingMinor', 2147483648]],
    // The first broken rule names the field when two fields are broken.
    ['starter_offer_invalid', 'offer.shippingMinor', ['offer.shippingMinor', -1], ['offer.minUnits', 0]],
    ['starter_purchase_configuration_invalid', 'purchase.inputLimits.phone', ['purchase.inputLimits.phone', 65], ['purchase.inputLimits.text', 0]],
    ['starter_offer_invalid', 'offer.cadenceDays', ['offer.cadenceDays', []]],
    ['starter_offer_invalid', 'offer.cadenceDays', ['offer.cadenceDays', [0, 1]], ['offer.defaultCadenceDays', 1]],
    ['starter_offer_invalid', 'offer.defaultCadenceDays', ['offer.defaultCadenceDays', 3]],
    ['starter_units_above_representation', 'offer.maxUnits', ['offer.maxUnits', 101]],
    // The unit limit still wins over a later offer refusal.
    ['starter_units_above_representation', 'offer.maxUnits', ['offer.maxUnits', 101], ['offer.shippingMinor', 2147483648]],
    ['starter_purchase_configuration_invalid', 'purchase.tax.vatRateBps', ['purchase.tax.vatRateBps', 10001]],
    ['starter_purchase_configuration_invalid', 'purchase.inputLimits.text', ['purchase.inputLimits.text', 201]],
    ['starter_purchase_configuration_invalid', 'purchase.stock.staleAfter', ['purchase.stock.staleAfter', store.purchase.stock.collectedAt]],
    ['starter_purchase_configuration_invalid', 'purchase.stock.quantities', ['purchase.stock.quantities.OTHER', 1]],
    ['starter_catalog_empty', 'offer.products', ['offer.products', []]],
    ['starter_product_invalid', 'offer.products[1].media', ['offer.products', [products[0], { ...products[0]!, sku: 'SECOND', slug: 'second', media: 'x.svg' }]]],
    ['starter_market_invalid', 'market.country', ['market.country', ['US']]],
    ['starter_offer_invalid', 'offer.minUnits', ['offer.minUnits', 101]],
    ['starter_offer_invalid', 'offer.cadenceDays', ['offer.cadenceDays', Array(1)], ['offer.defaultCadenceDays', undefined]],
    ['starter_offer_invalid', 'offer.defaultCadenceDays', ['offer.cadenceDays', [0, 30]], ['offer.defaultCadenceDays', 31]],
    ['starter_purchase_configuration_invalid', 'purchase.inputLimits.text', ['purchase.inputLimits.text', 201], ['purchase.sandbox', undefined]],
    ['starter_product_invalid', 'offer.bundleOffers[0].contents[0].sku', ['offer.bundleOffers', [{ code: 'box', permittedPurchaseModes: ['one_time'], contents: [{ sku: 'MISSING', quantity: 1 }] }]]],
  ];
  for (const [code, path, ...edits] of cases) {
    assert.throws(() => assertConfig(changed(...edits)), error => {
      const diagnostic = readStarterDiagnostic(error);
      assert.deepEqual([diagnostic?.code, diagnostic?.guidance?.path], [code, path]);
      assert.ok(diagnostic?.guidance?.fix.startsWith(`${path} must be `));
      return true;
    }, path);
  }
  assert.throws(() => assertConfig(changed(['offer.products', [...products, products[0]]])), error =>
    readStarterDiagnostic(error)?.guidance?.path === `offer.products[${products.length}].sku`);
  const refusal = (...edits: [path: string, value: unknown][]) => {
    try { assertConfig(changed(...edits)); } catch (error) { return readStarterDiagnostic(error); }
    return undefined;
  };
  // Each message quotes its rule. A value that follows the rule, and any rule that links it to another field, is accepted.
  const { offer, purchase } = store;
  for (const [path, value, rule, accepted] of [
    ['offer.minUnits', 101, 'must be a whole number from 1 to 100.', 12],
    ['offer.minUnits', -1, 'must be a whole number from 1 to 100.', 12],
    ['offer.maxUnits', 0, 'must be at least offer.minUnits.', 1],
    ['offer.shippingMinor', -1, 'must be a whole amount in minor units from 0 to 2147483647.', 0],
    ['offer.cadenceDays', [0], 'must be a list with only whole numbers of days from 1 to 3660, at least one.', [offer.defaultCadenceDays]],
    ['purchase.contact.acquisitionSource', ' ', 'must be at most 100 characters that are not all blank.', 'site'],
    ['purchase.tax.legalBasis', '\t', 'must be 1 to 200 characters, not counting whitespace at either end.', 'basis'],
    ['legal.revision', '\tr1', 'must be 1 to 64 characters without whitespace at either end.', 'r1'],
    ['theme.accent', 'red', 'must be # followed by six of the characters 0-9, a-f and A-F, such as #1a2b3c.', '#1a2b3c'],
    ['purchase.tax.category', 'tax\u0661', 'must be characters from a-z, 0-9 and _, starting with a-z.', 'tax1'],
    ['purchase.sandbox.recoveryUrlPath', '/', 'must be a / followed by one or more of the characters a-z, A-Z, 0-9, -, _ and /, such as /recovery.', '/recovery'],
    ['purchase.stock.staleAfter', 'soon', 'must be a date that Node.js can read, with or without a time, such as 2030-01-31T12:00:00.000Z.', purchase.stock.staleAfter],
    ['purchase.stock.staleAfter', purchase.stock.collectedAt, 'must be later than purchase.stock.collectedAt.', purchase.stock.staleAfter],
    ['market.timezone', 'CET', 'must be UTC or an IANA time zone name with a slash that Node.js knows, such as America/New_York. Each part must start with a capital letter, a part of four or more capital letters only is refused, and so is a name that differs only in letter case from the name that Node.js returns for it.', 'UTC'],
    ['market.locales', [], 'must be a list with at least one language, each named once.', [store.market.defaultLocale]],
    ['market.locales', 'en', 'must be a list with at least one language, each named once.', [store.market.defaultLocale]],
    ['market.locales', Array(1), 'must have only the languages en and pl.', [store.market.defaultLocale]],
    ['market.defaultLocale', 'de', `must be one of the values in market.locales: ${store.market.locales.join(' or ')}.`, store.market.defaultLocale],
  ] as const) {
    assert.equal(refusal([path, value])?.guidance?.fix, `${path} ${rule}`);
    assert.doesNotThrow(() => assertConfig(changed([path, accepted])), path);
  }
  assert.ok(refusal(['purchase.stock.quantities', { ...store.purchase.stock.quantities, 'A\nB': 1 }])?.guidance?.fix === 'purchase.stock.quantities must be an object with only the SKUs from offer.products as its keys. "A\\nB" is not one of them.');
  // Two broken rules are named one after the other.
  assert.equal(refusal(['offer.shippingMinor', 0], ['offer.minUnits', 0])?.guidance?.path, 'offer.minUnits');
  for (const edit of [['offer.subscriptionDiscountBps', 10000], ['offer.subscriptionRoundingQuantumMinor', 2147483648],
    ['offer.products.0.unitPrice.amountMinor', 1]] as [string, unknown][]) {
    assert.deepEqual(refusal(edit)?.guidance, { path: 'offer.products[0].unitPrice.amountMinor',
      fix: `The price of ${products[0]!.sku} must be a whole amount in minor units from 1 to 2147483647 after offer.subscriptionDiscountBps and offer.subscriptionRoundingQuantumMinor. It is 0.` });
  }
  // A long unsupported language still has a code that the refusal catalogue knows.
  for (const [name, reported] of [['a'.repeat(33), 'invalid'], ['a'.repeat(32), 'a'.repeat(32)], ['de\n', 'invalid'], ['', 'invalid'], [7, '7']] as const) {
    assert.equal(refusal(['market.locales', ['en', name]])?.code, `starter_locale_unsupported: ${reported}`);
  }
  // A bundle names the entry that breaks the rule, and a native bundle also accepts an omitted tax basis.
  const sku = products[0]!.sku, groups = 'offer.bundleOffers[0].contents.groups[1]';
  const bundle = (contents: unknown, nativeVersions?: string[]): [string, unknown] => ['offer.bundleOffers', [{
    code: 'box', title: { en: 'Box', pl: 'Box' }, permittedPurchaseModes: ['one_time'], contents, ...(nativeVersions && { nativeVersions }) }]];
  for (const [group, field] of [[{ quantity: 1, skus: [] }, 'skus'], [{ quantity: 0, skus: [sku] }, 'quantity']] as const) {
    assert.equal(refusal(bundle({ pricing: 'fixed', groups: [{ quantity: 1, skus: [sku] }, group] }))?.guidance?.path, `${groups}.${field}`);
  }
  assert.equal(refusal(bundle([{ sku, quantity: 0 }]))?.guidance?.fix, `offer.bundleOffers[0].contents[0].quantity must be a whole number from 1 to ${Number.MAX_SAFE_INTEGER}.`);
  const two: [string, unknown][] = [['offer.products', [products[0], { ...products[0]!, sku: 'SECOND', slug: 'second' }]],
    ['purchase.stock.quantities', { [sku]: 1, SECOND: 1 }]];
  assert.equal(refusal(...two, bundle({ pricing: 'fixed', groups: [{ quantity: 1, skus: [sku, 'SECOND', sku] }] }))?.guidance?.path,
    'offer.bundleOffers[0].contents.groups[0].skus[2]');
  // An empty slot was accepted before and stays accepted.
  assert.doesNotThrow(() => assertConfig(changed(bundle(Object.assign(Array(2), { 1: { sku, quantity: 1 } })))));
  assert.doesNotThrow(() => assertConfig(changed(bundle({ pricing: 'fixed', groups: Object.assign(Array(2), { 1: { quantity: 1, skus: [sku] } }) }))));
  const native = [bundle({ pricing: 'fixed', groups: [{ quantity: 1, skus: [sku] }] }, ['version']), ['offer.purchaseSelectionVersion', 2],
    ['features.acquisition', false], ['quote.acquisition.enabled', false]] as [string, unknown][];
  // A frozen SKU list of its own class was accepted before and stays accepted.
  class FrozenList<T> extends Array<T> { constructor(...items: T[]) { super(...items); Object.freeze(this); } }
  assert.doesNotThrow(() => assertConfig(changed(bundle({ pricing: 'fixed', groups: [{ quantity: 1, skus: new FrozenList(sku) }] }))));
  // An indexed entry that enumeration skips is still checked.
  assert.equal(refusal(bundle({ pricing: 'fixed', groups: [{ quantity: 1, skus: Object.defineProperty([sku], 1, { value: 'NO\u2028' }) }] }))?.guidance?.fix,
    'offer.bundleOffers[0].contents.groups[0].skus[1] must be a SKU from offer.products. "NO\\u{2028}" is not one of them.');
  assert.equal(refusal(bundle({ pricing: 'fixed', groups: Object.defineProperty([{ quantity: 1, skus: [sku] }], 1, { value: { quantity: 0, skus: [sku] } }) }))?.guidance?.path,
    'offer.bundleOffers[0].contents.groups[1].quantity');
  for (const versions of [['version', 'BAD VERSION'], ['version', 'version']]) {
    assert.equal(refusal(bundle({ pricing: 'fixed', groups: [{ quantity: 1, skus: [sku] }] }, versions), ...native.slice(1))?.guidance?.path,
      'offer.bundleOffers[0].nativeVersions[1]');
  }
  // One empty version slot was accepted before and stays accepted; two were refused and stay refused.
  const slots = (count: number) => bundle({ pricing: 'fixed', groups: [{ quantity: 1, skus: [sku] }] }, Array(count));
  assert.doesNotThrow(() => assertConfig(changed(slots(1), ...native.slice(1))));
  assert.equal(refusal(slots(2), ...native.slice(1))?.guidance?.path, 'offer.bundleOffers[0].nativeVersions');
  assert.equal(refusal(bundle({ pricing: 'fixed', groups: [{ quantity: 1, skus: [undefined] }] }))?.code, 'starter_product_invalid');
  assert.equal(refusal(...native, ['purchase.taxBasis', 'tax_exclusive'])?.guidance?.fix,
    'purchase.taxBasis must be tax_inclusive or omitted because offer.bundleOffers[0].nativeVersions is set.');
  assert.doesNotThrow(() => assertConfig(changed(...native, ['purchase.taxBasis', undefined])));
  // An empty slot in the cadence list was accepted before and stays accepted.
  assert.doesNotThrow(() => assertConfig(changed(['offer.cadenceDays', Object.assign(Array(2), { 1: 30 })], ['offer.defaultCadenceDays', 30])));
  // Naming the field must not change what is accepted.
  assert.doesNotThrow(() => assertConfig(changed(['offer.subscriptionRoundingQuantumMinor', 2147483648],
    ['offer.products', products.map(product => ({ ...product, permittedPurchaseModes: ['one_time'] }))])));
  // Every other rule: the code, the field and the whole message.
  const max = Number.MAX_SAFE_INTEGER, fixed = { pricing: 'fixed', groups: [{ quantity: 1, skus: [sku] }] };
  const card = { code: 'box', title: { en: 'Box', pl: 'Box' }, permittedPurchaseModes: ['one_time'], contents: fixed };
  const cards = (...edits: object[]): [string, unknown] => ['offer.bundleOffers', edits.map(edit => ({ ...card, ...edit }))];
  const second = (edit: object): [string, unknown] => ['offer.products', [products[0], { ...products[0]!, sku: 'SECOND', slug: 'second', ...edit }]];
  const box = 'offer.bundleOffers[0]', because = `because ${box}.nativeVersions is set.`, modes = 'a list with one_time, subscription or both.';
  const reference = 'a reference that is not blank.', templateSlug = 'one or more of the characters a-z, 0-9 and -.';
  const configuration = 'starter_configuration_invalid', offerCode = 'starter_offer_invalid', purchaseCode = 'starter_purchase_configuration_invalid', productCode = 'starter_product_invalid';
  const rules: [code: string, path: string, rule: string, ...edits: [path: string, value: unknown][]][] = [
    ['inventory_renewal_protection_policy_invalid', 'inventory.renewalProtection', 'an object with only revision and renewalProtectionDays.', ['inventory.renewalProtection.extra', 1]],
    [configuration, 'brand.name', 'text that is not blank.', ['brand.name', ' ']],
    [offerCode, 'offer.subscriptionDiscountBps', 'a whole number from 0 to 10000.', ['offer.subscriptionDiscountBps', -1]],
    [offerCode, 'offer.subscriptionDiscountBps', 'a whole number from 0 to 10000.', ['offer.subscriptionDiscountBps', 10001]],
    [offerCode, 'offer.subscriptionRoundingQuantumMinor', `a whole number of minor units from 1 to ${max}.`, ['offer.subscriptionRoundingQuantumMinor', 0]],
    [offerCode, 'offer.freeShippingFromMinor', 'a whole amount in minor units from 0 to 2147483647.', ['offer.freeShippingFromMinor', 2147483648]],
    [offerCode, 'offer.savedCartDays', 'a whole number from 0 to 365, or omitted.', ['offer.savedCartDays', 366]],
    [purchaseCode, 'purchase.deliveryAlignment', 'auto_align, or omitted.', ['purchase.deliveryAlignment', 'manual']],
    [purchaseCode, 'purchase.responseFloorMs', `a whole number of milliseconds from 0 to ${max}.`, ['purchase.responseFloorMs', -1]],
    [purchaseCode, 'purchase.contact.lifecycleStage', 'lead, customer or inactive.', ['purchase.contact.lifecycleStage', 'other']],
    [purchaseCode, 'purchase.attemptLimits.maxPerEmail', `a whole number from 1 to ${max}.`, ['purchase.attemptLimits.maxPerEmail', 0]],
    [purchaseCode, 'purchase.attemptLimits.retentionMs', 'at least purchase.attemptLimits.windowMs.', ['purchase.attemptLimits.windowMs', 2], ['purchase.attemptLimits.retentionMs', 1]],
    ...Object.entries({ text: 200, postalCode: 32, email: 160, name: 80, phone: 64 }).flatMap(([key, limit]) => [0, limit + 1].map((value): typeof rules[number] =>
      [purchaseCode, `purchase.inputLimits.${key}`, `a whole number from 1 to ${limit}.`, [`purchase.inputLimits.${key}`, value]])),
    [purchaseCode, 'purchase.reservationMinutes', `a whole number from 1 to ${max}.`, ['purchase.reservationMinutes', 0]],
    [purchaseCode, 'purchase.stock.providerRef', reference, ['purchase.stock.providerRef', ' ']],
    [purchaseCode, 'purchase.stock.syncRunId', reference, ['purchase.stock.syncRunId', ' ']],
    [purchaseCode, 'purchase.stock.collectedAt', 'a date that Node.js can read, with or without a time, such as 2030-01-31T12:00:00.000Z.', ['purchase.stock.collectedAt', 'soon']],
    [purchaseCode, 'purchase.sandbox.dunningTemplateSlug', templateSlug, ['purchase.sandbox.dunningTemplateSlug', 'A']],
    [purchaseCode, 'purchase.sandbox.recoveryTemplateSlug', templateSlug, ['purchase.sandbox.recoveryTemplateSlug', 'A']],
    ...[-1, 2147483648].map((value): typeof rules[number] =>
      [purchaseCode, `purchase.stock.quantities.${sku}`, 'a whole number from 0 to 2147483647.', [`purchase.stock.quantities.${sku}`, value]]),
    [productCode, 'offer.products[1].slug', 'a slug that no earlier product uses.', second({ slug: products[0]!.slug })],
    [productCode, 'offer.products[1].sku', '1 to 80 of the characters A-Z, 0-9 and -.', second({ sku: 'bad' })],
    [productCode, 'offer.products[1].slug', '1 to 80 of the characters a-z, 0-9 and -.', second({ slug: 'BAD' })],
    [productCode, 'offer.products[1].unitPrice.amountMinor', 'a whole amount in minor units from 1 to 2147483647.', second({ unitPrice: { ...products[0]!.unitPrice, amountMinor: 0 } })],
    [productCode, 'offer.products[1].unitPrice.amountMinor', 'a whole amount in minor units from 1 to 2147483647.', second({ unitPrice: { ...products[0]!.unitPrice, amountMinor: 2147483648 } })],
    [productCode, 'offer.products[1].unitPrice.currency', `${store.market.currency}, the value of market.currency.`, second({ unitPrice: { amountMinor: 1, currency: store.market.currency === 'USD' ? 'EUR' : 'USD' } })],
    [productCode, 'offer.products[1].permittedPurchaseModes', modes, second({ permittedPurchaseModes: [] })],
    [productCode, `${box}.code`, '1 to 128 of the characters a-z, A-Z, 0-9, ., _, : and -.', cards({ code: 'a b' })],
    [productCode, 'offer.bundleOffers[1].code', 'a code that no earlier offer or version uses.', cards({}, {})],
    [productCode, `${box}.contents.groups`, 'a list with at least one entry.', cards({ contents: { ...fixed, groups: [] } })],
    [productCode, `${box}.contents.groups`, 'entries with a total quantity up to 20, the value of offer.maxUnits.', cards({ contents: { ...fixed, groups: [{ quantity: 21, skus: [sku] }] } })],
    [productCode, `${box}.permittedPurchaseModes`, modes, cards({ permittedPurchaseModes: ['other'] })],
    [productCode, `${box}.fixtureTargetMinor`, `a whole amount in minor units from 1 to ${max}, or omitted.`, cards({ fixtureTargetMinor: 0 })],
    [productCode, `${box}.nativeVersions`, 'a list with at least one version code, or omitted.', cards({ nativeVersions: [] })],
    [productCode, `${box}.contents`, `an object with groups ${because}`, cards({ contents: [{ sku, quantity: 1 }], nativeVersions: ['v'] })],
    [productCode, 'offer.purchaseSelectionVersion', `2 ${because}`, ...native, ['offer.purchaseSelectionVersion', undefined]],
    [productCode, 'features.acquisition', `false ${because}`, ...native, ['features.acquisition', true]],
    [productCode, 'quote.acquisition.enabled', `false ${because}`, ...native, ['quote.acquisition.enabled', true]],
    [productCode, 'offer.bundleOffers[1].nativeVersions[0]', 'a code that no earlier offer or version uses.', ...native.slice(1), cards({}, { code: 'other', nativeVersions: ['box'] })],
  ];
  for (const [code, path, rule, ...edits] of rules) {
    const refused = refusal(...edits);
    assert.deepEqual([refused?.code, refused?.guidance], [code, { path, fix: `${path} must be ${rule}` }]);
  }
  // The edges of every rule: the values that it accepts and the values that it refuses, each with that field named.
  const int32 = 2147483647, text = (length: number) => 'a'.repeat(length);
  const one = 'offer.products.0', group = 'offer.bundleOffers.0.contents.groups.0', box1 = cards({}), native1 = 'offer.bundleOffers.0.nativeVersions';
  const edges: [path: string, accepted: unknown[], refused: unknown[], ...edits: [path: string, value: unknown][]][] = [
    ['inventory.renewalProtection', [], [undefined]],
    ['inventory.renewalProtection.revision', ['r'], [7, '']],
    ['inventory.renewalProtection.renewalProtectionDays', [1, 3660], [0, 1.5, 3661]],
    ['subscriptionCreation.editWindowHours', [1, 720], [0, 1.5, 721]],
    ['policyAuthority', [undefined, 'repo', 'database'], ['other']],
    ['demoDiagnostics', [undefined, true, false], ['true', 1, null]],
    ['market.country', ['US'], [7, 'USA', '1US', 'US1']],
    ['market.currency', [], [['USD'], 'US', '1USD', 'USD1']],
    ['market.timezone', ['UTC'], [undefined, ['UTC']]],
    ['market.locales', [], ['en', [store.market.defaultLocale, store.market.defaultLocale]]],
    ['legal.revision', ['r', text(64)], [7, '', text(65)]],
    ['theme.accent', ['#ABCDEF'], ['a#abcdef', '#abcdef0']],
    ['offer.minUnits', [1, 100], [0, 1.5, 101], ['offer.maxUnits', 100]],
    ['offer.maxUnits', [1, 100], [1.5, 101]],
    ...['offer.shippingMinor', 'offer.freeShippingFromMinor', 'offer.fixtureSubscriptionFreeShippingFromMinor']
      .map((path): typeof edges[number] => [path, [0, int32], [-1, 1.5, int32 + 1]]),
    ['offer.subscriptionDiscountBps', [0], [1.5]],
    ['offer.subscriptionRoundingQuantumMinor', [1], [0, 1.5]],
    ['offer.savedCartDays', [undefined, 0, 365], [-1, 1.5, 366]],
    ['offer.cadenceDays', [[1, 30], [30, 3660]], [[30, 0], [30, 1.5], [30, 3661]]],
    ['offer.defaultCadenceDays', [], [0, 1.5], ['offer.cadenceDays', [0, 1.5, 30]]],
    ...['offer.independentRenewals', 'offer.bundleSales'].map((path): typeof edges[number] => [path, [undefined, true, false], ['yes']]),
    ['purchase.deliveryAlignment', [undefined, 'auto_align'], ['manual']],
    ['purchase.responseFloorMs', [0], [-1, 1.5]],
    ['purchase.contact.acquisitionSource', [text(100)], [' ', text(101)]],
    ...Object.keys(purchase.attemptLimits).map((key): typeof edges[number] => [`purchase.attemptLimits.${key}`, key === 'retentionMs' ? [purchase.attemptLimits.windowMs] : [1], [0, 1.5]]),
    ...Object.entries({ text: 200, postalCode: 32, email: 160, name: 80, phone: 64 }).map(([key, limit]): typeof edges[number] =>
      [`purchase.inputLimits.${key}`, [1, limit], [0, 1.5, limit + 1]]),
    ['purchase.reservationMinutes', [1], [0, 1.5]],
    ['purchase.tax.vatRateBps', [0, 10000], [-1, 1.5, 10001]],
    ['purchase.tax.category', ['a'], ['1a', 'a-']],
    ['purchase.tax.legalBasis', [text(200)], [' ', text(201)]],
    ...['purchase.sandbox.dunningTemplateSlug', 'purchase.sandbox.recoveryTemplateSlug'].map((path): typeof edges[number] => [path, ['a-1'], ['Aa', 'aA']]),
    ['purchase.sandbox.recoveryUrlPath', ['/a'], ['a/a', '/a?']],
    [`purchase.stock.quantities.${sku}`, [0, int32], [-1, 1.5, int32 + 1]],
    [`${one}.slug`, [text(80)], ['', text(81), 'Aa', 'aA']],
    [`${one}.unitPrice.amountMinor`, [int32], [0, 1.5, int32 + 1]],
    [`${one}.permittedPurchaseModes`, [['one_time'], ['subscription']], [[], ['one_time', 'other']]],
    ['offer.bundleOffers.0.code', [text(128)], ['', text(129)], box1],
    [`${group}.quantity`, [1, 20], [0, 1.5], box1],
    ['offer.bundleOffers.0.permittedPurchaseModes', [['subscription']], [[], ['one_time', 'other']], box1],
    ['offer.bundleOffers.0.fixtureTargetMinor', [undefined, 1], [0, 1.5], box1],
    [native1, [[text(120)]], ['v', []], ...native],
    [`${native1}.0`, ['v'], [['v'], '', text(121)], ...native],
  ];
  for (const [path, accepted, refused, ...edits] of edges) {
    for (const value of accepted) assert.doesNotThrow(() => assertConfig(changed(...structuredClone(edits), [path, value])), `${path} ${JSON.stringify(value)}`);
    const named = path.replace(/\.(\d+)/gu, '[$1]');
    for (const value of refused) assert.equal(refusal(...structuredClone(edits), [path, value])?.guidance?.path, named, `${path} ${JSON.stringify(value)}`);
  }
  for (const [value, valid] of [['A', true], ['A'.repeat(80), true], ['A'.repeat(81), false], ['aA', false], ['Aa', false]] as const) {
    assert.equal(refusal([`${one}.sku`, value], ['purchase.stock.quantities', { [value]: 1 }])?.guidance?.path, valid ? undefined : 'offer.products[0].sku');
  }
});
