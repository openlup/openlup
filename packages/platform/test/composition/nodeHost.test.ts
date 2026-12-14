import { resolve } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, assert, beforeEach, describe, expect, it, vi } from "vitest";
import type { HttpRuntimePort } from "@openlup/core/platform-runtime";
import { createNodeHost } from "../../src/composition/nodeHost.js";
import type { PlatformBundle } from "../../src/composition/composeBundle.js";
import { createNodeHttpRuntime } from "../../src/http/runtime.js";
import { decorateResponse } from "../../src/http/requestAdapter.js";
import type { HttpRequest, HttpResponse } from "../../src/http/types.js";
import { getBundleDescriptor, type PlatformBundleId } from "../../src/kernel/platformKernel.js";
import { createEnvAdvisoryLock, type AdvisoryLock } from "../../src/scheduler/advisoryLock.js";
import type { ScheduledJobHandlerRegistry } from "../../src/scheduler/handlers.js";
import type { CronScheduler } from "../../src/scheduler/nodeScheduler.js";

vi.mock("../../src/scheduler/advisoryLock.js", async (original) => {
  const actual = await original<typeof import("../../src/scheduler/advisoryLock.js")>();
  return { ...actual, createEnvAdvisoryLock: vi.fn(actual.createEnvAdvisoryLock) };
});

const files = vi.hoisted(() => new Map<string, string>());
vi.mock("node:fs/promises", () => ({
  readFile: vi.fn(async (path: string) => {
    const body = files.get(String(path));
    if (body === undefined) throw new Error("missing fixture");
    return Buffer.from(body);
  }),
  realpath: vi.fn(async (path: string) => {
    const target = String(path);
    if (files.has(target)) return target;
    const prefix = target.endsWith("/") ? target : `${target}/`;
    for (const key of files.keys()) {
      if (key.startsWith(prefix)) return target;
    }
    throw Object.assign(new Error("missing fixture"), { code: "ENOENT" });
  }),
  stat: vi.fn(async (path: string) => {
    if (!files.has(String(path))) throw new Error("missing fixture");
    return { isFile: () => true };
  }),
}));

const jobs = [
  { jobId: "nightly-report", schedule: "0 6 * * *", path: "/api/cron/nightly-report" },
  { jobId: "queue-drain", schedule: "*/4 * * * *", path: "/api/cron/queue-drain" },
];
// A node-supabase environment that satisfies every capability readiness check.
const env = {
  PLATFORM_BUNDLE: "node-supabase", APP_BASE_URL: "https://example.test", CRON_SECRET: "host-key",
  DATABASE_URL: "postgres://localhost/lock", SUPABASE_URL: "https://data.example.test", SUPABASE_SERVICE_ROLE_KEY: "service-key",
  BLOB_FS_ROOT: "/synthetic/objects", BLOB_FS_BASE_URL: "https://objects.example.test", BLOB_SUPABASE_BUCKET: "objects",
};

function cronFixture() {
  const callbacks: Array<() => void | Promise<void>> = [];
  const stops: Array<ReturnType<typeof vi.fn>> = [];
  const schedule = vi.fn<CronScheduler["schedule"]>((_expression, callback) => {
    callbacks.push(callback);
    const stop = vi.fn();
    stops.push(stop);
    return { stop };
  });
  return { cron: { schedule }, callbacks, stops };
}

function lockFixture() {
  return {
    durability: "cluster" as const,
    tryAcquire: vi.fn<AdvisoryLock["tryAcquire"]>().mockResolvedValue(true),
    release: vi.fn<AdvisoryLock["release"]>().mockResolvedValue(undefined),
    close: vi.fn<AdvisoryLock["close"]>().mockResolvedValue(undefined),
  };
}

function hostFixture(id: PlatformBundleId = "node-supabase") {
  const runtime = { handle: vi.fn(), listen: vi.fn().mockResolvedValue(undefined) };
  const bundle: PlatformBundle = {
    id, descriptor: getBundleDescriptor(id),
    ports: { http: id === "vercel-supabase" ? null : runtime, scheduler: null, blob: null, data: null, migrations: null, analytics: null, transactional: null },
  };
  const deps = {
    composeBundle: vi.fn(() => bundle),
    createHttpRuntime: vi.fn<Parameters<typeof createNodeHost>[0]["createHttpRuntime"]>(() => runtime),
    loadSchedulerJobs: vi.fn(() => jobs),
    scheduledJobHandlers: vi.fn<() => ScheduledJobHandlerRegistry>(() => ({})),
    prepareHost: vi.fn(), admitHost: vi.fn().mockResolvedValue(undefined), log: vi.fn(),
  };
  return { host: createNodeHost(deps), deps, bundle, runtime };
}

