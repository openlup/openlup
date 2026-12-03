// Core 4-bucket upgrade impact analyzer.
// Kernel exports never import this file.
import { resolve } from "node:path";
import { scanApplicationImports } from "./importScanner.js";
import {
  domainOfSubpath,
  exportedSymbolsForSubpath,
  loadPortableAdvisories,
  loadReleaseIndex,
} from "./releaseIndex.js";
import { compareSemver, SEMVER_PATTERN } from "./semver.js";
import {
  asciiCompare,
  sortedUnique,
  type ActionRequiredMatch,
  type AnalyzeUpgradeImpactOptions,
  type FreeFixMatch,
  type OptInOpportunity,
  type SqlAndSettingsDelta,
  type UpgradeImpactReport,
} from "./types.js";

export function analyzeUpgradeImpact(options: AnalyzeUpgradeImpactOptions): UpgradeImpactReport {
  const root = resolve(options.root);
  const excludeStarter = options.excludeStarter === true;
  const includeDormant = options.includeDormant === true;
  const rail = options.rail;

  if (!SEMVER_PATTERN.test(options.from)) {
    throw new Error(`Invalid --from version: ${options.from}`);
  }
  const { index, packages } = loadReleaseIndex(root, options.manifestPath);
  const to = options.to ?? index.currentVersion;
  if (!SEMVER_PATTERN.test(to)) {
    throw new Error(`Invalid --to version: ${to}`);
  }
  if (compareSemver(options.from, to) > 0) {
    throw new Error(`--from (${options.from}) must not be greater than --to (${to})`);
  }

  const selectedReleases = index.releases
    .filter((entry) => compareSemver(entry.version, options.from) > 0 && compareSemver(entry.version, to) <= 0)
    .sort((a, b) => compareSemver(a.version, b.version));

  const hops = selectedReleases.map((entry) => entry.version);
  let missingIntermediateHops = false;
  if (compareSemver(to, options.from) > 0) {
    if (selectedReleases.length === 0) {
      missingIntermediateHops = true;
    } else {
      if (selectedReleases[0]!.previousVersion !== null && selectedReleases[0]!.previousVersion !== options.from) {
        missingIntermediateHops = true;
      }
      for (let i = 1; i < selectedReleases.length; i++) {
        if (selectedReleases[i]!.previousVersion !== selectedReleases[i - 1]!.version) {
          missingIntermediateHops = true;
        }
      }
      if (selectedReleases[selectedReleases.length - 1]!.version !== to) {
        missingIntermediateHops = true;
      }
    }
  }

  const scan = scanApplicationImports(root);
  const importedSubpaths = sortedUnique(scan.imports.map((item) => item.subpath));
  const importedDomains = sortedUnique(importedSubpaths.map(domainOfSubpath));
  const importedDomainSet = new Set(importedDomains);
  const subpathSymbolCache = new Map<string, Set<string>>();

  const actionRequired: ActionRequiredMatch[] = [];
  const freeFixes: FreeFixMatch[] = [];
  const optIn: OptInOpportunity[] = [];
  const seenAction = new Set<string>();
  const addAction = (match: ActionRequiredMatch): void => {
    const key = `${match.file}:${match.line}:${match.subpath}:${match.symbol ?? ""}:${match.kind}:${match.version}:${match.summary}`;
    if (seenAction.has(key)) return;
    seenAction.add(key);
    actionRequired.push(match);
  };

  const railMatches = (changeRail?: "managed" | "native" | "both"): boolean =>
    !rail || !changeRail || changeRail === "both" || changeRail === rail;

  const filesBySubpath = new Map<string, string[]>();
  const filesByDomain = new Map<string, string[]>();
  for (const imp of scan.imports) {
    const list = filesBySubpath.get(imp.subpath) ?? [];
    list.push(imp.file);
    filesBySubpath.set(imp.subpath, list);
    const domain = domainOfSubpath(imp.subpath);
    const domainList = filesByDomain.get(domain) ?? [];
    domainList.push(imp.file);
    filesByDomain.set(domain, domainList);
  }

  let hiddenStarterEntriesCount = 0;
  let hiddenDormantSubpathsCount = 0;

  for (const release of selectedReleases) {
    const docRef = `docs/guide/upgrade/v${release.version.replaceAll(".", "-")}.md`;
    const deprecatedSet = new Set(release.symbolsDeprecated);
    const removedSymbolsSet = new Set(release.symbolsRemoved ?? []);
    const removedSubpathsSet = new Set(release.subpathsRemoved ?? []);

    // Match static imports against removed subpaths, removed symbols, and deprecated symbols.
    for (const imp of scan.imports) {
      if (removedSubpathsSet.has(imp.subpath)) {
        addAction({
          file: imp.file,
          line: imp.line,
          subpath: imp.subpath,
          kind: "subpath_removed",
          version: release.version,
          summary: `Subpath \`${imp.subpath}\` was removed in ${release.version}.`,
          docRef,
        });
      }
      for (const symbol of imp.symbols) {
        if (removedSymbolsSet.has(symbol)) {
          addAction({
            file: imp.file,
            line: imp.line,
            subpath: imp.subpath,
            symbol,
            kind: "symbol_removed",
            version: release.version,
            summary: `Symbol \`${symbol}\` from \`${imp.subpath}\` was removed in ${release.version}.`,
            docRef,
          });
        }
        if (deprecatedSet.has(symbol)) {
          addAction({
            file: imp.file,
            line: imp.line,
            subpath: imp.subpath,
            symbol,
            kind: "symbol_deprecated",
            version: release.version,
            summary: `Symbol \`${symbol}\` from \`${imp.subpath}\` is deprecated as of ${release.version}.`,
            docRef,
          });
        }
      }
      if ((imp.kind === "namespace" || imp.kind === "dynamic" || imp.kind === "reexport-namespace" || imp.kind === "require") && deprecatedSet.size > 0) {
        const exported = exportedSymbolsForSubpath(packages, imp.subpath, subpathSymbolCache);
        for (const symbol of release.symbolsDeprecated) {
          if (exported.has(symbol)) {
            addAction({
              file: imp.file,
              line: imp.line,
              subpath: imp.subpath,
              symbol,
              kind: "symbol_deprecated",
              version: release.version,
              summary: `Opaque (${imp.kind}) import of \`${imp.subpath}\` exposes deprecated symbol \`${symbol}\` (${release.version}).`,
              docRef,
            });
          }
        }
      }
    }

    // Never silently miss wildcard re-exports (`export *` barrels).
    const releaseHasRisk =
      release.actionRequired ||
      deprecatedSet.size > 0 ||
      removedSymbolsSet.size > 0 ||
      removedSubpathsSet.size > 0;
    if (releaseHasRisk) {
      for (const wildcard of scan.wildcardReexports) {
        addAction({
          file: wildcard.file,
          line: wildcard.line,
          subpath: wildcard.subpath,
          kind: "wildcard_reexport",
          version: release.version,
          summary: `Wildcard \`export *\` re-export of \`${wildcard.subpath}\` hides downstream symbol usage from static analysis; audit consumers for ${release.version} changes.`,
          docRef,
        });
      }
    }

    // Match structured changes[] when present in a release-index entry.
    for (const change of release.changes ?? []) {
      if (!railMatches(change.rail)) continue;
      if (excludeStarter && change.audience === "starter") {
        hiddenStarterEntriesCount++;
        continue;
      }
      const changeDomain = change.domain ?? (change.subpath ? domainOfSubpath(change.subpath) : undefined);
      if (change.kind === "action_required" || change.kind === "deprecation") {
        for (const imp of scan.imports) {
          const subpathMatch = change.subpath ? imp.subpath === change.subpath : (changeDomain ? domainOfSubpath(imp.subpath) === changeDomain : false);
          if (!subpathMatch) continue;
          const symbolMatch =
            !change.symbol ||
            imp.symbols.includes(change.symbol) ||
            imp.kind === "namespace" ||
            imp.kind === "dynamic" ||
            imp.kind === "require" ||
            imp.kind === "reexport-namespace" ||
            imp.kind === "reexport-wildcard";
          if (!symbolMatch) continue;
          addAction({
            file: imp.file,
            line: imp.line,
            subpath: imp.subpath,
            ...(change.symbol ? { symbol: change.symbol } : {}),
            kind: change.kind,
            version: release.version,
            summary: change.summary,
            ...(change.migration ? { migration: change.migration } : {}),
            docRef: change.docRef ?? docRef,
          });
        }
      } else if (change.kind === "fix") {
        const matched = change.subpath
          ? sortedUnique(filesBySubpath.get(change.subpath) ?? [])
          : changeDomain
            ? sortedUnique(filesByDomain.get(changeDomain) ?? [])
            : [];
        if (matched.length > 0) {
          freeFixes.push({
            version: release.version,
            ...(change.subpath ? { subpath: change.subpath } : {}),
            ...(change.symbol ? { symbol: change.symbol } : {}),
            summary: change.summary,
            matchedFiles: matched,
            docRef: change.docRef ?? docRef,
          });
        }
      } else if (change.kind === "feature") {
        const domain = changeDomain ?? "platform";
        const inActiveDomain = importedDomainSet.has(domain);
        if (inActiveDomain || includeDormant) {
          optIn.push({
            version: release.version,
            kind: "feature",
            domain,
            ...(change.subpath ? { subpath: change.subpath } : {}),
            ...(change.symbol ? { symbol: change.symbol } : {}),
            summary: change.summary,
            inActiveDomain,
            docRef: change.docRef ?? docRef,
          });
        }
      }
    }

    // New opt-in subpaths in adopter's active domains (or all domains when includeDormant=true).
    for (const subpath of release.subpathsAdded) {
      const domain = domainOfSubpath(subpath);
      const inActiveDomain = importedDomainSet.has(domain);
      if (inActiveDomain || includeDormant) {
        optIn.push({
          version: release.version,
          kind: "subpath_added",
          domain,
          subpath,
          summary: `New subpath \`${subpath}\` added in ${release.version}.`,
          inActiveDomain,
          docRef,
        });
      } else {
        hiddenDormantSubpathsCount++;
      }
    }

    if (release.starterEntriesCount > 0) {
      if (excludeStarter) {
        hiddenStarterEntriesCount += release.starterEntriesCount;
      } else {
        optIn.push({
          version: release.version,
          kind: "starter_entries",
          domain: "starter",
          summary: `${release.starterEntriesCount} starter-specific entry(ies) in ${release.version} (pass --exclude-starter to hide).`,
          inActiveDomain: false,
          starterEntriesCount: release.starterEntriesCount,
          docRef,
        });
      }
    }
  }

  // Deterministic ordering across all buckets.
  actionRequired.sort((a, b) =>
    asciiCompare(a.file, b.file) ||
    a.line - b.line ||
    asciiCompare(a.subpath, b.subpath) ||
    asciiCompare(a.symbol ?? "", b.symbol ?? "") ||
    asciiCompare(a.kind, b.kind) ||
    compareSemver(a.version, b.version),
  );
  freeFixes.sort((a, b) =>
    compareSemver(a.version, b.version) ||
    asciiCompare(a.subpath ?? "", b.subpath ?? "") ||
    asciiCompare(a.summary, b.summary),
  );
  optIn.sort((a, b) =>
    asciiCompare(a.domain, b.domain) ||
    compareSemver(a.version, b.version) ||
    asciiCompare(a.subpath ?? "", b.subpath ?? "") ||
    asciiCompare(a.summary, b.summary),
  );

  // Aggregate Bucket 4: SQL and settings delta across all hops.
  const sqlAdded = sortedUnique(selectedReleases.flatMap((release) => release.sqlAdded));
  const settingsAdded = new Set<string>();
  const settingsRemoved = new Set<string>();
  const settingsChanged = new Set<string>();
  for (const release of selectedReleases) {
    for (const key of release.settingsDelta.added) {
      settingsAdded.add(key);
      settingsRemoved.delete(key);
      settingsChanged.delete(key);
    }
    for (const key of release.settingsDelta.changed) {
      if (!settingsAdded.has(key)) settingsChanged.add(key);
    }
    for (const key of release.settingsDelta.removed) {
      if (settingsAdded.has(key)) {
        settingsAdded.delete(key);
      } else {
        settingsChanged.delete(key);
        settingsRemoved.add(key);
      }
    }
  }

  const portableAdvisories = loadPortableAdvisories(packages, options.from, to);
  const sqlAndSettingsDelta: SqlAndSettingsDelta = {
    sqlAdded,
    settingsDelta: {
      added: sortedUnique(settingsAdded),
      removed: sortedUnique(settingsRemoved),
      changed: sortedUnique(settingsChanged),
    },
    ...(rail === "managed" && sqlAdded.length > 0
      ? {
          railNote:
            "Managed rail: apply newly shipped SQL migrations through your application's managed migration chain without rewriting published bytes, and rehearse schema cutover in staging before rollout.",
        }
      : {}),
    ...(portableAdvisories !== undefined ? { portableAdvisories } : {}),
  };

  return {
    formatVersion: 1,
    from: options.from,
    to,
    hops,
    missingIntermediateHops,
    ...(rail ? { rail } : {}),
    excludeStarter,
    includeDormant,
    scannedFiles: scan.scannedFiles,
    importedSubpaths,
    importedDomains,
    wildcardReexports: scan.wildcardReexports,
    hiddenStarterEntriesCount,
    hiddenDormantSubpathsCount,
    actionRequiredOnYourImports: actionRequired,
    freeFixesOnYourImports: freeFixes,
    newOptInInYourDomains: optIn,
    sqlAndSettingsDelta,
  };
}
