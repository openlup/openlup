import { afterEach, describe, expect, it } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { env as processEnv } from "node:process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { excludedToolingTests } from "../ci-test-scope.mjs";
import { followUpDocumentation, followUpEvidence, shadowFollowUp, githubExecutable, assertFollowUp, checkFollowUpBytes, assertStarterCarriersAppendOnly, assertTaggedStarterSnapshots, checkStarterCarrier, checkStarterCarriers,
  firstSnapshotDifference, prepareReleasedInputs, snapshotBytesDifference, STARTER_CARRIER_ROOT, verifyCommittedSnapshots, verifyPublishedPairs } from "./starter-carrier.ts";
import { resolveDocumentationBase } from "../documentation-git.ts";
import { assertComparisonBase } from "../oss-published-tree-check.ts";
import { encodeStarterSnapshot, readStarterCarrierSnapshot, starterUpgradeSnapshot } from "./starter-snapshot.ts";

const repository = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const command = join(repository, "scripts/packages/starter-carrier.ts");
const scratch: string[] = [];
afterEach(() => { for (const path of scratch.splice(0)) rmSync(path, { recursive: true, force: true }); });
const temporary = (prefix: string) => { const path = mkdtempSync(join(tmpdir(), prefix)); scratch.push(path); return path; };
const put = (root: string, path: string, value: unknown) => {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), typeof value === "string" || Buffer.isBuffer(value) ? value : `${JSON.stringify(value, null, 2)}\n`);
};
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@localhost",
  "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8", stdio: "pipe" }).trim();
const commit = (cwd: string, message = "fixture") => { git(cwd, "add", "-A"); git(cwd, "commit", "-q", "--allow-empty", "-m", message); return git(cwd, "rev-parse", "HEAD"); };
const sha256 = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
const sha512 = (bytes: string | Buffer) => `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
const run = (args: string[], cwd = repository, env = {}) => spawnSync(process.execPath, ["--experimental-strip-types", command, ...args],
  { cwd, encoding: "utf8", env: { ...processEnv, ...env } });

// ---------------------------------------------------------------------------------------------
// A source tree with the current extractor and a minimal starter (the released-fixture pattern).
const setVersion = "0.41.0";
const realConfig = JSON.parse(readFileSync(join(repository, "config/openlup-packages.json"), "utf8"));
const published: string[] = realConfig.packages.filter((row: { publish: boolean }) => row.publish).map((row: { name: string }) => row.name);

function sourceTree({ qualification = false } = {}) {
  const work = temporary("starter-carrier-tree-"), tree = join(work, "tree");
  mkdirSync(tree);
  git(tree, "init", "-q", "--initial-branch=main");
  for (const path of ["examples/neutral-store/extract.mjs", "scripts/packages/pack-manifest-input.ts", "scripts/packages/package-manifest-policy.ts"])
    put(tree, path, readFileSync(join(repository, path)));
  put(tree, "config/openlup-packages.json", realConfig);
  for (const row of realConfig.packages) put(tree, `${row.directory}/package.json`, { name: row.name, version: setVersion });
  const application: Record<string, unknown> = { name: "fixture-store", version: "0.0.0", private: true,
    scripts: { test: "node --test" },
    dependencies: Object.fromEntries(published.map((name) => [name, `file:artifacts/${name.slice(9)}.tgz`])) };
  const ownership: Record<string, unknown> = { owned: ["copy.txt"],
    managed: ["package.json", ".gitignore", "README.md", "ownership.json", "starter-release.json", "lib/a.ts", "notes.txt"],
    generated: ["package-lock.json", ".starter-origin.json", "notes.txt"],
    sourceOnly: ["README.template.md", "extract.mjs"], sourceMappings: { "README.md": "README.template.md" } };
  if (qualification) {
    application.providerQualification = { dependencies: { "fixture-sdk": "1.0.0" } };
    (application.scripts as Record<string, string>)["provider:qualify"] = "node host/qualify.ts";
    ownership.providerQualification = { managed: ["host/qualify.ts"] };
    put(tree, "examples/neutral-store/host/qualify.ts", "export const qualify = true;\n");
    put(tree, "package-lock.json", { lockfileVersion: 3, packages: { "node_modules/fixture-sdk": sdkEntry } });
  }
  put(tree, "examples/neutral-store/package.json", application);
  put(tree, "examples/neutral-store/ownership.json", ownership);
  put(tree, "examples/neutral-store/starter-release.json", { kind: "local-candidate" });
  put(tree, "examples/neutral-store/.gitignore", "node_modules/\npackage-lock.json\n");
  put(tree, "examples/neutral-store/copy.txt", "fictional owned copy\n");
  put(tree, "examples/neutral-store/README.template.md", "Fixture application\n");
  put(tree, "examples/neutral-store/lib/a.ts", "export const a = 1;\n");
  put(tree, "examples/neutral-store/notes.txt", "generated notes\n");
  commit(tree);
  return { work, tree, application, ownership };
}
const sdkEntry = { version: "1.0.0", resolved: "https://registry.npmjs.org/fixture-sdk/-/fixture-sdk-1.0.0.tgz", integrity: sha512("fixture-sdk") };

type Tree = ReturnType<typeof sourceTree>;
/** Released inputs, or candidate packs, bound to the tree's current HEAD; written outside the tree. */
function inputs(fixture: Tree, { candidate = false, qualified = false } = {}) {
  const version = JSON.parse(readFileSync(join(fixture.tree, "packages/core/package.json"), "utf8")).version as string;
  const revision = git(fixture.tree, "rev-parse", "HEAD");
  const directory = join(fixture.work, `inputs-${candidate ? "candidate" : "released"}-${qualified ? "q" : "p"}-${revision.slice(0, 8)}`);
  const packs = join(directory, "packs");
  mkdirSync(packs, { recursive: true });
  const rows = published.map((name) => {
    const filename = `${name.slice(1).replace("/", "-")}-${version}.tgz`, bytes = `${name} pack`;
    if (candidate) writeFileSync(join(packs, filename), bytes);
    return { name, version, filename, sha256: sha256(bytes), integrity: sha512(bytes) };
  });
  const manifest = candidate ? join(packs, "packages-manifest.json") : join(directory, "manifest.json");
  writeFileSync(manifest, JSON.stringify({ schemaVersion: 2, commit: revision,
    packages: candidate ? rows : rows.map(({ name, version, integrity }) => ({ name, version, integrity })) }));
  const application = structuredClone(fixture.application) as Record<string, Record<string, string>>;
  delete application.providerQualification;
  if (fixture.ownership.providerQualification && !qualified) delete application.scripts!["provider:qualify"];
  application.dependencies = { ...application.dependencies!, ...Object.fromEntries(published.map((name) => [name, version])),
    ...(qualified ? { "fixture-sdk": "1.0.0" } : {}) };
  const lock = { name: "fixture-store", version: "0.0.0", lockfileVersion: 3, packages: {
    "": application,
    ...Object.fromEntries(rows.map((row) => [`node_modules/${row.name}`, { version, integrity: row.integrity,
      resolved: candidate ? `file:${join(packs, row.filename)}` : `https://registry.npmjs.org/${row.name}/-/${row.name.slice(9)}-${version}.tgz` }])),
    ...(qualified ? { "node_modules/fixture-sdk": sdkEntry } : {}) } };
  const lockfile = join(directory, "package-lock.json");
  writeFileSync(lockfile, `${JSON.stringify(lock, null, 2)}\n`);
  return { manifest, lockfile, revision };
}
function treeSnapshot(fixture: Tree, options: { candidate?: boolean } = {}, extra: string[] = []) {
  const { manifest, lockfile } = inputs(fixture, options);
  const out = join(fixture.work, `snapshot-${Math.random().toString(16).slice(2)}.json`);
  const result = run(["snapshot", "--tree", fixture.tree, "--manifest", manifest, "--lockfile", lockfile,
    ...(options.candidate ? ["--candidate", manifest] : []), "--out", out, ...extra]);
  expect(result.stderr).toBe("");
  expect(result.status).toBe(0);
  return readFileSync(out, "utf8");
}

it("installs a changed public pair once and refuses different public bytes before installation", async () => {
  const fixture = sourceTree();
  const tag = `openlup-core-v${setVersion}`, path = `${STARTER_CARRIER_ROOT}/${tag}`;
  const released = inputs(fixture);
  git(fixture.tree, "tag", tag, released.revision);
  put(fixture.tree, path + "/snapshot.json", treeSnapshot(fixture));
  const owner = join(fixture.tree, "examples/neutral-store/ownership.json");
  const ownership = JSON.parse(readFileSync(owner, "utf8"));
  for (const file of ["snapshot.json", "manifest.json", "package-lock.json"])
    ownership.sourceOnly.push(`release-inputs/${tag}/${file}`);
  put(fixture.tree, "examples/neutral-store/ownership.json", ownership);
  const base = commit(fixture.tree, "prepared snapshot");
  put(fixture.tree, path + "/manifest.json", readFileSync(released.manifest));
  put(fixture.tree, path + "/package-lock.json", readFileSync(released.lockfile));
  git(fixture.tree, "add", "-f", path + "/package-lock.json");
  const head = commit(fixture.tree, "qualified release inputs");
  const downloaded: string[] = [];
  let installed = 0;
  const install = (app: string) => {
    installed++;
    for (const name of published) put(app, `node_modules/${name}/package.json`, { name, version: setVersion });
  };
  const fetchPair = (revision: string, file: string) => {
    expect(revision).toBe(head);
    downloaded.push(file);
    return readFileSync(join(fixture.tree, file));
  };
  await expect(verifyPublishedPairs(fixture.tree, base, fetchPair, install)).resolves.toEqual([tag]);
  expect(downloaded).toEqual([path + "/manifest.json", path + "/package-lock.json"]);
  expect(installed).toBe(1);
  await expect(verifyPublishedPairs(fixture.tree, base, () => Buffer.from("{}"), install))
    .rejects.toThrow("starter_carrier_public_bytes_mismatch");
  await expect(verifyPublishedPairs(fixture.tree, head, fetchPair, install)).resolves.toEqual([]);
  expect(installed).toBe(1);
});

