// The starter carrier of a release set: the candidate snapshot check before approval and the released carrier artifact.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { env } from "node:process";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { starterResources, starterFailure, prepareCandidateStarterSnapshot, publishedTargetTests, assertCandidateStarterSnapshot, qualificationReceipt, retainStarterCarrier, STARTER_SNAPSHOT_PREPARATION, supportsPairedTests, testStarterPair } from "./exact-set-qualification.mjs";
import { readCatalogues, verifyEnumeratedCatalogue } from "./fresh-store-proof.ts";
import { encodeStarterSnapshot } from "./starter-snapshot.ts";

const CARRIERS = "examples/neutral-store/release-inputs";
const version = "1.5.0", tag = `openlup-core-v${version}`, commit = "c".repeat(40);
const sha256 = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
const ownership = `${JSON.stringify({ owned: ["owned/store.config.ts"], managed: ["lifecycle.mjs", "ownership.json", "server/app.ts", "server/generated.ts"], generated: ["server/generated.ts"] }, null, 2)}\n`;
const managed = { "lifecycle.mjs": "// Managed by OpenLup.\nexport {};\n", "server/app.ts": "// Managed by OpenLup.\nexport const app = 1;\n" };
const snapshotOf = (files: Record<string, string>) => encodeStarterSnapshot({ version, files: { ...files, "ownership.json": ownership } });

/** The fenced snapshot preparation block of the release steps, without its list indentation. */
function documentedPreparation(): string[] | undefined {
  const guide = readFileSync(new URL("../../docs/platform/DEVELOPMENT_AND_RELEASE.md", import.meta.url), "utf8");
  return [...guide.matchAll(/^( *)```sh\n([\s\S]*?)^\1```$/gmu)].map(([, , body]) => body!.split("\n").map((line) => line.trim()).filter(Boolean))
    .find((lines) => lines.some((line) => line.includes("exact-set-qualification.mjs openlup-core-v<version>")));
}

const directories: string[] = [];
afterEach(() => { for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true }); });

function write(base: string, path: string, text: string | Buffer) {
  mkdirSync(dirname(join(base, path)), { recursive: true });
  writeFileSync(join(base, path), text);
}

/** An extracted application, the archived source at the target and the extraction inputs beside it. */
function fixture({ committed, defaultBranch }: { committed?: string; defaultBranch?: string } = {}) {
  const directory = mkdtempSync(join(tmpdir(), "openlup-carrier-qualification-"));
  directories.push(directory);
  const application = join(directory, "application"), source = join(directory, "source"), input = join(directory, "input");
  const branch = join(directory, "default-branch"), output = join(directory, "starter-carrier");
  write(application, "ownership.json", ownership);
  write(application, "owned/store.config.ts", "export default {};\n");
  write(application, "server/generated.ts", "// generated\n");
  for (const [path, text] of Object.entries(managed)) write(application, path, text);
  mkdirSync(join(source, CARRIERS), { recursive: true });
  if (committed !== undefined) write(source, `${CARRIERS}/${tag}/snapshot.json`, committed);
  mkdirSync(join(branch, CARRIERS), { recursive: true });
  if (defaultBranch !== undefined) write(branch, `${CARRIERS}/${tag}/snapshot.json`, defaultBranch);
  const manifest = JSON.stringify({ schemaVersion: 2, commit, packages: [{ name: "@openlup/core", version, integrity: `sha512-${"A".repeat(86)}==` }] });
  const lock = `${JSON.stringify({ name: "store", lockfileVersion: 3, packages: { "": { name: "store" } } }, null, 2)}\n`;
  write(input, "manifest.json", manifest);
  write(input, "package-lock.json", lock);
  return { application, source, input, branch, output, manifest, lock };
}

/** Every refusal names its code, what was observed, the cause, the fix and the recheck. */
function refusal(action: () => unknown): string {
  try { action(); } catch (error) { return (error as Error).message; }
  throw new Error("expected a refusal");
}
const expectActionable = (message: string, code: string) => {
  expect(message.startsWith(`${code}: `)).toBe(true);
  for (const field of ["observed", "cause", "fix", "recheck"]) expect(message).toMatch(new RegExp(`\\n {2}${field}: \\S`, "u"));
};

