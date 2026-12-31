#!/usr/bin/env node
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { createRequire, isBuiltin } from "node:module";
import { join, posix, relative, sep } from "node:path";
import { pathToFileURL } from "node:url";
import ts from "typescript";
import { z } from "zod";
import { projectToSkeletonSnapshot } from "../examples/neutral-store/skeleton-extract.mjs";
import { CLIENT_HTML_ENTRIES, DECLARATION_INPUTS, EXAMPLE_SERVER_FILES, OWNED_FILES } from "./ci-test-scope.mjs";

const SOURCE_EXTENSIONS = new Set([".ts", ".tsx", ".js", ".jsx", ".mts", ".cts", ".mjs", ".cjs"]);
const SERVER_SECRET_IDENTIFIER = /\b(?!VITE_SUPABASE_ANON_KEY\b)(?!VITE_SUPABASE_PUBLISHABLE_KEY\b)(?!VITE_STRIPE_PUBLISHABLE_KEY\b)[A-Z][A-Z0-9_]*(?:SECRET|TOKEN|PASSWORD|SERVICE_ROLE|API_KEY)[A-Z0-9_]*\b/;
const PUBLIC_SECRET_IDENTIFIER = /\bVITE_[A-Z0-9_]*(?:SECRET|TOKEN|PASSWORD|SERVICE_ROLE|API_KEY)[A-Z0-9_]*\b/;
const ALLOWED_CLIENT_IDENTIFIERS = new Set([
  "PAYMENT_RECOVERY_TOKEN_STORAGE_KEY",
]);

export const CLIENT_BOUNDARY_DIRS = [
  "src",
  "packages/ui/src",
  "packages/platform/src/storefront",
  "examples/neutral-store/client",
  "examples/storefront-fixture-ui",
] as const;

const CLIENT_EXCLUDED_PREFIXES = [
  `src${sep}lib${sep}testSupport${sep}`,
  `packages${sep}platform${sep}src${sep}storefront${sep}testing${sep}`,
  `examples${sep}storefront-fixture-ui${sep}exclusive-fixture-host.js`,
  `examples${sep}storefront-fixture-ui${sep}playwright.config.js`,
  `examples${sep}storefront-fixture-ui${sep}blocks${sep}vite.config.mjs`,
];

/**
 * The environment-variable name prefixes Vite is allowed to put in the browser
 * bundle - `vite.config.ts` reads this array as its `envPrefix`.
 *
 * It lives in the guard rather than in the build config because the list *is* a
 * security boundary, and a boundary whose definition sits in the file it governs
 * cannot be checked against anything. Whatever is named here is readable by
 * anyone who opens the shipped JavaScript, so the rule below makes every
 * registered variable under one of these prefixes declare that publicly.
 *
 * `COMMERCE_` as a whole is deliberately absent and must stay absent: the
 * registry carries five signing keys under it. The three `COMMERCE_` entries
 * here are the namespaces the settlement profile reads - the currency and region
 * a deployment settles in, its fiscal facts, and its payable floor - which the
 * presentation layer needs in order to price and format anything at all.
 */
export const PUBLIC_BUNDLE_ENV_PREFIXES = [
  "VITE_",
  "COMMERCE_SETTLEMENT_",
  "COMMERCE_FISCAL_",
  "COMMERCE_MIN_PRODUCT_PAYABLE_",
] as const;

const ENV_REGISTRY_RELATIVE_PATH = "config/environment-variables.json";

type RegisteredVariable = {
  name?: unknown;
  category?: unknown;
  secret?: unknown;
};

function matchesPublicBundlePrefix(name: string): boolean {
  return PUBLIC_BUNDLE_ENV_PREFIXES.some((prefix) => name.startsWith(prefix));
}

/**
 * The registry half of the boundary: what the bundle may carry, checked against
 * what the registry says each variable is.
 *
 * Widening `envPrefix` exposes a *class*, not a key, so the hazard is not the
 * variable anyone is thinking about today - it is the next one somebody adds
 * under the same prefix without noticing the prefix now means "public". Three
 * rules, all fail-closed:
 *
 *   1. a registered variable under a public prefix must be declared
 *      `public-build` and `secret: false`, so the exposure is stated where an
 *      operator reads about the key rather than only in the build config;
 *   2. a `public-build` variable must sit under a public prefix, so the category
 *      cannot drift into meaning "public-ish";
 *   3. a variable under a public prefix must not be *named* like a credential,
 *      whatever it was declared as. This is the rule that catches a wrong
 *      declaration, because the first two only catch a missing one.
 *
 * Only the environment registry is in scope. `VITE_`-prefixed feature flags live
 * in the flag registry and are booleans by construction; they carry no value to
 * leak.
 */
