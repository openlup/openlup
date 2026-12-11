import { type SpawnOptions } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { env as processEnvironment } from "node:process";

import { findAffectedTests } from "../affected-tests.mjs";
import { TOOLING_INPUTS, excludedToolingTests } from "../ci-test-scope.mjs";
import { SCRIPT, isTestEntry, sqlTreeChanges } from "./diff-checks.ts";
import { execute, executeAsync, git } from "./exec.ts";
import { lastLine, tail, type Change, type CheckResult, type Outcome, type SeparateTest, type TestSelection } from "./types.ts";

export const CORE_SMOKE_TSCONFIG = "packages/core/tsconfig.smoke.json";
export const GUIDE_TRIGGER = /^(?:AGENTS\.md$|CONTRIBUTING\.md$|packages\/[^/]+\/(?:api\/|src\/|sql\/.*\.sql$|(?:AGENTS|README)\.md$|(?:package|release-gates)\.json$)|packages\/core\/(?:docs\/guide\/|scripts\/(?:documentation[^/]*|public-api-config)\.ts$)|packages\/platform\/settings-refusals\.json$|packages\/ui\/smoke\/neutrality\.ts$|config\/(?:environment-variables|documentation-guide-allowlist)\.json$)/u;
export const PACKAGE_MANIFEST_TRIGGER = /^(?:packages\/[^/]+\/package\.json|config\/openlup-packages\.json)$/u;
export const CLIENT_SECRET_BOUNDARY_TRIGGER = /^(?:src\/|server\/|api\/|config\/environment-variables\.json$|scripts\/check-client-secret-boundary\.ts$)/u;
export const SITE_ROUTES_TRIGGER = /^(?:config\/site-routes\.json$|config\/public-reference-site-routes\.json$|scripts\/site-routes)/u;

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

export async function astGrepHygiene(options?: SpawnOptions): Promise<CheckResult> {
  const filewide = await executeAsync(process.execPath, ["scripts/ast-grep/check-filewide-ignore.mjs"]);
  if (filewide.code !== 0) {
    return { check: "ast-grep hygiene", status: "FAIL", detail: `file-wide ast-grep-ignore check failed (${filewide.seconds} s)`, notes: tail(filewide.output) };
  }
  const tests = await executeAsync("npx", ["--no", "--", "ast-grep", "test", "--skip-snapshot-tests"], options);
  const seconds = filewide.seconds + tests.seconds;
  return tests.code === 0
    ? { check: "ast-grep hygiene", status: "PASS", detail: `no file-wide ignores and rule tests pass (${seconds} s)` }
    : { check: "ast-grep hygiene", status: "FAIL", detail: `ast-grep rule tests failed (${seconds} s)`, notes: tail(tests.output) };
}

