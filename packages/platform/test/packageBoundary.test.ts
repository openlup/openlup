import { build } from "esbuild";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, posix, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import ts from "typescript";
import { runRecipeCommand } from "../src/lifecycle/recipeCli.mjs";

// The package's own source reads no environment variable and imports no provider SDK: the
// application passes the environment and every provider client in. The only external client it
// imports are its optional peers: `pg` in the PostgreSQL adapters and `@aws-sdk/client-s3` in the
// default S3 client, each listed here.

const SOURCE_ROOT = fileURLToPath(new URL("../src", import.meta.url));
const ENVIRONMENT_READ = new RegExp(["process", "env"].join("\\s*\\.\\s*"));
const CONTRACTS_LOADER_IDENTIFIERS = new Set([
  "require", "module", "exports", "process", "globalThis", "global", "__dirname", "__filename", "Buffer",
]);
const INTERNAL_HELPER_DIR = "_internal";
const PG_ADAPTERS = new Set([
  "_internal/pgLoader.ts",
  "data/postgresGateway.ts",
  "marketing/server/postgres/acquisitionCaseRoutines.ts",
  "marketing/server/postgres/acquisitionEvidenceRoutines.ts",
  "marketing/server/postgres/partnerAcquisitionRoutines.ts",
  "data/queryBuilder.ts",
  "migrations/postgresRunner.ts",
  "migrations/platformRunner.ts",
  "migrations/qualifiedInstall.ts",
  "migrations/qualified-install/adminProfile.ts",
  "migrations/qualified-install/checkoutOwner.ts",
  "migrations/qualified-install/v2Profile.ts",
  "migrations/selectedCatalogProjection.ts",
  "scheduler/advisoryLock.ts",
]);

function sources(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return sources(path);
    return scannedSource(relative(SOURCE_ROOT, path).split("\\").join("/")) ? [path] : [];
  });
}

function scannedSource(file: string): boolean {
  if (file.split("/")[1] === "contracts") {
    expect(file.endsWith(".ts"), `${file}: every contracts file must be a scanned .ts file`).toBe(true);
  }
  return file.endsWith(".ts");
}

function specifiers(source: string, contracts = false): string[] {
  const found: string[] = [];
  const literal = (node: ts.Node | undefined): node is ts.StringLiteral | ts.NoSubstitutionTemplateLiteral =>
    node !== undefined && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node));
  const add = (node: ts.Node | undefined) => {
    if (literal(node)) found.push(node.text);
  };
  const visit = (node: ts.Node): void => {
    if (contracts) {
      // Reserve these names in every identifier position, including types and
      // property names, so wrappers and aliases cannot expose a loader handle.
      expect(ts.isIdentifier(node) && CONTRACTS_LOADER_IDENTIFIERS.has(node.text) || ts.isMetaProperty(node),
        "Contracts must not reference ambient loader identifiers or meta-properties").toBe(false);
    }
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) add(node.moduleSpecifier);
    if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword
      || (ts.isIdentifier(node.expression) && node.expression.text === "require")
      || (ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "require")
      || (ts.isElementAccessExpression(node.expression) && literal(node.expression.argumentExpression)
        && node.expression.argumentExpression.text === "require"))) {
      if (contracts) expect(literal(node.arguments[0]), "Contracts load targets must be string literals or templates without substitutions").toBe(true);
      add(node.arguments[0]);
    }
    if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) add(node.moduleReference.expression);
    if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) add(node.argument.literal);
    ts.forEachChild(node, visit);
  };
  const file = ts.createSourceFile("boundary.ts", source, ts.ScriptTarget.Latest, true);
  if (contracts) {
    expect(file.typeReferenceDirectives, "Contracts must not reference external types").toEqual([]);
    expect(file.referencedFiles, "Contracts must not reference external files").toEqual([]);
  }
  visit(file);
  return found;
}

type ModuleGraph = Record<string, { contracts?: unknown; internal?: unknown; entries?: string[] }>;

// Read the declaration without importing repository tooling across the package
// boundary. Read the flags and dependency entries used by this package proof.
function readModuleGraph(source: string): ModuleGraph {
  const file = ts.createSourceFile("eslint.config.js", source, ts.ScriptTarget.Latest, true);
  const declaration = file.statements.filter(ts.isVariableStatement).flatMap((statement) => [...statement.declarationList.declarations])
    .find((node) => ts.isIdentifier(node.name) && node.name.text === "PLATFORM_MODULE_GRAPH");
  if (!declaration?.initializer || !ts.isObjectLiteralExpression(declaration.initializer)) throw new Error("Missing literal PLATFORM_MODULE_GRAPH");
  return Object.fromEntries(declaration.initializer.properties.map((module) => {
    if (!ts.isPropertyAssignment(module) || !ts.isObjectLiteralExpression(module.initializer)
      || !(ts.isIdentifier(module.name) || ts.isStringLiteral(module.name))) throw new Error("Expected a literal module declaration");
    const properties = module.initializer.properties.filter(ts.isPropertyAssignment);
    const initializer = (key: string) => {
      const matches = properties.filter(({ name }) => (ts.isIdentifier(name) || ts.isStringLiteral(name)) && name.text === key);
      if (matches.length > 1) throw new Error(`Duplicate ${key} declaration`);
      return matches[0]?.initializer;
    };
    const flag = (key: string) => {
      const value = initializer(key);
      return value?.kind === ts.SyntaxKind.TrueKeyword ? true : value?.getText(file);
    };
    const entries = ["values", "types"].flatMap((key) => {
      const value = initializer(key);
      if (!value) return [];
      if (!ts.isArrayLiteralExpression(value) || !value.elements.every(ts.isStringLiteral)) throw new Error(`Expected literal ${key} entries`);
      return value.elements.map((entry) => entry.text);
    });
    return [module.name.text, { contracts: flag("contracts"), internal: flag("internal"), entries }];
  }));
}

const graph = readModuleGraph(readFileSync(fileURLToPath(new URL("../../../eslint.config.js", import.meta.url)), "utf8"));
const coreEntries = Object.keys(JSON.parse(readFileSync(fileURLToPath(new URL("../../core/package.json", import.meta.url)), "utf8")).exports)
  .map((entry) => `@openlup/core${entry === "." ? "" : entry.slice(1)}`);

