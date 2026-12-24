import assert from 'node:assert/strict';
import { test } from 'node:test';
import { projectPublishedCatalogOfferPage, type CatalogStorefrontPageResult } from '@openlup/platform/catalog';
import { CommerceQuoteError } from '@openlup/platform/pricing';
import { market } from '../owned/market.config.ts';
import { selectDemoConfiguration } from './fixtures/demo-store.ts';
import { mapStarterPresentation } from '../shared/catalogue-presentation.ts';
import { publishedToStarterProducts, readStarterProducts, selectCatalogueProduct } from '../shared/catalogue-products.ts';
import { smallestCart, validateCart, type Cart } from '../shared/offer.ts';
import type { Product } from '../shared/config.ts';

type Page = Extract<CatalogStorefrontPageResult, { protocol: 'governed' }>;
const config = selectDemoConfiguration();
const shortName: Record<string, string> = { en: 'Short article' };
const presentation = { title: 'Article', shortName,
  mediaRef: '/media/article-1.svg', routePath: { en: '/articles/sample' }, accent: '#bca321' };
const typeRef = { key: 'starter:item', version: 2 };
const digest = 'a'.repeat(64);
const attribute = (key: string, scope: 'product' | 'variant', outward = true) => ({
  key, scope, public: outward, required: false, valueType: { kind: 'text' as const, maxLength: 30 },
  cardinality: { min: 0, max: 1 }, facetable: false, filterable: false, displayOrder: 0, labels: {},
});
const receipt = { digest, type: { ...typeRef, attributes: [attribute('product', 'product'), attribute('variant', 'variant'),
  attribute('private', 'product', false), attribute('inherited', 'product')] } };
const row: Page['products'][number]['skus'][number] = {
  skuId: '00000000-0000-4000-8000-000000000001', skuCode: 'ARTICLE-ONE', title: 'First variant', minQuantity: 2,
  skuRevision: { skuId: '00000000-0000-4000-8000-000000000001', revision: 1,
    revisionId: '00000000-0000-4000-8000-000000000002', digest },
  options: { finish: { kind: 'choice', value: 'matte' } }, attributes: { variant: 'gloss', product: 'wrong scope' },
  netContent: { dimension: 'mass', unit: 'openlup:g', scale: 0, unscaled: '100' },
  primaryUnitIdentifier: { scheme: 'gs1:gtin', issuer: 'fixture', value: '5901234123457' },
  sell: { oneTime: true, subscription: true },
  price: { oneTime: { amountMinor: 2700, currency: config.market.currency, amountBasis: 'tax_inclusive' }, subscription: null },
};
const raw: Page = { protocol: 'governed', headDigest: digest, nextCursor: null, products: [{
  productId: '00000000-0000-4000-8000-000000000003', slug: 'article', name: 'Raw name', typeRef, definitionDigest: digest,
  attributes: Object.assign(Object.create({ inherited: 'prototype' }), { product: 'public', variant: 'wrong scope', private: 'hidden' }),
  presentation, skus: [row, { ...row, skuCode: 'ARTICLE-TWO', title: 'Second variant' }],
}] };
const project = (definitions: Parameters<typeof projectPublishedCatalogOfferPage>[1], seal = raw.products[0]!.definitionDigest) =>
  projectPublishedCatalogOfferPage({ ...raw, products: [{ ...raw.products[0]!, definitionDigest: seal }] }, definitions);

test('only exact receipt-backed public attributes reach the offer, and presentation passes through', () => {
  for (const seal of [digest, null]) {
    const offer = project([receipt], seal);
    assert.deepEqual(offer.products[0]!.attributes, { product: 'public' });
    assert.deepEqual(offer.products[0]!.skus[0]!.attributes, { variant: 'gloss' });
    assert.deepEqual(offer.products[0]!.presentation, presentation);
    assert.equal('options' in offer.products[0]!.skus[0]!, false);
    assert.equal('definitionDigest' in offer.products[0]!, false);
  }
  const withReaderDetails = { ...row, netContent: { ...row.netContent, privateDetail: true },
    sell: { ...row.sell, privateDetail: true },
    price: { ...row.price, oneTime: { ...row.price.oneTime!, privateDetail: true } } };
  const { skus: [projected] } = projectPublishedCatalogOfferPage({ ...raw,
    products: [{ ...raw.products[0]!, skus: [withReaderDetails] }] }, [receipt]).products[0]!;
  assert.deepEqual(projected!.netContent, row.netContent);
  assert.deepEqual(projected!.sell, row.sell);
  assert.deepEqual(projected!.price, row.price);
  const conflict = { ...receipt, digest: 'b'.repeat(64) };
  const conflictingScope = { ...receipt, type: { ...typeRef, attributes: [attribute('product', 'variant')] } };
  for (const [definitions, seal] of [
    [[], digest], [[{ ...receipt, digest: '' }], null], [[{ ...receipt, type: { ...receipt.type, version: 1 } }], null],
    [[receipt], conflict.digest], [[receipt, conflict], digest], [[conflict, receipt], digest],
    [[receipt, conflictingScope], digest], [[conflictingScope, receipt], digest],
  ] as const) {
    const offer = project(definitions, seal);
    assert.deepEqual(offer.products[0]!.attributes, {});
    assert.deepEqual(offer.products[0]!.skus[0]!.attributes, {});
  }
});

