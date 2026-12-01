import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  ADMIN_BASELINE_FILE,
  REVISED_ADMIN_ACQUISITION_FILE,
  REVISED_ADMIN_ACTOR_FILE,
  REVISED_ADMIN_IMPORT_FILE,
  REVISED_ADMIN_RUNTIME_FILE,
  evaluatePlatformMigrationManifest,
  evaluatePlatformMigrationManifestHistory,
  evaluatePlatformMigrationManifestMetadata,
  evaluateSelectedPlatformMigrationManifest,
  isQualifiedPlatformMigrationPath,
  QUALIFIED_ACQUISITION_FILE,
  QUALIFIED_ACTOR_FILE,
  QUALIFIED_BASELINE_FILE,
  QUALIFIED_IMPORT_FILE,
  QUALIFIED_RUNTIME_FILE,
  QUALIFIED_RUNTIME_COMPLETION_FILE,
  QUALIFIED_OWNER_PATH_FILE,
  QUALIFIED_LOCK_AND_CONFLICT_COMPLETION_FILE,
  readPlatformMigrations,
  selectPlatformMigrationManifest,
  sha256,
  type PlatformMigrationManifest,
  type PlatformMigrationPlan,
} from "./platform-migration-manifest.js";
import { UNPUBLISHED_POST_1_4_MIGRATION_REMOVAL_ALLOWLIST } from "./migrations/types.ts";

const raw = JSON.parse(readFileSync("config/platform-migration-manifest.json", "utf8")) as PlatformMigrationManifest;
const current = raw;
const publicationAuthorityFile = "db/platform/migrations/q2_20261123192500_catalog_publication_authority.sql";

it("keeps the managed purchase rail legacy-only", () => {
  const managed = "supabase/migrations";
  const sql = readdirSync(managed).filter(file => file.endsWith(".sql"))
    .map(file => readFileSync(`${managed}/${file}`, "utf8")).join("\n");
  expect(sql, "the managed chain now has governed catalogue facts: add managed purchase admission closure before enabling them")
    .not.toMatch(/\b(?:catalog_sku_revisions|catalog_publication_heads)\b/iu);
});
// Structural generation-introduction fixtures stop at their named issued tails;
// the live shared suffix is exercised separately below.
const historical = structuredClone(raw);
if (historical.schemaVersion !== 3) throw new Error("historical fixture requires all three generations");
for (const [plan, tail] of [
  [historical, "db/platform/migrations/20261026120000_account_support_operator_authority.sql"],
  [historical.qualified, QUALIFIED_OWNER_PATH_FILE],
  [historical.qualifiedAdmin, QUALIFIED_RUNTIME_COMPLETION_FILE],
] as const) {
  const index = plan.forward.findIndex(({ file }) => file === tail);
  if (index < 0) throw new Error(`historical fixture tail missing: ${tail}`);
  plan.forward = plan.forward.slice(0, index + 1);
}
// Preserve the inventories belonging to those issued prefixes, independently of
// the current full-plan measurements.
historical.objectInventorySha256 = "cfe3a8b4fa6216f61b1cdd5f004cb0f7a967bc01d9e18ddacb2efee74742d3b3";
historical.qualified.objectInventorySha256 = {
  bootstrapMigrator: { withRestore: "c4f6bb9daa5882877149a78e13d07594b7e8653c3a3ba39f508477b072548f9b" },
  separateMigrator: { withRestore: "624cc57789e3aaf36d0b61bdad420fc4eb0b63c2a7eb09358e5c18240ec13f82" },
};
historical.qualifiedAdmin.objectInventorySha256 = {
  installerManaged: "c94d71fd28d5571cda30307bce4c4b48ebe0a3685c76819d8fa3b3efa8fa9ae7",
  operatorProvisioned: "807ea0c9b303c04c4ad3e9892ab16ee7e89acaea8b7641d1cedd4c79949fab7d",
};
const historicalFiles = new Set([historical, historical.qualified, historical.qualifiedAdmin]
  .flatMap(plan => [plan.baseline.file, ...plan.forward.map(({ file }) => file)]));
const issuedMigrations = readPlatformMigrations(process.cwd()).migrations.filter(({ file }) => historicalFiles.has(file));
const issued = (() => {
  if (raw.schemaVersion !== 3) throw new Error("current qualified source must be schema 3");
  const { qualifiedAdmin: _admin, ...prior } = historical;
  return { ...prior, schemaVersion: 2 as const };
})();
const legacy: PlatformMigrationPlan = { schemaVersion: 1, baseline: historical.baseline, forward: historical.forward, objectInventorySha256: historical.objectInventorySha256 };
const legacyMigrations = issuedMigrations.filter(({ file }) => !isQualifiedPlatformMigrationPath(file));
const inventory = "fixed qualified inventory fixture";

function fixture() {
  const qualifiedFiles = [QUALIFIED_BASELINE_FILE, QUALIFIED_ACTOR_FILE, QUALIFIED_ACQUISITION_FILE, QUALIFIED_RUNTIME_FILE];
  const fresh = qualifiedFiles.map((file, index) => ({ file, content: `-- synthetic canonical source fixture ${index}\nSELECT 1;\n` }));
  const freshEntries = new Map(fresh.map(({ file, content }) => [file, { file, sha256: sha256(content) }]));
  const replacement = new Map([
    ["db/platform/migrations/20260810180001_self_host_actor_auth.sql", QUALIFIED_ACTOR_FILE],
    ["db/platform/migrations/20260816140000_acquisition_case_foundation.sql", QUALIFIED_ACQUISITION_FILE],
  ]);
  const manifest = {
    ...structuredClone(legacy), schemaVersion: 2 as const,
    qualified: {
      baseline: freshEntries.get(QUALIFIED_BASELINE_FILE)!,
      forward: [...legacy.forward.map(entry => replacement.has(entry.file) ? freshEntries.get(replacement.get(entry.file)!)! : { ...entry }), freshEntries.get(QUALIFIED_RUNTIME_FILE)!],
      objectInventorySha256: {
        bootstrapMigrator: { runtimeOnly: sha256(inventory), withRestore: sha256("bootstrap with restore") },
        separateMigrator: { runtimeOnly: sha256("separate without restore"), withRestore: sha256("separate with restore") },
      },
    },
  };
  return { manifest, migrations: [...legacyMigrations, ...fresh], qualifiedFiles };
}

