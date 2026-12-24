/**
 * Explicit composition of the storefront purchase-continuation controller, from
 * the built package, with the neutral starter's real host over a disposable
 * PostgreSQL. The client bindings are the starter's own module
 * (`examples/neutral-store/shared/storefront-bindings.ts`): the command key is
 * the continuation value, a read continues the order by key, and the outcome
 * classifier is the starter's. The witness supplies only the transport target,
 * a page's tab storage, the clock and the identifier source.
 */
import { signInForOrder, verifyAccountRecovery } from './neutralStoreCutoverAccount.js';
import { cronSecret, holdRenewal, proveWorkerHandover, renewalMount } from './neutralStoreWorkerHandover.js';
import { installAccountCart } from '../../examples/neutral-store/installation/account-cart.js';
import { proveSavedCart } from './neutralStoreSavedCart.js';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { copyFile, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { env as processEnvironment } from 'node:process';
import { pathToFileURL } from 'node:url';
import { Client, Pool, escapeLiteral } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPostgresFulfillmentStockSyncPort } from '@openlup/platform/fulfillment';
import { createPlatformPostgresMigrationRunner, qualifiedPostgresStartupOptions } from '@openlup/platform/migrations';
import { createPurchaseContinuation } from '@openlup/platform/storefront';
import { applyDemoSeed, demonstrationMarker } from '../../examples/neutral-store/installation/install.ts';
import type { StoreConfig } from '../../examples/neutral-store/shared/config.ts';
import { configurations } from '../../examples/neutral-store/owned/store.config.ts';
import { actionRequestTimeoutMs, type ActionInput, type ActionResult, type Operation } from '../../examples/neutral-store/shared/api.ts';
import { checkoutQuoteReview, readCheckoutQuote } from '../../examples/neutral-store/shared/operation-types.ts';
import { isRecord } from '../../examples/neutral-store/shared/offer.ts';
import { checkoutRecordKey, createCheckoutBindings } from '../../examples/neutral-store/shared/storefront-bindings.ts';
import { packWorkspaceTarballs } from '../helpers/packWorkspaceTarball.js';
import { closePostgres, dockerAvailable, postgresTeardownTimeoutMs, reservePort, runPostgresContainer,
  waitForPostgresTcpReady, type PostgresContainer } from '../helpers/postgresContainer.js';

const config = Object.values(configurations)[0]!;
const scenarioHelper = resolve('tests/helpers/neutralStoreScenario.mjs');

let container: PostgresContainer | undefined;
let owner: Pool | undefined;
let migration: Pool | undefined;
let host: ChildProcess | undefined;
let state: string | undefined;
let base: string;

/** The starter's action wire against the witness host: an absolute URL and the browser's `Origin`. */
async function action(operation: Operation, payload: ActionInput, key: string = randomUUID(),
  timeoutMs: number = actionRequestTimeoutMs, origin = base): Promise<ActionResult> {
  const response = await fetch(`${origin}/api/actions/${operation}`, {
    method: 'POST', body: JSON.stringify(payload), signal: AbortSignal.timeout(timeoutMs),
    headers: { Origin: origin, 'Content-Type': 'application/json', 'X-Starter-Request': '1', 'Idempotency-Key': key },
  });
  return await response.json() as ActionResult;
}

const valueOf = (result: unknown) => isRecord(result) && result.ok === true && isRecord(result.value) ? result.value : {};

async function reviewed(email: string) {
  const input = {
    locale: 'en', email, configuration: config.id, country: config.market.country,
    termsAccepted: true, termsRevision: config.legal.revision,
    firstName: 'Example', lastName: 'Buyer', phone: '000000000',
    line1: '1 Example Lane', city: 'Example City', postalCode: '00000',
    cart: { schemaVersion: 1, configuration: config.id, mode: 'one_time', cadenceDays: null,
      lines: [{ sku: config.offer.products[0]!.sku, quantity: 1 }] },
  };
  const quote = await action('offer.validate', input);
  if (!quote.ok || !isRecord(quote.value)) throw new Error('continuation_quote_required');
  const body = { ...input, expectedTotal: quote.value.expectedTotal };
  const { locale: _locale, ...details } = body;
  return { reviewed: JSON.stringify(details), body };
}

/**
 * One buyer page: the controller over the starter's bindings and real actions, with tab storage that survives
 * the page. `loseAnswers` creates reach the host but their answers are lost in transport.
 */
function purchase(options: { loseAnswers?: number; tab?: Map<string, string>; origin?: string; configuration?: string } = {}) {
  const configuration = options.configuration ?? config.id;
  const tab = options.tab ?? new Map<string, string>();
  const operations: string[] = [];
  const keys = new Set<string>();
  let lose = options.loseAnswers ?? 0;
  const checkout = createCheckoutBindings({
    configuration,
    storage: { getItem: name => tab.get(name) ?? null, setItem: (name, value) => { tab.set(name, value); }, removeItem: name => { tab.delete(name); } },
    act: async (operation, input, commandKey, timeoutMs) => {
      operations.push(operation);
      if (operation === 'checkout.create') keys.add(commandKey);
      const answer = await action(operation, input, commandKey, timeoutMs, options.origin);
      if (operation !== 'checkout.create' || lose === 0) return answer;
      lose -= 1;
      return { ok: false, code: 'starter_transport_unavailable' };
    },
    now: () => performance.now(),
    nextId: () => randomUUID(),
    token: () => null,
    locale: () => 'en',
  });
  const c = createPurchaseContinuation(checkout.bindings);
  const stored = () => { const raw = tab.get(checkoutRecordKey(configuration)); return raw === undefined ? null : JSON.parse(raw) as Record<string, unknown>; };
  return { c, operations, keys, stored, tab };
}

