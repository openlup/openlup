import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { digestKeyForPath } from "./ci-vitest-duration-keys.ts";

// Match Vitest project/file summaries, leaving individual cases and skipped files alone.
const FILE_TIMING = /(?:^|\s)[✓❯]\s+(?:(\S+)\s+)?(\S+)\s+\(\d+ tests?[^)]*\)\s+(\d+)\s*ms\s*$/u;
const TEST_PATH = /^(?!\/)(?!.*(?:^|\/)\.\.?\/)[\w@./[\]-]+\.(?:test|spec)\.[cm]?[jt]sx?$/u;
const ROOT_PROJECTS = new Set(["unit-pure", "node", "node-isolated", "node-forks", "dom"]); // Project names in vitest.config.ts.
export const MIN_MEDIAN_RUNS = 5;
export const DEFAULT_MEDIAN_ARCH = "arm64";
const ALLOWED_EVENTS = new Set(["merge_group", "push"]);
const byCodeUnits = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

function readFileTimings(log, files) {
  const timings = new Map();
  // The hosted log CLI can render escape bytes as a visible caret sequence.
  for (const line of stripVTControlCharacters(log.replaceAll("^[[", "\u001b[")).split(/\r?\n/u)) {
    const match = FILE_TIMING.exec(line);
    if (!match) continue;
    const [, label, file, raw] = match;
    if (!files.has(file) || !TEST_PATH.test(file)) continue;
    const project = label?.replace(/^\|(.+)\|$/u, "$1");
    if (project !== undefined && !ROOT_PROJECTS.has(project)) {
      throw new Error(`Unrecognized Vitest project ${JSON.stringify(project)} in file timing for ${file}. Expected unit-pure, node, node-isolated, node-forks, or dom.`);
    }
    const duration = Number(raw);
    if (!Number.isSafeInteger(duration)) continue;
    timings.set(file, Math.max(timings.get(file) ?? 1, duration));
  }
  return timings;
}

function deduplicateDurationAliases(durations, files) {
  let removedAliases = 0;
  for (const file of files) {
    const digest = digestKeyForPath(file);
    if (!durations.has(file) || !durations.has(digest)) continue;
    // Keep the plain key while retaining the higher timeout ceiling until a live measurement updates it.
    durations.set(file, Math.max(durations.get(file), durations.get(digest)));
    durations.delete(digest);
    removedAliases += 1;
  }
  return removedAliases;
}

export function refreshShardWeights(log, manifest, files) {
  const measured = readFileTimings(log, files);
  if (measured.size === 0) throw new Error("No root Vitest file timings found in the input log.");
  const liveKeys = new Set(files);
  for (const file of files) liveKeys.add(digestKeyForPath(file));
  const durations = new Map(Object.entries(manifest.durationsMs).filter(([key]) => liveKeys.has(key)));
  deduplicateDurationAliases(durations, files);
  for (const [file, duration] of measured) {
    // Preserve existing keys and use the manifest's neutral key form for new ones.
    const digest = digestKeyForPath(file);
    if (durations.has(file)) {
      durations.set(file, duration);
      durations.delete(digest);
    } else {
      durations.set(digest, duration);
    }
  }
  const durationsMs = Object.fromEntries([...durations.keys()].sort(byCodeUnits).map(file => [file, durations.get(file)]));
  return { measured: measured.size, weights: { schemaVersion: 1, defaultDurationMs: manifest.defaultDurationMs, durationsMs } };
}

