import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { availableParallelism, loadavg, tmpdir } from "node:os";
import { delimiter, join, relative, resolve } from "node:path";
import { env as processEnvironment } from "node:process";
import { afterAll, expect, it } from "vitest";
import { resolveLocalVitestMaxWorkers } from "./resource-gate.mjs";

const scratch = mkdtempSync(join(tmpdir(), "vitest-worker-witness-"));
const bin = join(scratch, "bin");
mkdirSync(bin);
const executable = join(bin, "vitest");
writeFileSync(executable, `#!${process.execPath}\nimport {env} from 'node:process'; console.log(JSON.stringify({workers:env.VITEST_MAX_WORKERS,fastUnit:env.OPENLUP_VITEST_FAST_UNIT,args:process.argv.slice(2)}));\n`);
chmodSync(executable, 0o700);
const docker = join(bin, "docker");
writeFileSync(docker, `#!${process.execPath}\n`);
chmodSync(docker, 0o700);
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const SCRUBBED_WITNESS_ENV = [
  "CI",
  "VITEST_MAX_WORKERS",
  "OPENLUP_VITEST_MAX_WORKERS",
  "OPENLUP_VITEST_COVERAGE_MAX_WORKERS",
  "OPENLUP_HEAVY_ACTIVE",
  "AI_RESOURCE_GATE_ACTIVE",
  "AI_RESOURCE_GATE_CPU_TOKENS",
  "AI_RESOURCE_GATE_LANE",
  "AI_RESOURCE_GATE_RESOURCE",
  "OPENLUP_VITEST_EXCLUDE_FILE",
  "OPENLUP_VITEST_FAST_UNIT",
  "OPENLUP_VITEST_TOTAL_MEM_BYTES",
  "OPENLUP_DISABLE_RESOURCE_GATE",
  "OPENLUP_COVERAGE_WAIT",
  "OPENLUP_COVERAGE_RESOURCE",
  "OPENLUP_COVERAGE_PROOF_PATH",
  "OPENLUP_COVERAGE_SINGLEFLIGHT_MARKER",
  "OPENLUP_VERIFY_STAGE_WAIT_SECONDS_FILE",
  "COVERAGE_STAGE_PROOF_BINDING_PATH",
  "VITEST_COVERAGE_DIR",
  "VITEST_COVERAGE_SHARD",
  "VITEST_COVERAGE_SERIAL",
  "VITEST_COVERAGE_SUMMARY_ONLY",
];

function witness(overrides: NodeJS.ProcessEnv, args = ["run", "example.test.ts"]) {
  const env: NodeJS.ProcessEnv = {
    ...processEnvironment,
    PATH: `${bin}${delimiter}${processEnvironment.PATH}`,
    OPENLUP_DISABLE_RESOURCE_GATE: "1",
  };
  for (const name of SCRUBBED_WITNESS_ENV) {
    if (name !== "OPENLUP_DISABLE_RESOURCE_GATE") delete env[name];
  }
  const output = spawnSync(process.execPath, [resolve("scripts/run-vitest.mjs"), ...args], {
    cwd: scratch, env: { ...env, ...overrides }, encoding: "utf8", timeout: 5_000,
  });
  expect(output.status).toBe(0); return output;
}
function run(overrides: NodeJS.ProcessEnv, args?: string[]) { return JSON.parse(witness(overrides, args).stdout.trim().split("\n").at(-1)!); }

it("caps plain local verification and leaves CPU capacity for the parent", () => {
  expect(run({ AI_RESOURCE_GATE_ACTIVE: "1", AI_RESOURCE_GATE_CPU_TOKENS: "2" })).toEqual({ workers: "1", args: ["run", "example.test.ts"] });
  expect(Number(run({ OPENLUP_HEAVY_ACTIVE: scratch, AI_RESOURCE_GATE_CPU_TOKENS: "16" }).workers)).toBeLessThanOrEqual(4);
  expect(Number(run({ OPENLUP_HEAVY_ACTIVE: scratch }).workers)).toBeLessThanOrEqual(4);
});

