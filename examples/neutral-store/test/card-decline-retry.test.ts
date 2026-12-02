// A declined card checkout is not a dead end: the next handoff for the same unpaid order is a
// fresh attempt on the same settlement intent, never the declined attempt's secret.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { PostgresProviderPaymentRail } from '@openlup/platform/payments';
import { readActiveCardHandoff } from '../host/purchase-composition.ts';

const orderId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const intentId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const clientId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const declinedId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const renewedId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const amountMinor = 4200, currency = 'EUR';

type Attempt = { id: string; status: string; providerAttemptId: string | null; mode: 'one_time' | 'subscription_cycle' };

/** A rail whose stored attempt follows what `execute` prepared, as the attempt store does. */
function rail(start: Attempt | null, options: { intentStatus?: string; purpose?: string } = {}) {
  let active = start;
  let intentStatus = options.intentStatus ?? (start?.status === 'failed' ? 'failed' : 'processing');
  const executed: Array<Record<string, unknown>> = [];
  const readbacks: string[] = [];
  const port = {
    provider: 'stripe', mode: 'test' as const,
    adapter: {
      capabilities: { readback: 'supported' },
      readbackPort: {
        async readPayment(input: { identity: { providerPaymentRef: string } }) {
          readbacks.push(input.identity.providerPaymentRef);
          return { kind: 'pending', observedMoney: { amountMinor, currency },
            handoff: { kind: 'client-confirmed', payload: `${input.identity.providerPaymentRef}_secret` } };
        },
      },
    },
    async readAttempt(id: string) {
      if (id !== intentId || !active) return null;
      return { orderId, intentStatus, settlementStatus: 'open', amountMinor, currency,
        requestPayload: { orderRef: orderId, clientId, purpose: options.purpose ?? 'initial', orderMode: active.mode,
          saveForFutureUse: active.mode === 'subscription_cycle', methodSelection: { family: 'card' } },
        responsePayload: {},
        paymentAttempt: { id: active.id, paymentIntentId: intentId, paymentId: intentId, provider: 'stripe', status: active.status,
          providerAttemptId: active.providerAttemptId, providerSessionId: null, idempotencyKey: `key:${active.id}` } };
    },
    async execute(request: Record<string, unknown>) {
      executed.push(request);
      active = { id: renewedId, status: 'requires_action', providerAttemptId: 'pi_renewed', mode: active!.mode };
      intentStatus = 'processing';
      return { execution: { handoff: { kind: 'client-confirmed', payload: 'pi_renewed_secret' } },
        attempt: { paymentAttemptId: renewedId, status: 'requires_action', replayed: false, providerAttemptId: 'pi_renewed' } };
    },
  };
  return { port: port as unknown as PostgresProviderPaymentRail, executed, readbacks };
}

/** The order row the renewal guard reads; `renewable` stands for the SQL predicate's answer. */
function database(renewable = true) {
  const queries: Array<{ sql: string; values: unknown[] }> = [];
  return {
    queries,
    db: { async query(sql: string, values: unknown[]) {
      queries.push({ sql, values });
      if (sql.includes('commerce_settlement_intents')) return { rows: [{ id: intentId }] };
      if (sql.includes('commerce_orders')) return { rows: [{ renewable }] };
      return { rows: [] };
    } } as unknown as Parameters<typeof readActiveCardHandoff>[0],
  };
}

const declined = (mode: Attempt['mode'] = 'one_time'): Attempt => ({ id: declinedId, status: 'failed', providerAttemptId: 'pi_declined', mode });

test('a recorded decline opens a fresh card attempt on the same intent, and its repeat reads that attempt back', async () => {
  const { port, executed, readbacks } = rail(declined());
  const { db, queries } = database();
  const first = await readActiveCardHandoff(db, port, orderId, amountMinor, currency, undefined, 'stripe');
  assert.deepEqual(first, { kind: 'client-confirmed', clientSecret: 'pi_renewed_secret', attemptRef: renewedId });
  assert.equal(executed.length, 1);
  assert.deepEqual({ ...executed[0], fingerprint: undefined }, {
    attemptRef: `card-retry:${declinedId}`, intentRef: intentId, fingerprint: undefined, providerIdempotencyKey: `card-retry:${declinedId}`,
    money: { amountMinor, currency }, mode: 'test', purpose: 'initial', orderMode: 'one_time', orderRef: orderId, clientId,
    methodSelection: { family: 'card' } });
  assert.deepEqual(readbacks, [], 'the declined attempt is never read back for its secret');
  assert.deepEqual(queries.find(query => query.sql.includes('commerce_orders'))?.values, [orderId, clientId, false]);

  // The same resume again: the renewed attempt is active, so it is read back and nothing new is executed.
  const repeat = await readActiveCardHandoff(db, port, orderId, amountMinor, currency, undefined, 'stripe');
  assert.deepEqual(repeat, { kind: 'client-confirmed', clientSecret: 'pi_renewed_secret', attemptRef: renewedId });
  assert.equal(executed.length, 1);
  assert.deepEqual(readbacks, ['pi_renewed']);
});

test('a declined subscription checkout renews with the consent its first attempt carried', async () => {
  const { port, executed } = rail(declined('subscription_cycle'));
  const { db, queries } = database();
  const handoff = await readActiveCardHandoff(db, port, orderId, amountMinor, currency, intentId, 'stripe');
  assert.equal(handoff?.attemptRef, renewedId);
  assert.equal(executed[0]!.orderMode, 'subscription_cycle');
  assert.equal(executed[0]!.saveForFutureUse, true);
  assert.deepEqual(queries.at(-1)!.values, [orderId, clientId, true]);
});

test('no renewal for an order that is no longer renewable or an attempt that was not the initial card checkout', async () => {
  for (const [name, setup, renewable] of [
    ['order closed or activation gone', rail(declined()), false],
    ['not an initial checkout attempt', rail(declined(), { purpose: 'renewal-unattended' }), true],
    ['intent not failed yet', rail(declined(), { intentStatus: 'processing' }), true],
  ] as const) {
    const { db } = database(renewable);
    assert.equal(await readActiveCardHandoff(db, setup.port, orderId, amountMinor, currency, undefined, 'stripe'), undefined, name);
    assert.equal(setup.executed.length, 0, name);
    assert.deepEqual(setup.readbacks, [], name);
  }
});

test('an untouched active attempt keeps its own handoff, and the sandbox rail has none', async () => {
  const { port, executed, readbacks } = rail({ id: renewedId, status: 'requires_action', providerAttemptId: 'pi_live', mode: 'one_time' });
  const { db } = database();
  assert.deepEqual(await readActiveCardHandoff(db, port, orderId, amountMinor, currency, undefined, 'stripe'),
    { kind: 'client-confirmed', clientSecret: 'pi_live_secret', attemptRef: renewedId });
  assert.equal(executed.length, 0);
  assert.deepEqual(readbacks, ['pi_live']);

  const sandbox = database();
  assert.equal(await readActiveCardHandoff(sandbox.db, undefined, orderId, amountMinor, currency, undefined, 'sandbox'), undefined);
  assert.equal(sandbox.queries.length, 0);
});
