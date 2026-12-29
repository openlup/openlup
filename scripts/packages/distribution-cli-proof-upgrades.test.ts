import { afterAll, afterEach, expect, it } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { env } from "node:process";
import ts from "typescript";
import { resolveNpmCli } from "../local-toolchain.mjs";
import { provesPublishedDevLoop } from "./exact-set-qualification.mjs";
import { captureBriefUpgrade } from "./distribution-cli-proof/catalogue-upgrade.ts";
import { targetRenewalEnablementEntry } from "./distribution-cli-proof/starter-reconcile.ts";
import { reminderInstallationTest, starterDisplayFiles, starterLifecycle, starterSettingsHost } from "./distribution-cli-proof.ts";

const directories: string[] = [];
afterEach(() => { for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true }); });
function fixture(ownedDirectory?: string) {
  const directory = ownedDirectory ?? realpathSync(mkdtempSync(join(tmpdir(), "upgrade-pair-unit-")));
  if (ownedDirectory === undefined) directories.push(directory);
  const write = (path: string, content: unknown) => { mkdirSync(dirname(join(directory, path)), { recursive: true }); writeFileSync(join(directory, path), typeof content === "string" ? content : JSON.stringify(content)); };
  write("ownership.json", { managed: ["z.ts", "generated.json", "package.json"], owned: ["owned.ts"], generated: ["generated.json"] });
  write("z.ts", "previous bytes"); write("owned.ts", "local bytes");
  write("package.json", { dependencies: { "@openlup/core": "0.40.0" } });
  write("node_modules/@openlup/core/package.json", { version: "0.40.0" });
  return { directory, write };
}

function copyQualificationSource(source: string) {
  const repository = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
  cpSync(join(repository, "scripts"), join(source, "scripts"), { recursive: true });
  for (const path of ["config/ci-images.json", "examples/neutral-store/test/catalogue-upgrade-fixture.ts"]) {
    mkdirSync(dirname(join(source, path)), { recursive: true });
    cpSync(join(repository, path), join(source, path));
  }
}

