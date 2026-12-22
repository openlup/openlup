import { test } from 'node:test';
import assert from 'node:assert/strict';
import { labelCandidates, readLabelBatch } from '../client/admin/LabelBatch.ts';
import type { LabelReference, LabelReadResult } from '../client/admin/admin-extensions.ts';
import { configuredLocales } from '../shared/locales.ts';
import { actionPath } from '../shared/action-path.ts';

test('review current labels, skip changed parcels and retry only explicitly safe reads after another check', async t => {
  const locale = configuredLocales[0]!;
  const signal = new AbortController().signal;
  const ids = ['success', 'replacement', 'relabel', 'handed-over', 'missing', 'unsupported', 'ambiguous', 'temporary', 'changed-before-retry'];
  const candidates = labelCandidates([
    ...[...ids, 'success'].map(orderId => ({ orderId, fulfillmentStatus: 'label_created' as const })),
    { orderId: 'old', fulfillmentStatus: 'cancelled' },
  ]);
  assert.deepEqual(candidates.map(row => row.orderId), ids);
  let round = 0;
  const reads: string[] = [];
  t.mock.method(globalThis, 'fetch', async (path: string, init: RequestInit) => {
    const { orderRef } = JSON.parse(String(init.body));
    assert.equal(path, actionPath('operator.shipment'));
    assert.deepEqual(JSON.parse(String(init.body)), { orderRef, locale });
    reads.push(orderRef);
    if (round && orderRef === 'missing') return Response.json({ ok: false, code: 'starter_shipment_not_found' });
    const replaced = round && orderRef === 'replacement' || round === 2 && orderRef === 'changed-before-retry';
    return Response.json({ ok: true, value: { order: {
      orderId: orderRef, id: replaced ? 'new' : 'parcel', status: round && orderRef === 'handed-over' ? 'handed_over' : 'label_created',
      latestOperation: { id: round && orderRef === 'relabel' ? 'new' : 'label', type: 'label_created', payload: { labelUrl: 'private' } },
    } } });
  });
  const calls: LabelReference[] = [];
  async function retrieve(reference: LabelReference): Promise<LabelReadResult> {
    calls.push(reference);
    if (reference.orderId === 'ambiguous') throw new Error('unknown');
    if (reference.orderId === 'unsupported') return 'unavailable';
    return reference.orderId === 'success' || round === 2 ? 'retrieved' : 'retryable';
  }
  const reviewed = await readLabelBatch(candidates, locale, retrieve, signal);
  assert.ok(reviewed);
  assert.ok(reviewed.every(row => row.status === 'ready'));
  assert.equal(calls.length, 0);
  round++;
  const batch = await readLabelBatch(reviewed, locale, retrieve, signal);
  assert.ok(batch);
  assert.deepEqual(batch.map(row => row.status),
    ['retrieved', 'stale', 'stale', 'stale', 'stale', 'unavailable', 'unavailable', 'retryable', 'retryable']);
  assert.deepEqual(calls, ['success', 'unsupported', 'ambiguous', 'temporary', 'changed-before-retry']
    .map(orderId => ({ orderId, shipmentId: 'parcel', labelOperationId: 'label' })));
  round++;
  reads.length = 0;
  calls.length = 0;
  const retried = await readLabelBatch(batch, locale, retrieve, signal);
  assert.deepEqual(reads, ['temporary', 'changed-before-retry']);
  assert.deepEqual(calls.map(call => call.orderId), ['temporary']);
  assert.deepEqual(retried?.slice(0, -2), batch.slice(0, -2));
  assert.deepEqual(retried?.slice(-2).map(row => row.status), ['retrieved', 'stale']);
});

test('operator sign-out stops the whole label batch', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({ ok: false, code: 'operator_required' }));
  const rows = labelCandidates(['first', 'second'].map(orderId => ({ orderId, fulfillmentStatus: 'label_created' })));
  const retrieve = t.mock.fn(async () => 'retrieved' as const);
  assert.equal(await readLabelBatch(rows, configuredLocales[0]!, retrieve, new AbortController().signal), undefined);
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(retrieve.mock.callCount(), 0);
});
