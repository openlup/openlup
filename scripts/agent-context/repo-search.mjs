import { METHODS } from "node:http";
import { basename, isAbsolute, posix } from "node:path";
import { checkedProviderMethod, isSourceEntrypoint } from "../documentation-endpoint-catalogue.ts";
import { createRepositoryCorpus, repositoryLines } from "./repo-corpus.mjs";
import { endpointCatalogueHits, endpointPattern, exactPathHits, hasExactDeclaration, rankLexical, selectEvidence } from "./repo-rank.mjs";

const defaultLimit = 8;
const maxLimit = 50;
const failureReasons = new Set(["changed-during-read", "read-failed", "outside-worktree", "unmerged"]);
const unavailablePaths = new Set(["missing", "sparse", "unmerged", "read-failed", "changed-during-read", "outside-worktree", "symlink-ancestor"]);
const pathLike = /^(?:[^\s]+\/[^\s]+|[^.\s]+\.[^\s.]+)$/u;
const symbolRun = /^[\p{L}\p{N}$]+$/u;
const standaloneIdentifier = /^[\p{L}_$][\p{L}\p{N}_$]*$/u;
const versionLike = /\bv?\d+\.\d+(?:\.\d+)?\b/u;

function looksLikeSymbol(literal) {
  const runs = literal.split("_");
  if (!runs.every(run => symbolRun.test(run))) return false;
  return runs.length > 1
    || literal.slice(1, -1).includes("$")
    || /^[A-Z]{2}[\dA-Z]*$/u.test(literal)
    || /[a-z][A-Z]/u.test(literal);
}

