import { execFileSync } from 'node:child_process';

/** An isolated, installed starter. Fixture connections travel on stdin only. */
export function runPurchaseProof({ consumer, ...fixture }: {
  consumer: string; ownerUrl: string; runtimeUrl: string; scenarioHelper: string;
  alignment?: boolean; checkpoint?: boolean; restoredAt?: number;
  promotion?: { units: number; days: number; today: number; second: number; regular: number };
}) {
  execFileSync(process.execPath, ['--input-type=module', '-', '--configuration', 'supplements'], {
    cwd: consumer, input: 'const fixture = ' + JSON.stringify(fixture) + ';\n' + recovery,
    stdio: ['pipe', 'inherit', 'inherit'], timeout: 45_000,
  });
}

const recovery = String.raw`
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createHash, randomUUID } from 'node:crypto';
import pg from 'pg';
import { createPostgresProviderPaymentControlPort, createPostgresSandboxPaymentSimulator } from '@openlup/platform/payments';
import { createPostgresPurchaseReservationPort } from '@openlup/platform/inventory';
import { configurations } from './application/owned/store.config.ts';
import { applyDemoSeed } from './application/installation/install.ts';
import { composeNativeBindings, composeCareActions } from './application/host/native-composition.ts';
import { createOriginPolicy } from './application/host/origin-policy.ts';
import { runScheduledRenewal } from './application/host/scheduled-renewal.ts';
const { bindScenarioServer } = await import(fixture.scenarioHelper);
const config = configurations.supplements;
if (!fixture.promotion) {
  config.offer.purchaseSelectionVersion = 2;
  config.offer.freeShippingFromMinor = 6000;
  config.quote.acquisition.enabled = false;
}
config.renewal.enabled = true;
config.renewal.sandbox.initial = 'succeeded';
const owner = new pg.Pool({ connectionString: fixture.ownerUrl });
const runtime = new pg.Pool({ connectionString: fixture.runtimeUrl });
const { server, port, base } = await bindScenarioServer();
const { createApplication } = await import('./application/host/server.ts');
const lines = [
  { lineKey: 'a', mode: 'subscription', sku: 'ASTER-DAWN-60', quantity: 1 },
  { lineKey: 'b', mode: 'one_time', sku: 'ASTER-DAWN-60', quantity: 1 },
  { lineKey: 'c', mode: 'one_time', sku: 'ASTER-NOON-60', quantity: 1 },
];

// A fresh process has only the original order ID and the installed starter's
// default configuration (v2 off). Pass only the password-free URL on the command line.
async function repairCommand(orderId, expectedExit = 0, configuration = config.id, cursor) {
  const url = new URL(fixture.runtimeUrl);
  const password = decodeURIComponent(url.password);
  url.password = '';
  url.protocol = 'postgresql:';
  const child = spawn(process.execPath, ['./application/lifecycle.mjs', ...(orderId ? ['repair-activation', orderId] : ['activation-gaps']),
    ...(cursor ? ['--cursor', cursor] : []),
    '--configuration', configuration, '--database-url', url.href], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { PGPASSWORD: password, PGOPTIONS: '-c lock_timeout=150ms' },
  });
  let result = '', diagnostic = '';
  child.stdout.on('data', chunk => { result += chunk; });
  child.stderr.on('data', chunk => { diagnostic += chunk; });
  const [code] = await once(child, 'close');
  assert.equal(code, expectedExit, 'repair-activation exit code');
  if (code === 2) {
    assert.match(diagnostic, /starter_activation_repair_refused/);
    assert.equal(result, '');
    return;
  }
  return JSON.parse(result);
}
async function reply(operation, payload, key = randomUUID()) {
  const response = await fetch(base + '/api/actions/' + operation, {
    method: 'POST', headers: { Origin: base, 'Content-Type': 'application/json', 'X-Starter-Request': '1', 'Idempotency-Key': key },
    body: JSON.stringify(payload),
  });
  return response.json();
}
async function exchange(operation, payload, key) {
  const result = await reply(operation, payload, key);
  assert.equal(result.ok, true, operation + ' ' + result.code);
  return result.value;
}
async function review(email) {
  const input = {
    configuration: config.id, locale: 'en', country: config.market.country, termsAccepted: true, termsRevision: config.legal.revision,
    email, firstName: 'Example', lastName: 'Buyer', phone: '00000', line1: '1 Example Lane', city: 'Example', postalCode: '00000',
    acquisitionCapability: 'subscription-acquisition.v1',
    cart: fixture.promotion ? {
      schemaVersion: 1, configuration: config.id, mode: 'subscription', cadenceDays: fixture.promotion.days,
      lines: ['ASTER-DAWN-60', 'ASTER-NOON-60'].map(sku => ({ sku, quantity: fixture.promotion.units })),
    } : { schemaVersion: 2, configuration: config.id, lines, subscription: { offerVersion: 'classic', cadenceDays: 28 } },
  };
  const reviewed = await exchange('offer.validate', input);
  assert.equal(reviewed.shippingMinor, 0);
  if (!fixture.promotion) assert.equal(reviewed.renewalSchedule.nextTotalMinor, reviewed.lines[0].unitMinor + 640);
  const accepted = { ...input, ...reviewed.renewalNotice, quoteAcceptance: reviewed.quoteAcceptance, expectedTotal: reviewed.expectedTotal };
  return { input, reviewed, accepted };
}
// Interrupt after committing the physical reservations, before declaring or dispatching anything.
async function resumeHolds(state, afterHold) {
  const email = 'mixed-holds-' + state + '@example.test';
  const { accepted } = await review(email);
  const key = randomUUID();
  const blocker = await owner.connect();
  try {
    await blocker.query('BEGIN');
    // Both provisional activation and automatic abandonment stall at the activation write.
    await blocker.query('LOCK TABLE public.subscription_activations IN SHARE MODE');
    assert.equal((await reply('checkout.create', accepted, key)).ok, false);
  } finally {
    await blocker.query('ROLLBACK');
    blocker.release();
  }
  const holds = await owner.query("SELECT o.id, r.id AS reservation, r.status, r.expires_at FROM public.commerce_orders o JOIN public.clients c ON c.id=o.client_id JOIN public.fulfillment_inventory_reservations r ON r.purchase_order_id=o.id WHERE c.email=$1", [email]);
  assert.deepEqual(holds.rows.map(row => row.status), ['held', 'held', 'held']);
  const { id, reservation, expires_at } = holds.rows[0];
  const counts = async () => (await owner.query("SELECT (SELECT count(*)::int FROM public.commerce_settlement_intents WHERE order_id=$1) AS intents, (SELECT count(*)::int FROM public.subscription_activations WHERE order_id=$1) AS declarations, (SELECT count(*)::int FROM public.fulfillment_inventory_reservations WHERE purchase_order_id=$1) AS holds", [id])).rows[0];
  const interrupted = { intents: 0, declarations: 0, holds: 3 };
  assert.deepEqual(await counts(), interrupted);
  const stock = createPostgresPurchaseReservationPort(runtime);
  if (state === 'expired') await stock.expireReservations({ now: expires_at.toISOString() });
  if (state === 'released') await stock.releaseReservation({ idempotencyKey: randomUUID(), reservationId: reservation, reason: 'cancelled', now: new Date().toISOString() });
  if (state === 'held') {
    await afterHold?.();
    const calls = [];
    const paymentRail = {
      provider: 'fixture', mode: 'test', adapter: { capabilities: { unattended: 'supported', readback: 'supported' }, readbackPort: {} },
      controlFor(session) { calls.push('control'); return createPostgresProviderPaymentControlPort(session, config.purchase.sandbox); },
      async readAttempt() { calls.push('read'); return null; },
      async execute() { calls.push('execute'); throw new Error('unexpected provider execution'); },
    };
    await mount({ paymentRail });
    const refused = await reply('checkout.create', accepted, key);
    assert.deepEqual(calls, []);
    assert.equal(refused.code, 'purchase_mode_unavailable');
    assert.deepEqual(await counts(), interrupted);
    // Disabling new selections still permits the original sandbox order to finish.
    delete config.offer.purchaseSelectionVersion;
    await mount();
    assert.equal((await exchange('checkout.create', accepted, key)).orderRef, id);
    assert.deepEqual(await counts(), { intents: 1, declarations: 1, holds: 3 });
    // Neither a new channel nor a provider mounted on the old channel owns a sandbox handoff.
    for (const options of [{ paymentRail }, { paymentRail, channelKey: 'sandbox' }]) {
      await mount(options);
      assert.equal((await exchange('checkout.create', accepted, key)).orderRef, id);
      assert.equal((await exchange('checkout.continuation', { action: 'resume', locale: 'en' }, key)).orderRef, id);
    }
    assert.deepEqual(calls, []);
    assert.deepEqual(await counts(), { intents: 1, declarations: 1, holds: 3 });
  } else {
    const answer = await reply('checkout.create', accepted, key);
    assert.equal(answer.ok, false, state + ' stock must not open payment');
    assert.equal(answer.code, 'starter_checkout_not_payable');
    assert.deepEqual(await counts(), interrupted);
  }
}

async function capture(email) {
  const { reviewed, accepted } = await review(email);
  const key = randomUUID();
  const { orderRef } = await exchange('checkout.create', accepted, key);
  // Drop the creation reply. Repeating the original operation must use the original order.
  const resumed = await exchange('checkout.create', accepted, key);
  assert.equal(resumed.orderRef, orderRef);
  assert.ok(resumed.token);
  await repairCommand(orderRef, 2); // A declaration alone cannot authorize activation.
  const { rows: [intent] } = await owner.query("SELECT id FROM public.commerce_settlement_intents WHERE order_id=$1", [orderRef]);
  const simulator = createPostgresSandboxPaymentSimulator(runtime, config.purchase.sandbox);
  const attempt = await simulator.beginAttempt({ settlementIntentId: intent.id, idempotencyKey: randomUUID(),
    requestFingerprint: createHash('sha256').update(key).digest('hex'), at: new Date().toISOString() });
  const event = await simulator.recordObservation({ attemptId: attempt.id, idempotencyKey: randomUUID(), outcome: 'captured', occurredAt: attempt.dispatchedAt });
  const confirm = () => simulator.ingress.receive({ rawBody: new TextEncoder().encode(JSON.stringify({
    settlementIntentId: intent.id, attemptId: attempt.id, observationId: event.id })), headers: {}, receivedAt: attempt.dispatchedAt });
  assert.equal((await confirm()).status, 200);
  assert.equal((await confirm()).status, 200);
  const read = () => exchange('checkout.read', { orderRef, token: resumed.token });
  assert.deepEqual(await read(), { status: 'paid', orderRef, activationPending: true, purchaseLines: lines });
  return { orderRef, read, amount: reviewed.totalMinor };
}

async function provePromotion({ days, today, second, regular }) {
  const { reviewed, accepted } = await review('promo-renewal@example.test');
  assert.deepEqual([reviewed.totalMinor, reviewed.renewalSchedule.nextTotalMinor, reviewed.renewalSchedule.regularTotalMinor],
    [today, second, regular]);
  const { orderRef, token } = await exchange('checkout.create', accepted);
  const interrupt = days === 56 && fixture.promotion.units === 1;
  const blocker = interrupt ? await owner.connect() : undefined;
  try {
    await blocker?.query('BEGIN');
    await blocker?.query('LOCK TABLE public.subscription_terms_acceptances IN SHARE MODE');
    const payment = await exchange('payment.simulate', { orderRef, token, outcome: 'captured' });
    assert.equal(payment.status, 'paid');
    if (interrupt) assert.equal(payment.activationPending, true);
  } finally {
    await blocker?.query('ROLLBACK');
    blocker?.release();
  }
  if (interrupt) {
    assert.equal((await repairCommand(orderRef)).renewalAttachment, 'complete');
    assert.equal((await owner.query("SELECT id FROM public.subscription_terms_acceptances WHERE order_id=$1", [orderRef])).rowCount, 1);
  }
  if (fixture.checkpoint) {
    // Carry an outstanding login across the interruption, including its original expiry.
    await exchange('auth.request', { email: 'promo-renewal@example.test' });
    const { createPostgresPlatformJobRunLedger } = await import('@openlup/platform/job-ledger');
    const ledger = createPostgresPlatformJobRunLedger(runtime, {
      releaseCorrelation: () => ({}), defaultFailureReason: 'renewal_run_failed',
    });
    const claim = await ledger.claimJobRun('subscription-renewal:' + config.renewal.population,
      { triggerKind: 'scheduler', invocationSource: 'starter-lifecycle' }, 600);
    assert.ok(claim.acquired && claim.runId);
    return;
  }
  await renew(orderRef, days, today, second, regular);
}

async function renew(orderRef, days, today, second, regular) {
  const current = async () => (await owner.query("SELECT s.id,s.next_cycle_at AS due FROM public.subscriptions s JOIN public.subscription_activations a ON a.subscription_id=s.id WHERE a.order_id=$1", [orderRef])).rows[0];
  if (days === 28) {
    // Retire the campaign after capture, then upgrade the installation twice.
    const id = 'demo-acquisition:' + config.id;
    const paused = await owner.query("UPDATE public.commerce_promotion_definitions SET active=false, " +
      "definition=definition || '{\"status\":\"paused\"}'::jsonb WHERE promotion_id=$1 AND active", [id]);
    assert.equal(paused.rowCount, 1);
    const version = async () => (await owner.query("SELECT encode(sha256(convert_to(jsonb_build_array(current_database(), " +
      "d.promotion_id,d.definition_fingerprint,extract(epoch from d.created_at),d.revision,d.xmin::text)::text, " +
      "'UTF8')),'hex') AS row_version FROM public.commerce_promotion_definitions d WHERE promotion_id=$1", [id])).rows[0].row_version;
    config.quote.acquisition.enabled = false;
    config.quote.acquisition.retiredVersion = await version();
    for (let install = 0; install < 2; install++) {
      await applyDemoSeed(config, { connection: owner, installRole: 'postgres', runtimeRole: 'starter_runtime', close: async () => {} });
      assert.equal(await version(), config.quote.acquisition.retiredVersion);
    }
  }
  const initial = await current();
  const day = 86400000;
  for (const [step, expected] of [[days, second], [28, regular], [28, regular]]) {
    const due = (await current()).due.getTime();
    const run = async () => (await runScheduledRenewal(fixture.runtimeUrl, config, {
      now: () => new Date(due + 1000).toISOString(), diagnostics: true,
    })).diagnostics;
    if (fixture.restoredAt && due === initial.due.getTime()) {
      assert.equal((await run()).state, 'busy');
      assert.equal((await current()).due.getTime(), due);
      // Advance the abandoned lease only in this isolated clone.
      const expired = await owner.query("UPDATE public.platform_job_controls SET lease_until=now()-interval '1 second',updated_at=now() WHERE job_name=$1 AND lease_until>now()",
        ['subscription-renewal:' + config.renewal.population]);
      assert.equal(expired.rowCount, 1);
    }
    const pass = await run();
    assert.equal(pass.updated, 1, JSON.stringify(pass));
    assert.equal((await current()).due.getTime(), due + step * day);
    assert.equal((await run()).state, 'idle');
    const settled = (await owner.query("SELECT i.amount_minor::int AS amount FROM public.subscription_cycles c JOIN public.commerce_orders o ON o.subscription_cycle_id=c.id JOIN public.commerce_settlement_intents i ON i.order_id=o.id WHERE c.subscription_id=$1 AND c.scheduled_at=$2 AND i.status='settled'", [initial.id, new Date(due)])).rows;
    assert.deepEqual(settled, [{ amount: expected }]);
  }
  assert.equal((await current()).due.getTime(), initial.due.getTime() + (days + 56) * day);
  if (days === 28) {
    const { createPostgresCommerceSettlementReadPort } = await import('@openlup/platform/commerce/server/postgres');
    const report = createPostgresCommerceSettlementReadPort(owner, { installation: 'starter', mode: 'test', provider: 'sandbox' });
    const renewal = (await owner.query("SELECT o.id FROM public.subscription_cycles c JOIN public.commerce_orders o " +
      "ON o.subscription_cycle_id=c.id WHERE c.subscription_id=$1 AND c.scheduled_at=$2", [initial.id, initial.due])).rows[0].id;
    const ids = [orderRef, renewal];
    const before = await report.read(ids);
    assert.deepEqual(before.rows.map(row => [row.orderId, row.purchase, row.capturedMinor]).sort(),
      [[orderRef, 'activation', String(today)], [renewal, 'renewal', String(second)]].sort());
    assert.equal(before.totals[0].observations, 2);
    assert.equal(before.totals[0].capturedMinor, String(today + second));
    const activated = before.rows.find(row => row.orderId === orderRef);
    const renewed = before.rows.find(row => row.orderId === renewal);
    assert.ok(activated.attemptId);
    assert.ok(renewed.evidenceId);
    assert.equal(renewed.truthId, null);
    assert.equal(renewed.attemptId, null);
    const live = createPostgresCommerceSettlementReadPort(owner, { installation: 'starter', mode: 'live', provider: 'sandbox' });
    assert.deepEqual((await live.read(ids)).totals, []);
    // Only activation uses the simulator attempt ledger. Native renewals use outcome evidence.
    const prior = await owner.query("INSERT INTO public.payment_simulator_attempts(settlement_intent_id,request_key,request_fingerprint," +
      "dispatched_at,updated_at,authorization_ref,unattended_charge_authorized_at,method_ref,method_evidence_ref,is_active) " +
      "SELECT settlement_intent_id,$2,request_fingerprint,dispatched_at,updated_at,authorization_ref,unattended_charge_authorized_at," +
      "method_ref,method_evidence_ref,false FROM public.payment_simulator_attempts WHERE id=$1", [activated.attemptId, randomUUID()]);
    assert.equal(prior.rowCount, 1);
    await owner.query("INSERT INTO public.fulfillment_ports(port_key,provider_type,routable) VALUES('report-proof','simulator',true)");
    for (const row of before.rows) {
      const original = randomUUID();
      await owner.query("INSERT INTO public.fulfillment_shipments(id,order_id,port_key,provider_type,create_idempotency_key) " +
        "VALUES($1,$2,'report-proof','simulator',$3)", [original, row.orderId, randomUUID()]);
      await owner.query("INSERT INTO public.fulfillment_shipments(order_id,port_key,provider_type,create_idempotency_key,sequence_no,replaces_shipment_id,replacement_reason) " +
        "VALUES($1,'report-proof','simulator',$2,1,$3,'lost')", [row.orderId, randomUUID(), original]);
    }
    assert.equal((await report.read(ids)).digest, before.digest);
    const tx = await owner.connect();
    try {
      await tx.query('BEGIN');
      const reader = createPostgresCommerceSettlementReadPort(tx, {
        installation: 'starter', mode: 'test', provider: 'sandbox',
      });
      const results = [];
      for (const [sql, params] of [
        ["UPDATE public.subscription_renewal_outcomes SET event_key=$2 WHERE id=$1 " +
          "AND event_key='sandbox-observation:'||renewal_operation_id::text", [renewed.evidenceId, randomUUID()]],
        ["UPDATE public.subscription_cycles SET renewal_operation_fingerprint=repeat('a',64) WHERE id=$1", [renewed.cycleId]],
        ["UPDATE public.subscription_cycles SET scheduled_at=scheduled_at+interval '1 second' WHERE id=$1", [renewed.cycleId]],
        ["UPDATE public.subscription_renewal_operations SET terminal_at=terminal_at+interval '1 second' WHERE id=$1", [renewed.renewalId]],
        ["UPDATE public.subscription_renewal_operations SET terminal_outcome=NULL WHERE id=$1", [renewed.renewalId]],
        ["UPDATE public.commerce_settlement_transitions SET to_status='failed' WHERE intent_id=$1 AND outcome='succeeded'", [renewed.intentId]],
      ]) {
        await tx.query('SAVEPOINT intact');
        assert.equal((await tx.query(sql, params)).rowCount, 1, sql);
        const damaged = await reader.read(ids);
        results.push([sql, damaged.rows.find(row => row.orderId === renewal).capturedMinor,
          damaged.totals[0].observations, damaged.totals[0].capturedMinor]);
        await tx.query('ROLLBACK TO intact');
      }
      assert.deepEqual(results, results.map(([sql]) => [sql, null, 1, String(today)]));
    } finally { await tx.query('ROLLBACK'); tx.release(); }
  }
}

async function checkPages(orderRef) {
  const { listPaidActivationGaps, orderEvidence } = await import('./application/host/acquisition-predecessors.ts');
  const empty = await orderEvidence(runtime, config, orderRef);
  const ordered = (await owner.query('SELECT id AS "orderItemId", line_ordinal AS "lineOrdinal", quantity AS "orderedQuantity" ' +
    'FROM public.commerce_order_items WHERE order_id=$1 ORDER BY line_ordinal', [orderRef])).rows;
  assert.ok(ordered.length > 0);
  assert.deepEqual(empty.orderItems, ordered);
  assert.equal(empty.currency, config.market.currency);
  assert.equal(empty.truncated, false);
  assert.deepEqual(empty.returnRequests, []);
  assert.deepEqual(empty.netFixedExceptions, []);
  assert.equal(await orderEvidence(runtime, { ...config, id: 'coffee' }, orderRef), null);
  const db = await owner.connect();
  try {
    await db.query('BEGIN');
    const page = cursor => listPaidActivationGaps(db, config, cursor);
    assert.deepEqual((await page()).gaps, []);
    const line = ordered[0].orderItemId;
    const request = randomUUID();
    await db.query("INSERT INTO public.commerce_return_requests(id,order_id,reason_code,status,refund_mode,refund_amount_minor,customer_note) VALUES ($1,$2,'other','requested','partial',50,'private')", [request,orderRef]);
    await db.query("INSERT INTO public.commerce_return_lines(return_request_id,order_item_id,quantity,restock_disposition,sku) VALUES ($1,$2,1,'quarantine','frozen')", [request,line]);
    await db.query("UPDATE public.commerce_return_requests SET status='approved' WHERE id=$1", [request]);
    const seedOperation = state => db.query("INSERT INTO public.subscription_renewal_operations " +
      "(subscription_id,scheduled_at,cycle_number,identity_key,operation_fingerprint,cycle_snapshot,state,claim_token,claimed_by,claimed_at,lease_expires_at,terminal_at,terminal_outcome) " +
      "SELECT subscription_id,now()+$2::int*interval '1 day',$2,repeat('a',64)||$3,repeat('a',64),jsonb_build_object('pricingSnapshot',jsonb_build_object('pricingMode','net_fixed'))," +
      "$3,gen_random_uuid(),'test',now(),now()+interval '1 minute',CASE WHEN $3='refused' THEN now() END,CASE WHEN $3='refused' THEN 'refused' END " +
      "FROM public.subscription_activations WHERE order_id=$1 RETURNING id", [orderRef,state==='refused'?1:2,state]);
    const failed = (await seedOperation('refused')).rows[0].id;
    const pending = (await seedOperation('attempt_prepared')).rows[0].id;
    for (let attempt=0;attempt<2;attempt++) {
      const report = await orderEvidence(db,config,orderRef);
      assert.deepEqual(report.orderItems, ordered);
      assert.equal(report.receipt, 'unknown');
      assert.equal(report.communication, 'unknown');
      assert.deepEqual(report.returnLines, 'unknown');
      assert.deepEqual(report.returnRequests, [{ requestRef: request, decision: 'approved', refundMode: 'partial', decisionAmountMinor: '50' }]);
      assert.deepEqual(report.netFixedExceptions, [
        { operationRef: failed, state: 'refused', nextAction: 'open_payment_case' },
        { operationRef: pending, state: 'attempt_prepared', nextAction: 'none_store_asks_the_provider' },
      ]);
      assert.equal(report.payment, 'unknown');
      assert.equal(report.inventory, 'unknown');
      assert.equal(report.nextAction, 'manual_review');
    }
    await db.query("INSERT INTO public.commerce_order_items(order_id,line_ordinal,quantity,unit_amount_minor,line_amount_minor) " +
      "SELECT $1,i,1,1,1 FROM generate_series(1001,1101) i", [orderRef]);
    const capped = await orderEvidence(db,config,orderRef);
    assert.equal(capped.orderItems.length, 100);
    assert.deepEqual(capped.orderItems.slice(0, ordered.length), ordered);
    assert.equal(capped.truncated, true);
    // Test group-only gaps on an active subscription with existing terms.
    await db.query("INSERT INTO public.subscription_purchase_groups(order_id,cadence_days,source_ordinals,status) " +
      "VALUES ($1,14,'{1}','pending'),($1,56,'{2}','refund_required')", [orderRef]);
    const [group] = (await page()).gaps;
    assert.equal(group.operation, 'purchase_group');
    assert.equal(group.nextAction, 'escalate');
    assert.deepEqual(group.groups, [{ cadenceDays: 14, status: 'pending' }, { cadenceDays: 56, status: 'refund_required' }]);
    // The cursor must preserve sub-millisecond precision across equal settlement instants.
    const add = (count, instant = '2024-01-01T00:00:00.123456Z') => db.query("WITH orders AS (INSERT INTO public.commerce_orders " +
      "(client_id,currency_code,total_amount_minor,status,metadata) " +
      "SELECT client_id,currency_code,total_amount_minor,'paid',metadata FROM public.commerce_orders " +
      "CROSS JOIN generate_series(1,$2::int) WHERE id=$1 RETURNING *), " +
      "activations AS (INSERT INTO public.subscription_activations(order_id,client_id,cadence_days,declare_idempotency_key) " +
      "SELECT id,client_id,28,id::text FROM orders) " +
      "INSERT INTO public.commerce_settlement_intents(order_id,channel_key,status,amount_minor,currency_code,open_idempotency_key,settled_at) " +
      "SELECT id,'external','settled',total_amount_minor,currency_code,id::text,$3::timestamptz FROM orders", [orderRef,count,instant]);
    await add(99);
    assert.equal((await page()).truncated, false);
    await add(1);
    const first = await page();
    assert.equal(first.gaps.length, 100);
    assert.equal(first.truncated, true);
    assert.ok(first.nextCursor);
    assert.equal((await page(first.nextCursor)).gaps[0].orderRef, orderRef);
    await assert.rejects(listPaidActivationGaps(db, configurations.coffee, first.nextCursor), /starter_activation_repair_refused/);
    await assert.rejects(page('invalid'));
    await add(104);
    const start = await page();
    const middle = await page(start.nextCursor);
    const last = await page(middle.nextCursor);
    assert.deepEqual([start.gaps.length, middle.gaps.length, last.gaps.length], [100, 100, 5]);
    assert.equal(last.nextCursor, null);
    const rows = [...start.gaps, ...middle.gaps, ...last.gaps];
    assert.equal(new Set(rows.map(row => row.orderRef)).size, 205);
    assert.ok(rows.every(row => row.nextAction === 'escalate'));
    // Resolving an earlier gap must not shift the next page. Newer rows remain visible.
    await db.query("DELETE FROM public.subscription_activations WHERE order_id=$1", [start.gaps[0].orderRef]);
    await add(1, '2025-01-01T00:00:00Z');
    const resumed = await page(start.nextCursor);
    assert.deepEqual(resumed.gaps.map(row => row.orderRef), middle.gaps.map(row => row.orderRef));
    assert.equal((await page(resumed.nextCursor)).gaps.length, 6);
  } finally { await db.query('ROLLBACK'); db.release(); }
}

async function alignmentAdmission() {
  const effects = async () => (await owner.query(
    'SELECT (SELECT count(*)::int FROM public.commerce_orders) AS orders, ' +
    '(SELECT count(*)::int FROM public.commerce_order_draft_receipts) AS receipts, ' +
    '(SELECT count(*)::int FROM public.commerce_settlement_intents) AS intents, ' +
    '(SELECT count(*)::int FROM public.subscription_activations) AS declarations, ' +
    '(SELECT count(*)::int FROM public.fulfillment_inventory_reservations) AS holds')).rows[0];
  const operator = await owner.connect();
  const set = mode => operator.query('SELECT public.subscription_delivery_alignment_set_mode($1)', [mode]);
  const query = pg.Client.prototype.query;
  let reads = 0, attempt, draft, beforeCommit;
  // Pause real PostgreSQL traffic only inside this isolated host process. Keep every statement intact.
  pg.Client.prototype.query = function (sql, ...args) {
    if (this.user === 'starter_runtime' && typeof sql === 'string') {
      if (sql.includes('subscription_delivery_alignment_')) reads++;
      if (attempt && sql.includes('commerce_record_checkout_attempt')) {
        const change = attempt;
        attempt = undefined;
        return change().then(() => query.call(this, sql, ...args));
      }
      if (sql.includes('catalog_admission_attach_legacy_submit')) draft = this;
      if (draft === this && sql === 'COMMIT' && beforeCommit) {
        const check = beforeCommit;
        beforeCommit = undefined;
        return check(this.processID).then(() => query.call(this, sql, ...args));
      }
    }
    return query.call(this, sql, ...args);
  };
  try {
    assert.equal((await runtime.query('SELECT current_user')).rows[0].current_user, 'starter_runtime');
    assert.equal((await operator.query('SELECT public.subscription_delivery_alignment_get_mode() AS mode')).rows[0].mode, 'off');
    const modes = products => products.map(({ sku, permittedPurchaseModes }) => [sku, permittedPurchaseModes]);
    const catalogue = async () => modes((await exchange('storefront.catalogue', {})).products);
    const original = modes(config.offer.products);
    const singles = original.filter(([, modes]) => modes.includes('one_time')).map(([sku]) => [sku, ['one_time']]);
    assert.notDeepEqual(singles, original);
    assert.deepEqual(await catalogue(), original);
    const { input, accepted } = await review('alignment@example.test');
    assert.equal(reads, 0);
    config.purchase.deliveryAlignment = 'auto_align';
    assert.deepEqual(await catalogue(), singles);
    assert.equal(reads, 1);
    assert.deepEqual(modes((await (await fetch(base + '/api/config')).json()).config.offer.products), original);
    assert.equal(reads, 1);
    const initial = await effects();
    const key = randomUUID();
    await set('auto_align');
    // Renewals would wait for a delivery that no port can record.
    assert.deepEqual(await catalogue(), singles);
    assert.equal((await reply('offer.validate', input)).code, 'purchase_mode_unavailable');
    assert.equal((await reply('checkout.create', accepted, key)).code, 'purchase_mode_unavailable');
    await owner.query("INSERT INTO public.fulfillment_ports(port_key,provider_type) VALUES('starter-manual','manual')");
    assert.deepEqual(await catalogue(), original);
    attempt = () => owner.query("UPDATE public.fulfillment_ports SET routable=false,unavailable_reason='closed' WHERE port_key='starter-manual'");
    assert.equal((await reply('checkout.create', accepted, key)).code, 'purchase_mode_unavailable');
    assert.equal(attempt, undefined, 'the port closed after the early check');
    assert.deepEqual(await effects(), initial);
    draft = undefined;
    await owner.query("UPDATE public.fulfillment_ports SET routable=true,unavailable_reason=NULL WHERE port_key='starter-manual'");
    attempt = () => set('protect');
    const raced = await reply('checkout.create', accepted, key);
    assert.equal(attempt, undefined);
    assert.equal(raced.code, 'purchase_mode_unavailable');
    assert.ok(draft, 'the mode change must roll back a real draft');
    assert.deepEqual(await catalogue(), singles);
    assert.deepEqual(await effects(), initial);
    assert.equal((await reply('offer.validate', input)).code, 'purchase_mode_unavailable');
    attempt = () => { throw new Error('an early refusal must precede attempt admission'); };
    assert.equal((await reply('checkout.create', accepted, key)).code, 'purchase_mode_unavailable');
    assert.ok(attempt);
    attempt = undefined;
    const single = { ...input, cart: { schemaVersion: 1, configuration: config.id,
      mode: 'subscription', cadenceDays: 28, lines: [{ sku: 'ASTER-DAWN-60', quantity: 1 }] } };
    await set('off');
    assert.equal((await reply('offer.validate', single)).code, 'purchase_mode_unavailable');
    await set('auto_align');
    const quote = await exchange('offer.validate', single);
    attempt = () => operator.query('DELETE FROM public.subscription_delivery_alignment_control WHERE singleton');
    assert.equal((await reply('checkout.create', { ...single, ...quote.renewalNotice,
      quoteAcceptance: quote.quoteAcceptance, expectedTotal: quote.expectedTotal })).code, 'purchase_mode_unavailable');
    assert.equal(attempt, undefined);
    assert.deepEqual(await effects(), initial);
    await operator.query("INSERT INTO public.subscription_delivery_alignment_control (singleton, mode) VALUES (true, 'auto_align')");

    // The operator must be blocked by the same runtime backend before it sends COMMIT.
    let pending, blocked = false;
    beforeCommit = async pid => {
      pending = set('shadow');
      const until = Date.now() + 2000;
      do {
        const { rows } = await owner.query('SELECT $1::int = ANY(pg_blocking_pids($2)) AS blocked', [pid, operator.processID]);
        blocked = rows[0].blocked;
        if (!blocked) await new Promise(resolve => setTimeout(resolve, 10));
      } while (!blocked && Date.now() < until);
    };
    const purchase = await exchange('checkout.create', accepted, key);
    await pending;
    assert.equal(blocked, true);
    assert.equal((await operator.query('SELECT public.subscription_delivery_alignment_get_mode() AS mode')).rows[0].mode, 'shadow');
    const purchased = await effects();
    assert.deepEqual(purchased, { orders: 1, receipts: 1, intents: 1, declarations: 1, holds: 3 });
    reads = 0;
    assert.equal((await exchange('checkout.create', accepted, key)).orderRef, purchase.orderRef);
    assert.equal((await exchange('checkout.continuation', { action: 'resume', locale: 'en' }, key)).orderRef, purchase.orderRef);
    assert.deepEqual(await effects(), purchased);
    const once = { ...single, email: 'once@example.test', cart: { ...single.cart, mode: 'one_time', cadenceDays: null } };
    const oneQuote = await exchange('offer.validate', once);
    await exchange('checkout.create', { ...once, quoteAcceptance: oneQuote.quoteAcceptance, expectedTotal: oneQuote.expectedTotal });
    assert.equal(reads, 0);
    assert.equal((await effects()).orders, 2);
    await set('auto_align');
    await resumeHolds('held', () => set('off'));
  } finally {
    pg.Client.prototype.query = query;
    operator.release();
  }
}

async function proveRecovery() {
  const { orderRef, read, amount } = await capture('mixed-restart@example.test');
  const findGap = async configuration => (await repairCommand(null, 0, configuration)).gaps.find(row => row.orderRef === orderRef);
  assert.equal(await findGap('coffee'), undefined);
  const cursor = 'v1:' + config.id + ':0:' + orderRef;
  await repairCommand(null, 2, 'coffee', cursor);
  const gap = (await repairCommand(null, 0, config.id, cursor)).gaps.find(row => row.orderRef === orderRef);
  assert.equal(gap.nextAction, 'repair-activation');
  assert.equal(gap.operation, 'activation');
  assert.ok(Number.isInteger(gap.ageSeconds) && gap.ageSeconds >= 0);
  assert.deepEqual(Object.keys(gap).sort(), ['ageSeconds', 'nextAction', 'operation', 'orderRef']);
  await repairCommand(orderRef, 2, 'coffee');
  const blocker = await owner.connect();
  let subscriptionId;
  try {
    await blocker.query('BEGIN');
    await blocker.query('LOCK TABLE public.subscription_terms_acceptances IN SHARE MODE');
    const pending = await repairCommand(orderRef, 1);
    assert.equal(pending.renewalAttachment, 'pending');
    subscriptionId = pending.subscriptionId;
    assert.ok(subscriptionId);
  } finally {
    await blocker.query('ROLLBACK');
    blocker.release();
  }
  assert.equal((await read()).activationPending, true);
  assert.equal((await owner.query("SELECT id FROM public.subscription_terms_acceptances WHERE order_id=$1", [orderRef])).rowCount, 0);
  assert.equal((await findGap(config.id)).operation, 'renewal_attachment');
  const runs = await Promise.all([repairCommand(orderRef), repairCommand(orderRef)]);
  assert.equal(await findGap(config.id), undefined);
  await checkPages(orderRef);
  for (const result of runs) assert.deepEqual(result, { subscriptionId, renewalAttachment: 'complete' });
  assert.deepEqual(await read(), { status: 'paid', orderRef, purchaseLines: lines });
  const counts = async () => (await owner.query("SELECT " +
    "(SELECT count(*)::int FROM public.commerce_orders WHERE id=$1 AND status='paid') AS orders," +
    "(SELECT count(*)::int FROM public.commerce_settlement_intents WHERE order_id=$1 AND status='settled') AS captures," +
    "(SELECT count(*)::int FROM public.payment_simulator_attempts p JOIN public.commerce_settlement_intents i ON p.settlement_intent_id=i.id WHERE i.order_id=$1) AS attempts," +
    "(SELECT count(*)::int FROM public.subscription_activations WHERE order_id=$1 AND state='active') AS activations," +
    "(SELECT count(*)::int FROM public.subscription_terms_acceptances WHERE order_id=$1) AS consents," +
    "(SELECT count(*)::int FROM public.subscription_renewal_attachments WHERE order_id=$1 AND completed_at IS NOT NULL) AS attachments",
    [orderRef])).rows[0];
  const onceOnly = { orders: 1, captures: 1, attempts: 1, activations: 1, consents: 1, attachments: 1 };
  assert.deepEqual(await counts(), onceOnly);
  // A fresh worker's default shipping threshold would make renewal free.
  const original = await owner.query("SELECT 1 FROM public.subscription_renewal_attachments a " +
    "JOIN public.commerce_settlement_intents i ON i.order_id=a.order_id " +
    "JOIN public.payment_simulator_attempts p ON p.settlement_intent_id=i.id " +
    "WHERE a.order_id=$1 AND a.purchase_facts->>'shippingAmountMinor'='640' " +
    "AND a.purchase_facts->>'methodRef'=p.method_ref AND a.purchase_facts->>'authorizationRef'=p.authorization_ref", [orderRef]);
  assert.equal(original.rowCount, 1);
  const stock = await owner.query("SELECT l.sku,sum(l.quantity)::int AS quantity FROM public.fulfillment_inventory_reservations r JOIN public.fulfillment_inventory_reservation_lines l ON l.reservation_id=r.id WHERE r.purchase_order_id=$1 AND r.status='committed' GROUP BY l.sku ORDER BY l.sku", [orderRef]);
  assert.deepEqual(stock.rows, [{ sku: 'ASTER-DAWN-60', quantity: 2 }, { sku: 'ASTER-NOON-60', quantity: 1 }]);

  const { rows: [sub] } = await owner.query('SELECT client_id,next_cycle_at FROM public.subscriptions WHERE id=$1', [subscriptionId]);
  const principalRef = randomUUID();
  await owner.query('UPDATE public.clients SET principal_id=$2 WHERE id=$1', [sub.client_id, principalRef]);
  const context = { config, actor: { principalRef, customerRef: sub.client_id, operatorRef: null }, commandKey: randomUUID() };
  const cancelled = await composeCareActions(runtime)['subscription.cancelDirect']({ subscriptionRef: subscriptionId }, context);
  assert.equal(cancelled.ok, true, cancelled.code);
  const run = await runScheduledRenewal(fixture.runtimeUrl, config, { now: () => new Date(sub.next_cycle_at.getTime()+1000).toISOString(), diagnostics: true });
  assert.equal(run.diagnostics.state, 'idle');
  assert.equal((await owner.query("SELECT id FROM public.subscriptions WHERE id=$1 AND status='cancelled'", [subscriptionId])).rowCount, 1);
  assert.deepEqual(await counts(), onceOnly);
  assert.equal((await owner.query('SELECT total_amount_minor::int AS amount FROM public.commerce_orders WHERE client_id=$1', [sub.client_id])).rows[0].amount, amount);
  assert.equal((await owner.query('SELECT id FROM public.commerce_orders WHERE client_id=$1', [sub.client_id])).rowCount, 1);

  // The simulator has no refund rail. Exercise the supported external-refund status command;
  // provider financial evidence and stock release have their own PostgreSQL witnesses.
  const refund = await capture('mixed-refund@example.test');
  const actor = randomUUID();
  await owner.query("INSERT INTO public.commerce_operators(id,label) VALUES($1,'Synthetic')", [actor]);
  const marked = await runtime.query("SELECT public.oms_mark_refunded($1,$2,'test external refund',$3) AS answer", [randomUUID(), refund.orderRef, actor]);
  assert.equal(marked.rows[0].answer.status, 'refunded');
  await repairCommand(refund.orderRef, 2);
  assert.equal((await owner.query('SELECT 1 FROM public.subscription_renewal_attachments WHERE order_id=$1 AND purchase_facts IS NOT NULL', [refund.orderRef])).rowCount, 0);
  assert.equal((await owner.query('SELECT subscription_id FROM public.subscription_activations WHERE order_id=$1 AND subscription_id IS NOT NULL', [refund.orderRef])).rowCount, 0);
  assert.equal((await owner.query('SELECT id FROM public.subscription_terms_acceptances WHERE order_id=$1', [refund.orderRef])).rowCount, 0);
  for (const state of ['expired', 'released', 'held']) await resumeHolds(state);
}

let bindings;
async function mount(options) {
  server.removeAllListeners('request');
  await bindings?.close();
  const hostUrl = new URL(fixture.runtimeUrl);
  hostUrl.searchParams.set('options', '-c lock_timeout=150ms');
  bindings = await composeNativeBindings(hostUrl.href, createOriginPolicy(config, port), config,
    { current: 'fixture-only-acceptance-key-00000000000000' }, undefined, options);
  server.on('request', createApplication(bindings).listeners('request')[0]);
}
async function login() {
  const email = 'promo-renewal@example.test';
  const messages = await (await import('node:fs/promises')).readFile('.context/captured-messages/identity.jsonl', 'utf8');
  const challenge = messages.trim().split(String.fromCharCode(10)).map(JSON.parse).filter(m => m.email === email).at(-1);
  await exchange('auth.verify', { token: challenge.token });
  assert.equal((await reply('auth.verify', { token: challenge.token })).code, 'starter_auth_invalid');
}
try {
  if (!fixture.restoredAt) await applyDemoSeed(config, { connection: owner, installRole: 'postgres', runtimeRole: 'starter_runtime', close: async () => {} });
  await mount();
  if (fixture.restoredAt) {
    const orders = await owner.query("SELECT order_id FROM public.subscription_renewal_attachments WHERE completed_at IS NOT NULL");
    assert.equal(orders.rowCount, 1);
    const { days, today, second, regular } = fixture.promotion;
    await renew(orders.rows[0].order_id, days, today, second, regular);
    await login();
    const loginMs = Date.now() - fixture.restoredAt;
    const { accepted } = await review('post-restore@example.test');
    const { orderRef, token } = await exchange('checkout.create', accepted);
    assert.equal((await exchange('payment.simulate', { orderRef, token, outcome: 'captured' })).status, 'paid');
    console.info(JSON.stringify({ loginMs, saleMs: Date.now() - fixture.restoredAt }));
  } else if (fixture.alignment) await alignmentAdmission();
  else if (fixture.promotion) await provePromotion(fixture.promotion);
  else await proveRecovery();
} finally {
  server.close();
  await Promise.all([bindings?.close(), owner.end(), runtime.end()]);
}
`;

