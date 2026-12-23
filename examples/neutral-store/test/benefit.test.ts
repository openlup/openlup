import assert from 'node:assert/strict';
import { test } from 'node:test';
import { benefitPreview } from '../client/pages/benefit.ts';
import { reviewBenefit } from '../host/benefit.ts';
import { offerCapabilities } from '../host/offer-capabilities.ts';
import { configurations } from '../owned/store.config.ts';
import { benefitInput, publicationWire } from '../shared/operator-catalogue-operation-schemas.ts';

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

test('V2 and net profiles refuse scheduling before looking up or writing a promotion', async () => {
  const config = structuredClone(Object.values(configurations)[0]!);
  const context = { config, actor: { operatorRef: 'operator', customerRef: null }, commandKey: 'preview' };
  const sku = config.offer.products[0]!.sku;
  const cart = { schemaVersion: 1, configuration: config.id, mode: 'one_time', lines: [{ sku, quantity: 2 }] };
  config.quote.acquisition.enabled = true;
  for (const benefit of ['intro', 'coupon'] as const) {
    const input = benefitInput.parse({ action: 'benefit-preview', benefit, change: 'schedule', sku, quantity: 2,
      locale: config.market.defaultLocale, validFrom: '2099-01-01T00:00:00.000Z', validTo: '2099-02-01T00:00:00.000Z',
      ...(benefit === 'coupon' && { coupon: { code: 'SAVE', percent: 15, limit: 3 } }) });
    const check = () => offerCapabilities(config, { cart, benefit });
    const preview = () => reviewBenefit({ async query() { throw new Error('preview reached storage'); } },
      context, input, () => assert.fail('preview must not apply'));
    config.purchase.taxBasis = 'tax_inclusive';
    delete config.offer.purchaseSelectionVersion;
    assert.equal(check().operatorEdit.eligibility, 'eligible');
    await assert.rejects(preview(), /preview reached storage/);
    config.offer.purchaseSelectionVersion = 2;
    assert.equal(check().operatorEdit.reason, 'v2_scheduling_unavailable');
    assert.deepEqual(await preview(), { ok: false, code: 'starter_input_invalid' });
    delete config.offer.purchaseSelectionVersion;
    config.purchase.taxBasis = 'tax_exclusive';
    assert.equal(check().operatorEdit.reason, 'exclusive_tax');
    assert.deepEqual(await preview(), { ok: false, code: 'starter_input_invalid' });
  }
});
