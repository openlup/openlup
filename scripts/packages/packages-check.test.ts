import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { env as processEnvironment } from "node:process";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PUBLIC_REPOSITORY_URL } from "./package-manifest-policy.ts";
import { bumpSet } from "./release-bump.ts";
import { PACKAGES_MANIFEST_FILE, assertMigrationBlocks, runPackagesCheck } from "./packages-check.ts";

const publicationAudits = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", async (original) => {
  const actual = await original<typeof import("node:child_process")>();
  return { ...actual, execFileSync: (...args: Parameters<typeof actual.execFileSync>) => {
    if (Array.isArray(args[1]) && args[1][1]?.endsWith("/packages/core/scripts/release-npm-checks.ts")) return publicationAudits(...args);
    return actual.execFileSync(...args);
  } };
});

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); vi.restoreAllMocks(); vi.unstubAllEnvs(); publicationAudits.mockReset(); });
const quiet = () => { vi.spyOn(console, "log").mockImplementation(() => undefined); return vi.spyOn(console, "error").mockImplementation(() => undefined); };
const git = (root: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", "-c", "core.hooksPath=/dev/null", ...args], { cwd: root, stdio: "ignore" });
const build = "node -e \"require('node:fs').mkdirSync('dist',{recursive:true});require('node:fs').writeFileSync('dist/a.js','export const a = 1;\\n')\"";

/** A repository with one private and one publishable package, and `extra` files; each build writes dist/a.js from src/a.ts. */
function fixture(extra: Record<string, string> = {}): string {
  const root = mkdtempSync(join(tmpdir(), "packages-check-"));
  roots.push(root);
  const write = (path: string, contents: string) => { mkdirSync(join(root, path, ".."), { recursive: true }); writeFileSync(join(root, path), contents); };
  const readmeBody = (pkg: string) => `# @openlup/${pkg}\n\n${"Neutral package documentation fixture line for packing gates. ".repeat(4)}\n`;
  const meta = { description: "Neutral package fixture description meeting length gate.", keywords: ["openlup", "fixture"], homepage: "https://openlup.com", bugs: { url: "https://github.com/openlup/openlup/issues" } };
  write("config/openlup-packages.json", JSON.stringify({ schemaVersion: 2, packages: [{ name: "@openlup/demo", directory: "packages/demo", publish: false }, { name: "@openlup/pub", directory: "packages/pub", publish: true }], unreleased: [] }));
  write("packages/demo/package.json", JSON.stringify({ name: "@openlup/demo", version: "0.1.0", private: true, files: ["dist/**"], exports: { ".": "./dist/a.js" }, scripts: { build } }, null, 2));
  write("packages/pub/package.json", JSON.stringify({ name: "@openlup/pub", version: "0.4.0", ...meta, license: "Apache-2.0", files: ["dist/**", "README.md"], publishConfig: { access: "public", provenance: true, tag: "preview" }, repository: { type: "git", url: PUBLIC_REPOSITORY_URL, directory: "packages/pub" }, exports: { ".": "./dist/a.js" }, scripts: { build } }, null, 2));
  for (const name of ["demo", "pub"]) write(`packages/${name}/src/a.ts`, "export const a = 1;\n");
  for (const name of ["pub", "kit"]) {
    write(`packages/${name}/CHANGELOG.md`, "# Changelog\n\n## [Unreleased]\n\n## [0.4.0]\n\n- Initial fixture.\n");
    write(`packages/${name}/README.md`, readmeBody(name));
  }
  write(".gitignore", "dist/\nout/\n");
  for (const name of ["demo", "pub", "kit"]) if (!extra[`packages/${name}/release-gates.json`]) write(`packages/${name}/release-gates.json`, JSON.stringify({ pack: { code: { maxPackedBytes: 1000000, maxFiles: 1000 }, docs: { maxPackedBytes: 1000000, maxFiles: 1000 }, maxPackedBytes: 2000000, maxUnpackedBytes: 4000000, maxFiles: 2000, baseline: { version: "0.3.0", packedBytes: 1000000 }, browserEntries: {} } }));
  for (const [path, contents] of Object.entries(extra)) write(path, contents);
  const inventory = (JSON.parse(readFileSync(join(root, "config/openlup-packages.json"), "utf8")).packages as Array<{ directory: string; publish: boolean }>).filter(({ directory }) => existsSync(join(root, directory, "package.json")));
  for (const { directory, publish } of inventory) {
    if (publish && !(`${directory}/LICENSE` in extra)) write(`${directory}/LICENSE`, "Fixture licence\n");
  }
  if (!extra["package.json"]) write("package.json", JSON.stringify({ private: true, workspaces: inventory.map(({ directory }) => directory) }));
  if (!extra["package-lock.json"]) write("package-lock.json", JSON.stringify({ lockfileVersion: 3, packages: Object.fromEntries(inventory.map(({ directory }) => [directory, JSON.parse(readFileSync(join(root, directory, "package.json"), "utf8"))])) }));
  if (!extra["packages/core/release-gates.json"]) write("packages/core/release-gates.json", JSON.stringify({ audit: { maximumVulnerabilities: { critical: 0, high: 0, moderate: 0, low: 0, info: 0 } } }));
  git(root, "init", "-q");
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "fixture");
  return root;
}

/** Two publishable peers in reverse catalogue order: kit's real build reads pub's declarations. */
function peers(prerequisite = build): string {
  const manifest = (name: string, scripts: Record<string, string>, extra = {}) => JSON.stringify({ name: `@openlup/${name}`, version: "0.4.0", description: "Neutral package fixture description meeting length gate.", keywords: ["openlup", "fixture"], homepage: "https://openlup.com", bugs: { url: "https://github.com/openlup/openlup/issues" }, license: "Apache-2.0", files: ["dist/**", "README.md"], publishConfig: { access: "public", provenance: true, tag: "preview" }, repository: { type: "git", url: PUBLIC_REPOSITORY_URL, directory: `packages/${name}` }, exports: { ".": "./dist/a.js" }, scripts, ...extra });
  return fixture({
    "config/openlup-packages.json": JSON.stringify({ schemaVersion: 2, packages: [{ name: "@openlup/kit", directory: "packages/kit", publish: true }, { name: "@openlup/pub", directory: "packages/pub", publish: true }, { name: "@openlup/demo", directory: "packages/demo", publish: false }], unreleased: [] }),
    "packages/pub/package.json": manifest("pub", { build: prerequisite }),
    "packages/kit/package.json": manifest("kit", { build: `node -e "require('node:fs').readFileSync('../pub/dist/a.js');" && ${build}` }, { peerDependencies: { "@openlup/pub": "0.4.0" } }),
    "packages/kit/src/a.ts": "export const a = 1;\n",
  });
}

