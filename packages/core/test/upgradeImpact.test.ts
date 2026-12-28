import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { env as runtimeEnv } from "node:process";
import { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { runMcp } from "../src/agent-context-mcp.js";
import {
  AGENTS_RULES_BEGIN,
  AGENTS_RULES_END,
  analyzeUpgradeImpact,
  compareSemver,
  domainOfSubpath,
  extractImportsFromSource,
  formatDoctorText,
  formatUpgradeImpactMarkdown,
  runDoctor,
  scanApplicationImports,
  syncAgentsMd,
  type ReleaseIndex,
} from "../src/upgrade-impact.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function createAppFixture(options: {
  coreVersion?: string;
  platformVersion?: string;
  outboxVersion?: string;
  lockCoreVersion?: string;
  declaredCoreSpec?: string;
  nodeEngine?: string;
  releaseIndex?: ReleaseIndex;
  portableAdvisories?: unknown;
} = {}): string {
  const root = mkdtempSync(join(tmpdir(), "openlup-upgrade-impact-"));
  roots.push(root);
  const coreVersion = options.coreVersion ?? "1.4.0";
  const nodeEngine = options.nodeEngine ?? ">=24";
  const declaredDeps: Record<string, string> = {
    "@openlup/core": options.declaredCoreSpec ?? coreVersion,
  };
  const lockPackages: Record<string, { version: string }> = {
    "node_modules/@openlup/core": { version: options.lockCoreVersion ?? coreVersion },
  };

  // Install @openlup/core
  const coreDir = join(root, "node_modules/@openlup/core");
  mkdirSync(join(coreDir, "dist/subscription"), { recursive: true });
  mkdirSync(join(coreDir, "dist/pricing"), { recursive: true });
  mkdirSync(join(coreDir, "meta"), { recursive: true });
  writeFileSync(join(coreDir, "package.json"), JSON.stringify({
    name: "@openlup/core",
    version: coreVersion,
    engines: { node: nodeEngine },
    exports: {
      "./subscription": { types: "./dist/subscription/index.d.ts", import: "./dist/subscription/index.js" },
      "./pricing": { types: "./dist/pricing/index.d.ts", import: "./dist/pricing/index.js" },
    },
  }, null, 2));
  writeFileSync(join(coreDir, "dist/subscription/index.d.ts"), [
    "export declare function nextRetryAttemptAt(): number;",
    "/** @deprecated Use SubscriptionCyclePolicy instead. */",
    "export interface RenewalCyclePolicy { days: number; }",
    "",
  ].join("\n"));
  writeFileSync(join(coreDir, "dist/pricing/index.d.ts"), [
    "export declare function calculateCatalogueMoneyV2(): number;",
    "/** @deprecated Legacy helper. */",
    "export declare function legacyPriceHelper(): number;",
    "",
  ].join("\n"));

  if (options.releaseIndex) {
    writeFileSync(join(coreDir, "meta/release-index.json"), JSON.stringify(options.releaseIndex, null, 2));
  }

  if (options.platformVersion) {
    declaredDeps["@openlup/platform"] = options.platformVersion;
    lockPackages["node_modules/@openlup/platform"] = { version: options.platformVersion };
    const platformDir = join(root, "node_modules/@openlup/platform");
    mkdirSync(join(platformDir, "dist/shipping"), { recursive: true });
    writeFileSync(join(platformDir, "package.json"), JSON.stringify({
      name: "@openlup/platform",
      version: options.platformVersion,
      engines: { node: nodeEngine },
      exports: {
        "./shipping": { types: "./dist/shipping/index.d.ts", import: "./dist/shipping/index.js" },
      },
    }, null, 2));
    writeFileSync(join(platformDir, "dist/shipping/index.d.ts"), [
      "export declare function resolveShippingRate(): number;",
      "/** @deprecated Replaced by createShippingLedgerV2. */",
      "export declare function legacyShippingHelper(): void;",
      "",
    ].join("\n"));
    if (options.portableAdvisories !== undefined) {
      mkdirSync(join(platformDir, "sql"), { recursive: true });
      writeFileSync(join(platformDir, "sql/portable-advisories.json"), JSON.stringify(options.portableAdvisories, null, 2));
    }
  }

  if (options.outboxVersion) {
    declaredDeps["@openlup/outbox"] = options.outboxVersion;
    lockPackages["node_modules/@openlup/outbox"] = { version: options.outboxVersion };
    const outboxDir = join(root, "node_modules/@openlup/outbox");
    mkdirSync(outboxDir, { recursive: true });
    writeFileSync(join(outboxDir, "package.json"), JSON.stringify({
      name: "@openlup/outbox",
      version: options.outboxVersion,
      engines: { node: nodeEngine },
      exports: { ".": "./dist/index.js" },
    }, null, 2));
  }

  writeFileSync(join(root, "package.json"), JSON.stringify({
    name: "fixture-adopter-app",
    private: true,
    type: "module",
    dependencies: declaredDeps,
  }, null, 2));
  writeFileSync(join(root, "package-lock.json"), JSON.stringify({
    name: "fixture-adopter-app",
    lockfileVersion: 3,
    packages: { "": {}, ...lockPackages },
  }, null, 2));

  return root;
}

function writeAppFile(root: string, relPath: string, content: string): void {
  const full = join(root, relPath);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content, "utf8");
}

const multiHopIndex: ReleaseIndex = {
  schemaVersion: 1,
  currentVersion: "1.4.0",
  releases: [
    {
      version: "1.4.0",
      previousVersion: "1.3.0",
      actionRequired: true,
      subpathsAdded: ["@openlup/platform/shipping/testing", "@openlup/platform/tax"],
      symbolsAdded: ["calculateCatalogueMoneyV2", "runShippingRateAdapterConformance"],
      symbolsDeprecated: ["RenewalCyclePolicy", "legacyShippingHelper"],
      sqlAdded: ["db/platform/migrations/20261124_shipping_v2.sql"],
      settingsDelta: {
        added: ["shipping.rateResolver"],
        removed: ["legacy.tempSetting"],
        changed: ["shipping.addressRegions"],
      },
      starterEntriesCount: 5,
      changes: [
        {
          kind: "action_required",
          audience: "npm",
          subpath: "@openlup/core/subscription",
          symbol: "nextRetryAttemptAt",
          summary: "Verify retry schedule input normalization.",
          migration: "Pass explicit clock date.",
          rail: "both",
        },
        {
          kind: "fix",
          audience: "npm",
          subpath: "@openlup/core/pricing",
          summary: "Fixed rounding edge case in multi-line totals.",
        },
        {
          kind: "feature",
          audience: "starter",
          domain: "pricing",
          summary: "Starter demo checkout copy update.",
        },
        {
          kind: "feature",
          audience: "npm",
          domain: "pricing",
          subpath: "@openlup/core/pricing",
          symbol: "calculateCatalogueMoneyV2",
          summary: "New basis-aware catalogue money v2 calculator.",
        },
      ],
    },
    {
      version: "1.3.0",
      previousVersion: "1.2.0",
      actionRequired: false,
      subpathsAdded: ["@openlup/platform/pricing/browser"],
      symbolsAdded: ["resolveShippingRate"],
      symbolsDeprecated: ["legacyPriceHelper"],
      sqlAdded: ["db/platform/migrations/20261015_pricing_v13.sql"],
      settingsDelta: {
        added: ["legacy.tempSetting", "pricing.subscriptionPriceRounding"],
        removed: [],
        changed: ["shipping.addressRegions"],
      },
      starterEntriesCount: 2,
      changes: [
        {
          kind: "fix",
          audience: "npm",
          subpath: "@openlup/platform/shipping",
          summary: "Fixed carrier rate sorting tie-breaker.",
        },
      ],
    },
  ],
};

