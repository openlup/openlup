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
});
