// Subcommand handler for `openlup recipe doctor` — installed recipe wiring, CSP, tree integrity & Stage 4 audit.
import { promises as fs } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { PROVENANCE_FILENAME, RECIPE_ID_PATTERN, SHA256_HEX_PATTERN, SOURCE_CODE_EXT } from "./constants.mjs";
import {
  asciiCompare,
  assertNoSymlinkAncestors,
  collectDiskFiles,
  displayPath,
  hashRecipeTree,
  isContained,
  makeFinding,
  shellCommand,
  statOrNull,
} from "./fsUtils.mjs";
import { validateManifestShape } from "./manifest.mjs";
import { renderDoctorText } from "./render.mjs";
import { lexSourceForStaticScan } from "./sourceLexer.mjs";
import { SEAM_NOT_CALLED, SEAM_UNVERIFIED, ownRecipeUse, readStoreSeams, resolveSeamSupport } from "./starterSeams.mjs";
import { extractModuleSpecifiers } from "./staticIsolation.mjs";

const IGNORED_SCAN_DIRS = new Set(["node_modules", ".git", "dist"]);
const PROVENANCE_SUFFIX = ".provenance.json";

function stripSourceExt(filePath) {
  return filePath.replace(SOURCE_CODE_EXT, "");
}

function toPosix(filePath) {
  return filePath.replaceAll("\\", "/");
}

async function collectAdjacentProvenanceFiles(rootDir, currentDir = rootDir, out = []) {
  const entries = await fs.readdir(currentDir, { withFileTypes: true });
  entries.sort((a, b) => asciiCompare(a.name, b.name));
  for (const entry of entries) {
    if (entry.name === ".DS_Store" || IGNORED_SCAN_DIRS.has(entry.name)) continue;
    const full = join(currentDir, entry.name);
    const st = await fs.lstat(full);
    if (st.isSymbolicLink()) {
      if (entry.name.endsWith(PROVENANCE_SUFFIX)) {
        throw new Error(`SYMLINK_REFUSED:${full}`);
      }
      continue;
    }
    if (st.isDirectory()) {
      await collectAdjacentProvenanceFiles(rootDir, full, out);
    } else if (st.isFile() && entry.name.endsWith(PROVENANCE_SUFFIX) && entry.name !== PROVENANCE_FILENAME) {
      out.push(full);
    }
  }
  return out;
}

