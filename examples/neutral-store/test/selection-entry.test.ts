import { referenceCardProvider } from '../host/us-exclusive-tax.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { market } from '../owned/market.config.ts';
import { configurations } from '../owned/store.config.ts';
import { demoConfigurations, selectDemoConfiguration } from './fixtures/demo-store.ts';
import type { StoreConfig } from '../shared/config.ts';
import { emptyCart, validateCart, validateCheckoutCart, type Cart, type OfferIssue } from '../shared/offer.ts';
import { routes } from '../shared/routes.ts';
import { supportedLocales } from '../shared/locales.ts';
import type { StarterCatalogueItem } from '../shared/catalogue-products.ts';
import { decideSelectionEntry, defaultSellableCart, parseSelectionEntry, selectionEntryCopy, selectionEntryParameter, selectionEntryPath,
  settleCatalogueRequest, withoutSelectionEntry, type SelectionEntryCatalogue } from '../shared/selection-entry.ts';
import { addProduct, cartModes, createBrowserCart, editableCart, lineActions, removeCartLine, saleBundleCards, staleSelection, withPlan } from '../shared/cart-draft.ts';
import { minimumCart, range, set } from '../shared/subscription-offer.ts';

const root = new URL('..', import.meta.url).pathname;
const query = (path: string) => new URLSearchParams(path.slice(path.indexOf('?') + 1));
const locale = market.defaultLocale;
const codes = (issues: readonly OfferIssue[]) => issues.map(issue => issue.code);

/** The first offered cadence other than the default that `validateCart` admits for the lines, else the default. */
function admissibleCadence(config: StoreConfig, lines: Cart['lines']): number {
  const admits = (days: number) => validateCart(config, { schemaVersion: 1, configuration: config.id, mode: 'subscription', cadenceDays: days, lines }).ok;
  return config.offer.cadenceDays.find(days => days !== config.offer.defaultCadenceDays && admits(days)) ?? config.offer.defaultCadenceDays;
}

function selection(config: StoreConfig, mode: Cart['mode']): Cart {
  const [first, second] = config.offer.products;
  const lines = [{ sku: first!.sku, quantity: 1 }, ...(second ? [{ sku: second.sku, quantity: 1 }] : [])];
  return { schemaVersion: 1, configuration: config.id, mode,
    cadenceDays: mode === 'subscription' ? admissibleCadence(config, lines) : null, lines };
}

function decide(config: StoreConfig, path: string, cart: Cart = emptyCart(config),
  catalogue: SelectionEntryCatalogue = 'ready', products: readonly StarterCatalogueItem[] = config.offer.products) {
  return decideSelectionEntry(config, { query: query(path), cart, products, catalogue });
}

function refused(config: StoreConfig, path: string): OfferIssue[] {
  const parsed = parseSelectionEntry(config, query(path));
  if (parsed.kind === 'refused') return parsed.issues;
  if (parsed.kind === 'none') assert.fail(`not an entry: ${path}`);
  const validated = validateCart(config, parsed.candidate, 'checkout', config.offer.products);
  assert.equal(validated.ok, false, path);
  return validated.ok ? [] : validated.issues;
}

for (const config of Object.values(configurations)) {
  test(`${config.id}: a built selection reads back as the same cart in every purchase mode the store offers`, () => {
    for (const mode of ['one_time', 'subscription'] as const) {
      const minimum = minimumCart(config.offer, config.subscriptionOffers.classic, mode);
      // A published product, a bundle or a version 2 cart can still reach a minimum that this mode does not reach.
      if (!minimum) continue;
      const offered: Cart = { schemaVersion: 1, configuration: config.id, mode, cadenceDays: minimum.cadence, lines: [...minimum.lines] };
      assert.equal(validateCart(config, offered).ok, true, mode);
      const path = selectionEntryPath(locale, offered);
      assert.ok(path.startsWith(`${routes.cart[locale]}?`));
      const parsed = parseSelectionEntry(config, query(path));
      assert.equal(parsed.kind, 'read');
      if (parsed.kind === 'read') assert.deepEqual(parsed.candidate, offered);
    }
  });
}

