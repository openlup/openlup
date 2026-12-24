import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once as onceEvent } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { env as hostEnvironment } from 'node:process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Pool } from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { createPlatformPostgresMigrationRunner, qualifiedPostgresStartupOptions } from '@openlup/platform/migrations';
import { createPostgresFulfillmentStockSyncPort } from '@openlup/platform/fulfillment';
import { applyDemoSeed, demonstrationMarker } from '../../examples/neutral-store/installation/install.ts';
import { dispatchAction, type ApplicationBindings } from '../../examples/neutral-store/host/bindings.ts';
import { superviseWorker, workerConnected } from '../../examples/neutral-store/host/background-work.ts';
import { composeNativeBindings } from '../../examples/neutral-store/host/native-composition.ts';
import { createPrivateCapture } from '../../examples/neutral-store/host/private-capture.ts';
import { runScheduledCare } from '../../examples/neutral-store/host/scheduled-renewal.ts';
import { countUnconfirmedRenewals, readExceptions } from '../../examples/neutral-store/host/support-exceptions.ts';
import { createOriginPolicy } from '../../examples/neutral-store/host/origin-policy.ts';
import { configurations } from '../../examples/neutral-store/owned/store.config.ts';
import type { StoreConfig } from '../../examples/neutral-store/shared/config.ts';
import { closePostgres, postgresTeardownTimeoutMs, runPostgresContainer, waitForPostgresTcpReady,
  type PostgresContainer } from '../helpers/postgresContainer.js';

const base = Object.values(configurations)[0]!;
const config: StoreConfig = structuredClone(base);
config.renewal.enabled = true;
const moduleUrl = (path: string) => JSON.stringify(new URL(`../../examples/neutral-store/${path}`, import.meta.url).href);
let container: PostgresContainer, owner: Pool, migration: Pool, runtime: Pool, runtimeUrl: string;
let bindings: ApplicationBindings, directory: string;
const home = process.cwd(), execArgv = process.execArgv;
const workers: ReturnType<typeof superviseWorker>[] = [];

/** The child process loads the store's own configuration. This switches renewals on there, moves its clock to a day
 * after the next cycle, so that every new subscription is due, can end it right after a charge, or before the
 * reference of that charge is saved, and can give the store a public address. It also keeps what each process prints. */
function childOptions(crashOnce?: string, storeOrigin?: string, unsaved = false) {
  const setup = `
    import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
    import pg from ${JSON.stringify(import.meta.resolve('pg'))};
    import { configurations } from ${moduleUrl('owned/store.config.ts')};
    Object.assign(configurations[${JSON.stringify(base.id)}].renewal, { enabled: ${crashOnce !== 'off'}, cadenceSeconds: 1 });
    configurations[${JSON.stringify(base.id)}].renewal.sandbox.initial = 'succeeded';
    ${storeOrigin ? `configurations[${JSON.stringify(base.id)}].publicOrigin = ${JSON.stringify(storeOrigin)};` : ''}
    const write = process.stdout.write;
    process.stdout.write = function (text, ...rest) { appendFileSync('printed', process.pid + ' ' + text); return write.call(this, text, ...rest); };
    const RealDate = Date, ahead = ${(config.offer.defaultCadenceDays + 1) * 86_400_000};
    globalThis.Date = class extends RealDate {
      constructor(...input) { if (input.length) super(...input); else super(RealDate.now() + ahead); }
      static now() { return RealDate.now() + ahead; }
    };
    const mark = ${JSON.stringify(crashOnce ?? '')}, query = pg.Client.prototype.query;
    pg.Client.prototype.query = function (sql, ...rest) {
      const text = typeof sql === 'string' ? sql : sql?.text;
      if (${unsaved} && !existsSync(mark) && /^SELECT public\\.commerce_acknowledge_subscription_renewal_attempt/u.test(text ?? '')) {
        writeFileSync(mark, '');
        process.kill(process.pid, 'SIGKILL');
      }
      // The simulated provider takes the money in this statement.
      if (!/subscription_record_sandbox_renewal_observation/u.test(text ?? '')) return query.call(this, sql, ...rest);
      appendFileSync('charge-calls', 'x');
      if (!mark || mark === 'off' || existsSync(mark)) return query.call(this, sql, ...rest);
      const die = () => { writeFileSync(mark, ''); process.kill(process.pid, 'SIGKILL'); };
      // A pool passes a callback; a client of its own gets a promise.
      if (typeof rest.at(-1) === 'function') return query.call(this, sql, ...rest.slice(0, -1), die);
      return query.call(this, sql, ...rest).then(() => { die(); return new Promise(() => {}); });
    };`;
  process.execArgv = ['--import', `data:text/javascript,${encodeURIComponent(setup)}`];
}
/** Not the starter's own default, so that a link without the host's address shows. */
const publicOrigin = 'http://127.0.0.1:4871';
function work() {
  const worker = superviseWorker({ connectionString: runtimeUrl, configuration: base.id, publicOrigin },
    { firstDelayMs: 100 });
  workers.push(worker);
  return worker;
}

