/** Local operator record. External decisions and side effects stay with the release host. */
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmdirSync, writeFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { join, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { resolveNpmCli } from "../local-toolchain.mjs";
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
    throw new Refusal("invalid release history");
  }
  const approval = events.find(event => event.stage === "observeApproval");
  const published = events.find(event => event.stage === "publish");
  const registry = events.find(event => event.stage === "registry");
  const qualified = events.find(event => event.stage === "qualification");
  if (events.slice(0, 3).some(event => event.run !== undefined || event.attempt !== undefined)
    || (published && (!approval || published.run !== approval.run || published.attempt! < approval.attempt!))
    || (registry && registry.run === published?.run)
    || (qualified && (qualified.run === registry?.run || qualified.run === published?.run
      || events.slice(stages.indexOf("qualification")).some(event => event.run !== qualified.run || event.attempt !== qualified.attempt)))) {
    throw new Refusal("invalid release history");
  }
  const completed = [...new Set(events.map(event => event.stage))];
  const pending = stages.filter(stage => !completed.includes(stage));
  const phase = pending.at(0) ?? "complete";
  const first = events[0]?.at ?? now;
  const end = phase === "complete" ? events.at(-1)!.at : now;
  const timings = { elapsed: end - first, machine: 0, queue: 0, agent: 0, registry: 0, human: 0, unknown: 0 };
  const intervals = [];
  let at = first;
  for (const event of events) {
    if (!lanes.includes(event.lane) || !stages.includes(event.stage) || !Number.isSafeInteger(event.at) || event.at < at || event.at > now) throw new Refusal("invalid timeline");
    const span = event.at - at;
    const attributed = Math.min(span, event.duration ?? span);
    intervals.push({ stage: event.stage, start: at, end: event.at, lane: event.lane, attributed,
      run: event.run, attempt: event.attempt });
    timings[event.lane] += attributed;
    timings.unknown += span - attributed;
    at = event.at;
  }
  timings.unknown += end - at;
  const uncertain = phase === "observeApproval";
  const state = uncertain ? "uncertain" : phase === "complete" ? "complete" : phase === "candidate" ? "runnable" : "waiting";
  const nextAction = uncertain ? "reconcileDispatch" : phase === "dispatchIntent" ? "reviewDispatch" : phase;
  return { schemaVersion: 1, set: progress.set, phase, state, completed, pending, evidence: progress.evidence ?? null,
    target: progress.target ?? null, dispatchMain: progress.dispatchMain ?? null, actualMain: progress.actualMain ?? null, authorityPR: progress.authorityPR ?? null, previousTag: progress.previousTag, base: progress.base, policy: progress.policy ?? null,
    reason: uncertain ? "dispatch outcome unknown" : null, nextAction, retryAfter: state === "waiting" ? 30 : null,
    requiresHuman: phase === "dispatchIntent" || phase === "publish", timings, intervals, events, scope: "operatorLog",
    resumeOwner: "designatedHost", resumeTrigger: nextAction, proofOfPublication: false };
}

function owner(directory: string) {
  const { dev, ino } = lstatSync(directory);
  return digest(JSON.stringify([hostname(), realpathSync(directory), dev, ino]));
}