function contractsImportAllowed(file: string, specifier: string, graph: ModuleGraph): boolean {
  const module = file.split("/")[0]!;
  if (graph[module]?.contracts !== true) return false;
  if (coreEntries.includes(specifier)) return true;
  // Canonical relative forms only; normalize after validating, so a mid-path
  // climb, URL or alternate separator cannot disappear during resolution.
  if (!/^(?:\.\/)?(?:\.\.\/)*(?:[A-Za-z0-9_-][A-Za-z0-9_.-]*\/)*[A-Za-z0-9_-][A-Za-z0-9_.-]*$/.test(specifier)
    || !specifier.startsWith(".") || !specifier.endsWith(".js")
    || /(?:^|\/)[^/]*\.test(?:Fixtures)?(?:\.[^/]*)?$/.test(specifier)) return false;
  return posix.normalize(posix.join(posix.dirname(file), specifier)).startsWith(`${module}/contracts/`);
}

function sourceImportAllowed(file: string, specifier: string, graph: ModuleGraph): boolean {
  if (file.split("/")[1] === "contracts") return contractsImportAllowed(file, specifier, graph);
  return specifier.startsWith(".")
    || specifier.startsWith("node:")
    || specifier.startsWith("@openlup/core/")
    || specifier === "zod"
    || (specifier === "pg" && PG_ADAPTERS.has(file))
    || ((specifier === "@aws-sdk/client-s3" || specifier === "@aws-sdk/s3-request-presigner") && file === "blob/s3Client.ts");
}

