import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { CARRIER_RATE_QUOTE_CONTRACT_VERSION } from "@openlup/platform/shipping";
import { runShippingRateAdapterConformance } from "@openlup/platform/shipping/testing";
import { validateRecipeManifest } from "@openlup/platform/recipe-guardrails";
import { createFixtureShipAdapter } from "../server/index.js";

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const RECIPE_ROOT = resolve(THIS_DIR, "..");

const BASE_REQUEST = {
  contractVersion: CARRIER_RATE_QUOTE_CONTRACT_VERSION,
  requestKey: "req-1",
  origin: { countryCode: "US", postalCode: "94107", stateOrProvince: "CA", city: "San Francisco" },
  destination: { countryCode: "US", postalCode: "10001", stateOrProvince: "NY", city: "New York" },
  parcels: [{ weightGrams: 500 }],
  currency: "USD",
  atTime: "2030-06-15T12:00:00.000Z",
} as const;

describe("shipping/fixture-ship conformance", () => {
  it("validates recipe.json and passes baseline shipping conformance", async () => {
    const manifest: unknown = JSON.parse(readFileSync(resolve(RECIPE_ROOT, "recipe.json"), "utf8"));
    const validation = validateRecipeManifest(manifest);
    expect(validation.ok).toBe(true);

    const evidence = await runShippingRateAdapterConformance(
      [
        {
          id: "shipping/fixture-ship",
          happyQuote: () => {
            let ioCount = 0;
            return {
              adapter: createFixtureShipAdapter({
                client: {
                  async fetchRates() {
                    ioCount += 1;
                    return [
                      { serviceCode: "standard", serviceName: "Standard", amountMinor: 795, currency: "USD", estimatedDays: 3 },
                    ];
                  },
                },
                supportedCurrencies: ["USD"],
              }),
              request: BASE_REQUEST,
              readIoCount: () => ioCount,
            };
          },
          noRatesQuote: () => {
            let ioCount = 0;
            return {
              adapter: createFixtureShipAdapter({
                client: {
                  async fetchRates() {
                    ioCount += 1;
                    return [];
                  },
                },
                supportedCurrencies: ["USD"],
              }),
              request: BASE_REQUEST,
              readIoCount: () => ioCount,
            };
          },
        },
      ],
      { mode: "baseline" },
    );

    expect(evidence.qualifications).toHaveLength(1);
  });
});