beforeEach(() => {
  vi.clearAllMocks();
  files.clear();
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("host readiness and boot order", () => {
  it("accepts a ready Node bundle and returns its identity", () => {
    expect(hostFixture().host.assertBundleReady(env)).toEqual({ bundleId: "node-supabase" });
  });

  it.each([undefined, "", "   "])("reports the exact readiness refusal for base URL %s", (APP_BASE_URL) => {
    expect(() => hostFixture().host.assertBundleReady({ ...env, APP_BASE_URL }))
      .toThrow('[serve.node] bundle "node-supabase" not ready: APP_BASE_URL is required for self-host bundles');
  });

  it("refuses a bundle with no bound HTTP runtime", () => {
    expect(() => hostFixture("vercel-supabase").host.assertBundleReady({ CRON_SECRET: "host-key", BLOB_READ_WRITE_TOKEN: "blob-token" }))
      .toThrow('[serve.node] bundle "vercel-supabase" has no http runtime (expected node bundle)');
  });

  it("prepares first, checks readiness, admits, constructs the runtime, schedules, then listens", async () => {
    const { host, deps, bundle, runtime } = hostFixture();
    const { cron } = cronFixture();
    const order: string[] = [];
    deps.prepareHost.mockImplementation(() => { order.push("prepare"); });
    deps.composeBundle.mockImplementation(() => { order.push("compose"); return bundle; });
    bundle.descriptor = { ...bundle.descriptor, readReadiness: () => { order.push("readiness"); return { ok: true }; } };
    deps.loadSchedulerJobs.mockImplementation(() => { order.push("jobs"); return jobs; });
    deps.scheduledJobHandlers.mockImplementation(() => { order.push("handlers"); return {}; });
    deps.admitHost.mockImplementation(async () => { order.push("admit"); });
    deps.createHttpRuntime.mockImplementation(() => { order.push("runtime"); return runtime; });
    cron.schedule.mockImplementation(() => { order.push("schedule"); return { stop: vi.fn() }; });
    runtime.listen.mockImplementation(async () => { order.push("listen"); });
    const result = await host.serveNode({ env, cron, port: 0 });
    expect(order).toEqual(["prepare", "compose", "readiness", "compose", "jobs", "handlers", "admit", "runtime", "schedule", "schedule", "listen"]);
    expect(deps.prepareHost).toHaveBeenCalledExactlyOnceWith(env);
    expect(deps.composeBundle).toHaveBeenCalledWith(env);
    await result.stop();
  });

  it("propagates preparation failure before composition or timers", async () => {
    const { host, deps } = hostFixture();
    const { cron } = cronFixture();
    const failure = new Error("preparation refused");
    deps.prepareHost.mockImplementation(() => { throw failure; });
    await expect(host.serveNode({ env, cron, listen: false })).rejects.toBe(failure);
    expect(deps.composeBundle).not.toHaveBeenCalled();
    expect(deps.admitHost).not.toHaveBeenCalled();
    expect(cron.schedule).not.toHaveBeenCalled();
  });

  it("admits timers even without a listener and passes merged handlers and timed jobs", async () => {
    const { host, deps } = hostFixture();
    const { cron } = cronFixture();
    const earlier = vi.fn();
    const replacement = vi.fn();
    const independent = vi.fn();
    deps.scheduledJobHandlers.mockReturnValue({ "nightly-report": earlier, "queue-drain": independent });
    const result = await host.serveNode({ env, cron, listen: false, scheduledJobHandlers: { "nightly-report": replacement } });
    expect(deps.admitHost).toHaveBeenCalledExactlyOnceWith(env, {
      kind: "node", nodeJobs: jobs, scheduledJobs: [], nodeJobHandlers: { "nightly-report": replacement, "queue-drain": independent },
    });
    await result.stop();
  });

  it("passes no timed jobs when listening without cron", async () => {
    const { host, deps } = hostFixture();
    const result = await host.serveNode({ env, port: 0 });
    expect(deps.admitHost).toHaveBeenCalledExactlyOnceWith(env, { kind: "node", nodeJobs: [], scheduledJobs: [], nodeJobHandlers: {} });
    expect(result.registeredJobs).toEqual([]);
    await result.stop();
  });

  it("skips admission and listening when neither listener nor cron is requested", async () => {
    const { host, deps, runtime, bundle } = hostFixture();
    const result = await host.serveNode({ env, listen: false });
    expect(deps.admitHost).not.toHaveBeenCalled();
    expect(runtime.listen).not.toHaveBeenCalled();
    expect(result.httpRuntime).toBe(runtime);
    expect(result.bundleId).toBe("node-supabase");
    expect(result.registeredJobs).toEqual([]);
    expect(deps.createHttpRuntime).toHaveBeenCalledWith({ schedulerJobs: jobs, staticReader: expect.objectContaining({ read: expect.any(Function), readIndex: expect.any(Function) }), ports: bundle.ports });
    await result.stop();
  });

  it("propagates admission refusal before constructing the runtime or registering timers", async () => {
    const { host, deps, runtime } = hostFixture();
    const { cron } = cronFixture();
    const failure = new Error("admission refused");
    deps.admitHost.mockRejectedValue(failure);
    await expect(host.serveNode({ env, cron, listen: false })).rejects.toBe(failure);
    expect(deps.createHttpRuntime).not.toHaveBeenCalled();
    expect(cron.schedule).not.toHaveBeenCalled();
    expect(runtime.listen).not.toHaveBeenCalled();
  });
});

describe("boot migrations and listener options", () => {
  it.each([
    ["node-postgres", true, true, true],
    ["node-postgres", false, true, false],
    ["node-supabase", true, true, false],
    ["node-postgres", true, false, false],
  ] as const)("gates migration replay for %s, listen=%s, bound=%s", async (id, listen, bound, expected) => {
    const { host, deps, bundle, runtime } = hostFixture(id);
    const order: string[] = [];
    const apply = vi.fn(async () => { order.push("apply"); return { applied: ["001", "002"] }; });
    bundle.ports.migrations = bound ? { apply, status: vi.fn() } : null;
    deps.admitHost.mockImplementation(async () => { order.push("admit"); });
    runtime.listen.mockImplementation(async () => { order.push("listen"); });
    const result = await host.serveNode({ env: { ...env, PLATFORM_BUNDLE: id }, listen, port: 0 });
    expect(apply).toHaveBeenCalledTimes(expected ? 1 : 0);
    if (expected) {
      expect(apply).toHaveBeenCalledWith();
      expect(order).toEqual(["apply", "admit", "listen"]);
      expect(deps.log).toHaveBeenNthCalledWith(1, "[serve.node] bundle=node-postgres applied 2 migration(s) before serve");
    } else {
      expect(deps.log.mock.calls.flat().some((line: string) => line.includes("migration(s)"))).toBe(false);
    }
    await result.stop();
  });

  it("propagates a migration failure before admission, runtime construction or timers", async () => {
    const { host, deps, bundle } = hostFixture("node-postgres");
    const { cron } = cronFixture();
    const failure = new Error("migration refused");
    bundle.ports.migrations = { apply: vi.fn().mockRejectedValue(failure), status: vi.fn() };
    await expect(host.serveNode({ env, cron, port: 0 })).rejects.toBe(failure);
    expect(deps.admitHost).not.toHaveBeenCalled();
    expect(deps.createHttpRuntime).not.toHaveBeenCalled();
    expect(cron.schedule).not.toHaveBeenCalled();
  });

  it.each([
    [0, "8123", "localhost", 0, "localhost"],
    [undefined, "8123", undefined, 8123, "0.0.0.0"],
    [undefined, undefined, undefined, 3000, "0.0.0.0"],
  ] as const)("resolves listener options and reports the selected port", async (port, PORT, hostName, expectedPort, expectedHost) => {
    const { host, deps, runtime } = hostFixture();
    const { cron } = cronFixture();
    const result = await host.serveNode({ env: { ...env, PORT }, port, host: hostName, cron });
    expect(runtime.listen).toHaveBeenCalledExactlyOnceWith({ port: expectedPort, host: expectedHost });
    expect(deps.log).toHaveBeenCalledWith(`[serve.node] bundle=node-supabase listening on :${expectedPort} (2 cron jobs)`);
    await result.stop();
  });
});

describe("host scheduled execution", () => {
  it("starts with the environment cluster lock and registers the loaded jobs in order", async () => {
    const { host, deps, runtime } = hostFixture();
    const { cron } = cronFixture();
    const result = await host.serveNode({ env, cron, port: 0 });
    expect(createEnvAdvisoryLock).toHaveBeenCalledExactlyOnceWith(env);
    expect(vi.mocked(createEnvAdvisoryLock).mock.results[0].value?.durability).toBe("cluster");
    expect(runtime.listen).toHaveBeenCalledTimes(1);
    expect(deps.loadSchedulerJobs).toHaveBeenCalledTimes(1);
    expect(result.registeredJobs).toEqual(jobs.map(({ jobId }) => jobId));
    expect(cron.schedule.mock.calls.map(([expression]) => expression)).toEqual(jobs.map(({ schedule }) => schedule));
    await result.stop();
  });

  describe.each([
    { mode: "omitted", options: {} },
    { mode: "explicit cluster", options: { lockMode: "cluster" as const } },
  ])("with $mode lock mode on a node-cron host", ({ options }) => {
    it.each<{ advisoryLock?: AdvisoryLock; observation: string }>([
      { advisoryLock: { ...lockFixture(), durability: "process" }, observation: 'The resolved AdvisoryLock declares durability "process".' },
      { advisoryLock: { tryAcquire: vi.fn(), release: vi.fn(), close: vi.fn() }, observation: "The resolved AdvisoryLock is unlabelled." },
      { observation: "No AdvisoryLock resolved." },
      {
        advisoryLock: { ...lockFixture(), durability: "cluser" } as unknown as AdvisoryLock,
        observation: "The resolved AdvisoryLock declares an unsupported durability.",
      },
    ])("refuses before registering timers or listening ($observation)", async ({ advisoryLock, observation }) => {
      const { host, bundle, runtime } = hostFixture();
      if (!advisoryLock) bundle.descriptor = { ...bundle.descriptor, readReadiness: () => ({ ok: true }) };
      const { cron } = cronFixture();
      const startup = host.serveNode({ env: advisoryLock ? env : {}, cron, port: 0, advisoryLock, ...options });
      const error: unknown = await startup.catch((reason: unknown) => reason);
      assert(error instanceof Error, "Expected cluster mode to refuse startup");
      const code = "OPENLUP_E_SCHEDULER_CLUSTER_LOCK_REQUIRED";
      expect(error.message.split("\n")[0]).toBe(code);
      expect(error.message).toBe([
        code,
        `Observed: ${observation}`,
        'Cause: A cluster-mode scheduler needs an AdvisoryLock that declares durability "cluster".',
        'Fix: Pass a cluster AdvisoryLock as advisoryLock to serveNode or as lock to createNodeScheduler (for example, createPgAdvisoryLock with a dedicated PostgreSQL session), or set lockMode: "process" for an intentional single-instance host whose scheduler profile permits it.',
        'Recheck: Repeat the failed serveNode or createNodeScheduler call with the corrected options and verify that it completes.',
      ].join("\n"));
      expect(Object.getPrototypeOf(error)).toBe(Error.prototype);
      expect(Reflect.ownKeys(error).filter((key) => key !== "stack")).toEqual(["message"]);
      expect(cron.schedule).not.toHaveBeenCalled();
      expect(runtime.listen).not.toHaveBeenCalled();
    });
  });

  it("starts with a process-only lock when a ready host has a different scheduler capability", async () => {
    const { host, bundle, runtime } = hostFixture("vercel-supabase");
    bundle.ports.http = runtime;
    const { cron } = cronFixture();
    const advisoryLock = { ...lockFixture(), durability: "process" as const };
    const result = await host.serveNode({
      env: { PLATFORM_BUNDLE: "vercel-supabase", CRON_SECRET: "host-key", BLOB_READ_WRITE_TOKEN: "blob-token" },
      cron, port: 0, advisoryLock,
    });
    expect(runtime.listen).toHaveBeenCalledTimes(1);
    expect(result.registeredJobs).toEqual(jobs.map(({ jobId }) => jobId));
    await result.stop();
  });

  it("uses an explicit job projection and executes the overriding direct binding without fetch", async () => {
    const { host, deps } = hostFixture();
    const { cron, callbacks } = cronFixture();
    const first = vi.fn();
    const direct = vi.fn();
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    deps.scheduledJobHandlers.mockReturnValue({ "queue-drain": first });
    const selected = [jobs[1]];
    const result = await host.serveNode({ env, cron, listen: false, advisoryLock: lockFixture(), schedulerJobs: selected, scheduledJobHandlers: { "queue-drain": direct } });
    expect(deps.loadSchedulerJobs).not.toHaveBeenCalled();
    expect(result.registeredJobs).toEqual(["queue-drain"]);
    expect(deps.createHttpRuntime.mock.calls[0][0].schedulerJobs).toBe(selected);
    await callbacks[0]();
    expect(direct).toHaveBeenCalledExactlyOnceWith({ jobId: "queue-drain", invocationSource: "node_cron" });
    expect(first).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    await result.stop();
  });

  it.each(["host-key", "", undefined])("bridges with GET and only adds bearer auth for a configured secret %s", async (CRON_SECRET) => {
    const { host, bundle } = hostFixture();
    // Readiness refuses a missing CRON_SECRET; a descriptor that permits one still bridges without it.
    bundle.descriptor = { ...bundle.descriptor, readReadiness: () => ({ ok: true }) };
    const { cron, callbacks } = cronFixture();
    const fetch = vi.fn().mockResolvedValue({ ok: true, status: 200 });
    vi.stubGlobal("fetch", fetch);
    const result = await host.serveNode({ env: { ...env, CRON_SECRET }, cron, listen: false, advisoryLock: lockFixture() });
    for (const callback of callbacks) await callback();
    expect(fetch.mock.calls).toEqual(jobs.map(({ path }) => [
      `https://example.test${path}`,
      {
        method: "GET",
        headers: CRON_SECRET ? { Authorization: `Bearer ${CRON_SECRET}` } : {},
        redirect: "manual",
        signal: expect.any(AbortSignal),
      },
    ]));
    await result.stop();
  });

  it("defaults the bridge origin when the descriptor permits an absent base URL", async () => {
    const { host, bundle } = hostFixture();
    bundle.descriptor = { ...bundle.descriptor, readReadiness: () => ({ ok: true }) };
    const { cron, callbacks } = cronFixture();
    const fetch = vi.fn().mockResolvedValue({ ok: true, status: 200 });
    vi.stubGlobal("fetch", fetch);
    const result = await host.serveNode({ env: {}, cron, listen: false, lockMode: "process" });
    await callbacks[0]();
    expect(fetch).toHaveBeenCalledWith("http://localhost:3000/api/cron/nightly-report", {
      method: "GET",
      headers: {},
      redirect: "manual",
      signal: expect.any(AbortSignal),
    });
    await result.stop();
  });

  it("reports bridge HTTP failures through the scheduler and releases its lock", async () => {
    const { host } = hostFixture();
    const { cron, callbacks } = cronFixture();
    const lock = lockFixture();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false, status: 502 }));
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const result = await host.serveNode({ env, cron, listen: false, advisoryLock: lock });
    await callbacks[0]();
    expect(error).toHaveBeenCalledExactlyOnceWith('[node-scheduler] job "nightly-report" failed',
      new Error('node scheduler compatibility bridge for "nightly-report" returned HTTP 502'));
    expect(lock.release).toHaveBeenCalledWith("nightly-report");
    await result.stop();
  });

  it("refuses 3xx bridge redirects without following and cancels the response body", async () => {
    const { host } = hostFixture();
    const { cron, callbacks } = cronFixture();
    const lock = lockFixture();
    const cancel = vi.fn().mockResolvedValue(undefined);
    const fetch = vi.fn().mockResolvedValue({ ok: false, status: 302, body: { cancel } });
    vi.stubGlobal("fetch", fetch);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const result = await host.serveNode({ env, cron, listen: false, advisoryLock: lock });
    await callbacks[0]();
    expect(fetch).toHaveBeenCalledWith(
      "https://example.test/api/cron/nightly-report",
      expect.objectContaining({ redirect: "manual", signal: expect.any(AbortSignal) }),
    );
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalledExactlyOnceWith(
      '[node-scheduler] job "nightly-report" failed',
      new Error('node scheduler compatibility bridge for "nightly-report" returned HTTP 302'),
    );
    expect(lock.release).toHaveBeenCalledWith("nightly-report");
    await result.stop();
  });

  it("cancels the bridge response body on 200 OK", async () => {
    const { host } = hostFixture();
    const { cron, callbacks } = cronFixture();
    const cancel = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true, status: 200, body: { cancel } }));
    const result = await host.serveNode({ env, cron, listen: false, advisoryLock: lockFixture() });
    await callbacks[0]();
    expect(cancel).toHaveBeenCalledTimes(1);
    await result.stop();
  });

  it("aborts a stalled bridge request after the default 60-second timeout", async () => {
    vi.useFakeTimers();
    try {
      const { host } = hostFixture();
      const { cron, callbacks } = cronFixture();
      const lock = lockFixture();
      const fetch = vi.fn((_url: string, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason ?? new Error("aborted")), { once: true });
        }),
      );
      vi.stubGlobal("fetch", fetch);
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      const result = await host.serveNode({ env, cron, listen: false, advisoryLock: lock });
      const running = callbacks[0]();
      await vi.advanceTimersByTimeAsync(60_000);
      await running;
      expect(error).toHaveBeenCalledTimes(1);
      expect(error.mock.calls[0]?.[0]).toBe('[node-scheduler] job "nightly-report" failed');
      expect(lock.release).toHaveBeenCalledWith("nightly-report");
      await result.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("uses the environment lock by default and gives an explicit lock precedence", async () => {
    const environmentLock = lockFixture();
    vi.mocked(createEnvAdvisoryLock).mockReturnValueOnce(environmentLock);
    const first = hostFixture();
    const firstCron = cronFixture();
    const configured = { ...env, DATABASE_URL: "postgres://localhost/runtime" };
    const direct = vi.fn();
    const result = await first.host.serveNode({ env: configured, cron: firstCron.cron, listen: false, scheduledJobHandlers: { "nightly-report": direct } });
    expect(createEnvAdvisoryLock).toHaveBeenCalledExactlyOnceWith(configured);
    await firstCron.callbacks[0]();
    expect(environmentLock.tryAcquire).toHaveBeenCalledWith("nightly-report");
    expect(environmentLock.release).toHaveBeenCalledWith("nightly-report");
    await result.stop();
    expect(environmentLock.close).toHaveBeenCalledTimes(1);

    const explicit = lockFixture();
    explicit.tryAcquire.mockResolvedValue(false);
    const secondCron = cronFixture();
    const second = await hostFixture().host.serveNode({ env: configured, cron: secondCron.cron, listen: false, advisoryLock: explicit, scheduledJobHandlers: { "nightly-report": direct } });
    await secondCron.callbacks[0]();
    expect(createEnvAdvisoryLock).toHaveBeenCalledTimes(1);
    expect(explicit.tryAcquire).toHaveBeenCalledWith("nightly-report");
    expect(direct).toHaveBeenCalledTimes(1);
    expect(explicit.release).not.toHaveBeenCalled();
    await second.stop();
    expect(explicit.close).toHaveBeenCalledTimes(1);
  });

  it("runs one overlapping replica and permits a later invocation after release", async () => {
    const held = new Set<string>();
    const lock: AdvisoryLock = {
      durability: "cluster",
      async tryAcquire(id) { if (held.has(id)) return false; held.add(id); return true; },
      async release(id) { held.delete(id); }, async close() {},
    };
    let finish!: () => void;
    let entered!: () => void;
    const pending = new Promise<void>((resolvePending) => { finish = resolvePending; });
    const started = new Promise<void>((resolveStarted) => { entered = resolveStarted; });
    const direct = vi.fn(async () => { entered(); await pending; });
    const { cron, callbacks } = cronFixture();
    const options = { env, cron, listen: false, advisoryLock: lock, schedulerJobs: [jobs[0]], scheduledJobHandlers: { "nightly-report": direct } };
    const first = await hostFixture().host.serveNode(options);
    const second = await hostFixture().host.serveNode(options);
    const running = callbacks[0]();
    await started;
    await callbacks[1]();
    expect(direct).toHaveBeenCalledTimes(1);
    finish();
    await running;
    await callbacks[1]();
    expect(direct).toHaveBeenCalledTimes(2);
    await Promise.all([first.stop(), second.stop()]);
  });
});

