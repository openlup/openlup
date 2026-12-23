import { env } from 'node:process';
import { setTimeout as wait } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import pg from 'pg';
import type { StoreConfig } from '../shared/config.ts';
import type { BackgroundJobName, BackgroundJobReport, WorkerMessage, WorkerStart } from './background-work.ts';

type Outcome = Pick<BackgroundJobReport, 'state' | 'code'>;
export interface WorkerJob { name: BackgroundJobName; everySeconds: number; run(): Promise<Outcome> }

const outcome = (state: Outcome['state'], code?: string): Outcome => ({ state, ...(code ? { code } : {}) });
/** Job errors carry a public code. Anything else could hold private text, so it gets one name. */
function errorCode(error: unknown): string {
  return error instanceof Error && /^[a-z][a-z0-9_]{2,79}$/u.test(error.message) ? error.message : 'starter_worker_job_failed';
}

/**
 * Run each job at its own interval, one after another. The session lock lets one worker act for a store. Another
 * one waits and takes over when the first one ends. The lock only saves work: the claim of each renewal and message
 * is what keeps a payment or a message from happening twice.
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
  let closing = false, held = false, state: 'working' | 'standby' | undefined;
  const lost = () => { if (!closing) input.lost(); };
  lock.on('error', lost);
  lock.on('end', lost);
  await lock.connect();
  const due = new Map(input.jobs.map(job => [job.name, 0]));
  try {
    while (!signal.aborted) {
      if (held) await lock.query('SELECT 1');
      else held = (await lock.query('SELECT pg_try_advisory_lock(hashtextextended($1,0)) AS held', [`neutral-store-worker:${input.configuration}`])).rows[0]?.held === true;
      const next = held ? 'working' as const : 'standby' as const;
      if (next !== state) report({ state: state = next });
      for (const job of held ? input.jobs : []) {
        if (signal.aborted) break;
        if (Date.now() < due.get(job.name)!) continue;
        const result = await job.run().catch(error => outcome('failed', errorCode(error)));
        due.set(job.name, Date.now() + job.everySeconds * 1000);
        report({ report: { job: job.name, ...result, finishedAt: new Date().toISOString() } });
      }
      await wait(pollMs, undefined, { signal }).catch(() => {});
    }
  } finally {
    closing = true;
    await lock.end().catch(() => {});
  }
}

/** The same jobs as the `renewal`, `care` and `checkout-recovery` commands. */
export function storeWorkerJobs(connectionString: string, config: StoreConfig, publicOrigin: string): WorkerJob[] {
  return [
    { name: 'renewal', everySeconds: config.renewal.cadenceSeconds, async run() {
      const { runScheduledRenewal } = await import('./scheduled-renewal.ts');
      const result = await runScheduledRenewal(connectionString, config, { diagnostics: true, email: { env } });
      const renewals = result.diagnostics?.state;
      if (renewals === 'refused') return outcome('failed', 'code' in result ? String(result.code) : undefined);
      if (renewals === 'row_failure') return outcome('partial', 'renewal_row_error');
      if ('emailIssue' in result.paidMail && result.paidMail.emailIssue) return outcome('partial', 'order_mail_unavailable');
      if (result.paidMail.failures > 0) return outcome('partial', 'order_mail_failed');
      if (result.taxPosting?.unposted.length) return outcome('partial', 'tax_posting_pending');
      return outcome(renewals === 'busy' || renewals === 'disabled' ? renewals : 'done');
    } },
    { name: 'care', everySeconds: 300, async run() {
      const { runScheduledCare } = await import('./scheduled-renewal.ts');
      const result = await runScheduledCare(connectionString, config, { publicOrigin, email: { env } });
      if ('kind' in result) return outcome(result.code === 'busy' ? 'busy' : 'disabled');
      return result.autoResume.failed || result.messages.failed || result.retention.failed
        ? outcome('partial', 'care_item_failed') : outcome('done');
    } },
    { name: 'checkout-recovery', everySeconds: 300, async run() {
      const { runCheckoutRecovery } = await import('./paid-mail.ts');
      const { composeStoreEmail } = await import('./native-composition.ts');
      const pool = new pg.Pool({ connectionString });
      try {
        const delivery = await composeStoreEmail(connectionString, pool, { env });
        const result = await runCheckoutRecovery({ executor: pool, config, publicOrigin, delivery });
        if (!('delivered' in result) || !result.delivered) return outcome('busy');
        return result.delivered.failures > 0 ? outcome('partial', 'checkout_mail_failed') : outcome('done');
      } finally { await pool.end(); }
    } },
  ];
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
    lost: () => process.exit(1),
    report(message) {
      process.send!(message);
      if (!('report' in message)) return;
      const { job, state, code } = message.report, line = JSON.stringify({ job, state, ...(code ? { code } : {}) });
      if (shown.get(job) !== line) process.stdout.write(`background work: ${line}\n`);
      shown.set(job, line);
    } });
  process.exit(0);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