it("preserves explicit caller and machine pins and leaves CI scheduling unchanged", () => {
  const broker = { AI_RESOURCE_GATE_ACTIVE: "1", AI_RESOURCE_GATE_CPU_TOKENS: "2" };
  expect(run({ ...broker, VITEST_MAX_WORKERS: "3", OPENLUP_VITEST_MAX_WORKERS: "1" }).workers).toBe("3");
  expect(run({ ...broker, OPENLUP_VITEST_MAX_WORKERS: "1" }).workers).toBe("1");
  expect(run({ ...broker, CI: "true" }).workers).toBeUndefined();
});

it("bounds ungated local plain runs without polluting stderr or affecting CI", () => {
  const cores = Math.max(1, availableParallelism());
  const normal = witness({});
  const normalWorkers = Number(JSON.parse(normal.stdout.trim().split("\n").at(-1)!).workers);
  expect(normalWorkers).toBeGreaterThanOrEqual(1);
  expect(normalWorkers).toBeLessThanOrEqual(Math.min(cores, 6));
  expect(normal.stderr).not.toContain("Local verification Vitest workers=");
  expect(run({ CI: "true" }).workers).toBeUndefined();

  const fakeLockDir = join(scratch, "docker-heavy-locks");
  mkdirSync(join(fakeLockDir, "docker_job"), { recursive: true });
  writeFileSync(join(fakeLockDir, "docker_job", "owner.env"), `lane=docker-heavy\npid=${process.pid}\n`);
  const contended = Number(run({ AI_RESOURCE_GATE_LOCK_DIR: fakeLockDir }).workers);
  expect(contended).toBeGreaterThanOrEqual(1);
  expect(contended).toBeLessThanOrEqual(Math.min(cores, 2));

  const pgLockDir = join(scratch, "supabase-db-locks");
  mkdirSync(join(pgLockDir, "pg_job"), { recursive: true });
  writeFileSync(join(pgLockDir, "pg_job", "owner.env"), `lane=supabase-db\npid=${process.pid}\n`);
  expect(Number(run({ AI_RESOURCE_GATE_LOCK_DIR: pgLockDir }).workers)).toBeLessThanOrEqual(Math.min(cores, 2));
});

// Vitest's own rule for a configured percentage: round(cores * percent), at least one.
const percentOfCores = (percent: number) => String(Math.max(1, Math.min(availableParallelism(), Math.round(percent / 100 * availableParallelism()))));

it("reports the effective explicit worker pin before any child fixture output", () => {
  for (const [workers, effective] of [["3", "3"], ["40%", percentOfCores(40)]]) {
    const output = witness({ OPENLUP_HEAVY_ACTIVE: scratch, VITEST_MAX_WORKERS: workers });
    expect(output.stderr.trim()).toBe(`Local verification Vitest workers=${effective}`);
    expect(JSON.parse(output.stdout).workers).toBe(effective);
  }
});

it("resolves env worker percentages to integer workers, as Vitest's parseInt would read 50% as 50", () => {
  for (const [workers, effective] of [["50%", percentOfCores(50)], ["40%", percentOfCores(40)], ["37.5%", percentOfCores(37.5)], ["4", "4"]]) {
    expect(run({ VITEST_MAX_WORKERS: workers }).workers).toBe(effective);
  }
  // The wrapper's own coverage default on >16 GiB hosts is 50%, or 40% under contention.
  const highMem = String(32 * 1024 ** 3);
  expect([percentOfCores(40), percentOfCores(50)]).toContain(run({ OPENLUP_VITEST_TOTAL_MEM_BYTES: highMem }, ["run", "--coverage"]).workers);
});

