import { env } from 'node:process';
import { setTimeout as wait } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import pg from 'pg';
import type { StoreConfig } from '../shared/config.ts';
import { starterDiagnosticCode } from '../shared/refusals.ts';
import { countUnconfirmedRenewals, unconfirmedRenewals, workerLock, type WorkerStart } from './background-work.ts';

/** `run` is one pass of an existing command. It returns the result of that command. */
export interface WorkerJob {
  name: string; everySeconds: number; run(): Promise<object>;
  /** A pass that runs longer than this is named once. Nothing stops it. */
  stuckAfterSeconds: number;
  /** Counts, after each pass, the renewals that a person must check. */
  countUnconfirmed?(): Promise<number>;
}

/** The line of one pass. `ended` says only that the pass ended, `failed` that it threw or that the command reported
 * a failure as a whole. The code of a result is a fixed word of the command or of
 * the job ledger. The text of an error can be private, so only the code that the starter gave the error is shown, without
 * the configuration text that can follow it. */
async function pass({ name: job, run }: WorkerJob): Promise<string> {
  try {
    const result: { kind?: unknown; code?: unknown; enqueued?: { reason?: unknown } } = await run();
    const code = result.kind === 'refused' ? result.code : result.enqueued?.reason;
    return JSON.stringify({ job, state: 'ended', code });
  } catch (error) {
    return JSON.stringify({ job, state: 'failed', code: starterDiagnosticCode(error)?.split(':')[0] ?? 'starter_worker_job_failed' });
  }
}

async function waitUntil(at: number, signal: AbortSignal) {
  // One timer holds at most 2^31-1 ms, which is less than the longest permitted cadence.
  for (let left = at - performance.now(); left > 0 && !signal.aborted; left = at - performance.now()) {
    await wait(Math.min(left, 2 ** 31 - 1), undefined, { signal }).catch(() => {});
  }
}

/**
 * Hold one session lock and run each job in its own loop, so that a stalled job delays neither another job nor the check
 * of the lock. The lock lets one worker act for a store. Another one waits and takes over when the first one ends. The
 * lock only saves work: the claim of each renewal and message is what keeps a payment or a message from happening twice.
 */
export async function runWorker(input: {
  connectionString: string;
  /** The owned configuration that these jobs serve. Each one has its own lock. */
  configuration: string;
  jobs: readonly WorkerJob[];
  signal: AbortSignal;
  /** Called when this worker stands by, and when it holds the lock. */
  ready(): void;
  /** Gets the line of a job when it differs from the job's previous one, and each plain message. */
  print(line: string): void;
  /** Called when the lock can no longer be trusted. The process must end at once. */
  lost(): void;
  pollMs?: number;
}): Promise<void> {
  const { signal } = input, pollMs = input.pollMs ?? 5000;
  const lock = new pg.Client({ connectionString: input.connectionString, application_name: 'starter-worker',
    keepAlive: true, connectionTimeoutMillis: 10_000, query_timeout: 10_000 });
  const finished = new AbortController();
  const lost = () => { if (!finished.signal.aborted) input.lost(); };
  const acquire = async () => (await lock.query('SELECT pg_try_advisory_lock(hashtextextended($1,0)) AS held',
    [workerLock(input.configuration)])).rows[0]?.held === true;
  async function checkLock() {
    while (!finished.signal.aborted) {
      await waitUntil(performance.now() + pollMs, finished.signal);
      await lock.query('SELECT 1');
    }
  }
  /** The next start is one interval after the previous one. A run that takes longer delays it, and missed starts are not made up. */
  async function repeat(job: WorkerJob) {
    let shown = '', unconfirmed: number | undefined = 0;
    while (!signal.aborted) {
      const next = performance.now() + job.everySeconds * 1000;
      const since = new Date().toISOString(), ended = new AbortController();
      void waitUntil(performance.now() + job.stuckAfterSeconds * 1000, ended.signal).then(() => {
        if (ended.signal.aborted) return;
        input.print(`the job ${job.name} still runs since ${since}. Nothing stops it, and its next pass waits for its end.`);
        shown = '';
      });
      const line = await pass(job);
      ended.abort();
      if (line !== shown) input.print(line);
      shown = line;
      if (job.countUnconfirmed) {
        const count = await job.countUnconfirmed().catch(() => undefined);
        if (count !== unconfirmed) input.print(count === undefined ? 'could not check for renewal payments without a confirmation.'
          : count ? unconfirmedRenewals(count) : 'no renewal payment waits for a confirmation now.');
        unconfirmed = count;
      }
      await waitUntil(next, signal);
    }
  }
  try {
    await lock.connect();
    lock.on('error', lost);
    lock.on('end', lost);
    for (let waiting = false; !signal.aborted && !await acquire(); waiting = true) {
      if (!waiting) input.ready();
      await waitUntil(performance.now() + pollMs, signal);
    }
    if (signal.aborted) return;
    input.ready();
    void checkLock().catch(lost);
    await Promise.all(input.jobs.map(repeat));
  } finally {
    finished.abort();
    await lock.end().catch(() => {});
  }
}

