#!/usr/bin/env node
// Read-only timing readout for Hosted CI runs: p50/p90/max per job,
// test-full-shard skew (max / mean), total runner-minutes, and reuse-gate hit rate.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { text } from "node:stream/consumers";
import { fileURLToPath } from "node:url";

import { REQUIRED_CONTEXTS } from "./packages/release-gate.ts";

const SHARD_JOB = /^test-full-shard(?:\s+\(.*\))?$/u;
const MATRIX_JOB = /^(.+) \([^)]+\)$/u;
const byCodeUnits = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const roundTo = (v, d = 2) => Math.round(v * 10 ** d) / 10 ** d;
const formatDuration = (ms) => { const s = Math.round(ms / 1000); return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`; };

export function percentile(values, p) {
  const clean = values.filter((v) => typeof v === "number" && Number.isFinite(v) && v >= 0).sort((a, b) => a - b);
  return clean.length === 0 ? 0 : clean[Math.min(clean.length - 1, Math.max(0, Math.ceil((p / 100) * clean.length) - 1))];
}

function jobDurationMs(job) {
  if (typeof job?.durationMs === "number" && Number.isFinite(job.durationMs) && job.durationMs >= 0) return job.durationMs;
  const start = Date.parse(job?.startedAt ?? ""), end = Date.parse(job?.completedAt ?? "");
  return Number.isFinite(start) && Number.isFinite(end) && end >= start ? end - start : null;
}

export function classifyReuseHit(run) {
  if (typeof run?.reused === "boolean") return run.reused;
  const jobs = Array.isArray(run?.jobs) ? run.jobs : [];
  if (!jobs.some((j) => j?.name === "reuse-gate" && j?.conclusion === "success")) return null;
  if (run?.conclusion === "cancelled") return false;
  const scopeGate = jobs.find((j) => j?.name === "scope-gate");
  if (scopeGate && scopeGate.conclusion !== "success") return false;
  const testPrep = jobs.find((j) => j?.name === "test-prep");
  if (testPrep) return testPrep.conclusion === "skipped";
  const typecheck = jobs.find((j) => j?.name === "typecheck");
  if (typecheck && typecheck.conclusion !== "success" && typecheck.conclusion !== "skipped") return false;
  const shards = jobs.filter((j) => SHARD_JOB.test(j?.name ?? ""));
  return shards.length > 0 && shards.every((j) => j?.conclusion === "skipped");
}

// Only describe the supplied job snapshot. A rerun may omit earlier attempts.
function runSample(run, jobs) {
  const start = Date.parse(run?.createdAt ?? "");
  const elapsed = (job) => {
    const ms = Date.parse(job?.completedAt ?? "") - start;
    return ms >= 0 ? ms : null;
  };
  const failed = jobs.filter((job) => ["failure", "timed_out"].includes(job?.conclusion)).map(elapsed);
  const event = run?.event;
  const required = event === "push" ? REQUIRED_CONTEXTS : [...REQUIRED_CONTEXTS, "native-review"];
  const ends = required.map((name) => {
    const matches = jobs.filter((job) => job?.name === name);
    return matches.length === 1 && matches[0].conclusion === "success" ? elapsed(matches[0]) : null;
  });
  const executed = jobs.filter((job) => job?.conclusion !== "skipped");
  const durations = executed.map(jobDurationMs);
  return {
    runId: run?.databaseId ?? run?.id ?? null,
    headSha: run?.headSha ?? null,
    attempt: run?.attempt ?? null,
    event: event ?? null,
    createdAt: run?.createdAt ?? null,
    conclusion: run?.conclusion ?? null,
    observedRunnerMs: durations.reduce((sum, ms) => sum + (ms ?? 0), 0),
    missingDurations: durations.filter((ms) => ms === null).length,
    firstFailureMs: failed.length && !failed.includes(null) ? Math.min(...failed) : null,
    requiredSuccessMs: ["push", "pull_request", "merge_group"].includes(event) &&
      run?.conclusion === "success" && !ends.includes(null) ? Math.max(...ends) : null,
  };
}

export function computeTimingReadout(runs) {
  const list = Array.isArray(runs) ? runs : [];
  const samples = list.map((run) => runSample(run, Array.isArray(run?.jobs) ? run.jobs : []));
  const jobSamples = new Map();
  const skewPerRun = [];
  let totalRunnerMs = 0, reuseEligible = 0, reuseHits = 0;

  for (const run of list) {
    const shardDurations = [];
    for (const job of Array.isArray(run?.jobs) ? run.jobs : []) {
      const ms = job?.conclusion === "skipped" ? null : jobDurationMs(job);
      const rawName = typeof job?.name === "string" ? job.name : "";
      const bucket = SHARD_JOB.test(rawName) ? "test-full-shard" : (MATRIX_JOB.exec(rawName)?.[1] ?? rawName);
      if (ms === null || !bucket) continue;
      jobSamples.set(bucket, [...(jobSamples.get(bucket) ?? []), ms]);
      totalRunnerMs += ms;
      if (bucket === "test-full-shard") shardDurations.push(ms);
    }
    if (shardDurations.length >= 2) {
      const mean = shardDurations.reduce((a, b) => a + b, 0) / shardDurations.length;
      if (mean > 0) skewPerRun.push({ runId: run?.databaseId ?? run?.id ?? null, shards: shardDurations.length, maxMs: Math.max(...shardDurations), meanMs: Math.round(mean), skew: roundTo(Math.max(...shardDurations) / mean, 3) });
    }
    const hit = classifyReuseHit(run);
    if (hit !== null) { reuseEligible += 1; if (hit) reuseHits += 1; }
  }

  const jobs = Object.fromEntries([...jobSamples.keys()].sort(byCodeUnits).map((name) => {
    const s = jobSamples.get(name);
    return [name, { count: s.length, p50Ms: Math.round(percentile(s, 50)), p90Ms: Math.round(percentile(s, 90)), maxMs: Math.round(Math.max(...s)), totalRunnerMinutes: roundTo(s.reduce((a, b) => a + b, 0) / 60_000, 2) }];
  }));
  const skews = skewPerRun.map((e) => e.skew);
  const totalRunnerMinutes = roundTo(totalRunnerMs / 60_000, 2);
  return {
    runsAnalyzed: list.length,
    samples,
    cancelledRunMinutes: roundTo(samples.reduce((sum, sample) =>
      sum + (sample.conclusion === "cancelled" ? sample.observedRunnerMs : 0), 0) / 60_000),
    totalRunnerMinutes,
    meanRunnerMinutesPerRun: list.length > 0 ? roundTo(totalRunnerMinutes / list.length, 2) : 0,
    testFullShardSkew: { runsMeasured: skewPerRun.length, p50: skews.length ? roundTo(percentile(skews, 50), 3) : 0, p90: skews.length ? roundTo(percentile(skews, 90), 3) : 0, max: skews.length ? roundTo(Math.max(...skews), 3) : 0, perRun: skewPerRun },
    reuseGate: { eligibleRuns: reuseEligible, hits: reuseHits, hitRate: reuseEligible > 0 ? roundTo(reuseHits / reuseEligible, 4) : 0 },
    jobs,
  };
}

export function formatTimingReadoutMarkdown(readout) {
  const lines = [
    `# CI Timing Readout (${readout.runsAnalyzed} run(s))`,
    "",
    `- **Total runner-minutes:** ${readout.totalRunnerMinutes.toFixed(2)} (mean ${readout.meanRunnerMinutesPerRun.toFixed(2)}/run)`,
    `- **Observed minutes in cancelled runs:** ${readout.cancelledRunMinutes.toFixed(2)} (job snapshots, not billing)`,
    `- **test-full-shard skew (max/mean):** p50=${readout.testFullShardSkew.p50.toFixed(2)}x, p90=${readout.testFullShardSkew.p90.toFixed(2)}x, max=${readout.testFullShardSkew.max.toFixed(2)}x (${readout.testFullShardSkew.runsMeasured} run(s))`,
    `- **reuse-gate hit rate:** ${readout.reuseGate.hits}/${readout.reuseGate.eligibleRuns} (${(readout.reuseGate.hitRate * 100).toFixed(1)}%)`,
    "",
    "| Job | Count | p50 | p90 | Max | Runner-min |",
    "| --- | ---: | ---: | ---: | ---: | ---: |",
    ...Object.entries(readout.jobs).map(([name, s]) => `| \`${name}\` | ${s.count} | ${formatDuration(s.p50Ms)} | ${formatDuration(s.p90Ms)} | ${formatDuration(s.maxMs)} | ${s.totalRunnerMinutes.toFixed(2)} |`),
  ];
  return `${lines.join("\n")}\n`;
}

