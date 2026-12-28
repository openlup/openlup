import { existsSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  assertCompiledFences,
  catalogueRecipeLinks,
  listOpenRefusalTypes,
  providerSpecificKeys,
  refusalTypeSuffixes,
} from "./documentation-ast-scan.ts";
import {
  assertGuideLinks,
  assertPackageMarkdown,
  assertPublishableReadmeContent,
  assertReaderLanguage,
  readGuideAllowList,
  README_MAX_BYTES,
  type Fence,
} from "./documentation-guide-content.ts";
import {
  agentsFileCap,
  assert,
  assertAgentGuide,
  assertAgentsFileSize,
  assertGeneratedOutputIgnores,
  assertSingleUnreleasedSection,
  assertSurfaceTable,
  codeExports,
  detectRepositoryRoot,
  guideDirectory,
  markdownFiles,
  readmeExamplePath,
  scriptsForPage,
  wiringExamplePath,
  type SurfaceContract,
} from "./documentation-hygiene.ts";
import { declaredSymbolMaturities, type SymbolMaturityRead } from "./documentation-maturity.ts";
import {
  assertCatalogueRecipeReachability,
  assertGuideContract,
  assertRefusalCodeReachability,
  planGuideUpdates,
  planPackageDocumentationUpdates,
  renderGeneratedRegion,
  syncGeneratedRegions,
  syncPackageRegions,
} from "./documentation-regions.ts";
import { packDryRun } from "./release-npm-checks.ts";

export {
  agentsFileCap,
  assertAgentGuide,
  assertAgentsFileSize,
  assertCatalogueRecipeReachability,
  assertCompiledFences,
  assertGuideContract,
  assertPublishableReadmeContent,
  assertRefusalCodeReachability,
  catalogueRecipeLinks,
  declaredSymbolMaturities,
  detectRepositoryRoot,
  listOpenRefusalTypes,
  planGuideUpdates,
  planPackageDocumentationUpdates,
  providerSpecificKeys,
  README_MAX_BYTES,
  refusalTypeSuffixes,
  renderGeneratedRegion,
  syncGeneratedRegions,
  type SymbolMaturityRead,
};

const defaultPackageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const retiredPackageScope = "veli";
const packageHygieneFiles = [
  "AGENTS.md",
  "README.md",
  "CHANGELOG.md",
  "CONTRIBUTING.md",
  "MAINTAINERS.md",
  "SECURITY.md",
  "docs/SPLIT_AND_UPGRADE.md",
  ".github/pull_request_template.md",
  ".github/ISSUE_TEMPLATE/bug_report.yml",
  ".github/ISSUE_TEMPLATE/documentation_problem.yml",
  ".github/ISSUE_TEMPLATE/feature_request.yml",
];
const forbiddenPublicRootReferences = [
  [new RegExp(`@${retiredPackageScope}-commerce/core\\b`, "i"), "retired package identity"],
  [/\bVelipet\b/i, "downstream product reference"],
];

function assertPackageHygiene(packageRoot: string, violations: string[]): void {
  for (const relativePath of packageHygieneFiles) {
    const file = join(packageRoot, relativePath);
    if (!existsSync(file)) continue;
    const source = readFileSync(file, "utf8");
    for (const [pattern, description] of forbiddenPublicRootReferences) {
      if ((pattern as RegExp).test(source)) violations.push(`${relativePath}: ${description}`);
    }
  }
}

function checkRequiredReadme(packageRoot: string, packed: ReadonlySet<string>, violations: string[]): string {
  if (!packed.has("README.md")) violations.push("README.md: must be included in npm pack output");
  const readmePath = join(packageRoot, "README.md");
  if (!existsSync(readmePath)) {
    violations.push("README.md: missing package README.md");
    return "";
  }
  const source = readFileSync(readmePath, "utf8");
  if (source.trim().length === 0) violations.push("README.md: must not be empty");
  assertPublishableReadmeContent("README.md", source, violations);
  return source;
}

