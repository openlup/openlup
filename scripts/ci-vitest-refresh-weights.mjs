import { stripVTControlCharacters } from "node:util";
import { digestKeyForPath } from "./ci-vitest-duration-keys.ts";

// Match Vitest project/file summaries, leaving individual cases and skipped files alone.
const FILE_TIMING = /(?:^|\s)[✓❯]\s+(?:node|jsdom)\s+(\S+)\s+\(\d+ tests?[^)]*\)\s+(\d+)\s*ms\s*$/u;
const TEST_PATH = /^(?!\/)(?!.*(?:^|\/)\.\.?\/)[\w@./[\]-]+\.(?:test|spec)\.[cm]?[jt]sx?$/u;

function readFileTimings(log) {
  const timings = new Map();
  // The hosted log CLI can render escape bytes as a visible caret sequence.
  for (const line of stripVTControlCharacters(log.replaceAll("^[[", "\u001b[")).split(/\r?\n/u)) {
    const match = FILE_TIMING.exec(line);
    if (!match || !TEST_PATH.test(match[1])) continue;
    const [, file, raw] = match;
    const duration = Number(raw);
    if (!Number.isSafeInteger(duration)) continue;
    timings.set(file, Math.max(timings.get(file) ?? 1, duration));
  }
  return timings;
}

export function refreshShardWeights(log, manifest, files) {
  const measured = [...readFileTimings(log)].filter(([file]) => files.has(file));
  if (measured.length === 0) throw new Error("No root Vitest file timings found in the input log.");
  const durations = new Map(Object.entries(manifest.durationsMs));
  for (const [file, duration] of measured) {
    // Preserve existing keys and use the manifest's neutral key form for new ones.
    durations.set(durations.has(file) ? file : digestKeyForPath(file), duration);
  }
  const durationsMs = Object.fromEntries([...durations.keys()].sort().map(file => [file, durations.get(file)]));
  return { measured: measured.length, weights: { schemaVersion: 1, defaultDurationMs: manifest.defaultDurationMs, durationsMs } };
}
