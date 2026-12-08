// Opt-in development tool helpers for reading .d.ts exports and JSDoc maturity/deprecation tags.
// Kernel exports never import this file.
import { readFileSync, realpathSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { isContainedRegularFile } from "./packages.js";

export type SymbolMaturity = "stable" | "experimental" | "testing";
export type Tags = { experimental: boolean; deprecated: boolean };

// onBlock receives each /* ... */ comment, delimiters included, and the offset in the result where its blank stands.
// keepLines blanks a multi-line block with all its line breaks instead of one, so result lines keep their source numbers.
export function stripDeclarationComments(source: string, onBlock?: (block: string, offset: number) => void, keepLines = false): string {
  let out = "";
  let index = 0;
  const length = source.length;
  while (index < length) {
    const ch = source[index]!;
    const next = source[index + 1];
    if (ch === '"' || ch === "'" || ch === "`") {
      const quote = ch;
      out += ch;
      index++;
      while (index < length) {
        const current = source[index]!;
        out += current;
        index++;
        if (current === "\\" && index < length) {
          out += source[index]!;
          index++;
          continue;
        }
        if (current === quote) break;
      }
      continue;
    }
    if (ch === "/" && next === "/") {
      index += 2;
      while (index < length && !/[\n\r\u2028\u2029]/u.test(source[index]!)) index++;
      out += " ";
      continue;
    }
    if (ch === "/" && next === "*") {
      const blockStart = index;
      index += 2;
      let newlines = 0;
      while (index < length) {
        if (source[index] === "*" && source[index + 1] === "/") {
          index += 2;
          break;
        }
        if (source[index] === "\n") newlines++;
        index++;
      }
      onBlock?.(source.slice(blockStart, index), out.length);
      out += newlines ? "\n".repeat(keepLines ? newlines : 1) : " ";
      continue;
    }
    out += ch;
    index++;
  }
  return out;
}

function resolveDeclarationFile(packageRoot: string, realRoot: string, fromFile: string, specifier: string): string | undefined {
  if (!specifier.startsWith(".")) return undefined;
  const base = resolve(dirname(fromFile), specifier);
  const candidates = specifier.endsWith(".js")
    ? [`${base.slice(0, -3)}.d.ts`]
    : [base, `${base}.d.ts`, resolve(base, "index.d.ts")];
  for (const candidate of candidates) {
    if (isContainedRegularFile(packageRoot, realRoot, candidate)) return candidate;
  }
  return undefined;
}

export function collectExportedSymbols(packageRoot: string, realRoot: string, entrypoint: string, cleanedFiles = new Map<string, string>()): Set<string> {
  const symbols = new Set<string>();
  const visited = new Set<string>();
  const queued = new Set<string>([entrypoint]);
  const queue = [entrypoint];
  const fileLimit = 256;
  let head = 0;
  while (head < queue.length && visited.size < fileLimit) {
    const file = queue[head++]!;
    if (visited.has(file)) continue;
    let cleaned = cleanedFiles.get(file);
    if (cleaned === undefined) {
      if (!isContainedRegularFile(packageRoot, realRoot, file)) continue;
      cleaned = stripDeclarationComments(readFileSync(file, "utf8"));
      cleanedFiles.set(file, cleaned);
    }
    visited.add(file);
    for (const match of cleaned.matchAll(/^export\s+(?:declare\s+)?(?:abstract\s+)?(?:const\s+enum|enum|function|const|let|var|class|interface|type|namespace)\s+([A-Za-z_$][A-Za-z0-9_$]*)\b/gmu)) {
      if (match[1]) symbols.add(match[1]);
    }
    for (const match of cleaned.matchAll(/^export\s+(?:type\s+)?\{([^}]*)\}/gmu)) {
      const body = match[1] ?? "";
      for (const rawItem of body.split(",")) {
        const cleanedItem = rawItem.replace(/^\s*type\s+/u, "").trim();
        if (!cleanedItem) continue;
        const asMatch = cleanedItem.match(/^[A-Za-z_$][A-Za-z0-9_$]*\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*)$/u);
        if (asMatch?.[1]) symbols.add(asMatch[1]);
        else if (/^[A-Za-z_$][A-Za-z0-9_$]*$/u.test(cleanedItem)) symbols.add(cleanedItem);
      }
    }
    for (const match of cleaned.matchAll(/^export\s+(?:type\s+)?\*\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*)\s+from\s+["']([^"']+)["']/gmu)) {
      if (match[1]) symbols.add(match[1]);
    }
    for (const match of cleaned.matchAll(/^export\s+(?:type\s+)?\*\s+from\s+["']([^"']+)["']/gmu)) {
      const target = match[1] ? resolveDeclarationFile(packageRoot, realRoot, file, match[1]) : undefined;
      if (target && !queued.has(target)) {
        queued.add(target);
        queue.push(target);
      }
    }
  }
  return symbols;
}

