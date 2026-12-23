import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createPlatformPostgresMigrationRunner, qualifiedPostgresStartupOptions } from '@openlup/platform/migrations';
import { createPostgresProviderPaymentRail, type PostgresProviderPaymentRail } from '@openlup/platform/payments';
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
async function host(paymentAdapter?: PaymentAdapter, store = config, rail?: NonNullable<Parameters<typeof composeNativeBindings>[5]>) {
  const server: Server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as { port: number };
  const bindings = await composeNativeBindings(runtimeUrl, createOriginPolicy(store, port), store, keyring, publicationPassword,
    { captureDirectory: join(directory, `mail-${port}`), ...(paymentAdapter ? { paymentAdapter, paymentRailMode: 'test' as const } : {}), ...rail });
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
const orderOf = async (email: string): Promise<string> => (await owner.query('SELECT o.id FROM public.commerce_orders o JOIN public.clients c ON c.id=o.client_id WHERE c.email=$1', [email])).rows[0].id;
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
    const provider = createCardFormProvider(), adapter = createCardFormAdapter(provider, { currency: config.market.currency });
    const store = await host({ ...adapter, verifyPort: { ...adapter.verifyPort, verifyAndNormalize: async input => {
      const evidence = await adapter.verifyPort.verifyAndNormalize(input);
      return evidence.kind === 'money' && !named ? { ...evidence, intentRef: null } : evidence;
    } } });
    try {
      const { value } = await buy(store, 'subscription');
      const paid = provider.settle(paymentOf(value.paymentHandoff));
      expect(await store.webhook(paid)).toBe(503);
      expect(await facts(value.orderRef)).toMatchObject({ status: 'pending_payment', subscriptions: null });
      named = true;
      expect(await store.webhook(paid)).toBe(200);
      expect(await facts(value.orderRef)).toMatchObject({ status: 'paid', attempts: ['succeeded'], subscriptions: ['active'] });
    } finally { await store.close(); }
  }, 60_000);

  it.each<[string, PaymentAdapter['attemptPort']['execute'] | null]>([
    ['the customer call fails', null],
    ['the adapter also reports a payment that waits for the buyer', async () => ({ outcome: { kind: 'attempt', status: 'requires_action' },
      dispatch: { kind: 'notDispatched', evidence: { exact: true, phase: 'before-dispatch', reason: { code: 'soft_retryable', hints: [] } } }, diagnostics: {} })],
  ])('expires an order of which the provider received nothing, and the same buyer orders again: %s', async (_name, execute) => {
    const provider = createCardFormProvider(), adapter = createCardFormAdapter(provider, { currency: config.market.currency });
    const store = await host({ ...adapter, attemptPort: { ...adapter.attemptPort, execute: input => (provider.state.customerCallFails && execute ? execute : adapter.attemptPort.execute)(input) } });
    try {
      const email = `buyer-${randomUUID()}@example.test`, key = randomUUID();
      provider.state.customerCallFails = true;
      expect(await buy(store, 'subscription', email, undefined, key)).toMatchObject({ ok: false, code: 'starter_checkout_not_payable' });
      const id = await orderOf(email);
      expect(await facts(id)).toMatchObject({ status: 'expired', attempts: ['expired'], holds: ['released'], subscriptions: null });
      // Nobody declined this payment, so the buyer gets no mail about a decline.
      expect((await owner.query("SELECT 1 FROM public.outbox_events WHERE event_type='commerce.payment.failed' AND aggregate_id=$1", [id])).rowCount).toBe(0);
      expect(await store.act('checkout.continuation', { action: 'resume', locale: config.market.defaultLocale }, key)).toMatchObject({ ok: false });
      provider.state.customerCallFails = false;
      expect(await buy(store, 'subscription', email)).toMatchObject({ ok: true, value: { paymentHandoff: { kind: 'client-confirmed' } } });
    } finally { await store.close(); }
  }, 60_000);

  it.each([
    ['drops the option', (rail: PostgresProviderPaymentRail) => (request => rail.execute(request)) as PostgresProviderPaymentRail['execute'], 'processing'],
    ['only names its own attempt expired', (rail: PostgresProviderPaymentRail) => (async request => {
      const result = await rail.execute(request);
      return { ...result, attempt: { ...result.attempt, status: 'expired' } };
    }) as PostgresProviderPaymentRail['execute'], 'processing'],
  ] as const)('keeps the order open when a host rail %s', async (_name, execute, attempt) => {
    const provider = createCardFormProvider(), adapter = createCardFormAdapter(provider, { currency: config.market.currency });
    const rail = createPostgresProviderPaymentRail({ executor: runtime, adapter, mode: 'test', truth: config.purchase.sandbox,
      resolveMethodOwner: async () => null, resolveSavedMethodOwner: async () => null });
    const store = await host(undefined, config, { paymentRail: { ...rail, execute: execute(rail) } });
    try {
      const email = `buyer-${randomUUID()}@example.test`;
      provider.state.customerCallFails = true;
      expect(await buy(store, 'subscription', email)).toMatchObject({ ok: true, value: { status: 'pending_payment' } });
      expect(await facts(await orderOf(email))).toMatchObject({ status: 'pending_payment', attempts: [attempt], holds: ['held'] });
    } finally { await store.close(); }
  }, 60_000);

  it('saves nothing when the order cannot expire, and then waits as for a lost answer', async () => {
    const provider = createCardFormProvider(), store = await host(createCardFormAdapter(provider, { currency: config.market.currency }));
    try {
      const email = `buyer-${randomUUID()}@example.test`, key = randomUUID();
      provider.state.customerCallFails = true;
      await owner.query("ALTER TABLE public.commerce_orders ADD CONSTRAINT fixture_close_fault CHECK (status <> 'expired') NOT VALID");
      try { expect(await buy(store, 'subscription', email, undefined, key)).toMatchObject({ ok: false }); }
      finally { await owner.query('ALTER TABLE public.commerce_orders DROP CONSTRAINT fixture_close_fault'); }
      const id = await orderOf(email);
      expect(await facts(id)).toMatchObject({ status: 'pending_payment', attempts: ['created'], holds: ['held'] });
      provider.state.customerCallFails = false;
      expect(await buy(store, 'subscription', email, undefined, key)).toMatchObject({ ok: true, value: { status: 'pending_payment' } });
      expect(provider.payments.size).toBe(0);
    } finally { await store.close(); }
  }, 60_000);

  it('refuses before an order what the mounted adapter cannot sell, and tells the owner why', async () => {
    const count = async () => Number((await owner.query('SELECT count(*) FROM public.commerce_orders')).rows[0].count);
    const line = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const page = [{ kind: 'hosted_checkout', handoff: 'redirect', methodFamilies: ['card'] }] as const;
    const wallet = [{ kind: 'wallet_payment', handoff: 'client-confirmed', methodFamilies: ['wallet'] }] as const;
    const form = 'Payment adapter "card-form" cannot sell in this store: it declares no card form for the checkout page.';
    const renewal = 'Payment adapter "card-form" cannot sell subscriptions in this store, only one-time orders: it cannot charge a saved card for a renewal.';
    try {
      // Valid quotes from a host that can sell, so that only the adapter decides below.
      const seller = await host(createCardFormAdapter(createCardFormProvider(), { currency: config.market.currency }));
      const ready: Record<string, object> = {};
      for (const mode of ['one_time', 'subscription'] as const) {
        const details = purchase(mode), { value } = await seller.act('offer.validate', details);
        ready[mode] = { ...details, ...value.renewalNotice, quoteAcceptance: value.quoteAcceptance, expectedTotal: value.expectedTotal };
      }
      await seller.close();
      for (const [captureFlows, unattended, currency, sold, message] of [
        [page, 'supported', config.market.currency, [], form], [wallet, 'supported', config.market.currency, [], form],
        [undefined, 'supported', 'ZZZ', [], `Payment adapter "card-form" cannot sell in this store: it does not support ${config.market.currency}.`],
        [undefined, 'unsupported', config.market.currency, ['one_time'], renewal],
        [undefined, 'supported', config.market.currency, ['one_time', 'subscription'], undefined],
        // An adapter that lists no currency is not checked, as before.
        [undefined, 'supported', undefined, ['one_time', 'subscription'], undefined],
      ] as const) {
        line.mockClear();
        const provider = createCardFormProvider();
        const adapter = createCardFormAdapter(provider, { currency: currency ?? config.market.currency, ...(captureFlows ? { captureFlows } : {}) });
        const store = await host({ ...adapter, capabilities: { ...adapter.capabilities, unattended, ...(currency ? {} : { supportedCurrencies: [] }) } });
        try {
          expect(line.mock.calls.map(([text]) => String(text)).filter(text => text.startsWith('Payment adapter'))).toEqual(message ? [message] : []);
          for (const mode of ['one_time', 'subscription'] as const) {
            const before = await count(), called = provider.calls.length;
            if ((sold as readonly string[]).includes(mode)) { expect(await buy(store, mode)).toMatchObject({ ok: true }); continue; }
            expect(await store.act('offer.validate', purchase(mode))).toMatchObject({ ok: false, code: 'purchase_mode_unavailable' });
            expect(await store.act('checkout.create', ready[mode])).toMatchObject({ ok: false, code: 'purchase_mode_unavailable' });
            expect(await count()).toBe(before);
            expect(provider.calls).toHaveLength(called);
          }
        } finally { await store.close(); }
      }
    } finally { line.mockRestore(); }
  }, 120_000);
});
