import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { env as processEnvironment } from "node:process";

import { INVENTORY_PATH, MIGRATION_REGISTRIES, inventoryEnvelope } from "../agent-review-derived.mjs";
import { checkPlatformMigrationProjection } from "../packages/platform-migration-projection.ts";
import {
  PLATFORM_MIGRATION_MANIFEST,
  readPlatformMigrationManifest,
  runPlatformMigrationManifestCheck,
  selectPlatformMigrationManifest,
  type PlatformMigrationManifest,
  type PlatformMigrationPlan,
} from "../platform-migration-manifest.ts";
import { sqlTreeChanges } from "./diff-checks.ts";
import { executeAsync, git } from "./exec.ts";
import { tail, type Change, type CheckResult } from "./types.ts";

export const MIGRATION_MANIFEST_TRIGGER = /^(?:db\/platform\/migrations\/|packages\/platform\/sql\/|packages\/platform\/src\/migrations\/catalog\.ts$|config\/platform-migration-manifest\.json$|tests\/postgres\/current-installation-inventory\.json$|scripts\/platform-migration-manifest\.ts$|scripts\/packages\/platform-migration-projection\.ts$)/u;

const INVENTORY_CACHE_PATH = ".context/scratch/inventory-cache.json";
const INVENTORY_CLOSURE_FILES = [
  ...MIGRATION_REGISTRIES,
  INVENTORY_PATH,
  "config/ci-images.json",
  "scripts/agent-review-derived.mjs",
  "scripts/agent-review-registry.mjs",
  "scripts/ci-image-pull.mjs",
  "scripts/ci-image-mirror.mjs",
  "scripts/disposable-docker.mjs",
  "scripts/platform-migration-manifest.ts",
  "scripts/installation-inventory-refresh.ts",
  "server/adapters/postgres/migrationRunner.ts",
  "server/adapters/postgres/qualifiedInstall.ts",
  "server/adapters/postgres/selectedCatalogProjection.ts",
  "server/adapters/postgres/connectedStoreCapture.ts",
  "tests/helpers/postgresContainer.ts",
];
const INVENTORY_CLOSURE_DIRS = [
  "db",
  "packages/platform/src/migrations",
  "packages/platform/src/catalog",
  "packages/platform/dist/migrations",
  "packages/platform/dist/catalog",
  "server/adapters/postgres/connectedStoreDomains",
];

function collectFilesRecursive(root: string, dir: string, filter?: (rel: string) => boolean): string[] {
  const full = resolve(root, dir);
  if (!existsSync(full)) return [];
  const entries: string[] = [];
  for (const name of readdirSync(full).sort()) {
    const rel = `${dir}/${name}`;
    const stat = lstatSync(resolve(root, rel));
    if (stat.isDirectory()) entries.push(...collectFilesRecursive(root, rel, filter));
    else if (stat.isFile() && (!filter || filter(rel))) entries.push(rel);
  }
  return entries;
}

/** Content-addressed digest over every file that can influence `inventory:refresh`. */
export function inventoryClosureDigest(root = process.cwd()): string {
  const paths = new Set<string>(INVENTORY_CLOSURE_FILES);
  for (const dir of INVENTORY_CLOSURE_DIRS) {
    const filter = dir === "db" ? (rel: string) => rel.endsWith(".sql") : undefined;
    for (const rel of collectFilesRecursive(root, dir, filter)) paths.add(rel);
  }
  const hasher = createHash("sha256");
  for (const rel of [...paths].sort()) {
    const full = resolve(root, rel);
    hasher.update(`${rel}\0`);
    if (existsSync(full) && statSync(full).isFile()) {
      hasher.update("1\0");
      hasher.update(readFileSync(full));
    } else {
      hasher.update("0\0");
    }
    hasher.update("\0");
  }
  return hasher.digest("hex");
}

function readInventoryCache(root = process.cwd()): string | null {
  try {
    const parsed = JSON.parse(readFileSync(resolve(root, INVENTORY_CACHE_PATH), "utf8")) as { digest?: unknown };
    return typeof parsed.digest === "string" ? parsed.digest : null;
  } catch {
    return null;
  }
}

function writeInventoryCache(digest: string, root = process.cwd()): void {
  try {
    const target = resolve(root, INVENTORY_CACHE_PATH);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, `${JSON.stringify({ digest })}\n`, "utf8");
  } catch {
    // Advisory local cache writes never fail preflight.
  }
}

