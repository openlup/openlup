import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createPlatformPostgresMigrationRunner, qualifiedPostgresStartupOptions } from '@openlup/platform/migrations';
import type { PaymentAdapter } from '@openlup/platform/payments/contracts';
import { applyDemoSeed, demonstrationMarker, provisionDemonstrationPublicationPassword } from '../../examples/neutral-store/installation/install.ts';
import { readStarterCatalogueRules } from '../../examples/neutral-store/host/editor-catalogue.ts';
import { repairPaidActivation } from '../../examples/neutral-store/host/acquisition-predecessors.ts';
import { composeNativeBindings } from '../../examples/neutral-store/host/native-composition.ts';
import { createOriginPolicy } from '../../examples/neutral-store/host/origin-policy.ts';
import { createPrivateCapture } from '../../examples/neutral-store/host/private-capture.ts';
import { readQuoteAcceptanceKeyring } from '../../examples/neutral-store/host/quote-secret.ts';
import { runScheduledRenewal } from '../../examples/neutral-store/host/scheduled-renewal.ts';
import { createApplication } from '../../examples/neutral-store/host/server.ts';
import { configurations } from '../../examples/neutral-store/owned/store.config.ts';
import type { StoreConfig } from '../../examples/neutral-store/shared/config.ts';
import { createCardFormAdapter, createCardFormProvider } from '../helpers/recipeShapedPaymentAdapter.js';
import { closePostgres, dockerAvailable, postgresSetupTimeoutMs, postgresTeardownTimeoutMs, runPostgresContainer, waitForPostgresTcpReady,
  type PostgresContainer } from '../helpers/postgresContainer.js';

let container: PostgresContainer | undefined;
let owner: Pool, migration: Pool, runtime: Pool;
let runtimeUrl = '', directory = '', publicationPassword = '', keyring: Awaited<ReturnType<typeof readQuoteAcceptanceKeyring>>;
const config: StoreConfig = structuredClone(Object.values(configurations)[0]!);
config.renewal.enabled = true;
// Every buyer of this file has the same address.
config.purchase.attemptLimits.maxPerRequester = 500;

beforeAll(async () => {
  if (!await dockerAvailable()) throw new Error('Payment recipe proof requires Docker PostgreSQL');
  container = await runPostgresContainer({ name: `starter-payment-recipes-${process.pid}`, database: 'neutral_store', password: 'synthetic-conformance' });
  if (!await waitForPostgresTcpReady(container.connectionString)) throw new Error('Payment recipe PostgreSQL unavailable');
  owner = new Pool({ connectionString: container.connectionString });
  for (const role of ['starter_runtime', 'starter_restore']) await owner.query(`CREATE ROLE ${role} LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD 'synthetic-conformance'`);
  const installation = { generation: 'qualified-v2', roleMode: 'installer-managed', bootstrapLogin: 'postgres',
    migrationLogin: 'postgres', runtimeLogin: 'starter_runtime', restoreLogin: 'starter_restore' } as const;
  migration = new Pool({ connectionString: container.connectionString, options: qualifiedPostgresStartupOptions(installation) });
  await createPlatformPostgresMigrationRunner({ connectionString: container.connectionString }, { installation, poolFactory: () => migration }).apply();
  await owner.query(`COMMENT ON DATABASE neutral_store IS '${demonstrationMarker}'`);
  await applyDemoSeed(config, { connection: owner, installRole: 'postgres', runtimeRole: 'starter_runtime',
    catalogueRules: readStarterCatalogueRules(), close: async () => {} });
  directory = await mkdtemp(join(tmpdir(), 'starter-payment-recipes-'));
  const password = join(directory, 'publication');
  await provisionDemonstrationPublicationPassword(owner, password);
  publicationPassword = (await readFile(password, 'utf8')).trim();
  const key = join(directory, 'key.json');
  await writeFile(key, JSON.stringify({ current: randomBytes(32).toString('base64url') }), { mode: 0o600 });
  keyring = await readQuoteAcceptanceKeyring(key);
  const url = new URL(container.connectionString);
  url.username = 'starter_runtime';
  runtimeUrl = url.toString();
  runtime = new Pool({ connectionString: runtimeUrl });
}, postgresSetupTimeoutMs);
afterAll(async () => {
  if (directory) await rm(directory, { recursive: true, force: true });
  await closePostgres(container, [owner, migration, runtime].filter(Boolean));
}, postgresTeardownTimeoutMs);

