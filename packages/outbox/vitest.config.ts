import { env as processEnvironment } from "node:process";
import { defineConfig } from "vitest/config";

const configuredWorkers = processEnvironment.VITEST_MAX_WORKERS ? Number.parseInt(processEnvironment.VITEST_MAX_WORKERS, 10) : undefined;

export default defineConfig({
  test: {
    environment: "node",
    include: ["test/**/*.test.ts"],
    maxWorkers: Number.isInteger(configuredWorkers) && configuredWorkers! > 0 ? configuredWorkers : undefined,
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