describe("canonical qualified migration selection", () => {
  it("admits a separate 91-unit restricted generation with fixed role-mode inventories", () => {
    const files = [ADMIN_BASELINE_FILE, REVISED_ADMIN_ACTOR_FILE, REVISED_ADMIN_ACQUISITION_FILE,
      REVISED_ADMIN_RUNTIME_FILE, REVISED_ADMIN_IMPORT_FILE];
    const source = files.map((file, index) => ({ file, content: `-- synthetic restricted unit ${index}\nSELECT 1;\n` }));
    const entries = new Map(source.map(({ file, content }) => [file, { file, sha256: sha256(content) }]));
    const replacement = new Map([
      [QUALIFIED_ACTOR_FILE, REVISED_ADMIN_ACTOR_FILE], [QUALIFIED_ACQUISITION_FILE, REVISED_ADMIN_ACQUISITION_FILE],
      [QUALIFIED_RUNTIME_FILE, REVISED_ADMIN_RUNTIME_FILE], [QUALIFIED_IMPORT_FILE, REVISED_ADMIN_IMPORT_FILE],
    ]);
    const admin = {
      baseline: entries.get(ADMIN_BASELINE_FILE)!,
      forward: issued.qualified.forward.filter(entry => entry.file !== QUALIFIED_OWNER_PATH_FILE)
        .map(entry => replacement.has(entry.file) ? entries.get(replacement.get(entry.file)!)! : entry),
      objectInventorySha256: { installerManaged: sha256("fixed managed inventory"), operatorProvisioned: sha256("fixed provisioned inventory") },
    };
    const manifest = { ...issued, schemaVersion: 3 as const, qualifiedAdmin: admin };
    const migrations = [...issuedMigrations.filter(({ file }) => !files.includes(file)), ...source];
    expect(evaluatePlatformMigrationManifest({ manifest, migrations })).toEqual([]);
    expect(evaluatePlatformMigrationManifestHistory(issued, manifest, files)).toEqual([]);
    for (const roleMode of ["installer-managed", "operator-provisioned"] as const) {
      const selected = selectPlatformMigrationManifest(manifest, "qualified-admin", { roleMode });
      expect([selected.baseline, ...selected.forward]).toHaveLength(1 + admin.forward.length);
      expect(selected.forward.at(-1)?.file).toBe(QUALIFIED_RUNTIME_COMPLETION_FILE);
      expect(selected.objectInventorySha256).toBe(admin.objectInventorySha256[roleMode === "installer-managed" ? "installerManaged" : "operatorProvisioned"]);
    }
    const ownerEntry = issued.qualified.forward.find(({ file }) => file === QUALIFIED_OWNER_PATH_FILE)!;
    const withoutOwner = structuredClone(manifest);
    withoutOwner.qualified.forward = withoutOwner.qualified.forward.filter(({ file }) => file !== QUALIFIED_OWNER_PATH_FILE);
    const withOwner = structuredClone(withoutOwner);
    withOwner.qualified.forward.push(ownerEntry);
    const withOwnerMigrations = migrations;
    expect(evaluatePlatformMigrationManifest({ manifest: withOwner, migrations: withOwnerMigrations })).toEqual([]);
    expect(evaluatePlatformMigrationManifestHistory(withoutOwner, withOwner, [ownerEntry.file])).toEqual([]);
    expect(selectPlatformMigrationManifest(withOwner, "qualified-v2", { migrationIsBootstrap: true, hasRestore: true }).forward.at(-1)).toEqual(ownerEntry);
    expect(selectPlatformMigrationManifest(withOwner, "qualified-admin", { roleMode: "installer-managed" }).forward.at(-1)?.file).toBe(QUALIFIED_RUNTIME_COMPLETION_FILE);
    const wrongAdmin = structuredClone(withOwner);
    wrongAdmin.qualifiedAdmin.forward.push(ownerEntry);
    expect(evaluatePlatformMigrationManifest({ manifest: wrongAdmin, migrations: withOwnerMigrations }).length).toBeGreaterThan(0);
    expect(() => selectPlatformMigrationManifest(issued, "qualified-admin", { roleMode: "installer-managed" })).toThrow("exact canonical plan");
    expect(() => selectPlatformMigrationManifest(manifest, "qualified-admin", { roleMode: "installer-managed", hasRestore: true } as never)).toThrow("role-mode binding");
    const missingTail = structuredClone(manifest);
    missingTail.qualifiedAdmin.forward.pop();
    expect(evaluatePlatformMigrationManifest({ manifest: missingTail, migrations })).toEqual(expect.arrayContaining([expect.stringContaining("qualified plan is missing")]));
    const alteredIssued = structuredClone(manifest);
    alteredIssued.qualified.forward[0]!.sha256 = "a".repeat(64);
    expect(evaluatePlatformMigrationManifestHistory(issued, alteredIssued, files)).toEqual(expect.arrayContaining([expect.stringContaining("previous prefix")]));
    const wrongInventory = structuredClone(manifest);
    wrongInventory.qualifiedAdmin.objectInventorySha256.operatorProvisioned = "invalid";
    expect(evaluatePlatformMigrationManifest({ manifest: wrongInventory, migrations })).toEqual(expect.arrayContaining([expect.stringContaining("two exact role-mode")]));
  });
  it("validates the complete union and normalizes either generation without changing shared SQL identities", () => {
    const { manifest, migrations } = fixture();
    expect(evaluatePlatformMigrationManifest({ manifest, migrations })).toEqual([]);
    expect(selectPlatformMigrationManifest(manifest, "legacy")).toEqual(legacy);
    const selected = selectPlatformMigrationManifest(manifest, "qualified-v2", { migrationIsBootstrap: true, hasRestore: false });
    const paths = new Set([selected.baseline.file, ...selected.forward.map(({ file }) => file)]);
    expect(evaluateSelectedPlatformMigrationManifest({ manifest: selected, migrations: migrations.filter(({ file }) => paths.has(file)), objectInventoryPayload: inventory }, "qualified-v2")).toEqual([]);
    expect(selected.baseline.file).toBe(QUALIFIED_BASELINE_FILE);
    for (const migrationIsBootstrap of [true, false]) for (const hasRestore of [true, false]) {
      expect(selectPlatformMigrationManifest(manifest, "qualified-v2", { migrationIsBootstrap, hasRestore }).objectInventorySha256)
        .toBe(manifest.qualified.objectInventorySha256[migrationIsBootstrap ? "bootstrapMigrator" : "separateMigrator"][hasRestore ? "withRestore" : "runtimeOnly"]);
    }
    expect(selected.forward.filter(({ file }) => !isQualifiedPlatformMigrationPath(file))).toEqual(legacy.forward.filter(({ file }) => !file.includes("20260810180001_") && !file.includes("20260816140000_")));
  });

  it("rejects qualified selection from v1 and unrecognized generation data", () => {
    expect(() => selectPlatformMigrationManifest(legacy, "qualified-v2")).toThrow("explicit canonical v2");
    const { manifest, migrations } = fixture();
    expect(() => selectPlatformMigrationManifest(manifest, "qualified-v2")).toThrow("exact declared binding shape");
    expect(evaluatePlatformMigrationManifest({ manifest: { ...manifest, fallback: "legacy" }, migrations })).toEqual([expect.stringContaining("expected exactly")]);
    expect(evaluatePlatformMigrationManifest({ manifest: { ...manifest, qualified: { ...manifest.qualified, roleMode: "automatic" } }, migrations })).toEqual([expect.stringContaining("expected exactly")]);
  });

  it("admits only the two restore-bound shapes when the retained-import unit is present", () => {
    const { manifest, migrations } = fixture();
    const imported = { file: QUALIFIED_IMPORT_FILE, content: "-- synthetic qualified retained-import source\nSELECT 1;\n" };
    const withImport = { ...manifest, qualified: { ...manifest.qualified,
      forward: [...manifest.qualified.forward, { file: imported.file, sha256: sha256(imported.content) }],
      objectInventorySha256: {
        bootstrapMigrator: { withRestore: sha256("bootstrap imported with restore") },
        separateMigrator: { withRestore: sha256("separate imported with restore") },
      },
    } };
    expect(evaluatePlatformMigrationManifest({ manifest: withImport, migrations: [...migrations, imported] })).toEqual([]);
    expect(evaluatePlatformMigrationManifestHistory(manifest, withImport, [QUALIFIED_IMPORT_FILE])).toEqual([]);
    for (const migrationIsBootstrap of [true, false]) {
      expect(selectPlatformMigrationManifest(withImport, "qualified-v2", { migrationIsBootstrap, hasRestore: true }).objectInventorySha256)
        .toBe(withImport.qualified.objectInventorySha256[migrationIsBootstrap ? "bootstrapMigrator" : "separateMigrator"].withRestore);
      expect(() => selectPlatformMigrationManifest(withImport, "qualified-v2", { migrationIsBootstrap, hasRestore: false })).toThrow("explicit restore login binding");
    }
    const unsupported = { ...withImport, qualified: { ...withImport.qualified, objectInventorySha256: {
      ...withImport.qualified.objectInventorySha256,
      bootstrapMigrator: { ...withImport.qualified.objectInventorySha256.bootstrapMigrator, runtimeOnly: sha256(inventory) },
    } } };
    expect(evaluatePlatformMigrationManifest({ manifest: unsupported, migrations: [...migrations, imported] })).toEqual([expect.stringContaining("exact supported binding-shape")]);
  });

  it("refuses corrupt and unmanifested unselected SQL before either generation can be loaded", () => {
    const { manifest, migrations } = fixture();
    const corrupt = migrations.map(entry => entry.file === QUALIFIED_ACTOR_FILE ? { ...entry, content: `${entry.content}SELECT 2;` } : entry);
    expect(evaluatePlatformMigrationManifest({ manifest, migrations: corrupt })).toContain(`platform migration manifest: SHA-256 mismatch for ${QUALIFIED_ACTOR_FILE}`);
    expect(evaluatePlatformMigrationManifest({ manifest, migrations: [...migrations, { file: "db/platform/migrations/q2_unapproved.sql", content: "SELECT 1;" }] })).toContain("platform migration manifest: unmanifested catalog file db/platform/migrations/q2_unapproved.sql");
  });

  it("admits only the exact completion tail after the unchanged restore-bound prefix", () => {
    const previous = structuredClone(issued);
    // Isolate the structural pre-completion fixture after the real tail is introduced.
    previous.qualified.forward = previous.qualified.forward.filter(({ file }) => file !== QUALIFIED_RUNTIME_COMPLETION_FILE && file !== QUALIFIED_OWNER_PATH_FILE);
    const content = readFileSync(`scripts/fixtures/reviewed-m14-qualified/${QUALIFIED_RUNTIME_COMPLETION_FILE}`, "utf8");
    const completion = { file: QUALIFIED_RUNTIME_COMPLETION_FILE, sha256: sha256(content) };
    const completed = structuredClone(previous);
    completed.qualified.forward.push(completion);
    const migrations = [...issuedMigrations.filter(({ file }) =>
      !file.startsWith("db/platform/migrations/qa_") && !file.startsWith("db/platform/migrations/qb_")
      && file !== completion.file && file !== QUALIFIED_OWNER_PATH_FILE),
      { file: completion.file, content }];
    // Structural inputs retain historical hashes; they are not future live inventory evidence.
    expect(evaluatePlatformMigrationManifest({ manifest: completed, migrations })).toEqual([]);
    expect(evaluatePlatformMigrationManifestHistory(previous, completed, [completion.file])).toEqual([]);
    expect(completed.qualified.forward.slice(0, -1)).toEqual(previous.qualified.forward);
    expect(selectPlatformMigrationManifest(completed, "legacy")).toEqual(legacy);
    for (const migrationIsBootstrap of [true, false]) {
      const selected = selectPlatformMigrationManifest(completed, "qualified-v2", { migrationIsBootstrap, hasRestore: true });
      expect(selected.forward.at(-1)).toEqual(completion);
      expect(selected.forward.slice(0, -1)).toEqual(previous.qualified.forward);
      expect(() => selectPlatformMigrationManifest(completed, "qualified-v2", { migrationIsBootstrap, hasRestore: false })).toThrow("explicit restore login binding");
    }
    for (const change of [
      (value: typeof completed) => { value.qualified.forward.splice(value.qualified.forward.length - 2, 0, value.qualified.forward.pop()!); },
      (value: typeof completed) => { value.qualified.forward = value.qualified.forward.filter(({ file }) => file !== QUALIFIED_IMPORT_FILE); },
      (value: typeof completed) => { value.forward.push(completion); },
      (value: typeof completed) => { value.qualified.forward.at(-1)!.file = "db/platform/migrations/q2_20261028100000_other_runtime.sql"; },
    ]) {
      const changed = structuredClone(completed);
      change(changed);
      expect(evaluatePlatformMigrationManifest({ manifest: changed, migrations }).length).toBeGreaterThan(0);
    }
    const reordered = structuredClone(completed);
    [reordered.qualified.forward[0], reordered.qualified.forward[1]] = [reordered.qualified.forward[1]!, reordered.qualified.forward[0]!];
    expect(evaluatePlatformMigrationManifestHistory(previous, reordered, [completion.file])).toContain("qualified migration manifest must preserve the previous prefix");
  });

  it("allows an appended owner path forward only after the issued completion tail", () => {
    const entry = issued.qualified.forward.find(({ file }) => file === QUALIFIED_OWNER_PATH_FILE)!;
    const previous = structuredClone(issued);
    previous.qualified.forward = previous.qualified.forward.filter(({ file }) => file !== QUALIFIED_OWNER_PATH_FILE);
    const next = structuredClone(issued);
    const migrations = issuedMigrations.filter(({ file }) => !file.startsWith("db/platform/migrations/qa_") && !file.startsWith("db/platform/migrations/qb_"));
    expect(evaluatePlatformMigrationManifest({ manifest: next, migrations })).toEqual([]);
    expect(evaluatePlatformMigrationManifestHistory(previous, next, [entry.file])).toEqual([]);
    expect(selectPlatformMigrationManifest(next, "qualified-v2", { migrationIsBootstrap: true, hasRestore: true }).forward.at(-1)).toEqual(entry);
    const early = structuredClone(next);
    const last = early.qualified.forward.length - 1;
    [early.qualified.forward[last], early.qualified.forward[last - 1]] = [early.qualified.forward[last - 1]!, early.qualified.forward[last]!];
    expect(evaluatePlatformMigrationManifest({ manifest: early, migrations })).toContain("qualified owner path forward must be the final tail after runtime completion");
    const legacy = structuredClone(next);
    legacy.forward.push(entry);
    expect(evaluatePlatformMigrationManifest({ manifest: legacy, migrations }).length).toBeGreaterThan(0);
  });

  it("admits the shared lock and conflict completion only as one late tail of both qualified plans", () => {
    if (current.schemaVersion !== 3) throw new Error("current qualified source must be schema 3");
    const content = readFileSync(`scripts/fixtures/reviewed-m14-qualified/${QUALIFIED_LOCK_AND_CONFLICT_COMPLETION_FILE}`, "utf8");
    const lock = { file: QUALIFIED_LOCK_AND_CONFLICT_COMPLETION_FILE, sha256: sha256(content) };
    const currentMigrations = readPlatformMigrations(process.cwd()).migrations;
    expect(currentMigrations.find(({ file }) => file === lock.file)?.content).toBe(content);
    expect(isQualifiedPlatformMigrationPath(lock.file)).toBe(true);
    expect(evaluatePlatformMigrationManifest({ manifest: current, migrations: currentMigrations })).toEqual([]);
    // Pin the completion's introduction before the current shared suffix, just
    // as the earlier generation fixtures pin their issued tails above.
    const next = structuredClone(current);
    next.qualified.forward = next.qualified.forward.filter(({ file }) => file !== publicationAuthorityFile);
    const lockIndex = next.qualified.forward.findIndex(({ file }) => file === lock.file);
    expect(lockIndex).toBeGreaterThan(0);
    const suffix = next.qualified.forward.slice(lockIndex + 1);
    const suffixFiles = new Set(suffix.map(({ file }) => file));
    for (const plan of [next, next.qualified, next.qualifiedAdmin]) {
      expect(plan.forward.filter(({ file }) => suffixFiles.has(file))).toEqual(suffix);
      plan.forward = plan.forward.filter(({ file }) => !suffixFiles.has(file));
    }
    const migrations = currentMigrations.filter(({ file }) => !suffixFiles.has(file) && file !== publicationAuthorityFile);
    expect([next.qualified.forward.at(-1), next.qualifiedAdmin.forward.at(-1)]).toEqual([lock, lock]);
    const previous = structuredClone(next);
    for (const plan of [previous.qualified, previous.qualifiedAdmin]) plan.forward = plan.forward.filter(({ file }) => file !== lock.file);
    expect(evaluatePlatformMigrationManifest({ manifest: next, migrations })).toEqual([]);
    expect(evaluatePlatformMigrationManifestHistory(previous, next, [lock.file])).toEqual([]);
    expect(selectPlatformMigrationManifest(next, "legacy")).toEqual(selectPlatformMigrationManifest(previous, "legacy"));
    for (const migrationIsBootstrap of [true, false]) {
      const selected = selectPlatformMigrationManifest(next, "qualified-v2", { migrationIsBootstrap, hasRestore: true });
      expect(selected.forward.at(-1)).toEqual(lock);
      expect(selected.forward.slice(0, -1)).toEqual(previous.qualified.forward);
    }
    for (const roleMode of ["installer-managed", "operator-provisioned"] as const) {
      const selected = selectPlatformMigrationManifest(next, "qualified-admin", { roleMode });
      expect(selected.forward.at(-1)).toEqual(lock);
      expect(selected.forward.slice(0, -1)).toEqual(previous.qualifiedAdmin.forward);
    }
    // A later shared forward appends after the lock in every plan.
    const shared = { file: "db/platform/migrations/20991231000000_later_shared.sql", content: "SELECT 1;\n" };
    const later = structuredClone(next);
    for (const plan of [later, later.qualified, later.qualifiedAdmin]) plan.forward.push({ file: shared.file, sha256: sha256(shared.content) });
    expect(evaluatePlatformMigrationManifest({ manifest: later, migrations: [...migrations, shared] })).toEqual([]);
    expect(evaluatePlatformMigrationManifestHistory(next, later, [shared.file])).toEqual([]);
    const refusals: [string, (value: typeof next) => void][] = [
      ["selected by both qualified plans", value => { value.qualifiedAdmin.forward.pop(); }],
      ["selected by both qualified plans", value => { value.qualified.forward.pop(); }],
      ["selected by both qualified plans", value => { const entry = value.qualified.forward.pop()!; value.qualified.forward.splice(value.qualified.forward.length - 1, 0, entry); }],
      ["must follow every issued qualified tail", value => {
        value.qualified.forward.pop();
        value.qualified.forward.splice(value.qualified.forward.findIndex(({ file }) => file === QUALIFIED_OWNER_PATH_FILE), 0, lock);
      }],
      ["must follow every issued qualified tail", value => {
        value.qualifiedAdmin.forward.pop();
        value.qualifiedAdmin.forward.splice(value.qualifiedAdmin.forward.findIndex(({ file }) => file === QUALIFIED_RUNTIME_COMPLETION_FILE), 0, lock);
      }],
      ["legacy migration plan cannot select a qualified identity", value => { value.forward.push(lock); }],
      ["duplicate migration filename", value => { value.qualified.forward.push(lock); }],
      [`SHA-256 mismatch for ${lock.file}`, value => { value.qualified.forward.at(-1)!.sha256 = sha256(`${content} `); value.qualifiedAdmin.forward.at(-1)!.sha256 = sha256(`${content} `); }],
    ];
    for (const [message, change] of refusals) {
      const changed = structuredClone(next);
      change(changed);
      expect(evaluatePlatformMigrationManifest({ manifest: changed, migrations }).some(error => error.includes(message)), message).toBe(true);
    }
    const inserted = structuredClone(next);
    inserted.qualified.forward.pop();
    inserted.qualified.forward.splice(inserted.qualified.forward.length - 1, 0, lock);
    expect(evaluatePlatformMigrationManifestHistory(previous, inserted, [lock.file])).toContain("qualified migration manifest must preserve the previous prefix");
    const withoutAdmin = structuredClone(issued);
    withoutAdmin.qualified.forward.push(lock);
    const issuedQualified = issuedMigrations.filter(({ file }) => !file.startsWith("db/platform/migrations/qa_") && !file.startsWith("db/platform/migrations/qb_"));
    expect(evaluatePlatformMigrationManifest({ manifest: withoutAdmin, migrations: [...issuedQualified, { file: lock.file, content }] }))
      .toContain("the lock and conflict completion tail requires both qualified plans");
  });

  it("admits publication authority in the qualified-v2 plan while preserving its issued prefix", () => {
    if (current.schemaVersion !== 3) throw new Error("current qualified source must be schema 3");
    const file = publicationAuthorityFile;
    const content = "SELECT 1;\n";
    const publication = { file, sha256: sha256(content) };
    const migrations = [...readPlatformMigrations(process.cwd()).migrations.filter(row => row.file !== file), { file, content }];
    const previous = structuredClone(current);
    previous.qualified.forward = previous.qualified.forward.filter(row => row.file !== file);
    const next = structuredClone(previous);
    next.qualified.forward.push(publication);

    expect(evaluatePlatformMigrationManifest({ manifest: next, migrations })).toEqual([]);
    expect(evaluatePlatformMigrationManifestMetadata(next)).toEqual([]);
    expect(isQualifiedPlatformMigrationPath(file)).toBe(true);
    expect(isQualifiedPlatformMigrationPath(file.replace("authority", "other"))).toBe(false);
    expect(evaluatePlatformMigrationManifestHistory(previous, next, [file])).toEqual([]);
    expect(selectPlatformMigrationManifest(next, "qualified-v2", { migrationIsBootstrap: true, hasRestore: true }).forward.at(-1)).toEqual(publication);

    const later = structuredClone(next);
    const shared = { file: "db/platform/migrations/20991231000000_later_shared.sql", content: "SELECT 2;\n" };
    for (const plan of [later, later.qualified, later.qualifiedAdmin]) plan.forward.push({ file: shared.file, sha256: sha256(shared.content) });
    expect(evaluatePlatformMigrationManifest({ manifest: later, migrations: [...migrations, shared] })).toEqual([]);
    expect(evaluatePlatformMigrationManifestHistory(next, later, [shared.file])).toEqual([]);

    const inserted = structuredClone(next);
    inserted.qualified.forward.splice(inserted.qualified.forward.findIndex(row => row.file === QUALIFIED_LOCK_AND_CONFLICT_COMPLETION_FILE), 0, inserted.qualified.forward.pop()!);
    expect(evaluatePlatformMigrationManifestMetadata(inserted)).toContain("qualified catalogue publication authority must follow lock and conflict completion");
    expect(evaluatePlatformMigrationManifestHistory(previous, inserted, [file])).toContain("qualified migration manifest must preserve the previous prefix");

    for (const select of [(value: typeof next) => value, (value: typeof next) => value.qualifiedAdmin]) {
      const wrongPlan = structuredClone(next);
      wrongPlan.qualified.forward.pop();
      select(wrongPlan).forward.push(publication);
      expect(evaluatePlatformMigrationManifestMetadata(wrongPlan)).toContain("catalogue publication authority requires the qualified-v2 plan");
    }
    const wrongBytes = migrations.map(row => row.file === file ? { file, content: "SELECT 2;\n" } : row);
    expect(evaluatePlatformMigrationManifest({ manifest: next, migrations: wrongBytes })).toContain(`platform migration manifest: SHA-256 mismatch for ${file}`);
  });

  it("rejects omitted/reordered shared units, unqualified bootstrap reuse and early sealing", () => {
    const { manifest, migrations } = fixture();
    for (const change of [
      (value: typeof manifest) => { value.qualified.forward.splice(1, 1); },
      (value: typeof manifest) => { [value.qualified.forward[0], value.qualified.forward[1]] = [value.qualified.forward[1]!, value.qualified.forward[0]!]; },
      (value: typeof manifest) => { const index = value.qualified.forward.findIndex(({ file }) => file === QUALIFIED_ACTOR_FILE); value.qualified.forward[index] = legacy.forward.find(({ file }) => file.includes("20260810180001_"))!; },
      (value: typeof manifest) => { value.qualified.forward.unshift(value.qualified.forward.pop()!); },
    ]) {
      const changed = structuredClone(manifest);
      change(changed);
      expect(evaluatePlatformMigrationManifest({ manifest: changed, migrations }).length).toBeGreaterThan(0);
    }
  });

  it("preserves the complete legacy history and binds precisely the new generation files", () => {
    const { manifest, qualifiedFiles } = fixture();
    expect(evaluatePlatformMigrationManifestHistory(legacy, manifest, qualifiedFiles)).toEqual([]);
    const changed = structuredClone(manifest);
    changed.objectInventorySha256 = "a".repeat(64);
    expect(evaluatePlatformMigrationManifestHistory(legacy, changed, qualifiedFiles)).toContain("legacy object inventory cannot change without an appended legacy forward");
    expect(evaluatePlatformMigrationManifestHistory(legacy, manifest, qualifiedFiles.slice(1))).toContain("platform migration manifest must bind exactly the appended portable forwards and qualified units");
  });

  it("refuses qualified prefix edits and inventory-only repinning", () => {
    const { manifest } = fixture();
    const changed = structuredClone(manifest);
    changed.qualified.forward[0]!.sha256 = "a".repeat(64);
    expect(evaluatePlatformMigrationManifestHistory(manifest, changed, [])).toContain("qualified migration manifest must preserve the previous prefix");
    const repinned = structuredClone(manifest);
    repinned.qualified.objectInventorySha256.bootstrapMigrator.runtimeOnly = "a".repeat(64);
    expect(evaluatePlatformMigrationManifestHistory(manifest, repinned, [])).toContain("platform migration manifest cannot change without an added migration");
  });
});