interface Handoff { kind: string; clientSecret: string; attemptRef: string }
interface Value { abandoned?: boolean; orderRef: string; token: string; status: string; paymentHandoff: Handoff; quoteAcceptance: string; expectedTotal: unknown; renewalNotice?: object }
type Answer = { ok: boolean; code?: string; value: Value };

/** The real starter host over HTTP with one mounted adapter, or with the sandbox payment. */
async function host(paymentAdapter?: PaymentAdapter, store = config) {
  const server: Server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as { port: number };
  const bindings = await composeNativeBindings(runtimeUrl, createOriginPolicy(store, port), store, keyring, publicationPassword,
    { captureDirectory: join(directory, `mail-${port}`), ...(paymentAdapter ? { paymentAdapter, paymentRailMode: 'test' as const } : {}) });
  server.on('request', createApplication(bindings, store, port).listeners('request')[0] as Parameters<Server['on']>[1]);
  const base = `http://127.0.0.1:${port}`;
  const act = async (operation: string, data: unknown, key: string = randomUUID()): Promise<Answer> => (await fetch(`${base}/api/actions/${operation}`, {
    method: 'POST', body: JSON.stringify(data),
    headers: { Origin: base, 'content-type': 'application/json', 'X-Starter-Request': '1', 'Idempotency-Key': key } })).json() as Promise<Answer>;
  return {
    act,
    webhook: async (event: { body: string; headers: Record<string, string> }) =>
      (await fetch(`${base}/api/webhooks/${paymentAdapter!.capabilities.providerKind}`, { method: 'POST', ...event })).status,
    async close() { server.closeAllConnections(); await new Promise(done => server.close(done)); await bindings.close(); },
  };
}

function purchase(mode: 'one_time' | 'subscription', email = `buyer-${randomUUID()}@example.test`) {
  return { email, locale: config.market.defaultLocale, configuration: config.id, acquisitionCapability: 'subscription-acquisition.v1',
    country: config.market.country, termsAccepted: true, termsRevision: config.legal.revision, firstName: 'Example', lastName: 'Buyer',
    phone: '000000000', line1: '1 Example Lane', city: 'Example City', postalCode: '00-001',
    cart: { schemaVersion: 1, configuration: config.id, mode, ...(mode === 'subscription' ? { cadenceDays: config.offer.defaultCadenceDays } : {}),
      lines: [{ sku: config.offer.products[0]!.sku, quantity: Math.max(1, config.offer.minUnits) }] } };
}
async function buy(store: Awaited<ReturnType<typeof host>>, mode: 'one_time' | 'subscription', email?: string, cart?: object, key?: string) {
  const details = { ...purchase(mode, email), ...(cart ? { cart } : {}) };
  const quote = await store.act('offer.validate', details);
  expect(quote, JSON.stringify(quote)).toMatchObject({ ok: true });
  return store.act('checkout.create', { ...details, ...quote.value.renewalNotice, quoteAcceptance: quote.value.quoteAcceptance, expectedTotal: quote.value.expectedTotal }, key);
}
const facts = async (orderRef: string) => (await owner.query(`SELECT o.status,
    (SELECT json_agg(a.status) FROM public.payment_provider_attempts a JOIN public.commerce_settlement_intents i ON i.id=a.settlement_intent_id WHERE i.order_id=o.id) AS attempts,
    (SELECT json_agg(DISTINCT r.status) FROM public.fulfillment_inventory_reservations r WHERE r.purchase_order_id=o.id) AS holds,
    (SELECT json_agg(s.status) FROM public.subscription_activations v JOIN public.subscriptions s ON s.id=v.subscription_id WHERE v.order_id=o.id) AS subscriptions
  FROM public.commerce_orders o WHERE o.id=$1`, [orderRef])).rows[0];