it("routes local coverage runs through ai-resource-gate on PATH unless disabled", () => {
  const gatedBin = join(scratch, "gated-bin");
  mkdirSync(gatedBin, { recursive: true });
  const gate = join(gatedBin, "ai-resource-gate");
  writeFileSync(gate, `#!${process.execPath}\nconsole.log(JSON.stringify({gate:true,argv:process.argv.slice(2)}));\n`);
  chmodSync(gate, 0o700);
  const env: NodeJS.ProcessEnv = { ...processEnvironment, PATH: `${gatedBin}${delimiter}${bin}` };
  for (const name of SCRUBBED_WITNESS_ENV) delete env[name];
  const gated = spawnSync(process.execPath, [resolve("scripts/run-vitest.mjs"), "run", "--coverage", "example.test.ts"], {
    cwd: scratch, env, encoding: "utf8", timeout: 5_000,
  });
  expect(gated.status).toBe(0);
  expect(JSON.parse(gated.stdout.trim().split("\n").at(-1)!)).toEqual({
    gate: true,
    argv: ["run", "openlup:coverage", "--", "vitest", "run", "--coverage", "example.test.ts"],
  });
  const bypassed = spawnSync(process.execPath, [resolve("scripts/run-vitest.mjs"), "run", "--coverage", "example.test.ts"], {
    cwd: scratch, env: { ...env, OPENLUP_DISABLE_RESOURCE_GATE: "1" }, encoding: "utf8", timeout: 5_000,
  });
  expect(bypassed.status).toBe(0);
  expect(JSON.parse(bypassed.stdout.trim().split("\n").at(-1)!).args).toEqual(["run", "--coverage", "example.test.ts"]);
});

it("defaults local config workers to 37.5% and keeps explicit pins and CI scheduling", () => {
  const configWorkers = (overrides: NodeJS.ProcessEnv) => {
    const env: NodeJS.ProcessEnv = { ...processEnvironment };
    for (const name of ["CI", "VITEST_MAX_WORKERS", "OPENLUP_VITEST_TOTAL_MEM_BYTES"]) delete env[name];
    // Vite's own loader bundles the config, as Vitest does (it relies on __dirname).
    const output = spawnSync(process.execPath, ["--input-type=module", "-e",
      "import { loadConfigFromFile } from 'vite'; const { config } = await loadConfigFromFile({ command: 'serve', mode: 'test' }, 'vitest.config.ts'); console.log(JSON.stringify({ workers: config.test.maxWorkers ?? null }));"],
    { cwd: resolve("."), env: { ...env, ...overrides }, encoding: "utf8", timeout: 30_000 });
    expect(output.status, output.stderr).toBe(0);
    return JSON.parse(output.stdout.trim().split("\n").at(-1)!).workers;
  };
  expect(configWorkers({ OPENLUP_VITEST_TOTAL_MEM_BYTES: String(32 * 1024 ** 3) })).toBe("37.5%");
  expect(configWorkers({ OPENLUP_VITEST_TOTAL_MEM_BYTES: String(16 * 1024 ** 3) })).toBe("2");
  expect(configWorkers({ VITEST_MAX_WORKERS: "3" })).toBe("3");
  expect(configWorkers({ CI: "true" })).toBeNull();

  const pluginsOut = spawnSync(process.execPath, ["--input-type=module", "-e",
    "import { loadConfigFromFile } from 'vite'; const { config } = await loadConfigFromFile({ command: 'serve', mode: 'test' }, 'vitest.config.ts'); console.log(JSON.stringify(config.test.projects.map(p => ({ name: p.test.name, isolate: p.test.isolate ?? true, hasReact: (p.plugins ?? []).flat().some(pl => String(pl?.name ?? '').includes('react')), include: p.test.include ?? [] }))));"],
  { cwd: resolve("."), env: { ...processEnvironment }, encoding: "utf8", timeout: 30_000 });
  expect(pluginsOut.status, pluginsOut.stderr).toBe(0);
  const projects = JSON.parse(pluginsOut.stdout.trim().split("\n").at(-1)!) as Array<{ name: string; isolate: boolean; hasReact: boolean; include: string[] }>;
  expect(projects.map(({ name, isolate, hasReact }) => ({ name, isolate, hasReact }))).toEqual([
    { name: "unit-pure", isolate: false, hasReact: false },
    { name: "node", isolate: true, hasReact: false },
    { name: "node-isolated", isolate: true, hasReact: false },
    { name: "node-forks", isolate: true, hasReact: false },
    { name: "dom", isolate: true, hasReact: true },
  ]);
  const nodeIsolated = projects.find((project) => project.name === "node-isolated");
  const missingIsolated = (nodeIsolated?.include ?? []).filter((entry) => !entry.includes("*") && !existsSync(resolve(entry)));
  expect(missingIsolated, "stale exact entries in UNIT_PURE_ISOLATE_FILES").toEqual([]);
  const nodeForks = projects.find((project) => project.name === "node-forks");
  expect(nodeForks?.include).toContain("packages/platform/test/subscriptions/cancelOfferPolicy.test.ts");
  expect(nodeForks?.include).toContain("packages/platform/test/account-support/accountReadModels.test.ts");
}, 60_000);

