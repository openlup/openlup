import { existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { env as processEnvironment } from "node:process";
import {
  collectTestFiles,
  isTestFile,
  matchContractPinRules,
  matchSiblingScriptTests,
  partitionByRunner,
} from "./matcher.mjs";
import {
  extractStaticImports,
  loadSubpathImportsMaps,
  loadWorkspacePackageExports,
  resolveImportPath,
} from "./resolver.mjs";
import {
  DEFAULT_MAX_DEPTH,
  REPOSITORY_ROOT,
  compareCodeUnits,
  isExistingFile,
  toPosixRelative,
} from "./shared.mjs";

const CACHE_SCHEMA_VERSION = 2;
const MEMORY_SPECIFIER_CACHE_MAX_ENTRIES = 20_000;
const BARREL_FILE_PATTERN = /^(?:packages|src)\/(?:.*\/)?index\.(?:[cm]?[jt]sx?)$/u;
const memorySpecifierCache = new Map();

export function findAffectedTests({
  changedFiles = [],
  rootDir = REPOSITORY_ROOT,
  maxDepth = DEFAULT_MAX_DEPTH,
  includePostgres = true,
  env = processEnvironment,
} = {}) {
  const normalizedChanged = [...new Set(
    changedFiles
      .map((filePath) => toPosixRelative(filePath, rootDir))
      .filter((filePath) => filePath !== null),
  )].sort(compareCodeUnits);

  const reasonsByTest = new Map();
  const minDepthByTest = new Map();
  const testsByChangedFile = new Map();
  const addReason = (testPath, reason, depth = 0, sourceFile = null) => {
    if (!includePostgres && testPath.startsWith("tests/postgres/")) {
      return;
    }
    let reasons = reasonsByTest.get(testPath);
    if (!reasons) {
      reasons = new Set();
      reasonsByTest.set(testPath, reasons);
    }
    reasons.add(reason);
    const prevDepth = minDepthByTest.get(testPath);
    if (prevDepth === undefined || depth < prevDepth) {
      minDepthByTest.set(testPath, depth);
    }
    if (sourceFile) {
      let reached = testsByChangedFile.get(sourceFile);
      if (!reached) {
        reached = new Set();
        testsByChangedFile.set(sourceFile, reached);
      }
      reached.add(testPath);
    }
  };

  // 1. Direct test matches
  for (const changedFile of normalizedChanged) {
    if (isTestFile(changedFile) && isExistingFile(rootDir, changedFile)) {
      addReason(changedFile, "direct", 0, changedFile);
    }
  }

  // 2. Contract-pin rules
  for (const changedFile of normalizedChanged) {
    for (const pinnedTest of matchContractPinRules(changedFile, rootDir)) {
      addReason(pinnedTest, "contract-pin", 0, changedFile);
    }
  }

  // 3. Sibling CLI tests for scripts/ entrypoints invoked as subprocesses
  for (const changedFile of normalizedChanged) {
    for (const siblingTest of matchSiblingScriptTests(changedFile, rootDir)) {
      addReason(siblingTest, "sibling-test", 0, changedFile);
    }
  }

  // 4. Reverse import graph (transitive reverse closure up to maxDepth)
  if (normalizedChanged.length > 0 && maxDepth > 0) {
    const testFiles = collectTestFiles(rootDir);
    const testFileSet = new Set(testFiles);
    const packageExportsMap = loadWorkspacePackageExports(rootDir);
    const subpathImportsMaps = loadSubpathImportsMaps(rootDir);
    const existingFileCache = new Map();
    const directImportsCache = new Map();
    const noCache = env.OPENLUP_PREFLIGHT_NO_CACHE === "1";
    const useDiskCache = env.CI !== "true"
      && !noCache
      && existsSync(resolve(rootDir, ".git"));
    const useMemoryCache = !useDiskCache && !noCache;
    const cacheFilePath = resolve(rootDir, ".context/scratch/affected-import-cache.json");
    let diskCache = Object.create(null);
    let diskCacheDirty = false;
    if (useDiskCache) {
      try {
        const parsed = JSON.parse(readFileSync(cacheFilePath, "utf8"));
        if (parsed && parsed.schemaVersion === CACHE_SCHEMA_VERSION && parsed.files && typeof parsed.files === "object" && !Array.isArray(parsed.files)) {
          diskCache = Object.assign(Object.create(null), parsed.files);
        }
      } catch {
        diskCache = Object.create(null);
      }
    }

    const getSpecifiers = (filePath) => {
      const fullPath = resolve(rootDir, filePath);
      try {
        if (useDiskCache || useMemoryCache) {
          const stat = statSync(fullPath);
          const entry = useDiskCache
            ? (Object.hasOwn(diskCache, filePath) ? diskCache[filePath] : undefined)
            : memorySpecifierCache.get(fullPath);
          if (entry && entry.mtimeMs === stat.mtimeMs && entry.size === stat.size && Array.isArray(entry.specifiers)) {
            return entry.specifiers;
          }
          const specifiers = extractStaticImports(readFileSync(fullPath, "utf8"), filePath);
          const nextEntry = { mtimeMs: stat.mtimeMs, size: stat.size, specifiers };
          if (useDiskCache) {
            diskCache[filePath] = nextEntry;
            diskCacheDirty = true;
          } else {
            if (!memorySpecifierCache.has(fullPath) && memorySpecifierCache.size >= MEMORY_SPECIFIER_CACHE_MAX_ENTRIES) {
              const oldestKey = memorySpecifierCache.keys().next().value;
              if (oldestKey !== undefined) {
                memorySpecifierCache.delete(oldestKey);
              }
            }
            memorySpecifierCache.set(fullPath, nextEntry);
          }
          return specifiers;
        }
        return extractStaticImports(readFileSync(fullPath, "utf8"), filePath);
      } catch {
        return null;
      }
    };

    const getDirectImports = (filePath) => {
      const cached = directImportsCache.get(filePath);
      if (cached) {
        return cached;
      }
      const specifiers = getSpecifiers(filePath);
      if (!specifiers) {
        directImportsCache.set(filePath, []);
        return [];
      }
      const resolved = [];
      for (const specifier of specifiers) {
        const target = resolveImportPath(
          specifier,
          filePath,
          rootDir,
          packageExportsMap,
          subpathImportsMaps,
          existingFileCache,
        );
        if (target && target !== filePath) {
          resolved.push(target);
        }
      }
      const uniqueResolved = [...new Set(resolved)];
      directImportsCache.set(filePath, uniqueResolved);
      return uniqueResolved;
    };

    // Expand forward from test files up to `maxDepth` hops and record reverse edges.
    const reverseAdj = new Map();
    let frontier = [...testFiles];
    const expanded = new Set();

    for (let depth = 0; depth < maxDepth && frontier.length > 0; depth += 1) {
      const nextFrontier = [];
      for (const filePath of frontier) {
        if (expanded.has(filePath)) {
          continue;
        }
        expanded.add(filePath);
        const imports = getDirectImports(filePath);
        for (const target of imports) {
          let dependents = reverseAdj.get(target);
          if (!dependents) {
            dependents = new Set();
            reverseAdj.set(target, dependents);
          }
          dependents.add(filePath);
          if (!expanded.has(target)) {
            nextFrontier.push(target);
          }
        }
      }
      frontier = nextFrontier;
    }

    if (useDiskCache && diskCacheDirty) {
      const tmpPath = `${cacheFilePath}.${process.pid}.tmp`;
      try {
        mkdirSync(dirname(cacheFilePath), { recursive: true });
        writeFileSync(tmpPath, JSON.stringify({ schemaVersion: CACHE_SCHEMA_VERSION, files: diskCache }));
        renameSync(tmpPath, cacheFilePath);
      } catch {
        try { unlinkSync(tmpPath); } catch { /* ignore cleanup error */ }
        // Disk cache is best-effort; ignore transient I/O errors.
      }
    }

    // BFS along reverse edges per changed file up to `maxDepth` (raw edge hops) while giving
    // pure `index.*` barrel files 0-hop weight in `depthByTest` so barrel-imported owning tests
    // keep `depth <= 1` during preflight narrowing.
    for (const changedFile of normalizedChanged) {
      const visitedDepth = new Map([[changedFile, { rawDepth: 0, effectiveDepth: 0 }]]);
      const queue = [{ filePath: changedFile, rawDepth: 0, effectiveDepth: 0 }];
      let head = 0;
      while (head < queue.length) {
        const { filePath, rawDepth, effectiveDepth } = queue[head++];
        if (rawDepth >= maxDepth) {
          continue;
        }
        const dependents = reverseAdj.get(filePath);
        if (!dependents) {
          continue;
        }
        const nextRawDepth = rawDepth + 1;
        for (const dependent of dependents) {
          const nextEffectiveDepth = effectiveDepth + (BARREL_FILE_PATTERN.test(dependent) ? 0 : 1);
          if (testFileSet.has(dependent)) {
            addReason(dependent, "import-graph", nextEffectiveDepth, changedFile);
          }
          const prev = visitedDepth.get(dependent);
          if (!prev || nextRawDepth < prev.rawDepth || nextEffectiveDepth < prev.effectiveDepth) {
            visitedDepth.set(dependent, {
              rawDepth: prev ? Math.min(prev.rawDepth, nextRawDepth) : nextRawDepth,
              effectiveDepth: prev ? Math.min(prev.effectiveDepth, nextEffectiveDepth) : nextEffectiveDepth,
            });
            queue.push({ filePath: dependent, rawDepth: nextRawDepth, effectiveDepth: nextEffectiveDepth });
          }
        }
      }
    }
  }

  const affectedTests = [...reasonsByTest.entries()]
    .sort(([left], [right]) => compareCodeUnits(left, right))
    .map(([path, reasons]) => ({
      path,
      reasons: [...reasons].sort(compareCodeUnits),
    }));

  const depthByTest = Object.fromEntries(
    [...minDepthByTest.entries()].sort(([left], [right]) => compareCodeUnits(left, right)),
  );

  const culprits = [...testsByChangedFile.entries()]
    .map(([path, reached]) => {
      let postgresCount = 0;
      for (const testPath of reached) {
        if (testPath.startsWith("tests/postgres/")) {
          postgresCount += 1;
        }
      }
      return { path, testCount: reached.size, postgresCount };
    })
    .filter(({ testCount }) => testCount > 0)
    .sort((a, b) => (b.testCount - a.testCount) || (b.postgresCount - a.postgresCount) || compareCodeUnits(a.path, b.path));

  return {
    changedFiles: normalizedChanged,
    affectedTests,
    runners: partitionByRunner(affectedTests),
    depthByTest,
    culprits,
  };
}
