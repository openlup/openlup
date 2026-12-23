import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { basename } from 'node:path';
import type { TestContext } from 'node:test';

/** What a child printed by the time its pipes closed, with the status its own exit reported. */
export type ChildResult = { status: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string };

export type WatchedChild = {
  child: ChildProcess;
  /** Resolve with the first complete stdout line matching `pattern`; reject once the child exits without one. */
  line(pattern: RegExp): Promise<string>;
  /** Resolve once the child exits and its pipes close. */
  exit(): Promise<ChildResult>;
  /** Stop the child's whole process group, then resolve with its result. */
  stop(): Promise<ChildResult>;
};

export type ChildScope = {
  watch(command: string, args: readonly string[], options?: SpawnOptions): WatchedChild;
  run(command: string, args: readonly string[], options?: SpawnOptions): Promise<ChildResult>;
};

/** The runner timeout for a test that waits on children; pass the same number to `childScope`. */
export const childTestTimeoutMs = 180_000;

const tail = (text: string) => text.length > 2000 ? '…' + text.slice(-2000) : text;
const complete = (text: string) => text.split('\n').slice(0, -1);
const pause = (ms: number) => new Promise<void>(resolve => { setTimeout(resolve, ms).unref(); });
const nextTurn = () => new Promise<void>(resolve => { setImmediate(resolve); });

/**
 * Children for one test. A test passes or fails on a child's own exit or output line. The guard only
 * names a hang: it fires before the runner's `testTimeoutMs`, stops the process tree, then reports
 * the awaited condition and the last output. Cancellation and test end also stop every tree.
 */
export function childScope(t: Pick<TestContext, 'signal' | 'after'>, testTimeoutMs = childTestTimeoutMs): ChildScope {
  // Leave the tree time to stop and the rejection time to reach the runner before its own timeout.
  const graceMs = Math.min(5_000, testTimeoutMs / 8);
  const deadline = Date.now() + testTimeoutMs - 2 * graceMs;
  const children = new Set<WatchedChild>();
  const cancel = () => { for (const watched of children) signalGroup(watched.child, 'SIGKILL'); };
  if (t.signal.aborted) cancel(); else t.signal.addEventListener('abort', cancel, { once: true });
  t.after(async () => { await Promise.all([...children].map(watched => watched.stop())); });
  const watch = (command: string, args: readonly string[], options: SpawnOptions = {}) => {
    const watched = watchChild(command, args, options, deadline, graceMs);
    children.add(watched);
    if (t.signal.aborted) signalGroup(watched.child, 'SIGKILL');
    return watched;
  };
  return { watch, run: (command, args, options) => watch(command, args, options).exit() };
}

function signalGroup(child: ChildProcess, signal: NodeJS.Signals | 0) {
  if (child.pid === undefined) return false;
  try { process.kill(-child.pid, signal); return true; } catch { return false; }
}

function watchChild(command: string, args: readonly string[], options: SpawnOptions, deadline: number, graceMs: number): WatchedChild {
  // A process group of its own lets a stop reach every descendant, not only the direct child.
  const child = spawn(command, args, { ...options, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
  const subject = [basename(command), ...args].join(' ');
  const spawned = Date.now();
  let stdout = '';
  let stderr = '';
  let exited: { status: number | null; signal: NodeJS.Signals | null } | undefined;
  let exitSettled = false;
  let closed = false;
  let spawnError: unknown;
  const waiters = new Set<() => void>();
  const notify = () => { for (const waiter of waiters) waiter(); };
  child.stdout!.setEncoding('utf8').on('data', (text: string) => { stdout += text; notify(); });
  child.stderr!.setEncoding('utf8').on('data', (text: string) => { stderr += text; notify(); });
  child.once('error', error => { spawnError = error; notify(); });
  child.once('exit', (status, signal) => {
    exited = { status, signal };
    // Output written before the exit is already in the pipes; read it in this turn, never a descendant's later line.
    // A descendant's line that arrives before this exit is seen counts: a pipe does not tell who wrote it.
    void nextTurn().then(() => { exitSettled = true; notify(); });
  });
  child.once('close', () => { closed = true; exitSettled = exited !== undefined; notify(); });
  const failure = (reason: string) =>
    new Error(`${subject}: ${reason}\nLast stdout: ${tail(stdout) || '(none)'}\nLast stderr: ${tail(stderr) || '(none)'}`);
  const result = (): ChildResult => ({ status: exited!.status, signal: exited!.signal, stdout, stderr });
  // A descendant's exit raises no event here, so stopping re-checks the group until it is empty, within the grace period.
  const treeGone = () => exited !== undefined && !signalGroup(child, 0);
  const untilGone = (ms: number) => new Promise<void>(resolve => {
    const check = () => { if (!treeGone()) return; clearInterval(poll); waiters.delete(check); resolve(); };
    const poll = setInterval(check, 20);
    waiters.add(check);
    void pause(ms).then(() => { clearInterval(poll); waiters.delete(check); resolve(); });
    check();
  });
  async function stopTree(): Promise<void> {
    if (treeGone()) return;
    signalGroup(child, 'SIGTERM');
    await untilGone(graceMs);
    if (signalGroup(child, 'SIGKILL')) await untilGone(graceMs);
  }
  function wait<T>(awaited: string, check: () => T | undefined): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const finish = () => { clearTimeout(guard); waiters.delete(settle); };
      const guard = setTimeout(() => {
        // Timers run before pending I/O in a loop turn; let an exit or line that already arrived settle first.
        void nextTurn().then(() => {
          if (!waiters.has(settle)) return;
          settle();
          if (!waiters.has(settle)) return;
          finish();
          const state = `pid ${child.pid ?? 'none'}, ${Math.round((Date.now() - spawned) / 1000)} s after spawn, `
            + `exit ${exited ? exited.status ?? exited.signal : 'not seen'}, pipes ${closed ? 'closed' : 'open'}`;
          void stopTree().then(() => reject(failure(`no ${awaited} before the test's last-resort guard (${state}); the process tree was stopped`)));
        });
      }, Math.max(0, deadline - Date.now()));
      function settle() {
        if (spawnError !== undefined && !exited) { finish(); reject(failure(`could not spawn: ${String(spawnError)}`)); return; }
        let value: T | undefined;
        try { value = check(); } catch (error) { finish(); reject(error); return; }
        if (value !== undefined) { finish(); resolve(value); }
      }
      waiters.add(settle);
      settle();
    });
  }
  const exit = () => wait('exit', () => exited && closed ? result() : undefined);
  return {
    child,
    exit,
    line: pattern => wait(`stdout line matching ${pattern}`, () => {
      const line = complete(stdout).find(candidate => pattern.test(candidate));
      if (line !== undefined) return line;
      if (exitSettled) throw failure(`exited with ${exited!.status ?? exited!.signal} before a stdout line matching ${pattern}`);
      return undefined;
    }),
    async stop() {
      await stopTree();
      return exit();
    },
  };
}
