import { createSourceReleaseContract, deriveSourceReleaseContract } from "../oss-source-release-contract.ts";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import ts from "typescript";
import type { GithubFetch } from "../source-preview-release.ts";
import { PUBLIC_REPOSITORY_URL } from "./package-manifest-policy.ts";
import { RELEASE_APP, assertStableSetExportsUnchanged, assertRegistryReady, assertReleaseCandidate, assertTagAbsent, assertVersionUnpublished, checkPackageDraft, setReleaseInputs, packageReleaseInputs, preflightPackageRelease, preflightSetRelease, preparePackageRelease, readPackument, verifyPackageRelease } from "./package-release.ts";


/** Minimal committed source snapshot for release falsifiers; classification stays explicit, and guide pages are admitted by pattern. */
function snapshotFixture(root: string, write: (path: string, bytes: string) => void): void {
  for (const path of ["package.json", "package-lock.json", "packages/core/package-lock.json", "config/platform-migration-manifest.json", "src/integrations/supabase/types.ts", "config/openlup-policy-registry.json"]) {
    if (!existsSync(join(root, path))) write(path, "{}\n");
  }
  const zero = `sha256-${"0".repeat(64)}`;
  write("config/openlup-source-release-contract.json", createSourceReleaseContract({ inventoryDigest: zero, classDigest: zero, packageDigest: zero, rootLockDigest: zero, coreLockDigest: zero, migrationManifestDigest: zero, databaseTypesDigest: zero, policyRegistryDigest: zero, publicationCatalogDigest: zero }).contents);
  write("config/openlup-publication-catalog.json", "{}\n");
  const paths = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "-z"], { cwd: root, encoding: "utf8" }).split("\0").filter(Boolean);
  write("config/openlup-publication-catalog.json", JSON.stringify({ schemaVersion: 1, publicPaths: [...new Set(paths)].filter((path) => !path.startsWith("packages/core/docs/guide/")).sort().map((path) => ({ path, class: "public-output" })), guardViability: [] }));
  const inventory = [...new Set(paths)].sort().map((path) => ({ path, mode: "100644" }));
  write("config/openlup-source-release-contract.json", deriveSourceReleaseContract((path) => existsSync(join(root, path)) ? readFileSync(join(root, path)) : undefined, inventory).contents);
}

const target = "a".repeat(40), tagObject = "c".repeat(40), api = "https://api.github.com/repos/openlup/openlup", registry = "https://registry.npmjs.org/@openlup%2fcore";
const input = packageReleaseInputs("core", "0.11.0", target, "Reviewed release note.\n");
const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); });

/** Answers each URL, without an npm cache-bypass query, from a table; anything else is a 404, as GitHub and npm answer an absent object. */
const routes = (table: Record<string, Response | (() => Response)>): GithubFetch & { calls: string[] } => {
  const calls: string[] = [];
  const fetcher = async (url: string) => { calls.push(url); const answer = table[url.startsWith(registry) ? url.split("?")[0]! : url]; return typeof answer === "function" ? answer() : answer?.clone() ?? new Response(null, { status: 404 }); };
  return Object.assign(fetcher, { calls });
};
const packument = (versions: string[], times: string[] = versions) => Response.json({ name: "@openlup/core", versions: Object.fromEntries(versions.map((version) => [version, {}])), time: { created: "2026-08-24T00:00:00Z", modified: "2026-10-01T00:00:00Z", ...Object.fromEntries(times.map((version) => [version, "2026-09-01T00:00:00Z"])) } });

describe("package release inputs", () => {
  it("derives the tag, title and message and keeps the exact note bytes", () => {
    expect(input).toEqual({ directory: "packages/core", name: "@openlup/core", version: "0.11.0", target, tag: "openlup-core-v0.11.0", title: "@openlup/core 0.11.0", message: "OpenLup package @openlup/core 0.11.0.", note: "Reviewed release note.\n" });
  });
  it("refuses anything but one canonical value per input", () => {
    for (const value of ["Core", "../core", "", "core v", "-core", "core/x"]) expect(() => packageReleaseInputs(value, "0.11.0", target, "note"), value).toThrow(/package must be/u);
    for (const value of ["0.11", "0.11.0-rc.1", "v0.11.0", "01.0.0", "0.11.0\n", ""]) expect(() => packageReleaseInputs("core", value, target, "note"), value).toThrow(/version must be/u);
    for (const value of ["main", "a".repeat(12), "A".repeat(40), `${target}; echo bad`]) expect(() => packageReleaseInputs("core", "0.11.0", value, "note"), value).toThrow(/full lowercase/u);
    for (const value of [" \n", "", "note\0"]) expect(() => packageReleaseInputs("core", "0.11.0", target, value)).toThrow(/notes must/u);
  });
});