// The remaining cases count exact units, so they use the demo stores.
for (const config of Object.values(demoConfigurations)) {
  test(`${config.id}: a built selection reads back as the same cart in both purchase modes`, () => {
    for (const mode of ['one_time', 'subscription'] as const) {
      assert.ok(minimumCart(config.offer, config.subscriptionOffers.classic, mode), mode);
      const offered = selection(config, mode);
      assert.equal(validateCart(config, offered).ok, true, mode);
      const path = selectionEntryPath(locale, offered);
      assert.ok(path.startsWith(`${routes.cart[locale]}?`));
      const parsed = parseSelectionEntry(config, query(path));
      assert.equal(parsed.kind, 'read');
      if (parsed.kind === 'read') assert.deepEqual(parsed.candidate, offered);
    }
  });

  test(`${config.id}: price-like parameters are ignored and never read`, () => {
    const offered = selection(config, 'one_time');
    const path = selectionEntryPath(locale, offered);
    const priced = `${path}&price=1&amount=1&unit_amount=1&total=1&currency=XXX&discount=100`;
    const parsed = parseSelectionEntry(config, query(priced));
    assert.equal(parsed.kind, 'read');
    if (parsed.kind !== 'read') return;
    assert.deepEqual(parsed.ignored, ['price', 'amount', 'unit_amount', 'total', 'currency', 'discount']);
    assert.deepEqual(parsed.candidate, offered);
    const fields = JSON.stringify(parsed.candidate);
    for (const name of ['price', 'amount', 'total', 'currency', 'discount']) assert.equal(fields.includes(name), false, name);
    const { ignored: pricedIgnored, ...withPrice } = decide(config, priced) as { ignored?: unknown };
    const { ignored: bareIgnored, ...without } = decide(config, path) as { ignored?: unknown };
    assert.deepEqual(withPrice, without);
    assert.deepEqual([pricedIgnored, bareIgnored], [parsed.ignored, []]);
  });

  test(`${config.id}: refusals use the cart's own codes and echo nothing unread`, () => {
    const sku = config.offer.products[0]!.sku, encoded = encodeURIComponent(sku);
    const one = (value: string) => `?mode=one_time&line=${value}`;
    assert.deepEqual(refused(config, one('UNKNOWN-SKU-0%3A1')), [{ code: 'unknown_sku', sku: 'UNKNOWN-SKU-0' }]);
    for (const quantity of ['0', '-1', '1.5', '02', '', '1234567890']) {
      assert.deepEqual(refused(config, one(`${encoded}%3A${quantity}`)), [{ code: 'quantity_invalid', sku }], quantity);
    }
    const over = config.offer.products.map(product => `line=${encodeURIComponent(product.sku)}%3A${config.offer.maxUnits}`).join('&');
    assert.ok(codes(refused(config, `?${over}`)).includes('maximum_units'));
    assert.deepEqual(codes(refused(config, `?line=${encoded}%3A1&line=${encoded}%3A1`)), ['duplicate_sku']);
    const fiftyOne = Array.from({ length: 51 }, (_, index) => `line=S${index}%3A1`).join('&');
    for (const path of [one('nocolon'), one('%3A1'), one(''), one(`${'A'.repeat(129)}%3A1`), one('%3Cb%3E%3A1'),
      `?${fiftyOne}`, `?mode=one_time&mode=one_time&line=${encoded}%3A1`, `?mode=weekly&line=${encoded}%3A1`,
      `?mode=subscription&cadence=28&cadence=28&line=${encoded}%3A1`, `?line=a+b%3A1`]) {
      assert.deepEqual(refused(config, path), [{ code: 'cart_invalid' }], path);
    }
    const offered = Math.max(...config.offer.cadenceDays);
    for (const cadence of [String(offered + 1), '007', '%2B7', '0', '-7']) {
      assert.deepEqual(codes(refused(config, `?mode=subscription&cadence=${cadence}&line=${encoded}%3A2`)), ['cadence_unavailable'], cadence);
    }
    const oneTimeOnly = structuredClone(config);
    oneTimeOnly.offer.products[0]!.permittedPurchaseModes = ['one_time'];
    const modeEntry = parseSelectionEntry(oneTimeOnly, query(`?mode=subscription&line=${encoded}%3A2`));
    assert.equal(modeEntry.kind, 'read');
    if (modeEntry.kind === 'read') {
      assert.equal(modeEntry.candidate.cadenceDays, config.offer.defaultCadenceDays);
      const result = validateCart(oneTimeOnly, modeEntry.candidate);
      assert.ok(!result.ok && codes(result.issues).includes('purchase_mode_unavailable'));
    }
    const ignoredCadence = parseSelectionEntry(config, query(`?cadence=x&mode=one_time&cadence=7&line=${encoded}%3A1`));
    assert.equal(ignoredCadence.kind, 'read');
    if (ignoredCadence.kind === 'read') assert.equal(ignoredCadence.candidate.cadenceDays, null);
    const flood = Array.from({ length: 5000 }, () => `line=${encoded}%3A1`).join('&');
    assert.deepEqual(refused(config, `?${flood}`), [{ code: 'cart_invalid' }]);
  });

  test(`${config.id}: the decision replaces only an empty cart and asks otherwise`, () => {
    const oneTime = selection(config, 'one_time'), subscription = selection(config, 'subscription');
    const oneTimePath = selectionEntryPath(locale, oneTime), subscriptionPath = selectionEntryPath(locale, subscription);
    assert.deepEqual(decide(config, routes.cart[locale]), { kind: 'none' });
    assert.deepEqual(decide(config, '?mode=subscription&cadence=28'), { kind: 'none' });
    assert.deepEqual(decide(config, oneTimePath), { kind: 'apply', cart: oneTime, ignored: [] });
    assert.deepEqual(decide(config, subscriptionPath), { kind: 'apply', cart: subscription, ignored: [] });
    assert.deepEqual(decide(config, subscriptionPath, oneTime), { kind: 'ask', cart: subscription, ignored: [] });
    assert.deepEqual(decide(config, oneTimePath, subscription), { kind: 'ask', cart: oneTime, ignored: [] });
    assert.deepEqual(decide(config, oneTimePath, oneTime), { kind: 'same', ignored: [] });
    assert.equal(decide(config, oneTimePath, { ...oneTime, lines: [...oneTime.lines].reverse() }).kind, 'same');
    const otherLines = { ...oneTime, lines: [{ sku: oneTime.lines[0]!.sku, quantity: 3 }] };
    assert.equal(decide(config, oneTimePath, otherLines).kind, 'ask');
    assert.deepEqual(decide(config, '?line=UNKNOWN-SKU-0%3A1', oneTime),
      { kind: 'refuse', issues: [{ code: 'unknown_sku', sku: 'UNKNOWN-SKU-0' }], ignored: [] });
    const minimum = structuredClone(config);
    minimum.offer.minUnits = 2;
    const below = `?line=${encodeURIComponent(config.offer.products[0]!.sku)}%3A1`;
    assert.deepEqual(decide(minimum, below), { kind: 'refuse', issues: [{ code: 'minimum_units', limit: 2 }], ignored: [] });
    assert.deepEqual(decide(config, oneTimePath, oneTime, 'loading'), { kind: 'wait' });
    assert.deepEqual(decide(config, oneTimePath, emptyCart(config), 'unavailable'), { kind: 'catalogue_unavailable' });
    assert.deepEqual(decide(config, oneTimePath, emptyCart(config), 'unbound', []), { kind: 'apply', cart: oneTime, ignored: [] });
  });

  test(`${config.id}: a link valid only against the configured products follows the catalogue state`, () => {
    const offered = selection(config, 'one_time');
    const path = selectionEntryPath(locale, offered);
    const live = config.offer.products.map(product => ({ ...product, sku: `${product.sku}-LIVE` }));
    assert.equal(decide(config, path, emptyCart(config), 'ready', live).kind, 'refuse');
    assert.deepEqual(decide(config, path, emptyCart(config), 'unbound', live), { kind: 'apply', cart: offered, ignored: [] });
  });
}

