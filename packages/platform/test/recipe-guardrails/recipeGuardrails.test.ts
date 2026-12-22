import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  CSP_SCHEMA_V1,
  RECIPE_AST_GREP_RULES,
  RECIPE_SCHEMA_V1,
  createRecipeEslintConfig,
  discoverTier2PlatformProviders,
  validateRecipeCspManifest,
  validateRecipeManifest,
} from "@openlup/platform/recipe-guardrails";

const REPO_ROOT = resolve(fileURLToPath(new URL(".", import.meta.url)), "../../../..");

function validManifest(overrides: Record<string, unknown> = {}) {
  return {
    schemaVersion: 1,
    id: "payments/acme-pay",
    domain: "payments",
    providerKind: "acme_pay",
    displayName: "Acme Pay (REST v2)",
    summary: "Zero-SDK reference payment recipe for Acme Pay Checkout REST v2.",
    providerApiVersion: "REST v2",
    regions: ["global", "US"],
    capabilityTags: ["cards", "recurring-unattended", "webhooks"],
    status: "verified",
    openlupPlatformRange: "^1.6.0",
    testedAgainstPlatformVersion: "1.6.0",
    contractImports: ["@openlup/platform/payments", "@openlup/platform/adapter-kit"],
    conformanceRunner: {
      importPath: "@openlup/platform/payments/testing",
      exportName: "runPaymentAdapterConformance",
    },
    sdkPolicy: "zero-dep-fetch",
    egressOrigins: ["https://api.acme-pay.example"],
    webhookAuth: "hmac-sha256-raw",
    browserSurface: { kind: "none" },
    supportedCurrenciesPolicy: "host-configured",
    staticCapabilities: { providerKind: "acme_pay" },
    wiring: {
      factoryExport: "createAcmePayAdapter",
      configTypeExport: "AcmePayAdapterConfig",
      starterSeam: "owned/payment-rail.ts",
      starterMountSymbol: "createOwnedPaymentRail",
      webhookRoute: {
        method: "POST",
        suggestedPath: "/api/bff/payment/webhooks/acme-pay",
        ackStatus: 200,
      },
    },
    credentials: [
      {
        configKey: "apiKey",
        envSuggestion: "ACME_PAY_API_KEY",
        secret: true,
        required: true,
        target: "adapter",
        modes: ["test", "live"],
      },
    ],
    liveQualification: {
      status: "offline-protocol-only",
      checklist: "LIVE_QUALIFICATION.md",
    },
    files: {
      serverEntry: "server/index.ts",
      conformanceTest: "tests/conformance.test.ts",
      mountProofTest: "tests/mount-proof.test.ts",
      liveQualificationDoc: "LIVE_QUALIFICATION.md",
      allFiles: [
        "recipe.json",
        "LIVE_QUALIFICATION.md",
        "server/index.ts",
        "tests/conformance.test.ts",
        "tests/mount-proof.test.ts",
      ],
    },
    ...overrides,
  };
}