export async function inventory(changes: readonly Change[]): Promise<CheckResult> {
  const triggers = sqlTreeChanges(changes);
  if (triggers.length === 0) return { check: "inventory", status: "SKIP", detail: "no SQL under db/ or packages/*/sql/ changed" };
  const useCache = processEnvironment.CI !== "true" && processEnvironment.OPENLUP_PREFLIGHT_NO_CACHE !== "1";
  const closureDigest = useCache ? inventoryClosureDigest() : null;
  if (useCache && closureDigest && readInventoryCache() === closureDigest) {
    if (git(["status", "--porcelain", "--", INVENTORY_PATH]).trim()) {
      return { check: "inventory", status: "WARN", detail: `${INVENTORY_PATH} matches the cached clean measurement but is not committed (0 s)` };
    }
    return { check: "inventory", status: "PASS", detail: `${INVENTORY_PATH} matches the cached clean measurement for unchanged SQL closure (0 s)` };
  }
  if (git(["status", "--porcelain=v1", "--", ...triggers], "stdout").trim()) {
    return { check: "inventory", status: "WARN", detail: `${triggers.length} SQL file(s) have uncommitted working-tree changes; iterate with npm run sql:admit and targeted test:hosted, then commit SQL and run npm run inventory:refresh once before the final gate` };
  }
  if ((await executeAsync("docker", ["info"], { timeout: 30_000 })).code !== 0) {
    return { check: "inventory", status: "WARN", detail: `${triggers.length} SQL file(s) changed but Docker is unavailable; run npm run inventory:refresh with Docker and commit ${INVENTORY_PATH}` };
  }
  // inventory:refresh has no check mode: it rewrites the file's `current` section.
  const before = readFileSync(INVENTORY_PATH, "utf8");
  const result = await executeAsync("npm", ["run", "inventory:refresh"]);
  if (result.code !== 0) return { check: "inventory", status: "FAIL", detail: "npm run inventory:refresh failed", notes: tail(result.output) };
  if (readFileSync(INVENTORY_PATH, "utf8") !== before) {
    return { check: "inventory", status: "FAIL", detail: `refresh rewrote ${INVENTORY_PATH} and left it in the working tree; review it with git diff and commit it (${result.seconds} s)` };
  }
  if (useCache && closureDigest) writeInventoryCache(closureDigest);
  if (git(["status", "--porcelain", "--", INVENTORY_PATH]).trim()) {
    return { check: "inventory", status: "WARN", detail: `${INVENTORY_PATH} matches the measured installations but is not committed (${result.seconds} s)` };
  }
  return { check: "inventory", status: "PASS", detail: `${INVENTORY_PATH} matches the measured installations (${result.seconds} s)` };
}

const isManifestEntry = (value: unknown): value is { file: string; sha256: string } => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return typeof record.file === "string" && typeof record.sha256 === "string";
};

/**
 * Dynamically detect the exact-installation tail anchor migration path from
 * `current.profiles` by selecting the consensus `tail[exactTailCount].file`
 * across the expected profiles. Returns `null` when no profile provides a valid anchor.
 */
export function detectInventoryTailAnchor(
  profileMap: Record<string, unknown>,
  profileNames: readonly string[],
): string | null {
  const counts = new Map<string, number>();
  for (const profileName of profileNames) {
    const rawProfile = profileMap[profileName];
    if (!rawProfile || typeof rawProfile !== "object" || Array.isArray(rawProfile)) continue;
    const profile = rawProfile as Record<string, unknown>;
    const idx = profile.exactTailCount;
    if (typeof idx !== "number" || !Number.isInteger(idx) || idx < 0 || !Array.isArray(profile.tail)) continue;
    const entry = profile.tail[idx];
    if (!isManifestEntry(entry) || entry.file.length === 0) continue;
    counts.set(entry.file, (counts.get(entry.file) ?? 0) + 1);
  }
  let bestFile: string | null = null;
  let bestCount = 0;
  for (const [file, count] of counts) {
    if (count > bestCount) {
      bestFile = file;
      bestCount = count;
    }
  }
  return bestFile;
}