function withCadences(cadenceDays: number[], defaultCadenceDays: number) {
  const config = structuredClone(selectDemoConfiguration());
  const plan = config.subscriptionOffers.classic;
  plan.days = set(...cadenceDays);
  plan.defaultDays = defaultCadenceDays;
  delete plan.checkoutDays;
  plan.bySku = Object.fromEntries(config.offer.products.map(product => [product.sku, [{ days: plan.days, quantities: range(1, 99, 1) }]]));
  Object.assign(config.offer, { cadenceDays, defaultCadenceDays });
  return config;
}

test('group intervals belong to recurring lines only and collapse back to the single-plan contract', () => {
  const config = withCadences([28, 56], 28);
  config.offer.purchaseSelectionVersion = 2;
  config.offer.independentRenewals = false;
  config.quote.acquisition.enabled = false;
  const [a, b] = config.offer.products;
  const cart = withPlan(config, [
    { lineKey: 'short', sku: a!.sku, mode: 'subscription', quantity: 2 },
    { lineKey: 'long', sku: b!.sku, mode: 'subscription', quantity: 2 },
    { lineKey: 'extra', sku: a!.sku, mode: 'one_time', quantity: 1 },
  ], 28, { key: 'long', days: 56 });
  assert.equal(validateCheckoutCart(config, cart).ok, false);
  config.offer.independentRenewals = true;
  assert.equal(validateCheckoutCart(config, cart).ok, true);
  assert.deepEqual(cart.subscription?.groups, [
    { cadenceDays: 28, lineKeys: ['short'] }, { cadenceDays: 56, lineKeys: ['long'] },
  ]);
  const edited = withPlan(config, cart.lines.map(line => ({ ...line, quantity: 3 })), cart.subscription);
  assert.deepEqual(edited.subscription, cart.subscription);
  const single = withPlan(config, edited.lines, edited.subscription, { key: 'short', days: 56 });
  assert.deepEqual(single.subscription, { offerVersion: cart.subscription!.offerVersion, cadenceDays: 56 });
  const removed = removeCartLine(config, cart, 'short');
  assert.ok(removed.schemaVersion === 2);
  assert.deepEqual(removed.subscription, single.subscription);
  for (const [days, keys] of [[56, ['short']], [56, ['extra']], [56, []], [28, ['long']], [14, ['long']], [31, ['long']]] as const) {
    const candidate: unknown = { ...cart.subscription, groups: [{ cadenceDays: 28, lineKeys: ['short'] }, { cadenceDays: days, lineKeys: keys }] };
    assert.equal(validateCheckoutCart(config, { ...cart, subscription: candidate }).ok, false);
  }
  config.quote.acquisition.enabled = true;
  assert.equal(validateCheckoutCart(config, cart).ok, false);
});