/** The start reads the database's clock, which can differ from this process's clock by some milliseconds. */
const databaseNow = async () => (await owner.query('SELECT clock_timestamp() AS now')).rows[0].now.getTime() as number;
/** New connections use a zone whose clocks go forward and back about this many days from now. */
async function clockChange(forward: number, back: number) {
  const { rows: [{ name }] } = await owner.query('SELECT current_database() AS name');
  const rule = (at: Date) => `M${at.getUTCMonth() + 1}.${Math.min(4, Math.ceil(at.getUTCDate() / 7))}.${at.getUTCDay()}`;
  const [starts, ends] = [forward, back].map(days => rule(new Date(Date.now() + days * day)));
  await owner.query(`ALTER DATABASE "${name}" SET timezone TO 'AAA0BBB-1,${starts},${ends}'`);
  return () => owner.query(`ALTER DATABASE "${name}" RESET timezone`);
}
const paymentOf = (handoff: Handoff) => handoff.clientSecret.slice('secret_'.length);

describe('a payment recipe with a card form', () => {
  it('sells a first subscription to a guest and renews it once', async () => {
    const provider = createCardFormProvider(), seen: Record<string, unknown>[] = [];
    const adapter = createCardFormAdapter(provider, { currency: config.market.currency, seen });
    const store = await host(adapter);
    try {
      const created = await buy(store, 'subscription');
      expect(created, JSON.stringify(created)).toMatchObject({ ok: true, value: { status: 'pending_payment', paymentHandoff: { kind: 'client-confirmed' } } });
      const { orderRef, token, paymentHandoff } = created.value, id = paymentOf(paymentHandoff);
      expect(seen).toEqual([{ purpose: 'initial', family: 'card', attemptId: paymentHandoff.attemptRef }]);
      const paid = provider.settle(id);
      expect([await store.webhook(paid), await store.webhook(paid)]).toEqual([200, 200]);
      expect(await facts(orderRef)).toMatchObject({ status: 'paid', attempts: ['succeeded'], subscriptions: ['active'] });
      expect((await store.act('checkout.read', { orderRef, token })).value).toMatchObject({ status: 'paid' });

      const { rows: [subscription] } = await owner.query(`SELECT s.id, s.next_cycle_at FROM public.subscriptions s
        JOIN public.subscription_activations v ON v.subscription_id=s.id WHERE v.order_id=$1`, [orderRef]);
      const run = () => runScheduledRenewal(runtimeUrl, config, { paymentAdapter: adapter, paymentRailMode: 'test', diagnostics: true,
        now: () => new Date(subscription.next_cycle_at.getTime() + 1000).toISOString(), capture: createPrivateCapture(join(directory, 'renewal')) });
      await run();
      const charge = [...provider.payments.values()].filter(payment => payment.id !== id);
      expect(charge).toHaveLength(1);
      expect(charge[0]!.customer).toBe(provider.payments.get(id)!.customer);
      expect(await store.webhook(provider.settle(charge[0]!.id))).toBe(200);
      await run();
      expect(provider.payments.size).toBe(2);
      const { rows: [after] } = await owner.query('SELECT status, next_cycle_at FROM public.subscriptions WHERE id=$1', [subscription.id]);
      expect(after.status).toBe('active');
      expect(after.next_cycle_at.getTime() - subscription.next_cycle_at.getTime()).toBe(config.offer.defaultCadenceDays! * 86_400_000);
    } finally { await store.close(); }
  }, 120_000);

  it('sells once, without a subscription', async () => {
    const provider = createCardFormProvider(), store = await host(createCardFormAdapter(provider, { currency: config.market.currency }));
    try {
      const { value } = await buy(store, 'one_time');
      expect(await store.webhook(provider.settle(paymentOf(value.paymentHandoff)))).toBe(200);
      expect(await facts(value.orderRef)).toMatchObject({ status: 'paid', attempts: ['succeeded'], subscriptions: null });
      expect(provider.calls.filter(call => call.op === 'customer')).toEqual([]);
    } finally { await store.close(); }
  }, 60_000);

  it('takes no saved card without the intent that names its owner, and starts the subscription when the event repeats with it', async () => {
    let named = false;
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const provider = createCardFormProvider(), adapter = createCardFormAdapter(provider, { currency: config.market.currency });
    const store = await host({ ...adapter, verifyPort: { ...adapter.verifyPort, verifyAndNormalize: async input => {
      const evidence = await adapter.verifyPort.verifyAndNormalize(input);
      return evidence.kind === 'money' && !named ? { ...evidence, intentRef: null } : evidence;
    } } });
    try {
      const { value } = await buy(store, 'subscription');
      const saved = async () => (await owner.query(`SELECT (SELECT count(*)::int FROM public.payment_provider_attempt_evidence) AS evidence,
        (SELECT count(*)::int FROM public.payment_method_refs) AS methods`)).rows[0];
      const before = await saved(), paid = provider.settle(paymentOf(value.paymentHandoff));
      expect(await store.webhook(paid)).toBe(503);
      expect(log.mock.calls.map(line => line.join(' '))).toContainEqual(expect.stringContaining('"reason":"starter_payment_intent_missing"'));
      expect(await facts(value.orderRef)).toMatchObject({ status: 'pending_payment', subscriptions: null });
      expect(await saved()).toEqual(before);
      named = true;
      expect(await store.webhook(paid)).toBe(200);
      expect(await facts(value.orderRef)).toMatchObject({ status: 'paid', attempts: ['succeeded'], subscriptions: ['active'] });
    } finally { log.mockRestore(); await store.close(); }
  }, 60_000);
});

