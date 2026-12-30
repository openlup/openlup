import { configureDelivery, deliveryRequest } from '../../examples/neutral-store/installation/delivery-settings.ts';
import { execFile } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { env } from 'node:process';
import { fileURLToPath } from 'node:url';
import { Pool, type Client, type PoolClient } from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createPlatformPostgresMigrationRunner, qualifiedPostgresStartupOptions } from '@openlup/platform/migrations';
import type { PaymentAdapter } from '@openlup/platform/payments/contracts';
import { createNativeRenewalCodec } from '@openlup/platform/subscriptions';
import { applyDemoSeed, demonstrationMarker, provisionDemonstrationPublicationPassword } from '../../examples/neutral-store/installation/install.ts';
import { connectInstaller, holdStoreJobs, putBackStoreJobs, readHeldJobs, releaseStoreJobs } from '../../examples/neutral-store/installation/held-jobs.ts';
import { catalogueWatchdogPrincipalId, startCatalogueReadinessJobs } from '../../examples/neutral-store/host/catalogue-readiness-jobs.ts';
import { readStarterCatalogueRules } from '../../examples/neutral-store/host/editor-catalogue.ts';
import { admitStoreJobs } from '../../examples/neutral-store/host/job-admission.ts';
import { composeNativeBindings } from '../../examples/neutral-store/host/native-composition.ts';
import { createOriginPolicy } from '../../examples/neutral-store/host/origin-policy.ts';
import { runCheckoutRecovery } from '../../examples/neutral-store/host/paid-mail.ts';
import { createPrivateCapture } from '../../examples/neutral-store/host/private-capture.ts';
import { readQuoteAcceptanceKeyring } from '../../examples/neutral-store/host/quote-secret.ts';
import { recordRenewalPayment, runScheduledRenewal } from '../../examples/neutral-store/host/scheduled-renewal.ts';
import { createApplication } from '../../examples/neutral-store/host/server.ts';
import { createStarterStoreJobs } from '../../examples/neutral-store/host/store-jobs.ts';
import { storeWorkerJobs } from '../../examples/neutral-store/host/worker.ts';
import { configurations } from '../../examples/neutral-store/owned/store.config.ts';
import type { StoreConfig } from '../../examples/neutral-store/shared/config.ts';
import { createCardFormAdapter, createCardFormProvider } from '../helpers/recipeShapedPaymentAdapter.js';
import { closePostgres, postgresTeardownTimeoutMs, runPostgresContainer, waitForPostgresTcpReady,
  type PostgresContainer } from '../helpers/postgresContainer.js';

const day = 86_400_000, name = 'neutral_store', forever = '9999-12-30 23:59:58.417233+00', code = 'starter_jobs_held';
const publicOrigin = 'http://127.0.0.1:4871', cronSecret = 'synthetic-cron-secret';
const config: StoreConfig = structuredClone(Object.values(configurations)[0]!);
config.renewal.enabled = true;
// Every buyer of this file has the same address.
config.purchase.attemptLimits.maxPerRequester = 500;
const names = { renewal: `subscription-renewal:${config.renewal.population}`, care: `subscription-care:${config.id}`, checkout: `starter-checkout:${config.id}` };
const provider = createCardFormProvider(), card = createCardFormAdapter(provider, { currency: config.market.currency });
// A card that is short of money today can be charged again later.
const adapter: PaymentAdapter = { ...card, verifyPort: { ...card.verifyPort, async verifyAndNormalize(input) {
  const evidence = await card.verifyPort.verifyAndNormalize(input);
  return 'outcome' in evidence && evidence.outcome === 'failed' ? { ...evidence, refusal: { code: 'soft_retryable', hints: [] } } as typeof evidence : evidence;
} } };

let container: PostgresContainer, owner: Pool, migration: Pool, runtime: Pool, client: Client;
let directory = '', publicationPassword = '', keyring: Awaited<ReturnType<typeof readQuoteAcceptanceKeyring>>;
const address = (database: string, user = 'postgres') => Object.assign(new URL(container.connectionString), { username: user, pathname: '/' + database }).href;
const connect: typeof connectInstaller = database => connectInstaller(database, { connectionString: address(database) });

/** The starter host over HTTP on one database, with the card form or with the sandbox payment. */
async function host({ database = name, sandbox = false, cron = false } = {}) {
  const server: Server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as { port: number }, base = `http://127.0.0.1:${port}`;
  const bindings = await composeNativeBindings(address(database, 'starter_runtime'), createOriginPolicy(config, port), config, keyring, publicationPassword,
    { captureDirectory: join(directory, 'mail'), ...(sandbox ? {} : { paymentAdapter: adapter, paymentRailMode: 'test' as const }) });
  const ran: string[] = [];
  const custom = (id: string) => ({ definitionId: id, scope: 'fixture', owner: 'store' as const, editability: 'editable' as const, sourcePointer: 'owned/host-mount.ts',
    schedule: { kind: 'cadence_seconds' as const, seconds: 300 }, fencing: 'outer_lease' as const, lease: { seconds: 120 },
    run: async () => { ran.push(id); return { checked: 0, updated: 0, failures: 0, skipped: false }; } });
  const mount = cron ? { storeOperations: [], storeJobs: { cronSecretEnv: () => ({ CRON_SECRET: cronSecret }),
    lease: { claimJobRun: async () => ({ acquired: true as const, runId: randomUUID() }), finishJobRun: async () => true },
    composition: createStarterStoreJobs({ storeId: 'hold-fixture', profile: 'native', buildId: 'hold-fixture-1', customJobs: [...['custom-digest', 'promotion-claim-sweep'].map(custom), { ...custom('custom-mail'), instanceKey: 'platform-watchdog' }] }) } } : undefined;
  server.on('request', createApplication(bindings, config, port, undefined, mount).listeners('request')[0] as Parameters<Server['on']>[1]);
  const act = async (operation: string, data: unknown) => await (await fetch(`${base}/api/actions/${operation}`, { method: 'POST', body: JSON.stringify(data),
    headers: { Origin: base, 'content-type': 'application/json', 'X-Starter-Request': '1', 'Idempotency-Key': randomUUID() } })).json() as { ok: boolean; value: Record<string, never> };
  return { act, ran,
    async buy(mode: 'one_time' | 'subscription') {
      const details = { email: `buyer-${randomUUID()}@example.test`, locale: config.market.defaultLocale, configuration: config.id, acquisitionCapability: 'subscription-acquisition.v1',
        country: config.market.country, termsAccepted: true, termsRevision: config.legal.revision, firstName: 'Example', lastName: 'Buyer', phone: '000000000', line1: '1 Example Lane',
        city: 'Example City', postalCode: '00-001', cart: { schemaVersion: 1, configuration: config.id, mode, ...(mode === 'subscription' ? { cadenceDays: config.offer.defaultCadenceDays } : {}),
          lines: [{ sku: config.offer.products[0]!.sku, quantity: Math.max(1, config.offer.minUnits) }] } };
      const quote = await act('offer.validate', details);
      const order = await act('checkout.create', { ...details, ...quote.value.renewalNotice as object, quoteAcceptance: quote.value.quoteAcceptance, expectedTotal: quote.value.expectedTotal });
      if (!order.ok) throw new Error(JSON.stringify([quote, order]));
      const { orderRef, token, paymentHandoff } = order.value as unknown as { orderRef: string; token: string; paymentHandoff?: { clientSecret: string } };
      return { orderRef, token, payment: paymentHandoff?.clientSecret.slice('secret_'.length) ?? '' };
    },
    event: async (event: { body: string; headers: Record<string, string> }) => (await fetch(`${base}/api/webhooks/card-form`, { method: 'POST', ...event })).status,
    cron: async (key: string, secret = cronSecret) => { const answer = await fetch(`${base}/api/cron/${key}`, { method: 'POST', headers: { authorization: `Bearer ${secret}` } });
      return { status: answer.status, body: await answer.json() as unknown }; },
    async close() { server.closeAllConnections(); await new Promise(done => server.close(done)); await bindings.close(); } };
}
type Host = Awaited<ReturnType<typeof host>>;
const subscriptionOf = async (orderRef: string) => String((await owner.query('SELECT subscription_id AS id FROM public.subscription_activations WHERE order_id=$1', [orderRef])).rows[0].id);
const capture = () => createPrivateCapture(join(directory, 'mail'));
const renew = async (now?: string, database = name) => {
  const before = new Set(provider.payments.keys());
  const result = await runScheduledRenewal(address(database, 'starter_runtime'), config, { publicOrigin, capture: capture(), paymentAdapter: adapter, paymentRailMode: 'test', ...(now ? { now: () => now } : {}) });
  return { result, charged: [...provider.payments.values()].filter(payment => !before.has(payment.id)) };
};
/** Everything that a job could change, without the ledger of the job runs. */
const facts = async () => (await owner.query(`SELECT (SELECT jsonb_agg(to_jsonb(e) ORDER BY e.id) FROM public.outbox_events e) AS events,
  (SELECT jsonb_agg(to_jsonb(s) ORDER BY s.id) FROM public.subscriptions s) AS subscriptions, (SELECT jsonb_agg(to_jsonb(o) ORDER BY o.id) FROM public.commerce_orders o) AS orders,
  (SELECT count(*) FROM public.subscription_renewal_operations) AS renewals, (SELECT count(*) FROM public.transactional_delivery_receipts) AS receipts,
  (SELECT count(*) FROM public.payment_provider_attempts) AS attempts`)).rows[0];
const controls = async () => Object.fromEntries<string | null>((await owner.query('SELECT job_name,enabled,paused_until::text AS until FROM public.platform_job_controls ORDER BY job_name')).rows
  .map(row => [row.job_name, row.enabled ? row.until : `off ${row.until}`]));
const record = async () => (await owner.query("SELECT value_text FROM public.commerce_settings WHERE key='starter_jobs_hold'")).rows[0]?.value_text as string | undefined;
const hold = (reason: 'restored' | 'replaced' = 'restored', backupAt = new Date().toISOString()) => holdStoreJobs(client, config, { reason, backupAt });
const heldAt = async () => JSON.parse((await record())!).heldAt as string;
const release = async () => releaseStoreJobs(client, config, await heldAt(), connect);
const recurring = () => admitStoreJobs(runtime, 'recurring');
const mails = async (event: string, order: string) => (await owner.query('SELECT status FROM public.outbox_events WHERE event_type=$1 AND aggregate_id=$2', [event, order])).rows.map(row => row.status);