export function computeMedian(values) {
  const sorted = values.filter((v) => typeof v === "number" && Number.isFinite(v) && v >= 0).sort((a, b) => a - b);
  if (sorted.length === 0) throw new Error("Cannot compute median of an empty sample set.");
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

export function parseRefreshMedianArgs(argv) {
  let runs = MIN_MEDIAN_RUNS, arch = DEFAULT_MEDIAN_ARCH, write = false, weightsPath = "config/vitest-shard-weights.json", inputDir = null;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i], [flag, inline] = arg.includes("=") ? [arg.slice(0, arg.indexOf("=")), arg.slice(arg.indexOf("=") + 1)] : [arg, null];
    const value = () => inline ?? argv[++i] ?? "";
    if (arg === "--refresh-weights-median") continue;
    else if (flag === "--runs") runs = Number(value());
    else if (flag === "--arch") arch = value();
    else if (flag === "--weights") weightsPath = value();
    else if (flag === "--input-dir") inputDir = value();
    else if (arg === "--write") write = true;
    else throw new Error(`Unknown option for --refresh-weights-median: ${arg}`);
  }
  if (!Number.isInteger(runs) || runs < MIN_MEDIAN_RUNS) throw new Error(`--runs must be an integer >= ${MIN_MEDIAN_RUNS}, received: ${String(runs)}`);
  if (!arch) throw new Error("--arch requires a non-empty architecture value");
  if (!weightsPath) throw new Error("--weights requires a non-empty file path");
  if (inputDir === "") throw new Error("--input-dir requires a non-empty directory path");
  return { runs, arch, write, weightsPath, inputDir };
}

export function refreshShardWeightsFromArtifacts(runs, manifest, files, { minRuns = MIN_MEDIAN_RUNS, arch = DEFAULT_MEDIAN_ARCH } = {}) {
  if (!Number.isInteger(minRuns) || minRuns < MIN_MEDIAN_RUNS) throw new Error(`minRuns must be an integer >= ${MIN_MEDIAN_RUNS}, received: ${String(minRuns)}`);
  const samples = new Map();
  let matchingRuns = 0;
  for (const run of Array.isArray(runs) ? runs : []) {
    if (!run || !ALLOWED_EVENTS.has(run.event) || run.conclusion !== "success") continue;
    const runTimings = new Map();
    for (const shard of Array.isArray(run.shards) ? run.shards : []) {
      if (shard?.schemaVersion !== 1 || shard.arch !== arch || !Array.isArray(shard.files)) continue;
      for (const e of shard.files) {
        if (typeof e?.path !== "string" || !files.has(e.path) || !TEST_PATH.test(e.path) || typeof e?.durationMs !== "number" || !Number.isFinite(e.durationMs) || e.durationMs < 0) continue;
        runTimings.set(e.path, Math.max(runTimings.get(e.path) ?? 1, Math.max(1, Math.round(e.durationMs))));
      }
    }
    if (runTimings.size === 0) continue;
    matchingRuns += 1;
    for (const [file, ms] of runTimings) samples.set(file, [...(samples.get(file) ?? []), ms]);
  }
  if (matchingRuns < minRuns) throw new Error(`Need at least ${minRuns} green merge_group/push runs for arch=${arch}, found ${matchingRuns}.`);
  if (samples.size === 0) throw new Error(`No live Vitest duration entries found across ${matchingRuns} run(s) for arch=${arch}.`);
  const liveKeys = new Set(files);
  for (const file of files) liveKeys.add(digestKeyForPath(file));
  const original = Object.entries(manifest.durationsMs);
  const retained = original.filter(([key]) => liveKeys.has(key));
  const durations = new Map(retained);
  const removedAliases = deduplicateDurationAliases(durations, files);
  for (const [file, list] of samples) {
    const median = Math.max(1, Math.round(computeMedian(list)));
    const digest = digestKeyForPath(file);
    if (durations.has(file)) {
      durations.set(file, median);
      durations.delete(digest);
    } else {
      durations.set(digest, median);
    }
  }
  const durationsMs = Object.fromEntries([...durations.keys()].sort(byCodeUnits).map((k) => [k, durations.get(k)]));
  return { runsUsed: matchingRuns, measured: samples.size, pruned: original.length - retained.length + removedAliases, weights: { schemaVersion: 1, defaultDurationMs: manifest.defaultDurationMs, durationsMs } };
}

