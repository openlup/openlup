import { spawn, type ChildProcess } from 'node:child_process';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import type pg from 'pg';
import type { StoreConfig } from '../shared/config.ts';

/** Sent over the private channel to the child process, so that the address is in no argument and no variable. */
export interface WorkerStart { connectionString: string; configuration: string; publicOrigin: string }

export function sellsSubscriptions(config: StoreConfig): boolean {
  return config.offer.products.some(product => product.permittedPurchaseModes?.includes('subscription') ?? true);
}

/** The name of the session lock that the working worker of a configuration holds. */
export const workerLock = (configuration: string) => `neutral-store-worker:${configuration}`;

/** Renewals of this database that were prepared for a charge and have no saved provider reference, without those that a
 * live run holds. A later run takes a new lease and cannot read the result, so the time of the attempt decides too. */
export async function countUnconfirmedRenewals(db: Pick<pg.ClientBase, 'query'>): Promise<number> {
  return (await db.query(`SELECT count(*)::int AS n FROM public.subscription_renewal_operations
    WHERE state='attempt_prepared' AND external_attempt_ref IS NULL AND (lease_expires_at<=now() OR attempt_prepared_at<claimed_at)`)).rows[0].n;
}
export const unconfirmedRenewals = (count: number) => (count === 1 ? '1 renewal payment is not confirmed. Check it'
  : `${count} renewal payments are not confirmed. Check them`) + ' at the payment provider. Nothing is charged again by itself.';

/** What `./lifecycle up` says about a started store. The worker starts beside the host, so its lock can come a little later. */
export async function readBackgroundWork(db: Pick<pg.ClientBase, 'query'>, configuration: string, waitMs = 5000) {
  const end = performance.now() + waitMs;
  const connected = async () => (await db.query(`SELECT EXISTS (SELECT 1 FROM pg_stat_activity a JOIN pg_locks l ON l.pid=a.pid
    WHERE a.datname=current_database() AND a.application_name='starter-worker' AND l.locktype='advisory' AND l.granted AND l.objsubid=1
      AND ((l.classid::bigint<<32)|l.objid::bigint)=hashtextextended($1,0)) AS yes`, [workerLock(configuration)])).rows[0].yes === true;
  let worker = await connected();
  while (!worker && performance.now() < end) { await wait(250); worker = await connected(); }
  return { worker, unconfirmed: await countUnconfirmedRenewals(db) };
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
