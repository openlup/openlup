// Release index loading, domain normalization, and installed package export lookup.
// Kernel exports never import this file.
import { readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { collectExportedSymbols } from "../agent-context-cli/declarations.js";
import {
  installedPackageRoots,
  isContainedRegularFile,
  readText,
  type InstalledPackage,
} from "../agent-context-cli/packages.js";
import { compareSemver, SEMVER_PATTERN } from "./semver.js";
import {
  isRecord,
  isStringArray,
  type ReleaseIndex,
  type ReleaseIndexChange,
  type ReleaseIndexEntry,
} from "./types.js";

const DOMAIN_ALIASES: Record<string, string> = {
  subscription: "subscriptions",
  payment: "payments",
  promo: "promotions",
};

export function domainOfSubpath(subpath: string): string {
  const parts = subpath.split("/");
  if (parts.length < 2) return subpath;
  if (parts[0] !== "@openlup") return subpath;
  const pkg = parts[1]!;
  const raw = parts[2] ?? pkg;
  return DOMAIN_ALIASES[raw] ?? raw;
}

const VALID_CHANGE_KINDS = new Set<ReleaseIndexChange["kind"]>(["action_required", "deprecation", "fix", "feature"]);
const VALID_CHANGE_AUDIENCES = new Set<NonNullable<ReleaseIndexChange["audience"]>>(["npm", "starter"]);
const VALID_CHANGE_RAILS = new Set<NonNullable<ReleaseIndexChange["rail"]>>(["managed", "native", "both"]);

function parseReleaseIndexChanges(value: unknown, entryLabel: string): ReleaseIndexChange[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) {
    throw new Error(`${entryLabel}: changes must be an array`);
  }
  return value.map((item, changeIdx) => {
    const changeLabel = `${entryLabel}.changes[${changeIdx}]`;
    if (!isRecord(item)) {
      throw new Error(`${changeLabel}: change entry must be a plain object`);
    }
    if (typeof item.kind !== "string" || !VALID_CHANGE_KINDS.has(item.kind as ReleaseIndexChange["kind"])) {
      throw new Error(`${changeLabel}: kind must be one of action_required, deprecation, fix, feature`);
    }
    if (typeof item.summary !== "string" || item.summary.length === 0) {
      throw new Error(`${changeLabel}: summary must be a non-empty string`);
    }
    if (item.audience !== undefined && (typeof item.audience !== "string" || !VALID_CHANGE_AUDIENCES.has(item.audience as NonNullable<ReleaseIndexChange["audience"]>))) {
      throw new Error(`${changeLabel}: audience must be npm or starter`);
    }
    if (item.rail !== undefined && (typeof item.rail !== "string" || !VALID_CHANGE_RAILS.has(item.rail as NonNullable<ReleaseIndexChange["rail"]>))) {
      throw new Error(`${changeLabel}: rail must be managed, native, or both`);
    }
    for (const field of ["subpath", "symbol", "domain", "migration", "docRef"] as const) {
      if (item[field] !== undefined && typeof item[field] !== "string") {
        throw new Error(`${changeLabel}: ${field} must be a string`);
      }
    }
    return {
      kind: item.kind as ReleaseIndexChange["kind"],
      summary: item.summary,
      ...(item.audience !== undefined ? { audience: item.audience as NonNullable<ReleaseIndexChange["audience"]> } : {}),
      ...(item.subpath !== undefined ? { subpath: item.subpath as string } : {}),
      ...(item.symbol !== undefined ? { symbol: item.symbol as string } : {}),
      ...(item.domain !== undefined ? { domain: item.domain as string } : {}),
      ...(item.migration !== undefined ? { migration: item.migration as string } : {}),
      ...(item.docRef !== undefined ? { docRef: item.docRef as string } : {}),
      ...(item.rail !== undefined ? { rail: item.rail as NonNullable<ReleaseIndexChange["rail"]> } : {}),
    };
  });
}

