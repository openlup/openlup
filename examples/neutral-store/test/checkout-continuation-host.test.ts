import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { request } from 'node:http';
import type { Pool } from 'pg';
import { checkoutIncompleteAbandonMs, composePurchaseCapabilities } from '../host/purchase-composition.ts';
import { createApplication } from '../host/server.ts';
import type { ActionContext, VerifiedActor } from '../host/bindings.ts';
import type { AcquisitionPredecessors } from '../host/acquisition-predecessors.ts';
import { checkoutLateCreateMs } from '../shared/api.ts';
import { isRecord } from '../shared/offer.ts';
import { operationTypes } from '../shared/operation-types.ts';
import { selectDemoConfiguration } from './fixtures/demo-store.ts';
import { canonicalCatalogDraftJson } from '@openlup/platform/catalog';
import { pricingPolicy } from '../host/quote-composition.ts';

const original = selectDemoConfiguration();
const config = { ...original, purchase: { ...original.purchase, responseFloorMs: 0 } };
const commandKey: string = randomUUID();
const guest: VerifiedActor = { customerRef: null, operatorRef: null, requesterKey: 'a'.repeat(64) };
const signedIn: VerifiedActor = { customerRef: '00000000-0000-4000-8000-000000000002', operatorRef: null,
  principalRef: '00000000-0000-4000-8000-000000000001', requesterKey: 'b'.repeat(64) };
const derived = (actor: VerifiedActor) => 'checkout:' + createHash('sha256').update(JSON.stringify([actor.principalRef, commandKey])).digest('hex');
const unavailable: AcquisitionPredecessors = {
  eligibility() { throw new Error('eligibility must not run'); }, checkout() { throw new Error('draft must not run'); },
};
const orderId = '00000000-0000-4000-8000-000000000003';
type Stored = { id: string; client_id: string; status: string; total_amount_minor: number; currency_code: string;
  owned: boolean; completed: boolean; submit: unknown; fingerprint: string };
const order = (changes: Partial<Stored> = {}): Stored => ({ id: orderId, client_id: signedIn.customerRef!, status: 'pending_payment',
  total_amount_minor: 1000, currency_code: config.market.currency, owned: true, completed: true,
  submit: { submitDigest: 'c'.repeat(64) }, fingerprint: 'd'.repeat(32), ...changes });
const presented = (stored: Stored) => ({ orderRef: stored.id, status: stored.status,
  total: { amountMinor: stored.total_amount_minor, currency: stored.currency_code } });

/** A fake held session in the style of the acquisition tests: every statement is named in `log`. */
function continuation(stored: Stored | undefined, options: { activationPending?: boolean; admitted?: boolean; integrity?: unknown; issue?: unknown;
  current?: { status: string; elapsed?: boolean }; safe?: boolean; cancel?: unknown; young?: boolean; predicate?: unknown } = {}) {
  const log: string[] = [];
  const args: Record<string, unknown[]> = {};
  const query = async (sql: string, values: unknown[] = []) => {
    const step = [['public.subscription_activations', 'activation'], ['pg_advisory_lock', 'lock'], ['pg_advisory_unlock', 'unlock'], ['commerce_order_draft_receipts', 'lookup'],
      ['catalog_admission_replay_order_draft', 'integrity'], ['commerce_checkout_abandonment_safe_runtime', 'predicate'], ['initial_checkout', 'initial'],
      ['commerce_cancel_abandoned_purchase_checkout', 'cancel'], ['AS young', 'age'], ['FROM public.commerce_orders WHERE id=$1', 'reread']]
      .find(([text]) => sql.includes(text!))?.[1];
    if (!step) throw new Error(`unexpected statement: ${sql}`);
    log.push(step);
    args[step] = values;
    if (step === 'activation') return { rows: options.activationPending ? [{ id: 'pending' }] : [] };
    if (step === 'lookup') return { rows: stored ? [stored] : [] };
    if (step === 'integrity' && options.integrity) throw options.integrity;
    if (step === 'initial') return { rows: [{ initial_checkout: true }] };
    if (step === 'predicate') {
      if (options.predicate) throw options.predicate;
      return { rows: [{ safe: options.safe ?? true }] };
    }
    if (step === 'cancel') {
      if (options.cancel instanceof Error) throw options.cancel;
      return { rows: [{ result: options.cancel ?? { cancelled: true } }] };
    }
    if (step === 'age') return { rows: [{ young: options.young ?? false }] };
    if (step === 'reread') return { rows: [options.current ?? stored] };
    return { rows: [] };
  };
  const db = { query, async connect() { log.push('connect'); return { query, release() { log.push('release'); } }; } } as unknown as Pool;
  const limiter = async () => { log.push('meter'); return { allowed: options.admitted ?? true }; };
  const recovery = { tokens: { async issue() {
    log.push('issue');
    if (options.issue) throw options.issue;
    return '00000000-0000-4000-8000-000000000009';
  } }, async deliver() { log.push('deliver'); } };
  const actions = composePurchaseCapabilities(db, {} as never, limiter, recovery as never, { predecessors: unavailable });
  const call = (action: unknown, actor = guest, key = commandKey, extra: Record<string, unknown> = {}) =>
    actions['checkout.continuation']!({ action, locale: config.market.defaultLocale, ...extra }, { config, actor, commandKey: key });
  return { log, args, call, action: actions['checkout.continuation']! };
}