test('localized presentation and gross price map to exact eligible sibling selections', () => {
  assert.equal(mapStarterPresentation(presentation)?.contents, '');
  assert.deepEqual(mapStarterPresentation(presentation)?.details, Object.fromEntries(market.locales.map(locale => [locale, ''])));
  assert.equal('accent' in mapStarterPresentation(presentation)!, false);
  const names = Object.fromEntries(market.locales.map(locale => [locale, shortName[locale] ?? 'Article']));
  assert.deepEqual(mapStarterPresentation(presentation)?.name, names);
  assert.deepEqual(mapStarterPresentation(presentation)?.mediaAlt, names);
  assert.deepEqual(mapStarterPresentation(presentation)?.description, Object.fromEntries(market.locales.map(locale => [locale, ''])));
  const fallback = mapStarterPresentation({ title: 'Fallback', routePath: { en: '/articles/fallback' } });
  assert.deepEqual(fallback?.name, Object.fromEntries(market.locales.map(locale => [locale, 'Fallback'])));
  assert.equal(fallback?.media, '');
  assert.equal(mapStarterPresentation(null), undefined);
  assert.equal(mapStarterPresentation({ shortName: { en: 'Missing title' } }), undefined);
  for (const media of ['/media/a.svg\n', '/media/.svg', '/media/a/b.svg', '//media/a.svg', '/media/a%20.svg'])
    assert.equal(mapStarterPresentation({ ...presentation, mediaRef: media }), undefined);
  assert.equal(mapStarterPresentation({ ...presentation, shortName: { en: '' } }), undefined);
  assert.equal(mapStarterPresentation({ ...presentation, title: '   ' }), undefined);
  const towardsStore = publishedToStarterProducts(project([receipt]), config);
  const ownedCardInput: Product = towardsStore[1]!;
  assert.deepEqual(ownedCardInput.unitPrice, { amountMinor: 2700, currency: config.market.currency });
  assert.deepEqual(towardsStore[1]!.attributes, { product: 'public', variant: 'gloss' });
  assert.equal(selectCatalogueProduct(towardsStore, 'article', null)?.sku, 'ARTICLE-ONE');
  assert.equal(selectCatalogueProduct(towardsStore, 'article', 'ARTICLE-TWO')?.variantTitle, 'Second variant');
  assert.equal(selectCatalogueProduct(towardsStore, 'other', 'ARTICLE-TWO'), undefined);
  assert.equal(selectCatalogueProduct([...towardsStore, towardsStore[1]!], 'article', 'ARTICLE-TWO'), undefined);
  const offer = project([receipt]);
  assert.equal(offer.protocol, 'governed');
  const product = offer.products[0]!;
  const missing = { ...product.skus[0]!, price: { oneTime: null, subscription: null } };
  const net = { ...product.skus[1]!, price: { oneTime: { ...product.skus[1]!.price.oneTime!, amountBasis: 'tax_exclusive' as const }, subscription: null } };
  assert.deepEqual(readStarterProducts({ ...offer, products: [{ ...product, skus: [missing, net] }, {
    ...product, presentation: null, skus: [{ ...product.skus[0]!, skuCode: 'BAD-COPY' }],
  }] }, config), { products: [], exclusions: [
    { code: 'starter_catalogue_price_missing', subject: 'ARTICLE-ONE' },
    { code: 'starter_catalogue_price_basis_unsupported', subject: 'ARTICLE-TWO' },
    { code: 'starter_catalogue_presentation_invalid', subject: 'BAD-COPY' },
  ] });
});

test('a subscription-only SKU needs one-time sellability before price checks', () => {
  const offer = project([receipt]);
  assert.equal(offer.protocol, 'governed');
  const product = offer.products[0]!;
  const sku = product.skus[0]!;
  const subscriptionOnly = { ...sku, sell: { oneTime: false, subscription: true },
    price: { oneTime: null, subscription: sku.price.oneTime } };
  assert.deepEqual(readStarterProducts({ ...offer, products: [{ ...product, skus: [subscriptionOnly] }] }, config), {
    products: [], exclusions: [{ code: 'starter_catalogue_one_time_required', subject: 'ARTICLE-ONE' }],
  });
});

