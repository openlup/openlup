import { createSourceReleaseContract } from "./oss-source-release-contract.ts";
import { execFileSync, spawnSync, type ExecFileSyncOptions } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { PUBLIC_EXECUTION_ENTRYPOINTS } from "./oss-publication-contract.ts";
import { PUBLIC_PACKAGE_COMMANDS, PUBLIC_PACKAGE_EXECUTION_SURFACES, createPublicPublicationCatalog, isGuidePage, isManifestPinnedSqlArea } from "./oss-publication-policy.ts";
import { documentationGit, readDocumentationState, type DocumentationSurface } from "./documentation-routing.ts";
import { AGENT_GUIDE_PATH, renderAgentGuide, renderDocumentationSourceMap } from "./documentation-navigation.ts";
import { HTTP_ENDPOINTS_PATH, renderHttpEndpointCatalogue } from "./documentation-endpoint-catalogue.ts";
import { resolveDocumentationBase } from "./documentation-git.ts";
import { landingSlotPlan } from "./agent-review-landing.mjs";
import { SYSTEM_GIT } from "./packages/system-git.ts";

const fetchMock = vi.hoisted(() => ({ source: "", calls: [] as { args: string[]; options: ExecFileSyncOptions }[] }));
vi.mock("node:child_process", async (original) => {
  const actual = await original<typeof import("node:child_process")>();
  return { ...actual, execFileSync: (command: string, args: string[], options: ExecFileSyncOptions) => {
    if (command === SYSTEM_GIT && args.includes("fetch") && args.includes("https://github.com/openlup/openlup.git")) {
      fetchMock.calls.push({ args, options });
      if (!fetchMock.source) throw new Error("simulated public base fetch failure");
      // The test transport alone admits the synthetic file repository; production admits HTTPS only.
      return actual.execFileSync(command, ["-c", "protocol.file.allow=always", ...args.map((arg) => arg === "https://github.com/openlup/openlup.git" ? `file://${fetchMock.source}` : arg)], options);
    }
    return actual.execFileSync(command, args, options);
  } };
});

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ENTRYPOINT = "scripts/oss-published-tree-check.ts";
const localEnvironment = { ...process.env, GITHUB_ACTIONS: "false" };
const git = (root: string, args: string[]): string => execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: "pipe" }).trim();
function write(root: string, path: string, bytes: string | Buffer): void { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), bytes); }
function commit(root: string): string {
  git(root, ["add", "."]); git(root, ["-c", "user.name=CLI Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "fixture"]);
  return git(root, ["rev-parse", "HEAD"]);
}
function commitPublicationTree(root: string): string {
  git(root, ["add", "."]);
  const paths = execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8" }).split("\0").filter(Boolean).sort();
  write(root, "config/openlup-publication-catalog.json", createPublicPublicationCatalog(paths.filter((path) => !isGuidePage(path) && !isManifestPinnedSqlArea(path)).map((path) => ({ path, class: "public-output" })), []).contents);
  return commit(root);
}

function copyRuntimeClosure(root: string, path: string, seen = new Set<string>()): void {
  if (seen.has(path)) return;
  seen.add(path);
  const contents = readFileSync(join(ROOT, path), "utf8"); write(root, path, contents);
  for (const match of contents.matchAll(/(?:from\s+|import\s*)["'](\.[^"']+)["']/gu)) {
    const target = posix.normalize(posix.join(posix.dirname(path), match[1]));
    copyRuntimeClosure(root, target, seen);
  }
}

const agentsFixture = "# Fixture agent guide\n\nStatus: development-preview guidance.\n\nRead [the overview](README.md) and [documentation](docs/platform/DOCUMENTATION.md).\n";

/** Deliberately has neither an install nor the application's files. */
function seed(root: string): string {
  git(root, ["init", "-q", "-b", "main"]);
  for (const path of PUBLIC_EXECUTION_ENTRYPOINTS) write(root, path, "public fixture\n");
  for (const { path } of PUBLIC_PACKAGE_EXECUTION_SURFACES) {
    write(root, path, path === "package.json" ? JSON.stringify({ type: "module", workspaces: ["packages/core"], scripts: Object.fromEntries(PUBLIC_PACKAGE_COMMANDS.map(({ name, command }) => [name, command])) }) : readFileSync(join(ROOT, path)));
  }
  copyRuntimeClosure(root, ENTRYPOINT);
  write(root, "README.md", "# Fixture\n\n## Contract\n\nThe demo preserves replay safety.\n\n## Other\n\nSeparate guidance.\n");
  write(root, "docs/platform/DOCUMENTATION.md", "# Documentation\n");
  write(root, "docs/platform/SUBSCRIPTION_WORKFLOWS.md", "# Workflows\n");
  write(root, "AGENTS.md", agentsFixture);
  write(root, AGENT_GUIDE_PATH, renderAgentGuide());
  write(root, "packages/core/docs/guide/README.md", "# Reader guide\n");
  write(root, "docs/platform/adopter-kit/dependabot.template.yml", 'groups:\n  openlup:\n    patterns:\n      - "@openlup/*"\n');
  write(root, "src/lib/coreDomains.ts", 'export const CORE_DOMAINS = Object.freeze(["communications", "demo"] as const);\n');
  write(root, "src/domains/demo/main.ts", "export const value = 1;\n");
  write(root, "src/domains/demo/README.md", "# Demo\n");
  write(root, "config/openlup-packages.json", JSON.stringify({ schemaVersion: 2, packages: [{ name: "@openlup/core", directory: "packages/core", publish: true }], unreleased: [] }));
  write(root, "packages/core/release-gates.json", JSON.stringify({ packageSurface: { "./demo": { snapshot: "api/demo.api.md" } } }));
  write(root, "packages/core/api/demo.api.md", "# ./demo API declaration snapshot\n\n## dist/demo.d.ts\n\n```ts\nexport declare const a: number;\nexport declare const b: number;\n```\n");
  write(root, "packages/core/CHANGELOG.md", "# Changelog\n\n## [Unreleased]\n\n- A change.\n");
  const portable = "db/platform/migrations/00000000000000_platform_baseline.sql", sql = "select 1;\n";
  write(root, portable, sql);
  write(root, "supabase/migrations/00000000000000_platform_schema_baseline.sql", sql);
  write(root, "config/platform-migration-manifest.json", JSON.stringify({ schemaVersion: 1, baseline: { file: portable, sha256: createHash("sha256").update(sql).digest("hex") }, forward: [], objectInventorySha256: "0".repeat(64) }));
  const surfaces = [
    { id: "repository", when: "Public fixture contract", paths: ["*", "scripts/**", "config/**", "packages/**", "examples/**", "deploy/**", "src/**", "server/**", "docs/**", "db/**", "supabase/**", "tests/**"], doc: "README.md", anchor: "#contract" },
    { id: "domain-demo", when: "Demo replay contract", paths: ["src/domains/demo/**"], doc: "README.md", anchor: "#contract" },
    { id: "domain-communications", when: "Communications fixture contract", paths: ["src/domains/communications/**"], doc: "README.md", anchor: "#contract" },
  ];
  write(root, "config/doc-routing.json", JSON.stringify({ version: 2, surfaces }));
  write(root, "config/openlup-policy-registry.json", JSON.stringify({ schemaVersion: 1, activePaths: ["README.md"], contracts: [{ id: "entrypoint", owners: ["README.md"] }] }));
  write(root, "docs/platform/SOURCE_MAP.md", renderDocumentationSourceMap(readDocumentationState(root)));
  const zero = `sha256-${"0".repeat(64)}`;
  write(root, "config/openlup-source-release-contract.json", createSourceReleaseContract({ inventoryDigest: zero, classDigest: zero, packageDigest: zero, rootLockDigest: zero, coreLockDigest: zero, migrationManifestDigest: zero, databaseTypesDigest: zero, policyRegistryDigest: zero, publicationCatalogDigest: zero }).contents);
  for (const path of ["package-lock.json", "packages/core/package-lock.json", "src/integrations/supabase/types.ts"]) write(root, path, "{}\n");
  write(root, "config/openlup-publication-catalog.json", "{}");
  return commitPublicationTree(root);
}

describe("documentation CLI on the bare public runtime", () => {
  it("regenerates stale navigation after an owner heading rename and still checks authored links", () => {
    const temporary = mkdtempSync(join(tmpdir(), "documentation-rename-cli-"));
    try {
      const base = seed(temporary);
      write(temporary, "README.md", readFileSync(join(temporary, "README.md"), "utf8").replace("## Contract", "## Renamed contract"));
      write(temporary, "config/doc-routing.json", readFileSync(join(temporary, "config/doc-routing.json"), "utf8").replaceAll("#contract", "#renamed-contract"));
      const execute = () => spawnSync(process.execPath, ["--experimental-strip-types", ENTRYPOINT, "--policy", "--docs-update", "--docs-base", base], {
        cwd: temporary, encoding: "utf8", env: localEnvironment, timeout: 30_000,
      });
      const regenerated = execute();
      expect(regenerated.stderr).toBe("");
      expect(readFileSync(join(temporary, "docs/platform/SOURCE_MAP.md"), "utf8")).not.toContain("README.md#contract");
      write(temporary, "README.md", `${readFileSync(join(temporary, "README.md"), "utf8")}\n[Broken](#missing)\n`);
      const broken = execute();
      expect(broken.status).toBe(1);
      expect(broken.stderr).toContain("missing local fragment");
    } finally { rmSync(temporary, { recursive: true, force: true }); }
  });
  it.each(["exact", "main-moved", "wrong-head", "unrelated-base"])("validates a pull-request merge with %s attribution on the bare runtime", (scenario) => {
    const temporary = mkdtempSync(join(tmpdir(), "documentation-pr-cli-"));
    try {
      const checkout = join(temporary, "checkout"); mkdirSync(checkout); const fork = seed(checkout);
      write(checkout, "src/domains/demo/main.ts", "export const value = 2;\n");
      write(checkout, "README.md", readFileSync(join(checkout, "README.md"), "utf8").replace("preserves replay safety", "preserves replay safety and refuses reordered events"));
      const source = commit(checkout);
      git(checkout, ["checkout", "-q", "--detach", fork]);
      if (scenario !== "exact") {
        write(checkout, "supabase/migrations/00000000000000_platform_schema_baseline.sql", "select 2;\n");
        commit(checkout); // Already on main: comparing against the fork would wrongly refuse this historical edit.
      }
      const firstParent = git(checkout, ["rev-parse", "HEAD"]);
      git(checkout, ["-c", "user.name=CLI Fixture", "-c", "user.email=fixture@example.invalid", "merge", "-q", "--no-ff", "-m", "PR merge", source]);
      const head = git(checkout, ["rev-parse", "HEAD"]);
      const unrelated = scenario === "unrelated-base"
        ? git(checkout, ["-c", "user.name=CLI Fixture", "-c", "user.email=fixture@example.invalid", "commit-tree", `${fork}^{tree}`, "-m", "Unrelated root"]) : fork;
      const event = join(temporary, "event.json");
      writeFileSync(event, JSON.stringify({ repository: { full_name: "openlup/openlup", private: false },
        pull_request: { base: { sha: unrelated }, head: { sha: scenario === "wrong-head" ? fork : source } } }));
      const result = spawnSync(process.execPath, ["--experimental-strip-types", ENTRYPOINT, "--policy"], {
        cwd: checkout, encoding: "utf8", timeout: 30_000,
        env: { ...localEnvironment, GITHUB_ACTIONS: "true", GITHUB_REPOSITORY: "openlup/openlup", GITHUB_EVENT_NAME: "pull_request", GITHUB_SHA: head, GITHUB_EVENT_PATH: event },
      });
      if (scenario === "exact" || scenario === "main-moved") {
        expect(result.stderr).toBe(""); expect(result.status).toBe(0); expect(result.stdout).toContain(`${firstParent} (pull-request)`);
      } else {
        expect(result.status).toBe(1);
        expect(result.stderr).toContain(scenario === "wrong-head" ? "pull-request checkout is not the event's base/head merge" : "pull-request event base is not an observed ancestor");
      }
    } finally { rmSync(temporary, { recursive: true, force: true }); }
  });
  it("checks a merge group's event range on the bare runtime and refuses stale event refs", () => {
    const temporary = mkdtempSync(join(tmpdir(), "documentation-queue-cli-"));
    try {
      const checkout = join(temporary, "checkout"); mkdirSync(checkout); const base = seed(checkout);
      write(checkout, "src/domains/demo/main.ts", "export const value = 2;\n");
      write(checkout, "README.md", readFileSync(join(checkout, "README.md"), "utf8").replace("preserves replay safety", "preserves replay safety and refuses reordered events"));
      const head = commit(checkout); const ref = "refs/heads/gh-readonly-queue/main/pr-1-fixture"; const event = join(temporary, "event.json");
      writeFileSync(event, JSON.stringify({ repository: { full_name: "openlup/openlup", private: false }, action: "checks_requested",
        merge_group: { base_sha: base, base_ref: "refs/heads/main", head_sha: head, head_ref: ref,
          head_commit: { id: head, tree_id: git(checkout, ["rev-parse", "HEAD^{tree}"]) } } }));
      const env = { ...localEnvironment, GITHUB_ACTIONS: "true", GITHUB_REPOSITORY: "openlup/openlup", GITHUB_EVENT_NAME: "merge_group", GITHUB_REF: ref, GITHUB_SHA: head, GITHUB_EVENT_PATH: event };
      const execute = (patch = {}) => spawnSync(process.execPath, ["--experimental-strip-types", ENTRYPOINT, "--policy", "--docs-base", head], {
        cwd: checkout, encoding: "utf8", env: { ...env, ...patch }, timeout: 30_000,
      });
      expect(existsSync(join(checkout, "node_modules"))).toBe(false);
      const valid = execute(); expect(valid.status).toBe(0); expect(valid.stderr).toBe(""); expect(valid.stdout).toContain(`${base} (merge-group)`);
      const stale = execute({ GITHUB_REF: "refs/heads/gh-readonly-queue/main/pr-2-fixture" });
      expect(stale.status).toBe(1); expect(stale.stderr).toContain("merge-group checkout");
      write(checkout, "supabase/migrations/00000000000000_platform_schema_baseline.sql", "select 2;\n");
      const changed = commit(checkout);
      writeFileSync(event, JSON.stringify({ repository: { full_name: "openlup/openlup", private: false }, action: "checks_requested",
        merge_group: { base_sha: base, base_ref: "refs/heads/main", head_sha: changed, head_ref: ref,
          head_commit: { id: changed, tree_id: git(checkout, ["rev-parse", "HEAD^{tree}"]) } } }));
      const rejected = execute({ GITHUB_SHA: changed });
      expect(rejected.status).toBe(1); expect(rejected.stderr).toContain("migration history refuses an edit");
      write(checkout, "packages/core/api/demo.api.md", readFileSync(join(checkout, "packages/core/api/demo.api.md"), "utf8").replace("export declare const b: number;\n", ""));
      write(checkout, "README.md", readFileSync(join(checkout, "README.md"), "utf8").replace("preserves replay safety", "preserves replay safety and its published API"));
      const unmigrated = commit(checkout);
      writeFileSync(event, JSON.stringify({ repository: { full_name: "openlup/openlup", private: false }, action: "checks_requested",
        merge_group: { base_sha: changed, base_ref: "refs/heads/main", head_sha: unmigrated, head_ref: ref,
          head_commit: { id: unmigrated, tree_id: git(checkout, ["rev-parse", "HEAD^{tree}"]) } } }));
      const unmigratedApi = execute({ GITHUB_SHA: unmigrated });
      expect(unmigratedApi.status).toBe(1); expect(unmigratedApi.stderr).toContain("migration-block @openlup/core: packages/core/api/demo.api.md removes or changes a declaration line");
    } finally { rmSync(temporary, { recursive: true, force: true }); }
  });
  it.each(["pull_request", "merge_group"])("refuses a stale cross-rail slot and accepts the landing planner's repair on the bare runtime for %s", (eventName) => {
    const temporary = mkdtempSync(join(tmpdir(), "documentation-cross-rail-cli-"));
    try {
      const checkout = join(temporary, "checkout"); mkdirSync(checkout); const fork = seed(checkout);
      const floor = "20990101020000";
      const mainPath = `db/platform/migrations/${floor}_fixture_main.sql`;
      const stalePath = "supabase/migrations/20990101010000_fixture_pr.sql";
      const sql = "CREATE TABLE public.fixture_slots (id integer primary key);\n";
      const manifestPath = "config/platform-migration-manifest.json";
      const manifest = JSON.parse(readFileSync(join(checkout, manifestPath), "utf8"));
      write(checkout, mainPath, sql);
      manifest.forward.push({ file: mainPath, sha256: createHash("sha256").update(sql).digest("hex") });
      write(checkout, manifestPath, JSON.stringify(manifest));
      const base = commit(checkout);
      const event = join(temporary, "event.json"), ref = "refs/heads/gh-readonly-queue/main/pr-1-fixture";
      const identity = ["-c", "user.name=CLI Fixture", "-c", "user.email=fixture@example.invalid"];
      const execute = (path: string) => {
        const pullRequest = eventName === "pull_request";
        git(checkout, ["checkout", "-q", "--detach", pullRequest ? fork : base]);
        write(checkout, path, sql);
        const source = commitPublicationTree(checkout);
        if (pullRequest) {
          git(checkout, ["checkout", "-q", "--detach", base]);
          git(checkout, [...identity, "merge", "-q", "--no-ff", "-m", "PR integration", source]);
        } else {
          git(checkout, [...identity, "commit", "-qm", "Merge group", "--allow-empty"]);
        }
        const head = git(checkout, ["rev-parse", "HEAD"]);
        const range = pullRequest ? { pull_request: { base: { sha: fork }, head: { sha: source } } }
          : { action: "checks_requested", merge_group: { base_sha: base, base_ref: "refs/heads/main", head_sha: head, head_ref: ref,
            head_commit: { id: head, tree_id: git(checkout, ["rev-parse", "HEAD^{tree}"]) } } };
        writeFileSync(event, JSON.stringify({ repository: { full_name: "openlup/openlup", private: false }, ...range }));
        const result = spawnSync(process.execPath, ["--experimental-strip-types", ENTRYPOINT, "--policy", "--docs-base", source], {
          cwd: checkout, encoding: "utf8", timeout: 30_000,
          env: { ...localEnvironment, GITHUB_ACTIONS: "true", GITHUB_REPOSITORY: "openlup/openlup", GITHUB_EVENT_NAME: eventName, GITHUB_REF: ref, GITHUB_SHA: head, GITHUB_EVENT_PATH: event },
        });
        expect(result.stdout).toContain(`${base} (${pullRequest ? "pull-request" : "merge-group"})`);
        return result;
      };
      const stale = execute(stalePath);
      const plan = landingSlotPlan([stalePath], [mainPath]);
      expect(plan.changes).toEqual([{ path: stalePath, target: "supabase/migrations/20990101020001_fixture_pr.sql" }]);
      const repaired = execute(plan.changes[0].target);
      expect(repaired.stderr).toBe(""); expect(repaired.status).toBe(0);
      expect(stale.status, stale.stderr).toBe(1);
      expect(stale.stderr).toContain(stalePath);
      expect(stale.stderr).toContain(floor);
      expect(stale.stderr).toContain("npm run landing:merge -- --re-slot");
    } finally { rmSync(temporary, { recursive: true, force: true }); }
  });
  it("runs in a shallow checkout without node_modules, checks navigation and trusts hosted attribution", () => {
    const temporary = mkdtempSync(join(tmpdir(), "documentation-cli-"));
    try {
      const source = join(temporary, "source"); mkdirSync(source); const base = seed(source);
      write(source, "README.md", `${readFileSync(join(source, "README.md"), "utf8")}\nCurrent contribution guidance.\n`); commit(source);
      const checkout = join(temporary, "shallow"); git(temporary, ["clone", "-q", "--depth=1", `file://${source}`, checkout]);
      const head = git(checkout, ["rev-parse", "HEAD"]);
      expect(git(checkout, ["rev-parse", "--is-shallow-repository"])).toBe("true");
      expect(existsSync(join(checkout, "node_modules"))).toBe(false);
      const execute = (args: string[], hosted?: Record<string, string>) => spawnSync(process.execPath, ["--experimental-strip-types", ENTRYPOINT, "--policy", ...args], {
        cwd: checkout, encoding: "utf8", env: { ...localEnvironment, ...hosted }, timeout: 30_000,
      });
      expect(execute(["--docs-base", base]).status).toBe(1); // Missing object is not an empty diff.
      git(checkout, ["fetch", "-q", "--no-tags", "--depth=2", "origin", "main"]);
      const event = join(temporary, "event.json");
      writeFileSync(event, JSON.stringify({ repository: { full_name: "openlup/openlup", private: false }, before: base, after: head }));
      const env = { GITHUB_ACTIONS: "true", GITHUB_REPOSITORY: "openlup/openlup", GITHUB_EVENT_NAME: "push", GITHUB_SHA: head, GITHUB_EVENT_PATH: event };
      const clean = execute(["--docs-base", head], env);
      expect(clean.stderr).toBe(""); expect(clean.status).toBe(0); expect(clean.stdout).toContain(`${base} (push)`);
      const decoy = join(temporary, "decoy"); mkdirSync(decoy); git(decoy, ["init", "-q"]);
      write(decoy, "different.txt", "Different repository inventory.\n"); commit(decoy);
      const redirected = execute(["--docs-base", head], { GIT_DIR: join(decoy, ".git"), GIT_WORK_TREE: decoy, GIT_INDEX_FILE: join(decoy, ".git/index") });
      expect(redirected.stderr).toBe(""); expect(redirected.status).toBe(0); expect(redirected.stdout).toContain(`${head} (explicit)`);
      write(checkout, "src/domains/demo/main.ts", "export const value = 2;\n");
      // Source edits no longer need an owner-section answer.
      expect(execute([], env).status).toBe(0);
      write(checkout, "docs/platform/SOURCE_MAP.md", "stale navigation\n");
      const staleMap = execute([], env);
      expect(staleMap.status).toBe(1); expect(staleMap.stderr).toContain("documentation source map is stale");
      expect(execute(["--docs-update"], env).status).toBe(0);
      const mismatch = execute([], { ...env, GITHUB_SHA: base });
      expect(mismatch.status).toBe(1); expect(mismatch.stderr).toContain("checkout identity");
    } finally { rmSync(temporary, { recursive: true, force: true }); }
  }, 30_000);
  it("runs append-only migration history and package API Migration-block checks locally for explicit and merge-base provenance when HEAD differs from base", () => {
    const temporary = mkdtempSync(join(tmpdir(), "documentation-local-migration-cli-"));
    try {
      const checkout = join(temporary, "checkout"); mkdirSync(checkout);
      const base = seed(checkout);
      git(checkout, ["update-ref", "refs/remotes/origin/main", base]);
      const decoy = join(temporary, "decoy"); mkdirSync(decoy); git(decoy, ["init", "-q"]);
      write(decoy, "decoy.txt", "Decoy repository.\n"); commit(decoy);
      const redirectedEnv = { GIT_DIR: join(decoy, ".git"), GIT_WORK_TREE: decoy, GIT_INDEX_FILE: join(decoy, ".git/index") };
      const execute = (args: string[] = [], extraEnv?: Record<string, string>) => spawnSync(
        process.execPath,
        ["--experimental-strip-types", ENTRYPOINT, "--policy", ...args],
        { cwd: checkout, encoding: "utf8", env: { ...localEnvironment, ...extraEnv }, timeout: 30_000 },
      );

      // 1. Clean HEAD === base skips commit-range checks for both explicit and merge-base provenance.
      for (const args of [["--docs-base", base], []]) {
        const same = execute(args);
        expect(same.stderr).toBe(""); expect(same.status).toBe(0);
        expect(same.stdout).not.toContain("append-only migration history:");
      }

      // 2. Ahead of base with a non-UTC forward slot: refuses by default (enforceUtc=true), then a valid UTC slot passes.
      const invalidForwardPath = "supabase/migrations/20261124000099_local_slot_obs.sql";
      write(checkout, invalidForwardPath, "CREATE TABLE IF NOT EXISTS public.local_slot_obs (id integer primary key);\n");
      commitPublicationTree(checkout);
      for (const [args, extraEnv] of [[["--docs-base", base], redirectedEnv], [[], undefined]] as const) {
        const refused = execute([...args], extraEnv);
        expect(refused.status).toBe(1);
        expect(refused.stderr).toContain(`migration history requires an exact UTC second: ${invalidForwardPath}`);
      }
      git(checkout, ["reset", "--hard", "-q", base]);
      const forwardPath = "supabase/migrations/20261124000059_local_slot_valid.sql";
      write(checkout, forwardPath, "CREATE TABLE IF NOT EXISTS public.local_slot_obs (id integer primary key);\n");
      commitPublicationTree(checkout);
      for (const [args, extraEnv] of [[["--docs-base", base], redirectedEnv], [[], undefined]] as const) {
        const ok = execute([...args], extraEnv);
        expect(ok.stderr).toBe(""); expect(ok.status).toBe(0);
        expect(ok.stdout).toContain("append-only migration history:");
        expect(ok.stdout).toContain("package API changes carry Migration blocks:");
      }

      // 3. Committed breaking package API snapshot change without a Migration: block refuses locally (including under redirected GIT_DIR).
      write(checkout, "packages/core/api/demo.api.md", "# ./demo API declaration snapshot\n\n## dist/demo.d.ts\n\n```ts\nexport declare const a: number;\n```\n");
      commit(checkout);
      for (const [args, extraEnv] of [[["--docs-base", base], redirectedEnv], [[], undefined]] as const) {
        const apiRefused = execute([...args], extraEnv);
        expect(apiRefused.status).toBe(1);
        expect(apiRefused.stderr).toContain("migration-block @openlup/core:");
      }

      // 4. Committed edit to an existing migration refuses locally for both explicit and merge-base provenance.
      git(checkout, ["reset", "--hard", "-q", base]);
      write(checkout, "supabase/migrations/00000000000000_platform_schema_baseline.sql", "select 2;\n");
      commit(checkout);
      for (const args of [["--docs-base", base], []]) {
        const migRefused = execute(args);
        expect(migRefused.status).toBe(1);
        expect(migRefused.stderr).toContain("migration history");
      }
    } finally { rmSync(temporary, { recursive: true, force: true }); }
  }, 30_000);
});

describe("public agent guide pointer", () => {
  it("routes repository agents and npm consumers to their respective guides", () => {
    expect(renderAgentGuide()).toBe([
      "# OpenLup Public Agent Guide",
      "",
      "Status: current contributor guidance for stable 1.x.",
      "",
      '<a id="architecture-rules"></a>',
      "The agent guide for this repository is the root [AGENTS.md](../../AGENTS.md).",
      "An application that installs `@openlup/*` from npm reads the guide shipped in",
      "[`node_modules/@openlup/core/docs/guide/README.md`](../../packages/core/docs/guide/README.md).",
      "",
    ].join("\n"));
  });
  it("refuses a hand edit in check mode and regenerates the guide on update", () => {
    const temporary = mkdtempSync(join(tmpdir(), "documentation-agent-guide-cli-"));
    try {
      const base = seed(temporary);
      const execute = (args: string[] = []) => spawnSync(process.execPath, ["--experimental-strip-types", ENTRYPOINT, "--policy", "--docs-base", base, ...args], {
        cwd: temporary, encoding: "utf8", env: localEnvironment, timeout: 30_000,
      });
      const guide = () => readFileSync(join(temporary, AGENT_GUIDE_PATH), "utf8");
      const generated = guide();
      expect(generated).toBe(renderAgentGuide());
      write(temporary, "README.md", `${readFileSync(join(temporary, "README.md"), "utf8")}\n[Arrival rule](docs/platform/AGENT_GUIDE.md#architecture-rules)\n`);
      expect(execute().status).toBe(0);
      write(temporary, AGENT_GUIDE_PATH, `${generated}\nA rule added only to the guide.\n`);
      const refused = execute();
      expect(refused.status).toBe(1);
      expect(refused.stderr).toContain(`${AGENT_GUIDE_PATH} differs from its generated form; run --policy --docs-update to restore the pointer page`);
      const restored = execute(["--docs-update"]);
      expect(restored.stderr).toBe(""); expect(restored.status).toBe(0); expect(guide()).toBe(generated);
      write(temporary, "AGENTS.md", agentsFixture + "ą".repeat(6000));
      expect(execute().stderr).toContain("bytes exceed the cap");
      const edited = agentsFixture.replace("Status: development-preview guidance.", "Status: edited.").replace("[documentation]", "[maintenance]");
      write(temporary, "AGENTS.md", edited);
      const checked = execute();
      expect(checked.stderr).toBe(""); expect(checked.status).toBe(0);
      expect(execute(["--docs-update"]).status).toBe(0);
      expect(guide()).toBe(generated);
      expect(readFileSync(join(temporary, "AGENTS.md"), "utf8")).toBe(edited);
    } finally { rmSync(temporary, { recursive: true, force: true }); }
  }, 30_000);
});

describe("strict documentation base attribution", () => {
  const directories: string[] = [];
  let fixtureSeed: { root: string; base: string } | undefined;
  afterEach(() => { vi.unstubAllEnvs(); for (const root of directories.splice(0)) rmSync(root, { recursive: true, force: true }); fetchMock.source = ""; fetchMock.calls.length = 0; });
  afterAll(() => { if (fixtureSeed) rmSync(fixtureSeed.root, { recursive: true, force: true }); });
  function temporary(): string { const path = mkdtempSync(join(tmpdir(), "documentation-guard-")); directories.push(path); return path; }
  function git(root: string, ...args: string[]): string {
    return execFileSync("git", ["-c", "maintenance.auto=false", "-c", "gc.auto=0", ...args], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  }
  function write(root: string, path: string, text: string): void { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), text); }
  function commit(root: string): string {
    git(root, "add", "."); git(root, "-c", "user.name=Documentation Test", "-c", "user.email=test@example.org", "commit", "-qm", "fixture"); return git(root, "rev-parse", "HEAD");
  }
  it("reads the same repository objects without Git on PATH", () => {
    const root = temporary();
    git(root, "init", "-q");
    write(root, "README.md", "# Fixture\n");
    const revision = commit(root);
    vi.stubEnv("PATH", temporary());
    expect(documentationGit(root, ["show", `${revision}:README.md`]).toString("utf8")).toBe("# Fixture\n");
  });
  const OWNER = "docs/owner.md";
  const SOURCE = "src/domains/demo/main.ts";
  const ownerText = "# Owner\n\n## Canonical\n\nThe contract preserves replay safety.\n\nUpdated: 2026-09-26\n\n## Other\n\nSeparate guidance.\n";
  function fixture(): { root: string; base: string; surfaces: DocumentationSurface[] } {
    const root = temporary();
    const surfaces: DocumentationSurface[] = [
      { id: "repository", when: "Repository contracts and configuration", paths: ["*", "config/**", "src/lib/**"], doc: OWNER, anchor: "#canonical" },
      { id: "domain-demo", when: "The demo domain contract", paths: ["src/domains/demo/**"], doc: OWNER, anchor: "#canonical" },
      { id: "documentation", when: "Public documentation authoring", paths: ["docs/**"], doc: OWNER, anchor: "" },
    ];
    if (fixtureSeed) {
      // Reuse only immutable setup bytes; every case owns its complete tree and .git.
      cpSync(fixtureSeed.root, root, { recursive: true });
      return { root, base: fixtureSeed.base, surfaces };
    }
    git(root, "init", "-q");
    write(root, "README.md", `[Owner](${OWNER})\n`); write(root, OWNER, ownerText);
    write(root, "src/lib/coreDomains.ts", 'export const CORE_DOMAINS = Object.freeze(["demo"] as const);\n');
    write(root, SOURCE, "export const value = 1;\n"); write(root, "src/domains/demo/other.ts", "export const other = 1;\n");
    write(root, "config/doc-routing.json", JSON.stringify({ version: 2, surfaces }));
    const base = commit(root); git(root, "update-ref", "refs/remotes/origin/main", base);
    fixtureSeed = { root: mkdtempSync(join(tmpdir(), "documentation-guard-seed-")), base };
    cpSync(root, fixtureSeed.root, { recursive: true });
    return { root, base, surfaces };
  }
  function hostedEvent(root: string, base: string, eventName = "push", extra: Record<string, unknown> = {}): NodeJS.ProcessEnv {
    const head = git(root, "rev-parse", "HEAD"); const eventPath = join(temporary(), "event.json");
    writeFileSync(eventPath, JSON.stringify({ repository: { full_name: "openlup/openlup", private: false }, before: base, after: head, ...extra }));
    return { GITHUB_ACTIONS: "true", GITHUB_REPOSITORY: "openlup/openlup", GITHUB_EVENT_NAME: eventName, GITHUB_EVENT_PATH: eventPath, GITHUB_SHA: head, PATH: localEnvironment.PATH };
  }
  function mergeGroupEvent(root: string, base: string, patch: Record<string, unknown> = {}): NodeJS.ProcessEnv {
    const head = git(root, "rev-parse", "HEAD"); const ref = "refs/heads/gh-readonly-queue/main/pr-1-fixture";
    return { ...hostedEvent(root, base, "merge_group", { action: "checks_requested", merge_group: {
      base_sha: base, base_ref: "refs/heads/main", head_sha: head, head_ref: ref,
      head_commit: { id: head, tree_id: git(root, "rev-parse", "HEAD^{tree}") }, ...patch,
    } }), GITHUB_REF: ref };
  }

  it.each(["rewrite", "header", "included-header", "remote-alias"])("refuses effective %s configuration before public fallback transport", (setting) => {
    const { root, base } = fixture(); write(root, SOURCE, "export const value = 2;\n"); commit(root);
    const shallow = join(temporary(), "checkout"); git(root, "clone", "-q", "--depth=1", `file://${root}`, shallow);
    if (setting === "rewrite") git(shallow, "config", `url.file://${root}.insteadOf`, "https://github.com/openlup/openlup.git");
    else if (setting === "header") git(shallow, "config", "http.https://github.com/openlup/.extraHeader", "Authorization: SyntheticDocumentationFixture");
    else if (setting === "remote-alias") git(shallow, "config", "remote.https://github.com/openlup/openlup.git.url", `file://${root}`);
    else {
      const included = join(temporary(), "transport.gitconfig");
      writeFileSync(included, '[http "https://github.com/openlup/"]\n extraHeader = Authorization: SyntheticDocumentationFixture\n');
      git(shallow, "config", "include.path", included);
    }
    fetchMock.source = root;
    expect(() => resolveDocumentationBase(shallow, { env: hostedEvent(shallow, base) })).toThrow(/transport or credential configuration/);
    expect(fetchMock.calls).toHaveLength(0);
  });
  it("uses a local merge base, refuses unknown/nonancestor bases and never silently skips", () => {
    const { root, base } = fixture(); expect(resolveDocumentationBase(root, { env: {} }).base).toBe(base);
    expect(() => resolveDocumentationBase(root, { base: "HEAD", env: {} })).toThrow(/full commit SHA/);
    expect(() => resolveDocumentationBase(root, { base: "f".repeat(40), env: {} })).toThrow();
    git(root, "checkout", "--orphan", "unrelated"); git(root, "rm", "-rf", "."); write(root, "unrelated.txt", "unrelated\n"); const other = commit(root);
    git(root, "checkout", "-q", "--detach", base);
    expect(() => resolveDocumentationBase(root, { base: other, env: {} })).toThrow(/not an ancestor/);
    git(root, "update-ref", "-d", "refs/remotes/origin/main"); expect(() => resolveDocumentationBase(root, { env: {} })).toThrow();
  });
  it("prioritizes valid public hosted events over a caller override and rejects identity drift", () => {
    const { root, base } = fixture(); write(root, SOURCE, "export const value = 2;\n"); commit(root);
    const env = hostedEvent(root, base);
    expect(resolveDocumentationBase(root, { base: "f".repeat(40), env }).provenance).toBe("push");
    for (const patch of [{ GITHUB_REPOSITORY: "foreign/repository" }, { GITHUB_SHA: base }, { GITHUB_EVENT_NAME: "workflow_dispatch" }])
      expect(() => resolveDocumentationBase(root, { env: { ...env, ...patch } })).toThrow(/identity|event/);
    const privateEnv = hostedEvent(root, base, "push", { repository: { full_name: "openlup/openlup", private: true } });
    expect(() => resolveDocumentationBase(root, { env: privateEnv })).toThrow(/public OpenLup/);
  });
  it("validates the actual PR merge parents", () => {
    const { root, base } = fixture(); git(root, "checkout", "-qb", "topic"); write(root, SOURCE, "export const value = 2;\n"); const source = commit(root);
    git(root, "checkout", "-qb", "merge", base); git(root, "-c", "user.name=Documentation Test", "-c", "user.email=test@example.org", "merge", "--no-ff", "-qm", "merge fixture", "topic");
    const env = hostedEvent(root, base, "pull_request", { pull_request: { base: { sha: base }, head: { sha: source }, merge_commit_sha: git(root, "rev-parse", "HEAD") } });
    expect(resolveDocumentationBase(root, { env }).provenance).toBe("pull-request");
    git(root, "checkout", "-q", "--detach", source); env.GITHUB_SHA = source;
    expect(() => resolveDocumentationBase(root, { env })).toThrow(/base\/head merge/);
  });
  describe("the pull-request identity fence", () => {
    function merged() {
      const { root, base } = fixture(); git(root, "checkout", "-qb", "topic"); write(root, SOURCE, "export const value = 2;\n"); const source = commit(root);
      git(root, "checkout", "-qb", "merge", base); git(root, "-c", "user.name=Documentation Test", "-c", "user.email=test@example.org", "merge", "--no-ff", "-qm", "merge fixture", "topic");
      return { root, base, source, merge: git(root, "rev-parse", "HEAD") };
    }
    const pullRequest = (root: string, base: string, source: string, mergeCommit: string) => hostedEvent(root, base, "pull_request", { pull_request: { base: { sha: base }, head: { sha: source }, merge_commit_sha: mergeCommit } });
    it("F1 accepts exact parents when the payload's merge_commit_sha lags", () => {
      const { root, base, source } = merged(); expect(resolveDocumentationBase(root, { env: pullRequest(root, base, source, base) }).provenance).toBe("pull-request");
    });
    it("F2 refuses swapped parents", () => {
      const { root, base, source } = merged(); const swapped = git(root, "-c", "user.name=Documentation Test", "-c", "user.email=test@example.org", "commit-tree", git(root, "rev-parse", "HEAD^{tree}"), "-p", source, "-p", base, "-m", "swapped");
      git(root, "checkout", "-q", "--detach", swapped); expect(() => resolveDocumentationBase(root, { env: pullRequest(root, base, source, swapped) })).toThrow(/base\/head merge/);
    });
    it("F3 refuses a one-parent checkout", () => {
      const { root, base, source } = merged(); git(root, "checkout", "-q", "--detach", source); expect(() => resolveDocumentationBase(root, { env: pullRequest(root, base, source, source) })).toThrow(/base\/head merge/);
    });
    it("F4 refuses an event base that is not an ancestor of the first parent", () => {
      const { root, source, merge } = merged(); expect(() => resolveDocumentationBase(root, { env: pullRequest(root, source, source, merge) })).toThrow(/not an observed ancestor/);
    });
    it("F5 refuses a checkout other than GITHUB_SHA", () => {
      const { root, base, source, merge } = merged(); const env = pullRequest(root, base, source, merge); env.GITHUB_SHA = source;
      expect(() => resolveDocumentationBase(root, { env })).toThrow(/hosted checkout identity/);
    });
  });
  it("attributes a complete merge batch to its exact event base, head, ref and checkout", () => {
    const { root, base } = fixture(); write(root, SOURCE, "export const value = 2;\n"); commit(root);
    write(root, "src/domains/demo/other.ts", "export const other = 2;\n"); const head = commit(root);
    const env = mergeGroupEvent(root, base);
    expect(resolveDocumentationBase(root, { base: head, env })).toEqual({ base, head, provenance: "merge-group" });
    expect(fetchMock.calls).toEqual([]);
    write(root, SOURCE, "export const value = 3;\n"); commit(root);
    expect(() => resolveDocumentationBase(root, { env })).toThrow(/checkout identity/);
  });
  it.each([
    { base_sha: undefined }, { base_sha: "invalid" }, { base_sha: "0".repeat(40) },
    { base_ref: undefined }, { base_ref: "refs/heads/other" },
    { head_sha: undefined }, { head_sha: "f".repeat(40) },
    { head_ref: undefined }, { head_ref: "refs/heads/main" },
    { head_commit: undefined }, { head_commit: { id: "f".repeat(40), tree_id: "a".repeat(40) } },
  ])("refuses missing or malformed merge-group attribution %j before transport", (patch) => {
    const { root, base } = fixture(); write(root, SOURCE, "export const value = 2;\n"); commit(root);
    expect(() => resolveDocumentationBase(root, { env: mergeGroupEvent(root, base, patch) })).toThrow(/merge-group checkout/);
    expect(fetchMock.calls).toEqual([]);
  });
  it("refuses missing group/action/ref, wrong tree, empty range and unrelated base", () => {
    const { root, base } = fixture(); write(root, SOURCE, "export const value = 2;\n"); const head = commit(root);
    const env = mergeGroupEvent(root, base);
    const original = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH!, "utf8"));
    for (const patch of [{ action: undefined }, { action: "destroyed" }, { merge_group: undefined }]) {
      writeFileSync(env.GITHUB_EVENT_PATH!, JSON.stringify({ ...original, ...patch }));
      expect(() => resolveDocumentationBase(root, { env })).toThrow(/merge-group checkout/);
    }
    writeFileSync(env.GITHUB_EVENT_PATH!, JSON.stringify(original));
    for (const patch of [{ GITHUB_REF: undefined }, { GITHUB_REF: "refs/heads/gh-readonly-queue/main/pr-2-fixture" }])
      expect(() => resolveDocumentationBase(root, { env: { ...env, ...patch } })).toThrow(/merge-group checkout/);
    const wrongTree = mergeGroupEvent(root, base, { head_commit: { id: head, tree_id: "f".repeat(40) } });
    expect(() => resolveDocumentationBase(root, { env: wrongTree })).toThrow(/merge-group checkout/);
    expect(() => resolveDocumentationBase(root, { env: mergeGroupEvent(root, head) })).toThrow(/merge-group checkout/);
    const badRef = "refs/heads/gh-readonly-queue/main/../fixture";
    expect(() => resolveDocumentationBase(root, { env: { ...mergeGroupEvent(root, base, { head_ref: badRef }), GITHUB_REF: badRef } })).toThrow(/ref is malformed/);
    git(root, "checkout", "--orphan", "unrelated"); git(root, "rm", "-rf", "."); write(root, "other.txt", "other\n"); const other = commit(root);
    git(root, "checkout", "-q", "--detach", head);
    expect(() => resolveDocumentationBase(root, { env: mergeGroupEvent(root, other) })).toThrow(/not an observed ancestor/);
    expect(fetchMock.calls).toEqual([]);
  });
  it("fetches a missing shallow CI base with no credentials, refs or FETCH_HEAD; failure refuses", () => {
    const { root, base } = fixture(); write(root, SOURCE, "export const value = 2;\n"); commit(root);
    const shallow = join(temporary(), "checkout"); git(root, "clone", "-q", "--depth=1", `file://${root}`, shallow);
    expect(() => resolveDocumentationBase(shallow, { base, env: {} })).toThrow();
    const env = hostedEvent(shallow, base); env.DEMONSTRATION_TOKEN = "synthetic";
    expect(() => resolveDocumentationBase(shallow, { env })).toThrow(/simulated public base fetch failure/);
    fetchMock.source = root; expect(resolveDocumentationBase(shallow, { env }).base).toBe(base);
    const call = fetchMock.calls.at(-1)!;
    expect(call.args).toContain("--no-write-fetch-head"); expect(call.args).toContain("credential.helper="); expect(call.args).toContain("core.askPass=");
    for (const flag of ["--no-prune", "--no-prune-tags", "--no-recurse-submodules", "--refmap=", "--no-auto-maintenance", "--no-write-commit-graph"])
      expect(call.args).toContain(flag);
    expect(call.options.env?.GIT_TERMINAL_PROMPT).toBe("0"); expect(call.options.env?.DEMONSTRATION_TOKEN).toBeUndefined();
    expect(existsSync(join(shallow, ".git/FETCH_HEAD"))).toBe(false);
  });
});