describe("the candidate starter snapshot check before release approval", () => {
  it("passes when the committed snapshot is the candidate extraction's managed files", () => {
    const { application, source } = fixture({ committed: snapshotOf(managed) });
    expect(() => assertCandidateStarterSnapshot(source, application, version)).not.toThrow();
  });

  it("refuses a target without its committed snapshot, before any tag", () => {
    const { application, source } = fixture();
    const message = refusal(() => assertCandidateStarterSnapshot(source, application, version));
    expectActionable(message, "starter_carrier_snapshot_missing");
    expect(message).toContain(`${CARRIERS}/${tag}/snapshot.json`);
    expect(message).toContain("release preparation pull request");
    expect(message).toContain("recheck: dispatch the set again");
  });

  it("refuses a committed snapshot that a later managed-file change made stale, naming the first difference", () => {
    const { application, source } = fixture({ committed: snapshotOf({ ...managed, "server/app.ts": "// Managed by OpenLup.\nexport const app = 0;\n" }) });
    const message = refusal(() => assertCandidateStarterSnapshot(source, application, version));
    expectActionable(message, "starter_snapshot_differs");
    expect(message).toContain("differs at server/app.ts");
    expect(message).toContain("recheck: dispatch the set again");
  });

  it("keeps a refused run's extraction snapshot beside its receipt, and writes nothing when the snapshot matches", () => {
    const stale = fixture({ committed: snapshotOf({}) });
    const kept = join(dirname(stale.source), "receipt.json.snapshot.json");
    expect(refusal(() => assertCandidateStarterSnapshot(stale.source, stale.application, version, kept))).toContain(`this extraction's snapshot is at ${kept}`);
    expect(readFileSync(kept, "utf8")).toBe(snapshotOf(managed));
    const matching = fixture({ committed: snapshotOf(managed) });
    const unused = join(dirname(matching.source), "receipt.json.snapshot.json");
    assertCandidateStarterSnapshot(matching.source, matching.application, version, unused);
    expect(existsSync(unused)).toBe(false);
  });

  it("gives both refusals the release preparation procedure that the release steps document as their fix", () => {
    const documented = documentedPreparation();
    expect(documented).toEqual(STARTER_SNAPSHOT_PREPARATION);
    for (const committed of [undefined, snapshotOf({})]) {
      const { application, source } = fixture(committed === undefined ? {} : { committed });
      const fix = /\n {2}fix: (.*)\n/u.exec(refusal(() => assertCandidateStarterSnapshot(source, application, version)))?.[1];
      expect(fix).toBe(`in the release preparation pull request, from its committed head, run ${documented!.join("; ")}; then commit the copied snapshot`);
    }
  });

  it("refuses the same content in another encoding and a snapshot of another version", () => {
    const committed = snapshotOf(managed);
    const { application, source } = fixture({ committed: committed.replace(/\n$/u, "") });
    expectActionable(refusal(() => assertCandidateStarterSnapshot(source, application, version)), "starter_snapshot_differs");
    const other = fixture({ committed: committed.replace(`"version": "${version}"`, '"version": "1.4.0"') });
    expect(refusal(() => assertCandidateStarterSnapshot(other.source, other.application, version))).toContain("differs at version");
  });
});