test('published subscriptions use checkout cadence, line minimum and plan and store caps', () => {
  const copy = structuredClone(config);
  const set = (value: number) => ({ kind: 'set' as const, values: [value] });
  const plan = copy.subscriptionOffers.classic;
  plan.maximumUnits = 3;
  plan.checkoutMinimumBaseUnits = 1;
  plan.bySku = { 'ARTICLE-ONE': [{ days: set(plan.defaultDays), quantities: set(2) }] };
  plan.checkoutDays = set(plan.defaultDays);
  const offer = project([receipt]);
  const products = publishedToStarterProducts(offer, copy);
  assert.deepEqual(products.map(item => item.permittedPurchaseModes), [['one_time', 'subscription'], ['one_time']]);
  const request = { schemaVersion: 1, configuration: copy.id, mode: 'subscription', cadenceDays: plan.defaultDays,
    lines: [{ sku: 'ARTICLE-ONE', quantity: 2 }] };
  assert.equal(validateCart(copy, request, 'checkout', products).ok, true);
  plan.checkoutDays = set(plan.defaultDays + 1);
  assert.deepEqual(publishedToStarterProducts(offer, copy)[0]!.permittedPurchaseModes, ['one_time']);
  assert.equal(validateCart(copy, request, 'checkout', products).ok, false);
  assert.equal(validateCart(copy, request, 'graduation', products).ok, true);
  plan.checkoutDays = set(plan.defaultDays);
  for (const cap of [plan, copy.offer]) {
    const key = 'maximumUnits' in cap ? 'maximumUnits' : 'maxUnits';
    Object.assign(cap, { [key]: 1 });
    assert.deepEqual(publishedToStarterProducts(offer, copy)[0]!.permittedPurchaseModes, ['one_time']);
    Object.assign(cap, { [key]: 3 });
  }
});

test('the classic template matches one issued revision before projection and keeps its reference server-side', async () => {
  const { composeCatalogueStorefront } = await import('../host/catalogue-storefront.ts');
  const { storefrontCatalogueResult } = await import('../shared/account-operation-schemas.ts');
  const { evaluateOffer } = await import('../shared/offer.ts');
  const product = raw.products[0]!, { productId } = product;
  const subscription = { ...row.price.oneTime!, amountMinor: 2333 };
  const siblingId = '00000000-0000-4000-8000-000000000004';
  const page: Page = { ...raw, products: [{ ...product, skus: [
    { ...row, price: { ...row.price, subscription } },
    { ...row, skuCode: 'ARTICLE-TWO', skuId: siblingId, skuRevision: { ...row.skuRevision, skuId: siblingId },
      price: { ...row.price, subscription } },
  ] }] };
  const member = { skuId: row.skuId, skuCode: row.skuCode, productId, productSlug: product.slug, netWeightG: 100,
    sellableStandalone: true, sellableInSubscription: true, presentation, logisticsRef: null,
    head: { publicationId: productId, revision: 1, documentDigest: digest },
    document: { id: productId, productId, revisionNo: 1, schemaId: 'test:doc', documentRef: 'test:doc', sourceRef: 'test:source', digest },
    skuRevision: { ...row.skuRevision } };
  let published = true;
  const catalogue = composeCatalogueStorefront({ run: work => work({ async query(sql, values) {
    if (sql.includes('catalog_offer_memberships_page')) {
      assert.deepEqual(values, ['starter-classic-v1', null, 100, 'subscription']);
      const result = published ? { kind: 'page', value: { protocol: 'governed', headDigest: digest, items: [member], nextCursor: null } }
        : { kind: 'refusal', reason: 'unknown_offer' };
      return { rows: [{ result }] };
    }
    if (sql.includes('min_order_qty')) return { rows: [{ id: row.skuId, sku: row.skuCode, min_order_qty: 2 }] };
    return { rows: [{ count: 2 }] };
  } }) }, async () => page);
  const read = async () => {
    const result = await catalogue.resolveCatalogue(config);
    assert.equal(result.ok, true);
    return result;
  };
  const result = await read(), products = result.value.products;
  const [first, second] = products.slice(-2);
  assert.deepEqual(result.recurringRevisions, { [row.skuCode]: row.skuRevision });
  assert.deepEqual(first?.recurring, { cadenceDays: config.offer.cadenceDays, minQuantity: 2, maxQuantity: 12,
    unitPrice: { amountMinor: 2333, currency: config.market.currency } });
  assert.deepEqual(first?.permittedPurchaseModes, ['one_time', 'subscription']);
  assert.deepEqual(second?.permittedPurchaseModes, ['one_time']);
  const action = await catalogue.action({}, { config, commandKey: 'fixture', actor: { customerRef: null, operatorRef: null } });
  assert.deepEqual(action, { ok: true, value: result.value });
  assert.deepEqual(storefrontCatalogueResult.parse(result.value), result.value);
  const cart = { schemaVersion: 1, configuration: config.id, mode: 'subscription', cadenceDays: config.offer.defaultCadenceDays,
    lines: [{ sku: row.skuCode, quantity: 2 }] };
  const estimate = evaluateOffer(config, cart, products);
  assert.equal(estimate.ok && estimate.quote.lines[0]?.unitMinor, 2333);
  assert.equal(evaluateOffer(config, { ...cart, cadenceDays: 29 }, products).ok, false);
  assert.equal(evaluateOffer(config, { ...cart, lines: [{ sku: row.skuCode, quantity: 1 }] }, products).ok, false);
  assert.equal(Object.hasOwn(config.subscriptionOffers.classic.bySku, row.skuCode), false);
  const oneTimeOnly = async () => {
    const current = await read();
    assert.equal(current.recurringRevisions, undefined);
    assert.deepEqual(current.value.products.at(-2)?.permittedPurchaseModes, ['one_time']);
    assert.equal(validateCart(config, cart, 'checkout', current.value.products).ok, false);
  };
  published = false;
  await oneTimeOnly();
  published = true;
  member.skuRevision.revision++;
  await oneTimeOnly();
  member.skuRevision.revision--;
  subscription.amountBasis = 'tax_exclusive';
  await oneTimeOnly();
  page.products[0]!.skus[0]!.price.subscription = null;
  await oneTimeOnly();
});

