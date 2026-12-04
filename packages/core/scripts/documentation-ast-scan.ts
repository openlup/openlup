import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative, sep } from "node:path";

import ts from "typescript";

import { checkedTypeScriptFences, typeScriptFences, type Fence } from "./documentation-guide-content.ts";
import { assert } from "./documentation-hygiene.ts";
import { markdownTable, publishedPackages } from "./documentation-sql-inventory.ts";

export function sourceFiles(root: string): string[] {
  if (!existsSync(root)) return [];
  return readdirSync(root, { withFileTypes: true }).sort((left, right) => left.name.localeCompare(right.name)).flatMap((entry) => {
    const path = join(root, entry.name);
    return entry.isDirectory() ? sourceFiles(path) : /\.[cm]?[jt]sx?$/.test(entry.name) ? [path] : [];
  });
}

const vendorPatternCache = new Map<string, { raw: string; patterns: RegExp[] }>();

function parseRegexLiteral(text: string, preserveStatefulFlags: boolean): RegExp {
  const lastSlash = text.lastIndexOf("/");
  const source = text.slice(1, lastSlash);
  const rawFlags = text.slice(lastSlash + 1);
  return new RegExp(source, preserveStatefulFlags ? rawFlags : rawFlags.replace(/[gy]/gu, ""));
}

function evalStaticString(
  node: ts.Expression,
  initializers: ReadonlyMap<string, ts.Expression>,
  bindings: Map<string, string>,
  sourceFile: ts.SourceFile,
): string {
  if (ts.isParenthesizedExpression(node)) return evalStaticString(node.expression, initializers, bindings, sourceFile);
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  if (ts.isIdentifier(node)) {
    const cached = bindings.get(node.text);
    if (cached !== undefined) return cached;
    const initializer = initializers.get(node.text);
    assert(initializer !== undefined, `${sourceFile.fileName}: unsupported identifier ${node.text} in neutrality scanner`);
    const resolved = evalStaticString(initializer, initializers, bindings, sourceFile);
    bindings.set(node.text, resolved);
    return resolved;
  }
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    return evalStaticString(node.left, initializers, bindings, sourceFile) + evalStaticString(node.right, initializers, bindings, sourceFile);
  }
  if (ts.isTemplateExpression(node)) {
    return node.head.text + node.templateSpans.map((span) => evalStaticString(span.expression, initializers, bindings, sourceFile) + span.literal.text).join("");
  }
  if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
    const method = node.expression.name.text;
    const receiver = evalStaticString(node.expression.expression, initializers, bindings, sourceFile);
    if (method === "toUpperCase" && node.arguments.length === 0) return receiver.toUpperCase();
    if (method === "toLowerCase" && node.arguments.length === 0) return receiver.toLowerCase();
    if (method === "replace" && node.arguments.length === 2) {
      const first = node.arguments[0]!;
      const search = ts.isRegularExpressionLiteral(first)
        ? parseRegexLiteral(first.text, true)
        : evalStaticString(first, initializers, bindings, sourceFile);
      return receiver.replace(search, evalStaticString(node.arguments[1]!, initializers, bindings, sourceFile));
    }
  }
  throw new Error(`${sourceFile.fileName}: unsupported string expression in neutrality scanner`);
}

function evalStaticRegex(
  node: ts.Expression,
  initializers: ReadonlyMap<string, ts.Expression>,
  bindings: Map<string, string>,
  sourceFile: ts.SourceFile,
): RegExp {
  if (ts.isParenthesizedExpression(node)) return evalStaticRegex(node.expression, initializers, bindings, sourceFile);
  if (ts.isRegularExpressionLiteral(node)) return parseRegexLiteral(node.text, false);
  if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "RegExp") {
    const args = node.arguments ?? [];
    assert(args.length >= 1 && args.length <= 2, `${sourceFile.fileName}: unexpected RegExp argument count in neutrality scanner`);
    const pattern = evalStaticString(args[0]!, initializers, bindings, sourceFile);
    const flags = args[1] ? evalStaticString(args[1], initializers, bindings, sourceFile).replace(/[gy]/gu, "") : "";
    return new RegExp(pattern, flags);
  }
  throw new Error(`${sourceFile.fileName}: unsupported regex expression in neutrality scanner`);
}