describe("snapshot --tree", () => {
  it("S1: gives identical bytes for one tree, and --check names a changed managed path", () => {
    const fixture = sourceTree();
    const first = treeSnapshot(fixture), second = treeSnapshot(fixture);
    expect(second).toBe(first);
    const parsed = JSON.parse(first);
    expect(Object.keys(parsed)).toEqual(["version", "files"]);
    expect(parsed.version).toBe(setVersion);
    expect(Object.keys(parsed.files)).toEqual([".gitignore", "README.md", "lib/a.ts", "ownership.json", "package.json", "starter-release.json"]);
    expect(parsed.files[".gitignore"]).toBe("node_modules/\n");
    expect(JSON.parse(parsed.files["package.json"]).dependencies["@openlup/core"]).toBe(setVersion);
    const committed = join(fixture.work, "committed.json");
    writeFileSync(committed, first);
    put(fixture.tree, "examples/neutral-store/lib/a.ts", "export const a = 2;\n");
    commit(fixture.tree);
    const changed = treeSnapshot(fixture);
    expect(changed).not.toBe(first);
    const { manifest, lockfile } = inputs(fixture);
    const check = run(["snapshot", "--tree", fixture.tree, "--manifest", manifest, "--lockfile", lockfile, "--check", committed]);
    expect(check.status).toBe(1);
    expect(check.stderr).toContain("starter_snapshot_differs: lib/a.ts");
    const same = run(["snapshot", "--tree", fixture.tree, "--manifest", manifest, "--lockfile", lockfile, "--check", committed.replace("committed", "missing")]);
    expect(same.status).toBe(1);
  });

  it("S2: an owned file or a generated managed path does not change the snapshot", () => {
    const fixture = sourceTree(), before = treeSnapshot(fixture);
    put(fixture.tree, "examples/neutral-store/copy.txt", "adopter copy\n");
    put(fixture.tree, "examples/neutral-store/notes.txt", "other generated notes\n");
    commit(fixture.tree);
    expect(treeSnapshot(fixture)).toBe(before);
  });

  it("S3: candidate and released extraction give equal snapshots; provider qualification would differ", () => {
    const fixture = sourceTree({ qualification: true });
    const released = treeSnapshot(fixture), candidate = treeSnapshot(fixture, { candidate: true });
    expect(candidate).toBe(released);
    expect(Object.keys(JSON.parse(released).files)).not.toContain("host/qualify.ts");
    // Negative control: the opt-in candidate-only qualification changes managed bytes, so the command never passes it.
    const { manifest, lockfile, revision } = inputs(fixture, { candidate: true, qualified: true });
    const target = join(fixture.work, "qualified");
    execFileSync(process.execPath, [join(fixture.tree, "examples/neutral-store/extract.mjs"), target, "--source", join(fixture.tree, "examples/neutral-store"),
      "--mode", "candidate", "--set-version", setVersion, "--source-revision", revision, "--manifest", manifest, "--lockfile", lockfile,
      "--provider-qualification", "enabled"], { cwd: fixture.work, stdio: "pipe" });
    const qualified = encodeStarterSnapshot(readStarterCarrierSnapshot(target, setVersion));
    expect(qualified).not.toBe(released);
    expect(Object.keys(JSON.parse(qualified).files)).toContain("host/qualify.ts");
    expect(JSON.parse(JSON.parse(qualified).files["package.json"]).scripts["provider:qualify"]).toBeDefined();
    expect(run(["snapshot", "--tree", fixture.tree, "--manifest", manifest, "--lockfile", lockfile, "--candidate", manifest,
      "--provider-qualification", "enabled", "--out", join(fixture.work, "never.json")]).stderr).toContain("starter_snapshot_arguments_invalid");
  });

  it("S4: a managed file with invalid UTF-8 refuses with its path", () => {
    const fixture = sourceTree();
    put(fixture.tree, "examples/neutral-store/lib/a.ts", Buffer.from([0x2f, 0x2f, 0x20, 0xff, 0xfe, 0x0a]));
    commit(fixture.tree);
    const { manifest, lockfile } = inputs(fixture);
    const result = run(["snapshot", "--tree", fixture.tree, "--manifest", manifest, "--lockfile", lockfile, "--out", join(fixture.work, "x.json")]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("starter_snapshot_not_utf8: lib/a.ts");
    expect(existsSync(join(fixture.work, "x.json"))).toBe(false);
  });

  it("S5: --out refuses an existing file with different bytes and accepts identical bytes", () => {
    const fixture = sourceTree(), bytes = treeSnapshot(fixture);
    const { manifest, lockfile } = inputs(fixture);
    const out = join(fixture.work, "existing.json");
    writeFileSync(out, bytes);
    expect(run(["snapshot", "--tree", fixture.tree, "--manifest", manifest, "--lockfile", lockfile, "--out", out]).status).toBe(0);
    writeFileSync(out, `${bytes} `);
    const refused = run(["snapshot", "--tree", fixture.tree, "--manifest", manifest, "--lockfile", lockfile, "--out", out]);
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain("starter_snapshot_out_exists");
    expect(readFileSync(out, "utf8")).toBe(`${bytes} `);
  });

  it("S5: --out and --check compare bytes, so an invalid byte in place of a literal U+FFFD refuses", () => {
    const fixture = sourceTree();
    put(fixture.tree, "examples/neutral-store/lib/a.ts", "export const a = \"\uFFFD\";\n");
    commit(fixture.tree);
    const bytes = Buffer.from(treeSnapshot(fixture), "utf8"), replacement = Buffer.from("\uFFFD", "utf8");
    const at = bytes.indexOf(replacement);
    expect(at).toBeGreaterThan(-1);
    const planted = Buffer.concat([bytes.subarray(0, at), Buffer.from([0xff]), bytes.subarray(at + replacement.length)]);
    expect(planted.toString("utf8")).toBe(bytes.toString("utf8"));
    const { manifest, lockfile } = inputs(fixture);
    const out = join(fixture.work, "planted.json");
    writeFileSync(out, planted);
    const refused = run(["snapshot", "--tree", fixture.tree, "--manifest", manifest, "--lockfile", lockfile, "--out", out]);
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain("starter_snapshot_out_exists");
    expect(readFileSync(out).equals(planted)).toBe(true);
    const check = run(["snapshot", "--tree", fixture.tree, "--manifest", manifest, "--lockfile", lockfile, "--check", out]);
    expect(check.status).toBe(1);
    expect(check.stderr).toContain("starter_snapshot_differs: encoding");
  });

  it("a managed path named __proto__ round-trips as an ordinary file and is checked", () => {
    const store = temporary("starter-carrier-proto-");
    const ownership = { owned: [], managed: ["__proto__", "lib/a.ts", "ownership.json"], generated: [] };
    put(store, "ownership.json", `${JSON.stringify(ownership)}\n`);
    put(store, "__proto__", "prototype-named file\n");
    put(store, "lib/a.ts", "a\n");
    const snapshot = readStarterCarrierSnapshot(store, "1.2.0");
    expect(Object.keys(snapshot.files)).toEqual(["__proto__", "lib/a.ts", "ownership.json"]);
    expect(Object.getOwnPropertyDescriptor(snapshot.files, "__proto__")?.value).toBe("prototype-named file\n");
    const encoded = encodeStarterSnapshot(snapshot);
    expect(Object.keys(JSON.parse(encoded).files)).toEqual(["__proto__", "lib/a.ts", "ownership.json"]);
    const root = carrierRoot(within("openlup-core-v1.2.0", { "snapshot.json": encoded }));
    expect(() => checkStarterCarrier(root, "openlup-core-v1.2.0")).not.toThrow();
    expect(firstSnapshotDifference(encoded, encoded.replace("prototype-named file", "changed file"))).toBe("__proto__");
    const missing = carrierRoot(within("openlup-core-v1.2.0", { "snapshot.json": encodeStarterSnapshot({ version: "1.2.0",
      files: Object.fromEntries(Object.entries(snapshot.files).filter(([path]) => path !== "__proto__")) }) }));
    expect(() => checkStarterCarrier(missing, "openlup-core-v1.2.0")).toThrow("starter_carrier_snapshot_incomplete");
  });

  it("S7: refuses a dirty tree; core.autocrlf=true gives the bytes of false", () => {
    const fixture = sourceTree(), lf = treeSnapshot(fixture);
    git(fixture.tree, "config", "core.autocrlf", "true");
    expect(treeSnapshot(fixture)).toBe(lf);
    // Negative control: without the pinned setting the archive itself carries CRLF bytes.
    expect(execFileSync("git", ["archive", "HEAD", "examples/neutral-store/lib/a.ts"], { cwd: fixture.tree }).includes(Buffer.from("\r\n"))).toBe(true);
    put(fixture.tree, "examples/neutral-store/untracked.txt", "dirty\n");
    const { manifest, lockfile } = inputs(fixture);
    const dirty = run(["snapshot", "--tree", fixture.tree, "--manifest", manifest, "--lockfile", lockfile, "--out", join(fixture.work, "d.json")]);
    expect(dirty.status).toBe(1);
    expect(dirty.stderr).toContain("starter_snapshot_tree_dirty");
  });

  it("keeps the harness upgrade snapshot value, schema included, beside the carrier encoding", () => {
    const fixture = sourceTree(), { manifest, lockfile, revision } = inputs(fixture), target = join(fixture.work, "app");
    execFileSync(process.execPath, [join(fixture.tree, "examples/neutral-store/extract.mjs"), target, "--source", join(fixture.tree, "examples/neutral-store"),
      "--mode", "released", "--set-version", setVersion, "--source-revision", revision, "--manifest", manifest, "--lockfile", lockfile], { cwd: fixture.work, stdio: "pipe" });
    const harness = starterUpgradeSnapshot(target, setVersion), carrier = readStarterCarrierSnapshot(target, setVersion);
    expect(harness.schema).toEqual({ min: 0, max: 0 });
    expect(harness.files).toEqual(carrier.files);
    expect(Object.keys(carrier)).toEqual(["version", "files"]);
  });

  it("refuses unknown arguments and a missing input before extraction", () => {
    expect(run(["snapshot", "--tree", ".", "--out", "x"]).stderr).toContain("starter_snapshot_arguments_invalid");
    expect(run(["snapshot", "--tag", "openlup-core-v1.4.0", "--tree", ".", "--out", "x"]).stderr).toContain("starter_snapshot_arguments_invalid");
    expect(run(["snapshot", "--tag", "v1.4.0", "--out", "x"]).stderr).toContain("starter_snapshot_tag_invalid");
    expect(run(["unknown"]).status).toBe(2);
  });
});

describe("H1 comparison", () => {
  it("names the first differing path, or version, and refuses a one-byte edit", () => {
    const expected = encodeStarterSnapshot({ version: "1.0.0", files: { a: "x", b: "y" } });
    expect(firstSnapshotDifference(expected, expected)).toBeUndefined();
    expect(firstSnapshotDifference(expected, expected.replace("\"y\"", "\"z\""))).toBe("b");
    expect(firstSnapshotDifference(expected, expected.replace("1.0.0", "1.0.1"))).toBe("version");
    expect(firstSnapshotDifference(expected, `${expected} `)).toBe("encoding");
    expect(snapshotBytesDifference(Buffer.from(expected), expected)).toBeUndefined();
    expect(snapshotBytesDifference(Buffer.concat([Buffer.from(expected), Buffer.from([0xff])]), expected)).toBe("encoding");
  });

  // The hosted step is a shell script; run it with GitHub's bash flags and a recording node stub.
  const workflowPath = ".github/workflows/published-tree-ci.yml";
  function h1Step(workflow = readFileSync(join(repository, workflowPath), "utf8")) {
    const start = workflow.indexOf("      - name: Regenerate committed starter snapshots from their tags\n");
    expect(start).toBeGreaterThan(-1);
    const block = workflow.slice(start), end = block.slice(1).search(/\n {6}- |\n {2}\S/u);
    const lines = (end < 0 ? block : block.slice(0, end + 1)).split("\n");
    const env = lines.find((line) => line.startsWith("          CARRIER_BASE_COMMIT: ")) ?? "";
    const runAt = lines.findIndex((line) => line.startsWith("        run: "));
    expect(runAt).toBeGreaterThan(-1);
    const script = lines[runAt] === "        run: |"
      ? lines.slice(runAt + 1).filter((line) => line === "" || line.startsWith("          ")).map((line) => line.slice(10)).join("\n")
      : lines[runAt]!.slice("        run: ".length);
    return { env, script };
  }
  function runStep(script: string, change: ((root: string) => void) | null, base?: string) {
    const root = temporary("starter-carrier-h1-"), bin = temporary("starter-carrier-h1-bin-"), calls = join(bin, "calls");
    git(root, "init", "-q", "--initial-branch=main");
    for (const path of [`${STARTER_CARRIER_ROOT}/openlup-core-v1.2.0/snapshot.json`, "scripts/packages/starter-carrier.ts",
      "scripts/packages/starter-snapshot.ts", workflowPath, "README.md"]) put(root, path, "before\n");
    const before = commit(root, "base");
    change?.(root);
    commit(root, "head");
    writeFileSync(join(bin, "node"), `#!/bin/sh\nprintf '%s\\n' "$*" >> "${calls}"\n`, { mode: 0o755 });
    const result = spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", script],
      { cwd: root, encoding: "utf8", env: { PATH: `${bin}:${processEnv.PATH}`, CARRIER_BASE_COMMIT: base ?? before } });
    expect(result.status).toBe(0);
    return existsSync(calls) ? readFileSync(calls, "utf8").trim() : "";
  }
  const verify = "--experimental-strip-types scripts/packages/starter-carrier.ts verify-committed";
  it("H1: the hosted step regenerates on carrier, tooling or workflow changes and on an unknown base", () => {
    const { env, script } = h1Step();
    for (const expression of ["github.event.pull_request.base.sha", "github.event.merge_group.base_sha", "github.event.before"]) expect(env).toContain(expression);
    for (const path of [`${STARTER_CARRIER_ROOT}/openlup-core-v1.2.0/snapshot.json`, `${STARTER_CARRIER_ROOT}/openlup-core-v1.3.0/snapshot.json`,
      "scripts/packages/starter-carrier.ts", "scripts/packages/starter-snapshot.ts", workflowPath])
      expect(runStep(script, (root) => put(root, path, "after\n")), path).toBe(verify);
    expect(runStep(script, (root) => put(root, "README.md", "after\n"))).toBe("");
    for (const base of ["f".repeat(40), ""]) expect(runStep(script, null, base), `base ${JSON.stringify(base)}`).toBe(verify);
    // Negative control: a step that only reports never regenerates, so this harness refuses it.
    const echoed = h1Step(readFileSync(join(repository, workflowPath), "utf8")
      .replace("node --experimental-strip-types scripts/packages/starter-carrier.ts verify-committed", "echo verify-committed")).script;
    expect(runStep(echoed, (root) => put(root, "scripts/packages/starter-carrier.ts", "after\n"))).toBe("");
  });
  const sourceInputs = [
    "examples/neutral-store/lib/a.ts", "examples/neutral-store/ownership.json", "examples/neutral-store/README.template.md",
    "examples/neutral-store/starter-upgrade.mjs",
    "examples/neutral-store/extract.mjs", "scripts/packages/pack-manifest-input.ts", "scripts/packages/package-manifest-policy.ts",
    "config/openlup-packages.json", "package.json", "packages/core/package.json", "packages/outbox/package.json",
    "packages/platform/package.json", "packages/ui/package.json", ".gitattributes", "packages/ui/.gitattributes",
  ];

  it("DH3-4: source input paths select bounded H1 verification and its root suite", () => {
    const { script } = h1Step();
    for (const path of sourceInputs) {
      expect(runStep(script, (root) => put(root, path, "after\n"), "HEAD^"), path).toBe(`${verify} --if-prepared --base HEAD^`);
      expect(excludedToolingTests([path]), path).not.toContain("scripts/packages/starter-carrier.test.ts");
    }
  });

  function runOwnerStep(tree: string, bin: string, base: string) {
    const { script } = h1Step();
    return spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c",
      `node() { shift 2; command "$OWNER_NODE" --experimental-strip-types "$OWNER_PATH" "$@"; }\n${script}`],
    { cwd: tree, encoding: "utf8", env: { PATH: `${bin}:${processEnv.PATH}`, CARRIER_BASE_COMMIT: base,
      OWNER_NODE: process.execPath, OWNER_PATH: command } });
  }

  it("DH3-4: actual H1 detects source-only drift and accepts the committed refresh", () => {
    const { tree, base } = preparedTree();
    const stale = runOwnerStep(tree, dirname(process.execPath), base);
    expect(stale.status).toBe(1);
    expect(stale.stderr).toContain(`fix: run ${refreshCommand}`);
    expect(run(["refresh-prepared", "--base", base], tree).status).toBe(0);
    commit(tree, "refresh snapshot");
    const fixed = runOwnerStep(tree, dirname(process.execPath), base);
    expect(fixed.stderr).toBe("");
    expect(fixed.status).toBe(0);
    expect(fixed.stdout).toContain("matches prepared HEAD; one-byte control refused at");
  });

  it.each(["tagged", "absent", "paired", "ambiguous"] as const)(
    "DH3-4: H1 selects a %s carrier before archive, extraction or registry resolution", (state) => {
      const fixture = state === "absent" ? sourceTree() : preparedTree();
      const { tree } = fixture;
      if (state === "paired") {
        put(tree, `${dirname(preparedPath)}/manifest.json`, "{}\n");
        commit(tree, "pair member at event base");
        rmSync(join(tree, dirname(preparedPath), "manifest.json"));
      }
      const base = git(tree, "rev-parse", "HEAD");
      if (state === "tagged") git(tree, "tag", preparedTag, base);
      if (state === "ambiguous") git(tree, "update-ref", `refs/tags/${preparedTag}`, git(tree, "rev-parse", `HEAD:${preparedPath}`));
      put(tree, "examples/neutral-store/extract.mjs", "throw new Error('extraction tripwire');\n");
      commit(tree, "source-only change");
      const bin = temporary("starter-carrier-tripwire-");
      const systemGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
      writeFileSync(join(bin, "git"), `#!/bin/bash\nif [[ " $* " == *" archive "* ]]; then touch "${bin}/called"; exit 91; fi\nexec "${systemGit}" "$@"\n`, { mode: 0o755 });
      writeFileSync(join(bin, "npm"), `#!/bin/sh\ntouch "${bin}/called"\nexit 92\n`, { mode: 0o755 });
      // For the pair-on-base case, isolate bounded selection from the full carrier trigger.
      const result = state === "paired"
        ? run(["verify-committed", "--if-prepared", "--base", base], tree, { PATH: `${bin}:${processEnv.PATH}` })
        : runOwnerStep(tree, bin, base);
      expect(result.status).toBe(state === "ambiguous" ? 1 : 0);
      if (state === "ambiguous") expect(result.stderr).toContain("starter_carrier_tag_unreadable");
      else expect(result.stdout).toContain("No prepared starter carrier");
      expect(existsSync(join(bin, "called"))).toBe(false);
    });

  it("refuses an unreadable explicit base even when no prepared carrier exists", () => {
    const { tree } = sourceTree();
    const result = run(["verify-committed", "--if-prepared", "--base", "missing-comparison-ref"], tree);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("starter_carrier_base_unreadable: missing-comparison-ref");
    expect(result.stderr).toContain("fix: run git fetch origin main --tags");
  });

});