describe("static import lexer", () => {
  it("extracts named, namespace, re-export, dynamic, and wildcard export * imports with exact line numbers", () => {
    const source = [
      "/*",
      " * Multi-line comment mentioning",
      ' * import { IgnoredFromComment } from "@openlup/core/subscription";',
      " */",
      'import { nextRetryAttemptAt, type RenewalCyclePolicy as LocalPolicy } from "@openlup/core/subscription";',
      '// import { AlsoIgnored } from "@openlup/core/pricing";',
      'const literal = \'import { InString } from "@openlup/core/pricing"\';',
      'import * as pricingNs from "@openlup/core/pricing";',
      'export { resolveShippingRate as ship } from "@openlup/platform/shipping";',
      'export * from "@openlup/core/subscription";',
      'export type * from "@openlup/platform/shipping";',
      'async function load() { return import("@openlup/platform/tax"); }',
      'import { internal } from "@openlup/core/src/private";',
      "",
    ].join("\n");

    const parsed = extractImportsFromSource("src/example.ts", source);
    expect(parsed.imports.map((item) => ({ line: item.line, subpath: item.subpath, kind: item.kind, symbols: item.symbols }))).toEqual([
      { line: 5, subpath: "@openlup/core/subscription", kind: "named", symbols: ["RenewalCyclePolicy", "nextRetryAttemptAt"] },
      { line: 8, subpath: "@openlup/core/pricing", kind: "namespace", symbols: [] },
      { line: 9, subpath: "@openlup/platform/shipping", kind: "reexport-named", symbols: ["resolveShippingRate"] },
      { line: 10, subpath: "@openlup/core/subscription", kind: "reexport-wildcard", symbols: [] },
      { line: 11, subpath: "@openlup/platform/shipping", kind: "reexport-wildcard", symbols: [] },
      { line: 12, subpath: "@openlup/platform/tax", kind: "dynamic", symbols: [] },
      { line: 13, subpath: "@openlup/core/src/private", kind: "named", symbols: ["internal"] },
    ]);
    expect(parsed.wildcardReexports).toEqual([
      { file: "src/example.ts", line: 10, subpath: "@openlup/core/subscription" },
      { file: "src/example.ts", line: 11, subpath: "@openlup/platform/shipping" },
    ]);
    expect(parsed.deepImports).toEqual([
      { file: "src/example.ts", line: 13, specifier: "@openlup/core/src/private" },
    ]);
  });

  it("ignores node_modules, dist, .git, .next, build and coverage directories", () => {
    const root = createAppFixture({ releaseIndex: multiHopIndex });
    writeAppFile(root, "src/app.ts", 'import { nextRetryAttemptAt } from "@openlup/core/subscription";\n');
    for (const ignored of ["dist/out.js", "build/out.js", ".next/chunk.js", "coverage/report.js"]) {
      writeAppFile(root, ignored, 'import { Ignored } from "@openlup/core/pricing";\n');
    }
    const scan = scanApplicationImports(root);
    expect(scan.scannedFiles).toBe(1);
    expect(scan.imports).toHaveLength(1);
    expect(scan.imports[0]?.file).toBe("src/app.ts");
  });
});

