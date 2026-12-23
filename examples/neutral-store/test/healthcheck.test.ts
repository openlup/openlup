import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, cp, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { createServer } from 'node:net';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { env } from 'node:process';
import { applicationHealthcheck } from '../host/healthcheck.ts';
import { parseHostArguments } from '../shared/config.ts';
import { configurations } from '../owned/store.config.ts';
import { childScope, childTestTimeoutMs } from './child-signal.ts';

const root = new URL('../', import.meta.url).pathname;
function execute(script: string) {
  const child = spawn(process.execPath, ['-e', script], { stdio: 'pipe' });
  return once(child, 'exit').then(([code]) => code);
}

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
  for (const value of [undefined, '', '4320']) {
    const expected = value || '4319';
    const output = execFileSync('docker', ['compose', '--env-file', '/dev/null', '-f', 'compose.yaml', 'config', '--no-env-resolution', '--format', 'json'],
      { cwd: root, env: { ...env, OPENLUP_STARTER_PORT: value, OPENLUP_STARTER_PREFLIGHT_HANDOFF: "/dev/null" }, encoding: 'utf8' });
    const app = JSON.parse(output).services.application;
    assert.equal(app.command[app.command.indexOf('--port') + 1], expected);
    assert.deepEqual(app.ports.map(({ host_ip, published, target }: Record<string, unknown>) => [host_ip, published, target]),
      [['127.0.0.1', expected, Number(expected)]]);
    assert.equal(await execute(`globalThis.fetch = async url => ({ok: url === 'http://127.0.0.1:${expected}/api/config'});\n${app.healthcheck.test[3]}`), 0);
  }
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
if [ "$1" = ps ]; then
  case "$*" in *project=healthcheck*service=application*"publish=$OPENLUP_STARTER_PORT") echo "$RUNNING";; esac
  echo untrusted-port-output >&2; exit 0
