import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { env } from 'node:process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';
import { loadProofConfigurations, readStorefrontProof, startFixtureHost } from '../browser/storefront-proof-kit.ts';

const root = fileURLToPath(new URL('..', import.meta.url));

function hasPlaywrightChromium(): boolean {
  try {
    return existsSync(chromium.executablePath());
  } catch {
    return false;
  }
}

async function writeBrowserlessPlaywrightCliShim(targetCliJs: string): Promise<void> {
  const shim = [
    "'use strict';",
    "const assert = require('node:assert/strict');",
    "const { createRequire } = require('node:module');",
    "const { join } = require('node:path');",
    "const { argv, cwd, env } = require('node:process');",
    "const { pathToFileURL } = require('node:url');",
    "(async () => {",
    "  const appRoot = cwd();",
    "  const targetUrl = env.OPENLUP_STOREFRONT_TARGET_URL;",
    "  assert.ok(targetUrl, 'expected OPENLUP_STOREFRONT_TARGET_URL');",
    "  const { installExternalGateImportGuard } = await import(pathToFileURL(join(appRoot, 'browser/external-gate-guard.ts')).href);",
    "  installExternalGateImportGuard(appRoot, true);",
    "  const [configRes, statesRes] = await Promise.all([fetch(targetUrl + '/api/config'), fetch(targetUrl + '/api/fixtures/states')]);",
    "  assert.equal(configRes.status, 200);",
    "  assert.equal(statesRes.status, 200);",
    "  const grepFlag = argv.indexOf('--grep');",
    "  const pattern = grepFlag >= 0 ? (argv[grepFlag + 1] || '') : '';",
    "  const match = /^storefront proof ([a-z0-9_]+) at ([0-9]+)\\$$/u.exec(pattern);",
    "  assert.ok(match, 'expected --grep storefront proof <scenario> at <width>, got: ' + pattern);",
    "  const scenarioId = match[1];",
    "  const width = Number(match[2]);",
    "  const kit = await import(pathToFileURL(join(appRoot, 'browser/storefront-proof-kit.ts')).href);",
    "  const testingPath = createRequire(join(appRoot, 'package.json')).resolve('@openlup/platform/storefront/testing');",
    "  const { storefrontScenarios } = await import(pathToFileURL(testingPath).href);",
    "  const scenario = storefrontScenarios.find((item) => item.id === scenarioId);",
    "  assert.ok(scenario, 'unknown scenario: ' + scenarioId);",
    "  const expected = kit.expectedStorefrontResult(scenario, kit.fixtureOutcomes);",
    "  const proof = await kit.readStorefrontProof(appRoot, 'fixture_preview', undefined, targetUrl);",
    "  const identity = await kit.storefrontBuildIdentity(appRoot, proof, undefined, 'fixture_preview');",
    "  const runId = 'browserless-gate-' + scenarioId;",
    "  const verdict = {",
    "    formatVersion: 1, runId, completedAt: '2029-01-15T00:00:00.000Z',",
    "    scenario: scenarioId, tier: 'fixture_preview', profile: proof.configuration, channel: 'browser_ui', width,",
    "    result: expected.result,",
    "    control: { kind: scenario.control.kind, ...(scenario.control.kind === 'omit_action' ? { action: scenario.control.action } : {}), negates: scenario.control.negates ?? null, applied: scenario.control.kind !== 'none' },",
    "    stimulus: {}, steps: [], findings: [],",
    "    build: identity.build,",
    "    harness: { runnerVersion: identity.harness.runnerVersion, catalogueVersion: 1, adapter: { kind: 'default', fields: [], digest: null }, autoProgress: proof.proofFile.autoProgress ?? [], observer: 'fixture', declaredOutcomes: expected.declared },",
    "    durations: { totalMs: 10, byPhase: {} },",
    "  };",
    "  await kit.writeStorefrontVerdict(appRoot, verdict);",
    "  await kit.recordStorefrontRun(appRoot, env.OPENLUP_STOREFRONT_PROOF_RUN, { runId, scenario: scenarioId, width, configuration: proof.configuration, tier: 'fixture_preview' });",
    "})().catch((error) => { console.error(error); process.exitCode = 1; });",
  ].join('\n') + '\n';
  await writeFile(targetCliJs, shim, { mode: 0o755 });
}