function assertModuleExports(modules: string[], graph: ModuleGraph, manifestExports: Record<string, unknown>, hasFile: (path: string) => boolean, nestedEntries: string[] = []): void {
  // `./package.json` exports the manifest for tooling; it is not a module entry.
  const { "./package.json": _manifestExport, ...exports } = manifestExports;
  const internalEntries = Object.keys(graph).filter((entry) => graph[entry]!.internal !== undefined);
  for (const entry of internalEntries) {
    expect(graph[entry]!.internal, `${entry} internal declaration`).toBe(true);
    expect(graph[entry]!.contracts, `${entry} contracts declaration`).toBeUndefined();
    expect(/^[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+$/.test(entry), `${entry} is a nested internal entry`).toBe(true);
    expect(modules.includes(entry.split("/")[0]!), `${entry} belongs to an existing module`).toBe(true);
    expect(nestedEntries).not.toContain(entry);
    expect(hasFile(`${entry}/index.ts`), `${entry}/index.ts`).toBe(true);
  }
  expect(Object.keys(graph).sort()).toEqual([
    ...modules, ...nestedEntries.filter((entry) => Object.hasOwn(graph, entry)), ...internalEntries,
  ].sort());
  const entries = modules.flatMap((module) => {
    expect(graph[module]!.contracts === undefined || graph[module]!.contracts === true, `${module} contracts declaration`).toBe(true);
    return [module, ...(graph[module]!.contracts === true ? [`${module}/contracts`] : [])];
  });
  for (const entry of nestedEntries) {
    expect(modules.includes(entry.split("/")[0]!), `${entry} belongs to an existing module`).toBe(true);
    expect(/^[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)+$/.test(entry), `${entry} is an exact nested entry`).toBe(true);
    entries.push(entry);
  }
  expect(Object.keys(exports).sort()).toEqual(entries.map((entry) => `./${entry}`).sort());
  for (const entry of entries) {
    expect(hasFile(`${entry}/index.ts`), `${entry}/index.ts`).toBe(true);
    expect(exports[`./${entry}`]).toEqual({
      types: `./dist/${entry}/index.d.ts`, import: `./dist/${entry}/index.js`, default: `./dist/${entry}/index.js`,
    });
  }
}

const platformExports = JSON.parse(readFileSync(fileURLToPath(new URL("../package.json", import.meta.url)), "utf8")).exports as Record<string, unknown>;
const CONTRACT_ENTRIES = Object.keys(platformExports)
  .filter((key) => key !== "./package.json")
  .map((key) => key.slice(2))
  .filter((entry) => entry.endsWith("/contracts") || entry.endsWith("/read-contracts"))
  .sort();
const BROWSER_CONTRACT_AND_PORTABLE_ENTRIES = [
  "pricing/browser",
  "company-identity",
  "market-packs",
  ...CONTRACT_ENTRIES,
];
const moduleDirectories = readdirSync(SOURCE_ROOT, { withFileTypes: true })
  .filter((entry) => entry.isDirectory() && entry.name !== INTERNAL_HELPER_DIR)
  .map((entry) => entry.name);

function relativeImportAllowed(path: string, specifier: string): boolean {
  // Exact browser re-export of the pure validator owner, with no shipping handlers.
  if (path === "pricing/browser/index.ts" && specifier === "../../shipping/thresholdPolicy.js") return true;
  const ownModule = path.split("/")[0]!;
  if (ownModule === INTERNAL_HELPER_DIR) {
    return /^\.\/[A-Za-z0-9_-]+\.js$/.test(specifier);
  }
  if (path.split("/")[1] === "contracts") return contractsImportAllowed(path, specifier, graph);
  const sameModule = /^\.\/[^/]+$/.test(specifier);
  const ownContracts = graph[ownModule]!.contracts === true && contractsImportAllowed(path, specifier, graph);
  const crossModule = /^\.\.\/([^/]+)\/(.+)$/.exec(specifier);
  if (sameModule || ownContracts || (posix.dirname(path) === ownModule && crossModule !== null && crossModule[1] !== ownModule && crossModule[2] === "index.js")) return true;
  if (!/^(?:\.\/)?(?:\.\.\/)*(?:[A-Za-z0-9_-][A-Za-z0-9_.-]*\/)*[A-Za-z0-9_-][A-Za-z0-9_.-]*\.js$/.test(specifier) || !specifier.startsWith(".")) return false;
  const target = posix.normalize(posix.join(posix.dirname(path), specifier));
  const targetModule = target.split("/")[0]!;
  if (targetModule === INTERNAL_HELPER_DIR && ownModule !== "storefront" && path !== "pricing/browser/index.ts") {
    return /^_internal\/[A-Za-z0-9_-]+\.js$/.test(target);
  }
  if (!moduleDirectories.includes(targetModule)) return false;
  const declared = (entry: string) => Object.hasOwn(platformExports, `./${entry}`) && moduleDirectories.includes(entry.split("/")[0]!);
  // Nested callers may use their own module's implementation, while imports
  // into a nested public entry require that exact manifest declaration.
  const callerEntry = path.split("/").slice(0, 2).join("/");
  const targetEntry = target.split("/").slice(0, 2).join("/");
  if (graph[targetEntry]?.internal === true) {
    const caller = Object.hasOwn(graph, callerEntry) ? callerEntry : ownModule;
    return caller === targetEntry
      || (target === `${targetEntry}/index.js` && graph[caller]?.entries?.includes(targetEntry) === true);
  }
  // Internal directories are not new public entries. Keep declared nested
  // entry implementations isolated while allowing ordinary same-module files.
  if (ownModule === targetModule && !target.endsWith("/index.js") && (!declared(targetEntry) || targetEntry === callerEntry)) return true;
  if (ownModule === targetModule && declared(callerEntry) && posix.dirname(target) === ownModule) return true;
  return target.endsWith("/index.js") && declared(target.slice(0, -"/index.js".length));
}

const files = sources(SOURCE_ROOT).map((path) => ({
  path: relative(SOURCE_ROOT, path).split("\\").join("/"),
  source: readFileSync(path, "utf8"),
}));

describe("package source boundary", () => {
  it("plans built-in recipe imports and test inputs against the published entries", async () => {
    const entries = new Map([
      ["payments/stripe", ["createStripePaymentAdapter", "StripePaymentAdapterConfig", "webhookSigningSecrets"]],
      ["tax/stripe", ["createStripeTaxAdapter", "StripeTaxAdapterOptions", "marketPack"]],
      ["communications/resend", ["createResendTransport", "ResendTransportOptions", "testEmailProvider"]],
    ]);
    const ids = [...entries.keys()];
    type Seam = { recipeId: string; importPath: string; factoryExport: string; configTypeExport: string;
      testSetup: string; seamSupport: { status: string } };
    let plan!: { exitCode: number; starterSeams: Seam[] };
    await runRecipeCommand(["plan", ...ids, "--env", "test", "--json"], {
      cwd: resolve(SOURCE_ROOT, "../../../examples/neutral-store"),
      emit: (report: typeof plan) => { plan = report; },
      refuse: (_exit: number, code: string) => { throw new Error(code); },
      setJson: () => undefined,
      renderFinding: (finding: { code: string }) => finding.code,
    });
    expect(plan.exitCode).toBe(0);
    expect(plan.starterSeams.map(s => s.recipeId).sort()).toEqual(ids.sort());
    for (const seam of plan.starterSeams) {
      expect(seam.importPath).toBe(`@openlup/platform/${seam.recipeId}`);
      expect((await import(seam.importPath))[seam.factoryExport]).toBeTypeOf("function");
      const types = readFileSync(join(SOURCE_ROOT, "../dist", seam.recipeId, "index.d.ts"), "utf8");
      expect(types).toContain(`export declare function ${seam.factoryExport}(`);
      expect(types).toMatch(new RegExp(`export (?:type|interface) ${seam.configTypeExport}\\b`));
      const [factory, config, setting] = entries.get(seam.recipeId)!;
      expect([seam.factoryExport, seam.configTypeExport]).toEqual([factory, config]);
      expect(seam.testSetup).toContain(setting);
    }
    const mail = plan.starterSeams.find(s => s.recipeId === "communications/resend")!;
    expect(mail.seamSupport.status).toBe("not-called");
    for (const key of ["MODE", "FROM", "TEST_RECIPIENT", "API_KEY"]) expect(mail.testSetup).toContain(`OPENLUP_EMAIL_${key}`);
  });

  it("typechecks the blob declarations without the optional S3 SDK", () => {
    const options: ts.CompilerOptions = {
      module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext,
      strict: true, noEmit: true, types: ["node"], target: ts.ScriptTarget.ES2022,
    };
    const host = ts.createCompilerHost(options);
    const fileExists = host.fileExists;
    const readFile = host.readFile;
    const blocked = (path: string) => path.replaceAll("\\", "/").includes("/node_modules/@aws-sdk/");
    host.fileExists = (path) => !blocked(path) && fileExists(path);
    host.readFile = (path) => blocked(path) ? undefined : readFile(path);
    const program = ts.createProgram([join(SOURCE_ROOT, "../dist/blob/index.d.ts")], options, host);
    expect(ts.getPreEmitDiagnostics(program).map((diagnostic) => ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"))).toEqual([]);
  }, 30_000);

  it("typechecks the composition, commerce, portability, and lifecycle declarations without pg and references no data-module declarations", () => {
    const entries = ["composition", "commerce", "portability", "lifecycle"];
    const options: ts.CompilerOptions = {
      module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext,
      strict: true, noEmit: true, types: ["node"], target: ts.ScriptTarget.ES2022,
    };
    const host = ts.createCompilerHost(options);
    const fileExists = host.fileExists;
    const readFile = host.readFile;
    const blocked = (path: string) => /\/node_modules\/(?:pg|@types\/pg)\//.test(path.replaceAll("\\", "/"));
    host.fileExists = (path) => !blocked(path) && fileExists(path);
    host.readFile = (path) => blocked(path) ? undefined : readFile(path);
    const program = ts.createProgram(entries.map((entry) => join(SOURCE_ROOT, `../dist/${entry}/index.d.ts`)), options, host);
    expect(ts.getPreEmitDiagnostics(program).map((diagnostic) => ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"))).toEqual([]);
    const declarations = program.getSourceFiles().map((file) => file.fileName.replaceAll("\\", "/"));
    expect(declarations.filter((name) => name.includes("/dist/data/"))).toEqual([]);
  }, 30_000);

  it("scans the whole package source", () => {
    expect(files.map(({ path }) => path)).toEqual(expect.arrayContaining([
      "lifecycle/index.ts", "lifecycle/appUpgrade.ts", "lifecycle/postgresInstallQualification.ts",
      "marketing/index.ts", "marketing/contracts/index.ts", "marketing/server/index.ts",
      "marketing/analytics/noop.ts", "marketing/analytics/dataLayer.ts", "marketing/analytics/routePolicy.ts",
      "marketing/analytics/purchaseFacts.ts", "marketing/consentEvidence.ts",
      "commerce/index.ts", "commerce/contracts/index.ts", "commerce/server/index.ts",
      "invoicing/index.ts", "invoicing/contracts/index.ts",
      "subscriptions/index.ts", "subscriptions/contracts/index.ts", "subscriptions/retention/index.ts",
      "fulfillment/index.ts", "fulfillment/contracts/index.ts", "fulfillment/omnipack/index.ts", "fulfillment/bindings.ts", "fulfillment/contracts/bindings.ts", "composition/fulfillmentContribution.ts",
      "payments/index.ts", "payments/contracts/index.ts", "payments/stripe/index.ts", "payments/tpay/index.ts", "payments/testing/index.ts",
      "shipping/index.ts", "shipping/contracts/index.ts",
      "catalog/index.ts", "catalog/contracts/index.ts",
      "catalog/catalogSkuEnvelope.ts", "catalog/catalogSkuEnvelopeMapper.ts", "catalog/catalogDraftStore.ts", "composition/catalogContribution.ts",
      "catalog/adminBindings.ts", "catalog/bundleBindings.ts", "catalog/bundleRules.ts", "catalog/bundleRuleCodes.ts",
      "catalog/bundleAvailability.ts", "catalog/bundleAvailabilityService.ts", "catalog/bundleCatalogReadPort.ts",
      "catalog/bundleCatalogStore.ts", "catalog/bundleCatalogQueries.ts", "catalog/sql.ts",
      "catalog/adminBundleWritePort.ts", "catalog/adminBundleHandler.ts", "catalog/adminBundleReadHandler.ts", "catalog/sellableBundleHandler.ts",
      "catalog/contracts/bundleAdmin.ts", "catalog/contracts/bundleRead.ts", "catalog/contracts/bundleAvailability.ts",
      "pricing/index.ts", "pricing/browser/index.ts", "pricing/contracts/index.ts",
      "tax/index.ts", "tax/contracts/index.ts", "tax/stripe/index.ts",
      "promotions/index.ts", "promotions/contracts/index.ts",
      "promotions/adminBindings.ts", "promotions/adminPromotionsHandler.ts", "promotions/adminPromotionCodesHandler.ts",
      "promotions/adminPromotionsContracts.ts", "promotions/adminPromotionCodesContracts.ts",
      "promotions/promotionClaims.ts", "promotions/promotionClaimSweepPort.ts", "promotions/sql.ts",
      "communications/index.ts", "communications/contracts/index.ts", "http/webhookSignature.ts",
      "kernel/platformKernel.ts", "bff/dispatch.ts", "composition/composeBundle.ts", "composition/nodeHost.ts",
      "inventory/index.ts", "inventory/contracts/index.ts", "inventory/schemas.ts", "inventory/ports.ts",
    ]));
    const nativeStore = files.find(({ path }) => path === "catalog/bundleCatalogStore.ts")!.source;
    expect(nativeStore).toContain('import type { PgQueryExecutor } from "../data/index.js"');
    expect(specifiers(nativeStore)).not.toContain("pg");
    for (const path of ["catalog/catalogSkuEnvelope.ts", "catalog/catalogSkuEnvelopeMapper.ts", "catalog/catalogDraftStore.ts"]) {
      const source = files.find(file => file.path === path)!.source;
      expect(source).toContain('import type { PgQueryExecutor } from "../data/index.js"');
      expect(specifiers(source)).not.toContain("pg");
    }
    expect(specifiers(files.find(file => file.path === "composition/catalogContribution.ts")!.source)).toEqual(["@openlup/core/readiness", "./buildCapabilityContribution.js"]);
    expect(specifiers(files.find(file => file.path === "composition/buildCapabilityContribution.ts")!.source)).toEqual(["@openlup/core/readiness"]);
    expect(specifiers(files.find(file => file.path === "payments/bindings.ts")!.source)).toEqual(["./contracts/repair.js"]);
    expect(specifiers(files.find(file => file.path === "composition/composeBundle.ts")!.source)
      .filter((specifier) => /(?:^|\/)payments(?:\/|$)/u.test(specifier))).toEqual([]);
    // Shipping lane: audit every source, including contracts and type-only loads.
    for (const { path, source } of files.filter(({ path }) => path.startsWith("shipping/"))) {
      expect(specifiers(source).filter((specifier) => /(?:^|\/)inventory(?:\/|$)/u.test(specifier)), path).toEqual([]);
    }

  });

  it.each(files)("$path reads no environment variable", ({ source }) => {
    expect(source).not.toMatch(ENVIRONMENT_READ);
  });

  it("keeps K2b stores, adapters and recovery helpers exclusively at the server entry", async () => {
    const browser = await import("../src/commerce/index.js");
    const server = await import("../src/commerce/server/index.js");
    for (const name of ["createCommerceOrderDraftRpcPort", "createManagedCommerceRuntimeOrderPort", "createConfiguratorIntentPersistenceRpcPort", "createCommerceCheckoutResumeQueryPort", "createExpiredCheckoutRecoveryPolicy", "generateCheckoutRecoveryToken"] as const) {
      expect(typeof server[name]).toBe("function");
      expect(name in browser).toBe(false);
    }
  });

  it.each(files)("$path imports only relative modules, node built-ins, core, zod and the allowed pg adapters", ({ path, source }) => {
    const contracts = path.split("/")[1] === "contracts";
    if (contracts) {
      expect(graph[path.split("/")[0]!]!.contracts, `${path} must declare contracts in the module graph`).toBe(true);
    }
    for (const specifier of specifiers(source, contracts)) {
      expect(sourceImportAllowed(path, specifier, graph), `${path} imports ${specifier}`).toBe(true);
    }
  });

  it("gives every module its public entry and exactly its declared contracts sub-entry", () => {
    const modules = readdirSync(SOURCE_ROOT, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && entry.name !== INTERNAL_HELPER_DIR)
      .map((entry) => entry.name)
      .sort();
    const manifest = JSON.parse(readFileSync(fileURLToPath(new URL("../package.json", import.meta.url)), "utf8")) as {
      exports: Record<string, unknown>;
    };
    expect(manifest.exports["./package.json"]).toBe("./package.json");
    assertModuleExports(modules, graph, manifest.exports, (path) => existsSync(join(SOURCE_ROOT, path)), ["account-support/read-contracts", "catalog/read-contracts", "commerce/read-contracts", "marketing/read-contracts", "payments/read-contracts", "pricing/read-contracts", "subscriptions/read-contracts", "commerce/checkout-contracts", "account-support/postgres", "blob/gcs", "commerce/server/postgres", "channels/server", "channels/testing", "risk/server", "company-identity/server", "operations/server", "marketing/server", "marketing/server/postgres", "marketing/testing", "commerce/server", "commerce/server/destinations", "commerce/server/native-checkout", "invoicing/postgres", "pricing/browser", "communications/resend", "communications/klaviyo", "communications/testing", "payments/stripe", "payments/tpay", "payments/testing", "catalog/testing", "tax/stripe", "fulfillment/omnipack", "fulfillment/native", "fulfillment/testing", "shipping/testing", "accounting/testing", "observability/testing", "storefront/testing", "subscriptions/retention"]);
  });

  it("keeps market pack sources and published types free of outside dependencies", () => {
    for (const dir of ["market-packs", "../dist/market-packs"]) {
      for (const file of sources(join(SOURCE_ROOT, dir))) {
        const imports = specifiers(readFileSync(file, "utf8"), true);
        expect(imports.filter((name) => !/^\.\/[A-Za-z0-9_-]+\.js$/.test(name)), file).toEqual([]);
      }
    }
  });

  it("bundles the marketing server entry without PostgreSQL adapters or the optional pg peer", async () => {
    const result = await build({
      entryPoints: [join(SOURCE_ROOT, "marketing/server/index.ts")],
      bundle: true, platform: "node", packages: "external", format: "esm", write: false,
      treeShaking: false, metafile: true, logLevel: "silent",
    });
    const inputs = Object.keys(result.metafile!.inputs).map(path => path.split("\\").join("/"));
    expect(inputs.some(path => path.endsWith("marketing/server/acquisitionCaseHandlers.ts"))).toBe(true);
    expect(inputs.filter(path => path.includes("marketing/server/postgres/"))).toEqual([]);
    const imports = Object.values(result.metafile!.outputs).flatMap(output => output.imports.map(entry => entry.path));
    expect(imports.filter(path => /^(?:pg|pg-pool|pg-protocol)(?:\/|$)/.test(path))).toEqual([]);
  });

  it("refuses to bundle application lifecycle filesystem operations for a browser", async () => {
    await expect(build({
      entryPoints: [join(SOURCE_ROOT, "lifecycle/index.ts")],
      bundle: true, platform: "browser", format: "esm", write: false,
      treeShaking: false, logLevel: "silent",
    })).rejects.toThrow(/node:fs|node:crypto|node:path/);
  });

  it("refuses to bundle storefront test support for a browser", async () => {
    await expect(build({
      entryPoints: [join(SOURCE_ROOT, "storefront/testing/index.ts")],
      bundle: true, platform: "browser", format: "esm", write: false,
      treeShaking: false, logLevel: "silent",
    })).rejects.toThrow(/node:fs|node:crypto|node:path/);
  });

  it("bundles tax contracts for a browser without the tax server entry or provider code", async () => {
    const root = fileURLToPath(new URL("../../../", import.meta.url));
    const tax = join(SOURCE_ROOT, "tax/contracts");
    const pricing = join(root, "packages/core/dist/pricing");
    const result = await build({
      absWorkingDir: root, entryPoints: [join(tax, "index.ts")],
      bundle: true, platform: "browser", format: "esm", write: false, metafile: true, logLevel: "silent",
    });
    const inputs = Object.keys(result.metafile!.inputs).map(path => resolve(root, path));
    expect(inputs).toContain(join(tax, "schemas.ts"));
    expect(inputs.filter(path => !path.startsWith(tax + sep) && !path.startsWith(pricing + sep))).toEqual([]);
  });

  it("bundles the commerce browser entry without Node built-ins or the server entry", async () => {
    const result = await build({
      entryPoints: [join(SOURCE_ROOT, "commerce/index.ts")],
      bundle: true, platform: "browser", format: "esm", write: false,
      treeShaking: false, metafile: true, logLevel: "silent",
    });
    const inputs = Object.keys(result.metafile!.inputs).map(path => path.replaceAll("\\", "/"));
    expect(inputs.some(path => path.endsWith("commerce/offerAvailabilitySchemas.ts"))).toBe(true);
    expect(inputs.some(path => path.endsWith("commerce/offerAvailability.ts"))).toBe(true);
    expect(inputs.some(path => path.endsWith("commerce/checkoutCommandSchemas.ts"))).toBe(true);
    expect(inputs.some(path => path.endsWith("commerce/offerEvidenceSchemas.ts"))).toBe(true);
    expect(inputs.some(path => path.endsWith("commerce/paymentContinuation.ts"))).toBe(true);
    expect(inputs.filter(path => path.includes("commerce/server/") || path.startsWith("node:"))).toEqual([]);
    expect(result.outputFiles[0]!.text).toContain("offerAvailabilityRequestItems");
  });

  it("bundles accounting and accounting/contracts for a browser without Node built-ins, pg or testing harnesses", async () => {
    for (const entry of ["accounting/index.ts", "accounting/contracts/index.ts"] as const) {
      const result = await build({
        entryPoints: [join(SOURCE_ROOT, entry)],
        bundle: true, platform: "browser", format: "esm", write: false,
        treeShaking: false, metafile: true, logLevel: "silent",
      });
      const inputs = Object.keys(result.metafile!.inputs).map(path => path.replaceAll("\\", "/"));
      const imports = Object.values(result.metafile!.outputs).flatMap(output => output.imports.map(imp => imp.path));
      expect(inputs.some(path => path.endsWith(entry))).toBe(true);
      expect(inputs.filter(path => path.includes("accounting/testing/") || path.startsWith("node:") || /(?:^|\/)pg(?:\/|$)/.test(path))).toEqual([]);
      expect(imports.filter(path => path.startsWith("node:") || /^(?:pg|pg-pool|pg-protocol)(?:\/|$)/.test(path))).toEqual([]);
      if (entry === "accounting/index.ts") {
        expect(result.outputFiles[0]!.text).toContain("validateAccountingExportRecord");
      }
    }
  });

  it("bundles observability and observability/contracts for a browser without Node built-ins, pg or testing harnesses", async () => {
    for (const entry of ["observability/index.ts", "observability/contracts/index.ts"] as const) {
      const result = await build({
        entryPoints: [join(SOURCE_ROOT, entry)],
        bundle: true, platform: "browser", format: "esm", write: false,
        treeShaking: false, metafile: true, logLevel: "silent",
      });
      const inputs = Object.keys(result.metafile!.inputs).map(path => path.replaceAll("\\", "/"));
      const imports = Object.values(result.metafile!.outputs).flatMap(output => output.imports.map(imp => imp.path));
      expect(inputs.some(path => path.endsWith(entry))).toBe(true);
      expect(inputs.filter(path => path.includes("observability/testing/") || path.startsWith("node:") || /(?:^|\/)pg(?:\/|$)/.test(path))).toEqual([]);
      expect(imports.filter(path => path.startsWith("node:") || /^(?:pg|pg-pool|pg-protocol)(?:\/|$)/.test(path))).toEqual([]);
      if (entry === "observability/index.ts") {
        expect(result.outputFiles[0]!.text).toContain("createSafeTelemetryPort");
        expect(result.outputFiles[0]!.text).toContain("emitDeprecationNoticeOnce");
      }
    }
  });

  it.each(["accounting/testing/index.ts", "observability/testing/index.ts"])("refuses to bundle %s test support for a browser", async (entry) => {
    await expect(build({
      entryPoints: [join(SOURCE_ROOT, entry)],
      bundle: true, platform: "browser", format: "esm", write: false,
      treeShaking: false, logLevel: "silent",
    })).rejects.toThrow(/node:crypto|node:util/);
  });

  it("bundles every declared contract and each portable browser entry", () => {
    const contracts = moduleDirectories.filter(name => graph[name]!.contracts).map(name => `${name}/contracts`);
    expect(CONTRACT_ENTRIES).toHaveLength(29);
    expect(CONTRACT_ENTRIES.filter(entry => entry.endsWith("/contracts"))).toEqual(contracts.sort());
    expect(BROWSER_CONTRACT_AND_PORTABLE_ENTRIES).toEqual([
      "pricing/browser", "company-identity", "market-packs", ...CONTRACT_ENTRIES,
    ]);
  });

  it.each(BROWSER_CONTRACT_AND_PORTABLE_ENTRIES)("bundles %s for a browser without Node built-ins, pg, server, or testing modules", async (entry) => {
    const result = await build({
      entryPoints: [join(SOURCE_ROOT, `${entry}/index.ts`)],
      bundle: true, platform: "browser", format: "esm", write: false,
      treeShaking: false, metafile: true, logLevel: "silent",
    });
    const inputs = Object.keys(result.metafile!.inputs).map((path) => path.replaceAll("\\", "/"));
    const imports = Object.values(result.metafile!.outputs).flatMap((output) => output.imports.map((imp) => imp.path));
    expect(inputs.some((path) => path.endsWith(`${entry}/index.ts`))).toBe(true);
    if (entry === "commerce/read-contracts") {
      expect(inputs.filter(path => /(?:^|\/)commerce\/(?:model\/|(?:checkoutSchemas|checkoutCommandSchemas|configuratorIntentSchemas|oms\/(?:omsControlPlane|omsContractRequests))\.[jt]s$)/.test(path))).toEqual([]);
    }
    if (entry.endsWith("/read-contracts")) {
      expect(inputs.filter(path => /(?:^|\/)(?:catalog|commerce|marketing)\/(?:index|orderReviewFailure)\.[jt]s$/.test(path))).toEqual([]);
    }
    expect(inputs.filter((path) =>
      path.startsWith("node:")
      || /(?:^|\/)pg(?:\/|$)/.test(path)
      || path.includes("/server/")
      || path.includes("/testing/"),
    )).toEqual([]);
    expect(imports.filter((path) =>
      path.startsWith("node:") || /^(?:pg|pg-pool|pg-protocol)(?:\/|$)/.test(path),
    )).toEqual([]);
  });

  it("refuses to bundle commerce/server for a browser (negative control)", async () => {
    await expect(build({
      entryPoints: [join(SOURCE_ROOT, "commerce/server/index.ts")],
      bundle: true, platform: "browser", format: "esm", write: false,
      treeShaking: false, logLevel: "silent",
    })).rejects.toThrow(/node:crypto|node:fs|node:path/);
  });

  it("loads the destination port without commerce, payment or subscription entry graphs", async () => {
    const { metafile } = await build({
      entryPoints: [join(SOURCE_ROOT, "commerce/server/destinations/index.ts")],
      bundle: true, platform: "node", format: "esm", write: false, treeShaking: false, metafile: true,
    });
    const inputs = Object.keys(metafile.inputs).map(path => path.replaceAll("\\", "/"));
    expect(inputs.some(path => path.endsWith("commerce/checkoutCommandSchemas.ts"))).toBe(true);
    expect(inputs.filter(path => /commerce\/index\.ts$|(?:^|\/)(?:payments?|subscriptions?)\//u.test(path))).toEqual([]);
  });

  it.each(files)("$path reaches another module only through a permitted entry", ({ path, source }) => {
    for (const specifier of specifiers(source).filter((value) => value.startsWith("."))) {
      expect(relativeImportAllowed(path, specifier), `${path} imports ${specifier}`).toBe(true);
    }
  });

  it("keeps the storefront registry private and exposes only its entry to proof consumers", () => {
    expect(Object.hasOwn(platformExports, "./storefront/registry")).toBe(false);
    expect(graph["storefront/registry"]?.internal).toBe(true);
    for (const [file, entry] of [
      ["lifecycle/storefrontVerification.ts", "../storefront/registry/index.js"],
      ["storefront/testing/scenarios.ts", "../registry/index.js"],
    ] as const) {
      expect(relativeImportAllowed(file, entry)).toBe(true);
      expect(relativeImportAllowed(file, entry.replace("index.js", "definition.js"))).toBe(false);
    }
    expect(relativeImportAllowed("storefront/index.ts", "./registry/index.js")).toBe(false);
    expect(relativeImportAllowed("payments/index.ts", "../storefront/registry/index.js")).toBe(false);
  });

  it.each(files.filter(({ path }) => path.startsWith("blob/")))("$path has no data-module imports, including types", ({ source }) => {
    expect(specifiers(source).filter((specifier) => specifier.startsWith("../data/"))).toEqual([]);
  });

  it("accepts only the single declared contracts export with the normal export shape (negative plants)", () => {
    const moduleGraph = readModuleGraph('export const PLATFORM_MODULE_GRAPH = { example: { contracts: true } };');
    const entry = (name: string) => ({ types: `./dist/${name}/index.d.ts`, import: `./dist/${name}/index.js`, default: `./dist/${name}/index.js` });
    const exports = { "./example": entry("example"), "./example/contracts": entry("example/contracts") };
    const hasFile = (path: string) => ["example/index.ts", "example/contracts/index.ts"].includes(path);
    expect(() => assertModuleExports(["example"], moduleGraph, exports, hasFile)).not.toThrow();
    expect(relativeImportAllowed("commerce/server/handlerSupport.ts", "../oms/omsContracts.js")).toBe(true);
    expect(relativeImportAllowed("commerce/index.ts", "./model/omsReadModel.js")).toBe(true);
    expect(relativeImportAllowed("commerce/model/omsReadModel.ts", "../../../private.js")).toBe(false);
    const nestedSpecifier = "./resend/index.js";
    expect(relativeImportAllowed("communications/index.ts", nestedSpecifier)).toBe(true);
    expect(relativeImportAllowed("communications/index.ts", nestedSpecifier.replace("index.js", "private.js"))).toBe(false);
    expect(relativeImportAllowed("communications/index.ts", "./undeclared/index.js")).toBe(false);
    expect(relativeImportAllowed("communications/resend/index.ts", "../undeclared/index.js")).toBe(false);
    expect(relativeImportAllowed("communications/index.ts", "../absent/vendor/index.js")).toBe(false);
    expect(() => assertModuleExports(["example"], moduleGraph, exports, hasFile, ["absent/adapter"])).toThrow();
    const undeclared: ModuleGraph = { example: {} };
    expect(() => assertModuleExports(["example"], undeclared, { "./example": entry("example") }, hasFile)).not.toThrow();
    for (const invalid of [
      { "./example": entry("example") },
      { ...exports, "./example/contracts/extra": entry("example/contracts/extra") },
      { ...exports, "./example/client": entry("example/client") },
      { ...exports, "./example/contracts": entry("example") },
      { ...exports, "./example/contracts": { types: "./dist/example/contracts/index.d.ts", import: "./dist/example/contracts/index.js" } },
    ]) expect(() => assertModuleExports(["example"], moduleGraph, invalid, hasFile)).toThrow();
    expect(() => assertModuleExports(["example"], undeclared, exports, hasFile)).toThrow();
    expect(() => assertModuleExports(["example"], moduleGraph, exports, (path) => path === "example/index.ts")).toThrow();
    for (const contracts of [false, "contracts", ["contracts", "client"]]) {
      const invalidGraph = readModuleGraph(`export const PLATFORM_MODULE_GRAPH = { example: { contracts: ${JSON.stringify(contracts)} } };`);
      expect(() => assertModuleExports(["example"], invalidGraph, exports, hasFile)).toThrow();
    }
  });

  it("refuses server, neighbour and dependency imports from synthetic contracts (negative plants)", () => {
    const moduleGraph: ModuleGraph = { example: { contracts: true } };
    for (const file of ["example/contracts/index.ts", "example/contracts/nested/value.ts"]) {
      const up = file.includes("/nested/") ? "../../" : "../";
      for (const specifier of ["./own.js", "./nested/own.js", ...coreEntries, ...(up === "../../" ? ["../own.js"] : [])]) {
        expect(contractsImportAllowed(file, specifier, moduleGraph), `${file} imports ${specifier}`).toBe(true);
      }
      for (const specifier of [
        `${up}index.js`, `${up}server.js`, `${up}../data/index.js`, `${up}../http/index.js`,
        `${up}contracts/../server.js`, "./bridge.testFixtures.js", "./bridge.test.js", "././own.js", "./nested/../own.js",
        "./helper.mjs", "./helper.cjs", "./helper.mts", "./helper.cts", "./helper.ts", "./helper.tsx", "./helper.json", "./helper",
        "./%2e%2e/server.js", "./..\\server.js", "./own.js?server", "node:fs", "pg", "@example/provider-sdk", "zod",
        "@openlup/platform/example/contracts", "@openlup/core", "@openlup/core/src/private", "@openlup/core/platform-runtime/extra",
        "@OpenLup/core/platform-runtime", "/example/contracts/index.js", "file:///example/contracts/index.js", "#alias", "@/alias",
      ]) {
        // Exercise extraction and the same predicate used by the real source scan.
        for (const source of [
          `import type { Value } from ${JSON.stringify(specifier)};`,
          `export * from ${JSON.stringify(specifier)};`,
          `const value = import(\`${specifier.replaceAll("\\", "\\\\")}\`);`,
          `module.require(${JSON.stringify(specifier)});`,
          `import value = require(${JSON.stringify(specifier)});`,
          `type Value = import(${JSON.stringify(specifier)}).Value;`,
        ]) {
          expect(specifiers(source)).toEqual([specifier]);
          expect(() => {
            for (const imported of specifiers(source)) expect(contractsImportAllowed(file, imported, moduleGraph)).toBe(true);
          }).toThrow();
        }
      }
    }
    expect(contractsImportAllowed("example/contracts/index.ts", "./own.js", { example: {} })).toBe(false);
  });

  it("refuses every contracts file the source scan cannot check (negative plants)", () => {
    for (const directory of ["example/contracts", "example/contracts/nested"]) {
      expect(scannedSource(`${directory}/helper.ts`)).toBe(true);
      for (const name of ["helper.mts", "helper.cts", "helper.js", "helper.mjs", "helper.cjs", "helper.tsx", "helper.json", "helper.txt", "helper"]) {
        expect(() => scannedSource(`${directory}/${name}`)).toThrow("every contracts file must be a scanned .ts file");
      }
    }
    expect(scannedSource("example/server.js")).toBe(false);
  });

  it("refuses non-literal contracts loads (negative plants)", () => {
    for (const target of ["target", '"p" + "g"', "`./${target}.js`", "42", "null", "...targets", ""]) {
      const sources = [`require(${target});`, `module.require(${target});`, `globalThis.require(${target});`,
        `process.mainModule.require(${target});`, `module["require"](${target});`, `registry["require"](${target});`];
      if (target !== "" && target !== "...targets") sources.push(`import(${target});`);
      for (const source of sources) expect(() => specifiers(source, true)).toThrow("Contracts load targets must be string literals");
    }
    for (const source of ['import("./own.js");', "import(`./own.js`);"]) {
      expect(specifiers(source, true)).toEqual(["./own.js"]);
    }
    for (const source of ['require("./own.js");', "module.require(`./own.js`);"]) {
      expect(() => specifiers(source, true)).toThrow("Contracts must not reference ambient loader identifiers");
    }
  });

  it("refuses ambient loader identifiers in contracts values and types (negative plants)", () => {
    for (const identifier of ["require", "module", "exports", "process", "globalThis", "global", "__dirname", "__filename", "Buffer"]) {
      for (const source of [`const value = ${identifier};`, `type Value = typeof ${identifier};`, `type Value = ${identifier};`]) {
        expect(() => specifiers(source, true), source).toThrow("Contracts must not reference ambient loader identifiers");
      }
    }
    for (const source of ["import.meta;", "const value = import.meta.url;"]) {
      expect(() => specifiers(source, true), source).toThrow("Contracts must not reference ambient loader identifiers or meta-properties");
    }
  });

  it.each([
    'require!("pg");',
    '(require as any)("pg");',
    '(<any>require)("pg");',
    'module.require!("pg");',
    '(module.require as any)("pg");',
    '(0, require)("pg");',
    'process.getBuiltinModule("node:fs");',
    'process.getBuiltinModule("node:module").createRequire(import.meta.url)("pg");',
  ])("refuses a wrapped or builtin contracts loader: %s (negative plant)", (source) => {
    expect(() => specifiers(source, true)).toThrow("Contracts must not reference ambient loader identifiers");
  });

  it("permits browser-safe contracts types, validators, pure functions and allowed imports (positive plant)", () => {
    const source = `
      import type { OwnValue } from "./own.js";
      import { validate } from "./validator.js";
      export type { PlatformSettings } from "@openlup/core/platform-runtime";
      export type Contract = { value: OwnValue };
      const schema = { parse(value: unknown): string {
        if (typeof value !== "string") throw new Error("Expected a string");
        return value.trim();
      } };
      export function normalize(value: unknown): string { return validate(schema.parse(value)); }
      export const loadOwn = () => import("./own.js");
    `;
    const imported = specifiers(source, true);
    expect(imported).toEqual(["./own.js", "./validator.js", "@openlup/core/platform-runtime", "./own.js"]);
    for (const specifier of imported) {
      expect(sourceImportAllowed("example/contracts/index.ts", specifier, { example: { contracts: true } })).toBe(true);
    }
  });

  it("refuses triple-slash type and path references in contracts (negative plants)", () => {
    for (const source of ['/// <reference types="node" />\nexport {};', '/// <reference path="../server.ts" />\nexport {};']) {
      expect(() => specifiers(source, true)).toThrow("Contracts must not reference external");
    }
  });

  it("checks member-call loads in every source file (negative plants)", () => {
    const moduleGraph: ModuleGraph = { example: { contracts: true } };
    for (const source of ['globalThis.require("pg");', 'process.mainModule.require("pg");', 'module["require"]("pg");']) {
      expect(specifiers(source)).toEqual(["pg"]);
      for (const specifier of specifiers(source)) {
        expect(sourceImportAllowed("example/server.ts", specifier, moduleGraph)).toBe(false);
      }
      expect(() => specifiers(source, true)).toThrow("Contracts must not reference ambient loader identifiers");
    }
    expect(sourceImportAllowed("data/postgresGateway.ts", "pg", moduleGraph)).toBe(true);
  });

  it("recognizes the forms it refuses", () => {
    expect("const value = process . env.X;").toMatch(ENVIRONMENT_READ);
    expect(specifiers('import { a } from "provider-sdk";\nimport "side-sdk";\nawait import("other-sdk"); require("third-sdk");'))
      .toEqual(["provider-sdk", "side-sdk", "other-sdk", "third-sdk"]);
    expect(specifiers('// import("commented-sdk")\nclient.from("table_name");')).toEqual([]);
  });
});

it("keeps the settings tool registry private and serves MCP through the command with an input stream", async () => {
  const operations = await import("@openlup/platform/operations/server");
  const portable = await import("@openlup/platform/operations");
  expect(portable.toolInputSchema).toBe(operations.toolInputSchema);
  expect(portable).not.toHaveProperty("runSettingsCommand");
  for (const name of ["settingsReadTools", "listSettings", "showSetting", "explainSetting", "previewSetting",
    "invalidSettingsCommand", "refuseSettingsPreview", "settingsMcpTools", "callSettingsTool", "runSettingsMcp", "settingsMcpContext"]) {
    expect(operations).not.toHaveProperty(name);
  }
  for (const name of ["runSettingsCommand", "settingDescriptorSchema", "settingRefusalSchema", "toolInputSchema", "settingsToolOutputSchema"]) {
    expect(operations).toHaveProperty(name);
  }
  const { renewalStockProtectionPreviewResult } = await import("@openlup/platform/inventory");
  const host = {
    bind: async () => { throw new Error("unexpected store connection"); },
    previewResultSchema: renewalStockProtectionPreviewResult,
  };
  const output: string[] = [];
  const io = {
    write: (line: string) => output.push(line),
    readStdin: async () => { throw new Error("unexpected proposal input"); },
  };
  expect(await operations.runSettingsCommand(["mcp", "--json"], io, host)).toBe(64);
  const invalidUsage = output.join("");
  expect(JSON.parse(invalidUsage)).toMatchObject({ refusal: { code: "commerce_setting_read_input_invalid" } });
  output.length = 0;
  const input = (async function* () {
    yield Buffer.from('{"jsonrpc":"2.0","id":1,"method":"ping"}\n');
    yield Buffer.from('{"jsonrpc":"2.0","id":2,"method":"tools/list"}\n');
  })();
  expect(await operations.runSettingsCommand(["mcp", "--json"], { ...io, input })).toBe(64);
  expect(output.join("")).toBe(invalidUsage);
  output.length = 0;
  expect(await operations.runSettingsCommand(["mcp", "--json"], { ...io, input }, { bind: host.bind })).toBe(64);
  expect(output.join("")).toBe(invalidUsage);
  output.length = 0;
  expect(await operations.runSettingsCommand(["mcp"], { ...io, input }, host)).toBe(0);
  const schema = { type: "object", $schema: "http://json-schema.org/draft-07/schema#" };
  const tools = ["settings_list", "settings_show", "settings_explain", "settings_check", "settings_preview"];
  expect(output.map(line => JSON.parse(line))).toMatchObject([
    { jsonrpc: "2.0", id: 1, result: {} },
    { jsonrpc: "2.0", id: 2, result: { tools: tools.map(name => ({ name, inputSchema: schema, outputSchema: schema })) } },
  ]);
});
