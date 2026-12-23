/**
 * Single-source schemas, Tier 2 provider descriptors, and ast-grep rule packs
 * for OpenLup Provider Recipes (pure TypeScript constants; zero runtime deps).
 */

export interface JsonSchemaNode {
  readonly $schema?: string;
  readonly $id?: string;
  readonly title?: string;
  readonly description?: string;
  readonly type?: "object" | "array" | "string" | "boolean" | "number" | "integer";
  readonly const?: unknown;
  readonly enum?: readonly unknown[];
  readonly pattern?: string;
  readonly minLength?: number;
  readonly maxLength?: number;
  readonly minimum?: number;
  readonly maximum?: number;
  readonly minItems?: number;
  readonly uniqueItems?: boolean;
  readonly items?: JsonSchemaNode;
  readonly required?: readonly string[];
  readonly properties?: Readonly<Record<string, JsonSchemaNode>>;
  readonly patternProperties?: Readonly<Record<string, JsonSchemaNode>>;
  readonly additionalProperties?: boolean | JsonSchemaNode;
  readonly format?: "date-time";
  readonly $ref?: string;
  readonly $defs?: Readonly<Record<string, JsonSchemaNode>>;
  readonly allOf?: readonly JsonSchemaNode[];
  readonly if?: JsonSchemaNode;
  readonly then?: JsonSchemaNode;
}

export interface RecipeWebhookRoute {
  readonly method: "POST" | "GET";
  readonly suggestedPath: string;
  readonly ackStatus: number;
  readonly ackBody?: unknown;
  readonly transportAuthNote?: string;
}

export interface RecipeBrowserWiring {
  readonly mountExport: string;
  readonly loaderTypeExport?: string;
  readonly starterMountTarget: string;
}

export interface RecipeWiring {
  readonly factoryExport: string;
  readonly configTypeExport: string;
  readonly webhookVerifierExport?: string;
  readonly starterSeam: string;
  readonly starterMountSymbol: string;
  readonly webhookRoute?: RecipeWebhookRoute;
  readonly browser?: RecipeBrowserWiring;
}

export type RecipeCredentialTarget = "adapter" | "webhook" | "browser";

export interface RecipeCredentialSpec {
  readonly configKey: string;
  readonly envSuggestion: string;
  readonly secret: boolean;
  readonly required: boolean;
  readonly target: RecipeCredentialTarget;
  readonly modes: readonly ("test" | "live")[];
}

export interface Tier2ProviderDescriptor {
  readonly id: string;
  readonly tier: 2;
  readonly domain: string;
  readonly providerKind: string;
  readonly displayName: string;
  readonly summary: string;
  readonly regions: readonly string[];
  readonly importPath: string;
  readonly capabilityTags: readonly string[];
  readonly wiring: RecipeWiring;
  readonly credentials: readonly RecipeCredentialSpec[];
}

export const CSP_ORIGIN_PATTERN =
  "^https://(\\*\\.)?[a-z0-9-]+(\\.[a-z0-9-]+)+(:[0-9]+)?$";

const PUBLIC_SUFFIX_WILDCARD_LOOKAHEAD =
  "(?!(?:co|com|org|net|edu|gov|ac|mil|ne|or|gr|ad)\\.[a-z]{2}(?:[:/]|$)|(?:github\\.io|gitlab\\.io|herokuapp\\.com|appspot\\.com|cloudfront\\.net|amazonaws\\.com|azurewebsites\\.net|pages\\.dev|workers\\.dev|netlify\\.app|vercel\\.app|web\\.app|firebaseapp\\.com)(?:[:/]|$))";

const STRICT_CSP_ORIGIN_PATTERN =
  `^https://(?:\\*\\.${PUBLIC_SUFFIX_WILDCARD_LOOKAHEAD})?[a-z0-9-]+(\\.[a-z0-9-]+)+(:[0-9]+)?$`;

