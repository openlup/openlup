/** What a created store publishes about an offer must agree with the price, the stock and the minimum that it sells by.
 * Each store is a real copy with its own built client. Its host answers over HTTP on real PostgreSQL. */
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPlatformPostgresMigrationRunner, qualifiedPostgresStartupOptions } from '@openlup/platform/migrations';
import { applyChangedStore } from '../../examples/neutral-store/test/fixtures/changed-store.ts';
import { demonstrationMarker } from '../../examples/neutral-store/installation/install.ts';
import { createStarterStore } from '../helpers/createdStarterStore.js';
import { closePostgres, dockerAvailable, postgresSetupTimeoutMs, postgresTeardownTimeoutMs, runPostgresContainer,
  waitForPostgresTcpReady, type PostgresContainer } from '../helpers/postgresContainer.js';

const starter = resolve('examples/neutral-store'), password = 'synthetic-conformance';
const operator = 'aaaaaaaa-0000-4000-8000-000000000001';
interface Offer { mode: 'one_time' | 'subscription'; price: string; availability: string; path: string }
type State = Record<string, { mode: string; price: string; availability?: string }[]>;
interface Page { status: number; state: State; offers: Offer[]; visible: string; soldOut: boolean; products: { sku: string; unitPrice: { amountMinor: number } }[] }
type Quote = { ok: true; unitMinor: number; line?: string } | { ok: false; code: string };
interface Purchase { ok: boolean; code: string | null; orders: { status: string; total: number }[] }
interface OperatorStock { availableQuantity: number | null; stale: boolean; source: string | null;
  allocation: { observed: number | null; held: number; renewalDemand: number; sellable: number | null } }
interface Link { path: string; decision: string; quote: Quote }
interface Price { page: Page; listed: number; oneTime: Quote; subscription: Quote }

let container: PostgresContainer | undefined, admin: Pool, work: string;
const url = (database: string, user = 'postgres') => {
  const value = new URL(container!.connectionString);
  Object.assign(value, { username: user, password, pathname: `/${database}` });
  return value.toString();
};

/** Installs one store in its own database and returns what `scenario` saw. */
async function observe<Seen>(store: string, database: string, scenario: string): Promise<Seen> {
  await admin.query(`CREATE DATABASE ${database} TEMPLATE neutral_store`);
  await admin.query(`COMMENT ON DATABASE ${database} IS '${demonstrationMarker}'`);
  const script = join(store, `${database}.mjs`), probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address() as { port: number };
  await new Promise(done => { probe.close(done); });
  writeFileSync(script, `const fixture = ${JSON.stringify({ ownerUrl: url(database), runtimeUrl: url(database, 'starter_runtime'), installUrl: url(database, 'starter_install'), operator, port })};\n${host}${scenario}
} finally { await close(); }
process.stdout.write('\\n@@' + JSON.stringify(seen));`);
  const output = execFileSync(process.execPath, [script, '--port', String(port)], { cwd: store, stdio: ['ignore', 'pipe', 'inherit'], timeout: 90_000, encoding: 'utf8', maxBuffer: 1 << 26 });
  // The databases of all cases together do not fit on the container's bounded disk.
  await admin.query(`DROP DATABASE ${database}`);
  return JSON.parse(output.slice(output.indexOf('\n@@') + 3)) as Seen;
}

beforeAll(async () => {
  if (!await dockerAvailable()) throw new Error('Published offer proof requires Docker PostgreSQL');
  mkdirSync(join(starter, '.context'), { recursive: true });
  work = realpathSync(mkdtempSync(join(starter, '.context/published-offers-')));
  container = await runPostgresContainer({ name: `starter-offers-${process.pid}`, database: 'neutral_store', password });
  if (!await waitForPostgresTcpReady(container.connectionString)) throw new Error('Published offer PostgreSQL unavailable');
  const template = new Pool({ connectionString: container.connectionString, max: 1 });
  for (const role of ['starter_runtime', 'starter_restore']) await template.query(`CREATE ROLE ${role} LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD '${password}'`);
  const installation = { generation: 'qualified-v2', roleMode: 'installer-managed', bootstrapLogin: 'postgres',
    migrationLogin: 'postgres', runtimeLogin: 'starter_runtime', restoreLogin: 'starter_restore' } as const;
  const migration = new Pool({ connectionString: container.connectionString, options: qualifiedPostgresStartupOptions(installation) });
  await createPlatformPostgresMigrationRunner({ connectionString: container.connectionString }, { installation, poolFactory: () => migration }).apply();
  // The role that `./lifecycle up` installs with. Here another role ran the migration, which admits no other administrator.
  await template.query(`CREATE ROLE starter_install LOGIN INHERIT SUPERUSER NOCREATEROLE NOCREATEDB NOREPLICATION NOBYPASSRLS PASSWORD '${password}'`);
  await template.query("INSERT INTO public.platform_human_principals(principal_id,email) VALUES ($1,'operator@example.test')", [operator]);
  await template.query(`INSERT INTO public.platform_human_memberships(principal_id,role,membership_state,membership_provenance,membership_accepted_at)
    VALUES ($1,'admin','active','legacy',now())`, [operator]);
  await Promise.all([template.end(), migration.end().catch(() => {})]);
  admin = new Pool({ connectionString: url('postgres') });
}, postgresSetupTimeoutMs);
afterAll(async () => {
  await closePostgres(container, [admin].filter(Boolean));
  if (work) rmSync(work, { recursive: true, force: true });
}, postgresTeardownTimeoutMs);