describe("the released starter carrier artifact", () => {
  const receipt = () => qualificationReceipt(tag, commit, { image: "fixture" });

  it("holds the qualified manifest, lock and snapshot under the carrier directory name, equal to the tag's committed snapshot", () => {
    const snapshot = snapshotOf(managed);
    const { application, source, input, branch, output, manifest, lock } = fixture({ committed: snapshot, defaultBranch: "not compared when the tag holds a snapshot" });
    const qualified = receipt();
    retainStarterCarrier(qualified, { application, source, input }, output, branch);
    expect(readdirSync(output)).toEqual([tag]);
    expect(readdirSync(join(output, tag)).sort()).toEqual(["manifest.json", "package-lock.json", "snapshot.json"]);
    expect(readFileSync(join(output, tag, "manifest.json"), "utf8")).toBe(manifest);
    expect(readFileSync(join(output, tag, "package-lock.json"), "utf8")).toBe(lock);
    expect(readFileSync(join(output, tag, "snapshot.json"), "utf8")).toBe(snapshot);
    expect(qualified.starterCarrier).toEqual({ directory: `${CARRIERS}/${tag}`, committedSnapshot: "tag",
      snapshotSha256: sha256(snapshot), manifestSha256: sha256(manifest), lockfileSha256: sha256(lock) });
  });

  it("refuses when the released extraction differs from the snapshot committed at the tag, and writes no artifact", () => {
    const { application, source, input, branch, output } = fixture({ committed: snapshotOf({ ...managed, "lifecycle.mjs": "// edited\n" }) });
    const qualified = receipt();
    const message = refusal(() => retainStarterCarrier(qualified, { application, source, input }, output, branch));
    expectActionable(message, "starter_snapshot_differs");
    expect(message).toContain("differs at lifecycle.mjs");
    expect(message).toContain(`${tag}:${CARRIERS}/${tag}/snapshot.json`);
    expect(existsSync(output)).toBe(false);
    expect(qualified.starterCarrier).toBeUndefined();
  });

  it("records, without enforcing, how a tag that predates its carrier compares with the default branch's backfilled snapshot", () => {
    const snapshot = snapshotOf(managed);
    const backfilled = fixture({ defaultBranch: snapshot });
    const qualified = receipt();
    retainStarterCarrier(qualified, backfilled, backfilled.output, backfilled.branch);
    expect(qualified.starterCarrier).toMatchObject({ committedSnapshot: "default-branch", snapshotSha256: sha256(snapshot) });
    expect(qualified.starterCarrier).not.toHaveProperty("differsAt");
    const stale = fixture({ defaultBranch: snapshotOf({ ...managed, "server/app.ts": "// other\n" }) });
    const recorded = receipt();
    retainStarterCarrier(recorded, stale, stale.output, stale.branch);
    expect(recorded.starterCarrier).toMatchObject({ committedSnapshot: "default-branch", differsAt: "server/app.ts" });
  });

  it("records a historical tag with no committed snapshot anywhere instead of refusing it", () => {
    const { application, source, input, branch, output } = fixture();
    const qualified = receipt();
    retainStarterCarrier(qualified, { application, source, input }, output, branch);
    expect(qualified.starterCarrier).toMatchObject({ committedSnapshot: "none", snapshotSha256: sha256(snapshotOf(managed)) });
    expect(readFileSync(join(output, tag, "snapshot.json"), "utf8")).toBe(snapshotOf(managed));
  });
});

