import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { env as processEnvironment } from "node:process";

import { carrierLocale, carrierNpmCli, carrierPlan, readReportOwners } from "../agent-review-landing.mjs";
import { readCommits, signOffVerdict } from "../dco-signoff-check.ts";
import {
  CLIENT_SECRET_BOUNDARY_TRIGGER,
  GUIDE_TRIGGER,
  PACKAGE_MANIFEST_TRIGGER,
  SITE_ROUTES_TRIGGER,
  areaToolingGuards,
  astGrep,
  astGrepHygiene,
  coreSmokeTypecheck,
  discoverTests,
  eslintChanged,
  hostedTests,
  relatedTests,
  releaseGatesHeadroom,
  runTriggeredGuard,
  selectiveTypecheck,
  sqlAdmit,
  testDiscoveryVerdict,
  typecheck,
} from "./checks.ts";
import {
  NEUTRALITY_INCREASE,
  changedTestLines,
  fragments,
  gitleaks,
  neutrality,
  removedTestLines,
  settingsCandidateGuard,
  testChangeCheck,
  testLineChecks,
} from "./diff-checks.ts";
import {
  STACK_BASE_SHA,
  command,
  executeAsync,
  git,
  parseNameStatus,
  preflightConcurrency,
  publicationBaseArgs,
  readForkChanges,
  runBounded,
  runCheckWaves,
} from "./exec.ts";
import { checkMigrationManifestAndInventory, inventory, migrationManifestGuard } from "./inventory.ts";
import { withStaticStageCache } from "./static-cache.ts";
import {
  elapsed,
  lastLine,
  print,
  printTimings,
  runTimedCheck,
  type Change,
  type CheckResult,
  type CheckTiming,
  type TestSelection,
  type TimedCheck,
} from "./types.ts";

