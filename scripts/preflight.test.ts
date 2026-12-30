import { execFileSync, spawn, spawnSync, type ChildProcess, type SpawnOptions, type SpawnSyncOptions } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync, cpSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { env as processEnvironment } from "node:process";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("node:child_process", async (original) => {
  const actual = await original<typeof import("node:child_process")>();
  return { ...actual, execFileSync: vi.fn(actual.execFileSync), spawn: vi.fn(actual.spawn), spawnSync: vi.fn(actual.spawnSync) };
});

import {
  AFFECTED_MAX_ESTIMATED_WALL_MS, AFFECTED_MAX_FILES, AFFECTED_MAX_POSTGRES_FILES, CLIENT_SECRET_BOUNDARY_TRIGGER, CORE_SMOKE_TSCONFIG, GUIDE_TRIGGER, MIGRATION_MANIFEST_TRIGGER, REPOSITORY_INVARIANT_TESTS, ROOT_TYPECHECK_PROJECTS, SITE_ROUTES_TRIGGER,
  addedLines, affectedTestCandidates, areaGuardTests, checkMigrationManifestAndInventory, coreSmokeTypecheckTrigger, estimateHostedTestCost, extractFailedVitestFiles, formatCheckLine, formatFailureDigest, hostedTestsVerdict, inventoryClosureDigest, isTestEntry, isTestFile, missingFragments, narrowAffectedRootFiles, nearDates,
  parseNameStatus, main, neutralityVerdict, releasedPackageSource, removedLines, selectTypecheckProjects, selectiveTypecheck, separateTestFiles, shortExpiries, skipMarkers, skippedCases,
  sqlTreeChanges, testChangeCheck, testDiscoveryVerdict, testRemovals, vitestFiles, type AddedLine, type Change,
} from "./preflight.ts";
import {
  assertCarrierBuildOutputs, assertCarrierToolchain, assertLockedInstall, carrierPlan, readReportOwners, runUnselectedBuild,
} from "./agent-review-landing.mjs";
import { MATURITY_REFERENCE, generatedCarrier, ownerOutputCarrier, runDerivedOutputGenerators, syncMaturityReference } from "./agent-review-generators.mjs";
import { localFixtureEnvironment } from "./fixtures/landing-test-environment.ts";
import * as toolchain from "./local-toolchain.mjs";
import { runBounded } from "./preflight/exec.ts";
import { HOSTED_TESTS_LOG_PATH, formatHostedFailureNotes } from "./preflight/checks.ts";
import {
  CACHED_STATIC_STAGES,
  computeStaticCacheKey,
  readStaticStageCache,
  resolveStaticCacheContext,
  withStaticStageCache,
} from "./preflight/static-cache.ts";

type FakeSpawnResult = { status: number | null; stdout?: string; stderr?: string; error?: NodeJS.ErrnoException };
function mockChildProcesses(handler: (bin: string, args: readonly string[] | undefined, options: SpawnSyncOptions | SpawnOptions | undefined) => FakeSpawnResult): void {
  vi.mocked(spawnSync).mockImplementation(((bin: string, args?: readonly string[], options?: SpawnSyncOptions) => {
    const res = handler(bin, args, options);
    return { pid: 0, output: [], signal: null, status: res.status, stdout: res.stdout ?? "", stderr: res.stderr ?? "", error: res.error };
  }) as typeof spawnSync);
  vi.mocked(spawn).mockImplementation(((bin: string, args?: readonly string[], options?: SpawnOptions) => {
    const res = handler(bin, args, options);
    const child = new EventEmitter() as ChildProcess;
    const stdout = new EventEmitter();
    const stderr = new EventEmitter();
    (child as unknown as { stdout: EventEmitter; stderr: EventEmitter; kill: () => boolean }).stdout = stdout;
    (child as unknown as { stdout: EventEmitter; stderr: EventEmitter; kill: () => boolean }).stderr = stderr;
    (child as unknown as { stdout: EventEmitter; stderr: EventEmitter; kill: () => boolean }).kill = () => true;
    queueMicrotask(() => {
      const version = res.status === 0 && res.stdout === "" && args?.at(-1) === "--version"
        ? JSON.parse(readFileSync("package.json", "utf8")).packageManager.slice("npm@".length)
        : res.stdout;
      if (version) stdout.emit("data", version);
      if (res.stderr) stderr.emit("data", res.stderr);
      if (res.error) child.emit("error", res.error);
      else child.emit("close", res.status);
    });
    return child;
  }) as typeof spawn);
}

