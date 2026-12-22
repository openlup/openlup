import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PgGatewayClient } from '@openlup/platform/data';
import { boxReady, reviewedBox } from '../host/box-command.ts';
import { componentPrice } from '../host/box-preview.ts';
import { composeExistingCapabilities } from '../host/e-composition.ts';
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
  const any = { id: 'a', mode: 'any', kind: 'gross', amount: 125 };
  const once = { id: 'o', mode: 'one_time', kind: 'gross', amount: 150 };
  assert.equal(componentPrice([once, any], 'one_time'), 150);
  assert.equal(componentPrice([once, any], 'subscription'), null);
  assert.equal(componentPrice([once], 'subscription'), null);
  assert.equal(componentPrice([once, any, once], 'one_time'), null);
  assert.equal(componentPrice([any, any], 'subscription'), null);
  for (const mode of ['one_time', 'subscription'] as const) {
    const gross = { ...once, mode }, net = { ...gross, id: 'net', kind: 'net' };
    assert.equal(componentPrice([gross, net], mode), null);
    assert.equal(componentPrice([net], mode), null);
    assert.equal(componentPrice([{ ...gross, amount: 0 }], mode), null);
  }
  const a = { sku: 'a', quantity: 2, stock: 1, oneTimeMinor: 125, subscriptionMinor: 100 };
  const b = { ...a, sku: 'b', quantity: 1, stock: 3, subscriptionMinor: 200 };
  assert.equal(boxReady([a, b], 2, 200, card), true);
  assert.equal(boxReady([a, b], 2, 201, card), false);
  assert.equal(boxReady([{ ...a, stock: null }, b], 2, 200, card), false);
  assert.equal(boxReady([a, { ...b, subscriptionMinor: null }], 2, 200, card), false);
});

test('configured boxes require their own runtime transaction and work without catalogue publication', async t => {
  const store = Object.values(configurations)[0]!;
  const context = { config: { ...store, offer: { ...store.offer, bundleOffers: [card] } },
    actor: { operatorRef: 'staff', customerRef: null, sessionToken: 'authenticated-test-session' }, commandKey: 'test-box-preview' };
  const runtime = { executor: { async query() { return assert.fail('unexpected nontransactional query'); } },
    connectionString: 'postgresql://unused.invalid/none' };
  const db = new PgGatewayClient({ async query(sql) {
    if (sql.includes('AS as_of')) return { rows: [{ as_of: '2040-01-01T00:00:00.123456Z' }] };
    return { rows: sql.includes('admin_upsert_bundle_draft')
      ? [{ admin_upsert_bundle_draft: { code: draft.bundleCode, dryRun: true, idempotent: false } }] : [] };
  } });
  const bound = composeExistingCapabilities({ ...runtime, boxCommands: { run: work => work(db) } });
  const unbound = composeExistingCapabilities(runtime);
  t.after(() => bound.close());
  t.after(() => unbound.close());
  const result = await bound.actions['operator.bundleCommand']!(preview, context);
  assert.ok(result.ok && bundleCommandWire(preview).safeParse(result.value).success);
  assert.deepEqual(await unbound.actions['operator.bundleCommand']!(preview, context),
    { ok: false, code: 'host_binding_required' });
});

test('preview calls native dry_run without a key, binds the command, and reuses a saved receipt', async () => {
  const context = { config: Object.values(configurations)[0]!, actor: { operatorRef: 'staff', customerRef: null,
    sessionToken: 'authenticated-test-session' }, commandKey: 'test-box-command-1234' };
  const ledgerKey = `starter-box:${context.commandKey}`;
  const calls: unknown[][] = [];
  let saved: unknown;
  const db = new PgGatewayClient({ async query(sql, values = []) {
    if (sql.includes('AS as_of')) return { rows: [{ as_of: '2040-01-01T00:00:00.123456Z' }] };
    if (sql.includes('admin_upsert_bundle_draft')) {
      calls.push(values);
      const dryRun = values.includes('dry_run');
      if (!dryRun) {
        assert.match(sql, /p_request_id/);
        assert.equal(values.at(-2), ledgerKey);
        saved = values.at(-1);
      }
      return { rows: [{ admin_upsert_bundle_draft: { code: 'box-1', dryRun, idempotent: false } }] };
    }
    if (sql.includes('AS fingerprint') && saved && values[0] === ledgerKey) return { rows: [{ fingerprint: saved }] };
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
  assert.equal(calls[1]?.at(-3), 'commit');
  assert.ok(saved);
  assert.deepEqual(await reviewedBox(db, context, commit, card),
    { ok: true, replayed: true, value: { code: 'box-1', dryRun: false, idempotent: true } });
  for (const changed of [{ title: 'Changed' }, { review: '0'.repeat(64) }, { bundleCode: 'box-2' }, { action: 'archive' as const }]) {
    assert.deepEqual(await reviewedBox(db, context, { ...commit, ...changed }, card), { ok: false, code: 'starter_command_conflict' });
  }
  assert.equal(calls.length, 2);
});
