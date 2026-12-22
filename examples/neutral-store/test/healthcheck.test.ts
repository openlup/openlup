import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, cp, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { basename, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { createServer } from 'node:net';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { env } from 'node:process';
import { applicationHealthcheck } from '../host/healthcheck.ts';
import { parseHostArguments } from '../shared/config.ts';
import { configurations } from '../owned/store.config.ts';
import { composeFixture } from './compose-fixture.ts';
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

function fixtureOutput(project: string, alternate = false, publish = false, name = project) {
  const model = JSON.stringify({ ...composeFixture(project, 'workspace', alternate, publish ? '4319' : undefined), name });
  const output = model.replaceAll('"workspace"', `"'"$OPENLUP_STARTER_WORKSPACE"'"`);
  return `printf '%s' '${publish ? output.replaceAll(/\b4319\b/gu, `'"$OPENLUP_STARTER_PORT"'`) : output}'`;
}

async function copyLifecycle(directory: string) {
  for (const path of ['compose.yaml', 'host', 'shared', 'owned', 'installation', 'lifecycle.mjs', 'lifecycle-refusals.mjs', 'browser-groups.mjs', 'client-unit.mjs'])
    await cp(resolve(root, path), resolve(directory, path), { recursive: true });
  await writeFile(resolve(directory, 'package.json'), '{"type":"module"}');
}

test('lifecycle serializes the same project across clones with different TMPDIRs', async () => {
  await mkdir(resolve(root, '.context'), { recursive: true });
  const directory = await mkdtemp(resolve(root, '.context/project-lock-'));
  const clone = resolve(directory, 'clone');
  const first = resolve(directory, 'first');
  try {
    await Promise.all([clone, first].map(copyLifecycle));
    const project = basename(directory).toLowerCase();
    // Run the contender while the first command holds the lock for inspection.
    await writeFile(resolve(directory, 'docker'), `#!/bin/sh
if [ "$1" = version ] || [ "$2" = version ]; then exit 0; fi
if [ "$1" = volume ]; then exit 0; fi
if [ "$2" = -f ]; then shift 2; fi
if [ "$2" = config ] || [ "$4" = config ]; then
  if [ "$COMPOSE_PROJECT_NAME" = "${project}-other" ]; then ${fixtureOutput(project, false, false, project + '-other')};
  else ${fixtureOutput(project)}; fi
  exit 0
fi
if [ "$1" = ps ]; then
  if [ -n "$CLONE" ]; then
    cd "$CLONE" || exit 1
    COMPOSE_PROJECT_NAME="$SECOND" TMPDIR="$CLONE" CLONE="" "$NODE" lifecycle.mjs up --json > result
    echo "$?" > status
  fi
  exit 0
fi
echo "$4" >> mutations
[ "$4" = down ]
`, { mode: 0o755 });
    const down = (cwd: string, contender = '', second = project) => spawnSync(process.execPath, ['lifecycle.mjs', 'down'],
      { cwd, env: { PATH: directory, HOME: directory, NODE: process.execPath, TMPDIR: cwd,
        COMPOSE_PROJECT_NAME: project, CLONE: contender, SECOND: second }, encoding: 'utf8' });
    for (const second of [project, project + '-other']) {
      const holder = down(first, clone, second);
      assert.equal(holder.status, 0, holder.stderr);
      assert.equal(await readFile(resolve(clone, 'status'), 'utf8'), '2\n');
      await assert.rejects(readFile(resolve(clone, 'mutations')), { code: 'ENOENT' });
      assert.equal(JSON.parse(await readFile(resolve(clone, 'result'), 'utf8')).findings[0].code, 'starter_runtime_project_busy');
      await assert.rejects(readFile(resolve(clone, '.context/compose-project')), { code: 'ENOENT' });
    }
    assert.equal(await readFile(resolve(first, 'mutations'), 'utf8'), 'down\ndown\n');
    assert.equal(down(clone).status, 0);
    const lock = resolve(clone, '.context/.compose-operation');
    await symlink(first, lock);
    assert.match(down(clone).stderr, /starter_runtime_project_busy/u);
    await rm(lock);
    await mkdir(lock, { mode: 0o700 });
    const marker = resolve(lock, '2147483647-abcdef');
    await symlink(resolve(first, 'mutations'), marker);
    assert.match(down(clone).stderr, /starter_runtime_project_busy/u);
    assert.equal(await readFile(marker, 'utf8'), 'down\ndown\n');
    await rm(marker);
    await writeFile(marker, '', { mode: 0o600 });
    await chmod(lock, 0o770);
    assert.match(down(clone).stderr, /starter_runtime_project_busy/u);
    await chmod(lock, 0o700);
    const extra = resolve(lock, 'other');
    await writeFile(extra, '');
    assert.match(down(clone).stderr, /starter_runtime_project_busy/u);
    await rm(extra);
    assert.equal(await readFile(marker, 'utf8'), '');
    assert.equal(down(clone).status, 0);
    assert.equal(await readFile(resolve(clone, 'mutations'), 'utf8'), 'down\ndown\n');
    // Simulate interruption between removing the owner marker and its directory.
    await mkdir(lock, { mode: 0o700 });
    await chmod(lock, 0o770);
    assert.match(down(clone).stderr, /starter_runtime_project_busy/u);
    await chmod(lock, 0o700);
    const retry = down(clone);
    assert.equal(retry.status, 0, retry.stderr);
    assert.equal(await readFile(resolve(clone, 'mutations'), 'utf8'), 'down\ndown\ndown\n');
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('lifecycle passes the resolved port to Compose and configures the probe authority separately', async () => {
  assert.equal(applicationHealthcheck(), undefined);
  // Exercise lifecycle's real override construction, without invoking Docker.
  await mkdir(resolve(root, '.context'), { recursive: true });
  const directory = await mkdtemp(resolve(root, '.context/healthcheck-default-'));
  const home = await mkdtemp(resolve(await realpath(tmpdir()), 'healthcheck-home-'));
  try {
    await copyLifecycle(directory);
    const project = basename(directory).toLowerCase();
    const config = structuredClone(Object.values(configurations)[0]!);
    const bin = resolve(directory, 'bin');
    await mkdir(bin);
    await writeFile(resolve(bin, 'docker'), `#!/bin/sh
if [ "$1" = version ] || [ "$2" = version ]; then exit 0; fi
if [ "$1" = ps ]; then
  [ "$2" = -aq ] && [ "$4" = label=com.docker.compose.project=${project} ] || exit 5
  case "$MAPPING" in
    failure) exit 1 ;;
    own|other|stopped|database|legacy) echo 123456789abc ;;
    mixed) echo 123456789abc; echo 987654321abc ;;
  esac
  exit 0
fi
if [ "$1" = inspect ]; then
  case "$3" in *com.docker.compose.project.working_dir*) ;; *) exit 1 ;; esac
  case "$MAPPING" in
    legacy) printf '"%s"|${project}_database\\n' "$PWD" ;;
    own) printf '"%s"\\n' "$PWD" ;;
    mixed) printf '"%s"\\n' "$PWD" /another/store ;;
    *) echo /another/store ;;
  esac
  exit 0
fi
if [ "$1 $2" = "volume ls" ]; then
  printf '%s\\n' "$5" >> filters
  case "$MAPPING" in
    orphan|legacy|wrong-volume|retained|inspection|replaced) echo ${project}_database ;;
    hidden) case "$5" in label=*) echo original_database ;; esac ;;
  esac
  exit 0
fi
if [ "$1 $2" = "volume inspect" ]; then
  owner=$OPENLUP_STARTER_WORKSPACE
  created=created
  case "$MAPPING" in
    replaced) owner=""; created=later ;;
    inspection) exit 1 ;;
    orphan|legacy) owner="" ;;
    wrong-volume) owner=foreign ;;
  esac
  echo "${project}_database|${project}|database|$owner|$created"
  exit 0
fi
printf '%s\\n' "$*" >> commands
printf '%s\\n' "$OPENLUP_STARTER_PORT" >> calls
while [ "$2" = -f ] && [ "$3" != - ]; do shift 2; done
if [ "$2" = config ] || [ "$4" = config ]; then
  OPENLUP_STARTER_PORT=${'$'}{OPENLUP_STARTER_PORT:-4319}
  case "$MAPPING" in
    override) ${fixtureOutput(project, true)} ;;
    duplicate) ${fixtureOutput(project).replace(project + '_catalogue-builds', project + '_database')} ;;
    unbound) ${fixtureOutput(project).replace('com.openlup.starter.workspace', 'different')} ;;
    anonymous) ${fixtureOutput(project).replace('volume"', 'bind"')} ;;
    retarget)
      if [ "$OPENLUP_STARTER_PREFLIGHT_HANDOFF" = /dev/null ]; then ${fixtureOutput(project)};
      else ${fixtureOutput(project, true)}; fi ;;
    "") ${fixtureOutput(project)} ;;
    *) ${fixtureOutput(project, false, true)} ;;
  esac
  exit 0
fi
if [ "$4" = port ]; then
  printf '127.0.0.1:%s' "$6"
  [ "$MAPPING" != unknown ] && exit 0
  echo 'untrusted-port-output' >&2
  exit 1
fi
if [ "$4" = "-f" ]; then
  /bin/cat > override.json
  if [ "$FAIL_APP" = 1 ]; then exit 1; fi
fi
if [ "$4" = logs ]; then echo "application | ${'$'}{APP_CODE:-starter_runtime_database_auth_failed}"; fi
if [ "$4" = run ]; then printf '{"formatVersion":1,"state":"satisfied","exitCode":0,"configuration":"%s","packs":[],"findings":[]}\\n' "${config.id}"; fi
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
    assert.equal(await readFile(resolve(directory, '.context/compose-project'), 'utf8'), project + '\n');
    for (const [value, publicOrigin] of [[undefined, undefined], ['', undefined], ['04320', undefined], ['6000', 'https://store.example.test:4443']]) {
      await writeFile(resolve(directory, 'owned/store.config.ts'), `export function selectConfiguration() { return ${JSON.stringify({ ...config, publicOrigin })}; }`);
      await writeFile(resolve(directory, 'calls'), '');
      const result = up(value);
      assert.equal(result.status, 0, result.stderr);
      const port = value ? Number(value) : 4319;
      assert.deepEqual((await readFile(resolve(directory, 'calls'), 'utf8')).trim().split('\n'), Array(7).fill(String(port)));
      assert.equal(await readFile(resolve(directory, '.context/compose-project'), 'utf8'), project + '\n');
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
      const restart = (mapping: string) => spawnSync(process.execPath, ['lifecycle.mjs', 'up', '--json'],
        { cwd: directory, env: { PATH: bin, HOME: home, OPENLUP_STARTER_PORT: String(address.port), MAPPING: mapping }, encoding: 'utf8' });
      await writeFile(resolve(directory, 'calls'), '');
      const override = resolve(directory, 'compose.override.yaml');
      await writeFile(override, 'services: {}');
      const run = (command: string, extra: NodeJS.ProcessEnv = {}) => spawnSync(process.execPath,
        ['lifecycle.mjs', command, ...(command === 'up' ? ['--json'] : [])], { cwd: directory, encoding: 'utf8',
          env: { PATH: bin, HOME: home, OPENLUP_STARTER_PORT: String(address.port), MAPPING: 'override', ...extra } });
      for (const selector of [undefined, 'compose.yaml:custom.yml:compose.override.yaml']) {
        await writeFile(resolve(directory, 'custom.yml'), 'services: {}');
        const unusedSeam = JSON.parse(run('up', { COMPOSE_FILE: selector, FAIL_APP: '1', APP_CODE: 'starter_email_provider_unused' }).stdout).findings[0];
        assert.equal(unusedSeam.code, 'starter_email_provider_unused');
        assert.match(unusedSeam.fix, /providerBindings\.emailTransport.*owned\/email-transport\.ts.*no order or account email would reach the provider/u);
        await writeFile(resolve(directory, 'commands'), '');
        await writeFile(resolve(directory, 'filters'), '');
        const failed = run('up', { COMPOSE_FILE: selector, FAIL_APP: '1' });
        assert.equal(failed.status, 2, failed.stderr);
        assert.equal(JSON.parse(failed.stdout).findings[0].code, 'starter_runtime_database_auth_failed');
        for (const command of ['up', 'down']) {
          const result = run(command, { COMPOSE_FILE: selector });
          assert.equal(result.status, 0, result.stderr);
        }
        const commands = (await readFile(resolve(directory, 'commands'), 'utf8')).trim().split('\n');
        const prefix = 'compose -f compose.yaml ' + (selector ? '-f custom.yml ' : '') + '-f compose.override.yaml ';
        const pinned = prefix + '--project-name ' + project + ' ';
        for (const line of commands) assert.ok(line.startsWith(pinned) || line.startsWith(prefix + 'config '), line);
        for (const step of ['build', 'up --wait database', 'run --rm', '-f - up --wait application',
          'logs --no-color', 'exec -T application', 'down']) {
          assert.ok(commands.some(line => line.startsWith(pinned + step)), step);
        }
        assert.equal(commands.some(line => line.includes(' port ')), false);
        const filters = await readFile(resolve(directory, 'filters'), 'utf8');
        for (const volume of ['alternative_database', 'alternative_socket', 'alternative_publication']) assert.ok(filters.includes(project + '_' + volume));
      }
      const ambiguous = resolve(directory, 'compose.override.yml');
      await writeFile(ambiguous, 'services: {}');
      const refuseSelection = async (extra: NodeJS.ProcessEnv = {}) => {
        await writeFile(resolve(directory, 'commands'), '');
        for (const command of ['up', 'down']) {
          const result = run(command, extra);
          assert.equal(result.status, 2, result.stderr);
          assert.match(result.stderr + result.stdout, /COMPOSE_FILE/u);
        }
        assert.equal(await readFile(resolve(directory, 'commands'), 'utf8'), '');
        await assert.rejects(readFile(resolve(directory, '.context/compose-project')), { code: 'ENOENT' });
      };
      await refuseSelection();
      await rm(ambiguous);
      await refuseSelection({ COMPOSE_ENV_FILES: 'other.env' });
      await rm(override);
      for (const selection of ['custom.yml', 'compose.yaml:-', 'compose.yaml:', 'compose.yaml:compose.yaml'])
        await refuseSelection({ COMPOSE_FILE: selection });
      await writeFile(resolve(directory, '.env'), 'COMPOSE_FILE=compose.yaml:custom.yml\n');
      await refuseSelection();
      await rm(resolve(directory, '.env'));
      await writeFile(resolve(directory, '.context/compose-project'), project + '\n');
      await writeFile(resolve(directory, 'calls'), '');
      const blocked = restart('unknown');
      assert.equal(blocked.status, 2, blocked.stderr);
      assert.equal(JSON.parse(blocked.stdout).findings[0].code, 'starter_installation_failed');
      assert.match(JSON.parse(blocked.stdout).findings[0].observed, /already in use/u);
      assert.match(blocked.stderr, /address already in use/u);
      assert.doesNotMatch(blocked.stderr + blocked.stdout, /untrusted-port-output|build images/u);
      assert.deepEqual((await readFile(resolve(directory, 'calls'), 'utf8')).trim().split('\n'), Array(2).fill(String(address.port)));
      const record = resolve(directory, '.context/compose-project');
      const refuseClone = (mapping: string) => {
        const result = restart(mapping);
        assert.equal(result.status, 2, result.stderr);
        assert.match(JSON.parse(result.stdout).findings[0].fix, /COMPOSE_PROJECT_NAME/u);
        assert.doesNotMatch(result.stderr, /build images/u);
      };
      refuseClone('other');
      await rm(record);
      refuseClone('other');
      refuseClone('own');
      await assert.rejects(readFile(record), { code: 'ENOENT' });
      await writeFile(record, project + '\n');
      const own = restart('own');
      assert.equal(own.status, 0, own.stderr);
      assert.equal(JSON.parse(own.stdout).state, 'satisfied');
      await new Promise<void>((done, fail) => listener.close(error => error ? fail(error) : done()));
      await rm(record);
      refuseClone('other');
      // Even an attached local database started outside the lifecycle has no record.
      refuseClone('legacy');
      for (const mapping of ['database', 'stopped', 'mixed', 'orphan', 'wrong-volume', 'failure', 'hidden', 'inspection', 'retarget', 'duplicate', 'anonymous', 'unbound']) refuseClone(mapping);
      const down = (mapping: string) => spawnSync(process.execPath, ['lifecycle.mjs', 'down'],
        { cwd: directory, env: { PATH: bin, HOME: home, MAPPING: mapping }, encoding: 'utf8' });
      const foreign = down('database');
      assert.equal(foreign.status, 2);
      assert.match(foreign.stderr, /COMPOSE_PROJECT_NAME/u);
      await assert.rejects(readFile(record), { code: 'ENOENT' });
      const fresh = restart('fresh');
      assert.equal(fresh.status, 0, fresh.stderr);
      assert.equal(down('mixed').status, 2);
      assert.equal(await readFile(record, 'utf8'), project + '\n');
      refuseClone('mixed');
      refuseClone('orphan');
      assert.equal(restart('legacy').status, 0);
      assert.equal(down('legacy').status, 0);
      refuseClone('replaced');
      assert.equal(restart('orphan').status, 0);
      assert.equal(down('own').status, 0);
      assert.equal(restart('retained').status, 0);
      assert.equal(await readFile(record, 'utf8'), project + '\n');
    } finally { if (listener.listening) listener.close(); }
  } finally { await Promise.all([directory, home].map(path => rm(path, { recursive: true, force: true }))); }
});