describe("host shutdown", () => {
  it("keeps the local HTTP bridge available for a callback admitted before stop while acquiring its lock", async () => {
    const { host, deps } = hostFixture();
    const { cron, callbacks, stops } = cronFixture();
    const lock = lockFixture();
    let enter!: () => void;
    let acquire!: (acquired: boolean) => void;
    const entered = new Promise<void>((resolve) => { enter = resolve; });
    const pending = new Promise<boolean>((resolve) => { acquire = resolve; });
    lock.tryAcquire.mockImplementation(async () => { enter(); return pending; });
    const endpoint = vi.fn((req: HttpRequest, res: HttpResponse) => {
      expect(req.method).toBe("GET");
      expect(req.headers.authorization).toBe(`Bearer ${env.CRON_SECRET}`);
      res.status(200).json({ ok: true });
    });
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const runtime = createNodeHttpRuntime({
      routes: [], dispatch: vi.fn(),
      security: { globalHeaders: [], assetCachePrefixes: [], noindexFamilies: [], noindexExacts: [], isProductionHost: () => false },
      scheduledEntrypoint: (jobId) => jobId === jobs[0].jobId ? async () => ({ default: endpoint }) : null,
    });
    // Bind an ephemeral listener before composition so APP_BASE_URL names this exact runtime.
    await runtime.listen!({ port: 0, host: "127.0.0.1" });
    const address = runtime.server!.address();
    if (!address || typeof address === "string") throw new Error("missing bridge listener address");
    deps.createHttpRuntime.mockReturnValue(runtime);
    const result = await host.serveNode({
      env: { ...env, APP_BASE_URL: `http://127.0.0.1:${address.port}` },
      cron, listen: false, advisoryLock: lock, schedulerJobs: [jobs[0]],
    });
    const running = callbacks[0]();
    await entered;
    const stopping = result.stop();
    const completed = Promise.allSettled([running, stopping]);
    try {
      expect(result.stop()).toBe(stopping);
      expect(stops[0]).toHaveBeenCalledTimes(1);
      const listeningDuringAcquisition = runtime.server!.listening;
      expect(lock.close).not.toHaveBeenCalled();
      await callbacks[0]();
      expect(lock.tryAcquire).toHaveBeenCalledTimes(1);
      acquire(true);
      await Promise.all([running, stopping]);
      expect(endpoint).toHaveBeenCalledTimes(1);
      expect(errors).not.toHaveBeenCalled();
      expect(listeningDuringAcquisition).toBe(true);
      expect(runtime.server!.listening).toBe(false);
      expect(lock.release).toHaveBeenCalledExactlyOnceWith(jobs[0].jobId);
      expect(lock.close).toHaveBeenCalledTimes(1);
      expect(lock.release.mock.invocationCallOrder[0]).toBeLessThan(lock.close.mock.invocationCallOrder[0]);
    } finally {
      acquire(true);
      await completed;
      await result.stop();
    }
  });

  it("keeps its lock session until an admitted callback has released its job", async () => {
    const { host } = hostFixture();
    const { cron, callbacks, stops } = cronFixture();
    const lock = lockFixture();
    let enter!: () => void;
    let finish!: () => void;
    const entered = new Promise<void>((resolve) => { enter = resolve; });
    const pending = new Promise<void>((resolve) => { finish = resolve; });
    const result = await host.serveNode({
      env, cron, listen: false, advisoryLock: lock, schedulerJobs: [jobs[0]],
      scheduledJobHandlers: { "nightly-report": async () => { enter(); await pending; } },
    });
    const running = callbacks[0]();
    await entered;
    const stopping = result.stop();
    try {
      expect(result.stop()).toBe(stopping);
      await Promise.resolve();
      expect(stops[0]).toHaveBeenCalledTimes(1);
      expect(lock.close).not.toHaveBeenCalled();
      finish();
      await Promise.all([running, stopping]);
      expect(lock.release).toHaveBeenCalledExactlyOnceWith("nightly-report");
      expect(lock.close).toHaveBeenCalledTimes(1);
      expect(lock.release.mock.invocationCallOrder[0]).toBeLessThan(lock.close.mock.invocationCallOrder[0]);
    } finally {
      finish();
      await Promise.allSettled([running, stopping]);
    }
  });

  it("attempts listener and lock cleanup after an admitted callback's unlock fails", async () => {
    const { host, runtime } = hostFixture();
    const { cron, callbacks } = cronFixture();
    const lock = lockFixture();
    const failure = new Error("unlock failed");
    lock.release.mockRejectedValue(failure);
    let enter!: () => void;
    let finish!: () => void;
    const entered = new Promise<void>((resolve) => { enter = resolve; });
    const pending = new Promise<void>((resolve) => { finish = resolve; });
    const close = vi.fn((done: (error?: Error) => void) => { done(); });
    Object.assign(runtime, { server: { close } });
    const result = await host.serveNode({
      env, cron, listen: false, advisoryLock: lock, schedulerJobs: [jobs[0]],
      scheduledJobHandlers: { "nightly-report": async () => { enter(); await pending; } },
    });
    const running = callbacks[0]();
    const joined = Promise.allSettled([running]);
    await entered;
    const stopping = result.stop();
    const rejected = expect(stopping).rejects.toMatchObject({ message: "node_host_shutdown_failed", errors: [failure] });
    try {
      expect(close).not.toHaveBeenCalled();
      expect(lock.close).not.toHaveBeenCalled();
      finish();
      await expect(running).rejects.toBe(failure);
      await rejected;
      expect(close).toHaveBeenCalledTimes(1);
      expect(lock.close).toHaveBeenCalledTimes(1);
      expect(result.stop()).toBe(stopping);
    } finally {
      finish();
      await Promise.all([joined, rejected]);
    }
  });

  it("caches shutdown and stops all timers, the lock and the listener once", async () => {
    const { host, runtime } = hostFixture();
    const { cron, stops } = cronFixture();
    const lock = lockFixture();
    const server = { listening: true, close: vi.fn((done: (error?: Error) => void) => { server.listening = false; done(); }) };
    Object.assign(runtime, { server });
    const result = await host.serveNode({ env, cron, advisoryLock: lock, port: 0 });
    const stopping = result.stop();
    expect(result.stop()).toBe(stopping);
    await stopping;
    await result.stop();
    for (const stop of stops) expect(stop).toHaveBeenCalledTimes(1);
    expect(lock.close).toHaveBeenCalledTimes(1);
    expect(server.close).toHaveBeenCalledTimes(1);
    expect(server.listening).toBe(false);
  });

  it("closes the listener despite lock failure and rethrows the cached aggregate", async () => {
    const { host, runtime } = hostFixture();
    const { cron, stops } = cronFixture();
    const lock = lockFixture();
    const failure = new Error("lock close failed");
    lock.close.mockRejectedValue(failure);
    const server = { listening: true, close: vi.fn((done: (error?: Error) => void) => { server.listening = false; done(); }) };
    Object.assign(runtime, { server });
    const result = await host.serveNode({ env, cron, advisoryLock: lock, port: 0 });
    const stopping = result.stop();
    await expect(stopping).rejects.toMatchObject({ message: "node_host_shutdown_failed", errors: [failure] });
    expect(server.listening).toBe(false);
    expect(result.stop()).toBe(stopping);
    await expect(result.stop()).rejects.toBeInstanceOf(AggregateError);
    expect(lock.close).toHaveBeenCalledTimes(1);
    expect(server.close).toHaveBeenCalledTimes(1);
    for (const stop of stops) expect(stop).toHaveBeenCalledTimes(1);
  });

  it("aggregates timer, lock and listener failures while attempting every shutdown phase", async () => {
    const { host, runtime } = hostFixture();
    const { cron, stops } = cronFixture();
    const lock = lockFixture();
    const timerFailure = new Error("timer close failed");
    const lockFailure = new Error("lock close failed");
    const listenerFailure = new Error("listener close failed");
    lock.close.mockRejectedValue(lockFailure);
    const close = vi.fn((done: (error?: Error) => void) => { done(listenerFailure); });
    Object.assign(runtime, { server: { close } });
    const result = await host.serveNode({ env, cron, advisoryLock: lock, listen: false, schedulerJobs: [jobs[0]] });
    stops[0].mockImplementation(() => { throw timerFailure; });
    await expect(result.stop()).rejects.toMatchObject({ message: "node_host_shutdown_failed", errors: [timerFailure, lockFailure, listenerFailure] });
    expect(close).toHaveBeenCalledTimes(1);
    expect(lock.close).toHaveBeenCalledTimes(1);
    expect(stops[0]).toHaveBeenCalledTimes(1);
  });
});

