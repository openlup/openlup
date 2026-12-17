// Opt-in development tool search engine for installed @openlup/* packages.
// Kernel exports never import this file.
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { basename, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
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

const ignoredWords = new Set(["a", "an", "and", "are", "by", "do", "does", "for", "from", "how", "in", "is", "of", "on", "or", "the", "to", "what", "with", "czy", "dla", "gdzie", "i", "jak", "jest", "na", "oraz", "po", "przez", "się", "w", "z"]);
const codeExtensions = new Set([".ts", ".tsx", ".js", ".jsx", ".mts", ".cts", ".mjs", ".cjs"]);
const skippedDirectories = new Set(["node_modules", ".git", ".next", ".turbo", "coverage", "dist", "build", ".cache"]);
const guideEntryLimit = 400;
const packageFileLimit = 2000;
const applicationFileLimit = 2500;
export const DEFAULT_HIT_LIMIT = 8;
export const MAX_HIT_LIMIT = 50;
const apiReportHeading = /^`?packages\/[^/]+\/api\/[^/]+\.api\.md`?$/u;
const versionQueryPattern = /\bv?\d+\.\d+/u;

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

type Section = { file: string; fileName: string; title: string; start: number; end: number; body: string; packageName: string };

function splitIdentifiers(text: string): string {
  return text.replace(/([\p{Ll}\p{N}])([\p{Lu}])/gu, "$1 $2").toLowerCase();
}

function words(text: string): string[] {
  return splitIdentifiers(text).match(/[\p{L}\p{N}]{2,}/gu) ?? [];
}

function markdownSections(item: InstalledPackage, fileName: string): Section[] {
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
  return headings.map((heading, position) => {
    const end = headings[position + 1]?.index ?? lines.length;
    return { file, fileName, title: heading.title, start: heading.index + 1, end,
      body: lines.slice(heading.index, end).join("\n"), packageName: item.name };
  });
}

// Expand individual inflected storefront terms only for prose. Preserve the
// original spelling for localized guides and leave exact symbols and paths alone.
const guideVocabulary: readonly (readonly [RegExp, string])[] = [
  [/^koszyk/u, "cart"], [/^mieszan/u, "mixed"], [/^jednorazow/u, "one time"],
  [/^subskrypc/u, "subscription"], [/^produkt/u, "product"],
  [/^(?:kas[aeiy]|checkout[ua])$/u, "checkout"], [/^(?:krok|etap|wieloetap)/u, "steps"],
  [/^podziel/u, "split"], [/^kontakt/u, "contact"], [/^platnos/u, "payment"],
  [/^(?:zestaw|pakiet|bundles?$)/u, "bundle bundles"], [/^sprzeda/u, "sell"], [/^dosprzed/u, "upsell"],
  [/^quiz/u, "quiz"], [/^(?:darmow|bezplatn)/u, "free"],
  [/^(?:wysylk|dostaw)/u, "shipping"], [/^prog(?:u|iem|i|ow)?$/u, "threshold"],
  [/^zmien/u, "change"],
  [/^(?:wylacz|dezaktyw|disable$)/u, "turn off"], [/^(?:zniz|rabat|discount|promoc)/u, "offer"],
  [/^(?:pierwsz|powital|introductory|welcome)/u, "acquisition"],
  [/^(?:napraw|fix$)/u, "repair"], [/^(?:zaplac|oplacon)/u, "paid"], [/^sandbox/u, "sandbox"],
  [/^(?:spozn|opozn|delayed$)/u, "late"],
  [/^(?:ponaw|ponow|retried$|retries$)/u, "retry"], [/^nieudan/u, "failed"],
  [/^uzgod/u, "reconcile"], [/^(?:zwrot|refunds$)/u, "refund"],
  [/^skumul/u, "cumulative"], [/^przyrost/u, "incremental"],
  [/^(?:odnawia|renew$)/u, "renewal"], [/^odstep/u, "intervals"],
  [/^rozn/u, "separate"],
  [/^przesyl/u, "delivery"], [/^testow/u, "sandbox"], [/^pobran/u, "captured"],
  [/^porown/u, "compare"], [/^czastkow/u, "partial"], [/^sum[ayie]/u, "total"],
  [/^subscribers$/u, "subscriber"], [/^przesuw/u, "extend"], [/^brak/u, "missing"],
  [/^zadan/u, "jobs job"], [/^(?:tle|tla|tlo)$/u, "background"], [/^harmonogram/u, "schedule cron"],
  [/^grup/u, "groups group"], [/^odnow/u, "renewal renewals"], [/^niezalezn/u, "independent separate"],
  [/^interwal/u, "interval intervals"], [/^zapis/u, "saved save"], [/^(?:odtwarz|odtworz|wczyt)/u, "load"],
];

function guideQueryWords(task: string) {
  const terms = new Set(words(task).filter(word => !ignoredWords.has(word)));
  for (const word of [...terms]) {
    const folded = word.normalize("NFD").replace(/\p{M}/gu, "").replaceAll("ł", "l");
    const translation = guideVocabulary.find(([pattern]) => pattern.test(folded))?.[1];
    if (translation) for (const term of translation.split(" ")) terms.add(term);
  }
  // Expand operational phrases only when the second term disambiguates the intent.
  if (terms.has("free") && terms.has("delivery")) terms.add("shipping");
  if (terms.has("free") && terms.has("shipping") && terms.has("minimum")) terms.add("threshold");
  if (terms.has("offer") && terms.has("acquisition") && terms.has("stop")) {
    terms.add("campaign");
    terms.add("turn");
    terms.add("off");
  }
  if (terms.has("refund") && terms.has("compare") && (terms.has("delta") || terms.has("partial"))) {
    terms.add("reconcile");
    terms.add("incremental");
    terms.add("statements");
    if (terms.has("total")) terms.add("cumulative");
  }
  if (terms.has("late") && terms.has("delivery") && terms.has("subscription")) terms.add("arrival");
  if (terms.has("sandbox") && terms.has("subscription") && terms.has("payment")
    && (terms.has("no") || terms.has("nie") || terms.has("missing"))
    && (terms.has("succeeded") || terms.has("captured")) && !terms.has("failed")) {
    terms.add("paid");
    terms.add("repair");
  }
  if (terms.has("late") && (terms.has("shipping") || terms.has("delivery"))) terms.add("alignment");
  if (terms.has("retry") && (terms.has("renewal") || terms.has("payment"))) {
    terms.add("durable");
    terms.add("timing");
    terms.add("cadence");
  }
  if (terms.has("paid") && terms.has("sandbox") && terms.has("repair")) {
    terms.add("activation");
    terms.add("pending");
  }
  if (terms.has("renewal") && terms.has("schedules")) {
    terms.add("intervals");
    if (terms.has("different")) terms.add("separate");
  }
  return terms;
}

function rankSections(sections: Section[], query: string, terms: string[], task: string, exact: boolean): Hit[] {
  const versionQuery = versionQueryPattern.test(query);
  const history = versionQuery || /changelog|release notes/u.test(query);
  const literal = exact || versionQuery;
  const queryWords = guideQueryWords(task);
  const matcher = new RegExp(`(?<![\\p{L}\\p{N}])(?:${[...queryWords].join("|")})(?![\\p{L}\\p{N}])`, "gu");
  const documentFrequency = new Map<string, number>();
  let totalLength = 0;
  const candidates = literal ? [] : sections.map(section => {
    const headings = new Set(words(`${section.title} ${basename(section.fileName, ".md")}`));
    const length = section.body.length;
    const matches = new Map<string, number>();
    if (queryWords.size) for (const [word] of splitIdentifiers(section.body).matchAll(matcher)) matches.set(word, (matches.get(word) ?? 0) + 1);
    for (const word of headings) if (queryWords.has(word)) matches.set(word, (matches.get(word) ?? 0) + 4);
    for (const word of matches.keys()) documentFrequency.set(word, (documentFrequency.get(word) ?? 0) + 1);
    totalLength += length;
    return { matches, length };
  });
  const average = Math.max(1, totalLength / Math.max(1, sections.length));
  const hits: Hit[] = [];
  for (const [index, section] of sections.entries()) {
    const { file, fileName, title, start, end, body, packageName } = section;
    let score = 0;
    if (literal) score = relevance(title, body, query, terms);
    else {
      const { matches, length } = candidates[index]!;
      if (!matches.size) continue;
      for (const [word, count] of matches) {
        const frequency = documentFrequency.get(word)!;
        const idf = Math.log1p((sections.length - frequency + 0.5) / (frequency + 0.5));
        score += idf * count * 2.2 / (count + 1.2 * (0.5 + 0.5 * length / average));
      }
      score *= matches.size / queryWords.size;
      if (title.toLowerCase().includes(query)) score += 7;
      else if (body.toLowerCase().includes(query)) score += 3;
      score = 19 * score / (score + 7);
      if (start === 1 && query.startsWith(`${title.toLowerCase()} `)) score += 4;
    }
    if (!history && /^docs\/guide\/upgrade\/v\d/u.test(fileName) && !query.includes(".api.md")) score *= 0.55;
    if (!query.includes(".api.md") && apiReportHeading.test(title.trim())) score *= 0.25;
    if (score > 0) hits.push({ title, file, start, end, packageName, score, reason: `installed ${fileName}` });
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
  const realRoot = symbol ? realpathSync(item.root) : item.root;
  const cleanedFiles = new Map<string, string>();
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
        const entrypoint = resolve(item.root, typesTarget);
        const exported = collectExportedSymbols(item.root, realRoot, entrypoint, cleanedFiles);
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

function exactSourcePath(item: InstalledPackage, task: string): Hit | undefined {
  const input = task.trim();
  const path = input.startsWith(`${item.name}/`) ? input.slice(item.name.length + 1) : input;
  if (!/^src\/(?:[\w.-]+\/)*[\w.-]+$/u.test(path) || path.split("/").some(part => part === "." || part === "..") || !codeExtensions.has(extname(path))) return undefined;
  const file = join(item.root, path);
  if (!isContainedRegularFile(item.root, realpathSync(item.root), file)) return undefined;
  return { title: path, file, start: 1, end: 1, packageName: item.name, score: 30, reason: "exact installed source path" };
}

function linkedSourceHits(sections: Section[], selected: Hit[], packages: InstalledPackage[]): { guide: Hit; source: Hit }[] {
  const leads: { guide: Hit; source: Hit }[] = [];
  let remaining = 32;
  for (const hit of selected) {
    if (!hit.reason.startsWith("installed docs/guide/")) continue;
    const section = sections.find(item => item.file === hit.file && item.start === hit.start);
    if (!section) continue;
    for (const match of section.body.matchAll(/\]\(https:\/\/github\.com\/openlup\/openlup\/blob\/openlup-core-v([^/]+)\/packages\/([a-z0-9-]+)\/(src\/[\w./-]+)(?:#L(\d+)(?:-L(\d+))?)?\)/gu)) {
      if (match[1] !== packages[0]!.version) continue;
      const pkg = packages.find(item => item.name === `@openlup/${match[2]}`);
      const source = pkg && exactSourcePath(pkg, match[3]!);
      if (!source || leads.some(lead => lead.source.file === source.file)) continue;
      const start = Number(match[4] ?? 1);
      const end = Number(match[5] ?? start);
      if (remaining-- === 0) return leads;
      const content = readFileSync(source.file, "utf8");
      const lines = content ? content.replace(/\r?\n$/u, "").split(/\r?\n/u).length : 0;
      if (start < 1 || end < start || end > lines) continue;
      leads.push({ guide: hit, source: { ...source, start, end, owner: `${section.fileName}:${hit.start}`, reason: "linked installed source", score: hit.score } });
      if (leads.length === 2) return leads;
    }
  }
  return leads;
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
  const exactPaths = includePackageCode ? packages.flatMap(item => exactSourcePath(item, task) ?? []) : [];
  const exactSymbol = querySymbol(task) === task.trim();
  const sections: Section[] = [];
  const hits = packages.flatMap(item => exportHits(item, query, terms, task));
  const verifiedPackages = new Set(exactSymbol ? hits.filter(hit => hit.title.endsWith(` (${task.trim()})`)).map(hit => hit.packageName) : []);
  const exactLookup = exactSymbol && (verifiedPackages.size > 0 || /[A-Z_$]/u.test(task));
  for (const item of packages) {
    const files = ["AGENTS.md", "README.md"];
    if (item.name === "@openlup/core") files.push("docs/SUBSCRIPTION_ENGINE.md", ...guideFiles(item));
    if (terms.some((term) => /upgrad|migrat|release|changelog|wersj/u.test(term))) files.push("CHANGELOG.md");
    sections.push(...files.flatMap(file => markdownSections(item, file)));
    if (exactPaths.length || verifiedPackages.has(item.name)) continue;
    const declarations = declarationHits(item, task, declarationsLimit);
    if (declarations.summary) scans.push(declarations.summary);
    hits.push(...declarations.hits.map(hit => exactSymbol && !exactLookup ? { ...hit, score: 2 } : hit));
  }
  hits.push(...rankSections(sections, query, terms, task, exactLookup || query.includes(".api.md")));
  if (includeCode) {
    const result = applicationHits(cwd, query, terms, appLimit);
    hits.push(...result.hits);
    if (result.summary) scans.push(result.summary);
  }
  if (includePackageCode) {
    if (exactPaths.length) {
      hits.push(...exactPaths);
      for (const { packageName } of exactPaths) scans.push({ scope: "package-source", packageName, scannedFiles: 1, fileLimit: packageSourceLimit, limitReached: packageSourceLimit === 1 });
    } else for (const item of packages) {
      const result = packageSourceHits(item, query, terms, packageSourceLimit);
      hits.push(...result.hits);
      if (result.summary) scans.push(result.summary);
    }
  }
  hits.sort((left, right) => right.score - left.score || left.file.localeCompare(right.file) || left.start - right.start);
  const unique = new Set<string>();
  const apiDiffFiles = new Set<string>();
  const guideFilesSeen = new Set<string>();
  const overflow: Hit[] = [];
  const selected = hits.filter((hit) => {
    const key = `${hit.file}:${hit.start}:${hit.end}`;
    if (unique.has(key)) return false;
    unique.add(key);
    if (!query.includes(".api.md") && apiReportHeading.test(hit.title.trim())) {
      if (apiDiffFiles.has(hit.file)) return false;
      apiDiffFiles.add(hit.file);
    }
    if (!exactLookup && !query.includes(".api.md") && hit.reason.startsWith("installed docs/guide/") && !versionQueryPattern.test(query)) {
      const guideKey = apiReportHeading.test(hit.title.trim()) ? `${hit.file}:api` : hit.file;
      if (guideFilesSeen.has(guideKey)) { overflow.push(hit); return false; }
      guideFilesSeen.add(guideKey);
    }
    return true;
  });
  const leading = new Set(selected.slice(0, 3).map(hit => hit.file));
  const alternate = overflow.find(hit => leading.has(hit.file));
  if (alternate) selected.splice(Math.max(3, hitLimit - 1), 0, alternate);
  selected.push(...overflow.filter(hit => hit !== alternate));
  selected.splice(hitLimit);
  if (includePackageCode && !exactLookup && !exactPaths.length) {
    const leads = linkedSourceHits(sections, selected.slice(0, hitLimit - 1), packages);
    if (leads.length) {
      const linked = new Set(leads.map(lead => lead.source.file));
      const withLeads = selected.filter(hit => !linked.has(hit.file))
        .flatMap(hit => [hit, ...leads.filter(lead => lead.guide === hit).map(lead => lead.source)]);
      selected.splice(0, selected.length, ...withLeads.slice(0, hitLimit));
    }
  }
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
