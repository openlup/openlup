import { randomUUID } from 'node:crypto';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { promisify } from 'node:util';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createServer } from 'node:net';
import { env as processEnvironment } from 'node:process';
import { Pool } from 'pg';
import { chromium } from '@playwright/test';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import type * as Invoices from '@openlup/platform/invoicing';
import type * as Identity from '@openlup/platform/identity';
import type * as Native from '@openlup/platform/invoicing/postgres';
import type * as Fulfillment from '@openlup/platform/fulfillment';
import type { createStarterPersonalDataRegistry } from '../../examples/neutral-store/host/native-composition.ts';
import type { composeE4Capabilities } from '../../examples/neutral-store/host/e4-composition.ts';
import type * as Migrations from '@openlup/platform/migrations';
import type { InvoiceFacts, InvoiceHostPorts } from '@openlup/platform/invoicing/contracts';
import { packWorkspaceTarballs } from '../helpers/packWorkspaceTarball.js';
import { configurations } from '../../examples/neutral-store/owned/store.config.ts';
import { operations } from '../../examples/neutral-store/shared/api.ts';
import { operationLimits } from '../../examples/neutral-store/shared/limits.ts';
import { closePostgres, dockerAvailable, postgresSetupTimeoutMs, postgresTeardownTimeoutMs,
  runPostgresContainer, waitForPostgresTcpReady, type PostgresContainer } from '../helpers/postgresContainer.js';

let container: PostgresContainer | undefined;
let bootstrap: Pool, installer: Pool, runtime: Pool;
let identity: typeof Identity, invoices: typeof Invoices, native: typeof Native, fulfillment: typeof Fulfillment;
let composeReads: typeof composeE4Capabilities;
let createInstalledRegistry: typeof createStarterPersonalDataRegistry;
let browserShipmentRef: string;
let scratch: string, app: string, runtimeUrl: string, runtimeConnection: string;
const children: ChildProcess[] = [];
const hosts: Array<{ id: string; baseURL: string }> = [];
const customerEmail = 'document-customer@example.test', operatorEmail = 'document-operator@example.test';
// Authenticated checkout attempts count against the account email across tests.
const parcelEmail = 'parcel-customer@example.test';
let operatorId: string, principalId: string;
let customerCookie = '', parcelCookie = '', operatorCookie = '';
const providerRef = configurations.supplements!.documents.sandbox.providerRef;
const selection = { generation: 'qualified-v2', roleMode: 'installer-managed', bootstrapLogin: 'postgres',
  migrationLogin: 'starter_install', runtimeLogin: 'starter_runtime', restoreLogin: 'starter_restore' } as const;
const seller = { name: 'Synthetic seller', address: { line1: '1 Example Street', postalCode: '12345', city: 'Example' },
  taxIdentifier: { scheme: 'synthetic', value: 'seller' }, bankAccount: null, routingRef: null };
const proof = { evidenceRef: 'synthetic-money', fingerprint: 'a'.repeat(64), observedAt: '2026-11-01T12:00:00Z' };
const execFileAsync = promisify(execFile);
const commandAsync = async (file: string, args: string[], cwd = app, timeout = 300_000) => {
  try {
    const { stdout } = await execFileAsync(file, args, {
      cwd,
      encoding: 'utf8',
      timeout,
      maxBuffer: 16 * 1024 * 1024,
      env: { ...processEnvironment, NODE_PATH: '' },
    });
    return stdout;
  } catch (error) {
    // The plain error says "Command failed" for a stopped command as well, and leaves out where the starter's suite names its failures.
    const { killed, code, signal, stdout = '', stderr = '' } = error as { killed?: boolean; code?: unknown; signal?: unknown; stdout?: string; stderr?: string };
    const reason = killed && typeof code !== 'string' ? `was stopped at its limit of ${timeout / 1000} s` : `failed with ${code ?? signal}`;
    throw new Error(`${[file, ...args].join(' ')} ${reason}. The end of its output:\n${stdout.slice(-6000)}\n${stderr.slice(-2000)}`, { cause: error });
  }
};

async function start(id: string) {
  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const address = probe.address();
  if (!address || typeof address === 'string') throw new Error('starter_port_required');
  const port = address.port;
  await new Promise<void>((resolve, reject) => probe.close(error => error ? reject(error) : resolve()));
  const keyring = join(scratch, id + '-quote-keyring.json');
  writeFileSync(keyring, JSON.stringify({ current: 'fixture-only-acceptance-key-00000000000000' }), { mode: 0o600 });
  const child = spawn(process.execPath, ['--experimental-strip-types', 'host/server.ts', '--quote-acceptance-key-file', keyring, '--configuration', id,
    '--port', String(port), '--database-url', runtimeUrl], { cwd: app, env: { ...processEnvironment, PGPASSWORD: 'synthetic-conformance' }, stdio: ['ignore', 'pipe', 'pipe'] });
  children.push(child);
  let errorText = '';
  child.stderr!.on('data', chunk => { errorText += String(chunk); });
  await Promise.race([
    once(child.stdout!, 'data'),
    once(child, 'exit').then(() => { throw new Error('starter_host_start_failed ' + errorText.slice(-800)); }),
    new Promise((_, reject) => { const timer = setTimeout(() => reject(new Error('starter_host_start_timeout')), 15000); timer.unref(); }),
  ]);
  return { id, baseURL: `http://127.0.0.1:${port}` };
}