test('offer capabilities require recurring client support and distinguish disabled jobs from manual net recovery', async () => {
  const { offerCapabilities } = await import('../host/offer-capabilities.ts');
  const current = withCadences([28, 56], 28);
  current.renewal.enabled = false;
  const cart = { schemaVersion: 1, configuration: current.id, mode: 'subscription', cadenceDays: current.offer.defaultCadenceDays,
    lines: [{ sku: current.offer.products[0]!.sku, quantity: 2 }] };
  const old = offerCapabilities(current, { cart });
  assert.equal(old.display.eligibility, 'eligible');
  assert.equal(old.quote.reason, 'acquisition_terms_capability_required');
  assert.equal(old.purchase.eligibility, 'blocked');
  const proposal = { cart, acquisitionCapability: 'subscription-acquisition.v1' };
  const currentClient = offerCapabilities(current, proposal);
  assert.equal(currentClient.quote.eligibility, 'eligible');
  assert.equal(currentClient.renewal.missingBinding, 'renewal.enabled');
  assert.equal(currentClient.recovery.eligibility, 'blocked');
  assert.equal(offerCapabilities(current, { ...proposal, promoCodes: ['SAVE'] }).quote.reason, 'starter_promotion_codes_unsupported');
  current.renewal.enabled = true;
  assert.equal(offerCapabilities(current, { ...proposal, payment: 'missing' }).renewal.reason, 'payment_channel_required');
  current.purchase.taxBasis = 'tax_exclusive';
  current.quote.acquisition.enabled = true;
  const net = offerCapabilities(current, proposal);
  assert.equal(net.quote.reason, 'subscription_intro_or_trial_unsupported');
  assert.deepEqual(net.recovery, offerCapabilities({ ...current, purchase: { ...current.purchase, taxBasis: 'tax_inclusive' } }, proposal).recovery);
  assert.equal(net.recovery.eligibility, 'eligible');
  current.quote.acquisition.enabled = false;
  assert.equal(offerCapabilities(current, { ...proposal, benefit: 'intro' }).operatorEdit.reason, 'exclusive_tax');
  assert.equal(offerCapabilities(current, proposal).quote.missingBinding, 'purchase.taxExclusive');
  const invalid = offerCapabilities(current, { cart: { ...cart, lines: [{ ...cart.lines[0], mode: 'one_time' }] } });
  assert.equal(invalid.display.reason, 'cart_invalid');
  assert.equal(invalid.purchase.eligibility, 'blocked');
});

test('US V2 capabilities separate offline mixed quotes from checkout and scoped independent renewals', async () => {
  const { offerCapabilities } = await import('../host/offer-capabilities.ts');
  const config = withCadences([28, 56], 28);
  Object.assign(config.market, { country: 'US', currency: 'USD' });
  const tax = { mode: 'test', channelKey: 'sandbox', providerKey: 'sandbox', installationRef: 'demo', paymentAccountRef: 'test' };
  Object.assign(config.purchase, { taxBasis: 'tax_exclusive', taxExclusive: tax });
  config.offer.purchaseSelectionVersion = 2;
  config.offer.independentRenewals = true;
  config.quote.acquisition.enabled = false;
  const short = { lineKey: 'short', sku: config.offer.products[0]!.sku, mode: 'subscription', quantity: 2 } as const;
  const long = { ...short, lineKey: 'long', sku: config.offer.products[1]!.sku };
  const mixed = withPlan(config, [short, { ...long, mode: 'one_time' }], 28);
  const independent = withPlan(config, [short, long], 28, { key: 'long', days: 56 });
  const check = (cart: typeof mixed, payment = 'provider') =>
    offerCapabilities(config, { cart, payment, acquisitionCapability: 'subscription-acquisition.v1' });
  assert.equal(check(mixed).display.eligibility, 'eligible');
  assert.equal(check(mixed).quote.eligibility, 'unknown');
  assert.equal(check(mixed).purchase.eligibility, 'blocked');
  tax.channelKey = 'card_gateway';
  assert.equal(check(mixed).purchase.eligibility, 'blocked');
  tax.providerKey = tax.channelKey;
  assert.equal(check(mixed).quote.eligibility, 'eligible');
  assert.equal(check(mixed).purchase.eligibility, 'eligible');
  assert.equal(check(mixed, 'sandbox').purchase.eligibility, 'blocked');
  assert.equal(check(independent).quote.eligibility, 'blocked');
  assert.equal(check(independent).purchase.eligibility, 'blocked');
  tax.channelKey = tax.providerKey = referenceCardProvider;
  for (const cart of [mixed, independent]) {
    assert.equal(check(cart).quote.eligibility, 'eligible');
    assert.equal(check(cart).purchase.eligibility, 'eligible');
    assert.equal(check(cart).purchase.runtime, 'unknown');
    assert.equal(check(cart, 'sandbox').quote.eligibility, 'blocked');
  }
  tax.paymentAccountRef = ' ';
  assert.equal(check(mixed).quote.eligibility, 'blocked');
  assert.equal(check(independent).quote.eligibility, 'blocked');
});