const internalCases = {
  bad_check_digit: '5901234123458', rcn8_zero: '01234565', rcn8_two: '21234569', gtin8_demo: '95212340', gtin8_reserved: '97712343',
  rcn13_02: '0212345678909', rcn13_04: '0412345678903', rcn13_20: '2012345678903', rcn13_29: '2912345678906',
  upc12_rcn: '212345678909', gtin14_zero_rcn: '00212345678909', indicator_one_rcn: '10212345678906',
  indicator_eight_rcn: '82012345678909', indicator_nine: '95901234123450', reserved_05: '0512345678900',
  epc_951: '9511234567890', demo_952: '9521234567899', refund_980: '9801234567892', coupon_981: '9811234567891',
  reserved_984: '9841234567898', coupon_990: '9901234567899', local_upc: '001000123454', indicator_over_unused_body: '10000001234562',
};
const globalCases = { global_8: '95010939', global_12: '036000291452', global_13: '5901234123457', global_14: '15901234123454' };
function projectedIdentifier(value: string, scheme = 'gs1:gtin') {
  return projectPublishedCatalogOfferPage({ ...raw, products: [{ ...raw.products[0]!,
    skus: [{ ...row, primaryUnitIdentifier: { scheme, issuer: 'fixture', value } }],
  }] }, []).products[0]!.skus[0]!.primaryUnitIdentifier;
}
for (const [fixtures, internal] of [[internalCases, true], [globalCases, false]] as const) {
  for (const [name, authored] of Object.entries(fixtures)) test(name, () => {
    for (const value of [authored, authored.padStart(14, '0')])
      assert.deepEqual(projectedIdentifier(value), { scheme: 'gs1:gtin', issuer: 'fixture', value, internal });
  });
}
test('a quote refusal means no offer, and a failure to read is named without hiding the other offer', async context => {
  const { composeCatalogueStorefront } = await import('../host/catalogue-storefront.ts');
  const { quoteProduct } = await import('../host/quote-composition.ts');
  const [product] = config.offer.products, atTime = '2026-01-01T00:00:00.000Z', asked: (number | null)[] = [];
  assert.ok(product);
  type Quote = Parameters<typeof quoteProduct>[0]['quote'];
  const quoting = (code: string | Error, refused = Infinity) => ({ quote: (async ({ cart }: { cart: Cart }) => {
    asked.push(cart.cadenceDays);
    if (asked.length <= refused) throw typeof code === 'string' ? new Error(code) : code;
    return { projection: { lines: [{ unitMinor: 3700 }] } };
  }) as unknown as Quote });
  const offer = (mode: 'one_time' | 'subscription', code: string | Error, refused?: number) => {
    asked.length = 0;
    return quoteProduct(quoting(code, refused), { config }, product, mode, atTime);
  };
  assert.equal(await offer('subscription', 'purchase_mode_unavailable'), undefined);
  assert.equal(asked.length, 1);
  assert.equal(await offer('subscription', 'quantity_invalid'), undefined);
  assert.equal((await offer('subscription', '', 0))?.unitMinor, 3700);
  // The catalogue's own answer, for example after an operator stopped new subscriptions.
  assert.equal(await offer('subscription', new CommerceQuoteError('UNKNOWN_SKU', 'Commerce SKU is not sellable in this purchase mode')), undefined);
  assert.equal(await offer('one_time', new CommerceQuoteError('PRICE_NOT_CONFIGURED', 'Commerce price is not configured')), undefined);
  await assert.rejects(offer('one_time', new CommerceQuoteError('PRICING_INVARIANT_VIOLATION', 'broken')), /broken/u);
  // An unknown error says nothing about the product, so the caller must not take it for a refusal.
  await assert.rejects(offer('subscription', 'connection lost'), /connection lost/u);

  const warnings: unknown[] = [];
  context.mock.method(console, 'warn', (message: unknown) => { warnings.push(message); });
  // A tax-exclusive store keeps its configured prices, so this store needs no price rows.
  const store = structuredClone(config);
  delete store.purchase.deliveryAlignment;
  store.purchase.taxBasis = 'tax_exclusive';
  store.quote.acquisition.enabled = false; // The host refuses its subscriptions otherwise.
  let stock = true;
  const catalogue = composeCatalogueStorefront({ run: work => work({ async query(sql) {
    if (sql.includes('clock_timestamp()')) return { rows: [{ at: new Date(atTime) }] };
    if (sql.includes('SELECT id, sku FROM')) return { rows: [{ id: row.skuId, sku: product.sku }] };
    if (sql.includes('inventory_new_purchase_stock_read')) return stock ? { rows: [{ response: [] }] } : Promise.reject(new Error('connection lost'));
    return { rows: [{ count: 0 }] };
  } }) }, async () => ({ outcome: 'refused', issue: 'offer_unpublished', reason: 'unknown_offer', message: '' }) as never);
  const published = async (fails: 'subscription' | 'nothing') => {
    warnings.length = 0;
    const result = await catalogue.resolvePublishedOffers(store, () => product, async (_db, { config: current }, item, mode) => {
      if (mode === fails) throw new Error('connection lost');
      const cart = smallestCart(current, item, mode);
      return cart.ok ? { cart: cart.cart, unitMinor: 3900 } : undefined;
    });
    assert.ok(result.ok);
    return Object.keys(result.offers.get(product.sku)?.published ?? {});
  };
  const named = 'starter_dependency_unavailable: storefront.catalogue, offers';
  assert.deepEqual([await published('nothing'), warnings], [['one_time', 'subscription'], []]);
  assert.deepEqual([await published('subscription'), warnings], [['one_time'], [named]]);
  stock = false;
  assert.deepEqual([await published('nothing'), warnings], [[], [named]]);
});

