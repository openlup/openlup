import { spawn, spawnSync, type SpawnOptions, type SpawnSyncOptions } from "node:child_process";
import { env as processEnvironment } from "node:process";

import { carrierNpmCli, describeCarrierToolchain } from "../agent-review-landing.mjs";
import { readToolchainPins, toolchainVersionError } from "../local-toolchain.mjs";
import {
  elapsed,
  formatFailureDigest,
  lastLine,
  print,
  printTimings,
  runTimedCheck,
  seconds,
  tail,
  type Change,
  type CheckResult,
  type CheckSpec,
  type CheckTiming,
  type ForkChanges,
  type Outcome,
  type Status,
  type TimedCheck,
} from "./types.ts";

export const STACK_BASE_SHA = /^[0-9a-f]{40}$/u;
export const DEFAULT_PREFLIGHT_CONCURRENCY = 4;

export function preflightConcurrency(): number {
  const raw = processEnvironment.OPENLUP_PREFLIGHT_CONCURRENCY?.trim();
  if (raw && /^[1-9]\d*$/u.test(raw)) return Number.parseInt(raw, 10);
  return DEFAULT_PREFLIGHT_CONCURRENCY;
}

/** Run async work over `items` with at most `limit` in flight, preserving input order. */
export async function runBounded<T, R>(
  items: readonly T[],
  limit: number,
  work: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const safeLimit = Number.isFinite(limit) && limit >= 1 ? Math.floor(limit) : 1;
  const cap = Math.max(1, Math.min(safeLimit, items.length));
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const worker = async () => {
    while (nextIndex < items.length) {
      const current = nextIndex++;
      results[current] = await work(items[current]!, current);
    }
  };
  await Promise.all(Array.from({ length: cap }, worker));
  return results;
}

export function execute(command: string, args: readonly string[], options: SpawnSyncOptions = {}): Outcome {
  const started = Date.now();
  const result = spawnSync(command, args, { encoding: "utf8", maxBuffer: 256 * 1024 * 1024, shell: process.platform === "win32", ...options });
  const errorCode = (result.error as NodeJS.ErrnoException | undefined)?.code;
  return {
    code: result.status,
    stdout: result.stdout?.toString() ?? "",
    output: `${result.stdout ?? ""}${result.stderr ?? ""}`,
    missing: errorCode === "ENOENT",
    timedOut: errorCode === "ETIMEDOUT",
    seconds: Math.round((Date.now() - started) / 1000),
  };
}

export function executeAsync(command: string, args: readonly string[], options: SpawnOptions & { timeout?: number } = {}): Promise<Outcome> {
  const started = Date.now();
  const { timeout, ...spawnOptions } = options;
  return new Promise((resolveOutcome) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    const child = spawn(command, args, {
      shell: process.platform === "win32" && command !== process.execPath,
      stdio: ["ignore", "pipe", "pipe"],
      ...(timeout !== undefined ? { timeout } : {}),
      ...spawnOptions,
    });
    const finish = (code: number | null, missing = false, errorTimedOut = false) => {
      if (settled) return;
      settled = true;
      resolveOutcome({
        code,
        stdout,
        output: `${stdout}${stderr}`,
        missing,
        timedOut: errorTimedOut,
        seconds: Math.round((Date.now() - started) / 1000),
      });
    };
    child.stdout?.on("data", (chunk: Buffer | string) => { stdout += chunk.toString(); });
    child.stderr?.on("data", (chunk: Buffer | string) => { stderr += chunk.toString(); });
    child.on("error", (error: NodeJS.ErrnoException) => { finish(null, error.code === "ENOENT", error.code === "ETIMEDOUT"); });
    child.on("close", (code, signal) => { finish(code, false, Boolean(timeout && code === null && signal === "SIGTERM")); });
  });
}

export async function command(check: string, bin: string, args: string[], options?: SpawnOptions): Promise<CheckResult> {
  const { code, output } = await executeAsync(bin, args, options);
  return {
    check,
    status: code === 0 ? "PASS" : "FAIL",
    detail: lastLine(output) || `${bin} did not complete successfully`,
    notes: code === 0 ? undefined : tail(output),
  };
}