describe("shared forwards after issued generation tails", () => {
  function appendedFixture() {
    if (current.schemaVersion !== 3) throw new Error("shared suffix fixture requires all three issued generations");
    const migrations = [1, 2].map(index => ({
      file: `db/platform/migrations/${BigInt(current.forward.at(-1)!.file.split("/").at(-1)!.slice(0,14)) + BigInt(index)}_shared_suffix.sql`,
      content: `-- synthetic shared forward ${index}\nSELECT ${index};\n`,
    }));
    const suffix = migrations.map(({ file, content }) => ({ file, sha256: sha256(content) }));
    const manifest = structuredClone(current);
    for (const plan of [manifest, manifest.qualified, manifest.qualifiedAdmin]) plan.forward.push(...structuredClone(suffix));
    return { manifest, migrations: [...readPlatformMigrations(process.cwd()).migrations, ...migrations], suffix };
  }

  it("selects the identical ordered suffix after every unchanged issued prefix", () => {
    const { manifest, migrations, suffix } = appendedFixture();
    expect(evaluatePlatformMigrationManifest({ manifest, migrations })).toEqual([]);
    expect(evaluatePlatformMigrationManifestHistory(current, manifest, suffix.map(({ file }) => file))).toEqual([]);
    const selections = [
      selectPlatformMigrationManifest(manifest, "legacy"),
      selectPlatformMigrationManifest(manifest, "qualified-v2", { migrationIsBootstrap: true, hasRestore: true }),
      selectPlatformMigrationManifest(manifest, "qualified-admin", { roleMode: "installer-managed" }),
    ];
    if (current.schemaVersion !== 3) throw new Error("expected three issued generations");
    for (const [index, previous] of [current, current.qualified, current.qualifiedAdmin].entries()) {
      expect(selections[index]!.forward.slice(0, previous.forward.length)).toEqual(previous.forward);
      expect(selections[index]!.forward.slice(previous.forward.length)).toEqual(suffix);
      const paths = new Set([selections[index]!.baseline.file, ...selections[index]!.forward.map(({ file }) => file)]);
      expect(evaluateSelectedPlatformMigrationManifest({ manifest: selections[index], migrations: migrations.filter(({ file }) => paths.has(file)) },
        (["legacy", "qualified-v2", "qualified-admin"] as const)[index]!)).toEqual([]);
    }
    // Schema 2 cannot select the shared completion tail, which requires both qualified plans.
    const { qualifiedAdmin: _admin, ...v2 } = manifest;
    const v2Migrations = migrations.filter(({ file }) => !file.startsWith("db/platform/migrations/qa_") && !file.startsWith("db/platform/migrations/qb_"));
    expect(evaluatePlatformMigrationManifest({ manifest: { ...v2, schemaVersion: 2 }, migrations: v2Migrations }))
      .toEqual(["the lock and conflict completion tail requires both qualified plans"]);
    const withoutTail = { ...structuredClone(v2), schemaVersion: 2 as const };
    const removed = new Set([QUALIFIED_LOCK_AND_CONFLICT_COMPLETION_FILE, publicationAuthorityFile]);
    withoutTail.qualified.forward = withoutTail.qualified.forward.filter(({ file }) => !removed.has(file));
    expect(evaluatePlatformMigrationManifest({ manifest: withoutTail,
      migrations: v2Migrations.filter(({ file }) => !removed.has(file)) })).toEqual([]);
  });

  it.each(["legacy", "qualified", "qualifiedAdmin"] as const)("refuses missing, permuted or different-hash suffix rows in %s", generation => {
    for (const change of [
      (forward: PlatformMigrationPlan["forward"]) => { forward.pop(); },
      (forward: PlatformMigrationPlan["forward"]) => { const last = forward.length - 1; [forward[last - 1], forward[last]] = [forward[last]!, forward[last - 1]!]; },
      (forward: PlatformMigrationPlan["forward"]) => { forward.at(-1)!.sha256 = "a".repeat(64); },
    ]) {
      const { manifest, migrations } = appendedFixture();
      change((generation === "legacy" ? manifest : manifest[generation]).forward);
      expect(evaluatePlatformMigrationManifest({ manifest, migrations }).length).toBeGreaterThan(0);
    }
  });

  it.each(["qualified", "qualifiedAdmin"] as const)("refuses shared insertion before issued tails in %s without relying on history", generation => {
    for (const before of [generation === "qualified" ? QUALIFIED_RUNTIME_FILE : REVISED_ADMIN_RUNTIME_FILE, QUALIFIED_RUNTIME_COMPLETION_FILE]) {
      const { manifest, migrations, suffix } = appendedFixture();
      const forward = manifest[generation].forward;
      forward.splice(-suffix.length);
      forward.splice(forward.findIndex(({ file }) => file === before), 0, ...suffix);
      expect(evaluatePlatformMigrationManifest({ manifest, migrations })).toContain("qualified plan must append the identical shared suffix after its issued tails");
      expect(evaluatePlatformMigrationManifest({ manifest, migrations })).toContain("qualified 91-unit tails must follow the complete shared order exactly");
    }
  });

  it.each(["legacy", "qualified", "qualifiedAdmin"] as const)("preserves issued %s history against removal, reorder, replacement and hash drift", generation => {
    for (const change of [
      (forward: PlatformMigrationPlan["forward"]) => { forward.splice(1, 1); },
      (forward: PlatformMigrationPlan["forward"]) => { [forward[0], forward[1]] = [forward[1]!, forward[0]!]; },
      (forward: PlatformMigrationPlan["forward"]) => { forward[0]!.file = "db/platform/migrations/20261030110000_replaced.sql"; },
      (forward: PlatformMigrationPlan["forward"]) => { forward[0]!.sha256 = "a".repeat(64); },
    ]) {
      const { manifest, suffix } = appendedFixture();
      change((generation === "legacy" ? manifest : manifest[generation]).forward);
      expect(evaluatePlatformMigrationManifestHistory(current, manifest, suffix.map(({ file }) => file)))
        .toEqual(expect.arrayContaining([expect.stringContaining("preserve the previous prefix")]));
    }
  });
});

