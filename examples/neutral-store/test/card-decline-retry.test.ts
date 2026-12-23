// A declined card checkout is not a dead end: a reload or resume hands back the order's one
// provider attempt, which still takes another card. No second provider attempt is ever opened.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { PostgresProviderPaymentRail } from '@openlup/platform/payments';
import { readActiveCardHandoff } from '../host/purchase-composition.ts';
import { hasOriginalCardReview } from '../host/acquisition-predecessors.ts';
import { ROSCA_DISCLOSURE_VERSION_PREFIX } from '../shared/rosca-disclosure.ts';

const orderId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const intentId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const clientId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const attemptId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const amountMinor = 4200, currency = 'EUR';

type Stored = { intentStatus: string; attemptStatus: string; settlementStatus?: string; captureReviewRequired?: boolean };
type Observed = { kind: string; handoff?: boolean };

/** A rail over one stored attempt and one provider reading of its intent. */
function rail(stored: Stored, observed: Observed) {
  const executed: unknown[] = [];
  const readbacks: string[] = [];
  const port = {
    provider: 'card-provider', mode: 'test' as const,
    adapter: {
      capabilities: { readback: 'supported' },
      readbackPort: {
        async readPayment(input: { identity: { providerPaymentRef: string }; purpose: string }) {
          readbacks.push(`${input.identity.providerPaymentRef}:${input.purpose}`);
          return { identity: input.identity, kind: observed.kind, observedMoney: { amountMinor, currency },
            ...(observed.handoff ? { handoff: { kind: 'client-confirmed', payload: 'pi_one_secret' } } : {}) };
        },
      },
    },
    async readAttempt(id: string) {
      if (id !== intentId) return null;
      return { orderId, intentStatus: stored.intentStatus, settlementStatus: stored.settlementStatus ?? 'open', amountMinor, currency,
        captureReviewRequired: stored.captureReviewRequired ?? false,
        requestPayload: { orderRef: orderId, clientId, purpose: 'initial', orderMode: 'one_time', methodSelection: { family: 'card' } },
        responsePayload: {},
        paymentAttempt: { id: attemptId, paymentIntentId: intentId, paymentId: intentId, provider: 'card-provider', status: stored.attemptStatus,
          providerAttemptId: 'pi_one', providerSessionId: null, idempotencyKey: `key:${attemptId}` } };
    },
    async execute(request: unknown) { executed.push(request); throw new Error('a second provider attempt must never be opened'); },
  };
  return { port: port as unknown as PostgresProviderPaymentRail, executed, readbacks };
}

/** The intent lookup and the platform capture-review predicate; `review` stands for its answer. */
function database(review = false) {
  const queries: Array<{ sql: string; values: unknown[] }> = [];
  return {
    queries,
    db: { async query(sql: string, values: unknown[]) {
      queries.push({ sql, values });
      if (sql.includes('payment_provider_capture_requires_review')) return { rows: [{ review }] };
      if (sql.includes('commerce_settlement_intents')) return { rows: [{ id: intentId }] };
      return { rows: [] };
    } } as unknown as Parameters<typeof readActiveCardHandoff>[0],
  };
}

const declined: Stored = { intentStatus: 'failed', attemptStatus: 'failed' };
const handoff = { kind: 'client-confirmed', clientSecret: 'pi_one_secret', attemptRef: attemptId };

test('a recorded decline hands back the same provider attempt on every reload, and opens no other', async () => {
  const { port, executed, readbacks } = rail(declined, { kind: 'failed', handoff: true });
  const { db, queries } = database();
  for (let reload = 0; reload < 2; reload++) {
    assert.deepEqual(await readActiveCardHandoff(db, port, orderId, clientId, amountMinor, currency, undefined, 'card-provider'), handoff);
  }
  assert.deepEqual(readbacks, ['pi_one:active_checkout', 'pi_one:active_checkout']);
  assert.equal(executed.length, 0);
  assert.deepEqual(queries.filter(query => query.sql.includes('payment_provider_capture_requires_review')).map(query => query.values),
    [[intentId], [intentId]]);
});