afterEach(() => {
  vi.mocked(execFileSync).mockReset();
  vi.mocked(spawn).mockReset();
  vi.mocked(spawnSync).mockReset();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const changed = (...paths: string[]): Change[] => paths.map((path) => ({ path, deleted: false }));
const line = (text: string): AddedLine[] => [{ path: "scripts/example.test.ts", line: 7, text }];
// An injected clock; the window is measured from it, never from the real clock.
const now = new Date("2040-01-01T00:00:00Z");

describe("carrier guards on Git fixtures", () => {
  let git: (...args: string[]) => string, root: string;
  const tracked = "packages/platform/dist/fixture-tracked.txt";
  const readme = "README.md";
  const bytes = "Committed fixture bytes\n";
  const path = (file: string) => join(root, file);
  const snapshot = () => ({
    tracked: git("ls-files", "-z").split("\0").filter(Boolean).map(file => [file, readFileSync(path(file))]),
    index: readFileSync(path(".git/index")),
  });

  beforeEach(async () => {
    const childProcess = await vi.importActual<typeof import("node:child_process")>("node:child_process");
    root = mkdtempSync(join(tmpdir(), "openlup-carrier-guard-"));
    const env = localFixtureEnvironment();
    git = (...args) => childProcess.execFileSync("git", args, { cwd: root, env, encoding: "utf8" }).trim();
    git("init", "-q");
    writeFileSync(path(".gitignore"), "dist/\nnode_modules/\n");
    mkdirSync(path("packages/platform/dist"), { recursive: true });
    writeFileSync(path(tracked), bytes);
    writeFileSync(path(readme), bytes);
    git("add", "--", ".gitignore", readme);
    git("add", "-f", "--", tracked);
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgSign=false", "commit", "-qm", "Track a build output");
  });
  afterEach(() => { if (root) rmSync(root, { recursive: true, force: true }); });

  it("refuses a tracked dist file with its exact path and index remedy", async () => {
    const before = snapshot();
    await expect(assertCarrierBuildOutputs(root, ["packages/platform"]))
      .rejects.toThrow(`carrier build would overwrite or remove tracked path ${tracked}; remove it from the index with git rm --cached -- <path>`);
    expect(snapshot()).toEqual(before);
  });

  it("refuses a mismatched installed dependency with the npm ci remedy", () => {
    const locked = { "node_modules/zod": { version: "4.0.0" } };
    writeFileSync(path("package-lock.json"), JSON.stringify({ packages: locked }));
    git("add", "--", "package-lock.json");
    mkdirSync(path("node_modules"));
    writeFileSync(path("node_modules/.package-lock.json"), JSON.stringify({ packages: { "node_modules/zod": { version: "3.0.0" } } }));
    const before = snapshot();
    const committed = JSON.parse(readFileSync(path("package-lock.json"), "utf8"));
    expect(() => assertLockedInstall(root, committed.packages))
      .toThrow("carrier build: installed npm tree does not match package-lock.json (node_modules/zod); run npm ci in this checkout");
    expect(snapshot()).toEqual(before);
  });

  it.each(["unstaged", "staged"])("refuses an unselected build with a %s tracked change", async change => {
    const before = snapshot();
    let planted: ReturnType<typeof snapshot> | undefined;
    await expect(runUnselectedBuild(root, "@openlup/core", new Set(), () => {
      writeFileSync(path(readme), "Fixture build side effect.\n");
      if (change === "staged") {
        git("add", "--", readme);
        writeFileSync(path(readme), bytes);
      }
      planted = snapshot();
    })).rejects.toThrow(`landing: unselected build @openlup/core changed tracked paths: ${readme}`);
    expect(planted).toBeDefined();
    expect(snapshot()).toEqual(planted);
    const after = snapshot();
    if (change === "staged") {
      expect(after.tracked).toEqual(before.tracked);
      expect(after.index).not.toEqual(before.index);
    } else {
      expect(after.tracked).not.toEqual(before.tracked);
      expect(after.index).toEqual(before.index);
    }
  });
});

it.each([undefined, "npm-cli.js"])("refuses landing carrier checks with npm_execpath %s", npmCli => {
  vi.stubEnv("npm_execpath", npmCli);
  expect(() => assertCarrierToolchain(process.cwd())).toThrow("run through npm run landing:merge");
});

it.each([
  { path: "README.md", builds: [], reports: [], settings: false },
  { path: "packages/outbox/src/index.ts", builds: ["core", "outbox"], reports: ["outbox"], settings: false },
  { path: "packages/platform/api/portability.api.md", builds: ["core", "platform"], reports: ["platform"], settings: true },
  { path: "packages/platform/src/inventory/settings-data.json", builds: ["core", "platform"], reports: [], settings: true },
  { path: "packages/platform/settings-catalog.json", builds: ["core", "platform"], reports: [], settings: true },
  { path: "packages/platform/settings-refusals.json", builds: ["core", "platform"], reports: [], settings: true },
  { path: "packages/core/docs/guide/how-to/operate/settings-catalogue.md", builds: ["core", "platform"], reports: [], settings: true },
  { path: "packages/core/package.json", builds: ["core", "outbox", "platform"], reports: ["core", "outbox", "platform"], settings: true },
  { path: "package-lock.json", builds: ["core", "outbox", "platform"], reports: ["core", "outbox", "platform"], settings: true },
])("selects the dependency closure and check owners for $path", ({ path, builds, reports, settings }) => {
  const plan = carrierPlan(readReportOwners(process.cwd()), [path]);
  expect(plan.builds.map(({ name }) => name)).toEqual(builds.map(name => `@openlup/${name}`));
  expect(plan.reports.map(({ name }) => name)).toEqual(reports.map(name => `@openlup/${name}`));
  expect(plan.settings).toBe(settings);
});

it.each([
  { path: "packages/core/docs/guide/reference/maturity.md", maturity: true },
  { path: "packages/platform/api/portability.api.md", maturity: true },
  { path: "packages/outbox/api/index.api.md", maturity: true },
  { path: "packages/core/scripts/documentation-contract.ts", maturity: true },
  { path: "packages/core/release-gates.json", maturity: true },
  { path: "README.md", maturity: false },
  { path: "packages/platform/settings-catalog.json", maturity: false },
  { path: "packages/core/docs/guide/how-to/operate/settings-catalogue.md", maturity: false },
])("refreshes the maturity reference when $path changes: $maturity", ({ path, maturity }) => {
  expect(carrierPlan(readReportOwners(process.cwd()), [path]).maturity).toBe(maturity);
});

it("registers the maturity reference as a derived output that its owner reproduces byte for byte", () => {
  expect(MATURITY_REFERENCE).toBe("packages/core/docs/guide/reference/maturity.md");
  expect(generatedCarrier(MATURITY_REFERENCE)).toBe(true);
  expect(ownerOutputCarrier(MATURITY_REFERENCE)).toBe(true);
  // The committed page equals what the registered owner regenerates from the committed reports.
  expect(syncMaturityReference(process.cwd())).toBe(readFileSync(join(process.cwd(), MATURITY_REFERENCE), "utf8"));
  const stale = readFileSync(join(process.cwd(), MATURITY_REFERENCE), "utf8").replace(/(<!-- generated:maturity-symbols:core -->\n)[^\n]*\n/u, "$1stale\n");
  const root = mkdtempSync(join(tmpdir(), "maturity-reference-"));
  try {
    for (const path of ["packages/core/release-gates.json", "packages/outbox/release-gates.json", "packages/platform/release-gates.json"]) {
      mkdirSync(join(root, path, ".."), { recursive: true });
      writeFileSync(join(root, path), readFileSync(join(process.cwd(), path)));
    }
    // A stale region in a candidate tree is rewritten from that tree's reports, by the owner of the running tree.
    for (const dir of ["packages/core/api", "packages/outbox/api", "packages/platform/api"]) {
      cpSync(join(process.cwd(), dir), join(root, dir), { recursive: true });
    }
    for (const path of ["packages/core/package.json", "packages/core/scripts", "packages/ui/smoke"]) {
      cpSync(join(process.cwd(), path), join(root, path), { recursive: true });
    }
    mkdirSync(join(root, "packages/core/docs/guide/reference"), { recursive: true });
    writeFileSync(join(root, MATURITY_REFERENCE), stale);
    expect(syncMaturityReference(root, process.cwd())).toBe(readFileSync(join(process.cwd(), MATURITY_REFERENCE), "utf8"));
    // A conflict marker outside a region is authored work, which the owner refuses to overwrite.
    writeFileSync(join(root, MATURITY_REFERENCE), `<<<<<<< ours\n${stale}=======\ntheirs\n>>>>>>> theirs\n`);
    expect(() => syncMaturityReference(root, process.cwd())).toThrow(`landing: authored conflicts remain: ${MATURITY_REFERENCE}`);
  } finally { rmSync(root, { recursive: true, force: true }); }
}, 60_000);

it("refuses to derive the maturity reference from a candidate whose name scanner differs from main's", () => {
  // The contract executes the scanner it finds under the candidate's root, so those bytes must be main's.
  const scanner = "packages/ui/smoke/neutrality.ts";
  const catalogue = "config/openlup-publication-catalog.json";
  const read = (path: string) => readFileSync(join(process.cwd(), path), "utf8");
  const trusted = { "config/openlup-packages.json": read("config/openlup-packages.json"), [scanner]: read(scanner) };
  const root = mkdtempSync(join(tmpdir(), "maturity-scanner-"));
  const source = mkdtempSync(join(tmpdir(), "maturity-owner-"));
  try {
    mkdirSync(join(root, "config"), { recursive: true });
    mkdirSync(join(root, "packages/ui/smoke"), { recursive: true });
    mkdirSync(join(source, "scripts"), { recursive: true });
    writeFileSync(join(source, "scripts/build-packages-incremental.mjs"), "");
    writeFileSync(join(root, catalogue), read(catalogue));
    const derive = () => runDerivedOutputGenerators(root, source, process.cwd(), [MATURITY_REFERENCE], trusted);
    writeFileSync(join(root, scanner), `${read(scanner)}\n// edited by the candidate\n`);
    expect(derive).toThrow(`derived: changed generator ${scanner}`);
    // Control: the same bytes pass the refusal and stop later, at the owner that this fixture does not provide.
    writeFileSync(join(root, scanner), read(scanner));
    expect(derive).toThrow(/^(?!derived: changed generator)/u);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(source, { recursive: true, force: true });
  }
});

describe("fast preflight", () => {
  const npmCli = join(process.cwd(), "fixture-npm-cli.js");
  const npm = `${process.execPath} ${npmCli}`;
  const carrierNpmRun = (args: readonly string[] | undefined) =>
    args?.[0] === npmCli && args[1] === "run" && ["build", "api:check"].includes(args[2]);
  const clean = { dirty: false, offline: false, warnings: false, failures: [], exit: 0 };
  beforeEach(() => { vi.stubEnv("npm_execpath", npmCli); });

  it.each([undefined, "npm-cli.js"])("gives the npm invocation guidance when npm_execpath is %s", async (cli) => {
    vi.stubEnv("npm_execpath", cli);
    const head = "a".repeat(40);
    const calls: string[] = [];
    mockChildProcesses((bin, args) => {
      const call = `${bin} ${args?.join(" ")}`;
      calls.push(call);
      return { status: 0, stdout: call === "git rev-parse --show-toplevel" ? process.cwd() : head };
    });
    const log = vi.spyOn(console, "log").mockImplementation(() => {});

    expect(await main(now, ["--fast"])).toBe(1);
    expect(calls).toEqual(["git rev-parse --show-toplevel", "git rev-parse HEAD"]);
    expect(log.mock.calls[0]?.[0]).toBe("FAIL toolchain: carrier build requires npm's CLI path; run through npm run preflight -- --fast");
    expect(JSON.parse(log.mock.calls.at(-1)?.[0])).toEqual({ preflight: "fast", result: "fail", head, failed: ["toolchain"] });
  });

  it.each([
    { ...clean, name: "clean" },
    { name: "clean with Git stderr warnings", dirty: false, offline: false, warnings: true, failures: [], exit: 0 },
    { name: "dirty with a failed fetch", dirty: true, offline: true, warnings: false, failures: ["clean"], exit: 1 },
    { name: "multiple failures", dirty: false, offline: false, warnings: false, failures: ["merge-clean", "neutrality", "publication", "dco"], exit: 1 },
  ])("reports every check and ends with JSON for a $name fixture", async ({ dirty, offline, warnings, failures, exit }) => {
    const pins = toolchain.readToolchainPins(process.cwd());
    const [nodeMajor, nodeMinor, nodePatch] = process.versions.node.split(".").map(Number);
    const [npmMajor, npmMinor, npmPatch] = pins.npm.slice("npm@".length).split(".").map(Number);
    const npmVersion = `${npmMajor}.${npmMinor + 1}.${npmPatch + 1}`;
    vi.spyOn(toolchain, "readToolchainPins").mockReturnValue({ ...pins, node: `${nodeMajor}.${nodeMinor + 1}.${nodePatch + 1}` });
    const head = "a".repeat(40), fork = "b".repeat(40), upstream = "c".repeat(40);
    const increase = '"scripts/example.ts": brand increased 0 -> 1';
    const conflict = "CONFLICT (content): Merge conflict in example.ts";
    const mismatch = "example.ts: missing from the publication inventory";
    const closing = "the tree is not the inventory the manifest describes.";
    const expected = [
      "git rev-parse --show-toplevel",
      "git rev-parse HEAD",
      "git fetch origin main",
      "git status --porcelain --untracked-files=all",
      "git merge-tree --write-tree origin/main HEAD",
      "git merge-base HEAD origin/main",
      `${process.execPath} scripts/public-ci-neutrality.mjs --base-commit ${fork}`,
      `${process.execPath} --experimental-strip-types packages/ui/smoke/neutrality.ts`,
      "npx --no -- ast-grep scan --error=no-suppress-all --error=unused-suppression",
      `${process.execPath} scripts/ast-grep/check-filewide-ignore.mjs`,
      "npx --no -- ast-grep test --skip-snapshot-tests",
      `${npm} --version`,
      `${npm} run oss:published-tree -- --self-check --docs-base ${fork}`,
      `git diff --name-status --no-renames -z ${fork} HEAD`,
      "gitleaks version",
      "git rev-parse origin/main",
    ];
    const calls: string[] = [];
    const outputs = new Map([
      [expected[0], process.cwd()], [expected[1], head], [expected[3], dirty ? "?? local.txt\n" : ""],
      [expected[4], conflict], [expected[5], fork], [expected[6], increase],
      [expected[11], `${npmVersion}\n`], [expected[12], `${mismatch}\n${closing}`], [expected[15], upstream],
    ]);
    mockChildProcesses((bin, args, options) => {
      const call = `${bin} ${(args ?? []).join(" ")}`;
      calls.push(call);
      if (bin === "git") expect(processEnvironment.GIT_OPTIONAL_LOCKS).toBe("0");
      if (bin === "npx") {
        expect(options?.env).toMatchObject({ npm_config_offline: "true", npm_config_update_notifier: "false" });
      }
      if (bin === "gitleaks") {
        return { status: null, stdout: "", stderr: "", error: Object.assign(new Error("missing"), { code: "ENOENT" }) };
      }
      const status = Number((call === expected[2] && offline)
        || (call === expected[4] && failures.includes("merge-clean"))
        || (call === expected[6] && failures.includes("neutrality"))
        || (call === expected[12] && failures.includes("publication")));
      const stderr = warnings && [expected[0], expected[1], expected[3], expected[5], expected[13], expected[15]].includes(call)
        ? "warning: fixture Git warning\n" : "";
      return { status, stdout: outputs.get(call) ?? "", stderr };
    });
    const signed = "change\n\nSigned-off-by: Test Fixture <fixture@example.invalid>";
    const message = failures.includes("dco") ? "unsigned commit" : signed;
    vi.mocked(execFileSync).mockReturnValue(`${head}\x1f${fork}\x1f${message}\0${upstream}\x1f${head} ${fork}\x1f${signed}\0`);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const stderr = vi.spyOn(console, "error").mockImplementation(() => {});

    expect(await main(now, ["--fast"])).toBe(exit);
    expect([...calls].sort()).toEqual([...expected].sort());
    expect(execFileSync).toHaveBeenCalledWith("git", expect.arrayContaining([`${upstream}..${head}`]), expect.anything());
    const lines = log.mock.calls.map(([value]) => String(value));
    expect(JSON.parse(lines.pop()!)).toEqual({ preflight: "fast", result: exit === 0 ? "pass" : "fail", head, failed: failures });
    const reasons: Record<string, string> = {
      clean: "worktree has uncommitted changes. Commit or remove them.",
      "merge-clean": conflict,
      neutrality: "1 neutrality count increase(s) against the fork point; the required self-check job refuses them",
      publication: closing,
      dco: `missing Signed-off-by on ${head.slice(0, 12)}`,
    };
    const skipLines: Record<string, string> = {
      fragments: "fragments: skip no released package source changed",
      "settings-candidates": "settings-candidates: skip no packages/platform/src/**/*.ts files changed",
      "test dates": "test dates: skip no new or changed test files",
      "test expiries": "test expiries: skip no new or changed test files",
      "test skips": "test skips: skip no new or changed test files",
      "test removals": "test removals: skip no new, changed or deleted test files",
      gitleaks: "gitleaks: skip gitleaks is not on PATH; the required gitleaks job still scans the pull request",
      "eslint-changed": "eslint-changed: skip no changed JS/TS files",
      "client-secret-boundary": "client-secret-boundary: skip no client-secret-boundary inputs changed",
      "site-routes": "site-routes: skip no site route inputs changed",
      "guide-check": "guide-check: skip no guide or rule files changed",
      carriers: `carriers: skip ${dirty ? "clean committed checkout required" : "no report or settings inputs changed"}`,
      ...(dirty ? { "migration projection": "migration projection: skip clean committed checkout required" } : {}),
      "package-manifest": "package-manifest: skip no package manifests or config/openlup-packages.json changed",
    };
    expect(lines.shift()).toContain(`PASS toolchain: carrier toolchain: Node ${process.versions.node}, npm ${npmVersion},`);
    const phases = [
      "toolchain", "clean", "merge-clean", "neutrality", "ui-neutrality", "ast-grep", "ast-grep-hygiene",
      "eslint-changed", "client-secret-boundary", "site-routes", "publication", "carriers", "migration projection",
      "fragments", "settings-candidates", "test-lines", "gitleaks", "guide-check", "package-manifest", "dco",
    ];
    const durations = phases.map((name) => `${name} \\d+\\.\\d{2} s`).join(", ");
    expect(lines.pop()).toMatch(new RegExp(`^preflight: wall time \\d+\\.\\d{2} s total; ${durations}$`, "u"));
    expect(lines.filter((line) => !line.startsWith("    ")).map((line) => line.replace(/ \(\d+ s\)$/u, "")))
      .toEqual([
        "clean", "merge-clean", "neutrality", "ui-neutrality", "ast-grep", "ast-grep-hygiene",
        "eslint-changed", "client-secret-boundary", "site-routes",
        "publication", "carriers", "migration projection",
        "fragments", "settings-candidates", "test dates", "test expiries", "test skips", "test removals", "gitleaks", "guide-check", "package-manifest", "dco",
      ].map((name) => skipLines[name] ?? `${name}: ${failures.includes(name) ? `FAIL ${reasons[name]}` : "ok"}`));
    expect(lines.filter((line) => line.startsWith("    "))).toEqual(
      failures.includes("publication") ? [conflict, increase, mismatch, closing].map((line) => `    ${line}`) : [],
    );
    expect(stderr.mock.calls).toEqual(offline ? [["preflight: git fetch origin main failed. Using local origin/main."]] : []);
  });

  it("checks merge commits for DCO and passes when HEAD equals origin/main (0 commits)", async () => {
    const head = "a".repeat(40), fork = "b".repeat(40), upstream = "c".repeat(40);
    const setupMocks = async (gitLogOutput: string, sameHead = false) => {
      mockChildProcesses((bin, args) => {
        const call = `${bin} ${(args ?? []).join(" ")}`;
        if (call === "git rev-parse --show-toplevel") return { status: 0, stdout: process.cwd(), stderr: "" };
        if (call === "git rev-parse HEAD") return { status: 0, stdout: sameHead ? upstream : head, stderr: "" };
        if (call === "git merge-base HEAD origin/main") return { status: 0, stdout: sameHead ? upstream : fork, stderr: "" };
        if (call === "git rev-parse origin/main") return { status: 0, stdout: upstream, stderr: "" };
        if (bin === "gitleaks") return { status: null, stdout: "", stderr: "", error: Object.assign(new Error("missing"), { code: "ENOENT" }) };
        return { status: 0, stdout: "", stderr: "" };
      });
      vi.mocked(execFileSync).mockReturnValue(gitLogOutput);
      const lines: string[] = [];
      vi.spyOn(console, "log").mockImplementation((value) => { lines.push(String(value)); });
      vi.spyOn(console, "error").mockImplementation(() => {});
      return { exit: await main(now, ["--fast"]), lines };
    };

    const mergeSha = "e".repeat(40);
    const signed = "change\n\nSigned-off-by: Test Fixture <fixture@example.invalid>";
    const unsignedMerge = await setupMocks(`${head}\x1f${fork}\x1f${signed}\0${mergeSha}\x1f${head} ${fork}\x1fMerge branch 'main'\0`);
    expect(unsignedMerge.exit).toBe(1);
    expect(JSON.parse(unsignedMerge.lines.at(-1)!)).toEqual({
      preflight: "fast", result: "fail", head, failed: ["dco"],
    });
    expect(unsignedMerge.lines).toContain(`dco: FAIL missing Signed-off-by on ${mergeSha.slice(0, 12)}`);

    const zeroCommits = await setupMocks("", true);
    expect(zeroCommits.exit).toBe(0);
    expect(JSON.parse(zeroCommits.lines.at(-1)!)).toEqual({
      preflight: "fast", result: "pass", head: upstream, failed: [],
    });
    expect(zeroCommits.lines).toContain("dco: ok");
  });

  it("handles OPENLUP_STACK_BASE for publication and merge-clean ancestry", async () => {
    const head = "a".repeat(40), fork = "b".repeat(40), upstream = "c".repeat(40), stackBase = "d".repeat(40);
    const runWithStackBase = async (value: string, headCode: number, mainCode: number) => {
      vi.stubEnv("OPENLUP_STACK_BASE", value);
      const calls: string[] = [];
      mockChildProcesses((bin, args) => {
        const call = `${bin} ${(args ?? []).join(" ")}`;
        calls.push(call);
        if (call === "git rev-parse --show-toplevel") return { status: 0, stdout: process.cwd(), stderr: "" };
        if (call === "git rev-parse HEAD") return { status: 0, stdout: head, stderr: "" };
        if (call === "git merge-base HEAD origin/main") return { status: 0, stdout: fork, stderr: "" };
        if (call === `git merge-base --is-ancestor ${value} HEAD`) return { status: headCode, stdout: "", stderr: "" };
        if (call === `git merge-base --is-ancestor ${value} origin/main`) return { status: mainCode, stdout: "", stderr: "" };
        if (call === "git rev-parse origin/main") return { status: 0, stdout: upstream, stderr: "" };
        if (bin === "gitleaks") return { status: null, stdout: "", stderr: "", error: Object.assign(new Error("missing"), { code: "ENOENT" }) };
        return { status: 0, stdout: "", stderr: "" };
      });
      vi.mocked(execFileSync).mockReturnValue(`${head}\x1f${fork}\x1fchange\n\nSigned-off-by: Test Fixture <fixture@example.invalid>\0`);
      const lines: string[] = [];
      vi.spyOn(console, "log").mockImplementation((value) => { lines.push(String(value)); });
      vi.spyOn(console, "error").mockImplementation(() => {});
      const exit = await main(now, ["--fast"]);
      return { exit, calls, lines };
    };

    const unlanded = await runWithStackBase(stackBase, 0, 1);
    expect(unlanded.exit).toBe(0);
    expect(unlanded.calls).toContain(`git merge-base --is-ancestor ${stackBase} HEAD`);
    expect(unlanded.calls).toContain(`git merge-base --is-ancestor ${stackBase} origin/main`);
    expect(unlanded.calls).not.toContain("git merge-tree --write-tree origin/main HEAD");
    expect(unlanded.calls).toContain(`${npm} run oss:published-tree -- --self-check`);
    expect(unlanded.calls.some((call) => call.includes("--docs-base"))).toBe(false);
    expect(unlanded.lines).toContain("merge-clean: skip OPENLUP_STACK_BASE absent from main; merge-tree skipped. After squash use node scripts/agent-review-replay-stack.mjs");

    const landed = await runWithStackBase(stackBase, 0, 0);
    expect(landed.exit).toBe(0);
    expect(landed.calls).toContain(`git merge-base --is-ancestor ${stackBase} origin/main`);
    expect(landed.calls).toContain("git merge-tree --write-tree origin/main HEAD");

    const fatalMainCheck = await runWithStackBase(stackBase, 0, 128);
    expect(fatalMainCheck.exit).toBe(0);
    expect(fatalMainCheck.calls).toContain("git merge-tree --write-tree origin/main HEAD");

    const notHeadAncestor = await runWithStackBase(stackBase, 1, 1);
    expect(notHeadAncestor.exit).toBe(0);
    expect(notHeadAncestor.calls).toContain("git merge-tree --write-tree origin/main HEAD");

    for (const bad of ["D".repeat(40), "not-a-sha"]) {
      const rejected = await runWithStackBase(bad, 0, 1);
      expect(rejected.exit).toBe(0);
      expect(rejected.calls.some((call) => call.includes("--is-ancestor"))).toBe(false);
      expect(rejected.calls).toContain("git merge-tree --write-tree origin/main HEAD");
    }
  });

  it("surfaces WARN/SKIP without failing --fast and runs conditional guide/manifest checks", async () => {
    const head = "a".repeat(40), fork = "b".repeat(40), upstream = "c".repeat(40);
    const calls: string[] = [];
    const nameStatus = [
      "M\0packages/core/src/index.ts\0",
      "M\0scripts/example.test.ts\0",
      "M\0packages/core/docs/guide/README.md\0",
      "M\0packages/core/package.json\0",
    ].join("");
    mockChildProcesses((bin, args, options) => {
      const call = `${bin} ${(args ?? []).join(" ")}`;
      calls.push(call);
      if (call === "npm run packages:check -- --manifest-only") {
        expect(options?.env).toMatchObject({ npm_config_offline: "true", npm_config_update_notifier: "false" });
      }
      if (bin === process.execPath && carrierNpmRun(args)) {
        expect([options?.env?.GIT_OPTIONAL_LOCKS, options?.env?.LC_ALL, options?.env?.LANG]).toEqual(["0", "en_US.UTF-8", "en_US.UTF-8"]);
      }
      if (call === "git rev-parse --show-toplevel") return { status: 0, stdout: process.cwd(), stderr: "" };
      if (call === "git rev-parse HEAD") return { status: 0, stdout: head, stderr: "" };
      if (call === "git merge-base HEAD origin/main") return { status: 0, stdout: fork, stderr: "" };
      if (call === `git diff --name-status --no-renames -z ${fork} HEAD`) return { status: 0, stdout: nameStatus, stderr: "" };
      if (call === `git diff -U0 --no-color --no-ext-diff ${fork} HEAD -- scripts/example.test.ts`) {
        return { status: 0, stdout: '@@ -1,0 +7,1 @@\n+const at = "2040-03-01";', stderr: "" };
      }
      if (call === "git rev-list --count bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb..HEAD") return { status: 0, stdout: "1\n", stderr: "" };
      if (call === "git rev-parse origin/main") return { status: 0, stdout: upstream, stderr: "" };
      return { status: 0, stdout: "", stderr: "" };
    });
    vi.mocked(execFileSync).mockReturnValue(`${head}\x1f${fork}\x1fchange\n\nSigned-off-by: Test Fixture <fixture@example.invalid>\0`);
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((value) => { lines.push(String(value)); });
    vi.spyOn(console, "error").mockImplementation(() => {});

    expect(await main(now, ["--fast"])).toBe(0);
    const owners = ["core", "outbox", "platform"];
    expect(calls.filter(call => call.startsWith(`${npm} run build --workspace=`) || call.startsWith(`${npm} run api:check --workspace=`))).toEqual(
      ["build", "api:check"].flatMap(command => owners.map(owner => `${npm} run ${command} --workspace=@openlup/${owner}`)),
    );
    expect(calls).toContain(`${process.execPath} --experimental-strip-types packages/core/scripts/documentation-contract.ts --check-guide packages/core`);
    expect(calls).toContain("npm run packages:check -- --manifest-only");
    expect(calls).toContain("gitleaks git . --config config/gitleaks.toml --gitleaks-ignore-path .gitleaksignore --redact --no-banner --no-color --log-opts bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb..HEAD");
    expect(lines).toContain("fragments: warn source changed without a changes/*.md fragment in packages/core");
    expect(lines).toContain("test dates: warn 1 added line(s) with a calendar date within 400 days of now; prefer an injected clock or a far date");
    expect(lines).toContain('    scripts/example.test.ts:7: 2040-03-01 within 400 days of now: const at = "2040-03-01";');
    expect(lines).toContain("test expiries: ok");
    expect(lines).toContain("test skips: ok");
    expect(lines).toContain("test removals: ok");
    expect(lines).toContain("gitleaks: ok");
    expect(lines).toContain("guide-check: ok");
    expect(lines).toContain("package-manifest: ok");
    expect(JSON.parse(lines.at(-1)!)).toEqual({ preflight: "fast", result: "pass", head, failed: [] });
  });

  it("fails --fast when an unaccounted settings candidate constant is added in packages/platform/src/<domain>/ and passes when annotated", async () => {
    const head = "a".repeat(40), fork = "b".repeat(40), upstream = "c".repeat(40);
    const targetPath = "packages/platform/src/commerce/policy.ts";
    const runFastWithDiff = async (diffBody: string) => {
      mockChildProcesses((bin, args) => {
        const call = `${bin} ${(args ?? []).join(" ")}`;
        if (call === "git rev-parse --show-toplevel") return { status: 0, stdout: process.cwd(), stderr: "" };
        if (call === "git rev-parse HEAD") return { status: 0, stdout: head, stderr: "" };
        if (call === "git merge-base HEAD origin/main") return { status: 0, stdout: fork, stderr: "" };
        if (call === `git diff --name-status --no-renames -z ${fork} HEAD`) return { status: 0, stdout: `M\0${targetPath}\0`, stderr: "" };
        if (call === `git diff --unified=2 --no-color --no-ext-diff --src-prefix=a/ --dst-prefix=b/ ${fork} HEAD -- ${targetPath}`) {
          return {
            status: 0,
            stdout: `diff --git a/${targetPath} b/${targetPath}\n+++ b/${targetPath}\n@@ -1,1 +1,3 @@\n${diffBody}\n`,
            stderr: "",
          };
        }
        if (call === "git rev-parse origin/main") return { status: 0, stdout: upstream, stderr: "" };
        if (bin === "gitleaks") return { status: null, stdout: "", stderr: "", error: Object.assign(new Error("missing"), { code: "ENOENT" }) };
        return { status: 0, stdout: "", stderr: "" };
      });
      vi.mocked(execFileSync).mockReturnValue(`${head}\x1f${fork}\x1fchange\n\nSigned-off-by: Test Fixture <fixture@example.invalid>\0`);
      const lines: string[] = [];
      vi.spyOn(console, "log").mockImplementation((value) => { lines.push(String(value)); });
      vi.spyOn(console, "error").mockImplementation(() => {});
      return { exit: await main(now, ["--fast"]), lines };
    };

    const unaccounted = await runFastWithDiff(" export const existing = 1;\n+export const CHECKOUT_GRACE_MINUTES = 15;");
    expect(unaccounted.exit).toBe(1);
    expect(JSON.parse(unaccounted.lines.at(-1)!)).toEqual({
      preflight: "fast", result: "fail", head, failed: ["settings-candidates"],
    });
    expect(unaccounted.lines).toContain("settings-candidates: FAIL 1 unaccounted settings candidate(s); evaluate against CONTRIBUTING.md#add-a-setting");

    const annotated = await runFastWithDiff("+// settings-candidate: excluded (internal transport timeout)\n+export const CHECKOUT_GRACE_MINUTES = 15;");
    expect(annotated.exit).toBe(0);
    expect(JSON.parse(annotated.lines.at(-1)!)).toEqual({
      preflight: "fast", result: "pass", head, failed: [],
    });
    expect(annotated.lines).toContain("settings-candidates: ok");
  });
});

describe("area preflight", () => {
  const excludedHeavyOrDocker = [
    "scripts/agent-review-derived-inventory.test.ts",
    "scripts/agent-review-derived-reslot-overlap.test.ts",
    "scripts/packages/outbox-consumer-proof.test.ts",
    "scripts/packages/distribution-cli-proof-upgrades.test.ts",
    "scripts/packages/distribution-cli-proof.test.ts",
    "scripts/packages/distribution-cli-settings.test.ts",
    "scripts/packages/platform-cold-consumer.test.ts",
    "scripts/packages/platform-cold-consumer-domains.test.ts",
    "scripts/packages/platform-cold-consumer-rp2.test.ts",
    "scripts/packages/reference-delegation-consumer.test.ts",
    "tests/postgres/nativeStoreForwardCatalog.serviceRole.test.ts",
    "tests/postgres/nativeStoreForwardCatalog.noServiceRole.test.ts",
    "tests/postgres/reviewedBatchForwards.test.ts",
  ];

  it("selects Docker-free, consumer-pack-free area tooling guards from ci-test-scope and catalog boundary triggers", () => {
    expect(areaGuardTests([])).toEqual([]);
    expect(areaGuardTests(["tests/unit/example.test.ts"])).toEqual([]);
    expect(areaGuardTests(["src/app.tsx"])).toEqual(["scripts/packages/eslint-import-map.test.ts"]);
    expect(areaGuardTests(["docs/platform/README.md"])).toEqual(["scripts/catalog-document-boundary.test.ts"]);
    for (const path of [
      "src/domains/catalog/example.ts",
      "server/domains/catalog/example.ts",
      "db/platform/schema.sql",
      "server/adapters/postgres/example.ts",
    ]) {
      expect(areaGuardTests([path])).toContain("scripts/catalog-document-boundary.test.ts");
    }

    const sqlGuards = areaGuardTests(["db/platform/migrations/20400101000000_example.sql"]);
    expect(sqlGuards).toEqual([
      "scripts/catalog-document-boundary.test.ts",
      "scripts/qualified-migration-admission.test.ts",
      "scripts/reviewed-batch-forward.test.ts",
      "scripts/reviewed-native-store-forward.test.ts",
    ]);

    const catalogGuards = areaGuardTests(["packages/platform/src/catalog/example.ts"]);
    expect(catalogGuards).toContain("scripts/catalog-document-boundary.test.ts");
    expect(catalogGuards).toContain("scripts/packages/package-manifest-policy.test.ts");
    for (const heavy of excludedHeavyOrDocker) expect(catalogGuards).not.toContain(heavy);

    const sharedScriptGuards = areaGuardTests(["scripts/preflight.ts"]);
    expect(sharedScriptGuards).toContain("scripts/catalog-document-boundary.test.ts");
    expect(sharedScriptGuards).toContain("scripts/sql-admit.test.ts");
    for (const heavy of excludedHeavyOrDocker) expect(sharedScriptGuards).not.toContain(heavy);
  });

  it("rejects mutually exclusive --fast and --area with exit code 2", async () => {
    const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await main(now, ["--fast", "--area"])).toBe(2);
    expect(stderr).toHaveBeenCalledWith("preflight: --fast, --area, and --affected are mutually exclusive");
  });

  it("runs eslint, area tooling guards via test-hosted, and sql admit without Docker or typecheck", async () => {
    const runArea = async (options: { nameStatus?: string; untracked?: string; guardCode?: number }) => {
      const calls: string[] = [];
      mockChildProcesses((command, args) => {
        const call = `${command} ${(args ?? []).join(" ")}`;
        calls.push(call);
        if (command === "git") {
          if (args?.includes("--show-toplevel")) return { status: 0, stdout: process.cwd(), stderr: "warning: git warning\n" };
          if (args?.includes("merge-base")) return { status: 0, stdout: "a".repeat(40), stderr: "" };
          if (args?.includes("--name-status")) return { status: 0, stdout: options.nameStatus ?? "", stderr: "" };
          if (args?.includes("--others")) return { status: 0, stdout: options.untracked ?? "", stderr: "" };
          return { status: 0, stdout: "", stderr: "" };
        }
        if (args?.[0] === "scripts/test-hosted.mjs") return { status: options.guardCode ?? 0, stdout: "hosted ok", stderr: "" };
        return { status: 0, stdout: "", stderr: "" };
      });
      const lines: string[] = [];
      vi.spyOn(console, "log").mockImplementation((value) => { lines.push(String(value)); });
      vi.spyOn(process.stderr, "write").mockImplementation(() => true);
      return { exit: await main(now, ["--area"]), calls, lines };
    };

    const skipped = await runArea({ nameStatus: "M\0tests/unit/example.test.ts\0" });
    expect(skipped.exit).toBe(0);
    expect(skipped.lines).toContainEqual(expect.stringMatching(/^PASS eslint changed: 1 changed file\(s\) passed eslint/u));
    expect(skipped.lines).toContain("SKIP area guards: no area tooling guard tests triggered");
    expect(skipped.lines).toContain("SKIP sql admit: no SQL under db/ or packages/*/sql/ changed");

    const triggered = await runArea({ nameStatus: "A\0db/platform/migrations/20400101000000_example.sql\0M\0src/example.ts\0" });
    expect(triggered.exit).toBe(0);
    const eslintCachePrefix = processEnvironment.CI === "true" ? "" : "--cache --cache-strategy content --cache-location .context/scratch/eslint/syntax.cache ";
    expect(triggered.calls).toContain(`npx --no -- eslint ${eslintCachePrefix}-- src/example.ts`);
    expect(triggered.calls).toContain(
      `${process.execPath} scripts/test-hosted.mjs scripts/catalog-document-boundary.test.ts scripts/packages/eslint-import-map.test.ts scripts/qualified-migration-admission.test.ts scripts/reviewed-batch-forward.test.ts scripts/reviewed-native-store-forward.test.ts`,
    );
    expect(triggered.calls).toContain("npm run sql:admit");
    expect(triggered.calls.some((call) => call.includes("prelint") || call.includes("docker") || call.includes("inventory"))).toBe(false);

    const failed = await runArea({ nameStatus: "M\0docs/platform/README.md\0", guardCode: 1 });
    expect(failed.exit).toBe(1);
    expect(failed.lines).toContainEqual(expect.stringMatching(/^FAIL area guards: npm run test:hosted -- scripts\/catalog-document-boundary\.test\.ts exited 1/u));
  });
});

describe("preflight report", () => {
  it("fails before probing npm when the Node major differs from the pin", async () => {
    const pins = toolchain.readToolchainPins(process.cwd());
    const [major] = process.versions.node.split(".").map(Number);
    const pinnedNode = `${major + 1}.0.0`;
    vi.spyOn(toolchain, "readToolchainPins").mockReturnValue({ ...pins, node: pinnedNode });
    const calls: string[] = [];
    mockChildProcesses((bin, args) => {
      calls.push(`${bin} ${args?.join(" ")}`);
      return { status: 0, stdout: process.cwd() };
    });
    const log = vi.spyOn(console, "log").mockImplementation(() => {});

    expect(await main(now, ["--affected"])).toBe(1);
    expect(calls).toEqual(["git rev-parse --show-toplevel"]);
    expect(log.mock.calls[0]?.[0]).toBe(`FAIL toolchain: Node requires major ${major + 1} (${pinnedNode}); found ${process.versions.node}. Run nvm install && nvm use.`);
  });

  it.each([
    { npm: "1.0.0", error: undefined, observed: "1.0.0", remedy: "Run npm install --global npm@" },
    { npm: "", error: "ETIMEDOUT", observed: "timed out after 5 s", remedy: "Check that npm --version runs under the selected Node version." },
  ])("fails before finding the fork point when npm is $observed", async ({ npm, error, observed, remedy }) => {
    const calls: string[] = [];
    mockChildProcesses((bin, args, options) => {
      calls.push(`${bin} ${args?.join(" ")}`);
      if (bin === "git") return { status: 0, stdout: process.cwd() };
      expect(options?.timeout).toBe(5_000);
      return { status: error ? null : 0, stdout: npm, error: error ? Object.assign(new Error(error), { code: error }) : undefined };
    });
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    expect(await main(now, ["--affected"])).toBe(1);
    expect(calls).toEqual(["git rev-parse --show-toplevel", "npm --version"]);
    expect(log.mock.calls[0]?.[0]).toContain(observed);
    expect(log.mock.calls[0]?.[0]).toContain(remedy);
    expect(log.mock.calls[1]?.[0]).toMatch(/^preflight: wall time [\d.]+ s total; toolchain [\d.]+ s$/u);
  });


  it("confirms a real root test while leaving a wrong suffix undiscovered", async () => {
    const actual = await vi.importActual<typeof import("node:child_process")>("node:child_process");
    vi.mocked(spawn).mockImplementation(actual.spawn);
    vi.mocked(spawnSync).mockImplementation(actual.spawnSync);
    expect(await vitestFiles(["scripts/preflight.test.ts", "scripts/preflight.test.tsx"]))
      .toEqual(["scripts/preflight.test.ts"]);
    expect(await vitestFiles(["packages/core/test/agent-context-cli.test.ts", "packages/core/test/agent-context-cli.test.tsx"], "packages/core/vitest.config.ts"))
      .toEqual(["packages/core/test/agent-context-cli.test.ts"]);
  });
  it("reports cheap failures before package builds and still retains the build failure", async () => {
    const calls: string[] = [];
    mockChildProcesses((command, args) => {
      const call = `${command} ${(args ?? []).join(" ")}`; calls.push(call);
      let stdout = ""; let status = 0;
      if (command === "git") {
        if (args?.includes("--show-toplevel")) stdout = process.cwd();
        else if (args?.includes("merge-base")) stdout = "a".repeat(40);
      } else if (call.includes("ast-grep")) { stdout = "planted structural fault"; status = 1; }
      else if (call.includes("public-ci-neutrality")) { stdout = '"scripts/example.ts": brand increased 0 -> 1'; status = 1; }
      else if (call === "npm run prelint") { stdout = "broken package build"; status = 9; }
      else if (command === "gitleaks") return { status: null, stdout: "", stderr: "", error: Object.assign(new Error("missing"), { code: "ENOENT" }) };
      return { status, stdout, stderr: "" };
    });
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    expect(await main(now)).toBe(1);
    const build = calls.indexOf("npm run prelint");
    expect(build).toBeGreaterThan(calls.findIndex((call) => call.includes("ast-grep")));
    expect(build).toBeGreaterThan(calls.findIndex((call) => call.includes("public-ci-neutrality")));
    expect(log.mock.calls.flat().join("\n")).toContain("FAIL package build: broken package build");
    expect(calls.some((call) => call.includes("--typecheck"))).toBe(false);
  });

  it("runs ast-grep hygiene, skips eslint/sql when inapplicable, and stops on hygiene failures", async () => {
    const runWith = async (options: { filewideFail?: boolean; ruleTestsFail?: boolean; nameStatus?: string }) => {
      const calls: string[] = [];
      mockChildProcesses((command, args) => {
        const call = `${command} ${(args ?? []).join(" ")}`;
        calls.push(call);
        if (command === "git") {
          if (args?.includes("--show-toplevel")) return { status: 0, stdout: process.cwd(), stderr: "" };
          if (args?.includes("merge-base")) return { status: 0, stdout: "a".repeat(40), stderr: "" };
          if (args?.includes("--name-status")) return { status: 0, stdout: options.nameStatus ?? "", stderr: "" };
          return { status: 0, stdout: "", stderr: "" };
        }
        if (call.includes("check-filewide-ignore.mjs") && options.filewideFail) {
          return { status: 1, stdout: "", stderr: "scripts/bad.ts:1: first-line ast-grep-ignore" };
        }
        if (call.includes("ast-grep test --skip-snapshot-tests") && options.ruleTestsFail) {
          return { status: 1, stdout: "", stderr: "FAIL domain-no-country-literals" };
        }
        if (command === "gitleaks") return { status: null, stdout: "", stderr: "", error: Object.assign(new Error("missing"), { code: "ENOENT" }) };
        return { status: 0, stdout: "", stderr: "" };
      });
      const lines: string[] = [];
      vi.spyOn(console, "log").mockImplementation((value) => { lines.push(String(value)); });
      vi.spyOn(process.stderr, "write").mockImplementation(() => true);
      const exit = await main(now);
      return { exit, calls, lines };
    };

    const clean = await runWith({ nameStatus: "M\0README.md\0D\0scripts/removed.ts\0" });
    expect(clean.exit).toBe(0);
    expect(clean.calls).toContain(`${process.execPath} scripts/ast-grep/check-filewide-ignore.mjs`);
    expect(clean.calls).toContain("npx --no -- ast-grep test --skip-snapshot-tests");
    expect(clean.calls.some((call) => call.includes("eslint"))).toBe(false);
    expect(clean.calls.some((call) => call.includes("sql:admit"))).toBe(false);
    expect(clean.lines).toContainEqual(expect.stringMatching(/^PASS ast-grep hygiene: /u));
    expect(clean.lines).toContainEqual("SKIP eslint changed: no changed JS/TS files");
    expect(clean.lines).toContainEqual("SKIP sql admit: no SQL under db/ or packages/*/sql/ changed");

    const filewideFail = await runWith({ filewideFail: true });
    expect(filewideFail.exit).toBe(1);
    expect(filewideFail.calls.some((call) => call.includes("ast-grep test"))).toBe(false);
    expect(filewideFail.lines).toContainEqual(expect.stringMatching(/^FAIL ast-grep hygiene: file-wide ast-grep-ignore check failed/u));

    const ruleTestFail = await runWith({ ruleTestsFail: true });
    expect(ruleTestFail.exit).toBe(1);
    expect(ruleTestFail.lines).toContainEqual(expect.stringMatching(/^FAIL ast-grep hygiene: ast-grep rule tests failed/u));
  });

  it("lints only changed non-deleted JS/TS files with eslint before typecheck", async () => {
    const runEslint = async (eslintExit: number) => {
      const calls: string[] = [];
      mockChildProcesses((command, args) => {
        const call = `${command} ${(args ?? []).join(" ")}`;
        calls.push(call);
        if (command === "git") {
          if (args?.includes("--show-toplevel")) return { status: 0, stdout: process.cwd(), stderr: "" };
          if (args?.includes("merge-base")) return { status: 0, stdout: "a".repeat(40), stderr: "" };
          if (args?.includes("--name-status")) return { status: 0, stdout: "M\0scripts/a.ts\0A\0src/b.tsx\0D\0scripts/deleted.ts\0M\0docs/guide.md\0", stderr: "" };
          if (args?.includes("--others")) return { status: 0, stdout: "scripts/untracked.mjs\0", stderr: "" };
          return { status: 0, stdout: "", stderr: "" };
        }
        if (command === "npx" && args?.includes("eslint")) return { status: eslintExit, stdout: eslintExit === 0 ? "" : "lint error", stderr: "" };
        if (command === "gitleaks") return { status: null, stdout: "", stderr: "", error: Object.assign(new Error("missing"), { code: "ENOENT" }) };
        return { status: 0, stdout: "", stderr: "" };
      });
      const lines: string[] = [];
      vi.spyOn(console, "log").mockImplementation((value) => { lines.push(String(value)); });
      vi.spyOn(process.stderr, "write").mockImplementation(() => true);
      const exit = await main(now);
      return { exit, calls, lines };
    };

    const pass = await runEslint(0);
    expect(pass.exit).toBe(0);
    const eslintCachePrefix = processEnvironment.CI === "true" ? "" : "--cache --cache-strategy content --cache-location .context/scratch/eslint/syntax.cache ";
    const eslintCall = pass.calls.indexOf(`npx --no -- eslint ${eslintCachePrefix}-- scripts/a.ts src/b.tsx scripts/untracked.mjs`);
    expect(eslintCall).toBeGreaterThan(-1);
    expect(eslintCall).toBeLessThan(pass.calls.indexOf("npm run prelint"));
    expect(pass.lines).toContainEqual(expect.stringMatching(/^PASS eslint changed: 3 changed file\(s\) passed eslint/u));

    const fail = await runEslint(1);
    expect(fail.exit).toBe(1);
    expect(fail.lines).toContainEqual("FAIL eslint changed: eslint failed on 3 changed file(s)");
  });

  it("handles sql admit across dirty, untracked, passing and failing SQL changes", async () => {
    const runSql = async (options: { baseDiff: string; status?: string; untracked?: string; admitCode?: number }) => {
      vi.stubEnv("OPENLUP_PREFLIGHT_NO_CACHE", "1");
      const calls: string[] = [];
      mockChildProcesses((command, args) => {
        const call = `${command} ${(args ?? []).join(" ")}`;
        calls.push(call);
        if (command === "git") {
          if (args?.includes("--show-toplevel")) return { status: 0, stdout: process.cwd(), stderr: "" };
          if (args?.includes("merge-base")) return { status: 0, stdout: "a".repeat(40), stderr: "" };
          if (args?.[0] === "status") return { status: 0, stdout: options.status ?? "", stderr: "" };
          if (args?.includes("--name-status")) return { status: 0, stdout: options.baseDiff, stderr: "" };
          if (args?.includes("--others")) return { status: 0, stdout: options.untracked ?? "", stderr: "" };
          return { status: 0, stdout: "", stderr: "" };
        }
        if (call === "npm run sql:admit") return { status: options.admitCode ?? 0, stdout: options.admitCode ? "REFUSED migration" : "PASS", stderr: "" };
        if (command === "docker") return { status: 1, stdout: "", stderr: "" };
        if (command === "gitleaks") return { status: null, stdout: "", stderr: "", error: Object.assign(new Error("missing"), { code: "ENOENT" }) };
        return { status: 0, stdout: "", stderr: "" };
      });
      const lines: string[] = [];
      vi.spyOn(console, "log").mockImplementation((value) => { lines.push(String(value)); });
      vi.spyOn(process.stderr, "write").mockImplementation(() => true);
      const exit = await main(now);
      return { exit, calls, lines };
    };

    const sqlPath = "db/platform/migrations/20400101000000_example.sql";
    const dirtyTracked = await runSql({ baseDiff: `A\0${sqlPath}\0`, status: ` M ${sqlPath}\0` });
    expect(dirtyTracked.exit).toBe(0);
    expect(dirtyTracked.calls).not.toContain("npm run sql:admit");
    expect(dirtyTracked.lines).toContainEqual("WARN sql admit: commit or stash uncommitted changes to run npm run sql:admit");

    const dirtyUntracked = await runSql({ baseDiff: "", untracked: `${sqlPath}\0`, status: `?? ${sqlPath}\0` });
    expect(dirtyUntracked.exit).toBe(0);
    expect(dirtyUntracked.calls).not.toContain("npm run sql:admit");
    expect(dirtyUntracked.lines).toContainEqual("WARN sql admit: commit or stash uncommitted changes to run npm run sql:admit");

    const dirtyNonSql = await runSql({ baseDiff: `A\0${sqlPath}\0`, status: " M README.md\0" });
    expect(dirtyNonSql.exit).toBe(0);
    expect(dirtyNonSql.calls).not.toContain("npm run sql:admit");
    expect(dirtyNonSql.lines).toContainEqual("WARN sql admit: commit or stash uncommitted changes to run npm run sql:admit");

    const committedPass = await runSql({ baseDiff: `A\0${sqlPath}\0`, admitCode: 0 });
    expect(committedPass.exit).toBe(0);
    expect(committedPass.calls).toContain("npm run sql:admit");
    expect(committedPass.lines).toContainEqual(expect.stringMatching(/^PASS sql admit: SQL admission passed/u));

    const committedFail = await runSql({ baseDiff: `A\0${sqlPath}\0`, admitCode: 1 });
    expect(committedFail.exit).toBe(1);
    expect(committedFail.lines).toContainEqual("FAIL sql admit: npm run sql:admit exited 1");
  });

  it("caches clean local inventory measurements, bypasses cache in CI, and preserves dirty WARN", async () => {
    const cacheFile = join(process.cwd(), ".context/scratch/inventory-cache.json");
    const priorCache = existsSync(cacheFile) ? readFileSync(cacheFile, "utf8") : null;
    try {
      rmSync(cacheFile, { force: true });
      const runInventoryCase = async (options: { ci?: string; dirtyInventory?: boolean }) => {
        if (options.ci !== undefined) vi.stubEnv("CI", options.ci);
        else vi.stubEnv("CI", "");
        const calls: string[] = [];
        mockChildProcesses((command, args) => {
          const call = `${command} ${(args ?? []).join(" ")}`;
          calls.push(call);
          if (command === "git") {
            if (args?.includes("--show-toplevel")) return { status: 0, stdout: process.cwd(), stderr: "" };
            if (args?.includes("merge-base")) return { status: 0, stdout: "a".repeat(40), stderr: "" };
            if (args?.includes("--name-status")) return { status: 0, stdout: "A\0db/platform/migrations/20400101000000_example.sql\0", stderr: "" };
            if (args?.[0] === "status" && args.includes("tests/postgres/current-installation-inventory.json")) {
              return { status: 0, stdout: options.dirtyInventory ? " M tests/postgres/current-installation-inventory.json\n" : "", stderr: "" };
            }
            return { status: 0, stdout: "", stderr: "" };
          }
          if (command === "gitleaks") return { status: null, stdout: "", stderr: "", error: Object.assign(new Error("missing"), { code: "ENOENT" }) };
          return { status: 0, stdout: "", stderr: "" };
        });
        const lines: string[] = [];
        vi.spyOn(console, "log").mockImplementation((value) => { lines.push(String(value)); });
        vi.spyOn(process.stderr, "write").mockImplementation(() => true);
        const exit = await main(now);
        return { exit, calls, lines };
      };

      const first = await runInventoryCase({});
      expect(first.exit).toBe(0);
      expect(first.calls).toContain("npm run inventory:refresh");
      expect(existsSync(cacheFile)).toBe(true);
      expect(JSON.parse(readFileSync(cacheFile, "utf8"))).toEqual({ digest: inventoryClosureDigest() });

      const cachedClean = await runInventoryCase({});
      expect(cachedClean.exit).toBe(0);
      expect(cachedClean.calls).not.toContain("npm run inventory:refresh");
      expect(cachedClean.lines).toContainEqual(expect.stringMatching(/^PASS inventory: .*cached clean measurement/u));

      const cachedDirty = await runInventoryCase({ dirtyInventory: true });
      expect(cachedDirty.exit).toBe(0);
      expect(cachedDirty.calls).not.toContain("npm run inventory:refresh");
      expect(cachedDirty.lines).toContainEqual(expect.stringMatching(/^WARN inventory: .*not committed/u));

      const ciBypass = await runInventoryCase({ ci: "true" });
      expect(ciBypass.exit).toBe(0);
      expect(ciBypass.calls).toContain("npm run inventory:refresh");

      writeFileSync(cacheFile, "{not-valid-json", "utf8");
      const corruptCache = await runInventoryCase({});
      expect(corruptCache.exit).toBe(0);
      expect(corruptCache.calls).toContain("npm run inventory:refresh");

      writeFileSync(cacheFile, JSON.stringify({ digest: "stale-digest" }), "utf8");
      const staleCache = await runInventoryCase({});
      expect(staleCache.exit).toBe(0);
      expect(staleCache.calls).toContain("npm run inventory:refresh");
    } finally {
      if (priorCache === null) rmSync(cacheFile, { force: true });
      else writeFileSync(cacheFile, priorCache, "utf8");
    }
  });

  it("reports packages/platform release-gates headroom PASS, WARN (<10% or unreadable), SKIP (failed typecheck) and FAIL (>cap)", async () => {
    const gates = JSON.parse(readFileSync("packages/platform/release-gates.json", "utf8")) as {
      pack: { maxFiles: number; maxUnpackedBytes: number };
    };
    const runHeadroom = async (options: { packStdout?: string; failTypecheck?: boolean }) => {
      const packArgs: string[][] = [];
      mockChildProcesses((command, args) => {
        if (command === "git") {
          if (args?.includes("--show-toplevel")) return { status: 0, stdout: process.cwd(), stderr: "" };
          if (args?.includes("merge-base")) return { status: 0, stdout: "a".repeat(40), stderr: "" };
          if (args?.includes("--name-status")) return { status: 0, stdout: "M\0packages/platform/sql/20400101000000_example.sql\0", stderr: "" };
          return { status: 0, stdout: "", stderr: "" };
        }
        if (options.failTypecheck && command === "npm" && args?.[0] === "run" && args?.[1] === "prelint") {
          return { status: 1, stdout: "", stderr: "prelint failed" };
        }
        if (command === "npm" && args?.[0] === "pack") {
          packArgs.push([...args]);
          return { status: 0, stdout: options.packStdout ?? "[]", stderr: "" };
        }
        if (command === "docker") return { status: 1, stdout: "", stderr: "" };
        if (command === "gitleaks") return { status: null, stdout: "", stderr: "", error: Object.assign(new Error("missing"), { code: "ENOENT" }) };
        return { status: 0, stdout: "", stderr: "" };
      });
      const lines: string[] = [];
      vi.spyOn(console, "log").mockImplementation((value) => { lines.push(String(value)); });
      vi.spyOn(process.stderr, "write").mockImplementation(() => true);
      const exit = await main(now);
      return { exit, lines, packArgs };
    };

    const ok = await runHeadroom({
      packStdout: JSON.stringify([{ entryCount: Math.floor(gates.pack.maxFiles * 0.5), unpackedSize: Math.floor(gates.pack.maxUnpackedBytes * 0.5) }]),
    });
    expect(ok.exit).toBe(0);
    expect(ok.packArgs).toEqual([["pack", "--dry-run", "--json", "--ignore-scripts", "--workspaces=false"]]);
    expect(ok.lines).toContainEqual(expect.stringMatching(/^PASS release-gates headroom: /u));

    const warn = await runHeadroom({
      packStdout: JSON.stringify([{ entryCount: Math.ceil(gates.pack.maxFiles * 0.95), unpackedSize: Math.floor(gates.pack.maxUnpackedBytes * 0.5) }]),
    });
    expect(warn.exit).toBe(0);
    expect(warn.lines).toContainEqual(expect.stringMatching(/^WARN release-gates headroom: packages\/platform pack headroom under 10%/u));

    const unreadable = await runHeadroom({ packStdout: "> prepack banner\nnot json" });
    expect(unreadable.exit).toBe(0);
    expect(unreadable.lines).toContainEqual("WARN release-gates headroom: npm pack --json --dry-run output unreadable");

    const skipped = await runHeadroom({ failTypecheck: true });
    expect(skipped.exit).toBe(1);
    expect(skipped.packArgs).toEqual([]);
    expect(skipped.lines).toContainEqual("SKIP release-gates headroom: typecheck build did not complete");

    const fail = await runHeadroom({
      packStdout: JSON.stringify([{ entryCount: gates.pack.maxFiles + 1, unpackedSize: Math.floor(gates.pack.maxUnpackedBytes * 0.5) }]),
    });
    expect(fail.exit).toBe(1);
    expect(fail.lines).toContainEqual(expect.stringMatching(/^FAIL release-gates headroom: packages\/platform pack budget exceeded/u));
  });

  it("derives the core smoke typecheck trigger from the smoke tsconfig include", () => {
    const trigger = coreSmokeTypecheckTrigger((JSON.parse(readFileSync(CORE_SMOKE_TSCONFIG, "utf8")) as { include: string[] }).include);
    for (const path of ["packages/core/test/a.test.ts", "packages/core/test/nested/b.ts", "packages/core/smoke/c.ts", "packages/core/src/d.ts",
      "packages/core/scripts/core-package-consumer-proof.ts", "packages/core/vitest.config.ts"]) expect(trigger.test(path)).toBe(true);
    for (const path of ["packages/platform/test/a.test.ts", "packages/core/test/a.md", "packages/core/README.md", "scripts/preflight.ts",
      "packages/core/xvitest.config.ts", "packages/core/scripts/other.ts"]) expect(trigger.test(path)).toBe(false);
  });

  it("runs the core smoke typecheck only on its inputs and reports its failure with the tsc tail", async () => {
    const run = async (changed: string, options: { failSmoke?: boolean; failBuild?: boolean } = {}) => {
      const calls: string[] = [];
      mockChildProcesses((command, args) => {
        const call = `${command} ${(args ?? []).join(" ")}`; calls.push(call);
        if (command === "git") {
          if (args?.includes("--show-toplevel")) return { status: 0, stdout: process.cwd() };
          if (args?.includes("merge-base")) return { status: 0, stdout: "a".repeat(40) };
          if (args?.includes("--name-status")) return { status: 0, stdout: `M\0${changed}\0` };
          return { status: 0, stdout: "" };
        }
        if (options.failBuild && call === "npm run prelint") return { status: 1, stderr: "prelint failed" };
        if (options.failSmoke && call === "npm run typecheck:smoke -w packages/core") {
          return { status: 2, stdout: "test/a.test.ts(3,7): error TS2322: Type 'number' is not assignable to type 'string'.\n" };
        }
        if (command === "gitleaks") return { status: null, error: Object.assign(new Error("missing"), { code: "ENOENT" }) };
        return { status: 0, stdout: "" };
      });
      const lines: string[] = [];
      vi.spyOn(console, "log").mockImplementation((value) => { lines.push(String(value)); });
      vi.spyOn(process.stderr, "write").mockImplementation(() => true);
      const exit = await main(now);
      return { exit, lines, smoke: calls.filter((call) => call.includes("typecheck:smoke")) };
    };
    const pass = await run("packages/core/test/a.test.ts");
    expect(pass.smoke).toEqual(["npm run typecheck:smoke -w packages/core"]);
    expect(pass.lines).toContainEqual(expect.stringMatching(/^PASS core smoke typecheck: packages\/core\/tsconfig\.smoke\.json typechecks after 1 matching change/u));
    const unrelated = await run("docs/platform/README.md");
    expect(unrelated.smoke).toEqual([]);
    expect(unrelated.lines).toContainEqual("SKIP core smoke typecheck: no path included by packages/core/tsconfig.smoke.json changed");
    const failed = await run("packages/core/test/a.test.ts", { failSmoke: true });
    expect(failed.exit).toBe(1);
    expect(failed.lines).toContainEqual(expect.stringMatching(/^FAIL core smoke typecheck: npm run typecheck:smoke -w packages\/core exited 2; fix the type errors below/u));
    expect(failed.lines.join("\n")).toContain("error TS2322");
    const unbuilt = await run("packages/core/smoke/a.ts", { failBuild: true });
    expect(unbuilt.smoke).toEqual([]);
    expect(unbuilt.lines).toContainEqual("SKIP core smoke typecheck: package build (npm run prelint) failed");
  });

  it("splits defaultPreflight Wave 2 so only typecheck and core smoke typecheck run in parallel after package build", async () => {
    mockChildProcesses((command, args) => {
      if (command === "git") {
        if (args?.includes("--show-toplevel")) return { status: 0, stdout: process.cwd() };
        if (args?.includes("merge-base")) return { status: 0, stdout: "a".repeat(40) };
        if (args?.includes("--name-status")) return { status: 0, stdout: "M\0README.md\0" };
        return { status: 0, stdout: "" };
      }
      if (command === "gitleaks") return { status: null, error: Object.assign(new Error("missing"), { code: "ENOENT" }) };
      return { status: 0, stdout: "" };
    });
    const stderrLines: string[] = [];
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      stderrLines.push(String(chunk).trimEnd());
      return true;
    });
    expect(await main(now)).toBe(0);
    const wave2 = stderrLines.filter((line) => line.startsWith("preflight: running "));
    expect(wave2.slice(1)).toEqual([
      "preflight: running package build",
      "preflight: running typecheck, core smoke typecheck in parallel",
      "preflight: running release-gates headroom",
      "preflight: running inventory",
      "preflight: running hosted tests",
    ]);
  });

  it("distinguishes undiscovered tests from confirmed separate suites and discovered files", () => {
    const report = testDiscoveryVerdict({ files: ["scripts/collected.test.ts"],
      separate: [{ path: "packages/core/test/separate.test.ts", command: "owning discovery command" }],
      unknown: ["scripts/misnamed.test.tsx", "tests/unowned/new.test.ts"] });
    expect(report).toMatchObject({ check: "test discovery", status: "WARN" });
    expect(report.detail).toContain("execution remains missing proof");
    expect(report.notes?.join("\n")).toContain("check the suffix/location");
    expect(report.notes?.join("\n")).toContain("separate runner confirmed");
    expect(testDiscoveryVerdict({ files: ["scripts/collected.test.ts"], separate: [], unknown: [] })).toMatchObject({ status: "PASS" });
    expect(testDiscoveryVerdict({ files: [], separate: [], unknown: [] })).toMatchObject({ status: "SKIP" });
  });

  it("uses actual discovery results for package and browser ownership without executing their tests", async () => {
    const commands: string[] = [];
    mockChildProcesses((command, args) => {
      commands.push(`${command} ${(args ?? []).join(" ")}`);
      if (command === "git") return { status: 0, stdout: "vitest.config.ts\0packages/core/vitest.config.ts\0playwright.checkout.config.ts\0", stderr: "" };
      if (args?.includes("vitest")) {
        const output = args.find((arg) => arg.startsWith("--json="))!.slice("--json=".length);
        writeFileSync(output, JSON.stringify([{ file: `${process.cwd()}/packages/core/test/separate.test.ts` }]));
        return { status: 0, stdout: "", stderr: "" };
      }
      return { status: 0, stdout: JSON.stringify({ config: { rootDir: `${process.cwd()}/tests/preview/checkout` }, suites: [{ file: "journey.spec.ts" }] }), stderr: "" };
    });
    const candidates = ["packages/core/test/separate.test.ts", "packages/core/test/misnamed.test.tsx", "tests/preview/checkout/journey.spec.ts", "tests/unowned/new.test.ts"];
    expect((await separateTestFiles(candidates)).map(({ path }) => path)).toEqual(["packages/core/test/separate.test.ts", "tests/preview/checkout/journey.spec.ts"]);
    expect(commands.filter((command) => command.includes("npx")).every((command) => command.includes(" list ") || command.includes(" --list "))).toBe(true);
    expect(commands.join("\n")).not.toContain("npm test");
  });

  it("keeps a separate runner's unavailable setup explicit as unconfirmed discovery", async () => {
    mockChildProcesses((command) => command === "git"
      ? { status: 0, stdout: "playwright.checkout.config.ts\0", stderr: "" }
      : { status: 1, stdout: "", stderr: "owned profile setup required" });
    expect(await separateTestFiles(["tests/preview/checkout/journey.spec.ts"])).toEqual([]);
  });
  it("prints one status line per check", () => {
    expect(formatCheckLine({ check: "typecheck", status: "PASS", detail: "the tree compiles to its signed debt. (27 s)" }))
      .toBe("PASS typecheck: the tree compiles to its signed debt. (27 s)");
    expect(formatCheckLine({ check: "gitleaks", status: "SKIP", detail: "gitleaks is not on PATH", notes: ["ignored"] }))
      .toBe("SKIP gitleaks: gitleaks is not on PATH");
    expect(formatCheckLine({ check: "fragments", status: "WARN", detail: "x" })).toBe("WARN fragments: x");
    expect(formatCheckLine({ check: "hosted tests", status: "FAIL", detail: "y" })).toBe("FAIL hosted tests: y");
  });

  it("turns the neutrality ratchet's exit and output into one check line", () => {
    expect(neutralityVerdict(0, "Neutrality: 7410 text files, 57 binary files inventoried; 0 increases.", 12))
      .toEqual({ check: "neutrality", status: "PASS", detail: "no neutrality count increase against the fork point (12 s)" });
    // The ratchet can report one raised category twice; the line lists it once.
    const raised = ['"scripts/a.ts": ui-9 increased 0 -> 1', '"scripts/b.mjs": brand increased 2 -> 3', '"scripts/a.ts": ui-9 increased 0 -> 1',
      "Neutrality: 7416 text files, 57 binary files inventoried; 3 increases."].join("\n");
    expect(neutralityVerdict(1, raised, 13)).toEqual({
      check: "neutrality", status: "FAIL",
      detail: "2 neutrality count increase(s) against the fork point; the required self-check job refuses them (13 s)",
      notes: ['"scripts/a.ts": ui-9 increased 0 -> 1', '"scripts/b.mjs": brand increased 2 -> 3'],
    });
    expect(neutralityVerdict(1, "\nbaseline scanner pin drift: \"packages/ui/smoke/neutrality.ts\"\n", 2)).toEqual({
      check: "neutrality", status: "FAIL", detail: "the neutrality ratchet failed (2 s)", notes: ['baseline scanner pin drift: "packages/ui/smoke/neutrality.ts"'],
    });
  });

  it("reads name-status output with deletions and unusual names", () => {
    expect(parseNameStatus("M\0a b.ts\0D\0old.sql\0A\0new\ttab.ts\0")).toEqual([
      { path: "a b.ts", deleted: false }, { path: "old.sql", deleted: true }, { path: "new\ttab.ts", deleted: false },
    ]);
    expect(parseNameStatus("")).toEqual([]);
  });
});