beforeAll(async () => {
  container = await runPostgresContainer({ name: `starter-worker-${process.pid}`, database: 'neutral_store', password: 'synthetic-conformance' });
  if (!await waitForPostgresTcpReady(container.connectionString)) throw new Error('Worker PostgreSQL unavailable');
  owner = new Pool({ connectionString: container.connectionString });
  for (const role of ['starter_runtime', 'starter_restore']) await owner.query(`CREATE ROLE ${role} LOGIN NOINHERIT NOSUPERUSER
    NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD 'synthetic-conformance'`);
  const installation = { generation: 'qualified-v2', roleMode: 'installer-managed', bootstrapLogin: 'postgres',
    migrationLogin: 'postgres', runtimeLogin: 'starter_runtime', restoreLogin: 'starter_restore' } as const;
  migration = new Pool({ connectionString: container.connectionString, options: qualifiedPostgresStartupOptions(installation) });
  await createPlatformPostgresMigrationRunner({ connectionString: container.connectionString },
    { installation, poolFactory: () => migration }).apply();
  await owner.query(`COMMENT ON DATABASE neutral_store IS '${demonstrationMarker}'`);
  const url = new URL(container.connectionString); url.username = 'starter_runtime'; url.password = 'synthetic-conformance';
  runtimeUrl = url.toString(); runtime = new Pool({ connectionString: runtimeUrl });
  await applyDemoSeed(config, { connection: owner, installRole: 'postgres', runtimeRole: 'starter_runtime',
    stock: createPostgresFulfillmentStockSyncPort(runtime, { sourceKey: `starter-demo:${config.id}`, readLocalInventoryStock: async () => [] }),
    close: async () => {} });
  bindings = await composeNativeBindings(runtimeUrl, createOriginPolicy(config, 4319), config, { current: 'k'.repeat(48) });
}, 90_000);
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'starter-worker-'));
  process.chdir(directory);
  // A worker that an earlier test killed left the lease of its job.
  await owner.query("UPDATE public.platform_job_controls SET lease_until=now()-interval '1 second' WHERE lease_until>now()");
});
afterEach(async () => {
  await Promise.all(workers.splice(0).map(worker => worker.stop()));
  process.execArgv = execArgv;
  process.chdir(home);
  await rm(directory, { recursive: true, force: true });
});
afterAll(async () => {
  await bindings?.close();
  await closePostgres(container, [owner, migration, runtime].filter(Boolean));
}, postgresTeardownTimeoutMs);

