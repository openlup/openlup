import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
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

export function refreshShardWeights(log, manifest, files) {
  const measured = readFileTimings(log, files);
  if (measured.size === 0) throw new Error("No root Vitest file timings found in the input log.");
  const liveKeys = new Set(files);
  for (const file of files) liveKeys.add(digestKeyForPath(file));
  const durations = new Map(Object.entries(manifest.durationsMs).filter(([key]) => liveKeys.has(key)));
  for (const [file, duration] of measured) {
    // Preserve existing keys and use the manifest's neutral key form for new ones.
    durations.set(durations.has(file) ? file : digestKeyForPath(file), duration);
  }
  const durationsMs = Object.fromEntries([...durations.keys()].sort().map(file => [file, durations.get(file)]));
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
    if (!run || (run.event !== undefined && !ALLOWED_EVENTS.has(run.event)) || (run.conclusion !== undefined && run.conclusion !== "success")) continue;
    const runTimings = new Map();
    let matched = false;
    for (const shard of Array.isArray(run.shards) ? run.shards : []) {
      if (shard?.schemaVersion !== 1 || shard.arch !== arch || !Array.isArray(shard.files)) continue;
      matched = true;
      for (const e of shard.files) {
        if (typeof e?.path !== "string" || !files.has(e.path) || !TEST_PATH.test(e.path) || typeof e?.durationMs !== "number" || !Number.isFinite(e.durationMs) || e.durationMs < 0) continue;
        runTimings.set(e.path, Math.max(runTimings.get(e.path) ?? 1, Math.max(1, Math.round(e.durationMs))));
      }
    }
    if (!matched) continue;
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
  for (const [file, list] of samples) durations.set(durations.has(file) ? file : digestKeyForPath(file), Math.max(1, Math.round(computeMedian(list))));
  const durationsMs = Object.fromEntries([...durations.keys()].sort(byCodeUnits).map((k) => [k, durations.get(k)]));
  return { runsUsed: matchingRuns, measured: samples.size, pruned: original.length - retained.length, weights: { schemaVersion: 1, defaultDurationMs: manifest.defaultDurationMs, durationsMs } };
}

function readShardJsonFiles(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...readShardJsonFiles(full));
    else if (entry.name.endsWith(".json")) { try { out.push(JSON.parse(readFileSync(full, "utf8"))); } catch { continue; } }
  }
  return out;
}

export function loadDurationRunsFromDirectory(inputDir) {
  return readShardJsonFiles(inputDir).flatMap((p) => Array.isArray(p?.shards) ? [p] : p?.schemaVersion === 1 && Array.isArray(p.files) ? [{ shards: [p] }] : []);
}

export function fetchDurationRunsFromGh({ runs = MIN_MEDIAN_RUNS, arch = DEFAULT_MEDIAN_ARCH, workflow = "published-tree-ci.yml", execImpl = execFileSync } = {}) {
  const listed = JSON.parse(execImpl("gh", ["run", "list", "--workflow", workflow, "--status", "completed", "--limit", String(Math.max(runs * 4, 20)), "--json", "databaseId,event,conclusion"], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 }));
  if (!Array.isArray(listed)) throw new Error("gh run list did not return a JSON array.");
  const collected = [], tempRoot = mkdtempSync(join(tmpdir(), "ci-vitest-durations-"));
  try {
    for (const item of listed.filter((r) => ALLOWED_EVENTS.has(r?.event) && r?.conclusion === "success")) {
      if (collected.length >= runs) break;
      const runDir = join(tempRoot, String(item.databaseId));
      try { execImpl("gh", ["run", "download", String(item.databaseId), "--pattern", "vitest-durations-*", "--dir", runDir], { stdio: "pipe" }); } catch { continue; }
      const shards = readShardJsonFiles(runDir).filter((doc) => doc?.schemaVersion === 1 && doc.arch === arch && Array.isArray(doc.files));
      if (shards.length > 0) collected.push({ runId: item.databaseId, event: item.event, conclusion: item.conclusion, shards });
    }
  } finally { rmSync(tempRoot, { recursive: true, force: true }); }
  return collected;
}