test('resume returns the order and a new token under the key lock', async () => {
  const stored = order();
  const host = continuation(stored);
  const result = await host.call('resume');
  assert.ok(result.ok && isRecord(result.value) && typeof result.value.token === 'string' && /^rcv_/.test(result.value.token));
  assert.deepEqual(result, { ok: true, value: { ...presented(stored), token: result.value.token }, replayed: true });
  assert.deepEqual(host.log, ['connect', 'lock', 'lookup', 'meter', 'integrity', 'initial', 'issue', 'unlock', 'release']);
  assert.deepEqual(host.args.lock, [derived(guest)]);
  assert.deepEqual(host.args.integrity, [derived(guest), stored.client_id, 'starter-checkout', 'c'.repeat(64)]);
  assert.ok(!host.log.includes('deliver'));
  // An unstamped historical draft is checked against its stored fingerprint.
  const legacy = continuation(order({ submit: null }));
  assert.equal((await legacy.call('resume')).ok, true);
  assert.deepEqual(legacy.args.integrity, [derived(guest), stored.client_id, 'starter-checkout', 'd'.repeat(32)]);
});

test('an incomplete order is in progress for resume', async () => {
  const host = continuation(order({ completed: false }));
  assert.deepEqual(await host.call('resume'), { ok: false, code: 'starter_checkout_in_progress' });
  assert.ok(!host.log.includes('issue') && !host.log.includes('cancel'));
});

test('resume re-checks receipt integrity', async () => {
  const conflict = continuation(order(), { integrity: Object.assign(new Error('receipt conflict'), { code: '23505' }) });
  assert.deepEqual(await conflict.call('resume'), { ok: false, code: 'starter_command_conflict' });
  assert.ok(!conflict.log.includes('issue'));
  assert.deepEqual(conflict.log.slice(-2), ['unlock', 'release']);
  const expired = continuation(order(), { integrity: Object.assign(new Error('commerce_order_draft_expired'), { code: '40001' }) });
  // An invalidated draft receipt is a closed order for this operation.
  assert.deepEqual(await expired.call('resume'), { ok: false, code: 'starter_checkout_not_payable' });
  assert.ok(!expired.log.includes('issue'));
});

test('an unknown key is answered before metering', async () => {
  const host = continuation(undefined);
  assert.deepEqual(await host.call('resume'), { ok: false, code: 'starter_checkout_not_found' });
  assert.deepEqual(host.log, ['connect', 'lock', 'lookup', 'unlock', 'release']);
});