export function assertDocumentationContract(
  packageRoot = defaultPackageRoot,
  // The packed file list; by default a real `npm pack --dry-run`.
  packedFiles: () => string[] = () => (packDryRun(packageRoot).files ?? []).map((file) => file.path),
  // The monorepo root that guide links and generated regions read; absent in an extracted root.
  options: { repositoryRoot?: string; write?: boolean } = { repositoryRoot: detectRepositoryRoot(packageRoot) },
): void {
  const manifest = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8")) as {
    scripts?: Record<string, string>;
    exports?: Record<string, unknown>;
    repository?: unknown;
    bugs?: unknown;
    homepage?: unknown;
  };
  const gates = JSON.parse(readFileSync(join(packageRoot, "release-gates.json"), "utf8")) as {
    kind?: unknown;
    packageSurface?: Record<string, SurfaceContract>;
  };
  const violations: string[] = [];
  const packed = new Set(packedFiles());
  syncPackageRegions(packageRoot, options.repositoryRoot, options.write === true, violations);
  const starterManifest = options.repositoryRoot && join(options.repositoryRoot, "examples/neutral-store/package.json");
  const starterScripts = starterManifest && existsSync(starterManifest)
    ? (JSON.parse(readFileSync(starterManifest, "utf8")) as { scripts?: Record<string, string> }).scripts
    : undefined;
  const fences = new Map<string, Fence[]>();
  const guideFiles = assertGuideContract(packageRoot, options.repositoryRoot, options.write === true, violations, {
    packed, scripts: manifest.scripts, starterScripts, fences,
  });

  for (const file of markdownFiles(packageRoot)) {
    if (fences.has(file)) continue;
    const source = readFileSync(file, "utf8");
    const label = relative(packageRoot, file).split(sep).join("/");
    assertPackageMarkdown({
      packageRoot, file, label, source, packed, scripts: scriptsForPage(label, manifest.scripts, starterScripts),
    }, guideFiles.includes(file), violations);
  }

  const exports = codeExports(manifest.exports);
  const surface = gates.packageSurface ?? {};
  assertSurfaceTable(packageRoot, "README.md", "Package Surface Maturity", true, exports, surface, violations);
  const readmeSource = checkRequiredReadme(packageRoot, packed, violations);
  // The README's opening import example is the smoke file that typecheck:smoke compiles.
  const readmeExample = readmeSource.match(/```ts\n(?<code>[\s\S]*?)```/)?.groups?.code;
  const readmeExampleFile = join(packageRoot, readmeExamplePath);
  if (!existsSync(readmeExampleFile) || readmeExample !== readFileSync(readmeExampleFile, "utf8")) {
    violations.push(`README.md: first TypeScript example differs from ${readmeExamplePath}`);
  }
  assertAgentGuide(packageRoot, gates.kind, exports, surface, packed, violations);
  assertSingleUnreleasedSection(packageRoot, violations);
  assertPackageHygiene(packageRoot, violations);
  assertGeneratedOutputIgnores(packageRoot, violations);
  assertAgentsFileSize(packageRoot, "AGENTS.md", violations);
  if (options.repositoryRoot) assertAgentsFileSize(options.repositoryRoot, "AGENTS.md", violations, "repository AGENTS.md");
  assertCompiledFences(packageRoot, [join(packageRoot, "README.md"), join(packageRoot, "AGENTS.md"), ...guideFiles], violations, [readmeExamplePath, wiringExamplePath], fences);

  assert(violations.length === 0, `documentation contract violations:\n${violations.join("\n")}`);
  console.log("extracted-root documentation contract ok");
}

/** The documentation contract of a package other than core: agent guide, size cap, compiled fences and regions. */
export function assertPackageDocumentation(packageRoot: string, exampleSource: string | null, packedFiles?: () => string[], options: { write?: boolean } = {}): void {
  const manifest = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8"));
  const gates = JSON.parse(readFileSync(join(packageRoot, "release-gates.json"), "utf8"));
  const packed = new Set(packedFiles ? packedFiles() : (packDryRun(packageRoot).files ?? []).map((file) => file.path));
  const violations: string[] = [];
  syncPackageRegions(packageRoot, detectRepositoryRoot(packageRoot), options.write === true, violations);
  assertAgentGuide(packageRoot, gates.kind, codeExports(manifest.exports), gates.packageSurface, packed, violations, exampleSource);
  assertAgentsFileSize(packageRoot, "AGENTS.md", violations);
  checkRequiredReadme(packageRoot, packed, violations);
  assertCompiledFences(packageRoot, [join(packageRoot, "README.md"), join(packageRoot, "AGENTS.md")], violations, exampleSource ? [exampleSource] : []);
  assert(violations.length === 0, `documentation contract violations:\n${violations.join("\n")}`);
  console.log(`package documentation contract ok (${relative(resolve(packageRoot, ".."), packageRoot) || packageRoot})`);
}

