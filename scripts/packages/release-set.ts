/** Local operator record. External decisions and side effects stay with the release host. */
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmdirSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { candidateDispatch } from "./package-release.ts";
import { forecastSet, previousCoreTag } from "./release-docs-pass.ts";
import { readCurrentPackManifest } from "./pack-manifest-input.ts";
import { RELEASE_VERSION } from "./package-manifest-policy.ts";
import { assertOnFreshMain, contextPassed, REQUIRED_CONTEXTS, RELEASE_WORKFLOWS, ACTIVE_RUN_STATUSES } from "./release-gate.ts";
import { SYSTEM_GIT } from "./system-git.ts";

const digest = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
const stages = ["prepare", "candidate", "dispatchIntent", "observeApproval", "publish", "registry", "qualification", "tutorial", "image", "starter", "consumer"] as const;
const lanes = ["machine", "queue", "agent", "registry", "human", "unknown"] as const;
type Stage = typeof stages[number];
type Lane = typeof lanes[number];
type Event = { stage: Stage; at: number; lane: Lane; duration?: number; run?: number; attempt?: number };
type Progress = {
  schemaVersion: 1; set: string; owner: string; base: string; previousTag: string;
  events: Event[]; target?: string; evidence?: string; policy?: string; dispatchMain?: string; actualMain?: string; authorityPR?: number;
};

export function releaseStatus(progress: Progress, now = Date.now()) {
  const events = progress.events;
  if (!events.length || events.some((event, index) => event.stage !== stages[index]
    || (event.duration !== undefined && (!Number.isFinite(event.duration) || event.duration < 0))
    || (index > 2 && (!Number.isSafeInteger(event.run) || !Number.isSafeInteger(event.attempt) || !(event.run! > 0) || !(event.attempt! > 0))))) {
    throw new Error("invalid release history");
  }
  const completed = [...new Set(events.map(event => event.stage))];
  const pending = stages.filter(stage => !completed.includes(stage));
  const phase = pending.at(0) ?? "complete";
  const first = events[0]?.at ?? now;
  const end = phase === "complete" ? events.at(-1)!.at : now;
  const timings = { elapsed: end - first, machine: 0, queue: 0, agent: 0, registry: 0, human: 0, unknown: 0 };
  let at = first;
  for (const event of events) {
    if (!lanes.includes(event.lane) || !stages.includes(event.stage) || !Number.isSafeInteger(event.at) || event.at < at || event.at > now) throw new Error("invalid timeline");
    const span = event.at - at;
    const attributed = Math.min(span, event.duration ?? span);
    timings[event.lane] += attributed;
    timings.unknown += span - attributed;
    at = event.at;
  }
  timings.unknown += end - at;
  const uncertain = phase === "observeApproval" && !events.at(-1)?.run;
  const state = uncertain ? "uncertain" : phase === "complete" ? "complete" : phase === "candidate" ? "runnable" : "waiting";
  const nextAction = uncertain ? "reconcileDispatch" : phase === "dispatchIntent" ? "reviewDispatch" : phase;
  return { schemaVersion: 1, set: progress.set, phase, state, completed, pending, evidence: progress.evidence ?? null,
    target: progress.target ?? null, dispatchMain: progress.dispatchMain ?? null, actualMain: progress.actualMain ?? null, authorityPR: progress.authorityPR ?? null, previousTag: progress.previousTag, base: progress.base, policy: progress.policy ?? null,
    reason: uncertain ? "dispatch outcome unknown" : null, nextAction, retryAfter: state === "waiting" ? 30 : null,
    requiresHuman: phase === "dispatchIntent" || phase === "publish", timings, events, scope: "operatorLog",
    resumeOwner: "designatedHost", resumeTrigger: nextAction, proofOfPublication: false };
}

function owner(directory: string) {
  const { dev, ino } = lstatSync(directory);
  return digest(JSON.stringify([hostname(), realpathSync(directory), dev, ino]));
}

export function withWriter<T>(directory: string, operation: () => T): T {
  const lock = join(directory, ".release-writer");
  mkdirSync(lock, { mode: 0o700 });
  try { return operation(); } finally { rmdirSync(lock); }
}

