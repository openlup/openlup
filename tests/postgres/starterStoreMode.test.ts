import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { connect, createServer, type Server } from 'node:net';
import { join, resolve } from 'node:path';
import { env as processEnvironment } from 'node:process';
import { pathToFileURL } from 'node:url';
import { Pool } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { StoreConfig } from '../../examples/neutral-store/shared/config.ts';
import { catalogInternalGtin } from '@openlup/platform/catalog';
import { closePostgres, dockerAvailable, postgresSetupTimeoutMs, postgresTeardownTimeoutMs, runPostgresContainer,
  waitForPostgresTcpReady, type PostgresContainer } from '../helpers/postgresContainer.js';

const source = resolve('examples/neutral-store');
const demoMarker = 'openlup-neutral-store-demo-v1', shopMarker = 'openlup-store-v1:test_store:shop-a';
// Trust authentication ignores it, so it only shows where an address leaks.
const urlSecret = 'synthetic-url-secret', keySecret = 'this text stands where a store keeps its quote key';
const credential = 'ab'.repeat(32);
const signText = 'Test store. No real payment is taken.';
const warningText = 'This store is not checked. Keep the current configuration.';

let container: PostgresContainer | undefined;
const pools: Pool[] = [], children: ChildProcess[] = [];
let scratch = '', app = '';
let store: typeof import('../../examples/neutral-store/owned/store.config.ts'), marker: typeof import('../../examples/neutral-store/host/demonstration-marker.ts'),
  installer: typeof import('../../examples/neutral-store/installation/install.ts');
const owner: Record<string, Pool> = {};

const pool = (database: string, role = 'postgres') => {
  const url = new URL(container!.connectionStringFor(database));
  url.username = role;
  const opened = new Pool({ connectionString: url.href, max: 2 });
  pools.push(opened);
  return opened;
};
const proxies: Server[] = [], ports: Record<string, number> = {};
/** Commands accept only the database name `neutral_store`. One port for each database puts its real name in the startup message. */
async function serveDatabase(database: string) {
  const proxy = createServer(socket => {
    const upstream = connect(container!.port, '127.0.0.1');
    for (const [from, to] of [[socket, upstream], [upstream, socket]] as const) { from.on('error', () => to.destroy()); from.on('close', () => to.destroy()); }
    socket.once('data', first => {
      const body = Buffer.from(first.subarray(4).toString('latin1').replace('database\0neutral_store\0', `database\0${database}\0`), 'latin1');
      const size = Buffer.alloc(4);
      size.writeInt32BE(body.length + 4);
      upstream.write(Buffer.concat([size, body]));
      socket.pipe(upstream);
      upstream.pipe(socket);
    });
  }).listen(0, '127.0.0.1');
  proxies.push(proxy);
  await once(proxy, 'listening');
  ports[database] = (proxy.address() as { port: number }).port;
}
const runtimeUrl = (database: string) => `postgresql://starter_runtime@127.0.0.1:${ports[database]}/neutral_store`;
const config = (id: string): StoreConfig => structuredClone(store.configurations[id]);
const comment = (database: string, text: string | null) =>
  owner.postgres!.query(`COMMENT ON DATABASE ${database} IS ${text === null ? 'NULL' : `'${text}'`}`);
const readMarker = async (database: string) => (await owner[database]!.query(marker.demonstrationMarkerQuery)).rows[0].marker;

/** Every row of every table, so any write changes it. */
async function digest(database: string): Promise<string> {
  const db = owner[database]!;
  const { rows } = await db.query(`SELECT format('%I.%I', schemaname, tablename) AS name FROM pg_tables
    WHERE schemaname NOT IN ('pg_catalog','information_schema') ORDER BY 1`);
  return JSON.stringify((await db.query(rows.map(({ name }) =>
    `SELECT '${name}' AS name, md5(coalesce(string_agg(row::text, ',' ORDER BY row::text), '')) AS rows FROM ${name} row`).join(' UNION ALL ') + ' ORDER BY name')).rows);
}

interface Result { code: number | null; stdout: string; stderr: string }
async function run(args: string[], environment: Record<string, string> = {}, cwd = app): Promise<Result> {
  const child = spawn(process.execPath, args, { cwd, env: { ...processEnvironment, PGPASSWORD: urlSecret, ...environment }, stdio: ['ignore', 'pipe', 'pipe'] });
  children.push(child);
  let stdout = '', stderr = '';
  child.stdout.on('data', data => { stdout += String(data); });
  child.stderr.on('data', data => { stderr += String(data); });
  const timer = setTimeout(() => child.kill('SIGKILL'), 60_000);
  const [code] = await once(child, 'close') as [number | null];
  clearTimeout(timer);
  return { code, stdout, stderr };
}
const lifecycle = (command: string, id: string, database: string, extra: string[] = [], cwd = app) =>
  run(['--experimental-strip-types', 'lifecycle.mjs', command, ...extra, '--configuration', id, '--database-url', runtimeUrl(database)], {}, cwd);
/** Commands inside the container read a mounted password and a fixed address. */
function mounted(database: string, args: string[], cwd = app) {
  writeFileSync(join(cwd, 'runtime-address'), runtimeUrl(database));
  return run(['--experimental-strip-types', 'lifecycle.mjs', ...args], { OPENLUP_STARTER_RUNTIME_CREDENTIAL: '1' }, cwd);
}

