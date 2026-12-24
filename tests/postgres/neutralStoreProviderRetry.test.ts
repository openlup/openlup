import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Pool } from 'pg';
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import { createPlatformPostgresMigrationRunner, qualifiedPostgresStartupOptions } from '@openlup/platform/migrations';
import type { PaymentAdapter } from '@openlup/platform/payments/contracts';
import { applyDemoSeed, demonstrationMarker, provisionDemonstrationPublicationPassword } from '../../examples/neutral-store/installation/install.ts';
import { composeCardSetup } from '../../examples/neutral-store/host/account-card.ts';
import { composeAuthenticatedRecovery } from '../../examples/neutral-store/host/authenticated-recovery.ts';
import { readStarterCatalogueRules } from '../../examples/neutral-store/host/editor-catalogue.ts';
import { composeNativeBindings } from '../../examples/neutral-store/host/native-composition.ts';
import { composeOperatorRecovery } from '../../examples/neutral-store/host/operator-recovery.ts';
import { createOriginPolicy } from '../../examples/neutral-store/host/origin-policy.ts';
import { createPrivateCapture } from '../../examples/neutral-store/host/private-capture.ts';
import { createCardPaymentIntentClient, openTestProvider } from '../../examples/neutral-store/host/provider-transport.ts';
import { readQuoteAcceptanceKeyring } from '../../examples/neutral-store/host/quote-secret.ts';
import { recordRenewalPayment, runScheduledCare, runScheduledRenewal } from '../../examples/neutral-store/host/scheduled-renewal.ts';
import { readRecoveryCase } from '../../examples/neutral-store/host/renewal-review.ts';
import { createApplication } from '../../examples/neutral-store/host/server.ts';
import { countUnconfirmedRenewals, readExceptions } from '../../examples/neutral-store/host/support-exceptions.ts';
import { referenceCardProvider } from '../../examples/neutral-store/host/us-exclusive-tax.ts';
import { configurations } from '../../examples/neutral-store/owned/store.config.ts';
import type { StoreConfig } from '../../examples/neutral-store/shared/config.ts';
import { createCardFormAdapter, createCardFormProvider } from '../helpers/recipeShapedPaymentAdapter.js';
import { closePostgres, dockerAvailable, postgresSetupTimeoutMs, postgresTeardownTimeoutMs, runPostgresContainer, waitForPostgresTcpReady,
  type PostgresContainer } from '../helpers/postgresContainer.js';

const { default: sdk } = await import(referenceCardProvider) as { default: { HttpClientResponse: new (status: number, headers: object) => object } };
const { createStripePaymentAdapter } = await import(`@openlup/platform/payments/${referenceCardProvider}`) as { createStripePaymentAdapter(options: object): PaymentAdapter };
let container: PostgresContainer | undefined;
let owner: Pool, migration: Pool, runtime: Pool;
let runtimeUrl = '', directory = '', publicationPassword = '', keyring: Awaited<ReturnType<typeof readQuoteAcceptanceKeyring>>;
const config: StoreConfig = structuredClone(Object.values(configurations)[0]!);
config.renewal.enabled = true;
// Every buyer of this file has the same address.
config.purchase.attemptLimits.maxPerRequester = 500;

