// Subcommand handlers for `openlup recipe list` and `openlup recipe show`.
import { RECIPE_ID_PATTERN } from "./constants.mjs";
import { asciiCompare, isSafeRelativePosixPath, makeFinding, shellCommand } from "./fsUtils.mjs";
import { validateManifestShape } from "./manifest.mjs";
import {
  buildSuggestedScaffoldCommand,
  findTier2AlternativesForDomain,
  findTier2Provider,
  formatSourceFlags,
  getTier2PlatformProviders,
  resolveCatalogSource,
} from "./registry.mjs";
import { renderListText, renderShowText } from "./render.mjs";
import { readOwnPlatformVersion } from "./semverCompat.mjs";

function tier2ToListEntry(provider, platformVersion) {
  return {
    id: provider.id,
    tier: 2,
    installMethod: "platform-subpath",
    domain: provider.domain,
    providerKind: provider.providerKind,
    displayName: provider.displayName,
    summary: provider.summary,
    status: "built-in",
    regions: Array.isArray(provider.regions) ? [...provider.regions] : ["global"],
    capabilityTags: Array.isArray(provider.capabilityTags) ? [...provider.capabilityTags] : [],
    importPath: provider.importPath,
    starterSeam: provider.wiring?.starterSeam ?? null,
    credentialKeys: Array.isArray(provider.credentials)
      ? provider.credentials.map((c) => c.envSuggestion).filter(Boolean)
      : [],
    openlupPlatformRange: `^${platformVersion}`,
  };
}

