import { fileURLToPath } from "node:url";
import ts from "typescript";
import { expect, it } from "vitest";

/**
 * The one list of the storefront test-support entry's export names. A later
 * change that adds a name extends this constant; a released name is never
 * removed from it.
 */
const STOREFRONT_TESTING_EXPORTS = {
  StorefrontScenario: "type",
  StorefrontAdapter: "type",
  StorefrontCommandMatcher: "type",
  StorefrontObserver: "type",
  PageHandle: "type",
  createPageHandle: "value",
  serializeStorefrontVerdict: "value",
  storefrontScenarios: "value",
  runStorefrontScenario: "value",
  createPostgresStorefrontObserver: "value",
  readPostgresStorefrontPurchase: "value",
  readPostgresStorefrontRenewal: "value",
  hasStorefrontPurchaseEvidence: "value",
  AgePostgresSubjectOptions: "type",
  AgePostgresSubjectResult: "type",
  agePostgresSubjectRecords: "value",
  createFixtureBindings: "value",
  storefrontFixtureStates: "value",
  StorefrontFixtureState: "type",
  StorefrontFlowDescriptor: "type",
  StorefrontFlowReadiness: "type",
  purchaseContinuationFlow: "value",
  evaluateStorefrontFlow: "value",
  StorefrontExpectedOffer: "type",
  StorefrontDocumentInput: "type",
  StorefrontDocumentFinding: "type",
  StorefrontDocumentCheckResult: "type",
  checkStorefrontProductDocument: "value",
} as const satisfies Record<string, "type" | "value">;

const entryFile = fileURLToPath(new URL("../../../src/storefront/testing/index.ts", import.meta.url));
const names = (kind?: "type" | "value") =>
  (Object.keys(STOREFRONT_TESTING_EXPORTS) as Array<keyof typeof STOREFRONT_TESTING_EXPORTS>)
    .filter((name) => kind === undefined || STOREFRONT_TESTING_EXPORTS[name] === kind).sort();

function entryExports() {
  const program = ts.createProgram([entryFile], {
    strict: true, noEmit: true, target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext, types: [],
  });
  const checker = program.getTypeChecker();
  const module = checker.getSymbolAtLocation(program.getSourceFile(entryFile)!);
  expect(module, "the testing entry is a module").toBeDefined();
  return { checker, exports: checker.getExportsOfModule(module!) };
}

it("exports exactly the listed names (E1)", () => {
  expect(entryExports().exports.map((symbol) => symbol.getName()).sort()).toEqual(names());
});

it("tags every name experimental", () => {
  const { checker, exports } = entryExports();
  for (const symbol of exports) {
    const resolved = symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
    const declarations = resolved.getDeclarations() ?? [];
    expect(declarations.some((declaration) => ts.getJSDocTags(declaration).some((tag) => tag.tagName.text === "experimental")), symbol.getName()).toBe(true);
  }
});

it("exposes runtime values only for the listed values", async () => {
  const entry = await import("../../../src/storefront/testing/index.js");
  expect(Object.keys(entry).sort()).toEqual(names("value"));
  const data = ["storefrontScenarios", "storefrontFixtureStates", "purchaseContinuationFlow"];
  for (const name of names("value")) expect(typeof entry[name]).toBe(data.includes(name) ? "object" : "function");
});