test('a limited resume returns the order without a token', async () => {
  const stored = order();
  const host = continuation(stored, { admitted: false });
  assert.deepEqual(await host.call('resume'), { ok: true, value: presented(stored), replayed: true });
  assert.ok(host.log.includes('meter') && !host.log.includes('issue'));
});

test('resuming a paid order reports pending activation without another payment link', async () => {
  const paid = order({ status: 'paid' });
  const host = continuation(paid, { activationPending: true });
  assert.deepEqual(await host.call('resume'), {
    ok: true, value: { ...presented(paid), activationPending: true }, replayed: true,
  });
  assert.deepEqual(host.log, ['connect', 'lock', 'lookup', 'meter', 'integrity', 'initial', 'activation', 'unlock', 'release']);
  const denied = continuation(order({ ...paid, owned: false }), { activationPending: true });
  assert.equal((await denied.call('resume', signedIn)).ok, false);
  assert.ok(!denied.log.includes('activation'));
});

test('paid and closed orders resume without a token', async () => {
  for (const status of ['paid', 'fulfillment_pending', 'fulfilled']) {
    const paid = order({ status });
    const host = continuation(paid);
    assert.deepEqual(await host.call('resume'), { ok: true, value: presented(paid), replayed: true });
    assert.ok(!host.log.includes('issue'));
  }
  for (const status of ['cancelled', 'expired']) {
    const closed = continuation(order({ status }));
    assert.deepEqual(await closed.call('resume'), { ok: false, code: 'starter_checkout_not_payable' });
    assert.ok(!closed.log.includes('issue'));
  }
});

test('a signed-in caller cannot continue another client order under its key', async () => {
  const host = continuation(order({ owned: false }));
  assert.deepEqual(await host.call('resume', signedIn), { ok: false, code: 'starter_checkout_not_found' });
  assert.deepEqual(host.args.lock, [derived(signedIn)]);
  assert.ok(!host.log.includes('meter') && !host.log.includes('issue'));
  const owner = continuation(order());
  assert.equal((await owner.call('resume', signedIn)).ok, true);
});

test('a scoped abandon attests only to absence under its verified buyer scope', async t => {
  const checkoutScope = createHash('sha256').update(JSON.stringify([
    'checkout-scope', config.id, signedIn.principalRef, signedIn.customerRef,
  ])).digest('hex');
  const absent = continuation(undefined);
  assert.deepEqual(await absent.call('abandon', signedIn, commandKey, { checkoutScope }),
    { ok: true, value: { abandoned: false, checkoutScope } });

  let corrupt = false;
  const server = createApplication({ actions: { 'checkout.continuation': async (input, call) => {
    const result = await absent.action(input, call);
    return result.ok && corrupt ? { ...result, value: { abandoned: false, checkoutScope: 'invalid' } } : result;
  } }, authenticate: async () => signedIn, async close() {} }, config, 0).listen(0, '127.0.0.1');
  t.after(() => { server.close(); });
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const abandon = (scope: unknown) => fetch(origin + '/api/actions/checkout.continuation', { method: 'POST',
    headers: { origin, 'X-Starter-Request': '1', 'Idempotency-Key': commandKey, 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'abandon', locale: config.market.defaultLocale, checkoutScope: scope }) });
  const reply = await abandon(checkoutScope);
  assert.equal(reply.status, 200);
  assert.deepEqual(await reply.json(), { ok: true, value: { abandoned: false, checkoutScope } });
  const prior = [...absent.log];
  assert.deepEqual(await (await abandon({ wrong: true })).json(), { ok: false, code: 'starter_checkout_session_changed' });
  assert.deepEqual(absent.log, prior);
  corrupt = true;
  const malformed = await abandon(checkoutScope);
  assert.equal(malformed.status, 503);
  assert.equal((await malformed.json()).code, 'starter_response_invalid');

  const otherSession = continuation(undefined);
  assert.deepEqual(await otherSession.call('abandon', guest, commandKey, { checkoutScope }),
    { ok: false, code: 'starter_checkout_session_changed' });
  assert.deepEqual(otherSession.log, []);

  const previouslyOwned = continuation(order({ owned: false }));
  assert.deepEqual(await previouslyOwned.call('abandon', signedIn, commandKey, { checkoutScope }),
    { ok: false, code: 'starter_checkout_session_changed' });
});

