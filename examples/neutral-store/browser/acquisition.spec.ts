import { stubFirst } from './route-stub.ts';
import { quoteCopy } from '../owned/quote-copy.ts';
import { market } from '../owned/market.config.ts';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { pathToFileURL } from 'node:url';
import { buildCatalogReleaseDraftV3, catalogInternalGtin, type CatalogDraftPayloadV4 } from '@openlup/platform/catalog';
import { createPostgresCommerceOmsPort } from '@openlup/platform/commerce/server/postgres';
import { createPostgresBillingInvoiceStore, runNativeInvoiceIssueJob } from '@openlup/platform/invoicing';
import { createCapturedPostgresInvoiceProvider } from '@openlup/platform/invoicing/postgres';
import { runCheckoutRecovery } from '../host/paid-mail.ts';
import { cp, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { relative, resolve, sep } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { env } from 'node:process';
import pg from 'pg';
import * as subscriptions from '@openlup/platform/subscriptions';
import { createPostgresFulfillmentShipmentSpinePort, createPostgresFulfillmentStockSyncPort } from '@openlup/platform/fulfillment';
import { createPostgresRenewalReservationPort } from '@openlup/platform/inventory';
import { createDirectOperatorInvitationStore, createDirectOperatorIdentityDirectory, createPostgresAccountLinkStore, createPostgresOperatorIdentityStore } from '@openlup/platform/identity';
import { createPostgresNotificationRecipientsPort } from '@openlup/platform/communications';
import { configurations } from '../owned/store.config.ts';
import { catalogDraftRegistry } from '../owned/catalogue.ts';
import { buildDemoSeed } from '../owned/demo-seed.ts';
import type { Locale } from '../shared/config.ts';
import { createPrivateCapture } from '../host/private-capture.ts';
import { formatCurrencyMinor } from '@openlup/platform/market-packs';
import { runScheduledCare, runScheduledRenewal } from '../host/scheduled-renewal.ts';
import { test, expect, type BrowserContext, type Page, type Locator } from '@playwright/test';
import { storefrontAnchor } from '@openlup/platform/storefront';
import { createPageHandle } from '@openlup/platform/storefront/testing';
import { copy } from '../owned/copy.ts';
import { buyerCopy } from '../client/buyer-view.ts';
import { isPolish, productPath, routes } from '../shared/routes.ts';
import { readClientUnit } from '../client-unit.mjs';
import { clientBuildHeader } from '../host/client-builds.ts';
import { checkoutScopeHeader } from '../shared/api.ts';
import { purchaseRecordKey } from '../client/purchase.ts';
import { sandboxRecoveryPolicy } from '../owned/acquisition-policy.ts';
import { checkoutStateCopy, paymentConfirmingCopy } from '../shared/limits.ts';
import { publicationWire } from '../shared/operator-catalogue-operation-schemas.ts';
import { isOperationValue, type TypedOperation } from '../shared/operation-types.ts';
import { fillBuyer } from './buyer.ts';

test('a discounted first-subscription purchase settled through the sandbox', async ({ page }) => {
  await page.goto(routes.builder[market.defaultLocale]);
  await page.getByRole('spinbutton').first().fill('1');
  await page.getByLabel(copy[market.defaultLocale].purchaseMode, { exact: true }).selectOption('subscription');
  await page.getByRole('button', { name: copy[market.defaultLocale].addBox, exact: true }).click();
  await expect(page.locator('[data-first-order-discount]')).toHaveText(/first subscription only|pierwszej subskrypcji/);
  await page.getByRole('button', { name: copy[market.defaultLocale].checkout, exact: true }).click();
  await fillBuyer(page);
  await page.getByLabel(copy[market.defaultLocale].email, { exact: true }).fill(`acquisition-${crypto.randomUUID()}@example.test`);
  await page.getByLabel(copy[market.defaultLocale].email, { exact: true }).blur();
  await expect(page.locator('main')).toContainText(`${quoteCopy[market.defaultLocale].second}:`);
  await expect(page.locator('.summary')).toBeVisible();
  await expect(page.locator('[data-first-order-discount]')).toHaveText(/first subscription only|pierwszej subskrypcji/);
  const consent = page.locator('input[name="termsAccepted"]');
  await expect(consent).not.toBeChecked();
  await consent.check();
  const created = page.waitForResponse(response => response.url().endsWith('/api/actions/checkout.create'));
  await page.getByRole('button', { name: copy[market.defaultLocale].placeOrder, exact: true }).click();
  const result = await (await created).json();
  expect(result.ok).toBe(true);
  await page.locator('main').getByRole('link', { name: copy[market.defaultLocale].completion, exact: true }).click();
  await page.getByRole('button', { name: copy[market.defaultLocale].simulatePaid, exact: true }).click();
  await expect(page.locator('main')).toContainText(checkoutStateCopy.paid[market.defaultLocale]);
});

test('quote and checkout refuse callers without acquisition capability by name', async ({ page }) => {
  await page.goto(routes.builder[market.defaultLocale]);
  const { config } = await (await page.request.get('/api/config')).json();
  const payload = { locale: market.defaultLocale,configuration: config.id,country: config.market.country,
    termsAccepted: true,termsRevision: config.legal.revision,email: 'capability@example.test',
    firstName: 'Example',lastName: 'Buyer',phone: '00000',line1: '1 Example Lane',city: 'Example',postalCode: '00000',
    cart: { schemaVersion: 1,configuration: config.id,mode: 'subscription',cadenceDays: config.offer.defaultCadenceDays,
      lines: [{ sku: config.offer.products[0].sku,quantity: config.offer.minUnits }] } };
  for (const operation of ['offer.validate','checkout.create']) {
    const response = await page.request.post(`/api/actions/${operation}`, { data: payload,headers: {
      Origin: new URL(page.url()).origin,'X-Starter-Request': '1','Idempotency-Key': crypto.randomUUID(),
    } });
    expect(await response.json()).toEqual({ ok: false,code: 'acquisition_terms_capability_required' });
  }
});

test.describe('database subscription care', () => {
interface LegacyCancel { email: string; subscriptionRef: string; input: Record<string, unknown>; key: string; receipt: object; snapshot: object }
interface Material { id: string; baseURL: string; ownerUrl: string; runtimeUrl: string; state: string;
  upgrade?: { customized: boolean }; legacy?: Record<Locale, LegacyCancel> }
interface Purchase { orderRef: string; email: string; subscriptionId: string; clientId: string; nextCycleAt: string; cadenceDays: number }
let material: Material, owner: pg.Pool, runtime: pg.Pool;
let recoveryPurchase: Purchase | undefined, secondRecoveryPurchase: Purchase | undefined;
let recoveryCookies: Awaited<ReturnType<BrowserContext['cookies']>> | undefined;
test.beforeAll(async ({ baseURL }, info) => {
  const entries: Material[] = JSON.parse(await readFile('.context/care-browser/fixtures.json', 'utf8'));
  const found = entries.find(row => row.id === info.project.name);
  if (!found || found.baseURL !== baseURL) throw new Error('starter_care_browser_fixture_required');
  material = found; owner = new pg.Pool({ connectionString: found.ownerUrl }); runtime = new pg.Pool({ connectionString: found.runtimeUrl });
});
test.afterAll(async () => { await owner?.end(); await runtime?.end(); });
function post(page: Page, operation: string, data: Record<string, unknown>, key: string = randomUUID(), baseURL = material.baseURL) {
  return page.request.post(`${baseURL}/api/actions/${operation}`, { data,
    headers: { Origin: baseURL, 'X-Starter-Request': '1', 'Idempotency-Key': key } });
}
async function call(page: Page, operation: string, data: Record<string, unknown>, key: string = randomUUID()) {
  return (await post(page, operation, data, key)).json();
}
async function careRefused(page: Page, operation: string, input: Record<string, unknown>, status: number, code: string, baseURL?: string) {
  const response = await post(page, operation, input, undefined, baseURL);
  expect(response.status()).toBe(status);
  expect(await response.json()).toMatchObject({ ok: false, code });
}
test('starter renewal CLI separates disabled, busy and idle before settling one due renewal', async ({ page }) => {
  const subject = await purchase(page, undefined, true);
  const readStates = async () => (await runtime.query(
    'SELECT state FROM public.subscription_renewal_operations WHERE subscription_id=$1', [subject.subscriptionId],
  )).rows.map(row => row.state);
  // Hosted Chromium sees the installed application read-only. Reconfigure an
  // independent copy while retaining the same installed package bytes.
  const source = process.cwd();
  const application = await mkdtemp(resolve(tmpdir(), 'openlup-renewal-cli-'));
  const excluded = new Set(['node_modules', '.context', '.git', 'dist', 'artifacts']);
  async function runCli(diagnostics: boolean) {
    if (!material.runtimeUrl) throw new Error('starter_care_browser_fixture_required');
    const database = new URL(material.runtimeUrl), password = decodeURIComponent(database.password);
    database.password = '';
    const child = spawn(process.execPath, ['lifecycle.mjs', 'renewal', '--configuration', material.id,
      '--database-url', database.href, ...(diagnostics ? ['--diagnostics'] : [])], {
      cwd: application, env: { PGPASSWORD: password }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    const closed = once(child, 'close');
    let body = '';
    child.stdout.on('data', chunk => body += String(chunk));
    child.stderr.resume();
    const [exit] = await closed;
    expect(exit).toBe(0);
    let result;
    try { result = JSON.parse(body); }
    catch { throw new Error('starter_renewal_cli_invalid_output'); }
    return { kind: result.kind, code: result.code, hasPaidMail: result.paidMail !== null && result.paidMail !== undefined,
      diagnostics: result.diagnostics && { state: result.diagnostics.state, updated: result.diagnostics.updated } };
  }
  try {
    await cp(source, application, { recursive: true, filter: path => !excluded.has(relative(source, path).split(sep)[0]!) });
    await symlink(resolve(source, 'node_modules'), resolve(application, 'node_modules'), 'dir');
    expect(await runCli(false)).toMatchObject({ kind: 'refused', code: 'disabled', hasPaidMail: true });
    expect(await runCli(true)).toMatchObject({ diagnostics: { state: 'disabled' } });
    expect(await readStates()).toEqual([]);

    const configFile = resolve(application, 'owned/renewal.config.ts');
    const original = await readFile(configFile, 'utf8');
    const optedIn = original.replace('enabled: false, retryBackoffHours', 'enabled: true, retryBackoffHours')
      .replace("initial: 'declined', retry: 'succeeded'", "initial: 'succeeded', retry: 'succeeded'");
    expect(optedIn).not.toEqual(original);
    await writeFile(configFile, optedIn);
    const lease = await owner.connect();
    try {
      await lease.query('SELECT pg_advisory_lock(hashtextextended($1,0))',
        [`subscription-renewal:${configurations[material.id]!.renewal.population}`]);
      expect(await runCli(true)).toMatchObject({ diagnostics: { state: 'busy' } });
      expect(await readStates()).toEqual([]);
    } finally { lease.release(true); }

    expect(await runCli(true)).toMatchObject({ diagnostics: { state: 'idle' } });
    // Real checkout created the cycle; adjust only its due time in this disposable database.
    await owner.query("UPDATE public.subscriptions SET next_cycle_at=now()+interval '2 seconds' WHERE id=$1", [subject.subscriptionId]);
    await expect.poll(async () => (await runtime.query(
      'SELECT next_cycle_at<=now() AS due FROM public.subscriptions WHERE id=$1', [subject.subscriptionId],
    )).rows[0].due).toBe(true);
    expect(await runCli(true)).toMatchObject({ diagnostics: { state: 'completed', updated: 1 } });
    expect(await readStates()).toEqual(['succeeded']);
    expect((await state(subject)).next_cycle_at.getTime()).toBeGreaterThan(Date.now());
    await runCli(false);
    expect(await readStates()).toEqual(['succeeded']);
  } finally { await rm(application, { recursive: true, force: true }); }
});

async function fillFirstProduct(panel: Locator, slug: string, sku: string, gtin: string, logisticsRef: string) {
  await panel.getByRole('button', { name: /New product|Nowy produkt/u }).click();
  // A managed upgrade can retain the original store-owned type without a size axis.
  const declaration = catalogDraftRegistry.resolve({ key: 'starter:item', version: 1 });
  if (!declaration) throw new Error('starter_catalogue_declaration_missing');
  if (!declaration.dimensions.some(dimension => dimension.key === 'size')) {
    await expect(panel).toContainText('starter_catalogue_declaration_required');
    await expect(panel.locator('[name=sku]')).toHaveCount(0);
    return null;
  }
  await expect(panel.locator('[name=sku]')).toHaveValue('');
  await accessible(panel);
  const draftId = await panel.locator('[name=openDraft]').inputValue();
  for (const [name, value] of Object.entries({ slug, sku, issuer: 'starter:example',
    gtin, grams: '130', net: '100', mediaRef: '/media/dawn.svg', logisticsRef }))
    await panel.locator('[name=' + name + ']').fill(value);
  for (const language of market.locales) {
    await panel.locator('[name=name-' + language + ']').fill('Product ' + language);
    await panel.locator('[name=variant-' + language + ']').fill('Variant ' + language);
  }
  await panel.locator('[name=size]').selectOption('small');
  await panel.locator('[name=unit]').selectOption('openlup:g');
  await expect(panel.locator('[name=taxClass]')).toContainText(configurations[material.id]!.purchase.tax.category);
  await panel.locator('[name=taxClass]').selectOption('default');
  return draftId;
}

test('edits a first product draft without exposing it for sale', async ({ page, browser }) => {
  const operation = 'operator.catalogDrafts', locale = market.defaultLocale, config = configurations[material.id]!;
  const slug = 'merchant-' + randomUUID(), sku = slug.toUpperCase(), gtin = '5901234123457';
  await portalOperator(page, locale);
  const panel = page.locator('#product-draft');
  const save = (target: Locator) => target.getByRole('button', { name: /Save product draft|Zapisz szkic produktu/u }).click();
  const draftId = await fillFirstProduct(panel, slug, config.offer.products[0]!.sku, gtin, 'warehouse:example');
  if (!draftId) return;
  const read = () => call(page, operation, { action: 'get', draftId });
  await save(panel);
  await expect(panel).toContainText('duplicate_sku_code');
  await panel.locator('[name=sku]').fill('SKU 1');
  await save(panel);
  await expect(panel).toContainText(/SKU.*without spaces|SKU.*bez spacji/u);
  await expect(panel).not.toContainText(/Find the product|Przed ponowną próbą znajdź produkt/u);
  expect(await read()).toMatchObject({ ok: true, value: { record: null } });
  await panel.locator('[name=sku]').fill(sku);
  await panel.locator('[name=mediaRef]').fill('/media/missing-file.svg');
  await save(panel);
  await expect(panel).toContainText('starter_catalogue_media_invalid');
  expect(await read()).toMatchObject({ ok: true, value: { record: null } });
  await panel.locator('[name=mediaRef]').fill('/media/dawn.svg');
  await save(panel);
  await expect(panel).toContainText(/Revision 1|Wersja 1/u);
  const first = (await read()).value.record;
  expect(first).toMatchObject({ revision: 1, status: 'open', payload: { schemaVersion: 4, product: { slug, taxClass: null },
    skus: [{ code: sku, attributes: { size: 'small' }, grossMass: { unscaled: '130' }, logisticsRef: 'warehouse:example' }],
    publication: { evidence: { media: [{ mediaRef: '/media/dawn.svg', revisionDigest: expect.stringMatching(/^[a-f0-9]{64}$/u) }] } } } });
  const fresh = await browser.newContext({ baseURL: material.baseURL, viewport: { width: 390, height: 844 } });
  try {
    const other = await fresh.newPage(), alternate = market.locales.at(-1)!;
    await other.goto(productPath(slug, alternate) + '?sku=' + sku);
    await expect(other.locator('main h1')).toHaveText(copy[alternate].notFound);
    expect((await call(other, 'storefront.catalogue', {})).value.products.map((item: { sku: string }) => item.sku)).not.toContain(sku);
    const cart = { schemaVersion: 1, configuration: config.id, mode: 'one_time', cadenceDays: null, lines: [{ sku, quantity: 1 }] };
    expect(await call(other, 'offer.validate', { cart })).toMatchObject({ ok: false, code: 'unknown_sku' });
    expect(await call(other, 'checkout.create', { cart, locale, configuration: config.id, country: config.market.country,
      termsAccepted: true, termsRevision: config.legal.revision, firstName: 'Example', lastName: 'Buyer', phone: '000000000',
      email: 'draft@example.test', line1: '1 Example Lane', city: 'Example City', postalCode: '00000',
      expectedTotal: { amountMinor: 3900, currency: config.market.currency } })).toMatchObject({ ok: false, code: 'unknown_sku' });
    await portalOperator(other, alternate);
    const reopened = other.locator('#product-draft');
    await reopened.locator('[name=productSearch]').fill('Product ' + alternate);
    await reopened.getByRole('button', { name: /Find drafts|Znajdź szkice/u }).click();
    await reopened.getByRole('button').filter({ hasText: slug }).click();
    for (const language of market.locales) {
      await expect(reopened.locator('[name=name-' + language + ']')).toHaveValue('Product ' + language);
      await expect(reopened.locator('[name=variant-' + language + ']')).toHaveValue('Variant ' + language);
    }
    await other.reload();
    await reopened.getByRole('button', { name: /Reopen last draft|Otwórz ostatni szkic/u }).click();
    await reopened.locator('[name=grams]').fill('150');
    await save(reopened);
    await expect(reopened).toContainText(/Revision 2|Wersja 2/u);
    await panel.locator('[name=grams]').fill('125');
    await save(panel);
    await expect(panel).toContainText('catalog_revision_conflict');
    const corrected = (await read()).value.record;
    expect(corrected).toMatchObject({ revision: 2, payload: { skus: [{
      grossMass: { unscaled: '150' }, netContent: { unscaled: '100', unit: 'openlup:g' },
      identifiers: [{ value: gtin, issuer: 'starter:example' }],
    }] } });
    await reopened.getByRole('button', { name: /Preview saved revision|Podgląd zapisanej wersji/u }).click();
    await expect(reopened).toContainText('staged');
    const prepare = { action: 'prepare', draftId, expectedRevision: 2 };
    const prepared = await call(page, operation, prepare);
    expect(prepared).toMatchObject({ ok: true, value: { preparation: { structural: { outcome: 'staged', issues: [] } } } });
    const { candidateRef, candidateDigest, expectedHead } = prepared.value;
    const publish = { action: 'publish', productId: first.productId, candidateRef, candidateDigest, expectedHead, changes: [] };
    await portalOperator(page, locale, 'distributor');
    expect(await call(page, operation, prepare)).toMatchObject({ ok: false, code: 'operator_required' });
    expect(await call(page, 'operator.catalogPublication', publish)).toMatchObject({ ok: false, code: 'operator_required' });
    await expect(page.getByTestId('operator-otp-auth')).toBeVisible();
    await expect(panel).toHaveCount(0);
    await reopened.getByRole('button', { name: copy[alternate].catalogDraftAbandon, exact: true }).click();
    await expect(reopened).toContainText(/Draft abandoned|Szkic porzucony/u);
    expect((await call(other, operation, { action: 'get', draftId })).value.record)
      .toMatchObject({ status: 'abandoned', revision: 3, payload: corrected.payload });
  } finally { await fresh.close(); }
});

test('releases, prices and activates a saved SKU from the operator panel', async ({ page, browser }) => {
  const operation = 'operator.catalogPublication', locale = market.defaultLocale, config = configurations[material.id]!;
  const slug = 'sale-' + randomUUID(), sku = slug.toUpperCase(), price = 2400;
  const stock = createPostgresFulfillmentStockSyncPort(owner, {
    sourceKey: 'starter-demo:' + config.id, readLocalInventoryStock: async () => [],
  });
  const syncStock = async (quantity: number, skuRef = sku) => {
    const { providerRef, staleAfter } = config.purchase.stock, collectedAt = new Date().toISOString();
    expect(await stock.recordProviderStockCurrent({ requestKey: randomUUID(), inventoryClass: 'sellable',
      lastSyncedAt: collectedAt, staleAfter, snapshot: { providerRef, collectedAt, syncRunId: randomUUID(),
        revisionSource: 'collection', sourceRevision: null, quantityKind: 'snapshot', skuRef,
        totalQuantity: quantity, forSaleQuantity: quantity, reservedOrUnavailableQuantity: 0 },
    })).toMatchObject({ readBack: true, replayed: false });
    return collectedAt;
  };
  const button = (panel: Locator, name: RegExp) => panel.getByRole('button', { name });
  const save = /Save product draft|Zapisz szkic produktu/u, open = /Reopen last draft|Otwórz ostatni szkic/u;
  const inspect = /Check publication|Sprawdź publikację/u, approve = /Approve saved revision|Zatwierdź zapisaną wersję/u;
  const release = /Release without sale|Opublikuj bez sprzedaży/u, activate = /Save activation draft|Zapisz szkic aktywacji/u;
  const activateSale = /Activate sale|Włącz sprzedaż/u, path = '**/api/actions/' + operation;
  const quote = (code = sku) => call(page, 'offer.validate', { cart: { schemaVersion: 1, configuration: config.id,
    mode: 'one_time', cadenceDays: null, lines: [{ sku: code, quantity: 1 }] } });
  await portalOperator(page, locale);
  const first = page.locator('#product-draft');
  const draftId = await fillFirstProduct(first, slug, sku, catalogInternalGtin(468), sku);
  if (!draftId) return;
  await button(first, save).click();
  await button(first, inspect).click();
  await expect(first.locator('fieldset').filter({ hasText: /Start selling|Rozpocznij sprzedaż/u })).toContainText(approve);
  await button(first, approve).click();
  await expect(button(first, release)).toBeVisible();

  const fresh = await browser.newContext({ baseURL: material.baseURL });
  try {
    const second = await fresh.newPage(), panel = second.locator('#product-draft');
    const actorId = await portalOperator(second, market.locales.at(-1)!);
    await panel.locator('[name=productSearch]').fill(sku);
    await button(panel, /Find drafts|Znajdź szkice/u).click();
    await panel.getByRole('button').filter({ hasText: sku }).click();
    await panel.locator('[name=grams]').fill('140');
    await button(panel, save).click();
    await expect(panel).toContainText(/Revision 2|Wersja 2/u);
    await button(first, release).click();
    await expect(first).toContainText('publication_draft_advanced');
    const { productId, payload } = (await call(second, 'operator.catalogDrafts', { action: 'get', draftId })).value.record;
    const variantId = payload.skus[0].id;
    const current = () => call(page, operation, { action: 'current', productId });
    expect(await current()).toMatchObject({ ok: true, value: { outcome: 'unpublished' } });

    await button(panel, inspect).click();
    await button(panel, approve).click();
    await expect(button(panel, release)).toBeVisible();
    // Discard the real server reply. The panel must read the receipt under the original key.
    let lostKey = '';
    await stubFirst(second, path, async route => {
      lostKey = route.request().headers()['idempotency-key']!;
      const issued = await route.fetch();
      await issued.dispose();
      await route.abort();
    });
    const recovered = second.waitForResponse(response => response.url().endsWith('/api/actions/' + operation)
      && response.request().postDataJSON().action === 'receipt');
    await button(panel, release).click();
    const receipt = await (await recovered).json();
    expect(lostKey).toBeTruthy();
    expect(receipt).toMatchObject({ ok: true, value: { outcome: 'found', receipt: { actorId, commandKey: lostKey,
      productId, head: { revision: 1 }, changes: [{ variantId, sku, state: 'draft' }] } } });
    await expect(panel).toContainText(/Record how many units you can sell|Zapisz liczbę sztuk do sprzedaży/u);
    expect(await quote()).toMatchObject({ ok: false, code: 'unknown_sku' });

    const observed = await syncStock(7);
    await button(first, open).click();
    await button(first, inspect).click();
    await expect(first).toContainText(observed);
    await first.locator('[name=unitPriceMinor]').fill(String(price));
    await expect(button(first, activate)).toHaveCount(0);
    await button(first, /Preview initial price|Sprawdź pierwszą cenę/u).click();
    await expect(first).toContainText(config.market.currency + ' · ' + price);
    expect(await quote()).toMatchObject({ ok: false, code: 'unknown_sku' });
    await syncStock(0);
    await button(first, /Confirm initial price|Zatwierdź pierwszą cenę/u).click();
    await expect(first).toContainText(/Record how many units you can sell|Zapisz liczbę sztuk do sprzedaży/u);
    await expect(first).toContainText(config.market.currency + ' · ' + price);
    await expect(button(first, activate)).toHaveCount(0);
    expect(await quote()).toMatchObject({ ok: false, code: 'unknown_sku' });

    const refreshed = await syncStock(7);
    await button(panel, /Refresh stock|Odśwież stan SKU/u).click();
    await expect(panel).toContainText(refreshed);
    await button(panel, activate).click();
    await expect(panel).toContainText(/Revision 3|Wersja 3/u);
    await button(panel, inspect).click();
    await button(panel, /Review activation|Sprawdź aktywację/u).click();
    await button(panel, approve).click();
    await expect(button(panel, activateSale)).toBeVisible();
    await button(panel, open).click();
    await button(panel, inspect).click();
    await button(panel, /Review activation|Sprawdź aktywację/u).click();
    await button(panel, approve).click();
    await expect(panel).toContainText(/approval already exists|Zgoda już istnieje/u);
    await expect(button(panel, activateSale)).toBeVisible();
    // Check both guards after approval, with the exact pending request and fresh command keys.
    await stubFirst(second, path, async route => {
      const command = route.request().postDataJSON();
      expect(command).toMatchObject({ action: 'publish', productId, expectedHead: receipt.value.receipt.head,
        price: { unitPriceMinor: price }, changes: [{ variantId, expectedRevision: 1, state: 'active' }] });
      expect(await call(second, operation, { ...command, changes: [], price: undefined }))
        .toMatchObject({ ok: false, code: 'starter_catalogue_review_required' });
      expect(await call(second, operation, { ...command, price: { ...command.price, entryId: randomUUID() } }))
        .toMatchObject({ ok: false, code: 'expected_state_mismatch' });
      // Commit a competing write only once PostgreSQL sees publication waiting on this candidate.
      const race = async (write: () => Promise<unknown>, code: string) => {
        const lease = await owner.connect();
        let pending: Promise<unknown>;
        try {
          await lease.query('SELECT pg_advisory_lock(hashtextextended($1,0))',
            ['catalog-publication-candidate:' + JSON.stringify(command.candidateRef)]);
          pending = call(second, operation, command);
          await expect.poll(async () => (await lease.query(`SELECT EXISTS (
            SELECT 1 FROM pg_locks WHERE locktype='advisory' AND NOT granted
              AND pg_backend_pid()=ANY(pg_blocking_pids(pid))) AS blocked`)).rows[0].blocked).toBe(true);
          await write();
        } finally { lease.release(true); }
        expect(await pending).toMatchObject({ ok: false, code });
        expect(await current()).toMatchObject({ ok: true, value: { head: receipt.value.receipt.head } });
      };
      await race(() => syncStock(0), 'operator_stock_unavailable');
      await syncStock(7);
      const reprice = async (amount: number) => {
        expect((await owner.query('UPDATE public.price_entries SET unit_price_minor=$2 WHERE id=$1',
          [command.price.entryId, amount])).rowCount).toBe(1);
      };
      try { await race(() => reprice(price + 100), 'expected_state_mismatch'); }
      finally { await reprice(price); }
      await route.continue();
    });
    const issued = second.waitForResponse(response => response.url().endsWith('/api/actions/' + operation)
      && response.request().postDataJSON().action === 'publish');
    await button(panel, activateSale).click();
    await expect(panel).toContainText(/Available for one-time purchase|Dostępny w sprzedaży jednorazowej/u);
    // Price guards first issuance. Replaying a committed native command recovers that exact receipt.
    const response = await issued, request = response.request(), command = request.postDataJSON();
    const key = request.headers()['idempotency-key']!;
    expect(await call(second, operation, { ...command, price: { ...command.price, entryId: randomUUID(), unitPriceMinor: price + 100 } }, key))
      .toEqual({ ok: true, replayed: true, value: { outcome: 'replayed', receipt: (await response.json()).value.receipt } });
    expect(await current()).toMatchObject({ ok: true, value: { head: { revision: 2 },
      observations: [{ sku, variantId, state: 'active' }] } });
    expect(await quote()).toMatchObject({ ok: true, value: { currency: config.market.currency, subtotalMinor: price,
      lines: [{ sku, quantity: 1, unitMinor: price, lineMinor: price }] } });
    const buyer = () => browser.newPage({ baseURL: material.baseURL });
    const large = sku + '-L', amount = 6500;
    const reservations: { id: string; orderId: string; sku: string; quantity: number; status: string }[] = [];
    const checkReservations = async () => {
      const observed = (await runtime.query(`SELECT r.id,r.purchase_order_id AS "orderId",r.status,l.sku,l.quantity
        FROM public.fulfillment_inventory_reservations r
        JOIN public.fulfillment_inventory_reservation_lines l ON l.reservation_id=r.id
        WHERE r.purchase_order_id=ANY($1::uuid[]) OR l.sku=ANY($2::text[]) ORDER BY r.id`,
      [reservations.map(row => row.orderId), [sku, large]])).rows;
      expect(observed).toEqual(reservations);
    };
    const recordPurchase = async (orderId: string, sku: string, quantity: number) => {
      const { rows } = await runtime.query('SELECT id FROM public.fulfillment_inventory_reservations WHERE purchase_order_id=$1', [orderId]);
      expect(rows).toHaveLength(1);
      reservations.push({ id: rows[0].id, orderId, sku, quantity, status: 'committed' });
      reservations.sort((a, b) => a.id.localeCompare(b.id));
      await checkReservations();
    };
    const firstPaid = await buyReleasedSku(page, await buyer(), slug, sku, price, recordPurchase);
    test.setTimeout(150_000);
    const saved = async (revision: number) => {
      await expect(panel).toContainText(new RegExp('(Revision|Wersja) ' + revision + '(?![0-9])'));
      await button(panel, inspect).click();
    };
    const issue = async (action: RegExp) => {
      await expect(panel).toContainText(approve);
      await button(panel, approve).click();
      await button(panel, action).click();
    };
    const available = /Available for one-time purchase|Dostępny w sprzedaży jednorazowej/u;
    const draft = (action: string, input = {}) => call(second, 'operator.catalogDrafts', { action, draftId, ...input });
    const checkLastActive = async (expectedRevision: number) => {
      await expect(panel).toContainText(/Keep one size active|Jeden rozmiar musi pozostać aktywny/u);
      await expect(button(panel, /Prepare withdrawal|Przygotuj wycofanie/u)).toHaveCount(0);
      expect(await draft('successor', { expectedRevision, change: { kind: 'withdraw', sku } }))
        .toMatchObject({ ok: false, code: 'catalog_lifecycle_last_active_child' });
      expect(await draft('get')).toMatchObject({ value: { record: { revision: expectedRevision } } });
    };
    await checkLastActive(3);
    const primary = (await draft('form')).value.saved.fields;
    const added = { sku: large, issuer: 'starter:example', gtin: catalogInternalGtin(469), logisticsRef: large };
    const variant = Object.fromEntries(market.locales.map(key => [key, 'Large 250 g']));
    expect(await draft('successor', { expectedRevision: 3, change: { kind: 'add',
      fields: { ...primary, ...added, variant, size: 'large', unit: 'starter:each', net: '1', grams: '100' } } }))
      .toMatchObject({ ok: false, code: 'catalog_publication_integral_grams_required' });
    await button(panel, /Add size|Dodaj rozmiar/u).click();
    for (const [name, value] of Object.entries({ ...added, variant: 'Large 250 g', grams: '249', net: '250' }))
      await panel.locator('[name=' + name + ']').fill(value);
    await panel.locator('[name=size]').selectOption('large');
    await expect(panel.locator('[name=unit] option[value="starter:each"]')).toHaveCount(0);
    await panel.locator('[name=unit]').selectOption('openlup:g');
    const saveSize = button(panel, /Save new size|Zapisz nowy rozmiar/u);
    await saveSize.click();
    await expect(panel).toContainText(/at least as large as the net weight|co najmniej równą masie netto/u);
    await panel.locator('[name=grams]').fill('2147483648');
    await panel.locator('[name=net]').fill('2147483648');
    await saveSize.click();
    await expect(panel).toContainText('catalog_publication_integral_grams_required');
    expect(await draft('get')).toMatchObject({ value: { record: { revision: 3 } } });
    expect((await quote()).ok).toBe(true);
    await panel.locator('[name=grams]').fill('270');
    await panel.locator('[name=net]').fill('250');
    const taken = config.offer.products[0]!.physical!.primaryUnitIdentifier!.value;
    const gtin = panel.locator('[name=gtin]');
    await gtin.fill(taken);
    for (const revision of [4, 5]) {
      await saveSize.click();
      await saved(revision);
      const conflict = panel.getByText(/gtin_conflict/iu);
      await expect(button(panel, approve).or(conflict).first()).toBeVisible();
      if (await button(panel, approve).isVisible()) await issue(release);
      await expect(conflict.first()).toBeVisible();
      expect((await quote()).ok).toBe(true);
      expect((await quote(large)).ok).toBe(false);
      if (revision === 4) {
        await button(panel, open).click();
        await button(panel, inspect).click();
      }
      await button(panel, /Correct new size|Popraw nowy rozmiar/u).click();
      await expect(panel.locator('[name=sku]')).toHaveValue(large);
      await expect(gtin).toHaveValue(taken);
      if (revision === 4) await panel.locator('[name=grams]').fill('271');
    }
    await gtin.fill(added.gtin);
    const savedSize = second.waitForResponse(response => response.url().endsWith('/api/actions/operator.catalogDrafts')
      && response.request().postDataJSON().action === 'revise');
    await saveSize.click();
    await saved(6);
    const staleCorrection = await draft('successor', { expectedRevision: 6, change: { kind: 'add',
      fields: { ...primary, ...added, variant, size: 'large', unit: 'openlup:g', net: '250', grams: '272' } } });
    expect(staleCorrection.ok, staleCorrection.code).toBe(true);
    const issuedSize = second.waitForResponse(response => response.url().endsWith('/api/actions/' + operation)
      && response.request().postDataJSON().action === 'publish');
    await issue(release);
    const publication = await issuedSize;
    const publishedSize = (await publication.json()).value.receipt;
    // A new host without publication credentials can still recover the original draft receipt.
    await withFreshHost(async baseURL => {
      await careRefused(second, operation, { action: 'current', productId }, 409, 'host_binding_required', baseURL);
      const original = await savedSize, revise = original.request();
      const retry = await post(second, 'operator.catalogDrafts', revise.postDataJSON(), revise.headers()['idempotency-key']!, baseURL);
      expect(await retry.json()).toMatchObject({ ok: true, replayed: true,
        value: { outcome: 'replayed', record: (await original.json()).value.record } });
    });
    expect(await draft('revise', { expectedRevision: 6, payload: staleCorrection.value }))
      .toMatchObject({ ok: false, code: 'catalog_revision_conflict' });
    expect(await draft('get')).toMatchObject({ value: { record: { revision: 6 } } });
    const samePreview = publication.request().postDataJSON();
    expect(samePreview.expectedHead.revision).toBe(2);
    expect((await call(page, operation, samePreview)).ok).toBe(false);
    expect(await current()).toMatchObject({ ok: true, value: { head: publishedSize.head } });
    await expect(panel.locator('[name=unitPriceMinor]')).toBeVisible();
    expect((await quote()).ok).toBe(true);
    expect((await quote(large)).ok).toBe(false);
    // The operator records the first units of this size on the page, as a store without a warehouse does.
    await expect(panel).toContainText(/each parcel handover and each paid renewal lowers|Każde przekazanie paczki i każde opłacone odnowienie/u);
    await panel.locator('[name=quantity]').fill('7');
    await button(panel, /Record stock|Zapisz stan/u).click();
    await expect(panel.locator('[name=quantity]')).toHaveCount(0);
    await panel.locator('[name=unitPriceMinor]').fill(String(amount));
    await button(panel, /Preview initial price|Sprawdź pierwszą cenę/u).click();
    await button(panel, /Confirm initial price|Zatwierdź pierwszą cenę/u).click();
    await button(panel, activate).click();
    await saved(7);
    await button(panel, /Review activation|Sprawdź aktywację/u).click();
    await issue(activateSale);
    await expect(panel).toContainText(available);
    await button(panel, /Change price|Zmień cenę/u).filter({ hasText: large }).click();
    const single = panel.locator('[data-price-review]');
    await single.locator('[name=unitPriceMinor]').fill('6900');
    await button(single, /Preview price change|Sprawdź zmianę ceny/u).click();
    await expect(button(single, /Confirm price change|Zatwierdź zmianę ceny/u)).toBeVisible();
    await expect(single).toContainText(/New one-time purchases only|Tylko nowe zakupy jednorazowe/u);
    await expect(single).not.toContainText(/56 (days|dni)/u);
    await button(single, /Back to sizes|Wróć do rozmiarów/u).click();
    const largePaid = await buyReleasedSku(page, await buyer(), slug, large, amount, recordPurchase);
    const select = (name: RegExp) => button(panel, name).filter({ hasText: large });
    const mapping = panel.locator('label').filter({ hasText: large }).locator('[name=mapping]');
    await mapping.fill(large + '-CORRECTED');
    await select(/Save mapping|Zapisz powiązanie/u).click();
    await saved(8);
    await issue(/Publish mapping|Opublikuj powiązanie/u);
    await expect(mapping).toHaveValue(large + '-CORRECTED');
    await select(/Prepare correction|Przygotuj korektę/u).click();
    await saved(9);
    await issue(/Publish correction|Opublikuj korektę/u);
    await expect(mapping).toHaveValue(large);
    const stale = await buyer();
    try {
      const url = (lang: Locale) => productPath(slug, lang) + '?sku=' + encodeURIComponent(large);
      for (const lang of market.locales) for (const width of [320, 1280]) {
        await stale.setViewportSize({ width, height: 900 });
        await stale.goto(url(lang));
        await stale.reload();
        await expect(stale.locator('.product-detail')).toContainText(large);
      }
      await stale.locator('.product-detail button').click();
      await stale.goto(routes.cart[locale]);
      await expect(stale.locator('main')).toContainText(large);
      await select(/Prepare withdrawal|Przygotuj wycofanie/u).click();
      await saved(10);
      await expect(panel).toContainText(approve);
      await expect(panel).not.toContainText(/verified at approval|weryfikacja podczas zatwierdzenia/u);
      await issue(/Withdraw this size|Wycofaj ten rozmiar/u);
      const restore = select(/Prepare restoration|Przygotuj przywrócenie/u);
      await expect(restore).toBeVisible();
      await checkLastActive(10);
      await checkReservations();
      expect((await quote(large)).ok).toBe(false);
      expect((await quote()).ok).toBe(true);
      await stale.reload();
      await expect(stale.locator('main')).toContainText(large);
      await expect(stale.locator('[data-openlup-action="proceed_to_checkout"]:enabled')).toHaveCount(0);
      await stale.goto(url(locale));
      await expect(stale.locator('.product-detail')).toHaveCount(0);
      await expect(stale.locator('main a[href="' + routes.support[locale] + '"]').first()).toBeVisible();
      await restore.click();
      await saved(11);
      await button(panel, /Review activation|Sprawdź aktywację/u).click();
      await issue(/Restore this size|Przywróć ten rozmiar/u);
      await expect(panel).toContainText(available);
      expect(await quote(large)).toMatchObject({ ok: true, value: { subtotalMinor: amount } });
      expect(await call(second, operation, { action: 'receipt', productId, commandKey: publishedSize.commandKey }))
        .toMatchObject({ ok: true, value: { outcome: 'found', receipt: publishedSize } });
      await firstPaid();
      await largePaid();
      await checkReservations();

      // Recurring admission is independent of one-time eligibility and requires a fresh quote.
      await syncStock(60, large);
      const email = randomUUID() + '@example.test';
      await createAccount(email);
      const data = { email, locale, configuration: config.id, acquisitionCapability: 'subscription-acquisition.v1',
        country: config.market.country, termsAccepted: true, termsRevision: config.legal.revision,
        firstName: 'Example', lastName: 'Buyer', phone: '000000000', line1: '1 Example Lane', city: 'Example City',
        postalCode: '00000', cart: { schemaVersion: 1, configuration: config.id, mode: 'subscription',
          cadenceDays: config.offer.defaultCadenceDays, lines: [{ sku: large, quantity: 6 }] } };
      const recurringQuote = () => call(stale, 'offer.validate', data);
      expect((await recurringQuote()).ok).toBe(false);
      const enable = async (revision: number) => {
        await select(/Review subscription|Sprawdź subskrypcję/u).click();
        await saved(revision);
        await issue(/Allow new subscriptions|Włącz nowe subskrypcje/u);
        await expect(panel).toContainText(available);
      };
      // The first operator inspected a one-time size before the second enabled subscriptions.
      await button(first, open).click();
      await expect(first).toContainText(/Revision 11|Wersja 11/u);
      await button(first, inspect).click();
      const changePrice = button(first, /Change price|Zmień cenę/u).filter({ hasText: large });
      await expect(changePrice).toBeVisible();
      await enable(12);
      await changePrice.click();
      const earlier = first.locator('[data-price-review]');
      const previewEarlier = async () => {
        await earlier.locator('[name=unitPriceMinor]').fill('6900');
        await button(earlier, /Preview price change|Sprawdź zmianę ceny/u).click();
      };
      await previewEarlier();
      await expect(earlier).toContainText(/Derived recurring price|Wyliczona cena subskrypcyjna/u);
      expect((await call(stale, 'offer.validate', { ...data, cart: { ...data.cart, cadenceDays: 33 } })).ok).toBe(false);
      const initial = await recurringQuote();
      expect(initial.ok, initial.code).toBe(true);
      expectOperationValue('offer.validate', initial);
      expect(initial.value.renewalNotice.renderedDisclosure).toBeTruthy();
      const checkout = (review: typeof initial) => call(stale, 'checkout.create', { ...data, ...review.value.renewalNotice,
        quoteAcceptance: review.value.quoteAcceptance, expectedTotal: review.value.expectedTotal });
      await select(/Review removal|Sprawdź wyłączenie/u).click();
      await saved(13);
      await issue(/Stop new subscriptions|Wyłącz nowe subskrypcje/u);
      // Wait for the second tab's publication and verify removal before trying the stale price.
      await expect(panel).toContainText(available);
      expect((await recurringQuote()).ok).toBe(false);
      await button(earlier, /Confirm price change|Zatwierdź zmianę ceny/u).click();
      await expect(earlier).toContainText('expected_state_mismatch');
      await button(earlier, /Review again|Sprawdź ponownie/u).click();
      await previewEarlier();
      await expect(earlier).toContainText(/New one-time purchases only|Tylko nowe zakupy jednorazowe/u);
      expect(await quote(large)).toMatchObject({ ok: true, value: { subtotalMinor: amount } });
      await enable(14);
      expect(await checkout(initial)).toMatchObject({ ok: false, code: 'starter_quote_refresh_required' });
      const freshQuote = await recurringQuote();
      expect(freshQuote.ok, freshQuote.code).toBe(true);
      const purchased = await checkout(freshQuote);
      expect(purchased.ok, purchased.code).toBe(true);
      expect(await call(stale, 'payment.simulate', { orderRef: purchased.value.orderRef, token: purchased.value.token,
        outcome: 'captured' })).toMatchObject({ ok: true, value: { status: 'paid' } });
      await recordPurchase(purchased.value.orderRef, large, 6);
      const activated = await runtime.query(`SELECT s.id,s.next_cycle_at,s.cadence_days FROM public.subscriptions s
        JOIN public.subscription_activations a ON a.subscription_id=s.id AND a.state='active' WHERE a.order_id=$1`,
      [purchased.value.orderRef]);
      expect(activated.rows).toMatchObject([{ cadence_days: config.offer.defaultCadenceDays }]);
      await signIn(stale, email, locale);
      const subscriptionId = activated.rows[0].id;
      const catalogue = await call(stale, 'subscription.catalog', { subscriptionRef: subscriptionId, mode: 'classic' });
      expect(catalogue.ok, catalogue.code).toBe(true);
      const candidate = catalogue.value.candidates.find((item: { sku: string }) => item.sku === large);
      expect(candidate).toBeDefined();
      const request = { subscriptionId, expectedTemplateVersion: 1, planDays: config.offer.defaultCadenceDays,
        base: [{ variantId: candidate.variantId, qty: 7 }], addons: [] };
      const preview = await call(stale, 'subscription.preview', { request });
      expect(preview.ok, preview.code).toBe(true);
      expect(preview.value.preview.canApply).toBe(true);
    } finally { await stale.close(); }
    const retained = async () => (await owner.query(`SELECT s.id,s.next_cycle_at,s.cadence_days,s.template_version,
        l.quantity,l.unit_price_minor,t.next_cycle_number,f.unit_amount_minor
      FROM public.subscriptions s JOIN public.subscription_lines l ON l.subscription_id=s.id
      JOIN public.subscription_renewal_terms t ON t.subscription_id=s.id
      JOIN public.subscription_renewal_term_lines f ON f.subscription_id=s.id
      JOIN public.catalog_skus sku ON sku.id=l.variant_id AND sku.sku=f.sku
      WHERE sku.sku=$1 ORDER BY s.id`, [large])).rows;
    const agreement = await retained();
    expect(agreement).toHaveLength(1);
    const changed = 6900;
    const pending = { locale, configuration: config.id, termsAccepted: true, termsRevision: config.legal.revision,
      country: config.market.country, email: randomUUID() + '@example.test', firstName: 'Example', lastName: 'Buyer',
      phone: '000000000', line1: '1 Example Lane', city: 'Example City', postalCode: '00000',
      cart: { schemaVersion: 1, configuration: config.id, mode: 'one_time', cadenceDays: null, lines: [{ sku: large, quantity: 1 }] } };
    const review = await call(page, 'offer.validate', pending);
    expect(review).toMatchObject({ ok: true, value: { subtotalMinor: amount } });
    // Keep this storefront document open while the other operator changes the price.
    await page.goto(routes.catalog[locale]);
    const listing = page.locator(`a[href="${productPath(slug, locale)}?sku=${encodeURIComponent(large)}"]`);
    const listedPrice = listing.locator('xpath=ancestor::article').locator('.price');
    const money = new Intl.NumberFormat(locale, { style: 'currency', currency: config.market.currency });
    await expect(listedPrice).toHaveText(money.format(amount / 100));
    const openedAt = () => page.evaluate(() => performance.timeOrigin), listOpenedAt = await openedAt();
    await listing.click();
    const detail = page.locator('.product-detail');
    const recurringPrice = detail.locator('[data-openlup-value="recurring_total"]');
    const owned = Boolean(readClientUnit());
    await expect(detail).toContainText(large);
    if (owned) await expect(recurringPrice).toHaveText(money.format(6170 / 100));
    // The owned client loads each product page from the host, with its current offers and stock. Every other link stays in the document.
    const documentStart = await openedAt();
    expect(documentStart === listOpenedAt).toBe(!owned);
    // An installed product has no draft, so only the price list reaches its price.
    const listed = second.locator('#prices'), installed = config.offer.products[0]!;
    await button(listed, /Show products|Pokaż produkty/u).click();
    await button(listed, /Change price|Zmień cenę/u).filter({ hasText: installed.sku }).click();
    const installedPrice = listed.locator(`[data-price-review="${installed.sku}"]`);
    await expect(installedPrice).toContainText(new RegExp(`(Current price|Obecna cena) ${installed.unitPrice.amountMinor}\\b`, 'u'));
    await installedPrice.locator('[name=unitPriceMinor]').fill(String(installed.unitPrice.amountMinor + 100));
    await button(installedPrice, /Preview price change|Sprawdź zmianę ceny/u).click();
    await expect(button(installedPrice, /Confirm price change|Zatwierdź zmianę ceny/u)).toBeVisible();
    await expect(installedPrice).toContainText(/New one-time purchases and new subscriptions|Nowe zakupy jednorazowe i nowe subskrypcje/u);
    await button(installedPrice, /Back to products|Wróć do produktów/u).click();
    await expect(button(listed, /Change price|Zmień cenę/u).filter({ hasText: installed.sku })).toBeVisible();
    await button(panel, /Change price|Zmień cenę/u).filter({ hasText: large }).click();
    const card = panel.locator('[data-price-review]');
    await expect(card).toContainText(buildDemoSeed(config).priceLists[0]!.name);
    await card.locator('[name=unitPriceMinor]').fill(String(changed));
    const proposal = second.waitForResponse(response => response.url().endsWith('/api/actions/' + operation)
      && response.request().postDataJSON().unitPriceMinor === changed);
    await button(card, /Preview price change|Sprawdź zmianę ceny/u).click();
    const proposed = await (await proposal).json();
    expect(proposed).toMatchObject({ ok: true, value: { impact: { included: 0,
      before: { base: amount, recurring: 6170 }, after: { base: changed, recurring: 6550 } } } });
    const confirm = button(card, /Confirm price change|Zatwierdź zmianę ceny/u);
    await expect(confirm).toBeVisible();
    await expect(card).toContainText(/New one-time purchases and new subscriptions|Nowe zakupy jednorazowe i nowe subskrypcje/u);
    const setup = proposed.value.priceSetup, original = setup.current;
    const reviewed = { action: 'price-apply', reviewed: true, priceListId: setup.priceListId, variantId: setup.variantId,
      policyRevisionId: setup.subscription.revisionId, unitPriceMinor: changed,
      expected: { entryId: original.entryId, unitPriceMinor: amount } };
    const reviewKey = proposed.value.impact.reviewKey;
    const priceState = async () => (await owner.query(`SELECT
      (SELECT jsonb_agg(to_jsonb(e) ORDER BY e.id) FROM public.price_entries e WHERE variant_id=ANY($1::uuid[])) AS entries,
      (SELECT count(*)::int FROM public.catalog_price_setup_receipts WHERE idempotency_key=$2) AS receipts`,
    [[variantId, setup.variantId], reviewKey])).rows[0];
    const before = await priceState();
    expect(before.receipts).toBe(0);
    const reject = async (input: typeof reviewed) => {
      expect(await call(second, operation, input, reviewKey)).toMatchObject({ ok: false, code: 'expected_state_mismatch' });
      expect(await priceState()).toEqual(before);
    };
    await reject({ ...reviewed, policyRevisionId: randomUUID() });
    await reject({ ...reviewed, variantId, expected: { entryId: command.price.entryId, unitPriceMinor: price } });
    const shiftAgreement = (micros: number) => owner.query(`UPDATE public.subscriptions
      SET next_cycle_at=next_cycle_at+$2*interval '1 microsecond' WHERE id=$1`, [agreement[0].id, micros]);
    await shiftAgreement(1);
    try { await reject(reviewed); } finally { await shiftAgreement(-1); }
    expect(await quote(large)).toMatchObject({ ok: true, value: { subtotalMinor: amount } });
    const control = config.offer.products[0]!;
    expect(await quote(control.sku)).toMatchObject({ ok: true, value: { subtotalMinor: control.unitPrice.amountMinor } });
    await stubFirst(second, path, async route => {
      const sent = route.request();
      expect(sent.headers()['idempotency-key']).toBe(proposed.value.impact.reviewKey);
      const lost = await route.fetch();
      const answer = await lost.json();
      expect(answer, answer.code).toMatchObject({ ok: true, value: { outcome: 'committed' } });
      await lost.dispose();
      await route.abort();
    });
    await confirm.click();
    const retry = button(card, /Retry confirmation|Ponów zatwierdzenie/u);
    await expect(retry).toBeVisible();
    await shiftAgreement(1);
    try {
      await retry.click();
      await expect(card).toContainText(/Price updated|Cena zmieniona/u);
    } finally { await shiftAgreement(-1); }
    await page.locator(`header a[href="${routes.catalog[locale]}"]`).click();
    await expect(listedPrice).toHaveText(money.format(changed / 100));
    expect(await openedAt()).toBe(documentStart);
    await page.goBack();
    await expect(detail.locator('.price')).toHaveText(money.format(changed / 100));
    if (owned) await expect(recurringPrice).toHaveText(money.format(6550 / 100));
    await page.goForward();
    await expect(listedPrice).toHaveText(money.format(changed / 100));
    await listing.click();
    await expect(detail).toContainText(large);
    await expect(detail.locator('.price')).toHaveText(money.format(changed / 100));
    if (owned) await expect(recurringPrice).toHaveText(money.format(6550 / 100));
    expect(await openedAt() === documentStart).toBe(!owned);
    expect(await call(page, 'checkout.create', { ...pending, quoteAcceptance: review.value.quoteAcceptance,
      expectedTotal: review.value.expectedTotal })).toMatchObject({ ok: false, code: 'starter_quote_price_changed' });
    expect(await quote(large)).toMatchObject({ ok: true, value: { subtotalMinor: changed } });
    expect(await quote()).toMatchObject({ ok: true, value: { subtotalMinor: price } });
    await firstPaid();
    await largePaid();
    await checkReservations();
    await buyReleasedSku(page, await buyer(), slug, large, changed, recordPurchase);
    expect(await retained()).toEqual(agreement);
    await largePaid();
    expect(await quote(control.sku)).toMatchObject({ ok: true, value: { subtotalMinor: control.unitPrice.amountMinor } });
    expect((await owner.query(`SELECT unit_price_minor FROM public.price_entries
      WHERE variant_id=$1 AND price_list_id=$2 AND mode='one_time' AND min_qty=1 ORDER BY valid_from`,
    [setup.variantId, setup.priceListId])).rows.map(row => row.unit_price_minor)).toEqual([amount, changed]);

  } finally { await fresh.close(); }
});

test('publishes and recovers an installed catalogue issue under human authority', async ({ page, browser }) => {
  const operation = 'operator.catalogPublication', drafts = 'operator.catalogDrafts', locale = market.defaultLocale;
  // The native draft grammar permits lowercase GUIDs with a non-RFC version nibble.
  const config = configurations[material.id]!, draftId = '11111111-1111-0111-8111-111111111111', missingListId = randomUUID();
  const priceListId = buildDemoSeed(config).priceLists[0]!.id;
  const principal = await portalOperator(page, locale);
  const email = (await owner.query('SELECT email FROM public.platform_human_principals WHERE principal_id=$1', [principal])).rows[0].email;
  const example = await call(page, drafts, { action: 'example' });
  expect(example.ok).toBe(true);
  const exampleProductId: string = example.value.product.id;
  const productId = exampleProductId.slice(0, 14) + '0' + exampleProductId.slice(15);
  const payload = JSON.parse(JSON.stringify(example.value).replaceAll(exampleProductId, productId));
  const sku = payload.skus[0], variantId = sku.id;
  const price = { schemaVersion: 1, commandKey: randomUUID(), priceListId, variantId,
    mode: 'one_time', minQty: 1, amountKind: 'gross', unitPriceMinor: 1733, expected: { entryId: null, unitPriceMinor: null } };
  sku.priceOperations = [{ ...price, priceListId: missingListId }];
  expect(await call(page, drafts, { action: 'create', draftId, expectedRevision: 0, payload }))
    .toMatchObject({ ok: true, value: { outcome: 'committed', record: { revision: 1 } } });
  const prepare = async (expectedRevision: number, head: unknown = null, operatorPage = page) => {
    const prepared = await call(operatorPage, drafts, { action: 'prepare', draftId, expectedRevision });
    expect(prepared).toMatchObject({ ok: true, value: { expectedHead: head, candidateRef: expect.any(String),
      candidateDigest: expect.stringMatching(/^[a-f0-9]{64}$/u), preparation: { postStateDigest: expect.stringMatching(/^[a-f0-9]{64}$/u) } } });
    if (expectedRevision === 1) expect(prepared.value.issues).toContainEqual({
      path: 'skus.0.priceOperations.0.priceListId', code: 'price_list_not_found',
    });
    const { candidateRef, candidateDigest, expectedHead, preparation } = prepared.value;
    const candidate = { productId, candidateRef, candidateDigest };
    expect(await call(operatorPage, operation, { action: 'approve', ...candidate, postStateDigest: preparation.postStateDigest }))
      .toMatchObject({ ok: true, value: { outcome: 'committed', receipt: { candidateDigest, postStateDigest: preparation.postStateDigest } } });
    return { action: 'publish', ...candidate, expectedHead, changes: [] };
  };
  const snapshot = async () => (await owner.query(`SELECT
    (SELECT count(*)::int FROM public.catalog_products WHERE id=$1) AS products,
    (SELECT count(*)::int FROM public.catalog_skus WHERE product_id=$1) AS skus,
    (SELECT count(*)::int FROM public.catalog_publications WHERE product_id=$1) AS issues,
    (SELECT count(*)::int FROM public.catalog_publication_heads WHERE product_id=$1) AS heads,
    (SELECT count(*)::int FROM public.catalog_publication_decisions WHERE product_id=$1) AS decisions,
    (SELECT count(*)::int FROM public.catalog_operator_receipts WHERE scope_id=$1) AS receipts,
    (SELECT count(*)::int FROM public.catalog_sku_revisions WHERE product_id=$1) AS revisions,
    (SELECT COALESCE(jsonb_agg(jsonb_build_array(price_list_id,unit_price_minor)), '[]') FROM public.price_entries WHERE variant_id=$2) AS prices,
    (SELECT count(*)::int FROM public.catalog_price_setup_receipts WHERE idempotency_key=ANY($3)) AS price_receipts,
    (SELECT COALESCE(jsonb_agg(idempotency_key), '[]') FROM public.outbox_events
      WHERE aggregate_id=$1 AND event_type='catalog.publication.committed') AS events`, [productId, variantId, [price.commandKey]])).rows[0];

  const invalid = await prepare(1), invalidKey = randomUUID(), before = await snapshot();
  const other = await browser.newContext();
  try {
    const unauthorised = await other.newPage();
    for (const signedIn of [false, true]) {
      if (signedIn) await portalOperator(unauthorised, locale, 'distributor');
      expect(await call(unauthorised, operation, invalid, invalidKey)).toEqual({ ok: false, code: 'operator_required' });
      expect(await call(unauthorised, operation, { action: 'receipt', productId, commandKey: invalidKey }))
        .toEqual({ ok: false, code: 'operator_required' });
      expect(await snapshot()).toEqual(before);
    }
  } finally { await other.close(); }
  const remedy = 'Select an installed, effective price list for the settlement region and currency, then prepare the draft again.';
  expect(await call(page, operation, invalid, invalidKey)).toMatchObject({ ok: false, code: 'price_list_not_found',
    path: 'skus.priceOperations.priceListId', subject: missingListId, message: remedy });
  expect(await snapshot()).toEqual(before);

  sku.priceOperations = [price];
  expect(await call(page, drafts, { action: 'revise', draftId, expectedRevision: 1, payload }))
    .toMatchObject({ ok: true, value: { outcome: 'committed', record: { revision: 2 } } });
  const publish = await prepare(2), commandKey = randomUUID();
  expect(publish.candidateDigest).not.toBe(invalid.candidateDigest);
  const lost = await page.request.post(`${material.baseURL}/api/actions/${operation}`, { data: publish,
    headers: { Origin: material.baseURL, 'X-Starter-Request': '1', 'Idempotency-Key': commandKey } });
  await lost.dispose();
  expect(await snapshot()).toMatchObject({ issues: 1, revisions: 1, price_receipts: 1 });

  // Age the consumed fixture challenge past its delivery cooldown before requesting another.
  await owner.query(`UPDATE public.operator_identity_challenges SET created_at=created_at-interval '2 minutes',
    expires_at=expires_at-interval '2 minutes', used_at=used_at-interval '2 minutes'
    WHERE principal_id=$1 AND used_at IS NOT NULL`, [principal]);
  const fresh = await browser.newContext();
  try {
    const recoveredPage = await fresh.newPage();
    await signIn(recoveredPage, email, locale, undefined, true);
    const recovered = await call(recoveredPage, operation, { action: 'receipt', productId, commandKey });
    expect(recovered).toMatchObject({ ok: true, value: { outcome: 'found', receipt: { schemaVersion: 2, productId, commandKey,
      head: { revision: 1 }, changes: [{ variantId, sku: sku.code, variantRevision: 1, state: 'draft' }] } } });
    const { receipt } = recovered.value;
    expect(await call(recoveredPage, operation, publish, commandKey)).toEqual({
      ok: true, replayed: true, value: { outcome: 'replayed', receipt },
    });
    const { head } = receipt;
    expect(await call(recoveredPage, operation, { action: 'current', productId }))
      .toMatchObject({ ok: true, value: { outcome: 'found', head } });
    expect(await call(recoveredPage, operation, { action: 'exact', head, cursor: null }))
      .toMatchObject({ ok: true, value: { outcome: 'page', schemaVersion: 2, head, product: { id: productId },
        items: [{ reference: { skuId: variantId, revision: 1 }, facts: { code: sku.code } }], nextCursor: null } });
    expect(await call(recoveredPage, operation, { action: 'history', productId }))
      .toMatchObject({ ok: true, value: { outcome: 'page', receipts: [{ head, commandKey }], nextCursor: null } });
    expect(await snapshot()).toEqual({ products: 1, skus: 1, issues: 1, heads: 1, decisions: 2, receipts: 3,
      revisions: 1, prices: [[priceListId, price.unitPriceMinor]], price_receipts: 1, events: [head.publicationId] });
    expect(await call(recoveredPage, 'offer.validate', { cart: { schemaVersion: 1, configuration: material.id,
      mode: 'one_time', cadenceDays: null, lines: [{ sku: sku.code, quantity: 1 }] } }))
      .toMatchObject({ ok: false, code: 'unknown_sku', issues: [{ code: 'product_not_sold', subject: sku.code }] });

    await owner.query("UPDATE public.catalog_products SET name='Unpublished drift' WHERE id=$1", [productId]);
    expect(await call(recoveredPage, operation, { action: 'current', productId }))
      .toMatchObject({ ok: false, code: 'publication_changed' });
    delete sku.priceOperations;
    const { sharedContent } = payload.product;
    sharedContent.catalogAction = 'revise';
    payload.publication = { kind: 'compensation', evidence: {},
      operations: [{ op: 'set_product_presentation', productSlug: payload.product.slug, presentation: sharedContent.presentation }] };
    expect(await call(recoveredPage, drafts, { action: 'revise', draftId, expectedRevision: 2, payload }))
      .toMatchObject({ ok: true, value: { outcome: 'committed', record: { revision: 3 } } });
    expect(await call(recoveredPage, operation, await prepare(3, head, recoveredPage)))
      .toMatchObject({ ok: true, value: { outcome: 'committed', receipt: { previousHead: head, head: { revision: 2 }, changes: [] } } });
    expect(await call(recoveredPage, operation, { action: 'current', productId }))
      .toMatchObject({ ok: true, value: { outcome: 'found', head: { revision: 2 } } });
  } finally { await fresh.close(); }
});

test('publishes and reads two governed sizes under human authority', async ({ page }) => {
  const drafts = 'operator.catalogDrafts', publication = 'operator.catalogPublication';
  const actorId = await portalOperator(page, market.defaultLocale), draftId = randomUUID(), commandKey = randomUUID();
  const example = await call(page, drafts, { action: 'example' });
  expect(example).toMatchObject({ ok: true, value: { schemaVersion: 3, product: { type: { key: 'starter:item' } } } });
  const type = example.value.product.type, title = 'Two sizes';
  const { release, activation } = buildCatalogReleaseDraftV3({ namespace: 'starter', type, slug: 'two-sizes', name: title, presentation: { title },
    skus: ['small', 'large'].map((size, index) => ({
      code: `STARTER-${size.toUpperCase()}`, title: size, primary: index === 0, attributes: { size },
      options: { size: { kind: 'choice', value: size } },
      netContent: { dimension: 'mass', unit: 'openlup:g', unscaled: index === 0 ? '100' : '200', scale: 0 },
      grossMass: { dimension: 'mass', unit: 'openlup:g', unscaled: index === 0 ? '120' : '220', scale: 0 },
      logisticsRef: 'fixture:logistics/' + size,
      identifiers: [{ scheme: 'gs1:gtin', issuer: 'starter:example', value: catalogInternalGtin(461 + index), packagingLevel: 'unit' }],
      sell: { oneTime: true, subscription: false },
    })),
  });
  const payload: CatalogDraftPayloadV4 = { ...release.payload, schemaVersion: 4 };
  payload.product.taxClass = null;
  payload.skus[1]!.taxClassOverride = null;
  const productId = payload.product.id, create = { action: 'create', draftId, expectedRevision: 0, payload };
  // Managed tests also run after upgrades that retain the store's original declaration.
  const declaration = catalogDraftRegistry.resolve({ key: 'starter:item', version: 1 });
  expect(declaration).toBeDefined();
  if (!declaration!.dimensions.some(dimension => dimension.key === 'size')) {
    expect(await call(page, drafts, create)).toMatchObject({ ok: false, code: 'catalog_draft_payload_invalid',
      issues: expect.arrayContaining([expect.objectContaining({ path: 'product.dimensions.size', code: 'dimension_not_installed' })]) });
    return;
  }
  const duplicate = structuredClone(payload);
  duplicate.skus[1]!.options = duplicate.skus[0]!.options;
  duplicate.skus[1]!.attributes = { size: 'small' };
  expect(await call(page, drafts, { ...create, payload: duplicate })).toMatchObject({ ok: false, code: 'catalog_draft_payload_invalid',
    issues: [{ path: 'skus.1.options', code: 'duplicate_option_combination' }] });

  const saved = await call(page, drafts, create, commandKey);
  expect(saved).toMatchObject({ ok: true, value: { outcome: 'committed', record: { actorId, commandKey, draftId, productId, revision: 1, payload } } });
  const { record } = saved.value;
  expect(await call(page, drafts, create, commandKey)).toEqual({ ok: true, replayed: true, value: { outcome: 'replayed', record } });
  expect(await call(page, drafts, { ...create, payload: duplicate }, commandKey)).toMatchObject({ ok: false, code: 'catalog_draft_command_key_reused' });
  expect(await call(page, drafts, { ...create, action: 'revise', expectedRevision: 2 })).toMatchObject({ ok: false, code: 'catalog_revision_conflict' });
  const listed = await call(page, drafts, {});
  expect(listed).toMatchObject({ ok: true, value: { outcome: 'listed' } });
  const { payload: stored, ...summary } = record;
  expect(stored).toEqual(payload);
  expect(listed.value.page.items).toContainEqual(summary);
  expect(await call(page, drafts, { action: 'get', draftId, revision: 1 })).toEqual({ ok: true, value: { outcome: 'found', record } });

  const digest = expect.stringMatching(/^[a-f0-9]{64}$/u);
  const prepared = await call(page, drafts, { action: 'prepare', draftId, expectedRevision: 1, expectedHead: null });
  expect(prepared).toMatchObject({ ok: true, value: { expectedHead: null, candidateDigest: digest, impact: { productId, priceOperationCount: 0 },
    preparation: { postStateDigest: digest, structural: { outcome: 'staged' } } } });
  const { candidateRef, candidateDigest, preparation } = prepared.value;
  const candidate = { productId, candidateRef, candidateDigest };
  expect(await call(page, publication, { action: 'approve', ...candidate, postStateDigest: preparation.postStateDigest }))
    .toMatchObject({ ok: true, value: { outcome: 'committed', receipt: { actorId, candidateDigest, postStateDigest: preparation.postStateDigest } } });
  const publish = { action: 'publish', ...candidate, expectedHead: null, changes: [] }, publishKey = randomUUID();
  const published = await call(page, publication, publish, publishKey);
  expect(published).toMatchObject({ ok: true, value: { outcome: 'committed', receipt: { schemaVersion: 3, actorId, productId,
    commandKey: publishKey, publicationDigest: digest, previousHead: null, head: { revision: 1, documentDigest: payload.product.documentRevision!.digest } } } });
  const { receipt } = published.value;
  expect(await call(page, publication, publish, publishKey)).toEqual({ ok: true, replayed: true, value: { outcome: 'replayed', receipt } });
  const exact = await call(page, publication, { action: 'exact', head: receipt.head, cursor: null });
  const source = { draftId, revision: 1, commandKey, fingerprint: record.fingerprint };
  const governed = { schemaVersion: 3, status: 'draft', lifecycleState: 'draft', source };
  const ordered = [...payload.skus].sort((a, b) => a.id.localeCompare(b.id));
  expect(exact).toMatchObject({ ok: true, value: { outcome: 'page', schemaVersion: 3, head: receipt.head, nextCursor: null,
    product: { ...governed, id: productId, type, axes: ['size'], definitionDigest: digest, taxClass: null },
    items: ordered.map(sku => ({ reference: { skuId: sku.id, revision: 1, digest }, facts: { ...governed, id: sku.id, productId,
      code: sku.code, options: sku.options, attributes: sku.attributes, optionDigest: digest, sellableStandalone: false,
      sellableInSubscription: false, memberships: [], ...(sku.taxClassOverride === null ? { taxClassOverride: null } : {}) } })),
  } });
  const [first, second] = exact.value.items;
  expect(first.facts.optionDigest).not.toBe(second.facts.optionDigest);
  const wire = publicationWire({ action: 'exact', head: receipt.head, cursor: null });
  expect(wire.safeParse(exact.value).success).toBe(true);
  for (const change of [{ optionDigest: 'broken' }, { lifecycleState: undefined }, { productId: randomUUID() }, { id: randomUUID() }]) {
    expect(wire.safeParse({ ...exact.value, items: [{ ...first, facts: { ...first.facts, ...change } }] }).success).toBe(false);
  }
  expect(ordered[0]!.taxClassOverride === null ? second.facts : first.facts).not.toHaveProperty('taxClassOverride');
  for (const sku of payload.skus) expect(await call(page, 'offer.validate', { cart: { schemaVersion: 1, configuration: material.id,
    mode: 'one_time', cadenceDays: null, lines: [{ sku: sku.code, quantity: 1 }] } })).toMatchObject({ ok: false, code: 'unknown_sku',
    issues: [{ code: 'product_not_sold', subject: sku.code }] });

  const abandon = { action: 'abandon', draftId, expectedRevision: 1 }, abandonKey = randomUUID();
  expect(await call(page, drafts, abandon, abandonKey)).toMatchObject({ ok: true, value: { record: { revision: 2, status: 'abandoned' } } });
  expect(await call(page, drafts, { action: 'resume', draftId, expectedRevision: 2 }))
    .toMatchObject({ ok: true, value: { record: { revision: 3, status: 'open' } } });
  expect(await call(page, drafts, abandon, abandonKey))
    .toMatchObject({ ok: true, replayed: true, value: { record: { revision: 2, status: 'abandoned' } } });

  // The full editor can supply logistics on activation and approve both sizes together.
  const target = await call(page, publication, { action: 'price-target' });
  expect(target.ok).toBe(true);
  for (const sku of payload.skus) expect(await call(page, publication, { action: 'price-apply', variantId: sku.id,
    priceListId: target.value.priceListId, policyRevisionId: target.value.policy.revisionId, unitPriceMinor: 2400 }))
    .toMatchObject({ ok: true, value: { outcome: 'committed' } });
  const active: CatalogDraftPayloadV4 = { ...activation.payload, schemaVersion: 4, publication: { ...activation.payload.publication,
    operations: activation.payload.publication.operations.map(operation =>
      operation.op === 'set_product_status' ? { op: 'set_product_lifecycle', productSlug: operation.productSlug, expectedState: 'draft', state: 'active', children: [] }
        : operation.op === 'set_sku_status' ? { op: 'set_sku_lifecycle', skuCode: operation.skuCode, expectedState: 'draft', state: 'active' } : operation),
  } };
  expect(await call(page, drafts, { action: 'revise', draftId, expectedRevision: 3, payload: active }))
    .toMatchObject({ ok: true, value: { record: { revision: 4 } } });
  const next = await call(page, drafts, { action: 'prepare', draftId, expectedRevision: 4, expectedHead: receipt.head });
  expect(next).toMatchObject({ ok: true, value: { preparation: { postStateDigest: digest } } });
  const subject = { productId, candidateRef: next.value.candidateRef, candidateDigest: next.value.candidateDigest };
  expect(await call(page, publication, { action: 'approve', ...subject, postStateDigest: next.value.preparation.postStateDigest }))
    .toMatchObject({ ok: true, value: { outcome: 'committed' } });
  expect(await call(page, publication, { action: 'publish', ...subject, expectedHead: receipt.head,
    changes: payload.skus.map(sku => ({ variantId: sku.id, expectedRevision: 1, state: 'active' })) }))
    .toMatchObject({ ok: true, value: { outcome: 'committed', receipt: { head: { revision: 2 },
      changes: ordered.map(sku => ({ variantId: sku.id, state: 'active' })) } } });

  // The installed seed has a live product but no publication predecessor.
  const seeded = buildDemoSeed(configurations[material.id]!).skus[0]!, seedDraft = randomUUID();
  const sourceDraft = example.value;
  const successor = JSON.parse(JSON.stringify(sourceDraft).replaceAll(sourceDraft.product.id, seeded.product_id)
    .replaceAll(sourceDraft.skus[0].id, randomUUID()).replaceAll('STARTER-EXAMPLE', 'STARTER-SEEDED'));
  expect(await call(page, drafts, { ...create, draftId: seedDraft, payload: successor })).toMatchObject({ ok: true });
  expect(await call(page, drafts, { action: 'prepare', draftId: seedDraft, expectedRevision: 1 }))
    .toMatchObject({ ok: false, code: 'catalog_publication_lineage_unknown' });
  expect(await call(page, 'offer.validate', { cart: { schemaVersion: 1, configuration: material.id,
    mode: 'one_time', cadenceDays: null, lines: [{ sku: seeded.sku, quantity: 1 }] } }))
    .toMatchObject({ ok: true, value: { subtotalMinor: configurations[material.id]!.offer.products[0]!.unitPrice.amountMinor } });
});

test('owned offer admission refuses forged fresh checkout requests without durable writes',async ({ page }) => {
  const config = configurations[material.id]!;
  const snapshot = async () => (await owner.query(`SELECT
    (SELECT count(*) FROM public.commerce_orders) AS orders,
    (SELECT count(*) FROM public.clients) AS clients,
    (SELECT count(*) FROM public.commerce_order_draft_receipts) AS receipts`)).rows[0];
  const before = await snapshot();
  const input = { locale: market.defaultLocale,configuration: config.id,country: config.market.country,
    termsAccepted: true,termsRevision: config.legal.revision,acquisitionCapability: 'subscription-acquisition.v1',
    email: 'forged-offer@example.test',firstName: 'Example',lastName: 'Buyer',phone: '00000',line1: '1 Example Lane',city: 'Example',postalCode: '00000' };
  for (const cart of [
    { schemaVersion: 1,configuration: config.id,mode: 'subscription',cadenceDays: 35,lines: [{ sku: config.offer.products[0]!.sku,quantity: 1 }] },
    { schemaVersion: 1,configuration: config.id,mode: 'subscription',cadenceDays: 28,lines: [{ sku: 'FORGED-SKU',quantity: 1 }] },
    { schemaVersion: 1,configuration: config.id,mode: 'subscription',cadenceDays: 28,lines: [{ sku: config.offer.products[0]!.sku,quantity: 13 }] },
  ]) for (const operation of ['offer.validate','checkout.create']) {
    expect((await call(page,operation,{ ...input,cart })).ok).toBe(false);
    expect(await snapshot()).toEqual(before);
  }
});
function expectOperationValue(operation: TypedOperation, answer: { ok: boolean; value?: unknown }) {
  expect(answer.ok, operation).toBe(true);
  expect(isOperationValue(operation, answer.value), operation).toBe(true);
}

async function createAccount(email: string): Promise<void> {
  const accounts = createPostgresAccountLinkStore({ connectionString: material.runtimeUrl });
  try { await accounts.createAccount({ email, principalId: randomUUID(), acquisitionSource: 'local-demonstration', lifecycleStage: 'customer' }); } finally { await accounts.close(); }
}

async function purchase(page: Page, existingEmail?: string, checkWire = false): Promise<Purchase> {
  const config = configurations[material.id]!;
  const email = existingEmail ?? `care-${randomUUID()}@example.test`;
  if (!existingEmail) await createAccount(email);
  const data = { email, locale: market.defaultLocale, configuration: config.id, acquisitionCapability: 'subscription-acquisition.v1', country: config.market.country,
    termsAccepted: true, termsRevision: config.legal.revision, firstName: 'Example', lastName: 'Buyer', phone: '000000000',
    line1: '1 Example Lane', city: 'Example City', postalCode: '00000',
    cart: { schemaVersion: 1, configuration: config.id, mode: 'subscription', cadenceDays: config.offer.defaultCadenceDays,
      lines: [{ sku: config.offer.products[0]!.sku, quantity: 1 }] } };
  const quote = await call(page, 'offer.validate', data); expect(quote.ok).toBe(true);
  const created = await call(page, 'checkout.create', { ...data, ...quote.value.renewalNotice, quoteAcceptance: quote.value?.quoteAcceptance, expectedTotal: quote.value?.expectedTotal });
  expect(created.ok).toBe(true);
  if (checkWire) {
    expectOperationValue('offer.validate', quote);
    expectOperationValue('checkout.create', created);
    const reference = { orderRef: created.value.orderRef, token: created.value.token };
    expectOperationValue('checkout.read', await call(page, 'checkout.read', reference));
    expectOperationValue('checkout.payment', await call(page, 'checkout.payment', { ...reference, action: 'inspect' }));
    expectOperationValue('checkout.recovery', await call(page, 'checkout.recovery', { token: reference.token, action: 'inspect' }));
  }
  const paid = await call(page, 'payment.simulate', { orderRef: created.value?.orderRef, token: created.value?.token, outcome: 'captured' });
  expect(paid.ok).toBe(true);
  const row = (await runtime.query(`SELECT s.id,s.client_id,s.next_cycle_at,s.cadence_days FROM public.subscriptions s
    JOIN public.subscription_activations a ON a.subscription_id=s.id WHERE a.order_id=$1::uuid`, [created.value.orderRef])).rows[0];
  if (!row) throw new Error('starter_care_browser_activation_required');
  return { orderRef: created.value.orderRef, email, subscriptionId: String(row.id), clientId: String(row.client_id), nextCycleAt: row.next_cycle_at.toISOString(), cadenceDays: Number(row.cadence_days) };
}
async function capturedIdentityTokens(email: string): Promise<string[]> {
  const path = resolve(material.state, '.context/captured-messages/identity.jsonl');
  const messages = (await readFile(path, 'utf8').catch(() => '')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
  return messages.filter(row => row.email === email && typeof row.token === 'string').map(row => row.token);
}

async function waitForIdentityToken(email: string, previous: readonly string[]): Promise<string> {
  let token: string | undefined;
  await expect.poll(async () => {
    token = (await capturedIdentityTokens(email)).findLast(candidate => !previous.includes(candidate));
    return !!token;
  }).toBe(true);
  if (!token) throw new Error('starter_care_browser_challenge_required');
  return token;
}

async function signIn(page: Page, email: string, locale: Locale, landing?: string, operator = false, baseURL = material.baseURL) {
  const previous = await capturedIdentityTokens(email);
  await page.goto(new URL(landing ?? routes.auth[locale], baseURL).href);
  if (landing) await page.locator('main').getByRole('link', { name: copy[locale].signIn, exact: true }).click();
  if (operator) {
    expect((await call(page, 'auth.operator', { email })).ok).toBe(true);
  } else {
    await page.getByLabel(copy[locale].email, { exact: true }).fill(email);
    await page.getByRole('button', { name: copy[locale].sendSignIn, exact: true }).click();
    await expect(page.locator('.action-result').first()).toContainText(scaffoldUnderTest() ? 'accepted' : buyerCopy.codeRequested[locale]);
  }
  const token = await waitForIdentityToken(email, previous);
  if (operator) { expect((await call(page, 'auth.operator', { token })).ok).toBe(true); return; }
  // Keep private bearer values out of Playwright fill arguments and diagnostics.
  await page.getByLabel(copy[locale].otp, { exact: true }).evaluate((control, value) => { (control as HTMLInputElement).value = value; }, token);
  await page.getByRole('button', { name: copy[locale].verifyOtp, exact: true }).click();
  await expect(page).toHaveURL(new RegExp(routes.account[locale]));
}

async function newCustomerSession(page: Page, email: string, locale: Locale) {
  await page.context().clearCookies();
  // Backdate only consumed fixture challenges so the wait before the next challenge has elapsed.
  await owner.query(`UPDATE public.customer_identity_challenges SET created_at=created_at-interval '2 minutes',
    expires_at=expires_at-interval '2 minutes', used_at=used_at-interval '2 minutes'
    WHERE client_id IN (SELECT id FROM public.clients WHERE email=$1) AND used_at IS NOT NULL`, [email]);
  await signIn(page, email, locale);
}

const scaffoldUnderTest = () => env.OPENLUP_TEST_SCAFFOLD_BROWSER === '1' && Boolean(readClientUnit());

async function reviewScaffoldCheckout(page: Page, mode: 'one_time' | 'subscription') {
  const declaration = JSON.parse(await readFile('owned/storefront-proof.json', 'utf8'));
  const cart = new URL(declaration.routes.selectionEntry[mode], material.baseURL);
  const locale = configurations[material.id]!.market.defaultLocale;
  const { action, attribute, field } = storefrontAnchor;
  const input = (name: string) => page.locator(`[${attribute.field}="${name}"]`);
  await page.goto(routes.checkout[locale] + cart.search);
  const observed = page.waitForResponse(response => response.url().endsWith('/api/actions/offer.validate')
    && response.request().postDataJSON().postalCode === '00-001');
  const email = `scaffold-${randomUUID()}@example.test`;
  for (const [name, value] of [
    [field.email, email], [field.first_name, 'Example'], [field.last_name, 'Buyer'],
    [field.phone, '555123456'], [field.address_line1, '12 Main Street'],
    [field.city, 'Example City'], [field.postal_code, '00-001'],
  ] as const) await input(name).fill(value);
  const response = await observed;
  const quote = await response.json();
  expect(quote.ok).toBe(true);
  await input(field.terms_accepted).check();
  const submit = page.locator(`[${attribute.action}="${action.place_order}"]`);
  await expect(submit).toBeEnabled();
  return { quote: quote.value, input: response.request().postDataJSON(), submit, consent: input(field.terms_accepted) };
}

test('scaffold sends the current acquisition quote token to native checkout', async ({ page }) => {
  test.skip(!scaffoldUnderTest(), 'Requires the scaffolded client.');
  const { quote, input, submit } = await reviewScaffoldCheckout(page, 'subscription');
  expect(typeof quote.quoteAcceptance).toBe('string');
  const disclosure = page.locator('[data-rosca-disclosure]');
  const { checkoutScope: _quoteOnly, ...buyer } = input;
  // The review carries no locale; the flow adds the page's locale to the create.
  const locale = configurations[material.id]!.market.defaultLocale;
  expect(await call(page, 'checkout.create', { ...buyer, locale, termsAccepted: true, expectedTotal: quote.expectedTotal,
    disclosureVersion: await disclosure.getAttribute('data-disclosure-version'),
    renderedDisclosure: await disclosure.locator('[data-rosca-disclosure-text]').textContent() }))
    .toMatchObject({ ok: false, code: 'starter_quote_refresh_required' });
  const create = page.waitForResponse(response => response.url().endsWith('/api/actions/checkout.create'));
  await submit.click();
  const response = await create;
  const sent = response.request().postDataJSON();
  expect(sent.quoteAcceptance === quote.quoteAcceptance, 'create carries the reviewed acceptance token').toBe(true);
  expect(sent).toMatchObject({ ...buyer, expectedTotal: quote.expectedTotal });
  expect((await response.json()).ok).toBe(true);
});

test('scaffold refuses native checkout after sign-in changes the buyer scope', async ({ page, context }) => {
  test.skip(!scaffoldUnderTest(), 'Requires the scaffolded client.');
  const { quote, submit, consent } = await reviewScaffoldCheckout(page, 'one_time');
  const email = `scaffold-account-${randomUUID()}@example.test`;
  await createAccount(email);
  const other = await context.newPage();
  await signIn(other, email, configurations[material.id]!.market.defaultLocale);
  const create = page.waitForResponse(response => response.url().endsWith('/api/actions/checkout.create'));
  await submit.click();
  const response = await create;
  expect(await response.json()).toMatchObject({ ok: false, code: 'starter_checkout_review_session_changed' });
  expect(response.request().headers()[checkoutScopeHeader] === quote.checkoutScope, 'create carries the reviewed buyer scope').toBe(true);
  await expect(consent).not.toBeChecked();
  await expect(submit).toBeDisabled();
});

test('scaffold opens the account-selected native order after a recovery link', async ({ page }) => {
  test.skip(!scaffoldUnderTest(), 'Requires the scaffolded client.');
  const locale = configurations[material.id]!.market.defaultLocale;
  const first = await pendingCheckout(page, locale);
  const second = await pendingCheckout(page, locale, 'one_time', first.email, 'Unit 2');
  const read = () => page.waitForResponse(response => response.url().endsWith('/api/actions/checkout.read'));
  const firstRead = read();
  await page.goto(routes.completion[locale] + '?' + new URLSearchParams({ token: first.token }));
  expect(await (await firstRead).json()).toMatchObject({ ok: true, value: { orderRef: first.orderRef } });
  await signIn(page, first.email, locale);
  const card = page.locator(`[data-order="${second.orderRef}"]`);
  const secondRead = read();
  await card.getByRole('button', { name: copy[locale].completeOrderPayment, exact: true }).click();
  await expect(page).toHaveURL(new URL(routes.completion[locale], material.baseURL).href);
  const response = await secondRead;
  expect(response.request().postDataJSON().orderRef).toBe(second.orderRef);
  expect(await response.json()).toMatchObject({ ok: true, value: { orderRef: second.orderRef } });
});

for (const client of ['managed', 'scaffold'] as const) {
  test(`${client} account handoff reaches completion with the just-issued credential while tab storage throws`, async ({ page }) => {
    test.skip(scaffoldUnderTest() !== (client === 'scaffold'), client === 'scaffold' ? 'Requires the scaffolded client.' : 'The managed client owns this handoff.');
    const locale = configurations[material.id]!.market.defaultLocale;
    const f = await pendingCheckout(page, locale);
    await signIn(page, f.email, locale);
    // Every later document of this page refuses tab storage: reading the property, and so every read and write, throws.
    // Each request the page sends records the address it was sent from.
    await page.addInitScript(() => {
      Object.defineProperty(window, 'sessionStorage', { configurable: true,
        get() { throw new DOMException('The tab refused storage.', 'SecurityError'); } });
      const sent: string[] = [];
      Object.defineProperty(window, '__handoffAddresses', { value: sent });
      const send = window.fetch.bind(window);
      window.fetch = (...args) => { sent.push(location.href); return send(...args); };
    });
    await page.reload();
    const requests: { url: string; body: string }[] = [];
    page.on('request', request => { requests.push({ url: request.url(), body: request.postData() ?? '' }); });
    // The page navigates as soon as the answer arrives, so the route keeps the issued token for the assertions.
    let token = '';
    await page.route('**/api/actions/checkout.recoveryStart', async route => {
      const upstream = await route.fetch(); const body = await upstream.json(); token = body.value?.token ?? '';
      await route.fulfill({ response: upstream, json: body });
    });
    const served = page.waitForResponse(response => new URL(response.url()).pathname === routes.completion[locale]);
    const inspected = page.waitForRequest(request => request.url().endsWith('/api/actions/checkout.recovery'));
    const card = page.locator(`[data-order="${f.orderRef}"]`);
    await card.getByRole('button', { name: copy[locale].completeOrderPayment, exact: true }).click();
    // The completion document is the build under test.
    expect((await served).headers()[clientBuildHeader]).toMatch(client === 'scaffold' ? /^owned:sha256:/u : /^managed:sha256:/u);
    await inspected;
    expect(typeof token === 'string' && token.length > 0).toBe(true);
    // The completion document reads with the credential the account control just issued.
    expect((await inspected).postDataJSON()).toEqual({ token, action: 'inspect' });
    if (client === 'scaffold') {
      await expect(page.locator('main [data-order-ref]')).toHaveAttribute('data-full-order-ref', f.orderRef);
      await expect(page.locator('main [data-order-ref]')).toHaveText(f.orderRef.slice(0, 8));
    } else {
      await expect(page.locator('main')).toContainText(f.orderRef);
    }
    // The handoff fragment left the address before anything else read it, and never travelled in a request.
    await expect(page).toHaveURL(new URL(routes.completion[locale], material.baseURL).href);
    expect(requests.filter(({ url }) => url.includes('purchase-handoff') || url.includes(token))).toEqual([]);
    expect((await page.evaluate(() => (window as unknown as { __handoffAddresses: string[] }).__handoffAddresses))
      .filter(address => address.includes('#'))).toEqual([]);
    // Only the payment-status actions carry the credential, in their bodies.
    const carriers = requests.filter(({ body }) => body.includes(token)).map(({ url }) => new URL(url).pathname);
    expect(carriers.length).toBeGreaterThan(0);
    expect(carriers.filter(path => !['/api/actions/checkout.recovery', '/api/actions/checkout.read', '/api/actions/checkout.payment']
      .includes(path))).toEqual([]);
  });
}

test('account contracts preserve the signed-in projection', async ({ page }) => {
  const { email, subscriptionId } = await purchase(page, undefined, true);
  const request = page.waitForResponse(response => response.url().endsWith('/api/actions/auth.request'));
  const verify = page.waitForResponse(response => response.url().endsWith('/api/actions/auth.verify'));
  await signIn(page, email, market.defaultLocale);
  expectOperationValue('auth.request', await (await request).json());
  expectOperationValue('auth.verify', await (await verify).json());
  const account = await call(page, 'account.read', {});
  expectOperationValue('account.read', account);
  expect(account.value.renewal.subscriptions).toEqual(expect.arrayContaining([expect.objectContaining({ subscriptionId, status: 'active' })]));
  expect(account.value.subscriptionEditors).toEqual(expect.arrayContaining([expect.objectContaining({ subscriptionId })]));
  expectOperationValue('account.orders', await call(page, 'account.orders', { orderRef: null }));
  expectOperationValue('account.read', await call(page, 'account.read', { saveOfferFor: subscriptionId }));
  await careRefused(page, 'account.read', { saveOfferFor: 'fixture-only-subscription' }, 400, 'starter_input_invalid');
  await careRefused(page, 'account.consent', { granted: true }, 409, 'host_binding_required');
  expectOperationValue('auth.signOut', await call(page, 'auth.signOut', {}));
  expect(await call(page, 'account.read', {})).toMatchObject({ ok: false, code: 'customer_session_required' });

  const callbackEmail = `care-${randomUUID()}@example.test`;
  await createAccount(callbackEmail);
  const previous = await capturedIdentityTokens(callbackEmail);
  expectOperationValue('auth.request', await call(page, 'auth.request', { email: callbackEmail }));
  const token = await waitForIdentityToken(callbackEmail, previous);
  expectOperationValue('auth.callback', await call(page, 'auth.callback', { token }));
});

const cardFor = (page: Page, f: Purchase) => page.locator(`[data-subscription="${f.subscriptionId}"]`);
async function state(f: Purchase) { return (await runtime.query('SELECT status,next_cycle_at FROM public.subscriptions WHERE id=$1::uuid', [f.subscriptionId])).rows[0]; }
async function resetCareFixture(page: Page, f: Purchase, baseURL = material.baseURL) {
  const live = await state(f);
  if (live.status !== 'active') {
    expect(['paused', 'cancelled']).toContain(live.status);
    const action = live.status === 'paused' ? 'resume' : 'reactivate';
    const response = await post(page, 'subscription.command', {
      subscriptionRef: f.subscriptionId, action, ...(action === 'reactivate' ? { confirmedChargeTiming: true } : {}),
    }, undefined, baseURL);
    expect(await response.json()).toMatchObject({ ok: true });
  }
  // Restore the purchased fixture's original schedule so another journey starts
  // with an open edit window, including after the near-term reactivation.
  if (live.status !== 'active' || live.next_cycle_at.toISOString() !== f.nextCycleAt) {
    await owner.query('UPDATE public.subscriptions SET next_cycle_at=$2 WHERE id=$1', [f.subscriptionId, f.nextCycleAt]);
  }
  await page.reload();
}
async function openRecoveryCard(page: Page, locale: Locale) {
  // Reuse the ownership witness's foreign purchase when selected. Each recovery
  // case gets a fresh page on the same authenticated customer session.
  const f = recoveryPurchase ??= await purchase(page);
  if (recoveryCookies) {
    await page.context().addCookies(recoveryCookies);
    await page.goto(routes.account[locale]);
  } else {
    await signIn(page, f.email, locale);
    recoveryCookies = await page.context().cookies(`${material.baseURL}/api/actions`);
    expect(recoveryCookies.length).toBeGreaterThan(0);
  }
  await resetCareFixture(page, f);
  return f;
}
async function open(page: Page, f: Purchase, locale: Locale, label: string) {
  const card = cardFor(page, f); await expect(card).toBeVisible();
  await card.getByRole('button', { name: label, exact: true }).click();
  const dialog = page.getByRole('dialog'); await expect(dialog).toBeVisible();
  await expect(dialog).toHaveAccessibleName(label);
  const controls = dialog.locator('input:visible, select:visible, textarea:visible');
  for (const control of await controls.all()) await expect(control).toHaveAccessibleName(/.+/);
  await expect(page.locator('html')).toHaveAttribute('lang', locale);
  return dialog;
}
async function confirm(dialog: Locator, label: string) { await dialog.getByRole('button', { name: label, exact: true }).click(); await expect(dialog).toHaveCount(0); }
async function pause(page: Page, f: Purchase, locale: Locale, preset?: string) {
  const dialog = await open(page, f, locale, copy[locale].carePause);
  await expect(dialog.getByLabel(copy[locale].careDuration)).toHaveValue('2_weeks');
  if (preset) await dialog.getByLabel(copy[locale].careDuration).selectOption(preset);
  await confirm(dialog, copy[locale].carePause);
  await expect(cardFor(page, f).locator('[data-care-state]')).toHaveAttribute('data-care-state', 'paused');
  await expect(cardFor(page, f)).not.toContainText(copy[locale].careNext);
}
async function cancel(page: Page, f: Purchase, locale: Locale) {
  const card = cardFor(page, f), control = card.getByRole('button', { name: copy[locale].cancelSubscription, exact: true });
  await control.click();
  if (await control.isVisible()) await control.click();
  await expect(card.locator('[data-care-state]')).toHaveAttribute('data-care-state', 'cancelled');
  await expect(card).not.toContainText(copy[locale].careNext);
}
async function runCare(locale: Locale, at?: string) {
  const config = structuredClone(configurations[material.id]!);
  config.renewal.subscriptionCare.batchLimit = 100;
  config.renewal.notices.locale = locale;
  config.renewal.notices.countryLocales = { ZZ: locale };
  const capture = createPrivateCapture(resolve(material.state, '.context/captured-messages'));
  return runScheduledCare(material.runtimeUrl, config, { publicOrigin: material.baseURL, capture, ...(at ? { now: () => at } : {}) });
}
async function messages() {
  const path = resolve(material.state, '.context/captured-messages');
  const result: Record<string, unknown>[] = [];
  for (const name of await readdir(path)) if (/^[a-f0-9]{64}\.json$/.test(name)) {
    const envelope = JSON.parse(await readFile(resolve(path, name), 'utf8')); result.push(envelope.record);
  }
  return result;
}
async function notice(f: Purchase, kind: string) {
  const row = (await messages()).find(message => message.subscriptionId === f.subscriptionId && message.kind === kind);
  if (!row) throw new Error('starter_care_browser_message_missing');
  return row;
}
async function runCareRenewal(f: Purchase, scenario: 'declined' | 'succeeded') {
  const now = f.nextCycleAt;
  const withTransaction = async <T>(work: (db: pg.PoolClient) => Promise<T>) => {
    const db = await runtime.connect(); try { await db.query('BEGIN'); const result = await work(db); await db.query('COMMIT'); return result; }
    catch (error) { await db.query('ROLLBACK'); throw error; } finally { db.release(); }
  };
  const codec = subscriptions.createNativeRenewalCodec(), store = subscriptions.createPostgresRenewalStore(runtime, codec, withTransaction);
  const due = (await store.listDue(500, now)).find(row => row.subscriptionId === f.subscriptionId);
  if (!due) throw new Error('starter_care_browser_due_required');
  const method = await subscriptions.createPostgresPurchaseRenewalWriter(runtime).readMethod(f.subscriptionId);
  const lifecycle = subscriptions.createPostgresRetryLifecycleBinding({ executor: runtime, withTransaction,
    settlement: db => subscriptions.createPostgresRenewalSettlementPort(db, codec, withTransaction), correlate: wire => codec.decode(wire).cycle,
    failureTemplate: 'failed', recoveryPath: '/account/payment/recover', retryCadence: { backoffHours: configurations[material.id]!.renewal.retryBackoffHours } });
  const rail = subscriptions.createPostgresSandboxRenewalRail(runtime, { scenario, now: () => now });
  return subscriptions.runOneAutomaticSubscriptionRenewal({ store, settlement: lifecycle.settlement,
    failureHandoff: lifecycle.failureHandoff, inventory: createPostgresRenewalReservationPort(runtime), paymentRails: { resolve: () => rail },
    workerId: 'starter-care-browser', policy: subscriptions.createSandboxRenewalPolicy(String(method!.methodRef)) }, due, now);
}
async function failedRenewal(f: Purchase) {
  const result = await runCareRenewal(f, 'declined');
  expect(result.status).toBe('refused');
  const row = await subscriptions.createPostgresRetryStore(runtime).read(result.operationId);
  if (!row?.caseId) throw new Error('starter_care_browser_case_required');
  return row;
}
async function ageCancellation(f: Purchase) {
  // Clock fixture only: the recorded cancellation event is an immutable communication source, and
  // it still occurs at or after the aged end, which is the native winback eligibility relation.
  await owner.query(`UPDATE public.subscriptions SET started_at=started_at-interval '20 days',ended_at=now()-interval '20 days'
    WHERE id=$1::uuid`, [f.subscriptionId]);
}

async function withOwnedCarePolicy(run: (baseURL: string) => Promise<void>) {
  // Run the shipped host with adopter-owned settings and an isolated child environment.
  const settings = `
    import { configurations } from ${JSON.stringify(pathToFileURL(resolve('owned/store.config.ts')).href)};
    const care = configurations[${JSON.stringify(material.id)}].renewal.subscriptionCare;
    for (const list of Object.values(care.actions)) {
      const cancel = list.indexOf('cancel');
      if (cancel >= 0) list.splice(cancel, 1);
    }
    Object.assign(care.terms, { pauseDays: 21, pauseMonths: 3 });
    Object.assign(care.retention, { pausePreset: 'indefinite', offerPresentation: ${JSON.stringify(material.id === 'coffee' ? 'off' : 'ask_permission_first')} });
  `;
  return withFreshHost(run, settings);
}

async function withFreshHost(run: (baseURL: string) => Promise<void>, settings = '') {
  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const address = probe.address();
  await new Promise<void>(done => probe.close(() => done()));
  if (!address || typeof address === 'string') throw Error('starter_care_browser_port_required');
  const port = address.port, baseURL = `http://127.0.0.1:${port}`;
  const database = new URL(material.runtimeUrl), password = decodeURIComponent(database.password);
  database.password = '';
  const host = spawn(process.execPath, ['--import', `data:text/javascript,${encodeURIComponent(settings)}`,
    resolve('host/server.ts'), '--configuration', material.id, '--port', String(port), '--database-url', database.href], {
    cwd: material.state, env: { PGPASSWORD: password }, stdio: 'ignore',
  });
  const exited = once(host, 'exit').catch(() => []);
  try {
    await expect.poll(async () => {
      if (host.exitCode !== null) throw Error('starter_care_browser_host_unavailable');
      return (await fetch(`${baseURL}/api/config`, { signal: AbortSignal.timeout(1000) }).catch(() => null))?.ok;
    }).toBe(true);
    await run(baseURL);
  } finally {
    host.kill('SIGTERM');
    await exited;
  }
}

async function heldCareRead(page: Page, match: (input: Record<string, unknown>) => boolean) {
  let ready!: () => void, release!: () => void;
  const captured = new Promise<void>(done => { ready = done; });
  const gate = new Promise<void>(done => { release = done; });
  const url = '**/api/actions/account.read';
  let holding = false;
  const handler: Parameters<Page['route']>[1] = async route => {
    if (holding || !match(route.request().postDataJSON())) return route.fallback();
    holding = true;
    const response = await route.fetch();
    ready();
    await gate;
    await route.fulfill({ response });
  };
  await page.route(url, handler);
  return { captured, async deliver() {
    const delivered = page.waitForResponse(response => response.url().endsWith('/account.read') && match(response.request().postDataJSON()));
    release();
    await (await delivered).finished();
    // Give the mounted fetch consumer a turn after the body has arrived.
    await page.evaluate(() => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
    await page.unroute(url, handler);
  } };
}

for (const locale of market.locales) {
  for (const preset of [undefined, '1_month', 'indefinite']) test(`${locale}: pause ${preset ?? 'default two weeks'} and manual resume`, async ({ page }) => {
    const f = await purchase(page); await signIn(page, f.email, locale); await pause(page, f, locale, preset);
    const window = (await runtime.query('SELECT pause_preset,ends_at,starts_at FROM public.subscription_pause_windows WHERE subscription_id=$1 AND resumed_at IS NULL', [f.subscriptionId])).rows[0];
    expect(window.pause_preset).toBe(preset ?? '2_weeks');
    if (!preset) expect(window.ends_at.getTime() - window.starts_at.getTime()).toBe(14 * 86400000);
    if (preset === 'indefinite') expect(window.ends_at).toBeNull();
    await confirm(await open(page, f, locale, copy[locale].careResume), copy[locale].careResume);
    await expect(cardFor(page, f).locator('[data-care-state]')).toHaveAttribute('data-care-state', 'active');
    expect((await state(f)).next_cycle_at.getTime()).toBeGreaterThanOrEqual(Date.parse(f.nextCycleAt));
  });
  test(`${locale}: skip advances one cadence and preserves command replay`, async ({ page }) => {
    const f = await purchase(page);
    expect((await call(page, 'subscription.command', { action: 'skip', subscriptionRef: f.subscriptionId, customerRef: f.clientId })).code).toBe('customer_session_required');
    await signIn(page, f.email, locale);
    const foreign = (await runtime.query('SELECT id,status,next_cycle_at FROM public.subscriptions WHERE client_id<>$1::uuid LIMIT 1', [f.clientId])).rows[0];
    if (!foreign) throw new Error('starter_care_foreign_purchase_fixture_required');
    expect((await call(page, 'subscription.command', { action: 'pause', pausePreset: '2_weeks', subscriptionRef: foreign.id })).code).toBe('starter_subscription_not_found');
    expect((await runtime.query('SELECT status,next_cycle_at FROM public.subscriptions WHERE id=$1', [foreign.id])).rows[0]).toEqual({ status: foreign.status, next_cycle_at: foreign.next_cycle_at });
    expect((await call(page, 'subscription.command', { action: 'pause', pausePreset: '2_weeks', subscriptionRef: f.subscriptionId, lifecycleTerms: { pauseDays: 1 } })).code).toBe('starter_input_invalid');
    for (const action of ['edit_future_terms', 'update_package_template', 'update_bundle', 'resize_bundle', 'update_plan_length']) {
      expect((await call(page, 'subscription.command', { action, subscriptionRef: f.subscriptionId })).code).toBe('starter_input_invalid');
    }
    const command = page.waitForRequest(request => request.url().endsWith('/api/actions/subscription.command'));
    await confirm(await open(page, f, locale, copy[locale].careSkip), copy[locale].careSkip);
    const request = await command;
    expect(request.postDataJSON()).toMatchObject({ subscriptionRef: f.subscriptionId, careRevision: expect.stringMatching(/^[a-f0-9]{64}$/u) });
    expect((await state(f)).next_cycle_at.getTime()).toBe(Date.parse(f.nextCycleAt) + f.cadenceDays * 86400000);
    const replay = await call(page, 'subscription.command', request.postDataJSON(), request.headers()['idempotency-key']!);
    expect(replay.replayed).toBe(true);
  });
  test(`${locale}: reschedule submits the chosen date`, async ({ page, browser }) => {
    const f = await purchase(page), sibling = await purchase(page, f.email);
    await signIn(page, f.email, locale);
    const before = await state(f), siblingBefore = await state(sibling);
    const paid = async () => (await owner.query('SELECT * FROM public.commerce_orders WHERE id=$1', [f.orderRef])).rows[0];
    const originalOrder = await paid();
    const help = cardFor(page, f).locator('[data-shipment-requests]');
    await help.locator('summary').click();
    const ask = help.getByRole('button', { name: isPolish(locale) ? 'Poproś o pomoc · Termin' : 'Request help · Date' });
    await expect(ask).toBeEnabled();
    const response = page.waitForResponse('**/api/actions/account.support');
    await ask.click();
    const reference = (await (await response).json()).value.requests[0].requestId;
    await expect(help).toContainText(reference);
    const staff = await browser.newPage({ baseURL: material.baseURL });
    const status = isPolish(locale) ? 'Obsługa przekazała' : 'Staff forwarded';
    try {
      await portalOperator(staff, locale);
      await staff.getByTestId('admin-tab-customers').click();
      const search = staff.getByTestId('admin-customers-view').getByRole('searchbox');
      await search.fill(f.email);
      await search.press('Enter');
      await staff.getByTestId('inspect-customer-' + f.clientId).click();
      const drawer = staff.getByTestId('admin-customer-drawer');
      const dateRequests = (id: string) => drawer.locator('[data-agreement="' + id + '"]').getByRole('button', {
        name: isPolish(locale) ? 'Prośby o zmianę terminu' : 'Shipment date requests',
      });
      await dateRequests(sibling.subscriptionId).click();
      await expect(drawer.locator('[data-support-queue]')).toContainText(isPolish(locale) ? 'Brak próśb' : 'No date requests');
      expect((await call(staff, 'operator.support', { action: 'declined', requestId: reference, dateFor: sibling.subscriptionId })).ok).toBe(false);
      await dateRequests(f.subscriptionId).click();
      const request = drawer.locator('[data-support-queue] li').filter({ hasText: reference });
      await expect(request).toContainText(f.subscriptionId);
      const target = new Date(Date.now() + 40 * 86400000).toISOString().slice(0, 10);
      await request.locator('input[type=date]').fill(target);
      const decision = staff.waitForResponse('**/api/actions/operator.support');
      await request.getByRole('button', { name: isPolish(locale) ? 'Zapisz przekazanie' : 'Record handoff' }).click();
      const { suggestedAt } = (await (await decision).json()).value.requests[0];
      expect(suggestedAt).toContain(target);
      await expect(request).toContainText(status);
      await expect(request).toContainText(suggestedAt);
      expect(await state(f)).toEqual(before);
      await page.reload();
      await help.locator('summary').click();
      await expect(help).toContainText(status);
      await help.getByRole('button', { name: isPolish(locale) ? 'Sprawdź proponowany termin' : 'Review suggested date' }).click();
      const dialog = page.getByRole('dialog');
      await expect(dialog).toContainText(reference);
      await expect(dialog).toContainText(suggestedAt);
      const read = async (subscription: Purchase) => (await call(page, 'account.read', {})).value.renewal.subscriptions
        .find((row: { subscriptionId: string }) => row.subscriptionId === subscription.subscriptionId);
      const apply = async (subscription: Purchase, newNextCycleAt: string) => call(page, 'subscription.command', {
        action: 'slide', subscriptionRef: subscription.subscriptionId, shipmentRequestId: reference,
        careRevision: (await read(subscription)).careRevision, newNextCycleAt,
      });
      expect((await apply(sibling, suggestedAt)).code).toBe('starter_subscription_stale');
      expect((await apply(f, new Date(Date.parse(suggestedAt) + 86400000).toISOString())).code).toBe('starter_subscription_stale');
      expect(await state(f)).toEqual(before);
      const command = page.waitForRequest('**/api/actions/subscription.command');
      await confirm(dialog, copy[locale].reschedule);
      const submitted = await command;
      expect(submitted.postDataJSON()).toMatchObject({ shipmentRequestId: reference, newNextCycleAt: suggestedAt });
      expect((await call(page, 'subscription.command', submitted.postDataJSON(), submitted.headers()['idempotency-key']!)).replayed).toBe(true);
      expect((await apply(f, suggestedAt)).code).toBe('starter_subscription_stale');
      expect(new Date((await read(f)).nextCycleAt).toISOString()).toBe(suggestedAt);
      const detail = await call(staff, 'operator.customerDetail', { customerId: f.clientId, locale });
      expect(detail.value.subscriptions).toContainEqual(expect.objectContaining({ subscriptionId: f.subscriptionId, nextCycleAt: suggestedAt }));
      await runCare(locale);
      const message = await notice(f, 'subscription.delivery_rescheduled');
      const timeZone = configurations[material.id]!.market.timezone;
      expect(message.body).toContain(new Intl.DateTimeFormat(locale, { timeZone, dateStyle: 'long', timeStyle: 'short' }).format(new Date(suggestedAt)));
      const renewal = await runCareRenewal({ ...f, nextCycleAt: suggestedAt }, 'succeeded');
      expect(renewal.status).toBe('succeeded');
      expect((await owner.query(`SELECT c.scheduled_at FROM public.subscription_cycles c
        JOIN public.commerce_orders o ON o.subscription_cycle_id=c.id
        WHERE c.subscription_id=$1 AND o.renewal_operation_id=$2 AND c.status='paid'`,
      [f.subscriptionId, renewal.operationId])).rows).toEqual([{ scheduled_at: new Date(suggestedAt) }]);
      expect(await paid()).toEqual(originalOrder);
      expect(await state(sibling)).toEqual(siblingBefore);
    } finally { await staff.close(); }
  });
  test(`${locale}: ask_first_offer_only_after_yes and cancel_never_requires_offer_or_reason`, async ({ page }) => {
    const f = await purchase(page), foreign = recoveryPurchase ??= await purchase(page);
    await signIn(page, f.email, locale);
    const card = cardFor(page, f), t = copy[locale], subscriptionRef = f.subscriptionId;
    if (material.upgrade?.customized) {
      await expect(page.locator('#adopter-care')).toHaveText('Local care portal');
      if (String(locale) === 'en') await expect(page.getByText('Your local basket', { exact: true }).first()).toBeVisible();
    }
    const control = (name: string) => card.getByRole('button', { name, exact: true });
    const regular = await call(page, 'account.read', {});
    expect(regular.value).not.toHaveProperty('saveOffer');
    const generation = regular.value.renewal.subscriptions.find((row: { subscriptionId: string }) => row.subscriptionId === subscriptionRef).saveOfferGeneration;
    expect(generation).toMatch(/^[a-f0-9]{64}$/u);
    for (const id of [randomUUID(), foreign.subscriptionId]) {
      expect(await call(page, 'account.read', { saveOfferFor: id })).toEqual({ ok: false, code: 'starter_subscription_not_found' });
    }
    const unowned = { subscriptionRef: foreign.subscriptionId, generation, kind: 'skip' };
    await careRefused(page, 'subscription.acceptSaveOffer', { ...unowned, extra: true }, 400, 'starter_input_invalid');
    await careRefused(page, 'subscription.acceptSaveOffer', unowned, 409, 'starter_subscription_not_found');
    const feedback = { subscriptionRef: foreign.subscriptionId, cancelCommandKey: randomUUID(), reasonCode: 'other' };
    await careRefused(page, 'subscription.cancelFeedback', { ...feedback, extra: true, reasonCode: 42 }, 400, 'starter_input_invalid');
    await careRefused(page, 'subscription.cancelFeedback', { ...feedback, reasonCode: 'INVALID' }, 400, 'starter_cancel_feedback_invalid_reason');
    await careRefused(page, 'subscription.cancelFeedback', feedback, 409, 'starter_subscription_not_found');
    await control(t.cancelSubscription).click();
    await expect(card.locator('[data-save-offer]')).toHaveCount(0);
    await expect(card.getByLabel(t.cancelReason)).toHaveCount(0);
    const yes = page.waitForResponse(response => response.url().endsWith('/account.read') && response.request().postDataJSON().saveOfferFor === subscriptionRef);
    await control(t.careOfferYes).click();
    const offer = (await (await yes).json()).value.saveOffer;
    const policy = configurations[material.id]!.renewal.subscriptionCare;
    if (material.upgrade?.customized) expect(policy.retention.defaultOffer).toBe('skip');
    expect(offer).toMatchObject({ kind: policy.retention.defaultOffer, generation });
    await expect(card.locator('[data-save-offer]')).toBeVisible();
    if (offer.kind === 'pause') {
      await expect(card.getByLabel(t.careDuration)).toHaveValue(offer.preselectedPausePreset);
      const choice = offer.pausePresets.find((option: { pausePreset: string }) => option.pausePreset !== offer.preselectedPausePreset);
      await card.getByLabel(t.careDuration).selectOption(choice.pausePreset);
    }
    const attempts: string[] = [];
    await page.route('**/api/actions/subscription.acceptSaveOffer', async route => {
      attempts.push(JSON.stringify([route.request().headers()['idempotency-key'], route.request().postDataJSON()]));
      const response = await route.fetch();
      if (attempts.length === 1) return route.abort();
      await route.fulfill({ response });
    });
    await control(t.careAccept).click();
    await expect(control(t.careAccept)).toHaveCount(0);
    await control(`${t.retry} — ${t.careAccept}`).click();
    await expect(control(`${t.retry} — ${t.careAccept}`)).toHaveCount(0);
    expect(attempts).toEqual([attempts[0], attempts[0]]);
    await expect.poll(async () => (await call(page, 'account.read', { saveOfferFor: subscriptionRef })).value.saveOffer).toBeNull();
    expect(await call(page, 'subscription.acceptSaveOffer', { subscriptionRef, generation, kind: offer.kind,
      ...(offer.kind === 'pause' ? offer.pausePresets[0] : offer.kind === 'reschedule' ? { newNextCycleAt: offer.newNextCycleAt } : {}) }))
      .toMatchObject({ code: 'starter_save_offer_consumed' });
    const receipt = page.waitForResponse(response => response.url().endsWith('/subscription.cancelDirect'));
    await cancel(page, f, locale);
    const key = (await receipt).request().headers()['idempotency-key']!;
    await card.getByLabel(t.cancelReason).selectOption('other');
    await control(t.careFeedbackSubmit).click();
    await expect(card).toContainText(t.careFeedbackRecorded);
    expect((await owner.query(`SELECT s.cancellation_reason, e.payload, f.reason_code
      FROM public.subscriptions s JOIN public.subscription_events e ON e.subscription_id=s.id
      JOIN public.subscription_cancel_feedback f ON f.cancel_event_id=e.id WHERE s.id=$1`, [subscriptionRef])).rows)
      .toMatchObject([{ cancellation_reason: null, payload: { payload: { reason: null, survey: null, saveOffer: null } }, reason_code: 'other' }]);
    expect(await call(page, 'subscription.cancelFeedback', { subscriptionRef, cancelCommandKey: key, reasonCode: 'other' }))
      .toEqual({ ok: true, value: { status: 'replayed' } });
    const legacy = material.legacy?.[locale];
    if (legacy) {
      // cx1r_legacy_command_compatibility starts with the predecessor schema and taxonomy.
      expect(policy.retentionReasons).not.toContain('retired_reason');
      await signIn(page, legacy.email, locale);
      expect(await call(page, 'subscription.command', { ...legacy.input, subscriptionRef: legacy.subscriptionRef }, legacy.key))
        .toMatchObject({ ok: true, replayed: true, value: { ...legacy.receipt, outcome: 'replayed' } });
      const { rows } = await owner.query(`SELECT r.command->'payload' AS payload, r.command_fingerprint,
        to_jsonb(event) AS event FROM public.subscription_command_receipts r
        JOIN LATERAL (SELECT e.id,e.subscription_id,e.event_type,e.idempotency_key,e.payload,e.occurred_at,e.created_at,e.communication_subject_id
          FROM public.subscription_events e WHERE e.id=(r.result->>'eventId')::uuid) event ON true
        WHERE r.subscription_id=$1 AND r.idempotency_key=$2`, [legacy.subscriptionRef, legacy.key]);
      expect(legacy.snapshot).toMatchObject({ payload: { reason: legacy.input.reason, survey: { reasonCode: 'retired_reason', comment: 'prior feedback' } } });
      expect(rows).toEqual([legacy.snapshot]);
    }
  });

  test(`${locale}: cx1r_mounted_cancel_policy and native offer refusals`, async ({ page }) => withOwnedCarePolicy(async baseURL => {
    const f = await purchase(page), t = copy[locale], subscriptionRef = f.subscriptionId;
    const off = material.id === 'coffee';
    await signIn(page, f.email, locale, undefined, false, baseURL);
    const card = cardFor(page, f);
    const control = (name: string) => card.getByRole('button', { name, exact: true });
    const request = async (operation: string, input: Record<string, unknown>) => (await post(page, operation, input, undefined, baseURL)).json();
    const policy = (await (await page.request.get(`${baseURL}/api/config`)).json()).config.renewal.subscriptionCare;
    expect(Object.values(policy.actions).flat()).not.toContain('cancel');
    const regular = await request('account.read', {});
    const row = regular.value.renewal.subscriptions.find((value: { subscriptionId: string }) => value.subscriptionId === subscriptionRef);
    const accept = { subscriptionRef, generation: row.saveOfferGeneration ?? 'f'.repeat(64), kind: 'pause',
      pausePreset: '2_weeks', duration: { unit: 'days', value: 21 } };
    if (off) {
      expect(row.saveOfferGeneration).toBeNull();
      expect((await request('account.read', { saveOfferFor: subscriptionRef })).value.saveOffer).toBeNull();
      await careRefused(page, 'subscription.acceptSaveOffer', accept, 409, 'starter_save_offer_unavailable', baseURL);
      const dunning = await failedRenewal(f);
      await page.getByRole('button', { name: t.careRead, exact: true }).click();
      await expect(control(t.careSkip)).toBeDisabled();
      expect((await owner.query('SELECT status FROM public.subscription_dunning_cases WHERE id=$1', [dunning.caseId])).rows[0].status).toBe('open');
      await control(t.cancelSubscription).click();
      await expect(card.locator('[data-care-state]')).toHaveAttribute('data-care-state', 'cancelled');
      await expect(control(t.careOfferYes)).toHaveCount(0);
      await expect(card.locator('[data-save-offer]')).toHaveCount(0);
      expect((await owner.query('SELECT status FROM public.subscription_dunning_cases WHERE id=$1', [dunning.caseId])).rows[0].status).toBe('cancelled');
    } else {
      expect(row.saveOfferGeneration).toMatch(/^[a-f0-9]{64}$/u);
      await careRefused(page, 'subscription.acceptSaveOffer', { ...accept, generation: 'f'.repeat(64) }, 409, 'starter_save_offer_stale', baseURL);
      await careRefused(page, 'subscription.acceptSaveOffer', { ...accept, duration: { unit: 'days', value: 22 } }, 409, 'starter_save_offer_stale', baseURL);
      await control(t.cancelSubscription).click();
      await expect(card.locator('[data-save-offer]')).toHaveCount(0);
      const presented = page.waitForResponse(response => response.url().endsWith('/account.read') && response.request().postDataJSON().saveOfferFor);
      await control(t.careOfferYes).click();
      expect((await (await presented).json()).value.saveOffer).toMatchObject({ preselectedPausePreset: 'indefinite', pausePresets: [
        { pausePreset: '2_weeks', duration: { unit: 'days', value: 21 } },
        { pausePreset: '1_month', duration: { unit: 'months', value: 3 } },
        { pausePreset: 'indefinite', duration: { unit: 'indefinite' } },
      ] });
      const duration = card.getByLabel(t.careDuration);
      await expect(duration).toHaveValue('indefinite');
      await expect(duration.locator('option')).toHaveText([
        new Intl.NumberFormat(locale, { style: 'unit', unit: 'day', unitDisplay: 'long' }).format(21),
        new Intl.NumberFormat(locale, { style: 'unit', unit: 'month', unitDisplay: 'long' }).format(3),
        t.careIndefinite,
      ]);
      await control(t.careDismissOffer).click();
      expect((await request('subscription.command', { action: 'pause', subscriptionRef, pausePreset: '2_weeks' })).ok).toBe(true);
      await page.getByRole('button', { name: t.careRead, exact: true }).click();
      await expect(card.locator('[data-care-state]')).toHaveAttribute('data-care-state', 'paused');
      await control(t.cancelSubscription).click();
      await expect(card.locator('[data-care-state]')).toHaveAttribute('data-care-state', 'cancelled');
      await careRefused(page, 'subscription.acceptSaveOffer', accept, 409, 'starter_save_offer_unavailable', baseURL);
      await resetCareFixture(page, f, baseURL);
      // The reactivated subscription offers the save question only once its generation is presented again.
      await expect.poll(async () => (await request('account.read', {})).value.renewal.subscriptions
        .find((value: { subscriptionId: string }) => value.subscriptionId === subscriptionRef)?.saveOfferGeneration).toMatch(/^[a-f0-9]{64}$/u);
      // A reload renders the card only from a read that already carries the generation.
      await page.reload();
      await expect(card.locator('[data-care-state]')).toHaveAttribute('data-care-state', 'active');
      await control(t.cancelSubscription).click();
      await expect(control(t.careOfferNo)).toBeVisible();
      await control(t.careOfferNo).click();
      const newNextCycleAt = new Date(Date.parse(f.nextCycleAt) + 4 * 86400000).toISOString();
      expect((await request('subscription.command', { action: 'slide', subscriptionRef, newNextCycleAt })).ok).toBe(true);
      await page.getByRole('button', { name: t.careRead, exact: true }).click();
      const updated = new Intl.DateTimeFormat(locale, { dateStyle: 'long', timeZone: configurations[material.id]!.market.timezone }).format(new Date(newNextCycleAt));
      await expect(card).toContainText(updated);
      await control(t.cancelSubscription).click();
      await expect(card.locator('[data-care-state]')).toHaveAttribute('data-care-state', 'cancelled');
    }
    expect((await state(f)).status).toBe('cancelled');
  }));

  for (const discard of ['generation', 'cancel', 'dismiss', 'removal'] as const) {
    test(`${locale}: cx1r_keyed_account_recovery drops a held Yes after ${discard}`, async ({ page }) => {
      const f = await openRecoveryCard(page, locale), t = copy[locale];
      const card = cardFor(page, f);
      const control = (name: string) => card.getByRole('button', { name, exact: true });
      const read = page.getByRole('button', { name: t.careRead, exact: true });
      const held = await heldCareRead(page, input => input.saveOfferFor === f.subscriptionId);
      await control(t.cancelSubscription).click();
      await control(t.careOfferYes).click();
      await held.captured;
      if (discard === 'generation') {
        const newNextCycleAt = new Date(Date.parse(f.nextCycleAt) + 4 * 86400000).toISOString();
        expect((await call(page, 'subscription.command', { action: 'slide', subscriptionRef: f.subscriptionId, newNextCycleAt })).ok).toBe(true);
        await read.click();
        await expect(control(t.careDismissOffer)).toHaveCount(0);
      }
      if (discard === 'cancel') {
        await control(t.cancelSubscription).click();
        await expect(card.locator('[data-care-state]')).toHaveAttribute('data-care-state', 'cancelled');
      }
      if (discard === 'dismiss') await control(t.careDismissOffer).click();
      if (discard === 'removal') {
        await page.route('**/api/actions/account.read', async route => {
          if (route.request().postDataJSON().saveOfferFor) return route.fallback();
          const response = await route.fetch(), body = await response.json();
          body.value.renewal.subscriptions = [];
          await route.fulfill({ response, json: body });
        });
        await read.click();
        await expect(card).toHaveCount(0);
      }
      await held.deliver();
      await expect(card.locator('[data-save-offer]')).toHaveCount(0);
      await expect(control(t.careDismissOffer)).toHaveCount(0);
      if (discard === 'dismiss') {
        await control(t.cancelSubscription).click();
        await expect(card.locator('[data-care-state]')).toHaveAttribute('data-care-state', 'cancelled');
      }
      if (discard === 'removal') await expect(card).toHaveCount(0);
    });
  }

  test(`${locale}: cx1r_keyed_account_recovery preserves card A while card B and account reads move ahead`, async ({ page }) => {
    const f = await openRecoveryCard(page, locale), t = copy[locale];
    const other = secondRecoveryPurchase ??= await purchase(page, f.email);
    await resetCareFixture(page, other);
    const card = cardFor(page, f), otherCard = cardFor(page, other);
    const handle = await card.elementHandle();
    const read = page.getByRole('button', { name: t.careRead, exact: true });
    const control = (name: string) => card.getByRole('button', { name, exact: true });
    await control(t.cancelSubscription).click();
    await control(t.careOfferNo).click();
    const attempts: string[] = [];
    let committed!: () => void, release!: () => void;
    const applied = new Promise<void>(done => { committed = done; });
    const gate = new Promise<void>(done => { release = done; });
    await page.route('**/api/actions/subscription.cancelDirect', async route => {
      attempts.push(JSON.stringify([route.request().headers()['idempotency-key'], route.request().postDataJSON()]));
      const response = await route.fetch();
      if (attempts.length > 1) return route.fulfill({ response });
      committed(); await gate;
      await route.fulfill({ status: 503, json: { ok: false, code: 'starter_dependency_unavailable' } });
    });
    const held = await heldCareRead(page, input => !input.saveOfferFor);
    await read.click(); await held.captured;
    await control(t.cancelSubscription).click(); await applied;
    expect((await call(page, 'subscription.command', { action: 'pause', subscriptionRef: other.subscriptionId, pausePreset: '2_weeks', reason: 'pause_duration=2_weeks' })).ok).toBe(true);
    await read.click();
    await expect(otherCard.locator('[data-care-state]')).toHaveAttribute('data-care-state', 'paused');
    await expect(card.locator('[data-care-state]')).toHaveAttribute('data-care-state', 'cancelled');
    await held.deliver();
    await expect(otherCard.locator('[data-care-state]')).toHaveAttribute('data-care-state', 'paused');
    await expect(card.locator('[data-care-state]')).toHaveAttribute('data-care-state', 'cancelled');
    expect(await card.evaluate((element, original) => element === original, handle)).toBe(true);
    release();
    await control(`${t.retry} — ${t.cancelSubscription}`).click();
    await expect(card.getByLabel(t.cancelReason)).toBeVisible();
    expect(attempts).toEqual([attempts[0], attempts[0]]);
    await control(t.careFeedbackSubmit).click();
    await expect(card).toContainText(t.careFeedbackSkipped);
  });

  test(`${locale}: cx1r_keyed_account_recovery keeps a new offer during an older Accept refusal`, async ({ page }) => {
    const f = await openRecoveryCard(page, locale), t = copy[locale];
    const card = cardFor(page, f);
    const control = (name: string) => card.getByRole('button', { name, exact: true });
    const attempts: string[] = [];
    await page.route('**/api/actions/subscription.acceptSaveOffer', async route => {
      attempts.push(JSON.stringify([route.request().headers()['idempotency-key'], route.request().postDataJSON()]));
      if (attempts.length === 1) return route.abort();
      await route.continue();
    });
    await control(t.cancelSubscription).click(); await control(t.careOfferYes).click();
    const duration = card.getByLabel(t.careDuration);
    await expect(duration).toBeEnabled();
    const preset = await duration.inputValue() === 'indefinite' ? '2_weeks' : 'indefinite';
    await duration.selectOption(preset);
    await control(t.careAccept).click();
    await expect(control(`${t.retry} — ${t.careAccept}`)).toBeVisible();
    await expect(duration).toBeDisabled();
    await expect(duration).toHaveValue(preset);
    const newNextCycleAt = new Date(Date.parse(f.nextCycleAt) + 4 * 86400000).toISOString();
    expect((await call(page, 'subscription.command', { action: 'slide', subscriptionRef: f.subscriptionId, newNextCycleAt })).ok).toBe(true);
    await page.getByRole('button', { name: t.careRead, exact: true }).click();
    await expect(card.locator('[data-save-offer]')).toHaveCount(0);
    await control(t.cancelSubscription).click(); await control(t.careOfferYes).click();
    await expect(card.locator('[data-save-offer]')).toBeVisible();
    await expect(duration).toBeEnabled();
    const retry = page.waitForResponse(response => response.url().endsWith('/subscription.acceptSaveOffer'));
    await control(`${t.retry} — ${t.careAccept}`).click();
    expect(await (await retry).json()).toMatchObject({ code: 'starter_save_offer_stale' });
    await expect(control(t.careAccept)).toBeVisible();
    expect(attempts).toEqual([attempts[0], attempts[0]]);
    expect(JSON.parse(attempts[0]!)[1]).toMatchObject({ kind: 'pause', pausePreset: preset });
  });

  test(`${locale}: cx1r_keyed_account_recovery keeps live Cancel beside historical feedback retry`, async ({ page }) => {
    const f = await openRecoveryCard(page, locale), t = copy[locale];
    const card = cardFor(page, f), control = (name: string) => card.getByRole('button', { name, exact: true });
    const cancelRetry = control(`${t.retry} — ${t.cancelSubscription}`), feedbackRetry = control(`${t.retry} — ${t.careFeedbackSubmit}`);
    const attempts = { cancelDirect: [] as string[], cancelFeedback: [] as string[] };
    for (const operation of ['cancelDirect', 'cancelFeedback'] as const) {
      await page.route(`**/api/actions/subscription.${operation}`, async route => {
        const observed = attempts[operation];
        observed.push(JSON.stringify([route.request().headers()['idempotency-key'], route.request().postDataJSON()]));
        if (operation === 'cancelDirect' && observed.length === 3) return route.abort();
        const response = await route.fetch();
        if (observed.length === 1) return route.abort();
        await route.fulfill({ response });
      });
    }
    await control(t.cancelSubscription).click(); await control(t.careOfferNo).click();
    await control(t.cancelSubscription).click();
    await expect(card.locator('[data-care-state]')).toHaveAttribute('data-care-state', 'cancelled');
    expect((await call(page, 'subscription.command', { action: 'reactivate', subscriptionRef: f.subscriptionId, confirmedChargeTiming: true })).ok).toBe(true);
    await page.getByRole('button', { name: t.careRead, exact: true }).click();
    await expect(card.locator('[data-care-state]')).toHaveAttribute('data-care-state', 'active');
    await cancelRetry.click();
    await expect(card.getByLabel(t.cancelReason)).toBeVisible();
    await expect(control(t.cancelSubscription)).toBeVisible();
    await card.getByLabel(t.cancelReason).selectOption('other');
    await control(t.careFeedbackSubmit).click();
    await expect(feedbackRetry).toBeVisible();
    await expect(control(t.cancelSubscription)).toBeVisible();
    await control(t.cancelSubscription).click(); await control(t.careOfferNo).click();
    await control(t.cancelSubscription).click();
    await expect(cancelRetry).toBeVisible();
    await expect(feedbackRetry).toBeVisible();
    await feedbackRetry.click();
    await expect(card).toContainText(t.careFeedbackRecorded);
    await expect(feedbackRetry).toHaveCount(0);
    await expect(cancelRetry).toBeVisible();
    expect(attempts.cancelFeedback).toEqual([attempts.cancelFeedback[0], attempts.cancelFeedback[0]]);
    expect(attempts.cancelDirect).toHaveLength(3);
    expect((await state(f)).status).toBe('active');
    await cancelRetry.click();
    await expect(card.locator('[data-care-state]')).toHaveAttribute('data-care-state', 'cancelled');
    await expect(card.getByLabel(t.cancelReason)).toBeVisible();
    expect(attempts.cancelDirect).toEqual([attempts.cancelDirect[0], attempts.cancelDirect[0],
      attempts.cancelDirect[2], attempts.cancelDirect[2]]);
    expect(attempts.cancelDirect[2]).not.toBe(attempts.cancelDirect[0]);
  });

  for (const action of ['careOrderNow', 'careReactivate'] as const) test(`${locale}: ${action} requires explicit charge-timing confirmation`, async ({ page }) => {
    const f = await purchase(page); await signIn(page, f.email, locale);
    if (action === 'careReactivate') await cancel(page, f, locale);
    const before = await state(f), command = action === 'careOrderNow' ? 'order_now' : 'reactivate';
    expect((await call(page, 'subscription.command', { action: command, subscriptionRef: f.subscriptionId })).code).toBe('subscription_command_charge_timing_not_confirmed');
    const dialog = await open(page, f, locale, copy[locale][action]);
    const check = dialog.getByLabel(copy[locale].careConfirmed); await expect(check).not.toBeChecked();
    await dialog.getByRole('button', { name: copy[locale][action], exact: true }).click(); await expect(dialog).toBeVisible();
    expect((await state(f)).next_cycle_at.getTime()).toBe(before.next_cycle_at.getTime());
    await check.check(); await confirm(dialog, copy[locale][action]);
    expect((await state(f)).status).toBe('active');
    const date = (await state(f)).next_cycle_at.getTime();
    expect(date).toBeGreaterThan(Date.now() + (action === 'careOrderNow' ? 4 * 60000 : 1.9 * 86400000));
  });
}

test('pause remains available during an open payment case and closes that case', async ({ page }) => {
  const f = await purchase(page); const obligation = await failedRenewal(f); await signIn(page, f.email, market.defaultLocale);
  const card = cardFor(page, f); await expect(card.getByRole('button', { name: copy[market.defaultLocale].careSkip, exact: true })).toBeDisabled();
  await expect(card.getByRole('button', { name: copy[market.defaultLocale].reschedule, exact: true })).toBeDisabled();
  await expect(card.getByRole('button', { name: copy[market.defaultLocale].carePause, exact: true })).toBeEnabled();
  await pause(page, f, market.defaultLocale);
  expect((await runtime.query('SELECT status FROM public.subscription_dunning_cases WHERE id=$1', [obligation.caseId])).rows[0].status).toBe('paused');
});
test('clock-driven finite auto-resume captures the resumed confirmation once', async ({ page }) => {
  const f = await purchase(page);
  const timeZone = 'America/Los_Angeles';
  await page.route('**/api/config', async route => {
    const response = await route.fetch(), body = await response.json();
    body.config.market.timezone = timeZone;
    await route.fulfill({ response, json: body });
  });
  await signIn(page, f.email, market.defaultLocale); await pause(page, f, market.defaultLocale);
  // This care fixture supplies its own external carrier facts.
  await owner.query("INSERT INTO public.fulfillment_ports(port_key,provider_type,routable) VALUES('care-parcels','simulator',true) ON CONFLICT DO NOTHING");
  const parcels = createPostgresFulfillmentShipmentSpinePort(runtime, { portKey: 'care-parcels' });
  const parcel = await parcels.createShipment({ idempotencyKey: `parcel:${f.orderRef}`, orderId: f.orderRef });
  const shipment = { shipmentId: parcel.shipmentId, requestedAt: new Date().toISOString() };
  await parcels.recordLabel({ ...shipment, idempotencyKey: `label:${f.orderRef}` });
  await parcels.handOff({ ...shipment, idempotencyKey: `handoff:${f.orderRef}` });
  expect(await parcels.recordTracking({ ...shipment, idempotencyKey: `delivered:${f.orderRef}`, status: 'delivered' })).toMatchObject({ status: 'delivered' });
  // Model the external host's fulfilled-order fact, as in the native history fixture.
  await owner.query("UPDATE public.commerce_orders SET status='fulfilled' WHERE id=$1", [f.orderRef]);
  const history = async () => (await runtime.query(`SELECT o.status AS order_status,c.status AS cycle_status,p.status AS parcel_status
    FROM public.commerce_orders o JOIN public.subscription_cycles c ON c.id=o.subscription_cycle_id
    JOIN public.fulfillment_shipments p ON p.order_id=o.id WHERE o.id=$1`, [f.orderRef])).rows[0];
  const delivered = { order_status: 'fulfilled', cycle_status: 'paid', parcel_status: 'delivered' };
  expect(await history()).toEqual(delivered);
  const window = (await runtime.query('SELECT starts_at,ends_at,pause_preset FROM public.subscription_pause_windows WHERE subscription_id=$1 AND resumed_at IS NULL', [f.subscriptionId])).rows[0];
  expect(window.pause_preset).toBe('2_weeks');
  expect(window.ends_at.getTime() - window.starts_at.getTime()).toBe(14 * 86400000);
  const cadenceMs = f.cadenceDays * 86400000;
  const previousNext = Date.parse(f.nextCycleAt);
  // UTC midnight is still the previous calendar day for this market.
  const dayMs = 86400000;
  const clock = (Math.floor(Math.max(window.ends_at.getTime(), previousNext + cadenceMs) / dayMs) + 1) * dayMs;
  const at = new Date(clock).toISOString();
  const expectedNext = new Date(Math.max(previousNext + (window.ends_at.getTime() - window.starts_at.getTime()), clock));
  expect(expectedNext.getTime()).toBeGreaterThanOrEqual(clock);
  await runCare(market.defaultLocale, at);
  expect(await state(f)).toEqual({ status: 'active', next_cycle_at: expectedNext });
  expect((await runtime.query('SELECT resumed_at FROM public.subscription_pause_windows WHERE subscription_id=$1', [f.subscriptionId])).rows[0].resumed_at).toEqual(new Date(at));
  const message = await notice(f, 'subscription.resumed'); expect(message.subject).toBe(copy[market.defaultLocale].careResumed);
  await page.getByRole('button', { name: copy[market.defaultLocale].careRead, exact: true }).click();
  await expect(cardFor(page, f).locator('[data-care-state]')).toHaveAttribute('data-care-state', 'active');
  const nextDate = await cardFor(page, f).locator('p').filter({ hasText: `${copy[market.defaultLocale].careNext}:` }).innerText();
  const options = { dateStyle: 'long' } as const;
  const expectedLabel = new Intl.DateTimeFormat(market.defaultLocale, { ...options, timeZone }).format(expectedNext);
  expect(expectedLabel).not.toBe(new Intl.DateTimeFormat(market.defaultLocale, { ...options, timeZone: 'UTC' }).format(expectedNext));
  expect(nextDate).toBe(`${copy[market.defaultLocale].careNext}: ${expectedLabel}`);
  await runCare(market.defaultLocale, at);
  expect(await state(f)).toEqual({ status: 'active', next_cycle_at: expectedNext });
  expect(await history()).toEqual(delivered);
  expect((await messages()).filter(row => row.subscriptionId === f.subscriptionId && row.kind === 'subscription.resumed')).toHaveLength(1);
});
for (const locale of market.locales) for (const kind of ['subscription.renewal_upcoming', 'subscription.pause_reminder_due', 'subscription.renewal_at_risk']) {
  test(`${locale}: captured ${kind} targets the owned subscription through sign-in`, async ({ page }) => {
    const f = await purchase(page);
    const sibling = kind === 'subscription.renewal_upcoming' ? await purchase(page, f.email) : null;
    const siblingBefore = sibling && await state(sibling);
    if (sibling) {
      expect(sibling.clientId).toBe(f.clientId);
      expect(sibling.subscriptionId).not.toBe(f.subscriptionId);
    }
    if (kind === 'subscription.pause_reminder_due') {
      // Trusted native command, followed by a clock-only fixture adjustment of the finite window.
      const principal = (await owner.query('SELECT principal_id FROM public.clients WHERE id=$1', [f.clientId])).rows[0].principal_id;
      const command = subscriptions.createPostgresSubscriptionCommandStore({ async withTransaction(work) {
        const db = await runtime.connect(); try { await db.query('BEGIN'); const value = await work(db); await db.query('COMMIT'); return value; }
        catch (error) { await db.query('ROLLBACK'); throw error; } finally { db.release(); }
      } });
      expect((await command.apply({ actorId: principal, clientId: f.clientId, subscriptionId: f.subscriptionId,
        idempotencyKey: randomUUID(), now: new Date().toISOString(), action: 'pause', payload: { pausePreset: '2_weeks', reason: null, actorKind: 'customer' } })).status).toBe('applied');
      await owner.query("UPDATE public.subscription_pause_windows SET ends_at=now()+interval '2 days' WHERE subscription_id=$1 AND resumed_at IS NULL", [f.subscriptionId]);
    } else {
      await owner.query('UPDATE public.subscriptions SET next_cycle_at=$2::timestamptz,updated_at=$3::timestamptz WHERE id=$1',
        [f.subscriptionId, new Date(Date.now() + 4 * 86400000).toISOString(), new Date(Date.now() - 6 * 86400000).toISOString()]);
      if (kind === 'subscription.renewal_at_risk') {
        const writer = subscriptions.createPostgresPurchaseRenewalWriter(runtime), method = await writer.readMethod(f.subscriptionId);
        await writer.transitionMethod({ subscriptionId: f.subscriptionId, eventKey: randomUUID(), expectedState: 'healthy', healthState: 'method_missing', methodRef: String(method!.methodRef), evidenceRef: 'synthetic-method-missing' });
      }
    }
    await runCare(locale);
    const captured = await notice(f, kind), link = String(captured.body).match(/https?:\/\/[^\s]+/)?.[0];
    if (!link) throw new Error('starter_care_browser_account_link_required');
    const url = new URL(link); expect(url.pathname).toBe(routes.account[locale]); expect(url.searchParams.get('sub')).toBe(f.subscriptionId);
    if (kind === 'subscription.renewal_at_risk') expect(url.searchParams.get('sekcja')).toBe('payments');
    await signIn(page, f.email, locale, link); await expect(cardFor(page, f)).toBeFocused();
    if (kind === 'subscription.renewal_at_risk') await expect(cardFor(page, f).getByRole('heading', { name: copy[locale].carePayment })).toBeVisible();
    if (kind === 'subscription.renewal_upcoming') {
      const config = configurations[material.id]!;
      expect(captured.body).toContain(config.market.timezone);
      expect(captured.body).not.toContain(config.renewal.notices.copy[locale].minorUnits);
      if (!isPolish(locale)) {
        const original = (await state(f)).next_cycle_at.getTime();
        await confirm(await open(page, f, locale, copy[locale].careSkip), copy[locale].careSkip);
        expect((await state(f)).next_cycle_at.getTime()).toBe(original + f.cadenceDays * 86400000);
      } else {
        const dialog = await open(page, f, locale, copy[locale].reschedule);
        const target = new Date(Date.now() + 40 * 86400000).toISOString().slice(0, 10);
        const date = dialog.getByLabel(copy[locale].careNext);
        const min = await date.getAttribute('min') ?? '', max = await date.getAttribute('max') ?? '';
        expect(min < target && target < max).toBe(true);
        await expect(dialog).toContainText(`Wybierz datę od ${min} do ${max}.`);
        await date.fill(target);
        await confirm(dialog, copy[locale].reschedule);
        expect((await state(f)).next_cycle_at.toISOString().slice(0, 10)).toBe(target);
      }
      expect(await state(sibling!)).toEqual(siblingBefore);
    }
  });
}
const winbackOf = async (page: Page, f: { subscriptionId: string }) => (await call(page, 'account.read', {})).value.renewal.subscriptions
  .find((row: { subscriptionId: string }) => row.subscriptionId === f.subscriptionId)?.winback;
for (const locale of market.locales) test(`${locale}: default-ON winback records refusal and a host-authorized outcome, with confirmed reactivation`, async ({ page, context }) => {
  // The owner enables the existing delivery control in this disposable fixture; the host never seeds controls.
  await owner.query("INSERT INTO public.communication_delivery_controls(control_key,enabled) VALUES('subscriber-retention',true) ON CONFLICT(control_key) DO UPDATE SET enabled=true");
  const denied = await purchase(page); await signIn(page, denied.email, locale); await cancel(page, denied, locale); await ageCancellation(denied);
  await runCare(locale); await page.getByRole('button', { name: copy[locale].careRead, exact: true }).click();
  // The outcome is for the store. The account read proves it, and the buyer's card shows none of it.
  expect(await winbackOf(page, denied)).toMatchObject({ status: 'refused', refusal: 'consent_missing' });
  await expect(cardFor(page, denied).locator('[data-winback]')).toHaveCount(0);
  await expect(cardFor(page, denied).locator('[name=retention_marketing]')).toHaveCount(0);
  await context.clearCookies();
  const admitted = await purchase(page); await signIn(page, admitted.email, locale); await cancel(page, admitted, locale); await ageCancellation(admitted);
  const fingerprint = createHash('sha256').update(admitted.email).digest('hex');
  await owner.query("SELECT public.communications_record_recipient_consent($1,'retention_marketing','granted',now())", [fingerprint]);
  await runCare(locale);
  expect((await owner.query("SELECT count(*)::int AS count FROM public.commerce_settings WHERE key='subscriber_winback_policy'")).rows[0].count).toBe(0);
  const captured = await notice(admitted, 'winback'); expect(captured.locale).toBe(locale);
  await page.goto(String(captured.accountUrl));
  await expect(cardFor(page, admitted)).toBeFocused();
  await expect(cardFor(page, admitted).locator('[data-care-state]')).toHaveAttribute('data-care-state', 'cancelled');
  expect(await winbackOf(page, admitted)).toMatchObject({ status: 'accepted', refusal: null });
  const dialog = await open(page, admitted, locale, copy[locale].careReactivate);
  await dialog.getByRole('button', { name: copy[locale].careReactivate, exact: true }).click();
  await expect(dialog).toBeVisible(); expect((await state(admitted)).status).toBe('cancelled');
  await dialog.getByLabel(copy[locale].careConfirmed).check(); await confirm(dialog, copy[locale].careReactivate);
  expect((await state(admitted)).status).toBe('active');

});
test('operator escalation uses configured recipients and narrow captured fields', async ({ page }) => {
  const operator = await portalOperator(page, market.defaultLocale);
  const { email } = (await owner.query('SELECT email FROM public.platform_human_principals WHERE principal_id=$1', [operator])).rows[0];
  const recipients = createPostgresNotificationRecipientsPort({ connectionString: material.runtimeUrl }, { operatorId: operator });
  try {
    for (const address of [email, `second-${email}`]) await recipients.createNotificationRecipient({ email: address, name: null, notification_type: 'commerce_payment_critical', active: true });
    const f = await purchase(page), obligation = await failedRenewal(f); await runCare(market.defaultLocale);
    const captured = (await messages()).filter(row => row.kind === 'operator_escalation' && row.caseId === obligation.caseId);
    expect(captured.length).toBe(2);
    for (const message of captured) { expect(message.token).toBeUndefined(); expect(message.recoveryUrl).toBeUndefined(); expect(message.body).toContain(String(obligation.caseId)); }
    await page.goto(routes.admin[market.defaultLocale]);
    const customer = page.locator('form').filter({ has: page.locator('[name=customerRef]') }).filter({ hasNot: page.locator('[name=caseRef]') }).last();
    await customer.locator('[name=customerRef]').fill(f.clientId); await customer.getByRole('button', { name: copy[market.defaultLocale].read, exact: true }).click();
    await expect(customer.locator('.action-result')).toContainText(String(obligation.caseId));
    const pl = isPolish(market.defaultLocale), dunning = page.getByTestId('admin-dunning-view');
    await page.getByTestId('admin-tab-dunning').click();
    const link = dunning.locator('li').filter({ hasText: obligation.operationId })
      .getByRole('link', { name: pl ? 'Otwórz sprawę płatności' : 'Open payment case' });
    await owner.query('UPDATE public.platform_communication_operators SET active=false WHERE principal_id=$1', [operator]);
    await link.click();
    await expect(dunning.getByRole('alert')).toContainText(pl ? 'uprawnienia' : 'access');
    await owner.query('UPDATE public.platform_communication_operators SET active=true WHERE principal_id=$1', [operator]);
    await page.reload();
    await expect(dunning).toContainText(String(obligation.caseId));
    const issue = dunning.getByRole('button', { name: pl ? 'Zleć wysłanie linku' : 'Queue recovery link' });
    await issue.click();
    await expect(dunning).toContainText(pl ? 'Link już istnieje' : 'A link already exists');
    await page.reload();
    await expect(dunning).toContainText(pl ? 'Link już istnieje' : 'A link already exists');
    await expect(issue).toHaveCount(0);
    expect((await owner.query("SELECT id FROM public.subscription_dunning_notifications WHERE case_id=$1 AND notification_kind='payment_recovery'",
      [obligation.caseId])).rows).toHaveLength(1);
    const list = await recipients.listNotificationRecipients({ notification_type: 'commerce_payment_critical' });
    await recipients.updateNotificationRecipient({ recipientId: list.recipients[0]!.id, active: false });
    const second = await purchase(page), next = await failedRenewal(second); await runCare(market.defaultLocale);
    expect((await messages()).filter(row => row.kind === 'operator_escalation' && row.caseId === obligation.caseId)).toHaveLength(2);
    expect((await messages()).filter(row => row.kind === 'operator_escalation' && row.caseId === next.caseId)).toHaveLength(1);
    // Move these verified fixtures outside the price-readiness window for other tests.
    await owner.query("UPDATE public.commerce_orders SET created_at=created_at-interval '1 day' WHERE id=ANY($1::uuid[])",
      [[f.orderRef, second.orderRef]]);
  } finally { await recipients.close(); }
});



async function pendingCheckout(page: Page, locale: Locale, mode: 'one_time' | 'subscription' = 'one_time', existingEmail?: string, line2?: string, minimumUnits = 1) {
  const config = configurations[material.id]!, email = existingEmail ?? `portal-${randomUUID()}@example.test`;
  if (!existingEmail) {
    const accounts = createPostgresAccountLinkStore({ connectionString: material.runtimeUrl });
    try { await accounts.createAccount({ email, principalId: randomUUID(), acquisitionSource: 'local-demonstration', lifecycleStage: 'customer' }); } finally { await accounts.close(); }
  }
  const input = { locale, configuration: config.id, email, ...(line2 ? {line2} : {}), country: config.market.country,
    firstName: 'Example', lastName: 'Buyer', phone: '000000000', line1: '1 Example Lane', city: 'Example City', postalCode: '00000',
    termsAccepted: true, termsRevision: config.legal.revision, ...(mode === 'subscription' ? { acquisitionCapability: 'subscription-acquisition.v1' } : {}),
    cart: { schemaVersion: 1, configuration: config.id, mode, cadenceDays: mode === 'subscription' ? config.offer.defaultCadenceDays : null,
      lines: [{ sku: config.offer.products[0]!.sku, quantity: Math.max(config.offer.minUnits, minimumUnits) }] } };
  const quote = await call(page, 'offer.validate', input); expect(quote.ok).toBe(true);
  const created = await call(page, 'checkout.create', { ...input, ...quote.value.renewalNotice, quoteAcceptance: quote.value?.quoteAcceptance, expectedTotal: quote.value?.expectedTotal });
  expect(created.ok, created.code).toBe(true);
  return { email, orderRef: created.value.orderRef as string, token: created.value.token as string };
}
async function attemptRows(orderRef: string): Promise<number> {
  return (await owner.query('SELECT count(*)::int AS n FROM public.payment_simulator_attempts a JOIN public.commerce_settlement_intents i ON i.id=a.settlement_intent_id WHERE i.order_id=$1', [orderRef])).rows[0].n;
}
const stateLine = (page: Page) => page.locator(`main [${storefrontAnchor.attribute.state}]`);
/** The page as a browser reports a hidden tab: the visibility state and its event. */
async function hidePage(page: Page) {
  await page.evaluate(() => { Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' }); document.dispatchEvent(new Event('visibilitychange')); });
}
async function showPage(page: Page) {
  await page.evaluate(() => { Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' }); document.dispatchEvent(new Event('visibilitychange')); });
}
/** Every status request the page itself makes (not the test's own calls), with when it started. */
function statusReads(page: Page) {
  const reads: Array<{ at: number; path: 'recovery' | 'payment' | 'read' }> = [];
  page.on('request', request => {
    const operation = /\/api\/actions\/checkout\.(recovery|payment|read)$/.exec(new URL(request.url()).pathname)?.[1] as 'recovery' | 'payment' | 'read' | undefined;
    if (operation && (operation === 'read' || request.postDataJSON()?.action === 'inspect')) reads.push({ at: Date.now(), path: operation });
  });
  return reads;
}
/**
 * The page clock drives the status re-read's gap timer: installed before the page loads. `advance` moves it only once
 * no checkout request of the page is open, so the gap after the read that just finished is armed; `idle` waits for that.
 */
async function pageClock(page: Page) {
  await page.clock.install();
  let open = 0;
  page.on('request', request => { if (request.url().includes('/api/actions/checkout.')) open += 1; });
  const closed = (request: { url(): string }) => { if (request.url().includes('/api/actions/checkout.')) open -= 1; };
  page.on('requestfinished', closed); page.on('requestfailed', closed);
  const idle = async () => { await expect.poll(() => open).toBe(0); await page.waitForTimeout(150); await expect.poll(() => open).toBe(0); };
  return { idle, advance: async (ms: number) => { await idle(); await page.clock.runFor(ms); } };
}
async function provisionCommerce(principal: string) {
  // The database owner provisions these durable rows. No host or installer writer exists.
  await owner.query("INSERT INTO public.commerce_operators(id,label) VALUES($1,'Demonstration administrator') ON CONFLICT DO NOTHING", [principal]);
}
async function portalOperator(page: Page, locale: Locale, role: 'admin' | 'distributor' = 'admin', provision = true) {
  let root = (await owner.query(`SELECT p.principal_id,p.email FROM public.platform_human_principals p
    JOIN public.platform_human_memberships m USING(principal_id) WHERE m.role='admin' AND m.membership_state='active' LIMIT 1`)).rows[0];
  if (!root) {
    const identity = createPostgresOperatorIdentityStore({ connectionString: material.ownerUrl });
    const email = `portal-root-${randomUUID()}@example.test`;
    try { const result = await identity.bootstrapFirstAdministrator({ email }); root = { principal_id: result.principalId, email }; } finally { await identity.close(); }
    await signIn(page, root.email, locale, undefined, true);
  }
  // Each test uses a new native invitation; challenge quotas stay enabled and unchanged.
  const invitations = createDirectOperatorInvitationStore({ connectionString: material.ownerUrl });
  const directory = createDirectOperatorIdentityDirectory({ connectionString: material.ownerUrl });
  const email = `portal-admin-${randomUUID()}@example.test`;
  let principal: string;
  try {
    principal = (await directory.ensurePrincipal({ email, redirectTo: material.baseURL + routes.admin[locale] })).principalId;
    const result = await invitations.issue({ actorPrincipalId: root.principal_id, targetPrincipalId: principal, email, role, ttlSeconds: 600 });
    expect(result.code).toBe('INVITATION_CREATED');
  } finally { await invitations.close(); await directory.close(); }
  if (provision) {
    await provisionCommerce(principal);
    await owner.query('INSERT INTO public.platform_communication_operators(principal_id,active) VALUES($1,true) ON CONFLICT(principal_id) DO UPDATE SET active=true', [principal]);
  }
  await signIn(page, email, locale, undefined, true); await page.goto(routes.admin[locale]);
  return principal;
}
async function operatorDetail(page: Page, orderId: string, locale: Locale) {
  const reader = page.locator('#orders form').filter({ has: page.locator('[name=orderRef]') }).first();
  await reader.locator('[name=orderRef]').fill(orderId.toUpperCase());
  await reader.getByRole('button', { name: copy[locale].read, exact: true }).click();
  const controls = page.locator('[data-order-controls]'); await expect(controls).toContainText(orderId);
  await expect(controls.getByRole('link', { name: copy[locale].orders + ' · ' + orderId, exact: true }))
    .toHaveAttribute('href', routes.admin[locale] + '?order=' + orderId);
  return controls;
}
async function accessible(section: Locator) {
  for (const control of await section.locator('input:visible,textarea:visible,select:visible,button:visible').all()) await expect(control).toHaveAccessibleName(/.+/);
}
/** The signed-in operator refunds this paid order in two parts. The buyer gets one mail for each, also after repeats. */
async function refundInParts(page: Page, f: { email: string; orderRef: string }, locale: Locale) {
  const capture = createPrivateCapture(resolve(material.state, '.context/captured-messages'));
  const config = structuredClone(configurations[material.id]!);
  config.renewal.notices.locale = locale; config.renewal.notices.countryLocales = { ZZ: locale };
  const refunds = async () => {
    await runScheduledRenewal(material.runtimeUrl, config, { publicOrigin: material.baseURL, capture });
    return (await messages()).filter(message => String(message.templateReference).startsWith('template:commerce.order.refund_processed:')
      && String(message.body).includes(f.orderRef)).map(message => { expect(message.recipient).toBe(f.email); return String(message.body); });
  };
  const preview = async (target?: { kind: 'lines'; lines: { sourceOrdinal: number; quantity: number }[] }) =>
    (await call(page, 'operator.refundPreview', { orderRef: f.orderRef, ...(target ? { target } : {}) })).value;
  const amount = (minor: number) => formatCurrencyMinor(minor, { currency: configurations[material.id]!.market.currency, locale });
  const refund = async (offer: { target: unknown; amountMinor: number; refundedMinor: number }) => {
    const input = { orderRef: f.orderRef, ...offer, reason: 'Goodwill', confirmed: true }, key = randomUUID();
    for (const replayed of [false, true]) {
      const answer = await call(page, 'operator.refundOrder', input, key);
      expect(answer).toMatchObject({ ok: true, value: { status: 'settled' } });
      expect(answer.replayed === true).toBe(replayed);
    }
  };
  expect(await refunds()).toEqual([]);
  const whole = await preview();
  const part = await preview({ kind: 'lines', lines: [{ sourceOrdinal: whole.lines[0].sourceOrdinal, quantity: 1 }] });
  await refund(part.offer);
  const [first, ...others] = await refunds();
  expect(others).toEqual([]);
  expect(first).toContain(amount(part.offer.amountMinor));
  const rest = (await preview()).offer;
  if (rest) {
    await refund(rest);
    const sent = await refunds();
    expect(sent).toHaveLength(2);
    expect(sent.find(body => body !== first)).toContain(amount(whole.paidMinor));
  }
  expect(await refunds()).toHaveLength(rest ? 2 : 1);
}
async function checkoutMail(locale: Locale) {
  const config = structuredClone(configurations[material.id]!);
  config.renewal.notices.locale = locale; config.renewal.notices.countryLocales = { ZZ: locale };
  return runCheckoutRecovery({ executor: runtime, config, publicOrigin: material.baseURL,
    capture: createPrivateCapture(resolve(material.state, '.context/captured-messages')) });
}
async function parcel(orderRef: string) {
  await owner.query("INSERT INTO public.fulfillment_ports(port_key,provider_type,routable) VALUES('portal-parcels','simulator',true) ON CONFLICT DO NOTHING");
  const result = await createPostgresFulfillmentShipmentSpinePort(runtime, { portKey: 'portal-parcels' })
    .createShipment({ idempotencyKey: `portal-parcel:${orderRef}`, orderId: orderRef });
  // The external dispatch fixture freezes carrier contact before operator evidence.
  await runtime.query('SELECT public.fulfillment_capture_parcel_contact($1,$2)', [result.shipmentId,
    { schemaVersion: 1, source: 'contact', revision: 1, recipientName: 'Example Buyer', contactEmail: 'parcel@example.test',
      contactPhone: '+12025550143', line1: '1 Example Lane', line2: null, city: 'Example City', postalCode: '00000', country: 'ZZ',
      deliveryInstructions: null, courierInstructions: null, selectedDelivery: { providerKind: configurations[material.id]!.purchase.stock.providerRef,
        carrierKind: 'synthetic-carrier', service: 'synthetic-service', deliveryKind: 'courier' } }]);
  return result;
}
async function issuedInvoice(orderId: string) {
  const config = configurations[material.id]!, providerRef = config.documents.sandbox.providerRef;
  const order = (await runtime.query('SELECT total_amount_minor,currency_code FROM public.commerce_orders WHERE id=$1', [orderId])).rows[0];
  const intent = (await runtime.query('SELECT id FROM public.commerce_settlement_intents WHERE order_id=$1', [orderId])).rows[0].id;
  const total = Number(order.total_amount_minor), currency = String(order.currency_code);
  const proof = { evidenceRef: 'synthetic-money', fingerprint: 'a'.repeat(64), observedAt: new Date().toISOString() };
  const store = createPostgresBillingInvoiceStore(runtime, { seller: { read: async () => ({ kind: 'found',
    seller: { name: 'Synthetic seller', address: { line1: '1 Example Street', postalCode: '00000', city: 'Example' },
      taxIdentifier: { scheme: 'synthetic', value: 'seller' }, bankAccount: null, routingRef: null }, revisionRef: 'seller-v1' }) } });
  const duty = await store.captureDuty({ requestKey: `invoice:${orderId}`, sourceKind: 'paid', sourceId: randomUUID(), orderId,
    occurredAt: proof.observedAt, evidence: { settlementIntentId: intent, amountMinor: total, currency } });
  if ('kind' in duty) throw new Error('portal_invoice_duty_required');
  const buyer=await store.readCapturedBuyer(orderId);
  if(!buyer || !(buyer.name || buyer.companyName))throw Error('starter_invoice_buyer_required');
  await store.installFacts({ dutyId: duty.dutyId, facts: { factRevision: `facts:${orderId}`, policyVersion: 'sandbox-v1',
    refs: { orderId, orderRef: orderId, invoiceRef: `INVOICE/${orderId}` },
    dates: { issueDate: proof.observedAt.slice(0,10), sellDate: proof.observedAt.slice(0,10), handedOverAt: null, paymentCompletedAt: proof.observedAt },
    documentKind: 'sandbox-document', clearanceRequired: false, currency,
    buyer: { ...buyer, name: (buyer.name || buyer.companyName)!, taxIdentifier: buyer.taxId ? {scheme:'synthetic',value:buyer.taxId} : null },
    payment: { intentRef: intent, providerRef: 'sandbox-money', providerPaymentRef: null, amountMinor: total, currency, localSettlementState: 'matched' },
    orderMoney: null, lines: [{ description: 'Synthetic item', quantity: 1, unitNetMinor: total, unitGrossMinor: total,
      totalNetMinor: total, totalTaxMinor: 0, totalGrossMinor: total, taxRateBps: 0, positionKind: 'item',
      catalogTotalGrossMinor: null, discountAllocatedMinor: null, shippingGrossMinor: null, shippingDiscountMinor: null }],
    totalNetMinor: total, totalTaxMinor: 0, totalGrossMinor: total, chargedTotalGrossMinor: total } });
  const sweep = await store.sweep(100); if ('kind' in sweep) throw new Error('portal_invoice_sweep_required');
  const lease = sweep.claims.find(row => row.dutyId === duty.dutyId)!;
  const prepared = await store.prepareFacts(lease); if ('kind' in prepared || prepared.status !== 'ready') throw new Error('portal_invoice_facts_required');
  await store.finishFacts({ ...lease, result: { ...prepared, status: 'ready' } });
  const money = { read: async () => ({ kind: 'observed' as const, status: 'succeeded' as const, amountMinor: total, currency, proof }) };
  expect(await runNativeInvoiceIssueJob({ store, provider: createCapturedPostgresInvoiceProvider(runtime, config.documents.sandbox).provider,
    money, readLocalPayment: () => money.read(), providerRef, orderId })).toMatchObject({ failures: 0 });
  return (await runtime.query('SELECT id FROM public.accounting_documents WHERE order_id=$1', [orderId])).rows[0].id as string;
}

for (const locale of market.locales) {
  test(`${locale}: portal recovery waves retain both links and land on the exact order`, async ({ page, context }) => {
    const f = await pendingCheckout(page, locale);
    // Time-only fixture: the order and intent remain the ones created by checkout.
    await owner.query("UPDATE public.commerce_orders SET created_at=now()-interval '21 hours' WHERE id=$1", [f.orderRef]);
    await owner.query("UPDATE public.commerce_settlement_intents SET created_at=now()-interval '21 hours',updated_at=now()-interval '21 hours' WHERE order_id=$1", [f.orderRef]);
    await checkoutMail(locale); await checkoutMail(locale);
    const captured = (await messages()).filter(row => row.kind === 'checkout_recovery' && row.orderId === f.orderRef);
    expect(captured).toHaveLength(2);
    for (const message of captured) {
      expect(message.locale).toBe(locale); expect(message.recoveryUrl).toBeTruthy();
      await page.goto(String(message.recoveryUrl));
      await expect(page.locator('main')).toContainText(f.orderRef);
      await expect(page.getByRole('button', { name: copy[locale].simulatePaid, exact: true })).toBeVisible();
      expect(new URL(page.url()).searchParams.has('token')).toBe(false); await accessible(page.locator('main'));
    }
    const priorDecline = await page.getByRole('button', { name: copy[locale].simulateDeclined, exact: true }).elementHandle();
    await page.getByRole('button', { name: copy[locale].simulateDeclined, exact: true }).click();
    await expect.poll(() => priorDecline!.evaluate(element => element.isConnected)).toBe(false);
    await expect(page.getByRole('button', { name: copy[locale].simulatePaid, exact: true })).toBeVisible();
    await page.getByRole('button', { name: copy[locale].simulatePaid, exact: true }).click();
    await expect(page.locator('main')).toContainText(copy[locale].recoveryPaid);
    await context.clearCookies();
    for (const message of captured) {
      await page.goto(String(message.recoveryUrl)); await expect(page.locator('main')).toContainText(copy[locale].recoveryPaid);
      await expect(page.getByRole('button', { name: copy[locale].simulatePaid, exact: true })).toHaveCount(0);
    }
    expect((await runtime.query("SELECT count(*)::int AS n FROM public.payment_truth_events e JOIN public.commerce_settlement_intents i ON i.id=e.settlement_intent_id WHERE i.order_id=$1 AND e.outcome='captured'", [f.orderRef])).rows[0].n).toBe(1);
  });


  test(`${locale}: portal expired-checkout notice retains the source order before replacement payment`, async ({ page }) => {
    const f = await pendingCheckout(page, locale);
    await owner.query("UPDATE public.commerce_orders SET created_at=now()-interval '2 hours' WHERE id=$1", [f.orderRef]);
    await owner.query("UPDATE public.fulfillment_inventory_reservations SET created_at=now()-interval '2 hours',expires_at=now()-interval '1 hour' WHERE purchase_order_id=$1", [f.orderRef]);
    await checkoutMail(locale);
    const message = (await messages()).find(row => row.kind === 'checkout_expired' && row.orderId === `order_${f.orderRef}`)!;
    expect(message).toBeTruthy(); expect(message.locale).toBe(locale);
    await page.goto(String(message.recoveryUrl));
    await expect(page.getByRole('button', { name: copy[locale].recoveryPay, exact: true })).toBeVisible();
    await expect(page.locator('main')).toContainText(f.orderRef);
    await expect(page.getByRole('button', { name: copy[locale].recoveryPay, exact: true })).toBeVisible();
    await page.getByRole('button', { name: copy[locale].recoveryPay, exact: true }).click();
    await expect(page.locator('main')).toContainText(copy[locale].recoveryUnavailable);
    await expect(page.getByRole('button', { name: copy[locale].recoveryPay, exact: true })).toHaveCount(0);
    expect((await owner.query('SELECT id FROM public.commerce_orders WHERE recreated_from_order_id=$1', [f.orderRef])).rows).toHaveLength(0);
    expect((await owner.query('SELECT a.id FROM public.payment_simulator_attempts a JOIN public.commerce_settlement_intents i ON i.id=a.settlement_intent_id WHERE i.order_id=$1', [f.orderRef])).rows).toHaveLength(0);
    await expect(page.getByRole('button', { name: copy[locale].simulatePaid, exact: true })).toHaveCount(0);
  });


  test(`${locale}: portal abandoned initial checkout notice cannot activate or pay a subscription`, async ({ page }) => {
    const f = await pendingCheckout(page, locale, 'subscription');
    await owner.query("UPDATE public.commerce_orders SET created_at=now()-interval '3 hours' WHERE id=$1", [f.orderRef]);
    await owner.query("UPDATE public.subscription_activations SET declared_at=now()-interval '3 hours' WHERE order_id=$1", [f.orderRef]);
    await checkoutMail(locale);
    const message = (await messages()).find(row => row.kind === 'checkout_expired' && row.orderId === `order_${f.orderRef}`)!;
    expect(message).toBeTruthy(); await page.goto(String(message.recoveryUrl));
    await expect(page.locator('main')).toContainText(f.orderRef);
    await expect(page.getByRole('button', { name: copy[locale].recoveryPay, exact: true })).toBeVisible();
    await page.getByRole('button', { name: copy[locale].recoveryPay, exact: true }).click();
    await expect(page.locator('main')).toContainText(copy[locale].recoveryUnavailable);
    await expect(page.getByRole('button', { name: copy[locale].recoveryPay, exact: true })).toHaveCount(0);
    expect((await owner.query('SELECT id FROM public.commerce_orders WHERE recreated_from_order_id=$1', [f.orderRef])).rows).toHaveLength(0);
    expect((await owner.query('SELECT a.id FROM public.payment_simulator_attempts a JOIN public.commerce_settlement_intents i ON i.id=a.settlement_intent_id WHERE i.order_id=$1', [f.orderRef])).rows).toHaveLength(0);
    await expect(page.getByRole('button', { name: copy[locale].simulatePaid, exact: true })).toHaveCount(0);
    expect((await runtime.query('SELECT state,subscription_id FROM public.subscription_activations WHERE order_id=$1', [f.orderRef])).rows[0]).toEqual({ state: 'compensated', subscription_id: null });
    expect((await runtime.query("SELECT count(*)::int AS n FROM public.outbox_events WHERE aggregate_id=$1 AND event_type='commerce.order.cancelled'", [f.orderRef])).rows[0].n).toBe(0);
  });

  test(`${locale}: portal signed-in recovery selects owned pending checkout and sends no mail`, async ({ page, context }) => {
    const f = await pendingCheckout(page, locale);
    const second = await pendingCheckout(page, locale, 'subscription');
    expect((await call(page, 'checkout.recoveryStart', { orderRef: f.orderRef })).code).toBe('customer_session_required');
    await signIn(page, f.email, locale);
    const before = (await runtime.query('SELECT count(*)::int AS n FROM public.outbox_events')).rows[0].n;
    const result = await call(page, 'checkout.recoveryStart', { orderRef: f.orderRef }); expect(result.ok).toBe(true);
    expect(result.value.recoverable).toBe(true);
    expect((await runtime.query('SELECT count(*)::int AS n FROM public.outbox_events')).rows[0].n).toBe(before);
    const again = await call(page, 'checkout.recoveryStart', { orderRef: f.orderRef }); expect(again.value.token === result.value.token).toBe(false);
    expect((await call(page, 'checkout.read', { token: result.value.token })).ok).toBe(true);
    const foreign = await call(page, 'checkout.recoveryStart', { orderRef: second.orderRef }); expect(foreign.value.recoverable).toBe(false);
    const card = page.locator(`[data-order="${f.orderRef}"]`); await expect(card).toBeVisible(); await accessible(card);
    await card.getByRole('button', { name: copy[locale].completeOrderPayment, exact: true }).click();
    await expect(page).toHaveURL(new RegExp(routes.completion[locale]));
    if (scaffoldUnderTest()) {
      const reference = page.locator('main [data-order-ref]');
      await expect(reference).toBeVisible();
      await expect(reference).toHaveAttribute('data-full-order-ref', f.orderRef);
      await expect(reference).toHaveText(f.orderRef.slice(0, 8));
    } else await expect(page.locator('main').getByText(f.orderRef, { exact: true })).toBeVisible();
    await context.clearCookies(); await signIn(page, second.email, locale);
    const initial = (await runtime.query('SELECT id FROM public.subscription_activations WHERE order_id=$1', [second.orderRef])).rows[0].id;
    expect((await call(page, 'checkout.recoveryStart', { subscriptionRef: initial })).value.recoverable).toBe(true);
  });

  test(`${locale}: portal profile edit normalizes, preserves failed drafts and replays current state`, async ({ page }) => {
    const f = await preferencesCustomer(page, locale);
    const section = page.locator('[data-profile-editor]'); await expect(section.locator('form')).toBeVisible(); await accessible(section);
    await expect(section).toContainText(f.email); await expect(section.locator('[name=email]')).toHaveCount(0);
    await section.locator('[name=firstName]').fill('  Example   Name '); await section.locator('[name=lastName]').fill('');
    await section.locator('[name=phone]').fill('(202) 555-0143');
    await section.getByRole('button', { name: copy[locale].save, exact: true }).click();
    await expect(section.locator('[name=firstName]')).toHaveValue('Example Name');
    await expect(section.locator('[name=phone]')).toHaveValue('+12025550143');
    const save = section.getByRole('button', { name: copy[locale].save, exact: true });
    await section.locator('[name=firstName]').fill('x');
    await page.evaluate(() => {
      crypto.getRandomValues = () => { throw new Error('Entropy unavailable'); };
    });
    try { await save.press('Enter'); }
    finally { await page.evaluate(() => Reflect.deleteProperty(crypto, 'getRandomValues')); }
    await expect(section.locator('.action-result')).toContainText('starter_browser_identifier_unavailable');
    await expect(section.locator('[name=firstName]')).toHaveValue('x');
    await expect(section.locator('.action-result')).toBeFocused();
    await save.press('Enter');
    await expect(section.locator('.action-result')).toContainText('starter_input_invalid');
    await expect(section.locator('[name=firstName]')).toHaveValue('x');
    await expect(section.locator('.action-result')).toBeFocused();
    const outside = page.getByRole('link', { name: copy[locale].account, exact: true }).first();
    await stubFirst(page, '**/api/actions/account.profile', async route => {
      await expect(section.locator('[name=phone]')).toBeDisabled();
      await outside.focus();
      await route.continue();
    });
    await save.press('Enter');
    await expect(section.locator('.action-result')).toContainText('starter_input_invalid');
    await expect(outside).toBeFocused();
    expect((await call(page, 'account.profile', { email: 'different@example.test' })).code).toBe('starter_input_invalid');
    const key = randomUUID(); expect((await call(page, 'account.profile', { firstName: 'Recorded' }, key)).ok).toBe(true);
    expect((await call(page, 'account.profile', { firstName: 'Current', phone: null })).ok).toBe(true);
    expect((await call(page, 'account.profile', { firstName: 'Recorded' }, key)).value.profile.firstName).toBe('Current');
    await page.reload(); await expect(section.locator('[name=firstName]')).toHaveValue('Current');
    await expect(section.locator('[name=phone]')).toHaveValue('');
  });

  test(`${locale}: portal exception transfer keeps its owner and deadline until acceptance`, async ({ page, browser }) => {
    const { orderRef } = await purchase(page);
    const pl = isPolish(locale);
    const second = await browser.newPage({ baseURL: material.baseURL });
    const restricted = await browser.newPage({ baseURL: material.baseURL });
    const firstId = await portalOperator(page, locale);
    const secondId = await portalOperator(second, locale);
    await portalOperator(restricted, locale, 'distributor');
    const target = routes.admin[locale] + '?exceptions=order&caseId=' + orderRef;
    const held = await call(page, 'operator.hold', { orderRef, reason: 'manual_support' });
    expect(held.ok).toBe(true);
    const reference = 'hold:' + held.value.hold.id;
    const read = { scope: { kind: 'order', id: orderRef } };
    const card = (session: Page) => session.getByRole('article').filter({ hasText: reference });
    const revisions = async () => (await owner.query(
      'SELECT count(*)::int AS n FROM public.support_assignment_revisions WHERE store_id=$1 AND reference=$2',
      [material.id, reference])).rows[0].n;
    try {
      await page.goto(target);
      await expect(card(page)).toContainText(pl ? 'zewnętrznym zgłoszeniu' : 'external ticket');
      await expect(card(page).getByRole('button')).toHaveCount(0);
      expect((await call(page, 'operator.exceptionsAssign', {
        reference, occurrenceId: randomUUID(), expectedRevision: 1, action: 'claim',
      })).ok).toBe(false);
      expect(await revisions()).toBe(0);
      await owner.query('INSERT INTO public.support_assignment_roster(store_id,lead_id,supervisor_id) VALUES($1,$2,$3)',
        [material.id, firstId, secondId]);
      await page.reload();
      await expect(card(page).getByRole('alert')).toContainText(pl ? 'Nieznany właściciel' : 'Ownership unknown');
      const pending = (await call(page, 'operator.exceptionsList', read)).value.items
        .find((row: { reference: string }) => row.reference === reference);
      await expect(card(page)).toContainText((pl ? 'Termin źródłowy UTC ' : 'Source target UTC ') + pending.dueAt);
      await expect(card(page).getByRole('button')).toHaveCount(0);
      expect(await revisions()).toBe(0);
      const config = structuredClone(configurations[material.id]!);
      config.renewal.subscriptionCare.enabled = false;
      expect(await runScheduledCare(material.runtimeUrl, config)).toEqual({ kind: 'refused', code: 'disabled' });
      await page.reload();
      const claim = card(page).getByRole('button', { name: pl ? 'Przejmij' : 'Claim', exact: true });
      await expect(claim).toBeVisible();
      const due = await card(page).locator('time').first().innerText();
      const current = (await call(page, 'operator.exceptionsList', read)).value;
      const { occurrenceId, revision } = current.items.find((row: { reference: string }) => row.reference === reference).assignment;
      const email = (id: string) => current.staff.members.find((member: { principalId: string }) => member.principalId === id).email;
      const responsible = (id: string) => (pl ? 'Odpowiada ' : 'Responsible operator ') + email(id);
      await expect(card(page)).toContainText(responsible(firstId));
      expect((await call(restricted, 'operator.exceptionsList', read)).code).toBe('operator_required');
      expect((await call(restricted, 'operator.exceptionsAssign', {
        reference, occurrenceId, expectedRevision: revision, action: 'claim',
      })).code).toBe('operator_required');
      expect(await revisions()).toBe(1);
      await claim.click();
      await card(page).getByRole('combobox').selectOption(secondId);
      await card(page).getByRole('button', { name: pl ? 'Przekaż' : 'Transfer' }).click();
      await expect(card(page)).toContainText((pl ? 'przyjęcia przez ' : 'accepted by ') + email(secondId));
      await second.goto(target);
      await expect(card(second)).toContainText(responsible(firstId));
      await expect(card(second).locator('time').first()).toHaveAttribute('datetime', due);
      await stubFirst(second, '**/api/actions/operator.exceptionsAssign', async route => {
        expect((await (await route.fetch()).json()).ok).toBe(true);
        await route.abort();
      });
      await card(second).getByRole('button', { name: pl ? 'Przyjmij' : 'Accept', exact: true }).click();
      await expect(second.getByRole('alert')).toContainText(pl ? 'Nie potwierdzono' : 'Change unconfirmed');
      await stubFirst(second, '**/api/actions/operator.exceptionsList', route => route.abort());
      await second.reload();
      await expect(second.getByRole('alert')).toContainText(pl ? 'Nieznany właściciel' : 'Ownership unknown');
      await expect(card(second)).toHaveCount(0);
      await withFreshHost(async baseURL => {
        for (const session of [second, page]) {
          await session.goto(baseURL + target);
          await expect(card(session)).toContainText(responsible(secondId));
          await expect(card(session).locator('time').first()).toHaveAttribute('datetime', due);
          await card(session).locator('summary').click();
          await expect(card(session).locator('details time')).toHaveAttribute('datetime', due);
          await expect(card(session).getByRole('listitem').filter({ hasText: pl ? 'Przyjęcie przez' : 'Accepted by' })).toHaveCount(1);
        }
        const later = new Date(Date.parse(due) + 3_600_000).toISOString().slice(0, 16);
        await card(second).locator('[name=dueAt]').fill(later);
        await card(second).locator('[name=reason]').fill('Waiting on carrier');
        await card(second).getByRole('button', { name: pl ? 'Przedłuż termin' : 'Extend deadline' }).click();
        await expect(card(second).locator('time').first()).toHaveAttribute('datetime', later + ':00.000Z');
        await expect(card(second).locator('details time')).toHaveAttribute('datetime', due);
        await expect(card(second).locator('details')).toContainText('Waiting on carrier');
      });
      expect(await revisions()).toBe(5);
      const updated = (await call(page, 'operator.exceptionsList', read)).value.items.find(
        (item: { reference: string }) => item.reference === reference);
      expect(Date.parse(updated.dueAt)).toBe(Date.parse(updated.assignment.dueAt));
      expect((await call(second, 'operator.release', { holdRef: held.value.hold.id })).ok).toBe(true);
      await page.goto(target);
      await expect(page.getByText(pl ? 'Brak wyjątków na tej stronie.' : 'No exceptions on this page.')).toBeVisible();
      const orderLink = page.locator('a[href="?order=' + orderRef + '"]');
      await expect(orderLink).toBeVisible();
      await orderLink.click();
      await expect(page.getByRole('link', { name: pl ? 'Sprawdź wyjątki' : 'Review exceptions' }).first()).toBeVisible();
      await page.goBack();
      await expect(orderLink).toBeVisible();
    } finally {
      await owner.query('DELETE FROM public.support_assignment_roster WHERE store_id=$1 AND lead_id=$2', [material.id, firstId]);
      await Promise.all([second.close(), restricted.close()]);
    }
  });

  test(`${locale}: portal shift access follows the active administrator and keeps one internal handover`, async ({ page, browser }) => {
    const { orderRef, email } = await purchase(page);
    const pl = isPolish(locale);
    const note = 'Private courier investigation';
    const escalation = 'Await warehouse confirmation';
    const writer = await browser.newPage({ baseURL: material.baseURL });
    const reader = await browser.newPage({ baseURL: material.baseURL });
    const restricted = await browser.newPage({ baseURL: material.baseURL });
    const target = routes.admin[locale] + '?order=' + orderRef;
    try {
      const first = await portalOperator(writer, locale, 'admin', false);
      const drawer = writer.getByTestId('oms-order-drawer');
      const form = drawer.getByTestId('oms-note-form');
      await writer.goto(target);
      await expect(form.getByRole('textbox')).toBeDisabled();
      await expect(form.getByRole('button')).toBeDisabled();
      await expect(drawer).toContainText(pl ? 'Diagnostyka' : 'Diagnostics');
      const commands = [
        ['operator.omsAddNote', { orderId: orderRef, note, visibility: 'internal', locale }],
        ['operator.hold', { orderRef, reason: 'manual_support', note: escalation, locale }],
      ] as const;
      const denied = async (operator: Page) => {
        for (const [operation, input] of commands)
          expect((await call(operator, operation, input)).code).toBe('operator_required');
      };
      await denied(writer);
      const access = writer.getByTestId('admin-diagnostics-view');
      async function checkAccess() {
        await writer.goto(routes.admin[locale]);
        await writer.getByTestId('admin-tab-diagnostics').click();
        await expect(access).toContainText(first);
        await expect(access).toContainText(pl ? 'Zaproszenia · tak / Odbieranie dostępu · tak' : 'Invitations · yes / Access removal · yes');
        await expect(access).toContainText(pl ? 'Zwroty w trybie live · nie' : 'Live return refunds · no');
        await expect(access).toContainText(pl ? 'Operator powiadomień: nie' : 'Notification operator: no');
      }
      await checkAccess();
      await expect(access).toContainText(pl ? 'Blokady zamówień · nie' : 'Order holds · no');
      await expect(access).toContainText(pl ? 'administratora bazy danych' : 'database owner');
      const meta = (await call(writer, 'operator.workspaceMetadata', {})).value;
      const retry = meta.capabilities.dunningRetry;
      await expect(access).toContainText(pl ? 'Ponawianie płatności za odnowienie · ' + (retry ? 'tak' : 'nie')
        : 'Renewal retry · ' + (retry ? 'yes' : 'no'));
      expect(meta.operator).toMatchObject({ principalId: first, role: 'admin' });
      const principal = await owner.query(`SELECT principal_id FROM public.platform_human_principals p
        JOIN public.platform_human_memberships m USING(principal_id)
        WHERE p.email=$1 AND m.role='admin' AND m.membership_state='active'
          AND NOT EXISTS (SELECT 1 FROM public.platform_control_operators o WHERE o.principal_id=p.principal_id)`, [meta.operator.email]);
      expect(principal.rows).toEqual([{ principal_id: first }]);
      await provisionCommerce(first);
      await checkAccess();
      await expect(access).toContainText(pl ? 'Blokady zamówień · tak' : 'Order holds · yes');
      await expect(access).toContainText(pl ? 'Notatki do zamówień: tak' : 'Order notes: yes');
      await writer.goto(target);
      const noteRequest = writer.waitForRequest(r => r.url().endsWith('/operator.omsAddNote'));
      await form.getByRole('textbox').fill(note);
      await form.getByRole('button').click();
      await expect(drawer.getByTestId('oms-timeline')).toContainText(note);
      await drawer.getByRole('button', { name: copy[locale].hold, exact: true }).click();
      const decision = drawer.getByTestId('oms-decision');
      await decision.getByRole('combobox').selectOption('manual_support');
      await decision.getByRole('textbox').fill(escalation);
      await decision.getByRole('checkbox').check();
      const holdRequest = writer.waitForRequest(r => r.url().endsWith('/operator.hold'));
      await decision.locator('button[type=submit]').click();
      await expect(drawer.getByTestId('oms-timeline')).toContainText('hold_created');

      const second = await portalOperator(reader, locale);
      expect(second).not.toBe(first);
      expect((await call(reader, 'operator.systemDiagnostics', { expectedPrincipalId: second })).value.access)
        .toMatchObject({ mode: 'postgres', omsAddNote: true, notificationOperator: true });
      expect((await call(reader, 'operator.systemDiagnostics', { expectedPrincipalId: 'invalid' })).code).toBe('starter_input_invalid');
      expect((await call(reader, 'operator.systemDiagnostics', { expectedPrincipalId: first })).code).toBe('operator_required');
      await portalOperator(restricted, locale, 'distributor');
      await denied(restricted);
      const invitations = createDirectOperatorInvitationStore({ connectionString: material.ownerUrl });
      try { await invitations.remove({ actorPrincipalId: second, targetPrincipalId: first }); }
      finally { await invitations.close(); }
      await denied(writer);
      for (const request of await Promise.all([noteRequest, holdRequest])) {
        const key = request.headers()['idempotency-key']!;
        expect(key).toBeTruthy();
        expect((await call(writer, request.url().split('/').at(-1)!, request.postDataJSON(), key)).code).toBe('operator_required');
      }
      await writer.close();
      await reader.goto(target);
      const timeline = reader.getByTestId('oms-timeline');
      await expect(timeline).toContainText(note);
      await expect(timeline).toContainText('hold_created');
      const { order } = (await call(reader, 'operator.omsGetOrderDetail', { orderId: orderRef })).value;
      expect(order.holds).toMatchObject([{ reason: 'manual_support', note: escalation, status: 'active' }]);
      expect(order.operations.filter((op: { type: string }) => op.type === 'support_note'))
        .toMatchObject([{ actorUserId: first, payload: { note, visibility: 'internal' } }]);
      expect(order.operations).toContainEqual(expect.objectContaining({ type: 'hold_created', actorUserId: first, holdId: order.holds[0].id }));
      await signIn(page, email, locale);
      const buyer = await call(page, 'account.orders', { orderRef });
      expect(buyer.value.order.orderId).toBe(orderRef);
      expect(JSON.stringify(buyer.value)).not.toContain(note);
      expect(JSON.stringify(buyer.value)).not.toContain(escalation);
      await expect(page.locator(`[data-order="${orderRef}"]`)).toBeVisible();
      await expect(page.locator('main')).not.toContainText(note);
    } finally { await Promise.all([writer.close(), reader.close(), restricted.close()]); }
  });

  test(`${locale}: portal request survives lost acknowledgement and staff handoff`, async ({ page, browser }) => {
    await preferencesCustomer(page, locale);
    await page.goto(routes.support[locale]);
    const panel = page.locator('[data-support-requests]');
    const submit = panel.getByRole('button', { name: isPolish(locale) ? 'Poproś o eksport danych' : 'Request data export' });
    await expect(submit).toBeEnabled();
    let reference = '';
    await stubFirst(page, '**/api/actions/account.support', async route => {
      const response = await route.fetch();
      reference = (await response.json()).value.requests[0].requestId;
      await route.abort();
    });
    await submit.click();
    await expect(panel).toContainText(isPolish(locale) ? 'Brak potwierdzenia' : 'No confirmation');
    expect(reference).toBeTruthy();
    await submit.click();
    await expect(panel).toContainText(reference);
    const operator = await browser.newPage({ baseURL: material.baseURL });
    try {
      await portalOperator(operator, locale);
      await operator.getByTestId('admin-tab-privacy').click();
      const queue = operator.locator('[data-support-queue]');
      await queue.getByRole('textbox', { name: isPolish(locale) ? 'Numer zgłoszenia' : 'Request reference', exact: true }).fill(reference);
      await queue.getByRole('button', { name: isPolish(locale) ? 'Szukaj lub odśwież' : 'Find or refresh' }).click();
      const row = queue.locator('li').filter({ hasText: reference });
      await row.getByRole('button', { name: isPolish(locale) ? 'Zapisz przekazanie' : 'Record handoff' }).click();
      const status = isPolish(locale) ? 'Obsługa przekazała' : 'Staff forwarded';
      await expect(row).toContainText(status);
      await page.reload();
      await expect(panel.locator('p').filter({ hasText: reference })).toContainText(status);
      expect((await call(page, 'account.support', { action: 'list' })).value.requests).toHaveLength(1);
    } finally { await operator.close(); }
  });

  test(`${locale}: refusing erasure removes the outstanding action and updates both receipts`, async ({ page, browser }) => {
    await preferencesCustomer(page, locale);
    const reference = (await call(page, 'account.support', { action: 'erasure' })).value.requests[0].requestId;
    const operator = await browser.newPage({ baseURL: material.baseURL });
    try {
      await portalOperator(operator, locale);
      await operator.getByTestId('admin-tab-privacy').click();
      const view = operator.getByTestId('admin-privacy-view');
      const queue = view.locator('[data-support-queue]');
      const outstanding = view.locator(':scope > ul > li').filter({ hasText: reference });
      await expect(outstanding).toContainText('pending');
      await queue.getByRole('textbox', { name: isPolish(locale) ? 'Numer zgłoszenia' : 'Request reference', exact: true }).fill(reference);
      const refresh = queue.getByRole('button', { name: isPolish(locale) ? 'Szukaj lub odśwież' : 'Find or refresh' });
      await refresh.click();
      const row = queue.locator('li').filter({ hasText: reference });
      await row.getByRole('button', { name: isPolish(locale) ? 'Zapisz odmowę' : 'Record refusal' }).click();
      const status = isPolish(locale) ? 'Obsługa odrzuciła' : 'Staff declined';
      await expect(row).toContainText(status);
      await expect(outstanding).toHaveCount(0);
      await refresh.click();
      await expect(refresh).toBeEnabled();
      await expect(row).toContainText(status);
      await expect(outstanding).toHaveCount(0);
      await page.goto(routes.support[locale]);
      await expect(page.locator('[data-support-requests] p').filter({ hasText: reference })).toContainText(status);
    } finally { await operator.close(); }
  });

  test(`${locale}: portal uppercase order URL keeps the address receipt on reload`, async ({ page }) => {
    const f = await pendingCheckout(page, locale);
    await signIn(page, f.email, locale);
    await page.goto(routes.invoices[locale] + '?orderRef=' + f.orderRef.toUpperCase());
    const panel = page.locator('[data-support-requests]');
    const submit = panel.getByRole('button', { name: isPolish(locale) ? 'Zgłoś zmianę adresu' : 'Request address correction' });
    await submit.click();
    await expect(panel).toContainText(f.orderRef);
    await page.reload();
    await expect(panel).toContainText(f.orderRef);
    await expect(submit).toHaveCount(0);
  });

  test(`${locale}: portal invoice correction records a request without changing the document`, async ({ page, context, browser }) => {
    const f = await pendingCheckout(page, locale);
    expect((await call(page, 'payment.simulate', { orderRef: f.orderRef, token: f.token, outcome: 'captured' })).ok).toBe(true);
    const invoiceId = await issuedInvoice(f.orderRef); await signIn(page, f.email, locale); await page.goto(routes.invoices[locale]);
    const before = (await runtime.query('SELECT to_jsonb(d) AS value FROM public.accounting_documents d WHERE id=$1', [invoiceId])).rows[0].value;
    const reader = page.locator('form').filter({ has: page.locator('[name=orderRef]') }).filter({ hasNot: page.locator('[name=documentRef]') }).first();
    await reader.locator('[name=orderRef]').fill(f.orderRef); await reader.getByRole('button', { name: copy[locale].read, exact: true }).click();
    const form = page.locator('[data-invoice-corrections] form').filter({ has: page.locator('[name=reason]') }); await expect(form).toBeVisible(); await accessible(form);
    await form.locator('[name=reason]').fill('x'); await form.getByRole('button', { name: copy[locale].save, exact: true }).click();
    await expect(form.locator('.action-result')).toContainText('starter_input_invalid'); await expect(form.locator('[name=reason]')).toHaveValue('x');
    await form.locator('[name=reason]').fill('Correct the fictional recipient'); await form.locator('[name=requestedFields]').fill('name, address');
    await stubFirst(page, '**/api/actions/account.invoiceCorrection', async route => {
      const response = await route.fetch();
      await expect(form.locator('[name=note]')).toBeDisabled();
      await route.fulfill({ response });
    });
    await form.getByRole('button', { name: copy[locale].save, exact: true }).click(); await expect(form).toContainText(copy[locale].correctionRecorded);
    await expect(form.getByRole('button', { name: copy[locale].save, exact: true })).toBeDisabled();
    await page.goto(routes.invoices[locale] + '?' + new URLSearchParams({ orderRef: f.orderRef }));
    const documents = page.locator('[data-order-documents]');
    await expect(documents).toContainText(copy[locale].correctionRecorded);
    await expect(documents).toContainText(copy[locale].invoiceBuyer);
    await expect(documents.locator('[name=reason]')).toHaveCount(0);
    const key = randomUUID(), input = { invoiceId, reason: 'Correct the fictional recipient', requestedFields: ['name'] };
    const first = await call(page, 'account.invoiceCorrection', input, key), second = await call(page, 'account.invoiceCorrection', input, key);
    expect(first.ok && second.ok).toBe(true); expect(first.value.eventId).toBe(second.value.eventId);
    const operator = await browser.newPage({ baseURL: material.baseURL });
    try {
      await portalOperator(operator, locale);
      await operator.getByTestId('admin-tab-privacy').click();
      const request = operator.locator('[data-support-queue] li').filter({ hasText: first.value.eventId });
      await expect(request).toContainText(invoiceId);
      const review = request.getByRole('link', { name: isPolish(locale) ? 'Sprawdź fakturę i płatność' : 'Review invoice and payment' });
      await expect(review).toHaveAttribute('href', '?orderTools=' + f.orderRef + '#orders');
      await review.click();
      const lookup = operator.locator('#orders form').filter({ has: operator.getByRole('button', { name: copy[locale].invoiceRequest, exact: true }) });
      await expect(lookup.locator('[name=orderRef]')).toHaveValue(f.orderRef);
      await lookup.getByRole('button', { name: copy[locale].invoiceRequest, exact: true }).click();
      await expect(lookup.locator('.action-result')).toContainText(invoiceId);
    } finally { await operator.close(); }
    expect((await call(page, 'account.read', {})).value.accountEvents.filter((row: { eventType: string }) => row.eventType === 'customer.invoice_correction_requested')).toHaveLength(2);
    expect((await runtime.query('SELECT to_jsonb(d) AS value FROM public.accounting_documents d WHERE id=$1', [invoiceId])).rows[0].value).toEqual(before);
    await owner.query("UPDATE public.accounting_documents SET status='corrected', corrected_at=now() WHERE id=$1", [invoiceId]);
    await page.reload();
    await expect(documents).toContainText(`· ${isPolish(locale) ? 'Skorygowana' : 'Corrected'}`);
    const receipt = copy[locale].correctionRecorded + ' ' + second.value.eventId;
    await expect(documents).toContainText(receipt);
    await expect(documents.locator('[name=reason]')).toHaveCount(0);
    await page.goto(routes.invoices[locale]);
    await reader.locator('[name=orderRef]').fill(f.orderRef); await reader.getByRole('button', { name: copy[locale].read, exact: true }).click();
    await expect(page.locator('[data-invoice-corrections]')).toContainText(receipt);
    await expect(form).toHaveCount(0);
    await context.clearCookies(); const other = await pendingCheckout(page, locale); await signIn(page, other.email, locale);
    expect((await call(page, 'account.invoiceCorrection', input)).code).toBe('starter_invoice_not_found');
  });

  test(`${locale}: portal operator copies and emails a checkout link with native revocation`, async ({ page, context }) => {
    const f = await pendingCheckout(page, locale); await portalOperator(page, locale);
    const panel = await operatorDetail(page, f.orderRef, locale);
    const form = panel.locator('form').filter({ has: page.locator('[name=delivery]') }); await expect(form).toBeVisible(); await accessible(form);
    await form.getByRole('button', { name: copy[locale].paymentLink, exact: true }).click();
    await expect(panel.locator('input[readonly]')).toBeVisible();
    expect((await call(page, 'checkout.read', { token: f.token })).ok).toBe(false);
    const before = (await runtime.query("SELECT count(*)::int AS n FROM public.outbox_events WHERE aggregate_id=$1 AND event_type='commerce.checkout_recovery'", [f.orderRef])).rows[0].n; expect(before).toBe(0);
    await form.locator('[name=delivery]').selectOption('email'); await form.getByRole('button', { name: copy[locale].paymentLink, exact: true }).click();
    await expect(form.locator('.action-result')).toContainText('true');
    await owner.query("UPDATE public.commerce_settlement_intents SET updated_at=now()-interval '2 hours' WHERE order_id=$1", [f.orderRef]);
    await checkoutMail(locale);
    const message = (await messages()).find(row => row.kind === 'checkout_recovery' && row.orderId === f.orderRef)!; expect(message).toBeTruthy();
    await context.clearCookies(); await page.goto(String(message.recoveryUrl)); await expect(page.locator('main')).toContainText(f.orderRef);
    await page.getByRole('button', { name: copy[locale].simulatePaid, exact: true }).click(); await expect(page.locator('main')).toContainText(copy[locale].recoveryPaid);
    await portalOperator(page, locale); expect((await call(page, 'operator.paymentLink', { orderRef: f.orderRef, delivery: 'copy' })).ok).toBe(false);
  });


  test(`${locale}: portal operator completion navigation replaces a different pending purchase`, async ({ page }) => {
    const other = await pendingCheckout(page, locale), issued = await pendingCheckout(page, locale);
    const previous = new URL(routes.completion[locale], material.baseURL); previous.searchParams.set('token', other.token);
    await page.goto(previous.href);
    await expect(page.locator('main')).toContainText(other.orderRef);
    await expect(page.getByRole('button', { name: copy[locale].simulatePaid, exact: true })).toBeVisible();
    await portalOperator(page, locale);
    const panel = await operatorDetail(page, issued.orderRef, locale);
    const form = panel.locator('form').filter({ has: page.locator('[name=delivery]') }); await accessible(form);
    await form.getByRole('button', { name: copy[locale].paymentLink, exact: true }).click();
    const completion = panel.getByRole('link', { name: copy[locale].completion, exact: true });
    await expect(completion).toHaveAccessibleName(copy[locale].completion);
    await completion.click();
    await expect(page.locator('main')).toContainText(issued.orderRef);
    await expect(page.locator('main')).not.toContainText(other.orderRef);
    expect(new URL(page.url()).searchParams.has('token')).toBe(false);
    const payment = page.getByRole('button', { name: copy[locale].simulatePaid, exact: true });
    await expect(payment).toHaveAccessibleName(copy[locale].simulatePaid); await payment.click();
    await expect(page.locator('main')).toContainText(copy[locale].recoveryPaid);
    await expect(page.locator('main')).toContainText(issued.orderRef);
    expect((await runtime.query('SELECT id,status FROM public.commerce_orders WHERE id=ANY($1::uuid[]) ORDER BY id',
      [[issued.orderRef, other.orderRef]])).rows).toEqual([
      { id: issued.orderRef, status: 'paid' }, { id: other.orderRef, status: 'pending_payment' },
    ].sort((a, b) => a.id.localeCompare(b.id)));
  });

  test(`${locale}: portal delayed checkout response cannot replace the displayed issued purchase`, async ({ page }) => {
    const issued = await pendingCheckout(page, locale); await portalOperator(page, locale);
    await page.goto(routes.builder[locale]);
    await page.getByLabel(copy[locale].purchaseMode, { exact: true }).selectOption('one_time');
    await page.getByRole('spinbutton').first().fill(String(configurations[material.id]!.offer.minUnits));
    await page.getByRole('button', { name: copy[locale].addBox, exact: true }).click();
    await page.getByRole('button', { name: copy[locale].checkout, exact: true }).click();
    const buyerEmail = `delayed-${randomUUID()}@example.test`;
    await fillBuyer(page);
    await page.getByLabel(copy[locale].email, { exact: true }).fill(buyerEmail);
    const quoted = page.waitForResponse(row => row.url().endsWith('/api/actions/offer.validate')
      && row.request().postDataJSON().email === buyerEmail);
    await page.getByLabel(copy[locale].email, { exact: true }).blur();
    await (await quoted).finished();
    await expect(page.getByRole('complementary', { name: copy[locale].boxSummary })).toBeVisible();
    await page.getByLabel(copy[locale].termsAccept).check();
    let release!: () => void;
    const gate = new Promise<void>(done => { release = done; });
    let createdStatus = 'not_submitted';
    let received!: (order: string) => void;
    const pending = new Promise<string>(done => { received = done; });
    let finished!: () => void;
    const delivered = new Promise<void>(done => { finished = done; });
    await page.route('**/api/actions/checkout.create', async route => {
      const response = await route.fetch(), body = await response.json();
      createdStatus = body.ok ? 'created' : body.code;
      expect(body.ok, body.code).toBe(true); received(body.value.orderRef);
      await gate; await route.fulfill({ response }); finished();
    });
    await test.step('submit the pending checkout', async () => {
      await page.getByRole('button', { name: copy[locale].placeOrder, exact: true }).click();
      await expect.poll(() => createdStatus).toBe('created');
    });
    const other = await pending;
    await page.locator('footer').getByRole('link', { name: copy[locale].admin, exact: true }).click();
    const panel = await operatorDetail(page, issued.orderRef, locale);
    const form = panel.locator('form').filter({ has: page.locator('[name=delivery]') }); await accessible(form);
    await form.getByRole('button', { name: copy[locale].paymentLink, exact: true }).click();
    await panel.getByRole('link', { name: copy[locale].completion, exact: true }).click();
    await expect(page.locator('main')).toContainText(issued.orderRef);
    const lateResponse = page.waitForResponse(row => row.url().endsWith('/api/actions/checkout.create'));
    await test.step('deliver the late checkout response', async () => {
      release(); await delivered; await (await lateResponse).finished();
    });
    await page.evaluate(() => new Promise<void>(done => requestAnimationFrame(() => done())));
    // The completed response must not replace the active page's reload convenience.
    await expect.poll(() => page.evaluate(configuration => {
      const value = JSON.parse(sessionStorage.getItem(`neutral-store:purchase:v2:${configuration}`) ?? 'null');
      return value?.orderRef;
    }, material.id)).toBe(issued.orderRef);
    const paymentRequest = page.waitForRequest(row => row.url().endsWith('/api/actions/payment.simulate'));
    const payment = page.getByRole('button', { name: copy[locale].simulatePaid, exact: true });
    await expect(payment).toHaveAccessibleName(copy[locale].simulatePaid); await payment.click();
    expect((await paymentRequest).postDataJSON().orderRef).toBe(issued.orderRef);
    await expect(page.locator('main')).toContainText(copy[locale].recoveryPaid);
    expect((await runtime.query('SELECT status FROM public.commerce_orders WHERE id=$1', [issued.orderRef])).rows[0].status).toBe('paid');
    expect((await runtime.query('SELECT status FROM public.commerce_orders WHERE id=$1', [other])).rows[0].status).toBe('pending_payment');
    await page.reload(); await expect(page.locator('main')).toContainText(issued.orderRef);
    await expect(page.locator('main')).toContainText(copy[locale].recoveryPaid);
  });

  test(`${locale}: portal distributor cannot read OMS or mutate and replay catalog drafts and payment links`, async ({ page }) => {
    const f = await pendingCheckout(page, locale); await portalOperator(page, locale);
    expect((await call(page, 'operator.orders', {})).ok).toBe(true);
    expect((await call(page, 'operator.order', { orderRef: f.orderRef })).ok).toBe(true);
    const draftForm = page.locator('#catalogue-drafts form').filter({ has: page.locator('[name=payload]') }); await accessible(draftForm);
    const sent = page.waitForRequest(row => row.url().endsWith('/api/actions/operator.catalogDrafts'));
    const response = page.waitForResponse(row => row.url().endsWith('/api/actions/operator.catalogDrafts'));
    await draftForm.getByRole('button', { name: copy[locale].save, exact: true }).click();
    const created = await (await response).json(); expect(created.ok, created.code).toBe(true);
    const draftRequest = await sent, draftInput = draftRequest.postDataJSON(), draftKey = draftRequest.headers()['idempotency-key']!;
    expect((await call(page, 'operator.catalogDrafts', draftInput, draftKey)).replayed).toBe(true);
    const linkInput = { orderRef: f.orderRef, delivery: 'copy' }, linkKey = randomUUID();
    expect((await call(page, 'operator.paymentLink', linkInput, linkKey)).ok).toBe(true);
    const before = (await call(page, 'operator.catalogDrafts', { action: 'get', draftId: created.value.record.draftId })).value;
    await portalOperator(page, locale, 'distributor');
    for (const [operation, input, key] of [
      ['operator.orders', {}, randomUUID()], ['operator.order', { orderRef: f.orderRef }, randomUUID()],
      ['operator.catalogDrafts', { ...draftInput, draftId: randomUUID() }, randomUUID()],
      ['operator.catalogDrafts', draftInput, draftKey],
      ['operator.paymentLink', linkInput, randomUUID()], ['operator.paymentLink', linkInput, linkKey],
    ] as const) {
      const result = await call(page, operation, input, key);
      expect(result.code, operation).toBe('operator_required'); expect(result.value, operation).toBeUndefined();
    }
    await portalOperator(page, locale);
    expect((await call(page, 'operator.catalogDrafts', { action: 'get', draftId: created.value.record.draftId })).value).toEqual(before);
  });

  test(`${locale}: portal operator expired links revalidate frozen commercial facts`, async ({ page }) => {
    const f = await pendingCheckout(page, locale);
    await owner.query("UPDATE public.commerce_orders SET created_at=now()-interval '2 hours' WHERE id=$1", [f.orderRef]);
    await owner.query("UPDATE public.fulfillment_inventory_reservations SET created_at=now()-interval '2 hours',expires_at=now()-interval '1 hour' WHERE purchase_order_id=$1", [f.orderRef]);
    await checkoutMail(locale); await portalOperator(page, locale);
    const result = await call(page, 'operator.paymentLink', { orderRef: f.orderRef, delivery: 'copy' });
    expect(result.ok, result.code).toBe(true);
    const url = new URL(routes.completion[locale], material.baseURL); url.searchParams.set('token', result.value.token);
    await page.goto(url.href); await expect(page.getByRole('button', { name: copy[locale].recoveryPay, exact: true })).toBeVisible();
    await expect(page.locator('main')).toContainText(f.orderRef);
    // Corrupt only this synthetic frozen money snapshot: the current quote must no longer match it.
    await owner.query("UPDATE public.commerce_orders SET metadata=jsonb_set(metadata,'{quoteSnapshot,quote,totalGross,amountMinor}',to_jsonb(total_amount_minor+1)) WHERE id=$1", [f.orderRef]);
    expect((await call(page, 'operator.paymentLink', { orderRef: f.orderRef, delivery: 'copy' })).code).toBe('starter_checkout_order_changed');
  });

  test(`${locale}: portal operator prepares the first parcel or releases a renewal that waits for one`, async ({ page }) => {
    await owner.query("INSERT INTO public.fulfillment_ports(port_key,provider_type) VALUES('starter-manual','manual') ON CONFLICT DO NOTHING");
    const f = await purchase(page);
    await portalOperator(page, locale);
    const pl = String(locale) === 'pl';
    const form = (panel: Locator, name: string) => panel.locator('form').filter({ has: page.getByRole('button', { name, exact: true }) });
    const panel = await operatorDetail(page, f.orderRef, locale);
    const release = form(panel, pl ? 'Zwolnij odnowienie' : 'Release renewal');
    await expect(release).toBeVisible(); await accessible(release);
    await release.locator('[name=note]').fill('Nothing waits yet'); await release.locator('[name=confirmed]').check();
    const refused = page.waitForResponse('**/api/actions/operator.releaseRenewalHold');
    await release.locator('button[type=submit]').click();
    expect(await (await refused).json()).toMatchObject({ ok: false, code: 'starter_renewal_hold_not_found' });
    const prepare = form(panel, pl ? 'Przygotuj przesyłkę' : 'Prepare parcel');
    await accessible(prepare); await prepare.locator('[name=confirmed]').check();
    const response = page.waitForResponse('**/api/actions/operator.prepareShipment');
    await prepare.locator('button[type=submit]').click();
    const result = await (await response).json(); expect(result.ok, result.code).toBe(true);
    // The refreshed order shows the parcel instead of the two forms, and offers no cancellation that would hold the renewal.
    await expect(panel).toContainText(result.value.fulfillmentOrderId);
    await expect(prepare).toHaveCount(0); await expect(release).toHaveCount(0);
    await expect(form(panel, copy[locale].cancelFulfillment)).toHaveCount(0);
    expect((await runtime.query('SELECT status,port_key FROM public.fulfillment_shipments WHERE order_id=$1', [f.orderRef])).rows)
      .toEqual([{ status: 'created', port_key: 'starter-manual' }]);
    // A refunded order will not be sent, so only the release stays.
    const refunded = await purchase(page);
    expect((await call(page, 'operator.externalRefund', { orderRef: refunded.orderRef, reason: 'Refunded outside', confirmed: true })).ok).toBe(true);
    const after = await operatorDetail(page, refunded.orderRef, locale);
    await expect(form(after, pl ? 'Zwolnij odnowienie' : 'Release renewal')).toBeVisible();
    await expect(form(after, pl ? 'Przygotuj przesyłkę' : 'Prepare parcel')).toHaveCount(0);
  });

  test(`${locale}: portal operator replacement requires confirmation and retains in-flight alignment`, async ({ page }) => {
    const f = await purchase(page), original = await parcel(f.orderRef), before = await state(f);
    const actor = await portalOperator(page, locale);
    const hold = await createPostgresCommerceOmsPort(runtime).createHold({ idempotencyKey: randomUUID(), orderId: f.orderRef,
      actorUserId: actor, reason: 'fulfillment_exception' });
    const panel = await operatorDetail(page, f.orderRef, locale);
    const form = panel.locator('form').filter({ has: page.getByRole('button', { name: copy[locale].requestReplacement, exact: true }) });
    await expect(form).toBeVisible(); await accessible(form); await expect(panel).toContainText('1 Example Lane');
    await form.locator('[name=reason]').selectOption('lost');
    expect((await call(page, 'operator.replacement', { orderRef: f.orderRef, reason: 'lost' })).code).toBe('starter_input_invalid');
    await form.locator('[name=confirmed]').check();
    const sentRequest = page.waitForRequest(row => row.url().endsWith('/api/actions/operator.replacement'));
    const response = page.waitForResponse(row => row.url().endsWith('/api/actions/operator.replacement'));
    await form.getByRole('button', { name: copy[locale].requestReplacement, exact: true }).click();
    const result = await (await response).json(); expect(result.ok, result.code).toBe(true);
    await expect(page.locator('[data-parcel-result]')).toContainText(original.shipmentId);
    expect(result.value.releasedHoldIds).toEqual([hold.hold.id]);
    const replayKey = (await sentRequest).headers()['idempotency-key']!;
    expect((await call(page, 'operator.replacement', { orderRef: f.orderRef, reason: 'lost', confirmed: true }, replayKey)).replayed).toBe(true);
    expect((await call(page, 'operator.replacement', { orderRef: f.orderRef, reason: 'damaged', confirmed: true }, replayKey)).ok).toBe(false);
    const replacement = result.value.replacement.fulfillmentOrderId;
    expect((await runtime.query('SELECT status,replaces_shipment_id FROM public.fulfillment_shipments WHERE id=$1', [replacement])).rows[0]).toEqual({ status: 'created', replaces_shipment_id: original.shipmentId });
    await expect(page.locator('[data-order-controls]')).toContainText(replacement);
    expect((await state(f)).next_cycle_at).toEqual(before.next_cycle_at);
    const key = randomUUID(), request = { orderRef: f.orderRef, reason: 'lost', confirmed: true };
    expect((await call(page, 'operator.replacement', request, key)).ok).toBe(false);
    await expect(page.getByRole('button', { name: /confirm.*deliver|potwierdź.*doręczenie/i })).toHaveCount(0);
  });

  test(`${locale}: portal complete fulfillment cancellation releases only recorded reservations and replays`, async ({ page }) => {
    const f = await pendingCheckout(page, locale);
    expect((await call(page, 'payment.simulate', { orderRef: f.orderRef, token: f.token, outcome: 'captured' })).ok).toBe(true);
    const shipment = await parcel(f.orderRef); await portalOperator(page, locale);
    const panel = await operatorDetail(page, f.orderRef, locale);
    const form = panel.locator('form').filter({ has: page.getByRole('button', { name: copy[locale].cancelFulfillment, exact: true }) }); await expect(form).toBeVisible(); await accessible(form);
    await form.locator('[name=reason]').fill('Cancel this fictional parcel'); await form.locator('[name=confirmed]').check();
    const request = page.waitForRequest(row => row.url().endsWith('/api/actions/operator.cancelFulfillment'));
    await form.getByRole('button', { name: copy[locale].cancelFulfillment, exact: true }).click();
    const sent = await request, key = sent.headers()['idempotency-key']!;
    await expect(page.locator('[data-parcel-result]')).toContainText('cancelled');
    const replay = await call(page, 'operator.cancelFulfillment', { shipmentRef: shipment.shipmentId, reason: 'Cancel this fictional parcel', confirmed: true }, key);
    expect(replay.ok).toBe(true); expect(replay.replayed).toBe(true);
    expect((await call(page, 'operator.cancelFulfillment', { shipmentRef: shipment.shipmentId, reason: 'Changed reason', confirmed: true }, key)).ok).toBe(false);
    expect((await runtime.query('SELECT status FROM public.commerce_orders WHERE id=$1', [f.orderRef])).rows[0].status).toBe('paid');
    expect((await runtime.query("SELECT count(*)::int AS n FROM public.fulfillment_inventory_reservations WHERE purchase_order_id=$1 AND status IN ('held','committed')", [f.orderRef])).rows[0].n).toBe(0);
  });

  async function reviewCancellation(page: Page, orderId: string, reason: string) {
    await page.getByTestId(`oms-open-order-${orderId}`).click();
    const delivery = page.getByTestId('oms-delivery-case');
    const read = page.waitForRequest('**/api/actions/operator.shipment');
    await delivery.getByRole('button').first().click();
    expect((await read).postDataJSON()).toMatchObject({ orderRef: orderId });
    await delivery.getByRole('button', { name: copy[locale].cancelFulfillment, exact: true }).click();
    const form = delivery.getByTestId('oms-parcel-command');
    await form.locator('[name=reason]').fill(reason);
    await expect(form.locator('button[type=submit]')).toBeDisabled();
    await form.getByRole('checkbox').check();
    return form;
  }

  test(`${locale}: shipment operations allow cancelling a manually held parcel without cancelling the paid order`, async ({ page }) => {
    const f = await shipmentSubject(page, locale);
    await portalOperator(page, locale);
    expect((await call(page, 'operator.hold', { orderRef: f.orderRef, reason: 'manual_support' })).ok).toBe(true);
    const form = await reviewCancellation(page, f.orderRef, 'Cancel held parcel');
    await expect(form.getByRole('checkbox')).toHaveAccessibleName(copy[locale].fulfillmentCancelConfirm);
    const response = page.waitForResponse('**/api/actions/operator.cancelFulfillment');
    await form.locator('button[type=submit]').click();
    const sent = await response;
    expect(sent.request().postDataJSON()).toMatchObject({ shipmentRef: f.shipmentRef, scope: 'parcel', confirmed: true });
    expect(await sent.json()).toMatchObject({ ok: true, value: { fulfillmentOrderId: f.shipmentRef, status: 'cancelled' } });
    expect((await runtime.query(`SELECT o.status, h.reason FROM public.commerce_orders o JOIN public.commerce_order_holds h
      ON h.order_id=o.id WHERE o.id=$1 AND h.status='active'`, [f.orderRef])).rows).toEqual([{ status: 'paid', reason: 'manual_support' }]);
  });

  test(`${locale}: portal provider cancellation keeps payment and invoice facts and rejects revoked replay`, async ({ page }) => {
    const f = await pendingCheckout(page, locale);
    expect((await call(page, 'payment.simulate', { orderRef: f.orderRef, token: f.token, outcome: 'captured' })).ok).toBe(true);
    const original = await parcel(f.orderRef), document = await issuedInvoice(f.orderRef), actor = await portalOperator(page, locale);
    const request = { shipmentRef: original.shipmentId, reason: 'Provider confirmed cancellation', confirmed: true, scope: 'order' };
    const stale = await reviewCancellation(page, f.orderRef, request.reason);
    await expect(stale.getByRole('checkbox')).toHaveAccessibleName(copy[locale].fulfillmentCancelConfirm);
    // External provider fixture, matching native dispatch ownership and normalized cancellation evidence.
    await owner.query('INSERT INTO public.fulfillment_dispatch_contexts(shipment_id,contact_revision,provider_ref,withheld) VALUES($1,$2,$3,false)',
      [original.shipmentId, { schemaVersion: 1, source: 'contact', revision: 1 }, configurations[material.id]!.purchase.stock.providerRef]);
    await owner.query("INSERT INTO public.fulfillment_dispatch_refs(request_key,shipment_id,order_id,mode,evidence) VALUES($1,$2,$3,'live','{}')", [randomUUID(), original.shipmentId, f.orderRef]);
    const stock = async () => (await runtime.query('SELECT id,status FROM public.fulfillment_inventory_reservations WHERE purchase_order_id=$1 ORDER BY id', [f.orderRef])).rows;
    const beforeStock = await stock();
    expect((await call(page, 'operator.cancelFulfillment', request)).code).toBe('starter_fulfillment_provider_dispatch_active');
    expect(await stock()).toEqual(beforeStock);
    await owner.query("UPDATE public.fulfillment_dispatch_refs SET status='cancelled' WHERE shipment_id=$1", [original.shipmentId]);
    await owner.query("UPDATE public.fulfillment_shipments SET status='exception' WHERE id=$1", [original.shipmentId]);
    const event = randomUUID();
    await runtime.query('SELECT public.fulfillment_record_observation($1,$2,$3,$4)', [event, original.shipmentId,
      { providerStatus: { primary: 'CANCELLED' }, fact: { occurredAt: '2026-11-03T00:00:00Z' }, correlation: { fulfillmentRef: original.shipmentId } }, '2026-11-10T12:00:00Z']);
    await runtime.query('SELECT public.fulfillment_record_operator_status_evidence($1,$2)', [event, original.shipmentId]);
    const externalOms = createPostgresCommerceOmsPort(runtime);
    const hold = await externalOms.createHold({ idempotencyKey: randomUUID(), orderId: f.orderRef, reason: 'fulfillment_exception', actorUserId: actor });
    expect((await call(page, 'operator.cancelFulfillment', request)).code).toBe('starter_fulfillment_active_hold');
    await externalOms.releaseHold({ idempotencyKey: randomUUID(), holdId: hold.hold.id, actorUserId: actor });
    const facts = async () => ({ money: (await runtime.query('SELECT to_jsonb(i) AS value FROM public.commerce_settlement_intents i WHERE order_id=$1', [f.orderRef])).rows,
      invoice: (await runtime.query('SELECT to_jsonb(d) AS value FROM public.accounting_documents d WHERE id=$1', [document])).rows });
    const before = await facts();
    const staleResponse = page.waitForResponse('**/api/actions/operator.cancelFulfillment');
    await stale.locator('button[type=submit]').click();
    expect(await (await staleResponse).json()).toMatchObject({ ok: false, code: 'starter_fulfillment_stale_parcel' });
    expect(await stock()).toEqual(beforeStock);
    expect((await runtime.query('SELECT status FROM public.commerce_orders WHERE id=$1', [f.orderRef])).rows[0].status).toBe('paid');
    await expect(stale).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('oms-order-drawer')).toHaveCount(0);
    const panel = await operatorDetail(page, f.orderRef, locale);
    const form = panel.locator('form').filter({ has: page.getByRole('button', { name: copy[locale].cancelFulfillment, exact: true }) });
    await expect(form).toBeVisible(); await accessible(form);
    const effect = String(locale) === 'pl' ? /całe opłacone zamówienie.*rezerwacje.*bez zwrotu pieniędzy/ : /entire paid order.*reservations.*without a refund/;
    await expect(form.getByRole('checkbox')).toHaveAccessibleName(effect);
    const current = await reviewCancellation(page, f.orderRef, request.reason);
    await expect(current.getByRole('checkbox')).toHaveAccessibleName(effect);
    const response = page.waitForResponse('**/api/actions/operator.cancelFulfillment');
    await current.locator('button[type=submit]').click();
    const sent = await response;
    expect(sent.request().postDataJSON()).toMatchObject(request);
    expect(await sent.json()).toMatchObject({ ok: true, value: { status: 'cancelled' } });
    expect((await call(page, 'operator.cancelFulfillment', request, sent.request().headers()['idempotency-key']!)).replayed).toBe(true);
    await expect(current).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('oms-order-drawer')).toHaveCount(0);
    // The independently reviewed order portal can also replay this exact outcome.
    await form.locator('[name=reason]').fill(request.reason); await form.locator('[name=confirmed]').check();
    await form.getByRole('button', { name: copy[locale].cancelFulfillment, exact: true }).click();
    await expect(page.locator('[data-parcel-result]')).toContainText('cancelled');
    expect((await runtime.query('SELECT status FROM public.commerce_orders WHERE id=$1', [f.orderRef])).rows[0].status).toBe('cancelled');
    expect(await facts()).toEqual(before);
    expect((await runtime.query("SELECT count(*)::int AS n FROM public.outbox_events WHERE aggregate_id=$1 AND event_type='commerce.order.cancelled'", [f.orderRef])).rows[0].n).toBe(0);
    const key = randomUUID(); expect((await call(page, 'operator.cancelFulfillment', request, key)).replayed).toBe(true);
    const root = (await owner.query("SELECT principal_id FROM public.platform_human_memberships WHERE membership_state='active' AND role='admin' AND principal_id<>$1 LIMIT 1", [actor])).rows[0].principal_id;
    const invitations = createDirectOperatorInvitationStore({ connectionString: material.ownerUrl });
    try { await invitations.remove({ actorPrincipalId: root, targetPrincipalId: actor }); } finally { await invitations.close(); }
    expect((await call(page, 'operator.cancelFulfillment', request, key)).code).toBe('operator_required');
    await portalOperator(page, locale, 'distributor');
    expect((await call(page, 'operator.cancelFulfillment', request)).code).toBe('operator_required');
    expect((await call(page, 'operator.cancelFulfillment', request, key)).code).toBe('operator_required');
    expect((await call(page, 'operator.replacement', { orderRef: f.orderRef, reason: 'lost', confirmed: true })).code).toBe('operator_required');
  });

}
async function expiredCheckout(page: Page, locale: Locale, mode: 'one_time' | 'subscription' = 'one_time', existingEmail?: string, line2?: string) {
  const f = await pendingCheckout(page, locale, mode, existingEmail, line2);
  expect((await call(page, 'payment.simulate', { orderRef: f.orderRef, token: f.token, outcome: 'refused' })).ok).toBe(true);
  await owner.query("UPDATE public.commerce_orders SET created_at=now()-interval '2 hours' WHERE id=$1", [f.orderRef]);
  await owner.query("UPDATE public.fulfillment_inventory_reservations SET created_at=now()-interval '2 hours',expires_at=now()-interval '1 hour' WHERE purchase_order_id=$1", [f.orderRef]);
  if (mode === 'subscription') {
    // Canonical compensated initial-source fixture, matching the package recreation witness.
    // An automatic no-provider abandonment is separately covered by the existing portal case.
    await runtime.query('SELECT public.commerce_cancel_abandoned_purchase_checkout($1,$2,$3,$4)', [randomUUID(), f.orderRef, 'provisional_payment_window_elapsed', new Date().toISOString()]);
    await owner.query("UPDATE public.commerce_orders SET metadata=metadata||'{\"subscriptionActivation\":\"abandoned\",\"source\":\"initial_checkout_sweep\",\"paymentStatus\":\"cancelled\"}'::jsonb WHERE id=$1", [f.orderRef]);
  }
  await checkoutMail(locale);
  expect((await runtime.query('SELECT status FROM public.commerce_orders WHERE id=$1', [f.orderRef])).rows[0].status).toBe(mode === 'subscription' ? 'cancelled' : 'expired');
  return f;
}
for (const locale of market.locales) {
  test(`${locale}: recovery extension human holds replay, conflict, target and role admission`, async ({ page }) => {
    const f = await pendingCheckout(page, locale), actor = await portalOperator(page, locale);
    const key = randomUUID(), payload = { orderRef: f.orderRef.toUpperCase(), reason: 'manual_support', note: 'Example hold' };
    for (const field of ['actorUserId','principalRef','operatorRef','clientId','customerRef']) {
      expect((await call(page, 'operator.hold', { ...payload, [field]: actor })).code).toBe('starter_input_invalid');
      expect((await call(page, 'operator.release', { holdRef: randomUUID(), [field]: actor })).code).toBe('starter_input_invalid');
    }
    const held = await call(page, 'operator.hold', payload, key); expect(held.ok).toBe(true);
    expect((await call(page, 'operator.hold', payload, key)).replayed).toBe(true);
    expect((await call(page, 'operator.hold', { ...payload, reason: 'risk_review' }, key)).code).toBe('starter_order_hold_conflict');
    expect((await call(page, 'operator.release', { holdRef: randomUUID() })).ok).toBe(false);
    const panel = page.locator('#orders'); const release = panel.locator('form').filter({ has: page.locator('[name=holdRef]') });
    await release.locator('[name=holdRef]').fill(held.value.hold.id.toUpperCase());
    await release.getByRole('button', { name: copy[locale].releaseHold, exact: true }).click();
    await expect(release).toContainText('released'); await accessible(release);
    expect((await call(page, 'operator.release', { holdRef: held.value.hold.id })).ok).toBe(false);
    // Membership withdrawal preserves the Commerce row and denies durable replay.
    const root = (await owner.query("SELECT principal_id FROM public.platform_human_memberships WHERE membership_state='active' AND role='admin' AND principal_id<>$1 LIMIT 1", [actor])).rows[0].principal_id;
    const invitations = createDirectOperatorInvitationStore({ connectionString: material.ownerUrl });
    try { await invitations.remove({ actorPrincipalId: root, targetPrincipalId: actor }); } finally { await invitations.close(); }
    expect((await call(page, 'operator.hold', payload, key)).code).toBe('operator_required');
    const missing = await portalOperator(page, locale);
    // This principal has created no holds; remove its fixture row to test absent provisioning.
    await owner.query('DELETE FROM public.commerce_operators WHERE id=$1', [missing]);
    expect((await call(page, 'operator.hold', payload)).code).toBe('operator_required');
    await portalOperator(page, locale, 'distributor');
    expect((await call(page, 'operator.hold', payload, key)).code).toBe('operator_required');
    expect((await call(page, 'operator.release', { holdRef: held.value.hold.id })).code).toBe('operator_required');
  });
  test(`${locale}: recovery extension hold replay survives host restart`, async ({ page }) => {
    const { spawn } = await import('node:child_process');
    const { createServer } = await import('node:net');
    const probe = createServer().listen(0, '127.0.0.1'); await once(probe, 'listening');
    const port = (probe.address() as { port: number }).port; await new Promise<void>(done => probe.close(() => done()));
    const priorURL = material.baseURL, address = `http://127.0.0.1:${port}`;
    const connection = new URL(material.runtimeUrl), password = decodeURIComponent(connection.password); connection.password = '';
    const start = async () => {
      const child = spawn(process.execPath, ['--experimental-strip-types', resolve('host/server.ts'), '--configuration', material.id,
        '--port', String(port), '--database-url', connection.href], { cwd: material.state, env: { PGPASSWORD: password }, stdio: ['ignore','pipe','pipe'] });
      let diagnostic = '';
      child.stdout?.on('data', value => { diagnostic += String(value); }); child.stderr?.on('data', value => { diagnostic += String(value); });
      try { await expect.poll(async () => fetch(address + '/api/config').then(r => r.ok).catch(() => false)).toBe(true); }
      catch { await createPrivateCapture(resolve(material.state, '.context/captured-messages')).writeOnce('restart-host:' + randomUUID(), { diagnostic }); child.kill('SIGTERM'); throw new Error('starter_restart_host_unavailable'); }
      return child;
    };
    let host = await start(); material.baseURL = address;
    try {
      const f = await pendingCheckout(page, locale); await portalOperator(page, locale);
      const key = randomUUID(), input = { orderRef: f.orderRef, reason: 'manual_support' };
      const held = await call(page, 'operator.hold', input, key); expect(held.ok).toBe(true);
      const stopped = once(host, 'exit'); host.kill('SIGTERM'); await stopped; host = await start();
      // New native administrator session after restart; the original receipt and actor attribution stay durable.
      await portalOperator(page, locale);
      expect((await call(page, 'operator.hold', input, key)).replayed).toBe(true);
      const releaseKey = randomUUID(), target = { holdRef: held.value.hold.id.toUpperCase() };
      expect((await call(page, 'operator.release', target, releaseKey)).ok).toBe(true);
      expect((await call(page, 'operator.release', target, releaseKey)).replayed).toBe(true);
    } finally { material.baseURL = priorURL; const stopped = once(host, 'exit'); host.kill('SIGTERM'); await stopped; }
  });
  test(`${locale}: recovery extension locked upcoming cycle refuses address change visibly`, async ({ page }) => {
    const f = await purchase(page); await signIn(page, f.email, locale);
    const form = cardFor(page, f).locator('form').filter({ has: page.locator('[name=line1]') });
    await expect(form.locator('[name=subscriptionRef]')).toHaveCount(0);
    await expect(form).toBeVisible();
    await owner.query('UPDATE public.subscription_cycles SET scheduled_at=$2 WHERE subscription_id=$1 AND status=\'paid\'', [f.subscriptionId,f.nextCycleAt]);
    for (const [name,value] of Object.entries({ recipientName: 'Example Customer',line1: 'Example Street 2',postalCode: '00-001',city: 'Example City',phone: '+12025550143' })) await form.locator(`[name=${name}]`).fill(value);
    await form.getByRole('button', { name: copy[locale].save, exact: true }).click();
    await expect(form).toContainText('payment_blocked');
    await expect(cardFor(page, f)).toContainText(isPolish(locale) ? 'Sprawdź ponownie po zakończeniu przetwarzania.' : 'Check again after processing.');
    await accessible(form);
  });
  for (const mode of ['one_time','subscription'] as const) test(`${locale}: recovery extension ${mode} expired-policy Pay creates one replacement and one attempt, then pays it`, async ({ page }) => {
    const f = await expiredCheckout(page, locale, mode);
    await owner.query("UPDATE public.commerce_orders SET created_at=now()-interval '2 days' WHERE id=$1", [f.orderRef]);
    await owner.query("UPDATE public.commerce_checkout_recovery_tokens SET created_at=now()-interval '2 days',expires_at=now()-interval '1 day' WHERE order_id=$1", [f.orderRef]);
    const source = await call(page, 'checkout.recovery', { token: f.token, action: 'inspect' });
    expect(source.value.recoveryKind).toBe('recreate_expired');
    expect((await call(page, 'checkout.read', { token: f.token })).code).toBe('starter_recovery_expired');
    const scaffold = scaffoldUnderTest();
    const recoveryPay = scaffold ? 'Continue to payment' : copy[locale].recoveryPay;
    const simulatePaid = scaffold ? 'Settle payment' : copy[locale].simulatePaid;
    const recoveryExpired = scaffold ? 'This payment link or order has expired.' : copy[locale].recoveryExpired;
    await page.goto(routes.completion[locale] + '?' + new URLSearchParams({ token: f.token }));
    await expect(page.getByRole('button', { name: recoveryPay, exact: true })).toBeVisible();
    await accessible(page.locator('main'));
    await page.getByRole('button', { name: recoveryPay, exact: true }).click();
    await expect(page.getByRole('button', { name: simulatePaid, exact: true })).toBeVisible();
    const replay = await call(page, 'checkout.recovery', { token: f.token, action: 'pay' }); expect(replay.ok).toBe(true);
    const rows = (await runtime.query('SELECT id FROM public.commerce_orders WHERE recreated_from_order_id=$1', [f.orderRef])).rows;
    expect(rows).toHaveLength(1); expect(replay.value.latestOrderRef).toBe(rows[0].id);
    expect(replay.replayed).toBe(true);
    await page.reload();
    await expect(page.getByRole('button', { name: simulatePaid, exact: true })).toBeVisible();
    const execution = await call(page, 'checkout.recovery', { token: f.token, action: 'inspect' });
    expect(execution.value.recoverable).toBe(false);
    expect(execution.value.recreatedExecution.attemptRef).toBe(replay.value.attemptRef);
    expect((await owner.query('SELECT a.id FROM public.payment_simulator_attempts a JOIN public.commerce_settlement_intents i ON i.id=a.settlement_intent_id WHERE i.order_id=$1', [rows[0].id])).rows).toHaveLength(1);
    await page.getByRole('button', { name: simulatePaid, exact: true }).click();
    // The source link has expired, so the settled replacement is not presented as paid; the page offers sign-in.
    await expect(page.locator('main')).toContainText(recoveryExpired);
    await expect(page.getByRole('button', { name: recoveryPay, exact: true })).toHaveCount(0);
    expect((await runtime.query('SELECT status FROM public.commerce_orders WHERE id=$1', [f.orderRef])).rows[0].status).toBe(mode === 'subscription' ? 'cancelled' : 'expired');
    expect((await runtime.query('SELECT status FROM public.commerce_orders WHERE id=$1', [rows[0].id])).rows[0].status).toBe('paid');
    await page.reload(); await expect(page.locator('main')).toContainText(recoveryExpired);
    await expect(page.locator('main')).not.toContainText(copy[locale].recoveryPaid);
    const settled = await call(page, 'checkout.recovery', { token: f.token, action: 'inspect' });
    expect(settled).toEqual({ ok: false, code: 'starter_recovery_expired' });
    expect(await call(page, 'checkout.recovery', { token: f.token, action: 'pay' })).toEqual({ ok: false, code: 'starter_recovery_expired' });
    expect((await call(page, 'checkout.recovery', { token: f.token, action: 'simulate', orderRef: rows[0].id, attemptRef: replay.value.attemptRef, outcome: 'refused' })).code).toBe('starter_recovery_unavailable');
    expect((await owner.query('SELECT id FROM public.payment_simulator_attempts WHERE settlement_intent_id=(SELECT id FROM public.commerce_settlement_intents WHERE order_id=$1)', [rows[0].id])).rows.map(row => row.id)).toEqual([replay.value.attemptRef]);
    await expect(page.getByRole('button', { name: simulatePaid, exact: true })).toHaveCount(0);
  });
  test(`${locale}: recovery extension recreated order cannot retry through ordinary payment even for its owner`, async ({ page }) => {
    const f = await expiredCheckout(page, locale);
    const started = await call(page, 'checkout.recovery', { token: f.token, action: 'pay' }); expect(started.ok).toBe(true);
    const target = { token: f.token, orderRef: started.value.latestOrderRef, attemptRef: started.value.attemptRef };
    expect((await call(page, 'checkout.recovery', { ...target, action: 'simulate', outcome: 'refused' })).ok).toBe(true);
    await signIn(page, f.email, locale);
    expect((await call(page, 'payment.simulate', { orderRef: target.orderRef, outcome: 'captured' })).code).toBe('starter_recovery_unavailable');
    expect((await owner.query('SELECT a.id FROM public.payment_simulator_attempts a JOIN public.commerce_settlement_intents i ON i.id=a.settlement_intent_id WHERE i.order_id=$1', [target.orderRef])).rows).toHaveLength(1);
    expect((await runtime.query('SELECT status FROM public.commerce_orders WHERE id=$1', [target.orderRef])).rows[0].status).toBe('pending_payment');
    // Source continuation can expire without invalidating the exact dispatched replacement execution.
    await owner.query("UPDATE public.commerce_checkout_recovery_tokens SET created_at=now()-interval '2 minutes',expires_at=now()-interval '1 minute' WHERE order_id=$1", [f.orderRef]);
    const inspected = await call(page, 'checkout.recovery', { token: f.token, action: 'inspect' });
    expect(inspected.value.recoverable).toBe(false); expect(inspected.value.recreatedExecution.attemptRef).toBe(target.attemptRef);
    const replay = await call(page, 'checkout.recovery', { token: f.token, action: 'pay' });
    expect(replay.replayed).toBe(true); expect(replay.value.attemptRef).toBe(target.attemptRef);
    expect((await call(page, 'checkout.recovery', { ...target, attemptRef: randomUUID(), action: 'simulate', outcome: 'captured' })).ok).toBe(false);
    expect((await call(page, 'checkout.recovery', { ...target, orderRef: randomUUID(), action: 'simulate', outcome: 'captured' })).ok).toBe(false);
    expectOperationValue('checkout.recovery', await call(page, 'checkout.recovery', { ...target, action: 'simulate', outcome: 'captured' }));
    expect((await owner.query('SELECT a.id FROM public.payment_simulator_attempts a JOIN public.commerce_settlement_intents i ON i.id=a.settlement_intent_id WHERE i.order_id=$1', [target.orderRef])).rows).toHaveLength(1);
    expect((await runtime.query("SELECT count(*)::int AS n FROM public.payment_truth_events e JOIN public.commerce_settlement_intents i ON i.id=e.settlement_intent_id WHERE i.order_id=$1 AND e.outcome='captured'", [target.orderRef])).rows[0].n).toBe(1);
  });
  test(`${locale}: recovery extension terminal and captured execution suppress stale attempt controls`, async ({ page }) => {
    const token = 'rcv_' + 'a'.repeat(64), attempt = { latestOrderRef: randomUUID(), attemptRef: randomUUID() };
    const lineage = { originalOrderRef: randomUUID(), latestOrderRef: attempt.latestOrderRef };
    // A terminal recovery answer counts only with the lineage the host always sends; without it the page refuses it.
    for (const [terminalStatus, named, shown] of [['paid', true, 'recoveryPaid'], [undefined, true, 'recoveryUnavailable'],
      ['paid', false, 'recoveryUnavailable']] as const) {
      await page.route('**/api/actions/checkout.recovery', route => route.fulfill({ json: { ok: true, value: {
        ...(named ? lineage : {}), recoverable: false, terminalStatus,
        recreatedExecution: { ...attempt, state: terminalStatus ? 'dispatched' : 'captured' },
      } } }));
      await page.goto(routes.completion[locale] + '?' + new URLSearchParams({ token }));
      await expect(page.locator('main')).toContainText(copy[locale][shown]);
      if (shown !== 'recoveryPaid') await expect(page.locator('main')).not.toContainText(copy[locale].recoveryPaid);
      await expect(page.getByRole('button', { name: copy[locale].simulatePaid, exact: true })).toHaveCount(0);
      await expect(page.getByRole('button', { name: copy[locale].recoveryPay, exact: true })).toHaveCount(0);
      await accessible(page.locator('main')); await page.unroute('**/api/actions/checkout.recovery');
    }
  });
  test(`${locale}: recovery extension simulator refuses terminal observations and technically expired replacements`, async ({ page }) => {
    const f = await expiredCheckout(page, locale);
    const started = await call(page, 'checkout.recovery', { token: f.token, action: 'pay' }); expect(started.ok).toBe(true);
    const input = { token: f.token, action: 'simulate', orderRef: started.value.latestOrderRef, attemptRef: started.value.attemptRef };
    expect((await call(page, 'checkout.recovery', { ...input, outcome: 'refused' })).ok).toBe(true);
    expect((await call(page, 'checkout.recovery', { ...input, outcome: 'expired' })).code).toBe('starter_recovery_unavailable');
    await owner.query("UPDATE public.commerce_orders SET metadata=metadata||'{\"paymentStatus\":\"expired\"}'::jsonb WHERE id=$1", [input.orderRef]);
    expect((await call(page, 'checkout.recovery', { ...input, outcome: 'captured' })).code).toBe('starter_recovery_unavailable');
    expect((await owner.query('SELECT count(*)::int AS n FROM public.payment_simulator_observations WHERE attempt_id=$1', [input.attemptRef])).rows[0].n).toBe(1);
  });
  test(`${locale}: recovery extension source outside the 30-day window refuses recreation`, async ({ page }) => {
    const f = await expiredCheckout(page, locale);
    await owner.query("UPDATE public.commerce_orders SET created_at=now()-interval '31 days' WHERE id=$1", [f.orderRef]);
    await owner.query("UPDATE public.commerce_checkout_recovery_tokens SET created_at=now()-interval '31 days',expires_at=now()-interval '30 days' WHERE order_id=$1", [f.orderRef]);
    // An expired link outside the window answers like every other nonrecoverable state.
    expect(await call(page, 'checkout.recovery', { token: f.token, action: 'inspect' })).toEqual({ ok: false, code: 'starter_recovery_expired' });
    await page.goto(routes.completion[locale] + '?' + new URLSearchParams({ token: f.token }));
    await expect(page.locator('main')).toContainText(copy[locale].recoveryExpired);
    await expect(page.getByRole('button', { name: copy[locale].recoveryPay, exact: true })).toHaveCount(0);
    await expect(page.getByRole('button', { name: copy[locale].simulatePaid, exact: true })).toHaveCount(0);
    expect((await call(page, 'checkout.recovery', { token: f.token, action: 'pay' })).ok).toBe(false);
    expect((await runtime.query('SELECT id FROM public.commerce_orders WHERE recreated_from_order_id=$1', [f.orderRef])).rows).toHaveLength(0);
    expect((await runtime.query('SELECT order_id FROM public.commerce_order_draft_receipts WHERE idempotency_key=$1', [`checkout-recovery-recreate:${f.orderRef}`])).rows).toHaveLength(0);
    await accessible(page.locator('main'));
  });
  test(`${locale}: recovery extension paid and cancelled orders never offer Pay`, async ({ page }) => {
    for (const paid of [true,false]) {
      const f = await pendingCheckout(page, locale);
      if (paid) expect((await call(page, 'payment.simulate', { token: f.token, orderRef: f.orderRef, outcome: 'captured' })).ok).toBe(true);
      else await runtime.query('SELECT public.commerce_cancel_abandoned_purchase_checkout($1,$2,$3,$4)', [randomUUID(), f.orderRef, 'manual_cancel', new Date().toISOString()]);
      await page.goto(routes.completion[locale] + '?' + new URLSearchParams({ token: f.token }));
      await expect(page.locator('main')).toContainText(copy[locale][paid ? 'recoveryPaid' : 'recoveryCancelled']);
      await expect(page.getByRole('button', { name: copy[locale].recoveryPay, exact: true })).toHaveCount(0);
      await expect(page.getByRole('button', { name: copy[locale].simulatePaid, exact: true })).toHaveCount(0);
    }
  });
  for (const refusal of ['drift','content','stock'] as const) test(`${locale}: recovery extension ${refusal} refusal starts no payment`, async ({ page }) => {
    const f = await expiredCheckout(page, locale);
    if (refusal === 'content') await owner.query(`UPDATE public.commerce_orders SET metadata=jsonb_set(metadata,'{quoteSnapshot,quote,context}',(metadata#>'{quoteSnapshot,quote,context}')||'{"offerVersion":"sized.v1","starterPack":{}}'::jsonb) WHERE id=$1`, [f.orderRef]);
    if (refusal === 'drift') await owner.query(`UPDATE public.commerce_orders SET metadata=jsonb_set(metadata,'{quoteSnapshot,quote,totalGross,amountMinor}','1'::jsonb) WHERE id=$1`, [f.orderRef]);
    await page.goto(routes.completion[locale] + '?' + new URLSearchParams({ token: f.token }));
    if (refusal === 'stock') {
      await expect(page.getByRole('button', { name: copy[locale].recoveryPay, exact: true })).toBeVisible();
      const source = `starter-demo:${material.id}`;
      const saved = (await owner.query(`WITH original AS (
        SELECT sku,for_sale_quantity,sale_ceiling,last_consumed_reservation_id
        FROM public.fulfillment_stock_current WHERE source_key=$1 FOR UPDATE
      ) UPDATE public.fulfillment_stock_current s SET for_sale_quantity=0 FROM original
        WHERE s.source_key=$1 AND s.sku=original.sku RETURNING original.*`, [source])).rows;
      try {
        await page.getByRole('button', { name: copy[locale].recoveryPay, exact: true }).click();
        await expect(page.locator('main')).toContainText(copy[locale].recoveryChanged);
      } finally {
        // The observation trigger caps the ceiling, so restore it separately and never undo a new consumption.
        for (const row of saved) {
          const guard = 'WHERE source_key=$1 AND sku=$2 AND last_consumed_reservation_id IS NOT DISTINCT FROM $3';
          const identity = [source, row.sku, row.last_consumed_reservation_id];
          expect((await owner.query(`UPDATE public.fulfillment_stock_current SET for_sale_quantity=$4 ${guard}`, [...identity, row.for_sale_quantity])).rowCount).toBe(1);
          expect((await owner.query(`UPDATE public.fulfillment_stock_current SET sale_ceiling=$4 ${guard}`, [...identity, row.sale_ceiling])).rowCount).toBe(1);
        }
      }
    } else await expect(page.locator('main')).toContainText(copy[locale].recoveryChanged);
    await expect(page.getByRole('button', { name: copy[locale].recoveryPay, exact: true })).toHaveCount(0);
    expect((await owner.query('SELECT a.id FROM public.payment_simulator_attempts a JOIN public.commerce_settlement_intents i ON i.id=a.settlement_intent_id JOIN public.commerce_orders o ON o.id=i.order_id WHERE o.recreated_from_order_id=$1', [f.orderRef])).rows).toHaveLength(0);
    if (refusal !== 'stock') { const attempted = await call(page, 'checkout.recovery', { token: f.token, action: 'pay' }); expect(attempted.ok).toBe(false); }
    await accessible(page.locator('main'));
  });
}

for (const locale of market.locales) {
  test(`${locale}: operator operations cancel unpaid order with confirmation, exact replay and human authority`, async ({ page }) => {
    const f = await pendingCheckout(page, locale), actor = await portalOperator(page, locale);
    const input = { orderRef: f.orderRef.toUpperCase(), reason: 'Reviewed unpaid cancellation', confirmed: true };
    expect((await call(page, 'operator.cancelUnpaid', { ...input, confirmed: false })).code).toBe('starter_input_invalid');
    const detail = page.locator('[data-order-controls]');
    const lookup = page.locator('#orders form').filter({ has: page.locator('[name=orderRef]') }).filter({ has: page.getByRole('button', { name: copy[locale].read, exact: true }) });
    await lookup.locator('[name=orderRef]').fill(f.orderRef); await lookup.getByRole('button', { name: copy[locale].read, exact: true }).click();
    const form = detail.locator('form').filter({ has: page.getByRole('button', { name: copy[locale].cancelUnpaid, exact: true }) });
    await form.locator('[name=reason]').fill(input.reason); await form.locator('[name=confirmed]').check();
    await accessible(form);
    const request = page.waitForRequest(request => request.url().endsWith('/api/actions/operator.cancelUnpaid'));
    await form.getByRole('button', { name: copy[locale].cancelUnpaid, exact: true }).click();
    const key = (await request).headers()['idempotency-key']!;
    await expect(page.locator('[data-parcel-result]')).toContainText('cancelled');
    await expect(detail.getByRole('button', { name: copy[locale].cancelUnpaid, exact: true })).toHaveCount(0);
    const before = (await runtime.query('SELECT count(*)::int AS n FROM public.commerce_order_operations WHERE order_id=$1', [f.orderRef])).rows[0].n;
    expect((await call(page, 'operator.cancelUnpaid', input, key)).replayed).toBe(true);
    expect((await call(page, 'operator.cancelUnpaid', { ...input, reason: 'Changed reason' }, key)).code).toBe('starter_order_transition_conflict');
    expect((await runtime.query('SELECT count(*)::int AS n FROM public.commerce_order_operations WHERE order_id=$1', [f.orderRef])).rows[0].n).toBe(before);
    expect((await runtime.query("SELECT count(*)::int AS n FROM public.fulfillment_inventory_reservations WHERE purchase_order_id=$1 AND status='held'", [f.orderRef])).rows[0].n).toBe(0);
    for (const operation of ['operator.cancelUnpaid','operator.externalRefund']) for (const field of ['actorUserId','principalRef','operatorRef'])
      expect((await call(page, operation, { ...input, [field]: actor })).code).toBe('starter_input_invalid');
    const root = (await owner.query("SELECT principal_id FROM public.platform_human_memberships WHERE membership_state='active' AND role='admin' AND principal_id<>$1 LIMIT 1", [actor])).rows[0].principal_id;
    const invitations = createDirectOperatorInvitationStore({ connectionString: material.ownerUrl });
    try { await invitations.remove({ actorPrincipalId: root, targetPrincipalId: actor }); } finally { await invitations.close(); }
    expect((await call(page, 'operator.cancelUnpaid', input, key)).code).toBe('operator_required');
    const missing = await portalOperator(page, locale); await owner.query('DELETE FROM public.commerce_operators WHERE id=$1', [missing]);
    for (const operation of ['operator.cancelUnpaid','operator.externalRefund']) expect((await call(page, operation, input)).code).toBe('operator_required');
    await portalOperator(page, locale, 'distributor');
    for (const operation of ['operator.cancelUnpaid','operator.externalRefund']) expect((await call(page, operation, input, key)).code).toBe('operator_required');
  });
  test(`${locale}: operator operations refuse dispatched, indeterminate and paid cancellation without effects`, async ({ page }) => {
    const { createPostgresSandboxPaymentSimulator } = await import('@openlup/platform/payments');
    for (const outcome of ['dispatched','indeterminate','captured'] as const) {
      const f = await pendingCheckout(page, locale);
      if (outcome === 'dispatched') {
        const intent = (await runtime.query('SELECT id FROM public.commerce_settlement_intents WHERE order_id=$1', [f.orderRef])).rows[0].id;
        await createPostgresSandboxPaymentSimulator(runtime, configurations[material.id]!.purchase.sandbox).beginAttempt({ settlementIntentId: intent, idempotencyKey: randomUUID(), requestFingerprint: createHash('sha256').update(f.orderRef).digest('hex'), at: new Date().toISOString() });
      } else expect((await call(page, 'payment.simulate', { token: f.token, orderRef: f.orderRef, outcome })).ok).toBe(true);
      await portalOperator(page, locale);
      const before = (await owner.query('SELECT jsonb_agg(to_jsonb(r) ORDER BY id) AS rows FROM public.fulfillment_inventory_reservations r WHERE purchase_order_id=$1', [f.orderRef])).rows[0].rows;
      const operations = (await runtime.query('SELECT count(*)::int AS n FROM public.commerce_order_operations WHERE order_id=$1', [f.orderRef])).rows[0].n;
      const input = { orderRef: f.orderRef, reason: 'Cannot override payment evidence', confirmed: true };
      expect((await call(page, 'operator.cancelUnpaid', input)).code).toBe('starter_order_transition_conflict');
      if (outcome !== 'captured') expect((await call(page, 'operator.externalRefund', input)).code).toBe('starter_order_transition_conflict');
      expect((await owner.query('SELECT jsonb_agg(to_jsonb(r) ORDER BY id) AS rows FROM public.fulfillment_inventory_reservations r WHERE purchase_order_id=$1', [f.orderRef])).rows[0].rows).toEqual(before);
      expect((await runtime.query('SELECT count(*)::int AS n FROM public.commerce_order_operations WHERE order_id=$1', [f.orderRef])).rows[0].n).toBe(operations);
      if (outcome === 'captured') await refundInParts(page, f, locale);
    }
  });
  test(`${locale}: operator operations manual refund marking records no money, mail or subscription change`, async ({ page }) => {
    const f = await purchase(page); await portalOperator(page, locale);
    const subscription = (await runtime.query('SELECT to_jsonb(s) AS value FROM public.subscriptions s WHERE id=$1', [f.subscriptionId])).rows[0].value;
    const events = (await runtime.query("SELECT count(*)::int AS n FROM public.outbox_events WHERE aggregate_id=$1 AND event_type='commerce.order.refunded'", [f.orderRef])).rows[0].n;
    const truth = (await owner.query('SELECT jsonb_agg(to_jsonb(e) ORDER BY e.id) AS value FROM public.payment_truth_events e JOIN public.commerce_settlement_intents i ON i.id=e.settlement_intent_id WHERE i.order_id=$1', [f.orderRef])).rows[0].value;
    const detail = page.locator('[data-order-controls]');
    const lookup = page.locator('#orders form').filter({ has: page.locator('[name=orderRef]') }).filter({ has: page.getByRole('button', { name: copy[locale].read, exact: true }) });
    await lookup.locator('[name=orderRef]').fill(f.orderRef); await lookup.getByRole('button', { name: copy[locale].read, exact: true }).click();
    const form = detail.locator('form').filter({ has: page.getByRole('button', { name: copy[locale].externalRefund, exact: true }) });
    await expect(form).toContainText(copy[locale].externalRefund); await form.locator('[name=reason]').fill('External refund completed');
    await form.locator('[name=confirmed]').check(); await accessible(form);
    const request = page.waitForRequest(request => request.url().endsWith('/api/actions/operator.externalRefund'));
    await form.getByRole('button', { name: copy[locale].externalRefund, exact: true }).click();
    const key = (await request).headers()['idempotency-key']!;
    await expect(page.locator('[data-parcel-result]')).toContainText('refunded');
    const input = { orderRef: f.orderRef.toUpperCase(), reason: 'External refund completed', confirmed: true };
    expect((await call(page, 'operator.externalRefund', input, key)).replayed).toBe(true);
    expect((await call(page, 'operator.externalRefund', { ...input, reason: 'Different reason' }, key)).code).toBe('starter_order_transition_conflict');
    expect((await call(page, 'operator.externalRefund', input)).ok).toBe(true);
    expect((await runtime.query('SELECT to_jsonb(s) AS value FROM public.subscriptions s WHERE id=$1', [f.subscriptionId])).rows[0].value).toEqual(subscription);
    expect((await runtime.query("SELECT count(*)::int AS n FROM public.outbox_events WHERE aggregate_id=$1 AND event_type='commerce.order.refunded'", [f.orderRef])).rows[0].n).toBe(events);
    expect((await owner.query('SELECT jsonb_agg(to_jsonb(e) ORDER BY e.id) AS value FROM public.payment_truth_events e JOIN public.commerce_settlement_intents i ON i.id=e.settlement_intent_id WHERE i.order_id=$1', [f.orderRef])).rows[0].value).toEqual(truth);
  });
}

for (const locale of market.locales) {
  test(`${locale}: returns portal receives a box component separately from the same loose SKU`, async ({ page, browser }) => {
    const buyer = await preferencesCustomer(page, locale);
    const orderRef = randomUUID(), boxed = randomUUID(), loose = randomUUID();
    const config = configurations[material.id]!, sku = config.offer.products[0]!.sku, reasonCode = config.returns.reasons[0]!.code;
    const money = (amountMinor: number) => ({ amountMinor, currency: config.market.currency });
    const lines = ['boxed', 'loose'].map(lineKey => ({ lineKey, sku, quantity: 1, mode: 'one_time' }));
    // Seed a settled sale with the frozen allocation. No dependency on today's bundle catalogue.
    const snapshot = { lines, context: { purchaseSelection: { lines },
      bundleAllocations: [{ lineKey: 'boxed', bundleCode: 'PAIR', bundleIndex: 1 }] } };
    const quote = { totalGross: money(200), subtotalGross: money(200), discountTotalGross: money(0), taxTotal: money(0) };
    await owner.query(`WITH sale AS (INSERT INTO public.commerce_orders(id,client_id,status,currency_code,total_amount_minor,metadata)
      VALUES($1,$2,'paid',$3,200,$4) RETURNING id)
      INSERT INTO public.commerce_order_items(id,order_id,line_ordinal,quantity,unit_amount_minor,line_amount_minor)
      SELECT $5::uuid,id,1,1,100,100 FROM sale UNION ALL SELECT $6::uuid,id,2,1,100,100 FROM sale`,
    [orderRef, buyer.clientId, config.market.currency, { orderDraftSnapshot: snapshot, quoteSnapshot: { quote } }, boxed, loose]);
    const path = routes.invoices[locale] + '?' + new URLSearchParams({ orderRef });
    await page.goto(path);
    const item = page.locator('[data-paid-item]').filter({ hasText: 'PAIR #1' });
    await expect(item).toHaveAttribute('data-paid-item', boxed);
    await expect(page.locator(`[data-paid-item="${loose}"]`)).toContainText(sku);
    expect((await call(page, 'return.request', { orderRef, reasonCode, lines: [{ orderItemId: boxed, quantity: 2 }] })).code)
      .toBe('starter_return_refused');
    await item.locator('[name=reasonCode]').selectOption(reasonCode);
    await item.locator('[name=quantity]').fill('1');
    const created = page.waitForResponse(response => response.url().endsWith('/api/actions/return.request'));
    await item.getByRole('button', { name: copy[locale].requestReturn, exact: true }).click();
    const returnRef = (await (await created).json()).value.returnRequestId;
    const selector = `[data-return-id="${returnRef}"]`;
    const receipt = { returnRef, receivedCondition: 'opened', lines: [{ orderItemId: boxed, quantity: 1 }] };
    expect((await call(page, 'operator.returnRecordReceipt', receipt)).code).toBe('operator_required');
    const operator = await browser.newPage({ baseURL: material.baseURL, viewport: page.viewportSize() });
    let stamp: string | null;
    try {
      const row = operator.locator(selector);
      await portalOperator(operator, locale);
      await operator.getByTestId('admin-tab-settings').click();
      const stock = operator.getByTestId('admin-settings-view');
      await expect(stock).toContainText(isPolish(locale) ? 'Ochrona odnowień (dni)' : 'Renewal protection (days)');
      await expect(stock.getByRole('listitem').filter({ hasText: sku }).first()).toContainText(
        isPolish(locale) ? 'Odnowienia bez pokrycia w rezerwacjach' : 'Renewal demand after reservations');
      await operator.getByTestId('admin-tab-returns').click();
      await expect(row).toContainText(boxed);
      await expect(row).toContainText(sku);
      await expect(row).not.toContainText(loose);
      await row.getByRole('button', { name: isPolish(locale) ? 'Zatwierdź z pełną refundacją' : 'Approve for full refund' }).click();
      await expect(row.locator('[name=condition]')).toBeVisible();
      // A parcel can arrive after newer requests have displaced its approval.
      await owner.query(`INSERT INTO public.commerce_return_requests(order_id,reason_code)
        SELECT $1,$2 FROM generate_series(1,25)`, [orderRef, reasonCode]);
      await operator.reload();
      await operator.getByTestId('admin-tab-returns').click();
      const queue = operator.getByTestId('admin-returns-view');
      const next = queue.getByRole('button', { name: isPolish(locale) ? 'Następna' : 'Next' });
      await expect(next).toBeEnabled();
      await expect(row).toHaveCount(0);
      await next.click();
      await row.locator('[name=condition]').selectOption('opened');
      await row.locator('[name=condition]').press('Tab');
      await expect(row.locator('button[type=submit]')).toBeFocused();
      await operator.keyboard.press('Enter');
      const received = row.locator('[data-received-at]');
      await expect(received).toBeVisible();
      await expect(row.getByText(isPolish(locale) ? 'Sprawdź wynik decyzji w magazynie.' : 'Verify the stock decision in the warehouse.')).toBeVisible();
      await expect(row.locator('select[name=disposition]')).toHaveCount(1);
      stamp = await received.getAttribute('data-received-at');
      await queue.getByRole('button', { name: isPolish(locale) ? 'Poprzednia' : 'Previous' }).click();
      await expect(row).toHaveCount(0);
      await next.click();
      await expect(received).toHaveAttribute('data-received-at', stamp!);
      expect((await call(operator, 'operator.returnRecordReceipt', receipt)).replayed).toBe(true);
      expect((await call(operator, 'operator.returnRecordReceipt', { ...receipt, lines: [{ orderItemId: loose, quantity: 1 }] })).code)
        .toBe('starter_return_refused');
      expect((await call(page, 'operator.returnRecordReceipt', receipt)).code).toBe('operator_required');
      // Verify how the UI renders a non-manual host's refusal before exercising the default manual stock owner.
      await stubFirst(operator, '**/api/actions/operator.returnDecideStock', async route => {
        await route.fulfill({ status: 400, json: { ok: false, code: 'return_stock_owner_required' } });
      });
      const decision = row.locator('select[name=disposition]');
      await decision.selectOption('quarantine');
      await row.getByRole('button', { name: isPolish(locale) ? 'Zapisz decyzję' : 'Record decision' }).click();
      await expect(queue.getByRole('status')).toHaveText('return_stock_owner_required');
      // On the real manual-authority host, an opened receipt cannot be restocked, while quarantine commits.
      await decision.selectOption('restock');
      await row.getByRole('button', { name: isPolish(locale) ? 'Zapisz decyzję' : 'Record decision' }).click();
      await expect(queue.getByRole('status')).toHaveText(
        isPolish(locale) ? 'Stan towaru nie pozwala na tę decyzję.' : 'The item is ineligible for this decision.');
      await decision.selectOption('quarantine');
      await row.getByRole('button', { name: isPolish(locale) ? 'Zapisz decyzję' : 'Record decision' }).click();
      await expect(queue.getByRole('status')).toHaveText(
        (isPolish(locale) ? 'Zapisano decyzję magazynową' : 'Stock decision recorded') + ' · ' + boxed);
      await row.getByRole('link', { name: returnRef, exact: true }).click();
      await expect(row.locator('[data-refund-decision]')).toHaveAttribute('data-refund-decision', 'review');
      await expect(row).toContainText(isPolish(locale) ? 'Stan przy odbiorze · Otwarty' : 'Condition at receipt · Opened');
      await expect(row.locator('[data-paid-position]')).toHaveCount(1);
      await expect(row.locator('[data-paid-position]')).toContainText('boxed · PAIR #1');
      await expect(row.locator('[data-paid-position]')).toContainText(
        isPolish(locale) ? 'Decyzja magazynu quarantine · Ruch magazynowy confirmed' : 'Disposition quarantine · Stock movement confirmed');
      await operator.reload();
      await expect(row).toContainText(isPolish(locale) ? 'Stan przy odbiorze · Otwarty' : 'Condition at receipt · Opened');
      await expect(row.locator('[data-paid-position]')).toContainText(
        isPolish(locale) ? 'Decyzja magazynu quarantine · Ruch magazynowy confirmed' : 'Disposition quarantine · Stock movement confirmed');
      await expect(row).toContainText(sku + ' × 1 · ' + boxed);
      await expect(row).toContainText('refund:' + returnRef);
      await expect(row).not.toContainText(loose);
    } finally { await operator.close(); }
    expect((await owner.query('SELECT quantities FROM public.commerce_return_receipts WHERE return_request_id=$1', [returnRef])).rows)
      .toEqual([{ quantities: { [boxed]: 1 } }]);
    expect((await runtime.query('SELECT public.payment_order_refunds($1) AS refunds', [orderRef])).rows[0].refunds).toBeNull();
    const row = page.locator(selector);
    await page.reload();
    await expect(row.locator('time')).toBeVisible();
    await expect(row.locator('time')).toHaveAttribute('datetime', stamp!);
    await newCustomerSession(page, buyer.email, locale);
    await page.goto(path);
    await expect(row.locator('time')).toBeVisible();
    await expect(row.locator('time')).toHaveAttribute('datetime', stamp!);
    await expect(row).toContainText(boxed);
    await expect(row).toContainText(sku);
    await expect(row).not.toContainText(loose);
    const state = await row.innerText();
    await page.reload();
    await expect(page.locator('[data-return-settlement]')).toContainText(
      isPolish(locale) ? 'Rozliczenie zamówienia' : 'Order settlement');
    await expect(row).toHaveText(state, { useInnerText: true });
    await expect(page.locator(`[data-paid-item="${loose}"] form`)).toBeVisible();
  });

  test(`${locale}: returns portal starts from a paid position and restores its receipt in a new session`, async ({ page, context }) => {
    const f = await pendingCheckout(page, locale);
    const input = { orderRef: f.orderRef, includeItems: true };
    await signIn(page, f.email, locale);
    expect((await call(page, 'account.orders', input)).value.order.items).toEqual([]);
    expect((await call(page, 'payment.simulate', { orderRef: f.orderRef, token: f.token, outcome: 'captured' })).ok).toBe(true);
    const [item] = (await runtime.query('SELECT id,quantity FROM public.commerce_order_items WHERE order_id=$1', [f.orderRef])).rows;
    const before = await attemptRows(f.orderRef);
    if (scaffoldUnderTest()) {
      await page.locator(`a[href="${routes.invoices[locale]}?preferences"]`).click();
      await expect(page.locator('[data-profile-editor]')).toContainText(f.email);
      await expect(page.locator('[data-billing-profiles]')).toBeVisible();
    }
    await page.goto(routes.account[locale]);
    const open = () => page.locator(`[data-order="${f.orderRef}"] [data-order-tasks]`).click();
    await open();
    const position = page.locator(`[data-paid-item="${item.id}"]`);
    await expect(position).toContainText(configurations[material.id]!.offer.products[0]!.sku);
    await expect(page.locator('[data-order-documents]')).toContainText(isPolish(locale) ? 'Brak dokumentów.' : 'No documents available.');
    expect((await call(page, 'account.invoice', { orderRef: f.orderRef, documentRef: randomUUID() })).ok).toBe(false);
    await expect(page.locator('[data-order-documents] form')).toHaveCount(0);
    const submit = position.getByRole('button', { name: copy[locale].requestReturn, exact: true });
    const keys: string[] = [];
    let requestId = '';
    await page.route('**/api/actions/return.request', async route => {
      keys.push(route.request().headers()['idempotency-key']!);
      const response = await route.fetch();
      const receipt = await response.json();
      if (keys.length === 1) {
        requestId = receipt.value.returnRequestId;
        await expect(position.locator('[name=note]')).toBeDisabled();
        await route.abort();
      } else {
        expect(receipt.value).toMatchObject({ returnRequestId: requestId, replayed: true });
        await route.fulfill({ response });
      }
    });
    await position.locator('[name=note]').fill('Sealed');
    await submit.click();
    await expect(position).toContainText('starter_transport_unavailable');
    await expect(position.locator('[name=note]')).toHaveValue('Sealed');
    await expect(position.locator('[name=quantity]')).toBeDisabled();
    await expect(position.locator('[name=reasonCode]')).toBeDisabled();
    await submit.click();
    await expect(position).toContainText(requestId);
    expect(keys).toEqual(['return-item-' + item.id, 'return-item-' + item.id]);
    const requests = await runtime.query('SELECT id FROM public.commerce_return_requests WHERE order_id=$1', [f.orderRef]);
    expect(requests.rows).toEqual([{ id: requestId }]);
    await owner.query("UPDATE public.commerce_return_requests SET admin_note='private-operator-note' WHERE id=$1", [requestId]);
    await newCustomerSession(page, f.email, locale);
    await open();
    await expect(page.locator('[data-return-status]')).toHaveText((isPolish(locale) ? 'Zgłoszono' : 'Requested') + ' · ' + requestId);
    await expect(position.locator('form')).toHaveCount(0);
    expect(JSON.stringify(await call(page, 'account.orders', input))).not.toContain('private-operator-note');
    const again = page.locator('[data-order-again]');
    const path = new URL(await again.getAttribute('href') ?? '', material.baseURL);
    expect([...path.searchParams]).toEqual([['mode', 'one_time'], ['line', configurations[material.id]!.offer.products[0]!.sku + ':' + item.quantity]]);
    await again.click();
    await expect(page).toHaveURL(new URL(routes.cart[locale], material.baseURL).href);
    const draft = () => page.evaluate(id => JSON.parse(localStorage.getItem('neutral-store:cart:v1:' + id) ?? 'null'), material.id);
    await expect.poll(draft).toEqual({ schemaVersion: 1, configuration: material.id, mode: 'one_time', cadenceDays: null,
      lines: [{ sku: configurations[material.id]!.offer.products[0]!.sku, quantity: item.quantity }] });
    await expect(page.getByRole('spinbutton').first()).toBeEditable();
    await page.evaluate(() => localStorage.clear());
    await page.route('**/api/actions/storefront.catalogue', route => route.fulfill({ json: { ok: true, value: { products: [] } } }));
    await page.goto(path.href);
    await expect(page).toHaveURL(new URL(routes.cart[locale], material.baseURL).href);
    expect(await draft()).toBeNull();
    expect(await attemptRows(f.orderRef)).toBe(before);
    await context.clearCookies();
    await preferencesCustomer(page, locale);
    expect((await call(page, 'account.orders', input)).code).toBe('starter_order_not_found');
  });

  test(`${locale}: returns portal owned paid request, canonical replay and customer refusals`, async ({ page, context }) => {
    const f = await pendingCheckout(page, locale);
    expect((await call(page, 'payment.simulate', { orderRef: f.orderRef, token: f.token, outcome: 'captured' })).ok).toBe(true);
    await signIn(page, f.email, locale);
    const item = (await runtime.query('SELECT id,quantity FROM public.commerce_order_items WHERE order_id=$1 ORDER BY line_ordinal LIMIT 1', [f.orderRef])).rows[0];
    const input = { orderRef: f.orderRef, reasonCode: configurations[material.id]!.returns.reasons[0]!.code, lines: [{ orderItemId: item.id, quantity: 1 }] };
    const form = page.locator('main form');
    async function enterPosition() {
      await page.goto(routes.returns[locale]);
      await form.locator('[name=orderRef]').fill(f.orderRef.toUpperCase());
      await form.locator('[name=orderItemId]').fill(item.id.toUpperCase()); await form.locator('[name=quantity]').fill('1');
    }
    await enterPosition(); await accessible(form);
    let requestId = '';
    await stubFirst(page, '**/api/actions/return.request', async route => {
      const receipt = await (await route.fetch()).json();
      requestId = receipt.value.returnRequestId;
      await expect(form.locator('[name=orderItemId]')).toBeDisabled();
      await route.abort();
    });
    await form.getByRole('button', { name: copy[locale].requestReturn, exact: true }).click();
    await expect(form.locator('.action-result')).toContainText('starter_transport_unavailable');
    await page.goto(routes.invoices[locale] + '?' + new URLSearchParams({ orderRef: f.orderRef }));
    await expect(page.locator('[data-return-status]')).toHaveText((isPolish(locale) ? 'Zgłoszono' : 'Requested') + ' · ' + requestId);
    await expect(page.locator(`[data-paid-item="${item.id}"] form`)).toHaveCount(0);
    await enterPosition();
    const response = page.waitForResponse(r => r.url().endsWith('/api/actions/return.request'));
    await form.getByRole('button', { name: copy[locale].requestReturn, exact: true }).click();
    const created = await (await response).json(); expect(created.ok).toBe(true);
    await expect(form.locator('.action-result')).toContainText(created.value.returnRequestId);
    expect(created.value).toMatchObject({ returnRequestId: requestId, replayed: true });
    expect((await runtime.query('SELECT id FROM public.commerce_return_requests WHERE order_id=$1', [f.orderRef])).rows)
      .toEqual([{ id: requestId }]);
    const key = randomUUID(), first = await call(page, 'return.request', input, key); expect(first.ok).toBe(true);
    expect(first.value.returnRequestId).not.toBe(requestId);
    const replay = await call(page, 'return.request', { ...input, orderRef: f.orderRef.toUpperCase(), customerNote: '' }, key);
    expect(replay.ok).toBe(true); expect(replay.replayed).toBe(true); expect(replay.value.returnRequestId).toBe(first.value.returnRequestId);
    const count = async () => (await runtime.query('SELECT count(*)::int AS n FROM public.commerce_return_requests WHERE order_id=$1', [f.orderRef])).rows[0].n;
    const before = await count();
    for (const forged of ['requestedBy','actorUserId','principalRef','customerRef','idempotencyKey'])
      expect((await call(page, 'return.request', { ...input, [forged]: randomUUID() })).code).toBe('starter_input_invalid');
    for (const invalid of [{ ...input, lines: [...input.lines, ...input.lines] }, { ...input, reasonCode: 'unconfigured' }])
      expect((await call(page, 'return.request', invalid)).code).toBe('starter_input_invalid');
    for (const invalid of [{ ...input, lines: [{ orderItemId: randomUUID(), quantity: 1 }] },
      { ...input, lines: [{ orderItemId: item.id, quantity: Number(item.quantity) + 1 }] },
      { ...input, customerNote: 'Changed replay' }])
      expect((await call(page, 'return.request', invalid, key)).ok).toBe(false);
    expect(await count()).toBe(before);
    await context.clearCookies();
    expect((await call(page, 'return.request', input)).code).toBe('customer_session_required');
    const foreign = await pendingCheckout(page, locale); await signIn(page, foreign.email, locale);
    expect((await call(page, 'return.request', input, key)).code).toBe('starter_return_refused');
    expect((await call(page, 'return.request', input)).code).toBe('starter_return_refused'); expect(await count()).toBe(before);
  });

  test(`${locale}: returns portal hands off a received refund without moving money`, async ({ page, browser }) => {
    const buyer = await preferencesCustomer(page, locale);
    const config = structuredClone(configurations[material.id]!);
    const pl = isPolish(locale);
    const orderRef = randomUUID(), orderItemId = randomUUID();
    // Start from a paid sale. The buyer, receipt and handoff use the installed host.
    await owner.query(`WITH sale AS (INSERT INTO public.commerce_orders(id,client_id,status,currency_code,total_amount_minor,metadata)
      VALUES($1,$2,'paid',$3,200,$4) RETURNING id)
      INSERT INTO public.commerce_order_items(id,order_id,line_ordinal,quantity,unit_amount_minor,line_amount_minor)
      SELECT $5,id,1,2,100,200 FROM sale`,
    [orderRef, buyer.clientId, config.market.currency, { orderDraftSnapshot: { lines: [{ sku: config.offer.products[0]!.sku }] } }, orderItemId]);
    const created = await call(page, 'return.request', { orderRef, reasonCode: config.returns.reasons[0]!.code, lines: [{ orderItemId, quantity: 1 }] });
    expect(created.ok).toBe(true);
    const returnRef = created.value.returnRequestId;
    const target = routes.admin[locale] + '?return=' + returnRef + '#returns';
    const reference = 'refund:' + returnRef;
    const scope = { kind: 'order', id: orderRef };
    expect((await call(page, 'operator.exceptionsList', { scope, reference })).code).toBe('operator_required');
    const lead = await browser.newPage({ baseURL: material.baseURL });
    const colleague = await browser.newPage({ baseURL: material.baseURL });
    const leadId = await portalOperator(lead, locale);
    const colleagueId = await portalOperator(colleague, locale);
    const detail = lead.locator(`[data-return-id="${returnRef}"]`);
    const card = (session: Page) => session.getByRole('article').filter({ hasText: reference });
    try {
      expect((await call(lead, 'operator.hold', { orderRef, reason: 'manual_support' })).ok).toBe(true);
      expect((await call(lead, 'operator.returnApprove', { returnRef, refundMode: 'partial', refundAmountCents: 50 })).ok).toBe(true);
      expect((await call(lead, 'operator.returnRecordReceipt', {
        returnRef, receivedCondition: 'opened', lines: [{ orderItemId, quantity: 1 }],
      })).ok).toBe(true);
      await lead.goto(target);
      await expect(detail).toContainText(reference);
      await expect(detail).toContainText('50 ' + config.market.currency);
      const received = await detail.locator('[data-received-at]').getAttribute('data-received-at');
      const due = new Date(Date.parse(received!) + 3_600_000).toISOString();
      await detail.getByRole('link', { name: pl ? 'Otwórz sprawę refundacji' : 'Open refund case' }).click();
      await expect(card(lead)).toContainText(pl ? 'zewnętrznym zgłoszeniu' : 'external ticket');
      await expect(card(lead)).toContainText(pl ? 'dyżurnego' : 'duty lead');
      await expect(lead.getByTestId('admin-workspace-shell').getByRole('article')).toHaveCount(1);
      await expect(card(lead)).toContainText(pl ? 'nie zleca ani nie potwierdza' : 'does not initiate or confirm');
      await expect(card(lead).getByRole('button')).toHaveCount(0);
      expect((await call(lead, 'operator.exceptionsList', { scope })).value.items).toHaveLength(2);
      expect((await call(lead, 'operator.exceptionsList', { reference })).code).toBe('starter_input_invalid');
      expect((await call(lead, 'operator.exceptionsList', { scope, reference: 'refund:' })).code).toBe('starter_input_invalid');
      const mismatched = new URL(lead.url());
      mismatched.searchParams.set('caseId', randomUUID());
      await colleague.goto(mismatched.href);
      await expect(colleague.getByText(pl ? 'Brak otwartej sprawy dla tego zwrotu i zamówienia.' : 'No open case matches this refund and order.')).toBeVisible();
      await expect(card(colleague)).toHaveCount(0);
      // A broken roster must never look like external ticket ownership.
      await owner.query('INSERT INTO public.support_assignment_roster(store_id,lead_id,supervisor_id) VALUES($1,$2,$3)',
        [material.id, leadId, randomUUID()]);
      await lead.reload();
      await expect(card(lead).getByRole('alert')).toContainText(pl ? 'dyżuru i dostępu do danych' : 'roster and storage');
      await expect(card(lead)).not.toContainText(pl ? 'zewnętrznym zgłoszeniu' : 'external ticket');
      await owner.query('UPDATE public.support_assignment_roster SET supervisor_id=$2 WHERE store_id=$1', [material.id, colleagueId]);
      await lead.reload();
      await expect(card(lead).getByRole('alert')).toContainText('./lifecycle care');
      await expect(card(lead).getByRole('button')).toHaveCount(0);
      config.renewal.subscriptionCare.enabled = false;
      expect(await runScheduledCare(material.runtimeUrl, config)).toEqual({ kind: 'refused', code: 'disabled' });
      await lead.reload();
      const current = (await call(lead, 'operator.exceptionsList', { scope, reference, limit: 1 })).value;
      expect(current.items).toMatchObject([{ reference, assignment: { ownerId: leadId, claimed: false, originalDueAt: due } }]);
      const email = (id: string) => current.staff.members.find((member: { principalId: string }) => member.principalId === id).email;
      const responsible = (id: string) => (pl ? 'Odpowiada ' : 'Responsible operator ') + email(id);
      await expect(card(lead)).toContainText(responsible(leadId));
      await card(lead).getByRole('button', { name: pl ? 'Przejmij' : 'Claim', exact: true }).click();
      await card(lead).getByRole('combobox').selectOption({ label: email(colleagueId) });
      await card(lead).getByRole('button', { name: pl ? 'Przekaż' : 'Transfer' }).click();
      await expect(card(lead)).toContainText((pl ? 'przyjęcia przez ' : 'accepted by ') + email(colleagueId));
      await colleague.goto(lead.url());
      await lead.goto(target);
      await expect(detail).toContainText((pl ? 'Opiekun ' : 'Owner ') + leadId);
      await expect(detail).toContainText((pl ? 'Proponowany odbiorca ' : 'Proposed recipient ') + colleagueId);
      await detail.getByRole('link', { name: pl ? 'Otwórz sprawę refundacji' : 'Open refund case' }).click();
      await expect(card(colleague)).toContainText(responsible(leadId));
      await card(colleague).getByRole('button', { name: pl ? 'Przyjmij' : 'Accept', exact: true }).click();
      await expect(card(colleague)).toContainText(responsible(colleagueId));
      await lead.reload();
      await expect(card(lead)).toContainText(responsible(colleagueId));
      await expect(card(lead).locator('time').first()).toHaveAttribute('datetime', due);
      await card(lead).locator('summary').click();
      await expect(card(lead).locator('details time')).toHaveAttribute('datetime', due);
      const history = card(lead).getByRole('listitem');
      await expect(history.filter({ hasText: pl ? 'Proponowany odbiorca' : 'Proposed recipient' })).toContainText(
        (pl ? 'Opiekun ' : 'Owner ') + email(leadId) + (pl ? ' · Proponowany odbiorca ' : ' · Proposed recipient ') + email(colleagueId));
      const accepted = history.filter({ hasText: pl ? 'Przyjęcie przez' : 'Accepted by' });
      await expect(accepted).toContainText((pl ? 'Poprzedni opiekun ' : 'Previous owner ') + email(leadId)
        + (pl ? ' · Przyjęcie przez ' : ' · Accepted by ') + email(colleagueId));
      await stubFirst(lead, '**/api/actions/operator.exceptionsList', async route => {
        const response = await route.fetch();
        const json = await response.json();
        json.value.items[0].assignment.history.splice(1);
        await route.fulfill({ response, json });
      });
      await lead.reload();
      await card(lead).locator('summary').click();
      await expect(accepted).toContainText(pl ? 'Poprzedni opiekun nieznany' : 'Previous owner unknown');
      await expect(accepted).not.toContainText(email(leadId));
      await card(lead).getByRole('link', { name: pl ? 'Sprawdź zatwierdzoną kwotę' : 'Check approved amount' }).click();
      await expect(detail).toContainText((pl ? 'Opiekun ' : 'Owner ') + colleagueId);
      await expect(detail).not.toContainText(pl ? 'Proponowany odbiorca' : 'Proposed recipient');
      await expect(detail).toContainText(due);
      await expect(detail).toContainText('50 ' + config.market.currency);
      await expect(detail.locator('[data-refund-decision]')).toHaveAttribute('data-refund-decision', 'review');
      expect((await runtime.query('SELECT public.payment_order_refunds(id) AS refunds,status FROM public.commerce_orders WHERE id=$1', [orderRef])).rows)
        .toEqual([{ refunds: null, status: 'paid' }]);
    } finally {
      await owner.query('DELETE FROM public.support_assignment_roster WHERE store_id=$1 AND lead_id=$2', [material.id, leadId]);
      await Promise.all([lead.close(), colleague.close()]);
    }
  });

  test(`${locale}: returns portal admin decisions use exact reference and record intent without execution`, async ({ page, context }) => {
    // The full, partial and no-refund approvals each name a separate purchased unit.
    const f = await pendingCheckout(page, locale, 'one_time', undefined, undefined, 3);
    expect((await call(page, 'payment.simulate', { orderRef: f.orderRef, token: f.token, outcome: 'captured' })).ok).toBe(true);
    await signIn(page, f.email, locale);
    const item = (await runtime.query('SELECT id FROM public.commerce_order_items WHERE order_id=$1 ORDER BY line_ordinal LIMIT 1', [f.orderRef])).rows[0];
    const refs: string[] = [];
    for (let i = 0; i < 4; i++) {
      const result = await call(page, 'return.request', { orderRef: f.orderRef, reasonCode: configurations[material.id]!.returns.reasons[0]!.code,
        customerNote: `Request ${i}`, lines: [{ orderItemId: item.id, quantity: 1 }] });
      expect(result.ok).toBe(true); refs.push(result.value.returnRequestId);
    }
    const effects = async () => (await owner.query(`SELECT jsonb_build_object('order',(SELECT to_jsonb(o) FROM public.commerce_orders o WHERE id=$1),
      'truth',(SELECT jsonb_agg(to_jsonb(t) ORDER BY t.id) FROM public.payment_truth_events t JOIN public.commerce_settlement_intents i ON i.id=t.settlement_intent_id WHERE i.order_id=$1),
      'stock',(SELECT jsonb_agg(to_jsonb(r) ORDER BY r.id) FROM public.fulfillment_inventory_reservations r WHERE purchase_order_id=$1),
      'subscriptions',(SELECT jsonb_agg(to_jsonb(s) ORDER BY s.id) FROM public.subscriptions s JOIN public.subscription_activations a ON a.subscription_id=s.id WHERE a.order_id=$1)) AS value`, [f.orderRef])).rows[0].value;
    const before = await effects(); await context.clearCookies(); await portalOperator(page, locale);
    const forms = page.locator('#returns form'); await expect(forms.first()).toBeVisible(); await accessible(page.locator('#returns'));
    await forms.first().locator('[name=returnRef]').fill(refs[0]!.toUpperCase());
    await forms.first().getByRole('button', { name: copy[locale].approveReturn, exact: true }).click();
    await expect(forms.first().locator('.action-result')).toContainText('approved');
    await forms.nth(1).locator('[name=returnRef]').fill(refs[1]!);
    await forms.nth(1).getByRole('button', { name: copy[locale].rejectReturn, exact: true }).click();
    await expect(forms.nth(1).locator('.action-result')).toContainText('rejected');
    for (const [index, refundMode] of [[2,'partial'],[3,'none']] as const) {
      const key = randomUUID(), input = { returnRef: refs[index]!.toUpperCase(), refundMode, refundAmountCents: 0, adminNote: 'Original decision' };
      expect((await call(page, 'operator.returnApprove', input, key)).ok).toBe(true);
      const replay = await call(page, 'operator.returnApprove', { ...input, adminNote: 'Later note' }, key);
      expect(replay.ok).toBe(true); expect(replay.replayed).toBe(true);
      expect((await call(page, 'operator.returnReject', { returnRef: refs[index] })).code).toBe('starter_return_refused');
    }
    const rows = (await runtime.query('SELECT refund_mode,refund_amount_minor,admin_note FROM public.commerce_return_requests WHERE id=ANY($1::uuid[]) ORDER BY refund_mode', [refs.slice(2)])).rows;
    expect(rows).toEqual([{ refund_mode: 'none', refund_amount_minor: null, admin_note: 'Original decision' }, { refund_mode: 'partial', refund_amount_minor: '0', admin_note: 'Original decision' }]);
    expect((await call(page, 'operator.returnApprove', { returnRef: f.orderRef })).code).toBe('starter_return_refused');
    expect((await call(page, 'operator.returnApprove', { returnRef: refs[0], refundMode: 'partial' })).code).toBe('starter_input_invalid');
    expect(await effects()).toEqual(before);
    expect((await runtime.query("SELECT event_type,count(*)::int AS n FROM public.outbox_events WHERE aggregate_id=ANY($1::uuid[]) AND event_type LIKE 'commerce.return.%' GROUP BY event_type ORDER BY event_type", [refs])).rows)
      .toEqual([{ event_type: 'commerce.return.approved', n: 3 }, { event_type: 'commerce.return.rejected', n: 1 }]);
    const removed = await page.request.post(`${material.baseURL}/api/actions/operator.returns`, { data: {}, headers: { Origin: material.baseURL, 'X-Starter-Request': '1' } }); expect(removed.status()).toBe(404);
    await newCustomerSession(page, f.email, locale);
    await page.goto(routes.invoices[locale] + '?' + new URLSearchParams({ orderRef: f.orderRef }));
    const decisions = page.locator('[data-return-status]');
    await expect(decisions).toHaveCount(refs.length);
    for (const ref of refs) {
      const expected = ref === refs[1] ? (isPolish(locale) ? 'Odrzucono' : 'Rejected') : (isPolish(locale) ? 'Zatwierdzono' : 'Approved');
      await expect(decisions.filter({ hasText: ref })).toHaveText(expected + ' · ' + ref);
    }
  });

  test(`${locale}: returns portal refuses unpaid targets, distributor, revoked and missing Commerce identities`, async ({ page, context }) => {
    const f = await pendingCheckout(page, locale); await signIn(page, f.email, locale);
    const item = (await runtime.query('SELECT id FROM public.commerce_order_items WHERE order_id=$1 ORDER BY line_ordinal LIMIT 1', [f.orderRef])).rows[0];
    expect((await call(page, 'return.request', { orderRef: f.orderRef, reasonCode: configurations[material.id]!.returns.reasons[0]!.code,
      lines: [{ orderItemId: item.id, quantity: 1 }] })).code).toBe('starter_return_refused');
    const decisions = ['operator.returnApprove','operator.returnReject'];
    await context.clearCookies(); await portalOperator(page, locale, 'distributor');
    for (const operation of decisions) expect((await call(page, operation, { returnRef: randomUUID() })).code).toBe('operator_required');
    await context.clearCookies(); const principal = await portalOperator(page, locale);
    for (const operation of decisions) for (const field of ['actorUserId','principalRef','operatorRef','requestedBy','idempotencyKey'])
      expect((await call(page, operation, { returnRef: randomUUID(), [field]: principal })).code).toBe('starter_input_invalid');
    await owner.query('DELETE FROM public.commerce_operators WHERE id=$1', [principal]);
    for (const operation of decisions) expect((await call(page, operation, { returnRef: randomUUID() })).code).toBe('operator_required');
    await owner.query("INSERT INTO public.commerce_operators(id,label) VALUES($1,'Demonstration administrator')", [principal]);
    const root = (await owner.query("SELECT principal_id FROM public.platform_human_memberships WHERE membership_state='active' AND role='admin' AND principal_id<>$1 LIMIT 1", [principal])).rows[0].principal_id;
    const invitations = createDirectOperatorInvitationStore({ connectionString: material.ownerUrl });
    try { await invitations.remove({ actorPrincipalId: root, targetPrincipalId: principal }); } finally { await invitations.close(); }
    for (const operation of [...decisions, 'operator.returnInspect']) expect((await call(page, operation, { returnRef: randomUUID() })).code).toBe('operator_required');
    expect((await runtime.query('SELECT count(*)::int AS n FROM public.commerce_return_requests WHERE order_id=$1', [f.orderRef])).rows[0].n).toBe(0);
  });

  test(`${locale}: payment guidance exact declined bearer is safe, read-only, localized and suppressed after capture`, async ({ page }) => {
    const f = await pendingCheckout(page, locale);
    const input = { orderRef: f.orderRef, token: f.token };
    expect((await call(page, 'payment.simulate', { ...input, outcome: 'refused' })).ok).toBe(true);
    const counts = async () => (await owner.query(`SELECT (SELECT count(*) FROM public.payment_truth_events)::int AS truth,
      (SELECT count(*) FROM public.payment_simulator_attempts)::int AS attempts`)).rows[0];
    const before = await counts();
    const result = await call(page, 'checkout.read', input); expect(result.ok).toBe(true);
    expect(result.value.recoveryGuidance).toMatchObject({ version: 1, purchaseContext: 'one_time', cause: 'generic_decline',
      methodKind: null, methodKey: null, operation: null, restriction: null, consecutiveRefusals: null, emphasis: 'normal', actions: ['change_instrument','change_method'] });
    expect(result.value.snapshot).toBeUndefined(); expect(result.value.attempts).toBeUndefined();
    await page.goto(routes.completion[locale] + '?token=' + encodeURIComponent(f.token));
    await expect(page.locator('[data-payment-guidance]')).toContainText(copy[locale].guidanceBody); await accessible(page.locator('main'));
    await page.reload(); await expect(page.locator('[data-payment-guidance]')).toBeVisible(); expect(await counts()).toEqual(before);
    await page.getByRole('button', { name: copy[locale].simulatePaid, exact: true }).click();
    await expect(page.locator('main')).toContainText(copy[locale].recoveryPaid); await expect(page.locator('[data-payment-guidance]')).toHaveCount(0);
    expect((await call(page, 'checkout.read', input)).value.recoveryGuidance).toBeUndefined();
  });

  test(`${locale}: payment guidance never borrows foreign, revoked or expired authority`, async ({ page, context }) => {
    const f = await pendingCheckout(page, locale), other = await pendingCheckout(page, locale);
    expect((await call(page, 'payment.simulate', { orderRef: f.orderRef, token: f.token, outcome: 'refused' })).ok).toBe(true);
    const data = { orderRef: f.orderRef, token: f.token };
    for (const forged of ['clientId','paymentIntentId','principalRef','claims'])
      expect((await call(page, 'checkout.read', { ...data, [forged]: randomUUID() })).code).toBe('starter_input_invalid');
    expect((await call(page, 'checkout.read', { ...data, token: other.token })).ok).toBe(false);
    await signIn(page, other.email, locale); expect((await call(page, 'checkout.read', data)).ok).toBe(false); await context.clearCookies();
    await owner.query('UPDATE public.commerce_checkout_recovery_tokens SET created_at=$2,expires_at=$3 WHERE order_id=$1', [f.orderRef, new Date(Date.now() - 3 * 86400000).toISOString(), new Date(Date.now() - 2 * 86400000).toISOString()]);
    expect((await call(page, 'checkout.read', data)).code).toBe('starter_recovery_expired');
    await owner.query('UPDATE public.commerce_checkout_recovery_tokens SET revoked_at=now() WHERE order_id=$1', [other.orderRef]);
    expect((await call(page, 'checkout.read', { orderRef: other.orderRef, token: other.token })).code).toBe('starter_recovery_unavailable');
  });

  test(`${locale}: payment guidance absent evidence and indeterminate attempts show the authority wait without guidance`, async ({ page }) => {
    const f = await pendingCheckout(page, locale, 'subscription');
    const input = { orderRef: f.orderRef, token: f.token };
    expect((await call(page, 'checkout.read', input)).value.recoveryGuidance).toBeUndefined();
    expect((await call(page, 'payment.simulate', { ...input, outcome: 'indeterminate' })).ok).toBe(true);
    expect((await call(page, 'checkout.read', input)).value.recoveryGuidance).toBeUndefined();
    await page.goto(routes.completion[locale] + '?token=' + encodeURIComponent(f.token));
    await expect(page.getByRole('button', { name: copy[locale].simulatePaid, exact: true })).toBeVisible();
    await expect(page.locator('[data-payment-guidance]')).toHaveCount(0);
    const declined = await pendingCheckout(page, locale, 'subscription');
    const credential = { orderRef: declined.orderRef, token: declined.token };
    expect((await call(page, 'payment.simulate', { ...credential, outcome: 'refused' })).ok).toBe(true);
    expect((await call(page, 'checkout.read', credential)).value.recoveryGuidance.purchaseContext).toBe('subscription_initial');
    const { createPostgresSandboxPaymentSimulator } = await import('@openlup/platform/payments');
    const simulator = createPostgresSandboxPaymentSimulator(runtime, configurations[material.id]!.purchase.sandbox);
    const intent = (await runtime.query('SELECT id FROM public.commerce_settlement_intents WHERE order_id=$1', [declined.orderRef])).rows[0].id;
    const attempt = await simulator.readAttempt({ settlementIntentId: intent }); expect(!!attempt).toBe(true);
    await simulator.recordObservation({ attemptId: attempt!.id, idempotencyKey: randomUUID(), outcome: 'captured', occurredAt: new Date().toISOString() });
    const observed = await call(page, 'checkout.read', credential);
    expect(observed.ok).toBe(true); expect(observed.value.status).toBe('pending_payment'); expect(observed.value.recoveryGuidance).toBeUndefined();
  });

  test(`${locale}: pending attempt shows the authority wait, settles once by decline and stays payable`, async ({ page }) => {
    const f = await pendingCheckout(page, locale), input = { orderRef: f.orderRef, token: f.token };
    expect((await call(page, 'payment.simulate', { ...input, outcome: 'indeterminate' })).ok).toBe(true);
    await page.goto(routes.completion[locale] + '?token=' + encodeURIComponent(f.token));
    await expect(stateLine(page)).toHaveAttribute(storefrontAnchor.attribute.state, storefrontAnchor.state.awaiting_authority);
    // Only the controls that settle this attempt: no payment form and no control that begins another attempt.
    await expect(page.getByRole('button', { name: copy[locale].recoveryPay, exact: true })).toHaveCount(0);
    await expect(page.locator('[data-starter-sandbox-outcome="refused"]')).toHaveCount(1);
    const settle = page.waitForRequest(request => request.url().endsWith('/api/actions/checkout.paymentSimulate'));
    await page.getByRole('button', { name: copy[locale].simulateDeclined, exact: true }).click();
    const attemptRef = (await settle).postDataJSON().attemptRef as string;
    await expect(stateLine(page)).toHaveAttribute(storefrontAnchor.attribute.state, storefrontAnchor.state.declined);
    const effects = async () => (await owner.query(`SELECT
      (SELECT count(*) FROM public.commerce_settlement_transitions t JOIN public.commerce_settlement_intents i ON i.id=t.intent_id WHERE i.order_id=$1 AND t.outcome='failed')::int AS failed,
      (SELECT count(*) FROM public.payment_truth_events e JOIN public.commerce_settlement_intents i ON i.id=e.settlement_intent_id WHERE i.order_id=$1)::int AS truth,
      (SELECT count(*) FROM public.payment_truth_events e JOIN public.commerce_settlement_intents i ON i.id=e.settlement_intent_id WHERE i.order_id=$1 AND e.state='open')::int AS open,
      (SELECT count(*) FROM public.payment_simulator_observations WHERE attempt_id=$2 AND outcome='refused')::int AS observations`, [f.orderRef, attemptRef])).rows[0];
    // The decline records its own truth record and settles the open indeterminate one with the same failed transition.
    const declined = await effects();
    expect(declined).toEqual({ failed: 1, truth: 2, open: 0, observations: 1 });
    // The identical settle again, before any retry: the same answer and no second effect.
    expect((await call(page, 'checkout.paymentSimulate', { ...input, attemptRef, outcome: 'refused' })).ok).toBe(true);
    expect(await effects()).toEqual(declined);
    // Only then pay again: the decline settled the open indeterminate record, so a second attempt begins.
    await page.getByRole('button', { name: copy[locale].recoveryPay, exact: true }).click();
    await expect.poll(async () => (await attemptRows(f.orderRef))).toBe(2);
    await expect(page.locator('main')).not.toContainText('payment_simulator_truth_unresolved');
  });

  test(`${locale}: pending attempt re-read shows the late settlement within 10 s and keeps a 3 s quiet window`, async ({ page }) => {
    const f = await pendingCheckout(page, locale), input = { orderRef: f.orderRef, token: f.token };
    expect((await call(page, 'payment.simulate', { ...input, outcome: 'indeterminate' })).ok).toBe(true);
    await page.goto(routes.completion[locale] + '?token=' + encodeURIComponent(f.token));
    await expect(stateLine(page)).toHaveAttribute(storefrontAnchor.attribute.state, storefrontAnchor.state.awaiting_authority);
    await page.reload();
    await expect(stateLine(page)).toHaveAttribute(storefrontAnchor.attribute.state, storefrontAnchor.state.awaiting_authority);
    // On the real clock: the page settles between readings, so a proof harness's 3 s quiet window is met while it is pending.
    await createPageHandle(page).settled({ quietMs: 3_000, timeoutMs: 13_000 });
    // Status routes are slowed by 1 s per request; the late settle shows paid within 10 s.
    await page.route(/\/api\/actions\/checkout\.(?:recovery|payment|read)$/, async route => { await new Promise(resolve => setTimeout(resolve, 1_000)); await route.continue(); });
    const attemptRef = (await call(page, 'checkout.payment', { action: 'inspect', ...input })).value.attemptRef as string;
    expect((await call(page, 'checkout.paymentSimulate', { ...input, attemptRef, outcome: 'captured' })).ok).toBe(true);
    await expect(stateLine(page)).toHaveAttribute(storefrontAnchor.attribute.state, storefrontAnchor.state.paid, { timeout: 10_000 });
    await page.unrouteAll();
  });

  test(`${locale}: pending attempt re-read shows the late settlement on the page clock and stops on hide and leave`, async ({ page }) => {
    const f = await pendingCheckout(page, locale), input = { orderRef: f.orderRef, token: f.token };
    expect((await call(page, 'payment.simulate', { ...input, outcome: 'indeterminate' })).ok).toBe(true);
    const reads: Array<{ at: number; path: string }> = [];
    page.on('request', request => { const path = new URL(request.url()).pathname;
      if (/\/api\/actions\/checkout\.(?:recovery|payment|read|continuation)$/.test(path)) reads.push({ at: Date.now(), path }); });
    const clock = await pageClock(page);
    await page.goto(routes.completion[locale] + '?token=' + encodeURIComponent(f.token));
    await expect(stateLine(page)).toHaveAttribute(storefrontAnchor.attribute.state, storefrontAnchor.state.awaiting_authority);
    // A reload and three gaps begin no attempt.
    await page.reload();
    await expect(stateLine(page)).toHaveAttribute(storefrontAnchor.attribute.state, storefrontAnchor.state.awaiting_authority);
    for (let gap = 0; gap < 3; gap += 1) await clock.advance(4_000);
    await clock.idle();
    expect(await attemptRows(f.orderRef)).toBe(1);
    // Mid-reading hide: a hidden page starts no further request of the reading in flight and renders nothing late.
    let release!: () => void;
    const hidden = new Promise<void>(resolve => { release = resolve; });
    await page.route('**/api/actions/checkout.recovery', async route => { await hidden; await route.continue(); });
    const reading = page.waitForRequest(request => request.url().endsWith('/api/actions/checkout.recovery'), { timeout: 6_000 });
    let hiddenAt: number;
    try {
      await clock.advance(4_000);
      await reading;
      await hidePage(page);
      hiddenAt = Date.now();
    } finally { release(); }
    await clock.advance(3 * 4_000);
    await clock.idle();
    expect(reads.filter(read => read.at > hiddenAt)).toEqual([]);
    await page.unroute('**/api/actions/checkout.recovery');
    // Shown again: one reading sees the pending attempt. Use its answer so capture
    // cannot land between the page's recovery and payment reads.
    const resumed = page.waitForResponse(response => {
      if (!response.url().endsWith('/api/actions/checkout.payment')) return false;
      const request = response.request().postDataJSON();
      return request.action === 'inspect' && request.orderRef === f.orderRef;
    });
    await showPage(page);
    const inspection = await (await resumed).json();
    expect(inspection).toMatchObject({ ok: true, value: { orderRef: f.orderRef, attemptRef: expect.any(String),
      state: 'indeterminate', paymentBlocked: false } });
    const attemptRef = inspection.value.attemptRef as string;
    await expect(stateLine(page)).toHaveAttribute(storefrontAnchor.attribute.state, storefrontAnchor.state.awaiting_authority);
    expect((await call(page, 'checkout.paymentSimulate', { ...input, attemptRef, outcome: 'captured' })).ok).toBe(true);
    const beforeGap = reads.length;
    await clock.advance(4_000);
    await expect(stateLine(page)).toHaveAttribute(storefrontAnchor.attribute.state, storefrontAnchor.state.paid, { timeout: 10_000 });
    expect(reads[beforeGap]?.path).toBe('/api/actions/checkout.recovery');
    // Leaving through client navigation disposes the loop: no status request over three gaps.
    const other = await pendingCheckout(page, locale);
    expect((await call(page, 'payment.simulate', { orderRef: other.orderRef, token: other.token, outcome: 'indeterminate' })).ok).toBe(true);
    await page.goto(routes.completion[locale] + '?token=' + encodeURIComponent(other.token));
    await expect(stateLine(page)).toHaveAttribute(storefrontAnchor.attribute.state, storefrontAnchor.state.awaiting_authority);
    await page.locator('main a').filter({ hasText: copy[locale].account }).first().click();
    const leftAt = Date.now();
    await clock.advance(3 * 4_000);
    await clock.idle();
    expect(reads.filter(read => read.at > leftAt)).toEqual([]);
  });

  test(`${locale}: pending attempt hidden while a sandbox action awaits its response starts no status request`, async ({ page }) => {
    const f = await pendingCheckout(page, locale);
    expect((await call(page, 'payment.simulate', { orderRef: f.orderRef, token: f.token, outcome: 'indeterminate' })).ok).toBe(true);
    const clock = await pageClock(page);
    await page.goto(routes.completion[locale] + '?token=' + encodeURIComponent(f.token));
    await expect(stateLine(page)).toHaveAttribute(storefrontAnchor.attribute.state, storefrontAnchor.state.awaiting_authority);
    let answered = 0;
    await page.route('**/api/actions/checkout.paymentSimulate', async route => {
      await new Promise(resolve => setTimeout(resolve, 1_500)); await route.continue(); answered = Date.now(); });
    const reads: number[] = [];
    page.on('request', request => { if (/\/api\/actions\/checkout\.(?:recovery|payment|read|continuation)$/.test(new URL(request.url()).pathname)) reads.push(Date.now()); });
    await page.getByRole('button', { name: copy[locale].simulateIndeterminate, exact: true }).click();
    await hidePage(page);
    const hiddenAt = Date.now();
    await expect.poll(() => answered, { timeout: 5_000 }).toBeGreaterThan(0);
    await clock.advance(2 * 4_000);
    await clock.idle();
    expect(reads.filter(at => at > hiddenAt)).toEqual([]);
  });

  // After the reload, advancing the page clock could run before the status re-read armed its first gap,
  // so this test keeps real waits.
  test(`${locale}: pending recreated attempt starts the re-read on the payment answer and after a reload`, async ({ page }) => {
    const f = await expiredCheckout(page, locale);
    await owner.query("UPDATE public.commerce_orders SET created_at=now()-interval '2 days' WHERE id=$1", [f.orderRef]);
    await owner.query("UPDATE public.commerce_checkout_recovery_tokens SET created_at=now()-interval '2 days',expires_at=now()-interval '1 day' WHERE order_id=$1", [f.orderRef]);
    const reads = statusReads(page);
    await page.goto(routes.completion[locale] + '?' + new URLSearchParams({ token: f.token }));
    await page.getByRole('button', { name: copy[locale].recoveryPay, exact: true }).click();
    await expect(page.getByRole('button', { name: copy[locale].simulatePaid, exact: true })).toBeVisible();
    // The payment's own answer shows the pending attempt: a loop reading follows one gap later.
    const shownAt = Date.now();
    await expect.poll(() => reads.filter(read => read.at > shownAt).length, { timeout: 6_000 }).toBeGreaterThan(0);
    // After a reload the recovery read shows it again, and the late settle is shown within 10 s.
    await page.reload();
    await expect(page.getByRole('button', { name: copy[locale].simulatePaid, exact: true })).toBeVisible();
    const replacement = (await runtime.query('SELECT id FROM public.commerce_orders WHERE recreated_from_order_id=$1', [f.orderRef])).rows[0].id as string;
    const attemptRef = (await owner.query('SELECT a.id FROM public.payment_simulator_attempts a JOIN public.commerce_settlement_intents i ON i.id=a.settlement_intent_id WHERE i.order_id=$1', [replacement])).rows[0].id as string;
    expectOperationValue('checkout.recovery', await call(page, 'checkout.recoverySimulate', { token: f.token, orderRef: replacement, attemptRef, outcome: 'captured' }));
    // The late settle ends the loop; the expired source link is answered without paid status.
    await expect(page.locator('main')).toContainText(copy[locale].recoveryExpired, { timeout: 10_000 });
  });

  test(`${locale}: pending attempt after 60 readings reads once for a sandbox action and starts no loop`, async ({ page }) => {
    const f = await pendingCheckout(page, locale);
    expect((await call(page, 'payment.simulate', { orderRef: f.orderRef, token: f.token, outcome: 'indeterminate' })).ok).toBe(true);
    const clock = await pageClock(page);
    const reads = statusReads(page);
    const readings = () => reads.filter(read => read.path === 'recovery').length;
    await page.goto(routes.completion[locale] + '?token=' + encodeURIComponent(f.token));
    await expect(stateLine(page)).toHaveAttribute(storefrontAnchor.attribute.state, storefrontAnchor.state.awaiting_authority);
    const first = readings();
    for (let reading = 1; reading <= 60; reading += 1) {
      await clock.advance(4_000);
      await expect.poll(readings).toBe(first + reading);
    }
    await clock.advance(4_000 * 3);
    await clock.idle();
    expect(readings()).toBe(first + 60);
    // The buyer's action on the same attempt is answered by one read; the limit stop holds.
    await page.getByRole('button', { name: copy[locale].simulateIndeterminate, exact: true }).click();
    await expect.poll(readings).toBe(first + 61);
    await clock.advance(4_000 * 5);
    await clock.idle();
    expect(readings()).toBe(first + 61);
  });

  test(`${locale}: pending attempt re-read gives every status request the remaining budget as its timeout`, async ({ page }) => {
    const f = await pendingCheckout(page, locale);
    expect((await call(page, 'payment.simulate', { orderRef: f.orderRef, token: f.token, outcome: 'indeterminate' })).ok).toBe(true);
    await page.goto(routes.completion[locale] + '?token=' + encodeURIComponent(f.token));
    await expect(stateLine(page)).toHaveAttribute(storefrontAnchor.attribute.state, storefrontAnchor.state.awaiting_authority);
    const reads = statusReads(page);
    await page.route('**/api/actions/checkout.recovery', async route => {
      await new Promise(resolve => setTimeout(resolve, 12_000)); await route.abort().catch(() => undefined); });
    // Each reading of the clock moves it 1.5 s on, so a second reading of a budget lands past its deadline.
    await page.evaluate(() => { const real = Date.now.bind(Date); let offset = 0; Date.now = () => { offset += 1_500; return real() + offset; }; });
    // A hung request is cut at what remained of the budget, never at the transport's 20 s default.
    await expect.poll(() => reads.filter(read => read.path === 'recovery').length, { timeout: 14_000 }).toBeGreaterThanOrEqual(2);
    const [cut, next] = reads.filter(read => read.path === 'recovery');
    expect(next!.at - cut!.at).toBeLessThan(8_000);
    await page.unrouteAll({ behavior: 'ignoreErrors' });
  });

  test(`${locale}: pending attempt shown twice before the return read answers reads once more`, async ({ page }) => {
    const f = await pendingCheckout(page, locale);
    expect((await call(page, 'payment.simulate', { orderRef: f.orderRef, token: f.token, outcome: 'indeterminate' })).ok).toBe(true);
    const clock = await pageClock(page);
    await page.goto(routes.completion[locale] + '?token=' + encodeURIComponent(f.token));
    await expect(stateLine(page)).toHaveAttribute(storefrontAnchor.attribute.state, storefrontAnchor.state.awaiting_authority);
    const reads = statusReads(page);
    // Unrouting hands an in-flight request on, so a late continue may find it handled.
    await page.route('**/api/actions/checkout.recovery', async route => { await new Promise(resolve => setTimeout(resolve, 1_500)); await route.continue().catch(() => undefined); });
    await hidePage(page);
    const returned = page.waitForRequest(request => request.url().endsWith('/api/actions/checkout.recovery'));
    await showPage(page);
    await returned;
    await hidePage(page);
    const shownAgain = Date.now();
    await showPage(page);
    // The owed read; the next reading starts one gap after it finished, so the count stays at one until then.
    await expect.poll(() => reads.filter(read => read.at > shownAgain && read.path === 'recovery').length, { timeout: 4_000 }).toBe(1);
    // The owed read finds the attempt pending, so the loop resumes.
    await clock.advance(4_000);
    await expect.poll(() => reads.filter(read => read.at > shownAgain && read.path === 'recovery').length, { timeout: 12_000 }).toBe(2);
    await expect(stateLine(page)).toHaveAttribute(storefrontAnchor.attribute.state, storefrontAnchor.state.awaiting_authority);
    await page.unrouteAll({ behavior: 'ignoreErrors' });
  });

  test(`${locale}: pending attempt loop reading ends at a definite refusal with no further status request`, async ({ page }) => {
    const f = await pendingCheckout(page, locale);
    expect((await call(page, 'payment.simulate', { orderRef: f.orderRef, token: f.token, outcome: 'indeterminate' })).ok).toBe(true);
    const reads = statusReads(page), clock = await pageClock(page);
    for (const refusing of ['recovery', 'payment'] as const) {
      await page.goto(routes.completion[locale] + '?token=' + encodeURIComponent(f.token));
      await expect(stateLine(page)).toHaveAttribute(storefrontAnchor.attribute.state, storefrontAnchor.state.awaiting_authority);
      const from = reads.length;
      await page.route(`**/api/actions/checkout.${refusing}`, route => route.request().postDataJSON()?.action === 'inspect'
        ? route.fulfill({ json: { ok: false, code: 'starter_recovery_unavailable' } }) : route.fallback());
      await clock.advance(4_000);
      await expect.poll(() => reads.slice(from).some(read => read.path === refusing), { timeout: 6_000 }).toBe(true);
      await clock.advance(2 * 4_000 + 1_000);
      await clock.idle();
      const loop = reads.slice(from);
      expect(loop.map(read => read.path), refusing).toEqual(refusing === 'recovery' ? ['recovery']
        // The payment may just have settled, so the order is read once more: it is still open, and the refusal stands.
        : ['recovery', 'payment', 'recovery']);
      await expect(page.locator('main p', { hasText: copy[locale].recoveryUnavailable })).toHaveCount(1);
      await page.unrouteAll();
    }
  });

  test(`${locale}: pending attempt first load cut short by a hide reads once when shown again`, async ({ page }) => {
    const f = await pendingCheckout(page, locale);
    expect((await call(page, 'payment.simulate', { orderRef: f.orderRef, token: f.token, outcome: 'indeterminate' })).ok).toBe(true);
    const reads = statusReads(page);
    await page.route('**/api/actions/checkout.recovery', async route => { await new Promise(resolve => setTimeout(resolve, 1_500)); await route.continue(); });
    const loading = page.waitForRequest(request => request.url().endsWith('/api/actions/checkout.recovery'));
    await page.goto(routes.completion[locale] + '?token=' + encodeURIComponent(f.token));
    await loading;
    await hidePage(page);
    const shownAt = Date.now();
    await showPage(page);
    await expect(stateLine(page)).toHaveAttribute(storefrontAnchor.attribute.state, storefrontAnchor.state.awaiting_authority, { timeout: 8_000 });
    expect(reads.filter(read => read.at > shownAt && read.path === 'recovery').length).toBeGreaterThanOrEqual(1);
  });

  test(`${locale}: pending attempt restored by a pageshow while still hidden reads only once the page is visible`, async ({ page }) => {
    const f = await pendingCheckout(page, locale);
    expect((await call(page, 'payment.simulate', { orderRef: f.orderRef, token: f.token, outcome: 'indeterminate' })).ok).toBe(true);
    const clock = await pageClock(page);
    await page.goto(routes.completion[locale] + '?token=' + encodeURIComponent(f.token));
    await expect(stateLine(page)).toHaveAttribute(storefrontAnchor.attribute.state, storefrontAnchor.state.awaiting_authority);
    const reads = statusReads(page);
    // The back-forward cache order: hidden, then pagehide; restored, pageshow arrives before the page is visible.
    await hidePage(page);
    await page.evaluate(() => { window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true })); });
    const restoredAt = Date.now();
    await page.evaluate(() => { window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })); });
    await clock.advance(4_000 + 1_000);
    await clock.idle();
    expect(reads.filter(read => read.at > restoredAt)).toEqual([]);
    const shownAt = Date.now();
    await showPage(page);
    await expect.poll(() => reads.filter(read => read.at > shownAt && read.path === 'recovery').length, { timeout: 4_000 }).toBe(1);
  });

  /** A signed-in buyer whose page holds the order without a token; `attempt`: a pending sandbox attempt exists. */
  async function tokenlessBuyer(page: Page, attempt: boolean) {
    const f = await pendingCheckout(page, locale);
    if (attempt) expect((await call(page, 'payment.simulate', { orderRef: f.orderRef, token: f.token, outcome: 'indeterminate' })).ok).toBe(true);
    await signIn(page, f.email, locale);
    await page.evaluate(([key, orderRef]) => { sessionStorage.setItem(key, JSON.stringify({ orderRef })); }, [purchaseRecordKey(material.id), f.orderRef] as const);
    expect((await call(page, 'checkout.read', { orderRef: f.orderRef })).ok).toBe(true);
    return f;
  }
  const lapse = (page: Page) => page.context().clearCookies({ name: sandboxRecoveryPolicy.cookieName });

  test(`${locale}: pending attempt loop reading without a token after the continuation lapsed mid-loop drops the sandbox controls and shows a later capture as paid without a reload`, async ({ page }) => {
    const f = await tokenlessBuyer(page, true);
    const reads = statusReads(page), clock = await pageClock(page);
    // The continuation cookie still binds the attempt: the first load shows it pending with its sandbox controls.
    await page.goto(routes.completion[locale]);
    await expect(stateLine(page)).toHaveAttribute(storefrontAnchor.attribute.state, storefrontAnchor.state.awaiting_authority);
    await expect(page.locator('main [data-starter-sandbox-outcome]')).toHaveCount(4);
    // It lapses mid-loop; the owner's own read names the same attempt and state.
    await lapse(page);
    const owned = await call(page, 'checkout.payment', { action: 'inspect', orderRef: f.orderRef });
    expect(owned.value).toMatchObject({ state: 'indeterminate', paymentBlocked: false, readerAuthority: 'customer' });
    const lapsedAt = Date.now();
    await clock.advance(4_000);
    await expect.poll(() => reads.filter(read => read.at > lapsedAt && read.path === 'payment').length).toBe(1);
    await clock.idle();
    // The loop reading replaces the view: the attempt still waits, with no control the owner cannot use and no refusal.
    await expect(page.locator('main [data-starter-sandbox-outcome]')).toHaveCount(0);
    await expect(page.locator('main form')).toHaveCount(0);
    await expect(page.locator('main code')).toHaveCount(0);
    await expect(stateLine(page)).toHaveAttribute(storefrontAnchor.attribute.state, storefrontAnchor.state.awaiting_authority);
    expect(await attemptRows(f.orderRef)).toBe(1);
    // Settled outside the page, with the token; the page holds neither the token nor the continuation.
    expect((await call(page, 'checkout.paymentSimulate', { orderRef: f.orderRef, token: f.token, attemptRef: owned.value.attemptRef, outcome: 'captured' })).ok).toBe(true);
    const settledAt = Date.now();
    // On the page clock: the reading one gap later shows it paid within two read budgets, with no reload.
    await clock.advance(4_000);
    await expect(stateLine(page)).toHaveAttribute(storefrontAnchor.attribute.state, storefrontAnchor.state.paid, { timeout: 2 * 3_000 });
    expect(reads.some(read => read.at > settledAt && read.path === 'read')).toBe(true);
    expect(await attemptRows(f.orderRef)).toBe(1);
  });

  test(`${locale}: payment status before a first attempt without a token or continuation keeps the payment form`, async ({ page }) => {
    const f = await tokenlessBuyer(page, false);
    await lapse(page);
    const owned = await call(page, 'checkout.payment', { action: 'inspect', orderRef: f.orderRef });
    expect(owned.value).toMatchObject({ attemptRef: null, state: null, readerAuthority: 'customer' });
    // The owner's answer without an attempt, and a blocked one, are no payment answer: the page keeps the payment form.
    for (const value of [null, { ...owned.value, attemptRef: randomUUID(), state: 'indeterminate', paymentBlocked: true }]) {
      if (value) await page.route('**/api/actions/checkout.payment', route => route.fulfill({ json: { ok: true, value } }));
      await page.goto(routes.completion[locale]);
      await expect(stateLine(page)).toHaveAttribute(storefrontAnchor.attribute.state, storefrontAnchor.state.awaiting_payment);
      await expect(page.locator('main [data-starter-sandbox-outcome]')).toHaveCount(4);
      await expect(page.getByRole('button', { name: copy[locale].simulatePaid, exact: true })).toBeVisible();
      await expect(page.locator('main code', { hasText: 'starter_continuation_required' })).toHaveCount(0);
    }
    await page.unrouteAll();
    // A captured payment whose order does not read paid yet is being confirmed, with no form that could start another one.
    const captured = { ...owned.value, attemptRef: randomUUID(), state: 'captured', paymentBlocked: true };
    await page.route('**/api/actions/checkout.payment', route => route.fulfill({ json: { ok: true, value: captured } }));
    await page.goto(routes.completion[locale]);
    await expect(page.locator('main p', { hasText: paymentConfirmingCopy[locale] })).toHaveCount(1);
    await expect(page.locator('main form')).toHaveCount(0);
    await page.unrouteAll();
    expect(await attemptRows(f.orderRef)).toBe(0);
    // An attempt started elsewhere while the form shows: a new payment from the form is refused while its outcome is unknown.
    const clock = await pageClock(page);
    await page.goto(routes.completion[locale]);
    await expect(stateLine(page)).toHaveAttribute(storefrontAnchor.attribute.state, storefrontAnchor.state.awaiting_payment);
    expect((await call(page, 'payment.simulate', { orderRef: f.orderRef, token: f.token, outcome: 'indeterminate' })).ok).toBe(true);
    await lapse(page);
    // The order read of the status read that follows the refusal is held until the wait has been checked.
    const reads = statusReads(page);
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    await page.route('**/api/actions/checkout.read', async route => { await held; await route.continue(); });
    const clickedAt = Date.now();
    const answer = page.waitForResponse(response => response.url().endsWith('/api/actions/payment.simulate'));
    await page.getByRole('button', { name: copy[locale].simulatePaid, exact: true }).click();
    expect((await (await answer).json()).code).toBe('payment_simulator_attempt_unresolved');
    // The host's answer is shown as the payment still waiting for its outcome, with its code and no control left to start another.
    await expect(stateLine(page)).toHaveAttribute(storefrontAnchor.attribute.state, storefrontAnchor.state.awaiting_authority);
    await expect(page.locator('main code', { hasText: 'payment_simulator_attempt_unresolved' })).toHaveCount(1);
    await expect(page.locator('main [data-starter-sandbox-outcome]')).toHaveCount(0);
    // The refusal re-enters the re-read machine: exactly one status read starts after it.
    await expect.poll(() => reads.filter(read => read.at > clickedAt && read.path === 'read').length, { timeout: 4_000 }).toBe(1);
    release();
    await clock.idle();
    expect(reads.filter(read => read.at > clickedAt && read.path === 'read').length).toBe(1);
    // That read shows the owner the attempt waiting, with no control; no second attempt started.
    await expect(stateLine(page)).toHaveAttribute(storefrontAnchor.attribute.state, storefrontAnchor.state.awaiting_authority);
    await expect(page.locator('main [data-starter-sandbox-outcome]')).toHaveCount(0);
    await page.unrouteAll();
    expect(await attemptRows(f.orderRef)).toBe(1);
  });

  test(`${locale}: pending attempt opened without a token after the continuation lapsed shows it waiting with no control`, async ({ page }) => {
    const f = await tokenlessBuyer(page, true);
    await lapse(page);
    await page.goto(routes.completion[locale]);
    await expect(stateLine(page)).toHaveAttribute(storefrontAnchor.attribute.state, storefrontAnchor.state.awaiting_authority);
    await expect(stateLine(page)).toContainText(checkoutStateCopy.awaiting_authority[locale]);
    // Settling it needs the token or the continuation: no sandbox control, no payment form and no control that begins another attempt.
    await expect(page.locator('main [data-starter-sandbox-outcome]')).toHaveCount(0);
    await expect(page.locator('main form')).toHaveCount(0);
    await expect(page.locator('main code', { hasText: 'starter_continuation_required' })).toHaveCount(0);
    expect(await attemptRows(f.orderRef)).toBe(1);
  });
}

async function shipmentSubject(page: Page, locale: Locale) {
  const f = await pendingCheckout(page, locale);
  expect((await call(page, 'payment.simulate', { orderRef: f.orderRef, token: f.token, outcome: 'captured' })).ok).toBe(true);
  const result = await parcel(f.orderRef);
  return { ...f, shipmentRef: result.shipmentId };
}
async function shipmentPanel(page: Page, shipmentRef: string, locale: Locale) {
  const form = page.locator('#shipments form').filter({ has: page.getByRole('button', { name: copy[locale].read, exact: true }) });
  await form.locator('[name=shipmentRef]').fill(shipmentRef.toUpperCase()); await form.getByRole('button', { name: copy[locale].read, exact: true }).click();
  const panel = page.locator('[data-shipment-controls]'); await expect(panel).toContainText(shipmentRef); return panel;
}
for (const locale of market.locales) {
  test(`${locale}: shipment operations confirmed label and handoff retain private evidence and consume exact stock once`, async ({ page, context }) => {
    const f = await shipmentSubject(page, locale), other = await shipmentSubject(page, locale);
    const reservations = async (id: string) => (await owner.query('SELECT id,status FROM public.fulfillment_inventory_reservations WHERE purchase_order_id=$1 ORDER BY id', [id])).rows;
    const unrelated = await reservations(other.orderRef);
    const actor = await portalOperator(page, locale); const panel = await shipmentPanel(page, f.shipmentRef, locale);
    await accessible(panel);
    const labelUrl = `https://labels.example.invalid/private/${randomUUID()}`, raw = { captured: `operator-evidence-${randomUUID()}` }, tracking = `TRACK-${randomUUID()}`;
    const form = panel.locator('form').filter({ has: page.getByRole('button', { name: copy[locale].label, exact: true }) });
    await form.locator('[name=providerKind]').fill('synthetic-carrier'); await form.locator('[name=providerTrackingId]').fill(tracking);
    await form.locator('[name=labelUrl]').fill(labelUrl); await form.locator('[name=rawProviderPayload]').fill(JSON.stringify(raw));
    const input = { shipmentRef: f.shipmentRef, providerKind: 'synthetic-carrier', providerTrackingId: tracking, labelUrl, rawProviderPayload: raw, confirmed: true };
    expect((await call(page, 'operator.label', { ...input, confirmed: false })).code).toBe('starter_input_invalid');
    await form.locator('[name=confirmed]').check();
    const request = page.waitForRequest(r => r.url().endsWith('/api/actions/operator.label'));
    await form.getByRole('button', { name: copy[locale].label, exact: true }).click(); const key = (await request).headers()['idempotency-key']!;
    await expect(panel.getByRole('button', { name: copy[locale].handoff, exact: true })).toBeVisible();
    expect((await call(page, 'operator.label', { ...input, shipmentRef: other.shipmentRef, providerKind: 'changed-provider' }, key)).value.fulfillmentOrderId).toBe(f.shipmentRef);
    const detail = await call(page, 'operator.shipment', { shipmentRef: f.shipmentRef.toUpperCase() });
    expect(detail.ok).toBe(true); expect(JSON.stringify(detail.value).includes(labelUrl)).toBe(true);
    expect(detail.value.order.latestOperation.actorUserId).toBe(actor);
    const receipt = (await owner.query("SELECT command FROM public.fulfillment_operator_receipts WHERE kind='label' AND idempotency_key=$1", [key])).rows[0].command;
    expect(receipt.request.rawProviderPayload).toEqual(raw); expect(receipt.request.labelUrl === labelUrl).toBe(true);
    const handoff = panel.locator('form').filter({ has: page.getByRole('button', { name: copy[locale].handoff, exact: true }) });
    await handoff.locator('[name=confirmed]').check();
    const handoffRequest = page.waitForRequest(r => r.url().endsWith('/api/actions/operator.handoff'));
    await handoff.getByRole('button', { name: copy[locale].handoff, exact: true }).click(); const handoffKey = (await handoffRequest).headers()['idempotency-key']!;
    await expect(page.locator('[data-shipment-result]')).toContainText('handed_over');
    const heldIds = (await owner.query(`SELECT DISTINCT reservation_id AS id FROM public.fulfillment_parcel_line_reservations r
      JOIN public.fulfillment_parcel_lines l ON l.id=r.line_id WHERE l.shipment_id=$1 ORDER BY reservation_id`, [f.shipmentRef])).rows.map(r => r.id);
    expect(heldIds.length).toBeGreaterThan(0);
    expect((await reservations(f.orderRef)).filter(r => heldIds.includes(r.id)).every(r => r.status === 'consumed')).toBe(true);
    expect(await reservations(other.orderRef)).toEqual(unrelated);
    const before = (await owner.query("SELECT to_jsonb(r) AS value FROM public.fulfillment_operator_receipts r WHERE kind='handoff' AND command->>'idempotencyKey'=$1", [handoffKey])).rows;
    expect((await call(page, 'operator.handoff', { shipmentRef: f.shipmentRef, confirmed: true }, handoffKey)).replayed).toBe(true);
    expect((await call(page, 'operator.handoff', { shipmentRef: f.shipmentRef, confirmed: true })).replayed).toBe(true);
    expect((await owner.query("SELECT to_jsonb(r) AS value FROM public.fulfillment_operator_receipts r WHERE kind='handoff' AND command->>'idempotencyKey'=$1", [handoffKey])).rows).toEqual(before);
    expect((await call(page, 'operator.delivery', { shipmentRef: f.shipmentRef, status: 'in_transit', providerTrackingId: tracking, confirmed: true })).ok).toBe(true);
    const oldHandoff = await call(page, 'operator.handoff', { shipmentRef: f.shipmentRef, confirmed: true }, handoffKey);
    expect(oldHandoff.replayed).toBe(true); expect(oldHandoff.value.status).toBe('in_transit');
    expect((await owner.query("SELECT to_jsonb(r) AS value FROM public.fulfillment_operator_receipts r WHERE kind='handoff' AND command->>'idempotencyKey'=$1", [handoffKey])).rows).toEqual(before);
    const naiveTime = new Date(Date.now() - 2 * 86400000).toISOString().slice(0, -1);
    expect((await call(page, 'operator.delivery', { shipmentRef: f.shipmentRef, status: 'delivered', providerTrackingId: tracking, rawEvent: { occurredAt: naiveTime }, confirmed: true })).ok).toBe(true);
    expect((await owner.query('SELECT delivered_at FROM public.fulfillment_shipments WHERE id=$1', [f.shipmentRef])).rows[0].delivered_at.getTime()).toBeGreaterThan(Date.now() - 86400000);
    await context.clearCookies(); await signIn(page, f.email, locale);
    for (const operation of ['operator.shipments','operator.shipment','operator.label','operator.handoff','operator.delivery'])
      expect((await call(page, operation, { ...input, actorUserId: actor })).code).toBe('operator_required');
    const customer = await call(page, 'account.orders', { orderRef: f.orderRef }); expect(customer.ok).toBe(true);
    for (const response of [customer, await call(page, 'checkout.read', { token: f.token }), await call(page, 'tracking.read', { shipmentRef: f.shipmentRef })]) {
      expect(JSON.stringify(response).includes(labelUrl)).toBe(false); expect(JSON.stringify(response).includes(raw.captured)).toBe(false);
    }
    await page.goto(routes.account[locale]); expect((await page.locator('main').textContent())?.includes(labelUrl)).toBe(false);
    expect((await owner.query("SELECT command FROM public.fulfillment_operator_receipts WHERE kind='label' AND idempotency_key=$1", [key])).rows[0].command).toEqual(receipt);
  });

  test(`${locale}: a new count sells units again after a handover, and a handover during the count asks for another`, async ({ page }) => {
    const first = await shipmentSubject(page, locale), second = await shipmentSubject(page, locale);
    const third = await shipmentSubject(page, locale), fourth = await shipmentSubject(page, locale);
    const sku = configurations[material.id]!.offer.products[0]!.sku, pl = isPolish(locale);
    await portalOperator(page, locale);
    const handOver = async (shipmentRef: string) => {
      expect((await call(page, 'operator.label', { shipmentRef, providerKind: 'synthetic-carrier', providerTrackingId: `COUNT-${randomUUID()}`, confirmed: true })).ok).toBe(true);
      expect((await call(page, 'operator.handoff', { shipmentRef, confirmed: true })).ok).toBe(true);
    };
    const listed = async () => (await call(page, 'operator.catalogStockList', { includeSku: sku })).value.items.find((row: { sku: string }) => row.sku === sku);
    await handOver(first.shipmentRef);
    const { observed, sellable } = (await listed()).allocation;
    expect(sellable).toBeLessThan(observed);
    await page.goto(routes.admin[locale]);
    await page.getByTestId('admin-tab-settings').click();
    const view = page.getByTestId('admin-settings-view'), form = view.getByTestId('stock-count');
    await expect(view.locator(`[id="stock-${sku}"]`)).toContainText((pl ? 'Z tego jeszcze do sprzedaży · ' : 'Of these, still sellable · ') + sellable);
    await form.locator('[name=sku]').fill(sku);
    await expect(form.getByTestId('stock-count-facts')).toContainText((pl ? 'Z tego do sprzedaży: ' : 'Of these, sellable: ') + sellable);
    await handOver(second.shipmentRef);
    await form.locator('[name=quantity]').fill('1000');
    await form.locator('button[type=submit]').click();
    await expect(form.getByRole('status')).toContainText(pl ? 'Policz ponownie' : 'Count again');
    await expect(form.locator('[name=quantity]')).toHaveValue('');
    expect((await listed()).allocation.observed).toBe(observed);
    await expect(form.getByTestId('stock-count-facts')).not.toContainText((pl ? 'Z tego do sprzedaży: ' : 'Of these, sellable: ') + sellable);
    await form.locator('[name=quantity]').fill('1000');
    await form.locator('button[type=submit]').click();
    await expect(form.getByRole('status')).toContainText(`${sku}: 1000`);
    expect((await listed()).allocation).toMatchObject({ observed: 1000, sellable: 1000 });

    // Refresh shows new facts, but the number in the field was counted before them.
    const facts = form.getByTestId('stock-count-facts'), left = (pl ? 'Z tego do sprzedaży: ' : 'Of these, sellable: ');
    const refresh = async () => {
      await view.getByRole('button', { name: pl ? 'Odśwież' : 'Refresh', exact: true }).click();
      await expect(facts).toContainText(left + (await listed()).allocation.sellable);
    };
    await expect(facts).toContainText((pl ? 'Ostatni stan: ' : 'Last count: ') + '1000');
    await form.locator('[name=quantity]').fill('900');
    await handOver(third.shipmentRef);
    await refresh();
    await form.locator('button[type=submit]').click();
    await expect(form.getByRole('status')).toContainText(pl ? 'Policz ponownie' : 'Count again');
    expect((await listed()).allocation.observed).toBe(1000);

    // The answer to a recorded count is lost. A retry after a handover and Refresh repeats it and confirms nothing new.
    await expect(facts).toContainText(left);
    await form.locator('[name=quantity]').fill('800');
    await stubFirst(page, '**/api/actions/operator.stockCount', async route => { await (await route.fetch()).dispose(); await route.abort(); });
    await form.locator('button[type=submit]').click();
    await expect(form.getByRole('status')).toContainText('starter_transport_unavailable');
    expect((await listed()).allocation).toMatchObject({ observed: 800, sellable: 800 });
    await handOver(fourth.shipmentRef);
    await refresh();
    await form.locator('button[type=submit]').click();
    await expect(form.getByRole('status')).toContainText(`${sku}: 800`);
    const after = (await listed()).allocation;
    expect(after.observed).toBe(800); expect(after.sellable).toBeLessThan(800);
  });

  test(`${locale}: shipment operations provider correlation and historical handoff refuse unsafe ownership`, async ({ page }) => {
    const a = await shipmentSubject(page, locale), b = await shipmentSubject(page, locale); await portalOperator(page, locale);
    const number = `PARCEL-${randomUUID()}`, historical = `HISTORY-${randomUUID()}`;
    const input = { shipmentRef: b.shipmentRef, providerKind: 'carrier-a', providerTrackingId: number, confirmed: true };
    await owner.query("INSERT INTO public.shipment_external_refs(shipment_id,ref_role,external_id) VALUES($1,'tracking',$2)", [a.shipmentRef, historical]);
    const before = (await owner.query('SELECT to_jsonb(s) AS value FROM public.fulfillment_shipments s WHERE id=$1', [b.shipmentRef])).rows;
    expect((await call(page, 'operator.label', { ...input, providerTrackingId: historical })).code).toBe('starter_shipment_tracking_reference_unattributed');
    expect((await owner.query('SELECT to_jsonb(s) AS value FROM public.fulfillment_shipments s WHERE id=$1', [b.shipmentRef])).rows).toEqual(before);
    expect((await call(page, 'operator.label', input)).ok).toBe(true);
    expect((await call(page, 'operator.label', { ...input, shipmentRef: a.shipmentRef })).code).toBe('starter_shipment_tracking_ref_conflict');
    expect((await call(page, 'operator.label', { ...input, shipmentRef: a.shipmentRef, providerKind: 'carrier-b' })).ok).toBe(true);
    const sibling = randomUUID();
    // Historical parcel fixture deliberately has no frozen reservation set; it must never capture today's stock.
    await owner.query(`INSERT INTO public.fulfillment_shipments(id,order_id,port_key,provider_type,create_idempotency_key,sequence_no,replaces_shipment_id,replacement_reason)
      SELECT $1,order_id,port_key,provider_type,$2,1,id,'lost' FROM public.fulfillment_shipments WHERE id=$3`, [sibling, randomUUID(), a.shipmentRef]);
    expect((await call(page, 'operator.label', { ...input, shipmentRef: sibling, providerKind: 'carrier-b' })).ok).toBe(true);
    const refs = (await owner.query("SELECT shipment_id,provider_kind FROM public.shipment_external_refs WHERE ref_role='tracking' AND external_id=$1 ORDER BY provider_kind", [number])).rows;
    expect(refs).toEqual([{ shipment_id: b.shipmentRef, provider_kind: 'carrier-a' }, { shipment_id: sibling, provider_kind: 'carrier-b' }]);
    const selected = (await call(page, 'operator.shipment', { shipmentRef: sibling })).value.order;
    expect(selected.providerTrackingId).toBe(number); expect(selected.providerKind).toBe('carrier-b');
    const original = (await call(page, 'operator.shipment', { shipmentRef: a.shipmentRef })).value.order;
    expect(original.providerTrackingId).toBe(historical); expect(original.providerKind).toBeNull();
    expect((await call(page, 'operator.delivery', { shipmentRef: sibling, status: 'delivered', confirmed: true })).code).toBe('starter_shipment_tracking_before_handoff_forbidden');
    expect((await call(page, 'operator.delivery', { shipmentRef: sibling, status: 'exception', confirmed: true })).ok).toBe(true);
    expect((await call(page, 'operator.delivery', { shipmentRef: sibling, status: 'in_transit', confirmed: true })).code).toBe('starter_shipment_tracking_before_handoff_forbidden');
    expect((await call(page, 'operator.label', { ...input, shipmentRef: sibling, providerKind: 'carrier-b' })).ok).toBe(true);
    const stock = (await owner.query('SELECT id,status FROM public.fulfillment_inventory_reservations WHERE purchase_order_id=$1 ORDER BY id', [a.orderRef])).rows;
    expect((await call(page, 'operator.handoff', { shipmentRef: sibling, confirmed: true })).value).toMatchObject({ status: 'handed_over', reservationDisposition: 'reservations_not_recorded', consumedReservationCount: 0 });
    expect((await owner.query('SELECT id,status FROM public.fulfillment_inventory_reservations WHERE purchase_order_id=$1 ORDER BY id', [a.orderRef])).rows).toEqual(stock);
    const foreignNumber = `FOREIGN-${randomUUID()}`;
    expect((await call(page, 'operator.label', { ...input, providerTrackingId: foreignNumber })).ok).toBe(true);
    expect((await call(page, 'operator.delivery', { shipmentRef: sibling, providerTrackingId: foreignNumber, status: 'in_transit', confirmed: true })).code).toBe('starter_shipment_tracking_ref_not_active');
  });

  test(`${locale}: shipment operations actual replacement arrival and earlier-only replay preserve the cycle clamp`, async ({ page }) => {
    const f = await purchase(page), first = await parcel(f.orderRef), before = await state(f); await portalOperator(page, locale);
    await owner.query("SELECT public.subscription_delivery_alignment_set_mode('auto_align')");
    const hold = await call(page, 'operator.hold', { orderRef: f.orderRef, reason: 'fulfillment_exception' }); expect(hold.ok).toBe(true);
    const replaced = await call(page, 'operator.replacement', { orderRef: f.orderRef, reason: 'lost', confirmed: true }); expect(replaced.ok).toBe(true);
    const shipmentRef = replaced.value.replacement.fulfillmentOrderId;
    expect((await owner.query('SELECT replaces_shipment_id,delivered_at FROM public.fulfillment_shipments WHERE id=$1', [shipmentRef])).rows[0]).toEqual({ replaces_shipment_id: first.shipmentId, delivered_at: null });
    const panel = await shipmentPanel(page, shipmentRef, locale); await accessible(panel);
    expect((await call(page, 'operator.label', { shipmentRef, providerKind: 'synthetic-carrier', providerTrackingId: `REPLACEMENT-${randomUUID()}`, confirmed: true })).ok).toBe(true);
    await page.goto(routes.admin[locale]);
    await page.getByTestId(`oms-open-order-${f.orderRef}`).click();
    const deliveryCase = page.getByTestId('oms-delivery-case');
    await deliveryCase.getByRole('button').first().click();
    await expect(deliveryCase).toContainText(shipmentRef);
    await expect(deliveryCase).toContainText('1 Example Lane');
    await deliveryCase.getByRole('button', { name: copy[locale].handoff, exact: true }).click();
    const command = deliveryCase.getByTestId('oms-parcel-command');
    await expect(command.locator('button[type=submit]')).toBeDisabled();
    await command.getByRole('checkbox').check();
    let firstKey: string | undefined;
    await stubFirst(page, '**/api/actions/operator.handoff', async route => {
      firstKey = route.request().headers()['idempotency-key'];
      const sent = await route.fetch();
      expect(await sent.json()).toMatchObject({ ok: true, value: { fulfillmentOrderId: shipmentRef, status: 'handed_over' } });
      await route.abort();
    });
    await command.locator('button[type=submit]').click();
    const replay = page.waitForResponse('**/api/actions/operator.handoff');
    await command.getByRole('button', { name: copy[locale].retry, exact: true }).click();
    const response = await replay;
    expect(response.request().headers()['idempotency-key']).toBe(firstKey);
    expect(await response.json()).toMatchObject({ ok: true, replayed: true });
    await expect(command).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(deliveryCase).toHaveCount(0);
    expect(await state(f)).toEqual(before);
    const deliveredAt = new Date(before.next_cycle_at.getTime() + 3 * 86400000).toISOString();
    await shipmentPanel(page, shipmentRef, locale);
    const tracking = page.locator('[data-shipment-controls] form').filter({ has: page.getByRole('button', { name: copy[locale].delivery, exact: true }) });
    await tracking.locator('[name=status]').selectOption('delivered'); await tracking.locator('[name=rawEvent]').fill(JSON.stringify({ occurredAt: deliveredAt, captured: 'Original tracking evidence' }));
    await tracking.locator('[name=confirmed]').check();
    const request = page.waitForRequest(r => r.url().endsWith('/api/actions/operator.delivery'));
    await tracking.getByRole('button', { name: copy[locale].delivery, exact: true }).click(); const key = (await request).headers()['idempotency-key']!;
    await expect(page.locator('[data-shipment-result]')).toContainText('delivered');
    const after = await state(f); expect(after.status).toBe('active'); expect(after.next_cycle_at.getTime()).toBeGreaterThanOrEqual(Date.parse(deliveredAt) + f.cadenceDays * 86400000);
    const receipt = async () => (await owner.query("SELECT command FROM public.fulfillment_operator_receipts WHERE kind='tracking' AND idempotency_key=$1", [key])).rows[0].command;
    const originalReceipt = await receipt();
    const earlier = new Date(Date.parse(deliveredAt) - 86400000).toISOString(), later = new Date(Date.parse(deliveredAt) + 86400000).toISOString();
    for (const occurredAt of [earlier,later]) expect((await call(page, 'operator.delivery', { shipmentRef, status: 'delivered', providerTrackingId: originalReceipt.request.providerTrackingId, confirmed: true, rawEvent: { occurredAt, captured: 'Later input' } }, key)).replayed).toBe(true);
    expect((await owner.query('SELECT delivered_at FROM public.fulfillment_shipments WHERE id=$1', [shipmentRef])).rows[0].delivered_at.toISOString()).toBe(earlier);
    expect(await receipt()).toEqual(originalReceipt); expect(await state(f)).toEqual(after);
    expect((await call(page, 'operator.delivery', { shipmentRef, status: 'in_transit', confirmed: true })).code).toBe('starter_shipment_tracking_after_delivered_forbidden');
    expect((await call(page, 'operator.delivery', { shipmentRef, status: 'exception', confirmed: true }, key)).code).toBe('starter_shipment_tracking_idempotency_conflict');
    expect((await owner.query('SELECT count(*)::int AS n FROM public.subscription_delivery_alignment_arrivals WHERE shipment_id=$1', [shipmentRef])).rows[0].n).toBe(1);
    expect((await runtime.query('SELECT id FROM public.subscription_pause_windows WHERE subscription_id=$1', [f.subscriptionId])).rows).toHaveLength(0);
  });

  test(`${locale}: shipment operations recheck human authority on replay and reject forgery and stale parcels`, async ({ page, context }) => {
    const f = await shipmentSubject(page, locale); await portalOperator(page, locale, 'distributor');
    const input = { shipmentRef: f.shipmentRef, confirmed: true, providerKind: 'synthetic-carrier', providerTrackingId: `AUTH-${randomUUID()}` };
    const commands = ['operator.label','operator.handoff','operator.delivery'];
    for (const operation of commands) expect((await call(page, operation, input)).code).toBe('operator_required');
    await context.clearCookies(); const principal = await portalOperator(page, locale);
    const body = (operation: string) => operation === 'operator.label' ? input : { shipmentRef: f.shipmentRef, confirmed: true, ...(operation === 'operator.delivery' ? { status: 'in_transit' } : {}) };
    for (const operation of commands) {
      for (const field of ['actorUserId','principalRef','operatorRef','customerRef','clientId','idempotencyKey'])
        expect((await call(page, operation, { ...body(operation), [field]: principal })).code).toBe('starter_input_invalid');
      expect((await call(page, operation, { ...body(operation), confirmed: false })).code).toBe('starter_input_invalid');
      expect((await call(page, operation, { ...body(operation), shipmentRef: randomUUID() })).code).toBe('starter_shipment_not_found');
    }
    // Shipment audit attribution is the human principal; it does not depend on an unused Commerce row.
    await owner.query('DELETE FROM public.commerce_operators WHERE id=$1', [principal]);
    const keys: string[] = [];
    for (const operation of commands) { const key = randomUUID(); keys.push(key); expect((await call(page, operation, body(operation), key)).ok).toBe(true); }
    const rows = async () => (await owner.query('SELECT to_jsonb(s) AS value FROM public.fulfillment_shipments s WHERE id=$1', [f.shipmentRef])).rows;
    const before = await rows(), root = (await owner.query("SELECT principal_id FROM public.platform_human_memberships WHERE membership_state='active' AND role='admin' AND principal_id<>$1 LIMIT 1", [principal])).rows[0].principal_id;
    const invitations = createDirectOperatorInvitationStore({ connectionString: material.ownerUrl });
    try { await invitations.remove({ actorPrincipalId: root, targetPrincipalId: principal }); } finally { await invitations.close(); }
    for (const [index,operation] of commands.entries()) expect((await call(page, operation, body(operation), keys[index])).code).toBe('operator_required');
    expect(await rows()).toEqual(before); await context.clearCookies();
    for (const operation of commands) expect((await call(page, operation, body(operation))).code).toBe('operator_required');
  });
}

async function preferencesCustomer(page: Page, locale: Locale) {
  const principal = randomUUID(), email = `preferences-${randomUUID()}@example.test`;
  const accounts = createPostgresAccountLinkStore({ connectionString: material.runtimeUrl });
  try { await accounts.createAccount({ email, principalId: principal, acquisitionSource: 'local-demonstration', lifecycleStage: 'customer' }); } finally { await accounts.close(); }
  await signIn(page, email, locale);
  return { principal, email, clientId: (await owner.query('SELECT id FROM public.clients WHERE principal_id=$1', [principal])).rows[0].id as string };
}
const savedAddressInput = (line1 = 'Saved Street 1') => ({ action: 'upsert', kind: 'shipping', label: 'Home', recipientName: null,
  contactPhone: '2025550143', line1, city: 'Example City', postalCode: '10001', country: 'ZZ', isDefault: false });
async function saveAddress(page: Page, input: Record<string, unknown> = savedAddressInput()) {
  const result = await call(page, 'account.addresses', input); expect(result.ok).toBe(true);
  const address = result.value.addresses.find((row: { line1: string }) => row.line1 === input.line1);
  if (!address) throw new Error('starter_saved_address_witness_missing'); return address;
}
for (const locale of market.locales) {
  test(`${locale}: account preferences address forms normalize, default, delete and roll back atomically on event failure`, async ({ page }) => {
    const f = await preferencesCustomer(page, locale); await page.goto(routes.account[locale]);
    const section = page.locator('#account-preferences'); await accessible(section);
    await expect(section).toContainText('10001-1234');
    const form = section.locator('form').filter({ has: page.getByRole('heading', { name: copy[locale].addSavedAddress, exact: true }) });
    await form.locator('[name=label]').fill('Home'); await form.locator('[name=contactPhone]').fill('(202) 555-0143');
    await form.locator('[name=line1]').fill('Saved Street 1'); await form.locator('[name=city]').fill('Example City'); await form.locator('[name=postalCode]').fill('10001 1234');
    await form.locator('[name=isDefault]').check();
    const request = page.waitForRequest(r => r.url().endsWith('/api/actions/account.addresses'));
    await form.getByRole('button', { name: copy[locale].save, exact: true }).click();
    const sent = await request, key = sent.headers()['idempotency-key']!;
    await expect(section.locator('[data-saved-address]')).toHaveCount(1);
    const book = await call(page, 'account.addresses', { action: 'read' }); expect(book.ok).toBe(true); expect(book.value.billingProfilesAvailable).toBe(true);
    expect(book.value.ordererProfiles).toEqual([]);
    const first = book.value.addresses[0]; expect(first).toMatchObject({ recipientName: null, postalCode: '10001-1234', contactPhone: '+12025550143', isDefault: true });
    expect((await call(page, 'account.addresses', { ...sent.postDataJSON(), line1: 'Changed replay input' }, key)).value.addresses[0].line1).toBe('Saved Street 1');
    const second = await saveAddress(page, { ...savedAddressInput('Other Street 2'), isDefault: true });
    const changed = await call(page, 'account.addresses', { action: 'read' });
    expect(changed.value.addresses.find((r: { addressId: string }) => r.addressId === first.addressId).isDefault).toBe(false);
    expect((await call(page, 'account.addresses', { action: 'delete', addressId: second.addressId })).ok).toBe(true);
    await saveAddress(page, { ...savedAddressInput(), addressId: first.addressId, isDefault: true });
    const failedKey = randomUUID(), failedInput = { ...savedAddressInput('Committed before event failure'), isDefault: true };
    const events = async () => (await owner.query("SELECT count(*)::int AS n FROM public.customer_account_events WHERE client_id=$1 AND event_type='customer.address_upserted'", [f.clientId])).rows[0].n;
    const before = await events();
    // Owner-only fault fixture: fail the final event statement and prove the address write and default clear roll back atomically.
    await owner.query("ALTER TABLE public.customer_account_events ADD CONSTRAINT starter_address_event_failure CHECK (event_type<>'customer.address_upserted') NOT VALID");
    try {
      expect((await call(page, 'account.addresses', failedInput, failedKey)).ok).toBe(false);
      const rolledBack = await call(page, 'account.addresses', { action: 'read' }); expect(rolledBack.ok).toBe(true);
      expect(rolledBack.value.addresses.find((r: { line1: string }) => r.line1 === failedInput.line1)).toBeUndefined();
      expect(rolledBack.value.addresses.find((r: { addressId: string }) => r.addressId === first.addressId).isDefault).toBe(true);
      expect(await events()).toBe(before);
    } finally { await owner.query('ALTER TABLE public.customer_account_events DROP CONSTRAINT starter_address_event_failure'); }
    expect((await call(page, 'account.addresses', failedInput, failedKey)).ok).toBe(true); expect(await events()).toBe(before + 1);
    expect((await call(page, 'account.addresses', { ...failedInput, line1: 'Ignored replay' }, failedKey)).ok).toBe(true); expect(await events()).toBe(before + 1);
  });

  test(`${locale}: account preferences saved subscription selection preserves replay, ownership and in-use refusal`, async ({ page, context }) => {
    const f = await purchase(page); await signIn(page, f.email, locale);
    const address = await saveAddress(page), billing = await saveAddress(page, { ...savedAddressInput('Billing Street'), kind: 'billing' });
    const before = (await owner.query('SELECT cadence_days,template_version,billing_saved_address_id,next_cycle_at FROM public.subscriptions WHERE id=$1', [f.subscriptionId])).rows[0];
    await page.goto(routes.account[locale]); const selection = page.locator(`[data-saved-selection="${f.subscriptionId}"]`);
    await selection.getByRole('button', { name: copy[locale].savedAddressLoad, exact: true }).click();
    await expect(selection.locator('[name=savedAddressId] option')).toHaveCount(1);
    await selection.locator('[name=savedAddressId]').selectOption(address.addressId); await accessible(selection);
    const request = page.waitForRequest(r => r.url().endsWith('/api/actions/subscription.savedAddress'));
    await selection.getByRole('button', { name: copy[locale].savedAddressSelect, exact: true }).click(); const key = (await request).headers()['idempotency-key']!;
    await expect(selection.locator('[data-saved-address-pointer]')).toHaveAttribute('data-saved-address-pointer', address.addressId);
    await expect(selection.locator('[data-saved-address-pointer]')).toHaveText(buyerCopy.savedAddress[locale]);
    const events = async () => (await runtime.query("SELECT count(*)::int AS n FROM public.subscription_events WHERE subscription_id=$1 AND event_type='subscription.customer_self_service.change_shipping_address'", [f.subscriptionId])).rows[0].n;
    const count = await events(); expect(count).toBe(1);
    expect((await call(page, 'subscription.savedAddress', { subscriptionRef: f.subscriptionId, savedAddressId: 'malformed-replay-input' }, key)).replayed).toBe(true);
    expect((await call(page, 'subscription.savedAddress', { subscriptionRef: f.subscriptionId, savedAddressId: billing.addressId })).code).toBe('starter_address_invalid');
    expect((await call(page, 'subscription.savedAddress', { subscriptionRef: f.subscriptionId, savedAddressId: 'malformed-fresh-input' })).code).toBe('starter_address_invalid');
    expect((await owner.query('SELECT cadence_days,template_version,billing_saved_address_id,next_cycle_at FROM public.subscriptions WHERE id=$1', [f.subscriptionId])).rows[0]).toEqual(before);
    const cookies = await context.cookies(); await context.clearCookies();
    await preferencesCustomer(page, locale); const foreign = await saveAddress(page, savedAddressInput('Foreign Street'));
    expect((await call(page, 'subscription.savedAddress', { subscriptionRef: f.subscriptionId, savedAddressId: foreign.addressId })).code).toBe('starter_subscription_forbidden');
    const ownBook = await call(page, 'account.addresses', { action: 'read' });
    const foreignDelete = await call(page, 'account.addresses', { action: 'delete', addressId: address.addressId });
    // Native deletion acknowledges zero rows without revealing another customer's existence.
    expect(foreignDelete.ok).toBe(true); expect(foreignDelete.value.addresses).toEqual(ownBook.value.addresses);
    expect((await owner.query('SELECT id FROM public.customer_saved_addresses WHERE id=$1', [address.addressId])).rows).toHaveLength(1);
    await context.clearCookies(); await context.addCookies(cookies);
    expect((await call(page, 'subscription.savedAddress', { subscriptionRef: f.subscriptionId, savedAddressId: foreign.addressId })).code).toBe('starter_address_invalid');
    expect((await call(page, 'subscription.savedAddress', { subscriptionRef: f.subscriptionId, savedAddressId: foreign.addressId }, key)).replayed).toBe(true); expect(await events()).toBe(count);
    await page.goto(routes.account[locale]); await page.locator('#account-preferences').getByRole('button', { name: copy[locale].savedAddressLoad, exact: true }).click();
    const row = page.locator(`[data-saved-address="${address.addressId}"]`);
    await row.getByRole('button', { name: copy[locale].deleteSavedAddress, exact: true }).click();
    await expect(row.locator('.action-result').last()).toContainText('starter_address_in_use');
    expect((await call(page, 'subscription.command', { subscriptionRef: f.subscriptionId, action: 'pause', pausePreset: '2_weeks' })).ok).toBe(true);
    expect((await call(page, 'subscription.savedAddress', { subscriptionRef: f.subscriptionId, savedAddressId: address.addressId })).ok).toBe(true);
  });

  test(`${locale}: account preferences retained renewal keeps its destination while future reads materialize edits`, async ({ page }) => {
    const { createPostgresDestinationPort } = await import('@openlup/platform/commerce/server/destinations');
    const f = await purchase(page); await signIn(page, f.email, locale);
    const address = await saveAddress(page), selectKey = randomUUID();
    expect((await call(page, 'subscription.savedAddress', { subscriptionRef: f.subscriptionId, savedAddressId: address.addressId }, selectKey)).ok).toBe(true);
    const courier = { action: 'save', scope: 'any', deliveryKind: 'courier', providerKind: 'demo-simulator', carrierKind: 'demo-carrier', carrierCode: 'courier', serviceCode: 'preferred-service', pickupPoint: null };
    expect((await call(page, 'account.deliveryPreference', courier)).ok).toBe(true);
    expect((await call(page, 'account.deliveryPreference', { ...courier, scope: 'subscription', deliveryKind: 'parcel-locker', pickupPoint: { id: 'locker', name: 'Locker', address: null } })).ok).toBe(true);
    await failedRenewal(f);
    const operation = (await owner.query('SELECT id,cycle_snapshot FROM public.subscription_renewal_operations WHERE subscription_id=$1 ORDER BY created_at DESC LIMIT 1', [f.subscriptionId])).rows[0];
    const order = (await owner.query('SELECT id,metadata FROM public.commerce_orders WHERE renewal_operation_id=$1', [operation.id])).rows[0];
    expect(order.metadata.selectedDelivery).toMatchObject({ providerKind: 'demo-simulator', serviceCode: 'preferred-service', deliveryKind: 'courier' });
    const destinations = createPostgresDestinationPort(runtime), frozen = await destinations.readWithSaved('order', order.id);
    expect(frozen.address).toMatchObject({ savedAddressId: address.addressId, recipientName: null, line1: address.line1 });
    const snapshot = async () => (await owner.query('SELECT to_jsonb(d) AS value,xmin::text AS version FROM public.commerce_destinations d WHERE id=$1', [frozen.destinationId])).rows;
    const immutable = await snapshot();
    await saveAddress(page, { ...savedAddressInput('Future Street'), addressId: address.addressId, recipientName: 'Future Recipient' });
    expect((await destinations.readWithSaved('order', order.id)).destinationId).toBe(frozen.destinationId); expect(await snapshot()).toEqual(immutable);
    expect((await owner.query('SELECT cycle_snapshot FROM public.subscription_renewal_operations WHERE id=$1', [operation.id])).rows[0].cycle_snapshot).toEqual(operation.cycle_snapshot);
    const future = await destinations.readWithSaved('subscription', f.subscriptionId);
    expect(future.destinationId).not.toBe(frozen.destinationId); expect(future.address).toMatchObject({ savedAddressId: address.addressId, recipientName: 'Future Recipient', line1: 'Future Street' });
    expect(await snapshot()).toEqual(immutable);
    expect((await call(page, 'subscription.savedAddress', { subscriptionRef: f.subscriptionId, savedAddressId: address.addressId })).code).toBe('starter_payment_blocked');
    expect((await call(page, 'subscription.savedAddress', { subscriptionRef: f.subscriptionId, savedAddressId: 'malformed-replay-input' }, selectKey)).replayed).toBe(true);
    expect((await state(f)).status).toBe('active');
  });

  test(`${locale}: account preferences scoped selections validate lockers and never replace instruments or existing orders`, async ({ page, context }) => {
    const f = await purchase(page); await signIn(page, f.email, locale); await page.goto(routes.account[locale]);
    const effectSnapshot = async () => (await owner.query(`SELECT jsonb_build_object('subscription',(SELECT to_jsonb(s) FROM public.subscriptions s WHERE id=$1),
      'methods',(SELECT jsonb_agg(to_jsonb(m) ORDER BY m.subscription_id) FROM public.subscription_method_states m WHERE subscription_id=$1),
      'orders',(SELECT jsonb_agg(to_jsonb(o) ORDER BY o.id) FROM public.commerce_orders o WHERE client_id=$2),
      'events',(SELECT count(*) FROM public.customer_account_events WHERE client_id=$2)) AS value`, [f.subscriptionId, f.clientId])).rows[0].value;
    const before = await effectSnapshot(); const section = page.locator('#account-preferences'); await accessible(section);
    const payment = section.locator('[data-payment-preferences] form');
    await payment.locator('[name=scope]').selectOption('subscription'); await payment.locator('[name=methodKind]').selectOption('demo-card');
    await payment.getByRole('button', { name: copy[locale].save, exact: true }).click(); await expect(payment.locator('.action-result')).toContainText(copy[locale].preferenceCard);
    for (const scope of ['one_time','any']) expect((await call(page, 'account.paymentPreference', { action: 'save', scope, methodKind: 'demo-transfer' })).ok).toBe(true);
    expect((await call(page, 'account.paymentPreference', { action: 'read' })).value.preferences).toHaveLength(3);
    const delivery = section.locator('[data-delivery-preferences] form'); await delivery.locator('[name=scope]').selectOption('any');
    await delivery.getByRole('button', { name: copy[locale].save, exact: true }).click(); await expect(delivery.locator('.action-result')).toContainText(copy[locale].preferenceWarehouse);
    for (const invalid of [{ scope: 'foreign', methodKind: 'demo-card' }, { scope: 'any', methodKind: 'credential' }, { scope: 'any', methodKind: 'demo-card', token: 'forged' }])
      expect((await call(page, 'account.paymentPreference', { action: 'save', ...invalid })).code).toBe('starter_input_invalid');
    expect((await call(page, 'account.deliveryPreference', { action: 'save', scope: 'any', deliveryKind: 'parcel-locker', providerKind: 'demo-simulator', carrierKind: 'carrier', carrierCode: 'courier', serviceCode: 'standard', pickupPoint: null })).code).toBe('starter_input_invalid');
    for (const operation of ['account.addresses','account.paymentPreference','account.deliveryPreference','subscription.savedAddress']) {
      for (const field of ['principalId','principalRef','clientId','customerRef','actorUserId','idempotencyKey'])
        expect((await call(page, operation, { action: 'read', [field]: randomUUID() })).code).toBe('starter_input_invalid');
    }
    expect(await effectSnapshot()).toEqual(before);
    await newCustomerSession(page, f.email, locale);
    await page.goto(routes.invoices[locale] + '?preferences');
    const saved = page.locator('[data-payment-preferences]');
    await saved.getByRole('button', { name: buyerCopy.show[locale], exact: true }).click();
    await expect(saved.locator('[role=status]').first()).toContainText(copy[locale].preferenceCard);
    await expect(page.locator('[data-profile-editor]')).toContainText(f.email);
    await expect(page.locator('[data-billing-profiles]')).toBeVisible();
    const newsletter = page.locator('[data-newsletter]');
    await newsletter.getByRole('button', { name: copy[locale].withdraw, exact: true }).click();
    await expect(newsletter.locator('[data-consent-state]')).toHaveAttribute('data-consent-state', 'denied');
    await page.reload();
    await expect(newsletter.locator('[data-consent-state]')).toHaveAttribute('data-consent-state', 'denied');
    const cookies = await context.cookies(); await context.clearCookies(); await preferencesCustomer(page, locale);
    expect((await call(page, 'account.paymentPreference', { action: 'read' })).value.preferences).toEqual([]);
    expect((await call(page, 'account.deliveryPreference', { action: 'read' })).value.preferences).toEqual([]);
    await context.clearCookies();
    for (const operation of ['account.addresses','account.paymentPreference','account.deliveryPreference','subscription.savedAddress'])
      expect((await call(page, operation, { action: 'read', clientId: f.clientId })).code).toBe('customer_session_required');
    await context.addCookies(cookies);
  });

  test(`${locale}: billing profiles recreated fallback freezes the source destination on payment`, async ({page})=>{
    const f=await expiredCheckout(page,locale,'one_time',undefined,'Shipping Unit 2');
    const started=await call(page,'checkout.recovery',{action:'pay',token:f.token});expect(started.ok).toBe(true);
    const orderRef=started.value.latestOrderRef;
    expect((await call(page,'checkout.recovery',{action:'simulate',token:f.token,orderRef,attemptRef:started.value.attemptRef,outcome:'captured'})).ok).toBe(true);
    const buyer=(await runtime.query('SELECT public.customer_billing_buyer_read($1) AS buyer',[orderRef])).rows[0].buyer;
    expect(buyer).toMatchObject({name:'Example Buyer',source:'legacy_shipping_address_fallback',legacyFallback:true,address:{line2:'Shipping Unit 2'}});
    await issuedInvoice(orderRef);
    expect((await owner.query("SELECT f.facts->'buyer' AS buyer FROM public.invoicing_fact_revisions f JOIN public.invoicing_duties d ON d.id=f.duty_id WHERE d.order_id=$1",[orderRef])).rows[0].buyer).toMatchObject(buyer);
  });

  test(`${locale}: billing profiles recreated profile preserves native first-duty selection`, async ({page})=>{
    const f=await expiredCheckout(page,locale);
    await signIn(page,f.email,locale);
    const profile={fullName:'Example Billing Buyer',email:f.email,isDefault:true};
    const saved=await call(page,'account.billing',{action:'upsert',...profile});expect(saved.ok).toBe(true);
    const profileId=saved.value.ordererProfiles[0].profileId;
    expect((await call(page,'account.addresses',{action:'upsert',kind:'billing',recipientName:'Example Billing Buyer',line1:'Billing Lane 1',line2:'Billing Unit 2',city:'Example',postalCode:'10001',country:configurations[material.id]!.market.country,isDefault:true})).ok).toBe(true);
    const ordinary=await pendingCheckout(page,locale,'one_time',f.email);
    expect((await call(page,'payment.simulate',{orderRef:ordinary.orderRef,token:ordinary.token,outcome:'captured'})).ok).toBe(true);
    const ordinaryBuyer=(await runtime.query('SELECT public.customer_billing_buyer_read($1) AS buyer',[ordinary.orderRef])).rows[0].buyer;
    expect(ordinaryBuyer).toMatchObject({name:profile.fullName,source:'customer_orderer_profile',ordererProfileId:profileId,address:{line2:'Billing Unit 2'}});
    const document=await issuedInvoice(ordinary.orderRef);
    const facts=(await owner.query('SELECT facts FROM public.invoicing_fact_revisions WHERE duty_id=(SELECT id FROM public.invoicing_duties WHERE document_id=$1)',[document])).rows;
    expect((await call(page,'account.billing',{action:'upsert',...profile,profileId,fullName:'Later Billing Buyer'})).ok).toBe(true);
    expect((await runtime.query('SELECT public.customer_billing_buyer_read($1) AS buyer',[ordinary.orderRef])).rows[0].buyer).toEqual(ordinaryBuyer);
    expect((await owner.query('SELECT facts FROM public.invoicing_fact_revisions WHERE duty_id=(SELECT id FROM public.invoicing_duties WHERE document_id=$1)',[document])).rows).toEqual(facts);
    const started=await call(page,'checkout.recovery',{action:'pay',token:f.token});expect(started.ok).toBe(true);
    const orderRef=started.value.latestOrderRef;
    expect((await call(page,'checkout.recovery',{action:'simulate',token:f.token,orderRef,attemptRef:started.value.attemptRef,outcome:'captured'})).ok).toBe(true);
    const buyer=(await runtime.query('SELECT public.customer_billing_buyer_read($1) AS buyer',[orderRef])).rows[0].buyer;
    expect(buyer).toMatchObject({name:'Later Billing Buyer',source:'customer_orderer_profile',ordererProfileId:profileId,address:{line2:'Billing Unit 2'}});
    await issuedInvoice(orderRef);
    expect((await owner.query("SELECT f.facts->'buyer' AS buyer FROM public.invoicing_fact_revisions f JOIN public.invoicing_duties d ON d.id=f.duty_id WHERE d.order_id=$1",[orderRef])).rows[0].buyer).toMatchObject(buyer);
    expect((await call(page,'account.billing',{action:'delete',profileId})).ok).toBe(true);
    expect((await runtime.query('SELECT public.customer_billing_buyer_read($1) AS buyer',[orderRef])).rows[0].buyer).toEqual(buyer);
  });

  test(`${locale}: billing profiles browser CRUD preserves scope, defaults and separate commits`, async ({page,context})=>{
    const f=await preferencesCustomer(page,locale);await page.goto(routes.account[locale]);
    const section=page.locator('[data-billing-profiles]');await accessible(section);
    const form=section.locator('form').filter({has:page.getByRole('heading',{name:copy[locale].billingAdd,exact:true})});
    await form.locator('[name=fullName]').fill('Billing Customer');await form.locator('[name=email]').fill(f.email);
    await form.locator('[name=taxId]').fill('123-456-32-18');await form.locator('[name=isDefault]').check();
    await form.getByRole('button',{name:copy[locale].save,exact:true}).click();
    await expect(section.locator('[data-billing-profile]')).toHaveCount(1);
    const read=()=>call(page,'account.billing',{action:'read'});
    const first=(await read()).value.ordererProfiles[0];expect(first).toMatchObject({fullName:'Billing Customer',taxId:'1234563218',isDefault:true});
    const edit=section.locator('[data-billing-profile] form').filter({has:page.getByRole('heading',{name:copy[locale].billingEdit,exact:true})});
    await edit.locator('[name=fullName]').fill('Updated Billing Customer');
    await edit.getByRole('button',{name:copy[locale].save,exact:true}).click();
    await expect(section.locator('[data-billing-profile] > h3')).toHaveText('Updated Billing Customer');
    const input={action:'upsert',fullName:'Other Billing Customer',email:f.email,isDefault:true};
    const second=(await call(page,'account.billing',input)).value.ordererProfiles.find((r:{profileId:string})=>r.profileId!==first.profileId);
    expect((await read()).value.ordererProfiles.find((r:{profileId:string})=>r.profileId===first.profileId).isDefault).toBe(false);
    const defaults=await call(page,'account.defaults',{checkoutKind:'subscription_initial'});
    expect(defaults.value.addresses).toMatchObject({defaultOrdererProfileId:second.profileId,hasDefaultOrdererProfile:true,applied:false});
    expect(defaults.value.redactedFields).toContain('orderer_profile');expect(JSON.stringify(defaults.value)).not.toContain(f.email);
    const cookies=await context.cookies();await context.clearCookies();await preferencesCustomer(page,locale);
    expect((await read()).value.ordererProfiles).toEqual([]);
    expect((await call(page,'account.billing',{...input,profileId:first.profileId})).ok).toBe(false);
    expect((await call(page,'account.billing',{action:'delete',profileId:first.profileId})).ok).toBe(true);
    await context.clearCookies();
    expect((await read()).code).toBe('customer_session_required');await context.addCookies(cookies);
    for(const field of ['actorUserId','principalId','principalRef','clientId','customerRef','idempotencyKey'])
      expect((await call(page,'account.billing',{...input,[field]:randomUUID()})).code).toBe('starter_input_invalid');
    for(const invalid of [{taxId:'1234563219'},{email:'invalid'},{companyVerificationLevel:'trusted'}])
      expect((await call(page,'account.billing',{...input,...invalid})).code).toBe('starter_input_invalid');
    // Native default clearing, profile writing and account-event append are separate commits.
    await owner.query("ALTER TABLE public.customer_account_events ADD CONSTRAINT starter_billing_event_failure CHECK (event_type<>'customer.billing_profile_upserted') NOT VALID");
    const key=randomUUID(),events=async()=>(await owner.query("SELECT count(*)::int AS n FROM public.customer_account_events WHERE client_id=$1 AND event_type='customer.billing_profile_upserted'",[f.clientId])).rows[0].n;
    const before=await events();
    try{
      expect((await call(page,'account.billing',{...input,fullName:'Committed Billing Customer'},key)).ok).toBe(false);
      const rows=(await read()).value.ordererProfiles;
      expect(rows.find((r:{fullName:string})=>r.fullName==='Committed Billing Customer').isDefault).toBe(true);
      expect(rows.find((r:{profileId:string})=>r.profileId===second.profileId).isDefault).toBe(false);expect(await events()).toBe(before);
    }finally{await owner.query('ALTER TABLE public.customer_account_events DROP CONSTRAINT starter_billing_event_failure');}
    expect((await call(page,'account.billing',{...input,profileId:first.profileId},key)).ok).toBe(true);
    expect((await call(page,'account.billing',{...input,profileId:first.profileId},key)).ok).toBe(true);
    expect(await events()).toBe(before+2); // Billing keys do not deduplicate writes or events.
    await page.goto(routes.account[locale]);const panel=page.locator('[data-billing-profiles]');
    await panel.getByRole('button',{name:copy[locale].billingLoad,exact:true}).click();
    const row=panel.locator(`[data-billing-profile="${first.profileId}"]`);await expect(row).toBeVisible();
    await row.getByRole('button',{name:copy[locale].billingDelete,exact:true}).click();
    await expect(panel.locator(`[data-billing-profile="${first.profileId}"]`)).toHaveCount(0);
    expect((await read()).value.ordererProfiles.some((r:{profileId:string})=>r.profileId===first.profileId)).toBe(false);
  });

  test(`${locale}: billing profiles explicit order buyer takes precedence at payment capture`,async({page})=>{
    const f=await pendingCheckout(page,locale);await signIn(page,f.email,locale);
    expect((await call(page,'account.billing',{action:'upsert',fullName:'Owned Profile Buyer',email:f.email,isDefault:true})).ok).toBe(true);
    const explicit={name:'Explicit Order Buyer',email:f.email,source:'explicit_order',address:{line1:'Explicit Lane 1',line2:'Explicit Unit 2',city:'Example',postalCode:'00000',country:configurations[material.id]!.market.country,source:'explicit_address'}};
    // Owner fixture supplies actual order facts before capture; no duty or payment truth is fabricated.
    await owner.query("UPDATE public.commerce_orders SET metadata=jsonb_set(metadata,'{invoiceBuyerSnapshot}',$2::jsonb) WHERE id=$1",[f.orderRef,JSON.stringify(explicit)]);
    expect((await call(page,'payment.simulate',{orderRef:f.orderRef,token:f.token,outcome:'captured'})).ok).toBe(true);
    const buyer=(await runtime.query('SELECT public.customer_billing_buyer_read($1) AS buyer',[f.orderRef])).rows[0].buyer;
    expect(buyer).toMatchObject({...explicit,addressSource:'explicit_address',legacyFallback:false});
    await issuedInvoice(f.orderRef);
    expect((await owner.query("SELECT f.facts->'buyer' AS buyer FROM public.invoicing_fact_revisions f JOIN public.invoicing_duties d ON d.id=f.duty_id WHERE d.order_id=$1",[f.orderRef])).rows[0].buyer).toMatchObject(buyer);
    await page.goto(routes.invoices[locale]);
    const history=page.locator('form').filter({has:page.getByRole('heading',{name:copy[locale].invoiceHistory,exact:true})});
    await history.locator('[name=orderRef]').fill(f.orderRef);
    await history.getByRole('button',{name:copy[locale].read,exact:true}).click();
    await expect(page.locator('[data-invoice-buyer]')).toContainText('Explicit Order Buyer');
    await expect(page.locator('[data-invoice-buyer]')).toContainText('Explicit Unit 2');await accessible(page.locator('main'));
  });

  async function paymentCall(page: Page, operation: string, data: Record<string,unknown>, key: string = randomUUID()) {
    if (new URL(page.url()).origin !== material.baseURL) await page.goto(new URL(routes.builder[locale], material.baseURL).href);
    return page.evaluate(async ({ operation,data,key }) => {
      const response=await fetch(`/api/actions/${operation}`,{method:'POST',credentials:'same-origin',
        headers:{'Content-Type':'application/json','X-Starter-Request':'1','Idempotency-Key':key},body:JSON.stringify(data)});
      return response.json();
    },{operation,data,key});
  }

  for (const mode of ['one_time','subscription'] as const) test(`${locale}: payment retry token pay and exact cookie retry settle one ${mode} order`, async ({ page, context }) => {
    const f = await pendingCheckout(page,locale,mode);
    expect((await context.cookies()).filter(c => c.name === '__Host-openlup_checkout_continuation')).toHaveLength(0);
    await page.goto(routes.completion[locale] + '?token=' + f.token);
    const paidStart=page.waitForResponse(r=>r.url().endsWith('/api/actions/checkout.tokenPay'));
    await page.getByRole('button', { name: copy[locale].recoveryPay, exact: true }).click();
    const started=(await (await paidStart).json()); expect(started.ok).toBe(true);
    await expect(page.locator(`[data-payment-attempt="${started.value.attemptRef}"]`)).toBeVisible();
    await expect(page.getByRole('button', { name: copy[locale].simulateDeclined, exact: true })).toBeVisible();
    const issued = (await context.cookies()).find(c => c.name === '__Host-openlup_checkout_continuation');
    expect(issued).toMatchObject({ secure: true, httpOnly: true, sameSite: 'Strict', path: '/' });
    const count = async () => (await owner.query('SELECT count(*)::int AS n FROM public.payment_simulator_attempts WHERE settlement_intent_id IN (SELECT id FROM public.commerce_settlement_intents WHERE order_id=$1)',[f.orderRef])).rows[0].n;
    expect(await count()).toBe(1);
    await page.getByRole('button', { name: copy[locale].simulateDeclined, exact: true }).click();
    await expect(page.locator('[data-payment-guidance]')).toContainText(copy[locale].guidanceBody);
    const retry = page.locator('form').filter({ has: page.getByRole('button',{ name: copy[locale].inlineRetry, exact: true }) });
    await retry.locator('[name=methodKey]').selectOption(mode==='one_time'?'primary':'secondary'); await accessible(retry);
    await retry.getByRole('button',{ name: copy[locale].inlineRetry, exact: true }).click();
    await expect(page.getByRole('button',{ name: copy[locale].simulatePaid, exact: true })).toBeVisible();
    expect(await count()).toBe(2);
    await page.reload(); await page.getByRole('button',{ name: copy[locale].simulatePaid, exact: true }).click();
    await expect(page.locator('main')).toContainText(copy[locale].recoveryPaid);
    expect(await count()).toBe(2);
    expect((await owner.query('SELECT count(*)::int AS n FROM public.commerce_orders WHERE client_id=(SELECT client_id FROM public.commerce_orders WHERE id=$1)',[f.orderRef])).rows[0].n).toBe(1);
    expect((await owner.query("SELECT count(*)::int AS n FROM public.commerce_settlement_transitions t JOIN public.commerce_settlement_intents i ON i.id=t.intent_id WHERE i.order_id=$1 AND t.outcome='succeeded'",[f.orderRef])).rows[0].n).toBe(1);
    expect((await paymentCall(page,'checkout.tokenPay',{ token:f.token,methodKey:'primary' })).ok).toBe(false);
  });

  for (const path of ['token pay','inline retry'] as const) test(`${locale}: payment retry repeat subscription capture through ${path} activates classic renewal`, async ({ page }) => {
    const prior = await purchase(page);
    const f = await pendingCheckout(page,locale,'subscription',prior.email);
    expect((await owner.query("SELECT metadata#>'{quoteSnapshot,quote,context,acquisitionTerms}' IS NULL AS classic FROM public.commerce_orders WHERE id=$1",[f.orderRef])).rows[0].classic).toBe(true);
    await page.goto(routes.completion[locale]+'?token='+f.token);
    const startResponse=page.waitForResponse(response=>response.url().endsWith('/api/actions/checkout.tokenPay'));
    await page.getByRole('button',{name:copy[locale].recoveryPay,exact:true}).click();
    const started=await (await startResponse).json();expect(started.ok).toBe(true);
    await expect(page.locator(`[data-payment-attempt="${started.value.attemptRef}"]`)).toBeVisible();
    await expect(page.getByRole('button',{name:copy[locale].simulatePaid,exact:true})).toBeVisible();
    if (path==='inline retry') {
      await page.getByRole('button',{name:copy[locale].simulateDeclined,exact:true}).click();
      await expect(page.locator('[data-payment-guidance]')).toContainText(copy[locale].guidanceBody);
      const retry=page.locator('form').filter({has:page.getByRole('button',{name:copy[locale].inlineRetry,exact:true})});
      await retry.locator('[name=methodKey]').selectOption('secondary');await accessible(retry);
      const retryResponse=page.waitForResponse(response=>response.url().endsWith('/api/actions/checkout.inlineRetry'));
      await retry.getByRole('button',{name:copy[locale].inlineRetry,exact:true}).click();
      const retried=await (await retryResponse).json();expect(retried.ok).toBe(true);
      await expect(page.locator(`[data-payment-attempt="${retried.value.attemptRef}"]`)).toBeVisible();
    }
    await accessible(page.locator('main'));
    await page.getByRole('button',{name:copy[locale].simulatePaid,exact:true}).click();
    await expect(page.locator('main')).toContainText(copy[locale].recoveryPaid);
    expect((await owner.query(`SELECT o.status,a.state,s.status AS subscription_status,t.subscription_id IS NOT NULL AS renewal_attached
      FROM public.commerce_orders o JOIN public.subscription_activations a ON a.order_id=o.id
      JOIN public.subscriptions s ON s.id=a.subscription_id LEFT JOIN public.subscription_renewal_terms t ON t.subscription_id=s.id
      WHERE o.id=$1`,[f.orderRef])).rows).toEqual([{status:'paid',state:'active',subscription_status:'active',renewal_attached:true}]);
    const attempts=await owner.query('SELECT a.id FROM public.payment_simulator_attempts a JOIN public.commerce_settlement_intents i ON i.id=a.settlement_intent_id WHERE i.order_id=$1',[f.orderRef]);
    expect(attempts.rows).toHaveLength(path==='inline retry'?2:1);
  });

  test(`${locale}: payment retry refuses unavailable acquisition renewal before recording capture`, async ({ page }) => {
    const f=await pendingCheckout(page,locale,'subscription');
    const started=await paymentCall(page,'checkout.tokenPay',{token:f.token,methodKey:'primary'});expect(started.ok).toBe(true);
    await owner.query("UPDATE public.commerce_orders SET metadata=metadata #- '{quoteSnapshot,quote,context,starterRenewalTerms}' WHERE id=$1",[f.orderRef]);
    expect((await paymentCall(page,'checkout.payment',{action:'simulate',token:f.token,orderRef:f.orderRef,attemptRef:started.value.attemptRef,outcome:'captured'})).code).toBe('starter_recovery_unavailable');
    expect((await owner.query('SELECT status FROM public.commerce_orders WHERE id=$1',[f.orderRef])).rows[0].status).toBe('pending_payment');
    expect((await owner.query('SELECT state FROM public.subscription_activations WHERE order_id=$1',[f.orderRef])).rows[0].state).toBe('provisional');
    expect((await owner.query('SELECT state,last_observation_id FROM public.payment_simulator_attempts WHERE id=$1',[started.value.attemptRef])).rows[0]).toEqual({state:'dispatched',last_observation_id:null});
  });

  test(`${locale}: payment retry own live token cannot inspect or simulate another customer order`, async ({ page, context }) => {
    const own=await pendingCheckout(page,locale),other=await pendingCheckout(page,locale);
    const started=await paymentCall(page,'checkout.tokenPay',{token:other.token,methodKey:'primary'});expect(started.ok).toBe(true);
    await context.clearCookies();
    const snapshot=async()=>(await owner.query(`SELECT o.status,i.status AS intent_status,a.state,a.last_observation_id
      FROM public.commerce_orders o JOIN public.commerce_settlement_intents i ON i.order_id=o.id
      JOIN public.payment_simulator_attempts a ON a.settlement_intent_id=i.id WHERE o.id=$1`,[other.orderRef])).rows;
    const before=await snapshot();
    for (const action of ['inspect','simulate']) expect((await paymentCall(page,'checkout.payment',{
      action,token:own.token,orderRef:other.orderRef,attemptRef:started.value.attemptRef,outcome:'captured'})).code).toBe('starter_recovery_unavailable');
    expect(await snapshot()).toEqual(before);
  });

  test(`${locale}: payment retry recreated repeat subscription captures and activates classic renewal`, async ({page})=>{
    const prior=await purchase(page), before=await state(prior);
    const f=await expiredCheckout(page,locale,'subscription',prior.email);
    expect((await owner.query("SELECT metadata#>'{quoteSnapshot,quote,context,acquisitionTerms}' IS NULL AS classic FROM public.commerce_orders WHERE id=$1",[f.orderRef])).rows[0].classic).toBe(true);
    await page.goto(routes.completion[locale]+'?token='+f.token);
    const payment=page.waitForResponse(r=>r.url().endsWith('/api/actions/checkout.recovery')&&r.request().postDataJSON()?.action==='pay');
    await page.getByRole('button',{name:copy[locale].recoveryPay,exact:true}).click();
    const started=await(await payment).json();expect(started.ok).toBe(true);
    await expect(page.locator(`[data-payment-attempt="${started.value.attemptRef}"]`)).toBeVisible();
    await accessible(page.locator('main'));
    const captured=page.waitForResponse(r=>r.url().endsWith('/api/actions/checkout.recoverySimulate'));
    await page.getByRole('button',{name:copy[locale].simulatePaid,exact:true}).click();
    expect((await(await captured).json()).ok).toBe(true);
    await expect(page.locator('main')).toContainText(copy[locale].recoveryPaid);
    const replacement=started.value.latestOrderRef;
    expect((await owner.query(`SELECT o.status,a.state,s.status AS subscription_status,t.subscription_id IS NOT NULL AS renewal_attached
      FROM public.commerce_orders o JOIN public.subscription_activations a ON a.order_id=o.id
      JOIN public.subscriptions s ON s.id=a.subscription_id LEFT JOIN public.subscription_renewal_terms t ON t.subscription_id=s.id
      WHERE o.id=$1`,[replacement])).rows).toEqual([{status:'paid',state:'active',subscription_status:'active',renewal_attached:true}]);
    expect((await runtime.query('SELECT status FROM public.commerce_orders WHERE id=$1',[f.orderRef])).rows[0].status).toBe('cancelled');
    expect((await owner.query('SELECT id FROM public.payment_simulator_attempts WHERE settlement_intent_id IN (SELECT id FROM public.commerce_settlement_intents WHERE order_id=$1)',[replacement])).rows).toHaveLength(1);
    expect((await call(page,'checkout.recovery',{action:'simulate',token:f.token,orderRef:replacement,attemptRef:started.value.attemptRef,outcome:'captured'})).ok).toBe(false);
    const after=await state(prior);expect(after.status).toBe('active');expect(after.next_cycle_at).toEqual(before.next_cycle_at);
  });

  test(`${locale}: payment retry recreated acquisition refuses damaged retained terms before capture`, async ({page})=>{
    const f=await expiredCheckout(page,locale,'subscription');
    const started=await call(page,'checkout.recovery',{action:'pay',token:f.token});expect(started.ok).toBe(true);
    const replacement=started.value.latestOrderRef;
    await owner.query("UPDATE public.commerce_orders SET metadata=metadata #- '{quoteSnapshot,quote,context,starterRenewalTerms}' WHERE id=$1",[replacement]);
    await page.goto(routes.completion[locale]+'?token='+f.token);
    await expect(page.locator(`[data-payment-attempt="${started.value.attemptRef}"]`)).toBeVisible();
    const capture=page.waitForResponse(r=>r.url().endsWith('/api/actions/checkout.recoverySimulate'));
    await page.getByRole('button',{name:copy[locale].simulatePaid,exact:true}).click();
    expect((await(await capture).json()).code).toBe('starter_recovery_unavailable');
    expect((await runtime.query('SELECT status FROM public.commerce_orders WHERE id=$1',[replacement])).rows[0].status).toBe('pending_payment');
    expect((await runtime.query('SELECT state FROM public.subscription_activations WHERE order_id=$1',[replacement])).rows[0].state).toBe('provisional');
    expect((await owner.query('SELECT state,last_observation_id FROM public.payment_simulator_attempts WHERE id=$1',[started.value.attemptRef])).rows[0]).toEqual({state:'dispatched',last_observation_id:null});
    expect((await owner.query('SELECT id FROM public.payment_simulator_observations WHERE attempt_id=$1',[started.value.attemptRef])).rows).toHaveLength(0);
  });

  test(`${locale}: payment retry replay, concurrent nonce and cookie authority never redispatch`, async ({ page, context }) => {
    const { spawn } = await import('node:child_process'), { createServer } = await import('node:net');
    const { mkdtemp, writeFile, rm } = await import('node:fs/promises'), { randomBytes } = await import('node:crypto');
    const priorURL=material.baseURL, directory=await mkdtemp(resolve(material.state,'payment-replay-'));
    const keyFile=resolve(directory,'quote-key.json'), capture=createPrivateCapture(resolve(material.state,'.context/captured-messages'));
    await writeFile(keyFile,JSON.stringify({current:randomBytes(32).toString('base64url')}),{mode:0o600,flag:'wx'});
    const connection=new URL(material.runtimeUrl),password=decodeURIComponent(connection.password);connection.password='';
    const processes:number[]=[],readinessMs:number[]=[];
    let stopHost:(()=>Promise<void>)|undefined;
    const startHost=async()=>{
      const probe=createServer().listen(0,'127.0.0.1');await once(probe,'listening');
      const port=(probe.address() as {port:number}).port;await new Promise<void>(done=>probe.close(()=>done()));
      const child=spawn(process.execPath,['--experimental-strip-types',resolve('host/server.ts'),'--configuration',material.id,
        '--port',String(port),'--listen','127.0.0.1','--database-url',connection.href,'--quote-acceptance-key-file',keyFile],
      {cwd:material.state,env:{PGPASSWORD:password},stdio:['ignore','pipe','pipe']});
      processes.push(child.pid!);
      let diagnostic='';child.stdout.on('data',value=>{diagnostic+=String(value);});child.stderr.on('data',value=>{diagnostic+=String(value);});
      stopHost=async()=>{
        // Crash/restart proves the committed receipt survives without a graceful drain.
        if(child.exitCode===null && child.signalCode===null){const exited=once(child,'exit');child.kill('SIGKILL');await exited;}
        await capture.writeOnce('payment-restart:'+randomUUID(),{diagnostic});
      };
      material.baseURL=`http://127.0.0.1:${port}`;
      const started=performance.now();
      await expect.poll(()=>fetch(material.baseURL+'/api/config').then(r=>r.ok).catch(()=>false)).toBe(true);
      readinessMs.push(Math.round(performance.now()-started));
    };
    try {
      // The first real dispatch and its cookie belong to this host's private persisted key.
      await startHost();
      const f = await pendingCheckout(page,locale);
      const key=randomUUID(), start=await paymentCall(page,'checkout.tokenPay',{ token:f.token,methodKey:'primary' },key); expect(start.ok).toBe(true);
      expect((await paymentCall(page,'checkout.tokenPay',{ token:f.token,methodKey:'primary' },key)).value.attemptRef).toBe(start.value.attemptRef);
      const cookies=await context.cookies();
      expect((await paymentCall(page,'checkout.payment',{ action:'simulate',orderRef:f.orderRef,attemptRef:start.value.attemptRef,outcome:'refused' })).ok).toBe(true);
      const input={ orderRef:f.orderRef,expectedAttemptRef:start.value.attemptRef,retryRequestId:randomUUID(),methodKey:'secondary',executionRail:'sandbox' };
      await context.clearCookies();
      expect((await paymentCall(page,'checkout.inlineRetry',{ ...input,token:f.token })).ok).toBe(false);
      expect((await paymentCall(page,'checkout.inlineRetry',input)).code).toBe('starter_continuation_required');
      await context.addCookies(cookies);
      expect((await paymentCall(page,'checkout.inlineRetry',{ ...input,executionRail:'external' })).code).toBe('native_prepared_attempt_store_unsupported');
      for(const field of ['actorUserId','clientId','principalRef','paymentIntentId','cookie']) expect((await paymentCall(page,'checkout.inlineRetry',{ ...input,[field]:randomUUID() })).code).toBe('starter_input_invalid');
      const other={ ...input,retryRequestId:randomUUID() };
      const both=await Promise.all([paymentCall(page,'checkout.inlineRetry',input),paymentCall(page,'checkout.inlineRetry',other)]);
      expect(both.filter(result=>result.ok)).toHaveLength(1);
      const winner=both.find(result=>result.ok)!;
      const admitted=both[0].ok?input:other;
      // Re-submit only the nonce that actually won, using the actual old cookie after response loss.
      await context.clearCookies();await context.addCookies(cookies);
      expect((await paymentCall(page,'checkout.payment',{action:'simulate',orderRef:f.orderRef,attemptRef:winner.value.attemptRef,outcome:'captured'})).code).toBe('starter_continuation_required');
      await stopHost!();stopHost=undefined;
      await startHost();
      expect(processes).toHaveLength(2);expect(processes[1]).not.toBe(processes[0]);
      const replay=await paymentCall(page,'checkout.inlineRetry',{ ...admitted,methodKey:'primary' });
      expect(new URL(page.url()).origin).toBe(material.baseURL);
      expect(replay.ok).toBe(true);expect(replay.replayed).toBe(true);expect(replay.value.attemptRef).toBe(winner.value.attemptRef);
      expect((await owner.query('SELECT count(*)::int AS n FROM public.payment_simulator_attempts WHERE settlement_intent_id IN (SELECT id FROM public.commerce_settlement_intents WHERE order_id=$1)',[f.orderRef])).rows[0].n).toBe(2);
      expect((await paymentCall(page,'checkout.inlineRetry',input)).code).toBe('starter_continuation_required');
      expect((await paymentCall(page,'checkout.payment',{ action:'simulate',orderRef:f.orderRef,attemptRef:start.value.attemptRef,outcome:'captured' })).ok).toBe(false);
    } finally {
      await stopHost?.();material.baseURL=priorURL;
      await capture.writeOnce('payment-restart-timing:'+randomUUID(),{readinessMs,processes});
      await rm(directory,{recursive:true,force:true});
    }
  });

  test(`${locale}: payment retry expired revoked foreign and terminal authority refuses without new attempts`, async ({ page }) => {
    const f=await pendingCheckout(page,locale), tokenHash=createHash('sha256').update(f.token).digest('hex');
    for(const change of ["created_at=clock_timestamp()-interval '2 days',expires_at=clock_timestamp()-interval '1 day'","revoked_at=clock_timestamp()"]){
      await owner.query(`UPDATE public.commerce_checkout_recovery_tokens SET ${change} WHERE token_hash=$1`,[tokenHash]);
      expect((await paymentCall(page,'checkout.tokenPay',{ token:f.token,methodKey:'primary' })).ok).toBe(false);
      await owner.query("UPDATE public.commerce_checkout_recovery_tokens SET expires_at=clock_timestamp()+interval '1 day',revoked_at=NULL WHERE token_hash=$1",[tokenHash]);
    }
    expect((await paymentCall(page,'checkout.tokenPay',{ token:f.token,methodKey:'primary',clientId:randomUUID() })).code).toBe('starter_input_invalid');
    expect((await paymentCall(page,'checkout.tokenPay',{ token:f.token,methodKey:'primary',executionRail:'external' })).code).toBe('native_prepared_attempt_store_unsupported');
    expect((await owner.query('SELECT id FROM public.payment_simulator_attempts WHERE settlement_intent_id IN (SELECT id FROM public.commerce_settlement_intents WHERE order_id=$1)',[f.orderRef])).rows).toHaveLength(0);
    const started=await paymentCall(page,'checkout.tokenPay',{ token:f.token,methodKey:'primary' });expect(started.ok).toBe(true);
    expect((await paymentCall(page,'checkout.tokenPay',{ token:f.token,methodKey:'secondary' })).ok).toBe(false);
    expect((await paymentCall(page,'checkout.payment',{ action:'simulate',token:f.token,orderRef:f.orderRef,attemptRef:started.value.attemptRef,outcome:'captured' })).ok).toBe(true);
    expect((await paymentCall(page,'checkout.tokenPay',{ token:f.token,methodKey:'primary' })).ok).toBe(false);
    const terminal=await paymentCall(page,'checkout.payment',{action:'inspect',orderRef:f.orderRef});
    // Native paid snapshots intentionally have no open payment intent. The execution entry refuses.
    expect(terminal.code).toBe('starter_recovery_unavailable');
    await page.goto(routes.completion[locale]+'?token='+f.token);
    await expect(page.locator('main')).toContainText(copy[locale].recoveryPaid);
    await expect(page.getByRole('button',{name:copy[locale].recoveryPay,exact:true})).toHaveCount(0);
    expect((await paymentCall(page,'checkout.paymentLink',{})).ok).toBe(false);
  });

  test(`${locale}: payment retry follows the latest recovery lineage without ordinary-action bypass`, async ({ page }) => {
    const f=await expiredCheckout(page,locale);
    const first=await call(page,'checkout.recovery',{token:f.token,action:'pay'});expect(first.ok).toBe(true);
    const target={token:f.token,orderRef:first.value.latestOrderRef,attemptRef:first.value.attemptRef};
    expect((await call(page,'checkout.recovery',{...target,action:'simulate',outcome:'refused'})).ok).toBe(true);
    expect((await call(page,'payment.simulate',{token:f.token,orderRef:target.orderRef,outcome:'captured'})).ok).toBe(false);
    await page.goto(routes.completion[locale]+'?token='+f.token);
    await expect(page.locator('main')).toContainText(target.orderRef);
    const started=page.waitForResponse(r=>r.url().endsWith('/api/actions/checkout.tokenPay'));
    await page.getByRole('button',{name:copy[locale].recoveryPay,exact:true}).click();
    const result=await (await started).json();expect(result.ok).toBe(true);expect(result.value.orderRef).toBe(target.orderRef);
    await expect(page.locator(`[data-payment-attempt="${result.value.attemptRef}"]`)).toBeVisible();
    await page.reload();await expect(page.locator(`[data-payment-attempt="${result.value.attemptRef}"]`)).toBeVisible();
    await page.getByRole('button',{name:copy[locale].simulatePaid,exact:true}).click();
    await expect(page.locator('main')).toContainText(copy[locale].recoveryPaid);await page.reload();await expect(page.locator('main')).toContainText(copy[locale].recoveryPaid);
    // Once the source link expires, the paid replacement is answered like any other expired link, with sign-in.
    await owner.query("UPDATE public.commerce_checkout_recovery_tokens SET created_at=clock_timestamp()-interval '2 days',expires_at=clock_timestamp()-interval '1 day' WHERE token_hash=$1",[createHash('sha256').update(f.token).digest('hex')]);
    await page.reload();await expect(page.locator('main')).toContainText(copy[locale].recoveryExpired);
    await expect(page.locator('main')).not.toContainText(copy[locale].recoveryPaid);await expect(page.locator('main')).not.toContainText(target.orderRef);
    expect(await call(page,'checkout.recovery',{token:f.token,action:'inspect'})).toEqual({ok:false,code:'starter_recovery_expired'});
    expect((await runtime.query('SELECT status FROM public.commerce_orders WHERE id=$1',[f.orderRef])).rows[0].status).toBe('expired');
    expect((await runtime.query('SELECT id FROM public.commerce_orders WHERE recreated_from_order_id=$1',[f.orderRef])).rows).toHaveLength(1);
    expect((await owner.query('SELECT a.id FROM public.payment_simulator_attempts a JOIN public.commerce_settlement_intents i ON i.id=a.settlement_intent_id WHERE i.order_id=$1',[target.orderRef])).rows).toHaveLength(2);
  });

  test(`${locale}: embedded browser send send-again remount and failure preserve one buyer link and the same order`, async ({ page, browser }) => {
    await page.addInitScript(()=>Object.defineProperty(navigator,'userAgent',{ get:()=> 'Example FB_IAB/ webview' }));
    const f=await pendingCheckout(page,locale);
    await page.goto(routes.completion[locale]+'?token='+f.token);
    await expect(page.locator('[data-buyer-link]')).toHaveCount(0);
    await page.getByRole('button',{ name:copy[locale].recoveryPay,exact:true }).click();
    const hatch=page.locator('[data-buyer-link]');await expect(hatch).toBeVisible();await accessible(hatch);
    await page.getByRole('button',{name:copy[locale].simulateDeclined,exact:true}).click();
    await expect(page.locator('[data-payment-guidance]')).toContainText(copy[locale].guidanceBody);
    // Each send, the first and the next, is its own command: a present, distinct Idempotency-Key and the same empty business payload.
    const linkPosts:Array<{key:string|undefined;body:string|null}>=[];
    page.on('request',request=>{ if(request.method()==='POST'&&new URL(request.url()).pathname==='/api/actions/checkout.paymentLink') linkPosts.push({key:request.headers()['idempotency-key'],body:request.postData()}); });
    await hatch.getByRole('button',{ name:copy[locale].buyerLinkSend,exact:true }).click();await expect(hatch).toContainText(copy[locale].buyerLinkSent);
    const paymentLinkResponse=page.waitForResponse(response=>response.request().method()==='POST'&&new URL(response.url()).pathname==='/api/actions/checkout.paymentLink');
    await hatch.getByRole('button',{ name:copy[locale].buyerLinkResend,exact:true }).click();
    expect((await paymentLinkResponse).ok()).toBe(true);
    await expect.poll(()=>linkPosts.length).toBe(2);
    expect(linkPosts.map(post=>post.body)).toEqual(['{}','{}']);
    expect(linkPosts.every(post=>typeof post.key==='string'&&post.key.length>0)).toBe(true);
    expect(linkPosts[1]!.key).not.toBe(linkPosts[0]!.key);
    await expect(hatch.getByRole('button',{ name:copy[locale].buyerLinkResend,exact:true })).toBeEnabled();
    const events=async()=>(await runtime.query("SELECT id FROM public.outbox_events WHERE aggregate_id=$1 AND metadata->>'source'='buyer_payment_link'",[f.orderRef])).rows;
    expect(await events()).toHaveLength(1);
    await page.locator('main').getByRole('link',{ name:copy[locale].account,exact:true }).click();
    await expect(page).toHaveURL(new RegExp(`${routes.account[locale].replace(/[.*+?^${}()|[\]\\]/gu,'\\$&')}(?:[?#]|$)`));
    await page.goBack();
    await expect(page).toHaveURL(new RegExp(`${routes.completion[locale].replace(/[.*+?^${}()|[\]\\]/gu,'\\$&')}(?:[?#]|$)`));
    await expect(hatch.getByRole('button',{ name:copy[locale].buyerLinkResend,exact:true })).toBeVisible();
    await page.route('**/api/actions/checkout.paymentLink',route=>route.abort());
    await hatch.getByRole('button',{ name:copy[locale].buyerLinkResend,exact:true }).click();await expect(hatch).toContainText(copy[locale].buyerLinkFailed);
    await page.unroute('**/api/actions/checkout.paymentLink');
    await checkoutMail(locale);
    const event=(await events())[0];const artifact=(await messages()).find(row=>row.outboxEventId===event.id);
    expect(Boolean(artifact?.recoveryUrl)).toBe(true);
    const outsideContext=await browser.newContext(),outside=await outsideContext.newPage();await outside.goto(String(artifact!.recoveryUrl));
    await expect(outside.locator('main')).toContainText(f.orderRef);
    // A fresh browser has bearer authority but no continuation cookie from the embedded tab.
    const start=outside.waitForResponse(r=>r.url().endsWith('/api/actions/checkout.tokenPay'));
    await outside.getByRole('button',{name:copy[locale].recoveryPay,exact:true}).click();
    const issued=await (await start).json();expect(issued.ok).toBe(true);await expect(outside.locator(`[data-payment-attempt="${issued.value.attemptRef}"]`)).toBeVisible();
    await outside.getByRole('button',{ name:copy[locale].simulatePaid,exact:true }).click();await expect(outside.locator('main')).toContainText(copy[locale].recoveryPaid);
    expect((await owner.query('SELECT id FROM public.payment_simulator_attempts WHERE settlement_intent_id IN (SELECT id FROM public.commerce_settlement_intents WHERE order_id=$1)',[f.orderRef])).rows).toHaveLength(2);
    await outsideContext.close();
  });

  test(`${locale}: embedded browser cookie-only link refuses missing cookie and ordinary browser hides the control`, async ({ page, context }) => {
    const f=await pendingCheckout(page,locale);
    expect((await paymentCall(page,'checkout.paymentLink',{})).ok).toBe(false);
    const started=await paymentCall(page,'payment.simulate',{ orderRef:f.orderRef,token:f.token,outcome:'refused' });expect(started.ok).toBe(true);
    expect((await context.cookies()).some(c=>c.name==='__Host-openlup_checkout_continuation')).toBe(true);
    await page.goto(routes.completion[locale]+'?token='+f.token);await expect(page.getByRole('button',{ name:copy[locale].simulatePaid,exact:true })).toBeVisible();
    await expect(page.locator('[data-buyer-link]')).toHaveCount(0);
    expect((await paymentCall(page,'checkout.paymentLink',{ orderId:randomUUID(),email:'forged@example.test' })).code).toBe('starter_input_invalid');
    await context.clearCookies();expect((await paymentCall(page,'checkout.paymentLink',{})).ok).toBe(false);
    expect((await owner.query("SELECT id FROM public.outbox_events WHERE aggregate_id=$1 AND metadata->>'source'='buyer_payment_link'",[f.orderRef])).rows).toHaveLength(0);
  });

}

async function buyReleasedSku(operator: Page, buyer: Page, slug: string, sku: string, price: number,
  recordPurchase: (orderId: string, sku: string, quantity: number) => Promise<void>) {
  const { defaultLocale: locale, currency } = configurations[material.id]!.market;
  const owned = Boolean(readClientUnit()), email = randomUUID() + '@example.test';
  const item = { sku, quantity: 1 }, unitPrice = { amountMinor: price, currency };
  try {
    await createAccount(email);
    const catalog = await buyer.goto(routes.catalog[locale]);
    expect(catalog?.headers()[clientBuildHeader]).toMatch(owned ? /^owned:sha256:/u : /^managed:sha256:/u);
    await buyer.locator(`a[href="${productPath(slug, locale)}?sku=${encodeURIComponent(sku)}"]`).click();
    await expect(buyer.locator('.product-detail')).toContainText(sku);
    await buyer.locator('.product-detail button').click();
    await buyer.goto(routes.cart[locale]);
    await expect(buyer.locator('main')).toContainText(sku);
    const review = (email: string) => buyer.waitForResponse(response => {
      if (!response.url().endsWith('/api/actions/offer.validate')) return false;
      const input = response.request().postDataJSON();
      return input.firstName && input.postalCode && input.email === email;
    });
    const initial = owned ? null : buyer.waitForResponse(response => response.url().endsWith('/api/actions/offer.validate'));
    await buyer.locator('[data-openlup-action="proceed_to_checkout"]').click();
    if (initial) expect((await (await initial).json()).ok).toBe(true);
    const reviewed = review(email);
    if (!owned) await fillBuyer(buyer, email);
    else for (const [name, value] of Object.entries({ email, firstName: 'Example', lastName: 'Buyer',
      phone: '+48500100200', line1: '12 Main Street', city: 'Example City', postalCode: '00-001' }))
      await buyer.locator(`input[name="${name}"]`).fill(value);
    await buyer.keyboard.press('Tab');
    const quote = await (await reviewed).json();
    expectOperationValue('offer.validate', quote);
    expect(quote.value.lines).toMatchObject([{ ...item, unitMinor: price, lineMinor: price }]);
    const total = { amountMinor: quote.value.totalMinor, currency };
    expect(quote.value.expectedTotal).toEqual(total);
    await buyer.locator('input[name="termsAccepted"]').check();
    const created = buyer.waitForResponse(response => response.url().endsWith('/api/actions/checkout.create'));
    await buyer.locator('[data-openlup-action="place_order"]').click();
    const receipt = await (await created).json();
    expectOperationValue('checkout.create', receipt);
    expect(receipt.value.total).toEqual(total);
    const orderId = receipt.value.orderRef;
    await buyer.locator(`main a[href="${routes.completion[locale]}"]`).first().click();
    await buyer.locator('[data-starter-sandbox-outcome="captured"]').click();
    await expect(buyer.locator('[data-openlup-state="paid"]')).toBeVisible();
    await signIn(buyer, email, locale);
    const order = { orderId, status: 'paid', total };
    expect(await call(buyer, 'account.orders', { orderId, includeItems: true }))
      .toMatchObject({ ok: true, value: { order: { ...order, items: [item] } } });
    const verify = async () => {
      expect(await call(operator, 'operator.omsGetOrderDetail', { orderId }))
        .toMatchObject({ ok: true, value: { order: { ...order, lines: [{ ...item, unitPrice, total: unitPrice }] } } });
    };
    await recordPurchase(orderId, sku, item.quantity);
    await verify();
    return verify;
  } finally { await buyer.close(); }
}

});