function vendorPatterns(repositoryRoot: string): readonly RegExp[] {
  const path = join(repositoryRoot, "packages/ui/smoke/neutrality.ts");
  const raw = readFileSync(path, "utf8");
  const cached = vendorPatternCache.get(path);
  if (cached?.raw === raw) return cached.patterns;

  const source = ts.createSourceFile(path, raw, ts.ScriptTarget.Latest, true);
  const initializers = new Map<string, ts.Expression>();
  let patternList: ts.ArrayLiteralExpression | undefined;
  for (const statement of source.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    for (const declaration of statement.declarationList.declarations) {
      if (!ts.isIdentifier(declaration.name) || !declaration.initializer) continue;
      if (declaration.name.text === "forbiddenPatterns" && ts.isArrayLiteralExpression(declaration.initializer)) {
        patternList = declaration.initializer;
      } else {
        initializers.set(declaration.name.text, declaration.initializer);
      }
    }
  }
  const bindings = new Map<string, string>();
  const patterns: RegExp[] = [];
  for (const element of patternList?.elements ?? []) {
    if (!ts.isObjectLiteralExpression(element)) continue;
    const label = element.properties.find((property) => ts.isPropertyAssignment(property) && property.name.getText(source) === "label");
    if (!label || !ts.isPropertyAssignment(label) || !ts.isStringLiteral(label.initializer) || !label.initializer.text.startsWith("vendor:")) continue;
    const patternProp = element.properties.find((property) => ts.isPropertyAssignment(property) && property.name.getText(source) === "pattern");
    assert(patternProp && ts.isPropertyAssignment(patternProp), `${path}: vendor rule ${label.initializer.text} missing pattern`);
    patterns.push(evalStaticRegex(patternProp.initializer, initializers, bindings, source));
  }
  assert(patterns.length > 0, `${path}: missing vendor vocabulary in neutrality scanner`);
  vendorPatternCache.set(path, { raw, patterns });
  return patterns;
}

/** Uses the repository scanner's vendor rules, including its scoped-package pattern, on arbitrary strings and their name components. */
export function providerSpecificKeys(repositoryRoot: string, names: string[]): Set<string> {
  const patterns = vendorPatterns(repositoryRoot);
  if (names.length === 0) return new Set();
  // scanSnapshots uses this same --counts-json probing shape. Probe name components as words and
  // scoped packages, including environment keys and export paths, without bypassing either pattern.
  const flagged = new Set<string>();
  for (const name of names) {
    const contents = `${name} ${name.split(/[^A-Za-z0-9-]+/).filter(Boolean).map((part) => `@${part}/ ${part}`).join(" ")}`;
    if (patterns.some((pattern) => pattern.test(contents))) flagged.add(name);
  }
  return flagged;
}

/** Reads a static top-level string constant via the compiler API without executing the module. */
export function readStaticStringConstant(repositoryRoot: string, path: string, constant: string): string {
  const source = ts.createSourceFile(path, readFileSync(join(repositoryRoot, path), "utf8"), ts.ScriptTarget.Latest, true);
  for (const statement of source.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    for (const declaration of statement.declarationList.declarations) {
      if (ts.isIdentifier(declaration.name) && declaration.name.text === constant && declaration.initializer && ts.isStringLiteralLike(declaration.initializer)) {
        return declaration.initializer.text;
      }
    }
  }
  throw new Error(`${path}: expected a static ${constant} constant`);
}

/** Reads the validator's static `compatibilityByMaturity` object without executing it. */
export function readCompatibilityPolicies(repositoryRoot: string, path = "packages/core/scripts/public-api-config.ts"): Array<[string, string]> {
  const source = ts.createSourceFile(path, readFileSync(join(repositoryRoot, path), "utf8"), ts.ScriptTarget.Latest, true);
  const mapping = source.statements.flatMap((statement) => ts.isVariableStatement(statement) ? [...statement.declarationList.declarations] : [])
    .find((declaration) => ts.isIdentifier(declaration.name) && declaration.name.text === "compatibilityByMaturity")?.initializer;
  const error = `${path}: expected a nonempty static compatibilityByMaturity object with literal policies`;
  if (!mapping || !ts.isObjectLiteralExpression(mapping) || mapping.properties.length === 0) throw new Error(error);
  return mapping.properties.map((property): [string, string] => {
    if (!ts.isPropertyAssignment(property) || !(ts.isIdentifier(property.name) || ts.isStringLiteral(property.name)) || !ts.isStringLiteralLike(property.initializer)) {
      throw new Error(error);
    }
    return [codeLiteral(property.name.text), codeLiteral(property.initializer.text)];
  }).sort(([left], [right]) => left.localeCompare(right));
}