export function withWriter<T>(directory: string, operation: () => T): T {
  const lock = join(directory, ".release-writer");
  try { mkdirSync(lock, { mode: 0o700 }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new Refusal("writer active");
    throw error;
  }
  try { return operation(); } finally { rmdirSync(lock); }
}

const git = (root: string, ...args: string[]) => execFileSync(SYSTEM_GIT, ["--no-replace-objects", ...args], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const inputs = ["candidate.json", "notes.md", "packs/packages-manifest.json", "qualification.json"];
const evidence = (dir: string) => digest(JSON.stringify(inputs.map(file => digest(readFileSync(join(dir, file))))));

type Observation = { path: string; event: string; head_branch: string; head_sha: string; conclusion: string; id: number; run_attempt: number };

export function checkObservation(progress: Progress, stage: Stage, observed: Observation, reconcile: (sha: string) => void) {
  const workflow = (name: string) => observed.path === ".github/workflows/" + name + ".yml";
  if (stage !== "observeApproval" && observed.conclusion !== "success") throw new Refusal("run incomplete");
  if (stage === "observeApproval" || stage === "publish") {
    if (!workflow("publish-package") || observed.event !== "workflow_dispatch" || observed.head_branch !== "main") throw new Refusal("dispatch mismatch");
    if (stage === "observeApproval") {
      if (observed.head_sha !== progress.dispatchMain) reconcile(observed.head_sha);
      progress.actualMain = observed.head_sha;
    } else {
      const approval = progress.events.find(event => event.stage === "observeApproval");
      if (observed.head_sha !== progress.actualMain || observed.id !== approval?.run || observed.run_attempt < approval.attempt!) throw new Refusal("different dispatch");
    }
  } else if (stage === "registry") {
    if (!workflow("publish-packages") || observed.event !== "release" || observed.head_sha !== progress.target
      || observed.head_branch !== "openlup-core-v" + progress.set) throw new Refusal("wrong core publisher");
  } else {
    if (!workflow("registry-tutorial") || !["workflow_run", "workflow_dispatch"].includes(observed.event)
      || observed.head_branch !== "main") throw new Refusal("wrong qualification workflow");
    const qualification = progress.events.find(event => event.stage === "qualification");
    if (qualification && (qualification.run !== observed.id || qualification.attempt !== observed.run_attempt)) throw new Refusal("different qualification");
  }
}

export function stableRead(directory: string, load: () => Progress, verify: (progress: Progress) => void) {
  const locked = () => existsSync(join(directory, ".release-writer"));
  if (locked()) throw new Refusal("writer active");
  const progress = load();
  const before = JSON.stringify(progress);
  verify(progress);
  if (locked() || JSON.stringify(load()) !== before || locked()) throw new Refusal("writer active");
  return releaseStatus(progress);
}

function githubCli() {
  const paths = process.platform === "win32" ? ["C:\\Program Files\\GitHub CLI\\gh.exe"]
    : process.platform === "darwin" ? ["/opt/homebrew/bin/gh", "/usr/local/bin/gh", "/usr/bin/gh"]
    : ["/usr/bin/gh", "/usr/local/bin/gh"];
  const executable = paths.find(path => existsSync(path));
  if (!executable) throw new Refusal("GitHub CLI missing");
  return executable;
}

function verifiedDispatch(root: string, dir: string) {
  try { return candidateDispatch(root, dir); }
  catch (error) {
    if (error instanceof Error && (error.message === "the checkout must be the target commit without tracked changes"
      || error.message === "detach the candidate checkout")) throw new Refusal("reviewed detached candidate required");
    throw error;
  }
}

// The CLI selects an existing entry by name. Only the host chooses the storage root.
function privateRecord(root: string, selection: string) {
  const parent = join(homedir(), ".openlup-releases");
  const prefix = parent + sep;
  const name = selection.startsWith(prefix) ? selection.slice(prefix.length) : selection;
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,95}$/u.test(name)) throw new Refusal("use a private directory outside the checkout");
  const privateDirectory = (path: string) => {
    if (!existsSync(path)) throw new Refusal("missing directory");
    const stat = lstatSync(path);
    if (!stat.isDirectory() || (stat.mode & 0o077) || (process.getuid && stat.uid !== process.getuid())) throw new Refusal("use a private directory outside the checkout");
  };
  privateDirectory(parent);
  const local = realpathSync(root);
  const base = realpathSync(parent);
  if (base === local || base.startsWith(local + sep)) throw new Refusal("use a private directory outside the checkout");
  const entry = readdirSync(base, { withFileTypes: true }).find(item => item.name === name);
  if (!entry) throw new Refusal("missing directory");
  if (!entry.isDirectory()) throw new Refusal("use a private directory outside the checkout");
  const dir = join(base, entry.name);
  privateDirectory(dir);
  const checkFiles = (path: string) => {
    for (const item of readdirSync(path, { withFileTypes: true })) {
      if (item.isSymbolicLink() || (item.isFile() && lstatSync(join(path, item.name)).nlink !== 1)) throw new Refusal("linked input");
    }
  };
  checkFiles(dir);
  const packs = join(dir, "packs");
  if (existsSync(packs)) {
    if (!lstatSync(packs).isDirectory()) throw new Refusal("linked input");
    checkFiles(packs);
  }
  return dir;
}

