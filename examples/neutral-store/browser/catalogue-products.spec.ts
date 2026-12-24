import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { expect, test, type APIRequestContext, type BrowserContext, type Page, type Request, type Response } from '@playwright/test';
import pg from 'pg';
import { buildCatalogReleaseDraftV3, canonicalCatalogDraftJson, catalogInternalGtin, createCatalogProductTypeRegistry,
  createPostgresCatalogDraftStoreV4, createPostgresCatalogPublicationCommands, installCatalogDefinitions,
  type CatalogDraftPayloadV4, type CatalogHeadRef } from '@openlup/platform/catalog';
import { createPostgresFulfillmentStockSyncPort } from '@openlup/platform/fulfillment';
import { createCatalogPriceSetupHandler, createPostgresCatalogPriceSetupStore } from '@openlup/platform/pricing';
import { readClientUnit } from '../client-unit.mjs';
import { clientBuildHeader } from '../host/client-builds.ts';
import { demoIdentifier, readStarterCatalogueRules, stageStarterCatalogueBuild, starterCataloguePack } from '../host/editor-catalogue.ts';
import { demonstrationMarker, prepareDemonstrationQuoteKey } from '../installation/install.ts';
import { catalogDraftRegistry } from '../owned/catalogue.ts';
import { copy } from '../owned/copy.ts';
import { quoteCopy } from '../owned/quote-copy.ts';
import { configurations } from '../owned/store.config.ts';
import { checkoutScopeHeader } from '../shared/api.ts';
import { shortageText } from '../shared/offer.ts';
import { productPath, routes } from '../shared/routes.ts';
import { selectionEntryPath } from '../shared/selection-entry.ts';
import type { StarterCatalogueItem } from '../shared/catalogue-products.ts';
import { fillBuyer } from './buyer.ts';
import { stubFirst } from './route-stub.ts';

const owned = Boolean(readClientUnit());
const prefix = owned ? 'owned client: ' : '';
const cartVariant = (page: Page, name: string) => owned
  ? page.getByText(name, { exact: true }).first()
  : page.getByRole('heading', { name, exact: true });
const slug = 'published-article';
const title = 'Published article';
const finishes = Array.from({ length: 25 }, (_, index) => `finish-${String(index + 1).padStart(2, '0')}`);
const imageSlug = 'illustrated-article';
const imageName = 'Article with image';
const imageRef = '/media/collection.svg';
const currency = configurations.coffee!.market.currency;
type Fixture = { id: keyof typeof configurations; baseURL: string; runtimeUrl: string; ownerUrl: string; state: string };
type Selection = { sku: string; title: string; price: number; variantId: string; priceEntryId: string };

function action(request: APIRequestContext, origin: string, operation: string, data: Record<string, unknown>) {
  return request.post(`${origin}/api/actions/${operation}`, { data,
    headers: { Origin: origin, 'X-Starter-Request': '1', 'Idempotency-Key': randomUUID() } });
}

function assertSelection(body: unknown, wanted: Selection): StarterCatalogueItem {
  assert.ok(body && typeof body === 'object' && 'ok' in body && body.ok === true && 'value' in body);
  const { products } = body.value as { products: StarterCatalogueItem[] };
  const matching = products.filter(item => item.slug === slug && item.sku === wanted.sku);
  assert.equal(matching.length, 1);
  const product = matching[0]!;
  assert.equal(product.variantTitle, wanted.title);
  assert.deepEqual(product.unitPrice, { amountMinor: wanted.price, currency });
  assert.deepEqual(product.attributes, { finish: wanted.title });
  return product;
}

function assertQuote(body: { ok: boolean; value: { currency: string; lines: unknown } }, wanted: Selection) {
  assert.equal(body.ok, true);
  assert.equal(body.value.currency, currency);
  assert.deepEqual(body.value.lines, [{ sku: wanted.sku, quantity: 1, baseUnitMinor: wanted.price,
    unitMinor: wanted.price, lineMinor: wanted.price }]);
}

async function withOwner<T>(owner: pg.Pool, work: (db: pg.PoolClient) => Promise<T>): Promise<T> {
  const db = await owner.connect();
  try {
    await db.query('BEGIN');
    const value = await work(db);
    await db.query('COMMIT');
    return value;
  } catch (error) { await db.query('ROLLBACK'); throw error; }
  finally { db.release(); }
}

