import js from "@eslint/js";
import globals from "globals";
import reactHooks from "eslint-plugin-react-hooks";
import reactRefresh from "eslint-plugin-react-refresh";
import tseslint from "typescript-eslint";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { builtinModules } from "node:module";
import { env as processEnvironment } from "node:process";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { forbiddenManagedPlatformEntry, ownedClientExcludedDirectories, ownedClientImportViolations } from "./examples/neutral-store/test/owned-client-imports.ts";

const tsconfigRootDir = path.dirname(fileURLToPath(import.meta.url));

// Import boundaries. Outside `packages/` (4 small config blocks), ESLint core
// rules enforce static (`no-restricted-imports`) and literal dynamic loads
// (`no-restricted-syntax`). Inside `packages/`, the `openlup/import-boundaries`
// plugin rule below computes depth and platform module per file in O(1).
// Each file set below gets one complete boundary definition:
//   1. outside packages/: a package is reached only through its declared exports;
//   2. domain code: additionally no provider SDK and no adapter, infra, runtime
//      or route-composition code (tests may compose a domain with an adapter);
//   3. packages/<name>/: package-local; outbox and platform may import exact public core exports;
//   4. portable package production source: additionally no provider SDK;
//   5. packages/platform/src/<module>/ production source: additionally the
//      module graph below;
//   6. the starter's client and shared source: additionally browser-safe platform entries;
//   7. packages/platform/src/storefront/ production source, its testing/ support included:
//      additionally no Node built-in (and, through `no-restricted-globals`, none of
//      STOREFRONT_RESTRICTED_GLOBALS).
const SOURCE_EXTENSIONS = "{ts,tsx,js,mjs,cjs}";
const MAX_PACKAGE_DEPTH = 12;
const PORTABLE_PACKAGE_DIRECTORIES = ["core", "ui", "outbox"];
// Packages that may import exact public `@openlup/core` exports.
const CORE_CONSUMING_PACKAGES = new Set(["@openlup/outbox", "@openlup/platform"]);
const DOMAIN_ROOTS = ["src/domains", "server/domains"];
const testFiles = (prefix) => [
  `${prefix}**/*.test.${SOURCE_EXTENSIONS}`,
  `${prefix}**/*.testFixtures.ts`,
];
const DOMAIN_TEST_FILES = DOMAIN_ROOTS.flatMap((root) => testFiles(`${root}/`));
// Directories that hold adapter, infra, composition-root or route code.
const INFRA_DIRECTORIES = ["api", "server/adapters", "server/bff", "server/infra", "server/runtime", "src/checkout/adapters", "src/integrations"];

const escapeRegex = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const rootPath = (file) => path.join(tsconfigRootDir, file);
const readJson = (file) => JSON.parse(readFileSync(rootPath(file), "utf8"));
// An `exports` key such as "./*" matches any subpath in its place.
const subpathRegex = (key) => escapeRegex(key.replace(/^\./, "")).replaceAll("\\*", ".+");

const workspacePackages = readdirSync(rootPath("packages"), { withFileTypes: true })
  .filter((entry) => entry.isDirectory() && existsSync(rootPath(`packages/${entry.name}/package.json`)))
  .map(({ name: directory }) => {
    const manifest = readJson(`packages/${directory}/package.json`);
    if (typeof manifest.name !== "string") throw new Error(`packages/${directory}/package.json has no name`);
    const exports = manifest.exports && typeof manifest.exports === "object" ? Object.keys(manifest.exports) : ["."];
    return { directory, name: manifest.name, subpaths: exports.map(subpathRegex) };
  });

// A package.json `imports` target is a path string, a condition object or a
// fallback array, whose values are targets again, so they can nest. Every string
// leaf is a file the alias may resolve to, and an alias is infra when any one is.
const importTargetPaths = (target) => typeof target === "string" ? [target]
  : target !== null && typeof target === "object" ? Object.values(target).flatMap(importTargetPaths)
  : [];

const rootImportMap = readJson("package.json").imports ?? {};
const infraImportAliases = Object.entries(rootImportMap)
  .filter(([, target]) => importTargetPaths(target).some((leaf) =>
    INFRA_DIRECTORIES.some((directory) => path.posix.normalize(leaf).startsWith(`${directory}/`))))
  .map(([alias]) => alias);

const packageExports = {
  message: "Import a workspace package only through a subpath its package.json `exports` declares.",
  regexes: [
    `^\\.{1,2}/(?:.*/)?packages/(?:${workspacePackages.map(({ directory }) => escapeRegex(directory)).join("|")})(?:/|$)`,
    ...workspacePackages.map(({ name, subpaths }) =>
      `^${escapeRegex(name)}(?!(?:${subpaths.join("|")})$)(?:/.*)?$`),
  ],
};

const providerIsolation = {
  message: "Portable package source must not import provider SDKs; inject a port instead.",
  regexes: [
    "^(?:stripe|pg|openai)(?:/|$)",
    "^@(?:stripe|supabase|vercel|modelcontextprotocol)/",
  ],
};