const host = String.raw`
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import pg from 'pg';
import { catalogInternalGtin } from '@openlup/platform/catalog';
import { createPostgresFulfillmentStockSyncPort } from '@openlup/platform/fulfillment';
import { createPostgresPurchaseReservationPort } from '@openlup/platform/inventory';
import { createCatalogPriceSetupHandler, createPostgresCatalogPriceSetupStore } from '@openlup/platform/pricing';
import { createPostgresPromotionSchedule } from '@openlup/platform/promotions';
import { selectConfiguration } from './owned/store.config.ts';
import { composeNativeBindings } from './host/native-composition.ts';
import { createOriginPolicy } from './host/origin-policy.ts';
import { applyDemoSeed } from './installation/install.ts';
import { createPostgresSessionStore } from './host/sessions.ts';
import { decideSelectionEntry, parseSelectionEntry } from './shared/selection-entry.ts';
import { emptyCart } from './shared/offer.ts';
import { range, set } from './shared/policy.ts';
/** Every statement of this process, and the SKUs of each stock read. */
let statements = 0;
const stockReads = [], send = pg.Client.prototype.query;
pg.Client.prototype.query = function (statement, values, ...rest) {
  statements++;
  if (String(statement?.text ?? statement).includes('SELECT public.inventory_new_purchase_stock_read(')) stockReads.push((statement?.values ?? values)[1]);
  return send.call(this, statement, values, ...rest);
};
const owner = new pg.Pool({ connectionString: fixture.ownerUrl }), runtime = new pg.Pool({ connectionString: fixture.runtimeUrl });
const { port } = fixture, base = 'http://127.0.0.1:' + port, seen = {};
const server = createServer().listen(port, '127.0.0.1');
await once(server, 'listening');
/** What the host writes to its log about offers that it could not read. */
const unread = [], warn = console.warn;
console.warn = (...line) => { if (String(line[0]).startsWith('starter_dependency_unavailable: storefront.catalogue')) unread.push(line[0]); warn(...line); };
const { createApplication } = await import('./host/server.ts');
let bindings, config;
async function mount(next) {
  server.removeAllListeners('request');
  await bindings?.close();
  config = next;
  bindings = await composeNativeBindings(fixture.runtimeUrl, createOriginPolicy(config, port), config, { current: 'fixture-only-acceptance-key-00000000000000' });
  server.on('request', createApplication(bindings, config, port).listeners('request')[0]);
}
async function close() {
  await new Promise(done => { server.close(done); server.closeAllConnections(); });
  await bindings?.close(); await owner.end(); await runtime.end();
}
/** A demonstration as its installer leaves it, then its running host. Another setup records no stock: the first checkout does. */
async function install(next, records = true) {
  const db = await owner.connect();
  try {
    await applyDemoSeed(next, { connection: db, installRole: 'postgres', runtimeRole: 'starter_runtime', close: async () => {},
      stock: records ? createPostgresFulfillmentStockSyncPort(runtime, { sourceKey: 'starter-demo:' + next.id, readLocalInventoryStock: async () => [] })
        : { recordProviderStockCurrent: async () => {} } });
    if (next.quote.acquisition.enabled) await db.query('SELECT public.commerce_capture_offer_policy_v2_legacy_baseline()');
  } finally { db.release(); }
  await mount(next);
}
/** The installer as the up command runs it: its own role and connection. The caller can hold it before the COMMIT of its seed. */
async function up(next, beforeCommit = async () => {}) {
  const db = new pg.Client({ connectionString: fixture.installUrl });
  await db.connect();
  try {
    await applyDemoSeed(next, { installRole: 'starter_install', runtimeRole: 'starter_runtime', close: async () => {}, connection: { async query(text, values) {
      const hold = beforeCommit;
      if (text === 'COMMIT') { beforeCommit = async () => {}; await hold(); }
      return db.query(text, values);
    } } });
  } finally { await db.end(); }
}
/** The recorded quantity of each product and the request that wrote it. */
const stockRows = async () => Object.fromEntries((await owner.query('SELECT sku,for_sale_quantity AS units,idempotency_key AS key FROM public.fulfillment_stock_current')).rows
  .map(row => [row.sku, row.units + ' ' + row.key.split(':')[0]]));
/** Waits until PostgreSQL reports that another session holds up this many others. */
async function waiting(count) {
  for (let turn = 0; turn < 100; turn++) {
    if ((await owner.query("SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock'")).rows.length >= count) return true;
    await new Promise(done => setTimeout(done, 50));
  }
  return false;
}
async function act(operation, payload, headers = {}) {
  return (await fetch(base + '/api/actions/' + operation, { method: 'POST', headers: { Origin: base, 'Content-Type': 'application/json',
    'X-Starter-Request': '1', 'Idempotency-Key': randomUUID(), ...headers }, body: JSON.stringify(payload) })).json();
}
let operatorCookie;
async function operatorStock(sku) {
  if (!operatorCookie) {
    const { accessToken } = await createPostgresSessionStore(owner, false).issuer('operator').issue({ principalId: fixture.operator, email: 'operator@example.test', role: 'admin' });
    operatorCookie = 'starter_session=' + accessToken;
  }
  const answer = await act('operator.catalogStockList', {}, { Cookie: operatorCookie });
  if (!answer.ok) throw new Error('stock list ' + answer.code);
  const item = answer.value.items.find(entry => entry.sku === sku);
  if (!item) throw new Error('stock list missing ' + sku);
  return { availableQuantity: item.availableQuantity, stale: item.stale, source: item.source, allocation: item.allocation };
}
const stateOf = html => JSON.parse(/<script type="application\/json" data-openlup-ssr>([\s\S]*?)<\/script>/u.exec(html)[1]);
const linksOf = html => [...new Set([...html.matchAll(/href="(\/cart\?[^"]+)"/gu)].map(match => match[1].replaceAll('&amp;', '&')))];
/** The page as a search engine or an agent without scripts reads it. */
async function page(slug) {
  const response = await fetch(base + '/products/' + slug), html = await response.text(), offers = [];
  const structured = /<script type="application\/ld\+json">([\s\S]*?)<\/script>/u.exec(html)?.[1];
  if (structured) JSON.parse(structured, (key, value) => { if (key === 'offers') offers.push(...[value].flat()); return value; });
  const state = stateOf(html), large = /data-openlup-value="unit_price">[^<]*?([\d.]+)</u.exec(html)?.[1];
  return { status: response.status, large, products: state.catalogueProducts, state: state.offersBySku, soldOut: /<button type="button" disabled="">Out of stock<\/button>/u.test(html),
    offers: offers.map(offer => { const to = new URL(offer.url); return { mode: to.searchParams.get('mode'), price: offer.price,
      availability: offer.availability.split('/').at(-1), path: to.pathname + to.search }; }),
    visible: html.replace(/<script[\s\S]*?<\/script>/gu, ' ').replace(/<[^>]+>/gu, ' ').replace(/(?:&nbsp;|\s)+/gu, ' ') };
}
const buyer = (cart, email = 'reader@example.test') => ({ configuration: config.id, locale: 'en', country: config.market.country, termsAccepted: true,
  termsRevision: config.legal.revision, email, firstName: 'Example', lastName: 'Buyer', phone: '00000', line1: '1 Example Lane', city: 'Example', postalCode: '00000',
  acquisitionCapability: 'subscription-acquisition.v1', cart });
const cartOf = (sku, quantity, mode, cadenceDays = mode === 'subscription' ? config.offer.defaultCadenceDays : null) =>
  ({ schemaVersion: 1, configuration: config.id, mode, cadenceDays, lines: [{ sku, quantity }] });
async function quoted(cart) {
  const answer = await act('offer.validate', buyer(cart));
  return answer.ok ? { ok: true, unitMinor: answer.value.lines[0].unitMinor } : { ok: false, code: answer.code };
}
async function buy(sku) {
  const email = 'buyer-' + randomUUID() + '@example.test', input = buyer(cartOf(sku, 1, 'one_time'), email), reviewed = await act('offer.validate', input);
  if (!reviewed.ok) throw new Error('review ' + reviewed.code);
  const done = await act('checkout.create', { ...input, ...reviewed.value.renewalNotice, quoteAcceptance: reviewed.value.quoteAcceptance, expectedTotal: reviewed.value.expectedTotal });
  const { rows } = await owner.query('SELECT o.status,o.total_amount_minor::int AS total FROM public.commerce_orders o JOIN public.clients c ON c.id=o.client_id WHERE c.email=$1', [email]);
  return { ok: done.ok, code: done.code ?? null, orders: rows };
}
/** What the cart page decides for a published link, and the quote of the cart it opens. */
async function follow(path) {
  const query = new URL(path, base).searchParams, { value: { products } } = await act('storefront.catalogue', {}), read = parseSelectionEntry(config, query);
  const decide = cart => decideSelectionEntry(config, { query, cart, products, catalogue: 'ready' }).kind;
  const other = config.offer.products.find(item => !path.includes(item.sku)).sku;
  return { path, decision: decide(emptyCart(config)), besideOtherCart: decide(cartOf(other, 3, 'one_time')),
    quote: read.kind === 'read' ? await quoted(read.candidate) : { ok: false, code: read.kind } };
}
async function asOperator(work) {
  const db = await owner.connect();
  try {
    await db.query('BEGIN');
    await db.query("SELECT set_config('request.jwt.claims',$1,true)", [JSON.stringify({ sub: fixture.operator, role: 'authenticated' })]);
    await work(db);
    await db.query('COMMIT');
  } catch (error) { await db.query('ROLLBACK'); throw error; } finally { db.release(); }
}
const changePrice = (sku, unitPriceMinor) => asOperator(async db => {
  const { rows: [entry] } = await db.query("SELECT e.id, e.variant_id, e.price_list_id, e.unit_price_minor FROM public.price_entries e JOIN public.catalog_skus s ON s.id=e.variant_id WHERE s.sku=$1 AND e.mode='one_time' AND e.active AND e.valid_to IS NULL", [sku]);
  await db.query('SET LOCAL ROLE authenticated');
  const answer = await createCatalogPriceSetupHandler({ store: createPostgresCatalogPriceSetupStore(db), authorizeOperator: async () => ({ actorId: fixture.operator }) })
    .apply({ schemaVersion: 1, commandKey: randomUUID(), variantId: entry.variant_id, priceListId: entry.price_list_id, mode: 'one_time', minQty: 1, amountKind: 'gross',
      unitPriceMinor, expected: { entryId: entry.id, unitPriceMinor: entry.unit_price_minor } }, undefined);
  if (answer.outcome !== 'committed') throw new Error(JSON.stringify(answer));
});
/** The operator ends the introductory offer. */
const withdrawIntroduction = () => asOperator(async db => {
  await db.query('SET LOCAL ROLE authenticated');
  const writer = createPostgresPromotionSchedule(db), command = { promotionId: 'demo-acquisition:' + config.id, action: 'withdraw' }, digest = 'a'.repeat(64);
  await writer.apply(command, digest, (await writer.preview(command, digest)).reviewKey);
});
async function count(sku, quantity) {
  const { accessToken } = await createPostgresSessionStore(owner, false).issuer('operator').issue({ principalId: fixture.operator, email: 'operator@example.test', role: 'admin' });
  const answer = await bindings.actions['operator.stockCount']({ sku, quantity }, { config, commandKey: randomUUID(), actor: { operatorRef: fixture.operator, customerRef: null, sessionToken: accessToken } });
  if (!answer.ok) throw new Error('stock count ' + answer.code);
}
/** The smallest quantity that the quote accepts, searched without the page's own rule. */
async function smallestQuote(sku, mode) {
  let answer;
  for (const days of mode === 'subscription' ? [config.offer.defaultCadenceDays, ...config.offer.cadenceDays] : [null]) {
    for (let quantity = 1; quantity <= 6; quantity++) {
      answer = await quoted(cartOf(sku, quantity, mode, days));
      if (answer.ok) return { ...answer, line: sku + ':' + quantity };
      // The quote has no code of its own for a cart below the store's minimum product amount.
      if (!['minimum_units', 'quantity_invalid', 'starter_quote_unavailable'].includes(answer.code)) break;
    }
  }
  return answer;
}
/** Every product in both modes: the quote of its smallest cart beside its published offer. */
async function parity() {
  const rows = [];
  for (const { sku, slug } of config.offer.products) {
    const { offers, status, large, products } = await page(slug), modes = products.find(item => item.sku === sku)?.permittedPurchaseModes ?? [];
    for (const mode of ['one_time', 'subscription']) {
      const offer = offers.find(item => item.mode === mode);
      rows.push({ sku, mode, status, large: mode === 'one_time' || !modes.includes('one_time') ? large : null, offer: offer ?? null, quote: await smallestQuote(sku, mode), link: offer ? await follow(offer.path) : null });
    }
  }
  return rows;
}
try {
`;
const decimal = (minor: number) => (minor / 100).toFixed(2);
const of = (page: Page, mode: Offer['mode']) => page.offers.find(offer => offer.mode === mode);

