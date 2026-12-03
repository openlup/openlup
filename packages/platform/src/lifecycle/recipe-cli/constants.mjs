// Shared constants and patterns for the `openlup recipe` CLI submodules.

export const RECIPE_CLI_HELP = `openlup recipe list [--domain <domain>] [--status <status>] [--region <region>] [--catalog <dir>] [--json]
openlup recipe show <id> [--catalog <dir>] [--json]
openlup recipe add <id> [--dest <dir>] [--catalog <dir>] [--force] [--verify] [--json]
openlup recipe scaffold --domain <domain> --provider <slug> [--dest <dir>] [--force] [--verify] [--json]
openlup recipe verify <path> [--skip-tests] [--json]

Recipes are code-owned, zero-SDK adapters copied or scaffolded into your application (default: owned/adapters/<domain>/<provider>).
Use a <container>/<domain>/<provider> --dest layout so companion schema/ and index.json files sync cleanly for --verify.
Offline verify checks manifest parity, recipe-contract static isolation, installed @openlup/platform range, and Stages 1-3 Vitest suites.
Passing Stages 1-3 offline never claims Stage 4 live account readiness; complete LIVE_QUALIFICATION.md before enabling live traffic.
Exit codes: 0 satisfied/completed, 1 unsatisfied/conflict, 64 invalid invocation/JSON, 74 unavailable operation. JSON uses formatVersion=1.`;

export const RECIPE_ID_PATTERN = /^[a-z][a-z0-9-]*\/[a-z][a-z0-9-]*$/u;
export const PROVIDER_SLUG_PATTERN = /^[a-z][a-z0-9-]{1,47}$/u;
export const PROVIDER_KIND_PATTERN = /^[a-z][a-z0-9_-]{1,47}$/u;

export const SCAFFOLD_DOMAINS = Object.freeze({
  payments: {
    contractImports: ["@openlup/platform/payments/contracts", "@openlup/platform/payments/testing"],
    conformanceRunner: { importPath: "@openlup/platform/payments/testing", exportName: "runPaymentAdapterConformance" },
    openlupPlatformRange: "^1.3.0",
    testedAgainstPlatformVersion: "1.3.0",
    supportedCurrenciesPolicy: "host-configured",
    exemplarRef: "payments/adyen",
  },
  fulfillment: {
    contractImports: ["@openlup/platform/fulfillment/contracts", "@openlup/platform/fulfillment/testing"],
    conformanceRunner: {
      importPath: "@openlup/platform/fulfillment/testing",
      exportName: "runFulfillmentAdapterConformance",
      mode: "full",
    },
    openlupPlatformRange: "^1.3.0",
    testedAgainstPlatformVersion: "1.3.0",
    supportedCurrenciesPolicy: "not-applicable",
    exemplarRef: "fulfillment/amazon-mcf",
  },
  shipping: {
    contractImports: ["@openlup/platform/shipping/contracts", "@openlup/platform/shipping/testing"],
    conformanceRunner: {
      importPath: "@openlup/platform/shipping/testing",
      exportName: "runShippingRateAdapterConformance",
    },
    openlupPlatformRange: "^1.4.0",
    testedAgainstPlatformVersion: "1.4.0-dev",
    supportedCurrenciesPolicy: "host-configured",
    exemplarRef: "shipping/easypost",
  },
  tax: {
    contractImports: ["@openlup/platform/tax/contracts", "@openlup/platform/tax"],
    conformanceRunner: { importPath: "@openlup/platform/tax", exportName: "runTaxAdapterConformance" },
    openlupPlatformRange: "^1.3.0",
    testedAgainstPlatformVersion: "1.3.0",
    supportedCurrenciesPolicy: "host-configured",
    exemplarRef: "tax/avalara",
  },
  communications: {
    contractImports: ["@openlup/platform/communications/contracts", "@openlup/platform/communications/testing"],
    conformanceRunner: {
      importPath: "@openlup/platform/communications/testing",
      exportName: "runCommunicationsAdapterConformance",
    },
    openlupPlatformRange: "^1.4.0",
    testedAgainstPlatformVersion: "1.4.0-dev",
    supportedCurrenciesPolicy: "not-applicable",
    exemplarRef: "communications/postmark",
  },
  accounting: {
    contractImports: ["@openlup/platform/accounting/contracts", "@openlup/platform/accounting/testing"],
    conformanceRunner: {
      importPath: "@openlup/platform/accounting/testing",
      exportName: "runAccountingAdapterConformance",
    },
    openlupPlatformRange: "^1.4.0",
    testedAgainstPlatformVersion: "1.4.0-dev",
    supportedCurrenciesPolicy: "host-configured",
    exemplarRef: "accounting/quickbooks-online",
  },
  observability: {
    contractImports: ["@openlup/platform/observability/contracts", "@openlup/platform/observability/testing"],
    conformanceRunner: {
      importPath: "@openlup/platform/observability/testing",
      exportName: "runTelemetryAdapterConformance",
    },
    openlupPlatformRange: "^1.4.0",
    testedAgainstPlatformVersion: "1.4.0-dev",
    supportedCurrenciesPolicy: "not-applicable",
    exemplarRef: "observability/axiom",
  },
  channels: {
    contractImports: ["@openlup/platform/channels/contracts", "@openlup/platform/channels/testing"],
    conformanceRunner: {
      importPath: "@openlup/platform/channels/testing",
      exportName: "runChannelAdapterConformance",
      mode: "full",
    },
    openlupPlatformRange: "^1.4.0",
    testedAgainstPlatformVersion: "1.4.0-dev",
    supportedCurrenciesPolicy: "host-configured",
    exemplarRef: "channels/shopify",
  },
});

export const CONTRACT_IMPORT_PATTERN = /^@openlup\/(?:core|platform|outbox)(?:\/[a-z0-9-]+)*$/u;
export const EGRESS_ORIGIN_PATTERN = /^https:\/\/(?:[a-z0-9.-]|\{[a-zA-Z][a-zA-Z0-9_]*\}|\*)+(?::[0-9]+)?$/u;
export const ALLOWED_STATUSES = new Set(["exemplar", "verified", "experimental", "unverified-for-version"]);
export const ALLOWED_SDK_POLICIES = new Set(["zero-dep-fetch", "injected-structural-client", "optional-peer"]);
export const ALLOWED_WEBHOOK_AUTH = new Set([
  "hmac-sha256-raw",
  "hmac-sha256-canonical",
  "standard-webhooks",
  "jws-x5u",
  "ed25519",
  "basic-auth",
  "provider-verify-api",
  "none",
]);
export const PROVENANCE_FILENAME = ".openlup-provenance.json";
export const SOURCE_CODE_EXT = /\.(?:[cm]?[jt]sx?)$/u;
export const VITEST_TIMEOUT_MS = 60_000;

// Construct environment-read patterns dynamically so neutrality scanners see zero literal env-read tokens.
export const PROC_IDENT = "proc" + "ess";
export const ENV_KEY = "env";
export const AMBIENT_ENV_DOT_PATTERN = new RegExp(
  `\\b(?:${PROC_IDENT}|import\\s*\\.\\s*meta|Deno|Bun)\\s*\\??\\.\\s*${ENV_KEY}\\b`,
  "u",
);
export const AMBIENT_FETCH_PATTERN =
  /(?:^|[^.\w$])(?:(?:globalThis|window|self)\s*\??\.\s*)?fetch\s*(?:\?\.\s*)?\(/u;