const domainIsolation = {
  message: "Domain code must not import provider SDKs or adapter, infra, runtime or route code; inject a port instead.",
  regexes: [
    ...providerIsolation.regexes,
    // Reached only by climbing out of the domain tree, so shared helpers such as
    // server/_lib/bff or src/lib/bff stay importable.
    `^(?:\\./)?(?:\\.\\./)+(?:server/)?(?:adapters|infra|runtime|bff|api)(?:/|$)`,
    `^(?:\\./)?(?:\\.\\./)+(?:src/)?(?:integrations|checkout/adapters)(?:/|$)`,
    "^@/(?:integrations|checkout/adapters)(?:/|$)",
    ...(infraImportAliases.length > 0 ? [`^(?:${infraImportAliases.map(escapeRegex).join("|")})$`] : []),
  ],
};

// `depth` is the number of directories between the package root and the file;
// a file deeper than MAX_PACKAGE_DEPTH may not climb out of its directory at all.
const packageIsolation = (pkg, depth) => ({
  message: CORE_CONSUMING_PACKAGES.has(pkg.name)
    ? `A file under packages/${pkg.directory} stays package-local, except exact public core exports.`
    : `A file under packages/${pkg.directory} imports nothing outside that directory.`,
  regexes: [
    depth === null ? "^(?:\\./)?\\.\\.(?:/|$)" : `^(?:\\./)?(?:\\.\\./){${depth}}\\.\\.(?:/|$)`,
    "^/",
    "^@/",
    "^#",
    `^@openlup/(?!(?:${escapeRegex(pkg.name.replace(/^@openlup\//, ""))}${CORE_CONSUMING_PACKAGES.has(pkg.name) ? "|core" : ""})(?:/|$))`,
  ],
});

// `valueOnly` boundaries refuse only loads that bring in a value: their static
// imports go to the type-aware rule, and `import("…")` in a type position stays
// allowed. Outside `packages/` (only 4 small config blocks), core ESLint rules
// remain so existing `no-restricted-imports` / `no-restricted-syntax` disables
// keep working unchanged. Inside `packages/`, the single `openlup/import-boundaries`
// plugin rule below computes depth and platform module per file in O(1), avoiding
// thousands of generated flat-config objects and esquery selectors.
function boundaryRules(boundaries, valueOnly = []) {
  const toEntries = (list, typePosition) => list.flatMap(({ message, regexes }) =>
    regexes.map((regex) => ({ regex, message, typePosition })));
  const entries = toEntries(boundaries, true);
  return {
    "no-restricted-imports": ["error", {
      patterns: entries.map(({ regex, message }) => ({ regex, message, caseSensitive: true })),
    }],
    // Literal `import()`, `require()` and `module.require()` loads, plain
    // templates, and `import("…")` in a type position. No alias/dataflow analysis.
    // esquery's regex literal cannot contain "/", so it is \x2F.
    "no-restricted-syntax": ["error", ...[...entries, ...toEntries(valueOnly, false)].flatMap(({ regex, message, typePosition }) => {
      const value = `/${regex.replaceAll("/", "\\x2F")}/`;
      return [
        `ImportExpression > Literal.source[value=${value}]`,
        `ImportExpression > TemplateLiteral.source[expressions.length=0] > TemplateElement[value.cooked=${value}]`,
        ...(typePosition ? [`TSImportType Literal[value=${value}]`] : []),
        `CallExpression[callee.type='Identifier'][callee.name='require'] > Literal.arguments[value=${value}]`,
        `CallExpression[callee.type='Identifier'][callee.name='require'] > TemplateLiteral.arguments[expressions.length=0] > TemplateElement[value.cooked=${value}]`,
        `CallExpression[callee.type='MemberExpression'][callee.object.name='module'][callee.property.name='require'][callee.computed=false] > Literal.arguments[value=${value}]`,
        `CallExpression[callee.type='MemberExpression'][callee.object.name='module'][callee.property.name='require'][callee.computed=false] > TemplateLiteral.arguments[expressions.length=0] > TemplateElement[value.cooked=${value}]`,
      ].map((selector) => ({ selector, message }));
    })],
  };
}

const staticImportOnlyRules = (boundaries) => ({
  "no-restricted-imports": ["error", {
    patterns: boundaries.flatMap(({ message, regexes }) =>
      regexes.map((regex) => ({ regex, message, caseSensitive: true }))),
  }],
});

const sourceFiles = (prefix = "") => [`${prefix}**/*.${SOURCE_EXTENSIONS}`];