describe("analyzeUpgradeImpact", () => {
  it("aggregates multi-hop releases, detects wildcard export *, respects excludeStarter & includeDormant, and reads portable advisories", () => {
    const root = createAppFixture({
      coreVersion: "1.4.0",
      platformVersion: "1.4.0",
      releaseIndex: multiHopIndex,
      portableAdvisories: { advisories: [{ id: "adv-1", introducedIn: "1.4.0", note: "Verify search_path on managed rail." }] },
    });
    writeAppFile(root, "src/subs.ts", [
      'import { nextRetryAttemptAt, type RenewalCyclePolicy } from "@openlup/core/subscription";',
      'export * from "@openlup/core/subscription";',
      "",
    ].join("\n"));
    writeAppFile(root, "src/pricing.ts", 'import * as pricing from "@openlup/core/pricing";\n');
    writeAppFile(root, "src/shipping.ts", 'import { resolveShippingRate } from "@openlup/platform/shipping";\n');

    const report = analyzeUpgradeImpact({
      root,
      from: "1.2.0",
      to: "1.4.0",
      rail: "managed",
      excludeStarter: true,
      includeDormant: false,
    });

    expect(report.formatVersion).toBe(1);
    expect(report.hops).toEqual(["1.3.0", "1.4.0"]);
    expect(report.missingIntermediateHops).toBe(false);
    expect(report.wildcardReexports).toEqual([
      { file: "src/subs.ts", line: 2, subpath: "@openlup/core/subscription" },
    ]);

    // Bucket 1: named deprecation + action_required + namespace deprecation + wildcard re-export warning
    expect(report.actionRequiredOnYourImports).toEqual(expect.arrayContaining([
      expect.objectContaining({ file: "src/subs.ts", line: 1, subpath: "@openlup/core/subscription", symbol: "RenewalCyclePolicy", kind: "symbol_deprecated", version: "1.4.0" }),
      expect.objectContaining({ file: "src/subs.ts", line: 1, subpath: "@openlup/core/subscription", symbol: "nextRetryAttemptAt", kind: "action_required", version: "1.4.0", migration: "Pass explicit clock date." }),
      expect.objectContaining({ file: "src/subs.ts", line: 2, subpath: "@openlup/core/subscription", kind: "wildcard_reexport", version: "1.4.0" }),
      expect.objectContaining({ file: "src/pricing.ts", line: 1, subpath: "@openlup/core/pricing", symbol: "legacyPriceHelper", kind: "symbol_deprecated", version: "1.3.0" }),
    ]));

    // Bucket 2: multi-hop free fixes matched on imported subpaths
    expect(report.freeFixesOnYourImports).toEqual([
      expect.objectContaining({ version: "1.3.0", subpath: "@openlup/platform/shipping", matchedFiles: ["src/shipping.ts"] }),
      expect.objectContaining({ version: "1.4.0", subpath: "@openlup/core/pricing", matchedFiles: ["src/pricing.ts"] }),
    ]);

    // Bucket 3: active domains only (shipping + pricing), NO dormant tax, NO starter entries because excludeStarter=true
    expect(report.hiddenStarterEntriesCount).toBe(8); // 5 + 2 + 1 starter change
    expect(report.hiddenDormantSubpathsCount).toBe(1); // @openlup/platform/tax
    expect(report.newOptInInYourDomains.some((item) => item.domain === "starter")).toBe(false);
    expect(report.newOptInInYourDomains.some((item) => item.domain === "tax")).toBe(false);
    expect(report.newOptInInYourDomains).toEqual(expect.arrayContaining([
      expect.objectContaining({ subpath: "@openlup/platform/shipping/testing", domain: "shipping", inActiveDomain: true }),
      expect.objectContaining({ subpath: "@openlup/platform/pricing/browser", domain: "pricing", inActiveDomain: true }),
    ]));

    // Bucket 4: multi-hop SQL + settings delta (legacy.tempSetting added in 1.3.0 and removed in 1.4.0 cancels out) + railNote + portableAdvisories
    expect(report.sqlAndSettingsDelta.sqlAdded).toEqual([
      "db/platform/migrations/20261015_pricing_v13.sql",
      "db/platform/migrations/20261124_shipping_v2.sql",
    ]);
    expect(report.sqlAndSettingsDelta.settingsDelta).toEqual({
      added: ["pricing.subscriptionPriceRounding", "shipping.rateResolver"],
      removed: [],
      changed: ["shipping.addressRegions"],
    });
    expect(report.sqlAndSettingsDelta.railNote).toContain("Managed rail:");
    expect(report.sqlAndSettingsDelta.portableAdvisories).toEqual([
      { id: "adv-1", introducedIn: "1.4.0", note: "Verify search_path on managed rail." },
    ]);

    // includeDormant=true & excludeStarter=false exposes dormant domains + starter summary
    const expanded = analyzeUpgradeImpact({
      root,
      from: "1.2.0",
      to: "1.4.0",
      excludeStarter: false,
      includeDormant: true,
    });
    expect(expanded.hiddenDormantSubpathsCount).toBe(0);
    expect(expanded.newOptInInYourDomains.some((item) => item.subpath === "@openlup/platform/tax" && !item.inActiveDomain)).toBe(true);
    expect(expanded.newOptInInYourDomains.some((item) => item.kind === "starter_entries")).toBe(true);

    const md = formatUpgradeImpactMarkdown(report);
    expect(md).toContain("# OpenLup Upgrade Impact (1.2.0 -> 1.4.0)");
    expect(md).toContain("Dormant new-domain subpaths hidden:** 1 (re-run with `--include-dormant` to inspect)");
    expect(md).toContain("## 1. Action required on your imports");
    expect(md).toContain("Wildcard re-exports");
    expect(md).toContain("## 4. SQL and settings delta");
    expect(md).toContain("1 advisory(ies) in this upgrade window");

    const expandedMd = formatUpgradeImpactMarkdown(expanded);
    expect(expandedMd).not.toContain("Dormant new-domain subpaths hidden");
  });

  it("filters sqlAndSettingsDelta.portableAdvisories strictly to the traversed upgrade window", () => {
    const indexThrough150: ReleaseIndex = {
      schemaVersion: 1,
      currentVersion: "1.5.0",
      releases: [
        {
          version: "1.5.0",
          previousVersion: "1.4.0",
          actionRequired: true,
          subpathsAdded: [],
          symbolsAdded: [],
          symbolsDeprecated: [],
          sqlAdded: ["db/platform/migrations/20261129160016_payment_provider_attempt_closed_settlement.sql"],
          settingsDelta: { added: [], removed: [], changed: [] },
          starterEntriesCount: 0,
        },
        ...multiHopIndex.releases,
      ],
    };
    const root = createAppFixture({
      coreVersion: "1.5.0",
      platformVersion: "1.5.0",
      releaseIndex: indexThrough150,
      portableAdvisories: {
        schemaVersion: 1,
        advisories: [
          { id: "adv-140", introducedIn: "1.4.0", summary: "1.4.0 advisory" },
          { id: "adv-150", introducedIn: "1.5.0", summary: "1.5.0 advisory" },
          { id: "adv-bad-semver", introducedIn: "not-semver", summary: "malformed version" },
          { id: "adv-missing-version", summary: "missing introducedIn" },
        ],
      },
    });
    writeAppFile(root, "src/index.ts", 'import { resolveShippingRate } from "@openlup/platform/shipping";\n');

    // Same-version check (--from 1.4.0 --to 1.4.0) has hops=[] and must return no stale advisories.
    const sameVersion = analyzeUpgradeImpact({ root, from: "1.4.0", to: "1.4.0" });
    expect(sameVersion.hops).toEqual([]);
    expect(sameVersion.sqlAndSettingsDelta.portableAdvisories).toEqual([]);
    expect(formatUpgradeImpactMarkdown(sameVersion)).not.toContain("Portable SQL advisories");

    // 1.4.0 -> 1.5.0 includes only 1.5.0 advisories and excludes 1.4.0 and malformed entries.
    const singleHop = analyzeUpgradeImpact({ root, from: "1.4.0", to: "1.5.0" });
    expect(singleHop.hops).toEqual(["1.5.0"]);
    expect(singleHop.sqlAndSettingsDelta.portableAdvisories).toEqual([
      { id: "adv-150", introducedIn: "1.5.0", summary: "1.5.0 advisory" },
    ]);

    // 1.3.0 -> 1.5.0 includes both 1.4.0 and 1.5.0 advisories.
    const multiHop = analyzeUpgradeImpact({ root, from: "1.3.0", to: "1.5.0" });
    expect(multiHop.hops).toEqual(["1.4.0", "1.5.0"]);
    expect(multiHop.sqlAndSettingsDelta.portableAdvisories).toEqual([
      { id: "adv-140", introducedIn: "1.4.0", summary: "1.4.0 advisory" },
      { id: "adv-150", introducedIn: "1.5.0", summary: "1.5.0 advisory" },
    ]);

    // When from < to has no matching index hops (missingIntermediateHops=true), advisories in (from, to] are still surfaced.
    const missingHopRoot = createAppFixture({
      coreVersion: "1.4.0",
      platformVersion: "1.4.0",
      releaseIndex: multiHopIndex,
      portableAdvisories: {
        schemaVersion: 1,
        advisories: [
          { id: "adv-140", introducedIn: "1.4.0", summary: "1.4.0 advisory" },
          { id: "adv-150", introducedIn: "1.5.0", summary: "1.5.0 advisory" },
        ],
      },
    });
    writeAppFile(missingHopRoot, "src/index.ts", 'import { resolveShippingRate } from "@openlup/platform/shipping";\n');
    const missingHopsReport = analyzeUpgradeImpact({ root: missingHopRoot, from: "1.4.0", to: "1.5.0" });
    expect(missingHopsReport.hops).toEqual([]);
    expect(missingHopsReport.missingIntermediateHops).toBe(true);
    expect(missingHopsReport.sqlAndSettingsDelta.portableAdvisories).toEqual([
      { id: "adv-150", introducedIn: "1.5.0", summary: "1.5.0 advisory" },
    ]);
  });

  it("supports an explicit --manifest path without requiring installed meta/release-index.json", () => {
    const root = createAppFixture();
    const manifestPath = join(root, "custom-index.json");
    writeFileSync(manifestPath, JSON.stringify(multiHopIndex));
    writeAppFile(root, "src/index.ts", 'import { RenewalCyclePolicy } from "@openlup/core/subscription";\n');

    const report = analyzeUpgradeImpact({ root, from: "1.3.0", manifestPath });
    expect(report.hops).toEqual(["1.4.0"]);
    expect(report.actionRequiredOnYourImports.some((item) => item.symbol === "RenewalCyclePolicy")).toBe(true);
  });

  it("validates semver ordering per SemVer 2.0.0 §11.4 and normalizes singular/plural domains", () => {
    expect(compareSemver("1.3.0", "1.4.0")).toBe(-1);
    expect(compareSemver("1.4.0", "1.4.0")).toBe(0);
    expect(compareSemver("1.4.0", "1.4.0-rc.1")).toBe(1);
    expect(compareSemver("1.4.0-rc.2", "1.4.0-rc.10")).toBe(-1);
    expect(compareSemver("1.4.0-rc.10", "1.4.0-rc.2")).toBe(1);
    expect(compareSemver("1.4.0-1", "1.4.0-alpha")).toBe(-1);
    expect(compareSemver("1.4.0-alpha", "1.4.0-1")).toBe(1);
    expect(compareSemver("1.4.0-alpha", "1.4.0-alpha.1")).toBe(-1);
    expect(compareSemver("1.4.0-alpha.1", "1.4.0-alpha")).toBe(1);
    expect(compareSemver("1.4.0-rc.2+build.1", "1.4.0-rc.2+build.2")).toBe(0);
    expect(domainOfSubpath("@openlup/core/subscription")).toBe("subscriptions");
    expect(domainOfSubpath("@openlup/platform/subscriptions/contracts")).toBe("subscriptions");
    expect(domainOfSubpath("@openlup/core/promo")).toBe("promotions");
    expect(() => analyzeUpgradeImpact({ root: createAppFixture({ releaseIndex: multiHopIndex }), from: "1.5.0", to: "1.4.0" })).toThrow(/must not be greater/);

    // Multi-hop prerelease sorting follows SemVer 2.0.0 §11.4 (rc.2 before rc.10)
    const prereleaseIndex: ReleaseIndex = {
      schemaVersion: 1,
      currentVersion: "1.4.0-rc.10",
      releases: [
        {
          version: "1.4.0-rc.10",
          previousVersion: "1.4.0-rc.2",
          actionRequired: false,
          subpathsAdded: [],
          symbolsAdded: [],
          symbolsDeprecated: [],
          sqlAdded: [],
          settingsDelta: { added: [], removed: [], changed: [] },
          starterEntriesCount: 0,
        },
        {
          version: "1.4.0-rc.2",
          previousVersion: "1.4.0-rc.1",
          actionRequired: false,
          subpathsAdded: [],
          symbolsAdded: [],
          symbolsDeprecated: [],
          sqlAdded: [],
          settingsDelta: { added: [], removed: [], changed: [] },
          starterEntriesCount: 0,
        },
      ],
    };
    const root = createAppFixture({ coreVersion: "1.4.0-rc.10", releaseIndex: prereleaseIndex });
    const preReport = analyzeUpgradeImpact({ root, from: "1.4.0-rc.1", to: "1.4.0-rc.10" });
    expect(preReport.hops).toEqual(["1.4.0-rc.2", "1.4.0-rc.10"]);
    expect(preReport.missingIntermediateHops).toBe(false);
  });

  it("matches CommonJS require() and export * as namespace against deprecated symbols and structured changes[]", () => {
    const indexWithPricingChange: ReleaseIndex = {
      ...multiHopIndex,
      releases: [
        {
          ...multiHopIndex.releases[0]!,
          changes: [
            ...(multiHopIndex.releases[0]!.changes ?? []),
            {
              kind: "action_required",
              audience: "npm",
              subpath: "@openlup/core/pricing",
              symbol: "calculateCatalogueMoneyV2",
              summary: "Check pricing rounding inputs for require() callers.",
            },
          ],
        },
        multiHopIndex.releases[1]!,
      ],
    };
    const root = createAppFixture({ coreVersion: "1.4.0", releaseIndex: indexWithPricingChange });
    writeAppFile(root, "src/legacy.cjs", 'const pricing = require("@openlup/core/pricing");\nmodule.exports = pricing;\n');
    writeAppFile(root, "src/reexport-ns.ts", 'export * as subNs from "@openlup/core/subscription";\n');

    const report = analyzeUpgradeImpact({ root, from: "1.2.0", to: "1.4.0" });
    expect(report.actionRequiredOnYourImports).toEqual(expect.arrayContaining([
      expect.objectContaining({ file: "src/legacy.cjs", line: 1, subpath: "@openlup/core/pricing", symbol: "legacyPriceHelper", kind: "symbol_deprecated", version: "1.3.0" }),
      expect.objectContaining({ file: "src/legacy.cjs", line: 1, subpath: "@openlup/core/pricing", symbol: "calculateCatalogueMoneyV2", kind: "action_required", version: "1.4.0" }),
      expect.objectContaining({ file: "src/reexport-ns.ts", line: 1, subpath: "@openlup/core/subscription", symbol: "RenewalCyclePolicy", kind: "symbol_deprecated", version: "1.4.0" }),
      expect.objectContaining({ file: "src/reexport-ns.ts", line: 1, subpath: "@openlup/core/subscription", symbol: "nextRetryAttemptAt", kind: "action_required", version: "1.4.0" }),
    ]));
  });

  it("rejects malformed changes[] elements in release-index.json with a schema error instead of TypeError", () => {
    const root = createAppFixture();
    const badNullManifest = join(root, "bad-null-changes.json");
    writeFileSync(badNullManifest, JSON.stringify({
      schemaVersion: 1,
      currentVersion: "1.4.0",
      releases: [{
        ...multiHopIndex.releases[0]!,
        changes: [null],
      }],
    }));
    expect(() => analyzeUpgradeImpact({ root, from: "1.3.0", manifestPath: badNullManifest }))
      .toThrow(/changes\[0\]: change entry must be a plain object/);

    const badKindManifest = join(root, "bad-kind-changes.json");
    writeFileSync(badKindManifest, JSON.stringify({
      schemaVersion: 1,
      currentVersion: "1.4.0",
      releases: [{
        ...multiHopIndex.releases[0]!,
        changes: [{ kind: "unknown_kind", summary: "oops" }],
      }],
    }));
    expect(() => analyzeUpgradeImpact({ root, from: "1.3.0", manifestPath: badKindManifest }))
      .toThrow(/changes\[0\]: kind must be one of/);

    const badSummaryManifest = join(root, "bad-summary-changes.json");
    writeFileSync(badSummaryManifest, JSON.stringify({
      schemaVersion: 1,
      currentVersion: "1.4.0",
      releases: [{
        ...multiHopIndex.releases[0]!,
        changes: [{ kind: "fix", summary: 123 }],
      }],
    }));
    expect(() => analyzeUpgradeImpact({ root, from: "1.3.0", manifestPath: badSummaryManifest }))
      .toThrow(/changes\[0\]: summary must be a non-empty string/);
  });
});