describe('a created store', () => {
  let seen: { price: Record<'before' | 'raised' | 'restarted' | 'lowered', Price>; purchase: Purchase; aheadClock: Price;
    boundary: { from: number; to: number; price: string }[]; start: number;
    stock: Record<'none' | 'last' | 'taken' | 'released' | 'stale' | 'unrecorded' | 'counted' | 'unread', { page: Page; operator?: OperatorStock; purchase?: Purchase }>;
    reads: Record<string, { skus: string[][]; state: State }>; unpriced: { page: Page; catalogue: unknown }; busy: { quote: Quote; pages: Page[] };
    links: Record<string, { offers: Offer[]; links: (Link & { besideOtherCart: string })[]; button: Link[] }> };
  beforeAll(async () => {
    seen = await observe(await createStarterStore(join(work, 'demo')), 'offers_demo', String.raw`
  const base0 = structuredClone(selectConfiguration()), [dawn, noon, dusk] = base0.offer.products;
  base0.purchase.stock.quantities[dusk.sku] = 0; // Its goods arrive after the installation.
  await install(base0);
  const now = async () => ({ page: await page(dawn.slug), listed: (await act('storefront.catalogue', {})).value.products.find(item => item.sku === dawn.sku).unitPrice.amountMinor,
    oneTime: await quoted(cartOf(dawn.sku, 1, 'one_time')), subscription: await quoted(cartOf(dawn.sku, 1, 'subscription')) });
  seen.price = { before: await now() };
  await changePrice(dawn.sku, 4000);
  seen.price.raised = await now();
  seen.purchase = await buy(dawn.sku);
  await mount(base0);
  seen.price.restarted = await now();
  await changePrice(dawn.sku, 3500);
  seen.price.lowered = await now();

  seen.reads = {};
  for (const path of ['/products/' + dawn.slug, '/', '/products', '/terms', '/returns']) {
    stockReads.length = 0;
    const html = await (await fetch(base + path)).text();
    seen.reads[path] = { skus: stockReads.map(value => (typeof value === 'string' ? JSON.parse(value) : value).sort()), state: stateOf(html).offersBySku };
  }

  // A price that starts at one exact database instant.
  const clock = async () => Number((await owner.query('SELECT (extract(epoch FROM clock_timestamp())*1000)::float8 AS ms')).rows[0].ms);
  async function schedule(sku, price, delay) {
    const { rows: [{ at }] } = await owner.query("SELECT date_trunc('milliseconds', clock_timestamp()) + $1 * interval '1 millisecond' AS at", [delay]);
    const { rows: [entry] } = await owner.query("UPDATE public.price_entries e SET valid_to=$2 FROM public.catalog_skus s WHERE s.id=e.variant_id AND s.sku=$1 AND e.mode='one_time' AND e.active AND e.valid_to IS NULL RETURNING e.*", [sku, at]);
    await owner.query("INSERT INTO public.price_entries(id,price_list_id,variant_id,mode,min_qty,unit_price_minor,amount_kind,active,valid_from) VALUES($1,$2,$3,'one_time',1,$4,'gross',true,$5)", [randomUUID(), entry.price_list_id, entry.variant_id, price, at]);
    return at.getTime();
  }
  seen.start = await schedule(noon.sku, 5100, 1200);
  seen.boundary = [];
  for (let from = await clock(); from < seen.start + 300;) {
    const { offers } = await page(noon.slug), to = await clock();
    seen.boundary.push({ from, to, price: offers.find(offer => offer.mode === 'one_time')?.price ?? 'none' });
    from = to;
  }
  // The application clock runs an hour ahead, and a price starts in half an hour.
  await schedule(dawn.sku, 9900, 1_800_000);
  const Real = Date;
  globalThis.Date = class extends Real { constructor(...input) { if (input.length) super(...input); else super(Real.now() + 3_600_000); } static now() { return Real.now() + 3_600_000; } };
  try { seen.aheadClock = { page: await page(dawn.slug) }; } finally { globalThis.Date = Real; }

  await count(noon.sku, 0);
  seen.stock = { none: { page: await page(noon.slug), operator: await operatorStock(noon.sku), purchase: await buy(noon.sku) } };
  await count(noon.sku, 1);
  seen.stock.last = { page: await page(noon.slug), operator: await operatorStock(noon.sku), purchase: await buy(noon.sku) };
  seen.stock.taken = { page: await page(noon.slug), operator: await operatorStock(noon.sku), purchase: await buy(noon.sku) };
  await createPostgresPurchaseReservationPort(runtime).expireReservations({ now: new Date(Date.now() + 7_200_000).toISOString() });
  seen.stock.released = { page: await page(noon.slug), operator: await operatorStock(noon.sku), purchase: await buy(noon.sku) };
  await count(dusk.sku, 50);
  seen.stock.counted = { page: await page(dusk.slug), operator: await operatorStock(dusk.sku), purchase: await buy(dusk.sku) };
  await owner.query('UPDATE public.fulfillment_stock_current SET stale_after=clock_timestamp() WHERE sku=$1', [dusk.sku]);
  seen.stock.stale = { page: await page(dusk.slug), operator: await operatorStock(dusk.sku), purchase: await buy(dusk.sku) };
  await owner.query('DELETE FROM public.fulfillment_stock_current WHERE sku=$1', [dusk.sku]);
  seen.stock.unrecorded = { page: await page(dusk.slug), operator: await operatorStock(dusk.sku), purchase: await buy(dusk.sku) };
  // Many visitors of one page wait for a slow stock read while one buyer asks for a quote.
  const slow = await owner.connect();
  await slow.query('BEGIN; LOCK TABLE public.fulfillment_stock_current');
  const waiting = Array.from({ length: 20 }, () => page(dawn.slug));
  await new Promise(done => setTimeout(done, 500));
  const answered = await Promise.race([quoted(cartOf(dawn.sku, 1, 'one_time')), new Promise(done => setTimeout(done, 5000, { ok: false, code: 'waited' }))]);
  await slow.query('ROLLBACK');
  slow.release();
  seen.busy = { quote: answered, pages: await Promise.all(waiting) };

  await owner.query('ALTER FUNCTION public.inventory_new_purchase_stock_read(text,jsonb,timestamptz) RENAME TO inventory_stock_read_away');
  seen.stock.unread = { page: await page(dawn.slug) };
  await owner.query('ALTER FUNCTION public.inventory_stock_read_away(text,jsonb,timestamptz) RENAME TO inventory_new_purchase_stock_read');
  await owner.query('ALTER TABLE public.price_lists RENAME TO price_lists_away');
  seen.unpriced = { page: await page(dawn.slug), catalogue: await act('storefront.catalogue', {}) };
  await owner.query('ALTER TABLE public.price_lists_away RENAME TO price_lists');

  const plan = [{ days: set(28, 56), quantities: range(1, 99, 1) }];
  const variants = { defaults: () => {}, order_minimum_2: store => { store.offer.minUnits = 2; },
    subscription_minimum_6: store => { store.subscriptionOffers.classic.checkoutMinimumBaseUnits = 6; },
    // The introductory offer continues on 28 days, which this product does not have, so a new buyer cannot subscribe to it.
    other_plan_after_an_intro: store => { store.subscriptionOffers.classic.bySku = { ...store.subscriptionOffers.classic.bySku, [dawn.sku]: [{ ...plan[0], days: set(56) }] }; },
    packs_of_3_or_6: store => { store.subscriptionOffers.classic.bySku = { ...store.subscriptionOffers.classic.bySku, [dawn.sku]: [{ ...plan[0], quantities: set(3, 6) }] }; },
    plan_without_a_quantity: store => { store.subscriptionOffers.classic.bySku = { ...store.subscriptionOffers.classic.bySku, [dawn.sku]: [{ ...plan[0], quantities: set(40) }] }; } };
  seen.links = {};
  for (const [name, change] of Object.entries(variants)) {
    const store = structuredClone(base0);
    change(store);
    await mount(store);
    const { offers } = await page(dawn.slug), links = [], button = [];
    for (const offer of offers) links.push(await follow(offer.path));
    for (const at of ['/', '/products']) for (const path of linksOf(await (await fetch(base + at)).text())) button.push(await follow(path));
    seen.links[name] = { offers, links, button };
  }
`);
  }, postgresSetupTimeoutMs);

  it.each(['before', 'raised', 'restarted', 'lowered'] as const)('publishes the price that a new buyer pays: %s', state => {
    const { page, listed, oneTime, subscription } = seen.price[state];
    if (!oneTime.ok || !subscription.ok) throw new Error('The quote must answer');
    expect(oneTime.unitMinor).toBe({ before: 3900, raised: 4000, restarted: 4000, lowered: 3500 }[state]);
    expect.soft(of(page, 'one_time')?.price, 'one-time offer').toBe(decimal(oneTime.unitMinor));
    expect.soft(of(page, 'subscription')?.price, 'subscription offer').toBe(decimal(subscription.unitMinor));
    expect.soft(page.visible, 'visible one-time price').toContain(`XTS ${decimal(oneTime.unitMinor)}`);
    expect.soft(page.visible, 'visible subscription price').toContain(`XTS ${decimal(subscription.unitMinor)}`);
    // The page keeps its server offers after its scripts reread the catalogue only while both prices agree.
    expect.soft(listed, 'public catalogue').toBe(oneTime.unitMinor);
    expect.soft(page.products.find(item => item.sku === 'ASTER-DAWN-60')?.unitPrice.amountMinor, 'page state').toBe(listed);
  });
  it('charges the published price', () => expect(seen.purchase).toEqual({ ok: true, code: null, orders: [{ status: 'pending_payment', total: 4000 }] }));
  it('changes a scheduled price at its database instant', () => {
    const before = seen.boundary.filter(read => read.to < seen.start), after = seen.boundary.filter(read => read.from >= seen.start);
    expect(before.length).toBeGreaterThan(0);
    expect(after.length).toBeGreaterThan(0);
    expect(new Set(before.map(read => read.price))).toEqual(new Set(['45.00']));
    expect(new Set(after.map(read => read.price))).toEqual(new Set(['51.00']));
    expect(of(seen.aheadClock.page, 'one_time')?.price, 'the application clock does not start a price').toBe('35.00');
  });

  const stockFacts: Record<'none' | 'last' | 'taken' | 'released' | 'counted' | 'stale' | 'unrecorded', [boolean, OperatorStock]> = {
    none: [false, { availableQuantity: 0, stale: false, source: 'starter-demo:supplements', allocation: { observed: 0, held: 0, renewalDemand: 0, sellable: 0 } }],
    last: [true, { availableQuantity: 1, stale: false, source: 'starter-demo:supplements', allocation: { observed: 1, held: 0, renewalDemand: 0, sellable: 1 } }],
    taken: [false, { availableQuantity: 0, stale: false, source: 'starter-demo:supplements', allocation: { observed: 1, held: 1, renewalDemand: 0, sellable: 1 } }],
    released: [true, { availableQuantity: 1, stale: false, source: 'starter-demo:supplements', allocation: { observed: 1, held: 0, renewalDemand: 0, sellable: 1 } }],
    counted: [true, { availableQuantity: 50, stale: false, source: 'starter-demo:supplements', allocation: { observed: 50, held: 0, renewalDemand: 0, sellable: 50 } }],
    stale: [false, { availableQuantity: 0, stale: true, source: 'starter-demo:supplements', allocation: { observed: 50, held: 1, renewalDemand: 0, sellable: 50 } }],
    unrecorded: [false, { availableQuantity: null, stale: false, source: null, allocation: { observed: null, held: 1, renewalDemand: 0, sellable: null } }],
  };
  it.each(Object.entries(stockFacts) as [keyof typeof stockFacts, [boolean, OperatorStock]][])(
    'publishes the stock that checkout can reserve: %s', (state, [sells, operator]) => {
      const { page, operator: reported, purchase } = seen.stock[state];
      expect(purchase?.ok).toBe(sells);
      expect(page.offers.map(offer => offer.availability)).toEqual(Array(2).fill(sells ? 'InStock' : 'OutOfStock'));
      expect(page.soldOut, 'visible button').toBe(!sells);
      expect(reported, 'operator stock list').toEqual(operator);
    });
  it('publishes offers on a product page only, and keeps the other prices for the next page', () => {
    const [dawn, ...others] = ['ASTER-DAWN-60', 'ASTER-NOON-60', 'ASTER-DUSK-30'], all = [dawn!, ...others].sort();
    expect(Object.fromEntries(Object.entries(seen.reads).map(([path, { skus }]) => [path, skus])))
      .toEqual({ '/products/dawn': [[dawn]], '/': [], '/products': [], '/terms': [], '/returns': [] });
    for (const [path, { skus, state }] of Object.entries(seen.reads)) for (const sku of all) {
      expect(state[sku]?.map(offer => offer.mode), `${path} ${sku}`).toEqual(['one_time', 'subscription']);
      expect(state[sku]!.map(offer => offer.price), `${path} ${sku}`).toEqual(seen.reads['/']!.state[sku]!.map(offer => offer.price));
      expect(state[sku]!.every(offer => ('availability' in offer) === skus.flat().includes(sku)), `${path} ${sku}`).toBe(true);
    }
  });
  it('keeps the page and its price, and makes no offer, when the stock cannot be read', () => {
    const { page } = seen.stock.unread;
    expect(page).toMatchObject({ status: 200, offers: [], soldOut: false });
    expect(page.visible).toContain('XTS 35.00');
  });

  it('leaves a connection for a buyer while many visitors of one page wait for the stock', () => {
    expect(seen.busy.quote).toMatchObject({ ok: true });
    expect(seen.busy.pages.map(page => page.offers.map(offer => offer.availability))).toEqual(Array(20).fill(['InStock', 'InStock']));
  });
  it('makes no offer when the prices cannot be read', () => {
    const { page, catalogue } = seen.unpriced;
    expect([page.offers, Object.values(page.state).flat(), page.products, catalogue]).toMatchObject([[], [], [], { ok: false, code: 'starter_catalogue_read_unavailable' }]);
  });

  it.each([['defaults', 2], ['order_minimum_2', 2], ['subscription_minimum_6', 2], ['other_plan_after_an_intro', 1], ['packs_of_3_or_6', 2], ['plan_without_a_quantity', 1]] as const)(
    'publishes only links that open a sellable cart: %s', (state, offers) => {
      const { links, button } = seen.links[state]!;
      expect(links).toHaveLength(offers);
      expect(button.length).toBeGreaterThan(0);
      for (const link of links) expect.soft(link, JSON.stringify(link)).toMatchObject({ decision: 'apply', besideOtherCart: 'ask', quote: { ok: true } });
      for (const link of button) expect.soft(link, `button ${link.path}`).toMatchObject({ decision: 'apply', quote: { ok: true } });
    });
});