it("keeps unit-pure strictly disjoint from other projects and free of isolation-breaking APIs", () => {
  const env: NodeJS.ProcessEnv = { ...processEnvironment, VITEST_SKIP_INSTALL_CHECKS: "1" };
  delete env.OPENLUP_VITEST_EXCLUDE_FILE;
  delete env.OPENLUP_VITEST_FAST_UNIT;
  const npx = process.platform === "win32" ? "npx.cmd" : "npx";
  const allOut = execFileSync(npx, ["--no", "--", "vitest", "list", "--filesOnly", "--json"], {
    cwd: resolve("."), env, encoding: "utf8", maxBuffer: 32 * 1024 * 1024,
  });
  const allListed = (JSON.parse(allOut) as Array<{ file: string }>)
    .map(({ file }) => relative(resolve("."), file).split("\\").join("/"));
  const seen = new Set<string>();
  const duplicates: string[] = [];
  for (const file of allListed) {
    if (seen.has(file)) duplicates.push(file);
    else seen.add(file);
  }
  expect(duplicates, "test files matched by more than one Vitest project").toEqual([]);

  const pureOut = execFileSync(npx, ["--no", "--", "vitest", "list", "--project", "unit-pure", "--filesOnly", "--json"], {
    cwd: resolve("."), env, encoding: "utf8", maxBuffer: 32 * 1024 * 1024,
  });
  const pureFiles = (JSON.parse(pureOut) as Array<{ file: string }>)
    .map(({ file }) => relative(resolve("."), file).split("\\").join("/"));
  expect(pureFiles.length).toBeGreaterThan(500);

  const envMutate = `${"process"}\\.${"env"}`;
  const ISOLATION_BREAKING = new RegExp(
    `\\bvi\\.(?:mock|doMock|unmock|resetModules|stubGlobal|stubEnv)\\b|@vitest-environment|\\bprocess\\.chdir\\b|\\bprocess\\.umask\\b|\\bchild_process\\b|\\b${envMutate}(?:\\.[A-Za-z0-9_]+|\\[[^\\]]+\\])\\s*=(?!=)|\\bdelete\\s+${envMutate}\\b|\\bObject\\.defineProperty\\(\\s*globalThis\\b|\\bglobalThis(?:\\.[A-Za-z0-9_]+|\\[[^\\]]+\\])\\s*=(?!=)|\\bdelete\\s+globalThis\\b|\\bformStore\\b`,
    "u",
  );
  // Self-check the guard regex so idiomatic whitespace assignments cannot evade it
  // and read-only equality checks do not produce false positives.
  expect(ISOLATION_BREAKING.test("globalThis.fetch = vi.fn();")).toBe(true);
  expect(ISOLATION_BREAKING.test('globalThis["x"] = 1;')).toBe(true);
  expect(ISOLATION_BREAKING.test("Object.defineProperty(globalThis, 'x', {});")).toBe(true);
  expect(ISOLATION_BREAKING.test("delete globalThis.fetch;")).toBe(true);
  expect(ISOLATION_BREAKING.test(`${"process"}.${"env"}.FOO = "bar";`)).toBe(true);
  expect(ISOLATION_BREAKING.test(`${"process"}.${"env"}.FOO === "bar"`)).toBe(false);
  expect(ISOLATION_BREAKING.test("globalThis.fetch === undefined")).toBe(false);

  const unsafe = pureFiles.filter((file) => ISOLATION_BREAKING.test(readFileSync(resolve(file), "utf8")));
  expect(
    unsafe,
    "Files in unit-pure (isolate: false) must not mock modules, mutate environment variables or globalThis, spawn child processes, use @vitest-environment, or mutate formStore. Move them to UNIT_PURE_ISOLATE_FILES in vitest.config.ts or make them pure.",
  ).toEqual([]);
}, 60_000);