describe("packages:check", () => {
  it.each(["1.0.0", "1.2.3", "1.0", "01.0.0", "1.0.0-rc.1"])("checks set %s", version => {
    const root = fixture(), path = join(root, "packages/pub/package.json"), manifest = JSON.parse(readFileSync(path, "utf8"));
    writeFileSync(path, JSON.stringify({ ...manifest, version }));
    expect(runPackagesCheck(root, ["--manifest-only", "--release-set", version])).toBe(["1.0.0", "1.2.3"].includes(version) ? 0 : 1);
  });
  it("audits only the release selection and its internal peer prerequisites, including standalone locks", () => {
    quiet();
    const root = peers();
    const metadata = JSON.parse(readFileSync(join(root, "packages/pub/package.json"), "utf8"));
    writeFileSync(join(root, "packages/pub/package-lock.json"), JSON.stringify({ name: metadata.name, version: metadata.version, lockfileVersion: 3, packages: { "": metadata } }));
    git(root, "add", "--all"); git(root, "commit", "-qm", "standalone prerequisite lock");
    expect(runPackagesCheck(root, ["--cold", "--release-tag", "openlup-kit-v0.4.0"])).toBe(0);
    expect(publicationAudits.mock.calls.map(([, args, options]) => ({ root: options.cwd, workspaces: args.slice(3) }))).toEqual([
      { root, workspaces: ["./packages/kit", "./packages/pub"] },
      { root: join(root, "packages/pub"), workspaces: [] },
    ]);
    publicationAudits.mockClear();
    expect(runPackagesCheck(root, ["--release-tag", "openlup-pub-v0.4.0"])).toBe(0);
    expect(publicationAudits).toHaveBeenNthCalledWith(1, process.execPath, ["--experimental-strip-types", join(root, "packages/core/scripts/release-npm-checks.ts"), "audit", "./packages/pub"], expect.objectContaining({ cwd: root }));
    publicationAudits.mockClear();
    expect(runPackagesCheck(root, ["--release-set", "0.4.0"])).toBe(0);
    expect(publicationAudits).toHaveBeenNthCalledWith(1, process.execPath, ["--experimental-strip-types", join(root, "packages/core/scripts/release-npm-checks.ts"), "audit", "./packages/kit", "./packages/pub"], expect.objectContaining({ cwd: root }));
    publicationAudits.mockClear();
    expect(runPackagesCheck(root, [])).toBe(0);
    expect(runPackagesCheck(root, ["--manifest-only", "--release-tag", "openlup-pub-v0.4.0"])).toBe(0);
    expect(publicationAudits).not.toHaveBeenCalled();
  }, 60_000);
  it("retains no publication artifact when its dependency audit refuses", () => {
    quiet();
    const root = fixture();
    publicationAudits.mockImplementation(() => { throw new Error("production audit budget exceeded"); });
    expect(() => runPackagesCheck(root, ["--out", "out", "--release-tag", "openlup-pub-v0.4.0"])).toThrow("production audit budget exceeded");
    expect(existsSync(join(root, "out"))).toBe(false);
  }, 60_000);
  it("refuses a missing or stale committed release graph before an audit can pass", () => {
    quiet();
    const root = fixture();
    const lock = JSON.parse(readFileSync(join(root, "package-lock.json"), "utf8"));
    lock.packages["packages/pub"].dependencies = { unrelated: "1.0.0" };
    writeFileSync(join(root, "package-lock.json"), JSON.stringify(lock));
    git(root, "add", "--all"); git(root, "commit", "-qm", "stale root carrier");
    expect(() => runPackagesCheck(root, ["--release-tag", "openlup-pub-v0.4.0"])).toThrow("lock dependencies differs for @openlup/pub");
    expect(publicationAudits).not.toHaveBeenCalled();
  }, 60_000);
  it("refuses root dependency pins changed before packing, by a build or during the audit", () => {
    quiet();
    for (const phase of ["before", "build", "audit"]) {
      const root = fixture(), lockPath = join(root, "package-lock.json");
      const lock = JSON.parse(readFileSync(lockPath, "utf8"));
      lock.packages["node_modules/transitive"] = { version: "1.0.0", resolved: "https://registry.npmjs.org/transitive/-/transitive-1.0.0.tgz" };
      writeFileSync(lockPath, JSON.stringify(lock));
      const mutation = "const fs=require('node:fs'),p='../../package-lock.json',lock=JSON.parse(fs.readFileSync(p,'utf8'));lock.packages['node_modules/transitive'].version='9.0.0';fs.writeFileSync(p,JSON.stringify(lock));";
      if (phase === "build") {
        const path = join(root, "packages/pub/package.json"), metadata = JSON.parse(readFileSync(path, "utf8"));
        metadata.scripts.build += ` && node -e ${JSON.stringify(mutation)}`;
        writeFileSync(path, JSON.stringify(metadata));
      }
      git(root, "add", "--all"); git(root, "commit", "-qm", "pinned dependency fixture");
      const mutate = () => { lock.packages["node_modules/transitive"].version = "9.0.0"; writeFileSync(lockPath, JSON.stringify(lock)); };
      publicationAudits.mockReset();
      if (phase === "before") mutate();
      if (phase === "audit") publicationAudits.mockImplementation(mutate);
      expect(() => runPackagesCheck(root, ["--out", "out", "--release-tag", "openlup-pub-v0.4.0"]), phase).toThrow("package-lock.json differs from the packed commit");
      expect(existsSync(join(root, "out")), phase).toBe(false);
      expect(publicationAudits).toHaveBeenCalledTimes(phase === "audit" ? 1 : 0);
    }
  }, 60_000);
  it("the real publication audit CLI refuses a vulnerable report without retrying it away", () => {
    quiet();
    const root = fixture(), bin = join(root, "bin");
    mkdirSync(bin);
    const calls = join(root, "audit-calls");
    writeFileSync(join(bin, "npm"), `#!/bin/sh\nprintf '%s\\n' "$*" >> '${calls}'\nprintf '%s\\n' '{"metadata":{"vulnerabilities":{"critical":0,"high":1,"moderate":0,"low":0,"info":0}}}'\nexit 1\n`);
    chmodSync(join(bin, "npm"), 0o755);
    const result = spawnSync(process.execPath, ["--experimental-strip-types", join(process.cwd(), "packages/core/scripts/release-npm-checks.ts"), "audit", "./packages/pub"], { cwd: root, env: { ...processEnvironment, PATH: `${bin}:${processEnvironment.PATH}` }, encoding: "utf8" });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("production audit budget exceeded");
    const attempts = readFileSync(calls, "utf8").trim().split("\n");
    expect(attempts).toHaveLength(1);
    expect(attempts[0]).toContain("audit --omit=dev --package-lock-only --json --include-workspace-root=false --workspace=./packages/pub");
    expect(attempts[0]).not.toMatch(/install|fix/u);
  });
  it("passes on the committed repository and refuses malformed arguments", () => {
    quiet();
    expect(runPackagesCheck(process.cwd(), ["--manifest-only"])).toBe(0);
    expect(runPackagesCheck(process.cwd(), ["--publish"])).toBe(2);
    expect(runPackagesCheck(process.cwd(), ["--out"])).toBe(2);
    expect(runPackagesCheck(process.cwd(), ["--release-tag", "--pack"])).toBe(2);
  });
  it("limits growth notes to release-set packs while retaining size and content refusals", () => {
    const errors = quiet();
    const budget = { code: { maxPackedBytes: 1000000, maxFiles: 1000 }, docs: { maxPackedBytes: 1000000, maxFiles: 1000 }, maxPackedBytes: 2000000, maxUnpackedBytes: 4000000, maxFiles: 2000, baseline: { version: "0.3.0", packedBytes: 1 }, browserEntries: {} };
    const root = fixture({ "packages/pub/release-gates.json": JSON.stringify({ pack: budget }) });
    const run = (args: string[]) => { errors.mockClear(); const code = runPackagesCheck(root, args); return { code, errors: errors.mock.calls.flat().join("\n") }; };
    vi.stubEnv("RELEASE_NOTES", "Release notes.");
    for (const args of [[], ["--cold"], ["--cold", "--release-tag", "openlup-pub-v0.4.0"], ["--manifest-only", "--release-set", "0.4.0"]]) expect(run(args)).toEqual({ code: 0, errors: "" });
    expect(run(["--cold", "--release-set", "0.4.0"])).toMatchObject({ code: 1, errors: expect.stringContaining("package-size-growth @openlup/pub:") });
    writeFileSync(join(root, "packages/pub/CHANGELOG.md"), "## [0.4.0]\n\n- @openlup/pub size growth: initial artifact.\n");
    git(root, "add", "--all"); git(root, "commit", "-qm", "explain release growth");
    vi.stubEnv("RELEASE_NOTES", undefined);
    expect(run(["--release-set", "0.4.0"])).toMatchObject({ code: 1, errors: expect.stringContaining("dispatched RELEASE_NOTES") });
    vi.stubEnv("RELEASE_NOTES", "Release notes.");
    expect(run(["--cold", "--release-set", "0.4.0"])).toMatchObject({ code: 1, errors: expect.stringContaining("dispatched RELEASE_NOTES") });
    vi.stubEnv("RELEASE_NOTES", "- @openlup/pub size growth: initial artifact.\n");
    expect(run(["--cold", "--release-set", "0.4.0"]).code).toBe(0);
    writeFileSync(join(root, "packages/pub/release-gates.json"), JSON.stringify({ pack: { ...budget, maxFiles: 1 } }));
    git(root, "add", "--all"); git(root, "commit", "-qm", "plant file overflow");
    for (const args of [[], ["--release-set", "0.4.0"]]) expect(run(args)).toMatchObject({ code: 1, errors: expect.stringMatching(/package-size-cap @openlup\/pub: files \d+ exceeds cap 1; raise the cap in a reviewed PR/u) });
    writeFileSync(join(root, "packages/pub/dist/leak.test.js"), "export const leak = true;\n");
    for (const args of [[], ["--release-set", "0.4.0"]]) expect(run(args)).toMatchObject({ code: 1, errors: expect.stringContaining("package-content-allowlist @openlup/pub:dist/leak.test.js:") });
    expect(run(["--manifest-only", "--cold"]).code).toBe(2);
  }, 60_000);
  it("packs clean packages and refuses a dirty one", () => {
    const errors = quiet();
    const root = fixture();
    expect(runPackagesCheck(root, ["--pack"])).toBe(0);
    writeFileSync(join(root, "packages/demo/src/a.ts"), "export const a = 2;\n");
    expect(runPackagesCheck(root, ["--pack"])).toBe(1);
    expect(errors.mock.calls.flat().join("\n")).toMatch(/dirty-tree/);
  }, 60_000);
  it("keeps only publishable tarballs, with a manifest of their versions and digests", () => {
    quiet();
    const root = fixture();
    expect(runPackagesCheck(root, ["--out", "out", "--release-tag", "openlup-pub-v0.4.0"])).toBe(0);
    const manifest = JSON.parse(readFileSync(join(root, "out", PACKAGES_MANIFEST_FILE), "utf8"));
    expect(manifest).toMatchObject({ schemaVersion: 2, packages: [{ name: "@openlup/pub", version: "0.4.0", filename: "openlup-pub-0.4.0.tgz" }] });
    expect(manifest).not.toHaveProperty("version");
    expect(manifest.commit).toBe(execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim());
    const tarball = readFileSync(join(root, "out", "openlup-pub-0.4.0.tgz"));
    expect(manifest.packages[0].sha256).toBe(createHash("sha256").update(tarball).digest("hex"));
    expect(existsSync(join(root, "out", "openlup-demo-0.1.0.tgz"))).toBe(false);
    expect(runPackagesCheck(root, ["--out", "out"])).toBe(2);
    writeFileSync(join(root, "a-file"), "x");
    expect(runPackagesCheck(root, ["--out", "a-file"])).toBe(2);
  }, 60_000);
  it("keeps nothing when a check finds anything", () => {
    quiet();
    const root = fixture();
    expect(runPackagesCheck(root, ["--out", "out", "--release-tag", "openlup-pub-v1.5.0"])).toBe(1);
    expect(existsSync(join(root, "out"))).toBe(false);
  }, 60_000);
  it.each(["dist/a.js", "dist/a.d.ts", "src/a.ts"])("refuses to keep a pack missing the concrete export target %s", (missing) => {
    const errors = quiet();
    const root = fixture();
    const path = join(root, "packages/pub/package.json");
    const manifest = JSON.parse(readFileSync(path, "utf8"));
    manifest.exports = { ".": { "core-source": "./src/a.ts", types: "./dist/a.d.ts", default: "./dist/a.js" } };
    manifest.files = ["README.md", "dist/a.js", "dist/a.d.ts", "src/a.ts"].filter((target) => target !== missing);
    manifest.scripts.build = "node -e \"const fs=require('node:fs');fs.mkdirSync('dist',{recursive:true});fs.writeFileSync('dist/a.js','export const a = 1;\\n');fs.writeFileSync('dist/a.d.ts','export declare const a = 1;\\n')\"";
    writeFileSync(path, JSON.stringify(manifest));
    git(root, "add", "--all");
    git(root, "commit", "-qm", "omit an export from the pack");

    expect(runPackagesCheck(root, ["--out", "out", "--release-tag", "openlup-pub-v0.4.0"])).toBe(1);
    expect(errors.mock.calls.flat().join("\n")).toContain(`missing-export @openlup/pub:${missing}:`);
    expect(errors.mock.calls.flat().join("\n")).toContain(`target ./${missing} is not packed`);
    expect(existsSync(join(root, "out"))).toBe(false);
  }, 60_000);
  it("packs only the package a release tag names", () => {
    const logs = vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const root = fixture();
    expect(runPackagesCheck(root, ["--pack", "--release-tag", "openlup-pub-v0.4.0"])).toBe(0);
    const packed = logs.mock.calls.flat().filter((line) => String(line).startsWith("packed "));
    expect(packed).toEqual([expect.stringMatching(/^packed @openlup\/pub@0\.4\.0: openlup-pub-0\.4\.0\.tgz, /u)]);
  }, 60_000);
  it("resolves an absolute out directory as given", () => {
    quiet();
    const root = fixture();
    const outside = mkdtempSync(join(tmpdir(), "packages-out-"));
    roots.push(outside);
    expect(runPackagesCheck(root, ["--out", outside])).toBe(0);
    expect(existsSync(join(outside, PACKAGES_MANIFEST_FILE))).toBe(true);
  }, 60_000);
  it("requires a release tag to name a publishable package at its manifest version", () => {
    const errors = quiet();
    const root = fixture();
    const refusal = (tag: string) => { errors.mockClear(); expect(runPackagesCheck(root, ["--release-tag", tag]), tag).toBe(1); return errors.mock.calls.flat().join("\n"); };
    expect(runPackagesCheck(root, ["--release-tag", "openlup-pub-v0.4.0"])).toBe(0);
    expect(refusal("openlup-pub-v0.4.1")).toMatch(/^release-version openlup-pub-v0\.4\.1: @openlup\/pub is at 0\.4\.0; this release needs 0\.4\.1$/mu);
    expect(refusal("openlup-demo-v0.1.0")).toMatch(/^release-tag openlup-demo-v0\.1\.0: packages\/demo is not a publishable package/mu);
    expect(refusal("openlup-absent-v1.0.0")).toMatch(/^release-tag openlup-absent-v1\.0\.0: packages\/absent is not a publishable package/mu);
    for (const tag of ["openlup-source-preview/1", "v1.4.0", "x-openlup-pub-v1.4.0", "openlup-pub-v1.4.0-rc.1", "openlup-pub-v1.4.0x", "openlup-pub-v01.4.0"]) expect(refusal(tag)).toMatch(/^release-tag .*: a package release tag is openlup-<package>-v<MAJOR\.MINOR\.PATCH>$/mu);
  });
  it("admits only publishable packages to a release tag, a set and the kept tarballs", () => {
    const errors = quiet();
    const config = { schemaVersion: 2, packages: [{ name: "@openlup/demo", directory: "packages/demo", publish: false }, { name: "@openlup/pub", directory: "packages/pub", publish: true }], unreleased: [{ directory: "packages/next", reason: "a module still in progress" }] };
    const root = fixture({ "config/openlup-packages.json": JSON.stringify(config), "packages/next/package.json": JSON.stringify({ name: "@openlup/next", version: "0.4.0", private: true, exports: { ".": "./dist/a.js" }, scripts: { build } }) });
    const kept = (args: string[]) => { const out = mkdtempSync(join(tmpdir(), "packages-out-")); roots.push(out); expect(runPackagesCheck(root, ["--out", out, ...args]), args.join(" ")).toBe(0); return readdirSync(out).sort(); };
    for (const args of [[], ["--release-set", "0.4.0"], ["--release-tag", "openlup-pub-v0.4.0"]]) expect(kept(args), args.join(" ")).toEqual(["openlup-pub-0.4.0.tgz", PACKAGES_MANIFEST_FILE]);
    expect(runPackagesCheck(root, ["--release-tag", "openlup-next-v0.4.0"])).toBe(1);
    expect(errors.mock.calls.flat().join("\n")).toMatch(/^release-tag openlup-next-v0\.4\.0: packages\/next is not a publishable package/mu);
    const stray = fixture({ "packages/stray/package.json": JSON.stringify({ name: "@openlup/stray", version: "0.4.0", private: true }) });
    errors.mockClear();
    expect(runPackagesCheck(stray, ["--out", "out", "--release-set", "0.4.0"])).toBe(1);
    expect(errors.mock.calls.flat().join("\n")).toMatch(/^unlisted-package packages\/stray: /mu);
    expect(existsSync(join(stray, "out"))).toBe(false);
  }, 120_000);
  it("does not inherit a missing prerequisite or emit publication inputs after a failed prerequisite build", () => {
    quiet();
    for (const prerequisite of ["node -e \"process.exit(1)\"", "node -e \"console.log('no declarations')\""]) {
      const root = peers(prerequisite);
      mkdirSync(join(root, "packages/pub/dist")); writeFileSync(join(root, "packages/pub/dist/a.js"), "stale declarations\n");
      expect(() => runPackagesCheck(root, ["--cold", "--out", "out", "--release-tag", "openlup-kit-v0.4.0"])).toThrow();
      expect(existsSync(join(root, "out"))).toBe(false);
      expect(existsSync(join(root, "packages/pub/dist/a.js"))).toBe(false);
    }
  }, 60_000);
  it("refuses unsupported output layouts and dangling dist symlinks before any cold deletion", () => {
    quiet();
    const link = peers(); symlinkSync("missing-output", join(link, "packages/pub/dist"));
    expect(() => runPackagesCheck(link, ["--cold", "--out", "out"])).toThrow(/is a symlink/);
    expect(lstatSync(join(link, "packages/pub/dist")).isSymbolicLink()).toBe(true);
    const layout = peers(), path = join(layout, "packages/pub/package.json");
    const manifest = JSON.parse(readFileSync(path, "utf8")); manifest.files = ["lib/**", "README.md"];
    writeFileSync(path, JSON.stringify(manifest)); git(layout, "add", "-A"); git(layout, "commit", "-qm", "unsupported layout");
    expect(() => runPackagesCheck(layout, ["--cold", "--out", "out"])).toThrow(/no declared dist/);
    expect(existsSync(join(layout, "out"))).toBe(false);
  });
  it.each(["packages/kit", "packages"])("refuses a symlink at %s before cleaning any unselected package output", (linked) => {
    quiet();
    const root = peers(), external = mkdtempSync(join(tmpdir(), "packages-external-")); roots.push(external);
    execFileSync("cp", ["-R", join(root, linked), join(external, "target")]);
    const target = linked === "packages" ? "target/kit" : "target";
    mkdirSync(join(external, target, "dist")); writeFileSync(join(external, target, "dist/precious.js"), "preserve external bytes\n");
    rmSync(join(root, linked), { recursive: true }); symlinkSync(join(external, "target"), join(root, linked));
    let exit: number;
    try { exit = runPackagesCheck(root, ["--cold", "--out", "out", "--release-tag", "openlup-pub-v0.4.0"]); }
    catch (error) { expect(String(error)).toMatch(/symlink in its package path/); exit = 1; }
    expect(exit).toBe(1);
    expect(readFileSync(join(external, target, "dist/precious.js"), "utf8")).toBe("preserve external bytes\n");
    expect(existsSync(join(root, "out"))).toBe(false);
  });
  it("refuses dirty unselected cleanup paths before deleting any output", () => {
    quiet();
    const root = peers(); mkdirSync(join(root, "packages/pub/dist"));
    writeFileSync(join(root, "packages/pub/dist/a.js"), "preserve until clean\n");
    writeFileSync(join(root, "packages/kit/src/a.ts"), "export const a = 2;\n");
    expect(() => runPackagesCheck(root, ["--cold", "--out", "out", "--release-tag", "openlup-pub-v0.4.0"])).toThrow(/uncommitted cold cleanup changes/);
    expect(readFileSync(join(root, "packages/pub/dist/a.js"), "utf8")).toBe("preserve until clean\n");
    expect(existsSync(join(root, "out"))).toBe(false);
  });
  it("refuses dependency cycles and does not delete tracked build output", () => {
    quiet();
    const root = peers(), path = join(root, "packages/pub/package.json");
    const manifest = JSON.parse(readFileSync(path, "utf8"));
    manifest.dependencies = { "@openlup/kit": "0.4.0" };
    writeFileSync(path, JSON.stringify(manifest)); git(root, "add", "-A"); git(root, "commit", "-qm", "cycle");
    expect(() => runPackagesCheck(root, ["--cold", "--out", "out", "--release-tag", "openlup-kit-v0.4.0"])).toThrow(/dependency cycle/);
    const tracked = peers(); mkdirSync(join(tracked, "packages/pub/dist"));
    writeFileSync(join(tracked, "packages/pub/dist/a.js"), "tracked\n");
    git(tracked, "add", "-f", "packages/pub/dist/a.js"); git(tracked, "commit", "-qm", "tracked output");
    expect(() => runPackagesCheck(tracked, ["--cold", "--out", "out"])).toThrow(/contains tracked files/);
    expect(readFileSync(join(tracked, "packages/pub/dist/a.js"), "utf8")).toBe("tracked\n");
  }, 60_000);

});

