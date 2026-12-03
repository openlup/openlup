// Human-readable output formatters for `openlup recipe` subcommands.

export function renderListText(report) {
  const header = `recipe list: ${report.filteredCount}/${report.totalCount} recipe(s) (${report.catalogPath})`;
  if (report.recipes.length === 0) {
    return `${header}\nNo recipes matched the supplied filter(s).`;
  }
  const rows = report.recipes.map(
    (r) => `  - ${r.id.padEnd(32)} [${r.status.padEnd(12)}] ${r.displayName} (${r.openlupPlatformRange})`,
  );
  return `${header}\n${rows.join("\n")}\nInstall any recipe: npx --no -- openlup recipe add <id> --verify`;
}

export function renderShowText(report) {
  const m = report.manifest;
  return [
    `recipe show: ${m.id} (${m.status})`,
    `Name: ${m.displayName}`,
    `Summary: ${m.summary}`,
    `Platform range: ${m.openlupPlatformRange} (tested against ${m.testedAgainstPlatformVersion})`,
    `SDK policy: ${m.sdkPolicy} | Webhook auth: ${m.webhookAuth} | Browser surface: ${m.browserSurface?.kind ?? "none"}`,
    `Egress origins: ${m.egressOrigins.join(", ")}`,
    `Contract imports: ${m.contractImports.join(", ")}`,
    `Conformance runner: ${m.conformanceRunner.importPath}#${m.conformanceRunner.exportName}${m.conformanceRunner.mode ? ` (mode: ${m.conformanceRunner.mode})` : ""}`,
    `Files (${m.files.allFiles.length}): ${m.files.allFiles.join(", ")}`,
    `Install: ${report.installCommand}`,
    `Live qualification: ${m.liveQualification.status} (${m.liveQualification.checklist})`,
  ].join("\n");
}

export function renderVerifyText(report, renderFinding) {
  const lines = [
    `recipe verify: ${report.state}${report.recipeId ? ` (${report.recipeId})` : ""}`,
    `Path: ${report.path}`,
    ...(report.recipeTreeSha256 ? [`Tree SHA-256: ${report.recipeTreeSha256} (${report.provenanceState})`] : []),
    ...(report.stages
      ? [
          `Manifest & inventory: ${report.stages.manifest.passed ? "PASS" : "FAIL"}`,
          `recipe-contract static isolation: ${report.stages.staticIsolation.passed ? "PASS" : "FAIL"} (${report.stages.staticIsolation.filesScanned} runtime file(s))`,
          `Platform compatibility: ${report.stages.platformCompatibility.state} (${report.stages.platformCompatibility.note})`,
          `Stages 1-3 tests: ${report.stages.stages1to3Tests.state} (${report.stages.stages1to3Tests.numPassedTests}/${report.stages.stages1to3Tests.numTotalTests} passed in ${report.stages.stages1to3Tests.durationMs}ms)`,
        ]
      : []),
    ...(report.liveQualificationBoundary ? [report.liveQualificationBoundary] : []),
    ...report.findings.map(renderFinding),
  ];
  return lines.join("\n");
}

export function renderScaffoldText(report, renderFinding) {
  const lines = [
    `recipe scaffold: ${report.state} (${report.recipeId})`,
    `Destination: ${report.dest}`,
    `Files created: ${report.filesCreated} | Tree SHA-256: ${report.recipeTreeSha256}`,
    `Reference exemplar: ${report.exemplarRef}`,
    `Conformance runner: ${report.conformanceRunner.importPath}#${report.conformanceRunner.exportName}`,
    `Provenance: ${report.provenancePath}`,
    `Verify offline: ${report.verifyCommand}`,
    `Live qualification: complete ${report.liveQualificationChecklist} before enabling live traffic.`,
  ];
  if (report.verification) {
    lines.push("", renderVerifyText(report.verification, renderFinding));
  }
  return lines.join("\n");
}

export function renderAddText(report, renderFinding) {
  const lines = [
    `recipe add: ${report.state} (${report.recipeId})`,
    `Destination: ${report.dest}`,
    `Files copied: ${report.filesCopied} | Tree SHA-256: ${report.recipeTreeSha256}`,
    `Provenance: ${report.provenancePath}`,
    `Verify offline: ${report.verifyCommand}`,
    `Live qualification: complete ${report.liveQualificationChecklist} before enabling live traffic.`,
  ];
  if (report.verification) {
    lines.push("", renderVerifyText(report.verification, renderFinding));
  }
  return lines.join("\n");
}
