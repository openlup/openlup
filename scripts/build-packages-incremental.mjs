import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, cpSync, existsSync, lstatSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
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
 * Content-addressed build input hash (location-independent across checkouts when
 * `rootDir` is supplied). Hashes Node version, compiler metadata, lockfile stat,
 * package manifest, build tsconfig, all `src/` files, and upstream `.tsbuildinfo-build`
 * + `package.json` bytes.
 */
export function computePackageBuildInputHash(packageDir, { tscBin, upstreamBuildInfos = [], lockfilePath, rootDir } = {}) {
  const absDir = resolve(packageDir);
  const baseRoot = rootDir ? resolve(rootDir) : absDir;
  const inputHash = createHash("sha256");
  inputHash.update("v4\0");
  inputHash.update(`node:${process.version}\0`);
  if (tscBin && existsSync(tscBin)) {
    const resolvedTsc = resolve(tscBin);
    const tscPkgJson = resolve(resolvedTsc, "..", "..", "package.json");
    if (existsSync(tscPkgJson)) {
      inputHash.update("tsc-pkg\0");
      inputHash.update(readFileSync(tscPkgJson));
      inputHash.update("\0");
    } else {
      inputHash.update("tsc-bin\0");
      inputHash.update(readFileSync(resolvedTsc));
      inputHash.update("\0");
    }
  } else {
    inputHash.update("tsc:absent\0");
  }
  const resolvedLockfile = lockfilePath ?? findNearestNodeModulesLockfile(absDir);
  if (resolvedLockfile && existsSync(resolvedLockfile)) {
    const lockStat = statSync(resolvedLockfile);
    inputHash.update(`lockfile:${lockStat.size}:${lockStat.mtimeMs}\0`);
  } else {
    inputHash.update("lockfile:absent\0");
  }
  for (const file of ["package.json", "tsconfig.build.json"]) {
    const fullPath = join(absDir, file);
    if (!existsSync(fullPath)) return null;
    inputHash.update(`meta:${file}\0`);
    inputHash.update(readFileSync(fullPath));
    inputHash.update("\0");
  }
  const srcDir = join(absDir, "src");
  const srcEntries = listFilesRecursive(srcDir)
    .map((file) => ({ file, rel: relative(srcDir, file).split("\\").join("/") }))
    .sort((left, right) => (left.rel < right.rel ? -1 : left.rel > right.rel ? 1 : 0));
  inputHash.update(`src-count:${srcEntries.length}\0`);
  for (const { file, rel } of srcEntries) {
    inputHash.update(`src:${rel}\0`);
    inputHash.update(readFileSync(file));
    inputHash.update("\0");
  }
  const upstreamEntries = upstreamBuildInfos
    .map((file) => {
      const abs = resolve(file);
      return { abs, rel: relative(baseRoot, abs).split("\\").join("/") };
    })
    .sort((left, right) => (left.rel < right.rel ? -1 : left.rel > right.rel ? 1 : 0));
  for (const { abs, rel } of upstreamEntries) {
    if (!existsSync(abs)) return null;
    inputHash.update(`upstream:${rel}\0`);
    inputHash.update(readFileSync(abs));
    inputHash.update("\0");
  }
  return inputHash.digest("hex");
}

export function computePackageBuildOutputHash(packageDir) {
  const absDir = resolve(packageDir);
  const tsbuildinfoPath = join(absDir, TSBUILDINFO_FILENAME);
  if (!existsSync(tsbuildinfoPath)) return null;
  const distDir = join(absDir, "dist");
  if (!existsSync(distDir)) return null;
  const distEntries = listFilesRecursive(distDir)
    .map((file) => ({ file, rel: relative(distDir, file).split("\\").join("/") }))
    .sort((left, right) => (left.rel < right.rel ? -1 : left.rel > right.rel ? 1 : 0));
  if (distEntries.length === 0) return null;

  const outputHash = createHash("sha256");
  outputHash.update("v4\0");
  outputHash.update("tsbuildinfo\0");
  outputHash.update(readFileSync(tsbuildinfoPath));
  outputHash.update("\0");
  outputHash.update(`dist-count:${distEntries.length}\0`);
  for (const { file, rel } of distEntries) {
    outputHash.update(`dist:${rel}\0`);
    outputHash.update(readFileSync(file));
    outputHash.update("\0");
  }
  return outputHash.digest("hex");
}

/**
 * Content-addressed build input + output fingerprint for skipping no-op `tsc --incremental`
 * spawns. Hashes actual bytes of config, manifest, all `src/` files, upstream files
 * (core `.tsbuildinfo-build` + `package.json`), installed lockfile/compiler metadata, and
 * emitted `dist/` bytes + `.tsbuildinfo-build` so any edit, deletion, truncation, or
 * dependency install always triggers a rebuild.
 */
