import { env as processEnvironment } from "node:process";
import { defineConfig } from "vitest/config";

const rawWorkers = processEnvironment.VITEST_MAX_WORKERS?.trim();
const configuredWorkers = rawWorkers && /^[1-9]\d*$/u.test(rawWorkers)
  ? Number(rawWorkers)
  : rawWorkers && /^(?:100|[1-9]\d?)(?:\.\d+)?%$/u.test(rawWorkers)
    ? rawWorkers
    : undefined;

export default defineConfig({
  test: {
    environment: "node",
    include: ["test/**/*.test.ts"],
    maxWorkers: configuredWorkers,
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts"],
      reporter: ["text", "json-summary"],
      thresholds: {
        statements: 80,
        branches: 72,
        functions: 78,
        lines: 85,
      },
    },
  },
});