/** Selection rule A, shared by the inventory and its reachability check. */
export const refusalTypeSuffixes = ["Refusal", "RefusalCode", "RejectionReason", "FailureReason", "BlockReason", "ErrorCode", "ReasonCode", "Code"] as const;

export type RefusalType = { packageName: string; typeName: string; report: string; codes?: string[]; reason?: string };

function unparenthesized(type: ts.TypeNode): ts.TypeNode {
  return ts.isParenthesizedTypeNode(type) ? unparenthesized(type.type) : type;
}

function literalCodes(nodes: readonly ts.TypeNode[], allowNull: boolean): string[] | undefined {
  const codes: string[] = [];
  const visit = (node: ts.TypeNode): boolean => {
    const type = unparenthesized(node);
    if (allowNull && ts.isUnionTypeNode(type)) return type.types.every(visit);
    if (ts.isLiteralTypeNode(type) && ts.isStringLiteral(type.literal)) { codes.push(type.literal.text); return true; }
    return allowNull && ts.isLiteralTypeNode(type) && type.literal.kind === ts.SyntaxKind.NullKeyword;
  };
  return nodes.every(visit) && codes.length ? [...new Set(codes)].sort() : undefined;
}

// Ordinary codes stay readable in Markdown source; unusual string literals remain lossless and
// cannot split a table or end a code span. Reachability decodes the same HTML character references.
export const codeCharacters: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", "|": "&#124;", "\n": "&#10;", "\r": "&#13;", "`": "&#96;" };
export function codeLiteral(value: string): string {
  return value && !/[`|\r\n]/.test(value) ? `\`${value}\`` : `<code>${value.replace(/[&<>|\r\n`]/g, (character) => codeCharacters[character]!)}</code>`;
}

function exported(node: ts.Node): boolean {
  return ts.canHaveModifiers(node) && ts.getModifiers(node)?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword) === true;
}

function classifyRefusal(type: ts.TypeNode, constants: Map<string, ts.TypeNode[]>): Pick<RefusalType, "codes" | "reason"> {
  type = unparenthesized(type);
  const codes = literalCodes(ts.isUnionTypeNode(type) ? type.types : [type], true);
  if (codes) return { codes };
  if (ts.isIndexedAccessTypeNode(type) && type.indexType.kind === ts.SyntaxKind.NumberKeyword) {
    const object = unparenthesized(type.objectType);
    if (ts.isTypeQueryNode(object) && ts.isIdentifier(object.exprName)) {
      const name = object.exprName.text;
      const declarations = constants.get(name) ?? [];
      const resolved = declarations.map((declaration) => {
        const tuple = unparenthesized(declaration);
        return ts.isTypeOperatorNode(tuple) && tuple.operator === ts.SyntaxKind.ReadonlyKeyword && ts.isTupleTypeNode(tuple.type)
          ? literalCodes(tuple.type.elements, false) : undefined;
      });
      if (resolved.length && resolved.every((value) => value !== undefined && JSON.stringify(value) === JSON.stringify(resolved[0]))) return { codes: resolved[0] };
      return { reason: `unresolved string-literal tuple ${name}` };
    }
  }
  const members = ts.isUnionTypeNode(type) ? type.types.map(unparenthesized) : [type];
  if (members.some(ts.isTypeLiteralNode)) return { reason: "object type" };
  if (members.some(ts.isIntersectionTypeNode)) return { reason: "intersection type permits values beyond string literals" };
  if (members.some(ts.isTypeReferenceNode)) return { reason: "reference to another type" };
  return { reason: "definition is not a closed set of string literals" };
}

// Parsing every API report is the slowest generator; the region, the open list and the
// reachability check share one parse per unchanged set of report files.
const refusalTypeCache = new Map<string, RefusalType[]>();
export function collectRefusalTypes(repositoryRoot: string): RefusalType[] {
  // Keyed by the exact report bytes: reading is cheap next to parsing, and no stale entry survives an edit.
  const hash = createHash("sha256");
  for (const packageName of publishedPackages) {
    const directory = join(repositoryRoot, "packages", packageName, "api");
    if (!existsSync(directory)) continue;
    for (const file of readdirSync(directory).filter((file) => file.endsWith(".api.md")).sort()) {
      hash.update(`${packageName}/${file}\0`).update(readFileSync(join(directory, file))).update("\0");
    }
  }
  const key = hash.digest("hex");
  const cached = refusalTypeCache.get(key);
  if (cached) return cached;
  const result = collectRefusalTypesUncached(repositoryRoot);
  refusalTypeCache.set(key, result);
  return result;
}

function collectRefusalTypesUncached(repositoryRoot: string): RefusalType[] {
  const found: RefusalType[] = [];
  for (const packageName of publishedPackages) {
    const directory = join(repositoryRoot, "packages", packageName, "api");
    if (!existsSync(directory)) continue;
    for (const file of readdirSync(directory).filter((file) => file.endsWith(".api.md")).sort()) {
      const report = `packages/${packageName}/api/${file}`;
      const statements = typeScriptFences(readFileSync(join(repositoryRoot, report), "utf8"))
        .flatMap((fence, index) => [...ts.createSourceFile(`${report}.${index}.ts`, fence.code, ts.ScriptTarget.Latest, true).statements]);
      const constants = new Map<string, ts.TypeNode[]>();
      for (const statement of statements) {
        // A selected exported alias may index a constant the report declares without exporting it.
        if (!ts.isVariableStatement(statement) || !(statement.declarationList.flags & ts.NodeFlags.Const)) continue;
        for (const declaration of statement.declarationList.declarations) {
          if (ts.isIdentifier(declaration.name) && declaration.type) {
            constants.set(declaration.name.text, [...constants.get(declaration.name.text) ?? [], declaration.type]);
          }
        }
      }
      for (const statement of statements) {
        if (!ts.isTypeAliasDeclaration(statement) || !exported(statement) || !refusalTypeSuffixes.some((suffix) => statement.name.text.endsWith(suffix))) continue;
        found.push({ packageName, typeName: statement.name.text, report, ...classifyRefusal(statement.type, constants) });
      }
    }
  }
  return [...new Map(found.map((type) => [JSON.stringify(type), type])).values()]
    .sort((left, right) => left.packageName.localeCompare(right.packageName) || left.typeName.localeCompare(right.typeName) || left.report.localeCompare(right.report) || JSON.stringify(left).localeCompare(JSON.stringify(right)));
}

/** Selected aliases whose reports do not establish a closed code set; never silently discarded. */
export function listOpenRefusalTypes(repositoryRoot: string): RefusalType[] {
  return collectRefusalTypes(repositoryRoot).filter((type) => type.reason !== undefined);
}

export function readCliCodes(repositoryRoot: string): string[] {
  const path = join(repositoryRoot, "packages/platform/src/lifecycle/openlup.mjs");
  if (!existsSync(path)) return [];
  return [...new Set(readFileSync(path, "utf8").match(/\bOPENLUP_E_[A-Z_]+\b/g) ?? [])].filter((code) => code.startsWith("OPENLUP_E_CLI_")).sort();
}

function catalogueBindings(repositoryRoot: string, file: string): Map<string, ts.Expression> {
  const path = join(repositoryRoot, "packages/platform/src/catalog", file);
  if (!existsSync(path)) return new Map();
  const source = ts.createSourceFile(path, readFileSync(path, "utf8"), ts.ScriptTarget.Latest, true);
  const bindings = new Map<string, ts.Expression>();
  for (const statement of source.statements) {
    if (!ts.isVariableStatement(statement) || !(statement.declarationList.flags & ts.NodeFlags.Const)) continue;
    for (const { name, initializer } of statement.declarationList.declarations) {
      if (ts.isIdentifier(name) && initializer) bindings.set(name.text, initializer);
    }
  }
  return bindings;
}

function catalogueFields(expression: ts.Expression | undefined, allowConformanceSpread = false): Map<string, ts.Expression> {
  while (expression && (ts.isAsExpression(expression) || ts.isSatisfiesExpression(expression))) expression = expression.expression;
  if (!expression || !ts.isObjectLiteralExpression(expression)) throw new Error("Catalogue refusal metadata must be a static object");
  const fields = new Map<string, ts.Expression>();
  for (const property of expression.properties) {
    if (allowConformanceSpread && ts.isSpreadAssignment(property) && ts.isIdentifier(property.expression)
      && property.expression.text === "CATALOG_CONFORMANCE_RULES") continue;
    if (!ts.isPropertyAssignment(property) || !(ts.isIdentifier(property.name) || ts.isStringLiteral(property.name)))
      throw new Error("Catalogue refusal metadata must use named static properties");
    fields.set(property.name.text, property.initializer);
  }
  return fields;
}

function catalogueText(expression: ts.Expression | undefined, bindings?: Map<string, ts.Expression>): string {
  const value = expression && ts.isIdentifier(expression) ? bindings?.get(expression.text) : expression;
  if (!value || !ts.isStringLiteralLike(value)) throw new Error("Catalogue refusal text must be literal");
  return value.text;
}

export function renderCatalogueRefusals(repositoryRoot: string): string {
  const publication = catalogueBindings(repositoryRoot, "publicationError.ts");
  const builder = catalogueBindings(repositoryRoot, "releaseDraftBuilder.ts");
  if (!publication.size && !builder.size) return "";
  const rows: string[][] = [];
  for (const [code, entry] of catalogueFields(publication.get("publicationRefusals"), true)) {
    if (!code.startsWith("catalog_publication_")) continue;
    let reason: ts.Expression | undefined, fix: ts.Expression | undefined, cause: ts.Expression | undefined, scope: ts.Expression | undefined;
    if (ts.isArrayLiteralExpression(entry)) {
      [reason, fix, cause, scope] = entry.elements;
    } else {
      const fields = catalogueFields(entry);
      fix = fields.get("fix");
      cause = fields.get("cause");
    }
    let fixText = catalogueText(fix, publication);
    let causeText = cause ? catalogueText(cause) : "";
    if (scope) {
      const fields = catalogueFields(scope);
      const when = catalogueText(fields.get("when"));
      const alternative = catalogueFields(fields.get("alternative"));
      if (causeText) causeText = `**${when}.** ${causeText}`;
      fixText = `**${when}.** ${fixText} **${catalogueText(alternative.get("when"))}.** ${catalogueText(alternative.get("fix"))}`;
    }
    rows.push([codeLiteral(code), reason ? codeLiteral(catalogueText(reason)) : "", causeText, fixText]);
  }
  rows.sort(([left], [right]) => left! < right! ? -1 : left! > right! ? 1 : 0);
  const refusal = catalogueFields(builder.get("releaseDraftRefusal"));
  const fixes = catalogueFields(refusal.get("fixes"));
  const shape = catalogueFields(fixes.get("shape"));
  fixes.delete("shape");
  const variants = [...fixes.values()].map(entry => {
    const fields = catalogueFields(entry);
    return [catalogueText(fields.get("when")), catalogueText(fields.get("fix"))];
  });
  return "\n## Catalogue refusal code fixes\n\n"
    + "Cause is shown when the owner supplies a sentence explaining the refusal.\n\n"
    + markdownTable(["Code", "Reason", "Cause", "Fix"], rows)
    + `\n### ${codeLiteral(catalogueText(refusal.get("code")))}\n\n`
    + `**Cause** ${catalogueText(refusal.get("cause"))}\n\n**Fix** ${catalogueText(shape.get("fix"))}\n\n`
    + markdownTable(["When", "Fix"], variants);
}

