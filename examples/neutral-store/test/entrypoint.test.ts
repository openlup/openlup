import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { env as processEnv } from 'node:process';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { resolveEntrypointInvocation, runEntrypoint } from '../host/entrypoint.ts';
import { starterDiagnosticCode } from '../shared/refusals.ts';

const fullBaseUrl = pathToFileURL('/application/host/entrypoint.ts').href;
const skeletonBaseUrl = pathToFileURL('/application/_managed/host/entrypoint.ts').href;

test('default and explicit all role launches host/server.ts with --listen 0.0.0.0 and --worker without hardcoding --port', () => {
  for (const env of [{}, { OPENLUP_ROLE: '' }, { OPENLUP_ROLE: '   ' }, { OPENLUP_ROLE: 'all' }]) {
    const result = resolveEntrypointInvocation(env, [], fullBaseUrl);
    assert.equal(result.role, 'all');
    assert.equal(result.target, fileURLToPath(new URL('./server.ts', fullBaseUrl)));
    assert.deepEqual(result.args, ['--experimental-strip-types', result.target, '--listen', '0.0.0.0', '--worker']);
    assert.equal(result.port, undefined);
    assert.equal(result.args.includes('--port'), false);
  }
});

test('web role launches host/server.ts on 0.0.0.0 without --worker and honors PORT env or CLI --port precedence', () => {
  const withEnvPort = resolveEntrypointInvocation({ OPENLUP_ROLE: 'web', PORT: '8080' }, [], fullBaseUrl);
  assert.equal(withEnvPort.role, 'web');
  assert.equal(withEnvPort.port, 8080);
  assert.deepEqual(withEnvPort.args, ['--experimental-strip-types', withEnvPort.target, '--listen', '0.0.0.0']);
  assert.equal(withEnvPort.args.includes('--worker'), false);

  const lowPort = resolveEntrypointInvocation({ OPENLUP_ROLE: 'web', PORT: '80' }, [], fullBaseUrl);
  assert.equal(lowPort.port, 80);

  const withCliPort = resolveEntrypointInvocation(
    { OPENLUP_ROLE: 'web', PORT: 'not-a-port' },
    ['--port', '4400', '--listen', '127.0.0.1'],
    fullBaseUrl,
  );
  assert.equal(withCliPort.port, undefined);
  assert.deepEqual(withCliPort.args, ['--experimental-strip-types', withCliPort.target, '--port', '4400', '--listen', '127.0.0.1']);
});

test('worker role launches host/worker.ts --standalone and forwards renewal interval env when flag is absent', () => {
  const base = resolveEntrypointInvocation({ OPENLUP_ROLE: 'worker' }, [], fullBaseUrl);
  assert.equal(base.role, 'worker');
  assert.equal(base.target, fileURLToPath(new URL('./worker.ts', fullBaseUrl)));
  assert.deepEqual(base.args, ['--experimental-strip-types', base.target, '--standalone']);

  const withEnv = resolveEntrypointInvocation(
    { OPENLUP_ROLE: 'worker', OPENLUP_RENEWAL_EVERY_SECONDS: '120' },
    ['--configuration', 'supplements'],
    fullBaseUrl,
  );
  assert.deepEqual(withEnv.args, [
    '--experimental-strip-types', withEnv.target, '--standalone', '--renewal-every-seconds', '120', '--configuration', 'supplements',
  ]);

  const cliWins = resolveEntrypointInvocation(
    { OPENLUP_ROLE: 'worker', OPENLUP_RENEWAL_EVERY_SECONDS: '120' },
    ['--standalone', '--renewal-every-seconds', '60'],
    fullBaseUrl,
  );
  assert.deepEqual(cliWins.args, ['--experimental-strip-types', cliWins.target, '--standalone', '--renewal-every-seconds', '60']);
});

test('install role launches ../lifecycle.mjs install --json and preserves forwarded CLI flags', () => {
  const standard = resolveEntrypointInvocation({ OPENLUP_ROLE: 'install' }, [], fullBaseUrl);
  assert.equal(standard.role, 'install');
  assert.equal(standard.target, fileURLToPath(new URL('../lifecycle.mjs', fullBaseUrl)));
  assert.deepEqual(standard.args, ['--experimental-strip-types', standard.target, 'install', '--json']);

  const withArgs = resolveEntrypointInvocation({ OPENLUP_ROLE: 'install' }, ['--configuration', 'supplements', '--json'], fullBaseUrl);
  assert.deepEqual(withArgs.args, ['--experimental-strip-types', withArgs.target, 'install', '--configuration', 'supplements', '--json']);
});

