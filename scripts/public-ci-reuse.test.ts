import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { deflateRawSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import {
  ALL_REUSE_LANES,
  completedMergeGroup,
  completedPullRequestForMergeGroup,
  completedPullRequestLanesForMergeGroup,
  extractSingleZipEntry,
  GITHUB_API_OVERALL_DEADLINE_MS,
  GITHUB_API_TIMEOUT_MS,
  hasSensitiveCiPath,
  NO_REUSE_LANES,
  PR_TESTED_TREE_ARTIFACT,
  PR_TESTED_TREE_FILENAME,
  resolveReuseDecision,
  resolveReuseLanes,
  reuseDecisionLog,
  writePrTestedTree,
} from "./public-ci-reuse.mjs";

describe("CI reuse log boundary", () => {
  it("keeps hostile status text on one physical log line", () => {
    const line = reuseDecisionLog(false, "push", "bad\n::warning::forged\r\u001b[31m\u2028next");
    expect(line.split(/\r?\n/u)).toHaveLength(1);
    expect(line).not.toContain("\u001b");
    expect(line).toContain("\\n::warning::forged\\r\\u001b[31m\\u2028next");
  });
});

const sha = "a".repeat(40);
function fixture() {
  const repository = { id: 1376035358, full_name: "openlup/openlup", private: false };
  const run = { id: 100, workflow_id: 30, run_attempt: 2, event: "merge_group", head_sha: sha,
    path: ".github/workflows/published-tree-ci.yml", repository, head_repository: repository,
    head_branch: "gh-readonly-queue/main/pr-1", status: "completed", conclusion: "success" };
  const jobs = ["dco", "typecheck", "install-proof", "test", "self-check", "gitleaks", "pgtap", "install-packages", "install-starter", "install-fixture", "install-fresh-store",
    "install-browser (0)", "install-browser (10)", "install-browser (1)", "install-browser (2,4)", "install-browser (3,5)", "install-browser (6)",
    "install-browser (7,8)", "install-browser (9)",
    ...[1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((shard) => `test-full-shard (${shard}/10)`)].map((name, id) => ({
    id: id + 1, name, head_sha: sha, status: "completed", conclusion: "success",
  }));
  const listing = { total_count: 1, workflow_runs: [structuredClone(run)] };
  const result = { total_count: jobs.length, jobs };
  const calls: string[] = [];
  const input = { eventName: "push", ref: "refs/heads/main", sha, checkout: sha,
    event: { repository, ref: "refs/heads/main", after: sha }, token: "fixture-token",
    delaysMs: [0, 0],
    fetcher: async (url: string, options: RequestInit) => {
      calls.push(url);
      expect(url.startsWith("https://api.github.com/repos/openlup/openlup/")).toBe(true);
      expect(options.headers).toMatchObject({ Authorization: "Bearer fixture-token" });
      const body = url.includes("/jobs?") ? result : url.includes("/actions/runs/") ? run : listing;
      return new Response(JSON.stringify(body));
    },
  };
  return { input, run, listing, result, jobs, calls };
}
type Fixture = ReturnType<typeof fixture>;
describe("exact-commit post-merge reuse", () => {
  it("reuses all completed group checks and reads jobs of the latest attempt", async () => {
    const f = fixture();
    expect(await completedMergeGroup(f.input)).toBe(true);
    expect(f.calls[2]).toContain("/runs/100/attempts/2/jobs?");
    expect(f.calls).toHaveLength(5);
    expect(f.calls.at(-1)).toContain("/actions/runs/100");
  });
  it.each(["pull_request", "merge_group", "workflow_dispatch"])("never reuses on %s", async eventName => {
    const f = fixture(); f.input.eventName = eventName;
    expect(await completedMergeGroup(f.input)).toBe(false); expect(f.calls).toEqual([]);
  });
  it.each([
    (f: Fixture) => { f.input.checkout = "b".repeat(40); },
    (f: Fixture) => { f.input.sha = "main"; },
    (f: Fixture) => { f.input.ref = "refs/heads/other"; },
    (f: Fixture) => { f.input.event.after = "b".repeat(40); },
    (f: Fixture) => { f.input.event.ref = "refs/heads/other"; },
    (f: Fixture) => { f.input.event.repository.private = true; },
    (f: Fixture) => { f.input.event.repository.id++; },
    (f: Fixture) => { f.input.token = ""; },
  ])("runs normally without trusted main-push identity %#", async mutate => {
    const f = fixture(); mutate(f); expect(await completedMergeGroup(f.input)).toBe(false); expect(f.calls).toEqual([]);
  });
  it.each([
    (f: Fixture) => { f.listing.total_count++; },
    (f: Fixture) => { f.listing.workflow_runs = []; f.listing.total_count = 0; },
    (f: Fixture) => { f.listing.workflow_runs.push(structuredClone(f.run)); f.listing.total_count++; },
    (f: Fixture) => { f.run.head_sha = "b".repeat(40); },
    (f: Fixture) => { f.run.event = "pull_request"; },
    (f: Fixture) => { f.run.path = ".github/workflows/other.yml"; },
    (f: Fixture) => { f.run.head_repository = { ...f.run.repository, id: 1 }; },
    (f: Fixture) => { f.run.head_branch = "main"; },
    (f: Fixture) => { f.run.workflow_id++; },
    (f: Fixture) => { f.run.run_attempt++; },
    (f: Fixture) => { f.run.conclusion = "failure"; },
    (f: Fixture) => { f.run.status = "in_progress"; },
    (f: Fixture) => { f.result.total_count++; },
    (f: Fixture) => { f.jobs.splice(f.jobs.findIndex(job => job.name === "pgtap"), 1); f.result.total_count--; },
    (f: Fixture) => { f.jobs[0]!.conclusion = "skipped"; },
    (f: Fixture) => { f.jobs[0]!.head_sha = "b".repeat(40); },
    (f: Fixture) => { f.jobs[0]!.status = "in_progress"; },
    (f: Fixture) => { f.jobs.push({ ...f.jobs[0]!, id: f.jobs.length + 1 }); f.result.total_count++; },
  ])("falls back on missing or contradictory execution evidence %#", async mutate => {
    const f = fixture(); mutate(f); expect(await completedMergeGroup(f.input)).toBe(false);
  });
  it("reuses when scope-gate skipped pgtap on merge_group but refuses non-success/non-skipped pgtap", async () => {
    const skipped = fixture();
    skipped.jobs.find(job => job.name === "pgtap")!.conclusion = "skipped";
    expect(await completedMergeGroup(skipped.input)).toBe(true);
    for (const conclusion of ["failure", "cancelled", "timed_out", ""]) {
      const f = fixture();
      f.jobs.find(job => job.name === "pgtap")!.conclusion = conclusion;
      expect(await completedMergeGroup(f.input), conclusion).toBe(false);
    }
  });
  it.each(["failure", "cancelled", "skipped", "timed_out", ""])(
    "refuses a %s full-root aggregate even when the run is green", async conclusion => {
      const f = fixture();
      f.jobs.find(job => job.name === "test")!.conclusion = conclusion;
      expect(await completedMergeGroup(f.input)).toBe(false);
    },
  );
  it("refuses missing or duplicate full-root aggregates", async () => {
    const missing = fixture();
    missing.jobs.splice(missing.jobs.findIndex(job => job.name === "test"), 1);
    missing.result.total_count--;
    expect(await completedMergeGroup(missing.input)).toBe(false);
    const duplicate = fixture();
    duplicate.jobs.push({ ...duplicate.jobs.find(job => job.name === "test")!, id: 99 });
    duplicate.result.total_count++;
    expect(await completedMergeGroup(duplicate.input)).toBe(false);
  });
  it("does not use an older successful run when the latest one failed", async () => {
    const f = fixture(); f.listing.workflow_runs.push({ ...f.run, id: 101, conclusion: "failure" }); f.listing.total_count++;
    expect(await completedMergeGroup(f.input)).toBe(false);
  });
  it.each(["rerun", "new-run", "late-rerun"])("refuses %s that supersedes evidence during collection", async movement => {
    const f = fixture();
    const transport = f.input.fetcher;
    let listings = 0;
    f.input.fetcher = async (url, options) => {
      const response = await transport(url, options);
      if (url.includes("/runs?")) listings++;
      if (movement === "late-rerun" ? listings === 2 : url.includes("/jobs?")) {
        if (movement === "new-run") {
          f.listing.workflow_runs.push({ ...f.run, id: 101, conclusion: "failure" }); f.listing.total_count++;
        } else {
          f.run.run_attempt = 3; f.run.status = "queued"; f.run.conclusion = "";
          if (movement !== "late-rerun") Object.assign(f.listing.workflow_runs[0]!, f.run);
        }
      }
      return response;
    };
    expect(await completedMergeGroup(f.input)).toBe(false);
  });
  it.each([new Response("unavailable", { status: 503 }), new Response("{malformed"), new Error("network unavailable")])(
    "falls back when GitHub evidence is unavailable %#", async response => {
      const f = fixture();
      f.input.fetcher = async () => { if (response instanceof Error) throw response; return response.clone(); };
      expect(await completedMergeGroup(f.input)).toBe(false);
    },
  );
  it("succeeds after a transient 502 or empty listing on attempt 1", async () => {
    const f502 = fixture();
    const transport502 = f502.input.fetcher;
    let firstListing = true;
    f502.input.fetcher = async (url, options) => {
      if (firstListing && url.includes("/runs?")) {
        firstListing = false;
        return new Response("bad gateway", { status: 502 });
      }
      return transport502(url, options);
    };
    const reasons502: string[] = [];
    expect(await completedMergeGroup({ ...f502.input, delaysMs: [0, 0], onReason: r => reasons502.push(r) })).toBe(true);
    expect(reasons502).toEqual([]);
    expect(f502.calls).toHaveLength(5);

    const fEmpty = fixture();
    const transportEmpty = fEmpty.input.fetcher;
    let attemptCount = 0;
    fEmpty.input.fetcher = async (url, options) => {
      if (url.includes("/runs?")) {
        attemptCount++;
        if (attemptCount === 1) return new Response(JSON.stringify({ total_count: 0, workflow_runs: [] }));
        if (attemptCount === 2) {
          return new Response(JSON.stringify({ total_count: 1, workflow_runs: [{ ...fEmpty.run, status: "in_progress", conclusion: "" }] }));
        }
      }
      return transportEmpty(url, options);
    };
    expect(await completedMergeGroup({ ...fEmpty.input, delaysMs: [0, 0] })).toBe(true);
    expect(attemptCount).toBe(4);
  });
  it("fails closed after exhausting all attempts and reports a non-sensitive reason", async () => {
    const f = fixture();
    const slept: number[] = [];
    const reasons: string[] = [];
    let listingCalls = 0;
    f.input.fetcher = async url => {
      if (url.includes("/runs?")) listingCalls++;
      return new Response("bad gateway", { status: 502 });
    };
    const inputWithDefaultDelays = { ...f.input, delaysMs: undefined };
    expect(await completedMergeGroup({
      ...inputWithDefaultDelays,
      sleep: async ms => { slept.push(ms); },
      onReason: reason => { reasons.push(reason); },
    })).toBe(false);
    expect(listingCalls).toBe(3);
    expect(slept).toEqual([2000, 5000]);
    expect(reasons).toEqual(["GitHub API HTTP 502"]);
    expect(reasons[0]).not.toContain("fixture-token");

    const fEmpty = fixture();
    const emptyReasons: string[] = [];
    fEmpty.listing.workflow_runs = [];
    fEmpty.listing.total_count = 0;
    expect(await completedMergeGroup({
      ...fEmpty.input,
      delaysMs: [0, 0],
      onReason: reason => { emptyReasons.push(reason); },
    })).toBe(false);
    expect(emptyReasons).toEqual(["no merge_group workflow runs found yet"]);
    expect(emptyReasons[0]).not.toContain("fixture-token");
  });
});

function buildSingleFileZip(fileName: string, content: string, { deflate = true, dataDescriptor = false } = {}): Buffer {
  const nameBuf = Buffer.from(fileName, "utf8");
  const rawBuf = Buffer.from(content, "utf8");
  const bodyBuf = deflate ? deflateRawSync(rawBuf) : rawBuf;
  const method = deflate ? 8 : 0;
  const flags = dataDescriptor ? 0x0008 : 0;

  const lfh = Buffer.alloc(30);
  lfh.writeUInt32LE(0x04034b50, 0);
  lfh.writeUInt16LE(20, 4);
  lfh.writeUInt16LE(flags, 6);
  lfh.writeUInt16LE(method, 8);
  lfh.writeUInt32LE(dataDescriptor ? 0 : bodyBuf.length, 18);
  lfh.writeUInt32LE(dataDescriptor ? 0 : rawBuf.length, 22);
  lfh.writeUInt16LE(nameBuf.length, 26);
  lfh.writeUInt16LE(0, 28);

  const dd = dataDescriptor ? Buffer.alloc(16) : Buffer.alloc(0);
  if (dataDescriptor) {
    dd.writeUInt32LE(0x08074b50, 0);
    dd.writeUInt32LE(bodyBuf.length, 8);
    dd.writeUInt32LE(rawBuf.length, 12);
  }

  const cdOffset = lfh.length + nameBuf.length + bodyBuf.length + dd.length;
  const cd = Buffer.alloc(46);
  cd.writeUInt32LE(0x02014b50, 0);
  cd.writeUInt16LE(20, 4);
  cd.writeUInt16LE(20, 6);
  cd.writeUInt16LE(flags, 8);
  cd.writeUInt16LE(method, 10);
  cd.writeUInt32LE(bodyBuf.length, 20);
  cd.writeUInt32LE(rawBuf.length, 24);
  cd.writeUInt16LE(nameBuf.length, 28);
  cd.writeUInt32LE(0, 42);

  const cdSize = cd.length + nameBuf.length;
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(cdSize, 12);
  eocd.writeUInt32LE(cdOffset, 16);

  return Buffer.concat([lfh, nameBuf, bodyBuf, dd, cd, nameBuf, eocd]);
}

function mergeGroupFixture() {
  const repository = { id: 1376035358, full_name: "openlup/openlup", private: false };
  const baseSha = "1".repeat(40);
  const prHeadSha = "2".repeat(40);
  const groupHeadSha = "3".repeat(40);
  const treeSha = "4".repeat(40);
  const headRef = `refs/heads/gh-readonly-queue/main/pr-1359-${baseSha}`;
  const pr = {
    number: 1359,
    state: "open",
    draft: false,
    merged: false,
    base: { ref: "main" },
    head: { sha: prHeadSha, ref: "feat/example", repo: { id: 1376035358 } },
  };
  const run = {
    id: 200,
    workflow_id: 30,
    run_attempt: 2,
    event: "pull_request",
    head_sha: prHeadSha,
    path: ".github/workflows/published-tree-ci.yml",
    repository,
    head_repository: { id: 1376035358 },
    head_branch: "feat/example",
    status: "completed",
    conclusion: "success",
  };
  // Attempt 1 had mechanical checks green and native-review failed; attempt 2 reran native-review to green.
  const jobs = [
    ...["scope-gate", "dco", "typecheck", "install-proof", "test", "self-check", "gitleaks", "pgtap"].map((name, idx) => ({
      id: idx + 1, run_id: run.id, run_attempt: 1, name, head_sha: prHeadSha, status: "completed", conclusion: "success",
    })),
    { id: 50, run_id: run.id, run_attempt: 1, name: "native-review", head_sha: prHeadSha, status: "completed", conclusion: "failure" },
    { id: 51, run_id: run.id, run_attempt: 2, name: "native-review", head_sha: prHeadSha, status: "completed", conclusion: "success" },
  ];
  const prTreePayload = {
    version: 1,
    repository_id: 1376035358,
    repository: "openlup/openlup",
    event: "pull_request",
    pr: 1359,
    pr_head_sha: prHeadSha,
    pr_base_sha: baseSha,
    merge_commit_sha: "5".repeat(40),
    parent1_sha: baseSha,
    parent2_sha: prHeadSha,
    tested_tree_sha: treeSha,
  };
  const artifact = {
    id: 9001,
    name: PR_TESTED_TREE_ARTIFACT,
    expired: false,
    size_in_bytes: 512,
  };
  const state = {
    diffPaths: ["src/domains/orders/example.ts", "tests/orders/example.test.ts"],
    parentsLine: `${groupHeadSha} ${baseSha} ${prHeadSha}`,
    checkoutTree: treeSha,
    pr,
    run,
    listing: { total_count: 1, workflow_runs: [structuredClone(run)] },
    jobs,
    artifacts: { total_count: 1, artifacts: [artifact] },
    prTreePayload,
    zipOverride: undefined as Buffer | undefined,
  };
  const calls: string[] = [];
  const input = {
    eventName: "merge_group",
    ref: headRef,
    sha: groupHeadSha,
    checkout: groupHeadSha,
    event: {
      action: "checks_requested",
      repository,
      merge_group: {
        base_ref: "refs/heads/main",
        base_sha: baseSha,
        head_ref: headRef,
        head_sha: groupHeadSha,
      },
    },
    token: "fixture-token",
    delaysMs: [0, 0],
    runGit: (args: string[]) => {
      if (args[0] === "diff") return `${state.diffPaths.join("\0")}\0`;
      if (args[0] === "rev-list") return `${state.parentsLine}\n`;
      if (args[0] === "rev-parse") return `${state.checkoutTree}\n`;
      throw new Error(`unexpected git args: ${args.join(" ")}`);
    },
    fetcher: async (url: string, options: RequestInit) => {
      calls.push(url);
      expect(url.startsWith("https://api.github.com/repos/openlup/openlup/")).toBe(true);
      expect(options.headers).toMatchObject({ Authorization: "Bearer fixture-token" });
      if (url.endsWith(`/pulls/${pr.number}`)) return new Response(JSON.stringify(state.pr));
      if (url.includes("/runs?")) return new Response(JSON.stringify(state.listing));
      if (url.includes("/jobs?")) return new Response(JSON.stringify({ total_count: state.jobs.length, jobs: state.jobs }));
      if (url.includes("/artifacts?")) return new Response(JSON.stringify(state.artifacts));
      if (url.includes("/artifacts/") && url.endsWith("/zip")) {
        const zip = state.zipOverride ?? buildSingleFileZip(
          PR_TESTED_TREE_FILENAME,
          JSON.stringify(state.prTreePayload),
          { deflate: true, dataDescriptor: true },
        );
        return new Response(new Uint8Array(zip));
      }
      if (url.includes(`/actions/runs/${state.run.id}`)) return new Response(JSON.stringify(state.run));
      return new Response("not found", { status: 404 });
    },
  };
  return { input, state, calls, baseSha, prHeadSha, groupHeadSha, treeSha };
}

function squashFixture(f = mergeGroupFixture()) {
  const { baseSha, groupHeadSha, prHeadSha, treeSha, state, input } = f;
  state.parentsLine = `${groupHeadSha} ${baseSha}`;
  const entry = {
    id: "entry-1", enqueuedAt: "2026-12-24T11:23:00Z", baseCommit: { oid: baseSha },
    headCommit: { oid: groupHeadSha, tree: { oid: treeSha }, parents: { totalCount: 1, nodes: [{ oid: baseSha }] },
      message: "Update checkout (#1359)", signature: { isValid: true, wasSignedByGitHub: true } },
  };
  const databaseId = input.event.repository.id;
  const pullRequest = { number: state.pr.number, state: "OPEN", isDraft: false, baseRefName: "main",
    headRefOid: prHeadSha, headRefName: state.pr.head.ref, headRepository: { databaseId }, mergeQueueEntry: entry };
  const repository = { databaseId, nameWithOwner: "openlup/openlup", isPrivate: false,
    mergeQueue: { configuration: { mergeMethod: "SQUASH" } }, pullRequest };
  const evidence = { reads: 0, replace: false, removed: false, missing: false, unavailable: false,
    fetches: [] as string[][], prediction: treeSha };
  const { runGit, fetcher } = input;
  input.fetcher = async (url, options) => {
    if (new URL(url).pathname.endsWith("/rules/branches/main")) {
      return Response.json([{ type: "merge_queue", parameters: { merge_method: "SQUASH" } }]);
    }
    if (url !== "https://api.github.com/graphql") return fetcher(url, options);
    expect(options.method).toBe("POST");
    expect(options.signal).toBeInstanceOf(AbortSignal);
    if (++evidence.reads === 2 && evidence.replace) entry.id = "entry-2";
    if (evidence.removed) return Response.json({ data: { repository: { ...repository,
      pullRequest: { ...pullRequest, mergeQueueEntry: null } } } });
    return Response.json({ data: { repository } });
  };
  input.runGit = args => {
    if (args[0] === "rev-parse" && args.includes("--quiet") && evidence.missing) throw new Error("absent commit");
    if (args.includes("fetch")) {
      evidence.fetches.push(args);
      if (evidence.unavailable) throw new Error("fetch failed");
      return "";
    }
    if (args[0] === "merge-tree" && args[3] === baseSha && args[4] === prHeadSha) return evidence.prediction;
    return runGit(args);
  };
  return { ...f, evidence, pullRequest };
}

describe("exact-tree merge_group reuse", () => {
  it("AC-1: reuses completed pull_request checks when base parent and tree match (including partial rerun)", async () => {
    const f = mergeGroupFixture();
    expect(await completedPullRequestForMergeGroup(f.input)).toBe(true);
    expect(await resolveReuseDecision(f.input)).toBe(true);
  });

  it.each([true, false])("keeps full checks after a partial application retry with inherited scope %s", async inherited => {
    const f = mergeGroupFixture();
    for (const job of [...f.state.jobs]) {
      if (job.name === "install-proof" || (inherited && job.name === "scope-gate")) {
        f.state.jobs.push({ ...job, id: job.id + 100, run_attempt: 2, conclusion: "success" });
      }
    }
    const reasons: string[] = [];
    expect(await completedPullRequestLanesForMergeGroup({
      ...f.input, onReason: (reason: string) => { reasons.push(reason); },
    })).toEqual(NO_REUSE_LANES);
    expect(reasons).toContain(inherited ? "pull_request check scope-gate must complete uniquely on attempt 1"
      : "pull_request check install-proof run_attempt differs from scope-gate");
  });

  it("binds a single-parent group twice and fetches only an absent exact public source", async () => {
    const f = squashFixture();
    f.evidence.missing = true;
    expect(await resolveReuseLanes(f.input)).toEqual(ALL_REUSE_LANES);
    expect(f.evidence.reads).toBe(2);
    expect(f.evidence.fetches).toEqual([["-c", "transfer.fsckObjects=true", "fetch", "--no-tags",
      "--no-write-fetch-head", "--no-recurse-submodules", "https://github.com/openlup/openlup.git", f.prHeadSha]]);
  });

  it.each(["removed", "replaced", "source", "tree", "fork", "ref", "fetch", "artifact", "jobs"])(
    "runs ordinary checks when squash evidence fails for %s", async failure => {
      const f = squashFixture();
      if (failure === "removed") f.evidence.removed = true;
      if (failure === "replaced") f.evidence.replace = true;
      if (failure === "source") f.pullRequest.headRefOid = "9".repeat(40);
      if (failure === "tree") f.evidence.prediction = "9".repeat(40);
      if (failure === "fork") f.state.pr.head.repo.id++;
      if (failure === "ref") f.input.ref = f.input.event.merge_group.head_ref = f.input.ref.slice(0, -1);
      if (failure === "fetch") f.evidence.missing = f.evidence.unavailable = true;
      if (failure === "artifact") f.state.prTreePayload.parent2_sha = "9".repeat(40);
      if (failure === "jobs") f.state.jobs[0]!.conclusion = "cancelled";
      expect(await resolveReuseLanes(f.input)).toEqual(NO_REUSE_LANES);
      if (failure === "replaced") expect(f.evidence.reads).toBe(2);
      if (failure === "ref") expect(f.calls).toEqual([]);
    },
  );

  it("keeps the original source across API retries and limits a missing source fetch to the remaining budget", async () => {
    const f = squashFixture();
    f.evidence.missing = f.evidence.replace = true;
    const { fetcher, runGit } = f.input;
    const fetchTimeouts: number[] = [];
    let clock = 0;
    expect(await resolveReuseLanes({
      ...f.input, now: () => clock, overallDeadlineMs: 2000,
      runGit: (args: string[], timeout?: number) => {
        if (args.includes("fetch")) fetchTimeouts.push(timeout ?? -1);
        return runGit(args);
      },
      fetcher: async (url: string, options: RequestInit) => {
        if (url.endsWith("/graphql")) clock += 100;
        if (url.includes("/runs?") && clock === 100) return new Response("", { status: 502 });
        return fetcher(url, options);
      },
    })).toEqual(NO_REUSE_LANES);
    expect(f.evidence.reads).toBe(2);
    expect(fetchTimeouts).toEqual([1900]);
  });

  it("AC-1b: supports stored and deflated zip artifacts and rejects wrong entry names", () => {
    const stored = buildSingleFileZip(PR_TESTED_TREE_FILENAME, '{"ok":true}', { deflate: false });
    expect(extractSingleZipEntry(stored, PR_TESTED_TREE_FILENAME)).toBe('{"ok":true}');
    const deflated = buildSingleFileZip(PR_TESTED_TREE_FILENAME, '{"ok":true}', { deflate: true, dataDescriptor: true });
    expect(extractSingleZipEntry(deflated, PR_TESTED_TREE_FILENAME)).toBe('{"ok":true}');
    expect(() => extractSingleZipEntry(stored, "other.json")).toThrow(/unexpected artifact entry/u);
  });

  it("AC-2: refuses reuse when main moved (parent1_sha mismatch) or tree changed", async () => {
    const movedMain = mergeGroupFixture();
    movedMain.state.prTreePayload.parent1_sha = "9".repeat(40);
    expect(await completedPullRequestForMergeGroup(movedMain.input)).toBe(false);

    const changedTree = mergeGroupFixture();
    changedTree.state.prTreePayload.tested_tree_sha = "8".repeat(40);
    expect(await completedPullRequestForMergeGroup(changedTree.input)).toBe(false);
  });

  it.each([
    ".github/workflows/published-tree-ci.yml",
    ".github/AI_CONTRIBUTION_POLICY.md",
    "scripts/public-ci-reuse.mjs",
    "scripts/agent-review-queue-source.mjs",
    "scripts/ci-artifact-zip.mjs",
    "scripts/ci-test-scope.mjs",
    "scripts/ci-vitest-shard.mjs",
    "scripts/packages/release-gate.ts",
    "scripts/starter-browser-ci.mjs",
    "scripts/public-ci-pgtap.mjs",
    "scripts/public-ci-dependencies.mjs",
    "scripts/public-ci-neutrality.mjs",
  ])("AC-3: fails closed before any GitHub API call when %s changed", async sensitivePath => {
    expect(hasSensitiveCiPath([sensitivePath])).toBe(true);
    const f = mergeGroupFixture();
    f.state.diffPaths = ["src/app.ts", sensitivePath];
    expect(await completedPullRequestForMergeGroup(f.input)).toBe(false);
    expect(f.calls).toEqual([]);
  });

  it.each([
    (f: ReturnType<typeof mergeGroupFixture>) => { f.state.artifacts = { total_count: 0, artifacts: [] }; },
    (f: ReturnType<typeof mergeGroupFixture>) => { f.state.artifacts.artifacts[0]!.expired = true; },
    (f: ReturnType<typeof mergeGroupFixture>) => { f.state.artifacts.artifacts[0]!.size_in_bytes = 999999; },
    (f: ReturnType<typeof mergeGroupFixture>) => { f.state.prTreePayload.pr = 9999; },
    (f: ReturnType<typeof mergeGroupFixture>) => { f.state.prTreePayload.pr_head_sha = "f".repeat(40); },
    (f: ReturnType<typeof mergeGroupFixture>) => { f.state.prTreePayload.parent2_sha = "f".repeat(40); },
    (f: ReturnType<typeof mergeGroupFixture>) => { f.state.zipOverride = Buffer.from("not-a-zip"); },
  ])("AC-4: fails closed on missing, expired or mismatched pr-tested-tree artifact %#", async mutate => {
    const f = mergeGroupFixture();
    mutate(f);
    expect(await completedPullRequestForMergeGroup(f.input)).toBe(false);
  });

  it("AC-5: fails closed when native-review or any required check did not succeed or run is superseded", async () => {
    const missingReview = mergeGroupFixture();
    missingReview.state.jobs = missingReview.state.jobs.filter(job => job.id !== 51);
    expect(await completedPullRequestForMergeGroup(missingReview.input)).toBe(false);

    const skippedTest = mergeGroupFixture();
    skippedTest.state.jobs.find(job => job.name === "test")!.conclusion = "skipped";
    expect(await completedPullRequestForMergeGroup(skippedTest.input)).toBe(false);

    const skippedPgtap = mergeGroupFixture();
    skippedPgtap.state.jobs.find(job => job.name === "pgtap")!.conclusion = "skipped";
    expect(await completedPullRequestForMergeGroup(skippedPgtap.input)).toBe(true);

    const superseded = mergeGroupFixture();
    const origFetcher = superseded.input.fetcher;
    let listingCalls = 0;
    superseded.input.fetcher = async (url, options) => {
      const response = await origFetcher(url, options);
      if (url.includes("/runs?")) {
        listingCalls += 1;
        if (listingCalls === 1) {
          superseded.state.listing.workflow_runs.push({ ...superseded.state.run, id: 201, status: "in_progress", conclusion: "" });
          superseded.state.listing.total_count = 2;
        }
      }
      return response;
    };
    expect(await completedPullRequestForMergeGroup(superseded.input)).toBe(false);
  });

  it("writes pr-tested-tree.json only for valid two-parent pull_request merge checkouts", () => {
    const dir = mkdtempSync(join(tmpdir(), "openlup-pr-tree-"));
    try {
      const out = join(dir, PR_TESTED_TREE_FILENAME);
      const base = "1".repeat(40);
      const head = "2".repeat(40);
      const merge = "3".repeat(40);
      const tree = "4".repeat(40);
      const ok = writePrTestedTree({
        outputPath: out,
        eventName: "pull_request",
        event: {
          number: 42,
          repository: { id: 1376035358, full_name: "openlup/openlup", private: false },
          pull_request: { number: 42, base: { sha: base }, head: { sha: head } },
        },
        runGit: (args: string[]) => (args[0] === "rev-list" ? `${merge} ${base} ${head}\n` : `${tree}\n`),
      });
      expect(ok).toBe(true);
      expect(JSON.parse(readFileSync(out, "utf8"))).toEqual({
        version: 1,
        repository_id: 1376035358,
        repository: "openlup/openlup",
        event: "pull_request",
        pr: 42,
        pr_head_sha: head,
        pr_base_sha: base,
        merge_commit_sha: merge,
        parent1_sha: base,
        parent2_sha: head,
        tested_tree_sha: tree,
      });

      const bad = writePrTestedTree({
        outputPath: join(dir, "bad.json"),
        eventName: "pull_request",
        event: {
          number: 42,
          repository: { id: 1376035358, full_name: "openlup/openlup", private: false },
          pull_request: { number: 42, base: { sha: base }, head: { sha: head } },
        },
        runGit: (args: string[]) => (args[0] === "rev-list" ? `${merge} ${base}\n` : `${tree}\n`),
      });
      expect(bad).toBe(false);

      // Refuses when pr_base_sha is not an ancestor of parent1_sha.
      const nonAncestorBase = writePrTestedTree({
        outputPath: join(dir, "non-ancestor-base.json"),
        eventName: "pull_request",
        event: {
          number: 42,
          repository: { id: 1376035358, full_name: "openlup/openlup", private: false },
          pull_request: { number: 42, base: { sha: "0".repeat(40) }, head: { sha: head } },
        },
        runGit: (args: string[]) => {
          if (args[0] === "merge-base") throw new Error("not ancestor");
          return args[0] === "rev-list" ? `${merge} ${base} ${head}\n` : `${tree}\n`;
        },
      });
      expect(nonAncestorBase).toBe(false);

      // Accepts when main advanced cleanly after PR base (pr_base_sha is ancestor of parent1_sha).
      const olderBase = "0".repeat(40);
      const advancedOut = join(dir, "advanced-base.json");
      const advancedOk = writePrTestedTree({
        outputPath: advancedOut,
        eventName: "pull_request",
        event: {
          number: 42,
          repository: { id: 1376035358, full_name: "openlup/openlup", private: false },
          pull_request: { number: 42, base: { sha: olderBase }, head: { sha: head } },
        },
        runGit: (args: string[]) => (args[0] === "rev-list" ? `${merge} ${base} ${head}\n` : `${tree}\n`),
      });
      expect(advancedOk).toBe(true);
      expect(JSON.parse(readFileSync(advancedOut, "utf8"))).toMatchObject({
        pr_base_sha: olderBase,
        parent1_sha: base,
        parent2_sha: head,
        tested_tree_sha: tree,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("enforces the 20s per-request timeout and bounded 120s overall deadline across retries", async () => {
    expect(GITHUB_API_TIMEOUT_MS).toBe(20_000);
    expect(GITHUB_API_OVERALL_DEADLINE_MS).toBe(120_000);

    // Push path: advancing clock past the overall deadline aborts retries and fails closed.
    const fPush = fixture();
    let pushTime = 1_000;
    let pushCalls = 0;
    const pushReasons: string[] = [];
    const seenSignals: AbortSignal[] = [];
    fPush.input.fetcher = async (_url, options) => {
      pushCalls += 1;
      if (options?.signal) seenSignals.push(options.signal);
      pushTime += 20_000;
      const err = new Error("aborted");
      err.name = "TimeoutError";
      throw err;
    };
    expect(await completedMergeGroup({
      ...fPush.input,
      now: () => pushTime,
      overallDeadlineMs: 21_000,
      delaysMs: [2000, 5000],
      sleep: async ms => { pushTime += ms; },
      onReason: reason => { pushReasons.push(reason); },
    })).toBe(false);
    expect(pushCalls).toBe(1);
    expect(seenSignals).toHaveLength(1);
    expect(seenSignals[0]!.aborted).toBe(false);
    expect(pushReasons).toEqual(["GitHub API overall deadline exceeded"]);

    // Merge-group path: exhausting the overall deadline mid-verification stops before further API calls.
    const fPr = mergeGroupFixture();
    let mgTime = 1_000;
    let mgCalls = 0;
    const mgReasons: string[] = [];
    const origFetcher = fPr.input.fetcher;
    fPr.input.fetcher = async (url, options) => {
      mgCalls += 1;
      mgTime += 15_000;
      return origFetcher(url, options);
    };
    expect(await completedPullRequestForMergeGroup({
      ...fPr.input,
      now: () => mgTime,
      overallDeadlineMs: 20_000,
      delaysMs: [0, 0],
      onReason: reason => { mgReasons.push(reason); },
    })).toBe(false);
    expect(mgCalls).toBe(2);
    expect(mgReasons).toEqual(["GitHub API overall deadline exceeded"]);
  });

  it("reuses only disjoint heavy lanes on merge_group when main advanced cleanly since the green PR run", async () => {
    const oldMain = "9".repeat(40);
    const oldTestedTree = "8".repeat(40);
    const makeMovedFixture = (baseNameStatus: string[], {
      treeNameStatus = baseNameStatus,
      reconstructedTree = oldTestedTree,
      includeManaged = true,
      managedConclusion = "success",
      includeBlob = true,
      blobConclusion = "skipped",
      ancestorOk = true,
    } = {}) => {
      const f = mergeGroupFixture();
      f.state.prTreePayload.pr_base_sha = oldMain;
      f.state.prTreePayload.parent1_sha = oldMain;
      f.state.prTreePayload.tested_tree_sha = oldTestedTree;
      if (includeManaged) {
        f.state.jobs.push({
          id: 60, run_id: f.state.run.id, run_attempt: 1, name: "managed-services",
          head_sha: f.state.pr.head.sha, status: "completed", conclusion: managedConclusion,
        });
      }
      if (includeBlob) {
        f.state.jobs.push({
          id: 61, run_id: f.state.run.id, run_attempt: 1, name: "blob-s3",
          head_sha: f.state.pr.head.sha, status: "completed", conclusion: blobConclusion,
        });
      }
      const origRunGit = f.input.runGit;
      f.input.runGit = (args: string[]) => {
        if (args[0] === "merge-base" && args[1] === "--is-ancestor") {
          if (!ancestorOk) throw new Error("not ancestor");
          return "";
        }
        if (args[0] === "merge-tree" && args[1] === "--write-tree") {
          return `${reconstructedTree}\n`;
        }
        if (args[0] === "diff" && args.includes("--name-status")) {
          const isTreeDiff = args.includes(oldTestedTree);
          const list = isTreeDiff ? treeNameStatus : baseNameStatus;
          return list.length ? `${list.join("\0")}\0` : "";
        }
        return origRunGit(args);
      };
      return f;
    };

    // Main advanced on docs only: reuse all 4 independent heavy lanes while keeping full reuse=false.
    const docOnly = makeMovedFixture(["M", "docs/platform/README.md"]);
    const docReasons: string[] = [];
    const docLanes = await resolveReuseLanes({ ...docOnly.input, onReason: r => docReasons.push(r) });
    expect(docLanes).toEqual({
      reuse: false,
      reuse_install_proof: true,
      reuse_install_browser: true,
      reuse_managed_services: true,
      reuse_pgtap: true,
      reuse_blob_s3: true,
    });
    expect(docReasons).toEqual(["base moved on main since pull_request proof; reusing only disjoint lanes"]);
    expect(reuseDecisionLog(docLanes.reuse, "merge_group", docReasons[0]!, docLanes))
      .toContain("Partial merge-group reuse (install-proof, managed-services, pgtap, blob-s3)");

    // Main advanced on packages/platform/src/: install-proof, install-browser and blob-s3 must rerun; managed-services & pgtap reuse.
    const pkgMove = makeMovedFixture(["M", "packages/platform/src/orders/index.ts"]);
    expect(await completedPullRequestLanesForMergeGroup(pkgMove.input)).toEqual({
      reuse: false,
      reuse_install_proof: false,
      reuse_install_browser: false,
      reuse_managed_services: true,
      reuse_pgtap: true,
      reuse_blob_s3: false,
    });

    // Main advanced on src/pages/Home.tsx: install-proof must rerun (reference build) while browser shards reuse cleanly.
    const srcMove = makeMovedFixture(["M", "src/pages/Home.tsx"]);
    const srcReasons: string[] = [];
    const srcLanes = await resolveReuseLanes({ ...srcMove.input, onReason: r => srcReasons.push(r) });
    expect(srcLanes).toEqual({
      reuse: false,
      reuse_install_proof: false,
      reuse_install_browser: true,
      reuse_managed_services: true,
      reuse_pgtap: true,
      reuse_blob_s3: true,
    });
    expect(reuseDecisionLog(srcLanes.reuse, "merge_group", srcReasons[0]!, srcLanes))
      .toContain("Partial merge-group reuse (install-browser, managed-services, pgtap, blob-s3)");

    // Main advanced on examples/neutral-store/host/server.ts: install-browser must rerun too.
    const starterMove = makeMovedFixture(["M", "examples/neutral-store/host/server.ts"]);
    expect(await completedPullRequestLanesForMergeGroup(starterMove.input)).toEqual({
      reuse: false,
      reuse_install_proof: false,
      reuse_install_browser: false,
      reuse_managed_services: true,
      reuse_pgtap: true,
      reuse_blob_s3: true,
    });

    // Main advanced on supabase/migrations/: pgtap and managed-services must rerun; install-proof, install-browser & blob-s3 reuse.
    const sqlMove = makeMovedFixture(["A", "supabase/migrations/20270101000000_add.sql"]);
    expect(await completedPullRequestLanesForMergeGroup(sqlMove.input)).toEqual({
      reuse: false,
      reuse_install_proof: true,
      reuse_install_browser: true,
      reuse_managed_services: false,
      reuse_pgtap: false,
      reuse_blob_s3: true,
    });

    const squash = squashFixture(sqlMove);
    expect(await resolveReuseLanes(squash.input)).toEqual({
      reuse: false, reuse_install_proof: true, reuse_install_browser: true, reuse_managed_services: false, reuse_pgtap: false, reuse_blob_s3: true,
    });
    expect(squash.evidence.fetches).toEqual([]);
    expect(squash.evidence.reads).toBe(2);

    // File deletion (D) or type change (T, e.g. symlink replacement) on main triggers run_package_gates -> install-proof reruns while install-browser reuses.
    const deleteMove = makeMovedFixture(["D", "docs/platform/obsolete.md"]);
    expect(await completedPullRequestLanesForMergeGroup(deleteMove.input)).toEqual({
      reuse: false,
      reuse_install_proof: false,
      reuse_install_browser: true,
      reuse_managed_services: true,
      reuse_pgtap: true,
      reuse_blob_s3: true,
    });
    const typeChangeMove = makeMovedFixture(["T", "docs/platform/README.md"]);
    expect(await completedPullRequestLanesForMergeGroup(typeChangeMove.input)).toEqual({
      reuse: false,
      reuse_install_proof: false,
      reuse_install_browser: true,
      reuse_managed_services: true,
      reuse_pgtap: true,
      reuse_blob_s3: true,
    });

    // Malformed / unmerged / copy status codes fail closed to NO_REUSE_LANES.
    for (const badStatus of ["U", "X", "C", "R100"]) {
      const bad = makeMovedFixture([badStatus, "docs/platform/README.md"]);
      expect(await completedPullRequestLanesForMergeGroup(bad.input), badStatus).toEqual(NO_REUSE_LANES);
    }

    // Reconstructed tree mismatch fails closed to NO_REUSE_LANES.
    const treeMismatch = makeMovedFixture(["M", "docs/platform/README.md"], { reconstructedTree: "7".repeat(40) });
    expect(await completedPullRequestLanesForMergeGroup(treeMismatch.input)).toEqual(NO_REUSE_LANES);

    // Zero lanes reusable (e.g. config/ci-images.json touched) reports distinct reason.
    const allInvalid = makeMovedFixture(["M", "config/ci-images.json"]);
    const allInvalidReasons: string[] = [];
    expect(await completedPullRequestLanesForMergeGroup({
      ...allInvalid.input,
      onReason: r => allInvalidReasons.push(r),
    })).toEqual(NO_REUSE_LANES);
    expect(allInvalidReasons).toEqual(["base moved on main since pull_request proof; all lanes require re-verification"]);

    // Non-required lane failed or absent in PR run -> that lane must NOT be reused.
    const failedManaged = makeMovedFixture(["M", "docs/platform/README.md"], { managedConclusion: "failure", includeBlob: false });
    expect(await completedPullRequestLanesForMergeGroup(failedManaged.input)).toEqual({
      reuse: false,
      reuse_install_proof: true,
      reuse_install_browser: true,
      reuse_managed_services: false,
      reuse_pgtap: true,
      reuse_blob_s3: false,
    });

    // Sensitive CI path changed on main or non-ancestor parent1 -> fail closed to NO_REUSE_LANES.
    const ciMove = makeMovedFixture(["M", ".github/workflows/published-tree-ci.yml"]);
    expect(await completedPullRequestLanesForMergeGroup(ciMove.input)).toEqual(NO_REUSE_LANES);
    const badAncestor = makeMovedFixture(["M", "docs/platform/README.md"], { ancestorOk: false });
    expect(await completedPullRequestLanesForMergeGroup(badAncestor.input)).toEqual(NO_REUSE_LANES);

    // Exact-tree match still returns ALL_REUSE_LANES.
    const exact = mergeGroupFixture();
    expect(await resolveReuseLanes(exact.input)).toEqual(ALL_REUSE_LANES);

    // Fails closed if pr_base_sha !== parent1_sha and paths overlap, pr_base_sha is non-ancestor, or drift touches CI files.
    const olderPrBase = "6".repeat(40);
    const makeDriftedBaseFixture = (driftStatus: string[], prTreeStatus: string[], { driftAncestorOk = true } = {}) => {
      const f = makeMovedFixture(["M", "docs/platform/README.md"]);
      f.state.prTreePayload.pr_base_sha = olderPrBase;
      const prevRunGit = f.input.runGit;
      f.input.runGit = (args: string[]) => {
        if (args[0] === "merge-base" && args[1] === "--is-ancestor" && args[2] === olderPrBase) {
          if (!driftAncestorOk) throw new Error("not ancestor");
          return "";
        }
        if (args[0] === "diff" && args.includes("--name-status") && args.includes(olderPrBase)) {
          return driftStatus.length ? `${driftStatus.join("\0")}\0` : "";
        }
        if (args[0] === "diff" && args.includes("--name-status") && args.includes(oldMain) && args.includes(oldTestedTree)) {
          return prTreeStatus.length ? `${prTreeStatus.join("\0")}\0` : "";
        }
        return prevRunGit(args);
      };
      return f;
    };
    expect(await completedPullRequestLanesForMergeGroup(
      makeDriftedBaseFixture(["M", "docs/platform/OTHER.md"], ["M", "src/domains/orders/feature.ts"], { driftAncestorOk: false }).input,
    )).toEqual(NO_REUSE_LANES);
    expect(await completedPullRequestLanesForMergeGroup(
      makeDriftedBaseFixture(["M", "src/domains/orders/feature.ts"], ["M", "src/domains/orders/feature.ts"]).input,
    )).toEqual(NO_REUSE_LANES);
    expect(await completedPullRequestLanesForMergeGroup(
      makeDriftedBaseFixture(["M", ".github/workflows/published-tree-ci.yml"], ["M", "src/domains/orders/feature.ts"]).input,
    )).toEqual(NO_REUSE_LANES);

    // Fails closed if a tree-bound check or optional lane ran on a higher run_attempt than scope-gate
    // (partial "Re-run failed jobs" could have checked out a moved refs/pull/N/merge tree).
    const retriedPgtap = makeMovedFixture(["M", "docs/platform/README.md"]);
    retriedPgtap.state.jobs.push({
      id: 70, run_id: retriedPgtap.state.run.id, run_attempt: 2, name: "pgtap",
      head_sha: retriedPgtap.state.pr.head.sha, status: "completed", conclusion: "success",
    });
    expect(await completedPullRequestLanesForMergeGroup(retriedPgtap.input)).toEqual(NO_REUSE_LANES);

    const retriedManaged = makeMovedFixture(["M", "docs/platform/README.md"]);
    retriedManaged.state.jobs.push({
      id: 71, run_id: retriedManaged.state.run.id, run_attempt: 2, name: "managed-services",
      head_sha: retriedManaged.state.pr.head.sha, status: "completed", conclusion: "success",
    });
    expect(await completedPullRequestLanesForMergeGroup(retriedManaged.input)).toEqual({
      reuse: false,
      reuse_install_proof: true,
      reuse_install_browser: true,
      reuse_managed_services: false,
      reuse_pgtap: true,
      reuse_blob_s3: true,
    });

    // Fails closed if scope-gate reran on attempt 2 ("Re-run all jobs" leaves run-scoped attempt-1 pr-tested-tree stale).
    const rerunAll = makeMovedFixture(["M", "docs/platform/README.md"]);
    const rerunReasons: string[] = [];
    for (const job of [...rerunAll.state.jobs]) {
      if (job.run_attempt === 1 && job.name !== "native-review") {
        rerunAll.state.jobs.push({ ...job, id: job.id + 100, run_attempt: 2, conclusion: "success" });
      }
    }
    expect(await completedPullRequestLanesForMergeGroup({
      ...rerunAll.input,
      onReason: (reason: string) => { rerunReasons.push(reason); },
    })).toEqual(NO_REUSE_LANES);
    expect(rerunReasons).toContain("pull_request check scope-gate must complete uniquely on attempt 1");

    // Fails closed if scope-gate exists only on attempt 2.
    const attempt2OnlyScope = makeMovedFixture(["M", "docs/platform/README.md"]);
    const attempt2Reasons: string[] = [];
    for (const job of attempt2OnlyScope.state.jobs) {
      if (job.name === "scope-gate") job.run_attempt = 2;
    }
    expect(await completedPullRequestLanesForMergeGroup({
      ...attempt2OnlyScope.input,
      onReason: (reason: string) => { attempt2Reasons.push(reason); },
    })).toEqual(NO_REUSE_LANES);
    expect(attempt2Reasons).toContain("pull_request check scope-gate must complete uniquely on attempt 1");
  });

  it("blocks partial reuse on real-git 3-way rename propagation and stacked-PR revert merge-base shifts", async () => {
    const setupRepo = () => {
      const dir = mkdtempSync(join(tmpdir(), "openlup-reuse-real-git-"));
      const git = (...args: string[]) => execFileSync("git", [
        "-C", dir, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
        "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args,
      ], { encoding: "utf8" }).trim();
      const put = (path: string, content: string) => {
        mkdirSync(dirname(join(dir, path)), { recursive: true });
        writeFileSync(join(dir, path), content);
      };
      const commit = (msg: string) => { git("add", "-A"); git("commit", "-q", "-m", msg); return git("rev-parse", "HEAD"); };
      git("init", "-q", "-b", "main");
      return { dir, git, put, commit };
    };

    const runAgainstRepo = async (repo: ReturnType<typeof setupRepo>, parent1Sha: string, prTestedTree: string, baseSha: string, prHeadSha: string, mgHeadSha: string) => {
      const f = mergeGroupFixture();
      const mgTree = repo.git("rev-parse", `${mgHeadSha}^{tree}`);
      f.state.pr.head.sha = prHeadSha;
      f.state.run.head_sha = prHeadSha;
      f.state.listing.workflow_runs[0]!.head_sha = prHeadSha;
      for (const job of f.state.jobs) job.head_sha = prHeadSha;
      f.state.jobs.push(
        { id: 60, run_id: f.state.run.id, run_attempt: 1, name: "managed-services", head_sha: prHeadSha, status: "completed", conclusion: "success" },
        { id: 61, run_id: f.state.run.id, run_attempt: 1, name: "blob-s3", head_sha: prHeadSha, status: "completed", conclusion: "success" },
      );
      f.state.prTreePayload.pr_head_sha = prHeadSha;
      f.state.prTreePayload.pr_base_sha = parent1Sha;
      f.state.prTreePayload.parent1_sha = parent1Sha;
      f.state.prTreePayload.parent2_sha = prHeadSha;
      f.state.prTreePayload.tested_tree_sha = prTestedTree;
      f.input.sha = mgHeadSha;
      f.input.checkout = mgHeadSha;
      f.input.event.merge_group.base_sha = baseSha;
      f.input.event.merge_group.head_sha = mgHeadSha;
      if (repo.git("show", "-s", "--format=%P", mgHeadSha) === baseSha) {
        f.input.ref = f.input.event.merge_group.head_ref = `refs/heads/gh-readonly-queue/main/pr-1359-${baseSha}`;
        squashFixture({ ...f, baseSha, groupHeadSha: mgHeadSha, prHeadSha, treeSha: mgTree });
      }
      f.input.runGit = (args: string[]) => {
        if (args.includes("fetch")) throw new Error("offline fixture");
        return execFileSync("git", ["-C", repo.dir, ...args], { encoding: "utf8" });
      };
      expect(mgTree).toMatch(/^[a-f0-9]{40}$/u);
      return completedPullRequestLanesForMergeGroup(f.input);
    };

    // Scenario 1: 3-way merge rename propagation (identical merge-base!).
    // PR renames docs/platform/template.ts -> packages/core/src/moved.ts; main edits docs/platform/template.ts.
    // merge-ort propagates main's edit into packages/core/src/moved.ts, changing install-proof + blob-s3 inputs.
    const r1 = setupRepo();
    try {
      r1.put("docs/platform/template.ts", "export const line1 = 1;\nexport const line2 = 2;\nexport const line3 = 3;\nexport const line4 = 4;\n");
      const m0 = r1.commit("m0");
      r1.git("checkout", "-q", "-b", "pr", m0);
      r1.put("packages/core/src/moved.ts", "export const line1 = 1;\nexport const line2 = 2;\nexport const line3 = 3;\nexport const line4 = 4;\n");
      rmSync(join(r1.dir, "docs/platform/template.ts"));
      const prHead = r1.commit("pr rename");
      const prTestedTree = r1.git("merge-tree", "--write-tree", "--no-messages", m0, prHead);
      r1.git("checkout", "-q", "main");
      r1.put("docs/platform/template.ts", "export const line1 = 1;\nexport const line2 = 2;\nexport const line3 = 3;\nexport const line4 = 999;\n");
      const m1 = r1.commit("m1 edit doc template");
      r1.git("checkout", "-q", "--detach", m1);
      r1.git("merge", "--no-ff", "-q", "-m", "merge_group", prHead);
      const mgHead = r1.git("rev-parse", "HEAD");
      const lanes = await runAgainstRepo(r1, m0, prTestedTree, m1, prHead, mgHead);
      expect(lanes).toEqual({
        reuse: false,
        reuse_install_proof: false,
        reuse_install_browser: false,
        reuse_managed_services: true,
        reuse_pgtap: true,
        reuse_blob_s3: false,
      });
      const squash = r1.git("commit-tree", "HEAD^{tree}", "-p", m1, "-m", "Update checkout (#1359)");
      r1.git("checkout", "-q", "--detach", squash);
      expect(await runAgainstRepo(r1, m0, prTestedTree, m1, prHead, squash)).toEqual(lanes);
    } finally {
      rmSync(r1.dir, { recursive: true, force: true });
    }

    // Scenario 2: Stacked PR + revert on main (merge-base shifts past m0 to c1).
    // PR builds on c1 (which added supabase/migrations/001.sql); main merges c1, reverts it, then edits docs.
    const r2 = setupRepo();
    try {
      r2.put("docs/platform/README.md", "# Init\n");
      const m0 = r2.commit("m0");
      r2.git("checkout", "-q", "-b", "c1", m0);
      r2.put("supabase/migrations/20270101000000_c1.sql", "SELECT 1;\n");
      const c1 = r2.commit("c1 sql");
      r2.git("checkout", "-q", "-b", "pr", c1);
      r2.put("src/domains/orders/feature.ts", "export const x = 1;\n");
      const prHead = r2.commit("pr stacked");
      const prTestedTree = r2.git("merge-tree", "--write-tree", "--no-messages", m0, prHead);
      r2.git("checkout", "-q", "main");
      r2.git("merge", "--no-ff", "-q", "-m", "merge c1", c1);
      r2.git("revert", "--no-edit", "-m", "1", "HEAD");
      r2.put("docs/platform/README.md", "# Updated\n");
      const m3 = r2.commit("m3 doc only");
      r2.git("checkout", "-q", "--detach", m3);
      r2.git("merge", "--no-ff", "-q", "-m", "merge_group", prHead);
      const mgHead = r2.git("rev-parse", "HEAD");
      const lanes = await runAgainstRepo(r2, m0, prTestedTree, m3, prHead, mgHead);
      // Tree diff sees D supabase/migrations/20270101000000_c1.sql -> invalidates pgtap, managed-services, AND install-proof (deletion)!
      expect(lanes).toEqual({
        reuse: false,
        reuse_install_proof: false,
        reuse_install_browser: true,
        reuse_managed_services: false,
        reuse_pgtap: false,
        reuse_blob_s3: true,
      });
    } finally {
      rmSync(r2.dir, { recursive: true, force: true });
    }

    // Scenario 3: Main advanced on a disjoint file between PR base (m0) and PR checkout (m1).
    const r3 = setupRepo();
    try {
      r3.put("docs/platform/README.md", "# Init\nline2\nline3\nline4\nline5\n");
      r3.put("docs/platform/OTHER.md", "# Other\n");
      const m0 = r3.commit("m0");
      r3.git("checkout", "-q", "-b", "pr", m0);
      r3.put("docs/platform/README.md", "# PR edit\nline2\nline3\nline4\nline5\n");
      const prHead = r3.commit("pr edit readme");
      r3.git("checkout", "-q", "main");
      r3.put("docs/platform/OTHER.md", "# Main disjoint edit\n");
      const m1 = r3.commit("m1 disjoint doc");
      const prTestedTree = r3.git("merge-tree", "--write-tree", "--no-messages", m1, prHead);

      const runWithPrBase = async (prBaseSha: string, parent1Sha: string, baseSha: string, mgHeadSha: string) => {
        const f = mergeGroupFixture();
        f.state.pr.base.sha = prBaseSha;
        f.state.pr.head.sha = prHead;
        f.state.run.head_sha = prHead;
        f.state.listing.workflow_runs[0]!.head_sha = prHead;
        for (const job of f.state.jobs) job.head_sha = prHead;
        f.state.jobs.push(
          { id: 60, run_id: f.state.run.id, run_attempt: 1, name: "managed-services", head_sha: prHead, status: "completed", conclusion: "success" },
          { id: 61, run_id: f.state.run.id, run_attempt: 1, name: "blob-s3", head_sha: prHead, status: "completed", conclusion: "success" },
        );
        f.state.prTreePayload.pr_base_sha = prBaseSha;
        f.state.prTreePayload.pr_head_sha = prHead;
        f.state.prTreePayload.parent1_sha = parent1Sha;
        f.state.prTreePayload.parent2_sha = prHead;
        f.state.prTreePayload.tested_tree_sha = prTestedTree;
        f.input.sha = mgHeadSha;
        f.input.checkout = mgHeadSha;
        f.input.event.merge_group.base_sha = baseSha;
        f.input.event.merge_group.head_sha = mgHeadSha;
        f.input.runGit = (args: string[]) => execFileSync("git", ["-C", r3.dir, ...args], { encoding: "utf8" });
        return completedPullRequestLanesForMergeGroup(f.input);
      };

      // 3a: merge_group base matches parent1 (m1) -> full ALL_REUSE_LANES recovered.
      r3.git("checkout", "-q", "--detach", m1);
      r3.git("merge", "--no-ff", "-q", "-m", "merge_group exact", prHead);
      const mgExact = r3.git("rev-parse", "HEAD");
      expect(await runWithPrBase(m0, m1, m1, mgExact)).toEqual(ALL_REUSE_LANES);

      // 3b: main moved further to m2 on another doc -> partial disjoint-lane reuse recovered,
      // even in a clean merge_group clone that does NOT already contain unreferenced prTestedTree.
      r3.git("checkout", "-q", "main");
      r3.put("docs/platform/THIRD.md", "# Third\n");
      const m2 = r3.commit("m2 third doc");
      r3.git("checkout", "-q", "--detach", m2);
      r3.git("merge", "--no-ff", "-q", "-m", "merge_group moved", prHead);
      const mgMoved = r3.git("rev-parse", "HEAD");
      r3.git("branch", "mg-moved", mgMoved);
      const mgDir = mkdtempSync(join(tmpdir(), "openlup-reuse-mg-clone-"));
      try {
        execFileSync("git", ["clone", "--no-local", "-q", r3.dir, mgDir], { encoding: "utf8" });
        execFileSync("git", ["-C", mgDir, "checkout", "-q", "mg-moved"], { encoding: "utf8" });
        // Confirm the unreferenced PR tested_tree_sha is absent before reuse verification runs.
        expect(() => execFileSync("git", ["-C", mgDir, "cat-file", "-e", prTestedTree], { stdio: "ignore" })).toThrow();
        const fMoved = mergeGroupFixture();
        fMoved.state.pr.base.sha = m0;
        fMoved.state.pr.head.sha = prHead;
        fMoved.state.run.head_sha = prHead;
        fMoved.state.listing.workflow_runs[0]!.head_sha = prHead;
        for (const job of fMoved.state.jobs) job.head_sha = prHead;
        fMoved.state.jobs.push(
          { id: 60, run_id: fMoved.state.run.id, run_attempt: 1, name: "managed-services", head_sha: prHead, status: "completed", conclusion: "success" },
          { id: 61, run_id: fMoved.state.run.id, run_attempt: 1, name: "blob-s3", head_sha: prHead, status: "completed", conclusion: "success" },
        );
        fMoved.state.prTreePayload.pr_base_sha = m0;
        fMoved.state.prTreePayload.pr_head_sha = prHead;
        fMoved.state.prTreePayload.parent1_sha = m1;
        fMoved.state.prTreePayload.parent2_sha = prHead;
        fMoved.state.prTreePayload.tested_tree_sha = prTestedTree;
        fMoved.input.sha = mgMoved;
        fMoved.input.checkout = mgMoved;
        fMoved.input.event.merge_group.base_sha = m2;
        fMoved.input.event.merge_group.head_sha = mgMoved;
        fMoved.input.runGit = (args: string[]) => execFileSync("git", ["-C", mgDir, ...args], { encoding: "utf8" });
        expect(await completedPullRequestLanesForMergeGroup(fMoved.input)).toEqual({
          reuse: false,
          reuse_install_proof: true,
          reuse_install_browser: true,
          reuse_managed_services: true,
          reuse_pgtap: true,
          reuse_blob_s3: true,
        });
      } finally {
        rmSync(mgDir, { recursive: true, force: true });
      }

      // 3c: overlapping change between m0 and mOverlap on the same file refuses reuse.
      r3.git("checkout", "-q", "-b", "overlap", m0);
      r3.put("docs/platform/README.md", "# Init\nline2\nline3\nline4\n# Overlap edit\n");
      const mOverlap = r3.commit("overlap main edit");
      const prOverlapTree = r3.git("merge-tree", "--write-tree", "--no-messages", mOverlap, prHead);
      expect(prOverlapTree).toMatch(/^[a-f0-9]{40}$/u);
      r3.git("checkout", "-q", "--detach", mOverlap);
      r3.git("merge", "--no-ff", "-q", "-m", "merge_group overlap", prHead);
      const mgOverlap = r3.git("rev-parse", "HEAD");
      const fOverlap = mergeGroupFixture();
      fOverlap.state.pr.base.sha = m0;
      fOverlap.state.pr.head.sha = prHead;
      fOverlap.state.run.head_sha = prHead;
      fOverlap.state.listing.workflow_runs[0]!.head_sha = prHead;
      for (const job of fOverlap.state.jobs) job.head_sha = prHead;
      fOverlap.state.prTreePayload.pr_base_sha = m0;
      fOverlap.state.prTreePayload.pr_head_sha = prHead;
      fOverlap.state.prTreePayload.parent1_sha = mOverlap;
      fOverlap.state.prTreePayload.parent2_sha = prHead;
      fOverlap.state.prTreePayload.tested_tree_sha = prOverlapTree;
      fOverlap.input.sha = mgOverlap;
      fOverlap.input.checkout = mgOverlap;
      fOverlap.input.event.merge_group.base_sha = mOverlap;
      fOverlap.input.event.merge_group.head_sha = mgOverlap;
      fOverlap.input.runGit = (args: string[]) => execFileSync("git", ["-C", r3.dir, ...args], { encoding: "utf8" });
      expect(await completedPullRequestLanesForMergeGroup(fOverlap.input)).toEqual(NO_REUSE_LANES);
    } finally {
      rmSync(r3.dir, { recursive: true, force: true });
    }
  });

  it("safely reuses completed lanes when pull_request run is still in_progress (e.g. advisory lookup-matrix running)", async () => {
    const makeInProgress = ({ managedConclusion = "success", blobConclusion = "skipped", managedStatus = "completed", blobStatus = "completed", lookupStatus = "in_progress" } = {}) => {
      const f = mergeGroupFixture();
      f.state.run.status = "in_progress";
      f.state.run.conclusion = "";
      f.state.listing.workflow_runs[0]!.status = "in_progress";
      f.state.listing.workflow_runs[0]!.conclusion = "";
      f.state.jobs.push(
        { id: 60, run_id: f.state.run.id, run_attempt: 1, name: "managed-services", head_sha: f.state.pr.head.sha, status: managedStatus, conclusion: managedConclusion },
        { id: 61, run_id: f.state.run.id, run_attempt: 1, name: "blob-s3", head_sha: f.state.pr.head.sha, status: blobStatus, conclusion: blobConclusion },
        { id: 62, run_id: f.state.run.id, run_attempt: 1, name: "lookup-matrix", head_sha: f.state.pr.head.sha, status: lookupStatus, conclusion: "" },
      );
      return f;
    };

    // Full reuse when all PR_CHECKS plus managed-services and blob-s3 already succeeded/skipped on attempt 1.
    const full = makeInProgress();
    expect(await resolveReuseLanes(full.input)).toEqual(ALL_REUSE_LANES);

    // Partial reuse downgrade when managed-services or blob-s3 has not finished yet.
    const pendingManaged = makeInProgress({ managedStatus: "in_progress", managedConclusion: "" });
    const pendingReasons: string[] = [];
    expect(await resolveReuseLanes({ ...pendingManaged.input, onReason: r => pendingReasons.push(r) })).toEqual({
      reuse: false,
      reuse_install_proof: true,
      reuse_install_browser: true,
      reuse_managed_services: false,
      reuse_pgtap: true,
      reuse_blob_s3: true,
    });
    expect(pendingReasons).toEqual(["pull_request run still in progress; reusing only completed lanes"]);

    // Fails closed if any PR_CHECKS job is still in_progress.
    const pendingTest = makeInProgress();
    pendingTest.state.jobs.find(j => j.name === "test")!.status = "in_progress";
    pendingTest.state.jobs.find(j => j.name === "test")!.conclusion = "";
    expect(await resolveReuseLanes(pendingTest.input)).toEqual(NO_REUSE_LANES);

    // Fails closed if the in_progress PR run transitions to failure during TOCTOU revalidation.
    const failingLater = makeInProgress();
    const origFetcher = failingLater.input.fetcher;
    let revalidated = false;
    failingLater.input.fetcher = async (url, options) => {
      const response = await origFetcher(url, options);
      if (url.includes("/artifacts/")) revalidated = true;
      if (revalidated && url.includes(`/actions/runs/${failingLater.state.run.id}`) && !url.includes("/jobs") && !url.includes("/artifacts")) {
        return new Response(JSON.stringify({ ...failingLater.state.run, status: "completed", conclusion: "failure" }));
      }
      return response;
    };
    expect(await resolveReuseLanes(failingLater.input)).toEqual(NO_REUSE_LANES);

    // Moved base + in_progress PR run: completed disjoint lanes reuse while still-running optional lanes do not.
    const oldMain = "9".repeat(40);
    const oldTestedTree = "8".repeat(40);
    const movedInProgress = makeInProgress({ managedStatus: "in_progress", managedConclusion: "", blobConclusion: "skipped" });
    movedInProgress.state.prTreePayload.pr_base_sha = oldMain;
    movedInProgress.state.prTreePayload.parent1_sha = oldMain;
    movedInProgress.state.prTreePayload.tested_tree_sha = oldTestedTree;
    const origMovedGit = movedInProgress.input.runGit;
    movedInProgress.input.runGit = (args: string[]) => {
      if (args[0] === "merge-base" && args[1] === "--is-ancestor") return "";
      if (args[0] === "merge-tree" && args[1] === "--write-tree") return `${oldTestedTree}\n`;
      if (args[0] === "diff" && args.includes("--name-status")) return "M\0docs/platform/README.md\0";
      return origMovedGit(args);
    };
    expect(await completedPullRequestLanesForMergeGroup(movedInProgress.input)).toEqual({
      reuse: false,
      reuse_install_proof: true,
      reuse_install_browser: true,
      reuse_managed_services: false,
      reuse_pgtap: true,
      reuse_blob_s3: true,
    });
  });
});