function parseReleaseIndexDocument(raw: string, label: string): ReleaseIndex {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`${label}: invalid JSON (${error instanceof Error ? error.message : String(error)})`, { cause: error });
  }
  if (!isRecord(parsed) || parsed.schemaVersion !== 1 || typeof parsed.currentVersion !== "string" || !parsed.currentVersion || !Array.isArray(parsed.releases)) {
    throw new Error(`${label}: expected schemaVersion 1, non-empty currentVersion, and releases array`);
  }
  const releases: ReleaseIndexEntry[] = parsed.releases.map((row, idx) => {
    const entryLabel = `${label}: releases[${idx}]`;
    if (!isRecord(row)) throw new Error(`${entryLabel}: entry must be an object`);
    if (typeof row.version !== "string" || !SEMVER_PATTERN.test(row.version)) throw new Error(`${entryLabel}: invalid version`);
    if (row.previousVersion !== null && typeof row.previousVersion !== "string") throw new Error(`${entryLabel}: invalid previousVersion`);
    if (typeof row.actionRequired !== "boolean") throw new Error(`${entryLabel}: actionRequired must be boolean`);
    if (!isStringArray(row.subpathsAdded)) throw new Error(`${entryLabel}: subpathsAdded must be string[]`);
    if (!isStringArray(row.symbolsAdded)) throw new Error(`${entryLabel}: symbolsAdded must be string[]`);
    if (!isStringArray(row.symbolsDeprecated)) throw new Error(`${entryLabel}: symbolsDeprecated must be string[]`);
    if (!isStringArray(row.sqlAdded)) throw new Error(`${entryLabel}: sqlAdded must be string[]`);
    if (!isRecord(row.settingsDelta) || !isStringArray(row.settingsDelta.added) || !isStringArray(row.settingsDelta.removed) || !isStringArray(row.settingsDelta.changed)) {
      throw new Error(`${entryLabel}: invalid settingsDelta`);
    }
    if (!Number.isSafeInteger(row.starterEntriesCount) || (row.starterEntriesCount as number) < 0) {
      throw new Error(`${entryLabel}: invalid starterEntriesCount`);
    }
    const subpathsRemoved = row.subpathsRemoved === undefined ? undefined : isStringArray(row.subpathsRemoved) ? row.subpathsRemoved : (() => { throw new Error(`${entryLabel}: subpathsRemoved must be string[]`); })();
    const symbolsRemoved = row.symbolsRemoved === undefined ? undefined : isStringArray(row.symbolsRemoved) ? row.symbolsRemoved : (() => { throw new Error(`${entryLabel}: symbolsRemoved must be string[]`); })();
    const changes = parseReleaseIndexChanges(row.changes, entryLabel);
    return {
      version: row.version,
      previousVersion: row.previousVersion,
      actionRequired: row.actionRequired,
      subpathsAdded: row.subpathsAdded,
      ...(subpathsRemoved ? { subpathsRemoved } : {}),
      symbolsAdded: row.symbolsAdded,
      ...(symbolsRemoved ? { symbolsRemoved } : {}),
      symbolsDeprecated: row.symbolsDeprecated,
      sqlAdded: row.sqlAdded,
      settingsDelta: {
        added: row.settingsDelta.added,
        removed: row.settingsDelta.removed,
        changed: row.settingsDelta.changed,
      },
      starterEntriesCount: row.starterEntriesCount as number,
      ...(changes ? { changes } : {}),
    };
  });
  return { schemaVersion: 1, currentVersion: parsed.currentVersion, releases };
}

function tryInstalledPackages(root: string): InstalledPackage[] {
  try {
    return installedPackageRoots(root).flatMap(({ name, root: pkgRoot }) => {
      const manifest = readText(join(pkgRoot, "package.json"));
      if (!manifest) return [];
      const parsed = JSON.parse(manifest) as { name?: string; version?: string };
      if (parsed.name !== name || typeof parsed.version !== "string" || !parsed.version) return [];
      return [{ name, version: parsed.version, root: pkgRoot, manifest }];
    });
  } catch {
    return [];
  }
}