test('thin skeleton _managed/host/entrypoint.ts resolves sibling _managed targets identically', () => {
  const dirUrl = pathToFileURL('/application/_managed/host').href;
  for (const base of [skeletonBaseUrl, dirUrl]) {
    assert.equal(resolveEntrypointInvocation({ OPENLUP_ROLE: 'web' }, [], base).target, fileURLToPath(new URL('./server.ts', skeletonBaseUrl)));
    assert.equal(resolveEntrypointInvocation({ OPENLUP_ROLE: 'worker' }, [], base).target, fileURLToPath(new URL('./worker.ts', skeletonBaseUrl)));
    assert.equal(resolveEntrypointInvocation({ OPENLUP_ROLE: 'install' }, [], base).target, fileURLToPath(new URL('../lifecycle.mjs', skeletonBaseUrl)));
  }
});

test('invalid role, web --worker conflict, and invalid PORT fail closed with secret-free codes', () => {
  for (const role of ['admin', 'scheduler', 'ALL', 'web,worker']) {
    assert.throws(
      () => resolveEntrypointInvocation({ OPENLUP_ROLE: role }, [], fullBaseUrl),
      error => starterDiagnosticCode(error) === 'starter_entrypoint_role_invalid',
    );
  }
  assert.throws(
    () => resolveEntrypointInvocation({ OPENLUP_ROLE: 'web' }, ['--worker'], fullBaseUrl),
    error => starterDiagnosticCode(error) === 'starter_entrypoint_role_invalid',
  );
  for (const port of ['0', '-1', '65536', '04319', 'abc', '4319.5', ' 8080 ', '   ', '\t8080']) {
    assert.throws(
      () => resolveEntrypointInvocation({ OPENLUP_ROLE: 'all', PORT: port }, [], fullBaseUrl),
      error => starterDiagnosticCode(error) === 'starter_port_invalid',
    );
  }
  assert.equal(resolveEntrypointInvocation({ OPENLUP_ROLE: 'web', PORT: '' }, [], fullBaseUrl).port, undefined);
});

test('CLI execution emits secret-free JSON diagnostics on refusal and forwards SIGTERM cleanly to child', async t => {
  const entrypointFile = fileURLToPath(new URL('../host/entrypoint.ts', import.meta.url));
  const refused = spawnSync(process.execPath, ['--experimental-strip-types', entrypointFile], {
    env: { ...processEnv, OPENLUP_ROLE: 'invalid-role', DATABASE_URL: 'postgresql://user:supersecret@db.invalid/app' },
    encoding: 'utf8',
  });
  assert.equal(refused.status, 1);
  assert.doesNotMatch(refused.stderr, /supersecret|invalid-role/u);
  const parsed = JSON.parse(refused.stderr.trim()) as { state: string; code: string; fix: string };
  assert.equal(parsed.state, 'failed');
  assert.equal(parsed.code, 'starter_entrypoint_role_invalid');
  assert.ok(parsed.fix.length > 0);

  const scratch = await mkdtemp(join(tmpdir(), 'openlup-entrypoint-signal-'));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  await writeFile(join(scratch, 'worker.ts'), [
    "process.on('SIGTERM', () => { process.stdout.write('child-caught-sigterm\\n'); process.exit(0); });",
    "process.stdout.write('child-ready\\n');",
    'setInterval(() => {}, 1000);',
  ].join('\n'));
  const child = spawn(
    process.execPath,
    [
      '--experimental-strip-types',
      '-e',
      `import { env } from 'node:process';
       import { runEntrypoint } from ${JSON.stringify(pathToFileURL(entrypointFile).href)};
       process.exitCode = await runEntrypoint({ ...env, OPENLUP_ROLE: 'worker' }, [], ${JSON.stringify(pathToFileURL(join(scratch, 'entrypoint.ts')).href)});`,
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );
  let stdout = '';
  child.stdout.setEncoding('utf8');
  await new Promise<void>((resolveReady, rejectReady) => {
    child.once('error', rejectReady);
    child.stdout.on('data', chunk => {
      stdout += chunk;
      if (stdout.includes('child-ready')) resolveReady();
    });
  });
  child.kill('SIGTERM');
  const [exitCode] = await new Promise<[number | null, NodeJS.Signals | null]>(done => child.once('exit', (...res) => done(res)));
  assert.equal(exitCode, 0);
  assert.match(stdout, /child-caught-sigterm/u);

  // Non-zero exit code propagation from child
  await writeFile(join(scratch, 'server.ts'), 'process.exit(42);\n');
  const propagated = await runEntrypoint({ OPENLUP_ROLE: 'web' }, [], pathToFileURL(join(scratch, 'entrypoint.ts')).href);
  assert.equal(propagated, 42);
});