// The logical module graph of packages/platform/src, inventoried from the
// characterized source (docs/platform/ARCHITECTURE_AND_EXTENSIONS.md, "Internal
// boundaries and adapter isolation"). A module's production files import its own
// files freely, and another module only through that module's entry
// `<module>/index.js` along a declared edge: `values` admits any import, `types`
// type-only imports. Every directory of packages/platform/src is a module here.
// Optional `contracts: true` declares exactly one browser-safe sub-entry at
// <module>/contracts/index.ts; it has no module edges, including to its server entry.
export const PLATFORM_MODULE_GRAPH = {
  accounting: { contracts: true, values: [], types: [] },
  "adapter-kit": { values: ["http"], types: [] },
  "recipe-guardrails": { values: [], types: [] },
  channels: { contracts: true, values: [], types: [] },
  observability: { contracts: true, values: [], types: [] },
  "channels/server": { values: ["channels", "bff", "inventory", "http"], types: [] },
  "company-identity": { contracts: true, values: [], types: [] },
  "company-identity/server": { values: ["company-identity"], types: ["company-identity/contracts", "http", "bff"] },
  tax: { contracts: true, values: ["catalog/contracts"], types: [] },
  "market-packs": { values: [], types: [] },
  lifecycle: { contracts: true, values: ["storefront/registry", "catalog/contracts"], types: [] },
  portability: { values: [], types: [] },
  operations: { contracts: true, values: [], types: [] },
  "operations/server": { values: ["operations", "bff", "tax/contracts"], types: ["http", "data", "operations/contracts"] },
  risk: { contracts: true, values: [], types: [] },
  "risk/server": { values: ["commerce", "risk", "identity/contracts"], types: ["risk/contracts", "data", "http", "bff"] },
  marketing: { contracts: true, values: [], types: [] },
  "marketing/server": { values: ["marketing", "identity/contracts"], types: ["http", "bff", "marketing/contracts", "communications/contracts"] },
  commerce: { contracts: true, values: ["pricing/contracts", "shipping"], types: [] },
  "commerce/server": { values: ["commerce", "fulfillment", "pricing", "shipping", "promotions", "pricing/contracts", "tax"], types: ["http", "bff", "commerce/contracts", "data"] },
  invoicing: { contracts: true, values: [], types: [] },
  fulfillment: { contracts: true, values: [], types: [] },
  subscriptions: { contracts: true, values: [], types: [] },
  payments: { contracts: true, values: [], types: ["http", "bff"] },
  shipping: { contracts: true, values: [], types: ["bff", "http", "commerce/contracts"] },
  promotions: { contracts: true, values: ["pricing", "shipping"], types: ["data", "http", "bff"] },
  pricing: { contracts: true, values: ["catalog/contracts"], types: ["bff", "http", "shipping"] },
  // Bundle factories bind host schemas/admin kit; native reads use the data executor type, writes its transaction lane.
  // The catalog-to-pricing value edge lets the effective bundle store reuse pricing's
  // effective-window authority via selectEffectiveBundleTargetPrice.
  "catalog/testing": { values: ["catalog"], types: ["catalog/contracts"] },
  catalog: { contracts: true, values: ["pricing", "data", "migrations"], types: ["bff", "http"] },
  communications: { contracts: true, values: ["data", "identity"], types: ["http"] },
  identity: { contracts: true, values: ["bff", "data", "kernel"], types: ["http"] },
  kernel: { values: [], types: [] },
  http: { values: [], types: ["bff"] },
  bff: { values: ["kernel"], types: ["http"] },
  scheduler: { values: [], types: ["http"] },
  data: { values: ["kernel"], types: [] },
  blob: { values: [], types: [] },
  "job-ledger": { values: [], types: ["data"] },
  migrations: { values: [], types: [] },
  // The generic composer over the other modules' public ports and factories.
  composition: { values: ["blob", "bff", "data", "http", "job-ledger", "kernel", "migrations", "scheduler"], types: [] },
  inventory: { contracts: true, values: [], types: [] },
  "account-support": { contracts: true, values: ["commerce", "invoicing", "shipping", "data"], types: ["commerce/contracts", "invoicing/contracts"] },
  storefront: { values: [], types: [] },
  "storefront/registry": { internal: true, values: [], types: ["storefront"] },
  // Node-only test support for storefront proofs; after `storefront`, because later rules override.
  "storefront/testing": { values: ["storefront", "lifecycle", "storefront/registry"], types: [] },
};
const PLATFORM_SOURCE = "packages/platform/src";

// The storefront module is bundled into a store's browser code and receives
// storage, time, identifiers and transport only through host bindings
// (packages/platform/test/storefront/browserBoundary.test.ts proves the bundle).
// Its production files therefore import no Node built-in and read none of the
// browser or Node globals below; `globalThis`, `global` and `self` are listed
// because they reach every other one, and `require` because it loads a module.
const STOREFRONT_MESSAGE = "packages/platform storefront source runs in a store's browser and receives storage, "
  + "time, identifiers and transport through host bindings: pass the value in through a binding instead.";
const storefrontNodeBuiltins = {
  message: STOREFRONT_MESSAGE,
  regexes: [`^(?:node:|(?:${builtinModules.filter((name) => !name.startsWith("node:")).map(escapeRegex).join("|")})(?:/|$))`],
};
const STOREFRONT_RESTRICTED_GLOBALS = ["window", "document", "sessionStorage", "localStorage", "crypto", "fetch",
  "performance", "Date", "setTimeout", "setInterval", "queueMicrotask", "navigator", "location", "process", "Buffer",
  "require", "globalThis", "global", "self"];

// Specifiers that would reach a module around its entry, at any depth: a relative path not in
// canonical form (an optional leading `./`, then `../` climbs, then named segments that are not
// empty, do not start with a dot and hold no backslash or percent sign); a package specifier with
// a `.`, `..` or empty segment (a dependency without an exports map resolves such a climb back
// into this tree); a backslash or percent sign anywhere; any control character or space (URL
// parsing strips them, so they can hide a climb or a URL); the package's own name; any other
// spelling of the `@openlup` scope (a case-insensitive file system resolves it to the workspace
// links); a test or fixture file, which these rules do not cover and so could relay an import; or
// a URL.
const platformModuleEscapes = (message) => ({ message, regexes: [
  "^@(?!openlup/)[Oo][Pp][Ee][Nn][Ll][Uu][Pp](?:/|$)",
  "(?:^|/)[^/]*\\.test(?:Fixtures)?(?:\\.[^/]*)?$",
  "[\\x00-\\x20\\x7f\\\\%]",
  "^(?!\\.)(?:.*/)?\\.{1,2}(?:/|$)",
  "^(?!\\.).*(?://|/$)",
  "^(?=\\.)(?!(?:\\./)?(?:\\.\\./)*(?:[^./\\\\%][^/\\\\%]*/)*[^./\\\\%][^/\\\\%]*$)",
  "^@openlup/platform(?:/|$)",
  "^(?!node:)[A-Za-z][A-Za-z0-9+.-]*:",
] });

