import { existsSync, readdirSync } from "node:fs";
import { posix, resolve } from "node:path";
import {
  IGNORED_DIRS,
  REPOSITORY_ROOT,
  compareCodeUnits,
  isExistingFile,
} from "./shared.mjs";

const DIRECT_TEST_PATTERN = /\.(?:test|spec)\.(?:ts|tsx|js|mjs|cjs)$/u;
const PACKAGE_TEST_PATTERN = /\.(?:test|spec)\.(?:ts|tsx|js|mjs)$/u;
const SCRIPT_TEST_PATTERN = /\.(?:test|spec)\.(?:ts|mjs)$/u;
const TS_TEST_PATTERN = /\.(?:test|spec)\.(?:ts|tsx)$/u;
const SCRIPT_SOURCE_PATTERN = /^scripts\/(.+)\.(?:ts|mts|cts|js|mjs|cjs)$/u;

const ROOT_VITEST_PATTERNS = [
  /^(?:api|mcp|scripts|server)\/.+\.(?:test|spec)\.ts$/u,
  /^packages\/(?:outbox|platform)\/test\/.+\.(?:test|spec)\.ts$/u,
  /^src\/.+\.(?:test|spec)\.tsx?$/u,
  /^tests\/(?:golden-master|postgres|platform)\/.+\.(?:test|spec)\.ts$/u,
  /^tests\/preview\/checkout\/helpers\/.+\.test\.ts$/u,
  /^tests\/(?!preview\/)[^/]+\/.+\.(?:test|spec)\.tsx$/u,
];
const CORE_VITEST_PATTERN = /^packages\/core\/test\/.+\.(?:test|spec)\.(?:ts|tsx|js|mjs)$/u;