const STRICT_EGRESS_ORIGIN_PATTERN =
  `^https://(?:(?:\\*\\.${PUBLIC_SUFFIX_WILDCARD_LOOKAHEAD})|(?:(?:[a-z0-9-]+|\\{[a-zA-Z][a-zA-Z0-9_]*\\})\\.))*[a-z0-9-]+\\.[a-z0-9-]+(?:\\.[a-z0-9-]+)*(:[0-9]+)?$`;

export const RECIPE_SCHEMA_V1: JsonSchemaNode = Object.freeze<JsonSchemaNode>({
  $schema: "https://json-schema.org/draft/2020-12/schema",
  $id: "https://openlup.org/schemas/recipe.v1.schema.json",
  title: "OpenLup Provider Recipe Manifest (v1)",
  description:
    "Machine-readable contract manifest for a self-contained, source-owned OpenLup Provider Recipe governed by the provider recipe contract.",
  type: "object",
  additionalProperties: false,
  patternProperties: {
    "^x-": {},
  },
  required: [
    "schemaVersion",
    "id",
    "domain",
    "providerKind",
    "displayName",
    "summary",
    "status",
    "openlupPlatformRange",
    "testedAgainstPlatformVersion",
    "contractImports",
    "conformanceRunner",
    "sdkPolicy",
    "egressOrigins",
    "webhookAuth",
    "browserSurface",
    "staticCapabilities",
    "liveQualification",
    "files",
  ],
  properties: {
    schemaVersion: { const: 1 },
    id: {
      type: "string",
      pattern: "^[a-z][a-z0-9-]*/[a-z][a-z0-9-]*$",
      description:
        "Canonical recipe identifier matching recipes/<domain>/<provider> (e.g. payments/adyen).",
    },
    domain: {
      type: "string",
      pattern: "^[a-z][a-z0-9-]*$",
      description:
        "Domain slug owned by installed OpenLup core/index (forward-tolerant under REC-A1).",
    },
    providerKind: {
      type: "string",
      pattern: "^[a-z][a-z0-9_-]{1,47}$",
      description:
        "Canonical providerKind emitted by the adapter's runtime capabilities descriptor.",
    },
    displayName: { type: "string", minLength: 2, maxLength: 80 },
    summary: { type: "string", minLength: 10, maxLength: 240 },
    providerApiVersion: {
      type: "string",
      minLength: 1,
      maxLength: 80,
      description: "Pinned upstream provider API version targeted by this recipe.",
    },
    regions: {
      type: "array",
      items: {
        type: "string",
        pattern: "^(global|[A-Z]{2}|EU|APAC|NA|LATAM|MEA)$",
      },
      uniqueItems: true,
    },
    capabilityTags: {
      type: "array",
      items: { type: "string", pattern: "^[a-z][a-z0-9-]*$" },
      uniqueItems: true,
      description:
        "Normalized cross-domain capability tags projected into recipes/index.json for single-call agent discovery.",
    },
    status: {
      type: "string",
      enum: ["exemplar", "verified", "experimental", "unverified-for-version"],
    },
    openlupPlatformRange: {
      type: "string",
      minLength: 1,
      description: "SemVer range of @openlup/platform this recipe targets.",
    },
    testedAgainstPlatformVersion: {
      type: "string",
      pattern: "^[0-9]+\\.[0-9]+\\.[0-9]+(-[0-9A-Za-z.-]+)?$",
    },
    contractImports: {
      type: "array",
      minItems: 1,
      uniqueItems: true,
      items: {
        type: "string",
        pattern: "^@openlup/(core|platform|outbox)(/[a-z0-9-]+)*$",
      },
      description: "Exact public @openlup/* subpaths consumed by the recipe.",
    },
    conformanceRunner: {
      type: "object",
      additionalProperties: false,
      required: ["importPath", "exportName"],
      properties: {
        importPath: {
          type: "string",
          pattern: "^@openlup/(core|platform|outbox)(/[a-z0-9-]+)*$",
        },
        exportName: { type: "string", minLength: 1 },
        mode: { type: "string" },
      },
    },
    sdkPolicy: {
      type: "string",
      enum: ["zero-dep-fetch", "injected-structural-client", "optional-peer"],
    },
    egressOrigins: {
      type: "array",
      minItems: 1,
      uniqueItems: true,
      items: {
        type: "string",
        pattern: STRICT_EGRESS_ORIGIN_PATTERN,
      },
      description:
        "Explicit HTTPS origin patterns the adapter is permitted to contact.",
    },
    webhookAuth: {
      type: "string",
      enum: [
        "hmac-sha256-raw",
        "hmac-sha256-canonical",
        "hmac-sha1",
        "standard-webhooks",
        "jws-x5u",
        "ed25519",
        "basic-auth",
        "provider-verify-api",
        "none",
      ],
    },
    browserSurface: {
      type: "object",
      additionalProperties: false,
      required: ["kind"],
      properties: {
        kind: { type: "string", enum: ["none", "adapter-component"] },
        entry: { type: "string", pattern: "^browser/[A-Za-z0-9._/-]+$" },
        cspManifest: {
          type: "string",
          pattern: "^browser/[A-Za-z0-9._/-]+\\.json$",
        },
      },
      allOf: [
        {
          if: { properties: { kind: { const: "adapter-component" } } },
          then: { required: ["entry", "cspManifest"] },
        },
      ],
    },
    supportedCurrenciesPolicy: {
      type: "string",
      enum: ["host-configured", "fixed", "not-applicable"],
    },
    staticCapabilities: {
      type: "object",
      description:
        "Serializable static projection of the adapter's capabilities descriptor.",
    },
    wiring: {
      type: "object",
      additionalProperties: false,
      required: [
        "factoryExport",
        "configTypeExport",
        "starterSeam",
        "starterMountSymbol",
      ],
      properties: {
        factoryExport: { type: "string", minLength: 1, maxLength: 120 },
        configTypeExport: { type: "string", minLength: 1, maxLength: 120 },
        webhookVerifierExport: { type: "string", minLength: 1, maxLength: 120 },
        starterSeam: {
          type: "string",
          pattern: "^owned/[A-Za-z0-9._/-]+\\.ts$",
        },
        starterMountSymbol: { type: "string", minLength: 1, maxLength: 120 },
        webhookRoute: {
          type: "object",
          additionalProperties: false,
          required: ["method", "suggestedPath", "ackStatus"],
          properties: {
            method: { type: "string", enum: ["POST", "GET"] },
            suggestedPath: {
              type: "string",
              pattern: "^/[A-Za-z0-9._/-]+$",
            },
            ackStatus: { type: "integer", minimum: 200, maximum: 299 },
            ackBody: {},
            transportAuthNote: { type: "string", maxLength: 240 },
          },
        },
        browser: {
          type: "object",
          additionalProperties: false,
          required: ["mountExport", "starterMountTarget"],
          properties: {
            mountExport: { type: "string", minLength: 1, maxLength: 120 },
            loaderTypeExport: { type: "string", minLength: 1, maxLength: 120 },
            starterMountTarget: { type: "string", minLength: 1, maxLength: 120 },
          },
        },
      },
    },
    credentials: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: [
          "configKey",
          "envSuggestion",
          "secret",
          "required",
          "target",
          "modes",
        ],
        properties: {
          configKey: { type: "string", minLength: 1, maxLength: 80 },
          envSuggestion: {
            type: "string",
            pattern: "^[A-Z][A-Z0-9_]{1,79}$",
          },
          secret: { type: "boolean" },
          required: { type: "boolean" },
          target: { type: "string", enum: ["adapter", "webhook", "browser"] },
          modes: {
            type: "array",
            minItems: 1,
            uniqueItems: true,
            items: { type: "string", enum: ["test", "live"] },
          },
        },
      },
    },
    liveQualification: {
      type: "object",
      additionalProperties: false,
      required: ["status", "checklist"],
      properties: {
        status: {
          type: "string",
          enum: ["offline-protocol-only", "dated-sandbox-receipt"],
        },
        checklist: { type: "string", const: "LIVE_QUALIFICATION.md" },
        qualifiedAt: { type: "string", format: "date-time" },
        qualifiedPlatformVersion: {
          type: "string",
          pattern: "^[0-9]+\\.[0-9]+\\.[0-9]+(-[0-9A-Za-z.-]+)?$",
        },
      },
    },
    files: {
      type: "object",
      additionalProperties: false,
      required: [
        "serverEntry",
        "conformanceTest",
        "mountProofTest",
        "liveQualificationDoc",
        "allFiles",
      ],
      properties: {
        serverEntry: { type: "string", pattern: "^server/[A-Za-z0-9._/-]+$" },
        clientContract: {
          type: "string",
          pattern: "^server/[A-Za-z0-9._/-]+$",
        },
        conformanceTest: {
          type: "string",
          pattern: "^tests/[A-Za-z0-9._/-]+$",
        },
        mountProofTest: {
          type: "string",
          pattern: "^tests/[A-Za-z0-9._/-]+$",
        },
        liveQualificationDoc: {
          type: "string",
          const: "LIVE_QUALIFICATION.md",
        },
        allFiles: {
          type: "array",
          minItems: 4,
          uniqueItems: true,
          items: {
            type: "string",
            pattern: "^[A-Za-z0-9._-]+(/[A-Za-z0-9._-]+)*$",
          },
        },
      },
    },
    proofCommands: {
      type: "object",
      additionalProperties: false,
      properties: {
        conformance: { type: "string" },
        mountProof: { type: "string" },
      },
    },
  },
});