describe("change-set triggers", () => {
  it("triggers the inventory refresh only for migration and package SQL", () => {
    expect(sqlTreeChanges([...changed(
      "db/platform/migrations/20400101000000_example.sql",
      "db/bootstrap/vanilla-pg/roles.sql",
      "packages/platform/sql/subscriptions/example.sql",
      "supabase/tests/example_test.sql",
      "scripts/fixtures/reviewed-m10/example.sql",
      "tests/postgres/managed-compat/adapter.sql",
      "db/platform/README.md",
    ), { path: "db/platform/migrations/20400101000001_removed.sql", deleted: true }])).toEqual([
      "db/platform/migrations/20400101000000_example.sql",
      "db/bootstrap/vanilla-pg/roles.sql",
      "packages/platform/sql/subscriptions/example.sql",
      "db/platform/migrations/20400101000001_removed.sql",
    ]);
  });

  it("asks for a fragment per released package whose source changed", () => {
    expect(missingFragments(changed("packages/platform/src/index.ts", "packages/core/src/a.ts", "packages/core/test/a.test.ts")))
      .toEqual(["packages/core", "packages/platform"]);
    expect(missingFragments(changed("packages/platform/src/index.ts", "packages/platform/changes/example.md"))).toEqual([]);
    // A fragment for another package, a nested path, another extension or a deleted fragment does not count.
    expect(missingFragments([...changed("packages/outbox/src/a.ts", "packages/core/changes/example.md",
      "packages/outbox/changes/nested/example.md", "packages/outbox/changes/example.txt"),
    { path: "packages/outbox/changes/old.md", deleted: true }])).toEqual(["packages/outbox"]);
    // Unreleased packages and non-source paths take no fragment.
    expect(missingFragments(changed("packages/ui/src/index.ts", "packages/platform/README.md", "src/app.ts"))).toEqual([]);
    expect(releasedPackageSource("packages/outbox/src/a.ts")).toBe("packages/outbox");
    expect(releasedPackageSource("packages/ui/src/index.ts")).toBeUndefined();
    expect(releasedPackageSource("packages/platform/test/a.test.ts")).toBeUndefined();
  });

  it("classifies test entries and test-directory helpers", () => {
    for (const path of ["scripts/a.test.ts", "src/b.spec.tsx", "packages/core/test/c.test.mjs", "tests/postgres/cases.ts", "packages/platform/test/helpers/fixture.ts"]) {
      expect(isTestFile(path)).toBe(true);
    }
    for (const path of ["scripts/preflight.ts", "tests/postgres/inventory.json", "supabase/tests/example_test.sql", "docs/testing.md"]) {
      expect(isTestFile(path)).toBe(false);
    }
    expect(isTestEntry("tests/postgres/cases.ts")).toBe(false);
    expect(isTestEntry("scripts/a.test.ts")).toBe(true);
  });

  it("reads added lines with their new line numbers from a zero-context diff", () => {
    const diff = [
      "diff --git a/x.test.ts b/x.test.ts", "index 1..2 100644", "--- a/x.test.ts", "+++ b/x.test.ts",
      "@@ -3 +3 @@ describe", "-old", "+new", "@@ -10,0 +11,2 @@", "+first", "++second", "\\ No newline at end of file",
    ].join("\n");
    expect(addedLines("x.test.ts", diff)).toEqual([
      { path: "x.test.ts", line: 3, text: "new" },
      { path: "x.test.ts", line: 11, text: "first" },
      { path: "x.test.ts", line: 12, text: "+second" },
    ]);
  });
});