test('US test checkout admits independent recurring products and whole boxes without a sample', () => {
  const config = withCadences([28, 56], 28);
  Object.assign(config.market, { country: 'US', currency: 'USD' });
  Object.assign(config.purchase, { taxBasis: 'tax_exclusive', taxExclusive: {
    mode: 'test', channelKey: referenceCardProvider, providerKey: referenceCardProvider, installationRef: 'demo', paymentAccountRef: 'test',
  } });
  config.offer.purchaseSelectionVersion = 2;
  config.quote.acquisition.enabled = false;
  const [a, b] = config.offer.products;
  const short = { lineKey: 'short', sku: a!.sku, mode: 'subscription', quantity: 2 } as const;
  const long = { lineKey: 'long', sku: b!.sku, mode: 'subscription', quantity: 2 } as const;
  const cart = withPlan(config, [short, long], 28, { key: 'long', days: 56 });
  config.offer.independentRenewals = false;
  assert.equal(validateCheckoutCart(config, cart).ok, false);
  config.offer.independentRenewals = true;
  assert.equal(validateCheckoutCart(config, cart).ok, true);
  assert.equal(validateCheckoutCart(config, withPlan(config, [short, long], 28)).ok, false);
  const extra = { ...long, lineKey: 'extra', mode: 'one_time' } as const;
  assert.equal(validateCheckoutCart(config, { ...cart, lines: [...cart.lines, extra] }).ok, false);
  config.offer.bundleOffers = [{ code: 'BOX', title: { en: 'Box', pl: 'Box' },
    permittedPurchaseModes: ['subscription'], contents: [{ sku: b!.sku, quantity: 2 }] }];
  const box = { lineKey: 'long', bundle: { code: 'BOX' }, mode: 'subscription', quantity: 1 } as const;
  assert.equal(validateCheckoutCart(config, { ...cart, lines: [short, box] }).ok, true);
  config.quote.acquisition.enabled = true;
  assert.equal(validateCheckoutCart(config, cart).ok, false);
  config.quote.acquisition.enabled = false;
  config.purchase.taxExclusive!.mode = 'live';
  assert.equal(validateCheckoutCart(config, cart).ok, false);
});

test('per-line links preserve keys, the single plan and both modes of one SKU, or refuse before replacing a draft', () => {
  const config = structuredClone(selectDemoConfiguration());
  config.offer.purchaseSelectionVersion = 2;
  config.quote.acquisition.enabled = false;
  const [a, b] = config.offer.products;
  const cart = withPlan(config, [
    { lineKey: 'a', sku: a!.sku, mode: 'subscription', quantity: 1 },
    { lineKey: 'b', sku: a!.sku, mode: 'one_time', quantity: 1 },
    { lineKey: 'c', sku: b!.sku, mode: 'one_time', quantity: 1 },
  ]);
  const path = selectionEntryPath(locale, cart);
  assert.throws(() => selectionEntryPath(locale, Object.assign({}, cart, { mode: 'one_time' })), /starter_selection_entry_lines_invalid/);
  const params = query(path);
  const decoded = { kind: 'read_per_line', candidate: cart, ignored: [] };
  assert.deepEqual(parseSelectionEntry(config, params), decoded);
  assert.deepEqual(decide(config, path), { kind: 'apply', cart, ignored: [] });
  const held = (candidate: typeof cart) => decideSelectionEntry(config, { query: params, cart: candidate,
    products: config.offer.products, catalogue: 'ready' });
  assert.equal(held({ ...cart, lines: [...cart.lines].reverse() }).kind, 'same');
  const moved = structuredClone(cart);
  moved.lines[0]!.mode = 'one_time';
  moved.lines[1]!.mode = 'subscription';
  assert.equal(held(moved).kind, 'ask');
  const colon = withPlan(config, [{ lineKey: 'first', sku: 'A:variant.1', quantity: 2, mode: 'one_time' }]);
  assert.deepEqual(parseSelectionEntry(config, query(selectionEntryPath(locale, colon))), { ...decoded, candidate: colon });
  for (const extra of ['&mode=subscription', '&line=a:one_time:B:1', '&line=x:one_time:A:01', '&line=x:other:A:1', '&cadence=28']) {
    assert.equal(parseSelectionEntry(config, query(path + extra)).kind, 'refused');
  }
  delete config.offer.purchaseSelectionVersion;
  assert.equal(decide(config, path).kind, 'refuse');
});

test('returning through an unkeyed link preserves upgraded checkout keys only for an identical homogeneous selection', () => {
  const config = structuredClone(selectDemoConfiguration());
  config.offer.purchaseSelectionVersion = 2;
  for (const mode of ['one_time', 'subscription'] as const) {
    const original = selection(config, mode);
    const held = editableCart(config, original);
    assert.equal(held.schemaVersion, 2);
    if (held.schemaVersion !== 2) return;
    const before = structuredClone(held);
    const open = (cart: typeof held, entry: typeof held | Cart = original) => decideSelectionEntry(config, {
      query: query(selectionEntryPath(locale, entry)), cart, catalogue: 'ready', products: config.offer.products,
    });
    assert.equal(open(held).kind, 'same');
    assert.deepEqual(held, before);
    const changed = structuredClone(held);
    changed.lines[0]!.quantity += 1;
    assert.equal(open(changed).kind, 'ask');
    const changedMode = structuredClone(held);
    changedMode.lines[0]!.mode = mode === 'subscription' ? 'one_time' : 'subscription';
    assert.equal(open(withPlan(config, changedMode.lines, original.cadenceDays)).kind, 'ask');
    if (held.subscription) {
      const later = withPlan(config, held.lines, held.subscription.cadenceDays + 1);
      assert.equal(open(later).kind, 'ask');
    }
    const changedKey = structuredClone(held);
    changedKey.lines[0]!.lineKey = 'different';
    assert.equal(open(held, changedKey).kind, 'ask');
  }
});

test('US single-mode carts retain their wire version when mixed checkout is available', () => {
  const config = structuredClone(selectDemoConfiguration());
  config.offer.purchaseSelectionVersion = 2;
  config.purchase.taxBasis = 'tax_exclusive';
  for (const mode of ['one_time', 'subscription'] as const) {
    const initial = selection(config, mode);
    assert.equal(editableCart(config, initial), initial);
  }
});

