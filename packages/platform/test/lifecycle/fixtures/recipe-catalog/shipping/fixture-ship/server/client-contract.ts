export interface FixtureShipRate {
  readonly serviceCode: string;
  readonly serviceName: string;
  readonly amountMinor: number;
  readonly currency: string;
  readonly estimatedDays: number;
}

export interface FixtureShipClient {
  fetchRates(input: {
    readonly originCountry: string;
    readonly destinationCountry: string;
    readonly weightGrams: number;
    readonly currency: string;
  }): Promise<readonly FixtureShipRate[]>;
}

export interface FixtureShipAdapterConfig {
  readonly client: FixtureShipClient;
  readonly supportedCurrencies?: readonly string[];
}