describe("HTTP endpoint catalogue", () => {
  const starterHost = "examples/neutral-store/host/server.ts";
  const starterClientUnit = "examples/neutral-store/client-unit.mjs";
  const starterClientBuilds = "examples/neutral-store/host/client-builds.ts";
  const starterFixture = "examples/neutral-store/host/fixture-mode.ts";
  const starterFixtureStates = "examples/neutral-store/host/fixture-states.ts";
  const referenceHost = "server/runtime/public-reference/serve.ts";
  const staticHost = "server/runtime/public-reference/serve-static.ts";
  const identityPolicy = "server/runtime/auth/referenceIdentityPolicy.ts";
  const communications = "server/runtime/public-reference/communications.ts";
  function uniqueSource(directory: string, suffix: string): string {
    const matching = readdirSync(join(ROOT, directory)).filter((name) => name.endsWith(suffix));
    if (matching.length !== 1) throw new Error(`Expected one ${suffix} source in ${directory}`);
    return posix.join(directory, matching[0]!);
  }
  const adapterTracking = uniqueSource("api/cron", "-tracking.ts");
  const adapterTrackingOwner = uniqueSource("api/_cron", "TrackingJob.ts");
  const adapterReconciliation = uniqueSource("api/cron", "-delivery-reconciliation.ts");
  const adapterWebhook = uniqueSource("api", "-webhook.ts");
  const domainImport = /from "\.\.\/(server\/domains\/communications\/[^"/]+WebhookHandler)\.js";/u.exec(readFileSync(join(ROOT, adapterWebhook), "utf8"))?.[1];
  if (!domainImport) throw new Error(`Expected a communication handler in ${adapterWebhook}`);
  const adapterWebhookOwner = `${domainImport}.ts`;
  const capabilityManifest = "config/public-reference-capability-manifest.json";
  const siteManifest = "config/public-reference-site-routes.json";
  const unsubscribe = "api/unsubscribe.ts";
  const managedSweep = "api/_cron/managedSweepCron.ts";
  const paymentReconciliation = "api/cron/payment-provider-reconciliation.ts";
  const roots: string[] = [];

  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { force: true, recursive: true });
  });

  function catalogueFixture(): string {
    const root = mkdtempSync(join(tmpdir(), "openlup-http-catalogue-"));
    roots.push(root);
    for (const file of [
      HTTP_ENDPOINTS_PATH, "examples/neutral-store/shared/operation-types.ts", "examples/neutral-store/shared/action-path.ts",
      starterClientUnit, "examples/neutral-store/host", "server/runtime/public-reference",
      identityPolicy, "server/ops/cronAudit.ts", "server/ops/platformWatchdog.ts", adapterWebhookOwner,
      capabilityManifest, siteManifest, "api",
      "packages/platform/src/communications/authSendEmailHook.ts", "packages/platform/src/scheduler/cronGuard.ts",
    ]) {
      cpSync(join(ROOT, file), join(root, file), { recursive: true });
    }
    return root;
  }

  function replace(root: string, file: string, before: string, after: string): void {
    const source = readFileSync(join(root, file), "utf8");
    expect(source).toContain(before);
    write(root, file, source.replaceAll(before, after));
  }

  it("keeps literal search targets and the authored page around the generated inventory", () => {
    const catalogue = renderHttpEndpointCatalogue(ROOT);
    expect(catalogue).toBe(readFileSync(join(ROOT, HTTP_ENDPOINTS_PATH), "utf8"));
    for (const address of [
      "GET /healthz", "HEAD /healthz", "GET /", "HEAD /", "GET /items/field-notes", "HEAD /items/field-notes",
      "GET /admin", "HEAD /admin", "GET /subscribe", "HEAD /subscribe", "GET /admin/communications", "HEAD /admin/communications",
      "POST /api/actions/<operation>", "POST /api/actions/v1/<operation>", "POST /api/webhooks/<provider>", "/api/cron/subscription-sweep", "/api/actions/operator.hold",
      "/api/actions/offer.validate", "/api/actions/tracking.read", "GET /api/bff/admin/platform/pipeline",
    ]) {
      expect(catalogue).toContain(`\`${address}\``);
    }
    expect(catalogue).toMatch(/\| `HEAD \/account` \| Identity:[^\n]+referenceIdentityPolicy\.ts[^\n]+<br>Subscription:[^\n]+subscriptionProfile\.ts/u);
    expect(catalogue).toContain("Requires host registration, cron bearer authorization and `COMMERCE_SUBSCRIPTION_SWEEP_ENABLED` before sweep work");
    expect(catalogue).toMatch(/\| `GET \/` \| Redirect [^\n]+fixture-mode\.ts[^\n]+fixture-host\.test\.ts/u);
    expect(catalogue).toMatch(/\| `GET \/api\/fixtures\/observer` [^\n]+fixture-mode\.ts[^\n]+fixture-states\.ts/u);
    expect(catalogue).toMatch(/\| `POST \/api\/actions\/<operation>` [^\n]+store-operations\.ts[^\n]+store-operations\.test\.ts/u);
    for (const method of ["GET", "HEAD"]) {
      expect(catalogue).toContain(`| \`${method} /<page>\` | Serve pages`);
      expect(catalogue).toContain(`| \`${method} /_owned-client/<asset>\` | Serve assets`);
    }
    expect(catalogue).toMatch(/\| `GET \/<page>` [^\n]+host\.client\.paths[^\n]+server\.ts[^\n]+client-unit\.mjs[^\n]+client-builds\.ts[^\n]+extract\.test\.ts/u);
    expect(catalogue).toMatch(/\| `GET \/_owned-client\/<asset>` [^\n]+host\.client[^\n]+extract\.test\.ts/u);
  });

  it("requires a purpose note when a declaration changes", () => {
    const root = catalogueFixture();
    replace(root, "examples/neutral-store/shared/operation-types.ts", "['operator.hold',", "['operator.holdNew',");
    expect(() => renderHttpEndpointCatalogue(root)).toThrow("Missing or duplicate HTTP catalogue entry: operator.holdNew");
  });

  it.each([
    [staticHost, 'pathname === "/healthz"', 'pathname === "/ready"', "Public reference capability runtime-health disagrees"],
    [staticHost, 'request.method === "HEAD"', 'request.method === "POST"', "Public reference capability reference-catalog disagrees"],
    [siteManifest, '"/items/field-notes"', '"/items/handbook"', "Public reference capability reference-catalog disagrees"],
    [starterHost, "url.pathname === '/api/config' && request.method === 'GET'",
      "request.method === 'POST' && url.pathname === '/api/config-v2'", "Missing or duplicate HTTP catalogue entry: POST /api/config-v2"],
    [referenceHost, 'req.method !== "GET"', 'req.method !== "POST"', "operations paths, method predicate or Allow disagree"],
    [referenceHost, 'sendMethodNotAllowed(decorated, ["GET"])', 'sendMethodNotAllowed(decorated, ["POST"])', "operations paths, method predicate or Allow disagree"],
    [referenceHost, 'pathname === "/api/bff/admin/platform/alerts"', 'pathname === "/api/bff/admin/platform/health"', "operations paths, method predicate or Allow disagree"],
    [referenceHost, "identity && IDENTITY_PAGES.has(pathname)", "identity && SUBSCRIPTION_PAGES.has(pathname)", "Missing HTTP catalogue mount for IDENTITY_PAGES"],
    [starterHost, "startsWith('/api/actions/')", "startsWith('/api/commands/')", "starter action prefix, dispatch slice or method disagree"],
    [starterHost, "slice(storefrontV1Root.length)", "slice(1)", "starter action prefix, dispatch slice or method disagree"],
    ["examples/neutral-store/shared/action-path.ts", "actionsRoot + 'v1/'", "actionsRoot + 'v2/'", "starter action prefix, dispatch slice or method disagree"],
    [starterHost, "slice('/api/actions/'.length)", "slice('/api/commands/'.length)", "starter action prefix, dispatch slice or method disagree"],
    [starterHost, "clientForPath(unit, path);", "'managed';", "Missing HTTP catalogue browser method guard or client selection"],
    [starterClientBuilds, "clientServes(unit, path) || (unit && matchesClientPrefix(path, ownedAssetPrefix))",
      "clientServes(unit, path)", "Missing HTTP catalogue browser method guard or client selection"],
    [starterClientUnit, "unit?.paths === 'all' || Boolean(unit?.paths.some(prefix => matchesClientPrefix(path, prefix)))",
      "unit?.paths === 'all'", "Missing HTTP catalogue browser method guard or client selection"],
    [starterClientUnit, "export function clientServes(unit, path)", "export function renamedClientServes(unit, path)",
      "Missing HTTP catalogue browser method guard or client selection"],
    [starterClientUnit, "clean === prefix || clean.startsWith(prefix + '/')", "clean === prefix",
      "Missing HTTP catalogue browser method guard or client selection"],
    [starterClientUnit, "'/account', '/konto'", "'/account', '/konto', '/configure'",
      "Missing HTTP catalogue browser method guard or client selection"],
    [starterFixtureStates, "`${prefix}observer`", "`${prefix}ledger`", "Missing or duplicate HTTP catalogue entry: GET /api/fixtures/ledger"],
    [starterFixture, "url.pathname === fixtureObserverAddress", "url.pathname === replacementAddress", "Stale HTTP catalogue notes: GET /api/fixtures/observer"],
  ])("detects source drift in %s", (file, before, after, diagnostic) => {
    const root = catalogueFixture();
    replace(root, file, before, after);
    expect(() => renderHttpEndpointCatalogue(root)).toThrow(diagnostic);
  });

  it("uses changed public routes when the manifests and the static host agree", () => {
    const root = catalogueFixture();
    replace(root, staticHost, 'pathname === "/healthz"', 'pathname === "/ready"');
    replace(root, capabilityManifest, '"/healthz"', '"/ready"');
    for (const manifest of [capabilityManifest, siteManifest]) replace(root, manifest, '"/items/field-notes"', '"/items/handbook"');
    const catalogue = renderHttpEndpointCatalogue(root);
    expect(catalogue).toContain("| `GET /ready` |");
    expect(catalogue).toContain("| `HEAD /items/handbook` |");
    expect(catalogue).not.toContain("| `GET /healthz` |");
  });

  it("keeps the surviving profile when a shared page leaves one mount", () => {
    const root = catalogueFixture();
    replace(root, identityPolicy, '"/account",', '"/profile",');
    const catalogue = renderHttpEndpointCatalogue(root);
    expect(catalogue).toMatch(/\| `HEAD \/profile` \| Identity:[^\n]+referenceIdentityPolicy\.ts/u);
    expect(catalogue).toMatch(/\| `HEAD \/account` \| Subscription:[^\n]+subscriptionProfile\.ts/u);
  });

  it("derives the communications page path and method independently", () => {
    const root = catalogueFixture();
    replace(root, communications, 'page:"/admin/communications"', 'page:"/admin/inbox"');
    replace(root, referenceHost, '["GET","HEAD"].includes(request.method', '["GET"].includes(request.method');
    const catalogue = renderHttpEndpointCatalogue(root);
    expect(catalogue).toMatch(/\| `GET \/admin\/inbox` \| Communications:[^\n]+communications\.ts/u);
    expect(catalogue).not.toContain("`HEAD /admin/inbox`");
    expect(catalogue).toContain("`HEAD /subscribe`");
  });

  it("lists separate BFF methods when profiles share a path and purpose", () => {
    const root = catalogueFixture();
    replace(root, identityPolicy, '["/api/bff/customers/me", "GET"]', '["/api/bff/customers/me", "POST"]');
    const catalogue = renderHttpEndpointCatalogue(root);
    expect(catalogue).toMatch(/\| `GET \/api\/bff\/customers\/me` \| Read the current customer identity \| Subscription[^\n]+ \|/u);
    expect(catalogue).toMatch(/\| `POST \/api\/bff\/customers\/me` \| Read the current customer identity \| Identity[^\n]+ \|/u);
  });

  it("uses changed operations methods when the predicate and Allow agree", () => {
    const root = catalogueFixture();
    replace(root, referenceHost, 'req.method !== "GET"', 'req.method !== "POST"');
    replace(root, referenceHost, 'sendMethodNotAllowed(decorated, ["GET"])', 'sendMethodNotAllowed(decorated, ["POST"])');
    expect(renderHttpEndpointCatalogue(root)).toContain("`POST /api/bff/admin/platform/pipeline`");
  });

  it("uses the host prefix for every managed and store-owned action", () => {
    const root = catalogueFixture();
    const original = renderHttpEndpointCatalogue(root);
    replace(root, starterHost, "'/api/actions/'", "'/api/commands/'");
    expect(() => renderHttpEndpointCatalogue(root)).toThrow("starter action prefix, dispatch slice or method disagree");
    replace(root, "examples/neutral-store/shared/action-path.ts", "'/api/actions/'", "'/api/commands/'");
    const catalogue = renderHttpEndpointCatalogue(root);
    expect(catalogue).toEqual(original.replaceAll("/api/actions/", "/api/commands/"));
    expect(catalogue).toContain("`/api/commands/operator.returnDecideStock`");
    expect(catalogue).toContain("`POST /api/commands/<operation>`");
    expect(catalogue).toContain("`POST /api/commands/v1/<operation>`");
    expect(catalogue).not.toMatch(/^\| `(?:POST )?\/api\/actions\//mu);
  });

  it("derives action and webhook verbs from their separate server guards", () => {
    const root = catalogueFixture();
    replace(root, starterHost, "if (request.method !== 'POST') { sendJson", "if (request.method !== 'PATCH') { sendJson");
    let catalogue = renderHttpEndpointCatalogue(root);
    expect(catalogue).toContain("| PATCH path |");
    expect(catalogue).toContain("`PATCH /api/actions/<operation>`");
    expect(catalogue).toContain("`POST /api/webhooks/<provider>`");

    replace(root, starterHost, "if (request.method !== 'POST') {\n", "if (request.method !== 'PUT') {\n");
    catalogue = renderHttpEndpointCatalogue(root);
    expect(catalogue).toContain("`PUT /api/webhooks/{provider}`");
    expect(catalogue).toContain("`PUT /api/webhooks/<provider>`");
  });

  it("derives the adopter page and asset methods from the non-API gate", () => {
    const root = catalogueFixture();
    replace(root, starterHost, "request.method !== 'GET' && request.method !== 'HEAD'", "request.method !== 'GET' && request.method !== 'POST'");
    const catalogue = renderHttpEndpointCatalogue(root);
    expect(catalogue).toContain("| `POST /<page>` |");
    expect(catalogue).toContain("| `POST /_owned-client/<asset>` |");
    expect(catalogue).not.toContain("`HEAD /<page>`");
    expect(catalogue).not.toContain("`HEAD /_owned-client/<asset>`");
    expect(catalogue).toContain("| `GET /api/config` |");
  });

  it("tracks a provider entrypoint rename even when its neutral row is unchanged", () => {
    const root = catalogueFixture();
    const catalogue = renderHttpEndpointCatalogue(root);
    renameSync(join(root, adapterTracking), join(root, "api/cron/replacement-tracking.ts"));
    const renamed = renderHttpEndpointCatalogue(root);
    expect(renamed).not.toBe(catalogue);
    const digest = /sha256-[a-f0-9]{64}/u;
    expect(renamed.replace(digest, "")).toBe(catalogue.replace(digest, ""));
  });

  it("derives provider cron guards from the delegated job and the managed sweep", () => {
    const root = catalogueFixture();
    replace(root, adapterTrackingOwner, 'req.method !== "GET" && req.method !== "POST"', 'req.method !== "PATCH"');
    replace(root, adapterReconciliation, "return runManagedSweepCron({", 'return runManagedSweepCron({ allowedMethods: ["POST"],');
    const catalogue = renderHttpEndpointCatalogue(root);
    expect(catalogue).toContain("| Refresh carrier shipment tracking | PATCH |");
    expect(catalogue).toContain("| Reconcile email delivery state with its transport | POST |");
    replace(root, adapterTrackingOwner, 'req.method !== "PATCH"', "false");
    expect(() => renderHttpEndpointCatalogue(root)).toThrow(`Missing HTTP catalogue method guard in ${adapterTrackingOwner}`);
  });

  it.each([
    ["}>({", '}>({ allowedMethods: ["POST"],', 'allowedMethods: ["POST"]'],
    ["}>({\n    req,", '}>({\n    req, "allowedMethods": [\n      "POST",\n    ],', '"allowedMethods": [\n      "POST",\n    ]'],
  ])("derives managed sweep overrides from generic calls starting with %j", (before, after, literal) => {
    const root = catalogueFixture();
    replace(root, paymentReconciliation, before, after);
    const catalogue = renderHttpEndpointCatalogue(root);
    expect(catalogue).toContain("| `/api/cron/payment-provider-reconciliation` | POST |");
    expect(catalogue).toContain("| `/api/cron/subscription-sweep` | GET, POST |");
    replace(root, paymentReconciliation, literal, "allowedMethods: acceptedMethods");
    expect(() => renderHttpEndpointCatalogue(root)).toThrow(`Missing or unsupported HTTP catalogue managed sweep method list in ${paymentReconciliation}`);
  });

  it("keeps the default method list when a nested callback result spreads method data", () => {
    const root = catalogueFixture();
    replace(root, paymentReconciliation, "body: { ok: true, skipped: true",
      'body: { ...{ allowedMethods: ["POST"] }, ok: true, skipped: true');
    expect(renderHttpEndpointCatalogue(root)).toContain("| `/api/cron/payment-provider-reconciliation` | GET, POST |");
  });

  it.each([
    "req, ...methodOptions,",
    "req,\n      ...methodOptions,",
    'req, ["allowed" + "Methods"]: ["POST"],',
    'req, "__proto__": methodOptions,',
    'req, get allowedMethods() { return ["POST"]; },',
    'req, allowedMethods: ["POST"], allowedMethods: ["GET"],',
  ])("rejects unsupported managed sweep options %s", (entry) => {
    const root = catalogueFixture();
    replace(root, paymentReconciliation, "  return runManagedSweepCron<",
      '  const methodOptions = { allowedMethods: ["POST"] as const };\n  return runManagedSweepCron<');
    replace(root, paymentReconciliation, "}>({\n    req,", `}>({\n    ${entry}`);
    expect(() => renderHttpEndpointCatalogue(root)).toThrow(`Missing or unsupported HTTP catalogue managed sweep method list in ${paymentReconciliation}`);
  });

  it("refuses drift in the shared managed sweep admission predicate", () => {
    const root = catalogueFixture();
    replace(root, managedSweep, "!options.req.method || !allowedMethods.includes", "!options.req.method && !allowedMethods.includes");
    expect(() => renderHttpEndpointCatalogue(root)).toThrow(`Missing HTTP catalogue managed sweep default or guard in ${managedSweep}`);
  });

  it.each([
    [adapterWebhook, 'req.method === "OPTIONS"', 'req.method === "GET"', "GET early response at entrypoint · OPTIONS early response in handler"],
    [adapterWebhookOwner, 'request.method === "OPTIONS"', 'request.method === "GET"', "OPTIONS early response at entrypoint · GET early response in handler"],
  ])("reads the webhook early-return method in %s separately from signed delivery", (file, before, after, methods) => {
    const root = catalogueFixture();
    replace(root, file, before, after);
    expect(renderHttpEndpointCatalogue(root)).toContain(`| Receive delivery events from an email transport | POST witnessed for delivery · ${methods} |`);
  });

  it("derives standalone methods and requires a note for a renamed neutral entrypoint", () => {
    const root = catalogueFixture();
    replace(root, unsubscribe, 'req.method !== "GET" && req.method !== "POST"', 'req.method !== "POST"');
    replace(root, managedSweep, 'options.allowedMethods ?? ["GET", "POST"]', 'options.allowedMethods ?? ["POST"]');
    const catalogue = renderHttpEndpointCatalogue(root);
    expect(catalogue).toContain("| `/api/unsubscribe` | POST |");
    expect(catalogue).toContain("| `/api/cron/subscription-sweep` | POST |");
    expect(catalogue).toContain("| `/api/cron/payment-provider-reconciliation` | POST |");
    expect(catalogue).toContain("| Reconcile email delivery state with its transport | POST |");
    renameSync(join(root, unsubscribe), join(root, "api/opt-out.ts"));
    expect(() => renderHttpEndpointCatalogue(root)).toThrow("Stale HTTP catalogue notes: /api/unsubscribe");
  });
});