describe("the npm version check", () => {
  it("admits a version npm never held and that is above every held version", () => {
    expect(() => assertVersionUnpublished("@openlup/core", "0.11.0", undefined)).not.toThrow();
    expect(() => assertVersionUnpublished("@openlup/core", "0.11.0", { name: "@openlup/core", versions: { "0.0.0": {}, "0.9.0": {}, "0.10.0": {}, "0.11.0-rc.1": {} }, time: { created: "x", modified: "y", "0.9.0": "z" } })).not.toThrow();
  });
  it("refuses a held, a since-unpublished and a lower version, and an unreadable registry document", () => {
    const held = { name: "@openlup/core", versions: { "0.10.0": {} }, time: { "0.10.0": "x", "0.11.0": "unpublished later" } };
    expect(() => assertVersionUnpublished("@openlup/core", "0.10.0", held)).toThrow(/^@openlup\/core@0\.10\.0 is or was on npm; a version is never republished$/u);
    expect(() => assertVersionUnpublished("@openlup/core", "0.11.0", held)).toThrow(/is or was on npm/u);
    expect(() => assertVersionUnpublished("@openlup/core", "0.9.9", held)).toThrow(/^@openlup\/core@0\.9\.9 is not above @openlup\/core@0\.10\.0 on npm; latest only moves forward$/u);
    expect(() => assertVersionUnpublished("@openlup/core", "0.11.0", { versions: { "0.12.0-rc.1": {} } })).toThrow(/not above/u);
    expect(() => assertVersionUnpublished("@openlup/core", "0.11.0", { versions: { "not-a-version": {} } })).toThrow(/not a semver version/u);
    expect(() => assertVersionUnpublished("@openlup/core", "0.11.0", { versions: ["0.10.0"] })).toThrow(/npm versions is malformed/u);
    expect(() => assertVersionUnpublished("@openlup/core", "0.11.0", { time: "x" })).toThrow(/npm time is malformed/u);
  });
  it("after preview 11 (latest 0.0.0, preview 0.11.0), refuses 0.11.0 and anything below it, and admits only later versions", () => {
    const registryState = { name: "@openlup/core", versions: Object.fromEntries(["0.0.0", "0.6.0", "0.7.0", "0.9.0", "0.10.0", "0.11.0"].map((version) => [version, {}])), "dist-tags": { latest: "0.0.0", preview: "0.11.0" } };
    expect(() => assertVersionUnpublished("@openlup/core", "0.11.0", registryState)).toThrow(/^@openlup\/core@0\.11\.0 is or was on npm; a version is never republished$/u);
    for (const version of ["0.10.1", "0.1.0"]) expect(() => assertVersionUnpublished("@openlup/core", version, registryState), version).toThrow(/is not above @openlup\/core@0\.11\.0 on npm|is not above @openlup\/core@0\.(?:6|7|9|10)\.0 on npm/u);
    for (const version of ["0.11.1", "0.12.0", "1.0.0"]) expect(() => assertVersionUnpublished("@openlup/core", version, registryState), version).not.toThrow();
  });
  it("reads the full registry document past the CDN cache and treats only 404 as a name npm never held", async () => {
    const fetcher = vi.fn<GithubFetch>(async () => packument(["0.10.0"]));
    await expect(readPackument("@openlup/core", fetcher)).resolves.toMatchObject({ name: "@openlup/core" });
    await expect(readPackument("@openlup/core", fetcher)).resolves.toMatchObject({ name: "@openlup/core" });
    const urls = fetcher.mock.calls.map(([url]) => url);
    for (const url of urls) expect(url).toMatch(/^https:\/\/registry\.npmjs\.org\/@openlup%2fcore\?cache-bypass=[0-9a-f-]{36}$/u);
    expect(new Set(urls).size, "each read uses a fresh cache-bypass query").toBe(2);
    expect(fetcher).toHaveBeenCalledWith(urls[0], { headers: { Accept: "application/json" } });
    await expect(readPackument("@openlup/core", routes({}))).resolves.toBeUndefined();
    await expect(readPackument("@openlup/core", routes({ [registry]: new Response(null, { status: 503 }) }))).rejects.toThrow(/HTTP 503/u);
    await expect(readPackument("@openlup/core", routes({ [registry]: Response.json({ name: "@openlup/other" }) }))).rejects.toThrow(/answered @openlup\/other/u);
    await expect(readPackument("@openlup/core", routes({ [registry]: Response.json([]) }))).rejects.toThrow(/malformed/u);
  });
  it("checks a published release tag against npm, and refuses any other tag", async () => {
    await expect(assertRegistryReady("openlup-core-v0.11.0", routes({ [registry]: packument(["0.10.0"]) }))).resolves.toBeUndefined();
    await expect(assertRegistryReady("openlup-core-v0.11.0", routes({ [registry]: packument(["0.11.0"]) }))).rejects.toThrow(/is or was on npm/u);
    for (const tag of ["openlup-source-preview/11", "x-openlup-core-v0.11.0", "openlup-core-v0.11.0-rc.1"]) await expect(assertRegistryReady(tag, routes({}))).rejects.toThrow(/not a package release tag/u);
  });
});

