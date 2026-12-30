/** What a buyer learns before an order exists: that a product is short, and that a US postal code is impossible.
 * The store is a real copy with its own built client. Its real host answers over HTTP on real PostgreSQL. */
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createNetServer } from 'node:net';
import { join, resolve } from 'node:path';
import { env as processEnv } from 'node:process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { Pool } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createPostgresFulfillmentStockSyncPort } from '@openlup/platform/fulfillment';
import { createPlatformPostgresMigrationRunner, qualifiedPostgresStartupOptions } from '@openlup/platform/migrations';
import { dispatchAction, prepareActionSuccess, type ApplicationBindings } from '../../examples/neutral-store/host/bindings.ts';
import { composeNativeBindings } from '../../examples/neutral-store/host/native-composition.ts';
import { createOriginPolicy } from '../../examples/neutral-store/host/origin-policy.ts';
import { createApplication } from '../../examples/neutral-store/host/server.ts';
import { createPostgresSessionStore } from '../../examples/neutral-store/host/sessions.ts';
import type { StoreOperation } from '../../examples/neutral-store/host/store-operations.ts';
import { applyDemoSeed, demonstrationMarker } from '../../examples/neutral-store/installation/install.ts';
import { operatorRosterSql } from '../../examples/neutral-store/installation/operator-roster.ts';
import { configurations, selectConfiguration } from '../../examples/neutral-store/owned/store.config.ts';
import { manualFulfillmentPort } from '../../examples/neutral-store/shared/fulfillment-port.ts';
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
  seen = run(await createStarterStore(join(work, 'created')), answers);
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

