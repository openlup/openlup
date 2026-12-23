import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { env as processEnvironment } from 'node:process';
import { chromium } from '@playwright/test';
import { Pool } from 'pg';
import { createPostgresAccountLinkStore } from '@openlup/platform/identity';
import { ACQUISITION_TERMS_CAPABILITY } from '@openlup/platform/pricing';
import { createPlatformPostgresMigrationRunner, qualifiedPostgresStartupOptions } from '@openlup/platform/migrations';
import { applyDemoSeed, demonstrationMarker } from '../../examples/neutral-store/installation/install.ts';
import { closePostgres, runPostgresContainer, waitForPostgresTcpReady, type PostgresContainer } from '../helpers/postgresContainer.js';
import { pathToFileURL } from 'node:url';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createInMemoryEmailTransport, createPostgresTransactionalDeliveryStore } from '@openlup/platform/communications';
import { createStoreEmailDelivery, type OwnedTestEmail } from '../../examples/neutral-store/host/email-delivery.ts';
import { createOwnedTestEmailTransport } from '../../examples/neutral-store/owned/email-transport.ts';
import { createPrivateCapture } from '../../examples/neutral-store/host/private-capture.ts';
import { createCareCapture, createLifecycleNoticeHost } from '../../examples/neutral-store/host/lifecycle-notices.ts';
import { expect, it, vi } from 'vitest';
import { configurations } from '../../examples/neutral-store/owned/store.config.ts';
import { sandboxRetryMethod } from '../../examples/neutral-store/host/renewal-review.ts';
import { createInitialPurchaseActivation } from '../../examples/neutral-store/host/acquisition-predecessors.ts';
import { composeRenewalSandbox } from '../../examples/neutral-store/host/renewal-sandbox.ts';
import { createRenewalJob, renewalLedgerReady, summarizeRenewalRun } from '../../examples/neutral-store/host/renewal-job.ts';
import { readAccountRenewal } from '../../examples/neutral-store/host/account-renewal.ts';
import { binding, parcel, resizeForRenewal } from './subscriptionPublicRenewalCases.js';
import { api, active, admin, deps, destinations, later, payments, executor, facts, inventory, now, purchase as capturedPurchase, purchaseForClient, retire, runtime, runtimeUrl, stock, transaction } from './subscriptionPublicRenewalFixture.js';

// Only the owned value changes. The scheduled commands still load the owned file themselves.
const ownedEmail = vi.hoisted(() => ({ testEmailProvider: null as unknown }));
vi.mock('../../examples/neutral-store/owned/email-transport.ts', async original => ({ ...await original<object>(),
  get testEmailProvider() { return ownedEmail.testEmailProvider; } }));

// Native installation/pack takes its fixture's setup allowance. Case bounds are
// measured independently below before the checkpoint; no hosted timing claim.
it.each(Object.values(configurations))('$id: persisted sandbox retry recovers only the same frozen obligation after reconstructing host ports', async config => {
  await retire(); await stock(1000);
  const purchase = await active();
  const d = await deps(purchase.subscriptionId, 'declined');
  const initial = await api.runOneAutomaticSubscriptionRenewal(d.input, d.due, now);
  expect(initial.status).toBe('refused');
  const retryStore = api.createPostgresRetryStore(executor);
  const before = (await retryStore.read(initial.operationId))!;
  const frozen = (await runtime.query('SELECT cycle_snapshot FROM public.subscription_renewal_operations WHERE id=$1', [initial.operationId])).rows[0].cycle_snapshot;
  const make = () => composeRenewalSandbox({ executor, withTransaction: transaction, codec: d.codec,
    config: config.renewal, now: () => before.nextRetryAt!, failureTemplate: 'failed', recoveredTemplate: 'recovered', recoveryPath: '/recover' });
  let host = make(); await host.refresh();
  const driver = () => api.createNativeRetryDriver({ executor, withTransaction: transaction,
    decode: d.codec.decode, ...host.retry, payments: host.retry.payments,
    validateInput: host.policy.validateInput, classifyFailure: host.policy.classifyFailure,
    failureTemplate: 'failed', recoveryPath: '/recover' });
  expect(await driver().run(before.nextRetryAt!, 10)).toEqual([{ operationId: initial.operationId, status: 'succeeded' }]);
  const after = await retryStore.read(initial.operationId);
  expect(after).toMatchObject({ orderId: before.orderId, cycleId: before.cycleId, state: 'recovered' });
  expect((await runtime.query('SELECT cycle_snapshot FROM public.subscription_renewal_operations WHERE id=$1', [initial.operationId])).rows[0].cycle_snapshot).toEqual(frozen);
  const effects = await runtime.query('SELECT id,external_ref,status FROM public.commerce_settlement_intents WHERE id=$1', [before.settlementIntentId]);
  host = make(); await host.refresh();
  expect(await driver().run(before.nextRetryAt!, 10)).toEqual([]);
  expect(await runtime.query('SELECT id,external_ref,status FROM public.commerce_settlement_intents WHERE id=$1', [before.settlementIntentId])).toMatchObject({ rows: effects.rows });
  expect((await admin.query('SELECT count(*)::int AS n FROM public.payment_simulator_attempts WHERE settlement_intent_id=$1', [before.settlementIntentId])).rows[0].n).toBe(1);
  expect((await runtime.query('SELECT status FROM public.subscriptions WHERE id=$1', [purchase.subscriptionId])).rows[0].status).toBe('active');
}, 30000);

it.each(['succeeded', 'declined'] as const)('verifies retained sandbox renewals separately for equal-price siblings during price setup (initial %s)', async initial => {
  await retire(); await stock(1000);
  const first = await capturedPurchase();
  const second = await purchaseForClient(first.clientId);
  const activation = createInitialPurchaseActivation(runtime);
  const config = structuredClone(configurations.supplements!.renewal);
  config.sandbox = { initial, retry: 'succeeded' };
  async function renew(purchase: typeof first) {
    const { rows: [order] } = await runtime.query("SELECT metadata->'quoteSnapshot' AS quote FROM public.commerce_orders WHERE id=$1", [purchase.orderId]);
    const attached = await activation.activateWithResult({ ...purchase, acceptedQuote: order.quote,
      currency: facts.currency, stockSourceKey: facts.stockSourceKey, templateId: facts.templateId,
      methodFacts: { authorizationRef: `sandbox:demo:${purchase.orderId}`, unattendedChargeAuthorizedAt: facts.unattendedChargeAuthorizedAt,
        payerAccountRef: facts.payerAccountRef, methodRef: facts.methodRef, methodEvidenceRef: facts.methodEvidenceRef } });
    expect(attached).toMatchObject({ renewalAttachment: 'complete', subscriptionId: expect.any(String) });
    const d = await deps(attached!.subscriptionId!, initial);
    const host = composeRenewalSandbox({ executor, withTransaction: transaction, codec: d.codec, config,
      now: () => now, failureTemplate: 'failed', recoveredTemplate: 'recovered', recoveryPath: '/recover' });
    await host.refresh();
    const lifecycle = api.createPostgresRetryLifecycleBinding({ executor, withTransaction: transaction,
      settlement: db => api.createPostgresRenewalSettlementPort(db, d.codec, transaction),
      correlate: wire => d.codec.decode(wire).cycle, retryCadence: host.retry.retryCadence,
      failureTemplate: 'failed', recoveryPath: '/recover' });
    const result = await api.runOneAutomaticSubscriptionRenewal({ ...d.input, ...lifecycle, policy: host.policy, paymentRails: host.paymentRails }, d.due, now);
    expect(result.status).toBe(initial === 'declined' ? 'refused' : 'succeeded');
    return result.operationId;
  }
  const left = await renew(first), right = await renew(second);
  const retryFaults: [string, string][] = [];
  if (initial === 'declined') {
    const store = api.createPostgresRetryStore(executor);
    const codec = api.createNativeRenewalCodec();
    for (const [operationId, sibling] of [[left, right], [right, left]] as const) {
      const debt = (await store.read(operationId))!;
      const other = await store.read(sibling);
      expect(debt.state).toBe('waiting');
      const host = composeRenewalSandbox({ executor, withTransaction: transaction, codec, config,
        now: () => debt.nextRetryAt!, failureTemplate: 'failed', recoveredTemplate: 'recovered', recoveryPath: '/recover' });
      await host.refresh(operationId);
      const driver = api.createNativeRetryDriver({ executor, withTransaction: transaction, decode: codec.decode, ...host.retry,
        validateInput: host.policy.validateInput, classifyFailure: host.policy.classifyFailure, failureTemplate: 'failed', recoveryPath: '/recover' });
      expect(await driver.run(debt.nextRetryAt!, 10)).toEqual([{ operationId, status: 'succeeded' }]);
      expect(await driver.run(debt.nextRetryAt!, 10)).toEqual([]);
      expect(await store.read(operationId)).toMatchObject({ orderId: debt.orderId, cycleId: debt.cycleId,
        settlementIntentId: debt.settlementIntentId, state: 'recovered', externalAttemptSequence: 1 });
      expect(await store.read(sibling)).toEqual(other);
      expect((await admin.query(`SELECT a.state,v.outcome FROM public.payment_simulator_attempts a
        JOIN public.payment_truth_events v USING (settlement_intent_id) WHERE a.settlement_intent_id=$1`,
      [debt.settlementIntentId])).rows).toEqual([{ state: 'captured', outcome: 'captured' }]);
    }
    retryFaults.push(
      ['missing retry preparation', `DELETE FROM public.subscription_retry_receipts WHERE kind='prepare'
        AND obligation_id=(SELECT id FROM public.subscription_retry_obligations WHERE renewal_operation_id=$1)`],
      ['sibling retry input', `UPDATE public.subscription_retry_receipts SET input=(
        SELECT r.input FROM public.subscription_retry_receipts r JOIN public.subscription_retry_obligations d ON r.obligation_id=d.id
        WHERE r.kind='prepare' AND d.renewal_operation_id=$2) WHERE kind='prepare'
        AND obligation_id=(SELECT id FROM public.subscription_retry_obligations WHERE renewal_operation_id=$1)`],
      ['sibling retry result', `UPDATE public.subscription_retry_receipts SET result=(
        SELECT r.result FROM public.subscription_retry_receipts r JOIN public.subscription_retry_obligations d ON r.obligation_id=d.id
        WHERE r.kind='prepare' AND d.renewal_operation_id=$2) WHERE kind='prepare'
        AND obligation_id=(SELECT id FROM public.subscription_retry_obligations WHERE renewal_operation_id=$1)`],
      ['sibling recovery receipt', `UPDATE public.subscription_retry_receipts SET result=(
        SELECT r.result FROM public.subscription_retry_receipts r JOIN public.subscription_retry_obligations d ON r.obligation_id=d.id
        WHERE r.kind='recovery' AND d.renewal_operation_id=$2) WHERE kind='recovery'
        AND obligation_id=(SELECT id FROM public.subscription_retry_obligations WHERE renewal_operation_id=$1)`],
      ['only recovery settlement swapped', `UPDATE public.subscription_retry_receipts SET result=jsonb_set(result,
        '{settlement_intent_id}',(SELECT to_jsonb(settlement_intent_id) FROM public.subscription_retry_obligations
          WHERE renewal_operation_id=$2)) WHERE kind='recovery'
        AND obligation_id=(SELECT id FROM public.subscription_retry_obligations WHERE renewal_operation_id=$1)`],
      ['extra recovery snapshot key', `UPDATE public.subscription_retry_receipts SET result=jsonb_set(result,
        '{cycle_snapshot,extra}','true'::jsonb) WHERE kind='recovery'
        AND obligation_id=(SELECT id FROM public.subscription_retry_obligations WHERE renewal_operation_id=$1)`],
      ['debt and recovery disagree with frozen cycle', `WITH changed AS (
        UPDATE public.subscription_retry_obligations SET logical_cycle_number=logical_cycle_number+1
        WHERE renewal_operation_id=$1 RETURNING id,logical_cycle_number)
        UPDATE public.subscription_retry_receipts SET result=jsonb_set(result,'{logical_cycle_number}',to_jsonb(changed.logical_cycle_number))
        FROM changed WHERE kind='recovery' AND obligation_id=changed.id`],
      ['missing applied capture', `DELETE FROM public.payment_truth_events
        WHERE settlement_intent_id=(SELECT settlement_intent_id FROM public.subscription_retry_obligations WHERE renewal_operation_id=$1)`],
    );
  }
  const db = await admin.connect();
  try {
    await db.query('BEGIN');
    // Both ungoverned fixture purchases precede the renewals. Test the inclusive lower edge
    // of the actual selector without moving a single order or changing the window.
    const { rows: [window] } = await db.query(`SELECT (min(created_at)+interval '24 hours')::text AS at
      FROM public.commerce_orders WHERE renewal_operation_id=ANY($1)`, [[left, right]]);
    const check = () => db.query('SELECT public.catalog_price_setup_assert_order_guards($1)', [window.at]);
    const read = async () => (await db.query(`SELECT op.id,op.subscription_id,s.next_cycle_at,op.cycle_snapshot,
      o.total_amount_minor::int AS total,r.purchase_facts,l.unit_amount_minor::int AS unit
      FROM public.subscription_renewal_operations op JOIN public.commerce_orders o ON o.renewal_operation_id=op.id
      JOIN public.subscriptions s ON s.id=op.subscription_id
      JOIN public.subscription_renewal_attachments r ON r.subscription_id=s.id
      JOIN public.subscription_renewal_term_lines l ON l.subscription_id=s.id
      WHERE op.id=ANY($1) ORDER BY op.id`, [[left,right]])).rows;
    const before = await read();
    expect(before).toHaveLength(2);
    expect(before[0].subscription_id).not.toBe(before[1].subscription_id);
    for (const row of before) expect(row).toMatchObject({ total: 200, unit: 100, next_cycle_at: expect.any(Date) });
    await check();
    for (const [label, sql] of [
      ['sibling cycle', `UPDATE public.commerce_orders SET subscription_cycle_id=(
        SELECT subscription_cycle_id FROM public.commerce_orders WHERE renewal_operation_id=$2) WHERE renewal_operation_id=$1`],
      ['sibling attempt', `UPDATE public.commerce_settlement_intents SET external_ref=(
        SELECT external_ref FROM public.commerce_settlement_intents WHERE renewal_operation_id=$2) WHERE renewal_operation_id=$1`],
      ['missing observation', "DELETE FROM public.subscription_renewal_outcomes WHERE renewal_operation_id=$1 AND event_key LIKE 'sandbox-observation:%'"],
      ['missing terminal receipt', "DELETE FROM public.subscription_renewal_outcomes WHERE renewal_operation_id=$1 AND event_key LIKE '%:provider-%'"],
      ...retryFaults,
      ['unpaid cycle', "UPDATE public.subscription_cycles SET status='payment_pending' WHERE renewal_operation_id=$1"],
      ['different authorization', `UPDATE public.subscription_renewal_attachments SET purchase_facts=purchase_facts||'{"authorizationRef":"other"}'
        WHERE subscription_id=(SELECT subscription_id FROM public.subscription_renewal_operations WHERE id=$1)`],
      ['same total, changed lines', `UPDATE public.commerce_order_items SET quantity=1,unit_amount_minor=200
        WHERE order_id=(SELECT id FROM public.commerce_orders WHERE renewal_operation_id=$1)`],
    ] as const) {
      await db.query('SAVEPOINT corrupt');
      await db.query("SET LOCAL session_replication_role='replica'");
      expect((await db.query(sql, sql.includes('$2') ? [left,right] : [left])).rowCount, label).toBe(1);
      await db.query("SET LOCAL session_replication_role='origin'");
      await expect(check(), label).rejects.toMatchObject({ code: '55000', message: 'catalog_price_setup_native_order_admission_unverified' });
      await db.query('ROLLBACK TO SAVEPOINT corrupt');
    }
    if (initial === 'declined') {
      await db.query('SAVEPOINT reconcile');
      const key = `refused:${left}`;
      expect((await db.query(`SELECT public.payment_truth_record_reconciliation(
        v.id,$2,$3,'observed','refused',v.occurred_at + interval '1 second','authorization_refused',NULL,'{}',
        'failed','/recover','recovered')
        FROM public.payment_truth_events v JOIN public.subscription_retry_obligations d USING (settlement_intent_id)
        WHERE d.renewal_operation_id=$1 AND v.state='settled' AND v.outcome='captured'`,
      [left, key, createHash('sha256').update(key).digest('hex')])).rowCount).toBe(1);
      await expect(check()).rejects.toMatchObject({ code: '55000', message: 'catalog_price_setup_native_order_admission_unverified' });
      await db.query('ROLLBACK TO SAVEPOINT reconcile');
    }
    await check();
    expect(await read()).toEqual(before);
  } finally { await db.query('ROLLBACK'); db.release(); }
}, 30000);