describe("dates near the injected clock", () => {
  it("warns within 400 days either side, inclusive", () => {
    expect(nearDates(line('const at = "2040-03-01T10:00:00Z";'), now)).toEqual([
      { path: "scripts/example.test.ts", line: 7, text: 'const at = "2040-03-01T10:00:00Z";', reason: "2040-03-01 within 400 days of now" },
    ]);
    expect(nearDates(line("2041-02-04 and 2038-11-27"), now)[0]?.reason).toBe("2041-02-04, 2038-11-27 within 400 days of now");
    expect(nearDates(line("2041-02-05 2038-11-26"), now)).toEqual([]);
  });

  it("ignores far dates, impossible dates and non-date digit runs", () => {
    for (const text of ["2001-02-03T04:05:06Z", "9999-12-31", "2040-02-30", "v2040-01-02", "2040-01-02-suffix", "20400102", "1.2040-01-02", "id 2040-12ab"]) {
      expect(nearDates(line(text), now)).toEqual([]);
    }
  });
});

describe("short expiries", () => {
  it.each([
    ["new SignJWT({}).setExpirationTime('5m')", "setExpirationTime 300 s"],
    ['sign(payload, key, { expiresIn: "60s" })', "expiresIn 60 s"],
    ["{ ttl: 300 }", "ttl 300 s"],
    ['"expires_in": 30,', "expires_in 30 s"],
    ["cacheTtlMs: 30_000,", "cacheTtlMs 30 s"],
    ["const TTL_SECONDS = 60;", "TTL_SECONDS 60 s"],
    ["maxAge: 9 * 60,", "maxAge 540 s"],
    ["cookieMaxAge: '2 minutes'", "cookieMaxAge 120 s"],
    ["expiresInMs: 500", "expiresInMs 0.5 s"],
  ])("warns on %s", (text, reason) => {
    expect(shortExpiries(line(text))[0]?.reason).toBe(`${reason} under 600 s`);
  });

  it.each([
    "setExpirationTime('2h')", "expiresIn: '10 minutes'", "ttl: 600,", "ttlMs: 15 * 60 * 1000,", "maxAge: 0,",
    "maxAge: 5 * MINUTE,", "settle: 5,", "subtitle: 3,", "expiresAt: Date.now() + 1000,", "ttl: '5 parsecs'",
    // A bare number followed by text is not evaluated.
    "token_expiry = 1500 ms",
  ])("does not warn on %s", (text) => {
    expect(shortExpiries(line(text))).toEqual([]);
  });
});

