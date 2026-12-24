/** What a buyer learns before an order exists: that a product is short, and that a US postal code is impossible.
 * The store is a real copy with its own built client. Its real host answers over HTTP on real PostgreSQL. */
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Pool } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createPostgresFulfillmentStockSyncPort } from '@openlup/platform/fulfillment';
import { createPlatformPostgresMigrationRunner, qualifiedPostgresStartupOptions } from '@openlup/platform/migrations';
import { applyDemoSeed, demonstrationMarker } from '../../examples/neutral-store/installation/install.ts';
import { configurations, selectConfiguration } from '../../examples/neutral-store/owned/store.config.ts';
import { createStarterStore } from '../helpers/createdStarterStore.js';
import { closePostgres, dockerAvailable, postgresSetupTimeoutMs, postgresTeardownTimeoutMs, runPostgresContainer,
  waitForPostgresTcpReady, type PostgresContainer } from '../helpers/postgresContainer.js';

const config = structuredClone(selectConfiguration());
// The second demonstration store sells to United States addresses, without a first-order offer.
const american = structuredClone(configurations.coffee);
american.market.country = 'US'; american.features.acquisition = american.quote.acquisition.enabled = false;
const principalId = randomUUID();
let container: PostgresContainer | undefined, owner: Pool, migration: Pool, runtime: Pool;
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the scenario prints plain evidence.
let seen: any, work: string | undefined;

beforeAll(async () => {
  if (!await dockerAvailable()) throw new Error('Buyer entry proof requires Docker PostgreSQL');
  container = await runPostgresContainer({ name: `starter-entry-${process.pid}`, database: 'neutral_store', password: 'synthetic-conformance' });
  if (!await waitForPostgresTcpReady(container.connectionString)) throw new Error('Buyer entry PostgreSQL unavailable');
  owner = new Pool({ connectionString: container.connectionString, max: 1 });
  for (const role of ['starter_runtime', 'starter_restore']) await owner.query(`CREATE ROLE ${role} LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD 'synthetic-conformance'`);
  const installation = { generation: 'qualified-v2', roleMode: 'installer-managed', bootstrapLogin: 'postgres',
    migrationLogin: 'postgres', runtimeLogin: 'starter_runtime', restoreLogin: 'starter_restore' } as const;
  migration = new Pool({ connectionString: container.connectionString, options: qualifiedPostgresStartupOptions(installation) });
  await createPlatformPostgresMigrationRunner({ connectionString: container.connectionString }, { installation, poolFactory: () => migration }).apply();
  await owner.query(`COMMENT ON DATABASE neutral_store IS '${demonstrationMarker}'`);
  const url = new URL(container.connectionString); url.username = 'starter_runtime'; url.password = 'synthetic-conformance';
  runtime = new Pool({ connectionString: url.toString() });
  for (const each of [config, american]) await applyDemoSeed(each, { connection: owner, installRole: 'postgres', runtimeRole: 'starter_runtime',
    stock: createPostgresFulfillmentStockSyncPort(runtime, { sourceKey: `starter-demo:${each.id}`, readLocalInventoryStock: async () => [] }),
    close: async () => {} });
  await owner.query('SELECT public.commerce_capture_offer_policy_v2_legacy_baseline()');
  await owner.query("INSERT INTO public.platform_human_principals(principal_id,email) VALUES ($1,'operator@example.test')", [principalId]);
  await owner.query(`INSERT INTO public.platform_human_memberships(principal_id,role,membership_state,membership_provenance,membership_accepted_at)
    VALUES ($1,'admin','active','legacy',now())`, [principalId]);
  const fixture = { ownerUrl: container.connectionString, runtimeUrl: url.toString(), principalId };
  const run = (cwd: string, scenario: string) => {
    const output = execFileSync(process.execPath, ['--input-type=module', '-', '--configuration', 'supplements'], {
      cwd, input: `const fixture = ${JSON.stringify(fixture)};\n${host}${scenario}
} finally {
  await new Promise(done => { server.close(done); server.closeAllConnections(); });
  await bindings?.close(); await owner.end();
}
process.stdout.write('\\n@@' + JSON.stringify(seen));`, stdio: ['pipe', 'pipe', 'inherit'], timeout: 120_000, encoding: 'utf8', maxBuffer: 1 << 26 });
    return JSON.parse(output.slice(output.indexOf('\n@@') + 3));
  };
  mkdirSync(resolve('examples/neutral-store/.context'), { recursive: true });
  work = realpathSync(mkdtempSync(resolve('examples/neutral-store/.context/buyer-entry-')));
  const store = await createStarterStore(join(work, 'created')), builtIn = join(work, 'built-in');
  // The same store without its own client serves the built-in pages.
  cpSync(store, builtIn, { recursive: true, verbatimSymlinks: true });
  rmSync(join(builtIn, 'owned/storefront-proof.json'));
  seen = { ...run(store, answers), page: run(store, pages), builtIn: run(builtIn, visit) };
}, postgresSetupTimeoutMs);
afterAll(async () => {
  await closePostgres(container, [owner, migration, runtime].filter(Boolean));
  if (work) rmSync(work, { recursive: true, force: true });
}, postgresTeardownTimeoutMs);

