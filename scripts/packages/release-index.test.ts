import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  RELEASE_INDEX_MAX_RELEASES,
  RELEASE_INDEX_PATH,
  buildReleaseIndexEntry,
  deriveReleaseIndexEntry,
  formatReleaseIndex,
  parseReleaseIndex,
  updateReleaseIndex,
  type ReleaseIndexEntry,
} from "./release-index.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function gitFixture() {
  const root = mkdtempSync(join(tmpdir(), "release-index-"));
  roots.push(root);
  const write = (path: string, contents: string) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), contents);
  };
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args], {
      cwd: root,
      encoding: "utf8",
    }).trim();
  const commit = (message: string) => {
    git("add", ".");
    git("commit", "-qm", message);
  };

  write("packages/core/package.json", JSON.stringify({ name: "@openlup/core", version: "1.4.0" }));
  write("packages/core/release-gates.json", JSON.stringify({
    packageSurface: { "./pricing": { snapshot: "api/pricing.api.md" } },
  }));
  write("packages/core/api/pricing.api.md", [
    "## dist/pricing/index.d.ts",
    "",
    "```ts",
    'export { calcPrice } from "./calc.js";',
    "export declare function legacyHelper(): void;",
    "```",
    "",
  ].join("\n"));
  write("packages/platform/settings-catalog.json", JSON.stringify({
    schemaVersion: 1,
    entries: [
      { key: "keep.unchanged", value: 1 },
      { key: "update.me", value: 1 },
      { key: "remove.me", value: 1 },
    ],
  }));
  git("init", "-q");
  commit("base 1.4.0");
  git("tag", "openlup-core-v1.4.0");
  return { root, write, git, commit };
}