async function collectSeamSourceFiles(seamRootAbs, excludedDirs, currentDir = seamRootAbs, out = []) {
  const entries = await fs.readdir(currentDir, { withFileTypes: true });
  entries.sort((a, b) => asciiCompare(a.name, b.name));
  for (const entry of entries) {
    if (entry.name === ".DS_Store" || IGNORED_SCAN_DIRS.has(entry.name)) continue;
    const full = join(currentDir, entry.name);
    const st = await fs.lstat(full);
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) {
      if (excludedDirs.some((ex) => full === ex || isContained(ex, full))) continue;
      await collectSeamSourceFiles(seamRootAbs, excludedDirs, full, out);
    } else if (st.isFile() && SOURCE_CODE_EXT.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

function seamImportsRecipe(seamFile, recipeDirAbs, serverEntryAbs, recipeId, serverEntryRel) {
  const serverDirAbs = dirname(serverEntryAbs);
  const serverEntryNoExt = stripSourceExt(serverEntryAbs);
  const serverEntryRelNoExt = stripSourceExt(toPosix(serverEntryRel));
  const seamDir = dirname(seamFile.absPath);

  for (const spec of seamFile.specifiers) {
    if (spec.startsWith("./") || spec.startsWith("../")) {
      const target = resolve(seamDir, spec);
      const targetNoExt = stripSourceExt(target);
      if (
        target === recipeDirAbs ||
        target === serverDirAbs ||
        target === serverEntryAbs ||
        targetNoExt === serverEntryNoExt ||
        isContained(serverDirAbs, target)
      ) {
        return true;
      }
      continue;
    }
    const normSpec = stripSourceExt(toPosix(spec));
    if (
      normSpec === recipeId ||
      normSpec.endsWith(`/${recipeId}`) ||
      normSpec.endsWith(`/${recipeId}/server`) ||
      normSpec.endsWith(`/${recipeId}/${serverEntryRelNoExt}`)
    ) {
      return true;
    }
  }
  return false;
}

function seamCoversRecipeCsp(seamFile, cwd, recipeDirAbs, cspManifestAbs, recipeId, cspManifestRel) {
  const seamDir = dirname(seamFile.absPath);
  const cspRelPosix = toPosix(cspManifestRel);
  const recipeCspSuffix = `${recipeId}/${cspRelPosix}`;
  const recipeDirName = recipeDirAbs.split(/[\\/]/u).pop() ?? "";
  const dirCspSuffix = recipeDirName ? `${recipeDirName}/${cspRelPosix}` : "";

  for (const tok of seamFile.tokens) {
    if (tok.kind === "ident" && tok.value === "recipeCspToPaymentElementCsp") {
      return true;
    }
    if (tok.kind === "string" || tok.kind === "template") {
      const val = tok.value;
      if (val.startsWith("./") || val.startsWith("../")) {
        if (resolve(seamDir, val) === cspManifestAbs) return true;
      } else if (resolve(cwd, val) === cspManifestAbs) {
        return true;
      }
      const norm = toPosix(val);
      if (
        norm === cspRelPosix ||
        norm.endsWith(`/${recipeCspSuffix}`) ||
        norm === recipeCspSuffix ||
        (dirCspSuffix && (norm === dirCspSuffix || norm.endsWith(`/${dirCspSuffix}`)))
      ) {
        return true;
      }
    }
  }

  for (const spec of seamFile.specifiers) {
    if (spec.startsWith("./") || spec.startsWith("../")) {
      if (resolve(seamDir, spec) === cspManifestAbs) return true;
    }
  }
  return false;
}

function parseProvenanceEntry(raw, provenancePathAbs, kind) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return null;
  }
  const recipeId = typeof raw.recipeId === "string" && raw.recipeId.trim() ? raw.recipeId.trim() : null;
  if (!recipeId || !RECIPE_ID_PATTERN.test(recipeId)) return null;
  return {
    recipeId,
    providerKind: typeof raw.providerKind === "string" ? raw.providerKind : null,
    dest: typeof raw.dest === "string" ? raw.dest : null,
    recipeTreeSha256: typeof raw.recipeTreeSha256 === "string" ? raw.recipeTreeSha256 : null,
    liveQualificationStatus: typeof raw.liveQualificationStatus === "string" ? raw.liveQualificationStatus : null,
    liveQualificationChecklist: typeof raw.liveQualificationChecklist === "string" ? raw.liveQualificationChecklist : null,
    provenancePathAbs,
    provenanceKind: kind,
  };
}

async function resolveSafeRecipeDir(candidateAbs, cwdReal) {
  const normalized = resolve(candidateAbs);
  if (!isContained(cwdReal, normalized)) {
    throw new Error(`UNSAFE_PATH:${normalized}`);
  }
  await assertNoSymlinkAncestors(normalized);
  const st = await statOrNull(normalized);
  if (st?.isSymbolicLink()) {
    throw new Error(`SYMLINK_REFUSED:${normalized}`);
  }
  if (st?.isDirectory()) {
    const realDir = await fs.realpath(normalized);
    if (!isContained(cwdReal, realDir)) {
      throw new Error(`UNSAFE_PATH:${normalized}`);
    }
    return realDir;
  }
  return normalized;
}