it('refills a limit-one run past an unsimulatable due sandbox method', async () => {
  await retire(); await stock(1000);
  const decline = async () => {
    const d = await deps((await active()).subscriptionId, 'declined');
    const result = await api.runOneAutomaticSubscriptionRenewal(d.input, d.due, now);
    return (await api.createPostgresRetryStore(executor).read(result.operationId))!;
  };
  const first = await decline(), second = await decline();
  await admin.query("UPDATE public.subscription_retry_obligations SET next_retry_at=$2::timestamptz-interval '1 second' WHERE renewal_operation_id=$1",
    [first.operationId, second.nextRetryAt]);
  await api.createPostgresPurchaseRenewalWriter(executor).transitionMethod({ subscriptionId: first.subscriptionId,
    eventKey: randomUUID(), expectedState: 'healthy', healthState: 'healthy', methodRef: 'sandbox:repair', evidenceRef: 'repair-evidence' });
  const codec = api.createNativeRenewalCodec();
  const host = composeRenewalSandbox({ executor, withTransaction: transaction, codec, config: configurations.supplements!.renewal,
    now: () => second.nextRetryAt!, failureTemplate: 'failed', recoveredTemplate: 'recovered', recoveryPath: '/recover' });
  const driver = api.createNativeRetryDriver({ executor, withTransaction: transaction, decode: codec.decode, ...host.retry,
    validateInput: host.policy.validateInput, classifyFailure: host.policy.classifyFailure, failureTemplate: 'failed', recoveryPath: '/recover' });
  await host.refresh();
  expect(await driver.run(second.nextRetryAt!, 1)).toEqual([{ operationId: second.operationId, status: 'succeeded' }]);
  await host.refresh();
  expect(await driver.run(second.nextRetryAt!, 1)).toEqual([]);
  expect(await api.createPostgresRetryStore(executor).read(first.operationId)).toMatchObject({ state: 'waiting', externalAttemptSequence: 0 });
  expect((await admin.query('SELECT settlement_intent_id FROM public.payment_simulator_attempts WHERE settlement_intent_id=ANY($1)',
    [[first.settlementIntentId, second.settlementIntentId]])).rows).toEqual([{ settlement_intent_id: second.settlementIntentId }]);
}, 30000);

it('observes the selected native job-ledger installation without claiming or widening authority', async () => {
  expect(await renewalLedgerReady(executor)).toBe(true);
  expect((await runtime.query("SELECT to_regprocedure('public.platform_claim_job_run_v3(text,text,text,integer,jsonb)') AS claim")).rows[0].claim).toBeTruthy();
});

it('preserves the default scheduled renewal transcript and query count', async () => {
  await retire();
  const queries: string[] = [];
  const trace = (db: typeof executor): typeof executor => ({ async query(sql, values) {
    queries.push(sql); return db.query(sql, values);
  } });
  const db = trace(executor);
  const withTransaction: typeof transaction = work => transaction(session => work(trace(session)));
  const config = structuredClone(configurations.supplements!.renewal); config.enabled = true; config.population = 'demo:default-transcript';
  const codec = api.createNativeRenewalCodec();
  const sandbox = composeRenewalSandbox({ executor: db, withTransaction, codec, config,
    now: () => now, failureTemplate: 'failed', recoveredTemplate: 'recovered', recoveryPath: '/recover' });
  const job = createRenewalJob({ config, beforeRun: sandbox.refresh,
    async withSession(work) {
      const session = await runtime.connect(); try { return await work(trace(session)); } finally { session.release(); }
    },
    native: { executor: db, withTransaction, codec, settlement: session => api.createPostgresRenewalSettlementPort(session, codec),
      inventory: inventory.createPostgresRenewalReservationPort(db), paymentRails: sandbox.paymentRails,
      policy: sandbox.policy, retry: sandbox.retry, failureTemplate: 'failed', recoveryPath: '/recover', workerId: 'default-transcript',
      now: () => now, catalogue: { version: 'complete-test-catalogue', migration: 'native-test-catalogue' },
      readiness: async () => ({ state: 'ready', candidate: { artifact: 'fixture', configuration: 'supplements',
        environment: 'disposable', database: 'fixture', schema: 'complete' }, loadedPackages: [], issues: [] }) },
  });
  expect(await job.services.run()).toEqual({ retries: [], renewals: [] });
  const probe = (sql: string) => sql.includes("to_regprocedure('public.subscription_retry_job_candidates(");
  const stockProbe = (sql: string) => sql.includes("to_regprocedure('public.subscription_stock_wait_job_candidates(");
  const warmQueries = queries.filter(sql => !probe(sql) && !stockProbe(sql));
  expect(queries.filter(probe)).toHaveLength(1);
  expect(queries.filter(stockProbe)).toHaveLength(1);
  expect(warmQueries).toHaveLength(10);
  expect(warmQueries.filter(sql => sql.includes('SELECT * FROM public.subscription_retry_job_candidates('))).toHaveLength(1);
  expect(warmQueries.filter(sql => sql.startsWith('SELECT public.subscription_stock_wait_job_close_stale_bounded('))).toHaveLength(1);
  expect(warmQueries.filter(sql => sql.startsWith('SELECT public.subscription_stock_wait_job_candidates_bounded('))).toHaveLength(1);
  queries.length = 0;
  expect(await job.services.run()).toEqual({ retries: [], renewals: [] });
  expect(queries).toEqual(warmQueries);
  // Only the sandbox refresh opts into the additional operation admission facts.
  const baseline = queries.map(sql => sql
    .replace(`,\n      CASE WHEN obligation.state='waiting' AND EXISTS (${sandboxRetryMethod('op')}) THEN op.id END AS fresh_id`, '')
    .replace('\n      LEFT JOIN public.subscription_renewal_operations op ON op.id=obligation.renewal_operation_id', ''));
  expect(queries.filter((sql, i) => baseline[i] !== sql)).toHaveLength(1);
  expect(createHash('sha256').update(JSON.stringify(baseline)).digest('hex'))
    .toBe('32a595f3a4c741e5b7f897d98f7fe3e8cd390902ec2622d78914c700ce8b8e72');
});

it('projects uppercase owned account identity from actual frozen and retained facts without a rich account assembler', async () => {
  await retire(); await stock(1000);
  const purchase = await active(), d = await deps(purchase.subscriptionId, 'declined');
  const principalId = (await admin.query('SELECT principal_id FROM public.clients WHERE id=$1', [purchase.clientId])).rows[0].principal_id;
  expect(principalId).toBeTruthy();
  const result = await api.runOneAutomaticSubscriptionRenewal(d.input, d.due, now);
  const projection = await readAccountRenewal(executor, { principalId: String(principalId).toUpperCase(), clientId: purchase.clientId.toUpperCase() });
  const subscription = projection.subscriptions.find(row => row.subscriptionId === purchase.subscriptionId)!;
  expect(subscription.nextCharge).toMatchObject({ source: 'frozen_obligation', amountMinor: facts.lines[0]!.quantity * facts.lines[0]!.unitAmountMinor, currency: facts.currency });
  expect(subscription.action).toMatchObject({ blockedReason: 'payment_blocked', orderId: (await api.createPostgresRetryStore(executor).read(result.operationId))!.orderId });
  expect(subscription.promisedArrival).toEqual({ available: false });
  expect(subscription.payment?.healthState).toBe('healthy');
  await expect(readAccountRenewal(executor, { principalId: '00000000-0000-4000-8000-000000000001', clientId: purchase.clientId })).rejects.toThrow('starter_account_owner_required');
}, 30000);

it.each(Object.values(configurations))('$id: scheduled host gates before claim and durably finishes actual renewal and retry counts', async config => {
  await retire(); await stock(1000);
  const purchase = await active(), d = await deps(purchase.subscriptionId, 'declined');
  let clock = now;
  const owned = structuredClone(config.renewal); owned.enabled = true;
  const sandbox = composeRenewalSandbox({ executor, withTransaction: transaction, codec: d.codec, config: owned,
    now: () => clock, failureTemplate: 'failed', recoveredTemplate: 'recovered', recoveryPath: '/recover' });
  const withSession = async <T>(work: (db: typeof executor) => Promise<T>) => {
    const db = await runtime.connect(); try { return await work(db); } finally { db.release(); }
  };
  const native = { executor, withTransaction: transaction, codec: d.codec,
    settlement: (db: typeof executor) => api.createPostgresRenewalSettlementPort(db, d.codec),
    inventory: inventory.createPostgresRenewalReservationPort(executor), paymentRails: sandbox.paymentRails,
    policy: sandbox.policy, retry: sandbox.retry, failureTemplate: 'failed', recoveryPath: '/recover',
    workerId: 'starter-proof', now: () => clock, catalogue: { version: 'complete-test-catalogue', migration: 'native-test-catalogue' },
    readiness: async () => ({ state: 'ready' as const, candidate: { artifact: 'fixture', configuration: config.id,
      environment: 'disposable', database: 'fixture', schema: 'complete' }, loadedPackages: [], issues: [] }),
  };
  const binding = () => createRenewalJob({ config: owned, native, withSession, beforeRun: sandbox.refresh });
  const jobName = `subscription-renewal:${owned.population}`;
  expect(await createRenewalJob({ config: { ...owned, enabled: false }, native, withSession, beforeRun: sandbox.refresh }).services.run())
    .toEqual({ kind: 'refused', code: 'disabled' });
  expect((await runtime.query('SELECT count(*)::int AS n FROM public.platform_job_runs WHERE job_name=$1', [jobName])).rows[0].n).toBe(0);
  expect(await createRenewalJob({ config: owned, native: { ...native,
    readiness: async () => ({ ...await native.readiness(), state: 'unsatisfied' as const }) },
  withSession, beforeRun: sandbox.refresh }).services.run()).toEqual({ kind: 'refused', code: 'schema_unsatisfied' });
  expect((await runtime.query('SELECT count(*)::int AS n FROM public.platform_job_runs WHERE job_name=$1', [jobName])).rows[0].n).toBe(0);
  let enter!: () => void, release!: () => void;
  const entered = new Promise<void>(done => { enter = done; });
  const held = new Promise<void>(done => { release = done; });
  const first = createRenewalJob({ config: owned, native, withSession, async beforeRun() {
    enter(); await held; await sandbox.refresh();
  } }).services.run();
  await entered;
  try { expect(await binding().services.run()).toBeNull(); } finally { release(); }
  expect(await first).toMatchObject({ renewals: [{ status: 'refused' }] });
  const obligation = (await runtime.query(`SELECT obligation.* FROM public.subscription_retry_obligations obligation
    WHERE subscription_id=$1`, [purchase.subscriptionId])).rows[0];
  expect(obligation).toBeTruthy(); clock = obligation.next_retry_at.toISOString();
  expect(await binding().services.run()).toMatchObject({ retries: [{ operationId: obligation.renewal_operation_id, status: 'succeeded' }] });
  const runs = (await runtime.query('SELECT status,checked,updated,metadata FROM public.platform_job_runs WHERE job_name=$1 ORDER BY started_at,id', [jobName])).rows;
  expect(runs).toHaveLength(2);
  expect(runs[0]).toMatchObject({ status: 'success', checked: 1, updated: 0, metadata: { failures: 1, deferred: 0 } });
  expect(runs[1]).toMatchObject({ status: 'success', checked: 1, updated: 1, metadata: { failures: 0, deferred: 0 } });
}, 30000);

