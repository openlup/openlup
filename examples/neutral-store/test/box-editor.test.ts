import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PgGatewayClient } from '@openlup/platform/data';
import { boxReady, reviewedBox } from '../host/box-command.ts';
import { componentPrice } from '../host/box-preview.ts';
import { configurations } from '../owned/store.config.ts';
import type { BundleCard } from '../shared/config.ts';
import { bundleCommandInput, bundleCommandWire } from '../shared/operator-catalogue-operation-schemas.ts';

const card: BundleCard = { code: 'box', nativeVersions: ['box-1', 'box-2'], title: { en: 'Set', pl: 'Zestaw' },
  permittedPurchaseModes: ['one_time', 'subscription'], contents: { pricing: 'fixed', groups: [{ quantity: 2, skus: ['a', 'b'] }] } };
const draft = { action: 'create', bundleCode: 'box-1', title: 'Two' } as const;
const preview = { ...draft, mode: 'dry_run' } as const;
const receipt = { code: draft.bundleCode, dryRun: true, idempotent: false, components: [],
  quantity: null, targetPriceMinor: null, review: '0'.repeat(64) };

test('only an explicit preview accepts a native dry run without a created bundle ID', () => {
  assert.ok(bundleCommandWire(preview).safeParse(receipt).success);
  assert.ok(!bundleCommandWire(draft).safeParse(receipt).success);
  assert.ok(!bundleCommandWire(preview).safeParse({ ...receipt, idempotent: true }).success);
  assert.ok(!bundleCommandWire(preview).safeParse({ ...receipt, dryRun: false }).success);
  assert.ok(!bundleCommandInput.safeParse({ ...preview, confirmed: true }).success);
  assert.ok(!bundleCommandInput.safeParse({ ...draft, mode: 'commit', review: receipt.review }).success);
  assert.ok(!bundleCommandInput.safeParse({ ...draft, mode: 'commit', confirmed: true }).success);
  const choice = { action: 'set_choice', bundleCode: draft.bundleCode, mode: 'dry_run', quantity: 2 };
  const option = { sku: 'a', quantity: 1 };
  assert.ok(!bundleCommandInput.safeParse({ ...choice, options: [option] }).success);
  assert.ok(!bundleCommandInput.safeParse({ ...choice, options: [option, option] }).success);
  const options = [option, { ...option, sku: 'b' }];
  const wire = bundleCommandWire({ ...choice, options });
  const components = options.map(item => ({ ...item, stock: 2, oneTimeMinor: 125, subscriptionMinor: null }));
  const shown = { ...receipt, componentCount: 2, quantity: 2, components };
  assert.ok(wire.safeParse(shown).success);
  assert.ok(!wire.safeParse({ ...shown, components: [...components].reverse() }).success);
  assert.ok(!wire.safeParse({ ...shown, quantity: 1 }).success);
  assert.ok(!bundleCommandWire({ action: 'set_target_price', amountMinor: 99, mode: 'dry_run',
    bundleCode: draft.bundleCode }).safeParse(receipt).success);
});

test('eligibility is mode-specific, and an ambiguous exact price cannot fall back to any', () => {
  const any = { id: 'a', mode: 'any', amount: 125 };
  const once = { id: 'o', mode: 'one_time', amount: 150 };
  assert.equal(componentPrice([once, any], 'one_time'), 150);
  assert.equal(componentPrice([once, any], 'subscription'), null);
  assert.equal(componentPrice([once], 'subscription'), null);
  assert.equal(componentPrice([once, any, once], 'one_time'), null);
  assert.equal(componentPrice([any, any], 'subscription'), null);
  const a = { sku: 'a', quantity: 2, stock: 1, oneTimeMinor: 125, subscriptionMinor: 100 };
  const b = { ...a, sku: 'b', quantity: 1, stock: 3, subscriptionMinor: 200 };
  assert.equal(boxReady([a, b], 2, 200, card), true);
  assert.equal(boxReady([a, b], 2, 201, card), false);
  assert.equal(boxReady([{ ...a, stock: null }, b], 2, 200, card), false);
  assert.equal(boxReady([a, { ...b, subscriptionMinor: null }], 2, 200, card), false);
});

test('preview calls native dry_run without a key, binds the command, and reuses a saved receipt', async () => {
  const context = { config: Object.values(configurations)[0]!, actor: { operatorRef: 'staff', customerRef: null,
    sessionToken: 'authenticated-test-session' }, commandKey: 'test-box-command-1234' };
  const calls: unknown[][] = [];
  let saved: unknown;
  const db = new PgGatewayClient({ async query(sql, values = []) {
    if (sql.includes('admin_upsert_bundle_draft')) {
      calls.push(values);
      const dryRun = values.includes('dry_run');
      if (!dryRun) saved = values.at(-1);
      return { rows: [{ admin_upsert_bundle_draft: { code: 'box-1', dryRun, idempotent: false } }] };
    }
    if (sql.includes('WHERE principal_id=') && saved && values.at(-1) === saved) return { rows: [{ present: true }] };
    return { rows: [] };
  } });
  const result = await reviewedBox(db, context, preview, card);
  assert.ok(result.ok && 'review' in result.value);
  assert.equal(calls[0]?.at(-1), null);
  assert.equal(calls[0]?.at(-2), 'dry_run');
  const commit = { ...draft, mode: 'commit', review: result.value.review, confirmed: true } as const;
  assert.deepEqual(await reviewedBox(db, context, { ...commit, title: 'Changed' }, card),
    { ok: false, code: 'bundle_review_stale' });
  assert.equal(calls.length, 1);
  assert.ok((await reviewedBox(db, context, commit, card)).ok);
  assert.equal(calls[1]?.at(-2), 'commit');
  assert.ok(saved);
  assert.deepEqual(await reviewedBox(db, context, commit, card),
    { ok: true, replayed: true, value: { code: 'box-1', dryRun: false, idempotent: true } });
  assert.equal(calls.length, 2);
});