function checkBindings(progress: Progress) {
  const sha = (value: string) => typeof value === "string" && /^[a-f0-9]{40}$/u.test(value);
  const hash = (value: string) => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
  if (!sha(progress.base) || !hash(progress.owner) || typeof progress.previousTag !== "string"
    || !progress.previousTag.startsWith("openlup-core-v") || !RELEASE_VERSION.test(progress.previousTag.slice("openlup-core-v".length))
    || [progress.target, progress.policy, progress.dispatchMain, progress.actualMain].some(value => value !== undefined && !sha(value))
    || (progress.evidence !== undefined && !hash(progress.evidence))
    || (progress.authorityPR !== undefined && (!Number.isSafeInteger(progress.authorityPR) || progress.authorityPR <= 0))
    || progress.events.some(event => Object.keys(event).some(key => !["stage", "at", "lane", "duration", "run", "attempt"].includes(key)))) {
    throw new Refusal("record mismatch");
  }
}

export function operator(root: string, args: string[]) {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: {
    record: { type: "string" }, pr: { type: "string" }, version: { type: "string" }, event: { type: "string" }, lane: { type: "string" },
    run: { type: "string" }, attempt: { type: "string" }, summary: { type: "boolean" },
  } });
  const action = positionals[0] ?? "status";
  if (positionals.length > 1 || !["plan", "prepare", "run", "resume", "verify", "status"].includes(action)) throw new Refusal("unknown action");
  if (values.event !== undefined && !["run", "resume"].includes(action)) throw new Refusal("unexpected checkpoint");
  const started = Date.now(), clock = performance.now();
  if ((action === "plan" || values.version !== undefined) && !RELEASE_VERSION.test(values.version ?? "")) throw new Refusal("invalid set version");
  if (action === "plan") return forecastSet(root, values.version ?? "");
  if (!values.record) throw new Refusal("record required");
  const dir = privateRecord(root, values.record);
  const api = (path: string) => JSON.parse(execFileSync(githubCli(), ["api", "repos/openlup/openlup/" + path], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }));
  const file = join(dir, "progress.json");
  if (existsSync(file) && !lstatSync(file).isFile()) throw new Refusal("invalid progress file");
  const load = (): Progress => {
    if (!existsSync(file)) throw new Refusal("missing progress");
    const bytes = readFileSync(file, "utf8");
    let progress: Progress;
    try {
      progress = JSON.parse(bytes);
      if (progress.schemaVersion !== 1 || typeof progress.set !== "string" || !RELEASE_VERSION.test(progress.set)
        || !Array.isArray(progress.events) || !progress.owner || !progress.base || !progress.previousTag) throw new Refusal("record mismatch");
      if (progress.events.length > 1 && (!progress.evidence || !progress.target || !progress.policy)) throw new Refusal("record mismatch");
      if (progress.events.length > 2 && (!progress.dispatchMain || !progress.authorityPR)) throw new Refusal("record mismatch");
      if (progress.events.length > 3 && !progress.actualMain) throw new Refusal("record mismatch");
      checkBindings(progress);
      releaseStatus(progress);
    } catch { throw new Refusal("record mismatch"); }
    if (values.version !== undefined && values.version !== progress.set) throw new Refusal("version disagreement");
    return progress;
  };
  const save = (progress: Progress) => {
    checkBindings(progress);
    const status = releaseStatus(progress);
    const temporary = file + "." + randomUUID();
    writeFileSync(temporary, JSON.stringify(progress, null, 2) + "\n", { flag: "wx", mode: 0o600 });
    renameSync(temporary, file);
    return status;
  };
  const verify = (progress: Progress) => {
    const dispatch = verifiedDispatch(root, dir);
    const candidate = JSON.parse(readFileSync(join(dir, "candidate.json"), "utf8"));
    if (dispatch.version !== progress.set || progress.previousTag !== candidate.previousTag
      || (progress.target && progress.target !== dispatch.target_commit) || (progress.evidence && progress.evidence !== evidence(dir))) throw new Refusal("candidate drift");
    return dispatch.target_commit;
  };
  if (!["prepare", "run", "resume"].includes(action ?? "")) {
    return stableRead(dir, load, progress => {
      if (action === "verify" || progress.target) verify(progress);
    });
  }
  return withWriter(dir, () => {
    if (action === "prepare" && !existsSync(file)) {
      if (!values.version) throw new Refusal("missing version");
      const set = values.version;
      forecastSet(root, set);
      return save({ schemaVersion: 1, owner: owner(dir), set, previousTag: previousCoreTag(root)!, base: git(root, "rev-parse", "HEAD"),
        events: [{ stage: "prepare", at: started, lane: "unknown" }] });
    }
    const progress = load();
    if (progress.owner !== owner(dir)) throw new Refusal("read-only replica");
    const status = releaseStatus(progress);
    if (values.event !== undefined && (status.phase === "candidate" || status.phase === "complete" || values.event !== status.phase)) throw new Refusal("unexpected checkpoint");
    if (action === "prepare") return status;
    if (status.phase === "candidate") {
      const target = git(root, "rev-parse", "HEAD");
      if (git(root, "rev-parse", "--abbrev-ref", "HEAD") !== "HEAD" || git(root, "status", "--porcelain", "--untracked-files=normal")) throw new Refusal("reviewed detached candidate required");
      const manifest = join(dir, "packs/packages-manifest.json");
      if (!existsSync(join(dir, "candidate.json"))) {
        const preparationPR = Number(values.pr);
        if (!Number.isSafeInteger(preparationPR) || preparationPR <= 0) throw new Refusal("preparation PR required");
        const pr = JSON.parse(execFileSync(githubCli(), ["pr", "view", String(preparationPR), "--repo", "openlup/openlup",
          "--json", "state,baseRefName,mergeCommit"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }));
        if (pr.state !== "MERGED" || pr.baseRefName !== "main" || pr.mergeCommit?.oid !== target) throw new Refusal("wrong integration");
        const notesSha256 = digest(readFileSync(join(dir, "notes.md")));
        forecastSet(root, progress.set);
        if (!existsSync(join(dir, "packs"))) {
          mkdirSync(join(dir, "packs"), { mode: 0o700 });
          execFileSync(process.execPath, [resolveNpmCli(), "run", "packages:check", "--", "--cold", "--out", join(dir, "packs"), "--release-set", progress.set],
            { cwd: root, stdio: "ignore" });
        }
        const packs = readCurrentPackManifest(root, manifest, target);
        const packages = Object.fromEntries([...packs].map(([name, pack]) => [name, pack.sha256]));
        writeFileSync(join(dir, "candidate.json"), JSON.stringify({ preparationPR, notesSha256, packages, target,
          version: progress.set, previousTag: progress.previousTag }, null, 2) + "\n", { mode: 0o600, flag: "wx" });
      }
      const candidate = JSON.parse(readFileSync(join(dir, "candidate.json"), "utf8"));
      if (!/^[a-f0-9]{40}$/u.test(candidate.target) || candidate.version !== progress.set || candidate.previousTag !== progress.previousTag
        || digest(readFileSync(join(dir, "notes.md"))) !== candidate.notesSha256) throw new Refusal("candidate mismatch");
      // A failure before the candidate checkpoint leaves the retained integration in candidate.json.
      if (candidate.target !== target) throw new Refusal("reviewed detached candidate required");
      readCurrentPackManifest(root, manifest, target);
      if (!existsSync(join(dir, "qualification.json"))) {
        forecastSet(root, progress.set);
        execFileSync(process.execPath, ["scripts/packages/exact-set-qualification.mjs", "openlup-core-v" + progress.set,
          target, join(dir, "qualification.json"), "--candidate", manifest], { cwd: root, stdio: "ignore" });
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
      if (stage !== status.phase) throw new Refusal("unexpected checkpoint");
      if (!lanes.includes(lane)) throw new Refusal("invalid lane");
      if (stage === "dispatchIntent") {
        if (action !== "run") throw new Refusal("explicit dispatch intent required");
        const { preparationPR } = JSON.parse(readFileSync(join(dir, "candidate.json"), "utf8"));
        const pr = api("pulls/" + preparationPR);
        if (!pr.merged || pr.base?.ref !== "main" || pr.merge_commit_sha !== progress.target) throw new Refusal("unverified preparation PR");
        const main = assertOnFreshMain(root, progress.target!);
        for (const context of REQUIRED_CONTEXTS) {
          const runs = api("commits/" + progress.target + "/check-runs?check_name=" + context + "&filter=latest&per_page=100");
          if (!contextPassed(runs)) throw new Refusal("candidate checks incomplete");
        }
        for (const workflow of RELEASE_WORKFLOWS) {
          for (const active of ACTIVE_RUN_STATUSES) {
            const runs = api("actions/workflows/" + workflow + "/runs?status=" + active + "&per_page=1");
            if (!Array.isArray(runs.workflow_runs) || runs.workflow_runs.length || runs.total_count !== 0) throw new Refusal("release in flight");
          }
        }
        if (api("commits/main").sha !== main) throw new Refusal("refresh dispatch main");
        progress.dispatchMain = main;
        progress.authorityPR = preparationPR;
        progress.events.push({ stage, lane, at: Date.now() });
      } else {
        if (!Number.isSafeInteger(run) || run <= 0 || !Number.isSafeInteger(attempt) || attempt <= 0) throw new Refusal("verified run and attempt required");
        const observed = api("actions/runs/" + run);
        if (observed.id !== run || observed.run_attempt !== attempt || observed.repository?.full_name !== "openlup/openlup"
          || observed.head_repository?.full_name !== "openlup/openlup") throw new Refusal("run or attempt mismatch");
        checkObservation(progress, stage, observed, sha => {
          if (!/^[a-f0-9]{40}$/u.test(sha)) throw new Refusal("dispatch mismatch");
          const fresh = assertOnFreshMain(root, progress.target!);
          const lineage = git(root, "rev-list", "--first-parent", fresh).split("\n");
          if (!lineage.includes(sha) || lineage.indexOf(sha) > lineage.indexOf(progress.dispatchMain!)) throw new Refusal("dispatch outside main");
          assertOnFreshMain(root, sha);
        });
        progress.events.push({ stage, lane, at: Date.now(), run, attempt });
      }
    }
    return save(progress);
  });
}

