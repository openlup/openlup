import { env as processEnvironment } from "node:process";
import { defineConfig } from "vitest/config";
import { defaultClientConditions, defaultServerConditions } from "vite";

const rawWorkers = processEnvironment.VITEST_MAX_WORKERS?.trim();
const isHostedCi = processEnvironment.CI === "true";
const configuredWorkers = rawWorkers && /^[1-9]\d*$/u.test(rawWorkers)
  ? Number(rawWorkers)
  : rawWorkers && /^(?:100|[1-9]\d?)(?:\.\d+)?%$/u.test(rawWorkers)
    ? rawWorkers
    : (isHostedCi ? undefined : "37.5%");

export default defineConfig({
  resolve: {
    conditions: ["core-source", ...defaultClientConditions],
  },
  ssr: {
    noExternal: ["@openlup/core"],
    resolve: {
      conditions: ["core-source", ...defaultServerConditions],
    },
  },
  test: {
    environment: "node",
    include: ["smoke/**/*.test.ts", "test/**/*.test.ts"],
    maxWorkers: configuredWorkers,
    // Allow 60 s under parallel install-packages CPU contention on 4-vCPU runners
    // so V8 coverage runs do not starve exhaustive unit tests at 30 s.
    testTimeout: 60_000,
    hookTimeout: 60_000,
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts"],
      reporter: ["text", "json-summary"],
      thresholds: {
        statements: 80,
        branches: 65,
        functions: 75,
        lines: 80,
      },
    },
  },
});