describe("canonical manifest metadata without SQL files", () => {
  it("validates the committed metadata without SQL and refuses malformed forward entries", () => {
    expect(evaluatePlatformMigrationManifestMetadata(current)).toEqual([]);
    expect(evaluatePlatformMigrationManifest({ manifest: current, migrations: [] })).not.toEqual([]);
    for (const entry of [{}, null, { file: current.forward[0]!.file, sha256: "invalid" }]) {
      expect(evaluatePlatformMigrationManifestMetadata({ ...current, forward: [entry, ...current.forward.slice(1)] }))
        .toEqual(expect.arrayContaining([expect.stringMatching(/^platform migration manifest\.forward\[0\]/u)]));
    }
  });

  it.each([null, undefined])("keeps full validation from falling back to metadata mode for %s migrations", migrations => {
    for (const manifest of [legacy, current]) {
      expect(() => evaluatePlatformMigrationManifest({ manifest, migrations: migrations as never })).toThrow(TypeError);
    }
  });

  it("refuses conflicting metadata digests and preserves the full validator's SQL mismatch", () => {
    const manifest = structuredClone(historical);
    manifest.qualified.forward.find(({ file }) => file === QUALIFIED_RUNTIME_COMPLETION_FILE)!.sha256 = "0".repeat(64);
    expect(evaluatePlatformMigrationManifestMetadata(manifest)).toEqual([
      `platform migration manifest: conflicting SHA-256 digests for ${QUALIFIED_RUNTIME_COMPLETION_FILE}. Use the same digest in every plan`,
    ]);
    expect(evaluatePlatformMigrationManifest({ manifest, migrations: issuedMigrations })).toEqual([
      `platform migration manifest: SHA-256 mismatch for ${QUALIFIED_RUNTIME_COMPLETION_FILE}`,
    ]);
  });
});

