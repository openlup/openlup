import { EXAMPLE_LISTENER_LINE, HTTP_ENDPOINTS_PATH } from "../documentation-endpoint-catalogue.ts";
import { repositoryLines } from "./repo-corpus.mjs";

const ignoredWords = new Set(["a", "an", "and", "are", "by", "do", "does", "for", "from", "how", "in", "is", "of", "on", "or", "the", "to", "what", "with", "czy", "dla", "gdzie", "i", "jak", "jest", "na", "oraz", "po", "przez", "się", "w", "z"]);
const normalizedSpans = new WeakMap();
const lexicalCandidateFloor = 32;

function splitIdentifiers(text) {
  return text.replace(/([\p{Lu}])([\p{Lu}][\p{Ll}])/gu, "$1 $2").replace(/([\p{Ll}\p{N}])([\p{Lu}])/gu, "$1 $2").toLowerCase();
}

function termsFor(text) {
  return splitIdentifiers(text).match(/[\p{L}\p{N}]{2,}/gu) ?? [];
}

function escapePattern(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function scoreOrder(left, right) {
  return right.score - left.score || left.path.localeCompare(right.path, "en") || (left.start ?? 0) - (right.start ?? 0);
}

function spanHit(span, reason, score) {
  const { id, path, start, end, title, role, contentId } = span;
  return { id, path, start, end, title: title.slice(0, 180), role, contentId, reason, score };
}

export function exactPathHits(entries, query, limit) {
  const direct = query.replace(/^`|`$/gu, "").replace(/^\.\//u, "");
  return entries
    .slice(0, limit)
    .map(entry => {
      const match = entry.path === direct ? "exact path" : "exact filename";
      if (!entry.spans.length) return { path: entry.path, role: entry.role, reason: `${match}; ${entry.disposition}`, score: 1 };
      return spanHit(entry.spans[0], match, 1);
    });
}

export const endpointPattern = /^(?:([A-Z]+(?:-[A-Z]+)*) )?(\/[^\s`|]*)$/u;
const actionName = /^\w+(?:\.\w+)+$/u;
const routeRow = /^\| `([^`]+)` \| ([^|]+) \|/u;
const actionHeader = /^\| ([A-Z]+) path \| Purpose \| Admission class \| Availability \| Handler or dispatch \|$/u;

function catalogueRouteMethods(line, query, literal, managedMethod) {
  if (query && line === EXAMPLE_LISTENER_LINE) {
    const listener = [...line.matchAll(/`([A-Z]+) (\/[^`]+)`/gu)].find(([, , address]) => address === query[2]);
    return listener && [listener[1]];
  }
  const row = routeRow.exec(line);
  const route = row && endpointPattern.exec(row[1]);
  if (!route) return undefined;
  const [, rowMethod, address] = route;
  if (query ? address !== query[2] : !managedMethod || address.split("/").at(-1) !== literal) return undefined;
  if (rowMethod) return [rowMethod];
  return managedMethod ? [managedMethod] : row[2].trim().split(/,\s*/u);
}

// A source row locates its conditions and witnesses, without asserting a live mount.
export function endpointCatalogueHits(entries, literal, limit) {
  const query = endpointPattern.exec(literal);
  if (!query && !actionName.test(literal)) return undefined;
  const catalogue = entries.find(entry => entry.path === HTTP_ENDPOINTS_PATH && entry.tracked);
  if (!catalogue) return undefined;
  const method = query?.[1];
  const hits = [];
  let known = false;
  let managedMethod;
  let generated = false;
  for (const { line, number, span } of repositoryLines(catalogue)) {
    if (line === "<!-- http-endpoints:start -->") generated = true;
    if (line === "<!-- http-endpoints:end -->") return known ? hits : undefined;
    if (!generated) continue;
    if (!line.startsWith("|")) managedMethod = undefined;
    const header = actionHeader.exec(line);
    if (header) managedMethod = header[1];
    const methods = catalogueRouteMethods(line, query, literal, managedMethod);
    if (!methods) continue;
    known = true;
    if (method && !methods.includes(method)) continue;
    const id = JSON.stringify([span.path, span.contentId, number, number]);
    hits.push(spanHit({ ...span, id, start: number, end: number }, "exact HTTP endpoint in the source catalogue; verify host activation", 1));
    if (hits.length === limit) return hits;
  }
  return known ? hits : undefined;
}

function exactPatterns(symbol, indentation = "[ \\t]*") {
  const literal = escapePattern(symbol);
  const boundary = "[\\p{L}\\p{N}_$]";
  const occurrence = new RegExp(`(?<!${boundary})${literal}(?!${boundary})`, "u");
  const definition = new RegExp(`^${indentation}(?:(?:export|default|declare|async|abstract|public|private|pub) +)*(?:function|class|type|interface|enum|const|let|var|def|fn|func|struct|trait)\\s+${literal}(?!${boundary})`, "mu");
  const sqlDeclaration = new RegExp(`^[ \\t]*create (?:or replace )?(?:function|procedure|table|view)\\s+(?:[\\w"]+\\.)?"?${literal}(?!${boundary})`, "imu");
  return { occurrence, definition, sqlDeclaration };
}

function declares(span, { definition, sqlDeclaration }) {
  return definition.test(span.text) || (span.role === "sql" && sqlDeclaration.test(span.text));
}

export function hasExactDeclaration(entries, symbol) {
  // A local binding can also be a topic word. Require a top-level declaration to infer exact intent.
  const patterns = exactPatterns(symbol, "");
  return entries.some(entry => ["source", "sql", "test"].includes(entry.role) &&
    entry.spans.some(span => span.text.includes(symbol) && declares(span, patterns)));
}

function rankExact(entries, symbol) {
  const patterns = exactPatterns(symbol);
  const hits = [];
  for (const entry of entries) {
    for (const span of entry.spans) {
      if (!span.text.includes(symbol) || !patterns.occurrence.test(span.text)) continue;
      const defines = declares(span, patterns);
      const active = entry.role !== "generated" && entry.role !== "history";
      hits.push(spanHit(span,
        defines ? "declaration syntax for exact identifier; verify source" : "literal identifier occurrence; unverified",
        (defines ? 10 : 1) + (active ? 2 : 0)));
    }
  }
  return hits.sort(scoreOrder);
}

function normalizedSpan(span) {
  if (!normalizedSpans.has(span)) {
    const body = splitIdentifiers(span.text);
    const headingTerms = new Set(termsFor(`${span.title} ${span.path}`));
    normalizedSpans.set(span, { body, headingTerms, length: Math.max(1, body.length) });
  }
  return normalizedSpans.get(span);
}

function rankProse(entries, query, includeHistory, limit) {
  const queryTerms = new Set(termsFor(query).filter(term => !ignoredWords.has(term)));
  if (!queryTerms.size) return [];
  const terms = [...queryTerms];
  const matcher = new RegExp(`(?<![\\p{L}\\p{N}])(?:${terms.join("|")})(?![\\p{L}\\p{N}])`, "gu");
  const literal = includeHistory && query.match(/\bv?\d+\.\d+(?:\.\d+)?\b/u)?.[0];
  const version = literal && new RegExp(`(?<![\\w.])v?${escapePattern(literal.replace(/^v/u, ""))}(?!\\w|\\.\\d)`, "u");
  const documentFrequency = new Map();
  const candidates = [];
  let corpusLength = 0;
  let corpusSpans = 0;
  for (const entry of entries) {
    for (const span of entry.spans) {
      const { body, headingTerms, length } = normalizedSpan(span);
      corpusLength += length;
      corpusSpans++;
      const freqs = new Map();
      if (terms.some(word => body.includes(word))) {
        for (const [word] of body.matchAll(matcher)) freqs.set(word, (freqs.get(word) ?? 0) + 1);
      }
      for (const word of headingTerms) {
        if (queryTerms.has(word)) freqs.set(word, (freqs.get(word) ?? 0) + 4);
      }
      const exactVersion = version && (version.test(span.text) || version.test(span.path));
      if (!freqs.size && !exactVersion) continue;
      for (const word of freqs.keys()) documentFrequency.set(word, (documentFrequency.get(word) ?? 0) + 1);
      candidates.push({ span, freqs, length, exactVersion });
    }
  }
  const average = Math.max(1, corpusLength / Math.max(1, corpusSpans));
  const ranked = candidates.map(({ span, freqs, length, exactVersion }) => {
    let score = 0;
    for (const [word, frequency] of freqs) {
      const df = documentFrequency.get(word);
      const idf = Math.log1p((corpusSpans - df + 0.5) / (df + 0.5));
      score += idf * (frequency * 2.2) / (frequency + 1.2 * (0.25 + 0.75 * length / average));
    }
    score *= Math.max(1, freqs.size) / queryTerms.size;
    if (exactVersion) score += 12;
    if (!includeHistory && (span.role === "generated" || span.role === "history")) score *= 0.25;
    return spanHit(span, exactVersion ? "literal version and lexical terms" : "BM25 lexical terms", score);
  }).sort(scoreOrder);

  // Pool distinct files so a large document cannot exhaust hybrid candidates.
  return distinctEvidence(ranked, Math.max(lexicalCandidateFloor, limit * 2), false);
}

export function rankLexical(entries, query, intent, limit) {
  if (intent.type === "symbol") return rankExact(entries, intent.literal);
  return rankProse(entries, query, intent.includeHistory, limit);
}

function distinctEvidence(candidates, limit, exact) {
  const paths = new Set();
  const generated = new Set();
  const results = [];
  for (const hit of candidates) {
    if (paths.has(hit.path)) continue;
    if (!exact && hit.role === "generated" && generated.has(hit.contentId)) continue;
    paths.add(hit.path);
    if (hit.role === "generated" && hit.contentId) generated.add(hit.contentId);
    results.push(hit);
    if (results.length === limit) break;
  }
  return results;
}

function reciprocalRank(lexical, vectors, entries) {
  const fusion = new Map();
  const positions = new Map(vectors.map((candidate, rank) => [candidate.id, rank]));
  for (const [rank, hit] of lexical.entries()) {
    const vectorRank = positions.get(hit.id);
    const score = 1 / (60 + rank + 1) + (vectorRank === undefined ? 0 : 1 / (60 + vectorRank + 1));
    fusion.set(hit.id, { ...hit, score, reason: vectorRank === undefined ? hit.reason : "lexical and semantic ranks" });
  }
  const unmatched = new Set(vectors.map(hit => hit.id).filter(id => !fusion.has(id)));
  for (const entry of entries) {
    for (const span of entry.spans) {
      if (unmatched.has(span.id)) fusion.set(span.id, spanHit(span, "semantic similarity; verify source", 1 / (60 + positions.get(span.id) + 1)));
    }
  }
  return [...fusion.values()].sort(scoreOrder);
}

export function selectEvidence(lexical, vectors, entries, limit, intent) {
  if (intent.type === "endpoint") return lexical;
  const exact = intent.type !== "prose";
  if (!vectors?.length || exact) return distinctEvidence(lexical, limit, exact);
  const fused = reciprocalRank(lexical, vectors, entries);
  // Preserve the best lexical lead before allocating slots by the combined ranks.
  const lead = lexical[0];
  return distinctEvidence(lead ? [lead, ...fused] : fused, limit, false);
}