async function author(fixture: Fixture) {
  const owner = new pg.Pool({ connectionString: fixture.ownerUrl });
  const config = configurations[fixture.id]!;
  const actor = randomUUID();
  try {
    const artifact = readStarterCatalogueRules();
    assert.ok(artifact);
    const starter = catalogDraftRegistry.resolve({ key: 'starter:item', version: 1 });
    assert.ok(starter);
    const base = { required: false, cardinality: { min: 0, max: 1 }, filterable: false, facetable: false, displayOrder: 0, labels: {} };
    const pack = starterCataloguePack(artifact, () => ({ ...starter,
      dimensions: [{ key: 'finish', kind: 'choice', values: finishes }],
      axes: [{ key: 'finish', attributeKey: 'finish' }],
      attributes: [
        { ...base, key: 'finish', scope: 'variant', public: true, valueType: { kind: 'enum', values: finishes.map(id => ({ id })) } },
        { ...base, key: 'private_sample', scope: 'product', public: false, valueType: { kind: 'text', maxLength: 40 } },
      ],
    }));
    const definition = pack.types[0]!;
    const installed = await withOwner(owner, db => installCatalogDefinitions(db, pack));
    const staged = stageStarterCatalogueBuild(artifact, installed, undefined, definition);
    try { staged?.publish(); } finally { staged?.discard(); }
    await owner.query("INSERT INTO public.platform_human_principals (principal_id,email) VALUES ($1,'catalogue-proof@example.invalid')", [actor]);
    await owner.query(`INSERT INTO public.platform_human_memberships
      (principal_id,role,membership_state,membership_provenance,membership_accepted_at)
      VALUES ($1,'admin','active','legacy',clock_timestamp())`, [actor]);
    // Supply the disposable fixture's derived-price prerequisites without altering the installed demo seed.
    await withOwner(owner, async db => {
      const list = demoIdentifier(config, 'price-list', config.market.currency);
      await db.query(`UPDATE public.price_entries SET active=false,valid_to=statement_timestamp()
        WHERE price_list_id=$1 AND mode='subscription' AND active`, [list]);
      await db.query(`INSERT INTO public.platform_job_controls(job_name,active_driver,enabled,last_status,last_success_at,metadata)
        VALUES ('platform-watchdog','worker',true,'success',clock_timestamp(),$1),('promotion-claim-sweep','worker',true,'success',clock_timestamp(),'{}')
        ON CONFLICT(job_name) DO UPDATE SET enabled=excluded.enabled,last_status=excluded.last_status,last_success_at=excluded.last_success_at,metadata=excluded.metadata`,
      [{ promotionReady: true }]);
    });
    const netContent = { dimension: 'mass', unit: 'openlup:g', unscaled: '100', scale: 0 } as const;
    const imageDigest = () => createHash('sha256').update(readFileSync('public' + imageRef)).digest('hex');
    const commands = createPostgresCatalogPublicationCommands({ authorizeHuman: async id => id === actor
      ? { ok: true, userId: actor, role: 'admin', isMachineActor: false } : { ok: false },
    catalogPublicationOwner: { run: work => withOwner(owner, work) }, registry: createCatalogProductTypeRegistry(pack.types),
    verifyMedia: async (_db, claim) => claim.mediaRef === imageRef && claim.revisionDigest === imageDigest() });
    const operator = (await commands.authorize(actor))!;
    async function publish(draftId: string, payload: CatalogDraftPayloadV4, revision: number, expectedHead: CatalogHeadRef | null) {
      const canonicalCommand = canonicalCatalogDraftJson({ schemaVersion: 4, action: revision === 1 ? 'create' : 'revise',
        draftId, expectedRevision: revision - 1, commandKey: randomUUID(), payload });
      const fingerprint = createHash('sha256').update(canonicalCommand).digest('hex');
      const saved = await createPostgresCatalogDraftStoreV4(owner).apply({ canonicalCommand, fingerprint, actorId: actor });
      expect(saved.outcome).toBe('committed');
      const prepared = await commands.prepareCandidate({ draftId, draftRevision: revision, expectedHead }, operator);
      if (!('candidateRef' in prepared) || !prepared.preparation?.postStateDigest) throw new Error(JSON.stringify(prepared));
      const subject = { productId: payload.product.id, candidateRef: prepared.candidateRef, candidateDigest: prepared.candidateDigest };
      expect((await commands.execute({ ...subject, action: 'approve', commandKey: randomUUID(),
        postStateDigest: prepared.preparation.postStateDigest }, operator)).outcome).toBe('committed');
      const published = await commands.execute({ ...subject, action: 'publish', commandKey: randomUUID(), expectedHead,
        changes: revision === 2 ? payload.skus.map(sku => ({ variantId: sku.id, expectedRevision: 1, state: 'active' })) : [] }, operator);
      if (published.outcome !== 'committed' || !('head' in published.receipt)) throw new Error(JSON.stringify(published));
      return published.receipt.head;
    }
    async function releaseProduct(productSlug: string, productFinishes: readonly string[], sequence: number,
      presentation: Parameters<typeof buildCatalogReleaseDraftV3>[0]['presentation']) {
      const draftId = randomUUID();
      const { release, activation } = buildCatalogReleaseDraftV3({ namespace: 'storefront-proof',
        type: { key: definition.key, version: definition.version }, slug: productSlug, name: title, presentation,
        attributes: { private_sample: 'private fixture attribute' },
        skus: productFinishes.map((finish, index) => ({ code: `${productSlug}-${finish}`.toUpperCase(), title: finish, primary: index === 0,
          options: { finish: { kind: 'choice', value: finish } }, attributes: { finish },
          netContent, grossMass: { ...netContent, unscaled: '120' },
          identifiers: [{ scheme: 'gs1:gtin', issuer: 'fixture', value: catalogInternalGtin(sequence + index), packagingLevel: 'unit' }],
          sell: { oneTime: true, subscription: false }, logisticsRef: `fixture:logistics/${finish}` })),
      });
      const active: CatalogDraftPayloadV4 = { ...activation.payload, schemaVersion: 4, publication: { ...activation.payload.publication,
        operations: activation.payload.publication.operations.map(operation =>
          operation.op === 'set_product_status' ? { op: 'set_product_lifecycle', productSlug, expectedState: 'draft', state: 'active', children: [] }
            : operation.op === 'set_sku_status' ? { op: 'set_sku_lifecycle', skuCode: operation.skuCode, expectedState: 'draft', state: 'active' } : operation),
      } };
      if (presentation.mediaRef === imageRef) active.publication.evidence.media = active.skus.map(sku => ({
        skuCode: sku.code!, mediaRef: imageRef, assetRefs: [], revisionDigest: imageDigest(),
      }));
      const head = await publish(draftId, { ...release.payload, schemaVersion: 4 }, 1, null);
      const byId = new Map<string, Selection>();
      for (const [index, sku] of release.payload.skus.entries()) {
        const price = 2400 + index;
        let priceEntryId = '';
        await withOwner(owner, async db => {
          await db.query('SET LOCAL ROLE authenticated');
          await db.query("SELECT set_config('request.jwt.claims',$1,true)", [JSON.stringify({ sub: actor, role: 'authenticated' })]);
          const result = await createCatalogPriceSetupHandler({ store: createPostgresCatalogPriceSetupStore(db),
            authorizeOperator: async () => ({ actorId: actor }) }).apply({ schemaVersion: 1, commandKey: randomUUID(),
            variantId: sku.id, priceListId: demoIdentifier(config, 'price-list', config.market.currency),
            mode: 'one_time', minQty: 1, amountKind: 'gross', unitPriceMinor: price, expected: { entryId: null, unitPriceMinor: null } }, undefined);
          expect(result.outcome).toBe('committed');
          if (result.outcome !== 'committed') throw new Error(JSON.stringify(result));
          priceEntryId = result.receipt.current.entryId;
        });
        byId.set(sku.id, { sku: sku.code!, title: productFinishes[index]!, price, variantId: sku.id, priceEntryId });
      }
      const activationHead = await publish(draftId, active, 2, head);
      expect(activationHead.revision).toBe(2);
      return [...byId.keys()].sort().map(id => byId.get(id)!);
    }
    const ordered = await releaseProduct(slug, finishes, 2000, { title, routePath: { en: '/products/published-article' } });
    await releaseProduct(imageSlug, [finishes[0]!], 2100, { title, shortName: { en: imageName }, mediaRef: imageRef });
    const stock = createPostgresFulfillmentStockSyncPort(owner, {
      sourceKey: `starter-demo:${config.id}`, readLocalInventoryStock: async () => [],
    });
    await stock.recordProviderStockCurrent({
      requestKey: `catalogue-proof-stock:${ordered[24]!.sku}`,
      snapshot: {
        providerRef: config.purchase.stock.providerRef,
        collectedAt: config.purchase.stock.collectedAt,
        sourceRevision: null,
        revisionSource: 'collection',
        quantityKind: 'snapshot',
        skuRef: ordered[24]!.sku,
        totalQuantity: 50,
        forSaleQuantity: 50,
        reservedOrUnavailableQuantity: 0,
        syncRunId: config.purchase.stock.syncRunId,
      },
      inventoryClass: 'sellable',
      lastSyncedAt: config.purchase.stock.collectedAt,
      staleAfter: config.purchase.stock.staleAfter,
    });
    return { first: ordered[0]!, wanted: ordered[24]!, actor };
  } finally { await owner.end(); }
}

