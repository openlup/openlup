import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { env as processEnvironment } from "node:process";
import { describe, expect, it } from "vitest";
import { digestKeyForPath, pinnedDurationMs } from "./ci-vitest-duration-keys.ts";
import {
  DEFAULT_POSTGRES_DURATION_MS,
  DEFAULT_QUARANTINE_PATH,
  DEFAULT_WEIGHTS_PATH,
  GIT_FIXTURE_SUITES,
  PACKED_DOCKER_SUITES,
  SHARD_PLAN_SCHEMA_VERSION,
  buildQuarantineRetryArgs,
  buildShardCommand,
  buildShardExecutionPlan,
  buildShardPlan,
  digestFileContents,
  fallbackDurationMs,
  formatQuarantineBanner,
  listVitestFiles,
  loadShardPlan,
  loadShardWeights,
  parseShardArgs,
  partitionShards,
  resolveExcludeDigest,
  runShardInvocations,
  writeShardPlan,
} from "./ci-vitest-shard.mjs";
import {
  MAX_FLAKY_RETRY_FILES,
  argsForFiles,
  decideFileRetry,
  jsonReportArgs,
  readFailedFiles,
  readReportFiles,
  readRunErrors,
  retryArgsForFiles,
  settleFileRetry,
} from "./ci-vitest-shard.mjs";
import RunErrorsReporter, { RUN_ERRORS_REPORT_ENV } from "./ci-vitest-run-errors-reporter.mjs";
import DurationReporter, {
  DURATION_REPORT_ENV,
  DURATION_REPORT_SCHEMA_VERSION,
  DURATION_SHARD_ENV,
  DURATION_TOTAL_SHARDS_ENV,
  buildDurationReport,
  collectDurationWarnings,
  readDurationReport,
  reportDurationWarnings,
} from "./ci-vitest-duration-reporter.mjs";
import {
  computeMedian,
  fetchDurationRunsFromGh,
  loadDurationRunsFromDirectory,
  parseRefreshMedianArgs,
  refreshShardWeights,
  refreshShardWeightsFromArtifacts,
} from "./ci-vitest-refresh-weights.mjs";

type Manifest = { defaultDurationMs: number; durationsMs: Record<string, number> };
const weightOf = (manifest: Manifest) => (file: string) =>
  pinnedDurationMs(manifest.durationsMs, file) ?? fallbackDurationMs(file, manifest.defaultDurationMs);

// At most one GIT_FIXTURE_SUITES member per shard; with more members than
// shards, only the lightest members share one.
function expectGitFixtureSpread(shards: { files: string[] }[], weightMs: (file: string) => number) {
  const members = new Set<string>(GIT_FIXTURE_SUITES);
  const perShard = shards.map((shard) => shard.files.filter((file) => members.has(file))
    .sort((left, right) => weightMs(right) - weightMs(left)));
  const plan = perShard.map((files, index) => `${index + 1}: ${files.join(", ")}`).join("\n");
  const count = perShard.flat().length;
  const sharing = perShard.flatMap((files) => files.slice(1));
  expect(sharing, plan).toHaveLength(Math.max(0, count - shards.length));
  if (sharing.length > 0) {
    const leads = perShard.filter((files) => files.length > 0).map((files) => weightMs(files[0]));
    expect(Math.max(...sharing.map(weightMs)), plan).toBeLessThanOrEqual(Math.min(...leads));
  }
}

// At most one PACKED_DOCKER_SUITES member per shard; with more members than
// shards, only the lightest members share one.
function expectPackedDockerSpread(shards: { files: string[] }[], weightMs: (file: string) => number) {
  const members = new Set<string>(PACKED_DOCKER_SUITES);
  const perShard = shards.map((shard) => shard.files.filter((file) => members.has(file))
    .sort((left, right) => weightMs(right) - weightMs(left)));
  const plan = perShard.map((files, index) => `${index + 1}: ${files.join(", ")}`).join("\n");
  const count = perShard.flat().length;
  const sharing = perShard.flatMap((files) => files.slice(1));
  expect(sharing, plan).toHaveLength(Math.max(0, count - shards.length));
  if (sharing.length > 0) {
    const leads = perShard.filter((files) => files.length > 0).map((files) => weightMs(files[0]));
    expect(Math.max(...sharing.map(weightMs)), plan).toBeLessThanOrEqual(Math.min(...leads));
  }
}

