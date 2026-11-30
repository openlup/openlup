import { describe, expect, it } from "vitest";
import { completedMergeGroup } from "./public-ci-reuse.mjs";

const sha = "a".repeat(40);
function fixture() {
  const repository = { id: 1376035358, full_name: "openlup/openlup", private: false };
  const run = { id: 100, workflow_id: 30, run_attempt: 2, event: "merge_group", head_sha: sha,
    path: ".github/workflows/published-tree-ci.yml", repository, head_repository: repository,
    head_branch: "gh-readonly-queue/main/pr-1", status: "completed", conclusion: "success" };
  const jobs = ["dco", "typecheck", "install-proof", "test", "self-check", "gitleaks", "pgtap", "install-packages",
    "install-browser (0)", "install-browser (7)", "install-browser (1)", "install-browser (2)", "install-browser (3,5)", "install-browser (4)", "install-browser (6)",
    "test-full-shard (1/8)", "test-full-shard (2/8)", "test-full-shard (3/8)", "test-full-shard (4/8)",
    "test-full-shard (5/8)", "test-full-shard (6/8)", "test-full-shard (7/8)", "test-full-shard (8/8)"].map((name, id) => ({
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
