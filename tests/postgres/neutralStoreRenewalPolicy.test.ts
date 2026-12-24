import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import type { SubscriptionCommand } from '@openlup/platform/subscriptions/contracts';
import type { RenewalPolicy } from '../../examples/neutral-store/owned/renewal-policy.ts';
import { configurations } from '../../examples/neutral-store/owned/store.config.ts';
import { demoIdentifier } from '../../examples/neutral-store/host/editor-catalogue.ts';
import { editorQuotePorts } from '../../examples/neutral-store/host/editor-ports.ts';
import { createRenewalJob } from '../../examples/neutral-store/host/renewal-job.ts';
import { composeRenewalSandbox } from '../../examples/neutral-store/host/renewal-sandbox.ts';
import { active, admin, api, executor, facts, inventory, now, retire, runtime, stock, transaction } from './subscriptionPublicRenewalFixture.js';

const cadence = { revision: 'owned-policy-proof', backoffHours: [24, 72, 168] as [number, number, number] }; // Each offset is after the previous failure.
type Subject = Awaited<ReturnType<typeof active>>;
type Pause = Extract<SubscriptionCommand, { action: 'pause' }>;

function requestedPause(subject: Subject, clock: string, pausePreset = 'indefinite'): Omit<Pause, 'idempotencyKey'> {
  return { actor: { kind: 'customer', actorId: subject.clientId, clientId: subject.clientId },
    subscriptionId: subject.subscriptionId, now: clock, action: 'pause', pausePreset,
    reason: 'exhausted_retries', survey: null, saveOffer: null };
}

function scheduled(clock: () => string, afterRun?: RenewalPolicy) {
  const config = structuredClone(configurations.supplements!.renewal);
  config.enabled = true; config.retryBackoffHours = [...cadence.backoffHours]; config.sandbox.retry = 'declined';
  const codec = api.createNativeRenewalCodec();
  const sandbox = composeRenewalSandbox({ executor, withTransaction: transaction, codec, config,
    now: clock, failureTemplate: 'failed', recoveredTemplate: 'recovered', recoveryPath: '/recover' });
  return createRenewalJob({ config, ...(afterRun ? { afterRun } : {}), beforeRun: sandbox.refresh,
    async withSession(work) {
      const db = await runtime.connect(); try { return await work(db); } finally { db.release(); }
    },
    native: { executor, withTransaction: transaction, codec, settlement: db => api.createPostgresRenewalSettlementPort(db, codec),
      inventory: inventory.createPostgresRenewalReservationPort(executor), paymentRails: sandbox.paymentRails,
      // This fixture simulates a confirmed temporary refusal on every retry.
      policy: { ...sandbox.policy, classifyFailure: reason => reason === 'sandbox_refused'
        ? 'soft_retryable' : sandbox.policy.classifyFailure(reason) }, retry: sandbox.retry, failureTemplate: 'failed', recoveryPath: '/recover', workerId: 'owned-policy-proof',
      now: clock, catalogue: { version: 'complete-test-catalogue', migration: 'native-test-catalogue' },
      readiness: async () => ({ state: 'ready', candidate: { artifact: 'fixture', configuration: 'supplements',
        environment: 'disposable', database: 'fixture', schema: 'complete' }, loadedPackages: [], issues: [] }) },
  });
}

// Example application policy, deliberately confined to a trusted fixture subject.
// A real adopter owns candidate selection and authorization before these commands.
function pauseAfterExhaustion(subject: Subject, clock: () => string, preset = 'indefinite') {
  let command: Pause | undefined;
  const policy: RenewalPolicy = async input => {
    const candidate = (await input.db.query('SELECT renewal_operation_id FROM public.subscription_retry_obligations WHERE subscription_id=$1', [subject.subscriptionId])).rows[0];
    if (!candidate) return;
    const operationId = String(candidate.renewal_operation_id), key = `exhaustion-pause:${operationId}`;
    await input.withTransaction(async db => {
      const requested: Pause = { ...requestedPause(subject, clock(), preset), idempotencyKey: key };
      const receipt = await api.pausePostgresSubscriptionAfterExhaustion({ withTransaction: work => work(db) }, {
        command: requested, operationId, schedule: cadence,
      });
      if (receipt.outcome === 'not_exhausted') return;
      command = requested;
      if (receipt.outcome === 'refused') throw new Error('pause_policy_command_refused');
      if (receipt.outcome === 'applied') {
        await db.query(`INSERT INTO public.subscription_events(subscription_id,event_type,idempotency_key,payload)
          VALUES($1,'fixture.exhaustion_policy',$2,'{}')`, [subject.subscriptionId, key]);
      }
    });
  };
  return { policy, command: () => command };
}

