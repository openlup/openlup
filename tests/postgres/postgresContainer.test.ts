import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { imageReference, readCiImage } from "../../scripts/ci-image-pull.mjs";

const mocks = vi.hoisted(() => ({ port: 15432, exec: vi.fn(), pull: vi.fn(), resolve: vi.fn(), realPg: false, connect: vi.fn(), query: vi.fn(), release: vi.fn(), end: vi.fn(), configs: [] as import("pg").PoolConfig[] }));
vi.mock("pg", async importOriginal => {
  const actual = await importOriginal<typeof import("pg")>();
  return {
    default: undefined,
    Pool: function (config: import("pg").PoolConfig) {
      if (mocks.realPg) return new actual.Pool(config);
      mocks.configs.push(config);
      return {
        on() {},
        connect() { return mocks.connect(); },
        end() { return mocks.end(); },
      };
    },
  };
});
vi.mock("node:child_process", async () => {
  const { promisify } = await import("node:util");
  return { execFile: Object.assign(vi.fn(), { [promisify.custom]: mocks.exec }) };
});
vi.mock("../../scripts/ci-image-pull.mjs", async importOriginal => ({
  ...await importOriginal<typeof import("../../scripts/ci-image-pull.mjs")>(),
  pullWithRetry: mocks.pull, resolvePinnedImage: mocks.resolve,
}));
vi.mock("node:net", () => ({
  createServer: () => ({
    once: vi.fn(), listen(_port: number, _host: string, ready: () => void) { ready(); },
    address: () => ({ port: mocks.port }), close(done: () => void) { done(); },
  }),
}));

const spec = { name: "offline-postgres", password: "disposable" };
const pin = readCiImage("test-postgres");
beforeEach(() => {
  vi.resetModules();
  mocks.port = 15432;
  mocks.configs.length = 0;
  mocks.realPg = false;
  mocks.release.mockReset();
  mocks.query.mockReset().mockResolvedValue({ rows: [] });
  mocks.connect.mockReset().mockImplementation(async () => ({ query: mocks.query, release: mocks.release }));
  mocks.end.mockReset().mockResolvedValue(undefined);
  mocks.exec.mockReset().mockResolvedValue({ stdout: "" });
  mocks.pull.mockReset().mockResolvedValue(imageReference(pin, pin.sources[1]));
  mocks.resolve.mockReset().mockResolvedValue(imageReference(pin));
});