// A local refusal cannot compile without an explicit, safe recovery instruction.
const remedies = {
  "GitHub CLI missing": ["missingGitHubCLI", "installSystemGitHubCLI"],
  "unknown action": ["invalidArguments", "checkUsage"],
  "invalid set version": ["invalidVersion", "chooseStableVersion"],
  "missing version": ["missingVersion", "provideVersion"],
  "version disagreement": ["versionMismatch", "checkVersionAndDirectory"],
  "record required": ["missingRecord", "provideRecord"],
  "linked input": ["linkedEvidence", "useUnlinkedPrivateFiles"],
  "missing directory": ["missingDirectory", "locatePrivateDirectory"],
  "missing progress": ["missingProgress", "checkDirectoryOrPrepare"],
  "use a private directory outside the checkout": ["unsafeDirectory", "usePrivateRecordOutsideCheckout"],
  "invalid progress file": ["unsafeProgress", "checkRegularProgressFile"],
  "record mismatch": ["invalidRecord", "verifyRecordAndBackup"],
  "invalid release history": ["invalidHistory", "verifyRunHistory"],
  "invalid timeline": ["invalidTimeline", "checkClockAndTimeline"],
  "writer active": ["writerBusy", "reconcileWriter"],
  "read-only replica": ["replica", "resumeOnOriginalHost"],
  "reviewed detached candidate required": ["checkoutRequired", "useCleanDetachedIntegration"],
  "preparation PR required": ["missingPreparationPR", "providePreparationPR"],
  "wrong integration": ["integrationMismatch", "checkPreparationMergeCommit"],
  "unverified preparation PR": ["unverifiedPR", "checkPreparationMergeCommit"],
  "candidate drift": ["candidateChanged", "verifyFrozenInputs"],
  "candidate mismatch": ["candidateChanged", "verifyFrozenInputs"],
  "unexpected checkpoint": ["wrongPhase", "status"],
  "invalid lane": ["invalidLane", "selectTimingLane"],
  "explicit dispatch intent required": ["intentRequiresRun", "useRunForAuthorizedIntent"],
  "candidate checks incomplete": ["checksIncomplete", "inspectCandidateChecks"],
  "release in flight": ["activeRelease", "reconcileDispatch"],
  "refresh dispatch main": ["mainDrift", "auditMain"],
  "verified run and attempt required": ["missingRun", "provideRunAndAttempt"],
  "run or attempt mismatch": ["runMismatch", "reconcileRun"],
  "run incomplete": ["runIncomplete", "inspectWorkflowResult"],
  "dispatch mismatch": ["dispatchMismatch", "reconcileDispatch"],
  "dispatch outside main": ["dispatchRevisionMismatch", "auditMain"],
  "different dispatch": ["dispatchChanged", "reconcileDispatch"],
  "wrong core publisher": ["publisherMismatch", "checkCorePublisher"],
  "wrong qualification workflow": ["workflowMismatch", "checkTutorialRun"],
  "different qualification": ["qualificationChanged", "checkTutorialRunAndAttempt"],
} as const;