function normalizePath(path) {
  return path.replace(/^\.\//u, "");
}

function sourceEndpointHits(entries, source, address, method) {
  let evidence = "check the source for methods";
  if (method) {
    const tracked = new Map(entries.filter(entry => entry.tracked).map(entry => [entry.path, entry]));
    const readSource = path => {
      const entry = tracked.get(path);
      if (entry?.disposition !== "text") throw new Error("Unavailable catalogue source");
      return Array.from(repositoryLines(entry), row => row.line).join("\n");
    };
    try {
      evidence = checkedProviderMethod(address, method, [...tracked.keys()], readSource);
    } catch {
      // A missing, changed or unreadable method owner leaves the method unverified.
      return [];
    }
    if (!evidence) return [];
    evidence = `${method} ${evidence}`;
  }
  return exactPathHits([source], source.path, 1)
    .map(hit => ({ ...hit, reason: `exact HTTP source entrypoint; ${evidence}; verify host activation` }));
}

function queryIntent(entries, task, limit) {
  const quoted = task.match(/^`([^`]+)`$/u)?.[1];
  const literal = quoted ?? task;
  const path = normalizePath(literal);
  const filename = !path.includes("/");
  const matches = entries.filter(entry => entry.path === path || (filename && basename(entry.path) === path));
  if (matches.length) return { type: "path", entries: matches };
  const catalogueHits = endpointCatalogueHits(entries, literal, limit);
  if (catalogueHits) return { type: "endpoint", hits: catalogueHits };
  const endpoint = endpointPattern.exec(literal);
  if (endpoint) {
    const [, method, address] = endpoint;
    const sourcePath = `${address.slice(1)}.ts`;
    const source = isSourceEntrypoint(sourcePath) && entries.find(entry => entry.path === sourcePath && entry.tracked
      && entry.role === "source" && entry.disposition === "text");
    if (source) return { type: "endpoint", hits: sourceEndpointHits(entries, source, address, method) };
    if (method && METHODS.includes(method)) return { type: "endpoint", hits: [] };
  }
  const parts = literal.split(".");
  const qualified = parts.length > 1 && parts.every(part => /^[\p{L}_$][\p{L}\p{N}_$]*$/u.test(part));
  if (qualified || (quoted && !literal.includes("/")) || looksLikeSymbol(literal)) return { type: "symbol", literal };
  if (!versionLike.test(literal) && pathLike.test(literal)) return { type: "path", entries: [] };
  if (standaloneIdentifier.test(literal) && hasExactDeclaration(entries, literal)) return { type: "symbol", literal };
  return { type: "prose", includeHistory: versionLike.test(task) || /\b(?:changelog|history|release notes)\b/iu.test(task) };
}

function coverageReport(entries, vector) {
  const dispositions = {};
  let lexicalFiles = 0;
  let lexicalSpans = 0;
  let failedPaths = 0;
  let trackedPaths = 0;
  let workingFiles = 0;
  for (const entry of entries) {
    if (entry.tracked) trackedPaths++;
    else workingFiles++;
    dispositions[entry.disposition] = (dispositions[entry.disposition] ?? 0) + 1;
    if (entry.disposition === "text") {
      lexicalFiles++;
      lexicalSpans += entry.spans.length;
    }
    if (failureReasons.has(entry.disposition)) failedPaths++;
  }
  return {
    trackedPaths, workingFiles, dispositions, failedPaths,
    lexical: { eligibleFiles: lexicalFiles, indexedFiles: lexicalFiles, eligibleSpans: lexicalSpans, indexedSpans: lexicalSpans },
    vector,
  };
}

function notesFor(coverage, exactMiss = false, mentionVectors = true) {
  const { dispositions, failedPaths, vector } = coverage;
  const notes = [];
  if (failedPaths) notes.push(`${failedPaths} paths could not be fully read. See repo status for dispositions.`);
  if (dispositions.oversized) notes.push(`${dispositions.oversized} oversized files are searchable by path only.`);
  if (mentionVectors && vector?.fallbackReason) notes.push(vector.fallbackReason);
  if (exactMiss) notes.push("No live exact match in the selected checkout scope.");
  return notes;
}

function heading(snapshot) {
  const { root, revision, includesWorkingFiles, corpusPolicyVersion } = snapshot;
  return { root, revision, includesWorkingFiles, corpusPolicyVersion };
}

function validateStatusDirectory(directory) {
  if (directory === undefined || directory === ".") return "";
  if (typeof directory !== "string" || isAbsolute(directory) || directory.includes("\\") || directory.split("/").includes("..")) {
    throw new Error("Status directory must be relative to the selected checkout.");
  }
  return normalizePath(posix.normalize(directory)).replace(/\/$/u, "");
}



function defaultSemantic() {
  let load;
  return async (root) => {
    load ??= import("./repo-semantic.mjs").then(({ createRepositorySemantic }) => createRepositorySemantic(root));
    return load;
  };
}

export function createRepositorySearch(root, { createSemantic = defaultSemantic() } = {}) {
  const corpus = createRepositoryCorpus(root);
  async function semantic(snapshot, options) {
    try {
      return await (await createSemantic(root)).reconcile(snapshot, options);
    } catch (error) {
      if (error.code !== "ERR_MODULE_NOT_FOUND") throw error;
      const eligibleSpans = snapshot.entries.reduce((count, entry) => count + (entry.tracked ? entry.spans.length : 0), 0);
      return { hits: [], coverage: { eligibleSpans, indexedSpans: 0, pendingSpans: eligibleSpans, fallbackReason: "Semantic preparation is unavailable." } };
    }
  }

  async function search(task, { limit = defaultLimit, includeWorkingFiles = false, hybrid = false } = {}) {
    if (typeof task !== "string" || !task.trim() || task.length > 1000) throw new Error("Search task must contain 1 to 1000 characters.");
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > maxLimit) throw new Error(`Search limit must be between 1 and ${maxLimit}.`);
    const query = task.trim();
    for (let attempt = 0; attempt < 2; attempt++) {
      const snapshot = corpus.snapshot({ includeWorkingFiles });
      const intent = queryIntent(snapshot.entries, query, limit);
      const exact = intent.type !== "prose";
      const entries = new Map(snapshot.entries.map(entry => [entry.path, entry]));
      const candidates = intent.type === "endpoint" ? intent.hits
        : intent.type === "path"
        ? exactPathHits(intent.entries.filter(entry => !unavailablePaths.has(entry.disposition)), query, limit)
        : rankLexical(snapshot.entries, query, intent, limit);
      const vectors = hybrid && !exact ? await semantic(snapshot, { query, limit }) : undefined;
      const result = selectEvidence(candidates, vectors?.hits, snapshot.entries, limit, intent);
      const mode = exact ? "exact" : result.some(hit => hit.reason.includes("semantic")) ? "hybrid" : "lexical";
      if (!corpus.isCurrent(snapshot)) continue;
      const hits = result.filter(hit => corpus.verify(entries.get(hit.path)));
      if (hits.length !== result.length) continue;
      const coverage = coverageReport(snapshot.entries, vectors?.coverage);
      return { ...heading(snapshot), mode, hits, coverage, notes: notesFor(coverage, exact && !hits.length, hybrid) };
    }
    return {
      ...heading(corpus.snapshot({ includeWorkingFiles })),
      mode: "lexical", hits: [], coverage: null,
      notes: ["The checkout changed during both searches. Retry against a settled checkout."],
    };
  }

  async function status({ directory, reason, includeWorkingFiles = false } = {}) {
    const prefix = validateStatusDirectory(directory);
    const snapshot = corpus.snapshot({ includeWorkingFiles });
    const vectors = await semantic(snapshot, {});
    const entries = [];
    for (const entry of snapshot.entries) {
      if (prefix && entry.path !== prefix && !entry.path.startsWith(`${prefix}/`)) continue;
      if (reason && entry.disposition !== reason) continue;
      const { path, tracked, role, disposition, lineCount, spans } = entry;
      entries.push({ path, tracked, role, disposition, lineCount, spans: spans.length });
    }
    const coverage = coverageReport(snapshot.entries, vectors.coverage);
    return { ...heading(snapshot), coverage, entries, notes: notesFor(coverage) };
  }
  return { search, status };
}

export function searchRepository(root, task, options) {
  return createRepositorySearch(root).search(task, options);
}

export function repositoryStatus(root, options) {
  return createRepositorySearch(root).status(options);
}