describe("PostgreSQL container pinned image adoption", () => {
  it("uses the JSON default and pulls once before container creation with --pull=never", async () => {
    const { DEFAULT_FAST_TMPFS_SIZE_MB, FAST_POSTGRES_SERVER_FLAGS, defaultPostgresImage, runPostgresContainer } = await import("../helpers/postgresContainer.js");
    expect(defaultPostgresImage).toBe(`postgres:${pin.tag}@${pin.digest}`);
    await Promise.all([runPostgresContainer(spec), runPostgresContainer({ ...spec, name: "second" })]);
    expect(mocks.pull).toHaveBeenCalledExactlyOnceWith(pin);
    expect(mocks.pull.mock.invocationCallOrder[0]).toBeLessThan(mocks.exec.mock.invocationCallOrder[0]);
    const runs = mocks.exec.mock.calls.filter(([, args]) => args[0] === "run");
    expect(runs).toHaveLength(2);
    for (const [, args] of runs) {
      expect(args).toContain("--pull=never");
      expect(args.slice(args.indexOf("--tmpfs"), args.indexOf("--tmpfs") + 2)).toEqual([
        "--tmpfs", `/var/lib/postgresql/data:rw,noexec,nosuid,size=${DEFAULT_FAST_TMPFS_SIZE_MB}m`,
      ]);
      const imageIndex = args.indexOf(imageReference(pin, pin.sources[1]));
      expect(imageIndex).toBeGreaterThan(0);
      expect(args.slice(imageIndex + 1)).toEqual(["postgres", ...FAST_POSTGRES_SERVER_FLAGS]);
    }
  });
  it("preserves explicit unpinned/unknown image behaviour", async () => {
    const { FAST_POSTGRES_SERVER_FLAGS, runPostgresContainer } = await import("../helpers/postgresContainer.js");
    for (const image of ["postgres:16", "custom/postgres:17"]) {
      await runPostgresContainer({ ...spec, image });
      const args = mocks.exec.mock.calls.at(-1)![1] as string[];
      const imageIndex = args.indexOf(image);
      expect(imageIndex).toBeGreaterThan(0);
      expect(args.slice(imageIndex + 1)).toEqual(["postgres", ...FAST_POSTGRES_SERVER_FLAGS]);
      expect(args).not.toContain("--pull=never");
    }
    expect(mocks.pull).not.toHaveBeenCalled();
  });
  it("supports durability='default', custom tmpfsSizeMb, caller postgres flags and refuses invalid tuning options", async () => {
    const { FAST_POSTGRES_SERVER_FLAGS, runPostgresContainer } = await import("../helpers/postgresContainer.js");
    await runPostgresContainer({ ...spec, durability: "default" });
    let args = mocks.exec.mock.calls.at(-1)![1] as string[];
    expect(args.slice(args.indexOf("--tmpfs"), args.indexOf("--tmpfs") + 2)).toEqual(["--tmpfs", "/var/lib/postgresql/data"]);
    expect(args.at(-1)).toBe(imageReference(pin, pin.sources[1]));

    await runPostgresContainer({ ...spec, tmpfsSizeMb: 256, command: ["postgres", "-c", "timezone=Etc/GMT-9", "-c", "shared_buffers=64MB"] });
    args = mocks.exec.mock.calls.at(-1)![1] as string[];
    expect(args.slice(args.indexOf("--tmpfs"), args.indexOf("--tmpfs") + 2)).toEqual(["--tmpfs", "/var/lib/postgresql/data:rw,noexec,nosuid,size=256m"]);
    const imageIndex = args.indexOf(imageReference(pin, pin.sources[1]));
    expect(args.slice(imageIndex + 1)).toEqual(["postgres", ...FAST_POSTGRES_SERVER_FLAGS, "-c", "timezone=Etc/GMT-9", "-c", "shared_buffers=64MB"]);

    await runPostgresContainer({ ...spec, command: ["-c", "timezone=UTC"] });
    args = mocks.exec.mock.calls.at(-1)![1] as string[];
    expect(args.slice(args.indexOf(imageReference(pin, pin.sources[1])) + 1)).toEqual(["postgres", ...FAST_POSTGRES_SERVER_FLAGS, "-c", "timezone=UTC"]);

    await runPostgresContainer({ ...spec, command: ["sleep", "30"] });
    args = mocks.exec.mock.calls.at(-1)![1] as string[];
    expect(args.slice(args.indexOf(imageReference(pin, pin.sources[1])) + 1)).toEqual(["sleep", "30"]);

    await expect(runPostgresContainer({ ...spec, tmpfsSizeMb: 32 })).rejects.toThrow("PostgreSQL tmpfsSizeMb must be an integer between 64 and 16384.");
    await expect(runPostgresContainer({ ...spec, tmpfsSizeMb: 256.5 })).rejects.toThrow("PostgreSQL tmpfsSizeMb must be an integer between 64 and 16384.");
    await expect(runPostgresContainer({ ...spec, durability: "unsafe" as "fast" })).rejects.toThrow("PostgreSQL durability must be 'fast' or 'default'.");
  });
  it("recognizes exact JSON pins passed explicitly and caches by exact input ref", async () => {
    const { defaultPostgresImage, runPostgresContainer } = await import("../helpers/postgresContainer.js");
    await runPostgresContainer({ ...spec, image: imageReference(pin) });
    await runPostgresContainer({ ...spec, image: defaultPostgresImage });
    await runPostgresContainer({ ...spec, image: imageReference(pin) });
    expect(mocks.resolve).toHaveBeenCalledTimes(2);
    expect(mocks.pull).not.toHaveBeenCalled();
  });
  it("places run options before the image and the entrypoint command after it", async () => {
    const { runPostgresContainer } = await import("../helpers/postgresContainer.js");
    await runPostgresContainer({ ...spec, runOptions: ["-v", "/staged:/work/debs:ro", "--entrypoint", "bash"], command: ["-c", "exec postgres", "label"] });
    const args = mocks.exec.mock.calls.at(-1)![1] as string[];
    const image = args.indexOf(imageReference(pin, pin.sources[1]));
    expect(args.slice(image + 1)).toEqual(["-c", "exec postgres", "label"]);
    expect(args.indexOf("--entrypoint")).toBeLessThan(image);
    expect(args.slice(args.indexOf("-v"), args.indexOf("-v") + 2)).toEqual(["-v", "/staged:/work/debs:ro"]);
    expect(args).toContain("--pull=never");
  });
  it("evicts a failed pull and never creates a container on failure", async () => {
    const { runPostgresContainer } = await import("../helpers/postgresContainer.js");
    const steps: string[] = [];
    const runStep = <T>(operation: string, work: () => Promise<T>) => {
      steps.push(operation);
      return work();
    };
    mocks.pull.mockRejectedValueOnce(new Error("pull refused"));
    await expect(runPostgresContainer(spec, runStep)).rejects.toThrow("pull refused");
    expect(mocks.exec).not.toHaveBeenCalled();
    expect(steps).toEqual(["acquire_image"]);
    await runPostgresContainer(spec, runStep);
    expect(steps).toEqual(["acquire_image", "acquire_image", "start_container"]);
    expect(mocks.pull).toHaveBeenCalledTimes(2);
  });
  it("does not multiply pulls when a port conflict retries docker run", async () => {
    const { runPostgresContainer } = await import("../helpers/postgresContainer.js");
    let failed = false;
    mocks.exec.mockImplementation(async (_command, args) => {
      if (args[0] === "run" && !failed) { failed = true; throw new Error("port is already allocated"); }
      return { stdout: "" };
    });
    await runPostgresContainer(spec);
    expect(mocks.pull).toHaveBeenCalledTimes(1);
    expect(mocks.exec.mock.calls.filter(([, args]) => args[0] === "run")).toHaveLength(2);
  });
});