export function computePackageBuildFingerprint(packageDir, options = {}) {
  const inputHash = computePackageBuildInputHash(packageDir, options);
  if (inputHash === null) return null;
  const outputHash = computePackageBuildOutputHash(packageDir);
  if (outputHash === null) return null;
  return `${inputHash}:${outputHash}`;
}

function lockfilesMatchExactly(seedLock, targetLock) {
  if (!seedLock && !targetLock) return true;
  if (!seedLock || !targetLock) return false;
  if (!existsSync(seedLock) || !existsSync(targetLock)) return false;
  try {
    if (realpathSync(seedLock) === realpathSync(targetLock)) return true;
    return readFileSync(seedLock).equals(readFileSync(targetLock));
  } catch {
    return false;
  }
}

function containsSymlinkRecursive(dir) {
  if (!lstatSync(dir).isDirectory()) return true;
  const stack = [dir];
  while (stack.length > 0) {
    const current = stack.pop();
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const fullPath = join(current, entry.name);
      if (entry.isSymbolicLink()) return true;
      if (entry.isDirectory()) {
        stack.push(fullPath);
      } else if (!entry.isFile()) {
        return true;
      }
    }
  }
  return false;
}

function trySeedPackageBuild(absDir, seedPackageDir, {
  tscBin,
  upstreamBuildInfos,
  seedUpstreamBuildInfos,
  lockfilePath,
  seedLockfilePath,
  rootDir,
  seedRootDir,
}) {
  const absSeed = resolve(seedPackageDir);
  if (absSeed === absDir) return false;
  const distDir = join(absDir, "dist");
  const tsbuildinfoPath = join(absDir, TSBUILDINFO_FILENAME);
  const fingerprintPath = join(absDir, BUILD_FINGERPRINT_FILENAME);
  if (existsSync(distDir) || existsSync(tsbuildinfoPath) || existsSync(fingerprintPath)) {
    return false;
  }
  const seedDistDir = join(absSeed, "dist");
  const seedTsbuildinfo = join(absSeed, TSBUILDINFO_FILENAME);
  const seedFingerprintPath = join(absSeed, BUILD_FINGERPRINT_FILENAME);
  let targetInput = null;
  let seedOutput = null;
  try {
    if (!existsSync(seedDistDir) || !existsSync(seedTsbuildinfo) || !existsSync(seedFingerprintPath)) {
      return false;
    }
    if (!lstatSync(seedTsbuildinfo).isFile() || containsSymlinkRecursive(seedDistDir)) {
      return false;
    }
    if (hasOrphanDistFiles(absSeed)) return false;

    const resolvedSeedLock = seedLockfilePath ?? findNearestNodeModulesLockfile(absSeed);
    const resolvedTargetLock = lockfilePath ?? findNearestNodeModulesLockfile(absDir);
    if (!lockfilesMatchExactly(resolvedSeedLock, resolvedTargetLock)) return false;

    const seedInput = computePackageBuildInputHash(absSeed, {
      tscBin,
      upstreamBuildInfos: seedUpstreamBuildInfos,
      lockfilePath: resolvedSeedLock,
      rootDir: seedRootDir,
    });
    seedOutput = computePackageBuildOutputHash(absSeed);
    if (!seedInput || !seedOutput) return false;
    const storedSeed = readFileSync(seedFingerprintPath, "utf8").trim();
    if (storedSeed !== `${seedInput}:${seedOutput}`) return false;

    targetInput = computePackageBuildInputHash(absDir, {
      tscBin,
      upstreamBuildInfos,
      lockfilePath: resolvedTargetLock,
      rootDir,
    });
    if (!targetInput || targetInput !== seedInput) return false;
  } catch {
    return false;
  }

  try {
    cpSync(seedDistDir, distDir, { recursive: true });
    copyFileSync(seedTsbuildinfo, tsbuildinfoPath);
    if (computePackageBuildOutputHash(absDir) !== seedOutput) {
      throw new Error("seed output hash mismatch after copy");
    }
    writeFileSync(fingerprintPath, `${targetInput}:${seedOutput}\n`, "utf8");
    return true;
  } catch {
    rmSync(distDir, { recursive: true, force: true });
    rmSync(tsbuildinfoPath, { force: true });
    rmSync(fingerprintPath, { force: true });
    return false;
  }
}

