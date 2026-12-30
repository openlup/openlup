import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { checkTarballEntries, type TarballEntry } from "./package-tarball-gate.ts";

const encode = (text: string) => new TextEncoder().encode(text);
const entry = { name: "@openlup/core", directory: "packages/core", publish: false };
const manifest = JSON.stringify({ name: "@openlup/core", version: "0.6.0", private: true, exports: { "./a": { "core-source": "./src/a.ts", types: "./dist/a.d.ts", import: "./dist/a.js", default: "./dist/a.js" } } });
const tracked: Record<string, string> = { "packages/core/package.json": manifest, "packages/core/README.md": "# Core\n", "packages/core/src/a.ts": "export const a = 1;\n", "packages/core/src/b.tsx": "export const b = 2;\n", "packages/core/src/a.test.ts": "test\n" };
const readTracked = (path: string) => (path in tracked ? encode(tracked[path] as string) : undefined);
const defaults: Array<[string, string]> = [["package.json", manifest], ["README.md", "# Core\n"], ["src/a.ts", "export const a = 1;\n"], ["dist/a.js", "export const a = 1;\n"], ["dist/a.d.ts", "export declare const a = 1;\n"], ["dist/b.js", "export const b = 2;\n"]];
const packed = (extra: Array<[string, string]> = [], replace: Record<string, string | null> = {}): TarballEntry[] => [...defaults.filter(([path]) => replace[path] !== null).map(([path, text]): [string, string] => [path, replace[path] ?? text]), ...extra].map(([path, text]) => ({ path, bytes: encode(text) }));
const rules = (entries: TarballEntry[]) => checkTarballEntries(entry, entries, readTracked).map(({ rule }) => rule);

type Files = Record<string, string | null>;
function platformRules(source: Files = {}, overrides: Files = {}) {
  const platform = { name: "@openlup/platform", directory: "packages/platform", publish: true };
  const files: Files = {
    "package.json": "{}",
    "README.md": `# @openlup/platform\n\n${"Platform runtime documentation fixture. ".repeat(6)}\n`,
    LICENSE: "Fixture licence",
    ...source,
  };
  const entries = Object.entries({ ...files, ...overrides }).flatMap(([path, text]) =>
    text === null ? [] : [{ path, bytes: encode(text) }]);
  return checkTarballEntries(platform, entries, path => {
    const text = files[path.slice(platform.directory.length + 1)];
    return text == null ? undefined : encode(text);
  }).map(({ rule }) => rule);
}