/** Derive installed recipe links from the exhaustive owner record, without executing pack code. */
export function catalogueRecipeLinks(repositoryRoot: string): Map<string, string> {
  const path = join(repositoryRoot, "packages/platform/src/catalog/catalogConformance.ts");
  if (!existsSync(path)) return new Map();
  const source = ts.createSourceFile(path, readFileSync(path, "utf8"), ts.ScriptTarget.Latest, true);
  const declaration = source.statements.flatMap(statement => ts.isVariableStatement(statement) ? [...statement.declarationList.declarations] : [])
    .find(node => ts.isIdentifier(node.name) && node.name.text === "CATALOG_CONFORMANCE_RULES");
  const call = declaration?.initializer;
  const record = call && ts.isCallExpression(call) ? call.arguments[0] : undefined;
  if (!record || !ts.isObjectLiteralExpression(record)) throw new Error("Catalogue rule record must remain a static typed object");
  const links = new Map<string, string>();
  for (const property of record.properties) {
    if (!ts.isPropertyAssignment(property) || !(ts.isIdentifier(property.name) || ts.isStringLiteral(property.name))
      || !ts.isCallExpression(property.initializer) || !ts.isIdentifier(property.initializer.expression)
      || property.initializer.expression.text !== "rule") throw new Error("Catalogue rule metadata must use rule(rule, fix, recipe)");
    const anchor = property.initializer.arguments[2];
    if (!anchor || !ts.isStringLiteral(anchor)) throw new Error("Catalogue recipe anchor must be literal");
    links.set(property.name.text, `../how-to/extend/catalogue-extension.md#${anchor.text}`);
  }
  return links;
}