async function buySubscription() {
  const context = () => ({ config, commandKey: randomUUID(), actor: { customerRef: null, operatorRef: null,
    requesterKey: randomUUID().replaceAll('-', '').repeat(2), requestOrigin: 'http://localhost:4319' } }) as never;
  const value = async (operation: Parameters<typeof dispatchAction>[1], input: Record<string, unknown>) => {
    const answer = await dispatchAction(bindings, operation, input, context());
    if (!answer.ok) throw new Error(`${operation}: ${JSON.stringify(answer)}`);
    return answer.value as { expectedTotal?: unknown; renewalNotice?: object; quoteAcceptance?: string; orderRef?: string; token?: string };
  };
  const input = { locale: 'en', email: `${randomUUID()}@example.test`, configuration: config.id, country: config.market.country,
    termsAccepted: true, termsRevision: config.legal.revision, firstName: 'Example', lastName: 'Buyer', phone: '000000000',
    line1: '1 Example Lane', city: 'Example City', postalCode: '00000', acquisitionCapability: 'subscription-acquisition.v1',
    cart: { schemaVersion: 1, configuration: config.id, mode: 'subscription', cadenceDays: config.offer.defaultCadenceDays,
      lines: [{ sku: config.offer.products[0]!.sku, quantity: config.offer.minUnits }] } };
  const quote = await value('offer.validate', input);
  const created = await value('checkout.create', { ...input, ...quote.renewalNotice, expectedTotal: quote.expectedTotal,
    ...(quote.quoteAcceptance ? { quoteAcceptance: quote.quoteAcceptance } : {}) });
  await value('payment.simulate', { orderRef: created.orderRef, token: created.token, outcome: 'captured' });
  const { rows: [subscription] } = await owner.query(`SELECT subscription_id AS id FROM public.subscription_activations WHERE order_id=$1`, [created.orderRef]);
  return { orderRef: String(created.orderRef), subscriptionId: String(subscription!.id) };
}
const charges = async (subscriptionId: string) => (await owner.query(`SELECT count(DISTINCT op.id)::int AS operations,
    count(DISTINCT o.id)::int AS orders, count(DISTINCT i.id) FILTER (WHERE i.status='settled')::int AS settled, count(DISTINCT a.id)::int AS observed
  FROM public.subscription_renewal_operations op
  LEFT JOIN public.commerce_orders o ON o.renewal_operation_id=op.id
  LEFT JOIN public.commerce_settlement_intents i ON i.order_id=o.id
  LEFT JOIN public.subscription_renewal_outcomes a ON a.renewal_operation_id=op.id AND a.event_key LIKE 'sandbox-observation:%'
  WHERE op.subscription_id=$1`, [subscriptionId])).rows[0];
const once = { operations: 1, orders: 1, settled: 1, observed: 1 };
const chargeCalls = async () => (await readFile(join(directory, 'charge-calls'), 'utf8')).length;
async function captured(): Promise<{ key: string; record: Record<string, unknown> }[]> {
  const mailbox = join(directory, '.context/captured-messages');
  const files = await Promise.all((await readdir(mailbox).catch(() => [])).map(async file => {
    const text = await readFile(join(mailbox, file), 'utf8').catch(() => '');
    try { return [JSON.parse(text)]; } catch { return []; }
  }));
  return files.flat();
}
const paidRecords = async () => (await captured()).map(({ record }) => record).filter(record => record.kind === 'order_paid');
const paidMails = async () => (await paidRecords()).map(record => String(record.orderId));
const careRuns = async () => (await captured()).filter(({ key }) => key.startsWith('subscription-care-run:'));
const noticesFor = async (subscriptionId: string) => (await captured()).filter(({ key, record }) =>
  key.startsWith('subscription-notice:') && record.subscriptionId === subscriptionId);
/** The lines of the job in the order in which the workers printed them, with the process that printed each one. */
async function lines(job: string) {
  const text = await readFile(join(directory, 'printed'), 'utf8').catch(() => '');
  return [...text.matchAll(/^(\d+) background work: (\{.*\})$/gmu)].map(([, pid, line]) => ({ pid: Number(pid), ...JSON.parse(line!) as { job?: string } }))
    .filter(line => line.job === job);
}
/** The database sessions of the workers. One that stands by has a session and no lock. */
const lockSession = async () => (await owner.query(`SELECT a.pid, a.state, a.backend_xmin, EXISTS (SELECT 1 FROM pg_locks l
    WHERE l.pid=a.pid AND l.locktype='advisory' AND l.granted) AS holds
  FROM pg_stat_activity a WHERE a.application_name='starter-worker' ORDER BY a.backend_start`)).rows;
