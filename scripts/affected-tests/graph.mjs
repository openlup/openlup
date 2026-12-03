import { readFileSync } from "node:fs";
import { resolve } from "node:path";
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

export function findAffectedTests({
  changedFiles = [],
  rootDir = REPOSITORY_ROOT,
  maxDepth = DEFAULT_MAX_DEPTH,
  includePostgres = true,
} = {}) {
  const normalizedChanged = [...new Set(
    changedFiles
      .map((filePath) => toPosixRelative(filePath, rootDir))
      .filter((filePath) => filePath !== null),
  )].sort(compareCodeUnits);

  const reasonsByTest = new Map();
  const addReason = (testPath, reason) => {
    if (!includePostgres && testPath.startsWith("tests/postgres/")) {
      return;
    }
    let reasons = reasonsByTest.get(testPath);
    if (!reasons) {
      reasons = new Set();
      reasonsByTest.set(testPath, reasons);
    }
    reasons.add(reason);
  };

  // 1. Direct test matches
  for (const changedFile of normalizedChanged) {
    if (isTestFile(changedFile) && isExistingFile(rootDir, changedFile)) {
      addReason(changedFile, "direct");
    }
  }

  // 2. Contract-pin rules
  for (const changedFile of normalizedChanged) {
    for (const pinnedTest of matchContractPinRules(changedFile, rootDir)) {
      addReason(pinnedTest, "contract-pin");
    }
  }

  // 3. Sibling CLI tests for scripts/ entrypoints invoked as subprocesses
  for (const changedFile of normalizedChanged) {
    for (const siblingTest of matchSiblingScriptTests(changedFile, rootDir)) {
      addReason(siblingTest, "sibling-test");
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

    const getDirectImports = (filePath) => {
      const cached = directImportsCache.get(filePath);
      if (cached) {
        return cached;
      }
      let source;
      try {
        source = readFileSync(resolve(rootDir, filePath), "utf8");
      } catch {
        directImportsCache.set(filePath, []);
        return [];
      }
      const specifiers = extractStaticImports(source, filePath);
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

    // BFS along reverse edges from changedFiles up to `maxDepth`.
    const visitedDepth = new Map();
    const queue = [];
    for (const changedFile of normalizedChanged) {
      visitedDepth.set(changedFile, 0);
      queue.push({ filePath: changedFile, depth: 0 });
    }

    let head = 0;
    while (head < queue.length) {
      const { filePath, depth } = queue[head++];
      if (depth >= maxDepth) {
        continue;
      }
      const dependents = reverseAdj.get(filePath);
      if (!dependents) {
        continue;
      }
      const nextDepth = depth + 1;
      for (const dependent of dependents) {
        if (testFileSet.has(dependent)) {
          addReason(dependent, "import-graph");
        }
        const prevDepth = visitedDepth.get(dependent);
        if (prevDepth === undefined || nextDepth < prevDepth) {
          visitedDepth.set(dependent, nextDepth);
          queue.push({ filePath: dependent, depth: nextDepth });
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

  return {
    changedFiles: normalizedChanged,
    affectedTests,
    runners: partitionByRunner(affectedTests),
  };
}
