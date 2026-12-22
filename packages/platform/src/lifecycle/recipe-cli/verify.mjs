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
import { lexSourceForStaticScan } from "./sourceLexer.mjs";
import { runStaticIsolationScan } from "./staticIsolation.mjs";
import { runRecipeNativeLoad, runRecipeTypecheck, runRecipeVitest } from "./vitestRunner.mjs";

function hasConformanceImportAndCall(rawSource, importPath, exportName) {
  const { tokens } = lexSourceForStaticScan(rawSource);
  const directBindings = new Set();
  const namespaceBindings = new Set();

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    const prev = i > 0 ? tokens[i - 1] : null;
    const isMemberAccess = prev && prev.kind === "punct" && (prev.value === "." || prev.value === "?.");
    const isStatementStart =
      !prev ||
      (prev.kind === "punct" && (prev.value === ";" || prev.value === "{" || prev.value === "}")) ||
      (tok.lineBreakBefore && !isMemberAccess);

    if (!isStatementStart || tok.kind !== "ident" || tok.value !== "import") continue;

    let j = i + 1;
    // Skip `import type ...`
    if (tokens[j]?.kind === "ident" && tokens[j].value === "type") continue;

    // Namespace import: `import * as ns from "importPath"`
    if (
      tokens[j]?.kind === "punct" &&
      tokens[j].value === "*" &&
      tokens[j + 1]?.kind === "ident" &&
      tokens[j + 1].value === "as" &&
      tokens[j + 2]?.kind === "ident" &&
      tokens[j + 3]?.kind === "ident" &&
      tokens[j + 3].value === "from" &&
      tokens[j + 4]?.kind === "string" &&
      tokens[j + 4].value === importPath
    ) {
      namespaceBindings.add(tokens[j + 2].value);
      i = j + 4;
      continue;
    }

    // Named import: `import { ... } from "importPath"` (possibly with default import before `{`)
    while (j < tokens.length && !(tokens[j].kind === "punct" && (tokens[j].value === "{" || tokens[j].value === ";"))) {
      j += 1;
    }
    if (tokens[j]?.kind !== "punct" || tokens[j].value !== "{") continue;

    const specStart = j + 1;
    let specEnd = specStart;
    while (specEnd < tokens.length && !(tokens[specEnd].kind === "punct" && tokens[specEnd].value === "}")) {
      specEnd += 1;
    }
    const fromIdx = specEnd + 1;
    if (
      tokens[fromIdx]?.kind !== "ident" ||
      tokens[fromIdx].value !== "from" ||
      tokens[fromIdx + 1]?.kind !== "string" ||
      tokens[fromIdx + 1].value !== importPath
    ) {
      i = specEnd;
      continue;
    }

    let k = specStart;
    while (k < specEnd) {
      if (tokens[k]?.kind === "punct" && tokens[k].value === ",") {
        k += 1;
        continue;
      }
      if (tokens[k]?.kind === "ident" && tokens[k].value === "type") {
        // Skip type-only specifier: `type Foo` or `type Foo as Bar`
        k += 2;
        if (tokens[k]?.kind === "ident" && tokens[k].value === "as") k += 2;
        continue;
      }
      if (tokens[k]?.kind === "ident") {
        const imported = tokens[k].value;
        let local = imported;
        if (tokens[k + 1]?.kind === "ident" && tokens[k + 1].value === "as" && tokens[k + 2]?.kind === "ident") {
          local = tokens[k + 2].value;
          k += 3;
        } else {
          k += 1;
        }
        if (imported === exportName) {
          directBindings.add(local);
        }
        continue;
      }
      k += 1;
    }
    i = fromIdx + 1;
  }

  if (directBindings.size === 0 && namespaceBindings.size === 0) {
    return false;
  }

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (tok.kind !== "ident") continue;
    const prev = i > 0 ? tokens[i - 1] : null;
    const prevIsMember = prev && prev.kind === "punct" && (prev.value === "." || prev.value === "?.");
    const prevIsDecl = prev && prev.kind === "ident" && prev.value === "function";

    if (!prevIsMember && !prevIsDecl && directBindings.has(tok.value)) {
      const next = tokens[i + 1];
      if (next?.kind === "punct" && (next.value === "(" || next.value === "<")) {
        // Accept `runner(...)` or `runner<T>(...)`
        if (next.value === "(") return true;
        let depth = 0;
        let m = i + 1;
        while (m < tokens.length) {
          if (tokens[m].kind === "punct" && tokens[m].value === "<") depth += 1;
          else if (tokens[m].kind === "punct" && tokens[m].value === ">") {
            depth -= 1;
            if (depth === 0) {
              if (tokens[m + 1]?.kind === "punct" && tokens[m + 1].value === "(") return true;
              break;
            }
          }
          m += 1;
        }
      }
    }

    if (
      !prevIsMember &&
      namespaceBindings.has(tok.value) &&
      tokens[i + 1]?.kind === "punct" &&
      tokens[i + 1].value === "." &&
      tokens[i + 2]?.kind === "ident" &&
      tokens[i + 2].value === exportName &&
      tokens[i + 3]?.kind === "punct" &&
      tokens[i + 3].value === "("
    ) {
      return true;
    }
  }

  return false;
}

