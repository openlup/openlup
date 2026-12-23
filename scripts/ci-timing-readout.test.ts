import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  classifyReuseHit,
  computeTimingReadout,
  formatTimingReadoutMarkdown,
  parseTimingReadoutArgs,
  percentile,
} from "./ci-timing-readout.mjs";

const FIXTURE_RUNS = [
  {
    databaseId: 101,
    event: "merge_group",
    conclusion: "success",
    jobs: [
      { name: "reuse-gate", conclusion: "success", startedAt: "2024-01-15T10:00:00Z", completedAt: "2024-01-15T10:00:20Z" },
      { name: "typecheck", conclusion: "success", startedAt: "2024-01-15T10:00:20Z", completedAt: "2024-01-15T10:02:20Z" },
      { name: "test-full-shard (1/10)", conclusion: "success", startedAt: "2024-01-15T10:00:20Z", completedAt: "2024-01-15T10:03:20Z" },
      { name: "test-full-shard (2/10)", conclusion: "success", startedAt: "2024-01-15T10:00:20Z", completedAt: "2024-01-15T10:01:20Z" },
    ],
  },
  {
    databaseId: 102,
    event: "push",
    conclusion: "success",
    jobs: [
      { name: "reuse-gate", conclusion: "success", startedAt: "2024-01-15T11:00:00Z", completedAt: "2024-01-15T11:00:10Z" },
      { name: "typecheck", conclusion: "skipped", startedAt: "2024-01-15T11:00:10Z", completedAt: "2024-01-15T11:00:10Z" },
      { name: "test-full-shard (1/10)", conclusion: "skipped", startedAt: "2024-01-15T11:00:10Z", completedAt: "2024-01-15T11:00:10Z" },
    ],
  },
  {
    databaseId: 103,
    event: "pull_request",
    conclusion: "success",
    jobs: [
      { name: "typecheck", conclusion: "success", startedAt: "2024-01-15T12:00:00Z", completedAt: "2024-01-15T12:04:00Z" },
      { name: "test-full-shard (1/10)", conclusion: "success", startedAt: "2024-01-15T12:00:00Z", completedAt: "2024-01-15T12:05:00Z" },
      { name: "test-full-shard (2/10)", conclusion: "success", startedAt: "2024-01-15T12:00:00Z", completedAt: "2024-01-15T12:05:00Z" },
    ],
  },
];

