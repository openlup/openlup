#!/usr/bin/env node
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { pathToFileURL } from "node:url";
import ts from "typescript";

const SOURCE_EXTENSIONS = new Set([".ts", ".tsx", ".js", ".jsx"]);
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

function isTestPath(path: string): boolean {
  return /(?:^|[./])(?:test|spec)\.[tj]sx?$/.test(path) || path.includes(`${sep}tests${sep}`);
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
  if (filePath.endsWith(".js")) return ts.ScriptKind.JS;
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

function extractModuleSpecifier(node: ts.Node): string | null {
  if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
    return node.moduleSpecifier && ts.isStringLiteralLike(node.moduleSpecifier)
      ? node.moduleSpecifier.text
      : null;
  }
  if (ts.isCallExpression(node) && node.arguments.length >= 1) {
    const firstArg = node.arguments[0]!;
    if (!ts.isStringLiteralLike(firstArg)) return null;
    const callee = node.expression;
    if (
      callee.kind === ts.SyntaxKind.ImportKeyword
      || (ts.isIdentifier(callee) && callee.text === "require")
    ) {
      return firstArg.text;
    }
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

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const findings = checkClientSecretBoundary();
  for (const finding of findings) {
    console.error(`${finding.file}:${finding.line}: ${finding.message}`);
  }
  if (findings.length > 0) process.exit(1);
  console.log("Client secret boundary guard passed.");
}