function readJsonFile(filePath) {
  try {
    return JSON.parse(readFileSync(filePath, "utf8"));
  } catch (error) {
    throw new Error(`Failed to parse duration JSON ${filePath}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function readShardJsonFiles(dir, { excludePath = null } = {}) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => byCodeUnits(a.name, b.name))) {
    const full = join(dir, entry.name);
    if (full === excludePath) continue;
    if (entry.isDirectory()) out.push(...readShardJsonFiles(full, { excludePath }));
    else if (entry.name.endsWith(".json")) out.push(readJsonFile(full));
  }
  return out;
}

export function loadDurationRunsFromDirectory(inputDir) {
  const runs = [];
  for (const entry of readdirSync(inputDir, { withFileTypes: true }).sort((a, b) => byCodeUnits(a.name, b.name))) {
    const full = join(inputDir, entry.name);
    if (entry.isDirectory()) {
      const metaPath = join(full, "run.json");
      if (!existsSync(metaPath)) {
        throw new Error(`Run directory ${full} is missing required run.json metadata (expected { event, conclusion }).`);
      }
      const meta = readJsonFile(metaPath);
      if (!meta || typeof meta !== "object" || Array.isArray(meta) || typeof meta.event !== "string" || !meta.event || typeof meta.conclusion !== "string" || !meta.conclusion) {
        throw new Error(`Run metadata ${metaPath} must be an object with non-empty string event and conclusion fields.`);
      }
      const shards = readShardJsonFiles(full, { excludePath: metaPath }).filter((doc) => doc?.schemaVersion === 1 && Array.isArray(doc.files));
      runs.push({ ...meta, shards });
    } else if (entry.name.endsWith(".json")) {
      const parsed = readJsonFile(full);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || !Array.isArray(parsed.shards) || typeof parsed.event !== "string" || !parsed.event || typeof parsed.conclusion !== "string" || !parsed.conclusion) {
        throw new Error(`Duration run file ${full} must contain { event, conclusion, shards: [...] }; bare shard JSON files without run metadata are not accepted.`);
      }
      runs.push(parsed);
    }
  }
  return runs;
}

export function fetchDurationRunsFromGh({ runs = MIN_MEDIAN_RUNS, arch = DEFAULT_MEDIAN_ARCH, workflow = "published-tree-ci.yml", execImpl = execFileSync } = {}) {
  const limit = String(Math.max(runs * 4, 20));
  const byId = new Map();
  for (const event of ALLOWED_EVENTS) {
    const listed = JSON.parse(execImpl("gh", ["run", "list", "--workflow", workflow, "--status", "completed", "--event", event, "--limit", limit, "--json", "databaseId,event,conclusion,createdAt"], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 }));
    if (!Array.isArray(listed)) throw new Error(`gh run list (--event ${event}) did not return a JSON array.`);
    for (const item of listed) {
      if (!ALLOWED_EVENTS.has(item?.event) || item?.conclusion !== "success") continue;
      if (!Number.isSafeInteger(item?.databaseId) || item.databaseId <= 0) {
        throw new Error(`gh run list (--event ${event}) returned an invalid databaseId: ${String(item?.databaseId)}`);
      }
      if (!byId.has(item.databaseId)) byId.set(item.databaseId, item);
    }
  }
  const candidates = [...byId.values()].sort((a, b) => {
    const aTime = Date.parse(a?.createdAt ?? "");
    const bTime = Date.parse(b?.createdAt ?? "");
    if (Number.isFinite(aTime) && Number.isFinite(bTime) && bTime !== aTime) return bTime - aTime;
    return b.databaseId - a.databaseId;
  });
  const collected = [], tempRoot = mkdtempSync(join(tmpdir(), "ci-vitest-durations-"));
  try {
    for (const item of candidates) {
      if (collected.length >= runs) break;
      const runDir = join(tempRoot, String(item.databaseId));
      try { execImpl("gh", ["run", "download", String(item.databaseId), "--pattern", "vitest-durations-*", "--dir", runDir], { stdio: "pipe" }); } catch { continue; }
      const shards = readShardJsonFiles(runDir).filter((doc) => doc?.schemaVersion === 1 && doc.arch === arch && Array.isArray(doc.files));
      if (shards.length > 0) collected.push({ runId: item.databaseId, event: item.event, conclusion: item.conclusion, shards });
    }
  } finally { rmSync(tempRoot, { recursive: true, force: true }); }
  return collected;
}
