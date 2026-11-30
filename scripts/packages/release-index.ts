import {
  parseChangelogFragment,
  type ChangelogFragment,
  type ChangelogFragmentAudience,
  type ChangelogFragmentKind,
  type ParsedChangelogFragment,
} from "./changelog-fragments.ts";
import {
  collectApiSurfaceSummary,
  collectSettingsDelta,
  collectSqlDelta,
  type ApiSurfaceSummary,
  type SettingsDelta,
} from "./release-docs-pass.ts";

export { collectApiSurfaceSummary, collectSettingsDelta, collectSqlDelta };

export const RELEASE_INDEX_PATH = "packages/core/meta/release-index.json";
export const RELEASE_INDEX_MAX_RELEASES = 10;

export type ReleaseIndexSettingsDelta = SettingsDelta;

export type ReleaseIndexChange = {
  kind: ChangelogFragmentKind;
  audience?: ChangelogFragmentAudience;
  subpath?: string;
  symbol?: string;
  domain?: string;
  summary: string;
  migration?: string;
  docRef?: string;
  rail?: "managed" | "native" | "both";
};

export type ReleaseIndexEntry = {
  version: string;
  previousVersion: string | null;
  actionRequired: boolean;
  subpathsAdded: string[];
  symbolsAdded: string[];
  symbolsDeprecated: string[];
  sqlAdded: string[];
  settingsDelta: ReleaseIndexSettingsDelta;
  starterEntriesCount: number;
  changes?: ReleaseIndexChange[];
};

export type ReleaseIndex = {
  schemaVersion: 1;
  currentVersion: string;
  releases: ReleaseIndexEntry[];
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const isStringArray = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === "string");

const bytewise = (a: string, b: string) => Buffer.compare(Buffer.from(a), Buffer.from(b));
const sortedUnique = (items: readonly string[]): string[] => [...new Set(items)].sort(bytewise);

const VALID_CHANGE_KINDS = new Set<ChangelogFragmentKind>(["action_required", "deprecation", "fix", "feature"]);
const VALID_CHANGE_AUDIENCES = new Set<ChangelogFragmentAudience>(["npm", "starter"]);
const VALID_CHANGE_RAILS = new Set<NonNullable<ReleaseIndexChange["rail"]>>(["managed", "native", "both"]);
const NON_SUBPATH_SEGMENTS = new Set(["docs", "skills", "src", "dist", "sql", "meta", "changes"]);
const BACKTICK_SUBPATH_PATTERN = /`(@openlup\/(?:(?:core|platform)\/[a-z0-9][a-z0-9-]*(?:\/[a-z0-9][a-z0-9-]*)*|outbox(?:\/[a-z0-9][a-z0-9-]*)*))`/gu;
const MAX_SUMMARY_LENGTH = 200;
const MAX_MIGRATION_LENGTH = 240;

function truncateCompact(text: string, maxLength: number): string {
  if (text.length <= maxLength) return text;
  const slice = text.slice(0, maxLength - 3);
  const lastSpace = slice.lastIndexOf(" ");
  const clipped = lastSpace >= Math.floor(maxLength * 0.6) ? slice.slice(0, lastSpace) : slice;
  return `${clipped.trimEnd()}...`;
}

function collapseOneLine(text: string): string {
  return text.replace(/\s+/gu, " ").trim();
}

function extractCompactSummary(prosePart: string): string {
  const lines = prosePart.split(/\r?\n/u);
  let start = 0;
  while (start < lines.length && lines[start]!.trim() === "") start++;
  if (start >= lines.length) return "";
  const first = lines[start]!.trim();
  const heading = /^#{3,6}[ \t]+(\S[^\r\n]*)$/u.exec(first);
  if (heading) {
    return truncateCompact(collapseOneLine(heading[1]!), MAX_SUMMARY_LENGTH);
  }
  const paragraphLines: string[] = [];
  for (let i = start; i < lines.length; i++) {
    const trimmed = lines[i]!.trim();
    if (!trimmed) break;
    paragraphLines.push(trimmed);
  }
  const rawParagraph = paragraphLines.join(" ").replace(/^[-*+][ \t]+/u, "");
  return truncateCompact(collapseOneLine(rawParagraph), MAX_SUMMARY_LENGTH);
}

function extractCompactMigration(migrationRaw: string | undefined): string | undefined {
  if (!migrationRaw) return undefined;
  const cleaned = collapseOneLine(migrationRaw.replace(/^[-*+][ \t]+/u, ""));
  if (!cleaned || /^(?:none|no action required)\b/iu.test(cleaned)) return undefined;
  return truncateCompact(cleaned, MAX_MIGRATION_LENGTH);
}

function extractSubpathsFromProse(prosePart: string): string[] {
  const found: string[] = [];
  for (const match of prosePart.matchAll(BACKTICK_SUBPATH_PATTERN)) {
    const token = match[1]!;
    const segments = token.split("/");
    if (segments.length >= 3 && NON_SUBPATH_SEGMENTS.has(segments[2]!)) continue;
    found.push(token);
  }
  return sortedUnique(found);
}