export async function detectScaffoldOnly(recipeDir, manifestObj) {
  if (manifestObj?.staticCapabilities?.status === "scaffold-skeleton") {
    return {
      isScaffoldOnly: true,
      reason: 'manifest.staticCapabilities.status is "scaffold-skeleton".',
    };
  }
  const importPath = manifestObj?.conformanceRunner?.importPath;
  const exportName = manifestObj?.conformanceRunner?.exportName;
  const conformanceRel = manifestObj?.files?.conformanceTest;
  if (typeof importPath === "string" && typeof exportName === "string" && typeof conformanceRel === "string") {
    try {
      const raw = await fs.readFile(join(recipeDir, ...conformanceRel.split("/")), "utf8");
      if (!hasConformanceImportAndCall(raw, importPath, exportName)) {
        return {
          isScaffoldOnly: true,
          reason: `${conformanceRel} does not import and invoke ${exportName} from "${importPath}".`,
        };
      }
    } catch {
      return {
        isScaffoldOnly: true,
        reason: `Could not inspect ${conformanceRel} for conformance runner invocation.`,
      };
    }
  }
  return { isScaffoldOnly: false, reason: null };
}

export async function verifyRecipeAtPath(targetPath, options, cwd) {
  const cwdReal = await fs.realpath(cwd);
  const recheck = shellCommand([
    "recipe",
    "verify",
    targetPath,
    ...(options.skipTests ? ["--skip-tests"] : []),
    ...(options.skipTypecheck ? ["--skip-typecheck"] : []),
    ...(options.allowScaffold ? ["--allow-scaffold"] : []),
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
        "Ensure recipe.json satisfies @openlup/platform/recipe-guardrails RECIPE_SCHEMA_V1 and files.allFiles matches every file on disk.",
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

  let typecheck;
  if (options.skipTypecheck) {
    typecheck = {
      state: "skipped",
      passed: true,
      filesChecked: 0,
      durationMs: 0,
      diagnostics: [],
    };
  } else if (manifestErrors.length > 0 || !staticIsolation.passed) {
    typecheck = {
      state: "skipped",
      passed: false,
      filesChecked: 0,
      durationMs: 0,
      diagnostics: [],
      note:
        manifestErrors.length > 0
          ? "Skipped TypeScript typecheck because recipe.json manifest or inventory validation failed."
          : "Skipped TypeScript typecheck because recipe-contract static isolation failed.",
    };
  } else {
    typecheck = await runRecipeTypecheck(recipeDir, manifestObj, workspace);
    if (!typecheck.passed) {
      findings.push(
        makeFinding(
          typecheck.errorCode ?? "OPENLUP_E_RECIPE_TYPECHECK_FAILED",
          typecheck.message ?? "Isolated TypeScript typecheck failed.",
          typecheck.diagnostics.length > 0
            ? `TypeScript diagnostics: ${typecheck.diagnostics.slice(0, 6).join(" | ")}`
            : "TypeScript compiler was unavailable or reported type errors.",
          typecheck.state === "unavailable"
            ? "Install `typescript` in the workspace or pass `--skip-typecheck` to skip isolated tsc."
            : "Fix the TypeScript errors in the recipe files and rerun verification.",
          recheck,
          { checked: `Isolated TypeScript typecheck across ${typecheck.filesChecked} file(s)` },
        ),
      );
    }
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
          stages1to3Tests.fix ?? "Inspect the failing conformance or mount-proof test and ensure @openlup/* packages are installed and built.",
          recheck,
          { checked: "Offline Stages 1-3 Vitest conformance and mount proof" },
        ),
      );
    }
  }

  const nativeLoad =
    manifestErrors.length === 0 && staticIsolation.passed ? await runRecipeNativeLoad(recipeDir, manifestObj, { applicationRoot: workspace.workspaceRoot }) : { state: "skipped" };

  const scaffoldCheck =
    manifestErrors.length === 0 ? await detectScaffoldOnly(recipeDir, manifestObj) : { isScaffoldOnly: false, reason: null };

  if (manifestErrors.length === 0 && scaffoldCheck.isScaffoldOnly && !options.allowScaffold) {
    findings.push(
      makeFinding(
        "OPENLUP_E_RECIPE_SCAFFOLD_UNIMPLEMENTED",
        `Recipe is still a scaffold skeleton: ${scaffoldCheck.reason}`,
        "Scaffold recipes pass baseline structural tests without executing the official domain conformance runner.",
        `Wire ${manifestObj.conformanceRunner.exportName} from ${manifestObj.conformanceRunner.importPath} in ${manifestObj.files.conformanceTest} and replace staticCapabilities.status, or pass --allow-scaffold to verify the skeleton only.`,
        shellCommand(["recipe", "verify", targetPath, "--allow-scaffold", ...(options.json ? ["--json"] : [])]),
        { checked: "Scaffold-only detector (staticCapabilities + conformanceRunner invocation)" },
      ),
    );
  }

  const unavailable = stages1to3Tests.state === "unavailable" || typecheck.state === "unavailable";
  const ok = findings.length === 0;
  const state = ok ? (scaffoldCheck.isScaffoldOnly ? "scaffold-only" : "satisfied") : unavailable ? "failed" : "unsatisfied";

  return {
    command: "recipe verify",
    state,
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
      typecheck,
      stages1to3Tests,
      nativeLoad,
    },
    liveQualificationBoundary:
      "Offline Stages 1-3 never certify live provider credentials; complete LIVE_QUALIFICATION.md before enabling live traffic.",
    findings,
  };
}