const contactOrders = async (email: string) => (await owner!.query<{ id: string }>(`SELECT o.id FROM public.commerce_orders o
  JOIN public.clients c ON c.id=o.client_id WHERE c.email=$1`, [email])).rows.map(row => row.id);
const heldFor = async (orders: string[]) => Number((await owner!.query(`SELECT count(*) AS n FROM public.fulfillment_inventory_reservations
  WHERE purchase_order_id = ANY($1::uuid[]) AND status='held'`, [orders])).rows[0].n);
const orderStatus = async (orderRef: unknown) => (await owner!.query<{ status: string }>(
  'SELECT status FROM public.commerce_orders WHERE id=$1', [orderRef])).rows[0]?.status;
const address = (label: string) => `continuation-${label}-${randomUUID().slice(0, 8)}@example.test`;

async function seed(container: PostgresContainer, config: StoreConfig) {
  const pools: Pool[] = [];
  try {
    if (!await waitForPostgresTcpReady(container.connectionString)) throw new Error('Purchase continuation PostgreSQL unavailable');
    const owner = new Pool({ connectionString: container.connectionString });
    pools.push(owner);
    for (const role of ['starter_runtime', 'starter_restore']) {
      await owner.query(`CREATE ROLE ${role} LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD ${escapeLiteral(new URL(container.connectionString).password)}`);
    }
    const installation = { generation: 'qualified-v2', roleMode: 'installer-managed', bootstrapLogin: 'postgres',
      migrationLogin: 'postgres', runtimeLogin: 'starter_runtime', restoreLogin: 'starter_restore' } as const;
    const migration = new Pool({ connectionString: container.connectionString, options: qualifiedPostgresStartupOptions(installation) });
    pools.push(migration);
    const runner = createPlatformPostgresMigrationRunner({ connectionString: container.connectionString }, { installation, poolFactory: () => migration });
    await runner.apply();
    expect((await runner.status()).pending).toEqual([]);
    await owner.query(`COMMENT ON DATABASE neutral_store IS '${demonstrationMarker}'`);
    await applyDemoSeed(config, { connection: owner, installRole: 'postgres', runtimeRole: 'starter_runtime',
      stock: createPostgresFulfillmentStockSyncPort(owner, { sourceKey: `starter-demo:${config.id}`, readLocalInventoryStock: async () => [] }),
      close: async () => {} });
    return { owner, migration };
  } catch (error) {
    await Promise.all(pools.map(pool => pool.end()));
    throw error;
  }
}

async function stop(host?: ChildProcess) {
  if (host && host.exitCode === null && host.signalCode === null) {
    const closed = new Promise(done => host.once('exit', done));
    host.kill('SIGTERM');
    const kill = setTimeout(() => host.kill('SIGKILL'), 10_000);
    await closed;
    clearTimeout(kill);
  }
}

async function listening(child: ChildProcess) {
  return await new Promise<string>((done, fail) => {
    let output = '', errors = '';
    const timer = setTimeout(() => fail(new Error('continuation_host_start_timeout')), 20_000);
    child.stderr!.setEncoding('utf8').on('data', (chunk: string) => { errors = (errors + chunk).slice(-4096); });
    child.stdout!.setEncoding('utf8').on('data', (chunk: string) => {
      output = (output + chunk).slice(-2048);
      const origin = /Neutral store local candidate: (http:\/\/127\.0\.0\.1:\d+)\n/.exec(output)?.[1];
      if (origin) { clearTimeout(timer); done(origin); }
    });
    child.once('exit', () => { clearTimeout(timer); fail(new Error(`continuation_host_exited: ${errors}`)); });
  });
}