describe("the recipe catalogues of the fresh store proof", () => {
  it("refuses a missing catalogue and says what to set", () => {
    const { application } = fixture();
    expect(() => readCatalogues({})).toThrow(/^OPENLUP_RECIPES_TS is not set\. Set it to a checkout of https:\/\/github\.com\/openlup\/recipes at the commit that \.github\/workflows\/published-tree-ci\.yml pins/u);
    expect(() => readCatalogues({ OPENLUP_RECIPES_TS: application })).toThrow(`OPENLUP_RECIPES_TS names ${application}, which has no index.json`);
    write(application, "index.json", "{}\n");
    expect(() => readCatalogues({ OPENLUP_RECIPES_TS: application })).toThrow("OPENLUP_RECIPES_JS is not set");
    expect(readCatalogues({ OPENLUP_RECIPES_TS: application, OPENLUP_RECIPES_JS: application })).toEqual({ ts: application, js: application });
  });

  function writeMiniCatalogue(recipes: readonly { id: string; range: string; entryCode: string }[]) {
    const dir = mkdtempSync(join(tmpdir(), "openlup-mini-catalogue-"));
    directories.push(dir);
    const appDir = mkdtempSync(join(tmpdir(), "openlup-mini-app-"));
    directories.push(appDir);
    mkdirSync(join(appDir, "node_modules"), { recursive: true });
    const indexRecipes = recipes.map(({ id, range, entryCode }) => {
      const manifest = {
        id,
        openlupPlatformRange: range,
        testedAgainstPlatformVersion: "1.17.0",
        files: { serverEntry: "server/index.ts", allFiles: ["recipe.json", "server/index.ts"] },
      };
      write(dir, `${id}/recipe.json`, `${JSON.stringify(manifest, null, 2)}\n`);
      write(dir, `${id}/server/index.ts`, entryCode);
      return {
        id,
        manifestPath: `${id}/recipe.json`,
        openlupPlatformRange: range,
        testedAgainstPlatformVersion: "1.17.0",
        contractImports: ["@openlup/platform/shipping"],
      };
    });
    write(dir, "index.json", `${JSON.stringify({ schemaVersion: 1, recipes: indexRecipes }, null, 2)}\n`);
    const run = (command: string, args: string[], cwd = appDir) =>
      execFileSync(command, args, { cwd, encoding: "utf8" });
    return { dir, appDir, run };
  }

  it("verifies every enumerated recipe in a catalogue and loads all server entries in plain Node", () => {
    const { dir, appDir, run } = writeMiniCatalogue([
      { id: "shipping/alpha", range: "^1.17.0", entryCode: "export const alpha = 1;\n" },
      { id: "payments/beta", range: "^1.17.0", entryCode: "export const beta = 2;\n" },
    ]);
    expect(verifyEnumeratedCatalogue(dir, appDir, run)).toEqual({
      count: 2,
      ids: ["payments/beta", "shipping/alpha"],
      ranges: { "^1.17.0": 2 },
    });
  });

  it("refuses unindexed recipes, range drift, missing files, and broken native Node imports", () => {
    const { dir, appDir, run } = writeMiniCatalogue([
      { id: "shipping/alpha", range: "^1.17.0", entryCode: "export const alpha = 1;\n" },
    ]);
    write(dir, "tax/unlisted/recipe.json", "{}\n");
    expect(() => verifyEnumeratedCatalogue(dir, appDir, run)).toThrow("Catalogue index.json does not match on-disk recipes");
    rmSync(join(dir, "tax"), { recursive: true, force: true });

    const indexPath = join(dir, "index.json");
    const origIndex = readFileSync(indexPath, "utf8");
    write(dir, "index.json", origIndex.replace('"^1.17.0"', '"^1.18.0"'));
    expect(() => verifyEnumeratedCatalogue(dir, appDir, run)).toThrow("openlupPlatformRange drift");
    write(dir, "index.json", origIndex);

    rmSync(join(dir, "shipping/alpha/server/index.ts"));
    expect(() => verifyEnumeratedCatalogue(dir, appDir, run)).toThrow("Missing declared file shipping/alpha/server/index.ts");

    const broken = writeMiniCatalogue([
      { id: "shipping/broken", range: "^1.17.0", entryCode: "import './missing.js';\n" },
    ]);
    expect(() => verifyEnumeratedCatalogue(broken.dir, broken.appDir, broken.run)).toThrow("ERR_MODULE_NOT_FOUND");
  });
});

describe("bounded starter pair", () => {
  function pair() {
    const dir = mkdtempSync(join(tmpdir(), "starter-pair-"));
    directories.push(dir);
    const apps = ["previous", "fresh"].map(role => join(dir, role));
    for (const app of apps) {
      write(app, "package.json", JSON.stringify({ private: true, scripts: { test: "node client-unit.mjs test" } }));
      write(app, "client-unit.mjs", readFileSync("examples/neutral-store/client-unit.mjs"));
    }
    return { dir, apps };
  }

  it("falls back for a small runner or a different test launcher", () => {
    const { apps } = pair();
    const trial = { parallelStarterTests: true };
    expect(supportsPairedTests(apps, {}, 16)).toBe(false);
    expect(supportsPairedTests(apps, trial, 15)).toBe(false);
    expect(supportsPairedTests(apps, trial, 16)).toBe(true);
    for (const app of apps) write(app, "client-unit.mjs", "export default 'test-concurrency';");
    expect(supportsPairedTests(apps, trial, 16)).toBe(false);
  });

  it.each(["previous", "fresh", "neither", "empty"])("joins both npm children before reporting a refusal from %s", async failure => {
    const { dir, apps } = pair();
    const checks: { command: string[]; result: string }[] = [];
    for (const role of ["previous", "fresh"]) {
      // A refused child exits immediately. The other must finish before the parent cleans up.
      write(join(dir, role), "client-unit.mjs", role === failure ? "process.exit(2);" :
        failure === "empty" && role === "fresh" ? "console.log('ℹ pass 0');" :
        `import { writeFileSync } from 'node:fs';
         import { env } from 'node:process';
         for await (const chunk of process.stdin) throw Error("unexpected input " + chunk.length);
         setTimeout(() => { writeFileSync('done', env.npm_config_cache); console.log('ℹ pass 1'); }, 250);`);
    }
    const result = testStarterPair(apps, { ...env, npm_config_update_notifier: "false" }, dir, checks);
    if (failure === "neither") await result;
    else await expect(result).rejects.toThrow("Starter pair test failed");
    expect(checks).toHaveLength(2);
    for (const [index, role] of ["previous", "fresh"].entries()) {
      const failed = role === failure || (failure === "empty" && role === "fresh");
      expect(checks[index]).toEqual({ command: ["npm", "test", "--", "--test-concurrency=4", "--test-reporter=spec"], result: failed ? "FAIL" : "PASS" });
      if (!failed) expect(readFileSync(join(dir, role, "done"), "utf8")).toBe(join(dir, role + "-test-cache"));
    }
  });
});