/** Prepares a state that the store's own guards would refuse. */
async function asOwner(sql: string, values: unknown[] = []) {
  const db = await owner.connect();
  try { await db.query('SET session_replication_role = replica'); return await db.query(sql, values); } finally { db.release(true); }
}
const day = 86_400_000;
const dates = async (orderRef: string) => (await owner.query<{ id: string; cadence_days: number; next_cycle_at: Date }>(`SELECT s.id, s.cadence_days, s.next_cycle_at
  FROM public.subscriptions s WHERE s.status='active' AND s.id IN (SELECT subscription_id FROM public.subscription_activations WHERE order_id=$1
    UNION SELECT subscription_id FROM public.subscription_purchase_group_links($1,NULL)) ORDER BY s.cadence_days`, [orderRef])).rows;
/** The payment is accepted, but its subscription cannot start because one of its records cannot be saved: by default the buyer's agreement. */
async function interrupted<T>(work: () => Promise<T>, table = 'subscription_terms_acceptances'): Promise<T> {
  await owner.query(`ALTER TABLE public.${table} ADD CONSTRAINT fixture_start_fault CHECK (false) NOT VALID`);
  try { return await work(); }
  finally { await owner.query(`ALTER TABLE public.${table} DROP CONSTRAINT fixture_start_fault`); }
}

