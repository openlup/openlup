import { defaultExclude, defineConfig } from "vitest/config";
import { defaultClientConditions, defaultServerConditions } from "vite";
import react from "@vitejs/plugin-react";
import { randomUUID } from "node:crypto";
import { globSync, readFileSync } from "node:fs";
import { env as processEnvironment } from "node:process";
import path from "path";
import { digestKeyForPath, flatTestTimeoutMs, isDigestKey, type DurationSections } from "./scripts/ci-vitest-duration-keys.ts";
import { WeightedSequencer } from "./scripts/ci-vitest-sequencer.ts";
import { GIT_FIXTURE_SUITES } from "./scripts/ci-vitest-shard.mjs";
import { hasTargetedTestArgs } from "./scripts/disposable-docker.mjs";
import { resolveLocalVitestMaxWorkers } from "./scripts/resource-gate.mjs";

// The wrapper pins only its own child; a nested invocation gets a new identity.
const disposableRunKey = Symbol.for("openlup.disposable.run");
const disposableWrappedKey = Symbol.for("openlup.disposable.wrapped");
const disposableTargetedKey = Symbol.for("openlup.disposable.targeted");
const fastUnitKey = Symbol.for("openlup.vitest.fastUnit");
process[fastUnitKey] ??= processEnvironment.OPENLUP_VITEST_FAST_UNIT === "1";
delete processEnvironment.OPENLUP_VITEST_FAST_UNIT;
const isFastUnitRun = Boolean(process[fastUnitKey]);
process[disposableWrappedKey] ??= Boolean(processEnvironment.OPENLUP_DISPOSABLE_RUN_FROM_WRAPPER);
process[disposableTargetedKey] ??= isFastUnitRun || hasTargetedTestArgs(process.argv.slice(2));
process[disposableRunKey] ??= processEnvironment.OPENLUP_DISPOSABLE_RUN_FROM_WRAPPER ?? randomUUID();
processEnvironment.OPENLUP_DISPOSABLE_RUN = process[disposableRunKey];
delete processEnvironment.OPENLUP_DISPOSABLE_RUN_FROM_WRAPPER;

const isCoverageRun = process.argv.includes("--coverage");
const hasBailFlag = process.argv.some((arg) => arg === "--bail" || arg.startsWith("--bail="));
const isCoverageShard = process.env.VITEST_COVERAGE_SHARD === "1";
const useSerialCoverage = isCoverageRun && process.env.VITEST_COVERAGE_SERIAL === "1";
const isHostedCi = process.env.CI === "true";
const useCiCoverageWorkers = isCoverageRun && isHostedCi && !useSerialCoverage;
const useSummaryCoverageReporter = process.env.VITEST_COVERAGE_SUMMARY_ONLY === "1" || isHostedCi;
const coverageReportsDirectory = process.env.VITEST_COVERAGE_DIR ?? "./coverage";
const buildOutDir = process.env.OPENLUP_BUILD_OUT_DIR ?? "dist";

// Optional external duration pins are read once in this main-process config
// and provided to src/test/setup.ts. Without OPENLUP_VITEST_DURATIONS_FILE,
// test/hook timeouts keep their flat defaults. The public tree supplies no
// duration updater or planner. See CONTRIBUTING.md#test-scope-and-diagnostics.
const repositoryRoot = process.cwd();
const durationManifestFile = process.env.OPENLUP_VITEST_DURATIONS_FILE;
const durationManifest: DurationSections = durationManifestFile
  ? (JSON.parse(readFileSync(durationManifestFile, "utf8")) as DurationSections)
  : { defaultDurationMs: 0, durationsMs: {} };

// Exact-path test exclusion. `OPENLUP_VITEST_EXCLUDE_FILE` names a file holding one
// repository-relative test path per line; every listed file is dropped from the
// run.
//
// Apply exclusions inside every project: root CLI --exclude does not propagate
// to these projects. ci-test-scope.mjs supplies conservative exact-path selections;
// see CONTRIBUTING.md#extend-tooling-selection-conservatively.
// Refuse glob-only metacharacters (* ? { }); escape literal filename characters
// ([ ] ( ) ! + @ |), including dynamic-route names such as api/bff/[...path].test.ts.
// Malformed entries refuse instead of silently changing the selected scope.
const GLOB_ONLY_METACHARACTERS = /[*?{}]/;
const LITERAL_PATH_METACHARACTERS = /[[\]()!+@|]/g;

function readExactExclusions(): string[] {
  const source = process.env.OPENLUP_VITEST_EXCLUDE_FILE;
  if (!source) return [];
  const files = readFileSync(source, "utf8")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  for (const file of files) {
    if (file.startsWith("-") || file.startsWith("/") || file.includes("\\")
      || file.split("/").includes("..") || GLOB_ONLY_METACHARACTERS.test(file)
      || !/\.(?:test|spec)\.[cm]?[jt]sx?$/.test(file)) {
      throw new Error(`invalid exact Vitest exclusion: ${file}`);
    }
  }
  return files.map((file) => file.replace(LITERAL_PATH_METACHARACTERS, (character) => `\\${character}`));
}

