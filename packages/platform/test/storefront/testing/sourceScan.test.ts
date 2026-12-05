import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { expect, it } from "vitest";

/**
 * The test-support source reaches the rest of the package only through the
 * storefront, lifecycle and registry entries. Any other module, package or Node
 * built-in is refused (N1). Lint enforces the module graph, but it would admit
 * `../anchor.js`; this scan narrows the parent to its entry.
 */
const directory = fileURLToPath(new URL("../../../src/storefront/testing/", import.meta.url));
const ADMITTED = /^(?:\.\.\/index\.js|\.\.\/\.\.\/(?:lifecycle|storefront-registry)\/index\.js|\.\/[A-Za-z0-9]+\.js)$/;

function specifiers(fileName: string, text: string): string[] {
  const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS);
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) found.push(node.moduleSpecifier.text);
    if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(node.expression) && node.expression.text === "require"))) {
      const [argument] = node.arguments;
      found.push(argument && (ts.isStringLiteral(argument) || ts.isNoSubstitutionTemplateLiteral(argument)) ? argument.text : "<computed>");
    }
    if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) && ts.isStringLiteral(node.argument.literal)) found.push(node.argument.literal.text);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

it("imports only the storefront, lifecycle and registry entries and its own directory (N1)", () => {
  const files = readdirSync(directory, { withFileTypes: true }).map((entry) => {
    expect(entry.isFile(), `${entry.name} is a file, not a subdirectory`).toBe(true);
    return entry.name;
  }).sort();
  expect(files).toContain("index.ts");
  const refused = files.flatMap((file) => specifiers(file, readFileSync(join(directory, file), "utf8"))
    .filter((specifier) => !ADMITTED.test(specifier)).map((specifier) => `${file}: ${specifier}`));
  expect(refused).toEqual([]);
});

it("refuses every other specifier form", () => {
  const probe = [
    "import { a } from \"../anchor.js\";",
    "import type { B } from \"../../kernel/index.js\";",
    "import { readFileSync } from \"node:fs\";",
    "import { z } from \"zod\";",
    "export * from \"../../lifecycle/storefrontVerdict.js\";",
    "export * from \"../../storefront-registry/definition.js\";",
    "const c = await import(\"./x.js\");",
    "const d = await import(name);",
    "type E = import(\"../bindings.js\").X;",
    "import { f } from \"../index.js\";",
    "import { g } from \"../../lifecycle/index.js\";",
    "import { registry } from \"../../storefront-registry/index.js\";",
    "import { h } from \"./contracts.js\";",
  ].join("\n");
  expect(specifiers("probe.ts", probe).filter((specifier) => !ADMITTED.test(specifier))).toEqual([
    "../anchor.js", "../../kernel/index.js", "node:fs", "zod", "../../lifecycle/storefrontVerdict.js", "../../storefront-registry/definition.js", "<computed>", "../bindings.js",
  ]);
});

/** Includes the browser-shareable parent entry as well as the testing entry. */
function storefrontFiles(path: string): string[] {
  return readdirSync(path, { withFileTypes: true }).flatMap(entry => entry.isDirectory()
    ? storefrontFiles(join(path, entry.name)) : [join(path, entry.name)]);
}

function ambientReads(fileName: string, text: string): string[] {
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node) && ["Date", "performance", "process"].includes(node.text)) found.push(node.text);
    if (ts.isMetaProperty(node)) found.push(node.getText());
    if (ts.isPropertyAccessExpression(node) && node.expression.getText() === "Math" && node.name.text === "random") found.push("Math.random");
    if (ts.isElementAccessExpression(node) && node.expression.getText() === "Math") found.push(node.getText());
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile(fileName, text, ts.ScriptTarget.ES2022, true));
  return found;
}

it("keeps environment and wall-clock reads out of every storefront source module", () => {
  const root = fileURLToPath(new URL("../../../src/storefront/", import.meta.url));
  expect(storefrontFiles(root).flatMap(path => ambientReads(path, readFileSync(path, "utf8")).map(read => `${path}: ${read}`))).toEqual([]);
  expect(ambientReads("probe.ts", "Date.now(); new Date(); performance.now(); process['env'].X; import.meta['env']; Math.random(); Math['random']();"))
    .toEqual(["Date", "Date", "performance", "process", "import.meta", "Math.random", "Math['random']"]);
});