describe('a paid subscription that starts late', () => {
  const cadence = config.offer.defaultCadenceDays!;
  it('counts the first renewal from the start when the signed result arrives after the renewal date', async () => {
    const provider = createCardFormProvider(), adapter = createCardFormAdapter(provider, { currency: config.market.currency });
    const store = await host(adapter);
    try {
      const { value } = await buy(store, 'subscription');
      const event = provider.settle(paymentOf(value.paymentHandoff), 'paid', new Date(Date.now() - (cadence + 5) * day));
      const before = await databaseNow();
      expect(await store.webhook(event)).toBe(200);
      const [started] = await dates(value.orderRef);
      expect(started!.next_cycle_at.getTime()).toBeGreaterThanOrEqual(before + cadence * day);
      expect(started!.next_cycle_at.getTime()).toBeLessThanOrEqual(await databaseNow() + cadence * day);
      await runScheduledRenewal(runtimeUrl, config, { paymentAdapter: adapter, paymentRailMode: 'test', capture: createPrivateCapture(join(directory, 'late')) });
      expect(provider.payments.size).toBe(1);

      // The same event for a running subscription must not skip the renewal that is due now.
      await owner.query("UPDATE public.subscriptions SET next_cycle_at=now()-interval '1 minute' WHERE id=$1", [started!.id]);
      const [due] = await dates(value.orderRef);
      expect(await store.webhook(event)).toBe(200);
      expect(await dates(value.orderRef)).toEqual([due]);
    } finally { await store.close(); }
  }, 60_000);

  it('keeps the date that counts from the payment while that date is ahead', async () => {
    const provider = createCardFormProvider(), store = await host(createCardFormAdapter(provider, { currency: config.market.currency }));
    try {
      const { value } = await buy(store, 'subscription');
      const paidAt = new Date(Date.now() - cadence * day + 7_200_000);
      expect(await store.webhook(provider.settle(paymentOf(value.paymentHandoff), 'paid', paidAt))).toBe(200);
      expect((await dates(value.orderRef)).map(row => row.next_cycle_at.getTime())).toEqual([paidAt.getTime() + cadence * day]);
    } finally { await store.close(); }
  }, 60_000);

  it('counts from the try that completes the start, not from an earlier one that failed', async () => {
    const provider = createCardFormProvider(), store = await host(createCardFormAdapter(provider, { currency: config.market.currency }));
    const line = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const { value } = await buy(store, 'subscription');
      const event = provider.settle(paymentOf(value.paymentHandoff), 'paid', new Date(Date.now() - (cadence + 5) * day));
      expect(await interrupted(() => store.webhook(event), 'subscription_renewal_terms')).toBe(503);
      // A day passes before the provider repeats the event.
      const [failed] = await dates(value.orderRef);
      await owner.query("UPDATE public.subscriptions SET next_cycle_at=next_cycle_at-interval '1 day' WHERE id=$1", [failed!.id]);
      const before = await databaseNow();
      expect(await store.webhook(event)).toBe(200);
      const [started] = await dates(value.orderRef);
      expect(started!.next_cycle_at.getTime()).toBeGreaterThanOrEqual(before + cadence * day);
    } finally { line.mockRestore(); await store.close(); }
  }, 60_000);

  it('counts from the start when the renewal date is less than an hour ahead, because it could pass during the start', async () => {
    const provider = createCardFormProvider(), store = await host(createCardFormAdapter(provider, { currency: config.market.currency }));
    try {
      const { value } = await buy(store, 'subscription'), before = await databaseNow();
      expect(await store.webhook(provider.settle(paymentOf(value.paymentHandoff), 'paid', new Date(before - cadence * day + 1_800_000)))).toBe(200);
      const [started] = await dates(value.orderRef);
      expect(started!.next_cycle_at.getTime()).toBeGreaterThanOrEqual(before + cadence * day);
    } finally { await store.close(); }
  }, 60_000);

  it.each(['subscription_terms_acceptances', 'subscription_renewal_terms'])('counts from the start when a lock on %s outlasts the last moment to keep the date', async table => {
    const provider = createCardFormProvider(), store = await host(createCardFormAdapter(provider, { currency: config.market.currency }));
    const locker = await owner.connect();
    try {
      const { value } = await buy(store, 'subscription');
      const limit = await databaseNow() + 2500, event = provider.settle(paymentOf(value.paymentHandoff), 'paid', new Date(limit + 3_600_000 - cadence * day));
      await locker.query('BEGIN');
      await locker.query(`LOCK TABLE public.${table} IN SHARE MODE`);
      const delivered = store.webhook(event);
      await vi.waitFor(async () => expect((await locker.query('SELECT 1 FROM pg_locks WHERE NOT granted AND relation=$1::regclass', [`public.${table}`])).rowCount).toBe(1), { timeout: 2000 });
      expect(await databaseNow()).toBeLessThan(limit);
      const wait = limit + 300 - await databaseNow();
      await new Promise(done => setTimeout(done, wait));
      expect(await databaseNow()).toBeGreaterThan(limit);
      const before = await databaseNow();
      await locker.query('COMMIT');
      expect(await delivered).toBe(200);
      const [started] = await dates(value.orderRef);
      expect(started!.next_cycle_at.getTime()).toBeGreaterThanOrEqual(before + cadence * day);
    } finally { locker.release(true); await store.close(); }
  }, 60_000);

  it('compares calendar days, as the first date was counted, also over a clock change', async () => {
    const provider = createCardFormProvider(), store = await host(createCardFormAdapter(provider, { currency: config.market.currency }));
    const line = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const { value } = await buy(store, 'subscription');
      const paidAt = new Date(Date.now() - cadence * day + 1_800_000), event = provider.settle(paymentOf(value.paymentHandoff), 'paid', paidAt);
      // A zone whose clocks go back between the payment and now: the first date is an hour later than the same number of 24-hour days.
      const reset = await clockChange(-90, -10);
      const shifted = await host(createCardFormAdapter(provider, { currency: config.market.currency }));
      try {
        expect(await shifted.webhook(event)).toBe(200);
        expect((await dates(value.orderRef)).map(row => row.next_cycle_at.getTime())).toEqual([paidAt.getTime() + cadence * day + 3_600_000]);
      } finally { await shifted.close(); await reset(); }
    } finally { line.mockRestore(); await store.close(); }
  }, 60_000);

  it('counts from the repair when an interrupted start is completed after the renewal date', async () => {
    const store = await host();
    try {
      const { value } = await buy(store, 'subscription');
      await interrupted(() => store.act('payment.simulate', { orderRef: value.orderRef, token: value.token, outcome: 'captured' }));
      const [created] = await dates(value.orderRef);
      await owner.query("UPDATE public.subscriptions SET next_cycle_at=now()-interval '2 days' WHERE id=$1", [created!.id]);
      const before = await databaseNow();
      expect(await repairPaidActivation(runtime, config, value.orderRef)).toEqual({ renewalAttachment: 'complete', subscriptionId: created!.id });
      const [started, ...others] = await dates(value.orderRef);
      expect(others).toEqual([]);
      expect(started!.next_cycle_at.getTime()).toBeGreaterThanOrEqual(before + cadence * day);
    } finally { await store.close(); }
  }, 60_000);

  it('counts calendar days from a late start, also when the clocks change during the new interval', async () => {
    const store = await host();
    let reset: (() => Promise<unknown>) | undefined, pool: Pool | undefined;
    try {
      const { value } = await buy(store, 'subscription');
      await interrupted(() => store.act('payment.simulate', { orderRef: value.orderRef, token: value.token, outcome: 'captured' }));
      const [created] = await dates(value.orderRef);
      await owner.query("UPDATE public.subscriptions SET next_cycle_at=now()-interval '2 days' WHERE id=$1", [created!.id]);
      // The clocks go forward during the interval, so the same time of day comes an hour earlier than after full days of 24 hours.
      reset = await clockChange(14, 200);
      pool = new Pool({ connectionString: runtimeUrl, max: 2 });
      const before = await databaseNow();
      expect(await repairPaidActivation(pool, config, value.orderRef)).toMatchObject({ renewalAttachment: 'complete' });
      const after = await databaseNow(), next = (await dates(value.orderRef))[0]!.next_cycle_at.getTime() - cadence * day + 3_600_000;
      expect(next).toBeGreaterThanOrEqual(before);
      expect(next).toBeLessThanOrEqual(after);
    } finally { await reset?.(); await pool?.end(); await store.close(); }
  }, 60_000);

  it('counts from the repair also when the buyer paused the subscription before it, and resuming keeps that date', async () => {
    const store = await host();
    try {
      const { value } = await buy(store, 'subscription');
      await interrupted(() => store.act('payment.simulate', { orderRef: value.orderRef, token: value.token, outcome: 'captured' }), 'subscription_renewal_terms');
      const [created] = await dates(value.orderRef);
      await owner.query("UPDATE public.subscriptions SET next_cycle_at=now()+interval '5 minutes' WHERE id=$1", [created!.id]);
      const change = async (action: string, payload: object) => owner.query(
        'SELECT public.subscription_apply_lifecycle_action(client_id,$1,id,$2,$3::jsonb,now()) FROM public.subscriptions WHERE id=$4',
        [`fixture-${action}-${created!.id}`, action, JSON.stringify(payload), created!.id]);
      await change('pause', { pausePreset: 'indefinite' });
      const before = await databaseNow();
      expect(await repairPaidActivation(runtime, config, value.orderRef)).toMatchObject({ renewalAttachment: 'complete' });
      await change('resume', {});
      const [started] = await dates(value.orderRef);
      expect(started!.next_cycle_at.getTime()).toBeGreaterThanOrEqual(before + cadence * day);
    } finally { await store.close(); }
  }, 60_000);

  /** A pool whose start can be held just before the commit that saves its renewal terms. */
  function startPool(beforeCommit: (limit: string) => Promise<void>) {
    const pool = new Pool({ connectionString: runtimeUrl, max: 2 });
    pool.on('connect', client => {
      const query = client.query.bind(client) as (...args: unknown[]) => Promise<{ rows: { value: string }[] }>;
      let terms = false;
      Object.assign(client, { query: async (...args: unknown[]) => {
        if (args[0] === 'BEGIN') terms = false;
        if (String(args[0]).includes('subscription_complete_renewal_attachment')) terms = true;
        if (args[0] === 'COMMIT' && terms) {
          await beforeCommit((await query("SELECT current_setting('idle_in_transaction_session_timeout') AS value")).rows[0]!.value);
        }
        return query(...args);
      } });
    });
    return pool;
  }

  it('gives a start a minute to commit after its date was checked', async () => {
    const store = await host(), limits = new Set<string>(), pool = startPool(async limit => { limits.add(limit); });
    try {
      const { value } = await buy(store, 'subscription');
      await interrupted(() => store.act('payment.simulate', { orderRef: value.orderRef, token: value.token, outcome: 'captured' }));
      expect(await repairPaidActivation(pool, config, value.orderRef)).toMatchObject({ renewalAttachment: 'complete' });
      expect([...limits]).toEqual(['1min']);
      expect((await pool.query("SELECT current_setting('idle_in_transaction_session_timeout') AS value")).rows).toEqual([{ value: '0' }]);
    } finally { await pool.end(); await store.close(); }
  }, 60_000);

  it('keeps the process running when the database ends a stalled start, and the next try completes it', async () => {
    const store = await host(), limits: string[] = [];
    let pool: Pool | undefined;
    try {
      const { value } = await buy(store, 'subscription');
      await interrupted(() => store.act('payment.simulate', { orderRef: value.orderRef, token: value.token, outcome: 'captured' }), 'subscription_renewal_terms');
      const [created] = await dates(value.orderRef);
      await owner.query("UPDATE public.subscriptions SET next_cycle_at=now()-interval '2 days' WHERE id=$1", [created!.id]);
      const [old] = await dates(value.orderRef);
      // The installation's own, shorter limit applies. The process stays idle past it, so the database closes the connection.
      await owner.query("ALTER ROLE starter_runtime SET idle_in_transaction_session_timeout = '1s'");
      pool = startPool(async limit => {
        limits.push(limit);
        if (limits.length === 1) await new Promise(done => setTimeout(done, 2500));
      });
      expect(await repairPaidActivation(pool, config, value.orderRef)).toMatchObject({ renewalAttachment: 'pending' });
      expect(limits).toEqual(['1s']);
      expect(await dates(value.orderRef)).toEqual([old]);
      const before = await databaseNow();
      expect(await repairPaidActivation(pool, config, value.orderRef)).toMatchObject({ renewalAttachment: 'complete' });
      const [started] = await dates(value.orderRef);
      expect(started!.next_cycle_at.getTime()).toBeGreaterThanOrEqual(before + cadence * day);
    } finally {
      await owner.query('ALTER ROLE starter_runtime RESET idle_in_transaction_session_timeout');
      await pool?.end(); await store.close();
    }
  }, 60_000);

  it('moves the date once when two tries of a start begin in the same microsecond', async () => {
    const store = await host(), pool = new Pool({ connectionString: runtimeUrl, max: 2 });
    try {
      const { value } = await buy(store, 'subscription');
      await interrupted(() => store.act('payment.simulate', { orderRef: value.orderRef, token: value.token, outcome: 'captured' }), 'subscription_renewal_terms');
      let set: Date | undefined;
      pool.on('connect', client => {
        const query = client.query.bind(client) as (...args: unknown[]) => Promise<{ rows: { at: string }[] }>;
        Object.assign(client, { query: async (...args: unknown[]) => {
          if (!set && String(args[0]).includes('subscription_complete_renewal_attachment')) {
            // This try has begun. The other one completes the start now, and its terms get this try's start time.
            const at = (await query('SELECT now()::text AS at')).rows[0]!.at;
            expect(await repairPaidActivation(runtime, config, value.orderRef)).toMatchObject({ renewalAttachment: 'complete' });
            const { id } = (await dates(value.orderRef))[0]!;
            expect((await asOwner('UPDATE public.subscription_renewal_terms SET created_at=$2 WHERE subscription_id=$1', [id, at])).rowCount).toBe(1);
            await owner.query("UPDATE public.subscriptions SET next_cycle_at=now()+interval '59 minutes' WHERE id=$1", [id]);
            set = (await dates(value.orderRef))[0]!.next_cycle_at;
          }
          return query(...args);
        } });
      });
      expect(await repairPaidActivation(pool, config, value.orderRef)).toMatchObject({ renewalAttachment: 'complete' });
      expect(set).toBeInstanceOf(Date);
      expect((await dates(value.orderRef)).map(row => row.next_cycle_at)).toEqual([set]);
    } finally { await pool.end(); await store.close(); }
  }, 60_000);

  it('moves only the groups whose own date has passed, and never one that runs already', async () => {
    const grouped = structuredClone(config);
    Object.assign(grouped.offer, { purchaseSelectionVersion: 2, independentRenewals: true });
    // Groups cannot carry the demonstration's first-order promotion.
    grouped.quote.acquisition.enabled = false;
    await asOwner('DELETE FROM public.commerce_promotion_definitions');
    await owner.query("SELECT public.subscription_delivery_alignment_set_mode('auto_align')");
    const store = await host(undefined, grouped);
    let reset: (() => Promise<unknown>) | undefined, pool: Pool | undefined;
    try {
      const [short, long] = [28, 56], quantity = Math.max(1, config.offer.minUnits);
      const { value } = await buy(store, 'subscription', undefined, { schemaVersion: 2, configuration: config.id,
        subscription: { offerVersion: 'classic', cadenceDays: short, groups: [{ cadenceDays: short, lineKeys: ['short'] }, { cadenceDays: long, lineKeys: ['long'] }] },
        lines: ['short', 'long'].map((lineKey, index) => ({ sku: config.offer.products[index]!.sku, quantity, lineKey, mode: 'subscription' })) });
      await interrupted(() => store.act('payment.simulate', { orderRef: value.orderRef, token: value.token, outcome: 'captured' }));
      expect(await dates(value.orderRef)).toEqual([]);
      const paidAt: Date = (await asOwner("UPDATE public.commerce_settlement_intents SET settled_at=now()-interval '30 days' WHERE order_id=$1 RETURNING settled_at",
        [value.orderRef])).rows[0].settled_at;
      // Groups count days of 24 hours. The clocks go forward during the new interval, so a calendar day would be an hour short.
      reset = await clockChange(14, 200);
      pool = new Pool({ connectionString: runtimeUrl, max: 2 });
      const before = await databaseNow();
      expect(await repairPaidActivation(pool, grouped, value.orderRef)).toMatchObject({ renewalAttachment: 'complete' });
      const started = await dates(value.orderRef);
      expect(started.map(row => row.cadence_days)).toEqual([short, long]);
      expect(started[0]!.next_cycle_at.getTime()).toBeGreaterThanOrEqual(before + short * day);
      expect(started[1]!.next_cycle_at.getTime()).toBe(paidAt.getTime() + long * day);

      await owner.query("UPDATE public.subscriptions SET next_cycle_at=now()-interval '1 minute' WHERE id=$1", [started[0]!.id]);
      const running = await dates(value.orderRef);
      expect(await repairPaidActivation(runtime, grouped, value.orderRef)).toMatchObject({ renewalAttachment: 'complete' });
      expect(await dates(value.orderRef)).toEqual(running);
    } finally { await reset?.(); await pool?.end(); await store.close(); }
  }, 60_000);
});
