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
  readIndexJson,
  resolveCatalogDir,
  shellCommand,
  statOrNull,
} from "./fsUtils.mjs";
import { validateManifestShape } from "./manifest.mjs";
import { renderAddText } from "./render.mjs";
import { verifyRecipeAtPath } from "./verify.mjs";

export async function runAddSubcommand({ values, positionals, isJson, cwd, emit, refuse, renderFinding }) {
  if (
    positionals.length !== 2 ||
    values.domain !== undefined ||
    values.provider !== undefined ||
    values.status !== undefined ||
    values.region !== undefined ||
    values["skip-tests"] !== undefined
  ) {
    refuse(
      64,
      "OPENLUP_E_CLI_INPUT",
      "Invalid arguments for `openlup recipe add`.",
      "Usage: openlup recipe add <domain/provider> [--dest <dir>] [--catalog <dir>] [--force] [--verify] [--json]",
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
  const catalog = await resolveCatalogDir(values.catalog, cwd);
  if (!catalog.ok) {
    refuse(
      catalog.exitCode,
      catalog.code,
      catalog.message,
      "Run inside an OpenLup checkout or pass `--catalog <path-to-recipes>`.",
    );
    return;
  }
  let index;
  try {
    index = await readIndexJson(catalog.dir);
  } catch {
    refuse(
      74,
      "OPENLUP_E_RECIPE_CATALOG_INVALID",
      `Catalog index.json in ${catalog.dir} is invalid.`,
      "Regenerate recipes/index.json and retry.",
    );
    return;
  }
  const entry = index.recipes.find((item) => item.id === recipeId);
  if (!entry) {
    const available = index.recipes.map((r) => r.id).join(", ");
    const finding = makeFinding(
      "OPENLUP_E_RECIPE_NOT_FOUND",
      `Recipe "${recipeId}" was not found in the catalog.`,
      "The requested recipe id is not listed in index.json.",
      `Choose one of the available recipes: ${available}`,
      shellCommand(["recipe", "list", ...(values.catalog ? ["--catalog", values.catalog] : []), ...(isJson ? ["--json"] : [])]),
    );
    emit(
      { command: "recipe add", state: "unsatisfied", exitCode: 1, recipeId, findings: [finding] },
      renderFinding(finding),
    );
    return;
  }

  if (!isSafeRelativePosixPath(entry.manifestPath)) {
    refuse(74, "OPENLUP_E_RECIPE_UNSAFE_PATH", "Catalog manifestPath is unsafe.", "Repair index.json.");
    return;
  }

  let srcRecipeReal;
  let manifest;
  try {
    const srcManifestAbs = resolve(catalog.dir, ...entry.manifestPath.split("/"));
    const srcRecipeDir = dirname(srcManifestAbs);
    await assertNoSymlinkSegments(catalog.dir, entry.manifestPath);
    srcRecipeReal = await fs.realpath(srcRecipeDir);
    if (!isContained(catalog.dir, srcRecipeReal)) {
      refuse(74, "OPENLUP_E_RECIPE_UNSAFE_PATH", "Source recipe escapes catalog root.", "Check catalog links.");
      return;
    }
    manifest = JSON.parse(await fs.readFile(join(srcRecipeReal, "recipe.json"), "utf8"));
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("SYMLINK_REFUSED:")) {
      refuse(74, "OPENLUP_E_RECIPE_UNSAFE_PATH", "Refused symlinked source recipe path in catalog.", "Remove catalog symlinks.");
      return;
    }
    refuse(74, "OPENLUP_E_RECIPE_MANIFEST_INVALID", "Could not read or parse the source recipe manifest.", "Repair recipe.json.");
    return;
  }

  const manifestErrors = validateManifestShape(manifest);
  if (manifestErrors.length > 0) {
    refuse(74, "OPENLUP_E_RECIPE_MANIFEST_INVALID", manifestErrors.join(" "), "Repair the source recipe manifest.");
    return;
  }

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

  const overlapsCatalog =
    destAbs === srcRecipeReal ||
    isContained(srcRecipeReal, destAbs) ||
    isContained(destAbs, srcRecipeReal) ||
    destAbs === catalog.dir ||
    isContained(catalog.dir, destAbs) ||
    isContained(destAbs, catalog.dir) ||
    (containerRoot !== null && containerRoot === catalog.dir);

  if (overlapsCatalog) {
    const finding = makeFinding(
      "OPENLUP_E_RECIPE_DEST_CONFLICT",
      "Destination directory overlaps the source catalog directory.",
      "Installing into or over the source catalog would overwrite upstream recipes, schema, or index.json.",
      "Install into an application-owned destination such as `owned/adapters/<domain>/<provider>`.",
      shellCommand(["recipe", "add", recipeId, ...(values.catalog ? ["--catalog", values.catalog] : []), "--verify"]),
    );
    emit(
      { command: "recipe add", state: "refused", exitCode: 1, recipeId, dest: requestedDest, findings: [finding] },
      renderFinding(finding),
    );
    return;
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
          ...(values.catalog ? ["--catalog", values.catalog] : []),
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

  // Validate every source file, target path, and companion container target BEFORE writing anything to disk.
  const plannedFiles = [];
  try {
    for (const relPath of manifest.files.allFiles) {
      await assertNoSymlinkSegments(srcRecipeReal, relPath);
      const srcFile = join(srcRecipeReal, ...relPath.split("/"));
      const srcStat = await fs.lstat(srcFile);
      if (!srcStat.isFile() || srcStat.isSymbolicLink()) {
        refuse(74, "OPENLUP_E_RECIPE_UNSAFE_PATH", `Source file is not an ordinary file: ${relPath}`, "Repair catalog.");
        return;
      }
      const bytes = await fs.readFile(srcFile);
      plannedFiles.push({
        relPath,
        bytes,
        sha256: createHash("sha256").update(bytes).digest("hex"),
      });
    }

    if (destStat) {
      for (const item of plannedFiles) {
        await assertNoSymlinkSegments(destAbs, item.relPath);
      }
    }

    // Pre-validate companion container paths (schema/, index.json, .openlup-provenance.json) before any write.
    if (usesCanonicalContainerLayout && containerRoot !== null) {
      await assertNoSymlinkAncestors(containerRoot);
      const schemaDstDir = join(containerRoot, "schema");
      const schemaDstStat = await statOrNull(schemaDstDir);
      if (schemaDstStat && (schemaDstStat.isSymbolicLink() || !schemaDstStat.isDirectory())) {
        throw new Error(`SYMLINK_REFUSED:${schemaDstDir}`);
      }
      if (schemaDstStat) {
        const schemaDstReal = await fs.realpath(schemaDstDir);
        if (!isContained(containerRoot, schemaDstReal)) {
          throw new Error(`SYMLINK_REFUSED:${schemaDstDir}`);
        }
        for (const schemaName of ["recipe.schema.json", "csp.schema.json"]) {
          const dstSchemaStat = await statOrNull(join(schemaDstDir, schemaName));
          if (dstSchemaStat && (dstSchemaStat.isSymbolicLink() || !dstSchemaStat.isFile())) {
            throw new Error(`SYMLINK_REFUSED:${join(schemaDstDir, schemaName)}`);
          }
        }
      }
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
        "Refused symlinked source, destination, schema, index, or provenance path during recipe install.",
        "Remove symlinks under the source catalog or destination container directory and retry.",
      );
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

  // Sync schema files and record provenance outside RECIPE_DIR so allFiles parity stays 100% intact.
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
      const schemaSrcDir = join(catalog.dir, "schema");
      const schemaSrcStat = await statOrNull(schemaSrcDir);
      if (schemaSrcStat && schemaSrcStat.isDirectory() && !schemaSrcStat.isSymbolicLink()) {
        const schemaSrcReal = await fs.realpath(schemaSrcDir);
        if (isContained(catalog.dir, schemaSrcReal)) {
          const schemaDstDir = join(containerRoot, "schema");
          await fs.mkdir(schemaDstDir, { recursive: true });
          const schemaDstReal = await fs.realpath(schemaDstDir);
          if (!isContained(containerRoot, schemaDstReal)) {
            throw new Error(`SYMLINK_REFUSED:${schemaDstDir}`);
          }
          for (const schemaName of ["recipe.schema.json", "csp.schema.json"]) {
            const srcSchema = join(schemaSrcReal, schemaName);
            const sStat = await statOrNull(srcSchema);
            if (sStat && sStat.isFile() && !sStat.isSymbolicLink()) {
              const dstSchema = join(schemaDstReal, schemaName);
              const dstStat = await statOrNull(dstSchema);
              if (dstStat && dstStat.isSymbolicLink()) {
                throw new Error(`SYMLINK_REFUSED:${dstSchema}`);
              }
              await fs.writeFile(dstSchema, await fs.readFile(srcSchema));
            }
          }
        }
      }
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
        "Refused symlinked schema, index, or provenance target during recipe install.",
        "Remove symlinks under the adapter container directory and retry.",
      );
      return;
    }
    throw error;
  }

  const verifyCommand = shellCommand(["recipe", "verify", destDisplay]);
  let verification = null;
  if (values.verify === true) {
    verification = await verifyRecipeAtPath(destDisplay, { skipTests: false, json: isJson }, cwd);
    if (!usesCanonicalContainerLayout && verification.exitCode !== 0) {
      verification.findings.push(
        makeFinding(
          "OPENLUP_E_RECIPE_NONCANONICAL_DEST",
          `Installed into non-canonical destination "${destDisplay}" (does not end with "${recipeId}").`,
          "Recipes whose conformance suites read ../../schema/*.json or ../../index.json require a <container>/<domain>/<provider> layout.",
          `Install into a canonical destination such as owned/adapters/${recipeId} (the default when --dest is omitted).`,
          shellCommand(["recipe", "add", recipeId, ...(values.catalog ? ["--catalog", values.catalog] : []), "--verify"]),
        ),
      );
    }
  }

  const exitCode = verification ? verification.exitCode : 0;
  const state = verification ? (verification.exitCode === 0 ? "installed-and-verified" : verification.state) : "installed";
  const report = {
    command: "recipe add",
    state,
    exitCode,
    recipeId: manifest.id,
    providerKind: manifest.providerKind,
    status: manifest.status,
    dest: destDisplay,
    filesCopied: plannedFiles.length,
    recipeTreeSha256,
    provenancePath: displayPath(cwd, provenancePathAbs),
    verifyCommand,
    liveQualificationChecklist: provenanceRecord.liveQualificationChecklist,
    ...(verification ? { verification } : {}),
  };
  emit(report, renderAddText(report, renderFinding));
}