export function git(args: readonly string[], output: "output" | "stdout" = "output"): string {
  const result = execute("git", args);
  if (result.code !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.output.trim()}`);
  return result[output];
}

/** `git diff --name-status --no-renames -z` output as changed paths. */
export function parseNameStatus(output: string): Change[] {
  const fields = output.split("\0").filter(Boolean);
  const changes: Change[] = [];
  for (let index = 0; index + 1 < fields.length; index += 2) changes.push({ path: fields[index + 1], deleted: fields[index] === "D" });
  return changes;
}

export async function checkHostToolchain(fast: boolean): Promise<CheckResult> {
  const check = "toolchain";
  const pins = readToolchainPins(process.cwd());
  const nodeError = toolchainVersionError("Node", pins.node, process.versions.node);
  if (nodeError) return { check, status: "FAIL", detail: nodeError };
  const version = fast
    ? await executeAsync(process.execPath, [carrierNpmCli("preflight -- --fast"), "--version"], { timeout: 5_000 })
    : await executeAsync("npm", ["--version"], { timeout: 5_000 });
  const npm = version.stdout.trim();
  if (version.timedOut || version.code !== 0 || !npm) {
    let reason = "npm --version did not complete";
    if (version.timedOut) reason = "timed out after 5 s";
    else if (version.code === 0) reason = "empty output";
    else if (version.code !== null) reason = `exit status ${version.code}`;
    return { check, status: "FAIL", detail: `Could not determine the npm version (${reason}). Check that npm --version runs under the selected Node version.` };
  }
  const npmError = toolchainVersionError("npm", pins.npm, npm);
  return npmError ? { check, status: "FAIL", detail: npmError }
    : { check, status: "PASS", detail: describeCarrierToolchain(npm) };
}

export function publicationBaseArgs(forkPoint: () => string): string[] {
  return processEnvironment.OPENLUP_STACK_BASE !== undefined ? [] : ["--docs-base", forkPoint()];
}

export function readForkChanges(): ForkChanges | { error: CheckResult } {
  let base: string;
  try {
    base = git(["merge-base", "HEAD", "origin/main"], "stdout").trim();
  } catch (error) {
    return { error: { check: "fork point", status: "FAIL", detail: `${(error as Error).message}; fetch origin main first` } };
  }
  const untrackedPaths = git(["ls-files", "--others", "--exclude-standard", "-z"], "stdout").split("\0").filter(Boolean);
  const changes = [...parseNameStatus(git(["diff", "--name-status", "--no-renames", "-z", base], "stdout")), ...untrackedPaths.map((path) => ({ path, deleted: false }))];
  console.log(`preflight: ${changes.length} changed path(s) since fork point ${base.slice(0, 12)} with origin/main, including uncommitted files`);
  return { base, untrackedPaths, changes };
}

export async function runCheckWaves(
  started: number,
  timings: CheckTiming[],
  initial: CheckResult,
  waves: ReadonlyArray<{
    parallel: boolean;
    skipOnPriorFailure?: boolean | ((priorFailed: readonly string[]) => boolean);
    checks: ReadonlyArray<CheckSpec>;
  }>,
): Promise<number> {
  const results = [initial];
  const run = (spec: CheckSpec) => runTimedCheck(...spec);
  const report = ({ name, outcome, milliseconds }: TimedCheck) => {
    timings.push({ name, milliseconds });
    for (const result of outcome) print(result);
    results.push(...outcome);
  };
  for (const wave of waves) {
    if (wave.skipOnPriorFailure) {
      const priorFailed = results.filter((result) => result.status === "FAIL").map((result) => result.check);
      const shouldSkip = typeof wave.skipOnPriorFailure === "function"
        ? priorFailed.length > 0 && wave.skipOnPriorFailure(priorFailed)
        : priorFailed.length > 0;
      if (shouldSkip) {
        for (const [name] of wave.checks) {
          report({
            name,
            milliseconds: 0,
            outcome: [{
              check: name,
              status: "SKIP",
              detail: `skipped after prior failure(s): ${priorFailed.join(", ")}; fix those first and re-run preflight`,
            }],
          });
        }
        continue;
      }
    }
    if (wave.parallel) {
      process.stderr.write(`preflight: running ${wave.checks.map(([name]) => name).join(", ")} in parallel\n`);
      (await runBounded(wave.checks, preflightConcurrency(), run)).forEach(report);
    } else {
      for (const spec of wave.checks) {
        process.stderr.write(`preflight: running ${spec[0]}\n`);
        report(await run(spec));
      }
    }
  }
  const count = (status: Status) => results.filter((result) => result.status === status).length;
  console.log(`preflight: ${count("PASS")} PASS, ${count("WARN")} WARN, ${count("SKIP")} SKIP, ${count("FAIL")} FAIL in ${seconds(elapsed(started))}`);
  for (const line of formatFailureDigest(results)) console.log(line);
  printTimings(started, timings);
  return count("FAIL") > 0 ? 1 : 0;
}
