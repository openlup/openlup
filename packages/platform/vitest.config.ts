import { env as processEnvironment } from "node:process";
import { defineConfig } from "vitest/config";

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
    include: ["test/**/*.{test,spec}.ts"],
    maxWorkers: configuredWorkers,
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
