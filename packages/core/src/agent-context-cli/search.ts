// Opt-in development tool search engine for installed @openlup/* packages.
// Kernel exports never import this file.
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  collectExportedSymbols,
  declaredSymbolMaturity,
  stripDeclarationComments,
  type SymbolMaturity,
} from "./declarations.js";
import {
  GUIDE_FILE_BYTES,
  isContainedRegularFile,
  readSortedEntries,
  readText,
  selectedPackages,
  type InstalledPackage,
} from "./packages.js";

export type ScanSummary = { scope: "declarations" | "application" | "package-source"; packageName?: string; scannedFiles: number; fileLimit: number; limitReached: boolean };
type ScanResult = { hits: Hit[]; summary?: ScanSummary };
// maturity and deprecated appear only on an export hit for a symbol whose declaration was found inside the package.
export type Hit = { title: string; file: string; start: number; end: number; owner?: string; packageName: string; score: number; reason: string; maturity?: SymbolMaturity; deprecated?: true };
export type SearchContextOptions = {
  limit?: number;
  scanLimits?: {
    declarations?: number;
    application?: number;
    packageSource?: number;
  };
};

const ignoredWords = new Set(["a", "an", "and", "are", "by", "do", "for", "from", "how", "in", "is", "of", "on", "or", "the", "to", "with", "czy", "dla", "gdzie", "i", "jak", "jest", "na", "oraz", "po", "przez", "się", "w", "z"]);
const codeExtensions = new Set([".ts", ".tsx", ".js", ".jsx", ".mts", ".cts", ".mjs", ".cjs"]);
const skippedDirectories = new Set(["node_modules", ".git", ".next", ".turbo", "coverage", "dist", "build", ".cache"]);
const guideEntryLimit = 400;
const packageFileLimit = 2000;
const applicationFileLimit = 2500;
export const DEFAULT_HIT_LIMIT = 8;
export const MAX_HIT_LIMIT = 50;
const apiReportHeading = /^`?packages\/[^/]+\/api\/[^/]+\.api\.md`?$/u;

export function resolveHitLimit(limit: number | undefined): number {
  if (limit === undefined) return DEFAULT_HIT_LIMIT;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_HIT_LIMIT) {
    throw new Error(`Limit must be an integer between 1 and ${MAX_HIT_LIMIT}`);
  }
  return limit;
}

function resolveScanLimit(limit: number | undefined, fallback: number): number {
  if (limit === undefined) return fallback;
  if (!Number.isSafeInteger(limit) || limit < 1) {
    throw new Error("Scan limit must be a positive integer");
  }
  return limit;
}

function tokens(value: string): string[] {
  return [...new Set((value.toLocaleLowerCase("en").match(/[\p{L}\p{N}_./@-]+/gu) ?? []).filter((part) => part.length > 1 && !ignoredWords.has(part)))];
}

function relevance(title: string, body: string, query: string, terms: string[]): number {
  const normalizedTitle = title.toLocaleLowerCase("en");
  const normalizedBody = body.toLocaleLowerCase("en");
  let matched = 0;
  let score = 0;
  for (const term of terms) {
    const inTitle = normalizedTitle.includes(term);
    const inBody = normalizedBody.includes(term);
    if (!inTitle && !inBody) continue;
    matched++;
    score += (inTitle ? 5 : 0) + (inBody ? 1 : 0);
  }
  if (!matched) return 0;
  if (terms.length > 1) score *= matched / terms.length;
  if (normalizedTitle.includes(query)) score += 7;
  else if (normalizedBody.includes(query)) score += 3;
  return score / Math.sqrt(Math.max(1, body.length / 1400));
}

function lineNumber(text: string, offset: number): number {
  let count = 1;
  for (let index = 0; index < offset; index++) if (text[index] === "\n") count++;
  return count;
}

function markdownHits(item: InstalledPackage, fileName: string, query: string, terms: string[]): Hit[] {
  const file = join(item.root, fileName);
  const content = readText(file);
  if (!content) return [];
  const lines = content.split("\n");
  const headings: { index: number; title: string }[] = [];
  let fence: string | undefined;
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!;
    const marker = line.match(/^ {0,3}(`{3,}|~{3,})/u)?.[1];
    if (fence) { if (marker?.[0] === fence[0] && marker.length >= fence.length && /^ {0,3}(?:`+|~+)\s*$/u.test(line)) fence = undefined; continue; }
    if (marker) { fence = marker; continue; }
    const heading = line.match(/^(#{1,6}) (.+)$/u);
    if (heading) headings.push({ index, title: heading[2]! });
  }
  if (!headings.length) headings.push({ index: 0, title: fileName });
  const hits: Hit[] = [];
  for (const [position, heading] of headings.entries()) {
    const endIndex = headings[position + 1]?.index ?? lines.length;
    const body = lines.slice(heading.index, endIndex).join("\n");
    const rawScore = relevance(heading.title, body, query, terms);
    const score = !query.includes(".api.md") && apiReportHeading.test(heading.title.trim()) ? rawScore * 0.25 : rawScore;
    if (score > 0) hits.push({ title: heading.title, file, start: heading.index + 1, end: endIndex, packageName: item.name, score, reason: `installed ${fileName}` });
  }
  return hits;
}