test('continuation input names one action and a version 4 key', async () => {
  for (const [action, key, extra] of [['pay', commandKey, {}], [undefined, commandKey, {}], ['resume', commandKey, { email: 'buyer@example.test' }],
    ['resume', commandKey, { locale: 'xx' }], ['resume', commandKey.replace(/^(.{14})4/, '$11'), {}], ['resume', 'fictional-command-0001', {}]] as const) {
    const host = continuation(order());
    assert.deepEqual(await host.call(action, guest, key, extra), { ok: false, code: 'starter_input_invalid' });
    assert.deepEqual(host.log, []);
  }
});

test('a repeat whose token cannot be issued changes nothing', async () => {
  for (const [current, code] of [[{ status: 'pending_payment', elapsed: false }, 'starter_purchase_unavailable'],
    [{ status: 'pending_payment', elapsed: true }, 'starter_checkout_expired'],
    [{ status: 'cancelled', elapsed: false }, 'starter_checkout_not_payable']] as const) {
    const host = continuation(order(), { issue: new Error('checkout_recovery_order_not_recoverable'), current });
    assert.deepEqual(await host.call('resume'), { ok: false, code });
    assert.deepEqual(host.log.slice(-4), ['issue', 'reread', 'unlock', 'release']);
    assert.ok(!host.log.includes('cancel'));
  }
});

/** A guest create whose only permitted statements are the key lock and the lookup. */
function lateCreate(connect: () => void = () => {}) {
  const writes: string[] = [];
  const query = async (sql: string) => {
    if (sql.includes('pg_advisory') || sql.includes('commerce_order_draft_receipts')) return { rows: [] };
    if (sql.includes('SELECT email FROM public.clients')) return { rows: [{ email: 'buyer@example.test' }] };
    writes.push(sql);
    throw new Error('no write expected');
  };
  const db = { query, async connect() { connect(); return { query, release() {} }; } } as unknown as Pool;
  const contacts = { async ensureContactClient() { writes.push('contact'); return { ok: false }; } };
  const limiter = async () => { writes.push('ledger'); return { allowed: true }; };
  const actions = composePurchaseCapabilities(db, contacts as never, limiter, {} as never, { predecessors: unavailable });
  const input = { locale: config.market.defaultLocale, email: 'buyer@example.test', configuration: config.id, country: config.market.country,
    termsAccepted: true, termsRevision: config.legal.revision, firstName: 'Example', lastName: 'Buyer', phone: '00000',
    line1: '1 Example Lane', city: 'Example', postalCode: '00000',
    cart: { schemaVersion: 1, configuration: config.id, mode: 'one_time', cadenceDays: null,
      lines: [{ sku: config.offer.products[0]!.sku, quantity: config.offer.minUnits }] } };
  return { writes, create: (context: Partial<ActionContext> = {}) => actions['checkout.create']!(input,
    { config, actor: guest, commandKey, ...context }), actions, input };
}

test('a create refuses a reviewed scope from another session before order work', async () => {
  const checkoutScope = createHash('sha256').update(JSON.stringify([
    'checkout-scope', config.id, signedIn.principalRef, signedIn.customerRef,
  ])).digest('hex');
  const host = lateCreate();
  const expectedTotal = { amountMinor: 1000, currency: config.market.currency };
  const input = operationTypes['checkout.create'].input.parse({ ...host.input, expectedTotal });
  assert.equal(operationTypes['checkout.create'].input.safeParse({ ...input, checkoutScope }).success, false);
  assert.equal(operationTypes['offer.validate'].input.safeParse({ cart: input.cart, checkoutScope: true }).success, true);
  assert.deepEqual(await host.actions['checkout.create']!(input, { config, actor: guest, commandKey, checkoutScope }),
    { ok: false, code: 'starter_checkout_review_session_changed' });
  assert.deepEqual(host.writes, []);
});