const waitFor = (check: () => Promise<void> | void) => vi.waitFor(check, { timeout: 40_000, interval: 250 });
const settle = () => new Promise(done => setTimeout(done, 7_000));

it('two workers renew a due subscription once and write each order mail once', async () => {
  const { orderRef, subscriptionId } = await buySubscription();
  childOptions();
  const first = work();
  await waitFor(async () => expect(await lockSession()).toMatchObject([{ holds: true }]));
  work();
  await waitFor(async () => expect(await lockSession()).toMatchObject([{ holds: true }, { holds: false }]));
  await waitFor(async () => expect(await charges(subscriptionId)).toEqual(once));
  const { rows: [renewal] } = await owner.query(`SELECT o.id FROM public.commerce_orders o
    JOIN public.subscription_renewal_operations op ON op.id=o.renewal_operation_id WHERE op.subscription_id=$1`, [subscriptionId]);
  await waitFor(async () => expect((await paidMails()).sort()).toEqual([`order_${orderRef}`, `order_${renewal!.id}`].sort()));
  // The receipt of a renewal links to the account on the address of this host.
  expect(JSON.stringify((await paidRecords()).find(record => record.orderId === `order_${renewal!.id}`))).toContain(`${publicOrigin}/`);
  await settle();
  expect(await charges(subscriptionId)).toEqual(once);
  expect(await chargeCalls()).toBe(1);
  expect(await paidMails()).toHaveLength(2);
  // The other worker ran no job. The renewal job ran many times and printed one line.
  expect(await lines('renewal')).toEqual([{ pid: expect.any(Number), job: 'renewal', state: 'ended' }]);
  expect(await lines('care')).toHaveLength(1);

  // The waiting worker takes over when the first one ends.
  const waiting = (await lockSession())[1]!.pid;
  await first.stop();
  const next = await buySubscription();
  await waitFor(async () => expect(await lockSession()).toMatchObject([{ pid: waiting, holds: true }]));
  await waitFor(async () => expect(await charges(next.subscriptionId)).toEqual(once));
}, 120_000);

it('a worker that is killed right after the charge starts again and finishes that renewal without a second charge', async () => {
  const { subscriptionId } = await buySubscription();
  const crashed = join(directory, 'crashed');
  childOptions(crashed);
  work();
  await waitFor(() => expect(existsSync(crashed)).toBe(true));
  // The next process ends its first pass at once: the killed run still holds the job.
  await waitFor(async () => expect(await lines('renewal')).toMatchObject([{ state: 'ended' }]));
  expect(await charges(subscriptionId)).toEqual({ ...once, settled: 0 });
  // The killed run keeps its job lease, and the renewal its own lease of five minutes. The test ends both waits early.
  await owner.query("UPDATE public.subscription_renewal_operations SET lease_expires_at=claimed_at+interval '1 millisecond' WHERE subscription_id=$1",
    [subscriptionId]);
  await owner.query("UPDATE public.platform_job_controls SET lease_until=now()-interval '1 second' WHERE job_name=$1",
    [`subscription-renewal:${config.renewal.population}`]);
  await waitFor(async () => expect(await charges(subscriptionId)).toEqual(once));
  await settle();
  expect(await charges(subscriptionId)).toEqual(once);
  expect(await chargeCalls()).toBe(1);
}, 120_000);

const exceptions = async (subscriptionId: string) => (await readExceptions(runtime, { scope: { kind: 'subscription', id: subscriptionId } },
  config.id, randomUUID()))!.items;