const host = String.raw`
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { argv } from 'node:process';
import pg from 'pg';
import { createPostgresFulfillmentStockSyncPort } from '@openlup/platform/fulfillment';
import { createPostgresStockAvailability } from '@openlup/platform/inventory';
import { configurations } from './owned/store.config.ts';
import { composeNativeBindings } from './host/native-composition.ts';
import { createOriginPolicy } from './host/origin-policy.ts';
configurations.coffee.market.country = 'US'; configurations.coffee.features.acquisition = configurations.coffee.quote.acquisition.enabled = false;
/** The runtime's stock read fails with a real SQL error while this is set. */
let stockReadFails = false;
const send = pg.Client.prototype.query;
pg.Client.prototype.query = function (statement, values, ...rest) {
  return stockReadFails && String(statement?.text ?? statement).includes('SELECT public.inventory_new_purchase_stock_read(')
    ? send.call(this, 'SELECT 1/0', undefined, ...rest) : send.call(this, statement, values, ...rest);
};
const owner = new pg.Pool({ connectionString: fixture.ownerUrl });
const server = createServer().listen(0, '127.0.0.1');
await once(server, 'listening');
const port = server.address().port, base = 'http://127.0.0.1:' + port;
argv.push('--port', String(port));
const { createApplication } = await import('./host/server.ts');
let bindings;
async function mount(config) {
  server.removeAllListeners('request');
  await bindings?.close();
  bindings = await composeNativeBindings(fixture.runtimeUrl, createOriginPolicy(config, port), config, { current: 'fixture-only-acceptance-key-00000000000000' });
  server.on('request', createApplication(bindings, config, port).listeners('request')[0]);
  return config;
}
async function act(operation, payload, key = randomUUID()) {
  return (await fetch(base + '/api/actions/' + operation, { method: 'POST', headers: { Origin: base, 'Content-Type': 'application/json',
    'X-Starter-Request': '1', 'Idempotency-Key': key }, body: JSON.stringify(payload) })).json();
}
const buyer = (config, sku, quantity, over = {}, mode = 'one_time') => ({ configuration: config.id, locale: 'en', country: config.market.country,
  ...(config.market.country === 'US' ? { subdivisionCode: 'NY' } : {}), termsAccepted: true, termsRevision: config.legal.revision,
  email: 'buyer-' + randomUUID() + '@example.test', firstName: 'Example', lastName: 'Buyer', phone: '00000', line1: '1 Example Lane', city: 'Example', postalCode: '00000',
  acquisitionCapability: 'subscription-acquisition.v1',
  cart: { schemaVersion: 1, configuration: config.id, mode, cadenceDays: mode === 'subscription' ? config.offer.defaultCadenceDays : null, lines: [{ sku, quantity }] }, ...over });
const review = input => act('offer.validate', input);
const place = (input, view, key) => act('checkout.create', { ...input, ...view.renewalNotice, quoteAcceptance: view.quoteAcceptance, expectedTotal: view.expectedTotal }, key);
const orders = async email => (await owner.query('SELECT o.status,o.total_amount_minor::int AS total FROM public.commerce_orders o JOIN public.clients c ON c.id=o.client_id WHERE c.email=$1', [email])).rows;
const stock = answer => answer.ok ? answer.value.stock ?? null : undefined;
const short = answer => answer.ok ? { ok: true, totalMinor: answer.value.totalMinor ?? answer.value.total?.amountMinor } : answer;
async function record(config, code, quantity) {
  const at = new Date().toISOString(), { providerRef, staleAfter } = config.purchase.stock;
  await createPostgresFulfillmentStockSyncPort(owner, { sourceKey: 'starter-demo:' + config.id, readLocalInventoryStock: async () => [] })
    .recordProviderStockCurrent({ requestKey: 'feed-' + randomUUID(), snapshot: { providerRef, collectedAt: at, sourceRevision: null, revisionSource: 'collection', quantityKind: 'snapshot',
      skuRef: code, totalQuantity: quantity, forSaleQuantity: quantity, reservedOrUnavailableQuantity: 0, syncRunId: 'feed' }, inventoryClass: 'sellable', lastSyncedAt: at, staleAfter });
}
/** Leaves this many units for a new buyer. Units that earlier orders hold come on top. */
async function count(config, code, quantity) {
  await record(config, code, quantity);
  const row = (await createPostgresStockAvailability(owner, { sourceKey: 'starter-demo:' + config.id, now: () => new Date().toISOString() }).readInstalled([code])).get(code);
  if (row.availableForNewPurchases < quantity) await record(config, code, quantity + row.activeHolds + row.renewalDemand);
}
/** The buyer reviews and orders. A buyer who reviewed earlier still sends the create when the review refuses. */
async function attempt(input, earlier) {
  const reviewed = await review(input);
  const view = reviewed.ok ? reviewed.value : earlier;
  const created = view ? await place(input, view) : null;
  return { quote: short(reviewed), stock: stock(reviewed), create: created && short(created), orders: await orders(input.email) };
}
const line = (lineKey, mode, sku, quantity) => ({ lineKey, mode, sku, quantity });
const seen = {};
try {
`;

