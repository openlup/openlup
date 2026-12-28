import { readFileSync } from 'node:fs';
import { copyFile, cp, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, relative } from 'node:path';
import { env } from 'node:process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { execFile, spawn, spawnSync } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { createHash } from 'node:crypto';
import type { JSONReport, JSONReportSuite } from '@playwright/test/reporter';
import pg from 'pg';
import { assertCanaryImage, assertCommerceExpectations, assertDatabaseAccountCatalogueContracts, assertDatabaseQuoteParity, acquireStarterPostgres, browserArguments, browserReportName, classifyTestFailure, failedTestSummaries, formatFailedTests, reportFailedTests, formatTestDurations, reportTestDurations, testDurationSummaries, starterBrowserFailure, browserContainerArguments, canaryPurchasePattern, capturePrivateValues, catalogueUpgradeGroupIndex, FIXTURE_PART_PHASES, FIXTURE_PARTS, parseArguments, resolveBrowserImage, runStarterImageCanary, runBrowserGroups, runCatalogueUpgrade, scanPrivateOutput, withCleanup, withConnectionCleanup, writeBrowserFixtures, watchStarterHost } from './starter-browser-ci.mjs';
import { assertScaffoldVerdictBinding, assertMixedPurchaseEvidence, browserDatabaseArgs, mixedPurchaseSelection, ownedExclusiveReviewTests, prepareMixedPurchase, proveRetainedFixtureHistory, proveScaffoldFixture, readInstalledFixtureCatalogue, runFixtureStateWitness, runRequiredBrowserWitness, scaffoldBrowserTitles } from './starter-browser-ci.mjs';
import { imageReference, readCiImage } from './ci-image-pull.mjs';
import { decideBrowserGroupRetry, defaultRetryBudgetMs, runBrowserGroups as runBrowserGroupsWithRetry, starterBrowserRetryBudgetMs, withCleanup as withGroupCleanup } from './starter-browser-ci.mjs';
import { browserCommandTimeoutMs, groupCommandTimeoutMs, readSelectedStorefrontProof, reportFixtureProof, storefrontProofCommandTimeoutMs, storefrontVerdictDirectory } from './starter-browser-ci.mjs';
import { accountCareGroupIndex, browserGroupNeedsCatalogueTemplate, browserJourneyGroups, catalogueProductsGroupIndex, remainderGroupIndex, storefrontProofGroupIndex } from '../examples/neutral-store/browser-groups.mjs';
import { configurations } from '../examples/neutral-store/owned/store.config.ts';

const args = ['--manifest', '/tmp/packs/packages-manifest.json', '--expected-commit', 'a'.repeat(40)];
const execFileAsync = promisify(execFile);

function listedJourneys(suite: JSONReportSuite, parents: string[] = []): { id: string; file: string; title: string }[] {
  const path = [...parents, suite.title];
  return [
    // The reporter merges projects under one spec, so identify each journey by project and title path.
    ...suite.specs.flatMap(spec => spec.tests.map(({ projectId, projectName }) => ({
      id: JSON.stringify([projectId, spec.file, ...path, spec.title]),
      file: spec.file,
      title: [projectName, ...path, spec.title].join(' › '),
    }))),
    ...(suite.suites ?? []).flatMap(child => listedJourneys(child, path)),
  ];
}