describe("host static reader wiring", () => {
  function staticHost() {
    const fixture = hostFixture();
    fixture.deps.createHttpRuntime.mockImplementation(({ staticReader }) => createNodeHttpRuntime({
      routes: [], dispatch: vi.fn(), staticReader,
      security: { globalHeaders: [], assetCachePrefixes: ["/assets/"], noindexFamilies: [], noindexExacts: [], isProductionHost: () => false },
      entrypoints: { cspReport: async () => ({ default: vi.fn() }), bffRouter: async () => ({ default: vi.fn() }) },
      routing: { legacyRedirects: [], ssgPaths: ["/pages/reference"], csrFallback: { exactPaths: [], routeFamilies: ["/workspace"] } },
    }));
    return fixture;
  }

  async function get(runtime: HttpRuntimePort, path: string) {
    const stream = new PassThrough();
    const req = stream as unknown as HttpRequest;
    req.method = "GET"; req.url = path; req.headers = { host: "example.test" }; stream.end();
    const headers = new Map<string, unknown>();
    const res = {
      statusCode: 200, headersSent: false, writableEnded: false, body: "",
      setHeader(key: string, value: unknown) { headers.set(key.toLowerCase(), value); },
      getHeader(key: string) { return headers.get(key.toLowerCase()); },
      hasHeader(key: string) { return headers.has(key.toLowerCase()); },
      end(body?: unknown) { res.body += body === undefined ? "" : String(body); res.writableEnded = true; res.headersSent = true; },
    };
    await runtime.handle(req, decorateResponse(res as unknown as Parameters<typeof decorateResponse>[0]) as HttpResponse);
    return res;
  }

  it("provides a traversal-safe reader for the explicit dist directory", async () => {
    const { host, deps } = hostFixture();
    const root = resolve(process.cwd(), "synthetic-dist");
    files.set(resolve(root, "index.html"), "<root/>");
    files.set(resolve(root, "app.js"), "globalThis.ready = true");
    files.set(resolve(root, "../outside.txt"), "outside");
    const result = await host.serveNode({ env, listen: false, distDir: root });
    const reader = deps.createHttpRuntime.mock.calls[0][0].staticReader;
    const asset = await reader.read("/app.js");
    expect(asset?.body.toString()).toBe("globalThis.ready = true");
    expect(asset?.contentType).toBe("text/javascript; charset=utf-8");
    expect((await reader.readIndex()).body.toString()).toBe("<root/>");
    expect(await reader.read("/../outside.txt")).toBeNull();
    expect(await reader.read("/missing.js")).toBeNull();
    await result.stop();
  });

  it("serves distinct documents, client fallback and assets from the default dist root", async () => {
    const root = resolve(process.cwd(), "dist");
    for (const [path, body] of Object.entries({ "index.html": "<root/>", "pages/reference/index.html": "<reference/>", "spa-fallback.html": "<client/>", "assets/app.js": "globalThis.ready = true" })) files.set(resolve(root, path), body);
    const { host } = staticHost();
    const result = await host.serveNode({ env, listen: false });
    expect((await get(result.httpRuntime, "/")).body).toBe("<root/>");
    expect((await get(result.httpRuntime, "/pages/reference")).body).toBe("<reference/>");
    expect((await get(result.httpRuntime, "/workspace/entries")).body).toBe("<client/>");
    expect((await get(result.httpRuntime, "/assets/app.js")).body).toBe("globalThis.ready = true");
    expect((await get(result.httpRuntime, "/assets/missing.js")).statusCode).toBe(404);
    expect((await get(result.httpRuntime, "/unknown-page")).statusCode).toBe(404);
    await result.stop();
  });

  it("uses the root index for client fallback when no separate fallback document exists", async () => {
    files.set(resolve(process.cwd(), "dist/index.html"), "<client-root/>");
    const { host } = staticHost();
    const result = await host.serveNode({ env, listen: false });
    expect((await get(result.httpRuntime, "/workspace/entries")).body).toBe("<client-root/>");
    await result.stop();
  });
});