// `depth` is the number of directories between the module root and the file.
function platformModuleBoundaries(module, depth, graph) {
  const { values, types } = graph[module];
  const nestedDepth = module.split("/").length - 1;
  const entry = (name) => `${escapeRegex(name)}/index\\.js`;
  const toSource = `^(?:\\./)?(?:\\.\\./){${depth + nestedDepth}}\\.\\./`;
  const parent = module.slice(0, module.lastIndexOf("/"));
  const toParent = `^(?:\\./)?(?:\\.\\./){${depth}}\\.\\./`;
  const toOwn = depth === 0 ? "^\\./" : `^(?:\\./)?(?:\\.\\./){${depth}}`;
  const nestedEntries = Object.keys(graph).flatMap((target) => {
    if (target.startsWith(`${module}/`)) return [{ target, local: `${toOwn}${escapeRegex(target.slice(module.length + 1))}` }];
    // A parent entry edge must not allow deep imports into an internal sibling.
    if (nestedDepth > 0 && target !== module && graph[target].internal === true && target.startsWith(`${parent}/`)) {
      return [{ target, local: `${toParent}${escapeRegex(target.slice(parent.length + 1))}` }];
    }
    return [];
  });
  const message = `packages/platform module "${module}" imports its own files and other modules only through their entry <module>/index.js: `
    + `${values.length > 0 ? values.join(", ") : "none"}${types.length > 0 ? `; types only from ${types.join(", ")}` : ""}.`;
  const internalHelper = module === "storefront" || module === "storefront/testing"
    ? ""
    : "|_internal/[A-Za-z0-9_-]+\\.js";
  return {
    graph: { message, regexes: [
      ...nestedEntries.flatMap(({ target, local }) => {
        const admitted = [...values, ...types].includes(target) ? "(?!index\\.js$)" : "";
        return [`${local}/${admitted}`, `${toSource}${escapeRegex(target)}/${admitted}`];
      }),
      `${toSource}(?!${escapeRegex(module)}/|(?:${[...values, ...types].map(entry).join("|") || "(?!)"}${internalHelper})$)`,
      ...(nestedDepth > 0 && !values.includes(parent) ? [`${toParent}(?!(?:\\.\\./|${[...values, ...types].includes(parent) ? "index\\.js$" : "(?!)"}))`] : []),
      ...platformModuleEscapes(message).regexes,
    ] },
    typeOnly: { message, regexes: types.length > 0 ? [
      `${toSource}(?:${types.map(entry).join("|")})$`,
      ...(nestedDepth > 0 && types.includes(parent) ? [`${toParent}index\\.js$`] : []),
      ...nestedEntries.filter(({ target }) => types.includes(target)).map(({ local }) => `${local}/index\\.js$`),
    ] : [] },
  };
}

const AMBIENT_CONTRACT_IDENTIFIERS = new Set(["require", "module", "exports", "process", "globalThis", "global", "__dirname", "__filename", "Buffer"]);
const SOURCE_FILE_RE = /\.(?:ts|tsx|js|mjs|cjs)$/u;
const TS_FILE_RE = /\.(?:ts|tsx)$/u;
const TEST_FILE_RE = /(?:\.test\.(?:ts|tsx|js|mjs|cjs)|\.testFixtures\.ts)$/u;
const compileBoundary = ({ message, regexes }) => ({ message, regexes: regexes.map((source) => new RegExp(source)) });
const boundaryPlanCache = new WeakMap();
const getGraphCache = (graph) => {
  let cache = boundaryPlanCache.get(graph);
  if (!cache) boundaryPlanCache.set(graph, cache = { modules: Object.keys(graph).sort((a, b) => b.length - a.length), plans: new Map() });
  return cache;
};
const cachedPlan = (plans, key, build) => {
  let plan = plans.get(key);
  if (!plan) plans.set(key, plan = build());
  return plan;
};

function contractsBoundaryPlan(module, depth, graph) {
  const { contracts } = graph[module];
  const segment = "[A-Za-z0-9_-][A-Za-z0-9_.-]*";
  const relative = `(?:\\./(?:\\.\\./){0,${depth}}${depth > 0 ? `|(?:\\.\\./){1,${depth}}` : ""})${segment}(?:/${segment})*\\.js`;
  const core = workspacePackages.find(({ name }) => name === "@openlup/core");
  const allowed = [relative, ...core.subpaths.map((subpath) => `@openlup/core${subpath}`)];
  const message = contracts === true
    ? `packages/platform module "${module}" contracts import only their own contracts files and exact public core exports.`
    : `packages/platform module "${module}" has no declared contracts entry.`;
  return {
    all: [compileBoundary({ message, regexes: [contracts === true ? `^(?!(?:${allowed.join("|")})$)` : "^"] }), compileBoundary(platformModuleEscapes(message))],
    valueOnly: [],
    contractsMessage: message,
  };
}