afterEach(() => { vi.useRealTimers(); });

describe("PostgreSQL lifecycle deadlines and cleanup failures", () => {
  it("bounds Docker availability and refuses a stalled daemon", async () => {
    const { dockerAvailable } = await import("../helpers/postgresContainer.js");
    mocks.exec.mockRejectedValueOnce(new Error("daemon stalled"));
    expect(await dockerAvailable()).toBe(false);
    expect(mocks.exec).toHaveBeenCalledWith("docker", ["version", "--format", "{{.Server.Version}}"], { timeout: 5_000, killSignal: "SIGKILL" });
  });

  it("reports a start timeout, attempts cleanup and does not retry it as a bind conflict", async () => {
    const { runPostgresContainer } = await import("../helpers/postgresContainer.js");
    const failures: string[] = [];
    const runStep = async <T>(operation: string, work: () => Promise<T>) => {
      try { return await work(); }
      catch (error) { failures.push(operation); throw error; }
    };
    mocks.exec.mockImplementation(async (_command, args) => {
      if (args[0] === "run") throw new Error("killed: timeout");
      return { stdout: "" };
    });
    await expect(runPostgresContainer(spec, runStep)).rejects.toThrow(`PostgreSQL Docker start ${spec.name} failed`);
    expect(failures).toEqual(["start_container"]);
    expect(mocks.exec.mock.calls.filter(([, args]) => args[0] === "run")).toHaveLength(1);
    expect(mocks.exec.mock.calls.filter(([, args]) => args[0] === "rm")).toHaveLength(2);
    expect(mocks.exec.mock.calls.every(([, , options]) => options.timeout === 60_000 && options.killSignal === "SIGKILL")).toBe(true);
  });

  it("does not let delayed bind-conflict acquisition multiply the fixture startup budget", async () => {
    const { runPostgresContainer } = await import("../helpers/postgresContainer.js");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    let removals = 0;
    mocks.exec.mockImplementation(async (_command, args, options) => {
      if (args[0] === "run") {
        await new Promise(resolve => setTimeout(resolve, 44_000));
        throw new Error("port is already allocated");
      }
      removals += 1;
      if (removals === 1) return { stdout: "" };
      // Cleanup takes 44s; the next pre-removal must be stopped after the
      // two remaining seconds, rather than starting another 60s phase.
      const wait = Math.min(44_000, options.timeout);
      await new Promise(resolve => setTimeout(resolve, wait));
      if (wait < 44_000) throw new Error("killed: timeout");
      return { stdout: "" };
    });
    const result = expect(runPostgresContainer(spec)).rejects.toThrow(`PostgreSQL Docker remove ${spec.name} failed`);
    await vi.advanceTimersByTimeAsync(90_000);
    await result;
    expect(mocks.exec.mock.calls.filter(([, args]) => args[0] === "run")).toHaveLength(1);
    expect(mocks.exec.mock.calls.at(-1)![2].timeout).toBe(2_000);
  });

  it("does not hide a failed removal, while already absent containers are safe to remove", async () => {
    const { runPostgresContainer } = await import("../helpers/postgresContainer.js");
    const container = await runPostgresContainer(spec);
    mocks.exec.mockRejectedValueOnce(new Error("daemon unavailable"));
    await expect(container.remove()).rejects.toThrow(`PostgreSQL Docker remove ${spec.name} failed`);
    mocks.exec.mockRejectedValueOnce(Object.assign(new Error("missing"), { stderr: `Error response from daemon: No such container: ${spec.name}` }));
    await expect(container.remove()).resolves.toBeUndefined();
  });

  it("retains both start and cleanup failures", async () => {
    const { runPostgresContainer } = await import("../helpers/postgresContainer.js");
    let started = false;
    mocks.exec.mockImplementation(async (_command, args) => {
      if (args[0] === "run") { started = true; throw new Error("start failure"); }
      if (started) throw new Error("cleanup failure");
      return { stdout: "" };
    });
    await expect(runPostgresContainer(spec)).rejects.toMatchObject({
      message: `PostgreSQL start and cleanup failed for ${spec.name}`,
      errors: [expect.objectContaining({ cause: expect.objectContaining({ message: "start failure" }) }), expect.objectContaining({ cause: expect.objectContaining({ message: "cleanup failure" }) })],
    });
  });

  it("removes the container after pool shutdown fails and preserves both failures", async () => {
    const { closePostgres, runPostgresContainer } = await import("../helpers/postgresContainer.js");
    const container = await runPostgresContainer(spec);
    const end = vi.fn().mockRejectedValue(new Error("pool failed"));
    mocks.exec.mockRejectedValueOnce(new Error("removal failed"));
    await expect(closePostgres(container, { end, ended: false })).rejects.toMatchObject({
      message: "PostgreSQL cleanup failed",
      errors: [expect.objectContaining({ message: "pool failed" }), expect.objectContaining({ cause: expect.objectContaining({ message: "removal failed" }) })],
    });
    expect(mocks.exec.mock.calls.at(-1)![1]).toEqual(["rm", "-f", "-v", spec.name]);
  });

  it("removes the container when pool shutdown never settles, within the teardown hook", async () => {
    const { closePostgres, runPostgresContainer, postgresTeardownTimeoutMs } = await import("../helpers/postgresContainer.js");
    const container = await runPostgresContainer(spec);
    vi.useFakeTimers();
    const end = vi.fn(() => new Promise<void>(() => {}));
    const result = expect(closePostgres(container, { end, ended: false })).rejects.toMatchObject({
      errors: [expect.objectContaining({ message: "PostgreSQL pool/store shutdown exceeded 5000ms" })],
    });
    await vi.advanceTimersByTimeAsync(5_000);
    await result;
    expect(mocks.exec.mock.calls.at(-1)![1]).toEqual(["rm", "-f", "-v", spec.name]);
    expect(postgresTeardownTimeoutMs).toBeGreaterThan(5_000 + 60_000);
  });

  it("attempts every owned container removal after an adapter close rejects", async () => {
    const { closePostgres, runPostgresContainer } = await import("../helpers/postgresContainer.js");
    const containers = await Promise.all([runPostgresContainer(spec), runPostgresContainer({ ...spec, name: "sibling" })]);
    const adapter = vi.fn().mockRejectedValue(new Error("adapter pool failed"));
    const end = vi.fn().mockResolvedValue(undefined);
    mocks.exec.mockRejectedValueOnce(new Error("first removal failed"));
    await expect(closePostgres(containers, [{ end, ended: false }], [adapter])).rejects.toMatchObject({
      errors: [expect.objectContaining({ message: "adapter pool failed" }), expect.objectContaining({ cause: expect.objectContaining({ message: "first removal failed" }) })],
    });
    expect(end).toHaveBeenCalledTimes(1);
    expect(adapter).toHaveBeenCalledTimes(1);
    expect(mocks.exec.mock.calls.slice(-2).map(([, args]) => args)).toEqual([["rm", "-f", "-v", spec.name], ["rm", "-f", "-v", "sibling"]]);
  });

  it("bounds all adapter and fixture pool closes together and waits for every removal", async () => {
    const { closePostgres, runPostgresContainer } = await import("../helpers/postgresContainer.js");
    const containers = await Promise.all([runPostgresContainer(spec), runPostgresContainer({ ...spec, name: "sibling" })]);
    vi.useFakeTimers();
    const stalled = vi.fn(() => new Promise<void>(() => {}));
    const rejected = vi.fn().mockRejectedValue(new Error("other adapter failed"));
    const end = vi.fn().mockResolvedValue(undefined);
    // The first removal fails quickly; the sibling still has to finish removal.
    mocks.exec.mockImplementation(async (_command, args) => {
      if (args.at(-1) === spec.name) throw new Error("first removal failed");
      await new Promise(resolve => setTimeout(resolve, 1_000));
      return { stdout: "" };
    });
    let settled = false;
    const result = closePostgres(containers, { end, ended: false }, [stalled, rejected]);
    const assertion = expect(result).rejects.toMatchObject({ errors: [
      expect.objectContaining({ message: "other adapter failed" }),
      expect.objectContaining({ message: "PostgreSQL pool/store shutdown exceeded 5000ms" }),
      expect.objectContaining({ cause: expect.objectContaining({ message: "first removal failed" }) }),
    ] });
    void result.then(() => { settled = true; }, () => { settled = true; });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(end).toHaveBeenCalledTimes(1);
    expect(stalled).toHaveBeenCalledTimes(1);
    expect(rejected).toHaveBeenCalledTimes(1);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1_000);
    await assertion;
    expect(settled).toBe(true);
  });

  it("cleans partially initialized ownership lists without closing an already ended pool twice", async () => {
    const { closePostgres, runPostgresContainer } = await import("../helpers/postgresContainer.js");
    const container = await runPostgresContainer(spec);
    const ended = { ended: true, end: vi.fn() };
    await expect(closePostgres([undefined, container], [undefined, ended])).resolves.toBeUndefined();
    expect(ended.end).not.toHaveBeenCalled();
    expect(mocks.exec.mock.calls.at(-1)![1]).toEqual(["rm", "-f", "-v", spec.name]);
  });

  it("uses a wall-clock readiness deadline even when each connection stalls", async () => {
    const { waitForPostgresTcpReady } = await import("../helpers/postgresContainer.js");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    mocks.connect.mockImplementation(() => new Promise((_, reject) => setTimeout(() => reject(new Error("connect timeout")), mocks.configs.at(-1)!.connectionTimeoutMillis)));
    const result = waitForPostgresTcpReady("postgres://synthetic", { timeoutMs: 100, intervalMs: 20 });
    await vi.advanceTimersByTimeAsync(100);
    expect(await result).toBe(false);
    expect(mocks.connect.mock.calls.length).toBeLessThan(60);
    expect(mocks.end).toHaveBeenCalledTimes(mocks.connect.mock.calls.length);
  });

  it("reports a failed readiness probe to the caller and still closes its pool", async () => {
    const { waitForPostgresTcpReady } = await import("../helpers/postgresContainer.js");
    const failure = Object.assign(new Error("connection refused"), { code: "ECONNREFUSED" });
    const onProbeFailure = vi.fn();
    mocks.connect.mockRejectedValueOnce(failure);
    await expect(waitForPostgresTcpReady("postgres://synthetic", { attempts: 1, onProbeFailure })).resolves.toBe(false);
    expect(onProbeFailure).toHaveBeenCalledExactlyOnceWith(failure);
    expect(mocks.end).toHaveBeenCalledOnce();
  });

  it("bounds the readiness query and destroys the probe client before ending its pool", async () => {
    const { waitForPostgresTcpReady } = await import("../helpers/postgresContainer.js");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    mocks.query.mockImplementation(() => new Promise((_, reject) => setTimeout(() => reject(new Error("query timeout")), mocks.configs.at(-1)!.query_timeout!)));
    const result = waitForPostgresTcpReady("postgres://synthetic", { timeoutMs: 100, intervalMs: 20 });
    await vi.advanceTimersByTimeAsync(100);
    expect(await result).toBe(false);
    expect(mocks.release).toHaveBeenCalledWith(true);
    expect(mocks.release.mock.invocationCallOrder[0]).toBeLessThan(mocks.end.mock.invocationCallOrder[0]);
  });

  it("returns readiness only after the TCP query and always disposes the probe", async () => {
    const { waitForPostgresTcpReady } = await import("../helpers/postgresContainer.js");
    expect(await waitForPostgresTcpReady("postgres://synthetic")).toBe(true);
    expect(mocks.query).toHaveBeenCalledWith("SELECT 1");
    expect(mocks.release).toHaveBeenCalledExactlyOnceWith(true);
    expect(mocks.end).toHaveBeenCalledTimes(1);
  });
});