function guideFiles(item: InstalledPackage): string[] {
  // Package roots may be linked by the package manager; guide paths may not.
  for (const directory of ["docs", "docs/guide"]) {
    const path = join(item.root, directory);
    if (!existsSync(path) || !lstatSync(path).isDirectory()) return [];
  }
  const root = join(item.root, "docs/guide");
  const pending = [root];
  const files: string[] = [];
  let seen = 0;
  // Every visited entry (directory, file or link) counts toward one bound, and nothing is
  // queued beyond it, so a hostile tree cannot make the walk or its queue grow without limit.
  while (pending.length && seen < guideEntryLimit) {
    const path = pending.pop()!;
    seen++;
    const local = relative(root, path);
    if (isAbsolute(local) || local.split(sep).includes("..")) throw new Error("Guide path escapes installed docs/guide");
    const state = lstatSync(path);
    if (state.isDirectory()) {
      const names = readdirSync(path).sort().slice(0, Math.max(0, guideEntryLimit - seen - pending.length));
      for (const name of names.reverse()) {
        if (name === "." || name === ".." || /[/\\]/u.test(name)) throw new Error("Invalid installed guide path");
        pending.push(join(path, name));
      }
    } else if (state.isFile() && path.endsWith(".md") && state.size <= GUIDE_FILE_BYTES) {
      files.push(`docs/guide/${local.split(sep).join("/")}`);
    }
  }
  return files.sort();
}

function querySymbol(query: string): string | undefined {
  const trimmed = query.trim();
  const exact = /^[A-Za-z_$][A-Za-z0-9_$]*$/u.test(trimmed);
  return query.match(/\b[A-Za-z_$][A-Za-z0-9_$]{2,}\b/gu)?.find((word) =>
    (exact && word === trimmed) || /[A-Z_]/u.test(word.slice(1)));
}

function subpathMaturity(item: InstalledPackage, subpath: string): SymbolMaturity | undefined {
  const file = join(item.root, "release-gates.json");
  if (!isContainedRegularFile(item.root, realpathSync(item.root), file)) return undefined;
  try {
    const surface = (JSON.parse(readFileSync(file, "utf8")) as { packageSurface?: Record<string, { maturity?: unknown }> }).packageSurface;
    const maturity = surface && Object.hasOwn(surface, subpath) ? surface[subpath]?.maturity : undefined;
    return maturity === "stable" || maturity === "testing" || maturity === "experimental" ? maturity : undefined;
  } catch { return undefined; }
}

function declarationHits(item: InstalledPackage, query: string, fileLimit: number): ScanResult {
  const symbol = querySymbol(query);
  if (!symbol) return { hits: [] };
  const symbolPattern = new RegExp(`\\b${symbol.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}\\b`, "u");
  const root = join(item.root, "dist");
  if (!existsSync(root)) return { hits: [] };
  const hits: Hit[] = [];
  const pending = [root];
  let seen = 0;
  while (pending.length && seen < fileLimit) {
    const directory = pending.pop()!;
    const subdirs: string[] = [];
    for (const entry of readSortedEntries(directory)) {
      if (seen >= fileLimit) break;
      const path = join(directory, entry.name);
      if (entry.isDirectory()) subdirs.push(path);
      else if (entry.isFile() && path.endsWith(".d.ts")) {
        seen++;
        // A mention in a comment is prose, not a declaration occurrence.
        const lines = stripDeclarationComments(readFileSync(path, "utf8"), undefined, true).split("\n");
        for (let index = 0; index < lines.length; index++) {
          if (!symbolPattern.test(lines[index]!)) continue;
          hits.push({ title: symbol, file: path, start: index + 1, end: index + 1, packageName: item.name, score: 20, reason: "declaration occurrence; public import unverified" });
          break;
        }
      }
    }
    for (let index = subdirs.length - 1; index >= 0; index--) pending.push(subdirs[index]!);
  }
  return { hits, summary: { scope: "declarations", packageName: item.name, scannedFiles: seen, fileLimit, limitReached: seen >= fileLimit } };
}