it('a renewal whose payment reference was not saved waits, is not charged again and is shown to the operator', async () => {
  const { subscriptionId } = await buySubscription();
  const crashed = join(directory, 'crashed');
  childOptions(crashed, undefined, true);
  work();
  await waitFor(() => expect(existsSync(crashed)).toBe(true));
  await waitFor(async () => expect(await lines('renewal')).toMatchObject([{ state: 'ended' }]));
  const operation = async () => (await owner.query(`SELECT id, state, external_attempt_ref, claim_generation::int AS generation,
    operation_fingerprint FROM public.subscription_renewal_operations WHERE subscription_id=$1`, [subscriptionId])).rows[0]!;
  const lost = await operation();
  expect(lost).toMatchObject({ state: 'attempt_prepared', external_attempt_ref: null, generation: 1 });
  expect(await exceptions(subscriptionId)).toEqual([]);
  expect(await countUnconfirmedRenewals(runtime)).toBe(0);

  await owner.query(`UPDATE public.subscription_renewal_operations SET claimed_at=now()-interval '10 minutes',
    attempt_prepared_at=now()-interval '10 minutes', lease_expires_at=now()-interval '5 minutes' WHERE id=$1`, [lost.id]);
  const { rows: [order] } = await owner.query('SELECT order_id AS id FROM public.commerce_settlement_intents WHERE renewal_operation_id=$1', [lost.id]);
  const shown = { kind: 'renewal_unconfirmed', reference: `renewal_unconfirmed:${lost.id}`, subscriptionId, orderId: order!.id,
    team: 'payments', priority: 'P1', action: 'inspect_order' };
  expect(await exceptions(subscriptionId)).toMatchObject([shown]);

  // The next run takes a new lease and cannot find the payment. It charges nothing.
  await owner.query("UPDATE public.platform_job_controls SET lease_until=now()-interval '1 second' WHERE job_name=$1",
    [`subscription-renewal:${config.renewal.population}`]);
  await waitFor(async () => expect((await operation()).generation).toBe(2));
  await settle();
  expect(await operation()).toMatchObject({ state: 'attempt_prepared', external_attempt_ref: null });
  expect(await exceptions(subscriptionId)).toMatchObject([shown]);
  expect((await lines('renewal')).at(-1)).toMatchObject({ state: 'ended', unconfirmed: 1 });
  expect(existsSync(join(directory, 'charge-calls'))).toBe(false);

  // The provider's answer arrives. The next run finishes the renewal, and the case and the number are gone.
  const reference = `sandbox-renewal:${lost.id}:succeeded:${new Date().toISOString()}`;
  await owner.query('SELECT public.commerce_acknowledge_subscription_renewal_attempt($1,$2,$3,now())', [lost.id, lost.operation_fingerprint, reference]);
  await owner.query("SELECT public.subscription_record_sandbox_renewal_observation($1,$2,$3,'succeeded',now())", [lost.id, lost.operation_fingerprint, reference]);
  await owner.query("UPDATE public.subscription_renewal_operations SET lease_expires_at=claimed_at+interval '1 millisecond' WHERE id=$1", [lost.id]);
  await waitFor(async () => expect(await charges(subscriptionId)).toEqual(once));
  expect(await exceptions(subscriptionId)).toEqual([]);
  await waitFor(async () => expect((await lines('renewal')).at(-1)).not.toHaveProperty('unconfirmed'));
}, 120_000);

it('with renewals off the worker still writes order mail, charges nothing and says so', async () => {
  const { orderRef, subscriptionId } = await buySubscription();
  childOptions('off');
  work();
  await waitFor(async () => expect(await paidMails()).toContain(`order_${orderRef}`));
  await waitFor(async () => expect(await lines('renewal')).toMatchObject([{ state: 'ended', code: 'disabled' }]));
  expect(await charges(subscriptionId)).toEqual({ operations: 0, orders: 0, settled: 0, observed: 0 });
}, 60_000);

