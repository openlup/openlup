import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it, vi } from "vitest";

import { PUBLIC_PACKAGE_EXECUTION_SURFACES, packageExecutionDigest } from "./oss-publication-policy.ts";
import { assertAdmittedPlatformForward, assertDescendantSourceRelease, assertNoOverdueRemovals, isExpandOnlyPlatformForward, overdueRemovals, removalMarkerLines, removalScanBlobs, splitRemovalScanBatch } from "./oss-source-release-contract.ts";
import { annotatedTag, assertDraft, assertNextPreview, checkDraft, preparePreview, previewInputs, previousPreview, verifyPublished, type GithubFetch } from "./source-preview-release.ts";
import { MANAGED_ALIGNMENT_FORWARD, readManagedForward } from "./public-reference/subscription-alignment.mjs";
import { assertAppendOnlyMigrationHistory } from "./oss-published-tree-check.ts";
import {
  CATALOG,
  CONTRACT,
  SYNTHETIC_TREE,
  UI_SCRIPTS,
  cleanupSourcePreviewSeeds,
  compatibility,
  editContract,
  github,
  json,
  markerRepository,
  oldTag,
  previousCommit,
  root,
  syntheticRelease,
  tag,
  target,
  targetTagObject,
  type TreeChange,
} from "./fixtures/source-preview-release-fixture.ts";

afterAll(cleanupSourcePreviewSeeds);