function exportHits(item: InstalledPackage, query: string, terms: string[], rawTask: string): Hit[] {
  const parsed = JSON.parse(item.manifest) as { exports?: Record<string, unknown> };
  const hits: Hit[] = [];
  const symbol = querySymbol(rawTask);
  const exportsOffset = item.manifest.indexOf('"exports"');
  for (const [subpath, target] of Object.entries(parsed.exports ?? {})) {
    const title = subpath === "." ? item.name : `${item.name}/${subpath.slice(2)}`;
    const offset = item.manifest.indexOf(JSON.stringify(subpath), exportsOffset);
    if (offset < 0) continue;
    const line = lineNumber(item.manifest, offset);
    let matchedByName = false;
    if (terms.length <= 1 || terms.every((term) => title.toLocaleLowerCase("en").includes(term))) {
      const score = relevance(title, title, query, terms);
      if (score > 0) {
        matchedByName = true;
        hits.push({ title, file: join(item.root, "package.json"), start: line, end: line, packageName: item.name, score: score + 8, reason: "declared public export" });
      }
    }
    if (!matchedByName && symbol && target && typeof target === "object" && !Array.isArray(target)) {
      const typesTarget = (target as { types?: unknown }).types;
      if (typeof typesTarget === "string" && typesTarget.endsWith(".d.ts")) {
        const realRoot = realpathSync(item.root);
        const entrypoint = resolve(item.root, typesTarget);
        if (isContainedRegularFile(item.root, realRoot, entrypoint)) {
          const exported = collectExportedSymbols(item.root, realRoot, entrypoint);
          if (exported.has(symbol)) {
            hits.push({
              title: `${title} (${symbol})`,
              file: join(item.root, "package.json"),
              start: line,
              end: line,
              packageName: item.name,
              score: 26,
              reason: "declared public export",
              ...declaredSymbolMaturity(item.root, entrypoint, symbol, subpathMaturity(item, subpath)),
            });
          }
        }
      }
    }
  }
  return hits;
}

function applicationHits(cwd: string, query: string, terms: string[], fileLimit: number): ScanResult {
  const hits: Hit[] = [];
  const pending = [cwd];
  let seen = 0;
  while (pending.length && seen < fileLimit) {
    const directory = pending.pop()!;
    const subdirs: string[] = [];
    for (const entry of readSortedEntries(directory)) {
      if (seen >= fileLimit) break;
      if (entry.name.startsWith(".") || skippedDirectories.has(entry.name)) continue;
      const path = join(directory, entry.name);
      if (entry.isDirectory()) { subdirs.push(path); continue; }
      if (!entry.isFile() || !codeExtensions.has(entry.name.slice(entry.name.lastIndexOf(".")))) continue;
      if (lstatSync(path).size > GUIDE_FILE_BYTES) continue;
      seen++;
      const lines = readFileSync(path, "utf8").split("\n");
      for (let index = 0; index < lines.length; index++) {
        if (!lines[index]!.includes("@openlup/") && !terms.some((term) => lines[index]!.toLocaleLowerCase("en").includes(term))) continue;
        const score = relevance(basename(path), lines[index]!, query, terms);
        if (score > 0) hits.push({ title: relative(cwd, path), file: path, start: index + 1, end: index + 1, packageName: "application", score, reason: "local application source" });
      }
    }
    for (let index = subdirs.length - 1; index >= 0; index--) pending.push(subdirs[index]!);
  }
  return { hits, summary: { scope: "application", scannedFiles: seen, fileLimit, limitReached: seen >= fileLimit } };
}

function packageSourceHits(item: InstalledPackage, query: string, terms: string[], fileLimit: number): ScanResult {
  const root = join(item.root, "src");
  if (!existsSync(root) || !lstatSync(root).isDirectory()) return { hits: [] };
  const hits: Hit[] = [];
  const pending = [root];
  let seen = 0;
  while (pending.length && seen < fileLimit) {
    const directory = pending.pop()!;
    const subdirs: string[] = [];
    for (const entry of readSortedEntries(directory)) {
      if (seen >= fileLimit) break;
      const path = join(directory, entry.name);
      if (entry.isDirectory()) { subdirs.push(path); continue; }
      if (!entry.isFile() || !codeExtensions.has(entry.name.slice(entry.name.lastIndexOf(".")))) continue;
      if (lstatSync(path).size > GUIDE_FILE_BYTES) continue;
      seen++;
      const installedPath = relative(item.root, path);
      if (query.includes(installedPath.toLocaleLowerCase("en"))) {
        hits.push({ title: installedPath, file: path, start: 1, end: 1, packageName: item.name, score: 30, reason: "exact installed source path" });
        continue;
      }
      const lines = readFileSync(path, "utf8").split("\n");
      let best: Hit | undefined;
      for (let index = 0; index < lines.length; index++) {
        if (!terms.some((term) => lines[index]!.toLocaleLowerCase("en").includes(term))) continue;
        const score = relevance(installedPath, lines[index]!, query, terms);
        if (score > (best?.score ?? 0)) best = { title: installedPath, file: path, start: index + 1, end: index + 1, packageName: item.name, score, reason: "installed package source" };
      }
      if (best) hits.push(best);
    }
    for (let index = subdirs.length - 1; index >= 0; index--) pending.push(subdirs[index]!);
  }
  return { hits, summary: { scope: "package-source", packageName: item.name, scannedFiles: seen, fileLimit, limitReached: seen >= fileLimit } };
}

