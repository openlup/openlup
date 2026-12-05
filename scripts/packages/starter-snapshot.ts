/** Owns the managed-file snapshot of an extracted starter: which paths it holds, the strict read and the carrier encoding. */
import { readFileSync } from "node:fs";
import { join } from "node:path";

function overlapsOwnedClient(path: string, directory: string | undefined): boolean {
  if (!directory) return false;
  const entry = path.toLowerCase(), client = directory.toLowerCase();
  return entry.startsWith(client) || client.startsWith(`${entry}/`);
}

/** Source-mapped extraction has already materialized these managed paths. */
export function starterUpgradeSnapshot(directory: string, version: string) {
  const ownership = JSON.parse(readFileSync(join(directory, "ownership.json"), "utf8"));
  const files = Object.fromEntries(ownership.managed.filter((path: string) => !ownership.generated.includes(path)).sort()
    .map((path: string) => {
      if (ownership.owned.includes(path) || overlapsOwnedClient(path, ownership.ownedClient?.directory))
        throw new Error(`upgrade_snapshot_ownership_overlap: ${path}`);
      return [path, readFileSync(join(directory, path), "utf8")];
    }));
  // A harness-only ordinal: neither snapshot admission nor this proof observes SQL.
  return { version, schema: { min: 0, max: 0 }, files: files as Record<string, string> };
}

export type StarterCarrierSnapshot = { version: string; files: Record<string, string> };

export const STARTER_SET_VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u;
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** Decodes bytes as UTF-8 and refuses invalid input instead of substituting U+FFFD. */
export function decodeStrictUtf8(bytes: Uint8Array, path: string): string {
  try { return decoder.decode(bytes); } catch { throw new Error(`starter_snapshot_not_utf8: ${path}`); }
}

/**
 * A carrier path is printable ASCII with plain relative segments. Array-index-like names are refused
 * too, because JSON object encoding would move them ahead of the sorted order.
 */
export function isStarterSnapshotPath(path: unknown): path is string {
  return typeof path === "string" && /^[\x21-\x7e]+$/u.test(path) && !path.includes("\\") && !path.startsWith("/")
    && !path.split("/").some((part) => part === "" || part === "." || part === "..") && !/^(?:0|[1-9]\d*)$/u.test(path);
}

/** Managed minus generated, sorted by UTF-16 code unit; an owned, duplicated or invalid path refuses. */
export function starterSnapshotPaths(ownership: unknown): string[] {
  const value = ownership as { owned?: unknown; managed?: unknown; generated?: unknown; ownedClient?: { directory: string } } | null;
  if (value === null || typeof value !== "object" || !Array.isArray(value.managed) || !Array.isArray(value.generated))
    throw new Error("starter_snapshot_ownership_invalid: ownership.json needs managed and generated arrays");
  const owned = new Set(Array.isArray(value.owned) ? value.owned : []), generated = new Set(value.generated);
  const paths = value.managed.filter((path) => !generated.has(path));
  for (const path of paths) {
    if (!isStarterSnapshotPath(path)) throw new Error(`starter_snapshot_path_invalid: ${String(path)}`);
    if (owned.has(path) || overlapsOwnedClient(path, value.ownedClient?.directory)) throw new Error(`upgrade_snapshot_ownership_overlap: ${path}`);
  }
  if (new Set(paths).size !== paths.length) throw new Error("starter_snapshot_path_invalid: duplicate managed path");
  return (paths as string[]).sort();
}

/** The carrier encoding: version and files only, two-space JSON and one final newline. */
export function encodeStarterSnapshot(snapshot: StarterCarrierSnapshot): string {
  const files = Object.fromEntries(Object.keys(snapshot.files).sort().map((path) => [path, Object.getOwnPropertyDescriptor(snapshot.files, path)!.value as string]));
  return `${JSON.stringify({ version: snapshot.version, files }, null, 2)}\n`;
}

/** Reads an extracted store's managed files strictly; the result holds no schema and no producer data. */
export function readStarterCarrierSnapshot(directory: string, version: string): StarterCarrierSnapshot {
  if (!STARTER_SET_VERSION.test(version)) throw new Error(`starter_snapshot_version_invalid: ${version}`);
  const ownership: unknown = JSON.parse(decodeStrictUtf8(readFileSync(join(directory, "ownership.json")), "ownership.json"));
  // Own data properties, so a managed path named like an Object.prototype member (__proto__) stays a file.
  const files = Object.fromEntries(starterSnapshotPaths(ownership).map((path) => [path, decodeStrictUtf8(readFileSync(join(directory, path)), path)]));
  return { version, files };
}