beforeAll(async () => {
  if (!await dockerAvailable()) throw new Error('Provider retry proof requires Docker PostgreSQL');
  container = await runPostgresContainer({ name: `starter-provider-retry-${process.pid}`, database: 'neutral_store', password: 'synthetic-conformance' });
  if (!await waitForPostgresTcpReady(container.connectionString)) throw new Error('Provider retry PostgreSQL unavailable');
  owner = new Pool({ connectionString: container.connectionString });
  for (const role of ['starter_runtime', 'starter_restore']) await owner.query(`CREATE ROLE ${role} LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD 'synthetic-conformance'`);
  const installation = { generation: 'qualified-v2', roleMode: 'installer-managed', bootstrapLogin: 'postgres',
    migrationLogin: 'postgres', runtimeLogin: 'starter_runtime', restoreLogin: 'starter_restore' } as const;
  migration = new Pool({ connectionString: container.connectionString, options: qualifiedPostgresStartupOptions(installation) });
  await createPlatformPostgresMigrationRunner({ connectionString: container.connectionString }, { installation, poolFactory: () => migration }).apply();
  await owner.query(`COMMENT ON DATABASE neutral_store IS '${demonstrationMarker}'`);
  await applyDemoSeed(config, { connection: owner, installRole: 'postgres', runtimeRole: 'starter_runtime',
    catalogueRules: readStarterCatalogueRules(), close: async () => {} });
  directory = await mkdtemp(join(tmpdir(), 'starter-provider-retry-'));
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
// A subscription of one case must not take part in the runs of the next one.
afterEach(async () => {
  await owner?.query('DROP TRIGGER IF EXISTS between_check_and_call ON public.subscription_retry_receipts');
  await owner?.query("UPDATE public.subscriptions SET status='paused' WHERE status='active'");
});
afterAll(async () => {
  if (directory) await rm(directory, { recursive: true, force: true });
  await closePostgres(container, [owner, migration, runtime].filter(Boolean));
}, postgresTeardownTimeoutMs);

interface Value { orderRef: string; token: string; quoteAcceptance: string; expectedTotal: unknown; renewalNotice?: object; paymentHandoff?: { clientSecret: string } }
type Answer = { ok: boolean; code?: string; value: Value };

/** The real starter host over HTTP with one mounted adapter, or with the sandbox payment. */
async function host(paymentAdapter?: PaymentAdapter) {
  const server: Server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as { port: number };
  const bindings = await composeNativeBindings(runtimeUrl, createOriginPolicy(config, port), config, keyring, publicationPassword,
    { captureDirectory: join(directory, `mail-${port}`), ...(paymentAdapter ? { paymentAdapter, paymentRailMode: 'test' as const } : {}) });
  server.on('request', createApplication(bindings, config, port).listeners('request')[0] as Parameters<Server['on']>[1]);
  const base = `http://127.0.0.1:${port}`;
  const act = async (operation: string, data: unknown): Promise<Answer> => (await fetch(`${base}/api/actions/${operation}`, {
    method: 'POST', body: JSON.stringify(data),
    headers: { Origin: base, 'content-type': 'application/json', 'X-Starter-Request': '1', 'Idempotency-Key': randomUUID() } })).json() as Promise<Answer>;
  return {
    act,
    /** An action for a signed-in customer, below the HTTP sign-in. */
    as: (operation: string, client: { id: string; principal_id: string }, data: object) => bindings.actions[operation]!({ ...data },
      { actor: { customerRef: client.id, principalRef: client.principal_id }, config, commandKey: randomUUID() } as never) as Promise<{ ok: boolean; value: Record<string, unknown> }>,
    webhook: async (event: { body: string; headers: Record<string, string> }) =>
      (await fetch(`${base}/api/webhooks/${paymentAdapter!.capabilities.providerKind}`, { method: 'POST', ...event })).status,
    async close() { server.closeAllConnections(); await new Promise(done => server.close(done)); await bindings.close(); },
  };
}
type Store = Awaited<ReturnType<typeof host>>;

async function buy(store: Store, email = `buyer-${randomUUID()}@example.test`) {
  const details = { email, locale: config.market.defaultLocale, configuration: config.id,
    acquisitionCapability: 'subscription-acquisition.v1', country: config.market.country, termsAccepted: true, termsRevision: config.legal.revision,
    firstName: 'Example', lastName: 'Buyer', phone: '000000000', line1: '1 Example Lane', city: 'Example City', postalCode: '00-001',
    cart: { schemaVersion: 1, configuration: config.id, mode: 'subscription', cadenceDays: config.offer.defaultCadenceDays,
      lines: [{ sku: config.offer.products[0]!.sku, quantity: Math.max(1, config.offer.minUnits) }] } };
  const quote = await store.act('offer.validate', details);
  expect(quote, JSON.stringify(quote)).toMatchObject({ ok: true });
  const order = await store.act('checkout.create', { ...details, ...quote.value.renewalNotice,
    quoteAcceptance: quote.value.quoteAcceptance, expectedTotal: quote.value.expectedTotal });
  expect(order, JSON.stringify(order)).toMatchObject({ ok: true });
  return order.value;
}

const secret = 'synthetic-signature', account = 'acct_OwnerSample01', hour = 3_600_000;
const expired = { type: 'card_error', code: 'card_declined', decline_code: 'expired_card' };
const insufficient = { type: 'card_error', code: 'card_declined', decline_code: 'insufficient_funds' };
interface Row { id: string; status: string; amount: number; amount_received: number; currency: string; customer: string | null;
  payment_method: string | null; metadata: Record<string, string>; setup_future_usage: string | null; off: boolean; last_payment_error?: object; latest_charge: string | { id: string; created: number } | null }

/** The provider at its HTTP boundary. The real transport, SDK client and card adapter run above it. */
function cardProvider() {
  const intents: Row[] = [];
  const state: { renewal: 'declined' | 'processing' | 'succeeded' | 'lost'; before?: (call: 'create' | 'read' | 'cancel', row?: Row) => void;
    /** Runs after the provider has the payment and before its reply arrives. It can change the reply. */
    reply?: (row: Row) => Promise<Row>; decline: { type: string; code: string; decline_code?: string } } = { renewal: 'declined', decline: insufficient };
  const reply = (body: object, status = 200) => Object.assign(new sdk.HttpClientResponse(status, {}), { toJSON: async () => structuredClone(body), getRawResponse: () => ({}) });
  const shown = (row: Row) => reply({ ...row, object: 'payment_intent', client_secret: `${row.id}_secret` });
  const http = async (_host: string, _port: string, path: string, method: string, _headers: object, data?: string) => {
    if (path === '/v1/account') return reply({ object: 'account', id: account });
    if (path === '/v1/balance') return reply({ object: 'balance', livemode: false });
    if (path === '/v1/customers') return reply({ id: `cus_${randomUUID().replaceAll('-', '')}`, object: 'customer' });
    if (method === 'POST' && path === '/v1/payment_intents') {
      state.before?.('create');
      const form = new URLSearchParams(data ?? '');
      const row: Row = { id: `pi_${randomUUID().replaceAll('-', '')}`, status: 'requires_payment_method', amount: Number(form.get('amount')),
        amount_received: 0, currency: form.get('currency')!, customer: form.get('customer'), payment_method: form.get('payment_method'),
        metadata: Object.fromEntries([...form].flatMap(([key, value]) => key.startsWith('metadata[') ? [[key.slice(9, -1), value]] : [])),
        setup_future_usage: form.get('setup_future_usage'), off: form.get('off_session') === 'true', latest_charge: null };
      intents.push(row);
      if (!row.off) return shown(row);
      if (state.renewal === 'lost') throw new Error('synthetic lost reply');
      if (state.renewal === 'declined') {
        row.last_payment_error = state.decline;
        return reply({ error: { ...state.decline, message: 'synthetic', payment_intent: row } }, 402);
      }
      row.status = state.renewal;
      if (row.status === 'succeeded') Object.assign(row, { amount_received: row.amount, latest_charge: 'ch_renewal' });
      return shown(await state.reply?.(row) ?? row);
    }
    const [, id, verb] = /^\/v1\/payment_intents\/([^/?]+)(?:\/(\w+))?/u.exec(path) ?? [];
    const row = intents.find(item => item.id === id)!;
    state.before?.(verb === 'cancel' ? 'cancel' : 'read', row);
    if (verb === 'cancel') {
      if (row.status === 'succeeded' || row.status === 'processing') {
        return reply({ error: { type: 'invalid_request_error', code: 'payment_intent_unexpected_state', message: 'synthetic' } }, 400);
      }
      row.status = 'canceled';
    }
    return shown(row);
  };
  const event = (type: string, row: Row, at = new Date()) => {
    const now = Math.floor(Date.now() / 1000);
    const { off: _off, ...object } = row;
    const body = JSON.stringify({ id: `evt_${randomUUID()}`, type, created: Math.floor(at.getTime() / 1000), livemode: false,
      data: { object: { ...object, object: 'payment_intent', payment_method_types: ['card'] } } });
    return { body, headers: { 'content-type': 'application/json',
      [`${referenceCardProvider}-signature`]: `t=${now},v1=${createHmac('sha256', secret).update(`${now}.${body}`).digest('hex')}` } };
  };
  return { intents, state, http, event, renewals: () => intents.filter(row => row.off) };
}
type Provider = ReturnType<typeof cardProvider>;

async function cardAdapter(provider: Provider) {
  const transport = await openTestProvider({ secretKey: ['sk', 'test', 'Synthetic'].join('_'), accountRef: account }, { http: provider.http as never });
  return createStripePaymentAdapter({ client: createCardPaymentIntentClient(transport), mode: 'test',
    supportedCurrencies: [config.market.currency], webhookSigningSecrets: [secret] });
}

interface Retry { operationId: string; status: string; reason?: string; nextStep?: string }
/** One paid subscription, and runs of the real renewal command at a chosen hour after its renewal date. */
async function subscribed(store: Store, provider: Provider, adapter: PaymentAdapter, email?: string, age = false) {
  const order = await buy(store, email);
  const first = provider.intents.at(-1)!;
  Object.assign(first, { status: 'succeeded', amount_received: first.amount, payment_method: `pm_${randomUUID().replaceAll('-', '')}`, latest_charge: 'ch_first' });
  expect(await store.webhook(provider.event('payment_intent.succeeded', first))).toBe(200);
  const { rows: [subscription] } = await owner.query(`SELECT s.id, s.next_cycle_at FROM public.subscriptions s
    JOIN public.subscription_activations a ON a.subscription_id=s.id WHERE a.order_id=$1`, [order.orderRef]);
  if (age) {
    const aged = await owner.query(`WITH aged AS (
      UPDATE public.subscriptions SET next_cycle_at=date_trunc('milliseconds',now())-interval '25 hours'
      WHERE id=$1 RETURNING id,next_cycle_at,cadence_days
    ) UPDATE public.subscription_cycles c SET scheduled_at=aged.next_cycle_at-aged.cadence_days*interval '1 day'
      FROM aged WHERE c.subscription_id=aged.id AND c.status='paid' RETURNING aged.next_cycle_at`, [subscription.id]);
    subscription.next_cycle_at = aged.rows[0].next_cycle_at;
  }
  const at = (hours: number) => new Date(subscription.next_cycle_at.getTime() + hours * hour + 1000);
  const mine = () => provider.renewals().filter(row => row.payment_method === first.payment_method);
  return {
    id: subscription.id as string, at, mine, renewalDate: subscription.next_cycle_at as Date,
    run: (hours: number, settings = config) => renewal(adapter, at(hours), settings),
    event: (type: string, row: Row, hours: number) => store.webhook(provider.event(type, row, at(hours))),
    facts: async () => (await owner.query(`SELECT o.id, o.state, o.retry_attempt, o.attempt_sequence, o.failure_class, op.id AS operation, c.status AS cycle, s.next_cycle_at,
        public.subscription_retry_decision(o.id, coalesce(o.next_retry_at, now()) + interval '1 minute') AS decision,
        (SELECT count(*)::int FROM public.subscription_retry_receipts r WHERE r.obligation_id=o.id AND r.kind='failure') AS failures,
        (SELECT count(*)::int FROM public.subscription_dunning_notifications n WHERE n.case_id=o.case_id AND n.notification_kind='payment_failed' AND n.recipient_kind='customer') AS notices
      FROM public.subscription_retry_obligations o JOIN public.subscription_renewal_operations op ON op.id=o.renewal_operation_id
      JOIN public.subscription_cycles c ON c.id=o.cycle_id JOIN public.subscriptions s ON s.id=o.subscription_id WHERE o.subscription_id=$1`, [subscription.id])).rows[0],
  };
}
// Confirmation uses the database clock. Let the promised 24 hours elapse first.
function overdue(store: Store, provider: Provider, adapter: PaymentAdapter) {
  return subscribed(store, provider, adapter, undefined, true);
}
async function renewal(adapter: PaymentAdapter | undefined, at: Date, settings = config) {
  return await runScheduledRenewal(runtimeUrl, settings, { ...(adapter ? { paymentAdapter: adapter, paymentRailMode: 'test' as const } : {}), diagnostics: true,
    now: () => at.toISOString(), capture: createPrivateCapture(join(directory, 'renewal')) }) as { retries: Retry[] };
}
/** Decline by a signed event: the provider accepts the charge, and the issuer refuses it later. */
async function declineLater(subject: Awaited<ReturnType<typeof subscribed>>, provider: Provider, hours: number, error: Row["last_payment_error"] = insufficient) {
  provider.state.renewal = 'processing';
  await subject.run(hours);
  const row = subject.mine().at(-1)!;
  Object.assign(row, { status: 'requires_payment_method', last_payment_error: error });
  expect(await subject.event('payment_intent.payment_failed', row, hours)).toBe(200);
  return row;
}
async function paid(subject: Awaited<ReturnType<typeof subscribed>>, hours: number) {
  const row = subject.mine().at(-1)!;
  expect(row.status).toBe('succeeded');
  expect(await subject.event('payment_intent.succeeded', row, hours)).toBe(200);
  await subject.run(hours);
  const facts = await subject.facts();
  expect(facts).toMatchObject({ state: 'recovered', cycle: 'paid' });
  expect(facts.next_cycle_at.getTime()).toBeGreaterThan(subject.renewalDate.getTime());
  await subject.run(hours);
  expect((await subject.facts()).next_cycle_at).toEqual(facts.next_cycle_at);
  expect(subject.mine().filter(item => item.amount_received > 0)).toHaveLength(1);
}

for (const [name, decline] of [
  ['in a signed event', declineLater],
  ['in the reply', async (subject: Awaited<ReturnType<typeof subscribed>>, provider: Provider, hours: number) => {
    provider.state.renewal = 'declined';
    await subject.run(hours);
    return subject.mine().at(-1)!;
  }],
] as const) it(`closes a payment that was declined ${name} and charges the renewal once at 25 hours`, async () => {
  const provider = cardProvider(), adapter = await cardAdapter(provider), store = await host(adapter);
  try {
    const subject = await subscribed(store, provider, adapter);
    const declined = await decline(subject, provider, 0);
    expect(await subject.facts()).toMatchObject({ state: 'waiting', retry_attempt: 1, failures: 1, notices: 1, decision: { route: 'retry', failureClass: 'soft_retryable' } });
    // The provider repeats a decline that its reply already told. It must stay without effect.
    if (name === 'in the reply') {
      expect(await subject.event('payment_intent.payment_failed', declined, 0)).toBe(200);
      const { rows: [attempt] } = await owner.query(`SELECT a.provider_attempt_id FROM public.payment_provider_attempts a
        JOIN public.subscription_retry_obligations o ON o.settlement_intent_id=a.settlement_intent_id WHERE o.subscription_id=$1`, [subject.id]);
      expect(attempt).toEqual({ provider_attempt_id: null });
      expect(await subject.facts()).toMatchObject({ state: 'waiting', retry_attempt: 1, failures: 1, notices: 1 });
    }
    await subject.run(23);
    expect(subject.mine()).toHaveLength(1);
    provider.state.renewal = 'succeeded';
    // Two workers at the same moment.
    await Promise.all([subject.run(25), subject.run(25)]);
    expect(subject.mine()).toHaveLength(2);
    expect(declined).toMatchObject({ status: 'canceled', amount_received: 0 });
    await paid(subject, 25);
    expect(await subject.facts()).toMatchObject({ failures: 1, notices: 1 });
    expect(subject.mine()).toHaveLength(2);
  } finally { await store.close(); }
}, 120_000);

type Subject = Awaited<ReturnType<typeof subscribed>>;
/** Decline in the reply: the normal answer of the provider when the issuer refuses an unattended charge. */
async function decline(subject: Subject, provider: Provider, hours: number) {
  provider.state.renewal = 'declined';
  await subject.run(hours);
  provider.state.renewal = 'succeeded';
  return subject.mine().at(-1)!;
}
const ofSubject = async (subject: Subject, result: { retries: Retry[] }) => {
  const { operation } = await subject.facts();
  return result.retries.filter(row => row.operationId === operation);
};
async function withStore(work: (provider: Provider, store: Store, adapter: PaymentAdapter) => Promise<void>) {
  const provider = cardProvider(), adapter = await cardAdapter(provider), store = await host(adapter);
  try { await work(provider, store, adapter); } finally { await store.close(); }
}
const attempts = (subject: Subject, change: string) => owner.query(`UPDATE public.payment_provider_attempts a SET ${change}
  FROM public.subscription_retry_obligations o WHERE o.settlement_intent_id=a.settlement_intent_id AND o.subscription_id=$1`, [subject.id]);

it('sends no new payment while an earlier one is not cancelled with nothing collected', () => withStore(async (provider, store, adapter) => {
  const cancelled: string[] = [];
  for (const [name, reason, arrange] of [
    ['collected', 'earlier_payment_unresolved', async (row: Row) => { Object.assign(row, { status: 'succeeded', amount_received: row.amount, latest_charge: 'ch_late' }); }],
    ['still running', 'earlier_payment_unresolved', async (row: Row) => { row.status = 'processing'; }],
    ['not readable', 'earlier_payment_unresolved', async () => { provider.state.before = call => { if (call === 'read') throw new Error('synthetic outage'); }; }],
    ['cancelled after a part was collected', 'earlier_payment_unresolved', async (row: Row) => { Object.assign(row, { status: 'canceled', amount_received: 1 }); }],
    ['of another amount', 'earlier_payment_unresolved', async (row: Row) => { row.amount += 1; }],
    ['without a saved reference', 'earlier_payment_unresolved', async (_row: Row, subject: Subject) => { await attempts(subject, "response_payload=response_payload||'{\"providerAttemptId\":null}'"); }],
    ['without a saved account', 'earlier_payment_account_unknown', async (_row: Row, subject: Subject) => { await attempts(subject, "request_payload=request_payload-'providerAccount'"); }],
    ['of another account', 'earlier_payment_account_unknown', async (_row: Row, subject: Subject) => { await attempts(subject, "request_payload=jsonb_set(request_payload,'{providerAccount,accountRef}','\"acct_Other00001\"')"); }],
    ['of another mode', 'earlier_payment_account_unknown', async (_row: Row, subject: Subject) => { await attempts(subject, "request_payload=jsonb_set(request_payload,'{providerAccount,mode}','\"live\"')"); }],
  ] as const) {
    const subject = await subscribed(store, provider, adapter);
    const row = await decline(subject, provider, 0);
    await arrange(row, subject);
    const before = provider.state.before;
    provider.state.before = (call, target) => { if (call === 'cancel') cancelled.push(name); before?.(call, target); };
    const result = await subject.run(25);
    delete provider.state.before;
    expect(subject.mine(), name).toHaveLength(1);
    expect(await ofSubject(subject, result), name).toEqual([expect.objectContaining({ status: 'deferred', reason, nextStep: expect.any(String) })]);
    expect(await subject.facts(), name).toMatchObject({ state: 'waiting', attempt_sequence: 0, notices: 1 });
    await owner.query("UPDATE public.subscriptions SET status='paused' WHERE id=$1", [subject.id]);
  }
  // The account, the mode, the amount and the collected money are checked before the provider is told to cancel.
  expect([...new Set(cancelled)]).toEqual(['still running']);
}), 240_000);

it('closes an open payment in a later run when the provider could not cancel it in this one', () => withStore(async (provider, store, adapter) => {
  const subject = await subscribed(store, provider, adapter);
  const row = await decline(subject, provider, 0);
  provider.state.before = call => { if (call === 'cancel') throw new Error('synthetic outage'); };
  expect(await ofSubject(subject, await subject.run(25))).toEqual([expect.objectContaining({ reason: 'earlier_payment_unresolved' })]);
  expect(row.status).toBe('requires_payment_method');
  expect(subject.mine()).toHaveLength(1);
  // The cancellation reached the provider, and only its reply was lost.
  provider.state.before = (call, target) => { if (call === 'cancel') { target!.status = 'canceled'; throw new Error('synthetic lost reply'); } };
  await subject.run(26);
  expect(subject.mine()).toHaveLength(2);
  delete provider.state.before;
  await paid(subject, 26);
}), 120_000);

it('closes every earlier payment before the third one, and each only once', () => withStore(async (provider, store, adapter) => {
  const subject = await subscribed(store, provider, adapter);
  const cancels: string[] = [];
  provider.state.before = (call, row) => { if (call === 'cancel') cancels.push(row!.id); };
  const first = await decline(subject, provider, 0), second = await decline(subject, provider, 25);
  expect(second).not.toBe(first);
  expect(await subject.facts()).toMatchObject({ state: 'waiting', retry_attempt: 2, failures: 2, notices: 2 });
  await subject.run(74);
  expect(subject.mine()).toHaveLength(3);
  expect(cancels).toEqual([first.id, second.id]);
  await paid(subject, 74);
}), 120_000);

it('keeps the recorded decline and its one message when the provider reports the cancellation', () => withStore(async (provider, store, adapter) => {
  // A cancelled payment keeps its old decline. It says nothing new about the card.
  const old = { type: 'card_error', code: 'card_declined', decline_code: 'stolen_card' };
  const before = await subscribed(store, provider, adapter);
  const cancelled = await declineLater(before, provider, 0);
  Object.assign(cancelled, { status: 'canceled', last_payment_error: old });
  expect(await before.event('payment_intent.canceled', cancelled, 1)).toBe(200);
  expect(await before.facts()).toMatchObject({ state: 'waiting', retry_attempt: 1, failures: 1, notices: 1, decision: { route: 'retry', failureClass: 'soft_retryable' } });
  provider.state.renewal = 'succeeded';
  await before.run(25);
  expect(before.mine()).toHaveLength(2);
  await paid(before, 25);

  const after = await subscribed(store, provider, adapter);
  const first = await declineLater(after, provider, 0);
  await after.run(25);
  const second = after.mine().at(-1)!;
  expect(second).not.toBe(first);
  first.last_payment_error = old;
  expect(await after.event('payment_intent.canceled', first, 25)).toBe(200);
  expect(await after.facts()).toMatchObject({ retry_attempt: 1, failures: 1, notices: 1 });
  Object.assign(second, { status: 'succeeded', amount_received: second.amount, latest_charge: 'ch_renewal' });
  await paid(after, 25);
  expect(await after.facts()).toMatchObject({ failures: 1, notices: 1 });
}), 120_000);

it('keeps a retry when a cancellation that an older version recorded comes again after the upgrade', () => withStore(async (provider, store, adapter) => {
  const subject = await subscribed(store, provider, adapter);
  const cancelled = await declineLater(subject, provider, 0);
  cancelled.status = 'canceled';
  const event = provider.event('payment_intent.canceled', cancelled, subject.at(1));
  expect(await store.webhook(event)).toBe(200);
  // An older version also recorded the old decline with it, so its fingerprint was another one.
  const { rowCount } = await owner.query(`UPDATE public.payment_provider_attempt_evidence SET event_fingerprint=repeat('a',64),
      payload=jsonb_set(jsonb_set(payload,'{openlupEvidence,refusal}','{"code":"soft_retryable","hints":["transient"]}'),'{openlupEvidence,fingerprint}',to_jsonb(repeat('a',64)))
    WHERE provider_event_id=$1`, [JSON.parse(event.body).id]);
  expect(rowCount).toBe(1);
  const before = await subject.facts();
  // The store refuses the changed event, and nothing else happens.
  for (let times = 0; times < 2; times++) expect(await store.webhook(event)).toBe(503);
  expect(await subject.facts()).toEqual(before);
  expect(before).toMatchObject({ state: 'waiting', retry_attempt: 1, failures: 1, notices: 1, decision: { route: 'retry' } });
  provider.state.renewal = 'succeeded';
  await subject.run(25);
  expect(subject.mine()).toHaveLength(2);
  await paid(subject, 25);
}), 120_000);

/** Runs `change` in the transaction that prepares the retry, which is after the check and before the call. */
async function betweenCheckAndCall(change: string) {
  await owner.query(`CREATE OR REPLACE FUNCTION public.between_check_and_call() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER AS $change$
    BEGIN ${change} RETURN NEW; END $change$`);
  await owner.query(`CREATE TRIGGER between_check_and_call AFTER INSERT ON public.subscription_retry_receipts
    FOR EACH ROW WHEN (NEW.kind='prepare') EXECUTE FUNCTION public.between_check_and_call()`);
}

it('closes a payment that appeared after the check, or sends nothing', () => withStore(async (provider, store, adapter) => {
  for (const closable of [true, false]) {
    const subject = await subscribed(store, provider, adapter);
    const row = await decline(subject, provider, 0);
    const newer: Row = { ...row, id: `pi_${randomUUID().replaceAll('-', '')}`, payment_method: null };
    provider.intents.push(newer);
    await betweenCheckAndCall(`INSERT INTO public.payment_provider_attempts SELECT (jsonb_populate_record(a, jsonb_build_object('id', gen_random_uuid(),
        'idempotency_key', 'synthetic:'||a.id, 'created_at', clock_timestamp(), 'response_payload', a.response_payload||jsonb_build_object('providerAttemptId', ${closable ? `'${newer.id}'` : 'NULL'})))).*
      FROM public.payment_provider_attempts a JOIN public.subscription_retry_obligations o ON o.settlement_intent_id=a.settlement_intent_id WHERE o.id=NEW.obligation_id;`);
    await subject.run(25);
    expect(newer.status).toBe(closable ? 'canceled' : 'requires_payment_method');
    expect(subject.mine()).toHaveLength(closable ? 2 : 1);
    if (!closable) expect(await subject.facts()).toMatchObject({ state: 'prepared', attempt_sequence: 1 });
    await owner.query('DROP TRIGGER between_check_and_call ON public.subscription_retry_receipts');
    await owner.query("UPDATE public.subscriptions SET status='paused' WHERE id=$1", [subject.id]);
  }
}), 120_000);

/** The terms stop naming the permission that the renewal was frozen with. */
const withdrawn = "authorization_ref='withdrawn:'||authorization_ref";
it('sends no payment after the customer withdrew the permission for unattended charges', () => withStore(async (provider, store, adapter) => {
  const early = await subscribed(store, provider, adapter);
  await decline(early, provider, 0);
  await owner.query(`UPDATE public.subscription_renewal_terms SET ${withdrawn} WHERE subscription_id=$1`, [early.id]);
  expect(await ofSubject(early, await early.run(25))).toEqual([expect.objectContaining({ status: 'deferred', reason: 'renewal_consent_withdrawn' })]);
  expect(await early.facts()).toMatchObject({ state: 'waiting', attempt_sequence: 0 });
  expect(early.mine()).toHaveLength(1);

  const late = await subscribed(store, provider, adapter);
  await decline(late, provider, 0);
  await betweenCheckAndCall(`UPDATE public.subscription_renewal_terms SET ${withdrawn}
    WHERE subscription_id=(SELECT subscription_id FROM public.subscription_retry_obligations WHERE id=NEW.obligation_id);`);
  await late.run(25);
  expect(late.mine()).toHaveLength(1);
  expect(await late.facts()).toMatchObject({ state: 'prepared', attempt_sequence: 1 });
}), 120_000);

it('sends the payment once when the provider answers no question right after the check', () => withStore(async (provider, store, adapter) => {
  const subject = await subscribed(store, provider, adapter);
  const row = await decline(subject, provider, 0);
  let closed = false;
  provider.state.before = call => {
    if (call !== 'create' && closed) throw new Error('synthetic outage');
    if (call === 'read' && row.status === 'canceled') closed = true;
  };
  await subject.run(25);
  expect(closed).toBe(true);
  expect(subject.mine()).toHaveLength(2);
  delete provider.state.before;
  await paid(subject, 25);
}), 120_000);

/** A retry that was sent and whose reply was lost. The provider took the money. */
async function lost(subject: Subject, provider: Provider, hours: number) {
  provider.state.renewal = 'lost';
  await subject.run(hours);
  provider.state.renewal = 'succeeded';
  const row = subject.mine().at(-1)!;
  Object.assign(row, { status: 'succeeded', amount_received: row.amount, latest_charge: 'ch_renewal' });
  delete row.last_payment_error;
  expect(await subject.facts()).toMatchObject({ state: 'prepared' });
  return row;
}
const exceptions = async (subject: Subject) => {
  const { items } = (await readExceptions(runtime, { scope: { kind: 'subscription', id: subject.id } } as never, config.id, randomUUID()))!;
  return items.map(item => item.kind);
};
/** Five minutes pass for a run that asked for the payment now. */
const minutesPass = (subject: Subject) => owner.query(`BEGIN; SET LOCAL session_replication_role=replica;
  UPDATE public.subscription_retry_receipts r SET created_at=now()-interval '6 minutes' FROM public.subscription_retry_obligations o
    WHERE o.id=r.obligation_id AND r.kind='prepare' AND o.subscription_id='${subject.id}'; COMMIT`);

it('never charges a renewal again whose payment an operator recorded, and records nothing while a retry has no result', () => withStore(async (provider, store, adapter) => {
  const record = async (subject: Subject, row: Row, hours: number) => await recordRenewalPayment(runtimeUrl, config, { operationId: (await subject.facts()).operation,
    providerPaymentRef: row.id, operator: 'operator', reason: 'Found at the provider' }, { paymentAdapter: adapter, paymentRailMode: 'test', now: () => subject.at(hours).toISOString() });
  /** The provider has the money, although the store recorded a refusal of this payment. */
  const paidAfterAll = (subject: Subject, row: Row) => {
    delete row.last_payment_error;
    return Object.assign(row, { status: 'succeeded', amount_received: row.amount, latest_charge: { id: 'ch_late', created: Math.floor(subject.at(1).getTime() / 1000) } });
  };

  // A retry was sent and its reply was lost. Neither payment can be recorded by hand, and the provider's event still finishes it.
  const open = await subscribed(store, provider, adapter);
  const refused = await declineLater(open, provider, 0), sent = await lost(open, provider, 25), before = await open.facts();
  for (const row of [sent, refused]) expect(await record(open, row, 26)).toMatchObject({ kind: 'refused', code: 'payment_ambiguous' });
  expect(await open.facts()).toEqual(before);
  await paid(open, 27);

  // The refused payment succeeded after all. The record ends the retry that waited for its date.
  const settled = await subscribed(store, provider, adapter);
  const late = paidAfterAll(settled, await declineLater(settled, provider, 0));
  expect(await settled.facts()).toMatchObject({ state: 'waiting', decision: { route: 'retry' } });
  expect(await record(settled, late, 2)).toMatchObject({ kind: 'recorded', result: 'succeeded' });
  const done = await settled.facts();
  expect(done).toMatchObject({ state: 'recovered', cycle: 'paid', failures: 1 });
  for (const hours of [3, 25, 24 * 5]) await settled.run(hours);
  expect(await settled.event('payment_intent.succeeded', late, 25)).toBe(200);
  await settled.run(24 * 5);
  expect(settled.mine()).toEqual([late]);
  expect(await settled.facts()).toEqual(done);

  // After a decline in the reply the attempt has no reference of its own, so nothing is recorded. The retry finds the money and charges nothing.
  const unsettled = await subscribed(store, provider, adapter);
  const kept = paidAfterAll(unsettled, await decline(unsettled, provider, 0));
  expect(await record(unsettled, kept, 2)).toMatchObject({ kind: 'refused', code: 'payment_not_recordable' });
  for (const hours of [25, 49]) await unsettled.run(hours);
  expect(unsettled.mine()).toEqual([kept]);
}), 240_000);

it('books the payment of a retry once when its reply was lost, and shows the renewal until then', () => withStore(async (provider, store, adapter) => {
  const subject = await subscribed(store, provider, adapter);
  await decline(subject, provider, 0);
  const row = await lost(subject, provider, 25);
  expect(subject.mine()).toHaveLength(2);
  for (const hours of [26, 48, 8 * 24]) await subject.run(hours);
  expect(subject.mine()).toHaveLength(2);
  const open = await countUnconfirmedRenewals(runtime);
  expect(await exceptions(subject)).toEqual([]);
  await minutesPass(subject);
  expect(await exceptions(subject)).toEqual(['renewal_unconfirmed']);
  expect(await countUnconfirmedRenewals(runtime)).toBe(open + 1);
  const event = provider.event('payment_intent.succeeded', row, subject.at(25));
  for (let times = 0; times < 2; times++) expect(await store.webhook(event)).toBe(200);
  const booked = await subject.facts();
  expect(booked).toMatchObject({ state: 'recovered', cycle: 'paid', failures: 1, notices: 1 });
  expect(await exceptions(subject)).toEqual([]);
  // Another event of the same payment, and the next run.
  await paid(subject, 8 * 24);
  expect((await subject.facts()).next_cycle_at).toEqual(booked.next_cycle_at);
  expect(subject.mine()).toHaveLength(2);
}), 120_000);

it('books no payment on a retry when it could belong to an earlier charge', () => withStore(async (provider, store, adapter) => {
  for (const [name, change] of [
    ['the event names the earlier payment', async (_subject: Subject, first: Row) => Object.assign(first, { status: 'succeeded', amount_received: first.amount })],
    ['an earlier payment has no saved reference', async (subject: Subject) => {
      await attempts(subject, "response_payload=a.response_payload||'{\"providerAttemptId\":null}'");
      return subject.mine().at(-1)!;
    }],
    ['the active attempt is not the payment of the prepared retry', async (subject: Subject) => {
      await owner.query(`BEGIN; SET LOCAL session_replication_role=replica; UPDATE public.subscription_retry_receipts r SET input=r.input||'{"idempotencyKey":"another-request"}'
        FROM public.subscription_retry_obligations o WHERE o.id=r.obligation_id AND r.kind='prepare' AND o.subscription_id='${subject.id}'; COMMIT`);
      return subject.mine().at(-1)!;
    }],
  ] as const) {
    const subject = await subscribed(store, provider, adapter);
    const first = await decline(subject, provider, 0);
    await lost(subject, provider, 25);
    const row = await change(subject, first);
    expect(await subject.event('payment_intent.succeeded', row, 25), name).toBe(200);
    expect(await subject.facts(), name).toMatchObject({ state: 'prepared', cycle: 'payment_pending', failures: 1 });
    await minutesPass(subject);
    expect(await exceptions(subject), name).toContain('renewal_unconfirmed');
  }
}), 180_000);

it('accepts the reply that comes after the signed event of the same payment', () => withStore(async (provider, store, adapter) => {
  const subject = await subscribed(store, provider, adapter);
  await decline(subject, provider, 0);
  provider.state.reply = async row => {
    expect(await subject.event('payment_intent.succeeded', row, 25)).toBe(200);
    return row;
  };
  // The answer of every accepted payment here, because this provider reads back no time of the payment. It is no fault.
  expect(await ofSubject(subject, await subject.run(25))).toEqual([expect.objectContaining({ status: 'awaiting_provider', reason: 'provider_evidence_unavailable' })]);
  delete provider.state.reply;
  expect(await subject.facts()).toMatchObject({ state: 'recovered', cycle: 'paid' });
  expect(await ofSubject(subject, await subject.run(26))).toEqual([]);
  expect(subject.mine()).toHaveLength(2);
  await paid(subject, 25);
  expect(await subject.facts()).toMatchObject({ failures: 1, notices: 1 });
}), 120_000);

it('books the first charge of a renewal once when its signed event comes before the reply', () => withStore(async (provider, store, adapter) => {
  const subject = await subscribed(store, provider, adapter);
  provider.state.renewal = 'succeeded';
  provider.state.reply = async row => {
    expect(await subject.event('payment_intent.succeeded', row, 0)).toBe(200);
    return row;
  };
  await subject.run(0);
  delete provider.state.reply;
  const renewed = async () => (await owner.query(`SELECT op.state, c.status AS cycle, s.next_cycle_at>$2 AS moved, s.next_cycle_at FROM public.subscriptions s
    JOIN public.subscription_renewal_operations op ON op.subscription_id=s.id
    JOIN public.subscription_cycles c ON c.renewal_operation_id=op.id WHERE s.id=$1`, [subject.id, subject.renewalDate])).rows;
  const booked = await renewed();
  expect(booked).toEqual([expect.objectContaining({ state: 'succeeded', cycle: 'paid', moved: true })]);
  expect(await subject.event('payment_intent.succeeded', subject.mine()[0]!, 0)).toBe(200);
  await subject.run(1);
  expect(await renewed()).toEqual(booked);
  expect(subject.mine()).toHaveLength(1);
}), 120_000);

it('books one payment and names the other one when the late reply has another payment', () => withStore(async (provider, store, adapter) => {
  const subject = await subscribed(store, provider, adapter);
  await decline(subject, provider, 0);
  provider.state.reply = async row => {
    expect(await subject.event('payment_intent.succeeded', row, 25)).toBe(200);
    return { ...row, id: 'pi_SecondPayment01' };
  };
  expect(await ofSubject(subject, await subject.run(25))).toEqual([expect.objectContaining({ status: 'error' })]);
  delete provider.state.reply;
  expect(await ofSubject(subject, await subject.run(26))).toEqual([]);
  await paid(subject, 26);
  const { rows } = await owner.query("SELECT payload FROM public.subscription_events WHERE subscription_id=$1 AND event_type='subscription.renewal_payment_review'", [subject.id]);
  expect(rows).toEqual([{ payload: { renewalOperationId: (await subject.facts()).operation, provider: referenceCardProvider,
    providerPaymentRef: 'pi_SecondPayment01', paymentAttemptId: null } }]);
}), 120_000);

it('charges a retry only within 72 hours of its date, also behind retries that are blocked', () => withStore(async (provider, store, adapter) => {
  const overdue = await subscribed(store, provider, adapter);
  await decline(overdue, provider, 0);
  expect(await ofSubject(overdue, await overdue.run(24 + 73))).toEqual([expect.objectContaining({ status: 'deferred', reason: 'retry_overdue' })]);
  expect(overdue.mine()).toHaveLength(1);
  // An overdue payment that nobody can close needs another way to pay. A new link would not help.
  const { rows: [{ saved }] } = await owner.query(`SELECT a.request_payload->'providerAccount' AS saved FROM public.payment_provider_attempts a
    JOIN public.subscription_retry_obligations o ON o.settlement_intent_id=a.settlement_intent_id WHERE o.subscription_id=$1`, [overdue.id]);
  await attempts(overdue, "request_payload=a.request_payload-'providerAccount'");
  const asked: string[] = [];
  provider.state.before = call => { asked.push(call); };
  expect(await ofSubject(overdue, await overdue.run(24 + 73))).toEqual([expect.objectContaining({ reason: 'earlier_payment_account_unknown' })]);
  await attempts(overdue, `request_payload=a.request_payload||'${JSON.stringify({ providerAccount: saved })}'`);
  expect(await ofSubject(overdue, await overdue.run(24 + 73))).toEqual([expect.objectContaining({ reason: 'retry_overdue', nextStep: 'send_a_new_payment_link' })]);
  expect(asked).toEqual([]);
  delete provider.state.before;
  const longer = structuredClone(config);
  longer.renewal.retryMaxAgeHours = 74;
  await overdue.run(24 + 73, longer);
  expect(overdue.mine()).toHaveLength(2);
  await paid(overdue, 24 + 73);

  const one = structuredClone(config);
  one.renewal.batchLimit = 1;
  const blocked = [await subscribed(store, provider, adapter), await subscribed(store, provider, adapter)];
  for (const subject of blocked) (await decline(subject, provider, 0)).status = 'processing';
  const last = await subscribed(store, provider, adapter);
  await decline(last, provider, 0);
  await last.run(24 + 71, one);
  expect(last.mine()).toHaveLength(2);
  for (const subject of blocked) expect(subject.mine()).toHaveLength(1);
}), 180_000);

it('retries a simulated and a provider subscription of the same store in one run', async () => {
  const simulated = await host();
  let simulatedId = '';
  try {
    const order = await buy(simulated);
    expect(await simulated.act('payment.simulate', { orderRef: order.orderRef, token: order.token, outcome: 'captured' })).toMatchObject({ ok: true });
    const { rows: [row] } = await owner.query(`SELECT s.id, s.next_cycle_at FROM public.subscriptions s
      JOIN public.subscription_activations a ON a.subscription_id=s.id WHERE a.order_id=$1`, [order.orderRef]);
    simulatedId = row.id;
    // The simulator declines the renewal before the store gets its provider connection.
    await renewal(undefined, new Date(row.next_cycle_at.getTime() + 1000));
  } finally { await simulated.close(); }
  await withStore(async (provider, store, adapter) => {
    const subject = await subscribed(store, provider, adapter);
    await decline(subject, provider, 0);
    const state = async () => (await owner.query('SELECT state FROM public.subscription_retry_obligations WHERE subscription_id=$1', [simulatedId])).rows;
    expect(await state()).toEqual([{ state: 'waiting' }]);
    await subject.run(25);
    expect(await state()).toEqual([{ state: 'recovered' }]);
    expect(subject.mine()).toHaveLength(2);
  });
}, 120_000);

it('leaves the retry with a person when the provider connection cannot close a payment', async () => {
  const form = createCardFormProvider(), card = createCardFormAdapter(form, { currency: config.market.currency });
  // The simulated form only knows a hard decline. A soft one leads to the automatic retry.
  const adapter: PaymentAdapter = { ...card, verifyPort: { ...card.verifyPort, async verifyAndNormalize(input) {
    const evidence = await card.verifyPort.verifyAndNormalize(input);
    return 'outcome' in evidence && evidence.outcome === 'failed' ? { ...evidence, refusal: { code: 'soft_retryable', hints: [] } } as typeof evidence : evidence;
  } } };
  const store = await host(adapter);
  try {
    const order = await buy(store);
    expect(await store.webhook(form.settle(order.paymentHandoff!.clientSecret.slice('secret_'.length)))).toBe(200);
    const { rows: [subscription] } = await owner.query(`SELECT s.next_cycle_at FROM public.subscriptions s
      JOIN public.subscription_activations a ON a.subscription_id=s.id WHERE a.order_id=$1`, [order.orderRef]);
    const at = (hours: number) => new Date(subscription.next_cycle_at.getTime() + hours * hour + 1000);
    const renewals = () => [...form.payments.values()].filter(payment => payment.key.startsWith('subscription:'));
    await renewal(adapter, at(0));
    expect(await store.webhook(form.settle(renewals()[0]!.id, 'failed', at(0)))).toBe(200);
    expect((await renewal(adapter, at(25))).retries).toEqual([expect.objectContaining({ status: 'deferred', reason: 'provider_close_unsupported', nextStep: expect.any(String) })]);
    expect(renewals()).toHaveLength(1);
  } finally { await store.close(); }
}, 120_000);

/** The customer's mailed link: the newest one of the captured messages, and the action behind its page. */
async function customer(subject: Subject, at: Date, target = join(directory, `care-${randomUUID()}`)) {
  let notices: { subscriptionId: string; token: string; expiresAt: string; body: string }[] = [];
  // One pass sends a bounded number of messages, and the other cases of this file left theirs in the queue.
  for (let pass = 0; pass < 5 && notices.length === 0; pass++) {
    await runScheduledCare(runtimeUrl, config, { publicOrigin: 'http://localhost:4173', capture: createPrivateCapture(target), now: () => at.toISOString() });
    notices = (await Promise.all((await readdir(target, { recursive: true })).filter(file => file.endsWith('.json'))
      .map(async file => JSON.parse(await readFile(join(target, file), 'utf8')).record))).filter(record => record?.subscriptionId === subject.id && record.token);
  }
  expect(notices).toHaveLength(1);
  return await opened(subject, notices[0]!);
}
/** The page behind one captured link, for its signed-in customer. */
async function opened(subject: Subject, notice: { token: string; expiresAt: string; body: string }) {
  const { rows: [client] } = await owner.query(`UPDATE public.clients c SET principal_id=coalesce(c.principal_id, gen_random_uuid())
    FROM public.subscriptions s WHERE s.client_id=c.id AND s.id=$1 RETURNING c.id, c.principal_id`, [subject.id]);
  const recover = composeAuthenticatedRecovery(runtime, { channelKey: referenceCardProvider })['payment.recover']!;
  return { client: client as { id: string; principal_id: string }, body: notice.body, expiresAt: new Date(notice.expiresAt), open: (action: 'read' | 'authorize') => recover({ token: notice.token, action, includeDetails: true,
    locale: config.market.defaultLocale }, { actor: { customerRef: client.id, principalRef: client.principal_id }, config } as never) };
}

it('charges the renewal at once after the customer confirms the mailed link', () => withStore(async (provider, store, adapter) => {
  const subject = await overdue(store, provider, adapter);
  await decline(subject, provider, 0);
  const link = await customer(subject, subject.at(0));
  // The link lives as long as the retry that it can start.
  expect(link.expiresAt.getTime()).toBe(subject.at(24 + 72).getTime());
  const consent = async () => (await owner.query('SELECT consent_snapshot FROM public.payment_method_refs WHERE subscription_id=$1', [subject.id])).rows;
  const saved = await consent();
  expect(await link.open('read')).toMatchObject({ ok: true, value: { state: 'awaiting_confirmation' } });
  expect(await consent()).toEqual(saved);
  expect(await link.open('authorize')).toMatchObject({ ok: true, value: { state: 'authorized_retry', renewal: { phase: 'scheduled' } } });
  const authorities = async () => (await owner.query('SELECT id, scheduled_at FROM public.payment_method_recovery_authorities WHERE subscription_id=$1 AND used_at IS NOT NULL', [subject.id])).rows;
  const granted = await authorities();
  expect(granted).toHaveLength(1);
  for (const action of ['authorize', 'read'] as const) {
    expect(await link.open(action)).toMatchObject({ ok: true, value: { state: 'authorized_retry', renewal: { phase: 'scheduled' } } });
  }
  expect(await authorities()).toEqual(granted);
  // Two workers at the same moment, and later the same link and another run.
  const at = () => new Date(Date.now() + 1000);
  await Promise.all([renewal(adapter, at()), renewal(adapter, at())]);
  expect(subject.mine()).toHaveLength(2);
  await paid(subject, 25);
  await link.open('authorize');
  await renewal(adapter, at());
  await subject.run(26);
  expect(subject.mine()).toHaveLength(2);
  expect(await subject.facts()).toMatchObject({ state: 'recovered', cycle: 'paid', failures: 1 });
}), 120_000);

/** An operator sends a new payment link through the real action of the panel. */
async function operatorLink(subject: Subject) {
  const { rows: [scope] } = await owner.query(`SELECT c.client_id, c.id AS case_id, json_build_object('operationId',r.renewal_operation_id,'subscriptionId',r.subscription_id,
      'orderId',r.order_id,'expectedAttempt',r.retry_attempt) AS renewal
    FROM public.subscription_dunning_cases c JOIN public.subscription_retry_obligations r ON r.case_id=c.id WHERE c.subscription_id=$1`, [subject.id]);
  const operator = randomUUID(), commandKey = randomUUID();
  await owner.query('INSERT INTO public.platform_communication_operators(principal_id,active) VALUES($1,true)', [operator]);
  const target = join(directory, `operator-${operator}`);
  const send = composeOperatorRecovery(runtime, createPrivateCapture(target))['operator.recovery']!;
  // The same request again finds its own link.
  const replay = () => send({ customerRef: scope.client_id, caseRef: scope.case_id, locale: config.market.defaultLocale, renewal: scope.renewal },
    { actor: { operatorRef: operator, requestOrigin: 'http://localhost:4173' }, commandKey, config } as never);
  const answer = await replay();
  if (!answer.ok) return { answer };
  const [file] = (await readdir(target, { recursive: true })).filter(name => name.endsWith('.json'));
  return { answer, replay, page: await opened(subject, JSON.parse(await readFile(join(target, file!), 'utf8')).record) };
}
const signedIn = (subject: Subject) => owner.query(`UPDATE public.clients c SET lifecycle_stage='customer' FROM public.subscriptions s
  WHERE s.client_id=c.id AND s.id=$1`, [subject.id]);

it('lets an operator send a payment link to a buyer who never signed in, for their own unpaid renewal only', () => withStore(async (provider, store, adapter) => {
  const subject = await overdue(store, provider, adapter), other = await subscribed(store, provider, adapter);
  for (const buyer of [subject, other]) await decline(buyer, provider, 0);
  const scope = async (buyer: Subject) => (await owner.query(`SELECT c.client_id AS client, c.id AS case, client.lifecycle_stage AS stage, o.id AS order FROM public.subscription_dunning_cases c
    JOIN public.clients client ON client.id=c.client_id JOIN public.commerce_orders o ON o.subscription_cycle_id=c.cycle_id WHERE c.subscription_id=$1`, [buyer.id])).rows[0];
  const own = await scope(subject), foreign = await scope(other), operator = randomUUID();
  expect([own.stage, foreign.stage]).toEqual(['lead', 'lead']);
  await owner.query('INSERT INTO public.platform_communication_operators(principal_id,active) VALUES($1,true)', [operator]);
  const db = await owner.connect();
  const issue = async (client: string, dunning: string, change?: [string, string]) => {
    await db.query('BEGIN');
    try {
      if (change) await db.query(change[0], [change[1]]);
      return (await db.query(`SELECT public.customer_support_issue_recovery($1,$2,$3,$4,$5,$6,now()+interval '1 day','/repair') AS result`,
        [operator, client, dunning, randomUUID(), randomBytes(32).toString('hex'), randomBytes(32).toString('hex')])).rows[0].result;
    } finally { await db.query('ROLLBACK'); }
  };
  try {
    const refusal = { outcome: 'refused', refusalCode: 'lifecycle_not_eligible' };
    expect(await issue(foreign.client, own.case)).toMatchObject(refusal);
    expect(await issue(own.client, randomUUID())).toMatchObject(refusal);
    for (const change of [
      ["UPDATE public.subscriptions SET status='paused' WHERE id=$1", subject.id],
      ["UPDATE public.subscription_dunning_cases SET status='expired', expired_at=now() WHERE id=$1", own.case],
      ["UPDATE public.commerce_orders SET status='cancelled' WHERE id=$1", own.order],
      ["UPDATE public.clients SET lifecycle_stage='inactive' WHERE id=$1", own.client],
    ] as [string, string][]) expect(await issue(own.client, own.case, change), change[0]).toMatchObject(refusal);
    expect(await issue(own.client, own.case)).toMatchObject({ outcome: 'issued' });
  } finally { db.release(); }
  const link = await operatorLink(subject);
  expect(link.answer).toMatchObject({ ok: true });
  expect(await link.page!.open('authorize')).toMatchObject({ ok: true, value: { state: 'authorized_retry', renewal: { phase: 'scheduled' } } });
  await renewal(adapter, new Date(Date.now() + 1000));
  expect([subject.mine().length, other.mine().length]).toEqual([2, 1]);
  await paid(subject, 25);
}), 180_000);

for (const [name, reason] of [
  ['the retry is overdue', 'retry_overdue'],
  ['the confirmation ended before the charge', 'customer_confirmation_ended'],
] as const) it(`charges the renewal once after a new payment link when ${name}`, () => withStore(async (provider, store, adapter) => {
  const subject = await overdue(store, provider, adapter);
  await decline(subject, provider, 0);
  await signedIn(subject);
  if (reason === 'customer_confirmation_ended') {
    const link = await customer(subject, subject.at(0));
    expect(await link.open('authorize')).toMatchObject({ ok: true, value: { state: 'authorized_retry' } });
    await owner.query("UPDATE public.commerce_checkout_recovery_tokens SET expires_at=now()+interval '1 second' WHERE id=(SELECT token_id FROM public.payment_method_recovery_authorities WHERE subscription_id=$1 AND used_at IS NOT NULL)", [subject.id]);
    await new Promise(done => setTimeout(done, 1_100));
  }
  const at = reason === 'retry_overdue' ? subject.at(24 + 73) : new Date(Date.now() + 1000);
  expect(await ofSubject(subject, await renewal(adapter, at))).toEqual([expect.objectContaining({ status: 'deferred', reason, nextStep: 'send_a_new_payment_link' })]);
  if (reason === 'customer_confirmation_ended') {
    // No new link helps while the saved card cannot be used.
    const usable = (active: boolean) => owner.query('UPDATE public.payment_method_refs SET active=$2 WHERE subscription_id=$1', [subject.id, active]);
    await usable(false);
    expect(await ofSubject(subject, await renewal(adapter, at))).toEqual([expect.objectContaining({ reason: 'payment_method_unavailable' })]);
    await usable(true);
  }
  const link = await operatorLink(subject);
  expect(link.answer).toMatchObject({ ok: true });
  expect(await link.page!.open('authorize')).toMatchObject({ ok: true, value: { state: 'authorized_retry', renewal: { phase: 'scheduled' } } });
  await renewal(adapter, new Date(Date.now() + 1000));
  expect(subject.mine()).toHaveLength(2);
  await paid(subject, 25);
}), 120_000);

it('tells the customer about an expired card and sends no automatic retry with it', () => withStore(async (provider, store, adapter) => {
  const subject = await subscribed(store, provider, adapter);
  // The provider's own answer for an expired card: a code of its own, and no decline code.
  provider.state.decline = { type: 'card_error', code: 'expired_card' };
  await decline(subject, provider, 0);
  expect(await subject.facts()).toMatchObject({ state: 'waiting', retry_attempt: 1, failures: 1, notices: 1, failure_class: 'hard_do_not_retry' });
  for (const hours of [25, 49, 8 * 24]) await subject.run(hours);
  expect(subject.mine()).toHaveLength(1);
  expect(await subject.facts()).toMatchObject({ attempt_sequence: 0, failures: 1, notices: 1 });
  expect((await customer(subject, subject.at(0))).expiresAt.getTime()).toBeGreaterThan(Date.now());
}), 120_000);

it('retries after a processing error of the issuer, and leaves a code that it does not know to a person', () => withStore(async (provider, store, adapter) => {
  const retried = await subscribed(store, provider, adapter);
  provider.state.decline = { type: 'card_error', code: 'processing_error' };
  await decline(retried, provider, 0);
  expect(await retried.facts()).toMatchObject({ state: 'waiting', retry_attempt: 1, notices: 1, decision: { route: 'retry', failureClass: 'soft_retryable' } });
  await retried.run(25);
  expect(retried.mine()).toHaveLength(2);
  await paid(retried, 25);

  const unknown = await subscribed(store, provider, adapter);
  provider.state.decline = { type: 'card_error', code: 'synthetic_code' };
  await decline(unknown, provider, 0);
  await unknown.run(25);
  expect(unknown.mine()).toHaveLength(1);
  expect(await unknown.facts()).toBeUndefined();
  // The lease of the run ends in the time of this simulation.
  await owner.query(`BEGIN; SET LOCAL session_replication_role=replica;
    UPDATE public.subscription_renewal_operations SET claimed_at=now()-interval '10 minutes', lease_expires_at=now()-interval '1 minute' WHERE subscription_id='${unknown.id}'; COMMIT`);
  expect(await exceptions(unknown)).toEqual(['renewal_unconfirmed']);
}), 180_000);

it('charges no second time when the expired card was collected after all and the customer confirms a later message', () => withStore(async (provider, store, adapter) => {
  const subject = await subscribed(store, provider, adapter);
  provider.state.decline = expired;
  const collected = await decline(subject, provider, 0);
  const { rows } = await owner.query('SELECT next_retry_at FROM public.subscription_retry_obligations WHERE subscription_id=$1', [subject.id]);
  expect(rows).toEqual([{ next_retry_at: null }]);
  Object.assign(collected, { status: 'succeeded', amount_received: collected.amount });
  // The message was queued with the decline. It goes out only now.
  const link = await customer(subject, subject.at(0));
  // A card that was refused for good cannot be confirmed again.
  expect(await link.open('authorize')).toMatchObject({ ok: true, value: { state: 'method_unavailable' } });
  for (let run = 0; run < 2; run++) expect(await ofSubject(subject, await renewal(adapter, new Date(Date.now() + 1000)))).toEqual([]);
  expect(subject.mine()).toEqual([expect.objectContaining({ status: 'succeeded' })]);
  expect(await subject.facts()).toMatchObject({ state: 'waiting', attempt_sequence: 0 });
}), 120_000);

it('offers no confirmation of a card that a signed event refused for good', () => withStore(async (provider, store, adapter) => {
  const subject = await subscribed(store, provider, adapter);
  await declineLater(subject, provider, 0, { type: 'card_error', code: 'card_declined', decline_code: 'lost_card' });
  expect(await subject.facts()).toMatchObject({ state: 'waiting', retry_attempt: 1, decision: { route: 'customer', failureClass: 'hard_do_not_retry' } });
  const link = await customer(subject, subject.at(0));
  for (const action of ['read', 'authorize'] as const) expect(await link.open(action)).toMatchObject({ ok: true, value: { state: 'method_unavailable' } });
  await renewal(adapter, new Date(Date.now() + 1000));
  expect(subject.mine()).toHaveLength(1);
}), 120_000);

/** The signed-in customer replaces the card in the account. The provider's own page already saved the new one. */
async function replaceCard(subject: Subject, real: PaymentAdapter) {
  await owner.query(`UPDATE public.clients c SET principal_id=coalesce(c.principal_id, gen_random_uuid()) FROM public.subscriptions s WHERE s.client_id=c.id AND s.id=$1`, [subject.id]);
  const { rows: [saved] } = await owner.query(`SELECT c.id AS client, c.principal_id AS principal, m.id AS method, m.provider_customer_ref AS customer
    FROM public.subscriptions s JOIN public.clients c ON c.id=s.client_id JOIN public.payment_method_refs m ON m.id=public.subscription_active_method_id(s.id) WHERE s.id=$1`, [subject.id]);
  const reference = `pm_${randomUUID().replaceAll('-', '')}`, requestId = randomUUID(), rail = { provider: referenceCardProvider, mode: 'test' as const, adapter: real };
  const setup = composeCardSetup(runtime, rail as never, { adapter: real, redirectOrigin: 'https://collect.example.test', read: async () => ({
    status: 'verified', provider: referenceCardProvider, accountRef: account, mode: 'test', clientId: saved.client, subscriptionId: subject.id, methodId: saved.method,
    requestId, customer: saved.customer, reference, unattended: true, expiresAt: new Date(Date.now() + 8760 * hour).toISOString() }) })!;
  return { reference, answer: setup.execute({ clientId: saved.client, principalId: saved.principal }, { subscriptionId: subject.id, methodId: saved.method, requestId, phase: 'confirm' }) };
}
const cardOf = async (subject: Subject) => (await owner.query(`SELECT public.subscription_method_health_read($1)->>'provider_method_ref' AS card`, [subject.id])).rows[0].card as string;
/** The new card paid the renewal: once, and no event or run changes it again. */
async function paidWith(subject: Subject, provider: Provider, adapter: PaymentAdapter, reference: string, declined: Row) {
  const [row, ...more] = provider.renewals().filter(item => item.payment_method === reference);
  expect(row).toMatchObject({ status: 'succeeded', customer: declined.customer });
  expect(more).toEqual([]);
  expect(declined).toMatchObject({ status: 'canceled', amount_received: 0 });
  for (let times = 0; times < 2; times++) expect(await subject.event('payment_intent.succeeded', row!, 25)).toBe(200);
  await renewal(adapter, new Date(Date.now() + 1000));
  await subject.run(26);
  expect(await subject.facts()).toMatchObject({ state: 'recovered', cycle: 'paid', failures: 1 });
  expect(provider.renewals().filter(item => item.customer === declined.customer)).toHaveLength(2);
}

it('charges a new card once after the expired one was replaced and the customer confirmed the link', () => withStore(async (provider, store, adapter) => {
  const subject = await overdue(store, provider, adapter);
  provider.state.decline = { type: 'card_error', code: 'expired_card' };
  const declined = await decline(subject, provider, 0);
  const link = await customer(subject, subject.at(0));
  // The page does not offer to confirm the card that was refused for good.
  for (const action of ['read', 'authorize'] as const) expect(await link.open(action)).toMatchObject({ ok: true, value: { state: 'method_unavailable' } });
  const card = await replaceCard(subject, adapter);
  expect(await card.answer).toEqual({ status: 'replaced' });
  expect(await cardOf(subject)).toBe(card.reference);
  // The new card alone is no permission to charge it for this renewal now.
  for (const hours of [25, 49]) await subject.run(hours);
  expect(provider.renewals().filter(row => row.customer === declined.customer)).toHaveLength(1);
  expect(await link.open('read')).toMatchObject({ ok: true, value: { state: 'exhausted' } });
  expect(await link.open('authorize')).toMatchObject({ ok: true, value: { state: 'authorized_retry', renewal: { phase: 'scheduled' } } });
  const at = () => new Date(Date.now() + 1000);
  await Promise.all([renewal(adapter, at()), renewal(adapter, at())]);
  await paidWith(subject, provider, adapter, card.reference, declined);
  // The next renewal uses the new card too.
  await renewal(adapter, new Date((await subject.facts()).next_cycle_at.getTime() + 1000));
  const all = provider.renewals().filter(row => row.customer === declined.customer);
  expect(all).toHaveLength(3);
  expect(all.at(-1)).toMatchObject({ payment_method: card.reference, status: 'succeeded' });
}), 180_000);

it('offers no card replacement in a store with only the supplied parts, and its link page confirms no refused card', () => withStore(async (provider, store, adapter) => {
  const subject = await subscribed(store, provider, adapter);
  provider.state.decline = { type: 'card_error', code: 'expired_card' };
  await decline(subject, provider, 0);
  const link = await customer(subject, subject.at(0)), saved = await cardOf(subject);
  const { value: account } = await store.as('account.read', link.client, {}) as unknown as { value: { renewal: { subscriptions: { subscriptionId: string; cardBinding: { kind: string; methodId: string } }[] } } };
  const { cardBinding } = account.renewal.subscriptions.find(row => row.subscriptionId === subject.id)!;
  expect(cardBinding).toMatchObject({ kind: 'unavailable', methodId: expect.any(String) });
  expect(await store.as('account.paymentMethods', link.client, {})).toMatchObject({ ok: true, value: { setupAvailable: false } });
  expect(await store.as('account.paymentMethodSetup', link.client, { subscriptionId: subject.id, methodId: cardBinding.methodId, requestId: randomUUID(), phase: 'start' }))
    .toMatchObject({ ok: true, value: { status: 'unconfigured' } });
  expect(await cardOf(subject)).toBe(saved);
  for (const action of ['read', 'authorize'] as const) expect(await link.open(action)).toMatchObject({ ok: true, value: { state: 'method_unavailable' } });
  await renewal(adapter, new Date(Date.now() + 1000));
  expect(subject.mine()).toHaveLength(1);
}), 120_000);

it('charges a new card on the date of the next retry, and moves no confirmation of the old card to it', () => withStore(async (provider, store, adapter) => {
  const subject = await subscribed(store, provider, adapter);
  const declined = await decline(subject, provider, 0);
  const card = await replaceCard(subject, adapter);
  expect(await card.answer).toEqual({ status: 'replaced' });
  await subject.run(23);
  expect(provider.renewals().filter(row => row.customer === declined.customer)).toHaveLength(1);
  await subject.run(25);
  await paidWith(subject, provider, adapter, card.reference, declined);

  const confirmed = await overdue(store, provider, adapter);
  const old = await decline(confirmed, provider, 0);
  const link = await customer(confirmed, confirmed.at(0));
  expect(await link.open('authorize')).toMatchObject({ ok: true, value: { state: 'authorized_retry' } });
  const next = await replaceCard(confirmed, adapter);
  expect(await next.answer).toEqual({ status: 'replaced' });
  expect(await ofSubject(confirmed, await renewal(adapter, new Date(Date.now() + 1000)))).toEqual([expect.objectContaining({ reason: 'customer_confirmation_ended', nextStep: 'send_a_new_payment_link' })]);
  expect(provider.renewals().filter(row => row.customer === old.customer)).toEqual([old]);
  await signedIn(confirmed);
  const fresh = await operatorLink(confirmed);
  expect(await fresh.page!.open('authorize')).toMatchObject({ ok: true, value: { state: 'authorized_retry', renewal: { phase: 'scheduled' } } });
  await renewal(adapter, new Date(Date.now() + 1000));
  await paidWith(confirmed, provider, adapter, next.reference, old);
}), 240_000);

const advice = /Cancel the subscription in your account and place a new order with another card|Anuluj subskrypcję na swoim koncie i złóż nowe zamówienie z inną kartą/u;
/** The reason that the customer reads in the account. */
async function accountIssue(store: Store, subject: Subject, client: { id: string; principal_id: string }) {
  const { value } = await store.as('account.read', client, {}) as unknown as { value: { renewal: { subscriptions: { subscriptionId: string; review?: { issue: string } }[] } } };
  return value.renewal.subscriptions.find(row => row.subscriptionId === subject.id)?.review?.issue;
}

it('lets an operator send another link after the first one was used and the payment was declined for good again', () => withStore(async (provider, store, adapter) => {
  const subject = await overdue(store, provider, adapter);
  provider.state.decline = { type: 'card_error', code: 'expired_card' };
  const declined = await decline(subject, provider, 0);
  const replace = async () => expect(await (await replaceCard(subject, adapter)).answer).toEqual({ status: 'replaced' });
  const now = () => new Date(), scheduled = { ok: true, value: { state: 'authorized_retry', renewal: { phase: 'scheduled' } } };
  const send = async () => {
    const link = await operatorLink(subject);
    expect(link.answer).toMatchObject({ ok: true });
    // The new link counts. A second one is refused while the customer can use it.
    expect((await operatorLink(subject)).answer).toMatchObject({ ok: false });
    expect(await link.replay!()).toMatchObject({ ok: true, replayed: true });
    return { ...link.page!, replay: link.replay! };
  };
  await replace();
  // The new card works, so nothing tells the customer to cancel.
  const first = await send();
  expect(first.body).not.toMatch(advice);
  expect(await accountIssue(store, subject, first.client)).toBe('confirmation');
  expect(await first.open('authorize')).toMatchObject(scheduled);
  // The customer changes the card after the confirmation, which ends the confirmation.
  await replace();
  expect(await (await send()).open('authorize')).toMatchObject(scheduled);
  provider.state.renewal = 'declined';
  await renewal(adapter, now());
  provider.state.renewal = 'succeeded';
  expect(await subject.facts()).toMatchObject({ state: 'waiting', retry_attempt: 2, decision: { route: 'customer', failureClass: 'hard_do_not_retry' } });
  const last = await send();
  expect(last.body).toMatch(advice);
  expect(await accountIssue(store, subject, last.client)).toBe('final');
  expect(await last.open('authorize')).toMatchObject({ ok: true, value: { state: 'method_unavailable' } });
  await replace();
  expect(await last.replay()).toMatchObject({ ok: true, replayed: true });
  expect(await last.open('authorize')).toMatchObject(scheduled);
  await renewal(adapter, now());
  const all = provider.renewals().filter(row => row.customer === declined.customer);
  expect(all.map(row => row.status)).toEqual(['canceled', 'canceled', 'succeeded']);
}), 240_000);

it('sends no new link while the next run will charge the confirmation, and one again after it was used or ended', () => withStore(async (provider, store, adapter) => {
  const confirmed = async (origin: 'message' | 'operator') => {
    const subject = await overdue(store, provider, adapter);
    await decline(subject, provider, 0);
    const sent = origin === 'operator' ? await operatorLink(subject) : undefined;
    const link = sent?.page ?? await customer(subject, subject.at(0));
    expect(await link.open('authorize')).toMatchObject({ ok: true, value: { state: 'authorized_retry', renewal: { phase: 'scheduled' } } });
    // The operator repeats a command whose reply was lost, also after the customer confirmed.
    if (sent) expect(await sent.replay!()).toMatchObject({ ok: true, replayed: true });
    return subject;
  };
  const linkOf = async (subject: Subject) => {
    const operator = randomUUID();
    await owner.query('INSERT INTO public.platform_communication_operators(principal_id,active) VALUES($1,true)', [operator]);
    return (await readRecoveryCase(runtime, operator, (await subject.facts()).operation, false, 72))?.link;
  };
  const soon = () => new Date(Date.now() + 1000);
  for (const origin of ['message', 'operator'] as const) {
    const subject = await confirmed(origin);
    expect(await linkOf(subject)).toBe('confirmed');
    expect((await operatorLink(subject)).answer).toMatchObject({ ok: false });
    // The run uses the confirmation, and the card is declined again.
    provider.state.renewal = 'declined';
    await renewal(adapter, soon());
    provider.state.renewal = 'succeeded';
    expect(subject.mine()).toHaveLength(2);
    expect(await subject.facts()).toMatchObject({ state: 'waiting', retry_attempt: 2 });
    expect((await operatorLink(subject)).answer).toMatchObject({ ok: true });
  }
  // The run cannot use the confirmation of a replaced card, so the operator can send a link at once.
  const replaced = await confirmed('message');
  expect(await (await replaceCard(replaced, adapter)).answer).toEqual({ status: 'replaced' });
  expect(await linkOf(replaced)).toBe('eligible');
  expect((await operatorLink(replaced)).answer).toMatchObject({ ok: true });
  expect(await ofSubject(replaced, await renewal(adapter, soon()))).toEqual([expect.objectContaining({ reason: 'customer_confirmation_ended' })]);
  expect(await linkOf(replaced)).toBe('existing');
}), 240_000);

it('cannot substitute mailed consent for issuer authentication', () => withStore(async (provider, store, adapter) => {
  const subject = await overdue(store, provider, adapter);
  provider.state.decline = { type: 'card_error', code: 'authentication_required' };
  await decline(subject, provider, 0);
  const link = await customer(subject, subject.at(0));
  for (let pass = 0; pass < 2; pass++) {
    expect(await link.open('authorize')).toMatchObject({ ok: false });
    await subject.run(26 + pass);
    expect(await subject.facts()).toMatchObject({ failure_class: 'sca_required', decision: { route: 'customer' }, attempt_sequence: 0 });
    expect(subject.mine()).toHaveLength(1);
  }
}), 120_000);

it('lets an operator renew an overdue confirmation for a replacement card', () => withStore(async (provider, store, adapter) => {
  const subject = await overdue(store, provider, adapter);
  provider.state.decline = { type: 'card_error', code: 'expired_card' };
  const declined = await decline(subject, provider, 0);
  const initial = await customer(subject, subject.at(0));
  const card = await replaceCard(subject, adapter);
  expect(await card.answer).toEqual({ status: 'replaced' });
  expect(await initial.open('authorize')).toMatchObject({ ok: true, value: { state: 'authorized_retry' } });
  expect((await subject.facts()).decision).toMatchObject({ route: 'authorized' });
  expect((await operatorLink(subject)).answer).toMatchObject({ ok: false });
  // The renewal job stood still for more than three days, and the customer's link has not ended yet.
  await owner.query("UPDATE public.subscription_retry_obligations SET next_retry_at=now()-interval '73 hours' WHERE subscription_id=$1", [subject.id]);
  expect(await ofSubject(subject, await renewal(adapter, new Date()))).toEqual([expect.objectContaining({ reason: 'retry_overdue', nextStep: 'send_a_new_payment_link' })]);
  const link = await operatorLink(subject);
  expect(link.answer).toMatchObject({ ok: true });
  // The new link ended the old confirmation, so a run charges nothing before the customer confirms again.
  expect(await ofSubject(subject, await renewal(adapter, new Date()))).toEqual([expect.objectContaining({ reason: 'customer_confirmation_ended' })]);
  expect(subject.mine()).toHaveLength(1);
  expect(await link.page!.open('authorize')).toMatchObject({ ok: true, value: { state: 'authorized_retry' } });
  await renewal(adapter, new Date(Date.now() + 1000));
  await paidWith(subject, provider, adapter, card.reference, declined);
}), 120_000);

it('still sends a stored message about a refused card when the customer replaced the card before the send', () => withStore(async (provider, store, adapter) => {
  const subject = await subscribed(store, provider, adapter);
  await declineLater(subject, provider, 0, { type: 'card_error', code: 'card_declined', decline_code: 'lost_card' });
  const target = join(directory, `care-${randomUUID()}`), link = await customer(subject, subject.at(0), target);
  expect(link.body).toMatch(advice);
  expect(await (await replaceCard(subject, adapter)).answer).toEqual({ status: 'replaced' });
  // The worker stopped after it stored the message and before it recorded the send.
  const { rows: [notice] } = await owner.query(`UPDATE public.subscription_dunning_notifications SET status='sending', attempt_count=1, sent_at=NULL,
    claim_token=gen_random_uuid(), lease_expires_at=now()-interval '1 second' WHERE subscription_id=$1 AND notification_kind='payment_expired' AND recipient_kind='customer' AND status='sent' RETURNING id`, [subject.id]);
  await owner.query('DELETE FROM public.transactional_delivery_receipts WHERE idempotency_key=$1', [`subscription-notice:dunning:${notice.id}`]);
  const status = async () => (await owner.query('SELECT status FROM public.subscription_dunning_notifications WHERE id=$1', [notice.id])).rows[0].status;
  for (let pass = 0; pass < 5 && await status() === 'sending'; pass++) await customer(subject, subject.at(0), target);
  expect(await status()).toBe('sent');
  expect((await customer(subject, subject.at(0), target)).body).toBe(link.body);
}), 240_000);

it('ends the retry and the payment link when the customer cancels, and takes a new order with another card', () => withStore(async (provider, store, adapter) => {
  for (const final of [false, true]) {
    const subject = await subscribed(store, provider, adapter);
    provider.state.decline = final ? { type: 'card_error', code: 'expired_card' } : insufficient;
    const declined = await decline(subject, provider, 0);
    const link = await customer(subject, subject.at(0));
    if (final) expect(link.body).toMatch(advice); else expect(link.body).not.toMatch(advice);
    expect(await store.as('subscription.cancelDirect', link.client, { subscriptionRef: subject.id })).toMatchObject({ ok: true });
    const { rows: [state] } = await owner.query(`SELECT s.status AS subscription, d.status AS case, o.status AS order, c.status AS cycle, client.email,
        (SELECT count(*)::int FROM public.commerce_checkout_recovery_tokens t WHERE t.order_id=o.id AND t.revoked_at IS NULL) AS links
      FROM public.subscriptions s JOIN public.clients client ON client.id=s.client_id JOIN public.subscription_dunning_cases d ON d.subscription_id=s.id
      JOIN public.subscription_cycles c ON c.id=d.cycle_id JOIN public.commerce_orders o ON o.subscription_cycle_id=c.id WHERE s.id=$1`, [subject.id]);
    expect(state).toMatchObject({ subscription: 'cancelled', case: 'cancelled', order: 'cancelled', cycle: 'cancelled', links: 0 });
    for (const action of ['read', 'authorize'] as const) expect(await link.open(action)).toMatchObject({ ok: false });
    expect((await operatorLink(subject)).answer).toMatchObject({ ok: false });
    for (const hours of [25, 24 * 5]) await subject.run(hours);
    await renewal(adapter, new Date(Date.now() + 1000));
    expect(subject.mine()).toEqual([declined]);
    expect(await exceptions(subject)).toEqual([]);
    // The same buyer orders again. The new subscription renews with the new card.
    const next = await subscribed(store, provider, adapter, state.email);
    const { rows } = await owner.query('SELECT s.status FROM public.subscriptions s JOIN public.clients c ON c.id=s.client_id WHERE c.email=$1 ORDER BY s.created_at', [state.email]);
    expect(rows).toEqual([{ status: 'cancelled' }, { status: 'active' }]);
    await next.run(0);
    expect(next.mine()).toEqual([expect.objectContaining({ status: 'succeeded' })]);
    expect(next.mine()[0]!.payment_method).not.toBe(declined.payment_method);
    expect(subject.mine()).toEqual([declined]);
  }
}), 240_000);

it('keeps the card while a payment of the renewal has no result, and when a run prepares one at the same moment', () => withStore(async (provider, store, adapter) => {
  const first = await subscribed(store, provider, adapter);
  provider.state.renewal = 'lost';
  await first.run(0);
  expect(await (await replaceCard(first, adapter)).answer).toEqual({ status: 'unavailable' });

  const retried = await subscribed(store, provider, adapter);
  await decline(retried, provider, 0);
  await lost(retried, provider, 25);
  expect(await (await replaceCard(retried, adapter)).answer).toEqual({ status: 'unavailable' });

  const racing = await subscribed(store, provider, adapter);
  await decline(racing, provider, 0);
  const before = await cardOf(racing), run = await owner.connect();
  try {
    // A run holds the subscription, and its preparation is committed only after the replacement took its view of the data.
    await run.query('BEGIN');
    await run.query('SELECT id FROM public.subscriptions WHERE id=$1 FOR UPDATE', [racing.id]);
    const { answer } = await replaceCard(racing, adapter);
    const settled = answer.then(value => value, (error: { code?: string }) => error.code);
    await expect.poll(async () => (await owner.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type='Lock' AND query LIKE 'SELECT s.id, public.subscription_method_health_read%'")).rows[0].n).toBe(1);
    await run.query("UPDATE public.subscription_retry_obligations SET updated_at=now() WHERE subscription_id=$1", [racing.id]);
    await run.query('COMMIT');
    expect(await settled).toBe('40001');
  } finally { await run.query('ROLLBACK'); run.release(); }
  expect(await cardOf(racing)).toBe(before);
}), 180_000);

it('charges nothing without a retry date, and no confirmation charges beside a collected payment', () => withStore(async (provider, store, adapter) => {
  const subject = await overdue(store, provider, adapter);
  const collected = await decline(subject, provider, 0);
  const link = await customer(subject, subject.at(0));
  // The provider collected the first payment, and the store cannot record it. The operator ends the automatic retry.
  Object.assign(collected, { status: 'succeeded', amount_received: collected.amount });
  await owner.query('UPDATE public.subscription_retry_obligations SET next_retry_at=NULL WHERE subscription_id=$1', [subject.id]);
  for (const hours of [25, 26]) expect(await ofSubject(subject, await subject.run(hours))).toEqual([]);
  // The old link still sets a new date. Only the provider's answer stands before a second charge then.
  expect(await link.open('authorize')).toMatchObject({ ok: true, value: { state: 'authorized_retry' } });
  expect(await ofSubject(subject, await renewal(adapter, new Date(Date.now() + 1000)))).toEqual([expect.objectContaining({ status: 'deferred', reason: 'earlier_payment_unresolved' })]);
  expect(subject.mine()).toEqual([expect.objectContaining({ status: 'succeeded' })]);
  expect(await subject.facts()).toMatchObject({ state: 'waiting', attempt_sequence: 0 });
}), 120_000);

it('opens the recovery case in the next runs when the process stopped right after the decline was recorded', () => withStore(async (provider, store, adapter) => {
  const subject = await subscribed(store, provider, adapter);
  const cases = async () => (await owner.query(`SELECT c.status, c.retry_attempt, o.case_id=c.id AS linked FROM public.subscription_dunning_cases c
    JOIN public.subscription_retry_obligations o ON o.subscription_id=c.subscription_id WHERE c.subscription_id=$1`, [subject.id])).rows;
  await owner.query(`CREATE FUNCTION public.stop_before_case() RETURNS trigger LANGUAGE plpgsql AS $stop$ BEGIN RAISE EXCEPTION 'synthetic stop'; END $stop$`);
  try {
    // The first charge, and then the first retry.
    for (const [attempt, hours] of [[1, 0], [2, 25]] as const) {
      await owner.query('CREATE TRIGGER stop_before_case BEFORE INSERT OR UPDATE ON public.subscription_dunning_cases FOR EACH ROW EXECUTE FUNCTION public.stop_before_case()');
      await decline(subject, provider, hours);
      expect(subject.mine()).toHaveLength(attempt);
      expect(await subject.facts()).toMatchObject({ state: 'waiting', retry_attempt: attempt, failures: attempt, notices: attempt - 1 });
      await owner.query('DROP TRIGGER stop_before_case ON public.subscription_dunning_cases');
      for (const later of [hours + 1, hours + 2]) await subject.run(later);
      expect(await cases(), `attempt ${attempt}`).toEqual([{ status: 'open', retry_attempt: attempt, linked: true }]);
      expect(await subject.facts()).toMatchObject({ failures: attempt, notices: attempt });
      expect(subject.mine()).toHaveLength(attempt);
    }
    await subject.run(25 + 49);
    await paid(subject, 25 + 49);
  } finally {
    await owner.query('DROP FUNCTION public.stop_before_case() CASCADE');
  }
}), 180_000);

it('leaves the retries of another demo in the same database to its own worker', () => withStore(async (provider, store, adapter) => {
  const theirs = await subscribed(store, provider, adapter), subject = await subscribed(store, provider, adapter);
  // One run charges both, because the second one was sold later.
  await decline(subject, provider, 0);
  const [declined] = theirs.mine();
  const sold = (id: string) => owner.query('UPDATE public.subscription_renewal_terms SET stock_source_key=$2 WHERE subscription_id=$1', [theirs.id, `starter-demo:${id}`]);
  await sold(Object.keys(configurations).find(id => id !== config.id)!);
  await owner.query("UPDATE public.subscription_retry_obligations SET next_retry_at=next_retry_at-interval '1 hour' WHERE subscription_id=$1", [theirs.id]);
  // Their retry is due first. It is neither checked nor closed, and it takes no place of this store.
  const result = await subject.run(25, { ...config, renewal: { ...config.renewal, batchLimit: 1 } });
  expect(await ofSubject(theirs, result)).toEqual([]);
  expect(theirs.mine()).toEqual([declined]);
  expect(declined).toMatchObject({ status: 'requires_payment_method' });
  expect(subject.mine()).toHaveLength(2);
  await sold(config.id);
  await subject.run(25);
  expect(theirs.mine()).toHaveLength(2);
  expect(declined).toMatchObject({ status: 'canceled' });
}), 120_000);

it('sends no payment when the permission is withdrawn after the customer confirmed the link', () => withStore(async (provider, store, adapter) => {
  const subject = await overdue(store, provider, adapter);
  await decline(subject, provider, 0);
  const link = await customer(subject, subject.at(0));
  expect(await link.open('authorize')).toMatchObject({ ok: true, value: { state: 'authorized_retry' } });
  await owner.query(`UPDATE public.subscription_renewal_terms SET ${withdrawn} WHERE subscription_id=$1`, [subject.id]);
  expect(await ofSubject(subject, await renewal(adapter, new Date(Date.now() + 1000)))).toEqual([expect.objectContaining({ reason: 'renewal_consent_withdrawn' })]);
  expect(subject.mine()).toHaveLength(1);
  expect(await subject.facts()).toMatchObject({ state: 'waiting' });
}), 120_000);

it('tells the customer that a newer link was sent when the old one is opened', () => withStore(async (provider, store, adapter) => {
  const subject = await subscribed(store, provider, adapter);
  await decline(subject, provider, 0);
  const old = await customer(subject, subject.at(0));
  await decline(subject, provider, 25);
  const newer = await customer(subject, subject.at(25));
  for (const action of ['read', 'authorize'] as const) expect(await old.open(action)).toEqual({ ok: false, code: 'starter_recovery_link_replaced' });
  expect(await newer.open('read')).toMatchObject({ ok: true, value: { state: 'awaiting_confirmation' } });
}), 120_000);