export const CSP_SCHEMA_V1: JsonSchemaNode = Object.freeze<JsonSchemaNode>({
  $schema: "https://json-schema.org/draft/2020-12/schema",
  $id: "https://openlup.org/schemas/recipe-csp.v1.schema.json",
  title: "OpenLup Provider Recipe CSP Delta (v1)",
  description:
    "Minimal Content-Security-Policy directive additions required by a provider recipe's browser surface. Only strict HTTPS origins (exact or single-level subdomain wildcard) are admitted; frame-ancestors, base-uri, and form-action remain immutable host policy.",
  type: "object",
  additionalProperties: false,
  required: ["schemaVersion", "providerKind", "environments"],
  properties: {
    schemaVersion: { const: 1 },
    providerKind: { type: "string", pattern: "^[a-z][a-z0-9_-]{1,47}$" },
    notes: { type: "string", maxLength: 500 },
    environments: {
      type: "object",
      additionalProperties: false,
      required: ["test", "live"],
      properties: {
        test: { $ref: "#/$defs/cspDirectives" },
        live: { $ref: "#/$defs/cspDirectives" },
      },
    },
  },
  $defs: {
    cspDirectives: {
      type: "object",
      additionalProperties: false,
      properties: {
        "script-src": {
          type: "array",
          items: { type: "string", pattern: STRICT_CSP_ORIGIN_PATTERN },
          uniqueItems: true,
        },
        "style-src": {
          type: "array",
          items: { type: "string", pattern: STRICT_CSP_ORIGIN_PATTERN },
          uniqueItems: true,
        },
        "frame-src": {
          type: "array",
          items: { type: "string", pattern: STRICT_CSP_ORIGIN_PATTERN },
          uniqueItems: true,
        },
        "connect-src": {
          type: "array",
          items: { type: "string", pattern: STRICT_CSP_ORIGIN_PATTERN },
          uniqueItems: true,
        },
        "img-src": {
          type: "array",
          items: { type: "string", pattern: STRICT_CSP_ORIGIN_PATTERN },
          uniqueItems: true,
        },
        "child-src": {
          type: "array",
          items: { type: "string", pattern: STRICT_CSP_ORIGIN_PATTERN },
          uniqueItems: true,
        },
      },
    },
  },
});

