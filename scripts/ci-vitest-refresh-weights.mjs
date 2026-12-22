import { stripVTControlCharacters } from "node:util";
import { digestKeyForPath } from "./ci-vitest-duration-keys.ts";

// Match Vitest project/file summaries, leaving individual cases and skipped files alone.
const FILE_TIMING = /(?:^|\s)[✓❯]\s+(?:(\S+)\s+)?(\S+)\s+\(\d+ tests?[^)]*\)\s+(\d+)\s*ms\s*$/u;
const TEST_PATH = /^(?!\/)(?!.*(?:^|\/)\.\.?\/)[\w@./[\]-]+\.(?:test|spec)\.[cm]?[jt]sx?$/u;
const ROOT_PROJECTS = new Set(["unit-pure", "node", "node-isolated", "node-forks", "dom"]); // Project names in vitest.config.ts.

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
  const durations = new Map(
    Object.entries(manifest.durationsMs).filter(([key]) => liveKeys.has(key)),
  );
  for (const [file, duration] of measured) {
    // Preserve existing keys and use the manifest's neutral key form for new ones.
    durations.set(durations.has(file) ? file : digestKeyForPath(file), duration);
  }
  const durationsMs = Object.fromEntries([...durations.keys()].sort().map(file => [file, durations.get(file)]));
  return { measured: measured.size, weights: { schemaVersion: 1, defaultDurationMs: manifest.defaultDurationMs, durationsMs } };
}
