import { env } from 'node:process';
import { setTimeout as wait } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import pg from 'pg';
import type { StoreConfig } from '../shared/config.ts';
import type { BackgroundJobName, BackgroundJobReport, WorkerMessage, WorkerStart } from './background-work.ts';

type Outcome = Pick<BackgroundJobReport, 'state' | 'code'>;
export interface WorkerJob { name: BackgroundJobName; everySeconds: number; run(): Promise<Outcome> }

const outcome = (state: Outcome['state'], code?: string): Outcome => ({ state, ...(code ? { code } : {}) });
/** The starter's own codes are public. Any other text could be private, also a single word, so it gets one name. */
const publicCode = (value: unknown): string =>
  typeof value === 'string' && /^starter_[a-z0-9_]{1,80}$/u.test(value) ? value : 'starter_worker_job_failed';

async function waitUntil(at: number, signal: AbortSignal) {
  // One timer holds at most 2^31-1 ms, which is less than the longest permitted cadence.
  for (let left = at - performance.now(); left > 0 && !signal.aborted; left = at - performance.now()) {
    await wait(Math.min(left, 2 ** 31 - 1), undefined, { signal }).catch(() => {});
  }
}

/**
 * Hold one lock and run each job in its own loop, so that a stalled job delays neither another job nor the check of the
 * lock. The lock lets one worker act for a store. Another one waits and takes over when the first one ends. The lock
 * only saves work: the claim of each renewal and message is what keeps a payment or a message from happening twice.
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
  /** The lock belongs to a transaction that stays open. A pooler that hands out a connection per transaction then keeps
   * this one for the worker. With READ COMMITTED and no other statement than the check below, the open transaction
   * holds no snapshot between checks, so it does not hold back the cleanup of old rows. */
  async function acquire() {
    await lock.query('BEGIN ISOLATION LEVEL READ COMMITTED');
    await lock.query("SELECT set_config(name,'0',true) FROM pg_settings WHERE name IN ('idle_in_transaction_session_timeout','transaction_timeout')");
    const { rows } = await lock.query('SELECT pg_try_advisory_xact_lock(hashtextextended($1,0)) AS held', [`neutral-store-worker:${input.configuration}`]);
    if (rows[0]?.held === true) return true;
    await lock.query('ROLLBACK');
    return false;
  }
  async function checkLock() {
    // The first check follows at once: it ends the statement with parameters above, which keeps its snapshot until then.
    while (!finished.signal.aborted) {
      await lock.query('SELECT 1');
      await waitUntil(performance.now() + pollMs, finished.signal);
    }
  }
  /** The next start is one interval after the previous one. A run that takes longer delays it, and missed starts are not made up. */
  async function repeat(job: WorkerJob) {
    while (!signal.aborted) {
      const next = performance.now() + job.everySeconds * 1000;
      const result = await job.run().catch(error => outcome('failed', publicCode(error instanceof Error ? error.message : undefined)));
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

type Result<Run extends (...args: never[]) => Promise<unknown>> = Awaited<ReturnType<Run>>;

/** What the panel and the log say about one finished pass, from the result of the same command. */
export const jobOutcome = {
  renewal(result: Result<typeof import('./scheduled-renewal.ts').runScheduledRenewal>): Outcome {
    const renewals = result.diagnostics?.state;
    if (renewals === 'refused') return outcome('failed', publicCode('code' in result ? result.code : undefined));
    if (renewals === 'row_failure') return outcome('partial', 'renewal_row_error');
    if ('emailIssue' in result.paidMail && result.paidMail.emailIssue) return outcome('partial', 'order_mail_unavailable');
    if (result.paidMail.failures > 0) return outcome('partial', 'order_mail_failed');
    if (result.taxPosting?.unposted.length) return outcome('partial', 'tax_posting_pending');
    return outcome(renewals === 'busy' || renewals === 'disabled' ? renewals : 'done');
  },
  care(result: Result<typeof import('./scheduled-renewal.ts').runScheduledCare>): Outcome {
    if ('kind' in result) return outcome(result.code === 'busy' ? 'busy' : 'disabled');
    if (result.emailIssue) return outcome('partial', 'notice_mail_unavailable');
    return result.autoResume.failed || result.messages.failed || result.retention.failed
      ? outcome('partial', 'care_item_failed') : outcome('done');
  },
  recovery(result: Result<typeof import('./paid-mail.ts').runCheckoutRecovery>, mailUnavailable: boolean): Outcome {
    const { enqueued } = result;
    if ('skipped' in enqueued && enqueued.skipped) {
      if (enqueued.reason === 'lease_active') return outcome('busy');
      return ['checkout_recovery_disabled', 'job_disabled'].includes(enqueued.reason ?? '')
        ? outcome('disabled') : outcome('failed', 'checkout_recovery_not_claimed');
    }
    if (!('delivered' in result) || !result.delivered) return outcome('failed', 'checkout_recovery_enqueue_failed');
    if (mailUnavailable) return outcome('partial', 'checkout_mail_unavailable');
    return result.delivered.failures > 0 ? outcome('partial', 'checkout_mail_failed') : outcome('done');
  },
};

/** The same jobs as the `renewal`, `care` and `checkout-recovery` commands. */
export function storeWorkerJobs(connectionString: string, config: StoreConfig, publicOrigin: string): WorkerJob[] {
  return [
    { name: 'renewal', everySeconds: config.renewal.cadenceSeconds, async run() {
      const { runScheduledRenewal } = await import('./scheduled-renewal.ts');
      return jobOutcome.renewal(await runScheduledRenewal(connectionString, config, { diagnostics: true, publicOrigin, email: { env } }));
    } },
    { name: 'care', everySeconds: 300, async run() {
      const { runScheduledCare } = await import('./scheduled-renewal.ts');
      return jobOutcome.care(await runScheduledCare(connectionString, config, { publicOrigin, email: { env } }));
    } },
    { name: 'checkout-recovery', everySeconds: 300, async run() {
      const { runCheckoutRecovery } = await import('./paid-mail.ts');
      const { composeStoreEmail } = await import('./native-composition.ts');
      const pool = new pg.Pool({ connectionString });
      try {
        const delivery = await composeStoreEmail(connectionString, pool, { env });
        return jobOutcome.recovery(await runCheckoutRecovery({ executor: pool, config, publicOrigin, delivery }), !!delivery.issue);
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
