// Runs ESLint with a bounded local worker count so parallel agent sessions do
// not saturate the host, while keeping `--concurrency auto` on hosted CI.
// Whole-repository `.` runs split into a parallel syntax/boundary pass (safe to
// content-cache) and a single-process type-aware pass over the four production
// scopes (avoiding N-way TypeScript LanguageService RAM duplication).
import { spawn } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { delimiter, dirname, join, resolve } from "node:path";
import { env as processEnvironment } from "node:process";
import { pathToFileURL } from "node:url";

export const DEFAULT_LOCAL_ESLINT_CONCURRENCY = "4";
export const MAX_GATED_ESLINT_CONCURRENCY = 4;
export const SYNTAX_CACHE_LOCATION = ".context/scratch/eslint/syntax.cache";
export const TYPE_AWARE_LINT_TARGETS = Object.freeze([
  "packages/outbox/src",
  "packages/platform/src",
  "api",
  "server",
]);

const hasExplicitConcurrency = (argv) => argv.some(
  (arg) => arg === "--concurrency" || arg.startsWith("--concurrency="),
);

const hasExplicitCache = (argv) => argv.some(
  (arg) => arg === "--cache" || arg === "--no-cache" || arg.startsWith("--cache-"),
);

export function resolveEslintCacheArgs(argv, env = processEnvironment, { syntaxOnly = false } = {}) {
  if (hasExplicitCache(argv)) return [];
  if (env.CI === "true") {
    if (syntaxOnly && env.OPENLUP_ESLINT_SYNTAX_CACHE === "1") {
      return ["--cache", "--cache-strategy", "content", "--cache-location", SYNTAX_CACHE_LOCATION];
    }
    return [];
  }
  return syntaxOnly
    ? ["--cache", "--cache-strategy", "content", "--cache-location", SYNTAX_CACHE_LOCATION]
    : ["--cache", "--cache-strategy", "content"];
}

const isValidConcurrency = (value) => value === "auto" || value === "off" || /^[1-9][0-9]*$/u.test(value);

/**
 * Resolves the `--concurrency` argument for ESLint, or `null` when the caller
 * already supplied one.
 * @param {readonly string[]} argv
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string | null}
 */
export function resolveEslintConcurrency(argv, env = processEnvironment) {
  if (hasExplicitConcurrency(argv)) return null;
  if (env.CI === "true") return "auto";
  const explicit = env.OPENLUP_ESLINT_CONCURRENCY?.trim();
  if (explicit && isValidConcurrency(explicit)) return explicit;
  const tokens = Number(env.AI_RESOURCE_GATE_CPU_TOKENS);
  if (Number.isInteger(tokens) && tokens > 0) {
    return String(Math.max(1, Math.min(MAX_GATED_ESLINT_CONCURRENCY, tokens)));
  }
  return DEFAULT_LOCAL_ESLINT_CONCURRENCY;
}

function resolveBinary(env, cwd) {
  const binName = process.platform === "win32" ? "eslint.cmd" : "eslint";
  const localBin = join(resolve(cwd), "node_modules", ".bin", binName);
  const command = existsSync(localBin) ? localBin : binName;
  const binDir = join(resolve(cwd), "node_modules", ".bin");
  const nextEnv = {
    ...env,
    PATH: env.PATH ? `${binDir}${delimiter}${env.PATH}` : binDir,
  };
  return { command, env: nextEnv };
}

/**
 * Builds a single ESLint command invocation.
 * @param {readonly string[]} argv
 * @param {NodeJS.ProcessEnv} [env]
 * @param {string} [cwd]
 */
export function eslintInvocation(argv, env = processEnvironment, cwd = process.cwd()) {
  const concurrency = resolveEslintConcurrency(argv, env);
  const cacheArgs = resolveEslintCacheArgs(argv, env);
  const args = [
    ...(concurrency ? ["--concurrency", concurrency] : []),
    ...cacheArgs,
    ...argv,
  ];
  const { command, env: nextEnv } = resolveBinary(env, cwd);
  return { command, args, env: nextEnv, concurrency };
}

const SPLIT_SHARED_BOOL_FLAGS = new Set(["--quiet", "--no-warn-ignored", "--color", "--no-color"]);
const SYNTAX_ONLY_VALUE_FLAGS = new Set(["--concurrency", "--cache-location", "--cache-strategy"]);

function parseWholeRepoSplitArgs(argv) {
  const positionals = [];
  const typeAwareFlags = [];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (SYNTAX_ONLY_VALUE_FLAGS.has(arg)) {
      if (index + 1 >= argv.length) return null;
      index += 1;
      continue;
    }
    if (arg.startsWith("--concurrency=") || arg.startsWith("--cache-") || arg === "--cache" || arg === "--no-cache") {
      continue;
    }
    if (SPLIT_SHARED_BOOL_FLAGS.has(arg) || arg === "--max-warnings=0") {
      typeAwareFlags.push(arg);
      continue;
    }
    if (arg === "--max-warnings" && argv[index + 1] === "0") {
      typeAwareFlags.push(arg, "0");
      index += 1;
      continue;
    }
    if (arg.startsWith("-")) return null;
    positionals.push(arg);
  }
  if (positionals.length !== 1 || positionals[0] !== ".") return null;
  return { typeAwareFlags };
}

export function eslintInvocations(argv, env = processEnvironment, cwd = process.cwd()) {
  const split = env.OPENLUP_ESLINT_MODE?.trim() ? null : parseWholeRepoSplitArgs(argv);
  if (!split) return [eslintInvocation(argv, env, cwd)];
  const { command, env: baseEnv } = resolveBinary(env, cwd);
  const syntaxConcurrency = resolveEslintConcurrency(argv, env);
  const syntaxCacheArgs = resolveEslintCacheArgs(argv, env, { syntaxOnly: true });
  return [
    {
      label: "syntax",
      command,
      args: [...(syntaxConcurrency ? ["--concurrency", syntaxConcurrency] : []), ...syntaxCacheArgs, ...argv],
      env: { ...baseEnv, OPENLUP_ESLINT_MODE: "syntax" },
      concurrency: syntaxConcurrency,
    },
    {
      label: "type-aware",
      command,
      args: ["--concurrency", "off", ...split.typeAwareFlags, ...TYPE_AWARE_LINT_TARGETS],
      env: { ...baseEnv, OPENLUP_ESLINT_MODE: "type-aware" },
      concurrency: "off",
    },
  ];
}

function resolveCacheLocationArg(args) {
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === "--cache-location" && args[index + 1]) return args[index + 1];
    if (args[index].startsWith("--cache-location=")) return args[index].slice("--cache-location=".length);
  }
  return null;
}

function runSingleInvocation(invocation, cwd) {
  const cacheLocation = resolveCacheLocationArg(invocation.args);
  if (cacheLocation) mkdirSync(dirname(resolve(cwd, cacheLocation)), { recursive: true });
  return new Promise((resolveExit) => {
    const child = spawn(invocation.command, invocation.args, {
      cwd,
      stdio: "inherit",
      env: invocation.env,
      shell: process.platform === "win32",
    });
    child.on("error", (error) => {
      console.error(error);
      resolveExit(1);
    });
    child.on("exit", (code, signal) => {
      resolveExit(signal ? 1 : (code ?? 1));
    });
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const cwd = process.cwd();
  const invocations = eslintInvocations(process.argv.slice(2), processEnvironment, cwd);
  let exitCode = 0;
  for (const invocation of invocations) {
    exitCode = await runSingleInvocation(invocation, cwd);
    if (exitCode !== 0) break;
  }
  process.exitCode = exitCode;
}
