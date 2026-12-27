// Authenticated HTTP cron entry for a transport-neutral scheduled job.
//
// The entry is an adapter: it applies the cron guard (method, configured secret, bearer token) and
// only then runs the job with an HTTP invocation. A refusal answers the guard's own status and
// body. A run answers 200 with its result, a lease held elsewhere answers 200 as skipped, and a
// failed run answers 500 without error detail; the error goes to the host's error sink.

import type { JobLeasePort, PlatformJobInvocation } from "@openlup/core/platform-runtime";

import type { HttpRequest, HttpResponse } from "../http/index.js";
import { authorizeCron } from "./cronGuard.js";
import { runScheduledJob, type ScheduledJob } from "./jobs.js";

/** @experimental Backstop status snapshot read via `ScheduledJobHttpEntryOptions.backstop`. */
export interface ScheduledJobBackstopState {
  lastStatus: string | null;
  lastSuccessAt: string | null;
}

export interface ScheduledJobHttpEntryOptions {
  /** Environment whose CRON_SECRET (and optional CRON_SECRET_PREVIOUS) authenticates the caller, read on each request. */
  env: () => { CRON_SECRET?: string; CRON_SECRET_PREVIOUS?: string };
  /** Evidence recorded for HTTP invocations, for example the hosting platform's cron. */
  invocationSource: string;
  /** The job-lease port, required when the job declares a lease. */
  lease?: JobLeasePort;
  /** Error sink for a failed run (defaults to console.error). */
  onError?: (jobId: string, error: unknown) => void;
  /** @experimental Optional invocation resolver overriding the default `{ triggerKind: "scheduler", invocationSource }`. */
  resolveInvocation?: (req: HttpRequest) => PlatformJobInvocation;
  /** @experimental Optional request timeout bound to an `AbortSignal` passed to the job run. */
  timeoutMs?: number;
  /** @experimental Optional backstop state reader attached to 200 responses without failing completed runs on read error. */
  backstop?: {
    readonly readState: () => Promise<ScheduledJobBackstopState | null>;
  };
}

const MAX_TIMEOUT_MS = 2_147_483_647;
const BACKSTOP_READ_DEADLINE_MS = 2_000;

export function createScheduledJobHttpEntry(
  job: ScheduledJob,
  options: ScheduledJobHttpEntryOptions,
): (req: HttpRequest, res: HttpResponse) => Promise<void> {
  if (
    options.timeoutMs !== undefined &&
    (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0 || options.timeoutMs > MAX_TIMEOUT_MS)
  ) {
    throw new Error(`scheduled_job_http_entry_invalid_timeout:${job.id}`);
  }
  const rawOnError = options.onError ?? ((jobId, error) => console.error(`[scheduled-job] "${jobId}" failed`, error));
  const onError = (jobId: string, error: unknown): void => {
    try {
      const maybePromise = rawOnError(jobId, error) as unknown;
      if (maybePromise && typeof (maybePromise as PromiseLike<unknown>).then === "function") {
        Promise.resolve(maybePromise).catch(() => undefined);
      }
    } catch {
      // Error sink failures must never drop the HTTP response or turn a completed 200 into 500.
    }
  };
  return async function scheduledJobEntry(req, res) {
    const denied = authorizeCron(req, options.env());
    if (denied) {
      res.status(denied.status).json(denied.body);
      return;
    }
    let controller: AbortController | undefined;
    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
    if (options.timeoutMs !== undefined) {
      controller = new AbortController();
      timeoutHandle = setTimeout(() => {
        controller!.abort(new DOMException(`Scheduled job "${job.id}" timed out`, "TimeoutError"));
      }, options.timeoutMs);
    }
    try {
      const invocation = options.resolveInvocation
        ? options.resolveInvocation(req)
        : { triggerKind: "scheduler" as const, invocationSource: options.invocationSource };
      const result = await runScheduledJob(job, {
        invocation,
        lease: options.lease,
        ...(controller ? { signal: controller.signal } : {}),
      });
      let backstopState: ScheduledJobBackstopState | null | undefined;
      if (options.backstop) {
        let backstopTimer: ReturnType<typeof setTimeout> | undefined;
        try {
          const readResult = await Promise.race([
            options.backstop.readState().then((value) => ({ timedOut: false as const, value })),
            new Promise<{ timedOut: true }>((resolve) => {
              backstopTimer = setTimeout(() => resolve({ timedOut: true }), BACKSTOP_READ_DEADLINE_MS);
              if (typeof backstopTimer === "object" && backstopTimer !== null && "unref" in backstopTimer && typeof backstopTimer.unref === "function") {
                backstopTimer.unref();
              }
            }),
          ]);
          if (readResult.timedOut) {
            onError(job.id, new Error(`scheduled_job_backstop_deadline_exceeded:${job.id}`));
          } else {
            backstopState = readResult.value;
          }
        } catch (readError) {
          onError(job.id, readError);
        } finally {
          if (backstopTimer !== undefined) clearTimeout(backstopTimer);
        }
      }
      const backstopField = backstopState !== undefined ? { backstop: backstopState } : {};
      res.status(200).json(result.status === "skipped"
        ? { ok: true, skipped: true, reason: result.reason, ...backstopField }
        : { ok: true, result: result.summary, ...backstopField });
    } catch (error) {
      onError(job.id, error);
      res.status(500).json({ ok: false, error: "scheduled_job_failed" });
    } finally {
      if (timeoutHandle !== undefined) clearTimeout(timeoutHandle);
    }
  };
}