function checkPublicBundleEnvRegistry(root: string): BoundaryFinding[] {
  let variables: RegisteredVariable[];
  try {
    const parsed = JSON.parse(readFileSync(join(root, ENV_REGISTRY_RELATIVE_PATH), "utf8"));
    variables = Array.isArray(parsed?.variables) ? parsed.variables : [];
  } catch {
    // Absent in the synthetic roots the guard's own tests build. The real
    // checkout cannot lose this file without failing the registry guards that
    // own it, so a soft skip here does not create a way around the rule.
    return [];
  }

  const findings: BoundaryFinding[] = [];
  for (const variable of variables) {
    const name = typeof variable.name === "string" ? variable.name : "";
    if (name === "") continue;
    const isPublicPrefixed = matchesPublicBundlePrefix(name);
    const declaredPublicBuild = variable.category === "public-build";

    if (isPublicPrefixed && !declaredPublicBuild) {
      findings.push({
        file: ENV_REGISTRY_RELATIVE_PATH, line: 1,
        message: `${name} is exposed to the browser bundle by its prefix and must be declared category "public-build"`,
      });
    }
    if (!isPublicPrefixed && declaredPublicBuild) {
      findings.push({
        file: ENV_REGISTRY_RELATIVE_PATH, line: 1,
        message: `${name} is declared "public-build" but no bundle env prefix matches it`,
      });
    }
    if (!isPublicPrefixed) continue;
    if (variable.secret === true) {
      findings.push({
        file: ENV_REGISTRY_RELATIVE_PATH, line: 1,
        message: `${name} is marked secret and cannot sit under a browser bundle env prefix`,
      });
    }
    const secretShaped = name.match(SERVER_SECRET_IDENTIFIER)?.[0]
      ?? name.match(PUBLIC_SECRET_IDENTIFIER)?.[0];
    if (secretShaped) {
      findings.push({
        file: ENV_REGISTRY_RELATIVE_PATH, line: 1,
        message: `${name} is named like a credential and cannot sit under a browser bundle env prefix`,
      });
    }
  }
  return findings;
}

export type BoundaryFinding = {
  file: string;
  line: number;
  message: string;
};

function isSourceFile(path: string): boolean {
  return [...SOURCE_EXTENSIONS].some((ext) => path.endsWith(ext));
}

const testStem = /(?:^|[./])(?:test|spec)$/u;
function isTestPath(path: string): boolean {
  return testStem.test(path.replace(/\.[cm]?[tj]sx?$/u, "")) || path.includes(`${sep}tests${sep}`);
}

function isExcludedClientPath(rel: string): boolean {
  if (isTestPath(rel)) return true;
  return CLIENT_EXCLUDED_PREFIXES.some((prefix) =>
    prefix.endsWith(sep) ? rel.startsWith(prefix) : rel === prefix,
  );
}

function listFiles(root: string): string[] {
  if (!existsSync(root)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(root)) {
    if ([".git", "node_modules", "dist", "coverage", ".vercel"].includes(entry)) continue;
    const path = join(root, entry);
    const stat = statSync(path);
    if (stat.isDirectory()) out.push(...listFiles(path));
    else if (stat.isFile() && isSourceFile(path)) out.push(path);
  }
  return out;
}