describe("scheduler profile hooks", () => {
  it("projects the declared jobs, layers profile bindings last and validates before and during registration", async () => {
    const { host, deps } = hostFixture();
    const { cron } = cronFixture();
    const lock = lockFixture();
    const events: string[] = [];
    const overrideBinding = vi.fn();
    const profileBinding = vi.fn();
    deps.scheduledJobHandlers.mockReturnValue({ "nightly-report": vi.fn() });
    const profile = {
      projectJobs: vi.fn((_env: unknown, declared: readonly (typeof jobs)[number][]) => {
        events.push("project");
        return [{ ...declared[1]!, schedule: "* * * * *" }];
      }),
      handlers: vi.fn(() => { events.push("handlers"); return { "queue-drain": profileBinding }; }),
      validateSchedule: vi.fn(() => { events.push("validateSchedule"); }),
      validateJob: vi.fn(() => { events.push("validateJob"); }),
    };
    deps.admitHost.mockImplementation(async () => { events.push("admit"); });
    cron.schedule.mockImplementation(() => { events.push("schedule"); return { stop: vi.fn() }; });

    const result = await host.serveNode({
      env, cron, listen: false, advisoryLock: lock, schedulerProfile: profile,
      scheduledJobHandlers: { "queue-drain": overrideBinding },
    });

    expect(profile.projectJobs).toHaveBeenCalledWith(env, jobs);
    expect(result.registeredJobs).toEqual(["queue-drain"]);
    expect(cron.schedule).toHaveBeenCalledWith("* * * * *", expect.any(Function), { timezone: "UTC" });
    expect(deps.admitHost).toHaveBeenCalledWith(env, expect.objectContaining({
      nodeJobs: [{ ...jobs[1], schedule: "* * * * *" }],
      nodeJobHandlers: expect.objectContaining({ "queue-drain": profileBinding }),
    }));
    expect(profile.validateSchedule).toHaveBeenCalledWith({
      lock, jobs: [{ ...jobs[1], schedule: "* * * * *" }], overrides: { "queue-drain": overrideBinding },
    });
    expect(profile.validateJob).toHaveBeenCalledWith({ ...jobs[1], schedule: "* * * * *" }, profileBinding);
    expect(events).toEqual(["project", "handlers", "admit", "validateSchedule", "validateJob", "schedule"]);
  });

  it("stops the boot when a profile hook refuses, before that job is registered", async () => {
    const { host } = hostFixture();
    const { cron } = cronFixture();
    const refusal = new Error("profile_refused");
    const profile = {
      projectJobs: (_env: unknown, declared: readonly (typeof jobs)[number][]) => [...declared],
      validateJob: vi.fn((job: (typeof jobs)[number]) => { if (job.jobId === "queue-drain") throw refusal; }),
    };
    await expect(host.serveNode({ env, cron, listen: false, advisoryLock: lockFixture(), schedulerProfile: profile }))
      .rejects.toBe(refusal);
    expect(cron.schedule).toHaveBeenCalledTimes(1);

    const lockRefusal = new Error("profile_lock_refused");
    const fresh = hostFixture();
    const second = cronFixture();
    await expect(fresh.host.serveNode({
      env, cron: second.cron, listen: false, advisoryLock: lockFixture(),
      schedulerProfile: { projectJobs: (_env, declared) => [...declared], validateSchedule: () => { throw lockRefusal; } },
    })).rejects.toBe(lockRefusal);
    expect(second.cron.schedule).not.toHaveBeenCalled();
  });

  it("does not call registration hooks when the host runs no scheduler", async () => {
    const { host } = hostFixture();
    const profile = { projectJobs: vi.fn((_env: unknown, declared: readonly (typeof jobs)[number][]) => [...declared]), validateSchedule: vi.fn(), validateJob: vi.fn() };
    await host.serveNode({ env, listen: false, schedulerProfile: profile });
    expect(profile.projectJobs).toHaveBeenCalledOnce();
    expect(profile.validateSchedule).not.toHaveBeenCalled();
    expect(profile.validateJob).not.toHaveBeenCalled();
  });
});