const invokedPath = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : undefined;
if (invokedPath === import.meta.url) {
  const args = process.argv.slice(2);
  if (args.length === 0) assertDocumentationContract();
  else if (args.length === 1 && args[0] === "--write") {
    assertDocumentationContract(defaultPackageRoot, undefined, { repositoryRoot: detectRepositoryRoot(defaultPackageRoot), write: true });
  } else if ((args.length === 2 || args.length === 3) && args[0] === "--plan-guide") {
    // The root release tools run this helper from the candidate repository root.
    const repositoryRoot = resolve(args[2] ?? process.cwd()), packageRoot = join(repositoryRoot, "packages/core");
    const guideRoot = join(packageRoot, guideDirectory), version = args[1]!;
    const input: unknown = JSON.parse(readFileSync(0, "utf8"));
    assert(input !== null && typeof input === "object" && !Array.isArray(input), "pending guide files must be a JSON object of paths and contents");
    const pending = new Map<string, string>();
    for (const [path, source] of Object.entries(input)) {
      const file = resolve(packageRoot, path);
      assert(file.startsWith(`${guideRoot}${sep}`) && file.endsWith(".md") && typeof source === "string", `invalid pending guide file ${path}`);
      pending.set(file, source);
    }
    const planned = planGuideUpdates(repositoryRoot, packageRoot, version, pending);
    planned.writes.push(...planPackageDocumentationUpdates(repositoryRoot, version));
    const updates = new Map(planned.writes), pageViolations: Record<string, string[]> = {};
    if (pending.size > 0) {
      const allowed = readGuideAllowList(repositoryRoot, planned.violations);
      for (const [file, original] of pending) {
        const source = updates.get(file) ?? original, violations: string[] = [];
        const label = relative(packageRoot, file).split(sep).join("/");
        assertReaderLanguage(label, source, allowed, violations);
        assertGuideLinks(guideRoot, file, label, source, repositoryRoot, `openlup-core-v${version}`, violations);
        pageViolations[file] = violations;
      }
    }
    console.log(JSON.stringify({ ...planned, pageViolations }));
  } else if (args.length === 2 && args[0] === "--check-guide") {
    const packageRoot = resolve(args[1]!), violations: string[] = [];
    assertGuideContract(packageRoot, resolve(packageRoot, "../.."), false, violations);
    assert(violations.length === 0, `guide contract violations:\n${violations.join("\n")}`);
    console.log("guide contract ok");
  } else if (args[0] === "--package" && args[1] && !args[1].startsWith("-")
    && args.length >= 2 && args.length <= 4
    && (args.length === 2 || (args.length === 3 && (args[2] === "--write" || !args[2]!.startsWith("-")))
      || (args.length === 4 && !args[2]!.startsWith("-") && args[3] === "--write"))) {
    const write = args.at(-1) === "--write";
    assertPackageDocumentation(resolve(args[1]), args[2] && args[2] !== "--write" ? args[2] : null, undefined, { write });
  } else if (args.length === 3 && args[0] === "--agent-guide" && args.slice(1).every((arg) => !arg.startsWith("-"))) {
    // Root source tooling can check another package without importing its helpers.
    const packageRoot = resolve(args[1]);
    const manifest = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8"));
    const gates = JSON.parse(readFileSync(join(packageRoot, "release-gates.json"), "utf8"));
    const packed = new Set((packDryRun(packageRoot).files ?? []).map(file => file.path));
    const violations: string[] = [];
    assertAgentGuide(packageRoot, gates.kind, codeExports(manifest.exports), gates.packageSurface, packed, violations, args[2]);
    assert(violations.length === 0, `agent guide contract violations:\n${violations.join("\n")}`);
  } else throw new Error("Usage: documentation-contract.ts [--write | --plan-guide <version> [<repository-root>] | --check-guide <package-root> | --agent-guide <package-root> <example-source> | --package <package-root> [<example-source>] [--write]]");
}
