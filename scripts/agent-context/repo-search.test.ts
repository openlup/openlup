import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createRepositorySearch } from "./repo-search.mjs";

const temporary: string[] = [];
function newRepo() {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "openlup-context-search-"));
  temporary.push(root);
  git(root, "init", "-q");
  return root;
}

function git(root: string, ...args: string[]) {
  return execFileSync("git", ["-C", root, "-c", "user.name=Context Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", ...args],
    { encoding: "utf8" }).trim();
}

function put(root: string, path: string, content: string | Buffer) {
  writeFileSync(join(root, path), content);
}

afterEach(() => {
  for (const root of temporary.splice(0)) rmSync(root, { force: true, recursive: true });
});

describe("checkout repository search", () => {
  it("finds unfamiliar paths, scores exact declarations and reports scoped misses", async () => {
    const root = newRepo();
    mkdirSync(join(root, "new-domain"));
    put(root, "new-domain/implementation", "export function confirmParcelArrival() {}\n");
    put(root, "new-domain/example", "confirmParcelArrival() is called here\n");
    put(root, "new-domain/diagram", Buffer.from([255, 0, 147]));
    put(root, "new-domain/alignment.sql", "create function public.confirm_parcel_arrival() returns boolean language sql as 'select true';\ncreate function auth.uid() returns integer language sql as 'select 1';\n");
    git(root, "add", ".");
    const reconcile = vi.fn(() => ({ hits: [], coverage: {} }));
    const repo = createRepositorySearch(root, { createSemantic: async () => ({ reconcile }) });

    const symbol = await repo.search("confirmParcelArrival", { hybrid: true });
    expect(symbol.mode).toBe("exact");
    expect(symbol.hits[0]).toMatchObject({ path: "new-domain/implementation", start: 1, end: 1 });
    expect(symbol.hits[0].reason).toContain("declaration syntax");
    expect(symbol.hits[1].reason).toContain("unverified");
    expect((await repo.search("confirmParcelArrivals")).hits).toEqual([]);
    const sql = await repo.search("public.confirm_parcel_arrival", { hybrid: true });
    expect(sql.mode).toBe("exact");
    expect(sql.hits[0]).toMatchObject({ path: "new-domain/alignment.sql", start: 1, end: 2 });
    expect((await repo.search("auth.uid")).hits[0]).toMatchObject({ path: "new-domain/alignment.sql" });
    expect((await repo.search("auth.missing")).hits).toEqual([]);
    expect(reconcile).not.toHaveBeenCalled();

    const diagram = await repo.search("new-domain/diagram");
    expect(diagram.hits).toEqual([{ path: "new-domain/diagram", role: "source", reason: "exact path; binary", score: 1 }]);
    const status = await repo.status({ directory: "new-domain", reason: "binary" });
    expect(status.entries).toEqual([{ path: "new-domain/diagram", tracked: true, role: "source", disposition: "binary", spans: 0 }]);
    expect(status.coverage).toMatchObject({ trackedPaths: 4, lexical: { eligibleFiles: 3, eligibleSpans: 3 } });
  });

  it("resolves exact HTTP paths and managed action names through catalogue rows", async () => {
    const root = newRepo();
    mkdirSync(join(root, "docs/platform"), { recursive: true });
    const path = "docs/platform/HTTP_ENDPOINTS.md";
    mkdirSync(join(root, "api/cron"), { recursive: true });
    put(root, "api/cron/example-tracking.ts", "export default invalidate;\n");
    put(root, "api/cron/example-tracking.test.ts", "// test only\n");
    mkdirSync(join(root, "api/_jobs"));
    put(root, "api/_jobs/example.ts", "// helper only\n");
    put(root, path, [
      "# HTTP endpoints",
      "`/api/mentioned-only` appears in prose.",
      "| `GET /` | Default reference page |",
      "| `HEAD /` | Page headers |",
      "| `GET /healthz` | Liveness |",
      "| `/api/cron/subscription-sweep` | GET, POST | Close stale provisional subscriptions |",
      "| `/api/unsubscribe` | GET | Apply an unsubscribe link |",
      "| `/api/actions/operator.hold` | Hold an order |",
      "| `GET /api/bff/admin/platform/pipeline` | Optional read |",
    ].join("\n"));
    git(root, "add", ".");
    const repo = createRepositorySearch(root);

    for (const task of [
      "/", "GET /", "HEAD /", "/healthz", "GET /healthz",
      "/api/cron/subscription-sweep", "GET /api/cron/subscription-sweep", "POST /api/cron/subscription-sweep",
      "/api/unsubscribe", "GET /api/unsubscribe",
      "operator.hold", "/api/actions/operator.hold", "POST /api/actions/operator.hold", "/api/bff/admin/platform/pipeline",
    ]) {
      expect(await repo.search(task), task).toMatchObject({
        mode: "exact", hits: [{ path, reason: expect.stringContaining("exact HTTP endpoint") }],
      });
    }
    for (const task of ["/api/actions/operator.hol", "/api/mentioned-only", "/api/_jobs/example", "/api/cron/example-tracking.test"]) {
      expect((await repo.search(task)).hits, task).toEqual([]);
    }
    expect(await repo.search("/api/cron/example-tracking")).toMatchObject({
      mode: "exact", hits: [{ path: "api/cron/example-tracking.ts", reason: "exact path" }],
    });
    for (const task of ["POST /", "POST /api/unsubscribe", "HEAD /api/cron/subscription-sweep", "GET /api/actions/operator.hold"]) {
      expect((await repo.search(task)).mode, task).toBe("lexical");
    }

    renameSync(join(root, "api/cron/example-tracking.ts"), join(root, "api/cron/other-tracking.ts"));
    git(root, "add", "-A");
    expect(await repo.search("/api/cron/other-tracking")).toMatchObject({
      mode: "exact", hits: [{ path: "api/cron/other-tracking.ts", reason: "exact path" }],
    });
    expect((await repo.search("/api/cron/example-tracking")).hits).toEqual([]);
  });

  it("uses exact lookup for bare declarations and leaves prose off the model path by default", async () => {
    const root = newRepo();
    put(root, "implementation.ts", "export function renew() {}\nexport class Buffer {}\nfunction makeShipment() {\n  const courier = 1;\n}\n");
    put(root, "renew.md", "# renew\nrenew renew renew; courier service\n");
    put(root, "Buffer.md", "# Buffer\nBuffer Buffer Buffer; courier service\n");
    git(root, "add", ".");
    const createSemantic = vi.fn(async () => ({ reconcile: () => ({ hits: [], coverage: {} }) }));
    const repo = createRepositorySearch(root, { createSemantic });

    for (const task of ["renew", "Buffer"]) {
      for (const hybrid of [false, true]) {
        const result = await repo.search(task, { hybrid, limit: 1 });
        expect(result).toMatchObject({
          mode: "exact", hits: [{ path: "implementation.ts", reason: expect.stringContaining("declaration syntax") }],
        });
      }
    }
    const topic = await repo.search("courier");
    expect(topic.mode).toBe("lexical");
    expect(topic.hits.map(hit => hit.path)).toEqual(expect.arrayContaining(["renew.md", "Buffer.md"]));
    expect((await repo.search("courier service")).mode).toBe("lexical");
    expect(createSemantic).not.toHaveBeenCalled();
    await repo.search("courier service", { hybrid: true });
    expect(createSemantic).toHaveBeenCalledOnce();
  });

  it("preserves exact intent for symbol shapes without requiring a declaration", async () => {
    const repo = createRepositorySearch(newRepo());
    for (const task of ["snake_case", "żółć_42", "hash$value", "$$id", "id$$", "API2", "żółćaB", "`label`", "scope.name"]) {
      expect(await repo.search(task), task).toMatchObject({ mode: "exact", hits: [] });
    }
    for (const task of ["plain", "$label", "label$", "status__code", "_label", "ABcd", "do raportu", "v2.1.0"]) {
      expect(await repo.search(task), task).toMatchObject({ mode: "lexical", hits: [] });
    }
  });

  it("refreshes linked worktree state after commits, renames, deletes and branch changes", async () => {
    const root = newRepo();
    const linked = join(root, "linked");
    put(root, "documentation.md", "# Parcel destination\nThe courier holds a delayed delivery.\n");
    git(root, "add", ".");
    git(root, "commit", "-m", "Original");
    const initialBranch = git(root, "branch", "--show-current");
    git(root, "worktree", "add", "-b", "fixture-evolution", linked);
    const repo = createRepositorySearch(root);

    expect((await repo.search("delayed delivery")).hits[0].path).toBe("documentation.md");
    mkdirSync(join(linked, "unknown-module"));
    put(linked, "unknown-module/carrier", "export function settleCourierHold() { return 'awaiting courier release'; }\n");
    put(linked, "unknown-module/witness.test.ts", "it('awaiting courier release needs signoff', () => {});\n");
    put(linked, "unknown-module/state.sql", "create function retain_courier_hold() returns boolean language sql as 'select true';\n");
    put(linked, "unknown-module/routing.md", "# Courier release\nThe release witness requires signoff.\n");
    git(linked, "add", "unknown-module");
    git(linked, "commit", "-m", "Add module");
    expect((await repo.search("settleCourierHold")).hits).toEqual([]);

    git(root, "merge", "--ff-only", "fixture-evolution");
    expect((await repo.search("settleCourierHold")).hits[0].path).toBe("unknown-module/carrier");
    expect((await repo.search("awaiting courier release signoff")).hits.map(hit => hit.path))
      .toEqual(expect.arrayContaining(["unknown-module/carrier", "unknown-module/witness.test.ts"]));

    git(root, "switch", "-c", "fixture-rename");
    renameSync(join(root, "unknown-module/carrier"), join(root, "unknown-module/new-name"));
    put(root, "unknown-module/new-name", "export function confirmCourierRelease() {}\n");
    rmSync(join(root, "unknown-module/witness.test.ts"));
    git(root, "add", "unknown-module");
    git(root, "commit", "-m", "Revise module");
    expect((await repo.search("settleCourierHold")).hits).toEqual([]);
    expect((await repo.search("confirmCourierRelease")).hits[0].path).toBe("unknown-module/new-name");
    const fresh = createRepositorySearch(root);
    expect(await repo.search("courier release")).toEqual(await fresh.search("courier release"));
    expect(await repo.status()).toEqual(await fresh.status());

    git(root, "switch", initialBranch);
    expect((await repo.search("confirmCourierRelease")).hits).toEqual([]);
    expect((await createRepositorySearch(linked).search("settleCourierHold")).hits[0].path).toBe("unknown-module/carrier");
  });

  it("retries when a changed file becomes a result after the captured generation", async () => {
    const root = newRepo();
    put(root, "future", "unrelated original body\n");
    git(root, "add", ".");
    const reconcile = vi.fn()
      .mockImplementationOnce(() => {
        put(root, "future", "delivery hold pending shipment receipt\n");
        return { hits: [], coverage: {} };
      })
      .mockReturnValue({ hits: [], coverage: {} });
    const repo = createRepositorySearch(root, { createSemantic: async () => ({ reconcile }) });
    const result = await repo.search("delivery hold pending shipment receipt", { hybrid: true });
    expect(reconcile).toHaveBeenCalledTimes(2);
    expect(result.hits[0]).toMatchObject({ path: "future", start: 1, end: 1 });
  });

  it("keeps the canonical lexical lead and uses only current semantic spans", async () => {
    const root = newRepo();
    put(root, "current-manual.md", "# Delayed parcel delivery\nParcel delivery delays keep a courier hold.\n");
    put(root, "carrier.test.ts", "it('holds shipment pending receipt', () => {});\n");
    git(root, "add", ".");
    const repo = createRepositorySearch(root, {
      createSemantic: async () => ({
        reconcile(snapshot) {
          const test = snapshot.entries.find(entry => entry.path === "carrier.test.ts");
          return { hits: [{ id: "obsolete-chunk", score: 1 }, { id: test?.spans[0]?.id, score: 0.9 }], coverage: {} };
        },
      }),
    });

    const result = await repo.search("delayed parcel delivery", { hybrid: true });
    expect(result.mode).toBe("hybrid");
    expect(result.hits.map(hit => hit.path)).toEqual(["current-manual.md", "carrier.test.ts"]);
    rmSync(join(root, "carrier.test.ts"));
    expect((await repo.search("delayed parcel delivery", { hybrid: true })).hits.map(hit => hit.path))
      .toEqual(["current-manual.md"]);
  });
});