const answers = String.raw`
  let config = await mount(structuredClone(configurations.supplements));
  const sku = 'ASTER-NOON-60';
  seen.stock = {}; seen.postal = {};
  const enough = buyer(config, sku, 2, { email: 'terms@example.test' }), before = await review(enough);
  seen.stock.enough = { stock: stock(before), create: short(await place(buyer(config, sku, 1), (await review(buyer(config, sku, 1))).value)) };
  await count(config, sku, 0);
  seen.stock.soldOut = await attempt(buyer(config, sku, 1));
  seen.stock.soldOutSubscription = await attempt(buyer(config, sku, 1, {}, 'subscription'));
  await count(config, sku, 1);
  seen.stock.twoOfOne = await attempt(buyer(config, sku, 2));
  // The same request as before the shortage: only the stock fact may differ.
  const terms = value => { const { stock: _, observedAt: _o, validUntil: _v, quoteAcceptance, quoteView, quote, renewalNotice: _r, ...rest } = value; return { rest, signed: typeof quoteAcceptance, total: quote.quote.totalGross }; };
  const after = await review(enough);
  seen.stock.sameTerms = JSON.stringify(terms(before.value)) === JSON.stringify(terms(after.value));
  // The buyer corrects the quantity under the same key.
  const wanted = buyer(config, sku, 2), corrected = { ...wanted, cart: { ...wanted.cart, lines: [{ sku, quantity: 1 }] } }, key = randomUUID();
  const refused = await place(wanted, (await review(wanted)).value, key);
  const view = (await review(corrected)).value, first = await place(corrected, view, key);
  // The buyer of the last unit has an unpaid order. The same request again must find it.
  const again = await place(corrected, view, key), quoteAgain = await review(corrected);
  seen.stock.lastUnit = { refused: short(refused), first: short(first), again: short(again), same: first.value?.orderRef === again.value?.orderRef,
    quoteAgain: short(quoteAgain), orders: await orders(corrected.email) };
  await count(config, sku, 1000);
  stockReadFails = true;
  seen.stock.unreadable = await attempt(buyer(config, sku, 1));
  stockReadFails = false;

  // The operator stops new subscriptions of the product.
  const db = await owner.connect();
  await db.query('SET session_replication_role=replica');
  await db.query('UPDATE public.catalog_skus SET sellable_in_subscription=false WHERE sku=$1', [sku]);
  seen.stock.notSold = { recurring: await attempt(buyer(config, sku, 1, {}, 'subscription')), once: await attempt(buyer(config, sku, 1)) };
  await db.query('UPDATE public.catalog_skus SET sellable_in_subscription=true WHERE sku=$1', [sku]);
  db.release(true);

  // A box with a loose unit of the same product.
  const boxed = structuredClone(configurations.supplements);
  boxed.offer.purchaseSelectionVersion = 2;
  boxed.offer.bundleOffers = [{ code: 'PAIR', title: { en: 'Pair', pl: 'Para' }, contents: [{ sku, quantity: 2 }], permittedPurchaseModes: ['one_time'] }];
  // A box needs explicit prices of its products. The demonstration list derives them.
  const id = randomUUID(), list = randomUUID();
  await owner.query("UPDATE public.price_lists SET status='archived' WHERE region_code='ZZ'");
  await owner.query("INSERT INTO public.price_lists(id,name,region_code,currency,valid_from) VALUES($1,'Pairs','ZZ','XTS',date_trunc('second',now())-interval '1 second')", [list]);
  await owner.query("INSERT INTO public.price_entries(price_list_id,variant_id,mode,unit_price_minor,valid_from) SELECT $1,s.id,m,3900,l.valid_from FROM public.catalog_skus s, public.price_lists l, unnest(ARRAY['one_time','subscription']) m WHERE l.id=$1 AND s.sku LIKE 'ASTER-%'", [list]);
  await owner.query("INSERT INTO public.catalog_bundles(id,code,title,status) VALUES($1,'PAIR','Pair','active')", [id]);
  await owner.query('INSERT INTO public.catalog_bundle_components(bundle_id,catalog_sku_id,quantity) SELECT $1,id,2 FROM public.catalog_skus WHERE sku=$2', [id, sku]);
  await owner.query("INSERT INTO public.catalog_bundle_prices(bundle_id,price_list_id,mode,target_price_minor,valid_from) SELECT $1,id,'any',7799,valid_from FROM public.price_lists WHERE region_code='ZZ' AND status='active'", [id]);
  config = await mount(boxed);
  const selection = (lines, subscription) => ({ cart: { schemaVersion: 2, configuration: config.id, lines, ...(subscription ? { subscription } : {}) } });
  const box = selection([{ lineKey: 'box', mode: 'one_time', quantity: 1, bundle: { code: 'PAIR' } }, line('loose', 'one_time', sku, 1)]);
  await count(config, sku, 2);
  seen.stock.boxShort = await attempt(buyer(config, sku, 1, box));
  await count(config, sku, 3);
  seen.stock.boxEnough = await attempt(buyer(config, sku, 1, box));

  // An address outside the United States keeps its own format.
  seen.postal.elsewhere = await attempt(buyer(config, 'ASTER-DAWN-60', 1, { postalCode: '00-001' }));
  const coffee = structuredClone(configurations.coffee); coffee.offer.purchaseSelectionVersion = 2;
  config = await mount(coffee);
  // One product on two lines: a subscription and one more for today.
  const twice = selection([line('monthly', 'subscription', 'PEBBLE-DARK-250', 1), line('today', 'one_time', 'PEBBLE-DARK-250', 1)],
    { offerVersion: 'classic', cadenceDays: config.offer.defaultCadenceDays });
  await count(config, 'PEBBLE-DARK-250', 1);
  seen.stock.twoLines = await attempt(buyer(config, '', 1, { ...twice, postalCode: '10001' }));
  await count(config, 'PEBBLE-DARK-250', 1000);
  seen.stock.twoLinesEnough = await attempt(buyer(config, '', 1, { ...twice, postalCode: '10001' }));
  const usable = (await review(buyer(config, 'PEBBLE-DARK-250', 1, { postalCode: '10001' }))).value;
  for (const postalCode of ['ABC', '1000', '10001', '10001-1234', '100011234', '10001 1234'])
    seen.postal[postalCode] = await attempt(buyer(config, 'PEBBLE-DARK-250', 1, { postalCode }), usable);
  const unfinished = buyer(config, 'PEBBLE-DARK-250', 1); delete unfinished.postalCode;
  seen.postal.estimate = short(await review(unfinished));
  // The smallest budget. The host reads this mark for the budget of a tax-exclusive market; the price stays the same.
  config.purchase.attemptLimits.maxPerRequester = 1;
  config = await mount(config);
  config.purchase.taxExclusive = {};
  const complete = buyer(config, 'PEBBLE-DARK-250', 1, { postalCode: '10001' });
  let answer; seen.limit = { admitted: 0 };
  while ((answer = await review(complete)).ok) seen.limit.admitted++;
  seen.limit.answer = answer; seen.limit.estimate = short(await review(unfinished));
`;

