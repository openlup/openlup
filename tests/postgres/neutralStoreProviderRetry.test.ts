import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Pool } from 'pg';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { createPlatformPostgresMigrationRunner, qualifiedPostgresStartupOptions } from '@openlup/platform/migrations';
import type { PaymentAdapter } from '@openlup/platform/payments/contracts';
import { connectInstaller, holdStoreJobs, readHeldJobs, releaseStoreJobs } from '../../examples/neutral-store/installation/held-jobs.ts';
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
import { readRecoveryCase, readRecoveryPage } from '../../examples/neutral-store/host/renewal-review.ts';
import { createApplication } from '../../examples/neutral-store/host/server.ts';
import { countUnconfirmedRenewals, readExceptions } from '../../examples/neutral-store/host/support-exceptions.ts';
import { referenceCardProvider } from '../../examples/neutral-store/host/us-exclusive-tax.ts';
import { configurations } from '../../examples/neutral-store/owned/store.config.ts';
import type { StoreConfig } from '../../examples/neutral-store/shared/config.ts';
import { unconfirmedPaymentAdvice } from '../../examples/neutral-store/shared/recovery-config.ts';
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
  // A copy of the database ends the idle connections.
  for (const pool of [owner, runtime]) pool.on('error', () => {});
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
async function host(paymentAdapter?: PaymentAdapter, database = runtimeUrl) {
  const server: Server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as { port: number };
  const bindings = await composeNativeBindings(database, createOriginPolicy(config, port), config, keyring, publicationPassword,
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

type Call = 'create' | 'read' | 'cancel' | 'list' | 'refund' | 'refunds';
interface Refund { id: string; payment_intent: string; amount: number; currency: string; status: string; metadata: Record<string, string>; key: string }
const formMetadata = (form: URLSearchParams) => Object.fromEntries([...form].flatMap(([key, value]) => key.startsWith('metadata[') ? [[key.slice(9, -1), value]] : []));
/** The provider at its HTTP boundary. The real transport, SDK client and card adapter run above it. */
function cardProvider() {
  const intents: Row[] = [], refunds: Refund[] = [];
  /** The provider answers a repeated request with the first payment, until it forgets the key. */
  const keys = new Map<string, Row>();
  const state: { renewal: 'declined' | 'processing' | 'succeeded' | 'lost'; before?: (call: Call, row?: Row) => void | Promise<void>;
    /** Runs after the provider returned the money and before its reply arrives. */
    refunded?: (refund: Refund) => void | Promise<void>;
    /** Runs after the provider has the payment and before its reply arrives. It can change the reply. */
    reply?: (row: Row) => Promise<Row>;
    /** The number of payments in one page of the list. */
    page?: number; decline: { type: string; code: string; decline_code?: string } } = { renewal: 'declined', decline: insufficient };
  const reply = (body: object, status = 200) => Object.assign(new sdk.HttpClientResponse(status, {}), { toJSON: async () => structuredClone(body), getRawResponse: () => ({}) });
  const shown = (row: Row) => reply({ ...row, object: 'payment_intent', client_secret: `${row.id}_secret` });
  const http = async (_host: string, _port: string, path: string, method: string, headers: object, data?: string) => {
    const key = String(Object.entries(headers).find(([name]) => name.toLowerCase() === 'idempotency-key')?.[1] ?? '');
    if (path === '/v1/account') return reply({ object: 'account', id: account });
    if (path === '/v1/balance') return reply({ object: 'balance', livemode: false });
    if (path === '/v1/customers') return reply({ id: `cus_${randomUUID().replaceAll('-', '')}`, object: 'customer' });
    if (method === 'POST' && path === '/v1/payment_intents') {
      await state.before?.('create');
      const form = new URLSearchParams(data ?? '');
      if (keys.has(key)) return shown(keys.get(key)!);
      const row: Row = { id: `pi_${randomUUID().replaceAll('-', '')}`, status: 'requires_payment_method', amount: Number(form.get('amount')),
        amount_received: 0, currency: form.get('currency')!, customer: form.get('customer'), payment_method: form.get('payment_method'),
        metadata: formMetadata(form),
        setup_future_usage: form.get('setup_future_usage'), off: form.get('off_session') === 'true', latest_charge: null };
      intents.push(row);
      keys.set(key, row);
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
    const query = new URL(path, 'http://provider.test').searchParams;
    if (method === 'GET' && path.startsWith('/v1/payment_intents?')) {
      await state.before?.('list');
      const all = intents.filter(row => row.customer === query.get('customer')).reverse();
      const from = all.findIndex(row => row.id === query.get('starting_after')) + 1, limit = Math.min(Number(query.get('limit')), state.page ?? 100);
      return reply({ object: 'list', url: '/v1/payment_intents', data: all.slice(from, from + limit), has_more: all.length > from + limit });
    }
    if (path.startsWith('/v1/refunds')) {
      if (method === 'GET') {
        await state.before?.('refunds');
        return reply({ object: 'list', url: '/v1/refunds', data: refunds.filter(refund => refund.payment_intent === query.get('payment_intent')), has_more: false });
      }
      const form = new URLSearchParams(data ?? ''), paid = intents.find(item => item.id === form.get('payment_intent'))!;
      await state.before?.('refund', paid);
      const back = refunds.filter(refund => refund.payment_intent === paid.id && refund.status !== 'failed').reduce((sum, refund) => sum + refund.amount, 0);
      if (back + Number(form.get('amount')) > paid.amount) {
        return reply({ error: { type: 'invalid_request_error', code: back >= paid.amount ? 'charge_already_refunded' : 'amount_too_large', message: 'synthetic' } }, 400);
      }
      const refund: Refund = { id: `re_${randomUUID().replaceAll('-', '')}`, payment_intent: paid.id, amount: Number(form.get('amount')), currency: paid.currency,
        status: 'succeeded', metadata: formMetadata(form), key };
      refunds.push(refund);
      await state.refunded?.(refund);
      return reply({ ...refund, object: 'refund' });
    }
    const [, id, verb] = /^\/v1\/payment_intents\/([^/?]+)(?:\/(\w+))?/u.exec(path) ?? [];
    const row = intents.find(item => item.id === id)!;
    await state.before?.(verb === 'cancel' ? 'cancel' : 'read', row);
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
  return { intents, refunds, keys, state, http, event, renewals: () => intents.filter(row => row.off) };
}
type Provider = ReturnType<typeof cardProvider>;

/** `without`: what a store's own copy of the card client does not implement. */
async function cardAdapter(provider: Provider, ...without: ('listCustomerPaymentIntents' | 'createRefund')[]) {
  const transport = await openTestProvider({ secretKey: ['sk', 'test', 'Synthetic'].join('_'), accountRef: account }, { http: provider.http as never });
  const client = Object.fromEntries(Object.entries(createCardPaymentIntentClient(transport)).filter(([name]) => !(without as string[]).includes(name)));
  return createStripePaymentAdapter({ client, mode: 'test',
    supportedCurrencies: [config.market.currency], webhookSigningSecrets: [secret] });
}

interface Retry { operationId: string; status: string; reason?: string; nextStep?: string }
/** One paid subscription, and runs of the real renewal command at a chosen hour after its renewal date. */
async function subscribed(store: Store, provider: Provider, adapter: PaymentAdapter, email?: string, age = 0) {
  const order = await buy(store, email);
  const first = provider.intents.at(-1)!;
  Object.assign(first, { status: 'succeeded', amount_received: first.amount, payment_method: `pm_${randomUUID().replaceAll('-', '')}`, latest_charge: 'ch_first' });
  expect(await store.webhook(provider.event('payment_intent.succeeded', first))).toBe(200);
  const { rows: [subscription] } = await owner.query(`SELECT s.id, s.next_cycle_at FROM public.subscriptions s
    JOIN public.subscription_activations a ON a.subscription_id=s.id WHERE a.order_id=$1`, [order.orderRef]);
  if (age) {
    const aged = await owner.query(`WITH aged AS (
      UPDATE public.subscriptions SET next_cycle_at=date_trunc('milliseconds',now())-make_interval(hours=>$2::integer)
      WHERE id=$1 RETURNING id,next_cycle_at,cadence_days
    ) UPDATE public.subscription_cycles c SET scheduled_at=aged.next_cycle_at-aged.cadence_days*interval '1 day'
      FROM aged WHERE c.subscription_id=aged.id AND c.status='paid' RETURNING aged.next_cycle_at`, [subscription.id, age]);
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
  return subscribed(store, provider, adapter, undefined, 25);
}
// A payment that nobody found is refused after 72 hours, and only then can the customer confirm the next one.
function unfound(store: Store, provider: Provider, adapter: PaymentAdapter) {
  return subscribed(store, provider, adapter, undefined, 80);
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

const lostReference = "response_payload=a.response_payload||'{\"providerAttemptId\":null}'";
it('sends no new payment while an earlier one is not cancelled with nothing collected', () => withStore(async (provider, store, adapter) => {
  const cancelled: string[] = [];
  for (const [name, reason, arrange] of [
    ['collected', 'earlier_payment_unresolved', async (row: Row) => { Object.assign(row, { status: 'succeeded', amount_received: row.amount, latest_charge: 'ch_late' }); }],
    ['still running', 'earlier_payment_unresolved', async (row: Row) => { row.status = 'processing'; }],
    ['not readable', 'earlier_payment_unresolved', async () => { provider.state.before = call => { if (call === 'read') throw new Error('synthetic outage'); }; }],
    ['cancelled after a part was collected', 'earlier_payment_unresolved', async (row: Row) => { Object.assign(row, { status: 'canceled', amount_received: 1 }); }],
    ['of another amount', 'earlier_payment_unresolved', async (row: Row) => { row.amount += 1; }],
    ['without a saved reference or a list of the provider', 'earlier_payment_unresolved', async (_row: Row, subject: Subject) => {
      await attempts(subject, lostReference);
      provider.state.before = call => { if (call === 'list') throw new Error('synthetic outage'); };
    }],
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

it('finds an earlier payment without a saved reference in the list of the provider, and closes it before the retry', () => withStore(async (provider, store, adapter) => {
  const subject = await subscribed(store, provider, adapter);
  const row = await decline(subject, provider, 0);
  await attempts(subject, lostReference);
  await subject.run(25);
  expect(row.status).toBe('canceled');
  expect(subject.mine()).toHaveLength(2);
  await paid(subject, 25);
}), 120_000);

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

async function addAttemptOnPrepare(reference: string | null) {
  await betweenCheckAndCall(`INSERT INTO public.payment_provider_attempts SELECT (jsonb_populate_record(a, jsonb_build_object('id', gen_random_uuid(),
        'idempotency_key', 'synthetic:'||a.id, 'created_at', clock_timestamp(), 'response_payload', a.response_payload||jsonb_build_object('providerAttemptId', ${reference ? `'${reference}'` : 'NULL'})))).*
      FROM public.payment_provider_attempts a JOIN public.subscription_retry_obligations o ON o.settlement_intent_id=a.settlement_intent_id WHERE o.id=NEW.obligation_id;`);
}

it.each([
  'unfinished', 'provider', 'providerPaymentRef', 'intentRef', 'attemptRef', 'reported intent', 'reported account',
  'expected amount', 'expected currency', 'observed amount', 'observed currency',
] as const)('blocks a conflicting close before and after preparation: %s', problem => withStore(async (provider, store, adapter) => {
  const subject = await subscribed(store, provider, adapter);
  const original = await decline(subject, provider, 0);
  const newer = `pi_${randomUUID().replaceAll('-', '')}`;
  let disputed = original.id;
  const close = vi.spyOn(adapter.readbackPort, 'close').mockImplementation(async input => {
    const { identity, expectedMoney } = input;
    const answer = { ...input, kind: 'failed' as const, observedMoney: expectedMoney, providerOccurredAt: null };
    if (identity.providerPaymentRef !== disputed) return answer;
    switch (problem) {
      case 'unfinished': return { ...answer, unfinished: true as const };
      case 'reported intent': return { ...answer, intentRef: 'another' };
      case 'reported account': return { ...answer, providerAccountRef: 'another' };
      case 'expected amount': return { ...answer, expectedMoney: { ...expectedMoney, amountMinor: expectedMoney.amountMinor + 1 } };
      case 'expected currency': return { ...answer, expectedMoney: { ...expectedMoney, currency: 'XXX' } };
      case 'observed amount': return { ...answer, observedMoney: { ...expectedMoney, amountMinor: expectedMoney.amountMinor + 1 } };
      case 'observed currency': return { ...answer, observedMoney: { ...expectedMoney, currency: 'XXX' } };
      default: return { ...answer, identity: { ...identity, [problem]: 'another' } };
    }
  });
  const send = vi.spyOn(adapter.attemptPort, 'execute');
  const held = await subject.run(25);
  expect(close).toHaveBeenCalledTimes(1);
  expect(send).not.toHaveBeenCalled();
  expect(await ofSubject(subject, held)).toMatchObject([{ status: 'deferred', reason: 'earlier_payment_unresolved' }]);
  expect(await subject.facts()).toMatchObject({ state: 'waiting', attempt_sequence: 0 });

  disputed = newer;
  close.mockClear();
  await addAttemptOnPrepare(newer);
  await subject.run(26);
  expect(close.mock.calls.map(([input]) => input.identity.providerPaymentRef)).toEqual([original.id, newer]);
  expect(send).not.toHaveBeenCalled();
  expect(await subject.facts()).toMatchObject({ state: 'prepared', attempt_sequence: 1 });

  // Reconcile the unsent attempt so it cannot consume a readback slot in another case.
  provider.intents.push({ ...original, id: newer, payment_method: null, status: 'canceled' });
  original.status = 'canceled';
  await subject.run(28);
  expect(send).not.toHaveBeenCalled();
  expect(await subject.facts()).toMatchObject({ state: 'waiting', retry_attempt: 2 });
}), 120_000);

it('closes a payment that appeared after the check, or sends nothing', () => withStore(async (provider, store, adapter) => {
  for (const closable of [true, false]) {
    const subject = await subscribed(store, provider, adapter);
    const row = await decline(subject, provider, 0);
    const newer: Row = { ...row, id: `pi_${randomUUID().replaceAll('-', '')}`, payment_method: null };
    provider.intents.push(newer);
    await addAttemptOnPrepare(closable ? newer.id : null);
    if (!closable) provider.state.before = call => { if (call === 'list') throw new Error('synthetic outage'); };
    await subject.run(25);
    expect(newer.status).toBe(closable ? 'canceled' : 'requires_payment_method');
    expect(subject.mine()).toHaveLength(closable ? 2 : 1);
    if (!closable) expect(await subject.facts()).toMatchObject({ state: 'prepared', attempt_sequence: 1 });
    await owner.query('DROP TRIGGER between_check_and_call ON public.subscription_retry_receipts');
    if (!closable) {
      // The provider answers again. Nothing was sent, so the next retry gets its date and closes the newer payment too.
      delete provider.state.before;
      await subject.run(27);
      expect(await subject.facts()).toMatchObject({ state: 'waiting', retry_attempt: 2, failures: 2 });
      await subject.run(77);
      expect(newer.status).toBe('canceled');
      expect(subject.mine()).toHaveLength(2);
      await paid(subject, 77);
    }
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

it('books the payment that a signed event names once, also when the store cannot tell which charge it was', () => withStore(async (provider, store, adapter) => {
  for (const [name, change] of [
    ['the event names the earlier payment', async (_subject: Subject, first: Row) => Object.assign(first, { status: 'succeeded', amount_received: first.amount })],
    ['an earlier payment has no saved reference', async (subject: Subject) => {
      await attempts(subject, lostReference);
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
    for (let times = 0; times < 2; times++) expect(await subject.event('payment_intent.succeeded', row, 25), name).toBe(200);
    const booked = await subject.facts();
    expect(booked, name).toMatchObject({ state: 'recovered', cycle: 'paid', failures: 1 });
    // When the provider collected both payments, the other one goes back.
    for (const item of subject.mine()) if (item.status === 'succeeded') collect(subject, item, 25);
    for (const hours of [27, 28, 52]) await subject.run(hours);
    expect(kept(subject, provider), name).toEqual([row]);
    expect(await subject.facts(), name).toEqual(booked);
    expect(subject.mine(), name).toHaveLength(2);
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
  for (let pass = 0; pass < 20 && notices.length === 0; pass++) {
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

it.each([
  ['a processing error of the issuer', 'soft_retryable', { type: 'card_error', code: 'processing_error' }],
] as const)('retries by itself after %s', (_name, failureClass, answer) => withStore(async (provider, store, adapter) => {
  const subject = await subscribed(store, provider, adapter);
  provider.state.decline = answer;
  await decline(subject, provider, 0);
  // A code that the store does not know is no answer yet. The next run reads the refusal at the provider.
  await subject.run(1);
  expect(await subject.facts()).toMatchObject({ state: 'waiting', retry_attempt: 1, failures: 1, notices: 1, failure_class: failureClass, decision: { route: 'retry', failureClass } });
  // The one message names the date of the next try, and the panel shows no fault.
  const link = await customer(subject, subject.at(1));
  expect(link.body).toContain(config.renewal.notices.copy[config.renewal.notices.locale]!.retry);
  expect(link.body).not.toContain(unconfirmedPaymentAdvice(config.renewal.notices.locale));
  expect(await exceptions(subject)).toEqual([]);
  await subject.run(23);
  expect(subject.mine()).toHaveLength(1);
  await subject.run(26);
  expect(subject.mine()).toHaveLength(2);
  await paid(subject, 26);
}), 120_000);

it.each([
  ['a decline code that it does not know', { type: 'card_error', code: 'card_declined', decline_code: 'generic_decline' }],
  ['a decline that the bank does not explain', { type: 'card_error', code: 'card_declined', decline_code: 'do_not_honor' }],
  ['a code that it does not know', { type: 'card_error', code: 'synthetic_code' }],
] as const)('leaves %s to the signed event or a person, and gives it no retry date', (_name, answer) => withStore(async (provider, store, adapter) => {
  // Refused in the reply: the store saved no reference, so no event of this payment can end it.
  const direct = await subscribed(store, provider, adapter);
  provider.state.decline = answer;
  await decline(direct, provider, 0);
  for (const hours of [1, 26, 8 * 24]) await direct.run(hours);
  expect(await direct.facts()).toBeUndefined();
  expect(await renewed(direct)).toEqual([expect.objectContaining({ state: 'attempt_prepared', notices: 0 })]);
  expect(new Set(await askedOf(direct))).toEqual(new Set(['unreachable']));
  expect(direct.mine()).toHaveLength(1);
  // A person ends it: a cancelled payment collected nothing. The customer then confirms the next charge.
  direct.mine()[0]!.status = 'canceled';
  await direct.run(9 * 24);
  expect(await direct.facts()).toMatchObject({ state: 'waiting', failures: 1, notices: 1, failure_class: 'indeterminate', decision: { route: 'customer' } });

  // Refused later: the reference is saved, and the signed event records the refusal.
  const later = await subscribed(store, provider, adapter);
  await declineLater(later, provider, 0, answer);
  expect(await later.facts()).toMatchObject({ state: 'waiting', failures: 1, notices: 1, failure_class: 'indeterminate', decision: { route: 'customer' } });
  expect((await customer(later, later.at(0))).body).not.toContain(config.renewal.notices.copy[config.renewal.notices.locale]!.retry);
  for (const hours of [26, 8 * 24]) await later.run(hours);
  expect(later.mine()).toHaveLength(1);
}), 120_000);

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

const seconds = (at: Date) => Math.floor(at.getTime() / 1000);
/** The provider collected this payment, and its record says when. */
function collect(subject: Subject, row: Row, hours: number) {
  delete row.last_payment_error;
  return Object.assign(row, { status: 'succeeded', amount_received: row.amount, latest_charge: { id: `ch_${row.id}`, created: seconds(subject.at(hours)) } });
}
/** The first charge of a renewal. The provider has the payment, and its reply never arrives. */
async function lostFirst(subject: Subject, provider: Provider) {
  provider.state.renewal = 'lost';
  await subject.run(0);
  provider.state.renewal = 'succeeded';
  expect(subject.mine()).toHaveLength(1);
  return subject.mine()[0]!;
}
/** What the customer paid for this renewal in the end, as the provider holds it. */
const kept = (subject: Subject, provider: Provider) => subject.mine().filter(row => row.amount_received > 0
  && !provider.refunds.some(refund => refund.payment_intent === row.id && refund.status !== 'failed'));
const renewed = async (subject: Subject) => (await owner.query(`SELECT op.state, i.status AS intent, o.status AS order, c.status AS cycle, s.status AS subscription, s.next_cycle_at,
    s.next_cycle_at>$2 AS moved, (SELECT count(*)::int FROM public.subscription_dunning_notifications n JOIN public.subscription_dunning_cases d ON d.id=n.case_id
      WHERE d.subscription_id=s.id AND n.notification_kind='payment_failed' AND n.recipient_kind='customer') AS notices,
    (SELECT count(*)::int FROM public.commerce_checkout_recovery_tokens t WHERE t.order_id=o.id AND t.revoked_at IS NULL AND t.expires_at>now()) AS links,
    (SELECT count(*)::int FROM public.subscription_dunning_cases d WHERE d.subscription_id=s.id AND d.status='open') AS cases
  FROM public.subscriptions s JOIN public.subscription_renewal_operations op ON op.subscription_id=s.id
  JOIN public.commerce_settlement_intents i ON i.renewal_operation_id=op.id JOIN public.commerce_orders o ON o.id=i.order_id
  LEFT JOIN public.subscription_cycles c ON c.renewal_operation_id=op.id WHERE s.id=$1`, [subject.id, subject.renewalDate])).rows;
const pause = (store: Store, subject: Subject, client: { id: string; principal_id: string }) =>
  store.as('subscription.command', client, { subscriptionRef: subject.id, action: 'pause', pausePreset: '2_weeks' });
const settled = expect.objectContaining({ intent: 'settled', cycle: 'paid', moved: true, cases: 0, links: 0 });
const askedOf = async (subject: Subject) => (await owner.query(`SELECT r.provider_status AS answer FROM public.payment_provider_reconciliation_runs r
  JOIN public.commerce_settlement_intents i ON i.id=r.payment_intent_id JOIN public.subscription_renewal_operations op ON op.id=i.renewal_operation_id
  WHERE op.subscription_id=$1 AND r.payload->>'source'='renewal_payment_settle' ORDER BY r.checked_at`, [subject.id])).rows.map(row => row.answer as string);

it('books a renewal by itself when the provider has the money and the store lost the reply', () => withStore(async (provider, store, adapter) => {
  // The payment of this customer is on the second page of the provider's list.
  provider.state.page = 1;
  const subject = await subscribed(store, provider, adapter);
  const row = collect(subject, await lostFirst(subject, provider), 0);
  expect(await renewed(subject)).toEqual([expect.objectContaining({ state: 'attempt_prepared', moved: false })]);
  // Two workers at the same moment, and the signed event of the payment beside them.
  await Promise.all([subject.run(1), subject.run(1), subject.event('payment_intent.succeeded', row, 0)]);
  await subject.run(2);
  const booked = await renewed(subject);
  expect(booked).toEqual([settled]);
  // The event comes again, and later runs find nothing to do.
  for (let times = 0; times < 2; times++) expect(await subject.event('payment_intent.succeeded', row, 0)).toBe(200);
  for (const hours of [3, 25, 49]) await subject.run(hours);
  expect(await renewed(subject)).toEqual(booked);
  expect(subject.mine()).toEqual([row]);
  // No event ever comes, and one worker runs.
  const silent = await subscribed(store, provider, adapter), only = collect(silent, await lostFirst(silent, provider), 0);
  for (const hours of [1, 2, 25]) await silent.run(hours);
  expect(await renewed(silent)).toEqual([settled]);
  expect(silent.mine()).toEqual([only]);
  expect(provider.refunds).toEqual([]);
}), 120_000);

it('waits for the customer after a payment that was cancelled by hand, whose refusal nobody reported', () => withStore(async (provider, store, adapter) => {
  const subject = await subscribed(store, provider, adapter);
  Object.assign(await lostFirst(subject, provider), { last_payment_error: insufficient, status: 'canceled' });
  await subject.run(1);
  // A cancellation names no refusal, so it permits no automatic retry.
  expect(await subject.facts()).toMatchObject({ state: 'waiting', failures: 1, notices: 1, failure_class: 'indeterminate', decision: { route: 'customer' } });
  for (const hours of [26, 8 * 24]) await subject.run(hours);
  expect(subject.mine()).toHaveLength(1);
}), 120_000);

it('ends a renewal whose refusal nobody reported like one that an event refused, when the payment is open', () => withStore(async (provider, store, adapter) => {
  const subject = await subscribed(store, provider, adapter);
  Object.assign(await lostFirst(subject, provider), { last_payment_error: insufficient });
  await subject.run(1);
  expect(await subject.facts()).toMatchObject({ state: 'waiting', retry_attempt: 1, failures: 1, notices: 1, failure_class: 'soft_retryable', decision: { route: 'retry' } });
  expect((await customer(subject, subject.at(1))).expiresAt.getTime()).toBeGreaterThan(subject.at(24).getTime());
  // The event of the same refusal changes nothing. The retry charges once, a day after the refusal was recorded.
  expect(await subject.event('payment_intent.payment_failed', subject.mine()[0]!, 0)).toBe(200);
  expect(await subject.facts()).toMatchObject({ decision: { route: 'retry' } });
  await subject.run(24);
  expect(subject.mine()).toHaveLength(1);
  provider.state.reply = async row => collect(subject, row, 26);
  await subject.run(26);
  delete provider.state.reply;
  expect(await renewed(subject)).toEqual([settled]);
  expect(await subject.facts()).toMatchObject({ failures: 1, notices: 1 });
  expect(subject.mine().map(row => row.status)).toEqual(['canceled', 'succeeded']);
}), 120_000);

it('judges the refusal that the adapter reads with its advice, like the signed event', () => withStore(async (provider, store, adapter) => {
  const read = adapter.readbackPort.readPayment.bind(adapter.readbackPort);
  adapter.readbackPort.readPayment = async input => {
    const answer = await read(input);
    return 'refusal' in answer && answer.refusal ? { ...answer, refusal: { code: 'soft_retryable' as const, hints: [], adviceCode: 'do_not_try_again' as const } } : answer;
  };
  const subject = await subscribed(store, provider, adapter);
  Object.assign(await lostFirst(subject, provider), { last_payment_error: insufficient });
  await subject.run(1);
  expect(await subject.facts()).toMatchObject({ state: 'waiting', failures: 1, notices: 1, failure_class: 'hard_do_not_retry' });
  await subject.run(26);
  expect(subject.mine()).toHaveLength(1);
}), 120_000);

it('charges after a refusal of unknown cause only with the customer, and blocks no pause', () => withStore(async (provider, store, adapter) => {
  provider.state.decline = { type: 'card_error', code: 'card_declined' };
  const confirmed = await overdue(store, provider, adapter), pausing = await overdue(store, provider, adapter);
  for (const subject of [confirmed, pausing]) {
    await decline(subject, provider, 0);
    await subject.run(1);
    expect(await subject.facts()).toMatchObject({ state: 'waiting', failures: 1, notices: 1, failure_class: 'indeterminate', decision: { route: 'customer' } });
    await subject.run(26);
    expect(subject.mine()).toHaveLength(1);
  }
  const mail = join(directory, `care-${randomUUID()}`), { client } = await customer(pausing, pausing.at(1), mail);
  expect(await pause(store, pausing, client)).toMatchObject({ ok: true });
  expect(await renewed(pausing)).toEqual([expect.objectContaining({ subscription: 'paused' })]);
  const link = await customer(confirmed, confirmed.at(1), mail);
  expect(await link.open('authorize')).toMatchObject({ ok: true, value: { state: 'authorized_retry', renewal: { phase: 'scheduled' } } });
  await renewal(adapter, new Date(Date.now() + 1000));
  expect(confirmed.mine()).toHaveLength(2);
  await paid(confirmed, 25);
  // A payment that was cancelled without a decline names no cause either. The provider states that nothing was collected.
  const cancelled = await subscribed(store, provider, adapter);
  Object.assign(await lostFirst(cancelled, provider), { status: 'canceled' });
  await cancelled.run(1);
  expect(await cancelled.facts()).toMatchObject({ state: 'waiting', failures: 1, notices: 1, failure_class: 'indeterminate', decision: { route: 'customer' } });
  for (const hours of [26, 8 * 24]) await cancelled.run(hours);
  expect(cancelled.mine()).toHaveLength(1);
}), 180_000);

it('waits while the provider still collects, and asks less often', () => withStore(async (provider, store, adapter) => {
  const subject = await subscribed(store, provider, adapter);
  const row = Object.assign(await lostFirst(subject, provider), { status: 'processing' });
  // The worker runs every five minutes for two days.
  for (let minutes = 5; minutes <= 48 * 60; minutes += 5) if (minutes < 60 || minutes % 60 === 0) await subject.run(minutes / 60);
  const questions = await askedOf(subject);
  expect(new Set(questions)).toEqual(new Set(['processing']));
  expect(questions.length).toBeGreaterThan(8);
  expect(questions.length).toBeLessThan(30);
  expect(await renewed(subject)).toEqual([expect.objectContaining({ state: 'attempt_prepared', notices: 0 })]);
  collect(subject, row, 48);
  await subject.run(55);
  expect(await renewed(subject)).toEqual([settled]);
  expect(subject.mine()).toEqual([row]);
}), 240_000);

it('charges again only when the provider proves that it never received the first payment', () => withStore(async (provider, store, adapter) => {
  const subject = await subscribed(store, provider, adapter);
  provider.state.renewal = 'succeeded';
  provider.state.before = call => { if (call === 'create') throw new Error('synthetic outage'); };
  await subject.run(0);
  expect(subject.mine()).toHaveLength(0);
  // A moment later the request can still be on its way. Without the complete list there is no proof either.
  await subject.run(0.1);
  provider.state.before = call => { if (call === 'list' || call === 'create') throw new Error('synthetic outage'); };
  for (const hours of [1, 2, 3]) await subject.run(hours);
  provider.state.before = call => { if (call === 'create') throw new Error('synthetic outage'); };
  provider.state.page = 0;
  for (const hours of [4, 5, 6, 7]) await subject.run(hours);
  expect(new Set(await askedOf(subject))).toEqual(new Set(['not_found', 'unreachable']));
  expect(await renewed(subject)).toEqual([expect.objectContaining({ state: 'attempt_prepared', notices: 0 })]);
  delete provider.state.before;
  delete provider.state.page;
  await subject.run(9);
  expect(await subject.facts()).toMatchObject({ state: 'waiting', failures: 1, notices: 1, failure_class: 'soft_retryable' });
  await subject.run(32);
  expect(subject.mine()).toHaveLength(0);
  await subject.run(34);
  expect(subject.mine()).toHaveLength(1);
  await paid(subject, 34);
}), 120_000);

it.each([
  ['the permission for unattended charges', `UPDATE public.subscription_renewal_terms SET ${withdrawn} WHERE subscription_id=$1`],
  ['the saved card', 'UPDATE public.payment_method_refs SET active=false WHERE subscription_id=$1'],
] as const)('sends nothing for a payment that the provider never received once %s is gone', (_name, withdraw) => withStore(async (provider, store, adapter) => {
  const subject = await subscribed(store, provider, adapter);
  provider.state.renewal = 'succeeded';
  provider.state.before = call => { if (call === 'create') throw new Error('synthetic outage'); };
  await subject.run(0);
  delete provider.state.before;
  await subject.run(1);
  expect(await subject.facts()).toMatchObject({ state: 'waiting', failure_class: 'soft_retryable', decision: { route: 'retry' } });
  await owner.query(withdraw, [subject.id]);
  for (const hours of [26, 50, 8 * 24]) await subject.run(hours);
  expect(subject.mine()).toHaveLength(0);
  expect(await subject.facts()).toMatchObject({ state: 'waiting', attempt_sequence: 0 });
}), 120_000);

it('takes no list of another provider account as proof that a payment was never received', () => withStore(async (provider, store, adapter) => {
  const subject = await subscribed(store, provider, adapter);
  provider.state.before = call => { if (call === 'create') throw new Error('synthetic outage'); };
  await subject.run(0);
  delete provider.state.before;
  const charged = (accountRef: string) => owner.query(`UPDATE public.payment_provider_attempts a SET request_payload=a.request_payload||jsonb_build_object('paymentScope',jsonb_build_object('accountRef',$2::text))
    FROM public.commerce_settlement_intents i JOIN public.subscription_renewal_operations op ON op.id=i.renewal_operation_id WHERE a.settlement_intent_id=i.id AND op.subscription_id=$1`, [subject.id, accountRef]);
  // The renewal was charged on an earlier account of the store. The list of today's account is complete and does not know it.
  await charged('acct_EarlierSample');
  for (const hours of [1, 2]) await subject.run(hours);
  expect(await renewed(subject)).toEqual([expect.objectContaining({ state: 'attempt_prepared', notices: 0 })]);
  expect(new Set(await askedOf(subject))).toEqual(new Set(['not_found']));
  await charged(account);
  await subject.run(9);
  expect(await subject.facts()).toMatchObject({ state: 'waiting', failures: 1, failure_class: 'soft_retryable' });
}), 120_000);

it('asks about its own payments behind one of another demo and one that fails, also while renewals are off', () => withStore(async (provider, store, adapter) => {
  const theirs = await subscribed(store, provider, adapter), broken = await subscribed(store, provider, adapter), subject = await subscribed(store, provider, adapter);
  provider.state.renewal = 'lost';
  await subject.run(0);
  for (const row of [theirs, broken, subject]) collect(row, row.mine()[0]!, 0);
  // Both wait longer than the payment of this store, so their questions come first.
  for (const [row, minutes] of [[theirs, 9], [broken, 8]] as const) await owner.query(`UPDATE public.subscription_renewal_operations
    SET attempt_prepared_at=attempt_prepared_at-make_interval(mins=>$2) WHERE subscription_id=$1`, [row.id, minutes]);
  await owner.query('UPDATE public.subscription_renewal_terms SET stock_source_key=$2 WHERE subscription_id=$1', [theirs.id, `starter-demo:${Object.keys(configurations).find(id => id !== config.id)!}`]);
  const { rows: [intent] } = await owner.query('SELECT i.id FROM public.commerce_settlement_intents i JOIN public.subscription_renewal_operations op ON op.id=i.renewal_operation_id WHERE op.subscription_id=$1', [broken.id]);
  await owner.query(`CREATE FUNCTION public.synthetic_fault() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.id='${intent.id}' AND NEW.status='succeeded' THEN RAISE EXCEPTION 'synthetic_fault'; END IF; RETURN NEW; END; $$;
    CREATE TRIGGER synthetic_fault BEFORE UPDATE ON public.payment_provider_states FOR EACH ROW EXECUTE FUNCTION public.synthetic_fault()`);
  try {
    const off = { ...config, renewal: { ...config.renewal, enabled: false, batchLimit: 1 } };
    // A payment connection that cannot be composed hides no switch.
    expect(await runScheduledRenewal(runtimeUrl, off, { now: () => subject.at(1).toISOString(), capture: createPrivateCapture(join(directory, 'renewal')),
      composeProviderRail() { throw new Error('synthetic module fault'); } })).toMatchObject({ kind: 'refused', code: 'disabled' });
    expect(await renewal(adapter, subject.at(1), off)).toMatchObject({ kind: 'refused', code: 'disabled' });
  } finally { await owner.query('DROP TRIGGER synthetic_fault ON public.payment_provider_states; DROP FUNCTION public.synthetic_fault()'); }
  expect(await renewed(subject)).toEqual([settled]);
  for (const row of [theirs, broken]) expect(await renewed(row)).toEqual([expect.objectContaining({ state: 'attempt_prepared' })]);
  // A question that failed counts as asked, so that it goes behind the others.
  expect(await askedOf(broken)).toEqual(['not_recorded']);
  await subject.run(2);
  expect(await renewed(broken)).toEqual([settled]);
}), 120_000);

it('sends no second payment when the provider forgot the request and still holds its payment', () => withStore(async (provider, store, adapter) => {
  const subject = await subscribed(store, provider, adapter);
  const row = await lostFirst(subject, provider);
  // The provider is not reachable for two days. In that time it forgets the key of the request, and the bank confirms.
  provider.state.before = () => { throw new Error('synthetic outage'); };
  for (const hours of [1, 6, 12, 24, 36, 47]) await subject.run(hours);
  provider.keys.clear();
  collect(subject, row, 40);
  delete provider.state.before;
  await subject.run(54);
  expect(await renewed(subject)).toEqual([settled]);
  for (const hours of [55, 80]) await subject.run(hours);
  expect(subject.mine()).toEqual([row]);

  // The same with a retry: nothing came back, the key is gone, and the payment appears only when the next retry is due.
  const retried = await subscribed(store, provider, adapter);
  await decline(retried, provider, 0);
  provider.state.before = call => { if (call === 'create') throw new Error('synthetic outage'); };
  await retried.run(25);
  delete provider.state.before;
  await retried.run(26);
  expect(await retried.facts()).toMatchObject({ state: 'waiting', retry_attempt: 2 });
  const late: Row = { ...retried.mine()[0]!, id: `pi_${randomUUID().replaceAll('-', '')}` };
  provider.intents.push(collect(retried, late, 27));
  for (const hours of [75, 76]) await retried.run(hours);
  expect(await renewed(retried)).toEqual([settled]);
  expect(kept(retried, provider)).toEqual([late]);
  expect(retried.mine()).toHaveLength(2);
}), 180_000);

it('ends a renewal whose process stopped before it saved the payment', () => withStore(async (provider, store, adapter) => {
  for (const [table, retry] of [['payment_provider_states', false], ['payment_provider_attempts', false], ['payment_provider_attempts', true]] as const) {
    const name = `${table} ${retry ? 'of a retry' : 'of the first charge'}`, subject = await subscribed(store, provider, adapter), hours = retry ? 25 : 0;
    if (retry) await decline(subject, provider, 0);
    provider.state.renewal = 'succeeded';
    await owner.query(`CREATE FUNCTION public.stop_before_payment() RETURNS trigger LANGUAGE plpgsql AS $stop$ BEGIN RAISE EXCEPTION 'synthetic stop'; END $stop$;
      CREATE TRIGGER stop_before_payment BEFORE INSERT ON public.${table} FOR EACH ROW EXECUTE FUNCTION public.stop_before_payment()`);
    try { await subject.run(hours); } finally { await owner.query('DROP FUNCTION public.stop_before_payment() CASCADE'); }
    const sent = retry ? 1 : 0;
    expect(subject.mine(), name).toHaveLength(sent);
    await subject.run(hours + 0.1);
    expect(await subject.facts() ?? {}, name).not.toMatchObject({ state: 'waiting' });
    // The process can still save its own payment, so the store saves none for it yet.
    expect((await owner.query(`SELECT count(*)::int AS n FROM public.payment_provider_attempts a JOIN public.commerce_settlement_intents i ON i.id=a.settlement_intent_id
      JOIN public.subscription_renewal_operations op ON op.id=i.renewal_operation_id WHERE op.subscription_id=$1`, [subject.id])).rows, name).toEqual([{ n: sent }]);
    for (const later of [1, 2]) await subject.run(hours + later);
    expect(await subject.facts(), name).toMatchObject({ state: 'waiting', retry_attempt: retry ? 2 : 1, failures: retry ? 2 : 1, notices: retry ? 2 : 1, failure_class: 'soft_retryable' });
    expect(subject.mine(), name).toHaveLength(sent);
    await subject.run(hours + 51);
    expect(subject.mine(), name).toHaveLength(sent + 1);
    await paid(subject, hours + 51);
  }
}), 240_000);

it('makes a refused renewal paid when the provider collected its payment after all', () => withStore(async (provider, store, adapter) => {
  for (const [name, refuse] of [['in the reply', decline], ['by an event', declineLater]] as const) for (const confirmed of [false, true]) {
    const subject = await subscribed(store, provider, adapter);
    const row = await refuse(subject, provider, 0);
    const link = await customer(subject, subject.at(0));
    collect(subject, row, 1);
    // The customer confirms the link while the worker asks the provider.
    let asked = 0;
    provider.state.before = async call => {
      if (call === 'read' && confirmed && asked++ === 0) expect(await link.open('authorize')).toMatchObject({ ok: true, value: { state: 'authorized_retry' } });
    };
    await subject.run(2);
    delete provider.state.before;
    await subject.run(3);
    expect(await renewed(subject), name).toEqual([settled]);
    expect(await subject.facts(), name).toMatchObject({ state: 'recovered', failures: 1, notices: 1 });
    // The confirmation of today and the old retry date charge nothing any more.
    for (const at of [subject.at(25), subject.at(24 * 5), new Date(Date.now() + 1000)]) await renewal(adapter, at);
    expect(await link.open('read'), name).not.toMatchObject({ value: { state: 'awaiting_confirmation' } });
    expect(subject.mine(), name).toEqual([row]);
    expect(provider.refunds).toEqual([]);
  }
}), 240_000);

it('gives a second collected payment of one renewal back exactly once', () => withStore(async (provider, store, adapter) => {
  const subject = await subscribed(store, provider, adapter);
  const first = await decline(subject, provider, 0), second = collect(subject, await lost(subject, provider, 25), 25);
  // The bank confirms the first charge too. The provider cannot return money at first, and then its answer is lost.
  collect(subject, first, 25);
  // One worker keeps its connection to the provider over all runs. A second worker with its own runs beside it.
  const beside = await cardAdapter(provider);
  let calls = 0;
  provider.state.before = call => { if (call === 'refund' && calls++ < 3) throw new Error('synthetic outage'); };
  provider.state.refunded = () => { throw new Error('synthetic lost reply'); };
  for (const hours of [26, 27, 50]) await subject.run(hours);
  expect(await renewed(subject)).toEqual([settled]);
  expect({ calls, refunds: provider.refunds }).toEqual({ calls: 3, refunds: [] });
  // The next run of the same worker sends it, more than a day after the first call. Its reply is lost.
  await subject.run(57);
  expect(provider.refunds).toHaveLength(1);
  for (const hours of [58, 59, 76, 24 * 5]) await Promise.all([subject.run(hours), renewal(beside, subject.at(hours))]);
  for (const row of [first, second]) for (let times = 0; times < 2; times++) expect(await subject.event('payment_intent.succeeded', row, 25)).toBe(200);
  await subject.run(24 * 6);
  expect(calls).toBe(4);
  expect(provider.refunds).toEqual([expect.objectContaining({ amount: first.amount, currency: first.currency })]);
  // The customer paid once, and that is the payment which the store booked.
  const { rows: booked } = await owner.query(`SELECT a.provider_attempt_id AS id FROM public.payment_provider_attempts a
    JOIN public.subscription_retry_obligations o ON o.settlement_intent_id=a.settlement_intent_id WHERE o.subscription_id=$1 AND a.status='succeeded'`, [subject.id]);
  expect(kept(subject, provider).map(({ id }) => ({ id }))).toEqual(booked);
  expect(subject.mine()).toHaveLength(2);
  expect(await subject.facts()).toMatchObject({ state: 'recovered', failures: 1, notices: 1 });
}), 180_000);

it('books one of two collected payments while the store is held, and returns the other one only after the release', () => withStore(async (provider, store, adapter) => {
  const subject = await subscribed(store, provider, adapter), first = await decline(subject, provider, 0);
  for (const row of [first, await lost(subject, provider, 25)]) collect(subject, row, 25);
  const client = await connectInstaller('neutral_store', { connectionString: container!.connectionString });
  try {
    await holdStoreJobs(client, config, { reason: 'restored', backupAt: new Date().toISOString() });
    for (const hours of [26, 27, 50]) expect(await subject.run(hours)).toMatchObject({ kind: 'refused', code: 'starter_jobs_held' });
    expect(await renewed(subject)).toEqual([settled]);
    expect(await panelReturns(subject)).toHaveLength(1);
    expect(provider.refunds).toEqual([]);
  } finally {
    await client.end();
    await owner.query("DELETE FROM public.commerce_settings WHERE key='starter_jobs_hold'; UPDATE public.platform_job_controls SET paused_until=NULL");
  }
  for (const hours of [75, 76]) await subject.run(hours);
  expect(provider.refunds).toHaveLength(1);
  expect(await panelReturns(subject)).toEqual([]);
}), 120_000);

it('sends a refund that the provider ended as failed again, at most once a day, until the money is back', () => withStore(async (provider, store, adapter) => {
  const subject = await subscribed(store, provider, adapter), row = await declineLater(subject, provider, 0);
  expect(await store.as('subscription.cancelDirect', (await customer(subject, subject.at(0))).client, { subscriptionRef: subject.id })).toMatchObject({ ok: true });
  collect(subject, row, 1);
  // Two refunds send no money: the provider refuses one at once, and works on the other one until it fails.
  provider.state.refunded = refund => { refund.status = ['failed', 'pending'][provider.refunds.length - 1] ?? 'succeeded'; };
  const run = async (hours: number) => await renewal(adapter, new Date(Date.now() + hours * hour));
  // The provider names the refund in its signed event as soon as it exists, also when no money comes back in the end.
  provider.state.before = async call => { if (call === 'refunds' && provider.refunds.length) expect(await refundEvent(store, provider, row)).toBe(200); };
  for (const [hours, sent] of [[1, ['failed']], [2, ['failed']], [20, ['failed']], [26, ['failed', 'pending']], [34, ['failed', 'pending']]] as const) {
    await run(hours);
    expect(provider.refunds.map(refund => refund.status), String(hours)).toEqual(sent);
  }
  provider.refunds[1]!.status = 'failed';
  await run(44);
  expect(provider.refunds).toHaveLength(2);
  expect(await panelReturns(subject)).toEqual([row.id]);
  for (const hours of [56, 57, 72, 100]) await run(hours);
  expect(provider.refunds.map(refund => refund.status)).toEqual(['failed', 'failed', 'succeeded']);
  expect(await panelReturns(subject)).toEqual([]);

  // A person returns the money at the provider after a refund of the store failed. Its event and the next answer of the provider end the case.
  const helped = await subscribed(store, provider, adapter), other = await declineLater(helped, provider, 0);
  delete provider.state.before;
  expect(await store.as('subscription.cancelDirect', (await customer(helped, helped.at(0))).client, { subscriptionRef: helped.id })).toMatchObject({ ok: true });
  collect(helped, other, 1);
  provider.state.refunded = refund => { refund.status = 'failed'; };
  await run(1);
  delete provider.state.refunded;
  provider.refunds.push({ id: 're_ByHand01', payment_intent: other.id, amount: other.amount, currency: other.currency, status: 'succeeded', metadata: {}, key: 'by hand' });
  expect(await refundEvent(store, provider, other)).toBe(200);
  for (const hours of [2, 26, 27]) await run(hours);
  expect(provider.refunds.filter(refund => refund.payment_intent === other.id).map(refund => refund.status)).toEqual(['failed', 'succeeded']);
  expect(await panelReturns(helped)).toEqual([]);
}), 180_000);

/** The provider's signed word that a payment went back. Its charge names the order as the payment does. */
const refundEvent = (store: Store, provider: Provider, row: Row, amount = row.amount) => store.webhook(provider.event('charge.refunded', { id: `ch_${row.id}`, payment_intent: row.id,
  amount: row.amount, amount_refunded: amount, currency: row.currency, metadata: row.metadata } as unknown as Row));
/** The customer's bank takes a payment back. The provider's word about it does not always name the order. */
const disputeEvent = (store: Store, provider: Provider, row: Row, metadata = {}) => store.webhook(provider.event('charge.dispute.created', { id: `dp_${row.id}`, payment_intent: row.id,
  charge: `ch_${row.id}`, amount: row.amount, currency: row.currency, status: 'needs_response', metadata } as unknown as Row));
/** Everything that the store says about the money of this renewal's order. */
const orderMoney = async (subject: Subject) => (await owner.query(`SELECT o.status AS order, state.status AS payment, i.status AS intent, a.status AS attempt,
    public.payment_order_refund_balance(o.id)->>'status' AS balance, public.payment_refund_readback(i.id)->>'refundCents' AS refunded,
    (SELECT count(*)::int FROM public.payment_provider_attempt_evidence e WHERE e.settlement_intent_id=i.id AND e.event_type IN ('payment.refunded','payment.disputed')) AS evidence,
    (SELECT count(*)::int FROM public.outbox_events mail WHERE mail.aggregate_id=o.id AND mail.event_type='commerce.order.refund_processed') AS mails
  FROM public.commerce_settlement_intents i JOIN public.commerce_orders o ON o.id=i.order_id JOIN public.payment_provider_states state ON state.id=i.id
  JOIN public.payment_provider_attempts a ON a.id=state.active_attempt_id JOIN public.subscription_renewal_operations op ON op.id=i.renewal_operation_id WHERE op.subscription_id=$1`, [subject.id])).rows[0];
const returnsOf = async (subject: Subject) => (await owner.query(`SELECT count(*) FILTER (WHERE event_type='subscription.renewal_payment_review')::int AS reported,
  count(*) FILTER (WHERE event_type='subscription.renewal_payment_returned')::int AS returned FROM public.subscription_events WHERE subscription_id=$1`, [subject.id])).rows[0];
const panelReturns = async (subject: Subject, kind = 'payment_return') => (await readExceptions(runtime, { scope: { kind: 'subscription', id: subject.id } } as never, config.id, randomUUID()))!
  .items.filter(item => item.kind === kind).map(item => item.payment);

it('acknowledges the event of a returned payment, before, after and instead of the direct answer, and the order stays as it is', () => withStore(async (provider, store, adapter) => {
  for (const when of ['before', 'after', 'instead', 'by hand', 'in part', 'never saved'] as const) {
    const subject = await subscribed(store, provider, adapter);
    const first = await decline(subject, provider, 0), second = collect(subject, await lost(subject, provider, 25), 25), answers: number[] = [];
    provider.state.before = call => { if (call === 'refund') throw new Error('synthetic outage'); };
    // The provider holds a payment that the store never saved, and its refund is the first word about it.
    const unsaved: Row = { ...second, id: `pi_${randomUUID().replaceAll('-', '')}`, latest_charge: { id: 'ch_unsaved', created: seconds(subject.at(25)) } };
    if (when !== 'never saved') collect(subject, first, 25);
    await subject.run(26);
    const { evidence, ...before } = await orderMoney(subject);
    expect({ ...before, evidence }, when).toEqual({ order: 'paid', payment: 'succeeded', intent: 'settled', attempt: 'succeeded', balance: null, refunded: null, evidence: 0, mails: 0 });
    const [open] = await panelReturns(subject), other = when === 'never saved' ? unsaved : [first, second].find(row => row.id === open)!, refunds = provider.refunds.length;
    expect(other, when).toBeDefined();
    if (when === 'never saved') provider.intents.push(unsaved);
    if (when === 'by hand' || when === 'in part' || when === 'never saved') {
      const amount = when === 'in part' ? 100 : other.amount;
      provider.refunds.push({ id: `re_${other.id}`, payment_intent: other.id, amount, currency: other.currency, status: 'succeeded', metadata: {}, key: 'by hand' });
      answers.push(await refundEvent(store, provider, other, amount));
      // Without a proof, the event counts as before. The next run proves the second payment, and the order is clear again.
      expect(await orderMoney(subject), when).toMatchObject({ ...before, balance: when === 'never saved' ? 'payment_review' : null });
      delete provider.state.before;
      for (const hours of [27, 51]) await subject.run(hours);
      expect(await panelReturns(subject), when).toEqual(when === 'in part' ? [open] : []);
    } else {
      delete provider.state.before;
      provider.state.refunded = async () => {
        if (when !== 'after') answers.push(await refundEvent(store, provider, other));
        if (when === 'instead') throw new Error('synthetic lost reply');
      };
      await subject.run(27);
      expect(provider.refunds.length, when).toBe(refunds + 1);
      await subject.run(28);
      expect(await panelReturns(subject), when).toEqual([]);
      await subject.run(52);
      expect(provider.refunds.length, when).toBe(refunds + 1);
    }
    delete provider.state.refunded;
    // The event comes again, and the provider can send a second one of the same refund.
    const again = provider.event('charge.refunded', { id: `ch_${other.id}`, payment_intent: other.id, amount: other.amount, amount_refunded: when === 'in part' ? 100 : other.amount,
      currency: other.currency, metadata: other.metadata } as unknown as Row);
    for (let times = 0; times < 2; times++) answers.push(await store.webhook(again));
    expect(new Set(answers), when).toEqual(new Set([200]));
    for (const hours of [24 * 7, 24 * 40]) await subject.run(hours);
    // The paid order has no refund balance, no refunded total, no mail and no other case in the panel.
    expect(await orderMoney(subject), when).toMatchObject(before);
    expect(await exceptions(subject), when).toEqual(when === 'in part' ? ['payment_return'] : []);
    expect(await returnsOf(subject), when).toEqual({ reported: 1, returned: when === 'in part' ? 0 : 1 });
    await owner.query("UPDATE public.subscriptions SET status='paused' WHERE id=$1", [subject.id]);
  }
}), 300_000);

it('keeps a dispute of a second payment away from the paid order, and a dispute of the booked one on it', () => withStore(async (provider, store, adapter) => {
  const subject = await subscribed(store, provider, adapter), first = await declineLater(subject, provider, 0);
  provider.state.renewal = 'processing';
  await subject.run(25);
  const second = collect(subject, subject.mine()[1]!, 25);
  // The first word about the second collected payment is a dispute, before the store asked about it.
  collect(subject, first, 25);
  expect(await subject.event('payment_intent.succeeded', second, 25)).toBe(200);
  const { evidence, ...before } = await orderMoney(subject);
  expect({ ...before, evidence }).toMatchObject({ order: 'paid', payment: 'succeeded', balance: null, evidence: 0 });
  for (let times = 0; times < 2; times++) expect(await disputeEvent(store, provider, first)).toBe(200);
  expect(await orderMoney(subject)).toMatchObject({ ...before, balance: 'payment_review' });
  for (const hours of [26, 27]) await subject.run(hours);
  expect(provider.refunds.map(refund => refund.payment_intent)).toEqual([first.id]);
  expect(await orderMoney(subject)).toMatchObject(before);
  expect(await exceptions(subject)).toEqual([]);
  expect(await disputeEvent(store, provider, second)).toBe(200);
  expect(await orderMoney(subject)).toMatchObject({ payment: 'disputed', balance: 'payment_review' });
}), 120_000);

it('keeps the full effect and the mail of a refund of the booked payment, beside a returned second one', () => withStore(async (provider, store, adapter) => {
  const subject = await subscribed(store, provider, adapter);
  const first = await decline(subject, provider, 0), second = collect(subject, await lost(subject, provider, 25), 25);
  collect(subject, first, 25);
  for (const hours of [26, 27]) await subject.run(hours);
  const returned = provider.refunds[0]!.payment_intent, [other, booked] = first.id === returned ? [first, second] : [second, first];
  // Nobody has to ask the provider for one of these events, so an outage changes nothing.
  provider.state.before = () => { throw new Error('synthetic outage'); };
  for (const tell of [refundEvent, disputeEvent]) expect(await tell(store, provider, other!)).toBe(200);
  expect(await orderMoney(subject)).toMatchObject({ order: 'paid', payment: 'succeeded', balance: null, refunded: null, mails: 0 });
  const event = provider.event('charge.refunded', { id: `ch_${booked!.id}`, payment_intent: booked!.id, amount: booked!.amount, amount_refunded: booked!.amount,
    currency: booked!.currency, metadata: booked!.metadata } as unknown as Row);
  for (let times = 0; times < 2; times++) expect(await store.webhook(event)).toBe(200);
  delete provider.state.before;
  expect(await orderMoney(subject)).toMatchObject({ payment: 'refunded', refunded: String(booked!.amount), mails: 1 });
  expect(await returnsOf(subject)).toEqual({ reported: 1, returned: 1 });
}), 180_000);

it('acknowledges the event of money that went back for a renewal that ended unpaid', () => withStore(async (provider, store, adapter) => {
  const subject = await subscribed(store, provider, adapter);
  const row = await declineLater(subject, provider, 0);
  const link = await customer(subject, subject.at(0));
  collect(subject, row, 1);
  expect(await store.as('subscription.cancelDirect', link.client, { subscriptionRef: subject.id })).toMatchObject({ ok: true });
  provider.state.refunded = async () => { expect(await refundEvent(store, provider, row)).toBe(200); throw new Error('synthetic lost reply'); };
  for (const hours of [2, 3, 25]) await renewal(adapter, new Date(Date.now() + hours * hour));
  expect(await refundEvent(store, provider, row)).toBe(200);
  expect(await exceptions(subject)).toEqual([]);
  expect(provider.refunds).toHaveLength(1);
  expect(await renewed(subject)).toEqual([expect.objectContaining({ intent: 'cancelled', order: 'cancelled' })]);
  expect(await returnsOf(subject)).toEqual({ reported: 1, returned: 1 });
}), 120_000);

/** How a connection names a payment. `two`: its events use another name than the one that reads it, as a bank does. */
interface Names { two?: boolean;
  /** It also reads a payment by the name of its events. */
  readable?: boolean;
  /** The name of the events is saved with the charge, as the packaged bank adapter does. */
  saved?: boolean;
  /** Its events carry the store's own attempt. */
  attempt?: boolean;
  /** It can return money, and it lists its refunds. */
  refunds?: boolean;
  /** It lists the payments of a customer. */
  list?: boolean;
  /** It names its account and cancels payments, so that a declined charge gets a retry. */
  closes?: boolean }
/** A connection like that of a bank transfer provider. It has no list, no refund, no cancellation and no named account, unless `names` says so. */
function bank(card: PaymentAdapter, provider: Provider, names: Names): PaymentAdapter {
  const { createRefund, findRefund, accountScope, ...adapter } = card, title = (id: string) => names.two ? `TR-${id}` : id, own = (name: string) => name.replace(/^TR-/u, '');
  const charged = new Map<string, string>(), { findPayments, close } = card.readbackPort;
  type Read = Awaited<ReturnType<PaymentAdapter['readbackPort']['readPayment']>>;
  const ownAccount = (providerAccountRef: unknown) => names.closes && providerAccountRef ? { providerAccountRef } : {};
  return { ...adapter, ...(names.closes ? { accountScope } : {}), capabilities: { ...card.capabilities, close: names.closes ? 'supported' : 'unsupported', refundCreate: names.refunds ? 'supported' : 'unsupported' },
    ...(names.refunds ? { createRefund: request => createRefund!({ ...request, providerPaymentRef: own(request.providerPaymentRef) }),
      findRefund: request => findRefund!({ ...request, providerPaymentRef: own(request.providerPaymentRef) }) } : {}),
    attemptPort: { validateInput: input => card.attemptPort.validateInput(input), async execute(input) {
      const result = await card.attemptPort.execute(input);
      if (input.purpose === 'renewal-unattended') charged.set(provider.renewals().at(-1)!.id, input.attemptId!);
      if (result.dispatch.kind !== 'dispatched') return result;
      const { providerPaymentRef } = result.dispatch;
      return names.saved && result.persistence ? { ...result, persistence: { ...result.persistence,
        responsePayload: { ...result.persistence.responsePayload, providerAttemptId: title(providerPaymentRef) } } } : result;
    } },
    readbackPort: { ...(names.list && findPayments ? { findPayments } : {}), ...(names.closes && close ? { close } : {}), async readPayment(input) {
      const { identity, expectedMoney, purpose } = input, name = identity.providerPaymentRef!, reference = own(name);
      const unknown = { identity, expectedMoney, purpose, kind: 'unknown' as const, reason: 'indeterminate' as const };
      if (name !== reference && !names.readable) return unknown;
      if (provider.refunds.reduce((sum, refund) => refund.payment_intent === reference ? sum + refund.amount : sum, 0) >= input.expectedMoney.amountMinor) return { ...unknown, diagnostic: 'capture_review' as const };
      const { providerAccountRef, ...read } = await card.readbackPort.readPayment({ ...input, identity: { ...identity, providerPaymentRef: reference } }) as { providerAccountRef?: string } & Read;
      return { ...read, identity, ...('observedMoney' in read ? ownAccount(providerAccountRef) : {}) } as Read;
    } },
    verifyPort: { ...card.verifyPort, async verifyAndNormalize(input) {
      const evidence = await card.verifyPort.verifyAndNormalize(input) as { providerPaymentRef?: string; providerAuditPayload?: Record<string, unknown> };
      const reference = evidence.providerPaymentRef!, renewal = provider.renewals().some(row => row.id === reference);
      const { providerAccountRef, ...audit } = evidence.providerAuditPayload ?? {};
      return { ...evidence, providerAuditPayload: { ...audit, ...ownAccount(providerAccountRef) }, ...(renewal ? { providerPaymentRef: title(reference), ...(names.attempt ? { attemptRef: charged.get(reference) ?? null } : {}) } : {}) } as Awaited<ReturnType<PaymentAdapter['verifyPort']['verifyAndNormalize']>>;
    } } };
}

/** One line about the money of a renewal's order: the payment, the refunded total, the mails, the balance and the cases of the panel. */
async function told(subject: Subject): Promise<string> {
  const money = await orderMoney(subject), { items } = (await readExceptions(runtime, { scope: { kind: 'subscription', id: subject.id } } as never, config.id, randomUUID()))!;
  return [money.order, money.payment, money.refunded === String(subject.mine()[0]!.amount) ? 'all' : money.refunded ?? 0, money.mails, money.balance ?? '-',
    ...items.map(item => `${item.kind}${item.payment ? ` ${item.payment.startsWith('TR-') ? 'TR' : 'pi'}` : ''}`).sort()].join(' ');
}
/** The events of a renewal that the provider's answer booked: its success, a refund in part, a full refund, and a dispute of another renewal.
 * `second`: they are about another collected payment, which the store never sent and the provider holds for the same renewal.
 * After each event the renewal runs go on. `>` tells what they changed. */
async function eventsOf(names: Names, second: boolean) {
  const provider = cardProvider(), adapter = bank(await cardAdapter(provider), provider, names), store = await host(adapter), lines: Record<string, string> = {};
  let clock = 0;
  const booked = async () => {
    const subject = await subscribed(store, provider, adapter);
    provider.state.renewal = 'processing';
    await subject.run(0);
    const own = collect(subject, subject.mine()[0]!, 1);
    for (const hours of [1, 2]) await subject.run(hours);
    expect(await told(subject)).toBe('paid succeeded 0 0 -');
    clock = 2;
    if (!second) return { subject, row: own };
    const row: Row = { ...own, id: `pi_${randomUUID().replaceAll('-', '')}` };
    provider.intents.push(row);
    return { subject, row };
  };
  const step = async (name: string, subject: Subject, answer: Promise<number>) => {
    const status = await answer, at = await told(subject);
    for (const more of [1, 25]) await subject.run(clock += more);
    const later = await told(subject);
    lines[name] = `${status} ${at}${later === at ? '' : ` > ${later}`}`;
  };
  try {
    const { subject, row } = await booked(), refund = (amount: number) => {
      const own = provider.refunds.find(item => item.payment_intent === row.id);
      if (own) own.amount = amount;
      else provider.refunds.push({ id: `re_${row.id}`, payment_intent: row.id, amount, currency: row.currency, status: 'succeeded', metadata: {}, key: 'by hand' });
      return refundEvent(store, provider, row, amount);
    };
    await step('success', subject, subject.event('payment_intent.succeeded', row, 3));
    // Money that the store returned by itself needs no further refund.
    lines.returned = String(provider.refunds.length);
    if (!provider.refunds.length) {
      await step('part', subject, refund(100));
      await step('full', subject, refund(row.amount));
    }
    const other = await booked();
    await step('dispute', other.subject, disputeEvent(store, provider, other.row, other.row.metadata));
    expect(provider.refunds.filter(item => item.payment_intent !== row.id && item.payment_intent !== other.row.id)).toEqual([]);
  } finally { await store.close(); }
  return lines;
}
const quiet = 'paid succeeded 0 0 -', review = 'paid succeeded 0 0 payment_review';
/** The events count for the order, always. */
const counts = { success: `200 ${quiet}`, returned: '0', part: '200 paid partially_refunded 100 1 payment_review refund', full: '200 refunded refunded all 2 payment_review refund',
  dispute: '200 paid disputed 0 0 payment_review refund' };
/** The answers of 1.17.1 to the events of a payment under a name that is not its reference. */
const asBefore = { success: `200 ${quiet}`, returned: '0', part: `200 ${review} refund`, full: `200 ${review} refund`, dispute: `200 ${review} refund` };
/** The same, and a person checks the collected payment until the provider reports its money as returned. */
const checked = (name: string) => ({ ...asBefore, success: `200 ${quiet} payment_check ${name}`, part: `200 ${review} payment_check ${name} refund`,
  full: `200 ${review} payment_check ${name} refund > ${review} refund` });
/** The event also names the attempt of the store, so the payment owner refuses it for the name, except a dispute. */
const attempted = { ...counts, success: `503 ${quiet} payment_check TR`, part: `503 ${review} payment_check TR refund`, full: `503 ${review} payment_check TR refund > ${review} refund` };
/** A second payment that the list proves. From the next run on it leaves nothing on the order. */
const staysShown = { success: `200 ${quiet} payment_check pi > ${quiet} payment_return pi`, returned: '0', part: `200 ${quiet} payment_return pi`,
  full: `200 ${quiet} payment_return pi > ${quiet}`, dispute: `200 ${review} refund` };
const goesBack = { success: `200 ${quiet} payment_check pi > ${quiet}`, returned: '1', dispute: `200 ${review} refund` };
it.each<[string, Names, booked: object, second: object]>([
  ['one name', {}, counts, checked('pi')],
  ['one name and refunds', { refunds: true }, counts, checked('pi')],
  ['one name and a list', { list: true }, counts, staysShown],
  ['one name, a list and refunds', { list: true, refunds: true }, counts, goesBack],
  // Two names for one payment: nothing is returned, and the refunds and disputes keep what they did.
  ['two names, both saved', { two: true, saved: true }, asBefore, checked('TR')],
  ['two names, readable by both, and refunds', { two: true, readable: true, refunds: true }, checked('TR'), checked('TR')],
  ['two names, readable by one', { two: true }, checked('TR'), checked('TR')],
  ['two names, and the attempt of the store', { two: true, readable: true, refunds: true, attempt: true }, attempted, checked('TR')],
])('tells the booked payment, a second one and one that is not known apart at a connection with %s', async (_name, names, booked, second) => {
  expect({ booked: await eventsOf(names, false), second: await eventsOf(names, true) }).toEqual({ booked, second });
}, 120_000);

it.each<[string, Names, reply: 'saved' | 'lost', collected: number, returned: number]>([
  ['the replies to both charges named their payments', {}, 'saved', 2, 1],
  ['the provider lists both', { list: true }, 'lost', 2, 1],
  // The booked payment has only the name of an event, so nobody knows which charge it was.
  ['nothing proves that there are two', {}, 'lost', 2, 0],
  ['the event named the only collected payment by another name', { two: true, readable: true }, 'lost', 1, 0],
])('returns the payment of a declined charge that was collected later only with a proof, when %s', async (_name, names, reply, collected, returned) => {
  const provider = cardProvider(), adapter = bank(await cardAdapter(provider), provider, { refunds: true, closes: true, ...names }), store = await host(adapter);
  try {
    const subject = await subscribed(store, provider, adapter), first = await decline(subject, provider, 0);
    if (reply === 'saved') await subject.run(25);
    const second = reply === 'lost' ? await lost(subject, provider, 25) : subject.mine()[1]!;
    if (collected === 2) collect(subject, second, 25);
    else Object.assign(second, { status: 'canceled', amount_received: 0, latest_charge: null });
    const booked = collected === 2 ? second : collect(subject, first, 25);
    expect(await subject.event('payment_intent.succeeded', booked, 25)).toBe(200);
    expect(await renewed(subject)).toEqual([settled]);
    if (collected === 2) {
      collect(subject, first, 26);
      expect(await subject.event('payment_intent.succeeded', first, 26)).toBe(200);
    }
    for (const hours of [28, 29, 60]) await subject.run(hours);
    expect(provider.refunds.map(refund => refund.payment_intent)).toEqual(returned ? [first.id] : []);
    expect(await panelReturns(subject)).toEqual([]);
    expect(await panelReturns(subject, 'payment_check')).toEqual(returned ? [] : [first.id]);
    expect(kept(subject, provider)).toHaveLength(collected - returned);
    expect(await orderMoney(subject)).toMatchObject({ order: 'paid', payment: 'succeeded', balance: null, refunded: null, mails: 0 });
  } finally { await store.close(); }
}, 120_000);

it.each<[string, Names, answer: number]>([
  ['the saved title', { two: true, saved: true }, 200],
  ['the attempt of the store', { two: true, attempt: true }, 503],
  ['a name that nobody can assign', { two: true }, 200],
])('books an open renewal once by the answer of the provider, and keeps the earlier answers to its events, when they name %s', async (_name, names, answer) => {
  const provider = cardProvider(), adapter = bank(await cardAdapter(provider), provider, names), store = await host(adapter);
  try {
    const subject = await subscribed(store, provider, adapter);
    provider.state.renewal = 'processing';
    await subject.run(0);
    const row = collect(subject, subject.mine()[0]!, 1);
    // The store asks nobody while it handles an event, so an outage changes nothing.
    provider.state.before = () => { throw new Error('synthetic outage'); };
    expect(await refundEvent(store, provider, row, 100)).toBe(answer);
    for (let times = 0; times < 2; times++) expect(await subject.event('payment_intent.succeeded', row, 1)).toBe(answer);
    delete provider.state.before;
    expect(await renewed(subject)).toEqual([expect.objectContaining({ state: 'attempt_prepared', moved: false })]);
    for (const hours of [1, 2, 26]) await subject.run(hours);
    expect(await renewed(subject)).toEqual([settled]);
    expect(await panelReturns(subject)).toEqual([]);
    // A name that the store never saved stays with a person. A refund in part ends nothing.
    expect(await panelReturns(subject, 'payment_check')).toEqual(names.saved ? [] : [`TR-${row.id}`]);
    expect(await refundEvent(store, provider, row, 100)).toBe(answer);
    expect(await orderMoney(subject)).toMatchObject({ order: 'paid', payment: 'succeeded', balance: 'payment_review', mails: 0 });
    expect(subject.mine()).toHaveLength(1);
  } finally { await store.close(); }
}, 120_000);

// One run asks about a limited number of payments, the longest waiting first. Weeks later the payments of the other tests are due too.
const everyPayment = { ...config, renewal: { ...config.renewal, batchLimit: 100 } };

// The attempt of the store in an event is no proof: a found payment can have been saved on any attempt.
it.each<[string, Names]>([['only its name', {}], ['also the attempt of the store', { attempt: true }]])('shows a second payment that arrives days after the booking and returns nothing, when the event has %s', async (_name, names) => {
  const provider = cardProvider(), adapter = bank(await cardAdapter(provider), provider, { refunds: true, ...names }), store = await host(adapter);
  try {
    // The first charge lost its reference, nobody found it for 72 hours, and the customer paid by the link.
    const subject = await unfound(store, provider, adapter);
    const first = await lostFirst(subject, provider);
    for (const hours of [1, 26, 71, 78]) await subject.run(hours);
    expect(await (await customer(subject, subject.at(78))).open('authorize')).toMatchObject({ ok: true, value: { state: 'authorized_retry' } });
    provider.state.reply = async row => collect(subject, row, 24 * 13);
    for (const after of [1000, 2000]) await renewal(adapter, new Date(Date.now() + after));
    delete provider.state.reply;
    await subject.run(24 * 13 + 1);
    expect(await renewed(subject)).toEqual([settled]);
    const booked = subject.mine()[1]!, before = await orderMoney(subject);
    // The event of the booked payment is no second payment, and the late one is, also after the store stopped asking.
    expect(await subject.event('payment_intent.succeeded', booked, 24 * 13)).toBe(200);
    expect(await exceptions(subject)).toEqual([]);
    await subject.run(24 * 17, everyPayment);
    collect(subject, first, 1);
    for (let times = 0; times < 2; times++) expect(await subject.event('payment_intent.succeeded', first, 1)).toBe(200);
    expect(await panelReturns(subject, 'payment_check')).toEqual([first.id]);
    for (const hours of [24 * 18 + 1, 24 * 19 + 2]) await subject.run(hours, everyPayment);
    expect(await panelReturns(subject, 'payment_check')).toEqual([first.id]);
    expect(provider.refunds).toEqual([]);
    // A person returned the second payment at the provider. That ends the case and changes no total and no mail of the order.
    provider.refunds.push({ id: 're_Second01', payment_intent: first.id, amount: first.amount, currency: first.currency, status: 'succeeded', metadata: {}, key: 'by hand' });
    expect(await refundEvent(store, provider, first)).toBe(200);
    await subject.run(24 * 20 + 3, everyPayment);
    expect(await panelReturns(subject, 'payment_check')).toEqual([]);
    expect(await orderMoney(subject)).toMatchObject({ ...before, evidence: 1, balance: 'payment_review' });
    // The booked payment goes back too, and that is a refund of the order.
    provider.refunds.push({ id: 're_Booked01', payment_intent: booked.id, amount: booked.amount, currency: booked.currency, status: 'succeeded', metadata: {}, key: 'by hand' });
    expect(await refundEvent(store, provider, booked)).toBe(200);
    expect(await orderMoney(subject)).toMatchObject({ payment: 'refunded', refunded: String(booked.amount), mails: 1 });
    expect(await returnsOf(subject)).toEqual({ reported: 1, returned: 1 });
  } finally { await store.close(); }
}, 180_000);

it('ends a renewal at a provider that can neither list, cancel nor return a payment', async () => {
  const provider = cardProvider(), adapter = bank(await cardAdapter(provider), provider, {}), store = await host(adapter);
  try {
    // The reference was saved, and no event came. The provider's answer books the payment, and its later event says nothing new.
    const saved = await subscribed(store, provider, adapter);
    provider.state.renewal = 'processing';
    await saved.run(0);
    const known = collect(saved, saved.mine()[0]!, 1);
    for (const hours of [1, 2]) await saved.run(hours);
    expect(await renewed(saved)).toEqual([settled]);
    expect(await saved.event('payment_intent.succeeded', known, 1)).toBe(200);
    expect(await exceptions(saved)).toEqual([]);
    await saved.run(4);
    // The reference was lost, and the event names the payment.
    const named = await subscribed(store, provider, adapter), late = collect(named, await lostFirst(named, provider), 0);
    await named.run(1);
    expect(await renewed(named)).toEqual([expect.objectContaining({ state: 'attempt_prepared', moved: false })]);
    expect(await named.event('payment_intent.succeeded', late, 2)).toBe(200);
    expect(await renewed(named)).toEqual([settled]);
    for (const hours of [2, 3, 80]) await named.run(hours);
    expect(await renewed(named)).toEqual([settled]);
    for (const subject of [saved, named]) { expect(subject.mine()).toHaveLength(1); expect(await exceptions(subject)).toEqual([]); }

    // The reference was lost, and no event came either. After 72 hours the customer hears that, and can leave or pay.
    const unanswered = async () => {
      const subject = await unfound(store, provider, adapter);
      await lostFirst(subject, provider);
      const { principal_id, id } = await clientOf(subject);
      for (const hours of [1, 26, 71]) await subject.run(hours);
      expect(await pause(store, subject, { id, principal_id })).toMatchObject({ ok: false });
      expect(await renewed(subject)).toEqual([expect.objectContaining({ state: 'attempt_prepared', notices: 0 })]);
      await subject.run(78);
      expect(await subject.facts()).toMatchObject({ state: 'waiting', notices: 1, decision: { route: 'customer' } });
      const { place } = (await owner.query(`SELECT count(*)::int AS place FROM public.subscription_retry_obligations o JOIN public.subscription_retry_obligations mine
        ON mine.subscription_id=$1 AND (o.created_at,o.id)<=(mine.created_at,mine.id)`, [subject.id])).rows[0];
      expect(await readRecoveryPage({ pool: owner, scope: { installation: config.id, provider: referenceCardProvider, account, mode: 'test' } }, place, 1))
        .toMatchObject({ obligations: [{ operationId: (await subject.facts()).operation, cause: 'confirmation' }] });
      for (const hours of [98, 24 * 12]) await subject.run(hours);
      expect(subject.mine()).toHaveLength(1);
      return subject;
    };
    const leaves = await unanswered(), pays = await unanswered();
    expect(await store.as('subscription.cancelDirect', await clientOf(leaves), { subscriptionRef: leaves.id })).toMatchObject({ ok: true });
    const link = await customer(pays, pays.at(78)), advice = unconfirmedPaymentAdvice(config.renewal.notices.locale);
    expect(link.body).toContain(advice);
    expect(link.body).not.toContain(config.renewal.notices.copy[config.renewal.notices.locale]!.retry);
    expect(await link.open('read')).toMatchObject({ ok: true, value: { state: 'awaiting_confirmation', renewal: { unconfirmed: true } } });
    expect(await link.open('authorize')).toMatchObject({ ok: true, value: { state: 'authorized_retry' } });
    provider.state.reply = async row => collect(pays, row, 24 * 13);
    for (const seconds of [1, 2]) await renewal(adapter, new Date(Date.now() + seconds * 1000));
    delete provider.state.reply;
    expect(pays.mine()).toHaveLength(2);
    await pays.run(24 * 13);
    expect(await renewed(pays)).toEqual([settled]);
    // The first payment arrives after all. One is booked, and the panel shows the other one until the provider says that it went back.
    const first = collect(pays, pays.mine()[0]!, 1), before = await renewed(pays);
    for (let times = 0; times < 2; times++) expect(await pays.event('payment_intent.succeeded', first, 1)).toBe(200);
    await pays.run(24 * 14 + 1, everyPayment);
    expect(await panelReturns(pays, 'payment_check')).toEqual([first.id]);
    expect(provider.refunds).toEqual([]);
    // A person returned it at the provider.
    provider.refunds.push({ id: 're_ByHand01', payment_intent: first.id, amount: first.amount, currency: first.currency, status: 'succeeded', metadata: {}, key: 'by hand' });
    expect(await refundEvent(store, provider, first)).toBe(200);
    await pays.run(24 * 15 + 2, everyPayment);
    expect(await panelReturns(pays, 'payment_check')).toEqual([]);
    expect(await renewed(pays)).toEqual(before);
  } finally { await store.close(); }
}, 240_000);

/** A person returned this payment in the panel of the provider, in part or in full, and the provider says so in a signed event. */
async function returnedByHand(store: Store, provider: Provider, row: Row, amount = row.amount) {
  const own = provider.refunds.find(item => item.payment_intent === row.id);
  if (own) own.amount = amount;
  else provider.refunds.push({ id: `re_${row.id}`, payment_intent: row.id, amount, currency: row.currency, status: 'succeeded', metadata: {}, key: 'by hand' });
  expect(await refundEvent(store, provider, row, amount)).toBe(200);
}

// The card adapter still reads a returned payment as succeeded, so only the signed event tells that the money went back.
it('closes the case of a payment that a person returned, on a card connection that cannot list payments', async () => {
  const provider = cardProvider(), adapter = await cardAdapter(provider, 'listCustomerPaymentIntents'), store = await host(adapter);
  try {
    const subject = await unfound(store, provider, adapter);
    await lostFirst(subject, provider);
    for (const hours of [1, 26, 71, 78]) await subject.run(hours);
    expect(await (await customer(subject, subject.at(78))).open('authorize')).toMatchObject({ ok: true, value: { state: 'authorized_retry' } });
    provider.state.reply = async row => collect(subject, row, 24 * 13);
    for (const after of [1000, 2000]) await renewal(adapter, new Date(Date.now() + after));
    delete provider.state.reply;
    await subject.run(24 * 13);
    expect(await renewed(subject)).toEqual([settled]);
    const first = collect(subject, subject.mine()[0]!, 1);
    expect(await subject.event('payment_intent.succeeded', first, 1)).toBe(200);
    await subject.run(24 * 14, everyPayment);
    expect(await panelReturns(subject, 'payment_check')).toEqual([first.id]);
    await returnedByHand(store, provider, first, 100);
    const asked = (await askedOf(subject)).length;
    await subject.run(24 * 15 + 1, everyPayment);
    expect((await askedOf(subject)).length).toBeGreaterThan(asked);
    expect(await panelReturns(subject, 'payment_check')).toEqual([first.id]);
    await returnedByHand(store, provider, first);
    await subject.run(24 * 16 + 2, everyPayment);
    expect(await panelReturns(subject, 'payment_check')).toEqual([]);
    expect(provider.refunds.map(refund => refund.key)).toEqual(['by hand']);
    expect(await returnsOf(subject)).toEqual({ reported: 1, returned: 1 });
  } finally { await store.close(); }
}, 180_000);

it('closes the case of a proven second payment that a person returned, on a card connection that cannot refund', async () => {
  const provider = cardProvider(), adapter = await cardAdapter(provider, 'createRefund'), store = await host(adapter);
  try {
    const subject = await subscribed(store, provider, adapter);
    const first = await decline(subject, provider, 0), second = collect(subject, await lost(subject, provider, 25), 25);
    collect(subject, first, 25);
    for (const hours of [26, 27]) await subject.run(hours);
    const [open] = await panelReturns(subject), other = [first, second].find(row => row.id === open)!;
    expect(other).toBeDefined();
    await returnedByHand(store, provider, other, 100);
    let reads = 0;
    provider.state.before = (call, row) => { if (call === 'read' && row!.id === other.id) reads++; };
    await subject.run(52);
    expect(reads).toBeGreaterThan(0);
    expect(await panelReturns(subject)).toEqual([other.id]);
    // No success event of this payment ever came, and the provider cannot read it now. Its signed refund event is enough.
    await returnedByHand(store, provider, other);
    provider.state.before = (call, row) => { if (call === 'read' && row!.id === other.id) throw new Error('synthetic outage'); };
    await subject.run(80);
    expect(await panelReturns(subject)).toEqual([]);
    expect(provider.refunds.map(refund => refund.key)).toEqual(['by hand']);
  } finally { await store.close(); }
}, 180_000);

it('keeps the case of a second payment whose refund by the store failed, also when a later read of it fails', () => withStore(async (provider, store, adapter) => {
  const subject = await subscribed(store, provider, adapter), row = await declineLater(subject, provider, 0);
  expect(await store.as('subscription.cancelDirect', (await customer(subject, subject.at(0))).client, { subscriptionRef: subject.id })).toMatchObject({ ok: true });
  collect(subject, row, 1);
  // The provider makes each refund of the store and ends it as failed. It signs its event for a refund as soon as it exists.
  provider.state.refunded = refund => { refund.status = 'failed'; };
  const run = async (hours: number) => await renewal(adapter, new Date(Date.now() + hours * hour));
  await run(1);
  expect(await refundEvent(store, provider, row)).toBe(200);
  for (const hours of [26, 51, 76]) await run(hours);
  let failed = 0;
  provider.state.before = (call, paid) => { if (call === 'read' && paid!.id === row.id) { failed++; throw new Error('synthetic outage'); } };
  await run(101);
  expect(failed).toBeGreaterThan(0);
  expect(await panelReturns(subject)).toEqual([row.id]);
  delete provider.state.before;
  delete provider.state.refunded;
  for (const hours of [126, 151]) await run(hours);
  expect(provider.refunds.filter(refund => refund.status === 'succeeded')).toHaveLength(1);
  expect(await panelReturns(subject)).toEqual([]);
}), 180_000);

it('keeps the case of a second payment whose refund by the store failed, on a card connection that cannot list, after one failed read', async () => {
  const provider = cardProvider(), adapter = await cardAdapter(provider, 'listCustomerPaymentIntents'), store = await host(adapter);
  try {
    const subject = await subscribed(store, provider, adapter), row = await lostFirst(subject, provider);
    for (const hours of [1, 26, 71, 78]) await subject.run(hours);
    expect(await store.as('subscription.cancelDirect', (await customer(subject, subject.at(78))).client, { subscriptionRef: subject.id })).toMatchObject({ ok: true });
    collect(subject, row, 79);
    expect(await subject.event('payment_intent.succeeded', row, 79)).toBe(200);
    provider.state.refunded = refund => { refund.status = 'failed'; };
    const run = async (hours: number) => await subject.run(hours, everyPayment);
    await run(81);
    expect(await refundEvent(store, provider, row)).toBe(200);
    for (const hours of [106, 131, 156]) await run(hours);
    let failed = 0;
    provider.state.before = (call, paid) => { if (call === 'read' && paid!.id === row.id) { failed++; throw new Error('synthetic outage'); } };
    await run(181);
    expect(failed).toBeGreaterThan(0);
    expect(await panelReturns(subject)).toEqual([row.id]);
    delete provider.state.before;
    delete provider.state.refunded;
    for (const hours of [206, 231]) await run(hours);
    expect(provider.refunds.filter(refund => refund.status === 'succeeded')).toHaveLength(1);
    expect(await panelReturns(subject)).toEqual([]);
  } finally { await store.close(); }
}, 180_000);

it('returns no money that the provider does not name as a payment of this renewal', () => withStore(async (provider, store, adapter) => {
  for (const [name, change] of [
    ['another order', (row: Row) => { row.metadata = { paymentIntentId: randomUUID() }; }],
    ['no order', (row: Row) => { row.metadata = {}; }],
    ['another amount', (row: Row) => { Object.assign(row, { amount: row.amount + 100, amount_received: row.amount + 100 }); }],
    ['another currency', (row: Row) => { row.currency = row.currency === 'eur' ? 'usd' : 'eur'; }],
  ] as const) {
    const subject = await subscribed(store, provider, adapter);
    const first = collect(subject, await lostFirst(subject, provider), 0);
    const other: Row = { ...first, id: `pi_${randomUUID().replaceAll('-', '')}`, latest_charge: { id: 'ch_other', created: seconds(subject.at(0)) } };
    change(other);
    provider.intents.push(other);
    for (const hours of [1, 2, 25]) await subject.run(hours);
    expect(provider.refunds, name).toEqual([]);
    expect(subject.mine().filter(row => row !== other), name).toEqual([first]);
  }
  // The store sent both payments itself. While the provider's record names no order, that is no proof for a refund.
  const nameless = { ...adapter, readbackPort: { ...adapter.readbackPort, async readPayment(input) {
    const { intentRef: _named, ...read } = await adapter.readbackPort.readPayment(input) as { intentRef?: string } & Awaited<ReturnType<PaymentAdapter['readbackPort']['readPayment']>>;
    return read as Awaited<ReturnType<PaymentAdapter['readbackPort']['readPayment']>>;
  } } } satisfies PaymentAdapter;
  const subject = await subscribed(store, provider, adapter), first = await decline(subject, provider, 0);
  provider.state.renewal = 'processing';
  await subject.run(25);
  collect(subject, first, 25); collect(subject, subject.mine()[1]!, 25);
  for (const hours of [26, 27, 50]) await renewal(nameless, subject.at(hours));
  expect(await renewed(subject)).toEqual([settled]);
  expect(await panelReturns(subject)).toEqual([first.id]);
  expect(provider.refunds).toEqual([]);
  await subject.run(80);
  expect(provider.refunds.map(refund => refund.payment_intent)).toEqual([first.id]);
}), 180_000);

it('gives the money back that arrives after the customer paused or cancelled the unpaid renewal', () => withStore(async (provider, store, adapter) => {
  for (const operation of ['pause', 'cancel']) {
    const subject = await subscribed(store, provider, adapter);
    const row = await decline(subject, provider, 0);
    const link = await customer(subject, subject.at(0));
    collect(subject, row, 1);
    // The customer decides while the worker asks about the refused payment.
    let asked = 0;
    provider.state.before = async call => {
      if (call === 'read' && asked++ === 0) expect(await (operation === 'pause' ? pause(store, subject, link.client)
        : store.as('subscription.cancelDirect', link.client, { subscriptionRef: subject.id }))).toMatchObject({ ok: true });
    };
    // An answer about a renewal that changed in the meantime is not applied, and that is no fault.
    const errors = vi.spyOn(console, 'error');
    await subject.run(2);
    expect(errors.mock.calls.flat().filter(line => String(line).includes('renewalPayment')), operation).toEqual([]);
    errors.mockRestore();
    delete provider.state.before;
    // The decision has the time of today.
    for (const hours of [2, 3, 25, 49]) await renewal(adapter, new Date(Date.now() + hours * hour));
    expect(provider.refunds.filter(refund => refund.payment_intent === row.id), operation).toHaveLength(1);
    expect(await renewed(subject), operation).toEqual([expect.objectContaining({ intent: 'cancelled', order: 'cancelled', links: 0 })]);
    expect(subject.mine(), operation).toEqual([row]);
  }
  // The bank collects the payment ten days after the cancellation, when the store asks no more. The signed event is enough.
  const subject = await subscribed(store, provider, adapter), row = await declineLater(subject, provider, 0);
  const run = async (hours: number) => await renewal(adapter, new Date(Date.now() + hours * hour));
  expect(await store.as('subscription.cancelDirect', (await customer(subject, subject.at(0))).client, { subscriptionRef: subject.id })).toMatchObject({ ok: true });
  for (const days of [1, 4]) await run(days * 24);
  collect(subject, row, 1);
  await run(10 * 24);
  const returned = () => provider.refunds.filter(refund => refund.payment_intent === row.id).length;
  expect(returned()).toBe(0);
  expect(await subject.event('payment_intent.succeeded', row, 1)).toBe(200);
  for (const hours of [241, 242, 264]) await run(hours);
  expect(returned()).toBe(1);
  expect(subject.mine()).toEqual([row]);
}), 180_000);

it('keeps the pause and the cancellation closed while a payment has no result, and opens them with the answer', () => withStore(async (provider, store, adapter) => {
  const subject = await subscribed(store, provider, adapter);
  const row = await lostFirst(subject, provider);
  const { rows: [client] } = await owner.query('UPDATE public.clients c SET principal_id=gen_random_uuid() FROM public.subscriptions s WHERE s.client_id=c.id AND s.id=$1 RETURNING c.id, c.principal_id', [subject.id]);
  provider.state.before = () => { throw new Error('synthetic outage'); };
  for (const hours of [1, 2, 3]) await subject.run(hours);
  expect(await pause(store, subject, client)).toEqual({ ok: false, code: 'subscription_command_payment_blocked' });
  delete provider.state.before;
  // A code that the store does not know is no answer, so both stay closed.
  Object.assign(row, { last_payment_error: { type: 'card_error', code: 'synthetic_code' } });
  await subject.run(4);
  expect(await pause(store, subject, client)).toEqual({ ok: false, code: 'subscription_command_payment_blocked' });
  Object.assign(row, { last_payment_error: { type: 'card_error', code: 'card_declined' } });
  await subject.run(11);
  expect(await pause(store, subject, client)).toMatchObject({ ok: true });
  for (const hours of [12, 30]) await subject.run(hours);
  expect(subject.mine()).toEqual([row]);
}), 120_000);

const clientOf = async (subject: Subject) => (await owner.query(`UPDATE public.clients c SET principal_id=coalesce(c.principal_id, gen_random_uuid())
  FROM public.subscriptions s WHERE s.client_id=c.id AND s.id=$1 RETURNING c.id, c.principal_id`, [subject.id])).rows[0] as { id: string; principal_id: string };
it('records a decline from after the backup while the store is held, and charges nobody for it after the release', async () => {
  const provider = cardProvider(), adapter = await cardAdapter(provider), previous = `neutral_store_before_${new Date(Date.now() + 24 * hour).toISOString().replace(/[-:]/gu, '').replace('T', '_').slice(0, 15)}`;
  const at = (database: string, base = container!.connectionString) => Object.assign(new URL(base), { pathname: `/${database}` }).href;
  const connect = (database: string) => connectInstaller(database, { connectionString: at(database) });
  /** A worker run after so many hours. The backup and the release have the time of today. */
  const run = (hours: number) => renewal(adapter, new Date(Date.now() + hours * hour + 1000));
  const calls: string[] = [], release = async (...unasked: Awaited<ReturnType<typeof start>>[]) => {
    const jobs = await readHeldJobs(client, config, connect);
    if (!jobs.held || !('heldAt' in jobs)) throw new Error('the store is not held');
    const answer = await releaseStoreJobs(client, config, jobs.heldAt, connect);
    for (const { subject } of unasked) expect(jobs.paymentsWithoutResult).toContainEqual(expect.objectContaining({ subscription: subject.id, stopsRelease: true, askedAt: null }));
    return answer;
  };
  const reminders = async () => (await owner.query("SELECT count(*)::int AS n FROM public.transactional_delivery_receipts")).rows[0].n as number;
  let store = await host(adapter), client = await connect('neutral_store');
  const start = async () => {
    const subject = await subscribed(store, provider, adapter);
    await owner.query("UPDATE public.subscriptions SET next_cycle_at=now() WHERE id=$1", [subject.id]);
    provider.state.renewal = 'processing';
    await run(0);
    provider.state.renewal = 'succeeded';
    expect(subject.mine()).toHaveLength(1);
    return { subject, row: subject.mine()[0]!, client: await clientOf(subject) };
  };
  const refuse = (row: Row) => Object.assign(row, { status: 'requires_payment_method', last_payment_error: insufficient });
  try {
    // The earlier cases of this file have their own clock and left payments that were sent after today. Nobody can ask about those.
    await owner.query(`UPDATE public.commerce_orders orders SET status='cancelled' FROM public.subscription_renewal_payments_due(now(),NULL,2147483647,'infinity') due
      WHERE orders.id=(SELECT i.order_id FROM public.commerce_settlement_intents i WHERE i.id=due.intent_id) AND due.phase='open'`);
    // No previous database, and the provider cannot be reached before the release. The first run after it learns the decline.
    const alone = await start();
    await holdStoreJobs(client, config, { reason: 'restored', backupAt: new Date().toISOString() });
    expect(await release(alone)).toMatchObject({ released: false, kind: 'refused', code: 'starter_jobs_release_payments_open', payments: [{ subscription: alone.subject.id }] });
    provider.state.before = () => { throw new Error('synthetic outage'); };
    expect(await run(0)).toMatchObject({ kind: 'refused', code: 'starter_jobs_held' });
    // A question whose answer could not be recorded is no answer.
    const answered = (from: string, to: string) => owner.query(`BEGIN; SET LOCAL session_replication_role=replica; UPDATE public.payment_provider_reconciliation_runs r SET provider_status='${to}'
      FROM public.commerce_settlement_intents i JOIN public.subscription_renewal_operations op ON op.id=i.renewal_operation_id WHERE i.id=r.payment_intent_id AND op.subscription_id='${alone.subject.id}' AND r.provider_status='${from}'; COMMIT`);
    await answered('unreachable', 'not_recorded');
    expect(await release()).toMatchObject({ released: false, code: 'starter_jobs_release_payments_open' });
    await answered('not_recorded', 'unreachable');
    expect(await release()).toEqual(expect.objectContaining({ released: true }));
    delete provider.state.before;
    refuse(alone.row);
    for (const hours of [1, 26, 27, 24 * 5]) await run(hours);
    expect(alone.subject.mine()).toEqual([alone.row]);
    expect(await alone.subject.facts()).toMatchObject({ state: 'waiting', notices: 1, decision: { route: 'customer' } });
    expect(await store.as('subscription.cancelDirect', alone.client, { subscriptionRef: alone.subject.id })).toMatchObject({ ok: true });

    // The customer cancelled in the previous database after the decline there. This database is the backup from before it.
    const gone = await start(), stays = await start();
    await store.close(); await client.end();
    const admin = await connect('postgres');
    try {
      await admin.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname='neutral_store'");
      await admin.query(`CREATE DATABASE ${previous} TEMPLATE neutral_store`);
      await admin.query(`COMMENT ON DATABASE ${previous} IS '${demonstrationMarker}'`);
    } finally { await admin.end(); }
    client = await connect('neutral_store');
    const there = await host(adapter, at(previous, runtimeUrl));
    try {
      for (const { row } of [gone, stays]) expect(await there.webhook(provider.event('payment_intent.payment_failed', refuse(row)))).toBe(200);
      expect(await there.as('subscription.cancelDirect', gone.client, { subscriptionRef: gone.subject.id })).toMatchObject({ ok: true });
    } finally { await there.close(); }
    store = await host(adapter);
    await holdStoreJobs(client, config, { reason: 'restored', backupAt: new Date().toISOString() });
    expect(await store.as('subscription.cancelDirect', gone.client, { subscriptionRef: gone.subject.id })).toMatchObject({ ok: false });
    expect(await release(gone, stays)).toMatchObject({ released: false, code: 'starter_jobs_release_differences', cases: [{ subscription: gone.subject.id }] });
    // The held store asks. It charges, cancels, refunds and mails nothing, and it moves no date.
    const dates = async () => (await owner.query('SELECT id, status, next_cycle_at FROM public.subscriptions ORDER BY id')).rows, before = [await dates(), await reminders()];
    provider.state.before = call => { calls.push(call); };
    for (const hours of [0, 1, 26]) {
      expect(await run(hours)).toMatchObject({ kind: 'refused', code: 'starter_jobs_held' });
      expect(await runScheduledCare(runtimeUrl, config, { publicOrigin: 'http://localhost:4173', capture: createPrivateCapture(join(directory, 'held')) })).toMatchObject({ kind: 'refused', code: 'starter_jobs_held' });
    }
    expect(calls.filter(call => ['create', 'cancel', 'refund'].includes(call))).toEqual([]);
    expect(calls).toContain('read');
    expect([await dates(), await reminders()]).toEqual(before);
    for (const { subject } of [gone, stays]) expect(await subject.facts()).toMatchObject({ state: 'waiting', failures: 1, notices: 1 });
    expect(await release()).toMatchObject({ released: false, code: 'starter_jobs_release_differences', cases: [{ subscription: gone.subject.id, stopsRelease: ['cancelled there'] }] });
    expect(await store.as('subscription.cancelDirect', gone.client, { subscriptionRef: gone.subject.id })).toMatchObject({ ok: true });
    expect(await release()).toEqual(expect.objectContaining({ released: true }));
    delete provider.state.before;
    for (const hours of [1, 26, 27, 24 * 5]) await run(hours);
    for (const { subject, row } of [gone, stays]) expect(subject.mine()).toEqual([row]);
    // The customer who stayed pays by the link of the one mail, which names no date for another try.
    expect(await stays.subject.facts()).toMatchObject({ state: 'waiting', notices: 1, decision: { route: 'customer' } });
    const link = await customer(stays.subject, new Date());
    expect(link.body).not.toContain(config.renewal.notices.copy[config.renewal.notices.locale]!.retry);
    expect(await link.open('authorize')).toMatchObject({ ok: true, value: { state: 'authorized_retry' } });
    // Only the refusal of the held store waits for the customer. A refusal of the confirmed payment gets its date like any other.
    provider.state.renewal = 'declined';
    await run(0);
    expect(stays.subject.mine()).toHaveLength(1);
    await run(25);
    provider.state.renewal = 'succeeded';
    expect(await stays.subject.facts()).toMatchObject({ state: 'waiting', retry_attempt: 2, notices: 2, decision: { route: 'retry' } });
    for (const hours of [26, 98, 99]) await run(hours);
    expect(stays.subject.mine()).toHaveLength(3);
    expect(stays.subject.mine().filter(row => row.amount_received > 0)).toHaveLength(1);
    expect(gone.subject.mine()).toEqual([gone.row]);
  } finally {
    await store.close(); await client.end();
    await owner.query("DELETE FROM public.commerce_settings WHERE key='starter_jobs_hold'; UPDATE public.platform_job_controls SET paused_until=NULL");
    await owner.query(`DROP DATABASE IF EXISTS ${previous} WITH (FORCE)`);
  }
}, 300_000);

it.each(['webhook', 'readback'])('records an uncollected invalid request from %s without another automatic charge', async source => {
  const provider = cardProvider();
  const transport = await openTestProvider({ secretKey: ['sk', 'test', 'Synthetic'].join('_'), accountRef: account }, { http: provider.http as never });
  // This host elects to pass the original intent through. The starter's card-only error filter stays unchanged.
  const adapter = createStripePaymentAdapter({ mode: 'test', acceptUncollectedInvalidRequest: true,
    supportedCurrencies: [config.market.currency], webhookSigningSecrets: [secret],
    client: { ...createCardPaymentIntentClient(transport), async retrievePaymentIntentForRecovery(id: string) {
      const intent = provider.intents.find(item => item.id === id)!;
      return { intent, localIntentId: intent.metadata.paymentIntentId, chargedAt: null };
    } } });
  const store = await host(adapter);
  try {
    const subject = await subscribed(store, provider, adapter);
    provider.state.renewal = 'processing';
    await subject.run(0);
    const row = subject.mine()[0]!;
    Object.assign(row, { status: 'requires_payment_method', payment_method: null,
      last_payment_error: { type: 'invalid_request_error', code: 'processing_error' } });
    if (source === 'webhook') expect(await subject.event('payment_intent.payment_failed', row, 0)).toBe(200);
    else await subject.run(1);
    // Ingress omits a classification. Reconciliation records its neutral fallback. Neither authorizes a retry.
    expect(await subject.facts()).toMatchObject({ state: 'waiting', failures: 1,
      failure_class: source === 'webhook' ? null : 'indeterminate', decision: { route: 'customer' } });
    expect(await subject.event('payment_intent.payment_failed', row, 1)).toBe(200);
    await subject.run(26);
    expect(provider.renewals()).toHaveLength(1);
    expect(await subject.facts()).toMatchObject({ failures: 1, notices: 1 });
    expect(await renewed(subject)).toMatchObject([{ subscription: 'active' }]);
  } finally { await store.close(); }
}, 120_000);