async function action(operation: string, data: Record<string, unknown> = {}, cookie = operatorCookie,
  key: string = randomUUID(), baseURL = hosts[0]!.baseURL) {
  const response = await fetch(`${baseURL}/api/actions/${operation}`, { method: 'POST',
    headers: { Origin: baseURL, 'X-Starter-Request': '1', 'Content-Type': 'application/json',
      'Idempotency-Key': key, Cookie: cookie }, body: JSON.stringify(data), signal: AbortSignal.timeout(20000) });
  return { response, body: await response.json() };
}
async function login(operator: boolean, email: string) {
  const mailbox = join(app, '.context/captured-messages/identity.jsonl');
  const messages = () => existsSync(mailbox) ? readFileSync(mailbox, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
  const priorCount = messages().length;
  const operation = operator ? 'auth.operator' : 'auth.request';
  expect((await action(operation, { email }, '')).body.ok).toBe(true);
  let token = '';
  await vi.waitFor(() => {
    token = messages().slice(priorCount).filter(message => message.email === email).at(-1)?.token ?? '';
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
  }, { timeout: 5000, interval: 50 });
  const result = await action(operator ? 'auth.operator' : 'auth.verify', { token }, '');
  expect(result.body.ok).toBe(true);
  return result.response.headers.get('set-cookie')!.split(';')[0]!;
}

beforeAll(async () => {
  if (!await dockerAvailable()) throw new Error('Starter order/document proof requires real PostgreSQL');
  mkdirSync('.context/scratch', { recursive: true });
  scratch = mkdtempSync(resolve('.context/scratch/starter-order-documents-'));
  app = join(scratch, 'app');
  const packs = join(scratch, 'packs'); mkdirSync(packs);
  const packedNames = ['core', 'outbox', 'platform'] as const;
  const postgresBoot = (async () => {
    const pgContainer = await runPostgresContainer({ name: `starter-order-documents-${process.pid}`, database: 'neutral_store', password: 'synthetic-conformance' });
    container = pgContainer;
    if (!await waitForPostgresTcpReady(pgContainer.connectionString)) throw new Error('Starter PostgreSQL unavailable');
    const pgBootstrap = new Pool({ connectionString: pgContainer.connectionString });
    bootstrap = pgBootstrap;
    await pgBootstrap.query(`CREATE ROLE starter_install LOGIN INHERIT SUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD 'synthetic-conformance';
      ALTER DATABASE neutral_store OWNER TO starter_install;
      CREATE ROLE starter_runtime LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD 'synthetic-conformance';
      CREATE ROLE starter_restore LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD 'synthetic-conformance'`);
  })();
  const settleAll = async <T extends readonly unknown[]>(promises: { [K in keyof T]: Promise<T[K]> }): Promise<T> => {
    const results = await Promise.allSettled(promises);
    const rejected = results.find((result): result is PromiseRejectedResult => result.status === 'rejected');
    if (rejected) throw rejected.reason;
    return results.map(result => (result as PromiseFulfilledResult<unknown>).value) as unknown as T;
  };
  const appSetup = (async () => {
    const [, packedTarballs] = await settleAll([
      commandAsync(process.execPath, ['examples/neutral-store/extract.mjs', app], process.cwd()),
      packWorkspaceTarballs(packedNames.map(name => `packages/${name}`), packs),
    ]);
    for (let i = 0; i < packedNames.length; i++) {
      writeFileSync(join(app, 'artifacts', `openlup-${packedNames[i]}.tgz`), readFileSync(packedTarballs[i]!));
    }
    await commandAsync('npm', ['install', '--prefer-offline', '--ignore-scripts', '--legacy-peer-deps', '--no-audit', '--fund=false']);
    await settleAll([
      // About 200 s alone on a hosted runner, but more than 300 s beside the other files of its shard. The setup has 600 s.
      commandAsync('npm', ['test'], app, 480_000),
      commandAsync('npm', ['run', 'typecheck']),
      commandAsync('npm', ['run', 'build']),
    ]);
  })();
  await settleAll([postgresBoot, appSetup]);
  const require = createRequire(join(app, 'package.json'));
  async function installed<T>(entry: string): Promise<T> {
    const path = require.resolve(entry);
    expect(realpathSync(path).startsWith(join(app, 'node_modules/@openlup/'))).toBe(true);
    return import(/* @vite-ignore */ pathToFileURL(path).href) as Promise<T>;
  }
  fulfillment = await installed<typeof Fulfillment>('@openlup/platform/fulfillment');
  composeReads = (await import(/* @vite-ignore */ pathToFileURL(join(app, 'host/e4-composition.ts')).href)).composeE4Capabilities;
  invoices = await installed<typeof Invoices>('@openlup/platform/invoicing');
  native = await installed<typeof Native>('@openlup/platform/invoicing/postgres');
  identity = await installed<typeof Identity>('@openlup/platform/identity');
  createInstalledRegistry = (await import(/* @vite-ignore */ pathToFileURL(join(app, 'host/native-composition.ts')).href)).createStarterPersonalDataRegistry;
  const migrations = await installed<typeof Migrations>('@openlup/platform/migrations');
  const installUrl = new URL(container!.connectionString); installUrl.username = 'starter_install';
  installer = new Pool({ connectionString: installUrl.toString(), options: migrations.qualifiedPostgresStartupOptions(selection) });
  const runner = migrations.createPlatformPostgresMigrationRunner({ connectionString: installUrl.toString() },
    { installation: selection, poolFactory: () => installer });
  await runner.apply();
  expect((await runner.status()).pending).toEqual([]);
  const url = new URL(container!.connectionString); url.username = 'starter_runtime';
  runtimeConnection = url.toString();
  url.password = ''; url.protocol = 'postgresql:'; runtimeUrl = url.toString();
  runtime = new Pool({ connectionString: runtimeConnection });
  expect((await runtime.query('SELECT session_user,rolsuper,rolbypassrls FROM pg_roles WHERE rolname=current_user')).rows)
    .toEqual([{ session_user: 'starter_runtime', rolsuper: false, rolbypassrls: false }]);
  const seed = await import(/* @vite-ignore */ pathToFileURL(join(app, 'installation/install.ts')).href);
  await installer.query("COMMENT ON DATABASE neutral_store IS 'openlup-neutral-store-demo-v1'");
  // Purchases use one configuration; both hosts exercise the same owned reads.
  await seed.applyDemoSeed(configurations.supplements!,
    { connection: installer, installRole: 'starter_install', runtimeRole: 'starter_runtime' });
  const operators = identity.createPostgresOperatorIdentityStore({ connectionString: runtimeConnection });
  const accounts = identity.createPostgresAccountLinkStore({ connectionString: runtimeConnection });
  try {
    operatorId = (await operators.bootstrapFirstAdministrator({ email: operatorEmail })).principalId;
    principalId = randomUUID();
    await accounts.createAccount({ principalId, email: customerEmail, acquisitionSource: 'direct', lifecycleStage: 'customer' });
    await accounts.createAccount({ principalId: randomUUID(), email: parcelEmail, acquisitionSource: 'direct', lifecycleStage: 'customer' });
    await accounts.createAccount({ principalId: randomUUID(), email: 'foreign-document@example.test', acquisitionSource: 'direct', lifecycleStage: 'customer' });
  } finally { await Promise.all([operators.close(), accounts.close()]); }
  // Owner-controlled setup is deliberately separate from request-time authority.
  await installer.query('INSERT INTO public.commerce_operators(id,label) VALUES($1,$2)', [operatorId, 'Synthetic operator']);
  hosts.push(await start('supplements'), await start('coffee'));
  customerCookie = await login(false, customerEmail);
  parcelCookie = await login(false, parcelEmail);
  operatorCookie = await login(true, operatorEmail);
}, postgresSetupTimeoutMs);

afterAll(async () => {
  for (const child of children) if (child.exitCode === null) {
    const exited = once(child, 'exit'); child.kill('SIGTERM'); await exited;
  }
  await closePostgres(container, [bootstrap, installer, runtime]);
  if (scratch) rmSync(scratch, { recursive: true, force: true });
}, postgresTeardownTimeoutMs);

async function purchase(paid: boolean, cookie = customerCookie, subscriptionEmail?: string) {
  const subscription = subscriptionEmail !== undefined;
  const config = configurations.supplements!;
  const cart = { schemaVersion: 1, configuration: config.id, mode: subscription ? 'subscription' : 'one_time', cadenceDays: subscription ? config.offer.defaultCadenceDays : null,
    lines: [{ sku: config.offer.products[0]!.sku, quantity: config.offer.minUnits }] };
  const input = { cart, ...(subscription && { acquisitionCapability: 'subscription-acquisition.v1' }), email: subscriptionEmail ?? `guest-${randomUUID()}@example.test`,
    configuration: config.id, country: config.market.country, termsAccepted: true, termsRevision: config.legal.revision,
    locale: 'en', firstName: 'Example', lastName: 'Customer', phone: '123456789', line1: '1 Example Street', city: 'Example', postalCode: '12345' };
  const reviewed = await action('offer.validate', input, cookie);
  if (!reviewed.body.ok) throw new Error('starter_fixture_quote_' + reviewed.body.code);
  const created = await action('checkout.create', { ...input, ...(subscription && { ...reviewed.body.value.renewalNotice, quoteAcceptance: reviewed.body.value.quoteAcceptance }), expectedTotal: reviewed.body.value.expectedTotal }, cookie);
  if (!created.body.ok) throw new Error('starter_fixture_checkout_' + created.body.code);
  const orderRef = created.body.value.orderRef as string;
  if (paid) {
    const result = await action('payment.simulate', { orderRef, token: created.body.value.token, outcome: 'captured' }, cookie);
    if (!result.body.ok) throw new Error('starter_fixture_payment_' + result.body.code);
  }
  return orderRef;
}

async function invoiceFixture(mode: 'pending' | 'issued' | 'corrected' | 'retry' | 'guest') {
  const orderId = await purchase(true, mode === 'guest' ? '' : customerCookie);
  const order = (await runtime.query('SELECT total_amount_minor,currency_code FROM public.commerce_orders WHERE id=$1', [orderId])).rows[0]!;
  const intent = (await runtime.query('SELECT id FROM public.commerce_settlement_intents WHERE order_id=$1', [orderId])).rows[0]!.id;
  const total = Number(order.total_amount_minor), currency = order.currency_code;
  const store = invoices.createPostgresBillingInvoiceStore(runtime, { seller: { read: async () => ({ kind: 'found', seller, revisionRef: 'seller-v1' }) } });
  const duty = await store.captureDuty({ requestKey: `invoice:${orderId}`, sourceKind: 'paid', sourceId: randomUUID(), orderId,
    occurredAt: proof.observedAt, evidence: { settlementIntentId: intent, amountMinor: total, currency } });
  if ('kind' in duty) throw new Error('starter_fixture_invoice_duty');
  const items = (await runtime.query('SELECT quantity,unit_amount_minor,line_amount_minor FROM public.commerce_order_items WHERE order_id=$1 ORDER BY line_ordinal', [orderId])).rows;
  const buyer=await store.readCapturedBuyer(orderId);
  if(!buyer || !(buyer.name || buyer.companyName))throw Error('starter_invoice_buyer_required');
  const facts: InvoiceFacts = { factRevision: `facts:${orderId}`, policyVersion: 'sandbox-v1',
    refs: { orderId, orderRef: `ORDER/${orderId}`, invoiceRef: `INVOICE/${orderId}` },
    dates: { issueDate: '2026-11-01', sellDate: '2026-11-01', handedOverAt: null, paymentCompletedAt: proof.observedAt },
    documentKind: 'sandbox-document', clearanceRequired: false, currency,
    buyer: { ...buyer, name: (buyer.name || buyer.companyName)!, taxIdentifier: buyer.taxId ? {scheme:'synthetic',value:buyer.taxId} : null },
    payment: { intentRef: intent, providerRef: 'sandbox-money', providerPaymentRef: null, amountMinor: total, currency, localSettlementState: 'matched' },
    orderMoney: null, lines: items.map(item => ({ description: 'Synthetic item', quantity: item.quantity,
      unitNetMinor: Number(item.unit_amount_minor), unitGrossMinor: Number(item.unit_amount_minor),
      totalNetMinor: Number(item.line_amount_minor), totalTaxMinor: 0, totalGrossMinor: Number(item.line_amount_minor), taxRateBps: 0,
      positionKind: 'item', catalogTotalGrossMinor: null, discountAllocatedMinor: null, shippingGrossMinor: null, shippingDiscountMinor: null })),
    totalNetMinor: total, totalTaxMinor: 0, totalGrossMinor: total, chargedTotalGrossMinor: total };
  await store.installFacts({ dutyId: duty.dutyId, facts });
  const sweep = await store.sweep(100);
  if ('kind' in sweep) throw new Error('starter_fixture_sweep');
  const lease = sweep.claims.find(row => row.dutyId === duty.dutyId)!;
  const prepared = await store.prepareFacts(lease);
  if ('kind' in prepared || prepared.status !== 'ready') throw new Error('starter_fixture_prepare');
  await store.finishFacts({ ...lease, result: { ...prepared, status: 'ready' } });
  const captured = native.createCapturedPostgresInvoiceProvider(runtime, { enabled: true, providerRef });
  const money: InvoiceHostPorts['money'] = { read: async () => ({ kind: 'observed', status: 'succeeded', amountMinor: total, currency, proof }) };
  const issue = () => invoices.runNativeInvoiceIssueJob({ store, provider: captured.provider, money,
    readLocalPayment: () => money.read({ intentRef: intent, providerRef: 'sandbox-money', providerPaymentRef: null,
      expectedMoney: { amountMinor: total, currency } }), providerRef, orderId });
  if (mode === 'retry') {
    const batch = await store.claim({ providerRef, orderId, limit: 1, visibilitySeconds: 300 });
    if ('kind' in batch || !batch[0]) throw new Error('starter_fixture_claim');
    await store.fail({ claim: batch[0], retrySeconds: 123, kind: 'retryable', phase: 'before_send', proof: null });
  } else if (mode !== 'pending') {
    expect(await issue()).toMatchObject({ failures: 0 });
    expect(await issue()).toMatchObject({ updated: 0 });
    if (mode === 'corrected') {
      await store.requestReversal({ requestKey: `reverse:${orderId}`, orderId, reason: 'order_refunded', proof });
      expect(await issue()).toMatchObject({ failures: 0 });
    }
  }
  return { orderId, total, dutyId: duty.dutyId };
}

async function snapshot() {
  const tables = (await installer.query(`SELECT tablename FROM pg_tables WHERE schemaname='public' AND
    (tablename LIKE 'commerce_%' OR tablename LIKE 'payment_%' OR tablename LIKE 'fulfillment_%'
    OR tablename LIKE 'inventory_%' OR tablename LIKE 'subscription%' OR tablename LIKE 'invoicing_%'
    OR tablename LIKE 'accounting_%' OR tablename LIKE '%outbox%') ORDER BY tablename`)).rows;
  const result: Record<string, string> = {};
  for (const { tablename } of tables) {
    if (!/^[a-z0-9_]+$/.test(tablename)) throw new Error('starter_snapshot_table_invalid');
    result[tablename] = (await installer.query(`SELECT coalesce(jsonb_agg(row ORDER BY row::text),'[]'::jsonb)::text AS value FROM
      (SELECT to_jsonb(t) AS row FROM public."${tablename}" t) x`)).rows[0]!.value;
  }
  return result;
}

// These are case deadlines, not expected runtimes. The installed snapshot matrix
// is measured separately from the existing extraction/container setup.
const shipmentReadTimeoutMs = 60000;
for (const zone of ['default', 'Etc/GMT-9', 'Etc/GMT+5']) it(`reads shipment snapshots without writes in ${zone}`, async () => {
  const orderId = await purchase(true);
  await installer.query("INSERT INTO public.fulfillment_ports(port_key,provider_type,routable) VALUES('starter-read-port','3pl',true) ON CONFLICT DO NOTHING");
  const shipment = await fulfillment.createPostgresFulfillmentShipmentSpinePort(runtime, { portKey: 'starter-read-port' })
    .createShipment({ idempotencyKey: `read-${orderId}`, orderId, requestedAt: '2026-11-04T12:00:00Z' });
  const shipmentId = shipment.shipmentId;
  const original = (await runtime.query('SELECT public.commerce_view_shipment_destination($1::uuid) AS value', [shipmentId])).rows[0].value;
  // Owner-only fixture facts model an already pinned parcel and a newer order
  // destination. The read under test cannot create or alter either binding.
  const clone = async (line1: string) => (await installer.query(`INSERT INTO public.commerce_destinations(client_id,address,created_at)
    SELECT client_id,jsonb_set(address,'{line1}',to_jsonb($2::text)),'2026-11-04T12:00:00Z'
    FROM public.commerce_destinations WHERE id=$1 RETURNING id`, [original.destinationId, line1])).rows[0].id;
  const pinned = await clone('Pinned example street'), current = await clone('Current example street');
  const beforeUnpinned = await snapshot();
  expect((await action('operator.shipment', { shipmentRef: shipmentId.toUpperCase() })).body)
    .toMatchObject({ ok: true, value: { order: { id: shipmentId, orderId } } });
  expect((await action('operator.shipments')).body.ok).toBe(true);
  expect(await snapshot()).toEqual(beforeUnpinned);
  await installer.query("INSERT INTO public.commerce_destination_bindings(shipment_id,destination_id,updated_at) VALUES($1,$2,'2026-11-04T12:00:00Z')", [shipmentId, pinned]);
  await installer.query("UPDATE public.commerce_destination_bindings SET destination_id=$2,updated_at='2026-11-04T12:00:00Z' WHERE order_id=$1", [orderId, current]);
  const before = await snapshot();
  for (const selector of [{ shipmentRef: shipmentId.toUpperCase() }, { orderRef: orderId.toUpperCase() },
    { orderRef: orderId.slice(0, 18).toUpperCase() + orderId.slice(18) },
    { shipmentRef: shipmentId.slice(0, 18).toUpperCase() + shipmentId.slice(18), orderRef: randomUUID() }]) {
    for (let repeat = 0; repeat < 2; repeat++) {
      const result = await action('operator.shipment', selector);
      expect(result.body).toMatchObject({ ok: true, value: { order: { id: shipmentId, orderId, clientId: null,
        providerKind: null, shippingAddress: { addressId: null, line1: 'Pinned example street' } } } });
    }
  }
  for (let repeat = 0; repeat < 2; repeat++) {
    const result = await action('operator.shipments', { status: 'created', page: 1, pageSize: 100 });
    expect(result.body.ok).toBe(true);
    expect(result.body.value.orders.find((order: { id: string }) => order.id === shipmentId)).toMatchObject({
      shippingAddress: { line1: 'Pinned example street' }, inventory: { locationId: null, locationCode: null },
      lines: [expect.objectContaining({ id: null, inventoryReservationIds: [] })] });
  }
  expect((await runtime.query("SELECT public.commerce_read_destination('order',$1::uuid) AS value", [orderId])).rows[0].value)
    .toMatchObject({ destinationId: current, address: { line1: 'Current example street' } });
  expect((await action('operator.shipment', { shipmentRef: randomUUID() })).body.code).toBe('starter_shipment_not_found');
  expect((await action('operator.shipment', { shipmentRef: orderId })).body.code).toBe('starter_shipment_not_found');
  expect((await action('operator.shipment', { shipmentRef: shipmentId }, customerCookie)).body.code).toBe('operator_required');
  expect(await snapshot()).toEqual(before);
  const zonePool = new Pool({ connectionString: runtimeConnection,
    ...(zone === 'default' ? {} : { options: `-c timezone=${zone}` }) });
  let queries = 0, snapshots = 0;
  const observedPool = { async connect() {
    const db = await zonePool.connect();
    return { async query(sql: string, values?: unknown[]) {
      queries++;
      if (sql.startsWith('SELECT') || sql.startsWith('WITH')) {
        const state = (await db.query(`SELECT current_setting('transaction_isolation') AS isolation,
          current_setting('transaction_read_only') AS readonly,current_setting('TimeZone') AS zone`)).rows[0];
        expect(state).toEqual({ isolation: 'repeatable read', readonly: 'on', zone: zone === 'default' ? 'Etc/UTC' : zone });
        snapshots++;
      }
      return db.query(sql, values);
    }, release: () => db.release() };
  } } as unknown as Pool;
  const context = { actor: { customerRef: null, operatorRef: operatorId, principalRef: operatorId },
    commandKey: randomUUID(), config: configurations.supplements! };
  try {
    const actions = composeReads(observedPool, async () => true);
    expect(await actions['operator.shipment']!({ shipmentRef: shipmentId.toUpperCase() }, context)).toMatchObject({ ok: true });
    expect(await actions['operator.shipments']!({}, context)).toMatchObject({ ok: true });
    const successfulQueries = queries;
    const refused = composeReads(observedPool, async () => false);
    for (const operation of ['operator.shipments', 'operator.shipment'] as const) {
      expect(await refused[operation]!({ shipmentRef: shipmentId, operatorRef: operatorId }, context)).toEqual({ ok: false, code: 'operator_required' });
    }
    expect(await actions['operator.shipment']!({ documentRef: shipmentId }, context)).toEqual({ ok: false, code: 'starter_input_invalid' });
    expect(await actions['operator.shipment']!({ shipmentRef: shipmentId, principalRef: randomUUID() }, context))
      .toEqual({ ok: false, code: 'starter_input_invalid' });
    expect(await actions['operator.shipments']!({ orderRef: orderId }, context))
      .toEqual({ ok: false, code: 'starter_input_invalid' });
    expect(queries).toBe(successfulQueries);
    expect(snapshots).toBeGreaterThan(3);
    expect(await snapshot()).toEqual(before);
  } finally { await zonePool.end(); }
  browserShipmentRef = shipmentId;
}, shipmentReadTimeoutMs);

it('registers both destination privacy owners in the extracted native starter', () => {
  const registry = createInstalledRegistry();
  expect(registry.contributors.map(c => c.id)).toEqual(expect.arrayContaining(['destination-receipts', 'destination-documents']));
  expect(registry.missingContributors).toEqual([]);
});

it('reads pending, issued, corrected, retry and guest summaries and owned PDF bytes with no read effects', async () => {
  let issued: Awaited<ReturnType<typeof invoiceFixture>> | undefined;
  for (const mode of ['pending', 'issued', 'corrected', 'retry', 'guest'] as const) {
    const fixture = await invoiceFixture(mode);
    const before = await snapshot();
    const result = await action('operator.invoice', { orderRef: fixture.orderId.toUpperCase(), accountRef: operatorId });
    if (!result.body.ok) throw new Error('starter_operator_invoice_' + result.body.code);
    const summary = result.body.value;
    expect(summary.orderId).toBe(fixture.orderId.toUpperCase());
    expect(summary.documents.length).toBe(mode === 'corrected' ? 2 : 1);
    expect(summary.customerPrincipalRef).toBe(mode === 'guest' ? null : principalId);
    expect(summary.status).toBe(mode === 'pending' ? 'issue_requested' : mode === 'retry' ? 'outbox_failed' : mode === 'corrected' ? 'issued' : 'issued');
    if (mode === 'corrected') expect(summary.documents.map((document: { totalGrossMinor: number }) => document.totalGrossMinor)).toEqual([fixture.total, -fixture.total]);
    if (mode === 'retry') expect(summary.duties.duties[0]).toMatchObject({ attempts: 1, diagnosticCode: 'retryable' });
    if (mode === 'corrected') {
      const history = await action('account.invoice', { orderRef: fixture.orderId.toUpperCase() }, customerCookie);
      expect(history.body.ok).toBe(true);
      expect(history.body.value.documents.map((document: { role: string }) => document.role)).toEqual(['original', 'correction']);
      for (const document of history.body.value.documents) {
        const download = await action('account.invoice', { orderRef: fixture.orderId.toUpperCase(),
          documentRef: document.documentRef.toUpperCase() }, customerCookie);
        expect(download.body.ok).toBe(true);
      }
    }
    expect(await snapshot()).toEqual(before);
    if (mode === 'issued') issued = fixture;
  }
  if (!issued) throw new Error('starter_issued_fixture_missing');
  const history = await action('account.invoice', { orderRef: issued.orderId.toUpperCase(), accountRef: operatorId }, customerCookie);
  expect(history.body.ok).toBe(true);
  const documentRef = history.body.value.documents[0].documentRef;
  const pdf = await action('account.invoice', { orderRef: issued.orderId.toUpperCase(), documentRef: documentRef.toUpperCase(),
    accountRef: operatorId, receipt: 'forged' }, customerCookie);
  expect(pdf.body.ok).toBe(true);
  expect(pdf.response.headers.get('cache-control')).toBe('no-store');
  expect(pdf.body.value.contentType).toBe('application/pdf');
  expect(Buffer.from(pdf.body.value.base64, 'base64').toString().includes('NON-FISCAL TEST DOCUMENT')).toBe(true);
  expect(pdf.body.value.fileName.endsWith('.pdf')).toBe(true);
  const foreignCookie = await login(false, 'foreign-document@example.test');
  expect((await action('account.invoice', { orderRef: issued.orderId, documentRef }, foreignCookie)).body.code).toBe('starter_invoice_denied');
  expect((await action('account.invoice', { orderRef: issued.orderId, documentRef: randomUUID() }, customerCookie)).body.code).toBe('starter_invoice_denied');
  expect((await action('operator.invoice', { orderRef: randomUUID() })).body.code).toBe('starter_invoice_missing');
  const orderItemId = (await runtime.query('SELECT id FROM public.commerce_order_items WHERE order_id=$1 LIMIT 1', [issued.orderId])).rows[0]!.id;
  writeFileSync(join(scratch, 'browser-fixture.json'), JSON.stringify({ mailbox: join(app, '.context/captured-messages/identity.jsonl'),
    customerEmail, operatorEmail, orderRef: issued.orderId, documentRef, orderItemId, shipmentRef: browserShipmentRef }));
}, 120000);

// Measured separately from installation and browser challenge-window waits.
const adminReadRefusalTimeoutMs = 60000;
it('admits an active distributor session but refuses admin-only OMS, shipment and invoice reads before I/O', async () => {
  expect((await runtime.query('SHOW TimeZone')).rows[0].TimeZone).toBe('Etc/UTC');
  const distributorId = randomUUID(), email = 'document-distributor@example.test';
  // Same owner-seeded active legacy membership as the identity upgrade witness;
  // challenge issuance/redemption and request-time admission remain native.
  await installer.query('INSERT INTO public.platform_human_principals(principal_id,email) VALUES($1,$2)', [distributorId, email]);
  await installer.query(`INSERT INTO public.platform_human_memberships
    (principal_id,role,membership_state,membership_provenance,membership_accepted_at)
    VALUES($1,'distributor','active','legacy',now())`, [distributorId]);
  const cookie = await login(true, email);
  const { orderId } = await invoiceFixture('issued');
  await installer.query("INSERT INTO public.fulfillment_ports(port_key,provider_type,routable) VALUES('starter-read-port','3pl',true) ON CONFLICT DO NOTHING");
  const { shipmentId } = await fulfillment.createPostgresFulfillmentShipmentSpinePort(runtime, { portKey: 'starter-read-port' })
    .createShipment({ idempotencyKey: `distributor-read-${orderId}`, orderId, requestedAt: '2026-11-04T12:00:00Z' });
  expect((await installer.query('SELECT id FROM public.fulfillment_shipments WHERE id=$1', [shipmentId])).rows)
    .toEqual([{ id: shipmentId }]);
  expect((await installer.query('SELECT id FROM public.accounting_documents WHERE order_id=$1', [orderId])).rows)
    .toHaveLength(1);
  const before = await snapshot();
  const fence = await installer.connect();
  try {
    await fence.query('BEGIN');
    // These are the first read tables of the real OMS/shipment/invoice ports. An
    // accidentally admitted read cannot complete while these fences are held.
    await fence.query('LOCK TABLE public.fulfillment_shipments, public.commerce_orders, public.accounting_documents IN ACCESS EXCLUSIVE MODE');
    for (const [operation, payload] of [
      ['operator.orders', {}],
      ['operator.order', { orderRef: orderId }],
      ['operator.shipments', {}],
      ['operator.shipment', { shipmentRef: shipmentId }],
      ['operator.invoice', { orderRef: orderId }],
    ] as const) {
      expect((await action(operation, payload, cookie)).body).toEqual({ ok: false, code: 'operator_required' });
      expect((await fence.query(`SELECT count(*)::int AS blocked FROM pg_locks l
        JOIN pg_stat_activity a ON a.pid=l.pid WHERE a.usename='starter_runtime'
        AND a.datname=current_database() AND NOT l.granted AND l.relation=ANY($1::regclass[])`,
      [['public.fulfillment_shipments', 'public.commerce_orders', 'public.accounting_documents']])).rows)
        .toEqual([{ blocked: 0 }]);
    }
  } finally {
    try { await fence.query('ROLLBACK'); } finally { fence.release(); }
  }
  expect(await snapshot()).toEqual(before);
}, adminReadRefusalTimeoutMs);

it('reads customer support with current roster authority on repeated starter requests', async () => {
  const { rows: [customer] } = await installer.query('SELECT id FROM public.clients WHERE principal_id=$1', [principalId]);
  const reads = [
    { operation: 'operator.customerSearch', input: { query: customerEmail },
      value: { candidates: [expect.objectContaining({ subjectId: customer.id, email: customerEmail })] } },
    { operation: 'operator.customer', input: { customerRef: customer.id },
      value: { subject: { subjectId: customer.id, email: customerEmail } } },
  ];
  try {
    await installer.query('INSERT INTO public.platform_communication_operators(principal_id,active) VALUES ($1,true)', [operatorId]);
    for (const { operation, input, value } of reads) {
      const first = await action(operation, input);
      expect(first.response.status).toBe(200);
      expect(first.body).toMatchObject({ ok: true, value });
      expect((await action(operation, input)).body).toEqual(first.body);
      expect((await action(operation, input, customerCookie)).body).toEqual({ ok: false, code: 'operator_required' });
    }
    await installer.query('UPDATE public.platform_communication_operators SET active=false WHERE principal_id=$1', [operatorId]);
    for (const { operation, input } of reads) {
      const refused = await action(operation, input);
      expect(refused.response.status).toBe(409);
      expect(refused.body).toEqual({ ok: false, code: 'customer_support_read_failed' });
    }
  } finally {
    await installer.query('DELETE FROM public.platform_communication_operators WHERE principal_id=$1', [operatorId]);
  }
});

it('admits operator order reads on isolated managed admin routes with noindex', async () => {
  const paidOrderId = await purchase(true);
  for (const op of ['operator.orders', 'operator.customerSearch', 'operator.partners', 'operator.reviews', 'operator.bundles', 'operator.catalogDrafts']) {
    for (const cookie of ['', customerCookie]) {
      expect((await action(op, {}, cookie)).body.code).toBe('operator_required');
    }
  }
  const listed = await action('operator.orders', {}, operatorCookie);
  expect(listed.body.ok).toBe(true);
  expect(listed.body.value.orders.some((row: { orderId: string }) => row.orderId === paidOrderId)).toBe(true);
  const detail = await action('operator.order', { orderRef: paidOrderId }, operatorCookie);
  expect(detail.body).toMatchObject({ ok: true, value: { order: { orderId: paidOrderId } } });
  const customers = await action('operator.customerSearch', { query: customerEmail }, operatorCookie);
  expect(customers.body.code).toBe('customer_support_read_failed');
  const held = await action('operator.hold', { orderRef: paidOrderId, reason: 'manual_support' }, operatorCookie);
  expect(held.body.ok).toBe(true);
  const holdId = held.body.value.hold.id;
  expect((await action('operator.release', { holdRef: holdId }, operatorCookie)).body.ok).toBe(true);
  expect((await action('operator.partners', {}, operatorCookie)).body.ok).toBe(true);
  expect((await action('operator.reviews', {}, operatorCookie)).body.ok).toBe(true);
  expect((await action('operator.bundles', {}, operatorCookie)).body.ok).toBe(true);
  for (const path of ['/admin', '/pl/admin']) {
    const page = await fetch(`${hosts[0]!.baseURL}${path}`);
    expect(page.status).toBe(200);
    expect(page.headers.get('x-robots-tag')).toBe('noindex, nofollow');
    expect(page.headers.get('x-openlup-client-build')).toMatch(/^managed:/u);
    expect(await page.text()).not.toContain('data-openlup-ssr');
  }
});

it('handles a held delivery case, replay, private escalation and actual replacement arrival', async () => {
  const orderRef = await purchase(true, parcelCookie, parcelEmail);
  await installer.query("INSERT INTO public.fulfillment_ports(port_key,provider_type,routable) VALUES('case-port','simulator',true)");
  const { shipmentId } = await fulfillment.createPostgresFulfillmentShipmentSpinePort(runtime, { portKey: 'case-port' })
    .createShipment({ idempotencyKey: randomUUID(), orderId: orderRef });
  await runtime.query('SELECT public.fulfillment_capture_parcel_contact($1,$2)', [shipmentId,
    { schemaVersion: 1, source: 'contact', revision: 1, recipientName: 'Example Customer', contactEmail: parcelEmail,
      contactPhone: '+999123456789', line1: '1 Example Street', line2: null, city: 'Example', postalCode: '12345', country: 'ZZ',
      deliveryInstructions: null, courierInstructions: null, selectedDelivery: { providerKind: configurations.supplements!.purchase.stock.providerRef,
        carrierKind: 'synthetic-carrier', service: 'synthetic-service', deliveryKind: 'courier' } }]);
  const note = 'Private escalation for the carrier desk';
  const escalated = await action('operator.omsAddNote', { orderId: orderRef, note, visibility: 'internal' });
  expect(escalated.body).toMatchObject({ ok: true, value: { operation: { actorUserId: operatorId } } });
  const held = await action('operator.hold', { orderRef, reason: 'manual_support', note });
  expect(held.body.ok).toBe(true);
  const replace = { orderRef, expectedShipmentRef: shipmentId, reason: 'lost', confirmed: true };
  expect((await action('operator.replacement', replace)).body.ok).toBe(false);
  expect((await action('operator.release', { holdRef: held.body.value.hold.id, note: 'Verified' })).body.ok).toBe(true);
  expect((await action('operator.replacement', { ...replace, expectedShipmentRef: randomUUID() })).body.code)
    .toBe('starter_fulfillment_stale_parcel');
  const key = randomUUID();
  const replaced = (await action('operator.replacement', replace, operatorCookie, key)).body;
  expect(replaced).toMatchObject({ ok: true, value: { replacement: { replacesFulfillmentOrderId: shipmentId } } });
  expect((await action('operator.replacement', replace, operatorCookie, key)).body.replayed).toBe(true);
  const shipmentRef = replaced.value.replacement.fulfillmentOrderId;
  const parcel = { shipmentRef, confirmed: true };
  expect((await action('operator.label', { ...parcel, providerKind: 'carrier', providerTrackingId: randomUUID() })).body.ok).toBe(true);
  const check = (await action('operator.hold', { orderRef, reason: 'manual_support' })).body;
  expect(check.ok).toBe(true);
  const handoffKey = randomUUID();
  const handoff = (cookie = operatorCookie) => action('operator.handoff', parcel, cookie, handoffKey);
  expect((await handoff()).body).toMatchObject({ ok: false, code: 'starter_fulfillment_active_hold' });
  expect((await action('operator.release', { holdRef: check.value.hold.id })).body.ok).toBe(true);
  expect((await handoff()).body).toMatchObject({ ok: true, value: { status: 'handed_over', consumedReservationCount: 1 } });
  expect((await handoff()).body.replayed).toBe(true);
  expect((await action('operator.handoff', parcel)).body.replayed).toBe(true);
  expect((await installer.query(`SELECT actor_user_id FROM public.fulfillment_shipment_operations
    WHERE shipment_id=$1 AND payload->>'toStatus'='handed_over'`, [shipmentRef])).rows).toEqual([{ actor_user_id: operatorId }]);
  expect((await action('operator.delivery', { ...parcel, status: 'in_transit' })).body.ok).toBe(true);
  const buyer = (await action('account.orderDetail', { orderRef }, parcelCookie)).body;
  expect(buyer.ok).toBe(true);
  expect(buyer.value.order.parcels.map((p: { fulfillmentOrderId: string }) => p.fulfillmentOrderId)).toEqual([shipmentId, shipmentRef]);
  expect(JSON.stringify(buyer)).not.toContain(note);
  const detail = (await action('operator.omsGetOrderDetail', { orderId: orderRef })).body;
  expect(JSON.stringify(detail)).toContain(note);

  const { rows: [review] } = await installer.query(`INSERT INTO public.subscription_delivery_alignment_cases
    (shipment_id,predecessor_order_id,subscription_id,predecessor_cycle_id,captured_mode,state,evidence_kind,manual_review_reason)
    SELECT $2,o.id,sc.subscription_id,sc.id,'auto_align','manual_review','fulfillment_exception','fixture'
    FROM public.commerce_orders o JOIN public.subscription_cycles sc ON sc.id=o.subscription_cycle_id WHERE o.id=$1
    RETURNING id,subscription_id`, [orderRef, shipmentId]);
  const state = async () => (await installer.query(`SELECT c.state,s.next_cycle_at FROM public.subscription_delivery_alignment_cases c
    JOIN public.subscriptions s ON s.id=c.subscription_id WHERE c.id=$1`, [review.id])).rows[0];
  const before = await state();
  const confirm = async (id: string) => (await action('account.deliveryAlignmentConfirm', {
    subscriptionRef: review.subscription_id, shipmentRef: id, deliveredConfirmed: true }, parcelCookie)).body;
  expect((await confirm(shipmentId)).code).toBe('delivery_alignment_replacement_required');
  expect((await confirm(shipmentRef)).code).toBe('delivery_alignment_replacement_not_delivered');
  expect(await state()).toEqual(before);
  expect((await action('operator.delivery', { ...parcel, status: 'delivered' })).body.ok).toBe(true);
  const successor = (await action('operator.replacement', { ...replace, expectedShipmentRef: shipmentRef, reason: 'damaged' })).body;
  expect(successor).toMatchObject({ ok: true, value: { replacement: { replacesFulfillmentOrderId: shipmentRef } } });
  const latest = { shipmentRef: successor.value.replacement.fulfillmentOrderId, confirmed: true };
  expect((await action('operator.shipment', { orderRef })).body.value.order.id).toBe(latest.shipmentRef);
  expect((await action('operator.label', { ...latest, providerKind: 'carrier', providerTrackingId: randomUUID() })).body.ok).toBe(true);
  expect((await action('operator.handoff', latest)).body.ok).toBe(true);
  expect((await confirm(shipmentRef)).code).toBe('delivery_alignment_replacement_superseded');
  expect((await confirm(latest.shipmentRef)).code).toBe('delivery_alignment_replacement_not_delivered');
  expect(await state()).toEqual(before);
  // A historical sibling leaves the delivered parcel current on its branch.
  // The other live obligation must still block settling the whole order.
  const link = (parent: string) => installer.query('UPDATE public.fulfillment_shipments SET replaces_shipment_id=$2 WHERE id=$1',
    [latest.shipmentRef, parent]);
  await link(shipmentId);
  expect((await confirm(shipmentRef)).code).toBe('delivery_alignment_newer_replacement_undelivered');
  expect(await state()).toEqual(before);
  await link(shipmentRef);
  expect((await action('operator.delivery', { ...latest, status: 'delivered' })).body.ok).toBe(true);
  expect(await confirm(latest.shipmentRef)).toMatchObject({ ok: true, value: { state: 'aligned' } });
  const after = await state();
  expect(after.next_cycle_at.getTime()).toBeGreaterThanOrEqual(before.next_cycle_at.getTime());
  expect((await confirm(latest.shipmentRef)).ok).toBe(false);
  expect(await state()).toEqual(after);

  // The same open order and existing handoff receipt confer no authority after removal.
  const email = 'case-admin@example.test', principal = randomUUID();
  await installer.query('INSERT INTO public.platform_human_principals(principal_id,email) VALUES($1,$2)', [principal, email]);
  await installer.query(`INSERT INTO public.platform_human_memberships
    (principal_id,role,membership_state,membership_provenance,membership_accepted_at)
    VALUES($1,'admin','active','legacy',now())`, [principal]);
  const cookie = await login(true, email);
  expect((await action('operator.omsGetOrderDetail', { orderId: orderRef }, cookie)).body.ok).toBe(true);
  const invitations = identity.createDirectOperatorInvitationStore({ connectionString: container!.connectionString });
  try { await invitations.remove({ actorPrincipalId: operatorId, targetPrincipalId: principal }); }
  finally { await invitations.close(); }
  expect((await handoff(cookie)).body.code).toBe('operator_required');
  expect((await action('operator.omsGetOrderDetail', { orderId: orderRef }, cookie)).body.code).toBe('operator_required');
}, 60000);

it('gives an operator both ways out of a renewal held by an order without a parcel', async () => {
  const port = async () => {
    const lines: string[] = [];
    const { installManualFulfillmentPort } = await import(/* @vite-ignore */ pathToFileURL(join(app, 'installation/install.ts')).href);
    const { default: pg } = await import('pg');
    const url = new URL(container!.connectionString); url.username = 'starter_install';
    await installManualFulfillmentPort(configurations.supplements!, () => new pg.Client({ connectionString: url.toString() }), { write: (line: string) => lines.push(line) });
    return JSON.parse(lines.at(-1)!);
  };
  const { rows: [{ mode }] } = await installer.query('SELECT public.subscription_delivery_alignment_get_mode() AS mode');
  await installer.query("SELECT public.subscription_delivery_alignment_set_mode('auto_align')");
  try {
    const paid = async () => {
      const orderRef = await purchase(true, parcelCookie, parcelEmail);
      const { rows: [subscription] } = await installer.query(`SELECT s.id, s.next_cycle_at::text AS due FROM public.subscriptions s
        JOIN public.subscription_cycles c ON c.subscription_id=s.id JOIN public.commerce_orders o ON o.subscription_cycle_id=c.id WHERE o.id=$1`, [orderRef]);
      return { orderRef, id: subscription.id as string, due: subscription.due as string };
    };
    const admit = async (id: string, due: string) => (await installer.query(
      'SELECT public.subscription_delivery_alignment_admit_renewal($1,$2,$2) AS value', [id, due])).rows[0].value;
    const sent = await paid(), unsent = await paid();
    for (const { id, due } of [sent, unsent]) expect(await admit(id, due)).toMatchObject({ allowed: false });

    // Without a port the operator gets a named reason. The installer adds the port once and never enables one that was turned off.
    const prepare = { orderRef: sent.orderRef, confirmed: true };
    expect((await action('operator.prepareShipment', prepare)).body).toMatchObject({ ok: false, code: 'starter_fulfillment_port_not_registered' });
    expect(await port()).toMatchObject({ manualFulfillmentPort: 'routable' });
    await installer.query("UPDATE public.fulfillment_ports SET routable=false, unavailable_reason='closed' WHERE port_key='starter-manual'");
    expect(await port()).toMatchObject({ manualFulfillmentPort: 'unavailable' });
    expect((await action('operator.prepareShipment', prepare)).body).toMatchObject({ ok: false, code: 'starter_fulfillment_port_not_routable' });
    // A port of another type would mark the parcel as sent by a carrier.
    await installer.query("UPDATE public.fulfillment_ports SET routable=true, unavailable_reason=NULL, provider_type='3pl' WHERE port_key='starter-manual'");
    expect((await action('operator.prepareShipment', prepare)).body).toMatchObject({ ok: false, code: 'starter_fulfillment_port_not_routable' });
    await installer.query("UPDATE public.fulfillment_ports SET provider_type='manual' WHERE port_key='starter-manual'");

    expect((await action('operator.prepareShipment', prepare, parcelCookie)).body).toMatchObject({ ok: false, code: 'operator_required' });
    const prepared = (await action('operator.prepareShipment', prepare)).body;
    expect(prepared).toMatchObject({ ok: true, replayed: false, value: { orderId: sent.orderRef, status: 'created' } });
    const shipmentRef = prepared.value.fulfillmentOrderId;
    expect((await action('operator.prepareShipment', prepare)).body).toMatchObject({ ok: true, replayed: true, value: { fulfillmentOrderId: shipmentRef } });
    const parcel = { shipmentRef, confirmed: true };
    // Nothing can replace this parcel, so cancelling it would hold the renewal for good.
    expect((await action('operator.shipment', { orderRef: sent.orderRef })).body.value.order).toMatchObject({ id: shipmentRef, cancellationScope: null });
    expect((await action('operator.cancelFulfillment', { ...parcel, reason: 'changed plans' })).body.code).toBe('starter_fulfillment_subscription_parcel');
    expect((await action('operator.releaseRenewalHold', { orderRef: sent.orderRef, note: 'too early', confirmed: true })).body.code)
      .toBe('starter_renewal_hold_parcel_undelivered');
    // Pausing the subscription does not deliver the parcel.
    await installer.query("UPDATE public.subscriptions SET status='paused' WHERE id=$1", [sent.id]);
    expect((await action('operator.releaseRenewalHold', { orderRef: sent.orderRef, note: 'paused', confirmed: true })).body.code)
      .toBe('starter_renewal_hold_parcel_undelivered');
    await installer.query("UPDATE public.subscriptions SET status='active' WHERE id=$1", [sent.id]);
    expect((await action('operator.label', { ...parcel, providerKind: 'carrier', providerTrackingId: randomUUID() })).body.ok).toBe(true);
    expect((await action('operator.handoff', parcel)).body.ok).toBe(true);
    expect((await action('operator.delivery', { ...parcel, status: 'delivered' })).body.ok).toBe(true);
    const { rows: [moved] } = await installer.query('SELECT next_cycle_at::text AS due, next_cycle_at >= $2::timestamptz AS later FROM public.subscriptions WHERE id=$1', [sent.id, sent.due]);
    expect(moved.later).toBe(true);
    expect(await admit(sent.id, moved.due)).toMatchObject({ allowed: true });

    const release = { orderRef: unsent.orderRef, note: 'The goods are gone', confirmed: true };
    expect((await action('operator.releaseRenewalHold', release, parcelCookie)).body.code).toBe('operator_required');
    const releaseKey = randomUUID();
    expect((await action('operator.releaseRenewalHold', release, operatorCookie, releaseKey)).body).toMatchObject({ ok: true, replayed: false, value: { orderRef: unsent.orderRef, released: 1 } });
    expect((await action('operator.releaseRenewalHold', release, operatorCookie, releaseKey)).body).toMatchObject({ ok: true, replayed: true, value: { released: 1 } });
    expect((await action('operator.releaseRenewalHold', release)).body).toMatchObject({ ok: true, replayed: true, value: { released: 0 } });
    expect(await admit(unsent.id, unsent.due)).toMatchObject({ allowed: true });
    // Another way of ending the wait is not an earlier answer of an operator.
    await installer.query("UPDATE public.subscription_delivery_alignment_cases SET metadata=metadata-'manualResolution' WHERE predecessor_order_id=$1", [unsent.orderRef]);
    expect((await action('operator.releaseRenewalHold', release)).body.code).toBe('starter_renewal_hold_not_found');
    const early = (await paid()).orderRef;
    for (const orderRef of [early, await purchase(true)]) {
      expect((await action('operator.releaseRenewalHold', { ...release, orderRef })).body.code).toBe('starter_renewal_hold_not_found');
    }
    // A delivered order holds nothing, and a parcel on its way is the reason to wait, whatever happened before it.
    expect((await action('operator.releaseRenewalHold', { ...release, orderRef: sent.orderRef })).body.code).toBe('starter_renewal_hold_not_found');
    // A delivery that could not move the renewal date leaves a wait for the operator.
    expect((await installer.query(`UPDATE public.subscription_delivery_alignment_cases SET state='manual_review', manual_review_reason='open_dunning', shipment_id=$2
      WHERE predecessor_order_id=$1`, [sent.orderRef, shipmentRef])).rowCount).toBe(1);
    expect((await action('operator.releaseRenewalHold', { ...release, orderRef: sent.orderRef })).body).toMatchObject({ ok: true, replayed: false, value: { released: 1 } });
    // A paid order whose subscription has not started yet becomes the reason to wait as soon as it starts.
    const pending = await purchase(false, parcelCookie, parcelEmail);
    await runtime.query("SELECT public.commerce_record_settlement($1,id,'succeeded','late-start') FROM public.commerce_settlement_intents WHERE order_id=$2", [randomUUID(), pending]);
    expect((await installer.query('SELECT status, subscription_cycle_id FROM public.commerce_orders WHERE id=$1', [pending])).rows).toEqual([{ status: 'paid', subscription_cycle_id: null }]);
    const first = (await action('operator.prepareShipment', { orderRef: pending, confirmed: true })).body;
    expect(first.ok).toBe(true);
    expect((await action('operator.shipment', { orderRef: pending })).body.value.order).toMatchObject({ cancellationScope: null });
    expect((await action('operator.cancelFulfillment', { shipmentRef: first.value.fulfillmentOrderId, confirmed: true, reason: 'changed plans' })).body.code)
      .toBe('starter_fulfillment_subscription_parcel');
    for (const orderRef of [unsent.orderRef, early]) {
      expect((await action('operator.prepareShipment', { orderRef, confirmed: true })).body.ok).toBe(true);
      expect((await action('operator.releaseRenewalHold', { ...release, orderRef })).body.code).toBe('starter_renewal_hold_parcel_undelivered');
    }

    // The order of a real renewal takes the same way out, and its delivery lets the next one charge.
    const { createPrivateCapture } = await import(/* @vite-ignore */ pathToFileURL(join(app, 'host/private-capture.ts')).href);
    const { runScheduledRenewal } = await import(/* @vite-ignore */ pathToFileURL(join(app, 'host/scheduled-renewal.ts')).href);
    const config = structuredClone(configurations.supplements!);
    Object.assign(config.renewal, { enabled: true });
    config.renewal.sandbox.initial = 'succeeded';
    await installer.query("UPDATE public.subscriptions SET next_cycle_at=next_cycle_at+interval '900 days' WHERE id<>$1", [sent.id]);
    const nextCycle = async () => (await installer.query('SELECT next_cycle_at AS due FROM public.subscriptions WHERE id=$1', [sent.id])).rows[0].due as Date;
    let passes = 0;
    const renew = async () => {
      const due = await nextCycle();
      // A held renewal is tried again later, so every pass runs a day after the one before.
      await runScheduledRenewal(runtimeConnection, config, { capture: createPrivateCapture(join(scratch, 'renewal-mail')), now: () => new Date(due.getTime() + ++passes * 86_400_000).toISOString() });
      return (await installer.query(`SELECT o.id FROM public.commerce_orders o JOIN public.subscription_cycles c ON c.id=o.subscription_cycle_id
        WHERE c.subscription_id=$1 AND o.id<>$2 AND o.status='paid' AND c.status='paid'`, [sent.id, sent.orderRef])).rows.map(({ id }) => id as string);
    };
    const [renewed, ...others] = await renew();
    expect(others).toEqual([]);
    expect(renewed).toBeTruthy();
    const waiting = await nextCycle();
    expect(await renew(), 'the unsent renewal order holds the next one').toEqual([renewed]);
    const next = (await action('operator.prepareShipment', { orderRef: renewed!, confirmed: true })).body;
    expect(next, next.code).toMatchObject({ ok: true, replayed: false, value: { orderId: renewed } });
    const second = { shipmentRef: next.value.fulfillmentOrderId, confirmed: true };
    const parcels = (await action('operator.shipments', { page: 1, pageSize: 100 })).body;
    expect(parcels, parcels.code).toMatchObject({ ok: true });
    expect(parcels.value.orders.find((parcel: { id: string }) => parcel.id === second.shipmentRef).lines[0].sku).toBeTruthy();
    expect((await action('operator.label', { ...second, providerKind: 'carrier', providerTrackingId: randomUUID() })).body.ok).toBe(true);
    expect((await action('operator.handoff', second)).body.ok).toBe(true);
    expect((await action('operator.delivery', { ...second, status: 'delivered' })).body.ok).toBe(true);
    expect((await nextCycle()).getTime()).toBeGreaterThanOrEqual(waiting.getTime());
    expect(await renew()).toHaveLength(2);
  } finally {
    await installer.query('SELECT public.subscription_delivery_alignment_set_mode($1)', [mode]);
  }
}, 100000);

it('decides a release and a first parcel of one order in turn, whichever starts first', async () => {
  const { default: pg } = await import('pg');
  const other = new pg.Client({ connectionString: container!.connectionString });
  await other.connect();
  const { rows: [{ mode, pid }] } = await other.query('SELECT public.subscription_delivery_alignment_get_mode() AS mode, pg_backend_pid() AS pid');
  await other.query("SELECT public.subscription_delivery_alignment_set_mode('auto_align')");
  await other.query("INSERT INTO public.fulfillment_ports(port_key,provider_type) VALUES('starter-manual','manual') ON CONFLICT (port_key) DO NOTHING");
  /** Returns the connection that waits for the given one, so each step below runs only when the other call is blocked. */
  const blockedBy = async (holder: number) => {
    let waiter: number | undefined;
    await expect.poll(async () => waiter = (await installer.query('SELECT pid FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))', [holder])).rows[0]?.pid,
      { timeout: 10_000 }).toBeTruthy();
    return waiter!;
  };
  const held = async () => {
    const orderRef = await purchase(true, parcelCookie, parcelEmail);
    const { rows: [subscription] } = await installer.query(`SELECT s.id, s.next_cycle_at::text AS due FROM public.subscriptions s
      JOIN public.subscription_cycles c ON c.subscription_id=s.id JOIN public.commerce_orders o ON o.subscription_cycle_id=c.id WHERE o.id=$1`, [orderRef]);
    await installer.query('SELECT public.subscription_delivery_alignment_admit_renewal($1,$2,$2)', [subscription.id, subscription.due]);
    // The platform's own check for a parcel on its way covers active subscriptions only.
    await installer.query("UPDATE public.subscriptions SET status='paused' WHERE id=$1", [subscription.id]);
    return orderRef;
  };
  const state = async (orderRef: string) => (await installer.query(
    'SELECT state FROM public.subscription_delivery_alignment_cases WHERE predecessor_order_id=$1', [orderRef])).rows;
  const release = (orderRef: string) => action('operator.releaseRenewalHold', { orderRef, note: 'never sent', confirmed: true });
  try {
    // The parcel comes first: its transaction is still open when the release starts.
    const sent = await held();
    await other.query('BEGIN');
    await other.query("SELECT public.fulfillment_create_shipment($1,$2,'starter-manual')", [randomUUID(), sent]);
    const refused = release(sent);
    await blockedBy(pid);
    await other.query('COMMIT');
    expect((await refused).body.code).toBe('starter_renewal_hold_parcel_undelivered');
    expect(await state(sent)).toEqual([{ state: 'manual_review' }]);

    // The release comes first: it is stopped at the case that it is about to write, and the parcel waits for it.
    const unsent = await held();
    await other.query('BEGIN');
    await other.query('SELECT 1 FROM public.subscription_delivery_alignment_cases WHERE predecessor_order_id=$1 FOR UPDATE', [unsent]);
    const released = release(unsent);
    const releasing = await blockedBy(pid);
    const prepared = action('operator.prepareShipment', { orderRef: unsent, confirmed: true });
    await blockedBy(releasing);
    expect((await installer.query('SELECT 1 FROM public.fulfillment_shipments WHERE order_id=$1', [unsent])).rows).toEqual([]);
    await other.query('ROLLBACK');
    expect((await released).body).toMatchObject({ ok: true, value: { released: 1 } });
    expect((await prepared).body).toMatchObject({ ok: true, replayed: false });
    expect(await state(unsent)).toEqual([{ state: 'released' }]);

    // Renewal admission locks the subscription before the order, so a release that waits for the subscription holds no order yet.
    const queued = await held();
    await other.query('BEGIN');
    await other.query(`SELECT 1 FROM public.subscriptions WHERE id IN (SELECT subscription_id
      FROM public.subscription_delivery_alignment_cases WHERE predecessor_order_id=$1) FOR UPDATE`, [queued]);
    const last = release(queued);
    await blockedBy(pid);
    await other.query('SELECT 1 FROM public.commerce_orders WHERE id=$1 FOR UPDATE NOWAIT', [queued]);
    await other.query('ROLLBACK');
    expect((await last).body).toMatchObject({ ok: true, value: { released: 1 } });
  } finally {
    await other.query('ROLLBACK');
    await other.query('SELECT public.subscription_delivery_alignment_set_mode($1)', [mode]);
    await other.end();
  }
}, 60000);

it('binds cancellation to the reviewed scope and replays the original outcome', async () => {
  const orderRef = await purchase(true, parcelCookie);
  await installer.query("INSERT INTO public.fulfillment_ports(port_key,provider_type,routable) VALUES('cancel-port','simulator',true)");
  const { shipmentId } = await fulfillment.createPostgresFulfillmentShipmentSpinePort(runtime, { portKey: 'cancel-port' })
    .createShipment({ idempotencyKey: randomUUID(), orderId: orderRef });
  const request = { shipmentRef: shipmentId, reason: 'Carrier cancelled', confirmed: true };
  const key = randomUUID();
  const cancel = async (scope?: string) => (await action('operator.cancelFulfillment', { ...request, scope }, operatorCookie, key)).body;
  const review = async () => (await action('operator.shipment', { orderRef })).body.value.order.cancellationScope;
  const held = (await action('operator.hold', { orderRef, reason: 'manual_support' })).body;
  expect(await review()).toBe('parcel');
  expect((await cancel('order')).code).toBe('starter_fulfillment_stale_parcel');
  await installer.query("UPDATE public.fulfillment_shipments SET status='exception' WHERE id=$1", [shipmentId]);
  const event = randomUUID();
  await runtime.query('SELECT public.fulfillment_record_observation($1,$2,$3,$4)', [event, shipmentId,
    { providerStatus: { primary: 'CANCELLED' }, fact: { occurredAt: '2026-11-03T00:00:00Z' }, correlation: { fulfillmentRef: shipmentId } }, '2026-11-10T12:00:00Z']);
  await runtime.query('SELECT public.fulfillment_record_operator_status_evidence($1,$2)', [event, shipmentId]);
  expect(await review()).toBeNull();
  expect((await action('operator.release', { holdRef: held.value.hold.id })).body.ok).toBe(true);
  const state = async () => (await installer.query(`SELECT o.status, s.status AS shipment, r.status AS reservation,
    (SELECT count(*) FROM public.fulfillment_operator_receipts WHERE idempotency_key=$2) AS receipts
    FROM public.commerce_orders o JOIN public.fulfillment_shipments s ON o.id=s.order_id
    JOIN public.fulfillment_inventory_reservations r ON r.purchase_order_id=o.id WHERE o.id=$1`, [orderRef, key])).rows;
  const before = await state();
  expect(before).toMatchObject([{ status: 'paid', shipment: 'exception', reservation: 'committed', receipts: '0' }]);
  expect((await cancel('parcel')).code).toBe('starter_fulfillment_stale_parcel');
  expect((await cancel()).code).toBe('starter_fulfillment_stale_parcel');
  expect(await state()).toEqual(before);
  expect(await review()).toBe('order');
  expect(await cancel('order')).toMatchObject({ ok: true, replayed: false });
  expect(await cancel('order')).toMatchObject({ ok: true, replayed: true });
  expect((await cancel('parcel')).code).toBe('starter_fulfillment_stale_parcel');
  expect(await state()).toMatchObject([{ status: 'cancelled', shipment: 'cancelled', reservation: 'released', receipts: '1' }]);
});

it('invalidates the prior customer session when support corrects an identity', async () => {
  const email = 'case-customer@example.test';
  const accounts = identity.createPostgresAccountLinkStore({ connectionString: runtimeConnection });
  const principalId = randomUUID();
  const customer = await accounts.createAccount({ principalId, email, acquisitionSource: 'direct', lifecycleStage: 'customer' })
    .finally(() => accounts.close());
  const cookie = await login(false, email);
  expect((await action('account.orders', {}, cookie)).body.ok).toBe(true);
  const input = { customerId: customer.id, newEmail: 'corrected-case-customer@example.test', reason: 'Corrected by customer' };
  expect((await action('operator.customerCorrectEmail', input)).body).toMatchObject({ ok: true, value: { sessionsRevoked: true } });
  for (const host of hosts) {
    expect((await action('account.orders', {}, cookie, randomUUID(), host.baseURL)).body.code).toBe('customer_session_required');
  }
});

it('all three operation limits preserve the complete effect snapshot over replay and forgery', async () => {
  const orderRef = await purchase(false);
  const paid = await purchase(true);
  const before = await snapshot();
  for (const [operation, limit] of Object.entries(operationLimits)) {
    if (limit === undefined) throw new Error(`Missing operation limit for ${operation}`);
    const cookie = operation.startsWith('operator.') || operation === 'ingest.submit' ? operatorCookie : customerCookie;
    const key = randomUUID();
    for (const [commandKey, forgedRef] of [[key, orderRef], [key, orderRef], [randomUUID(), paid], [randomUUID(), randomUUID()]]) {
      const result = await action(operation, { orderRef: forgedRef, shipmentRef: forgedRef, returnRef: forgedRef, holdRef: forgedRef, reason: 'manual_support',
        actorUserId: operatorId, principalRef: principalId, receipt: { ok: true }, proofGrade: 'delivered' }, cookie, commandKey);
      expect(result.body.code).toBe(limit.code);
    }
  }
  const removed = await action('operator.returns');
  expect(removed.response.status).toBe(404);
  expect(removed.body.code).toBe('starter_operation_unknown');
  for (const host of hosts) {
    const status = (await action('application.status', {}, operatorCookie, randomUUID(), host.baseURL)).body.value.bindings;
    const unbound = new Set([
      'account.cart', 'catalogue.demoTarget', 'operator.catalogPublication', 'unsubscribe.apply',
      'tracking.read', 'research.submit', 'ingest.submit',
    ]);
    expect(operations).toEqual(expect.arrayContaining([...unbound, 'storefront.catalogue']));
    expect(status).toEqual(operations.map(operation => ({
      operation, declared: true, bound: !unbound.has(operation), checked: false,
    })));
    for (const operation of Object.keys(operationLimits)) {
      expect(status.find((item: { operation: string }) => item.operation === operation).bound).toBe(false);
    }
  }
  expect(await snapshot()).toEqual(before);
  await action('auth.signOut', {}, operatorCookie);
  for (const operation of ['operator.hold', 'operator.release', 'operator.shipments', 'operator.shipment']) {
    expect((await action(operation, { orderRef, holdRef: orderRef, reason: 'manual_support' }, operatorCookie)).body.code).toBe('operator_required');
  }
}, 60000);

// The browser journey is local preview evidence; hosted runners do not install browsers.
it.runIf(existsSync(chromium.executablePath()))('runs the separate browser spec in both installed configurations without changing the purchase witness', async () => {
  const fixturePath = join(scratch, 'browser-fixture.json');
  const config = join(app, '.context/e4-browser.config.mjs');
  writeFileSync(config, `import {defineConfig} from '@playwright/test';\nexport default defineConfig({testDir:'../browser',testMatch:'e4.spec.ts',workers:1,fullyParallel:false,
    use:{headless:true,trace:'off',screenshot:'off',video:'off',fixturePath:${JSON.stringify(fixturePath)}},
    projects:${JSON.stringify(hosts.map(host => ({ name: host.id, use: { baseURL: host.baseURL } })))}});\n`);
  for (const host of hosts) {
    // Clear prior test-harness challenges for these fixture accounts before each configuration
    // so e4.spec.ts exercises real 1/min issuance without sleeping 61s between runs.
    await installer.query('DELETE FROM public.customer_identity_challenges WHERE client_id IN (SELECT id FROM public.clients WHERE lower(email) = lower($1))', [customerEmail]);
    await installer.query('DELETE FROM public.operator_identity_challenges WHERE principal_id = $1', [operatorId]);
    try { process.stdout.write(await commandAsync(process.execPath, ['node_modules/@playwright/test/cli.js', 'test', '--config', config, '--project', host.id])); }
    catch (error) {
      if (error && typeof error === 'object' && 'stdout' in error) process.stdout.write(String(error.stdout));
      throw error;
    }
  }
}, 120000);
