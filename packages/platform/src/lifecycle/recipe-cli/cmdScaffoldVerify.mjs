// Subcommand handlers for `openlup recipe scaffold` and `openlup recipe verify`.
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { PROVIDER_SLUG_PATTERN, PROVENANCE_FILENAME, SCAFFOLD_DOMAINS } from "./constants.mjs";
import {
  asciiCompare,
  assertNoSymlinkAncestors,
  assertNoSymlinkSegments,
  canonicalizePathWithMissingTail,
  displayPath,
  makeFinding,
  shellCommand,
  statOrNull,
} from "./fsUtils.mjs";
import { renderScaffoldText, renderVerifyText } from "./render.mjs";
import { buildScaffoldFiles, formatPascalCase, formatTitleCase } from "./scaffoldTemplates.mjs";
import { verifyRecipeAtPath } from "./verify.mjs";

export async function runScaffoldSubcommand({ values, positionals, isJson, cwd, emit, refuse, renderFinding }) {
  if (
    positionals.length !== 1 ||
    values.status !== undefined ||
    values.region !== undefined ||
    values.catalog !== undefined ||
    values.registry !== undefined ||
    values.ref !== undefined ||
    values["allow-unverified"] !== undefined ||
    values["include-platform"] !== undefined ||
    values.capability !== undefined ||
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
      "Invalid arguments for `openlup recipe scaffold`.",
      "Usage: openlup recipe scaffold --domain <domain> --provider <slug> [--dest <dir>] [--force] [--verify] [--skip-typecheck] [--json]",
    );
    return;
  }

  const domain = typeof values.domain === "string" ? values.domain.trim() : "";
  const provider = typeof values.provider === "string" ? values.provider.trim() : "";
  if (!Object.prototype.hasOwnProperty.call(SCAFFOLD_DOMAINS, domain)) {
    refuse(
      64,
      "OPENLUP_E_CLI_INPUT",
      `Invalid or missing --domain: ${domain || "(empty)"}`,
      `Supply --domain with one of: ${Object.keys(SCAFFOLD_DOMAINS).join(", ")}.`,
    );
    return;
  }
  if (!PROVIDER_SLUG_PATTERN.test(provider)) {
    refuse(
      64,
      "OPENLUP_E_CLI_INPUT",
      `Invalid or missing --provider slug: ${provider || "(empty)"}`,
      "Supply --provider matching ^[a-z][a-z0-9-]{1,47}$ (e.g., acme-pay).",
    );
    return;
  }

  const domainSpec = SCAFFOLD_DOMAINS[domain];
  const providerKind = provider.replaceAll("-", "_");
  const displayName = formatTitleCase(provider);
  const pascalName = formatPascalCase(provider);
  const recipeId = `${domain}/${provider}`;
  const defaultDestRel = join("owned", "adapters", domain, provider);
  const requestedDest = values.dest !== undefined ? values.dest : defaultDestRel;
  if (!requestedDest || !requestedDest.trim()) {
    refuse(64, "OPENLUP_E_CLI_INPUT", "Empty --dest path.", "Pass a non-empty destination directory.");
    return;
  }

  let destAbs;
  try {
    destAbs = await canonicalizePathWithMissingTail(resolve(cwd, requestedDest));
  } catch {
    refuse(
      74,
      "OPENLUP_E_RECIPE_UNSAFE_PATH",
      `Destination path contains a symlink: ${requestedDest}`,
      "Choose a destination directory with no symlink ancestors.",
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
        "Refusing to overwrite existing adapter files without explicit --force.",
        "Inspect existing edits, choose a new --dest, or rerun with `--force` to overwrite.",
        shellCommand([
          "recipe",
          "scaffold",
          "--domain",
          domain,
          "--provider",
          provider,
          ...(values.dest ? ["--dest", values.dest] : []),
          "--force",
          ...(values.verify ? ["--verify"] : []),
          ...(isJson ? ["--json"] : []),
        ]),
      );
      emit(
        { command: "recipe scaffold", state: "refused", exitCode: 1, recipeId, dest: requestedDest, findings: [finding] },
        renderFinding(finding),
      );
      return;
    }
  }

  const { manifest, plannedFiles } = buildScaffoldFiles({
    domain,
    provider,
    providerKind,
    displayName,
    pascalName,
    domainSpec,
  });

  const recipeIdSuffix = `${sep}${recipeId.split("/").join(sep)}`;
  const usesCanonicalContainerLayout = destAbs.endsWith(recipeIdSuffix);
  const containerRoot = usesCanonicalContainerLayout ? resolve(destAbs, "../..") : null;
  const provenancePathAbs =
    usesCanonicalContainerLayout && containerRoot !== null
      ? join(containerRoot, PROVENANCE_FILENAME)
      : `${destAbs}.provenance.json`;

  // Pre-validate target file paths and provenance target before writing a single byte.
  try {
    if (destStat) {
      for (const item of plannedFiles) {
        await assertNoSymlinkSegments(destAbs, item.relPath);
      }
    }
    if (usesCanonicalContainerLayout && containerRoot !== null) {
      await assertNoSymlinkAncestors(containerRoot);
    }
    const provStat = await statOrNull(provenancePathAbs);
    if (provStat && (provStat.isSymbolicLink() || !provStat.isFile())) {
      throw new Error(`SYMLINK_REFUSED:${provenancePathAbs}`);
    }
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("SYMLINK_REFUSED:")) {
      refuse(
        74,
        "OPENLUP_E_RECIPE_UNSAFE_PATH",
        "Refused symlinked destination or provenance path during recipe scaffold.",
        "Remove symlinks under the destination container directory and retry.",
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

  if (usesCanonicalContainerLayout && containerRoot !== null) {
    let existingLedger = { schemaVersion: 1, recipes: {} };
    const provStat = await statOrNull(provenancePathAbs);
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
    await fs.writeFile(
      provenancePathAbs,
      `${JSON.stringify({ schemaVersion: 1, ...provenanceRecord }, null, 2)}\n`,
      "utf8",
    );
  }

  const verifyCommand = shellCommand(["recipe", "verify", destDisplay]);
  let verification = null;
  if (values.verify === true) {
    verification = await verifyRecipeAtPath(
      destDisplay,
      {
        skipTests: false,
        skipTypecheck: values["skip-typecheck"] === true,
        allowScaffold: true,
        json: isJson,
      },
      cwd,
    );
  }

  const exitCode = verification ? verification.exitCode : 0;
  const state = verification
    ? verification.exitCode === 0
      ? verification.state === "scaffold-only"
        ? "scaffold-only"
        : "scaffolded-and-verified"
      : verification.state
    : "scaffolded";
  const report = {
    command: "recipe scaffold",
    state,
    exitCode,
    recipeId: manifest.id,
    providerKind: manifest.providerKind,
    status: manifest.status,
    dest: destDisplay,
    filesCreated: plannedFiles.length,
    recipeTreeSha256,
    exemplarRef: domainSpec.exemplarRef,
    conformanceRunner: domainSpec.conformanceRunner,
    provenancePath: displayPath(cwd, provenancePathAbs),
    verifyCommand,
    liveQualificationChecklist: provenanceRecord.liveQualificationChecklist,
    ...(verification ? { verification } : {}),
  };
  emit(report, renderScaffoldText(report, renderFinding));
}

export async function runVerifySubcommand({ values, positionals, isJson, cwd, emit, refuse, renderFinding }) {
  if (
    positionals.length !== 2 ||
    !positionals[1].trim() ||
    values.domain !== undefined ||
    values.provider !== undefined ||
    values.status !== undefined ||
    values.region !== undefined ||
    values.capability !== undefined ||
    values["include-platform"] !== undefined ||
    values.dest !== undefined ||
    values.catalog !== undefined ||
    values.registry !== undefined ||
    values.ref !== undefined ||
    values["allow-unverified"] !== undefined ||
    values.force !== undefined ||
    values.verify !== undefined ||
    values.env !== undefined ||
    values["adapters-dir"] !== undefined ||
    values["seam-root"] !== undefined ||
    values["strict-stage4"] !== undefined
  ) {
    refuse(
      64,
      "OPENLUP_E_CLI_INPUT",
      "Invalid arguments for `openlup recipe verify`.",
      "Usage: openlup recipe verify <recipe-dir> [--skip-tests] [--skip-typecheck] [--allow-scaffold] [--json]",
    );
    return;
  }
  const report = await verifyRecipeAtPath(
    positionals[1],
    {
      skipTests: values["skip-tests"] === true,
      skipTypecheck: values["skip-typecheck"] === true,
      allowScaffold: values["allow-scaffold"] === true,
      json: isJson,
    },
    cwd,
  );
  emit(report, renderVerifyText(report, renderFinding));
}