function scriptKindForPath(filePath: string): ts.ScriptKind {
  if (filePath.endsWith(".tsx")) return ts.ScriptKind.TSX;
  if (filePath.endsWith(".jsx")) return ts.ScriptKind.JSX;
  if (/\.[cm]?js$/u.test(filePath)) return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

function lineNumberOf(sourceFile: ts.SourceFile, node: ts.Node): number {
  return sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
}

function unwrapParensAndAssertions(expr: ts.Expression): ts.Expression {
  let current = expr;
  while (
    ts.isParenthesizedExpression(current)
    || ts.isAsExpression(current)
    || ts.isSatisfiesExpression(current)
    || ts.isTypeAssertionExpression(current)
    || ts.isNonNullExpression(current)
  ) {
    current = current.expression;
  }
  return current;
}

function isProcessExpression(expr: ts.Expression): boolean {
  const unwrapped = unwrapParensAndAssertions(expr);
  return ts.isIdentifier(unwrapped) && unwrapped.text === "process";
}

function isProcessEnvMemberAccess(node: ts.Node): boolean {
  if (ts.isPropertyAccessExpression(node) && node.name.text === "env" && isProcessExpression(node.expression)) {
    return true;
  }
  if (
    ts.isElementAccessExpression(node)
    && isProcessExpression(node.expression)
    && ts.isStringLiteralLike(node.argumentExpression)
    && node.argumentExpression.text === "env"
  ) {
    return true;
  }
  return false;
}

function hasEnvDestructuringBinding(pattern: ts.BindingName): boolean {
  if (!ts.isObjectBindingPattern(pattern)) return false;
  return pattern.elements.some((element) => {
    if (element.propertyName) {
      if (ts.isIdentifier(element.propertyName) && element.propertyName.text === "env") return true;
      if (ts.isStringLiteralLike(element.propertyName) && element.propertyName.text === "env") return true;
      return false;
    }
    return ts.isIdentifier(element.name) && element.name.text === "env";
  });
}

function isModuleCall(node: ts.CallExpression): boolean {
  const callee = unwrapParensAndAssertions(node.expression);
  if (callee.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(callee) && callee.text === "require")) return true;
  if (!ts.isPropertyAccessExpression(callee) && !ts.isElementAccessExpression(callee)) return false;
  const target = unwrapParensAndAssertions(callee.expression);
  const key = ts.isPropertyAccessExpression(callee) ? callee.name : callee.argumentExpression;
  return ts.isIdentifier(target) && target.text === "module"
    && (ts.isIdentifier(key) || ts.isStringLiteralLike(key)) && key.text === "require";
}

function extractModuleSpecifier(node: ts.Node): string | null {
  if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) && ts.isStringLiteralLike(node.argument.literal)) {
    return node.argument.literal.text;
  }
  if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)
    && ts.isStringLiteralLike(node.moduleReference.expression)) return node.moduleReference.expression.text;
  if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node) || ts.isJSDocImportTag(node)) {
    return node.moduleSpecifier && ts.isStringLiteralLike(node.moduleSpecifier)
      ? node.moduleSpecifier.text
      : null;
  }
  if (ts.isCallExpression(node) && node.arguments.length >= 1) {
    const firstArg = node.arguments[0]!;
    if (!ts.isStringLiteralLike(firstArg)) return null;
    if (isModuleCall(node)) return firstArg.text;
  }
  return null;
}

const PROCESS_ENV_MESSAGE = `client source must not read ${["process", "env"].join(".")}`;

function scanClientAstFile(file: string, rel: string): BoundaryFinding[] {
  const text = readFileSync(file, "utf8");
  const sourceFile = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, scriptKindForPath(file));
  const findings: BoundaryFinding[] = [];

  const checkIdentifierText = (node: ts.Node, candidate: string) => {
    const line = lineNumberOf(sourceFile, node);
    const publicSecret = candidate.match(PUBLIC_SECRET_IDENTIFIER)?.[0];
    if (publicSecret) {
      findings.push({ file: rel, line, message: `public VITE_* env cannot be secret-shaped (${publicSecret})` });
    }
    const serverSecret = candidate.match(SERVER_SECRET_IDENTIFIER)?.[0];
    if (serverSecret && serverSecret !== publicSecret && !ALLOWED_CLIENT_IDENTIFIERS.has(serverSecret)) {
      findings.push({ file: rel, line, message: `server secret identifier cannot appear in client source (${serverSecret})` });
    }
  };

  function visit(node: ts.Node): void {
    const line = lineNumberOf(sourceFile, node);

    if (isProcessEnvMemberAccess(node)) {
      findings.push({ file: rel, line, message: PROCESS_ENV_MESSAGE });
    } else if (
      ts.isVariableDeclaration(node)
      && node.initializer
      && isProcessExpression(node.initializer)
      && hasEnvDestructuringBinding(node.name)
    ) {
      findings.push({ file: rel, line, message: PROCESS_ENV_MESSAGE });
    }

    const specifier = extractModuleSpecifier(node);
    if (specifier === "node:process" || specifier === "process") {
      findings.push({ file: rel, line, message: PROCESS_ENV_MESSAGE });
    }

    if (ts.isIdentifier(node)) {
      checkIdentifierText(node, node.text);
    } else if (
      ts.isStringLiteralLike(node)
      || ts.isTemplateHead(node)
      || ts.isTemplateMiddle(node)
      || ts.isTemplateTail(node)
    ) {
      checkIdentifierText(node, node.text);
    }

    ts.forEachChild(node, visit);
  }

  visit(sourceFile);
  return findings;
}