function resolvePackageDynamicPlan(rel) {
  const pkg = workspacePackages.find(({ directory }) => rel.startsWith(`packages/${directory}/`));
  if (!pkg) return null;
  const sub = rel.slice(`packages/${pkg.directory}/`.length);
  const rawDepth = sub.split("/").length - 1;
  const depth = rawDepth <= MAX_PACKAGE_DEPTH ? rawDepth : null;
  const portable = PORTABLE_PACKAGE_DIRECTORIES.includes(pkg.directory) && sub.startsWith("src/") && !TEST_FILE_RE.test(rel);
  return cachedPlan(getGraphCache(PLATFORM_MODULE_GRAPH).plans, `pkg:${pkg.directory}:${depth}:${portable ? 1 : 0}`, () => ({
    all: [packageIsolation(pkg, depth), packageExports, ...(portable ? [providerIsolation] : [])].map(compileBoundary),
    valueOnly: [],
    contractsMessage: null,
  }));
}

function resolvePlatformSourcePlan(rel, graph) {
  const pkg = workspacePackages.find(({ name }) => name === "@openlup/platform");
  if (!pkg || !rel.startsWith(`${PLATFORM_SOURCE}/`) || TEST_FILE_RE.test(rel)) return null;
  const srcSub = rel.slice(`${PLATFORM_SOURCE}/`.length);
  const { modules, plans } = getGraphCache(graph);
  if (srcSub.startsWith("_internal/")) {
    return cachedPlan(plans, "platform:_internal", () => ({
      all: [
        packageIsolation(pkg, 2), packageExports,
        platformModuleEscapes("packages/platform _internal helpers may import only sibling _internal files, node built-ins, or optional peer pg."),
        { message: "packages/platform _internal helpers must not import domain modules.", regexes: ["^(?:\\./)?\\.\\./"] },
      ].map(compileBoundary),
      valueOnly: [],
      contractsMessage: null,
    }));
  }
  if (srcSub === "pricing/browser/index.ts") {
    return cachedPlan(plans, "platform:pricing/browser/index.ts", () => ({
      all: [packageIsolation(pkg, 3), packageExports, {
        message: "packages/platform pricing browser entry imports only its existing quote/acquisition definitions, the browser-safe subscription price policy and the pure shipping terms owner.",
        regexes: ["^(?!(?:\\.\\./quotePrimitives\\.js|\\.\\./acquisitionTermsSchemas\\.js|\\.\\./subscriptionPricePolicy\\.js|\\.\\./\\.\\./shipping/thresholdPolicy\\.js)$)"],
      }].map(compileBoundary),
      valueOnly: [],
      contractsMessage: null,
    }));
  }
  const module = modules.find((name) => srcSub.startsWith(`${name}/`));
  if (!module) return resolvePackageDynamicPlan(rel);
  const modSub = srcSub.slice(module.length + 1);
  if (modSub.startsWith("contracts/")) {
    const rawDepth = modSub.slice("contracts/".length).split("/").length - 1;
    const depth = rawDepth <= MAX_PACKAGE_DEPTH - 2 ? rawDepth : 0;
    return cachedPlan(plans, `contracts:${module}:${depth}`, () => contractsBoundaryPlan(module, depth, graph));
  }
  const rawDepth = modSub.split("/").length - 1;
  const isTs = TS_FILE_RE.test(rel);
  return cachedPlan(plans, `mod:${module}:${rawDepth <= MAX_PACKAGE_DEPTH - 2 ? rawDepth : "deep"}:${isTs ? "ts" : "js"}`, () => {
    const browserOnly = module === "storefront" || module === "storefront/testing" ? [storefrontNodeBuiltins] : [];
    if (rawDepth > MAX_PACKAGE_DEPTH - 2) {
      const message = `packages/platform module "${module}" imports other modules only through their entry <module>/index.js.`;
      return { all: [packageIsolation(pkg, null), packageExports, platformModuleEscapes(message), ...browserOnly].map(compileBoundary), valueOnly: [], contractsMessage: null };
    }
    const base = [packageIsolation(pkg, rawDepth + 2 + module.split("/").length - 1), packageExports, ...browserOnly];
    const { graph: boundary, typeOnly } = platformModuleBoundaries(module, rawDepth, graph);
    return isTs
      ? { all: [...base, boundary].map(compileBoundary), valueOnly: [compileBoundary(typeOnly)], contractsMessage: null }
      : { all: [...base, boundary, typeOnly].map(compileBoundary), valueOnly: [], contractsMessage: null };
  });
}

const extractStaticString = (node) => (node?.type === "Literal" && typeof node.value === "string") ? node.value
  : (node?.type === "TemplateLiteral" && node.expressions.length === 0 && node.quasis.length === 1) ? (node.quasis[0].value.cooked ?? null) : null;

const digestFiles = (files) => files
  .reduce((hash, file) => hash.update(file).update("\0").update(readFileSync(rootPath(file))).update("\0"), createHash("sha256"))
  .digest("hex").slice(0, 16);
const boundariesConfigDigest = digestFiles(["eslint.config.js", "package.json", ...workspacePackages.map(({ directory }) => `packages/${directory}/package.json`)]);
const starterOwnershipDigest = digestFiles(["eslint.config.js", "examples/neutral-store/test/owned-client-imports.ts", "examples/neutral-store/shared/refusals.ts"]);
for (const [module, { contracts }] of Object.entries(PLATFORM_MODULE_GRAPH)) {
  if (contracts !== undefined && contracts !== true) throw new Error(`${module}: contracts must be true or omitted`);
}