function findNearestNodeModulesLockfile(startDir) {
  let dir = resolve(startDir);
  for (let depth = 0; depth < 6; depth += 1) {
    const candidate = join(dir, "node_modules", ".package-lock.json");
    if (existsSync(candidate)) return candidate;
    const parent = resolve(dir, "..");
    if (parent === dir) break;
    dir = parent;
  }
  return null;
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
  const distFiles = existsSync(distDir) ? listFilesRecursive(distDir) : [];
  if (distFiles.length === 0 && existsSync(tsbuildinfoPath)) {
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
    const current = computePackageBuildFingerprint(absDir, {
      tscBin,
      upstreamBuildInfos,
      lockfilePath: options.lockfilePath,
      rootDir: options.rootDir,
    });
    if (current !== null) {
      try {
        const stored = readFileSync(fingerprintPath, "utf8").trim();
        if (!noCache && stored === current) {
          return { packageDir: absDir, resetReason: null, skipped: true, seeded: false };
        }
        const [, storedOutputs] = stored.split(":");
        const [, currentOutputs] = current.split(":");
        // Whenever emitted dist/ or .tsbuildinfo-build drifted (deleted, truncated, or edited),
        // drop .tsbuildinfo-build even if src/ also changed so tsc re-emits every missing output.
        if (storedOutputs && storedOutputs !== currentOutputs) {
          rmSync(tsbuildinfoPath, { force: true });
          rmSync(fingerprintPath, { force: true });
          resetReason = "stale-dist";
        }
      } catch { /* fall through to tsc */ }
    }
  }

  if (
    !noCache
    && resetReason === null
    && options.seedPackageDir
    && trySeedPackageBuild(absDir, options.seedPackageDir, {
      tscBin,
      upstreamBuildInfos,
      seedUpstreamBuildInfos: options.seedUpstreamBuildInfos ?? [],
      lockfilePath: options.lockfilePath,
      seedLockfilePath: options.seedLockfilePath,
      rootDir: options.rootDir,
      seedRootDir: options.seedRootDir,
    })
  ) {
    return { packageDir: absDir, resetReason: null, skipped: true, seeded: true };
  }

  execFileSync(
    process.execPath,
    [tscBin, "-p", "tsconfig.build.json", "--incremental", "--tsBuildInfoFile", TSBUILDINFO_FILENAME],
    {
      cwd: absDir,
      stdio: options.stdio ?? "inherit",
    },
  );

  const nextFingerprint = computePackageBuildFingerprint(absDir, {
    tscBin,
    upstreamBuildInfos,
    lockfilePath: options.lockfilePath,
    rootDir: options.rootDir,
  });
  if (nextFingerprint !== null) {
    writeFileSync(fingerprintPath, `${nextFingerprint}\n`, "utf8");
  } else {
    rmSync(fingerprintPath, { force: true });
  }

  return { packageDir: absDir, resetReason, skipped: false, seeded: false };
}

export function buildPackagesIncremental(options = {}) {
  const rootDir = resolve(options.rootDir ?? join(fileURLToPath(new URL(".", import.meta.url)), ".."));
  const seedRootDir = options.seedRootDir ? resolve(options.seedRootDir) : undefined;
  const packages = options.packages ?? DEFAULT_INCREMENTAL_PACKAGES;
  const results = [];
  const coreDir = resolve(rootDir, "packages/core");
  const outboxDir = resolve(rootDir, "packages/outbox");
  const platformDir = resolve(rootDir, "packages/platform");
  const coreUpstreams = [
    join(coreDir, TSBUILDINFO_FILENAME),
    join(coreDir, "package.json"),
  ];
  const seedCoreDir = seedRootDir ? resolve(seedRootDir, "packages/core") : undefined;
  const seedCoreUpstreams = seedCoreDir
    ? [join(seedCoreDir, TSBUILDINFO_FILENAME), join(seedCoreDir, "package.json")]
    : [];
  for (const pkg of packages) {
    const absPkg = resolve(rootDir, pkg);
    const hasCoreUpstream = absPkg === outboxDir || absPkg === platformDir;
    const upstreamBuildInfos = hasCoreUpstream ? coreUpstreams : [];
    const seedPackageDir = seedRootDir ? resolve(seedRootDir, pkg) : undefined;
    const seedUpstreamBuildInfos = seedRootDir && hasCoreUpstream ? seedCoreUpstreams : [];
    results.push(buildPackageIncremental(absPkg, {
      ...options,
      rootDir,
      seedRootDir,
      seedPackageDir,
      upstreamBuildInfos,
      seedUpstreamBuildInfos,
    }));
  }
  return results;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  buildPackagesIncremental();
}
