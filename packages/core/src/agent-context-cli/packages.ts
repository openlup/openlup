// Opt-in development tool helpers for locating and validating installed @openlup/* packages.
// Kernel exports never import this file.
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { findPackageJSON } from "node:module";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

export type InstalledPackage = { name: string; version: string; root: string; manifest: string };
export type LockEntry = { version?: string; link?: boolean; resolved?: string };

export const GUIDE_FILE_BYTES = 200_000;

export function readSortedEntries(directory: string) {
  return readdirSync(directory, { withFileTypes: true }).sort((left, right) =>
    left.name < right.name ? -1 : left.name > right.name ? 1 : 0,
  );
}

export function readText(path: string): string | undefined {
  try { return readFileSync(path, "utf8"); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
}

// Shared only by the development CLI/MCP modules, never a kernel/package export.
export function installedPackageRoots(cwd: string): { name: string; root: string }[] {
  const application = readText(join(cwd, "package.json"));
  const names = new Set<string>(["@openlup/core"]);
  if (application) {
    const manifest = JSON.parse(application) as Record<string, unknown>;
    for (const field of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]) {
      const dependencies = manifest[field];
      if (typeof dependencies !== "object" || dependencies === null || Array.isArray(dependencies)) continue;
      for (const name of Object.keys(dependencies)) if (name.startsWith("@openlup/")) names.add(name);
    }
  } else {
    // Retain standalone installations without an application manifest. Do not enumerate
    // an ancestor's scope: it may contain packages belonging only to another app.
    const scope = join(cwd, "node_modules", "@openlup");
    if (existsSync(scope)) for (const entry of readdirSync(scope, { withFileTypes: true })) {
      if (entry.isDirectory() || entry.isSymbolicLink()) names.add(`@openlup/${entry.name}`);
    }
  }
  return [...names].sort().flatMap(name => {
    if (!/^@openlup\/[a-z0-9][a-z0-9-]*$/u.test(name)) throw new Error(`Invalid declared OpenLup package name: ${name}`);
    let manifestPath: string | undefined;
    try {
      // Node resolves self-references before node_modules. Admit only an installed
      // lexical location, without evaluating code or requiring a manifest export.
      manifestPath = findPackageJSON(name, join(resolve(cwd), "package.json"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ERR_MODULE_NOT_FOUND") throw error;
    }
    if (!manifestPath) {
      if (name !== "@openlup/core") return [];
      throw new Error("No installed @openlup/core found for this application; @openlup/core is required. Install Core with an npm node_modules layout; unsupported package-manager layouts cannot be searched.");
    }
    const root = dirname(manifestPath);
    if (!root.endsWith(`${sep}node_modules${sep}${name.split("/").join(sep)}`)) {
      throw new Error(`Installed dependency lookup for ${name} resolved outside node_modules; source self-references are not installed package evidence. Run from an application root with installed @openlup/* packages.`);
    }
    return [{ name, root }];
  });
}

export function owningLock(cwd: string): { root: string; entries: Record<string, LockEntry> } | undefined {
  const applicationRoot = resolve(cwd);
  let root = applicationRoot;
  while (true) {
    const lock = readText(join(root, "package-lock.json"));
    if (lock) {
      const entries = (JSON.parse(lock) as { packages?: Record<string, LockEntry> }).packages;
      const applicationPath = relative(root, applicationRoot).split(sep).join("/");
      if (root === applicationRoot || (entries && Object.hasOwn(entries, applicationPath))) {
        if (!entries) throw new Error("Unsupported npm lockfile: use an npm lockfile with a packages map");
        return { root, entries };
      }
    }
    const parent = dirname(root);
    if (parent === root) return undefined;
    root = parent;
  }
}

export function selectedPackages(cwd: string): InstalledPackage[] {
  const packages = installedPackageRoots(cwd).map(({ name, root }) => {
    const manifest = readText(join(root, "package.json"));
    if (!manifest) throw new Error(`Invalid installed package manifest: ${root}`);
    const parsed = JSON.parse(manifest) as { name?: string; version?: string };
    if (parsed.name !== name || typeof parsed.version !== "string" || !parsed.version) throw new Error(`Invalid installed package manifest: ${root}`);
    return { name, version: parsed.version, root, manifest };
  });
  const versions = new Set(packages.map((item) => item.version));
  if (versions.size !== 1) throw new Error(`Mixed @openlup/* versions: ${packages.map((item) => `${item.name}@${item.version}`).join(", ")}`);
  const lock = owningLock(cwd);
  if (lock) {
    for (const item of packages) {
      const installedPath = relative(lock.root, item.root).split(sep).join("/");
      const entry = lock.entries[installedPath];
      const locked = entry?.link && entry.resolved ? lock.entries[entry.resolved]?.version : entry?.version;
      if (!locked) throw new Error(`Owning npm lockfile has no package version for ${item.name} at ${installedPath}; reinstall the declared set from the owning npm workspace`);
      if (locked !== item.version) throw new Error(`Lockfile and installed package disagree: ${item.name} (${locked} vs ${item.version})`);
    }
  }
  return packages.sort((left, right) => left.name.localeCompare(right.name));
}

export function isContainedRegularFile(packageRoot: string, realRoot: string, candidate: string): boolean {
  const rel = relative(packageRoot, candidate);
  if (!rel || isAbsolute(rel)) return false;
  const segments = rel.split(sep);
  if (segments.some((segment) => !segment || segment === "." || segment === "..")) return false;
  let current = packageRoot;
  for (let index = 0; index < segments.length; index++) {
    current = join(current, segments[index]!);
    if (!existsSync(current)) return false;
    const state = lstatSync(current);
    if (state.isSymbolicLink()) return false;
    const isLast = index === segments.length - 1;
    if (isLast) {
      if (!state.isFile() || state.size > GUIDE_FILE_BYTES) return false;
    } else if (!state.isDirectory()) {
      return false;
    }
  }
  const realCandidate = realpathSync(candidate);
  return realCandidate.startsWith(`${realRoot}${sep}`);
}
