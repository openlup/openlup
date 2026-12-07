import { spawn, spawnSync, type ChildProcess, type SpawnOptions, type SpawnSyncOptions, type SpawnSyncReturns } from 'node:child_process';
import { basename } from 'node:path';

/** What a child printed once it exited and its pipes closed. */
export type ChildResult = { status: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string };

export type WatchedChild = {
  child: ChildProcess;
  /** Resolve with the first complete stdout or stderr line matching `pattern`; reject if the child exits first. */
  line(pattern: RegExp): Promise<string>;
  /** Resolve once the child exits and its pipes close. */
  exit(): Promise<ChildResult>;
  /** Signal a running child, then resolve once it exits and its pipes close. */
  stop(signal?: NodeJS.Signals): Promise<ChildResult>;
};

// A test passes or fails on the child's own signal; this bound only names a hang.
const lastResortMs = 120_000;
const tail = (text: string) => text.length > 2000 ? '…' + text.slice(-2000) : text;
const complete = (text: string) => text.split('\n').slice(0, -1);
const failure = (subject: string, reason: string, stdout = '', stderr = '') =>
  new Error(`${subject}: ${reason}\nLast stdout: ${tail(stdout) || '(none)'}\nLast stderr: ${tail(stderr) || '(none)'}`);

/** Spawn a command whose test waits on its exit or on a line it prints, never on elapsed time. */
export function watchChild(command: string, args: readonly string[], options: SpawnOptions = {}): WatchedChild {
  const child = spawn(command, args, { ...options, stdio: ['ignore', 'pipe', 'pipe'] });
  const subject = [basename(command), ...args].join(' ');
  let stdout = '';
  let stderr = '';
  let result: ChildResult | undefined;
  let spawnError: unknown;
  const waiters = new Set<() => void>();
  const notify = () => { for (const waiter of waiters) waiter(); };
  child.stdout!.setEncoding('utf8').on('data', (text: string) => { stdout += text; notify(); });
  child.stderr!.setEncoding('utf8').on('data', (text: string) => { stderr += text; notify(); });
  child.once('error', error => { spawnError = error; notify(); });
  // 'close' follows 'exit' after both pipes flush, so a result never misses late output.
  child.once('close', (status, signal) => { result = { status, signal, stdout, stderr }; notify(); });
  const match = (pattern: RegExp) => [...complete(stdout), ...complete(stderr)].find(line => pattern.test(line));
  function wait<T>(awaited: string, check: () => T | undefined): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const guard = setTimeout(() => {
        finish();
        child.kill('SIGKILL');
        reject(failure(subject, `no ${awaited} within the ${lastResortMs / 1000} s last-resort guard`, stdout, stderr));
      }, lastResortMs);
      const finish = () => { clearTimeout(guard); waiters.delete(settle); };
      function settle() {
        if (spawnError !== undefined && !result) { finish(); reject(failure(subject, `could not spawn: ${String(spawnError)}`, stdout, stderr)); return; }
        let value: T | undefined;
        try { value = check(); } catch (error) { finish(); reject(error); return; }
        if (value !== undefined) { finish(); resolve(value); }
      }
      waiters.add(settle);
      settle();
    });
  }
  const exit = () => wait('exit', () => result);
  return {
    child,
    exit,
    line: pattern => wait(`output line matching ${pattern}`, () => {
      const line = match(pattern);
      if (line !== undefined) return line;
      if (result) throw failure(subject, `exited with ${result.status ?? result.signal} before an output line matching ${pattern}`, stdout, stderr);
      return undefined;
    }),
    stop(signal = 'SIGTERM') {
      if (!result && child.exitCode === null && child.signalCode === null) child.kill(signal);
      return exit();
    },
  };
}

/** Run a command to its exit and return its status and complete output. */
export function runChild(command: string, args: readonly string[], options: SpawnOptions = {}): Promise<ChildResult> {
  return watchChild(command, args, options).exit();
}

/** Run a command synchronously to its exit; only a spawn failure or a hang past the last-resort guard throws. */
export function runChildSync(command: string, args: readonly string[], options: SpawnSyncOptions = {}): SpawnSyncReturns<string> {
  const result = spawnSync(command, args, { maxBuffer: 64 * 1024 * 1024, ...options, encoding: 'utf8', timeout: lastResortMs });
  const subject = [basename(command), ...args].join(' ');
  if (result.error && (result.error as NodeJS.ErrnoException).code === 'ETIMEDOUT')
    throw failure(subject, `no exit within the ${lastResortMs / 1000} s last-resort guard`, result.stdout, result.stderr);
  if (result.error) throw failure(subject, `could not spawn: ${String(result.error)}`, result.stdout, result.stderr);
  return result;
}