describe("ci-timing-readout", () => {
  it("computes percentiles, reuse-gate hits, per-job stats, shard skew, and runner-minutes", () => {
    expect(percentile([], 50)).toBe(0);
    expect(percentile([10, 20, 30, 40, 50], 50)).toBe(30);
    expect(percentile([10, 20, 30, 40, 50], 90)).toBe(50);

    expect(classifyReuseHit(FIXTURE_RUNS[0])).toBe(false);
    expect(classifyReuseHit(FIXTURE_RUNS[1])).toBe(true);
    expect(classifyReuseHit(FIXTURE_RUNS[2])).toBeNull();
    expect(classifyReuseHit({ reused: true, jobs: [] })).toBe(true);
    expect(classifyReuseHit({ reused: false, jobs: [{ name: "reuse-gate", conclusion: "success" }] })).toBe(false);

    // Real published-tree-ci.yml job shapes (typecheck never skips at job level on reuse).
    expect(classifyReuseHit({
      event: "merge_group",
      conclusion: "success",
      jobs: [
        { name: "reuse-gate", conclusion: "success", startedAt: "2024-01-15T10:00:00Z", completedAt: "2024-01-15T10:00:10Z" },
        { name: "scope-gate", conclusion: "success", startedAt: "2024-01-15T10:00:00Z", completedAt: "2024-01-15T10:00:15Z" },
        { name: "typecheck", conclusion: "success", startedAt: "2024-01-15T10:00:10Z", completedAt: "2024-01-15T10:00:12Z" },
        { name: "test-prep", conclusion: "skipped", startedAt: "2024-01-15T10:00:15Z", completedAt: "2024-01-15T10:00:15Z" },
        { name: "test-full-shard", conclusion: "skipped", startedAt: "2024-01-15T10:00:15Z", completedAt: "2024-01-15T10:00:15Z" },
      ],
    })).toBe(true);
    expect(classifyReuseHit({
      event: "merge_group",
      conclusion: "success",
      jobs: [
        { name: "reuse-gate", conclusion: "success", startedAt: "2024-01-15T10:00:00Z", completedAt: "2024-01-15T10:00:10Z" },
        { name: "scope-gate", conclusion: "success", startedAt: "2024-01-15T10:00:00Z", completedAt: "2024-01-15T10:00:15Z" },
        { name: "typecheck", conclusion: "success", startedAt: "2024-01-15T10:00:10Z", completedAt: "2024-01-15T10:02:00Z" },
        { name: "test-prep", conclusion: "success", startedAt: "2024-01-15T10:00:15Z", completedAt: "2024-01-15T10:01:00Z" },
        { name: "test-full-shard (1/10)", conclusion: "success", startedAt: "2024-01-15T10:01:00Z", completedAt: "2024-01-15T10:04:00Z" },
      ],
    })).toBe(false);
    expect(classifyReuseHit({
      event: "merge_group",
      conclusion: "failure",
      jobs: [
        { name: "reuse-gate", conclusion: "success", startedAt: "2024-01-15T10:00:00Z", completedAt: "2024-01-15T10:00:10Z" },
        { name: "scope-gate", conclusion: "success", startedAt: "2024-01-15T10:00:00Z", completedAt: "2024-01-15T10:00:15Z" },
        { name: "test-prep", conclusion: "failure", startedAt: "2024-01-15T10:00:15Z", completedAt: "2024-01-15T10:00:45Z" },
        { name: "test-full-shard (1/10)", conclusion: "skipped", startedAt: "2024-01-15T10:00:45Z", completedAt: "2024-01-15T10:00:45Z" },
      ],
    })).toBe(false);
    expect(classifyReuseHit({
      event: "pull_request",
      conclusion: "success",
      jobs: [
        { name: "reuse-gate", conclusion: "skipped", startedAt: "2024-01-15T12:00:00Z", completedAt: "2024-01-15T12:00:00Z" },
        { name: "scope-gate", conclusion: "success", startedAt: "2024-01-15T12:00:00Z", completedAt: "2024-01-15T12:00:15Z" },
        { name: "test-prep", conclusion: "skipped", startedAt: "2024-01-15T12:00:15Z", completedAt: "2024-01-15T12:00:15Z" },
      ],
    })).toBeNull();
    expect(classifyReuseHit({
      event: "push",
      conclusion: "failure",
      jobs: [
        { name: "reuse-gate", conclusion: "success" },
        { name: "scope-gate", conclusion: "failure" },
        { name: "test-prep", conclusion: "skipped" },
        { name: "test-full-shard", conclusion: "skipped" },
      ],
    })).toBe(false);
    expect(classifyReuseHit({
      event: "push",
      conclusion: "cancelled",
      jobs: [
        { name: "reuse-gate", conclusion: "success" },
        { name: "scope-gate", conclusion: "success" },
        { name: "test-prep", conclusion: "skipped" },
      ],
    })).toBe(false);
    expect(classifyReuseHit({
      event: "push",
      conclusion: "failure",
      jobs: [
        { name: "reuse-gate", conclusion: "success" },
        { name: "typecheck", conclusion: "failure" },
        { name: "test-full-shard", conclusion: "skipped" },
      ],
    })).toBe(false);
    expect(classifyReuseHit({
      event: "push",
      conclusion: "success",
      jobs: [
        { name: "reuse-gate", conclusion: "success" },
        { name: "typecheck", conclusion: "success" },
        { name: "test-full-shard (${{ matrix.shard }}/10)", conclusion: "skipped" },
      ],
    })).toBe(true);

    const readout = computeTimingReadout(FIXTURE_RUNS);
    expect(readout.runsAnalyzed).toBe(3);
    expect(readout.reuseGate).toEqual({ eligibleRuns: 2, hits: 1, hitRate: 0.5 });
    expect(readout.testFullShardSkew).toEqual({
      runsMeasured: 2,
      p50: 1,
      p90: 1.5,
      max: 1.5,
      perRun: [
        { runId: 101, shards: 2, maxMs: 180_000, meanMs: 120_000, skew: 1.5 },
        { runId: 103, shards: 2, maxMs: 300_000, meanMs: 300_000, skew: 1 },
      ],
    });
    expect(readout.jobs.typecheck).toEqual({
      count: 2,
      p50Ms: 120_000,
      p90Ms: 240_000,
      maxMs: 240_000,
      totalRunnerMinutes: 6,
    });
    expect(readout.jobs["test-full-shard"]).toEqual({
      count: 4,
      p50Ms: 180_000,
      p90Ms: 300_000,
      maxMs: 300_000,
      totalRunnerMinutes: 14,
    });
    expect(readout.totalRunnerMinutes).toBe(20.5);
    expect(readout.meanRunnerMinutesPerRun).toBe(6.83);

    const md = formatTimingReadoutMarkdown(readout);
    expect(md).toContain("# CI Timing Readout (3 run(s))");
    expect(md).toContain("reuse-gate hit rate:** 1/2 (50.0%)");
    expect(md).toContain("| `test-full-shard` | 4 |");
  });

  it("separates elapsed gate time from parallel runner time and missing observations", () => {
    const run = { databaseId: 7, headSha: "a".repeat(40), attempt: 2, event: "push",
      createdAt: "2026-01-01T10:00:00Z", conclusion: "success" };
    const job = { startedAt: run.createdAt, completedAt: "2026-01-01T10:01:00Z", conclusion: "success" };
    const jobs = ["dco", "test", "install-proof", "typecheck", "self-check", "gitleaks"].map(name => ({ ...job, name }));
    const review = { ...job, name: "native-review", completedAt: "2026-01-01T10:02:00Z" };
    const failed = { ...job, name: "test", conclusion: "failure" };
    const result = computeTimingReadout([
      { ...run, jobs },
      { ...run, event: "pull_request", jobs },
      { ...run, event: "merge_group", jobs: [...jobs, review] },
      { ...run, jobs: [...jobs, jobs[0]] },
      { ...run, conclusion: "cancelled", jobs: [failed, { ...review, conclusion: "skipped" }, { name: "pending" }] },
      { ...run, conclusion: "failure", jobs: [failed, { ...failed, completedAt: "invalid" }] },
    ]);
    expect(result.samples[0]).toMatchObject({ runId: 7, headSha: run.headSha, attempt: 2, observedRunnerMs: 360000 });
    expect(result.samples.map(sample => sample.requiredSuccessMs)).toEqual([60000, null, 120000, null, null, null]);
    expect(result.samples[4]).toMatchObject({ firstFailureMs: 60000, missingDurations: 1 });
    expect(result.samples[5].firstFailureMs).toBeNull();
    expect(result.cancelledRunMinutes).toBe(1);
    expect(formatTimingReadoutMarkdown(result)).toContain("cancelled runs:** 1.00");
  });

  it("counts a shard timeout before an aggregate failure and requires its completion time", () => {
    const run = { event: "merge_group", createdAt: "2099-01-01T10:00:00Z", conclusion: "failure" };
    const shard = { name: "test-full-shard (1/10)", conclusion: "timed_out" };
    const aggregate = { name: "test", conclusion: "failure", completedAt: "2099-01-01T10:11:00Z" };
    const result = computeTimingReadout([
      { ...run, jobs: [aggregate, { ...shard, completedAt: "2099-01-01T10:10:00Z" }] },
      { ...run, jobs: [aggregate, shard] },
    ]);
    expect(result.samples.map(sample => sample.firstFailureMs)).toEqual([600000, null]);
  });

  it("parses CLI arguments and executes offline from --input and stdin", () => {
    expect(parseTimingReadoutArgs(["--runs", "10", "--event", "merge_group", "--json", "--offline"])).toEqual({
      runs: 10,
      workflow: "published-tree-ci.yml",
      event: "merge_group",
      offline: true,
      inputPath: null,
      format: "json",
    });
    expect(() => parseTimingReadoutArgs(["--runs", "0"])).toThrow(/positive integer/);
    expect(() => parseTimingReadoutArgs(["--format", "yaml"])).toThrow(/markdown.*json/);
    expect(() => parseTimingReadoutArgs(["--unknown"])).toThrow(/Unknown option/);

    const dir = mkdtempSync(join(tmpdir(), "ci-timing-readout-"));
    try {
      const fixturePath = join(dir, "runs.json");
      writeFileSync(fixturePath, JSON.stringify({ runs: FIXTURE_RUNS }), "utf8");

      const fromFile = spawnSync(
        process.execPath,
        ["scripts/ci-timing-readout.mjs", "--input", fixturePath, "--json"],
        { cwd: process.cwd(), encoding: "utf8" },
      );
      expect(fromFile.status).toBe(0);
      expect(JSON.parse(fromFile.stdout).reuseGate).toEqual({ eligibleRuns: 2, hits: 1, hitRate: 0.5 });

      const fromStdin = spawnSync(
        process.execPath,
        ["scripts/ci-timing-readout.mjs", "--offline", "--event", "merge_group"],
        { cwd: process.cwd(), encoding: "utf8", input: JSON.stringify(FIXTURE_RUNS) },
      );
      expect(fromStdin.status).toBe(0);
      expect(fromStdin.stdout).toContain("# CI Timing Readout (1 run(s))");
      expect(fromStdin.stdout).toContain("reuse-gate hit rate:** 0/1 (0.0%)");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