describe("@openlup/platform/recipe-guardrails", () => {
  it("accepts a valid manifest and forward-tolerant x-* extension keys and slug domains (REC-A1)", () => {
    const res = validateRecipeManifest(
      validManifest({
        id: "marketing-analytics/acme-capi",
        domain: "marketing-analytics",
        "x-vendor-notes": { tier: "custom" },
      }),
    );
    expect(res).toEqual({ ok: true, errors: [] });
  });

  it("rejects unknown non-x-* core properties (preserving negative-control parity)", () => {
    const res = validateRecipeManifest(validManifest({ extraKey: true }));
    expect(res.ok).toBe(false);
    expect(res.errors.some((e) => e.includes("$.extraKey"))).toBe(true);
  });

  it("rejects browser credentials marked secret: true and missing wiring.browser for adapter-component", () => {
    const secretInBrowser = validateRecipeManifest(
      validManifest({
        credentials: [
          {
            configKey: "clientKey",
            envSuggestion: "ACME_CLIENT_KEY",
            secret: true,
            required: true,
            target: "browser",
            modes: ["test", "live"],
          },
        ],
      }),
    );
    expect(secretInBrowser.ok).toBe(false);
    expect(secretInBrowser.errors.some((e) => e.includes("secret: false"))).toBe(true);

    const missingBrowserWiring = validateRecipeManifest(
      validManifest({
        browserSurface: {
          kind: "adapter-component",
          entry: "browser/index.ts",
          cspManifest: "browser/csp.json",
        },
        files: {
          serverEntry: "server/index.ts",
          conformanceTest: "tests/conformance.test.ts",
          mountProofTest: "tests/mount-proof.test.ts",
          liveQualificationDoc: "LIVE_QUALIFICATION.md",
          allFiles: [
            "recipe.json",
            "LIVE_QUALIFICATION.md",
            "server/index.ts",
            "browser/index.ts",
            "browser/csp.json",
            "tests/conformance.test.ts",
            "tests/mount-proof.test.ts",
          ],
        },
      }),
    );
    expect(missingBrowserWiring.ok).toBe(false);
    expect(missingBrowserWiring.errors.some((e) => e.includes("$.wiring.browser"))).toBe(true);
  });

  it("enforces strict HTTPS origins in CSP_SCHEMA_V1 and rejects unsafe tokens", () => {
    const ok = validateRecipeCspManifest({
      schemaVersion: 1,
      providerKind: "acme_pay",
      environments: {
        test: {
          "script-src": ["https://checkout.acme-pay.example", "https://*.acme-pay.example"],
          "style-src": ["https://checkout.acme-pay.example"],
        },
        live: {
          "script-src": ["https://checkout.acme-pay.example"],
        },
      },
    });
    expect(ok).toEqual({ ok: true, errors: [] });

    for (const bad of ["http://insecure.example", "'unsafe-eval'", "*", "https://a.example; frame-ancestors *"]) {
      const res = validateRecipeCspManifest({
        schemaVersion: 1,
        providerKind: "acme_pay",
        environments: {
          test: { "script-src": [bad] },
          live: {},
        },
      });
      expect(res.ok).toBe(false);
    }
  });

  it("exports schemas, ast-grep rules, ESLint flat config, and neutral Tier 2 discovery", () => {
    expect(RECIPE_SCHEMA_V1.$id).toContain("recipe.v1.schema.json");
    expect(CSP_SCHEMA_V1.$id).toContain("recipe-csp.v1.schema.json");
    expect(Object.keys(RECIPE_AST_GREP_RULES).sort()).toEqual([
      "recipes-no-ambient-fetch.yml",
      "recipes-no-environment-reads.yml",
    ]);
    expect(RECIPE_AST_GREP_RULES["recipes-no-environment-reads.yml"]).toContain(
      "id: recipes-no-environment-reads-tsx",
    );
    expect(RECIPE_AST_GREP_RULES["recipes-no-environment-reads.yml"]).toContain(
      "language: Tsx",
    );
    const eslintEntries = createRecipeEslintConfig({ rootPrefix: "" });
    expect(eslintEntries).toHaveLength(2);
    const browserRule = eslintEntries[1]?.rules["no-restricted-imports"] as [
      string,
      { patterns: Array<{ regex: string }> },
    ];
    const browserRegexes = browserRule[1].patterns.map((p) => p.regex);
    expect(browserRegexes).toContain("^(?:\\.\\./){2,}");
    expect(browserRegexes).toContain("^(?:@/|#|\\./.*\\.\\.)");
    expect(browserRegexes).toContain("^node:");
    expect(browserRegexes).toContain("^\\.\\./server(?:/|$)");

    const tier2 = discoverTier2PlatformProviders({
      "./payments/contracts": {},
      "./payments/testing": {},
      "./payments/example-gateway": {},
      "./fulfillment/native": {},
      "./fulfillment/example-warehouse": {},
      "./constructor/foo": {},
      "./toString/bar": {},
      "./payments/foo--bar": {},
    });
    expect(tier2.map((p) => p.id)).toEqual([
      "fulfillment/example-warehouse",
      "payments/example-gateway",
    ]);
    expect(tier2.every((p) => p.tier === 2)).toBe(true);
  });

  it("handles null wiring and rejects path traversal in manifest paths without crashing", () => {
    const nullWiring = validateRecipeManifest({
      schemaVersion: 1,
      browserSurface: { kind: "adapter-component" },
      wiring: null,
    });
    expect(nullWiring.ok).toBe(false);

    const traversal = validateRecipeManifest(
      validManifest({
        wiring: {
          factoryExport: "createAcmePayAdapter",
          configTypeExport: "AcmePayAdapterConfig",
          starterSeam: "../../escape.ts",
          starterMountSymbol: "createOwnedPaymentRail",
        },
        files: {
          serverEntry: "../other/server/index.ts",
          conformanceTest: "tests/conformance.test.ts",
          mountProofTest: "tests/mount-proof.test.ts",
          liveQualificationDoc: "LIVE_QUALIFICATION.md",
          allFiles: [
            "recipe.json",
            "LIVE_QUALIFICATION.md",
            "../other/server/index.ts",
            "tests/conformance.test.ts",
            "tests/mount-proof.test.ts",
          ],
        },
      }),
    );
    expect(traversal.ok).toBe(false);
    expect(traversal.errors.some((e) => e.includes("path traversal"))).toBe(true);
  });

  it("rejects broad egressOrigins and multi-label public suffix CSP wildcards (MED-03)", () => {
    for (const badOrigin of ["https://*", "https://{host}", "https://*.*", "https://*.co.uk", "https://*.github.io"]) {
      const res = validateRecipeManifest(validManifest({ egressOrigins: [badOrigin] }));
      expect(res.ok, badOrigin).toBe(false);
    }

    for (const okOrigin of ["https://api.acme-pay.example", "https://{region}.api.acme-pay.example", "https://*.acme-pay.example"]) {
      const res = validateRecipeManifest(validManifest({ egressOrigins: [okOrigin] }));
      expect(res.ok, okOrigin).toBe(true);
    }

    for (const badCsp of ["https://*.co.uk", "https://*.com.au", "https://*.github.io", "https://*.vercel.app"]) {
      const res = validateRecipeCspManifest({
        schemaVersion: 1,
        providerKind: "acme_pay",
        environments: { test: { "script-src": [badCsp] }, live: {} },
      });
      expect(res.ok, badCsp).toBe(false);
    }

    expect(RECIPE_AST_GREP_RULES["recipes-no-environment-reads.yml"]).toContain("createRequire");
    expect(RECIPE_AST_GREP_RULES["recipes-no-ambient-fetch.yml"]).toContain("static-fetch-index");
  });

  it("publishes ast-grep rules that parse and report ambient fetch and environment reads", () => {
    const dir = mkdtempSync(join(tmpdir(), "openlup-recipe-rules-"));
    try {
      mkdirSync(join(dir, "rules"));
      mkdirSync(join(dir, "acme/server"), { recursive: true });
      for (const [name, rule] of Object.entries(RECIPE_AST_GREP_RULES)) writeFileSync(join(dir, "rules", name), rule);
      writeFileSync(join(dir, "sgconfig.yml"), "ruleDirs: [rules]\n");
      const scan = (source: string) => {
        writeFileSync(join(dir, "acme/server/index.ts"), source);
        const run = spawnSync(join(REPO_ROOT, "node_modules/.bin/ast-grep"), ["scan", "--json=compact"], { cwd: dir, encoding: "utf8" });
        expect(run.stderr).not.toContain("Cannot parse rule");
        return (JSON.parse(run.stdout) as { ruleId: string }[]).map((finding) => finding.ruleId);
      };
      expect(scan('export const load = () => fetch("https://api.acme.example");\n')).toContain("recipes-no-ambient-fetch");
      expect(scan("export const { fetch: ambient } = globalThis;\n")).toContain("recipes-no-ambient-fetch");
      expect(scan(`export const key = ${["proc", "ess"].join("")}.env.KEY;\n`)).toContain("recipes-no-environment-reads");
      expect(scan('export const load = (fetchImpl: typeof globalThis.fetch) => fetchImpl("https://api.acme.example");\n')).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