describe("tarball gate", () => {
  it("admits only tracked bytes of the closed copied catalogue sample", () => {
    const base = "docs/guide/how-to/extend/catalogue-pack-skeleton/";
    for (const file of ["catalogue.json", "catalogue.ts", "pack.ts", "fixtures.ts"]) {
      const path = base + file;
      const read = (key: string) => key === "packages/core/" + path ? encode("sample") : readTracked(key);
      expect(checkTarballEntries(entry, packed([[path, "sample"]]), read)).toEqual([]);
      expect(checkTarballEntries(entry, packed([[path, "changed"]]), read).map(f => f.rule)).toEqual(["changed-file"]);
      expect(rules(packed([[path, "sample"]]))).toEqual(["unlisted-file"]);
    }
    for (const path of [... ["registry.ts", "tsconfig.json", "extra.ts", "install.mjs"].map(file => base + file), "docs/guide/other/pack.ts"]) expect(rules(packed([[path, "sample"]]))).toEqual(["package-content-allowlist"]);
  });
  it("admits tracked meta/release-index.json only for @openlup/core and refuses other meta files", () => {
    const path = "meta/release-index.json";
    const read = (key: string) => key === `packages/core/${path}` ? encode('{"schemaVersion":1}\n') : readTracked(key);
    expect(checkTarballEntries(entry, packed([[path, '{"schemaVersion":1}\n']]), read)).toEqual([]);
    expect(checkTarballEntries(entry, packed([[path, '{"schemaVersion":2}\n']]), read).map((f) => f.rule)).toEqual(["changed-file"]);
    expect(rules(packed([[path, '{"schemaVersion":1}\n']]))).toEqual(["unlisted-file"]);
    expect(rules(packed([["meta/other.json", "{}"]]))).toEqual(["package-content-allowlist"]);
    expect(platformRules({ [path]: "{}" })).toEqual(["package-content-allowlist"]);
  });
  it("admits tracked skills/<slug>/SKILL.md only for @openlup/core and refuses non-skill files under skills/", () => {
    const path = "skills/openlup-upgrade/SKILL.md";
    const read = (key: string) => key === `packages/core/${path}` ? encode("---\nname: openlup-upgrade\n---\n") : readTracked(key);
    expect(checkTarballEntries(entry, packed([[path, "---\nname: openlup-upgrade\n---\n"]]), read)).toEqual([]);
    expect(checkTarballEntries(entry, packed([[path, "changed\n"]]), read).map((f) => f.rule)).toEqual(["changed-file"]);
    expect(rules(packed([[path, "---\nname: openlup-upgrade\n---\n"]]))).toEqual(["unlisted-file"]);
    expect(rules(packed([["skills/openlup-upgrade/helper.js", "export {};"]]))).toEqual(["package-content-allowlist"]);
    expect(rules(packed([["skills/UpperCase/SKILL.md", "# bad"]]))).toEqual(["package-content-allowlist"]);
    expect(platformRules({ [path]: "{}" })).toEqual(["package-content-allowlist"]);
  });
  it("admits only the tracked Platform settings and jobs artefacts", () => {
    const files = { "settings-catalog.json": "{}", "settings-refusals.json": "{}", "jobs-catalog.json": "{}" };
    expect(platformRules(files)).toEqual([]);
    expect(platformRules(files, { "settings-catalog.json": "{ }" })).toEqual(["changed-file"]);
    expect(platformRules({}, { "settings-other.json": "{}" })).toEqual(["package-content-allowlist"]);
    expect(platformRules({}, { "jobs-other.json": "{}" })).toEqual(["package-content-allowlist"]);
    expect(platformRules({}, { "src/inventory/settings-data.json": "{}" })).toEqual(["package-content-allowlist"]);
    expect(rules(packed([["settings-catalog.json", "{}"]]))).toEqual(["package-content-allowlist"]);
  });
  it("admits tracked sql/portable-advisories.json only for @openlup/platform", () => {
    const advisory = "sql/portable-advisories.json";
    const files = { [advisory]: "{}" };
    expect(platformRules(files)).toEqual([]);
    expect(platformRules(files, { [advisory]: "{ }" })).toEqual(["changed-file"]);
    expect(platformRules({}, { "sql/other-advisories.json": "{}" })).toEqual(["package-content-allowlist"]);
    expect(rules(packed([[advisory, "{}"]]))).toEqual(["package-content-allowlist"]);
  });
  it("requires a non-empty tracked README.md with package heading for publishable tarballs", () => {
    expect(platformRules()).toEqual([]);
    expect(platformRules({ "README.md": null })).toEqual(["readme"]);
    expect(platformRules({ "README.md": "short" })).toEqual(["readme"]);
    expect(platformRules({ "README.md": "Missing heading prose. ".repeat(10) })).toEqual(["readme"]);
    expect(platformRules({ "README.md": `# @openlup/platform\n\n${"x".repeat(49_200)}` })).toEqual(["readme"]);
  });
  it("requires a nonblank root LICENSE even when packing a tracked blank file", () => {
    expect(platformRules({}, { LICENSE: null })).toEqual(["license"]);
    expect(platformRules({ LICENSE: "  \n" })).toEqual(["license"]);
    expect(platformRules({}, { LICENSE: "changed" })).toEqual(["changed-file"]);
    expect(platformRules({ LICENSE: null }, { LICENSE: "untracked" })).toEqual(["unlisted-file"]);
  });
  it("actual npm files lists exclude fragments for every admitted package; the tarball gate refuses a leak", () => {
    for (const name of ["core", "outbox", "platform"]) {
      const root = mkdtempSync(join(tmpdir(), "fragment-pack-"));
      try {
        writeFileSync(join(root, "package.json"), readFileSync(new URL(`../../packages/${name}/package.json`, import.meta.url)));
        mkdirSync(join(root, "changes")); writeFileSync(join(root, "changes/p-one.md"), "- Pending.\n");
        writeFileSync(join(root, "CHANGELOG.md"), "# Shipped notes\n");
        const result = JSON.parse(execFileSync("npm", ["pack", "--dry-run", "--ignore-scripts", "--offline", "--json"], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] })) as Array<{ files: Array<{ path: string }> }>;
        const files = result[0]!.files.map(({ path }) => path);
        expect(files).toContain("CHANGELOG.md"); expect(files.some((path) => path.startsWith("changes/"))).toBe(false);
      } finally { rmSync(root, { recursive: true, force: true }); }
    }
    expect(rules(packed([["changes/p-one.md", "- Pending.\n"]]))).toEqual(["package-content-allowlist"]);
  });
  it("accepts tracked files, built output of tracked sources and the tracked manifest", () => {
    expect(rules(packed())).toEqual([]);
  });
  it.each(["dist/a.js", "dist/a.d.ts", "src/a.ts"])("refuses the missing export target %s even though its source is tracked", (path) => {
    expect(checkTarballEntries(entry, packed([], { [path]: null }), readTracked)).toEqual([
      { subject: `${entry.name}:${path}`, rule: "missing-export", detail: expect.stringContaining(`target ./${path} is not packed`) },
    ]);
  });
  it("refuses a manifest that differs from the tracked one in any byte", () => {
    const withScript = JSON.stringify({ ...JSON.parse(manifest), scripts: { postinstall: "node x.js" } });
    const renamed = JSON.stringify({ ...JSON.parse(manifest), name: "@openlup/other" });
    expect(rules(packed([], { "package.json": withScript }))).toEqual(["manifest"]);
    expect(rules(packed([], { "package.json": renamed }))).toEqual(["manifest"]);
    expect(rules(packed([], { "package.json": null }))).toEqual(["manifest"]);
  });
  it("accepts declaration maps to shipped source and refuses broken or nonlocal maps", () => {
    const map = { version: 3, file: "a.d.ts", sourceRoot: "", sources: ["../src/a.ts"], names: [], mappings: "" };
    const declaration = "export declare const a = 1;\n//# sourceMappingURL=a.d.ts.map\n";
    const entries = (patch = {}) => packed([["dist/a.d.ts.map", JSON.stringify({ ...map, ...patch })]], { "dist/a.d.ts": declaration });
    expect(rules(entries())).toEqual([]);
    for (const patch of [{ sources: ["/src/a.ts"] }, { sources: ["../../src/a.ts"] }, { sources: ["../src/missing.ts"] }, { sources: [] }, { sourceRoot: "https://example.invalid/" }, { sourcesContent: ["source"] }, { file: "other.d.ts" }, { version: 2 }]) {
      expect(rules(entries(patch)), JSON.stringify(patch)).toContain("sourcemap");
    }
    expect(rules(entries().filter(({ path }) => path !== "src/a.ts"))).toContain("sourcemap");
    expect(rules(entries().filter(({ path }) => path !== "dist/a.d.ts"))).toContain("sourcemap");
    expect(rules(packed([["dist/a.d.ts.map", JSON.stringify(map)]], { "dist/a.d.ts": "export declare const a = 1;\n" }))).toEqual(["sourcemap"]);
    expect(rules(packed([["dist/a.d.ts.map", "not JSON"]]))).toContain("sourcemap");
    expect(rules(packed([], { "dist/a.d.ts": declaration }))).toContain("sourcemap");
    expect(rules(packed([["dist/a.d.ts.map", JSON.stringify(map)]], { "dist/a.d.ts": declaration.replace("a.d.ts.map", "../a.d.ts.map") }))).toContain("sourcemap");
  });
  it("refuses each seeded defect", () => {
    expect(rules(packed([["dist/a.js.map", "{}"]]))).toEqual(["sourcemap"]);
    expect(rules(packed([], { "dist/a.js": "export const a = 1;\n//# sourceMappingURL=data:application/json;base64,e30=\n" }))).toEqual(["sourcemap"]);
    expect(rules(packed([["notes.txt", "scratch"]]))).toEqual(["package-content-allowlist"]);
    expect(rules(packed([], { "README.md": "# Core, edited\n" }))).toEqual(["changed-file"]);
    expect(rules(packed([["dist/missing.js", "export {};\n"]]))).toEqual(["derived-without-source"]);
    expect(rules(packed([["dist/a.test.js", "test\n"]]))).toEqual(["package-content-allowlist"]);
    expect(rules(packed([], { "dist/a.js": `// built in ${["", "Users", "someone", "src"].join("/")}\n` }))).toEqual(["machine-path"]);
    expect(rules(packed([], { "dist/a.js": `// built in ${["", "root", "work"].join("/")}\n` }))).toEqual(["machine-path"]);
    expect(rules(packed([], { "dist/a.js": `"${["C:", "", "Users", "", "someone"].join("\\")}"\n` }))).toEqual(["machine-path"]);
    expect(rules(packed([], { "README.md": `See ${["https://github.com/example", "app"].join("/")}\n` }))).toEqual(["operational-coordinate", "changed-file"]);
    expect(rules(packed([["../escape.js", "x"]]))).toEqual(["path"]);
  });
});