describe("test skips and removals", () => {
  it.each([
    'it.skip("x", () => {});', 'describe.skipIf(!available)("y", () => {});', 'test.todo("later");',
    'it.runIf(flag)("z", () => {});', 'xit("old", () => {});', "if (!ready) return ctx.skip();",
  ])("warns on the added marker %s", (text) => {
    expect(skipMarkers(line(text))).toHaveLength(1);
  });

  it.each(["const skipped = items.filter(skip);", 'it("skips nothing", () => {});', "options.skip(3)"])("does not warn on %s", (text) => {
    expect(skipMarkers(line(text))).toEqual([]);
  });

  it("reads removed lines with their old line numbers from a zero-context diff", () => {
    const diff = ["--- a/x.test.ts", "+++ b/x.test.ts", "@@ -3,2 +3 @@", "-  it(\"a\", () => {", "---x;", "+new", "@@ -9 +8,0 @@", "-  expect(a).toBe(1);"].join("\n");
    expect(removedLines("x.test.ts", diff)).toEqual([
      { path: "x.test.ts", line: 3, text: '  it("a", () => {' },
      { path: "x.test.ts", line: 4, text: "--x;" },
      { path: "x.test.ts", line: 9, text: "  expect(a).toBe(1);" },
    ]);
  });

  it("reports removed cases and removed or weakened assertions, but not moved lines", () => {
    const at = (path: string, number: number, text: string): AddedLine => ({ path, line: number, text });
    const removed = [
      at("a.test.ts", 10, '  it("refuses a denied recipient", async () => {'),
      at("a.test.ts", 12, "    expect(port.charge).toHaveBeenCalledOnce();"),
      at("a.test.ts", 20, '  it("moves to another file", () => {'),
      at("a.test.ts", 21, "    expect(x).toBe(1);"),
      at("a.test.ts", 22, "    const fixture = build();"),
    ];
    const added = [
      at("a.test.ts", 12, "    expect(port.charge).toHaveBeenCalled();"),
      at("b.test.ts", 3, 'it("moves to another file", () => {'),
      at("b.test.ts", 4, "  expect(x).toBe(1);"),
    ];
    expect(testRemovals(removed, added).map(({ line, reason }) => [line, reason])).toEqual([
      [10, "removed test case"], [12, "removed or changed assertion"],
    ]);
    expect(testChangeCheck(null, null).status).toBe("SKIP");
    expect(testChangeCheck(removed.slice(2), added).status).toBe("PASS");
    expect(testChangeCheck(removed, added)).toMatchObject({ status: "WARN", notes: [
      'a.test.ts:10: removed test case: it("refuses a denied recipient", async () => {',
      "a.test.ts:12: removed or changed assertion: expect(port.charge).toHaveBeenCalledOnce();",
    ] });
  });

  it("warns when hosted tests pass with skipped or todo cases", () => {
    const run = (output: string, code: number | null = 0) => hostedTestsVerdict(["a.test.ts"], { code, output, seconds: 1 });
    expect(skippedCases(" Test Files  2 passed (2)\n      Tests  10 passed | 2 skipped | 1 todo (13)\n")).toBe(3);
    expect(run("      Tests  10 passed (10)").status).toBe("PASS");
    expect(run("      Tests  10 passed | 2 skipped (12)")).toMatchObject({ status: "WARN", detail: expect.stringContaining("2 skipped or todo case(s)") });
    expect(run("      Tests  1 failed | 2 skipped (3)", 1).status).toBe("FAIL");
  });
});