// Reuse only immutable TypeScript libraries; package and dependency declarations stay fresh.
const fenceCompilerHosts = new Map<string, ts.CompilerHost>();
function fenceCompilerHost(options: ts.CompilerOptions): ts.CompilerHost {
  const key = JSON.stringify(options);
  const existing = fenceCompilerHosts.get(key);
  if (existing) return existing;
  const host = ts.createCompilerHost(options);
  const getSourceFile = host.getSourceFile.bind(host);
  const libraries = new Map<string, ts.SourceFile>();
  const libraryRoot = dirname(ts.getDefaultLibFilePath(options));
  host.getSourceFile = (name, language, ...rest) => {
    if (dirname(name) !== libraryRoot || !/^lib(?:\..*)?\.d\.ts$/.test(name.slice(libraryRoot.length + 1))) return getSourceFile(name, language, ...rest);
    const libraryKey = `${name}:${JSON.stringify(language)}`;
    const cached = libraries.get(libraryKey);
    if (cached) return cached;
    const source = getSourceFile(name, language, ...rest);
    if (source) libraries.set(libraryKey, source);
    return source;
  };
  fenceCompilerHosts.set(key, host);
  return host;
}

/**
 * Type-checks every `ts` fence against the built packages. A fence byte-identical to one of the
 * `compiledSources` is already compiled by the package's own smoke typecheck. A fence that must not
 * compile is marked `ts nocheck` and opens with a `//` reason line.
 */
