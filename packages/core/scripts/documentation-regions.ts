import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";

import {
  catalogueRecipeLinks,
  codeCharacters,
  codeLiteral,
  collectRefusalTypes,
  providerSpecificKeys,
  readCliCodes,
  readCompatibilityPolicies,
  readStaticStringConstant,
  renderCatalogueRefusals,
  sourceFiles,
  type RefusalType,
} from "./documentation-ast-scan.ts";
import {
  assertGuideLinks,
  assertGuidePage,
  assertGuideTitle,
  assertReaderLanguage,
  pinGuideReleaseLinks,
  readGuideAllowList,
  type Fence,
} from "./documentation-guide-content.ts";
import {
  assert,
  guideDirectory,
  markdownFiles,
  readJson,
  scriptsForPage,
  type SurfaceContract,
} from "./documentation-hygiene.ts";
import {
  renderExportsTable,
  renderMaturityTable,
  renderSymbolMaturity,
} from "./documentation-maturity.ts";
import { readManagedSqlRefusals, renderManagedSqlRefusals } from "./documentation-managed-sql-refusals.ts";
import {
  markdownTable,
  publishedPackages,
  readCoreVersion,
  renderSqlInventory,
  repositoryLink,
} from "./documentation-sql-inventory.ts";

// Reader guide, generated regions, and instruction-file planning.
// Governing document: docs/platform/DOCUMENTATION.md, "Reader guide contract".

function reportLabel(repositoryRoot: string, packageName: string, report: string): string {
  const gates = readJson<{ packageSurface: Record<string, SurfaceContract> }>(repositoryRoot, `packages/${packageName}/release-gates.json`);
  const subpaths = Object.entries(gates.packageSurface).filter(([, contract]) => `packages/${packageName}/${contract.snapshot}` === report)
    .map(([subpath]) => `\`${subpath}\``).sort();
  return subpaths.length ? subpaths.join(", ") : report.split("/").at(-1)!;
}