const importBoundariesRule = {
  meta: {
    type: "problem",
    schema: [{ type: "object", properties: { mode: { enum: ["platform-source", "package-dynamic"] }, graph: { type: "object" }, digest: { type: "string" } }, additionalProperties: false }],
  },
  create(context) {
    const rel = path.relative(tsconfigRootDir, context.physicalFilename).split(path.sep).join("/");
    if (!SOURCE_FILE_RE.test(rel)) return {};
    const { mode = "platform-source", graph = PLATFORM_MODULE_GRAPH } = context.options[0] ?? {};
    const plan = mode === "package-dynamic" ? resolvePackageDynamicPlan(rel) : resolvePlatformSourcePlan(rel, graph);
    if (!plan) return {};
    const checkSpecifier = (node, specifier, isTypeOnly) => {
      for (const boundary of plan.all) if (boundary.regexes.some((re) => re.test(specifier))) context.report({ node, message: boundary.message });
      if (!isTypeOnly) for (const boundary of plan.valueOnly) if (boundary.regexes.some((re) => re.test(specifier))) context.report({ node, message: boundary.message });
    };
    const nonLiteralMessage = plan.contractsMessage ? `${plan.contractsMessage} Load targets must be string literals or templates without substitutions.` : null;
    const listeners = {
      ImportExpression(node) {
        const spec = extractStaticString(node.source);
        if (spec !== null) checkSpecifier(node.source, spec, false);
        else if (nonLiteralMessage) context.report({ node, message: nonLiteralMessage });
      },
      TSImportType(node) {
        const arg = node.source ?? node.argument ?? node.parameter;
        const lit = arg?.type === "TSLiteralType" ? arg.literal : arg;
        if (lit?.type === "Literal" && typeof lit.value === "string") checkSpecifier(lit, lit.value, true);
      },
      CallExpression(node) {
        const { callee } = node;
        const isDirect = (callee.type === "Identifier" && callee.name === "require")
          || (callee.type === "MemberExpression" && !callee.computed && callee.object.type === "Identifier" && callee.object.name === "module" && callee.property.type === "Identifier" && callee.property.name === "require");
        const isMemberRequire = !isDirect && nonLiteralMessage && callee.type === "MemberExpression"
          && ((!callee.computed && callee.property.type === "Identifier" && callee.property.name === "require")
            || (callee.computed && callee.property.type === "Literal" && callee.property.value === "require"));
        if (!isDirect && !isMemberRequire) return;
        const spec = extractStaticString(node.arguments[0]);
        if (isDirect && spec !== null) checkSpecifier(node.arguments[0], spec, false);
        else if (nonLiteralMessage && spec === null) context.report({ node, message: nonLiteralMessage });
      },
    };
    if (mode === "platform-source") {
      listeners.ImportDeclaration = (node) => {
        if (typeof node.source?.value === "string") checkSpecifier(node, node.source.value, node.importKind === "type" || (node.specifiers.length > 0 && node.specifiers.every((s) => s.type === "ImportSpecifier" && s.importKind === "type")));
      };
      listeners.ExportNamedDeclaration = (node) => {
        if (typeof node.source?.value === "string") checkSpecifier(node, node.source.value, node.exportKind === "type" || (node.specifiers.length > 0 && node.specifiers.every((s) => s.exportKind === "type")));
      };
      listeners.ExportAllDeclaration = (node) => {
        if (typeof node.source?.value === "string") checkSpecifier(node, node.source.value, node.exportKind === "type");
      };
      listeners.TSImportEqualsDeclaration = (node) => {
        const expr = node.moduleReference?.type === "TSExternalModuleReference" ? node.moduleReference.expression : null;
        if (expr?.type === "Literal" && typeof expr.value === "string") checkSpecifier(node, expr.value, node.importKind === "type");
      };
    }
    if (plan.contractsMessage) {
      const ambientMessage = `${plan.contractsMessage} Contracts must not reference ambient loader identifiers or import.meta.`;
      listeners.Identifier = (node) => { if (AMBIENT_CONTRACT_IDENTIFIERS.has(node.name)) context.report({ node, message: ambientMessage }); };
      listeners.MetaProperty = (node) => { if (node.meta.name === "import" && node.property.name === "meta") context.report({ node, message: ambientMessage }); };
    }
    return listeners;
  },
};

const openlupBoundariesPlugin = { meta: { name: "openlup-boundaries", version: boundariesConfigDigest }, rules: { "import-boundaries": importBoundariesRule } };

// Export the same rule factory used below so synthetic graphs exercise the real wiring.
export function platformModuleRules(_pkg, module, graph = PLATFORM_MODULE_GRAPH) {
  const { contracts } = graph[module];
  if (contracts !== undefined && contracts !== true) throw new Error(`${module}: contracts must be true or omitted`);
  return [{
    files: sourceFiles(`${PLATFORM_SOURCE}/${module}/`),
    ignores: testFiles(`${PLATFORM_SOURCE}/`),
    plugins: { openlup: openlupBoundariesPlugin },
    rules: { "no-restricted-imports": "off", "no-restricted-syntax": "off", "openlup/import-boundaries": ["error", { mode: "platform-source", graph, digest: boundariesConfigDigest }] },
  }];
}