async function linkRunnerNodeModules(rootModules: string, runnerApp: string, browserlessShim: boolean): Promise<void> {
  const targetModules = join(runnerApp, 'node_modules');
  if (!browserlessShim) {
    await symlink(rootModules, targetModules, 'dir');
    return;
  }
  await mkdir(join(targetModules, '@playwright', 'test'), { recursive: true });
  for (const entry of await readdir(rootModules)) {
    if (entry !== '@playwright') await symlink(join(rootModules, entry), join(targetModules, entry));
  }
  for (const entry of await readdir(join(rootModules, '@playwright'))) {
    if (entry !== 'test') await symlink(join(rootModules, '@playwright', entry), join(targetModules, '@playwright', entry));
  }
  for (const entry of await readdir(join(rootModules, '@playwright', 'test'))) {
    if (entry !== 'cli.js') await symlink(join(rootModules, '@playwright', 'test', entry), join(targetModules, '@playwright', 'test', entry));
  }
  await writeBrowserlessPlaywrightCliShim(join(targetModules, '@playwright', 'test', 'cli.js'));
}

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
      const rootModules = existsSync(join(root, 'node_modules', 'pg')) ? join(root, 'node_modules') : resolve(root, '../../node_modules');
      const useBrowser = hasPlaywrightChromium();
      await linkRunnerNodeModules(rootModules, runnerApp, !useBrowser);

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

      // Single-scenario proof outside the required flow tier also completes the publish gate cleanly.
      const nonFlowRun = spawnSync(process.execPath, [
        'lifecycle.mjs', 'proof', 'fixture',
        '--scenario', 'client_action_pending_reload_return',
        '--width', '1280',
        '--target-url', host.origin,
      ], {
        cwd: runnerApp,
        env: { ...env },
        encoding: 'utf8',
        timeout: 120_000,
      });
      assert.equal(nonFlowRun.status, 0, `${nonFlowRun.stdout}\n${nonFlowRun.stderr}`);
      assert.match(nonFlowRun.stdout, /Publish gate \(fixture_preview\): admitted \(supplements\)/u);

      if (useBrowser) {
        // Also exercise the browserless CI fallback path locally so bare-runner environments stay verified.
        await rm(join(runnerApp, 'node_modules'), { recursive: true, force: true });
        await linkRunnerNodeModules(rootModules, runnerApp, true);
        const shimRun = spawnSync(process.execPath, [
          'lifecycle.mjs', 'proof', 'fixture',
          '--scenario', 'stale_quote',
          '--width', '1280',
          '--target-url', host.origin,
        ], {
          cwd: runnerApp,
          env: { ...env },
          encoding: 'utf8',
          timeout: 60_000,
        });
        assert.equal(shimRun.status, 0, `${shimRun.stdout}\n${shimRun.stderr}`);
        assert.match(shimRun.stdout, /Publish gate \(fixture_preview\): admitted \(supplements\)/u);
      }
    } finally {
      await host.close();
    }
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

