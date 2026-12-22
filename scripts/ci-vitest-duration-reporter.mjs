// Writes per-file Vitest duration telemetry JSON when OPENLUP_VITEST_DURATION_REPORT
// is set, and reports early warnings for budget pressure or pinned-weight drift.
import { appendFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { env as processEnvironment } from "node:process";
import { deriveTestTimeoutMs, digestKeyForPath, flatTestTimeoutMs, pinnedFileDurationMs } from "./ci-vitest-duration-keys.ts";

export const DURATION_REPORT_ENV = "OPENLUP_VITEST_DURATION_REPORT";
export const DURATION_SHARD_ENV = "OPENLUP_VITEST_SHARD";
export const DURATION_TOTAL_SHARDS_ENV = "OPENLUP_VITEST_TOTAL_SHARDS";
export const DURATION_REPORT_SCHEMA_VERSION = 1;
export const DURATION_WARN_PRESSURE = 0.75;
export const DURATION_WARN_DRIFT_RATIO = 2.0;
const EMPTY_MANIFEST = Object.freeze({ defaultDurationMs: 0, durationsMs: {} });
const byCodeUnits = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const positiveInt = (v) => (v !== undefined && v !== null && v !== "" && Number.isInteger(Number(v)) && Number(v) > 0 ? Number(v) : null);

function normalizeRepoPath(rootDir, filePath) {
  if (typeof filePath !== "string" || !filePath) return null;
  const rel = relative(rootDir, resolve(rootDir, filePath)).split("\\").join("/");
  return !rel || rel.startsWith("..") || rel.startsWith("/") ? null : rel;
}

function loadWeightsManifest(rootDir, env) {
  try {
    // Fall back to an empty manifest when weights are absent or unreadable so telemetry never breaks a test run.
    const parsed = JSON.parse(readFileSync(resolve(rootDir, env.OPENLUP_VITEST_DURATIONS_FILE?.trim() || "config/vitest-shard-weights.json"), "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return EMPTY_MANIFEST;
    const durationsMs = parsed.durationsMs && typeof parsed.durationsMs === "object" && !Array.isArray(parsed.durationsMs) ? parsed.durationsMs : {};
    const defaultDurationMs = Number.isFinite(parsed.defaultDurationMs) ? parsed.defaultDurationMs : 0;
    return { defaultDurationMs, durationsMs, ...(parsed.toolingDurationsMs && typeof parsed.toolingDurationsMs === "object" ? { toolingDurationsMs: parsed.toolingDurationsMs } : {}) };
  } catch { return EMPTY_MANIFEST; }
}

export function buildDurationReport(testModules, { rootDir = process.cwd(), env = processEnvironment, weightsManifest = loadWeightsManifest(rootDir, env), coverageRun = process.argv.includes("--coverage"), arch = process.arch, node = process.version } = {}) {
  const flatMs = flatTestTimeoutMs(coverageRun, env.CI === "true");
  const files = [];
  for (const mod of testModules ?? []) {
    const relPath = normalizeRepoPath(rootDir, mod?.moduleId ?? mod?.relativeModuleId ?? "");
    if (!relPath) continue;
    const rawDuration = typeof mod?.diagnostic === "function" ? mod.diagnostic()?.duration : 0;
    const durationMs = typeof rawDuration === "number" && Number.isFinite(rawDuration) ? Math.max(0, Math.round(rawDuration)) : 0;
    const pinnedMs = pinnedFileDurationMs(weightsManifest, relPath) ?? 0;
    const derived = deriveTestTimeoutMs(weightsManifest, relPath, flatMs);
    const budgetMs = relPath.startsWith("tests/postgres/") ? Math.max(derived, 60_000) : derived;
    files.push({ key: digestKeyForPath(relPath), path: relPath, project: typeof mod?.project?.name === "string" ? mod.project.name : "", durationMs, pinnedMs, budgetMs, budgetPressure: budgetMs > 0 ? durationMs / budgetMs : 0 });
  }
  files.sort((a, b) => byCodeUnits(a.path, b.path) || byCodeUnits(a.project, b.project));
  return { schemaVersion: DURATION_REPORT_SCHEMA_VERSION, arch, node, shard: positiveInt(env[DURATION_SHARD_ENV]), totalShards: positiveInt(env[DURATION_TOTAL_SHARDS_ENV]), files };
}

export function readDurationReport(reportPath) {
  try {
    const parsed = JSON.parse(readFileSync(reportPath, "utf8"));
    return parsed?.schemaVersion === DURATION_REPORT_SCHEMA_VERSION && Array.isArray(parsed.files) ? parsed : null;
  } catch { return null; }
}

export function collectDurationWarnings(report, { pressureThreshold = DURATION_WARN_PRESSURE, driftRatio = DURATION_WARN_DRIFT_RATIO } = {}) {
  const warnings = [];
  for (const entry of Array.isArray(report?.files) ? report.files : []) {
    const durationMs = Number(entry?.durationMs);
    const budgetMs = Number(entry?.budgetMs);
    const pinnedMs = Number(entry?.pinnedMs);
    if (!Number.isFinite(durationMs) || durationMs < 0) continue;
    const pressure = Number.isFinite(budgetMs) && budgetMs > 0 ? durationMs / budgetMs : 0;
    const drift = Number.isFinite(pinnedMs) && pinnedMs > 0 ? durationMs / pinnedMs : 0;
    const reasons = [...(pressure >= pressureThreshold ? [`pressure ${(pressure * 100).toFixed(0)}%`] : []), ...(pinnedMs > 0 && drift >= driftRatio ? [`${drift.toFixed(1)}x pinned`] : [])];
    if (reasons.length > 0) warnings.push({ key: entry.key, path: entry.path, durationMs, pinnedMs: Number.isFinite(pinnedMs) ? pinnedMs : 0, budgetMs: Number.isFinite(budgetMs) ? budgetMs : 0, budgetPressure: pressure, driftRatio: pinnedMs > 0 ? drift : 0, reasons });
  }
  return warnings.sort((a, b) => (b.budgetPressure - a.budgetPressure) || byCodeUnits(a.path ?? "", b.path ?? ""));
}

export function reportDurationWarnings(report, { env = processEnvironment, log = (line) => process.stderr.write(`${line}\n`), append = appendFileSync, pressureThreshold = DURATION_WARN_PRESSURE, driftRatio = DURATION_WARN_DRIFT_RATIO } = {}) {
  const warnings = collectDurationWarnings(report, { pressureThreshold, driftRatio });
  if (warnings.length === 0) return warnings;
  const label = report.shard && report.totalShards ? ` shard ${report.shard}/${report.totalShards}` : "";
  log(`[ci-duration] Early warning:${label} ${warnings.length} test file(s) near budget or drifted from pinned weight:`);
  for (const w of warnings) log(`[ci-duration]   - ${w.path}: ${w.durationMs}ms (pinned=${w.pinnedMs}ms, budget=${w.budgetMs}ms, ${w.reasons.join(", ")})`);
  if (env.GITHUB_STEP_SUMMARY) {
    const rows = warnings.map((w) => `| \`${w.path}\` | ${w.durationMs}ms | ${w.pinnedMs}ms | ${w.budgetMs}ms | ${(w.budgetPressure * 100).toFixed(0)}% | ${w.reasons.join(", ")} |`);
    append(env.GITHUB_STEP_SUMMARY, ["", `### Vitest duration warnings${label}`, "", "| Test file | Duration | Pinned | Budget | Pressure | Trigger |", "| --- | ---: | ---: | ---: | ---: | --- |", ...rows, ""].join("\n"));
  }
  return warnings;
}

export default class DurationReporter {
  constructor() { this.rootDir = process.cwd(); this.coverageRun = process.argv.includes("--coverage"); }
  onInit(vitest) {
    if (vitest?.config?.root) this.rootDir = vitest.config.root;
    if (vitest?.config?.coverage?.enabled !== undefined) this.coverageRun = Boolean(vitest.config.coverage.enabled);
  }
  onTestRunEnd(testModules) {
    const outputPath = processEnvironment[DURATION_REPORT_ENV]?.trim();
    if (!outputPath) return;
    const resolved = resolve(this.rootDir, outputPath);
    mkdirSync(dirname(resolved), { recursive: true });
    const tempPath = `${resolved}.tmp-${process.pid}`;
    writeFileSync(tempPath, `${JSON.stringify(buildDurationReport(testModules, { rootDir: this.rootDir, env: processEnvironment, coverageRun: this.coverageRun }), null, 2)}\n`, "utf8");
    renameSync(tempPath, resolved);
  }
}
