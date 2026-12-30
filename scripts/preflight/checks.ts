import { type SpawnOptions } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, join, relative, resolve } from "node:path";
import { env as processEnvironment } from "node:process";

import { SYNTAX_CACHE_LOCATION, TYPE_AWARE_LINT_TARGETS } from "../run-eslint.mjs";
import { findAffectedTests } from "../affected-tests.mjs";
import { CLIENT_DECLARATION_INPUTS, EXAMPLE_SERVER_FILES, TOOLING_INPUTS, excludedToolingTests } from "../ci-test-scope.mjs";
import { runPublicTypecheckProjects } from "../oss-public-typecheck.ts";
import { SCRIPT, isTestEntry, sqlTreeChanges } from "./diff-checks.ts";
import { executeAsync, git } from "./exec.ts";
import { withStaticStageCache } from "./static-cache.ts";
import { lastLine, tail, type AffectedSelectionMeta, type Change, type CheckResult, type FanOutCulprit, type Outcome, type SeparateTest, type TestSelection } from "./types.ts";

export const CORE_SMOKE_TSCONFIG = "packages/core/tsconfig.smoke.json";
export const GUIDE_TRIGGER = /^(?:AGENTS\.md$|CONTRIBUTING\.md$|packages\/[^/]+\/(?:api\/|src\/|sql\/.*\.sql$|(?:AGENTS|README)\.md$|(?:package|release-gates)\.json$)|packages\/core\/(?:docs\/guide\/|scripts\/(?:documentation[^/]*|public-api-config)\.ts$)|packages\/platform\/(?:jobs-catalog|settings-refusals)\.json$|packages\/ui\/smoke\/neutrality\.ts$|config\/(?:environment-variables|documentation-guide-allowlist)\.json$)/u;
export const PACKAGE_MANIFEST_TRIGGER = /^(?:packages\/[^/]+\/package\.json|config\/openlup-packages\.json)$/u;
const clientSource = /^(?:src\/|server\/|api\/|(?:(?:packages\/(?:ui|platform)|examples\/(?:neutral-store|storefront-fixture-ui))\/)?package\.json$|packages\/(?:ui\/src|platform\/src\/storefront)\/|examples\/(?:neutral-store\/(?:client|fixture-browser|shared|templates)|storefront-fixture-ui)\/|config\/(?:environment-variables|license-boundaries)\.json$|scripts\/check-client-secret-boundary\.ts$)/u;
const exactFiles = (paths: readonly string[]) => paths.map(path => path.replaceAll(".", "\\.")).join("|");
export const CLIENT_SECRET_BOUNDARY_TRIGGER = new RegExp(
  "^(?!(?:" + exactFiles(EXAMPLE_SERVER_FILES) + ")$)(?:" + clientSource.source + "|(?:" + exactFiles(CLIENT_DECLARATION_INPUTS) + ")$)", "u",
);
export const SITE_ROUTES_TRIGGER = /^(?:config\/site-routes\.json$|config\/public-reference-site-routes\.json$|scripts\/site-routes)/u;

export const ROOT_TYPECHECK_PROJECTS = [
  "tsconfig.app.json",
  "tsconfig.node.json",
  "tsconfig.api.json",
  "tsconfig.mcp.json",
  "tsconfig.tests.json",
] as const;

const CODE_OR_JSON = /\.(?:[cm]?[jt]sx?|json)$/u;
const GLOBAL_TYPECHECK_TRIGGER = /^(?:tsconfig.*\.json$|package\.json$|package-lock\.json$|config\/openlup-source-release-contract\.json$|config\/.*\.json$|packages\/[^/]+\/(?:src\/|package\.json$|tsconfig.*\.json$))/u;
const TESTS_TSCONFIG_EXTRA_FILES = new Set([
  "scripts/packages/fixtures/settings-upgrade-host.ts",
]);
const SRC_TEST_SETUP_FILES = new Set([
  "src/test/setup.ts",
  "src/test/vitestProvidedContext.d.ts",
]);
const APP_IMPORTED_SCRIPTS = new Set([
  "scripts/ci-vitest-duration-keys.ts",
]);
const PACKAGES_SCRIPTS_PATH = /^packages\/[^/]+\/scripts\//u;
const PACKAGES_TEST_PATH = /^packages\/[^/]+\/test\//u;
const SRC_OVERLAY_DISCLOSURE_TEST = /^src\/overlays\/[^/]+\/tests\/starterDisclosureNavigation\.test\.tsx$/u;