type CandidatePackSeed = {
  root: string;
  source: string;
  packs: string;
  npmCli: string;
  npmVersion: string;
  packages: { name: string; version: string; filename: string; integrity: string; sha256: string }[];
};
const version = "999999.0.0";
const names = ["core", "outbox", "platform"];
let candidateSeed: CandidatePackSeed | undefined;
afterAll(() => { if (candidateSeed) rmSync(candidateSeed.root, { recursive: true, force: true }); });
function sharedCandidateSeed(): CandidatePackSeed {
  if (candidateSeed) return candidateSeed;
  const root = realpathSync(mkdtempSync(join(tmpdir(), "upgrade-pair-seed-")));
  try {
    const source = join(root, "source"), packs = join(root, "packs");
    const run = (command: string, args: string[], cwd = source) => execFileSync(command, args, { cwd, encoding: "utf8", stdio: "pipe" });
    copyQualificationSource(source);
    mkdirSync(packs);
    const npmCli = resolveNpmCli();
    const npmVersion = run(process.execPath, [npmCli, "--version"]).trim();
    const packages = names.map(name => {
      const path = join(root, "package-" + name); cpSync(resolve("packages", name), path, { recursive: true, filter: path => !path.split("/").includes("node_modules") });
      const metadata = JSON.parse(readFileSync(join(path, "package.json"), "utf8")); metadata.version = version;
      for (const section of ["dependencies", "peerDependencies"]) for (const key of Object.keys(metadata[section] ?? {})) if (key.startsWith("@openlup/")) metadata[section][key] = version;
      writeFileSync(join(path, "package.json"), JSON.stringify(metadata));
      mkdirSync(join(source, "packages", name), { recursive: true });
      writeFileSync(join(source, "packages", name, "package.json"), JSON.stringify(metadata));
      const [pack] = JSON.parse(run("npm", ["pack", "--json", "--ignore-scripts", "--pack-destination", packs], path)), bytes = readFileSync(join(packs, pack.filename));
      return { name: metadata.name, version, filename: pack.filename, integrity: pack.integrity, sha256: createHash("sha256").update(bytes).digest("hex") };
    });
    candidateSeed = { root, source, packs, npmCli, npmVersion, packages };
    return candidateSeed;
  } catch (error) {
    rmSync(root, { recursive: true, force: true });
    throw error;
  }
}
it.each([
  ["1.1.0", "darwin", false], ["1.9.0", "darwin", false], ["1.10.0", "darwin", true], ["2.0.0", "darwin", true], ["1.1.0", "linux", true],
] as const)("skips only the published dev loop that misses edits on macOS: %s on %s", (release, platform, proven) => {
  expect(provesPublishedDevLoop(release, platform)).toBe(proven);
});
it.each([false, true])("runs retained unpublished candidates and detects a newly required owned file: %s", async missing => {
  const root = mkdtempSync(join(tmpdir(), "upgrade-pair-unit-"));
  const failures: unknown[] = [];
  try {
    const seed = sharedCandidateSeed();
    const { directory, write } = fixture(realpathSync(root)), source = join(directory, "source"), packs = join(directory, "packs");
    const run = (command: string, args: string[], cwd = source) => execFileSync(command, args, { cwd, encoding: "utf8", stdio: "pipe" });
    cpSync(seed.source, source, { recursive: true });
    cpSync(seed.packs, packs, { recursive: true });
    const { npmCli, packages } = seed;
    write("source/.nvmrc", process.versions.node + "\n");
    write("source/package.json", { type: "module", packageManager: "npm@" + seed.npmVersion });
    write("source/examples/neutral-store/extract.mjs", readFileSync(resolve("examples/neutral-store/extract.mjs"), "utf8"));
    const dependencies = Object.fromEntries(names.map(name => ["@openlup/" + name, version]));
    write("source/config/openlup-packages.json", { schemaVersion: 2, packages: names.map(name => ({ name: "@openlup/" + name, directory: "packages/" + name, publish: true })), unreleased: [] });
    const required = missing ? "new.mjs" : "fragments.ts", starter = "source/examples/neutral-store/";
    const starterKeys = JSON.parse(readFileSync(new URL("./fixtures/starter-settings.main.json", import.meta.url), "utf8"))
      .settings.map(({ key }: { key: string }) => key);
    const renewalEntry = targetRenewalEnablementEntry(
      readFileSync(resolve("examples/neutral-store", starterSettingsHost), "utf8"), "renewal.enabled",
    );
    const files = {
      "owned/store.config.ts": "export default '#3d6657';",
      "owned/fragments.ts": "export default 'offer-intro';",
      "owned/new.mjs": "export default true;",
      "AGENTS.md": "# App guide\n\n## Change a business setting\n\nRun the settings script.\n",
      [starterSettingsHost]: `import { z } from "zod";
    export function createSettingsBindings() {
      const config = { renewal: { enabled: false } };
      return { file: { configuration: "sample", validate() {}, entries: {
${renewalEntry}        ...Object.fromEntries(${JSON.stringify(starterKeys)}.map(key => [key, {
          value: 1, location: { file: "owned/store.config.ts", symbol: key },
          descriptor: { domain: "shipping", goal: "Free shipping", schema: z.number(),
            effect: { appliesTo: "Estimates", impact: "money", frozenOn: [] } },
        }])),
        inventory_renewal_protection: { value: { revision: "sample", renewalProtectionDays: 14 },
          location: { file: "owned/store.config.ts", symbol: "inventory.renewalProtection" } },
      } } };
    }`,
      "test/candidate.test.mjs": `import {readFileSync} from 'node:fs'; readFileSync(new URL('../owned/${required}', import.meta.url));`,
      [reminderInstallationTest]: "import 'node:test';",
      // The fixture exercises managed-file reconciliation. The real starter cases exercise the lifecycle commands.
      [starterLifecycle]: "// Managed by OpenLup.\nexport {};\n",
      ...Object.fromEntries(starterDisplayFiles.map(path => [path, readFileSync(resolve("examples/neutral-store", path), "utf8")])),
      "browser/dev-loop.proof.ts": "import 'node:assert/strict';",
      ".gitignore": "node_modules/\npackage-lock.json\n",
    };
    for (const [path, bytes] of Object.entries(files)) write(starter + path, bytes);
    const ownership = { owned: Object.keys(files).filter(path => path.startsWith("owned/") || path === "AGENTS.md"), managed: ["ownership.json", "package.json", ...Object.keys(files).filter(path => !path.startsWith("owned/") && path !== "AGENTS.md")], generated: [], sourceOnly: [] };
    write(starter + "ownership.json", ownership); write(starter + "starter-release.json", {});
    write(starter + "package.json", { name: "candidate-fixture", version: "0.0.0", private: true, type: "module",
      dependencies: { ...dependencies, zod: "4.6.6" }, devDependencies: { typescript: ts.version },
      scripts: { settings: "openlup settings --app ./owned/settings-host.ts", test: "node --experimental-strip-types --test test/candidate.test.mjs", typecheck: `node --check owned/${required}`, build: "node --version" } });
    run("git", ["init", "--initial-branch=main"]); run("git", ["add", "."]);
    run("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@localhost", "-c", "commit.gpgsign=false", "commit", "-m", "Candidate fixture"]);
    run("git", ["remote", "add", "origin", "https://github.com/openlup/openlup.git"]);
    let commit = run("git", ["rev-parse", "HEAD"]).trim();
    const manifest = join(packs, "packages-manifest.json"), receipt = join(directory, "receipt.json");
    writeFileSync(manifest, JSON.stringify({ schemaVersion: 2, commit, packages }));
    write("deny.mjs", `import http from 'node:http'; import https from 'node:https'; import {existsSync,readFileSync,appendFileSync} from 'node:fs'; const p=existsSync('package.json')?JSON.parse(readFileSync('package.json')):{}; if (Object.values(p.dependencies??{}).some(v=>String(v).includes('${version}'))) for (const m of [http,https]) {const request=m.request; m.request=(...args)=>{const url=String(args[0]?.href??args[0]?.path??args[0]); if(decodeURIComponent(url).includes('@openlup/')) {appendFileSync(${JSON.stringify(join(directory, "denied"))},url); throw Error('candidate registry request denied');} return request.apply(m,args);};}`);
    write("bin/npm", `#!/bin/sh\nif [ "$1" = view ]; then printf '%s\\n' '["1.1.0"]'; exit 0; fi\nexec "${process.execPath}" --import "${join(directory, "deny.mjs")}" "${npmCli}" "$@"\n`); chmodSync(join(directory, "bin/npm"), 0o755);
    // The documented release preparation commands after packing, with this fixture's packs, receipt, version and commit.
    const guide = readFileSync(resolve("docs/platform/DEVELOPMENT_AND_RELEASE.md"), "utf8");
    const preparation = [...guide.matchAll(/^( *)```sh\n([\s\S]*?)^\1```$/gmu)].map(([, , body]) => body!.split("\n").map(line => line.trim()).filter(Boolean))
      .find(lines => lines.some(line => line.includes("exact-set-qualification.mjs openlup-core-v<version>")));
    // Proof boundary: lines 2-4 and snapshot equality are proven from a hand-built packs manifest. Line 1 is checked here only as text, to detect documentation drift. Its handoff to line 2 is proven at unit level in set-release.test.ts, where packages:check --cold writes the manifest over fixture packages and readCurrentPackManifest admits it unchanged; the full cold build of every package is not run by either witness.
    expect(preparation?.[0]).toMatch(/^npm run packages:check -- --cold --out <packs> --release-set <version>$/u);
    const documented = () => preparation!.slice(1).map(line => line.replaceAll("<packs>", packs).replaceAll("<receipt>", receipt).replaceAll("<version>", version).replaceAll("<commit>", commit));
    const options = { cwd: source, env: { ...env, PATH: join(directory, "bin") + ":" + env.PATH }, encoding: "utf8", timeout: 180_000 } as const;
    const qualify = () => spawnSync(process.execPath, documented()[0]!.split(" ").slice(1), options);
    // Without its committed snapshot the target refuses before any upgrade proof; the refused run keeps the extraction's snapshot.
    const unsnapshotted = qualify();
    expect(unsnapshotted.status, unsnapshotted.stderr).toBe(1);
    expect(unsnapshotted.stderr).toContain(`starter_carrier_snapshot_missing: examples/neutral-store/release-inputs/openlup-core-v${version}/snapshot.json`);
    expect(JSON.parse(readFileSync(receipt, "utf8")).upgrade.phases).toEqual([]);
    for (const line of documented().slice(1)) run("sh", ["-c", line]);
    expect(readFileSync(join(source, `examples/neutral-store/release-inputs/openlup-core-v${version}/snapshot.json`), "utf8")).toBe(readFileSync(receipt + ".snapshot.json", "utf8"));
    rmSync(receipt); rmSync(receipt + ".snapshot.json");
    run("git", ["add", "."]);
    run("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@localhost", "-c", "commit.gpgsign=false", "commit", "-m", "Candidate snapshot"]);
    commit = run("git", ["rev-parse", "HEAD"]).trim();
    writeFileSync(manifest, JSON.stringify({ schemaVersion: 2, commit, packages }));
    const qualificationStarted = performance.now();
    const result = qualify();
    process.stdout.write(`Retained candidate ${missing} qualification child ${Math.round(performance.now() - qualificationStarted)} ms\n`);
    expect(existsSync(receipt), result.stderr).toBe(true); const evidence = JSON.parse(readFileSync(receipt, "utf8"));
    // Every early failure also exits 1, so name the failed command and require the expected refusal before reading the evidence.
    const failed = evidence.upgrade.checks.filter((check: { result: string }) => check.result !== "PASS").map(({ command }: { command: string[] }) => command.join(" "));
    const diagnosis = `Qualification child exit ${result.status ?? result.signal ?? result.error?.message}; failed command: ${failed.join(", ") || "none"}\n${result.stderr.slice(-8_000)}`;
    expect(failed, diagnosis).toEqual(missing ? ["npm test"] : []);
    if (missing) expect(result.stderr, diagnosis).toMatch(/ENOENT[^\n]*owned\/new\.mjs/u);
    expect(result.status, diagnosis).toBe(missing ? 1 : 0);
    expect(evidence).toMatchObject({ mode: "candidate", verificationSource: "candidate, local digest-verified", result: missing ? "FAIL" : "PASS", upgrade: { result: missing ? "FAIL" : "PASS" } });
    // Timing stays diagnostic even when the upgraded application's test refuses.
    expect(result.stdout.match(/^Starter timing (previous|fresh|upgraded) test 1 \d+ ms$/gmu)?.map(line => line.split(" ")[2]))
      .toEqual(["previous", "fresh", "upgraded"]);
    expect(result.stdout).toMatch(/^Starter timing total \d+ ms, outside timed calls \d+ ms$/mu);
    expect(evidence.upgrade.checks.every((check: object) => Object.keys(check).sort().join() === "command,result")).toBe(true);
    // Previous release, candidate, then (unless refused first) the upgraded application.
    const devLoops = evidence.upgrade.checks.filter(({ command }: { command: string[] }) => command.at(-1) === "browser/dev-loop.proof.ts");
    expect(devLoops).toHaveLength((missing ? 1 : 2) + (process.platform === "darwin" ? 0 : 1));
    const smokes = evidence.upgrade.checks.filter(({ command }: { command: string[] }) =>
      command[0]?.endsWith("/node_modules/.bin/openlup") && command.includes("check") && command[1] === "settings");
    expect(smokes.map(({ result }: { result: string }) => result)).toEqual(["PASS", "PASS"]);
    expect(evidence.upgrade.managedConflict).toEqual({ path: "test/candidate.test.mjs", action: "create" });
    expect(evidence.upgrade.phases).toHaveLength((missing ? 12 : 14) + starterDisplayFiles.length);
    expect(evidence.upgrade.phases).toContainEqual({ name: "renewal-enabled-settings-reconciliation", result: "PASS" });
    if (!missing) expect(evidence.upgrade.phases).toContainEqual({ name: "installed-renewal-enable-setting", result: "PASS" });
    expect(evidence.upgrade.phases).toContainEqual({ name: "owned-client-boundary-reconciliation", result: "PASS" });
    expect(evidence.upgrade.phases).toContainEqual({ name: "reminder-test-reconciliation", result: "PASS" });
    expect(evidence.upgrade.phases).toContainEqual({ name: "lifecycle-reconciliation", result: "PASS" });
    expect(evidence.upgrade.phases).toContainEqual({ name: "settings-host-reconciliation", result: "PASS" });
    const phases = evidence.upgrade.phases.map(({ name }: { name: string }) => name);
    expect(phases).not.toContain("checkout-host-reconciliation");
    expect(phases).not.toContain("checkout-attempt-effect-reconciliation");
    expect(phases).not.toContain("checkout-attempt-copy-reconciliation");
    for (const path of starterDisplayFiles)
      expect(evidence.upgrade.phases).toContainEqual({ name: `display-reconciliation:${path}`, result: "PASS" });
    expect(evidence.upgrade.phases.filter((phase: { result: string }) => phase.result !== "PASS")).toEqual([]);
    if (!missing) for (const mode of ["candidate", "released"]) {
      const path = receipt + ".applications/1/input/package-lock.json", lock = JSON.parse(readFileSync(path, "utf8")); cpSync(join(packs, packages[0]!.filename), join(directory, "foreign.tgz"));
      lock.packages["node_modules/@openlup/core"].resolved = "file:" + (mode === "candidate" ? join(directory, "foreign.tgz") : join(packs, packages[0]!.filename)); writeFileSync(path, JSON.stringify(lock));
      const refused = spawnSync(process.execPath, [resolve("examples/neutral-store/extract.mjs"), join(directory, mode), "--source", receipt + ".applications/1/source/examples/neutral-store", "--mode", mode, "--set-version", version, "--source-revision", commit, "--manifest", manifest, "--lockfile", path], { encoding: "utf8" });
      expect(refused.status).toBe(1); expect(refused.stderr).toContain("starter_release_lock_non_registry: @openlup/core");
    }
    if (missing) expect(evidence.upgrade.checks.at(-1)).toMatchObject({ command: ["npm", "test"], result: "FAIL" });
  } catch (error) {
    failures.push(error);
  } finally {
    const deletionStarted = performance.now();
    try {
      await rm(root, { recursive: true, force: true });
    } catch (error) {
      failures.push(new Error("Retained candidate fixture deletion failed", { cause: error }));
    }
    process.stdout.write(`Retained candidate ${missing} fixture deletion ${Math.round(performance.now() - deletionStarted)} ms\n`);
  }
  if (failures.length === 2) throw new AggregateError(failures, "Retained candidate proof and fixture deletion failed");
  if (failures.length === 1) throw failures[0];
}, 180_000);

