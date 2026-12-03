// Offline verification pipeline for `openlup recipe verify`.
import { promises as fs } from "node:fs";
import { join, resolve, sep } from "node:path";
import { PROVENANCE_FILENAME, RECIPE_ID_PATTERN } from "./constants.mjs";
import {
  assertNoSymlinkAncestors,
  collectDiskFiles,
  displayPath,
  hashRecipeTree,
  makeFinding,
  shellCommand,
  statOrNull,
} from "./fsUtils.mjs";
import { validateManifestShape } from "./manifest.mjs";
import { evaluatePlatformCompatibility, resolveWorkspaceContext } from "./semverCompat.mjs";
import { runStaticIsolationScan } from "./staticIsolation.mjs";
import { runRecipeVitest } from "./vitestRunner.mjs";

export async function verifyRecipeAtPath(targetPath, options, cwd) {
  const cwdReal = await fs.realpath(cwd);
  const recheck = shellCommand([
    "recipe",
    "verify",
    targetPath,
    ...(options.skipTests ? ["--skip-tests"] : []),
    ...(options.json ? ["--json"] : []),
  ]);

  const absTarget = resolve(cwdReal, targetPath);
  try {
    await assertNoSymlinkAncestors(absTarget);
  } catch {
    const finding = makeFinding(
      "OPENLUP_E_RECIPE_UNSAFE_PATH",
      `Refused symlinked recipe path: ${targetPath}`,
      "Symlinks are forbidden in recipe paths to prevent directory escape.",
      "Use an ordinary directory with no symlinks.",
      recheck,
    );
    return {
      command: "recipe verify",
      state: "failed",
      exitCode: 74,
      path: targetPath,
      findings: [finding],
    };
  }

  const st = await statOrNull(absTarget);
  if (!st || !st.isDirectory() || st.isSymbolicLink()) {
    const finding = makeFinding(
      "OPENLUP_E_RECIPE_PATH_INVALID",
      `Recipe directory does not exist or is not an ordinary directory: ${targetPath}`,
      "The supplied path must point to a real recipe directory containing recipe.json.",
      "Pass a valid recipe directory (e.g., owned/adapters/payments/adyen or recipes/payments/adyen).",
      recheck,
    );
    return {
      command: "recipe verify",
      state: "failed",
      exitCode: 74,
      path: targetPath,
      findings: [finding],
    };
  }

  const recipeDir = await fs.realpath(absTarget);
  const manifestFile = join(recipeDir, "recipe.json");
  const manifestStat = await statOrNull(manifestFile);
  if (!manifestStat || !manifestStat.isFile() || manifestStat.isSymbolicLink()) {
    const finding = makeFinding(
      "OPENLUP_E_RECIPE_MANIFEST_MISSING",
      `No ordinary recipe.json found in ${targetPath}`,
      "Every OpenLup provider recipe must include a machine-readable recipe.json manifest.",
      "Install a certified recipe with `openlup recipe add <id>` or restore recipe.json.",
      recheck,
    );
    return {
      command: "recipe verify",
      state: "unsatisfied",
      exitCode: 1,
      path: displayPath(cwdReal, recipeDir),
      findings: [finding],
    };
  }

  let manifest;
  try {
    manifest = JSON.parse(await fs.readFile(manifestFile, "utf8"));
  } catch {
    const finding = makeFinding(
      "OPENLUP_E_RECIPE_MANIFEST_INVALID",
      `Could not parse JSON in ${targetPath}/recipe.json`,
      "recipe.json contains invalid JSON syntax.",
      "Repair JSON syntax in recipe.json and rerun verification.",
      recheck,
    );
    return {
      command: "recipe verify",
      state: "unsatisfied",
      exitCode: 1,
      path: displayPath(cwdReal, recipeDir),
      findings: [finding],
    };
  }

  const findings = [];
  const manifestErrors = validateManifestShape(manifest);
  const manifestObj = manifest && typeof manifest === "object" && !Array.isArray(manifest) ? manifest : {};
  let diskFiles = [];
  let treeHash = null;

  try {
    diskFiles = await collectDiskFiles(recipeDir);
  } catch (error) {
    manifestErrors.push(
      error instanceof Error && error.message.startsWith("SYMLINK_REFUSED:")
        ? `Symlink found inside recipe directory: ${error.message.slice("SYMLINK_REFUSED:".length)}`
        : "Failed to read recipe directory tree.",
    );
  }

  if (manifestErrors.length === 0) {
    const expectedFiles = [...manifestObj.files.allFiles];
    const missing = expectedFiles.filter((f) => !diskFiles.includes(f));
    const extra = diskFiles.filter((f) => !expectedFiles.includes(f));
    if (missing.length > 0) {
      manifestErrors.push(`Missing file(s) declared in files.allFiles: ${missing.join(", ")}`);
    }
    if (extra.length > 0) {
      manifestErrors.push(`Undeclared extra file(s) on disk: ${extra.join(", ")}`);
    }
  }

  if (manifestErrors.length > 0) {
    findings.push(
      makeFinding(
        "OPENLUP_E_RECIPE_MANIFEST_INVALID",
        manifestErrors.join(" "),
        "The recipe manifest failed schema or disk file-inventory parity validation.",
        "Ensure recipe.json satisfies recipes/schema/recipe.schema.json and files.allFiles matches every file on disk.",
        recheck,
        { checked: "recipe.json schema and disk file inventory" },
      ),
    );
  } else {
    treeHash = await hashRecipeTree(recipeDir, manifestObj.files.allFiles);
  }

  // Provenance check (informational: adopters own installed recipes and may customize them).
  // Prefer direct sibling provenance first; fall back to container ledger only under canonical <domain>/<provider> layout.
  let provenanceState = "untracked";
  const siblingProv = `${recipeDir}.provenance.json`;
  const provCandidates = [siblingProv];
  if (typeof manifestObj.id === "string" && RECIPE_ID_PATTERN.test(manifestObj.id)) {
    const canonicalSuffix = `${sep}${manifestObj.id.split("/").join(sep)}`;
    if (recipeDir.endsWith(canonicalSuffix)) {
      provCandidates.push(join(resolve(recipeDir, "../.."), PROVENANCE_FILENAME));
    }
  }
  for (const provPath of provCandidates) {
    const pStat = await statOrNull(provPath);
    if (!pStat || !pStat.isFile() || pStat.isSymbolicLink()) continue;
    try {
      const prov = JSON.parse(await fs.readFile(provPath, "utf8"));
      const entry = prov?.recipes?.[manifestObj.id] ?? (prov?.recipeId === manifestObj.id ? prov : null);
      if (entry && treeHash) {
        provenanceState = entry.recipeTreeSha256 === treeHash.recipeTreeSha256 ? "pristine" : "locally-modified";
        break;
      }
    } catch {
      // Ignore unreadable optional provenance file.
    }
  }

  const staticIsolation =
    manifestErrors.length === 0
      ? await runStaticIsolationScan(recipeDir, manifestObj.files.allFiles)
      : { passed: false, filesScanned: 0, violations: ["Skipped due to invalid manifest."] };

  if (manifestErrors.length === 0 && !staticIsolation.passed) {
    findings.push(
      makeFinding(
        "OPENLUP_E_RECIPE_ISOLATION_VIOLATION",
        staticIsolation.violations.join(" "),
        "Recipe runtime code violated recipe-contract isolation (disallowed import, ambient env read, or ambient fetch).",
        "Import only public @openlup/* subpaths, node:* built-ins (in server/ only), and local relative files; inject fetchImpl and credentials explicitly.",
        recheck,
        { checked: `recipe-contract static isolation scan across ${staticIsolation.filesScanned} runtime file(s)` },
      ),
    );
  }

  const workspace = await resolveWorkspaceContext(recipeDir, cwdReal);
  const platformCompatibility =
    manifestErrors.length === 0
      ? evaluatePlatformCompatibility(workspace, manifestObj)
      : {
          state: "unknown",
          compatible: true,
          installedVersion: workspace.platformVersion,
          requiredRange: typeof manifestObj.openlupPlatformRange === "string" ? manifestObj.openlupPlatformRange : null,
          note: "Skipped platform compatibility evaluation because recipe.json is invalid.",
        };
  if (manifestErrors.length === 0 && !platformCompatibility.compatible) {
    findings.push(
      makeFinding(
        "OPENLUP_E_RECIPE_PLATFORM_RANGE",
        platformCompatibility.note,
        "The host workspace's installed @openlup/platform version is outside this recipe's declared openlupPlatformRange.",
        `Upgrade or align @openlup/platform to satisfy ${manifestObj.openlupPlatformRange}, or select a compatible recipe version.`,
        recheck,
        { checked: "@openlup/platform SemVer compatibility" },
      ),
    );
  }

  let stages1to3Tests;
  if (options.skipTests) {
    stages1to3Tests = {
      state: "skipped",
      passed: true,
      numTotalTests: 0,
      numPassedTests: 0,
      numFailedTests: 0,
      durationMs: 0,
      failedTests: [],
    };
  } else if (manifestErrors.length > 0 || !staticIsolation.passed) {
    stages1to3Tests = {
      state: "skipped",
      passed: false,
      numTotalTests: 0,
      numPassedTests: 0,
      numFailedTests: 0,
      durationMs: 0,
      failedTests: [],
      note:
        manifestErrors.length > 0
          ? "Skipped Vitest execution because recipe.json manifest or inventory validation failed."
          : "Skipped Vitest execution because recipe-contract static isolation failed (refusing to execute isolated code violations).",
    };
  } else {
    stages1to3Tests = await runRecipeVitest(recipeDir, manifestObj, workspace);
    if (!stages1to3Tests.passed) {
      findings.push(
        makeFinding(
          stages1to3Tests.errorCode ?? "OPENLUP_E_RECIPE_TESTS_FAILED",
          stages1to3Tests.message ?? "Offline Stages 1-3 conformance/mount-proof tests failed.",
          stages1to3Tests.failedTests.length > 0
            ? `Failed tests: ${stages1to3Tests.failedTests.slice(0, 8).join("; ")}`
            : "Vitest could not run or reported failing conformance/mount-proof assertions.",
          "Inspect the failing conformance or mount-proof test and ensure @openlup/* packages are installed and built.",
          recheck,
          { checked: "Offline Stages 1-3 Vitest conformance and mount proof" },
        ),
      );
    }
  }

  const unavailable = stages1to3Tests.state === "unavailable";
  const ok = findings.length === 0;
  return {
    command: "recipe verify",
    state: ok ? "satisfied" : unavailable ? "failed" : "unsatisfied",
    exitCode: ok ? 0 : unavailable ? 74 : 1,
    recipeId: typeof manifestObj.id === "string" ? manifestObj.id : null,
    providerKind: typeof manifestObj.providerKind === "string" ? manifestObj.providerKind : null,
    status: typeof manifestObj.status === "string" ? manifestObj.status : null,
    path: displayPath(cwdReal, recipeDir),
    recipeTreeSha256: treeHash?.recipeTreeSha256 ?? null,
    provenanceState,
    stages: {
      manifest: { passed: manifestErrors.length === 0, errors: manifestErrors },
      staticIsolation,
      platformCompatibility,
      stages1to3Tests,
    },
    liveQualificationBoundary:
      "Offline Stages 1-3 never certify live provider credentials; complete LIVE_QUALIFICATION.md before enabling live traffic.",
    findings,
  };
}