describe("release-index", () => {
  it("derives subpaths, symbols, deprecations, SQL migrations, settings delta, and starter counts from git and fragments", () => {
    const f = gitFixture();
    f.write("packages/core/release-gates.json", JSON.stringify({
      packageSurface: {
        "./pricing": { snapshot: "api/pricing.api.md" },
        "./analytics": { snapshot: "api/analytics.api.md" },
      },
    }));
    f.write("packages/core/api/pricing.api.md", [
      "## dist/pricing/index.d.ts",
      "",
      "```ts",
      'export { calcPrice, calcTax } from "./calc.js";',
      "/** @deprecated Use modernHelper instead. */",
      "export declare function legacyHelper(): void;",
      "```",
      "",
    ].join("\n"));
    f.write("packages/core/api/analytics.api.md", [
      "## dist/analytics/index.d.ts",
      "",
      "```ts",
      "export declare const trackEvent: () => void;",
      "```",
      "",
    ].join("\n"));
    f.write("db/platform/migrations/20990101000000_new_table.sql", "SELECT 1;\n");
    f.write("packages/outbox/sql/0003_outbox_extra.sql", "SELECT 2;\n");
    f.write("packages/platform/settings-catalog.json", JSON.stringify({
      schemaVersion: 1,
      entries: [
        { key: "keep.unchanged", value: 1 },
        { key: "update.me", value: 2 },
        { key: "add.me", value: 3 },
      ],
    }));
    f.commit("changes for 1.5.0");

    const entry = deriveReleaseIndexEntry({
      root: f.root,
      version: "1.5.0",
      previousVersion: "1.4.0",
      since: "openlup-core-v1.4.0",
      fragments: [
        { path: "packages/core/changes/add-analytics.md", contents: "---\nkind: feature\n---\n\n- Add analytics subpath.\n" },
        { path: "packages/core/changes/starter-checkout.md", contents: "- Starter checkout update.\n" },
        { path: "packages/platform/changes/custom.md", contents: "---\naudience: starter\n---\n\n- Another starter note.\n" },
      ],
    });

    expect(entry).toEqual({
      version: "1.5.0",
      previousVersion: "1.4.0",
      actionRequired: true,
      subpathsAdded: ["@openlup/core/analytics"],
      symbolsAdded: ["calcTax", "trackEvent"],
      symbolsDeprecated: ["legacyHelper"],
      sqlAdded: [
        "db/platform/migrations/20990101000000_new_table.sql",
        "packages/outbox/sql/0003_outbox_extra.sql",
      ],
      settingsDelta: {
        added: ["add.me"],
        removed: ["remove.me"],
        changed: ["update.me"],
      },
      starterEntriesCount: 2,
      changes: [
        { kind: "feature", audience: "npm", summary: "Add analytics subpath." },
      ],
    });
  });

  it("populates compact changes[] with extracted subpaths that feed freeFixesOnYourImports in upgrade-impact", () => {
    const f = gitFixture();

    const entry = deriveReleaseIndexEntry({
      root: f.root,
      version: "1.5.0",
      previousVersion: "1.4.0",
      since: "openlup-core-v1.4.0",
      fragments: [
        {
          path: "packages/platform/changes/catalog-reads-batching.md",
          contents: [
            "---",
            "kind: fix",
            "---",
            "",
            "- `@openlup/platform/catalog` batches history and draft list queries into constant-count queries per page.",
            "",
            "Migration: No action required; no public API or schema changes.",
            "",
          ].join("\n"),
        },
        {
          path: "packages/platform/changes/renewal-template-check.md",
          contents: [
            "---",
            "kind: action_required",
            "---",
            "",
            "### Verify renewal template version on claim",
            "",
            "Validates snapshot versions in `@openlup/platform/subscriptions` before billing.",
            "",
            "Migration: Pause renewal builds and apply the forward migration shipped with `@openlup/core` before resuming.",
            "",
          ].join("\n"),
        },
        {
          path: "packages/core/changes/starter-route-stub.md",
          contents: [
            "---",
            "kind: fix",
            "audience: starter",
            "---",
            "",
            "Keep starter route stubs active across requests.",
            "",
          ].join("\n"),
        },
      ],
    });

    expect(entry.starterEntriesCount).toBe(1);
    expect(entry.changes).toEqual([
      {
        kind: "action_required",
        audience: "npm",
        subpath: "@openlup/platform/subscriptions",
        summary: "Verify renewal template version on claim",
        migration: "Pause renewal builds and apply the forward migration shipped with `@openlup/core` before resuming.",
      },
      {
        kind: "fix",
        audience: "npm",
        subpath: "@openlup/platform/catalog",
        summary: "`@openlup/platform/catalog` batches history and draft list queries into constant-count queries per page.",
      },
    ]);

    // Round-trip through release-index JSON and verify upgrade-impact matches freeFixesOnYourImports, actionRequiredOnYourImports, and counts starter entries exactly once.
    const index = updateReleaseIndex(undefined, entry);
    const serialized = formatReleaseIndex(index);
    expect(parseReleaseIndex(serialized)).toEqual(index);

    const appRoot = mkdtempSync(join(tmpdir(), "release-index-impact-"));
    roots.push(appRoot);
    const manifestPath = join(appRoot, "release-index.json");
    writeFileSync(manifestPath, serialized);
    mkdirSync(join(appRoot, "src"), { recursive: true });
    writeFileSync(join(appRoot, "src/catalog.ts"), 'import { readCatalog } from "@openlup/platform/catalog";\nexport { readCatalog };\n');
    writeFileSync(join(appRoot, "src/renewals.ts"), 'import { claimRenewal } from "@openlup/platform/subscriptions";\nexport { claimRenewal };\n');

    const cli = resolve("packages/core/src/openlup-context.js");
    const res = spawnSync(
      process.execPath,
      [cli, "impact", "--from", "1.4.0", "--to", "1.5.0", "--manifest", manifestPath, "--exclude-starter", "--format", "json"],
      { cwd: appRoot, encoding: "utf8" },
    );
    expect(res.status, res.stderr).toBe(0);
    const report = JSON.parse(res.stdout) as {
      hiddenStarterEntriesCount: number;
      freeFixesOnYourImports: unknown[];
      actionRequiredOnYourImports: unknown[];
    };
    expect(report.hiddenStarterEntriesCount).toBe(1);
    expect(report.freeFixesOnYourImports).toEqual([
      expect.objectContaining({
        version: "1.5.0",
        subpath: "@openlup/platform/catalog",
        matchedFiles: ["src/catalog.ts"],
        summary: "`@openlup/platform/catalog` batches history and draft list queries into constant-count queries per page.",
      }),
    ]);
    expect(report.actionRequiredOnYourImports).toEqual([
      expect.objectContaining({
        version: "1.5.0",
        file: "src/renewals.ts",
        subpath: "@openlup/platform/subscriptions",
        kind: "action_required",
        summary: "Verify renewal template version on claim",
      }),
    ]);
  });

  it("sets actionRequired false for pure additive feature/deprecation releases without SQL or removals", () => {
    const entry = buildReleaseIndexEntry({
      version: "1.5.0",
      previousVersion: "1.4.0",
      fragments: [
        { path: "packages/core/changes/feat.md", contents: "---\nkind: feature\n---\n- Feature.\n" },
        { path: "packages/core/changes/dep.md", contents: "---\nkind: deprecation\n---\n- Deprecation.\n" },
      ],
      apiSummary: {
        subpathsAdded: [],
        subpathsRemoved: [],
        symbolsAdded: ["newHelper"],
        symbolsRemoved: [],
        symbolsDeprecated: ["oldHelper"],
      },
      sqlAdded: [],
      settingsDelta: { added: [], removed: [], changed: [] },
    });
    expect(entry.actionRequired).toBe(false);
    expect(entry.starterEntriesCount).toBe(0);
  });

  it("caps stored releases to the last 10 entries, replaces duplicate versions, and round-trips JSON", () => {
    const makeEntry = (minor: number): ReleaseIndexEntry => ({
      version: `1.${minor}.0`,
      previousVersion: minor > 0 ? `1.${minor - 1}.0` : null,
      actionRequired: false,
      subpathsAdded: [],
      symbolsAdded: [],
      symbolsDeprecated: [],
      sqlAdded: [],
      settingsDelta: { added: [], removed: [], changed: [] },
      starterEntriesCount: 0,
    });

    let index = updateReleaseIndex(undefined, makeEntry(0));
    for (let minor = 1; minor <= 12; minor++) {
      index = updateReleaseIndex(index, makeEntry(minor));
    }
    expect(index.currentVersion).toBe("1.12.0");
    expect(index.releases).toHaveLength(RELEASE_INDEX_MAX_RELEASES);
    expect(index.releases.map((row) => row.version)).toEqual([
      "1.12.0", "1.11.0", "1.10.0", "1.9.0", "1.8.0", "1.7.0", "1.6.0", "1.5.0", "1.4.0", "1.3.0",
    ]);

    const updatedSame = updateReleaseIndex(index, { ...makeEntry(12), actionRequired: true });
    expect(updatedSame.releases).toHaveLength(RELEASE_INDEX_MAX_RELEASES);
    expect(updatedSame.releases[0]?.actionRequired).toBe(true);

    const parsed = parseReleaseIndex(formatReleaseIndex(updatedSame));
    expect(parsed).toEqual(updatedSame);
  });

  it("ships a valid rolling release history at packages/core/meta/release-index.json", () => {
    const source = readFileSync(resolve(RELEASE_INDEX_PATH), "utf8");
    const index = parseReleaseIndex(source);
    const coreVersion = (JSON.parse(readFileSync(resolve("packages/core/package.json"), "utf8")) as { version: string }).version;
    expect(index.schemaVersion).toBe(1);
    expect(index.currentVersion).toBe(coreVersion);
    expect(index.releases.length).toBeGreaterThan(0);
    expect(index.releases.length).toBeLessThanOrEqual(RELEASE_INDEX_MAX_RELEASES);
    expect(index.releases[0]?.version).toBe(coreVersion);
    const versions = index.releases.map((row) => row.version);
    expect(new Set(versions).size).toBe(versions.length);
    for (let i = 0; i < index.releases.length; i += 1) {
      const entry = index.releases[i]!;
      expect(entry.previousVersion.length).toBeGreaterThan(0);
      expect(entry.starterEntriesCount).toBeGreaterThanOrEqual(0);
      if (i + 1 < index.releases.length) {
        expect(entry.previousVersion).toBe(index.releases[i + 1]!.version);
      }
    }
  });

  it("extracts non-empty migration metadata from standalone Migration: paragraphs including current platform fragments", () => {
    const f = gitFixture();
    const fragmentNames = [
      "job-ledger-prune-and-runtime-identity.md",
      "store-jobs-composition-and-publish-gate.md",
      "domain-store-jobs-and-reference-proof.md",
      "jobs-catalogue-and-cli.md",
      "checkout-goal.md",
    ];
    const onDisk = fragmentNames
      .map((name) => ({ name, path: `packages/platform/changes/${name}` }))
      .filter(({ path }) => existsSync(resolve(path)))
      .map(({ name, path }) => ({ name, path, contents: readFileSync(resolve(path), "utf8") }));

    const representative = [
      {
        path: "packages/platform/changes/rep-ledger.md",
        contents: "- Add `@openlup/platform/job-ledger` prune.\n\nMigration: Apply 20261207140008, 20261207140009, and 20261207140010.\n",
      },
      {
        path: "packages/platform/changes/rep-checkout.md",
        contents: "---\nkind: feature\naudience: npm\n---\n- Add `@openlup/platform/lifecycle` goal.\n\nMigration: Apply 20261207140011_checkout_purchase_selection.sql first.\n",
      },
    ];
    const inputs = onDisk.length > 0 ? onDisk.map(({ path, contents }) => ({ path, contents })) : representative;
    const entry = deriveReleaseIndexEntry({
      root: f.root,
      version: "1.14.0",
      previousVersion: "1.4.0",
      since: "openlup-core-v1.4.0",
      fragments: inputs,
    });
    expect(entry.changes?.length).toBeGreaterThan(0);
    if (onDisk.length === fragmentNames.length) {
      const migrations = (entry.changes ?? []).map((change) => change.migration).filter(Boolean);
      expect(migrations.length).toBeGreaterThanOrEqual(fragmentNames.length);
      expect(migrations.some((m) => m?.includes("20261207140008") && m?.includes("20261207140009") && m?.includes("20261207140010"))).toBe(true);
      expect(migrations.some((m) => m?.includes("20261207140011_checkout_purchase_selection.sql"))).toBe(true);
    } else {
      expect(entry.changes?.every((change) => typeof change.migration === "string" && change.migration.length > 0)).toBe(true);
    }
  });
});