describe("source preview workflow preparation", () => {

  it("refuses refs, shell fragments and noncanonical preview numbers while retaining exact note bytes", () => {
    const note = "Reviewed upgrade action.\n\n";
    expect(previewInputs(target, "7", note)).toEqual({ target, number: 7, tag: "openlup-source-preview/7", message: "OpenLup source preview 7.", note });
    for (const value of ["main", "a".repeat(12), "A".repeat(40), `${target}; echo bad`]) expect(() => previewInputs(value, "7", note)).toThrow(/full lowercase/);
    for (const value of ["1", "0", "07", "7.0", "7\n", "9007199254740992"]) expect(() => previewInputs(target, value, note)).toThrow(/preview_number/);
    expect(() => previewInputs(target, "7", " \n")).toThrow(/release_notes/);
  });

  it("reads the previous preview's immutable release and the commit its annotated tag names", async () => {
    await expect(previousPreview(2, undefined, github())).resolves.toEqual({ tag: oldTag, commit: previousCommit });
    await expect(annotatedTag(oldTag, undefined, github())).resolves.toEqual({ commit: previousCommit, message: "OpenLup source preview 1.\n" });
    for (const previous of [{ immutable: false }, { prerelease: false }, { draft: true }, { tag_name: tag }]) await expect(previousPreview(2, undefined, github({ previous }))).rejects.toThrow(/not an immutable published preview/u);
    await expect(previousPreview(2, undefined, github({ previousRef: { object: { type: "commit", sha: previousCommit } } }))).rejects.toThrow(/must be an annotated tag/u);
    await expect(previousPreview(2, undefined, github({ previousRef: { ref: `refs/tags/${oldTag}0` } }))).rejects.toThrow(/must be an annotated tag/u);
    for (const previousTag of [{ tag: tag }, { sha: targetTagObject }, { object: { type: "tree", sha: previousCommit } }, { object: { type: "commit", sha: "D".repeat(40) } }, { message: null }]) await expect(previousPreview(2, undefined, github({ previousTag }))).rejects.toThrow(/annotated tag identity is malformed/u);
    await expect(previousPreview(3, undefined, github())).rejects.toThrow(/HTTP 404/u);
  });

  it("refuses stale ordinals, abandoned drafts, existing tags and API failures", async () => {
    const fetcher = (changes: { draft?: boolean; refStatus?: number; inventoryStatus?: number } = {}): GithubFetch => async (url) => {
      if (url.includes("/releases?")) return Response.json([{ tag_name: "openlup-source-preview/6", immutable: true, prerelease: true, draft: changes.draft ?? false }], { status: changes.inventoryStatus ?? 200 });
      return new Response(null, { status: changes.refStatus ?? 404 });
    };
    await expect(assertNextPreview(7, undefined, fetcher())).resolves.toBeUndefined();
    await expect(assertNextPreview(6, undefined, fetcher())).rejects.toThrow(/newest/);
    await expect(assertNextPreview(8, undefined, fetcher())).rejects.toThrow(/newest/);
    await expect(assertNextPreview(7, undefined, fetcher({ draft: true }))).rejects.toThrow(/unfinished/);
    await expect(assertNextPreview(7, undefined, fetcher({ refStatus: 200 }))).rejects.toThrow(/never retag/);
    await expect(assertNextPreview(7, undefined, fetcher({ refStatus: 403 }))).rejects.toThrow(/unavailable/);
    await expect(assertNextPreview(7, undefined, fetcher({ inventoryStatus: 503 }))).rejects.toThrow(/HTTP 503/);
  });

  // Removal markers are built at run time, so this file carries none of its own.
  const marker = (preview: number | string, prefix = "") => `${prefix}// openlup-remove-before: openlup-source-preview/${preview}\nexport {};\n`;

  it("refuses a preview while a file tracked at the target is marked for removal by it", () => {
    const sample = markerRepository({ "src/shim.ts": marker(9), "src/other.ts": marker(9, "  "), "src/later.ts": marker(10), "NOTES.md": "The re-exports are removed in openlup-source-preview/9.\n" });
    try {
      expect(() => assertNoOverdueRemovals(8, sample.head, sample.repo)).not.toThrow();
      expect(() => assertNoOverdueRemovals(9, sample.head, sample.repo)).toThrow(/^openlup-source-preview\/9 refuses files marked for removal by it: src\/other\.ts, src\/shim\.ts$/u);
      expect(() => assertNoOverdueRemovals(10, sample.head, sample.repo)).toThrow(/^openlup-source-preview\/10 refuses files marked for removal by it: src\/later\.ts, src\/other\.ts, src\/shim\.ts$/u);
      sample.run(["rm", "--quiet", "src/shim.ts", "src/other.ts"]); sample.run(["commit", "--quiet", "-m", "remove"]);
      // Only the target commit's tree counts, not the working tree.
      writeFileSync(join(sample.repo, "src/uncommitted.ts"), marker(2));
      expect(() => assertNoOverdueRemovals(9, sample.run(["rev-parse", "HEAD"]), sample.repo)).not.toThrow();
    } finally { sample.cleanup(); }
  });

  it("counts only whole marker comment lines in code files and refuses a marker line that does not parse", () => {
    const quoted = markerRepository({
      "docs/notes.md": `Each shim carries a removal marker in its header:\n\n${marker(2)}`,
      "docs/example.md": "```ts\n// openlup-remove-before: openlup-source-preview/2\n```\n",
      "src/inline.ts": "export {}; // openlup-remove-before: openlup-source-preview/2\n",
      "src/block.ts": "/* openlup-remove-before: openlup-source-preview/2 */\nexport {};\n",
      "src/prose.ts": "export const text = \"openlup-remove-before: openlup-source-preview/2\";\n",
      "src/beforehand.ts": "// openlup-remove-beforehand: not a removal marker\nexport {};\n",
      "src/launch.ts": "// openlup-remove-before-launch: not a removal marker either\nexport {};\n",
      "src/colonless.ts": "// openlup-remove-before openlup-source-preview/2\nexport {};\n",
    });
    try { expect(() => assertNoOverdueRemovals(9, quoted.head, quoted.repo)).not.toThrow(); } finally { quoted.cleanup(); }
    for (const line of ["//openlup-remove-before: openlup-source-preview/9", "// openlup-remove-before: openlup-source-preview/09", "// openlup-remove-before: openlup-source-preview/9 later", "  // openlup-remove-before: preview 9", "// openlup-remove-before:"]) {
      const malformed = markerRepository({ "src/shim.mts": `${line}\nexport {};\n` });
      try { expect(() => assertNoOverdueRemovals(1, malformed.head, malformed.repo)).toThrow(/^src\/shim\.mts: malformed removal marker: /u); } finally { malformed.cleanup(); }
    }
  });

  it("finds a marker whatever the attributes, git settings, pathspec environment, byte order mark or working directory", () => {
    const sample = markerRepository({
      "src/deep/shim.ts": marker(9),
      "src/view.tsx": marker(9),
      "src/attributed.ts": marker(9),
      ".gitattributes": "src/attributed.ts -diff\n",
      "src/bom.cts": `\uFEFF${marker(9)}`,
      "src/late-nul.js": Buffer.concat([Buffer.from(marker(9)), Buffer.alloc(8000, 0x20), Buffer.from([0])]),
      "assets/early-nul.ts": Buffer.concat([Buffer.from(marker(2)), Buffer.from([0, 1, 2])]),
    });
    const all = /^openlup-source-preview\/9 refuses files marked for removal by it: src\/attributed\.ts, src\/bom\.cts, src\/deep\/shim\.ts, src\/late-nul\.js, src\/view\.tsx$/u;
    try {
      writeFileSync(join(sample.repo, ".git/info/attributes"), "*.ts binary\n*.js binary\n*.cts binary\n");
      writeFileSync(join(sample.repo, "binary-attributes"), "* binary\n"); writeFileSync(join(sample.repo, "opaque-attributes"), "* diff=opaque\n");
      const pathspecEnvironment = ["GIT_LITERAL_PATHSPECS", "GIT_GLOB_PATHSPECS", "GIT_NOGLOB_PATHSPECS", "GIT_ICASE_PATHSPECS"].map((name) => ({ [name]: "1" }));
      const gitSettings = [[["grep.lineNumber", "true"], ["grep.column", "true"], ["color.grep", "always"], ["color.ui", "always"], ["core.quotePath", "true"]], [["core.attributesFile", join(sample.repo, "binary-attributes")]], [["core.attributesFile", join(sample.repo, "opaque-attributes")], ["diff.opaque.binary", "true"]]]
        .map((settings) => Object.fromEntries([["GIT_CONFIG_COUNT", String(settings.length)], ...settings.flatMap(([key, value], index) => [[`GIT_CONFIG_KEY_${index}`, key], [`GIT_CONFIG_VALUE_${index}`, value]])]));
      for (const environment of [{}, ...pathspecEnvironment, ...gitSettings]) {
        for (const [name, value] of Object.entries(environment)) vi.stubEnv(name, value);
        expect(() => assertNoOverdueRemovals(8, sample.head, sample.repo)).not.toThrow();
        expect(() => assertNoOverdueRemovals(9, sample.head, sample.repo)).toThrow(all);
        expect(() => assertNoOverdueRemovals(9, sample.head, join(sample.repo, "src/deep"))).toThrow(all);
        vi.unstubAllEnvs();
      }
    } finally { vi.unstubAllEnvs(); sample.cleanup(); }
  });

  it("reads the target's own objects despite replacement refs and an inherited GIT_DIR", () => {
    const sample = markerRepository({ "src/shim.ts": marker(9) }), decoy = markerRepository({ "src/other.ts": "export {};\n" });
    try {
      const markedBlob = sample.run(["rev-parse", "HEAD:src/shim.ts"]);
      const cleanBlob = execFileSync("git", ["hash-object", "-w", "--stdin"], { cwd: sample.repo, input: "export {};\n", encoding: "utf8" }).trim();
      sample.run(["replace", markedBlob, cleanBlob]);
      expect(sample.run(["cat-file", "blob", markedBlob])).toBe("export {};");
      expect(() => assertNoOverdueRemovals(9, sample.head, sample.repo)).toThrow(/by it: src\/shim\.ts$/u);
      vi.stubEnv("GIT_DIR", join(decoy.repo, ".git")); vi.stubEnv("GIT_WORK_TREE", decoy.repo);
      expect(() => assertNoOverdueRemovals(9, sample.head, sample.repo)).toThrow(/by it: src\/shim\.ts$/u);
    } finally { vi.unstubAllEnvs(); sample.cleanup(); decoy.cleanup(); }
  });

  it("refuses an unknown target and scan output it cannot read", () => {
    const sample = markerRepository({ "src/shim.ts": marker(9) });
    try { expect(() => assertNoOverdueRemovals(8, "f".repeat(40), sample.repo)).toThrow(); } finally { sample.cleanup(); }
    for (const preview of [0, -1, 1.5, Number.NaN]) expect(() => assertNoOverdueRemovals(preview, target)).toThrow(/positive integer preview number/u);
    const blob = "1".repeat(40), other = "2".repeat(40);
    expect(removalScanBlobs(`100644 blob ${blob}\tsrc/shim.ts\x00100755 blob ${other}\tbin/tool.mjs\x00100644 blob ${other}\tREADME.md\x00120000 blob ${other}\tsrc/link.ts\x00160000 commit ${other}\tvendor/module.ts\x00`))
      .toEqual([{ path: "src/shim.ts", oid: blob }, { path: "bin/tool.mjs", oid: other }]);
    for (const listing of [`100644 blob ${blob} src/shim.ts\x00`, `100644 blob ${blob}\tsrc/shim.ts\n`, `100644 file ${blob}\tsrc/shim.ts\x00`, `100644 blob ${blob.slice(1)}\tsrc/shim.ts\x00`, `100644 blob ${blob}\t\x00`]) {
      expect(() => removalScanBlobs(listing), listing).toThrow(/^removal marker scan output is malformed$/u);
    }
    expect(splitRemovalScanBatch(Buffer.from(`${blob} blob 3\nabc\n${other} blob 0\n\n`), [blob, other])).toEqual([Buffer.from("abc"), Buffer.alloc(0)]);
    for (const batch of [`${blob} missing\n`, `${other} blob 3\nabc\n`, `${blob} blob 4\nabc\n`, `${blob} blob 3\nabc\nextra`, `${blob} tree 3\nabc\n`, `${blob} blob 03\nabc\n`]) {
      expect(() => splitRemovalScanBatch(Buffer.from(batch), [blob]), batch).toThrow(/^removal marker scan output is malformed$/u);
    }
    expect(removalMarkerLines(Buffer.from(`\uFEFF${marker(9)}`))).toEqual(["// openlup-remove-before: openlup-source-preview/9"]);
    expect(overdueRemovals(9, [{ path: "src/a.ts", line: "// openlup-remove-before: openlup-source-preview/10" }])).toEqual([]);
    expect(() => overdueRemovals(9, [{ path: "src/a.ts", line: "// openlup-remove-before: soon" }])).toThrow(/^src\/a\.ts: malformed removal marker: /u);
  });

  it("finds no overdue or malformed removal marker in this repository at the current lockstep preview", () => {
    const { version } = JSON.parse(readFileSync(join(process.cwd(), "packages/core/package.json"), "utf8")) as { version: string };
    const [, major, minor] = /^(\d+)\.(\d+)\./u.exec(version) ?? [];
    expect(minor, `packages/core/package.json version ${version} is not a lockstep version`).toBeDefined();
    expect(() => assertNoOverdueRemovals(Number(major) > 0 ? Number.MAX_SAFE_INTEGER : Number(minor), "HEAD", process.cwd())).not.toThrow();
  });

  const releaseInventory = `${root}/releases?per_page=100&page=1`;
  const nextPreviewRef = `${root}/git/ref/tags/openlup-source-preview%2F7`;
  const previousPreviewRelease = `${root}/releases/tags/openlup-source-preview%2F6`;

  it.each([
    { scenario: "refuses a stale ordinal before the removal scan", number: "8", removal: 7,
      expected: /preview_number must immediately follow the newest immutable preview/u, reads: [releaseInventory] },
    { scenario: "refuses an overdue removal before the previous-release read", number: "7", removal: 7,
      expected: /^openlup-source-preview\/7 refuses files marked for removal by it: src\/shim\.ts$/u, reads: [releaseInventory, nextPreviewRef] },
    { scenario: "reads the previous release after accepting a future removal", number: "7", removal: 8,
      expected: /source preview API refused \/releases\/tags\//u, reads: [releaseInventory, nextPreviewRef, previousPreviewRelease] },
  ])("$scenario", async ({ number, removal, expected, reads }) => {
    const requests: string[] = [];
    const fetcher: GithubFetch = async (url) => {
      requests.push(url);
      if (url === releaseInventory) {
        return Response.json([{ tag_name: "openlup-source-preview/6", immutable: true, prerelease: true, draft: false }]);
      }
      return new Response(null, { status: 404 });
    };
    const sample = markerRepository({ "src/shim.ts": marker(removal) });
    const out = mkdtempSync(join(tmpdir(), "openlup-prepare-out-"));
    try {
      await expect(preparePreview(previewInputs(sample.head, number, "note"), sample.repo, out, undefined, fetcher)).rejects.toThrow(expected);
      expect(requests).toEqual(reads);
      expect(existsSync(join(out, "notes.md"))).toBe(false);
    } finally { sample.cleanup(); rmSync(out, { recursive: true, force: true }); }
  });

  it("checks the exact draft note and refuses any release asset before publication", () => {
    const release = { id: 123, tag_name: tag, draft: true, prerelease: true, body: "release note", assets: [] };
    expect(() => assertDraft(release, 123, tag, "release note")).not.toThrow();
    for (const change of [{ id: 124 }, { id: "123" }, { draft: false }, { prerelease: false }, { tag_name: oldTag }]) expect(() => assertDraft({ ...release, ...change }, 123, tag, "release note")).toThrow(/identity differs/u);
    for (const change of [{ body: "release note\n" }, { body: undefined }]) expect(() => assertDraft({ ...release, ...change }, 123, tag, "release note")).toThrow(/body differs/u);
    for (const change of [{ assets: [{ name: "any-asset.json", digest: `sha256:${"0".repeat(64)}` }] }, { assets: undefined }]) expect(() => assertDraft({ ...release, ...change }, 123, tag, "release note")).toThrow(/must carry no asset/u);
    expect(() => assertDraft(release, 123, tag, "other note")).toThrow(/body differs/u);
  });

  it("reads only the created draft ID and retries temporary invisibility without retrying permanent rejection", async () => {
    const draft = { id: 123, tag_name: tag, draft: true, prerelease: true, body: "release note", assets: [] };
    const lookup = (statuses: number[], release: object = draft) => {
      const paths: string[] = [];
      const fetcher: GithubFetch = async (url) => {
        paths.push(url);
        if (url !== `${root}/releases/123`) throw new Error(`unexpected release lookup: ${url}`);
        const status = statuses.shift() ?? 200;
        return status === 200 ? Response.json(release) : new Response(null, { status });
      };
      return { fetcher, paths };
    };
    const direct = lookup([200]);
    await expect(checkDraft("123", tag, "release note", undefined, direct.fetcher)).resolves.toBeUndefined();
    expect(direct.paths).toEqual([`${root}/releases/123`]);
    vi.useFakeTimers();
    try {
      const delayed = lookup([404, 404, 200]);
      const eventual = expect(checkDraft("123", tag, "release note", undefined, delayed.fetcher)).resolves.toBeUndefined();
      await vi.runAllTimersAsync();
      await eventual;
      expect(delayed.paths).toEqual(Array(3).fill(`${root}/releases/123`));

      const missing = lookup([404, 404, 404]);
      const exhausted = expect(checkDraft("123", tag, "release note", undefined, missing.fetcher)).rejects.toThrow(/HTTP 404/u);
      await vi.runAllTimersAsync();
      await exhausted;
      expect(missing.paths).toEqual(Array(3).fill(`${root}/releases/123`));
    } finally { vi.useRealTimers(); }

    const denied = lookup([403]);
    await expect(checkDraft("123", tag, "release note", undefined, denied.fetcher)).rejects.toThrow(/HTTP 403/u);
    expect(denied.paths).toEqual([`${root}/releases/123`]);
    for (const invalid of ["", "0", "0123", "123x", "9007199254740992"]) {
      const unused = lookup([200]);
      await expect(checkDraft(invalid, tag, "release note", undefined, unused.fetcher)).rejects.toThrow(/RELEASE_ID/u);
      expect(unused.paths).toEqual([]);
    }
    for (const changed of [{ id: 124 }, { tag_name: oldTag }, { draft: false }, { prerelease: false }, { body: "changed" }, { assets: [{ id: 1 }] }]) {
      const mismatch = lookup([200], { ...draft, ...changed });
      await expect(checkDraft("123", tag, "release note", undefined, mismatch.fetcher)).rejects.toThrow(/identity differs|body differs|no asset/u);
      expect(mismatch.paths).toEqual([`${root}/releases/123`]);
    }
  });

  it("verifies the published immutable release, its exact note and its annotated tag at the target", async () => {
    const input = previewInputs(target, "2", "release note");
    await expect(verifyPublished(input, "release note", "123", undefined, github({ published: {}, targetRef: {} }))).resolves.toBeUndefined();
    for (const published of [{ id: 124 }, { immutable: false }, { prerelease: false }, { draft: true }, { tag_name: oldTag }]) await expect(verifyPublished(input, "release note", "123", undefined, github({ published, targetRef: {} }))).rejects.toThrow(/not the created immutable published preview/u);
    await expect(verifyPublished(input, "release note", "123", undefined, github({ published: { body: "edited note" }, targetRef: {} }))).rejects.toThrow(/body differs/u);
    await expect(verifyPublished(input, "release note", "123", undefined, github({ published: { assets: [{ name: "any-asset.json" }] }, targetRef: {} }))).rejects.toThrow(/no asset/u);
    await expect(verifyPublished(input, "release note", "123", undefined, github({ published: {}, targetRef: {}, releaseTarget: "b".repeat(40) }))).rejects.toThrow(/prepared target or message/u);
    await expect(verifyPublished(input, "release note", "123", undefined, github({ published: {}, targetRef: {}, targetTag: { message: "OpenLup source preview 2.\n\nExtra text\n" } }))).rejects.toThrow(/prepared target or message/u);
    await expect(verifyPublished(input, "release note", "123", undefined, github({ published: {}, targetRef: { object: { type: "commit", sha: target } } }))).rejects.toThrow(/annotated tag/u);
    await expect(verifyPublished(input, "release note", "123", undefined, github({ published: {} }))).rejects.toThrow(/HTTP 404/u);
  });
});

describe("PR-base migration history", () => {
  const managed = "supabase/migrations/20260926000000_existing.sql";
  const old = { "supabase/migrations/00000000000000_platform_schema_baseline.sql": "select 1;\n", [managed]: "CREATE TABLE public.existing (id int);\n" };
  const check = (change: TreeChange, extra: Record<string, string> = old) => {
    const sample = syntheticRelease({ extraFiles: extra });
    try { sample.apply(change); const head = sample.commit("Candidate", { regenerate: false }); assertAppendOnlyMigrationHistory(sample.repo, sample.rootCommit, head); }
    finally { sample.cleanup(); }
  };

  it("accepts an expand-only managed append and a manifest-bound portable append", () => {
    check({ "supabase/migrations/20260927000000_added.sql": "CREATE TABLE public.added (id int);\n" });
    const path = "db/platform/migrations/20260927000000_added.sql", sql = "CREATE TABLE public.added (id int);\n";
    const manifest = JSON.parse(SYNTHETIC_TREE["config/platform-migration-manifest.json"]!);
    manifest.forward.push({ file: path, sha256: createHash("sha256").update(sql).digest("hex") });
    check({ [path]: sql, "config/platform-migration-manifest.json": json(manifest) });
  });

  it.each([
    ["editing a prior forward", { [managed]: "CREATE TABLE public.changed (id int);\n" }, /edit, deletion/u],
    ["deleting a prior forward", { [managed]: null }, /edit, deletion/u],
    ["backdating", { "supabase/migrations/20260925000000_earlier.sql": "CREATE TABLE public.earlier (id int);" }, /non-increasing/u],
    ["duplicate version", { "supabase/migrations/20260926000000_other.sql": "CREATE TABLE public.other (id int);" }, /non-increasing/u],
    ["destructive SQL", { "supabase/migrations/20260927000000_bad.sql": "DROP TABLE public.existing;" }, /non-expand-only/u],
    ["manifest tampering", { "config/platform-migration-manifest.json": json({ ...JSON.parse(SYNTHETIC_TREE["config/platform-migration-manifest.json"]!), objectInventorySha256: "1".repeat(64) }) }, /cannot change without/u],
  ] as const)("refuses %s", (_label, change, expected) => expect(() => check(change)).toThrow(expected));

  it("freezes a prior portable forward and its manifest prefix", () => {
    const path = "db/platform/migrations/20260926000000_existing.sql", sql = "CREATE TABLE public.existing (id int);\n";
    const manifest = JSON.parse(SYNTHETIC_TREE["config/platform-migration-manifest.json"]!);
    manifest.forward.push({ file: path, sha256: createHash("sha256").update(sql).digest("hex") });
    const extra = { ...old, [path]: sql, "config/platform-migration-manifest.json": json(manifest) };
    expect(() => check({ [path]: "CREATE TABLE public.changed (id int);\n" }, extra)).toThrow(/edit, deletion/u);
    expect(() => check({ [path]: null }, extra)).toThrow(/edit, deletion/u);
    const changed = { ...manifest, forward: [{ ...manifest.forward[0], sha256: "1".repeat(64) }] };
    expect(() => check({ "config/platform-migration-manifest.json": json(changed) }, extra)).toThrow(/SHA-256 mismatch|previous prefix/u);
  });

});

describe("descendant source release check", () => {
  it("builds its synthetic workspace manifests with the pinned public execution surfaces", () => {
    expect(PUBLIC_PACKAGE_EXECUTION_SURFACES.map(({ path, digest: pinned }) => [path, packageExecutionDigest(JSON.parse(SYNTHETIC_TREE[path]!)) === pinned])).toEqual(PUBLIC_PACKAGE_EXECUTION_SURFACES.map(({ path }) => [path, true]));
  });

  it("reads both commits as Git objects, never the working tree, and needs full distinct commits", () => {
    const sample = syntheticRelease();
    try {
      const head = sample.release({ "README.md": "public descendant\n" });
      const stable = sample.read(CONTRACT)!.toString(), legacy = JSON.parse(stable); legacy.release.posture = "development-preview"; legacy.release.stability = "preview";
      sample.apply({ [CONTRACT]: json(legacy) }); const previous = sample.commit("Historical preview posture", { regenerate: false }); sample.apply({ [CONTRACT]: stable });
      expect(() => assertDescendantSourceRelease(sample.repo, previous, sample.commit("Stable posture"))).not.toThrow();
      writeFileSync(join(sample.repo, CATALOG), "{}\n"); writeFileSync(join(sample.repo, "src/uncommitted.ts"), "export {};\n");
      expect(() => assertDescendantSourceRelease(sample.repo, sample.rootCommit, head)).not.toThrow();
      expect(() => assertDescendantSourceRelease(sample.repo, head, head)).toThrow(/must advance/u);
      expect(() => assertDescendantSourceRelease(sample.repo, sample.rootCommit.slice(0, 12), head)).toThrow(/full commit SHAs/u);
      expect(() => assertDescendantSourceRelease(sample.repo, sample.rootCommit, "HEAD")).toThrow(/full commit SHAs/u);
    } finally { sample.cleanup(); }
  });

  it.each([
    ["an added path", { "src/synthetic/added.ts": "export const added = 1;\n" }],
    ["a deleted path", { "docs/guide.md": null }],
    ["a pattern-admitted fragment with a fresh contract", { "packages/platform/changes/carry-one.md": "- Pending source notes.\n" }],
    ["a package change with a regenerated contract", { "package-lock.json": json({ name: "synthetic-root", lockfileVersion: 3, packages: { "": { name: "synthetic-root" } } }) }],
    ["a changed public file", { "README.md": "changed public readme\n" }],
    ["a valid compatibility change", editContract((contract) => { contract.compatibility = compatibility(2); })],
    ["a file under a new directory", { "local/measurement.json": "{}\n" }],
  ] as const)("accepts %s when the tree describes itself", (_label, change) => {
    const sample = syntheticRelease();
    try { expect(() => sample.release(change)).not.toThrow(); } finally { sample.cleanup(); }
  });

  it.each([
    ["a package change with a stale contract", { "package-lock.json": json({ name: "synthetic-root", lockfileVersion: 3, packages: {} }) }, { regenerate: false }, /does not describe its tree; run scripts\/source-release-preparation\.ts --write at release prep.*packages\.rootLockDigest/u],
    ["a stale class digest", {}, { regenerate: false, classes: { "docs/guide.md": "platform-documentation" } }, /does not describe its tree.*inventory\.classDigest/u],
    ["a changed fixed contract field", editContract((contract) => { contract.repository.owner.name = "Second Owner"; }), {}, /previous release's repository\.owner\.name/u],
    ["a migration manifest change", { "config/platform-migration-manifest.json": json({ synthetic: "changed" }) }, { regenerate: false }, /platform migration manifest/u],
    ["a database types change", { "src/integrations/supabase/types.ts": "export type SyntheticDatabase = unknown;\n" }, {}, /schema-bearing.*supabase\/types\.ts/u],
    ["a policy registry change", { "config/openlup-policy-registry.json": json({ schemaVersion: 1, activePaths: ["README.md"], contracts: [{ id: "synthetic-readme-renamed", owners: ["README.md"] }] }) }, {}, /schema-bearing.*openlup-policy-registry/u],
    ["an added platform migration", { "db/platform/migrations/0002_synthetic.sql": "select 2;\n" }, { regenerate: false }, /schema-bearing.*0002_synthetic/u],
    ["an added schema migration", { "supabase/migrations/0001_synthetic.sql": "select 1;\n" }, {}, /schema-bearing.*supabase\/migrations/u],
    ["an added bootstrap script", { "db/bootstrap/synthetic/00_synthetic.sql": "select 1;\n" }, {}, /schema-bearing.*db\/bootstrap/u],
    ["an added upper-case bootstrap script", { "db/bootstrap/synthetic/01_SYNTHETIC.SQL": "select 1;\n" }, {}, /schema-bearing.*01_SYNTHETIC\.SQL/u],
    ["a catalogue that omits a tracked path", {}, { omitFromCatalog: ["docs/guide.md"] }, /catalogue differs from the Git inventory/u],
    ["a deleted policy active path", { "README.md": null }, {}, /policy path is absent from the Git inventory: README\.md/u],
    ["a changed package execution surface", { "packages/ui/package.json": json({ name: "synthetic-ui", scripts: { ...UI_SCRIPTS, postinstall: "node install.js" } }) }, {}, /package execution surface differs from the catalogue: packages\/ui\/package\.json/u],
    ["an uncatalogued package manifest", { "packages/extra/package.json": json({ name: "synthetic-extra", scripts: { postinstall: "node install.js" } }) }, {}, /package manifests differ from the catalogued package execution surfaces/u],
    ["a migration mode change", (repo: string) => chmodSync(join(repo, "db/platform/migrations/00000000000000_platform_baseline.sql"), 0o755), { regenerate: false }, /schema-bearing.*platform_baseline/u],
    ["an unregistered direct execution entrypoint", { "scripts/synthetic-tool.mjs": "#!/usr/bin/env node\n" }, {}, /unregistered direct execution entrypoint/u],
  ] as const)("refuses %s", (_label, change, seal, expected) => {
    const sample = syntheticRelease();
    try { expect(() => sample.release(change, seal)).toThrow(expected); } finally { sample.cleanup(); }
  });

  it.each([
    ["alignment", MANAGED_ALIGNMENT_FORWARD],
    ["required policy data", "supabase/migrations/20261003110000_required_platform_policy_data.sql"],
  ])("admits the real managed %s forward", (_label, path) => {
    const sql = readManagedForward(fileURLToPath(new URL("..", import.meta.url)), path);
    expect(isExpandOnlyPlatformForward(sql)).toBe(true);
    expect(isExpandOnlyPlatformForward(`${sql}\nUPDATE public.platform_job_controls SET enabled = true;`)).toBe(false);
    const sample = syntheticRelease({ extraFiles: { "supabase/migrations/00000000000000_platform_schema_baseline.sql": "select 1;\n" } });
    try { expect(() => sample.release({ [path]: sql })).not.toThrow(); } finally { sample.cleanup(); }
  });

  it.each(["managed", "portable"] as const)("admits an appended %s forward", (rail) => {
    const sample = syntheticRelease({ extraFiles: { "supabase/migrations/00000000000000_platform_schema_baseline.sql": "select 1;\n" } });
    const path = rail === "managed" ? "supabase/migrations/20260927000000_add_control.sql" : "db/platform/migrations/20260927000000_add_control.sql";
    const sql = "CREATE TABLE public.synthetic_control (singleton boolean primary key, mode text);\nINSERT INTO public.synthetic_control (singleton, mode) VALUES (true, 'auto_align') ON CONFLICT (singleton) DO NOTHING;\n";
    const change: Record<string, string> = { [path]: sql };
    if (rail === "portable") {
      const manifest = JSON.parse(sample.read("config/platform-migration-manifest.json")!.toString());
      manifest.forward.push({ file: path, sha256: createHash("sha256").update(sql).digest("hex") });
      change["config/platform-migration-manifest.json"] = json(manifest);
    }
    try { expect(() => sample.release(change)).not.toThrow(); } finally { sample.cleanup(); }
  });

  it("keeps an appended portable manifest bound to the source contract", () => {
    const sample = syntheticRelease();
    const path = "db/platform/migrations/20260927000000_added.sql", sql = "CREATE TABLE public.added (id int);\n";
    const manifest = JSON.parse(sample.read("config/platform-migration-manifest.json")!.toString());
    manifest.forward.push({ file: path, sha256: createHash("sha256").update(sql).digest("hex") });
    try {
      expect(() => sample.release({ [path]: sql, "config/platform-migration-manifest.json": json(manifest) }, { regenerate: false })).toThrow(/source contract does not describe its tree/u);
    } finally { sample.cleanup(); }
  });


  it.each([
    ["editing history", { "db/platform/migrations/00000000000000_platform_baseline.sql": "select 2;\n" }, /schema-bearing/u],
    ["deleting history", { "db/platform/migrations/00000000000000_platform_baseline.sql": null }, /schema-bearing/u],
    ["editing the managed baseline", { "supabase/migrations/00000000000000_platform_schema_baseline.sql": "select 2;\n" }, /schema-bearing/u],
    ["deleting a managed forward", { "supabase/migrations/20260926000000_existing.sql": null }, /schema-bearing/u],
    ["editing a managed forward", { "supabase/migrations/20260926000000_existing.sql": "CREATE TABLE changed (id int);" }, /schema-bearing/u],
    ["a non-increasing version", { "supabase/migrations/20260925000000_earlier.sql": "CREATE TABLE added (id int);" }, /non-increasing/u],
    ["a duplicate version", { "supabase/migrations/20260926000000_duplicate.sql": "CREATE TABLE added (id int);" }, /non-increasing/u],
    ...["DROP TABLE public.existing;", "DROP SCHEMA public;", "DROP VIEW public.existing;", "DROP TYPE public.existing;", "ALTER TABLE public.existing DROP COLUMN extra;", "TRUNCATE public.existing;", "ALTER TABLE public.existing RENAME TO other;", "ALTER TABLE public.existing SET SCHEMA other;", "ALTER TABLE public.existing OWNER TO other;"].map((sql) => [sql, { "supabase/migrations/20260927000000_refused.sql": sql }, /non-expand-only/u] as const),
    ["destructive SQL", { "supabase/migrations/20260927000000_drop.sql": "DROP TABLE public.existing;" }, /non-expand-only/u],
    ["adopter schema", { "supabase/migrations/20260927000000_app.sql": "CREATE TABLE app.extension (id int);" }, /non-expand-only/u],
  ] as const)("refuses %s in the descendant check", (_label, change, expected) => {
    const sample = syntheticRelease({ extraFiles: { "supabase/migrations/00000000000000_platform_schema_baseline.sql": "select 1;\n", "supabase/migrations/20260926000000_existing.sql": "CREATE TABLE existing (id int);" } });
    try { expect(() => sample.release(change, { regenerate: false })).toThrow(expected); } finally { sample.cleanup(); }
  });

  it("refuses a reordered portable manifest even when every file digest is valid", () => {
    const a = "db/platform/migrations/20260925000000_first.sql", b = "db/platform/migrations/20260926000000_second.sql", sql = "CREATE TABLE added (id int);";
    const manifest = JSON.parse(SYNTHETIC_TREE["config/platform-migration-manifest.json"]!);
    manifest.forward = [a, b].map((file) => ({ file, sha256: createHash("sha256").update(sql).digest("hex") }));
    const sample = syntheticRelease({ extraFiles: { [a]: sql, [b]: sql, "config/platform-migration-manifest.json": json(manifest) } });
    manifest.forward.reverse();
    try { expect(() => sample.release({ "config/platform-migration-manifest.json": json(manifest) })).toThrow(/strict filename order|previous prefix/u); } finally { sample.cleanup(); }
  });

  it("refuses a removed portable prefix entry and an unmanifested append", () => {
    const path = "db/platform/migrations/20260925000000_existing.sql", sql = "CREATE TABLE added (id int);";
    const manifest = JSON.parse(SYNTHETIC_TREE["config/platform-migration-manifest.json"]!);
    manifest.forward = [{ file: path, sha256: createHash("sha256").update(sql).digest("hex") }];
    const sample = syntheticRelease({ extraFiles: { [path]: sql, "config/platform-migration-manifest.json": json(manifest) } });
    try { expect(() => sample.release({ "config/platform-migration-manifest.json": SYNTHETIC_TREE["config/platform-migration-manifest.json"]! }, { regenerate: false })).toThrow(/descendant platform migration manifest refuses:/u); } finally { sample.cleanup(); }
    const missing = syntheticRelease();
    try { expect(() => missing.release({ "db/platform/migrations/20260927000000_unbound.sql": sql }, { regenerate: false })).toThrow(/descendant platform migration manifest refuses:.*unmanifested/u); } finally { missing.cleanup(); }
  });

  it("prepares only a target that descends from the previous preview and describes itself", async () => {
    const sample = syntheticRelease(), outputs: string[] = [];
    const prepare = (head: string, previousTarget = sample.rootCommit) => { const out = mkdtempSync(join(tmpdir(), "openlup-prepare-out-")); outputs.push(out); return { out, run: preparePreview(previewInputs(head, "2", "release note\n"), sample.repo, out, undefined, github({ previousTarget }), () => undefined) }; };
    try {
      const head = sample.release({ "README.md": "public descendant\n" });
      const admitted = prepare(head);
      await expect(admitted.run).resolves.toBeUndefined();
      expect(readFileSync(join(admitted.out, "notes.md"), "utf8")).toBe("release note\n");
      const same = prepare(head, head);
      await expect(same.run).rejects.toThrow(/must advance the previous preview/u);
      sample.run(["checkout", "--quiet", "--detach", sample.rootCommit]); sample.apply({ "docs/guide.md": "sibling guide\n" });
      const sibling = sample.commit("Sibling of the descendant");
      const foreign = prepare(head, sibling);
      await expect(foreign.run).rejects.toThrow(/must descend from the previous preview/u);
      const previousTree = prepare(head, sample.run(["rev-parse", `${sample.rootCommit}^{tree}`]));
      await expect(previousTree.run).rejects.toThrow(/rev-list/u);
      writeFileSync(join(sample.repo, ".git/shallow"), `${head}\n`);
      const shallow = prepare(head);
      try { await expect(shallow.run).rejects.toThrow(/must descend from the previous preview/u); }
      finally { rmSync(join(sample.repo, ".git/shallow")); }
      sample.apply({ "package-lock.json": json({ name: "synthetic-root", lockfileVersion: 3, packages: {} }) });
      const stale = sample.commit("Stale contract", { regenerate: false });
      const refused = prepare(stale);
      await expect(refused.run).rejects.toThrow(/does not describe its tree/u);
      for (const out of [same.out, foreign.out, previousTree.out, shallow.out, refused.out]) expect(existsSync(join(out, "notes.md"))).toBe(false);
    } finally { sample.cleanup(); for (const out of outputs) rmSync(out, { recursive: true, force: true }); }
  });

  it("refuses an invalid target before consulting release data", async () => {
    let read = false;
    const fetcher: GithubFetch = async () => { read = true; return new Response(null, { status: 404 }); };
    const input = { ...previewInputs("a".repeat(40), "2", "note"), target: "HEAD" };
    await expect(preparePreview(input, ".", ".", undefined, fetcher)).rejects.toThrow(/must be a full lowercase commit SHA/u);
    expect(read).toBe(false);
  });

  it("checks the actual preview checkout without Git on PATH", () => {
    const sample = syntheticRelease();
    const out = mkdtempSync(join(tmpdir(), "openlup-prepare-out-"));
    const entrypoint = fileURLToPath(new URL("./source-preview-release.ts", import.meta.url));
    const check = (commit: string) => spawnSync(process.execPath, [entrypoint, "unsupported-phase"], {
      cwd: sample.repo, encoding: "utf8", timeout: 10_000,
      env: { PATH: out, TARGET_COMMIT: commit, PREVIEW_NUMBER: "2", RELEASE_NOTES: "note", RELEASE_OUTPUT_DIR: out },
    });
    try {
      const wrong = check("a".repeat(40));
      expect(wrong.status).toBe(1);
      expect(wrong.stderr.trim()).toBe("checkout differs from target_commit");
      const correct = check(sample.rootCommit);
      expect(correct.status).toBe(1);
      expect(correct.stderr.trim()).toBe("expected prepare, check-draft or verify");
    } finally { sample.cleanup(); rmSync(out, { recursive: true, force: true }); }
  });
});

describe("expand-only platform SQL admission", () => {
  const lastPinnedExpandOnlyForward = "20261124100000_outbox_active_partial_indexes.sql";
  it("preserves the admitted set over every real portable forward", () => {
    const directory = fileURLToPath(new URL("../db/platform/migrations/", import.meta.url));
    // Release admission classifies later forwards in their own pull requests.
    expect(readdirSync(directory).sort().filter((file) => file <= lastPinnedExpandOnlyForward
      && isExpandOnlyPlatformForward(readFileSync(join(directory, file), "utf8")))).toEqual([
      "20261018120000_identity_operator_invitations.sql",
      "20261018180000_identity_operator_challenges.sql",
      "20261018190000_identity_privacy_erasures.sql",
      "20261019200000_communications_native_operations.sql",
      "20261021200000_shipping_flat_rate_seed.sql",
      "20261124100000_outbox_active_partial_indexes.sql",
    ]);
  });
  it.each([
    ["DEFAULT identifier boundary at 63 bytes with NBSP", `CREATE TABLE public.example (id int, value text DEFAULT ${"a".repeat(63)}\u00a0now()); INSERT INTO public.example (id) VALUES (1) ON CONFLICT DO NOTHING;`],
    ["NBSP separator", "CREATE\u00a0TABLE public.example (id int);"],
    ["non-ASCII unquoted identifier", "CREATE TABLE public.examplé (id int);"],
    ["non-ASCII quoted identifier", 'CREATE TYPE public."examplé" AS ENUM (\'x\');'],
    ["INSERT TABLE union before VALUES", "INSERT INTO public.example (value) TABLE public.existing UNION ALL VALUES ('next') ON CONFLICT DO NOTHING;"],
    ["INSERT parenthesized TABLE with LIMIT call", "INSERT INTO public.example (value) (TABLE public.existing LIMIT pg_catalog.setval('public.app_sequence', 42)) UNION VALUES ('next') ON CONFLICT DO NOTHING;"],
    ["INSERT overriding clause", "INSERT INTO public.example (value) OVERRIDING SYSTEM VALUE VALUES (1) ON CONFLICT DO NOTHING;"],
    ["INSERT default values", "INSERT INTO public.example (value) DEFAULT VALUES ON CONFLICT DO NOTHING;"],
    ["INSERT column expression", "INSERT INTO public.example (value + 1) VALUES (1) ON CONFLICT DO NOTHING;"],
    ["INSERT quoted on typed literal", 'INSERT INTO public.example VALUES ("on" \'x\', pg_catalog.setval(\'public.app_sequence\', 42)) ON CONFLICT DO NOTHING;'],
    ["INSERT quoted true call", 'INSERT INTO public.example VALUES ("true"(1)) ON CONFLICT DO NOTHING;'],
    ["INSERT quoted null", 'INSERT INTO public.example VALUES ("null") ON CONFLICT DO NOTHING;'],
    ["INSERT quoted values column", 'INSERT INTO public.example ("values") VALUES (1) ON CONFLICT DO NOTHING;'],
    ["INSERT quoted values target", 'INSERT INTO public."values" VALUES (1) ON CONFLICT DO NOTHING;'],
    ["quoted statement delimiter column", 'CREATE TABLE public.example (";" int);'],
    ["schema named alter", "CREATE SCHEMA alter;"],
    ["schema IF NOT EXISTS alter", "CREATE SCHEMA IF NOT EXISTS alter;"],
    ["schema quoted create", 'CREATE SCHEMA "create";'],
    ["INSERT quoted conflict keywords", 'INSERT INTO t VALUES (1) ON CONFLICT "do" "nothing";'],
    ["INSERT quoted constraint keyword", 'INSERT INTO t VALUES (1) ON CONFLICT ON "constraint" c DO NOTHING;'],
    ["INSERT quoted column punctuation", 'INSERT INTO t "(" a ")" VALUES (1) ON CONFLICT DO NOTHING;'],
    ["ARRAY domain call with seed", "CREATE TABLE public.example (id int, a boolean[] DEFAULT ARRAY[true, NOT public.app_domain 't']); INSERT INTO public.example (id) VALUES (1) ON CONFLICT DO NOTHING;"],
    ["ARRAY CASE typed literal", "CREATE TABLE public.example (id int, a text[] DEFAULT ARRAY['x', CASE public.app_text 'x' WHEN 'x' THEN 'y' END]);"],
    ...["varchar(1)", "pg_catalog.varchar(1)"].map((call) => [`ARRAY CASE ${call}`, `CREATE TABLE public.example (a text[] DEFAULT ARRAY['x', CASE ${call} WHEN 'x' THEN 'y' END]);`]),
    ...[
      "CREATE INDEX example_value ON public.existing ((ARRAY[1, 2]));",
      "ALTER TABLE public.existing ADD a boolean[] DEFAULT ARRAY[true, NOT public.app_domain 't'];",
      "CREATE TABLE public.example AS VALUES (ARRAY[1, 2]);",
      "CREATE TABLE public.example (a numeric(ARRAY[1, 2]));",
      "CREATE TABLE public.example (a text DEFAULT CAST(ARRAY['x', 'y'] AS text[]));",
      "CREATE TABLE public.example (a int DEFAULT value[]);",
      "CREATE SEQUENCE public.example START WITH ARRAY[1, 2];",
      "CREATE TYPE public.example AS (a int[]);",
      "CREATE TABLE public.example (a int[);",
      "CREATE TABLE public.example (a int]);",
      "CREATE TABLE public.example (a int DEFAULT ARRAY[(1, 2)]);",
      "CREATE INDEX example_value ON public.existing (a) WITH (fillfactor = ARRAY[1, 2]);",
    ].map((sql) => ["brackets outside empty type suffix", sql]),
    ["CREATE SCHEMA GRANT element", "CREATE SCHEMA example GRANT ALL ON public.existing TO PUBLIC;"],
    ["CREATE SCHEMA TABLE element", "CREATE SCHEMA example CREATE TABLE added (id int);"],
    ["sequence column ownership", "CREATE SEQUENCE public.example OWNED BY public.existing.value;"],
    ["ownership outside sequence", "CREATE TABLE public.example (value int) OWNED BY public.existing.value;"],
    ...["if", "add"].flatMap((column) => ["public.now()", "extensions.gen_random_uuid()", "public.app_num '1'", "- public.now()"].flatMap((expression) => [
      [`CREATE ${column} column DEFAULT ${expression}`, `CREATE TABLE public.example (id int, ${column} double precision DEFAULT ${expression});`],
      [`ALTER ${column} column DEFAULT ${expression}`, `ALTER TABLE public.existing ADD COLUMN ${column} double precision DEFAULT ${expression};`],
      [`ALTER ${column} without COLUMN DEFAULT ${expression}`, `ALTER TABLE public.existing ADD ${column} double precision DEFAULT ${expression};`],
    ])),
    ["CREATE if integer column DEFAULT", "CREATE TABLE public.example (if int DEFAULT - public.now());"],
    ["index named if unqualified target expression", "CREATE INDEX if ON existing (public.now());"],
    ["index named if expression", "CREATE INDEX if ON public.existing (public.now());"],
    ["table named if expression", "CREATE TABLE if (value double precision DEFAULT public.now());"],
    ["ALTER table named add expression", "ALTER TABLE add ADD if double precision DEFAULT public.now();"],
    ["ALTER table named add", "ALTER TABLE add ADD if numeric(10, 2);"],
    ["ALTER quoted table named add", 'ALTER TABLE "add" ADD COLUMN x int;'],
    ["ALTER quoted closing parenthesis column", 'ALTER TABLE public.existing ADD COLUMN ")" int;'],
    ["ALTER quoted comma column", 'ALTER TABLE public.existing ADD COLUMN "," int;'],
    ["DEFAULT call with seed INSERT", "CREATE TABLE public.example (id int, value text DEFAULT public.app_record_call()); INSERT INTO public.example (id) VALUES (1) ON CONFLICT DO NOTHING;"],
    ["CHECK call with seed INSERT", "CREATE TABLE public.example (value text CHECK (public.app_record_call() = 'recorded')); INSERT INTO public.example (value) VALUES ('recorded') ON CONFLICT DO NOTHING;"],
    ["CTAS VALUES call", "CREATE TABLE public.example AS VALUES (public.app_record_call());"],
    ["CTAS VALUES sequence call", "CREATE TABLE public.example AS VALUES (pg_catalog.setval('public.app_sequence', 42));"],
    ["CTAS VALUES setting call", "CREATE TABLE public.example AS VALUES (pg_catalog.set_config('app.admission', 'changed', true));"],
    ["CTAS parenthesized VALUES", "CREATE TABLE public.example AS (VALUES (1));"],
    ["CTAS TABLE copy", "CREATE TABLE public.example AS TABLE public.existing;"],
    ["CTAS parenthesized TABLE copy", "CREATE TABLE public.example AS (TABLE public.existing);"],
    ["CTAS SELECT", "CREATE TABLE public.example AS SELECT 1;"],
    ["CTAS named columns with unqualified TABLE", "CREATE TABLE public.example (value) AS TABLE existing;"],
    ["CTAS named columns", "CREATE TABLE public.example (value) AS VALUES (1);"],
    ["index key expression call", "CREATE INDEX example_value ON public.existing (public.app_record_call());"],
    ["parenthesized index expression call", "CREATE INDEX example_value ON public.existing ((public.app_record_call()));"],
    ["index WHERE call", "CREATE INDEX example_value ON public.existing (value) WHERE public.app_record_call() = 'recorded';"],
    ["generated column call", "CREATE TABLE public.example (value text GENERATED ALWAYS AS (public.app_record_call()) STORED);"],
    ["ALTER ADD COLUMN DEFAULT call", "ALTER TABLE public.existing ADD COLUMN value text DEFAULT public.app_record_call();"],
    ["ALTER ADD DEFAULT call without COLUMN", "ALTER TABLE public.existing ADD value text DEFAULT public.app_record_call();"],
    ["ALTER ADD CONSTRAINT CHECK call", "ALTER TABLE public.existing ADD CONSTRAINT example_check CHECK (public.app_record_call() = 'recorded');"],
    ["ALTER ADD CHECK call", "ALTER TABLE public.existing ADD CHECK (public.app_record_call() = 'recorded');"],
    ["ALTER SET DEFAULT", "ALTER TABLE public.existing ALTER COLUMN value SET DEFAULT now();"],
    ["PARTITION OF", "CREATE TABLE public.example PARTITION OF public.existing FOR VALUES IN (1);"],
    ["LIKE element", "CREATE TABLE public.example (LIKE public.existing INCLUDING ALL);"],
    ["LIKE operator", "CREATE TABLE public.example (value text CHECK (value LIKE 'a%'));"],
    ["OPERATOR reference", "CREATE TABLE public.example (value integer CHECK (value OPERATOR(public.+) 1 = 2));"],
    ["OPERATOR outside table expressions", "CREATE SEQUENCE public.example OPERATOR;"],
    ["CAST to public type", "CREATE TABLE public.example (value text DEFAULT CAST('x' AS public.app_text));"],
    ["CAST to three-part type", "CREATE TABLE public.example (value text DEFAULT CAST('x' AS db.pg_catalog.text));"],
    ["quoted call name", 'CREATE TABLE public.example (value text DEFAULT "now"());'],
    ["public-qualified allowlisted name", "CREATE TABLE public.example (value text DEFAULT public.now());"],
    ["three-part call name", "CREATE TABLE public.example (value text DEFAULT db.pg_catalog.now());"],
    ["quoted qualifier", 'CREATE TABLE public.example (value text DEFAULT "pg_catalog".now());'],
    ["qualified quoted call name", 'CREATE TABLE public.example (value text DEFAULT pg_catalog."now"());'],
    ["non-pg_catalog operator class", "CREATE INDEX example_value ON public.existing (value public.text_ops);"],
    ["unqualified operator class", "CREATE INDEX example_value ON public.existing (value text_ops);"],
    ["index collation", 'CREATE INDEX example_value ON public.existing (value COLLATE public."C");'],
    ["typed literal of a public type", "CREATE TABLE public.example (value text DEFAULT public.app_text 'x');"],
    ["qualified column in CHECK", "CREATE TABLE public.example (value text CHECK (public.value = 'x'));"],
    ["keyword contents call", "CREATE TABLE public.example (value text DEFAULT COALESCE(app_record_call(), 'x'));"],
    ["nested unlisted call", "CREATE TABLE public.example (value text DEFAULT lower(app_record_call()));"],
    ["nonliteral type modifier", "CREATE TABLE public.example (value numeric(length('x')));"],
    ["unbalanced expression", "CREATE TABLE public.example (value text DEFAULT lower('x');"],
    ["unaccounted parenthesis in type position", "CREATE TABLE public.example (value custom_type(1));"],
    ["qualified call in type position", "CREATE TABLE public.t (a public.lower(1));"],
    ["allowlisted call in type position", "CREATE TABLE public.t (a lower(1));"],
    ["type modifier name in expression position", "CREATE TABLE public.example (value text DEFAULT varchar(1));"],
  ])("refuses expression form: %s", (_label, sql) => { expect(isExpandOnlyPlatformForward(sql)).toBe(false); });
  it.each([
    ...["btrim", "gen_random_uuid", "jsonb_typeof", "length", "lower", "now", "translate", "char_length", "clock_timestamp", "octet_length"].flatMap((name) => [name, `pg_catalog.${name}`].flatMap((call) => [
      [call + " DEFAULT", `CREATE TABLE public.example (value text DEFAULT ${call}());`],
      [call + " CHECK", `CREATE TABLE public.example (value text CHECK (${call}(value) = value));`],
      [call + " index key", `CREATE INDEX example_value ON public.existing (${call}(value));`],
      [call + " index WHERE", `CREATE INDEX example_value ON public.existing (value) WHERE ${call}(value) = value;`],
    ])),
    ...["example", "public.example"].flatMap((target) => ["", " (id, value)"].flatMap((columns) => ["", " (id)", " ON CONSTRAINT example_key"].map((conflict) => [
      `literal seed ${target}${columns}${conflict}`, `INSERT INTO ${target}${columns} VALUES (1, 'first'), (2, 'next') ON CONFLICT${conflict} DO NOTHING;`,
    ]))),
    ["schema name", "CREATE SCHEMA example;"],
    ["schema IF NOT EXISTS", "CREATE SCHEMA IF NOT EXISTS example;"],
    ["schema named if", "CREATE SCHEMA if;"],
    ["sequence without ownership", "CREATE SEQUENCE public.example START WITH 1;"],
    ["non-ASCII literal", "CREATE TABLE public.example (value text DEFAULT 'café\u00a0text');"],
    ["non-ASCII line comment", "-- café\u00a0text\nCREATE TABLE public.example (id int);"],
    ["non-ASCII block comment", "CREATE /* café\u00a0text */ TABLE public.example (id int);"],
    ["ownership words in a literal", "INSERT INTO public.example VALUES ('owned by') ON CONFLICT DO NOTHING;"],
    ...["if", "add", "key", "identity", "include", "nulls", "first", "last", '"asc"', '"desc"', '"using"', "generated"].flatMap((column) => [
      [`CREATE keyword column ${column}`, `CREATE TABLE public.example (${column} numeric(10, 2) DEFAULT pg_catalog.now());`],
      [`ALTER keyword column ${column}`, `ALTER TABLE public.existing ADD COLUMN ${column} numeric(10, 2) DEFAULT pg_catalog.now();`],
    ]),
    ["index named if", "CREATE INDEX if ON public.existing (value);"],
    ["index named if unqualified target", "CREATE INDEX if ON existing (value);"],
    ["index IF NOT EXISTS", "CREATE INDEX IF NOT EXISTS example_value ON public.existing (value);"],
    ["table named if", "CREATE TABLE if (value numeric(10, 2));"],
    ["table IF NOT EXISTS", "CREATE TABLE IF NOT EXISTS public.example (value numeric(10, 2));"],
    ["ALTER column IF NOT EXISTS", "ALTER TABLE public.existing ADD COLUMN IF NOT EXISTS value numeric(10, 2);"],
    ["ALTER if column IF NOT EXISTS", "ALTER TABLE public.existing ADD IF NOT EXISTS if numeric(10, 2);"],
    ["nested calls", "CREATE UNIQUE INDEX example_value ON public.existing (lower(btrim(email)));"],
    ["keyword constructs", "CREATE TABLE public.example (value text CHECK (NOT (value IN ('a', 'b')) OR (COALESCE(NULLIF(value, ''), 'x') = 'x') AND (value IS NOT NULL)));"],
    ["builtin casts", "CREATE TABLE public.example (value text DEFAULT CAST('x' AS pg_catalog.text), amount numeric(10, 2) DEFAULT CAST(1 AS numeric(10, 2)));"],
    ["generated expression", "CREATE TABLE public.example (value text, normalized text GENERATED ALWAYS AS (lower(value)) STORED);"],
    ["generated identity", "CREATE TABLE public.example (id bigint GENERATED ALWAYS AS IDENTITY);"],
    ["identity options", "CREATE TABLE public.example (id bigint GENERATED BY DEFAULT AS IDENTITY (START WITH 1));"],
    ["ALTER DEFAULT", "ALTER TABLE public.existing ADD COLUMN value text DEFAULT lower('x'), ADD extra varchar(20);"],
    ["ALTER CHECK", "ALTER TABLE public.existing ADD CONSTRAINT example_check CHECK (length(value) = 1);"],
    ["structural column lists", "CREATE TABLE public.example (id int, parent int REFERENCES public.existing(id), PRIMARY KEY (id), UNIQUE (parent), FOREIGN KEY (parent) REFERENCES public.existing(id));"],
    ["index ordering", "CREATE INDEX example_value ON public.existing ((lower(value)) DESC NULLS LAST);"],
    ["index method and INCLUDE", "CREATE INDEX example_value ON public.existing USING btree (value ASC NULLS FIRST) INCLUDE (id) WITH (fillfactor = 90);"],
    ["qualified object names", "CREATE INDEX public.example_value ON public.existing (value);"],
    ["empty array type suffixes", "CREATE TABLE public.example (a int[], b varchar(20)[][] DEFAULT CAST(NULL AS pg_catalog.text[]));"],
    ["ALTER empty array type suffix", "ALTER TABLE public.example ADD a text[];"],
    ["quoted column", 'CREATE TABLE public.example ("value" text DEFAULT now());'],
  ])("admits expression form: %s", (_label, sql) => { expect(isExpandOnlyPlatformForward(sql)).toBe(true); });
  const controlCharacters = [
    ["NUL inside a comment", "CREATE TABLE public.first (id int);\n-- example\0\n"],
    ["VT 0x0B", "CREATE TABLE public.first (id int);\n-- example\x0b\n"],
    ["FF 0x0C", "CREATE TABLE public.first (id int);\n-- example\x0c\n"],
    ["ESC 0x1B", "CREATE TABLE public.first (id int);\n-- example\x1b\n"],
    ["DEL 0x7F", "CREATE TABLE public.first (id int);\n-- example\x7f\n"],
    ["CRLF", "CREATE TABLE public.first (id int);\r\n-- example\r\nCREATE TABLE public.example (id int);\r\n"],
    ["bare CR", "CREATE TABLE public.first (id int);\r"],
    ["CR in a comment", "CREATE TABLE public.first (id int);\n-- example\rCREATE TABLE public.example (id int);\n"],
    ["CR between statements", "CREATE TABLE public.example (id int);\rCREATE TABLE public.other (id int);\n"],
    ["CR in a string literal", "CREATE TABLE public.example (value text DEFAULT 'a\rb');\n"],
  ] as const;
  it.each(controlCharacters)("refuse control characters in migration SQL (parser parity with PostgreSQL): predicate, %s", (_label, sql) => {
    expect(isExpandOnlyPlatformForward(sql)).toBe(false);
  });
  it.each(controlCharacters)("refuse control characters in migration SQL (parser parity with PostgreSQL): admission, %s", (_label, sql) => {
    expect(() => assertAdmittedPlatformForward("/absent", "base", "head", "example.sql", Buffer.from(sql))).toThrow(/migration SQL refuses control characters/u);
  });
  it.each([
    ["a clean LF file", "-- example\nCREATE TABLE public.example (id int);\n"],
    ["TAB inside a comment and between tokens", "-- example\tcomment\nCREATE\tTABLE public.example (id int);\n"],
  ])("admits %s without Git access", (_label, sql) => {
    expect(isExpandOnlyPlatformForward(sql)).toBe(true);
    expect(() => assertAdmittedPlatformForward("/absent", "base", "head", "example.sql", Buffer.from(sql))).not.toThrow();
  });
  for (const [label, sql] of [controlCharacters[0], controlCharacters[7]]) {
    it.each(["PR-base", "descendant release"] as const)(`refuse control characters in migration SQL (parser parity with PostgreSQL): %s gate, ${label}`, (gate) => {
      const old = { "supabase/migrations/00000000000000_platform_schema_baseline.sql": "select 1;\n", "supabase/migrations/20260926000000_existing.sql": "CREATE TABLE public.existing (id int);\n" };
      const sample = syntheticRelease({ extraFiles: old });
      const change = { "supabase/migrations/20260927000000_example.sql": sql };
      try {
        if (gate === "PR-base") {
          sample.apply(change); const head = sample.commit("Candidate");
          expect(() => assertAppendOnlyMigrationHistory(sample.repo, sample.rootCommit, head)).toThrow(/migration SQL refuses control characters/u);
        } else expect(() => sample.release(change)).toThrow(/migration SQL refuses control characters/u);
      } finally { sample.cleanup(); }
    });
  }
  it("refuse control characters in migration SQL (parser parity with PostgreSQL): tracked migration rails", () => {
    const root = fileURLToPath(new URL("..", import.meta.url));
    const files = execFileSync("git", ["ls-files", "--stage", "-z", "--", "db/platform/migrations/", "supabase/migrations/", "db/bootstrap/"], { cwd: root, encoding: "utf8" }).split("\0").filter((entry) => /\.sql$/iu.test(entry)).map((entry) => {
      const match = /^\d{6} ([a-f0-9]{40}) 0\t(.+)$/su.exec(entry);
      expect(match, entry).not.toBeNull();
      return { oid: match![1]!, path: match![2]! };
    });
    expect(files.length).toBeGreaterThan(0);
    // Read the same stage-zero index blobs together instead of starting Git per file.
    const oids = files.map(({ oid }) => oid);
    const blobs = splitRemovalScanBatch(execFileSync("git", ["cat-file", "--batch"], { cwd: root, input: oids.join("\n") + "\n", maxBuffer: 256 * 1024 * 1024 }), oids);
    for (const [index, { path }] of files.entries()) expect(blobs[index]!.some((byte) => (byte < 0x20 && byte !== 0x09 && byte !== 0x0a) || byte === 0x7f), path).toBe(false);
  });
  it.each([
    "CREATE TABLE public.example (id bigint PRIMARY KEY);",
    "ALTER TABLE public.example ADD COLUMN extra text;",
    "CREATE UNIQUE INDEX example_id ON public.example (id);",
    "CREATE TYPE public.example_mode AS ENUM ('off', 'auto_align');",
    "BEGIN; INSERT INTO public.example (id, extra) VALUES (1, 'DROP TABLE app.x;'), (2, 'it''s safe') ON CONFLICT (id) DO NOTHING; COMMIT;",
    "/* outer /* nested */ comment */ ALTER TABLE public.example ADD /* comment */ COLUMN extra text; -- end",
  ])("admits %s", (sql) => { expect(isExpandOnlyPlatformForward(sql)).toBe(true); });
  it.each([
    ...["TABLE", "SCHEMA", "VIEW", "TYPE"].map((kind) => `DROP ${kind} public.example;`),
    "ALTER TABLE public.example DROP COLUMN extra;", "TRUNCATE public.example;",
    "ALTER TABLE public.example RENAME TO other;", "ALTER TABLE public.example SET SCHEMA other;",
    "ALTER TABLE public.example OWNER TO other;", "dRoP/**/TABLE public.example;",
    'CREATE TABLE public."DO" (id int);', 'CREATE TABLE public."ALTER" (id int);',
    "CREATE TABLE app.example (id int);", 'CREATE TABLE "app".example (id int);',
    "CREATE TABLE public.example (id int) INHERITS (public.commerce_settings);",
    "CREATE TABLE public.example (id int CHECK (id > 0));",
    "CREATE TABLE public.example (id uuid REFERENCES public.commerce_settings(id) ON DELETE SET NULL);",
    "DO $$ BEGIN EXECUTE 'DROP TABLE public.example'; END $$;",
    "CREATE OR REPLACE FUNCTION public.example() RETURNS void AS $$ DROP TABLE public.example; $$ LANGUAGE sql;",
    "INSERT INTO public.example (id) SELECT destructive_function() ON CONFLICT DO NOTHING;",
    "INSERT INTO public.example (id) VALUES (destructive_function()) ON CONFLICT DO NOTHING;",
    "INSERT INTO public.example (id) VALUES (1) ON CONFLICT (id) WHERE destructive_function() DO NOTHING;",
    "INSERT INTO public.example (id) VALUES (1) ON CONFLICT DO UPDATE SET id = 2;",
    "UPDATE public.example SET id = 2;", "ALTER TABLE public.example ALTER COLUMN id TYPE text;",
    "ALTER TABLE public.example ADD COLUMN extra text, DETACH PARTITION child;",
    "ALTER TABLE public.example ADD COLUMN extra text, NO FORCE ROW LEVEL SECURITY;",
    "CREATE TABLE public.example (id int); /* unterminated", "INSERT INTO public.example VALUES ('unterminated);",
    "", "-- comment only",
  ])("refuses %s", (sql) => { expect(isExpandOnlyPlatformForward(sql)).toBe(false); });
});