test('the per-line editor keeps identities across a reload, merges like modes and gives a removed item a new key', t => {
  const config = structuredClone(selectDemoConfiguration());
  const initial = selection(config, 'subscription');
  assert.equal(editableCart(config, initial), initial);
  config.offer.purchaseSelectionVersion = 2;
  const cart = editableCart(config, initial);
  assert.equal(cart.schemaVersion, 2);
  if (cart.schemaVersion !== 2) return;
  const product = config.offer.products[0]!;
  const first = cart.lines[0]!;
  const unavailable = lineActions(config, cart, first, { ...product, permittedPurchaseModes: ['subscription'] });
  assert.equal(unavailable.canAdd, false);
  assert.equal(unavailable.canChange, false);
  const changed = lineActions(config, cart, first, product).change();
  assert.deepEqual(changed.lines[0], { ...first, mode: 'one_time' });
  assert.deepEqual(changed.lines.slice(1), cart.lines.slice(1));
  const both = lineActions(config, cart, first, product).add();
  const extra = both.lines.at(-1)!;
  assert.equal(extra.mode, 'one_time');
  assert.equal(extra.sku, first.sku);
  assert.notEqual(extra.lineKey, first.lineKey);
  const added = addProduct(config, both, product, 2);
  assert.equal(added.lines.length, cart.lines.length + 1);
  assert.equal(extra.quantity, 3);
  assert.equal(first.quantity, 1);
  const merged = lineActions(config, both, extra, product).change();
  assert.deepEqual(merged.lines[0], { ...first, quantity: 4 });
  assert.equal(merged.lines.length, cart.lines.length);
  const remaining = removeCartLine(config, both, extra.lineKey);
  assert.deepEqual(remaining, cart);
  const again = lineActions(config, cart, first, product).add();
  assert.notEqual(again.lines.at(-1)!.lineKey, extra.lineKey);

  const storage = new Map<string, string>();
  const windowStub = { localStorage: { getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value) }, addEventListener() {}, removeEventListener() {} };
  const old = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', { configurable: true, value: windowStub });
  t.after(() => old ? Object.defineProperty(globalThis, 'window', old) : Reflect.deleteProperty(globalThis, 'window'));
  const load = () => createBrowserCart(config, () => assert.fail('must preserve the saved selection'));
  const draft = load();
  draft.set(again);
  draft.close();
  const restored = load();
  assert.deepEqual(restored.get(), again);
  restored.close();
});

test('a SKU with a colon and a dot splits at the last colon; the builder refuses a SKU outside the grammar', () => {
  const config = selectDemoConfiguration();
  const parsed = parseSelectionEntry(config, query(selectionEntryPath(locale, { mode: 'one_time', lines: [{ sku: 'a:b.c', quantity: 2 }] })));
  assert.equal(parsed.kind, 'read');
  if (parsed.kind === 'read') assert.deepEqual(parsed.candidate.lines, [{ sku: 'a:b.c', quantity: 2 }]);
  for (const sku of ['', 'a b', 'a<b', 'A'.repeat(129), 'a+b']) {
    assert.throws(() => selectionEntryPath(locale, { mode: 'one_time', lines: [{ sku, quantity: 1 }] }), /starter_selection_entry_sku_invalid/, sku);
  }
});

test('only the three read parameters leave the address; every other pair keeps its bytes, order and the hash', () => {
  assert.equal(withoutSelectionEntry('/cart', '?mode=one_time&line=a%3A1&price=1&utm_source=x&q=a%20b', '#h'),
    '/cart?price=1&utm_source=x&q=a%20b#h');
  assert.equal(withoutSelectionEntry('/cart', '?mode=one_time&line=a%3A1&cadence=7', ''), '/cart');
  assert.equal(withoutSelectionEntry('/cart', '?mode=one_time&cadence=7&line=a%3A1&cadence=14&x=%7E', ''), '/cart?x=%7E');
  assert.equal(withoutSelectionEntry('/cart', '?li%6Ee=a%3A1&keep', ''), '/cart?keep');
  assert.deepEqual(Object.values(selectionEntryParameter).sort(), ['cadence', 'line', 'mode']);
});

test('managed texts exist in English and Polish, and the documented examples are what the builder writes', () => {
  for (const [key, texts] of Object.entries(selectionEntryCopy)) {
    for (const language of supportedLocales) assert.ok(texts[language].trim().length > 0, `${key}.${language}`);
  }
  const page = readFileSync(join(root, 'docs/customization.md'), 'utf8');
  for (const example of [
    { mode: 'one_time' as const, lines: [{ sku: 'EXAMPLE-SKU-1', quantity: 2 }] },
    { mode: 'subscription' as const, cadenceDays: 28, lines: [{ sku: 'EXAMPLE-SKU-1', quantity: 2 }, { sku: 'EXAMPLE:SKU.2', quantity: 1 }] },
  ]) {
    const path = selectionEntryPath(locale, example);
    assert.ok(page.includes(path.slice(path.indexOf('?'))), path);
  }
});

