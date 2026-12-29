// Subcommand handler for `openlup recipe add`.
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { PROVENANCE_FILENAME, RECIPE_ID_PATTERN } from "./constants.mjs";
import {
  asciiCompare,
  assertNoSymlinkAncestors,
  assertNoSymlinkSegments,
  canonicalizePathWithMissingTail,
  displayPath,
  isContained,
  isSafeRelativePosixPath,
  makeFinding,
  shellCommand,
  statOrNull,
} from "./fsUtils.mjs";
import { validateManifestShape } from "./manifest.mjs";
import {
  buildSuggestedScaffoldCommand,
  evaluateCompatibilityMatrix,
  findTier2AlternativesForDomain,
  formatSourceFlags,
  normalizeSha256Digest,
  resolveCatalogSource,
} from "./registry.mjs";
import { renderAddText } from "./render.mjs";
import { evaluatePlatformCompatibility, resolveWorkspaceContext } from "./semverCompat.mjs";
import { readStoreSeams, resolveSeamSupport } from "./starterSeams.mjs";
import { verifyRecipeAtPath } from "./verify.mjs";
import { VITEST_MISSING_FIX, VITEST_MISSING_MESSAGE } from "./vitestRunner.mjs";

export async function runAddSubcommand({ values, positionals, isJson, cwd, fetchImpl, emit, refuse, renderFinding }) {
  if (
    positionals.length !== 2 ||
    values.domain !== undefined ||
    values.provider !== undefined ||
    values.status !== undefined ||
    values.region !== undefined ||
    values.capability !== undefined ||
    values["include-platform"] !== undefined ||
    values["skip-tests"] !== undefined ||
    values["allow-scaffold"] !== undefined ||
    values.env !== undefined ||
    values["adapters-dir"] !== undefined ||
    values["seam-root"] !== undefined ||
    values["strict-stage4"] !== undefined
  ) {
    refuse(
      64,
      "OPENLUP_E_CLI_INPUT",
      "Invalid arguments for `openlup recipe add`.",
      "Usage: openlup recipe add <domain/provider> [--dest <dir>] [--catalog <dir> | --registry official|<https-url> [--ref <sha|tag>] [--allow-unverified]] [--force] [--verify] [--skip-typecheck] [--json]",
    );
    return;
  }

  const recipeId = positionals[1];
  if (!RECIPE_ID_PATTERN.test(recipeId)) {
    refuse(
      64,
      "OPENLUP_E_CLI_INPUT",
      `Invalid recipe id: ${recipeId}`,
      "Supply a canonical lowercase `<domain>/<provider>` recipe id (e.g., payments/adyen).",
    );
    return;
  }

  const source = await resolveCatalogSource({
    catalog: values.catalog,
    registry: values.registry,
    ref: values.ref,
    cwd,
    fetchImpl,
  });
  if (!source.ok) {
    refuse(
      source.exitCode,
      source.code,
      source.message,
      source.fix ?? "Run inside an OpenLup checkout, pass `--catalog <path-to-recipes>`, or pass `--registry official`.",
    );
    return;
  }

  let index;
  try {
    index = await source.readIndex();
  } catch (error) {
    refuse(
      74,
      error?.code ?? "OPENLUP_E_RECIPE_CATALOG_INVALID",
      `Catalog index.json at ${source.label} is invalid or unreachable.`,
      "Check the catalog/registry source and retry.",
    );
    return;
  }

  const entry = index.recipes.find((item) => item.id === recipeId);
  if (!entry) {
    const [domain] = recipeId.split("/");
    const tier2Alternatives = findTier2AlternativesForDomain(domain);
    const suggestedScaffoldCommand = buildSuggestedScaffoldCommand(recipeId);
    const available = index.recipes.map((r) => r.id).join(", ");
    const altHint =
      tier2Alternatives.length > 0
        ? ` Built-in Tier 2 alternatives in "${domain}": ${tier2Alternatives.map((a) => `${a.id} (${a.importPath})`).join(", ")}.`
        : "";
    const scaffoldHint = suggestedScaffoldCommand ? ` Or scaffold a new recipe: ${suggestedScaffoldCommand}` : "";
    const finding = makeFinding(
      "OPENLUP_E_RECIPE_NOT_FOUND",
      `Recipe "${recipeId}" was not found in the catalog.`,
      "The requested recipe id is not listed in index.json.",
      `Choose one of the available recipes: ${available}.${altHint}${scaffoldHint}`,
      shellCommand(["recipe", "list", "--include-platform", ...formatSourceFlags(values), ...(isJson ? ["--json"] : [])]),
    );
    emit(
      {
        command: "recipe add",
        state: "unsatisfied",
        exitCode: 1,
        recipeId,
        tier2Alternatives,
        suggestedScaffoldCommand,
        findings: [finding],
      },
      renderFinding(finding),
    );
    return;
  }

  if (!isSafeRelativePosixPath(entry.manifestPath)) {
    refuse(74, "OPENLUP_E_RECIPE_UNSAFE_PATH", "Catalog manifestPath is unsafe.", "Repair index.json.");
    return;
  }

  // Check compatibility-matrix.json (when present alongside index.json) before writing anything to disk.
  const workspace = await resolveWorkspaceContext(cwd, cwd);
  let compatMatrix = null;
  try {
    compatMatrix = await source.readCompatibilityMatrix();
  } catch (error) {
    if (error?.code && String(error.code).startsWith("OPENLUP_E_")) {
      refuse(74, error.code, error.message, "Check the remote registry and retry.");
      return;
    }
  }
  const matrixVerdict = evaluateCompatibilityMatrix(compatMatrix, recipeId, workspace.platformVersion);
  if (matrixVerdict.unverified && values["allow-unverified"] !== true) {
    const refHint = matrixVerdict.verifiedCommitSha
      ? `Pin the last verified commit with \`--ref ${matrixVerdict.verifiedCommitSha}\`, or pass \`--allow-unverified\` to proceed anyway.`
      : "Pass `--allow-unverified` to install despite the unverified compatibility-matrix status.";
    const recheckArgs = [
      "recipe",
      "add",
      recipeId,
      ...(values.dest ? ["--dest", values.dest] : []),
      ...(values.registry
        ? ["--registry", values.registry, ...(matrixVerdict.verifiedCommitSha ? ["--ref", matrixVerdict.verifiedCommitSha] : ["--allow-unverified"])]
        : [...(values.catalog ? ["--catalog", values.catalog] : []), "--allow-unverified"]),
      ...(values.verify ? ["--verify"] : []),
      ...(isJson ? ["--json"] : []),
    ];
    const finding = makeFinding(
      "OPENLUP_E_RECIPE_UNVERIFIED_FOR_VERSION",
      `Recipe "${recipeId}" is marked "${matrixVerdict.status}" in compatibility-matrix.json for installed @openlup/platform@${workspace.platformVersion}.`,
      "The registry compatibility matrix reports this recipe is unverified against your installed @openlup/platform version.",
      refHint,
      shellCommand(recheckArgs),
      { checked: "compatibility-matrix.json version status" },
    );
    emit(
      {
        command: "recipe add",
        state: "refused",
        exitCode: 1,
        recipeId,
        installedPlatformVersion: workspace.platformVersion,
        matrixStatus: matrixVerdict.status,
        verifiedCommitSha: matrixVerdict.verifiedCommitSha,
        findings: [finding],
      },
      renderFinding(finding),
    );
    return;
  }

  const recipeRelPrefix = entry.manifestPath.includes("/")
    ? entry.manifestPath.slice(0, entry.manifestPath.lastIndexOf("/"))
    : "";

  const defaultDestRel = join("owned", "adapters", ...recipeId.split("/"));
  const requestedDest = values.dest !== undefined ? values.dest : defaultDestRel;
  if (!requestedDest || !requestedDest.trim()) {
    refuse(64, "OPENLUP_E_CLI_INPUT", "Empty --dest path.", "Pass a non-empty destination directory.");
    return;
  }
  const destRawAbs = resolve(cwd, requestedDest);

  let destAbs;
  try {
    destAbs = await canonicalizePathWithMissingTail(destRawAbs);
  } catch {
    refuse(
      74,
      "OPENLUP_E_RECIPE_UNSAFE_PATH",
      `Destination path contains a symlink: ${requestedDest}`,
      "Choose a destination directory with no symlink ancestors.",
    );
    return;
  }

  const recipeIdSuffix = `${sep}${recipeId.split("/").join(sep)}`;
  const usesCanonicalContainerLayout = destAbs.endsWith(recipeIdSuffix);
  const containerRoot = usesCanonicalContainerLayout ? resolve(destAbs, "../..") : null;

  let srcRecipeReal = null;
  if (source.kind === "local") {
    try {
      const srcManifestAbs = resolve(source.dir, ...entry.manifestPath.split("/"));
      const srcRecipeDir = dirname(srcManifestAbs);
      await assertNoSymlinkSegments(source.dir, entry.manifestPath);
      srcRecipeReal = await fs.realpath(srcRecipeDir);
      if (!isContained(source.dir, srcRecipeReal)) {
        refuse(74, "OPENLUP_E_RECIPE_UNSAFE_PATH", "Source recipe escapes catalog root.", "Check catalog links.");
        return;
      }
    } catch (error) {
      if (error instanceof Error && error.message.startsWith("SYMLINK_REFUSED:")) {
        refuse(74, "OPENLUP_E_RECIPE_UNSAFE_PATH", "Refused symlinked source recipe path in catalog.", "Remove catalog symlinks.");
        return;
      }
      refuse(74, "OPENLUP_E_RECIPE_MANIFEST_INVALID", "Could not access source recipe directory in catalog.", "Repair catalog.");
      return;
    }

    const overlapsCatalog =
      destAbs === srcRecipeReal ||
      isContained(srcRecipeReal, destAbs) ||
      isContained(destAbs, srcRecipeReal) ||
      destAbs === source.dir ||
      isContained(source.dir, destAbs) ||
      isContained(destAbs, source.dir) ||
      (containerRoot !== null && containerRoot === source.dir);

    if (overlapsCatalog) {
      const finding = makeFinding(
        "OPENLUP_E_RECIPE_DEST_CONFLICT",
        "Destination directory overlaps the source catalog directory.",
        "Installing into or over the source catalog would overwrite upstream recipes or index.json.",
        "Install into an application-owned destination such as `owned/adapters/<domain>/<provider>`.",
        shellCommand(["recipe", "add", recipeId, ...formatSourceFlags(values), "--verify"]),
      );
      emit(
        { command: "recipe add", state: "refused", exitCode: 1, recipeId, dest: requestedDest, findings: [finding] },
        renderFinding(finding),
      );
      return;
    }
  }

  const destStat = await statOrNull(destAbs);
  if (destStat) {
    if (destStat.isSymbolicLink() || !destStat.isDirectory()) {
      refuse(
        74,
        "OPENLUP_E_RECIPE_UNSAFE_PATH",
        `Destination exists and is not an ordinary directory: ${requestedDest}`,
        "Choose a clean directory path for --dest.",
      );
      return;
    }
    const existingEntries = await fs.readdir(destAbs);
    if (existingEntries.length > 0 && values.force !== true) {
      const finding = makeFinding(
        "OPENLUP_E_RECIPE_DEST_EXISTS",
        `Destination directory already exists and is non-empty: ${requestedDest}`,
        "Refusing to overwrite application-owned adapter files without explicit --force.",
        "Inspect existing edits, choose a new --dest, or rerun with `--force` to overwrite.",
        shellCommand([
          "recipe",
          "add",
          recipeId,
          ...(values.dest ? ["--dest", values.dest] : []),
          ...formatSourceFlags(values),
          "--force",
          ...(values.verify ? ["--verify"] : []),
          ...(isJson ? ["--json"] : []),
        ]),
      );
      emit(
        { command: "recipe add", state: "refused", exitCode: 1, recipeId, dest: requestedDest, findings: [finding] },
        renderFinding(finding),
      );
      return;
    }
  }

  // Remote registry installs require fileDigests in index.json and verify SHA-256 of EVERY file BEFORE writing any byte to disk.
  const requireDigests = source.kind === "remote";
  const fileDigests = entry.fileDigests && typeof entry.fileDigests === "object" && !Array.isArray(entry.fileDigests)
    ? entry.fileDigests
    : null;
  if (requireDigests && !fileDigests) {
    const finding = makeFinding(
      "OPENLUP_E_RECIPE_DIGEST_MISSING",
      `Remote registry index.json entry for "${recipeId}" does not include fileDigests.`,
      "Remote installs require SHA-256 fileDigests in index.json to verify downloaded files before writing to disk.",
      "Use a registry index generated with Manifest v1.1 fileDigests or install from a local --catalog.",
      shellCommand(["recipe", "add", recipeId, ...formatSourceFlags(values), ...(isJson ? ["--json"] : [])]),
      { checked: "Remote index.json fileDigests presence" },
    );
    emit(
      { command: "recipe add", state: "refused", exitCode: 1, recipeId, dest: requestedDest, findings: [finding] },
      renderFinding(finding),
    );
    return;
  }

  // Read and verify recipe.json first.
  let manifestBytes;
  try {
    const res = await source.readFileBytes(entry.manifestPath);
    if (!res.found || !res.bytes) {
      refuse(74, "OPENLUP_E_RECIPE_MANIFEST_INVALID", "Could not read source recipe.json.", "Repair catalog/registry.");
      return;
    }
    manifestBytes = res.bytes;
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("SYMLINK_REFUSED:")) {
      refuse(74, "OPENLUP_E_RECIPE_UNSAFE_PATH", "Refused symlinked source recipe manifest.", "Remove catalog symlinks.");
      return;
    }
    if (error?.code && String(error.code).startsWith("OPENLUP_E_")) {
      refuse(74, error.code, error.message, "Check the remote registry and retry.");
      return;
    }
    refuse(74, "OPENLUP_E_RECIPE_MANIFEST_INVALID", "Could not read source recipe.json.", "Repair catalog/registry.");
    return;
  }

  if (requireDigests) {
    const expectedManifestDigest = normalizeSha256Digest(fileDigests["recipe.json"]);
    const actualManifestDigest = createHash("sha256").update(manifestBytes).digest("hex");
    if (!expectedManifestDigest || actualManifestDigest !== expectedManifestDigest) {
      const finding = makeFinding(
        "OPENLUP_E_RECIPE_DIGEST_MISMATCH",
        `SHA-256 digest mismatch for downloaded file "recipe.json" (expected ${expectedManifestDigest ?? "missing"}, got ${actualManifestDigest}).`,
        "Downloaded file bytes did not match the SHA-256 digest declared in index.json; zero bytes were written to disk.",
        "Verify registry integrity or pin an audited commit with `--ref <sha>`.",
        shellCommand(["recipe", "add", recipeId, ...formatSourceFlags(values), ...(isJson ? ["--json"] : [])]),
        { checked: "Remote SHA-256 fileDigests verification" },
      );
      emit(
        { command: "recipe add", state: "refused", exitCode: 1, recipeId, dest: requestedDest, findings: [finding] },
        renderFinding(finding),
      );
      return;
    }
  }

  let manifest;
  try {
    manifest = JSON.parse(manifestBytes.toString("utf8"));
  } catch {
    refuse(74, "OPENLUP_E_RECIPE_MANIFEST_INVALID", "Could not parse the source recipe manifest JSON.", "Repair recipe.json.");
    return;
  }

  const manifestErrors = validateManifestShape(manifest);
  if (manifestErrors.length > 0) {
    refuse(74, "OPENLUP_E_RECIPE_MANIFEST_INVALID", manifestErrors.join(" "), "Repair the source recipe manifest.");
    return;
  }

  // Enforce openlupPlatformRange strictly before reading remaining files or mutating the store.
  let destExisting = destAbs;
  while (!(await statOrNull(destExisting))) destExisting = dirname(destExisting);
  const destWorkspace = await resolveWorkspaceContext(destExisting, cwd);
  const platformCompatibility = evaluatePlatformCompatibility(destWorkspace, manifest);
  if (!platformCompatibility.compatible) {
    const finding = makeFinding(
      "OPENLUP_E_RECIPE_PLATFORM_RANGE",
      platformCompatibility.note,
      "The host workspace's installed @openlup/platform version is outside this recipe's declared openlupPlatformRange.",
      `Upgrade or align @openlup/platform to satisfy ${manifest.openlupPlatformRange}, or select a compatible recipe version.`,
      shellCommand([
        "recipe",
        "add",
        recipeId,
        ...(values.dest ? ["--dest", values.dest] : []),
        ...formatSourceFlags(values),
        ...(values.verify ? ["--verify"] : []),
        ...(isJson ? ["--json"] : []),
      ]),
      { checked: "@openlup/platform SemVer compatibility" },
    );
    emit(
      {
        command: "recipe add",
        state: "refused",
        exitCode: 1,
        recipeId,
        dest: displayPath(cwd, destAbs),
        installedPlatformVersion: platformCompatibility.installedVersion,
        requiredPlatformRange: platformCompatibility.requiredRange,
        findings: [finding],
      },
      renderFinding(finding),
    );
    return;
  }

  if (values.verify === true && !destWorkspace.vitestEntry) {
    // Verification resolves Vitest from the destination, which can belong to another application.
    refuse(74, "OPENLUP_E_RECIPE_VITEST_MISSING", VITEST_MISSING_MESSAGE, VITEST_MISSING_FIX);
    return;
  }

  // Validate and download/read EVERY source file and verify SHA-256 + destination path safety BEFORE writing a single byte.
  const plannedFiles = [];
  try {
    for (const relPath of manifest.files.allFiles) {
      let bytes;
      if (relPath === "recipe.json") {
        bytes = manifestBytes;
      } else {
        const sourceRelPath = recipeRelPrefix ? `${recipeRelPrefix}/${relPath}` : relPath;
        const res = await source.readFileBytes(sourceRelPath);
        if (!res.found || !res.bytes) {
          refuse(74, "OPENLUP_E_RECIPE_MANIFEST_INVALID", `Declared recipe file is missing from source: ${relPath}`, "Repair catalog/registry.");
          return;
        }
        bytes = res.bytes;
      }

      const sha256 = createHash("sha256").update(bytes).digest("hex");
      if (requireDigests) {
        const expectedDigest = normalizeSha256Digest(fileDigests[relPath]);
        if (!expectedDigest || sha256 !== expectedDigest) {
          const finding = makeFinding(
            "OPENLUP_E_RECIPE_DIGEST_MISMATCH",
            `SHA-256 digest mismatch for downloaded file "${relPath}" (expected ${expectedDigest ?? "missing"}, got ${sha256}).`,
            "Downloaded file bytes did not match the SHA-256 digest declared in index.json; zero bytes were written to disk.",
            "Verify registry integrity or pin an audited commit with `--ref <sha>`.",
            shellCommand(["recipe", "add", recipeId, ...formatSourceFlags(values), ...(isJson ? ["--json"] : [])]),
            { checked: "Remote SHA-256 fileDigests verification" },
          );
          emit(
            { command: "recipe add", state: "refused", exitCode: 1, recipeId, dest: requestedDest, findings: [finding] },
            renderFinding(finding),
          );
          return;
        }
      }

      plannedFiles.push({ relPath, bytes, sha256 });
    }

    if (destStat) {
      for (const item of plannedFiles) {
        await assertNoSymlinkSegments(destAbs, item.relPath);
      }
    }

    // Pre-validate companion container paths (index.json and .openlup-provenance.json) before any write.
    if (usesCanonicalContainerLayout && containerRoot !== null) {
      await assertNoSymlinkAncestors(containerRoot);
      const localIndexStat = await statOrNull(join(containerRoot, "index.json"));
      if (localIndexStat && (localIndexStat.isSymbolicLink() || !localIndexStat.isFile())) {
        throw new Error(`SYMLINK_REFUSED:${join(containerRoot, "index.json")}`);
      }
      const provStat = await statOrNull(join(containerRoot, PROVENANCE_FILENAME));
      if (provStat && (provStat.isSymbolicLink() || !provStat.isFile())) {
        throw new Error(`SYMLINK_REFUSED:${join(containerRoot, PROVENANCE_FILENAME)}`);
      }
    } else {
      const siblingProvStat = await statOrNull(`${destAbs}.provenance.json`);
      if (siblingProvStat && (siblingProvStat.isSymbolicLink() || !siblingProvStat.isFile())) {
        throw new Error(`SYMLINK_REFUSED:${destAbs}.provenance.json`);
      }
    }
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("SYMLINK_REFUSED:")) {
      refuse(
        74,
        "OPENLUP_E_RECIPE_UNSAFE_PATH",
        "Refused symlinked source, destination, index, or provenance path during recipe install.",
        "Remove symlinks under the source catalog or destination container directory and retry.",
      );
      return;
    }
    if (error?.code && String(error.code).startsWith("OPENLUP_E_")) {
      refuse(74, error.code, error.message, "Check the remote registry and retry.");
      return;
    }
    throw error;
  }

  await fs.mkdir(destAbs, { recursive: true });
  for (const item of plannedFiles) {
    const targetFile = join(destAbs, ...item.relPath.split("/"));
    await fs.mkdir(dirname(targetFile), { recursive: true });
    await fs.writeFile(targetFile, item.bytes);
  }

  // Record provenance outside RECIPE_DIR so allFiles parity stays 100% intact.
  const sortedPlanned = [...plannedFiles].sort((a, b) => asciiCompare(a.relPath, b.relPath));
  const treeHasher = createHash("sha256");
  for (const item of sortedPlanned) {
    treeHasher.update(`${item.relPath}:${item.sha256}\n`, "utf8");
  }
  const recipeTreeSha256 = treeHasher.digest("hex");
  const destDisplay = displayPath(cwd, destAbs);

  const provenanceRecord = {
    recipeId: manifest.id,
    providerKind: manifest.providerKind,
    status: manifest.status,
    sourceKind: source.kind,
    ...(source.kind === "remote" ? { registryBaseUrl: source.baseUrl, registryRef: source.ref } : {}),
    dest: destDisplay,
    openlupPlatformRange: manifest.openlupPlatformRange,
    testedAgainstPlatformVersion: manifest.testedAgainstPlatformVersion,
    installedAt: new Date().toISOString(),
    recipeTreeSha256,
    files: sortedPlanned.map(({ relPath, sha256 }) => ({ path: relPath, sha256 })),
    liveQualificationStatus: manifest.liveQualification.status,
    liveQualificationChecklist: join(destDisplay, manifest.files.liveQualificationDoc),
  };

  let provenancePathAbs;
  try {
    if (usesCanonicalContainerLayout && containerRoot !== null) {
      // Maintain owned-adapters index.json so conformance suites referencing ../../index.json pass seamlessly.
      const localIndexPath = join(containerRoot, "index.json");
      const idxStat = await statOrNull(localIndexPath);
      if (idxStat && (idxStat.isSymbolicLink() || !idxStat.isFile())) {
        throw new Error(`SYMLINK_REFUSED:${localIndexPath}`);
      }
      let localIndex = { schemaVersion: 1, recipes: [] };
      if (idxStat && idxStat.isFile()) {
        try {
          const loaded = JSON.parse(await fs.readFile(localIndexPath, "utf8"));
          if (loaded && typeof loaded === "object" && Array.isArray(loaded.recipes)) {
            localIndex = loaded;
          }
        } catch {
          localIndex = { schemaVersion: 1, recipes: [] };
        }
      }
      const nextRecipes = localIndex.recipes.filter((item) => item && item.id !== entry.id);
      nextRecipes.push(entry);
      nextRecipes.sort((a, b) => asciiCompare(String(a.id ?? ""), String(b.id ?? "")));
      localIndex.schemaVersion = 1;
      localIndex.recipes = nextRecipes;
      await fs.writeFile(localIndexPath, `${JSON.stringify(localIndex, null, 2)}\n`, "utf8");

      provenancePathAbs = join(containerRoot, PROVENANCE_FILENAME);
      const provStat = await statOrNull(provenancePathAbs);
      if (provStat && (provStat.isSymbolicLink() || !provStat.isFile())) {
        throw new Error(`SYMLINK_REFUSED:${provenancePathAbs}`);
      }
      let existingLedger = { schemaVersion: 1, recipes: {} };
      if (provStat && provStat.isFile()) {
        try {
          const loaded = JSON.parse(await fs.readFile(provenancePathAbs, "utf8"));
          if (
            loaded &&
            typeof loaded === "object" &&
            loaded.recipes &&
            typeof loaded.recipes === "object" &&
            !Array.isArray(loaded.recipes)
          ) {
            existingLedger = loaded;
          }
        } catch {
          existingLedger = { schemaVersion: 1, recipes: {} };
        }
      }
      existingLedger.schemaVersion = 1;
      existingLedger.recipes[manifest.id] = provenanceRecord;
      await fs.writeFile(provenancePathAbs, `${JSON.stringify(existingLedger, null, 2)}\n`, "utf8");
    } else {
      provenancePathAbs = `${destAbs}.provenance.json`;
      const provStat = await statOrNull(provenancePathAbs);
      if (provStat && (provStat.isSymbolicLink() || !provStat.isFile())) {
        throw new Error(`SYMLINK_REFUSED:${provenancePathAbs}`);
      }
      await fs.writeFile(
        provenancePathAbs,
        `${JSON.stringify({ schemaVersion: 1, ...provenanceRecord }, null, 2)}\n`,
        "utf8",
      );
    }
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("SYMLINK_REFUSED:")) {
      refuse(
        74,
        "OPENLUP_E_RECIPE_UNSAFE_PATH",
        "Refused symlinked index or provenance target during recipe install.",
        "Remove symlinks under the adapter container directory and retry.",
      );
      return;
    }
    throw error;
  }

  const verifyCommand = shellCommand(["recipe", "verify", destDisplay]);
  let verification = null;
  if (values.verify === true) {
    verification = await verifyRecipeAtPath(
      destDisplay,
      { skipTests: false, skipTypecheck: values["skip-typecheck"] === true, allowScaffold: false, json: isJson },
      cwd,
    );
    if (!usesCanonicalContainerLayout && verification.exitCode !== 0) {
      verification.findings.push(
        makeFinding(
          "OPENLUP_E_RECIPE_NONCANONICAL_DEST",
          `Installed into non-canonical destination "${destDisplay}" (does not end with "${recipeId}").`,
          "Recipes whose conformance suites read ../../index.json require a <container>/<domain>/<provider> layout.",
          `Install into a canonical destination such as owned/adapters/${recipeId} (the default when --dest is omitted).`,
          shellCommand(["recipe", "add", recipeId, ...formatSourceFlags(values), "--verify"]),
        ),
      );
    }
  }

  const seamSupport = await resolveSeamSupport(await readStoreSeams(destAbs, cwd), manifest.wiring, manifest.id);
  const exitCode = verification ? verification.exitCode : 0;
  const state = verification ? (verification.exitCode === 0 ? "installed-and-verified" : verification.state) : "installed";
  const report = {
    command: "recipe add",
    state,
    exitCode,
    recipeId: manifest.id,
    providerKind: manifest.providerKind,
    status: manifest.status,
    sourceKind: source.kind,
    dest: destDisplay,
    filesCopied: plannedFiles.length,
    recipeTreeSha256,
    provenancePath: displayPath(cwd, provenancePathAbs),
    verifyCommand,
    liveQualificationChecklist: provenanceRecord.liveQualificationChecklist,
    seamSupport,
    warnings:
      seamSupport?.code && seamSupport.status !== "unknown"
        ? [{ code: seamSupport.code, recipeId: manifest.id, message: seamSupport.message }]
        : [],
    ...(verification ? { verification } : {}),
  };
  emit(report, renderAddText(report, renderFinding));
}