export function runBundlePurchaseProof({ consumer, ...fixture }: {
  consumer: string; ownerUrl: string; runtimeUrl: string; scenarioHelper: string;
}) {
  execFileSync(process.execPath, ['--input-type=module', '-', '--configuration', 'supplements'], {
    cwd: consumer, input: 'const fixture = ' + JSON.stringify(fixture) + ';\n' + bundlePurchase,
    stdio: ['pipe', 'pipe', 'inherit'], timeout: 45_000,
  });
}

const bundlePurchase = String.raw`
import assert from 'node:assert/strict';
import { createPostgresBundleCatalogStore } from '@openlup/platform/catalog';
import { createPostgresTransactionRunner } from '@openlup/platform/data';
import { createNativeRenewalCodec, createPostgresRenewalStore } from '@openlup/platform/subscriptions';
import { readAccountRenewal } from './application/host/account-renewal.ts';
import pg from 'pg';
import { configurations } from './application/owned/store.config.ts';
import { applyDemoSeed } from './application/installation/install.ts';
import { composeNativeBindings } from './application/host/native-composition.ts';
import { createOriginPolicy } from './application/host/origin-policy.ts';
import { composeSubscriptionEditors, readEditorSubscriptions } from './application/host/subscription-editors.ts';
import { projectBundleAllocation } from './application/host/quote-composition.ts';
import { runScheduledRenewal } from './application/host/scheduled-renewal.ts';
import { configureBox, pick as configurable } from './application/owned/configure-box.ts';
import { addBundle, withPlan } from './application/shared/cart-draft.ts';
import { emptyCart } from './application/shared/offer.ts';
import { checkQuoteResponseParity } from './application/shared/selection-entry.ts';
const { bindScenarioServer } = await import(fixture.scenarioHelper);
const { server, port, base } = await bindScenarioServer();
const { createApplication } = await import('./application/host/server.ts');
const config = configurations.supplements;
const [product, alternative, dusk] = config.offer.products;
const card = { code: 'PAIR', title: { en: 'Pair', pl: 'Para' },
  contents: [{ sku: product.sku, quantity: 2 }], permittedPurchaseModes: ['one_time', 'subscription'] };
config.offer.purchaseSelectionVersion = 2;
const classic = config.subscriptionOffers.classic;
classic.minimumBaseUnits = config.subscriptionEditing.minimumBaseUnits = 2;
config.offer.bundleOffers = [card,configurable];
config.features.acquisition = config.quote.acquisition.enabled = false;
config.purchase.responseFloorMs = 0;
config.renewal.enabled = true;
config.renewal.sandbox.initial = 'succeeded';
const slots = [product.sku,product.sku,dusk.sku,dusk.sku,dusk.sku,dusk.sku];
const box = sku => [[sku,2,1300],[dusk.sku,3,1300],[dusk.sku,1,1299]];
for (const invalid of [slots.slice(1),[...slots,dusk.sku],[product.sku,...slots.slice(0,5)]]) {
  assert.equal(configureBox(config,invalid,product.sku),undefined);
}
const runtime = new pg.Pool({ connectionString: fixture.runtimeUrl });
const keyring = { current: 'fixture-only-acceptance-key-00000000000000' };
const owner = new pg.Pool({ connectionString: fixture.ownerUrl });
let bindings;
try {
  await applyDemoSeed(config, { connection: owner, installRole: 'postgres', runtimeRole: 'starter_runtime', close: async () => {} });
  // This profile requires explicit base and subscription prices. The demonstration list uses a derived policy.
  const list = crypto.randomUUID(), id = crypto.randomUUID();
  // Align the fixture's price windows with both Node (milliseconds) and PostgreSQL (microseconds).
  const start = (await owner.query("SELECT LEAST(statement_timestamp(),$1::timestamptz) - interval '1 second' AS start",
    [new Date().toISOString()])).rows[0].start;
  await owner.query("UPDATE public.price_lists SET status='archived'");
  await owner.query("INSERT INTO public.price_lists(id,name,region_code,currency,valid_from) VALUES($1,'Pairs','ZZ','XTS',$2)",[list,start]);
  for (const mode of ['one_time','subscription']) {
    await owner.query("INSERT INTO public.price_entries(price_list_id,variant_id,mode,unit_price_minor,valid_from) SELECT $1,id,$2,3900,$3 FROM public.catalog_skus WHERE sku=ANY($4)",
      [list,mode,start,[product.sku,alternative.sku,dusk.sku]]);
  }
  await owner.query("INSERT INTO public.catalog_bundles(id,code,title,status) VALUES($1,$2,'Pair','active')",[id,card.code]);
  await owner.query("INSERT INTO public.catalog_bundle_components(bundle_id,catalog_sku_id,quantity) SELECT $1,id,2 FROM public.catalog_skus WHERE sku=$2",[id,product.sku]);
  await owner.query("INSERT INTO public.catalog_bundle_prices(bundle_id,price_list_id,mode,target_price_minor,valid_from) VALUES($1,$2,'any',7799,$3)",[id,list,start]);
  const configurableId = crypto.randomUUID();
  await owner.query("INSERT INTO public.catalog_bundles(id,code,title,status,composition_constraint) VALUES($1,$2,'Pick','active',$3)",
    [configurableId,configurable.code,{kind:'choice',version:1,data:{...configurable.contents,editable:true}}]);
  for (const [index,{ quantity,skus }] of configurable.contents.groups.entries()) {
    await owner.query("INSERT INTO public.catalog_bundle_components(bundle_id,catalog_sku_id,quantity,sort_order) SELECT $1,id,$2,$3 FROM public.catalog_skus WHERE sku=ANY($4)",
      [configurableId,quantity,index,skus]);
  }
  await owner.query("INSERT INTO public.catalog_bundle_prices(bundle_id,price_list_id,mode,target_price_minor,valid_from) VALUES($1,$2,'subscription',7799,$3)",
    [configurableId,list,start]);
  const effective = createPostgresBundleCatalogStore(runtime,{priceAuthority:'effective'});
  const at = atTime => effective.listActiveBundleCompositions({
    mode:'subscription',currency:config.market.currency,regionCode:config.market.country,atTime });
  assert.ok(!(await at(new Date(start.getTime()-1).toISOString())).some(row=>row.code===card.code));
  assert.ok((await at(start.toISOString())).some(row=>row.code===card.code));
  for (const options of [{}, {priceAuthority:'effective'}]) {
    const feed = await createPostgresBundleCatalogStore(runtime,options).listActiveBundleCompositions({
      mode:'subscription',currency:config.market.currency,regionCode:config.market.country });
    assert.ok(feed.some(row=>row.code===card.code));
    assert.ok(!feed.some(row=>row.code===configurable.code));
  }
  bindings = await composeNativeBindings(fixture.runtimeUrl, createOriginPolicy(config,port),config,keyring);
  server.on('request',createApplication(bindings).listeners('request')[0]);
  const call = async (operation, payload, key = crypto.randomUUID()) => {
    const response = await fetch(base + '/api/actions/' + operation, {
      method:'POST', headers:{Origin:base,'Content-Type':'application/json','X-Starter-Request':'1','Idempotency-Key':key},
      body: JSON.stringify(payload),
    });
    const answer = await response.json();
    assert.equal(answer.ok,true,operation + ' ' + answer.code);
    return answer;
  };
  for (const mode of ['one_time','subscription']) {
    // Six recurring units and one loose extra meet the seven-unit purchase minimum.
    if (mode === 'subscription') config.offer.minUnits = 7;
    const cart = mode === 'subscription'
      ? configureBox(config,slots,product.sku)
      : addBundle(config,emptyCart(config),card,mode,[]);
    assert.ok(cart);
    const input = { locale:'en',configuration:config.id,country:config.market.country,termsAccepted:true,termsRevision:config.legal.revision,
      email:crypto.randomUUID()+'@example.test',firstName:'Example',lastName:'Buyer',phone:'00000',line1:'1 Example Lane',city:'Example',
      postalCode:'00000',cart,acquisitionCapability:'subscription-acquisition.v1' };
    const quote = (await call('offer.validate',input)).value;
    assert.ok(checkQuoteResponseParity(quote,cart).ok);
    const expected = mode === 'one_time'
      ? [[product.sku,1,3900],[product.sku,1,3899]]
      : [...box(product.sku),[product.sku,1,3900]];
    assert.deepEqual(quote.lines.map(item=>[item.sku,item.quantity,item.unitMinor]),expected);
    assert.equal(quote.totalMinor,mode === 'one_time' ? 7799 : 11699);
    const accepted = {...input,...quote.renewalNotice,quoteAcceptance:quote.quoteAcceptance,expectedTotal:quote.expectedTotal};
    const key = crypto.randomUUID();
    const order = (await call('checkout.create',accepted,key)).value;
    const details = (await owner.query("SELECT o.metadata,s.sku,i.quantity,i.unit_amount_minor::int AS unit FROM public.commerce_order_items i " +
      "JOIN public.catalog_skus s ON s.id=i.sku_id JOIN public.commerce_orders o ON o.id=i.order_id WHERE o.id=$1 ORDER BY i.line_ordinal",[order.orderRef])).rows;
    assert.deepEqual(details.map(item=>[item.sku,item.quantity,item.unit]),expected);
    const draft = details[0].metadata.orderDraftSnapshot.context;
    assert.deepEqual(draft.bundleSelection,cart);
    assert.equal(draft.bundleAllocations.length,mode === 'one_time' ? 2 : 3);
    assert.deepEqual(draft.bundleAllocations.map(part=>({lineKey:part.lineKey,...projectBundleAllocation(part)})),
      quote.lines.filter(line=>line.bundleLineKey).map(({lineKey,bundleLineKey,bundleIndex,bundleRevision})=>
        ({lineKey,bundleLineKey,bundleIndex,bundleRevision})));
    config.offer.bundleSales = false;
    const replay = await call('checkout.create',accepted,key);
    assert.equal(replay.replayed,true);
    assert.equal(replay.value.orderRef,order.orderRef);
    const paid = (await call('payment.simulate',{orderRef:order.orderRef,token:order.token,outcome:'captured'})).value;
    assert.equal(paid.status,'paid');
    if (mode === 'subscription') {
      assert.deepEqual([quote.renewalSchedule.regularCadenceDays,quote.renewalSchedule.nextTotalMinor,
        quote.renewalSchedule.regularTotalMinor],[28,7799,7799]);
      assert.equal(paid.renewalAttachment,'complete');
      const attachment = (await owner.query('SELECT subscription_id,purchase_facts FROM public.subscription_renewal_attachments WHERE order_id=$1',[order.orderRef])).rows[0];
      assert.deepEqual(attachment.purchase_facts.lines.map(item=>[item.sku,item.quantity,item.unitAmountMinor]),box(product.sku));
      const subscriptionId = attachment.subscription_id;
      const principalRef = crypto.randomUUID();
      const customerRef = (await owner.query("UPDATE public.clients SET principal_id=$2 WHERE id=(SELECT client_id FROM public.subscriptions WHERE id=$1) RETURNING id",
        [subscriptionId,principalRef])).rows[0].id;
      const actor = { principalRef,customerRef,operatorRef:null };
      const context = { config, actor, commandKey:crypto.randomUUID() };
      const read = async () => (await readEditorSubscriptions(runtime,actor)).find(row=>row.subscriptionId===subscriptionId);
      const before = await read();
      assert.equal(before.canEditUpcomingPackage,true,before.editBlockedReason);
      const request = { subscriptionId,action:'edit_checkout_bundle',expectedTemplateVersion:before.templateVersion,
        bundleLineKey:cart.lines[0].lineKey,choices:[{sku:alternative.sku,quantity:2},{sku:dusk.sku,quantity:4}] };
      const actions = composeSubscriptionEditors(runtime,keyring);
      // New buyers can now select only 56 days. The accepted 28-day cadence remains serviceable.
      classic.checkoutDays = { kind:'set',values:[56] };
      classic.defaultDays = 56;
      const previewEdit = () => actions['subscription.preview']({request,locale:'en'},context);
      const preview = await previewEdit();
      assert.equal(preview.ok,true,preview.code);
      assert.equal(preview.value.newTotal.amountMinor,7799);
      const change = { ...request,quoteAcceptance:preview.value.quoteAcceptance };
      const save = () => actions['subscription.command']({request:change,locale:'en'},context);
      const installMinimum = value => owner.query("UPDATE public.commerce_settings SET value_text=$1 WHERE key='subscription_minimum_base_units'",[value]);
      const refusedEdit = async code => {
        assert.equal((await previewEdit()).code,code);
        assert.equal((await save()).code,code);
        assert.equal((await read()).templateVersion,before.templateVersion);
      };
      // Isolate the servicing floor from all checkout restrictions.
      config.offer.minUnits = 1;
      delete classic.checkoutDays;
      classic.minimumBaseUnits = 7;
      await installMinimum('7');
      await refusedEdit('subscription_reprice_below_minimum_order_units');
      classic.minimumBaseUnits = 2;
      await installMinimum('1');
      await refusedEdit('subscription_reprice_terms_not_admitted');
      await installMinimum('02');
      await refusedEdit('subscription_reprice_minimum_base_units_unavailable');
      config.offer.minUnits = 7;
      classic.checkoutDays = { kind:'set',values:[56] };
      await installMinimum('2');
      const saved = await save();
      assert.equal(saved.ok,true,saved.code);
      assert.equal(saved.value.status,'applied');
      await installMinimum('7');
      assert.equal((await save()).value.status,'replayed');
      await installMinimum('2');
      const after = await read();
      assert.deepEqual(after.lines.map(line=>[line.sku,line.qty,line.unitPrice.amountMinor]),box(alternative.sku));
      // A purchase token or a token for the same cart at an older version cannot authorize this edit.
      const back = { ...request,expectedTemplateVersion:after.templateVersion,choices:cart.lines[0].bundle.choices };
      const restore = await actions['subscription.preview']({request:back,locale:'en'},context);
      assert.equal(restore.ok,true,restore.code);
      const applyFresh = request => actions['subscription.command']({request,locale:'en'},{...context,commandKey:crypto.randomUUID()});
      assert.equal((await applyFresh({...back,quoteAcceptance:restore.value.quoteAcceptance})).ok,true);
      const restored = await read();
      const stale = await applyFresh({...change,expectedTemplateVersion:restored.templateVersion});
      assert.equal(stale.ok,false);
      assert.equal(stale.code,'starter_quote_refresh_required');
      assert.equal((await read()).templateVersion,restored.templateVersion);
      assert.equal((await save()).value.status,'replayed');
      const next = async () => (await owner.query("SELECT next_cycle_at FROM public.subscriptions WHERE id=$1",[subscriptionId])).rows[0].next_cycle_at;
      async function renewBox(sku) {
        const due = await next();
        const run = await runScheduledRenewal(fixture.runtimeUrl,config,{now:()=>new Date(due.getTime()+1000).toISOString(),diagnostics:true});
        assert.equal(run.diagnostics.updated,1,JSON.stringify(run.diagnostics));
        assert.equal((await next()).getTime(),due.getTime()+28*86400000);
        const settled = await owner.query("SELECT k.sku,l.quantity,l.unit_amount_minor::int AS unit,i.amount_minor::int AS total " +
          "FROM public.subscription_cycles c JOIN public.commerce_orders o ON o.subscription_cycle_id=c.id " +
          "JOIN public.commerce_settlement_intents i ON i.order_id=o.id JOIN public.commerce_order_items l ON l.order_id=o.id " +
          "JOIN public.catalog_skus k ON k.id=l.sku_id WHERE c.subscription_id=$1 AND c.scheduled_at=$2 AND i.status='settled' ORDER BY l.line_ordinal",
          [subscriptionId,due]);
        assert.deepEqual(settled.rows.map(line=>[line.sku,line.quantity,line.unit,line.total]),box(sku).map(part=>[...part,7799]));
      }
      await renewBox(product.sku);
      // Preview and apply must accept exactly the six-unit servicing minimum.
      classic.minimumBaseUnits = 6;
      await installMinimum('6');
      const swap = { ...request,expectedTemplateVersion:restored.templateVersion };
      const refreshed = await actions['subscription.preview']({request:swap,locale:'en'},context);
      assert.equal(refreshed.ok,true,refreshed.code);
      assert.equal((await applyFresh({...swap,quoteAcceptance:refreshed.value.quoteAcceptance})).ok,true);
      classic.minimumBaseUnits = 2;
      await installMinimum('2');
      await renewBox(alternative.sku);
      // The simulator cannot settle refunds. Price the discounted Dusk unit from the original paid order.
      const target = {kind:'lines',lines:[{sourceOrdinal:3,quantity:1}]};
      const { positions } = (await owner.query("SELECT public.payment_order_refund_positions($1,$2) AS positions",[order.orderRef,target])).rows[0];
      assert.deepEqual(positions.map(p=>[p.sourceOrdinal,p.lineKey,p.quantity,p.amountMinor]),[[3,quote.lines[2].lineKey,1,1299]]);
      await assert.rejects(runtime.query("SELECT public.payment_order_refund($1,$2,'sandbox','reserve',$3,NULL,NULL,ARRAY['XTS'])",
        [order.orderRef,crypto.randomUUID(),target]),{message:'payment_refund_capture_unproven'});
      const history = (await owner.query("SELECT metadata FROM public.commerce_orders WHERE id=$1",[order.orderRef])).rows[0];
      assert.deepEqual(history.metadata.orderDraftSnapshot,details[0].metadata.orderDraftSnapshot);
    }
    config.offer.bundleSales = true;
  }
  // Existing starter, one shipment today, independent future deliveries.
  config.offer.minUnits = 1;
  config.offer.independentRenewals = true;
  config.offer.freeShippingFromMinor = 9000;
  config.offer.shippingMinor = 500;
  classic.defaultDays = 28;
  delete classic.checkoutDays;
  const picked = configureBox(config,slots);
  assert.ok(picked);
  const loose = { sku:alternative.sku, quantity:3, lineKey:crypto.randomUUID(), mode:'subscription' };
  const cart = withPlan(config,[...picked.lines,loose],28,{key:loose.lineKey,days:56});
  const input = { locale:'en',configuration:config.id,country:config.market.country,termsAccepted:true,termsRevision:config.legal.revision,
    email:crypto.randomUUID()+'@example.test',firstName:'Example',lastName:'Buyer',phone:'00000',line1:'1 Example Lane',city:'Example',
    postalCode:'00000',cart,acquisitionCapability:'subscription-acquisition.v1' };
  const quote = (await call('offer.validate',input)).value;
  assert.ok(checkQuoteResponseParity(quote,cart).ok);
  assert.equal(quote.totalMinor,19499);
  assert.deepEqual(quote.renewalSchedule.groups.map(g=>[g.cadenceDays,g.totalMinor,g.shippingMinor]),[[28,8299,500],[56,11700,0]]);
  const accepted = {...input,...quote.renewalNotice,quoteAcceptance:quote.quoteAcceptance,expectedTotal:quote.expectedTotal};
  const swapped = structuredClone(cart);
  swapped.subscription.groups[0].lineKeys = [loose.lineKey];
  swapped.subscription.groups[1].lineKeys = [picked.lines[0].lineKey];
  assert.equal(checkQuoteResponseParity(quote,swapped).ok,false);
  const refused = await fetch(base + '/api/actions/checkout.create', {
    method:'POST', headers:{Origin:base,'Content-Type':'application/json','X-Starter-Request':'1','Idempotency-Key':crypto.randomUUID()},
    body:JSON.stringify({...accepted,cart:swapped}),
  });
  assert.equal((await refused.json()).code,'starter_quote_refresh_required');
  const key = crypto.randomUUID();
  const order = (await call('checkout.create',accepted,key)).value;
  config.offer.independentRenewals = false;
  assert.equal((await call('checkout.create',accepted,key)).value.orderRef,order.orderRef);
  const paid = (await call('payment.simulate',{orderRef:order.orderRef,token:order.token,outcome:'captured'})).value;
  assert.equal(paid.status,'paid');
  assert.equal(paid.renewalAttachment,'complete');
  const rows = (await owner.query("SELECT * FROM public.subscription_purchase_group_links($1,NULL) ORDER BY cadence_days",[order.orderRef])).rows;
  assert.deepEqual(rows.map(g=>[g.cadence_days,g.status,g.source_ordinals]),[[28,'active',[1,2,3]],[56,'active',[4]]]);
  assert.equal(new Set(rows.map(g=>g.subscription_id)).size,2);
  assert.equal(new Set(rows.map(g=>g.cycle_id)).size,2);
  const receipt = (await call('checkout.read',{orderRef:order.orderRef,token:order.token})).value;
  assert.deepEqual(receipt.purchaseLines.map(line=>line.cadenceDays),[28,28,28,56]);
  const { ensureStarterRenewalEvidence } = await import('./application/host/acquisition-predecessors.ts');
  for (const row of rows) assert.equal(await ensureStarterRenewalEvidence(runtime,row.subscription_id),null);

  // A new storefront threshold would make both quantities ship free. The contract still charges below 9000.
  config.offer.freeShippingFromMinor = 1000;
  const [short, long] = rows.map(row => row.subscription_id);
  const principalId = crypto.randomUUID();
  const clientId = (await owner.query("UPDATE public.clients SET principal_id=$2 WHERE id=(SELECT client_id FROM public.subscriptions WHERE id=$1) RETURNING id",
    [long,principalId])).rows[0].id;
  const actor = { principalRef:principalId, customerRef:clientId, operatorRef:null };
  const actions = composeSubscriptionEditors(runtime,keyring);
  const { withTransaction } = createPostgresTransactionRunner(runtime);
  const store = createPostgresRenewalStore(runtime,createNativeRenewalCodec(),withTransaction);
  const money = amountMinor => ({ amountMinor, currency:config.market.currency });
  async function checkGroupCharges(version, amount, shipping) {
    const { subscriptions } = await readAccountRenewal(runtime,{clientId,principalId});
    const editor = await readEditorSubscriptions(runtime,actor);
    const due = await store.listDue(100,new Date(Date.now() + 57 * 86400000).toISOString());
    for (const [id,total,delivery,template] of [[short,8299,500,1],[long,amount,shipping,version]]) {
      const account = subscriptions.find(row => row.subscriptionId === id);
      assert.equal(account.nextCharge.source,'retained_terms');
      assert.equal(account.nextCharge.amountMinor,total);
      const current = editor.find(row => row.subscriptionId === id);
      assert.deepEqual(current.recurringTotal,money(total));
      assert.equal(current.templateVersion,template);
      const snapshot = await store.buildCycleSnapshots(due.find(row => row.subscriptionId === id));
      assert.equal(snapshot.pricingSnapshot.totalAmountMinor,total);
      assert.equal(snapshot.pricingSnapshot.shippingAmountMinor,delivery);
    }
    return editor.find(row => row.subscriptionId === long);
  }
  let current = await checkGroupCharges(1,11700,0);
  for (const [qty,amount,shipping] of [[2,8300,500],[3,11700,0]]) {
    assert.equal(current.canEditUpcomingPackage,true,current.editBlockedReason);
    const context = {config,actor,commandKey:crypto.randomUUID()};
    const request = {subscriptionId:long,planDays:56,base:[{variantId:current.lines[0].variantId,qty}],
      expectedTemplateVersion:current.templateVersion};
    const preview = await actions['subscription.preview']({request,locale:'en'},context);
    assert.equal(preview.ok,true,preview.code);
    const {currentTotal,newTotal,delta,quoteHash,packageEdit} = preview.value;
    assert.deepEqual(currentTotal,current.recurringTotal);
    assert.deepEqual(newTotal,money(amount));
    assert.deepEqual(delta,money(amount-currentTotal.amountMinor));
    const totals = {currentRecurringPrice:currentTotal,newRecurringPrice:newTotal,delta};
    assert.deepEqual(packageEdit,{...packageEdit,...totals,quoteHash});
    const change = {...request,acceptedQuoteHash:quoteHash};
    const save = () => actions['subscription.command']({request:change,locale:'en'},context);
    const saved = await save();
    assert.equal(saved.ok,true,saved.code);
    assert.equal(saved.value.status,'applied');
    assert.equal(saved.value.templateVersion,current.templateVersion+1);
    assert.equal((await save()).value.status,'replayed');
    const acceptedEdit = await owner.query("SELECT totals FROM public.subscription_quote_previews WHERE subscription_id=$1 AND quote_hash=$2 AND status='accepted'",
      [long,quoteHash]);
    assert.deepEqual(acceptedEdit.rows,[{totals}]);
    current = await checkGroupCharges(saved.value.templateVersion,amount,shipping);
    assert.equal(current.lines[0].qty,qty);
  }
} finally {
  server.close();
  await Promise.all([bindings?.close(),owner.end(),runtime.end()]);
}
`;
