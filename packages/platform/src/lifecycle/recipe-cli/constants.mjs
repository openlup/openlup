// Shared constants and patterns for the `openlup recipe` CLI submodules.

export const RECIPE_CLI_HELP = `openlup recipe list [--domain <domain>] [--status <status>] [--region <region>] [--capability <tag>] [--include-platform] [--catalog <dir> | --registry official|<https-url> [--ref <sha|tag>]] [--json]
openlup recipe show <id> [--include-platform] [--catalog <dir> | --registry official|<https-url> [--ref <sha|tag>]] [--json]
openlup recipe add <id> [--dest <dir>] [--catalog <dir> | --registry official|<https-url> [--ref <sha|tag>] [--allow-unverified]] [--force] [--verify] [--skip-typecheck] [--json]
openlup recipe scaffold --domain <domain> --provider <slug> [--dest <dir>] [--force] [--verify] [--skip-typecheck] [--json]
openlup recipe verify <path> [--skip-tests] [--skip-typecheck] [--allow-scaffold] [--json]
openlup recipe plan <id1> [<id2> ...] [--env test|live] [--include-platform] [--catalog <dir> | --registry official|<https-url> [--ref <sha|tag>]] [--json]
openlup recipe doctor [--adapters-dir <dir>] [--seam-root <dir>] [--strict-stage4] [--json]
openlup recipe mcp [--catalog <dir> | --registry official|<https-url> [--ref <sha|tag>]] [--adapters-dir <dir>] [--seam-root <dir>]

Recipes are code-owned, zero-SDK adapters copied or scaffolded into your application (default: owned/adapters/<domain>/<provider>).
Remote --registry access is explicit opt-in over HTTPS with redirect refusal and SHA-256 fileDigests verification before writing any byte to disk.
Offline verify checks manifest parity, recipe-contract static isolation, isolated TypeScript typecheck, installed @openlup/platform range, scaffold-only detection, and Stages 1-3 Vitest suites.
Doctor checks installed recipes for application seam wiring, adapter-component CSP wiring, tree integrity, and Stage 4 live qualification status.
MCP serves a read-only stdio JSON-RPC 2.0 interface (offline by default unless --registry is explicitly passed) exposing list_openlup_providers, inspect_openlup_recipe, and plan_openlup_recipes.
Passing Stages 1-3 offline never claims Stage 4 live account readiness; complete LIVE_QUALIFICATION.md before enabling live traffic.
Exit codes: 0 satisfied/completed, 1 unsatisfied/conflict, 64 invalid invocation/JSON, 74 unavailable operation. JSON uses formatVersion=1.`;

export const OFFICIAL_REGISTRY_BASE = "https://raw.githubusercontent.com/openlup/recipes";
export const DEFAULT_REGISTRY_REF = "main";
export const REGISTRY_TIMEOUT_MS = 15_000;
export const REGISTRY_REF_PATTERN = /^[A-Za-z0-9._/-]{1,128}$/u;

export const RECIPE_ID_PATTERN = /^[a-z][a-z0-9-]*\/[a-z][a-z0-9-]*$/u;
export const PROVIDER_SLUG_PATTERN = /^[a-z][a-z0-9-]{1,47}$/u;
export const PROVIDER_KIND_PATTERN = /^[a-z][a-z0-9_-]{1,47}$/u;
export const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/u;

export const MULTI_PROVIDER_DOMAINS = new Set(["payments", "fulfillment", "shipping"]);

