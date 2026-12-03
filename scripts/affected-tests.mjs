#!/usr/bin/env node

import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { findAffectedTests } from "./affected-tests/graph.mjs";
import {
  extractStaticImports,
  loadSubpathImportsMaps,
  loadWorkspacePackageExports,
  resolveImportPath,
} from "./affected-tests/resolver.mjs";
import {
  classifyTestRunner,
  collectTestFiles,
  isTestFile,
  matchContractPinRules,
  matchSiblingScriptTests,
} from "./affected-tests/matcher.mjs";
import {
  collectChangedFilesFromGit,
  executeAffectedRootVitest,
  formatAffectedTestsText,
  parseAffectedArgs,
  resolveDefaultBaseRef,
} from "./affected-tests/runner.mjs";
import { DEFAULT_MAX_DEPTH, REPOSITORY_ROOT } from "./affected-tests/shared.mjs";

export {
  DEFAULT_MAX_DEPTH,
  classifyTestRunner,
  collectChangedFilesFromGit,
  collectTestFiles,
  executeAffectedRootVitest,
  extractStaticImports,
  findAffectedTests,
  formatAffectedTestsText,
  isTestFile,
  loadSubpathImportsMaps,
  loadWorkspacePackageExports,
  matchContractPinRules,
  matchSiblingScriptTests,
  parseAffectedArgs,
  resolveDefaultBaseRef,
  resolveImportPath,
};

function main(argv = process.argv.slice(2)) {
  const {
    base: requestedBase,
    files,
    json,
    run,
    dryRun,
    hosted,
    noPostgres,
    maxDepth,
    vitestArgs,
  } = parseAffectedArgs(argv);
  const base = files !== null ? null : (requestedBase ?? resolveDefaultBaseRef(REPOSITORY_ROOT));
  const changedFiles = files !== null ? files : collectChangedFilesFromGit(base, REPOSITORY_ROOT);
  const result = findAffectedTests({
    changedFiles,
    rootDir: REPOSITORY_ROOT,
    maxDepth,
    includePostgres: !noPostgres,
  });
  const payload = {
    base,
    changedFiles: result.changedFiles,
    affectedTests: result.affectedTests,
    runners: result.runners,
  };

  if (json) {
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    return 0;
  }

  process.stdout.write(formatAffectedTestsText({ ...payload, hosted, vitestArgs }));

  if (!run || dryRun) {
    return 0;
  }

  if (result.runners.rootVitest.length === 0) {
    process.stdout.write("No affected root Vitest files to run.\n");
    return 0;
  }

  return executeAffectedRootVitest({
    rootVitest: result.runners.rootVitest,
    hosted,
    vitestArgs,
    rootDir: REPOSITORY_ROOT,
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 2;
  }
}
