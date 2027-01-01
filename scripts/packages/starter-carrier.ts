/** Builds and verifies starter carriers under release-inputs/ and preserves released carrier files. */
import { execFileSync } from "node:child_process";
import { isDeepStrictEqual } from "node:util";
import { createHash } from "node:crypto";
import { accessSync, chmodSync, constants, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { documentationGit, resolveDocumentationBase } from "../documentation-git.ts";
import { resolveNpmCli } from "../local-toolchain.mjs";
import { isolatedConsumerEnv } from "./pack-manifest-input.ts";
import { decodeStrictUtf8, encodeStarterSnapshot, isStarterSnapshotPath, readStarterCarrierSnapshot, STARTER_SET_VERSION,
  starterSnapshotPaths } from "./starter-snapshot.ts";

export const STARTER_CARRIER_ROOT = "examples/neutral-store/release-inputs";
const SNAPSHOT = "snapshot.json", MANIFEST = "manifest.json", LOCK = "package-lock.json";
const PAIR = [MANIFEST, LOCK] as const;
const CARRIER_NAME = /^openlup-core-v((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))$/u;
const COMMAND = "node --experimental-strip-types scripts/packages/starter-carrier.ts";
const REFRESH = `${COMMAND} refresh-prepared`;
const VERIFY = `${COMMAND} verify-committed`;
const VERIFY_PREPARED = `${VERIFY} --if-prepared`;
const VERIFY_PUBLISHED_PAIRS = `${COMMAND} verify-published-pairs`;
const CORE_MANIFEST = "packages/core/package.json";
const EXTRACTION_INPUTS = [
  "examples/neutral-store", ":(exclude)examples/neutral-store/release-inputs", "scripts/packages/pack-manifest-input.ts",
  "scripts/packages/package-manifest-policy.ts", "config/openlup-packages.json", "package.json",
  ":(glob)packages/*/package.json", ":(glob)**/.gitattributes",
];
const SECTIONS = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"] as const;

/** Every refusal names its code, what was observed, the cause, the fix and the recheck. */
function refuse(code: string, observed: string, cause: string, fix: string, recheck: string): never {
  throw new Error(`${code}: ${observed}\n  observed: ${observed}\n  cause: ${cause}\n  fix: ${fix}\n  recheck: ${recheck}`);
}

const compareVersions = (left: string, right: string): number => {
  const a = left.split(".").map(Number), b = right.split(".").map(Number);
  return a[0]! - b[0]! || a[1]! - b[1]! || a[2]! - b[2]!;
};
const plainObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

// ---------------------------------------------------------------------------------------------
// check: admission of one carrier directory.

/** Admits one directory under release-inputs/ or throws the first refusal of the carrier table. */
export function checkStarterCarrier(root: string, name: string): void {
  const relative = `${STARTER_CARRIER_ROOT}/${name}`, directory = join(root, relative);
  const recheck = `${COMMAND} check ${relative}`;
  const match = CARRIER_NAME.exec(name);
  if (!match) refuse("starter_carrier_name_invalid", relative, "a carrier directory is named openlup-core-v<MAJOR.MINOR.PATCH>",
    "rename the directory to the core tag it carries", recheck);
  const version = match[1]!;
  const core = (JSON.parse(readFileSync(join(root, CORE_MANIFEST), "utf8")) as { version?: unknown }).version;
  if (typeof core !== "string" || !STARTER_SET_VERSION.test(core) || compareVersions(version, core) > 0)
    refuse("starter_carrier_version_unreleased", `${relative} (core package version ${String(core)})`,
      "a carrier is added only for a version that the core package has reached", "remove the directory or prepare it with the release that sets this version", recheck);
  if (!lstatSync(directory).isDirectory()) refuse("starter_carrier_entry_invalid", relative, "a carrier is a directory",
    "replace the entry with a directory that holds the carrier files", recheck);
  const entries = readdirSync(directory, { withFileTypes: true }).sort((left, right) => left.name < right.name ? -1 : left.name > right.name ? 1 : 0);
  const present = new Set<string>();
  for (const entry of entries) {
    const path = `${relative}/${entry.name}`;
    if (!entry.isFile()) refuse("starter_carrier_entry_invalid", path, "a carrier holds only regular files",
      "replace the entry with a regular file or remove it", recheck);
    if (![SNAPSHOT, ...PAIR].includes(entry.name)) refuse("starter_carrier_file_extra", path,
      "a carrier holds only snapshot.json, manifest.json and package-lock.json", "remove the file", recheck);
    try { readFileSync(join(directory, entry.name)); } catch {
      refuse("starter_carrier_entry_invalid", path, "a carrier file must be readable", "restore the committed file and its permissions", recheck);
    }
    present.add(entry.name);
  }
  if (!present.has(SNAPSHOT)) refuse("starter_carrier_snapshot_missing", relative, "every carrier holds the managed-file snapshot of its starter",
    `run ${COMMAND} snapshot --tag ${name} --out ${relative}/${SNAPSHOT}`, recheck);
  if (present.has(MANIFEST) !== present.has(LOCK)) refuse("starter_carrier_pair_incomplete", `${relative} holds only ${present.has(MANIFEST) ? MANIFEST : LOCK}`,
    "the released manifest and lock are added together", "add the other file of the released pair, or remove this one", recheck);
  const snapshotPath = `${relative}/${SNAPSHOT}`;
  let text = "", parsed: unknown;
  try { text = decodeStrictUtf8(readFileSync(join(directory, SNAPSHOT)), snapshotPath); parsed = JSON.parse(text); } catch {
    refuse("starter_carrier_snapshot_unparseable", snapshotPath, "the snapshot is UTF-8 JSON", "regenerate it with the snapshot command", recheck);
  }
  if (`${JSON.stringify(parsed, null, 2)}\n` !== text) refuse("starter_carrier_snapshot_encoding", snapshotPath,
    "the snapshot bytes are not the canonical two-space encoding of their value (duplicate keys, indentation or final newline)",
    "regenerate it with the snapshot command", recheck);
  if (!plainObject(parsed) || Object.keys(parsed).join(",") !== "version,files") refuse("starter_carrier_snapshot_keys",
    `${snapshotPath} keys ${plainObject(parsed) ? Object.keys(parsed).join(", ") : typeof parsed}`,
    "a snapshot holds exactly version and files, in that order; the schema range is derived when an upgrade runs", "regenerate it with the snapshot command", recheck);
  if (parsed.version !== version) refuse("starter_carrier_version_mismatch", `${snapshotPath} version ${String(parsed.version)}`,
    "the snapshot version equals the directory version", "regenerate the snapshot from this directory's tag", recheck);
  const files = parsed.files;
  if (!plainObject(files)) refuse("starter_carrier_snapshot_invalid", `${snapshotPath} files`, "files is an object of path to content", "regenerate it with the snapshot command", recheck);
  const keys = Object.keys(files);
  const invalid = keys.find((path, index) => !isStarterSnapshotPath(path) || typeof files[path] !== "string" || (index > 0 && keys[index - 1]! >= path));
  if (invalid !== undefined) refuse("starter_carrier_snapshot_invalid", `${snapshotPath} entry ${JSON.stringify(invalid)}`,
    "paths are sorted printable-ASCII relative paths and every content is a string", "regenerate it with the snapshot command", recheck);
  let ownership: unknown;
  try { ownership = JSON.parse(String(files["ownership.json"])); } catch { ownership = undefined; }
  if (typeof files["ownership.json"] !== "string" || !plainObject(ownership) || !Array.isArray(ownership.managed) || !Array.isArray(ownership.generated))
    refuse("starter_carrier_ownership_missing", `${snapshotPath} ownership.json`, "the snapshot carries its starter's ownership.json with managed and generated lists",
      "regenerate it with the snapshot command", recheck);
  let expected: string[] = [];
  try { expected = starterSnapshotPaths(ownership); } catch { expected = []; }
  if (expected.join("\n") !== keys.join("\n")) refuse("starter_carrier_snapshot_incomplete",
    `${snapshotPath}: ${expected.filter((path) => !keys.includes(path)).length} missing, ${keys.filter((path) => !expected.includes(path)).length} extra paths`,
    "files holds exactly the managed, not generated and not owned paths of its ownership.json", "regenerate it with the snapshot command", recheck);
  const listed = new Set((JSON.parse(readFileSync(join(root, "examples/neutral-store/ownership.json"), "utf8")) as { sourceOnly?: string[] }).sourceOnly ?? []);
  for (const file of present) if (!listed.has(`release-inputs/${name}/${file}`)) refuse("starter_carrier_unlisted", `${relative}/${file}`,
    "every carrier file is a source-only path of the starter", `add "release-inputs/${name}/${file}" to sourceOnly in examples/neutral-store/ownership.json`, recheck);
}

/** Admits every carrier directory; the set is the directory listing, not a kept list. */
export function checkStarterCarriers(root: string): string[] {
  const directory = join(root, STARTER_CARRIER_ROOT);
  if (!existsSync(directory)) return [];
  const names = readdirSync(directory).sort();
  for (const name of names) if (!lstatSync(join(directory, name)).isDirectory())
    refuse("starter_carrier_entry_invalid", `${STARTER_CARRIER_ROOT}/${name}`, `${STARTER_CARRIER_ROOT}/ holds only carrier directories`,
      "move or remove the entry", `${COMMAND} check`);
  for (const name of names) checkStarterCarrier(root, name);
  return names;
}

// ---------------------------------------------------------------------------------------------
// The append-only guard, at the policy comparison base.

type TreeEntry = { mode: string; type: string; oid: string };
function carrierTree(root: string, revision: string): Map<string, TreeEntry> {
  const rows = documentationGit(root, ["ls-tree", "-r", "-z", "--full-tree", "-t", revision, "--", STARTER_CARRIER_ROOT]).toString("utf8").split("\0").filter(Boolean);
  return new Map(rows.map((row) => {
    const match = /^(\d{6}) (\w+) ([0-9a-f]{40,64})\t(.+)$/su.exec(row);
    if (!match) throw new Error(`starter_carrier_tree_unreadable: ${row}`);
    return [match[4]!, { mode: match[1]!, type: match[2]!, oid: match[3]! }];
  }));
}

function preparedCarrierTagAtRevision(root: string, revision: string): string {
  const raw = documentationGit(root, ["show", `${revision}:${CORE_MANIFEST}`]).toString("utf8");
  const version = (JSON.parse(raw) as { version?: unknown }).version;
  if (typeof version !== "string" || !STARTER_SET_VERSION.test(version))
    refuse("starter_snapshot_version_invalid", String(version), "the committed Core version selects the prepared carrier",
      "commit a MAJOR.MINOR.PATCH Core version", REFRESH);
  return `openlup-core-v${version}`;
}

const preparedPath = (tag: string) => `${STARTER_CARRIER_ROOT}/${tag}/${SNAPSHOT}`;
const regularBlob = (entry: TreeEntry) => entry.mode === "100644" && entry.type === "blob";

function preparedTagExists(root: string, tag: string): boolean {
  const ref = `refs/tags/${tag}`;
  try {
    documentationGit(root, ["show-ref", "--exists", ref]);
  } catch (error) {
    if ((error as { status?: number }).status === 2) return false;
    refuse("starter_carrier_tag_unreadable", ref, "Git could not check the local release tag", "repair the local tag view and retry", REFRESH);
  }
  try {
    documentationGit(root, ["rev-parse", "--verify", `${ref}^{commit}`]);
  } catch {
    refuse("starter_carrier_tag_unreadable", ref, "the release tag does not resolve to a commit", "repair the local tag view and retry", REFRESH);
  }
  return true;
}

/**
 * A tagged snapshot.json that drifted after its tag may return to exactly the blob committed at
 * that tag, so a carrier changed in a race with tagging can be repaired without a new exception.
 */
function taggedSnapshotBlob(root: string, path: string): string | undefined {
  const parts = path.slice(STARTER_CARRIER_ROOT.length + 1).split("/");
  if (parts.length !== 2 || parts[1] !== SNAPSHOT || !/^openlup-core-v\d+\.\d+\.\d+$/u.test(parts[0]!)
    || !preparedTagExists(root, parts[0]!)) return undefined;
  try {
    const row = documentationGit(root, ["ls-tree", "-z", "--full-tree", `refs/tags/${parts[0]}`, "--", path]).toString("utf8").split("\0")[0];
    const match = /^100644 blob ([0-9a-f]{40,64})\t/u.exec(row ?? "");
    return match?.[1];
  } catch {
    return undefined;
  }
}

export function assertTaggedStarterSnapshots(root: string): void {
  const committed = carrierTree(root, "HEAD");
  const tags = git(root, ["for-each-ref", "--format=%(refname:strip=2)", "refs/tags/openlup-core-v*"]);
  for (const tag of tags.split("\n").filter(name => CARRIER_NAME.test(name))) {
    const path = `${STARTER_CARRIER_ROOT}/${tag}/${SNAPSHOT}`;
    const tagged = taggedSnapshotBlob(root, path);
    const entry = committed.get(path);
    if (tagged && (!entry || !regularBlob(entry) || tagged !== entry.oid))
      refuse("starter_snapshot_differs", path, "the committed snapshot differs from its published tag",
        "restore the snapshot and Platform digest from the published tag", `${COMMAND} check-tagged`);
  }
}

/** Adds the original qualification bytes and their inventory entries in a contribution checkout. */
export function prepareReleasedInputs(root: string, directory: string): boolean {
  const name = basename(directory);
  const match = CARRIER_NAME.exec(name);
  if (!match) throw new Error(`Invalid starter-carrier artifact directory: ${name}`);
  const destination = join(STARTER_CARRIER_ROOT, name);
  const snapshot = join(destination, SNAPSHOT);
  const tagged = taggedSnapshotBlob(root, snapshot);
  const tagCommit = git(root, ["rev-parse", "--verify", `refs/tags/${name}^{commit}`]);
  const published = readFileSync(join(root, snapshot));
  if (!tagged || !published.equals(documentationGit(root, ["cat-file", "blob", tagged])) ||
      !published.equals(readFileSync(join(directory, SNAPSHOT))))
    throw new Error(`${name}: artifact and checkout must carry the exact snapshot from the published tag`);

  const files = PAIR.map((file) => ({ path: join(destination, file), bytes: readFileSync(join(directory, file)) }));
  const manifest = JSON.parse(files[0]!.bytes.toString("utf8"));
  if (manifest.schemaVersion !== 2 || manifest.commit !== tagCommit)
    throw new Error(`${name}: artifact manifest does not identify the published tag commit`);
  const present = files.filter(({ path }) => existsSync(join(root, path)));
  if (present.length && (present.length !== files.length || present.some(({ path, bytes }) => !readFileSync(join(root, path)).equals(bytes))))
    throw new Error(`${name}: existing release inputs differ from the qualified pair`);
  const inventories = carrierInventories(name, files, present.length > 0, path => readFileSync(join(root, path), "utf8"));
  checkStarterCarrier(root, name);
  return inventories.length > 0 && writeInputs(root, name, files, inventories);
}

type InputFile = { path: string; bytes: Buffer };
const ownershipPath = "examples/neutral-store/ownership.json";
const cataloguePath = "config/openlup-publication-catalog.json";

function carrierInventories(name: string, files: InputFile[], present: boolean, read: (path: string) => string) {
  const snapshot = preparedPath(name);
  const ownershipText = read(ownershipPath);
  const ownership = JSON.parse(ownershipText) as { sourceOnly: string[] };
  const catalogueText = read(cataloguePath);
  const catalogue = JSON.parse(catalogueText) as { publicPaths: { path: string; class: string }[] };
  const sourceOnly = (path: string) => path.slice("examples/neutral-store/".length);
  const ownRows = (path: string) => ownership.sourceOnly.filter((entry) => entry === sourceOnly(path));
  const publicRows = (path: string) => catalogue.publicPaths.filter((entry) => entry.path === path);
  const hasInventory = (path: string) => ownRows(path).length === 1 &&
    publicRows(path).length === 1 && publicRows(path)[0]!.class === "public-output";
  const inventoryError = () => new Error(`${name}: release-input inventories disagree with the checkout`);

  if (present) {
    if (![snapshot, ...files.map(({ path }) => path)].every(hasInventory)) throw inventoryError();
    return [];
  }

  if (!hasInventory(snapshot) || files.some(({ path }) => ownRows(path).length || publicRows(path).length))
    throw inventoryError();
  const catalogueIndex = catalogue.publicPaths.findIndex(({ path }) => path === snapshot);
  const snapshotLine = `    ${JSON.stringify(sourceOnly(snapshot))}`;
  if (ownershipText.split(snapshotLine).length !== 2)
    throw new Error(`${name}: expected a single source-only snapshot line in the starter inventory`);
  const addedLines = files.map(({ path }) => `    ${JSON.stringify(sourceOnly(path))},\n`).join("");
  const updatedOwnership = ownershipText.replace(snapshotLine, () => addedLines + snapshotLine);
  catalogue.publicPaths.splice(catalogueIndex, 0, ...files.map(({ path }) => ({ path, class: "public-output" })));
  return [
    { path: ownershipPath, before: ownershipText, after: updatedOwnership },
    { path: cataloguePath, before: catalogueText, after: `${JSON.stringify(catalogue, null, 2)}\n` },
  ];
}

function writeInputs(root: string, name: string, files: InputFile[], changes: { path: string; before: string; after: string }[]) {
  const inventories = changes.map(change => ({ ...change, path: join(root, change.path) }));
  for (const { path } of inventories) accessSync(path, constants.W_OK);
  const temporary = mkdtempSync(join(root, ".starter-inputs-"));
  const undo: (() => void)[] = [];
  try {
    for (const { path, before, after } of inventories) {
      const file = basename(path), mode = lstatSync(path).mode & 0o777;
      writeFileSync(join(temporary, `${file}.old`), before, { mode });
      writeFileSync(join(temporary, file), after, { mode });
    }
    for (const { path, bytes } of files) {
      const staged = join(temporary, basename(path));
      writeFileSync(staged, bytes);
      linkSync(staged, join(root, path));
      undo.push(() => unlinkSync(join(root, path)));
    }
    for (const { path } of inventories) {
      const file = basename(path);
      renameSync(join(temporary, file), path);
      undo.push(() => renameSync(join(temporary, `${file}.old`), path));
    }
    checkStarterCarrier(root, name);
    return true;
  } catch (error) {
    for (const restore of undo.reverse()) restore();
    throw error;
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}

type RunEvidence = {
  id: number; run_attempt: number; conclusion: string; path: string; event: string;
  head_branch: string; repository: { full_name: string }; head_repository: { full_name: string };
};
type SetEvidence = {
  tag: string; tagCommit: string; result: string; upgrade: { result: string }; schemaUpgrade: { result: string }; canary: { result: string };
};
const publicRepository = "openlup/openlup";

export function assertFollowUp(run: RunEvidence, id: number, tag: string, commit: string, proof: SetEvidence) {
  // Artifact names alone cannot distinguish attempts after a partial rerun.
  if (!Number.isSafeInteger(id) || id < 1 || run.id !== id || run.run_attempt !== 1 || run.conclusion !== "success"
    || run.path !== ".github/workflows/registry-tutorial.yml" || run.head_branch !== "main"
    || !["workflow_run", "workflow_dispatch"].includes(run.event)
    || run.repository.full_name !== publicRepository || run.head_repository.full_name !== publicRepository) {
    throw new Error("unverified registry tutorial run or ambiguous attempt");
  }
  if (!CARRIER_NAME.test(tag) || !/^[0-9a-f]{40}$/u.test(commit) || proof.tag !== tag || proof.tagCommit !== commit
    || [proof, proof.upgrade, proof.schemaUpgrade, proof.canary].some(row => row?.result !== "PASS")) {
    throw new Error("qualification does not identify this complete released set");
  }
}

type CarrierDigests = { directory: string; snapshotSha256: string; manifestSha256: string; lockfileSha256: string };

export function checkFollowUpBytes(directory: string, tag: string, carrier: CarrierDigests | undefined) {
  if (carrier?.directory !== STARTER_CARRIER_ROOT + "/" + tag) throw new Error("missing carrier evidence");
  for (const [name, expected] of [[SNAPSHOT, carrier.snapshotSha256], [MANIFEST, carrier.manifestSha256], [LOCK, carrier.lockfileSha256]] as const) {
    if (createHash("sha256").update(readFileSync(join(directory, name))).digest("hex") !== expected) throw new Error("carrier digest mismatch: " + name);
  }
}

const imageName = "ghcr.io/openlup/neutral-store-starter";
const publicUrl = "https://github.com/" + publicRepository;

function artifact(directory: string, file: string) {
  const path = join(directory, file);
  if (!lstatSync(path).isFile() || dirname(realpathSync(path)) !== realpathSync(directory)) throw new Error("invalid receipt file");
  return readFileSync(path);
}

type CheckedCommand = { result: string; command: string[] };
type CheckedPhase = { result: string; name: string };
type ReleaseInput = { tag: string; setVersion: string; tagCommit: string };

// Compare argument arrays, ignoring runner-specific directories. A new command inventory needs review.
function commandsMatch(rows: CheckedCommand[], expected: string[][]) {
  return Array.isArray(rows) && rows.length === expected.length && rows.every(({ result, command }, index) => {
    if (result !== "PASS" || !Array.isArray(command) || !command.every(arg => typeof arg === "string")) return false;
    const normalized = command.map(arg => arg.startsWith("/") ? basename(arg) :
      arg.startsWith("--output=/") ? "--output=" + basename(arg) : arg);
    if (normalized[0] === "node" && normalized[1] === "--input-type=module" && normalized[3])
      normalized[3] = createHash("sha256").update(normalized[3]).digest("hex");
    return isDeepStrictEqual(normalized, expected[index]);
  });
}

function phasesMatch(rows: CheckedPhase[], pristine = false) {
  const required = ["migrate-owned-contracts", ...pristine ? ["plan"] : ["customize-owned", "plan", "managed-conflict"],
    "interrupt-and-refuse", "resume", "replay", "installed-application-and-owned-bytes"];
  return Array.isArray(rows) && rows.every(row => row.result === "PASS" && typeof row.name === "string" && row.name.length > 0) &&
    isDeepStrictEqual(rows.map(row => row.name).filter(name => required.includes(name)), required);
}

function completeChecks(checks: CheckedCommand[], upgrade: {
  checks: CheckedCommand[]; phases: CheckedPhase[]; pristine?: { phases: CheckedPhase[] };
  from: ReleaseInput; to: ReleaseInput & { npmTestSource?: string; reusedPublishedChecks?: string[] };
}) {
  const { from, to, pristine } = upgrade;
  if (!phasesMatch(upgrade.phases) || (pristine !== undefined && !phasesMatch(pristine.phases, true))) return false;
  const reused = to.npmTestSource === "published";
  if (!isDeepStrictEqual(to.reusedPublishedChecks, reused ? ["test", "typecheck", "dev-loop"] : undefined)) return false;
  const prepare = ({ tag, setVersion, tagCommit }: ReleaseInput) => [
    ["git", "rev-parse", "refs/tags/" + tag + "^{commit}"],
    ["git", "archive", "--format=tar", "--output=source.tar", "refs/tags/" + tag],
    ["tar", "-xf", "source.tar", "-C", "source"],
    ["npm", "install", "--package-lock-only", "--ignore-scripts", "--no-audit", "--fund=false"],
    ["node", "extract.mjs", "application", "--source", "neutral-store", "--mode", "released", "--set-version",
      setVersion, "--source-revision", tagCommit, "--manifest", "manifest.json", "--lockfile", "package-lock.json"]];
  const settings = ["openlup", "settings", "--app", "./owned/settings-host.ts"];
  const installed = (prefix = "application") => [["git", "rev-parse", "--show-toplevel"], ["git", "ls-files", "--error-unmatch", "package-lock.json"],
    ["npm", "ci", "--ignore-scripts", "--no-audit", "--fund=false"],
    ["npm", "audit", "signatures", "--json", "--include-attestations", "--workspaces=null", "--prefix", prefix],
    [...settings, "check", "--json"], [...settings, "list", "--goal", "free shipping"]];
  const build = ["npm", "run", "build"];
  const checked = (prefix?: string) => [...installed(prefix), ["npm", "test"], ["npm", "run", "typecheck"], build,
    ["node", "--experimental-strip-types", "--test", "browser/dev-loop.proof.ts"]];
  const full = checked();
  const npm = ["npm", "--version"], ref = "refs/tags/" + from.tag;
  const care = [["npx", "--no", "--", "playwright", "install", "chromium"],
    ["node", "lifecycle.mjs", "browser", "browser/acquisition.spec.ts", "--grep", "ask_first_offer_only_after_yes"]];
  // Digest of the PostgreSQL 17 probe in exact-set-qualification.mjs.
  return commandsMatch(checks, [npm, ...prepare(to), ...full,
    ["node", "--input-type=module", "-e", "ee6d753c3cb86a606de0c80b064587b4f34fa89183deab26bf6c4eb5bae32fe5"]]) &&
    commandsMatch(upgrade.checks, [npm, ...["core", "outbox", "platform"].map(key => ["npm", "view", "@openlup/" + key, "versions", "--json"]),
      ["git", "ls-remote", "--tags", "origin", "refs/tags/openlup-core-v*"],
      ["git", "fetch", "--no-tags", "--depth=1", "origin", ref + ":" + ref], ["git", "rev-parse", from.tag + "^{commit}"],
      ...prepare(from), ...full, ...prepare(to), ...reused ? [...installed(), build] : full,
      ...pristine ? [...checked("pristine"), ...care, ...full, ...care] : full]);
}

// Consume only the successful workflow's own verification output. Local files alone grant no trust.
export function followUpEvidence(work: string, run: RunEvidence & { head_sha: string }, id: number, tag: string, commit: string) {
  const receipt = "exact-set-qualification.json";
  const directory = join(work, "qualified-image-publication");
  const read = (suffix: string) => artifact(directory, receipt + suffix);
  const proof = JSON.parse(artifact(join(work, "exact-set-qualification"), receipt).toString());
  const final = JSON.parse(read("").toString());
  assertFollowUp(run, id, tag, commit, proof);
  const version = CARRIER_NAME.exec(tag)![1]!, previous: string = proof.upgrade.from.setVersion;
  const { extraction, starterCarrier, schemaUpgrade, upgrade, canary } = proof;
  const carrier = join(work, "starter-carrier", tag);
  checkFollowUpBytes(carrier, tag, starterCarrier);
  const manifest = JSON.parse(artifact(carrier, MANIFEST).toString()), lock = JSON.parse(artifact(carrier, LOCK).toString());
  const pass = (row: { result: string }) => row?.result === "PASS";
  if (run.event !== "workflow_run" || !/^[0-9a-f]{40}$/u.test(run.head_sha) || proof.schemaVersion !== 1 || proof.setVersion !== version ||
      !isDeepStrictEqual({ ...final, image: proof.image, evidence: undefined }, { ...proof, evidence: undefined }) ||
      !isDeepStrictEqual({ ...final.image, publishResult: proof.image.publishResult, registryReadback: proof.image.registryReadback,
        attestation: proof.image.attestation }, { ...proof.image, attestation: proof.image.attestation }) ||
      final.image.name !== imageName || final.image.publishResult !== "published" || starterCarrier.committedSnapshot !== "tag" ||
      typeof proof.endedAt !== "string" || new Date(proof.endedAt).toISOString() !== proof.endedAt ||
      extraction.schemaVersion !== 2 || extraction.mode !== "released" || extraction.setVersion !== version ||
      extraction.sourceRevision !== commit || !/^[a-f0-9]{64}$/u.test(extraction.contentSha256) || extraction.lockfileSha256 !== starterCarrier.lockfileSha256 ||
      manifest.schemaVersion !== 2 || manifest.commit !== commit || manifest.packages.length !== 3 || proof.packages.length !== 3 ||
      !["core", "outbox", "platform"].every((key, index) => {
        const name = "@openlup/" + key, pkg = proof.packages[index], entry = lock.packages["node_modules/" + name];
        return pkg.name === name && pkg.version === version && pkg.verificationSource === "npm audit signatures --json --include-attestations" &&
          /^[a-f0-9]{64}$/u.test(pkg.provenanceSha256) &&
          /^sha512-[A-Za-z0-9+/]{86}==$/u.test(pkg.integrity) && entry.version === version && entry.integrity === pkg.integrity &&
          isDeepStrictEqual(manifest.packages[index], { name, version, integrity: pkg.integrity });
      })) throw new Error("inconsistent published package, extraction or image receipts");
  if (typeof previous !== "string" || !STARTER_SET_VERSION.test(previous) || !/^[0-9a-f]{40}$/u.test(upgrade.from.tagCommit) || compareVersions(previous, version) >= 0 ||
      ![schemaUpgrade, upgrade].every(({ from, to }) => pass(from) && pass(to) && to.tag === tag && to.tagCommit === commit &&
        to.setVersion === version && from.tag === "openlup-core-v" + previous && from.setVersion === previous && from.tagCommit === upgrade.from.tagCommit) ||
      !completeChecks(proof.checks, upgrade) ||
      schemaUpgrade.postgresMajor !== 16 || schemaUpgrade.compatibleCodeRollback !== true ||
      !isDeepStrictEqual(canary.upgradeEvidence, ["upgrade", "schemaUpgrade"]) ||
      canary.imageDigest !== final.image.manifestDigest || ![canary.install, canary.journey, canary.recovery].every(pass))
    throw new Error("missing upgrade, rollback or archive canary proof");
  if (final.image.manifestDigest === final.evidence.manifestDigest) throw new Error("starter and evidence require distinct manifest digests");
  const invocation = publicUrl + "/actions/runs/" + id + "/attempts/1";
  for (const kind of ["image", "evidence"]) {
    const { manifestDigest, registryReadback, attestation } = final[kind];
    const bundle = read("." + kind + ".attestation.json");
    const verified = JSON.parse(read("." + kind + ".verification.json").toString());
    const { statement, signature } = verified[0].verificationResult;
    const certificate = signature.certificate;
    if (!/^sha256:[0-9a-f]{64}$/u.test(manifestDigest) || registryReadback !== manifestDigest || !pass(attestation) ||
        createHash("sha256").update(bundle).digest("hex") !== attestation.bundleSha256 || verified.length !== 1 ||
        !isDeepStrictEqual(JSON.parse(Buffer.from(JSON.parse(bundle.toString()).dsseEnvelope.payload, "base64").toString()), statement) ||
        statement.predicateType !== "https://slsa.dev/provenance/v1" ||
        !isDeepStrictEqual(statement.subject, [{ name: imageName, digest: { sha256: manifestDigest.slice(7) } }]) ||
        certificate.buildSignerURI !== publicUrl + "/" + run.path + "@refs/heads/main" || certificate.sourceRepositoryURI !== publicUrl ||
        certificate.sourceRepositoryDigest !== run.head_sha || certificate.runInvocationURI !== invocation ||
        statement.predicate.runDetails.metadata.invocationId !== invocation)
      throw new Error("unverified " + kind + " publication");
  }
  return { version, previous, tag, commit, id, date: new Date(proof.endedAt).toISOString().slice(0, 10),
    image: String(final.image.manifestDigest), evidence: String(final.evidence.manifestDigest) };
}

export function followUpDocumentation(read: (path: string) => string, guide: string, facts: ReturnType<typeof followUpEvidence>) {
  const { version, previous, tag, commit, id, date, image, evidence } = facts;
  const slug = (v: string) => "v" + v.replaceAll(".", "-");
  const link = (v: string) => "packages/core/docs/guide/upgrade/" + slug(v) + ".md";
  const sections = guide.split("\n## Release summary\n");
  const summary = sections[1]?.split("\n## ")[0]!.trim() ?? "The published starter inputs include the manifest and lockfile.";
  if (sections.length > 2 || !/^[A-Z][A-Za-z0-9 ,.'()-]{1,319}\.$/u.test(summary)) throw new Error("expected one plain release summary");
  const once = (text: string, anchor: string, replacement: string) => {
    if (text.split(anchor).length !== 2) throw new Error("missing or ambiguous release status");
    return text.replace(anchor, () => replacement);
  };
  const readme = read("README.md"), roadmap = read("ROADMAP.md"), distribution = read("docs/platform/DISTRIBUTION_EVIDENCE.md");
  const intro = "[upgrade index](packages/core/docs/guide/upgrade/README.md).\n\n";
  const end = "The [stability reference]";
  const old = readme.split(intro)[1]?.split(end)[0];
  if (old === undefined || old.trim().includes("\n\n") || !readme.includes(end) || (old && !old.startsWith("In " + previous + ",") && !old.startsWith("For " + previous + ",")))
    throw new Error("unexpected README release paragraph");
  const status = once(once(readme, "current npm package set is " + previous + "\n", "current npm package set is " + version + "\n"), link(previous), link(version));
  const row = roadmap.split("\n").find(line => line.startsWith("| " + slug(previous).replace(/-0$/u, "") + "-shipped-capabilities |"));
  if (!row) throw new Error("previous shipped row absent");
  const stamp = roadmap.match(/^Last updated: \d{4}-\d\d-\d\d · npm set: [\d.]+$/mu)?.[0];
  if (!stamp?.endsWith(" " + previous)) throw new Error("unexpected roadmap status");
  let next = once(roadmap, stamp, `Last updated: ${date} · npm set: ${version}`);
  for (const prefix of ["| Latest npm set | ", "| Latest qualified stable set | ", "1.7.0–"])
    next = once(next, prefix + previous, prefix + version);
  const shipped = `| ${slug(version).replace(/-0$/u, "")}-shipped-capabilities | Capabilities shipped in ${version} | shipped | ${version} | ${summary} See the [${version} upgrade guide](${link(version)}). |`;
  const anchor = "composition: the npm starter, PostgreSQL and the qualified image.\n\n";
  const claim = " is the current qualified stable set.\n";
  const record = `On ${date}, [qualification run ${id}](${publicUrl}/actions/runs/${id})
verified the published ${version} packages from \`${tag}\` (\`${commit.slice(0, 9)}\`).
Starter extraction, the upgrade from ${previous}, the occupied PostgreSQL 16
schema check, code rollback and the archive canary passed.
The [manifest](../../${STARTER_CARRIER_ROOT}/${tag}/manifest.json)
and [lock](../../${STARTER_CARRIER_ROOT}/${tag}/package-lock.json)
are retained beside the tagged snapshot.
${version}${claim}The starter image \`${imageName}:${version}\` is at
\`${image}\`.
Its evidence image, \`${imageName}:${version}-evidence\`, is at
\`${evidence}\`.
Both are attested by \`registry-tutorial.yml\` on \`main\`.

`;
  return [
    { path: "README.md", before: readme, after: once(status, intro + old + end, intro + `For ${version}, see the upgrade notes above. ${summary}\n\n` + end) },
    { path: "ROADMAP.md", before: roadmap, after: once(next, row, row + "\n" + shipped) },
    { path: "docs/platform/DISTRIBUTION_EVIDENCE.md", before: distribution, after: once(once(distribution, previous + claim, ""), anchor, anchor + record) },
  ];
}

export async function planFollowUp(root: string, base: string, directory: string, facts: ReturnType<typeof followUpEvidence>) {
  const { deriveSourceReleaseContract, SOURCE_RELEASE_CONTRACT_PATH, sourceReleaseInputs } = await import("../oss-source-release-contract.ts");
  const { tag, commit, version } = facts;
  if (!/^[0-9a-f]{40}$/u.test(base)) throw new Error("expected a full base commit");
  const { entries, read: contents } = sourceReleaseInputs(root, base);
  const tree = new Map(entries.map(row => [row.path, row]));
  const read = (path: string) => {
    const row = tree.get(path);
    if (!row || row.mode !== "100644") throw new Error("missing regular file " + path);
    return decodeStrictUtf8(contents(path)!, path);
  };
  const files = PAIR.map(file => ({ path: STARTER_CARRIER_ROOT + "/" + tag + "/" + file, bytes: artifact(directory, file) }));
  if (files.some(file => tree.has(file.path)) || preparedCarrierTagAtRevision(root, base) !== tag ||
      tree.get(preparedPath(tag))?.mode !== "100644" ||
      !artifact(directory, SNAPSHOT).equals(documentationGit(root, ["cat-file", "blob", base + ":" + preparedPath(tag)])) ||
      !artifact(directory, SNAPSHOT).equals(documentationGit(root, ["cat-file", "blob", commit + ":" + preparedPath(tag)])))
    throw new Error("expected a pending tagged snapshot");
  const guide = "packages/core/docs/guide/upgrade/v" + version.replaceAll(".", "-") + ".md";
  if (!documentationGit(root, ["cat-file", "blob", commit + ":" + guide]).equals(Buffer.from(read(guide)))) throw new Error("release guide drift");
  const changes = [...carrierInventories(tag, files, false, read), ...followUpDocumentation(read, read(guide), facts)];
  const inventory = [...tree].map(([path, row]) => ({ path, mode: row.mode })).concat(files.map(({ path }) => ({ path, mode: "100644" })));
  const overlay = new Map([...files, ...changes.map(({ path, after }) => ({ path, bytes: Buffer.from(after) }))].map(({ path, bytes }) => [path, bytes]));
  const contract = deriveSourceReleaseContract(path => overlay.get(path) ?? contents(path), inventory);
  changes.push({ path: SOURCE_RELEASE_CONTRACT_PATH, before: read(SOURCE_RELEASE_CONTRACT_PATH), after: contract.contents });
  return { changes, files };
}

export function shadowFollowUp(root: string, base: string, head: string, plan: Awaited<ReturnType<typeof planFollowUp>>) {
  const expected = [...plan.files, ...plan.changes.map(({ path, after }) => ({ path, bytes: Buffer.from(after) }))];
  if (![base, head].every(sha => /^[0-9a-f]{40}$/u.test(sha))) throw new Error("expected full commit IDs");
  documentationGit(root, ["merge-base", "--is-ancestor", base, head]);
  const paths = documentationGit(root, ["diff-tree", "-r", "--no-renames", "--name-only", "-z", base, head]).toString().split("\0").filter(Boolean);
  return paths.length === 8 && expected.length === 8 && expected.every(({ path, bytes }) => paths.includes(path) &&
    documentationGit(root, ["ls-tree", head, "--", path]).toString().startsWith("100644 blob ") &&
    documentationGit(root, ["cat-file", "blob", head + ":" + path]).equals(bytes));
}

// Contributor tooling. Never resolve a credentialed CLI from the checkout or npm PATH.
export function githubExecutable(available: (path: string) => boolean = existsSync): string {
  const paths = process.platform === "win32" ? ["C:\\Program Files\\GitHub CLI\\gh.exe"]
    : process.platform === "darwin" ? ["/opt/homebrew/bin/gh", "/usr/local/bin/gh", "/usr/bin/gh"]
    : ["/usr/bin/gh", "/usr/local/bin/gh"];
  const executable = paths.find(available);
  if (!executable) throw new Error("Install GitHub CLI at " + paths.join(" or ") + " or use the verified manual fallback");
  return executable;
}

/** Rebuild locally from the workflow's carrier. Never apply an uploaded patch as code. */
async function prepareFromRun(root: string, tag: string, id: number, complete = false, shadow?: { base: string; head: string }) {
  if (!CARRIER_NAME.test(tag) || !Number.isSafeInteger(id) || id <= 0) throw new Error("expected a core tag and run ID");
  const gh = (...args: string[]) => execFileSync(githubExecutable(), args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  const api = (path: string) => JSON.parse(gh("api", "repos/" + publicRepository + "/" + path));
  const commit = git(root, ["rev-parse", "--verify", "refs/tags/" + tag + "^{commit}"]);
  const base = git(root, ["rev-parse", "HEAD"]);
  if (shadow && shadow.base !== base) throw new Error("shadow requires current main as the queue or PR base");
  const clean = () => {
    if (git(root, ["status", "--porcelain", "--untracked-files=normal"]) || git(root, ["rev-parse", "HEAD"]) !== base || api("commits/main").sha !== base) {
      throw new Error("prepare in a clean checkout of current main");
    }
  };
  clean();
  const work = mkdtempSync(join(tmpdir(), "qualified-inputs-"));
  try {
    const load = () => api("actions/runs/" + id);
    const download = (name: string) => gh("run", "download", String(id), "--repo", publicRepository, "--name", name, "--dir", join(work, name));
    download("exact-set-qualification");
    const proof = JSON.parse(readFileSync(join(work, "exact-set-qualification/exact-set-qualification.json"), "utf8"));
    const initial = load();
    assertFollowUp(initial, id, tag, commit, proof);
    if (complete && initial.event !== "workflow_run") throw new Error("expected automatic qualification");
    download("starter-carrier");
    if (complete) download("qualified-image-publication");
    const directory = join(work, "starter-carrier", tag);
    for (const name of [SNAPSHOT, ...PAIR]) {
      const file = join(directory, name);
      if (realpathSync(dirname(file)) !== join(realpathSync(work), "starter-carrier", tag) || !lstatSync(file).isFile()) throw new Error("invalid carrier file");
    }
    clean();
    assertFollowUp(load(), id, tag, commit, proof);
    checkFollowUpBytes(directory, tag, proof.starterCarrier);
    const result = { tag, commit, base, run: id, attempt: 1, ci: "full" };
    if (!complete) return { ...result, changed: prepareReleasedInputs(root, directory) };
    const run = load();
    const facts = followUpEvidence(work, run, id, tag, commit);
    documentationGit(root, ["merge-base", "--is-ancestor", run.head_sha, base]);
    const plan = await planFollowUp(root, base, directory, facts);
    const matches = shadow && shadowFollowUp(root, base, shadow.head, plan);
    clean();
    const latest = load();
    assertFollowUp(latest, id, tag, commit, proof);
    if (latest.head_sha !== run.head_sha || latest.event !== run.event || api("commits/" + tag).sha !== commit)
      throw new Error("follow-up identity changed");
    checkFollowUpBytes(directory, tag, proof.starterCarrier);
    if (shadow) return { ...result, head: shadow.head, matches };
    return { ...result, changed: writeInputs(root, tag, plan.files, plan.changes) };
  } finally { rmSync(work, { recursive: true, force: true }); }
}

type PreparedBlocker = { reason: string; unsafe?: true };

/** The prepared exception applies to one existing HEAD snapshot, with safe modes on both sides. */
function preparedBlocker(root: string, tag: string, after: Map<string, TreeEntry>, before?: Map<string, TreeEntry>): PreparedBlocker | undefined {
  const directory = `${STARTER_CARRIER_ROOT}/${tag}`, path = preparedPath(tag);
  const old = before?.get(path), next = after.get(path);
  const unsafeParent = [STARTER_CARRIER_ROOT, directory].find((parent) => {
    const entry = after.get(parent);
    return entry !== undefined && entry.type !== "tree";
  });
  if (unsafeParent) return { reason: `${unsafeParent} is not a directory in HEAD`, unsafe: true };
  if (!next) return { reason: "no current snapshot in HEAD" };
  if (!regularBlob(next) || (old && !regularBlob(old))) return { reason: "existing snapshot entries must be 100644 blobs", unsafe: true };
  if (PAIR.some((file) => before?.has(`${directory}/${file}`) || after.has(`${directory}/${file}`)))
    return { reason: "a released pair member exists at the comparison base or HEAD" };
  if (preparedTagExists(root, tag)) return { reason: "the release tag already exists" };
  return undefined;
}

function resolveCarrierComparison(root: string, requestedBase: string | undefined, recheck: string): { base: string; head: string } {
  try {
    if (requestedBase === undefined) return resolveDocumentationBase(root, { env: {} });
    const base = git(root, ["rev-parse", "--verify", "--end-of-options", `${requestedBase}^{commit}`]);
    const head = git(root, ["rev-parse", "--verify", "HEAD^{commit}"]);
    return { base, head };
  } catch {
    return refuse("starter_carrier_base_unreadable", requestedBase ?? "local policy comparison",
      "the prepared carrier requires a readable comparison base and current tags",
      "run git fetch origin main --tags, then retry. Stacked branches pass --base <commit>", recheck);
  }
}

/**
 * Compared with the base, an existing carrier file never changes and is never deleted, except that
 * an untagged prepared candidate's snapshot.json matching packages/core/package.json at head (with
 * no manifest/lock pair in base or head and unchanged 100644 blob mode) may refresh its bytes, and a
 * tagged snapshot.json may return to exactly the 100644 blob committed at its own tag.
 * Only two additions are allowed: manifest.json and package-lock.json together, to a directory that
 * holds neither, and snapshot.json, to a directory that holds none. A new directory is additions
 * under the same rule.
 */
export function assertStarterCarriersAppendOnly(root: string, base: string, head: string): string[] {
  const recheck = "npm run oss:published-tree -- --policy";
  for (const [label, revision] of [["base", base], ["head", head]] as const) {
    try { documentationGit(root, ["rev-parse", "--verify", "--quiet", `${revision}^{commit}`]); } catch {
      refuse("starter_carrier_base_unreadable", `${label} ${revision}`, "the append-only guard compares committed carriers with a readable base (fail closed)",
        "fetch the comparison base, for example git fetch origin main", recheck);
    }
  }
  const before = carrierTree(root, base), after = carrierTree(root, head);
  const split = (path: string) => path.slice(STARTER_CARRIER_ROOT.length + 1).split("/");
  let preparedTag: string | undefined;
  try { preparedTag = preparedCarrierTagAtRevision(root, head); } catch { /* No prepared exception without a Core version. */ }
  const observations: string[] = [];
  const fix = "restore the committed bytes and mode; a carrier file never changes once added";
  for (const [path, old] of before) {
    if (old.type === "tree") continue;
    const entry = after.get(path);
    const next = entry?.type === "tree" ? undefined : entry;
    if (!next) refuse("starter_carrier_file_deleted", path, "committed carrier files are append-only (a rename is a deletion)", fix, recheck);
    if (next.mode !== old.mode || next.oid !== old.oid || next.type !== old.type) {
      if (preparedTag && path === preparedPath(preparedTag) && preparedBlocker(root, preparedTag, after, before) === undefined) {
        observations.push(`refreshed prepared ${path}`);
        continue;
      }
      if (regularBlob(old) && regularBlob(next) && next.oid === taggedSnapshotBlob(root, path)) {
        observations.push(`restored tagged ${path}`);
        continue;
      }
      refuse("starter_carrier_file_changed", `${path} ${old.mode} ${old.oid.slice(0, 12)} -> ${next.mode} ${next.oid.slice(0, 12)}`,
        "committed carrier files are append-only", fix, recheck);
    }
  }
  const held = new Map<string, Set<string>>(), added = new Map<string, string[]>();
  for (const [path, entry] of before) {
    if (entry.type === "tree") continue;
    const parts = split(path);
    if (parts.length === 2) held.set(parts[0]!, (held.get(parts[0]!) ?? new Set()).add(parts[1]!));
  }
  for (const [path, entry] of after) {
    if (entry.type === "tree" || (before.has(path) && before.get(path)?.type !== "tree")) continue;
    const parts = split(path);
    if (parts.length !== 2 || ![SNAPSHOT, ...PAIR].includes(parts[1]!))
      refuse("starter_carrier_file_added", path, "only snapshot.json, or manifest.json with package-lock.json, may be added to a carrier directory",
        "remove the file", recheck);
    if (entry.mode !== "100644" || entry.type !== "blob")
      refuse("starter_carrier_entry_invalid", `${path} ${entry.mode}`, "a carrier file is a regular non-executable file", "add it as a regular file", recheck);
    added.set(parts[0]!, [...added.get(parts[0]!) ?? [], parts[1]!]);
    observations.push(`added ${path}`);
  }
  for (const [name, files] of added) {
    const existing = held.get(name) ?? new Set<string>();
    const pair = files.filter((file) => (PAIR as readonly string[]).includes(file));
    if (pair.length === 0) continue;
    if (PAIR.some((file) => existing.has(file)))
      refuse("starter_carrier_file_added", `${STARTER_CARRIER_ROOT}/${name}/${pair.join(", ")}`,
        "the released pair is added only to a directory that holds neither of its files", "remove the added file", recheck);
    if (pair.length !== PAIR.length)
      refuse("starter_carrier_pair_incomplete", `${STARTER_CARRIER_ROOT}/${name}/${pair[0]}`, "manifest.json and package-lock.json are added together",
        "add both files of the released pair in one change", recheck);
  }
  return observations;
}

// ---------------------------------------------------------------------------------------------
// snapshot: a released (or candidate) extraction by the tree's own extractor.

/** The first differing path, "version", or "encoding" when only the bytes differ; undefined when equal. */
export function firstSnapshotDifference(expected: string, actual: string): string | undefined {
  if (expected === actual) return undefined;
  let left: { version?: unknown; files?: Record<string, unknown> }, right: typeof left;
  try { left = JSON.parse(expected); right = JSON.parse(actual); } catch { return "encoding"; }
  if (left?.version !== right?.version) return "version";
  const files = [...new Set([...Object.keys(left?.files ?? {}), ...Object.keys(right?.files ?? {})])].sort();
  return files.find((path) => left.files?.[path] !== right.files?.[path]) ?? "encoding";
}

/** Compares committed bytes with a generated snapshot: equal bytes only; otherwise the first difference, or "encoding" for bytes that are not UTF-8. */
export function snapshotBytesDifference(committed: Uint8Array, generated: string): string | undefined {
  if (Buffer.from(committed).equals(Buffer.from(generated, "utf8"))) return undefined;
  let text: string;
  try { text = decodeStrictUtf8(committed, SNAPSHOT); } catch { return "encoding"; }
  return firstSnapshotDifference(text, generated) ?? "encoding";
}

/** Git must discover the repository from the child's working directory. */
function isolatedCarrierEnv(): NodeJS.ProcessEnv {
  const env = isolatedConsumerEnv();
  for (const name of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY",
    "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_COMMON_DIR", "GIT_NAMESPACE"]) delete env[name];
  return env;
}

const git = (cwd: string, args: string[]) => execFileSync("git", ["--no-replace-objects", ...args], {
  cwd, env: isolatedCarrierEnv(), encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024,
}).trim();

/** Archives one revision with line-ending conversion pinned off, so the bytes do not depend on local Git settings. */
function archiveRevision(repository: string, revision: string, destination: string): void {
  mkdirSync(destination, { recursive: true });
  const archive = `${destination}.tar`;
  git(repository, ["-c", "core.autocrlf=false", "archive", "--format=tar", "-o", archive, revision]);
  execFileSync("tar", ["-xf", archive, "-C", destination], { stdio: "pipe" });
  rmSync(archive, { force: true });
}

function archivedCoreVersion(archive: string): string {
  const version = (JSON.parse(readFileSync(join(archive, CORE_MANIFEST), "utf8")) as { version?: unknown }).version;
  if (typeof version !== "string" || !STARTER_SET_VERSION.test(version))
    refuse("starter_snapshot_version_invalid", String(version), "the source tree sets a MAJOR.MINOR.PATCH core version", "set the release version first", `${COMMAND} snapshot`);
  return version;
}

function extract(work: string, archive: string, mode: "released" | "candidate", version: string, revision: string, manifest: string, lockfile: string): string {
  const target = join(work, "store");
  try {
    execFileSync(process.execPath, [join(archive, "examples/neutral-store/extract.mjs"), target, "--source", join(archive, "examples/neutral-store"),
      "--mode", mode, "--set-version", version, "--source-revision", revision, "--manifest", resolve(manifest), "--lockfile", resolve(lockfile)],
    { cwd: work, env: isolatedCarrierEnv(), stdio: ["ignore", "pipe", "pipe"], timeout: 300_000 });
  } catch (error) {
    const detail = String((error as { stderr?: unknown }).stderr ?? error).trim().split("\n").filter(Boolean).slice(-3).join(" | ");
    refuse("starter_snapshot_extraction_failed", detail, `the tree's own extract.mjs refused the ${mode} inputs`,
      "supply the manifest and lock of this exact revision and set version", `${COMMAND} snapshot`);
  }
  return encodeStarterSnapshot(readStarterCarrierSnapshot(target, version));
}

/**
 * Prepares a manifest and a lock from the public registry for one extraction only. A lock resolved
 * today is not that release's inputs: it is discarded and never committed.
 */
function registryInputs(work: string, archive: string, version: string, revision: string): { manifest: string; lockfile: string } {
  const directory = join(work, "registry-inputs");
  mkdirSync(directory);
  const application = JSON.parse(readFileSync(join(archive, "examples/neutral-store/package.json"), "utf8")) as Record<string, Record<string, string>>;
  const profile = application.providerQualification;
  delete application.providerQualification;
  if (profile && application.scripts) delete application.scripts["provider:qualify"];
  for (const section of SECTIONS) for (const name of Object.keys(application[section] ?? {})) if (name.startsWith("@openlup/")) application[section]![name] = version;
  writeFileSync(join(directory, "package.json"), `${JSON.stringify(application, null, 2)}\n`);
  writeFileSync(join(directory, ".npmrc"), "registry=https://registry.npmjs.org/\n");
  const userconfig = join(work, "empty-npmrc");
  writeFileSync(userconfig, "");
  execFileSync("npm", ["install", "--package-lock-only", "--ignore-scripts", "--no-audit", "--fund=false"],
    { cwd: directory, env: { ...isolatedConsumerEnv(), npm_config_userconfig: userconfig }, stdio: ["ignore", "pipe", "pipe"], timeout: 300_000 });
  const lockfile = join(directory, "package-lock.json");
  const lock = JSON.parse(readFileSync(lockfile, "utf8")) as { packages?: Record<string, { integrity?: string }> };
  const inventory = JSON.parse(readFileSync(join(archive, "config/openlup-packages.json"), "utf8")) as { packages: Array<{ name: string; publish: boolean }> };
  const packages = inventory.packages.filter((row) => row.publish)
    .map(({ name }) => ({ name, version, integrity: lock.packages?.[`node_modules/${name}`]?.integrity }));
  const manifest = join(directory, "manifest.json");
  writeFileSync(manifest, JSON.stringify({ schemaVersion: 2, commit: revision, packages }));
  return { manifest, lockfile };
}

/** A committed carrier's snapshot from its tag's own extractor; the retained pair when present, otherwise registry inputs. */
export function snapshotFromTag(repository: string, tag: string): string {
  const match = CARRIER_NAME.exec(tag);
  if (!match) refuse("starter_snapshot_tag_invalid", tag, "a starter tag is openlup-core-v<MAJOR.MINOR.PATCH>", "name an existing core release tag", `${COMMAND} snapshot --tag <tag>`);
  const version = match[1]!;
  let revision = "";
  try { revision = git(repository, ["rev-parse", "--verify", "--quiet", `refs/tags/${tag}^{commit}`]); } catch {
    refuse("starter_snapshot_tag_missing", tag, "the tag is not in this clone",
      `git fetch --no-tags --depth=1 origin refs/tags/${tag}:refs/tags/${tag}`, `${COMMAND} snapshot --tag ${tag}`);
  }
  const work = mkdtempSync(join(tmpdir(), "openlup-starter-carrier-"));
  try {
    const archive = join(work, "archive");
    archiveRevision(repository, revision, archive);
    const carrier = join(repository, STARTER_CARRIER_ROOT, tag);
    const retained = PAIR.every((file) => existsSync(join(carrier, file)));
    const inputs = retained ? { manifest: join(carrier, MANIFEST), lockfile: join(carrier, LOCK) } : registryInputs(work, archive, version, revision);
    return extract(work, archive, "released", version, revision, inputs.manifest, inputs.lockfile);
  } finally { rmSync(work, { recursive: true, force: true }); }
}

/** A release candidate's snapshot from a clean tree's HEAD, in released or candidate mode; never with provider qualification. */
export function snapshotFromTree(tree: string, manifest: string, lockfile: string, candidate?: string): string {
  if (candidate !== undefined && resolve(candidate) !== resolve(manifest))
    refuse("starter_snapshot_arguments_invalid", `--candidate ${candidate}`, "candidate extraction reads the verified packs manifest as its manifest",
      "pass the same packs manifest to --candidate and --manifest", `${COMMAND} snapshot --tree <dir>`);
  const status = git(tree, ["status", "--porcelain"]);
  if (status) refuse("starter_snapshot_tree_dirty", status.split("\n")[0]!, "a snapshot is a function of a committed revision",
    "commit or remove the changes", `${COMMAND} snapshot --tree ${tree}`);
  const top = git(tree, ["rev-parse", "--show-toplevel"]), revision = git(tree, ["rev-parse", "HEAD"]);
  const work = mkdtempSync(join(tmpdir(), "openlup-starter-carrier-"));
  try {
    const archive = join(work, "archive");
    archiveRevision(top, revision, archive);
    return extract(work, archive, candidate === undefined ? "released" : "candidate", archivedCoreVersion(archive), revision, manifest, lockfile);
  } finally { rmSync(work, { recursive: true, force: true }); }
}

function writeOrCheck(snapshot: string, options: Map<string, string>): void {
  const out = options.get("--out"), check = options.get("--check");
  if (out !== undefined) {
    if (existsSync(out)) {
      if (!readFileSync(out).equals(Buffer.from(snapshot, "utf8"))) refuse("starter_snapshot_out_exists", out, "an existing snapshot is never replaced with different bytes",
        "compare with --check, or choose another path", `${COMMAND} snapshot … --check ${out}`);
      process.stdout.write(`${out}: unchanged\n`);
      return;
    }
    mkdirSync(dirname(resolve(out)), { recursive: true });
    writeFileSync(out, snapshot, { flag: "wx" });
    process.stdout.write(`${out}: ${Buffer.byteLength(snapshot)} bytes, sha256 ${createHash("sha256").update(snapshot).digest("hex")}\n`);
    return;
  }
  const difference = existsSync(check!) ? snapshotBytesDifference(readFileSync(check!), snapshot) : "missing";
  if (difference !== undefined) refuse("starter_snapshot_differs", difference, `${check} is not the snapshot of this extraction`,
    "regenerate the snapshot in the change that alters managed starter files", `${COMMAND} snapshot … --check ${check}`);
  process.stdout.write(`${check}: matches\n`);
}

const hasGitTag = (repository: string, tag: string): boolean => {
  try { git(repository, ["rev-parse", "--verify", "--quiet", `refs/tags/${tag}^{commit}`]); return true; } catch { return false; }
};

/**
 * Reconstructs the untagged prepared candidate's snapshot from HEAD using HEAD's own extract.mjs
 * in candidate mode. Only valid for the exact core version currently prepared in HEAD when its
 * release tag does not exist yet and no released manifest/lock pair is committed.
 */
function snapshotFromPreparedCandidate(repository: string, tag: string, revision = git(repository, ["rev-parse", "HEAD"])): string {
  const match = CARRIER_NAME.exec(tag);
  if (!match) refuse("starter_snapshot_tag_invalid", tag, "a starter tag is openlup-core-v<MAJOR.MINOR.PATCH>", "name an existing core release tag", `${COMMAND} verify-committed`);
  const version = match[1]!;
  const work = mkdtempSync(join(tmpdir(), "openlup-starter-carrier-"));
  try {
    const archive = join(work, "archive");
    archiveRevision(repository, revision, archive);
    const archivedVersion = archivedCoreVersion(archive);
    if (archivedVersion !== version)
      refuse("starter_carrier_version_mismatch", `${tag} (HEAD core version ${archivedVersion})`,
        "an untagged prepared carrier must match HEAD's core package version", "commit the release version bump or fetch the release tag", `${COMMAND} verify-committed`);
    const packsRaw = join(work, "candidate-packs");
    mkdirSync(packsRaw, { recursive: true });
    const packs = realpathSync(packsRaw);
    const inventory = JSON.parse(readFileSync(join(archive, "config/openlup-packages.json"), "utf8")) as { packages: Array<{ name: string; publish: boolean }> };
    const rows = inventory.packages.filter((row) => row.publish).map(({ name }) => {
      const filename = `${name.slice(1).replace("/", "-")}-${version}.tgz`;
      const bytes = Buffer.from(`prepared-candidate:${name}@${version}\n`);
      writeFileSync(join(packs, filename), bytes);
      return {
        name,
        version,
        filename,
        sha256: createHash("sha256").update(bytes).digest("hex"),
        integrity: `sha512-${createHash("sha512").update(bytes).digest("base64")}`,
      };
    });
    const manifest = join(packs, "packages-manifest.json");
    writeFileSync(manifest, JSON.stringify({ schemaVersion: 2, commit: revision, packages: rows }));
    const application = JSON.parse(readFileSync(join(archive, "examples/neutral-store/package.json"), "utf8")) as Record<string, unknown>;
    const profile = application.providerQualification;
    delete application.providerQualification;
    if (profile && plainObject(application.scripts)) delete application.scripts["provider:qualify"];
    for (const section of SECTIONS) {
      const group = application[section];
      if (!plainObject(group)) continue;
      for (const name of Object.keys(group)) if (name.startsWith("@openlup/")) group[name] = version;
    }
    const lockDir = join(work, "candidate-lock");
    mkdirSync(lockDir, { recursive: true });
    const lockfile = join(lockDir, LOCK);
    writeFileSync(lockfile, `${JSON.stringify({
      name: application.name,
      version: application.version,
      lockfileVersion: 3,
      packages: {
        "": application,
        ...Object.fromEntries(rows.map((row) => [`node_modules/${row.name}`, {
          version,
          integrity: row.integrity,
          resolved: `file:${join(packs, row.filename)}`,
        }])),
      },
    }, null, 2)}\n`);
    return extract(work, archive, "candidate", version, revision, manifest, lockfile);
  } finally { rmSync(work, { recursive: true, force: true }); }
}

function validateRefreshCheckout(root: string, tag: string, entry: TreeEntry, committed: Buffer) {
  const path = preparedPath(tag), file = join(root, path);
  const invalid = (observed: string, cause: string, fix: string): never =>
    refuse("starter_carrier_refresh_refused", observed, cause, fix, REFRESH);
  let parent = root;
  for (const part of dirname(path).split("/")) {
    parent = join(parent, part);
    if (!lstatSync(parent, { throwIfNoEntry: false })?.isDirectory())
      invalid(parent, "each snapshot ancestor must be a real directory", "restore the committed checkout");
  }
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat || !stat.isFile() || (stat.mode & 0o111) !== 0)
    return invalid(path, "the destination must be a non-executable regular file", "restore the committed snapshot and mode");
  for (const member of PAIR) {
    if (lstatSync(join(dirname(file), member), { throwIfNoEntry: false }))
      invalid(member, "a released pair member exists in the checkout", "restore the committed carrier directory");
  }
  // With ls-files -v, lowercase marks assume-unchanged and S marks skip-worktree.
  const hiddenIndexTag = /^[a-zS] /u;
  const refuseHidden = (path: string) => invalid(path, "an index flag can hide pending edits", "clear assume-unchanged or skip-worktree and retry");
  const staged = documentationGit(root, ["ls-files", "-v", "--stage", "-z", "--", path]).toString("utf8");
  if (hiddenIndexTag.test(staged)) refuseHidden(path);
  if (staged !== `H ${entry.mode} ${entry.oid} 0\t${path}\0` || !readFileSync(file).equals(committed))
    invalid(path, "the snapshot has pending edits", "restore or commit the pending edits and retry");
  const hiddenInput = documentationGit(root, ["ls-files", "-v", "-z", "--", ...EXTRACTION_INPUTS])
    .toString("utf8").split("\0").find((row) => hiddenIndexTag.test(row));
  if (hiddenInput) refuseHidden(hiddenInput.slice(2));
  const changes = documentationGit(root, ["status", "--porcelain=v1", "--no-renames", "--untracked-files=all", "-z", "--", ...EXTRACTION_INPUTS]);
  if (changes.length !== 0)
    invalid(changes.toString("utf8").split("\0")[0]!, "the renderer reads committed inputs", "commit the pending edits and retry");
  return stat;
}

function refreshPrepared(root: string, requestedBase?: string): string {
  const comparison = () => resolveCarrierComparison(root, requestedBase, REFRESH);
  const { base, head } = comparison();
  const tag = preparedCarrierTagAtRevision(root, head), path = preparedPath(tag), file = join(root, path);
  const eligible = () => {
    const after = carrierTree(root, head);
    const blocker = preparedBlocker(root, tag, after, carrierTree(root, base));
    if (blocker) refuse("starter_carrier_refresh_refused", path, blocker.reason, "refresh only the current untagged and unpaired snapshot", REFRESH);
    return after.get(path)!;
  };
  const entry = eligible(), committed = documentationGit(root, ["cat-file", "blob", entry.oid]);
  const original = validateRefreshCheckout(root, tag, entry, committed);
  const bytes = Buffer.from(snapshotFromPreparedCandidate(root, tag, head), "utf8");
  const recheck = () => {
    const current = comparison();
    if (current.head !== head || current.base !== base)
      refuse("starter_carrier_refresh_refused", path, "HEAD or the comparison base moved during extraction", "retry from the current committed checkout", REFRESH);
    const destination = validateRefreshCheckout(root, tag, eligible(), committed);
    if (destination.ino !== original.ino || destination.dev !== original.dev || destination.mode !== original.mode)
      refuse("starter_carrier_refresh_refused", path, "the destination changed during extraction", "inspect the checkout and retry", REFRESH);
  };
  recheck();
  if (bytes.equals(committed)) return `${path}: unchanged`;
  const temporary = mkdtempSync(join(dirname(file), ".refresh-prepared-"));
  try {
    const output = join(temporary, SNAPSHOT);
    writeFileSync(output, bytes, { flag: "wx" });
    chmodSync(output, original.mode & 0o777);
    recheck();
    renameSync(output, file);
  } finally { rmSync(temporary, { recursive: true, force: true }); }
  return `${path}: refreshed; review and commit it with the starter change`;
}

type PreparedSelection = { tag: string; head: string; entry: TreeEntry };

function selectPreparedSnapshot(root: string, requestedBase?: string): PreparedSelection | undefined {
  const comparison = requestedBase === undefined ? undefined : resolveCarrierComparison(root, requestedBase, VERIFY_PREPARED);
  const head = comparison?.head ?? git(root, ["rev-parse", "--verify", "HEAD^{commit}"]);
  const tag = preparedCarrierTagAtRevision(root, head), after = carrierTree(root, head);
  const blocker = preparedBlocker(root, tag, after) ?? preparedBlocker(root, tag, after,
    carrierTree(root, (comparison ?? resolveCarrierComparison(root, undefined, VERIFY_PREPARED)).base));
  if (blocker?.unsafe)
    refuse("starter_carrier_refresh_refused", preparedPath(tag), blocker.reason, "restore a regular committed carrier", VERIFY);
  if (blocker) return;
  return { tag, head, entry: after.get(preparedPath(tag))! };
}

const PREPARED_FIX = `run ${REFRESH} and commit the refreshed snapshot with the starter change. Stacked branches pass --base <commit>`;
const TAGGED_FIX = "investigate the tag and the extractor; committed carriers never change";

function preparedMismatchFix(root: string, name: string): string {
  const head = documentationGit(root, ["rev-parse", "--verify", "HEAD^{commit}"]).toString("utf8").trim();
  let before: Map<string, TreeEntry> | undefined;
  try { before = carrierTree(root, resolveDocumentationBase(root, { env: {} }).base); } catch { /* Full verification can run without the policy base. */ }
  if (preparedBlocker(root, name, carrierTree(root, head), before))
    return "investigate the extractor or restore the committed snapshot";
  return PREPARED_FIX;
}

/** H1: regenerates snapshots, compares their bytes and refuses a one-byte edit as a control. */
export function verifyCommittedSnapshots(repository: string, log: (line: string) => void, prepared?: PreparedSelection): void {
  const names = prepared ? [prepared.tag] : checkStarterCarriers(repository);
  if (names.length === 0) refuse("starter_carrier_snapshot_missing", STARTER_CARRIER_ROOT, "there is no committed carrier to verify", "restore the carriers", VERIFY);
  const core = prepared ? undefined : (JSON.parse(readFileSync(join(repository, CORE_MANIFEST), "utf8")) as { version?: unknown }).version;
  const preparedTag = typeof core === "string" && STARTER_SET_VERSION.test(core) ? `openlup-core-v${core}` : undefined;
  const failures: { name: string; observed: string; fix: string; prepared: boolean }[] = [];
  for (const name of names) {
    const carrierDir = join(repository, STARTER_CARRIER_ROOT, name);
    const committed = prepared ? documentationGit(repository, ["cat-file", "blob", prepared.entry.oid]) : readFileSync(join(carrierDir, SNAPSHOT));
    const isPreparedCandidate = prepared !== undefined
      || (name === preparedTag && !hasGitTag(repository, name) && PAIR.every((file) => !existsSync(join(carrierDir, file))));
    const regenerated = isPreparedCandidate ? snapshotFromPreparedCandidate(repository, name, prepared?.head) : snapshotFromTag(repository, name);
    const difference = snapshotBytesDifference(committed, regenerated);
    const edited = Buffer.from(committed), middle = Math.floor(edited.length / 2);
    edited[middle] = edited[middle] === 0x61 ? 0x62 : 0x61;
    const control = snapshotBytesDifference(edited, decodeStrictUtf8(committed, SNAPSHOT));
    if (difference !== undefined || control === undefined) {
      const observed = [difference === undefined ? undefined : `${name}: differs at ${difference}`,
        control === undefined ? `${name}: the one-byte control was not refused` : undefined].filter(Boolean).join("; ");
      const fix = prepared ? PREPARED_FIX : isPreparedCandidate ? preparedMismatchFix(repository, name) : TAGGED_FIX;
      failures.push({ name, observed, fix, prepared: isPreparedCandidate });
    }
    const sourceLabel = isPreparedCandidate ? "prepared HEAD" : "its tag";
    log(`${name}: ${difference === undefined ? `matches ${sourceLabel}` : `differs at ${difference}`}; one-byte control refused at ${control ?? "nothing"}`);
  }
  if (failures.length) {
    const preparedFailure = failures.some((failure) => failure.prepared);
    const mixed = preparedFailure && failures.some((failure) => !failure.prepared);
    const fix = mixed ? failures.map((failure) => `${failure.name}: ${failure.fix}`).join("\n  fix: ") : failures[0]!.fix;
    const cause = preparedFailure ? "a committed snapshot differs from its source extraction" : "a committed snapshot is not its tag's extraction";
    refuse("starter_snapshot_differs", failures.map((failure) => failure.observed).join("; "), cause, fix, prepared ? VERIFY_PREPARED : VERIFY);
  }
}

// ---------------------------------------------------------------------------------------------

async function readPublishedCarrier(head: string, path: string): Promise<Buffer> {
  const url = `https://raw.githubusercontent.com/openlup/openlup/${head}/${path}`;
  const download = async () => {
    const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(30_000) });
    if (!response.ok) throw new Error(`Public starter input ${path} at ${head}: HTTP ${response.status}`);
    return Buffer.from(await response.arrayBuffer());
  };
  return download().catch(() => download());
}

function installPublishedStarter(app: string, work: string): void {
  const userConfig = join(work, "empty-user.npmrc"), globalConfig = join(work, "empty-global.npmrc");
  writeFileSync(userConfig, "");
  writeFileSync(globalConfig, "");
  execFileSync(process.execPath, [resolveNpmCli(), "ci", "--ignore-scripts", "--no-audit", "--fund=false", "--registry=https://registry.npmjs.org/"], {
    cwd: app, timeout: 300_000, stdio: ["ignore", "pipe", "pipe"],
    env: { PATH: isolatedConsumerEnv().PATH, npm_config_cache: join(work, "npm-cache"),
      npm_config_userconfig: userConfig, npm_config_globalconfig: globalConfig },
  });
}

/** Check the newly handed-off public pairs from the immutable pushed GitHub revision. */
export async function verifyPublishedPairs(repository: string, base: string,
  readPublished: (head: string, path: string) => Buffer | Promise<Buffer> = readPublishedCarrier,
  install = installPublishedStarter): Promise<string[]> {
  const comparison = resolveCarrierComparison(repository, base, VERIFY_PUBLISHED_PAIRS);
  const paths = documentationGit(repository, ["diff", "--name-only", "-z", comparison.base, comparison.head, "--", STARTER_CARRIER_ROOT])
    .toString("utf8").split("\0").filter(Boolean);
  const tags = new Set<string>();
  for (const path of paths) {
    const [tag, file, extra] = path.slice(STARTER_CARRIER_ROOT.length + 1).split("/");
    if (tag && extra === undefined && (file === MANIFEST || file === LOCK) && CARRIER_NAME.test(tag)) tags.add(tag);
  }
  for (const tag of tags) {
    checkStarterCarrier(repository, tag);
    const version = CARRIER_NAME.exec(tag)![1]!;
    const revision = git(repository, ["rev-parse", "--verify", `refs/tags/${tag}^{commit}`]);
    const work = mkdtempSync(join(tmpdir(), "openlup-public-starter-pair-"));
    try {
      for (const file of PAIR) {
        const path = `${STARTER_CARRIER_ROOT}/${tag}/${file}`;
        const committed = documentationGit(repository, ["show", `${comparison.head}:${path}`]);
        const downloaded = await readPublished(comparison.head, path);
        if (!downloaded.equals(committed))
          refuse("starter_carrier_public_bytes_mismatch", path, "the public input differs from the pushed Git blob",
            "check the exact pushed revision and restore its bytes", `${VERIFY_PUBLISHED_PAIRS} --base <commit>`);
        writeFileSync(join(work, file), downloaded);
      }
      const archive = join(work, "archive");
      archiveRevision(repository, revision, archive);
      const snapshot = extract(work, archive, "released", version, revision, join(work, MANIFEST), join(work, LOCK));
      const committedSnapshot = documentationGit(repository, ["show", `${comparison.head}:${STARTER_CARRIER_ROOT}/${tag}/${SNAPSHOT}`]);
      const difference = snapshotBytesDifference(committedSnapshot, snapshot);
      if (difference !== undefined) refuse("starter_snapshot_differs", `${tag}: ${difference}`, "the public pair must reproduce the committed tagged snapshot",
        "restore the exact qualified release inputs", `${VERIFY_PUBLISHED_PAIRS} --base <commit>`);
      const app = join(work, "store");
      install(app, work);
      const manifest = JSON.parse(readFileSync(join(work, MANIFEST), "utf8")) as { packages: { name: string; version: string }[] };
      for (const { name, version: expected } of manifest.packages) {
        const installed = JSON.parse(readFileSync(join(app, "node_modules", name, "package.json"), "utf8")) as { name?: string; version?: string };
        if (installed.name !== name || installed.version !== expected)
          refuse("starter_carrier_installed_set_mismatch", `${name}@${String(installed.version)}`, "npm ci must install the qualified set",
            "check the published lock and package integrity", `${VERIFY_PUBLISHED_PAIRS} --base <commit>`);
      }
    } finally { rmSync(work, { recursive: true, force: true }); }
  }
  return [...tags];
}

const USAGE = `usage:
  starter-carrier.ts snapshot --tag openlup-core-v<version> (--out <file> | --check <file>)
  starter-carrier.ts snapshot --tree <dir> --manifest <file> --lockfile <file> [--candidate <packs-manifest>] (--out <file> | --check <file>)
  starter-carrier.ts check [<release-inputs directory>...]
  starter-carrier.ts check-tagged
  starter-carrier.ts prepare-release-inputs <qualified-artifact-carrier-directory>
  starter-carrier.ts prepare-from-run <tag> <run-id>
  starter-carrier.ts prepare-follow-up <tag> <run-id>
  starter-carrier.ts shadow-follow-up <tag> <run-id> <base-sha> <head-sha>
  starter-carrier.ts verify-committed [--if-prepared [--base <commit>]]
  starter-carrier.ts verify-published-pairs --base <commit>
  starter-carrier.ts refresh-prepared [--base <commit>]

Stacked branches pass --base <commit> when selecting a prepared carrier.
`;

function snapshotOptions(argv: string[]): Map<string, string> {
  const options = new Map<string, string>();
  const invalid = (detail: string): never => refuse("starter_snapshot_arguments_invalid", detail, "the snapshot command takes --tag, or --tree with --manifest and --lockfile, and one of --out or --check",
    "correct the arguments", `${COMMAND} snapshot`);
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index]!, value = argv[index + 1];
    if (!["--tag", "--tree", "--manifest", "--lockfile", "--candidate", "--out", "--check"].includes(flag) || !value || value.startsWith("--") || options.has(flag))
      invalid(argv.slice(index, index + 2).join(" "));
    options.set(flag, value!);
  }
  if (options.has("--out") === options.has("--check")) invalid("exactly one of --out and --check");
  if (options.has("--tag") === options.has("--tree")) invalid("exactly one of --tag and --tree");
  if (options.has("--tag") && ["--manifest", "--lockfile", "--candidate"].some((flag) => options.has(flag))) invalid("--tag derives its own inputs");
  if (options.has("--tree") && !(options.has("--manifest") && options.has("--lockfile"))) invalid("--tree needs --manifest and --lockfile");
  return options;
}