const git = (root: string, ...args: string[]) => execFileSync(SYSTEM_GIT, ["--no-replace-objects", ...args], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const inputs = ["candidate.json", "notes.md", "packs/packages-manifest.json", "qualification.json"];
const evidence = (dir: string) => digest(JSON.stringify(inputs.map(file => digest(readFileSync(join(dir, file))))));

type Observation = { path: string; event: string; head_branch: string; head_sha: string; conclusion: string; id: number; run_attempt: number };

export function checkObservation(progress: Progress, stage: Stage, observed: Observation, reconcile: (sha: string) => void) {
  const workflow = (name: string) => observed.path === ".github/workflows/" + name + ".yml";
  if (stage !== "observeApproval" && observed.conclusion !== "success") throw new Error("run incomplete");
  if (stage === "observeApproval" || stage === "publish") {
    if (!workflow("publish-package") || observed.event !== "workflow_dispatch" || observed.head_branch !== "main") throw new Error("dispatch mismatch");
    if (stage === "observeApproval") {
      if (observed.head_sha !== progress.dispatchMain) reconcile(observed.head_sha);
      progress.actualMain = observed.head_sha;
    } else {
      const approval = progress.events.find(event => event.stage === "observeApproval");
      if (observed.head_sha !== progress.actualMain || observed.id !== approval?.run || observed.run_attempt < approval.attempt!) throw new Error("different dispatch");
    }
  } else if (stage === "registry") {
    if (!workflow("publish-packages") || observed.event !== "release" || observed.head_sha !== progress.target
      || observed.head_branch !== "openlup-core-v" + progress.set) throw new Error("wrong core publisher");
  } else {
    if (!workflow("registry-tutorial") || !["workflow_run", "workflow_dispatch"].includes(observed.event)
      || observed.head_branch !== "main") throw new Error("wrong qualification workflow");
    const qualification = progress.events.find(event => event.stage === "qualification");
    if (qualification && (qualification.run !== observed.id || qualification.attempt !== observed.run_attempt)) throw new Error("different qualification");
  }
}

export function operator(root: string, args: string[]) {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: {
    record: { type: "string" }, pr: { type: "string" }, version: { type: "string" }, event: { type: "string" }, lane: { type: "string" },
    run: { type: "string" }, attempt: { type: "string" }, summary: { type: "boolean" },
  } });
  const action = positionals[0] ?? "status";
  if (positionals.length > 1 || !["plan", "prepare", "run", "resume", "verify", "status"].includes(action)) throw new Error("unknown action");
  if (values.event !== undefined && !["run", "resume"].includes(action)) throw new Error("unexpected checkpoint");
  const started = Date.now(), clock = performance.now();
  if (action === "plan") return forecastSet(root, values.version ?? "");
  if (!values.record) throw new Error("record required");
  const dir = realpathSync(values.record);
  const local = realpathSync(root);
  if (dir === local || dir.startsWith(local + sep) || (lstatSync(dir).mode & 0o077)) throw new Error("use a private directory outside the checkout");
  const api = (path: string) => JSON.parse(execFileSync("gh", ["api", "repos/openlup/openlup/" + path], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }));
  const file = join(dir, "progress.json");
  if (existsSync(file) && !lstatSync(file).isFile()) throw new Error("invalid progress file");
  const load = (): Progress => {
    const progress: Progress = JSON.parse(readFileSync(file, "utf8"));
    if (progress.schemaVersion !== 1 || !RELEASE_VERSION.test(progress.set) || !progress.events.length
      || (values.version && values.version !== progress.set)) throw new Error("record mismatch");
    if (progress.events.length > 1 && (!progress.evidence || !progress.target || !progress.policy)) throw new Error("missing candidate binding");
    if (progress.events.length > 2 && (!progress.dispatchMain || !progress.authorityPR)) throw new Error("missing dispatch binding");
    releaseStatus(progress);
    return progress;
  };
  const save = (progress: Progress) => {
    const status = releaseStatus(progress);
    const temporary = file + "." + randomUUID();
    writeFileSync(temporary, JSON.stringify(progress, null, 2) + "\n", { flag: "wx", mode: 0o600 });
    renameSync(temporary, file);
    return status;
  };
  const verify = (progress: Progress) => {
    const dispatch = candidateDispatch(root, dir);
    const candidate = JSON.parse(readFileSync(join(dir, "candidate.json"), "utf8"));
    if (dispatch.version !== progress.set || progress.previousTag !== candidate.previousTag
      || (progress.target && progress.target !== dispatch.target_commit) || (progress.evidence && progress.evidence !== evidence(dir))) throw new Error("candidate drift");
    return dispatch.target_commit;
  };
  if (!["prepare", "run", "resume"].includes(action ?? "")) {
    const progress = load();
    if (action === "verify" || progress.target) verify(progress);
    if (existsSync(join(dir, ".release-writer"))) {
      return { ...releaseStatus(progress), state: "uncertain", nextAction: "reconcileWriter", reason: "writer lock" };
    }
    return releaseStatus(progress);
  }
  return withWriter(dir, () => {
    if (action === "prepare" && !existsSync(file)) {
      const set = values.version ?? "";
      forecastSet(root, set);
      return save({ schemaVersion: 1, owner: owner(dir), set, previousTag: previousCoreTag(root)!, base: git(root, "rev-parse", "HEAD"),
        events: [{ stage: "prepare", at: started, lane: "unknown" }] });
    }
    const progress = load();
    if (progress.owner !== owner(dir)) throw new Error("read-only replica");
    const status = releaseStatus(progress);
    if (values.event !== undefined && (status.phase === "candidate" || status.phase === "complete" || values.event !== status.phase)) throw new Error("unexpected checkpoint");
    if (action === "prepare") return status;
    if (status.phase === "candidate") {
      const target = git(root, "rev-parse", "HEAD");
      if (git(root, "rev-parse", "--abbrev-ref", "HEAD") !== "HEAD" || git(root, "status", "--porcelain")) throw new Error("reviewed detached candidate required");
      const manifest = join(dir, "packs/packages-manifest.json");
      if (!existsSync(join(dir, "candidate.json"))) {
        const preparationPR = Number(values.pr);
        if (!Number.isSafeInteger(preparationPR) || preparationPR <= 0) throw new Error("preparation PR required");
        const pr = JSON.parse(execFileSync("gh", ["pr", "view", String(preparationPR), "--repo", "openlup/openlup",
          "--json", "state,baseRefName,mergeCommit"], { encoding: "utf8" }));
        if (pr.state !== "MERGED" || pr.baseRefName !== "main" || pr.mergeCommit?.oid !== target) throw new Error("wrong integration");
        const notesSha256 = digest(readFileSync(join(dir, "notes.md")));
        forecastSet(root, progress.set);
        if (!existsSync(join(dir, "packs"))) {
          mkdirSync(join(dir, "packs"), { mode: 0o700 });
          execFileSync("npm", ["run", "packages:check", "--", "--cold", "--out", join(dir, "packs"), "--release-set", progress.set],
            { cwd: root, stdio: ["ignore", 2, 2] });
        }
        const packs = readCurrentPackManifest(root, manifest, target);
        const packages = Object.fromEntries([...packs].map(([name, pack]) => [name, pack.sha256]));
        writeFileSync(join(dir, "candidate.json"), JSON.stringify({ preparationPR, notesSha256, packages, target,
          version: progress.set, previousTag: progress.previousTag }, null, 2) + "\n", { mode: 0o600, flag: "wx" });
      }
      const candidate = JSON.parse(readFileSync(join(dir, "candidate.json"), "utf8"));
      if (candidate.target !== target || candidate.version !== progress.set || candidate.previousTag !== progress.previousTag
        || digest(readFileSync(join(dir, "notes.md"))) !== candidate.notesSha256) throw new Error("candidate mismatch");
      readCurrentPackManifest(root, manifest, target);
      if (!existsSync(join(dir, "qualification.json"))) {
        forecastSet(root, progress.set);
        execFileSync(process.execPath, ["scripts/packages/exact-set-qualification.mjs", "openlup-core-v" + progress.set,
          target, join(dir, "qualification.json"), "--candidate", manifest], { cwd: root, stdio: ["ignore", 2, 2] });
      }
      progress.target = verify(progress);
      progress.evidence = evidence(dir);
      progress.policy = git(root, "rev-parse", "HEAD:scripts/packages/release-gate.ts");
      progress.events.push({ stage: "candidate", at: Date.now(), duration: performance.now() - clock, lane: "machine" });
    } else {
      verify(progress);
      if (!values.event || status.phase === "complete") return status;
      const lane = (values.lane ?? "unknown") as Lane;
      const stage = values.event as Stage;
      const run = Number(values.run), attempt = Number(values.attempt);
      if (stage !== status.phase || !lanes.includes(lane)) throw new Error("unexpected checkpoint");
      if (stage === "dispatchIntent") {
        if (action !== "run") throw new Error("explicit dispatch intent required");
        const { preparationPR } = JSON.parse(readFileSync(join(dir, "candidate.json"), "utf8"));
        const pr = api("pulls/" + preparationPR);
        if (!pr.merged || pr.base?.ref !== "main" || pr.merge_commit_sha !== progress.target) throw new Error("unverified preparation PR");
        const main = assertOnFreshMain(root, progress.target!);
        for (const context of REQUIRED_CONTEXTS) {
          const runs = api("commits/" + progress.target + "/check-runs?check_name=" + context + "&filter=latest&per_page=100");
          if (!contextPassed(runs)) throw new Error("candidate checks incomplete");
        }
        for (const workflow of RELEASE_WORKFLOWS) {
          for (const active of ACTIVE_RUN_STATUSES) {
            const runs = api("actions/workflows/" + workflow + "/runs?status=" + active + "&per_page=1");
            if (!Array.isArray(runs.workflow_runs) || runs.workflow_runs.length || runs.total_count !== 0) throw new Error("release in flight");
          }
        }
        if (api("commits/main").sha !== main) throw new Error("refresh dispatch main");
        progress.dispatchMain = main;
        progress.authorityPR = preparationPR;
        progress.events.push({ stage, lane, at: Date.now() });
      } else {
        if (!Number.isSafeInteger(run) || run <= 0 || !Number.isSafeInteger(attempt) || attempt <= 0) throw new Error("verified run and attempt required");
        const observed = api("actions/runs/" + run);
        if (observed.id !== run || observed.run_attempt !== attempt || observed.repository?.full_name !== "openlup/openlup"
          || observed.head_repository?.full_name !== "openlup/openlup") throw new Error("run or attempt mismatch");
        checkObservation(progress, stage, observed, sha => {
          if (!/^[a-f0-9]{40}$/u.test(sha)) throw new Error("dispatch mismatch");
          const fresh = assertOnFreshMain(root, progress.target!);
          const lineage = git(root, "rev-list", "--first-parent", fresh).split("\n");
          if (!lineage.includes(sha) || lineage.indexOf(sha) > lineage.indexOf(progress.dispatchMain!)) throw new Error("dispatch outside main");
          assertOnFreshMain(root, sha);
        });
        progress.events.push({ stage, lane, at: Date.now(), run, attempt });
      }
    }
    return save(progress);
  });
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  try {
    const result = operator(process.cwd(), process.argv.slice(2));
    console.log(process.argv.includes("--summary") && "phase" in result ? [result.set, result.state, result.nextAction].join(" ") : JSON.stringify(result));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    const state = code === "EEXIST" ? "uncertain" : (error as { status?: number }).status ? "failed" : "blocked";
    console.log(JSON.stringify({ schemaVersion: 1, state, set: null, phase: null, completed: [], pending: [], evidence: null,
      reason: code === "ENOENT" ? "missingInput" : state === "uncertain" ? "reconcileWriter" : "checkInputsAndProof",
      nextAction: "inspectRecord", retryAfter: null, requiresHuman: false, timings: null }));
    process.exitCode = 1;
  }
}
