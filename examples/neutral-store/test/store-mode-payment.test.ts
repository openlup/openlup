import { test } from 'node:test';
import assert from 'node:assert/strict';
import { selectConfiguration } from '../owned/store.config.ts';
import type { StoreConfig } from '../shared/config.ts';
import { installationFinding } from '../shared/refusals.ts';

// Loaded by name, so that a missing export fails the test that needs it.
const load = (path: string) => import(new URL('../' + path, import.meta.url).href) as Promise<typeof import('../host/native-composition.ts')>;
function store(change: (config: { mode?: unknown; legal: { demoOnly?: unknown } }) => void): StoreConfig {
  const config = structuredClone(selectConfiguration());
  delete config.mode;
  delete config.legal.demoOnly;
  change(config);
  return config;
}

test('a store with an explicit mode refuses each mounted payment connection, and an earlier store is warned once', async context => {
  const { assertNoMountedPayment } = await load('host/native-composition.ts');
  const explicit = [store(config => { config.mode = 'demo'; }), store(config => { config.mode = 'test_store'; })];
  const earlier = store(config => { config.legal.demoOnly = true; });
  const adapter = { capabilities: {}, secret: 'synthetic-adapter-secret' };
  let warnings = '';
  const writes = context.mock.method(process.stderr, 'write', (text: string) => { warnings += text; return true; });
  try {
    for (const [slot, name] of [
      [{ paymentAdapter: adapter }, 'providerBindings.paymentAdapter'], [{ paymentRailMode: 'live' }, 'providerBindings.paymentRailMode'],
      [{ paymentAdapter: adapter, paymentRailMode: 'live' }, 'providerBindings.paymentRailMode'],
    ] as const) {
      for (const config of explicit) {
        await assert.rejects(assertNoMountedPayment(config, async () => slot), (error: Error) => {
          const found = installationFinding(error);
          assert.equal(found?.code, 'payment_test_key_required');
          assert.ok(found?.observed.includes('`' + name + '`'));
          assert.equal((error.stack! + JSON.stringify(found)).includes(adapter.secret), false);
          return true;
        });
      }
      await assertNoMountedPayment(earlier, async () => slot);
    }
    assert.equal(warnings.match(/^warning: payment_test_key_required\./gmu)?.length, 1);
    assert.match(warnings, /Keep the current configuration\./u);
    assert.equal(warnings.includes(adapter.secret), false);
    warnings = '';
    for (const config of [...explicit, earlier]) {
      for (const slot of [undefined, {}, { paymentRailMode: 'test' as const }]) await assertNoMountedPayment(config, async () => slot);
    }
    assert.equal(warnings, '');
    // A mount that cannot load never passes the check. An earlier store meets the same failure later, as before.
    const broken = async () => { throw new Error('mount_failed'); };
    for (const config of explicit) await assert.rejects(assertNoMountedPayment(config, broken), { message: 'mount_failed' });
    await assertNoMountedPayment(earlier, broken);
  } finally { writes.mock.restore(); }
});

test('owned and mounted payment declarations report every conflicting source in startup order', async () => {
  const { mountedPaymentRefusal } = await import('../host/store-operations.ts');
  for (const slot of [undefined, { paymentAdapter: {}, paymentRailMode: 'live' as const }]) {
    const refusal = mountedPaymentRefusal(slot, true);
    assert.equal(refusal?.code, 'payment_test_key_required');
    assert.equal(refusal?.path, 'ownedPaymentAdapters');
    assert.equal(refusal?.recheck, 'Run `./lifecycle up`.');
    const trial = installationFinding(mountedPaymentRefusal(slot, true, 'composeNativeBindings'));
    assert.equal(trial?.path, 'ownedPaymentAdapters');
    assert.ok(trial && trial.fix.includes('owned/payment-rail.ts'));
    assert.equal(trial.fix.includes('options.paymentRailMode'), Boolean(slot));
    assert.equal(trial.fix.includes('options.paymentAdapter'), Boolean(slot));
    assert.doesNotMatch(trial.fix, /providerBindings|host-mount/u);
    assert.match(trial.recheck, /application\.status/u);
    assert.equal(refusal?.observed, slot
      ? 'The store configures `ownedPaymentAdapters` and `providerBindings.paymentAdapter` and `providerBindings.paymentRailMode`.'
      : 'The store configures `ownedPaymentAdapters`.');
  }
});

test('only the storefront trial restricts database targets before connecting', async context => {
  const { default: pg } = await import('pg');
  const { createOriginPolicy } = await import('../host/origin-policy.ts');
  const { runtimeUrl } = await import('../host/runtime-database.ts');
  const { composeNativeBindings } = await load('host/native-composition.ts');
  const config = selectConfiguration();
  const origin = createOriginPolicy(config, 4319);
  const connect = context.mock.method(pg.Pool.prototype, 'connect', () => { throw new Error('connection attempted'); });
  const start = (url: string, trial = true) => composeNativeBindings(url, origin, config, undefined, undefined,
    trial ? { localStorefrontTrial: true } : {});
  const external = 'postgresql://runtime@external.example.invalid/store';
  const loopback = 'postgres://runtime@127.0.0.1:5432/store';
  for (const target of [external, loopback + '?host=external.example.invalid', runtimeUrl + '_other', 'postgres:///store']) {
    await assert.rejects(start(target), { code: 'starter_trial_local_database_required' });
  }
  assert.equal(connect.mock.callCount(), 0);
  for (const target of [loopback, runtimeUrl]) await assert.rejects(start(target), /connection attempted/);
  await assert.rejects(start(external, false), /connection attempted/);
  assert.equal(connect.mock.callCount(), 3);
});