function deriveChangesFromFragments(parsedFragments: readonly ParsedChangelogFragment[]): ReleaseIndexChange[] {
  const changes: ReleaseIndexChange[] = [];
  const seen = new Set<string>();
  for (const { meta, body } of parsedFragments) {
    // Starter fragments are already counted in starterEntriesCount and target starter templates, not npm subpaths.
    if (meta.audience === "starter") continue;
    const migrationMatch = /(?:^|\r?\n)[ \t]*Migration:[ \t]*/u.exec(body);
    const prosePart = (migrationMatch ? body.slice(0, migrationMatch.index) : body).trim();
    const migrationRaw = migrationMatch ? body.slice(migrationMatch.index + migrationMatch[0].length).trim() : undefined;
    const summary = extractCompactSummary(prosePart);
    if (!summary) continue;
    const migration = extractCompactMigration(migrationRaw);
    const subpaths = extractSubpathsFromProse(prosePart);
    const targets: Array<string | undefined> = subpaths.length > 0 ? subpaths : [undefined];
    for (const subpath of targets) {
      const entry: ReleaseIndexChange = {
        kind: meta.kind,
        audience: meta.audience,
        ...(subpath ? { subpath } : {}),
        summary,
        ...(migration ? { migration } : {}),
      };
      const key = `${entry.kind}\0${entry.audience ?? ""}\0${entry.subpath ?? ""}\0${entry.summary}\0${entry.migration ?? ""}`;
      if (seen.has(key)) continue;
      seen.add(key);
      changes.push(entry);
    }
  }
  return changes.sort((a, b) =>
    bytewise(a.kind, b.kind) ||
    bytewise(a.audience ?? "", b.audience ?? "") ||
    bytewise(a.subpath ?? "", b.subpath ?? "") ||
    bytewise(a.summary, b.summary) ||
    bytewise(a.migration ?? "", b.migration ?? ""),
  );
}

function validateReleaseIndexChanges(value: unknown, label: string): ReleaseIndexChange[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw new Error(`${label}: changes must be an array`);
  return value.map((item, idx) => {
    const itemLabel = `${label}.changes[${idx}]`;
    if (!isRecord(item)) throw new Error(`${itemLabel}: change entry must be a plain object`);
    if (typeof item.kind !== "string" || !VALID_CHANGE_KINDS.has(item.kind as ChangelogFragmentKind)) {
      throw new Error(`${itemLabel}: kind must be one of action_required, deprecation, fix, feature`);
    }
    if (typeof item.summary !== "string" || item.summary.length === 0) {
      throw new Error(`${itemLabel}: summary must be a non-empty string`);
    }
    if (item.audience !== undefined && (typeof item.audience !== "string" || !VALID_CHANGE_AUDIENCES.has(item.audience as ChangelogFragmentAudience))) {
      throw new Error(`${itemLabel}: audience must be npm or starter`);
    }
    if (item.rail !== undefined && (typeof item.rail !== "string" || !VALID_CHANGE_RAILS.has(item.rail as NonNullable<ReleaseIndexChange["rail"]>))) {
      throw new Error(`${itemLabel}: rail must be managed, native, or both`);
    }
    for (const field of ["subpath", "symbol", "domain", "migration", "docRef"] as const) {
      if (item[field] !== undefined && typeof item[field] !== "string") {
        throw new Error(`${itemLabel}: ${field} must be a string`);
      }
    }
    return {
      kind: item.kind as ChangelogFragmentKind,
      summary: item.summary,
      ...(item.audience !== undefined ? { audience: item.audience as ChangelogFragmentAudience } : {}),
      ...(item.subpath !== undefined ? { subpath: item.subpath as string } : {}),
      ...(item.symbol !== undefined ? { symbol: item.symbol as string } : {}),
      ...(item.domain !== undefined ? { domain: item.domain as string } : {}),
      ...(item.migration !== undefined ? { migration: item.migration as string } : {}),
      ...(item.docRef !== undefined ? { docRef: item.docRef as string } : {}),
      ...(item.rail !== undefined ? { rail: item.rail as NonNullable<ReleaseIndexChange["rail"]> } : {}),
    };
  });
}

function validateSettingsDelta(value: unknown, label: string): ReleaseIndexSettingsDelta {
  if (!isRecord(value) || !isStringArray(value.added) || !isStringArray(value.removed) || !isStringArray(value.changed)) {
    throw new Error(`${label}: settingsDelta must carry string arrays added, removed, and changed`);
  }
  return {
    added: [...value.added],
    removed: [...value.removed],
    changed: [...value.changed],
  };
}

