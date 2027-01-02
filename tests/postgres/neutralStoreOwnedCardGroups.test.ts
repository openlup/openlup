import { execFileSync, spawn } from 'node:child_process';
import { createHmac, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Pool, type PoolClient } from 'pg';
import { postgresBackendPid, waitForPostgresBlocker } from './postgresLockWitness.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PaymentAdapter } from '@openlup/platform/payments/contracts';
import type * as Migrations from '@openlup/platform/migrations';
import type { TaxReverseRequestV1 } from '@openlup/platform/tax/contracts';
import { ACQUISITION_TERMS_CAPABILITY } from '@openlup/platform/pricing';
import type * as ProviderTransport from '../../examples/neutral-store/host/provider-transport.ts';
import { restoreConnectedNativeStore } from '../../server/adapters/postgres/connectedStoreRestore.js';
import { captureStoreJourney } from '../helpers/storeJourney.js';
import {
  postgresSetupTimeoutMs,
  postgresTeardownTimeoutMs,
  type PostgresContainer,
} from '../helpers/postgresContainer.js';
import {
  buildUsConfiguration,
  configurations,
  createOwnedAdaptersFixture,
  fixedPromotion,
  ownAccountRef,
  providerKind,
  selection,
  setSkuOneTimePrice,
  webhookSecret,
} from '../helpers/neutralStoreOwnedAdaptersHarness.js';

type SaleInterruption = 'uncertain' | 'takeover' | 'pagination' | 'conflict' | 'cancel' | 'identity';

const fixture = createOwnedAdaptersFixture('starter-owned-card-groups');
let bootstrap: Pool | undefined;
let installer: Pool | undefined;
let runtime: Pool | undefined;
let scratch = '';
let app = '';
let runtimeUrl = '';
let baseURL = '';
const { runCommand, readAdapterLog, callAction, installCatalogue, startOwnedApp } = fixture;

beforeAll(async () => {
  ({
    bootstrap,
    installer,
    runtime,
    scratch,
    app,
    runtimeUrl,
    baseURL,
  } = await fixture.setup());
}, postgresSetupTimeoutMs);

afterAll(async () => {
  await fixture.teardown();
}, postgresTeardownTimeoutMs);

describe.sequential('binds a mixed test card capture to its original card and renews only the recurring units', () => {
  beforeAll(async () => {
    // The default three-package fixture omits the opt-in transport. Load its unchanged
    // client against the installed platform, with the card calls scripted below.
    for (const file of ['host/provider-response.ts', 'host/provider-transport.ts']) {
      cpSync(join('examples/neutral-store', file), join(app, file));
    }
    const mount = join(app, 'owned/host-mount.ts');
    // The test runner and native worker can load separate ESM instances.
    // Share one app-local binding object through Node's module cache.
    writeFileSync(join(app, 'owned/test-bindings.cjs'), 'module.exports = {};');
    writeFileSync(mount, `import { createRequire } from 'node:module';
export const storeOperations = [];
export const providerBindings = createRequire(import.meta.url)('./test-bindings.cjs');
`);
    await installLimits(installer!);
  });

  async function installLimits(owner: Pool) {
    const installed = (file: string) => import(/* @vite-ignore */ pathToFileURL(join(app, file)).href);
    const { referenceCardProvider } = await installed('host/us-exclusive-tax.ts');
    const require = createRequire(join(app, 'package.json'));
    const { installCommerceMoneyLimitsV2 } = require('@openlup/platform/commerce/server') as typeof import('@openlup/platform/commerce/server');
    const cfg = buildUsConfiguration().purchase.taxExclusive!;
    expect(await installCommerceMoneyLimitsV2(owner, { expectedRevision: null, value: {
      schemaVersion: 2, active: true, profileRef: 'standard', minMinor: 50, maxMinor: 99_999_999,
      installationRef: cfg.installationRef, channelKey: referenceCardProvider, providerKey: referenceCardProvider, accountRef: ownAccountRef,
      methodKey: 'card', mode: 'test', currency: 'USD',
    } })).toHaveProperty('kind', 'installed');
  }

  // This case leaves a prepared attempt for readback. Keep that real work
  // out of the other schedulers, using the existing pristine restore template.
  it('fences concurrent renewal sale retries on an enrolled US order', async ({ onTestFailed }) => {
    onTestFailed(async () => {
      // Only lock metadata, never SQL text, arguments or customer data.
      const waits = await bootstrap!.query(`SELECT pid,state,wait_event,pg_blocking_pids(pid) blockers,
        backend_type FROM pg_stat_activity
        WHERE state IS NOT NULL AND state <> 'idle' AND pid<>pg_backend_pid()`);
      console.warn('Renewal race sessions', waits.rows);
    });
    await isolatedSale('retry');
  }, 120_000);
  it('runs a scoped test sale retry through the installed job', () => isolatedSale('job'), 120_000);

  it('reconciles an unconfirmed renewal after withdrawal', () => isolatedSale('job', 'uncertain'), 120_000);

  it.each(['pagination', 'conflict'] as const)('holds incomplete renewal evidence before cancellation: %s',
    reason => isolatedSale('job', reason), 120_000);

  it('reconciles a conflicting cancellation reply despite clean reads', () => isolatedSale('job', 'cancel'), 120_000);

  it('holds a cancellation with a conflicting order even when both reads match', () => isolatedSale('job', 'identity'), 120_000);

  it('only reconciles a sale after another worker takes over readback', () => isolatedSale('job', 'takeover'), 120_000);

  async function isolatedSale(scenario: 'retry' | 'job', interruption?: SaleInterruption) {
    const database = interruption ?? scenario;
    await bootstrap!.query(`CREATE DATABASE ${database} TEMPLATE recovery OWNER starter_install`);
    const store = connectCopy(runtimeUrl, database);
    try {
      const seed = await import(/* @vite-ignore */ pathToFileURL(join(app, 'installation/install.ts')).href);
      const config = buildUsConfiguration();
      config.subscriptionOffers.classic.checkoutDays = config.subscriptionOffers.classic.days;
      await store.owner.query(`COMMENT ON DATABASE ${database} IS 'openlup-neutral-store-demo-v1'`);
      await seed.applyDemoSeed(config, { connection: store.owner, installRole: 'starter_install', runtimeRole: 'starter_runtime' });
      await store.owner.query('INSERT INTO public.payment_capture_time_test_qualification VALUES (true, now(), $1, $2, $3)',
        [providerKind, 'signed_webhook', ownAccountRef]);
      await installLimits(store.owner);
      await exerciseCard(scenario, undefined, undefined, { ...store, installer: store.owner }, interruption);
    } finally {
      await Promise.all([store.owner.end(), store.runtime.end()]);
      await bootstrap!.query(`DROP DATABASE ${database}`);
    }
  }

  for (const reversal of ['refund', 'dispute', 'partial-dispute'] as const) {
    it.each(['read', 'event'] as const)('renews then checks ' + reversal + ' when %s arrives before the other capture evidence',
      order => exerciseCard('mixed', order, reversal), 120_000);
  }
  it('refuses reversals when read arrives before the other capture and charge proof is absent or ambiguous',
    () => exerciseCard('mixed', 'read', 'conflict'), 120_000);
  it('resumes and renews a mixed cart', () => exerciseCard('mixed'), 120_000);
  // Only this case provisions a second store and replays its restore before renewing the original.
  it('restores partially activated purchase groups', () => exerciseCard('restore'), 240_000);
  it('fences a group before its method receipt', () => exerciseCard('fence'), 120_000);
  it('renews choice boxes alone and in groups', () => exerciseCard('boxes'), 120_000);
});

function connectCopy(source: string, name: string) {
  const url = new URL(source);
  url.password = 'synthetic-conformance';
  url.search = '';
  url.pathname = '/' + name;
  const runtime = new Pool({ connectionString: url.href });
  const runtimeUrl = url.href;
  url.username = 'starter_install';
  const require = createRequire(join(app, 'package.json'));
  const owner = new Pool({ connectionString: url.href,
    options: (require('@openlup/platform/migrations') as typeof Migrations).qualifiedPostgresStartupOptions(selection) });
  return { owner, runtime, runtimeUrl };
}