export function loadReleaseIndex(root: string, manifestPath?: string): { index: ReleaseIndex; packages: InstalledPackage[] } {
  const packages = tryInstalledPackages(root);
  if (manifestPath !== undefined) {
    const target = isAbsolute(manifestPath) ? manifestPath : resolve(root, manifestPath);
    const raw = readText(target);
    if (raw === undefined) throw new Error(`Release index manifest not found: ${manifestPath}`);
    return { index: parseReleaseIndexDocument(raw, manifestPath), packages };
  }
  const core = packages.find((pkg) => pkg.name === "@openlup/core");
  if (!core) {
    throw new Error("No installed @openlup/core found and no --manifest path provided. Install @openlup/core or pass --manifest <path>.");
  }
  const candidate = join(core.root, "meta", "release-index.json");
  const realRoot = realpathSync(core.root);
  if (!isContainedRegularFile(core.root, realRoot, candidate)) {
    throw new Error("Installed @openlup/core does not contain meta/release-index.json. Pass --manifest <path> or upgrade @openlup/core.");
  }
  return { index: parseReleaseIndexDocument(readFileSync(candidate, "utf8"), "meta/release-index.json"), packages };
}

export function loadPortableAdvisories(
  packages: readonly InstalledPackage[],
  from: string,
  to: string,
): unknown[] | undefined {
  const platform = packages.find((pkg) => pkg.name === "@openlup/platform");
  if (!platform) return undefined;
  const candidate = join(platform.root, "sql", "portable-advisories.json");
  const realRoot = realpathSync(platform.root);
  if (!isContainedRegularFile(platform.root, realRoot, candidate)) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(candidate, "utf8"));
  } catch {
    return undefined;
  }
  if (!isRecord(parsed) || !Array.isArray(parsed.advisories)) return undefined;
  return parsed.advisories.filter((advisory) => {
    if (!isRecord(advisory) || typeof advisory.introducedIn !== "string") return false;
    if (!SEMVER_PATTERN.test(advisory.introducedIn)) return false;
    return compareSemver(advisory.introducedIn, from) > 0 && compareSemver(advisory.introducedIn, to) <= 0;
  });
}

export function resolveSubpathTypesEntrypoint(pkg: InstalledPackage, subpath: string): string | undefined {
  const exportKey = subpath === pkg.name ? "." : `./${subpath.slice(pkg.name.length + 1)}`;
  let parsed: { exports?: Record<string, unknown> };
  try {
    parsed = JSON.parse(pkg.manifest) as { exports?: Record<string, unknown> };
  } catch {
    return undefined;
  }
  const target = parsed.exports?.[exportKey];
  if (!isRecord(target)) return undefined;
  const typesPath = target.types;
  if (typeof typesPath !== "string" || !typesPath.endsWith(".d.ts")) return undefined;
  const realRoot = realpathSync(pkg.root);
  const entrypoint = resolve(pkg.root, typesPath);
  return isContainedRegularFile(pkg.root, realRoot, entrypoint) ? entrypoint : undefined;
}

export function exportedSymbolsForSubpath(packages: readonly InstalledPackage[], subpath: string, cache: Map<string, Set<string>>): Set<string> {
  const cached = cache.get(subpath);
  if (cached) return cached;
  const pkg = packages.find((item) => subpath === item.name || subpath.startsWith(`${item.name}/`));
  if (!pkg) {
    const empty = new Set<string>();
    cache.set(subpath, empty);
    return empty;
  }
  const entrypoint = resolveSubpathTypesEntrypoint(pkg, subpath);
  if (!entrypoint) {
    const empty = new Set<string>();
    cache.set(subpath, empty);
    return empty;
  }
  const symbols = collectExportedSymbols(pkg.root, realpathSync(pkg.root), entrypoint);
  cache.set(subpath, symbols);
  return symbols;
}
