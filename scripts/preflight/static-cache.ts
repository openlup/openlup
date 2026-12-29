import { createHash, randomBytes } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { env as processEnvironment } from "node:process";

import { STACK_BASE_SHA, git } from "./exec.ts";
import { type CheckResult } from "./types.ts";

export const STATIC_CACHE_VERSION = "v1";
export const STATIC_CACHE_DIR_NAME = "openlup-preflight-cache";
export const CACHED_STATIC_STAGES = new Set([
  "ast-grep",
  "ast-grep hygiene",
  "ast-grep filewide ignore",
  "ast-grep rule tests",
  "typecheck",
  "neutrality",
  "publication policy",
] as const);

export type CachedStaticStage =
  | "ast-grep"
  | "ast-grep hygiene"
  | "ast-grep filewide ignore"
  | "ast-grep rule tests"
  | "typecheck"
  | "neutrality"
  | "publication policy";

export type StaticCacheContext = {
  cwd: string;
  cacheDir: string;
  tree: string;
  packageLockSha256: string;
  nodeVersion: string;
  platform: NodeJS.Platform;
  arch: NodeJS.Architecture;
};

type StaticCacheEntry = {
  schemaVersion: 1;
  stage: CachedStaticStage;
  key: string;
  status: "PASS";
  detail: string;
  cachedAt: string;
};

export type StaticCacheOptions = {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  baseSha?: string;
};

const asciiSort = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0);

const STAGE_RULE_FILES: Readonly<Record<CachedStaticStage, readonly string[]>> = {
  "ast-grep": ["sgconfig.yml"],
  "ast-grep hygiene": ["sgconfig.yml", "scripts/ast-grep/check-filewide-ignore.mjs"],
  "ast-grep filewide ignore": ["scripts/ast-grep/check-filewide-ignore.mjs"],
  "ast-grep rule tests": ["sgconfig.yml"],
  typecheck: [
    "config/openlup-source-release-contract.json",
    "scripts/oss-public-typecheck.ts",
    "scripts/oss-published-tree-check.ts",
    "tsconfig.json",
    "tsconfig.app.json",
    "tsconfig.api.json",
    "tsconfig.node.json",
    "tsconfig.mcp.json",
    "tsconfig.tests.json",
  ],
  neutrality: ["scripts/public-ci-neutrality.mjs"],
  "publication policy": [
    "config/openlup-publication-catalog.json",
    "config/openlup-source-release-contract.json",
    "scripts/oss-publication-policy.ts",
    "scripts/oss-published-tree-check.ts",
  ],
};

const STAGE_RULE_DIRS: Readonly<Record<CachedStaticStage, readonly string[]>> = {
  "ast-grep": ["scripts/ast-grep/rules"],
  "ast-grep hygiene": ["scripts/ast-grep/rules", "scripts/ast-grep/rule-tests"],
  "ast-grep filewide ignore": [],
  "ast-grep rule tests": ["scripts/ast-grep/rules", "scripts/ast-grep/rule-tests"],
  typecheck: [],
  neutrality: [],
  "publication policy": [],
};

function collectFiles(cwd: string, dir: string): string[] {
  const full = resolve(cwd, dir);
  if (!existsSync(full)) return [];
  const entries: string[] = [];
  for (const entry of readdirSync(full, { withFileTypes: true })) {
    const rel = `${dir}/${entry.name}`;
    if (entry.isDirectory()) entries.push(...collectFiles(cwd, rel));
    else if (entry.isFile()) entries.push(rel);
  }
  return entries;
}

function hashToolRuleInputs(cwd: string, stage: CachedStaticStage): string {
  const paths = new Set<string>(STAGE_RULE_FILES[stage]);
  for (const dir of STAGE_RULE_DIRS[stage]) {
    for (const rel of collectFiles(cwd, dir)) paths.add(rel);
  }
  const hasher = createHash("sha256");
  hasher.update(`${stage}\0`);
  for (const rel of [...paths].sort(asciiSort)) {
    const full = resolve(cwd, rel);
    hasher.update(`${rel}\0`);
    if (existsSync(full) && statSync(full).isFile()) {
      hasher.update("1\0");
      hasher.update(readFileSync(full));
    } else {
      hasher.update("0\0");
    }
    hasher.update("\0");
  }
  return hasher.digest("hex");
}

function readCleanHeadTree(cwd: string): string | null {
  try {
    const status = git(["-C", cwd, "status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignore-submodules=none"], "stdout");
    if (status !== "") return null;
    const tree = git(["-C", cwd, "rev-parse", "HEAD^{tree}"], "stdout").trim().toLowerCase();
    return STACK_BASE_SHA.test(tree) ? tree : null;
  } catch {
    return null;
  }
}

