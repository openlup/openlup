import assert from 'node:assert/strict';
import { test } from 'node:test';
import { benefitPreview } from '../client/pages/benefit.ts';
import { publicationWire } from '../shared/operator-catalogue-operation-schemas.ts';

test('promotion editor preserves UTC, drops inactive fields and rejects mismatched confirmations', () => {
  const fields = new FormData();
  const sample = { sku: 'A', quantity: 2 };
  for (const [name, value] of Object.entries({ ...sample, benefit: 'intro', change: 'schedule',
    validFrom: '2027-03-28T02:30', validTo: '2027-04-04T02:30', code: 'save', percent: 15, limit: 3 }))
    fields.set(name, String(value));
  const preview = benefitPreview(fields);
  assert.ok(preview.success);
  assert.deepEqual(preview.data, { ...sample, action: 'benefit-preview', benefit: 'intro', change: 'schedule',
    validFrom: '2027-03-28T02:30:00.000Z', validTo: '2027-04-04T02:30:00.000Z' });
  fields.set('benefit', 'coupon');
  const code = benefitPreview(fields);
  assert.ok(code.success);
  assert.deepEqual(code.data.coupon, { code: 'SAVE', percent: 15, limit: 3 });
  fields.set('limit', '0');
  assert.equal(benefitPreview(fields).success, false);
  fields.set('change', 'withdraw');
  const withdraw = benefitPreview(fields);
  assert.ok(withdraw.success);
  assert.deepEqual(withdraw.data, { ...sample, action: 'benefit-preview', benefit: 'coupon', change: 'withdraw' });
  const reviewKey = 'a'.repeat(64);
  const receipt = publicationWire({ ...withdraw.data, action: 'benefit-apply', reviewKey });
  const confirmed = { benefit: 'coupon', revision: 3, active: false, applied: true, reviewKey };
  assert.ok(receipt.safeParse(confirmed).success);
  assert.equal(receipt.safeParse({ ...confirmed, reviewKey: 'b'.repeat(64) }).success, false);
  assert.equal(receipt.safeParse({ ...confirmed, active: true }).success, false);
});
