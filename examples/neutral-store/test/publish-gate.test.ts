import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { env } from 'node:process';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';
import { checkRequiredStoreOperations, loadProofConfigurations, readStorefrontProof, startFixtureHost, storefrontBuildIdentity } from '../browser/storefront-proof-kit.ts';
import { createVerificationInput } from '../verification-input.ts';
import { configurations, selectConfiguration } from '../owned/store.config.ts';
import { sellsMode } from '../shared/subscription-offer.ts';

const root = fileURLToPath(new URL('..', import.meta.url));

async function runNodeAsync(args: readonly string[], options: { cwd: string; env?: NodeJS.ProcessEnv; timeoutMs?: number }) {
  return await new Promise<{ status: number | null; stdout: string; stderr: string }>((resolveRun, rejectRun) => {
    const child = spawn(process.execPath, args, { cwd: options.cwd, env: options.env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout?.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
    child.stderr?.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    const timer = options.timeoutMs ? setTimeout(() => child.kill('SIGKILL'), options.timeoutMs) : undefined;
    timer?.unref();
    child.once('error', error => { clearTimeout(timer); rejectRun(error); });
    child.once('close', status => { clearTimeout(timer); resolveRun({ status, stdout, stderr }); });
  });
}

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
    "  const runId = 'browserless-gate-' + env.OPENLUP_STOREFRONT_PROOF_RUN;",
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

describe('publish gate fixture proofs', { concurrency: 2 }, () => {
test('external publish gate CLI refuses malformed --target-url and missing --database-url', async () => {
  await Promise.all([
    ...(['ftp://127.0.0.1:4321', 'http://user:pass@127.0.0.1:4321', 'https://preview.example.com/path?a=1'] as const).map(async invalid => {
      const [fixtureRefusal, pgRefusal] = await Promise.all([
        runNodeAsync(['lifecycle.mjs', 'proof', 'fixture', '--target-url', invalid], { cwd: root, timeoutMs: 10_000 }),
        runNodeAsync([
          'lifecycle.mjs', 'proof', 'postgres', '--target-url', invalid, '--database-url', 'postgresql://u@127.0.0.1:5432/db',
        ], { cwd: root, timeoutMs: 10_000 }),
      ]);
      assert.equal(fixtureRefusal.status, 2, fixtureRefusal.stderr);
      assert.match(fixtureRefusal.stderr, /^starter_proof_target_url_invalid/u);
      assert.equal(pgRefusal.status, 2, pgRefusal.stderr);
      assert.match(pgRefusal.stderr, /^starter_proof_target_url_invalid/u);
    }),
    (async () => {
      const missingDb = await runNodeAsync(['lifecycle.mjs', 'proof', 'postgres', '--target-url', 'http://127.0.0.1:4321'], {
        cwd: root, timeoutMs: 10_000,
      });
      assert.equal(missingDb.status, 2, missingDb.stderr);
      assert.match(missingDb.stderr, /^starter_proof_database_url_invalid/u);
    })(),
    ...([
      'http://127.0.0.1:4321',
      'http://localhost:4321',
      'http://169.254.169.254',
      'http://10.0.0.1:8080',
      'http://172.16.0.5',
      'http://192.168.1.10',
      'http://[::1]:4321',
      'http://[::ffff:127.0.0.1]:4321',
    ] as const).map(async privateOrigin => {
      const [fixturePrivate, pgPrivate] = await Promise.all([
        runNodeAsync(['lifecycle.mjs', 'proof', 'fixture', '--target-url', privateOrigin], { cwd: root, timeoutMs: 10_000 }),
        runNodeAsync([
          'lifecycle.mjs', 'proof', 'postgres', '--target-url', privateOrigin, '--database-url', 'postgresql://u@127.0.0.1:5432/db',
        ], { cwd: root, timeoutMs: 10_000 }),
      ]);
      assert.equal(fixturePrivate.status, 2, `${privateOrigin}: ${fixturePrivate.stderr}`);
      assert.match(fixturePrivate.stderr, /^starter_proof_target_url_private/u, privateOrigin);
      assert.equal(pgPrivate.status, 2, `${privateOrigin}: ${pgPrivate.stderr}`);
      assert.match(pgPrivate.stderr, /^starter_proof_target_url_private/u, privateOrigin);
    }),
  ]);
});

test('external gate V8 loader guard blocks ESM and CJS merchant imports when OPENLUP_STOREFRONT_TARGET_URL is set', async () => {
  const probe = await runNodeAsync([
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
    timeoutMs: 15_000,
  });
  assert.equal(probe.status, 0, `${probe.stdout}\n${probe.stderr}`);
});

const inheritedTarget = { ...env, OPENLUP_STOREFRONT_TARGET_URL: 'http://127.0.0.1:4321', OPENLUP_STOREFRONT_ALLOW_LOCAL_TARGET: '0' };

test('the stock verification input stays local when the CLI inherits a proof target', async () => {
  const cli = existsSync(join(root, 'node_modules/.bin/openlup')) ? 'node_modules/.bin/openlup' : '../../node_modules/.bin/openlup';
  const hasDisabledRenewal = Object.values(configurations).some(config => sellsMode(config, 'subscription') && !config.renewal.enabled);
  const verify = async (environment: NodeJS.ProcessEnv) => {
    const result = await runNodeAsync([cli, 'verify', '--json', '--app', './verification-input.ts'],
      { cwd: root, env: environment, timeoutMs: 15_000 });
    assert.equal(result.status, hasDisabledRenewal ? 1 : 2, result.stderr);
    assert.equal(JSON.parse(result.stdout).state, hasDisabledRenewal ? 'unsatisfied' : 'unknown');
    return result.stdout;
  };
  const [withTarget, withoutTarget] = await Promise.all([
    verify(inheritedTarget),
    verify({ ...env, OPENLUP_STOREFRONT_TARGET_URL: undefined }),
  ]);
  assert.equal(withTarget, withoutTarget);
});

test('registration checks distinguish missing actions from an invalid declaration or inconclusive status', async t => {
  const operation = 'store.packContents';
  const required = [operation];
  const clients = [{ name: 'managed', digest: 'current' }, { name: 'owned', digest: 'another' }];
  const target = { targetUrl: 'http://127.0.0.1:4321', tier: 'fixture_preview' as const, clients };
  const binding = { operation, declared: true, bound: true, checked: false, path: 'owned/host-mount.ts' };
  const self = { ...binding, operation: 'application.status' };
  const status = { artifact: 'local-candidate', installation: 'unknown', risk: 'off', dataMode: 'fixture',
    clients, bindings: [self, binding] };
  let reply = () => Response.json({ ok: true, value: status });
  const fetchStatus = t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(url, target.targetUrl + '/api/actions/application.status');
    assert.equal(init.redirect, 'error');
    assert.ok(init.signal);
    return reply();
  });
  const previous = env.OPENLUP_STOREFRONT_ALLOW_LOCAL_TARGET;
  t.after(() => {
    if (previous === undefined) delete env.OPENLUP_STOREFRONT_ALLOW_LOCAL_TARGET;
    else env.OPENLUP_STOREFRONT_ALLOW_LOCAL_TARGET = previous;
  });
  env.OPENLUP_STOREFRONT_ALLOW_LOCAL_TARGET = '1';
  const local = t.mock.fn(async () => [operation]);
  for (const source of [local, target]) {
    for (const empty of [undefined, []]) assert.equal(await checkRequiredStoreOperations(empty, source), undefined);
    for (const invalid of [null, operation, [null], [operation, operation], ['checkout.create'], ['store.']]) {
      assert.match((await checkRequiredStoreOperations(invalid, source))!.file, /host\.requiredOperations/u);
    }
  }
  assert.equal(fetchStatus.mock.callCount(), 0);
  assert.equal(local.mock.callCount(), 0);
  assert.equal(await checkRequiredStoreOperations(required, target), undefined);
  const two = await checkRequiredStoreOperations([operation, 'store.second'], target);
  assert.match(two!.observed, /Missing registration for store\.second/u);
  assert.doesNotMatch(two!.observed, /packContents/u);
  reply = () => Response.json({ ok: true, value: { ...status, bindings: [self, { ...binding, bound: false }] } });
  assert.match((await checkRequiredStoreOperations(required, target))!.observed, /Missing registration/u);
  for (const value of [null, { ...status, dataMode: 'preview' }, { ...status, clients: clients.toReversed() },
    { ...status, clients: [clients[0], { name: 'owned', digest: 'stale' }] }, { ...status, bindings: [binding] },
    { ...status, bindings: [self, binding, binding] }, { ...status, bindings: [self, { ...binding, checked: true }] }]) {
    reply = () => Response.json({ ok: true, value });
    assert.match((await checkRequiredStoreOperations(required, target))!.observed, /Could not confirm/u);
  }
  for (reply of [() => Response.json({ ok: true, value: status }, { status: 503 }),
    () => Response.json({ ok: true, value: status, padding: 'x'.repeat(1_100_000) }),
    () => new Response('bad status payload'), () => { throw new Error('private timeout details'); }]) {
    const finding = await checkRequiredStoreOperations(required, target);
    assert.match(finding!.observed, /Could not confirm/u);
    assert.doesNotMatch(JSON.stringify(finding), /private timeout|bad status payload/u);
  }
  for (const [tier, dataMode] of [['fixture_preview', 'fixture'], ['postgres_sandbox', 'database']] as const) {
    const value = { ...status, dataMode };
    const success = { ok: true, value };
    for (const [label, envelope, fresh] of [
      ['no replay flag', success, true],
      ['explicitly fresh', { ...success, replayed: false }, true],
      ['replayed', { ...success, replayed: true }, false],
      ['null flag', { ...success, replayed: null }, false],
      ['string flag', { ...success, replayed: 'invalid' }, false],
      ['numeric flag', { ...success, replayed: 0 }, false],
      ['missing ok', { value }, false],
      ['nonboolean ok', { ok: 1, value }, false],
      ['missing value', { ok: true }, false],
      ['invalid status', { ok: true, value: { ...value, risk: 'on' } }, false],
      ['wrong tier', { ok: true, value: { ...value, dataMode: dataMode === 'fixture' ? 'database' : 'fixture' } }, false],
    ] as const) {
      await t.test(`${tier} application.status, ${label}`, async () => {
        reply = () => Response.json(envelope);
        const finding = await checkRequiredStoreOperations(required, { ...target, tier });
        if (fresh) assert.equal(finding, undefined);
        else assert.match(finding?.observed ?? '', /Could not confirm/u);
      });
    }
  }
});

test('external --target-url fixture gate proves a live running host even when runner owned modules are poisoned', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'openlup-external-gate-'));
  const runnerApp = join(temp, 'runner-store');
  try {
    // Ensure client build and fixture element exist before cloning into runner workspace.
    const buildCheck = spawnSync('npm', ['run', 'pretest:browser'], { cwd: root, encoding: 'utf8', timeout: 120_000 });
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

      const proofPath = join(runnerApp, 'owned', 'storefront-proof.json');
      const originalProof = await readFile(proofPath, 'utf8');
      const requiredProof = JSON.stringify({ ...JSON.parse(originalProof), host: { requiredOperations: ['store.packContents'] } });
      const hasDisabledRenewal = Object.values(configurations).some(config => sellsMode(config, 'subscription') && !config.renewal.enabled);
      const verifyMount = (...args: string[]) => {
        const result = spawnSync(process.execPath, ['lifecycle.mjs', 'verify', '--json', ...args],
          { cwd: runnerApp, env: inheritedTarget, encoding: 'utf8', timeout: 15_000 });
        const report = JSON.parse(result.stdout);
        const expectedUnsatisfied = hasDisabledRenewal || report.storefront.flows[0].proven.state === 'unmet';
        assert.equal(result.status, expectedUnsatisfied ? 1 : 2, result.stderr);
        assert.equal(report.state, expectedUnsatisfied ? 'unsatisfied' : 'unknown');
        assert.equal(report.candidate.database, 'unobserved');
        return report.storefront.flows[0].proven;
      };
      await writeFile(proofPath, JSON.stringify({ ...JSON.parse(originalProof), host: { requiredOperations: null } }));
      assert.match(JSON.stringify(verifyMount().findings), /host\.requiredOperations/u);
      await writeFile(proofPath, requiredProof);
      const missing = verifyMount();
      await writeFile(join(runnerApp, 'custom.mjs'), `import { env } from 'node:process';
        import { writeFileSync } from 'node:fs';
        if (env.OPENLUP_STOREFRONT_TARGET_URL === 'http://127.0.0.1:4321') writeFileSync('custom-called', '');
        export { createVerificationInput } from './verification-input.ts';`);
      assert.deepEqual(verifyMount('--app', './custom.mjs'), missing);
      assert.ok(existsSync(join(runnerApp, 'custom-called')));
      const mountPath = join(runnerApp, 'owned', 'host-mount.ts');
      const dispatched = join(temp, 'handler-called');
      await writeFile(mountPath, `import { writeFileSync } from 'node:fs';
        import { env } from 'node:process';
        if (env.OPENLUP_STOREFRONT_TARGET_URL) throw new Error('unexpected target in local mount');
        export const storeOperations = [{
          name: 'store.packContents', admission: 'public', parseInput: value => value,
          handler() { writeFileSync(${JSON.stringify(dispatched)}, 'called'); }
        }];`);
      const restored = verifyMount();
      // The verification module belongs to another application, whose own mount is empty.
      assert.equal((await createVerificationInput(runnerApp)).storefront?.proofFileRefusal, undefined);
      const mounted = await startFixtureHost(runnerApp, 'supplements');
      try {
        const prove = (origin: string) => spawnSync(process.execPath, [
          'lifecycle.mjs', 'proof', 'fixture', '--scenario', 'stale_quote', '--width', '1280',
          '--target-url', origin, '--allow-local-target',
        ], { cwd: runnerApp, env: { ...env, OPENLUP_STOREFRONT_BUILD_SOURCE: 'ci' }, encoding: 'utf8', timeout: 120_000 });
        // The runner's own mount cannot stand in for the selected target.
        const denied = prove(host.origin);
        assert.equal(denied.status, 1, denied.stdout + denied.stderr);
        assert.match(denied.stderr, /starter_publish_gate_refused[\s\S]*store\.packContents[\s\S]*owned\/host-mount\.ts/u);
        assert.doesNotMatch(denied.stdout, /Publish gate .*admitted/u);
        await writeFile(mountPath, "throw new Error('external runner must not import the mount');");
        const accepted = prove(mounted.origin);
        assert.equal(accepted.status, 0, accepted.stdout + accepted.stderr);
        assert.match(accepted.stdout, /Publish gate .*admitted/u);
        const failed = JSON.stringify(verifyMount().findings);
        assert.match(failed, /could not be composed/u);
        assert.doesNotMatch(failed, /external runner must not import/u);
        await writeFile(mountPath, 'export const storeOperations = [];');
        await writeFile(join(runnerApp, 'goal.json'), JSON.stringify({ configuration: 'supplements', client: 'managed',
          lines: [{ sku: 'ASTER-DAWN-60', quantity: 1, mode: 'one_time' }] }));
        const retained = verifyMount('--checkout', 'goal.json');
        assert.equal(retained.state, 'unmet');
        assert.match(JSON.stringify(retained.findings), /Missing registration for store\.packContents/u);
        await writeFile(mountPath, `import { z } from 'zod';
          export const storeOperations = [{ name: 'store.packContents', admission: 'public',
            input: z.object({}), result: z.object({}), handler() { throw new Error('must not dispatch'); } }];`);
        assert.doesNotMatch(JSON.stringify(verifyMount().findings), /store\.packContents/u);
      } finally {
        await mounted.close();
      }
      assert.equal(existsSync(dispatched), false);
      assert.equal(missing.state, 'unmet');
      assert.match(JSON.stringify(missing.findings), /store\.packContents[\s\S]*owned\/host-mount\.ts/u);
      assert.doesNotMatch(JSON.stringify(restored.findings), /store\.packContents/u);
      await writeFile(proofPath, originalProof);
      await rm(join(runnerApp, '.context/storefront-verdicts'), { recursive: true, force: true });

      const poison = "throw new Error('poisoned_merchant_code_imported');\n";
      for (const file of ['store.config.ts', 'market.config.ts', 'acquisition-addresses.ts', 'copy.ts', 'payment-rail.ts']) {
        await writeFile(join(runnerApp, 'owned', file), poison);
      }

      const proofContent = await readFile(join(runnerApp, 'owned', 'storefront-proof.json'), 'utf8');
      assert.ok(JSON.parse(proofContent).configurations.includes('supplements'));

      const ciEnv = { ...env, OPENLUP_STOREFRONT_BUILD_SOURCE: 'ci' };

      // Without OPENLUP_STOREFRONT_BUILD_SOURCE=ci in the caller environment, the publish gate refuses claimed provenance.
      const claimedRun = spawnSync(process.execPath, [
        'lifecycle.mjs', 'proof', 'fixture',
        '--scenario', 'stale_quote',
        '--width', '1280',
        '--target-url', host.origin,
        '--allow-local-target',
      ], {
        cwd: runnerApp,
        env: { ...env },
        encoding: 'utf8',
        timeout: 120_000,
      });
      assert.notEqual(claimedRun.status, 0, `${claimedRun.stdout}\n${claimedRun.stderr}`);
      assert.match(claimedRun.stderr, /^starter_publish_gate_refused/u);
      await rm(join(runnerApp, '.context/storefront-verdicts'), { recursive: true, force: true });

      const [run, nonFlowRun] = await Promise.all([
        runNodeAsync([
          'lifecycle.mjs', 'proof', 'fixture',
          '--scenario', 'stale_quote',
          '--width', '1280',
          '--target-url', host.origin,
          '--allow-local-target',
        ], {
          cwd: runnerApp,
          env: ciEnv,
          timeoutMs: 120_000,
        }),
        runNodeAsync([
          'lifecycle.mjs', 'proof', 'fixture',
          '--scenario', 'client_action_pending_reload_return',
          '--width', '1280',
          '--target-url', host.origin,
          '--allow-local-target',
        ], {
          cwd: runnerApp,
          env: ciEnv,
          timeoutMs: 120_000,
        }),
      ]);
      assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
      assert.match(run.stdout, /Publish gate \(fixture_preview\): admitted \(supplements\)/u);
      const list = await readdir(join(runnerApp, '.context/storefront-verdicts'));
      const verdictName = list.filter(name => name.startsWith('stale_quote.1280.') && name.endsWith('.json')).sort().at(-1);
      assert.ok(verdictName, `expected stale_quote verdict in ${list.join(', ')}`);
      const verdict = JSON.parse(await readFile(resolve(runnerApp, '.context/storefront-verdicts', verdictName), 'utf8'));
      assert.equal(verdict.build.source, 'ci');
      assert.equal(verdict.harness.adapter.kind, 'default');
      assert.equal(verdict.harness.observer, 'fixture');

      // Single-scenario proof outside the required flow tier also completes the publish gate cleanly.
      assert.equal(nonFlowRun.status, 0, `${nonFlowRun.stdout}\n${nonFlowRun.stderr}`);
      assert.match(nonFlowRun.stdout, /Publish gate \(fixture_preview\): admitted \(supplements\)/u);

      if (useBrowser) {
        // Swapped client build on the target origin must fail with clients_mismatch instead of being admitted.
        const indexHtmlPath = join(runnerApp, 'dist', 'index.html');
        const originalHtml = await readFile(indexHtmlPath, 'utf8');
        await writeFile(indexHtmlPath, `${originalHtml}\n<!-- swapped-build-marker -->\n`);
        const swappedRun = spawnSync(process.execPath, [
          'lifecycle.mjs', 'proof', 'fixture',
          '--scenario', 'stale_quote',
          '--width', '1280',
          '--target-url', host.origin,
          '--allow-local-target',
        ], {
          cwd: runnerApp,
          env: ciEnv,
          encoding: 'utf8',
          timeout: 120_000,
        });
        await writeFile(indexHtmlPath, originalHtml);
        assert.notEqual(swappedRun.status, 0, `${swappedRun.stdout}\n${swappedRun.stderr}`);
        assert.match(`${swappedRun.stdout}\n${swappedRun.stderr}`, /clients_mismatch/u);
        assert.doesNotMatch(swappedRun.stdout, /Publish gate \(fixture_preview\): admitted/u);

        // Also exercise the browserless CI fallback path locally so bare-runner environments stay verified.
        await rm(join(runnerApp, 'node_modules'), { recursive: true, force: true });
        await linkRunnerNodeModules(rootModules, runnerApp, true);
        const shimRun = spawnSync(process.execPath, [
          'lifecycle.mjs', 'proof', 'fixture',
          '--scenario', 'stale_quote',
          '--width', '1280',
          '--target-url', host.origin,
          '--allow-local-target',
        ], {
          cwd: runnerApp,
          env: ciEnv,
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
});

test('external proof postgres creates .context when absent and ships full routes without storefront-proof.json', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'openlup-pg-gate-context-'));
  const runnerApp = join(temp, 'clean-runner');
  const stubBin = join(temp, 'bin');
  let mode: 'ok' | 'http500' | 'badpayload' | 'redirect' | 'hang' | 'oversized' = 'ok';
  let targetConfig: unknown = selectConfiguration('supplements');
  let status: unknown;
  let probes = 0;
  const server = createServer((req, res) => {
    if (req.url === '/api/actions/application.status') {
      probes++;
      res.writeHead(200).end(JSON.stringify({ ok: true, value: status }));
      return;
    }
    if (req.url === '/api/config') {
      if (mode === 'http500') { res.writeHead(500).end(); return; }
      if (mode === 'badpayload') { res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ config: { id: 'supplements' } })); return; }
      if (mode === 'redirect') { res.writeHead(302, { location: 'https://redirected.example.com/api/config' }).end(); return; }
      if (mode === 'hang') { res.writeHead(200, { 'content-type': 'application/json' }); res.write('{"config":'); return; }
      if (mode === 'oversized') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"padding":"' + 'x'.repeat(1_100_000) + '"}');
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        config: targetConfig,
      }));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>(resolveReady => server.listen(0, '127.0.0.1', resolveReady));
  const addr = server.address() as { port: number };
  const origin = `http://127.0.0.1:${addr.port}`;
  const priorAllowLocal = env.OPENLUP_STOREFRONT_ALLOW_LOCAL_TARGET;
  try {
    await assert.rejects(() => loadProofConfigurations(root, origin, { allowLocal: false }), (err: unknown) => {
      assert.match(String(err), /starter_proof_target_url_private/u);
      assert.equal(typeof (err as Record<string, unknown>).observed, 'string');
      return true;
    });
    await assert.rejects(() => loadProofConfigurations(root, 'http://169.254.169.254', { allowLocal: false }), /starter_proof_target_url_private/u);
    await assert.rejects(() => loadProofConfigurations(root, 'http://10.0.0.1', { allowLocal: false }), /starter_proof_target_url_private/u);
    await assert.rejects(() => { mode = 'http500'; return loadProofConfigurations(root, origin, { allowLocal: true }); }, /starter_target_config_unavailable/u);
    await assert.rejects(() => { mode = 'badpayload'; return loadProofConfigurations(root, origin, { allowLocal: true }); }, /starter_target_config_invalid/u);
    await assert.rejects(() => { mode = 'redirect'; return loadProofConfigurations(root, origin, { allowLocal: true }); }, (err: unknown) => {
      assert.match(String(err), /starter_target_config_unavailable/u);
      assert.equal(typeof (err as Record<string, unknown>).observed, 'string');
      return true;
    });
    await assert.rejects(() => { mode = 'hang'; return loadProofConfigurations(root, origin, { allowLocal: true, timeoutMs: 150 }); }, (err: unknown) => {
      assert.match(String(err), /starter_target_config_unavailable/u);
      assert.equal(typeof (err as Record<string, unknown>).observed, 'string');
      return true;
    });
    await assert.rejects(() => { mode = 'oversized'; return loadProofConfigurations(root, origin, { allowLocal: true }); }, /starter_target_config_too_large/u);
    const cliConfigInvalid = await new Promise<{ status: number | null; stderr: string }>((resolveRun, rejectRun) => {
      const child = spawn(process.execPath, [
        'lifecycle.mjs', 'proof', 'fixture', '--scenario', 'stale_quote', '--width', '1280',
        '--target-url', origin, '--allow-local-target',
      ], { cwd: root });
      let stderr = '';
      child.stderr.on('data', chunk => { stderr += String(chunk); });
      child.on('error', rejectRun);
      child.on('close', status => resolveRun({ status, stderr }));
    });
    assert.equal(cliConfigInvalid.status, 2);
    assert.match(cliConfigInvalid.stderr, /^starter_target_config_too_large\nPath: .+\nObserved: .+\nCause: .+\nFix: .+\nRecheck: /u);
    mode = 'ok';
    env.OPENLUP_STOREFRONT_ALLOW_LOCAL_TARGET = '1';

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

    const shipped = selectConfiguration('supplements'), { classic } = shipped.subscriptionOffers;
    const subscriptionLink = async (subscriptionOffers: unknown) => {
      targetConfig = { ...shipped, subscriptionOffers };
      return (await readStorefrontProof(runnerApp, 'postgres_sandbox', undefined, origin)).proofFile.routes?.selectionEntry?.subscription;
    };
    const evenOnly = Object.fromEntries(Object.keys(classic.bySku).map(sku => [sku, [{ days: classic.days, quantities: { kind: 'range', min: 2, max: 98, step: 2 } }]]));
    assert.equal(await subscriptionLink({ ...shipped.subscriptionOffers, classic: { ...classic, bySku: evenOnly } }),
      '/cart?mode=subscription&line=ASTER-DAWN-60%3A2');
    for (const unreadable of [undefined, {}, { classic: {} }]) {
      assert.equal(await subscriptionLink(unreadable), '/cart?mode=subscription&line=ASTER-DAWN-60%3A1');
    }
    targetConfig = shipped;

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
      "const runId = runnerEnv.OPENLUP_STOREFRONT_PROOF_RUN;",
      "const verdict = {",
      "  formatVersion: 1, runId, completedAt: '2029-01-15T00:00:00.000Z',",
      "  scenario: 'lost_response_reload', tier: 'postgres_sandbox', profile: 'supplements', channel: 'browser_ui', width: 1280,",
      "  result: expected.result,",
      "  control: { kind: scenario.control.kind, ...(scenario.control.kind === 'omit_action' ? { action: scenario.control.action } : {}), negates: scenario.control.negates ?? null, applied: scenario.control.kind !== 'none' },",
      "  stimulus: {}, steps: [], findings: [],",
      "  build: identity.build,",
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
    const runGate = (source: 'claimed' | 'ci') => new Promise<{ status: number | null; stdout: string; stderr: string }>((resolveRun, rejectRun) => {
      const child = spawn(process.execPath, [
        'lifecycle.mjs', 'proof', 'postgres',
        '--scenario', 'lost_response_reload',
        '--target-url', origin,
        '--allow-local-target',
        '--database-url', 'postgresql://u@127.0.0.1:5432/db',
      ], { cwd: runnerApp, env: { ...env, OPENLUP_STOREFRONT_BUILD_SOURCE: source, PATH: `${stubBin}:${env.PATH ?? ''}` }, stdio: ['ignore', 'pipe', 'pipe'] });
      let stdout = '', stderr = '';
      child.stdout.on('data', chunk => { stdout += String(chunk); });
      child.stderr.on('data', chunk => { stderr += String(chunk); });
      child.on('error', rejectRun);
      child.on('close', status => resolveRun({ status, stdout, stderr }));
    });
    const pgRun = await runGate('claimed');
    assert.equal(pgRun.status, 1, `${pgRun.stdout}\n${pgRun.stderr}`);
    assert.doesNotMatch(pgRun.stderr, /ENOENT/u);
    assert.match(pgRun.stderr, /^starter_publish_gate_refused/u);
    assert.equal((await readFile(capturedFile, 'utf8')).trim(), 'postgresql://u@127.0.0.1:5432/db');
    assert.equal(existsSync(join(runnerApp, '.context')), true);
    assert.equal(probes, 0);

    // Drive the PostgreSQL CLI gate with a synthetic package verdict, varying only the advertised registration.
    const { build } = await storefrontBuildIdentity(runnerApp, absentProof);
    const binding = { operation: 'application.status', declared: true, bound: true, checked: false };
    const database = { artifact: 'local-candidate', installation: 'unknown', risk: 'off', dataMode: 'database', clients: build.clients };
    const proofFile = join(runnerApp, 'owned/storefront-proof.json');
    await writeFile(proofFile, JSON.stringify({ ...absentProof.proofFile, host: { requiredOperations: ['store.packContents'] } }));
    status = { ...database, bindings: [binding] };
    const missing = await runGate('ci');
    assert.equal(missing.status, 1, missing.stdout + missing.stderr);
    assert.match(missing.stderr, /starter_publish_gate_refused[\s\S]*Missing registration for store\.packContents/u);
    status = { ...database, bindings: [binding, { ...binding, operation: 'store.packContents' }] };
    const accepted = await runGate('ci');
    assert.equal(accepted.status, 0, accepted.stdout + accepted.stderr);
    assert.match(accepted.stdout, /Publish gate \(postgres_sandbox\): admitted/u);
    assert.equal(probes, 2);
    const untrusted = await runGate('claimed');
    assert.equal(untrusted.status, 1);
    assert.match(untrusted.stderr, /recorded build\.source=claimed/u);
    assert.equal(probes, 2);
    await writeFile(proofFile, JSON.stringify({ ...absentProof.proofFile, host: { requiredOperations: null } }));
    const invalid = await runGate('ci');
    assert.equal(invalid.status, 1);
    assert.match(invalid.stderr, /starter_publish_gate_refused[\s\S]*host\.requiredOperations/u);
    assert.equal(probes, 2);
  } finally {
    if (priorAllowLocal === undefined) delete env.OPENLUP_STOREFRONT_ALLOW_LOCAL_TARGET;
    else env.OPENLUP_STOREFRONT_ALLOW_LOCAL_TARGET = priorAllowLocal;
    server.close();
    await rm(temp, { recursive: true, force: true });
  }
});
