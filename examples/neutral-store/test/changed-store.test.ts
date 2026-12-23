import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { globSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { configurations } from '../owned/store.config.ts';
import { taxQuoteAdapter } from '../owned/tax-adapter.ts';
import { demoConfigurations, demoStorefrontProof } from './fixtures/demo-store.ts';

const root = fileURLToPath(new URL('../', import.meta.url));
const changes = fileURLToPath(new URL('./fixtures/changed-store/', import.meta.url));
const run = promisify(execFile);

test('the demo store fixture matches the shipped configuration and proof file', async () => {
  assert.deepEqual(demoConfigurations, configurations);
  assert.deepEqual(demoStorefrontProof, JSON.parse(await readFile(resolve(root, 'owned/storefront-proof.json'), 'utf8')));
});

test('the shipped store mounts no tax adapter', () => {
  assert.equal(taxQuoteAdapter, undefined);
});

// This store has no installed packages, so tests that need them skip here; they run in the packed store.
test('a store with its own brand, US prices and products passes its suite without a managed edit', { timeout: 600_000 }, async t => {
  const scratch = resolve(root, '.context/changed-store-');
  await mkdir(dirname(scratch), { recursive: true });
  const target = await mkdtemp(scratch);
  t.after(() => rm(target, { recursive: true, force: true }));
  const options = { cwd: target, signal: t.signal, maxBuffer: 64 * 1024 * 1024 };
  await run(process.execPath, ['extract.mjs', target], { cwd: root });
  const { owned, managed }: { owned: string[]; managed: string[] } = JSON.parse(await readFile(resolve(target, 'ownership.json'), 'utf8'));
  const shipped = new Map(await Promise.all(managed.map(async path => [path, await readFile(resolve(target, path))] as const)));
  for (const file of await readdir(changes)) {
    const path = `owned/${file.replace(/\.txt$/u, '')}`;
    assert.ok(owned.includes(path), path);
    await cp(resolve(changes, file), resolve(target, path));
  }

  await run('npm', ['run', 'typecheck'], options);
  const files = globSync('**/*.test.{ts,mjs,cjs}', { cwd: target, exclude: ['node_modules/**', '.context/**'] });
  const suite = await run(process.execPath, ['--experimental-strip-types', '--test', '--test-reporter=tap', ...files], { ...options, env: {} })
    .catch((error: { stdout?: string; stderr?: string }) => error);
  const failures = suite.stdout?.match(/^ *not ok .+/gmu) ?? [];
  assert.deepEqual(failures, [], suite.stderr);
  assert.match(suite.stdout ?? '', /^# fail 0$/mu, suite.stderr);
  for (const [path, bytes] of shipped) assert.deepEqual(await readFile(resolve(target, path)), bytes, path);
});