it('previews database-wide delivery control, records applied transitions and refuses stale or unready changes', async () => {
  const request = (...args: string[]) => deliveryRequest([...args, '--configuration', config.id])!;
  const run = (...args: string[]) => configureDelivery(client, [config], request(...args));
  expect(deliveryRequest(['apply', 'off', '--configuration', config.id])).toBeUndefined();
  expect(request('preview', 'invalid')).toBeUndefined();
  expect(request('apply', 'off', '0'.repeat(64), '--extra')).toBeUndefined();
  const current = await run();
  expect(current).toMatchObject({ kind: 'current', effective: 'off', history: [] });
  const active = await owner.query('SELECT port_key FROM public.fulfillment_ports WHERE routable');
  try {
    await owner.query("UPDATE public.fulfillment_ports SET routable=false, unavailable_reason='closed' WHERE routable");
    expect(await run('preview', 'protect')).toMatchObject({ kind: 'refused', readiness: { routable: false } });
    await owner.query("INSERT INTO public.fulfillment_ports(port_key,provider_type) VALUES('delivery-test','manual')");
    await owner.query('ALTER TABLE public.subscription_cycles DISABLE TRIGGER trg_subscription_delivery_alignment_guard_cycle_insert');
    try {
      expect(await run('preview', 'auto_align')).toMatchObject({ kind: 'refused', readiness: { admission: false } });
    } finally {
      await owner.query('ALTER TABLE public.subscription_cycles ENABLE TRIGGER trg_subscription_delivery_alignment_guard_cycle_insert');
    }
    const unchanged = await run('preview', 'off');
    if (!('revision' in unchanged) || !unchanged.revision) throw new Error('Missing off preview');
    expect(await run('apply', 'off', unchanged.revision)).toMatchObject({ kind: 'unchanged', history: [] });
    const stale = await run('preview', 'auto_align');
    expect(stale).toMatchObject({ kind: 'preview', effective: 'off', readiness: { admission: true, arrival: true } });
    if (!('revision' in stale) || !stale.revision) throw new Error('Missing port preview');
    const concurrent = await owner.connect();
    const applying = (await client.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
    const waitForLock = () => expect.poll(async () => (await owner.query(
      "SELECT wait_event_type FROM pg_stat_activity WHERE pid=$1", [applying])).rows[0].wait_event_type).toBe('Lock');
    try {
      // The port owner starts disabling the last route before the installer reads readiness.
      await concurrent.query('BEGIN');
      await concurrent.query("UPDATE public.fulfillment_ports SET routable=false, unavailable_reason='closed' WHERE port_key='delivery-test'");
      const pending = run('apply', 'auto_align', stale.revision);
      try { await waitForLock(); } finally { await concurrent.query('COMMIT'); }
      expect(await pending).toMatchObject({ kind: 'refused', effective: 'off', history: [] });
      await concurrent.query("UPDATE public.fulfillment_ports SET routable=true, unavailable_reason=null WHERE port_key='delivery-test'");
      // Hold the history read after readiness. The checked route must remain locked until commit.
      await concurrent.query('BEGIN');
      await concurrent.query('LOCK TABLE public.commerce_settings IN ACCESS EXCLUSIVE MODE');
      const change = run('apply', 'auto_align', stale.revision);
      try {
        await waitForLock();
        await expect(concurrent.query("SELECT port_key FROM public.fulfillment_ports WHERE port_key='delivery-test' FOR UPDATE NOWAIT"))
          .rejects.toMatchObject({ code: '55P03' });
      } finally { await concurrent.query('ROLLBACK'); }
      expect(await change).toMatchObject({ kind: 'updated', effective: 'auto_align' });
    } finally {
      await concurrent.query('ROLLBACK');
      concurrent.release();
    }
    const peer = structuredClone(config);
    peer.id = 'shared';
    peer.purchase.deliveryAlignment = 'auto_align';
    expect(await configureDelivery(client,[config,peer],request('preview','off'))).toMatchObject({ kind:'refused', requiredBy:['shared'] });
    for (const target of ['shadow', 'protect', 'auto_align', 'off']) {
      const preview = await run('preview', target);
      if (!('revision' in preview) || !preview.revision) throw new Error('Missing delivery preview');
      expect(await run('apply', target, preview.revision)).toMatchObject({ kind: 'updated', effective: target });
      expect(await run('apply', target, preview.revision)).toMatchObject({ kind: 'refused' });
    }
    if (!('revision' in stale) || !stale.revision) throw new Error('Missing stale preview');
    expect(await run('apply', 'auto_align', stale.revision)).toMatchObject({ kind: 'refused' });
    expect((await run()).history.map(change => change.to)).toEqual(['off', 'auto_align', 'protect', 'shadow', 'auto_align']);
  } finally {
    await owner.query("SELECT public.subscription_delivery_alignment_set_mode('off')");
    await owner.query("DELETE FROM public.commerce_settings WHERE key='starter_delivery_mode_changes'");
    await owner.query("DELETE FROM public.fulfillment_ports WHERE port_key='delivery-test'");
    await owner.query('UPDATE public.fulfillment_ports SET routable=true, unavailable_reason=null WHERE port_key=ANY($1)',[active.rows.map(row => row.port_key)]);
  }
});

beforeAll(async () => {
  container = await runPostgresContainer({ name: `starter-jobs-hold-${process.pid}`, database: name, password: 'synthetic-conformance' });
  if (!await waitForPostgresTcpReady(container.connectionString)) throw new Error('Jobs hold PostgreSQL unavailable');
  owner = new Pool({ connectionString: container.connectionString });
  for (const role of ['starter_runtime', 'starter_restore']) await owner.query(`CREATE ROLE ${role} LOGIN NOINHERIT NOSUPERUSER
    NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD 'synthetic-conformance'`);
  const installation = { generation: 'qualified-v2', roleMode: 'installer-managed', bootstrapLogin: 'postgres',
    migrationLogin: 'postgres', runtimeLogin: 'starter_runtime', restoreLogin: 'starter_restore' } as const;
  migration = new Pool({ connectionString: container.connectionString, options: qualifiedPostgresStartupOptions(installation) });
  await createPlatformPostgresMigrationRunner({ connectionString: container.connectionString }, { installation, poolFactory: () => migration }).apply();
  await migration.end();
  await owner.query(`COMMENT ON DATABASE neutral_store IS '${demonstrationMarker}'`);
  await applyDemoSeed(config, { connection: owner, installRole: 'postgres', runtimeRole: 'starter_runtime', catalogueRules: readStarterCatalogueRules(), close: async () => {} });
  directory = await mkdtemp(join(tmpdir(), 'starter-jobs-hold-'));
  await provisionDemonstrationPublicationPassword(owner, join(directory, 'publication'));
  publicationPassword = (await readFile(join(directory, 'publication'), 'utf8')).trim();
  await writeFile(join(directory, 'key.json'), JSON.stringify({ current: randomBytes(32).toString('base64url') }), { mode: 0o600 });
  keyring = await readQuoteAcceptanceKeyring(join(directory, 'key.json'));
  runtime = new Pool({ connectionString: address(name, 'starter_runtime') });
  for (const pool of [owner, runtime]) pool.on('error', () => {});
  client = await connect(name);
}, 180_000);
afterAll(async () => {
  if (directory) await rm(directory, { recursive: true, force: true });
  await client?.end();
  await closePostgres(container, [owner, runtime].filter(Boolean));
}, postgresTeardownTimeoutMs);

describe('the hold and its release', () => {
  afterEach(async () => { await owner.query("DELETE FROM public.commerce_settings WHERE key='starter_jobs_hold'; UPDATE public.platform_job_controls SET paused_until=NULL"); await owner.query('UPDATE public.platform_job_controls SET enabled=true WHERE job_name=$1', [names.checkout]); });

  it('pauses every job except the upkeep, and the release keeps what an operator had chosen', async () => {
    await owner.query(`INSERT INTO public.platform_job_controls (job_name,active_driver,enabled,paused_until) VALUES ($1,'scheduler',false,NULL),
      ('adopter-job','worker',true,'2030-01-01T00:00:00Z'),('adopter-other','worker',true,'2030-01-01T00:00:00Z'),('promotion-claim-sweep','scheduler',true,NULL),('platform-watchdog','scheduler',true,NULL)
      ON CONFLICT (job_name) DO UPDATE SET (enabled,paused_until)=(EXCLUDED.enabled,EXCLUDED.paused_until)`, [names.checkout]);
    const before = await controls();
    const first = await hold('restored', '2026-01-02T00:00:00.000Z'), held = await controls(), firstRecord = await record();
    expect(held).toEqual({ ...Object.fromEntries(Object.entries(before).map(([job, was]) => [job, was?.startsWith('off') ? `off ${forever}` : forever])), [names.renewal]: forever, [names.care]: forever, [names.checkout]: `off ${forever}`,
      'promotion-claim-sweep': null, 'platform-watchdog': null });
    // A second restore of a held store fails, and puts everything back.
    const second = await hold('replaced', '2026-02-02T00:00:00.000Z');
    expect(JSON.parse((await record())!)).toMatchObject({ reason: 'replaced', backupAt: '2026-01-02T00:00:00.000Z', paused: JSON.parse(firstRecord!).paused });
    await putBackStoreJobs(client, JSON.parse(JSON.stringify(second)));
    expect([await controls(), await record()]).toEqual([held, firstRecord]);
    await putBackStoreJobs(client, first);
    expect([await controls(), await record()]).toEqual([{ ...before, [names.renewal]: null, [names.care]: null }, undefined]);

    await hold(); await hold();
    await owner.query("UPDATE public.platform_job_controls SET paused_until='2031-01-01T00:00:00Z' WHERE job_name='adopter-other'");
    expect(await releaseStoreJobs(client, config, '2026-01-01T00:00:00.000Z', connect)).toMatchObject({ released: false, kind: 'refused', code: 'starter_jobs_release_time' });
    expect(await recurring()).toMatchObject({ admitted: false, code });
    const { heldAt: at } = JSON.parse((await record())!);
    expect(await releaseStoreJobs(client, config, at, connect)).toMatchObject({ released: true, observed: expect.stringContaining('No source for changes after the backup') });
    expect(await controls()).toEqual({ ...before, [names.renewal]: null, [names.care]: null, 'adopter-other': '2031-01-01 00:00:00+00' });
    expect(await releaseStoreJobs(client, config, at, connect)).toEqual({ released: false, observed: 'Nothing is held.' });
    expect(await readHeldJobs(client, config, connect)).toEqual({ held: false, observed: 'Nothing is held.' });
    expect(await recurring()).toEqual({ admitted: true });
  });
  it('keeps a pause to the last day of all, set before the hold or during it', async () => {
    const last = '9999-12-31 00:00:00+00';
    await owner.query('INSERT INTO public.platform_job_controls (job_name,active_driver,paused_until) VALUES ($1,$3,$2) ON CONFLICT (job_name) DO UPDATE SET paused_until=EXCLUDED.paused_until', [names.renewal, last, 'scheduler']);
    await hold(); await hold('replaced');
    await owner.query('UPDATE public.platform_job_controls SET paused_until=$2 WHERE job_name=$1', [names.care, last]);
    expect(await release()).toMatchObject({ released: true });
    expect(await controls()).toMatchObject({ [names.renewal]: last, [names.care]: last, [names.checkout]: null });
  });
  it('a restore that fails keeps a pause that an operator set during it', async () => {
    const set = (job: string, until: string) => owner.query('UPDATE public.platform_job_controls SET paused_until=$2 WHERE job_name=$1', [job, until]);
    const first = await hold(); await set(names.renewal, '2030-01-01T00:00:00Z');
    const second = await hold('replaced'); await set(names.care, '2031-01-01T00:00:00Z');
    await putBackStoreJobs(client, second);
    expect(await controls()).toMatchObject({ [names.renewal]: '2030-01-01 00:00:00+00', [names.care]: '2031-01-01 00:00:00+00', [names.checkout]: forever });
    await putBackStoreJobs(client, first);
    expect(await controls()).toMatchObject({ [names.renewal]: '2030-01-01 00:00:00+00', [names.care]: '2031-01-01 00:00:00+00', [names.checkout]: null });
  });
  it('no operator changes a pause between the reading of the pauses and the hold', async () => {
    const blocked: string[] = [];
    const watched = { query: async (text: string, values?: unknown[]) => {
      if (text.includes('UPDATE public.platform_job_controls')) await owner.query("BEGIN; SET LOCAL lock_timeout='100ms'; UPDATE public.platform_job_controls SET paused_until='2030-01-01T00:00:00Z'; COMMIT")
        .then(() => blocked.push('changed'), error => blocked.push(error.code));
      return client.query(text, values);
    } };
    await holdStoreJobs(watched as never, config, { reason: 'restored', backupAt: new Date().toISOString() });
    expect(blocked).toEqual(['55P03']);
  });
  it('a failed restore keeps the pause of a job whose first row appears while the hold begins', async () => {
    await owner.query('DELETE FROM public.platform_job_controls WHERE job_name=$1', [names.renewal]);
    const watched = { query: async (text: string, values?: unknown[]) => {
      if (text.includes('INSERT INTO public.platform_job_controls'))
        await owner.query("INSERT INTO public.platform_job_controls (job_name,active_driver,paused_until) VALUES ($1,'scheduler','2030-01-01T00:00:00Z')", [names.renewal]);
      return client.query(text, values);
    } };
    const state = await holdStoreJobs(watched as never, config, { reason: 'replaced', backupAt: new Date().toISOString() });
    expect(await controls()).toMatchObject({ [names.renewal]: forever });
    await putBackStoreJobs(client, state);
    expect(await controls()).toMatchObject({ [names.renewal]: '2030-01-01 00:00:00+00' });
  });
  it('one of two releases at once releases', async () => {
    await hold();
    const at = await heldAt(), other = await connect(name);
    try {
      const results = await Promise.all([client, other].map(db => releaseStoreJobs(db, config, at, connect)));
      expect(results.map(result => result.released).sort()).toEqual([false, true]);
      expect(results).toContainEqual({ released: false, observed: 'Nothing is held.' });
    } finally { await other.end(); }
  });
  it('a record that cannot be read holds too, and the statement of the guide makes it readable again', async () => {
    await hold();
    await owner.query("UPDATE public.commerce_settings SET value_text='{' WHERE key='starter_jobs_hold'");
    const guide = { code, fix: expect.stringContaining('“Release held recurring jobs”') };
    expect(await recurring()).toMatchObject({ admitted: false, ...guide });
    expect(await readHeldJobs(client, config, connect)).toMatchObject({ held: true, ...guide });
    expect(await releaseStoreJobs(client, config, 'any', connect)).toMatchObject({ released: false, ...guide });
    await putBackStoreJobs(client, await hold());
    expect(await record()).toBe('{');
    const page = await readFile(new URL('../../packages/core/docs/guide/how-to/operate/background-jobs.md', import.meta.url), 'utf8');
    const statement = /```sql\n(UPDATE .+?)```/su.exec(page.split('## Release held recurring jobs')[1]!)![1]!;
    await owner.query(statement);
    // The store stays held, and the release compares as before.
    expect(await recurring()).toMatchObject({ admitted: false, code });
    expect(await readHeldJobs(client, config, connect)).toMatchObject({ held: true, backupAt: '2026-12-24T01:00:00Z', dueRenewals: [], release: { command: `./lifecycle jobs release ${await heldAt()}` } });
    expect(await release()).toMatchObject({ released: true });
    expect(await recurring()).toEqual({ admitted: true });
    expect(Object.values(await controls()).filter(until => until?.includes('9999'))).toEqual([]);
    // No answer is no permission.
    const silent = { query: async (text: string, values?: unknown[]) => { if (text.includes('commerce_settings')) throw new Error('no answer'); return runtime.query(text, values); } };
    expect(await admitStoreJobs(silent as never, 'recurring')).toMatchObject({ admitted: false, ...guide });
  });
  it('a second hold over a record that cannot be read changes nothing, so no earlier pause is lost', async () => {
    await owner.query("INSERT INTO public.platform_job_controls (job_name,active_driver,paused_until) VALUES ($1,'scheduler','2030-01-01T00:00:00Z') ON CONFLICT (job_name) DO UPDATE SET paused_until=EXCLUDED.paused_until", [names.renewal]);
    await hold();
    const good = await record(), damaged = good!.slice(0, -1);
    const write = (text: string) => owner.query("UPDATE public.commerce_settings SET value_text=$1 WHERE key='starter_jobs_hold'", [text]);
    await write(damaged); await owner.query("UPDATE public.platform_job_controls SET paused_until='2031-01-01T00:00:00Z' WHERE job_name=$1", [names.care]);
    const before = await controls();
    await putBackStoreJobs(client, await hold('replaced')); expect([await controls(), await record()]).toEqual([before, damaged]);
    await hold(); expect([await controls(), await record()]).toEqual([before, damaged]);
    expect(await recurring()).toMatchObject({ admitted: false, code });
    // The operator repairs the record, and the release then knows both pauses.
    await write(good!); expect(await release()).toMatchObject({ released: true });
    expect(await controls()).toMatchObject({ [names.renewal]: '2030-01-01 00:00:00+00', [names.care]: '2031-01-01 00:00:00+00', [names.checkout]: null });
  });
  it('a saved pause that is no time makes the record unreadable, and one without an end stays', async () => {
    await owner.query('INSERT INTO public.platform_job_controls (job_name,active_driver,paused_until) VALUES ($1,$2,$3) ON CONFLICT (job_name) DO UPDATE SET paused_until=EXCLUDED.paused_until', [names.renewal, 'scheduler', 'infinity']);
    await hold(); const at = await heldAt(), good = await record();
    await owner.query("UPDATE public.commerce_settings SET value_text=replace(value_text,'infinity','now') WHERE key='starter_jobs_hold'");
    expect(await releaseStoreJobs(client, config, at, connect)).toMatchObject({ released: false, code });
    await owner.query("UPDATE public.commerce_settings SET value_text=$1 WHERE key='starter_jobs_hold'", [good]);
    expect(await release()).toMatchObject({ released: true }); expect(await controls()).toMatchObject({ [names.renewal]: 'infinity' });
  });
  it('the statement of the guide for an external database holds the store', async () => {
    await owner.query(`INSERT INTO public.platform_job_controls (job_name,active_driver,enabled,paused_until) VALUES ('adopter-job','worker',true,'2030-01-01T00:00:00Z'),
      ('platform-watchdog','scheduler',true,NULL) ON CONFLICT (job_name) DO UPDATE SET (enabled,paused_until)=(EXCLUDED.enabled,EXCLUDED.paused_until)`);
    const before = await controls();
    const page = await readFile(new URL('../../packages/core/docs/guide/upgrade/database-migrations.md', import.meta.url), 'utf8');
    const [holds, releases] = [...page.split('### Hold the jobs of your own database')[1]!.matchAll(/```sql\n(.+?)```/gsu)].map(match => match[1]!);
    await owner.query(holds!);
    expect(await recurring()).toMatchObject({ admitted: false, code });
    expect(await readHeldJobs(client, config, connect)).toMatchObject({ held: true, backupAt: '2027-01-10T09:15:00Z', reason: 'restored' });
    expect(await controls()).toMatchObject({ 'adopter-job': forever, 'platform-watchdog': null });
    await owner.query(releases!);
    expect(await recurring()).toEqual({ admitted: true });
    expect(await controls()).toEqual(before);
  });
  it('a failed step of the release leaves the store held', async () => {
    await hold('replaced');
    const before = [await controls(), await record()];
    await owner.query(`CREATE FUNCTION public.fixture_fault() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'fixture_fault'; END $$;
      CREATE TRIGGER fixture_fault BEFORE DELETE ON public.commerce_settings FOR EACH ROW EXECUTE FUNCTION public.fixture_fault()`);
    try { await expect(release()).rejects.toThrow('fixture_fault'); }
    finally { await owner.query('DROP TRIGGER fixture_fault ON public.commerce_settings; DROP FUNCTION public.fixture_fault()'); }
    expect([await controls(), await record()]).toEqual(before);
    expect(await recurring()).toMatchObject({ code, observed: expect.stringContaining('If that restore never finished, nothing is missing here: release now.') });
  });
});

describe('a held store', () => {
  let shop: Host, sandbox: Host, paid: string, unattached: string, open: string[];
  beforeAll(async () => {
    shop = await host({ cron: true }); sandbox = await host({ sandbox: true });
    const bought = await shop.buy('one_time'); await shop.event(provider.settle(bought.payment)); paid = bought.orderRef;
    // A start that stops before the renewal terms exist.
    await owner.query('ALTER TABLE public.subscription_renewal_terms ADD CONSTRAINT fixture_start_fault CHECK (false) NOT VALID');
    const start = await sandbox.buy('subscription'); unattached = start.orderRef;
    await sandbox.act('payment.simulate', { orderRef: start.orderRef, token: start.token, outcome: 'captured' });
    await owner.query('ALTER TABLE public.subscription_renewal_terms DROP CONSTRAINT fixture_start_fault');
    // One more than the checkout job takes in one pass.
    open = [];
    for (let n = 0; n < 101; n++) open.push((await sandbox.buy('one_time')).orderRef);
    await hold();
  }, 180_000);
  afterAll(async () => { await shop?.close(); await sandbox?.close(); });

  it('runs no recurring job, by worker, second worker, hand or cron call', async () => {
    const refused = { kind: 'refused', code, observed: expect.stringContaining('Recurring jobs are held since'), fix: 'See `./lifecycle jobs`.' };
    const later = new Date(Date.now() + 40 * day).toISOString(), before = await facts();
    const { result, charged } = await renew(later);
    expect(result).toMatchObject({ ...refused, paidMail: { claimed: 0, skipped: true, reason: code } }); expect(charged).toEqual([]);
    expect(await runCheckoutRecovery({ executor: runtime, config, publicOrigin, capture: capture(), now: later })).toMatchObject(refused);
    await Promise.all([1, 2].map(async () => { for (const job of storeWorkerJobs(address(name, 'starter_runtime'), config, publicOrigin)) expect(await job.run()).toMatchObject(refused); }));
    for (const command of ['renewal', 'care', 'checkout-recovery']) {
      const said = await new Promise<{ exit: unknown; text: string }>(done => execFile(process.execPath, [fileURLToPath(new URL('../../examples/neutral-store/lifecycle.mjs', import.meta.url)), command,
        '--configuration', config.id, '--database-url', `postgresql://starter_runtime@${new URL(container.connectionString).host}/${name}`], { cwd: directory, env: { ...env, PGPASSWORD: 'synthetic-conformance' } },
      (error, stdout, stderr) => done({ exit: error?.code ?? 0, text: stdout + stderr })));
      expect(said).toEqual({ exit: 1, text: expect.stringContaining(code) });
    }
    expect(await shop.cron('custom-digest', 'wrong')).toMatchObject({ status: 401 });
    expect(await shop.cron('custom-digest')).toEqual({ status: 503, body: { ok: false, code } });
    // The kind of the job counts, not the address that a store gave it.
    expect(await shop.cron('platform-watchdog')).toEqual({ status: 503, body: { ok: false, code } });
    expect(shop.ran).toEqual([]);
    expect(await facts()).toEqual(before);
    expect(await mails('commerce.order.paid.email', paid)).toEqual(['pending']);
  }, 90_000);
  it('still sells, takes payment events, repairs an activation and does its upkeep', async () => {
    const bought = await shop.buy('subscription');
    expect(await shop.event(provider.settle(bought.payment))).toBe(200);
    expect(await subscriptionOf(bought.orderRef)).toMatch(/^[0-9a-f-]{36}$/u);
    const { repairPaidActivation } = await import('../../examples/neutral-store/host/acquisition-predecessors.ts');
    expect(await repairPaidActivation(runtime, config, unattached)).toMatchObject({ renewalAttachment: 'complete' });
    expect(await shop.cron('promotion-claim-sweep')).toMatchObject({ status: 200 }); expect(shop.ran).toEqual(['promotion-claim-sweep']);
    const sweeps = async () => Number((await owner.query("SELECT count(*) FROM public.platform_job_runs WHERE job_name='promotion-claim-sweep' AND status='success'")).rows[0].count);
    const done = await sweeps(), close = startCatalogueReadinessJobs(address(name, 'starter_runtime'), catalogueWatchdogPrincipalId(config));
    try { await vi.waitFor(async () => expect(await sweeps()).toBeGreaterThan(done), { timeout: 15_000, interval: 100 }); } finally { await close(); }
  }, 60_000);
  it('shows the work that waits without changing anything', async () => {
    const before = await facts(), shown = await readHeldJobs(client, config, connect);
    expect(shown).toMatchObject({ held: true, reason: 'restored', code, release: { command: `./lifecycle jobs release ${await heldAt()}`, renewalsChargedAtOnce: 0, waitingTaxPostings: 0 },
      dueRenewals: [], previousDatabases: 'No source for changes after the backup.' });
    expect('release' in shown && shown.release.waitingMails).toBeGreaterThan(1);
    expect('openOrdersAtBackup' in shown && shown.openOrdersAtBackup.map(order => order.order).sort()).toEqual([...open].sort());
    expect(await facts()).toEqual(before);
  });
  it('sends no reminder that fell due before the release, and still sends the order mail and later reminders', async () => {
    const requested = randomUUID(), statuses = async () => (await owner.query(`SELECT status,count(*)::int AS n FROM public.outbox_events
      WHERE event_type='commerce.checkout_recovery' AND metadata->>'source'='checkout_recovery_waves' GROUP BY status`)).rows;
    await owner.query(`INSERT INTO public.outbox_events (id,event_type,idempotency_key,aggregate_type,aggregate_id,payload,available_at) VALUES ($1,'commerce.checkout_recovery',$2,'commerce_order',$3,'{}',now()+interval '1 day')`,
      [requested, `fixture:${requested}`, open[0]]);
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 2 * 3_600_000 });
    const later = new Date().toISOString();
    try { expect(await release()).toMatchObject({ released: true, discardedReminders: 101 }); } finally { vi.useRealTimers(); }
    expect(await statuses()).toEqual([{ status: 'discarded', n: 101 }]);
    expect((await owner.query('SELECT status FROM public.outbox_events WHERE id=$1', [requested])).rows).toEqual([{ status: 'pending' }]);
    const recovery = (now: string) => runCheckoutRecovery({ executor: runtime, config, publicOrigin, capture: capture(), now });
    expect(await recovery(later)).toMatchObject({ enqueued: { ok: true } });
    expect(await statuses()).toEqual([{ status: 'discarded', n: 101 }]);
    expect((await renew()).charged).toEqual([]);
    expect(await mails('commerce.order.paid.email', paid)).toEqual(['processed']);
    const fresh = await sandbox.buy('one_time');
    await recovery(new Date(Date.now() + 2 * 3_600_000).toISOString());
    expect(await mails('commerce.checkout_recovery', fresh.orderRef)).toHaveLength(1);
  }, 60_000);
});