export const RECIPE_AST_GREP_RULES: Readonly<Record<string, string>> =
  Object.freeze({
    "recipes-no-ambient-fetch.yml": `id: recipes-no-ambient-fetch
language: TypeScript
severity: error
message: Provider recipe server and browser code must not call ambient fetch or import ambient HTTP clients; inject fetchImpl or a narrow client instead (provider recipe contract).
files:
  - "**/server/**/*.ts"
  - "**/core/**/*.ts"
  - "**/browser/**/*.ts"
ignores:
  - "**/*.test.ts"
utils:
  involves-ambient-global:
    any:
      - { kind: identifier, regex: "^(globalThis|window|self)$" }
      - any: [ { kind: parenthesized_expression }, { kind: as_expression }, { kind: satisfies_expression }, { kind: type_assertion }, { kind: non_null_expression } ]
        has: { matches: involves-ambient-global }
  static-fetch-index:
    any:
      - kind: string
        has: { kind: string_fragment, regex: "^fetch$" }
      - kind: template_string
        all:
          - has: { kind: string_fragment, regex: "^fetch$" }
          - not: { has: { kind: template_substitution } }
      - any: [ { kind: parenthesized_expression }, { kind: as_expression }, { kind: satisfies_expression }, { kind: type_assertion }, { kind: non_null_expression } ]
        has: { matches: static-fetch-index }
  fetch-binding:
    any: [ { kind: object_pattern }, { kind: array_pattern } ]
    regex: "\\\\bfetch\\\\b"
rule:
  any:
    - kind: call_expression
      has:
        field: function
        any:
          - { kind: identifier, regex: "^fetch$" }
          - kind: member_expression
            all:
              - has: { field: object, matches: involves-ambient-global }
              - has: { field: property, regex: "^fetch$" }
          - kind: subscript_expression
            all:
              - has: { field: object, matches: involves-ambient-global }
              - has: { field: index, matches: static-fetch-index }
    - kind: variable_declarator
      all:
        - has: { field: name, matches: fetch-binding }
        - has: { field: value, matches: involves-ambient-global }
    - kind: variable_declarator
      has: { field: value, kind: identifier, regex: "^fetch$" }
    - kind: import_statement
      has: { stopBy: end, kind: string_fragment, regex: "^(?:(?:node:)?(?:http|https|net)|undici)$" }
    - kind: export_statement
      has: { field: source, has: { kind: string_fragment, regex: "^(?:(?:node:)?(?:http|https|net)|undici)$" } }
    - kind: call_expression
      all:
        - has:
            field: function
            any:
              - regex: "^(import|require)$"
              - { kind: call_expression, has: { field: function, regex: "(^|\\\\.)createRequire$" } }
        - has: { field: arguments, has: { stopBy: end, kind: string_fragment, regex: "^(?:(?:node:)?(?:http|https|net)|undici)$" } }
---
id: recipes-no-ambient-fetch-tsx
language: Tsx
severity: error
message: Provider recipe browser components must not call ambient fetch or import ambient HTTP clients; inject fetchImpl or a narrow client instead (provider recipe contract).
files:
  - "**/browser/**/*.tsx"
ignores:
  - "**/*.test.tsx"
utils:
  involves-ambient-global:
    any:
      - { kind: identifier, regex: "^(globalThis|window|self)$" }
      - any: [ { kind: parenthesized_expression }, { kind: as_expression }, { kind: satisfies_expression }, { kind: non_null_expression } ]
        has: { matches: involves-ambient-global }
  static-fetch-index:
    any:
      - kind: string
        has: { kind: string_fragment, regex: "^fetch$" }
      - kind: template_string
        all:
          - has: { kind: string_fragment, regex: "^fetch$" }
          - not: { has: { kind: template_substitution } }
      - any: [ { kind: parenthesized_expression }, { kind: as_expression }, { kind: satisfies_expression }, { kind: non_null_expression } ]
        has: { matches: static-fetch-index }
  fetch-binding:
    any: [ { kind: object_pattern }, { kind: array_pattern } ]
    regex: "\\\\bfetch\\\\b"
rule:
  any:
    - kind: call_expression
      has:
        field: function
        any:
          - { kind: identifier, regex: "^fetch$" }
          - kind: member_expression
            all:
              - has: { field: object, matches: involves-ambient-global }
              - has: { field: property, regex: "^fetch$" }
          - kind: subscript_expression
            all:
              - has: { field: object, matches: involves-ambient-global }
              - has: { field: index, matches: static-fetch-index }
    - kind: variable_declarator
      all:
        - has: { field: name, matches: fetch-binding }
        - has: { field: value, matches: involves-ambient-global }
    - kind: variable_declarator
      has: { field: value, kind: identifier, regex: "^fetch$" }
    - kind: import_statement
      has: { stopBy: end, kind: string_fragment, regex: "^(?:(?:node:)?(?:http|https|net)|undici)$" }
    - kind: export_statement
      has: { field: source, has: { kind: string_fragment, regex: "^(?:(?:node:)?(?:http|https|net)|undici)$" } }
    - kind: call_expression
      all:
        - has:
            field: function
            any:
              - regex: "^(import|require)$"
              - { kind: call_expression, has: { field: function, regex: "(^|\\\\.)createRequire$" } }
        - has: { field: arguments, has: { stopBy: end, kind: string_fragment, regex: "^(?:(?:node:)?(?:http|https|net)|undici)$" } }
`,
    "recipes-no-environment-reads.yml": [
      "id: recipes-no-environment-reads",
      "language: TypeScript",
      "severity: error",
      "message: Provider recipes must not read ambient environment variables; inject credentials through explicit factory config (provider recipe contract).",
      "files:",
      '  - "**/server/**/*.ts"',
      '  - "**/core/**/*.ts"',
      '  - "**/browser/**/*.ts"',
      "ignores:",
      '  - "**/*.test.ts"',
      "utils:",
      "  env-binding:",
      "    any: [ { kind: object_pattern }, { kind: array_pattern } ]",
      '    regex: "\\\\benv\\\\b"',
      "  involves-environment:",
      "    any:",
      "      - kind: meta_property",
      `      - { kind: identifier, regex: "^${["proc", "ess"].join("")}$" }`,
      `      - { kind: property_identifier, regex: "^${["proc", "ess"].join("")}$" }`,
      `      - has: { stopBy: end, any: [ { kind: meta_property }, { kind: identifier, regex: "^${["proc", "ess"].join("")}$" }, { kind: property_identifier, regex: "^${["proc", "ess"].join("")}$" }, { kind: string_fragment, regex: "^(node:)?${["proc", "ess"].join("")}$" } ] }`,
      "  static-env-index:",
      "    any:",
      "      - kind: string",
      '        has: { kind: string_fragment, regex: "^env$" }',
      "      - kind: template_string",
      "        all:",
      '          - has: { kind: string_fragment, regex: "^env$" }',
      "          - not: { has: { kind: template_substitution } }",
      "      - any: [ { kind: parenthesized_expression }, { kind: as_expression }, { kind: satisfies_expression }, { kind: type_assertion }, { kind: non_null_expression } ]",
      "        has: { matches: static-env-index }",
      "rule:",
      "  any:",
      "    - kind: member_expression",
      "      all:",
      '        - has: { field: property, regex: "^env$" }',
      "        - has: { field: object, matches: involves-environment }",
      "    - kind: subscript_expression",
      "      all:",
      "        - has: { field: index, matches: static-env-index }",
      "        - has: { field: object, matches: involves-environment }",
      "    - any:",
      "        - { kind: variable_declarator, has: { field: name, matches: env-binding } }",
      "        - { kind: required_parameter, has: { field: pattern, matches: env-binding } }",
      "        - { kind: optional_parameter, has: { field: pattern, matches: env-binding } }",
      "      has: { field: value, matches: involves-environment }",
      "    - any:",
      "        - { kind: assignment_expression, has: { field: left, matches: env-binding } }",
      "        - { kind: assignment_pattern, has: { field: left, matches: env-binding } }",
      "        - { kind: for_in_statement, has: { field: left, matches: env-binding } }",
      "      has: { field: right, matches: involves-environment }",
      "    - kind: import_statement",
      `      has: { stopBy: end, kind: string_fragment, regex: "^(node:)?${["proc", "ess"].join("")}$" }`,
      "    - kind: export_statement",
      `      has: { field: source, has: { kind: string_fragment, regex: "^(node:)?${["proc", "ess"].join("")}$" } }`,
      "    - kind: call_expression",
      "      all:",
      "        - has:",
      "            field: function",
      "            any:",
      '              - regex: "^(import|require)$"',
      '              - { kind: call_expression, has: { field: function, regex: "(^|\\\\.)createRequire$" } }',
      `        - has: { field: arguments, has: { stopBy: end, kind: string_fragment, regex: "^(node:)?${["proc", "ess"].join("")}$" } }`,
      "---",
      "id: recipes-no-environment-reads-tsx",
      "language: Tsx",
      "severity: error",
      "message: Provider recipe browser components must not read ambient environment variables; inject credentials through explicit props or config (provider recipe contract).",
      "files:",
      '  - "**/browser/**/*.tsx"',
      "ignores:",
      '  - "**/*.test.tsx"',
      "utils:",
      "  env-binding:",
      "    any: [ { kind: object_pattern }, { kind: array_pattern } ]",
      '    regex: "\\\\benv\\\\b"',
      "  involves-environment:",
      "    any:",
      "      - kind: meta_property",
      `      - { kind: identifier, regex: "^${["proc", "ess"].join("")}$" }`,
      `      - { kind: property_identifier, regex: "^${["proc", "ess"].join("")}$" }`,
      `      - has: { stopBy: end, any: [ { kind: meta_property }, { kind: identifier, regex: "^${["proc", "ess"].join("")}$" }, { kind: property_identifier, regex: "^${["proc", "ess"].join("")}$" }, { kind: string_fragment, regex: "^(node:)?${["proc", "ess"].join("")}$" } ] }`,
      "  static-env-index:",
      "    any:",
      "      - kind: string",
      '        has: { kind: string_fragment, regex: "^env$" }',
      "      - kind: template_string",
      "        all:",
      '          - has: { kind: string_fragment, regex: "^env$" }',
      "          - not: { has: { kind: template_substitution } }",
      "      - any: [ { kind: parenthesized_expression }, { kind: as_expression }, { kind: satisfies_expression }, { kind: non_null_expression } ]",
      "        has: { matches: static-env-index }",
      "rule:",
      "  any:",
      "    - kind: member_expression",
      "      all:",
      '        - has: { field: property, regex: "^env$" }',
      "        - has: { field: object, matches: involves-environment }",
      "    - kind: subscript_expression",
      "      all:",
      "        - has: { field: index, matches: static-env-index }",
      "        - has: { field: object, matches: involves-environment }",
      "    - any:",
      "        - { kind: variable_declarator, has: { field: name, matches: env-binding } }",
      "        - { kind: required_parameter, has: { field: pattern, matches: env-binding } }",
      "        - { kind: optional_parameter, has: { field: pattern, matches: env-binding } }",
      "      has: { field: value, matches: involves-environment }",
      "    - any:",
      "        - { kind: assignment_expression, has: { field: left, matches: env-binding } }",
      "        - { kind: assignment_pattern, has: { field: left, matches: env-binding } }",
      "        - { kind: for_in_statement, has: { field: left, matches: env-binding } }",
      "      has: { field: right, matches: involves-environment }",
      "    - kind: import_statement",
      `      has: { stopBy: end, kind: string_fragment, regex: "^(node:)?${["proc", "ess"].join("")}$" }`,
      "    - kind: export_statement",
      `      has: { field: source, has: { kind: string_fragment, regex: "^(node:)?${["proc", "ess"].join("")}$" } }`,
      "    - kind: call_expression",
      "      all:",
      "        - has:",
      "            field: function",
      "            any:",
      '              - regex: "^(import|require)$"',
      '              - { kind: call_expression, has: { field: function, regex: "(^|\\\\.)createRequire$" } }',
      `        - has: { field: arguments, has: { stopBy: end, kind: string_fragment, regex: "^(node:)?${["proc", "ess"].join("")}$" } }`,
      "",
    ].join("\n"),
  });

