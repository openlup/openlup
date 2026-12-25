// Capability-aware OpenLup installation doctor checks.
// Kernel exports never import this file.
import { existsSync, lstatSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { declaredSymbolMaturity } from "../agent-context-cli/declarations.js";
import {
  installedPackageRoots,
  owningLock,
  readSortedEntries,
  readText,
  type InstalledPackage,
} from "../agent-context-cli/packages.js";
import { scanApplicationImports } from "./importScanner.js";
import { resolveSubpathTypesEntrypoint } from "./releaseIndex.js";
import {
  asciiCompare,
  isRecord,
  sortedUnique,
  type DoctorDeprecationHit,
  type DoctorOptionalCheck,
  type DoctorReport,
  type RunDoctorOptions,
} from "./types.js";

type NodeVersionFloor = readonly [number, number, number];

function parseNodeVersion(version: string): NodeVersionFloor {
  const cleaned = version.trim().replace(/^v/u, "");
  const match = /^(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:[+-].*)?$/u.exec(cleaned);
  if (!match) return [0, 0, 0];
  return [Number(match[1]), Number(match[2] ?? 0), Number(match[3] ?? 0)];
}

function compareNodeVersions(a: NodeVersionFloor, b: NodeVersionFloor): number {
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
}

function formatNodeFloor(floor: NodeVersionFloor): string {
  return floor[1] === 0 && floor[2] === 0 ? `>=${floor[0]}` : `>=${floor.join(".")}`;
}

function requiredNodeFloor(packages: readonly InstalledPackage[]): NodeVersionFloor {
  let floor: NodeVersionFloor = [24, 0, 0];
  for (const pkg of packages) {
    try {
      const parsed = JSON.parse(pkg.manifest) as { engines?: { node?: unknown } };
      const spec = parsed.engines?.node;
      if (typeof spec === "string") {
        for (const match of spec.matchAll(/>=\s*(\d+(?:\.\d+){0,2})/gu)) {
          const candidate = parseNodeVersion(match[1]!);
          if (compareNodeVersions(candidate, floor) > 0) floor = candidate;
        }
      }
    } catch { /* ignore malformed engines */ }
  }
  return floor;
}

function detectOptionalChecks(root: string, appManifest: Record<string, unknown> | undefined): {
  verify: DoctorOptionalCheck;
  settings: DoctorOptionalCheck;
  recipes: DoctorOptionalCheck;
} {
  const scripts = isRecord(appManifest?.scripts) ? appManifest.scripts : {};
  const scriptValues = Object.entries(scripts)
    .filter((entry): entry is [string, string] => typeof entry[1] === "string");

  // verify
  const observationFiles = ["application-observations.mjs", "application-observations.ts", "application-observations.js"];
  const foundObservation = observationFiles.find((file) => existsSync(join(root, file)));
  const verifyScript = scriptValues.find(([, command]) => /\bopenlup\s+verify\b/u.test(command));
  const verify: DoctorOptionalCheck = foundObservation
    ? { status: "configured", detail: `Found ${foundObservation}; run npx --no -- openlup verify --app ./${foundObservation}` }
    : verifyScript
      ? { status: "configured", detail: `Configured via npm script "${verifyScript[0]}"` }
      : { status: "skipped", reason: "not_configured" };

  // settings
  const settingsFiles = ["owned/settings-host.ts", "owned/settings-host.mjs", "owned/settings-host.js"];
  const foundSettings = settingsFiles.find((file) => existsSync(join(root, file)));
  const settingsScript = scriptValues.find(([, command]) => /\bopenlup\s+settings\b/u.test(command));
  const settings: DoctorOptionalCheck = foundSettings
    ? { status: "configured", detail: `Found ${foundSettings}; run npx --no -- openlup settings check --app ./${foundSettings}` }
    : settingsScript
      ? { status: "configured", detail: `Configured via npm script "${settingsScript[0]}"` }
      : { status: "skipped", reason: "not_configured" };

  // recipes
  const adaptersRoot = join(root, "owned", "adapters");
  let recipeCount = 0;
  if (existsSync(adaptersRoot) && !lstatSync(adaptersRoot).isSymbolicLink() && lstatSync(adaptersRoot).isDirectory()) {
    const queue = [adaptersRoot];
    let visited = 0;
    while (queue.length > 0 && visited < 200) {
      const dir = queue.pop()!;
      visited++;
      for (const entry of readSortedEntries(dir)) {
        const full = join(dir, entry.name);
        const st = lstatSync(full);
        if (st.isSymbolicLink()) continue;
        if (st.isDirectory()) queue.push(full);
        else if (st.isFile() && (entry.name === "recipe.json" || entry.name === ".openlup-provenance.json")) {
          recipeCount++;
        }
      }
    }
  }
  const recipes: DoctorOptionalCheck = recipeCount > 0
    ? { status: "configured", detail: `Found ${recipeCount} recipe manifest/provenance file(s) under owned/adapters; run npx --no -- openlup recipe verify <path>` }
    : { status: "skipped", reason: "not_configured" };

  return { verify, settings, recipes };
}

export function runDoctor(options: RunDoctorOptions): DoctorReport {
  const root = resolve(options.root);
  const appManifestRaw = readText(join(root, "package.json"));
  let appManifest: Record<string, unknown> | undefined;
  const parityIssues: string[] = [];
  const versions: Record<string, { declared?: string; locked?: string; installed?: string }> = {};

  if (appManifestRaw !== undefined) {
    try {
      const parsed = JSON.parse(appManifestRaw);
      if (isRecord(parsed)) appManifest = parsed;
      else parityIssues.push("package.json must be a JSON object.");
    } catch (error) {
      parityIssues.push(`package.json is invalid JSON: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  // Gather declared @openlup/* specs from package.json
  const declaredSpecs = new Map<string, string>();
  if (appManifest) {
    for (const field of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]) {
      const section = appManifest[field];
      if (!isRecord(section)) continue;
      for (const [name, spec] of Object.entries(section)) {
        if (!name.startsWith("@openlup/") || typeof spec !== "string") continue;
        declaredSpecs.set(name, spec);
        versions[name] = { ...(versions[name] ?? {}), declared: spec };
      }
    }
  }

  // Inspect installed packages
  let installed: InstalledPackage[] = [];
  try {
    installed = installedPackageRoots(root).map(({ name, root: pkgRoot }) => {
      const manifest = readText(join(pkgRoot, "package.json"));
      if (!manifest) throw new Error(`Invalid installed package manifest: ${pkgRoot}`);
      const parsed = JSON.parse(manifest) as { name?: string; version?: string };
      if (parsed.name !== name || typeof parsed.version !== "string" || !parsed.version) {
        throw new Error(`Invalid installed package manifest: ${pkgRoot}`);
      }
      return { name, version: parsed.version, root: pkgRoot, manifest };
    });
  } catch (error) {
    parityIssues.push(error instanceof Error ? error.message : String(error));
  }

  for (const pkg of installed) {
    versions[pkg.name] = { ...(versions[pkg.name] ?? {}), installed: pkg.version };
  }

  // Check declared specs for missing installations and exact version parity
  const parityPackageNames = sortedUnique([...declaredSpecs.keys(), ...installed.map((pkg) => pkg.name)]);
  const installedVersionSet = new Set(installed.map((pkg) => pkg.version));
  if (installed.length === 0) {
    if (!parityIssues.length) parityIssues.push("No installed @openlup/* packages found.");
  } else if (installedVersionSet.size > 1) {
    parityIssues.push(`Mixed installed @openlup/* versions: ${installed.map((pkg) => `${pkg.name}@${pkg.version}`).join(", ")}`);
  }

  for (const name of parityPackageNames) {
    const info = versions[name]!;
    if (info.declared && !info.installed) {
      parityIssues.push(`Declared ${name}@${info.declared} is not installed in node_modules.`);
    }
    if (info.declared && info.installed && !info.declared.startsWith("file:")) {
      if (info.declared !== info.installed) {
        parityIssues.push(`package.json declares ${name}@${info.declared}, but installed version is ${info.installed}; pin exact matching @openlup/* versions.`);
      }
    }
  }

  // Check owning package-lock.json parity
  try {
    const lock = owningLock(root);
    if (lock) {
      for (const pkg of installed) {
        const installedPath = relative(lock.root, pkg.root).split(sep).join("/");
        const entry = lock.entries[installedPath];
        const locked = entry?.link && entry.resolved ? lock.entries[entry.resolved]?.version : entry?.version;
        if (locked) {
          versions[pkg.name] = { ...(versions[pkg.name] ?? {}), locked };
        }
        if (!locked) {
          parityIssues.push(`Owning package-lock.json has no version entry for ${pkg.name} at ${installedPath}.`);
        } else if (locked !== pkg.version) {
          parityIssues.push(`package-lock.json (${locked}) disagrees with installed ${pkg.name} (${pkg.version}).`);
        }
      }
    }
  } catch (error) {
    parityIssues.push(error instanceof Error ? error.message : String(error));
  }

  const versionParityStatus: "passed" | "failed" = parityIssues.length === 0 ? "passed" : "failed";

  // Node engine compatibility (full major.minor.patch >= floor from installed packages)
  const runtimeVersion = options.nodeVersion ?? process.versions.node;
  const minFloor = requiredNodeFloor(installed);
  const actualVersion = parseNodeVersion(runtimeVersion);
  const nodeOk = compareNodeVersions(actualVersion, minFloor) >= 0;
  const requiredFloor = formatNodeFloor(minFloor);
  const nodeEngine = {
    status: (nodeOk ? "passed" : "failed") as "passed" | "failed",
    runtimeVersion,
    required: requiredFloor,
    ...(nodeOk ? {} : { issue: `Node.js ${runtimeVersion} does not satisfy required ${requiredFloor}.` }),
  };

  // Source scan: forbidden deep imports + deprecations in use
  const scan = scanApplicationImports(root);
  const forbiddenDeepImports = {
    status: (scan.deepImports.length === 0 ? "passed" : "failed") as "passed" | "failed",
    violations: scan.deepImports,
  };

  // Check every imported symbol against installed .d.ts @deprecated tags
  const deprecationHits: DoctorDeprecationHit[] = [];
  const seenDeprecation = new Set<string>();
  const entrypointCache = new Map<string, { pkgRoot: string; entrypoint: string } | null>();
  const maturityCache = new Map<string, { deprecated?: true } | undefined>();

  for (const imp of scan.imports) {
    if (imp.symbols.length === 0) continue;
    let resolved = entrypointCache.get(imp.subpath);
    if (resolved === undefined) {
      const pkg = installed.find((item) => imp.subpath === item.name || imp.subpath.startsWith(`${item.name}/`));
      const entrypoint = pkg ? resolveSubpathTypesEntrypoint(pkg, imp.subpath) : undefined;
      resolved = pkg && entrypoint ? { pkgRoot: pkg.root, entrypoint } : null;
      entrypointCache.set(imp.subpath, resolved);
    }
    if (!resolved) continue;
    for (const symbol of imp.symbols) {
      const cacheKey = `${resolved.entrypoint}\0${symbol}`;
      if (!maturityCache.has(cacheKey)) {
        maturityCache.set(cacheKey, declaredSymbolMaturity(resolved.pkgRoot, resolved.entrypoint, symbol));
      }
      if (maturityCache.get(cacheKey)?.deprecated === true) {
        const hitKey = `${imp.file}:${imp.line}:${imp.subpath}:${symbol}`;
        if (!seenDeprecation.has(hitKey)) {
          seenDeprecation.add(hitKey);
          deprecationHits.push({ file: imp.file, line: imp.line, subpath: imp.subpath, symbol });
        }
      }
    }
  }
  deprecationHits.sort((a, b) =>
    asciiCompare(a.file, b.file) || a.line - b.line || asciiCompare(a.subpath, b.subpath) || asciiCompare(a.symbol, b.symbol),
  );

  const optional = detectOptionalChecks(root, appManifest);
  const blocked =
    versionParityStatus === "failed" ||
    nodeEngine.status === "failed" ||
    forbiddenDeepImports.status === "failed";

  const version = installedVersionSet.size === 1 ? [...installedVersionSet][0]! : null;
  const resolvedReceiptPath = options.receiptPath
    ? (isAbsolute(options.receiptPath) ? options.receiptPath : resolve(root, options.receiptPath))
    : undefined;

  const report: DoctorReport = {
    formatVersion: 1,
    verdict: blocked ? "blocked" : "ready",
    version,
    packages: installed.map((pkg) => pkg.name).sort(asciiCompare),
    checks: {
      versionParity: {
        status: versionParityStatus,
        versions: Object.fromEntries(Object.entries(versions).sort(([a], [b]) => asciiCompare(a, b))),
        issues: parityIssues,
      },
      nodeEngine,
      forbiddenDeepImports,
      deprecationsInUse: {
        status: deprecationHits.length === 0 ? "passed" : "warn",
        count: deprecationHits.length,
        items: deprecationHits,
      },
      verify: optional.verify,
      settings: optional.settings,
      recipes: optional.recipes,
    },
    deprecationsInUse: deprecationHits,
    ...(resolvedReceiptPath ? { receiptPath: relative(root, resolvedReceiptPath).split(sep).join("/") } : {}),
  };

  if (resolvedReceiptPath) {
    mkdirSync(dirname(resolvedReceiptPath), { recursive: true });
    writeFileSync(resolvedReceiptPath, `${JSON.stringify({ ...report, generatedAt: new Date().toISOString() }, null, 2)}\n`, "utf8");
  }

  return report;
}
