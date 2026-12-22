// Local checks before review. The default checks the change since the fork
// point plus working-tree edits; --fast runs the cheap readiness gate;
// --area runs ESLint, Docker-free area tooling guards, and SQL admission;
// --affected adds affected and repository-wide tests and the publication policy check.
import { env as processEnvironment } from "node:process";
import { pathToFileURL } from "node:url";

import { checkHostToolchain, git } from "./preflight/exec.ts";
import { areaPreflight, checkPreflight, defaultPreflight, fastPreflight } from "./preflight/modes.ts";
import { print, printTimings, runTimedCheck, type CheckTiming } from "./preflight/types.ts";

export {
  AFFECTED_MAX_ESTIMATED_WALL_MS,
  AFFECTED_MAX_FILES,
  AFFECTED_MAX_POSTGRES_FILES,
  CLIENT_SECRET_BOUNDARY_TRIGGER,
  CORE_SMOKE_TSCONFIG,
  GUIDE_TRIGGER,
  HOSTED_TESTS_LOCAL_TIMEOUT_MS,
  REPOSITORY_INVARIANT_TESTS,
  ROOT_TYPECHECK_PROJECTS,
  SITE_ROUTES_TRIGGER,
  affectedTestCandidates,
  areaGuardTests,
  coreSmokeTypecheckTrigger,
  coreSmokeTypecheckVerdict,
  estimateHostedTestCost,
  extractFailedVitestFiles,
  hostedTestsVerdict,
  narrowAffectedRootFiles,
  relatedTests,
  selectTypecheckProjects,
  selectiveTypecheck,
  separateTestFiles,
  skippedCases,
  testDiscoveryVerdict,
  vitestFiles,
} from "./preflight/checks.ts";
export {
  DATE_WINDOW_DAYS,
  SHORT_EXPIRY_SECONDS,
  addedLines,
  isTestEntry,
  isTestFile,
  missingFragments,
  nearDates,
  neutralityVerdict,
  releasedPackageSource,
  removedLines,
  shortExpiries,
  skipMarkers,
  sqlTreeChanges,
  testChangeCheck,
  testRemovals,
} from "./preflight/diff-checks.ts";
export { parseNameStatus } from "./preflight/exec.ts";
export {
  MIGRATION_MANIFEST_TRIGGER,
  checkMigrationManifestAndInventory,
  detectInventoryTailAnchor,
  inventoryClosureDigest,
} from "./preflight/inventory.ts";
export {
  formatCheckLine,
  formatFailureDigest,
  type AddedLine,
  type Change,
  type CheckResult,
  type Finding,
  type Status,
} from "./preflight/types.ts";

const PREFLIGHT_HELP = `Usage:
  node --experimental-strip-types scripts/preflight.ts [--check | --fast | --area | --affected [--full-affected]]
  node --experimental-strip-types scripts/preflight.ts --help

Options:
  --check          Fast edit-time inner loop (incremental build, cached eslint, ast-grep scan, depth-1 unit tests)
  --fast           Run the fast readiness gate on a clean committed checkout
  --area           Run ESLint, migration manifest, area tooling guards, and SQL admission
  --affected       Include affected and repository-wide tests (budget-capped) and publication policy check
  --full-affected  Maintainer-only with --affected: disable the local budget cap and 15-min timeout (agents must not use locally)
  --help, -h       Show this help message`;

export async function main(now: Date, args: readonly string[] = []): Promise<number> {
  if (args.includes("--help") || args.includes("-h")) {
    console.log(PREFLIGHT_HELP);
    return 0;
  }
  const started = performance.now();
  const check = args.includes("--check");
  const fast = args.includes("--fast");
  const area = args.includes("--area");
  const affected = args.includes("--affected");
  const fullAffected = args.includes("--full-affected");
  if ((fast && area) || (fast && affected) || (area && affected)) {
    console.error("preflight: --fast, --area, and --affected are mutually exclusive");
    return 2;
  }
  if (check && (fast || area || affected)) {
    console.error("preflight: --check cannot be combined with --fast, --area, or --affected");
    return 2;
  }
  if (fullAffected && !affected) {
    console.error("preflight: --full-affected requires --affected");
    return 2;
  }
  const optionalLocks = processEnvironment.GIT_OPTIONAL_LOCKS;
  processEnvironment.GIT_OPTIONAL_LOCKS = "0";
  try {
    process.chdir(git(["rev-parse", "--show-toplevel"], "stdout").trim());
    const host = await runTimedCheck("toolchain", () => checkHostToolchain(fast));
    const toolchain = host.outcome[0]!;
    print(toolchain);
    const timings: CheckTiming[] = [host];
    if (toolchain.status === "FAIL") {
      printTimings(started, timings);
      if (fast) console.log(JSON.stringify({ preflight: "fast", result: "fail", head: git(["rev-parse", "HEAD"], "stdout").trim(), failed: ["toolchain"] }));
      return 1;
    }
    if (check) return await checkPreflight(started, timings, toolchain);
    if (fast) return await fastPreflight(now, started, timings);
    if (area) return await areaPreflight(started, timings, toolchain);
    return await defaultPreflight(now, started, timings, toolchain, affected, fullAffected);
  } finally {
    if (optionalLocks === undefined) delete processEnvironment.GIT_OPTIONAL_LOCKS;
    else processEnvironment.GIT_OPTIONAL_LOCKS = optionalLocks;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(new Date(), process.argv.slice(2)).then(
    (code) => { process.exitCode = code; },
    (error: unknown) => { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; },
  );
}