describe("API snapshot Migration blocks", () => {
  const declarations = ["export declare const a: number;", "export declare const b: number;"];
  const snapshot = (lines: readonly string[], maturity = "candidate") => `# . API declaration snapshot\n\nMaturity: **${maturity}**.\n\nGenerated by \`npm run api:update\`. Every change requires explicit review.\n\n## dist/a.d.ts\n\n\`\`\`ts\n${lines.join("\n")}\n\`\`\`\n`;
  const changelog = (unreleased: string) => `# Changelog\n\n${unreleased}## [0.4.0]\n\n- An older change.\n\n  Migration: an older block, which does not count.\n`;
  const UNRELEASED = "## [Unreleased]\n\n- A change.\n\n", BLOCK = "## [Unreleased]\n\n- A change.\n\n  Migration: before `a: number`, after `a: string`.\n\n";
  const head = (root: string) => execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
  const gates = (surface: Record<string, string>) => JSON.stringify({ packageSurface: Object.fromEntries(Object.entries(surface).map(([key, snapshot]) => [key, { snapshot }])) });
  /** Both packages with one API snapshot, and `overrides`, at a base commit, and `change` committed on top of it as the head; the check, ready to run. */
  function compare(change: (write: (path: string, contents: string) => void, root: string) => void, overrides: Record<string, string> = {}): () => void {
    const root = fixture({ ...Object.fromEntries(["demo", "pub"].flatMap((name) => [[`packages/${name}/release-gates.json`, gates({ ".": "api/a.api.md" })], [`packages/${name}/api/a.api.md`, snapshot(declarations)], [`packages/${name}/CHANGELOG.md`, changelog(UNRELEASED)]])), ...overrides });
    const base = head(root);
    change((path, contents) => writeFileSync(join(root, path), contents), root);
    for (const args of [["add", "-A"], ["commit", "-qm", "head"]]) execFileSync("git", ["-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", ...args], { cwd: root, stdio: "ignore" });
    return () => assertMigrationBlocks(root, base, head(root));
  }
  const SNAPSHOT = "packages/pub/api/a.api.md", removed = snapshot(declarations.slice(0, 1));
  const red = /^migration-block @openlup\/pub: packages\/pub\/api\/a\.api\.md removes or changes a declaration line since [0-9a-f]{40}, and its "## \[Unreleased\]" section has no Migration: block; /u;

  it("requires a Migration: block for a removed or changed declaration of a publishable package", () => {
    expect(compare((write) => write(SNAPSHOT, removed)), "a removed declaration").toThrow(red);
    expect(compare((write) => write(SNAPSHOT, snapshot(["export declare const a: string;", declarations[1]!]))), "a changed declaration").toThrow(red);
    expect(compare((_, root) => rmSync(join(root, SNAPSHOT))), "a removed snapshot").toThrow(red);
    for (const unreleased of ["", `${BLOCK}${BLOCK}`]) expect(compare((write) => { write(SNAPSHOT, removed); write("packages/pub/CHANGELOG.md", changelog(unreleased)); }), "not one Unreleased section").toThrow(/CHANGELOG\.md has [02] "## \[Unreleased\]" sections, not one/u);
  }, 60_000);
  it("accepts migration notes moved by the actual set bump in the same API-change candidate", () => {
    const lock = JSON.stringify({ packages: { "packages/pub": { version: "0.4.0" }, "packages/demo": { version: "0.1.0" } } }, null, 2);
    expect(compare((write, root) => { write(SNAPSHOT, removed); write("packages/pub/CHANGELOG.md", changelog(BLOCK)); bumpSet(root, "0.5.0"); }, { "package-lock.json": lock })).not.toThrow();
  });
  it("refuses mismatched lockfile carriers after a combined set bump", () => {
    const lock = JSON.stringify({ packages: { "packages/pub": { version: "0.4.0" }, "packages/demo": { version: "0.1.0" } } }, null, 2);
    for (const carrier of ["package-lock.json", "packages/pub/package-lock.json"]) {
      expect(compare((write, root) => {
        write(SNAPSHOT, removed); write("packages/pub/CHANGELOG.md", changelog(BLOCK)); bumpSet(root, "0.5.0");
        write(carrier, JSON.stringify({ version: "0.4.0", packages: { "": { version: "0.4.0" }, "packages/pub": { version: "0.4.0" } } }));
      }, { "package-lock.json": lock }), carrier).toThrow(red);
    }
  });
  it("refuses candidate migration notes above Unreleased with otherwise coherent carriers", () => {
    const lock = JSON.stringify({ packages: { "packages/pub": { version: "0.4.0" }, "packages/demo": { version: "0.1.0" } } }, null, 2);
    const prepare = (write: (path: string, contents: string) => void, root: string) => { write(SNAPSHOT, removed); write("packages/pub/CHANGELOG.md", changelog(BLOCK)); bumpSet(root, "0.5.0"); };
    expect(compare(prepare, { "package-lock.json": lock }), "accepted notes below empty Unreleased").not.toThrow();
    expect(compare((write, root) => {
      prepare(write, root);
      const notes = readFileSync(join(root, "packages/pub/CHANGELOG.md"), "utf8");
      write("packages/pub/CHANGELOG.md", notes.replace("## [Unreleased]\n\n", "") + "\n## [Unreleased]\n\n");
    }, { "package-lock.json": lock }), "same notes above empty Unreleased").toThrow(red);
  });
  it("refuses stale private-package internal pins in either carrier after an actual set bump", () => {
    const privateManifest = { name: "@openlup/demo", version: "0.1.0", private: true, files: ["dist/**"], exports: { ".": "./dist/a.js" }, scripts: { build }, peerDependencies: { "@openlup/pub": "0.4.0" } };
    const carrier = { version: "0.1.0", peerDependencies: { "@openlup/pub": "0.4.0" } };
    const overrides = {
      "packages/demo/package.json": JSON.stringify(privateManifest, null, 2),
      "package-lock.json": JSON.stringify({ packages: { "packages/pub": { version: "0.4.0" }, "packages/demo": carrier } }, null, 2),
      "packages/demo/package-lock.json": JSON.stringify({ version: "0.1.0", packages: { "": carrier } }, null, 2),
    };
    const prepare = (write: (path: string, contents: string) => void, root: string) => { write(SNAPSHOT, removed); write("packages/pub/CHANGELOG.md", changelog(BLOCK)); bumpSet(root, "0.5.0"); };
    expect(compare(prepare, overrides), "accepted private manifest/root/own carrier pin update").not.toThrow();
    const rootWithoutPrivateCarrier = JSON.stringify({ packages: { "packages/pub": { version: "0.4.0" } } }, null, 2);
    expect(compare(prepare, { ...overrides, "package-lock.json": rootWithoutPrivateCarrier }), "accepted private package with no prior root carrier and coherent own pins").not.toThrow();
    expect(compare((write, root) => {
      prepare(write, root);
      const lock = JSON.parse(readFileSync(join(root, "package-lock.json"), "utf8")); delete lock.packages["packages/demo"];
      write("package-lock.json", JSON.stringify(lock, null, 2));
    }, overrides), "removed previously existing private root carrier").toThrow(red);
    for (const path of ["package-lock.json", "packages/demo/package-lock.json"]) {
      expect(compare((write, root) => {
        prepare(write, root);
        const lock = JSON.parse(readFileSync(join(root, path), "utf8"));
        lock.packages[path === "package-lock.json" ? "packages/demo" : ""].peerDependencies["@openlup/pub"] = "0.4.0";
        write(path, JSON.stringify(lock, null, 2));
      }, overrides), `stale private pin in ${path}`).toThrow(red);
    }
  }, 60_000);
  it("refuses stale, duplicated and wrong-version notes in otherwise coherent prepared sets", () => {
    const released = (version: string) => `## [Unreleased]\n\n## [${version}]\n\n  Migration: before a, after b.\n\n`;
    const lock = JSON.stringify({ packages: { "packages/pub": { version: "0.4.0" }, "packages/demo": { version: "0.1.0" } } }, null, 2);
    const raise = (write: (path: string, contents: string) => void, root: string, version: string) => {
      write(SNAPSHOT, removed);
      write("packages/pub/CHANGELOG.md", changelog(BLOCK)); bumpSet(root, version);
    };
    expect(compare((write, root) => raise(write, root, "0.5.0"), { "package-lock.json": lock }), "accepted coherent control").not.toThrow();
    expect(compare((write) => { write(SNAPSHOT, removed); write("packages/pub/CHANGELOG.md", released("0.4.0")); }, { "package-lock.json": lock }), "stale same version").toThrow(red);
    expect(compare((write, root) => { raise(write, root, "0.5.0"); write("packages/pub/CHANGELOG.md", released("0.4.0")); }, { "package-lock.json": lock }), "wrong notes version").toThrow(red);
    expect(compare((write, root) => { raise(write, root, "0.5.0"); write("packages/pub/CHANGELOG.md", released("0.5.0") + "## [0.5.0]\n\nMigration: duplicate\n"); }, { "package-lock.json": lock }), "duplicate release section").toThrow(red);
  }, 60_000);
  it("refuses mixed versions when both publishable packages and their lock carriers are otherwise valid", () => {
    const overrides = {
      "config/openlup-packages.json": JSON.stringify({ schemaVersion: 2, packages: ["demo", "pub"].map((name) => ({ name: `@openlup/${name}`, directory: `packages/${name}`, publish: true })), unreleased: [] }),
      "packages/demo/package.json": JSON.stringify({ name: "@openlup/demo", version: "0.4.0", description: "Neutral package fixture description meeting length gate.", keywords: ["openlup", "fixture"], homepage: "https://openlup.com", bugs: { url: "https://github.com/openlup/openlup/issues" }, license: "Apache-2.0", files: ["dist/**", "README.md"], publishConfig: { access: "public", provenance: true, tag: "preview" }, repository: { type: "git", url: PUBLIC_REPOSITORY_URL, directory: "packages/demo" }, exports: { ".": "./dist/a.js" }, scripts: { build } }, null, 2),
      "packages/demo/README.md": `# @openlup/demo\n\n${"Neutral package documentation fixture line for packing gates. ".repeat(4)}\n`,
      "package-lock.json": JSON.stringify({ packages: { "packages/pub": { version: "0.4.0" }, "packages/demo": { version: "0.4.0" } } }, null, 2),
    };
    const prepare = (write: (path: string, contents: string) => void, root: string) => { write(SNAPSHOT, removed); write("packages/pub/CHANGELOG.md", changelog(BLOCK)); bumpSet(root, "0.5.0"); };
    expect(compare(prepare, overrides), "accepted coherent two-package control").not.toThrow();
    expect(compare((write, root) => {
      prepare(write, root);
      const manifest = JSON.parse(readFileSync(join(root, "packages/demo/package.json"), "utf8"));
      write("packages/demo/package.json", JSON.stringify({ ...manifest, version: "0.4.0" }));
      const lock = JSON.parse(readFileSync(join(root, "package-lock.json"), "utf8")); lock.packages["packages/demo"].version = "0.4.0";
      write("package-lock.json", JSON.stringify(lock));
    }, overrides), "mixed versions with matching carriers").toThrow(red);
  });
  it("needs no block for a pure addition, a header change or a package that is not publishable", () => {
    expect(compare((write) => { write(SNAPSHOT, removed); write("packages/pub/CHANGELOG.md", changelog(BLOCK)); }), "a removal with its block").not.toThrow();
    expect(compare((write) => write(SNAPSHOT, snapshot([...declarations, "export declare const c: number;"]))), "a pure addition").not.toThrow();
    expect(compare((write) => write(SNAPSHOT, snapshot(declarations, "experimental"))), "a header change").not.toThrow();
    expect(compare((write) => write("packages/demo/api/a.api.md", removed)), "a removal in a package that is not publishable").not.toThrow();
  }, 60_000);
  it("compares each base subpath with the head's snapshot for it, in order, and counts only a Migration: at a line start", () => {
    const GATES = "packages/pub/release-gates.json", renamed = (write: (path: string, contents: string) => void, root: string, key: string) => { write(GATES, gates({ [key]: "api/b.api.md" })); rmSync(join(root, SNAPSHOT)); write("packages/pub/api/b.api.md", snapshot(declarations)); };
    expect(compare((write) => write(GATES, gates({}))), "a subpath removed, its snapshot left in place").toThrow(red);
    expect(compare((_, root) => rmSync(join(root, GATES))), "the head release-gates.json removed").toThrow(red);
    expect(compare((write, root) => renamed(write, root, "./b")), "a subpath renamed with its snapshot").toThrow(red);
    expect(compare((write, root) => { renamed(write, root, "./b"); write("packages/pub/CHANGELOG.md", changelog(BLOCK)); }), "a renamed subpath with its block").not.toThrow();
    expect(compare((write, root) => renamed(write, root, ".")), "a snapshot moved under the same subpath").not.toThrow();
    expect(compare((write) => write(SNAPSHOT, snapshot([...declarations].reverse()))), "a reordered snapshot").toThrow(red);
    expect(compare((write) => { write(SNAPSHOT, removed); write("packages/pub/CHANGELOG.md", changelog("## [Unreleased]\n\n- Mentions a Migration: later\n\n")); }), "a mid-line Migration:").toThrow(red);
  }, 60_000);
  it("normalises base snapshot paths and refuses a base gates file or snapshot it cannot read or that lies outside the package", () => {
    const touch = (write: (path: string, contents: string) => void) => write("packages/pub/CHANGELOG.md", changelog(BLOCK));
    for (const spelling of ["api/./a.api.md", "api//a.api.md"]) expect(compare((write) => write(SNAPSHOT, removed), { "packages/pub/release-gates.json": gates({ ".": spelling }) }), spelling).toThrow(red);
    expect(compare((write) => write(SNAPSHOT, removed), { "packages/pub/release-gates.json": gates({ ".": "../demo/api/a.api.md" }) }), "outside").toThrow(/^migration-block: packages\/pub\/release-gates\.json lists the snapshot \.\.\/demo\/api\/a\.api\.md, which is not a path inside packages\/pub$/u);
    expect(compare(touch, { "packages/pub/release-gates.json": gates({ ".": "api/a.api.md", "./gone": "api/gone.api.md" }) }), "a snapshot absent at the base").toThrow(/^migration-block: packages\/pub\/api\/gone\.api\.md cannot be read at the base [0-9a-f]{40}$/u);
    expect(compare(touch, { "packages/pub/release-gates.json": "{}" }), "a base gates file without packageSurface").toThrow(/^migration-block: packages\/pub\/release-gates\.json at [0-9a-f]{40} has no packageSurface object$/u);
    const config = JSON.stringify({ schemaVersion: 2, packages: [{ name: "@openlup/pub", directory: "packages/pub", publish: true }, { name: "@openlup/gone", directory: "packages/gone", publish: true }], unreleased: [{ directory: "packages/demo", reason: "a fixture" }] });
    expect(compare(touch, { "config/openlup-packages.json": config }), "a gates file absent at the base").toThrow(/^migration-block: packages\/gone\/release-gates\.json cannot be read at the base [0-9a-f]{40}$/u);
  }, 60_000);
  it("checks the packages publishable at the base", () => {
    const config = (demo: boolean, pub: boolean) => JSON.stringify({ schemaVersion: 2, packages: [{ name: "@openlup/demo", directory: "packages/demo", publish: demo }, ...(pub ? [{ name: "@openlup/pub", directory: "packages/pub", publish: true }] : [])], unreleased: pub ? [] : [{ directory: "packages/pub", reason: "withdrawn" }] });
    expect(compare((write) => { write(SNAPSHOT, removed); write("config/openlup-packages.json", config(false, false)); }), "un-admitted at the head").toThrow(red);
    expect(compare((write) => { write("packages/demo/api/a.api.md", removed); write("config/openlup-packages.json", config(true, true)); }), "admitted at the head").not.toThrow();
  }, 60_000);
  it("ignores doc comments and reads each specifier of a one-line export list as its own line", () => {
    const listed = (names = "a, b, c", doc = "/** The first. */", added: readonly string[] = []) => snapshot([doc, declarations[0]!, `${declarations[1]} /* trailing */`, ...added, `export { ${names}, } from "./x.js";`, 'export type { T } from "./t.js";']);
    const from = (after: string) => compare((write) => write(SNAPSHOT, after), { [SNAPSHOT]: listed() });
    expect(from(listed("a, b, c, d")), "a name added at the end").not.toThrow();
    expect(from(listed("a, d, b, c")), "a name added in the middle").not.toThrow();
    expect(from(listed(undefined, "/** The first, reworded. */")), "a reworded doc comment").not.toThrow();
    expect(from(listed(undefined, "/**\n * The first,\n * over three lines.\n */", ["/** @beta */"])), "doc comments added").not.toThrow();
    expect(from(listed("a, b, normalize, c", "/** The first, reworded. */", ["/** Normalises a request. */", "export declare function normalize(request: string): string;"])), "a reworded comment, a new declaration and its name in the list").not.toThrow();
    for (const names of ["a, c", "a, b"]) expect(from(listed(names)), `a name removed: ${names}`).toThrow(red);
    expect(from(listed("a as d, b, c")), "a specifier renamed").toThrow(red);
    expect(from(listed().replace('export type { T } from "./t.js";', 'export { T } from "./t.js";')), "the type keyword dropped").toThrow(red);
    expect(from(listed().replace('"./x.js"', '"./y.js"')), "the from clause changed").toThrow(red);
    expect(from(listed().replace(declarations[0]!, "export declare const a: string;")), "a declaration changed under an unchanged comment").toThrow(red);
    expect(from(listed().replace(`${declarations[1]} /* trailing */`, "export declare const b: string; /* trailing */")), "a declaration with a trailing comment changed").toThrow(red);
  }, 120_000);
  it("removes a comment that opens a line, never the code after it", () => {
    const from = (before: readonly string[], after: readonly string[]) => compare((write) => write(SNAPSHOT, snapshot(after)), { [SNAPSHOT]: snapshot(before) });
    const constant = "/** @beta */ export declare const x: A;", fn = "/** @beta */ export declare function f(request: A): B;";
    const closing = (code: string) => ["/**", " * Over three lines.", ` */ ${code}`];
    const real = ["/** @beta */ export declare class InvalidFulfillmentFactError extends Error {", "    readonly reason: string;", "    constructor(reason: string);", "}"];
    expect(from([constant], [constant.replace("x: A", "x: B")]), "a constant's type after a same-line comment").toThrow(red);
    expect(from([fn], [fn.replace("request: A", "request: C")]), "a parameter type after a same-line comment").toThrow(red);
    expect(from(closing("export declare const y: A;"), closing("export declare const y: B;")), "the code after a multi-line comment's close").toThrow(red);
    expect(from(real, [real[0]!.replace("extends Error", "extends RangeError"), ...real.slice(1)]), "a real fulfillment line's extends").toThrow(red);
    expect(from([constant], [constant.replace("@beta", "@public")]), "only the tag changed").not.toThrow();
    expect(from([constant], ["/** @beta */", "export declare const x: A;"]), "the comment moved onto its own line").not.toThrow();
  }, 60_000);
  it("refuses, block or not, a head the next pull request could not read as its base", () => {
    const both = JSON.stringify({ schemaVersion: 2, packages: ["demo", "pub"].map((name) => ({ name: `@openlup/${name}`, directory: `packages/${name}`, publish: true })), unreleased: [] });
    const blocked = (write: (path: string, contents: string) => void) => { write(SNAPSHOT, removed); for (const name of ["demo", "pub"]) write(`packages/${name}/CHANGELOG.md`, changelog(BLOCK)); };
    const admitted = (write: (path: string, contents: string) => void) => { blocked(write); write("config/openlup-packages.json", both); };
    expect(compare((write, root) => { blocked(write); rmSync(join(root, "config/openlup-packages.json")); }), "no config at the head").toThrow(/^migration-block: config\/openlup-packages\.json cannot be read or parsed at the head [0-9a-f]{40}$/u);
    expect(compare((write, root) => { admitted(write); rmSync(join(root, "packages/demo/release-gates.json")); }), "newly publishable without a gates file").toThrow(/^migration-block: packages\/demo\/release-gates\.json cannot be read at the head [0-9a-f]{40}$/u);
    expect(compare((write) => { admitted(write); write("packages/demo/release-gates.json", "{}"); }), "newly publishable without packageSurface").toThrow(/^migration-block: packages\/demo\/release-gates\.json at [0-9a-f]{40} has no packageSurface object$/u);
    expect(compare((write) => { blocked(write); write("packages/pub/release-gates.json", gates({ ".": "api/a.api.md", "./more": "api/more.api.md" })); }), "a head snapshot missing").toThrow(/^migration-block: packages\/pub\/api\/more\.api\.md cannot be read at the head [0-9a-f]{40}$/u);
    expect(compare((write) => { blocked(write); write("packages/pub/release-gates.json", gates({ ".": "api/a.api.md", "./out": "../demo/api/a.api.md" })); }), "a head snapshot outside the package").toThrow(/^migration-block: packages\/pub\/release-gates\.json lists the snapshot \.\.\/demo\/api\/a\.api\.md, which is not a path inside packages\/pub$/u);
    expect(compare(blocked), "the same removal with its block, the head readable").not.toThrow();
  }, 60_000);
  it("admits a package with its gates file and snapshots, and reads a withdrawn package's missing files as a removal", () => {
    const listing = (publishable: readonly string[], unreleased: readonly string[]) => JSON.stringify({ schemaVersion: 2, packages: publishable.map((name) => ({ name: `@openlup/${name}`, directory: `packages/${name}`, publish: true })), unreleased: unreleased.map((name) => ({ directory: `packages/${name}`, reason: "a module in progress" })) });
    expect(compare((write) => write("config/openlup-packages.json", listing(["demo", "pub"], [])), { "config/openlup-packages.json": listing(["pub"], ["demo"]) }), "the module's final pull request").not.toThrow();
    const withdraw = (write: (path: string, contents: string) => void, root: string) => { write("config/openlup-packages.json", listing(["demo"], ["pub"])); rmSync(join(root, "packages/pub/release-gates.json")); };
    expect(compare(withdraw), "withdrawn, its gates file removed").toThrow(red);
    expect(compare((write, root) => { withdraw(write, root); write("packages/pub/CHANGELOG.md", changelog(BLOCK)); }), "the same with a block").not.toThrow();
  }, 60_000);
  it("treats pure z.ZodEnum key-order and parenthesised string-union permutations as non-breaking, while refusing removals or renames", () => {
    const enumBlock = (members: readonly string[]) => [
      "export declare const statusSchema: z.ZodEnum<{",
      ...members.map((m) => `    ${m}: "${m}";`),
      "}>;",
    ];
    const from = (before: readonly string[], after: readonly string[]) =>
      compare((write) => write(SNAPSHOT, snapshot(after)), { [SNAPSHOT]: snapshot(before) });

    expect(
      from(enumBlock(["draft", "created", "closed"]), enumBlock(["created", "closed", "draft"])),
      "pure z.ZodEnum key reordering",
    ).not.toThrow();
    expect(
      from(enumBlock(["draft", "created"]), enumBlock(["created", "draft", "archived"])),
      "additive z.ZodEnum member with reordered keys",
    ).not.toThrow();
    expect(
      from(enumBlock(["draft", "created", "closed"]), enumBlock(["draft", "created"])),
      "removed z.ZodEnum member",
    ).toThrow(red);
    expect(
      from(enumBlock(["draft", "created"]), enumBlock(["draft", "published"])),
      "renamed z.ZodEnum member",
    ).toThrow(red);
    expect(
      from(
        ['declare const fields: readonly [...("alpha" | "beta" | "gamma")[]];'],
        ['declare const fields: readonly [...("gamma" | "alpha" | "beta")[]];'],
      ),
      "pure parenthesised string-literal union reordering",
    ).not.toThrow();
    expect(
      from(
        ['declare const fields: readonly [...("alpha" | "beta" | "gamma")[]];'],
        ['declare const fields: readonly [...("alpha" | "beta")[]];'],
      ),
      "removed member in parenthesised string-literal union",
    ).toThrow(red);
  }, 60_000);
});
