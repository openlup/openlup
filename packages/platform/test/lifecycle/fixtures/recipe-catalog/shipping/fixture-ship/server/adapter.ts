import {
  CARRIER_RATE_QUOTE_CONTRACT_VERSION,
  sortCarrierRateOptions,
  validateCarrierRateRequestAgainstCapabilities,
} from "@openlup/platform/shipping";
import type {
  CarrierRateCapabilities,
  CarrierRateQuotePort,
  CarrierRateQuoteRequest,
  CarrierRateQuoteResult,
} from "@openlup/platform/shipping/contracts";
import type { FixtureShipAdapterConfig } from "./client-contract.js";

export const FIXTURE_SHIP_PROVIDER_KIND = "fixture_ship" as const;

export function createFixtureShipAdapter(config: FixtureShipAdapterConfig): CarrierRateQuotePort {
  const supportedCurrencies = (config.supportedCurrencies ?? ["USD"]).map((c) => c.toUpperCase());

  const capabilities: CarrierRateCapabilities = Object.freeze({
    contractVersion: CARRIER_RATE_QUOTE_CONTRACT_VERSION,
    providerKind: FIXTURE_SHIP_PROVIDER_KIND,
    multiParcel: false,
    dimensionsRequired: false,
    supportedOriginCountries: Object.freeze(["US"]),
    supportedDestinationCountries: Object.freeze(["US"]),
    supportedCurrencies: Object.freeze(supportedCurrencies),
    deliveryKinds: Object.freeze(["courier"] as const),
    requiresCredentials: true,
  });

  return {
    capabilities,
    async quoteRates(request: CarrierRateQuoteRequest): Promise<CarrierRateQuoteResult> {
      const refusal = validateCarrierRateRequestAgainstCapabilities(request, capabilities);
      if (refusal) {
        return refusal;
      }

      const rawRates = await config.client.fetchRates({
        originCountry: request.origin.countryCode,
        destinationCountry: request.destination.countryCode,
        weightGrams: request.parcels[0]?.weightGrams ?? 0,
        currency: request.currency,
      });

      if (rawRates.length === 0) {
        return {
          kind: "no_rates",
          providerKind: FIXTURE_SHIP_PROVIDER_KIND,
          diagnosticCode: "fixture_no_rates",
        };
      }

      const options = sortCarrierRateOptions(
        rawRates.map((rate) => ({
          carrierCode: FIXTURE_SHIP_PROVIDER_KIND,
          serviceCode: rate.serviceCode,
          serviceName: rate.serviceName,
          deliveryKind: "courier" as const,
          amountMinor: rate.amountMinor,
          currency: rate.currency,
        })),
      );

      return {
        kind: "quoted",
        providerKind: FIXTURE_SHIP_PROVIDER_KIND,
        currency: request.currency,
        rates: options,
      };
    },
  };
}