test('invalid identifier scheme, length and non-digit values are internal', () => {
  for (const [value, scheme] of [['5901234123457', 'local:ref'], ['5', 'gs1:gtin'], ['590123412345x', 'gs1:gtin']])
    assert.equal(projectedIdentifier(value!, scheme)?.internal, true);
});

test('the native walk shares quote capacity, binds cursor and head, and counts off-offer rows', async () => {
  const { composeCatalogueStorefront } = await import('../host/catalogue-storefront.ts');
  const { editorProducts } = await import('../host/editor-catalogue.ts');
  const { starterQuoteCatalogMaxItems } = await import('../shared/offer.ts');
  const budget = starterQuoteCatalogMaxItems - new Set(editorProducts(config).map(item => item.sku)).size;
  assert.ok(budget < starterQuoteCatalogMaxItems - config.offer.products.length);
  const pages = Math.ceil(budget / 24);
  let census = starterQuoteCatalogMaxItems, censusCalls = 0;
  const transactions = { run: async <T>(work: (db: import('@openlup/platform/data').PgQueryExecutor) => Promise<T>) =>
    work({ async query(sql, args) {
      censusCalls++;
      assert.match(sql, /FROM public\.catalog_skus/u);
      assert.deepEqual(args, [501]);
      return { rows: [{ count: census }] };
    } }) };
  const make = (size: number, fault?: 'repeat' | 'head' | 'page' | 'head-refusal' | 'unpublished' | 'input-refusal' | 'offline') => {
    let calls = 0;
    let previous: Page['nextCursor'] = null;
    const counts: number[] = [];
    const cause = new Error('private probe detail');
    const read = composeCatalogueStorefront(transactions, async (_runner, input) => {
      assert.equal(input.limit, 24);
      assert.equal(input.offerVersion, 'classic');
      assert.equal(input.channel, 'D2C');
      assert.deepEqual(input.cursor, previous);
      const offset = calls++ * 24;
      if (fault === 'offline') throw cause;
      if (fault === 'unpublished' || fault === 'input-refusal') return {
        outcome: 'validation_issue', reason: 'catalog_offer_memberships_page_input_invalid', message: 'Invalid request',
        ...(fault === 'unpublished' ? { issue: 'offer_unpublished' as const } : {}),
      };
      if (fault === 'head-refusal' && calls === 2) return {
        outcome: 'conflict', reason: 'catalog_publication_head_moved', retryable: true, message: 'Read again.',
      };
      const rows = Array.from({ length: Math.min(24, size - offset) }, (_, index) => ({
        ...row, skuCode: `A-${offset + index}`, skuId: String(offset + index).padStart(10, '0'),
      }));
      const more = offset + rows.length < size || fault === 'page';
      const next = more ? { skuId: rows.at(-1)!.skuId, headDigest: digest, offerVersion: 'classic', mode: null } : null;
      previous = fault === 'repeat' && calls === 2 ? previous : next;
      return { ...raw, headDigest: fault === 'head' && calls === 2 ? 'b'.repeat(64) : digest, nextCursor: previous,
        products: [{ ...raw.products[0]!, skus: rows }] };
    }, () => ({ current: undefined, registry: { resolve: () => undefined }, lookupBuild: () => ({ outcome: 'out_of_scope' }),
      readInstalled: () => { counts.push(calls); return undefined; } }));
    return { read: () => read.resolveCatalogue(config), calls: () => calls, counts, cause };
  };
  const exact = make(budget);
  const success = await exact.read();
  assert.equal(success.ok, true);
  if (!success.ok) return;
  assert.deepEqual(Object.keys(success.value), ['products']);
  assert.deepEqual(success.value.products.slice(0, config.offer.products.length), config.offer.products);
  assert.equal(success.value.products.at(-1)?.sku, `A-${budget - 1}`);
  assert.equal(exact.calls(), pages);
  assert.deepEqual(exact.counts, [1]);
  assert.equal(censusCalls, 1);
  for (const [size, fault, code] of [
    [budget + 1, undefined, 'starter_catalogue_page_limit'], [budget - 1, 'page', 'starter_catalogue_page_limit'],
    [65, 'repeat', 'starter_catalogue_cursor_invalid'], [50, 'head', 'catalog_publication_head_moved'],
    [50, 'head-refusal', 'catalog_publication_head_moved'], [0, 'input-refusal', 'catalog_offer_memberships_page_input_invalid'],
    [0, 'offline', 'starter_catalogue_read_unavailable'],
  ] as const) {
    const fixture = make(size, fault);
    const answer = await fixture.read();
    assert.equal(answer.ok, false);
    if (answer.ok) continue;
    assert.equal(answer.code, code);
    assert.ok(fixture.calls() <= pages);
    if (fault === 'offline') assert.deepEqual(Object.getOwnPropertyDescriptor(answer, 'cause'), {
      value: fixture.cause, configurable: false, writable: false, enumerable: false,
    });
  }
  assert.deepEqual(await make(0, 'unpublished').read(), { ok: true, value: { products: config.offer.products } });
  census++;
  const offOffer = await make(1).read();
  assert.equal(offOffer.ok ? null : offOffer.code, 'starter_catalogue_page_limit');
  for (const active of [499, 500, 501, 1000]) {
    census = Math.min(active, starterQuoteCatalogMaxItems + 1);
    const fixture = make(budget + active - starterQuoteCatalogMaxItems);
    const result = await fixture.read();
    assert.equal(result.ok ? 'accepted' : result.code,
      active <= starterQuoteCatalogMaxItems ? 'accepted' : 'starter_catalogue_page_limit');
    assert.ok(fixture.calls() <= pages);
  }
});