function validateReleaseIndexEntry(value: unknown, label: string): ReleaseIndexEntry {
  if (!isRecord(value)) throw new Error(`${label}: entry must be an object`);
  if (typeof value.version !== "string" || !value.version) throw new Error(`${label}: version must be a non-empty string`);
  if (value.previousVersion !== null && typeof value.previousVersion !== "string") {
    throw new Error(`${label}: previousVersion must be a string or null`);
  }
  if (typeof value.actionRequired !== "boolean") throw new Error(`${label}: actionRequired must be a boolean`);
  if (!isStringArray(value.subpathsAdded)) throw new Error(`${label}: subpathsAdded must be a string array`);
  if (!isStringArray(value.symbolsAdded)) throw new Error(`${label}: symbolsAdded must be a string array`);
  if (!isStringArray(value.symbolsDeprecated)) throw new Error(`${label}: symbolsDeprecated must be a string array`);
  if (!isStringArray(value.sqlAdded)) throw new Error(`${label}: sqlAdded must be a string array`);
  if (!Number.isSafeInteger(value.starterEntriesCount) || (value.starterEntriesCount as number) < 0) {
    throw new Error(`${label}: starterEntriesCount must be a non-negative integer`);
  }
  const changes = validateReleaseIndexChanges(value.changes, label);
  return {
    version: value.version,
    previousVersion: value.previousVersion,
    actionRequired: value.actionRequired,
    subpathsAdded: [...value.subpathsAdded],
    symbolsAdded: [...value.symbolsAdded],
    symbolsDeprecated: [...value.symbolsDeprecated],
    sqlAdded: [...value.sqlAdded],
    settingsDelta: validateSettingsDelta(value.settingsDelta, label),
    starterEntriesCount: value.starterEntriesCount as number,
    ...(changes !== undefined ? { changes } : {}),
  };
}

export function parseReleaseIndex(source: string, label = RELEASE_INDEX_PATH): ReleaseIndex {
  let parsed: unknown;
  try {
    parsed = JSON.parse(source);
  } catch (error) {
    throw new Error(`${label}: invalid JSON (${error instanceof Error ? error.message : String(error)})`, { cause: error });
  }
  if (!isRecord(parsed) || parsed.schemaVersion !== 1 || typeof parsed.currentVersion !== "string" || !parsed.currentVersion || !Array.isArray(parsed.releases)) {
    throw new Error(`${label}: expected schemaVersion 1, non-empty currentVersion, and releases array`);
  }
  return {
    schemaVersion: 1,
    currentVersion: parsed.currentVersion,
    releases: parsed.releases.map((entry, index) => validateReleaseIndexEntry(entry, `${label}: releases[${index}]`)),
  };
}

export function buildReleaseIndexEntry(input: {
  version: string;
  previousVersion: string | null;
  fragments: readonly ChangelogFragment[];
  apiSummary: ApiSurfaceSummary;
  sqlAdded: readonly string[];
  settingsDelta: ReleaseIndexSettingsDelta;
}): ReleaseIndexEntry {
  const parsedFragments = input.fragments.map((fragment) => parseChangelogFragment(fragment));
  const starterEntriesCount = parsedFragments.filter(({ meta }) => meta.audience === "starter").length;
  const hasActionRequiredFragment = parsedFragments.some(({ meta }) => meta.kind === "action_required");
  const hasBreakingApiChange = input.apiSummary.symbolsRemoved.length > 0 || input.apiSummary.subpathsRemoved.length > 0;
  const actionRequired = hasActionRequiredFragment || input.sqlAdded.length > 0 || hasBreakingApiChange;
  const changes = deriveChangesFromFragments(parsedFragments);
  return {
    version: input.version,
    previousVersion: input.previousVersion,
    actionRequired,
    subpathsAdded: sortedUnique(input.apiSummary.subpathsAdded),
    symbolsAdded: sortedUnique(input.apiSummary.symbolsAdded),
    symbolsDeprecated: sortedUnique(input.apiSummary.symbolsDeprecated),
    sqlAdded: sortedUnique(input.sqlAdded),
    settingsDelta: {
      added: sortedUnique(input.settingsDelta.added),
      removed: sortedUnique(input.settingsDelta.removed),
      changed: sortedUnique(input.settingsDelta.changed),
    },
    starterEntriesCount,
    ...(changes.length > 0 ? { changes } : {}),
  };
}

export function deriveReleaseIndexEntry(input: {
  root: string;
  version: string;
  previousVersion: string | null;
  since: string | undefined;
  targetRef?: string;
  fragments: readonly ChangelogFragment[];
}): ReleaseIndexEntry {
  const targetRef = input.targetRef ?? "HEAD";
  const apiSummary = collectApiSurfaceSummary(input.root, input.since, targetRef);
  const sqlAdded = collectSqlDelta(input.root, input.since, targetRef);
  const settingsDelta = collectSettingsDelta(input.root, input.since, targetRef);
  return buildReleaseIndexEntry({
    version: input.version,
    previousVersion: input.previousVersion,
    fragments: input.fragments,
    apiSummary,
    sqlAdded,
    settingsDelta,
  });
}

export function updateReleaseIndex(
  existing: ReleaseIndex | undefined,
  entry: ReleaseIndexEntry,
  maxReleases = RELEASE_INDEX_MAX_RELEASES,
): ReleaseIndex {
  const prior = (existing?.releases ?? []).filter((row) => row.version !== entry.version);
  return {
    schemaVersion: 1,
    currentVersion: entry.version,
    releases: [entry, ...prior].slice(0, maxReleases),
  };
}

export function formatReleaseIndex(index: ReleaseIndex): string {
  return `${JSON.stringify(index, null, 2)}\n`;
}