export async function runDoctorSubcommand({ values, positionals, isJson, cwd, emit, refuse, renderFinding }) {
  if (
    positionals.length !== 1 ||
    values.domain !== undefined ||
    values.provider !== undefined ||
    values.status !== undefined ||
    values.region !== undefined ||
    values.capability !== undefined ||
    values["include-platform"] !== undefined ||
    values.catalog !== undefined ||
    values.registry !== undefined ||
    values.ref !== undefined ||
    values["allow-unverified"] !== undefined ||
    values.dest !== undefined ||
    values.force !== undefined ||
    values.verify !== undefined ||
    values["skip-tests"] !== undefined ||
    values["skip-typecheck"] !== undefined ||
    values["allow-scaffold"] !== undefined ||
    values.env !== undefined
  ) {
    refuse(
      64,
      "OPENLUP_E_CLI_INPUT",
      "Invalid arguments for `openlup recipe doctor`.",
      "Usage: openlup recipe doctor [--adapters-dir <dir>] [--seam-root <dir>] [--strict-stage4] [--json]",
    );
    return;
  }

  const adaptersDirInput = values["adapters-dir"] ?? join("owned", "adapters");
  const seamRootExplicit = values["seam-root"] !== undefined;
  const seamRootInput = values["seam-root"] ?? "owned";
  const strictStage4 = values["strict-stage4"] === true;

  if (!adaptersDirInput.trim() || !seamRootInput.trim()) {
    refuse(
      64,
      "OPENLUP_E_CLI_INPUT",
      "Empty --adapters-dir or --seam-root path.",
      "Pass valid directory paths for --adapters-dir and --seam-root.",
    );
    return;
  }

  const adaptersDirCandidate = resolve(cwd, adaptersDirInput);
  const seamRootCandidate = resolve(cwd, seamRootInput);

  try {
    await assertNoSymlinkAncestors(adaptersDirCandidate);
    await assertNoSymlinkAncestors(seamRootCandidate);
  } catch {
    refuse(
      74,
      "OPENLUP_E_RECIPE_UNSAFE_PATH",
      "Refused symlinked --adapters-dir or --seam-root path.",
      "Use ordinary directories without symlink ancestors.",
    );
    return;
  }

  const adaptersStat = await statOrNull(adaptersDirCandidate);
  if (!adaptersStat || !adaptersStat.isDirectory() || adaptersStat.isSymbolicLink()) {
    refuse(
      74,
      "OPENLUP_E_RECIPE_WORKSPACE_MISSING",
      `Adapters directory does not exist or is not an ordinary directory: ${adaptersDirInput}`,
      "Install a recipe with `openlup recipe add <id>` or pass `--adapters-dir <dir>`.",
    );
    return;
  }
  const adaptersDirAbs = await fs.realpath(adaptersDirCandidate);

  const seamStat = await statOrNull(seamRootCandidate);
  let seamRootAbs = null;
  if (seamStat) {
    if (!seamStat.isDirectory() || seamStat.isSymbolicLink()) {
      refuse(
        74,
        "OPENLUP_E_RECIPE_WORKSPACE_MISSING",
        `Seam root is not an ordinary directory: ${seamRootInput}`,
        "Pass an ordinary application directory for `--seam-root <dir>`.",
      );
      return;
    }
    seamRootAbs = await fs.realpath(seamRootCandidate);
  } else if (seamRootExplicit) {
    refuse(
      74,
      "OPENLUP_E_RECIPE_WORKSPACE_MISSING",
      `Seam root directory does not exist: ${seamRootInput}`,
      "Pass an existing directory for `--seam-root <dir>`.",
    );
    return;
  }

  // Discover installed recipes from canonical .openlup-provenance.json and adjacent *.provenance.json files.
  const discovered = [];
  const seenRecipeDirs = new Set();

  const canonicalProvPath = join(adaptersDirAbs, PROVENANCE_FILENAME);
  const canonicalProvStat = await statOrNull(canonicalProvPath);
  if (canonicalProvStat) {
    if (canonicalProvStat.isSymbolicLink() || !canonicalProvStat.isFile()) {
      refuse(
        74,
        "OPENLUP_E_RECIPE_UNSAFE_PATH",
        `Refused symlinked or non-file provenance ledger: ${displayPath(cwd, canonicalProvPath)}`,
        "Replace the provenance ledger with an ordinary JSON file.",
      );
      return;
    }
    let ledger;
    try {
      ledger = JSON.parse(await fs.readFile(canonicalProvPath, "utf8"));
    } catch {
      refuse(
        74,
        "OPENLUP_E_RECIPE_PROVENANCE_INVALID",
        `Could not read or parse provenance ledger: ${displayPath(cwd, canonicalProvPath)}`,
        "Repair JSON syntax in .openlup-provenance.json or reinstall the affected recipes.",
      );
      return;
    }
    if (
      !ledger ||
      typeof ledger !== "object" ||
      ledger.schemaVersion !== 1 ||
      !ledger.recipes ||
      typeof ledger.recipes !== "object" ||
      Array.isArray(ledger.recipes)
    ) {
      refuse(
        74,
        "OPENLUP_E_RECIPE_PROVENANCE_INVALID",
        `Invalid provenance ledger schema in ${displayPath(cwd, canonicalProvPath)} (expected schemaVersion: 1 and recipes object).`,
        "Repair .openlup-provenance.json or reinstall the affected recipes.",
      );
      return;
    }

    const cwdReal = await fs.realpath(cwd);
    for (const [key, value] of Object.entries(ledger.recipes).sort((a, b) => asciiCompare(a[0], b[0]))) {
      if (
        !value ||
        typeof value !== "object" ||
        Array.isArray(value) ||
        (value.recipeId !== undefined && value.recipeId !== key)
      ) {
        refuse(
          74,
          "OPENLUP_E_RECIPE_PROVENANCE_INVALID",
          `Invalid provenance record for "${key}" in ${displayPath(cwd, canonicalProvPath)}.`,
          "Repair .openlup-provenance.json.",
        );
        return;
      }
      const entry = parseProvenanceEntry({ ...value, recipeId: key }, canonicalProvPath, "canonical");
      if (!entry) {
        refuse(
          74,
          "OPENLUP_E_RECIPE_PROVENANCE_INVALID",
          `Invalid provenance record for "${key}" in ${displayPath(cwd, canonicalProvPath)}.`,
          "Repair .openlup-provenance.json.",
        );
        return;
      }
      const canonicalCandidate = join(adaptersDirAbs, ...entry.recipeId.split("/"));
      let recipeDirAbs;
      try {
        const canonicalSafe = await resolveSafeRecipeDir(canonicalCandidate, cwdReal);
        const canonicalStat = await statOrNull(canonicalSafe);
        if (canonicalStat?.isDirectory()) {
          recipeDirAbs = canonicalSafe;
        } else if (entry.dest) {
          recipeDirAbs = await resolveSafeRecipeDir(resolve(cwdReal, entry.dest), cwdReal);
        } else {
          recipeDirAbs = canonicalSafe;
        }
      } catch (error) {
        if (
          error instanceof Error &&
          (error.message.startsWith("SYMLINK_REFUSED:") || error.message.startsWith("UNSAFE_PATH:"))
        ) {
          refuse(
            74,
            "OPENLUP_E_RECIPE_UNSAFE_PATH",
            `Refused unsafe or symlinked recipe path for "${entry.recipeId}": ${error.message}`,
            "Ensure all provenance recipe paths stay inside the workspace with no symlinks.",
          );
          return;
        }
        throw error;
      }
      seenRecipeDirs.add(recipeDirAbs);
      discovered.push({ ...entry, recipeDirAbs });
    }
  }

  // Scan for adjacent *.provenance.json files inside adaptersDirAbs (and seamRootAbs if distinct).
  const adjacentPaths = new Set();
  try {
    for (const p of await collectAdjacentProvenanceFiles(adaptersDirAbs)) {
      adjacentPaths.add(p);
    }
    if (seamRootAbs && seamRootAbs !== adaptersDirAbs) {
      for (const p of await collectAdjacentProvenanceFiles(seamRootAbs)) {
        adjacentPaths.add(p);
      }
    }
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("SYMLINK_REFUSED:")) {
      refuse(
        74,
        "OPENLUP_E_RECIPE_UNSAFE_PATH",
        `Refused symlinked provenance file: ${error.message.slice("SYMLINK_REFUSED:".length)}`,
        "Remove symlinked *.provenance.json files and retry.",
      );
      return;
    }
    throw error;
  }

  for (const provFileAbs of [...adjacentPaths].sort(asciiCompare)) {
    let rawProv;
    try {
      rawProv = JSON.parse(await fs.readFile(provFileAbs, "utf8"));
    } catch {
      refuse(
        74,
        "OPENLUP_E_RECIPE_PROVENANCE_INVALID",
        `Could not read or parse adjacent provenance file: ${displayPath(cwd, provFileAbs)}`,
        "Repair JSON syntax in the adjacent *.provenance.json file.",
      );
      return;
    }
    if (!rawProv || typeof rawProv !== "object" || Array.isArray(rawProv) || rawProv.schemaVersion !== 1) {
      refuse(
        74,
        "OPENLUP_E_RECIPE_PROVENANCE_INVALID",
        `Invalid provenance schema in ${displayPath(cwd, provFileAbs)} (expected schemaVersion: 1).`,
        "Repair the adjacent *.provenance.json file.",
      );
      return;
    }
    const entry = parseProvenanceEntry(rawProv, provFileAbs, "adjacent");
    if (!entry) {
      refuse(
        74,
        "OPENLUP_E_RECIPE_PROVENANCE_INVALID",
        `Missing recipeId in adjacent provenance file: ${displayPath(cwd, provFileAbs)}`,
        "Repair the adjacent *.provenance.json file.",
      );
      return;
    }
    const cwdRealAdj = await fs.realpath(cwd);
    const siblingDir = provFileAbs.slice(0, -PROVENANCE_SUFFIX.length);
    let recipeDirAbs;
    try {
      const siblingSafe = await resolveSafeRecipeDir(siblingDir, cwdRealAdj);
      const siblingStat = await statOrNull(siblingSafe);
      if (siblingStat?.isDirectory()) {
        recipeDirAbs = siblingSafe;
      } else if (entry.dest) {
        recipeDirAbs = await resolveSafeRecipeDir(resolve(cwdRealAdj, entry.dest), cwdRealAdj);
      } else {
        recipeDirAbs = siblingSafe;
      }
    } catch (error) {
      if (
        error instanceof Error &&
        (error.message.startsWith("SYMLINK_REFUSED:") || error.message.startsWith("UNSAFE_PATH:"))
      ) {
        refuse(
          74,
          "OPENLUP_E_RECIPE_UNSAFE_PATH",
          `Refused unsafe or symlinked recipe path for "${entry.recipeId}": ${error.message}`,
          "Ensure all provenance recipe paths stay inside the workspace with no symlinks.",
        );
        return;
      }
      throw error;
    }
    if (seenRecipeDirs.has(recipeDirAbs)) continue;
    seenRecipeDirs.add(recipeDirAbs);
    discovered.push({ ...entry, recipeDirAbs });
  }

  discovered.sort((a, b) => asciiCompare(a.recipeId, b.recipeId) || asciiCompare(a.recipeDirAbs, b.recipeDirAbs));

  // Collect and lex all application seam source files once.
  const excludedDirs = [adaptersDirAbs, ...discovered.map((d) => d.recipeDirAbs)];
  const seamFilePaths = seamRootAbs ? await collectSeamSourceFiles(seamRootAbs, excludedDirs) : [];
  const lexedSeams = [];
  for (const absPath of seamFilePaths) {
    const raw = await fs.readFile(absPath, "utf8");
    const { tokens } = lexSourceForStaticScan(raw);
    const { specifiers } = extractModuleSpecifiers(tokens);
    lexedSeams.push({ absPath, relDisplay: displayPath(cwd, absPath), tokens, specifiers });
  }

  const recheck = shellCommand([
    "recipe",
    "doctor",
    ...(values["adapters-dir"] ? ["--adapters-dir", values["adapters-dir"]] : []),
    ...(values["seam-root"] ? ["--seam-root", values["seam-root"]] : []),
    ...(strictStage4 ? ["--strict-stage4"] : []),
    ...(isJson ? ["--json"] : []),
  ]);

  const store = await readStoreSeams(seamRootAbs ?? cwd, cwd);
  const recipeReports = [];
  const warnings = [];
  const findings = [];

  for (const item of discovered) {
    const destDisplay = displayPath(cwd, item.recipeDirAbs);
    const provDisplay = displayPath(cwd, item.provenancePathAbs);

    const dirStat = await statOrNull(item.recipeDirAbs);
    if (!dirStat || !dirStat.isDirectory() || dirStat.isSymbolicLink()) {
      findings.push(
        makeFinding(
          "OPENLUP_E_RECIPE_DOCTOR_BROKEN",
          `Installed recipe directory for "${item.recipeId}" is missing or invalid: ${destDisplay}`,
          "Provenance records an installed recipe whose directory no longer exists or is not an ordinary directory.",
          `Reinstall the recipe with \`openlup recipe add ${item.recipeId}\` or remove the stale provenance record.`,
          recheck,
          { checked: "Installed recipe directory presence" },
        ),
      );
      recipeReports.push({
        recipeId: item.recipeId,
        providerKind: item.providerKind,
        dest: destDisplay,
        provenancePath: provDisplay,
        provenanceKind: item.provenanceKind,
        broken: true,
        wired: false,
        matchedSeamFiles: [],
        cspRequired: false,
        cspWired: null,
        cspMatchedFiles: [],
        treeIntegrity: "locally-modified",
        expectedTreeSha256: item.recipeTreeSha256,
        actualTreeSha256: null,
        liveQualificationStatus: item.liveQualificationStatus ?? "offline-protocol-only",
        liveQualificationChecklist: item.liveQualificationChecklist,
      });
      continue;
    }

    const manifestPath = join(item.recipeDirAbs, "recipe.json");
    let manifest = null;
    let manifestError = null;
    try {
      const mStat = await statOrNull(manifestPath);
      if (!mStat || !mStat.isFile() || mStat.isSymbolicLink()) {
        manifestError = `Missing or symlinked recipe.json in ${destDisplay}`;
      } else {
        manifest = JSON.parse(await fs.readFile(manifestPath, "utf8"));
        const errs = validateManifestShape(manifest);
        if (errs.length > 0) manifestError = errs.join(" ");
      }
    } catch {
      manifestError = `Could not parse ${destDisplay}/recipe.json`;
    }

    if (manifestError || !manifest) {
      findings.push(
        makeFinding(
          "OPENLUP_E_RECIPE_DOCTOR_BROKEN",
          `Installed recipe "${item.recipeId}" has an invalid or missing manifest: ${manifestError}`,
          "Doctor requires a valid recipe.json manifest inside each installed recipe directory.",
          `Repair ${destDisplay}/recipe.json or reinstall with \`openlup recipe add ${item.recipeId} --force\`.`,
          recheck,
          { checked: "Installed recipe manifest validation" },
        ),
      );
      recipeReports.push({
        recipeId: item.recipeId,
        providerKind: item.providerKind,
        dest: destDisplay,
        provenancePath: provDisplay,
        provenanceKind: item.provenanceKind,
        broken: true,
        wired: false,
        matchedSeamFiles: [],
        cspRequired: false,
        cspWired: null,
        cspMatchedFiles: [],
        treeIntegrity: "locally-modified",
        expectedTreeSha256: item.recipeTreeSha256,
        actualTreeSha256: null,
        liveQualificationStatus: item.liveQualificationStatus ?? "offline-protocol-only",
        liveQualificationChecklist: item.liveQualificationChecklist,
      });
      continue;
    }

    // (a) Seam wiring check via sourceLexer
    const serverEntryRel = manifest.files?.serverEntry ?? "server/index.ts";
    const serverEntryAbs = resolve(item.recipeDirAbs, ...serverEntryRel.split("/"));
    const importsRecipe = (sf) => seamImportsRecipe(sf, item.recipeDirAbs, serverEntryAbs, item.recipeId, serverEntryRel);
    const matchedSeamFiles = lexedSeams
      .filter(importsRecipe)
      .map((sf) => sf.relDisplay)
      .sort(asciiCompare);
    const wired = matchedSeamFiles.length > 0;
    const seamSupport = await resolveSeamSupport(store, manifest.wiring, item.recipeId);
    if (seamSupport?.status === "not-called") {
      const ownUse = await ownRecipeUse(store, seamSupport, lexedSeams, importsRecipe, item.recipeDirAbs);
      if (ownUse) {
        warnings.push({
          code: SEAM_UNVERIFIED,
          recipeId: item.recipeId,
          message: `${seamSupport.message} Your own code imports the recipe in ${ownUse.join(", ")}. Doctor cannot tell whether that code runs or uses it as intended. Test it in your store.`,
        });
      } else {
        findings.push(
          makeFinding(
            SEAM_NOT_CALLED,
            `Installed recipe "${item.recipeId}" (${destDisplay}) is not used by this store.`,
            seamSupport.message,
            `${seamSupport.alternative ? `Connect the provider at ${seamSupport.alternative.file}#${seamSupport.alternative.symbol} for test mail. ` : ""}${seamSupport.otherUse}`,
            recheck,
            {
              declared: `Recipe wiring ${seamSupport.declared}`,
              bound: "providerSeams in this store's ownership.json",
              checked: "Starter host seams and application import graph (sourceLexer)",
            },
          ),
        );
      }
    } else if (!wired) {
      const suggestedSeam = seamSupport?.seam?.file ?? manifest.wiring?.starterSeam ?? seamRootInput;
      findings.push(
        makeFinding(
          "OPENLUP_E_RECIPE_UNWIRED",
          `Installed recipe "${item.recipeId}" (${destDisplay}) is not imported by any application seam under "${seamRootInput}".`,
          "Installing a recipe copies code into owned/adapters/, but it is inactive until imported by an application seam.",
          `Import "${destDisplay}/${serverEntryRel}" in "${suggestedSeam}" and mount it into your application composition.${seamSupport?.seam && seamSupport.code ? ` ${seamSupport.message}` : ""}`,
          recheck,
          { checked: "Application seam import graph (sourceLexer)" },
        ),
      );
    }

    // (b) CSP coverage check for adapter-component browserSurface
    const cspRequired = manifest.browserSurface?.kind === "adapter-component";
    let cspWired = null;
    let cspMatchedFiles = [];
    if (cspRequired) {
      const cspManifestRel = manifest.browserSurface.cspManifest ?? "browser/csp.json";
      const cspManifestAbs = resolve(item.recipeDirAbs, ...cspManifestRel.split("/"));
      cspMatchedFiles = lexedSeams
        .filter((sf) => seamCoversRecipeCsp(sf, cwd, item.recipeDirAbs, cspManifestAbs, item.recipeId, cspManifestRel))
        .map((sf) => sf.relDisplay)
        .sort(asciiCompare);
      cspWired = cspMatchedFiles.length > 0;
      if (!cspWired) {
        findings.push(
          makeFinding(
            "OPENLUP_E_RECIPE_CSP_UNWIRED",
            `Recipe "${item.recipeId}" declares browserSurface.kind="adapter-component" (${cspManifestRel}), but no seam under "${seamRootInput}" references recipeCspToPaymentElementCsp or "${cspManifestRel}".`,
            "Adapter-component browser surfaces require merging their CSP directives into the application's Content-Security-Policy.",
            `Load "${destDisplay}/${cspManifestRel}" and merge it using recipeCspToPaymentElementCsp() from "@openlup/platform/recipe-guardrails" in your owned CSP/payment-element seam.`,
            recheck,
            { checked: "Adapter-component CSP wiring (sourceLexer)" },
          ),
        );
      }
    }

    // (c) Tree integrity (recipeTreeSha256)
    let actualTreeSha256 = null;
    let treeIntegrity = "locally-modified";
    try {
      const diskFiles = await collectDiskFiles(item.recipeDirAbs);
      const hashed = await hashRecipeTree(item.recipeDirAbs, diskFiles);
      actualTreeSha256 = hashed.recipeTreeSha256;
      if (
        typeof item.recipeTreeSha256 === "string" &&
        SHA256_HEX_PATTERN.test(item.recipeTreeSha256) &&
        actualTreeSha256 === item.recipeTreeSha256
      ) {
        treeIntegrity = "pristine";
      }
    } catch (error) {
      if (error instanceof Error && error.message.startsWith("SYMLINK_REFUSED:")) {
        refuse(
          74,
          "OPENLUP_E_RECIPE_UNSAFE_PATH",
          `Refused symlink inside installed recipe "${item.recipeId}": ${error.message.slice("SYMLINK_REFUSED:".length)}`,
          "Remove symlinks inside the installed recipe directory and retry.",
        );
        return;
      }
      treeIntegrity = "locally-modified";
    }

    // (d) Stage 4 live qualification
    const rawLiveQualificationStatus =
      manifest.liveQualification?.status ?? item.liveQualificationStatus ?? "offline-protocol-only";
    const isLiveQualified =
      rawLiveQualificationStatus === "dated-sandbox-receipt" || rawLiveQualificationStatus === "live-qualified";
    const liveQualificationStatus = isLiveQualified ? "live-qualified" : "offline-protocol-only";
    const liveQualificationChecklist =
      item.liveQualificationChecklist ??
      join(destDisplay, manifest.files?.liveQualificationDoc ?? manifest.liveQualification?.checklist ?? "LIVE_QUALIFICATION.md");

    if (!isLiveQualified) {
      const warnMessage = `Recipe "${item.recipeId}" has liveQualification.status="${rawLiveQualificationStatus}"; complete ${liveQualificationChecklist} before enabling live production traffic.`;
      warnings.push({
        code: "OPENLUP_W_RECIPE_STAGE4_OFFLINE_ONLY",
        recipeId: item.recipeId,
        status: liveQualificationStatus,
        checklist: liveQualificationChecklist,
        message: warnMessage,
      });
      if (strictStage4) {
        findings.push(
          makeFinding(
            "OPENLUP_E_RECIPE_STAGE4_UNQUALIFIED",
            `Recipe "${item.recipeId}" is not Stage 4 live-qualified (status="${rawLiveQualificationStatus}") and --strict-stage4 was requested.`,
            "Offline Stages 1-3 verification never claims live provider account readiness.",
            `Complete the Stage 4 checklist in ${liveQualificationChecklist} and record liveQualification.status="dated-sandbox-receipt" in ${destDisplay}/recipe.json.`,
            recheck,
            { checked: "Stage 4 liveQualification.status (--strict-stage4)" },
          ),
        );
      }
    }

    recipeReports.push({
      recipeId: item.recipeId,
      providerKind: manifest.providerKind,
      dest: destDisplay,
      provenancePath: provDisplay,
      provenanceKind: item.provenanceKind,
      broken: false,
      wired,
      seamSupport,
      matchedSeamFiles,
      cspRequired,
      cspWired,
      cspMatchedFiles,
      treeIntegrity,
      expectedTreeSha256: item.recipeTreeSha256,
      actualTreeSha256,
      liveQualificationStatus,
      liveQualificationChecklist,
    });
  }

  const hasErrors = findings.length > 0;
  const wiredCount = recipeReports.filter((r) => r.wired).length;
  const pristineCount = recipeReports.filter((r) => r.treeIntegrity === "pristine").length;
  const locallyModifiedCount = recipeReports.filter((r) => r.treeIntegrity === "locally-modified").length;
  const liveQualifiedCount = recipeReports.filter((r) => r.liveQualificationStatus === "live-qualified").length;

  const report = {
    command: "recipe doctor",
    state: hasErrors ? "unsatisfied" : warnings.length > 0 ? "healthy-with-warnings" : "healthy",
    exitCode: hasErrors ? 1 : 0,
    adaptersDir: displayPath(cwd, adaptersDirAbs),
    seamRoot: seamRootAbs ? displayPath(cwd, seamRootAbs) : null,
    strictStage4,
    installedCount: recipeReports.length,
    wiredCount,
    pristineCount,
    locallyModifiedCount,
    liveQualifiedCount,
    recipes: recipeReports,
    warnings,
    findings,
  };
  emit(report, renderDoctorText(report, renderFinding));
}
