import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assertConfig } from '../shared/config.ts';
import { configurations } from '../owned/store.config.ts';

for (const original of Object.values(configurations)) {
  test(`${original.id}: optional support contact is validated by shared configuration admission`, () => {
    const config = structuredClone(original);
    assert.doesNotThrow(() => assertConfig(config));
    config.supportEmail = 'support@example.test';
    assert.doesNotThrow(() => assertConfig(config));
    for (const value of ['', ' support@example.test', 'support@example.test\n',
      'mailto:support@example.test', '<b>support@example.test</b>', 'support@',
      'support@example.test?body=hello', 'x'.repeat(255) + '@example.test', 42, null]) {
      Object.assign(config, { supportEmail: value });
      assert.throws(() => assertConfig(config), /starter_support_email_invalid/);
    }
  });
}

test('a failed ownership read cannot silently continue or filter by a different clock', async () => {
  const { readExceptions } = await import('../host/support-exceptions.ts');
  const id = '11111111-1111-4111-8111-111111111111', due = new Date('2026-08-03T11:00:00Z');
  const source = { reference: 'stock:' + id, kind: 'stock', team: 'fulfillment', priority: 'P2',
    orderId: null, customerId: id, subscriptionId: id, action: 'inspect_customer', witness: id,
    due, deadline: due, evidence: new Date('2026-08-03T07:00:00Z') };
  const db = { async query(sql: string) {
    if (sql.includes('support_assignment_staff')) throw new Error('unavailable');
    return { rows: [source] };
  } } as unknown as import('pg').Pool;
  const page = await readExceptions(db, {}, 'shop', id);
  assert.deepEqual(page?.items[0]?.assignment, { status: 'unknown', reason: 'unavailable' });
  assert.equal(page?.items[0]?.orderId, null);
  const dueAt = due.toISOString();
  await assert.rejects(readExceptions(db, { after: { dueAt, reference: source.reference } }, 'shop', id), /support_queue_unavailable/);
  await assert.rejects(readExceptions(db, { dueThrough: dueAt }, 'shop', id), /support_queue_unavailable/);
  const after = { dueAt, reference: source.reference, order: 'source' as const };
  assert.deepEqual((await readExceptions(db, { after }, 'shop', id))?.items[0]?.assignment, { status: 'unknown', reason: 'unavailable' });
  await assert.rejects(readExceptions(db, { after, dueThrough: dueAt }, 'shop', id), /support_queue_unavailable/);
});

test('shipment support accepts a topic and exact cycle, never an agreement edit or a staff instruction', async () => {
  const { customerSupportInput, describeRequest, operatorSupportInput, supportResult } = await import('../shared/support.ts');
  const subscriptionId = '12345678-1234-4567-89ab-123456789abc', nextCycleAt = '2027-01-01T10:00:00.123456+00:00';
  const request = { action: 'shipment', subscriptionId, nextCycleAt, topic: 'item' };
  for (const topic of ['item', 'quantity', 'cadence', 'date', 'address']) {
    assert.ok(customerSupportInput.safeParse({ ...request, topic }).success);
  }
  for (const change of [{ nextCycleAt: null }, { nextCycleAt: '2027-01-01T10:00:00.1234567Z' },
    { topic: 'billing' }, { quantity: 3 }, { status: 'forwarded' }, { orderRef: subscriptionId }]) {
    assert.equal(customerSupportInput.safeParse({ ...request, ...change }).success, false);
  }
  const requestId = '11111111-1111-4111-8111-111111111111';
  assert.equal(operatorSupportInput.safeParse({ action: 'forwarded', requestId, quantity: 3 }).success, false);
  const row = { requestId, entityId: subscriptionId, kind: 'shipment', topic: 'item', nextCycleAt,
    requestedAt: '2026-12-01T12:00:00Z', status: 'forwarded', actor: 'operator' };
  const [receipt] = supportResult.parse({ next: null, requests: [row] }).requests;
  assert.match(describeRequest(receipt!, false), /buyer must review and confirm any change separately/);
  assert.match(describeRequest(receipt!, true), /osobnego potwierdzenia przez klienta/);
  for (const change of [{ nextCycleAt: undefined }, { topic: undefined }, { operatorId: requestId }, { invoiceOrderRef: subscriptionId }]) {
    assert.equal(supportResult.safeParse({ next: null, requests: [{ ...row, ...change }] }).success, false);
  }
});

