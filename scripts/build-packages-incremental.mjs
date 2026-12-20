import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, relative, resolve } from "node:path";
import { env as processEnvironment } from "node:process";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);

export const DEFAULT_INCREMENTAL_PACKAGES = [
  "packages/core",
  "packages/outbox",
  "packages/platform",
];

export const TSBUILDINFO_FILENAME = ".tsbuildinfo-build";
export const BUILD_FINGERPRINT_FILENAME = ".tsbuildinfo-build.fingerprint";

const EMITTED_CODE_SUFFIXES = [".d.ts.map", ".d.ts", ".js.map", ".js", ".mjs", ".cjs"];
const SOURCE_CANDIDATE_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts"];

function listFilesRecursive(dir) {
  const files = [];
  if (!existsSync(dir)) return files;
  const stack = [dir];
  while (stack.length > 0) {
    const current = stack.pop();
    const entries = readdirSync(current, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(fullPath);
      } else if (entry.isFile() || entry.isSymbolicLink()) {
        files.push(fullPath);
      }
    }
  }
  return files;
}

function hasMatchingSourceFile(srcDir, relDistPath) {
  if (relDistPath.endsWith(".json")) {
    return existsSync(join(srcDir, relDistPath));
  }
  const matchedSuffix = EMITTED_CODE_SUFFIXES.find((suffix) => relDistPath.endsWith(suffix));
  if (!matchedSuffix) {
    return false;
  }
  const stem = relDistPath.slice(0, -matchedSuffix.length);
  return SOURCE_CANDIDATE_EXTENSIONS.some((ext) => existsSync(join(srcDir, `${stem}${ext}`)));
}

export function hasOrphanDistFiles(packageDir) {
  const srcDir = join(packageDir, "src");
  const distDir = join(packageDir, "dist");
  if (!existsSync(distDir)) return false;
  const distFiles = listFilesRecursive(distDir);
  for (const file of distFiles) {
    const rel = relative(distDir, file).split("\\").join("/");
    if (!hasMatchingSourceFile(srcDir, rel)) {
      return true;
    }
  }
  return false;
}

/**
 * Content-addressed build input + output shape fingerprint for skipping no-op `tsc --incremental`
 * spawns. Hashes actual bytes of config, manifest, all `src/` files, and upstream `.tsbuildinfo-build`
 * files so same-millisecond edits never collide, and hashes emitted `dist/` paths + sizes so
 * missing or truncated build outputs always trigger a rebuild.
 */
export function computePackageBuildFingerprint(packageDir, { tscBin, upstreamBuildInfos = [] } = {}) {
  const absDir = resolve(packageDir);
  const inputHash = createHash("sha256");
  inputHash.update("v2\0");
  inputHash.update(`node:${process.version}\0`);
  if (tscBin && existsSync(tscBin)) {
    const tscStat = statSync(tscBin);
    inputHash.update(`tsc:${resolve(tscBin)}:${tscStat.size}:${tscStat.mtimeMs}\0`);
  }
  for (const file of ["package.json", "tsconfig.build.json"]) {
    const fullPath = join(absDir, file);
    if (!existsSync(fullPath)) return null;
    inputHash.update(`meta:${file}\0`);
    inputHash.update(readFileSync(fullPath));
    inputHash.update("\0");
  }
  const srcDir = join(absDir, "src");
  const srcFiles = listFilesRecursive(srcDir).sort();
  inputHash.update(`src-count:${srcFiles.length}\0`);
  for (const file of srcFiles) {
    const rel = relative(srcDir, file).split("\\").join("/");
    inputHash.update(`src:${rel}\0`);
    inputHash.update(readFileSync(file));
    inputHash.update("\0");
  }
  for (const upstream of [...upstreamBuildInfos].sort()) {
    if (!existsSync(upstream)) return null;
    inputHash.update(`upstream:${upstream}\0`);
    inputHash.update(readFileSync(upstream));
    inputHash.update("\0");
  }
  const tsbuildinfoPath = join(absDir, TSBUILDINFO_FILENAME);
  if (!existsSync(tsbuildinfoPath)) return null;
  const distDir = join(absDir, "dist");
  if (!existsSync(distDir)) return null;
  const distFiles = listFilesRecursive(distDir).sort();
  if (distFiles.length === 0) return null;

  const outputHash = createHash("sha256");
  outputHash.update("v2\0");
  outputHash.update("tsbuildinfo\0");
  outputHash.update(readFileSync(tsbuildinfoPath));
  outputHash.update("\0");
  outputHash.update(`dist-count:${distFiles.length}\0`);
  for (const file of distFiles) {
    const rel = relative(distDir, file).split("\\").join("/");
    const info = statSync(file);
    outputHash.update(`dist:${rel}:${info.size}\0`);
  }
  return `${inputHash.digest("hex")}:${outputHash.digest("hex")}`;
}