it.each(Object.values(configurations).flatMap(config => [false, true].map(editName => ({ config, editName }))))(
  '$config.id: automatic notice freezes one private artifact and native grant, then reconciles accepted delivery after host reconstruction (name edit $editName)', async ({ config, editName }) => {
  await retire(); await stock(1000);
  const purchase = await active(), d = await deps(purchase.subscriptionId, 'declined');
  await api.runOneAutomaticSubscriptionRenewal(d.input, d.due, now);
  const root = resolve('.context/scratch/r2b'); await mkdir(root, { recursive: true });
  const directory = await mkdtemp(resolve(root, 'notice-'));
  const receipts = createPostgresTransactionalDeliveryStore({ connectionString: runtimeUrl });
  const owned = structuredClone(config);
  // This fixture's cycle is genuinely old. Vary the configured repair grace to
  // prove the SQL expiry carrier, without rewriting its durable failure instant.
  owned.renewal.recovery.activeGraceSeconds = 20000000;
  owned.renewal.notices.locale = 'en';
  owned.renewal.notices.countryLocales = config.id === 'coffee' ? { ZZ: 'pl' } : {};
  // Ancillary synthetic recipient metadata; money/case/notice facts use their writers.
  await admin.query('UPDATE public.clients SET country=$1 WHERE id=$2', ['ZZ', purchase.clientId]);
  const expectedLocale = config.id === 'coffee' ? 'pl' : 'en';
  let edits = 0;
  const make = () => {
    const host = createLifecycleNoticeHost({ config: owned, publicOrigin: 'http://localhost:4319',
      withTransaction: transaction, capture: createPrivateCapture(directory), receipts });
    return api.createPostgresLifecycleMessages({ ...host, ...(editName ? { reconcileChanges: true } : {}),
      async bind(notice, recipient) {
        const bound = await host.bind(notice, recipient);
        if (editName && notice.kind === 'payment_failed' && notice.subscriptionId === purchase.subscriptionId) {
          await admin.query("UPDATE public.clients SET first_name='New name' WHERE id=$1", [purchase.clientId]);
          edits++;
        }
        return bound;
      },
      async withSession(work) { const db = await runtime.connect(); try { return await work(db); } finally { db.release(); } },
    });
  };
  try {
    const notice = (await runtime.query(`SELECT n.* FROM public.subscription_dunning_notifications n
      WHERE subscription_id=$1 AND notification_kind='payment_failed'`, [purchase.subscriptionId])).rows[0];
    expect(notice).toBeTruthy();
    const key = `subscription-notice:dunning:${notice.id}`;
    await make().run(100);
    expect(await receipts.readReceipt(key)).toMatchObject({ state: 'accepted' });
    const artifact = await createPrivateCapture(directory).read(key);
    expect(artifact && typeof artifact === 'object' && 'locale' in artifact ? artifact.locale : null).toBe(expectedLocale);
    const tokens = (await runtime.query('SELECT id,expires_at,revoked_at,xmin::text FROM public.commerce_checkout_recovery_tokens WHERE order_id=(SELECT order_id FROM public.subscription_retry_obligations WHERE subscription_id=$1)', [purchase.subscriptionId])).rows;
    expect(tokens).toHaveLength(1);
    await make().run(100);
    expect(edits).toBe(editName ? 1 : 0);
    expect((await runtime.query('SELECT id,expires_at,revoked_at,xmin::text FROM public.commerce_checkout_recovery_tokens WHERE order_id=(SELECT order_id FROM public.subscription_retry_obligations WHERE subscription_id=$1)', [purchase.subscriptionId])).rows).toEqual(tokens);
    expect(JSON.stringify(await createPrivateCapture(directory).read(key)) === JSON.stringify(artifact)).toBe(true);
    expect((await runtime.query('SELECT status FROM public.subscriptions WHERE id=$1', [purchase.subscriptionId])).rows[0].status).toBe('active');
  } finally { await receipts.close(); await rm(directory, { recursive: true, force: true }); }
}, 30000);

/** Every published provider entry with a ready test sender, found by its export and not by a provider's name. */
async function readyTestEmailProviders() {
  const entries = Object.keys(JSON.parse(readFileSync('packages/platform/package.json', 'utf8')).exports as object);
  const loaded = await Promise.all(entries.filter(entry => entry.startsWith('./communications/')).map(async entry =>
    ({ entry, module: await import(pathToFileURL(resolve('packages/platform/src', entry, 'index.ts')).href) as {
      createTestEmailSender?: (input: { settings: Readonly<Record<string, string | undefined>>; fetch: typeof fetch }) =>
      ReturnType<Awaited<ReturnType<NonNullable<OwnedTestEmail['testEmailProvider']>>>['createTestEmailSender']>;
    } })));
  return loaded.flatMap(({ entry, module }) => module.createTestEmailSender ? [{ entry, create: module.createTestEmailSender }] : []);
}