describe('a renewal payment that an operator records in a held store', () => {
  let shop: Host;
  beforeAll(async () => { shop = await host(); });
  afterAll(async () => { await shop?.close(); });

  it('is recorded at once, and every charge and mail waits for the release', async () => {
    const buy = async () => { const { orderRef, payment } = await shop.buy('subscription'); expect(await shop.event(provider.settle(payment))).toBe(200); return subscriptionOf(orderRef); };
    const due = (...ids: string[]) => owner.query("UPDATE public.subscriptions SET next_cycle_at=now() WHERE id=ANY($1::uuid[])", [ids]);
    const open = await buy(), refused = await buy(), waiting = await buy();
    await due(open, refused);
    const { charged, result } = await renew(); expect(charged, JSON.stringify(result)).toHaveLength(2);
    const paymentOf = (id: string) => charged.find(payment => payment.key.includes(id))!.id;
    expect(await shop.event(provider.settle(paymentOf(refused), 'failed'))).toBe(200);
    // The order mail of the purchases is sent, so only what the record adds can wait.
    await renew(); await due(waiting);
    const renewals = async () => Object.fromEntries((await owner.query(`SELECT op.subscription_id AS id,op.id AS operation,op.state,i.order_id AS "order",r.state AS retry FROM public.subscription_renewal_operations op
      JOIN public.commerce_settlement_intents i ON i.renewal_operation_id=op.id LEFT JOIN public.subscription_retry_obligations r ON r.renewal_operation_id=op.id WHERE op.subscription_id=ANY($1::uuid[])`, [[open, refused, waiting]])).rows.map(row => [row.id, row]));
    const messages = async () => (await readdir(join(directory, 'mail'))).length;
    const notices = async () => (await owner.query(`SELECT n.notification_kind AS kind,n.status,n.attempt_count::int AS attempts FROM public.subscription_dunning_notifications n
      JOIN public.subscription_retry_obligations r ON r.case_id=n.case_id WHERE r.subscription_id=$1 AND n.recipient_kind='customer' ORDER BY n.notification_kind`, [refused])).rows;
    const cases = await renewals(); expect(cases).toMatchObject({ [open]: { state: 'attempt_prepared', retry: null }, [refused]: { retry: 'waiting' } });
    expect(await messages()).toBeGreaterThan(0);
    await hold();
    const before = await messages(), created = () => provider.calls.filter(call => call.op !== 'read').length, calls = created();

    // The provider has both payments after all, and no event arrives.
    for (const id of [open, refused]) {
      provider.settle(paymentOf(id));
      expect(await recordRenewalPayment(address(name, 'starter_runtime'), config, { operationId: cases[id].operation, providerPaymentRef: paymentOf(id), operator: 'Example', reason: 'Case 42' },
        { paymentAdapter: adapter, paymentRailMode: 'test', capture: capture() })).toEqual({ kind: 'recorded', result: 'succeeded', replayed: false });
      expect(await mails('commerce.order.paid.email', cases[id].order)).toEqual(['pending']);
    }
    expect(await renewals()).toMatchObject({ [open]: { state: 'succeeded' }, [refused]: { retry: 'recovered' } });
    for (const job of storeWorkerJobs(address(name, 'starter_runtime'), config, publicOrigin)) expect(await job.run()).toMatchObject({ kind: 'refused', code });
    expect(created()).toBe(calls); expect(await messages()).toBe(before);
    // The mail about the refusal is dropped, and the one about the recovered payment waits.
    expect(await notices()).toEqual([{ kind: 'payment_failed', status: 'skipped', attempts: 0 }, { kind: 'payment_recovered', status: 'queued', attempts: 0 }]);
    for (const id of [open, refused]) expect(await mails('commerce.order.paid.email', cases[id].order)).toEqual(['pending']);

    // After the release the receipts go out, and only the renewal that had no payment is charged.
    expect(await release()).toMatchObject({ released: true });
    const after = await renew(); expect(after.charged.map(payment => payment.key.includes(waiting)), JSON.stringify(after.result)).toEqual([true]);
    for (const id of [open, refused]) expect(await mails('commerce.order.paid.email', cases[id].order)).toEqual(['processed']);
    expect(await shop.event(provider.settle(after.charged[0]!.id))).toBe(200);
  }, 90_000);
});