describe("the tag and draft checks", () => {
  it("requires the release tag to be absent", async () => {
    const ref = `${api}/git/ref/tags/openlup-core-v0.11.0`;
    await expect(assertTagAbsent(input.tag, undefined, routes({}))).resolves.toBeUndefined();
    await expect(assertTagAbsent(input.tag, undefined, routes({ [ref]: Response.json({}) }))).rejects.toThrow(/present or unavailable \(HTTP 200\); never retag/u);
    await expect(assertTagAbsent(input.tag, undefined, routes({ [ref]: new Response(null, { status: 403 }) }))).rejects.toThrow(/HTTP 403/u);
  });

  const draft = { id: 77, tag_name: input.tag, name: input.title, draft: true, prerelease: false, body: input.note, assets: [] };
  it("reads only the created draft, waiting out two 404 answers", async () => {
    let answers = 0;
    const pause = vi.fn(async () => undefined);
    const fetcher = routes({ [`${api}/releases/77`]: () => (++answers < 3 ? new Response(null, { status: 404 }) : Response.json(draft)) });
    await expect(checkPackageDraft("77", input, undefined, fetcher, pause)).resolves.toBeUndefined();
    expect(pause).toHaveBeenCalledTimes(2);
    expect(fetcher.calls).toEqual(Array(3).fill(`${api}/releases/77`));
    await expect(checkPackageDraft("77", input, undefined, routes({}), pause)).rejects.toThrow(/HTTP 404/u);
    for (const id of ["0", "x", "-1", "077", "9007199254740993"]) await expect(checkPackageDraft(id, input, undefined, routes({}), pause), id).rejects.toThrow(/RELEASE_ID/u);
  });
  it("refuses a draft that differs from the prepared release in any field", async () => {
    const pause = async () => undefined;
    for (const change of [{ id: 78 }, { tag_name: "openlup-core-v0.12.0" }, { name: "@openlup/core 0.12.0" }, { draft: false }, { prerelease: true }]) {
      await expect(checkPackageDraft("77", input, undefined, routes({ [`${api}/releases/77`]: Response.json({ ...draft, ...change }) }), pause), JSON.stringify(change)).rejects.toThrow(/identity differs/u);
    }
    await expect(checkPackageDraft("77", input, undefined, routes({ [`${api}/releases/77`]: Response.json({ ...draft, body: `${input.note}\n` }) }), pause)).rejects.toThrow(/body differs/u);
    await expect(checkPackageDraft("77", input, undefined, routes({ [`${api}/releases/77`]: Response.json({ ...draft, assets: [{ name: "x" }] }) }), pause)).rejects.toThrow(/no asset/u);
  });

  it("admits a Core draft carrying the exact starter snapshot digest", async () => {
    const digest = `sha256:${"a".repeat(64)}`;
    const asset = { name: "starter-snapshot.json", state: "uploaded", digest };
    const check = (assets: object[]) => checkPackageDraft("77", input, undefined,
      routes({ [`${api}/releases/77`]: Response.json({ ...draft, assets }) }), undefined, digest);
    await expect(check([asset])).resolves.toBeUndefined();
    await expect(check([])).rejects.toThrow(/exact starter snapshot asset/u);
    await expect(check([{ ...asset, digest: `sha256:${"b".repeat(64)}` }])).rejects.toThrow(/exact starter snapshot asset/u);
  });

  const published = { ...draft, draft: false, immutable: true, author: { id: RELEASE_APP.id, login: RELEASE_APP.login } };
  const githubRelease = (release: object, ref: object = {}, tag: object = {}) => routes({
    [`${api}/releases/tags/openlup-core-v0.11.0`]: Response.json(release),
    [`${api}/git/ref/tags/openlup-core-v0.11.0`]: Response.json({ ref: "refs/tags/openlup-core-v0.11.0", object: { type: "tag", sha: tagObject }, ...ref }),
    [`${api}/git/tags/${tagObject}`]: Response.json({ sha: tagObject, tag: "openlup-core-v0.11.0", message: "OpenLup package @openlup/core 0.11.0.\n", object: { type: "commit", sha: target }, ...tag }),
  });
  it("verifies the created immutable release, its App author, its note and its annotated tag at the target", async () => {
    await expect(verifyPackageRelease("77", input, undefined, githubRelease(published))).resolves.toBeUndefined();
    for (const change of [{ id: 78 }, { immutable: false }, { prerelease: true }, { draft: true }, { tag_name: "openlup-core-v0.12.0" }]) await expect(verifyPackageRelease("77", input, undefined, githubRelease({ ...published, ...change })), JSON.stringify(change)).rejects.toThrow(/not the created immutable published release/u);
    for (const author of [{ id: 43, login: RELEASE_APP.login }, { id: RELEASE_APP.id, login: "someone" }]) await expect(verifyPackageRelease("77", input, undefined, githubRelease({ ...published, author }))).rejects.toThrow(/not authored by the release App/u);
    await expect(verifyPackageRelease("77", input, undefined, githubRelease({ ...published, author: undefined }))).rejects.toThrow(/release author is malformed/u);
    await expect(verifyPackageRelease("77", input, undefined, githubRelease({ ...published, body: "edited" }))).rejects.toThrow(/body differs/u);
    await expect(verifyPackageRelease("77", input, undefined, githubRelease({ ...published, assets: [{ name: "x" }] }))).rejects.toThrow(/no asset/u);
    await expect(verifyPackageRelease("77", input, undefined, githubRelease(published, {}, { object: { type: "commit", sha: "b".repeat(40) } }))).rejects.toThrow(/prepared target or message/u);
    await expect(verifyPackageRelease("77", input, undefined, githubRelease(published, {}, { message: "OpenLup package @openlup/core 0.11.0.\n\nExtra\n" }))).rejects.toThrow(/prepared target or message/u);
    await expect(verifyPackageRelease("77", input, undefined, githubRelease(published, { object: { type: "commit", sha: target } }))).rejects.toThrow(/annotated tag/u);
  });
});