// ---------------------------------------------------------------------------------------------
// T3: carrier directory × content → check verdict, on a synthetic repository root.
const carrierOwnership = { owned: ["copy.txt"], managed: ["ownership.json", "lib/a.ts"], generated: ["package-lock.json"] };
const validSnapshot = (version = "1.2.0", files: Record<string, string> = { "lib/a.ts": "a\n", "ownership.json": `${JSON.stringify(carrierOwnership)}\n` }) =>
  encodeStarterSnapshot({ version, files });
function carrierRoot(entries: Record<string, string> = {}, listed?: string[]) {
  const root = temporary("starter-carrier-root-");
  put(root, "packages/core/package.json", { name: "@openlup/core", version: "1.4.0" });
  const names = Object.keys(entries);
  put(root, "examples/neutral-store/ownership.json", { sourceOnly: ["extract.mjs", ...(listed ?? names.map((path) => `release-inputs/${path}`))] });
  for (const [path, contents] of Object.entries(entries)) put(root, `${STARTER_CARRIER_ROOT}/${path}`, contents);
  mkdirSync(join(root, STARTER_CARRIER_ROOT), { recursive: true });
  return root;
}
const pair = { "manifest.json": "{}\n", "package-lock.json": "{}\n" };
const within = (name: string, files: Record<string, string>) => Object.fromEntries(Object.entries(files).map(([file, bytes]) => [`${name}/${file}`, bytes]));

describe("check (T3)", () => {
  it("admits a snapshot-only directory and a directory with snapshot and pair", () => {
    const root = carrierRoot({ ...within("openlup-core-v1.2.0", { "snapshot.json": validSnapshot() }),
      ...within("openlup-core-v1.3.0", { "snapshot.json": validSnapshot("1.3.0"), ...pair }) });
    expect(checkStarterCarriers(root)).toEqual(["openlup-core-v1.2.0", "openlup-core-v1.3.0"]);
    expect(run(["check", join(root, STARTER_CARRIER_ROOT, "openlup-core-v1.3.0")], root).status).toBe(0);
  });
  const refusals: Array<[string, string, () => string, string]> = [
    ["C1", "starter_carrier_name_invalid", () => carrierRoot(within("openlup-core-1.2.0", { "snapshot.json": validSnapshot() })), "openlup-core-1.2.0"],
    ["C2", "starter_carrier_version_unreleased", () => carrierRoot(within("openlup-core-v1.5.0", { "snapshot.json": validSnapshot("1.5.0") })), "openlup-core-v1.5.0"],
    ["C3", "starter_carrier_snapshot_missing", () => carrierRoot(within("openlup-core-v1.2.0", pair)), "openlup-core-v1.2.0"],
    ["C4", "starter_carrier_pair_incomplete", () => carrierRoot(within("openlup-core-v1.2.0", { "snapshot.json": validSnapshot(), "manifest.json": "{}\n" })), "openlup-core-v1.2.0"],
    ["C5", "starter_carrier_file_extra", () => carrierRoot(within("openlup-core-v1.2.0", { "snapshot.json": validSnapshot(), "notes.md": "x\n" })), "openlup-core-v1.2.0"],
    ["C6", "starter_carrier_entry_invalid", () => {
      const root = carrierRoot(within("openlup-core-v1.2.0", { "snapshot.json": validSnapshot() }));
      mkdirSync(join(root, STARTER_CARRIER_ROOT, "openlup-core-v1.2.0/nested"));
      return root;
    }, "openlup-core-v1.2.0"],
    ["C7", "starter_carrier_snapshot_unparseable", () => carrierRoot(within("openlup-core-v1.2.0", { "snapshot.json": "{\"version\": \"1.2.0\",\n" })), "openlup-core-v1.2.0"],
    ["C8", "starter_carrier_snapshot_encoding", () => carrierRoot(within("openlup-core-v1.2.0", { "snapshot.json": JSON.stringify(JSON.parse(validSnapshot())) })), "openlup-core-v1.2.0"],
    ["C9", "starter_carrier_snapshot_keys", () => carrierRoot(within("openlup-core-v1.2.0", {
      "snapshot.json": `${JSON.stringify({ version: "1.2.0", schema: { min: 0, max: 0 }, files: JSON.parse(validSnapshot()).files }, null, 2)}\n` })), "openlup-core-v1.2.0"],
    ["C10", "starter_carrier_version_mismatch", () => carrierRoot(within("openlup-core-v1.2.0", { "snapshot.json": validSnapshot("1.1.0") })), "openlup-core-v1.2.0"],
    ["C11", "starter_carrier_snapshot_invalid", () => carrierRoot(within("openlup-core-v1.2.0", {
      "snapshot.json": `${JSON.stringify({ version: "1.2.0", files: { "ownership.json": "{}", "lib/a.ts": "a" } }, null, 2)}\n` })), "openlup-core-v1.2.0"],
    ["C12", "starter_carrier_ownership_missing", () => carrierRoot(within("openlup-core-v1.2.0", { "snapshot.json": validSnapshot("1.2.0", { "lib/a.ts": "a\n" }) })), "openlup-core-v1.2.0"],
    ["C13", "starter_carrier_snapshot_incomplete", () => carrierRoot(within("openlup-core-v1.2.0", {
      "snapshot.json": validSnapshot("1.2.0", { "ownership.json": `${JSON.stringify(carrierOwnership)}\n` }) })), "openlup-core-v1.2.0"],
    ["C14", "starter_carrier_unlisted", () => carrierRoot(within("openlup-core-v1.2.0", { "snapshot.json": validSnapshot(), ...pair }),
      ["release-inputs/openlup-core-v1.2.0/snapshot.json", "release-inputs/openlup-core-v1.2.0/manifest.json"]), "openlup-core-v1.2.0"],
    ["C15", "starter_carrier_entry_invalid", () => {
      const root = carrierRoot(within("openlup-core-v1.2.0", { "snapshot.json": validSnapshot(), "manifest.json": "{}\n" }));
      symlinkSync("manifest.json", join(root, STARTER_CARRIER_ROOT, "openlup-core-v1.2.0/package-lock.json"));
      return root;
    }, "openlup-core-v1.2.0"],
  ];
  for (const [id, code, plant, name] of refusals) {
    it(`${id}: refuses with ${code}`, () => {
      const root = plant();
      expect(() => checkStarterCarrier(root, name)).toThrow(code);
      expect(() => checkStarterCarriers(root)).toThrow(code);
      const cli = run(["check", join(root, STARTER_CARRIER_ROOT, name)], root);
      expect(cli.status).toBe(1);
      for (const part of [code, "observed:", "cause:", "fix:", "recheck:"]) expect(cli.stderr).toContain(part);
    });
  }
  it("C11: also refuses non-string content and a non-ASCII path", () => {
    const content = carrierRoot(within("openlup-core-v1.2.0", {
      "snapshot.json": `${JSON.stringify({ version: "1.2.0", files: { "lib/a.ts": 1, "ownership.json": `${JSON.stringify(carrierOwnership)}\n` } }, null, 2)}\n` }));
    expect(() => checkStarterCarrier(content, "openlup-core-v1.2.0")).toThrow("starter_carrier_snapshot_invalid");
    const path = carrierRoot(within("openlup-core-v1.2.0", { "snapshot.json": validSnapshot("1.2.0", { "lib/ä.ts": "a", "ownership.json": "{}" }) }));
    expect(() => checkStarterCarrier(path, "openlup-core-v1.2.0")).toThrow("starter_carrier_snapshot_invalid");
  });
  it("C7: also refuses a snapshot that is not valid UTF-8", () => {
    const root = carrierRoot(within("openlup-core-v1.2.0", { "snapshot.json": validSnapshot() }));
    writeFileSync(join(root, STARTER_CARRIER_ROOT, "openlup-core-v1.2.0/snapshot.json"), Buffer.concat([Buffer.from(validSnapshot()), Buffer.from([0xff])]));
    expect(() => checkStarterCarrier(root, "openlup-core-v1.2.0")).toThrow("starter_carrier_snapshot_unparseable");
  });
  it("C8: also refuses duplicate keys", () => {
    const duplicate = validSnapshot().replace("\"version\": \"1.2.0\",", "\"version\": \"1.2.0\",\n  \"version\": \"1.2.0\",");
    const root = carrierRoot(within("openlup-core-v1.2.0", { "snapshot.json": duplicate }));
    expect(() => checkStarterCarrier(root, "openlup-core-v1.2.0")).toThrow("starter_carrier_snapshot_encoding");
  });
  it("C15: refuses an unreadable pair file", () => {
    const root = carrierRoot(within("openlup-core-v1.2.0", { "snapshot.json": validSnapshot(), ...pair }));
    const lock = join(root, STARTER_CARRIER_ROOT, "openlup-core-v1.2.0/package-lock.json");
    chmodSync(lock, 0o000);
    try {
      if (process.getuid?.() === 0) return;
      expect(() => checkStarterCarrier(root, "openlup-core-v1.2.0")).toThrow("starter_carrier_entry_invalid");
    } finally { chmodSync(lock, 0o644); }
  });
  it("C16: refuses a non-directory entry in release-inputs", () => {
    const root = carrierRoot(within("openlup-core-v1.2.0", { "snapshot.json": validSnapshot() }));
    writeFileSync(join(root, STARTER_CARRIER_ROOT, "README.md"), "x\n");
    expect(() => checkStarterCarriers(root)).toThrow("starter_carrier_entry_invalid");
  });
});