describe('every offer that the quote accepts stays published, at its price', () => {
  /** `large` is the price in the page's heading, beside the offer that it belongs to. */
  type Row = { sku: string; mode: Offer['mode']; status: number; large?: string | null; offer: Offer | null; quote: Quote; link: Link | null };
  /** `accepted` keeps the proof from passing on a store that sells nothing. */
  function agree(rows: Row[], accepted: number) {
    expect(rows.filter(row => row.quote.ok), JSON.stringify(rows.map(row => [row.sku, row.mode, row.quote]))).toHaveLength(accepted);
    for (const { sku, mode, status, large, offer, quote, link } of rows) {
      expect.soft(status, sku).toBe(200);
      expect.soft(offer?.price ?? null, `${sku} ${mode}`).toBe(quote.ok ? decimal(quote.unitMinor) : null);
      if (offer && large !== null) expect.soft(large, `${sku} ${mode}, large price`).toBe(offer.price);
      if (offer && quote.ok) expect.soft([offer.availability, new URLSearchParams(offer.path.split('?')[1]).get('line'), link?.quote], `${sku} ${mode}`)
        .toEqual(['InStock', quote.line, { ok: true, unitMinor: quote.unitMinor }]);
    }
  }
  it('one-time-only and subscription-only products', async () => {
    const seen = await observe<{ installed: Row[]; repriced: Row[] }>(join(work, 'demo'), 'offers_modes', String.raw`
  const store = structuredClone(selectConfiguration()), [once, recurring] = store.offer.products;
  once.permittedPurchaseModes = ['one_time']; recurring.permittedPurchaseModes = ['subscription'];
  for (const item of store.subscriptionEditing.catalogue) for (const only of [once, recurring]) if (item.sku === only.sku) item.permittedPurchaseModes = [...only.permittedPurchaseModes];
  await install(store);
  seen.installed = await parity();
  for (const { sku, unitPrice } of store.offer.products) await changePrice(sku, unitPrice.amountMinor + 100);
  seen.repriced = await parity();
`);
    agree(seen.installed, 4);
    agree(seen.repriced, 4);
    expect(seen.repriced.filter(row => row.offer).map(row => row.offer!.price)).not.toEqual(seen.installed.filter(row => row.offer).map(row => row.offer!.price));
  }, 95_000);
  it('a store whose stock is recorded by its first checkout', async () => {
    const seen = await observe<{ rows: Row[]; records: number; empty: Page; refused: Purchase; bought: Purchase; after: Page; outdated: Page; late: Purchase }>(
      join(work, 'demo'), 'offers_new', String.raw`
  const store = structuredClone(selectConfiguration()), [dawn, noon, dusk] = store.offer.products, { quantities } = store.purchase.stock;
  quantities[dawn.sku] = 1; quantities[dusk.sku] = 0;
  await install(store, false);
  seen.records = Number((await owner.query('SELECT count(*) FROM public.fulfillment_stock_current')).rows[0].count);
  seen.rows = (await parity()).filter(row => row.sku !== dusk.sku);
  seen.empty = await page(dusk.slug); seen.refused = await buy(dusk.sku);
  seen.bought = await buy(dawn.sku); seen.after = await page(dawn.slug);
  const late = structuredClone(store);
  late.purchase.stock.staleAfter = '2001-01-01T00:00:00.000Z';
  await mount(late);
  seen.outdated = await page(noon.slug); seen.late = await buy(noon.sku);
`);
    expect(seen.records).toBe(0);
    agree(seen.rows, 4);
    expect([seen.refused.ok, seen.empty.soldOut]).toEqual([false, true]);
    expect([seen.bought.ok, seen.after.soldOut]).toEqual([true, true]);
    expect([seen.late.ok, seen.outdated.soldOut]).toEqual([false, true]);
  }, 95_000);
  const dawn = 'ASTER-DAWN-60', noon = 'ASTER-NOON-60', dusk = 'ASTER-DUSK-30', availability = (page: Page) => page.offers.map(offer => offer.availability);
  it('a stock count before the first order, which the page and checkout both follow', async () => {
    type Seen = { page: Page; operator: OperatorStock; purchase: Purchase };
    const seen = await observe<{ more: Seen; none: Seen; first: Purchase; edited: Seen; stillZero: Seen; seedAfter: number; rows: Record<string, string> }>(
      join(work, 'demo'), 'offers_counted', String.raw`
  const store = structuredClone(selectConfiguration()), [dawn, noon, dusk] = store.offer.products, { quantities } = store.purchase.stock;
  quantities[dusk.sku] = 0;
  await install(store, false);
  await count(dusk.sku, 50);
  seen.more = { page: await page(dusk.slug), operator: await operatorStock(dusk.sku), purchase: await buy(dusk.sku) };
  await count(noon.sku, 0);
  seen.none = { page: await page(noon.slug), operator: await operatorStock(noon.sku), purchase: await buy(noon.sku) };
  // An owner edits the configuration after the first order of a product.
  seen.first = await buy(dawn.sku);
  const edited = structuredClone(store);
  edited.purchase.stock.quantities[dawn.sku] = 5;
  await mount(edited);
  seen.edited = { page: await page(dawn.slug), operator: await operatorStock(dawn.sku), purchase: await buy(dawn.sku) };
  // Restarting against a configuration whose static seed for noon is still positive keeps noon at zero.
  seen.seedAfter = edited.purchase.stock.quantities[noon.sku];
  seen.stillZero = { page: await page(noon.slug), operator: await operatorStock(noon.sku), purchase: await buy(noon.sku) };
  seen.rows = await stockRows();
`);
    const demoSource = 'starter-demo:supplements';
    expect.soft([availability(seen.more.page), seen.more.page.soldOut, seen.more.purchase.ok]).toEqual([['InStock', 'InStock'], false, true]);
    expect.soft(seen.more.operator).toEqual({ availableQuantity: 50, stale: false, source: demoSource, allocation: { observed: 50, held: 0, renewalDemand: 0, sellable: 50 } });
    expect.soft([availability(seen.none.page), seen.none.page.soldOut, seen.none.purchase.ok]).toEqual([['OutOfStock', 'OutOfStock'], true, false]);
    expect.soft(seen.none.operator).toEqual({ availableQuantity: 0, stale: false, source: demoSource, allocation: { observed: 0, held: 0, renewalDemand: 0, sellable: 0 } });
    expect.soft([seen.first.ok, availability(seen.edited.page), seen.edited.page.soldOut, seen.edited.purchase.ok]).toEqual([true, ['InStock', 'InStock'], false, true]);
    expect.soft(seen.edited.operator).toEqual({ availableQuantity: 999, stale: false, source: demoSource, allocation: { observed: 1000, held: 1, renewalDemand: 0, sellable: 1000 } });
    expect.soft(seen.seedAfter).toBeGreaterThan(0);
    expect.soft([availability(seen.stillZero.page), seen.stillZero.page.soldOut, seen.stillZero.purchase.ok]).toEqual([['OutOfStock', 'OutOfStock'], true, false]);
    expect.soft(seen.stillZero.operator).toEqual({ availableQuantity: 0, stale: false, source: demoSource, allocation: { observed: 0, held: 0, renewalDemand: 0, sellable: 0 } });
    expect.soft(seen.rows).toEqual({ [dusk]: '50 operator-stock', [noon]: '0 operator-stock', [dawn]: '1000 starter-stock' });
  }, 95_000);
  it('two first orders of the last unit at once', async () => {
    const seen = await observe<{ purchases: Purchase[]; rows: Record<string, string> }>(join(work, 'demo'), 'offers_last', String.raw`
  const store = structuredClone(selectConfiguration()), [dawn] = store.offer.products;
  store.purchase.stock.quantities[dawn.sku] = 1;
  await install(store, false);
  seen.purchases = await Promise.all([buy(dawn.sku), buy(dawn.sku)]);
  seen.rows = await stockRows();
`);
    expect.soft(seen.purchases.map(purchase => purchase.ok).sort()).toEqual([false, true]);
    expect.soft(seen.rows).toEqual({ [dawn]: '1 starter-stock' });
  }, 95_000);
  it('an installer that runs after a stock count, beside one, and beside a first order', async () => {
    const seen = await observe<Record<'after' | 'again' | 'beside' | 'during' | 'order', Record<string, string>> & Record<'waited' | 'countWaited' | 'orderWaited', boolean>
      & { sold: Purchase; open: Page }>(join(work, 'demo'), 'offers_up', String.raw`
  const store = structuredClone(selectConfiguration()), [dawn, noon, dusk] = store.offer.products, source = 'starter-demo:' + store.id;
  // A database in which the installer has recorded no stock yet, like a product that was published after the last installation.
  const forget = async sku => { for (const table of ['current', 'operations']) await owner.query('DELETE FROM public.fulfillment_stock_' + table + ' WHERE sku=$1', [sku]); };
  const record = (db, key, sku, quantity) => createPostgresFulfillmentStockSyncPort(db, { sourceKey: source, readLocalInventoryStock: async () => [] })
    .recordProviderStockCurrent({ requestKey: key, inventoryClass: 'sellable', lastSyncedAt: store.purchase.stock.collectedAt, staleAfter: store.purchase.stock.staleAfter,
      snapshot: { providerRef: store.purchase.stock.providerRef, collectedAt: store.purchase.stock.collectedAt, syncRunId: store.purchase.stock.syncRunId,
        sourceRevision: null, revisionSource: 'collection', quantityKind: 'snapshot', skuRef: sku,
        totalQuantity: quantity, forSaleQuantity: quantity, reservedOrUnavailableQuantity: 0 } });
  await install(store, false);
  await count(dawn.sku, 7);
  await up(store); seen.after = await stockRows();
  await up(store); seen.again = await stockRows();
  seen.sold = await buy(dawn.sku);

  // A count is written but not committed when the installer arrives.
  await forget(noon.sku);
  const other = await runtime.connect();
  await other.query('BEGIN');
  await record(other, 'operator-stock:beside', noon.sku, 3);
  const beside = up(store);
  seen.waited = await waiting(1);
  await other.query('COMMIT'); await beside;
  seen.beside = await stockRows();

  // The installer has recorded the product but not committed when a count arrives. Pages keep answering.
  await forget(dusk.sku);
  let counted;
  await up(store, async () => {
    counted = count(dusk.sku, 4);
    seen.countWaited = await waiting(1);
    seen.open = await page(dawn.slug);
  });
  await counted;
  seen.during = await stockRows();

  // A first order holds the lock of its request, as the stock writer takes it, and has not written the row yet.
  await forget(noon.sku);
  await other.query('BEGIN');
  await other.query("SELECT pg_advisory_xact_lock(hashtextextended('starter-stock:'||$1,0))", [noon.sku]);
  const installing = up(store);
  seen.orderWaited = await waiting(1);
  await record(other, 'starter-stock:' + noon.sku, noon.sku, 1000);
  await other.query('COMMIT'); other.release(); await installing;
  seen.order = await stockRows();
`);
    expect.soft(seen.after).toMatchObject({ [dawn]: '7 operator-stock', [noon]: '1000 starter-stock', [dusk]: '1000 starter-stock' });
    expect.soft(seen.again).toEqual(seen.after);
    expect.soft(seen.sold.ok).toBe(true);
    expect.soft([seen.waited, seen.beside[noon]]).toEqual([true, '3 operator-stock']);
    expect.soft([seen.countWaited, availability(seen.open), seen.during[dusk]]).toEqual([true, ['InStock', 'InStock'], '4 operator-stock']);
    expect.soft([seen.orderWaited, seen.order[noon]]).toEqual([true, '1000 starter-stock']);
  }, 95_000);
  it('a store with explicit box prices', async () => {
    const seen = await observe<{ installed: Row[]; policies: number }>(join(work, 'demo'), 'offers_boxes', String.raw`
  const { selectableBoxProfile } = await import('./templates/selectable-box.ts');
  await install(selectableBoxProfile(selectConfiguration()));
  seen.policies = Number((await owner.query('SELECT count(*) FROM public.subscription_price_policy_revisions')).rows[0].count);
  seen.installed = await parity();
`);
    expect(seen.policies).toBe(0);
    agree(seen.installed, 6);
  }, 95_000);
  it('an old store without a subscription price policy', async () => {
    const seen = await observe<{ rows: Row[]; missing: Row[] }>(join(work, 'demo'), 'offers_old', String.raw`
  const store = structuredClone(selectConfiguration());
  store.quote.acquisition.enabled = false;
  const { bySku } = store.subscriptionOffers.classic, [, noon] = store.offer.products; // This product has only the longer plan.
  store.subscriptionOffers.classic.bySku = { ...bySku, [noon.sku]: [{ days: set(56), quantities: range(1, 99, 1) }] };
  await install(store);
  const db = await owner.connect();
  await db.query('SET session_replication_role=replica');
  await db.query('DELETE FROM public.subscription_price_policy_revisions');
  seen.missing = await parity();
  await db.query("INSERT INTO public.price_entries(id,price_list_id,variant_id,mode,min_qty,unit_price_minor,amount_kind,active,valid_from) SELECT gen_random_uuid(),price_list_id,variant_id,'subscription',1,unit_price_minor-333,'gross',true,valid_from FROM public.price_entries WHERE mode='one_time'");
  db.release(true);
  seen.rows = await parity();
`);
    agree(seen.rows, 6);
    expect(seen.rows.find(row => row.mode === 'subscription')?.offer?.price).toBe('35.67');
    agree(seen.missing, 3);
  }, 95_000);
  it('a store whose minimum product amount is above the price of one unit', async () => {
    const seen = await observe<Record<'rows' | 'between' | 'estimatedAbove' | 'estimatedBelow', Row[]> & { page: Page; none: Page; unread: string[] }>(join(work, 'demo'), 'offers_floor', String.raw`
  const store = structuredClone(selectConfiguration()), [, , dusk] = store.offer.products;
  store.quote.acquisition.minimumProductPayableMinor = 3000;
  await install(store);
  seen.rows = await parity();
  seen.page = await page(dusk.slug);
  // The minimum lies between the prices of the two purchase modes. The file has another subscription discount than the database,
  // and its estimate would put the subscription above the minimum too.
  const between = structuredClone(store);
  between.quote.acquisition.minimumProductPayableMinor = 2800;
  between.offer.subscriptionDiscountBps = 100;
  await mount(between);
  seen.between = await parity();
  // The same where a buyer can only subscribe, so that the page's large price is the subscription's.
  for (const item of [...between.offer.products, ...between.subscriptionEditing.catalogue]) if (item.sku === dusk.sku) item.permittedPurchaseModes = ['subscription'];
  await mount(between);
  seen.estimatedAbove = await parity();
  // The other way round: the file's estimate never reaches the minimum with the one unit that a buyer can take.
  const below = structuredClone(between);
  below.quote.acquisition.minimumProductPayableMinor = 2600;
  Object.assign(below.offer, { subscriptionDiscountBps: 3000, maxUnits: 1 });
  await mount(below);
  seen.estimatedBelow = await parity();
  // Two units never reach this amount, so nothing is for sale and nothing is broken.
  const high = structuredClone(store);
  high.quote.acquisition.minimumProductPayableMinor = 9000;
  high.offer.maxUnits = 2;
  await mount(high);
  seen.none = await page(dusk.slug);
  seen.unread = unread;
`);
    agree(seen.rows, 6);
    agree(seen.between, 6);
    agree(seen.estimatedAbove, 5);
    agree(seen.estimatedBelow, 5);
    const pairs = (rows: Row[]) => rows.filter(row => row.offer?.path.includes('%3A2')).map(row => `${row.sku} ${row.mode}`);
    expect(pairs(seen.rows)).toEqual(['ASTER-DUSK-30 one_time', 'ASTER-DUSK-30 subscription']);
    expect(pairs(seen.between)).toEqual(['ASTER-DUSK-30 subscription']);
    expect(seen.page.visible).toMatch(/One-time purchase from 2 units .*per unit \/ 28 days ?, from 2 units /u);
    expect([seen.none.status, seen.none.offers, seen.unread]).toEqual([200, [], []]);
  }, 95_000);
  it('an introductory discount that the page names only while a new buyer gets it', async () => {
    const seen = await observe<Record<'offered' | 'edited' | 'clamped' | 'withdrawn', { page: string; cart: string }>>(join(work, 'demo'), 'offers_intro', String.raw`
  const store = structuredClone(selectConfiguration()), [dawn] = store.offer.products;
  const discount = async () => {
    const { visible, offers } = await page(dawn.slug), query = new URL(offers.find(offer => offer.mode === 'subscription').path, base).searchParams;
    const { value: quote } = await act('offer.validate', buyer(parseSelectionEntry(config, query).candidate));
    return { page: /\(([^()]*first[- ]order[^()]*)\)/u.exec(visible)?.[1] ?? '', cart: Math.round(100 * quote.discountMinor / quote.subtotalMinor) + '%' };
  };
  await install(store);
  seen.offered = await discount();
  // The offer in the database decides, not the file.
  const edited = structuredClone(store);
  edited.quote.acquisition.initialDiscountBps = 3000;
  await mount(edited);
  seen.edited = await discount();
  // The minimum product amount cuts the discount short.
  const clamped = structuredClone(store);
  clamped.quote.acquisition.minimumProductPayableMinor = 3300;
  await mount(clamped);
  seen.clamped = await discount();
  await mount(store);
  await withdrawIntroduction();
  seen.withdrawn = await discount();
`);
    for (const { page, cart } of [seen.offered, seen.edited, seen.clamped]) expect(page).toBe(`${cart} first-order discount in cart`);
    expect(seen.edited).toEqual(seen.offered);
    expect(seen.clamped).not.toEqual(seen.offered);
    expect(seen.withdrawn).toEqual({ page: '', cart: '0%' });
  }, 95_000);
  it('a store that changes its introductory offer, its plans and what it sells', async () => {
    const seen = await observe<Record<'introduced' | 'perLine' | 'switched' | 'withdrawn', Row[]> & { unread: string[] }>(join(work, 'demo'), 'offers_changed', String.raw`
  const store = structuredClone(selectConfiguration()), [dawn, noon, dusk] = store.offer.products, { classic } = store.subscriptionOffers;
  // The longer plan is the default. The introductory offer continues on 28 days, which one product has only from three units
  // and another not at all.
  store.offer.defaultCadenceDays = classic.defaultDays = 56;
  classic.bySku = { ...classic.bySku, [noon.sku]: [{ days: set(56), quantities: range(1, 99, 1) }],
    [dusk.sku]: [{ days: set(56), quantities: range(1, 99, 1) }, { days: set(28), quantities: range(3, 99, 1) }] };
  await install(store);
  seen.introduced = await parity();
  const perLine = structuredClone(store);
  perLine.offer.purchaseSelectionVersion = 2;
  await mount(perLine);
  seen.perLine = await parity();
  await mount(store);
  const db = await owner.connect();
  await db.query('SET session_replication_role=replica');
  const sells = (sku, once, recurring) => db.query('UPDATE public.catalog_skus SET sellable_standalone=$2, sellable_in_subscription=$3 WHERE sku=$1', [sku, once, recurring]);
  await sells(dawn.sku, true, false);
  await sells(dusk.sku, false, false);
  seen.switched = await parity();
  await sells(dawn.sku, true, true);
  await sells(dusk.sku, true, true);
  db.release(true);
  await withdrawIntroduction();
  seen.withdrawn = await parity();
  seen.unread = unread;
`);
    // An operator's decision is no fault, so no page view reports one.
    expect(seen.unread).toEqual([]);
    agree(seen.introduced, 5);
    agree(seen.perLine, 5);
    agree(seen.switched, 2);
    agree(seen.withdrawn, 6);
    const link = (rows: Row[]) => rows.find(row => row.sku === 'ASTER-DUSK-30' && row.mode === 'subscription')?.offer?.path;
    expect([link(seen.introduced), link(seen.withdrawn)]).toEqual([3, 1].map(units => `/cart?mode=subscription&cadence=56&line=ASTER-DUSK-30%3A${units}`));
  }, 95_000);
  it('a store whose introductory offer has ended by its dates', async () => {
    const seen = await observe<{ rows: Row[] }>(join(work, 'demo'), 'offers_ended', String.raw`
  const store = structuredClone(selectConfiguration());
  store.quote.acquisition.effectiveTo = '2001-01-01T00:00:00.000Z';
  await install(store);
  seen.rows = await parity();
`);
    agree(seen.rows, 3);
    expect(seen.rows.filter(row => !row.quote.ok).map(row => row.quote)).toEqual(Array(3).fill({ ok: false, code: 'acquisition_terms_not_effective' }));
  }, 95_000);
  it('a store with many products, without more database statements for each page', async () => {
    // Each size has its own database. The larger one has more products than one page of the catalogue reading holds.
    const statementsWith = (products: number) => observe<Record<string, number>>(join(work, 'demo'), 'offers_many_' + products, String.raw`
  const { offer: { products: [first] } } = selectConfiguration();
  /** The demonstration store with this number of products. */
  function storeWith(products) {
    const store = structuredClone(selectConfiguration());
    for (let n = store.offer.products.length + 1; n <= products; n++) {
      const sku = 'ITEM-' + n, item = structuredClone(first);
      item.physical.primaryUnitIdentifier.value = catalogInternalGtin(n);
      store.offer.products.push({ ...item, sku, slug: 'item-' + n });
      store.subscriptionEditing.catalogue.push({ ...structuredClone(store.subscriptionEditing.catalogue.find(entry => entry.sku === first.sku)), sku });
      store.purchase.stock.quantities[sku] = 1000;
    }
    return store;
  }
  await install(storeWith(${products}));
  for (const path of ['/products/' + first.slug, '/', '/products', '/terms']) {
    await (await fetch(base + path)).text(); // The first request also prepares the host.
    statements = 0;
    const html = await (await fetch(base + path)).text();
    if (Object.values(stateOf(html).offersBySku).filter(offers => offers.length).length !== ${products}) throw new Error(path);
    seen[path] = statements;
  }
`);
    const few = await statementsWith(3), many = await statementsWith(120);
    expect(few['/terms']).toBeGreaterThan(0);
    expect(many).toEqual(few);
  }, 95_000);
  it('a tax-exclusive store', async () => {
    const store = await createStarterStore(join(work, 'harbor'), target => { applyChangedStore(target); });
    const seen = await observe<{ rows: Row[]; sold: Page; plans: Row[]; floor: Row[]; introduced: Row[] }>(store, 'offers_harbor', String.raw`
  const harbor = structuredClone(selectConfiguration()), [, towel] = harbor.offer.products;
  await install(harbor);
  seen.rows = await parity();
  await count(towel.sku, 0);
  seen.sold = await page(towel.slug);
  await count(towel.sku, 1000);
  // The store offers a plan that its market does not permit.
  const plans = structuredClone(harbor), { classic } = plans.subscriptionOffers, days = set(30, 45, 60);
  Object.assign(classic, { days, defaultDays: 45, bySku: { ...classic.bySku, [towel.sku]: [{ days, quantities: range(2, 98, 2) }] } });
  Object.assign(plans.offer, { cadenceDays: [30, 45, 60], defaultCadenceDays: 45 });
  await mount(plans);
  seen.plans = await parity();
  const floor = structuredClone(harbor);
  floor.quote.acquisition.minimumProductPayableMinor = 3000;
  await mount(floor);
  seen.floor = await parity();
  const introduced = structuredClone(harbor);
  introduced.quote.acquisition.enabled = true;
  await mount(introduced);
  seen.introduced = await parity();
`);
    agree(seen.rows, 7);
    agree(seen.plans, 7);
    agree(seen.floor, 7);
    expect(seen.introduced.filter(row => row.offer).every(row => row.mode === 'one_time')).toBe(true);
    agree(seen.introduced, 4);
    expect(seen.sold.offers.map(offer => offer.availability)).toEqual(['OutOfStock', 'OutOfStock']);
  }, 95_000);
});