it("supports --unit fast-unit mode, clears inherited fast-unit env on normal runs, and refuses combining --unit with --config", () => {
  const unitRun = run({ VITEST_MAX_WORKERS: "2" }, ["--unit", "run"]);
  expect(unitRun).toEqual({ workers: "2", fastUnit: "1", args: ["run"] });
  const clearedNormal = run({ VITEST_MAX_WORKERS: "2", OPENLUP_VITEST_FAST_UNIT: "1" }, ["run", "example.test.ts"]);
  expect(clearedNormal).toEqual({ workers: "2", args: ["run", "example.test.ts"] });
  const env: NodeJS.ProcessEnv = { ...processEnvironment, PATH: `${bin}${delimiter}${processEnvironment.PATH}` };
  const refused = spawnSync(process.execPath, [resolve("scripts/run-vitest.mjs"), "--unit", "run", "--config", "other.ts"], {
    cwd: scratch, env, encoding: "utf8", timeout: 5_000,
  });
  expect(refused.status).toBe(2);
  expect(refused.stderr).toContain("run-vitest --unit is honoured only by the repository root vitest.config.ts");
});

it("caps local workers on <=16 GiB hosts while preserving >16 GiB, CI, and explicit pins", () => {
  const GiB = 1024 ** 3;
  const cores = Math.max(1, availableParallelism());
  const lowMem = String(16 * GiB);
  const highMem = String(32 * GiB);

  const plainLow = Number(run({ OPENLUP_VITEST_TOTAL_MEM_BYTES: lowMem }).workers);
  expect(plainLow).toBeGreaterThanOrEqual(1);
  expect(plainLow).toBeLessThanOrEqual(Math.min(cores, 2));

  const coverageLow = Number(run({ OPENLUP_VITEST_TOTAL_MEM_BYTES: lowMem }, ["run", "--coverage"]).workers);
  expect(coverageLow).toBe(Math.max(1, Math.min(2, cores, Math.round(cores * 0.25))));

  const heavyLow = Number(run({
    OPENLUP_VITEST_TOTAL_MEM_BYTES: lowMem,
    OPENLUP_HEAVY_ACTIVE: scratch,
    AI_RESOURCE_GATE_CPU_TOKENS: "16",
  }).workers);
  expect(heavyLow).toBeLessThanOrEqual(Math.min(cores, 2));

  // Broker-admitted coverage runs clamp AI_RESOURCE_GATE_CPU_TOKENS to <=2 on <=16 GiB hosts.
  expect(run({
    OPENLUP_VITEST_TOTAL_MEM_BYTES: lowMem,
    AI_RESOURCE_GATE_ACTIVE: "1",
    AI_RESOURCE_GATE_CPU_TOKENS: "8",
  }, ["run", "--coverage"]).workers).toBe(String(Math.min(cores, 2)));
  expect(run({
    OPENLUP_VITEST_TOTAL_MEM_BYTES: highMem,
    AI_RESOURCE_GATE_ACTIVE: "1",
    AI_RESOURCE_GATE_CPU_TOKENS: "8",
  }, ["run", "--coverage"]).workers).toBe("8");

  // Explicit pins and CI bypass the RAM cap.
  expect(run({ OPENLUP_VITEST_TOTAL_MEM_BYTES: lowMem, VITEST_MAX_WORKERS: "4" }).workers).toBe("4");
  expect(run({ OPENLUP_VITEST_TOTAL_MEM_BYTES: lowMem, OPENLUP_VITEST_MAX_WORKERS: "3" }).workers).toBe("3");
  expect(run({ OPENLUP_VITEST_TOTAL_MEM_BYTES: lowMem, CI: "true" }).workers).toBeUndefined();

  // Direct unit assertions are independent of the host's own RAM class or load.
  expect(resolveLocalVitestMaxWorkers({ env: {}, cores: 8, isCoverageRun: false, highLoad: false, heavyLaneActive: false, totalMemBytes: 16 * GiB })).toBe("2");
  expect(resolveLocalVitestMaxWorkers({ env: {}, cores: 8, isCoverageRun: false, highLoad: false, heavyLaneActive: false, totalMemBytes: 32 * GiB })).toBe("3");
  expect(resolveLocalVitestMaxWorkers({ env: {}, cores: 8, isCoverageRun: true, highLoad: false, heavyLaneActive: false, totalMemBytes: 16 * GiB })).toBe("2");
  expect(resolveLocalVitestMaxWorkers({ env: {}, cores: 8, isCoverageRun: true, highLoad: false, heavyLaneActive: false, totalMemBytes: 32 * GiB })).toBe("50%");

  // >16 GiB and invalid overrides fall back cleanly without capping plain runs to 2 on multi-core hosts.
  const expectedHighPlain = resolveLocalVitestMaxWorkers({
    env: {}, cores, isCoverageRun: false, highLoad: false, heavyLaneActive: false, totalMemBytes: 32 * GiB,
  })!;
  const fakeEmptyLocks = join(scratch, "no-active-locks");
  mkdirSync(fakeEmptyLocks, { recursive: true });
  const highLoadBefore = loadavg()[0] > cores;
  const highPlain = run({ OPENLUP_VITEST_TOTAL_MEM_BYTES: highMem, AI_RESOURCE_GATE_LOCK_DIR: fakeEmptyLocks }).workers;
  const highLoadAfter = loadavg()[0] > cores;
  const expectedHigh = resolveLocalVitestMaxWorkers({
    env: {}, cores, isCoverageRun: false, highLoad: highLoadBefore, heavyLaneActive: false, totalMemBytes: 32 * GiB,
  });
  if (highLoadBefore === highLoadAfter) {
    expect(highPlain).toBe(expectedHigh);
  } else {
    expect([expectedHighPlain, String(Math.min(cores, 2))]).toContain(highPlain);
  }
  for (const invalid of ["0", "-1024", "not-a-number", "Infinity"]) {
    expect(run({ OPENLUP_VITEST_TOTAL_MEM_BYTES: invalid, AI_RESOURCE_GATE_LOCK_DIR: fakeEmptyLocks }).workers).toBe(
      run({ AI_RESOURCE_GATE_LOCK_DIR: fakeEmptyLocks }).workers,
    );
  }

  // vitest.config.ts shares the same decision owner when vitest is invoked directly.
  const loadConfigWorkers = (overrides: NodeJS.ProcessEnv) => {
    const env: NodeJS.ProcessEnv = { ...processEnvironment };
    for (const name of ["CI", "VITEST_MAX_WORKERS", "OPENLUP_VITEST_MAX_WORKERS", "OPENLUP_VITEST_TOTAL_MEM_BYTES"]) delete env[name];
    const output = spawnSync(process.execPath, ["--input-type=module", "-e",
      "import { loadConfigFromFile } from 'vite'; const { config } = await loadConfigFromFile({ command: 'serve', mode: 'test' }, 'vitest.config.ts'); console.log(JSON.stringify({ workers: config.test.maxWorkers ?? null }));"],
    { cwd: resolve("."), env: { ...env, ...overrides }, encoding: "utf8", timeout: 30_000 });
    expect(output.status, output.stderr).toBe(0);
    return JSON.parse(output.stdout.trim().split("\n").at(-1)!).workers;
  };
  expect(loadConfigWorkers({ OPENLUP_VITEST_TOTAL_MEM_BYTES: lowMem })).toBe(String(Math.min(cores, 2)));
  expect(loadConfigWorkers({ OPENLUP_VITEST_TOTAL_MEM_BYTES: highMem })).toBe("37.5%");
  expect(loadConfigWorkers({ OPENLUP_VITEST_TOTAL_MEM_BYTES: lowMem, CI: "true" })).toBeNull();
  expect(loadConfigWorkers({ OPENLUP_VITEST_TOTAL_MEM_BYTES: lowMem, OPENLUP_VITEST_MAX_WORKERS: "5" })).toBe("5");
}, 60_000);