describe('installed starter browser CI', () => {
  it('requires passes for the installed state catalogue and every named fixture behavior', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'fixture-results-'));
    const installed = join(directory, 'node_modules/@openlup/platform');
    const report = join(directory, 'report.json');
    const logger = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await mkdir(installed, { recursive: true });
      await writeFile(join(directory, 'package.json'), '{}');
      await writeFile(join(installed, 'package.json'), JSON.stringify({ exports: { './storefront/testing': './testing.mjs' } }));
      const { storefrontFixtureStates } = await import('@openlup/platform/storefront/testing');
      const states = [...storefrontFixtureStates, { id: 'browse.synthetic' }];
      await writeFile(join(installed, 'testing.mjs'), `export const storefrontFixtureStates = ${JSON.stringify(states)};`);
      const catalogue = await readInstalledFixtureCatalogue(directory);
      const required = [
        'fixture address opens browse.synthetic',
        'exclusive fixture quotes render tax and payable',
        'exclusive one-time review clears assent when tax changes at the same payable',
        'exclusive subscription merchandise-only revalidation clears assent at 320 pixels',
        'exclusive subscription merchandise-only revalidation clears assent at 1280 pixels',
        'exclusive tax-added state sheet captures both widths',
        'exclusive embedded orders retain frozen tax and payable',
        'owned client uses shared transport on a supplied build',
        'fixture HTTP account and catalogue contracts preserve session and binding reach',
        'fixture HTTP intake retains unavailable bindings and operator admission',
        'fixture HTTP quote contract one_time',
        'fixture HTTP quote contract subscription',
        'fixture checkout checks fresh totals and preserves refuse_changed replay',
        'fixture checkout checks fresh totals and preserves update_in_place replay',
        'the state sheet captures staged card retry and resumed handoff',
        'fixture price change requires a second review before creating an order',
        'a failed element load remounts without sending a payment command',
        'a declined card retry returns an element for the same attempt',
        'the card binding retains card-only options and waits for authority',
        'the fixture element reload and return scenario passes at 320 pixels',
      ];
      const synthetic = required[0];
      const titles = [...storefrontFixtureStates.map(({ id }) => `fixture address opens ${id}`), ...required];
      const check = (changed?: string, status?: 'skipped' | 'failed', commandFails = false) => runFixtureStateWitness(catalogue, {
        report, privateValues: ['private-detail'],
        run: async () => {
          await writeFile(report, JSON.stringify({ suites: [{ specs: titles
            .filter(title => status || title !== changed)
            .map(title => ({ title, file: 'fixture-mode.spec.ts', line: 42, tests: [{ projectName: 'chromium',
              status: title === changed && status === 'failed' ? 'unexpected' : 'expected',
              results: [{ status: title === changed ? status : 'passed', duration: 10,
                errors: [{ message: 'Error: expect(locator).toBeVisible() failed\nReceived: private-detail' }] }],
            }] })) }] }));
          if (commandFails) await execFileAsync(process.execPath, ['-e', 'process.exit(1)']);
        },
      });
      // Omission first so restoring a literal state list exposes the missing synthetic requirement.
      for (const title of required) {
        await expect(check(title)).rejects.toThrow('starter_browser_witness_results_missing');
        expect(logger).toHaveBeenLastCalledWith(expect.stringContaining('Recheck: Rerun the starter browser command with --tier fixture.'));
        expect(logger).toHaveBeenCalledWith(`Starter named fixture states missing passes: ${title}`);
        logger.mockClear();
      }
      await expect(check(synthetic, 'skipped')).rejects.toThrow('starter_browser_witness_results_missing');
      await expect(check(synthetic, 'failed')).rejects.toThrow('starter_browser_witness_results_missing');
      logger.mockClear();
      await expect(check(synthetic, 'failed', true)).rejects.toThrow('starter_browser_fixture_states_failed');
      expect(logger).toHaveBeenCalledWith('Starter browser failed test: [chromium] fixture address opens browse.synthetic (fixture-mode.spec.ts:42, 10 ms): expect.toBeVisible');
      expect(logger).toHaveBeenLastCalledWith(expect.stringContaining('Recheck: Rerun the starter browser command with --tier fixture.'));
      expect(logger.mock.calls.flat().join('\n')).not.toContain('private-detail');
      await expect(check()).resolves.toBeUndefined();
    } finally {
      logger.mockRestore();
      await rm(directory, { recursive: true });
    }
  });

  it('refuses a missing installed fixture catalogue before the hosted command downloads Chromium', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'fixture-catalogue-'));
    try {
      const packDir = join(directory, 'packs');
      const manifest = join(packDir, 'packages-manifest.json');
      const commands = join(directory, 'commands');
      const workspace = fileURLToPath(new URL('../', import.meta.url));
      const commit = (await execFileAsync('git', ['rev-parse', 'HEAD'])).stdout.trim();
      await mkdir(packDir);
      const packages = await Promise.all(['core', 'outbox', 'platform'].map(async name => {
        const { version } = JSON.parse(await readFile(join('packages', name, 'package.json'), 'utf8'));
        const filename = `openlup-${name}.tgz`;
        await writeFile(join(packDir, filename), name);
        return { name: `@openlup/${name}`, version, filename,
          sha256: createHash('sha256').update(name).digest('hex'),
          integrity: 'sha512-' + createHash('sha512').update(name).digest('base64') };
      }));
      await writeFile(manifest, JSON.stringify({ schemaVersion: 2, commit, packages }));
      const testing = createRequire(import.meta.url).resolve('@openlup/platform/storefront/testing');
      const testingFile = relative(join(workspace, 'packages/platform'), testing);
      const testingSource = await readFile(testing, 'utf8');
      const withoutCatalogue = testingSource.replace(/^export \{ storefrontFixtureStates \} from .*;\n/mu, '');
      expect(withoutCatalogue).not.toBe(testingSource);
      // Substitute package installation and record any attempt to run the browser installer.
      await writeFile(join(directory, 'npm'), `#!/usr/bin/env node
const { appendFileSync, cpSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } = require('node:fs');
const { dirname, join } = require('node:path');
const { argv, exit } = require('node:process');
const commands = ${JSON.stringify(commands)};
const workspace = ${JSON.stringify(workspace)};
const lockfile = 'package-lock.json';
const readJson = file => JSON.parse(readFileSync(file, 'utf8'));
if (argv[2] === 'install' && argv.includes('--package-lock-only')) {
  appendFileSync(commands, 'install --package-lock-only\\n');
  const application = readJson('package.json');
  const react = application.devDependencies.react;
  const manifest = ${JSON.stringify(manifest)};
  const packages = { '': application, 'node_modules/react': {
    version: react, resolved: 'https://registry.npmjs.org/react/-/react-' + react + '.tgz',
  } };
  for (const { name, version, filename, integrity } of readJson(manifest).packages) {
    packages['node_modules/' + name] = {
      version, integrity, resolved: 'file:' + realpathSync(join(dirname(manifest), filename)),
    };
  }
  writeFileSync(lockfile, JSON.stringify({ lockfileVersion: 3, packages }));
  exit(0);
}
appendFileSync(commands, argv[2] + '\\n');
if (argv[2] !== 'ci') exit(1);
if (!readJson(lockfile).packages['node_modules/react']) {
  console.error('Missing: react@' + readJson('package.json').devDependencies.react + ' from lock file');
  exit(1);
}
for (const name of ['core', 'outbox', 'platform']) {
  const installed = join('node_modules/@openlup', name);
  mkdirSync(installed, { recursive: true });
  cpSync(join(workspace, 'packages', name, 'package.json'), join(installed, 'package.json'));
  cpSync(join(workspace, 'packages', name, 'dist'), join(installed, 'dist'), { recursive: true });
}
for (const name of ['pg', 'zod']) symlinkSync(join(workspace, 'node_modules', name), join('node_modules', name), 'dir');
writeFileSync(join('node_modules/@openlup/platform', ${JSON.stringify(testingFile)}), ${JSON.stringify(withoutCatalogue)});
mkdirSync('node_modules/@playwright/test', { recursive: true });
writeFileSync('node_modules/@playwright/test/cli.js', ${JSON.stringify(
    `import { appendFileSync } from 'node:fs'; appendFileSync(${JSON.stringify(commands)}, 'browser install\\n'); process.exitCode = 1;`,
  )});
`, { mode: 0o755 });
      const { status, stderr } = spawnSync(process.execPath, ['--experimental-strip-types', 'scripts/starter-browser-ci.mjs',
        '--manifest', manifest, '--expected-commit', commit, '--tier', 'fixture'],
      { encoding: 'utf8', env: { ...env, PATH: directory + delimiter + env.PATH } });
      expect(status).toBe(1);
      expect.soft(await readFile(commands, 'utf8')).toBe('install --package-lock-only\nci\ninstall --package-lock-only\nci\n');
      expect(stderr).toContain(`starter_browser_fixture_catalogue_missing
Observed: @openlup/platform/storefront/testing does not export a storefrontFixtureStates array.
Cause: The installed @openlup/platform package is missing the fixture state catalogue.
Fix: Use a candidate package that exports storefrontFixtureStates from @openlup/platform/storefront/testing.
Recheck: Rerun the starter browser command with --tier fixture.`);
    } finally { await rm(directory, { recursive: true }); }
  });

  it('keeps scaffold refusals at the CLI boundary without publishing command output', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'scaffold-diagnostic-'));
    try {
      await mkdir(join(directory, 'owned'));
      await writeFile(join(directory, 'owned/storefront-proof.json'), '{}');
      await writeFile(join(directory, 'package-lock.json'), '{}');
      const run = async () => ({ status: 1, output: 'private command output' });
      await expect(proveScaffoldFixture(directory, run).catch(error => {
        const failure = starterBrowserFailure(error, 'scaffold_fixture_proof');
        expect(failure.message).not.toContain('private command output');
        throw failure;
      })).rejects.toThrow(/^starter_scaffold_create\nObserved: The scaffold step exited with 1; expected 0\.\nCause: .*\nFix: .*\nRecheck: .*--tier fixture/u);
    } finally { await rm(directory, { recursive: true }); }
  });

  it('reports failed preview tests and safe assertion messages from piped CI output', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'scaffold diagnostic-'));
    const title = 'scaffold preview serves live owned checkout with the fixture label';
    const privateDetail = 'token=' + 'fixture-only'.repeat(3);
    const messages = ['Timed out: printed owned development origin', 'Owned cart fixture preview banner count'];
    const withheld = 'The message is withheld because it can hold private values';
    // The spec does not hold these messages. Only known calls, reasons and error names are printed.
    const others = [
      ['Error', 'page.reload: net::ERR_ABORTED; maybe frame was detached?', 'page.reload: net::ERR_ABORTED'],
      ['Error', `page.goto: net::ERR_CONNECTION_REFUSED at ${privateDetail}`, 'page.goto: net::ERR_CONNECTION_REFUSED'],
      ['Error', 'page.reload: Protocol error (Page.reload): Not attached to an active page', 'page.reload: Protocol error (Page.reload): Not attached to an active page'],
      ['TimeoutError', 'locator.click: Timeout 30000ms exceeded.', 'locator.click: Timeout exceeded'],
      ['TimeoutError', 'page.waitForEvent: Timeout 10000ms exceeded while waiting for event "console"', 'page.waitForEvent: Timeout exceeded'],
      ...['browser.newPage', 'browser.close', 'page.close', 'locator.click'].map(call =>
        ['Error', `${call}: Target page, context or browser has been closed`, `${call}: Target page, context or browser has been closed`] as const),
      ['Error', 'page.goto: net::ERR_EXAMPLE_VALUE', `Error in page.goto. ${withheld}`],
      ['Error', 'page.goto: net::ERR_ABORTED_EXAMPLE', `Error in page.goto. ${withheld}`],
      ['Error', 'page.goto: Timeout 4815ms exceeded_example', `Error in page.goto. ${withheld}`],
      ['Error', 'test timed out after 4815ms', `Error. ${withheld}`],
      ['Error', 'starter_example_value', `Error. ${withheld}`],
      ['Error', 'node:assert/strict', `Error. ${withheld}`],
      ['Error', 'import assert from', `Error. ${withheld}`],
      ['Error', 'browserType.launch: Executable does not exist at /example', `Error in browserType.launch. ${withheld}`],
      ['TypeError', 'expect(locator).toFixtureOnly() example', `TypeError. ${withheld}`],
      ['Error', '    at SPEC_URL:3:2', `Error. ${withheld}`],
      ['Error', 'SIGTERM', `Error. ${withheld}`],
      ['Error', 'expect(locator).toBeVisible() failed\nReceived: example', 'expect.toBeVisible failed'],
      ['TypeError', privateDetail, `TypeError. ${withheld}`],
      ...['AggregateError', 'EvalError', 'URIError'].map(name => [name, privateDetail, `${name}. ${withheld}`] as const),
      ['ExampleValue', 'example value', withheld],
      ['Error', 'example\nReceived: browser/dev-loop.proof.ts:4815:2\n    at browser/dev-loop.proof.ts:4815:2', `Error. ${withheld}`],
      ['TypeError', 'example\nReceived: SPEC_URL:4815:2\n    at SPEC_URL:4815:2', `TypeError. ${withheld}`],
      ['TypeError', 'example\n    at SPEC_URL:3:2\n    at check (SPEC_URL:4:2)', `TypeError. ${withheld}`],
      ['TypeError', 'example\rexample\n    at SPEC_URL:3:2', `TypeError. ${withheld}`],
      ['TypeError', 'example\r  stack: |-\n    at SPEC_URL:3:2', `TypeError. ${withheld}`],
      ['TypeError', 'example\u2028  name: \'RangeError\'\n    at SPEC_PATH:3:2', `TypeError. ${withheld}`],
    ] as const;
    try {
      await mkdir(join(directory, 'owned'));
      await mkdir(join(directory, 'browser'));
      const proof = join(directory, 'owned/storefront-proof.json');
      await writeFile(proof, '{}');
      await writeFile(join(directory, 'package-lock.json'), '{}');
      await writeFile(join(directory, 'browser/dev-loop.proof.ts'), `
        import assert from 'node:assert/strict';
        import test from 'node:test';
        import { env } from 'node:process';
        const { privateDetail, others } = JSON.parse(env.PREVIEW_FAILURES);
        assert(!process.stdout.isTTY && !process.stderr.isTTY);
        console.error(${JSON.stringify(directory)}, 'SIGTERM');
        test(${JSON.stringify(title)}, () => (function until(detail, label) { throw new Error('Timed out: ' + label + detail); })('', '${messages[0]!.slice('Timed out: '.length)}', 30_000));
        test(${JSON.stringify(title)}, () => ((detail, label) => { throw new Error(label + detail); })('\\nExpected: 1\\nReceived: ' + privateDetail + '\\n' + process.cwd(), '${messages[1]}'));
        for (const [name, message] of others) test('scaffold preview ' + process.cwd(), () => { throw Object.assign(new Error(message.replaceAll('SPEC_URL', import.meta.url).replaceAll('SPEC_PATH', import.meta.filename)), { name }); });
        test('scaffold preview path', () => { const error = new Error('SIGTERM'); error.stack = error.stack.replaceAll(import.meta.url, import.meta.filename); throw error; });
        test('scaffold preview value', () => assert.equal(privateDetail, false, 'Owned preview listener stops'));
        test('scaffold preview match', () => assert.match(privateDetail, /^example$/u, 'Preview proxies the managed operator route'));
        test('scaffold preview change', () => assert.notEqual(privateDetail, privateDetail, 'The checkout source edit must change the heading'));
        test('scaffold preview deadline', { timeout: 50 }, () => new Promise(done => setTimeout(done, 200)));
      `);
      const run = vi.fn(async (file: string, args: string[], additions?: NodeJS.ProcessEnv) => {
        if (args[0] === 'lifecycle.mjs') {
          await writeFile(proof, JSON.stringify({ host: { client: { dependencyMode: 'application' } } }));
          return { status: 0, output: '' };
        }
        const result = spawnSync(file, args, {
          cwd: directory, env: { ...env, ...additions, CI: 'true', PREVIEW_FAILURES: JSON.stringify({ privateDetail, others }) },
          stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8',
        });
        expect(result.status).toBe(1);
        expect(result.stdout).toContain(privateDetail);
        expect(result.stdout).toContain(directory);
        return { status: result.status!, output: result.stdout };
      });
      await expect(proveScaffoldFixture(directory, run).catch(error => {
        const failure = starterBrowserFailure(error, 'scaffold_fixture_proof', [privateDetail]);
        expect(failure.message).not.toContain(privateDetail);
        expect(failure.message).not.toContain(directory);
        const at = 'At: browser/dev-loop.proof.ts,';
        expect(failure.message.split('\nFailed test: ').slice(1).map((report, index, all) => {
          // Only the last failure is followed by the common part of the report.
          const lines = report.split('\n');
          return index < all.length - 1 ? lines : lines.slice(0, 3);
        })).toEqual([
          ...messages.map((message, index) => [title, `Failure: ${message}`, `${at} line ${index + 8}`]),
          ...others.map(([, , message]) => ['browser/dev-loop.proof.ts', `Failure: ${message}`, `${at} line 10`]),
          ['browser/dev-loop.proof.ts', `Failure: Error. ${withheld}`, `${at} line 11`],
          // Node gives the values of these checks in fields of their own.
          ['browser/dev-loop.proof.ts', 'Failure: Owned preview listener stops', `${at} line 12`],
          ['browser/dev-loop.proof.ts', 'Failure: Preview proxies the managed operator route', `${at} line 13`],
          ['browser/dev-loop.proof.ts', 'Failure: The checkout source edit must change the heading', `${at} line 14`],
          ['browser/dev-loop.proof.ts', 'Failure: The test reached its time limit', `${at} the test at line 15`],
        ]);
        // The scan reads the whole report, so a private value in any part of it withholds all of it.
        for (const part of [title, messages[0]!, withheld, 'OPENLUP_TEST_SCAFFOLD_BROWSER=1'])
          expect(starterBrowserFailure(error, 'scaffold_fixture_proof', [part]).message).not.toContain(part);
        throw failure;
      })).rejects.toThrow(/^starter_scaffold_live_preview\nObserved: Node test exited with 1\./u);
      expect(run).toHaveBeenCalledTimes(2);
      // A copy without the spec still gives the report of the preview.
      await rm(join(directory, 'browser/dev-loop.proof.ts'));
      await writeFile(proof, '{}');
      const missing = async (_file: string, args: string[]) => {
        if (args[0] !== 'lifecycle.mjs') return { status: 1, output: '' };
        await writeFile(proof, JSON.stringify({ host: { client: { dependencyMode: 'application' } } }));
        return { status: 0, output: '' };
      };
      await expect(proveScaffoldFixture(directory, missing)).rejects.toThrow(/^starter_scaffold_live_preview\n/u);
    } finally { await rm(directory, { recursive: true }); }
  });

  it('binds each admitted scaffold verdict to its manifest run, the candidate build and an owned create and read', async () => {
    const { storefrontScenarios } = await import('@openlup/platform/storefront/testing');
    const identity = { packages: [{ name: '@openlup/platform', version: '1.0.0', integrity: 'sha512-candidate' }],
      clients: [{ name: 'managed', digest: 'sha256:managed' }, { name: 'owned', digest: 'sha256:owned' }] };
    const owned = 'owned:sha256:owned';
    const step = (run: string, index: number, phase: string, values: { action?: string; expectedAnchor?: string; observed?: string[]; operations?: string[] } = {}) => ({
      run, index, phase, action: values.action ?? null, expectedAnchor: values.expectedAnchor ?? null, observedAnchors: values.observed ?? [],
      commands: (values.operations ?? []).map((operation, ordinal) => ({ operation, ordinal, key: { present: true, sameAs: null } })),
      clientBuild: values.operations?.length ? owned : null });
    const fresh = () => [{
      runId: 'run-1', scenario: 'reload_pending_attempt', profile: 'supplements', tier: 'fixture_preview', width: 320, result: 'passed',
      control: { kind: 'block_read', negates: 'paid', applied: true }, build: structuredClone(identity), findings: [],
      steps: [
        step('clean', 1, 'stimulus', { action: 'place_order', observed: ['state:awaiting_payment'], operations: ['create'] }),
        step('clean', 9, 'observe', { expectedAnchor: 'state:paid', observed: ['state:paid'], operations: ['read'] }),
        step('control', 1, 'stimulus', { action: 'place_order', operations: ['create'] }),
        step('control', 9, 'control', { expectedAnchor: 'state:paid', operations: ['read'] }),
      ],
    }];
    const runs = [{ runId: 'run-1', scenario: 'reload_pending_attempt', width: 320, configuration: 'supplements', tier: 'fixture_preview' }];
    // The control a verdict owes comes from the installed scenario definitions and the declared autoProgress.
    const catalogue = { scenarios: storefrontScenarios, autoProgress: [] };
    expect(() => assertScaffoldVerdictBinding({ verdicts: fresh(), runs, identity, ...catalogue })).not.toThrow();
    const refusals: [string, (verdicts: ReturnType<typeof fresh>) => unknown][] = [
      ['It names 0 runs', () => undefined],
      ['Its run manifest record does not match', verdicts => { verdicts[0]!.width = 1280; }],
      ['another served build', verdicts => { verdicts[0]!.build.clients[1]!.digest = 'sha256:other'; }],
      ['other packages', verdicts => { verdicts[0]!.build.packages[0]!.integrity = 'sha512-installed-elsewhere'; }],
      ['No clean place_order create came from the owned build', verdicts => { verdicts[0]!.steps[0]!.clientBuild = 'managed:sha256:managed'; }],
      ['through a read from the owned build', verdicts => { verdicts[0]!.steps[1]!.commands = []; }],
      ['under an applied control', verdicts => { verdicts[0]!.control.applied = false; }],
      ['A controlled step observed state:paid', verdicts => { verdicts[0]!.steps[3]!.observedAnchors = ['state:paid']; }],
      // The applied flag without the control run's own trace earns nothing.
      ['The control run recorded no read', verdicts => { verdicts[0]!.steps = verdicts[0]!.steps.filter(item => item.run !== 'control'); }],
      ['The control run recorded no read', verdicts => { verdicts[0]!.steps[3]!.commands = []; }],
      ['The control run recorded no read', verdicts => { verdicts[0]!.steps[3]!.expectedAnchor = null; }],
      // A verdict cannot choose a control that owes less evidence: the scenario's read block is required whatever it reports.
      ['It reports a omit_action control where the scenario requires block_read', verdicts => {
        verdicts[0]!.control.kind = 'omit_action'; verdicts[0]!.steps = verdicts[0]!.steps.filter(item => item.run !== 'control'); }],
      ['It reports a none control where the scenario requires block_read', verdicts => { verdicts[0]!.control.kind = 'none'; }],
      ['It reports a block_read control where the scenario requires block_read', verdicts => { verdicts[0]!.control.negates = 'awaiting_payment'; }],
      ['Its scenario is not in the installed catalogue', verdicts => { verdicts[0]!.scenario = 'synthetic'; }],
    ];
    for (const [observed, mutate] of refusals) {
      const verdicts = fresh();
      const manifest = structuredClone(runs);
      mutate(verdicts);
      if (observed.startsWith('Its scenario')) manifest[0]!.scenario = 'synthetic';
      expect(() => assertScaffoldVerdictBinding({ verdicts, runs: observed.startsWith('It names') ? [] : manifest, identity, ...catalogue }), observed)
        .toThrow(new RegExp(`^starter_scaffold_verdict_unbound\nObserved: .*${observed}`, 'u'));
    }

    const zeroCreate = [{
      runId: 'run-2', scenario: 'quote_refused', profile: 'supplements', tier: 'fixture_preview', width: 320, result: 'passed',
      control: { kind: 'block_read', negates: 'quote_unavailable', applied: true }, build: structuredClone(identity), findings: [],
      steps: [
        step('clean', 2, 'observe', { expectedAnchor: 'state:quote_unavailable', observed: ['state:quote_unavailable'], operations: ['read'] }),
        step('control', 1, 'control', { operations: ['read'] }),
        step('control', 2, 'control', { expectedAnchor: 'state:quote_unavailable' }),
      ],
    }];
    const zeroRuns = [{ runId: 'run-2', scenario: 'quote_refused', width: 320, configuration: 'supplements', tier: 'fixture_preview' }];
    expect(() => assertScaffoldVerdictBinding({ verdicts: zeroCreate, runs: zeroRuns, identity, ...catalogue })).not.toThrow();
    const withCreate = structuredClone(zeroCreate);
    withCreate[0]!.steps[0]!.commands.push({ operation: 'create', ordinal: 1, key: { present: true, sameAs: null } });
    expect(() => assertScaffoldVerdictBinding({ verdicts: withCreate, runs: zeroRuns, identity, ...catalogue }))
      .toThrow(/^starter_scaffold_verdict_unbound\nObserved: .*issued a create command/u);
  });

  it('requires each owned exclusive review title to pass', async () => {
    const required = ['exclusive review displays supplied tax and revalidates assent at 320 pixels',
      'exclusive review displays supplied tax and revalidates assent at 1280 pixels'];
    const directory = await mkdtemp(join(tmpdir(), 'fixture-results-'));
    const report = join(directory, 'report.json');
    const logger = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const check = (changed?: string, status?: 'skipped') => runRequiredBrowserWitness({
        label: 'owned exclusive review', report, privateValues: [], recheck: 'Run the installed fixture tests.',
        requiredTitles: ownedExclusiveReviewTests,
        run: () => writeFile(report, JSON.stringify({ suites: [{ specs: required
          .filter(title => status || title !== changed)
          .map(title => ({ title, tests: [{ results: [{ status: title === changed ? status : 'passed' }] }] })) }] })),
      });
      await expect(check()).resolves.toBeUndefined();
      // A completed command with no fresh JSON must not inherit the previous passes.
      await expect(runRequiredBrowserWitness({
        label: 'owned exclusive review', report, privateValues: [], recheck: 'Run the installed fixture tests.',
        requiredTitles: ownedExclusiveReviewTests, run: async () => {},
      })).rejects.toThrow(SyntaxError);
      for (const title of required) {
        await expect(check(title)).rejects.toThrow('starter_browser_witness_results_missing');
        await expect(check(title, 'skipped')).rejects.toThrow('starter_browser_witness_results_missing');
      }
    } finally {
      logger.mockRestore();
      await rm(directory, { recursive: true });
    }
  });

  it('requires every scaffold buyer UI positive witness and defect control title to pass', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'fixture-scaffold-ui-results-'));
    const report = join(directory, 'report.json');
    const logger = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const check = (changed?: string, status?: 'skipped') => runRequiredBrowserWitness({
        label: 'scaffold buyer UI', report, privateValues: [], recheck: 'Run the scaffold buyer UI fixture tests.',
        requiredTitles: scaffoldBrowserTitles,
        run: () => writeFile(report, JSON.stringify({ suites: [{ specs: scaffoldBrowserTitles
          .filter(title => status || title !== changed)
          .map(title => ({ title, tests: [{ results: [{ status: title === changed ? status : 'passed' }] }] })) }] })),
      });
      await expect(check()).resolves.toBeUndefined();
      expect(scaffoldBrowserTitles.some(t => t.includes('scaffold buyer UI rejects planted defect:'))).toBe(true);
      for (const title of scaffoldBrowserTitles) {
        await expect(check(title)).rejects.toThrow('starter_browser_witness_results_missing');
        await expect(check(title, 'skipped')).rejects.toThrow('starter_browser_witness_results_missing');
      }
    } finally {
      logger.mockRestore();
      await rm(directory, { recursive: true });
    }
  });

  it('judges retained history through installed verify at an added fixture width', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'fixture-history-'));
    const app = join(directory, 'app');
    const modules = join(app, 'node_modules');
    const installed = join(modules, '@openlup/platform');
    const verdicts = join(app, storefrontVerdictDirectory);
    const expandedWidth = 1024;
    try {
      await execFileAsync(process.execPath, ['examples/neutral-store/extract.mjs', app]);
      await mkdir(installed, { recursive: true });
      await mkdir(join(modules, '.bin'));
      await Promise.all(['@openlup/core', '@openlup/outbox', 'pg', 'zod'].map(name =>
        symlink(fileURLToPath(new URL(`../node_modules/${name}`, import.meta.url)), join(modules, name), 'dir')));
      await cp('packages/platform/dist', join(installed, 'dist'), { recursive: true });
      await copyFile('packages/platform/package.json', join(installed, 'package.json'));
      const { bin } = JSON.parse(await readFile(join(installed, 'package.json'), 'utf8'));
      await mkdir(dirname(join(installed, bin.openlup)), { recursive: true });
      await copyFile(join('packages/platform', bin.openlup), join(installed, bin.openlup));
      await cp('packages/platform/src/lifecycle/openlup-cli', join(installed, 'src/lifecycle/openlup-cli'), { recursive: true });
      await symlink(join(installed, bin.openlup), join(modules, '.bin/openlup'));
      const definition = join(installed, 'dist/storefront/registry/definition.js');
      await writeFile(definition, await readFile(definition, 'utf8') +
        `\n(() => { const flow = storefrontRegistryDefinition.flows.find(item => item.id === 'purchase_continuation'); flow.channels.find(channel => channel.id === 'browser_ui').widths.push(${expandedWidth}); (flow.tierWidths.fixture_preview ??= []).push(${expandedWidth}); })();\n`);

      const proofFile = join(app, 'owned/storefront-proof.json');
      const declaration = JSON.parse(await readFile(proofFile, 'utf8'));
      declaration.widths.push(expandedWidth);
      declaration.host = { client: { directory: 'owned/client', buildCommand: 'npm run build', outputDirectory: 'dist', paths: ['/configure'] },
        surfaceClients: { checkout: 'owned' } };
      declaration.routes.surfaces.checkout = '/configure/fixture';
      await writeFile(proofFile, JSON.stringify(declaration));
      for (const [path, content] of [['dist', 'managed build'], ['owned/client/dist', 'owned build']]) {
        await mkdir(join(app, path), { recursive: true });
        await writeFile(join(app, path, 'index.html'), content);
      }
      const { stdout } = await execFileAsync(process.execPath, ['--input-type=module', '-e', `
        import { expectedStorefrontResult, fixtureOutcomes, readStorefrontProof, recordStorefrontRun,
          storefrontBuildIdentity, writeStorefrontVerdict } from './browser/storefront-proof-kit.ts';
        import { storefrontScenarios } from '@openlup/platform/storefront/testing';
        const tier = 'fixture_preview', scenario = 'duplicate_submit', width = 1280, runId = 'newer-rejection';
        const proof = await readStorefrontProof(process.cwd(), tier);
        const identity = await storefrontBuildIdentity(process.cwd(), proof, undefined, tier);
        const target = storefrontScenarios.find(item => item.id === scenario);
        const row = { formatVersion: 1, runId, scenario, width, tier, channel: 'browser_ui', profile: proof.configuration,
          completedAt: '2026-01-01T00:00:00.000Z', result: 'failed', build: identity.build, findings: [],
          control: { kind: 'none', negates: null, applied: false },
          harness: { ...identity.harness, catalogueVersion: 1, observer: 'fixture',
            declaredOutcomes: expectedStorefrontResult(target, fixtureOutcomes).declared, autoProgress: [],
            adapter: { kind: 'default', fields: [], digest: null } },
          steps: [{ index: 0, run: 'clean', phase: 'stimulus', action: 'place_order', expectedAnchor: null, observedAnchors: [],
            path: '/configure/fixture', clientBuild: 'owned:sha256:' + '0'.repeat(64), elapsedMs: 1, ledger: null, commands: [] }],
          stimulus: {}, durations: { totalMs: 1, byPhase: {} },
        };
        await writeStorefrontVerdict(process.cwd(), row);
        await recordStorefrontRun(process.cwd(), 'wrong-build', { runId, scenario, width, tier, configuration: proof.configuration });
        console.log(JSON.stringify(row));
      `], { cwd: app });
      const rejection = JSON.parse(stdout);
      const rejectedPath = join(verdicts, `${rejection.scenario}.${rejection.width}.${rejection.runId}.json`);
      const rejectionBytes = await readFile(rejectedPath);
      const manifestBytes = await readFile(join(verdicts, 'run-wrong-build.json'));
      const verify = () => {
        const { status, stdout, stderr } = spawnSync(process.execPath, ['lifecycle.mjs', 'verify', '--json'], { cwd: app, encoding: 'utf8' });
        expect(status, stderr).toBe(1);
        return JSON.parse(stdout);
      };
      const fixtureTier = (report: ReturnType<typeof verify>) => report.storefront.flows.find(({ id }: { id: string }) =>
        id === 'purchase_continuation').proven;
      const reads: ReturnType<typeof verify>[] = [];
      await proveRetainedFixtureHistory(app, rejection, async () => {
        const report = verify();
        reads.push(report);
        return report;
      });
      expect(reads).toHaveLength(2);
      for (const [index, report] of reads.entries()) {
        const { tiers, gaps } = fixtureTier(report);
        const fixture = tiers.find(({ id }: { id: string }) => id === 'fixture_preview');
        expect(fixture.state).toBe(index === 0 ? 'met' : 'unmet');
        expect(fixture.present).toHaveLength(12);
        expect(fixture.present.filter(({ width }: { width: number }) => width === expandedWidth)).toHaveLength(4);
        expect(fixture.present).toContainEqual(expect.objectContaining({
          scenario: 'lost_response_edited_payload', width: expandedWidth,
          control: { kind: 'other_policy', negates: 'awaiting_payment', applied: true },
        }));
        expect(fixture.present.filter(({ result }: { result: string }) => result === 'failed')).toEqual(index === 0 ? [] : [
          expect.objectContaining({ scenario: rejection.scenario, width: rejection.width, profile: rejection.profile, freshness: 'current' }),
        ]);
        expect(tiers.find(({ id }: { id: string }) => id === 'postgres_sandbox')).toMatchObject({ state: 'not_run', present: [] });
        expect(gaps).toContainEqual(expect.objectContaining({ observed: expect.stringContaining('paid_pending_activation') }));
      }
      expect(await readFile(rejectedPath)).toEqual(rejectionBytes);

      const reset = async (label: string) => {
        await rename(verdicts, join(directory, label));
        await mkdir(verdicts);
        await writeFile(rejectedPath, rejectionBytes);
        await writeFile(join(verdicts, 'run-wrong-build.json'), manifestBytes);
      };
      await reset('green-history');
      const throughCli = (error: unknown) => { throw starterBrowserFailure(error, 'owned_fixture_checkout'); };
      await expect.soft(proveRetainedFixtureHistory(app, rejection, async () => {
        const support = (await readdir(verdicts)).find(name => name.startsWith(`lost_response_reload.${expandedWidth}.support-`));
        if (!support) throw new Error('Expected the 1024-pixel supporting verdict before removing it');
        await rename(join(verdicts, support), join(directory, support));
        return verify();
      }).catch(throughCli)).rejects.toThrow(/starter_owned_fixture_support_not_credited\nObserved: unmet.*lost_response_reload.*1024.*\nCause: .*\nFix: .*\nRecheck: .*--tier fixture/u);
      expect(await readFile(rejectedPath)).toEqual(rejectionBytes);

      await reset('missing-support');
      await expect(proveRetainedFixtureHistory(app, rejection, async () => {
        // Suppress the newer result in the second read to simulate preferring the older success.
        const saved = join(directory, 'ignored-rejection.json');
        const moved = await rename(rejectedPath, saved).then(() => true, error => {
          if (error.code !== 'ENOENT') throw error;
          return false;
        });
        try { return verify(); }
        finally { if (moved) await rename(saved, rejectedPath); }
      }).catch(throughCli)).rejects.toThrow(/starter_owned_fixture_rejected_verification_credit\nObserved: met.*duplicate_submit.*1280.*\nCause: .*\nFix: .*\nRecheck: .*--tier fixture/u);
      expect(await readFile(rejectedPath)).toEqual(rejectionBytes);
    } finally { await rm(directory, { recursive: true }); }
  }, 30_000);

  it('keeps the original profile untouched and requires the documented mixed checkout on each client', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'mixed-starter-'));
    const app = join(directory, 'starter'), mixed = join(directory, 'mixed');
    try {
      await cp('examples/neutral-store/owned', join(app, 'owned'), { recursive: true });
      await symlink(join(process.cwd(), 'examples/neutral-store/shared'), join(app, 'shared'));
      await prepareMixedPurchase(app, mixed);
      const { parseHostArguments } = await import('../examples/neutral-store/shared/config.ts');
      const base = new URL('postgresql://starter_runtime@127.0.0.1:5432/neutral_store');
      expect(await browserDatabaseArgs(directory, base)).toEqual(['--database-url', base.href]);
      for (const client of ['managed', 'owned']) {
        const clone = new URL('/mixed_' + client, base);
        const [flag, file] = await browserDatabaseArgs(directory, clone);
        expect(parseHostArguments([flag!, file!]).databaseUrlFile).toBe(file);
        expect(await readFile(file!, 'utf8')).toBe(clone.href);
        expect((await stat(file!)).mode & 0o777).toBe(0o600);
      }
      const profile = async (root: string) => {
        const { stdout } = await execFileAsync(process.execPath, ['--input-type=module', '-e', `
          import { selectConfiguration } from './owned/store.config.ts';
          const { offer, quote, renewal } = selectConfiguration('supplements');
          console.log(JSON.stringify([offer.purchaseSelectionVersion, offer.freeShippingFromMinor, quote.acquisition.enabled,
            renewal.enabled, renewal.sandbox.initial]));
        `], { cwd: root, timeout: 5000 });
        return JSON.parse(stdout);
      };
      expect(await profile(app)).toEqual([null, 1000, true, false, 'declined']);
      expect(await profile(mixed)).toEqual([2, 6000, false, true, 'succeeded']);
    } finally { await rm(directory, { recursive: true, force: true }); }
  });

  it('rejects a passing single-mode proof, another buyer or an incomplete mixed renewal trace', () => {
    const evidence = { schemaVersion: 2, client: 'owned', cadenceDays: 28, renewals: [{}, {}], lines: [
      { lineKey: 'a', mode: 'subscription', sku: 'ASTER-DAWN-60', quantity: 1 },
      { lineKey: 'b', mode: 'one_time', sku: 'ASTER-DAWN-60', quantity: 1 },
      { lineKey: 'c', mode: 'one_time', sku: 'ASTER-NOON-60', quantity: 1 },
    ] };
    const check = (patch: Partial<typeof evidence>) => assertMixedPurchaseEvidence('owned', {
      scenario: 'paid_pending_activation', purchaseEvidence: { ...evidence, ...patch },
    });
    check({});
    for (const patch of [{ schemaVersion: undefined }, { client: 'managed' }, { cadenceDays: 56 },
      { lines: evidence.lines.slice(0, 1) }, { renewals: [{}] }])
      expect(() => check(patch)).toThrow('starter_browser_mixed_evidence_missing');
  });

  it('selects each listed Playwright journey exactly once and reserves the catalogue group for its spec', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'browser-journey-list-'));
    try {
      await mkdir(join(directory, '.context'));
      const hosts = Object.keys(configurations).map((id, index) => ({ id, baseURL: `http://127.0.0.1:${4401 + index}` }));
      await writeFile(join(directory, '.context/database-ui-hosts.json'), JSON.stringify(hosts));
      const cli = createRequire(import.meta.url).resolve('@playwright/test/cli');
      // The config ignores .context, where the starter extraction tests put their fixtures.
      const config = fileURLToPath(new URL('../examples/neutral-store/playwright.database.config.ts', import.meta.url));
      const list = async (selection: string[] = []) => {
        const { stdout } = await execFileAsync(process.execPath,
          [cli, 'test', '--config', config, '--list', '--reporter=json', ...selection],
          { cwd: directory, encoding: 'utf8', timeout: 20_000, maxBuffer: 8 * 1024 * 1024 });
        const { suites }: JSONReport = JSON.parse(stdout);
        return suites.flatMap(suite => listedJourneys(suite));
      };
      const [journeys] = await Promise.all([list(), ...[false, true].map(async scaffold => {
        const { selection, requiredTitles } = mixedPurchaseSelection(scaffold);
        const title = `${scaffold ? 'owned client: ' : ''}mixed checkout renews just the recurring unit twice`;
        const expected = [title, ...['paid_pending_activation', 'price_changed', 'disclosures_and_consent']
          .map(id => `storefront proof ${id} at 1280`)];
        expect([...requiredTitles].sort()).toEqual(expected.sort());
        const selected = await list(selection);
        expect(selected.map(test => test.title.split(' › ').at(-1)).sort()).toEqual(expected);
        expect(selected.every(test => test.title.startsWith('supplements › '))).toBe(true);
      })]);
      const groups = await Promise.allSettled(browserJourneyGroups.map(selection => list(selection)));
      const catalogueSpec = 'browser/catalogue-products.spec.ts';
      expect(journeys.some(({ file }) => file === catalogueSpec)).toBe(true);
      expect(journeys.some(({ file }) => file === 'browser/storefront-runner.spec.ts')).toBe(true);

      const selections = new Map(journeys.map(({ id }) => [id, [] as number[]]));
      for (const [index, group] of groups.entries()) {
        if (group.status === 'rejected') throw group.reason;
        for (const { id, title } of group.value) {
          const selected = selections.get(id);
          expect(selected, `Group ${index} listed an unknown journey: ${title}`).toBeDefined();
          selected!.push(index);
        }
      }
      for (const { id, file, title } of journeys) {
        const selected = selections.get(id)!;
        expect(selected, title).toHaveLength(1);
        expect(selected[0] === catalogueProductsGroupIndex, title).toBe(file === catalogueSpec);
      }
    } finally { await rm(directory, { recursive: true, force: true }); }
  });
  it('selects the purchase from Playwright full titles including project and file', () => {
    const purchase = new RegExp(canaryPurchasePattern);
    for (const project of ['supplements', 'coffee']) expect(purchase.test(`${project} journey.spec.ts completes sandbox purchase through the installed engine`)).toBe(true);
    expect(purchase.test('supplements journey.spec.ts en: shows checkout')).toBe(false);
  });
  it('binds the loaded manifest and configuration separately to the archive subject', () => {
    const config = 'sha256:' + 'b'.repeat(64), manifest = JSON.stringify({ config: { digest: config } });
    const digest = 'sha256:' + createHash('sha256').update(manifest).digest('hex');
    const loaded = { Id: digest, Descriptor: { digest } };
    expect(assertCanaryImage(manifest, digest, loaded, manifest)).toBe(config);
    expect(assertCanaryImage(manifest, digest, { ...loaded, Id: config }, manifest)).toBe(config);
    for (const [bytes, expected, image, daemon] of [[manifest + ' ', digest, loaded, manifest], [manifest, config, loaded, manifest],
      [manifest, digest, { ...loaded, Id: 'sha256:' + 'c'.repeat(64) }, manifest], [manifest, digest, { ...loaded, Descriptor: { digest: config } }, manifest],
      [manifest, digest, loaded, JSON.stringify({ config: { digest } })]]) {
      expect(() => assertCanaryImage(bytes, expected, image, daemon)).toThrow('starter_canary_image_identity_mismatch');
    }
  });
  it.each([
    ['PASS', '', ''], ['archive', 'identity', 'starter_canary_archive_mismatch'],
    ['running', 'install', 'starter_canary_running_image_mismatch'], ['purchase', 'journey', 'starter_canary_purchase_results_missing'],
    ['recovery', 'recovery', 'starter_canary_recovery_missing'], ['command', 'install', 'starter_canary_install_docker_failed_status_23'],
  ])('drives the real image canary: %s', async (mode, failed, error) => {
    const app = await mkdtemp(join(tmpdir(), 'canary-driver-')), calls: string[][] = [];
    const config = 'sha256:' + 'b'.repeat(64), manifest = JSON.stringify({ config: { digest: config } });
    const digest = 'sha256:' + createHash('sha256').update(manifest).digest('hex'), evidence = { result: 'FAIL' };
    const command = (file: string, args: string[]) => {
      calls.push([file, ...args]);
      if (file === 'skopeo') return mode === 'archive' ? manifest + ' ' : manifest;
      if (args[0] === 'image') return JSON.stringify([{ Id: config, Descriptor: { digest } }]);
      if (args[0] === 'inspect') return JSON.stringify([{ Image: mode === 'running' ? digest : config }]);
      if (args[0] === 'run') return mode === 'purchase' ? '1 passed' : '2 passed';
      if (mode === 'command' && args.includes('up')) throw Object.assign(new Error('private output'), { status: 23 });
      return args.includes('--input-type=module') && mode !== 'recovery' ? 'Portability installed canonical selected-row recovery PASS' : '';
    };
    try {
      await writeFile(join(app, 'compose.yaml'), 'services: {}\n');
      await mkdir(join(app, 'host')); await copyFile('examples/neutral-store/host/healthcheck.ts', join(app, 'host/healthcheck.ts'));
      const work = runStarterImageCanary(app, 'retained.tar', digest, evidence, { command,
        pull: async () => imageReference(readCiImage('test-postgres')), browserImage: async () => imageReference(readCiImage('starter-browser')) });
      if (error) await expect(work).rejects.toThrow(new Error(error)); else await work;
      expect(evidence).toMatchObject(mode === 'PASS' ? { result: 'PASS', imageDigest: digest, configDigest: config,
        install: { result: 'PASS' }, journey: { result: 'PASS' }, recovery: { result: 'PASS' } }
        : { result: 'FAIL', ...(failed === 'identity' ? {} : { [failed]: { result: 'FAIL' } }) });
      const projects = (verb: string) => calls.filter(args => args.includes('compose') && args.includes(verb)).map(args => args[args.indexOf('--project-name') + 1]);
      expect(projects('down')).toEqual([...new Set(projects('up'))].reverse());
      for (const args of calls.filter(args => args.includes('down'))) expect(args.slice(-3)).toEqual(['down', '--volumes', '--remove-orphans']);
      if (mode === 'archive') expect(calls.map(args => args[0])).toEqual(['skopeo']);
      else expect(projects('down')).toHaveLength(['running', 'command'].includes(mode) ? 1 : 2);
    } finally { await rm(app, { recursive: true, force: true }); }
  });
  afterEach(() => vi.unstubAllEnvs());
  it.each(['postgres_supplements', 'install_coffee', 'seed_supplements', 'runtime', 'host_coffee', 'cancelled'])('stops after an early group fails during %s', async phase => {
    const started: number[] = [], released: number[] = [];
    const report = vi.spyOn(console, 'error').mockImplementation(() => {});
    const failure = new Error('infrastructure failed');
    try {
      await expect(runBrowserGroups(async index => withCleanup(async defer => {
        started.push(index);
        defer(() => { released.push(index); });
        throw failure;
      }), () => phase)).rejects.toBe(failure);
      expect(started).toEqual([0]);
      expect(released).toEqual([0]);
      expect(report).toHaveBeenCalledWith(`Starter browser group 1 failed during ${phase}`);
    } finally { report.mockRestore(); }
  });
  it('runs later groups after a Playwright failure and still reports the failed run', async () => {
    const started: number[] = [];
    const report = vi.spyOn(console, 'error').mockImplementation(() => {});
    const failure = new Error('test failed');
    try {
      await expect(runBrowserGroups(async index => {
        started.push(index);
        if (index === 0) throw failure;
      }, () => 'journeys')).rejects.toBe(failure);
      expect(started).toEqual([...browserJourneyGroups.keys()]);
      expect(report).toHaveBeenCalledWith('Starter browser group 1 failed during journeys');
    } finally { report.mockRestore(); }
  });
  it('accepts only the explicit candidate manifest', () => {
    expect(parseArguments(args)).toEqual({ manifest: args[1], commit: args[3] });
    expect(parseArguments([...args.slice(2), ...args.slice(0, 2)])).toEqual(parseArguments(args));
  });
  it('selects fixture proof without accepting database selection or an image override', () => {
    expect(parseArguments([...args, '--tier', 'fixture'])).toMatchObject({ tier: 'fixture', fixturePart: 'all' });
    for (const part of ['all', ...FIXTURE_PARTS]) {
      expect(parseArguments([...args, '--tier', 'fixture', '--fixture-part', part])).toMatchObject({ tier: 'fixture', fixturePart: part });
    }
    for (const option of [['--groups', '2'], ['--local-image', 'image']])
      expect(() => parseArguments([...args, '--tier', 'fixture', ...option])).toThrow('starter_browser_arguments_invalid');
    for (const invalid of [
      [...args, '--fixture-part', 'managed'],
      [...args, '--groups', '0', '--fixture-part', 'managed'],
      [...args, '--tier', 'fixture', '--fixture-part'],
      [...args, '--tier', 'fixture', '--fixture-part', ''],
      [...args, '--tier', 'fixture', '--fixture-part', 'unknown'],
      [...args, '--tier', 'fixture', '--fixture-part', 'managed,owned'],
      [...args, '--tier', 'fixture', '--fixture-part', 'MANAGED'],
      [...args, '--tier', 'fixture', '--fixture-part', 'managed', '--fixture-part', 'owned'],
    ]) {
      expect(() => parseArguments(invalid)).toThrow('starter_browser_arguments_invalid');
    }
  });
  it('partitions fixture phases across FIXTURE_PARTS without dropping or duplicating any proof', () => {
    expect(FIXTURE_PARTS).toEqual(['managed', 'owned']);
    const expectedAll = [
      'incomplete_lock',
      'application_client',
      'fixture_proof',
      'fixture_states',
      'owned_exclusive_review',
      'scaffold_fixture_proof',
      'owned_fixture_checkout',
    ];
    const combined = FIXTURE_PARTS.flatMap(part => FIXTURE_PART_PHASES[part]);
    expect(new Set(combined).size).toBe(combined.length);
    expect([...combined].sort()).toEqual([...expectedAll].sort());
    const source = readFileSync('scripts/starter-browser-ci.mjs', 'utf8');
    for (const phase of expectedAll) {
      expect(source).toContain(`fixturePhases.has('${phase}')`);
    }
  });
  it('skips the database catalogue upgrade after fixture proof', async () => {
    const prove = vi.fn();
    await runCatalogueUpgrade(parseArguments([...args, '--tier', 'fixture']), undefined, prove);
    expect(prove).not.toHaveBeenCalled();
  });
  it('selects only the requested groups, preserving original selections and group numbers', async () => {
    const options = parseArguments([...args, '--groups', '3,0']);
    expect(options.groups).toEqual([3, 0]);
    const run = vi.fn(async () => {});
    await runBrowserGroups(run, () => 'journeys', options.groups);
    expect(run.mock.calls).toEqual([[3, browserJourneyGroups[3], 1], [0, browserJourneyGroups[0], 1]]);
    const released: number[] = [];
    const report = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await expect(runBrowserGroups(async index => withCleanup(async defer => {
        defer(() => { released.push(index); });
        throw new Error('setup failed');
      }), () => 'seed_coffee', options.groups)).rejects.toThrow('setup failed');
      expect(released).toEqual([3]);
      expect(report).toHaveBeenCalledWith('Starter browser group 4 failed during seed_coffee');
    } finally { report.mockRestore(); }
    const source = readFileSync('scripts/starter-browser-ci.mjs', 'utf8');
    expect(source).toContain("phase, options.groups, { retryJourneys: isHostedCi(processEnvironment), budgetMs: starterBrowserRetryBudgetMs(),");
  });
  it.each(['mirror', 'local'] as const)('replays once with the resolved %s image for the owning group, never for the storefront proof group', async source => {
    vi.stubEnv('CI', source === 'mirror' ? 'true' : '');
    const image = readCiImage('starter-browser');
    const localImage = source === 'local' ? imageReference(image, 'mcr.microsoft.com/playwright') : undefined;
    const reference = localImage ?? imageReference(image);
    const options = parseArguments([...args, ...(localImage ? ['--local-image', localImage] : [])]);
    const io = { exec: async () => JSON.stringify([reference.replace(/:[^/@]+@/u, '@')]), sleep: async () => {}, now: () => 0 };
    const resolved = await resolveBrowserImage(io, options.localImage);
    expect(resolved).toBe(reference);
    const prove = vi.fn();
    await runCatalogueUpgrade({ ...options, groups: [0] }, resolved, prove);
    await runCatalogueUpgrade({ ...options, groups: [storefrontProofGroupIndex] }, resolved, prove);
    await runCatalogueUpgrade({ ...options, groups: [catalogueProductsGroupIndex, remainderGroupIndex] }, resolved, prove);
    expect(prove).not.toHaveBeenCalled();
    await runCatalogueUpgrade({ ...options, groups: [1, 2] }, resolved, prove);
    const expected = [[args[1], args[3], { reference, localImage, containerArguments: browserContainerArguments }]];
    expect(prove.mock.calls).toEqual(expected);
    prove.mockClear();
    await runCatalogueUpgrade(options, resolved, prove);
    expect(prove.mock.calls).toEqual(expected);
  });
  it.each(['', '0,0', '-1', '11', '1,11', '1.5', '01', '0,', ',0', '0, 1', '1e0', 'NaN'])('refuses an invalid group subset: %s', groups => {
    expect(() => parseArguments([...args, '--groups', groups])).toThrow('starter_browser_arguments_invalid');
  });
  it.each([[], args.slice(0, -1), [...args, '--preview', 'true'], [...args, '--manifest', 'duplicate.json'],
    [...args, '--service-port', '5432'], ['--manifest', '--expected-commit', 'a'.repeat(40)],
    ['--manifest', 'pack.json', '--expected-commit', 'main'],
  ].map(input => [input]))('refuses malformed, missing, duplicate or unknown arguments: %j', input => {
    expect(() => parseArguments(input)).toThrow('starter_browser_arguments_invalid');
  });
  it('removes its disposable PostgreSQL when readiness or a later journey fails', async () => {
    for (const ready of [false, true]) {
      const remove = vi.fn(async () => {});
      const start = vi.fn(async (_spec: { name: string; password: string }) => ({ port: 5432, connectionString: 'postgres://local', connectionStringFor: () => '', remove }));
      await expect(withCleanup(async defer => {
        await acquireStarterPostgres(defer, { start, ready: async () => ready });
        throw new Error('journey failed');
      })).rejects.toThrow(ready ? 'journey failed' : 'starter_browser_postgres_not_ready');
      expect(start.mock.calls[0]![0]).not.toHaveProperty('image');
      expect(remove).toHaveBeenCalledOnce();
    }
  });
  it('removes both isolated PostgreSQL installations when the second setup fails', async () => {
    const removed: number[] = [];
    let number = 0;
    const start = async () => {
      const id = ++number;
      return { port: 5432, connectionString: 'postgres://local', connectionStringFor: () => '', remove: async () => { removed.push(id); } };
    };
    await expect(withCleanup(async defer => {
      await acquireStarterPostgres(defer, { start, ready: async () => true });
      await acquireStarterPostgres(defer, { start, ready: async () => false });
    })).rejects.toThrow('starter_browser_postgres_not_ready');
    expect(removed).toEqual([2, 1]);
  });
  it('refuses an unavailable mirror without any vendor or download fallback', async () => {
    const calls: string[][] = [];
    const io = {
      exec: async (argv: string[]) => {
        calls.push(argv);
        throw new Error(argv[0] === 'image' ? 'No such image' : 'unauthorized: authentication required');
      },
      sleep: async () => {}, now: () => 0,
    };
    await expect(resolveBrowserImage(io)).rejects.toThrow('no source succeeded');
    expect(calls.filter(argv => argv[0] === 'pull')).toEqual([['pull', imageReference(readCiImage('starter-browser'))]]);
    expect(calls.every(argv => argv.join(' ').includes('ghcr.io/openlup/playwright:'))).toBe(true);
  });
  it('refuses the explicit local upstream exception in CI', async () => {
    vi.stubEnv('CI', 'true');
    const local = imageReference(readCiImage('starter-browser'), 'mcr.microsoft.com/playwright');
    expect(() => parseArguments([...args, '--local-image', local])).toThrow('starter_browser_local_image_forbidden');
    await expect(resolveBrowserImage(undefined, local)).rejects.toThrow('starter_browser_local_image_forbidden');
    expect(() => browserArguments('/tmp/starter', local, 'proof', local)).toThrow('starter_browser_mirror_required');
  });
  it('requires the exact local upstream index and never pulls it automatically', async () => {
    vi.stubEnv('CI', '');
    const reference = imageReference(readCiImage('starter-browser'), 'mcr.microsoft.com/playwright');
    const exec = vi.fn(async (_args: string[], _timeout?: number) => JSON.stringify([reference.replace(/:[^/@]+@/u, '@')]));
    const io = { exec, sleep: async () => {}, now: () => 0 };
    expect(await resolveBrowserImage(io, reference)).toBe(reference);
    expect(exec).toHaveBeenCalledOnce();
    expect(exec.mock.calls[0]).toEqual([['image', 'inspect', reference, '--format', '{{json .RepoDigests}}']]);
    exec.mockResolvedValueOnce(JSON.stringify(['mcr.microsoft.com/playwright@sha256:' + 'a'.repeat(64)]));
    await expect(resolveBrowserImage(io, reference)).rejects.toThrow('starter_browser_local_image_pin_required');
  });
  it('runs a pinned image with one worker, no downloads, read-only inputs and temporary results', () => {
    const reference = imageReference(readCiImage('starter-browser'));
    const command = browserArguments('/tmp/starter', reference, 'proof');
    expect(command).toContain('--pull=never');
    expect(command).toContain('--network=host');
    expect(command).toContain('--read-only');
    expect(command).toContain('type=bind,src=/tmp/starter,dst=/app,readonly');
    expect(command).toContain('type=bind,src=/tmp/starter/.context/care-browser,dst=/app/.context/care-browser');
    expect(command).toContain('type=bind,src=/tmp/starter/.context/catalogue-builds,dst=/app/.context/catalogue-builds');
    // The storefront proof writes its verdicts and run manifest through a writable mount of their own.
    expect(command).toContain(`type=bind,src=/tmp/starter/${storefrontVerdictDirectory},dst=/app/${storefrontVerdictDirectory}`);
    const negative = browserArguments('/tmp/starter', reference, 'proof', undefined, 'negative', { verdictRoot: '/tmp/negative' });
    expect(negative).toContain(`type=bind,src=/tmp/negative,dst=/app/${storefrontVerdictDirectory}`);
    expect(negative).not.toContain(`type=bind,src=/tmp/starter/${storefrontVerdictDirectory},dst=/app/${storefrontVerdictDirectory}`);
    expect(command.join(' ')).not.toContain('OPENLUP_STOREFRONT_PROOF_RUN');
    expect(command.join(' ')).not.toContain('OPENLUP_STOREFRONT_PURCHASE_EVIDENCE');
    for (const scaffold of [false, true]) {
      const mixed = browserArguments('/tmp/mixed', reference, 'proof', undefined, 'run-tag-0002', { scaffold, checkout: true });
      expect(mixed).toContain('OPENLUP_STOREFRONT_PURCHASE_EVIDENCE=1');
      expect(mixed).toContain('OPENLUP_STOREFRONT_PROOF_RUN=run-tag-0002');
      expect(mixed.includes('OPENLUP_TEST_SCAFFOLD_BROWSER=1')).toBe(scaffold);
      expect(mixed).toContain('type=bind,src=/tmp/mixed,dst=/app,readonly');
      expect(mixed).toContain('type=bind,src=/tmp/mixed/.context,dst=/app/.context');
    }
    expect(browserArguments('/tmp/starter', reference, 'proof', undefined, 'run-tag-0001')).toContain('OPENLUP_STOREFRONT_PROOF_RUN=run-tag-0001');
    expect(command[command.indexOf('--user') + 1]).toBe(`${process.getuid!()}:${process.getgid!()}`);
    expect(command).toContain('--workers=1');
    expect(command).toContain('--retries=0');
    expect(command).toContain('--output=/tmp/test-results');
    expect(command).not.toContain('install');
    expect(() => browserArguments('/tmp/starter', 'mcr.microsoft.com/playwright:latest', 'proof')).toThrow('starter_browser_mirror_required');
    const config = readFileSync('examples/neutral-store/playwright.database.config.ts', 'utf8');
    for (const setting of ["trace: 'off'", "screenshot: 'off'", "video: 'off'", "'browser/journey.spec.ts'", "'browser/acquisition.spec.ts'", "'browser/lost-response.spec.ts'", "'browser/page-handle.spec.ts'"]) expect(config).toContain(setting);
  });
  it('writes both private care fixtures and credential-free UI origins inside cleanup', async () => {
    const app = await mkdtemp(join(tmpdir(), 'starter-care-fixtures-'));
    const entries = ['supplements', 'coffee'].map((id, index) => ({ id, baseURL: `http://127.0.0.1:${4319 + index}`,
      ownerUrl: `postgresql://installer:synthetic@127.0.0.1/${id}`, runtimeUrl: `postgresql://runtime:synthetic@127.0.0.1/${id}`,
      state: `/app/.context/care-browser/${id}` }));
    await expect(withCleanup(async defer => {
      defer(() => rm(app, { recursive: true, force: true }));
      await writeBrowserFixtures(app, entries);
      const fixture = join(app, '.context/care-browser/fixtures.json');
      expect(JSON.parse(await readFile(fixture, 'utf8'))).toEqual(entries);
      expect((await stat(fixture)).mode & 0o777).toBe(0o600);
      expect((await stat(join(app, '.context/care-browser'))).mode & 0o777).toBe(0o700);
      expect((await stat(join(app, '.context/catalogue-builds'))).mode & 0o777).toBe(0o700);
      expect((await stat(join(app, storefrontVerdictDirectory))).mode & 0o777).toBe(0o700);
      expect(JSON.parse(await readFile(join(app, '.context/database-ui-hosts.json'), 'utf8')))
        .toEqual(entries.map(({ id, baseURL }) => ({ id, baseURL })));
      throw new Error('journey failed');
    })).rejects.toThrow('journey failed');
    await expect(stat(app)).rejects.toMatchObject({ code: 'ENOENT' });
  });
  it('cleans browser, hosts, connections, PostgreSQL and scratch after a journey failure', async () => {
    const released: string[] = [];
    const acquired = ['scratch', 'PostgreSQL container', 'bootstrap', 'migration pool', 'host', 'browser container'];
    const failure = new Error('broken journey');
    await expect(withCleanup(async defer => {
      for (const resource of acquired) defer(async () => { released.push(resource); });
      throw failure;
    })).rejects.toBe(failure);
    expect(released).toEqual([...acquired].reverse());
  });
  it('attempts every cleanup even when one release fails and refuses cleanup failures', async () => {
    const released: number[] = [];
    await expect(withCleanup(async defer => {
      defer(() => { released.push(1); });
      defer(() => { throw new Error('release failed'); });
      defer(() => { released.push(3); });
    })).rejects.toThrow('starter_browser_cleanup_failed');
    expect(released).toEqual([3, 1]);
  });
  it('also cleans on success and returns the result', async () => {
    let closed = false;
    expect(await withCleanup(async defer => { defer(() => { closed = true; }); return 7; })).toBe(7);
    expect(closed).toBe(true);
  });
  it('scans raw challenge tokens and enveloped private recovery captures', () => {
    const token = 'rcv_' + 'x'.repeat(43);
    const values = capturePrivateValues({ version: 1, record: { email: 'capture@example.test',
      completionUrl: 'http://127.0.0.1/completion?token=' + token, orderRef: 'private-order-reference' } });
    expect(values).toContain(token);
    expect(values).toContain('private-order-reference');
    expect(capturePrivateValues({ token: 'challenge-token' })).toEqual(['challenge-token']);
    expect(() => scanPrivateOutput(token, values)).toThrow('starter_browser_private_output_detected');
    expect(() => scanPrivateOutput(token)).toThrow('starter_browser_private_output_detected');
  });
  it.each(['postgresql://runtime@localhost/demo', 'token: "abcdefghijklmnop"', 'x'.repeat(43), 'private@example.test', 'unlisted@example.test'])('refuses captured private output without echoing it: %s', value => {
    expect(() => scanPrivateOutput(value, ['private@example.test'])).toThrow('starter_browser_private_output_detected');
  });
  it('permits counts and safe host diagnostics', () => {
    expect(() => scanPrivateOutput('102 passed (20s)\nNeutral store local candidate: http://127.0.0.1:4319\n' + 'safe_identifier_'.repeat(5))).not.toThrow();
  });
  const sriToken = 'x'.repeat(43);
  const sha512Body = `/${sriToken}/${'A'.repeat(41)}`;
  const sha512Integrity = `sha512-${sha512Body}==`;

  it.each([
    ['SHA-1', `sha1-${'A'.repeat(27)}=`],
    ['SHA-256', `sha256-${'A'.repeat(43)}=`],
    ['SHA-384', `sha384-/${sriToken}/${'A'.repeat(19)}`],
    ['SHA-512', sha512Integrity],
  ])('permits a bounded %s integrity digest', (_algorithm, digest) => {
    expect(() => scanPrivateOutput(JSON.stringify({ integrity: digest }))).not.toThrow();
  });

  it.each([
    ['a bare token', sriToken],
    ['a token beside a digest', `${sha512Integrity} ${sriToken}`],
    ['the wrong length', `sha512-${sha512Body.slice(0, -1)}==`],
    ['an unsupported prefix', `sha999-${sha512Body}==`],
    ['a wrong algorithm length', `sha384-${sha512Body}`],
    ['the wrong padding', `sha512-${sha512Body}=`],
    ['a Base64url character', `sha512-${sha512Body.replace('/A', '/_')}==`],
    ['nonzero pad bits', `sha512-${sha512Body.slice(0, -1)}B==`],
    ['no left boundary', `other-${sha512Integrity}`],
    ['no right boundary', `${sha512Integrity}A`],
    ['an explicit credential label', `token: ${sha512Integrity}`],
    ['an email containing a digest', `sha384-${'A'.repeat(64)}@example.test`],
  ])('refuses private output with %s', (_case, value) => {
    expect(() => scanPrivateOutput(value)).toThrow('starter_browser_private_output_detected');
  });

  it('refuses a captured private value inside a well-formed SRI digest', () => {
    expect(() => scanPrivateOutput(sha512Integrity)).not.toThrow();
    expect(() => scanPrivateOutput(sha512Integrity, [sriToken])).toThrow('starter_browser_private_output_detected');
  });
  it('scans readiness JSON and preserves package integrity on current and retained builds', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'browser-readiness-report-'));
    const app = join(directory, 'verification.mjs');
    // A public SHA-512 digest can contain a run of 43 Base64 characters between slashes.
    const integrity = 'sha512-/' + 'A'.repeat(43) + '/' + 'A'.repeat(41) + '==';
    const build = { source: 'claimed', packages: [{ name: '@openlup/core', version: '1.0.0', integrity }],
      clients: [{ name: 'managed', digest: 'sha256:' + 'a'.repeat(64) }], proofFile: null };
    const retainedIntegrity = integrity.replace('A'.repeat(43), 'B'.repeat(43));
    const retainedBuild = { ...build, packages: [{ ...build.packages[0], integrity: retainedIntegrity }] };
    const verdict = {
      formatVersion: 1, runId: 'readiness-fixture', completedAt: new Date(0).toISOString(),
      scenario: 'lost_response_reload', tier: 'fixture_preview', profile: 'demo', channel: 'browser_ui', width: 320,
      result: 'passed', control: { kind: 'block_read', negates: 'awaiting_payment', applied: true },
      build: retainedBuild, stimulus: {}, steps: [], findings: [],
      harness: { runnerVersion: '1.0.0', catalogueVersion: 1, adapter: { kind: 'default', fields: [], digest: null },
        autoProgress: [], observer: 'fixture', declaredOutcomes: [] },
      durations: { totalMs: 0, byPhase: {} },
    };
    const input = {
      candidate: { artifact: 'demo', configuration: 'demo', environment: 'local', database: 'unobserved', schema: 'unobserved' },
      inventoryComplete: false, loadedPackages: [], contributions: [], vocabulary: [], exemptions: [],
      bindings: { ports: {}, triggers: {}, routes: {}, env: {} },
      storefront: { configurations: ['demo'], bindingFile: 'host.ts', declaredOperations: {}, boundOperations: [],
        recheck: 'npm run proof:fixture', build, verdicts: [verdict] },
    };
    await writeFile(app, `export const createVerificationInput = () => (${JSON.stringify(input)});`);
    const cli = 'packages/platform/src/lifecycle/openlup.mjs';
    const { status, stdout, stderr } = spawnSync(process.execPath, [cli, 'verify', '--app', app, '--json'], { encoding: 'utf8' });
    expect(status).toBe(2);
    const [flow] = JSON.parse(stdout).storefront.flows;
    expect(flow.build).toEqual(build);
    expect(flow.proven.tiers[0].present[0]).toMatchObject({ build: retainedBuild, freshness: 'stale' });
    expect(stdout).toContain(`"integrity":"${integrity}"`);
    expect(stdout).toContain(`"integrity":"${retainedIntegrity}"`);
    expect(() => scanPrivateOutput(stdout + '\n' + stderr)).not.toThrow();
  });
  it('runs fixture proof on its own runner and authenticates the database journeys', () => {
    const workflow = readFileSync('.github/workflows/published-tree-ci.yml', 'utf8');
    const install = workflow.split('  install-browser:')[1]!.split('  install-fixture:')[0]!;
    const fixture = workflow.split('  install-fixture:')[1]!.split('  install-fresh-store:')[0]!;
    expect(install).toContain('packages: read');
    expect(install).toContain(`timeout-minutes: \${{ matrix.groups == '${storefrontProofGroupIndex}' && 22 || matrix.groups == '7,8' && 15 || 12 }}`);
    // Reserve a minute and charge all elapsed time from the first job step.
    expect(install).toContain("OPENLUP_STARTER_BROWSER_RETRY_BUDGET_MS: '660000'");
    for (const job of [install, fixture]) {
      const start = job.indexOf('OPENLUP_STARTER_BROWSER_JOB_STARTED_MS=');
      expect(start).toBeGreaterThan(0);
      expect(start).toBeLessThan(job.indexOf('actions/checkout'));
    }
    expect(install).toContain('docker login ghcr.io');
    const registryLogin = install.indexOf('docker login');
    const database = install.indexOf(' --groups "$BROWSER_GROUPS"');
    expect(database).toBeGreaterThan(registryLogin);
    expect(install).not.toContain(' --tier fixture');
    expect(fixture).toContain(' --tier fixture --fixture-part "$FIXTURE_PART"');
    expect(fixture).not.toMatch(/docker login|--groups/u);
    expect(fixture).toContain('name: install-fixture (${{ matrix.part }})');
    expect(fixture).toContain('fail-fast: false');
    expect(fixture).toContain('FIXTURE_PART: ${{ matrix.part }}');
    const fixtureParts = fixture.match(/part: \[(.*)\]/u)![1]!.split(', ').map(part => part.trim());
    expect(fixtureParts).toEqual([...FIXTURE_PARTS]);
    const shards = install.match(/groups: \[(.*)\]/u)![1]!.replaceAll("'", '').split(', ');
    const groups = shards.flatMap(shard => parseArguments([...args, '--groups', shard]).groups!);
    expect(groups.filter(index => index === catalogueUpgradeGroupIndex)).toHaveLength(1);
    expect(groups.sort((left, right) => left - right)).toEqual(browserJourneyGroups.map((_, index) => index));
    expect(workflow).toContain('needs: [dco, typecheck, self-check, gitleaks]');
    for (const index of [storefrontProofGroupIndex, catalogueProductsGroupIndex, remainderGroupIndex]) {
      expect(shards).toContain(String(index));
    }
  });
  it('provisions the seeded template only for the catalogue selection and the remainder', () => {
    expect([...browserJourneyGroups.keys()].filter(browserGroupNeedsCatalogueTemplate))
      .toEqual([catalogueProductsGroupIndex, remainderGroupIndex]);
    const source = readFileSync('scripts/starter-browser-ci.mjs', 'utf8');
    expect(source).toMatch(/if \(browserGroupNeedsCatalogueTemplate\(groupIndex\)\)\s+await bootstrap\.query\(`CREATE DATABASE catalogue_browser_template /u);
  });
  it('gives only the storefront proof group its own Playwright command time limit', () => {
    expect(storefrontProofCommandTimeoutMs).toBe(1_080_000);
    expect(browserCommandTimeoutMs).toBe(300_000);
    for (const index of browserJourneyGroups.keys()) {
      expect(groupCommandTimeoutMs(index)).toBe(index === storefrontProofGroupIndex ? storefrontProofCommandTimeoutMs : browserCommandTimeoutMs);
    }
    // Leave time in the proof group's job for both the fixture run and setup.
    expect(storefrontProofCommandTimeoutMs).toBeLessThan(22 * 60_000 - 120_000);
    const source = readFileSync('scripts/starter-browser-ci.mjs', 'utf8');
    expect(source).toContain('...selection], root, processEnvironment, groupCommandTimeoutMs(groupIndex))');
  });
  it('T7 rows 10-11: reads the proof file only for the proof group, and refuses before any database starts', async () => {
    const proof = { configuration: 'second' };
    const read = vi.fn(async () => proof);
    expect(await readSelectedStorefrontProof('/app', [0, 7], read)).toBeNull();
    expect(read).not.toHaveBeenCalled();
    expect(await readSelectedStorefrontProof('/app', [storefrontProofGroupIndex], read)).toBe(proof);
    expect(await readSelectedStorefrontProof('/app', undefined, read)).toBe(proof);
    const refused = Object.assign(new Error('starter_storefront_proof_configuration_unknown'), { code: 'starter_storefront_proof_configuration_unknown',
      observed: 'names x', causeText: 'cause', fix: 'fix', recheck: 'recheck' });
    const log = vi.fn();
    const start = vi.fn();
    await expect(withCleanup(async defer => {
      await readSelectedStorefrontProof('/app', [storefrontProofGroupIndex], async () => { throw refused; }, log);
      await acquireStarterPostgres(defer, { start, ready: async () => true });
    })).rejects.toThrow('starter_browser_storefront_proof_refused');
    expect(start).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledWith('starter_storefront_proof_configuration_unknown: observed names x cause cause fix fix recheck recheck');
    expect(starterBrowserFailure(new Error('starter_browser_storefront_proof_refused'), 'application').message).toBe('starter_browser_storefront_proof_refused');
    // In the shard, the read follows the build and precedes the first PostgreSQL acquisition.
    const source = readFileSync('scripts/starter-browser-ci.mjs', 'utf8');
    const body = source.slice(source.indexOf('export async function runStarterBrowser'));
    expect(body.indexOf("command('npm', ['run', 'build']")).toBeLessThan(body.indexOf('readSelectedStorefrontProof('));
    expect(body.indexOf('readSelectedStorefrontProof(')).toBeLessThan(body.indexOf('acquireStarterPostgres('));
  });
});

describe('database connection errors', () => {
  it('fails a run whose work succeeded after an idle disconnect, and still releases every resource', async () => {
    const released: string[] = [];
    await expect(withConnectionCleanup(async (defer, guard) => {
      const pool = guard(new EventEmitter());
      defer(() => { released.push('postgres'); });
      expect(() => pool.emit('error', new Error('terminating connection due to administrator command'))).not.toThrow();
      return 'journeys passed';
    })).rejects.toThrow('starter_browser_database_connection_lost');
    expect(released).toEqual(['postgres']);
  });
  it('fails a run whose connection is lost during cleanup', async () => {
    await expect(withConnectionCleanup(async (defer, guard) => {
      const client = guard(new EventEmitter());
      defer(() => { client.emit('error', new Error('connection terminated unexpectedly')); });
      return 'journeys passed';
    })).rejects.toThrow('starter_browser_database_connection_lost');
  });
  it('fails a run whose borrowed pool client disconnects while lent out', async () => {
    const pool = new pg.Pool({ connectionString: 'postgresql://127.0.0.1:1/unused' });
    await expect(withConnectionCleanup(async (defer, guard) => {
      guard(pool);
      defer(() => pool.end());
      const borrowed = new EventEmitter();
      pool.emit('connect', borrowed);
      expect(() => borrowed.emit('error', new Error('connection terminated unexpectedly'))).not.toThrow();
      return 'journeys passed';
    })).rejects.toThrow('starter_browser_database_connection_lost');
  });
  it('fails, after cleanup, a run whose unguarded helper connection errors outside any listener', () => {
    // A child process: inside Vitest the test runner itself would report the uncaught error.
    const script = `import { EventEmitter, once } from 'node:events';
import { withConnectionCleanup } from './scripts/starter-browser-ci.mjs';
const released = [];
try {
  await withConnectionCleanup(async defer => {
    defer(() => { released.push('postgres'); });
    const probe = new EventEmitter();
    await new Promise(resolve => setImmediate(() => { resolve(); probe.emit('error', new Error('Connection terminated unexpectedly')); }));
    await new Promise(resolve => setImmediate(resolve));
    return 'journeys passed';
  });
  console.log('passed');
} catch (error) { console.log(error.message, released.join(',')); }`;
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8' });
    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toBe('starter_browser_database_connection_lost postgres');
  });
  it('returns the work result when every connection held', async () => {
    await expect(withConnectionCleanup(async (_defer, guard) => { guard(new EventEmitter()); return 'ok'; })).resolves.toBe('ok');
  });
  it('guards every PostgreSQL client and pool the runner creates', () => {
    const source = readFileSync('scripts/starter-browser-ci.mjs', 'utf8');
    expect(source.match(/new pg\.(?:Client|Pool)\(/gu)?.length).toBe(source.match(/guard\(new pg\.(?:Client|Pool)\(/gu)?.length);
    expect(source).toContain('await withConnectionCleanup(async (defer, guard, recordLoss) =>');
  });
});

describe('starter host process losses', () => {
  const start = () => spawn(process.execPath, ['-e',
    "process.on('message', () => process.exit(0)); process.send('ready');"], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
  it('fails after cleanup when a ready host exits on its own, including exit zero', async () => {
    const released: string[] = [];
    await expect(withConnectionCleanup(async (defer, _guard, recordLoss) => {
      defer(() => { released.push('container'); });
      defer(() => { released.push('other host'); });
      const child = start();
      const exited = watchStarterHost(child, 'supplements', defer, recordLoss);
      expect((await once(child, 'message'))[0]).toBe('ready');
      const stopped = once(child, 'exit');
      child.send('exit'); await stopped;
      expect(exited()).toBe(true);
      expect(released).toEqual([]);
      return 'journeys passed';
    })).rejects.toThrow('starter_browser_host_supplements_exited');
    expect(released).toEqual(['other host', 'container']);
  });
  it('accepts an intentional host stop through cleanup', async () => {
    const child = start();
    await expect(withConnectionCleanup(async (defer, _guard, recordLoss) => {
      watchStarterHost(child, 'coffee', defer, recordLoss);
      expect((await once(child, 'message'))[0]).toBe('ready');
      return 'journeys passed';
    })).resolves.toBe('journeys passed');
    expect(child.signalCode).toBe('SIGTERM');
  });
  it('records a real spawn error and fails only after the remaining cleanup', async () => {
    let cleaned = false;
    await expect(withConnectionCleanup(async (defer, _guard, recordLoss) => {
      defer(() => { cleaned = true; });
      const child = spawn(process.execPath + '-nonexistent', [], { stdio: 'ignore' });
      watchStarterHost(child, 'coffee', defer, recordLoss);
      await new Promise(done => child.once('close', done));
      expect(cleaned).toBe(false);
      return 'journeys passed';
    })).rejects.toThrow('starter_browser_host_coffee_exited');
    expect(cleaned).toBe(true);
  });
  it('records an error from a still-live child and then intentionally stops it', async () => {
    const child = start();
    let cleaned = false;
    await expect(withConnectionCleanup(async (defer, _guard, recordLoss) => {
      defer(() => { cleaned = true; });
      watchStarterHost(child, 'supplements', defer, recordLoss);
      await once(child, 'message');
      child.emit('error', new Error('host process error'));
      expect(cleaned).toBe(false);
      return 'journeys passed';
    })).rejects.toThrow('starter_browser_host_supplements_exited');
    expect(child.signalCode).toBe('SIGTERM');
    expect(cleaned).toBe(true);
  });
});

describe('starter browser failure reporting', () => {
  const escape = String.fromCharCode(27);
  const report = {
    suites: [{
      title: 'journey.spec.ts', file: 'journey.spec.ts', specs: [{
        title: 'passes', file: 'journey.spec.ts', line: 4,
        tests: [{ projectName: 'supplements', status: 'expected', results: [{ status: 'passed', duration: 900 }] }],
      }],
      suites: [{
        title: 'database subscription care', file: 'journey.spec.ts', suites: [], specs: [
          { title: 'renews', file: 'journey.spec.ts', line: 21, tests: [{ projectName: 'coffee', status: 'unexpected',
            results: [{ status: 'timedOut', duration: 60012.4, errors: [{ message: 'Test timeout of 60000ms exceeded.' }] }] }] },
          { title: 'shows the receipt', file: 'journey.spec.ts', line: 40, tests: [{ projectName: 'supplements', status: 'unexpected',
            results: [{ status: 'failed', duration: 10450, errors: [{ message: `Error: expect(${escape}[31mlocator${escape}[39m).toBeVisible() failed\n\nLocator: getByText('customer@example.test')` }] }] }] },
        ],
      }],
    }],
  };

  it('names each failed test with its location, duration and error class', () => {
    expect(failedTestSummaries(report)).toEqual([
      { title: 'database subscription care › renews', project: 'coffee', location: 'journey.spec.ts:21', durationMs: 60012, errorClass: 'Test timeout' },
      { title: 'database subscription care › shows the receipt', project: 'supplements', location: 'journey.spec.ts:40', durationMs: 10450, errorClass: 'expect.toBeVisible' },
    ]);
    const lines = formatFailedTests(failedTestSummaries(report));
    expect(lines).toEqual([
      'Starter browser failed test: [coffee] database subscription care › renews (journey.spec.ts:21, 60012 ms): Test timeout',
      'Starter browser failed test: [supplements] database subscription care › shows the receipt (journey.spec.ts:40, 10450 ms): expect.toBeVisible',
    ]);
    // Error bodies, locators and values never reach the printed lines.
    expect(lines.join('\n')).not.toMatch(/customer@|Locator|60000ms/u);
  });

  it.each([
    [{ status: 'failed', errors: [{ message: 'Error: expect(received).toHaveText(expected)\n\nExpected: "secret"' }] }, 'expect.toHaveText'],
    [{ status: 'failed', errors: [{ message: 'Error: expect(page).not.toHaveURL(expected) failed' }] }, 'expect.toHaveURL'],
    [{ status: 'failed', errors: [{ message: 'locator.click: Timeout 10000ms exceeded.\nCall log: value' }] }, 'locator.click timeout'],
    [{ status: 'failed', errors: [{ message: 'Error: starter_care_fixture_missing\nat value' }] }, 'starter_care_fixture_missing'],
    [{ status: 'failed', errors: [{ message: 'TypeError: Cannot read properties of undefined (reading "secret")' }] }, 'TypeError'],
    [{ status: 'failed', errors: [{ message: 'something private happened' }] }, 'unclassified'],
    [{ status: 'interrupted' }, 'Interrupted'],
    [undefined, 'unclassified'],
  ])('classifies a failure without its message body', (result, expected) => {
    expect(classifyTestFailure(result)).toBe(expected);
  });

  it.each([
    'password authentication failed for user "starter_runtime"',
    'Received: {"note":"acquisition_private_customer_note"}',
    'Error: connect postgres://starter_alice_secret:pw@db failed',
    'Error: starter_care_fixture_missing for value',
  ])('never takes a code-like fragment of a value as the class', message => {
    expect(classifyTestFailure({ status: 'failed', errors: [{ message }] })).not.toMatch(/starter_|acquisition_/u);
  });

  it.each([
    ['Error: expected janedoe@example.com expect(value).toJanedoeSecret(', 'Error'],
    ['Error: x\nexpect(value).toLeak(', 'Error'],
    ['expect(value).toJanedoeSecret(x)', 'expect.other'],
    ['JanedoeError: boom', 'unclassified'],
    ['janedoe.secret: Timeout 10000ms exceeded.', 'action timeout'],
    ['locator.janedoe: Timeout 10000ms exceeded.', 'action timeout'],
  ])('reports only known names for %s', (message, expected) => {
    expect(classifyTestFailure({ status: 'failed', errors: [{ message }] })).toBe(expected);
  });

  it('withholds details that match private output and reports a missing report', async () => {
    const privateReport = { suites: [{ specs: [{ title: 'uses token value-123', file: 'journey.spec.ts', line: 1,
      tests: [{ projectName: 'coffee', status: 'unexpected', results: [{ status: 'failed', duration: 1 }] }] }] }] };
    expect(formatFailedTests(failedTestSummaries(privateReport), ['value-123']))
      .toEqual(['Starter browser failed tests: 1; details withheld because they matched private output']);
    const directory = await mkdtemp(join(tmpdir(), 'starter-browser-report-'));
    try {
      const log = vi.fn();
      await reportFailedTests(join(directory, browserReportName), [], log);
      expect(log.mock.calls).toEqual([['Starter browser failed tests: report unavailable']]);
      await writeFile(join(directory, browserReportName), JSON.stringify(report));
      log.mockClear();
      await reportFailedTests(join(directory, browserReportName), [], log);
      expect(log).toHaveBeenCalledTimes(2);
    } finally { await rm(directory, { recursive: true, force: true }); }
  });

  it('prints the fixture exit and scanned failure details without raw Playwright output', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'starter-fixture-report-'));
    try {
      const path = join(directory, browserReportName);
      const spec = { title: 'storefront proof at 320', file: 'browser/storefront-runner.spec.ts', line: 42,
        tests: [{ projectName: 'fixture_preview', status: 'unexpected', results: [{ status: 'failed', duration: 123,
          errors: [{ message: 'Error: expect(locator).toBeVisible() failed\nReceived: private@example.test' }] }] }] };
      await writeFile(path, JSON.stringify({ suites: [{ specs: [spec] }] }));
      const status = 'storefront proof: Playwright exited with status 1. Run `npm run proof:fixture` again.';
      const output = `Received: private@example.test\n${status}\n`;
      const log = vi.fn();
      await reportFixtureProof(output, [], path, log);
      expect(log.mock.calls.flat()).toEqual([
        'Starter browser failed test: [fixture_preview] storefront proof at 320 (browser/storefront-runner.spec.ts:42, 123 ms): expect.toBeVisible',
        status,
      ]);
      await writeFile(path, JSON.stringify({ suites: [{ specs: [{ ...spec, title: 'uses private@example.test' }] }] }));
      log.mockClear();
      await reportFixtureProof(output, [], path, log);
      expect(log.mock.calls.flat()).toEqual(['Starter browser failed tests: 1; details withheld because they matched private output', status]);
    } finally { await rm(directory, { recursive: true, force: true }); }
  });

  it('reports the fixture deadline and the last scanned progress lines without a JSON report', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'starter-fixture-timeout-'));
    try {
      const log = vi.fn();
      const failure = { killed: true, signal: 'SIGTERM', code: null };
      const missingReport = join(directory, browserReportName);
      const earlyLines = Array.from({ length: 20 }, (_, index) => `storefront proof phase build: ${index} ms`);
      const progress = ['[WebServer] Fixture preview: http://127.0.0.1:49152', 'Running 12 tests using 4 workers', '··F'];
      const output = [...earlyLines, 'Received: private@example.test', ...progress.slice(0, -1), '\x1b[32m··F\x1b[0m'].join('\n');
      await reportFixtureProof(output, [], missingReport, log, failure);
      expect(log.mock.calls.flat()).toEqual([
        'Starter fixture proof timed out after 900000 ms',
        'Starter browser failed tests: report unavailable',
        ...earlyLines.slice(3), ...progress,
      ]);

      log.mockClear();
      await expect(reportFixtureProof('storefront proof: private-value', ['private-value'], undefined, log, failure))
        .rejects.toThrow('starter_browser_private_output_detected');
      expect(log.mock.calls.flat()).toEqual(['Starter fixture proof timed out after 900000 ms']);
    } finally { await rm(directory, { recursive: true, force: true }); }
  });

  it('writes the JSON report into the fixture mount alongside the dot reporter', () => {
    const reference = imageReference(readCiImage('starter-browser'));
    const command = browserArguments('/tmp/starter', reference, 'proof');
    expect(command).toContain('--reporter=dot,json');
    const variable = command.indexOf(`PLAYWRIGHT_JSON_OUTPUT_FILE=/app/.context/care-browser/${browserReportName}`);
    expect(command[variable - 1]).toBe('-e');
    expect(variable).toBeLessThan(command.indexOf(reference));
  });

  it('keeps Node error codes and SQLSTATE codes in the failure name', () => {
    const coded = (code: string) => Object.assign(new Error('private detail'), { code });
    expect(starterBrowserFailure(coded('ENOENT'), 'application').message).toBe('starter_browser_application_failed_node_ENOENT');
    expect(starterBrowserFailure(coded('EPERM'), 'application').message).toBe('starter_browser_application_failed_node_EPERM');
    expect(starterBrowserFailure(coded('42501'), 'install_coffee').message).toBe('starter_browser_install_coffee_failed_sqlstate_42501');
    expect(starterBrowserFailure(coded('ERR_MODULE_NOT_FOUND'), 'application').message).toBe('starter_browser_application_failed');
    expect(starterBrowserFailure(new Error('starter_owned_fixture_example: private detail'), 'owned_fixture_checkout').message)
      .toBe('starter_browser_owned_fixture_checkout_failed');
  });
});

describe('starter browser test durations', () => {
  const test = (title: string, projectName: string, results: Array<{ status: string; duration: number }>) =>
    ({ title, file: 'journey.spec.ts', line: 1, tests: [{ projectName, status: 'expected', results }] });
  const report = { suites: [{ title: 'journey.spec.ts', specs: [test('opens the portal', 'coffee', [{ status: 'passed', duration: 812.6 }])],
    suites: [{ title: 'care', specs: [
      test('renews', 'supplements', [{ status: 'failed', duration: 4000 }, { status: 'passed', duration: 15230.2 }]),
      test('pauses', 'coffee', [{ status: 'timedOut', duration: 60012 }]),
      test('skips', 'coffee', [{ status: 'skipped', duration: 0 }]),
    ] }] }] };

  it('lists every test slowest first with project, duration, final status and retries, then a total', () => {
    expect(formatTestDurations(testDurationSummaries(report), { group: 3 })).toEqual([
      'Starter browser test duration: [coffee] care › pauses: 60012 ms, timedOut',
      'Starter browser test duration: [supplements] care › renews: 15230 ms, passed, retries 1',
      'Starter browser test duration: [coffee] opens the portal: 813 ms, passed',
      'Starter browser test duration: [coffee] care › skips: 0 ms, skipped',
      'Starter browser test durations: group 3, 4 tests, total 76055 ms',
    ]);
  });

  it('caps the per-test lines and summarises the rest', () => {
    const tests = Array.from({ length: 65 }, (_, index) => ({ title: `t${index}`, project: 'coffee', durationMs: index, status: 'passed', retries: 0 }));
    const lines = formatTestDurations(tests);
    expect(lines).toHaveLength(62);
    expect(lines[0]).toBe('Starter browser test duration: [coffee] t64: 64 ms, passed');
    expect(lines[59]).toBe('Starter browser test duration: [coffee] t5: 5 ms, passed');
    expect(lines.slice(-2)).toEqual(['Starter browser test durations: 5 more tests, 10 ms', 'Starter browser test durations: 65 tests, total 2080 ms']);
    expect(formatTestDurations(tests, { limit: 2 })).toHaveLength(4);
  });

  it('withholds titles that match private output and reports an empty run', () => {
    expect(formatTestDurations([{ title: 'uses value-123', project: 'coffee', durationMs: 5, status: 'passed', retries: 0 }], { group: 1, privateValues: ['value-123'] }))
      .toEqual(['Starter browser test durations: group 1, 1 tests, total 5 ms; details withheld because they matched private output']);
    expect(formatTestDurations(testDurationSummaries({}))).toEqual(['Starter browser test durations: 0 tests, total 0 ms; none recorded in the report']);
  });

  it('prints one warning for a missing or unparsable report and never throws', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'starter-browser-durations-'));
    const path = join(directory, browserReportName), log = vi.fn();
    try {
      await reportTestDurations(path, {}, log);
      await writeFile(path, '{"suites": [');
      await reportTestDurations(path, {}, log);
      expect(log.mock.calls).toEqual([['Starter browser test durations: report unavailable'], ['Starter browser test durations: report unavailable']]);
      log.mockClear();
      await writeFile(path, JSON.stringify(report));
      await reportTestDurations(path, { group: 2 }, log);
      expect(log.mock.calls.map(([line]) => line).at(-1)).toBe('Starter browser test durations: group 2, 4 tests, total 76055 ms');
    } finally { await rm(directory, { recursive: true, force: true }); }
  });
});

describe('starter browser single journeys retry', () => {
  it('decides a retry only for a first journeys failure with retry enabled', () => {
    expect(decideBrowserGroupRetry('journeys', 1, true)).toBe('retry');
    expect(decideBrowserGroupRetry('journeys', 2, true)).toBe('fail');
    expect(decideBrowserGroupRetry('journeys', 1, false)).toBe('fail');
    for (const phase of ['inputs', 'postgres_coffee', 'install_supplements', 'seed_coffee', 'runtime', 'host_supplements', 'cancelled'])
      expect(decideBrowserGroupRetry(phase, 1, true)).toBe('abort');
  });
  it('reruns a group whose journeys failed once and reports it as flaky', async () => {
    const report = vi.spyOn(console, 'error').mockImplementation(() => {});
    const attempts: [number, number][] = [], flaky: string[][] = [];
    try {
      await runBrowserGroupsWithRetry(async (index: number, _selection: unknown, attempt: number) => {
        attempts.push([index, attempt]);
        if (index === 2 && attempt === 1) throw new Error('timed out');
      }, () => 'journeys', [1, 2, 3], { retryJourneys: true, reportFlaky: (names: string[]) => flaky.push(names) });
      expect(attempts).toEqual([[1, 1], [2, 1], [2, 2], [3, 1]]);
      expect(flaky).toEqual([['starter browser group 3']]);
      expect(report).toHaveBeenCalledWith('Retrying starter browser group 3 once');
    } finally { report.mockRestore(); }
  });
  it('fails a group whose journeys also fail on the retry and still runs later groups', async () => {
    const report = vi.spyOn(console, 'error').mockImplementation(() => {});
    const attempts: [number, number][] = [], flaky: string[][] = [];
    const failure = new Error('retry failure');
    try {
      await expect(runBrowserGroupsWithRetry(async (index: number, _selection: unknown, attempt: number) => {
        attempts.push([index, attempt]);
        if (index === 0) throw attempt === 1 ? new Error('first failure') : failure;
      }, () => 'journeys', [0, 1], { retryJourneys: true, reportFlaky: (names: string[]) => flaky.push(names) })).rejects.toBe(failure);
      expect(attempts).toEqual([[0, 1], [0, 2], [1, 1]]);
      expect(flaky).toEqual([]);
      expect(report).toHaveBeenCalledWith('Starter browser group 1 failed during journeys on retry');
    } finally { report.mockRestore(); }
  });
  it('never retries a setup failure, nor a setup failure during the retry', async () => {
    const report = vi.spyOn(console, 'error').mockImplementation(() => {});
    const setup = new Error('starter_browser_arguments_invalid');
    try {
      const attempts: number[] = [];
      await expect(runBrowserGroupsWithRetry(async (_index: number, _selection: unknown, attempt: number) => {
        attempts.push(attempt);
        throw setup;
      }, () => 'install_coffee', [0, 1], { retryJourneys: true, reportFlaky: () => { throw new Error('unexpected'); } })).rejects.toBe(setup);
      expect(attempts).toEqual([1]);

      let phase = 'journeys';
      const retried: number[] = [];
      await expect(runBrowserGroupsWithRetry(async (_index: number, _selection: unknown, attempt: number) => {
        retried.push(attempt);
        if (attempt === 2) phase = 'postgres_supplements';
        throw attempt === 1 ? new Error('journeys failed') : setup;
      }, () => phase, [0, 1], { retryJourneys: true })).rejects.toBe(setup);
      expect(retried).toEqual([1, 2]);
    } finally { report.mockRestore(); }
  });
  it('never retries a cleanup failure and starts a retry only after a clean first cleanup', async () => {
    const report = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(decideBrowserGroupRetry('journeys', 1, true, { cleanupFailed: true })).toBe('fail');
      // Journeys passed but a release failed: the cleanup failure is not rerun.
      const cleanupOnly: number[] = [];
      await expect(runBrowserGroupsWithRetry((_index: number, _selection: unknown, attempt: number) => withGroupCleanup(async defer => {
        cleanupOnly.push(attempt);
        defer(() => { throw new Error('release failed'); });
      }), () => 'journeys', [0], { retryJourneys: true, reportFlaky: () => { throw new Error('unexpected'); } }))
        .rejects.toThrow('starter_browser_cleanup_failed');
      expect(cleanupOnly).toEqual([1]);
      // Journeys failed and a release failed too: still no rerun.
      const journeysFailure = new Error('journeys failed');
      const both: number[] = [];
      await expect(runBrowserGroupsWithRetry((_index: number, _selection: unknown, attempt: number) => withGroupCleanup(async defer => {
        both.push(attempt);
        defer(() => { throw new Error('release failed'); });
        throw journeysFailure;
      }), () => 'journeys', [0], { retryJourneys: true })).rejects.toBe(journeysFailure);
      expect(both).toEqual([1]);
      // A clean first cleanup completes before the retry starts.
      const events: string[] = [];
      await runBrowserGroupsWithRetry((_index: number, _selection: unknown, attempt: number) => withGroupCleanup(async defer => {
        events.push(`start ${attempt}`);
        defer(() => { events.push(`cleaned ${attempt}`); });
        if (attempt === 1) throw new Error('journeys failed');
      }), () => 'journeys', [0], { retryJourneys: true, reportFlaky: () => {} });
      expect(events).toEqual(['start 1', 'cleaned 1', 'start 2', 'cleaned 2']);
    } finally { report.mockRestore(); }
  });
  it('retries only when the rerun, later groups and the reserved tail still fit the budget', async () => {
    expect(defaultRetryBudgetMs).toBe(300000);
    expect(starterBrowserRetryBudgetMs({})).toBe(300000);
    expect(starterBrowserRetryBudgetMs({ OPENLUP_STARTER_BROWSER_RETRY_BUDGET_MS: '600000' })).toBe(600000);
    expect(starterBrowserRetryBudgetMs({ OPENLUP_STARTER_BROWSER_RETRY_BUDGET_MS: 'soon' })).toBe(300000);
    const job = { OPENLUP_STARTER_BROWSER_RETRY_BUDGET_MS: '660000', OPENLUP_STARTER_BROWSER_JOB_STARTED_MS: '1000' };
    const budgetMs = starterBrowserRetryBudgetMs(job, 361_000);
    expect(budgetMs).toBe(300_000);
    expect(decideBrowserGroupRetry('journeys', 1, true, { usedMs: 140_000, attemptMs: 140_000, reserveMs: 30_000, budgetMs })).toBe('budget');
    expect(starterBrowserRetryBudgetMs(job, 721_000)).toBe(0);
    // A single 280 s group plus a 100 s tail fits 660 s by exactly the reserve; 1 ms more does not.
    expect(decideBrowserGroupRetry('journeys', 1, true, { usedMs: 280000, attemptMs: 280000, reserveMs: 100000, budgetMs: 660000 })).toBe('retry');
    expect(decideBrowserGroupRetry('journeys', 1, true, { usedMs: 280000, attemptMs: 280000, reserveMs: 100001, budgetMs: 660000 })).toBe('budget');
    expect(decideBrowserGroupRetry('journeys', 1, true, { usedMs: 140000, attemptMs: 140000, laterGroups: 1, reserveMs: 210000, budgetMs: 660000 })).toBe('retry');
    // A later group and the catalogue reserve leave no room for a 160 s rerun.
    expect(decideBrowserGroupRetry('journeys', 1, true, { usedMs: 160000, attemptMs: 160000, laterGroups: 1, reserveMs: 210000, budgetMs: 660000 })).toBe('budget');
    // Time an earlier group already used counts against the rerun.
    expect(decideBrowserGroupRetry('journeys', 1, true, { usedMs: 400000, attemptMs: 120000, reserveMs: 30000, budgetMs: 660000 })).toBe('retry');
    expect(decideBrowserGroupRetry('journeys', 1, true, { usedMs: 520000, attemptMs: 120000, reserveMs: 30000, budgetMs: 660000 })).toBe('budget');
    const report = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      let clock = 0;
      const attempts: number[] = [];
      const failure = new Error('journeys failed');
      await expect(runBrowserGroupsWithRetry(async (_index: number, _selection: unknown, attempt: number) => {
        attempts.push(attempt);
        clock += 50;
        throw failure;
      }, () => 'journeys', [0], { retryJourneys: true, budgetMs: 99, now: () => clock })).rejects.toBe(failure);
      expect(attempts).toEqual([1]);
      expect(report).toHaveBeenCalledWith('Starter browser group 1 retry skipped: budget');
    } finally { report.mockRestore(); }
  });
});

it('requires both modes from each expected project in the database report', () => {
  const projects = ['supplements', 'coffee'];
  expect(() => assertDatabaseQuoteParity([], [])).toThrow('starter_browser_price_projects_missing');
  for (const witness of ['storefront proof price parity', 'commerce expectations'] as const) {
    const reports = projects.flatMap(project => ['one_time', 'subscription'].map(mode =>
      ({ project, title: witness + ' ' + mode, status: 'passed' })));
    assertDatabaseQuoteParity(reports, projects, witness);
    for (const missing of reports) {
      for (const candidates of [reports.filter(row => row !== missing), [...reports, missing],
        reports.map(row => row === missing ? { ...row, status: 'skipped' } : row)]) {
        expect(() => assertDatabaseQuoteParity(candidates, projects, witness)).toThrow(missing.title);
      }
    }
  }
});

it('credits each declared commerce case only from the final passing attempt for this manifest', () => {
  const cases = ['one_time', 'subscription'].map(mode => ({ mode, id: mode, sku: 'demo', quantity: 1, unitMinor: 5,
    shippingMinor: 1, discountMinor: 0, taxMinor: 0, totalMinor: 6 }));
  const profile = { offerRevision: 1, currency: 'XTS', cases };
  const source = JSON.stringify({ profiles: { store: profile } });
  const digest = createHash('sha256').update(source).digest('hex');
  const reports = cases.map(row => ({ title: 'commerce expectations ' + row.mode, project: 'store', status: 'passed',
    evidence: [JSON.stringify({ ...row, configuration: 'store', offerRevision: 1, currency: 'XTS', digest, priceDigest: 'a'.repeat(64) })] }));
  assertCommerceExpectations(reports, ['store'], source);
  expect(() => assertCommerceExpectations(reports, ['store'], source + ' ')).toThrow('starter_browser_commerce_evidence_missing');
  const [first, second] = reports;
  for (const evidence of [[], [...first!.evidence, ...first!.evidence], second!.evidence,
    [JSON.stringify({ ...JSON.parse(first!.evidence[0]!), unitMinor: 6 })]]) {
    expect(() => assertCommerceExpectations([{ ...first!, evidence }, second!], ['store'], source))
      .toThrow('starter_browser_commerce_evidence_missing');
  }
  const tests = testDurationSummaries({ suites: [{ specs: reports.map(row => ({ title: row.title, tests: [{ projectName: row.project,
    results: [{ status: 'failed', annotations: [{ type: 'commerce-expectation', description: row.evidence[0] }] }, { status: 'passed' }] }] })) }] });
  expect(() => assertCommerceExpectations(tests, ['store'], source)).toThrow('starter_browser_commerce_evidence_missing');
});

it('requires the account, published catalogue, tax, subscription and intake witnesses in their database groups', () => {
  const account = 'database subscription care › account contracts preserve the signed-in projection';
  const catalogue = ['lists and quotes the exact published SKU at 320px', 'lists and quotes the exact published SKU at 1280px',
    'published one_time purchase, admin reprice with buyer reconfirmation, and immutable historical order totals'];
  const intake = 'storefront proof preserves native intake and operator authority';
  for (const [group, titles] of [[accountCareGroupIndex, [account]], [catalogueProductsGroupIndex, catalogue],
    [remainderGroupIndex, ['US tax-exclusive M2-A1 journey: pricing V2, destination_v2, Quote V2 dynamic NY/CA tax, Prop 65 (PDP/checkout/paid-mail), and sales tax draft line']],
    [storefrontProofGroupIndex, [intake, 'subscription review keeps the second and regular charges through settlement']]] as const) {
    const reports = titles.map(title => ({ title, status: 'passed' }));
    assertDatabaseAccountCatalogueContracts(reports, group);
    for (const missing of reports) {
      expect(() => assertDatabaseAccountCatalogueContracts(reports.filter(report => report !== missing), group)).toThrow(missing.title);
      expect(() => assertDatabaseAccountCatalogueContracts(reports.map(report => report === missing ? { ...report, status: 'skipped' } : report), group))
        .toThrow(missing.title);
    }
  }
});