// ---------------------------------------------------------------------------------------------
// G: base × head under release-inputs/ → append-only guard verdict, on temporary Git repositories.
function guard(base: Record<string, string> | null, change: (root: string) => void) {
  const root = temporary("starter-carrier-guard-");
  git(root, "init", "-q", "--initial-branch=main");
  put(root, "README.md", "fixture\n");
  for (const [path, bytes] of Object.entries(base ?? {})) put(root, `${STARTER_CARRIER_ROOT}/${path}`, bytes);
  const before = commit(root, "base");
  change(root);
  const after = commit(root, "head");
  return () => assertStarterCarriersAppendOnly(root, before, after);
}
const inRoot = (root: string, path: string) => join(root, STARTER_CARRIER_ROOT, path);
const snapshotOnly = within("openlup-core-v1.2.0", { "snapshot.json": validSnapshot() });
const pairOnly = within("openlup-core-v0.43.0", pair);

describe("published starter input contributions", () => {
  function releasedFixture() {
    const root = temporary("released-carrier-"), artifactRoot = temporary("released-artifact-");
    const tag = "openlup-core-v1.2.0", snapshot = `release-inputs/${tag}/snapshot.json`;
    const ownership = "examples/neutral-store/ownership.json";
    const catalogue = "config/openlup-publication-catalog.json";
    const snapshotBytes = validSnapshot();
    git(root, "init", "-q");
    put(root, "packages/core/package.json", { version: "1.2.0" });
    put(root, ownership, { sourceOnly: [snapshot] });
    put(root, catalogue, { publicPaths: [{ path: `examples/neutral-store/${snapshot}`, class: "public-output" }] });
    put(root, `examples/neutral-store/${snapshot}`, snapshotBytes);
    const revision = commit(root, "release snapshot");
    git(root, "tag", tag);
    const directory = join(artifactRoot, tag);
    put(directory, "snapshot.json", snapshotBytes);
    put(directory, "manifest.json", `{"schemaVersion":2,"commit":"${revision}","packages":[]}\n`);
    put(directory, "package-lock.json", pair["package-lock.json"]);
    return { root, directory, tag };
  }

  it("adds the two exact files and both inventories once, and refuses a conflicting replay", () => {
    const { root, directory, tag } = releasedFixture();
    expect(prepareReleasedInputs(root, directory)).toBe(true);
    for (const name of ["manifest.json", "package-lock.json"])
      expect(readFileSync(inRoot(root, `${tag}/${name}`))).toEqual(readFileSync(join(directory, name)));
    expect(prepareReleasedInputs(root, directory)).toBe(false);
    const cataloguePath = "config/openlup-publication-catalog.json";
    const catalogue = readFileSync(join(root, cataloguePath), "utf8");
    put(root, cataloguePath, catalogue.replace("manifest.json", "other.json"));
    expect(() => prepareReleasedInputs(root, directory)).toThrow("inventories disagree");
    put(root, cataloguePath, catalogue);
    put(directory, "package-lock.json", '{"different":true}\n');
    expect(() => prepareReleasedInputs(root, directory)).toThrow("existing release inputs differ");
  });

  it("refuses a mismatched artifact before adding release inputs", () => {
    const { root, directory, tag } = releasedFixture();
    put(directory, "snapshot.json", validSnapshot("1.2.0", { "lib/drift.ts": "drift" }));
    expect(() => prepareReleasedInputs(root, directory)).toThrow("exact snapshot");
    expect(existsSync(inRoot(root, `${tag}/manifest.json`))).toBe(false);
  });

  it.skipIf(process.getuid?.() === 0)("leaves the checkout ready to retry when an inventory cannot be written", () => {
    const { root, directory, tag } = releasedFixture();
    const catalogue = join(root, "config/openlup-publication-catalog.json");
    chmodSync(catalogue, 0o444);
    expect(() => prepareReleasedInputs(root, directory)).toThrow("EACCES");
    expect(existsSync(inRoot(root, `${tag}/manifest.json`))).toBe(false);
    chmodSync(catalogue, 0o644);
    const before = readFileSync(join(root, "examples/neutral-store/ownership.json"));
    const config = dirname(catalogue);
    chmodSync(config, 0o555);
    try {
      expect(() => prepareReleasedInputs(root, directory)).toThrow("EACCES");
      for (const file of ["manifest.json", "package-lock.json"])
        expect(existsSync(inRoot(root, `${tag}/${file}`))).toBe(false);
      expect(readFileSync(join(root, "examples/neutral-store/ownership.json"))).toEqual(before);
    } finally {
      chmodSync(config, 0o755);
    }
    expect(prepareReleasedInputs(root, directory)).toBe(true);
  });

  it("admits matching published snapshots and historical backfills, then detects post-tag drift", () => {
    const { root, tag } = releasedFixture();
    git(root, "tag", "openlup-core-v1.1.0");
    put(root, `${STARTER_CARRIER_ROOT}/openlup-core-v1.1.0/snapshot.json`, validSnapshot("1.1.0"));
    commit(root, "historical backfill");
    expect(() => assertTaggedStarterSnapshots(root)).not.toThrow();
    put(root, `${STARTER_CARRIER_ROOT}/${tag}/snapshot.json`, validSnapshot("1.2.0", { "lib/drift.ts": "drift" }));
    commit(root, "post-tag change");
    expect(() => assertTaggedStarterSnapshots(root)).toThrow("starter_snapshot_differs");
  });
});

