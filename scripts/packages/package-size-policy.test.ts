import { buildSync } from "esbuild";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { builtinModules } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { PLATFORM_MODULE_GRAPH } from "../../eslint.config.js";
import { parsePackagesConfig } from "./package-manifest-policy.ts";
import { checkTarballEntries } from "./package-tarball-gate.ts";
import { browserEntryBytes, checkBrowserEntry, checkPackBudget, measurePack, readPackBudget, type PackBudget } from "./package-size-policy.ts";
// eslint-disable-next-line no-restricted-imports -- witness that both pack checkers class guide paths alike
import { packFileClass } from "../../packages/core/scripts/release-npm-checks.ts";

const entry = { name: "@openlup/example", directory: "packages/example", publish: true };
const budget: PackBudget = { code: { maxPackedBytes: 1000, maxFiles: 10 }, docs: { maxPackedBytes: 1000, maxFiles: 10 }, maxPackedBytes: 2000, maxUnpackedBytes: 4000, maxFiles: 20, baseline: { version: "0.16.0", packedBytes: 1000 }, browserEntries: {} };
const measurement = { packedBytes: 1000, unpackedBytes: 2000, files: 10, code: { packedBytes: 500, files: 8 }, docs: { packedBytes: 300, files: 2 }, guide: { packedBytes: 20, files: 0 }, upgrade: { packedBytes: 20, files: 0 } };
const roots: string[] = [];
const root = process.cwd();
const publishedPackages = parsePackagesConfig(readFileSync(join(root, "config/openlup-packages.json"), "utf8")).packages.filter(({ publish }) => publish);
// Budget portable runtime entries separately from contracts.
const platformBrowserRuntimeAllowlist = ["./commerce/checkout-contracts", "./market-packs", "./pricing/browser", "./operations", "./storefront"];
function browserEntryKeysMatch(packageName: string, browserEntries: PackBudget["browserEntries"]): boolean {
  const declared = packageName === "@openlup/platform" ? [
    ...Object.entries(PLATFORM_MODULE_GRAPH).filter(([, module]) => "contracts" in module && module.contracts).map(([name]) => `./${name}/contracts`),
    "./payments/read-contracts",
    "./subscriptions/read-contracts",
    ...platformBrowserRuntimeAllowlist,
  ].sort() : [];
  const actual = Object.keys(browserEntries).sort();
  return actual.length === declared.length && actual.every((subpath, index) => subpath === declared[index]);
}
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const check = (measured = measurement) => checkPackBudget(entry, budget, measured);
const checkSet = (measured = measurement, notes = "") => checkPackBudget(entry, budget, measured, "0.17.0", notes);

