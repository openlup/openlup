/** Run each starter source-only test file as its own bounded command and report its duration. */
import { createHash } from "node:crypto";
import { basename } from "node:path";
import { execFileSync } from "node:child_process";

// The slowest file, test/extract.test.ts, took 319-471 s in passing hosted runs and over 500 s in a
// timed-out one. test/changed-store.test.ts runs a whole created store's suite and took 63-223 s
// locally. The bound stops one hung file; install-starter also has its own 20-minute limit
// and took 17 minutes in a slow passing run before it was split in parts.
export const STARTER_SOURCE_TEST_BOUND_MS = 720_000;

// The hosted proof runs these parts on separate runners. `extract` and `stores` are the two slowest source test
// files alone; `application` is every other source test file and the installed application. No part means all.
const PART_TESTS = Object.freeze({ extract: "test/extract.test.ts", stores: "test/changed-store.test.ts" });
export const STARTER_PROOF_PARTS = Object.freeze([...Object.keys(PART_TESTS), "application"]);

/**
 * @param {string[]} files
 * @param {string} [part]
 * @returns {string[]}
 */
export function starterPartSourceTests(files, part) {
  if (part === undefined) return files;
  if (!STARTER_PROOF_PARTS.includes(part)) throw new Error(`Unknown starter proof part ${part}; use ${STARTER_PROOF_PARTS.join(", ")}`);
  for (const file of Object.values(PART_TESTS)) if (!files.includes(file)) throw new Error(`Starter proof part ${part} needs ${file}`);
  return files.filter(file => (Object.entries(PART_TESTS).find(([, test]) => test === file)?.[0] ?? "application") === part);
}

/**
 * @param {string} starter
 * @param {string[]} files
 * @param {NodeJS.ProcessEnv} environment
 * @param {{spawn?: typeof execFileSync, bound?: number}} [options]
 * @returns {{file: string, seconds: number}[]}
 */
export function runStarterSourceTests(starter, files, environment, { spawn = execFileSync, bound = STARTER_SOURCE_TEST_BOUND_MS } = {}) {
  return files.map(file => {
    const started = performance.now();
    let output;
    try {
      output = spawn(process.execPath, ["--experimental-strip-types", "--test", file], { cwd: starter, env: environment, encoding: "utf8", timeout: bound, maxBuffer: 8 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
    } catch (error) {
      if (/** @type {NodeJS.ErrnoException} */ (error)?.code === "ETIMEDOUT") throw new Error(`Starter source test ${file} exceeded its ${bound / 1000} s bound`, { cause: error });
      // Node truncates long child output before the failure summary, including nested store suites.
      const stdout = /** @type {{stdout?: string}} */ (error)?.stdout;
      const locations = new Set();
      for (const line of typeof stdout === "string" ? stdout.split("\n") : []) {
        const frame = /^(?:test at |at [^(]{1,140}\(file:\/\/.{1,1024}\/)test\/([\w.-]{1,120}\.test\.[cm]?[jt]s:\d{1,7}:\d{1,7})\)?$/.exec(line.trim());
        if (frame) locations.add(frame[1]);
        if (locations.size === 10) break;
      }
      if (locations.size) throw new Error(`Starter source test ${file} failed at ${[...locations].join(", ")}`, { cause: error });
      throw error;
    }
    const seconds = (performance.now() - started) / 1000;
    process.stdout.write(String(output) + `Starter source test ${file}: ${seconds.toFixed(3)} s of ${bound / 1000} s bound\n`);
    return { file, seconds };
  });
}

// Optional second Node test reporter for profiling an installed starter.
// No test titles, failure bodies, command arguments or absolute paths.
export default async function* starterProfile(events) {
  for await (const { type, data } of events) {
    if (type !== "test:summary") continue;
    const { tests, passed, failed, cancelled, skipped, todo } = data.counts;
    const fileId = data.file ? createHash("sha256").update(basename(data.file)).digest("hex") : null;
    yield JSON.stringify({ event: "starterProfile", fileId, ms: data.duration_ms, tests, passed, failed, cancelled, skipped, todo }) + "\n";
  }
}