export function assertCompiledFences(
  packageRoot: string,
  files: string[],
  violations: string[],
  compiledSources: string[] = [],
  checkedFences: ReadonlyMap<string, readonly Fence[]> = new Map(),
): void {
  const proven = new Set(compiledSources.map((path) => join(packageRoot, path)).filter((path) => existsSync(path)).map((path) => readFileSync(path, "utf8")));
  const virtual = new Map<string, { label: string; line: number; code: string }>();
  for (const file of files) {
    if (!existsSync(file)) continue;
    const label = relative(packageRoot, file).split(sep).join("/");
    const fences = checkedFences.get(file) ?? checkedTypeScriptFences(label, readFileSync(file, "utf8"), violations);
    for (const fence of fences) {
      if (proven.has(fence.code)) continue;
      virtual.set(join(packageRoot, `__documentation_fence_${virtual.size}.${fence.extension}`), { label, line: fence.line, code: `${fence.code}\nexport {};\n` });
    }
  }
  if (virtual.size === 0) return;
  const options: ts.CompilerOptions = {
    noEmit: true, strict: true, skipLibCheck: true, jsx: ts.JsxEmit.Preserve, target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext, types: ["node"],
    // Node's declarations come from this tool's installation, wherever the checked package sits.
    typeRoots: [dirname(dirname(createRequire(import.meta.url).resolve("@types/node/package.json")))],
  };
  const host = { ...fenceCompilerHost(options) };
  const { fileExists, readFile, getSourceFile } = host;
  host.fileExists = (name) => virtual.has(name) || fileExists.call(host, name);
  host.readFile = (name) => virtual.get(name)?.code ?? readFile.call(host, name);
  host.getSourceFile = (name, language, ...rest) => {
    const entry = virtual.get(name);
    return entry ? ts.createSourceFile(name, entry.code, language) : getSourceFile.call(host, name, language, ...rest);
  };
  const program = ts.createProgram([...virtual.keys()], options, host);
  for (const diagnostic of ts.getPreEmitDiagnostics(program)) {
    const entry = diagnostic.file ? virtual.get(diagnostic.file.fileName) : undefined;
    const message = ts.flattenDiagnosticMessageText(diagnostic.messageText, " ");
    if (!entry) {
      violations.push(`TypeScript fences: ${message}`);
      continue;
    }
    const offset = diagnostic.start === undefined ? 0 : diagnostic.file!.getLineAndCharacterOfPosition(diagnostic.start).line;
    violations.push(`${entry.label}:${entry.line + offset}: TypeScript fence does not compile: ${message}`);
  }
}