test('external proof postgres creates .context when absent and ships full routes without storefront-proof.json', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'openlup-pg-gate-context-'));
  const runnerApp = join(temp, 'clean-runner');
  const stubBin = join(temp, 'bin');
  let mode: 'ok' | 'http500' | 'badpayload' = 'ok';
  const server = createServer((req, res) => {
    if (req.url === '/api/config') {
      if (mode === 'http500') { res.writeHead(500).end(); return; }
      if (mode === 'badpayload') { res.writeHead(200, { 'content-type': 'application/json' }).end('{}'); return; }
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        config: {
          id: 'supplements',
          market: { defaultLocale: 'en', locales: ['en'] },
          offer: { products: [{ sku: 'ASTER-DAWN-60' }], minUnits: 1 },
        },
      }));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>(resolveReady => server.listen(0, '127.0.0.1', resolveReady));
  const addr = server.address() as { port: number };
  const origin = `http://127.0.0.1:${addr.port}`;
  try {
    await assert.rejects(() => { mode = 'http500'; return loadProofConfigurations(root, origin); }, /starter_target_config_unavailable/u);
    await assert.rejects(() => { mode = 'badpayload'; return loadProofConfigurations(root, origin); }, /starter_target_config_invalid/u);
    mode = 'ok';

    await mkdir(runnerApp, { recursive: true });
    await mkdir(join(runnerApp, 'owned'), { recursive: true });
    for (const entry of [
      'package.json', 'lifecycle.mjs', 'lifecycle-refusals.mjs',
      'client-unit.mjs', 'client-unit.d.mts', 'browser-groups.mjs', 'browser-groups.d.mts',
      'playwright.database.config.ts', 'verification-input.ts', 'tsconfig.json',
    ]) {
      await cp(join(root, entry), join(runnerApp, entry));
    }
    for (const dir of ['browser', 'shared', 'host', 'installation', 'dist']) {
      await cp(join(root, dir), join(runnerApp, dir), { recursive: true });
    }
    await writeFile(join(runnerApp, 'owned/store.config.ts'), "throw new Error('poisoned_merchant_code_imported');\n");
    const rootModules = existsSync(join(root, 'node_modules', 'pg')) ? join(root, 'node_modules') : resolve(root, '../../node_modules');
    await symlink(rootModules, join(runnerApp, 'node_modules'), 'dir');

    const absentProof = await readStorefrontProof(runnerApp, 'postgres_sandbox', undefined, origin);
    assert.equal(absentProof.source, 'shipped');
    assert.equal(absentProof.configuration, 'supplements');
    assert.equal(absentProof.proofFile.routes?.surfaces?.checkout, '/checkout');
    assert.match(absentProof.proofFile.routes?.selectionEntry?.one_time ?? '', /^\/cart\?mode=one_time&line=ASTER-DAWN-60%3A1$/u);

    // Ensure .context does not exist prior to `proof postgres --target-url`, verify owner-url handoff,
    // and prove runPublishGate fails closed with `starter_publish_gate_refused` when build.source is `'claimed'`.
    await mkdir(stubBin, { recursive: true });
    const capturedFile = join(temp, 'captured-owner-url');
    const stubRunner = join(temp, 'stub-npx.mjs');
    const stubLines = [
      "import { readFileSync, writeFileSync } from 'node:fs';",
      "import { createRequire } from 'node:module';",
      "import { join } from 'node:path';",
      "import { cwd, env as runnerEnv } from 'node:process';",
      "import { pathToFileURL } from 'node:url';",
      `writeFileSync(${JSON.stringify(capturedFile)}, readFileSync(runnerEnv.OPENLUP_STOREFRONT_OWNER_URL_FILE, 'utf8'));`,
      "const kit = await import(pathToFileURL(join(cwd(), 'browser/storefront-proof-kit.ts')).href);",
      "const { storefrontScenarios } = await import(pathToFileURL(createRequire(join(cwd(), 'package.json')).resolve('@openlup/platform/storefront/testing')).href);",
      "const scenario = storefrontScenarios.find(item => item.id === 'lost_response_reload');",
      "const expected = kit.expectedStorefrontResult(scenario, Object.keys(kit.starterSandboxOutcomes));",
      "const proof = await kit.readStorefrontProof(cwd(), 'postgres_sandbox', undefined, runnerEnv.OPENLUP_STOREFRONT_TARGET_URL);",
      "const identity = await kit.storefrontBuildIdentity(cwd(), proof, undefined, 'postgres_sandbox');",
      "const runId = 'claimed-source-gate-refusal';",
      "const verdict = {",
      "  formatVersion: 1, runId, completedAt: '2029-01-15T00:00:00.000Z',",
      "  scenario: 'lost_response_reload', tier: 'postgres_sandbox', profile: 'supplements', channel: 'browser_ui', width: 1280,",
      "  result: expected.result,",
      "  control: { kind: scenario.control.kind, ...(scenario.control.kind === 'omit_action' ? { action: scenario.control.action } : {}), negates: scenario.control.negates ?? null, applied: scenario.control.kind !== 'none' },",
      "  stimulus: {}, steps: [], findings: [],",
      "  build: { ...identity.build, source: 'claimed' },",
      "  harness: { runnerVersion: identity.harness.runnerVersion, catalogueVersion: 1, adapter: { kind: 'default', fields: [], digest: null }, autoProgress: [], observer: 'package', declaredOutcomes: expected.declared },",
      "  durations: { totalMs: 10, byPhase: {} },",
      "};",
      "await kit.writeStorefrontVerdict(cwd(), verdict);",
      "await kit.recordStorefrontRun(cwd(), runnerEnv.OPENLUP_STOREFRONT_PROOF_RUN, { runId, scenario: 'lost_response_reload', width: 1280, configuration: 'supplements', tier: 'postgres_sandbox' });",
    ];
    await writeFile(stubRunner, stubLines.join('\n'));
    await writeFile(join(stubBin, 'npx'),
      `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} --experimental-strip-types ${JSON.stringify(stubRunner)}\n`,
      { mode: 0o755 });
    const pgRun = await new Promise<{ status: number | null; stdout: string; stderr: string }>((resolveRun, rejectRun) => {
      const child = spawn(process.execPath, [
        'lifecycle.mjs', 'proof', 'postgres',
        '--scenario', 'lost_response_reload',
        '--target-url', origin,
        '--database-url', 'postgresql://u@127.0.0.1:5432/db',
      ], { cwd: runnerApp, env: { ...env, PATH: `${stubBin}:${env.PATH ?? ''}` }, stdio: ['ignore', 'pipe', 'pipe'] });
      let stdout = '', stderr = '';
      child.stdout.on('data', chunk => { stdout += String(chunk); });
      child.stderr.on('data', chunk => { stderr += String(chunk); });
      child.on('error', rejectRun);
      child.on('close', status => resolveRun({ status, stdout, stderr }));
    });
    assert.equal(pgRun.status, 1, `${pgRun.stdout}\n${pgRun.stderr}`);
    assert.doesNotMatch(pgRun.stderr, /ENOENT/u);
    assert.match(pgRun.stderr, /^starter_publish_gate_refused/u);
    assert.equal((await readFile(capturedFile, 'utf8')).trim(), 'postgresql://u@127.0.0.1:5432/db');
    assert.equal(existsSync(join(runnerApp, '.context')), true);
  } finally {
    server.close();
    await rm(temp, { recursive: true, force: true });
  }
});
