import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, cpSync, existsSync, lstatSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, relative, resolve } from "node:path";
import { env as processEnvironment } from "node:process";
import { fileURLToPath } from "node:url";
import { packageBuildPlan } from "./packages/package-build.ts";
import { PACKAGES_CONFIG_PATH, parsePackagesConfig } from "./packages/package-manifest-policy.ts";

const require = createRequire(import.meta.url);

export function incrementalBuildPlan(root, directories, inventory = readFileSync(join(root, PACKAGES_CONFIG_PATH), "utf8")) {
  const packages = parsePackagesConfig(inventory).packages.filter(entry => entry.publish);
  const selected = directories?.map(directory => {
    const entry = packages.find(candidate => candidate.directory === directory);
    if (!entry) throw new Error(`package-build: unavailable package ${directory}`);
    return entry;
  }) ?? packages;
  return packageBuildPlan(root, selected, packages);
}

export const TSBUILDINFO_FILENAME = ".tsbuildinfo-build";
export const BUILD_FINGERPRINT_FILENAME = ".tsbuildinfo-build.fingerprint";
export const BUILD_STAT_FILENAME = ".tsbuildinfo-build.stat";
export const STAT_RACY_WINDOW_MS = 1000;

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

function hasMatchingSourceFile(srcRelSet, relDistPath) {
  if (relDistPath.endsWith(".json")) {
    return srcRelSet.has(relDistPath);
  }
  const matchedSuffix = EMITTED_CODE_SUFFIXES.find((suffix) => relDistPath.endsWith(suffix));
  if (!matchedSuffix) {
    return false;
  }
  const stem = relDistPath.slice(0, -matchedSuffix.length);
  return SOURCE_CANDIDATE_EXTENSIONS.some((ext) => srcRelSet.has(`${stem}${ext}`));
}

function toSortedRelativeEntries(baseDir, files) {
  return files
    .map((file) => ({ file, rel: relative(baseDir, file).split("\\").join("/") }))
    .sort((left, right) => (left.rel < right.rel ? -1 : left.rel > right.rel ? 1 : 0));
}

