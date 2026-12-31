import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { checkObservation, operator, releaseStatus, withWriter } from "./release-set.ts";

vi.mock("./release-docs-pass.ts", () => ({ forecastSet: () => ({}), previousCoreTag: () => "openlup-core-v1.26.0" }));

describe("release operator", () => {
  const progress: Parameters<typeof releaseStatus>[0] = {
    schemaVersion: 1, set: "1.27.0", owner: "local", base: "abc", previousTag: "openlup-core-v1.26.0",
    events: [{ stage: "prepare", at: 100, lane: "unknown" }, { stage: "candidate", at: 180, duration: 30, lane: "machine" }],
  };
  it("counts idle time without attributing it to the maintainer and preserves ambiguous dispatch", () => {
    expect(releaseStatus(progress, 200)).toMatchObject({ nextAction: "reviewDispatch", timings: { elapsed: 100, machine: 30, unknown: 70, human: 0 } });
    const lost = structuredClone(progress);
    lost.events.push({ stage: "dispatchIntent", at: 201, lane: "agent" });
    expect(releaseStatus(lost, 5000)).toMatchObject({ state: "uncertain", nextAction: "reconcileDispatch" });
    lost.events.push({ stage: "observeApproval", at: 5001, lane: "unknown", run: 42, attempt: 1 });
    expect(releaseStatus(lost, 5010)).toMatchObject({ state: "waiting", requiresHuman: true, proofOfPublication: false });
    lost.events.push({ stage: "consumer", at: 5100, lane: "human", run: 42, attempt: 1 });
    expect(() => releaseStatus(lost, 5200)).toThrow(/invalid release history/u);
  });

  it("reconciles main movement and separates release, publisher and qualification identities", () => {
    const log = { ...structuredClone(progress), dispatchMain: "before", target: "target" };
    const audit = vi.fn();
    const run = { path: ".github/workflows/publish-package.yml", head_sha: "after", head_branch: "main",
      id: 1, run_attempt: 1, event: "workflow_dispatch", conclusion: "success" };
    expect(() => checkObservation(log, "observeApproval", run, () => { throw new Error("audit"); })).toThrow(/audit/u);
    checkObservation(log, "observeApproval", run, audit);
    expect(audit).toHaveBeenCalledWith("after");
    expect(log).toMatchObject({ dispatchMain: "before", actualMain: "after" });
    log.events.push({ stage: "observeApproval", at: 300, lane: "agent", run: 1, attempt: 1 });
    checkObservation(log, "publish", run, audit);
    expect(() => checkObservation(log, "publish", { ...run, id: 2 }, audit)).toThrow(/different dispatch/u);
    expect(() => checkObservation(log, "registry", run, audit)).toThrow(/wrong core/u);
    checkObservation(log, "registry", { ...run, event: "release", path: ".github/workflows/publish-packages.yml",
      head_sha: "target", head_branch: "openlup-core-v1.27.0" }, audit);
    expect(() => checkObservation(log, "qualification", run, audit)).toThrow(/wrong qualification/u);
    const tutorial = { ...run, id: 3, event: "workflow_run", path: ".github/workflows/registry-tutorial.yml" };
    checkObservation(log, "qualification", tutorial, audit);
    log.events.push({ stage: "qualification", at: 400, lane: "agent", run: 3, attempt: 1 });
    expect(() => checkObservation(log, "consumer", { ...tutorial, id: 4 }, audit)).toThrow(/different qualification/u);
  });

  it("prevents concurrent resume, releases on failure, and makes a copy read-only", () => {
    const parent = mkdtempSync(join(tmpdir(), "set-"));
    const dir = join(parent, "record"), copy = join(parent, "copy");
    mkdirSync(dir, { mode: 0o700 });
    try {
      expect(() => withWriter(dir, () => withWriter(dir, () => true))).toThrow(/EEXIST/u);
      const prepare = ["prepare", "--version", "1.27.0", "--record", dir];
      operator(process.cwd(), prepare);
      const path = join(dir, "progress.json");
      const first = readFileSync(path);
      operator(process.cwd(), prepare);
      expect(readFileSync(path)).toEqual(first);
      expect(() => operator(process.cwd(), ["run", "--event", "dispatchIntent", "--record", dir])).toThrow(/unexpected checkpoint/u);
      expect(() => operator(process.cwd(), ["resume", "extra", "--record", dir])).toThrow(/unknown action/u);
      expect(readFileSync(path)).toEqual(first);
      cpSync(dir, copy, { recursive: true });
      expect(operator(process.cwd(), ["status", "--record", copy])).toMatchObject({ nextAction: "candidate" });
      expect(() => operator(process.cwd(), ["resume", "--record", copy])).toThrow(/read-only replica/u);
      expect(existsSync(join(copy, ".release-writer"))).toBe(false);
      writeFileSync(path, "{}");
      expect(() => operator(process.cwd(), ["resume", "--record", dir])).toThrow(/record mismatch/u);
    } finally { rmSync(parent, { recursive: true, force: true }); }
  });
});

it("replays each checkpoint with deterministic next actions and stops the clock at consumer availability", () => {
  const stages = ["prepare", "candidate", "dispatchIntent", "observeApproval", "publish", "registry", "qualification", "tutorial", "image", "starter", "consumer"] as const;
  const progress: Parameters<typeof releaseStatus>[0] = {
    schemaVersion: 1, set: "1.27.0", owner: "local", base: "abc", previousTag: "openlup-core-v1.26.0", events: [],
  };
  for (const [index, stage] of stages.entries()) {
    progress.events.push({ stage, lane: stage === "registry" ? "registry" : "unknown", at: index * 100,
      ...(index > 2 ? { run: 6, attempt: 1 } : {}) });
    const direct = releaseStatus(progress, 2000);
    expect(releaseStatus(JSON.parse(JSON.stringify(progress)), 2000)).toEqual(direct);
    expect(direct.pending).toEqual(stages.slice(index + 1));
  }
  expect(releaseStatus(progress, 5000)).toMatchObject({ state: "complete", timings: { registry: 100, elapsed: 1000, unknown: 900 } });
  progress.events[5]!.attempt = 0;
  expect(() => releaseStatus(progress)).toThrow(/invalid release history/u);
});