it.each(["1.24.0", "1.24.0-candidate.012345abcdef"])("reconciles brief defaults for %s without losing store edits", version => {
  const app = fixture(), target = fixture();
  const paths = ["owned/acquisition-policy.ts", "owned/brief-store.ts", "owned/store.config.ts"];
  const read = () => paths.map(path => readFileSync(join(app.directory, path), "utf8"));
  for (const path of paths) {
    app.write(path, "old\nkeep\ntheme\n");
    target.write(path, "new\nkeep\ntheme\n");
  }
  expect(captureBriefUpgrade(app.directory, "1.22.0", version)).toBeUndefined();
  expect(captureBriefUpgrade(app.directory, "1.23.0", "1.25.0")).toBeUndefined();
  const upgrade = captureBriefUpgrade(app.directory, "1.23.0", version)!;
  app.write("owned/store.config.ts", "local\nkeep\ntheme\n");
  const before = read();
  expect(() => upgrade.reconcile(app.directory, target.directory)).toThrow("starter_brief_upgrade_manual_reconciliation_required: owned/store.config.ts");
  expect(read()).toEqual(before);
  const theme = version === "1.24.0" ? "theme" : "custom";
  app.write("owned/store.config.ts", `old\nkeep\n${theme}\n`);
  upgrade.reconcile(app.directory, target.directory);
  expect(read()).toEqual(["new\nkeep\ntheme\n", "new\nkeep\ntheme\n", `new\nkeep\n${theme}\n`]);
});
