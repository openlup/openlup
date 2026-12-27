import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { execFile, execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { createConnection, createServer, type Server } from 'node:net';
import { chromium } from '@playwright/test';
import { resolve } from 'node:path';
import { env as processEnvironment } from 'node:process';
import { promisify } from 'node:util';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPlatformPostgresMigrationRunner, qualifiedPostgresStartupOptions } from '@openlup/platform/migrations';
import * as subscriptions from '@openlup/platform/subscriptions';
import { createPostgresRenewalReservationPort } from '@openlup/platform/inventory';
import { createPostgresSandboxPaymentSimulator } from '@openlup/platform/payments';
import { createCheckoutPaymentContinuationCodec } from '@openlup/platform/commerce/server';
import { sandboxRecoveryPolicy } from '../../examples/neutral-store/owned/acquisition-policy.ts';
import { ACQUISITION_TERMS_CAPABILITY } from '@openlup/platform/pricing';
import { createGuardedEmailTransport, createInMemoryEmailTransport, createPostgresTransactionalDeliveryStore } from '@openlup/platform/communications';
import { createStoreEmailDelivery } from '../../examples/neutral-store/host/email-delivery.ts';
import { createLifecycleNoticeHost } from '../../examples/neutral-store/host/lifecycle-notices.ts';
import { retryNextStep } from '../../examples/neutral-store/host/scheduled-renewal.ts';
import { createPrivateCapture } from '../../examples/neutral-store/host/private-capture.ts';
import { createPostgresOperatorIdentityStore, createPostgresAccountLinkStore, createDirectOperatorInvitationStore } from '@openlup/platform/identity';
import { configurations } from '../../examples/neutral-store/owned/store.config.ts';
import { composeRenewalSandbox } from '../../examples/neutral-store/host/renewal-sandbox.ts';
import { createPostgresPaidFulfillmentHandoffStore, createPostgresFulfillmentStockSyncPort } from '@openlup/platform/fulfillment';
import { applyDemoSeed, demonstrationMarker } from '../../examples/neutral-store/installation/install.ts';
import type { ActionResult, Operation } from '../../examples/neutral-store/shared/api.ts';
import { parseHostArguments } from '../../examples/neutral-store/shared/config.ts';
import { isRecord } from '../../examples/neutral-store/shared/offer.ts';
import { closePostgres, dockerAvailable, postgresTeardownTimeoutMs, runPostgresContainer,
  waitForPostgresTcpReady, type PostgresContainer } from '../helpers/postgresContainer.js';
import type { NativeRetryDriverOptions, SubscriptionQueryExecutor } from '@openlup/platform/subscriptions';
import type { RenewalReadback } from '@openlup/platform/subscriptions/contracts';

const sha = (value: string) => createHash('sha256').update(value).digest('hex');
const upper = (value: string) => value.toUpperCase();
const runBrowser = promisify(execFile);
let starterUiBuilt = false;