test('capability preview distinguishes selection restrictions and never asserts live readiness', async () => {
  const { profileCapabilities } = await import('../host/capabilities.ts');
  const current = structuredClone(config);
  const versions = { core: '1.14.0', outbox: '1.14.0', platform: '1.14.0' };
  const report = () => profileCapabilities(current, versions, true);
  assert.equal(report().operatorOutbox.access, 'read_only');
  assert.equal(report().operatorOutbox.preview, 'starter_template_preview_unavailable');
  assert.equal(report().operatorOutbox.replay, 'starter_outbox_read_only');
  const first = current.offer.products[0]!;
  current.offer.products = [
    { ...first, sku: 'A', permittedPurchaseModes: ['one_time'] },
    { ...first, sku: 'B', permittedPurchaseModes: ['subscription'] },
  ];
  assert.deepEqual(report().declaredOffer, {
    currency: current.market.currency, shippingMinor: current.offer.shippingMinor,
    freeShippingFromMinor: current.offer.freeShippingFromMinor,
    products: 2, oneTime: 1, subscription: 1, both: 0,
  });
  current.offer.products = [
    { ...first, sku: 'A', permittedPurchaseModes: ['one_time'] },
    { ...first, sku: 'B', permittedPurchaseModes: ['subscription', 'one_time'] },
  ];
  assert.deepEqual(report().declaredOffer, {
    currency: current.market.currency, shippingMinor: current.offer.shippingMinor,
    freeShippingFromMinor: current.offer.freeShippingFromMinor,
    products: 2, oneTime: 2, subscription: 1, both: 1,
  });
  assert.equal(report().runtime.shippingResolver, 'unknown');
  current.offer.bundleOffers = [{
    code: 'PAIR', title: { en: 'Pair', pl: 'Para' }, permittedPurchaseModes: ['one_time', 'subscription'],
    contents: { groups: [{ quantity: 2, skus: ['A', 'B'] }], pricing: 'sum' },
  }];
  delete current.offer.purchaseSelectionVersion;
  assert.equal(report().bundles.configured, 1);
  assert.deepEqual(report().bundles.cards, []);
  assert.equal(report().selection.mixed, 'v2_disabled');
  current.offer.purchaseSelectionVersion = 2;
  current.purchase.taxBasis = 'tax_exclusive';
  assert.equal(report().selection.mixed, 'exclusive_tax');
  assert.equal(report().renewal.nativeRetry, 'net_fixed_excluded');
  assert.deepEqual(report().renewal.netRecovery, { action: 'merchant_review', automatic: false, reference: 'renewal',
    next: 'Match the renewal reference and customer email in Dunning & Failed Renewals. Separately reconcile the original payment, any pending attempt and the tax calculation with the providers before acting.' });
  current.purchase.taxBasis = 'tax_inclusive';
  assert.equal(report().renewal.netRecovery, undefined);
  current.quote.acquisition.enabled = true;
  current.offer.independentRenewals = true;
  assert.deepEqual(report().bundles.cards, [{ code: 'PAIR', modes: ['one_time'], pricing: 'sum' }]);
  assert.equal(report().selection.mixed, 'acquisition_enabled');
  assert.equal(report().selection.independent, 'acquisition_enabled');
  current.quote.acquisition.enabled = false;
  assert.deepEqual(report().bundles.cards, [{ code: 'PAIR', modes: ['one_time', 'subscription'], pricing: 'sum' }]);
  assert.equal(report().bundles.runtime, 'unknown');
  current.offer.bundleSales = false;
  assert.deepEqual(report().bundles.cards, []);
  assert.equal(report().selection.mixed, 'requires_quote');
  assert.equal(report().selection.independent, 'requires_quote');
  current.offer.independentRenewals = false;
  assert.equal(report().selection.independent, 'independent_disabled');
  assert.equal(report().catalogue.activeSellable, 'unknown');
  assert.equal(report().runtime.provider, 'unknown');
  assert.equal(report().renewalStock.operation, 'operator.catalogStockList');
  assert.equal(report().renewalStock.runtime, 'unknown');
  const care = current.renewal.subscriptionCare;
  delete current.supportEmail;
  assert.equal(report().customerAccount.supportContact.configuration, 'missing');
  assert.equal(report().customerAccount.activeReschedule.policy, care.actions.active.includes('slide') ? 'declared' : 'disabled');
  current.supportEmail = 'private@example.test';
  care.actions.active = care.actions.active.filter(action => action !== 'slide');
  assert.equal(report().customerAccount.activeReschedule.policy, 'disabled');
  assert.equal(report().customerAccount.supportContact.configuration, 'declared');
  delete current.soleStore;
  assert.equal(report().customerAccount.supportContact.file, 'owned/store.config.ts');
  assert.match(report().bundles.recheck, /offer\.bundleSales in owned\/store\.config\.ts\./u);
  assert.equal(report().customerAccount.runtime, 'unknown');
  current.soleStore = 'a'.repeat(16);
  assert.equal(report().customerAccount.supportContact.file, 'your store brief: brand.supportEmail');
  assert.match(report().bundles.recheck, /offer\.bundleSales in the function storeFromBrief\./u);
  assert.equal(JSON.stringify(report()).includes(current.supportEmail), false);
  assert.deepEqual(report().customerAccount.routes.map(route => route.locale), current.market.locales);
  assert.equal(profileCapabilities(current, versions, false).packages.stockWaitTimeline, 'missing');
  assert.throws(() => profileCapabilities(current, { ...versions, core: '1.13.0' }, true), /starter_package_mismatch/);
  Object.assign(current.purchase, { taxBasis: 'unknown' });
  assert.throws(report, /starter_configuration_invalid/);
});