// The starter's client and shared source is bundled for the browser. A runtime
// import from a platform entry is allowed only from an entry that bundles for a
// browser without Node built-ins, each proved by its own test: every `/contracts`
// entry (the contracts boundary rules above), account-support, catalog, commerce, marketing and pricing
// read-contracts (packages/platform/test/packageBoundary.test.ts),
// pricing/browser, commerce and commerce/checkout-contracts (packages/platform/test/commerce/browserBoundary.test.ts),
// marketing (packages/platform/test/marketing/browserBoundary.test.ts), operations
// (packages/platform/test/operations/browserSafety.test.ts) and storefront
// (packages/platform/test/storefront/browserBoundary.test.ts). An entry without such a
// test is not listed; storefront/testing and every other nested path stay refused.
// Type-only imports are erased and stay allowed.
const starterBrowserEntries = {
  message: "Starter client and shared code must import @openlup/platform values only from a browser-safe entry "
    + "(…/contracts, account-support/read-contracts, catalog/read-contracts, commerce/read-contracts, marketing/read-contracts, pricing/read-contracts, pricing/browser, commerce, commerce/checkout-contracts, marketing, operations, storefront).\n"
    + "Observed: A runtime Platform import is outside those entries.\n"
    + "Cause: The managed browser bundle can use only admitted browser entries.\n"
    + "Fix: Use a browser-safe entry, use `import type` for erased types, or move the value into host/.\n"
    + "Recheck: Run `npm run lint` from the repository root.",
  regexes: [forbiddenManagedPlatformEntry.source.replaceAll("\\/", "/")],
};

const ownedClientImportRule = {
  meta: { type: "problem", schema: [{ type: "object", properties: { digest: { type: "string" } }, additionalProperties: false }] },
  create(context) {
    const starterRoot = rootPath("examples/neutral-store");
    const file = path.relative(starterRoot, context.physicalFilename).split(path.sep).join("/");
    const hasFile = target => statSync(path.resolve(starterRoot, target), { throwIfNoEntry: false })?.isFile() ?? false;
    return {
      Program() {
        const source = context.sourceCode;
        for (const { start, end, message } of ownedClientImportViolations(file, source.text, hasFile)) {
          context.report({ message, loc: { start: source.getLocFromIndex(start), end: source.getLocFromIndex(end) } });
        }
      },
    };
  },
};

// Playwright specs under these directories stub "the first matching request" through a route that stays installed.
// An expiring `{ times }` route turns request interception off without waiting, and Playwright can then lose the
// events of a request the page starts in that moment. The selector covers `times: n`, shorthand `{ times }` and a
// quoted key on any receiver's `.route(...)`; it does not follow options built elsewhere or spread in.
const ROUTE_STUB_FILES = ["examples/neutral-store/browser/**/*.ts", "tests/preview/**/*.ts"];
const ROUTE_STUB_MESSAGE = "Do not pass `times` to a Playwright route here: when it expires, the route turns request "
  + "interception off without waiting, and Playwright can lose the events of a request the page sends in that moment. "
  + "Use `stubFirst` (examples/neutral-store/browser/route-stub.ts) or a route that stays installed and calls route.fallback().";
const routeStubRules = () => {
  const rules = boundaryRules([packageExports]);
  rules["no-restricted-syntax"].push({
    selector: "CallExpression[callee.type='MemberExpression'][callee.property.name='route'] > ObjectExpression.arguments > "
      + "Property:matches([key.name='times'], [key.value='times'])",
    message: ROUTE_STUB_MESSAGE,
  });
  return rules;
};

export const TYPE_AWARE_RULES = {
  "@typescript-eslint/no-floating-promises": "error",
  "@typescript-eslint/no-misused-promises": ["error", { checksVoidReturn: { attributes: false } }],
};

const ESLINT_MODE = processEnvironment.OPENLUP_ESLINT_MODE?.trim() || "all";
if (!["all", "syntax", "type-aware"].includes(ESLINT_MODE)) {
  throw new Error(`Unsupported OPENLUP_ESLINT_MODE=${JSON.stringify(ESLINT_MODE)} (expected all, syntax, or type-aware)`);
}