export function searchContext(
  cwd: string,
  task: string,
  includeCode = false,
  includePackageCode = false,
  options: SearchContextOptions = {},
): { version: string; packages: string[]; hits: Hit[]; scans: ScanSummary[] } {
  const hitLimit = resolveHitLimit(options.limit);
  const declarationsLimit = resolveScanLimit(options.scanLimits?.declarations, packageFileLimit);
  const appLimit = resolveScanLimit(options.scanLimits?.application, applicationFileLimit);
  const packageSourceLimit = resolveScanLimit(options.scanLimits?.packageSource, packageFileLimit);
  const packages = selectedPackages(cwd);
  const query = task.toLocaleLowerCase("en").trim();
  const terms = tokens(task);
  if (!terms.length) throw new Error("Give a specific task, path or symbol to search");
  const scans: ScanSummary[] = [];
  const hits = packages.flatMap((item) => {
    const packageHits = [
      ...markdownHits(item, "AGENTS.md", query, terms),
      ...markdownHits(item, "README.md", query, terms),
      ...(item.name === "@openlup/core" ? [
        ...markdownHits(item, "docs/SUBSCRIPTION_ENGINE.md", query, terms),
        ...guideFiles(item).flatMap((file) => markdownHits(item, file, query, terms)),
      ] : []),
      ...(terms.some((term) => /upgrad|migrat|release|wersj/u.test(term)) ? markdownHits(item, "CHANGELOG.md", query, terms) : []),
    ];
    const declarations = declarationHits(item, task, declarationsLimit);
    if (declarations.summary) scans.push(declarations.summary);
    packageHits.push(...declarations.hits, ...exportHits(item, query, terms, task));
    return packageHits;
  });
  if (includeCode) {
    const result = applicationHits(cwd, query, terms, appLimit);
    hits.push(...result.hits);
    if (result.summary) scans.push(result.summary);
  }
  if (includePackageCode) {
    for (const item of packages) {
      const result = packageSourceHits(item, query, terms, packageSourceLimit);
      hits.push(...result.hits);
      if (result.summary) scans.push(result.summary);
    }
  }
  hits.sort((left, right) => right.score - left.score || left.file.localeCompare(right.file) || left.start - right.start);
  const unique = new Set<string>();
  const apiDiffFiles = new Set<string>();
  const selected = hits.filter((hit) => {
    const key = `${hit.file}:${hit.start}:${hit.end}`;
    if (unique.has(key)) return false;
    unique.add(key);
    if (!query.includes(".api.md") && apiReportHeading.test(hit.title.trim())) {
      if (apiDiffFiles.has(hit.file)) return false;
      apiDiffFiles.add(hit.file);
    }
    return true;
  }).slice(0, hitLimit);
  return { version: packages[0]!.version, packages: packages.map((item) => item.name), hits: selected, scans };
}

export function formatContextResult(cwd: string, result: ReturnType<typeof searchContext>): string {
  const lines = [`OpenLup ${result.version}: ${result.packages.join(", ")}`];
  for (const scan of result.scans.filter((item) => item.limitReached)) {
    lines.push(`Scan limit reached: ${scan.scope}${scan.packageName ? ` [${scan.packageName}]` : ""} ${scan.scannedFiles}/${scan.fileLimit}; inspect a known path with scoped rg.`);
  }
  if (!result.hits.length) lines.push("No indexed match. This does not prove a public seam is absent; inspect installed exports and declarations.");
  for (const [index, hit] of result.hits.entries()) {
    const path = relative(cwd, hit.file);
    lines.push(`${index + 1}. ${hit.title} [${hit.packageName}]\n   ${path}:${hit.start}-${hit.end} (${hit.reason})${hit.owner ? `; source ${hit.owner}` : ""}${hit.maturity ? `; maturity ${hit.maturity}` : ""}${hit.deprecated ? "; deprecated" : ""}`);
  }
  return `${lines.join("\n")}\n`;
}