const terms = JSON.stringify({ pauseDays: 14, pauseMonths: 1, slideMinDays: 3, slideMaxDays: 60, orderNowDelayMinutes: 5, reactivateDelayDays: 2 });
describe('the release compares with the databases that a restore put aside', () => {
  // Each subscription has one difference between this store, which is the backup, and the previous databases, where the shop went on.
  const labels = ['cancelled', 'paused', 'shortPause', 'resumesHere', 'paid', 'paidPaused', 'sent', 'declined', 'declinedMoved', 'declinedReceived', 'declinedLate', 'openReceived', 'orderedNow', 'orderedNowSent', 'moved', 'movedTwice', 'movedAlike', 'movedPaused', 'newer', 'same'] as const;
  type Label = typeof labels[number];
  const ids = {} as Record<Label, string>, label = (id: string) => labels.find(key => ids[key] === id)!;
  const stamp = (at: number) => `neutral_store_before_${new Date(at).toISOString().replace(/[-:]/gu, '').replace('T', '_').slice(0, 15)}`;
  const first = stamp(Date.now() + day), second = stamp(Date.now() + 2 * day), third = stamp(Date.now() + 3 * day), old = stamp(Date.now() - 30 * day);
  const events = {} as Record<'paid' | 'sent' | 'declined' | 'declinedMoved' | 'declinedReceived' | 'declinedLate' | 'openReceived', { body: string; headers: Record<string, string> }>;
  const chargesOf = (key: Label) => [...provider.payments.values()].filter(payment => payment.key.includes(ids[key]));
  let shop: Host;
  async function command(key: Label, kind: string, payload: object = {}, database = name, actor = 'operator') {
    const db = await connect(database);
    try {
      const { rows: [{ r }] } = await db.query(`SELECT public.subscription_command_apply(gen_random_uuid(),s.client_id,$2,s.id,$3,$4::jsonb,now(),$5::jsonb) AS r
        FROM public.subscriptions s WHERE s.id=$1`, [ids[key], `${actor}:${randomUUID()}`, kind, JSON.stringify({ actorKind: actor, ...payload }), terms]);
      expect(r, `${key} ${kind}`).toMatchObject({ status: 'applied' });
    } finally { await db.end(); }
  }
  const next = async (key: Label, database = name) => { const db = await connect(database);
    try { return new Date((await db.query('SELECT next_cycle_at AS at FROM public.subscriptions WHERE id=$1', [ids[key]])).rows[0].at as string); } finally { await db.end(); } };
  const sql = async (database: string, statement: string) => { const db = await connect(database); try { await db.query(`BEGIN; SET LOCAL session_replication_role=replica; ${statement}; COMMIT`); } finally { await db.end(); } };
  const setNext = (key: Label, at: Date, database = name) => sql(database, `UPDATE public.subscriptions SET next_cycle_at='${at.toISOString()}' WHERE id='${ids[key]}'`);
  const move = (key: Label, at: Date, database = name) => command(key, 'slide_next_cycle', { newNextCycleAt: at.toISOString() }, database);
  /** Nothing may be connected to the source while it is copied. */
  async function copy(target: string, source = name) {
    await client.end();
    const admin = await connect('postgres');
    try { await admin.query('SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname=$1', [source]);
      await admin.query(`CREATE DATABASE ${target} TEMPLATE ${source}`); await admin.query(`COMMENT ON DATABASE ${target} IS '${demonstrationMarker}'`); }
    finally { await admin.end(); }
    client = await connect(name);
  }
  /** The cases that stop the release, as `<subscription>: <reason>` for each database. */
  async function cases() {
    const answer = await release();
    if (answer.released || !('cases' in answer) || !answer.cases) throw new Error(`released: ${JSON.stringify(answer)}`);
    expect(answer).toMatchObject({ kind: 'refused', code: 'starter_jobs_release_differences' });
    const found: Record<string, string[]> = {};
    for (const row of answer.cases) (found[row.database] ??= []).push(row.unreadable ? 'unreadable' : `${label(row.subscription!)}: ${row.stopsRelease!.map(reason => reason.replace(/\d{4}-[\dT:.-]+Z/gu, '<time>')).join('; ')}`);
    return Object.fromEntries(Object.entries(found).map(([database, rows]) => [database, rows.sort()]));
  }
  beforeAll(async () => {
    shop = await host();
    for (const key of labels) {
      const order = await shop.buy('subscription'); await shop.event(provider.settle(order.payment)); ids[key] = await subscriptionOf(order.orderRef);
    }
    // Some renew before the others, but not before their purchase. Three are declined before the backup, two have no result yet, three are due at it.
    for (const key of ['declined', 'declinedMoved', 'declinedReceived', 'declinedLate', 'openReceived'] as const) await setNext(key, new Date());
    const run = await renew(), declined = run.charged; expect(declined, JSON.stringify(run.result)).toHaveLength(5);
    const open = (payment: { key: string }) => payment.key.includes(ids.declinedLate) || payment.key.includes(ids.openReceived);
    for (const payment of declined) if (!open(payment)) expect(await shop.event(provider.settle(payment.id, 'failed'))).toBe(200);
    for (const key of ['paid', 'paidPaused', 'sent'] as const) await setNext(key, new Date());
    await command('resumesHere', 'pause', { pausePreset: '2_weeks' }); await command('shortPause', 'pause', { pausePreset: '2_weeks' });
    await shop.close(); await copy(first);

    // The shop goes on in the first copy.
    const there = await host({ database: first });
    try {
      await command('cancelled', 'cancel', { reason: 'customer_request' }, first, 'customer'); await command('resumesHere', 'cancel', { reason: 'customer_request' }, first, 'customer');
      await command('paused', 'pause', { pausePreset: 'indefinite' }, first); await command('newer', 'cancel', { reason: 'customer_request' }, first, 'customer'); await sql(first, `UPDATE public.subscription_pause_windows SET ends_at=ends_at+interval '14 days' WHERE subscription_id='${ids.shortPause}'`);
      const { result, charged } = await renew(undefined, first); expect(charged, JSON.stringify(result)).toHaveLength(3);
      for (const payment of charged) if (payment.key.includes(ids.paid)) events.paid = provider.settle(payment.id); else if (payment.key.includes(ids.paidPaused)) { expect(await there.event(provider.settle(payment.id))).toBe(200); await command('paidPaused', 'pause', { pausePreset: '2_weeks' }, first); } else events.sent = { body: `id=${payment.id}`, headers: {} };
      for (const payment of declined) if (!open(payment)) events[(['declined', 'declinedMoved', 'declinedReceived'] as const).find(key => payment.key.includes(ids[key]))!] = provider.settle(payment.id);
      for (const key of ['orderedNow', 'orderedNowSent'] as const) await command(key, 'order_now', { confirmedChargeTiming: true }, first, 'customer');
      const ordered = (await renew(new Date((await next('orderedNowSent', first)).getTime() + 1000).toISOString(), first)).charged.find(payment => payment.key.includes(ids.orderedNow));
      for (const event of [events.paid, events.declined, events.declinedMoved, provider.settle(ordered!.id)]) expect(await there.event(event)).toBe(200);
      // The payment arrives, but it is never applied to the renewal.
      await sql(first, "ALTER TABLE public.commerce_settlement_intents ADD CONSTRAINT fixture_apply_fault CHECK (status<>'settled') NOT VALID");
      expect(await there.event(events.declinedReceived)).toBeGreaterThanOrEqual(500);
      events.openReceived = provider.settle(declined.find(payment => payment.key.includes(ids.openReceived))!.id); expect(await there.event(events.openReceived)).toBeGreaterThanOrEqual(500);
      await sql(first, 'ALTER TABLE public.commerce_settlement_intents DROP CONSTRAINT fixture_apply_fault');
      // The first attempt fails after all, and the next one is paid. The starter cannot try this card form again yet, so write that result.
      events.declinedLate = provider.settle(declined.find(payment => payment.key.includes(ids.declinedLate))!.id, 'failed'); expect(await there.event(events.declinedLate)).toBe(200);
      await sql(first, `UPDATE public.subscription_retry_obligations SET state='recovered',attempt_sequence=1,next_retry_at=NULL WHERE subscription_id='${ids.declinedLate}'`);
      for (const key of ['moved', 'movedTwice', 'movedAlike', 'movedPaused'] as const) await move(key, new Date((await next(key)).getTime() + 5 * day), first);
      await command('movedPaused', 'pause', { pausePreset: '2_weeks' }, first);
    } finally { await there.close(); }
    // A second restore put another database aside, and an old one is older than the backup.
    await copy(second, first); await move('movedTwice', new Date((await next('movedTwice')).getTime() + 10 * day), second);
    const older = await connect('postgres'); try { await older.query(`CREATE DATABASE ${old}`); } finally { await older.end(); }
    await move('movedAlike', new Date((await next('movedAlike')).getTime() + 5 * day));
    // The same pauses here, which end a little later than there. The dates below them differ.
    for (const key of ['paidPaused', 'movedPaused'] as const) await command(key, 'pause', { pausePreset: '2_weeks' });
    await hold();
  }, 180_000);

  afterAll(async () => { await shop?.close(); });

  it('refuses while a customer would be charged wrongly, and each remedy removes its case', async () => {
    const all = ['cancelled: cancelled there', 'declined: the next date there is <time>; the renewal of <time> is paid there', 'declinedMoved: the next date there is <time>; the renewal of <time> is paid there',
      'declinedLate: the renewal of <time> is paid there', 'declinedReceived: the renewal of <time> is paid there', 'openReceived: the renewal of <time> is paid there',
      'moved: the next date there is <time>', 'movedTwice: the next date there is <time>', 'newer: cancelled there', 'orderedNow: the next date there is <time>; the renewal of <time> is paid there', 'orderedNowSent: the renewal of <time> was sent to the provider there, without a result', 'paid: the next date there is <time>; the renewal of <time> is paid there', 'movedPaused: paused there until <time>, paused here until <time>', 'paidPaused: paused there until <time>, paused here until <time>; the renewal of <time> is paid there', 'paused: paused there',
      'resumesHere: cancelled there, paused here until <time>', 'sent: the renewal of <time> was sent to the provider there, without a result', 'shortPause: paused there until <time>, paused here until <time>'].sort();
    expect(await cases()).toEqual({ [first]: all, [second]: all });
    // Only the listing knows the amount, and it equals the charge there.
    const shown = await readHeldJobs(client, config, connect);
    if (!('release' in shown)) throw new Error('not held');
    expect(shown.dueRenewals.map(row => [label(String(row.subscription)), row.amountMinor, row.noticeSent]).sort()).toEqual([['paid', chargesOf('paid')[0]!.amountMinor, false], ['sent', chargesOf('sent')[0]!.amountMinor, false]]);
    expect(shown.release).toMatchObject({ renewalsChargedAtOnce: 2, renewalsWithoutSentNotice: 2, totalMinor: { [config.market.currency]: 2 * chargesOf('paid')[0]!.amountMinor } });
    expect(Array.isArray(shown.previousDatabases) && shown.previousDatabases.map(row => row.database)).toEqual([first, second]);
    expect(JSON.stringify(shown)).not.toContain(ids.same);
    // The time of the last event there tells a change after a restore from one that the older backup already had.
    const copied = await connect(first); let cancelledAt: string;
    try { cancelledAt = (await copied.query("SELECT occurred_at FROM public.subscription_events WHERE subscription_id=$1 AND event_type LIKE '%.cancel'", [ids.cancelled])).rows[0].occurred_at; } finally { await copied.end(); }
    const listed = (shown.previousDatabases as { subscriptions: { subscription: string; there: { lastEvent: string; lastEventAt: string } }[] }[])[0]!.subscriptions.find(row => row.subscription === ids.cancelled)!.there;
    expect([listed.lastEvent, new Date(listed.lastEventAt)]).toEqual(['subscription.customer_self_service.cancel', new Date(cancelledAt)]);

    const left = async (gone: Label[]) => { for (const key of gone) all.splice(all.findIndex(row => row.startsWith(`${key}:`)), 1); expect(await cases(), gone.join()).toEqual({ [first]: all, [second]: all }); };
    await command('cancelled', 'cancel', { reason: 'customer_request' }); await command('resumesHere', 'cancel', { reason: 'customer_request' }); await left(['cancelled', 'resumesHere']);
    await command('paused', 'pause', { pausePreset: 'indefinite' }); await left(['paused']);
    shop = await host();
    // A renewal that this store does not know: the pause and the resume after its date move it one interval on, to the same date as there.
    for (const key of ['paid', 'sent'] as const) { await command(key, 'pause', { pausePreset: 'indefinite' }); await command(key, 'resume', { confirmedChargeTiming: true }); }
    expect((await next('paid')).getTime()).toBe((await next('paid', first)).getTime());
    await left(['paid']);
    // No date answers for a payment without a result. A pause without an end or a cancellation stops the charge.
    await command('sent', 'pause', { pausePreset: 'indefinite' }); await command('paidPaused', 'cancel', { reason: 'customer_request' }); await left(['sent', 'paidPaused']);
    // A pause with an end is resumed first. The cancellation there is the older state, so that customer only waits for the release.
    await command('movedPaused', 'resume', { confirmedChargeTiming: true }); await command('movedPaused', 'pause', { pausePreset: 'indefinite' }); await left(['movedPaused']);
    const kept = await next('newer'); await command('newer', 'pause', { pausePreset: 'indefinite' }); await left(['newer']);
    expect(await shop.event(events.declined)).toBe(200); await left(['declined']);
    expect(await shop.event(events.declinedReceived)).toBe(200); await left(['declinedReceived']);
    // The same attempt is open here. A late decline could start another one, so its payment has to arrive here first.
    expect(await shop.event(events.openReceived)).toBe(200); await left(['openReceived']);
    // Its open payment holds a cancellation back. The late decline arrives here too, and the case stays until the customer is safe.
    expect(await shop.event(events.declinedLate)).toBe(200); await left([]);
    await command('declinedLate', 'cancel', { reason: 'customer_request' }); await left(['declinedLate']);
    await move('orderedNowSent', new Date((await next('orderedNowSent')).getTime() + 5 * day)); await left([]);
    await command('orderedNowSent', 'cancel', { reason: 'customer_request' }); await left(['orderedNowSent']);
    // The same date as there is not enough while the declined renewal can still be charged again.
    await setNext('declinedMoved', await next('declinedMoved', first));
    all.splice(all.findIndex(row => row.startsWith('declinedMoved')), 1, 'declinedMoved: the renewal of <time> is paid there');
    await left([]); expect(await shop.event(events.declinedMoved)).toBe(200); await left(['declinedMoved']);
    await move('moved', await next('moved', first)); await left(['moved']);
    await command('orderedNow', 'pause', { pausePreset: 'indefinite' }); await command('shortPause', 'cancel', { reason: 'customer_request' }); await left(['orderedNow', 'shortPause']);
    // The later of the two dates counts, whichever copy has it.
    await move('movedTwice', await next('movedTwice', first)); expect(await cases()).toEqual({ [second]: ['movedTwice: the next date there is <time>'] });
    await setNext('movedTwice', new Date((await next('movedTwice', second)).getTime() + day), first);
    await move('movedTwice', await next('movedTwice', second)); expect(await cases()).toEqual({ [first]: ['movedTwice: the next date there is <time>'] });
    await move('movedTwice', await next('movedTwice', first));

    expect(await release()).toMatchObject({ released: true, observed: expect.stringContaining(`${first}, ${second}`) });
    // A resume after the release keeps the date. After a pause with an end, the shown date is the one that the pause would have set there.
    await command('newer', 'resume', { confirmedChargeTiming: true }); expect(await next('newer')).toEqual(kept);
    const paused = Array.isArray(shown.previousDatabases) && 'subscriptions' in shown.previousDatabases[0]! ? shown.previousDatabases[0].subscriptions.find(row => row.subscription === ids.movedPaused) : undefined;
    const after = (paused!.there as { nextDateAfterPause: string }).nextDateAfterPause;
    await command('movedPaused', 'resume', { confirmedChargeTiming: true }); await move('movedPaused', new Date(after)); expect(await next('movedPaused')).toEqual(new Date(after));
    const there = await connect(first); try { await there.query("SELECT public.subscription_auto_resume_due(100,now()+interval '15 days')"); } finally { await there.end(); }
    expect((await next('movedPaused', first)).toISOString()).toBe(new Date(after).toISOString());
    // Nobody pays twice for the same renewal, now or when the declined ones would be tried again.
    const before = Object.fromEntries(labels.map(key => [key, chargesOf(key).length]));
    expect((await renew()).charged).toEqual([]); expect((await renew(new Date(Date.now() + 8 * day).toISOString())).charged).toEqual([]);
    expect(before).toMatchObject({ paid: 1, paidPaused: 1, sent: 1, declined: 1, declinedMoved: 1, orderedNow: 1, orderedNowSent: 1, declinedReceived: 1, declinedLate: 1, openReceived: 1, cancelled: 0, same: 0 });
    // The next cases compare again.
    for (const key of ['newer', 'movedPaused'] as const) await command(key, 'pause', { pausePreset: 'indefinite' });
  }, 120_000);
  it('refuses one millisecond too early, and nobody changes a subscription while the release compares', async () => {
    await hold(); await setNext('moved', new Date((await next('moved', first)).getTime() - 1));
    expect(await cases()).toEqual({ [first]: ['moved: the next date there is <time>'], [second]: ['moved: the next date there is <time>'] });
    await setNext('moved', await next('moved', first));
    const blocked: unknown[] = [];
    const watched: typeof connect = async database => {
      await owner.query("BEGIN; SET LOCAL lock_timeout='100ms'; UPDATE public.subscriptions SET status=status; COMMIT").then(() => blocked.push('changed'), error => blocked.push(error.code));
      return connect(database);
    };
    expect(await releaseStoreJobs(client, config, await heldAt(), watched)).toMatchObject({ released: true });
    expect(blocked).toEqual(['55P03', '55P03']);
  });
  it('refuses until the erasure of a customer is repeated here', async () => {
    await hold();
    const customer = String((await owner.query('SELECT client_id AS id FROM public.subscriptions WHERE id=$1', [ids.same])).rows[0].id);
    const erase = (database: string, id: string) => sql(database, `INSERT INTO public.identity_privacy_erasures (erasure_id,idempotency_key,client_id,actor_principal_id,contract_version,contributor_versions,dispositions,retained_obligations,completed_at)
      VALUES (gen_random_uuid(),gen_random_uuid(),'${id}',gen_random_uuid(),'identity.erasure.v1','{}','[]','[]',now())`);
    // This store never knew the other customer, so nobody can erase it here.
    await erase(first, customer); await erase(first, randomUUID());
    const found = { customer, stopsRelease: ['this customer was erased there. Repeat the erasure here'] };
    expect(await release()).toMatchObject({ released: false, code: 'starter_jobs_release_differences', cases: [{ database: first, ...found }] });
    const shown = await readHeldJobs(client, config, connect);
    expect('previousDatabases' in shown && shown.previousDatabases).toMatchObject([{ database: first, erasures: [found] }, { database: second, erasures: [] }]);
    await erase(name, customer); expect(await release()).toMatchObject({ released: true });
  });
  it('names a previous database that it cannot read, and compares no more after a rename', async () => {
    await hold();
    const say = async (statement: string) => { const admin = await connect('postgres'); try { await admin.query(statement); } finally { await admin.end(); } };
    await say(`CREATE DATABASE ${third}`); expect(await cases()).toEqual({ [third]: ['unreadable'] });
    await say(`ALTER DATABASE ${third} RENAME TO ${third}_unread`); expect(await release()).toMatchObject({ released: true });
  });
});

