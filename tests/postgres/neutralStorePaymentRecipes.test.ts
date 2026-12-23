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
import { createHostedPageAdapter, createHostedPageProvider } from '../helpers/recipeShapedPaymentAdapter.js';
import { closePostgres, dockerAvailable, postgresSetupTimeoutMs, postgresTeardownTimeoutMs, runPostgresContainer, waitForPostgresTcpReady,
  type PostgresContainer } from '../helpers/postgresContainer.js';

let container: PostgresContainer | undefined;
let owner: Pool, migration: Pool, runtime: Pool;
let runtimeUrl = '', directory = '', publicationPassword = '', keyring: Awaited<ReturnType<typeof readQuoteAcceptanceKeyring>>;
const config: StoreConfig = structuredClone(Object.values(configurations)[0]!);
config.renewal.enabled = true;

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

interface Handoff { kind: string; url: string; attemptRef: string }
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
const paymentOf = (address: string) => new URL(address).pathname.slice(1);

describe('a provider with its own payment page', () => {
  it('sells a first subscription to a guest and renews it once', async () => {
    const provider = createHostedPageProvider(), seen: Record<string, unknown>[] = [];
    const adapter = createHostedPageAdapter(provider, { currency: config.market.currency, seen });
    const store = await host(adapter);
    try {
      const created = await buy(store, 'subscription');
      expect(created, JSON.stringify(created)).toMatchObject({ ok: true, value: { status: 'pending_payment', paymentHandoff: { kind: 'redirect' } } });
      const { orderRef, token, paymentHandoff } = created.value, id = paymentOf(paymentHandoff.url);
      expect(seen).toEqual([{ purpose: 'initial', family: 'card', attemptId: paymentHandoff.attemptRef }]);
      const stored = await owner.query(`SELECT a.request_payload::text||a.response_payload::text AS text FROM public.payment_provider_attempts a WHERE a.id=$1`, [paymentHandoff.attemptRef]);
      expect(stored.rows[0].text).not.toContain('pay.example.test');

      // The address again after a reload, and nothing is paid because the buyer came back.
      expect((await store.act('checkout.read', { orderRef, token })).value).toMatchObject({ status: 'pending_payment', paymentHandoff });
      const paid = provider.settle(id);
      const waiting = (await store.act('checkout.read', { orderRef, token })).value;
      expect(waiting).toMatchObject({ status: 'pending_payment', paymentPending: { attemptRef: paymentHandoff.attemptRef } });
      expect(waiting).not.toHaveProperty('paymentHandoff');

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
    const provider = createHostedPageProvider(), store = await host(createHostedPageAdapter(provider, { currency: config.market.currency }));
    try {
      const { value } = await buy(store, 'one_time');
      expect(await store.webhook(provider.settle(paymentOf(value.paymentHandoff.url)))).toBe(200);
      expect(await facts(value.orderRef)).toMatchObject({ status: 'paid', attempts: ['succeeded'], subscriptions: null });
      expect(provider.calls.filter(call => call.op === 'customer')).toEqual([]);
    } finally { await store.close(); }
  }, 60_000);

  it('closes an order whose payment could not start, and the same buyer orders again', async () => {
    const provider = createHostedPageProvider(), store = await host(createHostedPageAdapter(provider, { currency: config.market.currency }));
    const line = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const email = `buyer-${randomUUID()}@example.test`;
      provider.state.customerCallFails = true;
      expect(await buy(store, 'subscription', email)).toMatchObject({ ok: false, code: 'starter_purchase_unavailable' });
      const { rows: [order] } = await owner.query('SELECT o.id FROM public.commerce_orders o JOIN public.clients c ON c.id=o.client_id WHERE c.email=$1', [email]);
      expect(await facts(order.id)).toMatchObject({ status: 'cancelled', attempts: ['failed'], holds: ['released'], subscriptions: null });
      expect(line.mock.calls.map(call => call.join(' ')).filter(text => text.includes('provider_payment_start_failed'))).toEqual([expect.stringContaining('HOSTED_CUSTOMER_FAILED')]);
      provider.state.customerCallFails = false;
      expect(await buy(store, 'subscription', email)).toMatchObject({ ok: true, value: { paymentHandoff: { kind: 'redirect' } } });
    } finally { line.mockRestore(); await store.close(); }
  }, 60_000);

  it.each(['checkout.create', 'resume', 'abandon'] as const)('finishes closing the order through %s when the host stopped halfway', async how => {
    const provider = createHostedPageProvider(), store = await host(createHostedPageAdapter(provider, { currency: config.market.currency }));
    const line = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const email = `buyer-${randomUUID()}@example.test`, key = randomUUID();
      provider.state.customerCallFails = true;
      await owner.query("ALTER TABLE public.commerce_orders ADD CONSTRAINT fixture_close_fault CHECK (status <> 'cancelled') NOT VALID");
      try { expect(await buy(store, 'subscription', email, undefined, key)).toMatchObject({ ok: false }); }
      finally { await owner.query('ALTER TABLE public.commerce_orders DROP CONSTRAINT fixture_close_fault'); }
      const { rows: [order] } = await owner.query('SELECT o.id FROM public.commerce_orders o JOIN public.clients c ON c.id=o.client_id WHERE c.email=$1', [email]);
      expect(await facts(order.id)).toMatchObject({ status: 'pending_payment', attempts: ['processing'], holds: ['held'] });
      const answer = how === 'checkout.create' ? await buy(store, 'subscription', email, undefined, key)
        : await store.act('checkout.continuation', { action: how, locale: config.market.defaultLocale }, key);
      expect(answer).toMatchObject(how === 'abandon' ? { ok: true, value: { abandoned: true } }
        : { ok: false, code: how === 'resume' ? 'starter_checkout_not_payable' : 'starter_purchase_unavailable' });
      expect(await facts(order.id)).toMatchObject({ status: 'cancelled', attempts: ['failed'], holds: ['released'], subscriptions: null });
    } finally { line.mockRestore(); await store.close(); }
  }, 60_000);

  it('finishes several interrupted closings at once', async () => {
    const provider = createHostedPageProvider(), store = await host(createHostedPageAdapter(provider, { currency: config.market.currency }));
    const line = vi.spyOn(console, 'error').mockImplementation(() => {}), keys = Array.from({ length: 6 }, () => randomUUID());
    try {
      provider.state.customerCallFails = true;
      await owner.query("ALTER TABLE public.commerce_orders ADD CONSTRAINT fixture_close_fault CHECK (status <> 'cancelled') NOT VALID");
      try { for (const key of keys) expect(await buy(store, 'subscription', undefined, undefined, key)).toMatchObject({ ok: false }); }
      finally { await owner.query('ALTER TABLE public.commerce_orders DROP CONSTRAINT fixture_close_fault'); }
      const abandon = (key: string) => store.act('checkout.continuation', { action: 'abandon', locale: config.market.defaultLocale }, key);
      // More buyers than the store has connections. Two that release the same stock at once may be asked to repeat.
      const answers = await Promise.all(keys.map(abandon));
      for (const [index, answer] of answers.entries()) {
        if (!answer.ok) expect(answer.code).toBe('starter_purchase_unavailable');
        expect((answer.ok ? answer : await abandon(keys[index]!)).value).toMatchObject({ abandoned: true });
      }
    } finally { line.mockRestore(); await store.close(); }
  }, 60_000);

  it('gives several returning buyers their payment pages at once', async () => {
    const store = await host(createHostedPageAdapter(createHostedPageProvider(), { currency: config.market.currency })), keys = Array.from({ length: 6 }, () => randomUUID());
    try {
      const orders: Value[] = [];
      for (const key of keys) orders.push((await buy(store, 'subscription', undefined, undefined, key)).value);
      const answers = await Promise.all(keys.map(key => store.act('checkout.continuation', { action: 'resume', locale: config.market.defaultLocale }, key)));
      expect(answers.map(answer => answer.value.paymentHandoff)).toEqual(orders.map(order => order.paymentHandoff));
    } finally { await store.close(); }
  }, 60_000);

  it.each<[string, PaymentAdapter['attemptPort']['execute']]>([
    ['the adapter does not know', async () => ({ outcome: { kind: 'attempt', status: 'processing' }, dispatch: { kind: 'unknown' }, diagnostics: {},
      // The adapter's own stored facts must not pass for the platform's proof that nothing was sent.
      persistence: { providerSessionId: null, nextActionKind: null, requestPayload: {}, responsePayload: { dispatchKind: 'notDispatched', refusalCode: 'soft_retryable' }, customerProviderRef: null } })],
    ['the call broke off', async () => { throw new Error('socket hang up'); }],
  ])('waits for the first attempt when nobody knows whether the provider received it: %s', async (_name, execute) => {
    const adapter = createHostedPageAdapter(createHostedPageProvider(), { currency: config.market.currency });
    const store = await host({ ...adapter, attemptPort: { ...adapter.attemptPort, execute } });
    const line = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const email = `buyer-${randomUUID()}@example.test`, key = randomUUID();
      await buy(store, 'one_time', email, undefined, key);
      const again = await buy(store, 'one_time', email, undefined, key);
      expect(again, JSON.stringify(again)).toMatchObject({ ok: true, value: { status: 'pending_payment' } });
      const { orderRef, token } = again.value;
      expect((await store.act('checkout.read', { orderRef, token })).value).toMatchObject({ status: 'pending_payment', paymentPending: { attemptRef: expect.any(String) } });
      expect(await facts(orderRef)).toMatchObject({ status: 'pending_payment', attempts: [expect.stringMatching(/^(created|processing)$/u)], holds: ['held'] });
    } finally { line.mockRestore(); await store.close(); }
  }, 60_000);

  it('passes on no address that is not https or that carries user info', async () => {
    const provider = createHostedPageProvider(), store = await host(createHostedPageAdapter(provider, { currency: config.market.currency }));
    const line = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      for (const address of ['http://pay.example.test/one', 'javascript:alert(1)', 'https://name:secret@pay.example.test/one']) {
        line.mockClear();
        provider.state.address = () => address;
        const answer = await buy(store, 'one_time');
        expect(answer).toMatchObject({ ok: true, value: { status: 'pending_payment' } });
        expect(answer.value).not.toHaveProperty('paymentHandoff');
        expect(line.mock.calls).toContainEqual(['checkout.handoff_refused']);
      }
    } finally { line.mockRestore(); await store.close(); }
  }, 60_000);

  it('asks for a method the page can show, and refuses before an order when there is none', async () => {
    const count = async () => Number((await owner.query('SELECT count(*) FROM public.commerce_orders')).rows[0].count);
    for (const [families, mode, expected, readback = 'supported'] of [
      [['wallet'], 'one_time', 'wallet'], [['bank-redirect'], 'one_time', 'bank-redirect'],
      [['bank-redirect'], 'subscription', null], [['ach'], 'one_time', null],
      // Without a readback the store could not give the address again.
      [['card'], 'one_time', null, 'unsupported'],
    ] as const) {
      const provider = createHostedPageProvider(), seen: Record<string, unknown>[] = [];
      const adapter = createHostedPageAdapter(provider, { currency: config.market.currency, seen,
        captureFlows: [{ kind: 'hosted_checkout', handoff: 'redirect', methodFamilies: families }] });
      const store = await host({ ...adapter, capabilities: { ...adapter.capabilities, readback } });
      try {
        const before = await count();
        if (expected) {
          expect(await buy(store, mode)).toMatchObject({ ok: true });
          expect(seen.map(input => input.family)).toEqual([expected]);
        } else {
          expect(await store.act('offer.validate', purchase(mode))).toMatchObject({ ok: false, code: 'purchase_mode_unavailable' });
          expect(await count()).toBe(before);
        }
      } finally { await store.close(); }
    }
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
    const provider = createHostedPageProvider(), adapter = createHostedPageAdapter(provider, { currency: config.market.currency });
    const store = await host(adapter);
    try {
      const { value } = await buy(store, 'subscription');
      const event = provider.settle(paymentOf(value.paymentHandoff.url), 'paid', new Date(Date.now() - (cadence + 5) * day));
      const before = Date.now();
      expect(await store.webhook(event)).toBe(200);
      const [started] = await dates(value.orderRef);
      expect(started!.next_cycle_at.getTime()).toBeGreaterThanOrEqual(before + cadence * day);
      expect(started!.next_cycle_at.getTime()).toBeLessThanOrEqual(Date.now() + cadence * day);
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
    const provider = createHostedPageProvider(), store = await host(createHostedPageAdapter(provider, { currency: config.market.currency }));
    try {
      const { value } = await buy(store, 'subscription');
      const paidAt = new Date(Date.now() - cadence * day + 3_600_000);
      expect(await store.webhook(provider.settle(paymentOf(value.paymentHandoff.url), 'paid', paidAt))).toBe(200);
      expect((await dates(value.orderRef)).map(row => row.next_cycle_at.getTime())).toEqual([paidAt.getTime() + cadence * day]);
    } finally { await store.close(); }
  }, 60_000);

  it('counts from the try that completes the start, not from an earlier one that failed', async () => {
    const provider = createHostedPageProvider(), store = await host(createHostedPageAdapter(provider, { currency: config.market.currency }));
    const line = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const { value } = await buy(store, 'subscription');
      const event = provider.settle(paymentOf(value.paymentHandoff.url), 'paid', new Date(Date.now() - (cadence + 5) * day));
      expect(await interrupted(() => store.webhook(event), 'subscription_renewal_terms')).toBe(503);
      // A day passes before the provider repeats the event.
      const [failed] = await dates(value.orderRef);
      await owner.query("UPDATE public.subscriptions SET next_cycle_at=next_cycle_at-interval '1 day' WHERE id=$1", [failed!.id]);
      const before = Date.now();
      expect(await store.webhook(event)).toBe(200);
      const [started] = await dates(value.orderRef);
      expect(started!.next_cycle_at.getTime()).toBeGreaterThanOrEqual(before + cadence * day);
    } finally { line.mockRestore(); await store.close(); }
  }, 60_000);

  it.each(['subscription_terms_acceptances', 'subscription_renewal_terms'])('counts from the start when a lock on %s outlasts the renewal date', async table => {
    const provider = createHostedPageProvider(), store = await host(createHostedPageAdapter(provider, { currency: config.market.currency }));
    const locker = await owner.connect();
    try {
      const { value } = await buy(store, 'subscription');
      const due = Date.now() + 2500, event = provider.settle(paymentOf(value.paymentHandoff.url), 'paid', new Date(due - cadence * day));
      await locker.query('BEGIN');
      await locker.query(`LOCK TABLE public.${table} IN SHARE MODE`);
      const delivered = store.webhook(event);
      await vi.waitFor(async () => expect((await locker.query('SELECT 1 FROM pg_locks WHERE NOT granted AND relation=$1::regclass', [`public.${table}`])).rowCount).toBe(1), { timeout: 2000 });
      expect(Date.now()).toBeLessThan(due);
      await new Promise(done => setTimeout(done, due + 300 - Date.now()));
      const before = Date.now();
      await locker.query('COMMIT');
      expect(await delivered).toBe(200);
      const [started] = await dates(value.orderRef);
      expect(started!.next_cycle_at.getTime()).toBeGreaterThanOrEqual(before + cadence * day);
    } finally { locker.release(true); await store.close(); }
  }, 60_000);

  it('compares calendar days, as the first date was counted, also over a clock change', async () => {
    const provider = createHostedPageProvider(), store = await host(createHostedPageAdapter(provider, { currency: config.market.currency }));
    const line = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const { value } = await buy(store, 'subscription');
      const paidAt = new Date(Date.now() - cadence * day - 1_800_000), event = provider.settle(paymentOf(value.paymentHandoff.url), 'paid', paidAt);
      // A zone whose clocks go back between the payment and now: the first date is an hour later than the same number of 24-hour days.
      const { rows: [{ name: database }] } = await owner.query('SELECT current_database() AS name');
      const rule = (at: Date) => `M${at.getUTCMonth() + 1}.${Math.min(4, Math.ceil(at.getUTCDate() / 7))}.${at.getUTCDay()}`;
      const [forward, back] = [90, 10].map(days => rule(new Date(Date.now() - days * day)));
      await owner.query(`ALTER DATABASE "${database}" SET timezone TO 'AAA0BBB-1,${forward},${back}'`);
      const shifted = await host(createHostedPageAdapter(provider, { currency: config.market.currency }));
      try {
        expect(await shifted.webhook(event)).toBe(200);
        expect((await dates(value.orderRef)).map(row => row.next_cycle_at.getTime())).toEqual([paidAt.getTime() + cadence * day + 3_600_000]);
      } finally { await shifted.close(); await owner.query(`ALTER DATABASE "${database}" RESET timezone`); }
    } finally { line.mockRestore(); await store.close(); }
  }, 60_000);

  it('counts from the repair when an interrupted start is completed after the renewal date', async () => {
    const store = await host();
    try {
      const { value } = await buy(store, 'subscription');
      await interrupted(() => store.act('payment.simulate', { orderRef: value.orderRef, token: value.token, outcome: 'captured' }));
      const [created] = await dates(value.orderRef);
      await owner.query("UPDATE public.subscriptions SET next_cycle_at=now()-interval '2 days' WHERE id=$1", [created!.id]);
      const before = Date.now();
      expect(await repairPaidActivation(runtime, config, value.orderRef)).toEqual({ renewalAttachment: 'complete', subscriptionId: created!.id });
      const [started, ...others] = await dates(value.orderRef);
      expect(others).toEqual([]);
      expect(started!.next_cycle_at.getTime()).toBeGreaterThanOrEqual(before + cadence * day);
    } finally { await store.close(); }
  }, 60_000);

  it('moves only the groups whose own date has passed, and never one that runs already', async () => {
    const grouped = structuredClone(config);
    Object.assign(grouped.offer, { purchaseSelectionVersion: 2, independentRenewals: true });
    // Groups cannot carry the demonstration's first-order promotion.
    grouped.quote.acquisition.enabled = false;
    await asOwner('DELETE FROM public.commerce_promotion_definitions');
    await owner.query("SELECT public.subscription_delivery_alignment_set_mode('auto_align')");
    const store = await host(undefined, grouped);
    try {
      const [short, long] = [28, 56], quantity = Math.max(1, config.offer.minUnits);
      const { value } = await buy(store, 'subscription', undefined, { schemaVersion: 2, configuration: config.id,
        subscription: { offerVersion: 'classic', cadenceDays: short, groups: [{ cadenceDays: short, lineKeys: ['short'] }, { cadenceDays: long, lineKeys: ['long'] }] },
        lines: ['short', 'long'].map((lineKey, index) => ({ sku: config.offer.products[index]!.sku, quantity, lineKey, mode: 'subscription' })) });
      await interrupted(() => store.act('payment.simulate', { orderRef: value.orderRef, token: value.token, outcome: 'captured' }));
      expect(await dates(value.orderRef)).toEqual([]);
      const paidAt: Date = (await asOwner("UPDATE public.commerce_settlement_intents SET settled_at=now()-interval '30 days' WHERE order_id=$1 RETURNING settled_at",
        [value.orderRef])).rows[0].settled_at;
      const before = Date.now();
      expect(await repairPaidActivation(runtime, grouped, value.orderRef)).toMatchObject({ renewalAttachment: 'complete' });
      const started = await dates(value.orderRef);
      expect(started.map(row => row.cadence_days)).toEqual([short, long]);
      expect(started[0]!.next_cycle_at.getTime()).toBeGreaterThanOrEqual(before + short * day);
      expect(started[1]!.next_cycle_at.getTime()).toBe(paidAt.getTime() + long * day);

      await owner.query("UPDATE public.subscriptions SET next_cycle_at=now()-interval '1 minute' WHERE id=$1", [started[0]!.id]);
      const running = await dates(value.orderRef);
      expect(await repairPaidActivation(runtime, grouped, value.orderRef)).toMatchObject({ renewalAttachment: 'complete' });
      expect(await dates(value.orderRef)).toEqual(running);
    } finally { await store.close(); }
  }, 60_000);
});