fi
if [ "$2" = config ]; then printf '{"name":"healthcheck","services":{"application":{"ports":[%s]}}}' "$OVERRIDE"; exit 0; fi
if [ "$4 $5 $6" = "-f compose.yaml config" ]; then printf '{"services":{"application":{"ports":[%s]}}}' "$PORTS"; exit 0; fi
if [ "$4" = "-f" ]; then /bin/cat > override.json; if [ "$FAIL_APP" = 1 ]; then exit 1; fi; fi
if [ "$4" = logs ]; then echo "application | $APP_CODE"; fi
if [ "$4" = run ]; then printf 'openlup-install-report:{"formatVersion":1,"state":"satisfied","exitCode":0,"configuration":"%s","packs":[],"findings":[]}\\n' "${config.id}"; fi
if [ "$4" = exec ] && [ "${'$'}{PROBE_FAILURE:-}" = 1 ]; then printf 'starter_runtime_database_auth_failed\\n'; exit 2; fi
`, { mode: 0o755 });
    const up = (value?: string, ...args: string[]) => spawnSync(process.execPath, ['lifecycle.mjs', 'up', ...args],
      { cwd: directory, env: { PATH: bin, HOME: home, OPENLUP_STARTER_PORT: value }, encoding: 'utf8' });
    for (const value of ['--bad', '1023', '65536', '1e4', '6000', '06000']) {
      const refused = up(value);
      assert.equal(refused.status, 2);
      assert.match(refused.stderr, /starter_port_invalid\nFix: .*OPENLUP_STARTER_PORT.*1024 to 65535.*lifecycle up/u);
      assert.doesNotMatch(refused.stderr, /--port/u);
      const structured = up(value, '--json');
      assert.equal(structured.status, 2);
      const { code, path, fix } = JSON.parse(structured.stdout).findings[0];
      assert.equal(code, 'starter_port_invalid');
      assert.equal(path, '/arguments');
      assert.equal(refused.stderr, `${code}\nFix: ${fix}\n`);
      await assert.rejects(readFile(resolve(directory, 'calls')), { code: 'ENOENT' });
      await assert.rejects(readFile(resolve(directory, '.context/compose-project')), { code: 'ENOENT' });
    }
    const refusal = spawnSync(process.execPath, ['lifecycle.mjs', 'up', '--json'],
      { cwd: directory, env: { PATH: bin, HOME: home, PROBE_FAILURE: '1' }, encoding: 'utf8' });
    assert.equal(refusal.status, 2);
    assert.equal(JSON.parse(refusal.stdout).findings[0].code, 'starter_runtime_database_auth_failed');
    // Database startup can have changed the selected project before the fresh read fails.
    assert.equal(await readFile(resolve(directory, '.context/compose-project'), 'utf8'), 'healthcheck\n');
    for (const [value, publicOrigin] of [[undefined, undefined], ['', undefined], ['04320', undefined], ['6000', 'https://store.example.test:4443']]) {
      await writeFile(resolve(directory, 'owned/store.config.ts'), `export function selectConfiguration() { return ${JSON.stringify({ ...config, publicOrigin })}; }`);
      await writeFile(resolve(directory, 'calls'), '');
      const result = up(value);
      assert.equal(result.status, 0, result.stderr);
      const port = value ? Number(value) : 4319;
      assert.deepEqual((await readFile(resolve(directory, 'calls'), 'utf8')).trim().split('\n'), Array(6).fill(String(port)));
      assert.equal(await readFile(resolve(directory, '.context/compose-project'), 'utf8'), 'healthcheck\n');
      const { services: { application } } = JSON.parse(await readFile(resolve(directory, 'override.json'), 'utf8'));
      assert.deepEqual(application.command.slice(0, 4), ['node', '--experimental-strip-types', 'lifecycle.mjs', 'serve-demo']);
      assert.equal(application.command[application.command.indexOf('--port') + 1], String(port));
      assert.equal(Object.hasOwn(application, 'environment'), false);
      assert.deepEqual(application.healthcheck, applicationHealthcheck(publicOrigin, port));
      if (publicOrigin) assert.match(application.healthcheck.test[3], /port:6000,.*Host:"store\.example\.test:4443"/u);
    }
    const listener = createServer().listen(0, '127.0.0.1');
    try {
      await once(listener, 'listening');
      const address = listener.address();
      assert.ok(address && typeof address !== 'string');
      const port = String(address.port);
      const mapping = (host_ip: string | undefined, published: string) => JSON.stringify({ host_ip, published, target: address.port });
      const start = (ports: string, extra: NodeJS.ProcessEnv = {}) => spawnSync(process.execPath, ['lifecycle.mjs', 'up', '--json'],
        { cwd: directory, env: { PATH: bin, HOME: home, OPENLUP_STARTER_PORT: port, PORTS: ports, ...extra }, encoding: 'utf8' });
      const blocked = start(mapping('127.0.0.1', port));
      assert.equal(blocked.status, 2, blocked.stderr);
      assert.equal(JSON.parse(blocked.stdout).findings[0].code, 'starter_installation_failed');
      assert.match(JSON.parse(blocked.stdout).findings[0].observed, /already in use/u);
      assert.match(blocked.stderr, /address already in use/u);
      assert.doesNotMatch(blocked.stderr + blocked.stdout, /untrusted-port-output|build images/u);
      for (const address of ['0.0.0.0', undefined]) {
        const held = start(mapping(address, port));
        assert.equal(held.status, 2, held.stderr);
        assert.match(JSON.parse(held.stdout).findings[0].observed, /already in use/u);
      }
      // The application ignores the ports of an override, so they do not free a held port.
      assert.equal(start(mapping('127.0.0.1', port), { OVERRIDE: mapping('127.0.0.1', '8080') }).status, 2);
      // The project's own listener, another address and another port were accepted by 1.16.0.
      for (const [ports, extra] of [
        [mapping('127.0.0.1', port), { RUNNING: 'container' }],
        [mapping('192.0.2.1', port), {}], [mapping('127.0.0.1', '8080'), {}], ['', {}],
      ] as const) {
        const started = start(ports, extra);
        assert.equal(started.status, 0, ports + started.stderr);
        await assert.rejects(readdir(resolve(directory, '.context/.compose-operation')), { code: 'ENOENT' });
      }
      const unusedSeam = JSON.parse(start('', { FAIL_APP: '1', APP_CODE: 'starter_email_provider_unused' }).stdout).findings[0];
      assert.equal(unusedSeam.code, 'starter_email_provider_unused');
      assert.match(unusedSeam.fix, /providerBindings\.emailTransport.*owned\/email-transport\.ts.*no order or account email would reach the provider/u);
    } finally { listener.close(); }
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
if [ "$2" = config ]; then echo '{"name":"lock"}'; exit 0; fi
case " $* " in *" version "*) ;; *" down "*) echo down >> mutations;; *) echo "$*" >> mutations;; esac
`, { mode: 0o755 });
    const down = (contend = '', ...preload: string[]) => spawnSync(process.execPath, [...preload, 'lifecycle.mjs', 'down'],
      { cwd: directory, env: { PATH: directory, HOME: directory, NODE: process.execPath, CONTEND: contend }, encoding: 'utf8' });
    const mutations = () => readFile(resolve(directory, 'mutations'), 'utf8');
    const busy = () => assert.match(down().stderr, /starter_runtime_project_busy/u);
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
    await symlink(directory, lock);
    busy();
    await rm(lock);
    await mkdir(lock, { mode: 0o700 });
    const marker = resolve(lock, '2147483647-abcdef');
    await symlink(resolve(directory, 'mutations'), marker);
    busy();
    assert.equal(await readFile(marker, 'utf8'), 'down\n');
    await rm(marker);
    await writeFile(marker, '', { mode: 0o600 });
    await chmod(lock, 0o770);
    busy();
    await chmod(lock, 0o700);
    await writeFile(marker, 'x');
    busy();
    await writeFile(marker, '');
    const extra = resolve(lock, 'other');
    await writeFile(extra, '');
    busy();
    await rm(extra);
    assert.equal(down().status, 0);
    assert.equal(await mutations(), 'down\ndown\n');
    // Simulate interruption between removing the owner marker and its directory.
    await mkdir(lock, { mode: 0o700 });
    await chmod(lock, 0o770);
    busy();
    await chmod(lock, 0o700);
    const retry = down();
    assert.equal(retry.status, 0, retry.stderr);
    assert.equal(await mutations(), 'down\ndown\ndown\n');
    // Some mounted file systems report one fixed mode for every entry.
    await writeFile(resolve(directory, 'fixed-modes.mjs'), `import promises from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
const { lstat } = promises;
promises.lstat = async path => { const state = await lstat(path); state.mode = state.mode & ~0o777 | 0o755; return state; };
syncBuiltinESMExports();
`);
    const fixed = down('', '--import', './fixed-modes.mjs');
    assert.equal(fixed.status, 0, fixed.stderr);
    await assert.rejects(readdir(lock), { code: 'ENOENT' });
  } finally { await rm(directory, { recursive: true, force: true }); }
});
