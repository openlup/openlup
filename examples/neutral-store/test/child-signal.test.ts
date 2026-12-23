import { test, type TestContext } from 'node:test';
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
  return /^(?:$|Z)|E/u.test(spawnSync('/bin/ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).stdout.trim());
}
const grandchildPid = (stdout: string) => Number(/^grandchild (\d+)$/mu.exec(stdout)?.[1]);
const turn = () => new Promise(resolve => { setImmediate(resolve); });

// A scope context the witness can abort and clean up itself, still chained to the real test: a runner
// timeout or failure aborts it, which kills every group, and the runner then runs the same stop hooks.
function chained(t: TestContext) {
  const controller = new AbortController();
  const hooks: (() => unknown)[] = [];
  const context: Pick<TestContext, 'signal' | 'after'> = {
    signal: AbortSignal.any([t.signal, controller.signal]),
    after: fn => {
      if (!fn) return;
      const hook = fn as () => unknown;
      hooks.push(hook);
      // The runner can reach its after hooks with this test's mocked timers still on; the stop needs real ones.
      t.after(() => { t.mock.timers.reset(); return hook(); });
    },
  };
  return { controller, context, runAfter: async () => { for (const hook of hooks) await hook(); } };
}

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
  // The descendant inherits stdout. The launcher exits once it is ready to print, and it prints only after the exit is
  // seen: a line that arrives together with the exit looks the same as one the launcher wrote just before it.
  const launcher = children.watch(...node(`require('node:child_process').spawn(process.execPath, ['-e',
    "process.on('SIGUSR2', () => process.stdout.write('Neutral store local candidate: http://127.0.0.1:4321\\\\n', () => process.exit())); setInterval(() => {}, 1000); process.send('ready')"],
    { stdio: ['ignore', 'inherit', 'inherit', 'ipc'] }).once('message', () => process.exit(7));`));
  launcher.child.once('exit', () => { process.kill(-launcher.child.pid!, 'SIGUSR2'); });
  await assert.rejects(launcher.line(banner), /exited with 7 before a stdout line matching/u);
  const result = await launcher.exit();
  assert.match(result.stdout, /^Neutral store local candidate: /mu);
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
  // The grace period childScope derives from the test timeout.
  const graceMs = Math.min(5_000, childTestTimeoutMs / 8);
  const created = Date.now();
  const children = childScope(chained(t).context);
  // The launcher ignores SIGTERM, so the guard needs its SIGKILL escalation.
  const hung = children.watch(...node(`process.on('SIGTERM', () => {}); ${grandchild} setInterval(() => {}, 1000);`));
  // Real timers until the pid is in, so a launcher that hangs before it is named by the scope's own guard.
  const pid = grandchildPid(await hung.line(/^grandchild \d+$/u));
  // From here mocked time drives the guard; the child's start-up time never reaches the assertion.
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const ready = hung.line(banner);
  let settled = false; ready.then(() => { settled = true; }, () => { settled = true; });
  // Pass the guard deadline; one turn lets the guard send SIGTERM and start its grace period, which the launcher outlasts.
  t.mock.timers.tick(created + childTestTimeoutMs - 2 * graceMs + 1_000 - Date.now());
  await turn();
  assert.equal(settled, false, 'the guard rejected before its SIGKILL escalation');
  // Expiring that grace period sends SIGKILL.
  t.mock.timers.tick(graceMs);
  const exited = () => hung.child.exitCode !== null || hung.child.signalCode !== null;
  while (!exited() || !gone(pid)) { assert.equal(settled, false, 'the guard rejected before the tree was gone'); await turn(); }
  // Expire the wait after SIGKILL too: without an init process an unreaped zombie keeps the group visible.
  t.mock.timers.tick(graceMs);
  await assert.rejects(ready, error => {
    const message = String((error as Error).message);
    const state = /no stdout line matching .+ before the test's last-resort guard \(pid \d+, (\d+) s after spawn, exit not seen, pipes open\); the process tree was stopped/u.exec(message);
    assert.ok(state, message);
    assert.ok(Number(state[1]) < childTestTimeoutMs / 1000, `the guard reported ${state[1]} s, not inside the test timeout`);
    assert.match(message, /Last stdout: grandchild \d+/u);
    return true;
  });
  assert.equal(hung.child.signalCode, 'SIGKILL');
  assert.ok(gone(pid), 'the guard rejected before the grandchild was gone');
});

test('cancelling the test kills every child tree, and the after hooks confirm it is gone', { timeout: childTestTimeoutMs }, async t => {
  // The same contract the runner drives: it aborts t.signal on cancellation, then runs the after hooks.
  const { controller, context, runAfter } = chained(t);
  const children = childScope(context);
  const launcher = children.watch(...node(`${grandchild} setInterval(() => {}, 1000);`));
  const pid = grandchildPid(await launcher.line(/^grandchild \d+$/u));
  controller.abort();
  assert.equal((await launcher.exit()).signal, 'SIGKILL', 'the abort alone did not kill the launcher');
  await runAfter();
  assert.ok(gone(pid), 'a child outlived the cancelled test');
});