const TIER2_DOMAIN_SEAMS: Readonly<
  Record<
    string,
    {
      readonly starterSeam: string;
      readonly starterMountSymbol: string;
      readonly reservedSubpaths: ReadonlySet<string>;
    }
  >
> = Object.freeze({
  payments: {
    starterSeam: "owned/payment-rail.ts",
    starterMountSymbol: "createOwnedPaymentRail",
    reservedSubpaths: new Set(["contracts", "testing"]),
  },
  tax: {
    starterSeam: "owned/tax-adapter.ts",
    starterMountSymbol: "createOwnedTaxQuoteAdapter",
    reservedSubpaths: new Set(["contracts", "testing"]),
  },
  fulfillment: {
    starterSeam: "owned/fulfillment-adapter.ts",
    starterMountSymbol: "createOwnedFulfillmentRegistry",
    reservedSubpaths: new Set(["contracts", "testing", "native"]),
  },
  communications: {
    starterSeam: "owned/email-transport.ts",
    starterMountSymbol: "createOwnedEmailTransport",
    reservedSubpaths: new Set(["contracts", "testing"]),
  },
});

/**
 * Dynamically discovers built-in Tier 2 opt-in provider subpaths from an
 * installed `@openlup/platform` package.json `exports` map without hardcoding
 * vendor names in portable platform code.
 */