export async function main(argv: string[], cwd: string): Promise<number> {
  const [command, ...rest] = argv;
  if (command === "snapshot") {
    const options = snapshotOptions(rest);
    const snapshot = options.has("--tag") ? snapshotFromTag(git(cwd, ["rev-parse", "--show-toplevel"]), options.get("--tag")!)
      : snapshotFromTree(options.get("--tree")!, options.get("--manifest")!, options.get("--lockfile")!, options.get("--candidate"));
    writeOrCheck(snapshot, options);
    return 0;
  }
  if (command === "check") {
    if (rest.length === 0) { for (const name of checkStarterCarriers(cwd)) process.stdout.write(`${name}: admitted\n`); return 0; }
    const carriers = realpathSync(join(cwd, STARTER_CARRIER_ROOT));
    for (const directory of rest) {
      if (!existsSync(directory) || realpathSync(dirname(resolve(cwd, directory))) !== carriers)
        refuse("starter_carrier_entry_invalid", directory, `check admits directories directly under ${STARTER_CARRIER_ROOT}/`, "name a carrier directory", `${COMMAND} check`);
      checkStarterCarrier(cwd, basename(directory));
      process.stdout.write(`${basename(directory)}: admitted\n`);
    }
    return 0;
  }
  if (command === "check-tagged" && rest.length === 0) {
    assertTaggedStarterSnapshots(cwd);
    return 0;
  }
  if ((["prepare-from-run", "prepare-follow-up"].includes(command) && rest.length === 2) || (command === "shadow-follow-up" && rest.length === 4)) {
    const shadow = command === "shadow-follow-up" ? { base: rest[2]!, head: rest[3]! } : undefined;
    console.log(JSON.stringify(await prepareFromRun(cwd, rest[0]!, Number(rest[1]), command !== "prepare-from-run", shadow)));
    return 0;
  }
  if (command === "prepare-release-inputs" && rest.length === 1) {
    const changed = prepareReleasedInputs(cwd, resolve(cwd, rest[0]!));
    process.stdout.write(changed ? "Added the qualified release inputs.\n" : "The qualified release inputs are already present.\n");
    return 0;
  }
  const ifPrepared = command === "verify-committed" && rest[0] === "--if-prepared";
  const baseArgs = ifPrepared ? rest.slice(1) : rest;
  const validBaseArgs = baseArgs.length === 0 || (baseArgs.length === 2 && baseArgs[0] === "--base");
  if (command === "refresh-prepared" && validBaseArgs) {
    const root = git(cwd, ["rev-parse", "--show-toplevel"]);
    process.stdout.write(`${refreshPrepared(root, baseArgs[1])}\n`);
    return 0;
  }
  if (command === "verify-committed" && (rest.length === 0 || (ifPrepared && validBaseArgs))) {
    const root = git(cwd, ["rev-parse", "--show-toplevel"]);
    const prepared = ifPrepared ? selectPreparedSnapshot(root, baseArgs[1]) : undefined;
    if (ifPrepared && !prepared) process.stdout.write("No prepared starter carrier to verify.\n");
    else verifyCommittedSnapshots(root, (line) => process.stdout.write(`${line}\n`), prepared);
    return 0;
  }
  if (command === "verify-published-pairs" && rest.length === 2 && rest[0] === "--base" && rest[1]) {
    const root = git(cwd, ["rev-parse", "--show-toplevel"]);
    for (const name of await verifyPublishedPairs(root, rest[1])) process.stdout.write(`${name}: installed from its public pair\n`);
    return 0;
  }
  process.stderr.write(USAGE);
  return 2;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  try { process.exitCode = await main(process.argv.slice(2), process.cwd()); } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