export default tseslint.config(
  {
    ignores: [
      "**/dist",
      "coverage",
      ".worktrees",
      ".claude/worktrees",
      "test-results",
      "playwright-report",
      // Generated from the database schema.
      "src/integrations/supabase/types.ts",
      ...(ESLINT_MODE === "type-aware" ? ["**/*.{js,mjs,cjs,jsx,tsx}", "**/*.test.ts", "**/*.testFixtures.ts"] : []),
    ],
  },
  ...(ESLINT_MODE === "type-aware" ? [] : [
  {
    extends: [js.configs.recommended, ...tseslint.configs.recommended],
    files: ["**/*.{ts,tsx}"],
    languageOptions: {
      ecmaVersion: 2020,
      globals: globals.browser,
      parserOptions: {
        tsconfigRootDir,
      },
    },
    plugins: {
      "react-hooks": reactHooks,
      "react-refresh": reactRefresh,
    },
    rules: {
      ...reactHooks.configs.recommended.rules,
      "react-refresh/only-export-components": ["warn", { allowConstantExport: true }],
      "@typescript-eslint/no-unused-vars": "off",
    },
  },
  {
    files: sourceFiles(),
    ignores: ["packages/**"],
    rules: boundaryRules([packageExports]),
  },
  {
    // Core rule options replace earlier ones, so this block repeats packageExports.
    files: ROUTE_STUB_FILES,
    rules: routeStubRules(),
  },
  {
    // Core rule options replace earlier ones, so this block repeats packageExports.
    // Under verbatimModuleSyntax `import { type A } from` keeps a runtime import, and
    // no-import-type-side-effects refuses it. Known gap: `export { type A } from '…'` also keeps
    // a runtime re-export, and no rule without type information catches it.
    files: ["examples/neutral-store/{client,shared}/**/*.{js,mjs,cjs,jsx,ts,mts,cts,tsx}"],
    languageOptions: { parser: tseslint.parser },
    plugins: { "@typescript-eslint": tseslint.plugin },
    rules: {
      ...boundaryRules([packageExports], [starterBrowserEntries]),
      "@typescript-eslint/no-restricted-imports": ["error", {
        patterns: starterBrowserEntries.regexes.map((regex) => ({ regex, message: starterBrowserEntries.message, caseSensitive: true, allowTypeImports: true })),
      }],
      "@typescript-eslint/no-import-type-side-effects": "error",
    },
  },
  {
    files: ["examples/neutral-store/owned/client/**/*.{js,mjs,cjs,jsx,ts,mts,cts,tsx}"],
    ignores: [...ownedClientExcludedDirectories, ".*"].map(directory => `examples/neutral-store/owned/client/**/${directory}/**`),
    languageOptions: { parser: tseslint.parser },
    plugins: { "starter-ownership": { meta: { name: "starter-ownership", version: starterOwnershipDigest }, rules: { "client-imports": ownedClientImportRule } } },
    rules: { "starter-ownership/client-imports": ["error", { digest: starterOwnershipDigest }] },
  },
  {
    files: DOMAIN_ROOTS.flatMap((root) => sourceFiles(`${root}/`)),
    ignores: DOMAIN_TEST_FILES,
    rules: boundaryRules([packageExports, domainIsolation]),
  },
  ...workspacePackages.flatMap((pkg) => [null, ...Array.from({ length: MAX_PACKAGE_DEPTH + 1 }, (_, depth) => depth)]
    .flatMap((depth) => {
      const files = depth === null
        ? sourceFiles(`packages/${pkg.directory}/`)
        : [`packages/${pkg.directory}/${"*/".repeat(depth)}*.${SOURCE_EXTENSIONS}`];
      const isolation = packageIsolation(pkg, depth);
      const sourcePrefix = `packages/${pkg.directory}/src/`;
      return [
        { files, rules: staticImportOnlyRules([isolation, packageExports]) },
        ...(PORTABLE_PACKAGE_DIRECTORIES.includes(pkg.directory) ? [{
          // AND selectors preserve the same depth-specific package boundary.
          files: files.map((file) => [file, ...sourceFiles(sourcePrefix)]),
          ignores: testFiles(sourcePrefix),
          rules: staticImportOnlyRules([isolation, packageExports, providerIsolation]),
        }] : []),
      ];
    })),
  {
    files: sourceFiles("packages/"),
    plugins: { openlup: openlupBoundariesPlugin },
    rules: { "openlup/import-boundaries": ["error", { mode: "package-dynamic", digest: boundariesConfigDigest }] },
  },
  {
    files: sourceFiles(`${PLATFORM_SOURCE}/`),
    ignores: testFiles(`${PLATFORM_SOURCE}/`),
    plugins: { openlup: openlupBoundariesPlugin },
    rules: { "no-restricted-imports": "off", "no-restricted-syntax": "off", "openlup/import-boundaries": ["error", { mode: "platform-source", graph: PLATFORM_MODULE_GRAPH, digest: boundariesConfigDigest }] },
  },
  {
    files: sourceFiles(`${PLATFORM_SOURCE}/storefront/`),
    ignores: testFiles(`${PLATFORM_SOURCE}/`),
    rules: {
      "no-restricted-globals": ["error", ...STOREFRONT_RESTRICTED_GLOBALS.map((name) => ({ name, message: STOREFRONT_MESSAGE }))],
    },
  },
  ]),
  ...(ESLINT_MODE === "syntax" ? [] : [
    { files: ["packages/outbox/src/**/*.ts"], project: "./packages/outbox/tsconfig.build.json" },
    { files: ["packages/platform/src/**/*.ts"], project: "./packages/platform/tsconfig.build.json" },
    { files: ["api/**/*.ts", "server/**/*.ts"], project: "./tsconfig.api.json" },
  ].map(({ files, project }) => ({
    files,
    ignores: [
      "**/*.test.ts",
      "**/*.test.tsx",
      "**/*.testFixtures.ts",
    ],
    ...(ESLINT_MODE === "type-aware" ? {
      linterOptions: { reportUnusedDisableDirectives: "off" },
      plugins: { "@typescript-eslint": tseslint.plugin, openlup: openlupBoundariesPlugin, "react-hooks": reactHooks, "react-refresh": reactRefresh },
    } : {}),
    languageOptions: {
      ...(ESLINT_MODE === "type-aware" ? { parser: tseslint.parser } : {}),
      parserOptions: {
        project,
        tsconfigRootDir,
      },
    },
    rules: TYPE_AWARE_RULES,
  }))),
);