test('capability command requires an explicit known profile and returns bounded JSON', async () => {
  const { spawnSync } = await import('node:child_process');
  const { fileURLToPath } = await import('node:url');
  const path = fileURLToPath(new URL('../host/capabilities.ts', import.meta.url));
  const useDemoStore = ['--import', new URL('./fixtures/use-demo-store.ts', import.meta.url).href];
  const run = (...args: string[]) => spawnSync(process.execPath, [...useDemoStore, path, ...args], { encoding: 'utf8' });
  const result = run(config.id, '--json');
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.configuration, config.id);
  assert.equal(report.operations.quote.reason, 'cart_required');
  for (const input of ['{', '{"cart": {}, "payment": "unexpected-value"}']) {
    const invalid = spawnSync(process.execPath, [...useDemoStore, path, config.id, '--json', '--proposal'], { input, encoding: 'utf8' });
    assert.equal(invalid.status, 1);
    assert.deepEqual(JSON.parse(invalid.stdout), { schemaVersion: 1, scope: 'unavailable', code: 'invalid_offer_proposal' });
  }
  assert.match(report.packages.versions.platform, /^\d+\.\d+\.\d+$/);
  for (const args of [['--json'], ['no_such_configuration', '--json'], [config.id, '--json', 'extra']]) {
    const refusal = run(...args);
    assert.equal(refusal.status, 1);
    assert.equal(JSON.parse(refusal.stdout).scope, 'unavailable');
    assert.equal(refusal.stdout.includes(path), false);
  }
});