export async function eslintChanged(changes: readonly Change[], options?: SpawnOptions): Promise<CheckResult> {
  const files = changes.filter(({ path, deleted }) => !deleted && SCRIPT.test(path)).map(({ path }) => path);
  if (files.length === 0) return { check: "eslint changed", status: "SKIP", detail: "no changed JS/TS files" };
  const cacheArgs = processEnvironment.CI === "true" ? [] : ["--cache", "--cache-strategy", "content"];
  const result = await executeAsync("npx", ["--no", "--", "eslint", ...cacheArgs, "--", ...files], options);
  return result.code === 0
    ? { check: "eslint changed", status: "PASS", detail: `${files.length} changed file(s) passed eslint (${result.seconds} s)` }
    : { check: "eslint changed", status: "FAIL", detail: `eslint failed on ${files.length} changed file(s)`, notes: tail(result.output) };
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

export function vitestFiles(candidates: readonly string[], config?: string): string[] {
  const directory = mkdtempSync(join(tmpdir(), "openlup-preflight-"));
  try {
    const listing = join(directory, "files.json");
    const env: NodeJS.ProcessEnv = { ...processEnvironment, VITEST_SKIP_INSTALL_CHECKS: "1" };
    delete env.OPENLUP_VITEST_EXCLUDE_FILE;
    // `--json` takes an optional path, so it goes after the files.
    const result = execute("npx", ["--no", "--", "vitest", "list", ...(config ? ["--config", resolve(config), "--root", dirname(config)] : []), ...candidates.map((path) => config ? relative(dirname(config), path) : path), "--filesOnly", `--json=${listing}`], { env });
    if (result.code !== 0) throw new Error(`vitest list failed: ${lastLine(result.output)}`);
    const listed = JSON.parse(readFileSync(listing, "utf8")) as Array<{ file: string }>;
    const discovered = new Set(listed.map(({ file }) => relative(process.cwd(), file).split("\\").join("/")));
    return candidates.filter((path) => discovered.has(path));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

/** Positive discovery from existing runner configurations; this never executes a test. */
export function separateTestFiles(candidates: readonly string[]): SeparateTest[] {
  const configs = git(["ls-files", "--cached", "--others", "--exclude-standard", "-z", "--", "*vitest.config.*", "*playwright*.config.*"]).split("\0").filter(Boolean);
  const found: SeparateTest[] = [];
  for (const config of configs) {
    const directory = dirname(config);
    const files = candidates.filter((path) => !found.some((entry) => entry.path === path)
      && (directory === "." || path.startsWith(`${directory}/`)));
    if (files.length === 0 || config === "vitest.config.ts") continue;
    if (/(?:^|\/)vitest\.config\./u.test(config)) {
      try {
        for (const path of vitestFiles(files, config)) found.push({ path, command: `npx --no -- vitest list --root ${directory} --config ${basename(config)} --filesOnly` });
      } catch { /* An unavailable owning config leaves explicit missing discovery proof. */ }
    } else {
      // Browser suites retain their explicit setup/profile runner. Listing does
      // not start webServer or browser workers; a config requiring owned setup
      // may refuse, which leaves discovery unconfirmed and actionable below.
      const browserFiles = files.filter((path) => /\.spec\.[cm]?[jt]sx?$/u.test(path));
      if (browserFiles.length === 0) continue;
      const listing = execute("npx", ["--no", "--", "playwright", "test", "--config", config, "--list", "--reporter=json", ...browserFiles.map((path) => path.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"))]);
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

type FindAffectedTestsFn = (options: { changedFiles: string[]; rootDir: string }) => {
  affectedTests: Array<{ path: string; reasons: string[] }>;
};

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

export function affectedTestCandidates(changes: readonly Change[], rootDir = process.cwd()): string[] {
  const allPaths = changes.map(({ path }) => path);
  if (allPaths.length === 0) return [];
  const direct = changes.filter(({ path, deleted }) => !deleted && isTestEntry(path)).map(({ path }) => path);
  const { affectedTests } = (findAffectedTests as unknown as FindAffectedTestsFn)({ changedFiles: allPaths, rootDir });
  return [...new Set([...direct, ...affectedTests.map(({ path }) => path)])].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

export function discoverTests(changes: readonly Change[], affected = false): TestSelection {
  const candidates = affected
    ? [...new Set([
      ...affectedTestCandidates(changes),
      ...REPOSITORY_INVARIANT_TESTS.filter((path) => existsSync(path)),
    ])].sort()
    : changes.filter(({ path, deleted }) => !deleted && isTestEntry(path)).map(({ path }) => path);
  if (candidates.length === 0) return { files: [], separate: [], unknown: [] };
  const files = vitestFiles(candidates);
  const outside = candidates.filter((path) => !files.includes(path));
  const separate = outside.length > 0 ? separateTestFiles(outside) : [];
  return { files, separate, unknown: outside.filter((path) => !separate.some((entry) => entry.path === path)) };
}

export async function hostedTests(selection: TestSelection | undefined, built: boolean): Promise<CheckResult> {
  if (!selection) return { check: "hosted tests", status: "FAIL", detail: "test discovery failed; restore discovery before running changed root tests" };
  const { files } = selection;
  if (files.length === 0) return { check: "hosted tests", status: "SKIP", detail: "no changed root Vitest file; see test discovery for separate runners and missing proof" };
  const result = await executeAsync(process.execPath, ["scripts/test-hosted.mjs", ...(built ? ["--skip-pretest"] : []), ...files]);
  return hostedTestsVerdict(files, result);
}

/** Skipped and todo cases in Vitest's `Tests` summary lines. */
export const skippedCases = (output: string): number =>
  [...output.matchAll(/^\s*Tests\s+(.*)$/gmu)].reduce((sum, [, summary]) =>
    sum + [...summary.matchAll(/(\d+) (?:skipped|todo)\b/gu)].reduce((count, [, value]) => count + Number(value), 0), 0);

export function hostedTestsVerdict(files: readonly string[], result: Pick<Outcome, "code" | "output" | "seconds">): CheckResult {
  if (result.code !== 0) return { check: "hosted tests", status: "FAIL", detail: `npm run test:hosted -- ${files.join(" ")} exited ${result.code ?? "on a signal"}`, notes: tail(result.output, 60) };
  const skipped = skippedCases(result.output);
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
  "scripts/agent-review-derived-carriers.test.ts",
  "scripts/agent-review-derived-inventory.test.ts",
  "scripts/agent-review-derived-notes.test.ts",
  "scripts/agent-review-derived-reslot-overlap.test.ts",
  "scripts/agent-review-derived-slots.test.ts",
  "scripts/packages/outbox-consumer-proof.test.ts",
  "scripts/packages/distribution-cli-proof.test.ts",
  "scripts/packages/distribution-cli-settings.test.ts",
  "scripts/packages/platform-cold-consumer.test.ts",
  "scripts/packages/reference-delegation-consumer.test.ts",
  "scripts/preflight-integration-cold-api.test.ts",
  "scripts/preflight-integration-settings-cold.test.ts",
  "scripts/preflight-integration-settings.test.ts",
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