describe("package artifact limits", () => {
  it("passes within caps and refuses each planted class/aggregate overflow with package, measurement, cap and remedy", () => {
    expect(check()).toEqual([]);
    for (const field of ["packedBytes", "unpackedBytes", "files"] as const) {
      const limit = field === "packedBytes" ? budget.maxPackedBytes : field === "unpackedBytes" ? budget.maxUnpackedBytes : budget.maxFiles;
      expect(check({ ...measurement, [field]: limit + 1 })).toContainEqual({ subject: entry.name, rule: "package-size-cap", detail: expect.stringContaining(`${limit + 1} exceeds cap ${limit}; raise the cap in a reviewed PR`) });
    }
    for (const kind of ["code", "docs"] as const) for (const field of ["packedBytes", "files"] as const) {
      const limit = field === "packedBytes" ? budget[kind].maxPackedBytes : budget[kind].maxFiles;
      expect(check({ ...measurement, [kind]: { ...measurement[kind], [field]: limit + 1 } })).toContainEqual({ subject: entry.name, rule: "package-size-cap", detail: expect.stringContaining(`${kind} ${field === "files" ? "files" : "packed bytes"} ${limit + 1} exceeds cap ${limit}`) });
    }
  });
  it("warns below 5% headroom and preserves the overflow finding", () => {
    const warnings: string[] = [];
    const measure = (packedBytes: number) => checkPackBudget(entry, budget, { ...measurement, packedBytes }, undefined, "", undefined, warning => warnings.push(warning));
    expect(measure(1900)).toEqual([]);
    expect(warnings).toEqual([]);
    expect(measure(1920)).toEqual([]);
    expect(measure(2020)).toEqual([{ subject: entry.name, rule: "package-size-cap", detail: "tarball packed bytes 2020 exceeds cap 2000; raise the cap in a reviewed PR" }]);
    expect(warnings).toEqual(["WARN @openlup/example: tarball packed bytes cap 2000 has 4.00% headroom"]);
  });
  it("measures guide files in path order separately from code, root docs and other files", () => {
    const entries = [
      { path: "docs/guide/nested/page.md", bytes: Buffer.from("nested") },
      { path: "README.md", bytes: Buffer.from("root") },
      { path: "docs/guide/README.md", bytes: Buffer.from("guide") },
      { path: "docs/guide/upgrade/v1-5-0.md", bytes: Buffer.from("release") },
      { path: "docs/SUBSCRIPTION_ENGINE.md", bytes: Buffer.from("engine") },
      { path: "dist/index.js", bytes: Buffer.from("code") },
    ];
    const measured = measurePack(entries, 500);
    expect(measured.guide).toEqual({ files: 2, packedBytes: gzipSync(Buffer.from("guidenested")).length });
    expect(measured.upgrade).toEqual({ files: 1, packedBytes: gzipSync(Buffer.from("release")).length });
    expect(measured.code).toEqual({ files: 1, packedBytes: gzipSync(Buffer.from("code")).length });
    expect(measured.docs).toEqual({ files: 1, packedBytes: gzipSync(Buffer.from("root")).length });
    expect(measured.files).toBe(6);
  });
  it("classes guide paths as release-npm-checks does", () => {
    const paths = ["docs/guide/README.md", "docs/guide/upgrade/README.md", "docs/guide/upgrade/application-files.md", "docs/guide/upgrade/database-migrations.md",
      "docs/guide/upgrade/v1-5-0.md", "docs/guide/upgrade/v1-5-0-rc-1.md", "docs/guide/upgrade/v1-5-0.txt", "docs/guide/upgrade/old/v1-0-0.md", "docs/guide/upgrade/v9-9-9.md"];
    const measured = (path: string) => (["guide", "upgrade"] as const).filter((kind) => measurePack([{ path, bytes: Buffer.from("x") }], 1)[kind].files === 1);
    for (const path of paths) expect(measured(path), path).toEqual([packFileClass(path)]);
  });
  it("moves each versioned upgrade page from the guide group to the upgrade group", () => {
    const base = [{ path: "docs/guide/README.md", bytes: Buffer.from("guide") }, { path: "docs/guide/upgrade/README.md", bytes: Buffer.from("procedure") }];
    const counts = (names: string[]) => {
      const measured = measurePack([...base, ...names.map((name) => ({ path: `docs/guide/upgrade/${name}.md`, bytes: Buffer.from(name) }))], 1);
      return [measured.guide.files, measured.upgrade.files];
    };
    const k = 3;
    expect(counts(Array.from({ length: k }, (_, i) => `v1-${i}-0`))).toEqual([2, k]);
    expect(counts(Array.from({ length: k }, (_, i) => `notes-${i}`))).toEqual([2 + k, 0]);
  });
  it("refuses guide file and byte overflows and guide files without a budget", () => {
    const guide = { maxPackedBytes: 100, maxFiles: 2 };
    const measured = { ...measurement, guide: { files: 2, packedBytes: 100 } };
    expect(checkPackBudget(entry, { ...budget, guide }, measured)).toEqual([]);
    for (const [field, value, label] of [["files", 3, "guide files 3 exceeds cap 2"], ["packedBytes", 101, "guide packed bytes 101 exceeds cap 100"]] as const) {
      expect(checkPackBudget(entry, { ...budget, guide }, { ...measured, guide: { ...measured.guide, [field]: value } })).toContainEqual(expect.objectContaining({ rule: "package-size-cap", detail: expect.stringContaining(label) }));
    }
    expect(checkPackBudget(entry, budget, measured)).toContainEqual(expect.objectContaining({ rule: "package-size-cap", detail: expect.stringContaining("pack.guide is missing") }));
  });
  it("caps upgrade pages and refuses versioned upgrade pages without pack.upgrade", () => {
    const upgrade = { maxPackedBytes: 100, maxFiles: 2, maxPageBytes: 1000 };
    const measured = { ...measurement, upgrade: { files: 2, packedBytes: 100 } };
    expect(checkPackBudget(entry, { ...budget, upgrade }, measured)).toEqual([]);
    for (const [field, value, label] of [["files", 3, "upgrade files 3 exceeds cap 2"], ["packedBytes", 101, "upgrade packed bytes 101 exceeds cap 100"]] as const) {
      expect(checkPackBudget(entry, { ...budget, upgrade }, { ...measured, upgrade: { ...measured.upgrade, [field]: value } })).toContainEqual({ subject: entry.name, rule: "package-size-cap", detail: `${label}; raise the cap in a reviewed PR` });
    }
    expect(checkPackBudget(entry, budget, measured)).toEqual([{ subject: entry.name, rule: "package-size-cap", detail: "pack.upgrade is missing; the tarball packs 2 versioned upgrade pages. Fix: add pack.upgrade to release-gates.json" }]);
    expect(checkPackBudget(entry, budget, measurement)).toEqual([]);
  });
  it("validates optional guide caps and accepts an outbox-style budget without guide", () => {
    const directory = mkdtempSync(join(tmpdir(), "openlup-pack-budget-")); roots.push(directory);
    mkdirSync(join(directory, entry.directory), { recursive: true });
    const file = join(directory, entry.directory, "release-gates.json");
    const read = (pack: unknown) => { writeFileSync(file, JSON.stringify({ pack })); return () => readPackBudget(directory, entry); };
    expect(read(budget)()).toEqual(budget);
    expect(read({ ...budget, guide: { maxPackedBytes: 100, maxFiles: 2 } })().guide).toEqual({ maxPackedBytes: 100, maxFiles: 2 });
    for (const guide of [null, {}, { maxPackedBytes: 0, maxFiles: 2 }, { maxPackedBytes: 100, maxFiles: -1 }, { maxPackedBytes: 1.5, maxFiles: 2 }]) {
      expect(read({ ...budget, guide })).toThrow(/positive integer caps/);
    }
    const upgrade = { maxPackedBytes: 100, maxFiles: 2, maxPageBytes: 1000 };
    expect(read({ ...budget, upgrade })().upgrade).toEqual(upgrade);
    for (const invalid of [null, {}, { ...upgrade, maxPageBytes: 0 }, { ...upgrade, maxFiles: -1 }, { ...upgrade, maxPackedBytes: 1.5 }, { maxPackedBytes: 100, maxFiles: 2 }]) {
      expect(read({ ...budget, upgrade: invalid })).toThrow(/positive integer caps/);
    }
    const outbox = publishedPackages.find(({ name }) => name === "@openlup/outbox")!;
    expect(readPackBudget(root, outbox).guide).toBeUndefined();
    expect(readPackBudget(root, outbox).upgrade).toBeUndefined();
  });
  it("passes PR-mode growth above 30% without release notes", () => {
    expect(check({ ...measurement, packedBytes: 1301 })).toEqual([]);
  });
  it("requires a nonempty, package-specific growth line only above 30% in the new release-set section and dispatch body", () => {
    expect(checkSet({ ...measurement, packedBytes: 1300 })).toEqual([]);
    const grown = { ...measurement, packedBytes: 1301 };
    const line = `- ${entry.name} size growth: additional public contracts.`;
    for (const note of ["", `## [0.16.0]\n\n${line}\n`, `## [Unreleased]\n\n${line}\n`, `## [0.17.0]\n\n- @openlup/other size growth: more code.\n`, `## [0.17.0]\n\n- ${entry.name} size growth: \n`, `## [0.17.0]\n${line}\n## [0.17.0]\n${line}`]) expect(checkSet(grown, note)).toContainEqual(expect.objectContaining({ subject: entry.name, rule: "package-size-growth" }));
    expect(checkSet(grown, `## [Unreleased]\n\n## [0.17.0]\n\n${line}\n`)).toEqual([]);
    const notes = `## [0.17.0]\n\n${line}\n`;
    for (const body of ["", "Release notes."]) expect(checkPackBudget(entry, budget, grown, "0.17.0", notes, body)).toContainEqual(expect.objectContaining({ rule: "package-size-growth", detail: expect.stringContaining("dispatched RELEASE_NOTES") }));
    expect(checkPackBudget(entry, budget, grown, "0.17.0", notes, line)).toEqual([]);
  });
  it.each(["0.17.0", "0.18.0"])("refuses a release-set baseline %s that is not a previous release, even with growth notes", (version) => {
    const line = `- ${entry.name} size growth: additional public contracts.`;
    expect(checkPackBudget(entry, { ...budget, baseline: { ...budget.baseline, version } }, { ...measurement, packedBytes: 1301 }, "0.17.0", `## [0.17.0]\n${line}\n`, line)).toContainEqual(expect.objectContaining({ subject: entry.name, rule: "package-growth-baseline", detail: expect.stringContaining("use the previously released version") }));
  });
  it.each(["src/x.test.ts", "src/x.spec.ts", "src/__tests__/x.ts", "src/fixtures/x.ts", "src/x.testFixtures.ts", "dist/x.js.map", ".env.local", ".vscode/settings.json", ".idea/x.js", "src/x.swp", ".DS_Store", "dist/x.tsbuildinfo", "x.tgz", "coverage/x.js", "stray.json", "script.sh"])("refuses packed %s even when tracked", (path) => {
    const bytes = Buffer.from("// fixture\n");
    const validReadme = Buffer.from(`# ${entry.name}\n\n${"Package documentation fixture line. ".repeat(6)}\n`);
    const findings = checkTarballEntries(entry, [{ path: "package.json", bytes: Buffer.from("{}") }, { path: "README.md", bytes: validReadme }, { path: "LICENSE", bytes }, { path, bytes }], (file) => file.endsWith("package.json") ? Buffer.from("{}") : file.endsWith("README.md") ? validReadme : bytes);
    expect(findings).toContainEqual({ subject: `${entry.name}:${path}`, rule: path.endsWith(".map") ? "sourcemap" : "package-content-allowlist", detail: expect.any(String) });
  });
  it("measures a real browser bundle and refuses planted retained growth", () => {
    const root = mkdtempSync(join(tmpdir(), "openlup-browser-size-")); roots.push(root);
    writeFileSync(join(root, "entry.js"), "export const value = 'small';\n");
    const small = browserEntryBytes(root, "entry.js");
    expect(checkBrowserEntry(entry, "./contracts", small, small * 2)).toEqual([]);
    writeFileSync(join(root, "entry.js"), `export const value = ${JSON.stringify(randomBytes(8192).toString("hex"))};\n`);
    const grown = browserEntryBytes(root, "entry.js");
    expect(checkBrowserEntry(entry, "./contracts", grown, small * 2)).toEqual([{ subject: `${entry.name}:./contracts`, rule: "browser-entry-size", detail: `minified+gzip bytes ${grown} exceeds cap ${small * 2}; raise the cap in a reviewed PR` }]);
  }, 25_000);
  it.each(["./commerce", "./pricing"])("refuses an unlisted non-contracts browser entry %s", (subpath) => {
    const platform = publishedPackages.find(({ name }) => name === "@openlup/platform")!;
    const budget = readPackBudget(root, platform);
    expect(browserEntryKeysMatch(platform.name, budget.browserEntries)).toBe(true);
    expect(browserEntryKeysMatch(platform.name, { ...budget.browserEntries, [subpath]: 1000 })).toBe(false);
  });
  it.each(platformBrowserRuntimeAllowlist)("requires a byte budget and bundles allowlisted %s without Node imports", (subpath) => {
    const platform = publishedPackages.find(({ name }) => name === "@openlup/platform")!;
    const budget = readPackBudget(root, platform);
    expect(budget.browserEntries[subpath]).toBeGreaterThan(0);
    const withoutBudget = { ...budget.browserEntries };
    delete withoutBudget[subpath];
    expect(browserEntryKeysMatch(platform.name, withoutBudget)).toBe(false);
    const directory = join(root, platform.directory);
    const manifest = JSON.parse(readFileSync(join(directory, "package.json"), "utf8"));
    const result = buildSync({
      entryPoints: [join(directory, manifest.exports[subpath].import)],
      bundle: true, platform: "browser", format: "esm", write: false, metafile: true,
    });
    const imports = [...Object.values(result.metafile.inputs), ...Object.values(result.metafile.outputs)].flatMap(input => input.imports);
    expect(imports.filter(input => input.external || input.path.startsWith("node:") || builtinModules.includes(input.path))).toEqual([]);
    expect(result.outputFiles).toHaveLength(1);
  });
  // Keep each package's real artifact witness independent of the package count.
  it.each(publishedPackages)("passes $name real working-tree pack contents, budgets and browser-safe declarations", (entry) => {
    const tracked = new Set(execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8", timeout: 5_000 }).split("\0"));
    const directory = join(root, entry.directory);
    const [report] = JSON.parse(execFileSync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts", "--workspaces=false"], { cwd: directory, encoding: "utf8", timeout: 20_000 }));
    const entries = report.files.map(({ path }: { path: string }) => ({ path, bytes: readFileSync(join(directory, path)) }));
    const budget = readPackBudget(root, entry);
    expect(checkTarballEntries(entry, entries, (path) => tracked.has(path) ? readFileSync(resolve(root, path)) : undefined), entry.name).toEqual([]);
    const packedPaths = new Set(entries.map(({ path }: { path: string }) => path));
    for (const { path } of entries.filter(({ path }: { path: string }) => path.endsWith(".d.ts"))) {
      expect(packedPaths.has(`${path}.map`), `${entry.name}:${path} must navigate to shipped source`).toBe(true);
    }
    expect(checkPackBudget(entry, budget, measurePack(entries, report.size)), entry.name).toEqual([]);
    expect(browserEntryKeysMatch(entry.name, budget.browserEntries), `${entry.name}: ${Object.keys(budget.browserEntries).sort().join(", ")}`).toBe(true);
  }, 30_000);
  it.each(publishedPackages.flatMap((entry) => Object.entries(readPackBudget(root, entry).browserEntries).map(([subpath, cap]) => ({ entry, subpath, cap }))))("caps $entry.name:$subpath real browser bundle", ({ entry, subpath, cap }) => {
    const directory = join(root, entry.directory);
    const manifest = JSON.parse(readFileSync(join(directory, "package.json"), "utf8"));
    expect(manifest.exports).toHaveProperty([subpath, "import"], expect.any(String));
    expect(checkBrowserEntry(entry, subpath, browserEntryBytes(directory, manifest.exports[subpath].import), cap)).toEqual([]);
  }, 15_000);
});
