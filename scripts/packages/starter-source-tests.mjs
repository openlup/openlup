/** Run each starter source-only test file as its own bounded command and report its duration. */
import { execFileSync } from "node:child_process";

// The slowest file, test/extract.test.ts, took 319-419 s in passing hosted runs and over 500 s in a
// timed-out one. test/changed-store.test.ts runs a whole created store's suite and took 63-223 s
// locally; every other source-only file took under 15 s. The bound is about 1.7 times the
// slowest passing run so the whole install-packages job still fits its 25-minute limit.
export const STARTER_SOURCE_TEST_BOUND_MS = 720_000;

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
      throw error;
    }
    const seconds = (performance.now() - started) / 1000;
    process.stdout.write(String(output) + `Starter source test ${file}: ${seconds.toFixed(3)} s of ${bound / 1000} s bound\n`);
    return { file, seconds };
  });
}
