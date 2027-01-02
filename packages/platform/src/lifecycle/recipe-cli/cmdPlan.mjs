// Subcommand handler for `openlup recipe plan` — merged Store Wiring Plan & conflict detection.
import { MULTI_PROVIDER_DOMAINS, RECIPE_ID_PATTERN } from "./constants.mjs";
import { asciiCompare, isSafeRelativePosixPath, makeFinding, shellCommand } from "./fsUtils.mjs";
import { recipeGuardrails, validateManifestShape } from "./manifest.mjs";
import {
  buildSuggestedScaffoldCommand,
  findTier2AlternativesForDomain,
  findTier2Provider,
  formatSourceFlags,
  resolveCatalogSource,
} from "./registry.mjs";
import { renderPlanText } from "./render.mjs";
import {
  areRangesMutuallyCompatible,
  evaluatePlatformCompatibility,
  readOwnPlatformVersion,
  resolveWorkspaceContext,
} from "./semverCompat.mjs";
import { readStoreSeams, resolveSeamSupport } from "./starterSeams.mjs";

const CSP_DIRECTIVE_KEYS = ["script-src", "style-src", "frame-src", "connect-src", "img-src", "child-src"];

export async function runPlanSubcommand({ values, positionals, isJson, cwd, fetchImpl, emit, refuse, renderFinding }) {
  if (
    positionals.length < 2 ||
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
    values["adapters-dir"] !== undefined ||
    values["seam-root"] !== undefined ||
    values["strict-stage4"] !== undefined
  ) {
    refuse(
      64,
      "OPENLUP_E_CLI_INPUT",
      "Invalid arguments for `openlup recipe plan`.",
      "Usage: openlup recipe plan <id1> [<id2> ...] [--env test|live] [--include-platform] [--catalog <dir> | --registry official|<https-url> [--ref <sha|tag>]] [--json]",
    );
    return;
  }

  const env = values.env ?? "test";
  if (env !== "test" && env !== "live") {
    refuse(
      64,
      "OPENLUP_E_CLI_INPUT",
      `Invalid --env value: ${String(values.env)}`,
      "Pass `--env test` or `--env live`.",
    );
    return;
  }

  const recipeIds = positionals.slice(1);
  const seenIds = new Set();
  for (const id of recipeIds) {
    if (!RECIPE_ID_PATTERN.test(id)) {
      refuse(
        64,
        "OPENLUP_E_CLI_INPUT",
        `Invalid recipe id: ${id}`,
        "Supply canonical lowercase `<domain>/<provider>` recipe ids (e.g., payments/adyen tax/avalara).",
      );
      return;
    }
    if (seenIds.has(id)) {
      refuse(
        64,
        "OPENLUP_E_CLI_INPUT",
        `Duplicate recipe id in plan arguments: ${id}`,
        "Pass each recipe id at most once.",
      );
      return;
    }
    seenIds.add(id);
  }

  // Validate explicit --catalog / --registry combinations early.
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

  const ownPlatformVersion = readOwnPlatformVersion();
  const workspace = await resolveWorkspaceContext(cwd, cwd);
  const tier2Matches = new Map();
  const tier3Requested = [];

  for (const id of recipeIds) {
    const tier2 = findTier2Provider(id);
    if (tier2) {
      tier2Matches.set(id, tier2);
    } else {
      tier3Requested.push(id);
    }
  }

  let source = null;
  let index = null;
  if (tier3Requested.length > 0 || values.catalog !== undefined || values.registry !== undefined) {
    source = await resolveCatalogSource({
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
  }

  const resolvedItems = [];
  for (const id of recipeIds) {
    const tier2 = tier2Matches.get(id);
    if (tier2) {
      resolvedItems.push({
        id: tier2.id,
        tier: 2,
        domain: tier2.domain,
        providerKind: tier2.providerKind,
        displayName: tier2.displayName,
        importPath: tier2.importPath,
        openlupPlatformRange: `^${ownPlatformVersion}`,
        testedAgainstPlatformVersion: ownPlatformVersion,
        egressOrigins: [],
        webhookAuth: null,
        wiring: tier2.wiring ?? null,
        testSetup: env === "test" ? tier2.testSetup : undefined,
        credentials: Array.isArray(tier2.credentials) ? tier2.credentials : [],
        csp: null,
      });
      continue;
    }

    const entry = index.recipes.find((item) => item.id === id);
    if (!entry) {
      const [domain] = id.split("/");
      const tier2Alternatives = findTier2AlternativesForDomain(domain);
      const suggestedScaffoldCommand = buildSuggestedScaffoldCommand(id);
      const available = index.recipes.map((r) => r.id).join(", ");
      const altHint =
        tier2Alternatives.length > 0
          ? ` Built-in Tier 2 alternatives in "${domain}": ${tier2Alternatives.map((a) => `${a.id} (${a.importPath})`).join(", ")}.`
          : "";
      const scaffoldHint = suggestedScaffoldCommand ? ` Or scaffold a new recipe: ${suggestedScaffoldCommand}` : "";
      const finding = makeFinding(
        "OPENLUP_E_RECIPE_NOT_FOUND",
        `Recipe "${id}" was not found in the catalog.`,
        "All recipes in `openlup recipe plan` must exist in index.json or built-in Tier 2 platform providers.",
        `Choose one of the available recipes: ${available}.${altHint}${scaffoldHint}`,
        shellCommand(["recipe", "list", "--include-platform", ...formatSourceFlags(values), ...(isJson ? ["--json"] : [])]),
      );
      emit(
        {
          command: "recipe plan",
          state: "unsatisfied",
          exitCode: 1,
          env,
          missingRecipeId: id,
          tier2Alternatives,
          suggestedScaffoldCommand,
          findings: [finding],
        },
        renderFinding(finding),
      );
      return;
    }

    if (!isSafeRelativePosixPath(entry.manifestPath)) {
      refuse(74, "OPENLUP_E_RECIPE_UNSAFE_PATH", `Catalog manifestPath for "${id}" failed path safety checks.`, "Repair index.json.");
      return;
    }

    let manifest;
    try {
      const res = await source.readFileBytes(entry.manifestPath);
      if (!res.found || !res.bytes) {
        refuse(74, "OPENLUP_E_RECIPE_MANIFEST_INVALID", `Manifest file for "${id}" was not found.`, "Repair catalog/registry.");
        return;
      }
      manifest = JSON.parse(res.bytes.toString("utf8"));
    } catch (error) {
      if (error instanceof Error && error.message.startsWith("SYMLINK_REFUSED:")) {
        refuse(74, "OPENLUP_E_RECIPE_UNSAFE_PATH", `Refused symlinked manifest for "${id}".`, "Remove catalog symlinks.");
        return;
      }
      if (error?.code && String(error.code).startsWith("OPENLUP_E_")) {
        refuse(74, error.code, error.message, "Check the remote registry and retry.");
        return;
      }
      refuse(74, "OPENLUP_E_RECIPE_MANIFEST_INVALID", `Could not read or parse manifest for "${id}".`, "Repair recipe.json.");
      return;
    }

    const manifestErrors = validateManifestShape(manifest);
    if (manifestErrors.length > 0) {
      refuse(74, "OPENLUP_E_RECIPE_MANIFEST_INVALID", `${id}: ${manifestErrors.join(" ")}`, "Repair the source recipe manifest.");
      return;
    }

    let cspForEnv = null;
    if (manifest.browserSurface?.kind === "adapter-component" && typeof manifest.browserSurface.cspManifest === "string") {
      const recipeRelPrefix = entry.manifestPath.includes("/")
        ? entry.manifestPath.slice(0, entry.manifestPath.lastIndexOf("/"))
        : "";
      const cspRelPath = recipeRelPrefix
        ? `${recipeRelPrefix}/${manifest.browserSurface.cspManifest}`
        : manifest.browserSurface.cspManifest;
      try {
        const cspRes = await source.readFileBytes(cspRelPath);
        if (cspRes.found && cspRes.bytes) {
          const cspDoc = JSON.parse(cspRes.bytes.toString("utf8"));
          const cspValidation = recipeGuardrails.validateRecipeCspManifest(cspDoc);
          if (!cspValidation.ok) {
            refuse(
              74,
              "OPENLUP_E_RECIPE_CSP_INVALID",
              `Invalid CSP manifest for "${id}": ${cspValidation.errors.join(" ")}`,
              "Repair the recipe's browser/csp.json.",
            );
            return;
          }
          cspForEnv = cspDoc.environments?.[env] ?? null;
        }
      } catch (error) {
        if (error?.code && String(error.code).startsWith("OPENLUP_E_")) {
          refuse(74, error.code, error.message, "Check the remote registry and retry.");
          return;
        }
        refuse(74, "OPENLUP_E_RECIPE_CSP_INVALID", `Could not read or parse CSP manifest for "${id}".`, "Repair browser/csp.json.");
        return;
      }
    }

    resolvedItems.push({
      id: manifest.id,
      tier: 3,
      domain: manifest.domain,
      providerKind: manifest.providerKind,
      displayName: manifest.displayName,
      openlupPlatformRange: manifest.openlupPlatformRange,
      testedAgainstPlatformVersion: manifest.testedAgainstPlatformVersion,
      egressOrigins: Array.isArray(manifest.egressOrigins) ? [...manifest.egressOrigins] : [],
      webhookAuth: manifest.webhookAuth ?? null,
      wiring: manifest.wiring ?? null,
      credentials: Array.isArray(manifest.credentials) ? manifest.credentials : [],
      csp: cspForEnv,
    });
  }

  // Merge outputs
  const envVars = { adapter: [], webhook: [], browser: [] };
  const envOwners = new Map();
  const egressSet = new Set();
  const cspSets = Object.fromEntries(CSP_DIRECTIVE_KEYS.map((key) => [key, new Set()]));
  const webhookRoutes = [];
  const webhookOwners = new Map();
  const starterSeams = [];
  const warnings = [];
  const store = await readStoreSeams(cwd, cwd);
  const domainOwners = new Map();

  for (const item of resolvedItems) {
    const domainList = domainOwners.get(item.domain) ?? [];
    domainList.push(item.id);
    domainOwners.set(item.domain, domainList);

    for (const origin of item.egressOrigins) {
      egressSet.add(origin);
    }

    if (item.csp && typeof item.csp === "object") {
      for (const directive of CSP_DIRECTIVE_KEYS) {
        const list = item.csp[directive];
        if (Array.isArray(list)) {
          for (const sourceOrigin of list) {
            cspSets[directive].add(sourceOrigin);
          }
        }
      }
    }

    for (const cred of item.credentials) {
      if (!Array.isArray(cred.modes) || !cred.modes.includes(env)) continue;
      const bucket = envVars[cred.target] ?? envVars.adapter;
      bucket.push({
        recipeId: item.id,
        providerKind: item.providerKind,
        configKey: cred.configKey,
        envSuggestion: cred.envSuggestion,
        secret: cred.secret,
        required: cred.required,
        target: cred.target,
        modes: [...cred.modes],
      });
      const owners = envOwners.get(cred.envSuggestion) ?? new Set();
      owners.add(item.id);
      envOwners.set(cred.envSuggestion, owners);
    }

    if (item.wiring) {
      const seamSupport = await resolveSeamSupport(store, item.wiring, item.id);
      if (seamSupport.status !== "unknown" && seamSupport.code) {
        warnings.push({ code: seamSupport.code, recipeId: item.id, message: seamSupport.message });
      }
      starterSeams.push({
        starterSeam: seamSupport.seam?.file ?? item.wiring.starterSeam,
        starterMountSymbol: seamSupport.seam?.symbol ?? item.wiring.starterMountSymbol,
        seamSupport,
        recipeId: item.id,
        tier: item.tier,
        providerKind: item.providerKind,
        factoryExport: item.wiring.factoryExport,
        configTypeExport: item.wiring.configTypeExport,
        ...(item.testSetup ? { testSetup: item.testSetup } : {}),
        ...(item.wiring.webhookVerifierExport ? { webhookVerifierExport: item.wiring.webhookVerifierExport } : {}),
        ...(item.wiring.browser ? { browser: item.wiring.browser } : {}),
        ...(item.importPath ? { importPath: item.importPath } : {}),
      });

      if (item.wiring.webhookRoute) {
        const route = item.wiring.webhookRoute;
        webhookRoutes.push({
          recipeId: item.id,
          providerKind: item.providerKind,
          method: route.method,
          suggestedPath: route.suggestedPath,
          ackStatus: route.ackStatus,
          ...(route.ackBody !== undefined ? { ackBody: route.ackBody } : {}),
          ...(route.transportAuthNote ? { transportAuthNote: route.transportAuthNote } : {}),
          ...(item.webhookAuth ? { webhookAuth: item.webhookAuth } : {}),
        });
        const routeList = webhookOwners.get(route.suggestedPath) ?? [];
        routeList.push(item.id);
        webhookOwners.set(route.suggestedPath, routeList);
      }
    }
  }

  for (const target of Object.keys(envVars)) {
    envVars[target].sort((a, b) => asciiCompare(a.envSuggestion, b.envSuggestion) || asciiCompare(a.recipeId, b.recipeId));
  }
  const egressOrigins = [...egressSet].sort(asciiCompare);
  const csp = {};
  for (const directive of CSP_DIRECTIVE_KEYS) {
    if (cspSets[directive].size > 0) {
      csp[directive] = [...cspSets[directive]].sort(asciiCompare);
    }
  }
  webhookRoutes.sort((a, b) => asciiCompare(a.suggestedPath, b.suggestedPath) || asciiCompare(a.recipeId, b.recipeId));
  starterSeams.sort((a, b) => asciiCompare(a.starterSeam, b.starterSeam) || asciiCompare(a.recipeId, b.recipeId));

  // Evaluate conflict rules
  const conflicts = [];
  const findings = [];
  const recheck = shellCommand([
    "recipe",
    "plan",
    ...recipeIds,
    "--env",
    env,
    ...formatSourceFlags(values),
    ...(values["include-platform"] ? ["--include-platform"] : []),
    ...(isJson ? ["--json"] : []),
  ]);

  // 1. Duplicate envSuggestion across different providers
  for (const [envName, ownersSet] of [...envOwners.entries()].sort((a, b) => asciiCompare(a[0], b[0]))) {
    if (ownersSet.size > 1) {
      const owners = [...ownersSet].sort(asciiCompare);
      const message = `Environment variable "${envName}" is declared by multiple providers: ${owners.join(", ")}.`;
      conflicts.push({
        code: "OPENLUP_E_RECIPE_PLAN_ENV_CONFLICT",
        message,
        recipeIds: owners,
        detail: { envSuggestion: envName },
      });
      findings.push(
        makeFinding(
          "OPENLUP_E_RECIPE_PLAN_ENV_CONFLICT",
          message,
          "Distinct providers in the same Store Wiring Plan cannot share an identical envSuggestion without explicit host disambiguation.",
          "Rename one provider's host environment variable in your composition layer or select a non-colliding provider pair.",
          recheck,
          { checked: "Merged credentials envSuggestion uniqueness" },
        ),
      );
    }
  }

  // 2. Colliding webhookRoute.suggestedPath
  for (const [routePath, owners] of [...webhookOwners.entries()].sort((a, b) => asciiCompare(a[0], b[0]))) {
    if (owners.length > 1) {
      const sortedOwners = [...owners].sort(asciiCompare);
      const message = `Webhook route "${routePath}" collides across providers: ${sortedOwners.join(", ")}.`;
      conflicts.push({
        code: "OPENLUP_E_RECIPE_PLAN_WEBHOOK_CONFLICT",
        message,
        recipeIds: sortedOwners,
        detail: { suggestedPath: routePath },
      });
      findings.push(
        makeFinding(
          "OPENLUP_E_RECIPE_PLAN_WEBHOOK_CONFLICT",
          message,
          "Two providers declared the same suggestedPath for inbound webhook delivery.",
          "Mount each provider on a distinct provider-scoped webhook route path.",
          recheck,
          { checked: "Merged webhookRoute.suggestedPath uniqueness" },
        ),
      );
    }
  }

  // 3. Incompatible openlupPlatformRange (workspace + pairwise)
  for (const item of resolvedItems) {
    if (item.tier === 3) {
      const compat = evaluatePlatformCompatibility(workspace, item);
      if (!compat.compatible) {
        const message = `${item.id}: ${compat.note}`;
        conflicts.push({
          code: "OPENLUP_E_RECIPE_PLAN_PLATFORM_CONFLICT",
          message,
          recipeIds: [item.id],
          detail: {
            openlupPlatformRange: item.openlupPlatformRange,
            installedVersion: compat.installedVersion,
          },
        });
        findings.push(
          makeFinding(
            "OPENLUP_E_RECIPE_PLAN_PLATFORM_CONFLICT",
            message,
            "A selected recipe requires an @openlup/platform version range incompatible with the installed workspace.",
            `Upgrade @openlup/platform to satisfy ${item.openlupPlatformRange} or pin a compatible recipe ref.`,
            recheck,
            { checked: "@openlup/platform SemVer range compatibility" },
          ),
        );
      }
    }
  }

  const allRanges = resolvedItems.map((item) => item.openlupPlatformRange);
  if (!areRangesMutuallyCompatible(allRanges, workspace.platformVersion ?? ownPlatformVersion)) {
    const involved = resolvedItems.map((item) => item.id);
    const rangeSummary = resolvedItems.map((item) => `${item.id} (${item.openlupPlatformRange})`).join(", ");
    const message = `Selected recipes declare mutually incompatible @openlup/platform ranges: ${rangeSummary}.`;
    conflicts.push({
      code: "OPENLUP_E_RECIPE_PLAN_PLATFORM_CONFLICT",
      message,
      recipeIds: involved,
      detail: { ranges: Object.fromEntries(resolvedItems.map((item) => [item.id, item.openlupPlatformRange])) },
    });
    findings.push(
      makeFinding(
        "OPENLUP_E_RECIPE_PLAN_PLATFORM_CONFLICT",
        message,
        "No single @openlup/platform version satisfies every selected recipe's openlupPlatformRange.",
        "Align recipe versions or refs so all selected recipes target a shared @openlup/platform version.",
        recheck,
        { checked: "Cross-recipe openlupPlatformRange intersection" },
      ),
    );
  }

  // 4. Duplicate singleton domain (multi-provider allowed for payments, fulfillment, shipping)
  for (const [domain, owners] of [...domainOwners.entries()].sort((a, b) => asciiCompare(a[0], b[0]))) {
    if (owners.length > 1 && !MULTI_PROVIDER_DOMAINS.has(domain)) {
      const sortedOwners = [...owners].sort(asciiCompare);
      const message = `Singleton domain "${domain}" cannot mount multiple providers simultaneously: ${sortedOwners.join(", ")}.`;
      conflicts.push({
        code: "OPENLUP_E_RECIPE_PLAN_DOMAIN_CONFLICT",
        message,
        recipeIds: sortedOwners,
        detail: { domain, multiProviderDomains: [...MULTI_PROVIDER_DOMAINS] },
      });
      findings.push(
        makeFinding(
          "OPENLUP_E_RECIPE_PLAN_DOMAIN_CONFLICT",
          message,
          `Only multi-provider domains (${[...MULTI_PROVIDER_DOMAINS].join(", ")}) allow more than one provider in a Store Wiring Plan.`,
          `Choose a single "${domain}" provider from: ${sortedOwners.join(", ")}.`,
          recheck,
          { checked: "Singleton domain exclusivity" },
        ),
      );
    }
  }

  const hasConflicts = conflicts.length > 0;
  const report = {
    command: "recipe plan",
    state: hasConflicts ? "conflict" : "complete",
    exitCode: hasConflicts ? 1 : 0,
    env,
    catalogPath: source ? source.label : null,
    recipes: resolvedItems.map((item) => ({
      id: item.id,
      tier: item.tier,
      domain: item.domain,
      providerKind: item.providerKind,
      displayName: item.displayName,
      openlupPlatformRange: item.openlupPlatformRange,
      ...(item.importPath ? { importPath: item.importPath } : {}),
    })),
    envVars,
    egressOrigins,
    csp,
    webhookRoutes,
    starterSeams,
    warnings,
    conflicts,
    findings,
  };
  emit(report, renderPlanText(report, renderFinding));
}
