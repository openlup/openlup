import { statSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const REPOSITORY_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
export const DEFAULT_MAX_DEPTH = 8;

export const IGNORED_DIRS = new Set([
  ".git",
  ".worktrees",
  "coverage",
  "dist",
  "node_modules",
  "playwright-report",
  "test-results",
]);

export function compareCodeUnits(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

export function toPosixRelative(rawPath, rootDir) {
  if (typeof rawPath !== "string") {
    return null;
  }
  const trimmed = rawPath.trim();
  if (!trimmed) {
    return null;
  }
  const normalizedInput = trimmed.split("\\").join("/");
  const resolvedRoot = resolve(rootDir);
  const absolutePath = resolve(resolvedRoot, normalizedInput);
  const rel = relative(resolvedRoot, absolutePath).split("\\").join("/");
  if (!rel || rel.startsWith("..") || rel.startsWith("/")) {
    return null;
  }
  return rel;
}

export function isExistingFile(rootDir, relPath, cache = null) {
  if (cache) {
    const cached = cache.get(relPath);
    if (cached !== undefined) {
      return cached;
    }
  }
  let exists = false;
  try {
    exists = statSync(resolve(rootDir, relPath)).isFile();
  } catch {
    exists = false;
  }
  if (cache) {
    cache.set(relPath, exists);
  }
  return exists;
}