describe("capability-aware runDoctor", () => {
  it("reports ready with skipped not_configured optional checks and writes upgrade-receipt.json", () => {
    const root = createAppFixture({
      coreVersion: "1.4.0",
      outboxVersion: "1.4.0",
      platformVersion: "1.4.0",
      releaseIndex: multiHopIndex,
    });
    writeAppFile(root, "src/index.ts", [
      'import { nextRetryAttemptAt, type RenewalCyclePolicy } from "@openlup/core/subscription";',
      "export const ok = nextRetryAttemptAt;",
      "export type Policy = RenewalCyclePolicy;",
      "",
    ].join("\n"));

    const report = runDoctor({ root, receiptPath: "artifacts/upgrade-receipt.json", nodeVersion: "24.21.0" });
    expect(report.formatVersion).toBe(1);
    expect(report.verdict).toBe("ready");
    expect(report.version).toBe("1.4.0");
    expect(report.packages).toEqual(["@openlup/core", "@openlup/outbox", "@openlup/platform"]);
    expect(report.checks.versionParity.status).toBe("passed");
    expect(report.checks.nodeEngine.status).toBe("passed");
    expect(report.checks.forbiddenDeepImports.status).toBe("passed");
    // Deprecations warn without falsely blocking 1.x readiness
    expect(report.checks.deprecationsInUse.status).toBe("warn");
    expect(report.deprecationsInUse).toEqual([
      { file: "src/index.ts", line: 1, subpath: "@openlup/core/subscription", symbol: "RenewalCyclePolicy" },
    ]);
    // Unconfigured optional capabilities are skipped (not unknown/blocked)
    expect(report.checks.verify).toEqual({ status: "skipped", reason: "not_configured" });
    expect(report.checks.settings).toEqual({ status: "skipped", reason: "not_configured" });
    expect(report.checks.recipes).toEqual({ status: "skipped", reason: "not_configured" });
    expect(report.receiptPath).toBe("artifacts/upgrade-receipt.json");

    const receipt = JSON.parse(readFileSync(join(root, "artifacts/upgrade-receipt.json"), "utf8"));
    expect(receipt.verdict).toBe("ready");
    expect(typeof receipt.generatedAt).toBe("string");
    expect(formatDoctorText(report)).toContain("OpenLup doctor: ready");
  });

  it("detects configured optional capabilities without blocking", () => {
    const root = createAppFixture({ coreVersion: "1.4.0", platformVersion: "1.4.0" });
    writeAppFile(root, "application-observations.mjs", "export function createVerificationInput() { return {}; }\n");
    writeAppFile(root, "owned/settings-host.ts", "export function createSettingsBindings() { return {}; }\n");
    writeAppFile(root, "owned/adapters/shipping/custom/recipe.json", '{"schemaVersion":1}\n');

    const report = runDoctor({ root, nodeVersion: "24.21.0" });
    expect(report.verdict).toBe("ready");
    expect(report.checks.verify.status).toBe("configured");
    expect(report.checks.settings.status).toBe("configured");
    expect(report.checks.recipes.status).toBe("configured");
  });

  it("blocks on version parity mismatch, Node <24, and forbidden deep imports", () => {
    const root = createAppFixture({
      coreVersion: "1.4.0",
      platformVersion: "1.3.0",
      lockCoreVersion: "1.3.0",
    });
    writeAppFile(root, "src/bad.ts", [
      'import { a } from "@openlup/core/src/subscription/index.ts";',
      'import { b } from "@openlup/platform/dist/shipping/index.js";',
      "",
    ].join("\n"));

    const report = runDoctor({ root, nodeVersion: "22.11.0" });
    expect(report.verdict).toBe("blocked");
    expect(report.checks.versionParity.status).toBe("failed");
    expect(report.checks.versionParity.issues.some((msg) => msg.includes("Mixed installed"))).toBe(true);
    expect(report.checks.versionParity.issues.some((msg) => msg.includes("package-lock.json"))).toBe(true);
    expect(report.checks.nodeEngine.status).toBe("failed");
    expect(report.checks.forbiddenDeepImports.status).toBe("failed");
    expect(report.checks.forbiddenDeepImports.violations).toEqual([
      { file: "src/bad.ts", line: 1, specifier: "@openlup/core/src/subscription/index.ts" },
      { file: "src/bad.ts", line: 2, specifier: "@openlup/platform/dist/shipping/index.js" },
    ]);
  });

  it("enforces full major.minor.patch Node.js floors declared by installed packages", () => {
    const root = createAppFixture({
      coreVersion: "1.4.0",
      outboxVersion: "1.4.0",
      platformVersion: "1.4.0",
      nodeEngine: ">=24.22.1",
    });

    for (const blockedVersion of ["24.21.0", "24.22.0", "24.22.1-rc.1"]) {
      const report = runDoctor({ root, nodeVersion: blockedVersion });
      expect(report.verdict).toBe("blocked");
      expect(report.checks.nodeEngine.status).toBe("failed");
      expect(report.checks.nodeEngine.required).toBe(">=24.22.1");
      expect(report.checks.nodeEngine.issue).toContain(">=24.22.1");
    }

    for (const readyVersion of ["24.22.1", "24.22.1+build.1", "24.24.0"]) {
      const report = runDoctor({ root, nodeVersion: readyVersion });
      expect(report.verdict).toBe("ready");
      expect(report.checks.nodeEngine.status).toBe("passed");
      expect(report.checks.nodeEngine.required).toBe(">=24.22.1");
      expect(report.checks.nodeEngine.issue).toBeUndefined();
    }
  });
});

