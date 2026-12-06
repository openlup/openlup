export interface FixturePayBrowserConfig {
  readonly clientKey: string;
  readonly environment: "test" | "live";
}

export function describeFixturePaySurface(config: FixturePayBrowserConfig): {
  readonly providerKind: "fixture_pay";
  readonly environment: "test" | "live";
  readonly hasClientKey: boolean;
} {
  return {
    providerKind: "fixture_pay",
    environment: config.environment,
    hasClientKey: config.clientKey.trim().length > 0,
  };
}
