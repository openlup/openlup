import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync } from "node:fs";
import { join, posix, resolve } from "node:path";
import { SYSTEM_GIT } from "./packages/system-git.ts";

export const DOCUMENTATION_ROUTING_PATH = "config/doc-routing.json";
export type DocumentationSurface = { id: string; when: string; paths: string[]; doc: string; anchor: string };
export type DocumentationOwner = DocumentationSurface & { unit: string };
export type DocumentationState = {
  root: string; version: 2; paths: string[]; surfaces: DocumentationSurface[];
  coreDomains: string[]; ownersByPath: Map<string, DocumentationOwner>;
};
export type MarkdownHeading = { title: string; anchor: string; level: number; start: number; end: number };

const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);

/** All documentation reads use this checkout and actual objects, without ambient Git redirects. */
export function documentationGit(root: string, args: string[], input?: string, maxBuffer = 64 * 1024 * 1024): Buffer {
  const checkout = resolve(root);
  const nullFile = process.platform === "win32" ? "NUL" : "/dev/null";
  return execFileSync(SYSTEM_GIT, ["--no-replace-objects", "--no-optional-locks", "-C", checkout,
    "-c", "core.fsmonitor=false", "-c", "core.untrackedCache=false", "-c", "protocol.allow=never", "-c", "protocol.https.allow=always", ...args], {
    cwd: checkout, input, maxBuffer, stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
    env: { PATH: process.env.PATH, LANG: "C", LC_ALL: "C", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: nullFile,
      GIT_GRAFT_FILE: nullFile, GIT_NO_LAZY_FETCH: "1", GIT_CONFIG_COUNT: "0", GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "", SSH_ASKPASS: "" },
  });
}

export function assertDocumentationPath(path: string): void {
  const control = [...path].some((character) => character.codePointAt(0)! < 32 || character.codePointAt(0) === 127);
  if (!path || path.includes("\\") || control || path.startsWith("/") || path === "." || path === ".." || path.startsWith("../") || posix.normalize(path) !== path)
    throw new Error(`documentation: invalid repository-relative path ${JSON.stringify(path)}`);
}

const SELECTOR_REGEX_CACHE = new Map<string, RegExp>();
const MAX_SELECTOR_REGEX_CACHE = 2048;