export async function fastPreflight(now: Date, started: number, timings: CheckTiming[]): Promise<number> {
  const head = git(["rev-parse", "HEAD"], "stdout").trim();
  if ((await executeAsync("git", ["fetch", "origin", "main"], { timeout: 5_000 })).code !== 0) {
    console.error("preflight: git fetch origin main failed. Using local origin/main.");
  }
  const offlineNpm = { env: { ...processEnvironment, ...carrierLocale, npm_config_offline: "true", npm_config_update_notifier: "false" } };
  const npmInvocation = "preflight -- --fast";
  let fork: string | undefined;
  const forkPoint = (): string => (fork ??= git(["merge-base", "HEAD", "origin/main"], "stdout").trim());
  let cachedChanges: Change[] | undefined;
  const fastChanges = (): Change[] => (cachedChanges ??= parseNameStatus(git(["diff", "--name-status", "--no-renames", "-z", forkPoint(), "HEAD"], "stdout")));
  const cleanStarted = performance.now();
  const clean = !git(["status", "--porcelain", "--untracked-files=all"], "stdout").trim();
  const cleanEntry: TimedCheck = {
    name: "clean", milliseconds: elapsed(cleanStarted),
    outcome: [{ check: "clean", status: clean ? "PASS" : "FAIL", detail: "worktree has uncommitted changes. Commit or remove them." }],
  };
  const checkCarrier = async (check: string, bin: string, args: string[], remedy?: string): Promise<CheckResult> => {
    const result = await command(check, bin, args, offlineNpm);
    if (result.status === "FAIL") {
      const message = result.notes?.find(line => line.startsWith("Error: "))?.slice("Error: ".length) ?? result.detail;
      result.detail = remedy ? `${message}. ${remedy}` : message;
    }
    return result;
  };
  const carrierChecks = async (): Promise<CheckResult[]> => {
    if (!clean) return [{ check: "carriers", status: "SKIP", detail: "clean committed checkout required" }];
    const { builds, reports, settings } = carrierPlan(readReportOwners(process.cwd()), fastChanges().map(({ path }) => path));
    if (!builds.length) return [{ check: "carriers", status: "SKIP", detail: "no report or settings inputs changed" }];
    const buildDirectories = JSON.stringify(builds.map(({ directory }: { directory: string }) => directory));
    const prerequisites = await checkCarrier("carrier prerequisites", process.execPath, ["--input-type=module", "-e",
      `import { assertCarrierBuildOutputs, assertCarrierToolchain } from './scripts/agent-review-landing.mjs';
        await assertCarrierBuildOutputs(process.cwd(), ${buildDirectories});
        assertCarrierToolchain(process.cwd(), ${JSON.stringify(npmInvocation)});`],
    "Use the required Node and npm majors and run npm ci in this checkout.");
    const results = [prerequisites];
    if (prerequisites.status === "FAIL") return results;
    const npmCli = carrierNpmCli(npmInvocation);
    for (const { name } of builds) {
      const build = await checkCarrier(`carrier build ${name}`, process.execPath, [npmCli, "run", "build", `--workspace=${name}`], "Fix the workspace build before checking carrier bytes.");
      results.push(build);
      if (build.status === "FAIL") return results;
    }
    for (const { name } of reports) results.push(await checkCarrier(`api:check ${name}`, process.execPath, [npmCli, "run", "api:check", `--workspace=${name}`]));
    if (settings) results.push(await checkCarrier("settings-catalogue", process.execPath, ["scripts/settings-catalogue.ts"], "Run node scripts/settings-catalogue.ts --write."));
    return results;
  };
  // Precompute shared fork-point and changed-paths before the parallel read-only wave.
  let forkError: string | undefined;
  try {
    forkPoint();
    fastChanges();
  } catch (error) {
    forkError = (error as Error).message;
  }
  const requireFork = (): string => {
    if (forkError) throw new Error(forkError);
    return forkPoint();
  };
  const requireChanges = (): Change[] => {
    if (forkError) throw new Error(forkError);
    return fastChanges();
  };
  // Wave 1: read-only checks run with bounded concurrency; buffered results emit in canonical order.
  const wave1Specs: ReadonlyArray<readonly [string, () => Promise<CheckResult | CheckResult[]> | CheckResult | CheckResult[]]> = [
    ["merge-clean", async () => {
      const stackBase = processEnvironment.OPENLUP_STACK_BASE;
      if (stackBase !== undefined && STACK_BASE_SHA.test(stackBase)
        && (await executeAsync("git", ["merge-base", "--is-ancestor", stackBase, "HEAD"])).code === 0
        && (await executeAsync("git", ["merge-base", "--is-ancestor", stackBase, "origin/main"])).code === 1) {
        return { check: "merge-clean", status: "SKIP", detail: "OPENLUP_STACK_BASE absent from main; merge-tree skipped. After squash use node scripts/agent-review-replay-stack.mjs" };
      }
      return command("merge-clean", "git", ["merge-tree", "--write-tree", "origin/main", "HEAD"]);
    }],
    ["neutrality", () => neutrality(requireFork())],
    ["ui-neutrality", () => command("ui-neutrality", process.execPath, ["--experimental-strip-types", "packages/ui/smoke/neutrality.ts"])],
    ["ast-grep", () => astGrep(offlineNpm)],
    ["ast-grep-hygiene", () => astGrepHygiene(offlineNpm)],
    ["eslint-changed", () => eslintChanged(requireChanges(), offlineNpm)],
    ["client-secret-boundary", () => runTriggeredGuard(
      "client-secret-boundary", requireChanges(), CLIENT_SECRET_BOUNDARY_TRIGGER,
      ["--experimental-strip-types", "scripts/check-client-secret-boundary.ts"],
      "no client-secret-boundary inputs changed", offlineNpm,
    )],
    ["site-routes", () => runTriggeredGuard(
      "site-routes", requireChanges(), SITE_ROUTES_TRIGGER,
      ["scripts/site-routes.mjs", "--public-reference"],
      "no site route inputs changed", offlineNpm,
    )],
    ["publication", async () => {
      const npmCli = carrierNpmCli(npmInvocation);
      const result = await command("publication", process.execPath, [npmCli, "run", "oss:published-tree", "--", "--self-check",
        ...publicationBaseArgs(requireFork),
      ], offlineNpm);
      const missing = result.notes?.find(line => /materialized output inventory mismatch .*; extra (?!none\))/u.test(line));
      if (missing) result.detail = `${missing}. Add the reviewed classification in config/openlup-publication-catalog.json.`;
      return result;
    }],
    ["migration projection", () => {
      if (!clean) return { check: "migration projection", status: "SKIP", detail: "clean committed checkout required" };
      const errors = checkMigrationManifestAndInventory(process.cwd());
      return { check: "migration projection", status: errors.length ? "FAIL" : "PASS", detail: errors[0] ?? "fresh", notes: errors };
    }],
    ["fragments", () => fragments(requireChanges())],
    ["settings-candidates", () => settingsCandidateGuard(requireFork(), requireChanges(), new Set(), "HEAD")],
    ["test-lines", () => {
      const added = changedTestLines(requireFork(), requireChanges(), new Set(), "HEAD");
      return [...testLineChecks(added, now), testChangeCheck(removedTestLines(requireFork(), requireChanges(), new Set(), "HEAD"), added)];
    }],
    ["gitleaks", () => gitleaks(requireFork(), [])],
    ["guide-check", () => requireChanges().some(({ path }) => GUIDE_TRIGGER.test(path))
      ? command("guide-check", process.execPath, ["--experimental-strip-types", "packages/core/scripts/documentation-contract.ts", "--check-guide", "packages/core"], offlineNpm)
      : { check: "guide-check", status: "SKIP", detail: "no guide or rule files changed" }],
    ["package-manifest", () => requireChanges().some(({ path }) => PACKAGE_MANIFEST_TRIGGER.test(path))
      ? command("package-manifest", "npm", ["run", "packages:check", "--", "--manifest-only"], offlineNpm)
      : { check: "package-manifest", status: "SKIP", detail: "no package manifests or config/openlup-packages.json changed" }],
    ["dco", () => {
      const upstream = git(["rev-parse", "origin/main"], "stdout").trim();
      const commits = readCommits(process.cwd(), upstream, head);
      const { missing } = signOffVerdict(commits);
      return {
        check: "dco",
        status: missing.length ? "FAIL" : "PASS",
        detail: `missing Signed-off-by on ${missing.map(({ sha }) => sha.slice(0, 12)).join(", ")}`,
      };
    }],
  ];
  const [
    mergeCleanEntry,
    neutralityEntry,
    uiNeutralityEntry,
    astGrepEntry,
    astGrepHygieneEntry,
    eslintChangedEntry,
    clientSecretBoundaryEntry,
    siteRoutesEntry,
    publicationEntry,
    migrationProjectionEntry,
    fragmentsEntry,
    settingsCandidatesEntry,
    testLinesEntry,
    gitleaksEntry,
    guideCheckEntry,
    packageManifestEntry,
    dcoEntry,
  ] = await runBounded(wave1Specs, preflightConcurrency(), ([name, work]) => runTimedCheck(name, work));
  // Wave 2: carrier builds mutate packages/*/dist/, so run after Wave 1 finishes.
  const carriersEntry = await runTimedCheck("carriers", carrierChecks);

  const ordered: TimedCheck[] = [
    cleanEntry, mergeCleanEntry, neutralityEntry, uiNeutralityEntry, astGrepEntry, astGrepHygieneEntry,
    eslintChangedEntry, clientSecretBoundaryEntry, siteRoutesEntry,
    publicationEntry, carriersEntry, migrationProjectionEntry, fragmentsEntry, settingsCandidatesEntry,
    testLinesEntry, gitleaksEntry, guideCheckEntry, packageManifestEntry, dcoEntry,
  ];
  const failed: string[] = [];
  for (const { name, outcome } of ordered) {
    for (const result of outcome) {
      const label = outcome.length > 1 || name === "carriers" ? result.check : name;
      if (result.status === "PASS") {
        console.log(`${label}: ok`);
        continue;
      }
      if (result.status === "SKIP") {
        console.log(`${label}: skip ${lastLine(result.detail)}`);
        continue;
      }
      if (result.status === "WARN") {
        console.log(`${label}: warn ${lastLine(result.detail)}`);
        for (const line of (result.notes ?? []).slice(-15)) console.log(`    ${line}`);
        continue;
      }
      failed.push(label);
      const notes = result.notes ?? [];
      const increases = label === "neutrality" ? notes.filter((line) => NEUTRALITY_INCREASE.test(line)) : [];
      const detail = label === "neutrality" && !increases.length ? notes[0] ?? result.detail : result.detail;
      console.log(`${label}: FAIL ${lastLine(detail)}`);
      for (const line of increases.length ? increases : notes.slice(-15)) console.log(`    ${line}`);
    }
  }
  printTimings(started, [...timings, ...ordered]);
  console.log(JSON.stringify({ preflight: "fast", result: failed.length ? "fail" : "pass", head, failed }));
  return failed.length ? 1 : 0;
}