async function loopbackPort() {
  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const port = (probe.address() as { port: number }).port;
  await new Promise<void>(done => probe.close(() => done()));
  return port;
}

async function stopHost(child: ChildProcess | undefined) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, 'exit');
  child.kill('SIGTERM');
  await exited;
}

let fixture: Fixture, wanted: Selection, first: Selection, adminActorId: string;
let closeFixture: (() => Promise<void>) | undefined;
// Give each test an empty cart even if the project supplies saved browser state.
test.use({ storageState: { cookies: [], origins: [] } });

test.beforeAll(async ({ request, baseURL }, info) => {
  test.setTimeout(60_000);
  const entries = JSON.parse(readFileSync('.context/care-browser/fixtures.json', 'utf8')) as Fixture[];
  const selected = entries.find(row => row.id === info.project.name && row.baseURL === baseURL);
  assert.ok(selected && selected.ownerUrl && selected.runtimeUrl && selected.state);
  const admin = new pg.Client({ connectionString: selected.ownerUrl });
  // The template captures the installed seed before any catalogue journeys run.
  const database = 'catalogue_browser_' + randomUUID().replaceAll('-', '');
  const owner = new URL(selected.ownerUrl), runtime = new URL(selected.runtimeUrl);
  owner.pathname = '/' + database;
  runtime.pathname = owner.pathname;
  const resources: { host?: ChildProcess; state?: string; databaseCreated?: true } = {};
  await admin.connect();
  closeFixture = async () => {
    try {
      try { await stopHost(resources.host); }
      finally { if (resources.databaseCreated) await admin.query(`DROP DATABASE ${database}`); }
    } finally {
      try { await admin.end(); }
      finally { if (resources.state) await rm(resources.state, { recursive: true, force: true }); }
    }
  };
  const { rows: [target] } = await admin.query("SELECT shobj_description(oid, 'pg_database') AS marker FROM pg_database WHERE datname=current_database()");
  assert.equal(target?.marker, demonstrationMarker);
  await admin.query(`CREATE DATABASE ${database} TEMPLATE catalogue_browser_template`);
  resources.databaseCreated = true;
  await admin.query(`COMMENT ON DATABASE ${database} IS '${demonstrationMarker}'`);
  const state = await mkdtemp(join(selected.state, 'catalogue-'));
  resources.state = state;
  const installer = new pg.Client({ connectionString: owner.href });
  await installer.connect();
  let keyFile: string;
  try {
    keyFile = await prepareDemonstrationQuoteKey(installer, state);
  } finally { await installer.end(); }
  const port = await loopbackPort();
  fixture = { ...selected, baseURL: `http://127.0.0.1:${port}`, ownerUrl: owner.href, runtimeUrl: runtime.href, state };
  const password = decodeURIComponent(runtime.password);
  runtime.password = '';
  // The demo CLI pins the installed database name. Use the same native bindings through the programmatic server entry.
  const host = spawn(process.execPath, ['--experimental-strip-types', '--input-type=module', '-', '--configuration', fixture.id,
    '--port', String(port), '--listen', '127.0.0.1'], { env: { PGPASSWORD: password }, stdio: ['pipe', 'ignore', 'ignore'] });
  resources.host = host;
  host.stdin.end(`
    import { createApplication } from './host/server.ts';
    import { composeNativeBindings } from './host/native-composition.ts';
    import { createOriginPolicy } from './host/origin-policy.ts';
    import { readQuoteAcceptanceKeyring } from './host/quote-secret.ts';
    import { selectConfiguration } from './owned/store.config.ts';
    process.chdir(${JSON.stringify(state)});
    const config = selectConfiguration(${JSON.stringify(fixture.id)});
    const bindings = await composeNativeBindings(${JSON.stringify(runtime.href)}, createOriginPolicy(config, ${port}), config,
      await readQuoteAcceptanceKeyring(${JSON.stringify(keyFile)}));
    const server = createApplication(bindings).listen(${port}, '127.0.0.1');
    process.once('SIGTERM', () => {
      server.close(() => { void bindings.close(); });
      server.closeIdleConnections();
    });
  `);
  await expect.poll(async () => (await request.get(fixture.baseURL + '/api/config').catch(() => null))?.status()).toBe(200);
  const empty = await (await action(request, fixture.baseURL, 'storefront.catalogue', {})).json();
  expect(empty.ok).toBe(true);
  assert.throws(() => assertSelection(empty, { sku: 'MISSING', title: '', price: 0, variantId: '', priceEntryId: '' }));
  ({ wanted, first, actor: adminActorId } = await author(fixture));
  assert.throws(() => assertSelection(empty, wanted));
});
test.afterAll(async () => { await closeFixture?.(); });