export function assertCatalogueRecipeReachability(rendered: string, repositoryRoot: string, violations: string[]): void {
  const links = catalogueRecipeLinks(repositoryRoot);
  if (!links.size) return;
  const guide = readFileSync(join(repositoryRoot, "packages/core/docs/guide/how-to/extend/catalogue-extension.md"), "utf8");
  const anchors = new Set([...guide.matchAll(/^## (.+)$/gm)].map(match => match[1]!.toLowerCase().replace(/[^a-z0-9 -]/g, "").replace(/ /g, "-")));
  for (const [code, recipe] of links) {
    if (!anchors.has(recipe.split("#")[1]!)) violations.push(`catalogue recipe missing anchor: ${recipe}`);
    if (!rendered.includes(`[${codeLiteral(code)}](${recipe})`)) violations.push(`catalogue code missing recipe link: ${code}`);
  }
  for (const match of rendered.matchAll(/\[(`[^`]+`)\]\((\.\.\/how-to\/extend\/catalogue-extension\.md#[^)]+)\)/g)) {
    if (links.get(match[1]!.slice(1, -1)) !== match[2]) violations.push(`catalogue recipe link has no matching owner code: ${match[1]}`);
  }
}

/** Independent inventory-to-render check: byte freshness alone cannot catch a lossy renderer. */
export function assertRefusalCodeReachability(rendered: string, repositoryRoot: string, violations: string[], label = "refusal-codes"): void {
  const codes = new Set([...collectRefusalTypes(repositoryRoot).flatMap((type) => type.codes ?? []), ...readCliCodes(repositoryRoot)]);
  // Codes must be table cell contents, not an incidental mention in a link or explanatory prose.
  const decoded = Object.fromEntries(Object.entries(codeCharacters).map(([character, entity]) => [entity, character]));
  const visible = new Set(rendered.split("\n").filter((line) => line.startsWith("|"))
    .flatMap((line) => [...line.slice(line.lastIndexOf("|", line.length - 2) + 1, line.lastIndexOf("|")).matchAll(/`([^`]+)`|<code>(.*?)<\/code>/g)]
      .map((match) => match[1] ?? match[2]!.replace(/&(?:amp|lt|gt|#124|#10|#13|#96);/g, (entity) => decoded[entity]!))));
  assertCatalogueRecipeReachability(rendered, repositoryRoot, violations);
  const missing = [...codes].filter((code) => !visible.has(code)).sort();
  if (missing.length) violations.push(`${label}: refusal-codes is missing reachable codes: ${missing.join(", ")}`);
}

/** The generators. Each reads the file that already owns the fact; none keeps a second copy. */
export function renderGeneratedRegion(name: string, repositoryRoot: string, coreVersion = readCoreVersion(repositoryRoot)): string | undefined {
  if (name.startsWith("sql:")) return renderSqlInventory(name, repositoryRoot, coreVersion);
  const link = (path: string, label = path) => repositoryLink(coreVersion, path, label);
  const pkg = /^exports:([a-z]+)$/.exec(name)?.[1];
  if (pkg) return renderExportsTable(pkg, repositoryRoot, link);
  if (name === "cli:openlup" || name === "cli:openlup-context") {
    // Read static help via the compiler API: no build prerequisite, imports, application loading or
    // child startup. The context bin delegates to agent-context-cli, whose usage constant owns help.
    const path = name === "cli:openlup" ? "packages/platform/src/lifecycle/openlup.mjs" : "packages/core/src/agent-context-cli.ts";
    const constant = name === "cli:openlup" ? "help" : "usage";
    return `\`\`\`text\n${readStaticStringConstant(repositoryRoot, path, constant).trimEnd()}\n\`\`\`\n`;
  }
  if (name === "versioning") {
    const rows = publishedPackages.flatMap((packageName) => {
      const gates = readJson<{ packageRelease?: Record<string, string>; compatibilityPolicies?: Record<string, string> }>(repositoryRoot, `packages/${packageName}/release-gates.json`);
      return (["packageRelease", "compatibilityPolicies"] as const).flatMap((section) => {
        const fields = Object.entries(gates[section] ?? {}).sort(([left], [right]) => left.localeCompare(right));
        return fields.length ? fields.map(([key, value]) => [`\`@openlup/${packageName}\``, section, key, value]) : [[`\`@openlup/${packageName}\``, section, "none", "not declared"]];
      });
    });
    return `${markdownTable(["Package", "Section", "Field", "Value"], rows)}\n${link(".github/VERSIONING_AND_EOL.md", "Versioning and end-of-life policy")}\n`;
  }
  if (name === "compatibility-policies") {
    // Read the validator's mapping, not a second list inferred from today's exports.
    const path = "packages/core/scripts/public-api-config.ts";
    const rows = readCompatibilityPolicies(repositoryRoot, path);
    return `${markdownTable(["Maturity", "Compatibility policy"], rows)}\n${link(path, "Compatibility policy mapping")}\n`;
  }
  if (name === "refusal-codes-managed-sql") return renderManagedSqlRefusals(readManagedSqlRefusals(repositoryRoot));
  if (name === "refusal-codes" || name === "refusal-codes-open") {
    const types = collectRefusalTypes(repositoryRoot);
    if (name === "refusal-codes-open") {
      return markdownTable(["Package", "Type", "Report", "Open because"], types.filter((type) => type.reason !== undefined)
        .map((type) => [`\`@openlup/${type.packageName}\``, `\`${type.typeName}\``, link(type.report, reportLabel(repositoryRoot, type.packageName, type.report)), type.reason!]));
    }
    const groups = new Map<string, { type: RefusalType; reports: string[] }>();
    for (const type of types.filter((type) => type.codes !== undefined)) {
      const key = JSON.stringify([type.packageName, type.typeName, type.codes]);
      const group = groups.get(key);
      if (group) group.reports.push(type.report);
      else groups.set(key, { type, reports: [type.report] });
    }
    const recipes = catalogueRecipeLinks(repositoryRoot);
    const linkedCode = (code: string): string => recipes.has(code) ? `[${codeLiteral(code)}](${recipes.get(code)})` : codeLiteral(code);
    const rows = [...groups.values()].map(({ type, reports }) => [`\`@openlup/${type.packageName}\``, `\`${type.typeName}\``,
      [...new Set(reports)].sort().map((report) => link(report, reportLabel(repositoryRoot, type.packageName, report))).join(", "), type.codes!.map(linkedCode).join(", ")]);
    if (recipes.size) rows.push(["`@openlup/platform`", "`CatalogConformanceCode`", link("packages/platform/src/catalog/catalogConformance.ts", "catalogue rule record"), [...recipes.keys()].sort().map(linkedCode).join(", ")]);
    const cliPath = "packages/platform/src/lifecycle/openlup.mjs";
    const cliCodes = readCliCodes(repositoryRoot);
    if (cliCodes.length) rows.push(["`@openlup/platform`", "`openlup`", link(cliPath, "command line"), cliCodes.map(codeLiteral).join(", ")]);
    return markdownTable(["Package", "Type", "Reports", "Codes"], rows.sort((left, right) => left[0]!.localeCompare(right[0]!) || left[1]!.localeCompare(right[1]!) || left[3]!.localeCompare(right[3]!)))
      + renderCatalogueRefusals(repositoryRoot);
  }
  const maturity = /^maturity:([a-z]+)$/.exec(name)?.[1];
  if (maturity) return renderMaturityTable(maturity, repositoryRoot, link);
  const symbolMaturity = /^maturity-symbols:([a-z]+)$/.exec(name)?.[1];
  if (symbolMaturity) {
    if (!(publishedPackages as readonly string[]).includes(symbolMaturity)) return undefined;
    return renderSymbolMaturity(symbolMaturity, repositoryRoot, link);
  }
  if (name === "configuration-keys") {
    const config = readJson<{ variables: Array<{ name: string; owner: string; category: string; requiredIn: string[]; secret: boolean }> }>(repositoryRoot, "config/environment-variables.json");
    const words = new Set(readdirSync(join(repositoryRoot, "packages")).flatMap((packageName) => sourceFiles(join(repositoryRoot, "packages", packageName, "src")))
      .flatMap((path) => readFileSync(path, "utf8").match(/\b[A-Za-z_][A-Za-z0-9_]*\b/g) ?? []));
    const read = config.variables.filter((variable) => words.has(variable.name));
    const omitted = providerSpecificKeys(repositoryRoot, read.map((variable) => variable.name));
    const rows = read.filter((variable) => !omitted.has(variable.name)).sort((left, right) => left.name.localeCompare(right.name)).map((variable) =>
      [`\`${variable.name}\``, variable.owner, variable.category, [...variable.requiredIn].sort().join(", ") || "none", variable.secret ? "yes" : "no"]);
    return `${markdownTable(["Name", "Owner", "Category", "Required in", "Secret"], rows)}\n${omitted.size} package-read keys omitted because their names are provider-specific. Complete list: ${link("config/environment-variables.json", "configuration keys")} and ${link("packages/platform/api/", "platform API reports")}.\n`;
  }
  return undefined;
}

/** Replaces each `<!-- generated:<name> -->` region with its generator's output, or reports a stale one. */
export function syncGeneratedRegions(source: string, label: string, repositoryRoot: string, write: boolean, violations: string[], coreVersion?: string): string {
  const opened = [...source.matchAll(/<!-- generated:([a-z0-9:-]+) -->/g)].length;
  let closed = 0;
  const result = source.replace(/<!-- generated:([a-z0-9:-]+) -->\n([\s\S]*?)<!-- \/generated:\1 -->/g, (region, name: string, body: string) => {
    closed++;
    const expected = renderGeneratedRegion(name, repositoryRoot, coreVersion);
    if (expected === undefined) {
      violations.push(`${label}: unknown generated region ${name}`);
      return region;
    }
    if (name === "refusal-codes") {
      // Check the renderer independently of byte freshness, including during --write.
      assertRefusalCodeReachability(expected, repositoryRoot, violations, label);
      if (!write && body !== expected) assertRefusalCodeReachability(body, repositoryRoot, violations, label);
    }
    if (body === expected) return region;
    if (!write) violations.push(`${label}: generated region ${name} is stale; run docs:check -- --write`);
    return `<!-- generated:${name} -->\n${expected}<!-- /generated:${name} -->`;
  });
  if (opened !== closed) violations.push(`${label}: a generated region is not closed by its matching <!-- /generated:<name> --> marker`);
  return result;
}

export function syncPackageRegions(packageRoot: string, repositoryRoot: string | undefined, write: boolean, violations: string[]): void {
  if (!repositoryRoot) return;
  for (const file of ["README.md", "AGENTS.md"]) {
    const path = join(packageRoot, file);
    if (!existsSync(path)) continue;
    const original = readFileSync(path, "utf8");
    const source = syncGeneratedRegions(original, file, repositoryRoot, write, violations);
    if (write && source !== original) writeFileSync(path, source);
  }
}

/**
 * Plans guide regeneration and release-link pins without writing. Paths are absolute;
 * pending files overlay the checkout so callers can include pages not yet written.
 * Only files whose contents change are returned, alongside malformed-region violations.
 */
export function planGuideUpdates(repositoryRoot: string, packageRoot: string, version: string, pendingFiles: ReadonlyMap<string, string> = new Map()): { writes: Array<[string, string]>; violations: string[] } {
  repositoryRoot = resolve(repositoryRoot);
  packageRoot = resolve(packageRoot);
  const guideRoot = join(packageRoot, guideDirectory);
  const sources = new Map(existsSync(guideRoot) ? markdownFiles(guideRoot).map((file) => [file, readFileSync(file, "utf8")] as const) : []);
  for (const [file, source] of pendingFiles) {
    if (file.startsWith(`${guideRoot}${sep}`) && file.endsWith(".md")) sources.set(file, source);
  }
  const writes: Array<[string, string]> = [], violations: string[] = [];
  for (const file of [...sources.keys()].sort()) {
    const original = sources.get(file)!;
    const label = relative(packageRoot, file).split(sep).join("/");
    // Generated links use the target version, so a release's regions point at its own tag.
    const source = pinGuideReleaseLinks(syncGeneratedRegions(original, label, repositoryRoot, true, violations, version), version);
    if (source !== original) writes.push([file, source]);
  }
  return { writes, violations };
}

/** Plan package entry points separately so guide-only regeneration keeps its existing scope. */
export function planPackageDocumentationUpdates(repositoryRoot: string, version: string): Array<[string, string]> {
  const config = readJson<{ packages: Array<{ directory: string; publish: boolean }> }>(repositoryRoot, "config/openlup-packages.json");
  const writes: Array<[string, string]> = [], violations: string[] = [];
  for (const { directory } of config.packages.filter(({ publish }) => publish)) {
    for (const file of ["AGENTS.md", "README.md"]) {
      const path = resolve(repositoryRoot, directory, file);
      if (!existsSync(path)) continue;
      const original = readFileSync(path, "utf8");
      const source = syncGeneratedRegions(original, `${directory}/${file}`, repositoryRoot, true, violations, version)
        .replace(/(https:\/\/github\.com\/openlup\/openlup\/(?:blob|tree)\/openlup-[a-z0-9-]+-v)[0-9A-Za-z.+-]+\//g, (_match, prefix: string) => `${prefix}${version}/`);
      if (source !== original) writes.push([path, source]);
    }
  }
  assert(violations.length === 0, `package documentation planning violations:\n${violations.join("\n")}`);
  return writes;
}

/**
 * Checks (and with `write`, regenerates) the guide under `docs/guide/`. Returns its Markdown files
 * so the package-wide rules and the fence compiler read the same pages.
 */
export function assertGuideContract(
  packageRoot: string,
  repositoryRoot: string | undefined,
  write: boolean,
  violations: string[],
  packageChecks?: { packed: ReadonlySet<string>; scripts?: Record<string, string>; starterScripts?: Record<string, string>; fences: Map<string, Fence[]> },
): string[] {
  const guideRoot = join(packageRoot, guideDirectory);
  if (!existsSync(guideRoot)) return [];
  const files = markdownFiles(guideRoot).sort();
  if (!repositoryRoot) {
    violations.push(`${guideDirectory}: the guide is checked against the repository; no repository root was found`);
    return files;
  }
  const version = (JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8")) as { version?: string }).version;
  const tag = `openlup-core-v${version ?? ""}`;
  const allowed = readGuideAllowList(repositoryRoot, violations);
  const planned = write ? planGuideUpdates(repositoryRoot, packageRoot, version ?? "") : { writes: [], violations: [] };
  violations.push(...planned.violations);
  const updates = new Map(planned.writes);
  for (const file of files) {
    const label = relative(packageRoot, file).split(sep).join("/");
    const original = readFileSync(file, "utf8");
    const source = updates.get(resolve(file)) ?? original;
    if (write && source !== original) writeFileSync(file, source);
    const syncRegions = (markdown: string) => write ? markdown : syncGeneratedRegions(markdown, label, repositoryRoot, false, violations, version);
    if (packageChecks) {
      const { packed, scripts, starterScripts, fences } = packageChecks;
      fences.set(file, assertGuidePage({
        packageRoot, file, label, source, packed, scripts: scriptsForPage(label, scripts, starterScripts),
        repositoryRoot, guideRoot, tag, allowed, syncRegions,
      }, violations));
      continue;
    }
    const checkedSource = syncRegions(source);
    assertGuideTitle(label, checkedSource, violations);
    assertGuideLinks(guideRoot, file, label, checkedSource, repositoryRoot, tag, violations);
    assertReaderLanguage(label, checkedSource, allowed, violations);
  }
  return files;
}
