import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { createServer } from 'node:net';
import { execFile, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { env } from 'node:process';
import { promisify } from 'node:util';
import { applicationHealthcheck } from '../host/healthcheck.ts';
import { parseHostArguments } from '../shared/config.ts';
import { configurations } from '../owned/store.config.ts';
import { childScope, childTestTimeoutMs } from './child-signal.ts';

const execFileAsync = promisify(execFile);
const root = new URL('../', import.meta.url).pathname;
function execute(script: string) {
  const child = spawn(process.execPath, ['-e', script], { stdio: 'pipe' });
  return once(child, 'exit').then(([code]) => code);
}

async function runBounded<T>(items: readonly T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  const queue = [...items];
  await Promise.all(Array.from({ length: Math.min(limit, queue.length) }, async () => {
    for (let item = queue.shift(); item !== undefined; item = queue.shift()) await fn(item);
  }));
}

async function runNodeAsync(args: readonly string[], options: { cwd: string; env?: NodeJS.ProcessEnv }) {
  return await new Promise<{ status: number | null; stdout: string; stderr: string }>((resolveRun, rejectRun) => {
    const child = spawn(process.execPath, args, { cwd: options.cwd, env: options.env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout?.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
    child.stderr?.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    child.once('error', rejectRun);
    child.once('close', status => resolveRun({ status, stdout, stderr }));
  });
}

describe('healthcheck proofs', { concurrency: 3 }, () => {

test('the direct host explains how to correct a refused port flag', { timeout: childTestTimeoutMs }, async t => {
  const children = childScope(t);
  assert.equal(parseHostArguments(['--port', '6000', '--listen', '0.0.0.0']).port, 6000);
  const direct = await children.run(process.execPath, ['host/server.ts', '--port', '1023'], {
    cwd: root, env: { ...env, OPENLUP_STARTER_PORT: '4320' },
  });
  assert.equal(direct.status, 1, direct.stderr);
  assert.match(direct.stderr, /starter_port_invalid\nObserved: .+\nCause: .+\nFix: Pass --port <1024–65535>.+\nRecheck: .+/u);
  assert.doesNotMatch(direct.stderr, /OPENLUP_STARTER_PORT|lifecycle up/u);
});

test('real lifecycle probe sends the configured Host; wrong Host and connection errors fail', { timeout: childTestTimeoutMs }, async t => {
  const children = childScope(t);
  await mkdir(resolve(root, '.context'), { recursive: true });
  const directory = await mkdtemp(resolve(root, '.context/healthcheck-'));
  let close: (() => Promise<void>) | undefined;
  try {
    for (const path of ['host', 'shared', 'owned', 'client-unit.mjs']) await cp(resolve(root, path), resolve(directory, path), { recursive: true });
    await rm(resolve(directory, 'owned/storefront-proof.json'), { force: true });
    await writeFile(resolve(directory, 'package.json'), '{"type":"module"}');
    const config = { ...structuredClone(Object.values(configurations)[0]!), publicOrigin: 'https://store.example.test' };
    await writeFile(resolve(directory, 'owned/store.config.ts'),
      `export function selectConfiguration() { return ${JSON.stringify(config)}; }`);
    const listener = createServer().listen(0, '127.0.0.1');
    await once(listener, 'listening');
    const address = listener.address();
    assert.ok(address && typeof address !== 'string');
    const port = address.port;
    await new Promise<void>((resolve, reject) => listener.close(error => error ? reject(error) : resolve()));
    const host = children.watch(process.execPath, ['--experimental-strip-types', 'host/server.ts', '--port', String(port)], { cwd: directory });
    close = async () => { await host.stop(); };
    await host.line(new RegExp(`^Neutral store local candidate: http://127\\.0\\.0\\.1:${port}$`, 'u'));
    const probe = applicationHealthcheck(config.publicOrigin, port)!;
    assert.deepEqual(probe.test.slice(0, 3), ['CMD', 'node', '-e']);
    assert.equal(await execute(probe.test[3]!), 0);
    assert.notEqual(await execute(applicationHealthcheck('https://wrong.example.test', port)!.test[3]!), 0);
    await close(); close = undefined;
    assert.notEqual(await execute(probe.test[3]!), 0);
  } finally { await close?.(); await rm(directory, { recursive: true, force: true }); }
});

test('Compose interpolates the listener, loopback mapping and working probe together', {
  skip: env.PATH === undefined && 'The raw extracted starter suite has an empty environment',
}, async () => {
  await Promise.all(([undefined, '', '4320'] as const).map(async value => {
    const expected = value || '4319';
    const { stdout: output } = await execFileAsync('docker', ['compose', '--env-file', '/dev/null', '-f', 'compose.yaml', 'config', '--no-env-resolution', '--format', 'json'],
      { cwd: root, env: { ...env, OPENLUP_STARTER_PORT: value, OPENLUP_STARTER_PREFLIGHT_HANDOFF: '/dev/null' }, encoding: 'utf8' });
    const app = JSON.parse(output).services.application;
    assert.equal(app.command[app.command.indexOf('--port') + 1], expected);
    assert.deepEqual(app.ports.map(({ host_ip, published, target }: Record<string, unknown>) => [host_ip, published, target]),
      [['127.0.0.1', expected, Number(expected)]]);
    assert.equal(await execute(`globalThis.fetch = async url => ({ok: url === 'http://127.0.0.1:${expected}/api/config'});\n${app.healthcheck.test[3]}`), 0);
  }));
});

test('lifecycle passes the resolved port to Compose and configures the probe authority separately', async () => {
  assert.equal(applicationHealthcheck(), undefined);
  // Exercise lifecycle's real override construction, without invoking Docker.
  await mkdir(resolve(root, '.context'), { recursive: true });
  const directory = await mkdtemp(resolve(root, '.context/healthcheck-default-'));
  const home = await mkdtemp(resolve(await realpath(tmpdir()), 'healthcheck-home-'));
  try {
    for (const path of ['host', 'shared', 'owned', 'installation', 'lifecycle.mjs', 'lifecycle-refusals.mjs', 'browser-groups.mjs', 'client-unit.mjs'])
      await cp(resolve(root, path), resolve(directory, path), { recursive: true });
    await writeFile(resolve(directory, 'package.json'), '{"type":"module"}');
    const config = structuredClone(Object.values(configurations)[0]!);
    const bin = resolve(directory, 'bin');
    await mkdir(bin);
    await writeFile(resolve(bin, 'docker'), `#!/bin/sh
if [ "$1" = version ] || [ "$2" = version ]; then exit 0; fi
printf '%s\\n' "$OPENLUP_STARTER_PORT" >> calls
case " $* " in *" config "*) printf '{"name":"healthcheck"}'; exit 0;; esac
if [ "$4" = "-f" ]; then /bin/cat > override.json; if [ "$FAIL_APP" = 1 ]; then exit 1; fi; fi
if [ "$4" = logs ]; then echo "application | $APP_CODE"; fi
if [ "$4" = run ]; then printf 'openlup-install-report:{"formatVersion":1,"state":"satisfied","exitCode":0,"configuration":"%s","packs":[],"findings":[]}\\n' "${config.id}"; fi
if [ "$9" = background-status ]; then if [ -z "${'$'}{STATUS:-}" ]; then echo private-text; exit 2; fi; printf '%s\\n' "$STATUS"; exit 0; fi
if [ "$4" = exec ] && [ "${'$'}{PROBE_FAILURE:-}" = 1 ]; then printf 'starter_runtime_database_auth_failed\\n'; exit 2; fi
`, { mode: 0o755 });
    const upAsync = (value?: string, ...args: string[]) => runNodeAsync(['lifecycle.mjs', 'up', ...args],
      { cwd: directory, env: { PATH: bin, HOME: home, OPENLUP_STARTER_PORT: value } });
    await runBounded(['--bad', '1023', '65536', '1e4', '6000', '06000'] as const, 4, async value => {
      const [refused, structured] = await Promise.all([upAsync(value), upAsync(value, '--json')]);
      assert.equal(refused.status, 2);
      assert.match(refused.stderr, /starter_port_invalid\nFix: .*OPENLUP_STARTER_PORT.*1024 to 65535.*lifecycle up/u);
      assert.doesNotMatch(refused.stderr, /--port/u);
      assert.equal(structured.status, 2);
      const { code, path, fix } = JSON.parse(structured.stdout).findings[0];
      assert.equal(code, 'starter_port_invalid');
      assert.equal(path, '/arguments');
      assert.equal(refused.stderr, `${code}\nFix: ${fix}\n`);
    });
    await assert.rejects(readFile(resolve(directory, 'calls')), { code: 'ENOENT' });
    await assert.rejects(readFile(resolve(directory, '.context/compose-project')), { code: 'ENOENT' });
    const refusal = await runNodeAsync(['lifecycle.mjs', 'up', '--json'],
      { cwd: directory, env: { PATH: bin, HOME: home, PROBE_FAILURE: '1' } });
    assert.equal(refusal.status, 2);
    assert.equal(JSON.parse(refusal.stdout).findings[0].code, 'starter_runtime_database_auth_failed');
    // Database startup can have changed the selected project before the fresh read fails.
    assert.equal(await readFile(resolve(directory, '.context/compose-project'), 'utf8'), 'healthcheck\n');
    for (const [value, publicOrigin] of [[undefined, undefined], ['', undefined], ['04320', undefined], ['6000', 'https://store.example.test:4443']]) {
      await writeFile(resolve(directory, 'owned/store.config.ts'), `export function selectConfiguration() { return ${JSON.stringify({ ...config, publicOrigin })}; }`);
      await writeFile(resolve(directory, 'calls'), '');
      const result = await upAsync(value);
      assert.equal(result.status, 0, result.stderr);
      const port = value ? Number(value) : 4319;
      assert.deepEqual((await readFile(resolve(directory, 'calls'), 'utf8')).trim().split('\n'), Array(9).fill(String(port)));
      assert.equal(await readFile(resolve(directory, '.context/compose-project'), 'utf8'), 'healthcheck\n');
      const { services: { application } } = JSON.parse(await readFile(resolve(directory, 'override.json'), 'utf8'));
      assert.deepEqual(application.command.slice(0, 4), ['node', '--experimental-strip-types', 'lifecycle.mjs', 'serve-demo']);
      assert.equal(application.command[application.command.indexOf('--port') + 1], String(port));
      assert.equal(Object.hasOwn(application, 'environment'), false);
      assert.deepEqual(application.healthcheck, applicationHealthcheck(publicOrigin, port));
      if (publicOrigin) assert.match(application.healthcheck.test[3], /port:6000,.*Host:"store\.example\.test:4443"/u);
    }
    // After a successful start, one line each says what is true about the worker and about renewals.
    const log = 'Read the output of the host: docker compose --project-name healthcheck logs application\n';
    const runs = `A background worker runs for the configuration ${config.id}.\n`;
    const statusExpectations: [string, string][] = [
      ['{"worker":true,"unconfirmed":0}', runs],
      ['{"worker":true,"unconfirmed":1}', `${runs}1 renewal payment has no final result. See Exceptions in the operator panel.\n`],
      ['{"worker":true,"unconfirmed":2}', `${runs}2 renewal payments have no final result. See Exceptions in the operator panel.\n`],
      ['{"worker":false,"unconfirmed":0}', `No background worker is connected for the configuration ${config.id}. ${log}`],
      ...['', 'no json', '{}'].map(status => [status, `The background worker and the renewal payments could not be checked. ${log}`] as [string, string]),
      ['{"worker":false,"unconfirmed":1,"hold":{"observed":"Recurring jobs are held since then.","fix":"See `./lifecycle jobs`."}}', 'Recurring jobs are held since then. See `./lifecycle jobs`.\n1 renewal payment has no final result. See Exceptions in the operator panel.\n'],
    ];
    for (const file of ['owned/store.config.ts', 'owned/renewal.config.ts']) {
      // Only the full layout has a file of its own for renewals.
      if (file === 'owned/renewal.config.ts') await writeFile(resolve(directory, file), '');
      else await rm(resolve(directory, 'owned/renewal.config.ts'), { force: true });
      for (const [status, lines] of statusExpectations) {
        const started = (...args: string[]) => runNodeAsync(['lifecycle.mjs', 'up', ...args],
          { cwd: directory, env: { PATH: bin, HOME: home, STATUS: status } });
        const result = await started();
        const structured = await started('--json');
        assert.equal(result.status, 0, result.stderr);
        assert.equal(result.stdout, lines + (config.renewal.enabled ? ''
          : `Renewals are off, so no subscription is charged again. To renew subscriptions, set 'enabled: true' in ${file} and run ./lifecycle up again.\n`));
        assert.equal(structured.status, 0);
        assert.deepEqual(Object.keys(JSON.parse(structured.stdout)).sort(), ['command', 'configuration', 'exitCode', 'findings', 'formatVersion', 'packs', 'state']);
      }
    }
    await assert.rejects(readdir(resolve(directory, '.context/.compose-operation')), { code: 'ENOENT' });
    const failed = await runNodeAsync(['lifecycle.mjs', 'up', '--json'],
      { cwd: directory, env: { PATH: bin, HOME: home, FAIL_APP: '1', APP_CODE: 'starter_email_provider_unused' } });
    const unusedSeam = JSON.parse(failed.stdout).findings[0];
    assert.equal(unusedSeam.code, 'starter_email_provider_unused');
    assert.match(unusedSeam.fix, /providerBindings\.emailTransport.*owned\/email-transport\.ts.*no order or account email would reach the provider/u);
    for (const code of ['starter_trusted_proxy_invalid', 'starter_trusted_proxy_conflict'] as const) {
      const refused = await runNodeAsync(['lifecycle.mjs', 'up', '--json'],
        { cwd: directory, env: { PATH: bin, HOME: home, FAIL_APP: '1', APP_CODE: code } });
      const finding = JSON.parse(refused.stdout).findings[0];
      assert.equal(finding.code, code);
      assert.match(finding.fix, /trusted proxy|OPENLUP_STARTER_TRUSTED_PROXY/u);
    }
  } finally { await Promise.all([directory, home].map(path => rm(path, { recursive: true, force: true }))); }
});

test('lifecycle holds one lock per directory and recovers it after an interruption', async () => {
  await mkdir(resolve(root, '.context'), { recursive: true });
  const directory = await mkdtemp(resolve(root, '.context/directory-lock-'));
  try {
    for (const path of ['host', 'shared', 'owned', 'installation', 'lifecycle.mjs', 'lifecycle-refusals.mjs', 'browser-groups.mjs', 'client-unit.mjs'])
      await cp(resolve(root, path), resolve(directory, path), { recursive: true });
    await writeFile(resolve(directory, 'package.json'), '{"type":"module"}');
    // The first command holds the lock while Docker starts a contender.
    await writeFile(resolve(directory, 'docker'), `#!/bin/sh
if [ -n "$CONTEND" ]; then
  for command in down up; do CONTEND="" "$NODE" lifecycle.mjs $command > /dev/null 2> contender-$command; echo "$?" >> contender-$command; done
fi
case " $* " in *" config "*) echo '{"name":"lock"}'; exit 0;; esac
case " $* " in *" version "*|" ps "*) ;; *" down "*) echo down >> mutations;; *) echo "$*" >> mutations;; esac
`, { mode: 0o755 });
    const down = (contend = '') => spawnSync(process.execPath, ['lifecycle.mjs', 'down'],
      { cwd: directory, env: { PATH: directory, HOME: directory, NODE: process.execPath, CONTEND: contend }, encoding: 'utf8' });
    const mutations = () => readFile(resolve(directory, 'mutations'), 'utf8');
    const project = resolve(directory, '.context/compose-project');
    const lock = resolve(directory, '.context/.compose-operation');
    await mkdir(dirname(project));
    await writeFile(project, 'lock\n', { mode: 0o600 });
    const holder = down('1');
    assert.equal(holder.status, 0, holder.stderr);
    for (const command of ['down', 'up'])
      assert.match(await readFile(resolve(directory, 'contender-' + command), 'utf8'), /starter_runtime_project_busy[\s\S]*\n2\n$/u);
    assert.equal(await mutations(), 'down\n');
    // `down` frees the directory for another project, and no command leaves its lock.
    await assert.rejects(readFile(project), { code: 'ENOENT' });
    await assert.rejects(readdir(lock), { code: 'ENOENT' });
    // An interrupted command leaves its marker, or only the directory. Both are recovered.
    await mkdir(lock);
    await writeFile(resolve(lock, '2147483647-abcdef'), '');
    assert.equal(down().status, 0);
    await mkdir(lock);
    const retry = down();
    assert.equal(retry.status, 0, retry.stderr);
    assert.equal(await mutations(), 'down\ndown\ndown\n');
  } finally { await rm(directory, { recursive: true, force: true }); }
});
});