/**
 * Opens the next document and reads the answer to its own first such request. A wait that starts before the navigation
 * also takes a late answer to the previous document, whose body is gone by then.
 */
async function firstAnswer(page: Page, navigate: () => Promise<unknown>, asks: (request: Request) => boolean) {
  const asked = page.waitForEvent('framenavigated', frame => frame === page.mainFrame()).then(() => page.waitForRequest(asks));
  const [request] = await Promise.all([asked, navigate()]);
  const response = await request.response();
  assert.ok(response, 'The request of the new document got no answer');
  return response.json();
}

const asksQuote = (request: Request) => request.url().endsWith('/api/actions/offer.validate');
const step = (label: string) => `starter_catalogue_step_${label}`;
function labelled(label: string, check: () => void) {
  try { check(); } catch (error) { throw new Error(step(label), { cause: error }); }
}

for (const width of [320, 1280]) {
  test(`${prefix}lists and quotes the exact published SKU at ${width}px`, async ({ page, request }) => {
    const config = configurations[fixture.id]!, base = fixture.baseURL, locale = config.market.defaultLocale;
    const response = await action(request, base, 'storefront.catalogue', {});
    expect(response.status()).toBe(200);
    const listing = await response.json();
    const refused = await action(request, base, 'storefront.catalogue', { unexpected: true });
    expect(refused.status()).toBe(409);
    expect(await refused.json()).toEqual({ ok: false, code: 'starter_input_invalid' });
    const item = assertSelection(listing, wanted);
    expect(item.name[locale]).toBe(title);
    expect(item.media).toBe('');
    const candidate = structuredClone(listing);
    candidate.value.products.find((product: StarterCatalogueItem) => product.sku === wanted.sku).attributes.private_sample = 'forbidden';
    assert.throws(() => assertSelection(candidate, wanted));
    const substituted = { ...listing, value: { products: [assertSelection(listing, first)] } };
    assert.throws(() => assertSelection(substituted, wanted));
    await page.setViewportSize({ width, height: 850 });
    const served = await page.goto(base + routes.catalog[locale]);
    expect(served?.headers()[clientBuildHeader]).toMatch(owned ? /^owned:sha256:/u : /^managed:sha256:/u);
    const path = productPath(slug, locale);
    const firstLink = page.locator(`a[href="${path}?sku=${encodeURIComponent(first.sku)}"]`);
    await expect(firstLink, step('catalog_link')).toBeVisible();
    await expect(firstLink.locator('xpath=ancestor::article').locator('img'), step('catalog_link_imageless')).toHaveCount(0);
    await expect(page.getByRole('img', { name: imageName }), step('catalog_image')).toBeVisible();
    await firstLink.click();
    await page.getByRole('link', { name: wanted.title, exact: true }).click();
    await expect(page, step('product_url')).toHaveURL(base + path + '?sku=' + encodeURIComponent(wanted.sku));
    await page.reload();
    await expect(page.getByText(wanted.title + ' · ' + wanted.sku, { exact: true }), step('product_title')).toBeVisible();
    await expect(page.locator('.product-detail img'), step('product_imageless')).toHaveCount(0);
    const money = new Intl.NumberFormat(locale, { style: 'currency', currency }).format(wanted.price / 100);
    await expect(page.locator('.product-detail .price'), step('product_price')).toHaveText(money);
    await expect(page.getByRole('spinbutton'), step('product_quantity')).toHaveValue(String(item.minQuantity));
    await page.locator('.product-detail button').click();
    // A fresh cart document reads the saved selection and requests its native quote.
    const asksForSku = (request: Request) => asksQuote(request) && request.postDataJSON()?.cart?.lines?.[0]?.sku === wanted.sku;
    const quote = await firstAnswer(page, () => page.goto(base + routes.cart[locale]), asksForSku);
    const variant = wanted.title + ' · ' + wanted.sku;
    await expect(cartVariant(page, variant), step('cart_heading')).toBeVisible();
    await expect(page.getByRole('spinbutton'), step('cart_quantity')).toHaveValue(String(item.minQuantity));
    labelled('cart_quote', () => assertQuote(quote, wanted));
    const summary = owned ? page.locator('.summary') : page.getByRole('complementary', { name: copy[locale].boxSummary });
    await expect(summary, step('cart_summary')).toContainText(owned
      ? new Intl.NumberFormat(locale, { style: 'currency', currency }).format(quote.value.totalMinor / 100) : money);
    const builderQuote = await firstAnswer(page, () => page.goto(base + routes.builder[locale]), asksForSku);
    await expect(page.locator(`input[name="${wanted.sku}"]`)).toHaveValue(String(item.minQuantity));
    assertQuote(builderQuote, wanted);
    await expect(page.locator('main')).toContainText(variant);
    await page.locator('select[name="mode"]').selectOption('subscription');
    await expect(summary).toHaveCount(0);
    await expect(page.locator('[data-openlup-action="proceed_to_checkout"]:enabled')).toHaveCount(0);
    if (width === 320) {
      // A temporary catalogue outage must not consume the incoming selection.
      await page.evaluate(() => localStorage.clear());
      const entry = base + selectionEntryPath(locale, { mode: 'one_time', lines: [{ sku: wanted.sku, quantity: 1 }] });
      const cataloguePath = '**/api/actions/storefront.catalogue';
      await page.route(cataloguePath, route => route.fulfill({ json: { ok: false, code: 'starter_catalogue_unavailable' } }));
      await page.goto(entry);
      await expect(page.locator('.refusal').first()).toBeVisible();
      await expect(page).toHaveURL(entry);
      await page.unroute(cataloguePath);
      await page.reload();
      await expect(page).toHaveURL(base + routes.cart[locale]);
      await expect(summary).toBeVisible();
      await expect(cartVariant(page, variant)).toBeVisible();

      // An already expired answer cannot open checkout. Refresh recovers in place.
      const quotePath = '**/api/actions/offer.validate';
      await page.route(quotePath, async route => {
        const response = await route.fetch();
        const json = await response.json();
        json.value.quoteView.validUntil = new Date(Date.now() - 60_000).toISOString();
        await route.fulfill({ response, json });
      });
      await page.goto(base + routes.builder[locale]);
      const proceed = page.locator('[data-openlup-action="proceed_to_checkout"]');
      if (!owned) await proceed.click(); // The managed builder revalidates on click.
      const refresh = page.locator('[data-openlup-action="refresh_quote"]');
      await expect(refresh).toBeVisible();
      await expect(proceed).toBeDisabled();
      await expect(page).toHaveURL(base + routes.builder[locale]);
      await page.unroute(quotePath);
      await refresh.click();
      await expect(proceed).toBeEnabled();
      return;
    }
    await page.goto(base + routes.cart[locale]);

    const quotePath = '**/api/actions/offer.validate';
    await page.route(quotePath, async route => {
      const response = await route.fetch();
      const quote = await response.json();
      assertQuote(quote, wanted);
      quote.value.lines[0].sku = first.sku;
      assert.throws(() => assertQuote(quote, wanted));
      await route.fulfill({ response, json: quote });
    });
    await page.reload();
    const unavailable = owned ? page.locator('[data-openlup-state="quote_unavailable"]')
      : page.getByText(quoteCopy[locale].unavailable, { exact: true });
    await expect(unavailable, step('refusal_unavailable')).toBeVisible();
    await expect(summary, step('refusal_summary_hidden')).toHaveCount(0);
    await page.unroute(quotePath);
    const db = new pg.Pool({ connectionString: fixture.runtimeUrl });
    try {
      const count = async () => (await db.query('SELECT count(*)::int AS n FROM public.commerce_orders')).rows[0]!.n;
      const before = await count();
      const result = await action(request, base, 'checkout.create', { configuration: config.id, country: config.market.country, locale,
        termsAccepted: true, termsRevision: config.legal.revision, email: 'storefront-checkout@example.invalid',
        firstName: 'Example', lastName: 'Buyer', phone: '00000', line1: '1 Example Lane', city: 'Example', postalCode: '00000',
        cart: { schemaVersion: 1, configuration: config.id, mode: 'one_time', cadenceDays: null, lines: [{ sku: wanted.sku, quantity: 1 }] },
      });
      expect(await result.json(), step('checkout_refusal')).toMatchObject({ ok: false, code: 'starter_expected_total_required' });
      expect(await count(), step('order_count')).toBe(before);
    } finally { await db.end(); }
  });
}