const browse = String.raw`
  const { chromium } = await import('playwright-core');
  const browser = await chromium.launch();
  const context = await browser.newContext(), tab = await context.newPage();
  let calls = 0;
  tab.on('request', request => { if (request.url().endsWith('/api/actions/offer.validate')) calls++; });
  const main = async () => (await tab.locator('main').innerText()).replace(/\s+/gu, ' ');
  const settle = async () => { await tab.waitForLoadState('networkidle'); await tab.waitForTimeout(700);
    await tab.waitForFunction(() => !document.querySelector('main').innerText.includes('Loading…')); };
  const details = () => Object.entries({ firstName: 'Example', lastName: 'Buyer', email: 'browser-' + randomUUID() + '@example.test', phone: '00000', line1: '1 Example Lane', city: 'Example', postalCode: '00000' });
`;

const pages = browse + String.raw`
  try {
    const config = await mount(structuredClone(configurations.supplements)), sku = 'ASTER-DUSK-30';
    const submit = tab.locator('form.action-form button[type="submit"]').first();
    const cart = async quantity => { await tab.goto(base + '/cart?mode=one_time&line=' + sku + ':' + quantity); await settle(); return main(); };
    const checkout = async () => {
      await tab.goto(base + '/checkout'); await settle();
      for (const [name, value] of details()) await tab.locator('[name="' + name + '"]').fill(value);
      await tab.locator('[name="termsAccepted"]').check({ timeout: 5000 }).catch(() => {}); await settle();
      return main();
    };
    await count(config, sku, 1);
    seen.cartShort = await cart(2);
    seen.checkoutShort = await checkout();
    seen.placeDisabled = await submit.isDisabled();
    await submit.click(); await settle();
    seen.afterRefusal = await main();
    await tab.evaluate(() => { sessionStorage.clear(); localStorage.clear(); });
    await count(config, sku, 0);
    seen.cartSoldOut = await cart(1);
    seen.checkoutSoldOut = await checkout();
    // A new visitor buys the last unit and loses the answer. The page must not call it sold out.
    await tab.evaluate(() => { sessionStorage.clear(); localStorage.clear(); });
    await count(config, sku, 1);
    await cart(1); await checkout();
    await tab.route('**/api/actions/checkout.create', async route => { await route.fetch(); await route.abort(); }, { times: 1 });
    await submit.click(); await settle();
    seen.lostAnswer = await main();
    await submit.click({ timeout: 5000 }).catch(error => { seen.lostSubmit = String(error).slice(0, 200); }); await settle();
    seen.placedAgain = await main();
    // The unpaid order holds the last unit. A new visitor's cart says so, this buyer's cart does not.
    seen.cartOfHolder = await cart(1);
    await tab.evaluate(() => { sessionStorage.clear(); });
    seen.cartOfOthers = await cart(1);
  } catch (error) { seen.error = String(error); } finally { await browser.close(); }
`;