describe("published target test reuse", () => {
  function target() {
    const app = mkdtempSync(join(tmpdir(), "released-target-"));
    directories.push(app);
    write(app, ".gitignore", "node_modules/\n");
    write(app, "package-lock.json", "{}");
    write(app, "node_modules/module/index.js", "export {};");
    const git = (...args: string[]) => execFileSync("git", args, { cwd: app, stdio: "pipe" });
    git("init", "--initial-branch=main");
    git("add", ".");
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@localhost", "-c", "commit.gpgsign=false", "commit", "-m", "extraction");
    const receipt = {
      ...qualificationReceipt(tag, commit),
      extraction: { mode: "released", sourceRevision: commit, contentSha256: sha256("tree"), lockfileSha256: sha256("{}") },
      packages: [{ integrity: "integrity", verificationSource: "audit", provenanceSha256: sha256("bundle") }],
    };
    return { app, receipt, profile: { PATH: env.PATH, npm_config_cache: join(app, "../cache-" + directories.length) } };
  }

  it("uses a successful proof once across independent clean installs", () => {
    const a = target(), b = target(), proof = publishedTargetTests(() => []);
    let runs = 0;
    const run = () => { runs++; };
    proof.published(a.receipt, a.app, a.profile, run);
    proof.fresh(b.receipt, b.app, b.profile, run);
    expect(b.receipt).toHaveProperty("npmTestSource", "published");
    expect(runs).toBe(1);
    proof.fresh(b.receipt, b.app, b.profile, run);
    expect(runs).toBe(2);
  });

  it.each(["lock", "environment", "postgres", "installed", "dirty", "provenance", "candidate", "images", "failure"])("runs again for %s", (change) => {
    const images: string[] = [];
    const { app, receipt, profile } = target(), proof = publishedTargetTests(() => images);
    const publish = () => proof.published(receipt, app, profile, () => {
      if (change === "failure") throw new Error("failed test");
    });
    if (change === "failure") expect(publish).toThrow("failed test");
    else publish();
    if (change === "lock") write(app, "package-lock.json", "{ }");
    if (change === "environment") Object.assign(profile, { NODE_ENV: "production" });
    if (change === "postgres") Object.assign(profile, { OPENLUP_QUALIFICATION_DATABASE_URL: "fixture" });
    if (change === "installed") write(app, "node_modules/module/index.js", "changed");
    if (change === "images") images.push("postgres");
    if (change === "dirty") write(app, "extra", "untracked");
    if (change === "provenance") receipt.packages[0]!.provenanceSha256 = sha256("different");
    if (change === "candidate") receipt.extraction.mode = "candidate";
    let ran = false;
    proof.fresh(receipt, app, profile, () => { ran = true; });
    expect(ran).toBe(true);
    expect(receipt).not.toHaveProperty("npmTestSource");
  });

  it("reuses published test, typecheck, and dev-loop while keeping fresh build and lock verification", () => {
    const a = target(), b = target(), proof = publishedTargetTests(() => []);
    const calls: string[] = [];
    const actions = (label: string) => ({
      test: () => { calls.push(`${label}:test`); },
      finish: ({ skipTypecheckAndDevLoop = false } = {}) => {
        if (!skipTypecheckAndDevLoop) calls.push(`${label}:typecheck`);
        calls.push(`${label}:build`);
        if (!skipTypecheckAndDevLoop) calls.push(`${label}:dev-loop`);
        calls.push(`${label}:lock`);
      },
    });
    proof.published(a.receipt, a.app, a.profile, actions("published"));
    proof.fresh(b.receipt, b.app, b.profile, actions("fresh"));
    expect(calls).toEqual([
      "published:test", "published:typecheck", "published:build", "published:dev-loop", "published:lock",
      "fresh:build", "fresh:lock",
    ]);
    expect(b.receipt).toHaveProperty("npmTestSource", "published");
    expect(b.receipt).toHaveProperty("reusedPublishedChecks", ["test", "typecheck", "dev-loop"]);
  });

  it.each(["test", "typecheck", "build", "dev-loop"])("runs full fresh checks when published fails during %s", (failingStep) => {
    const a = target(), b = target(), proof = publishedTargetTests(() => []);
    const calls: string[] = [];
    expect(() => proof.published(a.receipt, a.app, a.profile, {
      test: () => { if (failingStep === "test") throw new Error("test failed"); },
      finish: () => {
        if (failingStep === "typecheck") throw new Error("typecheck failed");
        if (failingStep === "build") throw new Error("build failed");
        if (failingStep === "dev-loop") throw new Error("dev-loop failed");
      },
    })).toThrow(`${failingStep} failed`);
    proof.fresh(b.receipt, b.app, b.profile, {
      test: () => { calls.push("fresh:test"); },
      finish: ({ skipTypecheckAndDevLoop = false } = {}) => {
        expect(skipTypecheckAndDevLoop).toBe(false);
        calls.push("fresh:finish");
      },
    });
    expect(calls).toEqual(["fresh:test", "fresh:finish"]);
    expect(b.receipt).not.toHaveProperty("npmTestSource");
    expect(b.receipt).not.toHaveProperty("reusedPublishedChecks");
  });

  it("loads schema and image canary runners without checkout dependencies", () => {
    const result = execFileSync(process.execPath, [
      "--input-type=module",
      "-e",
      `
      import { registerHooks } from "node:module";
      registerHooks({
        resolve(specifier, context, next) {
          if (!["node:", "file:", ".", "/"].some((prefix) => specifier.startsWith(prefix))) {
            throw new Error("unexpected bare dependency: " + specifier);
          }
          return next(specifier, context);
        },
      });
      const { default: assert } = await import("node:assert/strict");
      const { runStarterImageCanary } = await import("./scripts/starter-browser-ci.mjs");
      const calls = [];
      await assert.rejects(runStarterImageCanary("app", "archive", "wrong-digest", {}, {
        command(file, args) { calls.push([file, ...args]); return "{}"; },
      }), { message: "starter_canary_archive_mismatch" });
      assert.deepEqual(calls, [["skopeo", "inspect", "--raw", "oci-archive:archive"]]);
      const { runReleasedPair } = await import("./scripts/packages/released-pair-schema-upgrade.mjs");
      let message = "";
      try {
        await runReleasedPair({ mode: "released-pair", from: {}, to: {}, database: {} });
      } catch (error) {
        message = error.message;
      }
      if (message !== "released_pair_requires_both_applications_and_identities") {
        throw new Error("unexpected refusal: " + message);
      }
      `,
    ], { encoding: "utf8" });
    expect(result).toBe("");
  });
});

