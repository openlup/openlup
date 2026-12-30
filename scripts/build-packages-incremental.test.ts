import { existsSync, lstatSync, mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  BUILD_FINGERPRINT_FILENAME,
  BUILD_STAT_FILENAME,
  STAT_RACY_WINDOW_MS,
  TSBUILDINFO_FILENAME,
  buildPackageIncremental,
  buildPackagesIncremental,
  hasOrphanDistFiles,
} from "./build-packages-incremental.mjs";

const tempDirs: string[] = [];

function createTempPackage(): string {
  const dir = mkdtempSync(join(tmpdir(), "openlup-inc-build-"));
  tempDirs.push(dir);
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(join(dir, "package.json"), '{"type":"module"}\n');
  writeFileSync(
    join(dir, "tsconfig.build.json"),
    JSON.stringify(
      {
        compilerOptions: {
          target: "ES2022",
          module: "NodeNext",
          moduleResolution: "NodeNext",
          strict: true,
          declaration: true,
          declarationMap: true,
          sourceMap: false,
          rootDir: "src",
          outDir: "dist",
          resolveJsonModule: true,
        },
        include: ["src/**/*.ts"],
      },
      null,
      2,
    ),
  );
  writeFileSync(join(dir, "src/index.ts"), 'export const answer = 42;\nexport * from "./extra.js";\n');
  writeFileSync(join(dir, "src/extra.ts"), 'export const extra = "ok";\n');
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("build-packages-incremental", () => {
  it("reuses .tsbuildinfo-build on unchanged second run without rewriting dist outputs", () => {
    const dir = createTempPackage();

    const first = buildPackageIncremental(dir, { stdio: "pipe" });
    expect(first.resetReason).toBeNull();
    expect(first.skipped).toBe(false);
    expect(existsSync(join(dir, "dist/index.js"))).toBe(true);
    expect(existsSync(join(dir, "dist/index.d.ts"))).toBe(true);
    expect(existsSync(join(dir, TSBUILDINFO_FILENAME))).toBe(true);
    expect(existsSync(join(dir, BUILD_FINGERPRINT_FILENAME))).toBe(true);
    expect(hasOrphanDistFiles(dir)).toBe(false);

    const mtimeBefore = statSync(join(dir, "dist/index.js")).mtimeMs;
    const second = buildPackageIncremental(dir, { stdio: "pipe" });
    expect(second.resetReason).toBeNull();
    expect(second.skipped).toBe(true);
    expect(statSync(join(dir, "dist/index.js")).mtimeMs).toBe(mtimeBefore);

    // Source content edit invalidates the fingerprint and rebuilds even within the same millisecond.
    writeFileSync(join(dir, "src/index.ts"), 'export const answer = 43;\nexport * from "./extra.js";\n');
    const third = buildPackageIncremental(dir, { stdio: "pipe" });
    expect(third.skipped).toBe(false);

    // Explicit OPENLUP_PREFLIGHT_NO_CACHE=1 bypasses the fast-path skip.
    const forced = buildPackageIncremental(dir, { stdio: "pipe", env: { OPENLUP_PREFLIGHT_NO_CACHE: "1" } });
    expect(forced.skipped).toBe(false);
  });

  it("rebuilds when an upstream manifest/buildinfo changes, dist is empty/edited, or src edit overlaps dist deletion", () => {
    const dir = createTempPackage();
    const upstream = join(dir, "upstream.tsbuildinfo");
    writeFileSync(upstream, '{"version":1}\n');

    expect(buildPackageIncremental(dir, { stdio: "pipe", upstreamBuildInfos: [upstream] }).skipped).toBe(false);
    expect(buildPackageIncremental(dir, { stdio: "pipe", upstreamBuildInfos: [upstream] }).skipped).toBe(true);

    writeFileSync(upstream, '{"version":2}\n');
    expect(buildPackageIncremental(dir, { stdio: "pipe", upstreamBuildInfos: [upstream] }).skipped).toBe(false);

    // Deleting a dist output while simultaneously editing src/ must still reset .tsbuildinfo-build and re-emit both.
    writeFileSync(join(dir, "src/index.ts"), 'export const answer = 99;\nexport * from "./extra.js";\n');
    rmSync(join(dir, "dist/extra.js"));
    const overlap = buildPackageIncremental(dir, { stdio: "pipe", upstreamBuildInfos: [upstream] });
    expect(overlap.skipped).toBe(false);
    expect(overlap.resetReason).toBe("stale-dist");
    expect(existsSync(join(dir, "dist/extra.js"))).toBe(true);

    // Same-size in-place corruption of dist/extra.js must be detected and restored.
    const originalExtra = readFileSync(join(dir, "dist/extra.js"), "utf8");
    writeFileSync(join(dir, "dist/extra.js"), originalExtra.replace('"ok"', '"NO"'));
    const corrupted = buildPackageIncremental(dir, { stdio: "pipe", upstreamBuildInfos: [upstream] });
    expect(corrupted.skipped).toBe(false);
    expect(corrupted.resetReason).toBe("stale-dist");
    expect(readFileSync(join(dir, "dist/extra.js"), "utf8")).toContain('"ok"');

    // An empty dist/ directory must trigger stale-tsbuildinfo recovery just like a missing dist/ directory.
    rmSync(join(dir, "dist"), { recursive: true, force: true });
    mkdirSync(join(dir, "dist"));
    const emptyRecovery = buildPackageIncremental(dir, { stdio: "pipe", upstreamBuildInfos: [upstream] });
    expect(emptyRecovery.resetReason).toBe("stale-tsbuildinfo");
    expect(existsSync(join(dir, "dist/index.js"))).toBe(true);
    expect(existsSync(join(dir, "dist/extra.js"))).toBe(true);
  });

  it("rebuilds downstream packages when packages/core/package.json changes even if core .tsbuildinfo-build is identical", () => {
    const ws = makeWorkspace();
    const first = buildPackagesIncremental({ rootDir: ws, packages: ["packages/core", "packages/outbox"], stdio: "pipe" });
    expect(first.map((r) => r.skipped)).toEqual([false, false]);

    const second = buildPackagesIncremental({ rootDir: ws, packages: ["packages/core", "packages/outbox"], stdio: "pipe" });
    expect(second.map((r) => r.skipped)).toEqual([true, true]);

    writeFileSync(join(ws, "packages/core/package.json"), JSON.stringify({ name: "@openlup/core", type: "module", exports: {} }));
    const third = buildPackagesIncremental({ rootDir: ws, packages: ["packages/core", "packages/outbox"], stdio: "pipe" });
    expect(third.map((r) => r.skipped)).toEqual([false, false]);
  });

  it("recovers from stale .tsbuildinfo-build when dist/ is deleted", () => {
    const dir = createTempPackage();
    buildPackageIncremental(dir, { stdio: "pipe" });

    rmSync(join(dir, "dist"), { recursive: true, force: true });
    expect(existsSync(join(dir, TSBUILDINFO_FILENAME))).toBe(true);

    const rebuilt = buildPackageIncremental(dir, { stdio: "pipe" });
    expect(rebuilt.resetReason).toBe("stale-tsbuildinfo");
    expect(existsSync(join(dir, "dist/index.js"))).toBe(true);
    expect(existsSync(join(dir, "dist/extra.js"))).toBe(true);
  });

  it("cleans orphan dist files and rebuilds cleanly when a source file is removed", () => {
    const dir = createTempPackage();
    buildPackageIncremental(dir, { stdio: "pipe" });
    expect(existsSync(join(dir, "dist/extra.js"))).toBe(true);

    rmSync(join(dir, "src/extra.ts"));
    writeFileSync(join(dir, "src/index.ts"), "export const answer = 42;\n");
    expect(hasOrphanDistFiles(dir)).toBe(true);

    const rebuilt = buildPackageIncremental(dir, { stdio: "pipe" });
    expect(rebuilt.resetReason).toBe("orphan-dist");
    expect(existsSync(join(dir, "dist/index.js"))).toBe(true);
    expect(existsSync(join(dir, "dist/extra.js"))).toBe(false);
    expect(existsSync(join(dir, "dist/extra.d.ts"))).toBe(false);
    expect(hasOrphanDistFiles(dir)).toBe(false);
  });

  it("treats JSON files emitted alongside src JSON as valid non-orphans", () => {
    const dir = createTempPackage();
    writeFileSync(join(dir, "src/data.json"), '{"v":1}\n');
    writeFileSync(join(dir, "src/index.ts"), 'import data from "./data.json" with { type: "json" };\nexport const v = data.v;\n');
    rmSync(join(dir, "src/extra.ts"));

    buildPackageIncremental(dir, { stdio: "pipe" });
    expect(existsSync(join(dir, "dist/data.json"))).toBe(true);
    expect(hasOrphanDistFiles(dir)).toBe(false);
  });

  function makeWorkspace(names = ["core", "outbox"]) {
    const ws = mkdtempSync(join(tmpdir(), "openlup-inc-seed-"));
    tempDirs.push(ws);
    const packages = names.map(name => ({ name: `@openlup/${name}`, directory: `packages/${name}`, publish: true }));
    mkdirSync(join(ws, "config"));
    writeFileSync(join(ws, "config/openlup-packages.json"), JSON.stringify({ schemaVersion: 2, packages, unreleased: [] }));
    for (const { name, directory: pkg } of packages) {
      const pDir = join(ws, pkg);
      mkdirSync(join(pDir, "src"), { recursive: true });
      writeFileSync(join(pDir, "package.json"), JSON.stringify({ name, type: "module",
        ...(name === "@openlup/core" ? { exports: { ".": "./dist/index.js" } } : {}),
        ...(name === "@openlup/outbox" ? { peerDependencies: { "@openlup/core": "1.0.0" } } : {}),
      }));
      writeFileSync(join(pDir, "tsconfig.build.json"), JSON.stringify({
        compilerOptions: {
          target: "ES2022", module: "NodeNext", moduleResolution: "NodeNext",
          strict: true, declaration: true, rootDir: "src", outDir: "dist",
        },
        include: ["src/**/*.ts"],
      }, null, 2));
      writeFileSync(join(pDir, "src/index.ts"), `export const pkg = ${JSON.stringify(pkg)};\n`);
    }
    return ws;
  }

  function graphFixture() {
    const root = makeWorkspace(["platform", "core", "contracts", "outbox"]);
    const declare = (pkg: string, fields: object) => writeFileSync(join(root, "packages", pkg, "package.json"),
      JSON.stringify({ name: `@openlup/${pkg}`, type: "module", ...fields }));
    declare("outbox", {});
    declare("platform", { peerDependencies: { "@openlup/core": "1.0.0" } });
    declare("core", { dependencies: { "@openlup/contracts": "1.0.0" } });
    return { root, declare };
  }

  it("orders the inventory and invalidates warm and seeded dependents through an unchanged intermediate", () => {
    const seed = graphFixture(), target = graphFixture();
    const run = (rootDir: string, seedRootDir?: string) => buildPackagesIncremental({ rootDir, seedRootDir, stdio: "pipe" });
    expect(run(seed.root).map(row => row.packageDir)).toEqual(["contracts", "core", "platform", "outbox"]
      .map(name => join(seed.root, "packages", name)));
    expect(run(seed.root).every(row => row.skipped)).toBe(true);
    const intermediate = join(seed.root, "packages/core", TSBUILDINFO_FILENAME);
    const before = readFileSync(intermediate);
    target.declare("contracts", { description: "changed" });
    expect(run(target.root, seed.root).map(row => row.seeded)).toEqual([false, false, false, true]);
    seed.declare("contracts", { description: "changed" });
    expect(run(seed.root).map(row => row.skipped)).toEqual([false, false, false, true]);
    expect(readFileSync(intermediate)).toEqual(before);
    const selected = buildPackagesIncremental({ rootDir: seed.root, packages: ["packages/platform"], stdio: "pipe" });
    expect(selected.map(row => row.packageDir)).toEqual(["contracts", "core", "platform"].map(name => join(seed.root, "packages", name)));
  });

  it("rejects cycles, unknown or private dependencies and incorrect package identity before any build", () => {
    const { root, declare } = graphFixture();
    const run = (packages?: string[]) => buildPackagesIncremental({ rootDir: root, packages, stdio: "pipe" });
    expect(() => run(["packages/other"])).toThrow(/unavailable/);
    declare("outbox", { optionalDependencies: { "@openlup/missing": "1.0.0" } });
    expect(() => run()).toThrow(/unavailable.*missing/);
    declare("outbox", { name: "@openlup/other" });
    expect(() => run()).toThrow(/identity/);
    declare("outbox", {});
    declare("contracts", { private: true });
    expect(() => run(["packages/platform"])).toThrow(/private.*contracts/);
    declare("contracts", { optionalDependencies: { "@openlup/platform": "1.0.0" } });
    expect(() => run()).toThrow(/dependency cycle/);
    const path = join(root, "config/openlup-packages.json");
    const catalog = JSON.parse(readFileSync(path, "utf8"));
    catalog.packages[2].publish = false;
    writeFileSync(path, JSON.stringify(catalog));
    expect(() => run()).toThrow(/unavailable.*contracts/);
    expect(() => run(["packages/contracts"])).toThrow(/unavailable/);
    for (const { directory } of catalog.packages) expect(existsSync(join(root, directory, "dist"))).toBe(false);
  });

  it("seeds identical workspace packages from seedRootDir and falls back to tsc on any input or seed drift", () => {
    const seedWs = makeWorkspace();
    const initial = buildPackagesIncremental({ rootDir: seedWs, packages: ["packages/core", "packages/outbox"], stdio: "pipe" });
    expect(initial.map((r) => ({ skipped: r.skipped, seeded: r.seeded }))).toEqual([
      { skipped: false, seeded: false },
      { skipped: false, seeded: false },
    ]);

    // Identical target workspace seeds both packages without spawning tsc.
    const identicalWs = makeWorkspace();
    const seeded = buildPackagesIncremental({
      rootDir: identicalWs,
      seedRootDir: seedWs,
      packages: ["packages/core", "packages/outbox"],
      stdio: "pipe",
    });
    expect(seeded.map((r) => ({ skipped: r.skipped, seeded: r.seeded }))).toEqual([
      { skipped: true, seeded: true },
      { skipped: true, seeded: true },
    ]);
    expect(readFileSync(join(identicalWs, "packages/outbox/dist/index.js"), "utf8")).toContain("packages/outbox");

    // Modified outbox seeds unchanged core and compiles only outbox.
    const modifiedOutboxWs = makeWorkspace();
    writeFileSync(join(modifiedOutboxWs, "packages/outbox/src/index.ts"), 'export const pkg = "modified-outbox";\n');
    const partial = buildPackagesIncremental({
      rootDir: modifiedOutboxWs,
      seedRootDir: seedWs,
      packages: ["packages/core", "packages/outbox"],
      stdio: "pipe",
    });
    expect(partial.map((r) => ({ skipped: r.skipped, seeded: r.seeded }))).toEqual([
      { skipped: true, seeded: true },
      { skipped: false, seeded: false },
    ]);
    expect(readFileSync(join(modifiedOutboxWs, "packages/outbox/dist/index.js"), "utf8")).toContain("modified-outbox");

    // OPENLUP_PREFLIGHT_NO_CACHE=1 bypasses seeding.
    const noCacheWs = makeWorkspace();
    const forced = buildPackagesIncremental({
      rootDir: noCacheWs,
      seedRootDir: seedWs,
      packages: ["packages/core"],
      stdio: "pipe",
      env: { OPENLUP_PREFLIGHT_NO_CACHE: "1" },
    });
    expect(forced.map((r) => ({ skipped: r.skipped, seeded: r.seeded }))).toEqual([
      { skipped: false, seeded: false },
    ]);

    // Different lockfile contents with identical size AND mtime fail closed instead of seeding.
    const lockSeedWs = makeWorkspace();
    mkdirSync(join(lockSeedWs, "node_modules"), { recursive: true });
    const seedLockPath = join(lockSeedWs, "node_modules/.package-lock.json");
    writeFileSync(seedLockPath, '{"v":"1"}\n');
    const fixedTime = new Date(1_700_000_000_000);
    utimesSync(seedLockPath, fixedTime, fixedTime);
    buildPackagesIncremental({ rootDir: lockSeedWs, packages: ["packages/core"], stdio: "pipe" });
    const lockDriftWs = makeWorkspace();
    mkdirSync(join(lockDriftWs, "node_modules"), { recursive: true });
    const driftLockPath = join(lockDriftWs, "node_modules/.package-lock.json");
    writeFileSync(driftLockPath, '{"v":"2"}\n');
    utimesSync(driftLockPath, fixedTime, fixedTime);
    const lockDrift = buildPackagesIncremental({
      rootDir: lockDriftWs,
      seedRootDir: lockSeedWs,
      packages: ["packages/core"],
      stdio: "pipe",
    });
    expect(lockDrift.map((r) => ({ skipped: r.skipped, seeded: r.seeded }))).toEqual([
      { skipped: false, seeded: false },
    ]);

    // Symlinked (broken or valid) entries inside seed dist/ fail closed cleanly and fall back to tsc.
    const symlinkSeedWs = makeWorkspace();
    buildPackagesIncremental({ rootDir: symlinkSeedWs, packages: ["packages/core"], stdio: "pipe" });
    const brokenSeedFile = join(symlinkSeedWs, "packages/core/dist/index.js");
    rmSync(brokenSeedFile);
    symlinkSync(join(symlinkSeedWs, "does-not-exist.js"), brokenSeedFile);
    const fromBrokenSymlinkWs = makeWorkspace();
    const fromBroken = buildPackagesIncremental({
      rootDir: fromBrokenSymlinkWs,
      seedRootDir: symlinkSeedWs,
      packages: ["packages/core"],
      stdio: "pipe",
    });
    expect(fromBroken.map((r) => ({ skipped: r.skipped, seeded: r.seeded }))).toEqual([
      { skipped: false, seeded: false },
    ]);
    expect(lstatSync(join(fromBrokenSymlinkWs, "packages/core/dist/index.js")).isFile()).toBe(true);
    expect(readFileSync(join(fromBrokenSymlinkWs, "packages/core/dist/index.js"), "utf8")).toContain("packages/core");

    const externalTarget = join(symlinkSeedWs, "external.js");
    writeFileSync(externalTarget, 'export const pkg = "packages/core";\n');
    rmSync(brokenSeedFile);
    symlinkSync(externalTarget, brokenSeedFile);
    const fromValidSymlinkWs = makeWorkspace();
    const fromValid = buildPackagesIncremental({
      rootDir: fromValidSymlinkWs,
      seedRootDir: symlinkSeedWs,
      packages: ["packages/core"],
      stdio: "pipe",
    });
    expect(fromValid.map((r) => ({ skipped: r.skipped, seeded: r.seeded }))).toEqual([
      { skipped: false, seeded: false },
    ]);
    expect(lstatSync(join(fromValidSymlinkWs, "packages/core/dist/index.js")).isFile()).toBe(true);

    // Corrupted seed dist/ fails closed and compiles target via tsc instead of copying tainted bytes.
    writeFileSync(join(seedWs, "packages/core/dist/index.js"), 'export const pkg = "TAMPERED";\n');
    const safeWs = makeWorkspace();
    const recovered = buildPackagesIncremental({
      rootDir: safeWs,
      seedRootDir: seedWs,
      packages: ["packages/core"],
      stdio: "pipe",
    });
    expect(recovered.map((r) => ({ skipped: r.skipped, seeded: r.seeded }))).toEqual([
      { skipped: false, seeded: false },
    ]);
    expect(readFileSync(join(safeWs, "packages/core/dist/index.js"), "utf8")).toContain("packages/core");
  });

  it("uses the racy-clean stat fast-path only after the racy window and invalidates on any drift or force", () => {
    const dir = createTempPackage();
    const first = buildPackageIncremental(dir, { stdio: "pipe" });
    expect(first.skipped).toBe(false);
    expect(existsSync(join(dir, BUILD_STAT_FILENAME))).toBe(false);

    // Inside the racy window right after tsc, stat fast-path stays off and does not stamp .stat.
    const buildTime = Math.max(
      statSync(join(dir, "dist/index.js")).mtimeMs,
      statSync(join(dir, "dist/index.js")).ctimeMs,
      statSync(join(dir, TSBUILDINFO_FILENAME)).mtimeMs,
      statSync(join(dir, TSBUILDINFO_FILENAME)).ctimeMs,
    );
    const insideRacy = buildPackageIncremental(dir, { stdio: "pipe", nowMs: buildTime + 50 });
    expect(insideRacy.skipped).toBe(true);
    expect(insideRacy.statFastPath).toBe(false);
    expect(existsSync(join(dir, BUILD_STAT_FILENAME))).toBe(false);

    // First post-racy verified SHA-256 skip stamps .tsbuildinfo-build.stat.
    const postRacy = buildTime + STAT_RACY_WINDOW_MS + 500;
    const stamped = buildPackageIncremental(dir, { stdio: "pipe", nowMs: postRacy });
    expect(stamped.skipped).toBe(true);
    expect(stamped.statFastPath).toBe(false);
    expect(existsSync(join(dir, BUILD_STAT_FILENAME))).toBe(true);

    // Subsequent quiescent check hits the metadata-only stat fast-path.
    const fast = buildPackageIncremental(dir, { stdio: "pipe", nowMs: postRacy + 100 });
    expect(fast.skipped).toBe(true);
    expect(fast.statFastPath).toBe(true);

    // Backward clock skew (nowMs < verifiedAtMs) refuses stat fast-path and falls back to SHA-256.
    const clockSkew = buildPackageIncremental(dir, { stdio: "pipe", nowMs: postRacy - 1 });
    expect(clockSkew.skipped).toBe(true);
    expect(clockSkew.statFastPath).toBe(false);

    // Explicit force: true bypasses the warm .stat fast-path and removes stale .stat before rebuilding.
    const forced = buildPackageIncremental(dir, { stdio: "pipe", force: true, nowMs: postRacy + 200 });
    expect(forced.skipped).toBe(false);
    expect(forced.statFastPath).toBe(false);
    expect(existsSync(join(dir, BUILD_STAT_FILENAME))).toBe(false);

    // Re-stamp .stat after forced rebuild, then verify in-place dist tampering triggers stale-dist recovery.
    const postForceTime = Math.max(
      statSync(join(dir, "dist/index.js")).mtimeMs,
      statSync(join(dir, "dist/index.js")).ctimeMs,
      statSync(join(dir, TSBUILDINFO_FILENAME)).mtimeMs,
      statSync(join(dir, TSBUILDINFO_FILENAME)).ctimeMs,
    );
    const postForceRacy = postForceTime + STAT_RACY_WINDOW_MS + 500;
    expect(buildPackageIncremental(dir, { stdio: "pipe", nowMs: postForceRacy }).statFastPath).toBe(false);
    expect(buildPackageIncremental(dir, { stdio: "pipe", nowMs: postForceRacy + 100 }).statFastPath).toBe(true);

    const originalExtra = readFileSync(join(dir, "dist/extra.js"), "utf8");
    writeFileSync(join(dir, "dist/extra.js"), originalExtra.replace('"ok"', '"NO"'));
    const tampered = buildPackageIncremental(dir, { stdio: "pipe", nowMs: postForceRacy + 200 });
    expect(tampered.skipped).toBe(false);
    expect(tampered.resetReason).toBe("stale-dist");
    expect(readFileSync(join(dir, "dist/extra.js"), "utf8")).toContain('"ok"');

    // Any later source edit invalidates the stat fast-path and removes stale .stat before rebuilding.
    const postTamperTime = Math.max(
      statSync(join(dir, "dist/index.js")).mtimeMs,
      statSync(join(dir, "dist/index.js")).ctimeMs,
      statSync(join(dir, TSBUILDINFO_FILENAME)).mtimeMs,
      statSync(join(dir, TSBUILDINFO_FILENAME)).ctimeMs,
    );
    const postTamperRacy = postTamperTime + STAT_RACY_WINDOW_MS + 500;
    expect(buildPackageIncremental(dir, { stdio: "pipe", nowMs: postTamperRacy }).statFastPath).toBe(false);
    writeFileSync(join(dir, "src/index.ts"), 'export const answer = 77;\nexport * from "./extra.js";\n');
    const futureTouch = new Date(postTamperRacy + 500);
    utimesSync(join(dir, "src/index.ts"), futureTouch, futureTouch);
    const rebuilt = buildPackageIncremental(dir, { stdio: "pipe", nowMs: postTamperRacy + 600 });
    expect(rebuilt.skipped).toBe(false);
    expect(rebuilt.statFastPath).toBe(false);
    expect(existsSync(join(dir, BUILD_STAT_FILENAME))).toBe(false);
    expect(readFileSync(join(dir, "dist/index.js"), "utf8")).toContain("77");
  });
});