const CONTRACT_PIN_RULES = [
  {
    // The reuse fixture mirrors the signed queue payload across an indirect import.
    match: (filePath) => filePath === "scripts/agent-review-queue-source.mjs",
    tests: ["scripts/public-ci-reuse.test.ts"],
  },
  {
    match: (filePath) =>
      /^packages\/platform\/src\/[^/]+\/settings-data\.json$/u.test(filePath)
      || filePath === "packages/platform/settings-catalog.json",
    tests: [
      "scripts/settings-catalogue.test.ts",
      "packages/platform/test/operations/settingsCommand.test.ts",
      "packages/platform/test/operations/settingsCandidateParity.test.ts",
    ],
  },
  {
    match: (filePath) => filePath === "packages/platform/jobs-catalog.json",
    tests: [
      "scripts/jobs-catalogue.test.ts",
      "packages/platform/test/lifecycle/jobsCli.test.ts",
    ],
  },
  {
    match: (filePath) =>
      filePath === "packages/platform/src/lifecycle/openlup.mjs"
      || filePath.startsWith("packages/platform/src/lifecycle/openlup-cli/"),
    tests: [
      "packages/platform/test/lifecycle/jobsCli.test.ts",
    ],
  },
  {
    match: (filePath) => filePath === "packages/platform/settings-refusals.json",
    tests: [
      "scripts/packages/distribution-cli-settings.test.ts",
    ],
  },
  {
    match: (filePath) => /^examples\/neutral-store\/owned\/.+$/u.test(filePath),
    tests: [
      "packages/platform/test/operations/settingsCommand.test.ts",
      "packages/platform/test/operations/settingsRead.test.ts",
      "scripts/packages/distribution-cli-settings.test.ts",
    ],
  },
  {
    match: (filePath) => filePath.startsWith("examples/neutral-store/"),
    tests: [
      "scripts/packages/distribution-cli-proof.test.ts",
      "scripts/starter-browser-ci.test.ts",
    ],
  },
  {
    match: (filePath) =>
      /^packages\/[^/]+\/release-gates\.json$/u.test(filePath)
      || filePath.startsWith("packages/core/docs/guide/"),
    tests: [
      "scripts/packages/package-size-policy.test.ts",
      "scripts/documentation-cli.test.ts",
    ],
  },
  {
    // The static lookup-row test and the exit-code witness read the matrix as text, so no import edge selects them.
    match: (filePath) => filePath === "scripts/agent-context/evaluate.mjs",
    tests: [
      "packages/platform/test/storefront/testing/storefrontReference.test.ts",
      "scripts/agent-context/matrix-exit.test.ts",
    ],
  },
  {
    // The generator and the declaration-variant witness load built modules.
    match: (filePath) =>
      filePath.startsWith("packages/platform/src/storefront/registry/")
      || /^packages\/platform\/src\/lifecycle\/(?:index|appVerification|purchaseContinuationFlow|quoteSessionFlow|storefrontCapabilities|storefrontFlowReadiness|storefrontVerification)\.ts$/u.test(filePath)
      || /^packages\/platform\/src\/storefront\/testing\/(?:index|contracts|scenarios|fixtureStates|runnerValidation)\.ts$/u.test(filePath),
    tests: ["packages/platform/test/storefront/testing/storefrontReference.test.ts"],
  },
  {
    match: (filePath) => filePath === "config/openlup-publication-catalog.json",
    tests: [
      "scripts/oss-published-tree-check.test.ts",
    ],
  },
  {
    match: (filePath) => filePath === "config/openlup-packages.json",
    tests: [
      "scripts/oss-published-tree-check.test.ts",
      "scripts/packages/package-size-policy.test.ts",
      "scripts/packages/packages-check.test.ts",
    ],
  },
  {
    match: (filePath) => filePath === "config/vitest-shard-weights.json",
    tests: [
      "scripts/ci-vitest-shard.test.ts",
    ],
  },
  {
    match: (filePath) =>
      filePath === "config/ci-postgres-suite-closures.json"
      || (filePath.startsWith("tests/postgres/") && filePath !== "tests/postgres/current-installation-inventory.json")
      || filePath.startsWith("tests/helpers/"),
    tests: [
      "scripts/ci-test-scope.test.ts",
    ],
  },
  {
    match: (filePath) => filePath === "config/ci-quarantine.json",
    tests: [
      "scripts/ci-quarantine.test.ts",
    ],
  },
  {
    match: (filePath) => filePath === "config/reviewed-platform-forwards.json",
    tests: [
      "scripts/platform-migration-manifest.test.ts",
      "scripts/reviewed-native-store-forward.test.ts",
    ],
  },
  {
    match: (filePath) => filePath === "config/doc-routing.json",
    tests: [
      "scripts/agent-review-derived-carriers.test.ts",
      "scripts/documentation-cli.test.ts",
    ],
  },
  {
    match: (filePath) => filePath === "config/environment-variables.json",
    tests: [
      "scripts/packages/release-bump.test.ts",
      "scripts/preflight.test.ts",
    ],
  },
  {
    match: (filePath) => /^supabase\/migrations\/[^/]+\.sql$/u.test(filePath),
    tests: [
      "scripts/platform-migration-manifest.test.ts",
      "scripts/pgtap-parity.test.ts",
    ],
  },
  {
    match: (filePath) => /^db\/platform\/migrations\/[^/]+\.sql$/u.test(filePath)
      || /^packages\/[^/]+\/sql\/[^/]+\.sql$/u.test(filePath),
    tests: [
      "scripts/platform-migration-manifest.test.ts",
      "scripts/packages/platform-migration-projection.test.ts",
      "scripts/pgtap-parity.test.ts",
      "scripts/sql-admit.test.ts",
    ],
  },
  {
    match: (filePath) => filePath === "docs/platform/DATA_AND_MIGRATIONS.md"
      || /^docs\/platform\/migrations\/[^/]+\.md$/u.test(filePath),
    tests: [
      "scripts/documentation-links.test.ts",
      "scripts/reviewed-native-store-forward.test.ts",
    ],
  },
];

export function isTestFile(filePath) {
  return DIRECT_TEST_PATTERN.test(filePath);
}

export function classifyTestRunner(testPath) {
  const normalized = testPath.split("\\").join("/");
  if (ROOT_VITEST_PATTERNS.some((pattern) => pattern.test(normalized))) {
    return "root-vitest";
  }
  if (CORE_VITEST_PATTERN.test(normalized)) {
    return "core-vitest";
  }
  return "separate";
}