describe("lockfile-free candidate snapshot preparation", () => {
  it("extracts via --mode snapshot with candidateSourcePaths and invokes zero npm commands", () => {
    const dir = mkdtempSync(join(tmpdir(), "candidate-snapshot-helper-"));
    directories.push(dir);
    const scratch = join(dir, "scratch"), manifestDir = join(dir, "packs"), manifestPath = join(manifestDir, "packages-manifest.json");
    mkdirSync(scratch, { recursive: true });
    mkdirSync(manifestDir, { recursive: true });
    const configText = readFileSync("config/openlup-packages.json", "utf8");
    const pkgConfig = JSON.parse(configText) as { packages: Array<{ name: string; directory: string; publish: boolean }> };
    const publishable = pkgConfig.packages.filter((p) => p.publish);
    const packages = publishable.map(({ name, directory }) => {
      const pkgJson = JSON.parse(readFileSync(join(directory, "package.json"), "utf8")) as { version: string };
      const filename = `${name.slice(1).replace("/", "-")}.tgz`;
      const bytes = Buffer.from(name);
      writeFileSync(join(manifestDir, filename), bytes);
      return {
        name,
        version: pkgJson.version,
        filename,
        sha256: sha256(bytes),
        integrity: "sha512-" + createHash("sha512").update(bytes).digest("base64"),
      };
    });
    const setVersion = packages[0]!.version;
    const expectedCommit = "e".repeat(40);
    writeFileSync(manifestPath, JSON.stringify({ schemaVersion: 2, commit: expectedCommit, packages }));

    const invocations: string[] = [];
    const run = (command: string, args: string[]) => {
      invocations.push(command);
      expect(command).not.toBe("npm");
      if (command === "git" && args[0] === "rev-parse") return expectedCommit;
      if (command === "git" && args[0] === "archive") {
        expect(args.slice(-3)).toEqual(["config/openlup-packages.json", "packages/*/package.json", "examples/neutral-store"]);
        return "";
      }
      if (command === "tar") {
        const sourceDir = args.at(-1)!;
        write(sourceDir, "config/openlup-packages.json", configText);
        for (const entry of publishable) {
          write(sourceDir, `${entry.directory}/package.json`, JSON.stringify({ name: entry.name, version: setVersion }));
        }
        write(sourceDir, "examples/neutral-store/package.json", JSON.stringify({ name: "starter", version: "0.0.0", private: true, dependencies: { "@openlup/core": "0.0.0" } }));
        const parsedOwnership = JSON.parse(ownership) as { owned: string[]; managed: string[]; generated: string[] };
        write(sourceDir, "examples/neutral-store/ownership.json", JSON.stringify({
          ...parsedOwnership,
          managed: [...parsedOwnership.managed, ".gitignore"],
          sourceOnly: [],
        }));
        write(sourceDir, "examples/neutral-store/starter-release.json", JSON.stringify({ kind: "local", setVersion, sourceRevision: expectedCommit }));
        write(sourceDir, "examples/neutral-store/.gitignore", "node_modules/\npackage-lock.json\n");
        write(sourceDir, "examples/neutral-store/owned/store.config.ts", "export default {};\n");
        write(sourceDir, "examples/neutral-store/lifecycle.mjs", "// existing\n");
        write(sourceDir, "examples/neutral-store/server/app.ts", "export const app = 1;\n");
        write(sourceDir, "examples/neutral-store/server/generated.ts", "// generated\n");
        return "";
      }
      if (command === process.execPath) {
        expect(args).toContain("--mode");
        expect(args[args.indexOf("--mode") + 1]).toBe("snapshot");
        expect(args).not.toContain("--lockfile");
        return execFileSync(command, args, { encoding: "utf8" });
      }
      throw new Error(`unexpected command: ${command}`);
    };

    const receipt = qualificationReceipt(`openlup-core-v${setVersion}`, expectedCommit);
    const prepared = prepareCandidateStarterSnapshot(receipt, scratch, run, manifestPath);
    expect(invocations).toEqual(["git", "git", "tar", process.execPath]);
    expect(existsSync(join(prepared.application, "package-lock.json"))).toBe(false);
    expect(readFileSync(join(prepared.application, ".gitignore"), "utf8")).not.toContain("package-lock.json");
    expect(receipt.extraction).toMatchObject({ mode: "snapshot", setVersion, sourceRevision: expectedCommit });
  });
});

it("keeps unavailable cgroup counters distinct from zero and never prints child output", () => {
  const files: Record<string, string> = { "cpu.stat": "usage_usec 13\nthrottled_usec 0\n", "io.stat": "1:0 rbytes=3 wbytes=5\n1:1 rbytes=4 wbytes=0" };
  expect(starterResources((name: string) => {
    if (!(name in files)) throw new Error("unavailable");
    return files[name]!;
  })).toEqual({ cpuUs: 13, throttledUs: 0, peakBytes: null, readBytes: 7, writtenBytes: 5 });
  expect(starterFailure({ status: 1, stdout: "private\ntest at /private/a.test.ts:2:1\nother" }))
    .toEqual({ status: 1, signal: null, timeout: false, line: 2, fileId: sha256("a.test.ts") });
  expect(starterFailure({ code: "ETIMEDOUT", signal: "SIGTERM" }))
    .toEqual({ status: null, signal: "SIGTERM", timeout: true, line: null, fileId: null });
});