describe('held-jobs retry eligibility, frozen amounts, and prepared escalations', () => {
  const retryableAdapter: PaymentAdapter = {
    ...adapter,
    capabilities: { ...adapter.capabilities, close: 'supported' },
    readbackPort: {
      ...adapter.readbackPort,
      async close({ identity, expectedMoney, purpose }) {
        const payment = identity.providerPaymentRef ? await provider.client.read(identity.providerPaymentRef) : null;
        if (!payment || payment.status === 'paid') return { identity, expectedMoney, purpose, kind: 'unknown', reason: 'indeterminate' };
        payment.status = 'failed';
        return { identity, expectedMoney, purpose, kind: 'failed',
          observedMoney: { amountMinor: payment.amountMinor, currency: payment.currency },
          providerOccurredAt: payment.paidAt ?? new Date().toISOString() };
      },
    },
  };
  const runWithRetryable = async (now?: string) => {
    const before = new Set(provider.payments.keys());
    const result = await runScheduledRenewal(address(name, 'starter_runtime'), config, {
      publicOrigin, capture: capture(), paymentAdapter: retryableAdapter, paymentRailMode: 'test', ...(now ? { now: () => now } : {}),
    });
    return { result, charged: [...provider.payments.values()].filter(payment => !before.has(payment.id)) };
  };
  let shop: Host;
  const created: string[] = [];
  let sandboxHost: Host;

  beforeAll(async () => { shop = await host(); sandboxHost = await host({ sandbox: true }); });
  afterEach(async () => {
    if (created.length) {
      await owner.query(`UPDATE public.commerce_orders SET status='cancelled'
        WHERE id IN (SELECT order_id FROM public.subscription_retry_obligations WHERE subscription_id=ANY($1::uuid[]))`, [created]);
      await owner.query("UPDATE public.subscriptions SET status='cancelled' WHERE id=ANY($1::uuid[])", [created]);
      created.length = 0;
    }
    await owner.query("DELETE FROM public.commerce_settings WHERE key='starter_jobs_hold'; UPDATE public.platform_job_controls SET paused_until=NULL");
  });
  afterAll(async () => {
    await shop?.close();
    await sandboxHost?.close();
  });

  it('excludes ineligible retries, reports frozen amounts after live price changes, surfaces prepared escalations, and matches the runner after release', async () => {
    const codec = createNativeRenewalCodec();
    const buy = async () => {
      const { orderRef, payment } = await shop.buy('subscription');
      expect(await shop.event(provider.settle(payment))).toBe(200);
      const id = await subscriptionOf(orderRef);
      created.push(id);
      return id;
    };
    const eligible = await buy();
    const netFixed = await buy();
    const customerRouted = await buy();
    const overdue = await buy();
    const quarantined = await buy();
    const noAccount = await buy();
    const noMethod = await buy();
    const escalated = await buy();
    const allSubs = [eligible, netFixed, customerRouted, overdue, quarantined, noAccount, noMethod, escalated];

    // Trigger initial renewal attempts and decline every one of them.
    await owner.query('UPDATE public.subscriptions SET next_cycle_at=now() WHERE id=ANY($1::uuid[])', [allSubs]);
    const initial = await runWithRetryable();
    expect(initial.charged, JSON.stringify(initial.result)).toHaveLength(allSubs.length);
    for (const payment of initial.charged) {
      expect(await shop.event(provider.settle(payment.id, 'failed'))).toBe(200);
    }

    const obligationOf = async (subId: string) => (await owner.query(
      `SELECT o.id, o.renewal_operation_id AS operation_id, o.settlement_intent_id AS intent_id, o.cycle_snapshot,
              i.amount_minor::int AS amount_minor, i.currency_code AS currency
         FROM public.subscription_retry_obligations o
         JOIN public.commerce_settlement_intents i ON i.id=o.settlement_intent_id
        WHERE o.subscription_id=$1`, [subId],
    )).rows[0] as { id: string; operation_id: string; intent_id: string; cycle_snapshot: Record<string, unknown>; amount_minor: number; currency: string };

    const asReplica = async (work: (db: PoolClient) => Promise<void>) => {
      const db = await owner.connect();
      try {
        await db.query('BEGIN');
        await db.query('SET LOCAL session_replication_role=replica');
        await work(db);
        await db.query('COMMIT');
      } catch (error) {
        await db.query('ROLLBACK').catch(() => {});
        throw error;
      } finally { db.release(); }
    };

    // Backdate failure receipts & next_retry_at so all waiting obligations are due now (within maxAgeHours except overdue).
    const makeDueAt = async (subId: string, hoursAgo: number) => {
      const failedHoursAgo = hoursAgo + 24;
      await asReplica(async db => {
        await db.query(`UPDATE public.subscription_retry_obligations
           SET failed_at=now()-make_interval(hours=>$2), next_retry_at=now()-make_interval(hours=>$3)
         WHERE subscription_id=$1`, [subId, failedHoursAgo, hoursAgo]);
        await db.query(`UPDATE public.subscription_retry_receipts r
           SET result=jsonb_set(r.result, '{next_retry_at}', to_jsonb(to_char((now()-make_interval(hours=>$2)) AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')))
          FROM public.subscription_retry_obligations o
         WHERE r.obligation_id=o.id AND r.kind='failure' AND o.subscription_id=$1`, [subId, hoursAgo]);
      });
    };

    for (const subId of [eligible, netFixed, customerRouted, quarantined, noAccount, noMethod]) {
      await makeDueAt(subId, 2);
    }
    // Overdue beyond retryMaxAgeHours (default 72h).
    await makeDueAt(overdue, 80);

    // 1. Eligible control: mutate live term-line unit price AFTER the cycle was frozen.
    const eligibleOb = await obligationOf(eligible);
    const frozenAmount = eligibleOb.amount_minor;
    const frozenCurrency = eligibleOb.currency;
    await owner.query('UPDATE public.subscription_renewal_term_lines SET unit_amount_minor=unit_amount_minor+1500 WHERE subscription_id=$1', [eligible]);

    // 2. net_fixed declined obligation -> subscription_retry_decision routes 'manual'.
    const netFixedOb = await obligationOf(netFixed);
    const netDecoded = codec.decode(netFixedOb.cycle_snapshot);
    const netSnapshot = { ...netDecoded, pricingSnapshot: { ...netDecoded.pricingSnapshot, pricingMode: 'net_fixed' as const } };
    netSnapshot.frozenFingerprint = codec.fingerprint(netSnapshot);
    const netEncoded = JSON.stringify(codec.encode(netSnapshot));
    await asReplica(async db => {
      await db.query('UPDATE public.subscription_renewal_operations SET cycle_snapshot=$2::jsonb WHERE id=$1', [netFixedOb.operation_id, netEncoded]);
      await db.query('UPDATE public.subscription_retry_obligations SET cycle_snapshot=$2::jsonb WHERE renewal_operation_id=$1', [netFixedOb.operation_id, netEncoded]);
    });
    expect((await owner.query('SELECT public.subscription_retry_decision($1,now()) AS d', [netFixedOb.id])).rows[0].d)
      .toMatchObject({ route: 'manual' });

    // 3. Non-retryable obligation (customer-routed failure_reason with due next_retry_at).
    const customerOb = await obligationOf(customerRouted);
    await owner.query("UPDATE public.subscription_retry_obligations SET failure_reason='payment_method_revoked' WHERE id=$1", [customerOb.id]);
    expect((await owner.query('SELECT public.subscription_retry_decision($1,now()) AS d', [customerOb.id])).rows[0].d)
      .toMatchObject({ route: 'customer' });

    // 4. Quarantined obligation (renewal_quarantined_until > now()).
    await owner.query("UPDATE public.subscription_retry_obligations SET renewal_quarantined_until=now()+interval '6 hours' WHERE subscription_id=$1", [quarantined]);

    // 5. Pre-1.18.0 decline without a saved providerAccount on the attempt.
    await owner.query(`UPDATE public.payment_provider_attempts a SET request_payload=a.request_payload-'providerAccount'
      FROM public.subscription_retry_obligations o WHERE o.settlement_intent_id=a.settlement_intent_id AND o.subscription_id=$1`, [noAccount]);

    // 6. Unchargeable saved payment method (revoked).
    await owner.query("UPDATE public.payment_method_refs SET active=false, status='revoked' WHERE subscription_id=$1", [noMethod]);

    // 7. Prepared & timed-out escalated retry obligation -> surfaced in paymentsWithoutResult, excluded from dueRenewals.
    const escalatedOb = await obligationOf(escalated);
    await asReplica(async db => {
      await db.query("UPDATE public.subscription_retry_obligations SET state='prepared', attempt_sequence=1, next_retry_at=NULL, updated_at=now()-interval '30 minutes' WHERE id=$1", [escalatedOb.id]);
    });
    const escalatedAt = (await owner.query(
      "SELECT public.subscription_retry_job_escalate_prepared($1, 1, now(), 'provider_pending') AS at", [escalatedOb.id],
    )).rows[0].at;
    expect(escalatedAt).toBeTruthy();
    expect((await owner.query('SELECT public.subscription_retry_decision($1,now()) AS d', [escalatedOb.id])).rows[0].d)
      .toMatchObject({ route: 'reconcile', reconcileReason: 'prepared_timeout_escalated', escalationReason: 'provider_pending' });

    // Place store under restore hold AFTER the pre-backup declines were recorded.
    await hold('restored', new Date().toISOString());

    const shown = await readHeldJobs(client, config, connect);
    if (!('release' in shown)) throw new Error('not held');

    // Only the eligible control should be reported, at its FROZEN amount (not the +1500 mutated live price).
    expect(shown.dueRenewals).toEqual([expect.objectContaining({
      subscription: eligible,
      retryOfDeclined: true,
      amountMinor: frozenAmount,
      currency: frozenCurrency,
    })]);
    expect(shown.dueRenewals[0]).not.toHaveProperty('cycleSnapshot');
    expect(shown.release).toMatchObject({
      renewalsChargedAtOnce: 1,
      totalMinor: { [frozenCurrency]: frozenAmount },
    });

    // Prepared escalated retry must be surfaced truthfully in paymentsWithoutResult and block release until checked.
    expect(shown.paymentsWithoutResult).toContainEqual(expect.objectContaining({
      subscription: escalated,
      reconcileReason: 'prepared_timeout_escalated',
      escalationReason: 'provider_pending',
      escalatedAt: expect.any(String),
      stopsRelease: true,
    }));
    expect(await release()).toMatchObject({ released: false, kind: 'refused', code: 'starter_jobs_release_payments_open' });

    // Record provider unreachable answer for the escalated row so authorized test release can proceed
    // while keeping the escalated obligation in prepared state (confirming the runner does not charge it either).
    await owner.query(`INSERT INTO public.payment_provider_reconciliation_runs
      (payment_intent_id, provider, local_status, provider_status, idempotency_key, payload, checked_at)
      VALUES ($1, 'card-form', 'failed', 'unreachable', $2, '{"source":"renewal_payment_settle"}'::jsonb, now()+interval '1 second')`,
    [escalatedOb.intent_id, `fixture-escalated:${escalatedOb.intent_id}`]);
    expect(await release()).toMatchObject({ released: true });

    // Run the actual retry runner and verify exact 1-for-1 match with readHeldJobs.
    const after = await runWithRetryable();
    expect(after.charged, JSON.stringify(after.result)).toHaveLength(1);
    const charged = after.charged[0]!;
    expect(charged.key).toContain(eligible);
    expect(charged.amountMinor).toBe(frozenAmount);
    expect(charged.currency).toBe(frozenCurrency);
    expect(shown.release.renewalsChargedAtOnce).toBe(after.charged.length);
    expect(shown.release.totalMinor).toEqual({ [charged.currency]: charged.amountMinor });
  }, 120_000);

  it('handles post-backup confirmations, null account modes, incomplete attempt histories, unconfirmed customer retries, consent drift, and sandbox retries', async () => {
    const buyProvider = async () => {
      const { orderRef, payment } = await shop.buy('subscription');
      expect(await shop.event(provider.settle(payment))).toBe(200);
      const id = await subscriptionOf(orderRef);
      created.push(id);
      return id;
    };
    const buySandbox = async () => {
      const { orderRef, token } = await sandboxHost.buy('subscription');
      expect(await sandboxHost.act('payment.simulate', { orderRef, token, outcome: 'captured' })).toMatchObject({ ok: true });
      const id = await subscriptionOf(orderRef);
      created.push(id);
      return id;
    };

    const asReplica = async (work: (db: PoolClient) => Promise<void>) => {
      const db = await owner.connect();
      try {
        await db.query('BEGIN');
        await db.query('SET LOCAL session_replication_role=replica');
        await work(db);
        await db.query('COMMIT');
      } catch (error) {
        await db.query('ROLLBACK').catch(() => {});
        throw error;
      } finally { db.release(); }
    };

    const obligationOf = async (subId: string) => (await owner.query(
      `SELECT o.id, s.client_id, o.cycle_id, o.case_id, o.order_id, o.retry_attempt,
              o.renewal_operation_id AS operation_id, o.settlement_intent_id AS intent_id,
              i.amount_minor::int AS amount_minor, i.currency_code AS currency,
              (SELECT a.id FROM public.payment_provider_attempts a WHERE a.settlement_intent_id=o.settlement_intent_id ORDER BY a.created_at DESC LIMIT 1) AS attempt_id
         FROM public.subscription_retry_obligations o
         JOIN public.subscriptions s ON s.id=o.subscription_id
         JOIN public.commerce_settlement_intents i ON i.id=o.settlement_intent_id
        WHERE o.subscription_id=$1`, [subId],
    )).rows[0] as {
      id: string; client_id: string; cycle_id: string; case_id: string; order_id: string; retry_attempt: number;
      operation_id: string; intent_id: string; amount_minor: number; currency: string; attempt_id: string | null;
    };

    const makeDueAt = async (subId: string, hoursAgo: number, receiptMinutesAgo?: number) => {
      const failedHoursAgo = hoursAgo + 24;
      await asReplica(async db => {
        await db.query(`UPDATE public.subscription_retry_obligations
           SET failed_at=now()-make_interval(hours=>$2), next_retry_at=now()-make_interval(hours=>$3)
         WHERE subscription_id=$1`, [subId, failedHoursAgo, hoursAgo]);
        await db.query(`UPDATE public.subscription_retry_receipts r
           SET result=jsonb_set(r.result, '{next_retry_at}', to_jsonb(to_char((now()-make_interval(hours=>$2)) AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')))
             ${receiptMinutesAgo === undefined ? '' : ', created_at=now()-make_interval(mins=>$3)'}
          FROM public.subscription_retry_obligations o
         WHERE r.obligation_id=o.id AND r.kind='failure' AND o.subscription_id=$1`,
        receiptMinutesAgo === undefined ? [subId, hoursAgo] : [subId, hoursAgo, receiptMinutesAgo]);
      });
    };

    const bindRecoveryAuthority = async (subId: string) => {
      const ob = await obligationOf(subId);
      const { rows: [method] } = await owner.query(
        'SELECT id, provider_method_ref FROM public.payment_method_refs WHERE id=public.subscription_active_method_id($1)', [subId],
      );
      await owner.query('UPDATE public.commerce_checkout_recovery_tokens SET revoked_at=now() WHERE order_id=$1 AND revoked_at IS NULL', [ob.order_id]);
      const { rows: [{ id: tokenId }] } = await owner.query(
        `INSERT INTO public.commerce_checkout_recovery_tokens (order_id, client_id, token_hash, expires_at)
         VALUES ($1, $2, $3, now()+interval '7 days') RETURNING id`,
        [ob.order_id, ob.client_id, randomBytes(32).toString('hex')],
      );
      const { rows: [{ id: authorityId }] } = await owner.query(
        `INSERT INTO public.payment_method_recovery_authorities
         (token_id, client_id, subscription_id, cycle_id, case_id, order_id, used_at, retry_attempt, method_id, method_ref, scheduled_at)
         VALUES ($1, $2, $3, $4, $5, $6, now(), $7, $8, $9, now()-interval '1 hour') RETURNING id`,
        [tokenId, ob.client_id, subId, ob.cycle_id, ob.case_id, ob.order_id, ob.retry_attempt, method.id, method.provider_method_ref],
      );
      await owner.query('UPDATE public.subscription_retry_obligations SET method_recovery_authority_id=$2 WHERE id=$1', [ob.id, authorityId]);
    };

    // Provider subjects
    const postBackupUnconfirmed = await buyProvider();
    const postBackupConfirmed = await buyProvider();
    const missingAccountMode = await buyProvider();
    const attemptCountShort = await buyProvider();
    const historyIncomplete = await buyProvider();
    const observedSuccess = await buyProvider();
    const missingAttemptRefs = await buyProvider();
    const unconfirmedConfirmed = await buyProvider();
    const mismatchedTerms = await buyProvider();
    const providerSubs = [
      postBackupUnconfirmed, postBackupConfirmed, missingAccountMode, attemptCountShort,
      historyIncomplete, observedSuccess, missingAttemptRefs, unconfirmedConfirmed, mismatchedTerms,
    ];

    await owner.query('UPDATE public.subscriptions SET next_cycle_at=now() WHERE id=ANY($1::uuid[])', [providerSubs]);
    const initialProvider = await runWithRetryable();
    expect(initialProvider.charged, JSON.stringify(initialProvider.result)).toHaveLength(providerSubs.length);
    for (const payment of initialProvider.charged) {
      expect(await shop.event(provider.settle(payment.id, 'failed'))).toBe(200);
    }

    // Sandbox subjects
    const sandboxEligible = await buySandbox();
    const sandboxUnhealthy = await buySandbox();
    await owner.query('UPDATE public.subscriptions SET next_cycle_at=now() WHERE id=ANY($1::uuid[])', [[sandboxEligible, sandboxUnhealthy]]);
    const sandboxDeclineConfig = structuredClone(config);
    sandboxDeclineConfig.renewal.sandbox = { initial: 'declined', retry: 'succeeded' };
    await runScheduledRenewal(address(name, 'starter_runtime'), sandboxDeclineConfig, { publicOrigin, capture: capture() });

    // Pre-backup declines have receipt created_at 10 minutes before hold.backupAt (which is 5 minutes ago).
    for (const subId of [missingAccountMode, attemptCountShort, historyIncomplete, observedSuccess, missingAttemptRefs, unconfirmedConfirmed, mismatchedTerms, sandboxEligible, sandboxUnhealthy]) {
      await makeDueAt(subId, 2, 10);
    }
    // Post-backup declines keep created_at = now() (> hold.backupAt).
    for (const subId of [postBackupUnconfirmed, postBackupConfirmed]) {
      await makeDueAt(subId, 2);
    }

    // (a) Post-backup confirmed soft retry: bind valid recovery authority while held.
    await bindRecoveryAuthority(postBackupConfirmed);
    const postBackupConfirmedOb = await obligationOf(postBackupConfirmed);
    expect((await owner.query('SELECT public.subscription_retry_decision($1,now()) AS d', [postBackupConfirmedOb.id])).rows[0].d)
      .toMatchObject({ route: 'retry' });

    // (b) Multi-attempt intent where one attempt has providerAccount.accountRef without mode (bool_and(TRUE, NULL) bug).
    const missingModeOb = await obligationOf(missingAccountMode);
    await owner.query(
      `INSERT INTO public.payment_provider_attempts
       (settlement_intent_id, payment_id, provider, idempotency_key, status, amount_minor, currency, provider_attempt_id, request_payload, response_payload)
       SELECT settlement_intent_id, payment_id, provider, idempotency_key||':null-mode', 'failed', amount_minor, currency, 'payment_null_mode',
              jsonb_build_object('providerAccount', jsonb_build_object('accountRef', 'account-one')), '{"status":"failed"}'::jsonb
         FROM public.payment_provider_attempts WHERE id=$1`,
      [missingModeOb.attempt_id],
    );
    expect((await owner.query('SELECT public.subscription_retry_decision($1,now()) AS d', [missingModeOb.id])).rows[0].d)
      .toMatchObject({ route: 'retry' });

    // (c1) Incomplete attempt history: count(*) <= attempt_sequence (1 attempt row, attempt_sequence = 1) while decision stays 'retry'.
    const shortOb = await obligationOf(attemptCountShort);
    await asReplica(async db => {
      const { rows: [att] } = await db.query('SELECT idempotency_key, request_payload->>\'paymentMethodRef\' AS method_ref FROM public.payment_provider_attempts WHERE id=$1', [shortOb.attempt_id]);
      const { rows: [fail0] } = await db.query("SELECT input, result FROM public.subscription_retry_receipts WHERE obligation_id=$1 AND kind='failure' AND attempt_sequence=0", [shortOb.id]);
      await db.query(
        `INSERT INTO public.subscription_retry_receipts (obligation_id, receipt_key, kind, attempt_sequence, input, result, created_at)
         VALUES ($1, $2, 'prepare', 1, $3::jsonb, '{}'::jsonb, now()-interval '10 minutes')`,
        [shortOb.id, `fixture-prep:${shortOb.id}`, JSON.stringify({ idempotencyKey: att.idempotency_key, paymentMethodRef: att.method_ref })],
      );
      await db.query(
        `INSERT INTO public.subscription_retry_receipts (obligation_id, receipt_key, kind, attempt_sequence, input, result, created_at)
         VALUES ($1, $2, 'failure', 1, $3::jsonb, $4::jsonb, now()-interval '10 minutes')`,
        [shortOb.id, `fixture-fail1:${shortOb.id}`, JSON.stringify(fail0.input), JSON.stringify(fail0.result)],
      );
      await db.query('UPDATE public.subscription_retry_obligations SET attempt_sequence=1, retry_attempt=2 WHERE id=$1', [shortOb.id]);
    });
    expect((await owner.query('SELECT public.subscription_retry_decision($1,now()) AS d', [shortOb.id])).rows[0].d)
      .toMatchObject({ route: 'retry' });

    // (c2) Incomplete attempt history: historyComplete = false (>8192 byte evidence row) while decision stays 'retry'.
    const incompleteOb = await obligationOf(historyIncomplete);
    await owner.query(
      `INSERT INTO public.payment_provider_attempt_evidence
       (settlement_intent_id, payment_attempt_id, provider, provider_event_id, event_type, event_fingerprint, signature_verified, processing_status, payload)
       VALUES ($1, $2, 'card-form', $3, 'payment.created', $4, false, 'ignored', jsonb_build_object('pad', repeat('x', 9000)))`,
      [incompleteOb.intent_id, incompleteOb.attempt_id, `evt_big_${incompleteOb.attempt_id}`, randomBytes(32).toString('hex')],
    );
    expect((await owner.query('SELECT public.subscription_retry_decision($1,now()) AS d', [incompleteOb.id])).rows[0].d)
      .toMatchObject({ route: 'retry' });
    expect((await owner.query('SELECT public.commerce_checkout_payment_guidance_snapshot($1,$2,NULL) AS h', [incompleteOb.order_id, incompleteOb.intent_id])).rows[0].h)
      .toMatchObject({ historyComplete: false });

    // (c3) Incomplete attempt history: observedSuccess = true on attempt evidence.
    const successOb = await obligationOf(observedSuccess);
    await owner.query(
      `INSERT INTO public.payment_provider_attempt_evidence
       (settlement_intent_id, payment_attempt_id, provider, provider_event_id, provider_payment_id, event_type, event_fingerprint, signature_verified, processing_status, payload)
       SELECT settlement_intent_id, id, provider, $2, provider_attempt_id, 'payment.succeeded', $3, true, 'processed', '{}'::jsonb
         FROM public.payment_provider_attempts WHERE id=$1`,
      [successOb.attempt_id, `evt_ok_${successOb.attempt_id}`, randomBytes(32).toString('hex')],
    );

    // (c4) Missing both providerAttemptId and customerRef on a non-unconfirmed attempt while decision stays 'retry'.
    const missingRefsOb = await obligationOf(missingAttemptRefs);
    await asReplica(async db => {
      await db.query("UPDATE public.payment_provider_attempts SET provider_attempt_id=NULL, request_payload=request_payload-'customerRef', response_payload='{}'::jsonb WHERE id=$1", [missingRefsOb.attempt_id]);
      await db.query(`UPDATE public.subscription_retry_receipts SET input=jsonb_set(input, '{reason}', '"provider_declined"')
        WHERE obligation_id=$1 AND kind='failure'`, [missingRefsOb.id]);
    });
    expect((await owner.query('SELECT public.subscription_retry_decision($1,now()) AS d', [missingRefsOb.id])).rows[0].d)
      .toMatchObject({ route: 'retry' });

    // (d) Customer-confirmed provider_payment_unconfirmed retry without providerAttemptId, customerRef, or providerAccount.
    const unconfirmedOb = await obligationOf(unconfirmedConfirmed);
    await asReplica(async db => {
      await db.query('DELETE FROM public.payment_provider_attempt_evidence WHERE payment_attempt_id=$1', [unconfirmedOb.attempt_id]);
      await db.query("UPDATE public.payment_provider_attempts SET provider_attempt_id=NULL, failure_class='indeterminate', request_payload=request_payload-'customerRef'-'providerAccount', response_payload='{}'::jsonb WHERE id=$1", [unconfirmedOb.attempt_id]);
      await db.query("UPDATE public.subscription_retry_obligations SET failure_class='indeterminate', failure_reason='provider_payment_unconfirmed' WHERE id=$1", [unconfirmedOb.id]);
      await db.query(`UPDATE public.subscription_retry_receipts
         SET input=jsonb_set(jsonb_set(input, '{reason}', '"provider_payment_unconfirmed"'), '{failureClass}', '"indeterminate"')
       WHERE obligation_id=$1 AND kind='failure'`, [unconfirmedOb.id]);
    });
    await bindRecoveryAuthority(unconfirmedConfirmed);
    expect((await owner.query('SELECT public.subscription_retry_decision($1,now()) AS d', [unconfirmedOb.id])).rows[0].d)
      .toMatchObject({ route: 'authorized' });

    // (e1) Mismatched subscription_renewal_terms.authorization_ref while decision stays 'retry'.
    const mismatchedOb = await obligationOf(mismatchedTerms);
    await owner.query("UPDATE public.subscription_renewal_terms SET authorization_ref='revoked-auth-ref' WHERE subscription_id=$1", [mismatchedTerms]);
    expect((await owner.query('SELECT public.subscription_retry_decision($1,now()) AS d', [mismatchedOb.id])).rows[0].d)
      .toMatchObject({ route: 'retry' });

    // (e2) Sandbox unhealthy branch: mismatched authorization_ref fails sandboxRetryMethod('op').
    await owner.query("UPDATE public.subscription_renewal_terms SET authorization_ref='sandbox:changed' WHERE subscription_id=$1", [sandboxUnhealthy]);

    // Hold store with backupAt 5 minutes ago: pre-backup receipts are < backupAt, post-backup receipts are > backupAt.
    const backupAt = new Date(Date.now() - 5 * 60_000).toISOString();
    await hold('restored', backupAt);
    const preBackupSubs = [missingAccountMode, attemptCountShort, historyIncomplete, observedSuccess, missingAttemptRefs, unconfirmedConfirmed, mismatchedTerms, sandboxEligible, sandboxUnhealthy];
    expect((await owner.query(
      `SELECT o.subscription_id FROM public.subscription_retry_receipts f
         JOIN public.subscription_retry_obligations o ON o.id=f.obligation_id
        WHERE o.subscription_id=ANY($1::uuid[]) AND f.kind='failure' AND f.created_at>$2::timestamptz`,
      [preBackupSubs, backupAt],
    )).rows).toEqual([]);

    const shown = await readHeldJobs(client, config, connect);
    if (!('release' in shown)) throw new Error('not held');

    const sandboxOb = await obligationOf(sandboxEligible);
    const expectedIds = [postBackupConfirmed, unconfirmedConfirmed, sandboxEligible].sort();
    expect(shown.dueRenewals.map(row => String(row.subscription)).sort()).toEqual(expectedIds);
    expect(shown.release).toMatchObject({
      renewalsChargedAtOnce: 3,
      totalMinor: { [postBackupConfirmedOb.currency]: postBackupConfirmedOb.amount_minor + unconfirmedOb.amount_minor + sandboxOb.amount_minor },
    });

    // Release inserts renewal-payment-held ONLY for post-backup declines; pre-backup route='retry' exclusions stay 'retry'.
    expect(await release()).toMatchObject({ released: true });
    const postBackupUnconfirmedOb = await obligationOf(postBackupUnconfirmed);
    expect((await owner.query('SELECT public.subscription_retry_decision($1,now()) AS d', [postBackupUnconfirmedOb.id])).rows[0].d)
      .toMatchObject({ route: 'customer' });
    expect((await owner.query('SELECT public.subscription_retry_decision($1,now()) AS d', [postBackupConfirmedOb.id])).rows[0].d)
      .toMatchObject({ route: 'authorized' });
    for (const ob of [missingModeOb, shortOb, incompleteOb, missingRefsOb, mismatchedOb]) {
      expect((await owner.query('SELECT public.subscription_retry_decision($1,now()) AS d', [ob.id])).rows[0].d)
        .toMatchObject({ route: 'retry' });
    }

    // Run actual renewal runner: charges ONLY postBackupConfirmed + unconfirmedConfirmed on provider rail,
    // and recovers ONLY sandboxEligible on sandbox rail (exact 1-for-1 match with readHeldJobs).
    const after = await runWithRetryable();
    expect(after.charged.map(payment => [postBackupConfirmed, unconfirmedConfirmed].find(id => payment.key.includes(id))).sort(), JSON.stringify(after.result))
      .toEqual([postBackupConfirmed, unconfirmedConfirmed].sort());
    expect((await owner.query(
      'SELECT subscription_id, state FROM public.subscription_retry_obligations WHERE subscription_id=ANY($1::uuid[]) ORDER BY subscription_id',
      [[sandboxEligible, sandboxUnhealthy]],
    )).rows).toEqual(expect.arrayContaining([
      { subscription_id: sandboxEligible, state: 'recovered' },
      { subscription_id: sandboxUnhealthy, state: 'waiting' },
    ]));
  }, 120_000);
});