export function resolveStaticCacheContext(options: StaticCacheOptions = {}): StaticCacheContext | null {
  const env = options.env ?? processEnvironment;
  if (env.CI === "true" || env.GITHUB_ACTIONS === "true" || env.OPENLUP_PREFLIGHT_NO_CACHE === "1") return null;
  if (env.OPENLUP_STACK_BASE !== undefined) return null;
  const cwd = resolve(options.cwd ?? process.cwd());
  const tree = readCleanHeadTree(cwd);
  if (!tree) return null;
  let commonDirRaw: string;
  try {
    commonDirRaw = git(["-C", cwd, "rev-parse", "--git-common-dir"], "stdout").trim();
  } catch {
    return null;
  }
  if (!commonDirRaw) return null;
  const lockPath = resolve(cwd, "package-lock.json");
  let packageLockSha256: string;
  try {
    packageLockSha256 = createHash("sha256").update(readFileSync(lockPath)).digest("hex");
  } catch {
    return null;
  }
  return {
    cwd,
    cacheDir: join(resolve(cwd, commonDirRaw), STATIC_CACHE_DIR_NAME, STATIC_CACHE_VERSION),
    tree,
    packageLockSha256,
    nodeVersion: process.version,
    platform: process.platform,
    arch: process.arch,
  };
}

export function computeStaticCacheKey(
  context: StaticCacheContext,
  stage: CachedStaticStage,
  baseSha?: string,
): string {
  // Rule tests depend only on sgconfig, rules, rule-tests, toolchain, and lockfile — not the repo tree.
  const treeKey = stage === "ast-grep rule tests" ? null : context.tree;
  const payload = JSON.stringify({
    schemaVersion: 1,
    stage,
    tree: treeKey,
    baseSha: stage === "ast-grep rule tests" ? null : (baseSha ? baseSha.trim().toLowerCase() : null),
    nodeVersion: context.nodeVersion,
    platform: context.platform,
    arch: context.arch,
    packageLockSha256: context.packageLockSha256,
    toolRuleHash: hashToolRuleInputs(context.cwd, stage),
  });
  return createHash("sha256").update(payload).digest("hex");
}

function cacheEntryPath(context: StaticCacheContext, key: string): string {
  return join(context.cacheDir, `${key}.json`);
}

export function readStaticStageCache(
  context: StaticCacheContext,
  stage: CachedStaticStage,
  baseSha?: string,
): CheckResult | null {
  if (!CACHED_STATIC_STAGES.has(stage)) return null;
  let key: string;
  try {
    key = computeStaticCacheKey(context, stage, baseSha);
  } catch {
    return null;
  }
  const target = cacheEntryPath(context, key);
  try {
    if (!lstatSync(target).isFile()) return null;
    const parsed = JSON.parse(readFileSync(target, "utf8")) as Partial<StaticCacheEntry>;
    if (
      parsed?.schemaVersion !== 1
      || parsed.stage !== stage
      || parsed.key !== key
      || parsed.status !== "PASS"
      || typeof parsed.detail !== "string"
    ) {
      return null;
    }
    return { check: stage, status: "PASS", detail: `${parsed.detail} [cached ${key.slice(0, 12)}]` };
  } catch {
    return null;
  }
}

export function writeStaticStageCache(
  context: StaticCacheContext,
  stage: CachedStaticStage,
  result: CheckResult,
  baseSha?: string,
): boolean {
  if (!CACHED_STATIC_STAGES.has(stage) || result.status !== "PASS") return false;
  if (readCleanHeadTree(context.cwd) !== context.tree) return false;
  let key: string;
  try {
    key = computeStaticCacheKey(context, stage, baseSha);
  } catch {
    return false;
  }
  const entry: StaticCacheEntry = {
    schemaVersion: 1,
    stage,
    key,
    status: "PASS",
    detail: result.detail,
    cachedAt: new Date().toISOString(),
  };
  const target = cacheEntryPath(context, key);
  const tmpPath = `${target}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`;
  try {
    mkdirSync(context.cacheDir, { recursive: true });
    writeFileSync(tmpPath, `${JSON.stringify(entry, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    renameSync(tmpPath, target);
    return true;
  } catch {
    try { rmSync(tmpPath, { force: true }); } catch { /* best-effort cleanup */ }
    return false;
  }
}

export async function withStaticStageCache(
  stage: string,
  run: () => Promise<CheckResult> | CheckResult,
  options: StaticCacheOptions = {},
): Promise<CheckResult> {
  if (!CACHED_STATIC_STAGES.has(stage as CachedStaticStage)) return run();
  const cachedStage = stage as CachedStaticStage;
  const context = resolveStaticCacheContext(options);
  if (context) {
    const hit = readStaticStageCache(context, cachedStage, options.baseSha);
    if (hit) return hit;
  }
  const result = await run();
  if (context && result.status === "PASS") {
    writeStaticStageCache(context, cachedStage, result, options.baseSha);
  }
  return result;
}