it('a worker that loses its lock ends at once, also while a job is blocked, and starts again', async () => {
  childOptions('off');
  const blocker = await owner.connect();
  try {
    await blocker.query('BEGIN');
    await blocker.query('LOCK TABLE public.platform_job_controls IN ACCESS EXCLUSIVE MODE');
    work();
    await waitFor(async () => expect((await owner.query(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type='Lock'`)).rows[0].n)
      .toBeGreaterThan(0));
    // The lock belongs to the session, so no transaction stays open and holds back the cleanup of old rows.
    await waitFor(async () => expect(await lockSession()).toMatchObject([{ state: 'idle', backend_xmin: null, holds: true }]));
    const [first] = await lockSession();
    await owner.query('SELECT pg_terminate_backend($1)', [first!.pid]);
    await waitFor(async () => {
      const sessions = await lockSession();
      expect(sessions).toMatchObject([{ holds: true }]);
      expect(sessions[0]!.pid).not.toBe(first!.pid);
    });
  } finally { await blocker.query('ROLLBACK').catch(() => {}); blocker.release(); }
}, 60_000);

it('the care command keeps its private summary of every pass, and the worker writes none', async () => {
  const { subscriptionId } = await buySubscription();
  childOptions('off');
  const worker = work();
  await waitFor(async () => expect(await lines('care')).toMatchObject([{ state: 'ended' }]));
  await worker.stop();
  expect(await careRuns()).toEqual([]);
  // The evidence of the notice that this pass delivered stays.
  expect(await noticesFor(subscriptionId)).toHaveLength(1);

  await buySubscription();
  const { host: server, password } = new URL(runtimeUrl);
  const command = async () => {
    const { stdout } = await promisify(execFile)(process.execPath, [...process.execArgv, '--experimental-strip-types', '--no-warnings',
      fileURLToPath(new URL('../../examples/neutral-store/lifecycle.mjs', import.meta.url)), 'care',
      '--configuration', base.id, '--database-url', `postgresql://starter_runtime@${server}/neutral_store`], { cwd: directory, env: { ...hostEnvironment, PGPASSWORD: password } });
    return JSON.parse(stdout.trim().split('\n').at(-1)!);
  };
  const busy = await command(), idle = await command();
  expect(busy).toMatchObject({ messages: { sent: expect.toSatisfy((sent: number) => sent > 0), failed: 0 } });
  expect(idle).toMatchObject({ autoResume: { scanned: 0 }, messages: { sent: 0, failed: 0 }, retention: { scanned: 0 } });
  const summaries = (await careRuns()).map(({ record }) => record);
  expect(summaries).toHaveLength(2);
  expect(summaries).toEqual(expect.arrayContaining([busy, idle]));

  // The summary is written before the ledger completes the run.
  const states: string[] = [], capture = createPrivateCapture();
  await runScheduledCare(runtimeUrl, config, { capture: { ...capture, async writeOnce(key, record) {
    if (key.startsWith('subscription-care-run:')) states.push((await owner.query('SELECT status FROM public.platform_job_runs WHERE id=$1', [key.split(':')[1]])).rows[0].status);
    await capture.writeOnce(key, record);
  } } });
  expect(states).toEqual(['running']);
}, 90_000);

it('a job that failed or was refused as a whole says so with a fixed code, and the other jobs go on', async () => {
  childOptions('off');
  const rename = (from: string, to: string) => owner.query(`ALTER FUNCTION public.${from}(integer,jsonb,timestamptz) RENAME TO ${to}`);
  await rename('commerce_enqueue_checkout_recovery_reminders', 'test_hidden_reminders');
  try {
    const worker = work();
    await waitFor(async () => expect(await lines('checkout-recovery')).toMatchObject([{ state: 'failed', code: 'starter_worker_job_failed' }]));
    await waitFor(async () => expect(await lines('care')).toMatchObject([{ state: 'ended' }]));
    await waitFor(async () => expect(await lines('renewal')).toMatchObject([{ state: 'ended', code: 'disabled' }]));
    await worker.stop();
  } finally { await rename('test_hidden_reminders', 'commerce_enqueue_checkout_recovery_reminders'); }

  const drive = (driver: string) => owner.query('UPDATE public.platform_job_controls SET active_driver=$2 WHERE job_name=$1 RETURNING job_name',
    [`starter-checkout:${config.id}`, driver]);
  expect((await drive('operator')).rowCount).toBe(1);
  try {
    work();
    await waitFor(async () => expect((await lines('checkout-recovery')).at(-1)).toMatchObject({ state: 'ended', code: 'inactive_driver' }));
  } finally { await drive('scheduler'); }
}, 90_000);

it('no job works on the database of another store', async () => {
  childOptions('off');
  const before = await captured();
  await owner.query("COMMENT ON DATABASE neutral_store IS 'openlup-store-v1:test_store:another-store'");
  try {
    const worker = work();
    for (const job of ['renewal', 'care', 'checkout-recovery']) {
      await waitFor(async () => expect(await lines(job)).toMatchObject([{ state: 'failed', code: 'store_mode_mismatch' }]));
    }
    await worker.stop();
  } finally { await owner.query(`COMMENT ON DATABASE neutral_store IS '${demonstrationMarker}'`); }
  expect(await captured()).toEqual(before);
}, 90_000);

/** Start the real host file and stop it after the check. */
async function host(extra: string[], check: (port: number) => Promise<void>) {
  // Another run on this computer can hold a fixed port.
  const probe = createServer().listen(0, '127.0.0.1');
  await onceEvent(probe, 'listening');
  const { port } = probe.address() as AddressInfo;
  await new Promise(done => probe.close(done));
  const address = join(directory, 'database-url');
  await writeFile(address, runtimeUrl, { mode: 0o600 });
  const child = spawn(process.execPath, [...process.execArgv, fileURLToPath(new URL('../../examples/neutral-store/host/server.ts', import.meta.url)),
    '--configuration', base.id, '--port', String(port), '--database-url-file', address, ...extra], { cwd: directory, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', data => { output += data; });
  const ended = new Promise(done => child.once('exit', done));
  try {
    await waitFor(() => expect(output).toContain(`http://127.0.0.1:${port}`));
    await check(port);
  } finally { child.kill('SIGTERM'); await ended; }
  return output;
}

it('a renewal receipt links to the public address of the real host', async () => {
  for (const storeOrigin of [undefined, 'https://store.example.test']) {
    const { subscriptionId } = await buySubscription();
    childOptions(undefined, storeOrigin);
    await host(['--worker'], async port => {
      await waitFor(async () => expect(await charges(subscriptionId)).toEqual(once));
      const { rows: [renewal] } = await owner.query(`SELECT o.id FROM public.commerce_orders o
        JOIN public.subscription_renewal_operations op ON op.id=o.renewal_operation_id WHERE op.subscription_id=$1`, [subscriptionId]);
      await waitFor(async () => {
        const receipt = (await paidRecords()).find(record => record.orderId === `order_${renewal!.id}`);
        expect(JSON.stringify(receipt).match(/https?:\/\/[^\s"\\]+/gu)).toEqual([`${storeOrigin ?? `http://127.0.0.1:${port}`}/account?sub=${subscriptionId}#subscriptions`]);
      });
    });
  }
}, 120_000);

it('the real host does the work with --worker, and none without it', async () => {
  const { orderRef } = await buySubscription();
  const bought = await captured();
  childOptions('off');
  const silent = await host([], async () => { await settle(); });
  expect(silent).not.toContain('background work');
  expect(await captured()).toEqual(bought);
  expect(await lockSession()).toEqual([]);
  // `up` says so only for the configuration whose worker holds the lock, and waits for a worker that is still starting.
  expect(await workerConnected(runtime, base.id, 500)).toBe(false);
  const starting = workerConnected(runtime, base.id, 40_000);

  const working = await host(['--worker'], async () => {
    await waitFor(async () => expect(await paidMails()).toContain(`order_${orderRef}`));
    expect(await lockSession()).toHaveLength(1);
    expect(await starting).toBe(true);
    expect(await workerConnected(runtime, 'another-store', 0)).toBe(false);
  });
  expect(working).toContain('background work: {"job":"renewal","state":"ended","code":"disabled"}');
  await waitFor(async () => expect(await lockSession()).toEqual([]));
}, 90_000);