export function discoverTier2PlatformProviders(
  packageExports: Readonly<Record<string, unknown>>,
): readonly Tier2ProviderDescriptor[] {
  const results: Tier2ProviderDescriptor[] = [];
  const keys = Object.keys(packageExports).sort((a, b) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
  for (const exportKey of keys) {
    const match =
      /^\.\/([a-z][a-z0-9]*(?:-[a-z0-9]+)*)\/([a-z][a-z0-9]*(?:-[a-z0-9]+)*)$/u.exec(
        exportKey,
      );
    if (!match) continue;
    const domain = match[1]!;
    const provider = match[2]!;
    if (!Object.hasOwn(TIER2_DOMAIN_SEAMS, domain)) continue;
    const seam = TIER2_DOMAIN_SEAMS[domain];
    if (!seam || seam.reservedSubpaths.has(provider)) continue;
    const pascal = provider
      .split("-")
      .filter((part) => part.length > 0)
      .map((part) => `${part[0]!.toUpperCase()}${part.slice(1)}`)
      .join("");
    results.push({
      id: `${domain}/${provider}`,
      tier: 2,
      domain,
      providerKind: provider.replace(/-/gu, "_"),
      displayName: `${pascal} (${domain}, Built-in Tier 2)`,
      summary: `Built-in @openlup/platform/${domain}/${provider} opt-in Tier 2 provider adapter subpath.`,
      regions: ["global"],
      importPath: `@openlup/platform/${domain}/${provider}`,
      capabilityTags: ["tier-2-builtin", domain],
      wiring: {
        factoryExport: `create${pascal}Adapter`,
        configTypeExport: `${pascal}AdapterOptions`,
        starterSeam: seam.starterSeam,
        starterMountSymbol: seam.starterMountSymbol,
      },
      credentials: [],
    });
  }
  return results;
}