describe("the release candidate at the target commit", () => {
  /** A manifest that passes the package policy: publishable, or private when it is not. */
  const manifest = (version: string, publish = true, patch: Record<string, unknown> = {}) => ({
    name: "@openlup/core", version, exports: { ".": "./dist/a.js" },
    ...(publish ? { license: "Apache-2.0", files: ["dist/**"], publishConfig: { access: "public", provenance: true, tag: "preview" }, repository: { type: "git", url: PUBLIC_REPOSITORY_URL, directory: "packages/core" } } : { private: true }),
    ...patch,
  });
  function repository(version = "0.11.0", publish = true) {
    const repo = mkdtempSync(join(tmpdir(), "openlup-package-release-"));
    const out = mkdtempSync(join(tmpdir(), "openlup-package-release-out-"));
    cleanups.push(() => { rmSync(repo, { recursive: true, force: true }); rmSync(out, { recursive: true, force: true }); });
    // packages:check reports to the console; keep the test output to its assertions.
    const quiet = [vi.spyOn(console, "log").mockImplementation(() => undefined), vi.spyOn(console, "error").mockImplementation(() => undefined)];
    cleanups.push(() => { for (const spy of quiet) spy.mockRestore(); });
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", "-c", "core.hooksPath=/dev/null", ...args], { cwd: repo, encoding: "utf8" }).trim();
    const write = (path: string, contents: string) => { mkdirSync(dirname(join(repo, path)), { recursive: true }); writeFileSync(join(repo, path), contents); };
    write("config/openlup-packages.json", JSON.stringify({ schemaVersion: 2, packages: [{ name: "@openlup/core", directory: "packages/core", publish }], unreleased: [] }));
    write("packages/core/package.json", JSON.stringify(manifest(version, publish)));
    git("init", "--quiet"); snapshotFixture(repo, write); git("add", "--all"); git("commit", "--quiet", "-m", "fixture");
    const head = git("rev-parse", "HEAD");
    return { repo, out, head, write, git, input: packageReleaseInputs("core", "0.11.0", head, "note\n") };
  }

  it("keeps the release job's no-install import graph limited to builtins and relative files", () => {
    const pending = new Set([fileURLToPath(new URL("./package-release.ts", import.meta.url))]);
    for (const file of pending) {
      for (const statement of ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest).statements) {
        if (!(ts.isImportDeclaration(statement) || ts.isExportDeclaration(statement)) || !statement.moduleSpecifier || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
        const fileName = statement.moduleSpecifier.text;
        expect(fileName, file).toMatch(/^(?:node:|\.\.?\/)/u);
        if (fileName.startsWith(".")) pending.add(resolve(dirname(file), fileName));
      }
    }
  });

  it("refuses removed export names in preflight, accepts additions and keeps prepare dependency-free", async () => {
    const ready = repository("1.1.0"), path = "packages/core/api/root.api.md";
    ready.write("packages/core/release-gates.json", JSON.stringify({ packageSurface: { ".": { entrypoint: "dist/a.d.ts", snapshot: "api/root.api.md" } } }));
    const report = (entry: string) => `# . API declaration snapshot\n\n## dist/a.d.ts\n\n\`\`\`ts\n${entry}\n\`\`\`\n## dist/b.d.ts\n\n\`\`\`ts\nexport declare const kept: string; export declare const removed: string;\n\`\`\`\n## dist/c.d.ts\n\n\`\`\`ts\nexport declare const starName: string; export * from "./a.js";\n\`\`\`\n`;
    const entry = 'declare const local: string; export { local }; export declare const a: string, secondary: string; export { kept, removed as dropped } from "./b"; export type Text = `export unknown;`; export * from "./c.js"; export * as ns from "./c.js"; export type { External } from "@else/pkg";';
    const commit = () => { snapshotFixture(ready.repo, ready.write); ready.git("add", "--all"); ready.git("commit", "--quiet", "-m", "report"); return ready.git("rev-parse", "HEAD"); };
    ready.write(path, report(entry));
    const baseline = commit();
    ready.git("-c", "user.name=openlup-release[bot]", "-c", "user.email=334697227+openlup-release[bot]@users.noreply.github.com", "tag", "-a", "-m", "OpenLup package @openlup/core 1.0.0.", "openlup-core-v1.0.0", baseline);
    ready.write(path, report(`${entry} export declare const added: string;`));
    await expect(assertStableSetExportsUnchanged(ready.repo, "packages/core", "1.1.0", commit())).resolves.toBeUndefined();
    ready.write(path, report(entry.replace(", removed as dropped", "").replace("export { local };", "").replace(", secondary: string", "")));
    const removed = commit();
    ready.write(path, report(entry)); // Only the committed target counts.
    await expect(assertStableSetExportsUnchanged(ready.repo, "packages/core", "1.1.0", removed)).rejects.toThrow("Removed exports: @openlup/core/./dropped, @openlup/core/./local, @openlup/core/./secondary; a removal needs a major set");
    ready.git("checkout", "--", path);
    const input = packageReleaseInputs("core", "1.1.0", removed, "note\n");
    await expect(preflightPackageRelease(ready.repo, input, undefined, routes({}), () => undefined)).rejects.toThrow("Removed exports:");
    await expect(preparePackageRelease(ready.repo, input, ready.out, undefined, routes({}), () => undefined)).resolves.toBeUndefined();
    for (const version of ["0.12.0", "2.0.0"]) await expect(assertStableSetExportsUnchanged(ready.repo, "packages/core", version, removed)).resolves.toBeUndefined();
    ready.git("rm", "-f", path);
    await expect(assertStableSetExportsUnchanged(ready.repo, "packages/core", "1.1.0", commit())).rejects.toThrow("Removed exports: @openlup/core/./Text, @openlup/core/./a, @openlup/core/./dropped, @openlup/core/./kept, @openlup/core/./local, @openlup/core/./ns, @openlup/core/./secondary, @openlup/core/./starName; a removal needs a major set");
  });

  it("permits removing previously @experimental symbols and experimental/testing subpath exports in a minor set while refusing retroactive demotion of stable exports", async () => {
    const ready = repository("1.1.0");
    const stableReport = "packages/core/api/root.api.md";
    const experimentalReport = "packages/core/api/exp.api.md";
    const testingReport = "packages/core/api/testing.api.md";
    ready.write("packages/core/release-gates.json", JSON.stringify({
      packageSurface: {
        ".": { entrypoint: "dist/index.d.ts", snapshot: "api/root.api.md", maturity: "stable" },
        "./exp": { entrypoint: "dist/exp.d.ts", snapshot: "api/exp.api.md", maturity: "experimental" },
        "./testing": { entrypoint: "dist/testing.d.ts", snapshot: "api/testing.api.md", maturity: "testing" },
      },
    }));
    const commit = () => { snapshotFixture(ready.repo, ready.write); ready.git("add", "--all"); ready.git("commit", "--quiet", "-m", "surface"); return ready.git("rev-parse", "HEAD"); };
    ready.write(stableReport, `# . API declaration snapshot

## dist/index.d.ts

\`\`\`ts
export declare const stableKeep: string;
/** @experimental */
export declare function expFn(): void;
/** @experimental */
export declare const multiExpA: string, multiExpB: string;
declare const localExp: string;
/** @experimental */
export { localExp };
export type { ExpType } from "./types.js";
/** @experimental */
export type { ReexportedExpType } from "./types.js";
/** @experimental */
export { reexportedExpFn, deprecatedTarget } from "./types.js";
/** @experimental */
export * as expNs from "./types.js";
/** @experimental */
export * from "./star-exp.js";
export declare function mixedOverload(a: string): void;
/** @experimental */
export declare function mixedOverload(a: number): void;
declare const MergedLocal: number;
/** @experimental */
export interface MergedLocal { a: string; }
export { MergedLocal };
/** @experimental */
export interface MergedReexport { a: string; }
export { MergedReexport } from "./types.js";
export * as MergedNs from "./types.js";
/** @experimental */
export interface MergedNs { a: string; }
export { default as MergedDefault } from "./default-val.js";
/** @experimental */
export interface MergedDefault { a: string; }
\`\`\`
## dist/types.d.ts

\`\`\`ts
/** @experimental */
export type ExpType = { ok: true };
export type ReexportedExpType = { ok: true };
export declare function reexportedExpFn(): void;
/** @deprecated Scheduled for removal in 2.0.0. */
export declare const deprecatedTarget: string;
export declare const MergedReexport: number;
\`\`\`
## dist/default-val.d.ts

\`\`\`ts
declare const defaultVal: number;
export default defaultVal;
\`\`\`
## dist/star-exp.d.ts

\`\`\`ts
export declare const starExpConst: string;
\`\`\`
`);
    ready.write(experimentalReport, `# ./exp API declaration snapshot\n\n## dist/exp.d.ts\n\n\`\`\`ts\nexport declare const expSubpathExport: string;\n\`\`\`\n`);
    ready.write(testingReport, `# ./testing API declaration snapshot\n\n## dist/testing.d.ts\n\n\`\`\`ts\nexport declare const testHelper: string;\n\`\`\`\n`);
    const baseline = commit();
    ready.git("-c", "user.name=openlup-release[bot]", "-c", "user.email=334697227+openlup-release[bot]@users.noreply.github.com", "tag", "-a", "-m", "OpenLup package @openlup/core 1.0.0.", "openlup-core-v1.0.0", baseline);

    // Removing previously-@experimental symbols (direct, multi-declarator, re-exported, namespace, star-exported) and experimental/testing subpath exports is allowed in 1.1.0.
    ready.write(stableReport, `# . API declaration snapshot

## dist/index.d.ts

\`\`\`ts
export declare const stableKeep: string;
export declare const deprecatedTarget: string;
export declare function mixedOverload(a: string): void;
export declare const MergedLocal: number;
export declare const MergedReexport: number;
export declare const MergedNs: number;
export declare const MergedDefault: number;
\`\`\`
`);
    ready.write(experimentalReport, `# ./exp API declaration snapshot\n\n## dist/exp.d.ts\n\n\`\`\`ts\nexport {};\n\`\`\`\n`);
    ready.write(testingReport, `# ./testing API declaration snapshot\n\n## dist/testing.d.ts\n\n\`\`\`ts\nexport {};\n\`\`\`\n`);
    await expect(assertStableSetExportsUnchanged(ready.repo, "packages/core", "1.1.0", commit())).resolves.toBeUndefined();

    // Removing a symbol whose previous declarations were only partially @experimental, merged with a stable local/remote/namespace/default export, or whose target carried @deprecated without @experimental, is refused fail-closed.
    ready.write(stableReport, `# . API declaration snapshot\n\n## dist/index.d.ts\n\n\`\`\`ts\nexport declare const stableKeep: string;\n\`\`\`\n`);
    await expect(assertStableSetExportsUnchanged(ready.repo, "packages/core", "1.1.0", commit())).rejects.toThrow("Removed exports: @openlup/core/./MergedDefault, @openlup/core/./MergedLocal, @openlup/core/./MergedNs, @openlup/core/./MergedReexport, @openlup/core/./deprecatedTarget, @openlup/core/./mixedOverload; a removal needs a major set");

    // Retroactively changing subpath maturity to experimental in target cannot evade removal of a previously-stable export.
    ready.write("packages/core/release-gates.json", JSON.stringify({
      packageSurface: {
        ".": { entrypoint: "dist/index.d.ts", snapshot: "api/root.api.md", maturity: "experimental" },
      },
    }));
    ready.write(stableReport, `# . API declaration snapshot\n\n## dist/index.d.ts\n\n\`\`\`ts\nexport {};\n\`\`\`\n`);
    await expect(assertStableSetExportsUnchanged(ready.repo, "packages/core", "1.1.0", commit())).rejects.toThrow("Removed exports: @openlup/core/./MergedDefault, @openlup/core/./MergedLocal, @openlup/core/./MergedNs, @openlup/core/./MergedReexport, @openlup/core/./deprecatedTarget, @openlup/core/./mixedOverload, @openlup/core/./stableKeep; a removal needs a major set");
  });

  it("requires the clean target, a publishable package and exactly the requested manifest version", () => {
    const ready = repository();
    expect(() => assertReleaseCandidate(ready.repo, ready.input)).not.toThrow();
    expect(() => assertReleaseCandidate(ready.repo, { ...ready.input, target })).toThrow(/target commit without tracked changes/u);
    ready.write("packages/core/package.json", JSON.stringify({ name: "@openlup/core", version: "0.11.0", extra: true }));
    expect(() => assertReleaseCandidate(ready.repo, ready.input)).toThrow(/target commit without tracked changes/u);
    const skewed = repository("0.10.0");
    expect(() => assertReleaseCandidate(skewed.repo, skewed.input)).toThrow(/^packages\/core\/package\.json is at 0\.10\.0, not 0\.11\.0; merge its release:bump first$/u);
    const unpublishable = repository("0.11.0", false);
    expect(() => assertReleaseCandidate(unpublishable.repo, unpublishable.input)).toThrow(/is not a publishable package/u);
    const other = repository();
    expect(() => assertReleaseCandidate(other.repo, packageReleaseInputs("ui", "0.11.0", other.head, "note\n"))).toThrow(/packages\/ui is not a publishable package/u);
  });

  it("refuses before any network read when the candidate is wrong, and writes the note only after every refusal", async () => {
    const skewed = repository("0.10.0");
    const untouched = routes({});
    await expect(preflightPackageRelease(skewed.repo, skewed.input, undefined, untouched)).rejects.toThrow(/merge its release:bump first/u);
    expect(untouched.calls).toEqual([]);
    const ready = repository();
    const ref = `${api}/git/ref/tags/openlup-core-v0.11.0`;
    await expect(preparePackageRelease(ready.repo, ready.input, ready.out, undefined, routes({ [ref]: Response.json({}) }))).rejects.toThrow(/never retag/u);
    await expect(preparePackageRelease(ready.repo, ready.input, ready.out, undefined, routes({ [registry]: packument(["0.11.0"]) }))).rejects.toThrow(/is or was on npm/u);
    await expect(preparePackageRelease(ready.repo, ready.input, ready.out, undefined, routes({ [registry]: packument(["1.0.0"]) }))).rejects.toThrow(/not above/u);
    expect(existsSync(join(ready.out, "notes.md"))).toBe(false);
    await expect(preparePackageRelease(ready.repo, ready.input, ready.out, undefined, routes({ [registry]: packument(["0.10.0"]) }))).resolves.toBeUndefined();
    expect(readFileSync(join(ready.out, "notes.md"), "utf8")).toBe("note\n");
    await expect(preparePackageRelease(ready.repo, ready.input, ready.out, undefined, routes({ [registry]: packument(["0.10.0"]) }))).rejects.toThrow(/EEXIST/u);
  });

  it("refuses, from the command line and before any network read, a moved checkout, outputs inside it, and a changed note", () => {
    const ready = repository();
    const script = fileURLToPath(new URL("./package-release.ts", import.meta.url));
    const inherited = Reflect.get(process, "env") as NodeJS.ProcessEnv;
    const run = (phase: string, env: Record<string, string>) => spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", script, phase], {
      cwd: ready.repo, encoding: "utf8", timeout: 20_000,
      env: { ...inherited, PACKAGE: "core", VERSION: "0.11.0", TARGET_COMMIT: ready.head, RELEASE_NOTES: "note\n", RELEASE_OUTPUT_DIR: ready.out, RELEASE_ID: "77", GITHUB_TOKEN: "", ...env },
    });
    const refused = (result: ReturnType<typeof run>, message: string) => { expect(result.status, result.stderr).toBe(1); expect(result.stderr.trim()).toBe(message); };
    for (const phase of ["prepare", "check-draft", "verify"]) refused(run(phase, { TARGET_COMMIT: "b".repeat(40) }), "checkout differs from target_commit");
    mkdirSync(join(ready.repo, "inside"));
    for (const phase of ["prepare", "check-draft", "verify"]) for (const inside of [ready.repo, join(ready.repo, "inside")]) refused(run(phase, { RELEASE_OUTPUT_DIR: inside }), "release outputs must stay outside the checkout");
    expect(existsSync(join(ready.repo, "inside", "notes.md"))).toBe(false);
    writeFileSync(join(ready.out, "notes.md"), "another note\n");
    for (const phase of ["check-draft", "verify"]) refused(run(phase, {}), "the prepared note differs from the dispatched notes");
  }, 60_000);

  it("re-verifies the manifest policy and version with packages:check --release-tag, without install, before any network read or note", async () => {
    const drifted = repository();
    drifted.write("packages/core/package.json", JSON.stringify(manifest("0.11.0", true, { publishConfig: { access: "public", provenance: true, tag: "latest" } })));
    const committed = execFileSync("git", ["-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", "-c", "core.hooksPath=/dev/null", "commit", "--quiet", "-am", "drift"], { cwd: drifted.repo, encoding: "utf8" });
    expect(committed).toBe("");
    const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: drifted.repo, encoding: "utf8" }).trim();
    const untouched = routes({});
    await expect(preparePackageRelease(drifted.repo, packageReleaseInputs("core", "0.11.0", head, "note\n"), drifted.out, undefined, untouched)).rejects.toThrow(/^packages:check --release-tag openlup-core-v0\.11\.0 refused the target$/u);
    expect(untouched.calls).toEqual([]);
    expect(existsSync(join(drifted.out, "notes.md"))).toBe(false);
    const ready = repository();
    const check = vi.fn((root: string, tag: string) => { expect(existsSync(join(ready.out, "notes.md"))).toBe(false); expect([root, tag]).toEqual([ready.repo, "openlup-core-v0.11.0"]); });
    await expect(preparePackageRelease(ready.repo, ready.input, ready.out, undefined, routes({ [registry]: packument(["0.10.0"]) }), check)).resolves.toBeUndefined();
    expect(check).toHaveBeenCalledOnce();
  });

  it("recomputes required-starter lines against the dispatched set and core version (W1)", async () => {
    const ready = repository("1.4.1");
    const ownership = (owned: string[]) => JSON.stringify({ owned, managed: [], generated: [] });
    ready.write("packages/core/release-gates.json", JSON.stringify({ packageSurface: {} }));
    ready.git("add", "--all"); ready.git("commit", "--quiet", "-m", "gates");
    ready.git("-c", "user.name=openlup-release[bot]", "-c", "user.email=334697227+openlup-release[bot]@users.noreply.github.com", "tag", "-a", "-m", "OpenLup package @openlup/core 1.4.0.", "openlup-core-v1.4.0", "HEAD");
    ready.write("examples/neutral-store/ownership.json", ownership(["owned/brand.ts", "owned/storefront-proof.json"]));
    for (const [version, owned] of [["1.1.0", ["owned/brand.ts"]], ["1.4.0", ["owned/brand.ts"]], ["1.4.1", ["owned/brand.ts", "owned/storefront-proof.json"]]] as const) {
      ready.write(`examples/neutral-store/release-inputs/openlup-core-v${version}/snapshot.json`, JSON.stringify({ version, files: { "ownership.json": ownership([...owned]) } }));
    }
    const target = (version: string) => {
      ready.write("packages/core/docs/guide/how-to/page.md", `# Page\n\nRequires starter ${version} or later; check \`.starter-origin.json\`.\n\nEdit \`owned/storefront-proof.json\`.\n`);
      snapshotFixture(ready.repo, ready.write); ready.git("add", "--all"); ready.git("commit", "--quiet", "-m", `line ${version}`);
      return ready.git("rev-parse", "HEAD");
    };
    const above = target("1.5.0"), refusal = "claims starter 1.5.0, above release 1.4.1";
    await expect(preflightSetRelease(ready.repo, setReleaseInputs("1.4.1", above, "note\n"), () => undefined)).rejects.toThrow(refusal);
    await expect(preflightPackageRelease(ready.repo, packageReleaseInputs("core", "1.4.1", above, "note\n"), undefined, routes({}), () => undefined)).rejects.toThrow(refusal);
    const corrected = target("1.4.1");
    await expect(preflightSetRelease(ready.repo, setReleaseInputs("1.4.1", corrected, "note\n"), () => undefined)).resolves.toEqual(["@openlup/core"]);
    await expect(preflightPackageRelease(ready.repo, packageReleaseInputs("core", "1.4.1", corrected, "note\n"), undefined, routes({}), () => undefined)).resolves.toBeUndefined();
    // The release App's openlup-core-v1.4.0 tag marks 1.4.0 published, so its carrier must stay committed.
    ready.git("rm", "-r", "--quiet", "examples/neutral-store/release-inputs/openlup-core-v1.4.0");
    const uncarried = target("1.4.1"), missing = "published starter 1.4.0 has no committed carrier";
    await expect(preflightSetRelease(ready.repo, setReleaseInputs("1.4.1", uncarried, "note\n"), () => undefined)).rejects.toThrow(missing);
    await expect(preflightPackageRelease(ready.repo, packageReleaseInputs("core", "1.4.1", uncarried, "note\n"), undefined, routes({}), () => undefined)).rejects.toThrow(missing);
  });
});