export async function runListSubcommand({ values, positionals, cwd, fetchImpl, emit, refuse }) {
  if (
    positionals.length !== 1 ||
    values.provider !== undefined ||
    values.dest !== undefined ||
    values.force !== undefined ||
    values.verify !== undefined ||
    values["skip-tests"] !== undefined ||
    values["skip-typecheck"] !== undefined ||
    values["allow-scaffold"] !== undefined ||
    values["allow-unverified"] !== undefined ||
    values.env !== undefined ||
    values["adapters-dir"] !== undefined ||
    values["seam-root"] !== undefined ||
    values["strict-stage4"] !== undefined
  ) {
    refuse(
      64,
      "OPENLUP_E_CLI_INPUT",
      "Invalid arguments for `openlup recipe list`.",
      "Usage: openlup recipe list [--domain <domain>] [--status <status>] [--region <region>] [--capability <tag>] [--include-platform] [--catalog <dir> | --registry official|<https-url> [--ref <sha|tag>]] [--json]",
    );
    return;
  }

  const includePlatform = values["include-platform"] === true;
  const source = await resolveCatalogSource({
    catalog: values.catalog,
    registry: values.registry,
    ref: values.ref,
    cwd,
    fetchImpl,
  });

  let index = null;
  if (!source.ok) {
    // Allow `--include-platform` without a local recipes/index.json only when neither --catalog nor --registry was explicitly given.
    if (includePlatform && values.catalog === undefined && values.registry === undefined && source.exitCode === 74) {
      index = { schemaVersion: 1, platformVersion: readOwnPlatformVersion(), recipes: [] };
    } else {
      refuse(
        source.exitCode,
        source.code,
        source.message,
        source.fix ?? "Run inside an OpenLup checkout, pass `--catalog <path-to-recipes>`, or pass `--registry official`.",
      );
      return;
    }
  } else {
    try {
      index = await source.readIndex();
    } catch (error) {
      refuse(
        74,
        error?.code ?? "OPENLUP_E_RECIPE_CATALOG_INVALID",
        `Catalog index.json at ${source.label} could not be loaded or parsed as schemaVersion 1.`,
        source.kind === "remote"
          ? "Check the --registry URL / --ref and network reachability."
          : "Regenerate recipes/index.json with `node --experimental-strip-types recipes/scripts/generate-index.ts`.",
      );
      return;
    }
  }

  const platformVersion = index.platformVersion ?? readOwnPlatformVersion();
  const tier3Entries = index.recipes.map((entry) => ({
    ...entry,
    tier: 3,
    installMethod: "recipe-add",
  }));
  const tier2Entries = includePlatform
    ? getTier2PlatformProviders().map((provider) => tier2ToListEntry(provider, platformVersion))
    : [];

  const allEntries = [...tier2Entries, ...tier3Entries].sort((a, b) => asciiCompare(String(a.id), String(b.id)));

  const filtered = allEntries.filter((entry) => {
    if (values.domain !== undefined && entry.domain !== values.domain) return false;
    if (values.status !== undefined && entry.status !== values.status) return false;
    if (values.region !== undefined && (!Array.isArray(entry.regions) || !entry.regions.includes(values.region))) {
      return false;
    }
    if (
      values.capability !== undefined &&
      (!Array.isArray(entry.capabilityTags) || !entry.capabilityTags.includes(values.capability))
    ) {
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
    catalogPath: source.ok ? source.label : null,
    includePlatform,
    platformVersion,
    totalCount: allEntries.length,
    filteredCount: filtered.length,
    domainCounts,
    recipes: filtered,
  };
  emit(report, renderListText(report));
}

export async function runShowSubcommand({ values, positionals, isJson, cwd, fetchImpl, emit, refuse, renderFinding }) {
  if (
    positionals.length !== 2 ||
    values.domain !== undefined ||
    values.provider !== undefined ||
    values.status !== undefined ||
    values.region !== undefined ||
    values.capability !== undefined ||
    values.dest !== undefined ||
    values.force !== undefined ||
    values.verify !== undefined ||
    values["skip-tests"] !== undefined ||
    values["skip-typecheck"] !== undefined ||
    values["allow-scaffold"] !== undefined ||
    values["allow-unverified"] !== undefined ||
    values.env !== undefined ||
    values["adapters-dir"] !== undefined ||
    values["seam-root"] !== undefined ||
    values["strict-stage4"] !== undefined
  ) {
    refuse(
      64,
      "OPENLUP_E_CLI_INPUT",
      "Invalid arguments for `openlup recipe show`.",
      "Usage: openlup recipe show <domain/provider> [--include-platform] [--catalog <dir> | --registry official|<https-url> [--ref <sha|tag>]] [--json]",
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

  // Validate explicit --catalog / --registry combinations before short-circuiting Tier 2.
  if (values.catalog !== undefined && values.registry !== undefined) {
    refuse(
      64,
      "OPENLUP_E_CLI_INPUT",
      "Cannot pass both --catalog and --registry in the same command.",
      "Choose either local `--catalog <dir>` or remote `--registry official|<https-url>`.",
    );
    return;
  }
  if (values.registry === undefined && values.ref !== undefined) {
    refuse(64, "OPENLUP_E_CLI_INPUT", "`--ref` requires `--registry`.", "Pass `--registry official --ref <sha|tag>`.");
    return;
  }

  const tier2 = findTier2Provider(recipeId);
  if (tier2) {
    const platformVersion = readOwnPlatformVersion();
    const importSnippet = tier2.wiring?.factoryExport
      ? `import { ${tier2.wiring.factoryExport} } from "${tier2.importPath}";`
      : `import * as provider from "${tier2.importPath}";`;
    const report = {
      command: "recipe show",
      state: "complete",
      exitCode: 0,
      recipeId,
      tier: 2,
      installMethod: "platform-subpath",
      platformVersion,
      importPath: tier2.importPath,
      installCommand: importSnippet,
      provider: tier2,
      manifest: tier2,
    };
    emit(report, renderShowText(report));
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
      "The requested recipe id is not listed in index.json or built-in Tier 2 providers.",
      `Choose one of the available recipes: ${available}.${altHint}${scaffoldHint}`,
      shellCommand(["recipe", "list", "--include-platform", ...formatSourceFlags(values), ...(isJson ? ["--json"] : [])]),
    );
    emit(
      {
        command: "recipe show",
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
    refuse(74, "OPENLUP_E_RECIPE_UNSAFE_PATH", "Catalog manifestPath failed path safety checks.", "Repair index.json.");
    return;
  }

  let manifest;
  try {
    const res = await source.readFileBytes(entry.manifestPath);
    if (!res.found || !res.bytes) {
      refuse(74, "OPENLUP_E_RECIPE_MANIFEST_INVALID", "Recipe manifest file was not found in catalog.", "Repair catalog.");
      return;
    }
    manifest = JSON.parse(res.bytes.toString("utf8"));
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("SYMLINK_REFUSED:")) {
      refuse(74, "OPENLUP_E_RECIPE_UNSAFE_PATH", "Refused symlinked recipe manifest in catalog.", "Remove catalog symlinks.");
      return;
    }
    if (error?.code && String(error.code).startsWith("OPENLUP_E_")) {
      refuse(74, error.code, error.message, "Check the remote registry and retry.");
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
    tier: 3,
    installMethod: "recipe-add",
    catalogPath: source.label,
    installCommand: shellCommand(["recipe", "add", recipeId, ...formatSourceFlags(values), "--verify"]),
    manifest,
  };
  emit(report, renderShowText(report));
}
