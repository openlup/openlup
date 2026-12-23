import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { globSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { configurations } from '../owned/store.config.ts';
import { applyChangedStore } from './fixtures/changed-store.ts';
import { taxQuoteAdapter } from '../owned/tax-adapter.ts';
import { demoConfigurations, demoStorefrontProof } from './fixtures/demo-store.ts';

const root = fileURLToPath(new URL('../', import.meta.url));
const run = promisify(execFile);

test('the demo store fixture matches the shipped configuration and proof file', async () => {
  assert.deepEqual(demoConfigurations, configurations);
  assert.deepEqual(demoStorefrontProof, JSON.parse(await readFile(resolve(root, 'owned/storefront-proof.json'), 'utf8')));
});

test('the shipped store mounts no tax adapter', () => {
  assert.equal(taxQuoteAdapter, undefined);
});

type Admits = (source: string) => boolean;
/** Extracts the starter, lets `change` edit it, and runs its type check and the test files that `admits` selects. */
async function suiteAfter(t: TestContext, change: (target: string) => Promise<() => void> | (() => void), admits: Admits = () => true) {
  const scratch = resolve(root, '.context/changed-store-');
  await mkdir(dirname(scratch), { recursive: true });
  const target = await mkdtemp(scratch);
  t.after(() => rm(target, { recursive: true, force: true }));
  const options = { cwd: target, signal: t.signal, maxBuffer: 64 * 1024 * 1024 };
  await run(process.execPath, ['extract.mjs', target], { cwd: root });
  const assertManagedUnchanged = await change(target);

  await run('npm', ['run', 'typecheck'], options);
  const files = globSync('**/*.test.{ts,mjs,cjs}', { cwd: target, exclude: ['node_modules/**', '.context/**'] })
    .filter(file => admits(readFileSync(resolve(target, file), 'utf8')));
  assert.ok(files.length);
  const suite = await run(process.execPath, ['--experimental-strip-types', '--test', '--test-reporter=tap', ...files], { ...options, env: {} })
    .catch((error: { stdout?: string; stderr?: string }) => error);
  const failures = suite.stdout?.match(/^ *not ok .+/gmu) ?? [];
  assert.deepEqual(failures, [], suite.stderr);
  assert.match(suite.stdout ?? '', /^# fail 0$/mu, suite.stderr);
  assertManagedUnchanged();
}

// These stores have no installed packages, so tests that need them skip here; they run in the packed store.
test('a store with its own brand, US prices and products passes its suite without a managed edit', { timeout: 600_000 },
  t => suiteAfter(t, applyChangedStore));

test('a store from a brief passes the tests that depend on its mode or its proof file', { timeout: 600_000 }, t => suiteAfter(t, async target => {
  const brief = resolve(target, 'brief.json');
  await writeFile(brief, JSON.stringify({
    format: 'openlup.brief/v1', store: { id: 'northleaf', mode: 'test_store' },
    brand: { name: 'Northleaf', strapline: 'Daily supplements', description: 'A small team.', supportEmail: 'help@northleaf.example',
      colors: { ink: '#14231b', paper: '#fbfaf6', accent: '#1f6b45', accentInk: '#ffffff', border: '#d9ddd3' },
      hero: { alt: 'Bottles', title: 'Feel steady', body: 'Pick a routine.' } },
    market: { country: 'US', currency: 'USD', locale: 'en', timezone: 'America/New_York' },
    products: [{ slug: 'magnesium', sku: 'MAG-60', name: 'Magnesium', description: 'Capsules.', details: 'Details.', contents: '60 capsules',
      price: '29.00', subscribable: true, stock: 25, netWeightG: 90 }],
    plans: { cadencesDays: [30, 60], defaultCadenceDays: 30, discountPercent: '10' },
    shipping: { flat: '5.00', freeFrom: '50.00' }, tax: { mode: 'not_calculated_test_only' },
    providers: { payments: 'simulator', email: 'capture', tax: 'none', shipping: 'manual' }, target: { kind: 'local' },
  }));
  await run(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e',
    "const { prepareBrief } = await import('./installation/brief.ts'); await (await prepareBrief('.', 'brief.json')).apply();"], { cwd: target });
  const proof = JSON.parse(await readFile(resolve(target, 'owned/storefront-proof.json'), 'utf8'));
  assert.deepEqual(proof.configurations, ['northleaf']);
  assert.deepEqual(proof.routes.selectionEntry, { one_time: '/cart?mode=one_time&line=MAG-60%3A1', subscription: '/cart?mode=subscription&line=MAG-60%3A1' });
  return () => {};
}, source => /demo-mode\.ts|storefront-proof\.json/u.test(source)));
