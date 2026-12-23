import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import type { StoreConfig } from '../shared/config.ts';

export type BackgroundJobName = 'renewal' | 'care' | 'checkout-recovery';
export interface BackgroundJobReport {
  job: BackgroundJobName;
  /** `partial`: the job ran, but some of its items failed. `busy`: another run of the same job was active. */
  state: 'done' | 'partial' | 'busy' | 'disabled' | 'failed';
  code?: string;
  finishedAt: string;
}
export type WorkerMessage = { state: 'working' | 'standby' } | { report: BackgroundJobReport };
/** Sent over the private channel to the child process, so that the address is in no argument and no variable. */
export interface WorkerStart { connectionString: string; configuration: string; publicOrigin: string }
export interface BackgroundWork {
  /** `off`: this host starts no worker. `standby`: a worker of another host does the work. */
  state: 'off' | 'starting' | 'working' | 'standby' | 'restarting';
  jobs: BackgroundJobReport[];
}

export const noBackgroundWork = (): BackgroundWork => ({ state: 'off', jobs: [] });

export function sellsSubscriptions(config: StoreConfig): boolean {
  return config.offer.products.some(product => product.permittedPurchaseModes?.includes('subscription') ?? true);
}

/** What an operator must know on every page. The two notices are independent, so both can apply at once. */
export function backgroundNotices(work: BackgroundWork, config: StoreConfig): ('stopped' | 'renewals_off')[] {
  return [
    ...(work.state === 'off' || work.state === 'restarting' ? ['stopped' as const] : []),
    ...(!config.renewal.enabled && sellsSubscriptions(config) ? ['renewals_off' as const] : []),
  ];
}

/** Keep one worker process alive beside the host. It ends with the host and starts again when it fails. */
export function superviseWorker(start: WorkerStart, options: { entry?: string; firstDelayMs?: number } = {}) {
  const entry = options.entry ?? fileURLToPath(new URL('./worker.ts', import.meta.url));
  const firstDelay = options.firstDelayMs ?? 1000;
  const reports = new Map<BackgroundJobName, BackgroundJobReport>();
  let state: BackgroundWork['state'] = 'starting', delay = firstDelay, stopped = false;
  let child: ChildProcess | undefined, timer: NodeJS.Timeout | undefined;
  function launch() {
    const current = spawn(process.execPath, [...process.execArgv, entry], { stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
    let ended = false;
    const end = () => {
      if (ended) return;
      ended = true;
      child = undefined;
      if (stopped) return;
      state = 'restarting';
      timer = setTimeout(launch, delay);
      delay = Math.min(delay * 2, 60_000);
    };
    child = current;
    current.once('exit', end);
    current.once('error', end);
    current.on('message', (message: WorkerMessage) => {
      if ('report' in message) reports.set(message.report.job, message.report);
      else { state = message.state; delay = firstDelay; }
    });
    // A child that is already gone reports its end through `exit`.
    current.send(start, () => {});
  }
  launch();
  return {
    read: (): BackgroundWork => ({ state, jobs: [...reports.values()] }),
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
