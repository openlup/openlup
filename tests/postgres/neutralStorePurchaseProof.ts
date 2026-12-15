import { execFileSync } from 'node:child_process';

/** An isolated, installed starter. Fixture connections travel on stdin only. */
export function runPurchaseProof({ consumer, ...fixture }: {
  consumer: string; ownerUrl: string; runtimeUrl: string; scenarioHelper: string;
  promotion?: { units: number; days: number; today: number; second: number; regular: number };
}) {
  execFileSync(process.execPath, ['--input-type=module', '-', '--configuration', 'supplements'], {
    cwd: consumer, input: 'const fixture = ' + JSON.stringify(fixture) + ';\n' + recovery,
    stdio: ['pipe', 'pipe', 'inherit'], timeout: 45_000,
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
// default configuration (v2 off). Keep the fixture connection on stdin.
async function repairCommand(orderId, expectedExit = 0, configuration = config.id) {
  const child = spawn(process.execPath, ['--input-type=module', '-', 'repair-activation', orderId, '--configuration', configuration],
    { stdio: ['pipe', 'pipe', 'pipe'] });
  let result = '', diagnostic = '';
  child.stdout.on('data', chunk => { result += chunk; });
  child.stderr.on('data', chunk => { diagnostic += chunk; });
  child.stdin.end("import { env } from 'node:process'; const url = new URL(" + JSON.stringify(fixture.runtimeUrl) + ");" +
    "env.PGPASSWORD = decodeURIComponent(url.password); url.password = ''; url.protocol = 'postgresql:';" +
    "env.PGOPTIONS = '-c lock_timeout=150ms'; process.argv.push('--database-url', url.href); await import('./application/lifecycle.mjs');");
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
  return { reviewed, accepted };
}
// Interrupt after committing the physical reservations, before declaring or dispatching anything.
async function resumeHolds(state) {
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
  const current = async () => (await owner.query("SELECT s.id,s.next_cycle_at AS due FROM public.subscriptions s JOIN public.subscription_activations a ON a.subscription_id=s.id WHERE a.order_id=$1", [orderRef])).rows[0];
  const initial = await current();
  const day = 86400000;
  for (const [step, expected] of [[days, second], [28, regular], [28, regular]]) {
    const due = (await current()).due.getTime();
    const run = async () => (await runScheduledRenewal(fixture.runtimeUrl, config, {
      now: () => new Date(due + 1000).toISOString(), diagnostics: true,
    })).diagnostics;
    const pass = await run();
    assert.equal(pass.updated, 1, JSON.stringify(pass));
    assert.equal((await current()).due.getTime(), due + step * day);
    assert.equal((await run()).state, 'idle');
    const settled = (await owner.query("SELECT i.amount_minor::int AS amount FROM public.subscription_cycles c JOIN public.commerce_orders o ON o.subscription_cycle_id=c.id JOIN public.commerce_settlement_intents i ON i.order_id=o.id WHERE c.subscription_id=$1 AND c.scheduled_at=$2 AND i.status='settled'", [initial.id, new Date(due)])).rows;
    assert.deepEqual(settled, [{ amount: expected }]);
  }
  assert.equal((await current()).due.getTime(), initial.due.getTime() + (days + 56) * day);
}

async function proveRecovery() {
  const { orderRef, read, amount } = await capture('mixed-restart@example.test');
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
  const runs = await Promise.all([repairCommand(orderRef), repairCommand(orderRef)]);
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
try {
  await applyDemoSeed(config, { connection: owner, installRole: 'postgres', runtimeRole: 'starter_runtime', close: async () => {} });
  await mount();
  if (fixture.promotion) await provePromotion(fixture.promotion);
  else await proveRecovery();
} finally {
  server.close();
  await Promise.all([bindings?.close(), owner.end(), runtime.end()]);
}
`;