function scanTestSupportImports(file: string, rel: string): BoundaryFinding[] {
  const text = readFileSync(file, "utf8");
  const sourceFile = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, scriptKindForPath(file));
  const findings: BoundaryFinding[] = [];

  function visit(node: ts.Node): void {
    const specifier = extractModuleSpecifier(node);
    if (
      specifier
      && (
        specifier.includes("src/lib/testSupport")
        || specifier.includes("/lib/testSupport/")
        || specifier.includes("../lib/testSupport")
        || specifier.endsWith("/lib/testSupport")
      )
    ) {
      findings.push({
        file: rel,
        line: lineNumberOf(sourceFile, node),
        message: "production code must not import src/lib/testSupport",
      });
    }
    ts.forEachChild(node, visit);
  }

  visit(sourceFile);
  return findings;
}

export function checkClientSecretBoundary(root = process.cwd()): BoundaryFinding[] {
  const findings: BoundaryFinding[] = [];

  for (const dir of CLIENT_BOUNDARY_DIRS) {
    const dirRoot = join(root, ...dir.split("/"));
    for (const file of listFiles(dirRoot)) {
      const rel = relative(root, file);
      if (isExcludedClientPath(rel)) continue;
      findings.push(...scanClientAstFile(file, rel));
    }
  }

  for (const dir of [...CLIENT_BOUNDARY_DIRS, "server", "api"]) {
    const absolute = join(root, ...dir.split("/"));
    for (const file of listFiles(absolute)) {
      const rel = relative(root, file);
      if (isExcludedClientPath(rel)) continue;
      findings.push(...scanTestSupportImports(file, rel));
    }
  }

  findings.push(...checkPublicBundleEnvRegistry(root));

  return findings;
}

// File roles follow the shipped and copied entry points. A server or build
// entry can live beside browser sources without becoming a browser import.
const DISTRIBUTION_ROOTS = [
  ...CLIENT_BOUNDARY_DIRS,
  "examples/neutral-store/fixture-browser",
  "examples/neutral-store/shared",
  "examples/neutral-store/templates",
] as const;
const SERVER_FILES = [
  "examples/neutral-store/shared/catalogue-presentation.ts",
  "examples/neutral-store/shared/fulfillment-port.ts",
  "src/app/renderStream.ts",
  "src/public-reference/entry-server.tsx",
  ...EXAMPLE_SERVER_FILES,
] as const;
const TOOL_FILES = [
  "examples/neutral-store/templates/owned-client/manifest.json",
  "examples/neutral-store/templates/owned-client/unit/tsconfig.json",
  "examples/storefront-fixture-ui/blocks/tsconfig.json",
  "examples/storefront-fixture-ui/package.template.json",
  "examples/neutral-store/shared/selling-conditions.ts",
  "examples/neutral-store/templates/owned-client/unit/vite.config.mjs",
  "examples/storefront-fixture-ui/blocks/vite.config.mjs",
  "examples/storefront-fixture-ui/playwright.config.js",
] as const;
const TEST_ROOTS = [
  "examples/neutral-store/shared/commerce-expectations.ts",
  "examples/storefront-fixture-ui/storefront-adapter.js",
  "examples/storefront-fixture-ui/storefront-proof.json",
  "src/domains/commerce/omsClient.fixtures.ts",
  "src/domains/commerce/outboxEventEquivalence.fixture.json",
  "src/domains/subscription/subscriptionEngineTestHelpers.ts",
  "src/pages/admin/OrdersPage.testHelpers.ts",
  "src/test", "src/lib/testSupport", "packages/platform/src/storefront/testing",
] as const;
const inventoryFile = "config/license-boundaries.json";
const inventorySchema = z.strictObject({
  currentLicense: z.literal("Apache-2.0"),
  browserEntries: z.array(z.string().min(1)).min(1),
  surfaces: z.record(z.enum([...Object.keys(CLIENT_HTML_ENTRIES), ...DISTRIBUTION_ROOTS, ...OWNED_FILES, ...DECLARATION_INPUTS, ...SERVER_FILES, ...TOOL_FILES, ...TEST_ROOTS]), z.strictObject({
    owner: z.string().trim().min(1),
    targetTier: z.enum(["browser", "copyable", "generated", "shared", "declaration", "server", "tooling", "test"]),
  })).refine(surfaces =>
    SERVER_FILES.every(file => surfaces[file].targetTier === "server")
    && TOOL_FILES.every(file => surfaces[file].targetTier === "tooling")
    && TEST_ROOTS.every(file => surfaces[file].targetTier === "test")
    && DECLARATION_INPUTS.every(path => surfaces[path].targetTier === "declaration")
    && OWNED_FILES.every(path => surfaces[path].targetTier === "shared")
    && [...Object.keys(CLIENT_HTML_ENTRIES), ...DISTRIBUTION_ROOTS].every(dir => ["browser", "copyable", "generated", "shared"].includes(surfaces[dir].targetTier)),
  "Match browser, server, test and tooling roles to their entry points."),
  referenceClients: z.array(z.string().regex(/^src\/[\w./-]+\.tsx?$/u)).min(1),
  existingImports: z.array(z.tuple([z.string(), z.enum(["type", "runtime"]), z.string()])),
});