describe("append-only guard (G)", () => {
  it("G1: refuses changed bytes", () => {
    expect(guard(snapshotOnly, (root) => writeFileSync(inRoot(root, "openlup-core-v1.2.0/snapshot.json"), validSnapshot("1.2.0", { "a.ts": "b" }))))
      .toThrow("starter_carrier_file_changed");
  });
  it("G2: refuses a mode change", () => {
    expect(guard(snapshotOnly, (root) => chmodSync(inRoot(root, "openlup-core-v1.2.0/snapshot.json"), 0o755))).toThrow("starter_carrier_file_changed");
  });
  it("G3: refuses a deleted file, a deleted directory and a renamed directory", () => {
    expect(guard({ ...snapshotOnly, ...within("openlup-core-v1.2.0", pair) }, (root) => rmSync(inRoot(root, "openlup-core-v1.2.0/manifest.json"))))
      .toThrow("starter_carrier_file_deleted");
    expect(guard(snapshotOnly, (root) => rmSync(inRoot(root, "openlup-core-v1.2.0"), { recursive: true }))).toThrow("starter_carrier_file_deleted");
    expect(guard(snapshotOnly, (root) => git(root, "mv", inRoot(root, "openlup-core-v1.2.0"), inRoot(root, "openlup-core-v1.2.1"))))
      .toThrow("starter_carrier_file_deleted");
  });
  it("G4: allows adding the pair together to a directory that holds neither", () => {
    expect(guard(snapshotOnly, (root) => { for (const [file, bytes] of Object.entries(pair)) writeFileSync(inRoot(root, `openlup-core-v1.2.0/${file}`), bytes); })())
      .toEqual(expect.arrayContaining([expect.stringContaining("openlup-core-v1.2.0/manifest.json")]));
  });
  it("G5: refuses adding only one of the pair", () => {
    expect(guard(snapshotOnly, (root) => writeFileSync(inRoot(root, "openlup-core-v1.2.0/manifest.json"), "{}\n"))).toThrow("starter_carrier_pair_incomplete");
    expect(guard(snapshotOnly, (root) => writeFileSync(inRoot(root, "openlup-core-v1.2.0/package-lock.json"), "{}\n"))).toThrow("starter_carrier_pair_incomplete");
  });
  it("G6: allows adding snapshot.json to a directory that holds none", () => {
    expect(() => guard(pairOnly, (root) => writeFileSync(inRoot(root, "openlup-core-v0.43.0/snapshot.json"), validSnapshot("0.43.0")))()).not.toThrow();
  });
  it("G7: refuses any other added file, and a replaced snapshot or pair as a change", () => {
    expect(guard(snapshotOnly, (root) => writeFileSync(inRoot(root, "openlup-core-v1.2.0/notes.md"), "x\n"))).toThrow("starter_carrier_file_added");
    expect(guard({ ...snapshotOnly, ...within("openlup-core-v1.2.0", pair) },
      (root) => writeFileSync(inRoot(root, "openlup-core-v1.2.0/snapshot.json"), validSnapshot("1.2.0", { "x": "y" })))).toThrow("starter_carrier_file_changed");
    expect(guard({ ...snapshotOnly, ...within("openlup-core-v1.2.0", pair) },
      (root) => writeFileSync(inRoot(root, "openlup-core-v1.2.0/package-lock.json"), "[]\n"))).toThrow("starter_carrier_file_changed");
    expect(guard({ ...within("openlup-core-v1.2.0", { "manifest.json": "{}\n" }) },
      (root) => writeFileSync(inRoot(root, "openlup-core-v1.2.0/package-lock.json"), "{}\n"))).toThrow("starter_carrier_file_added");
  });
  it("G8: a new directory is additions under the same rule", () => {
    expect(() => guard(snapshotOnly, (root) => put(root, `${STARTER_CARRIER_ROOT}/openlup-core-v1.3.0/snapshot.json`, validSnapshot("1.3.0")))()).not.toThrow();
    expect(() => guard(snapshotOnly, (root) => { for (const [file, bytes] of Object.entries({ "snapshot.json": validSnapshot("1.3.0"), ...pair }))
      put(root, `${STARTER_CARRIER_ROOT}/openlup-core-v1.3.0/${file}`, bytes); })()).not.toThrow();
    expect(guard(snapshotOnly, (root) => put(root, `${STARTER_CARRIER_ROOT}/openlup-core-v1.3.0/manifest.json`, "{}\n"))).toThrow("starter_carrier_pair_incomplete");
    expect(guard(snapshotOnly, (root) => put(root, `${STARTER_CARRIER_ROOT}/openlup-core-v1.3.0/extra.txt`, "x\n"))).toThrow("starter_carrier_file_added");
    expect(guard(snapshotOnly, (root) => put(root, `${STARTER_CARRIER_ROOT}/openlup-core-v1.3.0/nested/snapshot.json`, "x\n"))).toThrow("starter_carrier_file_added");
  });
  it("G9: no release-inputs at the base admits the additions", () => {
    expect(() => guard(null, (root) => put(root, `${STARTER_CARRIER_ROOT}/openlup-core-v1.3.0/snapshot.json`, validSnapshot("1.3.0")))()).not.toThrow();
  });
  it("G10: allows an unchanged carrier tree", () => {
    expect(guard(snapshotOnly, (root) => put(root, "README.md", "changed elsewhere\n"))()).toEqual([]);
  });
  it("G11: refuses an unreadable base (fail closed)", () => {
    const root = temporary("starter-carrier-guard-");
    git(root, "init", "-q", "--initial-branch=main");
    put(root, "README.md", "x\n");
    const head = commit(root);
    expect(() => assertStarterCarriersAppendOnly(root, "0".repeat(40), head)).toThrow("starter_carrier_base_unreadable");
  });
  it("G13: a push compares carriers with its pre-push commit and refuses a whitespace-only change", () => {
    const root = temporary("starter-carrier-push-");
    git(root, "init", "-q", "--initial-branch=main");
    put(root, `${STARTER_CARRIER_ROOT}/openlup-core-v0.43.0/manifest.json`, "{}\n");
    put(root, `${STARTER_CARRIER_ROOT}/openlup-core-v0.43.0/package-lock.json`, "{}\n");
    const before = commit(root, "base");
    put(root, `${STARTER_CARRIER_ROOT}/openlup-core-v0.43.0/manifest.json`, "{ }\n");
    const head = commit(root, "head");
    const eventPath = join(temporary("starter-carrier-event-"), "event.json");
    writeFileSync(eventPath, JSON.stringify({ repository: { full_name: "openlup/openlup", private: false }, before, after: head }));
    const base = resolveDocumentationBase(root, { env: { GITHUB_ACTIONS: "true", GITHUB_REPOSITORY: "openlup/openlup", GITHUB_EVENT_NAME: "push",
      GITHUB_EVENT_PATH: eventPath, GITHUB_SHA: head, PATH: processEnv.PATH } });
    expect(base).toMatchObject({ base: before, provenance: "push" });
    expect(() => assertComparisonBase(root, base, () => {})).toThrow("starter_carrier_file_changed");
    expect(() => assertComparisonBase(root, { ...base, base: "f".repeat(40) }, () => {})).toThrow("starter_carrier_base_unreadable");
  });
  it("G14: a base equal to HEAD still runs the carrier guard before any early return", () => {
    const root = temporary("starter-carrier-head-base-");
    git(root, "init", "-q", "--initial-branch=main");
    put(root, `${STARTER_CARRIER_ROOT}/openlup-core-v0.43.0/manifest.json`, "{}\n");
    put(root, `${STARTER_CARRIER_ROOT}/openlup-core-v0.43.0/package-lock.json`, "{}\n");
    const head = commit(root, "head");
    const lines: string[] = [];
    assertComparisonBase(root, { base: head, head, provenance: "explicit" }, (line) => lines.push(line));
    expect(lines).toContain(`- append-only starter carriers: ${head}..${head}`);
  });
  it("G12: this change's carriers are allowed over the base that held only the 0.43.0 pair", () => {
    const current = join(repository, STARTER_CARRIER_ROOT);
    const files = Object.fromEntries(readdirSync(current).flatMap((name) => readdirSync(join(current, name))
      .map((file) => [`${name}/${file}`, readFileSync(join(current, name, file), "utf8")])));
    const base = Object.fromEntries(Object.entries(files).filter(([path]) => /^openlup-core-v0\.43\.0\/(?:manifest|package-lock)\.json$/u.test(path)));
    expect(Object.keys(base)).toHaveLength(2);
    expect(() => guard(base, (root) => { for (const [path, bytes] of Object.entries(files)) put(root, `${STARTER_CARRIER_ROOT}/${path}`, bytes); })()).not.toThrow();
  });

  it("allows refreshing snapshot.json for an untagged prepared version matching packages/core/package.json and refuses once tagged, paired, deleted, or mode-changed", () => {
    const version = "1.5.0";
    const tag = `openlup-core-v${version}`;
    const snapRel = `${STARTER_CARRIER_ROOT}/${tag}/snapshot.json`;

    const setupPreparedRepo = (extraBase: Record<string, string> = {}) => {
      const root = temporary("starter-carrier-prepared-");
      git(root, "init", "-q", "--initial-branch=main");
      put(root, "packages/core/package.json", { name: "@openlup/core", version });
      put(root, snapRel, validSnapshot(version, { "lib/a.ts": "a1\n", "ownership.json": `${JSON.stringify(carrierOwnership)}\n` }));
      for (const [path, bytes] of Object.entries(extraBase)) put(root, `${STARTER_CARRIER_ROOT}/${path}`, bytes);
      const before = commit(root, "base");
      return { root, before };
    };

    // 1. Untagged prepared snapshot refresh passes with observation.
    const allowed = setupPreparedRepo();
    put(allowed.root, snapRel, validSnapshot(version, { "lib/a.ts": "a2\n", "ownership.json": `${JSON.stringify(carrierOwnership)}\n` }));
    const allowedHead = commit(allowed.root, "refresh prepared snapshot");
    expect(assertStarterCarriersAppendOnly(allowed.root, allowed.before, allowedHead)).toEqual([`refreshed prepared ${snapRel}`]);

    // 2. Once the release tag exists, changing snapshot.json throws starter_carrier_file_changed.
    git(allowed.root, "tag", tag, allowed.before);
    expect(() => assertStarterCarriersAppendOnly(allowed.root, allowed.before, allowedHead)).toThrow("starter_carrier_file_changed");

    // 2b. A drifted tagged snapshot may return to exactly its tag's blob, and to nothing else.
    expect(assertStarterCarriersAppendOnly(allowed.root, allowedHead, allowed.before)).toEqual([`restored tagged ${snapRel}`]);
    put(allowed.root, snapRel, validSnapshot(version, { "lib/a.ts": "a9\n", "ownership.json": `${JSON.stringify(carrierOwnership)}\n` }));
    const otherHead = commit(allowed.root, "replace drifted snapshot with other bytes");
    expect(() => assertStarterCarriersAppendOnly(allowed.root, allowedHead, otherHead)).toThrow("starter_carrier_file_changed");

    // 2c. A tag whose snapshot.json is not a 100644 blob admits no restore, even with the same bytes.
    const exec = setupPreparedRepo();
    chmodSync(join(exec.root, snapRel), 0o755);
    git(exec.root, "tag", tag, commit(exec.root, "executable tagged snapshot"));
    chmodSync(join(exec.root, snapRel), 0o644);
    const tagged = readFileSync(join(exec.root, snapRel), "utf8");
    put(exec.root, snapRel, validSnapshot(version, { "lib/a.ts": "drift\n", "ownership.json": `${JSON.stringify(carrierOwnership)}\n` }));
    const execBase = commit(exec.root, "drifted regular snapshot");
    writeFileSync(join(exec.root, snapRel), tagged);
    const execHead = commit(exec.root, "tag bytes as a regular file");
    expect(() => assertStarterCarriersAppendOnly(exec.root, execBase, execHead)).toThrow("starter_carrier_file_changed");

    // 3. Mode change on an untagged prepared snapshot.json throws starter_carrier_file_changed.
    const modeChanged = setupPreparedRepo();
    chmodSync(join(modeChanged.root, snapRel), 0o755);
    const modeHead = commit(modeChanged.root, "chmod prepared snapshot");
    expect(() => assertStarterCarriersAppendOnly(modeChanged.root, modeChanged.before, modeHead)).toThrow("starter_carrier_file_changed");

    // 4. Deleting an untagged prepared snapshot.json still throws starter_carrier_file_deleted.
    const deleted = setupPreparedRepo();
    rmSync(join(deleted.root, snapRel));
    const deletedHead = commit(deleted.root, "delete prepared snapshot");
    expect(() => assertStarterCarriersAppendOnly(deleted.root, deleted.before, deletedHead)).toThrow("starter_carrier_file_deleted");

    // 5. Presence of manifest.json / package-lock.json in base or head refuses snapshot.json changes.
    const pairedBase = setupPreparedRepo(within(tag, pair));
    put(pairedBase.root, snapRel, validSnapshot(version, { "lib/a.ts": "a3\n", "ownership.json": `${JSON.stringify(carrierOwnership)}\n` }));
    const pairedBaseHead = commit(pairedBase.root, "change paired snapshot");
    expect(() => assertStarterCarriersAppendOnly(pairedBase.root, pairedBase.before, pairedBaseHead)).toThrow("starter_carrier_file_changed");

    const pairedAfter = setupPreparedRepo();
    put(pairedAfter.root, snapRel, validSnapshot(version, { "lib/a.ts": "a4\n", "ownership.json": `${JSON.stringify(carrierOwnership)}\n` }));
    for (const [file, bytes] of Object.entries(pair)) put(pairedAfter.root, `${STARTER_CARRIER_ROOT}/${tag}/${file}`, bytes);
    const pairedAfterHead = commit(pairedAfter.root, "change snapshot while adding pair");
    expect(() => assertStarterCarriersAppendOnly(pairedAfter.root, pairedAfter.before, pairedAfterHead)).toThrow("starter_carrier_file_changed");
  });
});