async function managedHosts(store: StoreConfig, cluster: PostgresContainer, scratch: string) {
  const app = join(scratch, 'application');
  execFileSync(process.execPath, ['examples/neutral-store/extract.mjs', app], { stdio: 'pipe' });
  const packages = ['core', 'outbox', 'platform'];
  const tarballs = await packWorkspaceTarballs(packages.map(name => `packages/${name}`), scratch);
  for (const [i, name] of packages.entries()) {
    await copyFile(tarballs[i]!, join(app, 'artifacts', `openlup-${name}.tgz`));
  }
  execFileSync('npm', ['install', '--prefer-offline', '--ignore-scripts', '--legacy-peer-deps', '--no-audit', '--fund=false'],
    { cwd: app, stdio: 'pipe', timeout: 60_000 });
  const installed = createRequire(join(app, 'package.json'));
  const modules = join(await realpath(app), 'node_modules');
  for (const name of packages) {
    const manifest = `@openlup/${name}/package.json`;
    expect(installed.resolve(manifest)).toBe(join(modules, manifest));
  }

  const runtime = new URL(cluster.connectionString);
  runtime.username = 'starter_runtime';
  const runtimeUrl = runtime.href;
  const cartUrl = new URL(runtime);
  cartUrl.pathname = '/postgres';
  const clockFile = join(scratch, 'clock');
  await writeFile(clockFile, new Date().toISOString());
  const env = { CRON_SECRET: cronSecret, RENEWAL_CLOCK_FILE: clockFile,
    RUNTIME_URL_FILE: join(scratch, 'commerce'), CART_URL_FILE: join(scratch, 'cart') };
  const privateFile = (file: string, value: string) => writeFile(file, value, { mode: 0o400, flag: 'wx' });
  await privateFile(env.RUNTIME_URL_FILE, runtimeUrl);
  await privateFile(env.CART_URL_FILE, cartUrl.href);
  const keyFile = join(scratch, 'quote-key.json');
  await privateFile(keyFile, JSON.stringify({ current: randomUUID() }));

  // Build once. Both hosts receive the same release record and private mounts, with separate working directories.
  await writeFile(join(app, 'owned/host-mount.ts'), renewalMount);
  await writeFile(join(app, 'owned/store.config.ts'), `
    export const defaultConfigurationId = 'handover';
    export const configurations = { handover: ${JSON.stringify(store)} };
    export function selectConfiguration(id = defaultConfigurationId) {
      if (id !== defaultConfigurationId) throw new Error('starter_configuration_unknown');
      return configurations.handover;
    }
  `);
  execFileSync(process.execPath, [join(app, 'node_modules/.bin/vite'), 'build'], { cwd: app, stdio: 'pipe', timeout: 60_000 });
  const artifacts = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e',
    "import { starterArtifacts } from './host/server.ts'; console.log(JSON.stringify(starterArtifacts()))"],
  { cwd: app, encoding: 'utf8' }));
  const record = join(scratch, 'release.json');
  await privateFile(record, JSON.stringify({ configuration: store.id, storeId: store.id, buildId: 'local-cutover',
    artifacts, requiredJobIds: ['subscription-renewal:' + store.renewal.population] }));
  const port = await reservePort();
  const origin = 'http://127.0.0.1:' + port;
  // The managed record does not attest the database. Pin each private mount separately.
  const checkTarget = async (file: string, database: string) => {
    const url = new URL(await readFile(file, 'utf8'));
    if (url.host !== new URL(cluster.connectionString).host || url.pathname !== '/' + database)
      throw new Error('unexpected_store_database');
    const client = new Client({ connectionString: url.href });
    try {
      await client.connect();
      const result = await client.query('SELECT current_database() AS database, current_user AS login');
      expect(result.rows).toEqual([{ database, login: 'starter_runtime' }]);
    } finally { await client.end(); }
  };
  await expect(checkTarget(env.CART_URL_FILE, 'neutral_store')).rejects.toThrow('unexpected_store_database');
  let active: ChildProcess | undefined;
  const launch = async () => {
    await stop(active);
    await checkTarget(env.RUNTIME_URL_FILE, 'neutral_store');
    await checkTarget(env.CART_URL_FILE, 'postgres');
    const cwd = await mkdtemp(join(scratch, 'host-'));
    active = spawn(process.execPath, [join(app, 'host/server.ts'), '--port', String(port),
      '--database-url-file', env.RUNTIME_URL_FILE, '--quote-acceptance-key-file', keyFile, '--managed-cutover-file', record],
    { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    expect(await listening(active)).toBe(origin);
    const response = await fetch(origin);
    expect(response.status).toBe(200);
    expect(response.headers.get('x-openlup-client-build')).toBe('managed:' + artifacts.clients.managed);
    await response.arrayBuffer();
    return cwd;
  };
  return { app, origin, launch, runtimeUrl, clockFile, close: () => stop(active) };
}

describe('purchase continuation over the neutral starter', () => {
  beforeAll(async () => {
    if (!await dockerAvailable()) throw new Error('Purchase continuation proof requires Docker PostgreSQL');
    container = await runPostgresContainer({ name: `starter-continuation-${process.pid}`, database: 'neutral_store', password: 'synthetic-conformance' });
    ({ owner, migration } = await seed(container, config));

    // The starter host as the scenario helper starts it, with its captured messages in a private directory.
    state = await mkdtemp(join(tmpdir(), 'starter-continuation-'));
    const keyFile = join(state, 'quote-acceptance-key.json');
    await writeFile(keyFile, JSON.stringify({ current: 'fixture-only-acceptance-key-00000000000000' }));
    const runtime = new URL(container.connectionString);
    runtime.username = 'starter_runtime';
    runtime.password = '';
    runtime.protocol = 'postgresql:';
    const child = spawn(process.execPath, ['--experimental-strip-types', scenarioHelper, '--fixture-v2-selection', '--configuration', config.id,
      '--database-url', runtime.toString(), '--quote-acceptance-key-file', keyFile],
    { cwd: state, env: { ...processEnvironment, PGPASSWORD: 'synthetic-conformance' }, stdio: ['ignore', 'pipe', 'pipe'] });
    host = child;
    base = await listening(child);
  }, 300_000);

  afterAll(async () => {
    await stop(host);
    if (state) await rm(state, { recursive: true, force: true });
    await closePostgres(container, [owner, migration].filter((pool): pool is Pool => pool !== undefined));
  }, postgresTeardownTimeoutMs);

  it('reserves the final coupon once for a reviewed gross order and keeps the accepted allocation on replay', async () => {
    const id = randomUUID();
    const definition = { id, name: 'One order', status: 'active', trigger_type: 'coupon_code', code: 'SAVE10',
      discount_type: 'percentage', discount_value: 10, applies_to_kind: 'order_total', applies_to_payload: { cart_mode: 'one_time' },
      stacking_rule: 'exclusive', eligibility: {}, region_availability: [config.market.country],
      valid_from: '2000-01-01T00:00:00.000Z', valid_to: null, promotion_engine_version: 'promotion-engine.v1',
      benefit_lane: 'product', benefit_kind: 'percentage', benefit_value_bps: 1000, benefit_value_minor: null,
      v2_mirror_of: null, redemption_limit_global: 1, redemption_limit_per_customer: null };
    const update = (patch: object) => owner!.query('UPDATE public.commerce_promotion_definitions SET definition=$2 WHERE promotion_id=$1', [id, { ...definition, ...patch }]);
    const baseline = (await reviewed(address('coupon'))).body;
    const { expectedTotal: undiscounted, ...original } = baseline;
    const simple = { ...original, promoCodes: [definition.code] };
    const input = { ...simple, cart: { schemaVersion: 2, configuration: config.id,
      lines: [{ lineKey: 'item', sku: config.offer.products[0]!.sku, mode: 'one_time', quantity: 1 }] } };
    await owner!.query('INSERT INTO public.commerce_promotion_definitions(promotion_id,definition,active) VALUES($1,$2,true)', [id, definition]);
    try {
      const legacy = readCheckoutQuote(valueOf(await action('offer.validate', simple)));
      expect(legacy && checkoutQuoteReview(legacy)).toMatchObject({ acceptance: expect.any(String) });
      expect(await action('offer.validate', { ...input, promoCodes: ['SAVE10','SAVE10'] })).toMatchObject({ ok: false });
      expect(await action('offer.validate', { ...input, cart: { ...input.cart, lines: [{ lineKey: 'b', mode: 'one_time',
        bundle: { code: 'PAIR' }, quantity: 1 }] } })).toMatchObject({ ok: false });
      const offer = await action('offer.validate', input);
      expect(offer, offer.ok ? '' : offer.code).toMatchObject({ ok: true });
      const quote = valueOf(offer);
      const saving = Math.floor(Number(quote.subtotalMinor) / 10);
      expect(quote.discountMinor).toBe(saving);
      expect(saving).toBeGreaterThan(0);
      const accepted = { ...input, expectedTotal: quote.expectedTotal, quoteAcceptance: quote.quoteAcceptance };
      expect(typeof quote.quoteAcceptance).toBe('string');
      expect(await action('checkout.create', { ...accepted, quoteAcceptance: 'stale' })).toMatchObject({ ok: false });
      const second = { ...input, email: address('other') };
      const reviewBoth = () => Promise.all([input, second].map(async body => {
        const review = valueOf(await action('offer.validate', body));
        expect(review.expectedTotal).toEqual(quote.expectedTotal);
        expect(typeof review.quoteAcceptance).toBe('string');
        return review.quoteAcceptance;
      }));
      await update({ redemption_limit_global: 2 });
      const changed = await reviewBoth();
      expect(await action('checkout.create', accepted)).toMatchObject({ ok: false });
      await update({ applies_to_payload: { cart_mode: 'one_time', sku: 'other' } });
      expect(await action('offer.validate', input)).toMatchObject({ ok: false });
      await update({ valid_to: '2001-01-01T00:00:00.000Z' });
      expect(await action('checkout.create', accepted)).toMatchObject({ ok: false });
      await update({});
      const refreshed = await reviewBoth();
      const other = valueOf(await action('offer.validate', second));
      const bodies = [accepted, { ...second, expectedTotal: other.expectedTotal, quoteAcceptance: other.quoteAcceptance }];
      const keys = [randomUUID(), randomUUID()];
      const outcomes = await Promise.all(bodies.map((body, i) => action('checkout.create', body, keys[i])));
      expect(outcomes.filter(item => item.ok)).toHaveLength(1);
      const won = outcomes.findIndex(item => item.ok);
      const { orderRef: orderId, token } = valueOf(outcomes[won]);
      expect(await action('checkout.create', bodies[won]!, keys[won])).toMatchObject({ ok: true, replayed: true, value: { orderRef: orderId } });
      expect(refreshed[won]).not.toBe(bodies[won]!.quoteAcceptance);
      expect(await action('checkout.create', { ...bodies[won], quoteAcceptance: refreshed[won] }, keys[won]))
        .toMatchObject({ ok: true, replayed: true, value: { orderRef: orderId } });
      expect(await action('checkout.create', { ...bodies[won], quoteAcceptance: changed[won] }, keys[won]))
        .toMatchObject({ ok: false, code: 'starter_checkout_changed' });
      expect((await owner!.query(`SELECT c.order_id, c.status, c.amount_off_minor::integer AS saving, o.total_amount_minor::integer AS total,
        (SELECT sum(promotion_discount_allocated_minor)::integer FROM public.commerce_order_items WHERE order_id=o.id) AS allocated
        FROM public.commerce_promotion_claims c JOIN public.commerce_orders o ON o.id=c.order_id WHERE c.promotion_id=$1`, [id])).rows)
        .toEqual([{ order_id: orderId, status: 'reserved', saving, allocated: saving, total: quote.totalMinor }]);
      expect(await action('payment.simulate', { orderRef: orderId, token, outcome: 'captured' })).toMatchObject({ ok: true, value: { status: 'paid' } });
      expect((await owner!.query(`SELECT c.status, i.amount_minor::integer AS charged,
          (SELECT sum((p->>'amountMinor')::integer)::integer FROM jsonb_array_elements(
            public.payment_order_refund_positions(c.order_id,'{"kind":"remaining"}')) p) AS refundable
        FROM public.commerce_promotion_claims c JOIN public.commerce_settlement_intents i ON i.order_id=c.order_id
        WHERE c.promotion_id=$1 AND i.status='settled'`, [id])).rows)
        .toEqual([{ status: 'redeemed', charged: quote.totalMinor, refundable: quote.totalMinor }]);
    } finally { await owner!.query('UPDATE public.commerce_promotion_definitions SET active=false WHERE promotion_id=$1', [id]); }
    expect((await reviewed(baseline.email)).body.expectedTotal).toEqual(undiscounted);
  }, 30000);

  it('isolates opt-in account drafts from payment continuation and fences simultaneous edits and expiry', async () => {
    const order = purchase();
    const payload = await reviewed(address('saved-cart'));
    expect((await order.c.submit({ payload })).snapshot.status).toBe('awaiting_payment');
    await proveSavedCart(config, container!.connectionStringFor('postgres'));
    expect((await order.c.resume()).snapshot.status).toBe('awaiting_payment');
    expect(order.operations.filter(operation => operation === 'checkout.create')).toHaveLength(1);
  }, 60_000);

  it('v1 refuses new line intent but preserves the original submit and its one reservation across concurrent creates', async () => {
    const email = address('line-intent');
    const { body } = await reviewed(email);
    const key = randomUUID();
    const changed = { ...body, cart: { ...body.cart, lines: [{ ...body.cart.lines[0], modeAtLine: 'subscription' }] } };
    for (const operation of ['offer.validate', 'checkout.create'] as const) {
      expect(await action(operation, changed, key)).toMatchObject({
        ok: false, code: 'cart_invalid', path: 'cart.lines.0.modeAtLine',
      });
    }
    expect(await contactOrders(email)).toEqual([]);
    const pair = await Promise.all([action('checkout.create', body, key), action('checkout.create', body, key)]);
    const orders = await contactOrders(email);
    expect(orders).toHaveLength(1);
    expect(pair.map(result => result.ok ? valueOf(result).orderRef : result.code)).toEqual([orders[0], orders[0]]);
    expect(await action('checkout.create', changed, key)).toMatchObject({ ok: false, code: 'starter_checkout_changed' });
    expect(await action('checkout.create', body, key)).toMatchObject({ ok: true, replayed: true, value: { orderRef: orders[0] } });
    expect(await contactOrders(email)).toEqual(orders);
    expect(await heldFor(orders)).toBe(1);
    expect((await owner!.query('SELECT id FROM public.commerce_settlement_intents WHERE order_id=$1', orders)).rows).toHaveLength(1);
  }, 60_000);

  it('E1 settled: a captured payment read by key is paid, clears the record and refuses a later submit', async () => {
    const p = purchase();
    const payload = await reviewed(address('settled'));
    expect((await p.c.submit({ payload })).snapshot.status).toBe('awaiting_payment');
    const created = valueOf(p.c.getSnapshot().result);
    expect((await action('payment.simulate', { orderRef: created.orderRef, token: created.token, outcome: 'captured' })).ok).toBe(true);
    expect((await p.c.resume()).snapshot).toMatchObject({ status: 'paid', outcome: 'settled', source: 'read', hasContinuation: false });
    expect(p.stored()).toBeNull();
    const before = p.operations.length;
    expect((await p.c.submit({ payload })).accepted).toBe(false);
    expect(p.operations.length).toBe(before);
  }, 60_000);

  it('E2 declined: a refused attempt advances the attempt once over two reads and keeps one order', async () => {
    const p = purchase();
    const email = address('declined');
    await p.c.submit({ payload: await reviewed(email) });
    const created = valueOf(p.c.getSnapshot().result);
    expect((await action('payment.simulate', { orderRef: created.orderRef, token: created.token, outcome: 'refused' })).ok).toBe(true);
    expect((await p.c.resume()).snapshot).toMatchObject({ status: 'declined', attempt: 1 });
    expect((await p.c.resume()).snapshot).toMatchObject({ status: 'declined', attempt: 1, hasContinuation: true });
    expect(p.stored()?.attempt).toBe(1);
    expect(await contactOrders(email)).toHaveLength(1);
  }, 60_000);

  it('E3 refused: an invalid e-mail is refused, then the corrected payload is sent under the same key', async () => {
    const p = purchase();
    const email = address('refused');
    const corrected = await reviewed(email);
    const body = { ...corrected.body, email: 'not-an-address' };
    const invalid = await p.c.submit({ payload: { reviewed: JSON.stringify({ ...JSON.parse(corrected.reviewed), email: body.email }), body } });
    const resent = await p.c.submit({ payload: corrected });
    // The corrected submit's status first: a refusal the classifier does not recognise leaves it details_changed.
    expect(resent.snapshot.status).toBe('awaiting_payment');
    expect(resent.snapshot.source).toBe('submit');
    expect(invalid.snapshot).toMatchObject({ status: 'refused', outcome: 'refused' });
    expect(p.keys.size).toBe(1);
    expect(p.operations.filter(operation => operation === 'checkout.create')).toHaveLength(2);
    expect(await contactOrders(email)).toHaveLength(1);
  }, 60_000);

  it('E4 closed: a cancelled order is closed, clears the record and sends nothing more', async () => {
    const p = purchase();
    await p.c.submit({ payload: await reviewed(address('closed')) });
    const created = valueOf(p.c.getSnapshot().result);
    // Labelled bypass: the fixture cancels the order as the existing continuation witness does.
    await owner!.query('SELECT public.commerce_cancel_abandoned_purchase_checkout($1,$2::uuid,$3,now())',
      [`fixture-close:${String(created.orderRef)}`, created.orderRef, 'fixture_closed']);
    const before = p.operations.length;
    expect((await p.c.resume()).snapshot).toMatchObject({ status: 'closed', outcome: 'closed', source: 'read', hasContinuation: false });
    expect(p.stored()).toBeNull();
    expect(p.operations.slice(before)).toEqual(['checkout.continuation', 'checkout.read']);
  }, 60_000);

  it('E5 not closed: an expired order with a refused attempt stays unknown and keeps its key', async () => {
    const p = purchase();
    await p.c.submit({ payload: await reviewed(address('expired')) });
    const created = valueOf(p.c.getSnapshot().result);
    const record = p.stored();
    expect((await action('payment.simulate', { orderRef: created.orderRef, token: created.token, outcome: 'refused' })).ok).toBe(true);
    // Labelled bypass: age the order past its link lifetime as the existing continuation witness does.
    await owner!.query("UPDATE public.commerce_orders SET created_at=created_at - interval '25 hours' WHERE id=$1", [created.orderRef]);
    expect((await p.c.resume()).snapshot).toMatchObject({ status: 'unknown', source: 'read', hasContinuation: true,
      result: { ok: false, code: 'starter_checkout_expired' } });
    expect(p.stored()).toEqual(record);
    expect(p.keys.size).toBe(1);
  }, 60_000);

  it('E6 uncertain submit: the replay under the same key returns the first order', async () => {
    const p = purchase({ loseAnswers: 1 });
    const email = address('uncertain');
    const { snapshot } = await p.c.submit({ payload: await reviewed(email) });
    expect(snapshot).toMatchObject({ status: 'awaiting_payment', source: 'replay', result: { ok: true, replayed: true } });
    expect(p.keys.size).toBe(1);
    const orders = await contactOrders(email);
    expect(orders).toEqual([valueOf(snapshot.result).orderRef]);
    expect(await heldFor(orders)).toBe(1);
  }, 60_000);

  it('E7 startOver of an unpaid order without an attempt: abandoned, record cleared, the next submit is a new order', async () => {
    const p = purchase();
    const email = address('start-over');
    const payload = await reviewed(email);
    await p.c.submit({ payload });
    const first = valueOf(p.c.getSnapshot().result).orderRef;
    expect((await p.c.startOver()).snapshot).toMatchObject({ status: 'idle', hasContinuation: false, result: null });
    expect(p.stored()).toBeNull();
    expect(await orderStatus(first)).toBe('cancelled');
    expect((await p.c.submit({ payload })).snapshot.status).toBe('awaiting_payment');
    expect(p.keys.size).toBe(2);
    const orders = await contactOrders(email);
    expect(orders).toHaveLength(2);
    expect(await orderStatus(orders.find(order => order !== first)!)).toBe('pending_payment');
  }, 60_000);

  it('E8 startOver after a payment attempt: not abandonable, record and status kept', async () => {
    const p = purchase();
    await p.c.submit({ payload: await reviewed(address('attempted')) });
    const created = valueOf(p.c.getSnapshot().result);
    expect((await action('payment.simulate', { orderRef: created.orderRef, token: created.token, outcome: 'refused' })).ok).toBe(true);
    const record = p.stored();
    const before = p.operations.length;
    const { snapshot } = await p.c.startOver();
    expect(p.operations.slice(before)).toEqual(['checkout.continuation']);
    expect(snapshot).toMatchObject({ status: 'awaiting_payment', hasContinuation: true, error: undefined });
    expect(p.stored()).toEqual(record);
    expect(await orderStatus(String(created.orderRef))).toBe('pending_payment');
  }, 60_000);

  it('counts checkouts per buyer behind a proxy only when the host names that proxy', async () => {
    const runtime = new URL(container!.connectionString);
    runtime.username = 'starter_runtime';
    const urlFile = join(state!, 'proxy-database-url');
    await writeFile(urlFile, runtime.href, { mode: 0o600 });
    const keyFile = join(state!, 'proxy-quote-key.json');
    await writeFile(keyFile, JSON.stringify({ current: randomBytes(32).toString('base64url') }), { mode: 0o600 });
    const limit = `import {configurations} from ${JSON.stringify(pathToFileURL(resolve('examples/neutral-store/owned/store.config.ts')).href)};
configurations[${JSON.stringify(config.id)}].purchase.attemptLimits.maxPerRequester=2;`;
    type Send = (forwarded: string | undefined, operation: string, input: Record<string, unknown>) => Promise<ActionResult>;
    const outcomes = async (options: string[], buyers: (string | undefined)[], others?: (send: Send) => Promise<void>) => {
      const port = await reservePort();
      const started = spawn(process.execPath, ['--experimental-strip-types', '--import', `data:text/javascript,${encodeURIComponent(limit)}`,
        resolve('examples/neutral-store/host/server.ts'), '--configuration', config.id, '--port', String(port), '--database-url-file', urlFile,
        '--quote-acceptance-key-file', keyFile, ...options],
      { cwd: state, env: { PATH: processEnvironment.PATH }, stdio: ['ignore', 'pipe', 'pipe'] });
      let log = '';
      started.stderr!.on('data', chunk => { log += String(chunk); });
      try {
        const origin = await listening(started);
        await owner!.query('DELETE FROM public.commerce_checkout_attempt_ledger');
        const send: Send = async (forwarded, operation, input) => await (await fetch(`${origin}/api/actions/${operation}`, {
          method: 'POST', body: JSON.stringify(input), headers: { Origin: origin, 'Content-Type': 'application/json', 'X-Starter-Request': '1',
            'Idempotency-Key': randomUUID(), ...(forwarded === undefined ? {} : { 'X-Forwarded-For': forwarded }) } })).json() as ActionResult;
        const answers: unknown[] = [];
        for (const forwarded of buyers) {
          const { body } = await reviewed(address('proxy'));
          const quote = valueOf(await send(forwarded, 'offer.validate', body));
          const answer = await send(forwarded, 'checkout.create', { ...body, quoteAcceptance: quote.quoteAcceptance, expectedTotal: quote.expectedTotal });
          answers.push(answer.ok ? 'order' : answer.code);
        }
        await others?.(send);
        return { answers, warnings: log.match(/OPENLUP_W_STARTER_FORWARDED_ADDRESS_MISSING/gu)?.length ?? 0 };
      } finally { await stop(started); }
    };
    const [first, second, limited] = ['203.0.113.1', '203.0.113.2', 'starter_attempt_limited'];
    expect(await outcomes([], [first, first, second])).toEqual({ answers: ['order', 'order', limited], warnings: 0 });
    // The limits are 1200 prices in the window for this setting, and 5 inquiries an hour in the database.
    const pricesAndIntake = async (send: Send) => {
      const [busy, other] = ['203.0.113.11', '203.0.113.12'];
      const { body } = await reviewed(address('proxy'));
      const price = async (client: string) => { const answer = await send(client, 'offer.validate', body); return answer.ok ? 'price' : answer.code; };
      const prices: unknown[] = [];
      while (prices.length < 1200) prices.push(...await Promise.all(Array.from({ length: 24 }, () => price(busy))));
      expect(new Set(prices)).toEqual(new Set(['price']));
      expect([await price(busy), await price(`${other}, ${busy}`), await price(other)]).toEqual([limited, limited, 'price']);
      const inquire = async (client: string) => {
        const answer = await send(client, 'partners.submit', { company: 'Fictional Studio', country: 'ZZ', firstName: 'Alex', lastName: 'Example', email: address('partner') });
        return answer.ok ? 'inquiry' : answer.code;
      };
      const inquiries: unknown[] = [];
      for (const client of [...Array<string>(6).fill(busy), `${other}, ${busy}`, other]) inquiries.push(await inquire(client));
      const refused = 'partner_acquisition_rate_limited';
      expect(inquiries).toEqual([...Array<string>(5).fill('inquiry'), refused, refused, 'inquiry']);
    };
    // A proxy that sends no address stops no purchase: such requests share the one limit that they have without the option.
    expect(await outcomes(['--trusted-proxy', '127.0.0.1'], [first, first, first, `${second}, ${first}`, second, undefined, undefined, undefined], pricesAndIntake))
      .toEqual({ answers: ['order', 'order', limited, limited, 'order', 'order', 'order', limited], warnings: 1 });
  }, 120_000);

  it('hands a lost subscription checkout and due worker to a replacement on the same origin', async () => {
    const store = structuredClone(config);
    store.id = 'handover';
    store.renewal.population = 'demo:handover';
    store.renewal.enabled = true;
    store.renewal.sandbox.initial = 'succeeded';
    store.offer.savedCartDays = 2;
    store.offer.purchaseSelectionVersion = 2;
    store.offer.freeShippingFromMinor = 6000;
    store.features.acquisition = store.quote.acquisition.enabled = false;
    const scratch = await mkdtemp(join(tmpdir(), 'starter-handover-'));
    const cluster = await runPostgresContainer({ name: `starter-handover-${process.pid}`, database: 'neutral_store', password: 'synthetic-handover' });
    const pools: Pool[] = [];
    let hosts: Awaited<ReturnType<typeof managedHosts>> | undefined;
    try {
      const db = await seed(cluster, store);
      pools.push(db.owner, db.migration);
      const cart = new Pool({ connectionString: cluster.connectionStringFor('postgres') });
      pools.push(cart);
      await installAccountCart(cart);
      await cart.query('GRANT SELECT, INSERT, UPDATE ON public.starter_account_carts TO starter_runtime');
      hosts = await managedHosts(store, cluster, scratch);
      const { launch, app, runtimeUrl, clockFile, origin } = hosts;
      const source = await launch();
      const email = address('cutover');
      const sku = store.offer.products[0]!.sku;
      const control = await reviewed(email);
      const { expectedTotal, ...details } = control.body;
      expect(expectedTotal).toMatchObject({ amountMinor: 3900 });
      const input = { ...details, configuration: store.id, acquisitionCapability: 'subscription-acquisition.v1',
        cart: { schemaVersion: 2, configuration: store.id,
          lines: [{ lineKey: 'item', sku, mode: 'subscription', quantity: 1 }],
          subscription: { offerVersion: 'classic', cadenceDays: 28 } } };
      const call = (operation: Operation, data: ActionInput) => action(operation, data, randomUUID(), actionRequestTimeoutMs, origin);
      const quote = valueOf(await call('offer.validate', input));
      expect(quote).toMatchObject({ totalMinor: 4340, renewalSchedule: { nextTotalMinor: 4340 } });
      const body = { ...input, ...(quote.renewalNotice as object), expectedTotal: quote.expectedTotal, quoteAcceptance: quote.quoteAcceptance };
      const { locale: _locale, ...accepted } = body;
      const payload = { body, reviewed: JSON.stringify(accepted) };
      // A new one-time sale must accept the original signed review, not just replay an existing order.
      const once = { ...input, email: address('new-sale'), cart: { schemaVersion: 2, configuration: store.id,
        lines: [{ lineKey: 'item', sku, mode: 'one_time', quantity: 1 }] } };
      const offer = valueOf(await call('offer.validate', once));
      expect(offer.totalMinor).toBe(4540);
      expect(typeof offer.quoteAcceptance).toBe('string');
      const sale = { ...once, expectedTotal: offer.expectedTotal, quoteAcceptance: offer.quoteAcceptance };
      const buyer = { origin, configuration: store.id };
      const first = purchase({ ...buyer, loseAnswers: 2 });
      expect((await first.c.submit({ payload })).snapshot.status).toBe('unknown');
      const orders = await db.owner.query<{ id: string }>('SELECT id FROM public.commerce_orders');
      expect(orders.rows).toHaveLength(1);
      const orderRef = orders.rows[0]!.id;
      const previous = await signInForOrder(origin, source, email, orderRef, store);
      const oldRun = await holdRenewal(runtimeUrl, store);

      const started = performance.now();
      await launch();
      const second = purchase({ ...buyer, tab: first.tab });
      const { snapshot } = await second.c.submit({ payload });
      expect(snapshot.status).toBe('awaiting_payment');
      const firstRecoveryMs = Math.round(performance.now() - started);
      expect([...second.keys]).toEqual([...first.keys]);
      const { token } = valueOf(snapshot.result);
      expect(valueOf(snapshot.result).orderRef).toBe(orderRef);
      expect(await action('checkout.read', { orderRef, token })).toMatchObject({ ok: false, code: 'starter_recovery_unavailable' });
      expect(await contactOrders(email)).toEqual([]);
      // The buyer receives no capture response. A second cold start must resolve the outcome by reading it.
      expect(await call('payment.simulate', { orderRef, token, outcome: 'captured' })).toMatchObject({ ok: true, value: { status: 'paid' } });
      const paidAt = performance.now();
      const replacement = await launch();
      const third = purchase({ ...buyer, tab: first.tab });
      expect((await third.c.resume()).snapshot).toMatchObject({ status: 'paid', source: 'read', hasContinuation: false });
      const paymentReadMs = Math.round(performance.now() - paidAt);
      expect(third.operations).not.toContain('checkout.create');
      expect((await db.owner.query('SELECT order_id, status, amount_minor::int AS amount FROM public.commerce_settlement_intents')).rows)
        .toEqual([{ order_id: orderRef, status: 'settled', amount: 4340 }]);
      await verifyAccountRecovery(origin, replacement, email, orderRef, previous, db.owner, base);
      const signed = String(sale.quoteAcceptance);
      const invalid = (signed.startsWith('a') ? 'b' : 'a') + signed.slice(1);
      expect(await call('checkout.create', { ...sale, quoteAcceptance: invalid })).toMatchObject({ ok: false, code: 'starter_quote_refresh_required' });
      const fresh = valueOf(await call('checkout.create', sale));
      expect(fresh.orderRef).toBeTruthy();
      expect(fresh.orderRef).not.toBe(orderRef);
      expect(await call('payment.simulate', { orderRef: fresh.orderRef, token: fresh.token, outcome: 'captured' }))
        .toMatchObject({ ok: true, value: { status: 'paid' } });
      process.stdout.write(JSON.stringify({ firstRecoveryMs, paymentReadMs, cutoverChecksMs: Math.round(performance.now() - started) }) + '\n');
      await proveWorkerHandover({ owner: db.owner, app, base: origin, orderRef, amountMinor: 4340, clockFile, config: store, oldRun });
    } finally {
      await hosts?.close();
      await closePostgres(cluster, pools);
      await rm(scratch, { recursive: true, force: true });
    }
  }, 180_000);

  it('E10 a second page continues by key: after a lost first answer it sends the same key and gets the first order', async () => {
    const first = purchase({ loseAnswers: 2 });
    const email = address('second-page');
    const payload = await reviewed(email);
    // The create and its one replay both reach the host; both answers are lost.
    expect((await first.c.submit({ payload })).snapshot).toMatchObject({ status: 'unknown', source: 'submit', hasContinuation: true });
    const second = purchase({ tab: first.tab });
    const { snapshot } = await second.c.submit({ payload });
    expect(snapshot).toMatchObject({ status: 'awaiting_payment', source: 'submit' });
    expect([...second.keys]).toEqual([...first.keys]);
    expect(first.keys.size).toBe(1);
    const orders = await contactOrders(email);
    expect(orders).toEqual([valueOf(snapshot.result).orderRef]);
    expect(await heldFor(orders)).toBe(1);
  }, 60_000);
});