// An inline "type" modifier can still emit import {} or export {} under
// verbatimModuleSyntax. Only a declaration-level type edge is erased.
function typeOnly(node: ts.Node): boolean {
  if (ts.isImportTypeNode(node) || ts.isJSDocImportTag(node)) return true;
  if (ts.isImportEqualsDeclaration(node) || ts.isExportDeclaration(node)) return node.isTypeOnly;
  return ts.isImportDeclaration(node) && node.importClause?.isTypeOnly === true;
}

function moduleStem(file: string): string {
  return file.replace(/\.(?:json|(?:d\.)?[cm]?[jt]sx?)$/u, "");
}

// Case-insensitive checkouts resolve alternate spellings to the same module.
const nonClientModules = new Set([...SERVER_FILES, ...TOOL_FILES, ...TEST_ROOTS].map(file => moduleStem(file.toLowerCase())));
const ownedModules = new Set(OWNED_FILES.map(moduleStem));
const clientUnits = ["examples/neutral-store/templates/owned-client/unit", "examples/storefront-fixture-ui/blocks"];
const starter = "examples/neutral-store/";
const managed = starter + "_managed/";

function restrictedPath(root: string, path: string): boolean {
  const target = path.toLowerCase();
  const stem = moduleStem(target);
  return nonClientModules.has(stem) || testStem.test(stem)
    || /(?:^|\/)(?:\.[^/]+|node_modules|dist|dist-server|build|out|coverage|artifacts)(?:\/|$)/u.test(target)
    || /(?:^|\/)package(?:-lock)?$/u.test(stem)
    || /(?:^|\/)(?:server|host|scripts|testing|tests?|testsupport|__tests__)(?:\/|$)/u.test(target)
    || /(?:\.server|\/(?:vite|playwright(?:\.database)?)\.config)$/u.test(stem)
    || !(DISTRIBUTION_ROOTS.some(dir => path.startsWith(dir + "/")) || ownedModules.has(moduleStem(path)))
    // An imported directory may redirect both JS and declarations outside it.
    || existsSync(join(root, path, "package.json"));
}