it('enforces manual-only return stock authority, restocks once with storefront visibility across restart, isolates damaged returns, and propagates requesterKey fail-closed', async () => {
  const storeConfig = structuredClone(selectConfiguration());
  const product = storeConfig.offer.products.find(item => item.permittedPurchaseModes.includes('one_time'))!;
  const sku = product.sku;
  const units = storeConfig.offer.minUnits;
  const sourceKey = `starter-demo:${storeConfig.id}`;
  const runtimeConnUrl = new URL(container!.connectionString);
  runtimeConnUrl.username = 'starter_runtime';
  runtimeConnUrl.password = 'synthetic-conformance';
  const runtimeUrl = runtimeConnUrl.toString();

  await owner.query(
    "INSERT INTO public.fulfillment_ports(port_key,provider_type) VALUES($1,'manual') ON CONFLICT (port_key) DO NOTHING",
    [manualFulfillmentPort],
  );
  await owner.query(operatorRosterSql.replace(":'email'", '$1'), ['operator@example.test']);
  const opToken = (await createPostgresSessionStore(owner, false).issuer('operator').issue({
    principalId, email: 'operator@example.test', role: 'admin',
  })).accessToken;
  const opCtx = (commandKey = randomUUID()) => ({
    config: storeConfig,
    commandKey,
    actor: { operatorRef: principalId, customerRef: null, sessionToken: opToken },
  }) as never;
  const anonCtx = () => ({
    config: storeConfig,
    commandKey: randomUUID(),
    actor: {
      customerRef: null,
      operatorRef: null,
      requesterKey: createHash('sha256').update(randomUUID()).digest('hex'),
      requestOrigin: 'http://127.0.0.1:4319',
    },
  }) as never;
  const readStockRow = async () => (await owner.query<{ qty: number; ceiling: number | null; pending: number; count_key: string }>(
    `SELECT for_sale_quantity::int AS qty, sale_ceiling::int AS ceiling, pending_consumption::int AS pending,
            idempotency_key AS count_key
       FROM public.fulfillment_stock_current WHERE source_key=$1 AND sku=$2`,
    [sourceKey, sku],
  )).rows[0]!;
  const composeManual = (extra?: Parameters<typeof composeNativeBindings>[5]) => composeNativeBindings(
    runtimeUrl,
    createOriginPolicy(storeConfig, 4319),
    storeConfig,
    undefined,
    undefined,
    extra,
  );

  // Release any leftover holds from earlier buyer-entry cases so this SKU starts with exact clean stock = units.
  await owner.query(
    "UPDATE public.fulfillment_inventory_reservations SET status='released', terminal_reason='test_cleanup', updated_at=now() WHERE source_key=$1 AND status IN ('held','committed')",
    [sourceKey],
  );

  const deliverAndReceive = async (active: ApplicationBindings, condition: 'intact' | 'damaged') => {
    const locale = storeConfig.market.defaultLocale;
    const checkoutInput = {
      locale,
      email: `return-buyer-${randomUUID()}@example.test`,
      configuration: storeConfig.id,
      country: storeConfig.market.country,
      ...(storeConfig.market.country === 'US' ? { subdivisionCode: 'NY' } : {}),
      termsAccepted: true,
      termsRevision: storeConfig.legal.revision,
      firstName: 'Example',
      lastName: 'Buyer',
      phone: '555010100',
      line1: '100 Market Street',
      city: storeConfig.market.country === 'US' ? 'New York' : 'Warsaw',
      postalCode: storeConfig.market.country === 'US' ? '10001' : '00-001',
      acquisitionCapability: 'subscription-acquisition.v1',
      cart: { schemaVersion: 1, configuration: storeConfig.id, mode: 'one_time' as const, cadenceDays: null, lines: [{ sku, quantity: units }] },
    };
    const quote = await dispatchAction(active, 'offer.validate', checkoutInput, anonCtx());
    expect(quote.ok, JSON.stringify(quote)).toBe(true);
    const qv = (quote as { ok: true; value: { expectedTotal: unknown; quoteAcceptance?: string } }).value;
    const created = await dispatchAction(active, 'checkout.create', {
      ...checkoutInput, expectedTotal: qv.expectedTotal, ...(qv.quoteAcceptance ? { quoteAcceptance: qv.quoteAcceptance } : {}),
    }, anonCtx());
    expect(created.ok, JSON.stringify(created)).toBe(true);
    const cv = (created as { ok: true; value: { orderRef: string; token: string } }).value;
    expect((await dispatchAction(active, 'payment.simulate', { orderRef: cv.orderRef, token: cv.token, outcome: 'captured' }, anonCtx())).ok).toBe(true);

    const prepared = await dispatchAction(active, 'operator.prepareShipment', { orderRef: cv.orderRef, confirmed: true, locale }, opCtx());
    expect(prepared.ok, JSON.stringify(prepared)).toBe(true);
    const shipmentRef = (prepared as { ok: true; value: { fulfillmentOrderId: string } }).value.fulfillmentOrderId;
    expect((await dispatchAction(active, 'operator.label', {
      shipmentRef, confirmed: true, locale, providerKind: 'manual_carrier', providerTrackingId: `TRK-${randomUUID().slice(0, 8)}`,
    }, opCtx())).ok).toBe(true);
    expect((await dispatchAction(active, 'operator.handoff', { shipmentRef, confirmed: true, locale }, opCtx())).ok).toBe(true);
    expect((await dispatchAction(active, 'operator.delivery', { shipmentRef, confirmed: true, locale, status: 'delivered' }, opCtx())).ok).toBe(true);

    const { rows: [row] } = await owner.query<{ client_id: string; principal_id: string | null; item_id: string }>(
      `SELECT o.client_id, c.principal_id, i.id AS item_id
         FROM public.commerce_orders o
         JOIN public.clients c ON c.id=o.client_id
         JOIN public.commerce_order_items i ON i.order_id=o.id
        WHERE o.id=$1 ORDER BY i.line_ordinal LIMIT 1`,
      [cv.orderRef],
    );
    const buyerPrincipal = row!.principal_id ?? randomUUID();
    if (!row!.principal_id) await owner.query('UPDATE public.clients SET principal_id=$2 WHERE id=$1', [row!.client_id, buyerPrincipal]);
    const requested = await dispatchAction(active, 'return.request', {
      orderRef: cv.orderRef, reasonCode: storeConfig.returns.reasons[0]!.code,
      lines: [{ orderItemId: row!.item_id, quantity: units }], locale,
    }, { config: storeConfig, commandKey: randomUUID(), actor: { customerRef: row!.client_id, principalRef: buyerPrincipal, operatorRef: null } } as never);
    expect(requested.ok, JSON.stringify(requested)).toBe(true);
    const returnRequestId = (requested as { ok: true; value: { returnRequestId: string } }).value.returnRequestId;
    expect((await dispatchAction(active, 'operator.returnApprove', { returnRef: returnRequestId, refundMode: 'full', locale }, opCtx())).ok).toBe(true);
    expect((await dispatchAction(active, 'operator.returnRecordReceipt', {
      returnRef: returnRequestId, receivedCondition: condition, lines: [{ orderItemId: row!.item_id, quantity: units }], locale,
    }, opCtx())).ok).toBe(true);
    return { orderId: cv.orderRef, clientId: row!.client_id, buyerPrincipal, returnRequestId, orderItemId: row!.item_id };
  };

  let bindings = await composeManual();
  try {
    // Establish exact starting stock = units via operator.stockCount so a single purchase exhausts stock to 0.
    const initialList = await dispatchAction(bindings, 'operator.catalogStockList', { includeSku: sku }, opCtx());
    expect(initialList.ok, JSON.stringify(initialList)).toBe(true);
    const initialBasis = (initialList as { ok: true; value: { items: Array<{ sku: string; basis?: { countKey: string | null; movementId: string | null } }> } })
      .value.items.find(item => item.sku === sku)?.basis;
    expect(await dispatchAction(bindings, 'operator.stockCount', {
      sku, quantity: units, ...(initialBasis ? { basis: initialBasis } : {}),
    }, opCtx())).toMatchObject({ ok: true });

    // 1. Purchase exhausts stock to 0, deliver, and receive an intact return.
    const intact = await deliverAndReceive(bindings, 'intact');
    expect((await runtime.query('SELECT public.commerce_return_contents($1) AS contents', [intact.returnRequestId])).rows[0]?.contents)
      .toMatchObject({ receivedCondition: 'intact', receivedAt: expect.any(String) });
    expect((await dispatchAction(bindings, 'operator.workspaceMetadata', {}, opCtx())))
      .toMatchObject({ ok: true, value: { capabilities: { returnDecideStock: true } } });
    const returnsListInput = { page: 1, pageSize: 10 };
    const returnsList = await dispatchAction(bindings, 'operator.returnsList', returnsListInput, opCtx());
    expect(returnsList.ok, JSON.stringify(returnsList)).toBe(true);
    if (returnsList.ok) {
      expect(prepareActionSuccess('operator.returnsList', returnsList, returnsListInput).ok).toBe(true);
      const listed = (returnsList.value as { returns: Array<Record<string, unknown>> }).returns
        .find(item => item.returnRequestId === intact.returnRequestId);
      expect(listed).toBeDefined();
      expect('receivedCondition' in listed!).toBe(false);
    }
    const accountOrdersInput = { orderRef: intact.orderId, includeItems: true };
    const buyerOrders = await dispatchAction(bindings, 'account.orders', accountOrdersInput, {
      config: storeConfig, commandKey: randomUUID(),
      actor: { customerRef: intact.clientId, principalRef: intact.buyerPrincipal, operatorRef: null },
    } as never);
    expect(buyerOrders.ok, JSON.stringify(buyerOrders)).toBe(true);
    if (buyerOrders.ok) {
      expect(prepareActionSuccess('account.orders', buyerOrders, accountOrdersInput).ok).toBe(true);
      const buyerReturn = (buyerOrders.value as { order: { returns: Array<Record<string, unknown>> } }).order.returns
        .find(item => item.returnRequestId === intact.returnRequestId);
      expect(buyerReturn).toBeDefined();
      expect('receivedCondition' in buyerReturn!).toBe(false);
    }
    expect(await bindings.readAvailability!(storeConfig, sku)).toBe(0);
    const offersExhausted = await bindings.resolvePublishedOffers!(storeConfig, products => products.find(p => p.sku === sku));
    expect(offersExhausted.ok).toBe(true);
    if (offersExhausted.ok) expect(offersExhausted.offers.get(sku)?.published?.one_time?.inStock).toBe(false);
    const stockBeforeDecision = await readStockRow();
    expect(stockBeforeDecision.ceiling).toBe(0);

    // 2. Reuse the same received intact return to prove absent / unmarked / provider-owned seams refuse with zero mutation.
    const starterRoot = fileURLToPath(new URL('../../examples/neutral-store/', import.meta.url));
    const scratchRoot = join(starterRoot, '.context');
    mkdirSync(scratchRoot, { recursive: true });
    const tempRoot = mkdtempSync(join(scratchRoot, 'return-stock-authority-'));
    try {
      for (const dir of ['host', 'shared', 'owned', 'installation']) {
        cpSync(join(starterRoot, dir), join(tempRoot, dir), { recursive: true });
      }
      const adapterPath = join(tempRoot, 'owned/fulfillment-adapter.ts');
      const runWithSeam = () => {
        const program = `
          import { composeNativeBindings } from './host/native-composition.ts';
          import { createOriginPolicy } from './host/origin-policy.ts';
          const config = ${JSON.stringify(storeConfig)};
          const bindings = await composeNativeBindings(${JSON.stringify(runtimeUrl)}, createOriginPolicy(config, 4319), config);
          try {
            const ctx = { config, commandKey: ${JSON.stringify(randomUUID())}, actor: { operatorRef: ${JSON.stringify(principalId)}, customerRef: null, sessionToken: ${JSON.stringify(opToken)} } };
            const meta = await bindings.actions['operator.workspaceMetadata']({}, ctx);
            const result = await bindings.actions['operator.returnDecideStock']({ returnRef: ${JSON.stringify(intact.returnRequestId)}, orderItemId: ${JSON.stringify(intact.orderItemId)}, disposition: 'restock' }, ctx);
            console.log(JSON.stringify({ meta, result }));
          } finally { await bindings.close(); }
        `;
        const run = spawnSync(process.execPath, ['--experimental-strip-types', '--input-type=module', '--eval', program], { cwd: tempRoot, encoding: 'utf8' });
        expect(run.status, run.stderr).toBe(0);
        return JSON.parse(run.stdout.trim()) as { meta: { ok: true; value: { capabilities: { returnDecideStock: boolean } } }; result: Record<string, unknown> };
      };
      for (const [expectedReason, mutate] of [
        ['fulfillment_adapter_unavailable', () => rmSync(adapterPath)],
        ['stock_owner_unmarked', () => writeFileSync(adapterPath, `export function createOwnedFulfillmentRegistry() { return { mode: 'sandbox', registry: null }; }\n`)],
        ['provider_owned_stock', () => writeFileSync(adapterPath, `export function createOwnedFulfillmentRegistry() { return { mode: 'sandbox', registry: null, stockAuthority: 'provider' }; }\n`)],
      ] as const) {
        mutate();
        const outcome = runWithSeam();
        expect(outcome.meta.value.capabilities.returnDecideStock).toBe(false);
        expect(outcome.result).toMatchObject({
          ok: false, code: 'return_stock_owner_required', reason: expectedReason, path: 'owned/fulfillment-adapter.ts',
          fix: expect.any(String), message: expect.stringMatching(/Observed:[\s\S]*Cause:[\s\S]*Fix:[\s\S]*Recheck:/u),
        });
        expect(await readStockRow()).toEqual(stockBeforeDecision);
      }
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }

    // 3. Under declared manual stock ownership, restock once, replay idempotently, and refuse conflicting disposition.
    const decideInput = { returnRef: intact.returnRequestId, orderItemId: intact.orderItemId, disposition: 'restock' as const };
    const firstKey = randomUUID();
    expect(await dispatchAction(bindings, 'operator.returnDecideStock', decideInput, opCtx(firstKey))).toEqual({
      ok: true, replayed: false, value: { returnRequestId: intact.returnRequestId, orderItemId: intact.orderItemId, quantity: units, disposition: 'restock' },
    });
    expect(await dispatchAction(bindings, 'operator.returnDecideStock', decideInput, opCtx(firstKey))).toEqual({
      ok: true, replayed: true, value: { returnRequestId: intact.returnRequestId, orderItemId: intact.orderItemId, quantity: units, disposition: 'restock' },
    });
    expect(await dispatchAction(bindings, 'operator.returnDecideStock', {
      returnRef: intact.returnRequestId.toUpperCase(), orderItemId: intact.orderItemId.toUpperCase(), disposition: 'restock',
    }, opCtx())).toEqual({
      ok: true, replayed: true, value: { returnRequestId: intact.returnRequestId, orderItemId: intact.orderItemId, quantity: units, disposition: 'restock' },
    });
    expect(await dispatchAction(bindings, 'operator.returnDecideStock', { ...decideInput, disposition: 'write_off' }, opCtx()))
      .toEqual({ ok: false, code: 'return_stock_conflict' });

    // 4. Restored quantity is immediately visible on operator catalog stock, return inspect, and storefront published offers.
    expect(await readStockRow()).toMatchObject({ qty: units, ceiling: units, pending: 0 });
    expect(await bindings.readAvailability!(storeConfig, sku)).toBe(units);
    const catalogStock = await dispatchAction(bindings, 'operator.catalogStockList', { includeSku: sku }, opCtx());
    expect(catalogStock.ok).toBe(true);
    expect((catalogStock as { ok: true; value: { items: Array<{ sku: string; availableQuantity: number | null }> } })
      .value.items.find(item => item.sku === sku)?.availableQuantity).toBe(units);
    const inspectInput = { returnRef: intact.returnRequestId, includeReceiptAndHandoff: true };
    const inspected = await dispatchAction(bindings, 'operator.returnInspect', inspectInput, opCtx());
    expect(inspected).toMatchObject({ ok: true, value: { review: { receivedCondition: 'intact', positions: [{ orderItemId: intact.orderItemId, stock: { disposition: 'restock', movement: 'confirmed' } }] } } });
    if (inspected.ok) {
      expect(prepareActionSuccess('operator.returnInspect', inspected, inspectInput).ok).toBe(true);
      expect('receivedCondition' in (inspected.value as Record<string, unknown>)).toBe(false);
    }
    const offersRestored = await bindings.resolvePublishedOffers!(storeConfig, products => products.find(p => p.sku === sku));
    expect(offersRestored.ok).toBe(true);
    if (offersRestored.ok) expect(offersRestored.offers.get(sku)?.published?.one_time?.inStock).toBe(true);

    // 5. Simulate restart + DB-backed local host mount requesterKey propagation & fail-closed validation.
    const keyA = 'a'.repeat(64);
    const keyB = 'b'.repeat(64);
    await bindings.close();
    bindings = await composeManual({
      requesterKey(request) {
        const cookie = request.headers.cookie;
        if (cookie === 'pg-a') return keyA;
        if (cookie === 'pg-b') return keyB;
        if (cookie === 'pg-missing') return undefined;
        if (cookie === 'pg-invalid') return 'bad-digest';
        return keyA;
      },
    });
    expect(typeof bindings.requesterKey).toBe('function');
    expect(await dispatchAction(bindings, 'operator.returnDecideStock', decideInput, opCtx())).toEqual({
      ok: true, replayed: true, value: { returnRequestId: intact.returnRequestId, orderItemId: intact.orderItemId, quantity: units, disposition: 'restock' },
    });
    expect(await bindings.readAvailability!(storeConfig, sku)).toBe(units);

    const quoteOp: StoreOperation<{ sku: string }> = {
      name: 'store.localPgQuote', admission: 'public', quotes: true,
      parseInput: input => (typeof input.sku === 'string' ? { sku: input.sku } : undefined),
      handler: ({ sku: target }, _actor, context) => context.quote({
        cart: { schemaVersion: 1, configuration: storeConfig.id, mode: 'one_time', cadenceDays: null, lines: [{ sku: target, quantity: units }] },
      }),
    };
    const server = createApplication(bindings, storeConfig, 0, { dataMode: 'database' }, { storeOperations: [quoteOp] }).listen(0, '127.0.0.1');
    try {
      await once(server, 'listening');
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Expected TCP address');
      const origin = `http://127.0.0.1:${address.port}`;
      const call = async (cookie: string) => {
        const response = await fetch(`${origin}/api/actions/store.localPgQuote`, {
          method: 'POST',
          headers: { origin, 'content-type': 'application/json', 'x-starter-request': '1', 'idempotency-key': `pg-mount-${randomUUID().slice(0, 16)}`, cookie },
          body: JSON.stringify({ sku }),
        });
        return { status: response.status, body: await response.json() as Record<string, unknown> };
      };
      for (let i = 0; i < 10; i++) expect((await call('pg-a')).status).toBe(200);
      expect(await call('pg-a')).toMatchObject({ status: 429, body: { code: 'starter_store_quote_throttled' } });
      expect((await call('pg-b')).status).toBe(200);
      expect((await call('pg-missing')).body).toEqual({ ok: false, code: 'starter_requester_unavailable' });
      expect(await call('pg-invalid')).toEqual({ status: 503, body: { ok: false, code: 'starter_dependency_unavailable' } });
    } finally {
      await new Promise<void>((resolveClose, rejectClose) => server.close(error => (error ? rejectClose(error) : resolveClose())));
    }

    // 6. Fresh buyer purchases the restocked units, receives delivery, and returns them DAMAGED -> isolated, never restocked.
    const damaged = await deliverAndReceive(bindings, 'damaged');
    expect((await runtime.query('SELECT public.commerce_return_contents($1) AS contents', [damaged.returnRequestId])).rows[0]?.contents)
      .toMatchObject({ receivedCondition: 'damaged', receivedAt: expect.any(String) });
    expect(await bindings.readAvailability!(storeConfig, sku)).toBe(0);
    const stockBeforeDamaged = await readStockRow();
    expect(await dispatchAction(bindings, 'operator.returnDecideStock', {
      returnRef: damaged.returnRequestId, orderItemId: damaged.orderItemId, disposition: 'restock',
    }, opCtx())).toEqual({ ok: false, code: 'return_stock_ineligible' });
    expect(await readStockRow()).toEqual(stockBeforeDamaged);
    expect(await dispatchAction(bindings, 'operator.returnDecideStock', {
      returnRef: damaged.returnRequestId, orderItemId: damaged.orderItemId, disposition: 'quarantine',
    }, opCtx())).toEqual({
      ok: true, replayed: false, value: { returnRequestId: damaged.returnRequestId, orderItemId: damaged.orderItemId, quantity: units, disposition: 'quarantine' },
    });
    expect(await readStockRow()).toEqual(stockBeforeDamaged);
    expect(await bindings.readAvailability!(storeConfig, sku)).toBe(0);
  } finally {
    await bindings.close();
  }
}, 90_000);