test('offer capabilities keep cart, code, scheduling and payment decisions separate', async () => {
  const { offerCapabilities } = await import('../host/offer-capabilities.ts');
  const current = structuredClone(config);
  current.offer.purchaseSelectionVersion = 2;
  const line = { sku: current.offer.products[0]!.sku, quantity: 2, mode: 'one_time', lineKey: 'item' };
  const cart = { schemaVersion: 2, configuration: current.id, lines: [line] };
  const proposal = { cart, promoCodes: ['PRIVATE_CODE'], payment: 'provider' };
  const operations = offerCapabilities(current, proposal);
  assert.deepEqual(Object.keys(operations), ['display', 'quote', 'purchase', 'operatorEdit', 'renewal', 'recovery']);
  for (const decision of Object.values(operations)) {
    assert.equal(decision.runtime, 'unknown');
    assert.match(decision.reason, /^[a-z0-9_]+$/);
    assert.ok(Object.hasOwn(decision, 'missingBinding') && decision.next && decision.verify);
  }
  assert.equal(operations.display.eligibility, 'eligible');
  assert.equal(operations.quote.eligibility, 'blocked');
  assert.equal(operations.quote.reason, 'v2_sandbox_only');
  assert.equal(operations.purchase.reason, 'v2_sandbox_only');
  assert.equal(operations.operatorEdit.reason, 'v2_scheduling_unavailable');
  assert.equal(operations.renewal.eligibility, 'not_applicable');
  assert.equal(operations.recovery.eligibility, 'not_applicable');
  assert.equal(JSON.stringify(operations).includes(proposal.promoCodes[0]!), false);
  const sandbox = offerCapabilities(current, { ...proposal, payment: 'sandbox' });
  assert.equal(sandbox.quote.eligibility, 'eligible');
  assert.equal(sandbox.purchase.eligibility, 'eligible');
  for (const operation of ['quote', 'purchase'] as const) {
    assert.equal(offerCapabilities(current, { cart })[operation].eligibility, 'unknown');
    assert.equal(offerCapabilities(current, { cart, payment: 'missing' })[operation].missingBinding, 'paymentChannel');
    const v1 = { schemaVersion: 1, configuration: current.id, mode: 'one_time', lines: [{ sku: line.sku, quantity: 2 }] };
    assert.equal(offerCapabilities(current, { ...proposal, cart: v1 })[operation].eligibility, 'eligible');
  }
  const unpublished = { ...cart, lines: [{ ...line, sku: 'ONLY-IN-DATABASE' }] };
  assert.equal(offerCapabilities(current, { cart: unpublished }).quote.eligibility, 'unknown');
  current.offer.bundleOffers = [{ code: 'BOX', nativeVersions: ['BOX-A'], title: { en: 'Box', pl: 'Pudełko' },
    permittedPurchaseModes: ['one_time'], contents: { groups: [{ quantity: 1, skus: [line.sku] }], pricing: 'fixed' } }];
  const box = { ...cart, lines: [{ lineKey: 'item', mode: 'one_time', quantity: 1, bundle: { code: 'BOX-A' } }] };
  assert.equal(offerCapabilities(current, { cart: box }).display.reason, 'bundle_version_required');
  current.offer.bundleSales = false;
  assert.equal(offerCapabilities(current, { cart: box }).display.eligibility, 'blocked');
  delete current.offer.purchaseSelectionVersion;
  assert.equal(offerCapabilities(current, proposal).quote.reason, 'v2_disabled');
  current.quote.acquisition.enabled = false;
  assert.equal(offerCapabilities(current, { cart, benefit: 'intro' }).operatorEdit.reason, 'acquisition_disabled');
  assert.equal(offerCapabilities(current, { cart }).operatorEdit.eligibility, 'eligible');
});