export async function checkPreflight(started: number, timings: CheckTiming[], toolchain: CheckResult): Promise<number> {
  const fork = readForkChanges();
  if ("error" in fork) {
    print(fork.error);
    printTimings(started, timings);
    return 1;
  }
  const { changes } = fork;
  let built = false;
  return runCheckWaves(started, timings, toolchain, [
    {
      parallel: false,
      checks: [
        ["package build", async () => {
          const result = await executeAsync(process.execPath, ["scripts/build-packages-incremental.mjs"]);
          built = result.code === 0;
          return result.code === 0
            ? { check: "package build", status: "PASS", detail: `packages up to date (${result.seconds} s)` }
            : { check: "package build", status: "FAIL", detail: lastLine(result.output) || "package build failed", notes: result.output.split("\n").filter((line) => line.trim()).slice(-20) };
        }],
      ],
    },
    {
      parallel: true,
      checks: [
        ["eslint changed", () => eslintChanged(changes)],
        ["ast-grep", () => withStaticStageCache("ast-grep", () => astGrep())],
        ["typecheck", () => selectiveTypecheck(changes, built)],
        ["related tests", () => relatedTests(changes, built)],
      ],
    },
  ]);
}

export async function areaPreflight(started: number, timings: CheckTiming[], toolchain: CheckResult): Promise<number> {
  const fork = readForkChanges();
  if ("error" in fork) {
    print(fork.error);
    printTimings(started, timings);
    return 1;
  }
  const { changes } = fork;
  return runCheckWaves(started, timings, toolchain, [{
    parallel: false,
    checks: [
      ["eslint changed", () => eslintChanged(changes)],
      ["migration manifest", () => migrationManifestGuard(changes)],
      ["area guards", () => areaToolingGuards(changes)],
      ["sql admit", () => sqlAdmit(changes)],
    ],
  }]);
}