// Exercise pg's actual timeout and socket disposal, not just the mock transcript.
it.each(["handshake", "query"])("closes real TCP sockets when a peer stalls the %s", async phase => {
  const { createServer } = await vi.importActual<typeof import("node:net")>("node:net");
  const sockets = new Set<import("node:net").Socket>();
  let queries = 0;
  const server = createServer(socket => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    // Destroying the stalled probe can reset its peer while data is pending.
    // Keep that expected fixture event owned; other socket errors still fail.
    socket.on("error", (error: NodeJS.ErrnoException) => {
      if (error.code !== "ECONNRESET") throw error;
    });
    let authenticated = false;
    socket.on("data", data => {
      if (phase === "handshake") return;
      if (!authenticated) {
        authenticated = true;
        // AuthenticationOk followed by ReadyForQuery. Never answer SELECT 1.
        socket.write(Buffer.from([82, 0, 0, 0, 8, 0, 0, 0, 0, 90, 0, 0, 0, 5, 73]));
      } else if (data[0] === 81) queries += 1;
    });
  });
  try {
    await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
    const { port } = server.address() as import("node:net").AddressInfo;
    mocks.realPg = true;
    const { waitForPostgresTcpReady } = await import("../helpers/postgresContainer.js");
    const started = performance.now();
    expect(await waitForPostgresTcpReady(`postgres://fixture:fixture@127.0.0.1:${port}/fixture`, { timeoutMs: 200, intervalMs: 5 })).toBe(false);
    expect(performance.now() - started).toBeLessThan(2_000);
    if (phase === "query") expect(queries).toBeGreaterThan(0);
    await vi.waitFor(() => expect(sockets.size).toBe(0));
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});