const noTags: Tags = { experimental: false, deprecated: false };
const singleLineSpace = /[ \t\v\f\u0085\u00a0\u1680\u2000-\u200b\u202f\u205f\u3000\ufeff]/u;
// At a line start the scanner knows four blanks and two line ends; elsewhere it uses the wider sets.
const lineStartSpace = /[ \t\v\f]/u;
const newline = /[\n\r]/u;
const lineBreak = /[\n\r\u2028\u2029]/u;
const isBlank = (char: string) => singleLineSpace.test(char) || lineBreak.test(char);
// Identifier characters, plus the hyphen the comment scanner admits in a tag name.
const tagNamePart = "(?:[\\p{ID_Continue}$-]|\\u200c|\\u200d)";
const tagName = new RegExp(`[\\p{ID_Start}$_]${tagNamePart}*`, "uy");
const linkPrefix = new RegExp(`\\{@(?:link|linkcode|linkplain)(?!${tagNamePart})`, "uy");

/**
 * The @experimental and @deprecated tags of one doc comment, read as the TypeScript compiler reads the comment it
 * attaches to a declaration.
 */
export function jsdocTags(block: string): Tags {
  const tags = { ...noTags };
  if (block.length < 5 || !block.startsWith("/**") || block.startsWith("/**/") || !block.endsWith("*/")) return tags;
  const text = block.slice(3, -2);
  let state: "bol" | "saw" | "text" | "tick" = "saw";
  let inTag = false;
  const readTag = (at: number): number => {
    tagName.lastIndex = at + 1;
    const name = tagName.exec(text)?.[0] ?? "";
    if (name === "experimental") tags.experimental = true;
    if (name === "deprecated") tags.deprecated = true;
    inTag = true;
    let index = at + 1 + name.length;
    let afterBreak = false;
    for (; index < text.length; index++) {
      const char = text[index]!;
      if (newline.test(char)) afterBreak = true;
      else if (char === "*" && afterBreak) afterBreak = false;
      else if (!lineStartSpace.test(char)) break;
    }
    state = "saw";
    return index;
  };
  const skipLink = (at: number): number => {
    state = "text";
    linkPrefix.lastIndex = at;
    if (!linkPrefix.test(text)) return at + 1;
    let index = at + 1;
    while (index < text.length && text[index] !== "}" && !newline.test(text[index]!)) index++;
    if (text[index] === "\r" && text[index + 1] === "\n") index++;
    return index + 1;
  };
  let index = 0;
  while (index < text.length) {
    const char = text[index]!;
    if (newline.test(char)) { state = "bol"; index++; continue; }
    if (state === "bol" || state === "saw") {
      if (lineStartSpace.test(char)) index++;
      else if (char === "*") { state = state === "saw" ? "text" : "saw"; index++; }
      else if (char === "@") index = readTag(index);
      else if (char === "`" && inTag) { state = "tick"; index++; }
      else if (char === "{") index = skipLink(index);
      else { state = "text"; index++; }
      continue;
    }
    if (char === "`") {
      if (inTag) state = state === "tick" ? "text" : "tick";
      index++;
    } else if (state === "text" && char === "{") {
      index = skipLink(index);
    } else if (state === "text" && char === "@" && index > 0 && singleLineSpace.test(text[index - 1]!)
      && !(index + 1 < text.length && (singleLineSpace.test(text[index + 1]!) || lineBreak.test(text[index + 1]!)))) {
      index = readTag(index);
    } else index++;
  }
  return tags;
}