export const PREFLIGHT_AFFECTED_RECEIPT_PATH = ".context/scratch/preflight-affected-receipt.json";

type CleanReceiptSnapshot = { head: string; tree: string; mergeBase: string };

function captureCleanReceiptSnapshot(base: string): CleanReceiptSnapshot | null {
  if (processEnvironment.OPENLUP_STACK_BASE !== undefined) return null;
  try {
    if (git(["status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignore-submodules=none"], "stdout") !== "") return null;
    const head = git(["rev-parse", "HEAD"], "stdout").trim().toLowerCase();
    const tree = git(["rev-parse", "HEAD^{tree}"], "stdout").trim().toLowerCase();
    const mergeBase = base.trim().toLowerCase();
    if (!STACK_BASE_SHA.test(head) || !STACK_BASE_SHA.test(tree) || !STACK_BASE_SHA.test(mergeBase)) return null;
    return { head, tree, mergeBase };
  } catch {
    return null;
  }
}

function writeCleanAffectedReceipt(initial: CleanReceiptSnapshot | null, base: string, now: Date): void {
  if (!initial) return;
  try {
    const finalSnapshot = captureCleanReceiptSnapshot(base);
    if (
      !finalSnapshot
      || finalSnapshot.head !== initial.head
      || finalSnapshot.tree !== initial.tree
      || finalSnapshot.mergeBase !== initial.mergeBase
    ) {
      return;
    }
    const target = resolve(PREFLIGHT_AFFECTED_RECEIPT_PATH);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, `${JSON.stringify({
      schemaVersion: 1,
      head: finalSnapshot.head,
      tree: finalSnapshot.tree,
      mergeBase: finalSnapshot.mergeBase,
      affected: true,
      clean: true,
      at: now.toISOString(),
    }, null, 2)}\n`);
  } catch {
    // Receipt persistence is a local optimization; never fail a passing preflight.
  }
}