async function freePort() {
  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address() as { port: number };
  await new Promise<void>(done => { probe.close(() => done()); });
  return port;
}
function hostArguments(id: string, database: string, port: number) {
  const address = join(scratch, `address-${database}`);
  writeFileSync(address, runtimeUrl(database).replace('starter_runtime@', `starter_runtime:${urlSecret}@`), { mode: 0o600 });
  return ['--experimental-strip-types', 'host/server.ts', '--configuration', id, '--port', String(port),
    '--database-url-file', address, '--quote-acceptance-key-file', join(scratch, 'quote-key.json')];
}
async function refusedHost(id: string, database: string, code: string, cwd = app) {
  const before = await digest(database), port = await freePort();
  // A second host on the same port would fail if the refused one had opened it.
  const guard = createServer().listen(port, '127.0.0.1');
  await once(guard, 'listening');
  const result = await run(hostArguments(id, database, port), {}, cwd);
  await new Promise<void>(done => { guard.close(() => done()); });
  expect(result.code, result.stderr).not.toBe(0);
  expect(result.stdout).toBe('');
  expect(result.stderr).toMatch(new RegExp(`Error: ${code}\\nObserved: .+\\nCause: .+\\nFix: .+\\nRecheck: .+`, 'u'));
  expect(result.stderr).not.toContain('EADDRINUSE');
  noSecret(result);
  expect(await digest(database)).toBe(before);
  return result;
}
async function launchHost(id: string, database: string, cwd: string, extra: string[] = []) {
  const port = await freePort();
  const child = spawn(process.execPath, [...hostArguments(id, database, port), ...extra], { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
  children.push(child);
  let stdout = '', stderr = '';
  child.stdout.on('data', data => { stdout += String(data); });
  child.stderr.on('data', data => { stderr += String(data); });
  const exited = once(child, 'close');
  for (let attempt = 0; attempt < 300 && !stdout.includes('Neutral store local candidate'); attempt += 1) {
    if (child.exitCode !== null) throw new Error('store_host_start_failed ' + stderr.slice(-1500));
    await new Promise(done => { setTimeout(done, 100); });
  }
  return { port, base: `http://127.0.0.1:${port}`, output: () => ({ stdout, stderr }), stop: async () => { child.kill('SIGTERM'); await exited; } };
}
async function startHost(id: string, database: string, cwd = app) {
  const { base, output, stop } = await launchHost(id, database, cwd);
  const texts = await Promise.all(['/', '/account', '/api/config', '/no-such-page'].map(async path => (await fetch(base + path)).text()));
  const config = await fetch(base + '/api/config');
  const response = await fetch(base + '/api/actions/offer.validate', { method: 'POST',
    headers: { Origin: base, 'Content-Type': 'application/json', 'X-Starter-Request': '1', 'Idempotency-Key': randomUUID() },
    body: JSON.stringify({ cart: { schemaVersion: 1, configuration: store.configurations[id].id, mode: 'one_time', cadenceDays: null,
      lines: [{ sku: store.configurations[id].offer.products[0].sku, quantity: 1 }] } }) });
  const quote = await response.text();
  await stop();
  return { status: config.status, robots: config.headers.get('x-robots-tag'), quote: JSON.parse(quote) as { ok: boolean }, http: [...texts, quote].join('\n'), ...output() };
}
function noSecret(result: { stdout: string; stderr: string; http?: string }) {
  for (const secret of [urlSecret, keySecret, credential]) expect(result.stdout + result.stderr + (result.http ?? '')).not.toContain(secret);
}
/** Results are equal apart from the measured time. */
const steady = (stdout: string) => stdout.replace(/"runMs":\d+/gu, '"runMs":0');
const warnings = (stderr: string) => stderr.split('\n').filter(line => line.startsWith('warning: '));

/** Copy the application once more and change one owned file. */
function variant(name: string, file: string, change: (text: string) => string) {
  const target = join(scratch, name);
  if (existsSync(target)) return target;
  mkdirSync(target);
  for (const path of ['host', 'shared', 'owned', 'installation', 'templates', 'client', 'lifecycle.mjs', 'lifecycle-refusals.mjs', 'browser-groups.mjs',
    'client-unit.mjs', 'package.json', 'index.html', 'dist', 'node_modules', 'public']) {
    if (existsSync(join(app, path))) cpSync(join(app, path), join(target, path), { recursive: true, verbatimSymlinks: true });
  }
  writeFileSync(join(target, file), change(readFileSync(join(target, file), 'utf8')));
  return target;
}
const adapter = `{
  capabilities: { providerKind: 'card_gateway', captureFlows: [{ kind: 'card_payment', handoff: 'client-confirmed', methodFamilies: ['card'] }],
    requiresStoredMandateEvidence: false, assessMandate: () => ({ chargeable: true }), unattendedChargeFlow: 'off_session_payment',
    payerContext: { requiresPayerBlock: false, customerRefFallsBackToContactEmail: false },
    methodHealth: { requiresCustomerRef: true, requiredMethodKind: null, requiresPayerContact: false },
    terminalOutcomeReporting: { kind: 'status_field', silenceBecomesSuspectAfterMinutes: 360 }, mandateUpsertIsSubscriptionScoped: false,
    supportedCurrencies: ['USD', 'XTS'], unattended: 'supported', readback: 'supported', close: 'unsupported', exactAbsence: 'unsupported',
    refundObservation: 'supported', refundCreate: 'unsupported', authorizationCaptureSplit: 'unsupported' },
  attemptPort: { validateInput() {}, async execute() { throw new Error('provider_called'); } },
  verifyPort: { async verifyAndNormalize() { return { kind: 'refusal', reason: 'signature' }; } },
  readbackPort: { async readPayment() { throw new Error('provider_called'); } },
}`;
const mounts = {
  ownedPaymentAdapters: () => variant('owned-adapter', 'owned/payment-rail.ts', text => text.replace(
    'export const ownedPaymentAdapters: readonly PaymentAdapter[] = [];', `export const ownedPaymentAdapters = [${adapter}] as unknown as readonly PaymentAdapter[];`)),
  paymentAdapter: () => variant('slot-adapter', 'owned/host-mount.ts', text => text.replace(
    'export const providerBindings = undefined;', `export const providerBindings = { paymentAdapter: ${adapter} };`)),
  paymentRailMode: () => variant('live-rail', 'owned/host-mount.ts', text => text.replace(
    'export const providerBindings = undefined;', "export const providerBindings = { paymentRailMode: 'live' };")),
};

/** The installer uses the socket inside the database container. Send the same calls over TCP and record the statements. */
function bootstrap(id: string, seed = true) {
  const script = `import pg from 'pg';
    const connect = pg.Client.prototype.connect, query = pg.Client.prototype.query;
    pg.Client.prototype.connect = function (...args) {
      if (this.host?.startsWith('/')) { this.host = '127.0.0.1'; this.port = ${container!.port}; }
      return connect.apply(this, args);
    };
    pg.Client.prototype.query = function (...args) {
      if (typeof args[0] === 'string' && args[0].startsWith('COMMENT ON DATABASE')) process.stderr.write('wrote ' + args[0] + '\\n');
      return query.apply(this, args);
    };
    const { bootstrapDemonstration, installDemonstration } = await import('./installation/install.ts');
    const { selectConfiguration } = await import('./owned/store.config.ts');
    try { const config = selectConfiguration(${JSON.stringify(id)});
      if (${seed}) await installDemonstration(config, bootstrapDemonstration); else await (await bootstrapDemonstration(config)).close(); }
    catch (error) { process.stderr.write(error.message + '\\n' + (error.cause?.stack ?? '') + '\\n'); process.exitCode = 2; }
    process.exit(process.exitCode ?? 0);`;
  return run(['--experimental-strip-types', '--input-type=module', '-e', script]);
}

async function queuePaidMail(database: string, currency: string, country: string) {
  const client = randomUUID(), order = randomUUID(), db = await owner[database]!.connect();
  try {
    await db.query("INSERT INTO public.clients(id,email,first_name,country) VALUES($1,$2,'Example',$3)", [client, `${client}@example.test`, country]);
    await db.query('BEGIN');
    await db.query(`INSERT INTO public.commerce_orders(id,client_id,currency_code,total_amount_minor,metadata) VALUES($1,$2,$3,2400,$4)`,
      [order, client, currency, { orderDraftSnapshot: { context: { mode: 'one_time' }, totals: { subtotalGross: { amountMinor: 2400 } }, lines: [{ title: 'Item' }] } }]);
    await db.query(`INSERT INTO public.commerce_order_items(order_id,line_ordinal,quantity,unit_amount_minor,line_amount_minor) VALUES($1,1,2,1200,2400)`, [order]);
    await db.query("UPDATE public.commerce_orders SET status='paid',paid_at=now() WHERE id=$1", [order]);
    await db.query('COMMIT');
  } catch (error) { await db.query('ROLLBACK'); throw error; } finally { db.release(); }
}

beforeAll(async () => {
  if (!await dockerAvailable()) throw new Error('Store mode proof requires Docker PostgreSQL');
  mkdirSync(join(source, '.context'), { recursive: true });
  scratch = mkdtempSync(join(source, '.context/store-mode-'));
  app = join(scratch, 'app');
  mkdirSync(app);
  for (const path of ['host', 'shared', 'owned', 'installation', 'templates', 'client', 'index.html', 'public', 'lifecycle.mjs', 'lifecycle-refusals.mjs', 'browser-groups.mjs', 'client-unit.mjs', 'package.json'])
    if (existsSync(join(source, path))) cpSync(join(source, path), join(app, path), { recursive: true });
  symlinkSync(resolve('node_modules'), join(app, 'node_modules'), 'dir');
  mkdirSync(join(app, '.context/catalogue-builds'), { recursive: true });
  mkdirSync(join(app, 'dist'), { recursive: true });
  writeFileSync(join(app, 'dist/index.html'), '<!doctype html><html lang="en"><head><title>Shop</title></head><body><div id="app"></div></body></html>');
  writeFileSync(join(scratch, 'quote-key.json'), JSON.stringify({ current: keySecret }), { mode: 0o600 });
  writeFileSync(join(scratch, 'runtime-password'), credential + '\n', { mode: 0o444 });
  const configPath = join(app, 'owned/store.config.ts');
  writeFileSync(configPath, readFileSync(configPath, 'utf8') + `
const testStore = (id: string, enabled = false) => { const { mode: _mode, ...base } = structuredClone(configurations.supplements!);
  configurations[id === 'shop-a' && enabled ? 'shop-a-renewal' : id] = { ...base, id, mode: 'test_store',
    features: { ...base.features, acquisition: false }, renewal: { ...base.renewal, enabled } }; };
testStore('shop-a'); testStore('shop-a', true); testStore('shop-b');
configurations['demo-renewal'] = { ...structuredClone(configurations.supplements!), renewal: { ...structuredClone(configurations.supplements!.renewal), enabled: true } };
{ const { mode: _mode, ...earlier } = structuredClone(configurations.supplements!);
  configurations.earlier = { ...earlier, legal: { ...earlier.legal, demoOnly: true } }; }
`);
  const reader = join(app, 'host/runtime-database.ts');
  writeFileSync(reader, readFileSync(reader, 'utf8')
    .replace("import { randomBytes } from 'node:crypto';", "import { randomBytes } from 'node:crypto';\nimport { existsSync as addressExists, readFileSync as readAddress } from 'node:fs';")
    .replace("runtimeUrl = 'postgresql://starter_runtime@database:5432/neutral_store'", "runtimeUrl = addressExists('runtime-address') ? readAddress('runtime-address', 'utf8') : 'postgresql://starter_runtime@database:5432/neutral_store'")
    .replace("'/run/secrets/starter_runtime_password'", JSON.stringify(join(scratch, 'runtime-password'))));
  const load = (path: string) => import(/* @vite-ignore */ pathToFileURL(join(app, path)).href);
  store = await load('owned/store.config.ts');
  marker = await load('host/demonstration-marker.ts');
  installer = await load('installation/install.ts');

  container = await runPostgresContainer({ name: `starter-store-mode-${process.pid}`, password: 'synthetic-conformance',
    runOptions: ['-e', 'POSTGRES_HOST_AUTH_METHOD=trust'], tmpfsSizeMb: 1024 });
  if (!await waitForPostgresTcpReady(container.connectionString)) throw new Error('Store mode PostgreSQL unavailable');
  owner.postgres = pool('postgres');
}, postgresSetupTimeoutMs);

afterAll(async () => {
  for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  for (const proxy of proxies) proxy.close();
  await closePostgres(container, pools);
  if (scratch) rmSync(scratch, { recursive: true, force: true });
}, postgresTeardownTimeoutMs);

it('the local bootstrap marks a new test store once and never changes a marker', async () => {
  const runs = await Promise.all([bootstrap('shop-a', false), bootstrap('shop-a', false)]);
  for (const result of runs) expect(result.code, result.stderr).toBe(0);
  expect(runs.flatMap(result => result.stderr.match(/^wrote .+$/gmu) ?? [])).toEqual([`wrote COMMENT ON DATABASE neutral_store IS '${shopMarker}'`]);
  await owner.postgres!.query('CREATE DATABASE demo TEMPLATE neutral_store OWNER starter_install');
  await owner.postgres!.query('CREATE DATABASE brief TEMPLATE neutral_store OWNER starter_install');
  owner.neutral_store = pool('neutral_store', 'starter_install');
  expect(await readMarker('neutral_store')).toBe(shopMarker);
  // Every installed store can send a parcel by hand, not only a demo.
  expect((await owner.neutral_store.query("SELECT provider_type, routable FROM public.fulfillment_ports WHERE port_key='starter-manual'")).rows)
    .toEqual([{ provider_type: 'manual', routable: true }]);
  const repeated = await bootstrap('shop-a');
  expect(repeated.code, repeated.stderr).toBe(0);
  expect(repeated.stderr).not.toContain('wrote ');
  // The fictional address list belongs to a demo.
  expect((await owner.neutral_store.query('SELECT count(*)::int AS n FROM acquisition_private.address_references')).rows).toEqual([{ n: 0 }]);
  const before = await digest('neutral_store');
  for (const id of ['supplements', 'shop-b']) {
    const foreign = await bootstrap(id);
    expect(foreign.code, id).toBe(2);
    expect(foreign.stderr).toMatch(/^store_mode_mismatch\n/u);
    expect(foreign.stderr).not.toContain('wrote ');
  }
  expect(await readMarker('neutral_store')).toBe(shopMarker);
  expect(await digest('neutral_store')).toBe(before);

  // The demo and its unmarked copy hold the rows of the shipped configuration.
  await comment('demo', demoMarker);
  owner.demo = pool('demo', 'starter_install');
  const connection = await owner.demo.connect();
  try { await installer.applyDemoSeed(config('supplements'), { connection, installRole: 'starter_install', runtimeRole: 'starter_runtime', close: async () => {} }); }
  finally { connection.release(); }
  await owner.demo.end();
  await owner.postgres!.query('CREATE DATABASE unmarked TEMPLATE demo OWNER starter_install');
  await owner.postgres!.query('CREATE DATABASE pairs OWNER starter_install');
  for (const name of ['demo', 'unmarked', 'pairs', 'brief']) owner[name] = pool(name, 'starter_install');
  for (const name of ['neutral_store', 'demo', 'unmarked']) await serveDatabase(name);
}, 240_000);

it('a store from a brief fills its database once with only its own products and refuses the database of another store', async () => {
  const { checkStoreBrief } = await import('@openlup/platform/lifecycle');
  const file = join(scratch, 'brief.json');
  const product = (slug: string, price: string, subscribable: boolean) => ({ slug, sku: slug.toUpperCase(), name: slug, description: 'Text.', details: 'Text.',
    contents: '60 capsules', price, subscribable, stock: 25, netWeightG: 90 });
  writeFileSync(file, JSON.stringify({ format: 'openlup.brief/v1', store: { id: 'northleaf', mode: 'demo' },
    brand: { name: 'Northleaf', strapline: 'Text', description: 'Text', supportEmail: 'help@northleaf.example',
      colors: { ink: '#14231b', paper: '#fbfaf6', accent: '#1f6b45', accentInk: '#ffffff', border: '#d9ddd3' }, hero: { alt: 'Text', title: 'Text', body: 'Text' } },
    market: { country: 'US', currency: 'USD', locale: 'en', timezone: 'America/New_York' },
    products: [product('magnesium', '29.00', true), product('shaker', '12.00', false)],
    plans: { cadencesDays: [30, 60], defaultCadenceDays: 30, discountPercent: '10' }, shipping: { flat: '5.00', freeFrom: '50.00' },
    tax: { mode: 'not_calculated_test_only' }, providers: { payments: 'simulator', email: 'capture', tax: 'none', shipping: 'manual' }, target: { kind: 'local' } }));
  const report = await checkStoreBrief({ briefPath: file, recheck: 'test' });
  if (report.status !== 'valid') throw new Error(JSON.stringify(report.findings));
  report.brief.products.forEach((item, index) => { item.gtin = catalogInternalGtin(index + 1); });
  const brief = store.configurationFromBrief(report.brief, '0123456789abcdef');
  const briefMarker = 'openlup-store-v1:demo:northleaf:0123456789abcdef';
  const seed = async (database: string, config: StoreConfig = brief) => {
    const connection = await owner[database]!.connect();
    try { await installer.applyDemoSeed(config, { connection, installRole: 'starter_install', runtimeRole: 'starter_runtime', close: async () => {} }); }
    finally { connection.release(); }
  };
  const before = await digest('demo');
  await expect(seed('demo')).rejects.toMatchObject({ code: 'store_mode_mismatch' });
  expect(await digest('demo')).toBe(before);

  await comment('brief', briefMarker);
  await seed('brief');
  expect((await owner.brief!.query('SELECT sku, sellable_in_subscription FROM public.catalog_skus ORDER BY sku')).rows)
    .toEqual([{ sku: 'MAGNESIUM', sellable_in_subscription: true }, { sku: 'SHAKER', sellable_in_subscription: false }]);
  expect((await owner.brief!.query('SELECT 1 FROM public.commerce_promotion_definitions')).rows).toEqual([]);
  const installed = await digest('brief');
  await seed('brief');
  expect(await digest('brief')).toBe(installed);
  // Neither the shipped demo nor a brief with the same ID and other products may install here.
  for (const other of [Object.values(store.configurations)[0]!, store.configurationFromBrief(report.brief, 'fedcba9876543210')])
    await expect(seed('brief', other)).rejects.toMatchObject({ code: 'store_mode_mismatch' });
  expect(await digest('brief')).toBe(installed);
}, 120_000);

it('only the marker of this configuration passes the check', async () => {
  const runtime = pool('pairs', 'starter_runtime');
  const legacyPasses = ['unmarked', 'empty', 'unknown', 'extra space', 'bad id'];
  const markers: Record<string, string | null> = { demo: demoMarker, 'shop-a': shopMarker, 'shop-b': 'openlup-store-v1:test_store:shop-b',
    live: 'openlup-store-v1:live:shop-a', unmarked: null, empty: '', unknown: 'a customer database', 'extra space': shopMarker + ' ', 'bad id': 'openlup-store-v1:test_store:Shop A' };
  for (const [name, text] of Object.entries(markers)) {
    await comment('pairs', text);
    for (const id of ['supplements', 'shop-a', 'shop-b', 'earlier']) {
      const passes = name === id || (name === 'demo' && ['supplements', 'earlier'].includes(id)) || (id === 'earlier' && legacyPasses.includes(name));
      const code = legacyPasses.includes(name) ? 'store_marker_missing' : 'store_mode_mismatch';
      const checked = marker.assertStoreDatabase(runtime, config(id)).then(() => 'passes', (error: { code: string }) => error.code);
      expect(await checked, `${name} for ${id}`).toBe(passes ? 'passes' : code);
    }
  }
});

it('each seed refuses the database of the other mode without a write', async () => {
  for (const [id, database] of [['supplements', 'neutral_store'], ['shop-a', 'demo'], ['shop-b', 'neutral_store']] as const) {
    const before = await digest(database), connection = await owner[database]!.connect();
    try {
      await expect(installer.applyDemoSeed(config(id), { connection, installRole: 'starter_install', runtimeRole: 'starter_runtime', close: async () => {} }))
        .rejects.toMatchObject({ code: 'store_mode_mismatch' });
    } finally { connection.release(); }
    expect(await digest(database)).toBe(before);
  }
}, 60_000);

it('the host never opens its port on another or an unmarked database', async () => {
  await refusedHost('shop-a', 'demo', 'store_mode_mismatch');
  await refusedHost('supplements', 'neutral_store', 'store_mode_mismatch');
  await refusedHost('shop-a', 'unmarked', 'store_marker_missing');
  await refusedHost('supplements', 'unmarked', 'store_marker_missing');
  // A configuration of an earlier release stops on a store marker, and never listens.
  await refusedHost('earlier', 'neutral_store', 'store_mode_mismatch');
  await comment('unmarked', 'openlup-store-v1:live:supplements');
  await refusedHost('earlier', 'unmarked', 'store_mode_mismatch');
  await comment('unmarked', null);

  const shop = await startHost('shop-a', 'neutral_store');
  expect(shop).toMatchObject({ status: 200, robots: 'noindex, nofollow', quote: { ok: true } });
  expect(shop.http.split(signText)).toHaveLength(4);
  const demo = await startHost('supplements', 'demo');
  expect(demo).toMatchObject({ status: 200, robots: null, quote: { ok: true } });
  expect(demo.http).not.toContain(signText);
  for (const host of [shop, demo]) { expect(warnings(host.stderr)).toEqual([]); noSecret(host); }
}, 240_000);

const operatorCommands: [string, string[]][] = [['care', []], ['renewal', []], ['checkout-recovery', []], ['mail-status', []], ['mail-reconcile', []],
  ['order-evidence', ['00000000-0000-4000-8000-000000000001']], ['activation-gaps', []], ['repair-activation', ['00000000-0000-4000-8000-000000000001']]];

it('every scheduled, operator and settings command refuses another database before its first write', async () => {
  const before = await digest('demo');
  for (const [command, extra] of operatorCommands) {
    const refused = await lifecycle(command, 'shop-a', 'demo', extra);
    expect(refused.code, command + refused.stderr).toBe(2);
    expect(refused.stdout, command).toBe('');
    expect(refused.stderr, command).toMatch(/^store_mode_mismatch\nObserved: .+\nCause: .+\nFix: .+\nRecheck: .+\n$/u);
    noSecret(refused);
    const own = await lifecycle(command, 'shop-a', 'neutral_store', extra);
    expect(own.stderr, command).not.toMatch(/store_m/u);
    // Mail reconciliation needs the test mail mode, so here it answers with its own refusal.
    if (!extra.length && command !== 'mail-reconcile') expect(own.code, command + own.stderr).toBe(0);
  }
  for (const args of [['show', 'inventory_renewal_protection'], ['preview', 'inventory_renewal_protection', '--file', 'absent.json']]) {
    const refused = await mounted('demo', ['settings', ...args, '--configuration', 'shop-a']);
    expect(refused.code, refused.stderr).toBe(2);
    expect(refused.stdout).toBe('');
    expect(refused.stderr).toMatch(/^store_mode_mismatch\n/u);
    noSecret(refused);
  }
  // Without the flag the command uses the default configuration, and so does the check.
  expect((await mounted('neutral_store', ['settings', 'show', 'inventory_renewal_protection'])).stderr).toMatch(/^store_mode_mismatch\n/u);
  expect(await digest('demo')).toBe(before);
  for (const [id, database] of [['shop-a', 'neutral_store'], ['supplements', 'demo']] as const) {
    const shown = await mounted(database, ['settings', 'show', 'inventory_renewal_protection', '--configuration', id, '--json']);
    expect(shown.code, shown.stderr + shown.stdout).toBe(0);
    expect(shown.stderr).toBe('');
  }
}, 300_000);

it('catalogue apply finds its target only in the database of the configuration', async () => {
  const { composeOperatorCapabilities } = await import(/* @vite-ignore */ pathToFileURL(join(app, 'host/operator-composition.ts')).href);
  const { createPostgresRoleFreeTransactionLane } = await import('@openlup/platform/data');
  for (const [database, id, marked] of [['neutral_store', 'shop-a', true], ['neutral_store', 'supplements', false],
    ['demo', 'supplements', true], ['demo', 'shop-a', false], ['demo', 'earlier', true], ['unmarked', 'shop-a', false]] as const) {
    const lane = createPostgresRoleFreeTransactionLane({ connectionString: runtimeUrl(database) });
    const composed = composeOperatorCapabilities({ executor: {}, publication: lane, connectionString: runtimeUrl(database) });
    try {
      const answer = await composed.actions['catalogue.demoTarget']({}, { config: config(id) });
      expect(answer, `${id} on ${database}`).toMatchObject({ ok: true, value: { marked } });
    } finally { await Promise.all([composed.close(), lane.close()]); }
  }
});

it('container start refuses another database before it creates the quote key', async () => {
  const key = join(app, '.context/quote-acceptance-keyring.json');
  for (const [id, database, code] of [['shop-a', 'demo', 'store_mode_mismatch'], ['earlier', 'neutral_store', 'store_mode_mismatch'],
    ['shop-a', 'unmarked', 'store_marker_missing'], ['earlier', 'unmarked', 'starter_seed_demonstration_database_required']] as const) {
    const refused = await run(['--experimental-strip-types', 'lifecycle.mjs', 'serve-demo', '--configuration', id, '--port', String(await freePort()),
      '--listen', '127.0.0.1', '--database-url', runtimeUrl(database)]);
    expect(refused.code, refused.stderr).toBe(2);
    expect(refused.stderr).toMatch(new RegExp(`^${code}\n`, 'u'));
    expect(existsSync(key)).toBe(false);
    noSecret(refused);
  }
});

it('a configuration of an earlier release keeps working with one warning for each finding', async () => {
  const quiet = await startHost('earlier', 'demo');
  expect(warnings(quiet.stderr)).toEqual([]);
  // The printed fix says to keep the configuration, so a second start must behave the same.
  for (let start = 0; start < 2; start += 1) {
    const unmarked = await startHost('earlier', 'unmarked');
    expect(unmarked).toMatchObject({ status: 200, robots: null, quote: { ok: true } });
    expect(warnings(unmarked.stderr)).toEqual([expect.stringMatching(/^warning: store_marker_missing\. Observed: .+ Fix: .+ Recheck: .+$/u)]);
    expect(unmarked.stderr).toContain(warningText);
    expect(unmarked.http + unmarked.stdout).not.toMatch(/store_marker_missing|not checked/u);
    noSecret(unmarked);
  }
  for (const [command, extra] of operatorCommands) {
    const known = await lifecycle(command, 'earlier', 'demo', extra), unmarked = await lifecycle(command, 'earlier', 'unmarked', extra);
    expect(warnings(known.stderr), command).toEqual([]);
    expect(warnings(unmarked.stderr), command).toHaveLength(1);
    expect(unmarked.code, command + unmarked.stderr).toBe(known.code);
    expect(steady(unmarked.stdout), command).toBe(steady(known.stdout));
    if (!extra.length) JSON.parse(unmarked.stdout);
    noSecret(unmarked);
  }
  const settings = ['settings', 'show', 'inventory_renewal_protection', '--configuration', 'earlier', '--json'];
  const known = await mounted('demo', settings), unmarked = await mounted('unmarked', settings);
  expect(unmarked.code, unmarked.stderr).toBe(0);
  expect(unmarked.stdout).toBe(known.stdout);
  expect(warnings(known.stderr)).toEqual([]);
  expect(warnings(unmarked.stderr)).toHaveLength(1);

  for (const mount of [mounts.ownedPaymentAdapters, mounts.paymentAdapter]) {
    const cwd = mount(), host = await startHost('earlier', 'unmarked', cwd);
    expect(host.status).toBe(200);
    expect(warnings(host.stderr).map(line => line.split('.')[0]).sort()).toEqual(['warning: payment_test_key_required', 'warning: store_marker_missing']);
    expect(host.http + host.stdout).not.toMatch(/payment_test_key_required/u);
    const renewal = await lifecycle('renewal', 'earlier', 'demo', [], cwd);
    expect(renewal.code, renewal.stderr).toBe(0);
    expect(warnings(renewal.stderr)).toEqual([expect.stringMatching(/^warning: payment_test_key_required\./u)]);
    JSON.parse(renewal.stdout);
  }
}, 420_000);

// Runs before the next test adds paid orders without a provider record, because a price change checks recent paid orders.
it('catalogue apply publishes a product in a test store', async () => {
  const actor = randomUUID(), email = 'operator@example.test';
  await owner.neutral_store!.query("INSERT INTO public.platform_human_principals(principal_id,email) VALUES($1,$2)", [actor, email]);
  await owner.neutral_store!.query(`INSERT INTO public.platform_human_memberships(principal_id,role,membership_state,membership_provenance,membership_accepted_at)
    VALUES($1,'admin','active','legacy',now())`, [actor]);
  const { starterCatalogue } = await import(/* @vite-ignore */ pathToFileURL(join(app, 'host/editor-catalogue.ts')).href) as typeof import('../../examples/neutral-store/host/editor-catalogue.ts');
  const { version } = starterCatalogue().current!;
  const grams = (unscaled: string) => ({ dimension: 'mass', unit: 'openlup:g', unscaled, scale: 0 });
  const product = { draftId: randomUUID(), basePrices: { 'FIELD-NOTEBOOK': 1900 },
    product: { namespace: 'starter', type: { key: 'starter:item', version }, slug: 'field-notebook', name: 'Field notebook', presentation: { title: 'Field notebook' },
      skus: [{ code: 'FIELD-NOTEBOOK', title: 'Notebook', options: {}, netContent: grams('100'), grossMass: grams('120'),
        identifiers: [{ scheme: 'gs1:gtin', issuer: 'starter:internal', value: catalogInternalGtin(204), packagingLevel: 'unit' }],
        sell: { oneTime: true, subscription: false }, logisticsRef: 'starter:fulfilment/notebook' }] } };
  const cwd = variant('catalogue', 'owned/catalogue.ts', text => `${text}\nexport const catalogueProduct = ${JSON.stringify(product)};\n`);
  // The host reads the rules build that the installer wrote.
  cpSync(join(app, '.context/catalogue-builds'), join(cwd, '.context/catalogue-builds'), { recursive: true });
  // The command reads its answers from a terminal. Pipes stand in for it here; nothing else is replaced.
  const terminal = join(scratch, 'terminal.mjs');
  writeFileSync(terminal, "for (const stream of [process.stdin, process.stderr]) Object.defineProperty(stream, 'isTTY', { value: true });");
  const mailbox = join(cwd, '.context/captured-messages/identity.jsonl');
  const host = await launchHost('shop-a', 'neutral_store', cwd,
    ['--catalogue-publication-password-file', join(app, '.context/catalogue-builds/.publication-password')]);
  const apply = async (id: string) => {
    const child = spawn(process.execPath, ['--import', terminal, 'lifecycle.mjs', 'catalogue', 'apply', '--configuration', id, '--json'],
      { cwd, env: { ...processEnvironment, OPENLUP_STARTER_PORT: String(host.port) } });
    children.push(child);
    let stdout = '', stderr = '', read = 0;
    child.stdout.on('data', data => { stdout += String(data); });
    child.stderr.on('data', data => {
      stderr += String(data);
      for (const [prompt] of stderr.slice(read).matchAll(/Email for .+?: |Operator token \(hidden\): |Type approve: /gu)) {
        read = stderr.indexOf(prompt, read) + prompt.length;
        const mail = () => JSON.parse(readFileSync(mailbox, 'utf8').trim().split('\n').at(-1)!) as { token: string };
        // The command starts to listen right after it prints the hidden prompt.
        setTimeout(() => child.stdin.write((prompt.startsWith('Email') ? email : prompt.startsWith('Operator') ? mail().token : 'approve') + '\n'), 500);
      }
    });
    const timer = setTimeout(() => child.kill('SIGKILL'), 90_000);
    const [code] = await once(child, 'close') as [number | null];
    clearTimeout(timer);
    return { code, stderr, report: JSON.parse(stdout) as { state: string; receipts: { stage: string; outcome: string }[]; findings: { code: string }[] } };
  };
  try {
    const foreign = await apply('shop-b');
    expect(foreign).toMatchObject({ code: 2, report: { findings: [{ code: 'starter_seed_demonstration_database_required' }] } });
    const applied = await apply('shop-a');
    expect(applied.code, applied.stderr + JSON.stringify(applied.report)).toBe(0);
    expect(applied.report).toMatchObject({ state: 'satisfied', findings: [] });
    expect(applied.report.receipts.map(({ stage }) => stage)).toEqual(expect.arrayContaining(['release.publish', 'price.apply', 'activation.publish']));
    expect((await owner.neutral_store!.query("SELECT status FROM public.catalog_skus WHERE sku='FIELD-NOTEBOOK'")).rows).toEqual([{ status: 'active' }]);
    expect(await readMarker('neutral_store')).toBe(shopMarker);
  } finally { await host.stop(); }

  // The guide then lets the owner add the published product to the store configuration. The next `up` must accept it.
  const extended = config('shop-a'), first = extended.offer.products[0]!;
  const listed = { ...structuredClone(first), sku: 'FIELD-NOTEBOOK', slug: 'field-notebook', title: 'Field notebook', unitPrice: { ...first.unitPrice, amountMinor: 1900 },
    physical: { netContent: grams('100') as typeof first.physical.netContent, primaryUnitIdentifier: { scheme: 'gs1:gtin', issuer: 'starter:internal', value: catalogInternalGtin(204) } as typeof first.physical.primaryUnitIdentifier } };
  extended.offer = { ...extended.offer, products: [...extended.offer.products, listed] };
  extended.purchase.stock.quantities['FIELD-NOTEBOOK'] = 25;
  const { classic } = extended.subscriptionOffers;
  extended.subscriptionOffers = { ...extended.subscriptionOffers, classic: { ...classic, bySku: { ...classic.bySku, 'FIELD-NOTEBOOK': classic.bySku[first.sku]! } } };
  extended.subscriptionEditing = (await import('../../examples/neutral-store/owned/subscription-editing.ts')).subscriptionEditing(extended.offer.products, extended.subscriptionOffers);
  const published = async () => (await owner.neutral_store!.query(`SELECT to_jsonb(s) AS sku, to_jsonb(p) AS product,
    (SELECT jsonb_agg(to_jsonb(e) ORDER BY e.id) FROM public.price_entries e WHERE e.variant_id=s.id) AS prices
    FROM public.catalog_skus s JOIN public.catalog_products p ON p.id=s.product_id WHERE s.sku LIKE 'FIELD-NOTEBOOK%'`)).rows;
  // The operator counted the published product, so its stock is no longer the declared quantity.
  await owner.neutral_store!.query(`INSERT INTO public.fulfillment_stock_current(source_key,sku,total_quantity,for_sale_quantity,reserved_unavailable_quantity,
    inventory_class,last_synced_at,stale_after,sync_run_id,idempotency_key,operation_fingerprint)
    VALUES('starter-demo:shop-a','FIELD-NOTEBOOK',3,3,0,'sellable',now(),now()+interval '1 day','operator','count-1','count-1')
    ON CONFLICT (source_key,sku) DO UPDATE SET total_quantity=3,for_sale_quantity=3`);
  const before = await published(), others = async () => (await owner.neutral_store!.query("SELECT id,sku FROM public.catalog_skus WHERE sku NOT LIKE 'FIELD-NOTEBOOK%' ORDER BY id")).rows;
  const seeded = await others();
  expect(before).toHaveLength(1);
  const up = async () => {
    const connection = await owner.neutral_store!.connect();
    try {
      await installer.applyDemoSeed(extended, { connection, installRole: 'starter_install', runtimeRole: 'starter_runtime', close: async () => {} });
    } finally { connection.release(); }
    expect(await published()).toEqual(before);
    expect(await others()).toEqual(seeded);
  };
  await up(); await up();
  const stock = async () => (await owner.neutral_store!.query("SELECT for_sale_quantity::int AS quantity FROM public.fulfillment_stock_current WHERE sku='FIELD-NOTEBOOK'")).rows;
  expect(await stock()).toEqual([{ quantity: 3 }]);

  // Its first order sells from the counted stock and leaves the count as it is.
  const shop = await launchHost('shop-a', 'neutral_store', variant('listed', 'owned/store.config.ts',
    text => `${text}\nconfigurations['shop-a'] = ${JSON.stringify(extended)};\n`));
  try {
    const act = async (action: string, input: object) => (await fetch(`${shop.base}/api/actions/${action}`, { method: 'POST',
      headers: { Origin: shop.base, 'Content-Type': 'application/json', 'X-Starter-Request': '1', 'Idempotency-Key': randomUUID() }, body: JSON.stringify(input) })).json();
    const order = { configuration: 'shop-a', locale: 'en', country: extended.market.country, termsAccepted: true, termsRevision: extended.legal.revision,
      email: 'notebook@example.test', firstName: 'Example', lastName: 'Buyer', phone: '00000', line1: '1 Example Lane', city: 'Example', postalCode: '00000',
      acquisitionCapability: 'subscription-acquisition.v1',
      cart: { schemaVersion: 1, configuration: 'shop-a', mode: 'one_time', cadenceDays: null, lines: [{ sku: 'FIELD-NOTEBOOK', quantity: 1 }] } };
    const quote = await act('offer.validate', order);
    expect(quote).toMatchObject({ ok: true, value: { lines: [{ sku: 'FIELD-NOTEBOOK', unitMinor: 1900 }] } });
    expect(await act('checkout.create', { ...order, ...quote.value.renewalNotice, quoteAcceptance: quote.value.quoteAcceptance, expectedTotal: quote.value.expectedTotal }), shop.output().stderr)
      .toMatchObject({ ok: true });
  } finally { await shop.stop(); }
  expect(await stock()).toEqual([{ quantity: 3 }]);
  // Without a stock row the installer records the configured quantity, also for a published product.
  await owner.neutral_store!.query("DELETE FROM public.fulfillment_stock_current WHERE sku='FIELD-NOTEBOOK'");
  await up();
  expect(await stock()).toEqual([{ quantity: 25 }]);
}, 240_000);

it('an explicit mode refuses every ready-made payment adapter before mail or a provider call', async () => {
  const { market } = store.configurations['shop-a'];
  await queuePaidMail('neutral_store', market.currency, market.country);
  await queuePaidMail('demo', market.currency, market.country);
  for (const mount of Object.values(mounts)) {
    const cwd = mount();
    for (const [id, database] of [['shop-a', 'neutral_store'], ['supplements', 'demo']] as const) {
      const host = await refusedHost(id, database, 'payment_test_key_required', cwd);
      expect(host.stderr).not.toContain('provider_called');
      for (const configuration of id === 'shop-a' ? ['shop-a', 'shop-a-renewal'] : ['supplements', 'demo-renewal']) {
        const before = await digest(database), renewal = await lifecycle('renewal', configuration, database, [], cwd);
        expect(renewal.code, renewal.stderr).toBe(2);
        expect(renewal.stdout).toBe('');
        expect(renewal.stderr).toMatch(/^payment_test_key_required\nObserved: .+\nCause: .+\nFix: .+\nRecheck: .+\n$/u);
        expect(await digest(database), configuration).toBe(before);
      }
    }
  }
  // Without an adapter the same command sends the queued mail, with the sign in a test store only.
  for (const [id, database, signed] of [['shop-a', 'neutral_store', true], ['supplements', 'demo', false]] as const) {
    const cwd = mkdtempSync(join(scratch, 'mail-'));
    const sent = await run(['--experimental-strip-types', join(app, 'lifecycle.mjs'), 'renewal', '--configuration', id, '--database-url', runtimeUrl(database)], {}, cwd);
    expect(sent.code, sent.stderr).toBe(0);
    expect(JSON.parse(sent.stdout).paidMail).toMatchObject({ claimed: 1, processed: 1 });
    const { readdirSync } = await import('node:fs');
    const mailbox = [cwd, app].map(root => join(root, '.context/captured-messages')).find(existsSync)!;
    const mails = readdirSync(mailbox).map(name => JSON.parse(readFileSync(join(mailbox, name), 'utf8')).record as { body: string });
    expect(mails).toHaveLength(1);
    expect(mails[0]!.body.startsWith(signText + '\n')).toBe(signed);
    rmSync(mailbox, { recursive: true });
  }
  // An explicit store admitted with the simulator must not select a later payment binding.
  const late = variant('late-adapter', 'owned/host-mount.ts', text => text.replace(
    'export const providerBindings = undefined;', `let admitted = false;
    export const providerBindings = { get paymentAdapter() {
      if (admitted) return { get capabilities() { throw new Error('late_adapter_selected'); } };
      admitted = true;
      return undefined;
    } };`));
  const result = await lifecycle('renewal', 'shop-a-renewal', 'neutral_store', [], late);
  expect(result.code, result.stderr).toBe(0);
}, 420_000);
