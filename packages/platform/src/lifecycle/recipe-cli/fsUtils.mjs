// Filesystem, path/symlink hardening, catalog discovery, and hashing helpers for `openlup recipe`.
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

export function asciiCompare(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function shellEscape(value) {
  return /^[A-Za-z0-9_./=:@-]+$/u.test(value) ? value : `'${value.replaceAll("'", "'\"'\"'")}'`;
}

export function shellCommand(parts) {
  return `npx --no -- openlup ${parts.map(shellEscape).join(" ")}`;
}

export function isContained(root, target) {
  const rel = relative(root, target);
  return !isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`);
}

export function isSafeRelativePosixPath(relPath) {
  if (typeof relPath !== "string" || relPath.length === 0 || relPath.length > 512) return false;
  if (relPath.includes("\u0000") || relPath.includes("\\") || relPath.includes(":")) return false;
  if (relPath.startsWith("/") || relPath.endsWith("/") || relPath.includes("//")) return false;
  if (Buffer.from(relPath, "utf8").toString("utf8") !== relPath) return false;
  const parts = relPath.split("/");
  for (const part of parts) {
    if (!part || part === "." || part === ".." || part === ".git" || part === "node_modules") {
      return false;
    }
  }
  return true;
}

export function validateFileListUniqueness(paths) {
  const folded = new Set();
  const parents = new Set();
  for (const relPath of paths) {
    if (!isSafeRelativePosixPath(relPath)) {
      return `Unsafe relative path in manifest files.allFiles: ${String(relPath)}`;
    }
    const key = relPath.normalize("NFC").toLowerCase();
    if (folded.has(key)) {
      return `Case or Unicode normalization collision in manifest files.allFiles: ${relPath}`;
    }
    folded.add(key);
    const segments = relPath.split("/");
    for (let i = 1; i < segments.length; i += 1) {
      parents.add(segments.slice(0, i).join("/").normalize("NFC").toLowerCase());
    }
  }
  for (const key of folded) {
    if (parents.has(key)) {
      return `File/directory path collision in manifest files.allFiles: ${key}`;
    }
  }
  return null;
}

export function makeFinding(code, observed, cause, fix, recheck, extra = {}) {
  return {
    code,
    observed,
    cause,
    fix,
    recheck,
    evidence: {
      declared: extra.declared ?? "Recipe manifest and catalog contract",
      bound: extra.bound ?? "Offline local filesystem",
      checked: extra.checked ?? "Recipe CLI check",
      unknown: extra.unknown ?? ["Stage 4 live provider account credentials and remote API state"],
    },
  };
}

export async function statOrNull(target) {
  try {
    return await fs.lstat(target);
  } catch (error) {
    if (error && (error.code === "ENOENT" || error.code === "ENOTDIR")) return null;
    throw error;
  }
}

export async function assertNoSymlinkSegments(baseDir, relPosixPath) {
  let current = baseDir;
  const segments = relPosixPath.split("/");
  for (const segment of segments) {
    current = join(current, segment);
    const st = await statOrNull(current);
    if (!st) break;
    if (st.isSymbolicLink()) {
      throw new Error(`SYMLINK_REFUSED:${relPosixPath}`);
    }
  }
}

export async function assertNoSymlinkAncestors(absPath) {
  const parts = resolve(absPath).split(sep);
  let current = parts[0] === "" ? sep : parts[0];
  for (let i = 1; i < parts.length; i += 1) {
    if (!parts[i]) continue;
    current = join(current, parts[i]);
    const st = await statOrNull(current);
    if (!st) break;
    if (st.isSymbolicLink()) {
      // Allow standard macOS top-level OS aliases (/tmp -> /private/tmp, /var -> /private/var).
      if ((current === "/tmp" || current === "/var") && (await fs.realpath(current)) === `/private${current}`) {
        continue;
      }
      throw new Error(`SYMLINK_REFUSED:${current}`);
    }
  }
}

export function displayPath(cwdReal, absPath) {
  const rel = relative(cwdReal, absPath);
  if (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`)) {
    return rel || ".";
  }
  return absPath;
}

export async function canonicalizePathWithMissingTail(absPath) {
  await assertNoSymlinkAncestors(absPath);
  let cursor = resolve(absPath);
  const missingTail = [];
  for (;;) {
    const st = await statOrNull(cursor);
    if (st) {
      const realBase = await fs.realpath(cursor);
      return missingTail.length > 0 ? join(realBase, ...missingTail.reverse()) : realBase;
    }
    const parent = dirname(cursor);
    if (parent === cursor) return cursor;
    missingTail.push(cursor.slice(parent.endsWith(sep) ? parent.length : parent.length + 1));
    cursor = parent;
  }
}