function restrictedAlias(root: string, file: string, name: string): boolean {
  // Only the reference app keeps this package scope after distribution.
  if (!file.startsWith("src/") || !/^#[\w-]+$/u.test(name)) return true;
  for (let dir = posix.dirname(file); dir !== "."; dir = posix.dirname(dir)) {
    if (existsSync(join(root, dir, "package.json"))) return true;
  }
  const manifest = join(root, "package.json");
  if (!existsSync(manifest)) return true;
  const target = JSON.parse(readFileSync(manifest, "utf8")).imports?.[name];
  return typeof target !== "string" || !/^\.\/src\/(?:[\w-][\w.-]*\/)*[\w-][\w.-]*\.[cm]?[jt]sx?$/u.test(target)
    || restrictedPath(root, target.slice(2)) || !statSync(join(root, target), { throwIfNoEntry: false })?.isFile();
}

// Only the reference app composes the browser SDKs for its public keys.
// Match an exact installed dependency root, never its server or test subpaths.
function referenceEntries(root: string, browser: ReadonlySet<string>): ReadonlySet<string> {
  const manifest = join(root, "package.json"), registry = join(root, ENV_REGISTRY_RELATIVE_PATH);
  if (!existsSync(manifest) || !existsSync(registry)) return browser;
  const dependencies = JSON.parse(readFileSync(manifest, "utf8")).dependencies ?? {};
  const variables: RegisteredVariable[] = JSON.parse(readFileSync(registry, "utf8")).variables ?? [];
  const entries = new Set(browser);
  for (const variable of variables) {
    if (variable.category !== "public-build" || variable.secret !== false || typeof variable.name !== "string") continue;
    const provider = /^VITE_([A-Z0-9]+)_PUBLISHABLE_KEY$/u.exec(variable.name)?.[1]?.toLowerCase();
    if (!provider) continue;
    for (const entry of [`@${provider}/${provider}-js`, `@${provider}/react-${provider}-js`]) {
      if (Object.hasOwn(dependencies, entry)) entries.add(entry);
    }
  }
  return entries;
}

// Other Platform entries contain mixed runtime and persistence contracts.
// Keep existing callers explicit until a portable entry replaces each edge.
function restrictedImport(root: string, file: string, raw: string, entries: ReadonlySet<string>, targets: Map<string, string>): boolean {
  if (raw.startsWith("#")) {
    if (restrictedAlias(root, file, raw)) return true;
    targets.set(raw, raw);
    return false;
  }
  // TypeScript resolves both separators and can normalize a literal ? or #
  // segment away. Vite first removes the query and fragment. Check both.
  const path = raw.replaceAll("\\", "/");
  const name = path.split(/[?#]/u, 1)[0]!;
  const local = name.startsWith(".") || name.startsWith("/") || name.startsWith("@/") || name.startsWith("@starter/");
  if (!local && raw !== path) return true;
  if (local) targets.set(path, name);
  return restrictedTarget(root, file, name, entries)
    || (local && path !== name && restrictedTarget(root, file, path, entries));
}

function restrictedTarget(root: string, file: string, name: string, entries: ReadonlySet<string>): boolean {
  if (name.startsWith("/@") || isBuiltin(name) || /^(?:node:|file:|react-dom\/server(?:\.|$))/u.test(name)) return true;
  if (name.startsWith("@openlup/")) {
    if (name.startsWith("@openlup/platform/") && entries.has(name)) return false;
    return !/^@openlup\/(?:ui(?:\/(?:tokens|primitives|a11y))?|core\/(?:catalog\/identifiers|subscription\/limits|commerce-status)|platform\/(?:market-packs|storefront|pricing\/browser))$/u.test(name);
  }
  if (name.startsWith("@/")) return restrictedPath(root, posix.join("src", name.slice(2)));
  if (name.startsWith("@starter/")) return restrictedPath(root, posix.join("examples/neutral-store", name.slice("@starter/".length)));
  const unit = clientUnits.find(dir => file.startsWith(dir + "/"));
  if (file.startsWith(managed) && (name.startsWith("/") || name.startsWith("."))) {
    // Resolve in the installed layout first. A shim may cross back into root owned/.
    const target = posix.join(name.startsWith("/") ? managed : posix.dirname(file), name);
    return restrictedPath(root, target.startsWith(managed) ? starter + target.slice(managed.length) : target);
  }
  if (name.startsWith("/")) {
    const base = ["examples/neutral-store", "examples/storefront-fixture-ui"].find(dir => file.startsWith(dir + "/")) ?? ".";
    return restrictedPath(root, posix.join(base, name)) || !!unit && restrictedPath(root, posix.join(unit, name));
  }
  // Bare imports are exact browser entry points. A framework client does
  // not grant its test utilities, server renderer or a new sibling entry.
  if (!name.startsWith(".")) return !entries.has(name);
  const dir = posix.dirname(file);
  if (!unit) return restrictedPath(root, posix.join(dir, name));
  // The committed unit and the scaffolded owned/client have different parents.
  const inside = posix.join(dir, name);
  if (inside.startsWith(unit + "/")) return restrictedPath(root, inside);
  const copied = posix.join("examples/neutral-store/owned/client", posix.relative(unit, dir), name);
  return restrictedPath(root, copied) || restrictedPath(root, inside);
}

// Parse inert HTML with the installed DOM implementation. As in the starter,
// executable code belongs in a checked external module, never inline.
function checkHtmlEntries(root: string, findings: BoundaryFinding[]): void {
  for (const [file, entry] of Object.entries(CLIENT_HTML_ENTRIES)) {
    const path = join(root, file);
    if (!existsSync(path)) continue;
    const { JSDOM } = createRequire(import.meta.url)("jsdom");
    const html = readFileSync(path, "utf8");
    // Vite can promote scripts inside template and noscript that the DOM omits.
    const page = JSDOM.fragment(html);
    const script = page.querySelector("script");
    if (html.match(/<script\b/giu)?.length !== 1 || page.querySelector("base")
      || script?.getAttribute("type") !== "module" || script.getAttribute("src") !== entry || script.textContent.trim()) {
      findings.push({ file, line: 1, message: "Keep one external module at " + entry + " without a base override. Move inline code to the checked client." });
    }
  }
}

export function checkClientDistributionBoundary(root = process.cwd()): BoundaryFinding[] {
  let inventory: z.infer<typeof inventorySchema>;
  try {
    inventory = inventorySchema.parse(JSON.parse(readFileSync(join(root, inventoryFile), "utf8")));
  } catch (error) {
    return [{ file: inventoryFile, line: 1, message: "Restore the client distribution inventory. " + String(error) }];
  }
  const findings: BoundaryFinding[] = [];
  const allowed = new Set(inventory.existingImports.map(edge => JSON.stringify(edge)));
  if (allowed.size !== inventory.existingImports.length) {
    return [{ file: inventoryFile, line: 1, message: "Remove duplicate client exceptions." }];
  }
  checkHtmlEntries(root, findings);
  // Platform contracts must be real exports of the checked tree. A name
  // ending in /contracts or a third-party inventory row cannot grant one.
  const browser = new Set(inventory.browserEntries.filter(name => !name.startsWith("@openlup/")));
  const manifest = join(root, "packages/platform/package.json");
  if (existsSync(manifest)) {
    const { exports = {} } = JSON.parse(readFileSync(manifest, "utf8"));
    for (const subpath of Object.keys(exports)) {
      if ((subpath === "./commerce/checkout-contracts" || /^\.\/[a-z-]+\/(?:contracts|read-contracts)$/u.test(subpath))
        && exports[subpath]?.import === "./dist/" + subpath.slice(2) + "/index.js") {
        browser.add("@openlup/platform/" + subpath.slice(2));
      }
    }
  }
  const reference = referenceEntries(root, browser);
  const stale = new Set(allowed);
  const localImports = new Map<string, Map<string, string>>();
  const files = DISTRIBUTION_ROOTS.flatMap(dir => listFiles(join(root, dir)));
  for (const path of [...OWNED_FILES, ...DECLARATION_INPUTS]) if (existsSync(join(root, path))) files.push(join(root, path));
  const originals: Record<string, string> = {};
  for (const file of files) {
    const rel = relative(root, file).split(sep).join("/");
    // Both client declaration builds consume all of shared, including non-browser targets.
    if (!rel.startsWith("examples/neutral-store/shared/") && (isTestPath(rel)
      || TEST_ROOTS.some(path => rel === path || rel.startsWith(path + "/"))
      || [...SERVER_FILES, ...TOOL_FILES].some(path => rel === path))) continue;
    const text = readFileSync(file, "utf8");
    if (/^examples\/neutral-store\/(client|fixture-browser|shared)\//u.test(rel)) originals[rel.slice(starter.length)] = text;
    scan(rel, text);
  }
  // Extraction and upgrades replace the operator entry and emit owned shims.
  // Keep the emitted path as the caller so an exception cannot cross layouts.
  if (Object.hasOwn(originals, "client/main.ts")) {
    const projected = projectToSkeletonSnapshot({ files: originals }).files as Record<string, string>;
    for (const [path, text] of Object.entries(projected)) {
      if (!path.startsWith("_managed/") || !isSourceFile(path)) continue;
      const local = path.slice("_managed/".length);
      if (text !== originals[local] && (/^(client|fixture-browser|shared)\//u.test(local)
        || ownedModules.has(moduleStem(starter + local)))) scan(starter + path, text);
    }
  }
  function scan(rel: string, text: string) {
    const entries = rel.startsWith("src/") ? reference : browser;
    const targets = new Map<string, string>();
    localImports.set(rel, targets);
    const source = ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true, scriptKindForPath(rel));
    function check(specifier: string, erased: boolean, pos: number, target = specifier) {
      if (!restrictedImport(root, rel, target, entries, targets)) return;
      const edge = JSON.stringify([rel, erased ? "type" : "runtime", specifier]);
      if (allowed.has(edge)) stale.delete(edge);
      else findings.push({ file: rel, line: source.getLineAndCharacterOfPosition(pos).line + 1,
        message: "Use a browser contract, move this dependency to the host, or review its exact entry in config/license-boundaries.json. " + edge });
    }
    for (const ref of source.typeReferenceDirectives) check(ref.fileName, true, ref.pos);
    for (const ref of source.referencedFiles) {
      // A reference path is relative to the source even without a leading dot.
      check(ref.fileName, true, ref.pos, ref.fileName.startsWith("/") ? ref.fileName : "./" + ref.fileName);
    }
    function visit(node: ts.Node): void {
      if (ts.isMetaProperty(node) && node.keywordToken === ts.SyntaxKind.ImportKeyword) {
        let access = node.parent;
        while (ts.isExpression(access) && unwrapParensAndAssertions(access) === node) access = access.parent;
        if (!ts.isPropertyAccessExpression(access) || !["env", "hot", "url"].includes(access.name.text)) {
          findings.push({ file: rel, line: lineNumberOf(source, node), message: "Use explicit browser imports instead of generated module loaders." });
        }
      }
      const specifier = extractModuleSpecifier(node);
      if (specifier === null && ts.isCallExpression(node) && isModuleCall(node)) {
        if (!stale.delete(JSON.stringify([rel, "runtime", node.getText(source)]))) {
          findings.push({ file: rel, line: lineNumberOf(source, node), message: "Use a literal client import or move module loading to the host." });
        }
      } else if (specifier !== null) check(specifier, typeOnly(node), node.getStart(source));
      // forEachChild skips JSDoc, including adjacent @import and inline import types.
      for (const child of node.getChildren(source)) visit(child);
    }
    visit(source);
  }
  // Legacy imports belong to the internal harness. A reference page cannot
  // inherit one through a lazy component, barrel or declaration.
  const legacy = new Set(inventory.existingImports.map(([file]) => file));
  const options: ts.CompilerOptions = {
    moduleResolution: ts.ModuleResolutionKind.Bundler, allowJs: true, baseUrl: root,
    paths: { "@/*": ["src/*"], "@starter/*": ["examples/neutral-store/*"] },
  };
  const reached = new Set(inventory.referenceClients);
  for (const file of reached) {
    const targets = localImports.get(file);
    if (!targets || legacy.has(file)) {
      findings.push({ file, line: 1, message: targets
        ? "Move the legacy import out of the reference client graph."
        : "Restore the missing reference client source or correct its inventory entry." });
      continue;
    }
    function follow(target: string) {
      const name = target.startsWith("/") ? join(root, target) : target;
      const resolved = ts.resolveModuleName(name, join(root, file), options, ts.sys).resolvedModule;
      if (resolved) reached.add(relative(root, resolved.resolvedFileName).split(sep).join("/"));
      return resolved;
    }
    for (const [path, target] of targets) {
      // A suffix can be inert to Vite but resolve to another file in TypeScript.
      if (path !== target) follow(path);
      if (follow(target)) continue;
      if (!/^\.\.?\/.*\.(?:avif|css|jpg|mp4|png|svg|webp)$/u.test(target)
        || !statSync(join(root, posix.dirname(file), target), { throwIfNoEntry: false })?.isFile()) {
        findings.push({ file, line: 1, message: "Cannot resolve reference client import " + target });
      }
    }
  }
  for (const edge of stale) findings.push({ file: inventoryFile, line: 1, message: "Remove stale client exception " + edge });
  return findings;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const findings = [...checkClientSecretBoundary(), ...checkClientDistributionBoundary()];
  for (const finding of findings) {
    console.error(`${finding.file}:${finding.line}: ${finding.message}`);
  }
  if (findings.length > 0) process.exit(1);
  console.log("Client secret boundary guard passed.");
}