async function subject() { await retire(); await stock(1000); return active(); }
async function obligation(id: string) {
  return (await runtime.query('SELECT * FROM public.subscription_retry_obligations WHERE subscription_id=$1', [id])).rows[0];
}
async function status(id: string) { return (await runtime.query('SELECT status FROM public.subscriptions WHERE id=$1', [id])).rows[0].status; }
async function exhausted(subject: Subject) {
  let clock = now;
  const job = scheduled(() => clock);
  await job.services.run();
  for (let rung = 1; rung <= 3; rung++) {
    const row = await obligation(subject.subscriptionId); clock = row.next_retry_at.toISOString();
    expect(await job.services.run()).toMatchObject({ retries: [{ status: 'refused' }] });
  }
  expect(await obligation(subject.subscriptionId)).toMatchObject({ retry_attempt: 4, next_retry_at: null });
  return clock;
}

it('composes 1/3/7 day retries and pauses only after exhaustion, with one effect for a repeated command key', async () => {
  const s = await subject(); let clock = now;
  const custom = pauseAfterExhaustion(s, () => clock), job = scheduled(() => clock, custom.policy);
  expect(await job.services.run()).toMatchObject({ renewals: [{ status: 'refused' }] });
  for (const days of [1, 3, 7]) {
    expect(await status(s.subscriptionId)).toBe('active');
    expect((await runtime.query('SELECT id FROM public.subscription_pause_windows WHERE subscription_id=$1', [s.subscriptionId])).rows).toEqual([]);
    const row = await obligation(s.subscriptionId), next = row.next_retry_at.toISOString();
    expect(Date.parse(next) - Date.parse(clock)).toBe(days * 86_400_000); clock = next;
    await job.services.run();
  }
  expect(await status(s.subscriptionId)).toBe('paused');
  const command = custom.command()!; expect(command).toBeDefined();
  const before = (await runtime.query('SELECT * FROM public.subscription_pause_windows WHERE subscription_id=$1', [s.subscriptionId])).rows;
  expect(before).toHaveLength(1);
  const operationId = String((await obligation(s.subscriptionId)).renewal_operation_id);
  const replay = (candidateId: string) => api.pausePostgresSubscriptionAfterExhaustion({ withTransaction: transaction }, {
    command, operationId: candidateId, schedule: cadence,
  });
  expect(await replay(operationId.toUpperCase())).toMatchObject({ outcome: 'replayed' });
  expect(await replay(operationId)).toMatchObject({ outcome: 'replayed' });
  expect(await replay('00000000-0000-4000-8000-000000000001')).toEqual({ outcome: 'not_exhausted' });
  expect((await runtime.query('SELECT * FROM public.subscription_pause_windows WHERE subscription_id=$1', [s.subscriptionId])).rows).toEqual(before);
  expect((await runtime.query('SELECT id FROM public.subscription_command_receipts WHERE idempotency_key=$1', [command.idempotencyKey])).rows).toHaveLength(1);
  expect((await runtime.query("SELECT id FROM public.subscription_events WHERE subscription_id=$1 AND event_type='fixture.exhaustion_policy'", [s.subscriptionId])).rows).toHaveLength(1);
  expect((await runtime.query('SELECT status FROM public.platform_job_runs WHERE job_name=$1 ORDER BY started_at DESC LIMIT 1', ['subscription-renewal:demo:supplements'])).rows[0].status).toBe('success');
});