describe("PostgreSQL owned Docker volume cleanup", () => {
  it.each([false, true])("leaves no owned container or volume after failedStart=%s", async failedStart => {
    const { execFile } = await vi.importActual<typeof import("node:child_process")>("node:child_process");
    const { promisify } = await import("node:util");
    const exec = promisify(execFile);
    const { createServer } = await vi.importActual<typeof import("node:net")>("node:net");
    const { randomUUID } = await import("node:crypto");
    const { runPostgresContainer } = await import("../helpers/postgresContainer.js");
    // Real Docker is mandatory for this lifecycle witness. Never compare global
    // volume counts: sibling suites can create resources at the same time.
    await exec("docker", ["version", "--format", "{{.Server.Version}}"]);
    const { pullWithRetry } = await vi.importActual<typeof import("../../scripts/ci-image-pull.mjs")>("../../scripts/ci-image-pull.mjs");
    const reference = await pullWithRetry(pin, {
      exec: async (args, timeout = 5_000) => (await exec("docker", args, { timeout })).stdout,
      sleep: ms => new Promise(resolve => setTimeout(resolve, ms)), now: () => performance.now(),
    });
    const image = (await exec("docker", ["image", "inspect", reference, "--format", "{{.Id}}"])).stdout.trim();
    const name = `openlup-volume-cleanup-${randomUUID()}`;
    const server = createServer();
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    mocks.port = (server.address() as import("node:net").AddressInfo).port;
    await new Promise<void>(resolve => server.close(() => resolve()));
    let blocker: string | undefined;
    const containers: string[] = [], volumes: string[] = [];
    mocks.exec.mockImplementation(async (command, args, options) => {
      if (args[0] !== "run") return exec(command, args, options);
      // An extra anonymous mount makes the -v cleanup assertion non-vacuous,
      // while the data mount separately proves prevention before startup.
      const imageIndex = args.indexOf(image);
      const actual = [...args.slice(0, imageIndex), "--mount", "type=volume,destination=/openlup-cleanup-witness", ...args.slice(imageIndex)];
      try { return await exec(command, actual, options); }
      finally {
        const { stdout } = await exec("docker", ["inspect", name]);
        const info = JSON.parse(stdout)[0];
        containers.push(info.Id);
        volumes.push(...info.Mounts.filter((mount: { Type: string }) => mount.Type === "volume").map((mount: { Name: string }) => mount.Name));
        expect(info.HostConfig.Tmpfs).toHaveProperty("/var/lib/postgresql/data");
        expect(info.Mounts.some((mount: { Type: string; Destination: string }) => mount.Type === "volume" && mount.Destination === "/var/lib/postgresql/data")).toBe(false);
      }
    });
    try {
      if (failedStart) {
        // Reserve in Docker itself: OrbStack can publish a port even while a
        // host-side Node listener holds that port.
        const { stdout } = await exec("docker", ["run", "-d", "--pull=never", "--name", `${name}-blocker`, "--tmpfs", "/var/lib/postgresql/data", "-p", "127.0.0.1::5432", "--entrypoint", "sleep", image, "120"]);
        blocker = stdout.trim();
        const binding = await exec("docker", ["port", blocker, "5432/tcp"]);
        mocks.port = Number(binding.stdout.trim().split(":").at(-1));
      }
      const pending = runPostgresContainer({ name, password: "disposable", image });
      if (failedStart) await expect(pending).rejects.toThrow("PostgreSQL Docker start");
      else await (await pending).remove();
      expect(containers).toHaveLength(failedStart ? 5 : 1);
      expect(volumes).toHaveLength(containers.length);
      for (const id of containers) {
        await expect(exec("docker", ["inspect", id])).rejects.toMatchObject({ stderr: expect.stringMatching(/No such (object|container)/i) });
      }
      for (const id of volumes) {
        await expect(exec("docker", ["volume", "inspect", id])).rejects.toMatchObject({ stderr: expect.stringMatching(/no such volume/i) });
      }
    } finally {
      if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
      // Only this witness's unique container and captured owned volume IDs.
      await exec("docker", ["rm", "-f", "-v", name]).catch(() => {});
      if (failedStart) await exec("docker", ["rm", "-f", "-v", blocker ?? `${name}-blocker`]).catch(() => {});
      for (const id of volumes) await exec("docker", ["volume", "rm", id]).catch(() => {});
    }
  }, 600_000);

  it("applies fast low-memory server settings on real PostgreSQL by default and allows caller overrides", async () => {
    const { execFile } = await vi.importActual<typeof import("node:child_process")>("node:child_process");
    const { promisify } = await import("node:util");
    const exec = promisify(execFile);
    const { createServer } = await vi.importActual<typeof import("node:net")>("node:net");
    const { randomUUID } = await import("node:crypto");
    const { closePostgres, runPostgresContainer, waitForPostgresTcpReady } = await import("../helpers/postgresContainer.js");
    const pgActual = await vi.importActual<typeof import("pg")>("pg");
    await exec("docker", ["version", "--format", "{{.Server.Version}}"]);
    const { pullWithRetry } = await vi.importActual<typeof import("../../scripts/ci-image-pull.mjs")>("../../scripts/ci-image-pull.mjs");
    const reference = await pullWithRetry(pin, {
      exec: async (args, timeout = 5_000) => (await exec("docker", args, { timeout })).stdout,
      sleep: ms => new Promise(resolve => setTimeout(resolve, ms)), now: () => performance.now(),
    });
    const image = (await exec("docker", ["image", "inspect", reference, "--format", "{{.Id}}"])).stdout.trim();
    const server = createServer();
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    mocks.port = (server.address() as import("node:net").AddressInfo).port;
    await new Promise<void>(resolve => server.close(() => resolve()));
    mocks.realPg = true;
    mocks.exec.mockImplementation((command, args, options) => exec(command, args, options));
    const container = await runPostgresContainer({
      name: `openlup-fast-settings-${randomUUID()}`,
      password: "disposable",
      image,
      command: ["postgres", "-c", "timezone=Etc/GMT-9", "-c", "work_mem=8MB"],
    });
    const pool = new pgActual.Pool({ connectionString: container.connectionString });
    try {
      expect(await waitForPostgresTcpReady(container.connectionString)).toBe(true);
      const settings = (await pool.query(
        "SELECT name, setting FROM pg_settings WHERE name = ANY($1::text[]) ORDER BY name",
        [["autovacuum", "fsync", "full_page_writes", "max_connections", "shared_buffers", "synchronous_commit", "TimeZone", "wal_level", "work_mem"]],
      )).rows as Array<{ name: string; setting: string }>;
      expect(Object.fromEntries(settings.map(row => [row.name, row.setting]))).toEqual({
        TimeZone: "Etc/GMT-9",
        autovacuum: "off",
        fsync: "off",
        full_page_writes: "off",
        max_connections: "100",
        shared_buffers: "4096",
        synchronous_commit: "off",
        wal_level: "minimal",
        work_mem: "8192",
      });
    } finally {
      await closePostgres(container, pool);
    }
  }, 120_000);

  it("prepends FAST_POSTGRES_SERVER_FLAGS before SERVER_FLAGS for managed-compat fast durability and omits them for default", async () => {
    const { resolveManagedCompatServerFlags } = await import("../helpers/managedCompatPostgres.js");
    const { FAST_POSTGRES_SERVER_FLAGS } = await import("../helpers/postgresContainer.js");
    const { SERVER_FLAGS } = await import("../../scripts/public-ci-pgtap.mjs");

    expect(resolveManagedCompatServerFlags()).toEqual([...FAST_POSTGRES_SERVER_FLAGS, ...SERVER_FLAGS]);
    expect(resolveManagedCompatServerFlags("fast")).toEqual([...FAST_POSTGRES_SERVER_FLAGS, ...SERVER_FLAGS]);
    expect(resolveManagedCompatServerFlags("default")).toEqual([...SERVER_FLAGS]);
    expect(() => resolveManagedCompatServerFlags("invalid" as "fast")).toThrow("PostgreSQL durability must be 'fast' or 'default'.");
  });
});