describe("registry jobs on the Node host", () => {
  const summary = { checked: 1, updated: 1, failures: 0, skipped: false };

  it("registers registry jobs after the declared ones and runs them in-process without HTTP or a secret", async () => {
    const { deps } = hostFixture();
    const { cron, callbacks } = cronFixture();
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const run = vi.fn(async () => summary);
    const registry = [{ id: "ledger-sweep", schedule: "*/5 * * * *", run }];
    const scheduledJobs = vi.fn(() => registry);
    const result = await createNodeHost({ ...deps, scheduledJobs }).serveNode({
      env, cron, listen: false, advisoryLock: lockFixture(),
    });
    expect(scheduledJobs).toHaveBeenCalledExactlyOnceWith(env, deps.composeBundle.mock.results.at(-1)!.value.ports);
    expect(result.registeredJobs).toEqual(["nightly-report", "queue-drain", "ledger-sweep"]);
    expect(cron.schedule).toHaveBeenLastCalledWith("*/5 * * * *", expect.any(Function), { timezone: "UTC" });
    await callbacks[2]!();
    expect(run).toHaveBeenCalledExactlyOnceWith({
      invocation: { triggerKind: "scheduler", invocationSource: "node_cron" }, signal: undefined,
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("claims the lease for a leased registry job through the deployment's lease port", async () => {
    const { deps } = hostFixture();
    const { cron, callbacks } = cronFixture();
    const lease = {
      claimJobRun: vi.fn(async () => ({ acquired: false, runId: null, reason: "lease_held" })),
      finishJobRun: vi.fn(async () => true),
    };
    const jobLease = vi.fn(() => lease);
    const run = vi.fn(async () => summary);
    await createNodeHost({
      ...deps, loadSchedulerJobs: () => [], jobLease,
      scheduledJobs: () => [{ id: "ledger-sweep", schedule: "* * * * *", lease: { seconds: 90 }, run }],
    }).serveNode({ env, cron, listen: false, advisoryLock: lockFixture() });
    await callbacks[0]!();
    expect(jobLease).toHaveBeenCalledExactlyOnceWith(env);
    expect(lease.claimJobRun).toHaveBeenCalledExactlyOnceWith(
      "ledger-sweep", { triggerKind: "scheduler", invocationSource: "node_cron" }, 90,
    );
    expect(run).not.toHaveBeenCalled();
  });

  it("refuses a registry job whose id is also a path-declared job, before admission", async () => {
    const { deps } = hostFixture();
    const { cron } = cronFixture();
    await expect(createNodeHost({
      ...deps, scheduledJobs: () => [{ id: "queue-drain", schedule: "* * * * *", run: vi.fn() }],
    }).serveNode({ env, cron, listen: false, advisoryLock: lockFixture() })).rejects.toThrow("scheduled_job_declared_twice:queue-drain");
    expect(deps.admitHost).not.toHaveBeenCalled();
  });

  it("hands admission the registry jobs only when the host runs timers", async () => {
    const registry = [{ id: "ledger-sweep", schedule: "* * * * *", run: vi.fn() }];
    const timed = hostFixture();
    await createNodeHost({ ...timed.deps, scheduledJobs: () => registry }).serveNode({
      env, cron: cronFixture().cron, listen: false, advisoryLock: lockFixture(),
    });
    expect(timed.deps.admitHost).toHaveBeenCalledWith(env, expect.objectContaining({ scheduledJobs: registry }));
    const untimed = hostFixture();
    untimed.runtime.listen.mockResolvedValue(undefined);
    await createNodeHost({ ...untimed.deps, scheduledJobs: () => registry }).serveNode({ env, port: 0 });
    expect(untimed.deps.admitHost).toHaveBeenCalledWith(env, expect.objectContaining({ scheduledJobs: [], nodeJobs: [] }));
  });
});

describe("capability readiness at the boot gate", () => {
  it("refuses Node scheduling without DATABASE_URL before any lock, admission or timer exists", async () => {
    const { host, deps } = hostFixture();
    const { cron } = cronFixture();
    await expect(host.serveNode({ env: { ...env, DATABASE_URL: "" }, cron, listen: false }))
      .rejects.toThrow('[serve.node] bundle "node-supabase" not ready: OPENLUP_E_ENV_MISSING: DATABASE_URL (scheduler lock)');
    expect(createEnvAdvisoryLock).not.toHaveBeenCalled();
    expect(deps.admitHost).not.toHaveBeenCalled();
    expect(cron.schedule).not.toHaveBeenCalled();
  });

  it("refuses an unknown PLATFORM_BUNDLE at the boot gate", () => {
    expect(() => hostFixture().host.assertBundleReady({ ...env, PLATFORM_BUNDLE: "edge-cluster" }))
      .toThrow('not ready: unknown PLATFORM_BUNDLE "edge-cluster"');
  });

  it("registers jobs and honors a process lock in explicit process mode", async () => {
    const { host, bundle } = hostFixture();
    bundle.descriptor = { ...bundle.descriptor, readReadiness: () => ({ ok: true }) };
    const { cron, callbacks } = cronFixture();
    const advisoryLock = { ...lockFixture(), durability: "process" as const };
    advisoryLock.tryAcquire.mockResolvedValueOnce(false);
    const run = vi.fn();
    const result = await host.serveNode({
      env, cron, listen: false, advisoryLock, lockMode: "process", scheduledJobHandlers: { "nightly-report": run },
    });
    expect(result.registeredJobs).toEqual(jobs.map(({ jobId }) => jobId));
    expect(cron.schedule.mock.calls.map(([expression]) => expression)).toEqual(jobs.map(({ schedule }) => schedule));

    await callbacks[0]();
    expect(advisoryLock.tryAcquire).toHaveBeenCalledExactlyOnceWith("nightly-report");
    expect(run).not.toHaveBeenCalled();
    expect(advisoryLock.release).not.toHaveBeenCalled();

    await callbacks[0]();
    expect(run).toHaveBeenCalledExactlyOnceWith({ jobId: "nightly-report", invocationSource: "node_cron" });
    expect(advisoryLock.release).toHaveBeenCalledExactlyOnceWith("nightly-report");
    await result.stop();
  });

  it("registers and runs jobs with no resolved lock in explicit process mode", async () => {
    const { host, bundle } = hostFixture();
    bundle.descriptor = { ...bundle.descriptor, readReadiness: () => ({ ok: true }) };
    const { cron, callbacks } = cronFixture();
    const run = vi.fn();
    const result = await host.serveNode({
      env: {}, cron, listen: false, lockMode: "process", scheduledJobHandlers: { "nightly-report": run },
    });
    expect(result.registeredJobs).toEqual(jobs.map(({ jobId }) => jobId));
    expect(cron.schedule.mock.calls.map(([expression]) => expression)).toEqual(jobs.map(({ schedule }) => schedule));
    await callbacks[0]();
    expect(run).toHaveBeenCalledExactlyOnceWith({ jobId: "nightly-report", invocationSource: "node_cron" });
    await result.stop();
  });

  it("honors explicit timezone override while defaulting createNodeHost to UTC", async () => {
    const { host } = hostFixture();
    const { cron } = cronFixture();
    const result = await host.serveNode({ env, cron, listen: false, advisoryLock: lockFixture(), timezone: "Etc/UTC" });
    expect(cron.schedule).toHaveBeenCalledWith("0 6 * * *", expect.any(Function), { timezone: "Etc/UTC" });
    await result.stop();
  });
});
