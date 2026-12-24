import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, readdirSync, statSync } from 'node:fs';
import { appendFile, cp, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { env } from 'node:process';
import { once } from 'node:events';
import { pendingBindings } from '../host/bindings.ts';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { build as viteBuild, createServer as createViteServer } from 'vite';
import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import { formatDecimalAmount, toDisplayAmount } from '@openlup/platform/storefront';
import { checkStorefrontProductDocument } from '@openlup/platform/storefront/testing';
import { clientForPath, fixtureBuildInputDigest, inspectClientBuild, inspectClientBuilds } from '../host/client-builds.ts';
import { matchesClientPrefix, readClientUnit } from '../client-unit.mjs';
import { configurations, defaultConfigurationId } from '../owned/store.config.ts';
import { isConfiguredLocale } from '../shared/locales.ts';
import type { StarterCatalogueItem } from '../shared/catalogue-products.ts';
import { market } from '../owned/market.config.ts';
import { demoConfigurations, selectDemoConfiguration } from './fixtures/demo-store.ts';
import { smallestCart } from '../shared/offer.ts';
import { buildSsrOffersBySku } from '../host/server.ts';
import { paymentConfirmingCopy } from '../shared/limits.ts';
import { productPath, routes } from '../shared/routes.ts';
import { selectionEntryCopy, selectionEntryPath } from '../shared/selection-entry.ts';

const root = fileURLToPath(new URL('..', import.meta.url));

test('exact root prefix matches / without capturing localized /pl/* managed routes', () => {
  assert.equal(matchesClientPrefix('/', '/'), true);
  assert.equal(matchesClientPrefix('/pl', '/'), false);
  assert.equal(matchesClientPrefix('/pl/admin', '/'), false);
  assert.equal(matchesClientPrefix('/pl', '/pl'), true);
  assert.equal(matchesClientPrefix('/pl/', '/pl'), true);
  assert.equal(matchesClientPrefix('/pl/admin', '/pl'), false);
  assert.equal(matchesClientPrefix('/products/item', '/products'), true);
  assert.equal(matchesClientPrefix('/account', '/account'), true);
  assert.equal(matchesClientPrefix('/account/orders', '/account'), false);
  assert.equal(matchesClientPrefix('/account/edit-package', '/account'), false);
  assert.equal(matchesClientPrefix('/konto', '/konto'), true);
  assert.equal(matchesClientPrefix('/konto/zamowienia', '/konto'), false);
});

test('inspectClientBuild permits application/json and application/ld+json inline scripts while blocking JS inline scripts', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ssr-csp-'));
  try {
    await writeFile(join(dir, 'index.html'), '<!doctype html><html><head><script type="application/ld+json">{}</script><script type="application/json" data-openlup-ssr>{}</script></head><body><div id="root"></div></body></html>');
    const built = await inspectClientBuild(dir, 'owned', true);
    assert.ok(built?.digest.startsWith('sha256:'));
    for (const bad of [
      '<script>1</script>',
      '<script type="text/javascript">1</script>',
      '<script type="module">1</script>',
      '<script type="application/json">{"x":"<!--"}</script><script>alert(1)</script>',
    ]) {
      await writeFile(join(dir, 'index.html'), `<!doctype html><html><body>${bad}</body></html>`);
      await assert.rejects(() => inspectClientBuild(dir, 'owned', true), /starter_client_inline_script/u);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

type Ownership = { owned: string[]; managed: string[]; sourceMappings?: Record<string, string> };

/** The listed files, and everything in `owned/`: an owned file can import files that the store added, such as an installed
 * recipe. The scaffold needs a store without a client. Only files and directories are copied from `owned/`, also through a
 * link. A dangling link, a pipe or a socket stays out. */
async function copyStore(store: string, target: string, { owned, managed, sourceMappings }: Ownership) {
  const outside = new Set(owned.filter(file => !file.startsWith('owned/')));
  for (const file of [...outside, ...managed]) {
    const mapped = sourceMappings?.[file];
    const src = mapped && !existsSync(join(store, file)) ? mapped : file;
    if (outside.has(file) && !existsSync(join(store, src))) continue;
    await mkdir(dirname(join(target, file)), { recursive: true });
    copyFileSync(join(store, src), join(target, file));
  }
  await cp(join(store, 'owned'), join(target, 'owned'), { recursive: true, dereference: true, filter: path => path !== join(store, 'owned/client')
    && existsSync(path) && (statSync(path).isFile() || statSync(path).isDirectory()) });
}

test('the rendering copy keeps files that the store added, follows links and leaves its own client out', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'starter-ssr-copy-'));
  try {
    for (const file of ['owned/adapters/shipping/added/index.ts', 'owned/client/index.html']) {
      await mkdir(dirname(join(dir, 'store', file)), { recursive: true });
      await writeFile(join(dir, 'store', file), '');
    }
    // The inventory can list an owned entry of any kind.
    await symlink('adapters/shipping/added/index.ts', join(dir, 'store/owned/linked.ts'));
    await symlink('absent.txt', join(dir, 'store/owned/dangling.txt'));
    assert.equal(spawnSync('mkfifo', [join(dir, 'store/owned/pipe')]).status, 0);
    await symlink('adapters', join(dir, 'store/owned/directory'));
    await writeFile(join(dir, 'store/README.template.md'), 'template');
    await copyStore(join(dir, 'store'), join(dir, 'copy'), { managed: ['README.md'], sourceMappings: { 'README.md': 'README.template.md' },
      owned: ['AGENTS.md', 'owned/client/index.html', 'owned/dangling.txt', 'owned/directory', 'owned/linked.ts', 'owned/pipe'] });
    assert.deepEqual(readdirSync(join(dir, 'copy')).sort(), ['README.md', 'owned']);
    assert.equal(await readFile(join(dir, 'copy/owned/linked.ts'), 'utf8'), '');
    assert.ok(existsSync(join(dir, 'copy/owned/adapters/shipping/added/index.ts')));
    assert.deepEqual(readdirSync(join(dir, 'copy/owned')).sort(), ['adapters', 'directory', 'linked.ts']);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('scaffolded owned client builds dist + dist-server, registers ownedServer digest, and serves SSR / /products and 404 without JS', { timeout: 120_000 }, async () => {
  const ownership = JSON.parse(await readFile(join(root, 'ownership.json'), 'utf8')) as Ownership;
  await mkdir(join(root, '.context'), { recursive: true });
  const target = await realpath(await mkdtemp(join(root, '.context/starter-ssr-host-')));
  let child: ReturnType<typeof spawn> | undefined;
  try {
    await copyStore(root, target, ownership);
    await rm(join(target, 'owned/storefront-proof.json'), { force: true });
    // An aligned store lists recurring offers only while its database confirms the mode. This host has no database.
    await appendFile(join(target, 'owned/store.config.ts'),
      '\nfor (const config of Object.values(configurations)) delete (config as StoreConfig).purchase.deliveryAlignment;\n');
    const scaffold = spawnSync(process.execPath, ['lifecycle.mjs', 'scaffold', 'client'], { cwd: target, encoding: 'utf8' });
    assert.equal(scaffold.status, 0, scaffold.stderr);
    const unitDir = join(target, 'owned/client');
    const sharedDir = join(target, 'shared');
    await viteBuild({ root: target, logLevel: 'silent' });
    await viteBuild({ root: unitDir, base: '/_owned-client/', resolve: { alias: { '@starter/shared': sharedDir } }, logLevel: 'silent' });
    await viteBuild({
      root: unitDir,
      resolve: { alias: { '@starter/shared': sharedDir } },
      build: { ssr: 'src/entry-server.tsx', outDir: 'dist-server' },
      logLevel: 'silent',
    });

    const locale = market.defaultLocale;
    const homePath = routes.home[locale];
    const catalogPath = routes.catalog[locale];
    const unit = readClientUnit(target)!;
    assert.equal(clientForPath(unit, homePath), 'owned');
    assert.equal(clientForPath(unit, routes.admin[locale]), 'managed');
    const builds = await inspectClientBuilds(join(target, 'dist'), unit);
    assert.deepEqual(builds.map(b => b.name).sort(), ['managed', 'owned', 'ownedServer']);
    const beforeDistServerEdit = fixtureBuildInputDigest(target);
    await writeFile(join(target, 'owned/client/dist-server/extra.js'), '// changed output');
    assert.equal(fixtureBuildInputDigest(target), beforeDistServerEdit);
    const viteConfigFn = (await import(pathToFileURL(join(target, 'owned/client/vite.config.mjs')).href)).default;
    const prevHost = env.OPENLUP_DEV_HOST;
    env.OPENLUP_DEV_HOST = 'http://127.0.0.1:4000';
    try {
      const cfg = viteConfigFn({ command: 'serve', mode: 'development' });
      const proxyPattern = Object.keys(cfg.server?.proxy ?? {}).find(k => k !== '/api');
      assert.ok(proxyPattern);
      const proxyRe = new RegExp(proxyPattern);
      assert.equal(proxyRe.test('/'), false);
      assert.equal(proxyRe.test('/pl'), false);
      assert.equal(proxyRe.test('/pl/'), false);
      assert.equal(proxyRe.test('/pl/admin'), true);
      assert.equal(proxyRe.test('/pl/auth/sign-in'), false);
      assert.equal(proxyRe.test('/account'), false);
      assert.equal(proxyRe.test('/account/'), false);
      assert.equal(proxyRe.test('/account/orders'), true);
      assert.equal(proxyRe.test('/account/edit-package'), true);
      assert.equal(proxyRe.test('/account/edit-sizes'), true);
      assert.equal(proxyRe.test('/konto'), false);
      assert.equal(proxyRe.test('/konto/'), false);
      assert.equal(proxyRe.test('/konto/zamowienia'), true);
      assert.equal(proxyRe.test('/pl/unsubscribe'), true);
    } finally {
      if (prevHost === undefined) delete env.OPENLUP_DEV_HOST;
      else env.OPENLUP_DEV_HOST = prevHost;
    }

    child = spawn(process.execPath, ['host/server.ts', '--port', '0'], {
      cwd: target, stdio: ['ignore', 'pipe', 'pipe'],
    });
    const rl = createInterface({ input: child.stdout! });
    let origin = '';
    for await (const line of rl) {
      const m = /(http:\/\/127\.0\.0\.1:\d+)/u.exec(line);
      if (m) { origin = m[1]!; break; }
    }
    assert.ok(origin, 'host did not print listening origin');

    const config = configurations[defaultConfigurationId] ?? Object.values(configurations)[0]!;
    const product = config.offer.products[0]!;
    const home = await fetch(`${origin}${homePath}`);
    assert.equal(home.status, 200);
    assert.equal(home.headers.get('x-robots-tag'), config.mode === 'test_store' ? 'noindex, nofollow' : null);
    const homeHtml = await home.text();
    assert.match(homeHtml, /class="store-header"/u);
    assert.match(homeHtml, /data-openlup-ssr/u);
    assert.match(homeHtml, /data-openlup-action="proceed_to_checkout"/u);

    const catalog = await fetch(`${origin}${catalogPath}`);
    assert.equal(catalog.status, 200);
    const catalogHtml = await catalog.text();
    assert.match(catalogHtml, /data-openlup-value="unit_price"/u);

    const canonicalProductPath = productPath(product.slug, locale);
    const pdp = await fetch(`${origin}${canonicalProductPath}`);
    assert.equal(pdp.status, 200);
    const pdpHtml = await pdp.text();
    const subMin = Math.max(
      config.offer.minUnits,
      config.subscriptionOffers.classic.checkoutMinimumBaseUnits ?? config.subscriptionOffers.classic.minimumBaseUnits,
    );
    let quotedModes = 0;
    const demo = isDeepStrictEqual(config, demoConfigurations[config.id]);
    const expectedOffers = product.permittedPurchaseModes.flatMap(mode => {
      // An owner's plans and pack sizes decide the smallest cart, and can leave a mode without one.
      const evaluated = smallestCart(config, product, mode);
      if (!evaluated.ok) return [];
      quotedModes++;
      const { cart: { cadenceDays, lines }, quote } = evaluated;
      const minQty = 'minQuantity' in product && typeof product.minQuantity === 'number' ? product.minQuantity : 1;
      if (demo) assert.deepEqual([cadenceDays, lines], [mode === 'subscription' ? config.offer.defaultCadenceDays : null,
        [{ sku: product.sku, quantity: Math.max(minQty, mode === 'subscription' ? subMin : config.offer.minUnits) }]]);
      const price = formatDecimalAmount(toDisplayAmount(quote.lines[0]!.unitMinor, config.market.currency));
      const units = config.purchase.stock.quantities[product.sku] ?? 0;
      return [{
        mode,
        price,
        priceCurrency: config.market.currency,
        availability: units >= lines[0]!.quantity ? 'InStock' as const : 'OutOfStock' as const,
        url: new URL(selectionEntryPath(locale, { mode, ...(cadenceDays === null ? {} : { cadenceDays }), lines }), origin).href,
        ...(cadenceDays === null ? {} : { recurringPrice: price, billingDurationDays: cadenceDays }),
      }];
    });
    // The shipped store publishes both modes. An owner's rules can leave the first product without a cart of its own.
    if (demo) assert.deepEqual(expectedOffers.map(offer => [offer.mode, offer.availability]), [['one_time', 'InStock'], ['subscription', 'InStock']]);
    if (quotedModes === 2 && config.offer.subscriptionDiscountBps > 0) {
      const oneTime = expectedOffers.find(o => o.mode === 'one_time');
      const subscription = expectedOffers.find(o => o.mode === 'subscription');
      assert.ok(oneTime && subscription && oneTime.price !== subscription.price, 'subscription offer reflects discount');
      assert.match(pdpHtml, /data-openlup-value="recurring_total"/u);
    }
    const docCheck = checkStorefrontProductDocument({
      status: pdp.status,
      html: pdpHtml,
      canonicalUrl: `${origin}${canonicalProductPath}`,
      requiredValueAnchors: ['unit_price'],
      expectedOffers,
      allowZeroOffers: !expectedOffers.length,
    });
    assert.deepEqual(docCheck.findings, []);
    assert.equal(docCheck.extractedOffersCount, expectedOffers.length);
    assert.equal(docCheck.ok, true);

    // Exercise the real compiled page with a sale reader distinct from the editor catalogue.
    const host = await import(pathToFileURL(join(target, 'host/server.ts')).href) as typeof import('../host/server.ts');
    const store = structuredClone(config);
    store.purchase.deliveryAlignment = 'auto_align';
    let products: StarterCatalogueItem[] = [];
    const saleServer = host.createApplication({ ...pendingBindings(),
      resolveCatalogue: async () => assert.fail('SSR must use sale products'),
      resolveSaleCatalogue: async () => ({ ok: true, value: { products } }),
    }, store, 0).listen(0, '127.0.0.1');
    try {
      await once(saleServer, 'listening');
      const base = `http://127.0.0.1:${(saleServer.address() as { port: number }).port}`;
      assert.deepEqual((await (await fetch(base + '/api/config')).json()).config.offer.products, config.offer.products);
      const empty = await (await fetch(base + catalogPath)).text();
      assert.match(empty, /"catalogueProducts":\[\]/u);
      assert.doesNotMatch(empty, /class="product-card"/u);
      assert.equal((await fetch(base + canonicalProductPath)).status, 404);
      products = [{ ...product, permittedPurchaseModes: ['one_time'] }];
      const onceOnly = await (await fetch(base + canonicalProductPath)).text();
      assert.equal(/"mode":"one_time"/u.test(onceOnly), smallestCart(store, products[0]!, 'one_time').ok);
      if (demo) assert.match(onceOnly, /"mode":"one_time"/u);
      assert.doesNotMatch(onceOnly, /"mode":"subscription"|billingDurationDays/u);
    } finally { saleServer.close(); }

    const ownedIndex = join(unitDir, 'dist/index.html');
    const origIndex = await readFile(ownedIndex, 'utf8');
    await writeFile(
      ownedIndex,
      origIndex.replace('<div id="root"></div>', '<div data-shell="1" class="app" id=\'root\' data-after="2">\n  </div>'),
    );
    const hardenedHome = await fetch(`${origin}${homePath}`);
    assert.equal(hardenedHome.status, 200);
    const hardenedHtml = await hardenedHome.text();
    assert.match(hardenedHtml, /<div data-shell="1" class="app" id='root' data-after="2"><header class="store-header">/u);
    await writeFile(ownedIndex, origIndex);

    const termsResponse = await fetch(`${origin}${routes.terms[locale]}`);
    assert.equal(termsResponse.status, 200);
    const termsHtml = await termsResponse.text();
    const ssrStateMatch = termsHtml.match(/<script type="application\/json" data-openlup-ssr>([\s\S]*?)<\/script>/u);
    assert.ok(ssrStateMatch?.[1], 'terms SSR includes state JSON');
    const termsState = JSON.parse(ssrStateMatch[1]) as { offersBySku?: Record<string, unknown[]> };
    assert.equal(termsState.offersBySku?.[product.sku]?.length, expectedOffers.length, 'terms SSR populates offersBySku for SPA navigation');

    const missing = await fetch(`${origin}${productPath('missing-product-slug', locale)}`);
    assert.equal(missing.status, 404);
    assert.match(await missing.text(), /404|not found|nie znaleziono/iu);

    const returnsPage = await fetch(`${origin}${routes.returns[locale]}`);
    assert.equal(returnsPage.status, 200);
    assert.match(await returnsPage.text(), /<header class="store-header">/u);

    const unknownOwnedRoute = await fetch(`${origin}/unknown-buyer-route-404`);
    assert.equal(unknownOwnedRoute.status, 404);
    const unknownOwnedHtml = await unknownOwnedRoute.text();
    assert.match(unknownOwnedHtml, /<header class="store-header">/u);
    assert.doesNotMatch(unknownOwnedHtml, /Partner inquiry|Local sandbox/u);

    const account = await fetch(`${origin}${routes.account[locale]}`);
    assert.match(account.headers.get('x-robots-tag') ?? '', /noindex/u);
    const accountOrders = await fetch(`${origin}${routes.invoices[locale]}`);
    assert.match(accountOrders.headers.get('x-robots-tag') ?? '', /noindex/u);
    const accountRepair = await fetch(`${origin}${routes.repair[locale]}`);
    assert.match(accountRepair.headers.get('x-robots-tag') ?? '', /noindex/u);
    const trailingCart = await fetch(`${origin}${routes.cart[locale]}/`);
    assert.equal(trailingCart.status, 200);
    assert.doesNotMatch(await trailingCart.text(), /data-openlup-ssr/u);
    const checkoutStatus = await fetch(`${origin}${routes.checkout[locale]}/status`);
    assert.equal(checkoutStatus.status, 200);
    assert.doesNotMatch(await checkoutStatus.text(), /data-openlup-ssr/u);
    if (isConfiguredLocale('pl', market)) {
      const plHome = await fetch(`${origin}${routes.home.pl}`);
      assert.equal(plHome.status, 200);
      assert.match(await plHome.text(), /<html[^>]*\blang="pl"/u);
      const plOrders = await fetch(`${origin}${routes.invoices.pl}`);
      assert.match(plOrders.headers.get('x-robots-tag') ?? '', /noindex/u);
    }
  } finally {
    child?.kill('SIGTERM');
    await rm(target, { recursive: true, force: true });
  }
});

for (const [name, baseConfig] of [['this store', configurations[defaultConfigurationId]!], ['the shipped store', selectDemoConfiguration()]] as const)
test(`SSR JSON-LD reports OutOfStock when product stock quantity is 0 (R-21): ${name}`, () => {
  const [firstProduct] = baseConfig.offer.products;
  assert.ok(firstProduct);
  const zeroStockConfig = {
    ...baseConfig,
    purchase: {
      ...baseConfig.purchase,
      stock: {
        ...baseConfig.purchase.stock,
        quantities: { ...baseConfig.purchase.stock.quantities, [firstProduct.sku]: 0 },
      },
    },
  };
  const offers = buildSsrOffersBySku(zeroStockConfig, 'https://example.invalid', routes.home.en, [firstProduct]);
  const skuOffers = offers[firstProduct.sku] ?? [];
  const modes = name === 'the shipped store' ? ['one_time', 'subscription']
    : firstProduct.permittedPurchaseModes.filter(mode => smallestCart(zeroStockConfig, firstProduct, mode).ok);
  assert.deepEqual(skuOffers.map(offer => [offer.mode, offer.availability]), modes.map(mode => [mode, 'OutOfStock']));
});

test('SSR offer lookup preserves the first matching SKU and publishes no offer when that SKU rejects the requested mode', () => {
  const config = selectDemoConfiguration();
  const [product] = config.offer.products;
  assert.ok(product);
  const first: StarterCatalogueItem = { ...product, permittedPurchaseModes: ['one_time'] };
  const later = { ...first, unitPrice: { ...first.unitPrice, amountMinor: first.unitPrice.amountMinor + 100 } };
  const origin = 'https://example.invalid';
  const path = routes.home.en;
  const offers = buildSsrOffersBySku(config, origin, path, [first, later]);
  const price = (amount: number) => formatDecimalAmount(toDisplayAmount(amount, first.unitPrice.currency));
  assert.equal(offers[first.sku]?.[0]?.price, price(first.unitPrice.amountMinor));
  const unavailable: StarterCatalogueItem = { ...first, permittedPurchaseModes: ['subscription'] };
  const refused = buildSsrOffersBySku(config, origin, path, [unavailable, later]);
  assert.deepEqual(refused[first.sku], []);
});

test('React CheckoutView SSR respects catalogueUnavailable, refusal rendering, and continuation-only mount (UI-P2-15 & UI-P2-18)', async () => {
  const unitRoot = join(root, 'templates/owned-client/unit');
  const vite = await createViteServer({
    root: unitRoot,
    configFile: false,
    server: { middlewareMode: true },
    appType: 'custom',
    optimizeDeps: { noDiscovery: true },
    resolve: { alias: { '@starter/shared': join(root, 'shared') } },
  });
  const saved = ['document', 'location', 'window', 'localStorage', 'sessionStorage'].map(k => [k, Object.getOwnPropertyDescriptor(globalThis, k)] as const);
  const storage = new Map<string, string>();
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: { addEventListener() {}, removeEventListener() {}, querySelector: () => null, cookie: '' },
  });
  Object.defineProperty(globalThis, 'location', {
    configurable: true,
    value: { pathname: '/checkout', search: '?mode=one_time&line=UNKNOWN:1', hash: '' },
  });
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: { addEventListener() {}, removeEventListener() {} },
  });
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: { getItem: (k: string) => storage.get(k) ?? null, setItem: (k: string, v: string) => storage.set(k, v), removeItem: (k: string) => storage.delete(k) },
  });
  Object.defineProperty(globalThis, 'sessionStorage', {
    configurable: true,
    value: { getItem: () => null, setItem() {}, removeItem() {} },
  });
  try {
    const { CheckoutView } = await vite.ssrLoadModule('/src/checkout.tsx') as {
      CheckoutView: (props: Record<string, unknown>) => React.ReactElement;
    };
    const cfg = selectDemoConfiguration();
    const locale = cfg.market.defaultLocale;
    const store = structuredClone(cfg);
    store.purchase.deliveryAlignment = 'auto_align';
    store.offer.purchaseSelectionVersion = 2;
    const product = store.offer.products[0]!;
    store.offer.bundleOffers = [{ code: 'BOX', title: { en: 'Set', pl: 'Zestaw' },
      permittedPurchaseModes: ['one_time', 'subscription'], contents: [{ sku: product.sku, quantity: store.offer.minUnits }] }];
    const { renderStorefrontPage } = await vite.ssrLoadModule('/src/entry-server.tsx');
    const origin = 'http://127.0.0.1';
    const render = (url: string, products: readonly StarterCatalogueItem[]) => renderStorefrontPage({
      url, origin, config: store, catalogueProducts: products, catalogueError: null,
      offersBySku: buildSsrOffersBySku(store, origin, url, products),
    });
    const oneTime = [{ ...product, permittedPurchaseModes: ['one_time' as const] }];
    const document = render(routes.catalog[locale], oneTime);
    assert.match(document.appHtml, /data-bundle-code="BOX"/u);
    assert.doesNotMatch(document.appHtml + document.stateJson, /subscription|cadenceDays/u);
    assert.doesNotMatch(render(routes.catalog[locale], []).appHtml, /data-bundle-code|product-card/u);
    const detail = productPath(product.slug, locale);
    assert.equal(render(detail, []).status, 404);
    assert.doesNotMatch(render(detail, oneTime).jsonLd, /subscription|billingDuration/u);
    assert.match(render(detail, store.offer.products).stateJson, /subscription/u);
    const continuation = renderToString(createElement(CheckoutView, {
      config: store, products: [], locale, sandboxPayments: false, catalogueUnavailable: false,
    }));
    assert.match(continuation, /data-payment-element-host=""/u);
    const escapedHeading = selectionEntryCopy.refusalHeading[locale].replaceAll("'", "(?:&#x27;|')");
    const unavailableHtml = renderToString(createElement(CheckoutView, {
      config: cfg, products: [], locale, sandboxPayments: false, catalogueUnavailable: true,
    }));
    assert.doesNotMatch(unavailableHtml, new RegExp(escapedHeading, 'u'));

    const refusedHtml = renderToString(createElement(CheckoutView, {
      config: cfg, products: cfg.offer.products, locale, sandboxPayments: false, catalogueUnavailable: false,
    }));
    assert.match(refusedHtml, new RegExp(escapedHeading, 'u'));
    assert.match(refusedHtml, /data-payment-element-host=""/u);

    // Empty cart mounts continuation-only StateLine / payment-element-host on initial render.
    Object.defineProperty(globalThis, 'location', {
      configurable: true,
      value: { pathname: routes.checkout[locale], search: '', hash: '' },
    });
    const emptyHtml = renderToString(createElement(CheckoutView, {
      config: cfg, products: cfg.offer.products, locale, sandboxPayments: false, catalogueUnavailable: false,
    }));
    assert.match(emptyHtml, /Choose items in your/u);
    assert.match(emptyHtml, /data-payment-element-host=""/u);

    const { PaymentState } = await vite.ssrLoadModule('/src/payment-status.tsx') as {
      PaymentState: (props: Record<string, unknown>) => React.ReactElement;
    };
    for (const language of ['en', 'pl'] as const) {
      const attempt = { orderRef: 'order-1', attemptRef: 'attempt-1', state: 'captured' };
      const confirming = renderToString(createElement(PaymentState, { flow: {}, locale: language, payment: { kind: 'attempt', anchor: 'awaiting_authority',
        view: 'confirming', attempt: { ...attempt, guidance: false }, details: attempt, actions: [] } }));
      assert.ok(confirming.includes(paymentConfirmingCopy[language]), confirming);
      assert.doesNotMatch(confirming, /<form|<button|cannot be paid/u);
    }

    const { AuthView } = await vite.ssrLoadModule('/src/auth.tsx') as {
      AuthView: (props: Record<string, unknown>) => React.ReactElement;
    };
    const { AccountView } = await vite.ssrLoadModule('/src/account.tsx') as {
      AccountView: (props: Record<string, unknown>) => React.ReactElement;
    };
    const { defaultAccountExtensions } = await vite.ssrLoadModule('/src/extensions.ts') as {
      defaultAccountExtensions: Record<string, unknown>;
    };
    assert.equal(typeof AccountView, 'function');
    assert.ok(defaultAccountExtensions);
    const authHtml = renderToString(createElement(AuthView, {
      config: cfg, locale, isCallback: false, onNavigate: () => {},
    }));
    assert.match(authHtml, /data-testid="customer-otp-auth"/u);
  } finally {
    for (const [k, d] of saved) {
      if (d) Object.defineProperty(globalThis, k, d); else Reflect.deleteProperty(globalThis, k);
    }
    await vite.close();
  }
});