export async function resolveCatalogDir(explicitCatalog, cwd) {
  if (explicitCatalog !== undefined) {
    if (typeof explicitCatalog !== "string" || !explicitCatalog.trim()) {
      return { ok: false, exitCode: 64, code: "OPENLUP_E_CLI_INPUT", message: "Empty --catalog path." };
    }
    const candidate = resolve(cwd, explicitCatalog);
    try {
      await assertNoSymlinkAncestors(candidate);
    } catch {
      return {
        ok: false,
        exitCode: 74,
        code: "OPENLUP_E_RECIPE_UNSAFE_PATH",
        message: `Refused symlinked catalog path: ${explicitCatalog}`,
      };
    }
    const st = await statOrNull(candidate);
    if (!st || !st.isDirectory() || st.isSymbolicLink()) {
      return {
        ok: false,
        exitCode: 74,
        code: "OPENLUP_E_RECIPE_CATALOG_NOT_FOUND",
        message: `Catalog directory does not exist or is not an ordinary directory: ${explicitCatalog}`,
      };
    }
    const canonical = await fs.realpath(candidate);
    const idxStat = await statOrNull(join(canonical, "index.json"));
    if (!idxStat || !idxStat.isFile() || idxStat.isSymbolicLink()) {
      return {
        ok: false,
        exitCode: 74,
        code: "OPENLUP_E_RECIPE_CATALOG_NOT_FOUND",
        message: `No readable index.json found in catalog directory: ${explicitCatalog}`,
      };
    }
    return { ok: true, dir: canonical };
  }

  let dir = await fs.realpath(cwd);
  for (;;) {
    const nested = join(dir, "recipes");
    const nestedStat = await statOrNull(nested);
    if (nestedStat && nestedStat.isDirectory() && !nestedStat.isSymbolicLink()) {
      const nestedIdx = await statOrNull(join(nested, "index.json"));
      if (nestedIdx && nestedIdx.isFile() && !nestedIdx.isSymbolicLink()) {
        return { ok: true, dir: await fs.realpath(nested) };
      }
    }
    const directIdx = await statOrNull(join(dir, "index.json"));
    const directSchemaDir = await statOrNull(join(dir, "schema"));
    const directSchema =
      directSchemaDir && directSchemaDir.isDirectory() && !directSchemaDir.isSymbolicLink()
        ? await statOrNull(join(dir, "schema", "recipe.schema.json"))
        : null;
    if (
      directIdx &&
      directIdx.isFile() &&
      !directIdx.isSymbolicLink() &&
      directSchema &&
      directSchema.isFile() &&
      !directSchema.isSymbolicLink()
    ) {
      return { ok: true, dir };
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }

  return {
    ok: false,
    exitCode: 74,
    code: "OPENLUP_E_RECIPE_CATALOG_NOT_FOUND",
    message: "Could not locate a recipes/index.json catalog from the current directory.",
  };
}

export async function readIndexJson(catalogDir) {
  const raw = await fs.readFile(join(catalogDir, "index.json"), "utf8");
  const parsed = JSON.parse(raw);
  if (
    !parsed ||
    typeof parsed !== "object" ||
    parsed.schemaVersion !== 1 ||
    !Array.isArray(parsed.recipes)
  ) {
    throw new Error("INVALID_INDEX_JSON");
  }
  return parsed;
}

export async function collectDiskFiles(rootDir, currentDir = rootDir, prefix = "", out = []) {
  const entries = await fs.readdir(currentDir, { withFileTypes: true });
  entries.sort((a, b) => asciiCompare(a.name, b.name));
  for (const entry of entries) {
    if (entry.name === ".DS_Store") continue;
    const full = join(currentDir, entry.name);
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const st = await fs.lstat(full);
    if (st.isSymbolicLink()) {
      throw new Error(`SYMLINK_REFUSED:${rel}`);
    }
    if (st.isDirectory()) {
      await collectDiskFiles(rootDir, full, rel, out);
    } else if (st.isFile()) {
      out.push(rel);
    }
  }
  return out;
}

export async function hashRecipeTree(recipeDir, relPaths) {
  const files = [];
  const treeHasher = createHash("sha256");
  const sorted = [...relPaths].sort(asciiCompare);
  for (const relPath of sorted) {
    const full = join(recipeDir, ...relPath.split("/"));
    const st = await fs.lstat(full);
    if (!st.isFile() || st.isSymbolicLink()) {
      throw new Error(`UNSAFE_SOURCE_FILE:${relPath}`);
    }
    const bytes = await fs.readFile(full);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    files.push({ path: relPath, sha256 });
    treeHasher.update(`${relPath}:${sha256}\n`, "utf8");
  }
  return {
    recipeTreeSha256: treeHasher.digest("hex"),
    files,
  };
}
