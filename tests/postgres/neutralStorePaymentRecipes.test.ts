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

  it('closes an unsent payment that the adapter reports as waiting for the buyer', async () => {
    const adapter = createHostedPageAdapter(createHostedPageProvider(), { currency: config.market.currency }), reason = { code: 'soft_retryable' as const, hints: [] };
    const store = await host({ ...adapter, attemptPort: { ...adapter.attemptPort, execute: async () => ({ outcome: { kind: 'attempt', status: 'requires_action' },
      dispatch: { kind: 'notDispatched', evidence: { exact: true, phase: 'before-dispatch', reason } }, diagnostics: {} }) } });
    const line = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      for (const interrupted of [false, true]) {
        const email = `buyer-${randomUUID()}@example.test`, key = randomUUID();
        if (interrupted) await owner.query("ALTER TABLE public.commerce_orders ADD CONSTRAINT fixture_close_fault CHECK (status <> 'cancelled') NOT VALID");
        try { expect(await buy(store, 'one_time', email, undefined, key)).toMatchObject({ ok: false }); }
        finally { await owner.query('ALTER TABLE public.commerce_orders DROP CONSTRAINT IF EXISTS fixture_close_fault'); }
        const { rows: [order] } = await owner.query('SELECT o.id FROM public.commerce_orders o JOIN public.clients c ON c.id=o.client_id WHERE c.email=$1', [email]);
        if (interrupted) {
          expect(await facts(order.id)).toMatchObject({ status: 'pending_payment', attempts: ['requires_action'], holds: ['held'] });
          await store.act('checkout.continuation', { action: 'resume', locale: config.market.defaultLocale }, key);
        }
        expect(await facts(order.id)).toMatchObject({ status: 'cancelled', attempts: ['failed'], holds: ['released'] });
      }
    } finally { line.mockRestore(); await store.close(); }
  }, 60_000);

  it('keeps an order open when only the facts its adapter stored before the upgrade say that nothing was sent', async () => {
    const adapter = createHostedPageAdapter(createHostedPageProvider(), { currency: config.market.currency }), key = randomUUID();
    const store = await host({ ...adapter, attemptPort: { ...adapter.attemptPort, execute: async () => ({ outcome: { kind: 'attempt', status: 'processing' }, dispatch: { kind: 'unknown' }, diagnostics: {} }) } });
    try {
      const { orderRef } = (await buy(store, 'one_time', undefined, undefined, key)).value;
      // The base stored the adapter's own payload unchanged.
      const { rowCount } = await owner.query(`UPDATE public.payment_provider_attempts SET response_payload='{"dispatchKind":"notDispatched","refusalCode":"soft_retryable","openlupNotSent":{"code":"soft_retryable"}}'
        WHERE settlement_intent_id IN (SELECT id FROM public.commerce_settlement_intents WHERE order_id=$1)`, [orderRef]);
      expect(rowCount).toBe(1);
      expect(await store.act('checkout.continuation', { action: 'resume', locale: config.market.defaultLocale }, key)).toMatchObject({ ok: true });
      expect(await facts(orderRef)).toMatchObject({ status: 'pending_payment', attempts: ['processing'], holds: ['held'] });
    } finally { await store.close(); }
  }, 60_000);

  it('links the page again after a decline that the buyer can repeat there', async () => {
    const provider = createHostedPageProvider(), adapter = createHostedPageAdapter(provider, { currency: config.market.currency }), key = randomUUID();
    let repeatable = true;
    const store = await host({ ...adapter, readbackPort: { ...adapter.readbackPort, readPayment: async input => {
      const read = await adapter.readbackPort.readPayment(input);
      return read.kind === 'failed' && repeatable ? { ...read, handoff: { kind: 'redirect', url: provider.state.address(input.identity.providerPaymentRef!) } } : read;
    } } });
    try {
      const { value: { orderRef, token, paymentHandoff } } = await buy(store, 'one_time', undefined, undefined, key);
      expect(await store.webhook(provider.settle(paymentOf(paymentHandoff.url), 'failed'))).toBe(200);
      const resume = () => store.act('checkout.continuation', { action: 'resume', locale: config.market.defaultLocale }, key);
      expect((await store.act('checkout.read', { orderRef, token })).value.paymentHandoff).toEqual(paymentHandoff);
      expect((await resume()).value.paymentHandoff).toEqual(paymentHandoff);
      repeatable = false;
      expect((await resume()).value).not.toHaveProperty('paymentHandoff');
    } finally { await store.close(); }
  }, 60_000);

  it('links no page that the provider read for another payment', async () => {
    const provider = createHostedPageProvider(), adapter = createHostedPageAdapter(provider, { currency: config.market.currency }), key = randomUUID();
    let other = '';
    const store = await host({ ...adapter, readbackPort: { ...adapter.readbackPort, readPayment: input => {
      // Also an adapter that changes the identity it was given must not pass.
      if (other) Object.assign(input.identity, { providerPaymentRef: other });
      return adapter.readbackPort.readPayment(input);
    } } });
    const resume = () => store.act('checkout.continuation', { action: 'resume', locale: config.market.defaultLocale }, key);
    try {
      const mine = await buy(store, 'one_time', undefined, undefined, key), theirs = await buy(store, 'one_time');
      expect((await resume()).value.paymentHandoff).toEqual(mine.value.paymentHandoff);
      other = paymentOf(theirs.value.paymentHandoff.url);
      const answer = await resume();
      expect(answer).toMatchObject({ ok: true });
      expect(answer.value).not.toHaveProperty('paymentHandoff');
    } finally { await store.close(); }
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

  it('settles a payment while the provider is slow to answer several returning buyers', async () => {
    const provider = createHostedPageProvider(), adapter = createHostedPageAdapter(provider, { currency: config.market.currency });
    let answer = () => {}, waiting = 0;
    const held = new Promise<void>(done => { answer = done; });
    const store = await host({ ...adapter, readbackPort: { ...adapter.readbackPort, readPayment: async input => { waiting += 1; await held; return adapter.readbackPort.readPayment(input); } } });
    const keys = Array.from({ length: 4 }, () => randomUUID());
    try {
      for (const key of keys) await buy(store, 'one_time', undefined, undefined, key);
      const { value: paid } = await buy(store, 'one_time');
      const resumed = keys.map(key => store.act('checkout.continuation', { action: 'resume', locale: config.market.defaultLocale }, key));
      await vi.waitFor(() => expect(waiting).toBe(keys.length), { timeout: 10_000 });
      expect(await Promise.race([store.webhook(provider.settle(paymentOf(paid.paymentHandoff.url))), new Promise(done => setTimeout(done, 10_000, 'no connection'))])).toBe(200);
      answer();
      expect((await Promise.all(resumed)).map(result => result.value.paymentHandoff.kind)).toEqual(keys.map(() => 'redirect'));
    } finally { answer(); await store.close(); }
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
      persistence: { providerSessionId: null, nextActionKind: null, requestPayload: {}, responsePayload: { dispatchKind: 'notDispatched', refusalCode: 'soft_retryable', openlupNotSent: { code: 'soft_retryable' } }, customerProviderRef: null } })],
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
          const bought = await buy(store, mode);
          expect(bought, JSON.stringify(bought)).toMatchObject({ ok: true });
          expect(seen.map(input => input.family)).toEqual([expected]);
        } else {
          expect(await store.act('offer.validate', purchase(mode))).toMatchObject({ ok: false, code: 'purchase_mode_unavailable' });
          expect(await count()).toBe(before);
        }
      } finally { await store.close(); }
    }
  }, 60_000);
});