test('the checkout action anchor is named only through storefrontAnchor', () => {
  const files = (directory: string): string[] => readdirSync(directory).flatMap(name => {
    const path = join(directory, name);
    return statSync(path).isDirectory() ? files(path) : /\.(?:ts|tsx|js|mjs)$/.test(name) ? [path] : [];
  });
  const literal = [...files(join(root, 'client')), ...files(join(root, 'shared'))]
    .filter(path => /['"`]proceed_to_checkout['"`]/.test(readFileSync(path, 'utf8')));
  assert.deepEqual(literal, []);
  assert.ok(readFileSync(join(root, 'client/pages/storefront.ts'), 'utf8').includes('storefrontAnchor.action.proceed_to_checkout'));
});

test('a store that offers a 7-day cadence still refuses a cadence with leading zeros or zero', () => {
  const config = withCadences([7, 14, 28], 14);
  const sku = encodeURIComponent(config.offer.products[0]!.sku);
  const seven = parseSelectionEntry(config, query(`?mode=subscription&cadence=7&line=${sku}%3A2`));
  assert.equal(seven.kind, 'read');
  if (seven.kind === 'read') assert.equal(validateCart(config, seven.candidate).ok, true);
  for (const cadence of ['007', '07', '0', '%2B7', '7.0']) {
    assert.deepEqual(parseSelectionEntry(config, query(`?mode=subscription&cadence=${cadence}&line=${sku}%3A2`)),
      { kind: 'refused', issues: [{ code: 'cadence_unavailable' }], ignored: [] }, cadence);
  }
});

test('a catalogue request that rejects, or whose answer cannot be applied, settles as unavailable', async () => {
  const applied: unknown[] = [];
  assert.equal(await settleCatalogueRequest(async () => ({ ok: true as const, products: ['p'] }), result => { applied.push(result); }), undefined);
  assert.deepEqual(applied, [{ ok: true, products: ['p'] }]);
  assert.equal(await settleCatalogueRequest(async () => ({ ok: false as const, code: 'host_binding_required' }), () => undefined), undefined);
  assert.equal(await settleCatalogueRequest(() => Promise.reject(new Error('lost')), () => undefined), 'starter_catalogue_unavailable');
  assert.equal(await settleCatalogueRequest(async () => ({ ok: true as const, products: [] }), () => { throw new Error('reconcile'); }),
    'starter_catalogue_unavailable');
});

test('sale eligibility checks the exact saved bundle and components before conversion or addition', () => {
  const config = structuredClone(selectDemoConfiguration());
  config.purchase.deliveryAlignment = 'auto_align';
  config.offer.purchaseSelectionVersion = 2;
  config.quote.acquisition.enabled = false;
  const [a, b] = config.offer.products;
  const single = { ...a!, permittedPurchaseModes: ['one_time' as const] };
  const recurring = { ...b!, permittedPurchaseModes: ['subscription' as const] };
  const card = { code: 'FIRST', title: { en: 'Box', pl: 'Box' }, permittedPurchaseModes: ['one_time', 'subscription'] as const,
    contents: [{ sku: a!.sku, quantity: 1 }] };
  config.offer.bundleOffers = [card, { ...card, code: 'BOTH', contents: [...card.contents, { sku: b!.sku, quantity: 1 }] },
    { ...card, code: 'CHOICE', contents: { groups: [{ quantity: 1, skus: [a!.sku, b!.sku] }], pricing: 'fixed' } }];
  const saved = { lineKey: 'key', mode: 'subscription', quantity: 1, bundle: { code: 'FIRST' } } as const;
  const products = [single, recurring];
  const cart = withPlan(config, [saved], config.offer.defaultCadenceDays);
  const stale = lineActions(config, cart, saved, undefined, products);
  assert.equal(stale.stale, true);
  assert.equal(stale.canAdd, false);
  assert.equal(stale.add(), cart);
  assert.equal(stale.canChange, true);
  assert.deepEqual(stale.change().lines, [{ ...saved, mode: 'one_time' }]);
  assert.deepEqual(cart.lines, [saved]);
  for (const code of ['GONE', 'BOTH', 'CHOICE']) {
    const actions = lineActions(config, cart, { ...saved, bundle: { code } }, single, products);
    assert.equal(actions.stale, true);
    assert.equal(actions.canChange, false);
    assert.equal(actions.change(), cart);
    assert.equal(actions.canAdd, false);
  }
  const picked = { ...saved, bundle: { code: 'CHOICE', choices: [{ sku: recurring.sku, quantity: 1 }] } };
  assert.equal(lineActions(config, cart, picked, undefined, products).stale, false);
  assert.equal(lineActions(config, cart, picked, undefined, []).stale, true);
  const sku = { lineKey: 'key', mode: 'subscription' as const, sku: single.sku, quantity: 1 };
  const blocked = lineActions(config, cart, sku, single, products);
  assert.equal(blocked.stale, true);
  assert.equal(blocked.canAdd, false);
  assert.equal(blocked.canChange, true);
  assert.equal(removeCartLine(config, cart, 'key').lines.length, 0);
});

const limited = (mode: 'one_time' | 'subscription') => {
  const config = structuredClone(selectDemoConfiguration());
  for (const product of config.offer.products) Object.assign(product, { permittedPurchaseModes: [mode] });
  return config;
};

test('a cart starts in the only purchase mode a store sells, and in one-time purchases when it sells both', () => {
  const both = selectDemoConfiguration(), days = both.offer.defaultCadenceDays;
  assert.equal(both.purchase.deliveryAlignment, undefined);
  for (const [config, mode, cadenceDays] of [[both, 'one_time', null], [limited('one_time'), 'one_time', null], [limited('subscription'), 'subscription', days]] as const) {
    assert.deepEqual(emptyCart(config), { schemaVersion: 1, configuration: config.id, mode, cadenceDays, lines: [] });
    const { sku } = config.offer.products[0]!;
    const cart = addProduct(config, emptyCart(config), config.offer.products[0]!, config.offer.minUnits);
    assert.equal(validateCheckoutCart(config, cart).ok, true, mode);
    const entry = parseSelectionEntry(config, new URLSearchParams({ line: `${sku}:${config.offer.minUnits}` }));
    assert.ok(entry.kind === 'read');
    assert.deepEqual([entry.candidate.mode, entry.candidate.cadenceDays], [mode, cadenceDays]);
  }
});

test('a subscription product added to an empty cart is a subscription in a store that sells both modes', () => {
  const config = structuredClone(selectDemoConfiguration());
  const product = { ...config.offer.products[0]!, permittedPurchaseModes: ['subscription' as const] };
  config.offer.products = [product, ...config.offer.products.slice(1)];
  assert.equal(emptyCart(config).mode, 'one_time');
  const cart = addProduct(config, emptyCart(config), product, config.offer.minUnits);
  assert.equal(cart.schemaVersion === 1 && cart.mode, 'subscription');
  assert.equal(validateCheckoutCart(config, cart).ok, true);
});

test('a store that sells one purchase mode offers only that mode and marks a saved cart in the other', () => {
  const both = selectDemoConfiguration(), once = limited('one_time'), recurring = limited('subscription');
  const line = [{ sku: both.offer.products[0]!.sku, quantity: both.offer.minUnits }];
  assert.deepEqual(cartModes(both, both.offer.products, line), ['one_time', 'subscription']);
  assert.deepEqual(cartModes(once, once.offer.products, line), ['one_time']);
  assert.deepEqual(cartModes(recurring, recurring.offer.products, []), ['subscription']);
  const saved = { schemaVersion: 1 as const, configuration: both.id, mode: 'one_time' as const, cadenceDays: null, lines: line };
  assert.equal(staleSelection(both, both.offer.products, saved), false);
  assert.equal(staleSelection(recurring, recurring.offer.products, saved), true);
});

test('a store that sells one purchase mode offers only that mode for each cart line and bundle', () => {
  const offered = (config: StoreConfig) => {
    config.offer.purchaseSelectionVersion = 2;
    config.offer.bundleSales = true;
    config.quote.acquisition.enabled = false;
    const [product] = config.offer.products;
    config.offer.bundleOffers = [{ code: 'PAIR', title: { pl: 'Pair', en: 'Pair' }, permittedPurchaseModes: ['one_time', 'subscription'],
      contents: [{ sku: product!.sku, quantity: 2 }] }];
    const { products, defaultCadenceDays } = config.offer;
    const mode = emptyCart(config).mode;
    const cart = withPlan(config, [{ lineKey: 'line-1', sku: product!.sku, quantity: 1, mode }],
      mode === 'subscription' ? defaultCadenceDays : null);
    return [lineActions(config, cart, cart.lines[0]!, product, products).options,
      saleBundleCards(config, products).flatMap(card => card.permittedPurchaseModes)];
  };
  assert.deepEqual(offered(structuredClone(selectDemoConfiguration())), [['one_time', 'subscription'], ['one_time', 'subscription']]);
  for (const mode of ['one_time', 'subscription'] as const) assert.deepEqual(offered(limited(mode)), [[mode], [mode]]);
});

test('the default cart passes checkout validation in every kind of store', () => {
  const selling = (modes: Cart['mode'][], offer: Partial<StoreConfig['offer']> = {}, minimumBaseUnits?: number) => {
    const config = structuredClone(selectDemoConfiguration());
    for (const product of config.offer.products) Object.assign(product, { permittedPurchaseModes: modes });
    Object.assign(config.offer, offer);
    if (minimumBaseUnits) Object.assign(config.subscriptionOffers.classic, { minimumBaseUnits, checkoutMinimumBaseUnits: minimumBaseUnits });
    return config;
  };
  const both = selling(['one_time', 'subscription']);
  const stores: [StoreConfig, Cart['mode'], Cart['mode']][] = [
    [both, 'one_time', 'one_time'], [both, 'subscription', 'subscription'],
    [selling(['subscription'], {}, 4), 'one_time', 'subscription'],
    [selling(['one_time']), 'subscription', 'one_time'],
    [selling(['one_time'], { minUnits: 100, maxUnits: 100 }), 'one_time', 'one_time'],
  ];
  for (const [config, requested, expected] of stores) {
    const cart = defaultSellableCart(config, requested, null);
    assert.equal(cart.mode, expected);
    const checked = validateCheckoutCart(config, cart);
    assert.ok(checked.ok, JSON.stringify(checked));
  }
  const other = both.offer.cadenceDays.find(days => days !== both.offer.defaultCadenceDays)!;
  const kept = defaultSellableCart(both, 'subscription', other);
  assert.equal(kept.cadenceDays, other);
  assert.deepEqual(defaultSellableCart(selling([]), 'one_time', null), emptyCart(selling([])));
});
