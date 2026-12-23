import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { PassThrough } from 'node:stream';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { env } from 'node:process';
import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPlatformPostgresMigrationRunner, qualifiedPostgresStartupOptions } from '@openlup/platform/migrations';
import { createPostgresFulfillmentStockSyncPort } from '@openlup/platform/fulfillment';
import { createPostgresOutboxStore } from '@openlup/outbox/postgres';
import { admitInstallation, applyDemoSeed, bootstrapDemonstration, demonstrationMarker } from '../../examples/neutral-store/installation/install.ts';
import { dispatchAction, type ApplicationBindings } from '../../examples/neutral-store/host/bindings.ts';
import { catalogueWatchdogPrincipalId, startCatalogueReadinessJobs } from '../../examples/neutral-store/host/catalogue-readiness-jobs.ts';
import { admitStoreJobs, orderOwner, otherInstalledStore, otherStores, otherStoreSubscriptions, ownOrderMail } from '../../examples/neutral-store/host/job-admission.ts';
import { composeNativeBindings } from '../../examples/neutral-store/host/native-composition.ts';
import { runCheckoutRecovery } from '../../examples/neutral-store/host/paid-mail.ts';
import type { createPrivateCapture } from '../../examples/neutral-store/host/private-capture.ts';
import { runScheduledCare, runScheduledRenewal } from '../../examples/neutral-store/host/scheduled-renewal.ts';
import { postPendingSales } from '../../examples/neutral-store/host/tax-transactions.ts';
import { runWorker, storeWorkerJobs } from '../../examples/neutral-store/host/worker.ts';
import { installationFinding } from '../../examples/neutral-store/installation/refusals.ts';
import { createOriginPolicy } from '../../examples/neutral-store/host/origin-policy.ts';
import { configurations } from '../../examples/neutral-store/owned/store.config.ts';
import type { StoreConfig } from '../../examples/neutral-store/shared/config.ts';
import { closePostgres, postgresTeardownTimeoutMs, runPostgresContainer, waitForPostgresTcpReady,
  type PostgresContainer } from '../helpers/postgresContainer.js';

// The installer reaches its database through a fixed local socket. Send that to the container, and stop it at the migrations.
const socket = vi.hoisted(() => ({ url: '', stop: false, migrated: null as null | (() => Promise<unknown>) }));
vi.mock('pg', async original => {
  const pg = await original<typeof import('pg')>();
  class Client extends pg.default.Client {
    constructor(input?: import('pg').ClientConfig) {
      super(typeof input === 'object' && input.host === '/var/run/postgresql' ? { connectionString: Object.assign(new URL(socket.url), { pathname: '/' + input.database }).href } : input);
    }
  }
  return { ...pg, Client, default: { ...pg.default, Client } };
});
vi.mock('@openlup/platform/migrations', async original => {
  const real = await original<typeof import('@openlup/platform/migrations')>();
  return { ...real, createPlatformPostgresMigrationRunner: (...input: Parameters<typeof real.createPlatformPostgresMigrationRunner>) => socket.stop
    ? { apply: async () => { if (!socket.migrated) throw new Error('reached_the_migrations'); await socket.migrated(); return { applied: [] }; },
      status: async () => ({ pending: [], applied: [] }) } as never : real.createPlatformPostgresMigrationRunner(...input) };
});

type Id = 'supplements' | 'coffee';
/** An event of an unknown type holds back the later ones of its order, so name those that an order has. */
const knownEventTypes = ['commerce.order_draft.created', 'commerce.order.paid', 'commerce.settlement.settled', 'commerce.order.paid.email'];
type Sale = { orderRef: string; subscriptionId: string };
const publicOrigin = 'http://127.0.0.1:4871', refusedCode = 'starter_other_store_active';
const own = Object.fromEntries((['supplements', 'coffee'] as const).map(id => {
  const config = structuredClone(configurations[id]!);
  config.renewal.enabled = true; config.renewal.sandbox.initial = 'succeeded';
  return [id, config];
})) as Record<Id, StoreConfig>;