export function hasOrphanDistFiles(packageDir, { srcFiles, distFiles } = {}) {
  const srcDir = join(packageDir, "src");
  const distDir = join(packageDir, "dist");
  if (!existsSync(distDir)) return false;
  const resolvedDistFiles = distFiles ?? listFilesRecursive(distDir);
  if (resolvedDistFiles.length === 0) return false;
  const resolvedSrcFiles = srcFiles ?? listFilesRecursive(srcDir);
  const srcRelSet = new Set(resolvedSrcFiles.map((file) => relative(srcDir, file).split("\\").join("/")));
  for (const file of resolvedDistFiles) {
    const rel = relative(distDir, file).split("\\").join("/");
    if (!hasMatchingSourceFile(srcRelSet, rel)) {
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
export function computePackageBuildInputHash(packageDir, { tscBin, upstreamBuildInfos = [], lockfilePath, rootDir, srcFiles } = {}) {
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
  const srcEntries = toSortedRelativeEntries(srcDir, srcFiles ?? listFilesRecursive(srcDir));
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

export function computePackageBuildOutputHash(packageDir, { distFiles } = {}) {
  const absDir = resolve(packageDir);
  const tsbuildinfoPath = join(absDir, TSBUILDINFO_FILENAME);
  if (!existsSync(tsbuildinfoPath)) return null;
  const distDir = join(absDir, "dist");
  if (!existsSync(distDir)) return null;
  const distEntries = toSortedRelativeEntries(distDir, distFiles ?? listFilesRecursive(distDir));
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
 * Metadata-only stat digest for skipping full byte hashing on quiescent builds.
 * Fails closed (returns null) if any file is missing, unreadable, or a symlink.
 * Only trusted alongside a post-racy-window verified content fingerprint so
 * same-millisecond or same-size in-place edits always fall back to SHA-256.
 */
export function computePackageBuildStatDigest(packageDir, {
  tscBin,
  upstreamBuildInfos = [],
  lockfilePath,
  rootDir,
  srcFiles,
  distFiles,
} = {}) {
  const absDir = resolve(packageDir);
  const baseRoot = rootDir ? resolve(rootDir) : absDir;
  const tsbuildinfoPath = join(absDir, TSBUILDINFO_FILENAME);
  const distDir = join(absDir, "dist");
  const srcDir = join(absDir, "src");
  if (!existsSync(tsbuildinfoPath) || !existsSync(distDir)) return null;

  const hash = createHash("sha256");
  hash.update("stat-v1\0");
  hash.update(`node:${process.version}\0`);
  let maxFileMtimeMs = 0;

  const addFileStat = (tag, filePath, allowSymlink = false) => {
    let st;
    try {
      st = allowSymlink ? statSync(filePath) : lstatSync(filePath);
    } catch {
      return false;
    }
    if (!st.isFile()) return false;
    const latestTimestampMs = Math.max(st.mtimeMs, st.ctimeMs);
    if (latestTimestampMs > maxFileMtimeMs) maxFileMtimeMs = latestTimestampMs;
    hash.update(`${tag}:${st.size}:${st.mtimeMs}:${st.ctimeMs}\0`);
    return true;
  };

  if (tscBin && existsSync(tscBin)) {
    const resolvedTsc = resolve(tscBin);
    const tscPkgJson = resolve(resolvedTsc, "..", "..", "package.json");
    if (existsSync(tscPkgJson)) {
      if (!addFileStat("tsc-pkg", tscPkgJson, true)) return null;
    } else if (!addFileStat("tsc-bin", resolvedTsc, true)) {
      return null;
    }
  } else {
    hash.update("tsc:absent\0");
  }

  const resolvedLockfile = lockfilePath ?? findNearestNodeModulesLockfile(absDir);
  if (resolvedLockfile && existsSync(resolvedLockfile)) {
    if (!addFileStat("lockfile", resolvedLockfile, true)) return null;
  } else {
    hash.update("lockfile:absent\0");
  }

  for (const file of ["package.json", "tsconfig.build.json", TSBUILDINFO_FILENAME]) {
    if (!addFileStat(`meta:${file}`, join(absDir, file))) return null;
  }

  const srcEntries = toSortedRelativeEntries(srcDir, srcFiles ?? listFilesRecursive(srcDir));
  hash.update(`src-count:${srcEntries.length}\0`);
  for (const { file, rel } of srcEntries) {
    if (!addFileStat(`src:${rel}`, file)) return null;
  }

  const distEntries = toSortedRelativeEntries(distDir, distFiles ?? listFilesRecursive(distDir));
  if (distEntries.length === 0) return null;
  hash.update(`dist-count:${distEntries.length}\0`);
  for (const { file, rel } of distEntries) {
    if (!addFileStat(`dist:${rel}`, file)) return null;
  }

  const upstreamEntries = upstreamBuildInfos
    .map((file) => {
      const abs = resolve(file);
      return { abs, rel: relative(baseRoot, abs).split("\\").join("/") };
    })
    .sort((left, right) => (left.rel < right.rel ? -1 : left.rel > right.rel ? 1 : 0));
  for (const { abs, rel } of upstreamEntries) {
    if (!addFileStat(`upstream:${rel}`, abs)) return null;
  }

  return { statDigest: hash.digest("hex"), maxFileMtimeMs };
}

/**
 * Content-addressed build input + output fingerprint for skipping no-op `tsc --incremental`
 * spawns. Hashes actual bytes of config, manifest, all `src/` files, upstream files
 * (transitive prerequisite `.tsbuildinfo-build` + `package.json`), installed lockfile/compiler metadata, and
 * emitted `dist/` bytes + `.tsbuildinfo-build` so any edit, deletion, truncation, or
 * dependency install always triggers a rebuild.
 */
export function computePackageBuildFingerprint(packageDir, options = {}) {
  const inputHash = computePackageBuildInputHash(packageDir, options);
  if (inputHash === null) return null;
  const outputHash = computePackageBuildOutputHash(packageDir, options);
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
  const statPath = join(absDir, BUILD_STAT_FILENAME);
  if (existsSync(distDir) || existsSync(tsbuildinfoPath) || existsSync(fingerprintPath)) {
    return false;
  }
  rmSync(statPath, { force: true });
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
  const srcDir = join(absDir, "src");
  const distDir = join(absDir, "dist");
  const tsbuildinfoPath = join(absDir, TSBUILDINFO_FILENAME);
  const fingerprintPath = join(absDir, BUILD_FINGERPRINT_FILENAME);
  const statPath = join(absDir, BUILD_STAT_FILENAME);
  const tscBin = options.tscBin ?? require.resolve("typescript/bin/tsc");
  const upstreamBuildInfos = options.upstreamBuildInfos ?? [];
  const noCache = options.force === true || (options.env ?? processEnvironment).OPENLUP_PREFLIGHT_NO_CACHE === "1";
  const nowMs = typeof options.nowMs === "number" && Number.isFinite(options.nowMs) ? options.nowMs : Date.now();

  let resetReason = null;
  const distFiles = existsSync(distDir) ? listFilesRecursive(distDir) : [];
  const srcFiles = existsSync(srcDir) ? listFilesRecursive(srcDir) : [];
  if (distFiles.length === 0 && existsSync(tsbuildinfoPath)) {
    rmSync(tsbuildinfoPath, { force: true });
    rmSync(fingerprintPath, { force: true });
    rmSync(statPath, { force: true });
    resetReason = "stale-tsbuildinfo";
  } else if (hasOrphanDistFiles(absDir, { srcFiles, distFiles })) {
    rmSync(distDir, { recursive: true, force: true });
    rmSync(tsbuildinfoPath, { force: true });
    rmSync(fingerprintPath, { force: true });
    rmSync(statPath, { force: true });
    resetReason = "orphan-dist";
  }

  if (resetReason === null && existsSync(fingerprintPath)) {
    let stored = null;
    try {
      stored = readFileSync(fingerprintPath, "utf8").trim();
    } catch { /* fall through */ }

    const statOptions = {
      tscBin,
      upstreamBuildInfos,
      lockfilePath: options.lockfilePath,
      rootDir: options.rootDir,
      srcFiles,
      distFiles,
    };
    const currentStat = !noCache && stored ? computePackageBuildStatDigest(absDir, statOptions) : null;
    if (currentStat && existsSync(statPath)) {
      try {
        const parsed = JSON.parse(readFileSync(statPath, "utf8"));
        if (
          parsed
          && parsed.schemaVersion === 1
          && parsed.verifiedAfterRacy === true
          && parsed.contentFingerprint === stored
          && parsed.statDigest === currentStat.statDigest
          && typeof parsed.verifiedAtMs === "number"
          && currentStat.maxFileMtimeMs <= parsed.verifiedAtMs - STAT_RACY_WINDOW_MS
          && nowMs >= parsed.verifiedAtMs
        ) {
          return { packageDir: absDir, resetReason: null, skipped: true, seeded: false, statFastPath: true };
        }
      } catch { /* fall through to content SHA-256 */ }
    }

    const current = computePackageBuildFingerprint(absDir, statOptions);
    if (current !== null && stored !== null) {
      if (!noCache && stored === current) {
        if (currentStat && nowMs - currentStat.maxFileMtimeMs >= STAT_RACY_WINDOW_MS) {
          try {
            writeFileSync(
              statPath,
              `${JSON.stringify({
                schemaVersion: 1,
                verifiedAfterRacy: true,
                verifiedAtMs: nowMs,
                contentFingerprint: stored,
                statDigest: currentStat.statDigest,
              })}\n`,
              "utf8",
            );
          } catch { /* stat fast-path is an optional local optimization */ }
        }
        return { packageDir: absDir, resetReason: null, skipped: true, seeded: false, statFastPath: false };
      }
      const [, storedOutputs] = stored.split(":");
      const [, currentOutputs] = current.split(":");
      // Whenever emitted dist/ or .tsbuildinfo-build drifted (deleted, truncated, or edited),
      // drop .tsbuildinfo-build even if src/ also changed so tsc re-emits every missing output.
      if (storedOutputs && storedOutputs !== currentOutputs) {
        rmSync(tsbuildinfoPath, { force: true });
        rmSync(fingerprintPath, { force: true });
        rmSync(statPath, { force: true });
        resetReason = "stale-dist";
      }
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
    return { packageDir: absDir, resetReason: null, skipped: true, seeded: true, statFastPath: false };
  }

  rmSync(statPath, { force: true });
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

  return { packageDir: absDir, resetReason, skipped: false, seeded: false, statFastPath: false };
}

export function buildPackagesIncremental(options = {}) {
  const rootDir = resolve(options.rootDir ?? join(fileURLToPath(new URL(".", import.meta.url)), ".."));
  const seedRootDir = options.seedRootDir ? resolve(options.seedRootDir) : undefined;
  const { order, upstream } = incrementalBuildPlan(rootDir, options.packages, options.inventory);
  const results = [];
  for (const { name, directory } of order) {
    const absPkg = resolve(rootDir, directory);
    const files = [...upstream.get(name)].flatMap(dir => [join(dir, TSBUILDINFO_FILENAME), join(dir, "package.json")]);
    const upstreamBuildInfos = files.map(file => join(rootDir, file));
    const seedPackageDir = seedRootDir ? resolve(seedRootDir, directory) : undefined;
    const seedUpstreamBuildInfos = seedRootDir ? files.map(file => join(seedRootDir, file)) : [];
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