test(prefix + 'published one_time purchase, admin reprice with buyer reconfirmation, and immutable historical order totals', async ({ browser }, testInfo) => {
  test.setTimeout(120_000);
  test.skip(testInfo.project.name !== Object.keys(configurations)[0], 'M1 reprice proof is configuration-independent');
  const config = configurations[fixture.id]!;
  const base = fixture.baseURL;
  const locale = config.market.defaultLocale;
  const totalLabel = owned ? { pl: 'Razem', en: 'Total' }[locale] : copy[locale].total;
  const isCheckoutReview = (response: Response) =>
    response.url().endsWith('/api/actions/offer.validate');
  const formatMoney = (amountMinor: number) =>
    new Intl.NumberFormat(locale, { style: 'currency', currency }).format(amountMinor / 100);
  const expectSummaryTotal = (page: Page, amountMinor: number) =>
    expect(page.locator('.summary dl > div').filter({ has: page.getByText(totalLabel, { exact: true }) }))
      .toHaveText(totalLabel + formatMoney(amountMinor));

  async function reviewDetails(page: Page, email: string) {
    const reviewed = page.waitForResponse(res => isCheckoutReview(res) && res.request().postDataJSON()?.email === email
      && Boolean(res.request().postDataJSON()?.postalCode));
    if (!owned) await fillBuyer(page, email);
    else {
      for (const [name, value] of Object.entries({ email, firstName: 'Example', lastName: 'Buyer', phone: '+48500100200',
        line1: '12 Main Street', city: 'Example City', postalCode: '00-001' })) await page.locator(`input[name="${name}"]`).fill(value);
    }
    await page.keyboard.press('Tab');
    const quote = await (await reviewed).json();
    expect(quote.ok).toBe(true);
    return quote.value as { totalMinor: number; expectedTotal: { amountMinor: number; currency: string } };
  }

  async function openPublishedCheckout(page: Page, email: string) {
    await page.goto(base + productPath(slug, locale) + '?sku=' + encodeURIComponent(wanted.sku));
    await expect(page.getByText(wanted.title + ' · ' + wanted.sku, { exact: true })).toBeVisible();
    await page.locator('.product-detail button').click();
    const served = await page.goto(base + routes.cart[locale]);
    expect(served?.headers()[clientBuildHeader]).toMatch(owned ? /^owned:sha256:/u : /^managed:sha256:/u);
    await expect(cartVariant(page, wanted.title + ' · ' + wanted.sku)).toBeVisible();
    const reviewed = owned ? null : page.waitForResponse(isCheckoutReview);
    await page.locator('[data-openlup-action="proceed_to_checkout"]').click();
    if (reviewed) expect((await (await reviewed).json()).ok).toBe(true);
    return reviewDetails(page, email);
  }

  async function settle(page: Page) {
    await page.locator(`main a[href="${routes.completion[locale]}"]`).first().click();
    await expect(page).toHaveURL(base + routes.completion[locale]);
    await page.locator('[data-starter-sandbox-outcome="captured"]').click();
    await expect(page.locator('[data-openlup-state="paid"]')).toBeVisible();
  }

  const owner = new pg.Pool({ connectionString: fixture.ownerUrl });
  const readPersistedOrder = async (orderId: string) => {
    const order = (await owner.query<{
      id: string; status: string; currency_code: string; total_amount_minor: string; quote_snapshot: unknown;
    }>(`SELECT id, status, currency_code, total_amount_minor, metadata->'quoteSnapshot' AS quote_snapshot
      FROM public.commerce_orders WHERE id=$1`, [orderId])).rows[0]!;
    const items = (await owner.query<{
      sku: string; quantity: number; unit_amount_minor: string; line_amount_minor: string;
    }>(`SELECT s.sku, i.quantity, i.unit_amount_minor, i.line_amount_minor
      FROM public.commerce_order_items i JOIN public.catalog_skus s ON s.id=i.sku_id
      WHERE i.order_id=$1 ORDER BY i.line_ordinal`, [orderId])).rows;
    return {
      id: order.id,
      status: order.status,
      currency: order.currency_code,
      totalMinor: Number(order.total_amount_minor),
      quoteSnapshot: order.quote_snapshot,
      items: items.map(row => ({
        sku: row.sku,
        quantity: row.quantity,
        unitMinor: Number(row.unit_amount_minor),
        lineMinor: Number(row.line_amount_minor),
      })),
    };
  };

  const buyerAContext = await browser.newContext({ storageState: { cookies: [], origins: [] } });
  const buyerBContext = await browser.newContext({ storageState: { cookies: [], origins: [] } });
  try {
    const buyerA = await buyerAContext.newPage();
    const buyerB = await buyerBContext.newPage();

    // 1. Buyer A completes a one_time purchase of the published product at P1.
    const p1 = wanted.price;
    const quoteA = await openPublishedCheckout(buyerA, 'buyer-a-m1@example.test');
    if (config.purchase.taxBasis !== 'tax_exclusive') await expect(buyerA.locator('input[name="promoCode"]')).toBeEditable();
    const t1 = quoteA.expectedTotal.amountMinor;
    await expectSummaryTotal(buyerA, t1);
    await buyerA.locator('input[name="termsAccepted"]').check();
    const createAResponse = buyerA.waitForResponse(res => res.url().endsWith('/api/actions/checkout.create'));
    await buyerA.locator('[data-openlup-action="place_order"]').click();
    const responseA = await createAResponse;
    const createdA = await responseA.json();
    expect(createdA.ok).toBe(true);
    const orderAId = createdA.value.orderRef as string;
    expect(createdA.value.total).toEqual({ amountMinor: t1, currency });
    await settle(buyerA);

    const orderABeforeReprice = await readPersistedOrder(orderAId);
    expect(orderABeforeReprice.status).toBe('paid');
    expect(orderABeforeReprice.totalMinor).toBe(t1);
    expect(orderABeforeReprice.items).toEqual([{ sku: wanted.sku, quantity: 1, unitMinor: p1, lineMinor: p1 }]);

    // 2. Buyer B opens checkout at P1 (and verifies cold reload of /checkout with a published SKU) before admin reprices.
    const quoteBInitial = await openPublishedCheckout(buyerB, 'buyer-b-m1@example.test');
    expect(quoteBInitial.expectedTotal.amountMinor).toBe(t1);
    if (owned) await buyerB.reload();
    else expect((await firstAnswer(buyerB, () => buyerB.reload(), asksQuote)).ok).toBe(true);
    expect((await reviewDetails(buyerB, 'buyer-b-m1@example.test')).expectedTotal.amountMinor).toBe(t1);
    await expectSummaryTotal(buyerB, t1);
    const consentB = buyerB.locator('input[name="termsAccepted"]');
    const submitB = buyerB.locator('[data-openlup-action="place_order"]');
    await consentB.check();

    // 3. Admin reprices the published product from P1 to P2 via the catalog price setup handler.
    const p2 = p1 + 500;
    await withOwner(owner, async db => {
      await db.query('SET LOCAL ROLE authenticated');
      await db.query("SELECT set_config('request.jwt.claims',$1,true)", [JSON.stringify({ sub: adminActorId, role: 'authenticated' })]);
      const repriced = await createCatalogPriceSetupHandler({
        store: createPostgresCatalogPriceSetupStore(db),
        authorizeOperator: async () => ({ actorId: adminActorId }),
      }).apply({
        schemaVersion: 1,
        commandKey: randomUUID(),
        variantId: wanted.variantId,
        priceListId: demoIdentifier(config, 'price-list', config.market.currency),
        mode: 'one_time',
        minQty: 1,
        amountKind: 'gross',
        unitPriceMinor: p2,
        expected: { entryId: wanted.priceEntryId, unitPriceMinor: p1 },
      }, undefined);
      expect(repriced.outcome).toBe('committed');
      if (repriced.outcome !== 'committed') throw new Error(JSON.stringify(repriced));
      expect(repriced.receipt.current.unitPriceMinor).toBe(p2);
    });

    // 4. Buyer B submits stale P1 quote -> refused with starter_quote_price_changed -> UI refreshes to P2 & clears consent.
    const ordersBeforeStale = (await owner.query<{ n: number }>('SELECT count(*)::int AS n FROM public.commerce_orders')).rows[0]!.n;
    const staleCreate = buyerB.waitForResponse(res => res.url().endsWith('/api/actions/checkout.create'));
    const refreshedQuote = buyerB.waitForResponse(res => isCheckoutReview(res) && res.request().postDataJSON()?.email === 'buyer-b-m1@example.test');
    await submitB.click();
    const staleRes = await staleCreate;
    expect(staleRes.status()).toBe(409);
    expect(await staleRes.json()).toEqual({ ok: false, code: 'starter_quote_price_changed' });
    expect((await owner.query<{ n: number }>('SELECT count(*)::int AS n FROM public.commerce_orders')).rows[0]!.n).toBe(ordersBeforeStale);

    const refreshed = await (await refreshedQuote).json();
    expect(refreshed.ok).toBe(true);
    const t2 = refreshed.value.expectedTotal.amountMinor as number;
    expect(t2).not.toBe(t1);
    expect(refreshed.value.lines[0].unitMinor).toBe(p2);
    await expectSummaryTotal(buyerB, t2);
    await expect(consentB).not.toBeChecked();

    // Clicking placeOrder before re-accepting terms prompts refresh and sends no checkout.create.
    if (owned) await expect(submitB).toBeDisabled();
    else {
      await submitB.click();
      await expect(buyerB.getByText(quoteCopy[locale].refresh)).toBeVisible();
    }

    // 5. Buyer B reconfirms at P2 and completes payment.
    await consentB.check();
    const createBResponse = buyerB.waitForResponse(res => res.url().endsWith('/api/actions/checkout.create'));
    await submitB.click();
    const createdB = await (await createBResponse).json();
    expect(createdB.ok).toBe(true);
    const orderBId = createdB.value.orderRef as string;
    expect(orderBId).not.toBe(orderAId);
    expect(createdB.value.total).toEqual({ amountMinor: t2, currency });
    await settle(buyerB);

    // 6. Verify Order B is persisted at P2 and Order A's persisted totals/history are 100% preserved at P1.
    const orderB = await readPersistedOrder(orderBId);
    expect(orderB.status).toBe('paid');
    expect(orderB.totalMinor).toBe(t2);
    expect(orderB.items).toEqual([{ sku: wanted.sku, quantity: 1, unitMinor: p2, lineMinor: p2 }]);

    const orderAAfterReprice = await readPersistedOrder(orderAId);
    expect(orderAAfterReprice).toEqual(orderABeforeReprice);

    // Remove the effective one-time price on this disposable clone. A new
    // checkout must refuse while a replay still recovers A's historical order.
    const visitor = await browser.newPage();
    try {
      await openPublishedCheckout(visitor, 'buyer-c-m1@example.test');
      await visitor.locator('input[name="termsAccepted"]').check();
      const withdrawn = await owner.query(`UPDATE public.price_entries SET active=false, valid_to=statement_timestamp()
        WHERE variant_id=$1 AND mode='one_time' AND active`, [wanted.variantId]);
      expect(withdrawn.rowCount).toBe(1);
      const refused = visitor.waitForResponse(res => res.url().endsWith('/api/actions/checkout.create'));
      await visitor.locator('[data-openlup-action="place_order"]').click();
      expect((await (await refused).json()).ok).toBe(false);

      await visitor.goto(base + routes.cart[locale]);
      await expect(visitor.locator(`input[name="${wanted.sku}"]`)).toHaveValue('1');
      await expect(visitor.locator('[data-openlup-action="proceed_to_checkout"]')).toHaveCount(0);
      await visitor.getByRole('button', { name: owned ? 'Remove' : copy[locale].remove, exact: true }).click();
      await expect(visitor.getByRole('spinbutton')).toHaveCount(0);

      const original = responseA.request(), headers = original.headers();
      const replay = await buyerA.request.post(original.url(), { data: original.postDataJSON(), headers: {
        Origin: base, 'X-Starter-Request': '1', 'Idempotency-Key': headers['idempotency-key']!,
        ...(headers[checkoutScopeHeader] ? { [checkoutScopeHeader]: headers[checkoutScopeHeader] } : {}),
      } });
      const recovered = await replay.json();
      expect(recovered.ok).toBe(true);
      expect(recovered.replayed).toBe(true);
      expect(recovered.value.orderRef).toBe(orderAId);
      expect(recovered.value.total).toEqual({ amountMinor: t1, currency });
      expect(await readPersistedOrder(orderAId)).toEqual(orderABeforeReprice);
      expect((await owner.query<{ n: number }>('SELECT count(*)::int AS n FROM public.commerce_orders')).rows[0]!.n).toBe(ordersBeforeStale + 1);
    } finally { await visitor.close(); }
  } finally {
    await buyerAContext.close();
    await buyerBContext.close();
    await owner.end();
  }
});