type FileFacts = {
  declared: Map<string, Tags[]>;
  named: Map<string, { local: string; from?: string; tags: Tags }>;
  namespaces: Map<string, Tags>;
  stars: { from: string; tags: Tags }[];
};

function laterDeclarators(text: string, start: number): string[] {
  const names: string[] = [];
  let depth = 0;
  for (let index = start; index < text.length; index++) {
    const char = text[index]!;
    if (char === '"' || char === "'" || char === "`") {
      for (index++; index < text.length && text[index] !== char; index++) if (text[index] === "\\") index++;
    } else if (char === "(" || char === "[" || char === "{" || char === "<") depth++;
    else if (char === ")" || char === "]" || char === "}" || (char === ">" && text[index - 1] !== "=")) { if (--depth < 0) break; }
    else if (depth === 0 && char === ";") break;
    else if (depth === 0 && char === "\n" && /^\s*(?:export|declare|import)\b/u.test(text.slice(index + 1, index + 40))) break;
    else if (depth === 0 && char === ",") {
      const name = /^\s*([A-Za-z_$][A-Za-z0-9_$]*)/u.exec(text.slice(index + 1, index + 200))?.[1];
      if (name) names.push(name);
    }
  }
  return names;
}

function nestedPositions(text: string): Uint8Array {
  const nested = new Uint8Array(text.length);
  let depth = 0;
  for (let index = 0; index < text.length; index++) {
    const char = text[index]!;
    if (char === '"' || char === "'" || char === "`") {
      const start = index;
      for (index++; index < text.length && text[index] !== char; index++) if (text[index] === "\\") index++;
      nested.fill(1, start, Math.min(index + 1, text.length));
    } else if (char === "{") { depth++; nested[index] = 1; }
    else if (char === "}") { depth = Math.max(0, depth - 1); nested[index] = depth > 0 ? 1 : 0; }
    else if (depth > 0) nested[index] = 1;
  }
  return nested;
}

