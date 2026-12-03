// Shared contracts and helpers for upgrade impact analysis, doctor checks, and AGENTS.md sync.
// Kernel exports never import this file.

export const AGENTS_RULES_BEGIN = "<!-- BEGIN:openlup-agent-rules -->";
export const AGENTS_RULES_END = "<!-- END:openlup-agent-rules -->";

export type ReleaseIndexSettingsDelta = {
  added: string[];
  removed: string[];
  changed: string[];
};

export type ReleaseIndexChange = {
  kind: "action_required" | "deprecation" | "fix" | "feature";
  audience?: "npm" | "starter";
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
  subpathsRemoved?: string[];
  symbolsAdded: string[];
  symbolsRemoved?: string[];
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

export type ImportKind =
  | "named"
  | "namespace"
  | "default"
  | "side-effect"
  | "reexport-named"
  | "reexport-namespace"
  | "reexport-wildcard"
  | "dynamic"
  | "require";

export type ScannedImport = {
  file: string;
  line: number;
  subpath: string;
  kind: ImportKind;
  symbols: string[];
};

export type WildcardReexport = {
  file: string;
  line: number;
  subpath: string;
};

export type DeepImportViolation = {
  file: string;
  line: number;
  specifier: string;
};

export type ScanImportsResult = {
  scannedFiles: number;
  imports: ScannedImport[];
  wildcardReexports: WildcardReexport[];
  deepImports: DeepImportViolation[];
};

export type ActionRequiredMatch = {
  file: string;
  line: number;
  subpath: string;
  symbol?: string;
  kind: "action_required" | "deprecation" | "symbol_deprecated" | "symbol_removed" | "subpath_removed" | "wildcard_reexport";
  version: string;
  summary: string;
  migration?: string;
  docRef?: string;
};

export type FreeFixMatch = {
  version: string;
  subpath?: string;
  symbol?: string;
  summary: string;
  matchedFiles: string[];
  docRef?: string;
};

export type OptInOpportunity = {
  version: string;
  kind: "subpath_added" | "feature" | "starter_entries";
  domain: string;
  subpath?: string;
  symbol?: string;
  summary: string;
  inActiveDomain: boolean;
  docRef?: string;
  starterEntriesCount?: number;
};

export type SqlAndSettingsDelta = {
  sqlAdded: string[];
  settingsDelta: ReleaseIndexSettingsDelta;
  railNote?: string;
  portableAdvisories?: unknown[];
};

export type AnalyzeUpgradeImpactOptions = {
  root: string;
  from: string;
  to?: string;
  manifestPath?: string;
  rail?: "managed" | "native";
  excludeStarter?: boolean;
  includeDormant?: boolean;
};

export type UpgradeImpactReport = {
  formatVersion: 1;
  from: string;
  to: string;
  hops: string[];
  missingIntermediateHops: boolean;
  rail?: "managed" | "native";
  excludeStarter: boolean;
  includeDormant: boolean;
  scannedFiles: number;
  importedSubpaths: string[];
  importedDomains: string[];
  wildcardReexports: WildcardReexport[];
  hiddenStarterEntriesCount: number;
  hiddenDormantSubpathsCount: number;
  actionRequiredOnYourImports: ActionRequiredMatch[];
  freeFixesOnYourImports: FreeFixMatch[];
  newOptInInYourDomains: OptInOpportunity[];
  sqlAndSettingsDelta: SqlAndSettingsDelta;
};

export type DoctorCheckStatus = "passed" | "failed" | "warn" | "skipped" | "configured";

export type DoctorDeprecationHit = {
  file: string;
  line: number;
  subpath: string;
  symbol: string;
};

export type DoctorOptionalCheck =
  | { status: "skipped"; reason: "not_configured" }
  | { status: "configured"; detail: string };

export type DoctorReport = {
  formatVersion: 1;
  verdict: "ready" | "blocked";
  version: string | null;
  packages: string[];
  checks: {
    versionParity: {
      status: "passed" | "failed";
      versions: Record<string, { declared?: string; locked?: string; installed?: string }>;
      issues: string[];
    };
    nodeEngine: {
      status: "passed" | "failed";
      runtimeVersion: string;
      required: string;
      issue?: string;
    };
    forbiddenDeepImports: {
      status: "passed" | "failed";
      violations: DeepImportViolation[];
    };
    deprecationsInUse: {
      status: "passed" | "warn";
      count: number;
      items: DoctorDeprecationHit[];
    };
    verify: DoctorOptionalCheck;
    settings: DoctorOptionalCheck;
    recipes: DoctorOptionalCheck;
  };
  deprecationsInUse: DoctorDeprecationHit[];
  receiptPath?: string;
};

export type RunDoctorOptions = {
  root: string;
  receiptPath?: string;
  nodeVersion?: string;
};

export type SyncAgentsMdOptions = {
  root: string;
  check?: boolean;
};

export type SyncAgentsMdResult = {
  formatVersion: 1;
  path: string;
  status: "up_to_date" | "updated" | "drift";
  action: "none" | "create" | "update" | "append";
  changed: boolean;
};

export const asciiCompare = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0);
export const sortedUnique = (values: Iterable<string>): string[] => [...new Set(values)].sort(asciiCompare);
export const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
export const isStringArray = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === "string");