test('original card review requires the frozen subscription disclosure and both matching revisions', () => {
  const accepted = (context: unknown, taxIncluded = true) => hasOriginalCardReview(
    { quote: { context, taxIncluded } } as Parameters<typeof hasOriginalCardReview>[0]);
  const schedule = 'a'.repeat(64);
  const termsDisclosure = { disclosureVersion: `${ROSCA_DISCLOSURE_VERSION_PREFIX}:${schedule}:v1`,
    renderedDisclosure: 'Original terms', acceptedAt: '2026-01-01T10:00:00Z', pricingMode: 'gross_fixed' };
  const reviewed = { mode: 'subscription', termsDisclosure, renewalScheduleRevision: schedule, renewalLegalRevision: 'v1' };
  assert.equal(accepted({ mode: 'one_time' }), true);
  assert.equal(accepted(reviewed), true);
  assert.equal(accepted(reviewed, false), false);
  assert.equal(accepted({ ...reviewed, termsDisclosure: { ...termsDisclosure, pricingMode: 'net_fixed' } }, false), true);
  for (const context of [undefined, {}, { ...reviewed, mode: 'unknown' }, { ...reviewed, termsDisclosure: null },
    { ...reviewed, termsDisclosure: { ...termsDisclosure, renderedDisclosure: ' ' } },
    { ...reviewed, termsDisclosure: { ...termsDisclosure, acceptedAt: 'invalid' } },
    { ...reviewed, renewalScheduleRevision: undefined }, { ...reviewed, renewalLegalRevision: 'v2' }]) {
    assert.equal(accepted(context), false);
  }
});

test('an untouched active attempt keeps its own handoff, and the sandbox rail has none', async () => {
  const { port, readbacks } = rail({ intentStatus: 'requires_action', attemptStatus: 'requires_action' }, { kind: 'pending', handoff: true });
  assert.deepEqual(await readActiveCardHandoff(database().db, port, orderId, clientId, amountMinor, currency, intentId, 'card-provider'), handoff);
  assert.deepEqual(readbacks, ['pi_one:active_checkout']);

  const sandbox = database();
  assert.equal(await readActiveCardHandoff(sandbox.db, undefined, orderId, clientId, amountMinor, currency, undefined, 'sandbox'), undefined);
  assert.equal(sandbox.queries.length, 0);
});

test('nothing is handed back when the provider no longer offers the intent or the order can no longer be paid by it', async () => {
  const other = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
  for (const [name, stored, observed, review, caller] of [
    ['provider reads the decline without a handoff', declined, { kind: 'failed' }, false, clientId],
    ['provider reads a live attempt as failed', { intentStatus: 'processing', attemptStatus: 'processing' }, { kind: 'failed', handoff: true }, false, clientId],
    ['a capture would be held for review (closed or expired order)', declined, { kind: 'failed', handoff: true }, true, clientId],
    ['another client', declined, { kind: 'failed', handoff: true }, false, other],
    ['settled settlement', { ...declined, settlementStatus: 'settled' }, { kind: 'failed', handoff: true }, false, clientId],
    ['cancelled settlement', { ...declined, settlementStatus: 'cancelled' }, { kind: 'failed', handoff: true }, false, clientId],
    ['capture already under review', { ...declined, captureReviewRequired: true }, { kind: 'failed', handoff: true }, false, clientId],
    ['decline recorded on the intent only', { intentStatus: 'failed', attemptStatus: 'processing' }, { kind: 'failed', handoff: true }, false, clientId],
    ['paid', { intentStatus: 'succeeded', attemptStatus: 'succeeded' }, { kind: 'succeeded', handoff: true }, false, clientId],
  ] as const) {
    const setup = rail(stored, observed);
    assert.equal(await readActiveCardHandoff(database(review).db, setup.port, orderId, caller, amountMinor, currency, undefined, 'card-provider'),
      undefined, name);
    assert.equal(setup.executed.length, 0, name);
  }
});
