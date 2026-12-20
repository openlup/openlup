import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  BUILD_FINGERPRINT_FILENAME,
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
    const ws = mkdtempSync(join(tmpdir(), "openlup-inc-ws-"));
    tempDirs.push(ws);
    for (const pkg of ["packages/core", "packages/outbox"]) {
      const pDir = join(ws, pkg);
      mkdirSync(join(pDir, "src"), { recursive: true });
      writeFileSync(join(pDir, "tsconfig.build.json"), JSON.stringify({
        compilerOptions: {
          target: "ES2022", module: "NodeNext", moduleResolution: "NodeNext",
          strict: true, declaration: true, rootDir: "src", outDir: "dist",
        },
        include: ["src/**/*.ts"],
      }, null, 2));
      writeFileSync(join(pDir, "src/index.ts"), `export const pkg = ${JSON.stringify(pkg)};\n`);
    }
    writeFileSync(join(ws, "packages/core/package.json"), JSON.stringify({ name: "@openlup/core", type: "module", exports: { ".": "./dist/index.js" } }));
    writeFileSync(join(ws, "packages/outbox/package.json"), JSON.stringify({ name: "@openlup/outbox", type: "module" }));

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
});
