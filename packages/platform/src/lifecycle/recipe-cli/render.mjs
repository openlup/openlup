// Human-readable output formatters for `openlup recipe` subcommands.

import { SEAM_NOT_CALLED_WARNING, SEAM_OTHER_USE } from "./starterSeams.mjs";

export function renderListText(report) {
  const sourceLabel = report.catalogPath ?? "built-in platform";
  const header = `recipe list: ${report.filteredCount}/${report.totalCount} provider(s) (${sourceLabel})`;
  if (report.recipes.length === 0) {
    return `${header}\nNo recipes matched the supplied filter(s).`;
  }
  const rows = report.recipes.map((r) => {
    const tierTag = r.tier === 2 ? "T2" : "T3";
    const rangeOrImport = r.tier === 2 ? r.importPath : r.openlupPlatformRange;
    return `  - [${tierTag}] ${r.id.padEnd(32)} [${String(r.status).padEnd(12)}] ${r.displayName} (${rangeOrImport})`;
  });
  return `${header}\n${rows.join("\n")}\nInstall any Tier 3 recipe: npx --no -- openlup recipe add <id> --verify`;
}

export function renderShowText(report) {
  if (report.tier === 2 && report.provider) {
    const p = report.provider;
    return [
      `recipe show: ${p.id} (Tier 2 built-in)`,
      `Name: ${p.displayName}`,
      `Summary: ${p.summary}`,
      `Import path: ${p.importPath}`,
      `Capability tags: ${(p.capabilityTags ?? []).join(", ") || "none"}`,
      ...(p.wiring
        ? [`Starter seam: ${p.wiring.starterSeam} (${p.wiring.starterMountSymbol}) -> ${p.wiring.factoryExport}`]
        : []),
      ...(p.testSetup ? [`Test setup: ${p.testSetup}`] : []),
      `Install: ${report.installCommand}`,
    ].join("\n");
  }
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
          ...(report.stages.typecheck
            ? [
                `TypeScript typecheck: ${report.stages.typecheck.state} (${report.stages.typecheck.filesChecked} file(s) in ${report.stages.typecheck.durationMs}ms)`,
              ]
            : []),
          `Stages 1-3 tests: ${report.stages.stages1to3Tests.state} (${report.stages.stages1to3Tests.numPassedTests}/${report.stages.stages1to3Tests.numTotalTests} passed in ${report.stages.stages1to3Tests.durationMs}ms)`,
          ...(report.stages.nativeLoad.state === "loads" ? ["Native Node load: PASS"] : []),
          ...(report.stages.nativeLoad.state === "failed"
            ? [`Native Node load: WARN (${report.stages.nativeLoad.reason})`, report.stages.nativeLoad.output, `Fix: ${report.stages.nativeLoad.fix}`].filter(Boolean)
            : []),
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

function renderSeamNotes(supports, warnings) {
  const notes = supports.filter((support) => support?.status === "unknown").map((support) => `NOTE ${support.code}: ${support.message}`);
  return [
    ...warnings.map((w) => `WARN ${w.code} (${w.recipeId}): ${w.message}`),
    ...(warnings.some((w) => w.code === SEAM_NOT_CALLED_WARNING) ? [SEAM_OTHER_USE] : []),
    ...new Set(notes),
  ];
}

export function renderAddText(report, renderFinding) {
  const lines = [
    `recipe add: ${report.state} (${report.recipeId})`,
    ...renderSeamNotes([report.seamSupport], report.warnings),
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

export function renderPlanText(report, renderFinding) {
  const lines = [
    `recipe plan: ${report.state} (env=${report.env}, ${report.recipes.length} provider(s))`,
    ...renderSeamNotes(report.starterSeams.map((s) => s.seamSupport), report.warnings),
    `Providers: ${report.recipes.map((r) => `${r.id} [T${r.tier}]`).join(", ")}`,
    `Egress origins (${report.egressOrigins.length}): ${report.egressOrigins.join(", ") || "none"}`,
  ];
  for (const seam of report.starterSeams) {
    if (seam.testSetup) lines.push(`${seam.recipeId} (${seam.configTypeExport}): ${seam.testSetup}`);
  }
  for (const target of ["adapter", "webhook", "browser"]) {
    const vars = report.envVars[target] ?? [];
    if (vars.length > 0) {
      lines.push(
        `Env (${target}): ${vars.map((v) => `${v.envSuggestion}${v.required ? "" : "?"}${v.secret ? " [secret]" : ""}`).join(", ")}`,
      );
    }
  }
  const cspKeys = Object.keys(report.csp);
  if (cspKeys.length > 0) {
    lines.push(`CSP (${report.env}): ${cspKeys.map((k) => `${k}: ${report.csp[k].join(" ")}`).join("; ")}`);
  }
  if (report.webhookRoutes.length > 0) {
    lines.push(
      `Webhook routes: ${report.webhookRoutes.map((w) => `${w.method} ${w.suggestedPath} (${w.ackStatus})`).join(", ")}`,
    );
  }
  const seams = report.starterSeams.filter((s) => s.seamSupport.status !== "not-called");
  if (seams.length > 0) {
    lines.push(
      `Starter seams: ${seams.map((s) => `${s.starterSeam}#${s.starterMountSymbol} <- ${s.recipeId}`).join(", ")}`,
    );
  }
  if (report.findings.length > 0) {
    lines.push("", ...report.findings.map(renderFinding));
  }
  return lines.join("\n");
}

export function renderDoctorText(report, renderFinding) {
  const lines = [
    `recipe doctor: ${report.state} (${report.installedCount} installed, ${report.wiredCount} wired, strictStage4=${report.strictStage4})`,
    `Adapters dir: ${report.adaptersDir}${report.seamRoot ? ` | Seam root: ${report.seamRoot}` : ""}`,
  ];
  if (report.recipes.length === 0) {
    lines.push("No installed recipes discovered from provenance records.");
  } else {
    for (const r of report.recipes) {
      const cspLabel = r.cspRequired ? (r.cspWired ? "wired" : "MISSING") : "n/a";
      const statusTag = r.broken
        ? "BROKEN"
        : `wired=${r.wired}, csp=${cspLabel}, tree=${r.treeIntegrity}, stage4=${r.liveQualificationStatus}${r.seamSupport ? `, seam=${r.seamSupport.status}` : ""}`;
      lines.push(`  - ${r.recipeId} (${r.dest}) [${statusTag}]`);
      if (r.seamSupport?.status === "unknown") lines.push(`    NOTE ${r.seamSupport.code}: ${r.seamSupport.message}`);
    }
  }
  if (report.warnings.length > 0) {
    lines.push("", ...report.warnings.map((w) => `WARN ${w.code} (${w.recipeId}): ${w.message}`));
  }
  if (report.findings.length > 0) {
    lines.push("", ...report.findings.map(renderFinding));
  }
  return lines.join("\n");
}