function checkFiveProfileInventoryParity(root: string): string[] {
  let rawManifest: unknown;
  try {
    rawManifest = readPlatformMigrationManifest(root);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return [`${PLATFORM_MIGRATION_MANIFEST}: failed to read manifest: ${message}`];
  }
  if (!rawManifest || typeof rawManifest !== "object" || Array.isArray(rawManifest)) {
    return [`${PLATFORM_MIGRATION_MANIFEST}: missing or invalid manifest`];
  }
  const manifest = rawManifest as PlatformMigrationManifest;
  if (manifest.schemaVersion !== 3) {
    return [`${PLATFORM_MIGRATION_MANIFEST}: expected schemaVersion 3 for 5-profile inventory parity`];
  }
  const inventoryFullPath = resolve(root, INVENTORY_PATH);
  if (!existsSync(inventoryFullPath)) {
    return [`${INVENTORY_PATH}: missing installation inventory`];
  }
  let profilesUnknown: unknown;
  try {
    profilesUnknown = inventoryEnvelope(readFileSync(inventoryFullPath, "utf8")).value.current.profiles;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return [`${INVENTORY_PATH}: invalid installation inventory: ${message}`];
  }
  if (!profilesUnknown || typeof profilesUnknown !== "object" || Array.isArray(profilesUnknown)) {
    return [`${INVENTORY_PATH}: missing current.profiles object`];
  }
  const profileMap = profilesUnknown as Record<string, unknown>;
  let selections: ReadonlyArray<readonly [string, PlatformMigrationPlan]>;
  try {
    selections = [
      ["legacy", selectPlatformMigrationManifest(manifest, "legacy")],
      ["bootstrap", selectPlatformMigrationManifest(manifest, "qualified-v2", { migrationIsBootstrap: true, hasRestore: true })],
      ["separate", selectPlatformMigrationManifest(manifest, "qualified-v2", { migrationIsBootstrap: false, hasRestore: true })],
      ["admin-managed", selectPlatformMigrationManifest(manifest, "qualified-admin", { roleMode: "installer-managed" })],
      ["admin-operator", selectPlatformMigrationManifest(manifest, "qualified-admin", { roleMode: "operator-provisioned" })],
    ];
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return [`${PLATFORM_MIGRATION_MANIFEST}: unable to select all 5 profiles: ${message}`];
  }
  const errors: string[] = [];
  const profileNames = selections.map(([profileName]) => profileName);
  const expectedProfiles = new Set(profileNames);
  const extraProfiles = Object.keys(profileMap).filter((name) => !expectedProfiles.has(name)).sort();
  if (extraProfiles.length > 0) {
    errors.push(`${INVENTORY_PATH}: unexpected current.profiles key(s): ${extraProfiles.join(", ")}`);
  }
  const tailAnchor = detectInventoryTailAnchor(profileMap, profileNames);
  if (!tailAnchor) {
    errors.push(`${INVENTORY_PATH}: unable to determine exact-installation tail anchor from current.profiles`);
  }
  for (const [profileName, plan] of selections) {
    const rawProfile = profileMap[profileName];
    if (!rawProfile || typeof rawProfile !== "object" || Array.isArray(rawProfile)) {
      errors.push(`${INVENTORY_PATH}: missing current.profiles.${profileName}`);
      continue;
    }
    const profile = rawProfile as Record<string, unknown>;
    if (profile.objectInventorySha256 !== plan.objectInventorySha256) {
      errors.push(`${INVENTORY_PATH}: current.profiles.${profileName}.objectInventorySha256 does not match ${PLATFORM_MIGRATION_MANIFEST} (run npm run inventory:refresh with Docker)`);
    }
    if (!isManifestEntry(plan.baseline) || !Array.isArray(plan.forward) || !plan.forward.every(isManifestEntry)) {
      errors.push(`${PLATFORM_MIGRATION_MANIFEST}: invalid baseline/forward entry in ${profileName}`);
      continue;
    }
    const expectedTail = [plan.baseline, ...plan.forward].reverse().map(({ file, sha256 }) => ({ file, sha256 }));
    if (profile.count !== expectedTail.length) {
      errors.push(`${INVENTORY_PATH}: current.profiles.${profileName}.count (${String(profile.count)}) does not match manifest length (${expectedTail.length})`);
    }
    if (tailAnchor) {
      const expectedExactTailCount = expectedTail.findIndex(({ file }) => file === tailAnchor);
      if (expectedExactTailCount < 0) {
        errors.push(`${PLATFORM_MIGRATION_MANIFEST}: missing exact-installation tail anchor ${tailAnchor} in ${profileName}`);
      } else if (profile.exactTailCount !== expectedExactTailCount) {
        errors.push(`${INVENTORY_PATH}: current.profiles.${profileName}.exactTailCount (${String(profile.exactTailCount)}) does not match manifest anchor index (${expectedExactTailCount})`);
      }
    }
    const tailMatches = Array.isArray(profile.tail)
      && profile.tail.length === expectedTail.length
      && profile.tail.every((entry, index) => {
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) return false;
        const record = entry as Record<string, unknown>;
        const expected = expectedTail[index]!;
        return Object.keys(record).length === 2 && record.file === expected.file && record.sha256 === expected.sha256;
      });
    if (!tailMatches) {
      errors.push(`${INVENTORY_PATH}: current.profiles.${profileName}.tail does not match ${PLATFORM_MIGRATION_MANIFEST}`);
    }
  }
  return errors;
}

/** Fast pure-Node check of canonical migration manifest, package projection, and 5-profile inventory parity. */
export function checkMigrationManifestAndInventory(root = process.cwd()): string[] {
  const errors = [...runPlatformMigrationManifestCheck(root)];
  try {
    errors.push(...checkPlatformMigrationProjection(root));
  } catch (error) {
    errors.push(error instanceof Error ? error.message : String(error));
  }
  try {
    errors.push(...checkFiveProfileInventoryParity(root));
  } catch (error) {
    errors.push(error instanceof Error ? error.message : String(error));
  }
  return errors;
}

export function migrationManifestGuard(changes: readonly Change[], root = process.cwd()): CheckResult {
  if (!changes.some(({ path }) => MIGRATION_MANIFEST_TRIGGER.test(path))) {
    return { check: "migration manifest", status: "SKIP", detail: "no migration manifest, projection, or inventory inputs changed" };
  }
  const started = Date.now();
  const errors = checkMigrationManifestAndInventory(root);
  const seconds = Math.round((Date.now() - started) / 1000);
  return errors.length === 0
    ? { check: "migration manifest", status: "PASS", detail: `manifest, projection, and 5-profile inventory match (${seconds} s)` }
    : { check: "migration manifest", status: "FAIL", detail: errors[0]!, notes: errors };
}