export function partitionByRunner(affectedTests) {
  const rootVitest = [];
  const coreVitest = [];
  const separate = [];
  for (const item of affectedTests) {
    const runner = classifyTestRunner(item.path);
    if (runner === "root-vitest") {
      rootVitest.push(item.path);
    } else if (runner === "core-vitest") {
      coreVitest.push(item.path);
    } else {
      separate.push(item.path);
    }
  }
  return {
    rootVitest: rootVitest.sort(compareCodeUnits),
    coreVitest: coreVitest.sort(compareCodeUnits),
    separate: separate.sort(compareCodeUnits),
  };
}

export function matchContractPinRules(changedFile, rootDir = REPOSITORY_ROOT) {
  const matched = [];
  for (const rule of CONTRACT_PIN_RULES) {
    if (rule.match(changedFile)) {
      for (const candidate of rule.tests) {
        if (isExistingFile(rootDir, candidate)) {
          matched.push(candidate);
        }
      }
    }
  }
  return [...new Set(matched)].sort(compareCodeUnits);
}

export function matchSiblingScriptTests(changedFile, rootDir = REPOSITORY_ROOT) {
  if (isTestFile(changedFile)) {
    return [];
  }
  const match = SCRIPT_SOURCE_PATTERN.exec(changedFile);
  if (!match) {
    return [];
  }
  const stem = match[1];
  const candidates = [
    `scripts/${stem}.test.ts`,
    `scripts/${stem}.test.mjs`,
    `scripts/${stem}.spec.ts`,
    `scripts/${stem}.spec.mjs`,
  ];
  return candidates.filter((candidate) => isExistingFile(rootDir, candidate)).sort(compareCodeUnits);
}

function walkMatchingFiles(rootDir, startRelDir, matcher, results) {
  const startAbs = resolve(rootDir, startRelDir);
  if (!existsSync(startAbs)) {
    return;
  }
  const stack = [startRelDir];
  while (stack.length > 0) {
    const currentRel = stack.pop();
    const currentAbs = resolve(rootDir, currentRel);
    let entries;
    try {
      entries = readdirSync(currentAbs, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (!IGNORED_DIRS.has(entry.name)) {
          stack.push(posix.join(currentRel, entry.name));
        }
      } else if (entry.isFile()) {
        const fileRel = posix.join(currentRel, entry.name);
        if (matcher(fileRel)) {
          results.add(fileRel);
        }
      }
    }
  }
}

export function collectTestFiles(rootDir = REPOSITORY_ROOT) {
  const found = new Set();

  // packages/**/test/**/*.test.{ts,tsx,js,mjs}
  const packagesAbs = resolve(rootDir, "packages");
  if (existsSync(packagesAbs)) {
    for (const entry of readdirSync(packagesAbs, { withFileTypes: true })) {
      if (entry.isDirectory() && !IGNORED_DIRS.has(entry.name)) {
        walkMatchingFiles(
          rootDir,
          posix.join("packages", entry.name, "test"),
          (fileRel) => PACKAGE_TEST_PATTERN.test(fileRel),
          found,
        );
      }
    }
  }

  // scripts/**/*.test.{ts,mjs}
  walkMatchingFiles(rootDir, "scripts", (fileRel) => SCRIPT_TEST_PATTERN.test(fileRel), found);

  // tests/**/*.{test,spec}.{ts,tsx}
  walkMatchingFiles(rootDir, "tests", (fileRel) => TS_TEST_PATTERN.test(fileRel), found);

  // src/**/*.{test,spec}.{ts,tsx}
  walkMatchingFiles(rootDir, "src", (fileRel) => TS_TEST_PATTERN.test(fileRel), found);

  // api/**/*.{test,spec}.{ts,tsx}, server/**/*.{test,spec}.{ts,tsx}, mcp/**/*.{test,spec}.{ts,tsx}
  walkMatchingFiles(rootDir, "api", (fileRel) => TS_TEST_PATTERN.test(fileRel), found);
  walkMatchingFiles(rootDir, "server", (fileRel) => TS_TEST_PATTERN.test(fileRel), found);
  walkMatchingFiles(rootDir, "mcp", (fileRel) => TS_TEST_PATTERN.test(fileRel), found);

  return [...found].sort(compareCodeUnits);
}