async function exerciseCard(scenario: 'mixed' | 'restore' | 'fence' | 'boxes' | 'retry' | 'job', first?: 'read' | 'event',
  reversal?: 'refund' | 'dispute' | 'partial-dispute' | 'conflict', store = { installer, runtime, runtimeUrl }, interruption?: SaleInterruption) {
  const { installer, runtime, runtimeUrl } = store;
  const setPrice = (sku: string, price: number) => setSkuOneTimePrice(installer!, sku, price);
  const installed = (file: string) => import(/* @vite-ignore */ pathToFileURL(join(app, file)).href);
  const { composeNativeBindings } = await installed('host/native-composition.ts');
  const { dispatchAction } = await installed('host/bindings.ts');
  const { listPaidActivationGaps, repairPaidActivation, orderEvidence } = await installed('host/acquisition-predecessors.ts');
  const { createUsTaxLifecycleBridge, referenceCardProvider } = await installed('host/us-exclusive-tax.ts');
  const { runScheduledRenewal } = await installed('host/scheduled-renewal.ts');
  const { createPrivateCapture } = await installed('host/private-capture.ts');
  const { createCardPaymentIntentClient, CardRejection, ProviderUnavailable } = await installed('host/provider-transport.ts');
  const require = createRequire(join(app, 'package.json'));
  const { createStripePaymentAdapter } = require(`@openlup/platform/payments/${referenceCardProvider}`);
  const config = buildUsConfiguration();
  config.offer.purchaseSelectionVersion = 2;
  config.offer.freeShippingFromMinor = 6000;
  const cfg = config.purchase.taxExclusive!;
  cfg.channelKey = cfg.providerKey = referenceCardProvider;
  const connection = new URL(runtimeUrl);
  connection.password = 'synthetic-conformance';
  connection.searchParams.set('options', '-c lock_timeout=500ms');
  const sku = config.offer.products[0]!.sku;
  // The mixed case links its guest to a principal. Keep the next guest's payment identity distinct.
  let cardBuyer = first ? first + '_' + reversal : (scenario === 'boxes' || scenario === 'retry' || scenario === 'job' ? scenario : 'mixed');
  const input = {
    configuration: config.id, locale: 'en', acquisitionCapability: ACQUISITION_TERMS_CAPABILITY,
    country: 'US', subdivisionCode: 'CA', email: `card-${cardBuyer}@example.test`, phone: '4155550123',
    firstName: 'Example', lastName: 'Buyer', line1: '1 Market Street', city: 'San Francisco', postalCode: '94105',
    termsAccepted: true, termsRevision: config.legal.revision,
    cart: { schemaVersion: 2, configuration: config.id, subscription: { offerVersion: 'classic', cadenceDays: 28 },
      lines: [{ lineKey: 'extra', sku: config.offer.products[1]!.sku, quantity: 1, mode: 'one_time' }, { lineKey: 'base', sku, quantity: 1, mode: 'subscription' }] },
  };
  type Intent = { amount: number; currency: string; customer?: string; payment_method?: string;
    off_session?: boolean; metadata: Record<string, string> };
  const attempts: Array<Intent & { id: string; key: string; declined?: true }> = [];
  const reads: string[] = [];
  let beforeLostReply: (() => Promise<void>) | undefined;
  const cardFailure = { code: 'card_declined', decline_code: 'insufficient_funds' };
  const cancelled = new Set<string>();
  let decline = false, checkoutDeclined = false;
  let createResponse: 'lost' | Partial<Pick<Intent, 'amount' | 'currency'>> = {};
  const adapter = (account: string, currency = 'USD') => createStripePaymentAdapter({
    webhookSigningSecrets: [webhookSecret], mode: 'test', supportedCurrencies: [currency],
    client: createCardPaymentIntentClient({
      scope: { accountRef: account, mode: 'test' },
      card: {
        async customer() { return { id: 'cus_test_' + cardBuyer }; },
        async create(request: Intent, options: { idempotencyKey: string }) {
          const id = 'pi_' + (scenario === 'retry' || scenario === 'job' ? randomUUID().replaceAll('-', '') : randomUUID());
          attempts.push({ ...request, id, key: options.idempotencyKey });
          if (beforeLostReply) {
            const overlap = beforeLostReply;
            beforeLostReply = undefined;
            await overlap();
            throw new ProviderUnavailable();
          }
          if (createResponse === 'lost') throw new ProviderUnavailable();
          if (decline) {
            attempts.at(-1)!.declined = true;
            throw new CardRejection('card_declined', { ...cardFailure, payment_intent: { id } });
          }
          return { id, status: request.off_session ? 'processing' : 'requires_payment_method', amount: request.amount,
            currency: request.currency, customer: request.customer, payment_method: request.payment_method,
            client_secret: request.off_session ? null : 'synthetic_handoff', ...createResponse };
        },
        async cancel(id: string) {
          expect(cancelled.has(id)).toBe(false);
          cancelled.add(id);
          const result = await this.retrieve(id);
          if (interruption === 'identity') return { ...result, latest_charge: 'ch_test',
            metadata: { ...result.metadata, orderRef: 'different-order' } };
          return interruption === 'cancel' ? { ...result, payment_method: {
            id: attempts.find(row => row.id === id)!.payment_method, type: 'us_bank_account', livemode: false } } : result;
        },
        async retrieve(id: string) {
          reads.push(id);
          const request = attempts.find(row => row.id === id)!;
          if (scenario === 'job' && request.declined) {
            const charge = { id: 'ch_test', amount: request.amount, currency: request.currency, livemode: false,
              status: 'failed', customer: request.customer, payment_intent: id, payment_method: request.payment_method,
              payment_method_details: { type: 'card' }, amount_captured: 0, amount_refunded: 0, paid: false, captured: false, refunded: false };
            return { id, amount: request.amount, currency: request.currency, customer: request.customer,
              payment_method: interruption === 'conflict' ? { id: request.payment_method, type: 'us_bank_account' } : null,
              next_action: null, amount_capturable: 0, amount_received: 0, capture_method: 'automatic', livemode: false,
              metadata: request.metadata, latest_charge: charge, status: cancelled.has(id) ? 'canceled' : 'requires_payment_method',
              last_payment_error: cancelled.has(id) ? null : { ...cardFailure, type: 'card_error', charge: charge.id,
                payment_method: { id: request.payment_method, type: 'card', livemode: false, customer: request.customer } } };
          }
          return { id, status: request.off_session && !request.declined ? 'processing' : 'requires_payment_method', amount: request.amount,
            currency: request.currency, client_secret: request.off_session ? null : 'synthetic_handoff', metadata: request.metadata,
            ...(checkoutDeclined || request.declined ? { amount_received: 0, latest_charge: { id: 'ch_test' }, last_payment_error: scenario === 'retry' ? { ...cardFailure, type: 'card_error' } : cardFailure } : {}) };
        },
        async intents({ customer }: { customer: string }) {
          return { data: attempts.filter(row => row.customer === customer).map(({ id, metadata }) => ({ id, metadata })),
            ...(interruption === 'pagination' ? {} : { has_more: false }) };
        },
      },
    }),
  });
  const paymentAdapter = adapter(ownAccountRef);
  const taxLifecycle = createUsTaxLifecycleBridge({ config });
  const bindings = await composeNativeBindings(connection.href, { secureCookies: false, originFor: () => null },
    config, { current: randomUUID() }, undefined, {
      taxLifecycle, paymentAdapter, paymentRailMode: 'test', captureDirectory: join(scratch, 'card-capture'),
    });
  const actor = { customerRef: null, operatorRef: null, requesterKey: 'b'.repeat(64), requestOrigin: baseURL };
  let commandKey = randomUUID();
  const call = (action: string, payload: object) => dispatchAction(bindings, action, payload, { actor, commandKey, config });
  function paymentEvent(attempt: typeof attempts[number], withMethod = false,
    override: { account?: string; live?: boolean; amount?: number; failed?: boolean; canceled?: boolean; bank?: boolean; charge?: string; refund?: boolean; refundMinor?: number; disputeMinor?: number; providerEventId?: string } = {}) {
    const created = Math.floor(Date.now() / 1000);
    const rawBody = Buffer.from(JSON.stringify({ id: override.providerEventId ?? 'evt_' + randomUUID(), type: override.disputeMinor ? 'charge.dispute.created' : override.refund ? 'charge.refunded' : override.canceled ? 'payment_intent.canceled' : override.failed ? 'payment_intent.payment_failed' : 'payment_intent.succeeded',
      created, livemode: override.live ?? false, account: override.account,
      data: { object: override.disputeMinor ? { id: 'dp_' + attempt.id, payment_intent: attempt.id,
        currency: attempt.currency, amount: override.disputeMinor } : override.refund ? { id: override.charge ?? 'ch_' + attempt.id, payment_intent: attempt.id, currency: attempt.currency,
        amount: attempt.amount, amount_refunded: override.refundMinor ?? attempt.amount } : {
        id: attempt.id, latest_charge: override.charge ?? 'ch_' + attempt.id, metadata: attempt.metadata, amount: override.amount ?? attempt.amount,
        payment_method_types: ['card'],
        currency: attempt.currency, customer: attempt.customer,
        ...(override.canceled ? { amount_received: 0, status: 'canceled' } : override.failed ? { amount_received: 0, last_payment_error: cardFailure, status: 'requires_payment_method' }
          : { amount_received: override.amount ?? attempt.amount, status: 'succeeded' }),
        ...(withMethod ? { payment_method: override.bank ? { type: 'us_bank_account', id: 'pm_ach' } : 'pm_test_' + cardBuyer,
          setup_future_usage: 'off_session' } : {}) } } }));
    const signature = createHmac('sha256', webhookSecret).update(created + '.' + rawBody.toString()).digest('hex');
    return (host = bindings) => host.paymentWebhook.receive({ rawBody, receivedAt: new Date().toISOString(),
      headers: { [`${referenceCardProvider}-signature`]: 't=' + created + ',v1=' + signature } });
  }
  const { reconcileStripeOrderRefund } = await installed('host/tax-transactions.ts');
  const corrections = new Map<string, string>();
  const calls: TaxReverseRequestV1[] = [];
  const lifecycle = { ...taxLifecycle, offline: false, taxAdapter: {
    capabilities: () => ({ ...taxLifecycle.taxAdapter.capabilities(), reversals: ['lines'] }),
    async reverse(request: TaxReverseRequestV1) {
      calls.push(request);
      if (request.intent === 'apply') {
        expect(corrections.has(request.reversalRef)).toBe(false);
        corrections.set(request.reversalRef, 'rev_' + randomUUID());
        if (request.toMinor === 6434) throw new Error('lost_tax_reply');
      }
      return { kind: 'reversed', providerReversalRef: corrections.get(request.reversalRef), positions: request.positions };
    },
  } };
  const correct = (command: object) => reconcileStripeOrderRefund({ db: runtime, command, taxLifecycle: lifecycle });
  await installer!.query('UPDATE public.payment_capture_time_test_qualification SET provider_ref=$1', [referenceCardProvider]);
  try {
    const scope = { installationRef: cfg.installationRef, channelKey: referenceCardProvider, methodKey: 'card',
      providerKey: referenceCardProvider, accountRef: ownAccountRef, mode: 'test', currency: 'USD' };
    const storedScope = async (id: string) => (await installer!.query(
      "SELECT request_payload->'paymentScope' AS scope FROM public.payment_provider_attempts WHERE settlement_intent_id=$1", [id])).rows;
    const run = (at: number, selected = paymentAdapter) => runScheduledRenewal(connection.href, config, {
      paymentAdapter: selected, paymentRailMode: 'test', now: () => new Date(at).toISOString(),
      capture: createPrivateCapture(join(scratch, 'card-mail')),
      taxLifecycle: createUsTaxLifecycleBridge({ config, now: () => new Date(at) }), diagnostics: true,
    });
    async function verifyManualReview(subscription: string) {
      const read = async () => (await installer!.query(`
        SELECT o.id, o.next_retry_at, o.cycle_snapshot->>'totalAmountMinor' AS amount,
               o.cycle_snapshot->>'currency' AS currency, m.provider_method_ref AS method,
               res.status AS reservation, o.renewal_operation_id, o.cycle_id, o.order_id, o.settlement_intent_id,
               o.attempt_sequence, o.retry_attempt, o.case_id, o.state, op.state AS original,
               c.status AS cycle_status, i.status AS settlement, tx.status AS tax_status,
               tx.tax_calculation_id::text = o.cycle_snapshot->>'taxCalculationId' AS same_tax,
               o.cycle_snapshot = op.cycle_snapshot AND o.operation_fingerprint = op.operation_fingerprint AS frozen,
               o.failed_at + interval '1 hour' >= (o.cycle_snapshot#>>'{pricingSnapshot,taxCalculationExpiresAt}')::timestamptz AS stale_at_minimum,
               o.next_retry_at >= (o.cycle_snapshot#>>'{pricingSnapshot,taxCalculationExpiresAt}')::timestamptz AS stale_when_due,
               public.subscription_retry_decision(o.id,o.next_retry_at)->>'route' AS route,
               EXISTS (SELECT FROM public.subscription_retry_job_candidates(o.next_retry_at,500,'native') j WHERE j.id=o.id) AS queued,
               EXISTS (SELECT FROM jsonb_array_elements(public.subscription_retry_candidates(500,o.next_retry_at)) q
                       WHERE q->>'id'=o.id::text) AS legacy,
               (SELECT count(*)::int FROM public.subscription_retry_receipts r WHERE r.obligation_id=o.id AND r.kind='failure') AS failures,
               (SELECT count(*)::int FROM public.subscription_retry_receipts r WHERE r.obligation_id=o.id AND r.kind IN ('prepare','recovery')) AS effects,
               (SELECT count(*)::int FROM public.payment_provider_attempts a WHERE a.settlement_intent_id=i.id) AS attempts,
               (SELECT count(*)::int FROM public.fulfillment_paid_handoffs h WHERE h.order_id=o.order_id) AS handoffs,
               (SELECT count(*)::int FROM public.fulfillment_shipments f WHERE f.order_id=o.order_id) AS shipments
        FROM public.subscription_retry_obligations o
        JOIN public.subscription_renewal_operations op ON op.id=o.renewal_operation_id
        JOIN public.subscription_cycles c ON c.id=o.cycle_id
        JOIN public.commerce_settlement_intents i ON i.id=o.settlement_intent_id
        JOIN public.payment_method_refs m ON m.id=public.subscription_active_method_id(o.subscription_id)
        JOIN public.fulfillment_inventory_reservations res ON res.renewal_operation_id=op.id
        JOIN public.tax_transactions tx ON tx.order_id=o.order_id
        WHERE o.subscription_id=$1 AND o.state='waiting'`, [subscription])).rows;
      const before = await read();
      expect(before).toMatchObject([{
        attempt_sequence: 0, retry_attempt: 1, case_id: null, original: 'refused',
        cycle_status: 'payment_pending', settlement: 'failed', tax_status: 'pending',
        same_tax: true, frozen: true, stale_at_minimum: true, stale_when_due: true, route: 'manual', queued: false, legacy: false,
        failures: 1, effects: 0, attempts: 1, handoffs: 0, shipments: 0,
      }]);
      const row = before[0];
      const input = {
        idempotencyKey: randomUUID(), providerIdempotencyKey: randomUUID(), providerRequestFingerprint: 'a'.repeat(64),
        paymentIntentId: row.settlement_intent_id, orderRef: row.order_id, amountMinor: Number(row.amount),
        currency: row.currency, paymentMethodRef: row.method,
      };
      await expect(runtime!.query('SELECT public.subscription_retry_prepare($1,$2,$3,$4)',
        [row.renewal_operation_id, randomUUID(), input, row.next_retry_at]))
        .rejects.toThrow('subscription_retry_recovery_not_authorized');
      expect(await read()).toEqual(before);
      return before;
    }
    async function verifyDeclineNotices(sub: string, enrolledOperation?: string) {
      const { runScheduledCare } = await installed('host/scheduled-renewal.ts');
      const { careAvailability } = await installed('shared/renewal-config.ts');
      const { renewalFacts } = await installed('shared/account-client.ts');
      const { createGuardedEmailTransport } = require('@openlup/platform/communications');
      const inbox: { to: string; subject: string; text: string }[] = [], stored = new Map<string, object>();
      let approved = input.email, onRead = async (_key: string) => {};
      const capture = {
        async writeOnce(key: string, record: object) { if (!stored.has(key)) stored.set(key, structuredClone(record)); },
        async replace(key: string, previous: object, record: object) { expect(stored.get(key)).toEqual(previous); stored.set(key, structuredClone(record)); },
        async read(key: string) { await onRead(key); return stored.get(key) ?? null; },
      };
      const care = async () => (await runScheduledCare(connection.href, config, { publicOrigin: baseURL, capture, email: {
        env: { OPENLUP_EMAIL_MODE: 'test', OPENLUP_EMAIL_FROM: 'store@example.test', OPENLUP_EMAIL_TEST_RECIPIENT: approved, OPENLUP_EMAIL_API_KEY: 'synthetic' },
        createTransport: (policy: never) => createGuardedEmailTransport({ policy, providerKind: 'synthetic', async send(message: typeof inbox[number], decision: { mode: string; reason: string }) {
          return { outcome: { ok: true, resendId: 'id-' + inbox.push(message), httpStatus: 200, providerError: null,
            aborted: false, egressMode: decision.mode, egressReason: decision.reason }, providerResponse: null };
        } }) } })).messages;
      const mails = () => inbox.filter(message => message.subject === 'Your renewal payment did not go through').map(message => message.text);
      if (enrolledOperation) {
        // Count actual sends. A capture store can hide duplicate writes to the same key.
        await expect(care()).resolves.toMatchObject({ failed: 0 });
        expect(mails()).toHaveLength(1);
        expect(inbox.find(message => message.text === mails()[0])?.to).toBe(input.email);
        for (const text of ['The store is checking payment and tax. Do not pay again.',
          `Renewal reference: ${enrolledOperation}`, `sub=${sub}`]) expect(mails()[0]).toContain(text);
        expect(mails()[0]).not.toMatch(/no automatic retry|new order|another card/i);
        await expect(care()).resolves.toMatchObject({ failed: 0 });
        expect(mails()).toHaveLength(1);
        return;
      }

      // Without enrollment the buyer needs a way out that works for a manual decline.
      const buyer = (await installer!.query('SELECT c.id,c.principal_id FROM public.clients c JOIN public.subscriptions s ON s.client_id=c.id WHERE s.id=$1', [sub])).rows[0];
      const own = () => ({ config, actor: { ...actor, principalRef: buyer.principal_id, customerRef: buyer.id }, commandKey: randomUUID() });
      const account = async () => {
        const row = (await bindings.actions['account.read']({}, own())).value.renewal.subscriptions.find((item: { subscriptionId: string }) => item.subscriptionId === sub);
        return { offered: ['pause', 'resume', 'cancel', 'reactivate'].filter(action => careAvailability(row, action, config.renewal.subscriptionCare) === null),
          advice: renewalFacts(row, 'en', true).join(' ') };
      };
      const command = async (action: string, more: object = {}) => expect(await bindings.actions['subscription.command'](
        { subscriptionRef: sub, locale: 'en', action, ...more }, own())).toMatchObject({ ok: true });
      const reference = async () => (await installer!.query(`SELECT renewal_operation_id AS id FROM public.subscription_retry_obligations
        WHERE subscription_id=$1 AND state='waiting' ORDER BY created_at DESC LIMIT 1`, [sub])).rows[0].id;
      const again = async (code: string, byEvent?: 'failed' | 'canceled') => {
        await command('pause', { pausePreset: '2_weeks' });
        expect((await account()).offered).toEqual(['resume', 'cancel']);
        await command('resume');
        cardFailure.decline_code = code;
        const count = attempts.length, sent = mails().length;
        decline = !byEvent;
        await makeDue(1);
        expect((await run(Date.now())).renewals).toContainEqual(expect.objectContaining({ subscriptionId: sub, status: byEvent ? 'awaiting_provider' : 'refused' }));
        expect(attempts.slice(count)).toMatchObject([{ payment_method: 'pm_test_mixed' }]);
        if (!byEvent) return;
        await care();
        expect(mails()).toHaveLength(sent);
        expect((await account()).advice).toContain('Payment outcome unknown. Wait for verification before paying again.');
        expect(await paymentEvent(attempts.at(-1)!, false, { [byEvent]: true })()).toMatchObject({ status: 200 });
      };

      // Nothing is sent, and nothing is settled, while the decline is old or no longer stands.
      for (const [change, undo] of [
        ["public.subscription_retry_obligations SET created_at=created_at-interval '73 hours'", "public.subscription_retry_obligations SET created_at=created_at+interval '53 hours'"],
        ["public.subscriptions SET status='paused'", "public.subscriptions SET status='active'"],
        ["public.subscription_cycles SET status='skipped'", "public.subscription_cycles SET status='payment_pending'"],
      ] as const) {
        const where = change.includes('subscriptions ') ? 'id=$1' : change.includes('cycles ')
          ? 'id=(SELECT cycle_id FROM public.subscription_retry_obligations WHERE subscription_id=$1)' : 'subscription_id=$1';
        await installer!.query(`UPDATE ${change} WHERE ${where}`, [sub]);
        await care();
        expect(mails(), change).toEqual([]);
        await installer!.query(`UPDATE ${undo} WHERE ${where}`, [sub]);
      }
      // The buyer is not approved yet. The stored text may still change, because it never left the store.
      approved = 'other@example.test'; config.supportEmail = 'old@example.test';
      await care();
      approved = input.email; config.supportEmail = 'help@example.test';
      await care(); await care();
      expect(mails()).toHaveLength(1);
      const first = await reference();
      expect(mails()[0]).toContain('This delivery is not sent, and you were not charged for it. No automatic retry follows,');
      expect(mails()[0]).toContain('Pause the subscription in your account. The next delivery after the pause is charged to the same card.');
      for (const text of ['Unpaid delivery: $58.99', `Renewal reference: ${first}`, `sub=${sub}`, 'Questions: help@example.test']) expect(mails()[0]).toContain(text);
      expect(mails()[0]).not.toMatch(/another card|old@example/);
      expect(await account()).toEqual({ offered: ['pause', 'cancel'], advice: expect.stringContaining('is charged to the same card') });

      // The date after the pause uses the same card. An expired one is declined again, and only a new order helps.
      // The provider first leaves this payment open. Its later event is the only word of the decline.
      await again('expired_card', 'failed');
      await care(); await care();
      expect(mails()).toHaveLength(2);
      expect(mails()[1]).toContain('Cancel the subscription in your account and place a new order with another card. The new order has the price of that day.');
      expect(mails()[1]).toContain(`Renewal reference: ${await reference()}`);
      expect(mails()[1]).not.toMatch(/pause/i);
      expect((await account()).advice).toContain('place a new order with another card');

      // A payment that is canceled at the provider gives no reason. The mail and the account still say the same.
      await again('generic_decline', 'canceled');
      await care(); await care();
      expect(mails()).toHaveLength(3);
      for (const text of [mails()[2], (await account()).advice]) {
        expect(text).toContain('Cancel the subscription in your account and place a new order with another card.');
        expect(text).toContain(`Renewal reference${text === mails()[2] ? ':' : ''} ${await reference()}`);
      }
      // Staff may cancel the unpaid order. The way out stays the same for the customer.
      const before = (await account()).advice;
      const { createPostgresCommerceOmsPort } = require('@openlup/platform/commerce/server/postgres');
      await createPostgresCommerceOmsPort(runtime).cancelOrder({ idempotencyKey: randomUUID(), reason: 'Unpaid', actorUserId: null,
        orderId: (await installer!.query('SELECT order_id AS id FROM public.subscription_retry_obligations WHERE renewal_operation_id=$1', [await reference()])).rows[0].id });
      expect(await account()).toEqual({ offered: ['pause', 'cancel'], advice: before });
      // A success that the provider signs later makes the outcome unknown again.
      const { renewalReview, reviewFor } = await installed('host/renewal-review.ts');
      const operation = await reference(), late = await installer!.connect();
      try {
        const issue = async () => reviewFor((await late.query(`${renewalReview()} SELECT * FROM cases WHERE id=$1`, [operation])).rows[0]).issue;
        await late.query('BEGIN');
        expect(await issue()).toBe('final');
        expect((await late.query(`INSERT INTO public.payment_provider_attempt_evidence SELECT (jsonb_populate_record(e,
          jsonb_build_object('id',gen_random_uuid(),'event_type','payment.succeeded','provider_event_id','evt_late','event_fingerprint',repeat('b',64)))).*
          FROM public.payment_provider_attempt_evidence e JOIN public.subscription_retry_obligations o ON o.settlement_intent_id=e.settlement_intent_id
          WHERE o.renewal_operation_id=$1 AND e.event_type='payment.failed'`, [operation])).rowCount).toBe(1);
        expect(await issue()).toBe('unresolved');
      } finally { await late.query('ROLLBACK'); late.release(); }

      // The customer acts while the mail is being written.
      await again('generic_decline');
      onRead = async key => { if (key.startsWith('subscription-notice:event:')) await installer!.query("UPDATE public.subscriptions SET status='paused' WHERE id=$1", [sub]); };
      await care();
      onRead = async () => {};
      await installer!.query("UPDATE public.subscriptions SET status='active' WHERE id=$1", [sub]);
      await care();
      expect(mails()).toHaveLength(3);
      expect((await account()).advice).toContain('place a new order with another card');
      // Staff find what became of each notice in the mail history of the subscription.
      const { mailHistory } = await installed('host/mail-history.ts');
      const declined = (await installer!.query('SELECT id FROM public.subscription_retry_obligations WHERE subscription_id=$1', [sub])).rows.map(row => row.id);
      const { items } = await mailHistory(runtime, { capture, delivery: { mode: 'test' } }, config, { scope: 'agreement', reference: sub, locale: 'en' });
      expect(items.filter((item: { messageId: string }) => declined.includes(item.messageId))
        .map((item: { suppression: string | null; evidence: { state: string } }) => item.suppression ?? item.evidence.state)).toEqual(['change_superseded', 'accepted', 'accepted', 'accepted']);

      // Cancelling ends the last unpaid delivery as the pauses ended the others. The same buyer can order again and pay.
      await command('cancel');
      expect((await installer!.query(`SELECT o.status,c.status AS cycle,i.status AS settlement FROM public.subscription_retry_obligations d
        JOIN public.commerce_orders o ON o.id=d.order_id JOIN public.subscription_cycles c ON c.id=d.cycle_id
        JOIN public.commerce_settlement_intents i ON i.id=d.settlement_intent_id WHERE d.subscription_id=$1 ORDER BY d.created_at`, [sub])).rows)
        .toEqual(['skipped', 'skipped', 'skipped', 'cancelled'].map(cycle => ({ status: 'cancelled', cycle, settlement: 'cancelled' })));
      // The restart is offered where the command accepts it.
      expect((await account()).offered).toEqual(['reactivate']);
      await command('reactivate', { confirmedChargeTiming: true });
      expect((await account()).offered).toEqual(['pause', 'cancel']);
      await command('cancel');
      decline = false; config.offer.purchaseSelectionVersion = 2; commandKey = randomUUID();
      const { value: { expectedTotal, quoteAcceptance, renewalNotice: { disclosureVersion, renderedDisclosure } } } = await call('offer.validate', input);
      const order = await call('checkout.create', { ...input, expectedTotal, quoteAcceptance, disclosureVersion, renderedDisclosure });
      expect(order).toMatchObject({ ok: true, value: { paymentHandoff: { kind: 'client-confirmed' } } });
      expect(await paymentEvent(attempts.at(-1)!, true)()).toMatchObject({ status: 200 });
      expect((await installer!.query('SELECT status,count(*)::int FROM public.subscriptions WHERE client_id=$1 GROUP BY status ORDER BY status', [buyer.id])).rows)
        .toEqual([{ status: 'active', count: 1 }, { status: 'cancelled', count: 1 }]);
      await care();
      expect(mails()).toHaveLength(3);
      cardFailure.decline_code = 'insufficient_funds'; delete config.supportEmail;
    }
    if (scenario === 'boxes') {
      await purchaseBox();
      await purchaseGroups(true);
      return;
    }
    await setPrice(config.offer.products[0]!.sku, 5264); // $50 after the starter subscription discount.
    if (scenario === 'restore' || scenario === 'fence') {
      await purchaseGroups(false, scenario === 'fence');
      return;
    }
    await setPrice(config.offer.products[1]!.sku, 1000);
    const incompatible = await composeNativeBindings(connection.href, { secureCookies: false, originFor: () => null },
      config, { current: randomUUID() }, undefined, {
        taxLifecycle: createUsTaxLifecycleBridge({ config }), paymentAdapter: adapter(ownAccountRef, 'EUR'), paymentRailMode: 'test',
        captureDirectory: join(scratch, 'card-other-currency'),
      });
    try {
      expect(await dispatchAction(incompatible, 'offer.validate', input, { actor, commandKey, config }))
        .toMatchObject({ ok: false, code: 'purchase_mode_unavailable' });
      expect(attempts).toHaveLength(0);
    } finally { await incompatible.close(); }
    const quote = await call('offer.validate', input);
    expect(quote).toMatchObject({ ok: true });
    const { expectedTotal, quoteAcceptance, renewalNotice: { disclosureVersion, renderedDisclosure } } = quote.value;
    const purchase = { ...input, expectedTotal, quoteAcceptance, disclosureVersion, renderedDisclosure };
    const made = await call('checkout.create', purchase);
    expect(made).toMatchObject({ ok: true, value: { paymentHandoff: { kind: 'client-confirmed' } } });
    const { orderRef } = made.value;
    expect(await call('checkout.create', purchase)).toMatchObject({ ok: true, replayed: true, value: { orderRef } });
    expect(expectedTotal.amountMinor).toBe(6436);
    expect(attempts).toMatchObject([{ customer: 'cus_test_' + cardBuyer, setup_future_usage: 'off_session', amount: expectedTotal.amountMinor }]);
    expect(await storedScope(attempts[0]!.metadata.paymentIntentId!)).toEqual([{ scope }]);
    const resume = () => call('checkout.continuation', { locale: 'en', action: 'resume' });
    if (first) {
      const { runPaymentProviderReconciliationWorker, createPostgresPaymentProviderReconciliationPort } = await import('@openlup/platform/payments');
      const { createStripePaymentReconciliationProvider } = require(`@openlup/platform/payments/${referenceCardProvider}`);
      const capture = attempts[0]!, intent = capture.metadata.paymentIntentId!;
      const paid = paymentEvent(capture, true);
      const missingEvent = 'evt_' + randomUUID();
      const state = async () => (await installer!.query(`SELECT o.status,
        (SELECT count(*)::int FROM public.commerce_settlement_transitions WHERE intent_id=$2 AND outcome='succeeded') AS settlements,
        (SELECT count(*)::int FROM public.subscription_activations WHERE order_id=o.id AND subscription_id IS NOT NULL) AS activated,
        public.commerce_checkout_offline_card_method($2) AS method,
        (SELECT array_agg(source_evidence->>'sourceKind') FROM public.payment_truth_events
          WHERE settlement_intent_id=$2 AND state='settled' AND outcome='captured') AS sources
        FROM public.commerce_orders o WHERE o.id=$1`, [orderRef, intent])).rows[0];
      const effects = async () => (await installer!.query(`SELECT s.payment_status,
        public.payment_order_refund_balance($1) AS balance,
        public.payment_refund_readback($2) AS financial,
        (SELECT count(*)::int FROM public.payment_provider_transitions WHERE settlement_intent_id=$2
          AND transition_kind IN ('refund','dispute')) AS transitions,
        (SELECT array_agg((payload->>'refundCents')::int ORDER BY (payload->>'refundCents')::int) FROM public.outbox_events WHERE aggregate_id=$1
          AND event_type='commerce.order.refund_processed') AS notices
        FROM public.payment_provider_states s WHERE s.id=$2`, [orderRef, intent])).rows[0];
      const browser = () => call('checkout.read', { orderRef, token: made.value.token });
      expect(await browser()).toMatchObject({ ok: true, value: { orderRef, status: 'pending_payment' } });
      expect(await state()).toMatchObject({ status: 'pending_payment', settlements: 0, activated: 0 });
      const port = createPostgresPaymentProviderReconciliationPort(runtime!, {
        dunningTemplateSlug: 'dunning', recoveryUrlPath: '/recover', recoveryTemplateSlug: 'recovered',
      });
      let enter!: () => void, release!: () => void;
      const entered = new Promise<void>(resolve => { enter = resolve; });
      const released = new Promise<void>(resolve => { release = resolve; });
      const provider = createStripePaymentReconciliationProvider({ ownAccountRef, async retrievePaymentIntent(id: string) {
        if (id !== capture.id) throw Error('unexpected payment');
        enter();
        await released;
        return { id, status: 'succeeded', amount: capture.amount, amount_received: capture.amount, currency: capture.currency,
          metadata: capture.metadata, customer: capture.customer, latest_charge: 'ch_' + id, livemode: false, payment_method: 'pm_test_' + cardBuyer };
      } });
      // Age only the claim inputs. A future capture timestamp would delay tax posting.
      await installer!.query("UPDATE public.payment_provider_attempts SET updated_at=now()-interval '20 minutes' WHERE settlement_intent_id=$1", [intent]);
      await installer!.query("UPDATE public.payment_provider_states SET updated_at=now()-interval '20 minutes' WHERE id=$1", [intent]);
      const worker = runPaymentProviderReconciliationWorker({ port,
        claimKey: randomUUID(), providers: { [referenceCardProvider]: provider } });
      const expected = { status: 'paid', settlements: 1, activated: 1, method: 'pm_test_' + cardBuyer,
        sources: [first === 'read' ? 'reconciliation_read' : 'accepted_event'] };
      try {
        expect(await Promise.race([entered.then(() => true), worker])).toBe(true);
        if (first === 'event') {
          expect(await paid()).toMatchObject({ status: 200 });
          expect(await state()).toEqual(expected);
        }
      } finally { release(); }
      expect(await worker).toMatchObject({ ok: true, providerCalls: 1 });
      if (first === 'read') {
        const waiting = { ...expected, activated: 0, method: null };
        expect(await state()).toEqual(waiting);
        expect(await repairPaidActivation(runtime, config, orderRef)).toBeNull();
        if (reversal === 'conflict') {
          const refused = async (send: ReturnType<typeof paymentEvent>) => {
            expect(await send()).toMatchObject({ status: 503 });
            expect(await effects()).toMatchObject({ payment_status: 'succeeded', transitions: 0, notices: null, financial: null });
          };
          await refused(paymentEvent(capture, false, { refund: true }));
          expect(await paid()).toMatchObject({ status: 200 });
          await refused(paymentEvent(capture, false, { refund: true, charge: 'ch_wrong' }));
          await paymentEvent(capture, false, { charge: 'ch_other' })();
          expect((await installer!.query(`SELECT count(DISTINCT payload->>'providerChargeId')::int AS charges
            FROM public.payment_provider_attempt_evidence WHERE settlement_intent_id=$1
            AND signature_verified AND event_type='payment.succeeded'`, [intent])).rows).toEqual([{ charges: 2 }]);
          await refused(paymentEvent(capture, false, { refund: true }));
          await refused(paymentEvent(capture, false, { disputeMinor: capture.amount }));
          return;
        }
        for (const invalid of [{ account: 'acct_other' }, { live: true }, { amount: capture.amount - 1 }]) {
          await paymentEvent(capture, true, invalid)();
          expect(await state()).toEqual(waiting);
        }
        await paymentEvent(capture, false, { providerEventId: missingEvent })();
        expect(await state()).toEqual(waiting);
        expect(await paid()).toMatchObject({ status: 200 });
        expect(await state()).toEqual(expected);
      }
      const [replay, readback] = await Promise.all([paid(), browser()]);
      expect(readback).toMatchObject({ ok: true, value: { orderRef, status: 'paid' } });
      expect(replay).toMatchObject({ status: 200 });
      expect(await state()).toEqual(expected);
      expect(attempts).toHaveLength(1);
      const sub = (await installer!.query('SELECT subscription_id FROM public.subscription_activations WHERE order_id=$1', [orderRef])).rows[0].subscription_id;
      await installer!.query("UPDATE public.subscription_cycles SET scheduled_at=now()-interval '29 days' WHERE subscription_id=$1", [sub]);
      await installer!.query("UPDATE public.subscriptions SET next_cycle_at=now()-interval '3 minutes' WHERE id=$1", [sub]);
      expect((await run(Date.now())).renewals).toContainEqual(expect.objectContaining({ subscriptionId: sub, status: 'awaiting_provider' }));
      expect(attempts).toHaveLength(2);
      expect(attempts[1]).toMatchObject({ off_session: true, payment_method: expected.method, customer: capture.customer, amount: 5899 });
      expect(await paymentEvent(attempts[1]!)()).toMatchObject({ status: 200 });
      expect((await installer!.query(`SELECT op.state FROM public.subscription_renewal_operations op
        JOIN public.commerce_settlement_intents i ON i.renewal_operation_id=op.id WHERE i.id=$1`, [attempts[1]!.metadata.paymentIntentId])).rows).toEqual([{ state: 'succeeded' }]);
      if (first === 'read') {
        // Check the lookup after withdrawal and supersession without changing committed payment history.
        const db = await installer!.connect();
        try {
          await db.query('BEGIN');
          const method = async () => (await db.query('SELECT public.commerce_checkout_offline_card_method($1) AS card', [intent])).rows[0].card;
          expect(await method()).toBe(expected.method);
          await db.query('SAVEPOINT original');
          // Simulate contradictory receipts on two signed success events for this attempt.
          await db.query(`SELECT public.payment_method_ref_upsert($1,
            (SELECT client_id FROM public.commerce_orders WHERE id=$2),NULL,$3,'card',$4,$5,NULL,
            'active',true,NULL,'{}','{}')`, ['provider-webhook:' + referenceCardProvider + ':' + missingEvent + ':method-ref',
            orderRef, referenceCardProvider, capture.customer, 'pm_test_conflicting']);
          expect((await db.query("SELECT count(*)::int AS n FROM public.payment_method_refs WHERE provider_customer_ref=$1 AND active", [capture.customer])).rows[0].n).toBe(2);
          expect(await method()).toBeNull();
          await db.query('ROLLBACK TO original');
          await db.query("UPDATE public.payment_method_refs SET active=false,status='revoked' WHERE provider_method_ref=$1", [expected.method]);
          expect(await method()).toBeNull();
          await db.query('ROLLBACK TO original');
          await db.query('UPDATE public.payment_provider_states SET active_attempt_id=NULL WHERE id=$1', [intent]);
          expect(await method()).toBeNull();
        } finally { await db.query('ROLLBACK'); db.release(); }
      }
      const twice = async (send: ReturnType<typeof paymentEvent>, status: number, result: object) => {
        expect(await send()).toMatchObject({ status });
        const once = await effects();
        expect(once).toMatchObject(result);
        expect(await send()).toMatchObject({ status });
        expect(await effects()).toEqual(once);
      };
      if (reversal === 'refund') {
        await twice(paymentEvent(capture, false, { refund: true, refundMinor: 1073 }), 200, {
          payment_status: 'partially_refunded', transitions: 1, notices: [1073], financial: { refundCents: 1073 },
          balance: { status: 'payment_review', remainingMinor: null },
        });
        await twice(paymentEvent(capture, false, { refund: true }), 200, {
          payment_status: 'refunded', transitions: 2, notices: [1073, capture.amount], financial: { refundCents: capture.amount },
        });
      } else {
        const partial = reversal === 'partial-dispute';
        const before = taxLifecycle.stats();
        await twice(paymentEvent(capture, false, { disputeMinor: partial ? 1073 : capture.amount }), partial ? 503 : 200, {
          payment_status: partial ? 'succeeded' : 'disputed', transitions: partial ? 0 : 1, notices: null, financial: null,
          balance: { status: 'payment_review', remainingMinor: null },
        });
        const disputed = await effects();
        if (partial) {
          // A runtime retry can apply retained evidence directly, outside the webhook amount guard.
          const evidence = await installer!.query(`SELECT id, amount_minor FROM public.payment_provider_attempt_evidence
            WHERE settlement_intent_id=$1 AND event_type='payment.disputed' AND signature_verified`, [intent]);
          expect(evidence.rows.map(row => Number(row.amount_minor))).toEqual([1073]);
          await expect(runtime!.query(`SELECT public.payment_refund_apply_result($1,$2,$3,'disputed',now(),NULL,NULL,NULL)`,
            ['partial-dispute:' + intent, intent, evidence.rows[0]!.id])).rejects.toThrow('payment_control_result_amount_mismatch');
          expect(await effects()).toEqual(disputed);
        }
        expect(await paymentEvent(capture, false, { refund: true })()).toMatchObject({ status: 503 });
        expect(await effects()).toEqual(disputed);
        expect(taxLifecycle.stats()).toEqual(before);
      }
      expect(await state()).toMatchObject({ status: reversal === 'refund' ? 'refunded' : 'paid',
        settlements: 1, activated: 1, sources: expected.sources });
      expect(attempts).toHaveLength(2);
      return;
    }
    delete config.offer.purchaseSelectionVersion;
    for (const field of ['paymentAccountRef', 'installationRef'] as const) {
      const prior = cfg[field], before = reads.length;
      cfg[field] = 'other-test-scope';
      for (const replay of [await call('checkout.create', purchase), await resume()]) {
        expect(replay).toMatchObject({ ok: true, replayed: true, value: { orderRef } });
        expect(replay.value).not.toHaveProperty('paymentHandoff');
      }
      expect(reads).toHaveLength(before);
      cfg[field] = prior;
    }
    expect(await resume()).toMatchObject({ ok: true, value: { orderRef, paymentHandoff: made.value.paymentHandoff } });
    for (const invalid of [{ account: 'acct_other' }, { live: true }, { bank: true }, { amount: expectedTotal.amountMinor - 1 }]) {
      await paymentEvent(attempts[0]!, true, invalid)();
      expect((await installer!.query(`SELECT o.status, EXISTS(SELECT 1 FROM public.payment_method_refs m
        WHERE m.client_id=o.client_id) AS saved FROM public.commerce_orders o WHERE o.id=$1`, [orderRef])).rows)
        .toEqual([{ status: 'pending_payment', saved: false }]);
    }
    const failed = paymentEvent(attempts[0]!, false, { failed: true });
    expect(await failed()).toMatchObject({ status: 200 });
    const beforeDeclineResume = reads.length;
    checkoutDeclined = true;
    expect(await resume()).toMatchObject({ ok: true, value: { orderRef, paymentHandoff: made.value.paymentHandoff } });
    expect(reads.slice(beforeDeclineResume)).toEqual([attempts[0]!.id]);
    expect(attempts).toHaveLength(1);
    checkoutDeclined = false;
    const missing = paymentEvent(attempts[0]!);
    expect(await missing()).toMatchObject({ status: 200 });
    expect(await repairPaidActivation(runtime, config, orderRef)).toBeNull();
    expect((await listPaidActivationGaps(runtime, config)).gaps).toContainEqual(
      expect.objectContaining({ orderRef, operation: 'activation', nextAction: 'repair-activation' }));
    const paid = paymentEvent(attempts[0]!, true);
    const blocker = await installer!.connect();
    try {
      await blocker.query('BEGIN');
      await blocker.query('LOCK TABLE public.subscription_terms_acceptances IN SHARE MODE');
      expect(await paid()).toMatchObject({ status: 503 });
    } finally { await blocker.query('ROLLBACK'); blocker.release(); }
    const foreign = structuredClone(config);
    foreign.purchase.taxExclusive!.paymentAccountRef = 'acct_other';
    expect((await listPaidActivationGaps(runtime, foreign)).gaps).toContainEqual(
      expect.objectContaining({ orderRef, nextAction: 'escalate' }));
    expect(await repairPaidActivation(runtime, foreign, orderRef)).toBeNull();
    const repaired = await repairPaidActivation(runtime, config, orderRef);
    expect(repaired).toMatchObject({ renewalAttachment: 'complete' });
    expect(await repairPaidActivation(runtime, config, orderRef)).toEqual(repaired);
    expect(await paid()).toMatchObject({ status: 200 });
    expect(await missing()).toMatchObject({ status: 200 });
    expect(await failed()).toMatchObject({ status: 200 });
    expect(await resume()).toMatchObject({ ok: true, value: { orderRef, status: 'paid' } });
    const sub = repaired.subscriptionId;
    expect((await installer!.query(`SELECT t.settlement_channel_key, a.rendered_disclosure, a.pricing_mode,
      t.authorization_ref, a.accepted_at=t.unattended_charge_authorized_at AS accepted
      FROM public.subscription_activations s JOIN public.subscription_renewal_terms t USING (subscription_id)
      JOIN public.subscription_terms_acceptances a USING (subscription_id,order_id) WHERE s.order_id=$1`, [orderRef])).rows)
      .toEqual([{ settlement_channel_key: referenceCardProvider, rendered_disclosure: renderedDisclosure, pricing_mode: 'net_fixed',
        authorization_ref: 'payment-intent:' + attempts[0]!.metadata.paymentIntentId, accepted: true }]);
    expect(attempts).toHaveLength(1);
    // Bring cycles due without moving the worker past database-clock tax expiry.
    await installer!.query("UPDATE public.subscription_cycles SET scheduled_at=now()-interval '29 days' WHERE subscription_id=$1", [sub]);
    const makeDue = (minutes: number) => installer!.query(
      "UPDATE public.subscriptions SET next_cycle_at=now()-$2::int*interval '1 minute' WHERE id=$1", [sub, minutes]);
    if (scenario === 'job') {
      const us = await installed('host/us-exclusive-tax.ts');
      const { composeProviderTaxClient, makeReportingDigest } = await installed('host/provider-transport.ts');
      const taxClient = us.createDeterministicUsTaxClient({ accountRef: ownAccountRef, mode: 'test' });
      const pack = us.buildUsTaxMarketPack(config);
      const boot = (installationRef = cfg.installationRef) => {
        const reservations = new Map<string, unknown>();
        const adapter = composeProviderTaxClient({
          installationRef, marketPack: pack, now: () => new Date(), client: taxClient,
          effects: { accepted: (ref: { evidenceDigest: string }) => bridge.getAcceptedByEvidenceDigest(ref.evidenceDigest),
            commit: (ref: string) => reservations.get(ref), reverse: (ref: string) => reservations.get(ref),
            findTransactionIdByReference: taxClient.findTransactionIdByReference },
        });
        const bridge = createUsTaxLifecycleBridge({ config, adapter });
        const taxLifecycle = { ...bridge, adapter, reserveCommit(request: { transactionRef: string }, capture: unknown, before: string) {
          reservations.set(request.transactionRef, { capture, send: { kind: 'ready', before },
            requestDigest: makeReportingDigest({ operation: 'commit', request, capture }) });
        }, reserveReverse(request: TaxReverseRequestV1, original: unknown, before: string) {
          const { refundEvidenceRef } = request;
          reservations.set(request.reversalRef, { original, refundEvidenceRef, send: { kind: 'ready', before },
            requestDigest: makeReportingDigest({ operation: 'reverse', request, original, refundEvidenceRef }) });
        } };
        return taxLifecycle;
      };
      let taxLifecycle = boot();
      config.renewal.usSaleRetry = true;
      const saleOwner = { revision: 'local-1', captureMs: 2000, postingMs: 4000, probeLimit: 2,
        paymentScope: us.mixedPaymentScope(config), taxScope: pack.scope,
        authorized: async () => true,
        async attest(request: { inputDigest: string }, result: { evidence: { fiscalDigest: string; calculationRef: string; taxDate: string }; evidenceDigest: string }) {
          return { scope: pack.scope, inputDigest: request.inputDigest, evidenceDigest: result.evidenceDigest,
            calculationRef: result.evidence.calculationRef, fiscalDigest: result.evidence.fiscalDigest,
            observedAt: new Date().toISOString(), from: result.evidence.taxDate, until: new Date(Date.now()+120000).toISOString() };
        },
      };
      const directJob = () => runScheduledRenewal(connection.href, config, { paymentAdapter, paymentRailMode: 'test',
        capture: createPrivateCapture(join(scratch, 'card-mail')), diagnostics: true, saleOwner, taxLifecycle });
      const providerBindings = require('./owned/test-bindings.cjs');
      const { storeWorkerJobs } = await installed('host/worker.ts');
      const worker = () => storeWorkerJobs(connection.href, config, config.publicOrigin, { captureDirectory: join(scratch, 'card-mail') })
        .find((item: { name: string }) => item.name === 'renewal').run();
      async function mounted(run = worker) {
        Object.assign(providerBindings, { paymentAdapter, paymentRailMode: 'test', taxAdapter: taxLifecycle.adapter, saleOwner });
        try { return await run(); }
        finally { for (const key of Object.keys(providerBindings)) delete providerBindings[key]; }
      }
      // Interruptions still exercise the direct caller. The ordinary path must
      // survive a fresh worker and bridge without caller-supplied authority.
      const job = interruption ? directJob : mounted;
      await makeDue(3);
      decline = true;
      const start = await job();
      expect(start.renewals).toContainEqual(expect.objectContaining({ subscriptionId: sub, status: 'refused' }));
      decline = false;
      const state = async () => (await installer!.query(`SELECT o.id,o.renewal_operation_id,o.state,o.order_id,o.attempt_sequence,o.case_id,t.status,
        t.renewal_retry IS NOT NULL enrolled, jsonb_array_length(t.renewal_retry->'versions') versions,
        t.renewal_retry ? 'held' held, t.renewal_retry ? 'claim' claimed FROM public.subscription_retry_obligations o
        JOIN public.tax_transactions t ON t.order_id=o.order_id WHERE o.subscription_id=$1`, [sub])).rows[0];
      const row = await state();
      expect(row).toMatchObject({ enrolled: true, state: 'waiting', versions: 0, status: 'pending', case_id: null });
      if (!interruption || interruption === 'uncertain') {
        expect(row.renewal_operation_id).toEqual(expect.any(String));
        expect(row.renewal_operation_id).not.toBe(row.id);
        // The separate mail worker can start after the merchant switches retries off.
        config.renewal.usSaleRetry = !interruption;
        await verifyDeclineNotices(sub, row.renewal_operation_id);
        config.renewal.usSaleRetry = true;
      }
      await installer!.query(`WITH due AS (UPDATE public.subscription_retry_obligations SET next_retry_at=clock_timestamp()-interval '1 second'
        WHERE id=$1 RETURNING id,next_retry_at)
        UPDATE public.subscription_retry_receipts r SET result=jsonb_set(result,'{next_retry_at}',to_jsonb(due.next_retry_at))
        FROM due WHERE r.obligation_id=due.id AND r.kind='failure'`,[row.id]);
      // The scheduler normally waits hours. A new fiscal probe must start
      // on a later whole second even when we accelerate the retry.
      await new Promise(resolve => setTimeout(resolve, 1010 - Date.now() % 1000));
      config.renewal.usSaleRetry = false;
      await job();
      expect(cancelled.size).toBe(0);
      expect(attempts).toHaveLength(2);
      expect((await orderEvidence(runtime, config, orderRef)).saleReviews[0]).toMatchObject({action:'inspect', actor:'operator'});
      config.renewal.usSaleRetry = true;
      expect((await orderEvidence(runtime, config, orderRef)).saleReviews[0]).toMatchObject({action:'verify', actor:'worker'});
      // Link this guest purchase to the test buyer before reading their account.
      const principalRef = randomUUID();
      const customerRef = (await installer!.query(`UPDATE public.clients SET principal_id=$2
        WHERE id=(SELECT client_id FROM public.subscriptions WHERE id=$1) RETURNING id`, [sub, principalRef])).rows[0].id;
      async function verifyPanels() {
        const { operationId, ...sale } = (await orderEvidence(runtime, config, orderRef)).saleReviews[0];
        expect(operationId).toBe(row.renewal_operation_id);
        const account = await bindings.actions['account.read']({}, { config, commandKey: randomUUID(),
          actor: { ...actor, principalRef, customerRef } });
        const { composeAdminPortalActions } = await installed('host/admin-composition.ts');
        const { dunningListResult } = await installed('shared/operator-operation-schemas.ts');
        const admin = composeAdminPortalActions({ pool: runtime, authorizeOperator: async () => true });
        const result = await admin['operator.dunningList']({}, { config, actor: { operatorRef: randomUUID() } });
        const matches = (item: { subscriptionId: string }) => item.subscriptionId === sub;
        const subscription = account.value.renewal.subscriptions.find(matches);
        for (const review of [subscription?.review,
          dunningListResult.parse(result.value).items.find(matches)]) {
          expect(review.operationId).toBe(operationId);
          expect(review.sale).toEqual({ ...sale, observedAt: expect.any(String) });
        }
        return subscription.careRevision;
      }
      if (!interruption) {
        await verifyPanels();
        let checks = 0;
        saleOwner.authorized = async () => { checks++; return true; };
        await mounted(() => {
          delete providerBindings.saleOwner;
          return worker();
        });
        for (const override of [{ paymentAdapter }, { paymentRailMode: 'test' }, { taxLifecycle }]) {
          await mounted(() => runScheduledRenewal(connection.href, config, { ...override, taxPosting: false }));
        }
        // Even a disappearing override must not borrow the store's permission.
        let reads = 0;
        await mounted(() => runScheduledRenewal(connection.href, config, {
          get paymentRailMode() { return ++reads === 1 ? 'test' : undefined; },
          taxPosting: false,
        }));
        expect(checks).toBe(0);
        expect(await state()).toMatchObject({ state: 'waiting', versions: 0 });
        expect(cancelled.size).toBe(0);
        expect(attempts).toHaveLength(2);
      }
      const { reviewFor, renewalReview }: typeof import('../../examples/neutral-store/host/renewal-review.js') =
        await installed('host/renewal-review.ts');
      if (interruption === 'pagination' || interruption === 'conflict') {
        await job();
        expect(await state()).toMatchObject({ held: true, state: 'waiting', versions: 0 });
        await job();
        expect(cancelled.size).toBe(0);
        expect(attempts).toHaveLength(2);
        return;
      }
      if (interruption === 'uncertain' || interruption === 'cancel' || interruption === 'identity') {
        let reads = 0;
        const port: PaymentAdapter['readbackPort'] = paymentAdapter.readbackPort;
        const close = port.closeDeclinedRenewal!;
        port.closeDeclinedRenewal = async input => {
          reads++;
          return interruption === 'uncertain' ? 'unknown' : close(input);
        };
        await job();
        expect(reads).toBe(1);
        expect(attempts).toHaveLength(2);
        if (interruption !== 'uncertain') expect(cancelled.size).toBe(1);
        else expect(cancelled.size).toBe(0);
        expect(await state()).toMatchObject({held:true, state:'waiting', versions:0});
        for (const enabled of [true,false]) {
          config.renewal.usSaleRetry = enabled;
          await job();
          const shared = (await runtime!.query(`${renewalReview(false,72,true,enabled)} SELECT * FROM cases WHERE obligation_id=$1`,[row.id])).rows.map(reviewFor);
          expect(shared[0].sale).toMatchObject({ collection:'unconfirmed', reason:'payment_unconfirmed', action:'reconcile' });
          expect((await orderEvidence(runtime, config, orderRef)).saleReviews[0]).toMatchObject({collection:'unconfirmed',action:'reconcile'});
          expect((await runtime!.query("SELECT public.subscription_retry_decision($1,clock_timestamp())->>'route' AS route",[row.id])).rows[0].route).toBe('reconcile');
        }
        expect(reads).toBe(1);
        expect(attempts).toHaveLength(2);
        return;
      }
      // The first worker loses authority as soon as the successor is
      // durable. No in-memory admission or tax cache survives its restart.
      saleOwner.authorized = async () => (await state()).versions === 0;
      await job();
      expect(await state()).toMatchObject({ state: 'waiting', versions: 1, status: 'pending', case_id: null });
      expect(attempts).toHaveLength(2);
      expect(cancelled.size).toBe(1);
      expect(taxLifecycle.stats().commits).toBe(0);
      taxLifecycle = boot();
      saleOwner.authorized = async () => true;
      saleOwner.revision = 'different-policy';
      await job();
      expect(attempts).toHaveLength(2);
      saleOwner.revision = 'local-1';
      if (interruption === 'takeover') {
        // Expire the original lease after the provider marker commits.
        // Another worker can claim readback, never the right to send.
        let claimed = false;
        saleOwner.authorized = async () => {
          if (!claimed) {
            const expired = await installer!.query(`UPDATE public.subscription_retry_readback_leases l
              SET available_at=clock_timestamp()-interval '1 second'
              FROM public.subscription_retry_obligations o JOIN public.payment_provider_attempts a
                ON a.settlement_intent_id=o.settlement_intent_id AND a.status='created'
              WHERE l.obligation_id=$1 AND o.id=l.obligation_id AND o.state='prepared'
              RETURNING l.attempt_sequence`, [row.id]);
            if (expired.rowCount) {
              const next = await runtime!.query('SELECT public.subscription_retry_job_claim_readback($1,$2,clock_timestamp()) AS deadline',
                [row.id, expired.rows[0].attempt_sequence]);
              claimed = !!next.rows[0].deadline;
            }
          }
          return true;
        };
        await job();
        expect(claimed).toBe(true);
        expect(await state()).toMatchObject({ state: 'prepared', versions: 1, status: 'pending' });
        await installer!.query(`UPDATE public.subscription_retry_readback_leases SET available_at=clock_timestamp()-interval '1 second'
          WHERE obligation_id=$1`, [row.id]);
        await job();
        expect(attempts).toHaveLength(2);
        expect((await installer!.query("SELECT renewal_retry ? 'dispatches' AS sent FROM public.tax_transactions WHERE order_id=$1",
          [row.order_id])).rows).toEqual([{ sent: false }]);
        return;
      }
      const beforeSend = await captureStoreJourney(installer!, 'pre-send');
      const retry = await job();
      expect({ state: await state(), retry: retry.retries, calls: attempts.length, cancelled: cancelled.size }).toMatchObject({
        state: { state: 'prepared', versions: 1, status: 'pending', case_id: null }, calls: 3, cancelled: 1,
      });
      const paid = attempts[2]!;
      expect(paid.payment_method).toBe(attempts[1]!.payment_method);
      expect(paid.amount).toBe(attempts[1]!.amount);
      expect(paid.key).toMatch(/^sale-retry:/u);
      // A signed provider clock has one-second resolution. Confirm on
      // the next tick to prove capture after calculation without rounding.
      await new Promise(resolve => setTimeout(resolve, 1010 - Date.now() % 1000));
      const beforeSettlement = await captureStoreJourney(installer!, 'pre-settlement');
      const confirm = paymentEvent(paid);
      // The old webhook process has only an offline tax table. It cannot
      // report the verified sale and must retain the payment for the worker.
      expect(await confirm()).toMatchObject({ status: 503 });
      expect(await state()).toMatchObject({ state: 'recovered', versions: 1, status: 'pending', case_id: null });
      expect((await runtime!.query("SELECT public.renewal_sale_capture($1)->>'kind' AS kind",[row.order_id])).rows)
        .toEqual([{ kind: 'verified' }]);
      const review = async () => (await runtime!.query(`${renewalReview(false, 72, true)}
        SELECT * FROM cases WHERE obligation_id=$1`,[row.id])).rows.map(reviewFor);
      const [received] = await review();
      expect(received).toMatchObject({ sale: { collection: 'received', action: 'review_tax' } });
      const report = await orderEvidence(runtime, config, orderRef);
      expect(report.saleReviews).toEqual([{ operationId: received.operationId, ...received.sale, observedAt: expect.any(String) }]);
      expect(JSON.stringify(report.saleReviews)).not.toContain(paid.id);
      const careRevision = !interruption ? await verifyPanels() : undefined;
      const { createTaxPosting } = await installed('host/tax-transactions.ts');
      const other = createTaxPosting({ pool: runtime, taxLifecycle: boot('different-installation'), includeSubscriptions: true });
      await expect(other.postPaidOrder(paid.metadata.paymentIntentId)).rejects.toThrow(/^tax_transaction_capture_review$/);
      expect(await state()).toMatchObject({ status: 'pending' });
      expect(taxClient.stats()).toEqual({ commits: 0, reversals: 0 });
      expect(await orderEvidence(runtime, { ...config, id: 'foreign' }, orderRef)).toBeNull();
      if (!interruption) {
        // A new address for the next parcel cannot change the paid order being reported.
        expect(careRevision).toMatch(/^[a-f0-9]{64}$/);
        const change = await bindings.actions['subscription.address']({
          subscriptionRef: sub, careRevision, recipientName: 'Example Buyer', phone: input.phone,
          line1: '2 Market Street', city: 'New York', postalCode: '10001', countryCode: 'US', subdivisionCode: 'NY',
        }, { config, actor: { ...actor, principalRef, customerRef }, commandKey: randomUUID() });
        expect(change).toMatchObject({ ok: true, value: { appliesFrom: 'next_parcel', replayed: false } });
        const { original, future } = (await runtime!.query(`SELECT
          public.commerce_read_destination('order', $1::uuid) AS original,
          public.commerce_read_destination('subscription', $2::uuid) AS future`, [row.order_id, sub])).rows[0];
        expect(original.address).toMatchObject({ line1: input.line1, postalCode: input.postalCode });
        expect(future.address).toMatchObject({ line1: '2 Market Street', postalCode: '10001' });
        expect(future.destinationId).not.toBe(original.destinationId);
      }
      taxLifecycle = boot();
      await directJob();
      expect(await state()).toMatchObject({ state: 'recovered', status: 'committed' });
      expect(taxClient.stats()).toEqual({ commits: 1, reversals: 0 });
      expect(await review()).toEqual([]);
      expect((await orderEvidence(runtime, config, orderRef)).saleReviews).toEqual([]);
      expect(await confirm()).toMatchObject({ status: 200 });
      expect(await confirm()).toMatchObject({ status: 200 });
      await directJob();
      expect(await state()).toMatchObject({ state: 'recovered', versions: 1, status: 'committed', case_id: null });
      expect(attempts).toHaveLength(3);
      expect(taxLifecycle.stats().commits).toBe(1);
      // Consume the same applied payment fact twice through the normal
      // fulfillment port. A scheduler run does not drive the parcel worker.
      const { createPostgresPaidFulfillmentHandoffStore } = require('@openlup/platform/fulfillment') as typeof import('@openlup/platform/fulfillment');
      await installer!.query("INSERT INTO public.fulfillment_ports(port_key,provider_type,routable) VALUES('sale-proof','simulator',true)");
      const events = (await installer!.query(`SELECT source_event_id FROM public.payment_truth_events
        WHERE settlement_intent_id=$1 AND outcome='captured'
          AND public.payment_truth_readback(id,true)#>>'{event,applicationStatus}'='applied'`, [paid.metadata.paymentIntentId])).rows;
      expect(events).toHaveLength(1);
      const handoff = createPostgresPaidFulfillmentHandoffStore(runtime!, 'sale-proof');
      const delivery = { requestKey: 'sale-paid:' + row.order_id, orderRef: row.order_id, paidFactRef: events[0].source_event_id };
      const firstDelivery = await handoff.ensureObligation(delivery);
      expect(firstDelivery).toEqual({ fulfillmentRef: expect.any(String), replayed: false });
      expect(await handoff.ensureObligation(delivery)).toEqual({ ...firstDelivery, replayed: true });
      const effects = await installer!.query(`SELECT
        (SELECT count(*)::int FROM public.payment_truth_events e WHERE e.settlement_intent_id=o.settlement_intent_id
          AND e.state='settled' AND e.outcome='captured') captures,
        (SELECT count(*)::int FROM public.subscription_retry_receipts r WHERE r.obligation_id=o.id AND r.kind='recovery') settlements,
        (SELECT count(*)::int FROM public.subscription_cycles sc WHERE sc.subscription_id=o.subscription_id AND sc.status='paid') paid_cycles,
        (SELECT count(*)::int FROM public.fulfillment_paid_handoffs h WHERE h.order_id=o.order_id) handoffs,
        (SELECT count(*)::int FROM public.fulfillment_shipments s WHERE s.order_id=o.order_id) shipments
        FROM public.subscription_retry_obligations o WHERE o.id=$1`, [row.id]);
      expect(effects.rows).toEqual([{ captures: 1, settlements: 1, paid_cycles: 2, handoffs: 1, shipments: 1 }]);
      // Restore real packets after the original store sent and settled.
      for (const [name, packet] of [['before_send', beforeSend], ['before_settlement', beforeSettlement]] as const) {
        await bootstrap!.query(`CREATE DATABASE ${name} TEMPLATE recovery OWNER starter_install`);
        const copy = connectCopy(connection.href, name);
        try {
          const freshTarget = await captureStoreJourney(copy.owner, 'destination');
          const restore = () => restoreConnectedNativeStore({ owner: copy.owner, installation: selection, packet, freshTarget });
          expect(await restore()).toMatchObject({ replayed: false });
          expect(await restore()).toMatchObject({ replayed: true });
          const snapshot = async () => (await copy.owner.query(`SELECT o.state, t.renewal_retry ? 'held' AS held,
            t.renewal_retry#>>'{versions,0,generation}' AS generation, t.status, o.attempt_sequence
            FROM public.subscription_retry_obligations o JOIN public.tax_transactions t ON t.order_id=o.order_id WHERE o.id=$1`, [row.id])).rows[0];
          const saved = await snapshot();
          expect(saved).toMatchObject({ state: name === 'before_send' ? 'waiting' : 'prepared', status: 'pending', generation: paid.key.slice('sale-retry:'.length) });
          await copy.owner.query(`COMMENT ON DATABASE ${name} IS 'openlup-neutral-store-demo-v1'`);
          expect((await copy.owner.query('SELECT FROM public.payment_capture_time_test_qualification')).rowCount).toBe(0);
          await copy.owner.query('INSERT INTO public.payment_capture_time_test_qualification VALUES (true, now(), $1, $2, $3)',
            [providerKind, 'signed_webhook', ownAccountRef]);
          const restart = () => runScheduledRenewal(copy.runtimeUrl, config, { paymentAdapter, paymentRailMode: 'test',
            capture: createPrivateCapture(join(scratch, name)), diagnostics: true, saleOwner, taxLifecycle: boot() });
          await restart();
          await restart();
          expect(await snapshot()).toMatchObject({ state: saved.state, generation: saved.generation, attempt_sequence:saved.attempt_sequence, status:'pending' });
          expect(attempts).toHaveLength(3);
          expect(cancelled.size).toBe(1);
          expect(taxClient.stats()).toEqual({ commits: 1, reversals: 0 });
        } finally {
          await Promise.all([copy.owner.end(), copy.runtime.end()]);
          await bootstrap!.query(`DROP DATABASE ${name}`);
        }
      }
      // A fresh webhook worker has no cached sale. Resolve the committed
      // transaction and the successor allocation before reversing it.
      config.renewal.usSaleRetry = false;
      const afterRestart = boot();
      // A cumulative amount is not proof of the refunded positions.
      expect(await paymentEvent(paid, false, { refund: true })()).toMatchObject({ status: 503 });
      expect(await state()).toMatchObject({ status: 'committed' });
      expect(taxClient.stats()).toEqual({ commits: 1, reversals: 0 });
      // Exercise the fiscal consumer independently with a controlled full
      // refund receipt. It cannot issue or approve a money refund.
      const posting = createTaxPosting({ pool: runtime, taxLifecycle: afterRestart, includeSubscriptions: true });
      const operationId = randomUUID();
      const receipt = { orderId: row.order_id, refundKind: 'full', operationId,
        refundEvidenceRef: 'refund:' + operationId, occurredAt: new Date().toISOString() };
      const offline = createTaxPosting({ pool: runtime, taxLifecycle: createUsTaxLifecycleBridge({ config }), includeSubscriptions: true });
      for (const invalid of [other, offline]) {
        await expect(invalid.refund(receipt)).rejects.toThrow('tax_transaction_capture_review');
        expect(await state()).toMatchObject({ status: 'committed' });
        expect(taxClient.stats()).toEqual({ commits: 1, reversals: 0 });
      }
      await posting.refund(receipt);
      await posting.refund(receipt);
      expect(await state()).toMatchObject({ state: 'recovered', versions: 1, status: 'reversed' });
      expect(taxClient.stats()).toEqual({ commits: 1, reversals: 1 });
      expect(attempts).toHaveLength(3);
      return;
    }
    if (scenario === 'retry') {
      // The service binds eligibility before the first payment. Install a test-only hook
      // at this boundary to exercise the database without enabling a worker.
      await makeDue(3);
      const policy = { digest: 'c'.repeat(64), captureMs: 2000, postingMs: 4000, maxAgeHours: 48, leaseSeconds: 120, probeLimit: 3 };
      await installer!.query(`CREATE FUNCTION public.fixture_enroll() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
        DECLARE b jsonb; BEGIN
          IF NOT EXISTS (SELECT FROM public.payment_provider_states
            WHERE id=NEW.settlement_intent_id AND subscription_id='${sub}'::uuid) THEN RETURN NEW; END IF;
          b:=public.renewal_sale_binding(NEW.settlement_intent_id,true);
          IF b IS NULL THEN RAISE EXCEPTION 'missing fixture binding'; END IF;
          IF public.renewal_sale_retry(NEW.settlement_intent_id,'enroll',jsonb_build_object(
            'paymentScope',b->'scope','taxScope',b->'taxScope','policy','${JSON.stringify(policy)}'::jsonb)) IS NULL THEN
            RAISE EXCEPTION 'fixture admission blocked';
          END IF;
          RETURN NEW;
        END; $$;
        CREATE TRIGGER fixture_enroll BEFORE INSERT ON public.payment_provider_attempts
          FOR EACH ROW EXECUTE FUNCTION public.fixture_enroll();`);
      decline = true;
      try {
        expect((await run(Date.now())).renewals).toContainEqual(expect.objectContaining({ subscriptionId: sub, status: 'refused' }));
      } finally {
        await installer!.query('DROP TRIGGER fixture_enroll ON public.payment_provider_attempts; DROP FUNCTION public.fixture_enroll()');
      }
      const manualReview = await verifyManualReview(sub);
      const row = manualReview[0];
      const intent = row.settlement_intent_id;
      const saleAction = async (action: string, input: object = {}) => (await runtime!.query(
        'SELECT public.renewal_sale_retry($1,$2,$3) AS data', [intent, action, { digest: policy.digest, ...input }])).rows[0].data;
      expect(await saleAction('read')).toMatchObject({ policy, versions: [] });
      expect((await runtime!.query('SELECT public.renewal_sale_capture($1) IS NULL AS original',
        [row.order_id])).rows).toEqual([{ original: true }]);
      // The normal settlement pass asks again before the 24-hour retry.
      // Its corroborating answer must not replace the original refusal.
      decline = false;
      await run(Date.now() + 2 * 3600_000);
      const followup = await installer!.query(`SELECT provider_status,payload FROM public.payment_provider_reconciliation_runs
        WHERE payment_intent_id=$1 AND payload->>'source'='renewal_payment_settle'`, [intent]);
      expect(followup.rows).toEqual([{ provider_status: 'refused', payload: { source: 'renewal_payment_settle',
        complete: true, payments: [{ reference: attempts[1]!.id, state: 'refused', failureClass: 'soft_retryable' }] } }]);
      expect(attempts).toHaveLength(2);
      expect(await saleAction('claim')).toBeNull();
      // A late success is a different payment when this attempt already
      // has a canonical provider reference, not just a declined reply.
      await installer!.query(`UPDATE public.payment_provider_attempts SET provider_attempt_id=response_payload->>'providerAttemptId'
        WHERE settlement_intent_id=$1 AND provider_attempt_id IS NULL`, [intent]);
      // Advance the clock of the synthetic receipt and timer together. A future caller
      // timestamp alone could not move either of them in verifyManualReview above.
      await installer!.query(`WITH due AS (UPDATE public.subscription_retry_obligations SET next_retry_at=clock_timestamp()-interval '1 second'
        WHERE id=$1 RETURNING id,next_retry_at)
        UPDATE public.subscription_retry_receipts r SET result=jsonb_set(result,'{next_retry_at}',to_jsonb(due.next_retry_at))
        FROM due WHERE r.obligation_id=due.id AND r.kind='failure'`,[row.id]);
      expect(await saleAction('claim',{ digest:'f'.repeat(64) })).toBeNull();
      const check = await runtime!.connect();
      try {
        await check.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
        const read = await check.query('SELECT public.subscription_retry_decision($1,clock_timestamp()) data',[row.id]);
        expect(read.rows[0].data.route).toBe('manual');
        expect(read.rows[0].data).not.toHaveProperty('saleRetry');
      } finally { await check.query('ROLLBACK'); check.release(); }
      const schedule = await installer!.connect();
      try {
        await schedule.query('BEGIN');
        await schedule.query("UPDATE public.subscriptions SET next_cycle_at=next_cycle_at+interval '1 day' WHERE id=$1", [sub]);
        const deferred = await schedule.query("SELECT public.renewal_sale_retry($1,'claim',$2) data",[intent, {digest:policy.digest}]);
        expect(deferred.rows[0].data).toBeNull();
      } finally { await schedule.query('ROLLBACK'); schedule.release(); }
      const alignment = async () => (await installer!.query(`SELECT
        (SELECT jsonb_agg(r ORDER BY r.id) FROM public.subscription_delivery_alignment_admission_receipts r WHERE r.subscription_id=$1) receipts,
        (SELECT jsonb_agg(c ORDER BY c.id) FROM public.subscription_delivery_alignment_cases c WHERE c.subscription_id=$1) cases`,[sub])).rows;
      const beforeRetry = await alignment();
      // An accelerated retry still needs a later whole fiscal second.
      await new Promise(resolve => setTimeout(resolve, 1010 - Date.now() % 1000));
      const answer = { reference: attempts[1]!.id, state: 'refused', failureClass: 'soft_retryable' };
      const observer = await installer!.connect();
      try {
        await observer.query('BEGIN');
        // The operator can observe an unfinished payment before the
        // definitive refusal. The provider label alone still says failed.
        const pending = { source: 'operator_renewal_payment', operator: 'test', reason: 'check',
          renewalOperationId: row.renewal_operation_id, providerPaymentRef: answer.reference,
          result: 'failed', stored: 'pending', providerOccurredAt: null,
          observedMoney: { amountMinor: Number(row.amount), currency: 'USD' } };
        const reports = [[], [answer, answer], [{ ...answer, reference: 'pi_unknown' }],
          [{ ...answer, state: 'unfinished' }], [answer, { ...answer, state: 'unnamed' }], null];
        for (const payload of [pending, {}, { normalizedStatus: 'failed', stored: 'pending' },
          { source: 'renewal_payment_settle', payments: [answer] },
          { source: 'renewal_payment_settle', complete: false, payments: [answer] },
          ...['hard_do_not_retry', 'soft_retry_delayed', 'indeterminate'].map(failureClass =>
            ({ source: 'renewal_payment_settle', complete: true, payments: [{ ...answer, failureClass }] })),
          ...reports.map(payments => ({ source: 'renewal_payment_settle', complete: true, payments }))]) {
          await observer.query('SAVEPOINT observation');
          const scheduled = 'payments' in payload;
          await observer.query(`SELECT public.commerce_payment_control_record_reconciliation(
            $2,provider,$3,$1,id,$4,$5,'observed',clock_timestamp()-interval '3 hours',$6::jsonb)
            FROM public.payment_provider_attempts WHERE settlement_intent_id=$1`,
          [intent, randomUUID(), scheduled ? null : answer.reference, scheduled ? 'failed' : 'processing',
            scheduled ? 'refused' : 'failed', payload]);
          const blocked = await observer.query("SELECT public.renewal_sale_retry($1,'claim',$2) data", [intent, { digest: policy.digest }]);
          const decision = await observer.query('SELECT public.subscription_retry_decision($1,clock_timestamp()) data',[row.id]);
          expect(decision.rows[0].data).toEqual({ route: 'reconcile', reconcileReason: 'payment_outcome_unconfirmed' });
          expect(blocked.rows[0].data).toBeNull();
          await observer.query('ROLLBACK TO observation');
        }
      } finally { await observer.query('ROLLBACK'); observer.release(); }
      // A reference without both local links is ambiguous. A legacy failed
      // read also lost the distinction between unfinished and final.
      const linked = await installer!.connect();
      try {
        await linked.query('BEGIN');
        for (const shape of ['attempt', 'remote', 'event', 'legacy', 'unfinished', 'final']) {
          await linked.query('SAVEPOINT fact');
          if (shape === 'event') {
            await linked.query(`INSERT INTO public.payment_provider_attempt_evidence
              (provider,provider_event_id,event_type,provider_payment_id,signature_verified)
              SELECT provider,$2,'payment.requires_action',$3,true FROM public.payment_provider_attempts
              WHERE settlement_intent_id=$1`, [intent, randomUUID(), answer.reference]);
          } else {
            await linked.query(`SELECT public.commerce_payment_control_record_reconciliation(
              'provider-read:'||a.id||':'||$2,a.provider,$3,
              CASE WHEN $4 IN ('attempt','remote') THEN NULL ELSE a.settlement_intent_id END,
              CASE WHEN $4='remote' THEN NULL ELSE a.id END,'processing',
              CASE WHEN $4 IN ('attempt','remote','unfinished') THEN 'pending' ELSE 'failed' END,'observed',clock_timestamp(),
              jsonb_build_object('observedMoney',jsonb_build_object('amountMinor',a.amount_minor,'currency',a.currency),
                'providerOccurredAt',NULL,'refusal',jsonb_build_object('code',r.input->>'failureClass','hints','["transient"]'::jsonb))
              || CASE WHEN $4='legacy' THEN '{}'::jsonb ELSE jsonb_build_object('final',$4='final') END)
              FROM public.payment_provider_attempts a JOIN public.subscription_retry_receipts r
                ON r.kind='failure' AND r.input->>'paymentAttemptId'=a.id::text
              WHERE a.settlement_intent_id=$1`, [intent, 'b'.repeat(64), answer.reference, shape]);
          }
          if (shape === 'final') break;
          const decision = await linked.query('SELECT public.subscription_retry_decision($1,clock_timestamp()) data',[row.id]);
          expect(decision.rows[0].data, shape).toEqual({ route: 'reconcile', reconcileReason: 'payment_outcome_unconfirmed' });
          const blocked = await linked.query("SELECT public.renewal_sale_retry($1,'claim',$2) data", [intent, { digest: policy.digest }]);
          expect(blocked.rows[0].data, shape).toBeNull();
          await linked.query('ROLLBACK TO fact');
        }
        await linked.query('COMMIT');
      } finally { linked.release(true); }
      const claims = await Promise.all([saleAction('claim'),saleAction('claim')]);
      expect(claims.filter(Boolean)).toHaveLength(1);
      const firstClaim = claims.find(Boolean);
      expect(firstClaim?.claim?.generation).toBeTruthy();
      const expireLease = () => installer!.query(`UPDATE public.tax_transactions
        SET renewal_retry=jsonb_set(renewal_retry,'{claim,leaseUntil}',to_jsonb(now()-interval '1 second')) WHERE order_id=$1`, [row.order_id]);
      await expireLease();
      const { reviewFor, renewalReview } = await installed('host/renewal-review.ts');
      const available = await runtime!.query(`${renewalReview(false, 72, true, true)}
        SELECT * FROM cases WHERE obligation_id=$1`, [row.id]);
      expect(reviewFor(available.rows[0]).sale).toMatchObject({ action:'verify', actor:'worker' });
      const { claim } = await saleAction('claim');
      expect(claim.taxDate).toBe(firstClaim.claim.taxDate);
      expect(claim.generation).not.toBe(firstClaim.claim.generation);
      expect(await saleAction('check', {generation:firstClaim.claim.generation})).toBeNull();
      const budget = await installer!.connect();
      try {
        await budget.query('BEGIN');
        const takeover = async () => {
          await budget.query(`UPDATE public.tax_transactions
            SET renewal_retry=jsonb_set(renewal_retry,'{claim,leaseUntil}',to_jsonb(now()-interval '1 second')) WHERE order_id=$1`, [row.order_id]);
          return (await budget.query("SELECT public.renewal_sale_retry($1,'claim',$2) data", [intent, { digest: policy.digest }])).rows[0].data;
        };
        expect((await takeover()).claim).toMatchObject({ taxDate: claim.taxDate, tries: policy.probeLimit });
        expect(await takeover()).toBeNull();
        const stopped = await budget.query('SELECT renewal_retry FROM public.tax_transactions WHERE order_id=$1', [row.order_id]);
        expect(stopped.rows[0].renewal_retry).toMatchObject({ held: true, claim: { taxDate: claim.taxDate }, versions: [] });
      } finally { await budget.query('ROLLBACK'); budget.release(); }
      const { generation, predecessor, taxDate } = claim;
      expect(await saleAction('claim')).toBeNull();
      expect(await saleAction('check', {generation: randomUUID()})).toBeNull();
      expect((await saleAction('check', {generation})).claim).toEqual(claim);
      // Preserve the caller's planner policy, including for the next statement
      // on the same connection. No timing threshold depends on runner speed.
      const probe = await installer!.connect();
      try {
        await probe.query('BEGIN');
        for (const jit of ['on', 'off']) {
          await probe.query("SELECT set_config('jit',$1,true)", [jit]);
          const result = await probe.query(`SELECT public.tax_calculation_read_probe_v1(t.tax_calculation_id,$2)->'result'->>'kind' kind
            FROM public.tax_transactions t WHERE t.order_id=$1`, [row.order_id, predecessor]);
          expect(result.rows).toEqual([{ kind: 'final' }]);
          expect((await probe.query('SHOW jit')).rows).toEqual([{ jit }]);
        }
      } finally { await probe.query('ROLLBACK'); probe.release(); }
      const source = (await installer!.query(`SELECT public.tax_calculation_read_probe_v1(t.tax_calculation_id,$2) x,
        o.operation_fingerprint as fingerprint, a.request_payload payload, a.provider
        FROM public.tax_transactions t JOIN public.subscription_retry_obligations o ON o.order_id=t.order_id
        JOIN public.payment_provider_attempts a ON a.settlement_intent_id=o.settlement_intent_id WHERE t.order_id=$1`,
      [row.order_id, predecessor])).rows[0];
      const { result } = source.x;
      const postBefore = new Date(Date.now()+3600000).toISOString();
      // The adapter and the trusted server own verification. Simulate their attested
      // output here so these calls test only the locked state transitions.
      const proof = { generation, predecessor, closeDigest: 'd'.repeat(64), proofDigest: 'e'.repeat(64),
        captureBefore: new Date(Date.now()+300000).toISOString(), postBefore,
        result: { ...result, evidenceDigest:'b'.repeat(64), evidence: { ...result.evidence,
          calculationRef: 'taxcalc_fresh', inputDigest: 'a'.repeat(64), taxDate, calculatedAt: taxDate, expiresAt: postBefore } } };
      expect(await saleAction('bind', { generation: randomUUID(), proof })).toBeNull();
      expect(await saleAction('bind', { generation, proof:{...proof,predecessor:'0'.repeat(64)} })).toBeNull();
      for (const change of [{ inputDigest: result.evidence.inputDigest }, { requestKey: 'replacement' },
        { address: 'should-not-be-saved' }, { calculationRef: result.evidence.calculationRef }]) {
        const conflict = { ...proof, result: { ...proof.result, evidence: { ...proof.result.evidence, ...change } } };
        expect(await saleAction('bind', { generation, proof: conflict })).toBeNull();
      }
      const lateProof = {...proof, captureBefore: new Date().toISOString()};
      await expect(saleAction('bind', { generation, proof:lateProof })).rejects.toThrow('renewal_sale_retry_window_closed');
      expect((await saleAction('read')).versions).toEqual([]);
      const bind = () => saleAction('bind', { generation, proof });
      const winners = await Promise.all([bind(), bind()]);
      expect(winners[0]?.versions).toHaveLength(1);
      expect(winners[0]).toEqual(winners[1]);
      expect(await saleAction('bind', { generation, proof:{...proof,closeDigest:'0'.repeat(64)} })).toBeNull();
      const list = async (population: string) => (await runtime!.query("SELECT id FROM public.subscription_retry_job_candidates(clock_timestamp(),20,$1) WHERE id=$2", [population,row.id])).rowCount;
      expect(await list('native')).toBe(0);
      expect(await list('sale-retry:'+policy.digest)).toBe(1);
      const key = 'sale-retry:' + generation;
      const prepareInput = { idempotencyKey: key, providerIdempotencyKey: key,
        providerRequestFingerprint: source.fingerprint, paymentIntentId: intent, orderRef: row.order_id,
        amountMinor: Number(row.amount), currency: row.currency, paymentMethodRef: row.method };
      const prepare = async (attemptKey = key) => (await runtime!.query(
        'SELECT public.subscription_retry_prepare($1,$2,$3,clock_timestamp()) data',
        [row.renewal_operation_id, attemptKey, { ...prepareInput, idempotencyKey: attemptKey, providerIdempotencyKey: attemptKey }])).rows[0].data;
      await expect(runtime!.query('SELECT public.subscription_retry_prepare($1,$2,$3,clock_timestamp())',
        [row.renewal_operation_id,randomUUID(),prepareInput])).rejects.toThrow('subscription_retry_recovery_not_authorized');
      // Exercise the installed operator recorder. Roll back each observation
      // so a definitive replay and the winner below start from the same sale.
      const { composePortablePaymentRail } = await installed('host/portable-rail-composition.ts');
      const compose = (tx: PoolClient, adapter = paymentAdapter) => composePortablePaymentRail({
        enabled: true, adapter, mode: 'test', now: () => new Date().toISOString(),
        // The rail normally commits its review independently of the generic
        // ingestion, which refuses a different payment on the same intent.
        executor: { async query(sql: string, values?: unknown[]) {
          await tx.query('SAVEPOINT statement');
          try { return await tx.query(sql, values); }
          catch (error) { await tx.query('ROLLBACK TO statement'); throw error; }
          finally { await tx.query('RELEASE statement'); }
        } },
        withTransaction: (work: (db: PoolClient) => Promise<unknown>) => work(tx),
        failureTemplate: 'dunning', recoveredTemplate: 'recovered', recoveryPath: '/recover', retry: {} });
      const extraId = 'pi_' + randomUUID().replaceAll('-', '');
      const secondPayment = async (tx: PoolClient) => {
        const extra = { ...attempts[1]!, id: extraId };
        const received = await paymentEvent(extra, false, { account: ownAccountRef })({ ...bindings, paymentWebhook: compose(tx).paymentRail.ingress });
        const reviews = await tx.query(`SELECT payload FROM public.subscription_events
          WHERE subscription_id=$1 AND event_type='subscription.renewal_payment_review'`, [sub]);
        expect(received.status).toBe(503);
        expect(reviews.rows).toMatchObject([{ payload: { renewalOperationId: row.renewal_operation_id, providerPaymentRef: extra.id } }]);
      };
      const uncertainty = await installer!.connect();
      try {
        await uncertainty.query('BEGIN');
        const args = { digest: policy.digest, generation, unconfirmed: true };
        for (const act of ['hold', 'disable']) {
          await uncertainty.query('SELECT public.renewal_sale_retry($1,$2,$3)', [intent, act, args]);
          expect((await uncertainty.query('SELECT public.subscription_retry_decision($1,clock_timestamp()) data', [row.id])).rows[0].data)
            .toEqual({ route: 'reconcile', reconcileReason: 'payment_outcome_unconfirmed' });
        }
      } finally { await uncertainty.query('ROLLBACK'); uncertainty.release(); }
      const afterTaxChange = async (check: (client: PoolClient) => Promise<void>) => {
        const changed = await installer!.connect();
        try {
          await changed.query('BEGIN');
          await changed.query('SAVEPOINT state_change');
          await changed.query(`INSERT INTO public.subscription_events(subscription_id,event_type,idempotency_key,payload,occurred_at)
            SELECT subscription_id,'subscription.destination_subdivision_updated',$2,
              jsonb_build_object('futureDestinationId',cycle_snapshot#>>'{orderSnapshot,shippingAddressRef}','subdivisionCode','NY'),
              clock_timestamp() FROM public.subscription_retry_obligations WHERE id=$1`, [row.id, randomUUID()]);
          await check(changed);
          await changed.query('ROLLBACK TO state_change');
          await changed.query(`SELECT public.tax_coverage_append_v1(jsonb_build_object(
            'installationRef',installation_ref,'accountRef',account_ref,'expectedRevision', revision,'actorRef','test',
            'coverage',jsonb_set(coverage,'{revision}',to_jsonb('changed'::text))))
            FROM public.tax_coverage_read_v1($1,$2)`, [cfg.installationRef, ownAccountRef]);
          await check(changed);
        } finally { await changed.query('ROLLBACK'); changed.release(); }
      };
      await afterTaxChange(async client => {
        await expect(client.query('SELECT public.subscription_retry_prepare($1,$2,$3,clock_timestamp())',
          [row.renewal_operation_id, key, prepareInput])).rejects.toThrow('subscription_retry_recovery_not_authorized');
      });
      const journal = await installer!.connect();
      try {
        await journal.query('BEGIN');
        await secondPayment(journal);
        for (const reference of ['pi_unrelated', extraId]) {
          await journal.query(`INSERT INTO public.subscription_events(subscription_id,event_type,idempotency_key,payload,occurred_at)
            VALUES($1,'subscription.renewal_payment_returned',$2,$3,clock_timestamp())`,
          [sub, 'renewal-payment-returned:' + row.renewal_operation_id + ':' + reference,
            { renewalOperationId: row.renewal_operation_id, provider: source.provider, providerPaymentRef: reference,
              amountMinor: Number(row.amount), currency: 'USD' }]);
          const decision = (await journal.query('SELECT public.subscription_retry_decision($1,clock_timestamp()) data',[row.id])).rows[0].data;
          if (reference === extraId) expect(decision.saleRetry?.step).toBe('bound');
          else {
            expect(decision).toEqual({ route: 'reconcile', reconcileReason: 'payment_outcome_unconfirmed' });
            await journal.query('SAVEPOINT blocked');
            await expect(journal.query('SELECT public.subscription_retry_prepare($1,$2,$3,clock_timestamp())',
              [row.renewal_operation_id, key, prepareInput])).rejects.toThrow('subscription_retry_recovery_not_authorized');
            await journal.query('ROLLBACK TO blocked');
          }
        }
      } finally { await journal.query('ROLLBACK'); journal.release(); }
      for (const kind of ['pending', 'hard', 'soft', 'stale', 'alias']) {
        const tx = await installer!.connect();
        try {
          await tx.query('BEGIN');
          if (kind === 'alias') await tx.query("UPDATE public.payment_provider_attempts SET provider_session_id='pi_session' WHERE settlement_intent_id=$1", [intent]);
          const adapter = { ...paymentAdapter, readbackPort: { ...paymentAdapter.readbackPort,
            async readPayment(request: { identity: object; expectedMoney: object; purpose: string }) {
              if (kind === 'stale') await tx.query('SELECT public.subscription_retry_prepare($1,$2,$3,clock_timestamp())',
                [row.renewal_operation_id, key, prepareInput]);
              return { ...request, kind: kind === 'pending' || kind === 'alias' ? 'pending' : 'failed', providerOccurredAt: null, intentRef: kind === 'alias' ? undefined : intent,
                observedMoney: { amountMinor: Number(row.amount), currency: 'USD' },
                refusal: kind === 'hard' ? { code: 'hard_do_not_retry', hints: [] } : { code: 'soft_retryable', hints: ['transient'] } };
            } } };
          const operator = compose(tx, adapter);
          const outcome = await operator.recordProviderPayment({ operationId: row.renewal_operation_id,
            providerPaymentRef: kind === 'alias' ? 'pi_session' : answer.reference, operator: 'test', reason: 'verify observation' });
          const audits = await tx.query(`SELECT r.provider_status FROM public.payment_provider_reconciliation_runs r
            JOIN public.payment_provider_attempts a ON a.id=r.payment_attempt_id AND a.settlement_intent_id=r.payment_intent_id
            WHERE r.payment_intent_id=$1 AND r.payload->>'source'='operator_renewal_payment'`, [intent]);
          if (kind === 'soft') {
            expect(outcome).toMatchObject({ kind: 'recorded', replayed: true, result: 'failed' });
            expect(audits.rows).toEqual([]);
          } else {
            expect(outcome).toMatchObject({ kind: 'refused', reason: kind === 'stale' ? 'renewal_changed'
              : kind === 'alias' ? 'payment_ambiguous' : kind === 'hard' ? 'provider_result_unknown' : 'provider_payment_unfinished' });
            expect(audits.rows).toEqual([{ provider_status: 'unclear' }]);
            const queued = await tx.query('SELECT state FROM public.subscription_retry_job_candidates(clock_timestamp(),20,$1) WHERE id=$2',
              ['sale-retry:' + policy.digest, row.id]);
            // Prepared attempts stay visible for readback, even while held.
            expect(queued.rows, kind).toEqual(kind === 'stale' ? [{ state: 'prepared' }] : []);
            if (kind === 'stale') {
              await expect(tx.query('SELECT public.payment_provider_attempt_prepare($1,$2,$3,$1,$4,$5,$6,$7)',
                [key, intent, source.provider, source.fingerprint, source.payload.providerFlow, row.method, source.payload]))
                .rejects.toThrow('subscription_retry_recovery_not_authorized');
            } else {
              await expect(tx.query('SELECT public.subscription_retry_prepare($1,$2,$3,clock_timestamp())',
                [row.renewal_operation_id, key, prepareInput])).rejects.toThrow('subscription_retry_recovery_not_authorized');
            }
          }
          expect(attempts).toHaveLength(2);
        } finally { await tx.query('ROLLBACK'); tx.release(); }
      }
      const control = await installer!.query('SELECT mode FROM public.subscription_delivery_alignment_control');
      await installer!.query("UPDATE public.subscription_delivery_alignment_control SET mode='protect'");
      try {
        // A second worker may present a lost generation with its own keys.
        // Only the binding winner may execute, even when both arrive together.
        const [first, second] = await Promise.all([
          prepare(), prepare(),
          expect(prepare('sale-retry:' + firstClaim.claim.generation)).rejects
            .toThrow(/subscription_retry_(?:recovery_not_authorized|not_due_or_ambiguous)/u),
        ]);
        const prepares = [first, second];
        expect(prepares.filter(p => p.execute)).toHaveLength(1);
        expect(prepares.filter(p => p.replayed)).toHaveLength(1);
        const marker = async () => (await runtime!.query(`SELECT public.payment_provider_attempt_prepare($1,$2,$3,$1,$4,$5,$6,$7) data`,
          [key, intent, source.provider, source.fingerprint, source.payload.providerFlow, row.method, source.payload])).rows[0].data;
        for (const [flow, payload] of [
          ['setup_reusable_method', source.payload],
          [source.payload.providerFlow, { ...source.payload, providerAccount:{mode:'test',accountRef:'acct_other'} }],
        ]) {
          await expect(runtime!.query('SELECT public.payment_provider_attempt_prepare($1,$2,$3,$1,$4,$5,$6,$7)',
            [key, intent, source.provider, source.fingerprint, flow, row.method, payload])).rejects.toThrow('payment_provider_scope_mismatch');
        }
        // A late signal on the refused payment can invalidate even a
        // prepared retry. Roll back each signal to keep the positive control.
        for (const signal of ['review', 'hard', 'attempt', 'processing', 'payment.requires_action', 'payment.succeeded']) {
          const late = await installer!.connect();
          try {
            await late.query('BEGIN');
            if (signal === 'review') await secondPayment(late);
            else if (signal === 'hard') {
              await late.query(`SELECT public.commerce_payment_control_record_reconciliation(
                $2,provider,NULL,$1,id,'failed','refused','observed',clock_timestamp(),$3)
                FROM public.payment_provider_attempts WHERE settlement_intent_id=$1`,
              [intent, randomUUID(), { source: 'renewal_payment_settle', complete: true,
                payments: [{ ...answer, failureClass: 'hard_do_not_retry' }] }]);
            } else if (signal === 'attempt') {
              await late.query(`SELECT public.commerce_payment_control_record_reconciliation(
                $2,provider,$3,NULL,id,'processing','pending','observed',clock_timestamp(),'{}')
                FROM public.payment_provider_attempts WHERE settlement_intent_id=$1`, [intent, randomUUID(), answer.reference]);
            } else if (signal === 'processing') {
              await late.query(`SELECT public.commerce_payment_control_record_reconciliation(
                $2,provider,NULL,$1,id,'failed','processing','observed',clock_timestamp(),
                jsonb_build_object('source','renewal_payment_settle','payments',jsonb_build_array(
                  jsonb_build_object('reference',coalesce(provider_attempt_id,response_payload->>'providerAttemptId'),'state','processing'))))
                FROM public.payment_provider_attempts WHERE settlement_intent_id=$1`, [intent, randomUUID()]);
            } else {
              await late.query(`INSERT INTO public.payment_provider_attempt_evidence
                (provider,provider_event_id,event_type,settlement_intent_id,payment_attempt_id,signature_verified)
                SELECT provider,$2,$3,$1,id,true FROM public.payment_provider_attempts
                WHERE settlement_intent_id=$1`, [intent, randomUUID(), signal]);
            }
            await expect(late.query('SELECT public.payment_provider_attempt_prepare($1,$2,$3,$1,$4,$5,$6,$7)',
              [key, intent, source.provider, source.fingerprint, source.payload.providerFlow, row.method, source.payload]))
              .rejects.toThrow('subscription_retry_recovery_not_authorized');
          } finally { await late.query('ROLLBACK'); late.release(); }
        }
        const hold = await runtime!.connect();
        try {
          await hold.query('BEGIN');
          await hold.query("SELECT public.renewal_sale_retry($1,'disable',$2)",[intent, {digest: policy.digest}]);
          await expect(hold.query('SELECT public.payment_provider_attempt_prepare($1,$2,$3,$1,$4,$5,$6,$7)',
            [key, intent, source.provider, source.fingerprint, source.payload.providerFlow, row.method, source.payload]))
            .rejects.toThrow('subscription_retry_recovery_not_authorized');
        } finally { await hold.query('ROLLBACK'); hold.release(); }
        // A readback worker can escalate without updating the locked obligation.
        // Wait for the real lock conflict, then let its escalation commit first.
        const holder = await installer!.connect(), sender = await runtime!.connect();
        try {
          const blocker = await postgresBackendPid(holder), waiter = await postgresBackendPid(sender);
          await holder.query('BEGIN');
          const escalation = await holder.query(
            "SELECT public.subscription_retry_job_escalate_prepared($1,$2,clock_timestamp(),'provider_attempt_missing') at_time",
            [row.id, prepares[0].attemptSequence]);
          expect(escalation.rows[0].at_time).not.toBeNull();
          const attempt = sender.query('SELECT public.payment_provider_attempt_prepare($1,$2,$3,$1,$4,$5,$6,$7)',
            [key, intent, source.provider, source.fingerprint, source.payload.providerFlow, row.method, source.payload])
            .then(() => 'sent', (error: Error) => error.message);
          await waitForPostgresBlocker(holder, waiter, blocker);
          await holder.query('COMMIT');
          expect(await attempt).toContain('subscription_retry_recovery_not_authorized');
          expect((await holder.query('SELECT id FROM public.payment_provider_attempts WHERE settlement_intent_id=$1', [intent])).rows).toHaveLength(1);
          // Restore this fixture to the prepared boundary for the uncontested send.
          await holder.query('DELETE FROM public.subscription_retry_prepared_escalations WHERE obligation_id=$1', [row.id]);
          await holder.query('DELETE FROM public.subscription_retry_readback_leases WHERE obligation_id=$1', [row.id]);
        } finally {
          await holder.query('ROLLBACK');
          holder.release();
          sender.release();
        }
        // Observe an actual wait on either side of the marker. Expiry must
        // abort the transaction even if all earlier checks passed.
        for (const lock of ['LOCK TABLE public.identity_privacy_erasures IN SHARE ROW EXCLUSIVE MODE',
          'LOCK TABLE public.payment_provider_transitions IN SHARE MODE']) {
          for (const expires of [true, false]) {
            const owner = await installer!.connect(), writer = await runtime!.connect();
            try {
              const ownerId = await postgresBackendPid(owner), writerId = await postgresBackendPid(writer);
              await writer.query('BEGIN');
              await writer.query("SET LOCAL lock_timeout='10s'");
              await owner.query(`UPDATE public.payment_method_refs SET expires_at=clock_timestamp()+$2::interval
                WHERE id=public.subscription_active_method_id($1)`, [sub, expires ? '2 seconds' : '1 day']);
              await owner.query('BEGIN');
              await owner.query(lock);
              const send = writer.query('SELECT public.payment_provider_attempt_prepare($1,$2,$3,$1,$4,$5,$6,$7)',
                [key, intent, source.provider, source.fingerprint, source.payload.providerFlow, row.method, source.payload])
                .then(() => 'sent', (error: Error) => error.message);
              await waitForPostgresBlocker(owner, writerId, ownerId);
              const chargeable = async () => (await owner.query(
                'SELECT public.subscription_method_chargeable_unattended($1,clock_timestamp()) ok', [sub])).rows[0].ok;
              expect(await chargeable()).toBe(true);
              if (expires) await expect.poll(chargeable, { timeout: 5000 }).toBe(false);
              await owner.query('COMMIT');
              expect(await send).toBe(expires ? 'subscription_retry_recovery_not_authorized' : 'sent');
              // Roll back successful controls to keep the same prepared boundary.
              if (expires) {
                expect((await owner.query('SELECT status FROM public.payment_provider_attempts WHERE settlement_intent_id=$1',
                  [intent])).rows).toEqual([{ status: 'failed' }]);
                expect((await owner.query('SELECT FROM public.payment_provider_receipts WHERE idempotency_key=$1', [key])).rowCount).toBe(0);
              }
            } finally {
              await owner.query('ROLLBACK');
              await writer.query('ROLLBACK');
              owner.release();
              writer.release();
            }
          }
        }
        const markers = await Promise.all([marker(), marker()]);
        expect(markers.map(p => p.paymentAttempt.replayed).sort()).toEqual([false, true]);
        expect(markers[0].paymentAttempt.id).toBe(markers[1].paymentAttempt.id);
        const attempt = markers[0].paymentAttempt.id;
        const lease = (await runtime!.query('SELECT public.subscription_retry_job_claim_readback($1,$2,clock_timestamp())::text AS until',
          [row.id, prepares[0].attemptSequence])).rows[0].until;
        const sendSql = 'SELECT public.renewal_sale_dispatch($1,$2,$3,$4,$5) ok';
        const params = [intent, attempt, generation, policy.digest, lease];
        const send = async () => (await runtime!.query(sendSql, params)).rows[0].ok;
        await afterTaxChange(async client => {
          expect((await client.query(sendSql, params)).rows[0].ok).toBe(false);
        });
        const captured = async () => (await runtime!.query('SELECT public.renewal_sale_capture($1) data',[row.order_id])).rows[0].data;
        expect(await captured()).toEqual({kind:'review'});
        for (const [index, mismatch] of [[1,randomUUID()],[2,randomUUID()],[3,'f'.repeat(64)],[4,new Date(0).toISOString()]] as const) {
          const changed = [...params];
          changed[index] = mismatch;
          expect((await runtime!.query(sendSql, changed)).rows[0].ok).toBe(false);
        }
        const withdrawn = await runtime!.connect();
        try {
          await withdrawn.query('BEGIN');
          await withdrawn.query("SELECT public.renewal_sale_retry($1,'disable',$2)",[intent, {digest: policy.digest}]);
          expect((await withdrawn.query(sendSql, params)).rows[0].ok).toBe(false);
        } finally { await withdrawn.query('ROLLBACK'); withdrawn.release(); }
        const stale = await installer!.connect();
        try {
          await stale.query('BEGIN');
          // A delayed success can reach the rail just before lease expiry.
          // Preserve both fiscal margins through that last possible send.
          for (const field of ['captureBefore', 'postBefore']) {
            await stale.query('SAVEPOINT short_window');
            await stale.query(`UPDATE public.tax_transactions
              SET renewal_retry=jsonb_set(renewal_retry,ARRAY['versions','0',$2],to_jsonb($3::timestamptz))
              WHERE order_id=$1`, [row.order_id, field, lease]);
            expect((await stale.query(sendSql, params)).rows[0].ok).toBe(false);
            await stale.query('ROLLBACK TO short_window');
          }
          // A valid decision now must cover the last possible response too.
          for (const limit of ['method', 'age']) {
            await stale.query('SAVEPOINT short_authority');
            if (limit === 'method') {
              await stale.query(`UPDATE public.payment_method_refs SET expires_at=$2::timestamptz-interval '1 second'
                WHERE id=public.subscription_active_method_id($1)`, [sub, lease]);
            } else {
              // Age the single synthetic promise and its matching claim together.
              await stale.query(`UPDATE public.subscription_retry_receipts SET result=jsonb_set(result,'{next_retry_at}',
                to_jsonb($2::timestamptz-make_interval(hours=>$3)-interval '1 second'))
                WHERE obligation_id=$1 AND kind='failure'`, [row.id, lease, policy.maxAgeHours]);
              await stale.query(`UPDATE public.tax_transactions SET renewal_retry=jsonb_set(renewal_retry,'{claim,token,history}',(
                SELECT to_jsonb(encode(sha256(convert_to(jsonb_build_array(jsonb_build_array(a.id,r.id,a.request_payload,
                  a.response_payload,a.provider_attempt_id,r.input,r.result->'next_retry_at'))::text,'UTF8')),'hex'))
                FROM public.subscription_retry_receipts r JOIN public.payment_provider_attempts a
                  ON a.id::text=r.input->>'paymentAttemptId' WHERE r.obligation_id=$1 AND r.kind='failure'))
                WHERE order_id=$2`, [row.id, row.order_id]);
            }
            expect((await stale.query("SELECT public.renewal_sale_retry_state($1,true,$2)->>'step' step",
              [row.id, attempt])).rows[0].step).toBe('bound');
            expect.soft((await stale.query(sendSql, params)).rows[0].ok, limit).toBe(false);
            await stale.query('ROLLBACK TO short_authority');
          }
          await stale.query('SAVEPOINT short_stock');
          const stock = await stale.query(`UPDATE public.fulfillment_stock_current SET stale_after=$1::timestamptz - interval '1 second'
            WHERE stale_after>$1::timestamptz AND last_synced_at<clock_timestamp()`, [lease]);
          expect(stock.rowCount).toBeGreaterThan(0);
          expect((await stale.query(sendSql, params)).rows[0].ok).toBe(false);
          await stale.query('ROLLBACK TO short_stock');
          const expired = await stale.query(`UPDATE public.subscription_retry_readback_leases
            SET available_at=clock_timestamp()-interval '1 second' WHERE obligation_id=$1 RETURNING available_at::text`,[row.id]);
          expect((await stale.query(sendSql,[...params.slice(0,4),expired.rows[0].available_at])).rows[0].ok).toBe(false);
          await stale.query('ROLLBACK');
          await stale.query('BEGIN');
          await stale.query(`INSERT INTO public.payment_provider_attempt_evidence
            (provider,provider_event_id,event_type,settlement_intent_id,payment_attempt_id,signature_verified)
            SELECT provider,$2,'payment.succeeded',$1,id,true FROM public.payment_provider_attempts
            WHERE settlement_intent_id=$1 AND id<>$3`, [intent, randomUUID(), attempt]);
          expect((await stale.query(sendSql, params)).rows[0].ok).toBe(false);
        } finally { await stale.query('ROLLBACK'); stale.release(); }
        expect((await Promise.all([send(), send()])).sort()).toEqual([false,true]);
        expect(await send()).toBe(false);
        expect((await saleAction('disable')).withdrawn).toBe(true);
        expect((await saleAction('read')).versions).toEqual([proof]);
        expect(await saleAction('enroll',{policy,paymentScope:scope,taxScope:result.evidence.scope})).toBeNull();
        expect((await marker()).paymentAttempt.replayed).toBe(true);
        expect(await alignment()).toEqual(beforeRetry);
        // The adapter and transport are controlled. Report a distinct payment
        // for the one dispatch, then process its signed success twice.
        const paid = { ...attempts[1]!, id:'pi_'+randomUUID().replaceAll('-', ''), key };
        const early = await installer!.connect();
        try {
          await early.query('BEGIN');
          const late = { ...paid, id: 'pi_' + randomUUID().replaceAll('-', '') };
          await paymentEvent(late)({ ...bindings, paymentWebhook: compose(early).paymentRail.ingress });
          expect((await early.query('SELECT status FROM public.commerce_settlement_intents WHERE id=$1',[intent])).rows[0].status).toBe('settled');
          expect((await early.query('SELECT public.renewal_sale_capture($1) data',[row.order_id])).rows[0].data).toEqual({kind:'review'});
        } finally { await early.query('ROLLBACK'); early.release(); }
        await runtime!.query(`SELECT public.payment_provider_attempt_finalize($1,$2,$3,$4,$5,$6,$6,'processing',NULL,$7,$8)`,
          [key+':finalize',intent,attempt,key,source.fingerprint,paid.id,source.payload,
            {providerCall:true, providerAttemptId:paid.id, providerStatus:'processing'}]);
        const accept = paymentEvent(paid);
        // The SQL-only fixture supplies a synthetic successor. Its offline
        // tax connection cannot post that calculation, even on redelivery.
        expect(await accept()).toMatchObject({status:503});
        expect(await accept()).toMatchObject({status:503});
        expect((await installer!.query('SELECT status FROM public.tax_transactions WHERE order_id=$1',
          [row.order_id])).rows).toEqual([{ status: 'pending' }]);
        const verified = await captured();
        expect(verified).toMatchObject({ kind: 'verified', version: proof, installationRef: cfg.installationRef });
        const delayed = await installer!.connect();
        try {
          await delayed.query('BEGIN');
          // Exercise the reader after simulated persisted refunds. A cumulative
          // webhook alone cannot authorize a scoped renewal refund without positions.
          await delayed.query('SAVEPOINT captured');
          for (const status of ['partially_refunded', 'refunded']) {
            expect((await delayed.query(`UPDATE public.payment_provider_states SET status=$1,payment_status=$1
              WHERE id=$2 AND active_attempt_id=$3 AND status=$4 RETURNING status,payment_status`,
              [status, intent, attempt, status === 'refunded' ? 'partially_refunded' : 'succeeded'])).rows)
              .toEqual([{ status, payment_status: status }]);
            if (status === 'refunded') expect((await delayed.query(
              "UPDATE public.commerce_orders SET status='refunded' WHERE id=$1 AND status='paid' RETURNING status",
              [row.order_id])).rows).toEqual([{ status }]);
            expect((await delayed.query('SELECT public.renewal_sale_capture($1) data', [row.order_id])).rows)
              .toEqual([{ data: verified }]);
          }
          await delayed.query('ROLLBACK TO SAVEPOINT captured');
          await delayed.query(`UPDATE public.tax_transactions
            SET renewal_retry=jsonb_set(renewal_retry,'{versions,0,captureBefore}',to_jsonb($2::timestamptz)) WHERE order_id=$1`,
            [row.order_id,verified.capturedAt]);
          expect((await delayed.query('SELECT public.renewal_sale_capture($1) data',[row.order_id])).rows[0].data).toEqual({kind:'review'});
          expect((await delayed.query('SELECT status FROM public.commerce_settlement_intents WHERE id=$1',[intent])).rows[0].status).toBe('settled');
        } finally { await delayed.query('ROLLBACK'); delayed.release(); }
        expect(await send()).toBe(false);
      } finally {
        await installer!.query('UPDATE public.subscription_delivery_alignment_control SET mode=$1',[control.rows[0].mode]);
      }
      return;
    }
    const wrong = adapter('acct_other');
    await makeDue(3);
    expect((await run(Date.now(), wrong)).renewals).toContainEqual(
      expect.objectContaining({ subscriptionId: sub, status: 'deferred' }));
    expect(attempts).toHaveLength(1);
    for (const index of [1, 2]) {
      if (index === 2) await makeDue(2);
      const result = await run(Date.now());
      expect(result.renewals).toContainEqual(expect.objectContaining({ subscriptionId: sub, status: 'awaiting_provider' }));
      expect(attempts).toHaveLength(index + 1);
      const request = attempts[index]!;
      expect(await storedScope(request.metadata.paymentIntentId!)).toEqual([{ scope }]);
      expect(quote.value.renewalSchedule).toMatchObject({ nextTotalMinor: 5500, nextShippingMinor: 500 });
      expect(request).toMatchObject({ off_session: true, confirm: true, payment_method: 'pm_test_mixed', customer: 'cus_test_mixed',
        payment_method_types: ['card'], capture_method: 'automatic', amount: 5899, currency: 'usd' });
      expect(request).not.toHaveProperty('setup_future_usage');
      const { rows: [op] } = await installer!.query(`SELECT op.id, op.lease_expires_at FROM public.subscription_renewal_operations op
        JOIN public.commerce_settlement_intents i ON i.renewal_operation_id=op.id WHERE i.id=$1`, [request.metadata.paymentIntentId]);
      if (index === 1) {
        const before = reads.length;
        await run(op.lease_expires_at.getTime() + 1, wrong);
        expect(reads).toHaveLength(before);
        await run(op.lease_expires_at.getTime() + 301000);
        expect(new Set(reads.slice(before))).toEqual(new Set([request.id]));
        expect(attempts).toHaveLength(2);
      }
      const settle = paymentEvent(request);
      expect(await settle()).toMatchObject({ status: 200 });
      expect(await settle()).toMatchObject({ status: 200 });
      const beforeRefund = taxLifecycle.stats();
      expect(await paymentEvent(request, false, { refund: true, account: 'acct_other' })()).toMatchObject({ status: 503 });
      expect(await paymentEvent(request, false, { refund: true })()).toMatchObject({ status: 503 });
      expect(taxLifecycle.stats()).toEqual(beforeRefund);
      const sold = (await installer!.query(`SELECT op.state, item.quantity, item.id, item.order_id FROM public.subscription_renewal_operations op
        JOIN public.commerce_orders o ON o.renewal_operation_id=op.id JOIN public.commerce_order_items item ON item.order_id=o.id
        WHERE op.id=$1`, [op.id])).rows;
      expect(sold).toEqual([{ state: 'succeeded', quantity: 1, id: expect.any(String), order_id: expect.any(String) }]);
      if (index === 2) {
        const { order_id: orderId, id: orderItemId } = sold[0]!;
        const principalRef = randomUUID();
        const customerRef = (await installer!.query(`UPDATE public.clients SET principal_id=$2
          WHERE id=(SELECT client_id FROM public.subscriptions WHERE id=$1) RETURNING id`, [sub, principalRef])).rows[0].id;
        const owner = { config, actor: { ...actor, principalRef, customerRef }, commandKey: randomUUID() };
        const other = { ...owner, actor: { ...owner.actor, principalRef: randomUUID() } };
        const tasks = { orderId, includeItems: true };
        const detail = { orderRef: orderId, locale: 'en' };
        const total = { currency: 'USD', amountMinor: 5899 };
        const selected = await bindings.actions['account.orders'](tasks, owner);
        expect(selected).toMatchObject({ ok: true, value: { order: {
          orderId, total, returns: [], items: [{ orderItemId, quantity: 1, sku, requestKey: 'return-item-' + orderItemId }],
        } } });
        const receipt = await bindings.actions['account.orderDetail'](detail, owner);
        expect(receipt).toMatchObject({ ok: true, value: { order: {
          refundBalance: { status: 'payment_review', remainingMinor: null },
          orderId, total, subtotal: { amountMinor: 5000 }, shipping: { amountMinor: 500 }, tax: { amountMinor: 399 },
          lines: [{ lineId: orderItemId, title: sku, quantity: 1, unitPrice: { amountMinor: 5000 }, total: { amountMinor: 5000 } }],
        } } });
        const schemas = await installed('shared/account-operation-schemas.ts');
        schemas.accountOrder.parse(selected.value);
        schemas.orderDetailResult.parse(receipt.value);
        expect(await bindings.actions['account.orders'](tasks, other)).toEqual({ ok: false, code: 'starter_order_not_found' });
        expect(await bindings.actions['account.orderDetail'](detail, other)).toEqual({ ok: false, code: 'starter_order_not_found' });
        // The same paid total cannot excuse a missing original position.
        await installer!.query('UPDATE public.commerce_order_items SET line_ordinal=2 WHERE id=$1', [orderItemId]);
        try {
          const denied = { ok: false, code: 'starter_order_lines_unavailable' };
          expect(await bindings.actions['account.orders'](tasks, owner)).toEqual(denied);
          expect(await bindings.actions['account.orderDetail'](detail, owner)).toEqual(denied);
        } finally {
          await installer!.query('UPDATE public.commerce_order_items SET line_ordinal=1 WHERE id=$1', [orderItemId]);
        }
      }
    }
    decline = true;
    await makeDue(1);
    const at = Date.now();
    expect((await run(at)).renewals).toContainEqual(expect.objectContaining({ subscriptionId: sub, status: 'refused' }));
    const manualReview = await verifyManualReview(sub);
    await run(at + 8 * 86400000);
    expect(await verifyManualReview(sub)).toEqual(manualReview);
    expect(new Set(attempts.map(row => row.key)).size).toBe(4);
    expect(attempts).toHaveLength(4);
    expect((await orderEvidence(runtime, config, orderRef)).netFixedExceptions).toMatchObject([
      { state: 'refused', nextAction: 'merchant_review' },
    ]);
    // The failure is recorded, but a net_fixed obligation is never eligible for automatic retry.
    expect((await installer!.query(`SELECT candidate.id IS NOT NULL AS queued
      FROM public.subscription_retry_obligations obligation
      LEFT JOIN public.subscription_retry_job_candidates(now()+interval '8 days',100,'native') candidate USING (id)
      WHERE obligation.subscription_id=$1`, [sub])).rows).toEqual([{ queued: false }]);
    await verifyDeclineNotices(sub);

    // Missing or contradictory dispatch evidence leaves one prepared attempt for reconciliation.
    config.offer.purchaseSelectionVersion = 2;
    decline = false;
    for (const response of ['lost', { amount: 6437 }, { currency: 'eur' }] as const) {
      createResponse = response;
      commandKey = randomUUID();
      const before = attempts.length;
      const another = { ...input, email: `interrupted-mixed-${before}@example.test` };
      const reviewed = (await call('offer.validate', another)).value;
      const interrupted = { ...another, expectedTotal: reviewed.expectedTotal, quoteAcceptance: reviewed.quoteAcceptance,
        disclosureVersion: reviewed.renewalNotice.disclosureVersion, renderedDisclosure: reviewed.renewalNotice.renderedDisclosure };
      const result = await call('checkout.create', interrupted);
      expect(result).toMatchObject({ ok: false });
      expect(JSON.stringify(result)).not.toContain('synthetic_handoff');
      expect(attempts).toHaveLength(before + 1);
      const pending = attempts[before]!;
      expect(pending).toMatchObject({ amount: 6436, currency: 'usd' });
      for (const replay of [await call('checkout.create', interrupted), await resume()]) {
        expect(replay).toMatchObject({ ok: true, replayed: true, value: { orderRef: pending.metadata.orderRef, status: 'pending_payment' } });
        expect(replay.value).not.toHaveProperty('paymentHandoff');
      }
      expect(attempts).toHaveLength(before + 1);
      expect((await installer!.query(`SELECT status, provider_attempt_id, request_payload->'paymentScope' AS scope
        FROM public.payment_provider_attempts WHERE settlement_intent_id=$1`, [pending.metadata.paymentIntentId])).rows)
        .toEqual([{ status: 'created', provider_attempt_id: null, scope }]);
    }

    async function refundReaders(orderRef: string, editor: object) {
      const { orderDetailResult } = await installed('shared/account-operation-schemas.ts');
      const detail = async () => orderDetailResult.parse((await bindings.actions['account.orderDetail']({ orderRef, locale: 'en' }, editor)).value).order;
      const { composeAdminPortalActions } = await installed('host/admin-composition.ts');
      const { omsGetOrderDetailResult } = await installed('shared/operator-operation-schemas.ts');
      const admin = composeAdminPortalActions({ pool: runtime, authorizeOperator: async () => true });
      const inspect = async () => {
        const { value } = await admin['operator.omsGetOrderDetail'](
          { orderId: orderRef, locale: 'en' }, { config, actor: { operatorRef: randomUUID() } });
        omsGetOrderDetailResult.parse(value);
        return value.order; // The host serializes the original object before schema validation.
      };
      return { detail, inspect };
    }

    // The card proof uses one disposable store. Keep different buyer and method
    // references for each initial capture, then assert the two children share it.
    async function purchaseGroups(box: boolean, fenceBeforeReceipt = false) {
      commandKey = randomUUID();
      const start = attempts.length;
      cardBuyer = fenceBeforeReceipt ? 'fenced_groups' : box ? 'box_groups' : 'plain_groups';
      const other = config.offer.products[1]!.sku;
      await setPrice(other, 1053); // $10 net after the ordinary recurring price adjustment.
      const base = box ? {
        bundle: { code: 'PICK', choices: [{ sku, quantity: 2 }, { sku: config.offer.products[2]!.sku, quantity: 4 }] },
      } : { sku };
      const groups = [{ cadenceDays: 28, lineKeys: ['short'] }, { cadenceDays: 56, lineKeys: ['long'] }];
      const cart = { ...input.cart, subscription: { ...input.cart.subscription, groups }, lines: [
        { ...base, quantity: 1, lineKey: 'short', mode: 'subscription' },
        { sku: other, quantity: 1, lineKey: 'long', mode: 'subscription' },
      ] };
      const request = { ...input, cart, email: cardBuyer + '@example.test' };
      config.offer.independentRenewals = false;
      expect(await call('offer.validate', request)).toMatchObject({ ok: false });
      config.offer.independentRenewals = true;
      const checkAddress = !box && !fenceBeforeReceipt;
      const previous = checkAddress ? await call('offer.validate', { ...request, line1: '2 Market Street' }) : null;
      const preview = await call('offer.validate', request);
      expect(preview, preview.code).toMatchObject({ ok: true, value: {
        expectedTotal: { amountMinor: box ? 6434 : 6436, currency: 'USD' },
        renewalSchedule: { groups: [
          { cadenceDays: 28, productMinor: 5000, shippingMinor: 500, totalMinor: 5500 },
          { cadenceDays: 56, productMinor: 1000, shippingMinor: 500, totalMinor: 1500 },
        ] },
      } });
      const { quoteAcceptance, expectedTotal, renewalNotice: { disclosureVersion, renderedDisclosure } } = preview.value;
      const submit = { ...request, quoteAcceptance, expectedTotal, disclosureVersion, renderedDisclosure };
      const changed = { ...cart, subscription: { ...cart.subscription, groups: [
        { cadenceDays: 28, lineKeys: ['long'] }, { cadenceDays: 56, lineKeys: ['short'] },
      ] } };
      expect(await call('checkout.create', { ...submit, cart: changed })).toMatchObject({ ok: false });
      expect(attempts).toHaveLength(start);
      // A fresh command must recheck the address even when both destinations cost the same.
      const checkoutState = async () => (await installer!.query(`SELECT
        (SELECT count(*)::int FROM public.commerce_orders) AS orders,
        (SELECT count(*)::int FROM public.fulfillment_inventory_reservations) AS holds`)).rows[0];
      const rejectPrevious = async () => {
        const before = await checkoutState(), calls = attempts.length;
        commandKey = randomUUID();
        expect(await call('checkout.create', { ...submit, quoteAcceptance: previous!.value.quoteAcceptance }))
          .toMatchObject({ ok: false, code: 'starter_quote_refresh_required' });
        expect(await checkoutState()).toEqual(before);
        expect(attempts).toHaveLength(calls);
      };
      if (checkAddress) {
        expect(previous).toMatchObject({ ok: true, value: { expectedTotal } });
        await rejectPrevious();
      }
      commandKey = randomUUID();
      const beforeSubmit = checkAddress ? await checkoutState() : null;
      const order = await call('checkout.create', submit);
      expect(order, order.code).toMatchObject({ ok: true, value: { paymentHandoff: { kind: 'client-confirmed' } } });
      const orderId = order.value.orderRef;
      if (beforeSubmit) {
        expect(await checkoutState()).toEqual({ orders: beforeSubmit.orders + 1, holds: beforeSubmit.holds + 2 });
        const acceptedKey = commandKey;
        const reservations = async () => (await installer!.query(`SELECT r.id, r.status, r.expires_at > now() AS current,
            l.sku, l.quantity::int AS units
          FROM public.fulfillment_inventory_reservations r
          JOIN public.fulfillment_inventory_reservation_lines l ON l.reservation_id=r.id
          WHERE r.purchase_order_id=$1 ORDER BY l.sku`, [orderId])).rows;
        const held = await reservations();
        expect(new Set(held.map(row => row.id)).size).toBe(2);
        expect(held).toHaveLength(2);
        expect(held).toEqual(expect.arrayContaining([sku, other].map(item => ({
          id: expect.any(String), status: 'held', current: true, sku: item, units: 1,
        }))));
        await rejectPrevious();
        expect(await reservations()).toEqual(held);
        expect(attempts).toHaveLength(start + 1);
        commandKey = acceptedKey;
      }
      const capture = attempts[start]!;
      expect(capture.amount).toBe(expectedTotal.amountMinor);
      const event = paymentEvent(capture, true);
      const duties = async (db = installer!) => (await db.query(`SELECT cadence_days AS days, status, subscription_id AS id,
        payment_method_ref_id AS method, acceptance_id AS consent, source_ordinals AS items
        FROM public.subscription_purchase_groups WHERE order_id=$1 ORDER BY cadence_days`, [orderId])).rows;
      if (fenceBeforeReceipt) {
        const { resolveNativePurchaseGroupRefund } =
          require('@openlup/platform/subscriptions') as typeof import('@openlup/platform/subscriptions');
        const captures = async () => (await installer!.query(`SELECT i.id FROM public.commerce_settlement_intents i
          JOIN public.payment_truth_events e ON e.settlement_intent_id=i.id
          WHERE i.order_id=$1 AND i.status='settled' AND e.state='settled' AND e.outcome='captured'`, [orderId])).rows;
        const { inspectGroupActivation } = await installed('host/group-activation.ts');
        const inspect = () => inspectGroupActivation(runtime, config, orderId, true);
        // Settlement commits before the method receipt. Fence only the long group in that gap.
        await installer!.query(`ALTER TABLE public.payment_method_ref_receipts ADD CONSTRAINT fixture_method_fault
          CHECK (idempotency_key NOT LIKE 'provider-webhook:%:method-ref') NOT VALID`);
        try {
          expect(await event()).toMatchObject({ status: 503 });
          expect(await captures()).toEqual([{ id: capture.metadata.paymentIntentId }]);
          expect(await duties()).toMatchObject([28, 56].map(days => ({ days, status: 'pending', method: null, consent: null })));
          expect((await inspect()).activation).toMatchObject({
            nextAction: 'escalate', blocker: 'purchase_evidence_missing',
          });
          expect(await resolveNativePurchaseGroupRefund(runtime!, orderId, 56)).toEqual({
            status: 'refund_required', lines: [{ sourceOrdinal: 2, quantity: 1 }],
          });
        } finally {
          await installer!.query('ALTER TABLE public.payment_method_ref_receipts DROP CONSTRAINT fixture_method_fault');
        }
        // Redelivery alone must activate the short group despite the unresolved refund.
        expect(await event()).toMatchObject({ status: 503 });
        const [short, long] = await duties();
        expect(short).toMatchObject({ days: 28, status: 'active', id: expect.any(String),
          method: expect.any(String), consent: expect.any(String) });
        expect(long).toMatchObject({ days: 56, status: 'refund_required', id: null, method: short.method, consent: short.consent });
        expect((await inspect()).activation.blocker).toBe('refund_required');
        expect(await event()).toMatchObject({ status: 503 });
        expect(await repairPaidActivation(runtime, config, orderId)).toMatchObject({
          renewalAttachment: 'pending', subscriptionId: short.id,
        });
        expect(await duties()).toEqual([short, long]);
        const principalRef = randomUUID();
        const customerRef = (await installer!.query(`UPDATE public.clients SET principal_id=$2
          WHERE id=(SELECT client_id FROM public.subscriptions WHERE id=$1) RETURNING id`, [short.id, principalRef])).rows[0].id;
        const readers = await refundReaders(orderId, { config, actor: { ...actor, principalRef, customerRef }, commandKey: randomUUID() });
        const verifyGroup = async (status: string, balance: object) => {
          for (const order of [await readers.detail(), await readers.inspect()]) {
            expect(order.groups).toMatchObject([{ cadenceDays: 28, status: 'active' }, { cadenceDays: 56, status }]);
            expect(order.refundBalance).toEqual(balance);
          }
        };
        await verifyGroup('refund_required', { status: 'confirmed', currency: 'USD', remainingMinor: 6436,
          groups: [{ cadenceDays: 56, remainingMinor: 1073 }] });
        const providerEventId = 'evt_' + randomUUID();
        expect(await paymentEvent(capture, false, { refund: true, refundMinor: 1073, providerEventId })()).toMatchObject({ status: 200 });
        const command = { orderId, idempotencyKey: randomUUID(), providerEventId,
          target: { kind: 'lines', lines: [{ sourceOrdinal: 2, quantity: 1 }] } };
        expect(await correct(command)).toMatchObject({ amountMinor: 1073, status: 'settled' });
        const corrected = { status: 'confirmed', currency: 'USD', remainingMinor: 5363, taxCorrectionMinor: 73,
          groups: [{ cadenceDays: 56, remainingMinor: 0 }] };
        await verifyGroup('refund_required', corrected);
        expect(await duties()).toEqual([short, long]);
        expect(await resolveNativePurchaseGroupRefund(runtime!, orderId, 56)).toEqual({ status: 'refunded', lines: [] });
        await verifyGroup('refunded', corrected);
        expect(await duties()).toEqual([short, { ...long, status: 'refunded' }]);
        expect(await captures()).toEqual([{ id: capture.metadata.paymentIntentId }]);
        expect(attempts).toHaveLength(start + 1);
        config.offer.independentRenewals = false;
        return;
      }
      const otherMethod = 'pm_test_other_' + cardBuyer;
      const rotateDefault = () => installer!.query(`SELECT public.payment_method_ref_upsert($1,
        (SELECT client_id FROM public.commerce_orders WHERE id=$2),NULL,$3,'card',$4,$5,NULL,
        'active',true,NULL,'{}','{}')`, [randomUUID(), orderId, referenceCardProvider, capture.customer, otherMethod]);
      if (box) {
        // The card is saved but the acceptance write has not committed yet.
        const lock = await installer!.connect();
        try {
          await lock.query('BEGIN');
          await lock.query('LOCK TABLE public.subscription_terms_acceptances IN SHARE MODE');
          expect(await event()).toMatchObject({ status: 503 });
        } finally { await lock.query('ROLLBACK'); lock.release(); }
        await rotateDefault();
        const { inspectGroupActivation, repairGroups } = await installed('host/group-activation.ts');
        const ready = await inspectGroupActivation(runtime, config, orderId, true);
        expect(ready.activation.nextAction).toBe('repair');
        expect(await duties()).toMatchObject([28, 56].map(days => ({ days, status: 'pending', consent: null })));
        await repairGroups(runtime, orderId, ready);
        expect(await duties()).toMatchObject([28, 56].map(days => ({ days, status: 'active', consent: expect.any(String) })));
        expect(await repairPaidActivation(runtime, config, orderId)).toMatchObject({ renewalAttachment: 'complete' });
      } else {
        // An unchanged initial amount cannot authorize a different second cadence.
        await expect(installer!.query(`SELECT public.commerce_create_order_draft_with_outbox($1,
          jsonb_set(metadata->'quoteSnapshot','{quote,context,renewalGroups,1,cadenceDays}','84'),
          jsonb_set(metadata->'orderDraftSnapshot','{context,renewalGroups,1,cadenceDays}','84'),client_id)
          FROM public.commerce_orders WHERE id=$2`, [randomUUID(), orderId]))
          .rejects.toThrow('commerce_order_draft_invalid_renewal_groups');
        await installer!.query(`ALTER TABLE public.subscription_method_state_events ADD CONSTRAINT fixture_group_fault
          CHECK (event_key NOT LIKE 'purchase:%:56') NOT VALID`);
        try {
          const read = () => call('checkout.read', { orderRef: orderId, token: order.value.token });
          expect(await read()).toMatchObject({ ok: true, value: { status: 'pending_payment' } });
          await event();
          const partial = await duties();
          expect(partial).toMatchObject([{ days: 28, status: 'active' }, { days: 56, status: 'pending', id: null }]);
          // A paid return and a redelivery cannot bypass the second group's failed attachment.
          const [redelivery, panel] = await Promise.all([event(), read()]);
          expect(redelivery).toMatchObject({ status: 503 });
          expect(panel).toMatchObject({ ok: true, value: { status: 'paid' } });
          expect(await duties()).toEqual(partial);
          expect(attempts).toHaveLength(start + 1);
        } finally {
          await installer!.query('ALTER TABLE public.subscription_method_state_events DROP CONSTRAINT fixture_group_fault');
        }
        // No payment callback or worker runs on the repair target.
        // Reuse the disposable starter cluster. Every host enforces the starter_runtime login.
        const pools: Pool[] = [];
        const hosts: (typeof bindings)[] = [];
        type Conflict = 'fenced' | 'disputed' | 'refunded';
        const connect = (name: 'recovery' | Conflict) => {
          const { runtime, owner, runtimeUrl } = connectCopy(connection.href, name);
          pools.push(runtime, owner);
          return { owner, runtime, runtimeUrl };
        };
        try {
          const packet = await captureStoreJourney(installer!, 'partial-groups');
          const destination = connect('recovery');
          const freshTarget = await captureStoreJourney(destination.owner, 'destination');
          const restore = (owner: Pool) => restoreConnectedNativeStore({ owner, installation: selection, packet, freshTarget });
          expect(await restore(destination.owner)).toMatchObject({ replayed: false });
          expect(await restore(destination.owner)).toMatchObject({ replayed: true });
          // Snapshot the disconnected, restored database before repair changes either group.
          await Promise.all([destination.owner.end(), destination.runtime.end()]);
          for (const name of ['fenced', 'disputed', 'refunded']) {
            await bootstrap!.query(`CREATE DATABASE ${name} TEMPLATE recovery OWNER starter_install`);
          }
          const target = connect('recovery');
          const [original, pending] = await duties();
          expect(original).toMatchObject({ id: expect.any(String), method: expect.any(String), consent: expect.any(String) });
          expect(pending).toMatchObject({ method: original.method, consent: original.consent });
          expect(await duties(target.owner)).toEqual([original, pending]);
          expect((await target.owner.query('SELECT 1 FROM public.payment_capture_time_test_qualification')).rows).toEqual([]);
          const repair = () => repairPaidActivation(target.runtime, config, orderId);
          const repaired = await repair();
          expect(repaired).toMatchObject({ renewalAttachment: 'complete', subscriptionId: original.id });
          const [first, second] = await duties(target.owner);
          expect(first).toEqual(original);
          expect(second).toEqual({ ...pending, status: 'active', id: expect.any(String) });
          expect(second.id).not.toEqual(first.id);
          expect(await repair()).toEqual(repaired);
          expect(await duties(target.owner)).toEqual([first, second]);
          expect((await target.owner.query(`SELECT i.id, i.status, i.amount_minor::int AS amount,
            (SELECT count(*)::int FROM public.payment_provider_attempts a WHERE a.settlement_intent_id=i.id) AS attempts
            FROM public.commerce_settlement_intents i WHERE i.order_id=$1`, [orderId])).rows)
            .toEqual([{ id: capture.metadata.paymentIntentId, status: 'settled', amount: capture.amount, attempts: 1 }]);
          expect(await duties()).toEqual([original, pending]);
          await expect(restore(target.owner)).rejects.toMatchObject({ code: 'target_conflict' });

          // Keep the transfer witness independent. Operator notes are outside the transfer contract.
          const { composeAdminPortalActions } = await installed('host/admin-composition.ts');
          const { createSessions } = await installed('host/sessions.ts');
          const { omsGetOrderDetailResult } = await installed('shared/operator-operation-schemas.ts');
          const panels = async (copy: typeof target) => {
            const operatorRef = randomUUID(), principalRef = randomUUID();
            await copy.owner.query("INSERT INTO public.commerce_operators(id,label) VALUES($1,'Operator')", [operatorRef]);
            for (const id of [operatorRef, principalRef]) {
              await copy.owner.query('INSERT INTO public.platform_human_principals(principal_id,email) VALUES($1,$2)', [id, id + '@example.test']);
              await copy.owner.query(`INSERT INTO public.platform_human_memberships(principal_id,role,membership_state,membership_provenance,membership_accepted_at)
                VALUES($1,'admin','active','legacy',now())`, [id]);
            }
            const { rows: [client] } = await copy.owner.query(`UPDATE public.clients SET principal_id=$2
              WHERE id=(SELECT client_id FROM public.commerce_orders WHERE id=$1) RETURNING id`, [orderId, principalRef]);
            const host = copy.runtime === runtime ? bindings : await composeNativeBindings(copy.runtimeUrl, { secureCookies: false, originFor: () => null },
              config, { current: randomUUID() }, undefined, {
                taxLifecycle, paymentAdapter, paymentRailMode: 'test', captureDirectory: join(scratch, 'recovery-mail'),
              });
            if (host !== bindings) hosts.push(host);
            const actions = composeAdminPortalActions({ pool: copy.runtime, sessions: createSessions(false), authorizeOperator: async () => true });
            const context = { config, actor: { ...actor, operatorRef }, commandKey: randomUUID() };
            const admin = (name: string, input: object, ctx = context) =>
              dispatchAction({ ...host, actions }, name, { orderId, ...input }, ctx);
            const retry = { action: 'repair' };
            const hold = { action: 'hold', cadenceDays: 56, confirmed: true };
            const decide = (input: object, ctx = context) => admin('operator.omsGroupActivation', input, ctx);
            const read = async (status: string) => {
              const result = await admin('operator.omsGetOrderDetail', {});
              const groups = [{ cadenceDays: 28, status: 'active' }, { cadenceDays: 56, status }];
              expect(result).toMatchObject({ ok: true, value: { order: { activation: { groups,
                payment: { amountMinor: capture.amount, currency: 'USD', intentId: capture.metadata.paymentIntentId,
                  events: [{ outcome: 'captured' }] } } } } });
              const buyer = await host.actions['account.orderDetail']({ orderRef: orderId, locale: 'en' },
                { config, actor: { ...actor, principalRef, customerRef: client.id }, commandKey: randomUUID() });
              expect(buyer).toMatchObject({ ok: true, value: { order: { groups } } });
              expect(JSON.stringify(buyer.value.order.groups)).toBe(JSON.stringify(groups));
              for (const panel of [buyer, result]) expect(panel.value.order).not.toHaveProperty('activationPending');
              return omsGetOrderDetailResult.parse(result.value).order;
            };
            const start = await read('pending');
            expect(start.activation.groups[1]).toMatchObject({ failureCode: '23514', canHold: true,
              positions: [{ sourceOrdinal: 2, quantity: 1 }] });
            expect(start.activation.nextAction).toBe('repair');
            expect(await decide(retry, { ...context, actor: { ...actor, operatorRef: principalRef } }))
              .toMatchObject({ ok: false, code: 'operator_required' });
            expect(await decide({ ...hold, confirmed: false })).toMatchObject({ ok: false });
            expect(await decide({ ...hold, cadenceDays: 28 })).toMatchObject({ ok: false });
            const foreign = structuredClone(config);
            foreign.purchase.taxExclusive!.paymentAccountRef = 'acct_other';
            const changed = { ...context, config: foreign };
            expect(await admin('operator.omsGetOrderDetail', {}, changed)).toMatchObject({ ok: true, value: { order: {
              activation: { nextAction: 'escalate', blocker: 'payment_scope_mismatch',
                groups: [{ canHold: false }, { status: 'pending', canHold: false }] },
            } } });
            for (const action of [retry, hold]) expect(await decide(action, changed))
              .toMatchObject({ ok: false, code: 'starter_activation_repair_refused' });
            return { host, read, decide, retry, hold };
          };
          const source = { owner: installer!, runtime: runtime!, runtimeUrl: connection.href };
          const repairPanel = await panels(source);
          // Drop the reply. The same operator request reads the resulting state.
          await repairPanel.decide(repairPanel.retry);
          const active = await duties();
          expect(active).toEqual([original, { ...pending, status: 'active', id: expect.any(String) }]);
          expect(await repairPanel.decide(repairPanel.retry)).toMatchObject({ ok: true });
          expect(await duties()).toEqual(active);
          const refreshed = await repairPanel.read('active');
          expect(refreshed.activation.nextAction).toBe('complete');
          expect(refreshed.activation.groups[0].subscriptionId).toBe(original.id);
          expect(refreshed.activation.groups[1]).toMatchObject({ canHold: false, positions: [{ sourceOrdinal: 2, quantity: 1 }] });
          expect(refreshed.operations.filter((op: { payload: { note?: string } }) =>
            op.payload.note?.includes('activation'))).toHaveLength(1);
          const conflict = async (name: Conflict) => {
            const copy = connect(name);
            const panel = await panels(copy);
            const { inspectGroupActivation, repairGroups } = await installed('host/group-activation.ts');
            const prior = await inspectGroupActivation(copy.runtime, config, orderId, true);
            // A signed dispute remains in ingress even when application fails.
            // Only a full refund changes the order status before position allocation.
            const evidence = name === 'disputed' ? { disputeMinor: 1073 }
              : name === 'fenced' ? { refund: true, refundMinor: 1073 } : { refund: true };
            expect(await paymentEvent(capture, false, evidence)(panel.host))
              .toMatchObject({ status: name === 'disputed' ? 503 : 200 });
            const detail = await panel.read('pending');
            expect(detail.activation).toMatchObject({
              nextAction: 'escalate', blocker: 'refund_reconciliation_required',
              groups: [{ canHold: false, positions: [{ sourceOrdinal: 1, quantity: 1 }] },
                { canHold: name !== 'refunded', positions: [{ sourceOrdinal: 2, quantity: 1 }] }],
            });
            expect(await panel.decide(panel.retry)).toMatchObject({ ok: false, code: 'starter_activation_repair_refused' });
            if (name === 'refunded') {
              expect(detail.status).toBe('refunded');
              expect(await panel.decide(panel.hold)).toMatchObject({ ok: false, code: 'starter_activation_repair_refused' });
              // A hold admitted before the refund must also fail at the locked write.
              await expect(repairGroups(copy.runtime, orderId, prior, 56)).rejects.toThrow('refund_reconciliation_required');
              expect((await panel.read('pending')).operations).toEqual(detail.operations);
            } else {
              expect(await event(panel.host)).toMatchObject({ status: 503 });
            }
            expect(await duties(copy.owner)).toEqual([original, pending]);
            return { copy, panel };
          };
          await conflict('disputed');
          await conflict('refunded');
          const { copy: fenced, panel: refundPanel } = await conflict('fenced');
          expect(await refundPanel.decide(refundPanel.hold)).toMatchObject({ ok: true });
          expect(await refundPanel.decide(refundPanel.hold)).toMatchObject({ ok: true });
          expect(await refundPanel.decide(refundPanel.retry)).toMatchObject({ ok: false });
          expect(await event(refundPanel.host)).toMatchObject({ status: 503 });
          const held = await refundPanel.read('refund_required');
          expect(held.activation.nextAction).toBe('escalate');
          expect(await duties(fenced.owner)).toEqual([original, { ...pending, status: 'refund_required' }]);
          expect(attempts).toHaveLength(start + 1);
          for (const copy of [source, fenced]) {
            expect((await copy.owner.query(`SELECT i.id FROM public.commerce_settlement_intents i
              JOIN public.payment_truth_events e ON e.settlement_intent_id=i.id
              WHERE i.order_id=$1 AND i.status='settled' AND e.state='settled' AND e.outcome='captured'`, [orderId])).rows)
              .toEqual([{ id: capture.metadata.paymentIntentId }]);
          }
        } finally {
          await Promise.all(hosts.map(host => host.close()));
          await Promise.all(pools.filter(db => !db.ended).map(db => db.end()));
        }
        expect(await repairPaidActivation(runtime, config, orderId)).toMatchObject({ renewalAttachment: 'complete' });
      }
      expect(await event()).toMatchObject({ status: 200 });
      const [short, long] = await duties();
      expect(short).toMatchObject({ days: 28, status: 'active', method: expect.any(String), consent: expect.any(String) });
      expect(long).toMatchObject({ days: 56, status: 'active', method: short.method, consent: short.consent });
      expect(short.id).not.toBe(long.id);
      expect(short.items).toHaveLength(box ? 4 : 1);
      expect(long.items).toEqual([short.items.length + 1]);
      expect((await installer!.query('SELECT subscription_id FROM public.payment_method_refs WHERE id=$1', [short.method])).rows)
        .toEqual([{ subscription_id: null }]);
      expect(await call('checkout.create', submit)).toMatchObject({ ok: true, replayed: true, value: { orderRef: orderId } });
      expect(await event()).toMatchObject({ status: 200 });
      expect(await duties()).toEqual([short, long]);
      expect(attempts).toHaveLength(start + 1);
      const ids = [short.id, long.id];
      expect((await installer!.query(`SELECT t.settlement_channel_key, s.cadence_days AS days, s.client_id,
        s.next_cycle_at = c.scheduled_at + s.cadence_days * interval '24 hours' AS aligned
        FROM public.subscriptions s JOIN public.subscription_renewal_terms t ON t.subscription_id=s.id
        JOIN public.subscription_cycles c ON c.subscription_id=s.id WHERE s.id=ANY($1) ORDER BY days`, [ids])).rows)
        .toMatchObject([28, 56].map(days => ({ days, aligned: true, settlement_channel_key: referenceCardProvider })));
      const principal = randomUUID();
      const customer = (await installer!.query(`UPDATE public.clients SET principal_id=$2
        WHERE id=(SELECT client_id FROM public.subscriptions WHERE id=$1) RETURNING id`, [long.id, principal])).rows[0].id;
      if (box) {
        const owner = { config, actor: { ...actor, principalRef: principal, customerRef: customer }, commandKey: randomUUID() };
        const detail = await bindings.actions['account.orderDetail']({ orderRef: orderId, locale: 'en' }, owner);
        expect(detail).toMatchObject({ ok: true, value: { order: { orderId, total: { amountMinor: 6434 },
          groups: [28, 56].map(cadenceDays => ({ cadenceDays, status: 'active' })),
          purchaseLines: expect.arrayContaining([expect.objectContaining({ mode: 'subscription', cadenceDays: 56 })]),
        } } });
        const { orderDetailResult } = await installed('shared/account-operation-schemas.ts');
        orderDetailResult.parse(detail.value);
        expect(await bindings.actions['account.orderDetail']({ orderRef: orderId, locale: 'en' },
          { ...owner, actor: { ...owner.actor, principalRef: randomUUID() } }))
          .toEqual({ ok: false, code: 'starter_order_not_found' });
        const { readAccountRenewal } = await installed('host/account-renewal.ts');
        const { subscriptions } = await readAccountRenewal(runtime, { principalId: principal, clientId: customer });
        expect(subscriptions).toEqual(expect.arrayContaining([28, 56].map(cadenceDays => expect.objectContaining({
          nextCharge: expect.objectContaining({ cadenceDays, amountMinor: cadenceDays === 28 ? 5500 : 1500,
            items: expect.arrayContaining([expect.objectContaining({ sku: expect.any(String) })]) }),
        }))));
      }
      if (!box) {
        await rotateDefault();
        expect(await paymentEvent(capture, true)()).toMatchObject({ status: 200 });
        expect((await installer!.query('SELECT active FROM public.payment_method_refs WHERE provider_method_ref=$1',
          [otherMethod])).rows).toEqual([{ active: true }]);
        await expect(runtime!.query('SELECT public.payment_method_ref_switch_active($1,$2,$3)',
          [randomUUID(), short.method, long.id])).rejects.toThrow('subscription_group_method_bound');
        expect((await runtime!.query(`SELECT public.subscription_method_health_read(id)->>'payment_method_ref_id' AS current
          FROM unnest($1::uuid[]) AS u(id)`, [ids])).rows).toEqual(ids.map(() => ({ current: short.method })));
        const { resolveSubscriptionDestinationForTax } = await installed('host/us-exclusive-tax.ts');
        const read = (id: string) => resolveSubscriptionDestinationForTax(runtime, id);
        const first = await read(short.id);
        expect(first).toMatchObject({ line1: input.line1, subdivisionCode: 'CA' });
        expect(await read(long.id)).toEqual(first);
        const customerContext = { config, actor: { ...actor, principalRef: principal, customerRef: customer }, commandKey: randomUUID() };
        const fresh = () => ({ ...customerContext, commandKey: randomUUID() });
        const schedules = async () => {
          const result = await dispatchAction(bindings, 'account.read', {}, fresh());
          expect(result).toMatchObject({ ok: true });
          return result.value.renewal.subscriptions;
        };
        const before = await schedules();
        const agreement = (rows: typeof before, id: string) => rows.find((row: { subscriptionId: string }) => row.subscriptionId === id);
        const original = agreement(before, long.id);
        expect(original.careRevision).toMatch(/^[a-f0-9]{64}$/);
        const accepted = async () => (await installer!.query(`SELECT o.*, (SELECT jsonb_agg(p ORDER BY p.id)
          FROM public.fulfillment_shipments p WHERE p.order_id=o.id) AS parcels
          FROM public.commerce_orders o WHERE o.id=$1`, [orderId])).rows;
        const history = await accepted();
        const address = { subscriptionRef: long.id, careRevision: original.careRevision, recipientName: 'Example Buyer',
          line1: '2 Market Street', city: input.city, postalCode: input.postalCode, phone: input.phone, countryCode: 'US', subdivisionCode: 'CA' };
        expect(await bindings.actions['subscription.savedAddress']({ subscriptionRef: long.id, careRevision: original.careRevision,
          savedAddressId: randomUUID(), savedUpdatedAt: new Date().toISOString() }, fresh()))
          .toMatchObject({ ok: false, code: 'starter_address_region_required' });
        // Commit a book edit on a second connection between review and native selection.
        const { composeAccountPreferences } = await installed('host/e4-composition.ts');
        const bookContext = () => ({ ...fresh(), config: configurations.supplements! });
        const writeBook = async (line1: string, addressId?: string) => {
          const result = await bindings.actions['account.addresses']({ action: 'upsert', kind: 'shipping',
            ...(addressId && { addressId }), line1, city: 'Example City', postalCode: '10001', country: 'ZZ' }, bookContext());
          expect(result).toMatchObject({ ok: true });
          return result.value.addresses[0];
        };
        const saved = await writeBook('Saved Street 1');
        const racing = composeAccountPreferences({ async connect() {
          const db = await runtime!.connect();
          return { release: () => db.release(), async query(sql: string, values?: unknown[]) {
            if (sql.includes('subscription_select_saved_shipping_address')) {
              await writeBook('Changed Street 2', saved.addressId);
            }
            return db.query(sql, values);
          } };
        } });
        const savedInput = { subscriptionRef: long.id, careRevision: original.careRevision,
          savedAddressId: saved.addressId, savedUpdatedAt: saved.updatedAt };
        expect(await racing['subscription.savedAddress'](savedInput, bookContext()))
          .toMatchObject({ ok: false, code: 'starter_subscription_stale' });
        expect(agreement(await schedules(), long.id)).toEqual(original);
        const save = () => dispatchAction(bindings, 'subscription.address', address, customerContext);
        expect(await save()).toMatchObject({ ok: true, value: { appliesFrom: 'next_parcel', replayed: false } });
        expect(await save()).toMatchObject({ ok: true, value: { replayed: true } });
        expect(await bindings.actions['subscription.address'](address, fresh())).toMatchObject({ ok: false, code: 'starter_subscription_stale' });
        const skip = { subscriptionRef: long.id, careRevision: original.careRevision, action: 'skip' };
        expect(await bindings.actions['subscription.command'](skip, fresh())).toMatchObject({ ok: false, code: 'starter_subscription_stale' });
        const change = (input: object) => bindings.actions['subscription.command']({ subscriptionRef: long.id, ...input }, fresh());
        expect(await change({ action: 'pause', pausePreset: '2_weeks' })).toMatchObject({ ok: true });
        const paused = agreement(await schedules(), long.id);
        expect(await change({ action: 'set_pause_resume_date', mode: 'extend' })).toMatchObject({ ok: true });
        expect(await change({ action: 'resume', careRevision: paused.careRevision }))
          .toMatchObject({ ok: false, code: 'starter_subscription_stale' });
        const extended = agreement(await schedules(), long.id);
        expect(Date.parse(extended.pause.pauseEndsAt) - Date.parse(paused.pause.pauseEndsAt)).toBe(14 * 86400000);
        expect(await change({ action: 'resume', careRevision: extended.careRevision })).toMatchObject({ ok: true });
        const current = agreement(await schedules(), long.id);
        expect(current.effectiveAddress).toMatchObject({ appliesFrom: 'next_parcel' });
        expect(current.nextCharge).toEqual(original.nextCharge);
        const { composeSubscriptionCare } = await installed('host/native-composition.ts');
        const at = (delta: number) => composeSubscriptionCare(runtime,
          () => new Date(Date.parse(current.editCutoffAt) + delta).toISOString());
        const reviewed = { ...skip, careRevision: current.careRevision };
        expect(await at(0)(reviewed, fresh())).toMatchObject({ ok: false, code: 'subscription_edit_window_closed' });
        const key = fresh();
        expect(await at(-1)(reviewed, key)).toMatchObject({ ok: true, replayed: false });
        expect(await at(1)(reviewed, key)).toMatchObject({ ok: true, replayed: true });
        const after = await schedules();
        expect(agreement(after, short.id)).toEqual(agreement(before, short.id));
        const skipped = agreement(after, long.id);
        expect(Date.parse(skipped.nextCycleAt) - Date.parse(original.nextCycleAt)).toBe(56 * 86400000);
        await installer!.query("UPDATE public.subscription_cycles SET scheduled_at=$2 WHERE subscription_id=$1 AND status='paid'",
          [long.id, skipped.nextCycleAt]);
        expect(await bindings.actions['subscription.address']({ ...address, careRevision: skipped.careRevision }, fresh()))
          .toMatchObject({ ok: false, code: 'payment_blocked' });
        expect(await bindings.actions['subscription.command']({ ...skip, careRevision: skipped.careRevision }, fresh()))
          .toMatchObject({ ok: false, code: 'subscription_lifecycle_payment_blocked' });
        expect(await accepted()).toEqual(history);
        expect(attempts).toHaveLength(start + 1);
        expect(await read(long.id)).toMatchObject({ line1: address.line1, subdivisionCode: 'CA' });
        expect(await read(short.id)).toEqual(first);
      }
      await installer!.query("UPDATE public.subscription_cycles SET scheduled_at=now()-interval '57 days' WHERE subscription_id=ANY($1)", [ids]);
      const due = (selected: string[], minutes: number) => installer!.query(
        "UPDATE public.subscriptions SET next_cycle_at=now()-$2::int*interval '1 minute' WHERE id=ANY($1)", [selected, minutes]);
      // Bring day 28, then day 56 into the current tax validity window.
      for (const [index, selected] of [[short.id], ids].entries()) {
        await due(selected, 4 - index);
        const before = attempts.length;
        const instant = Date.now();
        // On day 56 of the repaired purchase, overlap a second invocation while
        // the first charge is in flight. Lose its reply before serving the sibling.
        const overlap = !box && selected.length === 2;
        let contender: { state: string; rows: boolean; calls: number } | undefined;
        if (overlap) beforeLostReply = async () => {
          const second = await run(instant);
          contender = { state: second.diagnostics.state, rows: 'renewals' in second, calls: attempts.length - before };
        };
        const outcome = await run(instant);
        if (overlap) expect(contender).toEqual({ state: 'busy', rows: false, calls: 1 });
        for (const subscriptionId of selected) expect(outcome.renewals).toContainEqual(
          expect.objectContaining({ subscriptionId, status: 'awaiting_provider' }));
        const charges = attempts.slice(before);
        expect(charges.map(row => row.amount).sort()).toEqual((index ? [1609, box ? 5897 : 5899] : [box ? 5897 : 5899]));
        for (const charge of charges) {
          expect(charge).toMatchObject({ customer: capture.customer, payment_method: 'pm_test_' + cardBuyer, off_session: true });
          expect(await storedScope(charge.metadata.paymentIntentId!)).toEqual([{ scope }]);
          const settle = paymentEvent(charge);
          expect(await settle()).toMatchObject({ status: 200 });
          expect(await settle()).toMatchObject({ status: 200 });
        }
        // Sorted amounts alone would miss two subscriptions trading charges.
        const verifyCaptures = async () => {
          for (const charge of charges) {
            const { rows } = await installer!.query(`SELECT op.subscription_id, op.state, i.status
              FROM public.subscription_renewal_operations op
              JOIN public.commerce_settlement_intents i ON i.renewal_operation_id=op.id
              JOIN public.payment_truth_events e ON e.settlement_intent_id=i.id
              WHERE i.id=$1 AND e.state='settled' AND e.outcome='captured'`, [charge.metadata.paymentIntentId]);
            expect(rows).toEqual([{ subscription_id: charge.amount === 1609 ? long.id : short.id,
              state: 'succeeded', status: 'settled' }]);
          }
        };
        if (overlap) await verifyCaptures();
        const repeated = await run(Date.now());
        if (overlap) {
          expect(['idle', 'completed']).toContain(repeated.diagnostics.state);
          await verifyCaptures();
        }
        expect(attempts).toHaveLength(before + selected.length);
      }
      expect(new Set(attempts.slice(start).map(row => row.key)).size).toBe(4);
      if (box) {
        const editor = { config, actor: { ...actor, principalRef: principal, customerRef: customer }, commandKey: randomUUID() };
        const read = async () => (await bindings.actions['account.read']({}, editor)).value.subscriptionEditors;
        const before = await read();
        const find = (rows: typeof before, id: string) => rows.find((row: { subscriptionId: string }) => row.subscriptionId === id);
        const boxEditor = find(before, short.id);
        expect(boxEditor).toMatchObject({ canEditUpcomingPackage: true, bundles: [{ editable: true,
          groups: [{ quantity: 2, skus: [sku, other] }, { quantity: 4, skus: [config.offer.products[2]!.sku] }] }] });
        const request = { subscriptionId: short.id, expectedTemplateVersion: boxEditor.templateVersion, action: 'edit_checkout_bundle',
          bundleLineKey: 'short', choices: [{ sku: other, quantity: 2 }, { sku: config.offer.products[2]!.sku, quantity: 4 }] };
        const review = await bindings.actions['subscription.preview']({ request }, editor);
        expect(review).toMatchObject({ ok: true, value: { effectiveCycleAt: boxEditor.nextCycleAt,
          shipping: { currentMinor: 500, proposedMinor: 500 }, taxMinor: null, newTotal: { amountMinor: 5500 } } });
        const accepted = { request: { ...request, quoteAcceptance: review.value.quoteAcceptance } };
        expect(await bindings.actions['subscription.command'](accepted, editor)).toMatchObject({ ok: true, value: { status: 'applied' } });
        expect(await bindings.actions['subscription.command'](accepted, editor)).toMatchObject({ ok: true, value: { status: 'replayed' } });
        const after = await read();
        expect(find(after, short.id)).toMatchObject({ templateVersion: boxEditor.templateVersion + 1,
          bundles: [{ choices: request.choices }] });
        expect(find(after, long.id)).toEqual(find(before, long.id));
        expect(await duties()).toEqual([short, long]);
        // Keep the original day 28 and 56 witnesses above. At day 84 the new allocation
        // changes per-line tax rounding by one cent while the net agreement is unchanged.
        await due([short.id], 2);
        expect((await run(Date.now())).renewals).toContainEqual(
          expect.objectContaining({ subscriptionId: short.id, status: 'awaiting_provider' }));
        expect(attempts).toHaveLength(start + 5);
        const third = attempts[start + 4]!;
        expect(third.amount).toBe(5898);
        expect(await bindings.actions['subscription.preview']({ request: { ...request,
          expectedTemplateVersion: boxEditor.templateVersion + 1 } }, editor)).toMatchObject({ ok: false, code: 'cycle_locked' });
        expect(await paymentEvent(third)()).toMatchObject({ status: 200 });
        expect(find(await read(), long.id)).toEqual(find(before, long.id));
      }
      if (!box) {
        const readSibling = async () => (await installer!.query(
          'SELECT * FROM public.subscriptions WHERE id=$1', [short.id])).rows;
        const sibling = await readSibling();
        expect(sibling).toHaveLength(1);
        decline = true;
        await due([long.id], 2);
        expect((await run(Date.now())).renewals).toContainEqual(expect.objectContaining({ subscriptionId: long.id, status: 'refused' }));
        await verifyManualReview(long.id);
        expect(await readSibling()).toEqual(sibling);
        decline = false;
        expect((await runtime!.query("SELECT public.subscription_command_apply($1,$2,$3,$4,'cancel','{}',now()) AS result",
          [principal, customer, randomUUID(), long.id])).rows[0].result).toMatchObject({ subscriptionStatus: 'cancelled' });
        await due([short.id], 1);
        expect((await run(Date.now())).renewals).toContainEqual(expect.objectContaining({ subscriptionId: short.id, status: 'awaiting_provider' }));
        expect(attempts).toHaveLength(start + 6);
        expect(await paymentEvent(attempts[start + 5]!)()).toMatchObject({ status: 200 });
      }
      await runtime!.query("SELECT public.payment_method_ref_deactivate($1,$2,'test')", [randomUUID(), short.method]);
      // Neither a replay nor a new event ID can grant new consent.
      expect(await event()).toMatchObject({ status: 200 });
      expect(await paymentEvent(capture, true)()).toMatchObject({ status: 200 });
      expect((await runtime!.query(`SELECT public.subscription_method_has_recorded_ref(id) AS recorded,
        public.subscription_method_chargeable_unattended(id,now()) AS chargeable,
        public.subscription_method_health_read(id)->>'payment_method_ref_id' AS current FROM unnest($1::uuid[]) AS u(id)`, [ids])).rows)
        .toEqual(ids.map(() => ({ recorded: true, chargeable: false, current: null })));
      config.offer.independentRenewals = false;
    }
    async function purchaseBox() {
      const sample = config.offer.products[2]!.sku, swapSku = config.offer.products[1]!.sku;
      const groups = [{ quantity: 2, skus: [sku, swapSku] }, { quantity: 4, skus: [sample] }];
      const card = { code: 'PICK', title: { en: 'Pick six', pl: 'Wybierz sześć' },
        permittedPurchaseModes: ['subscription'] as const, contents: { pricing: 'fixed' as const, groups } };
      config.offer.bundleOffers = [card];
      const id = randomUUID(), bundleId = randomUUID();
      await installer!.query(`INSERT INTO public.catalog_bundles(id,code,title,status,composition_constraint)
        VALUES($1,'PICK','Pick six','active',$2)`, [bundleId, { kind: 'choice', version: 1, data: { ...card.contents, editable: true } }]);
      for (const [index, code] of [sku, swapSku, sample].entries()) {
        await setPrice(code, 1500);
        await installer!.query(`INSERT INTO public.catalog_bundle_components(bundle_id,catalog_sku_id,quantity,sort_order)
          SELECT $1,id,4,$3 FROM public.catalog_skus WHERE sku=$2`, [bundleId, code, index]);
      }
      await installer!.query(`INSERT INTO public.catalog_bundle_prices(id,bundle_id,price_list_id,mode,target_price_minor,amount_kind,valid_from)
        SELECT $1,$2,id,'subscription',5000,'net',valid_from FROM public.price_lists WHERE region_code='US' AND status='active'`, [randomUUID(), bundleId]);
      await installer!.query('INSERT INTO public.commerce_promotion_definitions(promotion_id,definition,active) VALUES($1,$2,true)',
        [id, fixedPromotion(id, 500, sample)]);
      const box = { lineKey: 'box', mode: 'subscription', quantity: 1,
        bundle: { code: card.code, choices: [{ sku, quantity: 2 }, { sku: sample, quantity: 4 }] } };
      const extra = { lineKey: 'extra', sku: sample, mode: 'one_time', quantity: 1 };
      const request = { ...input, cart: { ...input.cart, lines: [box, extra] } };
      commandKey = randomUUID();
      const start = attempts.length;
      // The unselected alternative is sold separately. Its price cannot change the box allocation.
      for (const [price, saving, discount, shipping, total] of [
        [1000, 100, 0, 0, 6434], [1499, 500, 500, 500, 6968], [1501, 500, 500, 0, 6435],
      ] as const) {
        await setPrice(swapSku, price);
        await installer!.query('UPDATE public.commerce_promotion_definitions SET definition=$2 WHERE promotion_id=$1',
          [id, fixedPromotion(id, saving, swapSku)]);
        const cart = { ...input.cart, lines: [{ ...extra, sku: swapSku }, box] };
        const offer = await call('offer.validate', { ...input, cart });
        expect(offer, offer.code).toMatchObject({ ok: true, value: {
          discountMinor: discount, shippingMinor: shipping, totalMinor: total, quoteAcceptance: expect.any(String),
        } });
      }
      await setPrice(swapSku, 1500);
      await installer!.query('UPDATE public.commerce_promotion_definitions SET definition=$2 WHERE promotion_id=$1',
        [id, fixedPromotion(id, 500, sample)]);
      const review = await call('offer.validate', request);
      expect(review).toMatchObject({ ok: true, value: { subtotalMinor: 6500, discountMinor: 500,
        shippingMinor: 0, taxMinor: 434, totalMinor: 6434, renewalSchedule: { nextTotalMinor: 5500 } } });
      const { expectedTotal, quoteAcceptance, renewalNotice: { disclosureVersion, renderedDisclosure } } = review.value;
      const checkout = { ...request, expectedTotal, quoteAcceptance, disclosureVersion, renderedDisclosure };
      const create = () => call('checkout.create', checkout);
      const made = await create();
      expect(made).toMatchObject({ ok: true });
      const { orderRef } = made.value;
      expect((await installer!.query(`SELECT source_line_ordinal,quantity,unit_amount_minor::int FROM public.commerce_order_items
        WHERE order_id=$1 ORDER BY line_ordinal`, [orderRef])).rows.map(row =>
        [row.source_line_ordinal, row.quantity, row.unit_amount_minor])).toEqual([
        [1, 1, 834], [2, 1, 833], [3, 1, 834], [4, 3, 833], [5, 1, 1000],
      ]);
      expect((await installer!.query(`SELECT sum(l.quantity)::int AS units
        FROM public.fulfillment_inventory_reservation_lines l JOIN public.fulfillment_inventory_reservations r
          ON r.id=l.reservation_id WHERE r.purchase_order_id=$1`, [orderRef])).rows).toEqual([{ units: 7 }]);
      const initial = attempts[start]!;
      expect(initial.amount).toBe(6434);
      const settle = paymentEvent(initial, true);
      expect(await settle()).toMatchObject({ status: 200 });
      expect(await settle()).toMatchObject({ status: 200 });
      const { subscriptionId: sub } = await repairPaidActivation(runtime, config, orderRef);
      expect(sub).toBeTruthy();
      await installer!.query('UPDATE public.commerce_promotion_definitions SET active=false WHERE promotion_id=$1', [id]);
      expect(await create()).toMatchObject({ ok: true, replayed: true, value: { orderRef } });
      expect(attempts).toHaveLength(start + 1);
      // Before the first renewal, accept a same-price component substitution.
      const principalRef = randomUUID();
      const customerRef = (await installer!.query(`UPDATE public.clients SET principal_id=$2
        WHERE id=(SELECT client_id FROM public.subscriptions WHERE id=$1) RETURNING id`, [sub, principalRef])).rows[0].id;
      const editor = { config, actor: { principalRef, customerRef, operatorRef: null }, commandKey: randomUUID() };
      const history = await bindings.actions['account.orderDetail']({ orderRef, locale: 'en' }, editor);
      expect(history).toMatchObject({ ok: true, value: { order: { orderId: orderRef, total: { amountMinor: 6434 },
        discount: { amountMinor: 500 }, tax: { amountMinor: 434 }, groups: [],
        purchaseLines: expect.arrayContaining([expect.objectContaining({ mode: 'one_time' })]),
      } } });
      const edit = (first: string, version: number) => ({
        subscriptionId: sub, expectedTemplateVersion: version, action: 'edit_checkout_bundle', bundleLineKey: 'box',
        choices: [{ sku: first, quantity: 2 }, { sku: sample, quantity: 4 }],
      });
      const swap = async (first: string, version: number) => {
        const request = edit(first, version);
        const review = await bindings.actions['subscription.preview']({ request }, editor);
        expect(review).toMatchObject({ ok: true, value: { newTotal: { currency: 'USD', amountMinor: 5500 } } });
        const confirmed = { request: { ...request, quoteAcceptance: review.value.quoteAcceptance } };
        const save = () => bindings.actions['subscription.command'](confirmed, editor);
        if (version === 1) {
          for (const [a, b] of [[2, 3], [2, 5], [3, 3]]) {
            const invalid = { ...request, choices: [{ sku: first, quantity: a }, { sku: sample, quantity: b }] };
            expect(await bindings.actions['subscription.preview']({ request: invalid }, editor)).toMatchObject({ ok: false });
            expect(await bindings.actions['subscription.command']({ request: { ...invalid, quoteAcceptance: review.value.quoteAcceptance } },
              editor)).toMatchObject({ ok: false });
          }
          await installer!.query('UPDATE public.catalog_bundle_prices SET target_price_minor=5100 WHERE bundle_id=$1', [bundleId]);
          expect(await save()).toMatchObject({ ok: false, code: 'starter_quote_refresh_required' });
          await installer!.query('UPDATE public.catalog_bundle_prices SET target_price_minor=5000 WHERE bundle_id=$1', [bundleId]);
          const fresh = await bindings.actions['subscription.preview']({ request }, editor);
          expect(fresh).toMatchObject({ ok: true });
          confirmed.request.quoteAcceptance = fresh.value.quoteAcceptance;
        }
        expect(await bindings.actions['subscription.command']({ request: { ...confirmed.request,
          quoteAcceptance: 'not-a-review' } }, editor)).toMatchObject({ ok: false, code: 'starter_quote_refresh_required' });
        expect(await save()).toMatchObject({ ok: true, value: { status: 'applied', templateVersion: version + 1 } });
        expect(await save()).toMatchObject({ ok: true, value: { status: 'replayed', templateVersion: version + 1 } });
        editor.commandKey = randomUUID();
        expect(await save()).toMatchObject({ ok: false, code: 'subscription_edit_stale_template' });
      };
      await swap(swapSku, 1);
      await installer!.query("UPDATE public.subscription_cycles SET scheduled_at=now()-interval '29 days' WHERE subscription_id=$1", [sub]);
      for (const [index, chosen] of [swapSku, sku].entries()) {
        if (index) await swap(sku, 2);
        await installer!.query("UPDATE public.subscriptions SET next_cycle_at=now()-$2::int*interval '1 minute' WHERE id=$1", [sub, 3 - index]);
        if (!index) expect(await bindings.actions['subscription.preview']({ request: edit(sku, 2) }, editor))
          .toMatchObject({ ok: false, code: 'edit_window_closed' });
        if (index) {
          // A valid first-cycle seal has the same amount at every ordinal after
          // this swap. Attach it to the real, freshly built second snapshot.
          const { createNativeRenewalCodec, createPostgresRenewalStore } =
            require('@openlup/platform/subscriptions') as typeof import('@openlup/platform/subscriptions');
          const codec = createNativeRenewalCodec();
          const db = await runtime!.connect();
          try {
            await db.query('BEGIN');
            const store = createPostgresRenewalStore(db, codec, work => work(db));
            const now = new Date().toISOString();
            const due = (await store.listDue(50, now)).find(row => row.subscriptionId === sub)!;
            const current = await store.buildCycleSnapshots(due);
            const prior = (await db.query('SELECT cycle_snapshot FROM public.subscription_renewal_operations WHERE subscription_id=$1', [sub])).rows[0].cycle_snapshot;
            const replay = await store.claimDue({ snapshot: codec.decode(prior), workerId: 'replay', now: prior.pricingSnapshot.taxCalculationExpiresAt });
            expect(replay).toMatchObject({ state: 'succeeded', replayed: true, acquired: false });
            const snapshot = codec.withTax!(current, prior.pricingSnapshot);
            expect(snapshot.orderSnapshot.lines).toContainEqual(expect.objectContaining({ sku }));
            expect(snapshot.pricingSnapshot.totalAmountMinor).toBe(prior.totalAmountMinor);
            await expect(store.claimDue({ snapshot, workerId: 'stale-quote', now }))
              .rejects.toMatchObject({ code: '22023', message: 'subscription_renewal_snapshot_stale' });
          } finally {
            await db.query('ROLLBACK');
            db.release();
          }
        }
        const result = await run(Date.now());
        expect(result.renewals).toContainEqual(expect.objectContaining({ subscriptionId: sub, status: 'awaiting_provider' }));
        const charge = attempts[start + index + 1]!;
        expect(charge).toMatchObject({ off_session: true, amount: 5897 });
        expect(await paymentEvent(charge)()).toMatchObject({ status: 200 });
        expect((await installer!.query(`SELECT k.sku,sum(item.quantity)::int AS count
          FROM public.commerce_settlement_intents i JOIN public.commerce_orders o ON o.renewal_operation_id=i.renewal_operation_id
          JOIN public.commerce_order_items item ON item.order_id=o.id JOIN public.catalog_skus k ON k.id=item.sku_id
          WHERE i.id=$1 GROUP BY k.sku`, [charge.metadata.paymentIntentId])).rows)
          .toEqual(expect.arrayContaining([{ sku: chosen, count: 2 }, { sku: sample, count: 4 }]));
      }
      const { createPostgresOrderRefunds } = require('@openlup/platform/payments');
      const { detail, inspect } = await refundReaders(orderRef, editor);
      const renewals = async () => (await installer!.query(`SELECT s.status,s.template_version,s.next_cycle_at,
          i.id,i.status AS payment,i.amount_minor,i.settled_at,o.id AS order_id,o.status AS order_status
        FROM public.subscriptions s JOIN public.subscription_renewal_operations r ON r.subscription_id=s.id
        JOIN public.commerce_settlement_intents i ON i.renewal_operation_id=r.id
        JOIN public.commerce_orders o ON o.renewal_operation_id=r.id WHERE s.id=$1 ORDER BY i.id`, [sub])).rows;
      const before = await renewals();
      expect(before).toHaveLength(2);
      const refunds = createPostgresOrderRefunds({ db: runtime, adapter: { capabilities: paymentAdapter.capabilities } });
      const providerEventId = 'evt_' + randomUUID();
      const refund = paymentEvent(initial, false, { refund: true, refundMinor: 894, providerEventId });
      expect(await refund()).toMatchObject({ status: 200 });
      const cmd = { orderId: orderRef, idempotencyKey: randomUUID(), providerEventId,
        target: { kind: 'lines', lines: [{ sourceOrdinal: 1, quantity: 1 }] } };
      expect(await refund()).toMatchObject({ status: 200, data: { replayed: true } });
      expect(await refunds.request(cmd)).toEqual({ status: 'unsupported' });
      expect((await detail()).refundBalance).toMatchObject({ status: 'payment_review', remainingMinor: null });
      expect(await refunds.recordExternal(cmd)).toMatchObject({ status: 'settled', correction: {
        fromMinor: 0, toMinor: 894, positions: [{ netDeltaMinor: -834, taxDeltaMinor: -60 }] } });
      expect(await refunds.recordExternal(cmd)).toMatchObject({ replayed: true });
      expect((await detail()).refundBalance).toMatchObject({ status: 'tax_review', remainingMinor: null });
      await correct(cmd);
      await correct(cmd);
      expect((await detail()).refundBalance).toEqual({ status: 'confirmed', currency: 'USD', remainingMinor: 5540, taxCorrectionMinor: 60, groups: [] });
      expect((await inspect()).refundBalance).toEqual((await detail()).refundBalance);
      const rest = { orderId: orderRef, idempotencyKey: randomUUID(), providerEventId: 'evt_' + randomUUID(), target: { kind: 'remaining' } };
      const finish = paymentEvent(initial, false, { refund: true, providerEventId: rest.providerEventId });
      expect(await finish()).toMatchObject({ status: 200 });
      await expect(correct({ ...rest, target: cmd.target })).rejects.toThrow('payment_refund_quantity_exceeded');
      await expect(correct(rest)).rejects.toThrow('lost_tax_reply');
      expect((await inspect()).refundBalance).toEqual({ status: 'tax_review', currency: 'USD', remainingMinor: null, groups: [] });
      expect(await detail()).toMatchObject({ status: 'refunded', refunds: [
        { amountMinor: 894, status: 'settled' }, { amountMinor: 5540, status: 'settled' },
      ], refundBalance: { status: 'tax_review', remainingMinor: null } });
      expect(await correct(rest)).toMatchObject({ replayed: true, amountMinor: 5540 });
      await correct(rest);
      expect((await detail()).refundBalance).toEqual({ status: 'confirmed', currency: 'USD', remainingMinor: 0, taxCorrectionMinor: 434, groups: [] });
      const rich = await inspect();
      expect(rich.refundBalance).toEqual((await detail()).refundBalance);
      const summary = await dispatchAction(bindings, 'operator.order', { orderRef },
        { config, actor: { ...actor, operatorRef: randomUUID() }, commandKey: randomUUID() });
      expect(summary.ok).toBe(true);
      expect(rich.purchaseLines?.length).toBeGreaterThan(0);
      expect(rich.bundleComponents?.length).toBeGreaterThan(0);
      expect(rich.refunds).toHaveLength(2);
      const purchaseKeys = ['purchaseLines', 'bundleComponents', 'refunds', 'refundBalance'];
      expect(Object.keys(rich).filter(key => purchaseKeys.includes(key))).toEqual(purchaseKeys);
      expect(rich).not.toHaveProperty('activationPending');
      expect(summary.value.purchaseLines).toEqual(rich.purchaseLines);
      expect(summary.value.refunds).toEqual(rich.refunds);
      expect(summary.value).not.toHaveProperty('refundBalance');
      expect(summary.value).not.toHaveProperty('bundleComponents');
      expect(corrections.size).toBe(2);
      expect(calls.map(r => [r.intent, r.fromMinor, r.toMinor])).toEqual([
        ['apply', 0, 894], ['apply', 894, 6434], ['recover', 894, 6434],
      ]);
      expect(calls[2]).toEqual({ ...calls[1], intent: 'recover' });
      expect(calls.filter(r => r.intent === 'apply').flatMap(r => r.positions)).toHaveLength(5);
      expect(await renewals()).toEqual(before);
      expect(attempts).toHaveLength(start + 3);
    }
  } finally {
    await installer!.query('UPDATE public.payment_capture_time_test_qualification SET provider_ref=$1', [providerKind]);
    await bindings.close();
  }
}