it('wires staff invite and revocation through host/server.ts with immediate session invalidation, self-revoke refusal, last-admin lockout and clean shutdown', async () => {
  if (!container || !work) throw new Error('PostgreSQL fixture unavailable');
  const runtimeUrl = new URL(container.connectionString);
  runtimeUrl.username = 'starter_runtime';
  runtimeUrl.password = 'synthetic-conformance';
  const dbUrlFile = join(work, 'runtime-database-url.txt');
  writeFileSync(dbUrlFile, `${runtimeUrl.toString()}\n`, { mode: 0o600 });

  // Reserve a free loopback port (host/server.ts forbids --port 0 when a database URL is mounted).
  const probe = createNetServer();
  probe.listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const address = probe.address();
  if (!address || typeof address === 'string') throw new Error('Expected loopback TCP port');
  const port = address.port;
  await new Promise<void>(resolveClose => probe.close(() => resolveClose()));

  const storeDir = join(work, 'created');
  const captureDir = join(storeDir, '.context', 'captured-messages');
  rmSync(captureDir, { recursive: true, force: true });

  const child = spawn(process.execPath, [
    '--experimental-strip-types',
    'host/server.ts',
    '--configuration', 'supplements',
    '--port', String(port),
    '--database-url-file', dbUrlFile,
  ], {
    cwd: storeDir,
    env: { ...processEnv, OPENLUP_EMAIL_MODE: 'capture' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let stderr = '';
  child.stderr?.setEncoding('utf8');
  child.stderr?.on('data', chunk => { stderr += chunk; });

  const readLatestOtp = (email: string): string => {
    const lines = readFileSync(join(captureDir, 'identity.jsonl'), 'utf8').trim().split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
      const entry = JSON.parse(lines[i]!) as { kind?: string; email?: string; code?: string };
      if (entry.kind === 'operator_otp' && entry.email?.toLowerCase() === email.toLowerCase() && entry.code) {
        return entry.code;
      }
    }
    throw new Error(`No captured OTP found for ${email} in ${captureDir}`);
  };

  try {
    const rl = createInterface({ input: child.stdout! });
    let origin = '';
    for await (const line of rl) {
      const m = /(http:\/\/127\.0\.0\.1:\d+)/u.exec(line);
      if (m) { origin = m[1]!; break; }
    }
    rl.close();
    expect(origin, stderr).toBe(`http://127.0.0.1:${port}`);

    // Verify SSR first-paint theme style on the real host.
    const homeRes = await fetch(`${origin}/`);
    expect(homeRes.status).toBe(200);
    const homeHtml = await homeRes.text();
    const { ink, paper, accent, accentInk, border } = configurations.supplements!.theme;
    expect(homeHtml).toContain(
      `<style data-openlup-theme>:root{--ink:${ink};--paper:${paper};--accent:${accent};--accent-ink:${accentInk};--border:${border}}</style>`,
    );

    const signInOperator = async (email: string): Promise<string> => {
      const reqRes = await fetch(`${origin}/api/auth/operator/otp/request`, {
        method: 'POST',
        headers: { origin, 'content-type': 'application/json', 'x-starter-request': '1' },
        body: JSON.stringify({ email }),
      });
      expect(reqRes.status).toBe(202);
      const code = readLatestOtp(email);
      const verifyRes = await fetch(`${origin}/api/auth/operator/otp/verify`, {
        method: 'POST',
        headers: { origin, 'content-type': 'application/json', 'x-starter-request': '1' },
        body: JSON.stringify({ email, code }),
      });
      expect(verifyRes.status).toBe(200);
      const cookieHeader = verifyRes.headers.get('set-cookie');
      expect(cookieHeader).toBeTruthy();
      return cookieHeader!.split(';', 1)[0]!;
    };

    const callAction = async (operation: string, payload: Record<string, unknown>, cookie?: string) => {
      const res = await fetch(`${origin}/api/actions/${operation}`, {
        method: 'POST',
        headers: {
          origin,
          'content-type': 'application/json',
          'x-starter-request': '1',
          'idempotency-key': `staff-${randomUUID()}`,
          ...(cookie ? { cookie } : {}),
        },
        body: JSON.stringify(payload),
      });
      return { status: res.status, body: await res.json() as Record<string, unknown> };
    };

    // 1. Seeded primary admin signs in and sees adminInvite + adminRemove enabled in workspaceMetadata.
    const adminCookie = await signInOperator('operator@example.test');
    const meta = await callAction('operator.workspaceMetadata', {}, adminCookie);
    expect(meta.status).toBe(200);
    expect(meta.body).toMatchObject({
      ok: true,
      value: {
        operator: { principalId, email: 'operator@example.test', role: 'admin' },
        capabilities: { adminInvite: true, adminRemove: true },
      },
    });

    // 2. Invite a second operator through the real host wiring.
    const invitedEmail = `staff-${randomUUID().slice(0, 8)}@example.test`;
    const invited = await callAction('operator.adminInvite', { email: invitedEmail, role: 'admin' }, adminCookie);
    expect(invited.status).toBe(200);
    expect(invited.body).toMatchObject({
      ok: true,
      value: { email: invitedEmail, role: 'admin', membershipState: 'invited' },
    });
    const invitedPrincipalId = (invited.body.value as { principalId: string }).principalId;

    // 3. Second operator verifies via OTP, activating their invitation and gaining admin access.
    const secondCookie = await signInOperator(invitedEmail);
    const secondMeta = await callAction('operator.workspaceMetadata', {}, secondCookie);
    expect(secondMeta.status).toBe(200);
    expect(secondMeta.body).toMatchObject({
      ok: true,
      value: { operator: { principalId: invitedPrincipalId, email: invitedEmail, role: 'admin' } },
    });

    // 4. Self-revoke is refused.
    const selfRevoke = await callAction('operator.adminRemove', { principalId, reason: 'Self revoke test' }, adminCookie);
    expect(selfRevoke.body).toEqual({ ok: false, code: 'operator_self_revoke_refused' });

    // 5. Primary admin revokes second operator; second operator's active session is immediately invalidated.
    const removed = await callAction('operator.adminRemove', { principalId: invitedPrincipalId, reason: 'Offboarded' }, adminCookie);
    expect(removed.status).toBe(200);
    expect(removed.body).toEqual({
      ok: true,
      value: { principalId: invitedPrincipalId, membershipState: 'revoked', sessionsRevoked: true },
    });
    const afterRevoke = await callAction('operator.workspaceMetadata', {}, secondCookie);
    expect(afterRevoke.body).toEqual({ ok: false, code: 'operator_required' });

    // 6. Last-admin lockout prevents revoking/demoting the sole remaining active admin in PostgreSQL.
    await expect(
      owner.query("UPDATE public.platform_human_memberships SET role = 'distributor' WHERE principal_id = $1", [principalId]),
    ).rejects.toThrow('platform_human_last_admin_lockout');

    // 7. SIGTERM closes server, native bindings, directory, and invitation pools cleanly (exit code 0).
    const exitPromise = once(child, 'exit');
    child.kill('SIGTERM');
    const [exitCode] = await exitPromise;
    expect(exitCode, stderr).toBe(0);
  } finally {
    if (child.exitCode === null) child.kill('SIGKILL');
  }
}, 90_000);
