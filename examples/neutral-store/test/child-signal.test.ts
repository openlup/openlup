import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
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

test('the guard fires inside the test timeout, names the wait and last output, and only after the tree is gone', { timeout: childTestTimeoutMs }, async t => {
  // Mocked time drives the guard; the child's start-up time never reaches the assertion.
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const testTimeoutMs = 8_000, graceMs = 1_000, guardMs = 6_000;
  const after: (() => unknown)[] = [];
  const children = childScope({ signal: new AbortController().signal, after: fn => { if (fn) after.push(fn as () => unknown); } }, testTimeoutMs);
  // The launcher ignores SIGTERM, so the guard needs its SIGKILL escalation.
  const hung = children.watch(...node(`process.on('SIGTERM', () => {}); ${grandchild} setInterval(() => {}, 1000);`));
  const pid = grandchildPid(await hung.line(/^grandchild \d+$/u));
  const ready = hung.line(banner);
  ready.catch(() => {});
  // Reach the guard; one turn lets it send SIGTERM and start its grace period, which the launcher outlasts.
  t.mock.timers.tick(guardMs);
  await new Promise(resolve => { setImmediate(resolve); });
  // Expiring that grace period sends SIGKILL; the helper then waits on the real group until it is empty.
  t.mock.timers.tick(graceMs);
  await assert.rejects(ready, error => {
    const message = String((error as Error).message);
    assert.match(message, new RegExp(`no stdout line matching .+ before the test's last-resort guard \\(pid \\d+, ${guardMs / 1000} s after spawn, exit not seen, pipes open\\); the process tree was stopped`, 'u'));
    assert.match(message, /Last stdout: grandchild \d+/u);
    return true;
  });
  assert.ok(guardMs < testTimeoutMs);
  assert.equal(hung.child.signalCode, 'SIGKILL');
  assert.ok(gone(pid), 'the guard rejected before the grandchild was gone');
  for (const fn of after) await fn();
});

test('cancelling the test kills every child tree, and the after hooks confirm it is gone', { timeout: childTestTimeoutMs }, async () => {
  // The same contract the runner drives: it aborts t.signal on cancellation, then runs the after hooks.
  const controller = new AbortController();
  const after: (() => unknown)[] = [];
  const children = childScope({ signal: controller.signal, after: fn => { if (fn) after.push(fn as () => unknown); } }, 60_000);
  const launcher = children.watch(...node(`${grandchild} setInterval(() => {}, 1000);`));
  const pid = grandchildPid(await launcher.line(/^grandchild \d+$/u));
  controller.abort();
  assert.equal((await launcher.exit()).signal, 'SIGKILL', 'the abort alone did not kill the launcher');
  for (const fn of after) await fn();
  assert.ok(gone(pid), 'a child outlived the cancelled test');
});