const visit = browse + String.raw`
  try {
    await mount(structuredClone(configurations.supplements));
    await tab.goto(base + '/cart?mode=one_time&line=ASTER-DAWN-60:1'); await settle();
    await tab.goto(base + '/checkout'); await settle();
    seen.opened = calls > 0; calls = 0;
    for (const [name, value] of details()) { const field = tab.locator('[name="' + name + '"]'); await field.fill(value); await field.blur(); await settle(); }
    seen.whileFilling = calls;
    seen.text = await main();
  } catch (error) { seen.error = String(error); } finally { await browser.close(); }
`;

/** The review keeps its price and states the shortage. The create refuses before an order exists. */
function short(state: { quote: unknown; stock: unknown; create: unknown; orders: unknown[] }, wanted: number, available: number, sku = 'ASTER-NOON-60') {
  expect.soft(state.quote, 'quote').toMatchObject({ ok: true });
  expect.soft(state.stock, 'stock fact').toEqual([{ sku, wanted, available }]);
  expect.soft(state.create, 'create').toMatchObject({ ok: false, code: 'quantity_invalid', fix: expect.stringMatching(available ? /^Lower the quantity/u : /^Remove each/u),
    issues: [{ path: 'cart.lines.0.quantity', code: 'insufficient_stock', subject: sku, message: expect.any(String) }] });
  expect.soft(state.orders, 'orders left behind').toEqual([]);
}
it.each([['soldOut', 1, 0], ['soldOutSubscription', 1, 0], ['twoOfOne', 2, 1]] as const)(
  'a product that is short keeps its price, and the checkout refuses before an order exists: %s', (state, wanted, available) => { short(seen.stock[state], wanted, available); });