describe("self-expiring post-1.4.0 migration removal allowlist", () => {
  it("permits removing only the closed 9 unpublished post-1.4.0 paths, stays inert afterwards, and refuses any other removal or edit", () => {
    if (current.schemaVersion !== 3) throw new Error("expected schema 3 manifest");
    expect(UNPUBLISHED_POST_1_4_MIGRATION_REMOVAL_ALLOWLIST.size).toBe(9);
    const before = structuredClone(current);
    const insertAllowlisted = (entries: typeof before.forward) => {
      const present = new Set(entries.map(({ file }) => file));
      const prefixEnd = entries.findIndex(({ file }) => file.startsWith("db/platform/migrations/2026112916"));
      const prefix = prefixEnd < 0 ? entries : entries.slice(0, prefixEnd);
      const suffix = [
        ...(prefixEnd < 0 ? [] : entries.slice(prefixEnd)),
        ...[...UNPUBLISHED_POST_1_4_MIGRATION_REMOVAL_ALLOWLIST]
          .filter(file => !present.has(file))
          .map(file => ({ file, sha256: sha256(`-- synthetic ${file}\n`) })),
      ].sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
      return [...prefix, ...suffix];
    };
    before.forward = insertAllowlisted(before.forward);
    before.qualified.forward = insertAllowlisted(before.qualified.forward);
    before.qualifiedAdmin.forward = insertAllowlisted(before.qualifiedAdmin.forward);

    const pruned = structuredClone(current);
    const filter = (entries: typeof pruned.forward) => entries.filter(({ file }) => !UNPUBLISHED_POST_1_4_MIGRATION_REMOVAL_ALLOWLIST.has(file));
    pruned.forward = filter(pruned.forward);
    pruned.qualified.forward = filter(pruned.qualified.forward);
    pruned.qualifiedAdmin.forward = filter(pruned.qualifiedAdmin.forward);
    pruned.objectInventorySha256 = "1".repeat(64);
    pruned.qualified.objectInventorySha256 = "2".repeat(64);
    pruned.qualifiedAdmin.objectInventorySha256 = "3".repeat(64);

    // Removing the closed 9 unpublished post-1.4.0 paths passes cleanly.
    expect(evaluatePlatformMigrationManifestHistory(before, pruned, [])).toEqual([]);

    // Once removed, the allowlist is inert: changing an inventory without an added forward fails.
    const postPruneInventoryEdit = structuredClone(pruned);
    postPruneInventoryEdit.objectInventorySha256 = "4".repeat(64);
    expect(evaluatePlatformMigrationManifestHistory(pruned, postPruneInventoryEdit, []))
      .toEqual(expect.arrayContaining([expect.stringContaining("legacy object inventory cannot change")]));

    // Editing an allowlisted entry without removing it is refused.
    const editedAllowlisted = structuredClone(before);
    const firstAllowlisted = [...UNPUBLISHED_POST_1_4_MIGRATION_REMOVAL_ALLOWLIST][0]!;
    editedAllowlisted.forward.find(({ file }) => file === firstAllowlisted)!.sha256 = "0".repeat(64);
    expect(evaluatePlatformMigrationManifestHistory(before, editedAllowlisted, []))
      .toEqual(expect.arrayContaining([expect.stringContaining("preserve the previous prefix")]));

    // Removing any non-allowlisted migration (even alongside the 9 allowlisted ones) is refused.
    const removedOther = structuredClone(pruned);
    const nonAllowlisted = "db/platform/migrations/20261129160006_catalog_price_core_sku_modes_v2.sql";
    expect(UNPUBLISHED_POST_1_4_MIGRATION_REMOVAL_ALLOWLIST.has(nonAllowlisted)).toBe(false);
    removedOther.forward = removedOther.forward.filter(({ file }) => file !== nonAllowlisted);
    removedOther.qualified.forward = removedOther.qualified.forward.filter(({ file }) => file !== nonAllowlisted);
    removedOther.qualifiedAdmin.forward = removedOther.qualifiedAdmin.forward.filter(({ file }) => file !== nonAllowlisted);
    expect(evaluatePlatformMigrationManifestHistory(before, removedOther, []))
      .toEqual(expect.arrayContaining([expect.stringContaining("preserve the previous prefix")]));
  });
});
