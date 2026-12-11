import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EXAMPLE_LISTENER_LINE } from "../documentation-endpoint-catalogue.ts";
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

  it("returns each matching catalogue row once and limits distinct rows", async () => {
    const root = newRepo();
    mkdirSync(join(root, "docs/platform"), { recursive: true });
    const path = "docs/platform/HTTP_ENDPOINTS.md";
    const rows = [
      "# HTTP endpoint catalogue",
      "| `GET /` | Non-generated illustration |",
      "<!-- http-endpoints:start -->",
      "## Public reference and optional profiles",
      "| HTTP route | Purpose and conditions | Profile and witness |",
      ...Array.from({ length: 28 }, (_, index) => `| \`GET /item-${index}\` | unrelated row |`),
      "| `GET /` | Public OCI |",
      "| `HEAD /` | Public OCI |",
      "| `POST /account` | Subscription<br>Identity |",
      "## Other starter routes",
      "| `GET /` | Fixture |",
      "| `GET /<page>` | Adopter's configured browser paths |",
      "| `HEAD /<page>` | Adopter's configured browser paths |",
      "| `GET /_owned-client/<asset>` | Adopter build assets |",
      "<!-- http-endpoints:end -->",
    ];
    put(root, path, rows.join("\n"));
    git(root, "add", ".");
    const repo = createRepositorySearch(root);
    const expectRows = async (task: string, evidence: string[], limit = 8) => {
      const result = await repo.search(task, { limit, hybrid: true });
      expect(result.mode).toBe("exact");
      expect(result.hits).toHaveLength(evidence.length);
      for (const [index, hit] of result.hits.entries()) {
        expect(hit).toMatchObject({ path, start: rows.indexOf(evidence[index]!) + 1, end: rows.indexOf(evidence[index]!) + 1 });
        expect(hit.reason).toContain("verify host activation");
      }
    };
    const publicGet = "| `GET /` | Public OCI |";
    const publicHead = "| `HEAD /` | Public OCI |";
    const fixture = "| `GET /` | Fixture |";
    await expectRows("/", [publicGet, publicHead, fixture]);
    await expectRows("GET /", [publicGet, fixture]);
    await expectRows("HEAD /", [publicHead]);
    await expectRows("GET /", [publicGet], 1);
    await expectRows("POST /account", ["| `POST /account` | Subscription<br>Identity |"]);
    await expectRows("GET /<page>", ["| `GET /<page>` | Adopter's configured browser paths |"]);
    await expectRows("HEAD /<page>", ["| `HEAD /<page>` | Adopter's configured browser paths |"]);
    await expectRows("GET /_owned-client/<asset>", ["| `GET /_owned-client/<asset>` | Adopter build assets |"]);
    await expectRows("POST /<page>", []);
    await expectRows("POST /", []);
    await expectRows("BREW /", []);
  });

  it("finds the generated example listeners at their owner and witness line", async () => {
    const root = newRepo();
    mkdirSync(join(root, "docs/platform"), { recursive: true });
    const path = "docs/platform/HTTP_ENDPOINTS.md";
    put(root, path, [
      "<!-- http-endpoints:start -->",
      EXAMPLE_LISTENER_LINE,
      "An illustration outside the listener inventory mentions `GET /other-example`.",
      "<!-- http-endpoints:end -->",
    ].join("\n"));
    git(root, "add", ".");
    const repo = createRepositorySearch(root);
    for (const [method, address] of [
      ["POST", "/drafts"],
      ["GET", "/{id}/start"],
      ["GET", "/{id}/return"],
      ["GET", "/{id}/done"],
    ]) {
      for (const task of [address, `${method} ${address}`]) {
        const result = await repo.search(task, { hybrid: true });
        expect(result.mode, task).toBe("exact");
        expect(result.hits, task).toHaveLength(1);
        expect(result.hits[0], task).toMatchObject({ path, start: 2, end: 2 });
      }
      const wrongMethod = method === "GET" ? "POST" : "GET";
      expect(await repo.search(`${wrongMethod} ${address}`, { hybrid: true })).toMatchObject({ mode: "exact", hits: [] });
    }
    expect(await repo.search("GET /other-example")).toMatchObject({ mode: "exact", hits: [] });
  });

  it("derives managed dispatch and standalone methods from the catalogue tables", async () => {
    const root = newRepo();
    mkdirSync(join(root, "docs/platform"), { recursive: true });
    const path = "docs/platform/HTTP_ENDPOINTS.md";
    put(root, path, [
      "<!-- http-endpoints:start -->",
      "## Starter actions",
      "| PATCH path | Purpose | Admission class | Availability | Handler or dispatch |",
      "| --- | --- | --- | --- | --- |",
      "| `/alternate/dispatch/operator.hold` | Hold an order | operator | Fixture | source |",
      "",
      "## Standalone source entrypoints",
      "| Source path | Methods | Purpose | Handler and adjacent witness |",
      "| `/api/cron/example` | GET, POST | Run an example | source |",
      "| `/api/robots` | Host-defined | Application-owned | source |",
      "<!-- http-endpoints:end -->",
    ].join("\n"));
    git(root, "add", ".");
    const repo = createRepositorySearch(root);
    for (const task of ["operator.hold", "`operator.hold`", "/alternate/dispatch/operator.hold", "PATCH /alternate/dispatch/operator.hold", "GET /api/cron/example", "POST /api/cron/example", "/api/robots"]) {
      expect(await repo.search(task), task).toMatchObject({ mode: "exact", hits: [{ path }] });
    }
    for (const task of ["POST /alternate/dispatch/operator.hold", "HEAD /api/cron/example", "GET /api/robots", "operator.hol", "/api/actions/operator.hold"]) {
      expect(await repo.search(task), task).toMatchObject({ mode: "exact", hits: [] });
    }
    put(root, "operator.hold", "ordinary Git file\n");
    git(root, "add", "operator.hold");
    expect(await repo.search("operator.hold")).toMatchObject({ mode: "exact", hits: [{ path: "operator.hold", reason: "exact path" }] });
  });

  it("locates live tracked HTTP source paths and excludes helpers, tests and untracked files", async () => {
    const root = newRepo();
    mkdirSync(join(root, "api/cron"), { recursive: true });
    mkdirSync(join(root, "api/_jobs"));
    put(root, "api/cron/example-tracking.ts", "export default tracking;\n");
    put(root, "api/cron/example-tracking.test.ts", "// test\n");
    put(root, "api/_jobs/example.ts", "// helper\n");
    git(root, "add", ".");
    put(root, "api/draft-webhook.ts", "export default webhook;\n");
    const reconcile = vi.fn(() => ({ hits: [], coverage: {} }));
    const repo = createRepositorySearch(root, { createSemantic: async () => ({ reconcile }) });
    const path = "/api/cron/example-tracking";
    expect(await repo.search(path)).toMatchObject({
      mode: "exact", hits: [{ path: `${path.slice(1)}.ts`, reason: expect.stringContaining("verify host activation") }],
    });
    for (const task of [
      `GET ${path}`,
      "/api/_jobs/example", "GET /api/_jobs/example",
      "/api/cron/example-tracking.test", "POST /api/cron/example-tracking.test",
      "/api/draft-webhook", "POST /api/draft-webhook",
      "GET /api/cron/example-trackin", "`GET /api/cron/example-trackin`",
      "M-SEARCH /api/cron/example-trackin",
    ]) {
      const result = await repo.search(task, { includeWorkingFiles: true, hybrid: true });
      expect(result, task).toMatchObject({ mode: "exact", hits: [] });
      expect(result.notes, task).toContain("No live exact match in the selected checkout scope.");
    }
    expect(reconcile).not.toHaveBeenCalled();
    const prose = await repo.search("API /api/cron/example-trackin", { hybrid: true });
    expect(prose.mode).toBe("lexical");
    expect(reconcile).toHaveBeenCalledOnce();
    renameSync(join(root, "api/cron/example-tracking.ts"), join(root, "api/cron/other-tracking.ts"));
    git(root, "add", "-A", "api/cron");
    expect((await repo.search(path)).hits).toEqual([]);
    expect(await repo.search("/api/cron/other-tracking")).toMatchObject({ mode: "exact", hits: [{ path: "api/cron/other-tracking.ts" }] });
  });

  it("returns provider method evidence only while the tracked source matches the checked digest", async () => {
    const root = newRepo();
    mkdirSync(join(root, "docs/platform"), { recursive: true });
    mkdirSync(join(root, "api/cron"), { recursive: true });
    mkdirSync(join(root, "api/_cron"));
    mkdirSync(join(root, "server/domains/communications"), { recursive: true });
    const cron = "/api/cron/example-tracking";
    const webhook = "/api/example-webhook";
    const owner = "api/_cron/exampleRunner.ts";
    const guard = [
      "export async function runExampleCron(",
      "  req: Request,",
      "): Promise<Response> {",
      '  if (req.method !== "GET" && req.method !== "POST") return denied;',
      "}",
    ].join("\n");
    put(root, `${cron.slice(1)}.ts`, [
      'import { runExampleCron } from "../_cron/exampleRunner.js";',
      "const result = await runExampleCron(req);",
    ].join("\n"));
    put(root, owner, guard);
    put(root, `${webhook.slice(1)}.ts`, [
      'import { createExampleWebhookHandler } from "../server/domains/communications/exampleWebhook.js";',
      "const handle = createExampleWebhookHandler({});",
      'if (req.method === "OPTIONS") return send(res, 200, "ok");',
      "await handle({ method: req.method, headers: {} });",
    ].join("\n"));
    put(root, "server/domains/communications/exampleWebhook.ts", 'if (request.method === "OPTIONS") return { status: 200, body: "ok" };');
    put(root, `${webhook.slice(1)}.test.ts`, 'Object.assign(req, { method: "POST", headers: {} });');
    const semantics = [[cron, ["GET", "POST"]], [webhook, { delivery: "POST", routeEarly: "OPTIONS", handlerEarly: "OPTIONS" }]];
    const digest = createHash("sha256").update(JSON.stringify(semantics)).digest("hex");
    put(root, "docs/platform/HTTP_ENDPOINTS.md", [
      "<!-- http-endpoints:start -->",
      `<!-- Provider entrypoint path and method inventory: sha256-${digest} -->`,
      "<!-- http-endpoints:end -->",
    ].join("\n"));
    git(root, "add", ".");
    const repo = createRepositorySearch(root);
    const checked = [
      [`GET ${cron}`, cron, "cron method guard"],
      [`POST ${cron}`, cron, "cron method guard"],
      [`POST ${webhook}`, webhook, "witnessed for webhook delivery"],
      [`OPTIONS ${webhook}`, webhook, "early webhook response at entrypoint and handler"],
    ] as const;
    for (const [task, path, evidence] of checked) {
      expect(await repo.search(task), task).toMatchObject({
        mode: "exact", hits: [{ path: `${path.slice(1)}.ts`, reason: expect.stringContaining(evidence) }],
      });
    }
    for (const task of [`DELETE ${cron}`, `GET ${webhook}`]) {
      expect(await repo.search(task), task).toMatchObject({ mode: "exact", hits: [] });
    }
    put(root, owner, guard.replace('"POST"', '"PUT"'));
    for (const task of [`GET ${cron}`, `PUT ${cron}`]) {
      expect(await repo.search(task), task).toMatchObject({ mode: "exact", hits: [] });
    }
    expect(await repo.search(cron)).toMatchObject({ mode: "exact", hits: [{ path: `${cron.slice(1)}.ts` }] });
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
