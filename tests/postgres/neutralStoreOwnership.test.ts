import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPostgresTransactionRunner } from '@openlup/platform/data';
import { createPlatformPostgresMigrationRunner, qualifiedPostgresStartupOptions } from '@openlup/platform/migrations';
import { createPostgresFulfillmentStockSyncPort } from '@openlup/platform/fulfillment';
import { createPostgresOutboxStore } from '@openlup/outbox/postgres';
import { admitInstallation, applyDemoSeed, bootstrapDemonstration, demonstrationMarker } from '../../examples/neutral-store/installation/install.ts';
import { repairPaidActivation } from '../../examples/neutral-store/host/acquisition-predecessors.ts';
import { dispatchAction, type ApplicationBindings } from '../../examples/neutral-store/host/bindings.ts';
import { orderOwner, otherInstalledStore, otherStores, otherStoreSubscriptions, ownOrderMail } from '../../examples/neutral-store/host/job-admission.ts';
import { composeNativeBindings } from '../../examples/neutral-store/host/native-composition.ts';
import { runCheckoutRecovery } from '../../examples/neutral-store/host/paid-mail.ts';
import type { createPrivateCapture } from '../../examples/neutral-store/host/private-capture.ts';
import { recordRenewalPayment, runScheduledCare, runScheduledRenewal } from '../../examples/neutral-store/host/scheduled-renewal.ts';
import { postPendingSales } from '../../examples/neutral-store/host/tax-transactions.ts';
import { connectInstaller, holdStoreJobs, putBackStoreJobs, readHeldJobs } from '../../examples/neutral-store/installation/held-jobs.ts';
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
const publicOrigin = 'http://127.0.0.1:4871', began = Date.now();
const own = Object.fromEntries((['supplements', 'coffee'] as const).map(id => {
  const config = structuredClone(configurations[id]!);
  config.renewal.enabled = true; config.renewal.sandbox.initial = 'succeeded';
  return [id, config];
})) as Record<Id, StoreConfig>;