it('waits for concurrent native recovery and rechecks instead of pausing the repaired subscription', async () => {
  const s = await subject(), clock = await exhausted(s), row = await obligation(s.subscriptionId);
  const recovery = await runtime.connect(); let pending: Promise<unknown> | undefined;
  let policyPid = 0;
  try {
    await recovery.query('BEGIN');
    await recovery.query('SELECT id FROM public.subscriptions WHERE id=$1 FOR UPDATE', [s.subscriptionId]);
    const custom = pauseAfterExhaustion(s, () => clock);
    pending = scheduled(() => clock, async input => {
      policyPid = Number((await input.db.query('SELECT pg_backend_pid() AS pid')).rows[0].pid);
      await custom.policy(input);
    }).services.run();
    await vi.waitFor(async () => {
      expect(policyPid).toBeGreaterThan(0);
      expect((await admin.query('SELECT wait_event_type FROM pg_stat_activity WHERE pid=$1', [policyPid])).rows[0]?.wait_event_type).toBe('Lock');
    });
    const at = new Date().toISOString(), raw = randomBytes(32).toString('base64url');
    await recovery.query('SELECT public.dunning_lifecycle_issue_recovery_token($1::uuid,$2,$3::timestamptz)',
      [row.case_id, createHash('sha256').update(raw).digest('hex'), new Date(Date.parse(at) + 3600_000).toISOString()]);
    const token = (await recovery.query('SELECT id FROM public.commerce_checkout_recovery_tokens WHERE token_hash=$1', [createHash('sha256').update(raw).digest('hex')])).rows[0];
    const store = api.createPostgresRetryStore(recovery, cadence);
    const authorization = await store.authorizeRecovery(row.renewal_operation_id, token.id, facts.methodRef, facts.methodEvidenceRef, at);
    await store.scheduleRecovery(row.renewal_operation_id, `repair:${row.renewal_operation_id}`, String(authorization.id), at);
    const config = structuredClone(configurations.supplements!.renewal); config.retryBackoffHours = [...cadence.backoffHours];
    const codec = api.createNativeRenewalCodec(), withTransaction: typeof transaction = work => work(recovery);
    const sandbox = composeRenewalSandbox({ executor: recovery, withTransaction, codec, config,
      now: () => at, failureTemplate: 'failed', recoveredTemplate: 'recovered', recoveryPath: '/recover' });
    await sandbox.refresh();
    const driver = api.createNativeRetryDriver({ executor: recovery, withTransaction, decode: codec.decode, ...sandbox.retry,
      validateInput: sandbox.policy.validateInput, classifyFailure: sandbox.policy.classifyFailure, failureTemplate: 'failed', recoveryPath: '/recover' });
    expect(await driver.run(at, 10)).toEqual([{ operationId: row.renewal_operation_id, status: 'succeeded' }]);
    await recovery.query('COMMIT');
    await pending;
    expect(custom.command()).toBeUndefined();
    expect(await status(s.subscriptionId)).toBe('active');
    expect(await obligation(s.subscriptionId)).toMatchObject({ state: 'recovered' });
    expect((await runtime.query('SELECT id FROM public.subscription_pause_windows WHERE subscription_id=$1', [s.subscriptionId])).rows).toEqual([]);
  } finally { await recovery.query('ROLLBACK'); recovery.release(); await pending; }
});