// Both shipped demos accept the database of the other one. The second one was installed after the first one had sold.
describe.each([['supplements', 'coffee'], ['coffee', 'supplements']] as const)('%s sold here, then %s was installed', (seller, other) => {
  let container: PostgresContainer, owner: Pool, migration: Pool, runtime: Pool, runtimeUrl: string;
  const bindings = {} as Record<Id, ApplicationBindings>;
  const mail = new Map<string, Record<string, unknown>>();
  const capture = { async writeOnce(key: string, record: never) { if (!mail.has(key)) mail.set(key, structuredClone(record)); },
    async read(key: string) { return mail.get(key) ?? null; } } as ReturnType<typeof createPrivateCapture>;
  let firstUp: object[], secondUp: Record<'other' | 'seller', object>, orders: Sale[], active: Sale, unattached: Sale, unpaid: Sale;

  async function install(id: Id) {
    await applyDemoSeed(own[id], { connection: owner, installRole: 'postgres', runtimeRole: 'starter_runtime',
      stock: createPostgresFulfillmentStockSyncPort(runtime, { sourceKey: `starter-demo:${id}`, readLocalInventoryStock: async () => [] }), close: async () => {} });
    bindings[id] = await composeNativeBindings(runtimeUrl, createOriginPolicy(own[id], 4319), own[id], { current: 'k'.repeat(48) });
  }
  async function buy(id: Id, outcome: string | null = 'captured', mode = 'subscription') {
    const config = own[id];
    const context = () => ({ config, commandKey: randomUUID(), actor: { customerRef: null, operatorRef: null,
      requesterKey: randomUUID().replaceAll('-', '').repeat(2), requestOrigin: 'http://localhost:4319' } }) as never;
    const value = async (operation: Parameters<typeof dispatchAction>[1], input: Record<string, unknown>) => {
      const answer = await dispatchAction(bindings[id], operation, input, context());
      if (!answer.ok) throw new Error(`${operation}: ${JSON.stringify(answer)}`);
      return answer.value as { expectedTotal?: unknown; renewalNotice?: object; quoteAcceptance?: string; orderRef?: string; token?: string };
    };
    const input = { locale: 'en', email: `${randomUUID()}@example.test`, configuration: config.id, country: config.market.country,
      termsAccepted: true, termsRevision: config.legal.revision, firstName: 'Example', lastName: 'Buyer', phone: '000000000',
      line1: '1 Example Lane', city: 'Example City', postalCode: '00000', acquisitionCapability: 'subscription-acquisition.v1',
      cart: { schemaVersion: 1, configuration: config.id, mode, cadenceDays: mode === 'subscription' ? config.offer.defaultCadenceDays : null,
        lines: [{ sku: config.offer.products[0]!.sku, quantity: config.offer.minUnits }] } };
    const quote = await value('offer.validate', input);
    const created = await value('checkout.create', { ...input, ...quote.renewalNotice, expectedTotal: quote.expectedTotal,
      ...(quote.quoteAcceptance ? { quoteAcceptance: quote.quoteAcceptance } : {}) });
    if (outcome) await value('payment.simulate', { orderRef: created.orderRef, token: created.token, outcome });
    const { rows: [subscription] } = await owner.query(`SELECT subscription_id AS id FROM public.subscription_activations WHERE order_id=$1`, [created.orderRef]);
    return { orderRef: String(created.orderRef), subscriptionId: String(subscription?.id) };
  }
  /** `./lifecycle up` for one demo, until it would change the database. */
  async function up(id: Id, migrated: typeof socket.migrated = null, progress = new PassThrough()): Promise<{ code?: string; message: string; fix?: string }> {
    socket.stop = true; socket.migrated = migrated;
    try { await bootstrapDemonstration(own[id], progress); } catch (error) {
      const { code, fix } = installationFinding(error) ?? {};
      return { ...(code ? { code, fix } : {}), message: (error as Error).message };
    } finally { socket.stop = false; socket.migrated = null; }
    throw new Error('installer_must_stop');
  }
  const renewal = (id: Id, options = {}) => runScheduledRenewal(runtimeUrl, own[id], { publicOrigin, capture, ...options });
  const care = (id: Id) => runScheduledCare(runtimeUrl, own[id], { publicOrigin, capture });
  const recovery = (id: Id, now?: string) => runCheckoutRecovery({ executor: runtime, config: own[id], publicOrigin, capture, ...(now ? { now } : {}) });
  const orderMail = (order: string) => [...mail.values()].filter(record => record.kind === 'order_paid' && record.orderId === 'order_' + order);
  const event = async (order: string) => (await owner.query(`SELECT status,attempts FROM public.outbox_events
    WHERE aggregate_id=$1 AND event_type='commerce.order.paid.email'`, [order])).rows[0];
  /** Everything that a job could change, without the ledger of the job runs. */
  const facts = async () => (await owner.query(`SELECT
    (SELECT jsonb_agg(to_jsonb(e) ORDER BY e.id) FROM public.outbox_events e) AS events, (SELECT jsonb_agg(to_jsonb(s) ORDER BY s.id) FROM public.subscriptions s) AS subscriptions,
    (SELECT jsonb_agg(to_jsonb(o) ORDER BY o.id) FROM public.commerce_orders o) AS orders, (SELECT count(*) FROM public.subscription_renewal_operations) AS renewals,
    (SELECT count(*) FROM public.transactional_delivery_receipts) AS receipts, (SELECT jsonb_agg(to_jsonb(c) ORDER BY c.id) FROM public.commerce_promotion_claims c) AS claims`)).rows[0];
  const cancelled = (work: () => Promise<void>) => async () => {
    const { rows } = await owner.query("UPDATE public.subscriptions SET status='cancelled' WHERE status IN ('active','paused') RETURNING id");
    try { await work(); } finally { await owner.query("UPDATE public.subscriptions SET status='active' WHERE id=ANY($1::uuid[])", [rows.map(row => row.id)]); }
  };

  beforeAll(async () => {
    container = await runPostgresContainer({ name: `starter-ownership-${process.pid}-${seller}`, database: 'neutral_store', password: 'synthetic-conformance' });
    if (!await waitForPostgresTcpReady(container.connectionString)) throw new Error('Ownership PostgreSQL unavailable');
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
    socket.url = container.connectionString;
    firstUp = [await up(seller), await up(other)];
    await install(seller);
    expect(await admitStoreJobs(runtime, own[seller], 'recurring')).toEqual({ admitted: true });
    orders = [];
    for (let n = 0; n < 6; n++) orders.push(await buy(seller, 'captured', 'one_time'));
    active = await buy(seller); unpaid = await buy(seller, null);
    // A start that stops before the renewal terms exist.
    await owner.query('ALTER TABLE public.subscription_renewal_terms ADD CONSTRAINT fixture_start_fault CHECK (false) NOT VALID');
    unattached = await buy(seller);
    await owner.query('ALTER TABLE public.subscription_renewal_terms DROP CONSTRAINT fixture_start_fault');
    const before = await facts();
    secondUp = { other: await up(other), seller: await up(seller) };
    expect(await facts()).toEqual(before);
    await install(other);
  }, 180_000);
  beforeEach(async () => {
    await owner.query("UPDATE public.platform_job_controls SET lease_until=now()-interval '1 second' WHERE lease_until>now()");
  });
  afterAll(async () => {
    for (const each of Object.values(bindings)) await each.close();
    await closePostgres(container, [owner, migration, runtime].filter(Boolean));
  }, postgresTeardownTimeoutMs);

  it('`up` refuses the second demo before the migrations and first names the installed one', async () => {
    const admitted = { message: 'reached_the_migrations' };
    // An installation that stopped before its stock has no owner yet.
    expect(firstUp).toEqual([admitted, admitted]);
    expect(secondUp.seller).toEqual(admitted);
    expect(secondUp.other).toMatchObject({ code: 'starter_other_store_installed',
      fix: expect.stringMatching(new RegExp(`^Run \`\\./lifecycle up --configuration ${seller}\`.*COMPOSE_PROJECT_NAME.*exported in the shell`, 'u')) });
    // A database that already has both still upgrades.
    expect([await up(seller), await up(other)]).toEqual([admitted, admitted]);
    const empty = new Pool({ connectionString: Object.assign(new URL(container.connectionString), { pathname: '/postgres' }).href });
    try { expect(await otherInstalledStore(empty, own[other])).toBeUndefined(); } finally { await empty.end(); }
  });
  it('its order mail is never claimed by the other worker, and its own worker sends each one', cancelled(async () => {
    const store = createPostgresOutboxStore(runtime), theirs = ownOrderMail(runtime, store, own[other]);
    const claim = { eventTypes: ['commerce.order.paid.email'], knownEventTypes, batchSize: 100, visibilitySeconds: 60, maxAttempts: 6 };
    const before = await facts();
    for (let pass = 0; pass < 10; pass++) expect(await theirs.claimBatch(claim)).toEqual([]);
    expect(await facts()).toEqual(before);
    // The other worker asks again after 5 ms, so its lock often meets the claim of this one. A mail that is locked just then waits for the next pass.
    let done = false, asked = 0;
    const busy = Promise.all([1, 2].map(async () => { while (!done) { expect(await theirs.claimBatch(claim)).toEqual([]); asked++; await new Promise(next => setTimeout(next, 5)); } }));
    try {
      for (let pass = 0; pass < 100 && !orders.every(({ orderRef }) => orderMail(orderRef).length); pass++) await renewal(seller);
    } finally { done = true; await busy; }
    expect(asked).toBeGreaterThan(10);
    for (const { orderRef } of orders) {
      expect(await event(orderRef)).toEqual({ status: 'processed', attempts: 1 });
      expect(orderMail(orderRef)).toHaveLength(1);
      expect(String(orderMail(orderRef)[0]!.body)).toContain(own[seller].brand.name);
    }
  }), 120_000);
  const paid = { eventTypes: ['commerce.order.paid.email'], knownEventTypes, batchSize: 100, visibilitySeconds: 60, maxAttempts: 6 };
  it('one at its last attempt that falls due during the claim is not discarded', cancelled(async () => {
    const { orderRef } = orders[0]!, store = createPostgresOutboxStore(runtime);
    await owner.query(`UPDATE public.outbox_events SET status='pending',processed_at=NULL,attempts=6,available_at=now()+interval '300 milliseconds'
      WHERE aggregate_id=$1 AND event_type='commerce.order.paid.email'`, [orderRef]);
    const theirs = ownOrderMail(runtime, { ...store, async claimBatch(input) {
      await new Promise(next => setTimeout(next, 400));
      return store.claimBatch(input);
    } }, own[other]);
    expect(await theirs.claimBatch(paid)).toEqual([]);
    expect(await event(orderRef)).toEqual({ status: 'pending', attempts: 6 });
  }));
  it('one at its last attempt that another claim lets go of is not discarded', cancelled(async () => {
    const { orderRef } = orders[0]!, store = createPostgresOutboxStore(runtime), rival = await owner.connect();
    await owner.query("UPDATE public.outbox_events SET status='pending',processed_at=NULL,attempts=6,available_at=now()-interval '1 second' WHERE aggregate_id=$1 AND event_type='commerce.order.paid.email'", [orderRef]);
    let held = true;
    const release = async () => { if (held) { held = false; await rival.query('ROLLBACK'); } };
    try {
      await rival.query('BEGIN');
      await rival.query("SELECT id FROM public.outbox_events WHERE aggregate_id=$1 FOR UPDATE", [orderRef]);
      setTimeout(() => void release(), 300);
      // The other claim ends between the lock and the claim of this one.
      const theirs = ownOrderMail(runtime, { ...store, async claimBatch(input) { await release(); return store.claimBatch(input); } }, own[other]);
      expect(await theirs.claimBatch(paid)).toEqual([]);
      expect(await event(orderRef)).toEqual({ status: 'pending', attempts: 6 });
    } finally { await release(); rival.release(); }
  }));
  it('two claims at a time end with a pool of two connections', cancelled(async () => {
    const small = new Pool({ connectionString: runtimeUrl, max: 2 }), store = createPostgresOutboxStore(small), before = await facts();
    let entered = () => {};
    const inside = new Promise<void>(done => { entered = done; });
    try {
      const first = ownOrderMail(small, { ...store, async claimBatch(input) {
        entered();
        await new Promise(next => setTimeout(next, 200));
        return store.claimBatch(input);
      } }, own[other]).claimBatch(paid);
      await inside;
      expect(await Promise.all([ownOrderMail(small, store, own[other]).claimBatch(paid), first])).toEqual([[], []]);
      expect(await facts()).toEqual(before);
    } finally { await small.end(); }
  }));
  it('one that is written during the claim goes back unsent with its attempt', cancelled(async () => {
    const { orderRef } = orders[0]!, store = createPostgresOutboxStore(runtime);
    const { rows: [row] } = await owner.query("DELETE FROM public.outbox_events WHERE aggregate_id=$1 AND event_type='commerce.order.paid.email' RETURNING *", [orderRef]);
    const write = async (input: Parameters<typeof store.claimBatch>[0]) => {
      await owner.query(`INSERT INTO public.outbox_events (id,aggregate_type,aggregate_id,event_type,idempotency_key,payload,metadata,created_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`, [row.id, row.aggregate_type, row.aggregate_id, row.event_type, row.idempotency_key, row.payload, row.metadata, row.created_at]);
      return store.claimBatch(input);
    };
    expect(await ownOrderMail(runtime, { ...store, claimBatch: write }, own[other]).claimBatch(paid)).toEqual([]);
    expect(await event(orderRef)).toEqual({ status: 'pending', attempts: 0 });
  }));
  it('its own mail keeps the attempt when the last owner check fails', cancelled(async () => {
    const { orderRef } = orders[0]!, store = createPostgresOutboxStore(runtime);
    await owner.query("UPDATE public.outbox_events SET status='pending',attempts=5,available_at=now()-interval '1 second' WHERE aggregate_id=$1 AND event_type='commerce.order.paid.email'", [orderRef]);
    const failing = new Proxy(runtime, { get: (pool, key) => key === 'query'
      ? (text: string, values: unknown[]) => text.includes('e.id=ANY') ? Promise.reject(new Error('fixture_check_failed')) : pool.query(text, values)
      : Reflect.get(pool, key).bind?.(pool) ?? Reflect.get(pool, key) });
    await expect(ownOrderMail(failing, store, own[seller]).claimBatch(paid)).rejects.toThrow('fixture_check_failed');
    expect(await event(orderRef)).toEqual({ status: 'pending', attempts: 5 });
    await expect(ownOrderMail(new Proxy(runtime, { get: (pool, key) => key === 'options' ? { max: 1 } : key === 'query' ? pool.query.bind(pool) : Reflect.get(pool, key) }),
      store, own[seller]).claimBatch(paid)).rejects.toThrow('starter_mail_pool_too_small');
  }));
  it('the mail about its return is not claimed either', cancelled(async () => {
    const { orderRef } = orders[1]!, returned = randomUUID(), types = ['commerce.return.received'];
    await owner.query(`INSERT INTO public.commerce_return_requests (id,order_id,requested_by,reason_code)
      SELECT $1::uuid,id,client_id,'changed_mind' FROM public.commerce_orders WHERE id=$2`, [returned, orderRef]);
    await owner.query(`INSERT INTO public.outbox_events (aggregate_type,aggregate_id,event_type,idempotency_key,payload)
      VALUES ('commerce_return',$1::uuid,'commerce.return.received','fixture',jsonb_build_object('orderUuid',$2::text,'returnRequestId',$1::uuid))`, [returned, orderRef]);
    const claim = { ...paid, eventTypes: types, knownEventTypes: types }, store = createPostgresOutboxStore(runtime);
    expect(await ownOrderMail(runtime, store, own[other]).claimBatch(claim)).toEqual([]);
    expect(await ownOrderMail(runtime, store, own[seller]).claimBatch(claim)).toMatchObject([{ aggregate_id: returned, attempts: 1 }]);
  }));
  it('no job of the other store starts while a subscription is active, and nothing changes', async () => {
    const before = await facts(), written = mail.size, later = new Date(Date.now() + 40 * 86_400_000).toISOString();
    const refused = { kind: 'refused', code: refusedCode, observed: expect.stringContaining(`\`${seller}\` (2)`), fix: expect.stringContaining(`--configuration ${seller}`) };
    expect(await renewal(other, { now: () => later, diagnostics: true })).toMatchObject({ ...refused,
      paidMail: { claimed: 0, skipped: true, reason: refusedCode }, diagnostics: { state: 'refused' } });
    expect(await care(other)).toEqual(refused);
    expect(await recovery(other, later)).toMatchObject(refused);
    expect(await admitStoreJobs(runtime, own[other], 'operator_repair')).toMatchObject({ admitted: false, code: refusedCode });
    expect(await facts()).toEqual(before); expect(mail.size).toBe(written);
    // The installed reminder schedule belongs to the seller. The answer is still the other store, not a changed schedule.
    const drifted = structuredClone(own[other]); drifted.checkoutRecoveryReminders.revision = 'fixture-2';
    expect(await runCheckoutRecovery({ executor: runtime, config: drifted, publicOrigin, capture })).toMatchObject(refused);
    // The store that sold is not refused by the empty installation of the other one.
    expect(await admitStoreJobs(runtime, own[seller], 'recurring')).toEqual({ admitted: true });
  });
  it('its sales still count when its stock is gone', async () => {
    const db = await owner.connect();
    try {
      await db.query('BEGIN; SET LOCAL session_replication_role=replica');
      await db.query('DELETE FROM public.fulfillment_stock_current WHERE source_key=$1', [`starter-demo:${seller}`]);
      expect(await admitStoreJobs(db, own[other], 'recurring')).toMatchObject({ admitted: false, code: refusedCode });
      await db.query('DELETE FROM public.subscription_renewal_terms');
      expect(await admitStoreJobs(db, own[other], 'recurring')).toMatchObject({ admitted: false, code: refusedCode });
      // Its other sale has no owner now. Both stores count that one as their own, so only this store is stopped.
      const unknown = await admitStoreJobs(db, own[other], 'recurring');
      expect(unknown).toMatchObject({ admitted: false, observed: expect.stringContaining(`\`${seller}\` (`), fix: expect.stringContaining(`--configuration ${seller}`) });
      expect(await admitStoreJobs(db, own[seller], 'recurring')).toEqual({ admitted: true });
      // A first order names its store also without a reservation.
      await db.query("UPDATE public.commerce_orders SET metadata=jsonb_set(metadata,'{catalogAdmissionSubmit,ownerNamespace}',to_jsonb($2::text)) WHERE id=$1",
        [unattached.orderRef, `starter-demo:${seller}`]);
      await db.query('DELETE FROM public.fulfillment_inventory_reservations');
      expect(await admitStoreJobs(db, own[other], 'recurring')).toMatchObject({ admitted: false, code: refusedCode });
    } finally { await db.query('ROLLBACK'); db.release(); }
  });
  it('two installers work one after the other, and the second one sees the first', async () => {
    const [first, second, empty] = await Promise.all([owner.connect(), owner.connect(), owner.connect()]);
    try {
      await admitInstallation(first, own[other]);
      let entered = false;
      const waiting = admitInstallation(second, own[other]).then(() => { entered = true; });
      await new Promise(next => setTimeout(next, 200));
      expect(entered).toBe(false);
      await first.query('SELECT pg_advisory_unlock_all()');
      await waiting;
      await second.query('SELECT pg_advisory_unlock_all()');
      await empty.query('BEGIN; SET LOCAL session_replication_role=replica');
      await empty.query('DELETE FROM public.fulfillment_stock_current WHERE source_key=$1', [`starter-demo:${other}`]);
      await expect(admitInstallation(empty, own[other])).rejects.toMatchObject({ code: 'starter_other_store_installed' });
    } finally {
      await empty.query('ROLLBACK');
      for (const db of [first, second, empty]) { await db.query('SELECT pg_advisory_unlock_all()'); db.release(); }
    }
  });
  it('an installer that finds the products of the first one after the migrations sets nothing up', async () => {
    const stock = async (from: string, to: string) => owner.query('UPDATE public.fulfillment_stock_current SET source_key=$2 WHERE source_key=$1', [from, to]);
    const all = `starter-demo:${other}`, away = 'fixture:away', progress = new PassThrough();
    const password = async () => (await owner.query("SELECT rolname,rolpassword FROM pg_authid ORDER BY 1")).rows, before = await password();
    try {
      await stock(all, away); await stock(`starter-demo:${seller}`, 'fixture:later');
      expect(await up(other, () => stock('fixture:later', `starter-demo:${seller}`), progress)).toMatchObject({ code: 'starter_other_store_installed' });
      expect(progress.read()).toBeNull();
      expect(await password()).toEqual(before);
    } finally { await stock('fixture:later', `starter-demo:${seller}`); await stock(away, all); }
  });
  it('active subscriptions of both demos stop both, and cancelling those of one starts the other again', async () => {
    const db = await owner.connect();
    try {
      // Two installed demos cannot sell, so an older database is copied here: one of the two sales belongs to the other demo.
      await db.query('BEGIN; SET LOCAL session_replication_role=replica');
      await db.query("UPDATE public.commerce_orders SET metadata=jsonb_set(metadata,'{catalogAdmissionSubmit,ownerNamespace}',to_jsonb($2::text)) WHERE id=$1",
        [unattached.orderRef, `starter-demo:${other}`]);
      for (const [id, foreign] of [[seller, other], [other, seller]] as const) {
        expect(await admitStoreJobs(db, own[id], 'recurring')).toMatchObject({ admitted: false, code: refusedCode,
          observed: expect.stringMatching(new RegExp(`\`${foreign}\` \\(1\\).*no job runs for either`, 'u')),
          fix: expect.stringMatching(/^Cancel the subscriptions of one store.*fresh directory/u) });
      }
      await db.query("UPDATE public.subscriptions SET status='cancelled' WHERE id=$1", [unattached.subscriptionId]);
      expect(await admitStoreJobs(db, own[seller], 'recurring')).toEqual({ admitted: true });
      expect(await admitStoreJobs(db, own[other], 'recurring')).toMatchObject({ admitted: false, fix: expect.stringContaining(`--configuration ${seller}`) });
    } finally { await db.query('ROLLBACK'); db.release(); }
  });
  it('each job of the other worker ends as refused, not as failed', async () => {
    const before = await facts();
    const jobs = storeWorkerJobs(runtimeUrl, own[other], publicOrigin), stop = new AbortController(), said: string[] = [];
    await runWorker({ connectionString: runtimeUrl, configuration: other, jobs, signal: stop.signal, ready() {}, lost() { throw new Error('fixture_lock_lost'); },
      print(line) { if (said.push(line) === jobs.length) stop.abort(); } });
    expect(said.map(line => JSON.parse(line)).sort((a, b) => a.job.localeCompare(b.job))).toEqual(['care', 'checkout-recovery', 'renewal'].map(job => ({ job, state: 'ended',
      code: refusedCode, observed: expect.stringContaining(`\`${seller}\` (2)`), fix: expect.stringContaining(`--configuration ${seller}`) })));
    expect(await facts()).toEqual(before);
  });
  it('a grouped purchase names its store through its group, and a sale without evidence counts as own', async () => {
    const db = await owner.connect();
    try {
      await db.query('BEGIN; SET LOCAL session_replication_role=replica');
      await db.query('DELETE FROM public.subscription_activations WHERE subscription_id=$1', [unattached.subscriptionId]);
      const skip = (await otherStoreSubscriptions(db, own[other]))!;
      expect(await skip(unattached.subscriptionId)).toBe(false);
      await db.query(`INSERT INTO public.subscription_purchase_groups (order_id,cadence_days,source_ordinals,status,acceptance_id,purchase_facts,
        edit_window_hours,activation_key,subscription_id,cycle_id) VALUES ($1,28,'{1}','active',gen_random_uuid(),'{}',24,'fixture',$2,gen_random_uuid())`,
      [unattached.orderRef, unattached.subscriptionId]);
      expect(await skip(unattached.subscriptionId)).toBe(true);
      await db.query('DELETE FROM public.fulfillment_inventory_reservations WHERE purchase_order_id=$1', [unattached.orderRef]);
      expect(await skip(unattached.subscriptionId)).toBe(true);
      await db.query("UPDATE public.commerce_orders SET metadata=metadata #- '{catalogAdmissionSubmit,ownerNamespace}' WHERE id=$1", [unattached.orderRef]);
      expect(await skip(unattached.subscriptionId)).toBe(false);
    } finally { await db.query('ROLLBACK'); db.release(); }
  });
  it('the commands of the other store say why they do not act', async () => {
    const url = new URL(runtimeUrl), before = await facts();
    const run = (...args: string[]) => new Promise<{ code: unknown; text: string }>(done => execFile(process.execPath,
      [fileURLToPath(new URL('../../examples/neutral-store/lifecycle.mjs', import.meta.url)), ...args, '--configuration', other,
        '--database-url', `postgresql://starter_runtime@${url.host}/neutral_store`], { cwd: directory, env: { ...env, PGPASSWORD: 'synthetic-conformance' } },
      (error, stdout, stderr) => done({ code: error?.code ?? 0, text: stdout + stderr })));
    const directory = await mkdtemp(join(tmpdir(), 'starter-ownership-'));
    try {
      for (const command of [['renewal'], ['care'], ['checkout-recovery'], ['repair-activation', unattached.orderRef]]) {
        const { code, text } = await run(...command);
        expect({ command, code, named: text.includes(refusedCode) && text.includes(seller) }).toEqual({ command, code: command[1] ? 2 : 1, named: true });
      }
    } finally { await rm(directory, { recursive: true, force: true }); }
    expect(await facts()).toEqual(before);
  }, 90_000);
  it('the timer of the other host leaves an unpaid order alone', async () => {
    await owner.query("UPDATE public.commerce_orders SET created_at=now()-interval '3 hours' WHERE id=$1", [unpaid.orderRef]);
    await owner.query("UPDATE public.commerce_promotion_claims SET reserved_at=now()-interval '3 hours',expires_at=now()-interval '2 hours' WHERE order_id=$1", [unpaid.orderRef]);
    await owner.query('DELETE FROM public.commerce_settlement_intents WHERE order_id=$1', [unpaid.orderRef]);
    const status = async () => (await owner.query('SELECT status FROM public.commerce_orders WHERE id=$1', [unpaid.orderRef])).rows[0].status;
    const said = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const tick = async (id: Id, check: () => Promise<void>) => {
      const close = startCatalogueReadinessJobs(runtimeUrl, catalogueWatchdogPrincipalId(own[id]), own[id]);
      try { await vi.waitFor(check, { timeout: 15_000, interval: 100 }); } finally { await close(); }
    };
    try {
      await tick(other, async () => expect(said.mock.calls.join()).toContain('SWEEP_OTHER_STORE'));
      expect(await status()).toBe('pending_payment');
      await tick(seller, async () => expect(await status()).toBe('cancelled'));
    } finally { said.mockRestore(); }
  }, 60_000);
  it('a finished history does not stop the other store, and its messages wait for their own store', cancelled(async () => {
    expect(await admitStoreJobs(runtime, own[other], 'recurring')).toEqual({ admitted: true });
    const skip = (await otherStoreSubscriptions(runtime, own[other]))!;
    // Before its renewal terms exist, a subscription belongs to the store of its first order.
    expect([await skip(active.subscriptionId), await skip(unattached.subscriptionId)]).toEqual([true, true]);
    const written = mail.size, before = (await facts()).receipts;
    expect(await care(other)).toMatchObject({ messages: { sent: 0, failed: 0 }, retention: { sent: 0, failed: 0 } });
    expect(await renewal(other)).not.toMatchObject({ code: refusedCode });
    expect([...mail.keys()].slice(written).filter(key => !key.startsWith('subscription-care-run:'))).toEqual([]);
    expect((await facts()).receipts).toEqual(before);
  }), 60_000);
  it('its own worker still tells the buyer about the start of the subscription', async () => {
    const start = async () => [...mail.values()].filter(record => record.subscriptionId === active.subscriptionId && record.kind === 'subscription.created');
    expect(await start()).toEqual([]);
    await care(seller);
    expect(await start()).toHaveLength(1);
  }, 60_000);
  it('its paid sales are posted for tax by its own worker only, a renewal by the store of the subscription', async () => {
    const later = new Date(Date.now() + 40 * 86_400_000).toISOString();
    await renewal(seller, { now: () => later });
    const { rows: [renewed] } = await owner.query(`SELECT o.id,${orderOwner('o')} AS owner FROM public.commerce_orders o
      JOIN public.subscription_renewal_operations op ON op.id=o.renewal_operation_id WHERE op.subscription_id=$1`, [active.subscriptionId]);
    expect(renewed).toMatchObject({ owner: `starter-demo:${seller}` });
    const sales = [orders[0]!.orderRef, renewed.id];
    // Only the listing is tested here, so the calculation itself is not needed.
    await owner.query(`BEGIN; SET LOCAL session_replication_role=replica;
      UPDATE public.commerce_orders SET tax_calculation_id=gen_random_uuid() WHERE id IN ('${sales.join("','")}'); COMMIT`);
    const listed = async (id: Id) => (await postPendingSales(runtime, async () => undefined, otherStores(own[id]))).unposted.map(sale => sale.orderRef).sort();
    expect(await listed(other)).toEqual([]);
    expect(await listed(seller)).toEqual([...sales].sort());
  }, 60_000);
  it('a configuration that left the registry counts as this store, as before', async () => {
    const kept = configurations[seller];
    delete (configurations as Record<string, unknown>)[seller];
    try { expect(await admitStoreJobs(runtime, own[other], 'recurring')).toEqual({ admitted: true }); }
    finally { (configurations as Record<string, unknown>)[seller] = kept; }
  });
});