describe('webhook recovery-hold fence', () => {
  afterEach(async () => {
    await owner.query("DELETE FROM public.commerce_settings WHERE key='starter_jobs_hold'; UPDATE public.platform_job_controls SET paused_until=NULL");
  });

  async function hostWithWebhooks() {
    const server: Server = createServer().listen(0, '127.0.0.1');
    await once(server, 'listening');
    const { port } = server.address() as { port: number }, base = `http://127.0.0.1:${port}`;
    const bindings = await composeNativeBindings(address(name, 'starter_runtime'), createOriginPolicy(config, port), config, keyring, publicationPassword,
      { captureDirectory: join(directory, 'mail'), paymentAdapter: adapter, paymentRailMode: 'test' as const });
    let customHits = 0;
    const mount = {
      storeOperations: [],
      providerWebhookRoutes: [{ path: '/api/webhooks/custom-provider', handle: async () => { customHits++; return { status: 200, body: { ok: true, handled: customHits } }; } }],
    };
    server.on('request', createApplication(bindings, config, port, undefined, mount).listeners('request')[0] as Parameters<Server['on']>[1]);
    return {
      base,
      customHits: () => customHits,
      async buyOneTime() {
        const details = { email: `fence-${randomUUID()}@example.test`, locale: config.market.defaultLocale, configuration: config.id,
          country: config.market.country, termsAccepted: true, termsRevision: config.legal.revision, firstName: 'Example', lastName: 'Buyer', phone: '000000000',
          line1: '1 Example Lane', city: 'Example City', postalCode: '00-001',
          cart: { schemaVersion: 1, configuration: config.id, mode: 'one_time', lines: [{ sku: config.offer.products[0]!.sku, quantity: Math.max(1, config.offer.minUnits) }] } };
        const act = async (operation: string, data: unknown) => await (await fetch(`${base}/api/actions/${operation}`, { method: 'POST', body: JSON.stringify(data),
          headers: { Origin: base, 'content-type': 'application/json', 'X-Starter-Request': '1', 'Idempotency-Key': randomUUID() } })).json() as { ok: boolean; value: Record<string, unknown> };
        const quote = await act('offer.validate', details);
        const order = await act('checkout.create', { ...details, quoteAcceptance: quote.value.quoteAcceptance, expectedTotal: quote.value.expectedTotal });
        if (!order.ok) throw new Error(JSON.stringify([quote, order]));
        return String((order.value.paymentHandoff as { clientSecret: string }).clientSecret).slice('secret_'.length);
      },
      postPayment: (event: { body: string; headers: Record<string, string> }) => fetch(`${base}/api/webhooks/card-form`, { method: 'POST', ...event }),
      postCustom: () => fetch(`${base}/api/webhooks/custom-provider`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }),
      async close() { server.closeAllConnections(); await new Promise(done => server.close(done)); await bindings.close(); },
    };
  }

  it('fences both paymentWebhook and providerWebhookRoutes with 503 Retry-After across restart and resumes on release', async () => {
    const firstHost = await hostWithWebhooks();
    let paymentId = '';
    try {
      paymentId = await firstHost.buyOneTime();
      await holdStoreJobs(client, config, { reason: 'transfer', backupAt: new Date().toISOString(), fenceWebhooks: true });
      const shown = await readHeldJobs(client, config, null);
      expect(shown).toMatchObject({ held: true, reason: 'transfer', fenceWebhooks: true, previousDatabases: 'No source for changes after the backup.' });
    } finally {
      await firstHost.close();
    }

    // Restart fresh host: transfer hold persists in PG16 and fences BOTH webhook routes.
    const restarted = await hostWithWebhooks();
    try {
      const paymentEvent = provider.settle(paymentId);
      const fencedPayment = await restarted.postPayment(paymentEvent);
      expect(fencedPayment.status).toBe(503);
      expect(fencedPayment.headers.get('retry-after')).toBe('60');
      expect(await fencedPayment.json()).toEqual({ ok: false, code });

      const fencedCustom = await restarted.postCustom();
      expect(fencedCustom.status).toBe(503);
      expect(fencedCustom.headers.get('retry-after')).toBe('60');
      expect(await fencedCustom.json()).toEqual({ ok: false, code });
      expect(restarted.customHits()).toBe(0);

      // Corrupting starter_jobs_hold fails closed on both webhook routes.
      const saved = (await record())!;
      await owner.query("UPDATE public.commerce_settings SET value_text='{not-json' WHERE key='starter_jobs_hold'");
      try {
        expect((await restarted.postPayment(paymentEvent)).status).toBe(503);
        expect((await restarted.postCustom()).status).toBe(503);
      } finally {
        await owner.query("UPDATE public.commerce_settings SET value_text=$1 WHERE key='starter_jobs_hold'", [saved]);
      }

      // Release hold and verify both webhook routes immediately resume 200 processing.
      expect(await releaseStoreJobs(client, config, await heldAt(), null)).toMatchObject({ released: true });
      expect((await restarted.postPayment(paymentEvent)).status).toBe(200);
      const resumedCustom = await restarted.postCustom();
      expect(resumedCustom.status).toBe(200);
      expect(await resumedCustom.json()).toEqual({ ok: true, handled: 1 });
    } finally {
      await restarted.close();
    }
  }, 90_000);
});