describe("ci-vitest-shard", () => {
  it("refreshes registered file weights from hosted logs, keeping unmeasured weights and the slowest retry", () => {
    const log = [
      "shard (1/8)\tTest\t✓ ^[[43m node ^[[0m scripts/z.test.ts (2 tests | 1 skipped) ^[[33m350^[[2mms",
      "✓ dom src/components/PaymentRepairStatus.test.tsx (2 tests) 800ms",
      "✓ |dom| src/components/example.test.tsx (1 test) 0ms",
      "❯ |node| scripts/z.test.ts (2 tests | 1 failed) 950ms",
      "✓ node scripts/z.test.ts (2 tests) 200ms",
      "  ✓ case name 100ms",
      "↓ node scripts/unmeasured.test.ts (1 test | 1 skipped)",
      "✓ node scripts/removed.test.ts (1 test) 99ms",
    ].join("\n");
    const files = new Set(["scripts/z.test.ts", "src/components/PaymentRepairStatus.test.tsx", "src/components/example.test.tsx", "scripts/unmeasured.test.ts"]);
    const manifest = { defaultDurationMs: 18, durationsMs: {
      [digestKeyForPath("scripts/z.test.ts")]: 50, "scripts/unmeasured.test.ts": 55,
      "src/components/PaymentRepairStatus.test.tsx": 50,
      "scripts/stale-deleted.test.ts": 1234,
      [digestKeyForPath("scripts/stale-digest.test.ts")]: 5678,
    } };
    const { measured, weights } = refreshShardWeights(log, manifest, files);
    expect(measured).toBe(3);
    expect(weights.durationsMs).toEqual({
      "scripts/unmeasured.test.ts": 55, "src/components/PaymentRepairStatus.test.tsx": 800,
      [digestKeyForPath("src/components/example.test.tsx")]: 1, [digestKeyForPath("scripts/z.test.ts")]: 950,
    });
    expect(() => refreshShardWeights(log, manifest, new Set())).toThrow("No root Vitest file timings");
  });

  it("refuses file timings from unknown projects even when the log has known project timings", () => {
    const log = "✓ node scripts/example.test.ts (1 test) 100ms\n✓ |other| scripts/other.test.ts (1 test) 800ms";
    const manifest = { defaultDurationMs: 18, durationsMs: {} };
    const files = new Set(["scripts/example.test.ts", "scripts/other.test.ts"]);
    expect(() => refreshShardWeights(log, manifest, files)).toThrow('Unrecognized Vitest project "other" in file timing for scripts/other.test.ts');
  });

  it("refreshes root weights from a whole-run log with package test timings", () => {
    const log = [
      "install-packages\tTest\t✓ test/factory.test.ts (15 tests) 30ms",
      "✓ |package| test/adapter.test.ts (1 test) 20ms",
      "✓ dom src/components/example.test.tsx (8 tests) 1168ms",
      "✓ unit-pure src/lib/example.test.ts (3 tests) 15ms",
      "✓ |node-isolated| src/lib/formStore.test.ts (2 tests) 40ms",
      "✓ node scripts/example.test.ts (2 tests) 50ms",
      "✓ |node-forks| scripts/preflight.test.ts (10 tests) 900ms",
      "✓ scripts/legacy.test.ts (1 test) 10ms",
    ].join("\n");
    const files = new Set([
      "src/components/example.test.tsx",
      "src/lib/example.test.ts",
      "src/lib/formStore.test.ts",
      "scripts/example.test.ts",
      "scripts/preflight.test.ts",
      "scripts/legacy.test.ts",
    ]);
    const manifest = { defaultDurationMs: 18, durationsMs: {} };
    const { measured, weights } = refreshShardWeights(log, manifest, files);
    expect(measured).toBe(6);
    expect(weights.durationsMs).toEqual({
      [digestKeyForPath("src/components/example.test.tsx")]: 1168,
      [digestKeyForPath("src/lib/example.test.ts")]: 15,
      [digestKeyForPath("src/lib/formStore.test.ts")]: 40,
      [digestKeyForPath("scripts/example.test.ts")]: 50,
      [digestKeyForPath("scripts/preflight.test.ts")]: 900,
      [digestKeyForPath("scripts/legacy.test.ts")]: 10,
    });
  });

  it("parses valid CLI arguments and refuses malformed invocations", () => {
    expect(parseShardArgs(["--shard", "4", "--total", "8"])).toEqual({
      shard: 4,
      total: 8,
      weightsPath: DEFAULT_WEIGHTS_PATH,
      quarantinePath: DEFAULT_QUARANTINE_PATH,
      planPath: null,
      planOutPath: null,
      printFiles: false,
      skipPretest: false,
      extraArgs: [],
    });
    expect(parseShardArgs([
      "--shard=2",
      "--total=8",
      "--weights=custom.json",
      "--quarantine=custom-q.json",
      "--plan=plan.json",
      "--print-files",
      "--skip-pretest",
      "--",
      "--reporter=dot",
    ])).toEqual({
      shard: 2,
      total: 8,
      weightsPath: "custom.json",
      quarantinePath: "custom-q.json",
      planPath: "plan.json",
      planOutPath: null,
      printFiles: true,
      skipPretest: true,
      extraArgs: ["--reporter=dot"],
    });
    expect(parseShardArgs(["--total", "8", "--plan-out", ".context/scratch/plan.json"])).toEqual({
      shard: undefined,
      total: 8,
      weightsPath: DEFAULT_WEIGHTS_PATH,
      quarantinePath: DEFAULT_QUARANTINE_PATH,
      planPath: null,
      planOutPath: ".context/scratch/plan.json",
      printFiles: false,
      skipPretest: false,
      extraArgs: [],
    });
    expect(() => parseShardArgs([])).toThrow(/Usage:/);
    expect(() => parseShardArgs(["--shard", "0", "--total", "8"])).toThrow(/between 1 and 8/);
    expect(() => parseShardArgs(["--shard", "9", "--total", "8"])).toThrow(/between 1 and 8/);
    expect(() => parseShardArgs(["--shard", "1", "--total", "0"])).toThrow(/Usage:/);
    expect(() => parseShardArgs(["--shard", "1", "--total", "8", "--quarantine="])).toThrow(/--quarantine/);
    expect(() => parseShardArgs(["--shard", "1", "--total", "8", "--plan="])).toThrow(/--plan requires/);
    expect(() => parseShardArgs(["--total", "8", "--plan-out="])).toThrow(/--plan-out requires/);
    expect(() => parseShardArgs(["--shard", "1", "--total", "8", "--plan", "a.json", "--plan-out", "b.json"])).toThrow(/mutually exclusive/);
    expect(() => parseShardArgs(["--shard", "1", "--total", "8", "--plan-out", "b.json"])).toThrow(/cannot be combined with --shard/);
    expect(() => parseShardArgs(["--total", "8", "--plan-out", "b.json", "--skip-pretest"])).toThrow(/cannot be combined/);
    expect(() => parseShardArgs(["--shard", "1", "--total", "8", "--unknown"])).toThrow(/Unknown option/);
  });

  it("spawns npm test by default and direct run-vitest.mjs when --skip-pretest is set", () => {
    expect(buildShardCommand(["a.test.ts", "b.test.ts"], { platform: "linux", execPath: "/usr/bin/node" })).toEqual({
      command: "npm",
      args: ["test", "--", "a.test.ts", "b.test.ts"],
    });
    expect(buildShardCommand(["a.test.ts"], { skipPretest: true, extraArgs: ["--reporter=dot"], platform: "linux", execPath: "/usr/bin/node" })).toEqual({
      command: "/usr/bin/node",
      args: ["scripts/run-vitest.mjs", "run", "a.test.ts", "--reporter=dot"],
    });
  });

  it("partitions deterministically with LPT, lexicographical tie-breaking, and digest key lookup", () => {
    const manifest = {
      defaultDurationMs: 100,
      durationsMs: {
        "a.test.ts": 1000,
        [digestKeyForPath("b.test.ts")]: 900,
        "c.test.ts": 500,
        "d.test.ts": 500,
      },
    };
    const forward = partitionShards(["a.test.ts", "b.test.ts", "c.test.ts", "d.test.ts", "e.test.ts"], 2, manifest);
    const reversed = partitionShards(["e.test.ts", "d.test.ts", "c.test.ts", "b.test.ts", "a.test.ts"], 2, manifest);
    expect(forward).toEqual(reversed);
    expect(forward[0]).toEqual({
      shard: 1,
      estimatedDurationMs: 1500,
      files: ["a.test.ts", "d.test.ts"],
    });
    expect(forward[1]).toEqual({
      shard: 2,
      estimatedDurationMs: 1500,
      files: ["b.test.ts", "c.test.ts", "e.test.ts"],
    });
  });

  it("assigns the PostgreSQL fallback weight to unpinned tests/postgres files across shards", () => {
    expect(fallbackDurationMs("tests/postgres/newSuite.test.ts", 11)).toBe(DEFAULT_POSTGRES_DURATION_MS);
    expect(fallbackDurationMs("tests/postgres/newSuite.test.ts", 60_000)).toBe(60_000);
    expect(fallbackDurationMs("src/newUnit.test.ts", 11)).toBe(11);

    const manifest = { defaultDurationMs: 11, durationsMs: {} };
    const shards = partitionShards(
      ["tests/postgres/unpinnedA.test.ts", "tests/postgres/unpinnedB.test.ts", "src/fast.test.ts"],
      2,
      manifest,
    );
    expect(shards[0]!.files).toEqual(["src/fast.test.ts", "tests/postgres/unpinnedA.test.ts"]);
    expect(shards[0]!.estimatedDurationMs).toBe(DEFAULT_POSTGRES_DURATION_MS + 11);
    expect(shards[1]!.files).toEqual(["tests/postgres/unpinnedB.test.ts"]);
    expect(shards[1]!.estimatedDurationMs).toBe(DEFAULT_POSTGRES_DURATION_MS);
  });

  it("keeps config/vitest-shard-weights.json sorted with positive weights and unique plain/digest aliases", () => {
    const manifest = loadShardWeights(DEFAULT_WEIGHTS_PATH);
    expect(manifest.defaultDurationMs).toBeGreaterThan(0);
    const keys = Object.keys(manifest.durationsMs);
    expect(keys.length).toBeGreaterThan(100);
    const sortedKeys = [...keys].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
    expect(keys).toEqual(sortedKeys);
    const duplicateAliases: Array<{ plain: string; digest: string }> = [];
    for (const [key, value] of Object.entries(manifest.durationsMs)) {
      expect(typeof value).toBe("number");
      expect(Number.isFinite(value)).toBe(true);
      expect(value).toBeGreaterThan(0);
      const digest = digestKeyForPath(key);
      if (digest !== key && Object.prototype.hasOwnProperty.call(manifest.durationsMs, digest)) {
        duplicateAliases.push({ plain: key, digest });
      }
    }
    expect(duplicateAliases).toEqual([]);
  });

  it("never co-locates Git-fixture suites the way plain LPT put three of them in one shard", () => {
    // The suite weights pinned during the 2026-11 queue failures; five heavier
    // non-member files stand for the rest of the file list.
    const durationsMs: Record<string, number> = {
      "scripts/agent-review-derived-carriers.test.ts": 338911,
      "scripts/agent-review-derived-inventory.test.ts": 99657,
      "scripts/agent-review-derived-notes.test.ts": 245382,
      "scripts/agent-review-derived-slots.test.ts": 170712,
      "scripts/agent-review-derived.test.ts": 360626,
      "scripts/packages/distribution-cli-proof.test.ts": 211607,
      "scripts/preflight-integration-cold-api.test.ts": 211192,
      "scripts/preflight-integration-settings.test.ts": 216466,
      "scripts/preflight-integration.test.ts": 134885,
      "tests/postgres/migrationFinalization.test.ts": 201733,
    };
    for (let index = 0; index < 5; index += 1) durationsMs[`src/heavy-${index}.test.ts`] = 600000;
    const manifest = { defaultDurationMs: 18, durationsMs };
    const shards = partitionShards(Object.keys(durationsMs), 8, manifest);
    expectGitFixtureSpread(shards, weightOf(manifest));
    const carriers = shards.find((shard) => shard.files.includes("scripts/agent-review-derived-carriers.test.ts"))!;
    expect(carriers.files).not.toContain("scripts/packages/distribution-cli-proof.test.ts");
    expect(carriers.files).not.toContain("scripts/agent-review-derived-slots.test.ts");
    expect(partitionShards([...Object.keys(durationsMs)].reverse(), 8, manifest)).toEqual(shards);
  });

  it("covers 100% of real repository test files across 10 shards with zero missing/duplicates and <= 1.15x imbalance", () => {
    const totalShards = 10;
    const manifest = loadShardWeights(DEFAULT_WEIGHTS_PATH);
    const unfilteredEnv = { ...processEnvironment };
    delete unfilteredEnv.OPENLUP_VITEST_EXCLUDE_FILE;
    const files = listVitestFiles(process.cwd(), unfilteredEnv);
    expect(files.length).toBeGreaterThan(2000);

    const shards = partitionShards(files, totalShards, manifest);
    expect(shards).toHaveLength(totalShards);

    const seen = new Set<string>();
    const duplicates: string[] = [];
    for (const shard of shards) {
      expect(shard.files.length).toBeGreaterThan(0);
      for (const file of shard.files) {
        if (seen.has(file)) duplicates.push(file);
        seen.add(file);
      }
    }
    const missing = files.filter((file) => !seen.has(file));
    expect(duplicates).toEqual([]);
    expect(missing).toEqual([]);
    expect(seen.size).toBe(files.length);

    const weights = shards.map((shard) => shard.estimatedDurationMs);
    const ratio = Math.max(...weights) / Math.min(...weights);
    expect(ratio).toBeLessThanOrEqual(1.15);

    expectGitFixtureSpread(shards, weightOf(manifest));
    expectPackedDockerSpread(shards, weightOf(manifest));
    // A scoped run drops files; the spread holds for any subset.
    const scoped = files.filter((file) => file !== "scripts/agent-review-derived-slots.test.ts");
    const scopedShards = partitionShards(scoped, totalShards, manifest);
    expectGitFixtureSpread(scopedShards, weightOf(manifest));
    expectPackedDockerSpread(scopedShards, weightOf(manifest));
  }, 30_000);

  it("never co-locates PACKED_DOCKER_SUITES on the same shard even when LPT would stack two of them", () => {
    const durationsMs: Record<string, number> = {
      "scripts/agent-review-derived.test.ts": 500_000,
      "scripts/agent-review-derived-carriers.test.ts": 495_000,
      "scripts/preflight-integration.test.ts": 235_000,
      "tests/postgres/neutralStarterE4.test.ts": 360_000,
      "tests/postgres/subscriptionPublicRenewal.test.ts": 347_000,
      "tests/postgres/subscriptionPublicRenewalUpgradeAdmission.test.ts": 236_000,
      "tests/postgres/subscriptionPublicRenewalUpgradeRecovery.test.ts": 259_000,
      "src/pad-a.test.ts": 100_000,
      "src/pad-b.test.ts": 100_000,
    };
    const manifest = { defaultDurationMs: 18, durationsMs };
    const shards = partitionShards(Object.keys(durationsMs), 4, manifest);
    expectGitFixtureSpread(shards, weightOf(manifest));
    expectPackedDockerSpread(shards, weightOf(manifest));
    expect(partitionShards([...Object.keys(durationsMs)].reverse(), 4, manifest)).toEqual(shards);
  });

  it("includes catalogueReferencePacks, neutralStoreQuote, and neutralStorePurchaseContinuation in PACKED_DOCKER_SUITES and breaks LPT ties by fewest PostgreSQL suites", () => {
    expect(PACKED_DOCKER_SUITES).toContain("tests/postgres/catalogueReferencePacks.test.ts");
    expect(PACKED_DOCKER_SUITES).toContain("tests/postgres/neutralStoreQuote.test.ts");
    expect(PACKED_DOCKER_SUITES).toContain("tests/postgres/neutralStorePurchaseContinuation.test.ts");

    const manifest = {
      defaultDurationMs: 100,
      durationsMs: {
        "tests/postgres/a.test.ts": 1000,
        "tests/postgres/b.test.ts": 1000,
        "tests/postgres/c.test.ts": 1000,
        "src/heavy.test.ts": 1000,
      },
    };
    const shards = partitionShards(Object.keys(manifest.durationsMs), 2, manifest);
    const pgCounts = shards.map((s) => s.files.filter((f) => f.startsWith("tests/postgres/")).length).sort();
    expect(pgCounts).toEqual([1, 2]);
  });

  it("respects OPENLUP_VITEST_EXCLUDE_FILE when listing files", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "ci-vitest-shard-"));
    try {
      const excludedFile = "scripts/ci-vitest-duration-keys.test.ts";
      const excludeList = join(tempDir, "exclude.txt");
      writeFileSync(excludeList, `${excludedFile}\n`, "utf8");
      const files = listVitestFiles(process.cwd(), {
        ...processEnvironment,
        OPENLUP_VITEST_EXCLUDE_FILE: excludeList,
      });
      expect(files).not.toContain(excludedFile);
      expect(files).toContain("scripts/ci-vitest-shard.test.ts");
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  }, 30_000);

  it("rejects malformed weight manifests", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "ci-vitest-shard-bad-"));
    try {
      const badPath = join(tempDir, "bad.json");
      writeFileSync(badPath, JSON.stringify({ defaultDurationMs: 0, durationsMs: {} }), "utf8");
      expect(() => loadShardWeights(badPath, tempDir)).toThrow(/defaultDurationMs/);
      // Confirm real manifest parses cleanly as JSON text too.
      expect(JSON.parse(readFileSync(DEFAULT_WEIGHTS_PATH, "utf8")).schemaVersion).toBe(1);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("keeps a single Vitest invocation when quarantine entries are empty (INV-1)", () => {
    const emptyManifest = { version: 1, maxDurationDays: 7, entries: [] };
    const plan = buildShardExecutionPlan(["a.test.ts", "b.test.ts"], emptyManifest, {
      skipPretest: true,
      extraArgs: ["--reporter=dot"],
      platform: "linux",
      execPath: "/usr/bin/node",
    });
    expect(plan.quarantinedEntries).toEqual([]);
    expect(plan.invocations).toEqual([
      {
        kind: "normal",
        files: ["a.test.ts", "b.test.ts"],
        command: "/usr/bin/node",
        args: ["scripts/run-vitest.mjs", "run", "a.test.ts", "b.test.ts", "--reporter=dot"],
      },
    ]);
  });

  it("splits active quarantined files into a second pass with --retry=2 and banner metadata", () => {
    const manifest = {
      version: 1,
      maxDurationDays: 7,
      entries: [
        {
          testPath: "b.test.ts",
          owner: "platform-ci",
          reason: "Socket race",
          trackingRef: "#404",
          addedAt: "2026-11-20T00:00:00Z",
          expiresAt: "2026-11-26T00:00:00Z",
        },
      ],
    };

    const plan = buildShardExecutionPlan(["a.test.ts", "b.test.ts", "c.test.ts"], manifest, {
      skipPretest: true,
      extraArgs: ["--reporter=dot"],
      platform: "linux",
      execPath: "/usr/bin/node",
    });
    expect(plan.quarantinedEntries).toHaveLength(1);
    expect(plan.invocations).toEqual([
      {
        kind: "normal",
        files: ["a.test.ts", "c.test.ts"],
        command: "/usr/bin/node",
        args: ["scripts/run-vitest.mjs", "run", "a.test.ts", "c.test.ts", "--reporter=dot"],
      },
      {
        kind: "quarantined",
        files: ["b.test.ts"],
        command: "/usr/bin/node",
        args: ["scripts/run-vitest.mjs", "run", "b.test.ts", "--reporter=dot", "--retry=2"],
      },
    ]);

    expect(buildQuarantineRetryArgs(["--retry=5"])).toEqual(["--retry=5"]);
    expect(buildQuarantineRetryArgs(["--retry", "3"])).toEqual(["--retry", "3"]);
    expect(buildQuarantineRetryArgs(["--reporter=dot"])).toEqual(["--reporter=dot", "--retry=2"]);

    const banner = formatQuarantineBanner(plan.quarantinedEntries);
    expect(banner).toContain("[ci-quarantine]");
    expect(banner).toContain("b.test.ts");
    expect(banner).toContain("platform-ci");
    expect(banner).toContain("#404");
    expect(banner).toContain("2026-11-26T00:00:00Z");

    const calls: string[][] = [];
    const passBoth = runShardInvocations(plan.invocations, {
      spawnImpl: (_cmd, args) => {
        calls.push(args);
        return { status: 0 };
      },
    });
    expect(passBoth).toBe(0);
    expect(calls).toHaveLength(2);

    const failNormal = runShardInvocations(plan.invocations, {
      spawnImpl: (_cmd, args) => ({ status: args.includes("--retry=2") ? 0 : 1 }),
    });
    expect(failNormal).toBe(1);

    const failQuarantined = runShardInvocations(plan.invocations, {
      spawnImpl: (_cmd, args) => ({ status: args.includes("--retry=2") ? 2 : 0 }),
    });
    expect(failQuarantined).toBe(2);
  });

  it("writes, verifies, and fails closed on stale or tampered precomputed shard plans", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "ci-vitest-shard-plan-"));
    try {
      const weightsPath = join(tempDir, "weights.json");
      const excludePath = join(tempDir, "exclude.txt");
      const planPath = join(tempDir, "nested", "plan.json");
      const manifest = { defaultDurationMs: 100, durationsMs: { "a.test.ts": 1000, "b.test.ts": 500 } };
      writeFileSync(weightsPath, `${JSON.stringify(manifest)}\n`, "utf8");
      writeFileSync(excludePath, "ignored.test.ts\n", "utf8");

      const env = { OPENLUP_VITEST_EXCLUDE_FILE: excludePath };
      const weightsDigest = digestFileContents(weightsPath);
      const excludeDigest = resolveExcludeDigest(env, tempDir);
      expect(resolveExcludeDigest({}, tempDir)).toBe("none");

      expect(() => buildShardPlan([], 2, manifest, { weightsDigest, excludeDigest })).toThrow(/at least one test file/);
      const plan = buildShardPlan(["a.test.ts", "b.test.ts", "c.test.ts"], 2, manifest, { weightsDigest, excludeDigest });
      expect(plan.schemaVersion).toBe(SHARD_PLAN_SCHEMA_VERSION);
      writeShardPlan(planPath, plan, tempDir);

      const loaded = loadShardPlan(planPath, 2, { rootDir: tempDir, weightsPath, env });
      expect(loaded).toEqual(partitionShards(["a.test.ts", "b.test.ts", "c.test.ts"], 2, manifest));

      // Stale shard count, weights digest, or exclude digest must fail closed.
      expect(() => loadShardPlan(planPath, 3, { rootDir: tempDir, weightsPath, env })).toThrow(/built for 2 shards/);
      expect(() => loadShardPlan(planPath, 2, { rootDir: tempDir, weightsPath, env: {} })).toThrow(/excludeDigest/);

      writeFileSync(excludePath, "changed.test.ts\n", "utf8");
      expect(() => loadShardPlan(planPath, 2, { rootDir: tempDir, weightsPath, env })).toThrow(/excludeDigest/);
      writeFileSync(excludePath, "ignored.test.ts\n", "utf8");

      writeFileSync(weightsPath, `${JSON.stringify({ ...manifest, defaultDurationMs: 200 })}\n`, "utf8");
      expect(() => loadShardPlan(planPath, 2, { rootDir: tempDir, weightsPath, env })).toThrow(/weightsDigest/);
      writeFileSync(weightsPath, `${JSON.stringify(manifest)}\n`, "utf8");

      // Structural tampering: bad schemaVersion, duplicate files, path escape, non-canonical path, empty plan.
      const writeTampered = (patch: Record<string, unknown>) => {
        const bad = join(tempDir, "tampered.json");
        writeFileSync(bad, JSON.stringify({ ...plan, ...patch }), "utf8");
        return bad;
      };
      expect(() => loadShardPlan(writeTampered({ schemaVersion: 99 }), 2, { rootDir: tempDir, weightsPath, env })).toThrow(/schemaVersion/);
      expect(() => loadShardPlan(writeTampered({
        shards: [
          { shard: 1, estimatedDurationMs: 1000, files: ["a.test.ts"] },
          { shard: 2, estimatedDurationMs: 1000, files: ["a.test.ts"] },
        ],
      }), 2, { rootDir: tempDir, weightsPath, env })).toThrow(/duplicate test path/);
      expect(() => loadShardPlan(writeTampered({
        shards: [
          { shard: 1, estimatedDurationMs: 1000, files: ["../outside.test.ts"] },
          { shard: 2, estimatedDurationMs: 100, files: ["b.test.ts"] },
        ],
      }), 2, { rootDir: tempDir, weightsPath, env })).toThrow(/escapes repository root/);
      expect(() => loadShardPlan(writeTampered({
        shards: [
          { shard: 1, estimatedDurationMs: 1000, files: ["./a.test.ts"] },
          { shard: 2, estimatedDurationMs: 100, files: ["b.test.ts"] },
        ],
      }), 2, { rootDir: tempDir, weightsPath, env })).toThrow(/non-canonical test path/);
      expect(() => loadShardPlan(writeTampered({
        shards: [
          { shard: 1, estimatedDurationMs: 0, files: [] },
          { shard: 2, estimatedDurationMs: 0, files: [] },
        ],
      }), 2, { rootDir: tempDir, weightsPath, env })).toThrow(/0 test files/);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("consumes a precomputed --plan in CLI mode without invoking vitest list", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "ci-vitest-shard-cli-"));
    try {
      const planPath = join(tempDir, "plan.json");
      const manifest = loadShardWeights(DEFAULT_WEIGHTS_PATH);
      const weightsDigest = digestFileContents(DEFAULT_WEIGHTS_PATH);
      const plan = buildShardPlan(
        ["scripts/ci-vitest-shard.test.ts", "scripts/ci-vitest-duration-keys.test.ts"],
        2,
        manifest,
        { weightsDigest, excludeDigest: "none" },
      );
      writeShardPlan(planPath, plan);

      // Run with an empty PATH so any accidental npx/vitest list invocation would fail immediately.
      const result = spawnSync(
        process.execPath,
        ["scripts/ci-vitest-shard.mjs", "--shard", "1", "--total", "2", "--plan", planPath, "--print-files"],
        { cwd: process.cwd(), encoding: "utf8", env: { PATH: "" } },
      );
      expect(result.status).toBe(0);
      expect(result.stdout.trim().split("\n")).toEqual(plan.shards[0]!.files);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("exits 0 cleanly on partial-empty shards when fewer files remain than total shards", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "ci-vitest-shard-empty-"));
    try {
      const planPath = join(tempDir, "plan.json");
      const manifest = loadShardWeights(DEFAULT_WEIGHTS_PATH);
      const weightsDigest = digestFileContents(DEFAULT_WEIGHTS_PATH);
      const files = [
        "scripts/ci-vitest-shard.test.ts",
        "scripts/ci-vitest-duration-keys.test.ts",
        "scripts/ci-vitest-sequencer.test.ts",
      ];
      const plan = buildShardPlan(files, 8, manifest, { weightsDigest, excludeDigest: "none" });
      writeShardPlan(planPath, plan);

      const loaded = loadShardPlan(planPath, 8, { weightsPath: DEFAULT_WEIGHTS_PATH, env: {} });
      expect(loaded).toHaveLength(8);
      expect(loaded.slice(0, 3).every((entry) => entry.files.length === 1)).toBe(true);
      expect(loaded.slice(3).every((entry) => entry.files.length === 0)).toBe(true);

      const result = spawnSync(
        process.execPath,
        ["scripts/ci-vitest-shard.mjs", "--shard", "4", "--total", "8", "--plan", planPath],
        { cwd: process.cwd(), encoding: "utf8", env: { PATH: "" } },
      );
      expect(result.status).toBe(0);
      expect(result.stderr).toContain("0 files (nothing to run)");
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

describe("ci-vitest-shard single file retry", () => {
  const clean = { unhandledErrors: 0, reason: "failed" };

  it("retries only between one and ten failed files", () => {
    expect(decideFileRetry(["a.test.ts"], { runErrors: clean })).toEqual({ retry: true, files: ["a.test.ts"], reason: null });
    const ten = Array.from({ length: MAX_FLAKY_RETRY_FILES }, (_, index) => `f${index}.test.ts`);
    expect(decideFileRetry(ten, { runErrors: clean }).retry).toBe(true);
    expect(decideFileRetry([...ten, "extra.test.ts"], { runErrors: clean })).toMatchObject({ retry: false, files: [] });
    expect(decideFileRetry(null, { runErrors: clean })).toMatchObject({ retry: false, reason: "no readable test report" });
  });

  it("never retries away an error no test file accounts for", () => {
    expect(decideFileRetry(["a.test.ts"], { runErrors: { unhandledErrors: 1, reason: "failed" } }))
      .toEqual({ retry: false, files: [], reason: "1 error(s) not tied to a test file" });
    expect(decideFileRetry(["a.test.ts"], { runErrors: { unhandledErrors: 0, reason: "interrupted" } }))
      .toMatchObject({ retry: false, reason: "the run was interrupted" });
    expect(decideFileRetry(["a.test.ts"], { runErrors: null }))
      .toMatchObject({ retry: false, reason: "no readable run-error report" });
    expect(decideFileRetry(["a.test.ts"])).toMatchObject({ retry: false, reason: "no readable run-error report" });
    expect(decideFileRetry([], { runErrors: clean }))
      .toMatchObject({ retry: false, reason: "non-zero exit with no failed test file" });
  });

  it("passes after the retry only on a clean exit with no failed file or unattributed error, listing every retried file as flaky", () => {
    const passed = { unhandledErrors: 0, reason: "passed" };
    expect(settleFileRetry(["a.test.ts", "b.test.ts"], { status: 0, failedFiles: [], passedFiles: ["a.test.ts", "b.test.ts"], runErrors: passed }))
      .toEqual({ pass: true, flaky: ["a.test.ts", "b.test.ts"] });
    expect(settleFileRetry(["a.test.ts"], { status: 1, failedFiles: ["a.test.ts"], runErrors: clean })).toEqual({ pass: false, flaky: [] });
    expect(settleFileRetry(["a.test.ts"], { status: 1, failedFiles: [], runErrors: clean })).toEqual({ pass: false, flaky: [] });
    expect(settleFileRetry(["a.test.ts"], { status: 0, failedFiles: null, runErrors: passed })).toEqual({ pass: false, flaky: [] });
    expect(settleFileRetry(["a.test.ts"], { status: 0, failedFiles: [], passedFiles: ["a.test.ts"], runErrors: null })).toEqual({ pass: false, flaky: [] });
    expect(settleFileRetry(["a.test.ts"], { status: 0, failedFiles: [], passedFiles: ["a.test.ts"], runErrors: { unhandledErrors: 1, reason: "passed" } }))
      .toEqual({ pass: false, flaky: [] });
  });

  it("fails the retry unless every retried file appears in the rerun's report as passed", () => {
    const passed = { unhandledErrors: 0, reason: "passed" };
    // Missing from the report.
    expect(settleFileRetry(["a.test.ts", "b.test.ts"], { status: 0, failedFiles: [], passedFiles: ["a.test.ts"], runErrors: passed }))
      .toEqual({ pass: false, flaky: [] });
    expect(settleFileRetry(["a.test.ts"], { status: 0, failedFiles: [], passedFiles: null, runErrors: passed })).toEqual({ pass: false, flaky: [] });
    const dir = mkdtempSync(join(tmpdir(), "ci-vitest-retry-passed-"));
    try {
      const report = join(dir, "report.json");
      writeFileSync(report, JSON.stringify({ testResults: [
        { name: join(dir, "a.test.ts"), status: "passed", assertionResults: [{ status: "passed" }, { status: "skipped" }] },
        { name: join(dir, "skipped.test.ts"), status: "passed", assertionResults: [{ status: "skipped" }] },
        { name: join(dir, "empty.test.ts"), status: "passed", assertionResults: [] },
        { name: join(dir, "b.test.ts"), status: "failed", assertionResults: [{ status: "failed" }] },
      ] }));
      const files = readReportFiles(report, dir)!;
      expect(files).toEqual({ failed: ["b.test.ts"], passed: ["a.test.ts"] });
      // Skipped or not run: the shard fails.
      for (const file of ["skipped.test.ts", "empty.test.ts"]) {
        expect(settleFileRetry([file], { status: 0, failedFiles: [], passedFiles: files.passed, runErrors: passed }))
          .toEqual({ pass: false, flaky: [] });
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reads failed files and run errors from their reports and refuses unreadable reports", () => {
    const dir = mkdtempSync(join(tmpdir(), "ci-vitest-retry-report-"));
    try {
      const report = join(dir, "report.json");
      writeFileSync(report, JSON.stringify({ testResults: [
        { name: join(dir, "b.test.ts"), status: "failed" },
        { name: join(dir, "a.test.ts"), status: "passed" },
        { name: join(dir, "sub/c.test.ts"), status: "failed" },
      ] }));
      expect(readFailedFiles(report, dir)).toEqual(["b.test.ts", "sub/c.test.ts"]);
      expect(readFailedFiles(join(dir, "missing.json"), dir)).toBeNull();
      writeFileSync(report, "{");
      expect(readFailedFiles(report, dir)).toBeNull();
      writeFileSync(report, JSON.stringify({ testResults: [{ name: join(dir, "..", "x.test.ts"), status: "failed" }] }));
      expect(readFailedFiles(report, dir)).toBeNull();

      const errors = join(dir, "errors.json");
      writeFileSync(errors, JSON.stringify({ unhandledErrors: 2, reason: "failed" }));
      expect(readRunErrors(errors)).toEqual({ unhandledErrors: 2, reason: "failed" });
      writeFileSync(errors, JSON.stringify({ reason: "failed" }));
      expect(readRunErrors(errors)).toBeNull();
      expect(readRunErrors(join(dir, "missing.json"))).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("records unhandled errors and the run reason from Vitest's run end", () => {
    const dir = mkdtempSync(join(tmpdir(), "ci-vitest-run-errors-"));
    const path = join(dir, "errors.json");
    const previous = processEnvironment[RUN_ERRORS_REPORT_ENV];
    try {
      processEnvironment[RUN_ERRORS_REPORT_ENV] = path;
      new RunErrorsReporter().onTestRunEnd([], [new Error("unhandled rejection")], "failed");
      expect(readRunErrors(path)).toEqual({ unhandledErrors: 1, reason: "failed" });
    } finally {
      if (previous === undefined) delete processEnvironment[RUN_ERRORS_REPORT_ENV];
      else processEnvironment[RUN_ERRORS_REPORT_ENV] = previous;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps the default reporters next to the JSON and run-error reports and reruns only the failed files", () => {
    const runErrors = expect.stringMatching(/^--reporter=.*scripts\/ci-vitest-run-errors-reporter\.mjs$/u);
    expect(jsonReportArgs([], "/r.json", {})).toEqual(["--reporter=default", "--reporter=json", "--outputFile.json=/r.json", runErrors]);
    expect(jsonReportArgs([], "/r.json", { GITHUB_ACTIONS: "true" }))
      .toEqual(["--reporter=default", "--reporter=github-actions", "--reporter=json", "--outputFile.json=/r.json", runErrors]);
    expect(jsonReportArgs(["--reporter=dot"], "/r.json", {})).toEqual(["--reporter=json", "--outputFile.json=/r.json", runErrors]);
    const invocation = { kind: "normal", files: ["a.test.ts", "b.test.ts"], command: "node", args: ["run-vitest.mjs", "run", "a.test.ts", "b.test.ts", "--retry=2"] };
    expect(argsForFiles(invocation, ["b.test.ts"])).toEqual(["run-vitest.mjs", "run", "b.test.ts", "--retry=2"]);
  });

  type Attempt = { failed?: string[]; unhandledErrors?: number; status?: number };
  // Simulates Vitest: writes both reports for the files it was given and fails the listed ones.
  function fakeVitest(cwd: string, attempts: Attempt[]) {
    const calls: string[][] = [];
    const spawnImpl = (_command: string, args: string[], options: { env: Record<string, string> }) => {
      calls.push(args);
      const { failed = [], unhandledErrors = 0, status } = attempts[calls.length - 1] ?? {};
      const output = args.find((arg) => arg.startsWith("--outputFile.json="))!.slice("--outputFile.json=".length);
      const files = args.filter((arg) => arg.endsWith(".test.ts"));
      writeFileSync(output, JSON.stringify({ testResults: files.map((file) => ({
        name: join(cwd, file), status: failed.includes(file) ? "failed" : "passed",
        assertionResults: [{ status: failed.includes(file) ? "failed" : "passed" }] })) }));
      const exit = status ?? (failed.length > 0 || unhandledErrors > 0 ? 1 : 0);
      writeFileSync(options.env[RUN_ERRORS_REPORT_ENV], JSON.stringify({ unhandledErrors, reason: exit === 0 ? "passed" : "failed" }));
      return { status: exit };
    };
    return { calls, spawnImpl };
  }

  const invocation = (files: string[]) => [{ kind: "normal", files, command: "node", args: ["run-vitest.mjs", "run", ...files] }];

  it("reruns failed files once in the same job and reports them as flaky when they pass", () => {
    const cwd = mkdtempSync(join(tmpdir(), "ci-vitest-retry-cwd-"));
    try {
      const { calls, spawnImpl } = fakeVitest(cwd, [{ failed: ["b.test.ts"] }, {}]);
      const flaky: string[][] = [];
      const status = runShardInvocations(invocation(["a.test.ts", "b.test.ts"]), {
        cwd, env: {}, spawnImpl, retryFailedFiles: true, reportFlaky: (names: string[]) => flaky.push(names), log: () => {},
      });
      expect(status).toBe(0);
      expect(calls).toHaveLength(2);
      expect(calls[1].filter((arg) => arg.endsWith(".test.ts"))).toEqual(["b.test.ts"]);
      expect(flaky).toEqual([["b.test.ts"]]);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("reruns two or more failed files one after another, in normal and quarantined invocations", () => {
    const cwd = mkdtempSync(join(tmpdir(), "ci-vitest-retry-cwd-"));
    try {
      const options = { cwd, env: {}, retryFailedFiles: true, reportFlaky: () => {}, log: () => {} };
      const serial = "--no-file-parallelism";

      const pair = fakeVitest(cwd, [{ failed: ["a.test.ts", "b.test.ts"] }, {}]);
      expect(runShardInvocations(invocation(["a.test.ts", "b.test.ts", "c.test.ts"]), { ...options, spawnImpl: pair.spawnImpl })).toBe(0);
      expect(pair.calls[0]).not.toContain(serial);
      expect(pair.calls[1].slice(0, 5)).toEqual(["run-vitest.mjs", "run", "a.test.ts", "b.test.ts", serial]);

      const single = fakeVitest(cwd, [{ failed: ["b.test.ts"] }, {}]);
      expect(runShardInvocations(invocation(["a.test.ts", "b.test.ts"]), { ...options, spawnImpl: single.spawnImpl })).toBe(0);
      expect(single.calls[1]).not.toContain(serial);

      const quarantined = [{ kind: "quarantined", files: ["q1.test.ts", "q2.test.ts"], command: "node", args: ["run-vitest.mjs", "run", "q1.test.ts", "q2.test.ts", "--retry=2"] }];
      const both = fakeVitest(cwd, [{ failed: ["q1.test.ts", "q2.test.ts"] }, {}]);
      expect(runShardInvocations(quarantined, { ...options, spawnImpl: both.spawnImpl })).toBe(0);
      expect(both.calls[1].slice(0, 6)).toEqual(["run-vitest.mjs", "run", "q1.test.ts", "q2.test.ts", "--retry=2", serial]);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("keeps an explicit file-parallelism argument instead of adding a second one", () => {
    const invocation = { kind: "normal", files: ["a.test.ts", "b.test.ts"], command: "node", args: ["run-vitest.mjs", "run", "a.test.ts", "b.test.ts", "--fileParallelism=true"] };
    expect(retryArgsForFiles(invocation, ["a.test.ts", "b.test.ts"])).toEqual(invocation.args);
    expect(retryArgsForFiles({ ...invocation, args: ["run-vitest.mjs", "run", "a.test.ts", "b.test.ts", "--no-file-parallelism"] }, ["a.test.ts", "b.test.ts"]))
      .toEqual(["run-vitest.mjs", "run", "a.test.ts", "b.test.ts", "--no-file-parallelism"]);
    expect(retryArgsForFiles(invocation, ["b.test.ts"])).toEqual(["run-vitest.mjs", "run", "b.test.ts", "--fileParallelism=true"]);
  });

  it("fails without a further run on a failing retry, too many files, an unattributed error, or retry off", () => {
    const cwd = mkdtempSync(join(tmpdir(), "ci-vitest-retry-cwd-"));
    try {
      const options = { cwd, env: {}, retryFailedFiles: true, reportFlaky: () => { throw new Error("unexpected"); }, log: () => {} };

      const again = fakeVitest(cwd, [{ failed: ["b.test.ts"] }, { failed: ["b.test.ts"] }]);
      expect(runShardInvocations(invocation(["a.test.ts", "b.test.ts"]), { ...options, spawnImpl: again.spawnImpl })).toBe(1);
      expect(again.calls).toHaveLength(2);

      const files = Array.from({ length: MAX_FLAKY_RETRY_FILES + 1 }, (_, index) => `f${index}.test.ts`);
      const many = fakeVitest(cwd, [{ failed: files }]);
      expect(runShardInvocations(invocation(files), { ...options, spawnImpl: many.spawnImpl })).toBe(1);
      expect(many.calls).toHaveLength(1);

      // A failed file alongside an unhandled error: the error must not be retried away.
      const unhandled = fakeVitest(cwd, [{ failed: ["a.test.ts"], unhandledErrors: 1 }, {}]);
      expect(runShardInvocations(invocation(["a.test.ts", "b.test.ts"]), { ...options, spawnImpl: unhandled.spawnImpl })).toBe(1);
      expect(unhandled.calls).toHaveLength(1);

      const unattributed = fakeVitest(cwd, [{ status: 1 }]);
      expect(runShardInvocations(invocation(["a.test.ts"]), { ...options, spawnImpl: unattributed.spawnImpl })).toBe(1);
      expect(unattributed.calls).toHaveLength(1);

      const local: string[][] = [];
      expect(runShardInvocations(invocation(["a.test.ts"]), {
        cwd, env: {}, spawnImpl: (_command: string, args: string[]) => { local.push(args); return { status: 1 }; },
      })).toBe(1);
      expect(local).toEqual([["run-vitest.mjs", "run", "a.test.ts"]]);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});

describe("Git-fixture suite census", () => {
  // A test file that imports a landing or Git-fixture helper, or clones a repository.
  const SIGNALS = [
    /from\s+["'][^"']*fixtures\/(?:agent-review-derived-fixture|preflight-integration-fixture|landing-test-environment)(?:\.ts)?["']/u,
    /from\s+["'][^"']*agent-review-landing\.mjs["']/u,
    /["']clone["']\s*,\s*["']-/u,
    /\bgit\s+clone\b/u,
  ];
  // Signal users that stay outside GIT_FIXTURE_SUITES: none runs for minutes or builds.
  const EXEMPT: Record<string, string> = {
    "examples/neutral-store/test/shipping-change.test.ts": "Node starter test clones one local repository with a single settings file and runs no install or build",
    "scripts/agent-review-registry.test.ts": "landingMerge with a stubbed runCommand on small synthetic repositories; no npm, build or typecheck",
    "scripts/documentation-cli.test.ts": "shallow clones of small synthetic repositories; about 20 s",
    "scripts/installation-inventory-refresh.test.ts": "imports inventory path helpers only; no Git",
    "scripts/packages/registry-tutorial-workflow.test.ts": "one clone of a small synthetic origin; about 5 s",
    "scripts/packages/release-workflow-authenticity.test.ts": "checkout clones of small synthetic origins; about 8 s",
    "scripts/packages/set-release.test.ts": "one tiny local clone for offline dispatch replay, no install or build in the clone, about 63 s for the suite",
    "scripts/preflight.test.ts": "landing helpers on small synthetic repositories; about 30 s",
    "scripts/public-ci-reuse.test.ts": "one local clone of a tiny synthetic repository; about 2 s",
  };

  it("lists every landing or Git-fixture test file as a suite or a reasoned exemption, and nothing else", () => {
    const files = execFileSync("git", ["ls-files", "-z", "--", "*.test.ts", "*.test.tsx", "*.test.mts", "*.test.mjs", "*.test.js"], { encoding: "utf8" })
      .split("\0").filter(Boolean);
    expect(files.length).toBeGreaterThan(2000);
    const users = files.filter((file) => SIGNALS.some((signal) => signal.test(readFileSync(file, "utf8")))).sort();
    const listed = new Set<string>([...GIT_FIXTURE_SUITES, ...Object.keys(EXEMPT)]);
    expect(users.filter((file) => !listed.has(file)), "add to GIT_FIXTURE_SUITES or EXEMPT with a reason").toEqual([]);
    expect(Object.keys(EXEMPT).filter((file) => !users.includes(file)), "stale exemption").toEqual([]);
    expect(GIT_FIXTURE_SUITES.filter((file) => file in EXEMPT)).toEqual([]);
    expect(GIT_FIXTURE_SUITES.filter((file) => !existsSync(file) || !files.includes(file)), "listed suite is not a tracked test file").toEqual([]);
    expect([...GIT_FIXTURE_SUITES].sort()).toEqual(GIT_FIXTURE_SUITES);
    expect(PACKED_DOCKER_SUITES.filter((file) => !existsSync(file) || !files.includes(file)), "packed-Docker suite is not a tracked test file").toEqual([]);
    expect([...PACKED_DOCKER_SUITES].sort()).toEqual(PACKED_DOCKER_SUITES);
    expect(PACKED_DOCKER_SUITES.filter((file) => (GIT_FIXTURE_SUITES as readonly string[]).includes(file))).toEqual([]);
  });
});

describe("ci-vitest-duration-reporter and median weight refresh", () => {
  it("writes deterministic per-shard duration JSON with single-owner keys and budgetPressure, and no-ops when unset", () => {
    const dir = mkdtempSync(join(tmpdir(), "ci-vitest-duration-"));
    const previousReport = processEnvironment[DURATION_REPORT_ENV];
    const previousShard = processEnvironment[DURATION_SHARD_ENV];
    const previousTotal = processEnvironment[DURATION_TOTAL_SHARDS_ENV];
    try {
      const reportPath = join(dir, "nested", "durations.json");
      delete processEnvironment[DURATION_REPORT_ENV];
      const reporter = new DurationReporter();
      reporter.onInit({ config: { root: dir, coverage: { enabled: false } } });
      reporter.onTestRunEnd([{ moduleId: join(dir, "scripts/a.test.ts"), project: { name: "node" }, diagnostic: () => ({ duration: 1200 }) }]);
      expect(existsSync(reportPath)).toBe(false);

      const weightsManifest = { defaultDurationMs: 20, durationsMs: { "scripts/a.test.ts": 10_000, "tests/postgres/p.test.ts": 1_000 } };
      const built = buildDurationReport(
        [
          { moduleId: join(dir, "scripts/a.test.ts"), project: { name: "node" }, diagnostic: () => ({ duration: 12_000.4 }) },
          { moduleId: join(dir, "tests/postgres/p.test.ts"), project: { name: "node-forks" }, diagnostic: () => ({ duration: 15_000 }) },
          { moduleId: join(dir, "scripts/unpinned.test.ts"), project: { name: "node" }, diagnostic: () => ({ duration: 500 }) },
          { moduleId: join(dir, "..", "outside.test.ts"), project: { name: "node" }, diagnostic: () => ({ duration: 50 }) },
        ],
        {
          rootDir: dir,
          env: { CI: "true", [DURATION_SHARD_ENV]: "3", [DURATION_TOTAL_SHARDS_ENV]: "10" },
          weightsManifest,
          coverageRun: false,
          arch: "arm64",
          node: "v24.21.0",
        },
      );
      expect(built).toEqual({
        schemaVersion: DURATION_REPORT_SCHEMA_VERSION,
        arch: "arm64",
        node: "v24.21.0",
        shard: 3,
        totalShards: 10,
        files: [
          {
            key: digestKeyForPath("scripts/a.test.ts"),
            path: "scripts/a.test.ts",
            project: "node",
            durationMs: 12_000,
            pinnedMs: 10_000,
            budgetMs: 30_000,
            budgetPressure: 0.4,
          },
          {
            key: digestKeyForPath("scripts/unpinned.test.ts"),
            path: "scripts/unpinned.test.ts",
            project: "node",
            durationMs: 500,
            pinnedMs: 0,
            budgetMs: 30_000,
            budgetPressure: 500 / 30_000,
          },
          {
            key: digestKeyForPath("tests/postgres/p.test.ts"),
            path: "tests/postgres/p.test.ts",
            project: "node-forks",
            durationMs: 15_000,
            pinnedMs: 1_000,
            budgetMs: 60_000,
            budgetPressure: 0.25,
          },
        ],
      });

      processEnvironment[DURATION_REPORT_ENV] = reportPath;
      processEnvironment[DURATION_SHARD_ENV] = "2";
      processEnvironment[DURATION_TOTAL_SHARDS_ENV] = "10";
      reporter.onTestRunEnd([
        { moduleId: join(dir, "scripts/a.test.ts"), project: { name: "node" }, diagnostic: () => ({ duration: 250 }) },
      ]);
      const disk = readDurationReport(reportPath);
      expect(disk?.schemaVersion).toBe(1);
      expect(disk?.shard).toBe(2);
      expect(disk?.totalShards).toBe(10);
      expect(disk?.files).toHaveLength(1);
      expect(disk?.files[0]?.path).toBe("scripts/a.test.ts");
      expect(readDurationReport(join(dir, "missing.json"))).toBeNull();
    } finally {
      if (previousReport === undefined) delete processEnvironment[DURATION_REPORT_ENV];
      else processEnvironment[DURATION_REPORT_ENV] = previousReport;
      if (previousShard === undefined) delete processEnvironment[DURATION_SHARD_ENV];
      else processEnvironment[DURATION_SHARD_ENV] = previousShard;
      if (previousTotal === undefined) delete processEnvironment[DURATION_TOTAL_SHARDS_ENV];
      else processEnvironment[DURATION_TOTAL_SHARDS_ENV] = previousTotal;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("emits early warnings at budgetPressure >= 0.75 or duration >= 2.0x pinnedMs to stderr and step summary", () => {
    const report = {
      schemaVersion: 1,
      arch: "arm64",
      node: "v24.21.0",
      shard: 4,
      totalShards: 10,
      files: [
        { key: digestKeyForPath("scripts/healthy.test.ts"), path: "scripts/healthy.test.ts", durationMs: 1_000, pinnedMs: 900, budgetMs: 30_000, budgetPressure: 1_000 / 30_000 },
        { key: digestKeyForPath("scripts/pressure.test.ts"), path: "scripts/pressure.test.ts", durationMs: 22_500, pinnedMs: 20_000, budgetMs: 30_000, budgetPressure: 0.75 },
        { key: digestKeyForPath("scripts/drift.test.ts"), path: "scripts/drift.test.ts", durationMs: 4_000, pinnedMs: 2_000, budgetMs: 30_000, budgetPressure: 4_000 / 30_000 },
      ],
    };
    const warnings = collectDurationWarnings(report);
    expect(warnings.map((item) => item.path)).toEqual(["scripts/pressure.test.ts", "scripts/drift.test.ts"]);
    expect(warnings[0]?.reasons).toEqual(["pressure 75%"]);
    expect(warnings[1]?.reasons).toEqual(["2.0x pinned"]);

    const logged: string[] = [];
    const appended: Array<{ path: string; body: string }> = [];
    reportDurationWarnings(report, {
      env: { GITHUB_STEP_SUMMARY: "/tmp/summary.md" },
      log: (line: string) => logged.push(line),
      append: (path: string, body: string) => appended.push({ path, body }),
    });
    expect(logged.join("\n")).toContain("shard 4/10");
    expect(logged.join("\n")).toContain("scripts/pressure.test.ts");
    expect(logged.join("\n")).toContain("scripts/drift.test.ts");
    expect(logged.join("\n")).not.toContain("scripts/healthy.test.ts");
    expect(appended).toHaveLength(1);
    expect(appended[0]?.body.startsWith("\n### Vitest duration warnings")).toBe(true);
    expect(appended[0]?.body).toContain("| Test file | Duration | Pinned | Budget | Pressure | Trigger |");
  });

  it("attaches duration reporter when OPENLUP_VITEST_DURATION_REPORT is set and never lets retries overwrite it", () => {
    const dir = mkdtempSync(join(tmpdir(), "ci-vitest-shard-dur-"));
    try {
      const durationPath = join(dir, "durations.json");
      const durationMatcher = expect.stringMatching(/^--reporter=.*scripts\/ci-vitest-duration-reporter\.mjs$/u);
      expect(jsonReportArgs([], "/r.json", { [DURATION_REPORT_ENV]: durationPath }))
        .toEqual(["--reporter=default", "--reporter=json", "--outputFile.json=/r.json", expect.stringMatching(/ci-vitest-run-errors-reporter\.mjs$/u), durationMatcher]);

      const calls: Array<{ args: string[]; hasDurationEnv: boolean }> = [];
      const status = runShardInvocations(
        [{ kind: "normal", files: ["a.test.ts"], command: "node", args: ["run-vitest.mjs", "run", "a.test.ts"] }],
        {
          cwd: dir,
          env: { [DURATION_REPORT_ENV]: durationPath },
          retryFailedFiles: true,
          reportFlaky: () => {},
          log: () => {},
          spawnImpl: (_cmd: string, args: string[], options: { env: Record<string, string> }) => {
            calls.push({ args, hasDurationEnv: Boolean(options.env[DURATION_REPORT_ENV]) });
            const out = args.find((arg) => arg.startsWith("--outputFile.json="))!.slice("--outputFile.json=".length);
            if (calls.length === 1) {
              writeFileSync(out, JSON.stringify({ testResults: [{ name: join(dir, "a.test.ts"), status: "failed", assertionResults: [{ status: "failed" }] }] }));
              writeFileSync(options.env[RUN_ERRORS_REPORT_ENV], JSON.stringify({ unhandledErrors: 0, reason: "failed" }));
              writeFileSync(durationPath, JSON.stringify({ schemaVersion: 1, arch: "arm64", node: "v24.21.0", shard: 1, totalShards: 10, files: [] }));
              return { status: 1 };
            }
            writeFileSync(out, JSON.stringify({ testResults: [{ name: join(dir, "a.test.ts"), status: "passed", assertionResults: [{ status: "passed" }] }] }));
            writeFileSync(options.env[RUN_ERRORS_REPORT_ENV], JSON.stringify({ unhandledErrors: 0, reason: "passed" }));
            return { status: 0 };
          },
        },
      );
      expect(status).toBe(0);
      expect(calls).toHaveLength(2);
      expect(calls[0]?.hasDurationEnv).toBe(true);
      expect(calls[0]?.args.some((arg) => arg.includes("ci-vitest-duration-reporter.mjs"))).toBe(true);
      expect(calls[1]?.hasDurationEnv).toBe(false);
      expect(calls[1]?.args.some((arg) => arg.includes("ci-vitest-duration-reporter.mjs"))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("computes outlier-resistant medians across >=5 matching-arch green merge_group/push runs, prunes deleted files, and preserves plain keys", () => {
    expect(computeMedian([50, 10, 30])).toBe(30);
    expect(computeMedian([10, 20, 30, 40])).toBe(25);
    expect(() => computeMedian([])).toThrow(/empty sample set/);

    expect(parseRefreshMedianArgs(["--refresh-weights-median"])).toEqual({
      runs: 5,
      arch: "arm64",
      write: false,
      weightsPath: DEFAULT_WEIGHTS_PATH,
      inputDir: null,
    });
    expect(parseRefreshMedianArgs(["--refresh-weights-median", "--runs=7", "--arch=x64", "--write", "--input-dir", "/tmp/d"])).toEqual({
      runs: 7,
      arch: "x64",
      write: true,
      weightsPath: DEFAULT_WEIGHTS_PATH,
      inputDir: "/tmp/d",
    });
    expect(() => parseRefreshMedianArgs(["--refresh-weights-median", "--runs", "4"])).toThrow(/>= 5/);
    expect(() => parseRefreshMedianArgs(["--refresh-weights-median", "--bogus"])).toThrow(/Unknown option/);

    const makeRun = (event: string, conclusion: string, arch: string, existingMs: number, newMs: number) => ({
      event,
      conclusion,
      shards: [
        {
          schemaVersion: 1,
          arch,
          files: [
            { path: "scripts/existing.test.ts", durationMs: existingMs },
            { path: "scripts/new.test.ts", durationMs: newMs },
            { path: "scripts/deleted.test.ts", durationMs: 999 },
          ],
        },
      ],
    });
    const runs = [
      makeRun("merge_group", "success", "arm64", 100, 500),
      makeRun("push", "success", "arm64", 102, 510),
      makeRun("merge_group", "success", "arm64", 104, 520),
      makeRun("push", "success", "arm64", 106, 530),
      // Huge outlier on 5th run should NOT move the median away from 104 / 520.
      makeRun("merge_group", "success", "arm64", 99_999, 540),
      // Non-eligible runs must be ignored.
      makeRun("pull_request", "success", "arm64", 1, 1),
      makeRun("merge_group", "failure", "arm64", 1, 1),
      makeRun("push", "success", "x64", 1, 1),
    ];
    const files = new Set(["scripts/existing.test.ts", "scripts/new.test.ts", "scripts/unmeasured.test.ts"]);
    const manifest = {
      defaultDurationMs: 18,
      durationsMs: {
        "scripts/existing.test.ts": 50,
        "scripts/unmeasured.test.ts": 77,
        "scripts/deleted.test.ts": 1234,
        [digestKeyForPath("scripts/deleted-digest.test.ts")]: 5678,
      },
    };
    const result = refreshShardWeightsFromArtifacts(runs, manifest, files, { minRuns: 5, arch: "arm64" });
    expect(result.runsUsed).toBe(5);
    expect(result.measured).toBe(2);
    expect(result.pruned).toBe(2);
    expect(result.weights.durationsMs).toEqual({
      "scripts/existing.test.ts": 104,
      "scripts/unmeasured.test.ts": 77,
      [digestKeyForPath("scripts/new.test.ts")]: 520,
    });
    expect(() => refreshShardWeightsFromArtifacts(runs.slice(0, 4), manifest, files, { minRuns: 5, arch: "arm64" }))
      .toThrow(/Need at least 5 green merge_group\/push runs for arch=arm64, found 4/);

    // Missing event or conclusion must fail closed (cannot pad matchingRuns to bypass >= 5).
    const missingMetaRuns = [
      ...runs.slice(0, 4),
      { conclusion: "success", shards: [{ schemaVersion: 1, arch: "arm64", files: [{ path: "scripts/existing.test.ts", durationMs: 100 }] }] },
      { event: "merge_group", shards: [{ schemaVersion: 1, arch: "arm64", files: [{ path: "scripts/existing.test.ts", durationMs: 100 }] }] },
      { shards: [{ schemaVersion: 1, arch: "arm64", files: [{ path: "scripts/existing.test.ts", durationMs: 100 }] }] },
    ];
    expect(() => refreshShardWeightsFromArtifacts(missingMetaRuns, manifest, files, { minRuns: 5, arch: "arm64" }))
      .toThrow(/Need at least 5 green merge_group\/push runs for arch=arm64, found 4/);

    // Empty shards or shards with no live entries must not count toward matchingRuns.
    const emptyShardRuns = [
      ...runs.slice(0, 4),
      { event: "merge_group", conclusion: "success", shards: [{ schemaVersion: 1, arch: "arm64", files: [] }] },
      { event: "push", conclusion: "success", shards: [{ schemaVersion: 1, arch: "arm64", files: [{ path: "scripts/deleted.test.ts", durationMs: 50 }] }] },
    ];
    expect(() => refreshShardWeightsFromArtifacts(emptyShardRuns, manifest, files, { minRuns: 5, arch: "arm64" }))
      .toThrow(/Need at least 5 green merge_group\/push runs for arch=arm64, found 4/);
  });

  it("deduplicates plain and sha256 digest aliases in both refreshShardWeights and refreshShardWeightsFromArtifacts", () => {
    const measuredDual = "scripts/dual-measured.test.ts";
    const unmeasuredDual = "scripts/dual-unmeasured.test.ts";
    const digestOnly = "scripts/digest-only.test.ts";
    const files = new Set([measuredDual, unmeasuredDual, digestOnly]);
    const manifest = {
      defaultDurationMs: 18,
      durationsMs: {
        [measuredDual]: 100,
        [digestKeyForPath(measuredDual)]: 400,
        [unmeasuredDual]: 150,
        [digestKeyForPath(unmeasuredDual)]: 500,
        [digestKeyForPath(digestOnly)]: 250,
      },
    };

    const log = [
      `✓ node ${measuredDual} (2 tests) 220ms`,
      `✓ node ${digestOnly} (1 test) 310ms`,
    ].join("\n");
    const logResult = refreshShardWeights(log, manifest, files);
    expect(logResult.weights.durationsMs).toEqual({
      [measuredDual]: 220,
      [unmeasuredDual]: 500,
      [digestKeyForPath(digestOnly)]: 310,
    });

    const artifactRuns = [1, 2, 3, 4, 5].map((index) => ({
      event: index % 2 === 0 ? "push" : "merge_group",
      conclusion: "success",
      shards: [{
        schemaVersion: 1,
        arch: "arm64",
        files: [
          { path: measuredDual, durationMs: 200 + index * 10 },
          { path: digestOnly, durationMs: 300 + index * 10 },
        ],
      }],
    }));
    const artifactResult = refreshShardWeightsFromArtifacts(artifactRuns, manifest, files, { minRuns: 5, arch: "arm64" });
    expect(artifactResult.pruned).toBe(2);
    expect(artifactResult.weights.durationsMs).toEqual({
      [measuredDual]: 230,
      [unmeasuredDual]: 500,
      [digestKeyForPath(digestOnly)]: 330,
    });
  });

  it("loads only metadata-backed run wrappers or run.json subdirectories and rejects malformed or bare shard JSON", () => {
    const dir = mkdtempSync(join(tmpdir(), "ci-vitest-dur-dir-"));
    try {
      const wrapperPath = join(dir, "run-wrapper.json");
      writeFileSync(wrapperPath, JSON.stringify({
        event: "merge_group",
        conclusion: "success",
        shards: [{ schemaVersion: 1, arch: "arm64", files: [{ path: "scripts/existing.test.ts", durationMs: 120 }] }],
      }), "utf8");
      const subDir = join(dir, "run-2");
      mkdirSync(join(subDir, "vitest-durations-1"), { recursive: true });
      writeFileSync(join(subDir, "run.json"), JSON.stringify({ event: "push", conclusion: "success" }), "utf8");
      writeFileSync(join(subDir, "vitest-durations-1", "report.json"), JSON.stringify({
        schemaVersion: 1,
        arch: "arm64",
        files: [{ path: "scripts/existing.test.ts", durationMs: 140 }],
      }), "utf8");

      const loaded = loadDurationRunsFromDirectory(dir);
      expect(loaded).toHaveLength(2);
      expect(loaded[0]?.event).toBe("push");
      expect(loaded[0]?.shards).toHaveLength(1);
      expect(loaded[1]?.event).toBe("merge_group");
      expect(loaded[1]?.shards).toHaveLength(1);

      const bareDir = mkdtempSync(join(tmpdir(), "ci-vitest-dur-bare-"));
      const missingMetaDir = mkdtempSync(join(tmpdir(), "ci-vitest-dur-nometa-"));
      const malformedDir = mkdtempSync(join(tmpdir(), "ci-vitest-dur-bad-"));
      try {
        writeFileSync(join(bareDir, "vitest-durations-1.json"), JSON.stringify({
          schemaVersion: 1,
          arch: "arm64",
          files: [{ path: "scripts/existing.test.ts", durationMs: 100 }],
        }), "utf8");
        expect(() => loadDurationRunsFromDirectory(bareDir)).toThrow(/bare shard JSON files without run metadata/);

        mkdirSync(join(missingMetaDir, "run-1"), { recursive: true });
        writeFileSync(join(missingMetaDir, "run-1", "shard.json"), JSON.stringify({
          schemaVersion: 1,
          arch: "arm64",
          files: [],
        }), "utf8");
        expect(() => loadDurationRunsFromDirectory(missingMetaDir)).toThrow(/missing required run\.json/);

        writeFileSync(join(malformedDir, "broken.json"), "{not-json", "utf8");
        expect(() => loadDurationRunsFromDirectory(malformedDir)).toThrow(/Failed to parse duration JSON/);
      } finally {
        rmSync(bareDir, { recursive: true, force: true });
        rmSync(missingMetaDir, { recursive: true, force: true });
        rmSync(malformedDir, { recursive: true, force: true });
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("queries merge_group and push separately, deduplicates newest-first, and validates databaseId in fetchDurationRunsFromGh", () => {
    const eventsQueried: string[] = [];
    const execOk = (_cmd: string, args: string[]) => {
      if (args[1] === "list") {
        const event = args[args.indexOf("--event") + 1];
        eventsQueried.push(event);
        if (event === "merge_group") {
          return JSON.stringify([
            { databaseId: 20, event: "merge_group", conclusion: "success", createdAt: "2024-01-15T12:00:00Z" },
            { databaseId: 10, event: "merge_group", conclusion: "success", createdAt: "2024-01-15T10:00:00Z" },
          ]);
        }
        return JSON.stringify([
          { databaseId: 20, event: "push", conclusion: "success", createdAt: "2024-01-15T12:00:00Z" },
          { databaseId: 30, event: "push", conclusion: "success", createdAt: "2024-01-15T13:00:00Z" },
        ]);
      }
      if (args[1] === "download") {
        const outDir = args[args.indexOf("--dir") + 1];
        mkdirSync(outDir, { recursive: true });
        writeFileSync(join(outDir, "shard.json"), JSON.stringify({
          schemaVersion: 1,
          arch: "arm64",
          files: [{ path: "scripts/existing.test.ts", durationMs: Number(args[2]) }],
        }), "utf8");
        return "";
      }
      throw new Error(`Unexpected gh args: ${args.join(" ")}`);
    };

    const fetched = fetchDurationRunsFromGh({ runs: 5, arch: "arm64", execImpl: execOk });
    expect(eventsQueried).toEqual(["merge_group", "push"]);
    expect(fetched.map((r) => r.runId)).toEqual([30, 20, 10]);

    const execBadId = (_cmd: string, args: string[]) => {
      if (args[1] === "list") {
        return JSON.stringify([{ databaseId: "--help", event: "merge_group", conclusion: "success", createdAt: "2024-01-15T12:00:00Z" }]);
      }
      throw new Error("Should not download invalid databaseId");
    };
    expect(() => fetchDurationRunsFromGh({ runs: 5, arch: "arm64", execImpl: execBadId })).toThrow(/invalid databaseId/);
  });

  it("ignores --refresh-weights-median when passed after --", () => {
    const result = spawnSync(
      process.execPath,
      ["scripts/ci-vitest-shard.mjs", "--shard", "1", "--total", "2", "--", "--refresh-weights-median"],
      { cwd: process.cwd(), encoding: "utf8", env: { PATH: "" } },
    );
    expect(result.status).not.toBe(0);
    expect(result.stderr).not.toContain("--refresh-weights-median");
  });
});