test('only a forwarded date request carries a suggestion and its slide requires a buyer revision', async () => {
  const { customerSupportInput, describeRequest, operatorSupportInput, supportResult } = await import('../shared/support.ts');
  const { lifecycleInput } = await import('../shared/account-operation-schemas.ts');
  const requestId = '11111111-1111-4111-8111-111111111111', subscriptionRef = '12345678-1234-4567-89ab-123456789abc';
  const suggestedAt = '2027-01-08T12:00:00.000Z', nextCycleAt = '2027-01-01T10:00:00.123456+00:00';
  const forward = { action: 'forwarded', requestId, suggestedAt };
  assert.ok(operatorSupportInput.safeParse(forward).success);
  assert.ok(!operatorSupportInput.safeParse({ ...forward, action: 'declined' }).success);
  assert.ok(!operatorSupportInput.safeParse({ ...forward, suggestedAt: '2027-01-08' }).success);
  assert.ok(!customerSupportInput.safeParse({ action: 'shipment', subscriptionId: subscriptionRef, nextCycleAt,
    topic: 'date', suggestedAt }).success);
  const receipt = { requestId, entityId: subscriptionRef, kind: 'shipment', topic: 'date', nextCycleAt,
    suggestedAt, requestedAt: '2026-12-01T12:00:00Z', status: 'forwarded', actor: 'operator' };
  assert.ok(describeRequest(supportResult.parse({ next: null, requests: [receipt] }).requests[0]!, false).includes(suggestedAt));
  for (const change of [{ topic: 'item' }, { status: 'pending' }, { status: 'declined' }])
    assert.ok(!supportResult.safeParse({ next: null, requests: [{ ...receipt, ...change }] }).success);
  const input = { action: 'slide', subscriptionRef, newNextCycleAt: suggestedAt };
  assert.ok(lifecycleInput.safeParse(input).success);
  const slide = { ...input, shipmentRequestId: requestId };
  assert.ok(!lifecycleInput.safeParse(slide).success);
  const reviewed = { ...slide, careRevision: 'a'.repeat(64) };
  assert.ok(lifecycleInput.safeParse(reviewed).success);
  assert.ok(!lifecycleInput.safeParse({ ...reviewed, action: 'skip' }).success);
});

test('agreement review keeps the same date scope on reads and decisions, without buyer consent', async () => {
  const { operatorSupportInput } = await import('../shared/support.ts');
  const dateFor = '12345678-1234-4567-89ab-123456789abc', requestId = '11111111-1111-4111-8111-111111111111';
  for (const action of ['list', 'declined', 'forwarded']) {
    assert.ok(operatorSupportInput.safeParse({ action, dateFor, requestId }).success);
    assert.ok(!operatorSupportInput.safeParse({ action, dateFor, requestId, confirmed: true }).success);
  }
  assert.ok(!operatorSupportInput.safeParse({ action: 'list', dateFor: 'all' }).success);
});

test('a scoped recovery link requires the order, agreement and attempt that the operator reviewed', async () => {
  const { dunningListInput, recoveryInput } = await import('../shared/operator-operation-schemas.ts');
  const id = '12345678-1234-4567-89ab-123456789abc';
  assert.ok(dunningListInput.safeParse({ supportFor: id }).success);
  const legacy = { customerRef: id, caseRef: id, locale: 'en' };
  const renewal = { operationId: id, subscriptionId: id, orderId: id, expectedAttempt: 1 };
  assert.ok(recoveryInput.safeParse(legacy).success);
  assert.ok(recoveryInput.safeParse({ ...legacy, renewal }).success);
  for (const field of Object.keys(renewal)) {
    assert.ok(!recoveryInput.safeParse({ ...legacy, renewal: { ...renewal, [field]: undefined } }).success);
  }
});