/** The same jobs as the `renewal`, `care` and `checkout-recovery` commands. */
export function storeWorkerJobs(connectionString: string, config: StoreConfig, publicOrigin: string): WorkerJob[] {
  const jobs: Omit<WorkerJob, 'stuckAfterSeconds'>[] = [
    { name: 'renewal', everySeconds: config.renewal.cadenceSeconds, async run() {
      const { runScheduledRenewal } = await import('./scheduled-renewal.ts');
      return runScheduledRenewal(connectionString, config, { publicOrigin, email: { env } });
    }, async countUnconfirmed() {
      const db = new pg.Client({ connectionString, connectionTimeoutMillis: 10_000, query_timeout: 10_000 });
      db.on('error', () => {}); // The query reports a lost connection itself.
      try { await db.connect(); return await countUnconfirmedRenewals(db); } finally { await db.end(); }
    } },
    { name: 'care', everySeconds: 300, async run() {
      const { runScheduledCare } = await import('./scheduled-renewal.ts');
      return runScheduledCare(connectionString, config, { publicOrigin, email: { env }, summary: false });
    } },
    { name: 'checkout-recovery', everySeconds: 300, async run() {
      const { runCheckoutRecovery } = await import('./paid-mail.ts');
      const { composeStoreEmail } = await import('./native-composition.ts');
      const pool = new pg.Pool({ connectionString });
      try {
        const delivery = await composeStoreEmail(connectionString, pool, { env });
        const result = await runCheckoutRecovery({ executor: pool, config, publicOrigin, delivery });
        // The command reports this failure in its result.
        if (!result.enqueued.ok) throw new Error('checkout_recovery_enqueue_failed');
        return result;
      } finally { await pool.end(); }
    } },
  ];
  return jobs.map(job => ({ ...job, stuckAfterSeconds: Math.max(900, 2 * job.everySeconds) }));
}

/** The last line of a worker that cannot go on. The text of an error can hold an address or a credential, so only a
 * short system or database code goes with it. */
function fail(code: string, error?: unknown): never {
  const cause = (error as { code?: unknown } | null | undefined)?.code;
  process.stdout.write(`background work: ${JSON.stringify({ state: 'failed', code,
    ...(typeof cause === 'string' && /^[A-Z0-9]{4,20}$/u.test(cause) ? { cause } : {}) })}\n`);
  process.exit(1);
}

async function main() {
  const start = await new Promise<WorkerStart>(done => process.once('message', message => done(message as WorkerStart)));
  const { selectConfiguration } = await import('../owned/store.config.ts');
  const { assertConfig } = await import('../shared/config.ts');
  const config = selectConfiguration(start.configuration);
  assertConfig(config);
  const stop = new AbortController();
  process.on('SIGTERM', () => stop.abort());
  process.on('SIGINT', () => stop.abort());
  // Without its host this process would keep working unseen.
  process.once('disconnect', () => process.exit(1));
  await runWorker({ connectionString: start.connectionString, configuration: config.id, signal: stop.signal,
    jobs: storeWorkerJobs(start.connectionString, config, start.publicOrigin),
    lost: () => fail('starter_worker_lock_lost'),
    ready: () => { process.send!('ready'); },
    print: line => { process.stdout.write(`background work: ${line}\n`); } });
  process.exit(0);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const stopped = (error: unknown) => fail('starter_worker_stopped', error);
  process.on('uncaughtException', stopped);
  process.on('unhandledRejection', stopped);
  await main().catch(stopped);
}