describe.each(Object.values(configurations))('$id recurring recovery HTTP boundary', config => {
  let container: PostgresContainer | undefined;
  let owner: Pool, migration: Pool, runtime: Pool;
  let host: ChildProcess | undefined;
  let hostPort: number | undefined;
  let listener: Server | undefined;
  let base: string, state: string, runtimeUrl: string, keyringFile: string;
  let logs = '';
  let witnessedCustomerCooldown = false;
  let witnessedOperatorCooldown = false;
  const outputs: string[] = [];
  const privateValues = new Set<string>();
  const cookies = new Map<string, string>();

  async function call(operation: Operation, payload: Record<string, unknown>, actor?: string, key = randomUUID()) {
    const response = await fetch(`${base}/api/actions/${operation}`, { method: 'POST', headers: {
      Origin: base, 'Content-Type': 'application/json', 'X-Starter-Request': '1', 'Idempotency-Key': key,
      ...(actor && cookies.has(actor) ? { Cookie: cookies.get(actor)! } : {}),
    }, body: JSON.stringify(payload) });
    const cookie = response.headers.get('set-cookie');
    if (actor && cookie) cookies.set(actor, cookie.split(';')[0]!);
    const result = await response.json() as ActionResult;
    if (operation === 'operator.recovery' || operation === 'payment.recover') outputs.push(JSON.stringify(result));
    return result;
  }
  async function stopHost() {
    hostPort = undefined;
    if (host && host.exitCode === null && host.signalCode === null) {
      const exited = once(host, 'exit'); host.kill('SIGTERM'); await exited;
    }
    host = undefined; cookies.clear();
  }
  async function startHost(reporting = false) {
    const hostUrl = new URL(runtimeUrl); hostUrl.password = ''; hostUrl.protocol = 'postgresql:';
    parseHostArguments(['--database-url', hostUrl.toString()]);
    host = spawn(process.execPath, ['--experimental-strip-types', resolve('tests/helpers/neutralStoreScenario.mjs'),
      '--sandbox-retry-proof', '--configuration', config.id, '--port', new URL(base).port, '--database-url', hostUrl.toString(),
      '--quote-acceptance-key-file', keyringFile, ...(reporting ? ['--fixture-recovery-reader'] : [])],
    { cwd: state, env: { ...processEnvironment, PGPASSWORD: 'synthetic-conformance' }, stdio: ['ignore', 'pipe', 'pipe'] });
    await new Promise<void>((done, fail) => {
      const timer = setTimeout(() => fail(new Error('recovery_host_start_timeout')), 15_000);
      const failed = () => { clearTimeout(timer);
        void writeFile(resolve('.context/scratch/r2a', `startup-${config.id}.private.log`), logs, { mode: 0o600 })
          .finally(() => fail(new Error('recovery_host_start_failed'))); };
      host!.once('error', failed); host!.once('exit', failed);
      host!.stderr?.on('data', (data: Buffer) => { logs += data.toString(); });
      let output = '';
      host!.stdout?.on('data', (data: Buffer) => {
        logs += data.toString();
        output += data.toString();
        const port = /Neutral store local candidate: http:\/\/127\.0\.0\.1:(\d+)\n/.exec(output)?.[1];
        if (port) {
          hostPort = Number(port);
          clearTimeout(timer); host!.removeListener('error', failed); host!.removeListener('exit', failed); done();
        }
      });
    });
  }
  async function signIn(email: string, operator = false) {
    privateValues.add(email);
    const mailbox = resolve(state, '.context/captured-messages/identity.jsonl');
    const messages = async () => (await readFile(mailbox, 'utf8').catch(error => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return '';
      throw error;
    })).trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
    const source = operator
      ? 'public.operator_identity_challenges challenge JOIN public.platform_human_principals client ON client.principal_id=challenge.principal_id'
      : 'public.customer_identity_challenges challenge JOIN public.clients client ON client.id=challenge.client_id';
    const wait = Number((await owner.query(`SELECT GREATEST(0,extract(epoch FROM
      (max(challenge.created_at)+interval '60.1 seconds'-now()))*1000) AS wait_ms
      FROM ${source} WHERE client.email=$1`, [email])).rows[0].wait_ms);
    if (wait > 0) {
      // Witness the real 60-second challenge cooldown once per actor class before
      // aging consumed challenge timestamps past the window instead of sleeping 60 s.
      if ((!operator && !witnessedCustomerCooldown) || (operator && !witnessedOperatorCooldown)) {
        const beforeCooldown = new Set((await messages()).filter(row => row.email === email).map(row => row.token));
        expect((await call(operator ? 'auth.operator' : 'auth.request', { email }, email)).ok).toBe(true);
        await new Promise(done => setTimeout(done, 250));
        const cooldownIssued = (await messages()).filter(row => row.email === email && typeof row.token === 'string' && !beforeCooldown.has(row.token));
        expect(cooldownIssued).toEqual([]);
        if (operator) witnessedOperatorCooldown = true;
        else witnessedCustomerCooldown = true;
      }
      if (operator) {
        // The shared operator also has a five-per-hour limit. Isolate consumed codes only.
        await owner.query(`UPDATE public.operator_identity_challenges
          SET created_at = created_at - interval '61 minutes',
              expires_at = expires_at - interval '61 minutes',
              used_at = used_at - interval '61 minutes'
          WHERE principal_id IN (SELECT principal_id FROM public.platform_human_principals WHERE email=$1)
            AND used_at IS NOT NULL`, [email]);
      } else {
        await owner.query(`UPDATE public.customer_identity_challenges
          SET created_at = created_at - interval '2 minutes',
              expires_at = expires_at - interval '2 minutes',
              used_at = used_at - interval '2 minutes'
          WHERE client_id IN (SELECT id FROM public.clients WHERE email=$1)
            AND used_at IS NOT NULL`, [email]);
      }
    }
    const priorTokens = new Set((await messages()).filter(row => row.email === email).map(row => row.token));
    const requested = await call(operator ? 'auth.operator' : 'auth.request', { email }, email);
    expect(requested.ok).toBe(true);
    // Operator acceptance deliberately precedes private mailbox delivery.
    let message: { token: string } | undefined;
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      message = (await messages()).filter(row => row.email === email && typeof row.token === 'string'
        && !priorTokens.has(row.token)).at(-1);
      if (message) break;
      await new Promise(done => setTimeout(done, 25));
    }
    if (!message) throw new Error('recovery_challenge_missing');
    privateValues.add(message.token);
    expect((await call(operator ? 'auth.operator' : 'auth.verify', { token: message.token }, email)).ok).toBe(true);
  }
  async function createOrder(email: string, mode: 'one_time' | 'subscription' = 'subscription') {
    privateValues.add(email);
    const payload = { locale: 'en', email, configuration: config.id,
      acquisitionCapability: ACQUISITION_TERMS_CAPABILITY,
      country: config.market.country, termsAccepted: true, termsRevision: config.legal.revision,
      firstName: 'Example', lastName: 'Buyer', phone: '000000000', line1: '1 Example Lane',
      city: 'Example City', postalCode: '00000', cart: { schemaVersion: 1, configuration: config.id,
        mode, cadenceDays: mode === 'subscription' ? config.offer.defaultCadenceDays : null,
        lines: [{ sku: config.offer.products[0]!.sku, quantity: 1 }] } };
    const quote = await call('offer.validate', payload);
    if (!quote.ok || !isRecord(quote.value)) throw new Error('recovery_quote_required');
    const result = await call('checkout.create', { ...payload,
      ...(isRecord(quote.value.renewalNotice) ? quote.value.renewalNotice : {}), quoteAcceptance: quote.value.quoteAcceptance, expectedTotal: quote.value.expectedTotal });
    if (!result.ok || !isRecord(result.value) || typeof result.value.orderRef !== 'string'
      || typeof result.value.token !== 'string') throw new Error('recovery_checkout_required');
    privateValues.add(result.value.token);
    return { orderRef: result.value.orderRef, token: result.value.token };
  }
  async function transaction<T>(work: (db: SubscriptionQueryExecutor) => Promise<T>): Promise<T> {
    const db = await runtime.connect();
    try { await db.query('BEGIN'); const result = await work(db); await db.query('COMMIT'); return result; }
    catch (error) { await db.query('ROLLBACK'); throw error; } finally { db.release(); }
  }
  const operatorEmail = `operator-${config.id}@example.test`;
  let administratorId: string;
  async function administrator() {
    if (!administratorId) {
      const identity = createPostgresOperatorIdentityStore({ connectionString: container!.connectionString });
      try { administratorId = (await identity.bootstrapFirstAdministrator({ email: operatorEmail })).principalId; }
      finally { await identity.close(); }
    }
    return administratorId;
  }
  async function declined(registered = false, { email = `recover-${randomUUID()}@example.test`, overdue = false } = {}) {
    if (registered) {
      const accounts = createPostgresAccountLinkStore({ connectionString: runtimeUrl });
      try { await accounts.createAccount({ email, principalId: randomUUID(), acquisitionSource: 'local-demonstration', lifecycleStage: 'customer' }); }
      finally { await accounts.close(); }
    }
    const initial = await createOrder(email);
    const paid = await call('payment.simulate', { ...initial, outcome: 'captured' });
    expect(paid.ok).toBe(true);
    const activation = (await runtime.query('SELECT subscription_id FROM public.subscription_activations WHERE order_id=$1', [initial.orderRef])).rows[0];
    if (!activation?.subscription_id) throw new Error('recovery_activation_required');
    const subscriptionId: string = activation.subscription_id;
    // Recovery links use the real database clock. Let the promised 24h delay
    // elapse before issuing a short-lived authorization for the unpaid renewal.
    if (overdue) await owner.query(`WITH aged AS (
      UPDATE public.subscriptions SET next_cycle_at=date_trunc('milliseconds',now())-interval '25 hours'
      WHERE id=$1 RETURNING id,next_cycle_at,cadence_days
    ) UPDATE public.subscription_cycles c SET scheduled_at=aged.next_cycle_at-aged.cadence_days*interval '1 day'
      FROM aged WHERE c.subscription_id=aged.id AND c.status='paid'`, [subscriptionId]);
    const dueAt = (await runtime.query('SELECT next_cycle_at FROM public.subscriptions WHERE id=$1', [subscriptionId])).rows[0].next_cycle_at.toISOString();
    const codec = subscriptions.createNativeRenewalCodec();
    const store = subscriptions.createPostgresRenewalStore(runtime, codec, transaction);
    const due = (await store.listDue(500, dueAt)).find(row => row.subscriptionId === subscriptionId);
    if (!due) throw new Error('recovery_due_required');
    const method = await subscriptions.createPostgresPurchaseRenewalWriter(runtime).readMethod(subscriptionId);
    const lifecycle = subscriptions.createPostgresRetryLifecycleBinding({ executor: runtime, withTransaction: transaction,
      settlement: db => subscriptions.createPostgresRenewalSettlementPort(db, codec, transaction), correlate: wire => codec.decode(wire).cycle,
      failureTemplate: 'failed', recoveryPath: '/account/payment/recover' });
    const rail = subscriptions.createPostgresSandboxRenewalRail(runtime, { scenario: 'declined', now: () => dueAt });
    const result = await subscriptions.runOneAutomaticSubscriptionRenewal({ store, settlement: lifecycle.settlement,
      failureHandoff: lifecycle.failureHandoff, inventory: createPostgresRenewalReservationPort(runtime),
      paymentRails: { resolve: () => rail }, workerId: 'starter-recovery-proof', policy: subscriptions.createSandboxRenewalPolicy(String(method!.methodRef)) }, due, dueAt);
    expect(result.status).toBe('refused');
    const row = await subscriptions.createPostgresRetryStore(runtime).read(result.operationId);
    if (!row?.caseId) throw new Error('recovery_obligation_required');
    return { email, initial, subscriptionId, due, codec, method: method!, row, operationId: result.operationId };
  }
  async function issue(f: Awaited<ReturnType<typeof declined>>, expires = 86400) {
    const raw = 'rcv_' + randomBytes(32).toString('base64url');
    privateValues.add(raw);
    const result = await runtime.query('SELECT public.dunning_lifecycle_issue_recovery_token($1,$2,now()+$3*interval \'1 second\') AS result', [f.row.caseId, sha(raw), expires]);
    expect(result.rows[0].result.issued).toBe(true);
    return raw;
  }
  async function digest() {
    const result: string[] = [];
    for (const table of ['commerce_orders', 'commerce_settlement_intents', 'payment_truth_events', 'payment_simulator_attempts',
      'subscription_activations', 'subscriptions', 'subscription_cycles', 'subscription_retry_obligations',
      'subscription_retry_recovery_authorizations', 'subscription_retry_receipts', 'commerce_checkout_recovery_tokens']) {
      const rows = (await owner.query(`SELECT to_jsonb(t)::text AS row,xmin::text AS version FROM public.${table} t ORDER BY to_jsonb(t)::text`)).rows;
      result.push(sha(JSON.stringify(rows)));
    }
    return sha(result.join('\n'));
  }
  beforeAll(async () => {
    if (!await dockerAvailable()) throw new Error('Recovery proof requires Docker PostgreSQL');
    await mkdir(resolve('.context/scratch'), { recursive: true });
    state = await mkdtemp(resolve('.context/scratch', `starter-recovery-${config.id}-`));
    keyringFile = resolve(state, 'quote-acceptance-keyring.json');
    const current = randomBytes(32).toString('base64url');
    privateValues.add(current);
    await writeFile(keyringFile, JSON.stringify({ current }), { mode: 0o600 });
    container = await runPostgresContainer({ name: `starter-recovery-${config.id}-${process.pid}`, database: 'neutral_store', password: 'synthetic-conformance' });
    if (!await waitForPostgresTcpReady(container.connectionString)) throw new Error('Recovery PostgreSQL unavailable');
    owner = new Pool({ connectionString: container.connectionString });
    for (const role of ['starter_runtime', 'starter_restore']) await owner.query(`CREATE ROLE ${role} LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD 'synthetic-conformance'`);
    const selection = { generation: 'qualified-v2', roleMode: 'installer-managed', bootstrapLogin: 'postgres', migrationLogin: 'postgres', runtimeLogin: 'starter_runtime', restoreLogin: 'starter_restore' } as const;
    migration = new Pool({ connectionString: container.connectionString, options: qualifiedPostgresStartupOptions(selection) });
    const runner = createPlatformPostgresMigrationRunner({ connectionString: container.connectionString }, { installation: selection, poolFactory: () => migration });
    await runner.apply(); expect((await runner.status()).pending).toEqual([]);
    await owner.query(`COMMENT ON DATABASE neutral_store IS '${demonstrationMarker}'`);
    await applyDemoSeed(config, { connection: owner, installRole: 'postgres', runtimeRole: 'starter_runtime',
      stock: createPostgresFulfillmentStockSyncPort(owner, { sourceKey: `starter-demo:${config.id}`, readLocalInventoryStock: async () => [] }),
      close: async () => {} });
    const url = new URL(container.connectionString); url.username = 'starter_runtime'; url.password = 'synthetic-conformance'; runtimeUrl = url.toString();
    runtime = new Pool({ connectionString: runtimeUrl });
    expect((await runtime.query("SELECT current_user,(SELECT rolsuper OR rolbypassrls FROM pg_roles WHERE rolname=current_user) AS elevated")).rows[0]).toEqual({ current_user: 'starter_runtime', elevated: false });
    // Captured notices include the origin and must replay byte-for-byte after a real host restart.
    listener = createServer(socket => {
      if (!hostPort) { socket.destroy(); return; }
      const upstream = createConnection({ host: '127.0.0.1', port: hostPort });
      socket.on('error', () => upstream.destroy());
      upstream.on('error', () => socket.destroy());
      socket.once('close', () => upstream.destroySoon());
      upstream.once('close', () => socket.destroySoon());
      socket.pipe(upstream).pipe(socket);
    }).listen(0, '127.0.0.1');
    await once(listener, 'listening');
    const address = listener.address();
    if (!address || typeof address === 'string') throw new Error('recovery_port_required');
    base = `http://${address.address}:${address.port}`;
    await startHost();
  }, 60_000);
  afterAll(async () => {
    try {
      await stopHost();
      const output = [logs, ...outputs].join('\n');
      for (const value of privateValues) expect(output.includes(value), 'private mailbox material in output').toBe(false);
    } finally {
      if (listener?.listening) await new Promise<void>(done => listener!.close(() => done()));
      await closePostgres(container, [owner, migration, runtime].filter(Boolean));
      if (state) await rm(state, { recursive: true, force: true });
    }
  }, postgresTeardownTimeoutMs);

  it('lets one operator win a buyer and worker race, then reconciles the original attempt only', async () => {
    const f = await declined(true, { overdue: true }), sibling = await declined(false, { email: f.email });
    const token = await issue(f);
    const email = operatorEmail, actor = await administrator();
    await signIn(email, true);
    await signIn(f.email);
    const command = { operationId: f.operationId, expectedAttempt: 1 };
    const support = () => call('operator.dunningList', { supportFor: f.operationId }, email);
    await owner.query("INSERT INTO public.platform_communication_operators(principal_id,active) VALUES($1,true) ON CONFLICT(principal_id) DO UPDATE SET active=true", [actor]);
    const customerRef = (await runtime.query('SELECT client_id FROM public.subscriptions WHERE id=$1', [f.subscriptionId])).rows[0].client_id;
    const link = { customerRef, caseRef: f.row.caseId, locale: config.market.defaultLocale,
      renewal: { ...command, orderId: f.row.orderId, subscriptionId: f.subscriptionId } };
    expect(await support()).toMatchObject({ value: { items: [{ operationId: f.operationId, subscriptionId: f.subscriptionId,
      support: { customerRef, caseRef: f.row.caseId, link: 'eligible' } }] } });
    expect((await call('operator.recovery', { ...link, renewal: { ...link.renewal, orderId: sibling.row.orderId } }, email)).ok).toBe(false);
    await owner.query('UPDATE public.platform_communication_operators SET active=false WHERE principal_id=$1', [actor]);
    expect((await call('operator.recovery', link, email)).ok).toBe(false);
    await owner.query('UPDATE public.platform_communication_operators SET active=true WHERE principal_id=$1', [actor]);
    const retryKey = randomUUID();
    const retry = (input = command, key = randomUUID()) => call('operator.dunningRetry', input, email, key);
    const details = { token, orderRef: f.row.orderId, includeDetails: true, action: 'authorize' };
    const siblingState = async () => (await runtime.query(`SELECT s.xmin::text, o.xmin::text AS obligation,
      i.xmin::text AS intent, c.xmin::text AS cycle, a.xmin::text AS customer_order
      FROM public.subscriptions s JOIN public.subscription_retry_obligations o ON o.subscription_id=s.id
      JOIN public.commerce_settlement_intents i ON i.id=o.settlement_intent_id
      JOIN public.subscription_cycles c ON c.id=o.cycle_id JOIN public.commerce_orders a ON a.id=o.order_id
      WHERE s.id=$1`, [sibling.subscriptionId])).rows;
    const before = await siblingState();
    expect(before).toHaveLength(1);
    expect((await call('payment.recover', { ...details, operationRef: sibling.operationId }, f.email)).ok).toBe(false);
    // Only the first renewal has passed its promised retry date.
    expect(await call('operator.dunningList', {}, email)).toMatchObject({ value: { items: expect.arrayContaining([
      expect.objectContaining({ operationId: f.operationId, state: 'retry_scheduled', attemptCount: 1, retryEligible: true }),
      expect.objectContaining({ operationId: sibling.operationId, state: 'retry_scheduled', attemptCount: 1, retryEligible: false,
        nextRetryAt: new Date(sibling.row.nextRetryAt!).toISOString() }),
    ]) } });
    expect(await retry({ ...command, operationId: sibling.operationId })).toEqual({ ok: false, code: 'starter_dunning_retry_not_due' });
    const writer = subscriptions.createPostgresPurchaseRenewalWriter(runtime);
    await writer.transitionMethod({ subscriptionId: f.subscriptionId, eventKey: randomUUID(), expectedState: 'healthy',
      healthState: 'mandate_not_chargeable_unattended', methodRef: String(f.method.methodRef), evidenceRef: 'revoked' });
    const sandbox = composeRenewalSandbox({ executor: runtime, withTransaction: transaction, codec: f.codec,
      config: { ...config.renewal, sandbox: { initial: 'declined', retry: 'ambiguous' } }, now: () => new Date().toISOString(),
      failureTemplate: 'failed', recoveredTemplate: 'recovered', recoveryPath: '/recover' });
    let workerDispatches = 0;
    let beforePrepare: (() => Promise<void>) | undefined;
    const worker = subscriptions.createNativeRetryDriver({ executor: runtime, async withTransaction(work) {
      await beforePrepare?.();
      return transaction(work);
    },
      decode: f.codec.decode, ...sandbox.retry, validateInput: sandbox.policy.validateInput,
      payments: { ...sandbox.retry.payments, execute: async input => { workerDispatches++; return sandbox.retry.payments.execute(input); } },
      classifyFailure: sandbox.policy.classifyFailure, failureTemplate: 'failed', recoveryPath: '/recover' });
    const unavailable = async () => {
      expect(await call('payment.recover', details, f.email)).toMatchObject({ value: { state: 'method_unavailable', renewal: { nextRetryAt: null } } });
      expect(await call('operator.dunningList', {}, email)).toMatchObject({ value: { items: expect.arrayContaining([
        expect.objectContaining({ operationId: f.operationId, retryEligible: false, state: 'review_required', nextRetryAt: null })]) } });
      expect(await call('account.read', {}, f.email)).toMatchObject({ value: { renewal: { subscriptions: expect.arrayContaining([
        expect.objectContaining({ subscriptionId: f.subscriptionId, review: expect.objectContaining({ nextRetryAt: null }) })]) } } });
      expect((await retry()).ok).toBe(false);
    };
    await unavailable();
    const updateEvidence = async (evidenceRef: string, expectedState: 'healthy' | 'mandate_not_chargeable_unattended' = 'healthy') => {
      await writer.transitionMethod({ subscriptionId: f.subscriptionId, eventKey: randomUUID(), expectedState,
        healthState: 'healthy', methodRef: String(f.method.methodRef), evidenceRef });
    };
    await updateEvidence('repair-evidence', 'mandate_not_chargeable_unattended');
    await sandbox.refresh();
    await unavailable();
    const unprepared = await digest();
    expect(await worker.run(new Date().toISOString(), 10)).toEqual([]);
    expect(workerDispatches).toBe(0);
    expect(await digest()).toBe(unprepared);
    await updateEvidence('sandbox:previous');
    await sandbox.refresh();
    // Same method, new evidence committed after the mandate read but before preparation.
    beforePrepare = () => updateEvidence('sandbox:confirmed');
    await worker.run(new Date().toISOString(), 10);
    beforePrepare = undefined;
    expect((await writer.readMethod(f.subscriptionId))?.evidenceRef).toBe('sandbox:confirmed');
    expect(workerDispatches).toBe(0);
    expect(await digest()).toBe(unprepared);
    expect((await retry({ ...command, expectedAttempt: 2 })).ok).toBe(false);
    expect((await call('payment.recover', { ...details, expectedAttempt: 2 }, f.email)).ok).toBe(false);
    expect((await call('operator.dunningRetry', { operationId: f.operationId }, email)).ok).toBe(false);
    expect(await call('operator.dunningList', {}, email)).toMatchObject({ value: { items: expect.arrayContaining([
      expect.objectContaining({ operationId: f.operationId, retryEligible: true, attemptCount: 1,
        automaticRetryLimit: config.renewal.retryBackoffHours.length })]) } });
    await sandbox.refresh();
    // A due retry with a healthy mandate still needs the original purchase acceptance.
    const conflict = await owner.query(`UPDATE public.subscription_terms_acceptances
      SET accepted_at=accepted_at+interval '1 second' WHERE order_id=$1
      RETURNING accepted_at::text, xmin::text`, [f.initial.orderRef]);
    expect(conflict.rowCount).toBe(1);
    expect(await retry()).toEqual({ ok: false, code: 'starter_dunning_retry_not_due' });
    expect(await digest()).toBe(unprepared);
    expect((await owner.query(`SELECT accepted_at::text, xmin::text FROM public.subscription_terms_acceptances
      WHERE order_id=$1`, [f.initial.orderRef])).rows).toEqual(conflict.rows);
    await owner.query(`UPDATE public.subscription_terms_acceptances SET accepted_at=accepted_at-interval '1 second'
      WHERE order_id=$1`, [f.initial.orderRef]);
    const blocker = await owner.connect();
    const waiting = async (count: number) => {
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        const result = await owner.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE usename='starter_runtime' AND wait_event_type='Lock'");
        if (result.rows[0].n >= count) return;
        await new Promise(done => setTimeout(done, 20));
      }
      throw new Error('retry_race_not_contended');
    };
    try {
      // Expire a reserved SKU while prepare waits on its last stock lock.
      await blocker.query('BEGIN');
      const stock = (await blocker.query(`SELECT s.source_key,s.sku,s.stale_after::text FROM public.fulfillment_stock_current s
        JOIN public.fulfillment_inventory_reservation_lines l ON l.sku=s.sku
        JOIN public.fulfillment_inventory_reservations r ON r.id=l.reservation_id AND r.source_key=s.source_key
        WHERE r.renewal_operation_id=$1 ORDER BY s.sku DESC LIMIT 1 FOR UPDATE OF s`, [f.operationId])).rows[0];
      const expiring = retry();
      await waiting(1);
      await blocker.query('UPDATE public.fulfillment_stock_current SET stale_after=clock_timestamp() WHERE source_key=$1 AND sku=$2',
        [stock.source_key, stock.sku]);
      await blocker.query('COMMIT');
      expect((await expiring).ok).toBe(false);
      expect(await digest()).toBe(unprepared);
      await blocker.query('UPDATE public.fulfillment_stock_current SET stale_after=$3 WHERE source_key=$1 AND sku=$2',
        [stock.source_key, stock.sku, stock.stale_after]);
      await blocker.query('BEGIN');
      await blocker.query('SELECT id FROM public.subscriptions WHERE id=$1 FOR UPDATE', [f.subscriptionId]);
      const operator = retry(command, retryKey);
      await waiting(1);
      const buyer = call('payment.recover', details, f.email), scheduled = worker.run(new Date().toISOString(), 10);
      await waiting(3);
      await blocker.query('COMMIT');
      expect(await operator).toEqual({ ok: true, value: { operationId: f.operationId, queued: true, status: 'pending' } });
      expect(await buyer).toMatchObject({ ok: true, value: { state: 'authorized_retry', renewal: { nextRetryAt: null } } });
      await scheduled;
    } finally { await blocker.query('ROLLBACK'); blocker.release(); }
    expect(await retry(command, retryKey)).toEqual({ ok: false, code: 'starter_dunning_retry_not_due' });
    expect((await retry()).ok).toBe(false);
    expect(await call('payment.recover', details, f.email)).toMatchObject({ value: { renewal: { phase: 'dispatched' } } });
    const at = (seconds: number) => new Date(Date.now() + seconds * 1000).toISOString();
    expect(await worker.run(at(60), 10)).toContainEqual({ operationId: f.operationId, status: 'awaiting_provider' });
    const effects = async () => (await owner.query(`SELECT
      (SELECT count(*)::int FROM public.payment_simulator_attempts WHERE settlement_intent_id=$1) AS attempts,
      (SELECT count(*)::int FROM public.payment_truth_events WHERE settlement_intent_id=$1 AND outcome='captured' AND public.payment_truth_readback(id,true)#>>'{event,applicationStatus}'='applied') AS captures,
      (SELECT count(*)::int FROM public.fulfillment_shipments WHERE order_id=$2) AS parcels,
      (SELECT status FROM public.commerce_orders WHERE id=$2) AS status`, [f.row.settlementIntentId, f.row.orderId])).rows[0];
    expect(await effects()).toEqual({ attempts: 1, captures: 0, parcels: 0, status: 'pending_payment' });
    const operatorList = () => call('operator.dunningList', { includePayment: true }, email);
    const buyerAccount = () => call('account.read', {}, f.email);
    const payment = (await runtime.query('SELECT total_amount_minor, currency_code FROM public.commerce_orders WHERE id=$1',
      [f.row.orderId])).rows[0];
    const total = { amountMinor: Number(payment.total_amount_minor), currency: payment.currency_code };
    expect(await operatorList()).toMatchObject({ value: { items: expect.arrayContaining([expect.objectContaining({
      operationId: f.operationId, retryEligible: false, issue: 'unresolved', nextRetryAt: null,
      originalPayment: { orderId: f.row.orderId, ...total },
    })]) } });
    expect(await buyerAccount()).toMatchObject({ value: { renewal: { subscriptions: expect.arrayContaining([
      expect.objectContaining({ subscriptionId: f.subscriptionId, nextCharge: expect.objectContaining({ ...total, source: 'frozen_obligation' }),
        review: expect.objectContaining({ operationId: f.operationId, issue: 'unresolved', nextRetryAt: null }),
        action: expect.objectContaining({ recoveryEligible: false }) })]) } } });
    const simulator = createPostgresSandboxPaymentSimulator(runtime, config.purchase.sandbox);
    const attempt = await simulator.readAttempt({ settlementIntentId: f.row.settlementIntentId });
    expect(attempt!.methodFacts).toMatchObject({ methodEvidenceRef: 'sandbox:confirmed' });
    await simulator.recordObservation({ attemptId: attempt!.id, idempotencyKey: randomUUID(), outcome: 'captured', occurredAt: at(65) });
    expect(await worker.run(at(120), 10)).toContainEqual({ operationId: f.operationId, status: 'succeeded' });
    await worker.run(at(180), 10);
    expect(workerDispatches).toBe(0);
    // Reopen both panels after settlement. Neither the old operator retry nor the buyer link can collect again.
    expect(await operatorList()).toMatchObject({ value: { items: expect.not.arrayContaining([
      expect.objectContaining({ operationId: f.operationId })]) } });
    expect(await support()).toMatchObject({ value: { items: [], totalCount: 0 } });
    expect((await call('operator.recovery', link, email)).ok).toBe(false);
    expect((await runtime.query("SELECT id FROM public.subscription_dunning_notifications WHERE case_id=$1 AND notification_kind='payment_recovery'",
      [f.row.caseId])).rows).toHaveLength(0);
    const settled = await buyerAccount();
    expect(settled).toMatchObject({ value: { renewal: { subscriptions: expect.arrayContaining([
      expect.objectContaining({ subscriptionId: f.subscriptionId, action: null,
        nextCharge: expect.objectContaining({ source: 'retained_terms' }) })]) } } });
    expect(settled).toMatchObject({ value: { renewal: { subscriptions: expect.not.arrayContaining([
      expect.objectContaining({ subscriptionId: f.subscriptionId, review: expect.anything() })]) } } });
    expect(await retry(command, retryKey)).toEqual({ ok: false, code: 'starter_dunning_retry_not_due' });
    expect(await call('payment.recover', details, f.email)).toEqual({ ok: false, code: 'starter_recovery_unavailable' });
    const receipt = await runtime.query(`SELECT receipt_key, input->>'methodEvidenceRef' AS evidence FROM public.subscription_retry_receipts r
      JOIN public.subscription_retry_obligations o ON o.id=r.obligation_id WHERE o.renewal_operation_id=$1 AND kind='prepare'`, [f.operationId]);
    expect(receipt.rows).toEqual([{ receipt_key: expect.stringContaining(actor), evidence: 'sandbox:confirmed' }]);
    await owner.query("INSERT INTO public.fulfillment_ports(port_key,provider_type,routable) VALUES('recovery-proof','simulator',true)");
    const paid = createPostgresPaidFulfillmentHandoffStore(runtime, 'recovery-proof');
    const applied = (await owner.query(`SELECT source_event_id FROM public.payment_truth_events
      WHERE settlement_intent_id=$1 AND outcome='captured' AND public.payment_truth_readback(id,true)#>>'{event,applicationStatus}'='applied'`,
    [f.row.settlementIntentId])).rows;
    expect(applied).toHaveLength(1);
    // This starter pack has a discounted second delivery. Its paid retry is real,
    // but no allocated order adjustment proves how that discount was distributed.
    const priced = await owner.query(`SELECT public.catalog_price_setup_renewal_verified(o.id) AS verified,
      (op.cycle_snapshot#>>'{pricingSnapshot,acquisition,discountMinor}')::int AS discount,
      (SELECT count(*)::int FROM public.commerce_order_adjustments WHERE order_id=o.id) AS adjustments
      FROM public.commerce_orders o JOIN public.subscription_renewal_operations op ON op.id=o.renewal_operation_id
      WHERE o.id=$1 AND o.renewal_operation_id=$2`, [f.row.orderId, f.operationId]);
    expect(priced.rows).toMatchObject([{ verified: false, adjustments: 0 }]);
    expect(priced.rows[0].discount).toBeGreaterThan(0);
    const fact = { requestKey: `paid-${f.row.orderId}`, orderRef: f.row.orderId, paidFactRef: applied[0].source_event_id };
    const shipment = await paid.ensureObligation(fact);
    expect(await paid.ensureObligation(fact)).toEqual({ fulfillmentRef: shipment.fulfillmentRef, replayed: true });
    expect(await effects()).toMatchObject({ attempts: 1, captures: 1, parcels: 1 });
    expect(await siblingState()).toEqual(before);
  }, 30000);

  // Measured 2.28–2.96 s including the UI build; 15 s exceeds four times the maximum.
  // Local browser evidence is required when Chromium is installed.
  it.runIf(existsSync(chromium.executablePath()))('runs the recurring recovery browser journey against PostgreSQL', async () => {
    const f = await declined(true, { overdue: true }), token = await issue(f);
    const app = resolve('examples/neutral-store');
    const fixture = resolve(state, 'recovery-browser.private.json');
    const configuration = resolve(app, '.context', `recovery-${config.id}.config.mjs`);
    await mkdir(resolve(app, '.context'), { recursive: true });
    await writeFile(fixture, JSON.stringify({ token, email: f.email,
      identityMailbox: resolve(state, '.context/captured-messages/identity.jsonl') }), { mode: 0o600 });
    await writeFile(configuration, `import {defineConfig} from '@playwright/test';
export default defineConfig({testDir:'../browser',testMatch:'recovery.proof.ts',workers:1,fullyParallel:false,
  reporter:'list',metadata:{recoveryFixture:${JSON.stringify(fixture)}},
  use:{baseURL:${JSON.stringify(base)},headless:true,trace:'off',screenshot:'off',video:'off'}});`);
    try {
      if (!starterUiBuilt) {
        execFileSync(process.execPath, [resolve('node_modules/vite/bin/vite.js'), 'build'], { cwd: app, stdio: 'pipe' });
        starterUiBuilt = true;
      }
      // Keep the forwarding listener responsive while Playwright makes requests.
      const { stdout } = await runBrowser(process.execPath, [resolve('node_modules/@playwright/test/cli.js'),
        'test', '--config', configuration], { cwd: app, encoding: 'utf8', timeout: 30_000 });
      process.stdout.write(stdout);
    } catch (error) {
      if (error && typeof error === 'object' && 'stdout' in error) process.stdout.write(String(error.stdout));
      throw new Error('starter_recovery_browser_failed');
    } finally {
      await rm(fixture, { force: true }); await rm(configuration, { force: true });
    }
  }, 15_000);

  // Measured 0.85–1.57 s; retain the adjacent HTTP proof's 10 s bound.
  it('refuses old quote proofs after key rotation without effects and accepts a fresh quote', async () => {
    const payload = { locale: 'en', email: `rotate-${randomUUID()}@example.test`, configuration: config.id,
      acquisitionCapability: ACQUISITION_TERMS_CAPABILITY, country: config.market.country,
      termsAccepted: true, termsRevision: config.legal.revision, firstName: 'Example', lastName: 'Buyer',
      phone: '000000000', line1: '1 Example Lane', city: 'Example City', postalCode: '00000',
      cart: { schemaVersion: 1, configuration: config.id, mode: 'subscription',
        cadenceDays: config.offer.defaultCadenceDays, lines: [{ sku: config.offer.products[0]!.sku, quantity: 1 }] } };
    const quote = await call('offer.validate', payload);
    expect(quote.ok && isRecord(quote.value)).toBe(true);
    if (!quote.ok || !isRecord(quote.value)) throw new Error('rotation_quote_required');
    const retained = { ...payload, ...(isRecord(quote.value.renewalNotice) ? quote.value.renewalNotice : {}), quoteAcceptance: quote.value.quoteAcceptance, expectedTotal: quote.value.expectedTotal };
    // A separate already-created checkout exercises the unchanged command/proof retry.
    const priorPayload = { ...payload, email: `prior-${randomUUID()}@example.test` };
    const priorQuote = await call('offer.validate', priorPayload);
    if (!priorQuote.ok || !isRecord(priorQuote.value)) throw new Error('rotation_quote_required');
    const priorInput = { ...priorPayload, ...(isRecord(priorQuote.value.renewalNotice) ? priorQuote.value.renewalNotice : {}), quoteAcceptance: priorQuote.value.quoteAcceptance, expectedTotal: priorQuote.value.expectedTotal };
    const priorKey = randomUUID();
    const priorCreated = await call('checkout.create', priorInput, undefined, priorKey);
    if (!priorCreated.ok || !isRecord(priorCreated.value)) throw new Error('rotation_checkout_required');
    const counts = async () => (await owner.query(`SELECT
      (SELECT count(*) FROM public.commerce_checkout_resume_drafts) AS drafts,
      (SELECT count(*) FROM public.commerce_order_draft_receipts) AS receipts,
      (SELECT count(*) FROM public.commerce_orders) AS orders,
      (SELECT count(*) FROM public.payment_truth_events) AS payments,
      (SELECT count(*) FROM public.payment_simulator_attempts) AS attempts,
      (SELECT count(*) FROM public.commerce_settlement_intents) AS settlements,
      (SELECT count(*) FROM public.clients) AS contacts`)).rows;
    const before = await counts();
    await stopHost();
    const current = randomBytes(32).toString('base64url'); privateValues.add(current);
    await writeFile(keyringFile, JSON.stringify({ current }), { mode: 0o600 });
    await startHost();
    expect(await call('checkout.create', retained)).toEqual({ ok: false, code: 'starter_quote_refresh_required' });
    expect(await counts()).toEqual(before);
    const replay = await call('checkout.create', priorInput, undefined, priorKey);
    expect(replay.ok).toBe(true);
    if (!replay.ok || !isRecord(replay.value)) throw new Error('rotation_receipt_required');
    expect(replay.value.orderRef).toBe(priorCreated.value.orderRef);
    expect(await counts()).toEqual(before);
    const fresh = await call('offer.validate', payload);
    if (!fresh.ok || !isRecord(fresh.value)) throw new Error('rotation_quote_required');
    const created = await call('checkout.create', { ...payload,
      ...(isRecord(fresh.value.renewalNotice) ? fresh.value.renewalNotice : {}), quoteAcceptance: fresh.value.quoteAcceptance, expectedTotal: fresh.value.expectedTotal });
    expect(created.ok).toBe(true);
    if (!created.ok || !isRecord(created.value)) throw new Error('rotation_checkout_required');
    const paid = await call('payment.simulate', { orderRef: created.value.orderRef, token: created.value.token, outcome: 'captured' });
    expect(paid.ok).toBe(true);
    expect((await owner.query('SELECT status FROM public.commerce_orders WHERE id=$1', [created.value.orderRef])).rows[0]?.status).toBe('paid');
  }, 30_000);

  it('fences every checkout continuation and simulator/activation entry for guest and owner, including a misleading order', async () => {
    const f = await declined(), raw = await issue(f), control = await createOrder(f.email);
    await signIn(f.email);
    for (const actor of [undefined, f.email]) {
      for (const orderRef of [undefined, upper(f.row.orderId), upper(control.orderRef)]) {
        const input = { token: raw, ...(orderRef ? { orderRef } : {}) };
        const before = await digest();
        expect((await call('checkout.read', input, actor)).ok).toBe(false);
        expect((await call('payment.simulate', { ...input, outcome: 'captured' }, actor)).ok).toBe(false);
        expect(await digest()).toBe(before);
      }
    }
    const before = await digest();
    expect((await call('checkout.read', { orderRef: upper(f.row.orderId) }, f.email)).ok).toBe(false);
    expect((await call('payment.simulate', { orderRef: upper(f.row.orderId), outcome: 'captured' }, f.email)).ok).toBe(false);
    expect(await digest()).toBe(before);
    expect((await call('checkout.read', { ...control, orderRef: upper(control.orderRef) })).ok).toBe(true);
    expect((await call('payment.simulate', { ...control, orderRef: upper(control.orderRef), outcome: 'captured' })).ok).toBe(true);
    const acquisition = (await runtime.query(`SELECT cycle.id,cycle.renewal_operation_id
      FROM public.commerce_orders orders JOIN public.subscription_cycles cycle ON cycle.id=orders.subscription_cycle_id
      WHERE orders.id=$1`, [control.orderRef])).rows;
    expect(acquisition).toHaveLength(1); expect(acquisition[0].renewal_operation_id).toBeNull();
    // Acquisition has a real cycle but no recurring relation: both continuations remain valid.
    expect((await call('checkout.read', control)).ok).toBe(true);
    expect((await call('checkout.read', { orderRef: upper(control.orderRef) }, f.email)).ok).toBe(true);
    expect(logs.includes(raw)).toBe(false);
  }, 10_000);

  it('answers the signed-in owner its pending attempt without a token or continuation, and settles nothing on the session', async () => {
    const continuationRequired = { ok: false, code: 'starter_continuation_required' };
    // A pending subscription acquisition; its attempt begins on the token alone, so this caller holds no continuation.
    const email = `owner-${randomUUID()}@example.test`, order = await createOrder(email), otherEmail = `other-${randomUUID()}@example.test`;
    await createOrder(otherEmail);
    expect((await call('payment.simulate', { ...order, outcome: 'indeterminate' })).ok).toBe(true);
    await signIn(otherEmail); await signIn(email);
    const inspect = { action: 'inspect', orderRef: order.orderRef };
    const before = await digest();
    const read = await call('checkout.payment', inspect, email);
    if (!read.ok || !isRecord(read.value)) throw new Error('owner_attempt_read_required');
    expect(Object.keys(read.value).sort()).toEqual(['attemptRef', 'orderRef', 'paymentBlocked', 'readerAuthority', 'state']);
    expect(read.value).toMatchObject({ orderRef: order.orderRef, state: 'indeterminate', paymentBlocked: false, readerAuthority: 'customer' });
    const attemptRef = read.value.attemptRef;
    // Another client gets for this order exactly what it gets for an unknown one.
    expect(await call('checkout.payment', inspect, otherEmail)).toEqual(continuationRequired);
    expect(await call('checkout.payment', { ...inspect, orderRef: randomUUID() }, otherEmail)).toEqual(continuationRequired);
    // The session alone settles nothing, through either settle operation.
    expect(await call('checkout.payment', { ...inspect, action: 'simulate', attemptRef, outcome: 'captured' }, email)).toEqual(continuationRequired);
    expect(await call('checkout.paymentSimulate', { orderRef: order.orderRef, attemptRef, outcome: 'captured' }, email)).toEqual(continuationRequired);
    expect(await digest()).toBe(before);
    // An anonymous caller with only the reference is refused before any storage read: it answers while the order rows are locked.
    const lock = await owner.connect();
    try {
      await lock.query('BEGIN');
      await lock.query('LOCK TABLE public.commerce_orders, public.payment_simulator_attempts IN ACCESS EXCLUSIVE MODE');
      expect(await Promise.race([call('checkout.payment', inspect), new Promise(done => setTimeout(() => done('blocked'), 3_000))])).toEqual(continuationRequired);
    } finally { await lock.query('ROLLBACK'); lock.release(); }
    // The owner's renewal order is not an initial checkout order.
    const f = await declined();
    await signIn(f.email);
    const renewal = await digest();
    expect(await call('checkout.payment', { action: 'inspect', orderRef: f.row.orderId }, f.email)).toEqual(continuationRequired);
    expect(await digest()).toBe(renewal);
    // A continuation bound to that order is refused for the order's cycle, and keeps that refusal with the session.
    const codec = createCheckoutPaymentContinuationCodec(JSON.parse(await readFile(keyringFile, 'utf8')).current,
      { cookieName: sandboxRecoveryPolicy.cookieName, executionRails: sandboxRecoveryPolicy.rails })!;
    const clientId: string = (await runtime.query('SELECT client_id FROM public.commerce_orders WHERE id=$1', [f.row.orderId])).rows[0].client_id;
    const session = cookies.get(f.email)!;
    cookies.set(f.email, `${session}; ${codec.issue({ journeyId: `checkout:${f.row.orderId}`, orderId: f.row.orderId, clientId,
      paymentIntentId: randomUUID(), paymentAttemptId: randomUUID(), executionRail: 'sandbox' }).setCookie.split(';')[0]}`);
    expect(await call('checkout.payment', { action: 'inspect', orderRef: f.row.orderId }, f.email)).toEqual({ ok: false, code: 'starter_recovery_unavailable' });
    cookies.set(f.email, session);
  }, 30_000);

  // About 4x the slowest hosted run (122,526 ms), rounded up to 5 s.
  it('requires the owned chain and server method facts, survives restart, and schedules the same unpaid obligation', async () => {
    const f = await declined(false, { overdue: true }), raw = await issue(f), other = await createOrder(`other-${randomUUID()}@example.test`);
    expect(await call('payment.recover', { token: raw, action: 'read' })).toEqual({ ok: false, code: 'customer_session_required' });
    const otherEmail = (await runtime.query('SELECT email FROM public.clients WHERE id=(SELECT client_id FROM public.commerce_orders WHERE id=$1)', [other.orderRef])).rows[0].email;
    await signIn(otherEmail);
    const before = await digest();
    expect((await call('payment.recover', { token: raw }, otherEmail)).ok).toBe(false);
    expect(await digest()).toBe(before);
    await signIn(f.email);
    for (const fields of [{ orderRef: other.orderRef }, { caseRef: randomUUID() }, { operationRef: randomUUID() },
      { methodRef: 'forged', evidence: 'forged', amount: 1, clientId: f.row.subscriptionId, status: 'paid' }]) {
      const before = await digest();
      expect((await call('payment.recover', { token: raw, ...fields }, f.email)).ok).toBe(false);
      expect(await digest()).toBe(before);
    }
    const writer = subscriptions.createPostgresPurchaseRenewalWriter(runtime);
    await writer.transitionMethod({ subscriptionId: f.subscriptionId, eventKey: `missing:${randomUUID()}`, expectedState: 'healthy', healthState: 'method_missing', methodRef: String(f.method.methodRef), evidenceRef: 'missing-sandbox-method' });
    const methodResult = await call('payment.recover', { token: raw }, f.email);
    expect(methodResult).toEqual({ ok: true, value: { state: 'method_unavailable' } });
    await writer.transitionMethod({ subscriptionId: f.subscriptionId, eventKey: `healthy:${randomUUID()}`, expectedState: 'method_missing', healthState: 'healthy', methodRef: String(f.method.methodRef), evidenceRef: 'sandbox:repair-evidence' });
    await stopHost(); await startHost(); await signIn(f.email);
    const details = { token: raw, action: 'read', includeDetails: true, orderRef: f.row.orderId };
    const order = (await runtime.query('SELECT total_amount_minor, currency_code FROM public.commerce_orders WHERE id=$1', [f.row.orderId])).rows[0];
    const renewal = { orderRef: f.row.orderId, subscriptionRef: f.subscriptionId,
      failedAttempts: 1, automaticRetryLimit: config.renewal.retryBackoffHours.length, nextRetryAt: new Date(f.row.nextRetryAt!).toISOString(),
      total: { amountMinor: Number(order.total_amount_minor), currency: order.currency_code } };
    expect(await call('payment.recover', details, f.email)).toEqual({ ok: true, value: { state: 'awaiting_confirmation', renewal } });
    const result = await call('payment.recover', { token: raw, orderRef: upper(f.row.orderId), caseRef: upper(f.row.caseId!), operationRef: upper(f.operationId) }, f.email);
    expect(result).toEqual({ ok: true, value: { state: 'authorized_retry' } });
    const authorized = (await runtime.query('SELECT * FROM public.subscription_retry_recovery_authorizations WHERE obligation_id=(SELECT id FROM public.subscription_retry_obligations WHERE renewal_operation_id=$1)', [f.operationId])).rows;
    expect(authorized).toHaveLength(1); expect(authorized[0].method_evidence_ref).toBe('sandbox:repair-evidence');
    expect((await runtime.query('SELECT status FROM public.commerce_orders WHERE id=$1', [f.row.orderId])).rows[0].status).toBe('pending_payment');
    await stopHost(); await startHost(); await signIn(f.email);
    const revoked = await issue(f), fresh = await issue(f);
    const scheduled = { ok: true, value: { state: 'authorized_retry', renewal: { ...renewal, nextRetryAt: authorized[0].authorized_at.toISOString(), phase: 'scheduled' } } };
    const replay = await digest();
    expect(await call('payment.recover', details, f.email)).toEqual(scheduled);
    for (const action of ['read', 'authorize']) {
      expect(await call('payment.recover', { ...details, token: fresh, action }, f.email)).toEqual(scheduled);
      expect(await call('payment.recover', { ...details, token: revoked, action }, f.email)).toEqual({ ok: false, code: 'starter_recovery_unavailable' });
    }
    expect(await call('payment.recover', { token: raw }, f.email)).toEqual(result);
    expect(await digest()).toBe(replay);
    for (const evidenceRef of ['repair-evidence', 'sandbox:changed', 'sandbox:repair-evidence']) {
      await writer.transitionMethod({ subscriptionId: f.subscriptionId, eventKey: randomUUID(), expectedState: 'healthy',
        healthState: 'healthy', methodRef: String(f.method.methodRef), evidenceRef });
      for (const action of ['read', 'authorize']) {
        expect(await call('payment.recover', { ...details, action }, f.email)).toEqual(evidenceRef === 'sandbox:repair-evidence' ? scheduled
          : { ok: true, value: { state: 'authorized_retry', renewal: { ...renewal, nextRetryAt: null, phase: 'review_required' } } });
      }
      expect(await digest()).toBe(replay);
    }
    const simulator = createPostgresSandboxPaymentSimulator(runtime, config.purchase.sandbox);
    let executions = 0;
    const policy = subscriptions.createSandboxRenewalPolicy(String(f.method.methodRef));
    const options: NativeRetryDriverOptions = { executor: runtime, withTransaction: transaction, decode: f.codec.decode,
      readFrozenMandate: async snapshot => ({ authorized: (await writer.readMethod(snapshot.subscriptionId))?.healthState === 'healthy',
        authorizationRef: snapshot.authorizationRef, paymentMethodRef: String(f.method.methodRef) }),
      retryInput: (snapshot, row) => ({ ...policy.executionInput(f.due, { cycleSnapshot: snapshot, identityKey: row.identityKey,
        operationFingerprint: row.requestFingerprint } as RenewalReadback, { settlementIntentId: row.settlementIntentId, orderId: row.orderId }),
        executionIdempotencyKey: `${row.identityKey}:retry:${row.retryAttempt}`, externalIdempotencyKey: `${row.identityKey}:retry-provider:${row.retryAttempt}` }),
      validateInput: policy.validateInput,
      payments: {
        execute: async input => {
          executions++;
          const attempt = await simulator.beginAttempt({ settlementIntentId: input.paymentIntentId, idempotencyKey: input.executionIdempotencyKey,
            requestFingerprint: input.requestFingerprint, methodFacts: { authorizationRef: f.due.authorizationRef,
              unattendedChargeAuthorizedAt: f.due.unattendedChargeAuthorizedAt, payerAccountRef: f.due.payerAccountRef,
              methodRef: String(f.method.methodRef), methodEvidenceRef: 'sandbox:repair-evidence' }, at: new Date().toISOString() });
          await simulator.recordObservation({ attemptId: attempt.id, idempotencyKey: `${input.executionIdempotencyKey}:observation`, outcome: 'captured', occurredAt: attempt.dispatchedAt });
          throw new Error('test_reply_lost_after_dispatch');
        },
        readOutcome: async (prepared, snapshot) => {
          const attempt = await simulator.readAttempt({ settlementIntentId: prepared.settlementIntentId });
          if (!attempt?.latestObservation) throw new Error('recovery_attempt_readback_required');
          const evidence = attempt.latestObservation;
          return { status: 'succeeded', disposition: 'observed', operationId: f.operationId,
            eventKey: `retry-observation:${prepared.obligationId}:${prepared.attemptSequence}`,
            requestFingerprint: prepared.operationFingerprint, verifiedEvidenceRef: `sandbox:${evidence.id}`,
            externalAttemptRef: attempt.id, occurredAt: evidence.occurredAt, observedAt: evidence.occurredAt,
            firstRecordedAt: evidence.occurredAt, amountMinor: snapshot.pricingSnapshot.totalAmountMinor,
            currency: snapshot.pricingSnapshot.currency, reason: null,
            sourceEvidence: { sourceKind: 'accepted_event', sourceReference: evidence.id, attemptRef: attempt.id,
              observedStatus: evidence.outcome, observedAt: evidence.occurredAt, payloadFingerprint: evidence.fingerprint } };
        },
      }, failureTemplate: 'failed', recoveredTemplate: 'recovered', recoveryPath: '/account/payment/recover', classifyFailure: () => 'temporary' };
    const driver = subscriptions.createNativeRetryDriver(options);
    expect(await driver.run(new Date().toISOString(), 50)).toContainEqual(expect.objectContaining({ operationId: f.operationId, status: 'error' }));
    // A custom mandate without evidence keeps the historical receipt shape.
    expect((await runtime.query(`SELECT r.input ? 'methodEvidenceRef' AS bound FROM public.subscription_retry_receipts r
      JOIN public.subscription_retry_obligations o ON o.id=r.obligation_id WHERE o.renewal_operation_id=$1 AND kind='prepare'`,
    [f.operationId])).rows).toEqual([{ bound: false }]);
    for (const action of ['read', 'authorize']) {
      for (const token of [raw, fresh]) {
        expect(await call('payment.recover', { ...details, token, action }, f.email)).toMatchObject({
          ok: true, value: { state: 'authorized_retry', renewal: { phase: 'dispatched' } } });
      }
    }
    const later = new Date(Date.now() + 60_000).toISOString();
    expect(await driver.run(later, 50)).toContainEqual({ operationId: f.operationId, status: 'succeeded' });
    await driver.run(later, 50);
    expect(executions).toBe(1);
    expect(await call('payment.recover', { token: raw, action: 'read' }, f.email)).toEqual({ ok: true, value: { state: 'recovered' } });
    expect((await runtime.query('SELECT status FROM public.subscriptions WHERE id=$1', [f.subscriptionId])).rows[0].status).toBe('active');
    const blocker = await owner.connect();
    let accounts: Promise<ActionResult>[] = [];
    try {
      await blocker.query('BEGIN');
      await blocker.query('LOCK TABLE public.subscriptions IN ACCESS EXCLUSIVE MODE');
      accounts = Array.from({ length: 4 }, () => call('account.read', {}, f.email));
      const deadline = Date.now() + 5000;
      let waiting = 0;
      while (waiting < 4 && Date.now() < deadline) {
        waiting = Number((await owner.query(`SELECT count(*) AS count FROM pg_stat_activity
          WHERE usename='starter_runtime' AND wait_event_type='Lock'`)).rows[0].count);
        if (waiting < 4) await new Promise(done => setTimeout(done, 25));
      }
      expect(waiting).toBe(4);
    } finally {
      await blocker.query('ROLLBACK');
      blocker.release();
    }
    for (const account of await Promise.all(accounts)) {
      expect(account.ok).toBe(true);
      if (account.ok && isRecord(account.value)) {
        expect(account.value.renewal).toMatchObject({ subscriptions: [{ subscriptionId: f.subscriptionId }] });
      }
    }
    expect(logs.includes(raw)).toBe(false);
  }, 495_000);

  it('answers a reconcile obligation with review, starts no payment and shows the operator its cause', async () => {
    const f = await declined(true), token = await issue(f);
    const email = operatorEmail;
    await administrator();
    await signIn(email, true);
    await signIn(f.email);
    await owner.query(`UPDATE public.subscription_retry_receipts SET attempt_sequence=7 WHERE kind='failure'
      AND obligation_id=(SELECT id FROM public.subscription_retry_obligations WHERE renewal_operation_id=$1)`, [f.operationId]);
    const before = await digest();
    for (const action of ['read', 'authorize']) {
      expect(await call('payment.recover', { token, action }, f.email)).toEqual({ ok: true, value: { state: 'authorized_retry' } });
      expect(await call('payment.recover', { token, action, includeDetails: true, orderRef: f.row.orderId }, f.email)).toMatchObject({
        ok: true, value: { state: 'authorized_retry', renewal: { orderRef: f.row.orderId, nextRetryAt: null, phase: 'review_required' } } });
    }
    expect(await digest()).toBe(before);
    expect((await runtime.query(`SELECT count(*)::int AS n FROM public.subscription_retry_recovery_authorizations a
      JOIN public.subscription_retry_obligations o ON o.id=a.obligation_id WHERE o.renewal_operation_id=$1`, [f.operationId])).rows[0].n).toBe(0);
    expect(await call('operator.dunningList', {}, email)).toMatchObject({ value: { items: expect.arrayContaining([
      expect.objectContaining({ operationId: f.operationId, state: 'review_required', failureCode: 'attempt_history_gap',
        issue: 'unresolved', retryEligible: false, nextRetryAt: null })]) } });

    // The store asks the provider about a payment that may be collected, so the customer waits for no person.
    await owner.query(`UPDATE public.subscription_retry_receipts SET attempt_sequence=0,input=input||jsonb_build_object('paymentAttemptId',gen_random_uuid()) WHERE kind='failure'
      AND obligation_id=(SELECT id FROM public.subscription_retry_obligations WHERE renewal_operation_id=$1)`, [f.operationId]);
    const asked = await digest();
    for (const action of ['read', 'authorize']) expect(await call('payment.recover', { token, action, includeDetails: true, orderRef: f.row.orderId }, f.email))
      .toMatchObject({ ok: true, value: { state: 'authorized_retry', renewal: { nextRetryAt: null, phase: 'processing' } } });
    expect(await digest()).toBe(asked);

    // Even if only the frozen obligation carries net pricing, both panels must keep it manual.
    await owner.query(`UPDATE public.subscription_retry_obligations SET cycle_snapshot=jsonb_set(cycle_snapshot,
      '{pricingSnapshot}',coalesce(cycle_snapshot->'pricingSnapshot','{}')||'{"pricingMode":"net_fixed"}')
      WHERE renewal_operation_id=$1`, [f.operationId]);
    const manual = await digest();
    expect(await call('operator.dunningList', {}, email)).toMatchObject({ value: { items: expect.arrayContaining([
      expect.objectContaining({ operationId: f.operationId, netFixed: true, retryEligible: false, nextRetryAt: null })]) } });
    expect(await call('account.read', {}, f.email)).toMatchObject({ value: { renewal: { subscriptions: expect.arrayContaining([
      expect.objectContaining({ subscriptionId: f.subscriptionId, review: expect.objectContaining({ netFixed: true, nextRetryAt: null }),
        action: expect.objectContaining({ recoveryEligible: false }) })]) } } });
    expect(await call('operator.dunningRetry', { operationId: f.operationId, expectedAttempt: 1 }, email))
      .toEqual({ ok: false, code: 'starter_dunning_retry_not_due' });
    expect(await digest()).toEqual(manual);
  }, 60_000);

  it('refuses unusable credentials without changing the original obligation', async () => {
    const f = await declined(); await signIn(f.email);
    const expired = await issue(f, 1);
    await runtime.query('SELECT pg_sleep(1.1)');
    const beforeExpired = await digest();
    expect(await call('payment.recover', { token: expired }, f.email)).toEqual({ ok: false, code: 'starter_recovery_unavailable' });
    expect(await digest()).toBe(beforeExpired);
    const revoked = await issue(f);
    const used = await issue(f);
    const beforeRevoked = await digest();
    expect(await call('payment.recover', { token: revoked }, f.email)).toEqual({ ok: false, code: 'starter_recovery_unavailable' });
    expect(await digest()).toBe(beforeRevoked);
    const tokenId = (await runtime.query('SELECT id FROM public.commerce_checkout_recovery_tokens WHERE token_hash=$1', [sha(used)])).rows[0].id;
    await subscriptions.createPostgresRetryStore(runtime).authorizeRecovery(f.operationId, tokenId,
      String(f.method.methodRef), String(f.method.evidenceRef), new Date().toISOString());
    const beforeUsed = await digest();
    expect(await call('payment.recover', { token: used }, f.email)).toEqual({ ok: false, code: 'starter_recovery_unavailable' });
    expect(await digest()).toBe(beforeUsed);
  }, 15_000);

  async function mountReporting(email: string, operationId: string) {
    const input = { includeRecovery: true, pageSize: 100 };
    const report = () => call('operator.dunningList', input, email);
    expect(await report()).toEqual({ ok: false, code: 'starter_recovery_reporting_required' });
    await stopHost();
    await owner.query(`CREATE ROLE recovery_reader LOGIN NOSUPERUSER NOINHERIT NOBYPASSRLS PASSWORD 'synthetic-conformance';
      GRANT USAGE ON SCHEMA public TO recovery_reader;
      GRANT SELECT (id,payment_id) ON public.payment_provider_states TO recovery_reader;
      GRANT SELECT ON public.subscription_retry_obligations, public.subscription_retry_receipts, public.subscription_dunning_cases,
        public.subscription_cycles, public.commerce_settlement_intents, public.commerce_orders, public.commerce_order_items,
        public.subscription_activations, public.subscription_renewal_operations, public.subscription_cycle_preparations,
        public.commerce_settlement_transitions, public.payment_truth_events, public.payment_provider_attempts,
        public.payment_provider_attempt_evidence, public.payment_refund_evidence, public.payment_simulator_observations,
        public.payment_simulator_attempts, public.subscription_renewal_outcomes TO recovery_reader;
      GRANT EXECUTE ON FUNCTION public.commerce_read_paid_order_money_v2(uuid) TO recovery_reader;`);
    // This disposable database holds only this installation's synthetic facts.
    for (const table of ['payment_provider_states', 'payment_provider_attempts', 'payment_provider_attempt_evidence',
      'payment_refund_evidence', 'subscription_cycle_preparations']) {
      await owner.query(`CREATE POLICY fixture_read ON public.${table} FOR SELECT TO recovery_reader USING (true)`);
    }
    await startHost(true);
    expect((await call('operator.dunningList', input)).ok).toBe(false);
    await signIn(email, true);
    expect(await report()).toEqual({ ok: false, code: 'starter_recovery_report_unavailable' });
    await owner.query('GRANT EXECUTE ON FUNCTION public.subscription_retry_decision TO recovery_reader');
    expect((await owner.query(`SELECT has_table_privilege('recovery_reader','public.subscription_retry_obligations','UPDATE') AS writable`)).rows[0].writable).toBe(false);
    expect(await report()).toMatchObject({ ok: true, value: { recovery: { mode: 'test',
      obligations: expect.arrayContaining([expect.objectContaining({ operationId, state: 'outstanding' })]) } } });
  }

  it('retires a reclaimed reminder only after a newer operator link supersedes it', async () => {
    await owner.query("UPDATE public.subscription_dunning_notifications SET status='skipped' WHERE status='queued'");
    const f = await declined(true);
    const operator = await administrator();
    await signIn(operatorEmail, true);
    await owner.query("INSERT INTO public.platform_communication_operators(principal_id,active) VALUES($1,true) ON CONFLICT(principal_id) DO UPDATE SET active=true", [operator]);
    const [claimed] = (await runtime.query('SELECT id,case_id,recipient_ref FROM public.subscription_dunning_claim_batch(1,60,6)')).rows;
    expect(claimed.case_id).toBe(f.row.caseId);
    const expire = () => owner.query("UPDATE public.subscription_dunning_notifications SET lease_expires_at=now()-interval '1 second' WHERE id=$1 AND status='sending'", [claimed.id]);
    const key = 'subscription-notice:dunning:' + claimed.id;
    const capture = createPrivateCapture(resolve(state, '.context/captured-messages'));
    const receipts = createPostgresTransactionalDeliveryStore({ connectionString: runtimeUrl });
    // A batch can also process unrelated enrollment events from earlier cases.
    const keys = new Set([key]);
    const run = async () => {
      const notices = createLifecycleNoticeHost({ config, publicOrigin: base, withTransaction: transaction, capture, receipts });
      const sends: string[] = [], failures: string[] = [];
      await subscriptions.createPostgresLifecycleMessages({
        ...notices, reconcileChanges: true,
        async withSession(work) { const db = await runtime.connect(); try { return await work(db); } finally { db.release(); } },
        delivery: { ...notices.delivery, send(command) {
          if (keys.has(command.idempotencyKey)) sends.push(command.idempotencyKey);
          return notices.delivery.send(command);
        } },
        onError({ source, id }) {
          const failedKey = `subscription-notice:${source}:${id}`;
          if (keys.has(failedKey)) failures.push(failedKey);
        },
      }).run(1);
      return { sends, failures };
    };
    try {
      // The first worker stopped before binding. Missing capture alone is not permission to skip or reissue.
      await expire();
      expect(await run()).toEqual({ sends: [], failures: [key] });
      expect(await capture.read(key)).toBeNull();
      expect(await receipts.readReceipt(key)).toBeNull();
      expect((await call('operator.recovery', { customerRef: claimed.recipient_ref, caseRef: claimed.case_id,
        locale: 'en' }, operatorEmail, randomUUID())).ok).toBe(true);
      const [link] = (await runtime.query("SELECT id FROM public.subscription_dunning_notifications WHERE case_id=$1 AND notification_kind='payment_recovery'", [claimed.case_id])).rows;
      const linkKey = 'subscription-notice:dunning:' + link.id;
      keys.add(linkKey);
      const original = JSON.stringify(await capture.read(linkKey));
      const before = await digest();
      // The operator link can already be sent when the abandoned claim expires.
      expect(await run()).toEqual({ sends: [linkKey], failures: [] });
      const accepted = await receipts.readReceipt(linkKey);
      expect(accepted?.state).toBe('accepted');
      expect((await runtime.query('SELECT status FROM public.subscription_dunning_notifications WHERE id=$1', [link.id])).rows)
        .toEqual([{ status: 'sent' }]);
      await expire();
      expect(await run()).toEqual({ sends: [], failures: [] });
      expect((await runtime.query('SELECT status,error,claim_token FROM public.subscription_dunning_notifications WHERE id=$1', [claimed.id])).rows)
        .toEqual([{ status: 'skipped', error: 'notice_payment_ineligible', claim_token: null }]);
      expect(await run()).toEqual({ sends: [], failures: [] });
      expect(await capture.read(key)).toBeNull();
      expect(await receipts.readReceipt(key)).toBeNull();
      expect(JSON.stringify(await capture.read(linkKey)) === original).toBe(true);
      expect(await receipts.readReceipt(linkKey)).toEqual(accepted);
      expect(await digest()).toBe(before);
    } finally { await receipts.close(); }
  });

  it('refuses a second operator link once the buyer schedules the same retry', async () => {
    const f = await declined(true, { overdue: true }), actor = await administrator();
    await signIn(operatorEmail, true);
    await signIn(f.email);
    await owner.query("INSERT INTO public.platform_communication_operators(principal_id,active) VALUES($1,true) ON CONFLICT(principal_id) DO UPDATE SET active=true", [actor]);
    const customerRef = (await runtime.query('SELECT client_id FROM public.subscriptions WHERE id=$1', [f.subscriptionId])).rows[0].client_id;
    const input = { customerRef, caseRef: f.row.caseId, locale: config.market.defaultLocale };
    const scoped = { ...input, renewal: { operationId: f.operationId, subscriptionId: f.subscriptionId,
      orderId: f.row.orderId, expectedAttempt: f.row.retryAttempt } };
    expect((await call('operator.recovery', scoped, operatorEmail)).ok).toBe(true);
    const notices = async () => (await runtime.query(`SELECT id FROM public.subscription_dunning_notifications
      WHERE case_id=$1 AND notification_kind='payment_recovery'`, [f.row.caseId])).rows;
    const [notice] = await notices();
    const messageKey = `subscription-notice:dunning:${notice.id}`;
    const { token } = JSON.parse(await readFile(resolve(state, '.context/captured-messages', sha(messageKey) + '.json'), 'utf8')).record;
    privateValues.add(token);
    expect(await call('payment.recover', { token, includeDetails: true, action: 'authorize' }, f.email))
      .toMatchObject({ ok: true, value: { state: 'authorized_retry', renewal: { phase: 'scheduled' } } });

    // The token is revoked, but the worker has yet to prepare the scheduled payment.
    expect(await call('operator.dunningList', { supportFor: f.operationId }, operatorEmail)).toMatchObject({
      value: { items: [{ operationId: f.operationId, state: 'retry_scheduled', support: { link: 'review' } }] },
    });
    for (const stale of [scoped, input]) {
      expect(await call('operator.recovery', stale, operatorEmail)).toEqual({ ok: false, code: 'starter_recovery_unavailable' });
    }
    expect(await notices()).toEqual([notice]);
  }, 30_000);

  it('surfaces prepared timeout escalation in operator dunningList after host restart and clears after late verified settlement', async () => {
    expect(retryNextStep.prepared_timeout_escalated).toBe('reconcile_payment_at_provider');
    const actor = await administrator();
    await owner.query("INSERT INTO public.platform_communication_operators(principal_id,active) VALUES($1,false) ON CONFLICT(principal_id) DO UPDATE SET active=false", [actor]);
    await signIn(operatorEmail, true);
    const f = await declined(false, { overdue: true });
    const policy = subscriptions.createSandboxRenewalPolicy(String(f.method.methodRef));
    const simulator = createPostgresSandboxPaymentSimulator(runtime, config.purchase.sandbox);
    const retryStore = subscriptions.createPostgresRetryStore(runtime);
    const preparedAt = new Date(Math.max(Date.now() + 60_000, Date.parse(String(f.row.nextRetryAt ?? 0)) + 60_000)).toISOString();
    const beforeTimeoutAt = new Date(Date.parse(preparedAt) + 10 * 60_000).toISOString();
    const timeoutAt = new Date(Date.parse(preparedAt) + 20 * 60_000).toISOString();
    const afterEscalationAt = new Date(Date.parse(preparedAt) + 25 * 60_000).toISOString();
    let executeCalls = 0;
    let readOutcomeCalls = 0;
    const driver = subscriptions.createNativeRetryDriver({
      executor: runtime,
      withTransaction: transaction,
      decode: f.codec.decode,
      preparedTimeoutMs: 20 * 60_000,
      readFrozenMandate: async snapshot => ({
        authorized: true,
        authorizationRef: snapshot.authorizationRef,
        paymentMethodRef: String(f.method.methodRef),
      }),
      retryInput: (snapshot, row) => ({
        ...policy.executionInput(f.due, {
          cycleSnapshot: snapshot,
          identityKey: row.identityKey,
          operationFingerprint: row.requestFingerprint,
        } as RenewalReadback, { settlementIntentId: row.settlementIntentId, orderId: row.orderId }),
        executionIdempotencyKey: `${row.identityKey}:retry:${row.retryAttempt}`,
        externalIdempotencyKey: `${row.identityKey}:retry-provider:${row.retryAttempt}`,
      }),
      validateInput: policy.validateInput,
      payments: {
        execute: async () => {
          executeCalls++;
          throw new Error('simulated_crash_between_prepare_and_execute');
        },
        readOutcome: async () => {
          readOutcomeCalls++;
          throw new Error('payment_control_result_active_attempt_not_found');
        },
      },
      failureTemplate: 'failed',
      recoveredTemplate: 'recovered',
      recoveryPath: '/account/payment/recover',
      classifyFailure: () => 'temporary',
    });

    const listItems = async () => {
      const res = await call('operator.dunningList', { includePayment: true, pageSize: 100 }, operatorEmail);
      expect(res.ok).toBe(true);
      return (res as { ok: true; value: { items: Array<Record<string, unknown>> } }).value.items;
    };

    expect(await driver.run(preparedAt, 50, { diagnostics: true })).toContainEqual({
      operationId: f.operationId,
      status: 'error',
      reason: 'retry_row_failed',
    });
    expect(executeCalls).toBe(1);

    expect(await driver.run(beforeTimeoutAt, 50, { diagnostics: true })).toContainEqual({
      operationId: f.operationId,
      status: 'error',
      reason: 'provider_attempt_missing',
    });
    expect(readOutcomeCalls).toBe(1);
    const beforeItem = (await listItems()).find(item => item.operationId === f.operationId);
    expect(beforeItem).toMatchObject({
      operationId: f.operationId,
      state: 'retry_processing',
      issue: 'unresolved',
      retryEligible: false,
    });
    expect(beforeItem).not.toHaveProperty('escalation');

    expect(await driver.run(timeoutAt, 50)).toContainEqual({
      operationId: f.operationId,
      status: 'prepared_timeout_escalated',
    });
    expect(executeCalls).toBe(1);
    expect(readOutcomeCalls).toBe(2);

    await stopHost();
    await startHost();
    await signIn(operatorEmail, true);

    const escalatedItem = (await listItems()).find(item => item.operationId === f.operationId);
    expect(escalatedItem).toMatchObject({
      operationId: f.operationId,
      state: 'review_required',
      failureCode: 'prepared_timeout_escalated',
      issue: 'unresolved',
      retryEligible: false,
      nextRetryAt: null,
      escalation: {
        escalatedAt: timeoutAt,
        reason: 'provider_attempt_missing',
        preparedAt: expect.any(String),
        actor: 'operator',
      },
    });
    const escalated = escalatedItem as { escalation: { preparedAt: string } };
    expect(Date.parse(escalated.escalation.preparedAt)).not.toBeNaN();

    const support = () => call('operator.dunningList', { supportFor: f.operationId }, operatorEmail);
    expect(await support()).toMatchObject({ ok: false, code: 'operator_dunning_unavailable' });
    await owner.query('UPDATE public.platform_communication_operators SET active=true WHERE principal_id=$1', [actor]);
    const supportRes = await support();
    expect(supportRes.ok).toBe(true);
    expect((supportRes as { ok: true; value: { items: Array<Record<string, unknown>> } }).value.items).toEqual([
      expect.objectContaining({
        operationId: f.operationId,
        support: expect.objectContaining({ caseRef: f.row.caseId, link: 'review' }),
        state: 'review_required',
        failureCode: 'prepared_timeout_escalated',
        issue: 'unresolved',
        escalation: {
          escalatedAt: timeoutAt,
          reason: 'provider_attempt_missing',
          preparedAt: escalated.escalation.preparedAt,
          actor: 'operator',
        },
      }),
    ]);

    expect(await call('operator.dunningRetry', {
      operationId: f.operationId,
      reason: 'Synthetic escalation check',
    }, operatorEmail)).toEqual({ ok: false, code: 'starter_dunning_retry_not_due' });

    const afterPoll = await driver.run(afterEscalationAt, 50, { diagnostics: true });
    expect(afterPoll.some(row => row.operationId === f.operationId)).toBe(false);
    expect(executeCalls).toBe(1);
    expect(readOutcomeCalls).toBe(2);

    const prepareReceipt = (await runtime.query(
      `SELECT r.receipt_key
       FROM public.subscription_retry_receipts r
       JOIN public.subscription_retry_obligations o ON o.id = r.obligation_id
       WHERE o.renewal_operation_id = $1 AND r.kind = 'prepare'
       ORDER BY r.id DESC LIMIT 1`,
      [f.operationId],
    )).rows[0] as { receipt_key: string };
    const attempt = await simulator.beginAttempt({
      settlementIntentId: f.row.settlementIntentId,
      idempotencyKey: `${f.row.identityKey}:late-escalation-attempt`,
      requestFingerprint: f.row.requestFingerprint,
      methodFacts: {
        authorizationRef: f.due.authorizationRef,
        unattendedChargeAuthorizedAt: f.due.unattendedChargeAuthorizedAt,
        payerAccountRef: f.due.payerAccountRef,
        methodRef: String(f.method.methodRef),
        methodEvidenceRef: 'sandbox:confirmed',
      },
      at: afterEscalationAt,
    });
    const settledAt = new Date(Date.parse(afterEscalationAt) + 60_000).toISOString();
    await simulator.recordObservation({
      attemptId: attempt.id,
      idempotencyKey: `late-capture:${attempt.id}`,
      outcome: 'captured',
      occurredAt: settledAt,
    });
    const refreshedAttempt = await simulator.readAttempt({ settlementIntentId: f.row.settlementIntentId });
    const orderPayment = (await runtime.query(
      'SELECT total_amount_minor, currency_code FROM public.commerce_orders WHERE id = $1',
      [f.row.orderId],
    )).rows[0] as { total_amount_minor: string | number; currency_code: string };
    const observation = refreshedAttempt!.latestObservation!;
    const recoveredInput = {
      prepareKey: prepareReceipt.receipt_key,
      evidenceKey: `sandbox:${observation.id}`,
      occurredAt: observation.occurredAt,
      firstRecordedAt: observation.occurredAt,
      externalRef: `capture:${observation.id}`,
      amountMinor: Number(orderPayment.total_amount_minor),
      currency: orderPayment.currency_code,
      template: 'recovered',
      sourceKind: 'accepted_event' as const,
      sourceReference: observation.id,
      attemptRef: attempt.id,
      observedStatus: observation.outcome,
      observedAt: observation.occurredAt,
      payloadFingerprint: observation.fingerprint,
    };
    expect(await retryStore.recordRecovery(f.operationId, `late-recovery:${f.operationId}`, recoveredInput)).toMatchObject({
      state: 'recovered',
      disposition: 'paid',
    });
    expect(await retryStore.recordRecovery(f.operationId, `late-recovery:${f.operationId}`, recoveredInput)).toMatchObject({
      state: 'recovered',
      disposition: 'paid',
    });
    expect((await listItems()).some(item => item.operationId === f.operationId)).toBe(false);
  }, 60_000);

  it('captures a human-operator link once and refuses missing or changed capture on replay', async () => {
    // Isolate this pair from any pending dunning rows left by earlier cases.
    await owner.query("UPDATE public.subscription_dunning_notifications SET status='skipped' WHERE status='queued'");
    const f = await declined(true);
    const operator = await administrator();
    await signIn(operatorEmail, true);
    // Existing roster is install/operator configuration, never browser authority.
    await owner.query("INSERT INTO public.platform_communication_operators(principal_id,active) VALUES($1,true) ON CONFLICT(principal_id) DO UPDATE SET active=true", [operator]);
    const key = randomUUID(), input = { customerRef: upper(f.row.subscriptionId), caseRef: upper(f.row.caseId!), locale: 'en' };
    const clientId = (await runtime.query('SELECT client_id FROM public.subscriptions WHERE id=$1', [f.subscriptionId])).rows[0].client_id;
    input.customerRef = upper(clientId);
    const scoped = { ...input, renewal: { operationId: f.operationId, subscriptionId: f.subscriptionId,
      orderId: f.row.orderId, expectedAttempt: f.row.retryAttempt } };
    const operatorResult = await call('operator.recovery', scoped, operatorEmail, key);
    expect(operatorResult.ok).toBe(true);
    expect((await call('operator.recovery', scoped, operatorEmail, key)).ok).toBe(true);
    expect((await call('operator.recovery', scoped, operatorEmail)).ok).toBe(false);
    const notice = (await runtime.query("SELECT id,recovery_url_path FROM public.subscription_dunning_notifications WHERE case_id=$1 AND notification_kind='payment_recovery'", [f.row.caseId])).rows[0];
    const messageKey = `subscription-notice:dunning:${notice.id}`, path = resolve(state, '.context/captured-messages', sha(messageKey) + '.json');
    const bytes = await readFile(path, 'utf8');
    const original = JSON.parse(bytes).record;
    expect(original.kind).toBe('payment_recovery');
    expect(original.schemaVersion).toBe(1);
    privateValues.add(original.token); privateValues.add(original.recoveryUrl); privateValues.add(original.recipient);
    const before = await digest();
    expect((await call('operator.recovery', { ...input, customerRef: clientId, caseRef: f.row.caseId }, operatorEmail, key)).ok).toBe(true);
    expect(await digest()).toBe(before); expect((await readFile(path, 'utf8')) === bytes).toBe(true);
    await mountReporting(operatorEmail, f.operationId);
    expect((await call('operator.recovery', input, operatorEmail, key)).ok).toBe(true);
    expect((await readFile(path, 'utf8')) === bytes).toBe(true);
    const receipts = createPostgresTransactionalDeliveryStore({ connectionString: runtimeUrl });
    try {
      const status = async (kind: string) => (await runtime.query(`SELECT status FROM public.subscription_dunning_notifications
        WHERE case_id=$1 AND recipient_kind='customer' AND notification_kind=$2`, [f.row.caseId, kind])).rows[0].status;
      expect(await status('payment_failed')).toBe('queued');
      expect(await status('payment_recovery')).toBe('queued');
      const inbox = createInMemoryEmailTransport();
      const email = createStoreEmailDelivery({ receipts, env: { OPENLUP_EMAIL_MODE: 'test',
        OPENLUP_EMAIL_FROM: 'sender@example.test', OPENLUP_EMAIL_API_KEY: 'synthetic', OPENLUP_EMAIL_TEST_RECIPIENT: f.email },
        createTransport: policy => createGuardedEmailTransport({ policy, providerKind: 'synthetic', send: message => inbox.send(message) }) });
      const host = (publicOrigin: string) => createLifecycleNoticeHost({ config, email, publicOrigin, withTransaction: transaction,
        capture: createPrivateCapture(resolve(state, '.context/captured-messages')), receipts });
      const run = (interrupt = false) => {
        const notices = host(base);
        return subscriptions.createPostgresLifecycleMessages({ ...notices, reconcileChanges: true,
          async withSession(work) { const db = await runtime.connect(); try { return await work(db); } finally { db.release(); } },
          async bind(row, recipient) {
            if (row.id === notice.id) {
              await expect(host('https://other.example.test').bind(row, recipient)).rejects.toThrow('starter_notice_identity_unavailable');
              await rm(path);
              await expect(notices.bind(row, recipient)).rejects.toThrow('starter_notice_identity_unavailable');
              await writeFile(path, bytes, { mode: 0o600 });
            }
            return notices.bind(row, recipient);
          },
          delivery: { ...notices.delivery, async send(command) {
            const result = await notices.delivery.send(command);
            if (interrupt && command.idempotencyKey === messageKey) {
              outputs.push(JSON.stringify(command));
              throw new Error('interrupted after acceptance');
            }
            return result;
          } },
        }).run(1);
      };
      const repairs = () => inbox.sent.filter(message => message.text?.includes('token='));
      await run();
      expect(await status('payment_failed')).toBe('skipped');
      expect(await status('payment_recovery')).toBe('queued');
      expect(repairs().length).toBe(0);
      await run(true);
      expect(await status('payment_recovery')).toBe('sending');
      expect(repairs().length).toBe(1);
      expect(repairs()[0]!.text === original.body).toBe(true);
      const receipt = await receipts.readReceipt(messageKey);
      expect(receipt?.state).toBe('accepted');
      expect(receipt?.deliveryReference).toBe((await email.read(messageKey))?.deliveryReference);
      outputs.push(JSON.stringify(receipt));
      await owner.query("UPDATE public.subscription_dunning_notifications SET lease_expires_at=now()-interval '1 second' WHERE id=$1", [notice.id]);
      expect((await run()).replayed).toBe(1);
      expect(await status('payment_recovery')).toBe('sent');
      expect(repairs().length).toBe(1);
      expect((await readFile(path, 'utf8')) === bytes).toBe(true);
      expect(await digest()).toBe(before);
      await rm(path);
      await expect(host(base).delivery.readReceipt(messageKey)).rejects.toThrow('starter_notice_identity_unavailable');
      await writeFile(path, bytes, { mode: 0o600 });
    } finally { await receipts.close(); }
    await rm(path);
    expect((await call('operator.recovery', input, operatorEmail, key)).ok).toBe(false);
    expect((await readdir(resolve(state, '.context/captured-messages'))).includes(sha(messageKey) + '.json')).toBe(false);
    await writeFile(path, bytes, { mode: 0o600 });
    const changed = JSON.parse(bytes); changed.record.orderId = randomUUID();
    const changedBytes = JSON.stringify(changed) + '\n';
    await writeFile(path, changedBytes, { mode: 0o600 });
    const beforeChanged = await digest();
    expect((await call('operator.recovery', input, operatorEmail, key)).ok).toBe(false);
    expect(await digest()).toBe(beforeChanged);
    expect((await readFile(path, 'utf8')) === changedBytes).toBe(true);
    await owner.query('UPDATE public.platform_communication_operators SET active=false WHERE principal_id=$1', [operator]);
    expect((await call('operator.recovery', input, operatorEmail, key)).ok).toBe(false);
    await writeFile(path, bytes, { mode: 0o600 });
    await owner.query('UPDATE public.platform_communication_operators SET active=true WHERE principal_id=$1', [operator]);
    const backup = randomUUID(), backupEmail = `backup-${config.id}@example.test`;
    await owner.query('INSERT INTO public.platform_human_principals(principal_id,email) VALUES($1,$2)', [backup, backupEmail]);
    const invitations = createDirectOperatorInvitationStore({ connectionString: container!.connectionString });
    try {
      expect((await invitations.issue({ actorPrincipalId: operator, targetPrincipalId: backup,
        email: backupEmail, role: 'admin', ttlSeconds: 3600 })).code).toBe('INVITATION_CREATED');
      await signIn(backupEmail, true);
      expect((await invitations.read(backup))?.membershipState).toBe('active');
      expect(await invitations.remove({ actorPrincipalId: backup, targetPrincipalId: operator,
        reason: 'Synthetic recovery revalidation' })).toEqual({ revoked: true });
    } finally { await invitations.close(); }
    expect((await call('operator.recovery', input, operatorEmail, key)).ok).toBe(false);
    expect((await call('operator.dunningList', { includeRecovery: true }, operatorEmail)).ok).toBe(false);
    const raw = new URL(notice.recovery_url_path, base).searchParams.get('token')!;
    expect(logs.includes(raw)).toBe(false);
  }, 250_000);

});