it('a ready sender chosen by the owned setting sends one message each for a paid order, a renewal and a failed payment', async () => {
  const providers = await readyTestEmailProviders();
  expect(providers).toHaveLength(1);
  // The stand-in is a real local HTTP server. Nothing leaves this machine.
  const requests: { authorization?: string; key?: string; body: { from: string; to: string | string[]; subject: string; text: string } }[] = [];
  const server = createServer((request, response) => {
    let body = '';
    request.setEncoding('utf8').on('data', chunk => { body += chunk; }).on('end', () => {
      requests.push({ authorization: request.headers.authorization, key: request.headers['idempotency-key']?.toString(), body: JSON.parse(body) });
      response.setHeader('content-type', 'application/json').end(JSON.stringify({ id: 'stand-in-' + requests.length }));
    });
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const standIn = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  await mkdir('.context/scratch', { recursive: true });
  const directory = await mkdtemp(resolve('.context/scratch/ready-mail-')), capture = createPrivateCapture(directory);
  const owned = structuredClone(configurations.supplements!);
  owned.renewal.notices.locale = 'en';
  owned.renewal.recovery.activeGraceSeconds = 20000000;
  const emailOf = async (clientId: string) => String((await admin.query('SELECT email FROM public.clients WHERE id=$1', [clientId])).rows[0].email);
  const profile = (recipient: string) => ({ env: { OPENLUP_EMAIL_MODE: 'test', OPENLUP_EMAIL_FROM: 'store@example.test',
    OPENLUP_EMAIL_TEST_RECIPIENT: recipient, OPENLUP_EMAIL_API_KEY: 're_synthetic' } });
  const chosen: OwnedTestEmail['testEmailProvider'] = async () => ({
    createTestEmailSender: input => providers[0]!.create({ ...input, fetch: (_url, init) => fetch(standIn, init) }),
  });
  ownedEmail.testEmailProvider = chosen;
  // The scheduled commands accept only the store's own runtime login.
  const password = randomBytes(24).toString('hex'), login = new URL(runtimeUrl);
  await admin.query(`CREATE ROLE starter_runtime LOGIN INHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD '${password}' IN ROLE service_role`);
  login.username = 'starter_runtime'; login.password = password; login.search = '';
  const storeUrl = login.toString();
  const { runScheduledCare, runScheduledRenewal } = await import('../../examples/neutral-store/host/scheduled-renewal.ts');
  try {
    await retire(); await stock(1000);
    await admin.query('DELETE FROM public.outbox_events');
    const paying = await active(), recipient = await emailOf(paying.clientId);
    const paidMail = async () => (await runScheduledRenewal(storeUrl, { ...owned, renewal: { ...owned.renewal, enabled: false } },
      { diagnostics: true, capture, email: profile(recipient) }))!.paidMail;
    expect(await paidMail()).toMatchObject({ claimed: 1, processed: 1 });
    expect(await paidMail()).toMatchObject({ claimed: 0 });
    expect(requests).toHaveLength(1);

    const renewing = await deps(paying.subscriptionId, 'succeeded');
    expect((await api.runOneAutomaticSubscriptionRenewal(renewing.input, renewing.due, now)).status).toBe('succeeded');
    expect(await paidMail()).toMatchObject({ claimed: 1, processed: 1 });
    expect(await paidMail()).toMatchObject({ claimed: 0 });
    expect(requests).toHaveLength(2);
    expect(requests[1]!.body.text).toContain(paying.subscriptionId);

    const failing = await active(), failed = await emailOf(failing.clientId);
    const care = () => runScheduledCare(storeUrl, owned, { publicOrigin: 'http://localhost:4319', capture, email: profile(failed) });
    // A new subscription has its own confirmation. Send it first, so that only the failed payment is left.
    await care();
    expect(requests).toHaveLength(3);
    const declining = await deps(failing.subscriptionId, 'declined');
    expect((await api.runOneAutomaticSubscriptionRenewal(declining.input, declining.due, now)).status).toBe('refused');
    await care(); await care();
    expect(requests).toHaveLength(4);

    expect(requests.map(request => [request.body.to].flat())).toEqual([[recipient], [recipient], [failed], [failed]]);
    expect(requests.map(request => request.body.subject)).toEqual([owned.renewal.notices.copy.en.paid.subject,
      'Subscription renewal receipt', 'Subscription enrollment confirmation', 'Payment needs attention']);
    expect(new Set(requests.map(request => request.key)).size).toBe(4);
    for (const request of requests) {
      expect(request).toMatchObject({ authorization: 'Bearer re_synthetic', key: expect.stringMatching(/^store-email:[a-f0-9]{64}$/),
        body: { from: 'store@example.test' } });
    }
  } finally {
    ownedEmail.testEmailProvider = null;
    await admin.query('DROP ROLE starter_runtime');
    server.close(); await rm(directory, { recursive: true, force: true });
  }
}, 30000);

async function restartedRetry(at: string, configuration: string) {
  const moduleUrl = pathToFileURL(resolve('examples/neutral-store/host/renewal-sandbox.ts')).href;
  const configUrl = pathToFileURL(resolve('examples/neutral-store/owned/store.config.ts')).href;
  const code = `import pg from 'pg';import {readFileSync} from 'node:fs';
    import {createNativeRenewalCodec,createNativeRetryDriver} from '@openlup/platform/subscriptions';
    import {composeRenewalSandbox} from ${JSON.stringify(moduleUrl)};
    import {configurations} from ${JSON.stringify(configUrl)};
    const input=JSON.parse(readFileSync(0,'utf8'));const pool=new pg.Pool({connectionString:input.url});
    const executor={query:(sql,values)=>pool.query(sql,values)};
    const transaction=async work=>{const db=await pool.connect();try{await db.query('BEGIN');const value=await work(db);await db.query('COMMIT');return value;}catch(error){await db.query('ROLLBACK');throw error;}finally{db.release();}};
    try{const codec=createNativeRenewalCodec();const host=composeRenewalSandbox({executor,withTransaction:transaction,codec,
      config:configurations[input.configuration].renewal,now:()=>input.at,failureTemplate:'failed',recoveredTemplate:'recovered',recoveryPath:'/recover'});
      await host.refresh();const driver=createNativeRetryDriver({executor,withTransaction:transaction,decode:codec.decode,
        ...host.retry,validateInput:host.policy.validateInput,classifyFailure:host.policy.classifyFailure,failureTemplate:'failed',recoveryPath:'/recover'});
      process.stdout.write(JSON.stringify(await driver.run(input.at,10)));
    }finally{await pool.end();}`;
  const child = spawn(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e', code], { stdio: ['pipe', 'pipe', 'pipe'] });
  let errors = ''; child.stderr.setEncoding('utf8'); child.stderr.on('data', chunk => { errors += chunk; });
  let output = ''; child.stdout.setEncoding('utf8'); child.stdout.on('data', chunk => { output += chunk; });
  child.stdin.end(JSON.stringify({ url: runtimeUrl, at, configuration }));
  const [exit] = await once(child, 'exit');
  expect(/https?:\/\/|(?:rcv_)?[A-Za-z0-9_-]{43}|[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+/.test(output + errors)).toBe(false);
  if (exit !== 0 || output.length > 65536) throw new Error('starter_restart_worker_unavailable');
  return JSON.parse(output);
}

it('keeps an ambiguous prepared attempt through an actual process restart and consumes matching late observation once', async () => {
  await retire(); await stock(1000);
  const purchase = await active(), d = await deps(purchase.subscriptionId, 'declined');
  const initial = await api.runOneAutomaticSubscriptionRenewal(d.input, d.due, now);
  const row = (await api.createPostgresRetryStore(executor).read(initial.operationId))!;
  const config = structuredClone(configurations.supplements!.renewal); config.sandbox.retry = 'ambiguous';
  const host = composeRenewalSandbox({ executor, withTransaction: transaction, codec: d.codec, config,
    now: () => row.nextRetryAt!, failureTemplate: 'failed', recoveredTemplate: 'recovered', recoveryPath: '/recover' });
  await host.refresh();
  const driver = api.createNativeRetryDriver({ executor, withTransaction: transaction, decode: d.codec.decode,
    ...host.retry, validateInput: host.policy.validateInput, classifyFailure: host.policy.classifyFailure,
    failureTemplate: 'failed', recoveryPath: '/recover' });
  const prepareAt = row.nextRetryAt!;
  const firstReadbackAt = new Date(Date.parse(prepareAt) + 30_000).toISOString();
  const recoveryAt = new Date(Date.parse(firstReadbackAt) + 30_000).toISOString();
  expect(await driver.run(prepareAt, 10)).toEqual([{ operationId: initial.operationId, status: 'awaiting_provider' }]);
  expect(await restartedRetry(prepareAt, 'supplements')).toEqual([]);
  expect(await restartedRetry(firstReadbackAt, 'supplements')).toEqual([{ operationId: initial.operationId, status: 'awaiting_provider' }]);
  const simulator = payments.createPostgresSandboxPaymentSimulator(executor, {
    dunningTemplateSlug: 'failed', recoveryTemplateSlug: 'recovered', recoveryUrlPath: '/recover' });
  const attempt = (await simulator.readAttempt({ settlementIntentId: row.settlementIntentId }))!;
  await simulator.recordObservation({ attemptId: attempt.id, idempotencyKey: `late:${attempt.id}`, outcome: 'captured', occurredAt: prepareAt });
  expect(await restartedRetry(firstReadbackAt, 'supplements')).toEqual([]);
  expect(await restartedRetry(recoveryAt, 'supplements')).toEqual([{ operationId: initial.operationId, status: 'succeeded' }]);
  expect(await restartedRetry(recoveryAt, 'supplements')).toEqual([]);
  expect((await admin.query('SELECT count(*)::int AS n FROM public.payment_simulator_attempts WHERE settlement_intent_id=$1', [row.settlementIntentId])).rows[0].n).toBe(1);
}, 30000);

it('reconciles a committed receipt with lost ACK without rebinding or reissuing, and refuses a missing private artifact', async () => {
  await retire(); await stock(1000);
  const purchase = await active(), d = await deps(purchase.subscriptionId, 'declined');
  await api.runOneAutomaticSubscriptionRenewal(d.input, d.due, now);
  const claimed = (await runtime.query('SELECT * FROM public.subscription_dunning_claim_batch(100,60,6)')).rows
    .find(row => row.subscription_id === purchase.subscriptionId && row.notification_kind === 'payment_failed')!;
  expect(claimed).toBeTruthy();
  const root = resolve('.context/scratch/r2b'); await mkdir(root, { recursive: true });
  const directory = await mkdtemp(resolve(root, 'notice-fault-'));
  const store = createPostgresTransactionalDeliveryStore({ connectionString: runtimeUrl });
  const config = structuredClone(configurations.supplements!); config.renewal.recovery.activeGraceSeconds = 20000000;
  const key = `subscription-notice:dunning:${claimed.id}`;
  const notice = { id: String(claimed.id), messageKey: key, source: 'dunning' as const,
    subscriptionId: purchase.subscriptionId, clientId: purchase.clientId, kind: 'payment_failed',
    templateSlug: 'subscription-payment-failed-1', payload: claimed.payload, recoveryUrlPath: null };
  const recipient = (await runtime.query('SELECT public.dunning_lifecycle_recipient($1::uuid) AS recipient', [purchase.clientId])).rows[0].recipient;
  let lost = false;
  const capture = createPrivateCapture(directory);
  const faultHost = createLifecycleNoticeHost({ config, publicOrigin: 'http://localhost:4319', withTransaction: transaction, capture,
    receipts: { ...store, async recordAccepted(value) { const receipt = await store.recordAccepted(value);
      if (!lost) { lost = true; throw new Error('synthetic_lost_ack'); } return receipt; } },
  });
  try {
    const command = { ...await faultHost.bind({ ...notice, id: notice.id.toUpperCase(),
      subscriptionId: notice.subscriptionId.toUpperCase(), clientId: notice.clientId.toUpperCase() }, recipient), idempotencyKey: key };
    expect(/^token:[0-9a-f-]{36}$/.test(command.accessGrantReference ?? '')).toBe(true);
    await expect(faultHost.delivery.send(command)).rejects.toThrow('transactional_delivery_unavailable');
    expect(await store.readReceipt(key)).toMatchObject({ state: 'accepted' });
    const before = (await runtime.query('SELECT id,xmin::text,revoked_at,expires_at FROM public.commerce_checkout_recovery_tokens WHERE order_id=(SELECT order_id FROM public.subscription_retry_obligations WHERE subscription_id=$1)', [purchase.subscriptionId])).rows;
    // Fixture fault: the abandoned native sending lease expires before restart.
    await admin.query("UPDATE public.subscription_dunning_notifications SET lease_expires_at=clock_timestamp()-interval '1 second' WHERE id=$1", [notice.id]);
    const host = createLifecycleNoticeHost({ config, publicOrigin: 'http://localhost:4319', withTransaction: transaction, capture, receipts: store });
    let rebound = false;
    const binding = api.createPostgresLifecycleMessages({ ...host, async bind(value, contact) {
      if (value.id === notice.id) rebound = true;
      return host.bind(value, contact);
    }, async withSession(work) { const db = await runtime.connect(); try { return await work(db); } finally { db.release(); } } });
    expect((await binding.run(100)).replayed).toBeGreaterThanOrEqual(1);
    expect(rebound).toBe(false);
    expect((await runtime.query('SELECT id,xmin::text,revoked_at,expires_at FROM public.commerce_checkout_recovery_tokens WHERE order_id=(SELECT order_id FROM public.subscription_retry_obligations WHERE subscription_id=$1)', [purchase.subscriptionId])).rows).toEqual(before);
    await rm(directory, { recursive: true, force: true });
    await expect(host.delivery.readReceipt(key)).rejects.toThrow('starter_notice_identity_unavailable');
    await expect(host.delivery.send(command)).rejects.toThrow('starter_notice_identity_unavailable');
  } finally { await store.close(); await rm(directory, { recursive: true, force: true }); }
}, 30000);

it('counts returned native outcome classes without conflating a decline with an infrastructure error', () => {
  expect(summarizeRenewalRun({ renewals: [{ status: 'succeeded' }, { status: 'deferred' }, { status: 'lease_active' },
    { status: 'terminal_replay' }, { status: 'refused' }], retries: [{ status: 'awaiting_provider' },
    { status: 'error' }, { status: 'succeeded' }] })).toEqual({ checked: 8, updated: 2, failures: 2, deferred: 3, errors: 1 });
  expect(() => summarizeRenewalRun({ renewals: [{ status: 'invented' }], retries: [] })).toThrow('starter_renewal_result_invalid');
});

it('uses the current server-authorized repair method and evidence on the original frozen obligation', async () => {
  await retire(); await stock(1000);
  const purchase = await active(), d = await deps(purchase.subscriptionId, 'declined');
  const initial = await api.runOneAutomaticSubscriptionRenewal(d.input, d.due, now);
  const retryStore = api.createPostgresRetryStore(executor), row = (await retryStore.read(initial.operationId))!;
  const methodRef = `sandbox:repair:${purchase.subscriptionId}`, evidenceRef = `sandbox:repair-evidence:${purchase.subscriptionId}`;
  await api.createPostgresPurchaseRenewalWriter(executor).transitionMethod({ subscriptionId: purchase.subscriptionId,
    eventKey: randomUUID(), expectedState: 'healthy', healthState: 'healthy', methodRef, evidenceRef });
  const raw = randomBytes(32).toString('base64url'), digest = createHash('sha256').update(raw).digest('hex');
  const liveNow = new Date().toISOString();
  await runtime.query('SELECT public.dunning_lifecycle_issue_recovery_token($1::uuid,$2,$3::timestamptz)',
    [row.caseId, digest, new Date(Date.parse(liveNow) + 3600000).toISOString()]);
  const token = (await runtime.query('SELECT id FROM public.commerce_checkout_recovery_tokens WHERE token_hash=$1', [digest])).rows[0];
  expect(token).toBeTruthy();
  const authorization = await retryStore.authorizeRecovery(initial.operationId, String(token.id), methodRef, evidenceRef, liveNow);
  await retryStore.scheduleRecovery(initial.operationId, `repair:${initial.operationId}`, String(authorization.id), liveNow);
  const host = composeRenewalSandbox({ executor, withTransaction: transaction, codec: d.codec,
    config: configurations.supplements!.renewal, now: () => liveNow,
    failureTemplate: 'failed', recoveredTemplate: 'recovered', recoveryPath: '/recover' });
  await host.refresh();
  const writer = api.createPostgresPurchaseRenewalWriter(executor);
  const driver = api.createNativeRetryDriver({ executor, withTransaction: transaction, decode: d.codec.decode,
    ...host.retry, validateInput: host.policy.validateInput, classifyFailure: host.policy.classifyFailure,
    payments: { ...host.retry.payments, async execute(request) {
      // The exact committed preparation owns dispatch even after a subsequent host refresh.
      await writer.transitionMethod({ subscriptionId: purchase.subscriptionId, eventKey: randomUUID(),
        expectedState: 'healthy', healthState: 'healthy', methodRef, evidenceRef: 'sandbox:after-prepare' });
      await host.refresh();
      return host.retry.payments.execute(request);
    } },
    failureTemplate: 'failed', recoveryPath: '/recover' });
  await writer.transitionMethod({ subscriptionId: purchase.subscriptionId, eventKey: randomUUID(),
    expectedState: 'healthy', healthState: 'healthy', methodRef: 'sandbox:different', evidenceRef: 'sandbox:changed' });
  // Neither a cached method nor an older grant authorizes the changed credential.
  const snapshot = d.codec.decode((await runtime.query(
    'SELECT cycle_snapshot FROM public.subscription_renewal_operations WHERE id=$1', [initial.operationId])).rows[0].cycle_snapshot);
  expect((await host.retry.readFrozenMandate(snapshot)).authorized).toBe(false);
  await host.refresh();
  expect((await host.retry.readFrozenMandate(snapshot)).authorized).toBe(false);
  await writer.transitionMethod({ subscriptionId: purchase.subscriptionId, eventKey: randomUUID(),
    expectedState: 'healthy', healthState: 'healthy', methodRef, evidenceRef });
  await host.refresh();
  for (const patch of [{ payerAccountRef: 'other:payer' }, { authorizationRef: 'other:authorization' },
    { unattendedChargeAuthorizedAt: 'infinity' }, { settlementChannelKey: 'other' }]) {
    expect((await host.retry.readFrozenMandate({ ...snapshot, ...patch })).authorized).toBe(false);
  }
  expect((await host.retry.readFrozenMandate({ ...snapshot, payerAccountRef: null })).authorized).toBe(true);
  expect(await driver.run(liveNow, 10)).toEqual([{ operationId: initial.operationId, status: 'succeeded' }]);
  const attempt = await payments.createPostgresSandboxPaymentSimulator(executor, {
    dunningTemplateSlug: 'failed', recoveryTemplateSlug: 'recovered', recoveryUrlPath: '/recover' })
    .readAttempt({ settlementIntentId: row.settlementIntentId });
  expect(attempt?.methodFacts).toMatchObject({ methodRef, methodEvidenceRef: evidenceRef, authorizationRef: d.due.authorizationRef });
  expect(await retryStore.read(initial.operationId)).toMatchObject({ orderId: row.orderId, cycleId: row.cycleId, state: 'recovered' });
  expect(await driver.run(liveNow, 10)).toEqual([]);
  expect((await runtime.query('SELECT consumed_at FROM public.subscription_retry_recovery_authorizations WHERE id=$1', [authorization.id])).rows[0].consumed_at).not.toBeNull();
}, 30000);

it('maps a known transactional command conflict to a final disposition without delivering or reissuing', async () => {
  await retire(); await stock(1000);
  const purchase = await active(), d = await deps(purchase.subscriptionId, 'declined');
  await api.runOneAutomaticSubscriptionRenewal(d.input, d.due, now);
  const notice = (await runtime.query('SELECT * FROM public.subscription_dunning_claim_batch(100,60,6)')).rows
    .find(row => row.subscription_id === purchase.subscriptionId && row.notification_kind === 'payment_failed')!;
  const key = `subscription-notice:dunning:${notice.id}`;
  const root = resolve('.context/scratch/r2b'); await mkdir(root, { recursive: true });
  const directory = await mkdtemp(resolve(root, 'notice-conflict-'));
  const receipts = createPostgresTransactionalDeliveryStore({ connectionString: runtimeUrl });
  const config = structuredClone(configurations.supplements!); config.renewal.recovery.activeGraceSeconds = 20000000;
  const host = createLifecycleNoticeHost({ config, publicOrigin: 'http://localhost:4319', withTransaction: transaction,
    capture: createPrivateCapture(directory), receipts });
  try {
    const recipient = (await runtime.query('SELECT public.dunning_lifecycle_recipient($1::uuid) AS recipient', [purchase.clientId])).rows[0].recipient;
    const command = { ...await host.bind({ id: notice.id, messageKey: key, source: 'dunning', subscriptionId: purchase.subscriptionId,
      clientId: purchase.clientId, kind: 'payment_failed', templateSlug: 'subscription-payment-failed-1', payload: notice.payload, recoveryUrlPath: null }, recipient), idempotencyKey: key };
    await receipts.recordFailed({ idempotencyKey: key, commandFingerprint: '0'.repeat(64), errorCode: 'synthetic_conflict' });
    expect(await host.delivery.send(command)).toEqual({ state: 'failed', deliveryReference: null, retryable: false });
    expect(await receipts.readReceipt(key)).toMatchObject({ state: 'failed', attemptCount: 1 });
    expect((await runtime.query('SELECT count(*)::int AS n FROM public.commerce_checkout_recovery_tokens WHERE order_id=(SELECT order_id FROM public.subscription_retry_obligations WHERE subscription_id=$1)', [purchase.subscriptionId])).rows[0].n).toBe(1);
  } finally { await receipts.close(); await rm(directory, { recursive: true, force: true }); }
}, 30000);

// Measured 5.8–6.0 s including installation and UI build; 30 s exceeds four times the maximum.
// The job writes through the sandbox; the customer only reads through the UI.
it.runIf(existsSync(chromium.executablePath())).each(Object.values(configurations))('$id: runs the renewal effect browser journey against PostgreSQL', async configurationInput => {
  const config = structuredClone(configurationInput); config.offer.freeShippingFromMinor = 100_000;
  const app = resolve('examples/neutral-store');
  const root = resolve('.context/scratch'); await mkdir(root, { recursive: true });
  const directory = await mkdtemp(resolve(root, 'starter-renewal-browser-'));
  const fixture = resolve(directory, 'fixture.private.json');
  const configuration = resolve(app, '.context', `renewal-${config.id}.config.mjs`);
  let host: ChildProcess | undefined, container: PostgresContainer | undefined;
  const pools: Pool[] = [];
  try {
    // The HTTP host requires its selected starter login and database. The other
    // cases' installed-consumer fixture deliberately uses a different profile.
    container = await runPostgresContainer({ name: `starter-renewal-browser-${config.id}-${process.pid}`, database: 'neutral_store', password: 'synthetic-conformance' });
    if (!await waitForPostgresTcpReady(container.connectionString)) throw new Error('starter_browser_postgres_required');
    const owner = new Pool({ connectionString: container.connectionString }); pools.push(owner);
    for (const role of ['starter_runtime', 'starter_restore']) await owner.query(`CREATE ROLE ${role} LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD 'synthetic-conformance'`);
    const selection = { generation: 'qualified-v2', roleMode: 'installer-managed', bootstrapLogin: 'postgres', migrationLogin: 'postgres', runtimeLogin: 'starter_runtime', restoreLogin: 'starter_restore' } as const;
    const migration = new Pool({ connectionString: container.connectionString, options: qualifiedPostgresStartupOptions(selection) }); pools.push(migration);
    const runner = createPlatformPostgresMigrationRunner({ connectionString: container.connectionString }, { installation: selection, poolFactory: () => migration });
    await runner.apply(); expect((await runner.status()).pending).toEqual([]);
    await owner.query(`COMMENT ON DATABASE neutral_store IS '${demonstrationMarker}'`);
    await applyDemoSeed(config, { connection: owner, installRole: 'postgres', runtimeRole: 'starter_runtime', close: async () => {} });
    const connection = new URL(container.connectionString); connection.username = 'starter_runtime'; connection.password = ''; connection.protocol = 'postgresql:';
    const privateConnection = new URL(connection); privateConnection.password = 'synthetic-conformance';
    const runtime = new Pool({ connectionString: privateConnection.toString() }); pools.push(runtime);
    const executor = { query: (sql: string, values?: unknown[]) => runtime.query(sql, values) };
    const transaction = async <T>(work: (db: typeof executor) => Promise<T>) => {
      const db = await runtime.connect();
      try { await db.query('BEGIN'); const result = await work(db); await db.query('COMMIT'); return result; }
      catch (error) { await db.query('ROLLBACK'); throw error; } finally { db.release(); }
    };
    const keyring = resolve(directory, 'quote-keyring.private.json');
    await writeFile(keyring, JSON.stringify({ current: randomBytes(32).toString('base64url') }), { mode: 0o600 });
    // Select fictional nonzero shipping in this process before loading the real host.
    const setup = `import {configurations} from ${JSON.stringify(pathToFileURL(resolve(app, 'owned/store.config.ts')).href)};
configurations[${JSON.stringify(config.id)}].offer.freeShippingFromMinor=100000;`;
    host = spawn(process.execPath, ['--experimental-strip-types', '--import', `data:text/javascript,${encodeURIComponent(setup)}`,
      resolve('tests/helpers/neutralStoreScenario.mjs'), '--configuration', config.id,
      '--database-url', connection.toString(), '--quote-acceptance-key-file', keyring],
    { cwd: directory, env: { ...processEnvironment, PGPASSWORD: 'synthetic-conformance' }, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    host.stdout!.on('data', data => { output += String(data); }); host.stderr!.on('data', () => {});
    const base = await vi.waitFor(() => {
      const origin = /Neutral store local candidate: (http:\/\/127\.0\.0\.1:\d+)\n/.exec(output)?.[1];
      if (!origin) throw new Error('starter_browser_origin_required');
      return origin;
    }, { timeout: 15_000 });
    const call = async (operation: string, payload: Record<string, unknown>) => {
      const response = await fetch(`${base}/api/actions/${operation}`, { method: 'POST', headers: {
        Origin: base, 'Content-Type': 'application/json', 'X-Starter-Request': '1', 'Idempotency-Key': randomUUID(),
      }, body: JSON.stringify(payload) });
      const result = await response.json(); expect(result.ok).toBe(true); return result.value;
    };
    const email = `renewal-${randomUUID()}@example.test`;
    const accountConnection = new URL(connection); accountConnection.password = 'synthetic-conformance';
    const accounts = createPostgresAccountLinkStore({ connectionString: accountConnection.toString() });
    try { await accounts.createAccount({ email, principalId: randomUUID(), acquisitionSource: 'fixture', lifecycleStage: 'customer' }); }
    finally { await accounts.close(); }
    const payload = { locale: 'en', email, configuration: config.id, acquisitionCapability: ACQUISITION_TERMS_CAPABILITY,
      country: config.market.country, termsAccepted: true, termsRevision: config.legal.revision,
      firstName: 'Example', lastName: 'Buyer', phone: '000000000', line1: '1 Example Lane', city: 'Example City', postalCode: '00000',
      cart: { schemaVersion: 1, configuration: config.id, mode: 'subscription', cadenceDays: config.offer.defaultCadenceDays,
        lines: [{ sku: config.offer.products[0]!.sku, quantity: 1 }] } };
    const quote = await call('offer.validate', payload);
    const purchase = await call('checkout.create', { ...payload, ...quote.renewalNotice, quoteAcceptance: quote.quoteAcceptance, expectedTotal: quote.expectedTotal });
    await call('payment.simulate', { orderRef: purchase.orderRef, token: purchase.token, outcome: 'captured' });
    const subscriptionId = (await runtime.query('SELECT subscription_id FROM public.subscription_activations WHERE order_id=$1', [purchase.orderRef])).rows[0].subscription_id;
    const client = (await runtime.query('SELECT id,principal_id FROM public.clients WHERE email=$1', [email])).rows[0];
    const dueAt = (await runtime.query('SELECT next_cycle_at FROM public.subscriptions WHERE id=$1', [subscriptionId])).rows[0].next_cycle_at.toISOString();
    const codec = api.createNativeRenewalCodec();
    const owned = structuredClone(config.renewal); owned.enabled = true; owned.sandbox.initial = 'succeeded';
    const sandbox = composeRenewalSandbox({ executor, withTransaction: transaction, codec, config: owned,
      now: () => dueAt, failureTemplate: 'failed', recoveredTemplate: 'recovered', recoveryPath: '/recover' });
    const job = createRenewalJob({ config: owned, beforeRun: sandbox.refresh,
      async withSession(work) { const db = await runtime.connect(); try { return await work(db); } finally { db.release(); } },
      native: { executor, withTransaction: transaction, codec, settlement: db => api.createPostgresRenewalSettlementPort(db, codec, transaction),
        inventory: inventory.createPostgresRenewalReservationPort(executor), paymentRails: sandbox.paymentRails,
        policy: sandbox.policy, retry: sandbox.retry, failureTemplate: 'failed', recoveryPath: '/recover', workerId: 'starter-browser-proof',
        now: () => dueAt, catalogue: { version: 'complete-test-catalogue', migration: 'native-test-catalogue' },
        readiness: async () => ({ state: 'ready', candidate: { artifact: 'fixture', configuration: config.id,
          environment: 'disposable', database: 'fixture', schema: 'complete' }, loadedPackages: [], issues: [] }) } });
    expect(await job.services.run()).toMatchObject({ renewals: [{ status: 'succeeded' }] });
    const projection = await readAccountRenewal(executor, { principalId: client.principal_id, clientId: client.id });
    const renewal = projection.subscriptions.find(row => row.subscriptionId === subscriptionId)!;
    const order = (await runtime.query(`SELECT o.id,o.total_amount_minor::int AS total_cents,o.currency_code AS currency,
      (SELECT sum(amount_minor)::int FROM public.commerce_order_adjustments WHERE order_id=o.id AND kind='shipping_charge') AS shipping,
      op.cycle_snapshot FROM public.commerce_orders o JOIN public.subscription_cycles cycle ON cycle.id=o.subscription_cycle_id
      JOIN public.subscription_renewal_operations op ON op.id=cycle.renewal_operation_id
      WHERE cycle.subscription_id=$1`, [subscriptionId])).rows[0];
    const initialShipping = (await runtime.query("SELECT sum(amount_minor)::int AS shipping FROM public.commerce_order_adjustments WHERE order_id=$1 AND kind='shipping_charge'", [purchase.orderRef])).rows[0].shipping;
    expect(initialShipping).toBe(640);
    expect(order.shipping).toBe(initialShipping);
    const frozen = codec.decode(order.cycle_snapshot).pricingSnapshot;
    expect(order.total_cents).toBe(frozen.totalAmountMinor);
    expect(order.total_cents).toBe(frozen.productSubtotalAmountMinor! - frozen.discountAmountMinor! + initialShipping);
    expect(order.id).not.toBe(purchase.orderRef);
    expect(Date.parse(String(renewal.chargeAt))).toBe(Date.parse(dueAt) + config.offer.defaultCadenceDays * 86_400_000);
    await writeFile(fixture, JSON.stringify({ email, identityMailbox: resolve(directory, '.context/captured-messages/identity.jsonl'),
      subscriptionId, nextCharge: renewal.nextCharge, order: { orderId: order.id, total: { amountMinor: order.total_cents, currency: order.currency } } }), { mode: 0o600 });
    await mkdir(resolve(app, '.context'), { recursive: true });
    await writeFile(configuration, `import {defineConfig} from '@playwright/test';
export default defineConfig({testDir:'../browser',testMatch:'renewal.proof.ts',workers:1,fullyParallel:false,
  reporter:'list',metadata:{renewalFixture:${JSON.stringify(fixture)}},
  use:{baseURL:${JSON.stringify(base)},headless:true,trace:'off',screenshot:'off',video:'off'}});`);
    execFileSync(process.execPath, [resolve('node_modules/vite/bin/vite.js'), 'build'], { cwd: app, stdio: 'pipe' });
    try { process.stdout.write(execFileSync(process.execPath, [resolve('node_modules/@playwright/test/cli.js'), 'test', '--config', configuration],
      { cwd: app, encoding: 'utf8', timeout: 30_000, stdio: 'pipe' })); }
    catch (error) {
      if (error && typeof error === 'object' && 'stdout' in error) process.stdout.write(String(error.stdout));
      throw new Error('starter_renewal_browser_failed');
    }
  } finally {
    if (host && host.exitCode === null && host.signalCode === null) { const exited = once(host, 'exit'); host.kill('SIGTERM'); await exited; }
    await closePostgres(container, pools);
    await rm(directory, { recursive: true, force: true }); await rm(configuration, { force: true });
  }
}, 30_000);

it('reconciles one notice per effective change, a paused renewal and a repaired method with guarded test delivery', async () => {
  await retire();
  const { subscriptionId, clientId } = await active();
  const client = (await runtime.query('SELECT email,principal_id FROM public.clients WHERE id=$1', [clientId])).rows[0];
  const receipts = createPostgresTransactionalDeliveryStore({ connectionString: runtimeUrl });
  await mkdir('.context/scratch', { recursive: true });
  const directory = await mkdtemp(resolve('.context/scratch/notice-care-'));
  const capture = createPrivateCapture(directory);
  const preview = createInMemoryEmailTransport();
  const config = structuredClone(configurations.supplements!);
  config.renewal.notices.locale = 'en';
  const delivery = (allowed: string) => createStoreEmailDelivery({ receipts, env: { OPENLUP_EMAIL_MODE: 'test',
    OPENLUP_EMAIL_TEST_RECIPIENT: allowed, OPENLUP_EMAIL_FROM: 'store@example.test', OPENLUP_EMAIL_API_KEY: 'synthetic' },
    createTransport: policy => createOwnedTestEmailTransport(policy, { providerKind: 'synthetic', sendTest: preview.send }) });
  const run = async (afterBind?: (kind: string) => Promise<void>, limit = 100, allowed = client.email) => {
    const host = createLifecycleNoticeHost({ config, publicOrigin: 'http://localhost:4319', withTransaction: transaction,
      capture, receipts, email: delivery(allowed) });
    return api.createPostgresLifecycleMessages({ ...host, reconcileChanges: true,
      async bind(notice, recipient) {
        if (notice.subscriptionId !== subscriptionId) throw new Error('unselected_notice');
        const binding = await host.bind(notice, recipient);
        await afterBind?.(notice.kind);
        return binding;
      },
      async withSession(work) { const db = await runtime.connect(); try { return await work(db); } finally { db.release(); } },
    }).run(limit);
  };
  const apply = async (action: string, key = randomUUID()) => (await runtime.query(
    'SELECT public.subscription_command_apply($1,$2,$3,$4,$5,$6,clock_timestamp(),$7) AS result',
    [client.principal_id, clientId, key, subscriptionId, action, JSON.stringify(action === 'reactivate' ? { confirmedChargeTiming: true } : {}),
      JSON.stringify(config.renewal.subscriptionCare.terms)])).rows[0].result;
  try {
    await admin.query("UPDATE public.subscriptions SET next_cycle_at=now()+interval '4 days',updated_at=now()-interval '6 days' WHERE id=$1", [subscriptionId]);
    await runtime.query('SELECT public.dunning_lifecycle_renewal_reminder_enqueue(100)');
    expect((await runtime.query('SELECT id FROM public.subscription_reminder_ledger WHERE subscription_id=$1', [subscriptionId])).rows).toHaveLength(1);
    expect(await apply('pause')).toMatchObject({ status: 'applied' });
    await admin.query("UPDATE public.subscription_pause_windows SET ends_at=now()+interval '2 days' WHERE subscription_id=$1", [subscriptionId]);
    await run();
    expect(preview.sent).toHaveLength(3);
    const enrollment = preview.sent.find(message => message.subject.includes('enrollment'));
    expect(enrollment?.text).toContain('Renewal cadence');
    expect(enrollment?.text).not.toContain('Charge date');
    expect(preview.sent.some(message => message.text?.includes('Pause ends'))).toBe(true);
    const key = randomUUID();
    const resume = await apply('resume', key);
    expect(resume.status).toBe('applied');
    expect((await apply('resume', key)).eventId).toBe(resume.eventId);
    await run(); await run();
    expect(preview.sent).toHaveLength(4);
    expect(preview.sent[3]!.text).toContain('does not confirm payment');
    const receipt = await receipts.readReceipt('subscription-notice:event:' + resume.eventId);
    expect(receipt?.deliveryReference).toMatch(/^email:/);
    await admin.query("UPDATE public.subscription_method_states SET health_state='method_missing' WHERE subscription_id=$1", [subscriptionId]);
    await run(async kind => {
      if (kind === 'subscription.renewal_at_risk') {
        await admin.query("UPDATE public.subscription_method_states SET health_state='healthy' WHERE subscription_id=$1", [subscriptionId]);
      }
    });
    expect(preview.sent).toHaveLength(4);
    const warning = (await runtime.query("SELECT id,status FROM public.outbox_events WHERE aggregate_id=$1 AND event_type='subscription.notice.at_risk'", [subscriptionId])).rows;
    expect(warning).toEqual([{ id: expect.any(String), status: 'processed' }]);
    expect(await capture.read('subscription-notice:event:' + warning[0].id)).toBeNull();
    for (const action of ['skip_next_cycle', 'cancel', 'reactivate']) {
      expect(await apply(action)).toMatchObject({ status: 'applied' });
      await run(); await run();
    }
    expect(preview.sent).toHaveLength(7);
    expect(preview.sent[4]!.text).toContain('Next cycle');
    expect(preview.sent[6]!.subject).toContain('reactivated');

    // A pre-transport refusal freezes the warning. A contact edit must retire that key.
    await admin.query("UPDATE public.subscriptions SET next_cycle_at=now()+interval '3 days' WHERE id=$1", [subscriptionId]);
    await admin.query("UPDATE public.subscription_method_states SET health_state='mandate_not_chargeable_unattended' WHERE subscription_id=$1", [subscriptionId]);
    await run(undefined, 100, 'other@example.invalid');
    const frozen = (await runtime.query(`SELECT id FROM public.outbox_events WHERE aggregate_id=$1
      AND event_type='subscription.notice.at_risk' AND status='pending'`, [subscriptionId])).rows[0];
    const frozenKey = 'subscription-notice:event:' + frozen.id;
    expect(await capture.read(frozenKey)).toMatchObject({ recipient: client.email });
    await admin.query("UPDATE public.clients SET email=$2 WHERE id=$1", [clientId, randomUUID() + '@example.invalid']);
    await run();
    await admin.query("UPDATE public.clients SET email=$2 WHERE id=$1", [clientId, client.email]);
    await run();
    expect((await runtime.query("SELECT status FROM public.outbox_events WHERE id=$1", [frozen.id])).rows).toEqual([{ status: 'processed' }]);
    expect(await delivery(client.email).read(frozenKey)).toBeNull();
    expect(await receipts.readReceipt(frozenKey)).toMatchObject({ state: 'failed', attemptCount: 1 });
    expect(preview.sent).toHaveLength(7);

    // A warning displaced from the scan's first page during binding remains eligible.
    const other = await active();
    await admin.query("UPDATE public.subscriptions SET next_cycle_at=date_trunc('milliseconds',now())+interval '96 hours' WHERE id=$1", [subscriptionId]);
    await admin.query("UPDATE public.subscriptions SET next_cycle_at=now()+interval '3 days' WHERE id=$1", [other.subscriptionId]);
    // The day and cause still match even when the new instant differs below JS Date precision.
    let movedTo: string | undefined;
    const deferred = await run(async kind => {
      if (kind === 'subscription.renewal_at_risk') {
        movedTo = (await admin.query(`UPDATE public.subscriptions SET next_cycle_at=next_cycle_at+interval '1 microsecond'
          WHERE id=$1 RETURNING to_char(next_cycle_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS instant`, [subscriptionId])).rows[0].instant;
      }
    });
    expect(deferred.requeued).toBe(1);
    const pending = (await runtime.query(`SELECT id FROM public.outbox_events WHERE aggregate_id=$1
      AND event_type='subscription.notice.at_risk' AND status='pending'`, [subscriptionId])).rows;
    expect(pending).toHaveLength(1);
    const pendingKey = 'subscription-notice:event:' + pending[0].id;
    expect(await capture.read(pendingKey)).toBeNull();
    expect(await receipts.readReceipt(pendingKey)).toBeNull();
    expect(preview.sent).toHaveLength(7);
    await run(async kind => {
      if (kind === 'subscription.renewal_at_risk') {
        await admin.query("UPDATE public.subscription_method_states SET health_state='method_missing' WHERE subscription_id=$1", [other.subscriptionId]);
      }
    }, 1);
    expect(preview.sent[7]?.text).toContain('sekcja=payments');
    await admin.query("UPDATE public.subscription_method_states SET health_state='healthy' WHERE subscription_id=$1", [other.subscriptionId]);
    await run();
    expect(preview.sent).toHaveLength(8);
    expect(preview.sent[7]?.text).toContain(movedTo);
    expect(await receipts.readReceipt(pendingKey)).toMatchObject({ state: 'accepted', attemptCount: 1 });
    await admin.query("UPDATE public.subscriptions SET next_cycle_at=next_cycle_at+interval '24 hours' WHERE id=$1", [subscriptionId]);
    try {
      await run(async kind => {
        if (kind === 'subscription.renewal_at_risk') {
          await admin.query("UPDATE public.subscriptions SET next_cycle_at=next_cycle_at+interval '1 microsecond' WHERE id=$1", [subscriptionId]);
          await admin.query("INSERT INTO public.communication_delivery_controls(control_key,enabled) VALUES('subscription-renewal-at-risk',false)");
        }
      });
    } finally { await admin.query("DELETE FROM public.communication_delivery_controls WHERE control_key='subscription-renewal-at-risk'"); }
    await run();
    expect((await runtime.query(`SELECT payload->>'outcome' AS outcome FROM public.outbox_events
      WHERE aggregate_id=$1 AND event_type='subscription.notice.at_risk_outcome'`, [subscriptionId])).rows)
      .toEqual([{ outcome: 'disabled' }]);
    expect(preview.sent).toHaveLength(8);
    await admin.query("UPDATE public.subscription_method_states SET health_state='healthy' WHERE subscription_id=$1", [subscriptionId]);

    const pause = await apply('pause');
    expect(pause.status).toBe('applied');
    await run(undefined, 100, 'other@example.invalid');
    const pauseKey = 'subscription-notice:event:' + pause.eventId;
    expect(await capture.read(pauseKey)).toMatchObject({ kind: 'subscription.paused' });
    await admin.query("UPDATE public.subscription_pause_windows SET ends_at=now()+interval '20 days' WHERE event_id=$1", [pause.eventId]);
    await run();
    expect(preview.sent).toHaveLength(8);
    expect(await delivery(client.email).read(pauseKey)).toBeNull();
    expect((await runtime.query(`SELECT payload->>'reason' AS reason FROM public.outbox_events
      WHERE aggregate_id=$1 AND event_type='subscription.notice.suppressed' AND payload->>'sourceId'=$2`,
    [subscriptionId, pause.eventId])).rows).toEqual([{ reason: 'notice_capture_obsolete' }]);
    expect(await receipts.readReceipt(pauseKey)).toMatchObject({ state: 'failed', attemptCount: 1 });

    // Supersede a cancellation during binding, then suppress the reactivation at the recipient owner.
    expect(await apply('resume')).toMatchObject({ status: 'applied' });
    await run();
    expect(preview.sent).toHaveLength(9);
    const cancel = await apply('cancel');
    expect(cancel.status).toBe('applied');
    let reactivated: string | undefined;
    await run(async kind => {
      if (kind === 'subscription.cancelled') reactivated = (await apply('reactivate')).eventId;
    });
    expect(reactivated).toBeTruthy();
    expect(preview.sent).toHaveLength(9);
    await run(async kind => {
      if (kind === 'subscription.resumed') {
        // A real denial wins even when both the contact and rendered date drift.
        const email = randomUUID() + '@example.invalid';
        await admin.query('UPDATE public.clients SET email=$2 WHERE id=$1', [clientId, email]);
        await admin.query("UPDATE public.subscriptions SET next_cycle_at=next_cycle_at+interval '1 hour' WHERE id=$1", [subscriptionId]);
        await admin.query("SELECT public.communications_record_recipient_consent($1,'transactional','suppressed',now())",
          [createHash('sha256').update(email).digest('hex')]);
      }
    });
    expect((await runtime.query("SELECT reason FROM public.subscription_notice_refusals WHERE source_id=$1", [reactivated])).rows)
      .toEqual([{ reason: 'notice_policy_refused' }]);
    await admin.query('UPDATE public.clients SET email=$2 WHERE id=$1', [clientId, client.email]);
    await run();
    expect(preview.sent).toHaveLength(9);
  } finally { await receipts.close(); await rm(directory, { recursive: true, force: true }); }
}, 30000);

it('captures one effective package, stock and parcel notice per source across both actor roles', async () => {
  await retire(); await stock(0);
  const f = await active();
  const client = (await runtime.query('SELECT principal_id FROM public.clients WHERE id=$1', [f.clientId])).rows[0];
  const receipts = createPostgresTransactionalDeliveryStore({ connectionString: runtimeUrl });
  await mkdir('.context/scratch', { recursive: true });
  const dir = await mkdtemp(resolve('.context/scratch/notice-care-'));
  const capture = createPrivateCapture(dir);
  const config = structuredClone(configurations.supplements!);
  config.renewal.notices.locale = 'en';
  const run = async (afterBind?: (kind: string) => Promise<void>, reconcileDeliverySchedule = true) => {
    const host = createLifecycleNoticeHost({ config, publicOrigin: 'http://localhost:4319', withTransaction: transaction, capture, receipts });
    const worker = api.createPostgresLifecycleMessages({ ...host, reconcileChanges: true, reconcileDeliverySchedule,
      async bind(notice, recipient) {
        const bound = await host.bind(notice, recipient);
        if (notice.subscriptionId === f.subscriptionId) await afterBind?.(notice.kind);
        return bound;
      },
      async withSession(work) { const db = await runtime.connect(); try { return await work(db); } finally { db.release(); } },
    });
    const result = await worker.run(100);
    if (!afterBind) await worker.run(100);
    return result;
  };
  const verify = async (key: string, text: string) => {
    expect(await capture.read(key)).toMatchObject({ body: expect.stringContaining(text), clientId: f.clientId });
    expect(await receipts.readReceipt(key)).toMatchObject({ state: 'accepted', attemptCount: 1 });
  };
  try {
    const activation = (await runtime.query("SELECT id FROM public.subscription_events WHERE subscription_id=$1 AND event_type='subscription.activated'", [f.subscriptionId])).rows[0];
    const activationKey = 'subscription-notice:event:' + activation.id;
    await run(async kind => { if (kind === 'subscription.created') await resizeForRenewal(f); });
    expect(await capture.read(activationKey)).toBeNull();
    expect(await receipts.readReceipt(activationKey)).toBeNull();
    await run();
    await verify(activationKey, 'recurring total 300');
    const resize = (await runtime.query("SELECT id FROM public.subscription_events WHERE subscription_id=$1 AND event_type='subscription.customer_self_service.resize_bundle'", [f.subscriptionId])).rows[0];
    const d = await deps(f.subscriptionId, 'succeeded');
    expect(await binding(d, () => now).services.run()).toMatchObject({ renewals: [{ reason: 'inventory_unavailable' }] });
    const wait = (await runtime.query('SELECT id,cycle_number,renewal_operation_id FROM public.subscription_stock_wait_cases WHERE subscription_id=$1', [f.subscriptionId])).rows[0];
    await run();
    await verify('subscription-notice:event:' + resize.id, 'Package updated');
    const bundle = (await admin.query(`INSERT INTO public.subscription_events(subscription_id,event_type,idempotency_key,payload)
      VALUES($1,'subscription.bundle_template_changed',$2,'{"templateVersion":3}') RETURNING id`, [f.subscriptionId, randomUUID()])).rows[0];
    await run();
    await verify('subscription-notice:event:' + bundle.id, 'Package updated');
    await verify('subscription_stock_wait:' + wait.id + ':started', 'Cycle #' + wait.cycle_number);
    await stock(1000);
    const worker = binding(d, () => later);
    expect(await worker.services.run()).toMatchObject({ renewals: [{ status: 'succeeded' }] });
    const order = (await runtime.query('SELECT id FROM public.commerce_orders WHERE renewal_operation_id=$1', [wait.renewal_operation_id])).rows[0];
    const shipment = await parcel(order.id);
    expect(await worker.realizationAdmitted(order.id)).toMatchObject({ state: 'resumed' });
    await admin.query("UPDATE public.fulfillment_shipments SET status='handed_over',handed_over_at=now() WHERE id=$1", [shipment]);
    const port = destinations.createPostgresDestinationPort(runtime);
    const before = await port.read('shipment', shipment);
    const operator = randomUUID();
    await admin.query("INSERT INTO public.platform_human_principals(principal_id,email) VALUES($1,$2)", [operator, operator + '@example.invalid']);
    await admin.query("INSERT INTO public.platform_human_memberships(principal_id,role,membership_state,membership_provenance,membership_accepted_at) VALUES($1,'admin','active','legacy',now())", [operator]);
    await admin.query('INSERT INTO public.platform_communication_operators(principal_id,active) VALUES($1,true)', [operator]);
    await admin.query("UPDATE public.subscriptions SET next_cycle_at=now()+interval '28 days' WHERE id=$1", [f.subscriptionId]);
    await run();
    await verify('subscription_stock_wait:' + wait.id + ':resumed', 'stock delay has ended');
    for (const actor of [client.principal_id, operator]) {
      const key = randomUUID(), address = { newAddress: { recipientName: 'Future only', line1: 'Future lane', city: 'Fixture', postalCode: '00000', country: 'ZZ' } };
      const edit = async () => (await (actor === operator
        ? runtime.query('SELECT public.customer_support_change_shipping_destination($1,$2,$3,2,$4,now()) AS result', [actor, f.subscriptionId, address, key])
        : runtime.query('SELECT public.subscription_change_shipping_destination($1,$2,$3,$4,$5,2,now()) AS result', [actor, f.clientId, key, f.subscriptionId, address]))).rows[0].result;
      const result = await edit();
      expect(result).toMatchObject({ outcome: 'applied_from_next_parcel', replayed: false });
      expect(await edit()).toMatchObject({ replayed: true });
      let moved = false;
      const resultAfterBind = await run(async kind => {
        if (kind === 'subscription.address_changed') {
          if (actor !== operator) await admin.query("UPDATE public.clients SET first_name='New name' WHERE id=$1", [f.clientId]);
          moved = (await runtime.query(`SELECT public.subscription_command_apply($1,$2,$3,$4,
            'skip_next_cycle','{}',clock_timestamp(),$5)->>'status' AS status`, [client.principal_id, f.clientId,
          randomUUID(), f.subscriptionId, JSON.stringify(config.renewal.subscriptionCare.terms)])).rows[0].status === 'applied';
        }
      });
      expect(moved).toBe(true);
      const event = (await runtime.query("SELECT id FROM public.subscription_events WHERE subscription_id=$1 AND payload->>'actorId'=$2 AND event_type='subscription.customer_self_service.change_shipping_address'", [f.subscriptionId, actor])).rows;
      expect(event).toHaveLength(1);
      const noticeKey = 'subscription-notice:event:' + event[0].id;
      if (actor !== operator) {
        expect(resultAfterBind.requeued).toBe(1);
        expect(await capture.read(noticeKey)).toBeNull();
        expect(await receipts.readReceipt(noticeKey)).toBeNull();
        expect((await runtime.query('SELECT reason FROM public.subscription_notice_refusals WHERE source_id=$1', [event[0].id])).rows).toEqual([]);
      }
      await run();
      await verify(noticeKey, 'next parcel');
      expect(await capture.read(noticeKey)).toMatchObject({
        body: expect.not.stringMatching(/Next cycle|subscription status:/),
      });
      expect(await port.read('shipment', shipment)).toEqual(before);
    }
    expect((await runtime.query('SELECT status FROM public.outbox_events WHERE aggregate_id=$1', [wait.id])).rows)
      .toEqual([{ status: 'processed' }, { status: 'processed' }]);

    const aligned = (await admin.query(`INSERT INTO public.subscription_delivery_alignment_cases
      (subscription_id,predecessor_cycle_id,predecessor_order_id,shipment_id,captured_mode,state,evidence_kind,
       observed_next_cycle_at,aligned_next_cycle_at,aligned_at)
      SELECT s.id,o.subscription_cycle_id,o.id,$2,'auto_align','aligned','overdue_renewal',
        s.next_cycle_at,s.next_cycle_at,now()
      FROM public.subscriptions s JOIN public.commerce_orders o ON o.id=$3 WHERE s.id=$1 RETURNING id`,
    [f.subscriptionId,shipment,order.id])).rows[0];
    const alignedKey = 'subscription-notice:event:' + aligned.id;
    await admin.query("UPDATE public.fulfillment_shipments SET status='delivered',delivered_at=now() WHERE id=$1", [shipment]);
    await run();
    expect(await capture.read(alignedKey)).toBeNull();
    await admin.query("UPDATE public.subscription_delivery_alignment_cases SET observed_next_cycle_at=aligned_next_cycle_at-interval '1 day' WHERE id=$1", [aligned.id]);
    await run(undefined, false);
    expect(await capture.read(alignedKey)).toBeNull();
    const successor = randomUUID();
    const split = randomUUID();
    await admin.query(`INSERT INTO public.fulfillment_shipments(id,order_id,port_key,provider_type,create_idempotency_key,status,
      sequence_no,replaces_shipment_id,replacement_reason)
      SELECT parcel.id,f.order_id,f.port_key,f.provider_type,parcel.id::text,'handed_over',parcel.seq,f.id,'lost'
      FROM public.fulfillment_shipments f CROSS JOIN (VALUES ($2::uuid,1),($3::uuid,2)) parcel(id,seq)
      WHERE f.id=$1`, [shipment,successor,split]);
    const peer = (await admin.query(`INSERT INTO public.subscription_delivery_alignment_cases
      (subscription_id,predecessor_cycle_id,predecessor_order_id,shipment_id,captured_mode,state,evidence_kind,
       observed_next_cycle_at,aligned_next_cycle_at,aligned_at)
      SELECT subscription_id,predecessor_cycle_id,predecessor_order_id,$2,captured_mode,state,evidence_kind,
        observed_next_cycle_at,aligned_next_cycle_at,aligned_at + interval '1 millisecond'
      FROM public.subscription_delivery_alignment_cases WHERE id=$1 RETURNING id`, [aligned.id, split])).rows[0];
    const peerKey = 'subscription-notice:event:' + peer.id;
    await run();
    expect(await capture.read(alignedKey)).toBeNull();
    await admin.query("UPDATE public.fulfillment_shipments SET status='delivered',delivered_at=now() WHERE id=$1", [successor]);
    await run();
    expect(await capture.read(alignedKey)).toBeNull();
    await admin.query("UPDATE public.fulfillment_shipments SET status='delivered',delivered_at=now() WHERE id=$1", [split]);
    await run();
    await verify(alignedKey, 'Schedule after delivery');
    await verify(alignedKey, 'Next cycle');
    expect(await capture.read(peerKey)).toBeNull();

    // A later replacement can align a new target. A concurrent edit after rendering
    // must retire that notice without sending the stale date, even on replay.
    const advance = () => admin.query("UPDATE public.subscriptions SET next_cycle_at=next_cycle_at+interval '1 day' WHERE id=$1", [f.subscriptionId]);
    await advance();
    const displaced = (await admin.query(`INSERT INTO public.subscription_delivery_alignment_cases
      (subscription_id,predecessor_cycle_id,predecessor_order_id,shipment_id,captured_mode,state,evidence_kind,
       observed_next_cycle_at,aligned_next_cycle_at,aligned_at)
      SELECT subscription_id,predecessor_cycle_id,predecessor_order_id,$2,captured_mode,state,evidence_kind,
        aligned_next_cycle_at,aligned_next_cycle_at+interval '1 day',now()
      FROM public.subscription_delivery_alignment_cases WHERE id=$1 RETURNING id`, [aligned.id, successor])).rows[0];
    await run(async kind => { if (kind === 'subscription.delivery_rescheduled') await advance(); });
    await run();
    expect(await capture.read('subscription-notice:event:' + displaced.id)).toBeNull();
    expect((await runtime.query(`SELECT payload->>'reason' AS reason FROM public.outbox_events
      WHERE aggregate_id=$1 AND event_type='subscription.notice.suppressed' AND payload->>'sourceId'=$2`,
    [f.subscriptionId, displaced.id])).rows).toEqual([{ reason: 'change_superseded' }]);
  } finally { await receipts.close(); await rm(dir, { recursive: true, force: true }); }
}, 30000);

it.each(['normal', 'disabled before bind', 'disabled during bind', 'payment changed', 'unavailable evidence'])(
  'delivers only the critical case reference to the configured operator once (%s)', async stage => {
  await retire();
  const id = randomUUID(), email = id + '@example.invalid';
  await admin.query("INSERT INTO public.notification_recipients(id,email,notification_type) VALUES($1,$2,'commerce_payment_critical')", [id, email]);
  const receipts = createPostgresTransactionalDeliveryStore({ connectionString: runtimeUrl });
  await mkdir('.context/scratch', { recursive: true });
  const dir = await mkdtemp(resolve('.context/scratch/notice-care-'));
  const capture = createPrivateCapture(dir);
  const preview = createInMemoryEmailTransport();
  try {
    const f = await active();
    const caseId = randomUUID();
    await admin.query('INSERT INTO public.subscription_dunning_cases(id,subscription_id,client_id,idempotency_key) VALUES($1,$2,$3,$4)',
      [caseId, f.subscriptionId, f.clientId, 'case:' + caseId]);
    await runtime.query("SELECT public.dunning_lifecycle_queue_notice($1::uuid,'payment_failed','subscription-payment-failed-1',1,NULL)", [caseId]);
    const transport = createStoreEmailDelivery({ receipts, env: { OPENLUP_EMAIL_MODE: 'test',
      OPENLUP_EMAIL_TEST_RECIPIENT: email, OPENLUP_EMAIL_FROM: 'store@example.test', OPENLUP_EMAIL_API_KEY: 'synthetic' },
      createTransport: policy => createOwnedTestEmailTransport(policy, { providerKind: 'synthetic', sendTest: preview.send }) });
    const send = vi.spyOn(transport, 'send');
    const input = { config: configurations.supplements!, publicOrigin: 'http://localhost:4319', capture, receipts, email: transport };
    const host = createLifecycleNoticeHost({ ...input, withTransaction: transaction });
    // Lose the native acceptance write only. The email store keeps the actual receipt.
    const extra = createCareCapture({ ...input, receipts: stage === 'normal' ? receipts
      : { ...receipts, async recordAccepted() { throw new Error('write_lost'); } } });
    const disable = () => admin.query("INSERT INTO public.communication_delivery_controls(control_key,enabled) VALUES('subscription-payment-failed-operator',false)");
    let retry = false;
    const worker = api.createPostgresLifecycleMessages({ reconcileChanges: true, hasPriorAttempt: host.hasPriorAttempt,
      async bindOperator(notice, recipient) {
        const bound = await extra.bindOperator(notice, recipient);
        if (retry && stage === 'payment changed') await admin.query('UPDATE public.subscription_dunning_cases SET retry_attempt=2 WHERE id=$1', [caseId]);
        else if (retry) await disable();
        return bound;
      },
      async bind() { throw new Error('unselected_notice'); }, delivery: extra.delivery,
      async withSession(work) { const db = await runtime.connect(); try { return await work(db); } finally { db.release(); } },
    });
    await worker.run(100);
    retry = true;
    if (stage !== 'normal') {
      const row = async () => (await runtime.query(`SELECT id,status,error,claim_token,attempt_count,lease_expires_at>now() AS leased
        FROM public.subscription_dunning_notifications WHERE case_id=$1 AND recipient_kind='operator'`, [caseId])).rows[0];
      const first = await row();
      expect(first).toMatchObject({ status: 'sending', leased: true, attempt_count: 1 });
      const key = 'subscription-notice:dunning:' + first.id;
      const evidence = await transport.read(key);
      expect(evidence?.state).toBe('accepted');
      expect(await receipts.readReceipt(key)).toBeNull();
      const expire = () => admin.query("UPDATE public.subscription_dunning_notifications SET lease_expires_at=now()-interval '1 second' WHERE id=$1", [first.id]);
      if (stage === 'disabled before bind' || stage === 'unavailable evidence') await disable();
      if (stage === 'unavailable evidence') {
        await expire();
        vi.spyOn(transport, 'read').mockResolvedValueOnce({ state: 'unavailable' });
        await worker.run(100);
        const pending = await row();
        expect(pending).toMatchObject({ status: 'sending', leased: true, attempt_count: 2, claim_token: expect.any(String) });
        expect(pending.claim_token).not.toBe(first.claim_token);
      }
      await expire();
      const stopped = await worker.run(100);
      expect(await row()).toMatchObject({ status: 'failed', error: 'notice_reconciliation_required_manual_review', claim_token: null, leased: null });
      const replay = await worker.run(100);
      expect(stopped.failed).toBe(replay.failed + 1);
      expect(send).toHaveBeenCalledTimes(1);
      expect(preview.sent).toHaveLength(1);
      expect(await transport.read(key)).toEqual(evidence);
      expect(await receipts.readReceipt(key)).toBeNull();
      return;
    }
    await worker.run(100);
    expect(preview.sent).toHaveLength(1);
    expect(preview.sent[0]!.to).toBe(email);
    expect(preview.sent[0]!.text).toContain(caseId);
    expect(preview.sent[0]!.text).not.toContain(f.clientId);
    expect((await runtime.query("SELECT status,delivery_ref FROM public.subscription_dunning_notifications WHERE case_id=$1 AND recipient_kind='operator'", [caseId])).rows)
      .toEqual([{ status: 'sent', delivery_ref: expect.stringMatching(/^email:/) }]);
    await admin.query('UPDATE public.subscription_dunning_cases SET retry_attempt=2 WHERE id=$1', [caseId]);
    await runtime.query("SELECT public.subscription_dunning_queue_operator_notices($1,'payment_failed',2)", [caseId]);
    await worker.run(100);
    expect(preview.sent).toHaveLength(1);
    expect((await runtime.query(`SELECT status FROM public.subscription_dunning_notifications
      WHERE case_id=$1 AND recipient_kind='operator' AND retry_attempt=2`, [caseId])).rows).toEqual([{ status: 'skipped' }]);
  } finally {
    await admin.query("DELETE FROM public.communication_delivery_controls WHERE control_key='subscription-payment-failed-operator'");
    await admin.query('UPDATE public.notification_recipients SET active=false WHERE id=$1', [id]);
    await receipts.close(); await rm(dir, { recursive: true, force: true });
  }
}, 30000);

it.each([
  ['refused', 'event', 'before bind', 3],
  ['unknown', 'event', 'before bind', 1],
  ['unknown', 'reminder', 'before bind', 5],
  ['unknown', 'reminder', 'after bind', 11],
  ['unknown', 'reminder', 'after contact', 9],
  ['unknown', 'event', 'disabled', 7],
] as const)('retires a changed recipient after email outcome %s for %s (%s) without blocking the next confirmation', async (outcome, source, stage, index) => {
  await retire();
  const { subscriptionId, clientId } = await active();
  const original = (await runtime.query('SELECT email FROM public.clients WHERE id=$1', [clientId])).rows[0].email;
  const updated = randomUUID() + '@example.invalid';
  // Sort these two notices ahead of unrelated work from the shared installation.
  const id = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
  const first = id(index), second = id(index + 1);
  await admin.query(`INSERT INTO public.subscription_events(id,subscription_id,event_type,idempotency_key,payload)
    SELECT id,$1,'subscription.customer_self_service.change_shipping_address',id::text,'{"outcome":"applied"}'
    FROM unnest($2::uuid[]) AS id`, [subscriptionId, source === 'reminder' ? [second] : [first, second]]);
  const key = 'subscription-notice:' + source + ':' + first, next = 'subscription-notice:event:' + second;
  const receipts = createPostgresTransactionalDeliveryStore({ connectionString: runtimeUrl });
  const dir = await mkdtemp(resolve('.context/scratch/notice-care-'));
  const capture = createPrivateCapture(dir);
  const preview = createInMemoryEmailTransport();
  const errors: unknown[] = [];
  const move = () => admin.query('UPDATE public.clients SET email=$2 WHERE id=$1', [clientId, updated]);
  const controls = ['subscription-renewal-at-risk', ...(stage === 'disabled' ? ['subscription-address-changed'] : [])];
  const enable = () => admin.query('DELETE FROM public.communication_delivery_controls WHERE control_key=ANY($1::text[])', [controls]);
  const run = async (allowed: string, unavailable = false) => {
    const email = createStoreEmailDelivery({ receipts, env: { OPENLUP_EMAIL_MODE: 'test',
      OPENLUP_EMAIL_TEST_RECIPIENT: allowed, OPENLUP_EMAIL_FROM: 'store@example.test', OPENLUP_EMAIL_API_KEY: 'synthetic' },
      createTransport: policy => createOwnedTestEmailTransport(policy, { providerKind: 'synthetic', async sendTest(message) {
        const response = await preview.send(message);
        if (message.to === updated) return response;
        if (outcome === 'unknown') throw new Error('lost_ack');
        return { outcome: { ...response.outcome, ok: false, httpStatus: 422, resendId: null }, providerResponse: {} };
      } }) });
    if (unavailable) email.read = async () => ({ state: 'unavailable' });
    const host = createLifecycleNoticeHost({ config: configurations.supplements!, publicOrigin: 'http://localhost:4319',
      withTransaction: transaction, capture, email,
      // Model a crash after the email claim but before recording the native failure.
      receipts: outcome === 'unknown' ? { ...receipts, async recordFailed() { throw new Error('write_lost'); } } : receipts });
    let bound = false;
    return api.createPostgresLifecycleMessages({ ...host, reconcileChanges: true, requireUpcomingCharge: true,
      onError(context, error) { if (context.id === first) errors.push(error); },
      async bind(notice, target) {
        const command = await host.bind(notice, target);
        bound = allowed === updated && notice.id === first;
        if (bound && stage === 'after bind') await move();
        return command;
      },
      async withSession(work) {
        const db = await runtime.connect();
        try {
          return await work({ async query(sql, params) {
            const result = await db.query(sql, params);
            // Change the mailbox after the worker reads contact, before the final projection.
            if (bound && stage === 'after contact' && sql.includes('WHERE public.communications_notification_control_enabled')) {
              await move();
            }
            return result;
          } });
        } finally { db.release(); }
      },
    }).run(1);
  };
  try {
    // The warning uses a separate lock and outbox, but shares the same frozen recipient.
    await admin.query("UPDATE public.subscriptions SET next_cycle_at=now()+interval '3 days' WHERE id=$1", [subscriptionId]);
    await admin.query("UPDATE public.subscription_method_states SET health_state='method_missing' WHERE subscription_id=$1", [subscriptionId]);
    if (source === 'reminder') await admin.query(`INSERT INTO public.subscription_reminder_ledger(id,subscription_id,reminder_kind,reminder_day,renewal_at)
      SELECT $2::uuid,id,'renewal_due_soon',(next_cycle_at AT TIME ZONE 'UTC')::date,next_cycle_at
      FROM public.subscriptions WHERE id=$1`, [subscriptionId, first]);
    await run(original);
    const warning = (await runtime.query(`SELECT id FROM public.outbox_events WHERE aggregate_id=$1
      AND event_type='subscription.notice.at_risk' AND status='pending'`, [subscriptionId])).rows[0];
    const warningKey = 'subscription-notice:event:' + warning.id;
    const frozen = await capture.read(key), outer = await receipts.readReceipt(key);
    expect(frozen).toMatchObject({ recipient: original });
    expect(outer).toEqual(outcome === 'unknown' ? null : expect.objectContaining({ state: 'failed', attemptCount: 1 }));
    const providerKey = 'store-email:' + createHash('sha256').update(key).digest('hex');
    const provider = await receipts.readReceipt(providerKey);
    expect(provider).toMatchObject({ state: 'failed', errorCode: 'email_delivery_' + outcome });
    if (stage === 'before bind' || stage === 'disabled') await move();
    if (stage !== 'before bind') await admin.query(`INSERT INTO public.communication_delivery_controls(control_key,enabled)
      SELECT key,false FROM unnest($1::text[]) AS key`, [controls]);
    await run(updated, true);
    expect((await runtime.query('SELECT reason FROM public.subscription_notice_refusals WHERE source_id=$1', [first])).rows).toEqual([]);
    expect(await receipts.readReceipt(next)).toBeNull();
    errors.length = 0;
    const stopped = await run(updated);
    expect(stopped.failed).toBeGreaterThanOrEqual(2);
    expect(errors).toEqual([expect.objectContaining({ message: 'subscription_notice_reconciliation_required' })]);
    if (stage !== 'before bind') await enable();
    await run(updated);
    expect(await receipts.readReceipt(next)).toMatchObject({ state: 'accepted', attemptCount: 1 });
    expect(preview.sent.map(message => message.to)).toEqual([original, original, updated]);
    expect((await runtime.query('SELECT status FROM public.outbox_events WHERE id=$1', [warning.id])).rows)
      .toEqual([{ status: 'processed' }]);
    expect(await receipts.readReceipt(warningKey)).toEqual(outcome === 'unknown' ? null : expect.objectContaining({ state: 'failed', attemptCount: 1 }));
    expect(await receipts.readReceipt(providerKey)).toEqual(provider);
    expect(await receipts.readReceipt(key)).toEqual(outer);
    expect(await capture.read(key)).toEqual(frozen);
    if (stage === 'disabled') {
      expect((await runtime.query('SELECT reason FROM public.subscription_notice_refusals WHERE source_id=$1', [first])).rows)
        .toEqual([{ reason: 'notice_policy_refused' }]);
    } else expect((await runtime.query(`SELECT payload->>'reason' AS reason FROM public.outbox_events
      WHERE aggregate_id=$1 AND event_type='subscription.notice.suppressed' AND payload->>'sourceId'=$2`,
    [subscriptionId, first])).rows).toEqual([{ reason: stage === 'before bind' ? 'notice_capture_obsolete' : 'renewal_capture_obsolete' }]);
  } finally {
    if (stage !== 'before bind') await enable();
    await receipts.close(); await rm(dir, { recursive: true, force: true });
  }
}, 30000);

it.each(['accepted', 'refused', 'unknown'])('counts only durable email acceptance when a warning moves to another UTC day after %s', async outcome => {
  await retire();
  const { subscriptionId, clientId } = await active();
  const recipient = (await runtime.query('SELECT email FROM public.clients WHERE id=$1', [clientId])).rows[0].email;
  const receipts = createPostgresTransactionalDeliveryStore({ connectionString: runtimeUrl });
  const dir = await mkdtemp(resolve('.context/scratch/notice-care-'));
  const capture = createPrivateCapture(dir);
  const preview = createInMemoryEmailTransport();
  const email = createStoreEmailDelivery({ receipts, env: { OPENLUP_EMAIL_MODE: 'test',
    OPENLUP_EMAIL_TEST_RECIPIENT: recipient, OPENLUP_EMAIL_FROM: 'store@example.test', OPENLUP_EMAIL_API_KEY: 'synthetic' },
    createTransport: policy => createOwnedTestEmailTransport(policy, { providerKind: 'synthetic', async sendTest(message) {
      const response = await preview.send(message);
      if (preview.sent.length === 1 && outcome === 'unknown') throw new Error('lost_ack');
      if (preview.sent.length === 1 && outcome === 'refused') {
        return { outcome: { ...response.outcome, ok: false, httpStatus: 422, resendId: null }, providerResponse: {} };
      }
      return response;
    } }) });
  const send = vi.spyOn(email, 'send');
  const run = async (loseWrite = false) => {
    const host = createLifecycleNoticeHost({ config: configurations.supplements!, publicOrigin: 'http://localhost:4319',
      withTransaction: transaction, capture, email,
      receipts: loseWrite ? { ...receipts, async recordAccepted() { throw new Error('write_lost'); } } : receipts });
    return api.createPostgresLifecycleMessages({ ...host, reconcileChanges: true, notices: { atRiskMaxDaysPerCause: 1 },
      async bind(notice, target) {
        if (notice.subscriptionId !== subscriptionId || notice.kind !== 'subscription.renewal_at_risk') throw new Error('unselected_notice');
        return host.bind(notice, target);
      },
      async withSession(work) { const db = await runtime.connect(); try { return await work(db); } finally { db.release(); } },
    }).run(1);
  };
  const warnings = async () => (await runtime.query(`SELECT id,status FROM public.outbox_events WHERE aggregate_id=$1
    AND event_type='subscription.notice.at_risk' ORDER BY created_at`, [subscriptionId])).rows;
  try {
    await admin.query("UPDATE public.subscriptions SET next_cycle_at=now()+interval '3 days' WHERE id=$1", [subscriptionId]);
    await admin.query("UPDATE public.subscription_method_states SET health_state='method_missing' WHERE subscription_id=$1", [subscriptionId]);
    await run(true);
    const [first] = await warnings();
    expect(first.status).toBe('pending');
    const key = 'subscription-notice:event:' + first.id;
    const evidence = await email.read(key);
    expect(evidence?.state).toBe(outcome);
    const prior = await receipts.readReceipt(key);
    expect(prior).toEqual(outcome === 'accepted' ? null : expect.objectContaining({ state: 'failed' }));
    await admin.query("UPDATE public.subscriptions SET next_cycle_at=next_cycle_at+interval '24 hours' WHERE id=$1", [subscriptionId]);
    if (outcome === 'accepted') {
      vi.spyOn(email, 'read').mockResolvedValueOnce({ state: 'unavailable' });
      await run();
      expect(await warnings()).toEqual([first]);
      expect(await receipts.readReceipt(key)).toBeNull();
    }
    await run(); await run();
    expect(send).toHaveBeenCalledTimes(outcome === 'accepted' ? 1 : 2);
    expect(preview.sent).toHaveLength(outcome === 'accepted' ? 1 : 2);
    expect(await email.read(key)).toEqual(evidence);
    if (outcome === 'accepted') {
      expect(await warnings()).toEqual([{ id: first.id, status: 'processed' }]);
      expect(await receipts.readReceipt(key)).toMatchObject({ ...evidence, attemptCount: 1 });
    } else {
      expect(await receipts.readReceipt(key)).toEqual(prior);
      expect(await warnings()).toEqual([first, { id: expect.any(String), status: 'processed' }]);
    }
  } finally { await receipts.close(); await rm(dir, { recursive: true, force: true }); }
}, 30000);
