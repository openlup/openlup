import { describe, expect, it, vi } from "vitest";
import type { JobLeasePort, PlatformJobInvocation } from "@openlup/core/platform-runtime";

import { authorizeCron } from "../../src/scheduler/cronGuard.js";
import { createScheduledJobHttpEntry } from "../../src/scheduler/httpEntry.js";
import type { ScheduledJob } from "../../src/scheduler/jobs.js";
import type { HttpRequest, HttpResponse } from "../../src/http/types.js";

const env = { CRON_SECRET: "cron-secret" };
const summary = { checked: 1, updated: 1, failures: 0, skipped: false };

function request(authorization?: string, method = "GET") {
  return { method, headers: authorization ? { authorization } : {} } as unknown as HttpRequest;
}

function response() {
  const sent: { status?: number; body?: unknown } = {};
  const res = {
    status: vi.fn((code: number) => { sent.status = code; return res; }),
    json: vi.fn((body: unknown) => { sent.body = body; return res; }),
  } as unknown as HttpResponse;
  return { res, sent };
}

function job(run: ScheduledJob["run"] = vi.fn(async () => summary), lease?: ScheduledJob["lease"]): ScheduledJob {
  return { id: "nightly-report", schedule: "0 2 * * *", lease, run };
}

describe("scheduled job HTTP entry", () => {
  it.each([
    ["wrong method", request("Bearer cron-secret", "PUT"), env],
    ["missing secret", request("Bearer cron-secret"), { CRON_SECRET: "" }],
    ["wrong token", request("Bearer other-secret"), env],
    ["no token", request(), env],
  ])("answers the cron guard's exact refusal for %s without running", async (_name, req, configured) => {
    const target = job();
    const { res, sent } = response();
    await createScheduledJobHttpEntry(target, { env: () => configured, invocationSource: "hosted_cron" })(req, res);
    const guard = authorizeCron(req, configured)!;
    expect(sent).toEqual({ status: guard.status, body: guard.body });
    expect(JSON.stringify(sent.body)).toBe(JSON.stringify(guard.body));
    expect(target.run).not.toHaveBeenCalled();
  });

  it("runs an authorized request with the HTTP invocation and answers its summary", async () => {
    const target = job();
    const { res, sent } = response();
    await createScheduledJobHttpEntry(target, { env: () => env, invocationSource: "hosted_cron" })(request("Bearer cron-secret", "POST"), res);
    expect(target.run).toHaveBeenCalledExactlyOnceWith({ invocation: { triggerKind: "scheduler", invocationSource: "hosted_cron" }, signal: undefined });
    expect(sent).toEqual({ status: 200, body: { ok: true, result: summary } });
  });

  it("answers skipped without running when the lease is held elsewhere", async () => {
    const lease = {
      claimJobRun: vi.fn<JobLeasePort["claimJobRun"]>(async () => ({ acquired: false, runId: null, reason: "lease_held" })),
      finishJobRun: vi.fn<JobLeasePort["finishJobRun"]>(async () => true),
    };
    const target = job(vi.fn(async () => summary), { seconds: 60 });
    const { res, sent } = response();
    await createScheduledJobHttpEntry(target, { env: () => env, invocationSource: "hosted_cron", lease })(request("Bearer cron-secret"), res);
    expect(sent).toEqual({ status: 200, body: { ok: true, skipped: true, reason: "lease_held" } });
    expect(target.run).not.toHaveBeenCalled();
  });

  it("answers 500 without error detail and hands the error to the sink", async () => {
    const failure = new Error("sensitive internal detail");
    const onError = vi.fn();
    const { res, sent } = response();
    await createScheduledJobHttpEntry(job(async () => { throw failure; }), { env: () => env, invocationSource: "hosted_cron", onError })(request("Bearer cron-secret"), res);
    expect(sent).toEqual({ status: 500, body: { ok: false, error: "scheduled_job_failed" } });
    expect(JSON.stringify(sent.body)).not.toContain("sensitive");
    expect(onError).toHaveBeenCalledExactlyOnceWith("nightly-report", failure);
  });

  it("reads the configured secret on every request", async () => {
    let configured = { CRON_SECRET: "first-secret" };
    const entry = createScheduledJobHttpEntry(job(), { env: () => configured, invocationSource: "hosted_cron" });
    const first = response();
    await entry(request("Bearer first-secret"), first.res);
    configured = { CRON_SECRET: "second-secret" };
    const second = response();
    await entry(request("Bearer first-secret"), second.res);
    const third = response();
    await entry(request("Bearer second-secret"), third.res);
    expect([first.sent.status, second.sent.status, third.sent.status]).toEqual([200, 401, 200]);
  });

  it("accepts CRON_SECRET_PREVIOUS during rotation when read per request", async () => {
    let configured: { CRON_SECRET?: string; CRON_SECRET_PREVIOUS?: string } = {
      CRON_SECRET: "second-secret",
      CRON_SECRET_PREVIOUS: "first-secret",
    };
    const entry = createScheduledJobHttpEntry(job(), { env: () => configured, invocationSource: "hosted_cron" });
    const duringRotation = response();
    await entry(request("Bearer first-secret"), duringRotation.res);
    configured = { CRON_SECRET: "second-secret" };
    const afterRotation = response();
    await entry(request("Bearer first-secret"), afterRotation.res);
    expect([duringRotation.sent.status, afterRotation.sent.status]).toEqual([200, 401]);
  });

  it("refuses malformed credentials and signature-only requests before resolving invocation", async () => {
    const target = job();
    const resolveInvocation = vi.fn();
    const entry = createScheduledJobHttpEntry(target, { env: () => env, invocationSource: "host", resolveInvocation });
    for (const authorization of [undefined, 42, [42, "Bearer cron-secret"], "Bearer   "]) {
      const { res, sent } = response();
      await entry({ method: "POST", headers: { authorization, "x-signature": "fixture" } } as unknown as HttpRequest, res);
      expect(sent).toEqual({ status: 401, body: { ok: false, error: "unauthorized" } });
    }
    expect(resolveInvocation).not.toHaveBeenCalled();
    expect(target.run).not.toHaveBeenCalled();
  });

  it("reports completed summaries separately from mandatory alarm rejection", async () => {
    const failed = { ...summary, failures: 1 };
    const alarm = vi.fn(async () => { throw new Error("sink unavailable"); });
    const options = { env: () => env, invocationSource: "host", onError: vi.fn() };
    const req = request("Bearer cron-secret");
    const soft = response();
    await createScheduledJobHttpEntry(job(async () => failed), options)(req, soft.res);
    expect(soft.sent).toEqual({ status: 200, body: { ok: true, result: failed } });
    const mandatory = response();
    await createScheduledJobHttpEntry(job(alarm), options)(req, mandatory.res);
    expect(alarm).toHaveBeenCalledTimes(1);
    expect(mandatory.sent).toEqual({ status: 500, body: { ok: false, error: "scheduled_job_failed" } });
  });

  it("supports resolveInvocation, timeoutMs abort signal, and backstop state without failing completed runs", async () => {
    expect(() => createScheduledJobHttpEntry(job(), { env: () => env, invocationSource: "hosted_cron", timeoutMs: 0 }))
      .toThrow("scheduled_job_http_entry_invalid_timeout:nightly-report");
    expect(() => createScheduledJobHttpEntry(job(), { env: () => env, invocationSource: "hosted_cron", timeoutMs: 2_147_483_648 }))
      .toThrow("scheduled_job_http_entry_invalid_timeout:nightly-report");

    let receivedSignal: AbortSignal | undefined;
    let receivedInvocation: PlatformJobInvocation | undefined;
    const customTarget = job(async ({ invocation, signal }) => {
      receivedInvocation = invocation;
      receivedSignal = signal;
      return summary;
    });
    const backstop = { lastStatus: "success", lastSuccessAt: "2099-01-15T10:00:00.000Z" };
    const entry = createScheduledJobHttpEntry(customTarget, {
      env: () => env,
      invocationSource: "hosted_cron",
      resolveInvocation: (r) => ({ triggerKind: "operator", invocationSource: r.method === "POST" ? "manual_post" : "manual_get" }),
      timeoutMs: 5_000,
      backstop: { readState: async () => backstop },
    });
    const okResp = response();
    await entry(request("Bearer cron-secret", "POST"), okResp.res);
    expect(receivedInvocation).toEqual({ triggerKind: "operator", invocationSource: "manual_post" });
    expect(receivedSignal?.aborted).toBe(false);
    expect(okResp.sent).toEqual({ status: 200, body: { ok: true, result: summary, backstop } });

    const onError = vi.fn();
    const readFailure = new Error("backstop_unavailable");
    const entryErrBackstop = createScheduledJobHttpEntry(job(), {
      env: () => env,
      invocationSource: "hosted_cron",
      onError,
      backstop: { readState: async () => { throw readFailure; } },
    });
    const fallbackResp = response();
    await entryErrBackstop(request("Bearer cron-secret"), fallbackResp.res);
    expect(fallbackResp.sent).toEqual({ status: 200, body: { ok: true, result: summary } });
    expect(onError).toHaveBeenCalledExactlyOnceWith("nightly-report", readFailure);

    vi.useFakeTimers();
    let abortedByTimeout = false;
    try {
      const slowJob = job(({ signal }) => new Promise((_resolve, reject) => {
        signal?.addEventListener("abort", () => {
          abortedByTimeout = true;
          reject(signal.reason);
        });
      }));
      const slowResp = response();
      const pending = createScheduledJobHttpEntry(slowJob, {
        env: () => env,
        invocationSource: "hosted_cron",
        timeoutMs: 50,
        onError: vi.fn(),
      })(request("Bearer cron-secret"), slowResp.res);
      await vi.advanceTimersByTimeAsync(60);
      await pending;
      expect(abortedByTimeout).toBe(true);
      expect(slowResp.sent).toEqual({ status: 500, body: { ok: false, error: "scheduled_job_failed" } });
    } finally {
      vi.useRealTimers();
    }
  });

  it("isolates throwing onError sinks and bounds hanging backstop.readState() calls with a finite deadline", async () => {
    const throwingSink = vi.fn(() => {
      throw new Error("sink_crashed");
    });

    // Completed run with throwing backstop + throwing onError still answers 200.
    const backstopErrEntry = createScheduledJobHttpEntry(job(), {
      env: () => env,
      invocationSource: "hosted_cron",
      onError: throwingSink,
      backstop: {
        readState: async () => {
          throw new Error("backstop_down");
        },
      },
    });
    const okResp = response();
    await backstopErrEntry(request("Bearer cron-secret"), okResp.res);
    expect(okResp.sent).toEqual({ status: 200, body: { ok: true, result: summary } });
    expect(throwingSink).toHaveBeenCalledOnce();

    // Failed run with throwing onError still answers 500 without dropping the response.
    const failedJobEntry = createScheduledJobHttpEntry(
      job(async () => {
        throw new Error("job_failed");
      }),
      {
        env: () => env,
        invocationSource: "hosted_cron",
        onError: throwingSink,
      },
    );
    const failResp = response();
    await failedJobEntry(request("Bearer cron-secret"), failResp.res);
    expect(failResp.sent).toEqual({ status: 500, body: { ok: false, error: "scheduled_job_failed" } });

    // Hanging backstop.readState() times out cleanly and still responds 200.
    vi.useFakeTimers();
    try {
      const onError = vi.fn();
      const hangingBackstopEntry = createScheduledJobHttpEntry(job(), {
        env: () => env,
        invocationSource: "hosted_cron",
        onError,
        backstop: {
          readState: () => new Promise(() => undefined),
        },
      });
      const timedResp = response();
      const pending = hangingBackstopEntry(request("Bearer cron-secret"), timedResp.res);
      await vi.advanceTimersByTimeAsync(2_500);
      await pending;
      expect(timedResp.sent).toEqual({ status: 200, body: { ok: true, result: summary } });
      expect(onError).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });
});