export async function defaultPreflight(
  now: Date,
  started: number,
  timings: CheckTiming[],
  toolchain: CheckResult,
  affected: boolean,
  fullAffected = false,
): Promise<number> {
  const fork = readForkChanges();
  if ("error" in fork) {
    print(fork.error);
    printTimings(started, timings);
    return 1;
  }
  const { base, untrackedPaths, changes } = fork;
  const initialReceiptSnapshot = affected ? captureCleanReceiptSnapshot(base) : null;
  let selection: TestSelection | undefined;
  let built = false;
  let typecheckPassed = false;
  const exitCode = await runCheckWaves(started, timings, toolchain, [
    {
      parallel: true,
      checks: [
        ["ast-grep", () => withStaticStageCache("ast-grep", () => astGrep())],
        ["ast-grep hygiene", () => withStaticStageCache("ast-grep hygiene", () => astGrepHygiene())],
        ["neutrality", () => withStaticStageCache("neutrality", () => neutrality(base), { baseSha: base })],
        ...(affected ? [["publication policy", () => withStaticStageCache("publication policy", () => command("publication policy", "npm", [
          "run", "oss:published-tree", "--", "--policy", ...publicationBaseArgs(() => base),
        ]), { baseSha: base })] as const] : []),
        ["fragments", () => fragments(changes)],
        ["settings-candidates", () => settingsCandidateGuard(base, changes, new Set(untrackedPaths))],
        ["test lines", () => {
          const added = changedTestLines(base, changes, new Set(untrackedPaths));
          return [...testLineChecks(added, now), testChangeCheck(removedTestLines(base, changes, new Set(untrackedPaths)), added)];
        }],
        ["gitleaks", () => gitleaks(base, untrackedPaths)],
        ["test discovery", () => { selection = discoverTests(changes, affected, fullAffected); return testDiscoveryVerdict(selection); }],
        ["eslint changed", () => eslintChanged(changes)],
        ["client-secret-boundary", () => runTriggeredGuard(
          "client-secret-boundary", changes, CLIENT_SECRET_BOUNDARY_TRIGGER,
          ["--experimental-strip-types", "scripts/check-client-secret-boundary.ts"],
          "no client-secret-boundary inputs changed",
        )],
        ["site-routes", () => runTriggeredGuard(
          "site-routes", changes, SITE_ROUTES_TRIGGER,
          ["scripts/site-routes.mjs", "--public-reference"],
          "no site route inputs changed",
        )],
        ["migration manifest", () => migrationManifestGuard(changes)],
        ["sql admit", () => sqlAdmit(changes)],
      ],
    },
    // Wave 2a: package build mutates packages/*/dist/.
    {
      parallel: false,
      checks: [
        ["package build", async () => {
          const result = await command("package build", "npm", ["run", "prelint"]);
          built = result.status === "PASS";
          return result;
        }],
      ],
    },
    // Wave 2b: read-only non-Docker typechecks run concurrently once dist/ is built.
    // Skip expensive typechecks when Wave 1 already failed, while keeping the
    // dedicated `package build` skip message when only the build failed.
    {
      parallel: true,
      skipOnPriorFailure: (priorFailed) => priorFailed.some((check) => check !== "package build" && check !== "test discovery"),
      checks: [
        ["typecheck", async () => {
          if (!built) return { check: "typecheck", status: "SKIP", detail: "package build (npm run prelint) failed" };
          const result = await withStaticStageCache("typecheck", () => typecheck());
          typecheckPassed = result.status === "PASS";
          return result;
        }],
        ["core smoke typecheck", () => coreSmokeTypecheck(changes, built)],
      ],
    },
    // Wave 2c: gated on typecheckPassed.
    {
      parallel: false,
      checks: [
        ["release-gates headroom", () => releaseGatesHeadroom(changes, typecheckPassed)],
      ],
    },
    // Wave 2d: SQL inventory check (may run Docker). Skip if an earlier wave failed.
    {
      parallel: false,
      skipOnPriorFailure: true,
      checks: [
        ["inventory", () => inventory(changes)],
      ],
    },
    // Wave 2e: changed root Vitest suites. Skip if an earlier wave failed.
    {
      parallel: false,
      skipOnPriorFailure: true,
      checks: [
        ["hosted tests", () => hostedTests(selection, built, fullAffected)],
      ],
    },
  ]);
  if (exitCode === 0 && affected) writeCleanAffectedReceipt(initialReceiptSnapshot, base, now);
  return exitCode;
}