it.each(['standalone case recovery', 'OMS cancellation'] as const)('leaves the subscription active during and after %s', async writer => {
  const s = await subject(), clock = await exhausted(s), row = await obligation(s.subscriptionId);
  const connection = await runtime.connect();
  const attempt = () => api.pausePostgresSubscriptionAfterExhaustion({
    withTransaction: work => transaction(async db => {
      await db.query("SET LOCAL lock_timeout='500ms'");
      return work(db);
    }),
  }, { command: requestedPause(s, clock), operationId: row.renewal_operation_id, schedule: cadence });
  try {
    await connection.query('BEGIN');
    if (writer === 'standalone case recovery') {
      await connection.query('SELECT id FROM public.subscription_dunning_cases WHERE id=$1 FOR UPDATE', [row.case_id]);
      await expect(attempt()).resolves.toEqual({ outcome: 'not_exhausted' });
      const result = await connection.query('SELECT public.dunning_lifecycle_record_recovery($1,$2,$3) AS result',
        [row.case_id, clock, 'recovered']);
      expect(result.rows[0].result).toMatchObject({ caseStatus: 'recovered' });
      // Recording recovery adds a subscription reference and holds its key-share lock until commit.
      await expect(attempt()).rejects.toMatchObject({ code: '55P03' });
    } else {
      const result = await connection.query('SELECT public.oms_cancel_unpaid_order($1,$2,$3,NULL,$4,$5) AS result',
        [`test-cancel:${row.order_id}`, row.order_id, 'operator_cancel', {}, clock]);
      expect(result.rows[0].result).toMatchObject({ status: 'cancelled' });
      await expect(attempt()).resolves.toEqual({ outcome: 'not_exhausted' });
    }
    await connection.query('COMMIT');
    await expect(attempt()).resolves.toEqual({ outcome: 'not_exhausted' });
    expect(await status(s.subscriptionId)).toBe('active');
    expect((await runtime.query('SELECT id FROM public.subscription_pause_windows WHERE subscription_id=$1', [s.subscriptionId])).rows).toEqual([]);
    expect((await runtime.query('SELECT id FROM public.subscription_command_receipts WHERE idempotency_key=$1',
      [`exhaustion-pause:${row.renewal_operation_id}`])).rows).toEqual([]);
  } finally { await connection.query('ROLLBACK'); connection.release(); }
});

it('requires a current statement snapshot before writing a fresh exhaustion pause', async () => {
  const s = await subject(), clock = await exhausted(s), row = await obligation(s.subscriptionId);
  await expect(api.pausePostgresSubscriptionAfterExhaustion({
    withTransaction: work => transaction(async db => {
      await db.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
      return work(db);
    }),
  }, { command: requestedPause(s, clock), operationId: row.renewal_operation_id, schedule: cadence }))
    .rejects.toThrow('subscription_command_exhaustion_isolation_unsupported');
  expect(await status(s.subscriptionId)).toBe('active');
});

it('rolls back policy bookkeeping and command receipts when the native pause refuses', async () => {
  const s = await subject(), clock = await exhausted(s), custom = pauseAfterExhaustion(s, () => clock, 'invalid-preset');
  const before = await obligation(s.subscriptionId);
  await expect(scheduled(() => clock, custom.policy).services.run()).rejects.toThrow('pause_policy_command_refused');
  expect(await status(s.subscriptionId)).toBe('active');
  expect(await obligation(s.subscriptionId)).toEqual(before);
  expect((await runtime.query('SELECT id FROM public.subscription_command_receipts WHERE idempotency_key=$1', [custom.command()!.idempotencyKey])).rows).toEqual([]);
  expect((await runtime.query("SELECT id FROM public.subscription_events WHERE subscription_id=$1 AND event_type='fixture.exhaustion_policy'", [s.subscriptionId])).rows).toEqual([]);
  expect((await runtime.query('SELECT id FROM public.subscription_pause_windows WHERE subscription_id=$1', [s.subscriptionId])).rows).toEqual([]);
  expect((await runtime.query('SELECT status FROM public.subscription_dunning_cases WHERE id=$1', [before.case_id])).rows[0].status).toBe('open');
});

