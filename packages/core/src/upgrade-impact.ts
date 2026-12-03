// Opt-in development tool for upgrade impact analysis, capability-aware doctor checks,
// and idempotent AGENTS.md rule sync. Kernel exports never import this file.
export {
  AGENTS_RULES_BEGIN,
  AGENTS_RULES_END,
  type ActionRequiredMatch,
  type AnalyzeUpgradeImpactOptions,
  type DeepImportViolation,
  type DoctorCheckStatus,
  type DoctorDeprecationHit,
  type DoctorOptionalCheck,
  type DoctorReport,
  type FreeFixMatch,
  type ImportKind,
  type OptInOpportunity,
  type ReleaseIndex,
  type ReleaseIndexChange,
  type ReleaseIndexEntry,
  type ReleaseIndexSettingsDelta,
  type RunDoctorOptions,
  type ScanImportsResult,
  type ScannedImport,
  type SqlAndSettingsDelta,
  type SyncAgentsMdOptions,
  type SyncAgentsMdResult,
  type UpgradeImpactReport,
  type WildcardReexport,
} from "./upgrade-impact/types.js";
export { compareSemver } from "./upgrade-impact/semver.js";
export { extractImportsFromSource, scanApplicationImports } from "./upgrade-impact/importScanner.js";
export { domainOfSubpath } from "./upgrade-impact/releaseIndex.js";
export { analyzeUpgradeImpact } from "./upgrade-impact/impactAnalyzer.js";
export { runDoctor } from "./upgrade-impact/doctor.js";
export { renderManagedAgentsBlock, syncAgentsMd } from "./upgrade-impact/agentsSync.js";
export { formatDoctorText, formatUpgradeImpactMarkdown } from "./upgrade-impact/formatter.js";
