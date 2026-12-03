// Human-readable Markdown and text formatters for upgrade-impact and doctor reports.
// Kernel exports never import this file.
import type { DoctorReport, UpgradeImpactReport } from "./types.js";

export function formatUpgradeImpactMarkdown(report: UpgradeImpactReport): string {
  const lines: string[] = [
    `# OpenLup Upgrade Impact (${report.from} -> ${report.to})`,
    "",
    `- **Hops analyzed:** ${report.hops.length ? report.hops.join(" -> ") : "none"}`,
    `- **Application source files scanned:** ${report.scannedFiles}`,
    `- **Imported @openlup/* subpaths:** ${report.importedSubpaths.length}`,
    `- **Wildcard re-exports detected (\`export *\`):** ${report.wildcardReexports.length}`,
  ];
  if (report.rail) lines.push(`- **Rail:** ${report.rail}`);
  if (report.missingIntermediateHops) {
    lines.push("- **Warning:** Release index does not contain every intermediate hop between `--from` and `--to`; inspect release notes for missing versions.");
  }
  if (report.excludeStarter && report.hiddenStarterEntriesCount > 0) {
    lines.push(`- **Starter entries hidden:** ${report.hiddenStarterEntriesCount}`);
  }
  if (!report.includeDormant && report.hiddenDormantSubpathsCount > 0) {
    lines.push(`- **Dormant new-domain subpaths hidden:** ${report.hiddenDormantSubpathsCount} (re-run with \`--include-dormant\` to inspect)`);
  }

  lines.push("", "## 1. Action required on your imports", "");
  if (report.actionRequiredOnYourImports.length === 0) {
    lines.push("No action-required changes matched your static `@openlup/*` imports.");
  } else {
    for (const item of report.actionRequiredOnYourImports) {
      const symbolPart = item.symbol ? ` (${item.symbol})` : "";
      lines.push(`- \`${item.file}:${item.line}\` — \`${item.subpath}\`${symbolPart} [${item.kind}, ${item.version}]: ${item.summary}`);
      if (item.migration) lines.push(`  - Migration: ${item.migration}`);
      if (item.docRef) lines.push(`  - Reference: \`${item.docRef}\``);
    }
  }
  if (report.wildcardReexports.length > 0) {
    lines.push("", "### Wildcard re-exports (`export *`)", "");
    for (const wildcard of report.wildcardReexports) {
      lines.push(`- \`${wildcard.file}:${wildcard.line}\` — wildcard \`export *\` re-export of \`${wildcard.subpath}\``);
    }
  }

  lines.push("", "## 2. Free fixes on your imports", "");
  if (report.freeFixesOnYourImports.length === 0) {
    lines.push("No matched free-fix entries in the release index for your imports.");
  } else {
    for (const fix of report.freeFixesOnYourImports) {
      const target = fix.subpath ? `\`${fix.subpath}\`` : "matched domain";
      lines.push(`- [${fix.version}] ${target}: ${fix.summary} (files: ${fix.matchedFiles.map((f) => `\`${f}\``).join(", ")})`);
    }
  }

  lines.push("", "## 3. New opt-in capabilities in your domains", "");
  if (report.newOptInInYourDomains.length === 0) {
    lines.push("No new opt-in capabilities matched your active domains.");
  } else {
    for (const item of report.newOptInInYourDomains) {
      const scope = item.inActiveDomain ? item.domain : `${item.domain}, dormant`;
      lines.push(`- [${item.version}] (${scope}) ${item.summary}`);
    }
  }

  lines.push("", "## 4. SQL and settings delta", "");
  lines.push(`- **SQL migrations added:** ${report.sqlAndSettingsDelta.sqlAdded.length}`);
  for (const sql of report.sqlAndSettingsDelta.sqlAdded) {
    lines.push(`  - \`${sql}\``);
  }
  const { added, changed, removed } = report.sqlAndSettingsDelta.settingsDelta;
  lines.push(`- **Settings added:** ${added.length}${added.length ? ` (${added.map((k) => `\`${k}\``).join(", ")})` : ""}`);
  lines.push(`- **Settings changed:** ${changed.length}${changed.length ? ` (${changed.map((k) => `\`${k}\``).join(", ")})` : ""}`);
  lines.push(`- **Settings removed:** ${removed.length}${removed.length ? ` (${removed.map((k) => `\`${k}\``).join(", ")})` : ""}`);
  if (report.sqlAndSettingsDelta.railNote) {
    lines.push(`- **Rail note:** ${report.sqlAndSettingsDelta.railNote}`);
  }
  if (report.sqlAndSettingsDelta.portableAdvisories && report.sqlAndSettingsDelta.portableAdvisories.length > 0) {
    lines.push(`- **Portable SQL advisories:** ${report.sqlAndSettingsDelta.portableAdvisories.length} advisory(ies) in this upgrade window from installed \`@openlup/platform/sql/portable-advisories.json\` (inspect JSON output for details).`);
  }

  return `${lines.join("\n")}\n`;
}

export function formatDoctorText(report: DoctorReport): string {
  const lines: string[] = [
    `OpenLup doctor: ${report.verdict}${report.version ? ` (version ${report.version})` : ""}`,
    `- versionParity: ${report.checks.versionParity.status}`,
  ];
  for (const issue of report.checks.versionParity.issues) lines.push(`  * ${issue}`);
  lines.push(`- nodeEngine: ${report.checks.nodeEngine.status} (runtime ${report.checks.nodeEngine.runtimeVersion}, required ${report.checks.nodeEngine.required})`);
  if (report.checks.nodeEngine.issue) lines.push(`  * ${report.checks.nodeEngine.issue}`);
  lines.push(`- forbiddenDeepImports: ${report.checks.forbiddenDeepImports.status} (${report.checks.forbiddenDeepImports.violations.length} violation(s))`);
  for (const v of report.checks.forbiddenDeepImports.violations) {
    lines.push(`  * ${v.file}:${v.line}: ${v.specifier}`);
  }
  lines.push(`- deprecationsInUse: ${report.checks.deprecationsInUse.status} (${report.checks.deprecationsInUse.count} hit(s))`);
  for (const d of report.checks.deprecationsInUse.items) {
    lines.push(`  * ${d.file}:${d.line}: ${d.symbol} from ${d.subpath}`);
  }
  for (const key of ["verify", "settings", "recipes"] as const) {
    const check = report.checks[key];
    lines.push(`- ${key}: ${check.status}${check.status === "skipped" ? ` (${check.reason})` : ` (${check.detail})`}`);
  }
  if (report.receiptPath) lines.push(`Receipt written: ${report.receiptPath}`);
  return `${lines.join("\n")}\n`;
}
