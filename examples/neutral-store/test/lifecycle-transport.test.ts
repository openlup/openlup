import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { env as processEnv } from 'node:process';
import { fileURLToPath } from 'node:url';

async function runBounded<T>(items: readonly T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  const queue = [...items];
  await Promise.all(Array.from({ length: Math.min(limit, queue.length) }, async () => {
    for (let item = queue.shift(); item !== undefined; item = queue.shift()) await fn(item);
  }));
}

async function spawnNodeAsync(cmd: string, args: readonly string[], options: { cwd: string; env: NodeJS.ProcessEnv }) {
  return await new Promise<{ status: number | null; stdout: string; stderr: string }>((resolveRun, rejectRun) => {
    const child = spawn(cmd, args, { cwd: options.cwd, env: options.env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout?.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
    child.stderr?.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    child.once('error', rejectRun);
    child.once('close', status => resolveRun({ status, stdout, stderr }));
  });
}

const root = fileURLToPath(new URL('../', import.meta.url));
const oneLine = (stdout: string) => {
  assert.match(stdout, /^[^\n]+\n$/u);
  return JSON.parse(stdout);
};
const marked = (report: unknown) => 'openlup-install-report:' + JSON.stringify(report) + '\n';
const findingKeys = ['cause', 'code', 'fix', 'observed', 'path', 'recheck'];
const reportKeys = ['command', 'configuration', 'exitCode', 'findings', 'formatVersion', 'packs', 'state'];

test('up_json_reports_four_fields_for_installer_refusal and verifies the real one-shot emitter', async () => {
  const scratch = join(root, '.context');
  mkdirSync(scratch, { recursive: true });
  const app = mkdtempSync(join(scratch, 'lifecycle-transport-'));
  const home = mkdtempSync(join(realpathSync(tmpdir()), 'lifecycle-home-'));
  const project = 'transport-' + randomUUID();
  const env = { ...processEnv, HOME: home, PATH: [app, dirname(process.execPath), '/usr/bin', '/bin', processEnv.PATH ?? ''].join(delimiter) };
  const observed = 'The rules file is absent for 1 adopter packs. é\n\r\t' + 'x'.repeat(500);
  const summary = { id: 'example:pack', version: 1, outcome: 'installed', types: [{ key: 'example:item', version: 2_147_483_647 }], taxClasses: ['example:standard'] };
  const accepted = { formatVersion: 1, configuration: 'coffee', exitCode: 0, state: 'satisfied', packs: [summary], findings: [] };
  try {
    for (const path of ['lifecycle', 'lifecycle.mjs', 'compose.yaml', 'browser-groups.mjs', 'lifecycle-refusals.mjs',
      'host/healthcheck.ts', 'host/runtime-database.ts', 'installation/refusals.ts', 'shared/refusals.ts', 'shared/seed-physical.ts', 'shared/action-path.ts', 'shared/config.ts']) {
      mkdirSync(join(app, path, '..'), { recursive: true });
      cpSync(join(root, path), join(app, path));
    }
    mkdirSync(join(app, 'owned'));
    writeFileSync(join(app, 'package.json'), '{"type":"module"}');
    const config = "export const selectConfiguration = (id = 'coffee') => ({ id });";
    const configFile = join(app, 'owned/store.config.ts');
    writeFileSync(configFile, config);
    writeFileSync(join(app, 'shared/config.ts'), "export const assertConfig = () => {}; export const assertConfigurationId = () => {}; export const parseStarterPort = () => 4319;");
    writeFileSync(join(app, 'installation/install.ts'), `
      import { refusal } from './refusals.ts';
      import { starterDiagnostic } from '../shared/refusals.ts';
      import { env } from 'node:process';
      export const bootstrapDemonstration = () => {};
      export function installDemonstration(config, bootstrap, progress) {
        progress.write('installer progress\\n');
        if (env.ST1_CARRIER_CASE === 'legacy-conflict') throw Object.assign(
          starterDiagnostic('starter_catalogue_build_conflict'), { code: 'EEXIST' });
        if (env.ST1_CARRIER_CASE === 'price-conflict') throw starterDiagnostic('starter_price_seed_conflict');
        if (env.ST1_CARRIER_CASE === 'driver') throw new Error('starter_price_seed_conflict');
        if (env.ST1_CARRIER_CASE === 'success') return [${JSON.stringify(summary)}];
        if (env.ST1_CARRIER_CASE === 'large') return Array.from({ length: 9000 }, (_, i) => ({
          ...${JSON.stringify(summary)}, id: 'example:' + i, types: [{ key: 'example:item-' + i, version: 1 }]
        }));
        throw refusal('starter_catalogue_rules_required', 'owned/catalogue-rules.cjs', ${JSON.stringify(observed)},
          'Installing an adopter pack requires a publication rules bundle.', 'Restore the tested bundle.', 'Recheck the demo.');
      }
    `);
    writeFileSync(join(app, 'docker'), `#!${process.execPath}
      import { spawn } from 'node:child_process';
      import { appendFileSync, readFileSync, unlinkSync } from 'node:fs';
      import { env } from 'node:process';
      const args = process.argv.slice(2), mode = env.ST1_CARRIER_CASE;
      if (args[0] === 'buildx' || args[0] === 'version' || (args[0] === 'compose' && args[1] === 'version')) {
        if (mode === 'missing-' + args[0]) {
          process.stderr.write('untrusted-engine-output');
          process.exit(1);
        }
        process.exit(0);
      }
      appendFileSync(env.ST1_CALLS_FILE || 'calls', JSON.stringify(args) + '\\n');
      const call = args.includes('config') ? 'config' : args[1] === '--project-name' ? args[3] : args[1];
      if (call === 'config') process.stdout.write(${JSON.stringify(JSON.stringify({ name: project }))});
      else if (args[0] === 'ps') process.exit(0);
      else if (call !== 'run') {
        process.stdout.write('compose progress\\n');
        if (mode === 'missing-installer' && args.at(-1) === 'database') unlinkSync(process.argv[1]);
        if ((['before', 'missing-buildx'].includes(mode) && call === 'build') || (mode === 'wait' && args.at(-1) === 'database')
          || (mode === 'after' && args.at(-1) === 'application')) process.exitCode = 1;
      } else if (mode === 'signal') process.kill(process.pid, 'SIGTERM');
      else if (mode.startsWith('fake') || mode === 'after') {
        const bytes = readFileSync(env.ST1_REPORT_FILE || 'child-report');
        const accent = bytes.indexOf(Buffer.from('é'));
        const split = accent < 0 ? 17 : accent + 1;
        process.stdout.write(bytes.subarray(0, split));
        setImmediate(() => process.stdout.write(bytes.subarray(split)));
        process.exitCode = Number(env.ST1_CARRIER_STATUS);
      } else {
        const child = spawn(process.execPath, args.slice(args.indexOf('node') + 1),
          { stdio: 'inherit', env: { ...env, OPENLUP_STARTER_MARKED_REPORT: args.includes('OPENLUP_STARTER_MARKED_REPORT=1') ? '1' : '' } });
        child.on('close', code => { process.exitCode = code ?? 1; });
      }
    `, { mode: 0o755 });
    const verifyUpResult = (run: { status: number | null; stdout: string; stderr: string }, callsFile: string, args: string[]) => {
      const calls: string[][] = readFileSync(callsFile, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
      if (!args.includes('--json')) return { run, calls, report: undefined };
      const report = oneLine(run.stdout);
      assert.deepEqual(Object.keys(report).sort(), reportKeys);
      assert.equal(run.status, report.exitCode);
      assert.equal(report.command, 'up');
      if (report.state === 'violated') assert.deepEqual(Object.keys(report.findings[0]).sort(), findingKeys);
      return { run, calls, report };
    };
    const up = (mode: string, args = ['--json', '--configuration', 'coffee'], bytes: string | Uint8Array = marked(accepted), status = 0) => {
      const reportFile = join(app, 'child-report');
      const callsFile = join(app, 'calls');
      writeFileSync(reportFile, bytes);
      writeFileSync(callsFile, '');
      const noInstaller = mode === 'missing-installer';
      const run = spawnSync(noInstaller ? process.execPath : './lifecycle', [...(noInstaller ? ['lifecycle.mjs'] : []), 'up', ...args],
        { cwd: app, encoding: 'utf8', maxBuffer: 4_194_304,
          env: { ...env, ...(noInstaller ? { PATH: app } : {}), ST1_CARRIER_CASE: mode, ST1_CARRIER_STATUS: String(status), ST1_REPORT_FILE: reportFile, ST1_CALLS_FILE: callsFile } });
      assert.ifError(run.error);
      return verifyUpResult(run, callsFile, args);
    };
    const copyIsolatedApp = (dest: string) => cpSync(app, dest, {
      recursive: true,
      filter: src => {
        const rel = src.slice(app.length);
        return !rel.startsWith('/.context') && !rel.startsWith('/child-report') && !rel.startsWith('/calls');
      },
    });
    const upAsync = async (mode: string, args = ['--json', '--configuration', 'coffee'], bytes: string | Uint8Array = marked(accepted), status = 0, subApp?: string) => {
      const ownedDir = subApp ?? mkdtempSync(join(scratch, 'lifecycle-sub-'));
      if (!subApp) copyIsolatedApp(ownedDir);
      const reportFile = join(ownedDir, 'child-report');
      const callsFile = join(ownedDir, 'calls');
      writeFileSync(reportFile, bytes);
      writeFileSync(callsFile, '');
      const subEnv = {
        ...env,
        PATH: [ownedDir, dirname(process.execPath), '/usr/bin', '/bin', processEnv.PATH ?? ''].join(delimiter),
      };
      try {
        const noInstaller = mode === 'missing-installer';
        const run = await spawnNodeAsync(noInstaller ? process.execPath : join(ownedDir, 'lifecycle'), [...(noInstaller ? ['lifecycle.mjs'] : []), 'up', ...args],
          { cwd: ownedDir, env: { ...subEnv, ...(noInstaller ? { PATH: ownedDir } : {}), ST1_CARRIER_CASE: mode, ST1_CARRIER_STATUS: String(status), ST1_REPORT_FILE: reportFile, ST1_CALLS_FILE: callsFile } });
        return verifyUpResult(run, callsFile, args);
      } finally {
        if (!subApp) rmSync(ownedDir, { recursive: true, force: true });
      }
    };
    for (const [mode, expected] of [['missing-buildx', /docker buildx version/u], ['missing-version', /Docker daemon/u],
      ['missing-compose', /docker compose version/u]] as const) {
      const probe = up(mode);
      assert.equal(probe.run.status, 2);
      assert.equal(probe.report.findings[0].code, 'starter_installation_failed');
      assert.match(probe.report.findings[0].fix, expected);
      assert.doesNotMatch(probe.run.stderr + probe.run.stdout, /untrusted-engine-output/u);
      // Compose can build without Buildx, so only a failed build reports its absence.
      const built = mode === 'missing-buildx';
      assert.equal(probe.calls.some(args => args.includes('build')), built);
      assert.equal(existsSync(join(app, '.context/compose-project')), built);
      rmSync(join(app, '.context/compose-project'), { force: true });
    }
    const refusal = up('refusal');
    assert.deepEqual(refusal.calls[5], ['compose', '--project-name', project, 'run', '--rm', '--no-deps', '-T', '--env', 'OPENLUP_STARTER_MARKED_REPORT=1', 'installation',
      'node', 'lifecycle.mjs', 'install', '--configuration', 'coffee', '--json']);
    assert.match(refusal.run.stderr, /compose progress/u);
    assert.doesNotMatch(refusal.run.stderr, /installer progress/u);
    assert.equal(refusal.report.configuration, 'coffee');
    assert.deepEqual(refusal.report.packs, []);
    assert.equal(refusal.report.findings[0].observed, observed);
    assert.equal(refusal.report.findings[0].code, 'starter_catalogue_rules_required');
    assert.equal(refusal.calls.length, 6);
    const { command: _up, ...refusalEnvelope } = refusal.report;
    assert.equal(up('fake', undefined, marked(refusalEnvelope), 2).report.findings[0].observed, observed);
    await Promise.all([
      ...([
        ['checkout_recovery_schedule_change_blocked_open_episodes', 'checkoutRecoveryReminders', 'Keep the current schedule in effect.'],
        ['fulfillment_stock_current_idempotency_conflict', 'owned/store.config.ts', 'Restore the original stock inputs for this SKU, then rerun the demo installer.'],
      ] as const).map(async ([code, path, fix]) => {
        const finding = { ...refusalEnvelope.findings[0], code, path, fix };
        const result = await upAsync('fake', undefined, marked({ ...refusalEnvelope, findings: [finding] }), 2);
        assert.deepEqual(result.report.findings, [finding]);
        assert.equal(result.calls.length, 6);
      }),
      (async () => {
        const text = await upAsync('refusal', ['--configuration', 'coffee']);
        assert.equal(text.run.status, 2);
        assert.match(text.run.stderr, /starter_catalogue_rules_required\nObserved: .*é\\n\\r\\t[^\n]+\nCause: /u);
        assert.equal(text.calls.length, 6);
      })(),
      (async () => {
        const successful = await upAsync('success', ['--configuration', 'coffee', '--json']);
        assert.deepEqual(successful.report.packs, [summary]);
        assert.match(successful.run.stderr, /preflight[\s\S]*build[\s\S]*database[\s\S]*install[\s\S]*application[\s\S]*runtime probe[\s\S]*ready/u);
      })(),
    ]);
    assert.doesNotMatch(refusal.run.stderr, /runtime probe|ready/u);
    await runBounded([
      ['legacy-conflict', 'starter_catalogue_build_conflict', /Restore the original declaration and rules.*new pack version/u],
      ['price-conflict', 'starter_price_seed_conflict', /owned price, discount or rounding inputs after seeding, restore the originals.*reconcile divergent seed rows with the original demo inputs.*close other active or open explicit subscription rows or withdraw pending rows.*rebuild a disposable demo.*new market\.currency needs that rebuild.*Change the currency or country/u],
      ['driver', 'starter_installation_failed', /Compose availability/u],
    ] as const, 3, async ([mode, code, fix]) => {
      const subApp = mkdtempSync(join(scratch, 'lifecycle-sub-'));
      copyIsolatedApp(subApp);
      try {
        const [{ report, calls }, privateText] = await Promise.all([
          upAsync(mode, undefined, undefined, 0, subApp),
          spawnNodeAsync(process.execPath, ['lifecycle.mjs', 'install', '--configuration', 'coffee'],
            { cwd: subApp, env: { ...env, ST1_CARRIER_CASE: mode } }),
        ]);
        assert.equal(report.findings[0].code, code);
        assert.match(report.findings[0].fix, fix);
        assert.deepEqual(report.packs, []);
        assert.equal(calls.length, 6);
        assert.equal(privateText.status, 2);
        assert.equal(privateText.stderr, (mode === 'driver' ? 'starter_price_seed_conflict' : code) + '\n');
      } finally {
        rmSync(subApp, { recursive: true, force: true });
      }
    });
    await runBounded([
      async () => {
        const large = await upAsync('large');
        assert.ok(Buffer.byteLength(large.run.stdout) > 1_048_576);
        assert.equal(large.report.packs.length, 9000);
        assert.equal(large.calls.at(-1)?.at(-1), 'runtime-probe');
      },
      ...([
        [['--json', '--unknown'], 'starter_argument_unknown'],
        [['--json', '--json'], 'starter_argument_duplicate'],
        [['--configuration', '--json'], 'starter_argument_value_required'],
        [['--configuration', 'coffee', '--configuration', 'coffee', '--json'], 'starter_argument_duplicate'],
      ] as const).map(([args, code]) => async () => {
        const { report, calls } = await upAsync('unused', [...args]);
        assert.equal(report.configuration, '');
        assert.equal(report.findings[0].code, code);
        assert.deepEqual(calls, []);
      }),
    ], 4, fn => fn());
    writeFileSync(configFile, 'throw new Error("private-import-detail");');
    const importRefusal = up('unused');
    assert.equal(importRefusal.report.configuration, '');
    assert.equal(importRefusal.report.findings[0].code, 'starter_installation_failed');
    assert.ok(!JSON.stringify(importRefusal.report).includes('private-import-detail'));
    writeFileSync(configFile, config);

    const intact = marked(accepted);
    // Compose adds text on stdout, here without a line break before the report.
    const noisy = up('fake', undefined, 'Volume "example" exists. Recreate (data will be lost)?' + intact + 'more text\n');
    assert.equal(noisy.run.status, 0, noisy.run.stderr);
    assert.deepEqual(noisy.report.packs, [summary]);
    assert.match(noisy.run.stderr, /Recreate \(data will be lost\)\?more text/u);
    const digits = '0123456789abcdef'.repeat(4);
    const secret = up('fake', undefined, 'password ' + digits + ' '.repeat(8172) + '\n');
    assert.match(secret.run.stderr, /\[redacted\]/u);
    assert.ok(!secret.run.stderr.includes(digits.slice(-12)));
    const values = [0, 2_147_483_648, 1.5, '1'];
    const invalid = [
      '', 'noise\n', JSON.stringify(accepted) + '\n', intact + intact, '{\n', intact.trimEnd(), Buffer.from([0xc3, 0x0a]),
      ...[{ exitCode: 2 }, { state: 'violated' }, { configuration: 'supplements' }, { formatVersion: 2 }, { extra: true },
        ...values.flatMap(version => [{ packs: [{ ...summary, version }] },
          { packs: [{ ...summary, types: [{ ...summary.types[0], version }] }] }]),
      ].map(overrides => marked({ ...accepted, ...overrides })),
    ];
    const unknown = { ...accepted, packs: [], exitCode: 2, state: 'violated',
      findings: [{ ...refusal.report.findings[0], code: 'starter_unknown_underscore_name' }] };
    await runBounded([
      ...invalid.map(bytes => ['fake', bytes, 0] as const), ['fake', intact, 2] as const, ['signal', intact, 0] as const,
      ['fake', marked(unknown), 2] as const,
      ['before', intact, 0] as const, ['wait', intact, 0] as const, ['after', intact, 0] as const,
    ], 4, async ([mode, bytes, status]) => {
      const { run, report, calls } = await upAsync(mode, undefined, bytes, status);
      const unreadable = mode === 'fake' && status === 0;
      assert.equal(report.findings[0].code, unreadable ? 'starter_installation_report_unreadable' : 'starter_installation_failed');
      if (unreadable) assert.match(report.findings[0].observed, /^The installer finished without an error/u);
      if (bytes === 'noise\n') assert.match(run.stderr, /noise/u);
      assert.equal(report.findings[0].path, '/installation');
      assert.deepEqual(report.packs, mode === 'after' ? [summary] : []);
      assert.equal(calls.some(args => args.at(-1) === 'application'), mode === 'after');
    });
    const noInstaller = up('missing-installer');
    assert.equal(noInstaller.report.findings[0].code, 'starter_installation_failed');
    assert.equal(noInstaller.calls.length, 5);
    const missing = spawnSync(process.execPath, ['lifecycle.mjs', 'up', '--json'], { cwd: app, encoding: 'utf8', env: { PATH: app } });
    assert.equal(missing.status, 2);
    assert.equal(oneLine(missing.stdout).findings[0].code, 'starter_installation_failed');
    // Keep the production configuration validator and change only the owned fixture.
    for (const directory of ['shared', 'owned']) cpSync(join(root, directory), join(app, directory), { recursive: true });
    const realConfig = readFileSync(configFile, 'utf8').replace('export function selectConfiguration', 'function fixtureConfiguration');
    const { defaultConfigurationId } = await import('../owned/store.config.ts');
    await Promise.all(['up', 'install'].map(async route => {
      const result = await spawnNodeAsync(process.execPath, ['lifecycle.mjs', route, '--json', '--configuration', 'unknown-configuration'],
        { cwd: app, env });
      assert.equal(result.status, 2);
      const report = oneLine(result.stdout);
      assert.equal(report.configuration, '');
      assert.equal(report.findings[0].code, 'starter_configuration_unknown');
    }));
    const presentation = 'renewal.subscriptionCare.retention.offerPresentation';
    for (const [overrides, expectedId, code, path, fix] of [
      // An older owned configuration has no `mode`, so this case sets both fields.
      ["mode: 'demo', legal: { ...config.legal, demoOnly: false }", defaultConfigurationId, 'starter_configuration_invalid', 'owned/store.config.ts: mode, legal.demoOnly',
        'Remove `legal.demoOnly` and keep `mode`.'],
      ["market: { ...config.market, currency: 'usd' }", defaultConfigurationId, 'starter_market_invalid', 'market.currency',
        'market.currency must be a currency code of three letters A-Z, such as USD.'],
      ['id: 42', '', 'starter_configuration_invalid', 'id', 'id must be 1 to 80 characters: groups of the characters a-z and 0-9, separated by single - characters.'],
      ['id: 123', '', 'starter_configuration_invalid', 'id', 'id must be 1 to 80 characters: groups of the characters a-z and 0-9, separated by single - characters.'],
      // The report carries the ID, so an invalid one is reported before any other field.
      ["id: 'bad--id', market: { ...config.market, country: 'usa' }", '', 'starter_configuration_invalid', 'id', 'id must be 1 to 80 characters: groups of the characters a-z and 0-9, separated by single - characters.'],
      [`market: { ...config.market, locales: ['en', '${'a'.repeat(33)}'] as any }`, defaultConfigurationId, 'starter_locale_unsupported: invalid', 'market.locales',
        'market.locales must have only the languages en and pl.'],
      ['recovery: {}', defaultConfigurationId, 'starter_recovery_configuration_invalid', '/configuration'],
      [`renewal: { ...config.renewal, subscriptionCare: {
        ...config.renewal.subscriptionCare, retention: { ...config.renewal.subscriptionCare.retention, offerPresentation: 'always' },
      } }`, defaultConfigurationId, 'starter_retention_configuration_invalid', presentation,
        `Set ${presentation} to ask_permission_first or off, or omit it for ask_permission_first.`],
    ]) {
      writeFileSync(configFile, realConfig + `\nexport function selectConfiguration() {
        const config = fixtureConfiguration();
        return { ...config, ${overrides} };
      }\n`);
      await Promise.all(['up', 'install'].map(async route => {
        const result = await spawnNodeAsync(process.execPath, ['lifecycle.mjs', route, '--json'], { cwd: app, env });
        const report = oneLine(result.stdout);
        assert.equal(result.status, 2, result.stderr);
        assert.equal(report.configuration, expectedId);
        assert.equal(report.findings[0].code, code);
        assert.equal(report.findings[0].path, path);
        if (fix) assert.equal(report.findings[0].fix, fix);
        if (code === 'starter_recovery_configuration_invalid') assert.match(report.findings[0].fix, /required recovery states/u);
        assert.deepEqual(report.packs, []);
        assert.equal(result.stderr, '');
      }));
    }
  } finally { rmSync(app, { recursive: true, force: true }); rmSync(home, { recursive: true, force: true }); }
});