// ---------------------------------------------------------------------------------------------
describe("committed carriers (B1)", () => {
  it("every directory under release-inputs passes check, and a planted invalid file fails", () => {
    const names = checkStarterCarriers(repository);
    expect(names).toEqual(readdirSync(join(repository, STARTER_CARRIER_ROOT)).sort());
    expect(names.length).toBeGreaterThanOrEqual(5);
    for (const name of names) expect(existsSync(join(repository, STARTER_CARRIER_ROOT, name, "snapshot.json"))).toBe(true);
    const coreVersion = (JSON.parse(readFileSync(join(repository, "packages/core/package.json"), "utf8")) as { version: string }).version;
    const currentTag = `openlup-core-v${coreVersion}`;
    // Current core version may hold snapshot.json alone between tagging and its post-qualification carrier PR (DISTRIBUTION_EVIDENCE.md).
    const pairTags = names.filter((name) =>
      !["openlup-core-v1.1.0", "openlup-core-v1.2.0", "openlup-core-v1.3.0", "openlup-core-v1.4.0", "openlup-core-v1.5.0", "openlup-core-v1.5.1"].includes(name)
      && name !== currentTag);
    expect(pairTags).toContain("openlup-core-v1.12.0");
    for (const name of pairTags) {
      expect(existsSync(join(repository, STARTER_CARRIER_ROOT, name, "manifest.json")), `${name} missing manifest.json`).toBe(true);
      expect(existsSync(join(repository, STARTER_CARRIER_ROOT, name, "package-lock.json")), `${name} missing package-lock.json`).toBe(true);
    }
    if (names.includes(currentTag)) {
      const hasManifest = existsSync(join(repository, STARTER_CARRIER_ROOT, currentTag, "manifest.json"));
      const hasLock = existsSync(join(repository, STARTER_CARRIER_ROOT, currentTag, "package-lock.json"));
      expect(hasManifest, `${currentTag} must retain manifest.json and package-lock.json together`).toBe(hasLock);
    }
    const copy = temporary("starter-carrier-b1-");
    for (const path of ["packages/core/package.json", "examples/neutral-store/ownership.json"]) put(copy, path, readFileSync(join(repository, path)));
    cpSync(join(repository, STARTER_CARRIER_ROOT), join(copy, STARTER_CARRIER_ROOT), { recursive: true });
    expect(checkStarterCarriers(copy)).toEqual(names);
    const planted = join(copy, STARTER_CARRIER_ROOT, names[0]!, "snapshot.json");
    writeFileSync(planted, readFileSync(planted, "utf8").replace("\n}\n", "}\n"));
    expect(() => checkStarterCarriers(copy)).toThrow("starter_carrier_snapshot_encoding");
  });

  it("verifies an untagged prepared carrier matching packages/core version against HEAD and fails closed on stale or historical untagged carriers", () => {
    const fixture = sourceTree();
    const tag = `openlup-core-v${setVersion}`;
    const rel = `release-inputs/${tag}/snapshot.json`;
    const ownership = JSON.parse(readFileSync(join(fixture.tree, "examples/neutral-store/ownership.json"), "utf8")) as { sourceOnly: string[] };
    ownership.sourceOnly.push(rel);
    put(fixture.tree, "examples/neutral-store/ownership.json", ownership);
    commit(fixture.tree, "list prepared carrier");
    const generated = treeSnapshot(fixture, { candidate: true });
    put(fixture.tree, `${STARTER_CARRIER_ROOT}/${tag}/snapshot.json`, generated);
    commit(fixture.tree, "commit prepared candidate snapshot");

    const lines: string[] = [];
    verifyCommittedSnapshots(fixture.tree, (line) => lines.push(line));
    expect(lines).toEqual([expect.stringMatching(new RegExp(`^${tag}: matches prepared HEAD; one-byte control refused at `))]);

    // Modifying a managed file without refreshing the prepared snapshot must be refused.
    put(fixture.tree, "examples/neutral-store/lib/a.ts", "export const a = 2;\n");
    commit(fixture.tree, "stale managed edit");
    expect(() => verifyCommittedSnapshots(fixture.tree, () => {})).toThrow("starter_snapshot_differs");

    // Restoring the managed file passes again, while a retained pair without a tag still fails closed.
    put(fixture.tree, "examples/neutral-store/lib/a.ts", "export const a = 1;\n");
    commit(fixture.tree, "restore managed file");
    const ownership2 = JSON.parse(readFileSync(join(fixture.tree, "examples/neutral-store/ownership.json"), "utf8")) as { sourceOnly: string[] };
    ownership2.sourceOnly.push(`release-inputs/${tag}/manifest.json`, `release-inputs/${tag}/package-lock.json`);
    put(fixture.tree, "examples/neutral-store/ownership.json", ownership2);
    commit(fixture.tree, "list pair in ownership");
    const regenerated = treeSnapshot(fixture, { candidate: true });
    put(fixture.tree, `${STARTER_CARRIER_ROOT}/${tag}/snapshot.json`, regenerated);
    put(fixture.tree, `${STARTER_CARRIER_ROOT}/${tag}/manifest.json`, "{}\n");
    put(fixture.tree, `${STARTER_CARRIER_ROOT}/${tag}/package-lock.json`, "{}\n");
    commit(fixture.tree, "untagged retained pair");
    expect(() => verifyCommittedSnapshots(fixture.tree, () => {})).toThrow("starter_snapshot_tag_missing");

    // An older historical carrier whose tag is absent must still fail closed with starter_snapshot_tag_missing.
    const olderTag = "openlup-core-v0.40.0";
    const olderFixture = sourceTree();
    const olderOwnership = JSON.parse(readFileSync(join(olderFixture.tree, "examples/neutral-store/ownership.json"), "utf8")) as { sourceOnly: string[] };
    olderOwnership.sourceOnly.push(`release-inputs/${olderTag}/snapshot.json`);
    put(olderFixture.tree, "examples/neutral-store/ownership.json", olderOwnership);
    put(olderFixture.tree, `${STARTER_CARRIER_ROOT}/${olderTag}/snapshot.json`, validSnapshot("0.40.0"));
    commit(olderFixture.tree, "untagged historical carrier");
    expect(() => verifyCommittedSnapshots(olderFixture.tree, () => {})).toThrow("starter_snapshot_tag_missing");
  });
});

const preparedTag = `openlup-core-v${setVersion}`;
const preparedPath = `${STARTER_CARRIER_ROOT}/${preparedTag}/snapshot.json`;
const managedPage = "examples/neutral-store/lib/a.ts";
const refreshCommand = "node --experimental-strip-types scripts/packages/starter-carrier.ts refresh-prepared";

function preparedTree() {
  const fixture = sourceTree(), { tree, ownership } = fixture;
  (ownership.sourceOnly as string[]).push(`release-inputs/${preparedTag}/snapshot.json`);
  put(tree, "examples/neutral-store/ownership.json", ownership);
  commit(tree, "list prepared snapshot");
  put(tree, preparedPath, treeSnapshot(fixture, { candidate: true }));
  const base = commit(tree, "prepared snapshot");
  git(tree, "update-ref", "refs/remotes/origin/main", base);
  put(tree, managedPage, "export const a = 2;\n");
  commit(tree, "stale managed page");
  return { ...fixture, base, path: join(tree, preparedPath) };
}

function fileState(directory: string): unknown[] {
  return readdirSync(directory).filter((name) => name !== ".git").sort().map((name) => {
    const path = join(directory, name), stat = lstatSync(path);
    const content = stat.isSymbolicLink() ? readlinkSync(path) : stat.isDirectory() ? fileState(path) : sha256(readFileSync(path));
    return [name, stat.mode, content];
  });
}
const indexBytes = (tree: string) => readFileSync(resolve(tree, git(tree, "rev-parse", "--git-path", "index")));

describe("refresh-prepared", () => {
  it("DH3-1: atomically refreshes only the current snapshot from a direct page and mapped template, then leaves equal bytes alone", () => {
    const fixture = preparedTree(), { tree, base, path } = fixture;
    put(tree, "examples/neutral-store/README.template.md", "Updated template\n");
    commit(tree, "change mapped template");
    const expected = treeSnapshot(fixture, { candidate: true });
    put(tree, "unrelated.txt", "leave unchanged\n");
    git(tree, "add", "unrelated.txt");
    put(tree, "unrelated.txt", "leave unstaged edit too\n");
    const before = indexBytes(tree);
    const old = lstatSync(path);
    const result = run(["refresh-prepared", "--base", base], tree);
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(indexBytes(tree)).toEqual(before);
    expect(git(tree, "diff", "--name-only")).toBe(`${preparedPath}\nunrelated.txt`);
    expect(git(tree, "status", "--short").split("\n")).toEqual([`M ${preparedPath}`, "AM unrelated.txt"]);
    expect(readFileSync(join(tree, "unrelated.txt"), "utf8")).toBe("leave unstaged edit too\n");
    const refreshed = lstatSync(path);
    expect(refreshed.ino).not.toBe(old.ino);
    expect(refreshed.mode).toBe(old.mode);
    expect(sha256(readFileSync(path))).toBe(sha256(expected));
    git(tree, "commit", "-qm", "refresh snapshot only", "--", preparedPath);
    expect(assertStarterCarriersAppendOnly(tree, base, "HEAD")).toEqual([`refreshed prepared ${preparedPath}`]);
    const verified = run(["verify-committed"], tree);
    expect(verified.stderr).toBe("");
    expect(verified.status).toBe(0);
    expect(verified.stdout).toContain("matches prepared HEAD; one-byte control refused at");
    const noOpIndex = indexBytes(tree);
    const noOp = run(["refresh-prepared"], tree);
    expect(noOp.status).toBe(0);
    expect(noOp.stdout).toContain("unchanged");
    expect(lstatSync(path)).toMatchObject({ ino: refreshed.ino, mtimeMs: refreshed.mtimeMs, mode: refreshed.mode });
    expect(indexBytes(tree)).toEqual(noOpIndex);
    const usage = run(["refresh-prepared", "--out", "elsewhere.json"], tree);
    expect(usage.status).toBe(2);
    expect(usage.stderr).toContain("Stacked branches pass --base <commit>");
  });

  it("A1/B2: refuses assume-unchanged or skip-worktree on extraction inputs and the snapshot", () => {
    const { tree, base } = preparedTree();
    const source = readFileSync(join(tree, managedPage), "utf8");
    for (const flag of ["assume-unchanged", "skip-worktree"]) {
      for (const path of [managedPage, preparedPath]) {
        git(tree, "update-index", `--${flag}`, "--", path);
        if (path === managedPage) put(tree, path, `${source}// hidden unstaged edit\n`);
        expect(git(tree, "status", "--porcelain")).toBe("");
        const before = fileState(tree), index = indexBytes(tree);
        const result = run(["refresh-prepared", "--base", base], tree);
        expect(result.status, `${flag} on ${path}: ${result.stderr}`).toBe(1);
        expect(result.stderr).toContain("starter_carrier_refresh_refused");
        expect(result.stderr).toContain(path);
        expect(fileState(tree)).toEqual(before);
        expect(indexBytes(tree)).toEqual(index);
        if (path === managedPage) put(tree, path, source);
        git(tree, "update-index", `--no-${flag}`, "--", path);
      }
    }
  });

  it("A2: verifies and refreshes the original HEAD despite a replacement ref", () => {
    const fixture = preparedTree(), { tree, base, path } = fixture;
    const expected = treeSnapshot(fixture, { candidate: true });
    git(tree, "replace", "HEAD", base);

    const verified = run(["verify-committed", "--if-prepared", "--base", base], tree);
    expect.soft(verified.status, verified.stdout).toBe(1);
    expect.soft(verified.stderr).toContain("differs at lib/a.ts");
    const refreshed = run(["refresh-prepared", "--base", base], tree);
    expect(refreshed.status, refreshed.stderr).toBe(0);
    expect(refreshed.stdout).toContain("refreshed");
    expect(readFileSync(path, "utf8")).toBe(expected);
  });

  it("B1: isolates the extractor from a caller index pointing at the checkout", () => {
    const fixture = preparedTree(), { tree, base, path } = fixture;
    const expected = treeSnapshot(fixture, { candidate: true });
    const indexPath = git(tree, "rev-parse", "--path-format=absolute", "--git-path", "index");
    const before = sha256(readFileSync(indexPath));

    const result = run(["refresh-prepared", "--base", base], tree, { GIT_INDEX_FILE: indexPath });
    expect(sha256(readFileSync(indexPath))).toBe(before);
    expect(result.status, result.stderr).toBe(0);
    expect(readFileSync(path, "utf8")).toBe(expected);
  });

  type Fixture = ReturnType<typeof preparedTree>;
  const pairPath = `${dirname(preparedPath)}/manifest.json`;
  const cases: Array<[string, string, (fixture: Fixture) => void, useLocalBase?: true]> = [
    ["tagged snapshot-only", "tag already exists", ({ tree }) => { git(tree, "tag", preparedTag); }],
    ["older untagged", "no current snapshot", ({ tree }) => { put(tree, "packages/core/package.json", { version: "0.42.0" }); commit(tree); }],
    ["no snapshot", "no current snapshot", ({ tree, path }) => { rmSync(path); commit(tree); }],
    ["pair at HEAD", "pair member", ({ tree }) => { put(tree, pairPath, "{}"); commit(tree); }],
    ["pair at base", "pair member", (fixture) => {
      const { tree } = fixture;
      put(tree, pairPath, "{}"); fixture.base = commit(tree);
      rmSync(join(tree, pairPath)); commit(tree);
    }],
    ["non-commit tag", "starter_carrier_tag_unreadable", ({ tree }) => {
      git(tree, "update-ref", `refs/tags/${preparedTag}`, git(tree, "rev-parse", `HEAD:${preparedPath}`));
    }],
    ["unreadable tag query", "starter_carrier_tag_unreadable", ({ tree }) => {
      put(join(tree, ".git"), `refs/tags/${preparedTag}`, "broken ref\n");
    }],
    ["missing local comparison", "fix: run git fetch origin main --tags", ({ tree }) => { git(tree, "update-ref", "-d", "refs/remotes/origin/main"); }, true],
    ["unreadable explicit base", "fix: run git fetch origin main --tags", (fixture) => { fixture.base = "--missing-comparison-ref"; }],
    ["executable blob at HEAD", "100644", ({ tree, path }) => { chmodSync(path, 0o755); commit(tree); }],
    ["executable blob at base", "100644", (fixture) => {
      const { tree, path } = fixture;
      chmodSync(path, 0o755); fixture.base = commit(tree);
      chmodSync(path, 0o644); commit(tree);
    }],
    ["executable destination", "non-executable", ({ path }) => { chmodSync(path, 0o755); }],
    ["symlink destination", "regular file", ({ path }) => {
      renameSync(path, `${path}.saved`); symlinkSync("snapshot.json.saved", path);
    }],
    ["symlink ancestor", "real directory", ({ tree, path }) => {
      renameSync(dirname(path), join(tree, "moved-carrier")); symlinkSync(join(tree, "moved-carrier"), dirname(path));
    }],
    ["untracked pair", "pair member", ({ tree }) => { put(tree, pairPath, "{}"); }],
    ["ignored pair", "pair member", ({ tree }) => { put(tree, `${dirname(preparedPath)}/package-lock.json`, "{}"); }],
    ["unstaged target", "pending edits", ({ tree }) => { put(tree, preparedPath, "pending"); }],
    ["staged target", "pending edits", ({ tree }) => { put(tree, preparedPath, "pending"); git(tree, "add", preparedPath); }],
    ["unstaged mapped source", "commit the pending edits", ({ tree }) => { put(tree, "examples/neutral-store/README.template.md", "pending"); }],
    ["staged source", "commit the pending edits", ({ tree }) => { put(tree, managedPage, "pending"); git(tree, "add", managedPage); }],
    ["extraction failure", "starter_snapshot_extraction_failed", ({ tree }) => {
      put(tree, "examples/neutral-store/extract.mjs", "throw new Error('fixture extraction refused');\n"); commit(tree);
    }],
  ];
  it.each(cases)("DH3-2: refuses %s without changing output, index or mode", (_name, message, plant, useLocalBase) => {
    const fixture = preparedTree(), { tree } = fixture;
    plant(fixture);
    const before = fileState(tree), index = indexBytes(tree), head = git(tree, "rev-parse", "HEAD");
    const result = run(useLocalBase ? ["refresh-prepared"] : ["refresh-prepared", "--base", fixture.base], tree);
    expect(result.status, result.stderr).toBe(1);
    expect(result.stderr).toContain(message);
    expect(fileState(tree)).toEqual(before);
    expect(indexBytes(tree)).toEqual(index);
    expect(git(tree, "rev-parse", "HEAD")).toBe(head);
  });
});