const exactExclusions = readExactExclusions();
// Suites that manage Docker containers/volumes using `${process.pid}`-scoped names
// require OS-process isolation (`pool: "forks"`) so sibling workers never collide,
// and are excluded from the Docker-free `npm run test:unit` fast profile.
const DOCKER_REQUIRING_ROOT_SUITES = [
  "tests/postgres/**/*.{test,spec}.ts",
  "server/adapters/s3/objectStorageConformance.test.ts",
  "server/runtime/communications/marketingPostgresHost.test.ts",
  "tests/platform/channels/channelConsumer.test.ts",
  "tests/platform/inventory/inventoryConsumer.test.ts",
  "scripts/packages/outbox-consumer-proof.test.ts",
] as const;
// Suites that call worker_threads-unsupported Node APIs (`process.chdir` or
// `process.umask`), mutate process-wide `TZ` (Node.js worker_threads ignore
// dynamic `TZ` environment tzset() updates), or rely on per-process
// `${process.pid}` Docker container names stay on the `forks` pool while the
// remaining ~2,380 root suites run on `threads`.
const NODE_FORKS_COMPAT_FILES = [
  ...DOCKER_REQUIRING_ROOT_SUITES,
  "packages/platform/test/account-support/accountReadModels.test.ts",
  "packages/platform/test/lifecycle/appUpgrade.test.ts",
  "packages/platform/test/subscriptions/cancelOfferPolicy.test.ts",
  "scripts/agent-review-derived-carriers.test.ts",
  "scripts/preflight.test.ts",
] as const;
// Pure domain, adapter, runtime, API, infra, page, and platform unit suites share
// worker threads with `isolate: false` in `unit-pure` to avoid repeating
// module-graph import/setup overhead per file. Any file under these roots that
// mocks modules, stubs/mutates globals or env, opts into a DOM pragma, spawns
// child processes, opens HTTP servers, or relies on module-singleton store state
// stays in `node-isolated` (`pool: "threads"`, `isolate: true`) via
// `config/vitest-unit-pure-exclude.json`.
// scripts/run-vitest.test.ts enforces both disjoint coverage and pure-file safety.
const UNIT_PURE_ROOT_GLOBS = [
  "src/domains/**/*.{test,spec}.ts",
  "server/domains/**/*.{test,spec}.ts",
  "src/lib/**/*.{test,spec}.ts",
  "server/adapters/**/*.{test,spec}.ts",
  "server/shared/**/*.{test,spec}.ts",
  "mcp/**/*.{test,spec}.ts",
  "server/runtime/**/*.{test,spec}.ts",
  "api/**/*.{test,spec}.ts",
  "server/_lib/**/*.{test,spec}.ts",
  "server/infra/**/*.{test,spec}.ts",
  "src/pages/**/*.{test,spec}.ts",
  "packages/platform/test/**/*.{test,spec}.ts",
] as const;

type UnitPureExcludeManifest = {
  schemaVersion: number;
  files: string[];
  patterns?: string[];
};

const unitPureExcludeManifest = (() => {
  const raw = JSON.parse(
    readFileSync(path.resolve(repositoryRoot, "config/vitest-unit-pure-exclude.json"), "utf8"),
  ) as unknown;
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("config/vitest-unit-pure-exclude.json must be a JSON object");
  }
  const { schemaVersion, files, patterns } = raw as Record<string, unknown>;
  if (schemaVersion !== 1) {
    throw new Error(`config/vitest-unit-pure-exclude.json schemaVersion must be 1, got ${String(schemaVersion)}`);
  }
  if (!Array.isArray(files) || !files.every((entry): entry is string => typeof entry === "string")) {
    throw new Error("config/vitest-unit-pure-exclude.json files must be an array of strings");
  }
  if (patterns !== undefined && (!Array.isArray(patterns) || !patterns.every((entry): entry is string => typeof entry === "string"))) {
    throw new Error("config/vitest-unit-pure-exclude.json patterns must be an array of strings when present");
  }
  const normalizedFiles = files.map((entry) => {
    if (entry.startsWith("sha256:") && !isDigestKey(entry)) {
      throw new Error(`config/vitest-unit-pure-exclude.json contains malformed digest key: ${entry}`);
    }
    return isDigestKey(entry) ? entry : entry.split("\\").join("/");
  });
  return { schemaVersion: 1, files: normalizedFiles, patterns } satisfies UnitPureExcludeManifest;
})();
function resolveUnitPureExcludeFiles(entries: readonly string[], rootGlobs: readonly string[]): string[] {
  if (!entries.some(isDigestKey)) return [...entries];
  const byDigest = new Map<string, string[]>();
  const seen = new Set<string>();
  for (const glob of rootGlobs) {
    for (const file of globSync(glob, { cwd: repositoryRoot })) {
      const normalized = file.split("\\").join("/");
      if (seen.has(normalized)) continue;
      seen.add(normalized);
      const key = digestKeyForPath(normalized);
      const matches = byDigest.get(key);
      if (matches) matches.push(normalized);
      else byDigest.set(key, [normalized]);
    }
  }
  return entries.map((entry) => {
    if (!isDigestKey(entry)) return entry;
    const matches = byDigest.get(entry) ?? [];
    if (matches.length !== 1) {
      throw new Error(`config/vitest-unit-pure-exclude.json digest key ${entry} matched ${matches.length} files under UNIT_PURE_ROOT_GLOBS`);
    }
    return matches[0]!;
  });
}
const UNIT_PURE_ISOLATE_FILES = [
  ...(unitPureExcludeManifest.patterns ?? []),
  ...resolveUnitPureExcludeFiles(unitPureExcludeManifest.files, UNIT_PURE_ROOT_GLOBS),
];
const FAST_UNIT_EXCLUDES = isFastUnitRun
  ? [
      ...DOCKER_REQUIRING_ROOT_SUITES,
      "tests/postgres/**/*.{test,spec}.tsx",
      ...GIT_FIXTURE_SUITES,
    ]
  : [];

