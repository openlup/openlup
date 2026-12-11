import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { env } from 'node:process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { startFixtureHost } from '../browser/storefront-proof-kit.ts';

const root = fileURLToPath(new URL('..', import.meta.url));

test('external publish gate CLI refuses malformed --target-url and missing --database-url', () => {
  for (const invalid of ['ftp://127.0.0.1:4321', 'http://user:pass@127.0.0.1:4321', 'https://preview.example.com/path?a=1']) {
    const fixtureRefusal = spawnSync(process.execPath, ['lifecycle.mjs', 'proof', 'fixture', '--target-url', invalid], {
      cwd: root, encoding: 'utf8', timeout: 10_000,
    });
    assert.equal(fixtureRefusal.status, 2, fixtureRefusal.stderr);
    assert.match(fixtureRefusal.stderr, /^starter_proof_target_url_invalid/u);

    const pgRefusal = spawnSync(process.execPath, [
      'lifecycle.mjs', 'proof', 'postgres', '--target-url', invalid, '--database-url', 'postgresql://u@127.0.0.1:5432/db',
    ], { cwd: root, encoding: 'utf8', timeout: 10_000 });
    assert.equal(pgRefusal.status, 2, pgRefusal.stderr);
    assert.match(pgRefusal.stderr, /^starter_proof_target_url_invalid/u);
  }

  const missingDb = spawnSync(process.execPath, ['lifecycle.mjs', 'proof', 'postgres', '--target-url', 'http://127.0.0.1:4321'], {
    cwd: root, encoding: 'utf8', timeout: 10_000,
  });
  assert.equal(missingDb.status, 2, missingDb.stderr);
  assert.match(missingDb.stderr, /^starter_proof_database_url_invalid/u);
});

test('external gate V8 loader guard blocks ESM and CJS merchant imports when OPENLUP_STOREFRONT_TARGET_URL is set', () => {
  const probe = spawnSync(process.execPath, [
    '--experimental-strip-types', '--input-type=module', '--eval', `
      import assert from 'node:assert/strict';
      import { createRequire } from 'node:module';
      import './browser/storefront-proof-kit.ts';
      await assert.rejects(() => import('./owned/store.config.ts'), /external_gate_merchant_import_forbidden/u);
      const req = createRequire(import.meta.url);
      assert.throws(() => req('./owned/market.config.ts'), /external_gate_merchant_import_forbidden/u);
      await assert.rejects(() => import('./client/main.ts'), /external_gate_merchant_import_forbidden/u);
    `,
  ], {
    cwd: root,
    env: { ...env, OPENLUP_STOREFRONT_TARGET_URL: 'http://127.0.0.1:4321' },
    encoding: 'utf8',
    timeout: 15_000,
  });
  assert.equal(probe.status, 0, `${probe.stdout}\n${probe.stderr}`);
});

test('external --target-url fixture gate proves a live running host even when runner owned modules are poisoned', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'openlup-external-gate-'));
  const runnerApp = join(temp, 'runner-store');
  try {
    // Ensure client build exists before cloning into runner workspace.
    const buildCheck = spawnSync('npm', ['run', 'build'], { cwd: root, encoding: 'utf8', timeout: 120_000 });
    assert.equal(buildCheck.status, 0, `${buildCheck.stdout}\n${buildCheck.stderr}`);

    const host = await startFixtureHost(root, 'supplements');
    try {
      await mkdir(runnerApp, { recursive: true });
      for (const entry of [
        'package.json', 'lifecycle.mjs', 'lifecycle-refusals.mjs',
        'client-unit.mjs', 'client-unit.d.mts', 'browser-groups.mjs', 'browser-groups.d.mts',
        'playwright.config.ts', 'verification-input.ts', 'tsconfig.json',
      ]) {
        await cp(join(root, entry), join(runnerApp, entry));
      }
      if (existsSync(join(root, 'package-lock.json'))) {
        await cp(join(root, 'package-lock.json'), join(runnerApp, 'package-lock.json'));
      }
      for (const dir of ['browser', 'shared', 'host', 'installation', 'dist', 'owned']) {
        await cp(join(root, dir), join(runnerApp, dir), { recursive: true });
      }
      const rootModules = existsSync(join(root, 'node_modules')) ? join(root, 'node_modules') : resolve(root, '../../node_modules');
      await symlink(rootModules, join(runnerApp, 'node_modules'), 'dir');

      const poison = "throw new Error('poisoned_merchant_code_imported');\n";
      for (const file of ['store.config.ts', 'market.config.ts', 'acquisition-addresses.ts', 'copy.ts', 'payment-rail.ts']) {
        await writeFile(join(runnerApp, 'owned', file), poison);
      }

      const proofContent = await readFile(join(runnerApp, 'owned', 'storefront-proof.json'), 'utf8');
      assert.ok(JSON.parse(proofContent).configurations.includes('supplements'));

      const run = spawnSync(process.execPath, [
        'lifecycle.mjs', 'proof', 'fixture',
        '--scenario', 'stale_quote',
        '--width', '1280',
        '--target-url', host.origin,
      ], {
        cwd: runnerApp,
        env: { ...env },
        encoding: 'utf8',
        timeout: 120_000,
      });
      assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
      assert.match(run.stdout, /Publish gate \(fixture_preview\): admitted \(supplements\)/u);
      const list = await readdir(join(runnerApp, '.context/storefront-verdicts'));
      const verdictName = list.find(name => name.startsWith('stale_quote.1280.') && name.endsWith('.json'));
      assert.ok(verdictName, `expected stale_quote verdict in ${list.join(', ')}`);
      const verdict = JSON.parse(await readFile(resolve(runnerApp, '.context/storefront-verdicts', verdictName), 'utf8'));
      assert.equal(verdict.build.source, 'ci');
      assert.equal(verdict.harness.adapter.kind, 'default');
      assert.equal(verdict.harness.observer, 'fixture');
    } finally {
      await host.close();
    }
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});
