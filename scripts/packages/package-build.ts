/** Shared single-package preparation for preflight and the tag publisher. */
import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { type PackageEntry } from "./package-manifest-policy.ts";

type Manifest = { name?: string; private?: boolean; files?: string[]; scripts?: Record<string, string>; dependencies?: Record<string, string>; peerDependencies?: Record<string, string>; optionalDependencies?: Record<string, string> };
const fields = ["dependencies", "peerDependencies", "optionalDependencies"] as const;
const git = (root: string, args: string[]): string => execFileSync("git", args, { cwd: root, encoding: "utf8" });

/** Resolve the entire selected graph before compiling or clearing any output. */
export function packageBuildPlan(root: string, selected: readonly PackageEntry[], packages: readonly PackageEntry[]) {
  const entries = new Map(packages.map((entry) => [entry.name, entry]));
  const manifests = new Map(packages.map((entry) => [entry.name, JSON.parse(readFileSync(join(root, entry.directory, "package.json"), "utf8")) as Manifest]));
  const order: PackageEntry[] = [], visiting = new Set<string>(), upstream = new Map<string, Set<string>>();
  const visit = (entry: PackageEntry): void => {
    if (visiting.has(entry.name)) throw new Error(`package-build: internal dependency cycle at ${entry.name}`);
    if (upstream.has(entry.name)) return;
    const manifest = manifests.get(entry.name);
    if (manifest?.name !== entry.name) throw new Error(`package-build: identity mismatch in ${entry.directory}`);
    if (entry.publish && manifest.private !== undefined && manifest.private !== false) throw new Error(`package-build: private manifest for publishable package ${entry.name}`);
    const directories = new Set<string>();
    visiting.add(entry.name);
    for (const field of fields) for (const name of Object.keys(manifest[field] ?? {})) {
      if (!name.startsWith("@openlup/")) continue;
      const dependency = entries.get(name);
      if (!dependency || (entry.publish && !dependency.publish)) throw new Error(`package-build: ${entry.name} requires unavailable publishable prerequisite ${name}`);
      visit(dependency);
      directories.add(dependency.directory);
      for (const directory of upstream.get(name)!) directories.add(directory);
    }
    visiting.delete(entry.name); upstream.set(entry.name, directories); order.push(entry);
  };
  for (const entry of selected) visit(entry);
  return { order, manifests, upstream };
}

/** Build declared internal prerequisites once in topological order; cold attempts cannot inherit another pack's dist. */
export function preparePackages(root: string, selected: readonly PackageEntry[], packages: readonly PackageEntry[], cold: boolean): void {
  if (cold) for (const entry of packages) {
    let path = root;
    for (const component of entry.directory.split("/")) {
      path = join(path, component);
      if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error(`package-build: ${entry.directory} has a symlink in its package path`);
    }
    if (git(root, ["status", "--porcelain", "--untracked-files=no", "--", entry.directory]).trim()) throw new Error(`package-build: ${entry.directory} has uncommitted cold cleanup changes`);
  }
  const { order, manifests } = packageBuildPlan(root, selected, packages);
  for (const entry of order) if (git(root, ["status", "--porcelain", "--untracked-files=no", "--", entry.directory]).trim()) throw new Error(`package-build: ${entry.directory} has uncommitted prerequisite changes`);
  if (cold) {
    // The portable package build output is dist/. Refuse another layout instead of claiming a cold proof.
    for (const entry of packages) {
      const output = `${entry.directory}/dist`, path = join(root, output);
      if (entry.publish && !manifests.get(entry.name)!.files?.includes("dist/**")) throw new Error(`package-build: ${entry.name} has no declared dist/** cold build output`);
      if (git(root, ["ls-files", "--", output]).trim()) throw new Error(`package-build: ${output} contains tracked files; cold preparation refuses to delete them`);
      if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error(`package-build: ${output} is a symlink`);
    }
    for (const entry of packages) rmSync(join(root, entry.directory, "dist"), { recursive: true, force: true });
  }
  for (const entry of order) {
    const scripts = manifests.get(entry.name)!.scripts ?? {};
    const prepare = "prepack" in scripts ? "prepack" : "build" in scripts ? "build" : undefined;
    if (prepare) execFileSync("npm", ["run", prepare], { cwd: join(root, entry.directory), stdio: ["ignore", "inherit", "inherit"] });
    if (git(root, ["status", "--porcelain", "--untracked-files=no", "--", entry.directory]).trim()) throw new Error(`package-build: the build rewrote tracked files under ${entry.directory}`);
  }
}

/** Build declared internal prerequisites first; cold attempts cannot inherit another pack's dist. */
export function preparePackage(root: string, selected: PackageEntry, packages: readonly PackageEntry[], cold: boolean): void {
  preparePackages(root, [selected], packages, cold);
}