describe("the command line", () => {
  const script = fileURLToPath(new URL("./package-release.ts", import.meta.url));
  const run = (args: string[], env: Record<string, string>) => {
    const inherited = Reflect.get(process, "env") as NodeJS.ProcessEnv;
    return spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", script, ...args], { encoding: "utf8", env: { ...inherited, PACKAGE: "", VERSION: "", TARGET_COMMIT: "", RELEASE_NOTES: "", RELEASE_TAG: "", ...env }, timeout: 20_000 });
  };
  it("refuses a missing or unknown phase and malformed inputs before any read", () => {
    for (const args of [[], ["publish"], ["preflight", "extra"]]) expect(run(args, { PACKAGE: "core", VERSION: "0.11.0", TARGET_COMMIT: target, RELEASE_NOTES: "note" }), args.join(" ")).toMatchObject({ status: 1, stderr: expect.stringContaining("expected one phase") });
    expect(run(["preflight"], { PACKAGE: "../core", VERSION: "0.11.0", TARGET_COMMIT: target, RELEASE_NOTES: "note" })).toMatchObject({ status: 1, stderr: expect.stringContaining("package must be") });
    expect(run(["registry"], { RELEASE_TAG: "openlup-source-preview/11" })).toMatchObject({ status: 1, stderr: expect.stringContaining("not a package release tag") });
  });
  it("takes package all as the set only in the preflight and the plan, and only at a set version", () => {
    for (const version of ["1.0.0", "1.2.3"]) expect(setReleaseInputs(version, target, "note")).toEqual({ version, target, note: "note" });
    const set = { PACKAGE: "all", VERSION: "0.12.1", TARGET_COMMIT: target, RELEASE_NOTES: "note" };
    for (const args of [["plan"], ["plan", "a", "b"], ["preflight", "a"]]) expect(run(args, set), args.join(" ")).toMatchObject({ status: 1, stderr: expect.stringContaining("expected one phase: preflight, plan <packs directory>, prepare") });
    for (const version of ["1.0", "01.0.0", "1.0.0-rc.1", "0.0.1", "0.12"]) expect(run(["preflight"], { ...set, VERSION: version }), version).toMatchObject({ status: 1, stderr: expect.stringContaining("version must be a set version: use 0.N.P (N >= 1) or MAJOR.MINOR.PATCH (MAJOR >= 1) for a set release") });
    for (const phase of ["prepare", "check-draft", "verify"]) expect(run([phase], set), phase).toMatchObject({ status: 1, stderr: expect.stringContaining(`phase ${phase} releases one package`) });
    expect(run(["plan", tmpdir()], { ...set, GITHUB_OUTPUT: "" })).toMatchObject({ status: 1, stderr: expect.stringContaining("plan writes its packages to GITHUB_OUTPUT") });
    expect(() => packageReleaseInputs("all", "0.12.1", target, "note")).toThrow("package all names the whole set, not one package");
  }, 30_000);
});