// Local runs default to 37.5% of cores, which is 6 of 16 on the measured host.
// That keeps overlapping runs on one shared machine and Docker engine
// responsive: against 75%, 6 workers halved host load for about 2% more
// whole-suite time and were faster when two runs overlapped (see
// docs/platform/plans/disposable-docker-test-resources.md). Vitest turns the
// percentage into a worker count from the available cores, with a minimum of
// one. Vitest reads VITEST_MAX_WORKERS as an integer worker count, so set it to
// a number like "4" to override per machine; scripts/run-vitest.mjs resolves a
// percentage in it to a count first. CI is intentionally left
// untouched so the dedicated coverage-shard worker counts below stay
// authoritative; see CONTRIBUTING.md#test-scope-and-diagnostics.
const localWorkerCap = resolveLocalVitestMaxWorkers({
  env: process.env,
  isCoverageRun,
  preservePercentDefault: true,
});

export default defineConfig({
  build: {
    outDir: buildOutDir,
  },
  test: {
    // Environment routing lives in projects below. A Node-project test needing
    // DOM opts in with @vitest-environment jsdom; see the canonical testing guide.
    globals: true,
    globalSetup: ["./tests/setup/disposable-docker.ts"],
    // Only this config runs in the Vitest main process. Workers are forked with their
    // own argv (`[node, workers/forks.js]`), so a setup file cannot see `--coverage`
    // for itself — `src/test/setup.ts` reads this to widen the testing-library async
    // budget for the contended coverage lane.
    provide: { coverageRun: isCoverageRun, durationManifest, hostedCi: isHostedCi, repositoryRoot },
    setupFiles: ["./tests/setup/scrub-git-env.ts", "./src/test/setup.ts"],
    // RR-L4: this is the FLOOR, not the ceiling. `src/test/setup.ts` runs once per
    // test file and raises it to `1.5 x` that file's pinned cost in
    // the duration manifest; a file the manifest does not weigh keeps
    // exactly these values. The constants moved to the module both readers share so
    // the floor a budget is computed against cannot drift from the one set here.
    testTimeout: flatTestTimeoutMs(isCoverageRun, isHostedCi),
    hookTimeout: flatTestTimeoutMs(isCoverageRun, isHostedCi),
    // Product-test failures are deterministic evidence and are never retried here.
    // Hosted CI shards rerun failed files once in scripts/ci-vitest-shard.mjs and
    // report every pass-on-rerun as flaky; see CONTRIBUTING.md.
    retry: 0,
    // Keep serial coverage available for explicit reproduction. CI uses two
    // workers so V8 coverage does not collapse into the very slow single-worker
    // path on hosted runners.
    fileParallelism: useSerialCoverage ? false : undefined,
    maxWorkers: useSerialCoverage ? 1 : useCiCoverageWorkers ? 2 : localWorkerCap,
    pool: "threads",
    sequence: isFastUnitRun || hasBailFlag ? undefined : {
      sequencer: WeightedSequencer,
    },
    projects: [
      {
        extends: true,
        test: {
          name: "unit-pure",
          environment: "node",
          isolate: false,
          include: [...UNIT_PURE_ROOT_GLOBS],
          exclude: [
            ...exactExclusions,
            ...FAST_UNIT_EXCLUDES,
            ...NODE_FORKS_COMPAT_FILES,
            ...UNIT_PURE_ISOLATE_FILES,
            "**/node_modules/**",
          ],
        },
      },
      {
        extends: true,
        test: {
          name: "node",
          environment: "node",
          include: [
            "api/**/*.{test,spec}.ts",
            "mcp/**/*.{test,spec}.ts",
            "scripts/**/*.{test,spec}.ts",
            "server/**/*.{test,spec}.ts",
            "packages/outbox/test/**/*.{test,spec}.ts",
            "packages/platform/test/**/*.{test,spec}.ts",
            // src logic tests; the dom project owns the excluded trees below.
            "src/**/*.{test,spec}.ts",
            // Golden-master harness (Platform Portability): deterministic dispatcher contract.
            // Narrow glob so Playwright specs under tests/preview/ stay out of vitest.
            "tests/golden-master/**/*.{test,spec}.ts",
            // W10: node-postgres RLS round-trip (docker-gated, self-skips when no daemon).
            "tests/postgres/**/*.{test,spec}.ts",
            "tests/platform/**/*.{test,spec}.ts",
            // Only checkout helper .test.ts files; adjacent Playwright .spec.ts
            // journeys retain their explicit browser runner.
            "tests/preview/checkout/helpers/**/*.test.ts",
          ],
          exclude: [
            ...exactExclusions,
            ...FAST_UNIT_EXCLUDES,
            ...NODE_FORKS_COMPAT_FILES,
            ...UNIT_PURE_ROOT_GLOBS,
            "**/node_modules/**",
            "src/components/**",
            "src/hooks/**",
            "src/test/**",
          ],
        },
      },
      {
        extends: true,
        test: {
          name: "node-isolated",
          environment: "node",
          include: [...UNIT_PURE_ISOLATE_FILES],
          exclude: [
            ...exactExclusions,
            ...FAST_UNIT_EXCLUDES,
            ...NODE_FORKS_COMPAT_FILES,
            "**/node_modules/**",
          ],
        },
      },
      {
        extends: true,
        test: {
          name: "node-forks",
          environment: "node",
          pool: "forks",
          include: [...NODE_FORKS_COMPAT_FILES],
          exclude: [...exactExclusions, ...FAST_UNIT_EXCLUDES],
        },
      },
      {
        extends: true,
        plugins: [react()],
        test: {
          name: "dom",
          environment: "jsdom",
          include: [
            "src/**/*.{test,spec}.tsx",
            "src/components/**/*.{test,spec}.ts",
            "src/hooks/**/*.{test,spec}.ts",
            "src/test/**/*.{test,spec}.ts",
            // Cross-boundary browser/application gates may exercise src and
            // injected server fakes without living inside either domain.
            "tests/stripe/**/*.{test,spec}.tsx",
            "tests/postgres/**/*.{test,spec}.tsx",
          ],
          // Spelled out only so the exact exclusions above can be appended; the
          // rest is Vitest's own default, which this project used implicitly.
          exclude: [...defaultExclude, ...exactExclusions, ...FAST_UNIT_EXCLUDES],
        },
      },
    ],
    coverage: {
      provider: "v8",
      reporter: isCoverageShard
        ? ["json"]
        : useSummaryCoverageReporter
        ? ["json-summary"]
        : ["text", "html", "json-summary"],
      processingConcurrency: useSerialCoverage ? 1 : undefined,
      reportsDirectory: coverageReportsDirectory,
      thresholds: isCoverageShard ? undefined : {
        statements: 80,
        branches: 65,
        functions: 75,
        lines: 80,
      },
      include: [
        "api/**/*.ts",
        "server/**/*.ts",
        "src/**/*.{ts,tsx}",
      ],
      exclude: [
        "**/*.test.{ts,tsx}",
        "**/*.spec.{ts,tsx}",
        // Product coverage owns only api/server/src (the include list
        // above). V8 can still report imported files outside `include`, so keep
        // the non-product test/tooling roots explicitly out of the denominator.
        "mcp/**",
        "scripts/**",
        "tests/**",
        // The extracted package owns a stricter package-local coverage/no-zero gate.
        "packages/core/**",
        "src/test/**",
        // Pure transport declarations contain no executable behavior. Runtime
        // implementations and every Vercel adapter remain instrumented.
        "server/_lib/types/**",
        "src/vite-env.d.ts",
        "src/integrations/supabase/types.ts",
        "src/components/ui/**",
        // Dev-only visual harnesses (DEV-gated routes, never in prod bundles):
        // they render real components with fixtures for diffing, not coverage targets.
        "**/__harness__/**",
      ],
    },
  },
  resolve: {
    alias: { "@": path.resolve(__dirname, "./src") },
    conditions: [...defaultClientConditions],
  },
  ssr: {
    noExternal: ["@openlup/core"],
    resolve: {
      conditions: [...defaultServerConditions],
    },
  },
});