/** Pure mapping from changed repository paths to affected root `tsconfig.*.json` projects (fail-closed). */
export function selectTypecheckProjects(changes: readonly Change[]): string[] {
  const selected = new Set<string>();
  const addAll = () => {
    for (const project of ROOT_TYPECHECK_PROJECTS) selected.add(project);
  };
  for (const { path: rawPath } of changes) {
    const path = rawPath.replace(/\\/gu, "/").replace(/^\.\//u, "");
    if (GLOBAL_TYPECHECK_TRIGGER.test(path)) {
      addAll();
      break;
    }
    if (!CODE_OR_JSON.test(path)) continue;
    if (path.startsWith("docs/") || path.startsWith(".github/")) continue;
    if (path === "src/vite-env.d.ts") {
      addAll();
      break;
    }
    if (SRC_TEST_SETUP_FILES.has(path)) {
      selected.add("tsconfig.app.json");
      selected.add("tsconfig.tests.json");
      continue;
    }
    if (TESTS_TSCONFIG_EXTRA_FILES.has(path)) {
      selected.add("tsconfig.tests.json");
      if (path.startsWith("scripts/")) selected.add("tsconfig.node.json");
      continue;
    }
    if (path.startsWith("tests/")) {
      selected.add("tsconfig.tests.json");
      if (!/\.test\.[cm]?[jt]sx?$/u.test(path)) {
        selected.add("tsconfig.api.json");
        if (path.startsWith("tests/helpers/")) selected.add("tsconfig.node.json");
      }
      continue;
    }
    if (path.startsWith("src/")) {
      if (SRC_OVERLAY_DISCLOSURE_TEST.test(path)) {
        selected.add("tsconfig.app.json");
        selected.add("tsconfig.tests.json");
      } else if (isTestEntry(path)) {
        selected.add("tsconfig.app.json");
      } else {
        addAll();
        break;
      }
      continue;
    }
    if (path.startsWith("api/") || path.startsWith("server/")) {
      selected.add("tsconfig.api.json");
      if (!isTestEntry(path)) {
        addAll();
        break;
      }
      continue;
    }
    if (path.startsWith("mcp/")) {
      selected.add("tsconfig.mcp.json");
      if (!isTestEntry(path)) selected.add("tsconfig.tests.json");
      continue;
    }
    if (path === "vite.config.ts") {
      selected.add("tsconfig.node.json");
      continue;
    }
    if (path.startsWith("scripts/")) {
      if (/\.test\.ts$/u.test(path)) continue;
      selected.add("tsconfig.node.json");
      selected.add("tsconfig.api.json");
      selected.add("tsconfig.tests.json");
      if (APP_IMPORTED_SCRIPTS.has(path)) selected.add("tsconfig.app.json");
      continue;
    }
    if (PACKAGES_SCRIPTS_PATH.test(path)) {
      selected.add("tsconfig.node.json");
      continue;
    }
    if (PACKAGES_TEST_PATH.test(path)) {
      selected.add("tsconfig.tests.json");
      continue;
    }
    if (path.startsWith("packages/")) continue;
    addAll();
    break;
  }
  return ROOT_TYPECHECK_PROJECTS.filter((project) => selected.has(project));
}

export async function selectiveTypecheck(changes: readonly Change[], built: boolean): Promise<CheckResult> {
  const selected = selectTypecheckProjects(changes);
  if (selected.length === 0) {
    return { check: "typecheck", status: "SKIP", detail: "no root tsconfig project affected" };
  }
  if (!built) {
    return { check: "typecheck", status: "SKIP", detail: "package build failed" };
  }
  const started = performance.now();
  const { positioned, unpositioned } = await runPublicTypecheckProjects(process.cwd(), selected);
  const elapsedSeconds = Math.round((performance.now() - started) / 1000);
  if (unpositioned.length === 0 && positioned.length === 0) {
    return { check: "typecheck", status: "PASS", detail: `${selected.length} project(s) passed incremental tsc (${selected.join(", ")}) (${elapsedSeconds} s)` };
  }
  const notes = [
    ...unpositioned,
    ...positioned.map((diagnostic) => `${diagnostic.file}(${diagnostic.line},1): error ${diagnostic.code}: ${diagnostic.message}`),
  ];
  return {
    check: "typecheck",
    status: "FAIL",
    detail: `incremental tsc failed in ${selected.join(", ")} (${positioned.length} diagnostic(s), ${unpositioned.length} unpositioned) (${elapsedSeconds} s)`,
    notes: notes.slice(0, 40),
  };
}

export async function typecheck(): Promise<CheckResult> {
  const result = await executeAsync("npm", ["run", "oss:published-tree", "--", "--typecheck"]);
  const detail = lastLine(result.output);
  return result.code === 0 ? { check: "typecheck", status: "PASS", detail } : { check: "typecheck", status: "FAIL", detail, notes: tail(result.output) };
}

/** Repository-relative trigger for core's smoke typecheck, derived from the tsconfig's `include` globs. */
export function coreSmokeTypecheckTrigger(include: readonly string[], base = "packages/core/"): RegExp {
  const glob = (pattern: string) => pattern.split(/(\*\*\/|\*)/u).map((part) => {
    if (part === "**/") return "(?:[^/]+/)*";
    if (part === "*") return "[^/]*";
    return part.replace(/[.+?^${}()|[\]\\]/gu, "\\$&");
  }).join("");
  return new RegExp(`^${glob(base)}(?:${include.map(glob).join("|")})$`, "u");
}

const coreSmokeTrigger = (): RegExp =>
  coreSmokeTypecheckTrigger((JSON.parse(readFileSync(CORE_SMOKE_TSCONFIG, "utf8")) as { include: string[] }).include);

/** The verdict of `npm run typecheck:smoke -w packages/core` over `paths` that triggered it. */
export function coreSmokeTypecheckVerdict(code: number | null, output: string, seconds: number, paths: readonly string[]): CheckResult {
  const check = "core smoke typecheck";
  return code === 0
    ? { check, status: "PASS", detail: `${CORE_SMOKE_TSCONFIG} typechecks after ${paths.length} matching change(s) (${seconds} s)` }
    : { check, status: "FAIL", detail: `npm run typecheck:smoke -w packages/core exited ${code ?? "on a signal"}; fix the type errors below, which hosted install-packages refuses (${seconds} s)`, notes: tail(output) };
}

export async function coreSmokeTypecheck(changes: readonly Change[], built: boolean): Promise<CheckResult> {
  const trigger = coreSmokeTrigger();
  const paths = changes.map(({ path }) => path).filter((path) => trigger.test(path));
  if (paths.length === 0) return { check: "core smoke typecheck", status: "SKIP", detail: `no path included by ${CORE_SMOKE_TSCONFIG} changed` };
  if (!built) return { check: "core smoke typecheck", status: "SKIP", detail: "package build (npm run prelint) failed" };
  const result = await executeAsync("npm", ["run", "typecheck:smoke", "-w", "packages/core"]);
  return coreSmokeTypecheckVerdict(result.code, result.output, result.seconds, paths);
}

export async function astGrep(options?: SpawnOptions): Promise<CheckResult> {
  const result = await executeAsync("npx", ["--no", "--", "ast-grep", "scan", "--error=no-suppress-all", "--error=unused-suppression"], options);
  return result.code === 0
    ? { check: "ast-grep", status: "PASS", detail: `no structural rule errors (${result.seconds} s)` }
    : { check: "ast-grep", status: "FAIL", detail: "structural rule errors", notes: tail(result.output) };
}

export async function astGrepHygiene(options?: SpawnOptions & { cache?: boolean }): Promise<CheckResult> {
  const { cache = false, ...spawnOptions } = options ?? {};
  const runFilewide = async (): Promise<CheckResult> => {
    const result = await executeAsync(process.execPath, ["scripts/ast-grep/check-filewide-ignore.mjs"]);
    return result.code === 0
      ? { check: "ast-grep filewide ignore", status: "PASS", detail: `no file-wide ignores (${result.seconds} s)` }
      : { check: "ast-grep filewide ignore", status: "FAIL", detail: `file-wide ast-grep-ignore check failed (${result.seconds} s)`, notes: tail(result.output) };
  };
  const runRuleTests = async (): Promise<CheckResult> => {
    const result = await executeAsync("npx", ["--no", "--", "ast-grep", "test", "--skip-snapshot-tests"], options ? spawnOptions : undefined);
    return result.code === 0
      ? { check: "ast-grep rule tests", status: "PASS", detail: `rule tests pass (${result.seconds} s)` }
      : { check: "ast-grep rule tests", status: "FAIL", detail: `ast-grep rule tests failed (${result.seconds} s)`, notes: tail(result.output) };
  };
  const cacheOptions = spawnOptions.env ? { env: spawnOptions.env } : undefined;
  const filewide = cache ? await withStaticStageCache("ast-grep filewide ignore", runFilewide, cacheOptions) : await runFilewide();
  if (filewide.status === "FAIL") {
    return { check: "ast-grep hygiene", status: "FAIL", detail: filewide.detail, notes: filewide.notes };
  }
  const tests = cache ? await withStaticStageCache("ast-grep rule tests", runRuleTests, cacheOptions) : await runRuleTests();
  if (tests.status === "FAIL") {
    return { check: "ast-grep hygiene", status: "FAIL", detail: tests.detail, notes: tests.notes };
  }
  return {
    check: "ast-grep hygiene",
    status: "PASS",
    detail: `${filewide.detail}; ${tests.detail}`,
  };
}

export async function eslintChanged(changes: readonly Change[], options?: SpawnOptions): Promise<CheckResult> {
  const files = changes.filter(({ path, deleted }) => !deleted && SCRIPT.test(path)).map(({ path }) => path);
  if (files.length === 0) return { check: "eslint changed", status: "SKIP", detail: "no changed JS/TS files" };
  const needsTypeAware = files.some((file) =>
    TYPE_AWARE_LINT_TARGETS.some((target) => file === target || file.startsWith(`${target}/`)),
  );
  const cacheArgs = processEnvironment.CI === "true"
    ? []
    : needsTypeAware
      ? ["--cache", "--cache-strategy", "content"]
      : ["--cache", "--cache-strategy", "content", "--cache-location", SYNTAX_CACHE_LOCATION];
  const spawnOptions: SpawnOptions | undefined = needsTypeAware
    ? options
    : { ...options, env: { ...(options?.env ?? processEnvironment), OPENLUP_ESLINT_MODE: "syntax" } };
  const result = await executeAsync("npx", ["--no", "--", "eslint", ...cacheArgs, "--", ...files], spawnOptions);
  return result.code === 0
    ? { check: "eslint changed", status: "PASS", detail: `${files.length} changed file(s) passed eslint (${result.seconds} s)` }
    : { check: "eslint changed", status: "FAIL", detail: `eslint failed on ${files.length} changed file(s)`, notes: tail(result.output) };
}

function envWithLocalBin(baseEnv: NodeJS.ProcessEnv = processEnvironment, rootDir = process.cwd()): NodeJS.ProcessEnv {
  const localBin = join(resolve(rootDir), "node_modules", ".bin");
  const currentPath = baseEnv.PATH ?? "";
  const entries = currentPath ? currentPath.split(delimiter) : [];
  if (entries.includes(localBin)) return baseEnv;
  return { ...baseEnv, PATH: currentPath ? `${localBin}${delimiter}${currentPath}` : localBin };
}

/**
 * Fast Docker-free, Git-fixture-free inner-loop unit test check.
 * Uses the static depth-1 affected-test graph (~150 ms) instead of `vitest related`
 * (which builds the entire Vite module graph across 2,700+ test files) and runs
 * matching root unit suites via `run-vitest.mjs --unit run --passWithNoTests`
 * (whose fast-unit profile excludes Docker and Git-fixture suites).
 */
export async function relatedTests(changes: readonly Change[], built: boolean): Promise<CheckResult> {
  if (!built) return { check: "related tests", status: "SKIP", detail: "package build failed" };
  const changedPaths = changes
    .filter(({ path }) => !isPostgresTestFile(path))
    .map(({ path }) => path);
  if (changedPaths.length === 0) return { check: "related tests", status: "SKIP", detail: "no changed non-postgres files" };
  const graph = (findAffectedTests as unknown as (options: {
    changedFiles: string[];
    rootDir: string;
    maxDepth?: number;
    includePostgres?: boolean;
  }) => { runners?: { rootVitest?: string[] } })({
    changedFiles: changedPaths,
    rootDir: process.cwd(),
    maxDepth: 1,
    includePostgres: false,
  });
  const candidates = [...new Set(
    (graph.runners?.rootVitest ?? []).filter((path) => !isPostgresTestFile(path)),
  )].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
  if (candidates.length === 0) {
    return { check: "related tests", status: "SKIP", detail: "no depth-1 non-postgres root unit tests matched" };
  }
  const result = await executeAsync(
    process.execPath,
    ["scripts/run-vitest.mjs", "--unit", "run", "--passWithNoTests", ...candidates],
    { env: envWithLocalBin() },
  );
  if (result.code === 0) {
    if (/\bNo test files found\b/u.test(result.output)) {
      return { check: "related tests", status: "SKIP", detail: `all ${candidates.length} matched file(s) excluded by fast-unit profile (${result.seconds} s)` };
    }
    return { check: "related tests", status: "PASS", detail: `${candidates.length} related unit test file(s) passed (${result.seconds} s)` };
  }
  const failedFiles = extractFailedVitestFiles(result.output);
  const isolate = failedFiles.length > 0
    ? `; isolate with: npx --no -- vitest run ${failedFiles.slice(0, 5).join(" ")}`
    : "";
  return {
    check: "related tests",
    status: "FAIL",
    detail: `related unit tests failed (${candidates.length} file(s))${isolate}`,
    notes: formatHostedFailureNotes(result.output, null),
  };
}

export async function sqlAdmit(changes: readonly Change[]): Promise<CheckResult> {
  const triggers = sqlTreeChanges(changes);
  if (triggers.length === 0) return { check: "sql admit", status: "SKIP", detail: "no SQL under db/ or packages/*/sql/ changed" };
  if (git(["status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignore-submodules=none"], "stdout") !== "") {
    return { check: "sql admit", status: "WARN", detail: "commit or stash uncommitted changes to run npm run sql:admit" };
  }
  const result = await executeAsync("npm", ["run", "sql:admit"]);
  return result.code === 0
    ? { check: "sql admit", status: "PASS", detail: `SQL admission passed (${result.seconds} s)` }
    : { check: "sql admit", status: "FAIL", detail: `npm run sql:admit exited ${result.code ?? "on a signal"}`, notes: tail(result.output) };
}

const RELEASE_GATES_HEADROOM_WARN_RATIO = 0.10;

export async function releaseGatesHeadroom(changes: readonly Change[], typecheckPassed: boolean): Promise<CheckResult> {
  if (!changes.some(({ path }) => path.startsWith("packages/platform/"))) {
    return { check: "release-gates headroom", status: "SKIP", detail: "no packages/platform/ files changed" };
  }
  if (!typecheckPassed) {
    return { check: "release-gates headroom", status: "SKIP", detail: "typecheck build did not complete" };
  }
  const gatesPath = "packages/platform/release-gates.json";
  if (!existsSync(gatesPath)) return { check: "release-gates headroom", status: "SKIP", detail: `${gatesPath} absent` };
  const budget = (JSON.parse(readFileSync(gatesPath, "utf8")) as { pack?: { maxFiles?: number; maxUnpackedBytes?: number } }).pack;
  if (!budget?.maxFiles || !budget?.maxUnpackedBytes) {
    return { check: "release-gates headroom", status: "SKIP", detail: "pack caps unavailable" };
  }
  const result = await executeAsync(
    "npm",
    ["pack", "--dry-run", "--json", "--ignore-scripts", "--workspaces=false"],
    { cwd: resolve("packages/platform") },
  );
  if (result.code !== 0) {
    return { check: "release-gates headroom", status: "WARN", detail: `npm pack --dry-run unavailable (${result.seconds} s)`, notes: tail(result.output) };
  }
  let report: { entryCount?: number; unpackedSize?: number } | undefined;
  try {
    const reports = JSON.parse(result.stdout) as Array<{ entryCount?: number; unpackedSize?: number }>;
    report = Array.isArray(reports) ? reports[0] : undefined;
  } catch {
    report = undefined;
  }
  if (!report || typeof report.entryCount !== "number" || typeof report.unpackedSize !== "number") {
    return { check: "release-gates headroom", status: "WARN", detail: "npm pack --json --dry-run output unreadable" };
  }
  const checks: Array<[string, number, number]> = [
    ["files", report.entryCount, budget.maxFiles],
    ["unpacked bytes", report.unpackedSize, budget.maxUnpackedBytes],
  ];
  const exceeded: string[] = [];
  const low: string[] = [];
  for (const [label, value, limit] of checks) {
    if (value > limit) exceeded.push(`${label} ${value} exceeds cap ${limit}`);
    else if ((limit - value) / limit < RELEASE_GATES_HEADROOM_WARN_RATIO) {
      low.push(`${label} ${value}/${limit} (${((limit - value) / limit * 100).toFixed(1)}% headroom)`);
    }
  }
  if (exceeded.length > 0) {
    return { check: "release-gates headroom", status: "FAIL", detail: `packages/platform pack budget exceeded (${result.seconds} s)`, notes: exceeded };
  }
  if (low.length > 0) {
    return { check: "release-gates headroom", status: "WARN", detail: `packages/platform pack headroom under 10% (${result.seconds} s)`, notes: low };
  }
  return { check: "release-gates headroom", status: "PASS", detail: `packages/platform ${report.entryCount}/${budget.maxFiles} files, ${report.unpackedSize}/${budget.maxUnpackedBytes} unpacked bytes (${result.seconds} s)` };
}

export async function vitestFiles(candidates: readonly string[], config?: string): Promise<string[]> {
  const directory = mkdtempSync(join(tmpdir(), "openlup-preflight-"));
  try {
    const listing = join(directory, "files.json");
    const env: NodeJS.ProcessEnv = { ...processEnvironment, VITEST_SKIP_INSTALL_CHECKS: "1" };
    delete env.OPENLUP_VITEST_EXCLUDE_FILE;
    // `--json` takes an optional path, so it goes after the files.
    const result = await executeAsync("npx", ["--no", "--", "vitest", "list", ...(config ? ["--config", resolve(config), "--root", dirname(config)] : []), ...candidates.map((path) => config ? relative(dirname(config), path) : path), "--filesOnly", `--json=${listing}`], { env });
    if (result.code !== 0) throw new Error(`vitest list failed: ${lastLine(result.output)}`);
    const listed = JSON.parse(readFileSync(listing, "utf8")) as Array<{ file: string }>;
    const discovered = new Set(listed.map(({ file }) => relative(process.cwd(), file).split("\\").join("/")));
    return candidates.filter((path) => discovered.has(path));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

/** Positive discovery from existing runner configurations; this never executes a test. */
export async function separateTestFiles(candidates: readonly string[]): Promise<SeparateTest[]> {
  const configs = git(["ls-files", "--cached", "--others", "--exclude-standard", "-z", "--", "*vitest.config.*", "*playwright*.config.*"]).split("\0").filter(Boolean);
  const found: SeparateTest[] = [];
  for (const config of configs) {
    const directory = dirname(config);
    const files = candidates.filter((path) => !found.some((entry) => entry.path === path)
      && (directory === "." || path.startsWith(`${directory}/`)));
    if (files.length === 0 || config === "vitest.config.ts") continue;
    if (/(?:^|\/)vitest\.config\./u.test(config)) {
      try {
        for (const path of await vitestFiles(files, config)) found.push({ path, command: `npx --no -- vitest list --root ${directory} --config ${basename(config)} --filesOnly` });
      } catch { /* An unavailable owning config leaves explicit missing discovery proof. */ }
    } else {
      // Browser suites retain their explicit setup/profile runner. Listing does
      // not start webServer or browser workers; a config requiring owned setup
      // may refuse, which leaves discovery unconfirmed and actionable below.
      const browserFiles = files.filter((path) => /\.spec\.[cm]?[jt]sx?$/u.test(path));
      if (browserFiles.length === 0) continue;
      const listing = await executeAsync("npx", ["--no", "--", "playwright", "test", "--config", config, "--list", "--reporter=json", ...browserFiles.map((path) => path.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"))]);
      if (listing.code !== 0) continue;
      let report: { config: { rootDir: string }; suites: Array<{ file: string }> };
      try { report = JSON.parse(listing.output); } catch { continue; }
      const listed = new Set(report.suites.map(({ file }) => relative(process.cwd(), resolve(report.config.rootDir, file)).split("\\").join("/")));
      for (const path of browserFiles.filter((path) => listed.has(path))) found.push({ path, command: `npx --no -- playwright test --config ${config} --list` });
    }
  }
  return found;
}

export function testDiscoveryVerdict(selection: TestSelection): CheckResult {
  const notes = selection.separate.map(({ path, command }) => `${path}: separate runner confirmed by ${command}; run its owning package/profile proof`);
  notes.push(...selection.unknown.map((path) => `${path}: not collected by root Vitest or confirmed in a separate runner; check the suffix/location against vitest.config.ts and CONTRIBUTING.md#choose-a-location-and-proof, or demonstrate its owning runner with list --filesOnly / --list`));
  if (selection.unknown.length > 0) return { check: "test discovery", status: "WARN", detail: `${selection.unknown.length} changed test file(s) have no confirmed runner; their execution remains missing proof`, notes };
  return {
    check: "test discovery",
    status: selection.files.length + selection.separate.length > 0 ? "PASS" : "SKIP",
    detail: `${selection.files.length} root Vitest file(s), ${selection.separate.length} confirmed separate-runner file(s); discovery is not execution`,
    notes,
  };
}

type AffectedTestEntry = { path: string; reasons: string[] };
type FindAffectedTestsFn = (options: { changedFiles: string[]; rootDir: string }) => {
  affectedTests: AffectedTestEntry[];
  depthByTest?: Record<string, number>;
  culprits?: FanOutCulprit[];
};

export const AFFECTED_MAX_FILES = 150;
export const AFFECTED_MAX_POSTGRES_FILES = 25;
export const AFFECTED_MAX_ESTIMATED_WALL_MS = 10 * 60 * 1000;
export const HOSTED_TESTS_LOCAL_TIMEOUT_MS = 15 * 60 * 1000;
const HOSTED_VITEST_WORKERS = 3;
const DEFAULT_POSTGRES_DURATION_MS = 45_000;
const HOSTED_BOOT_OVERHEAD_MS = 10_000;
const HIGH_RISK_DURABLE_TRIGGER = /^(?:packages\/platform\/src\/(?:payments|subscriptions|commerce|invoicing|pricing|promotions|identity|data|migrations|job-ledger)\/|packages\/outbox\/src\/|packages\/core\/src\/(?:payment|pricing|promo|subscription|outbox)\/|server\/adapters\/postgres\/|db\/|packages\/[^/]+\/sql\/)/u;
const isPostgresTestFile = (filePath: string): boolean => /^(?:\.\/)?tests\/postgres(?:\/|$)/u.test(filePath);

type ShardWeights = { defaultDurationMs: number; durationsMs: Record<string, number> };
const shardWeightsCache = new Map<string, ShardWeights>();

function loadShardWeights(rootDir: string): ShardWeights {
  const cached = shardWeightsCache.get(rootDir);
  if (cached) return cached;
  let weights: ShardWeights = { defaultDurationMs: 18, durationsMs: {} };
  try {
    const raw = JSON.parse(readFileSync(resolve(rootDir, "config/vitest-shard-weights.json"), "utf8")) as {
      defaultDurationMs?: unknown;
      durationsMs?: unknown;
    };
    weights = {
      defaultDurationMs: typeof raw.defaultDurationMs === "number" && raw.defaultDurationMs > 0 ? raw.defaultDurationMs : 18,
      durationsMs: raw.durationsMs && typeof raw.durationsMs === "object" && !Array.isArray(raw.durationsMs)
        ? (raw.durationsMs as Record<string, number>)
        : {},
    };
  } catch {
    // Missing shard weights fall back to conservative defaults.
  }
  shardWeightsCache.set(rootDir, weights);
  return weights;
}

export type HostedCostEstimate = {
  totalFiles: number;
  postgresFiles: number;
  totalDurationMs: number;
  maxSingleFileMs: number;
  estimatedWallMs: number;
};

export function estimateHostedTestCost(files: readonly string[], rootDir = process.cwd()): HostedCostEstimate {
  const weights = loadShardWeights(rootDir);
  let postgresFiles = 0;
  let totalDurationMs = 0;
  let maxSingleFileMs = 0;
  for (const file of files) {
    const isPg = isPostgresTestFile(file);
    if (isPg) postgresFiles += 1;
    const measured = weights.durationsMs[file];
    const duration = typeof measured === "number" && measured > 0
      ? measured
      : (isPg ? DEFAULT_POSTGRES_DURATION_MS : weights.defaultDurationMs);
    totalDurationMs += duration;
    if (duration > maxSingleFileMs) maxSingleFileMs = duration;
  }
  const estimatedWallMs = files.length === 0
    ? 0
    : Math.max(maxSingleFileMs, Math.ceil(totalDurationMs / HOSTED_VITEST_WORKERS)) + HOSTED_BOOT_OVERHEAD_MS;
  return { totalFiles: files.length, postgresFiles, totalDurationMs, maxSingleFileMs, estimatedWallMs };
}

function budgetExceededReasons(cost: HostedCostEstimate): string[] {
  const reasons: string[] = [];
  if (cost.totalFiles > AFFECTED_MAX_FILES) reasons.push(`${cost.totalFiles} files > ${AFFECTED_MAX_FILES}`);
  if (cost.postgresFiles > AFFECTED_MAX_POSTGRES_FILES) reasons.push(`${cost.postgresFiles} postgres > ${AFFECTED_MAX_POSTGRES_FILES}`);
  if (cost.estimatedWallMs > AFFECTED_MAX_ESTIMATED_WALL_MS) {
    reasons.push(`est. ${(cost.estimatedWallMs / 60_000).toFixed(1)} min > ${AFFECTED_MAX_ESTIMATED_WALL_MS / 60_000} min`);
  }
  return reasons;
}

// Any change can break these repository-wide invariants, which the import graph does not reach.
export const REPOSITORY_INVARIANT_TESTS = [
  "packages/platform/test/packageBoundary.test.ts",
  "packages/platform/test/storefront/exports.test.ts",
  "packages/platform/test/storefront/testing/exports.test.ts",
  "scripts/catalog-document-boundary.test.ts",
  "scripts/ci-test-scope.test.ts",
  "scripts/packages/package-size-policy.test.ts",
  "scripts/preflight.test.ts",
  "scripts/strip-types-entrypoint-specifiers.test.ts",
] as const;

const INVARIANT_SET = new Set<string>(REPOSITORY_INVARIANT_TESTS);

export function narrowAffectedRootFiles(
  rootFiles: readonly string[],
  affectedEntries: readonly AffectedTestEntry[],
  depthByTest: Readonly<Record<string, number>> = {},
  rootDir = process.cwd(),
): {
  files: string[];
  narrowed: boolean;
  narrowedReason?: string;
  deferredFiles: string[];
  deferredPostgresFiles: string[];
  estimatedWallMs: number;
  fullEstimatedWallMs: number;
} {
  const fullCost = estimateHostedTestCost(rootFiles, rootDir);
  const exceeded = budgetExceededReasons(fullCost);
  if (exceeded.length === 0) {
    return { files: [...rootFiles], narrowed: false, deferredFiles: [], deferredPostgresFiles: [], estimatedWallMs: fullCost.estimatedWallMs, fullEstimatedWallMs: fullCost.estimatedWallMs };
  }
  const entryByPath = new Map(affectedEntries.map((entry) => [entry.path, entry]));
  const isCoreHighSignal = (path: string): boolean => {
    if (INVARIANT_SET.has(path)) return true;
    const entry = entryByPath.get(path);
    if (!entry) return true;
    if (entry.reasons.some((r) => r === "direct" || r === "contract-pin" || r === "sibling-test")) return true;
    return (depthByTest[path] ?? 0) <= 1;
  };
  const tier1 = rootFiles.filter((path) => isCoreHighSignal(path) || !isPostgresTestFile(path));
  let kept: string[];
  if (budgetExceededReasons(estimateHostedTestCost(tier1, rootDir)).length === 0) {
    kept = tier1;
  } else {
    const highSignal = rootFiles.filter(isCoreHighSignal);
    if (budgetExceededReasons(estimateHostedTestCost(highSignal, rootDir)).length === 0) {
      kept = highSignal;
    } else {
      const weights = loadShardWeights(rootDir);
      const weightOf = (path: string): number => {
        const measured = weights.durationsMs[path];
        return typeof measured === "number" && measured > 0
          ? measured
          : (isPostgresTestFile(path) ? DEFAULT_POSTGRES_DURATION_MS : weights.defaultDurationMs);
      };
      const priorityOf = (path: string): number => {
        const entry = entryByPath.get(path);
        if (entry && entry.reasons.some((r) => r === "direct" || r === "contract-pin" || r === "sibling-test")) return 0;
        if (INVARIANT_SET.has(path) || !entry) return 1;
        return 2;
      };
      const sorted = [...highSignal].sort((a, b) =>
        (priorityOf(a) - priorityOf(b))
        || ((depthByTest[a] ?? 0) - (depthByTest[b] ?? 0))
        || (weightOf(a) - weightOf(b))
        || (a < b ? -1 : a > b ? 1 : 0));
      const hasPgCandidate = sorted.some(isPostgresTestFile);
      const selected: string[] = [];
      let pickedPg = false;
      for (const candidate of sorted) {
        const isPg = isPostgresTestFile(candidate);
        if (selected.length === 0) {
          selected.push(candidate);
          if (isPg) pickedPg = true;
          continue;
        }
        if (!isPg && hasPgCandidate && !pickedPg && selected.length >= AFFECTED_MAX_FILES - 1) {
          continue;
        }
        if (budgetExceededReasons(estimateHostedTestCost([...selected, candidate], rootDir)).length === 0) {
          selected.push(candidate);
          if (isPg) pickedPg = true;
        }
      }
      const selectedSet = new Set(selected);
      kept = rootFiles.filter((path) => selectedSet.has(path));
    }
  }
  const keptSet = new Set(kept);
  const deferredFiles = rootFiles.filter((path) => !keptSet.has(path));
  const deferredPostgresFiles = deferredFiles
    .filter(isPostgresTestFile)
    .sort((a, b) => ((depthByTest[a] ?? 99) - (depthByTest[b] ?? 99)) || (a < b ? -1 : a > b ? 1 : 0));
  return {
    files: kept,
    narrowed: deferredFiles.length > 0,
    narrowedReason: exceeded.join(", "),
    deferredFiles,
    deferredPostgresFiles,
    estimatedWallMs: estimateHostedTestCost(kept, rootDir).estimatedWallMs,
    fullEstimatedWallMs: fullCost.estimatedWallMs,
  };
}

export function affectedTestCandidates(changes: readonly Change[], rootDir = process.cwd()): string[] {
  const allPaths = changes.map(({ path }) => path);
  if (allPaths.length === 0) return [];
  const direct = changes.filter(({ path, deleted }) => !deleted && isTestEntry(path)).map(({ path }) => path);
  const { affectedTests } = (findAffectedTests as unknown as FindAffectedTestsFn)({ changedFiles: allPaths, rootDir });
  return [...new Set([...direct, ...affectedTests.map(({ path }) => path)])].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

export async function discoverTests(changes: readonly Change[], affected = false, fullAffected = false): Promise<TestSelection> {
  if (!affected) {
    const candidates = changes.filter(({ path, deleted }) => !deleted && isTestEntry(path)).map(({ path }) => path);
    if (candidates.length === 0) return { files: [], separate: [], unknown: [] };
    const files = await vitestFiles(candidates);
    const outside = candidates.filter((path) => !files.includes(path));
    const separate = outside.length > 0 ? await separateTestFiles(outside) : [];
    return { files, separate, unknown: outside.filter((path) => !separate.some((entry) => entry.path === path)) };
  }
  const allPaths = changes.map(({ path }) => path);
  const direct = changes.filter(({ path, deleted }) => !deleted && isTestEntry(path)).map(({ path }) => path);
  const graphResult = allPaths.length > 0
    ? (findAffectedTests as unknown as FindAffectedTestsFn)({ changedFiles: allPaths, rootDir: process.cwd() })
    : { affectedTests: [], depthByTest: {}, culprits: [] };
  const candidates = [...new Set([
    ...direct,
    ...graphResult.affectedTests.map(({ path }) => path),
    ...REPOSITORY_INVARIANT_TESTS.filter((path) => existsSync(path)),
  ])].sort();
  if (candidates.length === 0) return { files: [], separate: [], unknown: [] };
  const rootFiles = await vitestFiles(candidates);
  const outside = candidates.filter((path) => !rootFiles.includes(path));
  const separate = outside.length > 0 ? await separateTestFiles(outside) : [];
  const unknown = outside.filter((path) => !separate.some((entry) => entry.path === path));
  const fullCost = estimateHostedTestCost(rootFiles);
  const highRiskDurableChange = allPaths.some((path) => HIGH_RISK_DURABLE_TRIGGER.test(path));
  const narrowedResult = fullAffected
    ? { files: rootFiles, narrowed: false, narrowedReason: undefined, deferredFiles: [] as string[], deferredPostgresFiles: [] as string[], estimatedWallMs: fullCost.estimatedWallMs, fullEstimatedWallMs: fullCost.estimatedWallMs }
    : narrowAffectedRootFiles(rootFiles, graphResult.affectedTests, graphResult.depthByTest ?? {});
  return {
    files: narrowedResult.files,
    separate,
    unknown,
    affectedMeta: {
      totalAffectedFiles: rootFiles.length,
      narrowed: narrowedResult.narrowed,
      narrowedReason: narrowedResult.narrowedReason,
      deferredFiles: narrowedResult.deferredFiles,
      deferredPostgresFiles: narrowedResult.deferredPostgresFiles,
      culprits: graphResult.culprits ?? [],
      estimatedWallMs: narrowedResult.estimatedWallMs,
      fullEstimatedWallMs: narrowedResult.fullEstimatedWallMs,
      highRiskDurableChange,
    },
  };
}

export function extractFailedVitestFiles(output: string): string[] {
  const failed = new Set<string>();
  for (const match of output.matchAll(/^\s*(?:FAIL|×|❯)\s+([^\s]+\.(?:test|spec)\.[cm]?[jt]sx?)\b/gmu)) {
    failed.add(match[1]);
  }
  return [...failed].sort();
}

export async function hostedTests(selection: TestSelection | undefined, built: boolean, fullAffected = false): Promise<CheckResult> {
  if (!selection) return { check: "hosted tests", status: "FAIL", detail: "test discovery failed; restore discovery before running changed root tests" };
  const { files, affectedMeta } = selection;
  if (files.length === 0) return { check: "hosted tests", status: "SKIP", detail: "no changed root Vitest file; see test discovery for separate runners and missing proof" };
  const cost = estimateHostedTestCost(files);
  const estMin = (cost.estimatedWallMs / 60_000).toFixed(1);
  process.stderr.write(
    `preflight: hosted tests scope: ${files.length} file(s) (${cost.postgresFiles} postgres, ${files.length - cost.postgresFiles} non-postgres), est. ~${estMin} min wall time (${HOSTED_VITEST_WORKERS} workers)\n`,
  );
  if (affectedMeta?.culprits.length) {
    const top = affectedMeta.culprits.slice(0, 3).map((c) => `${c.path} (${c.testCount} tests, ${c.postgresCount} postgres)`).join(", ");
    process.stderr.write(`preflight: top fan-out culprits: ${top}\n`);
  }
  if (affectedMeta?.narrowed) {
    process.stderr.write(
      `preflight: local budget cap narrowed hosted tests to ${files.length}/${affectedMeta.totalAffectedFiles} file(s) (${affectedMeta.narrowedReason}); deferring ${affectedMeta.deferredFiles.length} transitive file(s) to hosted CI\n`,
    );
  }
  if (cost.postgresFiles > 0) {
    const dockerCheck = await executeAsync("docker", ["info"], { timeout: 10_000 });
    if (dockerCheck.code !== 0) {
      return {
        check: "hosted tests",
        status: "FAIL",
        detail: `host fault: Docker daemon unavailable for ${cost.postgresFiles} PostgreSQL test file(s); start Docker and retry once`,
      };
    }
  }
  const result = await executeAsync(
    process.execPath,
    ["scripts/test-hosted.mjs", ...(built ? ["--skip-pretest"] : []), ...files],
    fullAffected ? undefined : { timeout: HOSTED_TESTS_LOCAL_TIMEOUT_MS },
  );
  return hostedTestsVerdict(files, result, affectedMeta, true);
}

/** Skipped and todo cases in Vitest's `Tests` summary lines. */
export const skippedCases = (output: string): number =>
  [...output.matchAll(/^\s*Tests\s+(.*)$/gmu)].reduce((sum, [, summary]) =>
    sum + [...summary.matchAll(/(\d+) (?:skipped|todo)\b/gu)].reduce((count, [, value]) => count + Number(value), 0), 0);

export const HOSTED_TESTS_LOG_PATH = ".context/scratch/preflight-hosted-tests.log";

function persistHostedFailureLog(output: string): string | null {
  if (!output.trim()) return null;
  try {
    const target = resolve(HOSTED_TESTS_LOG_PATH);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, output);
    return HOSTED_TESTS_LOG_PATH;
  } catch {
    return null;
  }
}

export function formatHostedFailureNotes(output: string, logPath: string | null): string[] {
  const lines = output.split(/\r?\n/u).filter((line) => line.trim());
  const failLines = lines.filter((line) => /^\s*(?:FAIL\b|×\s|❯\s|AssertionError:|Error:|TypeError:)/u.test(line));
  const summary: string[] = [];
  if (logPath) summary.push(`full hosted-tests output saved to ${logPath}`);
  const seen = new Set<string>(summary);
  for (const line of failLines.slice(0, 15)) {
    if (!seen.has(line)) { seen.add(line); summary.push(line); }
  }
  for (const line of tail(output, 20)) {
    if (!seen.has(line)) { seen.add(line); summary.push(line); }
  }
  return summary.slice(0, 35);
}

export function hostedTestsVerdict(
  files: readonly string[],
  result: Pick<Outcome, "code" | "output" | "seconds" | "timedOut">,
  meta?: AffectedSelectionMeta,
  persistLog = false,
): CheckResult {
  if (result.timedOut) {
    const logPath = persistLog ? persistHostedFailureLog(result.output) : null;
    return {
      check: "hosted tests",
      status: "FAIL",
      detail: `host/timeout anomaly: hosted tests exceeded the ${HOSTED_TESTS_LOCAL_TIMEOUT_MS / 60_000}-min local ceiling (${files.length} file(s)) — stop, inspect Docker/host load or isolate one file with \`npm run test:hosted -- <file>\`; do NOT retry the full batch or raise the timeout`,
      notes: formatHostedFailureNotes(result.output, logPath),
    };
  }
  if (result.code !== 0) {
    const logPath = persistLog ? persistHostedFailureLog(result.output) : null;
    const failedFiles = extractFailedVitestFiles(result.output);
    const detail = files.length <= 3
      ? `npm run test:hosted -- ${files.join(" ")} exited ${result.code ?? "on a signal"}`
      : failedFiles.length > 0
        ? `${failedFiles.length}/${files.length} file(s) failed (exit ${result.code ?? "on a signal"}); isolate with: npm run test:hosted -- ${failedFiles.slice(0, 5).join(" ")}${failedFiles.length > 5 ? ` (+${failedFiles.length - 5} more)` : ""}`
        : `${files.length} file(s) exited ${result.code ?? "on a signal"}; isolate failing file(s) from the log below with: npm run test:hosted -- <failing-file>`;
    return { check: "hosted tests", status: "FAIL", detail, notes: formatHostedFailureNotes(result.output, logPath) };
  }
  const skipped = skippedCases(result.output);
  if (meta?.narrowed) {
    const savedMin = Math.max(0, (meta.fullEstimatedWallMs - meta.estimatedWallMs) / 60_000).toFixed(1);
    const skippedNote = skipped > 0 ? ` with ${skipped} skipped or todo case(s) (skipped cases are NOT evidence)` : "";
    const notes: string[] = [];
    if (meta.narrowedReason) notes.push(`budget exceeded: ${meta.narrowedReason}`);
    if (meta.culprits.length > 0) {
      notes.push(`top fan-out culprits: ${meta.culprits.slice(0, 3).map((c) => `${c.path} (${c.testCount} tests, ${c.postgresCount} postgres)`).join(", ")}`);
    }
    if (meta.highRiskDurableChange && meta.deferredPostgresFiles.length > 0) {
      const sample = meta.deferredPostgresFiles.slice(0, 5);
      notes.push(`mandatory local real-PG check: ${meta.deferredPostgresFiles.length} tests/postgres/ file(s) were deferred while high-risk durable/money/auth/SQL paths changed; auto-narrowing does NOT satisfy the mandatory local real-PG witness rule — run the owning witness explicitly, e.g.: npm run test:hosted -- ${sample.join(" ")}`);
    }
    return {
      check: "hosted tests",
      status: "WARN",
      detail: `local budget cap narrowed scope to ${files.length}/${meta.totalAffectedFiles} file(s) (saved est. ~${savedMin} min); ${files.length} file(s) passed${skippedNote} (${result.seconds} s). Remaining ${meta.deferredFiles.length} transitive file(s) are deferred to hosted CI (10 shards) — do NOT expand locally; record this summary in the task record and push`,
      notes,
    };
  }
  return skipped > 0
    ? { check: "hosted tests", status: "WARN", detail: `${files.length} file(s) passed in hosted parity with ${skipped} skipped or todo case(s) (${result.seconds} s); a skipped case proves nothing, so run it with its prerequisite or record the missing proof` }
    : { check: "hosted tests", status: "PASS", detail: `${files.length} file(s) passed in hosted parity (${result.seconds} s)` };
}

export async function runTriggeredGuard(
  check: string,
  changes: readonly Change[],
  trigger: RegExp,
  args: readonly string[],
  skipDetail: string,
  options?: SpawnOptions & { timeout?: number },
): Promise<CheckResult> {
  if (!changes.some(({ path }) => trigger.test(path))) return { check, status: "SKIP", detail: skipDetail };
  const result = await executeAsync(process.execPath, args, options);
  return result.code === 0
    ? { check, status: "PASS", detail: `passed (${result.seconds} s)` }
    : { check, status: "FAIL", detail: `node ${args.join(" ")} exited ${result.code ?? "on a signal"}`, notes: tail(result.output) };
}

const AREA_EXCLUDED_TESTS = new Set([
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
]);
const CATALOG_BOUNDARY_TEST = "scripts/catalog-document-boundary.test.ts";
const CATALOG_BOUNDARY_PREFIXES = [
  "packages/platform/src/catalog/",
  "packages/core/src/catalog/",
  "src/domains/catalog/",
  "server/domains/catalog/",
  "db/platform/",
  "server/adapters/postgres/",
  "scripts/",
  "docs/",
];

/** Docker-free, consumer-pack-free area tooling guard tests triggered by `changedPaths`. */
export function areaGuardTests(changedPaths: readonly string[]): string[] {
  if (changedPaths.length === 0) return [];
  const excluded = new Set(excludedToolingTests(changedPaths));
  const selected = new Set(
    Object.keys(TOOLING_INPUTS).filter(
      (test) => !excluded.has(test) && !AREA_EXCLUDED_TESTS.has(test) && !test.startsWith("tests/postgres/"),
    ),
  );
  if (changedPaths.some(path => CLIENT_DECLARATION_INPUTS.includes(path)
    || (path.startsWith("examples/neutral-store/") && CLIENT_SECRET_BOUNDARY_TRIGGER.test(path)))) {
    selected.add("scripts/check-client-secret-boundary.test.ts");
  }
  if (changedPaths.some((path) => CATALOG_BOUNDARY_PREFIXES.some((prefix) => path.startsWith(prefix)))) {
    selected.add(CATALOG_BOUNDARY_TEST);
  }
  return [...selected].sort();
}

export async function areaToolingGuards(changes: readonly Change[]): Promise<CheckResult> {
  const files = areaGuardTests([...new Set(changes.map(({ path }) => path))]);
  if (files.length === 0) return { check: "area guards", status: "SKIP", detail: "no area tooling guard tests triggered" };
  const result = await executeAsync(process.execPath, ["scripts/test-hosted.mjs", ...files]);
  return result.code === 0
    ? { check: "area guards", status: "PASS", detail: `${files.length} area guard file(s) passed in hosted parity (${result.seconds} s)` }
    : { check: "area guards", status: "FAIL", detail: `npm run test:hosted -- ${files.join(" ")} exited ${result.code ?? "on a signal"}`, notes: tail(result.output, 60) };
}
