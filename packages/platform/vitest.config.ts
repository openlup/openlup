import { createHash } from "node:crypto";
import { globSync, readFileSync } from "node:fs";
import { env as processEnvironment } from "node:process";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const PLATFORM_TEST_GLOB = "test/**/*.{test,spec}.ts";
const PLATFORM_PREFIX = "packages/platform/";
const DIGEST_KEY_PREFIX = "sha256:";
const DIGEST_KEY_PATTERN = /^sha256:[0-9a-f]{16}$/u;

// Keep in sync with NODE_FORKS_COMPAT_FILES in ../../vitest.config.ts.
const NODE_FORKS_FILES = [
  "test/account-support/accountReadModels.test.ts",
  "test/lifecycle/appUpgrade.test.ts",
  "test/subscriptions/cancelOfferPolicy.test.ts",
] as const;

type UnitPureExcludeManifest = {
  schemaVersion: number;
  files: string[];
  patterns?: string[];
};

function readPlatformUnitPureExcludeFiles(packageRoot: string, repositoryRoot: string): string[] {
  const raw = JSON.parse(
    readFileSync(new URL("../../config/vitest-unit-pure-exclude.json", import.meta.url), "utf8"),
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
  if (
    patterns !== undefined
    && (!Array.isArray(patterns) || !patterns.every((entry): entry is string => typeof entry === "string"))
  ) {
    throw new Error("config/vitest-unit-pure-exclude.json patterns must be an array of strings when present");
  }

  const manifest = { schemaVersion: 1, files, patterns } satisfies UnitPureExcludeManifest;
  const byDigest = new Map<string, string[]>();
  const resolved: string[] = [];
  const seen = new Set<string>();
  const addEntry = (entry: string): void => {
    if (seen.has(entry)) return;
    seen.add(entry);
    resolved.push(entry);
  };

  const hasDigestEntries = manifest.files.some((entry) => entry.startsWith(DIGEST_KEY_PREFIX));
  if (hasDigestEntries) {
    for (const file of globSync(PLATFORM_TEST_GLOB, { cwd: packageRoot })) {
      const normalized = file.split("\\").join("/");
      const digest = `${DIGEST_KEY_PREFIX}${createHash("sha256").update(`${PLATFORM_PREFIX}${normalized}`).digest("hex").slice(0, 16)}`;
      const matches = byDigest.get(digest);
      if (matches) matches.push(normalized);
      else byDigest.set(digest, [normalized]);
    }
  }

  for (const entry of manifest.files) {
    if (entry.startsWith(DIGEST_KEY_PREFIX)) {
      if (!DIGEST_KEY_PATTERN.test(entry)) {
        throw new Error(`config/vitest-unit-pure-exclude.json contains malformed digest key: ${entry}`);
      }
      const matches = byDigest.get(entry) ?? [];
      if (matches.length > 1) {
        throw new Error(`config/vitest-unit-pure-exclude.json digest key ${entry} matched ${matches.length} platform test files`);
      }
      if (matches.length === 1) {
        addEntry(matches[0]!);
      }
      continue;
    }
    const normalized = entry.split("\\").join("/");
    if (normalized.startsWith(PLATFORM_PREFIX)) {
      addEntry(normalized.slice(PLATFORM_PREFIX.length));
    }
  }

  for (const pattern of manifest.patterns ?? []) {
    for (const file of globSync(pattern, { cwd: repositoryRoot })) {
      const normalized = file.split("\\").join("/");
      if (normalized.startsWith(PLATFORM_PREFIX)) {
        addEntry(normalized.slice(PLATFORM_PREFIX.length));
      }
    }
  }

  return resolved;
}

const packageRoot = fileURLToPath(new URL(".", import.meta.url));
const repositoryRoot = fileURLToPath(new URL("../..", import.meta.url));
const unitPureIsolateFiles = readPlatformUnitPureExcludeFiles(packageRoot, repositoryRoot);

const rawWorkers = processEnvironment.VITEST_MAX_WORKERS?.trim();
const isHostedCi = processEnvironment.CI === "true";
const configuredWorkers = rawWorkers && /^[1-9]\d*$/u.test(rawWorkers)
  ? Number(rawWorkers)
  : rawWorkers && /^(?:100|[1-9]\d?)(?:\.\d+)?%$/u.test(rawWorkers)
    ? rawWorkers
    : (isHostedCi ? undefined : "37.5%");

export default defineConfig({
  test: {
    environment: "node",
    maxWorkers: configuredWorkers,
    testTimeout: 60_000,
    hookTimeout: 30_000,
    projects: [
      {
        extends: true,
        test: {
          name: "unit-pure",
          pool: "threads",
          isolate: false,
          include: [PLATFORM_TEST_GLOB],
          exclude: [
            ...NODE_FORKS_FILES,
            ...unitPureIsolateFiles,
            "**/node_modules/**",
          ],
        },
      },
      {
        extends: true,
        test: {
          name: "node-isolated",
          pool: "threads",
          isolate: true,
          include: [...unitPureIsolateFiles],
          exclude: [
            ...NODE_FORKS_FILES,
            "**/node_modules/**",
          ],
        },
      },
      {
        extends: true,
        test: {
          name: "node-forks",
          pool: "forks",
          include: [...NODE_FORKS_FILES],
          exclude: ["**/node_modules/**"],
        },
      },
    ],
    coverage: {
      provider: "v8",
      include: [
        "src/accounting/**/*.ts",
        "src/blob/**/*.ts",
        "src/catalog/**/*.ts",
        "src/channels/**/*.ts",
        "src/commerce/**/*.ts",
        "src/communications/**/*.ts",
        "src/fulfillment/**/*.ts",
        "src/http/**/*.ts",
        "src/identity/**/*.ts",
        "src/invoicing/**/*.ts",
        "src/observability/**/*.ts",
        "src/payments/**/*.ts",
        "src/pricing/**/*.ts",
        "src/promotions/**/*.ts",
        "src/scheduler/**/*.ts",
        "src/shipping/**/*.ts",
        "src/storefront/**/*.ts",
        "src/subscriptions/**/*.ts",
        "src/tax/**/*.ts",
      ],
      exclude: ["src/**/testing/**", "**/*.d.ts"],
      reporter: ["text", "json-summary"],
      thresholds: {
        statements: 70,
        branches: 65,
        functions: 71,
        lines: 73,
      },
    },
  },
});