it("DH3-3: mixed mismatches give each carrier its own remedy and the printed refresh clears prepared drift", () => {
  const fixture = sourceTree(), { tree, ownership } = fixture;
  const newer = "0.42.0", newerTag = `openlup-core-v${newer}`, newerPath = `${STARTER_CARRIER_ROOT}/${newerTag}/snapshot.json`;
  (ownership.sourceOnly as string[]).push(`release-inputs/${preparedTag}/snapshot.json`, `release-inputs/${preparedTag}/manifest.json`,
    `release-inputs/${preparedTag}/package-lock.json`, `release-inputs/${newerTag}/snapshot.json`);
  put(tree, "examples/neutral-store/ownership.json", ownership);
  git(tree, "tag", preparedTag, commit(tree, "released source"));
  const released = treeSnapshot(fixture);
  const { manifest, lockfile } = inputs(fixture);
  put(tree, preparedPath, released);
  put(tree, `${dirname(preparedPath)}/manifest.json`, readFileSync(manifest));
  put(tree, `${dirname(preparedPath)}/package-lock.json`, readFileSync(lockfile));
  git(tree, "add", "-f", `${dirname(preparedPath)}/package-lock.json`);
  for (const row of realConfig.packages) put(tree, `${row.directory}/package.json`, { name: row.name, version: newer });
  commit(tree, "prepare next version");
  put(tree, newerPath, treeSnapshot(fixture, { candidate: true }));
  git(tree, "update-ref", "refs/remotes/origin/main", commit(tree, "both snapshots"));
  put(tree, preparedPath, released.replace("a = 1", "a = 9"));
  put(tree, managedPage, "export const a = 2;\n");
  commit(tree, "plant both differences");

  const mixed = run(["verify-committed"], tree);
  expect(mixed.status).toBe(1);
  expect(mixed.stdout.trim().split("\n")).toEqual([preparedTag, newerTag].map((tag) =>
    expect.stringContaining(`${tag}: differs at lib/a.ts; one-byte control refused at `)));
  expect(mixed.stderr).toContain(`fix: ${preparedTag}: investigate the tag and the extractor; committed carriers never change`);
  const fix = mixed.stderr.split("\n").find((line) => line.includes(refreshCommand) && line.includes("fix:"));
  expect(fix).toContain(`${newerTag}: run ${refreshCommand} and commit the refreshed snapshot with the starter change`);
  const repair = fix!.slice(fix!.indexOf(refreshCommand)).split(" and commit")[0]!.split(" ").slice(3);
  expect(run(repair, tree).status).toBe(0);
  commit(tree, "follow prepared remedy");
  const remaining = run(["verify-committed"], tree);
  expect(remaining.status).toBe(1);
  expect(remaining.stderr).toContain(`starter_snapshot_differs: ${preparedTag}: differs at lib/a.ts`);
  expect(remaining.stderr).not.toContain(newerTag);
  expect(remaining.stdout).toContain(`${newerTag}: matches prepared HEAD; one-byte control refused at`);
  put(tree, preparedPath, released);
  commit(tree, "restore released bytes");
  expect(run(["verify-committed"], tree).status).toBe(0);
});

it("binds starter follow-up to a successful first attempt and the tagged integration", () => {
  const repository = { full_name: "openlup/openlup" };
  const run = { id: 1, run_attempt: 1, conclusion: "success", path: ".github/workflows/registry-tutorial.yml",
    event: "workflow_run", head_branch: "main", repository, head_repository: repository };
  const pass = { result: "PASS" };
  const proof = { tag: "openlup-core-v1.26.0", tagCommit: "a".repeat(40), ...pass, upgrade: pass, schemaUpgrade: pass, canary: pass };
  const check = (input = run, receipt = proof) => assertFollowUp(input, 1, proof.tag, proof.tagCommit, receipt);
  check();
  check({ ...run, event: "workflow_dispatch" });
  for (const patch of [{ id: 2 }, { run_attempt: 2 }, { conclusion: "failure" }, { head_branch: "topic" }, { path: "other" },
    { head_repository: { full_name: "other/repo" } }]) expect(() => check({ ...run, ...patch })).toThrow(/unverified/u);
  for (const patch of [{ tagCommit: "b".repeat(40) }, { tag: "other" }, { canary: { result: "FAIL" } }]) {
    expect(() => check(run, { ...proof, ...patch })).toThrow(/qualification/u);
  }
});

it("checks all three carrier digests before writing release inputs", () => {
  const tree = temporary("carrier-bytes-"), tag = "openlup-core-v1.26.0";
  const names = ["snapshot.json", "manifest.json", "package-lock.json"];
  const proof = { directory: STARTER_CARRIER_ROOT + "/" + tag, snapshotSha256: sha256(Buffer.from("snapshot.json")),
    manifestSha256: sha256(Buffer.from("manifest.json")), lockfileSha256: sha256(Buffer.from("package-lock.json")) };
  for (const name of names) put(tree, name, name);
  expect(() => checkFollowUpBytes(tree, tag, undefined)).toThrow(/missing carrier/u);
  checkFollowUpBytes(tree, tag, proof);
  for (const name of names) {
    put(tree, name, "altered");
    expect(() => checkFollowUpBytes(tree, tag, proof)).toThrow(/digest mismatch/u);
    put(tree, name, name);
  }
});

it("refuses a dirty follow-up base even with untracked files hidden by Git", () => {
  const tree = temporary("dirty-base-"), tag = "openlup-core-v1.26.0";
  git(tree, "init", "-q");
  commit(tree);
  git(tree, "tag", tag);
  git(tree, "config", "status.showUntrackedFiles", "no");
  put(tree, "unexpected-file", "local");
  expect(git(tree, "status", "--porcelain")).toBe("");
  const result = run(["prepare-from-run", tag, "1"], tree, { GH_HOST: "offline.invalid", PATH: dirname(process.execPath) + ":/usr/bin:/bin" });
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("clean checkout");
  expect(readFileSync(join(tree, "unexpected-file"), "utf8")).toBe("local");
});

it("uses only fixed GitHub CLI locations and refuses a missing installation", () => {
  const tried: string[] = [];
  expect(() => githubExecutable(path => { tried.push(path); return false; })).toThrow(/manual fallback/u);
  expect(tried.length).toBeGreaterThan(0);
  for (const executable of tried) {
    expect(resolve(executable)).toBe(executable);
    expect(githubExecutable(path => path === executable)).toBe(executable);
  }
});

