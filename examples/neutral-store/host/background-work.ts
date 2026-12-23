import { spawn, type ChildProcess } from 'node:child_process';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import type pg from 'pg';

/** Sent over the private channel to the child process, so that the address is in no argument and no variable. */
export interface WorkerStart { connectionString: string; configuration: string; publicOrigin: string }

/** The name of the session lock that the working worker of a configuration holds. */
export const workerLock = (configuration: string) => `neutral-store-worker:${configuration}`;

/** Whether a worker holds the lock of this configuration, for `./lifecycle up`. The worker starts beside the host, so its lock can come a little later. */
export async function workerConnected(db: Pick<pg.ClientBase, 'query'>, configuration: string, waitMs = 5000): Promise<boolean> {
  const end = performance.now() + waitMs;
  const connected = async () => (await db.query(`SELECT EXISTS (SELECT 1 FROM pg_stat_activity a JOIN pg_locks l ON l.pid=a.pid
    WHERE a.datname=current_database() AND a.application_name='starter-worker' AND l.locktype='advisory' AND l.granted AND l.objsubid=1
      AND ((l.classid::bigint<<32)|l.objid::bigint)=hashtextextended($1,0)) AS yes`, [workerLock(configuration)])).rows[0].yes === true;
  let worker = await connected();
  while (!worker && performance.now() < end) { await wait(250); worker = await connected(); }
  return worker;
}

/** Keep one worker process alive beside the host. It ends with the host and starts again when it fails. */
export function superviseWorker(start: WorkerStart, options: { entry?: string; firstDelayMs?: number } = {}) {
  const entry = options.entry ?? fileURLToPath(new URL('./worker.ts', import.meta.url));
  const firstDelay = options.firstDelayMs ?? 1000;
  let delay = firstDelay, stopped = false;
  let child: ChildProcess | undefined, timer: NodeJS.Timeout | undefined;
  function launch() {
    const current = spawn(process.execPath, [...process.execArgv, entry], { stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
    let ended = false;
    const end = (reason: string) => {
      if (ended) return;
      ended = true;
      child = undefined;
      if (stopped) return;
      process.stdout.write(`background work: stopped (${reason}). It starts again in ${delay / 1000} seconds.\n`);
      timer = setTimeout(launch, delay);
      delay = Math.min(delay * 2, 60_000);
    };
    child = current;
    current.once('exit', (code, signal) => end(signal ? `signal ${signal}` : `exit code ${code}`));
    current.once('error', () => end('the process did not start'));
    // The only message of a worker says that it holds the lock or stands by, so the next pause is short again.
    current.on('message', () => { delay = firstDelay; });
    // A child that is already gone reports its end through `exit`.
    current.send(start, () => {});
  }
  launch();
  return {
    /** Let the running job finish. A job that is cut off resumes from its records in the database. */
    async stop(graceMs = 8000) {
      stopped = true;
      clearTimeout(timer);
      const current = child;
      if (!current || current.exitCode !== null || current.signalCode !== null) return;
      await new Promise<void>(done => {
        const cut = setTimeout(() => current.kill('SIGKILL'), graceMs);
        current.once('exit', () => { clearTimeout(cut); done(); });
        current.kill('SIGTERM');
      });
    },
  };
}