it('refuses non-native cadence and skips an unrelated or early hard-stop obligation', async () => {
  const subjectUnderTest = await subject();
  let clock = now;
  const job = scheduled(() => clock);
  await job.services.run();
  for (let rung = 1; rung <= 2; rung++) {
    clock = (await obligation(subjectUnderTest.subscriptionId)).next_retry_at.toISOString();
    await job.services.run();
  }
  const row = await obligation(subjectUnderTest.subscriptionId);
  expect(row.retry_attempt).toBe(3);
  // Model a retained hard stop on the third and still non-exhausted rung.
  await admin.query("UPDATE public.subscription_retry_obligations SET next_retry_at=NULL,failure_class='hard_do_not_retry' WHERE id=$1", [row.id]);
  const command = requestedPause(subjectUnderTest, clock);
  const operationId = row.renewal_operation_id;
  await expect(api.pausePostgresSubscriptionAfterExhaustion({ withTransaction: transaction }, {
    command, operationId,
    // @ts-expect-error Exercise runtime validation for callers outside TypeScript.
    schedule: { ...cadence, backoffHours: [24, 72] },
  })).rejects.toThrow('subscription_retry_schedule_policy_invalid');
  await expect(api.pausePostgresSubscriptionAfterExhaustion({ withTransaction: transaction }, {
    command, operationId, schedule: cadence,
  })).resolves.toEqual({ outcome: 'not_exhausted' });
  await expect(api.pausePostgresSubscriptionAfterExhaustion({ withTransaction: transaction }, {
    command, operationId: '00000000-0000-4000-8000-000000000001', schedule: cadence,
  })).resolves.toEqual({ outcome: 'not_exhausted' });
  expect(await status(subjectUnderTest.subscriptionId)).toBe('active');
  expect((await runtime.query('SELECT id FROM public.subscription_pause_windows WHERE subscription_id=$1', [subjectUnderTest.subscriptionId])).rows).toEqual([]);
});

it('runs the hook after native work under both leases and records a hook error as failed', async () => {
  const s = await subject();
  const job = scheduled(() => now, async input => {
    expect(input.result).toMatchObject({ renewals: [{ status: 'refused' }] });
    expect(await obligation(s.subscriptionId)).toMatchObject({ retry_attempt: 1 });
    expect((await input.db.query('SELECT status FROM public.platform_job_runs WHERE job_name=$1 ORDER BY started_at DESC LIMIT 1', ['subscription-renewal:demo:supplements'])).rows[0].status).toBe('running');
    expect(await scheduled(() => now).services.run()).toBeNull();
    await input.withTransaction(async db => {
      await db.query('SELECT 1'); throw new Error('synthetic_policy_failure');
    });
  });
  await expect(job.services.run()).rejects.toThrow('synthetic_policy_failure');
  const runs = (await runtime.query('SELECT status,metadata FROM public.platform_job_runs WHERE job_name=$1 ORDER BY started_at DESC LIMIT 1', ['subscription-renewal:demo:supplements'])).rows;
  expect(runs[0]).toMatchObject({ status: 'failed', metadata: { reason: 'renewal_run_unavailable', countsAvailable: false } });
  expect(await status(s.subscriptionId)).toBe('active');
  expect(await scheduled(() => now).services.run()).toEqual({ retries: [], renewals: [] });
});