export function parseTimingReadoutArgs(argv) {
  let runs = 20, workflow = "published-tree-ci.yml", event = null, offline = false, inputPath = null, format = "markdown";
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i], [flag, inline] = arg.includes("=") ? [arg.slice(0, arg.indexOf("=")), arg.slice(arg.indexOf("=") + 1)] : [arg, null];
    const value = () => inline ?? argv[++i] ?? "";
    if (flag === "--runs") runs = Number(value());
    else if (flag === "--workflow") workflow = value();
    else if (flag === "--event") event = value();
    else if (flag === "--input") inputPath = value();
    else if (flag === "--format") format = value();
    else if (arg === "--json") format = "json";
    else if (arg === "--offline") offline = true;
    else throw new Error(`Unknown option: ${arg}`);
  }
  if (!Number.isInteger(runs) || runs < 1) throw new Error("--runs must be a positive integer");
  if (!workflow) throw new Error("--workflow requires a non-empty workflow filename");
  if (event === "") throw new Error("--event requires a non-empty event name");
  if (inputPath === "") throw new Error("--input requires a non-empty file path");
  if (format !== "markdown" && format !== "json") throw new Error(`--format must be "markdown" or "json", received: ${format}`);
  return { runs, workflow, event, offline, inputPath, format };
}

function fetchRunsViaGh({ runs, workflow, event }) {
  const args = ["run", "list", "--workflow", workflow, "--status", "completed", "--limit", String(runs), ...(event ? ["--event", event] : []), "--json", "databaseId,event,conclusion,createdAt"];
  const listed = JSON.parse(execFileSync("gh", args, { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 }));
  if (!Array.isArray(listed)) throw new Error("gh run list did not return a JSON array");
  return listed.map((item) => JSON.parse(execFileSync("gh", ["run", "view", String(item.databaseId), "--json", "databaseId,event,conclusion,createdAt,headSha,attempt,jobs"], { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 })));
}

async function main(argv = process.argv.slice(2)) {
  const opts = parseTimingReadoutArgs(argv);
  const parsed = opts.offline || opts.inputPath !== null
    ? JSON.parse(opts.inputPath !== null ? readFileSync(opts.inputPath, "utf8") : await text(process.stdin))
    : fetchRunsViaGh(opts);
  const runs = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.runs) ? parsed.runs : null;
  if (!runs) throw new Error("Offline timing fixture must be a JSON array or an object with a runs array");
  const readout = computeTimingReadout((opts.event ? runs.filter((r) => r?.event === opts.event) : runs).slice(0, opts.runs));
  process.stdout.write(opts.format === "json" ? `${JSON.stringify(readout, null, 2)}\n` : formatTimingReadoutMarkdown(readout));
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then((code) => { process.exitCode = code; }, (error) => { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 2; });
}