test('a fresh create that waited past the bound refuses before any write', async t => {
  let clock = 1_000;
  t.mock.method(performance, 'now', () => clock);
  const late = lateCreate(() => { clock += checkoutLateCreateMs + 1; });
  assert.deepEqual(await late.create(), { ok: false, code: 'starter_checkout_request_stale' });
  assert.deepEqual(late.writes, []);
});

test('the bound is measured from request receipt', async t => {
  let clock = 50_000;
  t.mock.method(performance, 'now', () => clock);
  const aged = lateCreate();
  assert.deepEqual(await aged.create({ receivedAt: clock - checkoutLateCreateMs - 1 }), { ok: false, code: 'starter_checkout_request_stale' });
  assert.deepEqual(aged.writes, []);
  // Authentication waits on the same pool before the handler starts; the HTTP host starts the clock earlier.
  const slow = lateCreate();
  const server = createApplication({ actions: { 'checkout.create': slow.actions['checkout.create']! },
    async authenticate() { clock += checkoutLateCreateMs + 1; return signedIn; }, async close() {} }, config, 0).listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const origin = `http://127.0.0.1:${address.port}`;
    const response = await new Promise<{ status: number; value: unknown }>((resolve, reject) => {
      const outgoing = request(origin + '/api/actions/checkout.create', { method: 'POST',
        headers: { Origin: origin, 'X-Starter-Request': '1', 'Content-Type': 'application/json',
          'Idempotency-Key': commandKey } }, incoming => {
        let body = '';
        incoming.on('data', chunk => { body += String(chunk); });
        incoming.on('end', () => resolve({ status: incoming.statusCode!, value: JSON.parse(body) }));
      });
      outgoing.on('error', reject);
      outgoing.end(JSON.stringify(slow.input));
    });
    assert.deepEqual(response, { status: 409, value: { ok: false, code: 'starter_checkout_request_stale' } });
    assert.deepEqual(slow.writes, []);
  } finally { server.close(); }
});

test('an incomplete order can be abandoned to start over', async () => {
  const host = continuation(order({ completed: false }));
  assert.deepEqual(await host.call('abandon'), { ok: true, value: { abandoned: true, orderRef: orderId } });
  assert.deepEqual(host.log, ['connect', 'lock', 'lookup', 'meter', 'integrity', 'initial', 'age', 'predicate', 'cancel', 'unlock', 'release']);
  assert.deepEqual(host.args.age, [orderId, checkoutIncompleteAbandonMs]);
  assert.deepEqual(host.args.cancel!.slice(0, 3), [`${derived(guest)}:start-over`, orderId, 'checkout_started_over']);
  assert.ok(!host.log.includes('issue'));
});

test('a dispatched attempt makes the order not abandonable', async () => {
  for (const [current, code] of [['pending_payment', 'starter_checkout_not_abandonable'], ['paid', 'starter_checkout_paid'],
    ['fulfillment_pending', 'starter_checkout_paid'], ['fulfilled', 'starter_checkout_paid'],
    ['cancelled', 'starter_checkout_not_payable']] as const) {
    for (const cancel of [{ cancelled: false },
      Object.assign(new Error('commerce_checkout_compensation_renewal_order_unsupported'), { code: '22023' }),
      Object.assign(new Error('fulfillment_purchase_reservation_idempotency_conflict'), { code: '23505' })]) {
      const host = continuation(order(), { cancel, current: { status: current } });
      assert.deepEqual(await host.call('abandon'), { ok: false, code });
      assert.deepEqual(host.log.slice(-4), ['cancel', 'reread', 'unlock', 'release']);
    }
  }
});

test('a concurrent aggregate change is transient and asks for a repeat', async () => {
  const host = continuation(order(), { cancel: Object.assign(new Error('commerce_checkout_compensation_aggregate_changed'), { code: '55000' }) });
  assert.deepEqual(await host.call('abandon'), { ok: false, code: 'starter_purchase_unavailable' });
  assert.deepEqual(host.log.slice(-3), ['cancel', 'unlock', 'release']);
});

