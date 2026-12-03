// Subcommand handlers for `openlup recipe list` and `openlup recipe show`.
import { promises as fs } from "node:fs";
import { resolve } from "node:path";
import { RECIPE_ID_PATTERN } from "./constants.mjs";
import {
  assertNoSymlinkSegments,
  displayPath,
  isContained,
  isSafeRelativePosixPath,
  makeFinding,
  readIndexJson,
  resolveCatalogDir,
  shellCommand,
} from "./fsUtils.mjs";
import { validateManifestShape } from "./manifest.mjs";
import { renderListText, renderShowText } from "./render.mjs";

export async function runListSubcommand({ values, positionals, cwd, emit, refuse }) {
  if (
    positionals.length !== 1 ||
    values.provider !== undefined ||
    values.dest !== undefined ||
    values.force !== undefined ||
    values.verify !== undefined ||
    values["skip-tests"] !== undefined
  ) {
    refuse(
      64,
      "OPENLUP_E_CLI_INPUT",
      "Invalid arguments for `openlup recipe list`.",
      "Usage: openlup recipe list [--domain <domain>] [--status <status>] [--region <region>] [--catalog <dir>] [--json]",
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
      `Catalog index.json in ${catalog.dir} could not be parsed as schemaVersion 1.`,
      "Regenerate recipes/index.json with `node --experimental-strip-types recipes/scripts/generate-index.ts`.",
    );
    return;
  }

  const filtered = index.recipes.filter((entry) => {
    if (values.domain !== undefined && entry.domain !== values.domain) return false;
    if (values.status !== undefined && entry.status !== values.status) return false;
    if (values.region !== undefined && (!Array.isArray(entry.regions) || !entry.regions.includes(values.region))) {
      return false;
    }
    return true;
  });

  const domainCounts = {};
  for (const entry of filtered) {
    domainCounts[entry.domain] = (domainCounts[entry.domain] ?? 0) + 1;
  }

  const report = {
    command: "recipe list",
    state: "complete",
    exitCode: 0,
    catalogPath: displayPath(cwd, catalog.dir),
    platformVersion: index.platformVersion ?? null,
    totalCount: index.recipes.length,
    filteredCount: filtered.length,
    domainCounts,
    recipes: filtered,
  };
  emit(report, renderListText(report));
}

export async function runShowSubcommand({ values, positionals, isJson, cwd, emit, refuse, renderFinding }) {
  if (
    positionals.length !== 2 ||
    values.domain !== undefined ||
    values.provider !== undefined ||
    values.status !== undefined ||
    values.region !== undefined ||
    values.dest !== undefined ||
    values.force !== undefined ||
    values.verify !== undefined ||
    values["skip-tests"] !== undefined
  ) {
    refuse(
      64,
      "OPENLUP_E_CLI_INPUT",
      "Invalid arguments for `openlup recipe show`.",
      "Usage: openlup recipe show <domain/provider> [--catalog <dir>] [--json]",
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
      { command: "recipe show", state: "unsatisfied", exitCode: 1, recipeId, findings: [finding] },
      renderFinding(finding),
    );
    return;
  }
  if (!isSafeRelativePosixPath(entry.manifestPath)) {
    refuse(74, "OPENLUP_E_RECIPE_UNSAFE_PATH", "Catalog manifestPath failed path safety checks.", "Repair index.json.");
    return;
  }
  let manifest;
  try {
    const manifestAbs = resolve(catalog.dir, ...entry.manifestPath.split("/"));
    await assertNoSymlinkSegments(catalog.dir, entry.manifestPath);
    const manifestReal = await fs.realpath(manifestAbs);
    if (!isContained(catalog.dir, manifestReal)) {
      refuse(74, "OPENLUP_E_RECIPE_UNSAFE_PATH", "Resolved manifest escapes catalog root.", "Repair catalog symlinks.");
      return;
    }
    manifest = JSON.parse(await fs.readFile(manifestReal, "utf8"));
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("SYMLINK_REFUSED:")) {
      refuse(74, "OPENLUP_E_RECIPE_UNSAFE_PATH", "Refused symlinked recipe manifest in catalog.", "Remove catalog symlinks.");
      return;
    }
    refuse(74, "OPENLUP_E_RECIPE_MANIFEST_INVALID", "Could not read or parse the recipe manifest in catalog.", "Repair recipe.json.");
    return;
  }
  const manifestErrors = validateManifestShape(manifest);
  if (manifestErrors.length > 0) {
    refuse(74, "OPENLUP_E_RECIPE_MANIFEST_INVALID", manifestErrors.join(" "), "Repair the source recipe manifest.");
    return;
  }
  const report = {
    command: "recipe show",
    state: "complete",
    exitCode: 0,
    recipeId,
    catalogPath: displayPath(cwd, catalog.dir),
    installCommand: shellCommand([
      "recipe",
      "add",
      recipeId,
      ...(values.catalog ? ["--catalog", values.catalog] : []),
      "--verify",
    ]),
    manifest,
  };
  emit(report, renderShowText(report));
}
