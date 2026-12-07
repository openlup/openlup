import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { env as processEnvironment } from 'node:process';
import { pathToFileURL } from 'node:url';
import { childScope, childTestTimeoutMs } from './child-signal.ts';

const banner = /^Neutral store local candidate: (http:\/\/127\.0\.0\.1:\d+)$/u;
const node = (source: string) => [process.execPath, ['-e', source]] as const;
// A descendant in the same process group that prints its pid, then keeps running until stopped.
const grandchild = `const g = require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
process.stdout.write('grandchild ' + g.pid + '\\n');`;

function gone(pid: number) {
  try { process.kill(pid, 0); } catch { return true; }
  // A process that is exiting, or a zombie its new parent has not reaped yet, can no longer run or print.
  if (process.platform === 'linux') {
    try { return /^[ZX]/u.test(readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1] ?? ''); } catch { return true; }
  }
  return /^(?:$|[ZE])/u.test(spawnSync('/bin/ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).stdout.trim());
}
const grandchildPid = (stdout: string) => Number(/^grandchild (\d+)$/mu.exec(stdout)?.[1]);

test('readiness comes only from stdout', { timeout: childTestTimeoutMs }, async t => {
  const children = childScope(t);
  const refused = children.watch(...node(`process.stderr.write('Cannot start at http://127.0.0.1:4321\\nNeutral store local candidate: http://127.0.0.1:4321\\n'); process.exit(7);`));
  await assert.rejects(refused.line(banner), /exited with 7 before a stdout line matching/u);
});

test('a readiness line written just before the exit still counts', { timeout: childTestTimeoutMs }, async t => {
  const children = childScope(t);
  const ready = children.watch(...node(`process.stdout.write('Neutral store local candidate: http://127.0.0.1:4321\\n'); process.exit(0);`));
  assert.equal(banner.exec(await ready.line(banner))?.[1], 'http://127.0.0.1:4321');
  assert.equal((await ready.exit()).status, 0);
});

test('the watched process exit decides an early exit even when a descendant prints afterwards', { timeout: childTestTimeoutMs }, async t => {
  const children = childScope(t);
  // The descendant inherits stdout and prints the banner only once the launcher has exited and closed its stdin.
  const launcher = children.watch(...node(`require('node:child_process').spawn(process.execPath, ['-e',
    "process.stdin.resume(); process.stdin.on('end', () => process.stdout.write('Neutral store local candidate: http://127.0.0.1:4321\\\\n'))"],
    { stdio: ['pipe', 'inherit', 'inherit'] }).unref(); process.exit(7);`));
  await assert.rejects(launcher.line(banner), /exited with 7 before a stdout line matching/u);
  const result = await launcher.exit();
  assert.equal(result.status, 7);
});

test('stop ends the whole process tree', { timeout: childTestTimeoutMs }, async t => {
  const children = childScope(t);
  const launcher = children.watch(...node(`${grandchild} setInterval(() => {}, 1000);`));
  await launcher.line(/^grandchild \d+$/u);
  const result = await launcher.stop();
  assert.equal(result.signal, 'SIGTERM');
  assert.ok(gone(grandchildPid(result.stdout)), 'the grandchild outlived stop()');
});

test('the guard fires inside the test timeout, names the wait and last output, and only after the tree is gone', { timeout: childTestTimeoutMs }, async () => {
  const controller = new AbortController();
  const after: (() => unknown)[] = [];
  const children = childScope({ signal: controller.signal, after: fn => { if (fn) after.push(fn as () => unknown); } }, 2_000);
  const started = Date.now();
  // The launcher ignores SIGTERM, so the guard needs its SIGKILL escalation.
  const hung = children.watch(...node(`process.on('SIGTERM', () => {}); ${grandchild} setInterval(() => {}, 1000);`));
  let stdout = '';
  await assert.rejects(hung.line(banner), error => {
    stdout = String((error as Error).message);
    assert.match(stdout, /no stdout line matching .+ before the test's last-resort guard \(pid \d+, \d+ s after spawn, exit not seen, pipes open\); the process tree was stopped/u);
    assert.match(stdout, /Last stdout: grandchild \d+/u);
    return true;
  });
  assert.ok(Date.now() - started < 2_000, 'the guard fired after the test timeout');
  assert.ok(gone(grandchildPid(stdout)), 'the guard rejected before the grandchild was gone');
  for (const fn of after) await fn();
});

test('a runner timeout stops every child the test started', { timeout: childTestTimeoutMs }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'child-signal-'));
  try {
    const record = join(directory, 'pid');
    const fixture = join(directory, 'cancelled.test.ts');
    // The runner's 1 s timeout cancels the test long before this scope's own guard would fire.
    await writeFile(fixture, `import { test } from 'node:test';
import { writeFile } from 'node:fs/promises';
import { childScope } from ${JSON.stringify(pathToFileURL(join(import.meta.dirname, 'child-signal.ts')).href)};
test('cancelled', { timeout: 1_000 }, async t => {
  const children = childScope(t, 60_000);
  const launcher = children.watch(process.execPath, ['-e', ${JSON.stringify(`${grandchild} setInterval(() => {}, 1000);`)}]);
  await writeFile(${JSON.stringify(record)}, /grandchild (\\d+)/u.exec(await launcher.line(/^grandchild \\d+$/u))![1]!);
  await launcher.line(/^never$/u);
});
`);
    const environment = { ...processEnvironment };
    delete environment.NODE_TEST_CONTEXT;
    const run = spawnSync(process.execPath, ['--experimental-strip-types', '--test', fixture], { encoding: 'utf8', env: environment });
    assert.notEqual(run.status, 0, run.stdout);
    assert.match(run.stdout, /test timed out after 1000ms/u);
    assert.ok(gone(Number(await readFile(record, 'utf8'))), 'a child outlived the cancelled test');
  } finally { await rm(directory, { recursive: true, force: true }); }
});