export class Refusal extends Error {
  readonly key: keyof typeof remedies;
  constructor(key: keyof typeof remedies) { super(key); this.key = key; }
}

export function recovery(error: unknown): readonly [string, string] {
  if (error instanceof Refusal) return remedies[error.key];
  const failure = error as NodeJS.ErrnoException & { status?: number | null; signal?: string };
  if (failure?.cause instanceof Error && failure.cause !== error) return recovery(failure.cause);
  if (failure?.status !== undefined || failure?.signal || failure?.syscall?.startsWith("spawn")) return ["commandFailed", "checkCommandAndAccess"];
  if (failure?.code === "ENOENT") return ["missingInput", "checkRequiredFiles"];
  if (failure?.code === "EEXIST") return ["existingInput", "reconcileExistingEvidence"];
  if (failure?.code?.startsWith("ERR_PARSE_ARGS")) return ["invalidArguments", "checkUsage"];
  const message = error instanceof Error ? error.message : "";
  if (message.startsWith("forecast requires")) return ["priorSetOrVersion", "checkTagsAndVersion"];
  if (message.startsWith("forecast version")) return ["preparedVersionMismatch", "checkPreparedSet"];
  if (message.startsWith("upgrade capacity")) return ["capacityExceeded", "inspectUpgradeForecast"];
  if (message.startsWith("release gate:")) return ["gateRefusal", "auditMainAndChecks"];
  if (/^(?:reviewed notes|invalid previous set|schema qualification|candidate )/u.test(message)) return ["candidateChanged", "verifyFrozenInputs"];
  if (error instanceof SyntaxError) return ["invalidEvidence", "inspectEvidenceAndRunResponse"];
  return ["unverifiedInputs", "checkManifestNotesAndQualification"];
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  try {
    const result = operator(process.cwd(), process.argv.slice(2));
    const output = process.argv.includes("--summary") && "phase" in result
      ? [result.set, result.state, result.nextAction].join(" ") : JSON.stringify(result);
    process.stdout.write(output + "\n");
  } catch (error) {
    const [reason, nextAction] = recovery(error);
    const state = reason === "writerBusy" ? "uncertain" : reason === "commandFailed" ? "failed" : "blocked";
    console.log(JSON.stringify({ schemaVersion: 1, state, set: null, phase: null, completed: [], pending: [], evidence: null,
      reason, nextAction, retryAfter: null, requiresHuman: false, timings: null }));
    process.exitCode = 1;
  }
}