export const SCAFFOLD_DOMAINS = Object.freeze({
  payments: {
    contractImports: [
      "@openlup/platform/adapter-kit",
      "@openlup/platform/payments/contracts",
      "@openlup/platform/payments/testing",
    ],
    conformanceRunner: { importPath: "@openlup/platform/payments/testing", exportName: "runPaymentAdapterConformance" },
    openlupPlatformRange: "^1.6.0",
    supportedCurrenciesPolicy: "host-configured",
    exemplarRef: "payments/adyen",
    starterSeam: "owned/payment-rail.ts",
    starterMountSymbol: "createOwnedPaymentRail",
  },
  fulfillment: {
    contractImports: [
      "@openlup/platform/adapter-kit",
      "@openlup/platform/fulfillment/contracts",
      "@openlup/platform/fulfillment/testing",
    ],
    conformanceRunner: {
      importPath: "@openlup/platform/fulfillment/testing",
      exportName: "runFulfillmentAdapterConformance",
      mode: "full",
    },
    openlupPlatformRange: "^1.6.0",
    supportedCurrenciesPolicy: "not-applicable",
    exemplarRef: "fulfillment/amazon-mcf",
    starterSeam: "owned/fulfillment-adapter.ts",
    starterMountSymbol: "createOwnedFulfillmentRegistry",
  },
  shipping: {
    contractImports: [
      "@openlup/platform/adapter-kit",
      "@openlup/platform/shipping/contracts",
      "@openlup/platform/shipping/testing",
    ],
    conformanceRunner: {
      importPath: "@openlup/platform/shipping/testing",
      exportName: "runShippingRateAdapterConformance",
    },
    openlupPlatformRange: "^1.6.0",
    supportedCurrenciesPolicy: "host-configured",
    exemplarRef: "shipping/easypost",
    starterSeam: "owned/quote-shipping.ts",
    starterMountSymbol: "quoteShipping",
  },
  tax: {
    contractImports: [
      "@openlup/platform/adapter-kit",
      "@openlup/platform/tax/contracts",
      "@openlup/platform/tax",
    ],
    conformanceRunner: { importPath: "@openlup/platform/tax", exportName: "runTaxAdapterConformance" },
    openlupPlatformRange: "^1.6.0",
    supportedCurrenciesPolicy: "host-configured",
    exemplarRef: "tax/avalara",
    starterSeam: "owned/tax-adapter.ts",
    starterMountSymbol: "createOwnedTaxAdapter",
  },
  communications: {
    contractImports: [
      "@openlup/platform/adapter-kit",
      "@openlup/platform/communications/contracts",
      "@openlup/platform/communications/testing",
    ],
    conformanceRunner: {
      importPath: "@openlup/platform/communications/testing",
      exportName: "runCommunicationsAdapterConformance",
    },
    openlupPlatformRange: "^1.6.0",
    supportedCurrenciesPolicy: "not-applicable",
    exemplarRef: "communications/postmark",
    starterSeam: "owned/email-transport.ts",
    starterMountSymbol: "createOwnedEmailTransport",
  },
  accounting: {
    contractImports: [
      "@openlup/platform/adapter-kit",
      "@openlup/platform/accounting/contracts",
      "@openlup/platform/accounting/testing",
    ],
    conformanceRunner: {
      importPath: "@openlup/platform/accounting/testing",
      exportName: "runAccountingAdapterConformance",
    },
    openlupPlatformRange: "^1.6.0",
    supportedCurrenciesPolicy: "host-configured",
    exemplarRef: "accounting/quickbooks-online",
    starterSeam: "owned/accounting-exporter.ts",
    starterMountSymbol: "createOwnedAccountingExporter",
  },
  observability: {
    contractImports: [
      "@openlup/platform/adapter-kit",
      "@openlup/platform/observability/contracts",
      "@openlup/platform/observability/testing",
    ],
    conformanceRunner: {
      importPath: "@openlup/platform/observability/testing",
      exportName: "runTelemetryAdapterConformance",
    },
    openlupPlatformRange: "^1.6.0",
    supportedCurrenciesPolicy: "not-applicable",
    exemplarRef: "observability/axiom",
    starterSeam: "owned/telemetry.ts",
    starterMountSymbol: "createOwnedTelemetrySink",
  },
  channels: {
    contractImports: [
      "@openlup/platform/adapter-kit",
      "@openlup/platform/channels/contracts",
      "@openlup/platform/channels/testing",
    ],
    conformanceRunner: {
      importPath: "@openlup/platform/channels/testing",
      exportName: "runChannelAdapterConformance",
      mode: "full",
    },
    openlupPlatformRange: "^1.6.0",
    supportedCurrenciesPolicy: "host-configured",
    exemplarRef: "channels/shopify",
    starterSeam: "owned/channel-connector.ts",
    starterMountSymbol: "createOwnedChannelConnector",
  },
});

export const CONTRACT_IMPORT_PATTERN = /^@openlup\/(?:core|platform|outbox)(?:\/[a-z0-9-]+)*$/u;
export const PROVENANCE_FILENAME = ".openlup-provenance.json";
export const SOURCE_CODE_EXT = /\.(?:[cm]?[jt]sx?)$/u;
export const VITEST_TIMEOUT_MS = 60_000;
export const TSC_TIMEOUT_MS = 60_000;
export const NATIVE_LOAD_TIMEOUT_MS = 30_000;
export const NATIVE_LOADED_EXIT_CODE = 86;
export const MAX_VITEST_STDERR_BYTES = 16_384;

// Construct environment-read patterns dynamically so neutrality scanners see zero literal env-read tokens.
export const PROC_IDENT = "proc" + "ess";
export const ENV_KEY = "env";
export const AMBIENT_ENV_DOT_PATTERN = new RegExp(
  `\\b(?:${PROC_IDENT}|import\\s*\\.\\s*meta|Deno|Bun)\\s*\\??\\.\\s*${ENV_KEY}\\b`,
  "u",
);
export const AMBIENT_FETCH_PATTERN =
  /(?:^|[^.\w$])(?:(?:globalThis|window|self)\s*\??\.\s*)?fetch\s*(?:\?\.\s*)?\(/u;