function fileFacts(source: string): FileFacts {
  const blocks: { offset: number; text: string }[] = [];
  const blanks = new Set<number>();
  const cleaned = stripDeclarationComments(source, (text, offset) => {
    blanks.add(offset);
    if (text.startsWith("/**") && !text.startsWith("/**/")) blocks.push({ offset, text });
  });
  const nested = nestedPositions(cleaned);
  const leadingTags = (statementStart: number): Tags => {
    let previousEnd = statementStart;
    while (previousEnd > 0 && isBlank(cleaned[previousEnd - 1]!)) previousEnd--;
    let last: string | undefined;
    for (const { offset, text } of blocks) {
      if (offset < previousEnd || offset >= statementStart) continue;
      let broken = previousEnd === 0;
      for (let at = previousEnd; at < offset && !broken; at++) broken = (cleaned[at] === "\n" || cleaned[at] === "\r") && !blanks.has(at);
      if (broken) last = text;
    }
    return last === undefined ? noTags : jsdocTags(last);
  };
  const startsStatement = (start: number): boolean => {
    let previousEnd = start;
    while (previousEnd > 0 && isBlank(cleaned[previousEnd - 1]!)) previousEnd--;
    return previousEnd === 0 || cleaned[previousEnd - 1] === ";" || cleaned[previousEnd - 1] === "}" || lineBreak.test(cleaned.slice(previousEnd, start));
  };
  const facts: FileFacts = { declared: new Map(), named: new Map(), namespaces: new Map(), stars: [] };
  const statements = (pattern: RegExp, handle: (match: RegExpExecArray, tags: Tags) => void) => {
    for (const match of cleaned.matchAll(pattern)) {
      if (!nested[match.index] && startsStatement(match.index)) handle(match, leadingTags(match.index));
    }
  };
  statements(/\bexport\s+(?:declare\s+)?(?:abstract\s+)?(const\s+enum|enum|function|const|let|var|class|interface|type|namespace)\s+([A-Za-z_$][A-Za-z0-9_$]*)\b/gu, (match, tags) => {
    const names = [match[2]!];
    if (/^(?:const|let|var)$/u.test(match[1]!)) names.push(...laterDeclarators(cleaned, match.index + match[0].length));
    for (const name of names) facts.declared.set(name, [...facts.declared.get(name) ?? [], tags]);
  });
  statements(/\bexport\s+(?:type\s+)?\{([^}]*)\}(?:\s*from\s*["']([^"']+)["'])?/gu, (match, tags) => {
    for (const item of (match[1] ?? "").split(",")) {
      const specifier = /^([A-Za-z_$][A-Za-z0-9_$]*)(?:\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*))?$/u.exec(item.replace(/^\s*type\s+/u, "").trim());
      if (specifier) facts.named.set(specifier[2] ?? specifier[1]!, { local: specifier[1]!, ...(match[2] === undefined ? {} : { from: match[2] }), tags });
    }
  });
  statements(/\bexport\s+(?:type\s+)?\*\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*)\s+from\s+["']([^"']+)["']/gu, (match, tags) => {
    facts.namespaces.set(match[1]!, tags);
  });
  statements(/\bexport\s+(?:type\s+)?\*\s+from\s+["']([^"']+)["']/gu, (match, tags) => {
    facts.stars.push({ from: match[1]!, tags });
  });
  return facts;
}

const hasTag = (tags: Tags) => tags.experimental || tags.deprecated;
const inherit = (inner: Tags, statement: Tags): Tags => hasTag(inner) || !hasTag(statement) ? inner : statement;

/**
 * Reads the declared tags of one exported symbol of a subpath from its declaration files, starting at the
 * subpath's entry file.
 */
export function declaredSymbolMaturity(packageRoot: string, entrypoint: string, symbol: string, subpathMaturity?: string): { maturity?: SymbolMaturity; deprecated?: true } | undefined {
  const realRoot = realpathSync(packageRoot);
  const cache = new Map<string, FileFacts | undefined>();
  const facts = (file: string): FileFacts | undefined => {
    if (!cache.has(file)) cache.set(file, isContainedRegularFile(packageRoot, realRoot, file) ? fileFacts(readFileSync(file, "utf8")) : undefined);
    return cache.get(file);
  };
  let budget = 256;
  const find = (file: string, name: string): Tags | undefined => {
    if (budget-- <= 0) return undefined;
    const known = facts(file);
    if (!known) return undefined;
    const declared = known.declared.get(name);
    if (declared) return { experimental: declared.some((tags) => tags.experimental), deprecated: declared.some((tags) => tags.deprecated) };
    const named = known.named.get(name);
    if (named) {
      const target = named.from === undefined ? undefined : resolveDeclarationFile(packageRoot, realRoot, file, named.from);
      const inner = target === undefined ? undefined : find(target, named.local);
      return inner && inherit(inner, named.tags);
    }
    const space = known.namespaces.get(name);
    if (space) return space;
    for (const star of known.stars) {
      const target = resolveDeclarationFile(packageRoot, realRoot, file, star.from);
      const inner = target === undefined ? undefined : find(target, name);
      if (inner) return inherit(inner, star.tags);
    }
    return undefined;
  };
  const tags = find(entrypoint, symbol);
  if (!tags) return undefined;
  const maturity = tags.experimental ? "experimental" : subpathMaturity === "stable" || subpathMaturity === "testing" || subpathMaturity === "experimental" ? subpathMaturity : undefined;
  return { ...(maturity ? { maturity } : {}), ...(tags.deprecated ? { deprecated: true as const } : {}) };
}
