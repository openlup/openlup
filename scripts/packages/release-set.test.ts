import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SYSTEM_GIT } from "./system-git.ts";
import { checkObservation, operator, recovery, Refusal, releaseStatus, stableRead, withWriter } from "./release-set.ts";

// Worker-local environment stubs do not update libuv's cached home directory.
const fixture = vi.hoisted(() => ({ home: "" }));
vi.mock("node:os", async original => {
  const os = await original<typeof import("node:os")>();
  return { ...os, homedir: () => fixture.home || os.homedir() };
});

vi.mock("./release-docs-pass.ts", () => ({ forecastSet: () => ({}), previousCoreTag: () => "openlup-core-v1.26.0" }));

function records(home: string) {
  fixture.home = home;
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home);
  const parent = join(home, ".openlup-releases");
  mkdirSync(parent, { mode: 0o700 });
  return parent;
}

afterEach(() => { fixture.home = ""; vi.unstubAllEnvs(); });

describe("release operator", () => {
  const progress: Parameters<typeof releaseStatus>[0] = {
    schemaVersion: 1, set: "1.27.0", owner: "local", base: "abc", previousTag: "openlup-core-v1.26.0",
    events: [{ stage: "prepare", at: 100, lane: "unknown" }, { stage: "candidate", at: 180, duration: 30, lane: "machine" }],
  };
  it("counts idle time without attributing it to the maintainer and preserves ambiguous dispatch", () => {
    expect(releaseStatus(progress, 200)).toMatchObject({ nextAction: "reviewDispatch", timings: { elapsed: 100, machine: 30, unknown: 70, human: 0 } });
    expect(releaseStatus(progress, 200).intervals[1]).toMatchObject({ stage: "candidate", start: 100, end: 180, lane: "machine", attributed: 30 });
    const lost = structuredClone(progress);
    lost.events.push({ stage: "dispatchIntent", at: 201, lane: "agent" });
    expect(releaseStatus(lost, 5000)).toMatchObject({ state: "uncertain", nextAction: "reconcileDispatch" });
    lost.events.push({ stage: "observeApproval", at: 5001, lane: "unknown", run: 42, attempt: 1 });
    expect(releaseStatus(lost, 5010)).toMatchObject({ state: "waiting", requiresHuman: true, proofOfPublication: false });
    lost.events.push({ stage: "consumer", at: 5100, lane: "human", run: 42, attempt: 1 });
    expect(() => releaseStatus(lost, 5200)).toThrow(/invalid release history/u);
  });

  it("never reports an old phase when a writer completes during verification", () => {
    const dir = mkdtempSync(join(tmpdir(), "set-read-"));
    const next = structuredClone(progress);
    next.events.push({ stage: "dispatchIntent", at: 201, lane: "agent" });
    try {
      const read = vi.fn().mockReturnValueOnce(progress).mockReturnValue(next);
      withWriter(dir, () => expect(() => stableRead(dir, read, vi.fn())).toThrow(/writer active/u));
      expect(read).not.toHaveBeenCalled();
      expect(() => stableRead(dir, read, vi.fn())).toThrow(/writer active/u);
      expect(stableRead(dir, read, vi.fn()).nextAction).toBe("reconcileDispatch");
      next.events[2]!.run = 1;
      expect(() => releaseStatus(next)).toThrow(/invalid release history/u);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("returns actionable public CLI refusals without echoing private inputs", () => {
    for (const [args, reason, nextAction] of [
      [["plan", "--version", "invalid"], "invalidVersion", "chooseStableVersion"],
      [["run", "--event", "dispatchIntent"], "missingRecord", "provideRecord"],
      [["status", "--record", "."], "unsafeDirectory", "usePrivateRecordOutsideCheckout"],
    ] as const) {
      const result = spawnSync(process.execPath, ["scripts/packages/release-set.ts", ...args], { encoding: "utf8" });
      expect(result.status).toBe(1);
      expect(JSON.parse(result.stdout)).toMatchObject({ state: "blocked", reason, nextAction });
    }
    expect(recovery(new Refusal("release in flight"))[1]).toBe("reconcileDispatch");
    expect(recovery(new Refusal("candidate checks incomplete"))[1]).toBe("inspectCandidateChecks");
    expect(recovery(new Error("reviewed notes changed"))[1]).toBe("verifyFrozenInputs");
    expect(recovery(new Error("private input"))).not.toContain("private input");
  });

  it("gives a specific remedy at each candidate prerequisite and isolates child errors", () => {
    expect(recovery(new Refusal("reviewed detached candidate required"))[1]).toBe("useCleanDetachedIntegration");
    expect(recovery(new Refusal("preparation PR required"))[1]).toBe("providePreparationPR");
    expect(recovery(new Refusal("explicit dispatch intent required"))[1]).toBe("useRunForAuthorizedIntent");
    expect(recovery(new Refusal("verified run and attempt required"))[1]).toBe("provideRunAndAttempt");
    expect(recovery(new Refusal("invalid lane"))[1]).toBe("selectTimingLane");
    expect(recovery({ code: "EEXIST" })[0]).toBe("existingInput");
    const missing = Object.assign(new Error("private"), { code: "ENOENT", syscall: "spawnSync gh" });
    expect(recovery(new Error("wrapped", { cause: missing }))[0]).toBe("commandFailed");
    expect(recovery(new SyntaxError("private"))[0]).toBe("invalidEvidence");
  });

  it("selects only existing private host records and refuses links and unexpected output fields", () => {
    const home = mkdtempSync(join(tmpdir(), "set-host-"));
    try {
      const storage = records(home), dir = join(storage, "run-1");
      mkdirSync(dir, { mode: 0o700 });
      const read = (name: string) => operator(process.cwd(), ["status", "--record", name]);
      operator(process.cwd(), ["prepare", "--record", "run-1", "--version", "1.27.0"]);
      expect(read(dir)).toMatchObject({ nextAction: "candidate" });
      expect(() => read(home)).toThrow(/private directory/u);
      symlinkSync(dir, join(storage, "copy"));
      expect(() => read("copy")).toThrow(/private directory/u);
      symlinkSync(join(dir, "progress.json"), join(dir, "notes.md"));
      expect(() => read("run-1")).toThrow(/linked input/u);
      rmSync(join(dir, "notes.md"));
      const path = join(dir, "progress.json");
      const progress = JSON.parse(readFileSync(path, "utf8"));
      for (const patch of [{ base: "unexpected" }, { events: [{ ...progress.events[0], note: "unexpected" }] }]) {
        writeFileSync(path, JSON.stringify({ ...progress, ...patch }));
        expect(() => read("run-1")).toThrow(/record mismatch/u);
      }
    } finally { rmSync(home, { recursive: true, force: true }); }
  });

  it("keeps a valid record byte-identical across a mistaken version and corrected CLI invocation", () => {
    const home = mkdtempSync(join(tmpdir(), "set-cli-"));
    const dir = join(records(home), "record");
    mkdirSync(dir, { mode: 0o700 });
    const cli = (...args: string[]) => {
      const result = spawnSync(process.execPath, ["scripts/packages/release-set.ts", ...args, "--record", dir], { encoding: "utf8" });
      expect(result.stderr).toBe("");
      return JSON.parse(result.stdout);
    };
    try {
      expect(cli("prepare")).toMatchObject({ nextAction: "provideVersion" });
      operator(process.cwd(), ["prepare", "--record", dir, "--version", "1.27.0"]);
      const path = join(dir, "progress.json"), bytes = readFileSync(path);
      const initial = releaseStatus(JSON.parse(bytes.toString()));
      expect(cli("resume", "--version", "1.28.0")).toMatchObject({ reason: "versionMismatch", nextAction: "checkVersionAndDirectory" });
      expect(existsSync(join(dir, ".release-writer"))).toBe(false);
      for (const status of [cli(), cli("prepare"), cli("status", "--version", "1.27.0")]) {
        expect(status).toMatchObject({ nextAction: "candidate", completed: initial.completed, pending: initial.pending });
      }
      expect(readFileSync(path)).toEqual(bytes);
      writeFileSync(path, "{");
      expect(cli("status", "--version", "1.28.0")).toMatchObject({ reason: "invalidRecord", nextAction: "verifyRecordAndBackup" });
    } finally { rmSync(home, { recursive: true, force: true }); }
  });

  it("points an existing candidate at the clean detached integration before inspecting pack evidence", () => {
    const parent = mkdtempSync(join(tmpdir(), "set-checkout-"));
    const root = join(parent, "checkout"), dir = join(records(parent), "record");
    mkdirSync(root);
    mkdirSync(dir, { mode: 0o700 });
    const git = (...args: string[]) => execFileSync(SYSTEM_GIT, ["-c", "user.name=Fixture", "-c", "user.email=fixture@localhost",
      "-c", "commit.gpgsign=false", ...args], { cwd: root, encoding: "utf8", stdio: "pipe" }).trim();
    try {
      git("init", "-q");
      writeFileSync(join(root, "tracked"), "initial");
      git("add", "tracked");
      git("commit", "-qm", "integration");
      const target = git("rev-parse", "HEAD");
      const notes = "Local candidate evidence";
      writeFileSync(join(dir, "notes.md"), notes);
      writeFileSync(join(dir, "candidate.json"), JSON.stringify({ target, version: progress.set, previousTag: progress.previousTag,
        preparationPR: 1, notesSha256: createHash("sha256").update(notes).digest("hex") }));
      operator(root, ["prepare", "--record", dir, "--version", progress.set]);
      const prepared = readFileSync(join(dir, "progress.json"), "utf8");
      let bytes = JSON.stringify({ ...progress, base: target, owner: JSON.parse(prepared).owner, target, evidence: "a".repeat(64), policy: target });
      writeFileSync(join(dir, "progress.json"), bytes);
      const check = (action: string, reason = "checkoutRequired", nextAction = "useCleanDetachedIntegration") => {
        const result = spawnSync(process.execPath, [join(process.cwd(), "scripts/packages/release-set.ts"), action, "--record", dir], { cwd: root, encoding: "utf8" });
        expect(result.status).toBe(1);
        expect(JSON.parse(result.stdout)).toMatchObject({ state: "blocked", reason, nextAction });
        expect(readFileSync(join(dir, "progress.json"), "utf8")).toBe(bytes);
      };
      const offline = join(parent, "unavailable");
      mkdirSync(offline);
      const unavailable = spawnSync(process.execPath, [join(process.cwd(), "scripts/packages/release-set.ts"), "verify", "--record", dir],
        { cwd: offline, encoding: "utf8" });
      expect(unavailable.status).toBe(1);
      expect(unavailable.stderr).toBe("");
      expect(JSON.parse(unavailable.stdout)).toMatchObject({ state: "failed", reason: "commandFailed" });
      expect(unavailable.stdout).not.toContain(parent);
      check("status");
      git("checkout", "-q", "--detach", target);
      writeFileSync(join(root, "tracked"), "change");
      check("verify");
      git("commit", "-qam", "different revision");
      check("status");
      check("resume");
      bytes = prepared;
      writeFileSync(join(dir, "progress.json"), bytes);
      check("resume");
      check("verify");
      expect(existsSync(join(dir, ".release-writer"))).toBe(false);
      git("checkout", "-q", "--detach", target);
      writeFileSync(join(dir, "notes.md"), notes + " altered");
      check("resume", "candidateChanged", "verifyFrozenInputs");
      expect(existsSync(join(dir, "qualification.json"))).toBe(false);
    } finally { rmSync(parent, { recursive: true, force: true }); }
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
    const storage = records(parent), dir = join(storage, "record"), copy = join(storage, "copy");
    mkdirSync(dir, { mode: 0o700 });
    try {
      expect(() => withWriter(dir, () => withWriter(dir, () => true))).toThrow(/writer active/u);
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
      ...(index > 2 ? { run: index < 5 ? 6 : index === 5 ? 7 : 8, attempt: 1 } : {}) });
    const direct = releaseStatus(progress, 2000);
    expect(releaseStatus(JSON.parse(JSON.stringify(progress)), 2000)).toEqual(direct);
    expect(direct.pending).toEqual(stages.slice(index + 1));
  }
  expect(releaseStatus(progress, 5000)).toMatchObject({ state: "complete", timings: { registry: 100, elapsed: 1000, unknown: 900 } });
  for (const index of [4, 5, 6, 10]) {
    const restored = structuredClone(progress);
    restored.events[index]!.run = index === 5 ? 6 : 99;
    expect(() => releaseStatus(restored)).toThrow(/invalid release history/u);
  }
  progress.events[5]!.attempt = 0;
  expect(() => releaseStatus(progress)).toThrow(/invalid release history/u);
});