describe("idempotent syncAgentsMd", () => {
  it("creates, updates, preserves private adopter rules verbatim, and is idempotent", () => {
    const root = createAppFixture();

    // 1. Check when missing -> drift without writing
    const missingCheck = syncAgentsMd({ root, check: true });
    expect(missingCheck).toEqual({ formatVersion: 1, path: "AGENTS.md", status: "drift", action: "create", changed: true });

    // 2. Create
    const created = syncAgentsMd({ root });
    expect(created).toEqual({ formatVersion: 1, path: "AGENTS.md", status: "updated", action: "create", changed: true });
    const content = readFileSync(join(root, "AGENTS.md"), "utf8");
    expect(content).toContain(AGENTS_RULES_BEGIN);
    expect(content).toContain(AGENTS_RULES_END);
    expect(content).toContain("openlup-context impact");
    expect(content).toContain("openlup-context doctor");
    expect(content).toContain("skills/openlup-upgrade/SKILL.md");

    // 3. Idempotent rerun
    expect(syncAgentsMd({ root })).toEqual({ formatVersion: 1, path: "AGENTS.md", status: "up_to_date", action: "none", changed: false });
    expect(syncAgentsMd({ root, check: true })).toEqual({ formatVersion: 1, path: "AGENTS.md", status: "up_to_date", action: "none", changed: false });

    // 4. Preserve private adopter rules before & after markers when updating stale block
    const customBefore = "# Private Store Guide\n\nCustom header rule.\n\n";
    const customAfter = "\n\n## Private checkout policies\nNever alter private policy X.\n";
    writeFileSync(join(root, "AGENTS.md"), `${customBefore}${AGENTS_RULES_BEGIN}\noutdated block\n${AGENTS_RULES_END}${customAfter}`);

    expect(syncAgentsMd({ root, check: true })).toEqual({ formatVersion: 1, path: "AGENTS.md", status: "drift", action: "update", changed: true });
    expect(syncAgentsMd({ root })).toEqual({ formatVersion: 1, path: "AGENTS.md", status: "updated", action: "update", changed: true });
    const updated = readFileSync(join(root, "AGENTS.md"), "utf8");
    expect(updated.startsWith(customBefore)).toBe(true);
    expect(updated.endsWith(customAfter)).toBe(true);
    expect(updated).not.toContain("outdated block");
    expect(updated).toContain("skills/openlup-upgrade/SKILL.md");

    // 5. Append to AGENTS.md without markers
    const plain = "# Custom Only\n\nPrivate notes.\n";
    writeFileSync(join(root, "AGENTS.md"), plain);
    expect(syncAgentsMd({ root })).toEqual({ formatVersion: 1, path: "AGENTS.md", status: "updated", action: "append", changed: true });
    const appended = readFileSync(join(root, "AGENTS.md"), "utf8");
    expect(appended.startsWith(plain)).toBe(true);
    expect(appended).toContain(AGENTS_RULES_BEGIN);

    // 6. Refuse malformed markers without modifying file
    const broken = `${AGENTS_RULES_BEGIN}\nmissing end marker\n`;
    writeFileSync(join(root, "AGENTS.md"), broken);
    expect(() => syncAgentsMd({ root })).toThrow(/Malformed openlup-agent-rules markers/);
    expect(readFileSync(join(root, "AGENTS.md"), "utf8")).toBe(broken);
  });

  it("matches docs/platform/adopter-kit/AGENTS.template.md byte-for-byte with zero drift", async () => {
    const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));
    const rulesRe = /<!-- BEGIN:openlup-agent-rules -->[\s\S]*?<!-- END:openlup-agent-rules -->/u;
    const templatePath = join(repoRoot, "docs/platform/adopter-kit/AGENTS.template.md");
    const templateBytes = readFileSync(templatePath, "utf8");
    const root = createAppFixture();
    writeFileSync(join(root, "AGENTS.md"), templateBytes, "utf8");

    expect(syncAgentsMd({ root, check: true })).toEqual({
      formatVersion: 1,
      path: "AGENTS.md",
      status: "up_to_date",
      action: "none",
      changed: false,
    });
    expect(readFileSync(join(root, "AGENTS.md"), "utf8")).toBe(templateBytes);

    const managedBlock = templateBytes.match(rulesRe)?.[0];
    expect(managedBlock).toBeTruthy();

    const starterBlock = readFileSync(join(repoRoot, "examples/neutral-store/AGENTS.template.md"), "utf8").match(rulesRe)?.[0];
    expect(starterBlock).toBe(managedBlock);

    const skeletonUrl = new URL("../../../examples/neutral-store/skeleton-extract.mjs", import.meta.url).href;
    const { projectToSkeletonSnapshot } = await import(skeletonUrl) as {
      projectToSkeletonSnapshot(input: { version: string; files: Record<string, string>; regions: Record<string, string> }): {
        regions?: Record<string, string>;
      };
    };
    const skeletonBlock = projectToSkeletonSnapshot({ version: "1.0.0", files: {}, regions: {} }).regions?.["AGENTS.md"];
    expect(skeletonBlock).toBe(managedBlock);

    const coreLinks = [...managedBlock!.matchAll(/node_modules\/@openlup\/core\/([^`"\s)#]+)/gu)].map((match) => match[1]!);
    expect(coreLinks).toEqual(expect.arrayContaining([
      "docs/guide/README.md",
      "docs/guide/start/goal-to-command-map.md",
      "skills/openlup-configure-store/SKILL.md",
      "skills/openlup-upgrade/SKILL.md",
    ]));
    for (const relPath of coreLinks) {
      expect(existsSync(join(repoRoot, "packages/core", relPath)), relPath).toBe(true);
    }
  });

  it("refuses symlinked AGENTS.md targets (existing or dangling) without reading or writing through them", () => {
    const root = createAppFixture();
    const outsideDir = mkdtempSync(join(tmpdir(), "openlup-agents-outside-"));
    roots.push(outsideDir);

    // Symlink to an existing file outside root
    const existingOutside = join(outsideDir, "secret.md");
    writeFileSync(existingOutside, "do not overwrite\n", "utf8");
    symlinkSync(existingOutside, join(root, "AGENTS.md"));
    expect(() => syncAgentsMd({ root, check: true })).toThrow(/symbolic link/i);
    expect(() => syncAgentsMd({ root })).toThrow(/symbolic link/i);
    expect(readFileSync(existingOutside, "utf8")).toBe("do not overwrite\n");

    // Dangling symlink pointing outside root
    rmSync(join(root, "AGENTS.md"));
    const danglingOutside = join(outsideDir, "should-not-be-created.md");
    symlinkSync(danglingOutside, join(root, "AGENTS.md"));
    expect(() => syncAgentsMd({ root, check: true })).toThrow(/symbolic link/i);
    expect(() => syncAgentsMd({ root })).toThrow(/symbolic link/i);
    expect(existsSync(danglingOutside)).toBe(false);
  });
});

describe("adopter workflow templates hardening", () => {
  const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));

  it("release-watcher template sets GH_REPO, passes --repo and --search in:body, and stays zero-RCE", () => {
    const template = readFileSync(join(repoRoot, "docs/platform/adopter-kit/openlup-release-watcher-issue.template.yml"), "utf8");
    expect(template).toContain("GH_REPO: ${{ github.repository }}");
    expect(template).toContain('"issue", "list", "--repo", repo, "--state", "all", "--search", searchQuery');
    expect(template).toContain('`"${marker}" in:body`');
    expect(template).toContain('"issue", "edit", String(match.number), "--repo", repo');
    expect(template).toContain('"issue", "create", "--repo", repo');
    const nonCommentLines = template
      .split("\n")
      .filter((line) => !/^\s*#/u.test(line))
      .join("\n");
    expect(nonCommentLines).not.toContain("actions/checkout");
    expect(nonCommentLines).not.toContain("npm install");
    expect(nonCommentLines).not.toContain("npm ci");
  });

  it("post-merge opt-in template pins action SHAs to published-tree-ci.yml, uses persist-credentials:false + fetch-depth:0, and validates SemVer upgrades", () => {
    const ci = readFileSync(join(repoRoot, ".github/workflows/published-tree-ci.yml"), "utf8");
    const checkoutSha = /actions\/checkout@[0-9a-f]{40}/u.exec(ci)?.[0];
    const setupNodeSha = /actions\/setup-node@[0-9a-f]{40}/u.exec(ci)?.[0];
    expect(checkoutSha).toBeTruthy();
    expect(setupNodeSha).toBeTruthy();

    const template = readFileSync(join(repoRoot, "docs/platform/adopter-kit/openlup-post-merge-optin-issue.template.yml"), "utf8");
    expect(template).toContain(`uses: ${checkoutSha}`);
    expect(template).toContain(`uses: ${setupNodeSha}`);
    expect(template).toContain("persist-credentials: false");
    expect(template).toContain("fetch-depth: 0");
    expect(template).toContain("GH_REPO: ${{ github.repository }}");
    expect(template).toContain('"issue", "list", "--repo", repo, "--state", "open", "--search", searchQuery');
    expect(template).toContain('"issue", "edit", String(existing.number), "--repo", repo');
    expect(template).toContain('"issue", "create", "--repo", repo');

    // Extract and run the inline delta-detection ESM script against a real multi-commit git repo
    const deltaMatch = /Detect @openlup\/core version change[\s\S]*?node --input-type=module - <<'EOF'\n([\s\S]*?)\n\s+EOF/u.exec(template);
    expect(deltaMatch?.[1]).toBeTruthy();
    const deltaScript = deltaMatch![1]!.replace(/^ {10}/gmu, "");

    const gitDir = mkdtempSync(join(tmpdir(), "openlup-post-merge-delta-"));
    roots.push(gitDir);
    const git = (args: string[]) => execFileSync("git", args, {
      cwd: gitDir,
      encoding: "utf8",
      env: { ...runtimeEnv, GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "test@example.com", GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "test@example.com" },
    }).trim();

    git(["init", "-b", "main"]);
    const commitLock = (version: string) => {
      writeFileSync(join(gitDir, "package-lock.json"), JSON.stringify({
        packages: { "node_modules/@openlup/core": { version } },
      }));
      git(["add", "package-lock.json"]);
      git(["commit", "-m", `set ${version}`]);
      return git(["rev-parse", "HEAD"]);
    };

    const runDelta = (beforeSha: string) => {
      const outPath = join(gitDir, "github-output.txt");
      writeFileSync(outPath, "", "utf8");
      const res = spawnSync(process.execPath, ["--input-type=module", "-"], {
        cwd: gitDir,
        input: deltaScript,
        encoding: "utf8",
        env: { ...runtimeEnv, GITHUB_OUTPUT: outPath, BEFORE_SHA: beforeSha },
      });
      expect(res.status, res.stderr).toBe(0);
      return Object.fromEntries(
        readFileSync(outPath, "utf8").trim().split("\n").map((line) => {
          const eq = line.indexOf("=");
          return [line.slice(0, eq), line.slice(eq + 1)];
        }),
      );
    };

    const sha120 = commitLock("1.2.0");
    commitLock("1.3.0");
    const sha140 = commitLock("1.4.0");
    // Multi-commit upgrade push (2 commits ahead of BEFORE_SHA)
    expect(runDelta(sha120)).toEqual({ changed: "true", from: "1.2.0", to: "1.4.0" });

    // Downgrade/revert must skip cleanly (changed=false)
    commitLock("1.3.0");
    expect(runDelta(sha140)).toEqual({ changed: "false", from: "", to: "" });

    // Prerelease numeric ordering (rc.2 -> rc.10) is an upgrade
    const shaRc2 = commitLock("1.5.0-rc.2");
    commitLock("1.5.0-rc.10");
    expect(runDelta(shaRc2)).toEqual({ changed: "true", from: "1.5.0-rc.2", to: "1.5.0-rc.10" });

    // Non-SemVer value in lockfile skips cleanly
    const shaGood = commitLock("1.5.0");
    commitLock("not-semver");
    expect(runDelta(shaGood)).toEqual({ changed: "false", from: "", to: "" });
  });
});

describe("CLI and MCP integration", () => {
  it("runs impact, doctor, and agents-sync through openlup-context CLI", () => {
    const root = createAppFixture({ coreVersion: "1.4.0", platformVersion: "1.4.0", releaseIndex: multiHopIndex });
    writeAppFile(root, "src/barrel.ts", 'export * from "@openlup/core/subscription";\n');
    const cli = fileURLToPath(new URL("../src/openlup-context.js", import.meta.url));

    const impactRes = spawnSync(process.execPath, [cli, "impact", "--from", "1.3.0", "--exclude-starter", "--format", "json"], { cwd: root, encoding: "utf8" });
    expect(impactRes.status, impactRes.stderr).toBe(0);
    const impactJson = JSON.parse(impactRes.stdout);
    expect(impactJson.formatVersion).toBe(1);
    expect(impactJson.wildcardReexports).toEqual([{ file: "src/barrel.ts", line: 1, subpath: "@openlup/core/subscription" }]);

    const doctorRes = spawnSync(process.execPath, [cli, "doctor", "--json", "--receipt", "receipt.json"], { cwd: root, encoding: "utf8" });
    expect(doctorRes.status, doctorRes.stderr).toBe(0);
    expect(JSON.parse(doctorRes.stdout).verdict).toBe("ready");

    const syncCheckBefore = spawnSync(process.execPath, [cli, "agents-sync", "--check", "--json"], { cwd: root, encoding: "utf8" });
    expect(syncCheckBefore.status).toBe(1);
    expect(JSON.parse(syncCheckBefore.stdout).status).toBe("drift");

    const syncApply = spawnSync(process.execPath, [cli, "agents-sync", "--json"], { cwd: root, encoding: "utf8" });
    expect(syncApply.status, syncApply.stderr).toBe(0);

    const syncCheckAfter = spawnSync(process.execPath, [cli, "agents-sync", "--check", "--json"], { cwd: root, encoding: "utf8" });
    expect(syncCheckAfter.status, syncCheckAfter.stderr).toBe(0);
    expect(JSON.parse(syncCheckAfter.stdout).status).toBe("up_to_date");
  });

  it("exposes impact_openlup_upgrade through the MCP server and rejects invalid params", async () => {
    const root = createAppFixture({ coreVersion: "1.4.0", releaseIndex: multiHopIndex });
    writeAppFile(root, "src/index.ts", 'import { RenewalCyclePolicy } from "@openlup/core/subscription";\n');

    let stdout = "";
    const output = new Writable({
      write(chunk, _encoding, callback) { stdout += chunk.toString(); callback(); },
    });
    const requests = [
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "impact_openlup_upgrade", arguments: { from: "1.3.0", excludeStarter: true } } },
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "impact_openlup_upgrade", arguments: { from: "1.3.0", rail: "invalid" } } },
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "impact_openlup_upgrade", arguments: {} } },
    ];
    await runMcp(root, Readable.from(requests.map((m) => `${JSON.stringify(m)}\n`)), output);
    const replies = stdout.trim().split("\n").map((line) => JSON.parse(line));

    expect(replies[0].result.isError).toBeUndefined();
    expect(replies[0].result.structuredContent.formatVersion).toBe(1);
    expect(replies[0].result.structuredContent.hops).toEqual(["1.4.0"]);
    expect(replies[0].result.structuredContent.actionRequiredOnYourImports).toEqual(
      expect.arrayContaining([expect.objectContaining({ symbol: "RenewalCyclePolicy", kind: "symbol_deprecated" })]),
    );
    expect(replies[0].result.content[0].text).toContain("# OpenLup Upgrade Impact (1.3.0 -> 1.4.0)");

    expect(replies[1]).toMatchObject({ id: 2, error: { code: -32602 } });
    expect(replies[2]).toMatchObject({ id: 3, error: { code: -32602 } });
  });

  it("lexes TSX closing tags, JSX apostrophes, and semicolon-free object import keys without losing imports", () => {
    const tsxClosing = extractImportsFromSource(
      "src/Footer.tsx",
      [
        'export const Footer = () => <footer>OpenLup</footer>',
        'export * from "@openlup/core/subscription"',
        'import { x } from "@openlup/core/src/internal"',
      ].join("\n"),
    );
    expect(tsxClosing.wildcardReexports).toEqual([
      { file: "src/Footer.tsx", line: 2, subpath: "@openlup/core/subscription" },
    ]);
    expect(tsxClosing.deepImports).toEqual([
      { file: "src/Footer.tsx", line: 3, specifier: "@openlup/core/src/internal" },
    ]);

    const tsxDynamic = extractImportsFromSource(
      "src/Page.tsx",
      'export function Page() { return <div><span>Hello</span><button onClick={() => import("@openlup/core/subscription")}>Go</button></div>; }\n',
    );
    expect(tsxDynamic.imports).toEqual([
      { file: "src/Page.tsx", line: 1, subpath: "@openlup/core/subscription", kind: "dynamic", symbols: [] },
    ]);

    const jsxApostrophe = extractImportsFromSource(
      "src/Copy.tsx",
      [
        "export const Copy = () => <p>It's ok</p>",
        'export * from "@openlup/core/pricing"',
      ].join("\n"),
    );
    expect(jsxApostrophe.wildcardReexports).toEqual([
      { file: "src/Copy.tsx", line: 2, subpath: "@openlup/core/pricing" },
    ]);

    const objectKey = extractImportsFromSource(
      "src/config.ts",
      [
        "const cfg = {",
        "  import: true,",
        "}",
        'import { evaluatePromos } from "@openlup/core/promo"',
      ].join("\n"),
    );
    expect(objectKey.imports).toEqual([
      { file: "src/config.ts", line: 4, subpath: "@openlup/core/promo", kind: "named", symbols: ["evaluatePromos"] },
    ]);

    const postMergeWorkflow = readFileSync(
      join(dirname(fileURLToPath(import.meta.url)), "../../../docs/platform/adopter-kit/openlup-post-merge-optin-issue.template.yml"),
      "utf8",
    );
    expect(postMergeWorkflow).toContain("maxBuffer: 64 * 1024 * 1024");
    expect(postMergeWorkflow).toContain("report.sqlAndSettingsDelta.settingsDelta.removed.length > 0");
  });
});
