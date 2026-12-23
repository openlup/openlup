import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { globSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { configurations } from '../owned/store.config.ts';
import { applyChangedStore } from './fixtures/changed-store.ts';
import { taxQuoteAdapter } from '../owned/tax-adapter.ts';
import { savedAddressValidation } from '../owned/acquisition-policy.ts';
import { demoConfigurations, demoSavedAddressValidation, demoStorefrontProof } from './fixtures/demo-store.ts';

const root = fileURLToPath(new URL('../', import.meta.url));
const run = promisify(execFile);

test('the demo store fixture matches the shipped configuration and proof file', async () => {
  assert.deepEqual(demoConfigurations, configurations);
  assert.deepEqual(demoStorefrontProof, JSON.parse(await readFile(resolve(root, 'owned/storefront-proof.json'), 'utf8')));
});

test('the demo address format matches the shipped policy', () => {
  const source = (policy: ReturnType<typeof savedAddressValidation>) =>
    JSON.stringify(policy, (_key, value: unknown) => typeof value === 'function' ? String(value) : value);
  assert.equal(source(demoSavedAddressValidation('ZZ')), source(savedAddressValidation('ZZ')));
});

test('the shipped store mounts no tax adapter', () => {
  assert.equal(taxQuoteAdapter, undefined);
});

type Edit = readonly [path: string, from: RegExp, to: string];
const onlyMode = (mode: 'one_time' | 'subscription', entry: string): Edit[] => [
  ['owned/store.config.ts', /permittedPurchaseModes: \[[^\]]+\]/gu, `permittedPurchaseModes: ['${mode}']`],
  ['owned/storefront-proof.json', /"selectionEntry": \{[^}]+\}/u, `"selectionEntry": ${JSON.stringify({ [mode]: entry })}`],
];
const stores: readonly (readonly [name: string, edits: readonly Edit[]])[] = [
  ['a store with its own brand, US prices and products', []],
  ['a store that sells only subscriptions, with renewals, delivery alignment and US postal codes', [
    ...onlyMode('subscription', '/cart?mode=subscription&line=HB-SOAP%3A4'),
    ['owned/store.config.ts', /purchase: \{/gu, "purchase: { deliveryAlignment: 'auto_align',"],
    ['owned/renewal.config.ts', /enabled: false/u, 'enabled: true'],
    ['owned/acquisition-policy.ts', /\^\[A-Z\]\{2\}\\d\{4\}\$/u, '^\\d{5}(?:-\\d{4})?$$'],
  ]],
  // One cart line holds at most 99 units, so this minimum takes two products.
  ['a store that sells only one-time purchases, exactly 100 units at a time', [
    ...onlyMode('one_time', '/cart?mode=one_time&line=HB-SOAP%3A99&line=HB-TOWEL%3A1'),
    ['owned/store.config.ts', /minUnits: 2,\n\s+maxUnits: 12,/u, 'minUnits: 100, maxUnits: 100,'],
  ]],
];

// These stores have no installed packages, so tests that need them skip here; they run in the packed store.
for (const [name, edits] of stores) test(`${name} passes its suite without a managed edit`, { timeout: 600_000 }, async t => {
  const scratch = resolve(root, '.context/changed-store-');
  await mkdir(dirname(scratch), { recursive: true });
  const target = await mkdtemp(scratch);
  t.after(() => rm(target, { recursive: true, force: true }));
  const options = { cwd: target, signal: t.signal, maxBuffer: 64 * 1024 * 1024 };
  await run(process.execPath, ['extract.mjs', target], { cwd: root });
  const assertManagedUnchanged = applyChangedStore(target);
  for (const [path, from, to] of edits) {
    const source = await readFile(resolve(target, path), 'utf8');
    const edited = source.replace(from, to);
    assert.notEqual(edited, source, `${path} no longer matches ${from}`);
    await writeFile(resolve(target, path), edited);
  }

  await run('npm', ['run', 'typecheck'], options);
  const files = globSync('**/*.test.{ts,mjs,cjs}', { cwd: target, exclude: ['node_modules/**', '.context/**'] });
  const suite = await run(process.execPath, ['--experimental-strip-types', '--test', '--test-reporter=tap', ...files], { ...options, env: {} })
    .catch((error: { stdout?: string; stderr?: string }) => error);
  const failures = suite.stdout?.match(/^ *not ok .+/gmu) ?? [];
  assert.deepEqual(failures, [], suite.stderr);
  assert.match(suite.stdout ?? '', /^# fail 0$/mu, suite.stderr);
  assertManagedUnchanged();
});
