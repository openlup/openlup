import { describe, expect, it } from "vitest";
import { CARRIER_RATE_QUOTE_CONTRACT_VERSION } from "@openlup/platform/shipping";
import { createFixtureShipAdapter } from "../server/index.js";

describe("shipping/fixture-ship mount proof", () => {
  it("returns sorted rates and refuses unsupported currencies with zero I/O", async () => {
    let ioCount = 0;
    const adapter = createFixtureShipAdapter({
      client: {
        async fetchRates() {
          ioCount += 1;
          return [
            { serviceCode: "express", serviceName: "Express", amountMinor: 1295, currency: "USD", estimatedDays: 1 },
            { serviceCode: "standard", serviceName: "Standard", amountMinor: 795, currency: "USD", estimatedDays: 3 },
          ];
        },
      },
      supportedCurrencies: ["USD"],
    });

    const quoted = await adapter.quoteRates({
      contractVersion: CARRIER_RATE_QUOTE_CONTRACT_VERSION,
      requestKey: "mount-req-1",
      origin: { countryCode: "US", postalCode: "94107", stateOrProvince: "CA", city: "San Francisco" },
      destination: { countryCode: "US", postalCode: "10001", stateOrProvince: "NY", city: "New York" },
      parcels: [{ weightGrams: 500 }],
      currency: "USD",
      atTime: "2030-06-15T12:00:00.000Z",
    });
    expect(quoted.kind).toBe("quoted");
    if (quoted.kind === "quoted") {
      expect(quoted.rates[0]?.amountMinor).toBe(795);
    }
    expect(ioCount).toBe(1);

    const refused = await adapter.quoteRates({
      contractVersion: CARRIER_RATE_QUOTE_CONTRACT_VERSION,
      requestKey: "mount-req-2",
      origin: { countryCode: "US", postalCode: "94107", stateOrProvince: "CA", city: "San Francisco" },
      destination: { countryCode: "US", postalCode: "10001", stateOrProvince: "NY", city: "New York" },
      parcels: [{ weightGrams: 500 }],
      currency: "EUR",
      atTime: "2030-06-15T12:00:00.000Z",
    });
    expect(refused.kind).toBe("refused");
    expect(ioCount).toBe(1);
  });
});