test('the safety predicate refuses before the compensation port', async () => {
  for (const [status, code] of [['pending_payment', 'starter_checkout_not_abandonable'], ['paid', 'starter_checkout_paid'],
    ['fulfillment_pending', 'starter_checkout_paid'], ['fulfilled', 'starter_checkout_paid'],
    ['cancelled', 'starter_checkout_not_payable']] as const) {
    // A capture that lands before the predicate makes it false; the re-read names the order's state.
    const host = continuation(order(), { safe: false, current: { status } });
    assert.deepEqual(await host.call('abandon'), { ok: false, code });
    assert.deepEqual(host.log.slice(-4), ['predicate', 'reread', 'unlock', 'release']);
  }
});

test('abandon answers without a cancel for no, paid, closed or limited orders', async () => {
  const none = continuation(undefined);
  assert.deepEqual(await none.call('abandon'), { ok: true, value: { abandoned: false } });
  assert.ok(!none.log.includes('meter'));
  for (const status of ['paid', 'fulfillment_pending', 'fulfilled']) {
    assert.deepEqual(await continuation(order({ status })).call('abandon'), { ok: false, code: 'starter_checkout_paid' });
  }
  assert.deepEqual(await continuation(order({ status: 'cancelled' })).call('abandon'),
    { ok: true, value: { abandoned: false, orderRef: orderId, status: 'cancelled' } });
  const limited = continuation(order(), { admitted: false });
  assert.deepEqual(await limited.call('abandon'), { ok: false, code: 'starter_attempt_limited' });
  assert.ok(!limited.log.includes('integrity') && !limited.log.includes('cancel'));
});

test('checkout.read with a recovery token treats fulfillment_pending and fulfilled orders as paid', async () => {
  const recoveryToken = 'rcv_' + 'a'.repeat(43);
  for (const status of ['fulfillment_pending', 'fulfilled'] as const) {
    // Direct inspect path when the order has already moved past paid.
    const directDb = {
      async query(sql: string, params: unknown[]) {
        if (sql.includes('FROM public.subscription_activations')) {
          assert.deepEqual(params, [orderId]);
          return { rows: [] }; // No outstanding subscription activation on this paid order.
        }
        if (sql.includes('initial_checkout')) return { rows: [{ initial_checkout: true }] };
        throw new Error(`unexpected statement: ${sql}`);
      },
    } as unknown as Pool;
    const directRecovery = {
      tokens: {
        async inspect() {
          return { tokenState: 'order_not_recoverable', status, orderId, clientId: signedIn.customerRef! };
        },
      },
    };
    const directActions = composePurchaseCapabilities(directDb, {} as never, async () => ({ allowed: true }), directRecovery as never,
      { predecessors: unavailable });
    assert.deepEqual(
      await directActions['checkout.read']!({ token: recoveryToken }, { config, actor: guest, commandKey }),
      { ok: true, value: { status: 'paid', orderRef: orderId } },
    );

    // Concurrent transition between initial inspect() (pending_payment) and authorizedOrder() (no pending row).
    let inspectCalls = 0;
    const raceDb = {
      async query(sql: string, params: unknown[]) {
        if (sql.includes('FROM public.subscription_activations')) {
          assert.deepEqual(params, [orderId]);
          return { rows: [] }; // No outstanding subscription activation on this paid order.
        }
        if (sql.includes('initial_checkout')) return { rows: [{ initial_checkout: true }] };
        if (sql.includes('FROM public.commerce_orders')) return { rows: [] };
        throw new Error(`unexpected statement: ${sql}`);
      },
    } as unknown as Pool;
    const raceRecovery = {
      tokens: {
        async inspect() {
          inspectCalls += 1;
          return inspectCalls === 1
            ? { tokenState: 'active', status: 'pending_payment', orderId, clientId: signedIn.customerRef! }
            : { tokenState: 'order_not_recoverable', status, orderId, clientId: signedIn.customerRef! };
        },
        async validate() { return null; },
      },
    };
    const raceActions = composePurchaseCapabilities(raceDb, {} as never, async () => ({ allowed: true }), raceRecovery as never,
      { predecessors: unavailable });
    assert.deepEqual(
      await raceActions['checkout.read']!({ token: recoveryToken, orderRef: orderId }, { config, actor: guest, commandKey }),
      { ok: true, value: { status: 'paid', orderRef: orderId } },
    );
    assert.equal(inspectCalls, 2);
  }
});