// Both shipped demos accept the database of the other one. The second one was installed after the first one had sold.
describe.each([['supplements', 'coffee'], ['coffee', 'supplements']] as const)('%s sold here, then %s was installed', (seller, other) => {
  let container: PostgresContainer, owner: Pool, migration: Pool, runtime: Pool, runtimeUrl: string;
  const bindings = {} as Record<Id, ApplicationBindings>, captureDirectory = mkdtempSync(join(tmpdir(), 'ownership-mail-'));
  const mail = new Map<string, Record<string, unknown>>();
  const capture = { async writeOnce(key: string, record: never) { if (!mail.has(key)) mail.set(key, structuredClone(record)); },
    async read(key: string) { return mail.get(key) ?? null; } } as ReturnType<typeof createPrivateCapture>;
  let firstUp: object[], secondUp: Record<'other' | 'seller', object>, orders: Sale[], first: Sale, second: Sale, active: Sale, unattached: Sale, unpaid: Sale;

  async function install(id: Id) {
    await applyDemoSeed(own[id], { connection: owner, installRole: 'postgres', runtimeRole: 'starter_runtime',
      stock: createPostgresFulfillmentStockSyncPort(runtime, { sourceKey: `starter-demo:${id}`, readLocalInventoryStock: async () => [] }), close: async () => {} });
    bindings[id] = await composeNativeBindings(runtimeUrl, createOriginPolicy(own[id], 4319), own[id], { current: 'k'.repeat(48) }, undefined, { captureDirectory });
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
  const renewal = (config: StoreConfig, options = {}) => runScheduledRenewal(runtimeUrl, config, { publicOrigin, capture, ...options });
  const recovery = (id: Id, now?: string) => runCheckoutRecovery({ executor: runtime, config: own[id], publicOrigin, capture, ...(now ? { now } : {}) });
  const orderMail = (order: string) => [...mail.values()].filter(record => record.kind === 'order_paid' && record.orderId === 'order_' + order);
  const event = async (order: string) => (await owner.query(`SELECT status,attempts FROM public.outbox_events
    WHERE aggregate_id=$1 AND event_type='commerce.order.paid.email'`, [order])).rows[0];
  /** Everything that a job could change, without the ledger of the job runs. */
  const facts = async () => (await owner.query(`SELECT
    (SELECT jsonb_agg(to_jsonb(e) ORDER BY e.id) FROM public.outbox_events e) AS events, (SELECT jsonb_agg(to_jsonb(s) ORDER BY s.id) FROM public.subscriptions s) AS subscriptions,
    (SELECT jsonb_agg(to_jsonb(o) ORDER BY o.id) FROM public.commerce_orders o) AS orders, (SELECT count(*) FROM public.subscription_renewal_operations) AS renewals,
    (SELECT count(*) FROM public.transactional_delivery_receipts) AS receipts, (SELECT jsonb_agg(to_jsonb(n) ORDER BY n.id) FROM public.subscription_dunning_notifications n) AS notices,
    (SELECT jsonb_agg(to_jsonb(o) ORDER BY o.id) FROM public.subscription_retry_obligations o) AS retries, (SELECT jsonb_agg(to_jsonb(w) ORDER BY w.id) FROM public.subscription_stock_wait_cases w) AS waits, (SELECT jsonb_agg(to_jsonb(c) ORDER BY c.id) FROM public.commerce_promotion_claims c) AS claims`)).rows[0];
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
    orders = [];
    for (let n = 0; n < 6; n++) orders.push(await buy(seller, 'captured', 'one_time'));
    first = await buy(seller); second = await buy(seller); active = await buy(seller); unpaid = await buy(seller, null);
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
    rmSync(captureDirectory, { recursive: true, force: true });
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
      for (let pass = 0; pass < 100 && !orders.every(({ orderRef }) => orderMail(orderRef).length); pass++) await renewal(own[seller]);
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
  it('one that is written during the claim goes back before the next claim, also with a pool of two connections', cancelled(async () => {
    const { orderRef } = orders[0]!, small = new Pool({ connectionString: runtimeUrl, max: 2 }), store = createPostgresOutboxStore(small);
    const late = 'public.outbox_events WHERE aggregate_id=$1 AND event_type=\'commerce.order.paid.email\'';
    await owner.query(`UPDATE ${late.replace(' WHERE', " SET status='pending',processed_at=NULL,attempts=2,available_at=now()+interval '1 hour' WHERE")}`, [orderRef]);
    const returned = vi.fn(), rivalClaim = vi.fn(async () => []);
    try {
      const rival = ownOrderMail(small, { ...store, claimBatch: rivalClaim }, own[other]);
      const first = ownOrderMail(small, { ...store,
        // The row falls due only for the claim, as one that is written after the lock.
        async claimBatch() { return [{ id: (await owner.query(`SELECT id FROM ${late}`, [orderRef])).rows[0].id, metadata: { claimToken: randomUUID() } }] as never; },
        async releaseUnprocessed(rows: { eventId: string }[]) {
          // The lock is still held, so no other claim can be under way.
          returned((await small.query("SELECT pg_try_advisory_xact_lock(hashtextextended('starter-order-mail',0)) AS free")).rows[0].free, rows.length);
          // Start the competing claim before rollback, even when its connection opens late.
          expect(await rival.claimBatch(paid)).toEqual([]);
          return rows.length as never;
        } } as never, own[other]);
      expect(await first.claimBatch(paid)).toEqual([]);
      expect(rivalClaim).not.toHaveBeenCalled();
      expect(returned.mock.calls).toEqual([[false, 1]]);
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
    // A server can have a stricter isolation as its default. The last check then would not see the new row.
    const strict = new Proxy(runtime, { get: (pool, key) => key === 'connect' ? async () => {
      const db = await pool.connect();
      await db.query("SET default_transaction_isolation='repeatable read'");
      return { query: db.query.bind(db), release: () => db.release(true) };
    } : Reflect.get(pool, key).bind?.(pool) ?? Reflect.get(pool, key) });
    expect(await ownOrderMail(strict, { ...store, claimBatch: write }, own[other]).claimBatch(paid)).toEqual([]);
    expect(await event(orderRef)).toEqual({ status: 'pending', attempts: 0 });
  }));
  it('its own mail keeps the attempt when the last owner check fails', cancelled(async () => {
    const { orderRef } = orders[0]!, store = createPostgresOutboxStore(runtime);
    await owner.query("UPDATE public.outbox_events SET status='pending',attempts=5,available_at=now()-interval '1 second' WHERE aggregate_id=$1 AND event_type='commerce.order.paid.email'", [orderRef]);
    const failing = new Proxy(runtime, { get: (pool, key) => key === 'connect' ? async () => {
      const db = await pool.connect();
      return { release: (error?: Error) => db.release(error),
        query: (text: string, values?: unknown[]) => text.includes('e.id=ANY') ? Promise.reject(new Error('fixture_check_failed')) : db.query(text, values) };
    } : Reflect.get(pool, key).bind?.(pool) ?? Reflect.get(pool, key) });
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
  it('its sales still name it when its stock and its terms are gone', async () => {
    const db = await owner.connect();
    try {
      const foreign = async (id: string) => (await otherStoreSubscriptions(db, own[other]))!(id);
      await db.query('BEGIN; SET LOCAL session_replication_role=replica');
      await db.query('DELETE FROM public.fulfillment_stock_current WHERE source_key=$1', [`starter-demo:${seller}`]);
      expect(await foreign(active.subscriptionId)).toBe(true);
      await db.query('DELETE FROM public.subscription_renewal_terms');
      expect(await foreign(unattached.subscriptionId)).toBe(true);
      // A first order names its store also without a reservation.
      await db.query("UPDATE public.commerce_orders SET metadata=jsonb_set(metadata,'{catalogAdmissionSubmit,ownerNamespace}',to_jsonb($2::text)) WHERE id=$1",
        [unattached.orderRef, `starter-demo:${seller}`]);
      await db.query('DELETE FROM public.fulfillment_inventory_reservations');
      expect(await foreign(unattached.subscriptionId)).toBe(true);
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
      // The sales of the installed demo still name it when its stock is gone.
      await empty.query('DELETE FROM public.fulfillment_stock_current');
      await expect(admitInstallation(empty, own[other])).rejects.toMatchObject({ code: 'starter_other_store_installed' });
      await admitInstallation(empty, own[seller]);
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
  it('a repair with the other configuration refuses the order and changes nothing', async () => {
    const before = await facts();
    expect(await repairPaidActivation(runtime, own[other], unattached.orderRef)).toBeNull();
    expect(await facts()).toEqual(before);
  });
  it('its own worker still tells the buyer about the start of the subscription', async () => {
    const start = async () => [...mail.values()].filter(record => record.subscriptionId === active.subscriptionId && record.kind === 'subscription.created');
    expect(await start()).toEqual([]);
    const before = await facts();
    refusedByNobody(await care(own[other]));
    expect(await facts()).toEqual(before);
    expect(await start()).toEqual([]);
    await care(own[seller]);
    expect(await start()).toHaveLength(1);
  }, 60_000);
  // One due item after the other: the other worker leaves it exactly as it is, then its own worker does it.
  const days = (count: number, hours = 0) => new Date(began + count * 86_400_000 + hours * 3_600_000).toISOString();
  const configured = (id: Id, change: (renewal: StoreConfig['renewal']) => void) => { const config = structuredClone(own[id]); change(config.renewal); return config; };
  const renewals = async () => Object.fromEntries((await owner.query(`SELECT op.subscription_id AS id,coalesce(o.state,op.state) AS state FROM public.subscription_renewal_operations op
    LEFT JOIN public.subscription_retry_obligations o ON o.renewal_operation_id=op.id ORDER BY op.scheduled_at`)).rows.map(row => [row.id, row.state]));
  const foreign = async (ids: string[], work: () => Promise<unknown>) => {
    const owned = (source: Id) => owner.query('UPDATE public.subscription_renewal_terms SET stock_source_key=$2 WHERE subscription_id=ANY($1::uuid[])', [ids, `starter-demo:${source}`]);
    await owned(other);
    try { await work(); } finally { await owned(seller); }
  };
  const refusedByNobody = (result: unknown) => expect(result).not.toMatchObject({ kind: 'refused' });
  const care = (config: StoreConfig) => runScheduledCare(runtimeUrl, config, { publicOrigin, capture });

  it('the list of a held store counts the due renewals of the other one apart', async () => {
    const client = await connectInstaller('neutral_store', { connectionString: container.connectionString });
    const { rows: dates } = await owner.query('SELECT id,next_cycle_at::text AS next FROM public.subscriptions');
    const state = await holdStoreJobs(client, own[seller], { reason: 'restored', backupAt: new Date().toISOString() });
    try {
      await owner.query("UPDATE public.subscriptions SET next_cycle_at=now()-interval '1 minute'");
      const [mine, theirs] = [await readHeldJobs(client, own[seller]), await readHeldJobs(client, own[other])];
      if (!('dueRenewals' in mine) || !('dueRenewals' in theirs)) throw new Error('fixture_must_be_held');
      expect(mine.dueRenewals.map(row => (row as { subscription?: unknown }).subscription)).toEqual(expect.arrayContaining([first.subscriptionId, second.subscriptionId, active.subscriptionId]));
      expect(mine.release).toMatchObject({ renewalsChargedAtOnce: mine.dueRenewals.length });
      expect(mine.release).not.toHaveProperty('dueRenewalsOfOtherStore');
      expect(theirs.dueRenewals).toEqual([]);
      expect(theirs.release).toMatchObject({ renewalsChargedAtOnce: 0, totalMinor: {}, dueRenewalsOfOtherStore: mine.dueRenewals.length });
      // The switch of one store says nothing about the renewals of the other one.
      expect(await readHeldJobs(client, configured(other, config => { config.enabled = false; }))).toMatchObject({ dueRenewals: [],
        release: { renewalsAreOff: true, dueRenewalsOfOtherStore: mine.dueRenewals.length } });
    } finally {
      for (const { id, next } of dates) await owner.query('UPDATE public.subscriptions SET next_cycle_at=$2 WHERE id=$1', [id, next]);
      await putBackStoreJobs(client, state);
      await client.end();
    }
  }, 60_000);
  it('renewal: the other worker claims nothing, and older foreign ones do not fill a batch of one', async () => {
    const before = await facts(), now = () => days(40);
    refusedByNobody(await renewal(own[other], { now }));
    expect(await facts()).toEqual(before);
    await foreign([first.subscriptionId, second.subscriptionId], () => renewal(configured(seller, config => { config.batchLimit = 1; }), { now }));
    expect(await renewals()).toEqual({ [active.subscriptionId]: 'succeeded' });
  }, 60_000);
  it('a payment that an operator found is recorded only with the configuration of its own store', async () => {
    const { rows: [operation] } = await owner.query('SELECT id FROM public.subscription_renewal_operations WHERE subscription_id=$1', [active.subscriptionId]);
    const payment = { operationId: operation.id, providerPaymentRef: 'fixture-payment', operator: 'Example', reason: 'Case 42' }, before = await facts();
    expect(await recordRenewalPayment(runtimeUrl, own[other], payment)).toMatchObject({ kind: 'refused', code: 'other_store_renewal' });
    // The renewal of the own store goes on to the payment rail, which this fixture does not have.
    expect(await recordRenewalPayment(runtimeUrl, own[seller], payment)).toMatchObject({ kind: 'refused', code: 'payment_rail_unavailable' });
    expect(await facts()).toEqual(before);
  }, 60_000);
  it('retry: the other worker neither charges nor reads back, and older foreign ones do not fill a batch of one', async () => {
    await renewal(configured(seller, config => { config.sandbox.initial = 'declined'; }), { now: () => days(40, 1) });
    expect(await renewals()).toMatchObject({ [first.subscriptionId]: 'waiting', [second.subscriptionId]: 'waiting' });
    const before = await facts(), now = () => days(41, 6);
    refusedByNobody(await renewal(own[other], { now }));
    expect(await facts()).toEqual(before);
    // Both are due at the same time, so order them.
    await owner.query("UPDATE public.subscription_retry_obligations SET next_retry_at=next_retry_at-interval '1 minute' WHERE subscription_id=$1", [first.subscriptionId]);
    await foreign([first.subscriptionId], () => renewal(configured(seller, config => { config.batchLimit = 1; }), { now }));
    expect(await renewals()).toMatchObject({ [first.subscriptionId]: 'waiting', [second.subscriptionId]: 'recovered' });
    // The worker of the other store expires old reservations at the same moment.
    const busy = await owner.connect();
    try {
      await busy.query('BEGIN; SELECT pg_advisory_xact_lock(846832106,1)');
      await renewal(own[seller], { now });
    } finally { await busy.query('ROLLBACK'); busy.release(); }
    expect(await renewals()).toMatchObject({ [first.subscriptionId]: 'recovered' });
  }, 60_000);
  it('payment notices: the other worker uses no attempt, and an older foreign one does not fill a batch of one', async () => {
    const attempts = async (id: string) => (await owner.query(`SELECT max(attempt_count) AS most FROM public.subscription_dunning_notifications
      WHERE recipient_kind='customer' AND subscription_id=$1`, [id])).rows[0].most;
    await owner.query("UPDATE public.subscription_dunning_notifications SET scheduled_at=now()-CASE WHEN subscription_id=$1 THEN interval '2 minutes' ELSE interval '1 minute' END WHERE status='queued'", [first.subscriptionId]);
    expect([await attempts(first.subscriptionId), await attempts(second.subscriptionId)]).toEqual([0, 0]);
    // Another worker is still sending 500 older ones. Those cannot be claimed, so they do not hide the foreign one that can.
    await owner.query(`INSERT INTO public.subscription_dunning_notifications SELECT (jsonb_populate_record(n,jsonb_build_object('id',gen_random_uuid(),
        'status','sending','claim_token',gen_random_uuid(),'lease_expires_at',now()+interval '45 seconds','scheduled_at',now()-interval '1 hour','retry_attempt',1000+k,'error','fixture'))).*
      FROM public.subscription_dunning_notifications n,generate_series(1,500) k WHERE n.id=(SELECT id FROM public.subscription_dunning_notifications
        WHERE recipient_kind='customer' AND subscription_id=$1 LIMIT 1)`, [first.subscriptionId]);
    const before = await facts();
    refusedByNobody(await care(own[other]));
    expect(await facts()).toEqual(before);
    await foreign([first.subscriptionId], () => care(configured(seller, config => { config.subscriptionCare.batchLimit = 1; })));
    expect([await attempts(first.subscriptionId), await attempts(second.subscriptionId)]).toEqual([0, 1]);
    await owner.query("DELETE FROM public.subscription_dunning_notifications WHERE error='fixture'");
    // Both workers at the same moment: neither finds its rows held by the other one.
    await Promise.all([care(own[other]), care(own[seller])]);
    expect(await attempts(first.subscriptionId)).toBe(1);
  }, 60_000);
  it('automatic resume: the other worker leaves the pause, and an older foreign one does not fill a batch of one', async () => {
    const paused = [first.subscriptionId, second.subscriptionId];
    const status = async () => (await owner.query('SELECT status FROM public.subscriptions WHERE id=ANY($1::uuid[]) ORDER BY id=$2 DESC', [paused, paused[0]])).rows.map(row => row.status);
    await owner.query("UPDATE public.subscriptions SET status='paused' WHERE id=ANY($1::uuid[])", [paused]);
    await owner.query(`INSERT INTO public.subscription_pause_windows (subscription_id,pause_preset,starts_at,ends_at,idempotency_key)
      SELECT id,'2_weeks',$2::timestamptz,$2::timestamptz+CASE WHEN id=$3 THEN interval '1 day' ELSE interval '2 days' END,'fixture' FROM unnest($1::uuid[]) id`, [paused, days(42), paused[0]]);
    const resume = (config: StoreConfig) => runScheduledCare(runtimeUrl, config, { publicOrigin, capture, now: () => days(45) });
    refusedByNobody(await resume(own[other]));
    expect(await status()).toEqual(['paused', 'paused']);
    await foreign([paused[0]!], () => resume(configured(seller, config => { config.subscriptionCare.batchLimit = 1; })));
    expect(await status()).toEqual(['paused', 'active']);
    await resume(own[seller]);
    expect(await status()).toEqual(['active', 'active']);
  }, 60_000);
  it('stock wait: the other worker does not take it up when the stock is back', async () => {
    const sourceKey = `starter-demo:${seller}`, sku = own[seller].offer.products[0]!.sku;
    const { providerRef, staleAfter } = own[seller].purchase.stock;
    const stock = (quantity: number, collectedAt: string) => createPostgresTransactionRunner(runtime).withTransaction(async db => {
      const { rows: [prior] } = await db.query('SELECT last_consumed_reservation_id FROM public.fulfillment_stock_current WHERE source_key=$1 AND sku=$2 FOR UPDATE', [sourceKey, sku]);
      const writer = createPostgresFulfillmentStockSyncPort(db, { sourceKey, readLocalInventoryStock: async () => [] });
      const requestKey = randomUUID();
      const observed = await writer.recordProviderStockCurrent({ requestKey, inventoryClass: 'sellable', lastSyncedAt: collectedAt, staleAfter,
        snapshot: { providerRef, collectedAt, sourceRevision: null, revisionSource: 'collection', quantityKind: 'snapshot', skuRef: sku,
          totalQuantity: quantity, forSaleQuantity: quantity, reservedOrUnavailableQuantity: 0, syncRunId: requestKey } });
      expect(observed).toEqual({ readBack: true, replayed: false });
      // The restock is a fresh count covering all earlier paid renewals.
      if (quantity > 0) {
        const result = await db.query('SELECT public.inventory_confirm_stock_count($1,$2,$3,$4) AS confirmed',
          [sourceKey, sku, requestKey, prior!.last_consumed_reservation_id]);
        expect(result.rows).toEqual([{ confirmed: true }]);
      }
    });
    await stock(0, days(100));
    await renewal(own[seller], { now: () => days(100) });
    const waiting = async () => (await owner.query('SELECT state,count(*)::int AS count FROM public.subscription_stock_wait_cases GROUP BY state')).rows;
    expect(await waiting()).toEqual([{ state: 'waiting', count: 3 }]);
    await stock(1000, days(100, 1));
    // The list before a release names them, because the next pass charges them.
    const client = await connectInstaller('neutral_store', { connectionString: container.connectionString }), state = await holdStoreJobs(client, own[seller], { reason: 'restored', backupAt: new Date().toISOString() });
    // The renewals ran on a later clock than the database has.
    const shift = (sign: '+' | '-') => owner.query(`BEGIN; SET LOCAL session_replication_role=replica;
      UPDATE public.subscriptions SET next_cycle_at=next_cycle_at${sign}interval '4800 hours';
      UPDATE public.subscription_renewal_operations SET scheduled_at=scheduled_at${sign}interval '4800 hours'; COMMIT`);
    await shift('-');
    try { expect((await readHeldJobs(client, own[seller]) as { dueRenewals: object[] }).dueRenewals.filter(row => 'waitsForStock' in row && row.waitsForStock)).toHaveLength(3); }
    finally { await shift('+'); await putBackStoreJobs(client, state); await client.end(); }
    const before = await facts();
    refusedByNobody(await renewal(own[other], { now: () => days(100, 1) }));
    expect(await facts()).toEqual(before);
    await renewal(own[seller], { now: () => days(100, 1) });
    expect(await waiting()).not.toContainEqual(expect.objectContaining({ state: 'waiting' }));
  }, 60_000);
  it('checkout recovery: the other worker signs no reminder', async () => {
    await owner.query("UPDATE public.commerce_orders SET created_at=now()-interval '70 minutes' WHERE id=$1", [unpaid.orderRef]);
    // A reminder also waits until nobody has touched the payment for a quarter of an hour.
    await owner.query(`BEGIN; SET LOCAL session_replication_role=replica;
      UPDATE public.commerce_settlement_intents SET updated_at=now()-interval '70 minutes' WHERE order_id='${unpaid.orderRef}'; COMMIT`);
    const reminders = () => [...mail.values()].filter(record => record.kind === 'checkout_recovery');
    refusedByNobody(await recovery(other));
    expect(reminders()).toEqual([]);
    refusedByNobody(await recovery(seller));
    expect(reminders()).toMatchObject([{ body: expect.stringContaining(own[seller].brand.name) }]);
  }, 60_000);
  it('its paid sales are posted for tax by its own worker only, a renewal by the store of the subscription', async () => {
    const { rows: [renewed] } = await owner.query(`SELECT o.id,${orderOwner('o')} AS owner FROM public.commerce_orders o
      JOIN public.subscription_renewal_operations op ON op.id=o.renewal_operation_id WHERE op.subscription_id=$1`, [active.subscriptionId]);
    expect(renewed).toMatchObject({ owner: `starter-demo:${seller}` });
    const sales = [orders[0]!.orderRef, renewed.id];
    // Only the listing is tested here, so the calculation itself is not needed.
    await owner.query(`BEGIN; SET LOCAL session_replication_role=replica;
      UPDATE public.commerce_orders SET tax_calculation_id=gen_random_uuid() WHERE id IN ('${sales.join("','")}'); COMMIT`);
    // The same two orders also wait for the tax of a refund. Only that answer is replaced, the choice of the store is real.
    const corrections = JSON.stringify(sales.map(orderId => ({ orderId })));
    const pool = { query: (text: string, values?: unknown[]) => runtime.query(text.replace('public.payment_order_refund_corrections($1::uuid)',
      `(SELECT '${corrections}'::jsonb WHERE $1::uuid IS NULL)`), values) } as unknown as Pool;
    const listed = async (id: Id) => { const { unposted, uncorrected } = await postPendingSales(pool, async () => undefined, otherStores(own[id]));
      return [unposted, uncorrected].map(list => list.map(sale => sale.orderRef).sort()); };
    expect(await listed(other)).toEqual([[], []]);
    expect(await listed(seller)).toEqual([[...sales].sort(), [...sales].sort()]);
  }, 60_000);
  it('a configuration that left the registry counts as this store, as before', async () => {
    const kept = configurations[seller];
    delete (configurations as Record<string, unknown>)[seller];
    try { expect(await otherStoreSubscriptions(runtime, own[other])).toBeUndefined(); }
    finally { (configurations as Record<string, unknown>)[seller] = kept; }
  });
});