it('serializes classic increases on separate agreements competing for the last protected unit', async () => {
  const config = configurations.supplements!, sku = config.offer.products[0]!.sku;
  const variantId = demoIdentifier(config, 'sku', sku), sourceKey = `starter-demo:${config.id}`;
  await admin.query(`INSERT INTO public.commerce_settings(key,value_text) VALUES('subscription_minimum_base_units','6')
    ON CONFLICT (key) DO UPDATE SET value_text=excluded.value_text`);
  await admin.query("INSERT INTO public.catalog_products(id,slug,name) VALUES($1,'starter-refill','Refill')", [variantId]);
  await admin.query(`INSERT INTO public.catalog_skus(id,product_id,sku,title,sellable_in_subscription)
    VALUES($1,$1,$2,'Refill',true)`, [variantId, sku]);
  await admin.query(`INSERT INTO public.fulfillment_stock_current(source_key,sku,total_quantity,for_sale_quantity,
    reserved_unavailable_quantity,inventory_class,last_synced_at,stale_after,sync_run_id,idempotency_key,operation_fingerprint)
    VALUES($1,$2,13,13,0,'sellable',now(),now()+interval '1 day','starter','starter','starter')`, [sourceKey, sku]);
  const clock = () => new Date().toISOString();
  const money = (amountMinor: number) => ({ amountMinor, currency: 'XXX' });
  const prepare = async () => {
    const actor = { actorId: randomUUID(), clientId: randomUUID() }, subscriptionId = randomUUID();
    await admin.query("INSERT INTO public.clients(id,email,lifecycle_stage) VALUES($1,$2,'customer')",
      [actor.clientId, `${actor.clientId}@example.invalid`]);
    await admin.query(`INSERT INTO public.subscriptions(id,client_id,cadence_days,next_cycle_at,currency_code,price_list_id)
      SELECT $1,$2,28,now()+interval '7 days','XXX',id FROM public.price_lists WHERE name='Sandbox prices'`, [subscriptionId, actor.clientId]);
    await admin.query(`INSERT INTO public.subscription_renewal_terms(subscription_id,currency_code,stock_source_key,
      settlement_channel_key,unattended_charge_authorized_at,authorization_ref)
      VALUES($1,'XXX',$2,'sandbox',now(),'sandbox-authorization')`, [subscriptionId, sourceKey]);
    await admin.query("INSERT INTO public.subscription_method_states(subscription_id,health_state) VALUES($1,'healthy')", [subscriptionId]);
    await admin.query(`INSERT INTO public.subscription_lines(subscription_id,variant_id,quantity,sort_order,is_addon,unit_price_minor,currency_code)
      VALUES($1,$2,6,0,false,100,'XXX')`, [subscriptionId, variantId]);
    await admin.query(`INSERT INTO public.subscription_renewal_term_lines(subscription_id,line_ordinal,sku,quantity,unit_amount_minor)
      VALUES($1,1,$2,6,100)`, [subscriptionId, sku]);
    const editor = (db: Parameters<typeof editorQuotePorts>[0]) => api.createPostgresPackageEditor({
      ...editorQuotePorts(db, config), withTransaction: work => work(db), now: clock,
      limits: { maximumPlanDays: 56, maximumBaseLines: 6, maximumAddonLines: 12, maximumQuantity: 99 },
      quoteCatalogReadPort: { listQuoteCatalogItems: async () => [{ variantId, skuCode: sku, sellability: { subscription: true } }] },
      compositionRulesPort: { validateComposition: async () => ({ ok: true }), resizeComposition: async () => null },
      quotePort: { async createServerAuthoritativeQuote(input) {
        const quantity = input.lines[0]!.quantity, total = money(100 * quantity);
        return { quote: { totalGross: total, subtotalGross: total, discountTotalGross: money(0),
          lines: [{ sku, quantity, unitPriceGross: money(100), lineSubtotalGross: total }] } };
      } },
    });
    const request = { subscriptionId, planDays: 28, base: [{ variantId, qty: 7 }], addons: [] };
    const preview = await transaction(db => editor(db).preview(actor, request));
    expect(preview.preview.canApply).toBe(true);
    return (db: Parameters<typeof editorQuotePorts>[0]) => editor(db).apply(actor, subscriptionId, { ...request, acceptedQuoteHash: preview.quoteHash });
  };
  const first = await prepare(), second = await prepare();
  const winner = await runtime.connect();
  let pending: Promise<unknown> | undefined;
  try {
    await winner.query('BEGIN');
    expect(await first(winner)).toMatchObject({ status: 'applied' });
    let waiter = 0;
    pending = transaction(async db => {
      waiter = Number((await db.query('SELECT pg_backend_pid() AS pid')).rows[0].pid);
      return second(db);
    }).catch(error => error);
    await vi.waitFor(async () => {
      expect(waiter).toBeGreaterThan(0);
      expect((await winner.query('SELECT pg_backend_pid()=ANY(pg_blocking_pids($1)) AS blocked', [waiter])).rows[0].blocked).toBe(true);
    });
    await winner.query('COMMIT');
    expect(await pending).toMatchObject({ message: 'subscription_edit_inventory_unavailable' });
    expect(await transaction(first)).toMatchObject({ status: 'replayed' });
    expect((await runtime.query('SELECT quantity FROM public.subscription_renewal_term_lines WHERE sku=$1 ORDER BY quantity', [sku])).rows)
      .toEqual([{ quantity: 6 }, { quantity: 7 }]);
  } finally { await winner.query('ROLLBACK'); winner.release(); await pending; }
});
