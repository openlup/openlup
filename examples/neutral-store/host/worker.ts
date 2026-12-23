import { env } from 'node:process';
import { setTimeout as wait } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import pg from 'pg';
import type { StoreConfig } from '../shared/config.ts';
import type { BackgroundJobName, BackgroundJobReport, WorkerMessage, WorkerStart } from './background-work.ts';

/** `run` is one pass of an existing command. It returns the result of that command. */
export interface WorkerJob { name: BackgroundJobName; everySeconds: number; run(): Promise<object> }

/** The starter's own codes are public. Any other text could be private, also a single word, so it gets one name. */
const publicCode = (value: unknown): string =>
  typeof value === 'string' && /^starter_[a-z0-9_]{1,80}$/u.test(value) ? value : 'starter_worker_job_failed';

/** A pass has failed when it threw or when the command refused it. Busy and switched off are ordinary ends. Everything
 * else in the result stays with the command: mail, for example, is sent before a renewal pass can be busy. */
async function pass(job: WorkerJob): Promise<Pick<BackgroundJobReport, 'state' | 'code'>> {
  try {
    const result: { kind?: unknown; code?: unknown } = await job.run();
    if (result.kind !== 'refused' || result.code === 'busy' || result.code === 'disabled') return { state: 'finished' };
    return { state: 'failed', code: publicCode(result.code) };
  } catch (error) { return { state: 'failed', code: publicCode(error instanceof Error ? error.message : undefined) }; }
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
  report(message: WorkerMessage): void;
  /** Called when the lock can no longer be trusted. The process must end at once. */
  lost(): void;
  pollMs?: number;
}): Promise<void> {
  const { signal, report } = input, pollMs = input.pollMs ?? 5000;
  const lock = new pg.Client({ connectionString: input.connectionString, application_name: 'starter-worker',
    keepAlive: true, connectionTimeoutMillis: 10_000, query_timeout: 10_000 });
  const finished = new AbortController();
  const lost = () => { if (!finished.signal.aborted) input.lost(); };
  const acquire = async () => (await lock.query('SELECT pg_try_advisory_lock(hashtextextended($1,0)) AS held',
    [`neutral-store-worker:${input.configuration}`])).rows[0]?.held === true;
  async function checkLock() {
    while (!finished.signal.aborted) {
      await waitUntil(performance.now() + pollMs, finished.signal);
      await lock.query('SELECT 1');
    }
  }
  /** The next start is one interval after the previous one. A run that takes longer delays it, and missed starts are not made up. */
  async function repeat(job: WorkerJob) {
    while (!signal.aborted) {
      const next = performance.now() + job.everySeconds * 1000;
      const result = await pass(job);
      report({ report: { job: job.name, ...result, finishedAt: new Date().toISOString() } });
      await waitUntil(next, signal);
    }
  }
  try {
    await lock.connect();
    lock.on('error', lost);
    lock.on('end', lost);
    for (let waiting = false; !signal.aborted && !await acquire(); waiting = true) {
      if (!waiting) report({ state: 'standby' });
      await waitUntil(performance.now() + pollMs, signal);
    }
    if (signal.aborted) return;
    report({ state: 'working' });
    void checkLock().catch(lost);
    await Promise.all(input.jobs.map(repeat));
  } finally {
    finished.abort();
    await lock.end().catch(() => {});
  }
}

/** The same jobs as the `renewal`, `care` and `checkout-recovery` commands. */
export function storeWorkerJobs(connectionString: string, config: StoreConfig, publicOrigin: string): WorkerJob[] {
  return [
    { name: 'renewal', everySeconds: config.renewal.cadenceSeconds, async run() {
      const { runScheduledRenewal } = await import('./scheduled-renewal.ts');
      return runScheduledRenewal(connectionString, config, { publicOrigin, email: { env } });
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
        if (!result.enqueued.ok) throw new Error('checkout_recovery_enqueue_failed');
        return result;
      } finally { await pool.end(); }
    } },
  ];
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
  const shown = new Map<BackgroundJobName, string>();
  await runWorker({ connectionString: start.connectionString, configuration: config.id, signal: stop.signal,
    jobs: storeWorkerJobs(start.connectionString, config, start.publicOrigin),
    lost: () => fail('starter_worker_lock_lost'),
    report(message) {
      process.send!(message);
      if (!('report' in message)) return;
      const { job, state, code } = message.report, line = JSON.stringify({ job, state, ...(code ? { code } : {}) });
      if (shown.get(job) !== line) process.stdout.write(`background work: ${line}\n`);
      shown.set(job, line);
    } });
  process.exit(0);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const stopped = (error: unknown) => fail('starter_worker_stopped', error);
  process.on('uncaughtException', stopped);
  process.on('unhandledRejection', stopped);
  await main().catch(stopped);
}
