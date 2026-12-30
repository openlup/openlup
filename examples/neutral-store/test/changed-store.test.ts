import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { globSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { describe, test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { build as viteBuild } from 'vite';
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
  ['a store that sells only subscriptions, with renewals, delivery alignment and its own postal codes', [
    ...onlyMode('subscription', '/cart?mode=subscription&line=HB-SOAP%3A4'),
    ['owned/store.config.ts', /purchase: \{/gu, "purchase: { deliveryAlignment: 'auto_align',"],
    ['owned/renewal.config.ts', /enabled: false/u, 'enabled: true'],
    ['owned/acquisition-policy.ts', /\^\\d\{5\}\(-\\d\{4\}\)\?\$/u, '^\\d{4}[A-Z]{2}$$'],
  ]],
  // One cart line holds at most 99 units, so this minimum takes two products.
  ['a store that sells only one-time purchases, exactly 100 units at a time', [
    ...onlyMode('one_time', '/cart?mode=one_time&line=HB-SOAP%3A99&line=HB-TOWEL%3A1'),
    ['owned/store.config.ts', /minUnits: 2,\n\s+maxUnits: 12,/u, 'minUnits: 100, maxUnits: 100,'],
  ]],
];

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
describe('concurrent changed-store proofs', { concurrency: 2 }, () => {
  for (const [name, edits] of stores) test(`${name} passes its suite without a managed edit`, { timeout: 600_000 }, t => suiteAfter(t, async target => {
    const assertManagedUnchanged = applyChangedStore(target);
    for (const [path, from, to] of edits) {
      const source = await readFile(resolve(target, path), 'utf8');
      const edited = source.replace(from, to);
      assert.notEqual(edited, source, `${path} no longer matches ${from}`);
      await writeFile(resolve(target, path), edited);
    }
    return assertManagedUnchanged;
  }));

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

  test('scaffolded owned client and SSR shell preserve custom config.theme CSS variables', { timeout: 180_000 }, async t => {
    const scratch = resolve(root, '.context/changed-store-theme-');
    await mkdir(dirname(scratch), { recursive: true });
    const target = await realpath(await mkdtemp(scratch));
    const host: { child?: ReturnType<typeof spawn> } = {};
    t.after(async () => {
      if (host.child && host.child.exitCode === null && host.child.signalCode === null) {
        const exited = once(host.child, 'exit');
        host.child.kill('SIGTERM');
        const fallback = setTimeout(() => {
          if (host.child && host.child.exitCode === null && host.child.signalCode === null) host.child.kill('SIGKILL');
        }, 5000);
        fallback.unref();
        await exited;
        clearTimeout(fallback);
      }
      await rm(target, { recursive: true, force: true });
    });
    const customColors = { ink: '#102030', paper: '#f4f1ea', accent: '#7a2e1d', accentInk: '#fffef9', border: '#c7b8a1' };
    await run(process.execPath, ['extract.mjs', target], { cwd: root });
    await writeFile(resolve(target, 'brief.json'), JSON.stringify({
      format: 'openlup.brief/v1', store: { id: 'northleaf', mode: 'test_store' },
      brand: { name: 'Northleaf', strapline: 'Daily supplements', description: 'A small team.', supportEmail: 'help@northleaf.example',
        colors: customColors,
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
    await rm(resolve(target, 'owned/storefront-proof.json'), { force: true });
    await run(process.execPath, ['lifecycle.mjs', 'scaffold', 'client'], { cwd: target });

    // Verify scaffolded owned client entry sets all 5 custom properties from config.theme.
    const mainSource = await readFile(join(target, 'owned/client/src/main.tsx'), 'utf8');
    for (const token of ['--ink', '--paper', '--accent', '--accent-ink', '--border']) {
      assert.ok(mainSource.includes(token), `expected scaffolded main.tsx to apply ${token}`);
    }
    assert.match(mainSource, /document\.documentElement\.style\.setProperty/u);

    const unitDir = join(target, 'owned/client');
    const sharedDir = join(target, 'shared');
    await viteBuild({ root: target, logLevel: 'silent' });
    await viteBuild({ root: unitDir, base: '/_owned-client/', resolve: { alias: { '@starter/shared': sharedDir } }, logLevel: 'silent' });
    await viteBuild({
      root: unitDir,
      resolve: { alias: { '@starter/shared': sharedDir } },
      build: { ssr: 'src/entry-server.tsx', outDir: 'dist-server' },
      logLevel: 'silent',
    });

    const child = spawn(process.execPath, ['host/server.ts', '--port', '0'], { cwd: target, stdio: ['ignore', 'pipe', 'pipe'] });
    host.child = child;
    const rl = createInterface({ input: child.stdout! });
    let origin = '';
    for await (const line of rl) {
      const m = /(http:\/\/127\.0\.0\.1:\d+)/u.exec(line);
      if (m) { origin = m[1]!; break; }
    }
    rl.close();
    assert.ok(origin, 'host did not print listening origin');
    const response = await fetch(`${origin}/`);
    assert.equal(response.status, 200);
    const html = await response.text();
    assert.ok(
      html.includes(
        `<style data-openlup-theme>:root{--ink:${customColors.ink};--paper:${customColors.paper};--accent:${customColors.accent};--accent-ink:${customColors.accentInk};--border:${customColors.border}}</style>`,
      ),
      'SSR document must inject validated config.theme custom properties into head',
    );
  });
});
