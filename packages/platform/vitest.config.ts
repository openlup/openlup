import { env as processEnvironment } from "node:process";
import { defineConfig } from "vitest/config";

const configuredWorkers = processEnvironment.VITEST_MAX_WORKERS ? Number.parseInt(processEnvironment.VITEST_MAX_WORKERS, 10) : undefined;

export default defineConfig({
  test: {
    environment: "node",
    include: ["test/**/*.test.ts"],
    maxWorkers: Number.isInteger(configuredWorkers) && configuredWorkers! > 0 ? configuredWorkers : undefined,
    testTimeout: 60_000,
    hookTimeout: 30_000,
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