export function buildPackageIncremental(packageDir, options = {}) {
  const absDir = resolve(packageDir);
  const distDir = join(absDir, "dist");
  const tsbuildinfoPath = join(absDir, TSBUILDINFO_FILENAME);
  const fingerprintPath = join(absDir, BUILD_FINGERPRINT_FILENAME);
  const tscBin = options.tscBin ?? require.resolve("typescript/bin/tsc");
  const upstreamBuildInfos = options.upstreamBuildInfos ?? [];
  const noCache = options.force === true || (options.env ?? processEnvironment).OPENLUP_PREFLIGHT_NO_CACHE === "1";

  let resetReason = null;
  if (!existsSync(distDir) && existsSync(tsbuildinfoPath)) {
    rmSync(tsbuildinfoPath, { force: true });
    rmSync(fingerprintPath, { force: true });
    resetReason = "stale-tsbuildinfo";
  } else if (hasOrphanDistFiles(absDir)) {
    rmSync(distDir, { recursive: true, force: true });
    rmSync(tsbuildinfoPath, { force: true });
    rmSync(fingerprintPath, { force: true });
    resetReason = "orphan-dist";
  }

  if (resetReason === null && existsSync(fingerprintPath)) {
    const current = computePackageBuildFingerprint(absDir, { tscBin, upstreamBuildInfos });
    if (current !== null) {
      try {
        const stored = readFileSync(fingerprintPath, "utf8").trim();
        if (!noCache && stored === current) {
          return { packageDir: absDir, resetReason: null, skipped: true };
        }
        const [storedInputs, storedOutputs] = stored.split(":");
        const [currentInputs, currentOutputs] = current.split(":");
        // Inputs are unchanged but dist/ or .tsbuildinfo-build drifted (e.g. deleted dist file):
        // drop .tsbuildinfo-build so tsc --incremental re-emits missing outputs.
        if (storedInputs && storedInputs === currentInputs && storedOutputs !== currentOutputs) {
          rmSync(tsbuildinfoPath, { force: true });
          rmSync(fingerprintPath, { force: true });
          resetReason = "stale-dist";
        }
      } catch { /* fall through to tsc */ }
    }
  }

  execFileSync(
    process.execPath,
    [tscBin, "-p", "tsconfig.build.json", "--incremental", "--tsBuildInfoFile", TSBUILDINFO_FILENAME],
    {
      cwd: absDir,
      stdio: options.stdio ?? "inherit",
    },
  );

  const nextFingerprint = computePackageBuildFingerprint(absDir, { tscBin, upstreamBuildInfos });
  if (nextFingerprint !== null) {
    writeFileSync(fingerprintPath, `${nextFingerprint}\n`, "utf8");
  } else {
    rmSync(fingerprintPath, { force: true });
  }

  return { packageDir: absDir, resetReason, skipped: false };
}

export function buildPackagesIncremental(options = {}) {
  const rootDir = resolve(options.rootDir ?? join(fileURLToPath(new URL(".", import.meta.url)), ".."));
  const packages = options.packages ?? DEFAULT_INCREMENTAL_PACKAGES;
  const results = [];
  const coreBuildInfo = resolve(rootDir, "packages/core", TSBUILDINFO_FILENAME);
  for (const pkg of packages) {
    const absPkg = resolve(rootDir, pkg);
    const upstreamBuildInfos = pkg === "packages/outbox" || pkg === "packages/platform"
      ? [coreBuildInfo]
      : [];
    results.push(buildPackageIncremental(absPkg, { ...options, upstreamBuildInfos }));
  }
  return results;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  buildPackagesIncremental();
}
