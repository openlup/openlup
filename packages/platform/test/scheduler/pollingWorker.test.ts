import { afterEach, describe, expect, it, vi } from "vitest";
import type { JobLeasePort } from "@openlup/core/platform-runtime";
import { createPollingWorker } from "../../src/scheduler/pollingWorker.js";

describe("createPollingWorker", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("refuses empty jobs, intervals outside [100ms, 32-bit timer max], duplicate ids, or conflicting fencing rules", () => {
    expect(() => createPollingWorker({ jobs: [] })).toThrow("polling_worker_jobs_required");

    expect(() => createPollingWorker({
      jobs: [{ id: "fast", schedule: "* * * * *", intervalMs: 50, run: vi.fn() }],
    })).toThrow("polling_worker_invalid_interval:fast");

    expect(() => createPollingWorker({
      jobs: [{ id: "overflow", schedule: "* * * * *", intervalMs: 2_147_483_648, run: vi.fn() }],
    })).toThrow("polling_worker_invalid_interval:overflow");

    expect(() => createPollingWorker({
      jobs: [
        { id: "dup", schedule: "* * * * *", intervalMs: 1_000, run: vi.fn() },
        { id: "dup", schedule: "* * * * *", intervalMs: 1_000, run: vi.fn() },
      ],
    })).toThrow("scheduled_job_duplicate:dup");

    expect(() => createPollingWorker({
      jobs: [{ id: "bad-self", schedule: "* * * * *", intervalMs: 1_000, fencing: "self_fenced", lease: { seconds: 60 }, run: vi.fn() }],
    })).toThrow("scheduled_job_self_fenced_forbids_lease:bad-self");
  });

  it("schedules multiple jobs, prevents in-process overlap, aborts on stop, and awaits in-flight work", async () => {
    vi.useFakeTimers();
    const results: Array<{ jobId: string; status: string }> = [];
    let releaseFirst!: () => void;
    let firstAborted = false;
    let firstRuns = 0;
    let secondRuns = 0;

    const lease: JobLeasePort = {
      claimJobRun: vi.fn(async () => ({ acquired: true, runId: "run-1", reason: "acquired" })),
      finishJobRun: vi.fn(async () => true),
    };

    const worker = createPollingWorker({
      invocationSource: "worker-pool",
      lease,
      onResult: (jobId, res) => results.push({ jobId, status: res.status }),
      jobs: [
        {
          id: "job-a",
          schedule: "* * * * *",
          intervalMs: 100,
          fencing: "self_fenced",
          run: ({ invocation, signal }) => new Promise((resolve) => {
            firstRuns += 1;
            signal?.addEventListener("abort", () => {
              firstAborted = true;
              resolve({ checked: 0, updated: 0, failures: 0, skipped: true, reason: "aborted" });
            });
            if (firstRuns > 1) {
              resolve({ checked: 1, updated: 1, failures: 0, skipped: false });
              return;
            }
            expect(invocation).toEqual({ triggerKind: "worker", invocationSource: "worker-pool" });
            releaseFirst = () => resolve({ checked: 1, updated: 1, failures: 0, skipped: false });
          }),
        },
        {
          id: "job-b",
          schedule: "*/5 * * * *",
          intervalMs: 250,
          fencing: "outer_lease",
          lease: { seconds: 60 },
          run: async () => {
            secondRuns += 1;
            return { checked: 2, updated: 2, failures: 0, skipped: false };
          },
        },
      ],
    });

    await vi.advanceTimersByTimeAsync(260);
    // job-a started at 100ms and is still in-flight at 200ms -> overlap guard prevented a 2nd run.
    expect(firstRuns).toBe(1);
    expect(secondRuns).toBe(1);
    expect(results).toEqual([{ jobId: "job-b", status: "completed" }]);

    const onDemand = await worker.runOnce("job-b");
    expect(onDemand.status).toBe("completed");
    expect(secondRuns).toBe(2);

    const stopPromise = worker.stop();
    expect(firstAborted).toBe(true);
    releaseFirst();
    await stopPromise;

    await expect(worker.runOnce("job-b")).rejects.toThrow("polling_worker_stopped:job-b");
  });

  it("tracks runOnce in inFlight so ticks/duplicate runOnce cannot overlap and stop waits for runOnce drain", async () => {
    vi.useFakeTimers();
    let releaseRunOnce!: () => void;
    let runOnceAborted = false;
    let runs = 0;

    const worker = createPollingWorker({
      jobs: [
        {
          id: "job-once",
          schedule: "* * * * *",
          intervalMs: 100,
          fencing: "self_fenced",
          run: ({ signal }) => new Promise((resolve) => {
            runs += 1;
            signal?.addEventListener("abort", () => {
              runOnceAborted = true;
            });
            releaseRunOnce = () => resolve({ checked: 1, updated: 1, failures: 0, skipped: false });
          }),
        },
      ],
    });

    const activeRunOnce = worker.runOnce("job-once");
    await expect(worker.runOnce("job-once")).rejects.toThrow("polling_worker_job_in_flight:job-once");
    await vi.advanceTimersByTimeAsync(250);
    expect(runs).toBe(1);

    let stopResolved = false;
    const stopPromise = worker.stop().then(() => {
      stopResolved = true;
    });
    await Promise.resolve();
    expect(runOnceAborted).toBe(true);
    expect(stopResolved).toBe(false);

    releaseRunOnce();
    await expect(activeRunOnce).resolves.toMatchObject({ status: "completed" });
    await stopPromise;
    expect(stopResolved).toBe(true);
  });

  it("cancels queued runOnStart ticks before execution on immediate stop and awaits sync stop inside runOnce", async () => {
    vi.useFakeTimers();
    let queuedRuns = 0;
    const queuedWorker = createPollingWorker({
      runOnStart: true,
      jobs: [
        {
          id: "queued-job",
          schedule: "* * * * *",
          intervalMs: 1_000,
          fencing: "self_fenced",
          run: async () => {
            queuedRuns += 1;
            return { checked: 0, updated: 0, failures: 0, skipped: false };
          },
        },
      ],
    });
    await queuedWorker.stop();
    expect(queuedRuns).toBe(0);

    let stopDuringRun!: Promise<void>;
    let syncStopResolved = false;
    let releaseSyncRun!: () => void;
    const syncWorker = createPollingWorker({
      jobs: [
        {
          id: "sync-stop",
          schedule: "* * * * *",
          intervalMs: 1_000,
          fencing: "self_fenced",
          run: () => {
            stopDuringRun = syncWorker.stop().then(() => {
              syncStopResolved = true;
            });
            return new Promise((resolve) => {
              releaseSyncRun = () => resolve({ checked: 1, updated: 1, failures: 0, skipped: false });
            });
          },
        },
      ],
    });

    const active = syncWorker.runOnce("sync-stop");
    await Promise.resolve();
    expect(syncStopResolved).toBe(false);
    releaseSyncRun();
    await expect(active).resolves.toMatchObject({ status: "completed" });
    await stopDuringRun;
    expect(syncStopResolved).toBe(true);
  });

  it("isolates throwing onResult/onError callbacks and respects unrefTimers", async () => {
    vi.useFakeTimers();
    const setIntervalSpy = vi.spyOn(globalThis, "setInterval");
    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);

    const onError = vi.fn(() => {
      throw new Error("sink_boom");
    });
    const onResult = vi.fn(() => {
      throw new Error("result_boom");
    });

    try {
      const keepAliveWorker = createPollingWorker({
        unrefTimers: false,
        onError,
        onResult,
        jobs: [
          {
            id: "failing-job",
            schedule: "* * * * *",
            intervalMs: 100,
            fencing: "self_fenced",
            run: async () => {
              throw new Error("job_boom");
            },
          },
          {
            id: "ok-job",
            schedule: "* * * * *",
            intervalMs: 100,
            fencing: "self_fenced",
            run: async () => ({ checked: 1, updated: 1, failures: 0, skipped: false }),
          },
        ],
      });

      const timerHandles = setIntervalSpy.mock.results.map((r) => r.value as { unref?: ReturnType<typeof vi.fn> });
      expect(timerHandles.length).toBe(2);

      await vi.advanceTimersByTimeAsync(110);
      expect(onError).toHaveBeenCalled();
      expect(onResult).toHaveBeenCalled();
      expect(consoleErrorSpy).toHaveBeenCalled();

      // runOnce completes cleanly even when onResult throws.
      await expect(keepAliveWorker.runOnce("ok-job")).resolves.toEqual({
        status: "completed",
        summary: { checked: 1, updated: 1, failures: 0, skipped: false },
      });

      await keepAliveWorker.stop();

      // Verify unrefTimers: false skips handle.unref(), while default calls handle.unref().
      const unrefSpy = vi.fn();
      setIntervalSpy.mockReturnValue({ unref: unrefSpy } as unknown as ReturnType<typeof setInterval>);
      const wNoUnref = createPollingWorker({
        unrefTimers: false,
        jobs: [{ id: "j1", schedule: "* * * * *", intervalMs: 100, fencing: "self_fenced", run: vi.fn() }],
      });
      expect(unrefSpy).not.toHaveBeenCalled();
      await wNoUnref.stop();

      const wDefaultUnref = createPollingWorker({
        jobs: [{ id: "j2", schedule: "* * * * *", intervalMs: 100, fencing: "self_fenced", run: vi.fn() }],
      });
      expect(unrefSpy).toHaveBeenCalledOnce();
      await wDefaultUnref.stop();
    } finally {
      setIntervalSpy.mockRestore();
      consoleErrorSpy.mockRestore();
    }
  });
});