describe("shift-left preflight guards and --affected discovery", () => {
  it("triggers client-secret-boundary and site-routes guards on their actual scanned inputs", () => {
    for (const path of ["index.html", "examples/neutral-store/index.html", "examples/neutral-store/templates/owned-client/unit/index.html",
      "examples/storefront-fixture-ui/index.html", "examples/storefront-fixture-ui/blocks/index.html"]) {
      expect(areaGuardTests([path]), path).toContain("scripts/check-client-secret-boundary.test.ts");
      expect(CLIENT_SECRET_BOUNDARY_TRIGGER.test(path), path).toBe(true);
    }
    for (const name of ["tsconfig.json", "tsconfig.client-types.json", "skeleton-extract.mjs", "client-unit.mjs",
      "shared/commerce-expectations.ts", "client/main.ts", "templates/owned-client/unit/src/main.tsx",
      "fixture-browser/payment-element.ts", "browser/card-payment-element.ts"]) {
      const path = "examples/neutral-store/" + name;
      expect(areaGuardTests([path]), path).toContain("scripts/check-client-secret-boundary.test.ts");
      expect(CLIENT_SECRET_BOUNDARY_TRIGGER.test(path), path).toBe(true);
    }
    for (const path of [
      "src/pages/Home.tsx",
      "server/adapters/postgres/connectedStoreRestore.ts",
      "api/health.ts",
      "config/environment-variables.json",
      "scripts/check-client-secret-boundary.ts",
      "config/license-boundaries.json",
      "examples/neutral-store/fixture-browser/payment-element.ts",
      "examples/neutral-store/owned/brief.ts",
      "examples/neutral-store/owned/operation-types.ts",
      "examples/neutral-store/owned/host-mount.ts",
      "src/sub/package.json",
      "examples/storefront-fixture-ui/package.template.json",
      "examples/neutral-store/package.json",
      "packages/platform/package.json",
      "package.json",
      "examples/neutral-store/templates/owned-client/unit/src/env.d.ts",
      "examples/neutral-store/client/pages/account.ts",
      "examples/neutral-store/shared/config.ts",
      "examples/storefront-fixture-ui/blocks/src/main.tsx",
      "packages/ui/src/index.ts",
      "packages/platform/src/storefront/bindings.ts",
    ]) {
      expect(CLIENT_SECRET_BOUNDARY_TRIGGER.test(path), path).toBe(true);
    }
    for (const path of ["examples/storefront-fixture-ui/exclusive-fixture-host.js",
      "examples/storefront-fixture-ui/blocks/src/entry-server.tsx",
      "examples/neutral-store/templates/owned-client/unit/src/entry-server.tsx"]) {
      expect(CLIENT_SECRET_BOUNDARY_TRIGGER.test(path), path).toBe(false);
      expect(CLIENT_SECRET_BOUNDARY_TRIGGER.test(path + ".tsx"), path).toBe(true);
    }
    for (const path of ["packages/core/src/index.ts", "docs/platform/README.md", "examples/neutral-store/host/server.ts",
      "examples/neutral-store/owned/email-transport.ts", "examples/neutral-store/owned/invoice-provider.ts"]) {
      expect(CLIENT_SECRET_BOUNDARY_TRIGGER.test(path), path).toBe(false);
    }

    for (const path of [
      "config/site-routes.json",
      "config/public-reference-site-routes.json",
      "scripts/site-routes.mjs",
    ]) {
      expect(SITE_ROUTES_TRIGGER.test(path), path).toBe(true);
    }
    for (const path of ["src/App.tsx", "server/adapters/postgres/connectedStoreRestore.ts"]) {
      expect(SITE_ROUTES_TRIGGER.test(path), path).toBe(false);
    }
  });

  it("executes eslint-changed (with offlineNpm), client-secret-boundary, and site-routes in --fast and surfaces PASS/FAIL", async () => {
    vi.stubEnv("npm_execpath", join(process.cwd(), "fixture-npm-cli.js"));
    const head = "a".repeat(40), fork = "b".repeat(40), upstream = "c".repeat(40);
    const runFastCase = async (failGuards: boolean) => {
      const seenCalls: Array<{ bin: string; args: string[]; env?: NodeJS.ProcessEnv }> = [];
      mockChildProcesses((bin, args, options) => {
        const list = [...(args ?? [])];
        const call = `${bin} ${list.join(" ")}`;
        seenCalls.push({ bin, args: list, env: options?.env });
        if (call === "git rev-parse --show-toplevel") return { status: 0, stdout: process.cwd(), stderr: "" };
        if (call === "git rev-parse HEAD") return { status: 0, stdout: head, stderr: "" };
        if (call === "git merge-base HEAD origin/main") return { status: 0, stdout: fork, stderr: "" };
        if (call === "git rev-parse origin/main") return { status: 0, stdout: upstream, stderr: "" };
        if (call === `git diff --name-status --no-renames -z ${fork} HEAD`) {
          return { status: 0, stdout: "M\0src/pages/Home.tsx\0M\0config/site-routes.json\0", stderr: "" };
        }
        if (bin === "gitleaks") {
          return { status: null, stdout: "", stderr: "", error: Object.assign(new Error("missing"), { code: "ENOENT" }) };
        }
        if (bin === "npx" && list.includes("eslint")) {
          expect(options?.env).toMatchObject({ npm_config_offline: "true", npm_config_update_notifier: "false" });
          return failGuards
            ? { status: 1, stdout: "src/pages/Home.tsx:1:1 error no-unused-vars\n", stderr: "" }
            : { status: 0, stdout: "", stderr: "" };
        }
        if (bin === process.execPath && list.includes("scripts/check-client-secret-boundary.ts")) {
          expect(options?.env).toMatchObject({ npm_config_offline: "true", npm_config_update_notifier: "false" });
          return failGuards
            ? { status: 1, stdout: "", stderr: "src/pages/Home.tsx:2: client secret boundary violation fixture\n" }
            : { status: 0, stdout: "Client secret boundary guard passed.\n", stderr: "" };
        }
        if (bin === process.execPath && list.includes("scripts/site-routes.mjs")) {
          expect(options?.env).toMatchObject({ npm_config_offline: "true", npm_config_update_notifier: "false" });
          return failGuards
            ? { status: 1, stdout: "", stderr: "Error: Invalid site lifecycle\n" }
            : { status: 0, stdout: "site routes hold: public-reference, 2 route(s)\n", stderr: "" };
        }
        return { status: 0, stdout: "", stderr: "" };
      });
      const signed = "change\n\nSigned-off-by: Test Fixture <fixture@example.invalid>";
      vi.mocked(execFileSync).mockReturnValue(`${head}\x1f${fork}\x1f${signed}\0`);
      const lines: string[] = [];
      vi.spyOn(console, "log").mockImplementation((value) => { lines.push(String(value)); });
      vi.spyOn(console, "error").mockImplementation(() => {});
      const exit = await main(now, ["--fast"]);
      return { exit, lines, seenCalls };
    };

    const pass = await runFastCase(false);
    expect(pass.exit).toBe(0);
    expect(pass.lines).toContain("eslint-changed: ok");
    expect(pass.lines).toContain("client-secret-boundary: ok");
    expect(pass.lines).toContain("site-routes: ok");
    expect(pass.seenCalls.some(({ bin, args }) => bin === "npx" && args.includes("eslint") && args.includes("src/pages/Home.tsx"))).toBe(true);
    expect(pass.seenCalls.some(({ bin, args }) => bin === process.execPath && args.includes("scripts/check-client-secret-boundary.ts"))).toBe(true);
    expect(pass.seenCalls.some(({ bin, args }) => bin === process.execPath && args.includes("scripts/site-routes.mjs") && args.includes("--public-reference"))).toBe(true);

    const fail = await runFastCase(true);
    expect(fail.exit).toBe(1);
    expect(JSON.parse(fail.lines.at(-1)!)).toEqual({
      preflight: "fast",
      result: "fail",
      head,
      failed: ["eslint-changed", "client-secret-boundary", "site-routes"],
    });
    expect(fail.lines.some((line) => line.includes("no-unused-vars"))).toBe(true);
    expect(fail.lines.some((line) => line.includes("client secret boundary violation fixture"))).toBe(true);
    expect(fail.lines.some((line) => line.includes("Invalid site lifecycle"))).toBe(true);
  });

  it("uses syntax-mode eslint cache outside TYPE_AWARE_LINT_TARGETS while keeping full type-aware eslint on protected targets", async () => {
    const runWithChanges = async (paths: string[]) => {
      let seenArgs: string[] = [];
      let seenEnv: NodeJS.ProcessEnv | undefined;
      mockChildProcesses((command, args, options) => {
        if (command === "git") {
          if (args?.includes("--show-toplevel")) return { status: 0, stdout: process.cwd(), stderr: "" };
          if (args?.includes("merge-base")) return { status: 0, stdout: "a".repeat(40), stderr: "" };
          if (args?.includes("--name-status")) {
            return { status: 0, stdout: paths.map((p) => `M\0${p}\0`).join(""), stderr: "" };
          }
          return { status: 0, stdout: "", stderr: "" };
        }
        if (command === "npx" && args?.includes("eslint")) {
          seenArgs = [...(args ?? [])];
          seenEnv = options?.env;
        }
        return { status: 0, stdout: "", stderr: "" };
      });
      vi.spyOn(console, "log").mockImplementation(() => {});
      vi.spyOn(process.stderr, "write").mockImplementation(() => true);
      expect(await main(now, ["--area"])).toBe(0);
      return { seenArgs, seenEnv };
    };

    const syntaxOnly = await runWithChanges(["src/pages/Home.tsx"]);
    expect(syntaxOnly.seenEnv?.OPENLUP_ESLINT_MODE).toBe("syntax");
    if (processEnvironment.CI !== "true") {
      expect(syntaxOnly.seenArgs).toContain("--cache-location");
      expect(syntaxOnly.seenArgs).toContain(".context/scratch/eslint/syntax.cache");
    }

    const typeAware = await runWithChanges(["packages/platform/src/orders/index.ts", "src/pages/Home.tsx"]);
    expect(typeAware.seenEnv?.OPENLUP_ESLINT_MODE).not.toBe("syntax");
    expect(typeAware.seenArgs).not.toContain(".context/scratch/eslint/syntax.cache");
  });

  it("discovers reverse-import affected tests and pins contract tests on deleted migrations via affectedTestCandidates", () => {
    const candidates = affectedTestCandidates(changed("scripts/ci-vitest-shard.mjs"));
    expect(candidates).toContain("scripts/ci-vitest-shard.test.ts");
    const deletedMigration = affectedTestCandidates([{ path: "db/platform/migrations/20261121000000_example.sql", deleted: true }]);
    expect(deletedMigration).toContain("scripts/platform-migration-manifest.test.ts");
    expect(deletedMigration).toContain("scripts/sql-admit.test.ts");
    expect(affectedTestCandidates([{ path: "scripts/deleted-only.test.ts", deleted: true }])).toEqual([]);
  });

  describe("root preflight selection and publication policy", () => {
    const fork = "b".repeat(40);
    const sourceChange = "M\0scripts/ci-vitest-shard.mjs\0";
    const policyArgs = ["run", "oss:published-tree", "--", "--policy"];

    async function runPreflight(args: string[], diffStdout: string, { hostedExit = 0, policyExit = 0 } = {}) {
      const hostedCalls: string[][] = [];
      const policyCalls: string[][] = [];
      mockChildProcesses((bin, args) => {
        const list = [...(args ?? [])];
        const call = `${bin} ${list.join(" ")}`;
        if (call === "git rev-parse --show-toplevel") return { status: 0, stdout: process.cwd(), stderr: "" };
        if (call === "git merge-base HEAD origin/main") return { status: 0, stdout: fork, stderr: "" };
        if (call === "git ls-files --others --exclude-standard -z") return { status: 0, stdout: "", stderr: "" };
        if (call === `git diff --name-status --no-renames -z ${fork}`) return { status: 0, stdout: diffStdout, stderr: "" };
        if (bin === "gitleaks") return { status: null, stdout: "", stderr: "", error: Object.assign(new Error("missing"), { code: "ENOENT" }) };
        if (bin === "npx" && list.includes("vitest") && list.includes("list")) {
          const jsonArg = list.find((arg) => arg.startsWith("--json="));
          const files = list.filter((arg) => arg.endsWith(".test.ts"));
          if (jsonArg) {
            writeFileSync(jsonArg.slice("--json=".length), JSON.stringify(files.map((file) => ({ file: join(process.cwd(), file) }))));
          }
          return { status: 0, stdout: "", stderr: "" };
        }
        if (bin === process.execPath && list[0] === "scripts/test-hosted.mjs") {
          hostedCalls.push(list);
          return { status: hostedExit, stdout: hostedExit === 0 ? "1 passed\n" : "1 failed\n", stderr: "" };
        }
        if (bin === "npm" && list.includes("--policy")) {
          policyCalls.push(list);
          return policyExit === 0
            ? { status: 0, stdout: "policy satisfied\n" }
            : { status: policyExit, stderr: "stale generated navigation\npublication refused\n" };
        }
        return { status: 0, stdout: "", stderr: "" };
      });
      const lines: string[] = [];
      vi.spyOn(console, "log").mockImplementation((value) => { lines.push(String(value)); });
      vi.spyOn(process.stderr, "write").mockImplementation(() => true);
      const exit = await main(now, args);
      return { exit, lines, hostedCalls, policyCalls };
    }

    it("adds invariant and reverse-import tests only in affected mode, sorted and without duplicates", async () => {
      const diff = `${sourceChange}M\0scripts/preflight.test.ts\0`;
      const ordinary = await runPreflight([], diff);
      expect(ordinary.exit).toBe(0);
      expect(ordinary.hostedCalls).toEqual([["scripts/test-hosted.mjs", "--skip-pretest", "scripts/preflight.test.ts"]]);

      const affected = await runPreflight(["--affected"], diff);
      expect(affected.exit).toBe(0);
      expect(affected.hostedCalls).toEqual([[
        "scripts/test-hosted.mjs", "--skip-pretest",
        "packages/platform/test/packageBoundary.test.ts",
        "packages/platform/test/storefront/exports.test.ts",
        "packages/platform/test/storefront/testing/exports.test.ts",
        "scripts/catalog-document-boundary.test.ts",
        "scripts/ci-test-scope.test.ts",
        "scripts/ci-vitest-shard.test.ts",
        "scripts/packages/package-size-policy.test.ts",
        "scripts/preflight.test.ts",
        "scripts/strip-types-entrypoint-specifiers.test.ts",
        "scripts/test-hosted.test.ts",
      ]]);
      expect(affected.lines.some((line) => line.startsWith("PASS hosted tests: 10 file(s) passed"))).toBe(true);
    });

    it("propagates a hosted test failure in affected mode", async () => {
      const failed = await runPreflight(["--affected"], sourceChange, { hostedExit: 1 });
      expect(failed.exit).toBe(1);
      expect(failed.lines.some((line) => line.startsWith("FAIL hosted tests:"))).toBe(true);
    });

    it("runs publication policy only in affected mode and propagates a refusal with its output", async () => {
      vi.stubEnv("OPENLUP_STACK_BASE", undefined);
      const diff = "M\0docs/platform/README.md\0";
      const ordinary = await runPreflight([], diff, { policyExit: 1 });
      expect(ordinary.exit).toBe(0);
      expect(ordinary.policyCalls).toEqual([]);
      expect(ordinary.hostedCalls).toEqual([]);
      expect(ordinary.lines.some((line) => line.startsWith("SKIP hosted tests:"))).toBe(true);

      const failed = await runPreflight(["--affected"], diff, { policyExit: 1 });
      expect(failed.exit).toBe(1);
      expect(failed.policyCalls).toEqual([[...policyArgs, "--docs-base", fork]]);
      expect(failed.hostedCalls).toEqual([]);
      expect(failed.lines).toContain("FAIL publication policy: publication refused");
      expect(failed.lines).toContain("    stale generated navigation");
      expect(failed.lines.some((line) => line.startsWith("SKIP hosted tests: skipped after prior failure(s): publication policy"))).toBe(true);
    });

    it("lets publication policy resolve a stack base from the environment", async () => {
      vi.stubEnv("OPENLUP_STACK_BASE", "d".repeat(40));
      const affected = await runPreflight(["--affected"], "M\0docs/platform/README.md\0");
      expect(affected.exit).toBe(0);
      expect(affected.policyCalls).toEqual([policyArgs]);
      expect(affected.lines).toContain("PASS publication policy: policy satisfied");
    });
  });

  it("refuses mutually exclusive --fast, --area, and --affected combinations and standalone --full-affected", async () => {
    const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await main(now, ["--fast", "--affected"])).toBe(2);
    expect(await main(now, ["--area", "--affected"])).toBe(2);
    expect(await main(now, ["--full-affected"])).toBe(2);
    expect(await main(now, ["--fast", "--full-affected"])).toBe(2);
    expect(stderr).toHaveBeenCalledTimes(4);
  });

  describe("pure-Node migration manifest, projection, and 5-profile inventory parity", () => {
    function createMigrationParityTree(): string {
      const dir = mkdtempSync(join(tmpdir(), "preflight-migration-parity-"));
      for (const rel of [
        "config/platform-migration-manifest.json",
        "scripts/platform-migration-manifest.ts",
        "packages/platform/src/migrations/catalog.ts",
        "tests/postgres/current-installation-inventory.json",
      ]) {
        mkdirSync(join(dir, rel, ".."), { recursive: true });
        cpSync(join(process.cwd(), rel), join(dir, rel));
      }
      for (const dirRel of ["db/platform/migrations", "packages/platform/sql"]) {
        cpSync(join(process.cwd(), dirRel), join(dir, dirRel), { recursive: true });
      }
      return dir;
    }

    it("matches MIGRATION_MANIFEST_TRIGGER on manifest, SQL, projection, and inventory inputs", () => {
      for (const path of [
        "db/platform/migrations/20990101000000_example.sql",
        "packages/platform/sql/manifest.json",
        "packages/platform/sql/00000000000000_platform_baseline.sql",
        "packages/platform/src/migrations/catalog.ts",
        "config/platform-migration-manifest.json",
        "tests/postgres/current-installation-inventory.json",
        "scripts/platform-migration-manifest.ts",
        "scripts/packages/platform-migration-projection.ts",
      ]) {
        expect(MIGRATION_MANIFEST_TRIGGER.test(path), path).toBe(true);
      }
      for (const path of ["README.md", "src/pages/Home.tsx", "scripts/preflight.ts"]) {
        expect(MIGRATION_MANIFEST_TRIGGER.test(path), path).toBe(false);
      }
      expect(checkMigrationManifestAndInventory(process.cwd())).toEqual([]);
    });

    it("detects all 4 failure modes: manifest error, projection drift, inventory digest mismatch, and inventory ledger/tail mismatch", () => {
      // 1. Manifest check failure (unmanifested SQL file)
      const unmanifestedDir = createMigrationParityTree();
      try {
        writeFileSync(join(unmanifestedDir, "db/platform/migrations/20990101000000_unmanifested.sql"), "SELECT 1;\n");
        expect(checkMigrationManifestAndInventory(unmanifestedDir)).toContain(
          "platform migration manifest: unmanifested catalog file db/platform/migrations/20990101000000_unmanifested.sql",
        );
      } finally {
        rmSync(unmanifestedDir, { recursive: true, force: true });
      }

      // 2. Projection check failure (packaged manifest / catalog drift)
      const projectionDir = createMigrationParityTree();
      try {
        writeFileSync(join(projectionDir, "packages/platform/sql/manifest.json"), "{}\n");
        expect(checkMigrationManifestAndInventory(projectionDir)).toContain(
          "packaged platform migration manifest drift: regenerate the package projection (packages/platform/README.md)",
        );
      } finally {
        rmSync(projectionDir, { recursive: true, force: true });
      }

      // 3. 5-profile inventory objectInventorySha256 mismatch
      const digestDir = createMigrationParityTree();
      try {
        const invPath = join(digestDir, "tests/postgres/current-installation-inventory.json");
        const inv = JSON.parse(readFileSync(invPath, "utf8"));
        inv.current.profiles["admin-operator"].objectInventorySha256 = "0".repeat(64);
        writeFileSync(invPath, `${JSON.stringify(inv, null, 2)}\n`);
        expect(checkMigrationManifestAndInventory(digestDir)).toContainEqual(
          expect.stringContaining("current.profiles.admin-operator.objectInventorySha256 does not match"),
        );
      } finally {
        rmSync(digestDir, { recursive: true, force: true });
      }

      // 4. 5-profile inventory count, exactTailCount, and tail mismatch
      const ledgerDir = createMigrationParityTree();
      try {
        const invPath = join(ledgerDir, "tests/postgres/current-installation-inventory.json");
        const inv = JSON.parse(readFileSync(invPath, "utf8"));
        inv.current.profiles.legacy.count += 1;
        inv.current.profiles.bootstrap.exactTailCount += 1;
        inv.current.profiles.separate.tail[0].sha256 = "f".repeat(64);
        writeFileSync(invPath, `${JSON.stringify(inv, null, 2)}\n`);
        const errs = checkMigrationManifestAndInventory(ledgerDir);
        expect(errs).toContainEqual(expect.stringContaining("current.profiles.legacy.count"));
        expect(errs).toContainEqual(expect.stringContaining("current.profiles.bootstrap.exactTailCount"));
        expect(errs).toContainEqual(expect.stringContaining("current.profiles.separate.tail does not match"));
      } finally {
        rmSync(ledgerDir, { recursive: true, force: true });
      }
    });

    it("rejects extra unexpected current.profiles keys and malformed forward/baseline entries without masking earlier errors", () => {
      const extraProfileDir = createMigrationParityTree();
      try {
        const invPath = join(extraProfileDir, "tests/postgres/current-installation-inventory.json");
        const inv = JSON.parse(readFileSync(invPath, "utf8"));
        inv.current.profiles["unexpected-profile"] = structuredClone(inv.current.profiles.legacy);
        writeFileSync(invPath, `${JSON.stringify(inv, null, 2)}\n`);
        expect(checkMigrationManifestAndInventory(extraProfileDir)).toContain(
          "tests/postgres/current-installation-inventory.json: unexpected current.profiles key(s): unexpected-profile",
        );
      } finally {
        rmSync(extraProfileDir, { recursive: true, force: true });
      }

      const malformedForwardDir = createMigrationParityTree();
      try {
        const manifestPath = join(malformedForwardDir, "config/platform-migration-manifest.json");
        const originalManifest = readFileSync(manifestPath, "utf8");
        const manifest = JSON.parse(originalManifest);
        manifest.forward[0] = null;
        manifest.qualified.baseline = { file: 123, sha256: "abc" };
        writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
        const nullErrs = checkMigrationManifestAndInventory(malformedForwardDir);
        expect(nullErrs).toContainEqual(expect.stringContaining("platform migration manifest.forward[0]"));
        expect(nullErrs).toContain("config/platform-migration-manifest.json: invalid baseline/forward entry in legacy");
        expect(nullErrs).toContain("config/platform-migration-manifest.json: invalid baseline/forward entry in bootstrap");

        const nonStringShaManifest = JSON.parse(originalManifest);
        const targetFile = nonStringShaManifest.forward[0].file;
        for (const plan of [nonStringShaManifest, nonStringShaManifest.qualified, nonStringShaManifest.qualifiedAdmin]) {
          plan.forward = plan.forward.map((entry: { file: string; sha256: string }) => (
            entry.file === targetFile ? { file: entry.file, sha256: null } : entry
          ));
        }
        writeFileSync(manifestPath, `${JSON.stringify(nonStringShaManifest, null, 2)}\n`);
        writeFileSync(join(malformedForwardDir, "packages/platform/sql/manifest.json"), "{}\n");
        const driftAndInvalidErrs = checkMigrationManifestAndInventory(malformedForwardDir);
        expect(driftAndInvalidErrs).toContainEqual(expect.stringContaining("platform migration manifest.forward[0].sha256"));
        expect(driftAndInvalidErrs).toContain(
          "packaged platform migration manifest drift: regenerate the package projection (packages/platform/README.md)",
        );
        expect(driftAndInvalidErrs).toContain("config/platform-migration-manifest.json: invalid baseline/forward entry in legacy");
      } finally {
        rmSync(malformedForwardDir, { recursive: true, force: true });
      }
    });

    it("fails fast in Wave 1 before typecheck on dirty manifest/inventory changes across default, --affected, and --area", async () => {
      const dir = createMigrationParityTree();
      const prevCwd = process.cwd();
      const invPath = join(dir, "tests/postgres/current-installation-inventory.json");
      const inv = JSON.parse(readFileSync(invPath, "utf8"));
      inv.current.profiles.legacy.objectInventorySha256 = "0".repeat(64);
      writeFileSync(invPath, `${JSON.stringify(inv, null, 2)}\n`);

      try {
        for (const modeArgs of [[], ["--affected"], ["--area"]] as const) {
          process.chdir(prevCwd);
          const events: string[] = [];
          const lines: string[] = [];
          cpSync(join(prevCwd, ".nvmrc"), join(dir, ".nvmrc"));
          cpSync(join(prevCwd, "package.json"), join(dir, "package.json"));
          let migrationFailedBeforePrelint = false;
          mockChildProcesses((bin, args) => {
            const call = `${bin} ${(args ?? []).join(" ")}`;
            events.push(call);
            if (call === "git rev-parse --show-toplevel") return { status: 0, stdout: dir, stderr: "" };
            if (call === "git merge-base HEAD origin/main") return { status: 0, stdout: "a".repeat(40), stderr: "" };
            if (call === "git ls-files --others --exclude-standard -z") return { status: 0, stdout: "", stderr: "" };
            if (args?.includes("--name-status")) {
              return { status: 0, stdout: "M\0tests/postgres/current-installation-inventory.json\0", stderr: "" };
            }
            if (args?.[0] === "status") {
              return { status: 0, stdout: " M tests/postgres/current-installation-inventory.json\0", stderr: "" };
            }
            if (call === "npm run prelint") {
              migrationFailedBeforePrelint = lines.some((l) => l.startsWith("FAIL migration manifest:"));
              return { status: 0, stdout: "", stderr: "" };
            }
            if (bin === "gitleaks") {
              return { status: null, stdout: "", stderr: "", error: Object.assign(new Error("missing"), { code: "ENOENT" }) };
            }
            return { status: 0, stdout: "", stderr: "" };
          });
          vi.spyOn(console, "log").mockImplementation((value) => { lines.push(String(value)); });
          vi.spyOn(process.stderr, "write").mockImplementation(() => true);

          const exit = await main(now, [...modeArgs]);
          expect(exit).toBe(1);
          expect(lines).toContainEqual(expect.stringMatching(/^FAIL migration manifest: .*legacy\.objectInventorySha256/u));
          if (!modeArgs.includes("--area")) {
            expect(migrationFailedBeforePrelint).toBe(true);
          }
          vi.restoreAllMocks();
        }
      } finally {
        process.chdir(prevCwd);
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  describe("hosted test cost estimation, tiered budget narrowing, and failure/timeout verdicts", () => {
    it("estimates 3-worker wall time using shard weights and 45s default for unlisted postgres suites", () => {
      const dir = mkdtempSync(join(tmpdir(), "openlup-weights-"));
      try {
        mkdirSync(join(dir, "config"), { recursive: true });
        writeFileSync(join(dir, "config/vitest-shard-weights.json"), JSON.stringify({
          defaultDurationMs: 20,
          durationsMs: { "src/a.test.ts": 3_000, "tests/postgres/slow.test.ts": 120_000 },
        }));
        const cost = estimateHostedTestCost(["src/a.test.ts", "tests/postgres/slow.test.ts", "tests/postgres/new.test.ts"], dir);
        expect(cost.totalFiles).toBe(3);
        expect(cost.postgresFiles).toBe(2);
        expect(cost.totalDurationMs).toBe(3_000 + 120_000 + 45_000);
        expect(cost.maxSingleFileMs).toBe(120_000);
        expect(cost.estimatedWallMs).toBe(130_000);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it("applies Tier 1 narrowing (dropping transitive PG depth >= 2) and Tier 2 narrowing when non-PG still exceeds budget", () => {
      const dir = mkdtempSync(join(tmpdir(), "openlup-narrow-"));
      try {
        mkdirSync(join(dir, "config"), { recursive: true });
        writeFileSync(join(dir, "config/vitest-shard-weights.json"), JSON.stringify({ defaultDurationMs: 50, durationsMs: {} }));

        const pgFiles = Array.from({ length: AFFECTED_MAX_POSTGRES_FILES + 5 }, (_, i) => `tests/postgres/pg${i}.test.ts`);
        const fastNonPg = ["src/unit1.test.ts", "src/unit2.test.ts"];
        const invariant = REPOSITORY_INVARIANT_TESTS[0];
        const tier1Root = [invariant, "tests/postgres/directPg.test.ts", ...fastNonPg, ...pgFiles];
        const tier1Entries = [
          { path: "tests/postgres/directPg.test.ts", reasons: ["direct"] },
          ...fastNonPg.map((path) => ({ path, reasons: ["import-graph"] })),
          ...pgFiles.map((path) => ({ path, reasons: ["import-graph"] })),
        ];
        const tier1Depths = Object.fromEntries([
          ["tests/postgres/directPg.test.ts", 0],
          ["src/unit1.test.ts", 1],
          ["src/unit2.test.ts", 3],
          ...pgFiles.map((path, i) => [path, i === 0 ? 1 : (i % 3) + 2]),
        ]);
        const res1 = narrowAffectedRootFiles(tier1Root, tier1Entries, tier1Depths, dir);
        expect(res1.narrowed).toBe(true);
        expect(res1.files).toContain(invariant);
        expect(res1.files).toContain("tests/postgres/directPg.test.ts");
        expect(res1.files).toContain("tests/postgres/pg0.test.ts");
        expect(res1.files).toContain("src/unit2.test.ts");
        expect(res1.deferredPostgresFiles.length).toBe(pgFiles.length - 1);

        const manyNonPg = Array.from({ length: AFFECTED_MAX_FILES + 10 }, (_, i) => `src/deep${i}.test.ts`);
        const tier2Root = [invariant, "src/direct.test.ts", "src/d1.test.ts", ...manyNonPg];
        const tier2Entries = [
          { path: "src/direct.test.ts", reasons: ["direct"] },
          { path: "src/d1.test.ts", reasons: ["import-graph"] },
          ...manyNonPg.map((path) => ({ path, reasons: ["import-graph"] })),
        ];
        const tier2Depths = Object.fromEntries([
          ["src/direct.test.ts", 0],
          ["src/d1.test.ts", 1],
          ...manyNonPg.map((path) => [path, 3]),
        ]);
        const res2 = narrowAffectedRootFiles(tier2Root, tier2Entries, tier2Depths, dir);
        expect(res2.narrowed).toBe(true);
        expect(res2.files).toEqual([invariant, "src/direct.test.ts", "src/d1.test.ts"]);
        expect(res2.deferredFiles.length).toBe(manyNonPg.length);

        const hubPgCount = AFFECTED_MAX_POSTGRES_FILES + 16;
        const hubPg = Array.from({ length: hubPgCount }, (_, i) => `tests/postgres/hub${i}.test.ts`);
        const hubRoot = [invariant, "tests/postgres/hubDirect.test.ts", ...hubPg];
        const hubEntries = [
          { path: "tests/postgres/hubDirect.test.ts", reasons: ["direct"] },
          ...hubPg.map((path) => ({ path, reasons: ["import-graph"] })),
        ];
        const hubDepths = Object.fromEntries([
          ["tests/postgres/hubDirect.test.ts", 0],
          ...hubPg.map((path) => [path, 1]),
        ]);
        const resHub = narrowAffectedRootFiles(hubRoot, hubEntries, hubDepths, dir);
        expect(resHub.narrowed).toBe(true);
        expect(resHub.files).toContain(invariant);
        expect(resHub.files).toContain("tests/postgres/hubDirect.test.ts");
        const keptPg = resHub.files.filter((p) => p.startsWith("tests/postgres/"));
        expect(keptPg.length).toBeLessThanOrEqual(AFFECTED_MAX_POSTGRES_FILES);
        expect(resHub.estimatedWallMs).toBeLessThanOrEqual(AFFECTED_MAX_ESTIMATED_WALL_MS);
        expect(resHub.deferredPostgresFiles.length).toBe(hubPgCount + 1 - keptPg.length);
        expect(GUIDE_TRIGGER.test("packages/platform/jobs-catalog.json")).toBe(true);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it("prioritizes direct tests ahead of unreached REPOSITORY_INVARIANT_TESTS in Tier 3 narrowing", () => {
      const dir = mkdtempSync(join(tmpdir(), "openlup-narrow-priority-"));
      try {
        mkdirSync(join(dir, "config"), { recursive: true });
        const directPg = Array.from({ length: 10 }, (_, i) => `tests/postgres/direct${i}.test.ts`);
        const durationsMs = Object.fromEntries([
          ...REPOSITORY_INVARIANT_TESTS.map((path) => [path, 10_000]),
          ...directPg.map((path) => [path, 190_000]),
        ]);
        writeFileSync(join(dir, "config/vitest-shard-weights.json"), JSON.stringify({ defaultDurationMs: 50, durationsMs }));

        const rootFiles = [...REPOSITORY_INVARIANT_TESTS, ...directPg];
        const affectedEntries = directPg.map((path) => ({ path, reasons: ["direct"] }));
        const depthByTest = Object.fromEntries(directPg.map((path) => [path, 0]));

        const res = narrowAffectedRootFiles(rootFiles, affectedEntries, depthByTest, dir);
        expect(res.narrowed).toBe(true);
        // 9 direct PG tests fit the 600s wall-time budget (9 * 190s / 3 + 10s = 580s),
        // leaving 20s wall budget (60s total duration) for 6 invariant tests without starving direct tests.
        expect(res.files.filter((p) => p.startsWith("tests/postgres/"))).toEqual(directPg.slice(0, 9));
        expect(res.deferredPostgresFiles).toEqual(["tests/postgres/direct9.test.ts"]);
        expect(res.estimatedWallMs).toBeLessThanOrEqual(AFFECTED_MAX_ESTIMATED_WALL_MS);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it("formats timeout anomaly, targeted failure isolation, and self-closing budget WARN (preserving skipped cases and high-risk PG guidance)", () => {
      const timedOut = hostedTestsVerdict(["src/a.test.ts"], { code: null, output: "partial", seconds: 900, timedOut: true });
      expect(timedOut.status).toBe("FAIL");
      expect(timedOut.detail).toContain("host/timeout anomaly");
      expect(timedOut.detail).toContain("do NOT retry the full batch or raise the timeout");

      const failedOut = " FAIL  src/broken.test.ts > breaks\n Tests  1 failed | 10 passed\n";
      expect(extractFailedVitestFiles(failedOut)).toEqual(["src/broken.test.ts"]);
      const failed = hostedTestsVerdict(["src/a.test.ts", "src/b.test.ts", "src/c.test.ts", "src/broken.test.ts"], {
        code: 1, output: failedOut, seconds: 5, timedOut: false,
      });
      expect(failed.status).toBe("FAIL");
      expect(failed.detail).toContain("1/4 file(s) failed");
      expect(failed.detail).toContain("npm run test:hosted -- src/broken.test.ts");
      expect(failed.detail).not.toContain("src/a.test.ts");

      const narrowedWarn = hostedTestsVerdict(["src/a.test.ts"], {
        code: 0, output: " Tests  1 skipped | 5 passed\n", seconds: 4, timedOut: false,
      }, {
        totalAffectedFiles: 200,
        narrowed: true,
        narrowedReason: "200 files > 150",
        deferredFiles: ["tests/postgres/payments.test.ts"],
        deferredPostgresFiles: ["tests/postgres/payments.test.ts"],
        culprits: [{ path: "packages/core/src/readiness/contracts.ts", testCount: 200, postgresCount: 40 }],
        estimatedWallMs: 30_000,
        fullEstimatedWallMs: 900_000,
        highRiskDurableChange: true,
      });
      expect(narrowedWarn.status).toBe("WARN");
      expect(narrowedWarn.detail).toContain("do NOT expand locally");
      expect(narrowedWarn.detail).not.toContain("--full-affected");
      expect(narrowedWarn.detail).toContain("1 skipped or todo case(s)");
      expect(narrowedWarn.notes?.some((n) => n.includes("mandatory local real-PG check") && n.includes("tests/postgres/payments.test.ts"))).toBe(true);
    });

    it("caps parallel check concurrency while preserving canonical output order", async () => {
      let active = 0;
      let peak = 0;
      const results = await runBounded([1, 2, 3, 4, 5, 6, 7], 3, async (item) => {
        active += 1;
        peak = Math.max(peak, active);
        await new Promise((resolveTimer) => setTimeout(resolveTimer, (8 - item) * 2));
        active -= 1;
        return item * 10;
      });
      expect(peak).toBeLessThanOrEqual(3);
      expect(results).toEqual([10, 20, 30, 40, 50, 60, 70]);
      // Non-finite limit safely falls back to serial execution (limit = 1).
      expect(await runBounded([1, 2], Number.NaN, async (item) => item + 1)).toEqual([2, 3]);
    });

    it("skips expensive Wave 2b typecheck after a Wave 1 failure even when package build passes", async () => {
      const calls: string[] = [];
      mockChildProcesses((command, args) => {
        const call = `${command} ${(args ?? []).join(" ")}`;
        calls.push(call);
        if (command === "git") {
          if (args?.includes("--show-toplevel")) return { status: 0, stdout: process.cwd() };
          if (args?.includes("merge-base")) return { status: 0, stdout: "a".repeat(40) };
          return { status: 0, stdout: "" };
        }
        if (call.includes("ast-grep")) return { status: 1, stdout: "rule failure", stderr: "" };
        if (command === "gitleaks") return { status: null, error: Object.assign(new Error("missing"), { code: "ENOENT" }) };
        return { status: 0, stdout: "" };
      });
      const log = vi.spyOn(console, "log").mockImplementation(() => {});
      vi.spyOn(process.stderr, "write").mockImplementation(() => true);
      expect(await main(now)).toBe(1);
      expect(calls.some((call) => call.includes("--typecheck"))).toBe(false);
      expect(log.mock.calls.flat().join("\n")).toContain("SKIP typecheck: skipped after prior failure(s): ast-grep");
    });

    it("surfaces FAIL lines and saved log path in hosted failure notes", () => {
      const noisy = [
        "FAIL src/bad.test.ts > fails cleanly",
        "AssertionError: expected 1 to be 2",
        ...Array.from({ length: 45 }, (_, index) => `trailing noise line ${index}`),
      ].join("\n");
      const notes = formatHostedFailureNotes(noisy, HOSTED_TESTS_LOG_PATH);
      expect(notes[0]).toContain(HOSTED_TESTS_LOG_PATH);
      expect(notes).toContain("FAIL src/bad.test.ts > fails cleanly");
      expect(notes).toContain("AssertionError: expected 1 to be 2");
    });

    it("supports --check fast inner loop and prints a compact failure digest on failures", async () => {
      const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
      expect(await main(now, ["--check", "--fast"])).toBe(2);
      expect(stderr).toHaveBeenCalledWith("preflight: --check cannot be combined with --fast, --area, or --affected");

      const calls: string[] = [];
      let vitestEnvPath = "";
      mockChildProcesses((command, args, options) => {
        const call = `${command} ${(args ?? []).join(" ")}`;
        calls.push(call);
        if (command === "git") {
          if (args?.includes("--show-toplevel")) return { status: 0, stdout: process.cwd() };
          if (args?.includes("merge-base")) return { status: 0, stdout: "a".repeat(40) };
          if (args?.includes("--name-status")) {
            return { status: 0, stdout: "M\0scripts/build-packages-incremental.mjs\0M\0tests/postgres/skip.test.ts\0" };
          }
          return { status: 0, stdout: "" };
        }
        if (args?.[0] === "scripts/run-vitest.mjs") {
          vitestEnvPath = String(options?.env?.PATH ?? "");
          return { status: 1, stdout: "FAIL scripts/build-packages-incremental.test.ts\nAssertionError: expected 1 to be 2\n", stderr: "" };
        }
        return { status: 0, stdout: "", stderr: "" };
      });
      const lines: string[] = [];
      vi.spyOn(console, "log").mockImplementation((value) => { lines.push(String(value)); });
      vi.spyOn(process.stderr, "write").mockImplementation(() => true);

      expect(await main(now, ["--check"])).toBe(1);
      expect(calls).toContain(`${process.execPath} scripts/build-packages-incremental.mjs`);
      expect(calls).toContain(`${process.execPath} scripts/run-vitest.mjs --unit run --passWithNoTests scripts/build-packages-incremental.test.ts`);
      expect(vitestEnvPath).toContain(join(process.cwd(), "node_modules", ".bin"));
      expect(calls.some((call) => call.includes("--typecheck") || call.includes("oss:published-tree"))).toBe(false);
      expect(lines.join("\n")).toContain("preflight: failure digest (1 failed check):");
      expect(lines.join("\n")).toContain("FAIL scripts/build-packages-incremental.test.ts");
      expect(
        formatFailureDigest([{ check: "typecheck", status: "FAIL", detail: "tsc failed", notes: ["src/foo.ts(10,3): error TS2322: bad type"] }]).join("\n"),
      ).toContain("src/foo.ts(10,3): error TS2322: bad type");
    });

    it("selects exact affected root tsconfig projects matching the source release contract and skips docs-only edits", async () => {
      const contract = JSON.parse(readFileSync("config/openlup-source-release-contract.json", "utf8")) as {
        compatibility: { typecheck: { projects: string[] } };
      };
      expect([...ROOT_TYPECHECK_PROJECTS]).toEqual(contract.compatibility.typecheck.projects);

      expect(selectTypecheckProjects([])).toEqual([]);
      expect(selectTypecheckProjects(changed("README.md", "docs/platform/README.md", "db/platform/migrations/20400101000000_x.sql"))).toEqual([]);
      expect(selectTypecheckProjects(changed("scripts/preflight.test.ts"))).toEqual([]);
      expect(selectTypecheckProjects(changed("vite.config.ts"))).toEqual(["tsconfig.node.json"]);
      expect(selectTypecheckProjects(changed("tests/unit/example.test.ts"))).toEqual(["tsconfig.tests.json"]);
      expect(selectTypecheckProjects(changed("packages/platform/test/catalog/catalogPackTypes.test.ts"))).toEqual(["tsconfig.tests.json"]);
      expect(selectTypecheckProjects(changed("packages/platform/test/commerce/checkoutRuntimeFixtures.ts"))).toEqual(["tsconfig.tests.json"]);
      expect(selectTypecheckProjects(changed("packages/core/scripts/release-npm-checks.ts"))).toEqual(["tsconfig.node.json"]);
      expect(selectTypecheckProjects(changed("scripts/ci-vitest-duration-keys.ts"))).toEqual([
        "tsconfig.app.json", "tsconfig.node.json", "tsconfig.api.json", "tsconfig.tests.json",
      ]);
      expect(selectTypecheckProjects(changed("tests/helpers/postgresContainer.ts"))).toEqual([
        "tsconfig.node.json", "tsconfig.api.json", "tsconfig.tests.json",
      ]);
      expect(selectTypecheckProjects(changed("tests/helpers/catalogRouteResponse.ts"))).toEqual([
        "tsconfig.node.json", "tsconfig.api.json", "tsconfig.tests.json",
      ]);
      expect(selectTypecheckProjects(changed("tests/preview/account/identity-composition.spec.ts"))).toEqual([
        "tsconfig.api.json", "tsconfig.tests.json",
      ]);
      expect(selectTypecheckProjects(changed("mcp/support/tools.test.ts"))).toEqual(["tsconfig.mcp.json"]);
      expect(selectTypecheckProjects(changed("mcp/support/tools.ts"))).toEqual(["tsconfig.mcp.json", "tsconfig.tests.json"]);
      expect(selectTypecheckProjects(changed("api/health.test.ts"))).toEqual(["tsconfig.api.json"]);
      expect(selectTypecheckProjects(changed("server/index.ts"))).toEqual([...ROOT_TYPECHECK_PROJECTS]);
      expect(selectTypecheckProjects(changed("server/domains/commerce/commerceCheckoutHandlerAdmission.ts"))).toEqual([...ROOT_TYPECHECK_PROJECTS]);
      expect(selectTypecheckProjects(changed("scripts/build-packages-incremental.mjs"))).toEqual([
        "tsconfig.node.json", "tsconfig.api.json", "tsconfig.tests.json",
      ]);
      expect(selectTypecheckProjects(changed("src/pages/Home.test.tsx"))).toEqual(["tsconfig.app.json"]);
      expect(selectTypecheckProjects(changed("src/overlays/example/tests/starterDisclosureNavigation.test.tsx"))).toEqual([
        "tsconfig.app.json", "tsconfig.tests.json",
      ]);

      for (const shared of [
        "src/pages/Home.tsx",
        "src/vite-env.d.ts",
        "packages/core/src/index.ts",
        "packages/platform/package.json",
        "tsconfig.json",
        "tsconfig.app.json",
        "package.json",
        "package-lock.json",
        "config/openlup-source-release-contract.json",
        "config/environment-variables.json",
      ]) {
        expect(selectTypecheckProjects(changed(shared)), shared).toEqual([...ROOT_TYPECHECK_PROJECTS]);
      }

      expect(await selectiveTypecheck(changed("README.md"), false)).toEqual({
        check: "typecheck",
        status: "SKIP",
        detail: "no root tsconfig project affected",
      });
      expect(await selectiveTypecheck(changed("vite.config.ts"), false)).toEqual({
        check: "typecheck",
        status: "SKIP",
        detail: "package build failed",
      });

      const tscCalls: string[][] = [];
      mockChildProcesses((_command, args) => {
        const list = [...(args ?? [])];
        if (list.some((arg) => arg.endsWith("typescript/bin/tsc"))) tscCalls.push(list);
        return { status: 0, stdout: "", stderr: "" };
      });
      const pass = await selectiveTypecheck(changed("vite.config.ts"), true);
      expect(pass.status).toBe("PASS");
      expect(tscCalls).toHaveLength(1);
      expect(tscCalls[0]).toContain("tsconfig.node.json");
      expect(pass.detail).toContain("tsconfig.node.json");

      // Docs-only --check skips tsc cleanly.
      const docsCalls: string[] = [];
      mockChildProcesses((command, args) => {
        const call = `${command} ${(args ?? []).join(" ")}`;
        docsCalls.push(call);
        if (command === "git") {
          if (args?.includes("--show-toplevel")) return { status: 0, stdout: process.cwd() };
          if (args?.includes("merge-base")) return { status: 0, stdout: "a".repeat(40) };
          if (args?.includes("--name-status")) return { status: 0, stdout: "M\0README.md\0" };
          return { status: 0, stdout: "" };
        }
        return { status: 0, stdout: "", stderr: "" };
      });
      const docsLines: string[] = [];
      vi.spyOn(console, "log").mockImplementation((value) => { docsLines.push(String(value)); });
      vi.spyOn(process.stderr, "write").mockImplementation(() => true);
      expect(await main(now, ["--check"])).toBe(0);
      expect(docsCalls.some((call) => call.includes("typescript/bin/tsc"))).toBe(false);
      expect(docsLines).toContain("SKIP typecheck: no root tsconfig project affected");
    });

    it("caches immutable PASS verdicts in .git/<common-dir> across sibling worktrees with mandatory bypasses", async () => {
      const actualChild = await vi.importActual<typeof import("node:child_process")>("node:child_process");
      vi.mocked(spawnSync).mockImplementation(actualChild.spawnSync);

      const primary = mkdtempSync(join(tmpdir(), "openlup-static-cache-main-"));
      const sibling = join(mkdtempSync(join(tmpdir(), "openlup-static-cache-wt-")), "wt");
      const gitRun = (cwd: string, ...args: string[]) => actualChild.execFileSync(
        "git", args, { cwd, env: localFixtureEnvironment(), encoding: "utf8" },
      ).trim();

      try {
        gitRun(primary, "init", "-q");
        writeFileSync(join(primary, "package-lock.json"), '{"lockfileVersion":3}\n');
        writeFileSync(join(primary, "sgconfig.yml"), "ruleDirs: [scripts/ast-grep/rules]\n");
        mkdirSync(join(primary, "scripts/ast-grep/rules"), { recursive: true });
        writeFileSync(join(primary, "scripts/ast-grep/rules/r.yml"), "id: r\n");
        gitRun(primary, "add", ".");
        gitRun(primary, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgSign=false", "commit", "-qm", "Initial");
        const baseSha = gitRun(primary, "rev-parse", "HEAD");
        gitRun(primary, "worktree", "add", "-q", "-b", "sibling", sibling, "HEAD");

        const cleanEnv: NodeJS.ProcessEnv = { ...processEnvironment };
        delete cleanEnv.CI;
        delete cleanEnv.GITHUB_ACTIONS;
        delete cleanEnv.OPENLUP_PREFLIGHT_NO_CACHE;
        delete cleanEnv.OPENLUP_STACK_BASE;

        let runs = 0;
        const first = await withStaticStageCache("ast-grep", () => {
          runs += 1;
          return { check: "ast-grep", status: "PASS", detail: "no structural rule errors (1 s)" };
        }, { cwd: primary, env: cleanEnv });
        expect(runs).toBe(1);
        expect(first.status).toBe("PASS");

        // Cache lives in .git/openlup-preflight-cache/v1 with no leftover .tmp files.
        const cacheDir = join(primary, ".git", "openlup-preflight-cache", "v1");
        const files = readdirSync(cacheDir);
        expect(files).toHaveLength(1);
        expect(files[0]).toMatch(/^[0-9a-f]{64}\.json$/u);

        // Sibling worktree with the same HEAD^{tree} hits the shared cache.
        const hitSibling = await withStaticStageCache("ast-grep", () => {
          runs += 1;
          return { check: "ast-grep", status: "PASS", detail: "should not run" };
        }, { cwd: sibling, env: cleanEnv });
        expect(runs).toBe(1);
        expect(hitSibling.status).toBe("PASS");
        expect(hitSibling.detail).toContain("[cached ");

        // Amend commit message only (same tree!) -> still hits cache.
        gitRun(primary, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgSign=false", "commit", "--amend", "--no-edit", "-qm", "Amended message");
        const hitAmended = await withStaticStageCache("ast-grep", () => {
          runs += 1;
          return { check: "ast-grep", status: "PASS", detail: "should not run" };
        }, { cwd: primary, env: cleanEnv });
        expect(runs).toBe(1);
        expect(hitAmended.detail).toContain("[cached ");

        // Bypass on CI=true, GITHUB_ACTIONS=true, and OPENLUP_PREFLIGHT_NO_CACHE=1.
        await withStaticStageCache("ast-grep", () => {
          runs += 1;
          return { check: "ast-grep", status: "PASS", detail: "ci run" };
        }, { cwd: primary, env: { ...cleanEnv, CI: "true" } });
        expect(runs).toBe(2);
        await withStaticStageCache("ast-grep", () => {
          runs += 1;
          return { check: "ast-grep", status: "PASS", detail: "gha run" };
        }, { cwd: primary, env: { ...cleanEnv, GITHUB_ACTIONS: "true" } });
        expect(runs).toBe(3);
        await withStaticStageCache("ast-grep", () => {
          runs += 1;
          return { check: "ast-grep", status: "PASS", detail: "no cache" };
        }, { cwd: primary, env: { ...cleanEnv, OPENLUP_PREFLIGHT_NO_CACHE: "1" } });
        expect(runs).toBe(4);

        // Bypass on dirty tracked file and untracked file.
        writeFileSync(join(primary, "sgconfig.yml"), "# dirty\n");
        await withStaticStageCache("ast-grep", () => {
          runs += 1;
          return { check: "ast-grep", status: "PASS", detail: "dirty tracked" };
        }, { cwd: primary, env: cleanEnv });
        expect(runs).toBe(5);
        gitRun(primary, "checkout", "--", "sgconfig.yml");

        writeFileSync(join(primary, "untracked.tmp"), "x\n");
        await withStaticStageCache("ast-grep", () => {
          runs += 1;
          return { check: "ast-grep", status: "PASS", detail: "dirty untracked" };
        }, { cwd: primary, env: cleanEnv });
        expect(runs).toBe(6);
        rmSync(join(primary, "untracked.tmp"), { force: true });

        // Unconditional bypass whenever OPENLUP_STACK_BASE is set (valid or invalid SHA).
        const otherSha = "f".repeat(40);
        expect(resolveStaticCacheContext({ cwd: primary, env: { ...cleanEnv, OPENLUP_STACK_BASE: "bad" } })).toBeNull();
        expect(resolveStaticCacheContext({
          cwd: primary, env: { ...cleanEnv, OPENLUP_STACK_BASE: otherSha }, baseSha: baseSha,
        })).toBeNull();
        expect(resolveStaticCacheContext({
          cwd: primary, env: { ...cleanEnv, OPENLUP_STACK_BASE: baseSha }, baseSha: baseSha,
        })).toBeNull();

        // FAIL verdict is never cached.
        let typecheckRuns = 0;
        const failResult = await withStaticStageCache("typecheck", () => {
          typecheckRuns += 1;
          return { check: "typecheck", status: "FAIL", detail: "bad type" };
        }, { cwd: primary, env: cleanEnv });
        expect(failResult.status).toBe("FAIL");
        expect(typecheckRuns).toBe(1);
        const afterFail = await withStaticStageCache("typecheck", () => {
          typecheckRuns += 1;
          return { check: "typecheck", status: "PASS", detail: "ok now" };
        }, { cwd: primary, env: cleanEnv });
        expect(afterFail.status).toBe("PASS");
        expect(typecheckRuns).toBe(2);

        // Symlink cache entry is refused without following it.
        const ctx = resolveStaticCacheContext({ cwd: primary, env: cleanEnv })!;
        const key = computeStaticCacheKey(ctx, "ast-grep");
        const entryPath = join(cacheDir, `${key}.json`);
        const realCopy = join(cacheDir, "real-entry.json");
        writeFileSync(realCopy, readFileSync(entryPath));
        rmSync(entryPath);
        symlinkSync(realCopy, entryPath);
        expect(readStaticStageCache(ctx, "ast-grep")).toBeNull();
        rmSync(entryPath);
        rmSync(realCopy);

        // Corrupt cache JSON is treated as miss without throwing.
        writeFileSync(entryPath, "{corrupt json");
        expect(readStaticStageCache(ctx, "ast-grep")).toBeNull();
        await withStaticStageCache("ast-grep", () => {
          runs += 1;
          return { check: "ast-grep", status: "PASS", detail: "rebuilt" };
        }, { cwd: primary, env: cleanEnv });
        expect(runs).toBe(7);

        // ast-grep rule tests ignore HEAD^{tree} moves, whereas ast-grep filewide ignore invalidates on tree changes.
        let ruleTestRuns = 0;
        let filewideRuns = 0;
        const ruleHit1 = await withStaticStageCache("ast-grep rule tests", () => {
          ruleTestRuns += 1;
          return { check: "ast-grep rule tests", status: "PASS", detail: "rule tests pass (1 s)" };
        }, { cwd: primary, env: cleanEnv });
        expect(ruleHit1.status).toBe("PASS");
        expect(ruleTestRuns).toBe(1);
        const filewideHit1 = await withStaticStageCache("ast-grep filewide ignore", () => {
          filewideRuns += 1;
          return { check: "ast-grep filewide ignore", status: "PASS", detail: "no file-wide ignores (0 s)" };
        }, { cwd: primary, env: cleanEnv });
        expect(filewideHit1.status).toBe("PASS");
        expect(filewideRuns).toBe(1);

        mkdirSync(join(primary, "src"), { recursive: true });
        writeFileSync(join(primary, "src/feature.ts"), "export const x = 1;\n");
        gitRun(primary, "add", "src/feature.ts");
        gitRun(primary, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgSign=false", "commit", "-qm", "Feature edit");

        const ruleHit2 = await withStaticStageCache("ast-grep rule tests", () => {
          ruleTestRuns += 1;
          return { check: "ast-grep rule tests", status: "PASS", detail: "should hit cache across code edits" };
        }, { cwd: primary, env: cleanEnv });
        expect(ruleHit2.detail).toContain("[cached ");
        expect(ruleTestRuns).toBe(1);

        const filewideMiss2 = await withStaticStageCache("ast-grep filewide ignore", () => {
          filewideRuns += 1;
          return { check: "ast-grep filewide ignore", status: "PASS", detail: "no file-wide ignores (0 s)" };
        }, { cwd: primary, env: cleanEnv });
        expect(filewideMiss2.detail).not.toContain("[cached ");
        expect(filewideRuns).toBe(2);

        // Test stages are never cached.
        for (const testStage of ["hosted tests", "related tests", "area guards"]) {
          expect(CACHED_STATIC_STAGES.has(testStage as never)).toBe(false);
          let testRuns = 0;
          await withStaticStageCache(testStage, () => {
            testRuns += 1;
            return { check: testStage, status: "PASS", detail: "ok" };
          }, { cwd: primary, env: cleanEnv });
          await withStaticStageCache(testStage, () => {
            testRuns += 1;
            return { check: testStage, status: "PASS", detail: "ok" };
          }, { cwd: primary, env: cleanEnv });
          expect(testRuns).toBe(2);
        }
      } finally {
        rmSync(join(sibling, ".."), { recursive: true, force: true });
        rmSync(primary, { recursive: true, force: true });
      }
    });
  });
});