it('a product on two lines is short by the sum of both', () => { short(seen.stock.twoLines, 2, 1, 'PEBBLE-DARK-250');
  expect.soft(seen.stock.twoLinesEnough).toMatchObject({ quote: { ok: true }, stock: null, create: { ok: true } });
});
it('a product that the operator stopped selling as a subscription is named, and is still sold once', () => {
  expect(seen.stock.notSold).toMatchObject({ once: { quote: { ok: true }, create: { ok: true } }, recurring: { create: null, orders: [],
    quote: { ok: false, code: 'purchase_mode_unavailable', issues: [{ path: 'cart.lines.0', code: 'product_not_sold', subject: 'ASTER-NOON-60' }] } } });
});
it('a cart with a box is refused at the review when the box and a loose unit are short together', () => {
  expect(seen.stock.boxShort).toMatchObject({ quote: { ok: false, code: 'purchase_mode_unavailable' }, create: null, orders: [] });
  expect(seen.stock.boxEnough).toMatchObject({ quote: { ok: true }, stock: null, create: { ok: true } });
});
it('a product with enough stock states no count and still sells', () => {
  expect(seen.stock.enough).toMatchObject({ stock: null, create: { ok: true } });
});
it('a shortage changes nothing else in the review', () => { expect(seen.stock.sameTerms).toBe(true); });
it('a corrected quantity buys under the refused key, and its repeat finds the same order', () => {
  expect(seen.stock.lastUnit).toMatchObject({ refused: { ok: false, code: 'quantity_invalid' }, first: { ok: true }, again: { ok: true }, same: true,
    quoteAgain: { ok: true }, orders: [{ status: 'pending_payment' }] });
});
it('a failed stock read neither states a shortage nor stops a purchase', () => {
  expect(seen.stock.unreadable).toMatchObject({ quote: { ok: true }, stock: null, create: { ok: true }, orders: [{ status: 'pending_payment' }] });
});
it.each(['ABC', '1000'])('a US address with an impossible postal code is refused and leaves no order: %s', code => {
  const refusal = { ok: false, code: 'starter_input_invalid', fix: expect.any(String), issues: [{ path: 'postalCode', message: expect.any(String) }] };
  expect.soft(seen.postal[code].quote, 'quote').toMatchObject(refusal);
  expect.soft(seen.postal[code].create, 'create').toMatchObject(refusal);
  expect.soft(seen.postal[code].orders, 'orders left behind').toEqual([]);
});
it.each(['10001', '10001-1234', '100011234', '10001 1234', 'elsewhere'])('a usable postal code still buys: %s', code => {
  expect(seen.postal[code]).toMatchObject({ quote: { ok: true }, create: { ok: true }, orders: [{ status: 'pending_payment' }] });
});
it('an estimate without an address still answers', () => { expect(seen.postal.estimate).toMatchObject({ ok: true }); });
it('the price limit of quotes with an address keeps its size and says when to try again, and an estimate still answers', () => {
  expect(seen.limit).toMatchObject({ admitted: 60, estimate: { ok: true }, answer: { ok: false, code: 'starter_attempt_limited', fix: expect.stringMatching(/\d+ min/u) } });
});
it('both browser visits ran', () => { expect([seen.page.error, seen.builtIn.error]).toEqual([undefined, undefined]); });
it('the cart and the checkout say how many are left, and the order stays possible to send', () => {
  expect.soft(seen.page.cartShort).toContain('Only 1 left. Lower the quantity to 1 or remove the product.');
  expect.soft(seen.page.checkoutShort).toContain('Only 1 left. Lower the quantity to 1 or remove the product.');
  expect.soft(seen.page.placeDisabled).toBe(false);
  expect.soft(seen.page.afterRefusal).toContain('Only 1 left. Lower the quantity to 1 or remove the product.');
});
it('the cart and the checkout say that a product is out of stock', () => {
  expect.soft(seen.page.cartSoldOut).toContain('Out of stock. Remove the product.');
  expect.soft(seen.page.checkoutSoldOut).toContain('Out of stock. Remove the product.');
});
it('a buyer whose own order holds the last unit is not told that it is out of stock', () => {
  expect(seen.page.lostAnswer).not.toContain('Out of stock');
  expect(seen.page.placedAgain).toContain('Complete payment');
  expect.soft(seen.page.cartOfHolder).toContain('Selected items');
  expect.soft(seen.page.cartOfHolder).not.toContain('Out of stock');
  expect.soft(seen.page.cartOfOthers).toContain('Out of stock. Remove the product.');
});
it('the built-in checkout asks for a price once while the buyer fills the form', () => {
  expect(seen.builtIn).toMatchObject({ opened: true, whileFilling: 1 });
});