describe("package-release.ts started as a command", () => {
  const file = fileURLToPath(new URL("./package-release.ts", import.meta.url));
  const SOURCE = readFileSync(file, "utf8");
  // Joined, so that this test file does not read as a command entrypoint to the publication policy.
  const ARGV = ["process", "argv"].join(".");
  const FAIL_CLOSED = "  // Started as a package-release command, yet not detected as the entry module: an exit 0 would skip every check.\n  console.error(`package release: ${" + ARGV + "[1]} started, but this module is not its entry; refusing`);\n  process.exitCode = 1;\n";
  /** `source` with its relative imports bound to the committed modules, so a copy runs from anywhere. */
  const bound = (source: string) => source.replace(/(\bfrom\s+)"(\.\.?\/[^"]+)"/gu, (_, keyword: string, specifier: string) => `${keyword}${JSON.stringify(resolve(dirname(file), specifier))}`);
  // PACKAGE "../core" makes the command refuse at once, which shows that it ran.
  const run = (args: string[]) => {
    const inherited = Reflect.get(process, "env") as NodeJS.ProcessEnv;
    return spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", ...args], { encoding: "utf8", timeout: 20_000, env: { ...inherited, PACKAGE: "../core", VERSION: "0.12.1", TARGET_COMMIT: target, RELEASE_NOTES: "note" } });
  };
  function copies(source: string) {
    const scratch = realpathSync(mkdtempSync(join(tmpdir(), "openlup-package-release-entry-")));
    cleanups.push(() => rmSync(scratch, { recursive: true, force: true }));
    const at = (path: string) => { mkdirSync(dirname(join(scratch, path)), { recursive: true }); writeFileSync(join(scratch, path), bound(source)); return join(scratch, path); };
    const link = join(scratch, "link", "package-release.ts");
    mkdirSync(dirname(link));
    symlinkSync(at("real/package-release.ts"), link);
    return { imported: at("imported/package-release.ts"), entry: at("entry/package-release.ts"), link };
  }
  /** The module imported by a script whose entry is another copy named package-release.ts, and the module run through a symbolic link. */
  function outcomes(source: string) {
    const { imported, entry, link } = copies(source);
    const misdetected = run(["--input-type=module", "-e", `await import(${JSON.stringify(pathToFileURL(imported).href)});`, entry, "preflight"]);
    const linked = run([link, "preflight"]);
    return { misdetected: [misdetected.status, misdetected.stderr.trim()], linked: [linked.status, linked.stderr.trim()] };
  }

  it("refuses when started but not its entry module, and runs when started through a symbolic link", () => {
    const committed = outcomes(SOURCE);
    expect(committed.misdetected).toEqual([1, expect.stringMatching(/^package release: .*[\\/]entry[\\/]package-release\.ts started, but this module is not its entry; refusing$/u)]);
    expect(committed.linked).toEqual([1, "package must be a directory name under packages/"]);
    for (const [plant, from, to] of [
      ["a silent exit 0", FAIL_CLOSED, ""],
      ["the refusal only logged", "  process.exitCode = 1;\n}", "}"],
      ["only a .mts entry watched", "package-release\\.m?ts$/u", "package-release\\.mts$/u"],
      ["the entry matched without its real path", `pathToFileURL(realpathSync(${ARGV}[1] ?? "")).href`, `pathToFileURL(resolve(${ARGV}[1] ?? "")).href`],
    ] as const) {
      expect(SOURCE.split(from), plant).toHaveLength(2);
      expect(outcomes(SOURCE.replace(from, () => to)), plant).not.toEqual(committed);
    }
  }, 120_000);
});