test(prefix + 'the cart and the checkout say what is left, and a buyer whose own order holds the last unit is not told that it is sold out', async ({ browser }, testInfo) => {
  test.setTimeout(90_000);
  test.skip(testInfo.project.name !== Object.keys(configurations)[0], 'The stock of a new buyer is configuration-independent');
  const config = configurations[fixture.id]!, base = fixture.baseURL, locale = config.market.defaultLocale;
  const owner = new pg.Pool({ connectionString: fixture.ownerUrl });
  const oneLeft = shortageText(1, 1, locale), soldOut = shortageText(0, 1, locale);
  // No other journey orders this product, so no earlier order holds a unit.
  const count = async (quantity: number) => {
    const at = new Date().toISOString(), { providerRef, staleAfter } = config.purchase.stock;
    await createPostgresFulfillmentStockSyncPort(owner, { sourceKey: `starter-demo:${config.id}`, readLocalInventoryStock: async () => [] })
      .recordProviderStockCurrent({ requestKey: randomUUID(), inventoryClass: 'sellable', lastSyncedAt: at, staleAfter,
        snapshot: { providerRef, collectedAt: at, sourceRevision: null, revisionSource: 'collection', quantityKind: 'snapshot', skuRef: first.sku,
          totalQuantity: quantity, forSaleQuantity: quantity, reservedOrUnavailableQuantity: 0, syncRunId: randomUUID() } });
  };
  const orders = async (email: string) => (await owner.query<{ n: number }>(`SELECT count(*)::int AS n FROM public.commerce_orders o
    JOIN public.clients c ON c.id=o.client_id WHERE c.email=$1`, [email])).rows[0]!.n;
  const cart = async (page: Page, quantity: number) => {
    await page.goto(`${base}${routes.cart[locale]}?mode=one_time&line=${encodeURIComponent(`${first.sku}:${quantity}`)}`);
    await expect(cartVariant(page, first.title + ' · ' + first.sku)).toBeVisible();
  };
  const place = (page: Page) => page.locator('[data-openlup-action="place_order"]');
  async function checkout(page: Page, email: string) {
    await page.goto(base + routes.checkout[locale]);
    const reviewed = page.waitForResponse(response => asksQuote(response.request()) && response.request().postDataJSON()?.email === email
      && Boolean(response.request().postDataJSON()?.postalCode));
    for (const [name, value] of Object.entries({ email, firstName: 'Example', lastName: 'Buyer', phone: '+48500100200',
      line1: '12 Main Street', city: 'Example City', postalCode: '00-001' })) await page.locator(`input[name="${name}"]`).fill(value);
    await page.keyboard.press('Tab');
    expect((await (await reviewed).json()).ok).toBe(true);
    await page.locator('input[name="termsAccepted"]').check();
  }
  const contexts: BrowserContext[] = [];
  const visit = async () => {
    contexts.push(await browser.newContext({ storageState: { cookies: [], origins: [] } }));
    return contexts.at(-1)!.newPage();
  };
  try {
    const visitor = await visit(), main = visitor.locator('main'), refused = 'short-' + randomUUID() + '@example.test';
    await count(1);
    await cart(visitor, 2);
    await expect(main).toContainText(oneLeft);
    await checkout(visitor, refused);
    await expect(main).toContainText(oneLeft);
    // The page states the fact and leaves the decision to the host.
    const answered = visitor.waitForResponse(response => response.url().endsWith('/api/actions/checkout.create'));
    await place(visitor).click();
    expect(await (await answered).json()).toMatchObject({ ok: false, code: 'quantity_invalid' });
    await expect(main).toContainText(oneLeft);
    expect(await orders(refused)).toBe(0);
    await count(0);
    const late = await visit();
    await cart(late, 1);
    await expect(late.locator('main')).toContainText(soldOut);
    await checkout(late, 'late-' + randomUUID() + '@example.test');
    await expect(late.locator('main')).toContainText(soldOut);

    // The buyer takes the last unit and loses the answer.
    const page = await visit(), own = page.locator('main'), email = 'holder-' + randomUUID() + '@example.test';
    await count(1);
    await cart(page, 1);
    await checkout(page, email);
    await stubFirst(page, '**/api/actions/checkout.create', async route => { await route.fetch(); await route.abort(); });
    const lost = page.waitForEvent('requestfailed', request => request.url().endsWith('/api/actions/checkout.create'));
    await place(page).click();
    await lost;
    await expect(place(page)).toBeEnabled();
    await expect(own).not.toContainText(soldOut);
    await place(page).click();
    await expect(own.locator(`a[href="${routes.completion[locale]}"]`).first()).toBeVisible();
    expect(await orders(email)).toBe(1);
    // The unpaid order holds the unit. The host says so, and only the page of another visitor calls it sold out.
    expect(await firstAnswer(page, () => cart(page, 1), asksQuote)).toMatchObject({ ok: true, value: { stock: [{ sku: first.sku, wanted: 1, available: 0 }] } });
    await page.waitForLoadState('networkidle');
    await expect(own).toContainText(first.title);
    await expect(own).not.toContainText(soldOut);
    const next = await visit();
    await cart(next, 1);
    await expect(next.locator('main')).toContainText(soldOut);
  } finally { for (const context of contexts) await context.close(); await owner.end(); }
});