it("binds the release claims to the published pair, rollback, canary and both workflow attestations", () => {
  const work = temporary("follow-up-"), tag = "openlup-core-v1.2.0", sha = "a".repeat(40), repository = { full_name: "openlup/openlup" };
  const run = { id: 1, run_attempt: 1, conclusion: "success", path: ".github/workflows/registry-tutorial.yml", head_sha: sha,
    event: "workflow_run", head_branch: "main", repository, head_repository: repository };
  const version = "1.2.0", packages = ["core", "outbox", "platform"].map(key => ({ name: "@openlup/" + key, version, integrity: sha512(key) }));
  const manifest = JSON.stringify({ schemaVersion: 2, commit: sha, packages });
  const lock = JSON.stringify({ packages: Object.fromEntries(packages.map(row => ["node_modules/" + row.name, row])) });
  for (const [file, bytes] of Object.entries({ "manifest.json": manifest, "package-lock.json": lock, "snapshot.json": "{}" }))
    put(work, "starter-carrier/" + tag + "/" + file, bytes);
  const pass = { result: "PASS" }, to = { ...pass, tag, setVersion: version, tagCommit: sha };
  const from = { ...pass, tag: "openlup-core-v1.1.0", setVersion: "1.1.0", tagCommit: "b".repeat(40) };
  const name = "ghcr.io/openlup/neutral-store-starter", manifestDigest = "sha256:" + sha256("image");
  const settings = ["openlup", "settings", "--app", "./owned/settings-host.ts"];
  const installed = [["git", "rev-parse", "--show-toplevel"], ["git", "ls-files", "--error-unmatch", "package-lock.json"],
    ["npm", "ci", "--ignore-scripts", "--no-audit", "--fund=false"],
    ["npm", "audit", "signatures", "--json", "--include-attestations", "--workspaces=null", "--prefix", "/tmp/application"],
    [...settings, "check", "--json"], [...settings, "list", "--goal", "free shipping"],
    ["npm", "test"], ["npm", "run", "typecheck"], ["npm", "run", "build"], ["node", "--experimental-strip-types", "--test", "browser/dev-loop.proof.ts"]];
  const source = (release: typeof to) => [
    ["git", "rev-parse", "refs/tags/" + release.tag + "^{commit}"],
    ["git", "archive", "--format=tar", "--output=/tmp/source.tar", "refs/tags/" + release.tag],
    ["tar", "-xf", "/tmp/source.tar", "-C", "/tmp/source"],
    ["npm", "install", "--package-lock-only", "--ignore-scripts", "--no-audit", "--fund=false"],
    ["node", "/tmp/extract.mjs", "/tmp/application", "--source", "/tmp/neutral-store", "--mode", "released", "--set-version",
      release.setVersion, "--source-revision", release.tagCommit, "--manifest", "/tmp/manifest.json", "--lockfile", "/tmp/package-lock.json"]];
  const record = (command: string[]) => ({ ...pass, command });
  const checks = [["npm", "--version"], ...source(to), ...installed, ["node", "--input-type=module", "-e", "import pg from 'pg'; import { env } from 'node:process'; const pool = new pg.Pool({ connectionString: env.OPENLUP_QUALIFICATION_DATABASE_URL }); try { const {rows} = await pool.query('show server_version_num'); if (Math.floor(Number(rows[0].server_version_num) / 10000) !== 17) throw new Error('qualification requires PostgreSQL 17'); } finally { await pool.end(); }"]].map(record);
  const phases = ["migrate-owned-contracts", "customize-owned", "plan", "managed-conflict", "interrupt-and-refuse",
    "resume", "replay", "installed-application-and-owned-bytes"].map(name => ({ ...pass, name }));
  const ref = "refs/tags/" + from.tag;
  const commands = [["npm", "--version"], ...packages.map(pkg => ["npm", "view", pkg.name, "versions", "--json"]),
    ["git", "ls-remote", "--tags", "origin", "refs/tags/openlup-core-v*"],
    ["git", "fetch", "--no-tags", "--depth=1", "origin", ref + ":" + ref], ["git", "rev-parse", from.tag + "^{commit}"],
    ...source(from), ...installed, ...source(to), ...installed, ...installed];
  const upgrade = { ...pass, from, to, phases, checks: commands.map(record) };
  const proof = { ...to, schemaVersion: 1, endedAt: "2026-12-31T23:11:00.000Z", checks,
    extraction: { schemaVersion: 2, mode: "released", sourceRevision: sha, setVersion: version, contentSha256: sha256("content"), lockfileSha256: sha256(lock) },
    starterCarrier: { directory: STARTER_CARRIER_ROOT + "/" + tag, committedSnapshot: "tag", manifestSha256: sha256(manifest),
      lockfileSha256: sha256(lock), snapshotSha256: sha256("{}") },
    packages: packages.map(row => ({ ...row, verificationSource: "npm audit signatures --json --include-attestations", provenanceSha256: sha256(row.name) })),
    upgrade,
    schemaUpgrade: { ...pass, from, to, postgresMajor: 16, compatibleCodeRollback: true },
    canary: { ...pass, upgradeEvidence: ["upgrade", "schemaUpgrade"], imageDigest: manifestDigest, install: pass, journey: pass, recovery: pass },
    image: { name, manifestDigest, publishResult: "refused", registryReadback: null } };
  const receipt = "exact-set-qualification.json", final = "qualified-image-publication/" + receipt;
  const sourceRepositoryURI = "https://github.com/openlup/openlup", runInvocationURI = sourceRepositoryURI + "/actions/runs/1/attempts/1";
  const certificate = { sourceRepositoryURI, runInvocationURI, sourceRepositoryDigest: sha, buildSignerURI: sourceRepositoryURI + "/" + run.path + "@refs/heads/main" };
  const publish = (kind: string) => {
    const statement = { predicateType: "https://slsa.dev/provenance/v1", subject: [{ name, digest: { sha256: sha256(kind) } }],
      predicate: { runDetails: { metadata: { invocationId: runInvocationURI } } } };
    const bundle = JSON.stringify({ dsseEnvelope: { payload: Buffer.from(JSON.stringify(statement)).toString("base64") } });
    put(work, final + "." + kind + ".attestation.json", bundle);
    put(work, final + "." + kind + ".verification.json", [{ verificationResult: { statement, signature: { certificate } } }]);
    return { manifestDigest: "sha256:" + sha256(kind), registryReadback: "sha256:" + sha256(kind), attestation: { ...pass, bundleSha256: sha256(bundle) } };
  };
  const image = { ...proof.image, ...publish("image"), publishResult: "published" }, evidence = publish("evidence");
  const check = (partial = {}, published = {}) => {
    put(work, "exact-set-qualification/" + receipt, { ...proof, ...partial });
    put(work, final, { ...proof, ...partial, image, evidence, ...published });
    return followUpEvidence(work, run, 1, tag, sha);
  };
  expect(check()).toMatchObject({ version, previous: "1.1.0", image: manifestDigest, evidence: evidence.manifestDigest });
  const reused = { ...upgrade, to: { ...to, npmTestSource: "published", reusedPublishedChecks: ["test", "typecheck", "dev-loop"] },
    checks: [...commands.slice(0, -14), ["npm", "run", "build"], ...installed].map(record) };
  expect(check({ upgrade: reused })).toMatchObject({ version });
  const care = [["npx", "--no", "--", "playwright", "install", "chromium"],
    ["node", "lifecycle.mjs", "browser", "browser/acquisition.spec.ts", "--grep", "ask_first_offer_only_after_yes"]];
  const pristine = { phases: phases.filter(row => !["customize-owned", "managed-conflict"].includes(row.name)) };
  const cleanChecks = installed.map(row => row.map(arg => arg === "/tmp/application" ? "/tmp/pristine" : arg));
  for (const variant of [upgrade, reused]) {
    const before = variant.checks.slice(0, -installed.length);
    const withCare = (clean: string[][]) => ({ ...variant, pristine,
      checks: [...before, ...[...clean, ...care, ...installed, ...care].map(record)] });
    expect(check({ upgrade: withCare(cleanChecks) })).toMatchObject({ version });
    expect(() => check({ upgrade: withCare(installed) })).toThrow();
    expect(() => check({ upgrade: { ...variant, pristine } })).toThrow();
  }
  for (const name of phases.map(row => row.name))
    expect(() => check({ upgrade: { ...upgrade, phases: phases.filter(row => row.name !== name) } })).toThrow();
  for (const patch of [{ endedAt: null }, { endedAt: "2027-02-30T00:00:00.000Z" }, { checks: checks.map(() => pass) },
    { checks: checks.with(12, checks[13]!) }, { upgrade: { ...reused, to } }, { upgrade: { ...upgrade, checks: [pass] } },
    { upgrade: { ...upgrade, checks: upgrade.checks.slice(0, -1) } },
    { upgrade: { ...upgrade, pristine: { phases: [{ result: "FAIL" }] } } }])
    expect(() => check(patch)).toThrow();
  for (const patch of [{ checks: [] }, { packages: [] }, { extraction: { ...proof.extraction, mode: "candidate" } },
    { schemaUpgrade: { ...proof.schemaUpgrade, compatibleCodeRollback: false } }, { canary: { ...proof.canary, recovery: {} } }])
    expect(() => check(patch)).toThrow();
  for (const patch of [{ result: "FAIL" }, { image: { ...image, registryReadback: null } }, { evidence: { ...evidence, attestation: {} } }])
    expect(() => check({}, patch)).toThrow();
  for (const suffix of [".attestation.json", ".verification.json"])
    cpSync(join(work, final + ".image" + suffix), join(work, final + ".evidence" + suffix));
  const duplicate = { manifestDigest: image.manifestDigest, registryReadback: image.registryReadback, attestation: image.attestation };
  expect(() => check({}, { evidence: duplicate })).toThrow(/distinct manifest digests/u);
  publish("evidence");
  expect(check()).toMatchObject({ image: manifestDigest, evidence: evidence.manifestDigest });
  put(work, final + ".evidence.attestation.json", "{}");
  expect(() => check()).toThrow(/unverified evidence/u);
});

it("limits release prose to one reviewed paragraph and retains older evidence", () => {
  const facts = { version: "1.28.0", previous: "1.27.0", tag: "openlup-core-v1.28.0", commit: "a".repeat(40),
    id: 1, date: "2027-01-02", image: "sha256:" + sha256("image"), evidence: "sha256:" + sha256("evidence") };
  const docs: Record<string, string> = {
    "README.md": "current npm package set is 1.27.0\npackages/core/docs/guide/upgrade/v1-27-0.md\n[upgrade index](packages/core/docs/guide/upgrade/README.md).\n\nIn 1.27.0, a change.\n\nThe [stability reference]",
    "ROADMAP.md": "Last updated: 2026-12-31 · npm set: 1.27.0\n| Latest npm set | 1.27.0 |\n| Latest qualified stable set | 1.27.0 |\n1.7.0–1.27.0\n| v1-27-shipped-capabilities |",
    "docs/platform/DISTRIBUTION_EVIDENCE.md": "composition: the npm starter, PostgreSQL and the qualified image.\n\nQualification run 53018498485\n1.27.0 is the current qualified stable set.\n",
  };
  const render = (text: string) => followUpDocumentation(path => docs[path]!, "\n## Release summary\n" + text, facts);
  const result = render("New starter features.");
  expect(result[0]!.after).toContain("New starter features.");
  expect(result[1]!.after).toContain("Latest qualified stable set | 1.28.0");
  expect(result[2]!.after).toContain(facts.evidence);
  expect(result[2]!.after).toContain("Qualification run 53018498485");
  expect(result[2]!.after).not.toContain("1.27.0 is the current qualified stable set");
  for (const input of ["[unexpected](url).", "Extra | row.", "A sentence.\n## Release summary\nSecond."])
    expect(() => render(input)).toThrow(/plain release summary/u);
});

it("compares the exact eight regular files without reading the proposed checkout", () => {
  const tree = temporary("shadow-");
  git(tree, "init", "-q");
  const base = commit(tree);
  const files = Array.from({ length: 8 }, (_, i) => ({ path: "file-" + i, bytes: Buffer.from("data-" + i) }));
  for (const file of files) put(tree, file.path, file.bytes);
  const check = (head: string) => shadowFollowUp(tree, base, head, { files, changes: [] });
  const good = commit(tree);
  put(tree, "file-0", "mutation");
  expect(check(good)).toBe(true);
  expect(check(commit(tree))).toBe(false);
  put(tree, "file-0", files[0]!.bytes);
  chmodSync(join(tree, "file-0"), 0o755);
  git(tree, "config", "core.filemode", "true");
  expect(check(commit(tree))).toBe(false);
  chmodSync(join(tree, "file-0"), 0o644);
  put(tree, "package.json", "{}");
  expect(check(commit(tree))).toBe(false);
  rmSync(join(tree, "package.json"));
  rmSync(join(tree, "file-0"));
  symlinkSync("file-1", join(tree, "file-0"));
  expect(check(commit(tree))).toBe(false);
});
