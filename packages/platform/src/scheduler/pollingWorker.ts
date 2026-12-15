// Multi-job in-process polling worker adapter backed by transport-neutral `ScheduledJob`s.
//
// Runs multiple declared jobs on fixed intervals in-process without HTTP endpoints or CRON_SECRET,
// preventing same-process overlap per job while honoring single-lease-owner fencing rules (`outer_lease`
// via `JobLeasePort` or `self_fenced` inside the job itself).

import type { JobLeasePort } from "@openlup/core/platform-runtime";
import {
  createScheduledJobRegistry,
  runScheduledJob,
  type ScheduledJob,
  type ScheduledJobRunResult,
} from "./jobs.js";

/** @experimental Scheduled job paired with its in-process polling cadence in milliseconds. */
export interface PollingWorkerJob extends ScheduledJob {
  readonly intervalMs: number;
}

/** @experimental Configuration for starting an in-process multi-job polling worker. */
export interface PollingWorkerOptions {
  readonly jobs: readonly PollingWorkerJob[];
  readonly invocationSource?: string;
  readonly lease?: JobLeasePort;
  readonly runOnStart?: boolean;
  readonly unrefTimers?: boolean;
  readonly onResult?: (jobId: string, result: ScheduledJobRunResult) => void;
  readonly onError?: (jobId: string, error: unknown) => void;
}

/** @experimental Running in-process polling worker handle. */
export interface PollingWorker {
  readonly jobs: readonly PollingWorkerJob[];
  runOnce(jobId: string): Promise<ScheduledJobRunResult>;
  stop(): Promise<void>;
}

const MIN_POLL_INTERVAL_MS = 100;
const MAX_POLL_INTERVAL_MS = 2_147_483_647;

/**
 * @experimental Start a bounded multi-job polling worker that executes each job at its `intervalMs`.
 * Enforces non-empty jobs, unique job ids, bounded timer intervals, and single-lease-owner fencing
 * up front, skips overlapping ticks for the same job within this process, aborts active signals on
 * `stop()`, and awaits all in-flight tick and `runOnce` executions.
 */
export function createPollingWorker(options: PollingWorkerOptions): PollingWorker {
  if (options.jobs.length === 0) {
    throw new Error("polling_worker_jobs_required");
  }
  createScheduledJobRegistry(options.jobs);
  const invocationSource = options.invocationSource?.trim() || "worker";
  for (const job of options.jobs) {
    if (
      !Number.isFinite(job.intervalMs) ||
      job.intervalMs < MIN_POLL_INTERVAL_MS ||
      job.intervalMs > MAX_POLL_INTERVAL_MS
    ) {
      throw new Error(`polling_worker_invalid_interval:${job.id}`);
    }
  }

  const jobs = Object.freeze([...options.jobs]);
  const jobById = new Map(jobs.map((job) => [job.id, job]));
  const rawOnError = options.onError ?? ((jobId: string, error: unknown) => console.error(`[polling-worker] job "${jobId}" failed`, error));
  const safeInvoke = (fn: () => unknown, onFailure: (err: unknown) => void): void => {
    try {
      const maybePromise = fn();
      if (maybePromise && typeof (maybePromise as PromiseLike<unknown>).then === "function") Promise.resolve(maybePromise).catch(onFailure);
    } catch (err) {
      onFailure(err);
    }
  };
  const onError = (jobId: string, error: unknown): void =>
    safeInvoke(() => rawOnError(jobId, error), (sinkError) => {
      try { console.error(`[polling-worker] onError sink failed for "${jobId}"`, sinkError); } catch { /* ignore */ }
    });
  const unrefTimers = options.unrefTimers ?? true;
  const inFlight = new Map<string, Promise<void>>();
  const activeControllers = new Set<AbortController>();
  const timers: Array<ReturnType<typeof setInterval>> = [];
  let stopped = false;

  async function executeJob(job: PollingWorkerJob): Promise<ScheduledJobRunResult> {
    const controller = new AbortController();
    activeControllers.add(controller);
    try {
      const result = await runScheduledJob(job, {
        invocation: { triggerKind: "worker", invocationSource },
        lease: options.lease,
        signal: controller.signal,
      });
      if (options.onResult) {
        safeInvoke(() => options.onResult!(job.id, result), (callbackError) => onError(job.id, callbackError));
      }
      return result;
    } finally {
      activeControllers.delete(controller);
    }
  }

  function triggerTick(job: PollingWorkerJob): void {
    if (stopped || inFlight.has(job.id)) return;
    const run = Promise.resolve()
      .then(() => {
        if (stopped) return undefined;
        return executeJob(job);
      })
      .then(
        () => undefined,
        (error) => {
          onError(job.id, error);
        },
      )
      .finally(() => {
        if (inFlight.get(job.id) === run) {
          inFlight.delete(job.id);
        }
      });
    inFlight.set(job.id, run);
  }

  for (const job of jobs) {
    const handle = setInterval(() => {
      triggerTick(job);
    }, job.intervalMs);
    if (unrefTimers && typeof handle === "object" && handle !== null && "unref" in handle && typeof handle.unref === "function") {
      handle.unref();
    }
    timers.push(handle);
    if (options.runOnStart) {
      triggerTick(job);
    }
  }

  return {
    jobs,
    async runOnce(jobId) {
      if (stopped) throw new Error(`polling_worker_stopped:${jobId}`);
      const job = jobById.get(jobId);
      if (!job) throw new Error(`polling_worker_unknown_job:${jobId}`);
      if (inFlight.has(job.id)) throw new Error(`polling_worker_job_in_flight:${jobId}`);
      let resolveTracked!: () => void;
      const tracked = new Promise<void>((resolve) => {
        resolveTracked = resolve;
      });
      inFlight.set(job.id, tracked);
      try {
        return await executeJob(job);
      } finally {
        if (inFlight.get(job.id) === tracked) {
          inFlight.delete(job.id);
        }
        resolveTracked();
      }
    },
    async stop() {
      if (!stopped) {
        stopped = true;
        for (const handle of timers.splice(0)) {
          clearInterval(handle);
        }
        for (const controller of activeControllers) {
          controller.abort(new DOMException("Polling worker stopped", "AbortError"));
        }
      }
      await Promise.allSettled([...inFlight.values()]);
    },
  };
}