test('a disconnected mounted reader fails the same published selection', async ({ page, request }) => {
  const port = await loopbackPort();
  const baseURL = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, ['--experimental-strip-types', '--input-type=module', '-', '--configuration',
    fixture.id, '--port', String(port), '--listen', '127.0.0.1'], { stdio: ['pipe', 'ignore', 'ignore'] });
  child.stdin.end(`
    import pg from 'pg';
    import { createApplication } from './host/server.ts';
    import { composeCatalogueStorefront } from './host/catalogue-storefront.ts';
    import { pendingBindings } from './host/bindings.ts';
    import { createPostgresRoleFreeTransactionLane } from '@openlup/platform/data';
    const connectionString = 'postgres://127.0.0.1:1/unreachable_fixture';
    const pool = new pg.Pool({ connectionString, connectionTimeoutMillis: 1000 });
    const mounted = composeCatalogueStorefront(createPostgresRoleFreeTransactionLane({connectionString},{pool}));
    const bindings = pendingBindings();
    bindings.actions['storefront.catalogue'] = mounted.action;
    bindings.resolveCatalogue = mounted.resolveCatalogue;
    const server = createApplication(bindings).listen(${port}, '127.0.0.1');
    process.on('SIGTERM', async () => { server.close(); await pool.end(); });
  `);
  try {
    await expect.poll(async () => (await request.get(baseURL + '/api/config').catch(() => null))?.status()).toBe(200);
    const status = await (await action(request, baseURL, 'application.status', {})).json();
    expect(status.value.bindings).toContainEqual(expect.objectContaining({ operation: 'storefront.catalogue', bound: true }));
    const response = await action(request, baseURL, 'storefront.catalogue', {});
    expect(response.status()).toBe(503);
    const body = await response.json();
    assert.throws(() => assertSelection(body, wanted));
    const locale = configurations[fixture.id]!.market.defaultLocale;
    await page.goto(baseURL + productPath(slug, locale) + '?sku=' + encodeURIComponent(wanted.sku));
    if (owned) {
      // The owned product page translates the host refusal and removes the purchase controls.
      await expect(page.getByRole('alert')).toHaveText(/\S/u);
      await expect(page.getByRole('spinbutton')).toHaveCount(0);
    } else await expect(page.getByText(body.code, { exact: true })).toBeVisible();
    await expect(page.getByText(wanted.title + ' · ' + wanted.sku, { exact: true })).toHaveCount(0);
  } finally { await stopHost(child); }
});
