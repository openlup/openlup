// Scaffold file templates and name formatters for `openlup recipe scaffold`.
import { createHash } from "node:crypto";

export function formatTitleCase(slug) {
  return slug
    .split("-")
    .filter(Boolean)
    .map((part) => part[0].toUpperCase() + part.slice(1))
    .join(" ");
}

export function formatPascalCase(slug) {
  return slug
    .split("-")
    .filter(Boolean)
    .map((part) => part[0].toUpperCase() + part.slice(1))
    .join("");
}

export function buildScaffoldFiles({ domain, provider, providerKind, displayName, pascalName, domainSpec }) {
  const recipeId = `${domain}/${provider}`;
  const defaultOrigin = `https://api.${provider}.example.com`;
  const allFiles = [
    "LIVE_QUALIFICATION.md",
    "README.md",
    "recipe.json",
    "server/adapter.ts",
    "server/client.ts",
    "server/index.ts",
    "server/types.ts",
    "tests/conformance.test.ts",
    "tests/mount-proof.test.ts",
  ];

  const staticCapabilities = {
    providerKind,
    domain,
    status: "scaffold-skeleton",
    operations: {
      healthCheck: { supported: false, reason: "scaffold_unimplemented" },
    },
  };

  const manifest = {
    schemaVersion: 1,
    id: recipeId,
    domain,
    providerKind,
    displayName: `${displayName} (${formatTitleCase(domain)})`,
    summary: `Code-owned ${displayName} ${domain} adapter scaffold (zero-SDK injected fetch, recipe-contract isolated).`,
    regions: ["global"],
    status: "experimental",
    openlupPlatformRange: domainSpec.openlupPlatformRange,
    testedAgainstPlatformVersion: domainSpec.testedAgainstPlatformVersion,
    contractImports: domainSpec.contractImports,
    conformanceRunner: domainSpec.conformanceRunner,
    sdkPolicy: "zero-dep-fetch",
    egressOrigins: [defaultOrigin],
    webhookAuth: "none",
    browserSurface: { kind: "none" },
    supportedCurrenciesPolicy: domainSpec.supportedCurrenciesPolicy,
    staticCapabilities,
    liveQualification: {
      status: "offline-protocol-only",
      checklist: "LIVE_QUALIFICATION.md",
    },
    files: {
      serverEntry: "server/index.ts",
      clientContract: "server/client.ts",
      conformanceTest: "tests/conformance.test.ts",
      mountProofTest: "tests/mount-proof.test.ts",
      liveQualificationDoc: "LIVE_QUALIFICATION.md",
      allFiles,
    },
  };

  const typesTs = `export type ${pascalName}Fetch = (
  input: string,
  init?: {
    readonly method?: string;
    readonly headers?: Readonly<Record<string, string>>;
    readonly body?: string;
    readonly redirect?: "error";
    readonly signal?: AbortSignal;
  },
) => Promise<{
  readonly ok: boolean;
  readonly status: number;
  readonly text: () => Promise<string>;
  readonly body?: { cancel?: () => Promise<unknown> | void } | null;
}>;

export interface ${pascalName}ClientConfig {
  readonly apiKey: string;
  readonly baseUrl: string;
  readonly fetchImpl: ${pascalName}Fetch;
  readonly timeoutMs?: number;
}

export interface ${pascalName}StaticCapabilities {
  readonly providerKind: "${providerKind}";
  readonly domain: "${domain}";
  readonly status: "scaffold-skeleton";
  readonly operations: {
    readonly healthCheck: { readonly supported: false; readonly reason: "scaffold_unimplemented" };
  };
}

export interface ${pascalName}AdapterResult {
  readonly kind: "refused";
  readonly reason: "unsupported" | "invalid_input";
  readonly providerKind: "${providerKind}";
  readonly message: string;
}
`;

  const clientTs = `import type { ${pascalName}ClientConfig } from "./types.js";

export const DEFAULT_${providerKind.toUpperCase()}_BASE_URL = ${JSON.stringify(defaultOrigin)};
const DEFAULT_TIMEOUT_MS = 10_000;

export function assertPinnedHttpsOrigin(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error("${providerKind}: baseUrl must be a valid https:// URL.");
  }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password) {
    throw new Error("${providerKind}: baseUrl must use https:// with no embedded credentials.");
  }
  return parsed.origin;
}

export function create${pascalName}Client(config: ${pascalName}ClientConfig) {
  if (!config.apiKey || !config.apiKey.trim()) {
    throw new Error("${providerKind}: non-empty apiKey is required.");
  }
  const pinnedOrigin = assertPinnedHttpsOrigin(config.baseUrl);
  const timeoutMs =
    typeof config.timeoutMs === "number" && Number.isFinite(config.timeoutMs) && config.timeoutMs > 0
      ? config.timeoutMs
      : DEFAULT_TIMEOUT_MS;

  return {
    pinnedOrigin,
    async requestJson(path: string, init: { readonly method?: string; readonly body?: string } = {}) {
      if (!path.startsWith("/") || path.includes("..")) {
        throw new Error("${providerKind}: request path must start with '/' and contain no '..'.");
      }
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const res = await config.fetchImpl(\`\${pinnedOrigin}\${path}\`, {
          method: init.method ?? "GET",
          headers: {
            accept: "application/json",
            authorization: \`Bearer \${config.apiKey}\`,
            ...(init.body !== undefined ? { "content-type": "application/json" } : {}),
          },
          ...(init.body !== undefined ? { body: init.body } : {}),
          redirect: "error",
          signal: controller.signal,
        });
        if (!res.ok) {
          await res.body?.cancel?.();
          return { ok: false as const, status: res.status };
        }
        const text = await res.text();
        return { ok: true as const, status: res.status, body: text ? (JSON.parse(text) as unknown) : null };
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
`;

  const adapterTs = `import { create${pascalName}Client } from "./client.js";
import type {
  ${pascalName}AdapterResult,
  ${pascalName}ClientConfig,
  ${pascalName}StaticCapabilities,
} from "./types.js";

export function project${pascalName}StaticCapabilities(): ${pascalName}StaticCapabilities {
  return {
    providerKind: "${providerKind}",
    domain: "${domain}",
    status: "scaffold-skeleton",
    operations: {
      healthCheck: { supported: false, reason: "scaffold_unimplemented" },
    },
  };
}

/**
 * Scaffold adapter entry point.
 * Replace this starter implementation with the neutral ${domain} port from:
 *   ${domainSpec.contractImports[0]}
 * Reference exemplar: recipes/${domainSpec.exemplarRef}
 */
export function create${pascalName}Adapter(config: ${pascalName}ClientConfig) {
  const client = create${pascalName}Client(config);
  const capabilities = project${pascalName}StaticCapabilities();

  return {
    capabilities,
    pinnedOrigin: client.pinnedOrigin,
    /** Explicit zero-I/O refusal until provider endpoints are implemented and certified. */
    async execute(input: { readonly referenceId: string }): Promise<${pascalName}AdapterResult> {
      if (!input.referenceId || !input.referenceId.trim()) {
        return {
          kind: "refused",
          reason: "invalid_input",
          providerKind: "${providerKind}",
          message: "Non-empty referenceId is required.",
        };
      }
      return {
        kind: "refused",
        reason: "unsupported",
        providerKind: "${providerKind}",
        message: "Scaffold adapter has not yet wired live ${displayName} operations.",
      };
    },
  };
}
`;

  const indexTs = `export {
  create${pascalName}Adapter,
  project${pascalName}StaticCapabilities,
} from "./adapter.js";
export {
  assertPinnedHttpsOrigin,
  create${pascalName}Client,
  DEFAULT_${providerKind.toUpperCase()}_BASE_URL,
} from "./client.js";
export type {
  ${pascalName}AdapterResult,
  ${pascalName}ClientConfig,
  ${pascalName}Fetch,
  ${pascalName}StaticCapabilities,
} from "./types.js";
`;

  const conformanceTestTs = `import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import {
  assertPinnedHttpsOrigin,
  create${pascalName}Adapter,
  create${pascalName}Client,
  DEFAULT_${providerKind.toUpperCase()}_BASE_URL,
  project${pascalName}StaticCapabilities,
} from "../server/index.js";

const RECIPE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SECRET_CANARY = "sk_test_canary_${providerKind}_000000";

function listFilesOnDisk(dir: string, prefix = ""): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? \`\${prefix}/\${entry.name}\` : entry.name;
    if (entry.isDirectory()) {
      out.push(...listFilesOnDisk(path.join(dir, entry.name), rel));
    } else {
      out.push(rel);
    }
  }
  return out.sort();
}

describe("${recipeId} — Stage 1 & Stage 2 scaffold conformance baseline", () => {
  it("preserves exact manifest files.allFiles and staticCapabilities parity", () => {
    const manifest = JSON.parse(readFileSync(path.join(RECIPE_DIR, "recipe.json"), "utf8")) as {
      id: string;
      domain: string;
      providerKind: string;
      staticCapabilities: unknown;
      files: { allFiles: string[] };
    };
    expect(manifest.id).toBe("${recipeId}");
    expect(manifest.domain).toBe("${domain}");
    expect(manifest.providerKind).toBe("${providerKind}");
    expect(manifest.staticCapabilities).toEqual(project${pascalName}StaticCapabilities());
    for (const rel of manifest.files.allFiles) {
      expect(existsSync(path.join(RECIPE_DIR, rel))).toBe(true);
    }
    expect([...manifest.files.allFiles].sort()).toEqual(listFilesOnDisk(RECIPE_DIR));
  });

  it("pins HTTPS egress origins, cancels non-2xx bodies, and never leaks secret canaries", async () => {
    expect(() => assertPinnedHttpsOrigin("http://insecure.example.com")).toThrow();
    expect(() => assertPinnedHttpsOrigin("https://user:pass@api.example.com")).toThrow();
    expect(assertPinnedHttpsOrigin(DEFAULT_${providerKind.toUpperCase()}_BASE_URL)).toBe(
      DEFAULT_${providerKind.toUpperCase()}_BASE_URL,
    );

    const cancel = vi.fn();
    const fetchImpl = vi.fn().mockResolvedValueOnce({
      ok: false,
      status: 503,
      text: async () => "upstream unavailable",
      body: { cancel },
    });
    const client = create${pascalName}Client({
      apiKey: SECRET_CANARY,
      baseUrl: DEFAULT_${providerKind.toUpperCase()}_BASE_URL,
      fetchImpl,
    });
    const failed = await client.requestJson("/v1/ping");
    expect(failed).toEqual({ ok: false, status: 503 });
    expect(fetchImpl).toHaveBeenCalledWith(
      \`\${DEFAULT_${providerKind.toUpperCase()}_BASE_URL}/v1/ping\`,
      expect.objectContaining({ redirect: "error" }),
    );
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(failed)).not.toContain(SECRET_CANARY);
  });

  it("returns explicit zero-I/O refusals for unimplemented scaffold operations", async () => {
    const fetchImpl = vi.fn();
    const adapter = create${pascalName}Adapter({
      apiKey: SECRET_CANARY,
      baseUrl: DEFAULT_${providerKind.toUpperCase()}_BASE_URL,
      fetchImpl,
    });
    const res = await adapter.execute({ referenceId: "ref-001" });
    expect(res.kind).toBe("refused");
    expect(res.reason).toBe("unsupported");
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(JSON.stringify(res)).not.toContain(SECRET_CANARY);
  });
});
`;

  const mountProofTestTs = `import { describe, expect, it, vi } from "vitest";
import { create${pascalName}Adapter, DEFAULT_${providerKind.toUpperCase()}_BASE_URL } from "../server/index.js";

describe("${recipeId} — Stage 3 offline mount proof", () => {
  it("constructs with zero provider I/O and refuses invalid input before transport", async () => {
    const fetchImpl = vi.fn();
    const adapter = create${pascalName}Adapter({
      apiKey: "sk_test_mount_canary_${providerKind}",
      baseUrl: DEFAULT_${providerKind.toUpperCase()}_BASE_URL,
      fetchImpl,
    });

    expect(fetchImpl).not.toHaveBeenCalled();
    const invalid = await adapter.execute({ referenceId: "   " });
    expect(invalid.kind).toBe("refused");
    expect(invalid.reason).toBe("invalid_input");
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
`;

  const readmeMd = `# ${displayName} (${formatTitleCase(domain)} Recipe Scaffold)

Code-owned, zero-SDK OpenLup provider recipe scaffold generated by \`openlup recipe scaffold\`.

## Next Steps

1. Replace the starter methods in \`server/adapter.ts\` and \`server/client.ts\` with the neutral \`${domain}\` contract from \`${domainSpec.contractImports[0]}\`.
2. Wire the official offline conformance suite \`${domainSpec.conformanceRunner.exportName}\` from \`${domainSpec.conformanceRunner.importPath}\` into \`tests/conformance.test.ts\` (reference exemplar: \`recipes/${domainSpec.exemplarRef}\`).
3. Update \`egressOrigins\`, \`webhookAuth\`, and \`staticCapabilities\` in \`recipe.json\` to match your live implementation.
4. Run offline verification after every edit:

\`\`\`bash
npx --no -- openlup recipe verify owned/adapters/${recipeId}
\`\`\`

> **Boundary:** Passing offline Stages 1–3 never certifies live account credentials. Complete \`LIVE_QUALIFICATION.md\` before enabling live traffic.
`;

  const liveQualificationMd = `# Live Qualification Checklist — ${displayName} (${recipeId})

Status: \`offline-protocol-only\` (scaffold baseline — NOT live-qualified).

Complete every item below in your own sandbox/production account before routing live traffic:

- [ ] **Credentials & Secret Isolation:** Supply API credentials exclusively via host composition (never hardcoded or logged).
- [ ] **Egress Pinning:** Verify \`egressOrigins\` in \`recipe.json\` matches the provider's exact production and sandbox HTTPS origins.
- [ ] **Conformance Suite:** Wire and pass \`${domainSpec.conformanceRunner.exportName}\` from \`${domainSpec.conformanceRunner.importPath}\` with secret/PII canary checks and planted-defect negative controls.
- [ ] **Webhook / Auth Verification:** Confirm signature/timestamp verification (when applicable) executes before payload parsing.
- [ ] **Sandbox End-to-End Receipt:** Record dated sandbox verification results and update \`liveQualification.status\` only after live sandbox evidence is captured.
`;

  const filesMap = {
    "LIVE_QUALIFICATION.md": liveQualificationMd,
    "README.md": readmeMd,
    "recipe.json": `${JSON.stringify(manifest, null, 2)}\n`,
    "server/adapter.ts": adapterTs,
    "server/client.ts": clientTs,
    "server/index.ts": indexTs,
    "server/types.ts": typesTs,
    "tests/conformance.test.ts": conformanceTestTs,
    "tests/mount-proof.test.ts": mountProofTestTs,
  };

  return {
    manifest,
    plannedFiles: allFiles.map((relPath) => {
      const bytes = Buffer.from(filesMap[relPath], "utf8");
      return {
        relPath,
        bytes,
        sha256: createHash("sha256").update(bytes).digest("hex"),
      };
    }),
  };
}