function compileDocumentationSelector(selector: string): RegExp {
  const cached = SELECTOR_REGEX_CACHE.get(selector);
  if (cached) return cached;
  const expression = selector.split(/(\*\*|\*)/u).map((part) => part === "**" ? ".*" : part === "*" ? "[^/]*" : part.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")).join("");
  const compiled = new RegExp(`^${expression}$`, "u");
  if (SELECTOR_REGEX_CACHE.size >= MAX_SELECTOR_REGEX_CACHE) SELECTOR_REGEX_CACHE.clear();
  SELECTOR_REGEX_CACHE.set(selector, compiled);
  return compiled;
}

export function matchesDocumentationSelector(path: string, selector: string): boolean {
  return compileDocumentationSelector(selector).test(path);
}

function selectorSpecificity(selector: string): number {
  return selector.replace(/\*/gu, "").length * 4 + (selector.includes("*") ? 0 : 2) + (selector.includes("**") ? 0 : 1);
}

type CompiledSurfaceSelector = { surface: DocumentationSurface; regex: RegExp; rank: number };

function compileSurfaceSelectors(surfaces: readonly DocumentationSurface[]): CompiledSurfaceSelector[] {
  const compiled: CompiledSurfaceSelector[] = [];
  for (const surface of surfaces) {
    for (const selector of surface.paths) {
      compiled.push({ surface, regex: compileDocumentationSelector(selector), rank: selectorSpecificity(selector) });
    }
  }
  return compiled;
}

function resolveCompiledDocumentationOwner(compiled: readonly CompiledSurfaceSelector[], path: string): DocumentationOwner {
  let bestRank = -Infinity;
  let strongest: DocumentationSurface[] = [];
  for (const entry of compiled) {
    if (!entry.regex.test(path)) continue;
    if (entry.rank > bestRank) {
      bestRank = entry.rank;
      strongest = [entry.surface];
    } else if (entry.rank === bestRank) {
      strongest.push(entry.surface);
    }
  }
  if (strongest.length === 0) throw new Error(`documentation: unknown path ${path}`);
  const firstOwner = `${strongest[0]!.doc}${strongest[0]!.anchor}`;
  for (let index = 1; index < strongest.length; index++) {
    const candidate = strongest[index]!;
    if (`${candidate.doc}${candidate.anchor}` !== firstOwner) {
      throw new Error(`documentation: conflicting equally specific owners for ${path}: ${strongest.map((surface) => surface.id).join(", ")}`);
    }
  }
  const surface = strongest.length === 1
    ? strongest[0]!
    : strongest.sort((left, right) => left.id.localeCompare(right.id))[0]!;
  return { ...surface, unit: surface.id };
}

export function parseDocumentationRouting(source: string): DocumentationSurface[] {
  const value: unknown = JSON.parse(source);
  if (!object(value) || value.version !== 2 || !Array.isArray(value.surfaces) || value.surfaces.length === 0 || Object.keys(value).some((key) => !["version", "surfaces"].includes(key)))
    throw new Error(`${DOCUMENTATION_ROUTING_PATH}: expected version 2 and nonempty surfaces`);
  const ids = new Set<string>();
  return value.surfaces.map((raw, index) => {
    if (!object(raw) || Object.keys(raw).some((key) => !["id", "when", "paths", "doc", "anchor"].includes(key)) || typeof raw.id !== "string" || !/^[a-z][a-z0-9-]*$/u.test(raw.id) || ids.has(raw.id)
      || typeof raw.when !== "string" || !raw.when.trim() || !Array.isArray(raw.paths) || raw.paths.length === 0 || raw.paths.some((path) => typeof path !== "string")
      || typeof raw.doc !== "string" || !raw.doc.endsWith(".md") || typeof raw.anchor !== "string" || (raw.anchor !== "" && !/^#[\p{L}\p{N}\p{M}_-]+$/u.test(raw.anchor)))
      throw new Error(`${DOCUMENTATION_ROUTING_PATH}: malformed or duplicate surface ${index}`);
    ids.add(raw.id);
    assertDocumentationPath(raw.doc);
    const paths = raw.paths as string[];
    if (new Set(paths).size !== paths.length) throw new Error(`${DOCUMENTATION_ROUTING_PATH}: duplicate selector in ${raw.id}`);
    for (const selector of paths) {
      assertDocumentationPath(selector);
      if (/[?{}!]/u.test(selector) || /\*{3}|[^/]\*\*|\*\*[^/]/u.test(selector)) throw new Error(`${DOCUMENTATION_ROUTING_PATH}: unsupported selector ${selector}`);
    }
    return { id: raw.id, when: raw.when, paths, doc: raw.doc, anchor: raw.anchor };
  });
}

export function resolveDocumentationOwner(state: Pick<DocumentationState, "surfaces">, path: string): DocumentationOwner {
  assertDocumentationPath(path);
  return resolveCompiledDocumentationOwner(compileSurfaceSelectors(state.surfaces), path);
}
export const resolveOwner = resolveDocumentationOwner;

/** Remove fenced examples before reading structural headings, links or review comments. */
export function unfencedMarkdown(markdown: string): string {
  let fence: { character: string; length: number } | null = null;
  return markdown.split("\n").map((line) => {
    const match = /^ {0,3}(`{3,}|~{3,})(.*)$/u.exec(line); const marker = match?.[1];
    if (!fence && marker) {
      fence = { character: marker[0]!, length: marker.length }; return " ".repeat(line.length);
    }
    if (fence) {
      if (marker && marker[0] === fence.character && marker.length >= fence.length && !match![2]!.trim()) fence = null;
      return " ".repeat(line.length);
    }
    return line;
  }).join("\n");
}

export function markdownHeadings(markdown: string): MarkdownHeading[] {
  const seen = new Map<string, number>();
  const headings: MarkdownHeading[] = [];
  // Slice positions are UTF-16 offsets: preserve code units, including surrogate pairs.
  const structural = unfencedMarkdown(markdown).replace(/<!--[\s\S]*?-->/gu, (comment) => comment.replace(/[^\n]/g, " "));
  for (const match of structural.matchAll(/^ {0,3}(#{1,6})\s+(.+?)(?:\s+#+)?\s*$/gmu)) {
    const title = match[2]!;
    const slug = title.toLowerCase().replace(/!?\[([^\]]*)\]\([^)]*\)/gu, "$1").replace(/<[^>]*>/gu, "").replace(/[^\p{L}\p{N}\p{M}_\-\s]/gu, "").replace(/\s/gu, "-");
    const duplicate = seen.get(slug) ?? 0; seen.set(slug, duplicate + 1);
    headings.push({ title, anchor: `#${slug}${duplicate ? `-${duplicate}` : ""}`, level: match[1]!.length, start: match.index!, end: markdown.length });
  }
  for (let index = 0; index < headings.length; index++) {
    const next = headings.slice(index + 1).find((heading) => heading.level <= headings[index]!.level);
    if (next) headings[index]!.end = next.start;
  }
  return headings;
}

function hasOddBackslashPrefix(markdown: string, index: number): boolean {
  let slashes = 0;
  for (let cursor = index - 1; cursor >= 0 && markdown[cursor] === "\\"; cursor--) slashes++;
  return slashes % 2 === 1;
}

function maskInlineCodeSpans(markdown: string): string {
  if (!markdown.includes("`")) return markdown;
  // Use UTF-16 offsets to keep String indexes aligned while masking spans.
  const masked = markdown.split("");
  for (let index = 0; index < markdown.length;) {
    if (markdown[index] !== "`" || hasOddBackslashPrefix(markdown, index)) { index++; continue; }
    let runEnd = index + 1;
    while (markdown[runEnd] === "`") runEnd++;
    const runLength = runEnd - index;
    let close = runEnd;
    let closeStart = -1;
    while (close < markdown.length) {
      if (markdown[close] !== "`") { close++; continue; }
      let candidateEnd = close + 1;
      while (markdown[candidateEnd] === "`") candidateEnd++;
      if (candidateEnd - close === runLength) { closeStart = close; break; }
      close = candidateEnd;
    }
    if (closeStart < 0) { index = runEnd; continue; }
    for (let cursor = index; cursor < close + runLength; cursor++) if (masked[cursor] !== "\n" && masked[cursor] !== "\r") masked[cursor] = " ";
    index = close + runLength;
  }
  return masked.join("");
}

function indentationColumns(prefix: string): number {
  return [...prefix].reduce((columns, character) => character === "\t" ? columns + 4 - columns % 4 : columns + 1, 0);
}

function maskIndentedCode(markdown: string): string {
  const lines = markdown.split("\n");
  let activeCodeIndent: number | null = null;
  const withoutIndentedCode = lines.map((line, index) => {
    if (!line.trim()) return line;
    const prefix = /^[ \t]*/u.exec(line)![0];
    const indentation = indentationColumns(prefix);
    if (activeCodeIndent !== null && indentation >= activeCodeIndent) return " ".repeat(line.length);
    activeCodeIndent = null;
    if (indentation < 4) return line;
    if (index > 0 && lines[index - 1]!.trim()) return line;
    let codeIndent = 4;
    for (let previous = index - 1; previous >= 0; previous--) {
      if (!lines[previous]!.trim()) continue;
      const item = /^[ ]*(?:[-+*]|\d+[.)])[ \t]+\S/u.exec(lines[previous]!);
      if (!item) {
        if (/^ {0,3}#{1,6}\s/u.test(lines[previous]!) || indentationColumns(/^[ \t]*/u.exec(lines[previous]!)![0]) === 0) break;
        continue;
      }
      const contentIndent = indentationColumns(item[0].slice(0, -1));
      if (contentIndent <= indentation) codeIndent = contentIndent + 4;
      break;
    }
    if (indentation >= codeIndent) {
      activeCodeIndent = codeIndent;
      return " ".repeat(line.length);
    }
    return line;
  }).join("\n");
  return withoutIndentedCode;
}

/** A same-length copy with fenced, indented and inline code blanked, so offsets still index the source. */
export function maskMarkdownCode(markdown: string): string {
  return maskInlineCodeSpans(maskIndentedCode(unfencedMarkdown(markdown)));
}

export function documentationLinkTargets(markdown: string): string[] {
  const withoutIndentedCode = maskIndentedCode(unfencedMarkdown(markdown));
  const visible = maskInlineCodeSpans(withoutIndentedCode).replace(/<!--[\s\S]*?-->/gu, "")
    .replace(/(?<!\\)(?:\\\\)*\\\[/gu, "  ");
  const references = new Map<string, string>();
  const withoutDefinitions = visible.replace(/^ {0,3}\[([^\]]+)\]:\s*(?:<([^>]+)>|(\S+))(?:\s+(?:"[^"]*"|'[^']*'|\([^)]*\)))?\s*$/gmu,
    (_definition, label: string, angled: string | undefined, plain: string | undefined) => {
      references.set(label.trim().replace(/\s+/gu, " ").toLowerCase(), angled ?? plain!);
      return " ";
    });
  const targets: string[] = [];
  for (const match of withoutDefinitions.matchAll(/\[(?:\\.|[^\]])*\]\(\s*(<[^>\n]*>|(?:\\.|[^()\s]|\([^)]*\))*)(?:\s+(?:"[^"]*"|'[^']*'|\([^)]*\)))?\s*\)/gu)) {
    targets.push(match[1]!.replace(/^<|>$/gu, "").replace(/\\([\\`*_{}[\]()#+.!<>|])/gu, "$1"));
  }
  for (const match of withoutDefinitions.matchAll(/\[([^\]]+)\](?:\[([^\]]*)\])?/gu)) {
    if (withoutDefinitions[match.index! + match[0].length] === "(") continue;
    const label = (match[2] || match[1]!).trim().replace(/\s+/gu, " ").toLowerCase();
    const target = references.get(label);
    if (target) targets.push(target);
  }
  return targets;
}

function markdownHtmlIds(markdown: string): Set<string> {
  const visible = maskInlineCodeSpans(maskIndentedCode(unfencedMarkdown(markdown))).replace(/<!--[\s\S]*?-->/gu, "");
  return new Set([...visible.matchAll(/<[a-z][^>]*\bid\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))[^>]*>/giu)]
    .map((match) => match[1] ?? match[2] ?? match[3]!));
}

/** Validate local links in Markdown files; remote links remain outside this offline check. */
export function assertLocalDocumentationLinks(root: string, paths: Iterable<string>): void {
  const available = new Set(paths);
  const directories = new Set<string>(["."]);
  for (const path of available) {
    const parts = path.split("/");
    for (let index = 1; index < parts.length; index++) directories.add(parts.slice(0, index).join("/"));
  }
  const documents = [...available].filter((path) => path.endsWith(".md"));
  // HTML ids are valid fragment targets alongside generated heading slugs.
  const anchorsByDocument = new Map<string, { headings: Set<string>; ids: Set<string> }>();
  for (const source of documents) {
    const markdown = readFileSync(join(root, source), "utf8");
    const links = documentationLinkTargets(markdown);
    for (const href of links) {
      if (/^(?:[a-z][a-z0-9+.-]*:|\/|\\)/iu.test(href)) continue;
      const hash = href.indexOf("#");
      const query = href.indexOf("?");
      const pathEnd = [hash, query].filter((index) => index >= 0).reduce((end, index) => Math.min(end, index), href.length);
      let targetPath: string;
      let fragment: string;
      try {
        targetPath = decodeURIComponent(href.slice(0, pathEnd));
        fragment = hash < 0 ? "" : decodeURIComponent(href.slice(hash + 1));
      } catch {
        throw new Error(`documentation: malformed local link in ${source}: ${href}`);
      }
      const resolved = posix.normalize(posix.join(posix.dirname(source), targetPath || posix.basename(source))).replace(/\/+$/u, "") || ".";
      if (resolved === ".." || resolved.startsWith("../") || (!available.has(resolved) && !directories.has(resolved)))
        throw new Error(`documentation: missing local link target in ${source}: ${href} resolves to ${resolved}`);
      if (!fragment || !resolved.endsWith(".md")) continue;
      let anchors = anchorsByDocument.get(resolved);
      if (!anchors) {
        const destination = readFileSync(join(root, resolved), "utf8");
        anchors = {
          headings: new Set(markdownHeadings(destination).map((heading) => heading.anchor.slice(1))),
          ids: markdownHtmlIds(destination),
        };
        anchorsByDocument.set(resolved, anchors);
      }
      if (!anchors.headings.has(fragment) && !anchors.ids.has(fragment))
        throw new Error(`documentation: missing local fragment in ${source}: ${href} resolves to ${resolved}#${fragment}`);
    }
  }
}

export function documentationSection(markdown: string, anchor: string): string {
  if (anchor === "") return markdown;
  const heading = markdownHeadings(markdown).find((candidate) => candidate.anchor === anchor);
  if (!heading) throw new Error(`documentation: missing owner anchor ${anchor}`);
  return markdown.slice(heading.start, heading.end);
}

function readCoreDomains(root: string): string[] {
  const source = readFileSync(join(root, "src/lib/coreDomains.ts"), "utf8");
  const literal = /export const CORE_DOMAINS = Object\.freeze\(\[([\s\S]*?)\]\s+as const\);/u.exec(source)?.[1];
  if (!literal || literal.replace(/"[a-z][a-z0-9-]*"|[\s,]/gu, "") !== "") throw new Error("documentation: CORE_DOMAINS must remain a readable literal array");
  const domains = [...literal.matchAll(/"([a-z][a-z0-9-]*)"/gu)].map((match) => match[1]!);
  if (domains.length === 0 || new Set(domains).size !== domains.length) throw new Error("documentation: CORE_DOMAINS is empty or duplicate");
  return domains;
}

export function assertMaterializedDocumentationPath(root: string, path: string, verifiedPrefixes?: Set<string>): void {
  assertDocumentationPath(path);
  const parts = path.split("/");
  let prefix = "";
  for (let index = 0; index < parts.length - 1; index++) {
    prefix = index === 0 ? parts[0]! : `${prefix}/${parts[index]!}`;
    if (verifiedPrefixes?.has(prefix)) continue;
    if (lstatSync(join(root, prefix)).isSymbolicLink()) throw new Error(`documentation: symlink objects are refused: ${path}`);
    verifiedPrefixes?.add(prefix);
  }
  const leaf = lstatSync(join(root, path));
  if (leaf.isSymbolicLink()) throw new Error(`documentation: symlink objects are refused: ${path}`);
  if (!leaf.isFile()) throw new Error(`documentation: expected a materialized file: ${path}`);
}

export function documentationCandidatePaths(root: string): string[] {
  const git = (args: string[]) => documentationGit(root, args).toString("utf8").split("\0").filter(Boolean);
  return [...new Set([...git(["ls-files", "-z"]), ...git(["ls-files", "-z", "--others", "--exclude-standard"])])].filter((path) => {
    try { lstatSync(join(root, path)); return true; } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
  }).sort();
}

export function assertDocumentationNavigation(state: DocumentationState): void {
  const { root, paths, surfaces } = state;
  assertLocalDocumentationLinks(root, paths);
  const available = new Set(paths);
  const pending = ["README.md", "CONTRIBUTING.md", "docs/platform/README.md"].filter((path) => available.has(path));
  const reached = new Set<string>();
  while (pending.length > 0) {
    const page = pending.pop()!;
    if (reached.has(page)) continue;
    reached.add(page);
    const markdown = unfencedMarkdown(readFileSync(join(root, page), "utf8")).replace(/<!--[\s\S]*?-->/gu, "");
    for (const match of markdown.matchAll(/\]\(([^)\s]+)(?:\s+[^)]*)?\)/gu)) {
      const target = match[1]!.replace(/^<|>$/gu, "").split(/[?#]/u)[0]!;
      if (!target || /^(?:[a-z][a-z0-9+.-]*:|\/)/iu.test(target)) continue;
      const normalized = posix.normalize(posix.join(posix.dirname(page), target));
      if (normalized.endsWith(".md") && available.has(normalized)) pending.push(normalized);
    }
  }
  for (const surface of surfaces) if (!reached.has(surface.doc)) throw new Error(`documentation: unreachable owner ${surface.doc} for ${surface.id}`);
}

export function readDocumentationState(root: string, candidatePaths?: Iterable<string>): DocumentationState {
  const paths = [...new Set(candidatePaths ?? documentationCandidatePaths(root))].sort();
  const verifiedPrefixes = new Set<string>();
  for (const path of paths) assertMaterializedDocumentationPath(root, path, verifiedPrefixes);
  const surfaces = parseDocumentationRouting(readFileSync(join(root, DOCUMENTATION_ROUTING_PATH), "utf8"));
  const coreDomains = readCoreDomains(root);
  const state: DocumentationState = { root, version: 2, paths, surfaces, coreDomains, ownersByPath: new Map() };
  const available = new Set(paths);
  const anchorsByDoc = new Map<string, Set<string>>();
  for (const surface of surfaces) {
    if (!available.has(surface.doc)) throw new Error(`documentation: missing owner ${surface.doc} for ${surface.id}`);
    if (surface.anchor !== "") {
      let anchors = anchorsByDoc.get(surface.doc);
      if (!anchors) {
        anchors = new Set(markdownHeadings(readFileSync(join(root, surface.doc), "utf8")).map((heading) => heading.anchor));
        anchorsByDoc.set(surface.doc, anchors);
      }
      if (!anchors.has(surface.anchor)) throw new Error(`documentation: missing owner anchor ${surface.anchor}`);
    }
    // Set preparation consumes every pending fragment; its owner route remains valid while empty.
    for (const selector of surface.paths) {
      const regex = compileDocumentationSelector(selector);
      const matched = paths.some((path) => regex.test(path));
      if (!matched && selector !== "packages/*/changes/*.md") throw new Error(`documentation: dead selector ${selector} in ${surface.id}`);
    }
  }
  for (const domain of coreDomains) {
    if (!surfaces.some((surface) => surface.paths.some((selector) => selector === `src/domains/${domain}/**` || selector === `server/domains/${domain}/**`)))
      throw new Error(`documentation: registered domain ${domain} needs an explicit route`);
  }
  const coreDomainSet = new Set(coreDomains);
  const compiledSelectors = compileSurfaceSelectors(surfaces);
  for (const path of paths) {
    const domain = /^(?:src|server)\/domains\/([^/]+)\//u.exec(path)?.[1];
    if (domain && !coreDomainSet.has(domain)) throw new Error(`documentation: unregistered domain ${domain}: ${path}`);
    state.ownersByPath.set(path, resolveCompiledDocumentationOwner(compiledSelectors, path));
  }
  return state;
}