test('an incomplete order younger than the stall bound is in progress for abandon', async () => {
  assert.equal(checkoutIncompleteAbandonMs, 60_000);
  const host = continuation(order({ completed: false }), { young: true });
  assert.deepEqual(await host.call('abandon'), { ok: false, code: 'starter_checkout_in_progress' });
  assert.ok(host.log.includes('age') && !host.log.includes('predicate') && !host.log.includes('cancel'));
  // A complete order never waits for the bound.
  const complete = continuation(order(), { young: true });
  assert.deepEqual(await complete.call('abandon'), { ok: true, value: { abandoned: true, orderRef: orderId } });
  assert.ok(!complete.log.includes('age'));
});

test('a missing runtime entry answers unavailable without a cancel and releases the key lock', async () => {
  const host = continuation(order(), { predicate: Object.assign(new Error('function does not exist'), { code: '42883' }) });
  assert.deepEqual(await host.call('abandon'), { ok: false, code: 'starter_purchase_unavailable' });
  assert.ok(host.log.includes('predicate') && !host.log.includes('cancel'));
  assert.deepEqual(host.log.slice(-2), ['unlock', 'release']);
});

test('checkout.create honors fulfillment_pending and fulfilled on exact replay, changed replay, and post-draft read', async () => {
  const canonicalDigest = (doc: unknown) => createHash('sha256').update(canonicalCatalogDraftJson(doc), 'utf8').digest('hex');
  const sku = config.offer.products[0]!.sku;
  const qty = config.offer.minUnits;
  const input = {
    locale: config.market.defaultLocale, email: 'buyer@example.test', configuration: config.id, country: config.market.country,
    termsAccepted: true, termsRevision: config.legal.revision, firstName: 'Example', lastName: 'Buyer', phone: '00000',
    line1: '1 Example Lane', city: 'Example', postalCode: '00000',
    cart: { schemaVersion: 1, configuration: config.id, mode: 'one_time', cadenceDays: null, lines: [{ sku, quantity: qty }] },
  };
  const key = derived(guest);
  const scope = {
    schemaVersion: 1, ownerNamespace: `starter-demo:${config.id}`, clientId: signedIn.customerRef!,
    lane: 'starter-checkout', requestKey: key, acceptanceTokenDigest: null,
  };
  const exactSubmitDigest = canonicalDigest(['catalog.checkout-submit.v1', scope, { ...input, email: input.email }]);
  const starterRequest = canonicalDigest({
    mode: 'one_time', cadenceDays: null, lines: [{ sku, quantity: qty }], promoCodes: [], pricingPolicy,
    checkout: {
      configuration: input.configuration, country: input.country, termsRevision: input.termsRevision,
      firstName: input.firstName, lastName: input.lastName, phone: input.phone,
      line1: input.line1, line2: null, city: input.city, postalCode: input.postalCode,
      email: input.email, purchaser: null,
    },
  });
  const snapshot = {
    quote: {
      taxIncluded: true, currency: config.market.currency,
      subtotalGross: { amountMinor: 1000, currency: config.market.currency },
      discountTotalGross: { amountMinor: 0, currency: config.market.currency },
      totalGross: { amountMinor: 1000, currency: config.market.currency },
      taxTotal: { amountMinor: 0, currency: config.market.currency },
      lines: [{ sku, quantity: qty, unitPriceGross: { amountMinor: 1000, currency: config.market.currency },
        lineSubtotalGross: { amountMinor: 1000, currency: config.market.currency } }],
      context: { mode: 'one_time', cadenceDays: null, starterRequest },
    },
  };

  for (const status of ['fulfillment_pending', 'fulfilled'] as const) {
    const stored = order({ status, completed: true, submit: { submitDigest: exactSubmitDigest, acceptanceTokenDigest: null } });
    let issuedTokens = 0;
    const makeCreateHost = (row: Stored & { snapshot: unknown; created_at?: string }) => {
      const query = async (sql: string) => {
        if (sql.includes('pg_advisory_lock') || sql.includes('pg_advisory_unlock')) return { rows: [] };
        // A replay reads the time only to judge a review's expiry. It is never priced again.
        if (sql.includes('AS as_of')) return { rows: [{ as_of: new Date().toISOString() }] };
        if (sql.includes('commerce_order_draft_receipts')) return { rows: [row] };
        if (sql.includes('FROM public.subscription_activations')) return { rows: [] };
        if (sql.includes('catalog_admission_replay_order_draft')) return { rows: [] };
        if (sql.includes('initial_checkout')) return { rows: [{ initial_checkout: true }] };
        if (sql.includes('FROM public.commerce_orders')) return { rows: [{ ...row, created_at: row.created_at ?? '2030-01-01T00:00:00.000Z' }] };
        if (sql.includes('FROM public.commerce_order_items')) return { rows: [{ id: '00000000-0000-4000-8000-000000000010', sku_id: '00000000-0000-4000-8000-000000000011', quantity: qty }] };
        if (sql.includes('commerce_register_order_destination')) return { rows: [{ result: { replayed: true }, response: { replayed: true } }] };
        if (sql.includes('fulfillment_record_stock_current')) return { rows: [{ response: { replayed: true, readBack: true } }] };
        if (sql.includes('fulfillment_reserve_purchase_order')) return { rows: [{ result: { replayed: true, reservationId: '00000000-0000-4000-8000-000000000012' } }] };
        if (sql.includes('commerce_payment_control_open_intent') || sql.includes('commerce_open_settlement_intent') || sql.includes('settlement_intents')) return { rows: [{ result: { replayed: true, intent_id: '00000000-0000-4000-8000-000000000013' } }] };
        throw new Error(`unexpected statement: ${sql}`);
      };
      const db = { query, async connect() { return { query, release() {} }; } } as unknown as Pool;
      const recovery = { tokens: { async issue() { issuedTokens += 1; return '00000000-0000-4000-8000-000000000009'; } }, async deliver() {} };
      const noopPredecessors: AcquisitionPredecessors = {
        eligibility() { throw new Error('eligibility must not run'); },
        checkout() { return { createOrderDraft() { throw new Error('draft must not run'); } } as never; },
      };
      return composePurchaseCapabilities(db, {} as never, async () => ({ allowed: true }), recovery as never, { predecessors: noopPredecessors })['checkout.create']!;
    };

    // 1. Exact-payload replay of a completed draft (line 366).
    const exactAction = makeCreateHost({ ...stored, snapshot });
    assert.deepEqual(
      await exactAction(input, { config, actor: guest, commandKey }),
      { ok: true, value: presented(stored), replayed: true },
    );
    assert.equal(issuedTokens, 0);

    // 2. Changed-payload replay under continuable key (line 297).
    assert.deepEqual(
      await exactAction({ ...input, line1: '2 Different Lane' }, { config, actor: guest, commandKey }),
      { ok: false, code: 'starter_checkout_paid' },
    );

    // 3. Post-draft read on an incomplete draft that already settled past paid (line 477).
    const incomplete = order({ status, completed: false, submit: { submitDigest: exactSubmitDigest, acceptanceTokenDigest: null } });
    const postDraftAction = makeCreateHost({ ...incomplete, snapshot });
    assert.deepEqual(
      await postDraftAction(input, { config, actor: guest, commandKey }),
      { ok: true, value: presented(incomplete), replayed: true },
    );
    assert.equal(issuedTokens, 0);
  }
});
