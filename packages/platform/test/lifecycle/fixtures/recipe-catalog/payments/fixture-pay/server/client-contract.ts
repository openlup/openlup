export interface FixturePayClient {
  createSession(input: {
    readonly reference: string;
    readonly amountMinor: number;
    readonly currency: string;
  }): Promise<{ readonly sessionId: string; readonly sessionData: string }>;
}

export interface FixturePayAdapterConfig {
  readonly client: FixturePayClient;
  readonly webhookSecretHex: string;
  readonly supportedCurrencies: readonly string[];
}
