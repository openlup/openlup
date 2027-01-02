import { afterAll, afterEach, expect, it } from "vitest";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { env } from "node:process";
import { readCiImage } from "../ci-image-pull.mjs";
import { readToolchainPins } from "../local-toolchain.mjs";
import { parseStorefrontVerdict } from "@openlup/platform/lifecycle";
import { serializeStorefrontVerdict } from "@openlup/platform/storefront/testing";
import { encodeStarterSnapshot, readStarterCarrierSnapshot } from "./starter-snapshot.ts";
import { qualificationReceipt, qualifyReleasedSet } from "./exact-set-qualification.mjs";
import { migrateStarterOwned, reconcileClientBoundaryCustomization, starterFixtureCheckoutFiles, starterFixtureQuoteFiles, reconcileRenewalEnablement, targetRenewalEnablementEntry } from "./distribution-cli-proof/starter-reconcile.ts";
import { assertCompleteStarter, assertUpgradeConflict, includeSettingsHost, managedPauseSettingsTarget, starterSettingsHost, reconcileLifecycleCustomization, reconcileStarterLocalPort,
  proveStarterPortRefusals, proveStarterFixtureCommands, proveStarterFixtureRefusals, proveStarterDisposableProofOptions,
  reconcileReminderInstallationTest, proveStarterCatalogueWrappers, retiresStarterCatalogue, proveStarterCatalogue130,
  reminderInstallationTest, starterLifecycle, starterBriefFiles,
  starterOptionalOwnedFiles, starterUpgradeSnapshot,
  starterDisplayFiles, reconcileDisplayCustomization, reconcileStarterAgentGuide,
  starterSubscriptionOffer, reconcileSubscriptionOfferCustomization, starterEditorPorts, starterDocumentFiles,
  reconcileDocumentCustomization, proveDistributionCliConsumer, starterCheckoutFiles,
  proveStarterMountCollision, starterClientBoundaryFiles,
  mergeStarterCareFile } from "./distribution-cli-proof.ts";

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

const checkoutAssets = ["shared/checkout-review.ts", "shared/rosca-disclosure.ts", "templates/owned-client/unit/src/checkout.tsx",
  "shared/cart-draft.ts", "templates/owned-client/unit/src/main.tsx", "templates/owned-client/unit/src/storefront-views.tsx",
  "templates/owned-client/unit/src/configurator.tsx", "templates/owned-client/unit/src/cart.tsx"];

function copyQualificationSource(source: string) {
  const repository = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
  cpSync(join(repository, "scripts"), join(source, "scripts"), { recursive: true });
  for (const path of ["config/ci-images.json", "examples/neutral-store/test/catalogue-upgrade-fixture.ts"]) {
    mkdirSync(dirname(join(source, path)), { recursive: true });
    cpSync(join(repository, path), join(source, path));
  }
}
it("asserts the real CLI's named conflict before writes and the incomplete file/dependency refusal", () => {
  const { directory, write } = fixture(), from = starterUpgradeSnapshot(directory, "0.40.0");
  const to = { ...from, version: "0.41.0", files: { ...from.files, "z.ts": "candidate bytes" } };
  write("from.json", from); write("to.json", to); write("z.ts", "divergent bytes");
  const result = spawnSync(process.execPath, [resolve("packages/platform/src/lifecycle/openlup.mjs"), "upgrade", "apply", "--root", directory, "--from", join(directory, "from.json"), "--to", join(directory, "to.json"), "--schema-version", "0", "--json"], { encoding: "utf8" });
  expect(result.status).toBe(1); assertUpgradeConflict(JSON.parse(result.stdout), "z.ts");
  expect(readFileSync(join(directory, "z.ts"), "utf8")).toBe("divergent bytes");
  expect(() => assertCompleteStarter(directory, from)).toThrow("incomplete_application_upgrade");
  write("z.ts", from.files["z.ts"]); expect(() => assertCompleteStarter(directory, from)).not.toThrow();
  write("node_modules/@openlup/core/package.json", { version: "0.41.0" });
  expect(() => assertCompleteStarter(directory, from)).toThrow("incomplete_application_upgrade");
});

const cli = resolve("packages/platform/src/lifecycle/openlup.mjs");
const starterAssemblyMessage = [
  "OPENLUP_E_STARTER_STORE_CONFIG_REQUIRED",
  "Observed: The third argument is missing a starter StoreConfig.",
  "Cause: Native composition needs the selected configuration for its installed-policy checks.",
  "Fix: Pass the selected StoreConfig as argument three and the optional keyring as argument four.",
  "Recheck: Rerun the same readiness check or startup after correcting the call.",
].join("\n");

function runCli(args: string[], expected: number, preload?: string) {
  const result = spawnSync(process.execPath, [...(preload ? ["--import", preload] : []), cli, ...args], { encoding: "utf8" });
  expect(result.error).toBeUndefined();
  expect(result.status, result.stderr || result.stdout).toBe(expected);
  expect(result.stderr).toBe("");
  return result.stdout;
}

type FindingFacts = { code: string; observed: string; cause: string; fix: string; recheck: string };
const recheckUpgrade = "Rerun upgrade plan after repair. Apply only after a clear plan.";
const snapshot = (version: string, min: number, max: number, files: Record<string, string>) => ({ version, schema: { min, max }, files });
const byteConflict = "current bytes match neither predecessor nor candidate";
const structuralFix = "Preserve local data and move the obstruction without following it. Restore the exact predecessor or candidate state with ordinary components and the expected spelling, including absence where required.";
const fileFacts = (path: string, reason: string): FindingFacts => ({
  code: "OPENLUP_E_UPGRADE_FILE_CONFLICT", observed: path + ": " + reason,
  cause: reason === byteConflict ? "A changed managed file diverged from both snapshots." : "A managed path has a spelling, symlink or file type obstruction.",
  fix: reason === byteConflict ? "Save local changes and reconcile to exact predecessor or candidate bytes, including expected absence." : structuralFix,
  recheck: recheckUpgrade,
});
const schemaFacts = (observed: string): FindingFacts => ({
  code: "OPENLUP_E_UPGRADE_SCHEMA_RANGE", observed,
  cause: "The supplied ordinal falls outside a snapshot's declared compatibility range.",
  fix: "Read the verified applied migration count from the same database and installation profile. If status refuses, resolve catalogue or ledger admission there before using a count. Use the observed count and a compatible released snapshot pair. If the ranges do not overlap, stop this hop and use a documented intermediate hop only if one exists. If the database needs a forward migration, follow the application migration chain and observe again. Keep the original pair after apply has written files.",
  recheck: recheckUpgrade,
});
const findingText = ({ code, observed, cause, fix, recheck }: FindingFacts) =>
  `${code}\nObserved: ${observed}\nCause: ${cause}\nFix: ${fix}\nRecheck: ${recheck}\n`;

function expectFindings(findings: FindingFacts[], facts: FindingFacts[], text: string) {
  expect(findings.map(({ code, observed, cause, fix, recheck }) => ({ code, observed, cause, fix, recheck }))).toEqual(facts);
  for (const finding of facts) expect(text).toContain(findingText(finding));
}

function upgradeFixture() {
  const { directory, write } = fixture();
  const app = join(directory, "app");
  mkdirSync(app);
  const args = (verb: "plan" | "apply", ordinal: string | number) =>
    ["upgrade", verb, "--root", app, "--from", join(directory, "from.json"), "--to", join(directory, "to.json"), "--schema-version=" + ordinal];
  const report = (options: string[], status = 0, preload?: string) => {
    const value = JSON.parse(runCli([...options, "--json"], status, preload));
    expect(value).toMatchObject({ formatVersion: 1, exitCode: status,
      state: status === 0 ? "complete" : status === 74 ? "failed" : "refused", conflicts: expect.any(Array) });
    if (value.plan) expect(Object.keys(value.plan).sort()).toEqual(["files", "fromVersion", "schemaVersion", "toVersion"]);
    return value;
  };
  return { directory, write, app, args, report };
}

it.each(["plan", "apply"] as const)("reports distinct and mixed conflicts for %s in both forms without writing", verb => {
  const { write, app, args, report } = upgradeFixture();
  const previous = { "a.txt": "a-old", "z.txt": "z-old" };
  write("from.json", snapshot("before", 1, 2, previous));
  write("to.json", snapshot("after", 2, 3, { "a.txt": "a-new", "z.txt": "z-new" }));
  write("app/a.txt", previous["a.txt"]); write("app/z.txt", previous["z.txt"]);
  const cases = [
    { ordinal: 1, conflict: false, range: "schema 1 is outside after range 2..3" },
    { ordinal: 3, conflict: false, range: "schema 3 is outside before range 1..2" },
    { ordinal: 2, conflict: true, range: "" },
    { ordinal: 0, conflict: true, range: "schema 0 is outside before range 1..2", second: "schema 0 is outside after range 2..3" },
  ];
  for (const { ordinal, conflict, range, second } of cases) {
    const observed = conflict ? "local" : previous["z.txt"];
    write("app/z.txt", observed);
    const ranges = [range, second].filter((entry): entry is string => Boolean(entry));
    const conflicts = ranges.map(reason => ({ path: "", reason }));
    if (conflict) conflicts.push({ path: "z.txt", reason: byteConflict });
    const output = report(args(verb, ordinal), 1);
    expect(output.conflicts).toEqual(conflicts);
    expect(output.applied).toEqual([]);
    if (verb === "apply") expect(output).not.toHaveProperty("plan");
    else expect(output.plan.files).toContainEqual({ path: "a.txt", action: "replace" });
    expectFindings(output.findings, [...ranges.map(schemaFacts), ...(conflict ? [fileFacts("z.txt", byteConflict)] : [])], runCli(args(verb, ordinal), 1));
    expect(readdirSync(app).sort()).toEqual(["a.txt", "z.txt"]);
    expect(readFileSync(join(app, "a.txt"), "utf8")).toBe(previous["a.txt"]);
    expect(readFileSync(join(app, "z.txt"), "utf8")).toBe(observed);
  }
  write("app/z.txt", previous["z.txt"]);
  write("to.json", snapshot("after", 3, 4, previous));
  const reason = "schema 2 is outside after range 3..4";
  const output = report(args(verb, 2), 1);
  expect(output.conflicts).toEqual([{ path: "", reason }]);
  expectFindings(output.findings, [schemaFacts(reason)], runCli(args(verb, 2), 1));
});

it("reports the owned client refusal for an ordinary explicit-snapshot app", () => {
  const { write, app, args, report } = upgradeFixture();
  const path = "owned/client/theme.txt";
  const reason = "managed path overlaps the store-owned client directory";
  write("app/ownership.json", { ownedClient: { directory: "owned/client/", upgrade: "preserve" } });
  write(`app/${path}`, "original");
  write("from.json", snapshot("before", 0, 0, { [path]: "original" }));
  write("to.json", snapshot("after", 0, 0, { [path]: "candidate" }));
  for (const verb of ["plan", "apply"] as const) {
    const output = report(args(verb, 0), 1);
    expect(output.conflicts).toEqual([{ path, reason }]);
    expect(output.applied).toEqual([]);
    expectFindings(output.findings, [{
      code: "OPENLUP_E_UPGRADE_FILE_CONFLICT",
      observed: `${path}: ${reason}`,
      cause: "The snapshots claim a path reserved for the store's client.",
      fix: "Use snapshots that leave the store-owned client directory outside managed files.",
      recheck: recheckUpgrade,
    }], runCli(args(verb, 0), 1));
    expect(readFileSync(join(app, path), "utf8")).toBe("original");
  }
});

it("admits inclusive bounds and gives equal actions, writes and no-op replays at different ordinals", () => {
  const { write, app, args, report } = upgradeFixture();
  const max = Number.MAX_SAFE_INTEGER;
  write("from.json", snapshot("before", 0, max, { "a.txt": "old", "remove.txt": "remove" }));
  write("to.json", snapshot("after", 0, max, { "a.txt": "new", "create.txt": "created" }));
  const prepare = () => {
    rmSync(app, { recursive: true, force: true });
    write("app/a.txt", "old"); write("app/remove.txt", "remove");
  };
  let admitted: unknown;
  for (const ordinal of [0, max]) {
    prepare();
    const plan = report(args("plan", ordinal));
    expect(plan.conflicts).toEqual([]);
    expect(plan.plan.schemaVersion).toBe(ordinal);
    expect(plan.plan.files).toEqual([
      { path: "a.txt", action: "replace" }, { path: "create.txt", action: "create" }, { path: "remove.txt", action: "remove" },
    ]);
    expect(runCli(args("plan", ordinal), 0)).toContain("a.txt: replace (upgrade-managed)\n");
    expect(readFileSync(join(app, "a.txt"), "utf8")).toBe("old");
    const completed = report(args("apply", ordinal));
    expect(completed.conflicts).toEqual([]);
    expect(completed.plan).toEqual(plan.plan);
    expect(completed.applied).toEqual(["a.txt", "create.txt", "remove.txt"]);
    const names = readdirSync(app).sort();
    expect(names).toEqual(["a.txt", "create.txt"]);
    const writes = names.map(path => readFileSync(join(app, path), "utf8"));
    expect(writes).toEqual(["new", "created"]);
    const transition = { actions: plan.files, applied: completed.applied, writes };
    if (admitted) expect(transition).toEqual(admitted);
    admitted = transition;
    const replay = report(args("apply", ordinal));
    expect(replay.conflicts).toEqual([]);
    expect(replay.applied).toEqual([]);
    expect(replay.files.every((file: { action: string }) => file.action === "already-applied")).toBe(true);
    expect(runCli(args("apply", ordinal), 0)).toContain("a.txt: already-applied (upgrade-managed)\n");
    expect(names.map(path => readFileSync(join(app, path), "utf8"))).toEqual(writes);
  }
  write("from.json", '{"version":"before","schema":{"min":1e0,"max":1.0},"files":{}}');
  expect(report(args("plan", 1)).conflicts).toEqual([]);
});

it("names structural conflicts and repairs an obstructed target-only creation by preserving and moving the entry", () => {
  const { directory, write, app, args, report } = upgradeFixture();
  write("outside.txt", "preserved local data");
  write("app/block", "parent bytes"); write("app/alias.txt", "alias bytes"); write("app/folder/child", "child bytes");
  symlinkSync("../outside.txt", join(app, "link.txt"));
  write("from.json", snapshot("before", 0, 0, {}));
  write("to.json", snapshot("after", 0, 0, { "Alias.txt": "create", "block/item": "create", folder: "replace", "link.txt": "create" }));
  // Reproduce the filesystem observation on case-sensitive runners too.
  write("alias.mjs", `import { promises as fs } from "node:fs";
    const lstat = fs.lstat.bind(fs);
    fs.lstat = (path, ...args) => lstat(path.endsWith("/Alias.txt") ? path.replace(/Alias.txt$/, "alias.txt") : path, ...args);`);
  const preload = join(directory, "alias.mjs");
  const conflicts = [
    { path: "Alias.txt", reason: "managed path spelling differs from directory entry" },
    { path: "block/item", reason: "managed parent is not a directory" },
    { path: "folder", reason: "managed path is not a regular file" },
    { path: "link.txt", reason: "symlink in managed path" },
  ];
  for (const verb of ["plan", "apply"] as const) {
    const output = report(args(verb, 0), 1, preload);
    expect(output.conflicts).toEqual(conflicts);
    expectFindings(output.findings, conflicts.map(({ path, reason }) => fileFacts(path, reason)), runCli(args(verb, 0), 1, preload));
  }
  write("to.json", snapshot("after", 0, 0, { "link.txt": "candidate bytes" }));
  expect(report(args("apply", 0), 1).conflicts).toEqual([conflicts.at(-1)]);
  renameSync(join(app, "link.txt"), join(app, "saved-link"));
  expect(report(args("plan", 0)).conflicts).toEqual([]);
  expect(report(args("apply", 0)).applied).toEqual(["link.txt"]);
  expect(readFileSync(join(app, "link.txt"), "utf8")).toBe("candidate bytes");
  expect(readlinkSync(join(app, "saved-link"))).toBe("../outside.txt");
  expect(readFileSync(join(directory, "outside.txt"), "utf8")).toBe("preserved local data");
  expect(report(args("apply", 0)).applied).toEqual([]);
});

const legacyEvidence = { declared: "Not established", bound: "Not established", checked: "The command could not complete",
  unknown: ["Remaining application and filesystem state"] };
const legacyRecheck = "Rerun the same command after repair.";

function expectExactRefusal(options: string[], status: 64 | 74, facts: FindingFacts) {
  const state = status === 64 ? "refused" : "failed";
  const expected = { formatVersion: 1, command: "openlup", state, exitCode: status, findings: [{ ...facts, evidence: legacyEvidence }] };
  expect(runCli([...options, "--json"], status)).toBe(JSON.stringify(expected) + "\n");
  const docs = readFileSync(resolve("packages/core/docs/guide/reference/cli.md"), "utf8");
  const help = docs.split("<!-- generated:cli:openlup -->\n```text\n")[1]!.split("```")[0]!;
  expect(runCli(options, status)).toBe(findingText(facts)
    + "Declared: Not established\nBound: Not established\nChecked: The command could not complete\nUnknown: Remaining application and filesystem state\n"
    + help + "\n");
}

const inputFacts = (observed: string, fix = "Correct the invocation using an ordinary app directory, readable exact JSON snapshots and the observed schema ordinal."): FindingFacts => ({
  code: "OPENLUP_E_CLI_INPUT", observed, cause: "Invalid command or input syntax.", fix, recheck: recheckUpgrade,
});
const upgradeFailure: FindingFacts = {
  code: "OPENLUP_E_CLI_FAILURE", observed: "The upgrade operation could not complete; raw error details are withheld.",
  cause: "Snapshot admission, installed lifecycle loading or a filesystem operation failed.",
  fix: "Check the original snapshots' validity and identity, the app root and filesystem access, and availability of the installed target CLI. If apply failed after writes, restore access and resume with the identical snapshots under exclusive access.",
  recheck: recheckUpgrade,
};

it("keeps strict parser errors generic and gives parsed upgrade commands their own trusted-packs fix", () => {
  const generic = {
    ...inputFacts("The operation could not complete; raw input and application errors are withheld.",
      "Check the command, readable JSON snapshots and schema ordinal, the catalogue JSON, or the trusted --app module and its documented export. After a partial upgrade, rerun the identical snapshots under exclusive access."),
    recheck: legacyRecheck,
  };
  for (const options of [["--unexpected", "upgrade", "plan"], ["upgrade", "plan", "--root"]]) {
    expectExactRefusal(options, 64, generic);
  }
  const { report } = upgradeFixture();
  const options = ["upgrade", "plan", "--trusted-packs", "x"];
  const output = report(options, 64);
  expect(output.conflicts).toEqual([]);
  expectFindings(output.findings, [inputFacts("Trusted pack paths are exclusive to catalogue project.",
    "Remove --trusted-packs, which applies only to catalogue commands, and rerun the same upgrade command.")], runCli(options, 64));
});

it.each(["plan", "apply"] as const)("distinguishes %s input gates from rejected snapshot and installed-entry failures", verb => {
  const { directory, write, args, report } = upgradeFixture();
  write("from.json", '{"version":"before","schema":{"min":1e0,"max":1.0},"files":{}}');
  write("to.json", snapshot("after", 1, 1, {}));
  const refusal = (options: string[], status: 64 | 74, facts: FindingFacts, preload?: string) => {
    const output = report(options, status, preload);
    expect(output.conflicts).toEqual([]);
    expect(output).not.toHaveProperty("applied");
    expectFindings(output.findings, [facts], runCli(options, status, preload));
  };
  expect(report(args(verb, 1)).conflicts).toEqual([]);
  for (const ordinal of ["oops", "-1", "1.0", "1e0", "01", "9007199254740992"]) {
    refusal(args(verb, ordinal), 64, inputFacts("Upgrade options do not match the public syntax."));
  }
  const inputError = inputFacts("Upgrade requires an ordinary app directory and valid snapshot JSON.");
  write("bad-root", "regular file");
  refusal(args(verb, 1).map((arg, index) => index === 3 ? join(directory, "bad-root") : arg), 64, inputError);
  write("from.json", "{");
  refusal(args(verb, 1), 64, inputError);
  for (const [min, max] of [[2, 1], [0, Number.MAX_SAFE_INTEGER + 1]]) {
    write("from.json", snapshot("before", min!, max!, {}));
    refusal(args(verb, 1), 74, upgradeFailure);
  }
  rmSync(join(directory, "from.json"));
  refusal(args(verb, 1), 74, upgradeFailure);
  write("from.json", snapshot("before", 1, 1, {}));
  write("unavailable.mjs", `import { registerHooks } from "node:module";
    registerHooks({ resolve(specifier, context, next) {
      if (specifier === "@openlup/platform/lifecycle") throw new Error("synthetic-private-detail");
      return next(specifier, context);
    } });`);
  refusal(args(verb, 1), 74, upgradeFailure, join(directory, "unavailable.mjs"));
});

it("reports an I/O failure after one replacement and resumes with the identical pair", () => {
  const { directory, write, app, args, report } = upgradeFixture();
  write("from.json", snapshot("before", 0, 0, { a: "a-old", b: "b-old" }));
  write("to.json", snapshot("after", 0, 0, { a: "a-new", b: "b-new" }));
  write("fail.mjs", `import { promises as fs } from "node:fs";
    const rename = fs.rename.bind(fs);
    fs.rename = async (source, target) => {
      if (target.endsWith("/b")) throw new Error("synthetic-private-detail");
      await rename(source, target);
    };`);
  const preload = join(directory, "fail.mjs");
  const bytes = () => ["a", "b"].map(path => readFileSync(join(app, path), "utf8"));
  const apply = args("apply", 0);
  for (const json of [true, false]) {
    write("app/a", "a-old"); write("app/b", "b-old");
    if (json) {
      const output = report(apply, 74, preload);
      expect(output.conflicts).toEqual([]);
      expect(output).not.toHaveProperty("applied");
      expect(output.findings).toEqual([{ ...upgradeFailure, evidence: legacyEvidence }]);
    } else expect(runCli(apply, 74, preload)).toContain(findingText(upgradeFailure));
    expect(bytes()).toEqual(["a-new", "b-old"]);
    expect(readdirSync(app).sort()).toEqual(["a", "b"]);
    expect(report(apply).applied).toEqual(["b"]);
    expect(bytes()).toEqual(["a-new", "b-new"]);
    expect(report(apply).applied).toEqual([]);
  }
});

it("keeps legacy verify bytes and discloses only the exact stage-3 native Error message", () => {
  const { directory, write } = fixture();
  const stage3 = {
    code: "OPENLUP_E_CLI_FAILURE",
    observed: "createVerificationInput() failed while assembling observations; raw application errors are withheld.",
    cause: "Executing createVerificationInput() in the trusted --app module failed before readiness evaluation.",
    fix: "Ensure createVerificationInput() assembles read-only ReadinessInput observations and closes its own resources without throwing.",
    recheck: legacyRecheck,
  };
  const stage1 = {
    ...stage3, observed: "The --app module could not be loaded; raw application errors are withheld.",
    cause: "Importing the trusted --app module failed before createVerificationInput() could be checked.",
    fix: "Check that the --app path exists, resolves its imports and evaluates without top-level errors.",
  };
  const stage2 = {
    ...stage3, observed: "The loaded --app module does not export a createVerificationInput() function.",
    cause: "The trusted --app module loaded, but createVerificationInput was absent or not a function.",
    fix: "Export a createVerificationInput() function returning ReadinessInput from the --app module.",
  };
  const allowed = {
    ...stage3, observed: "createVerificationInput() failed while assembling observations.",
    cause: stage3.cause + "\n" + starterAssemblyMessage,
  };
  const message = JSON.stringify(starterAssemblyMessage);
  const factory = (body: string, async = "") => `export ${async} function createVerificationInput() { ${body} }`;
  const noApp = JSON.parse(runCli(["verify", "--json"], 2));
  expect(noApp).not.toHaveProperty("storefront");
  expect(noApp).toMatchObject({
    formatVersion: 1, command: "verify", state: "unknown", exitCode: 2, findings: [{ code: "OPENLUP_E_APP_UNKNOWN" }],
  });
  expect(JSON.parse(runCli(["verify", "--app", "", "--json"], 64))).toMatchObject({
    formatVersion: 1, state: "refused", exitCode: 64, findings: [{ code: "OPENLUP_E_CLI_INPUT" }],
  });
  for (const [source, facts] of [
    ["export const = 1;", stage1],
    [`throw new Error(${message});`, stage1],
    ['export const createVerificationInput = "synthetic-private-detail";', stage2],
    [factory('throw new Error("synthetic-private-detail");'), stage3],
    [factory(`throw new Error("synthetic-private-prefix" + ${message});`), stage3],
    [factory(`throw new Error(${message} + "synthetic-private-suffix");`, "async"), stage3],
    [factory(`throw { message: ${message} };`), stage3],
    [factory(`throw Object.create(new Error(${message}));`), stage3],
    [factory(`const error = new Error(); delete error.message; throw error;`), stage3],
    [factory(`const error = new Error(); Object.defineProperty(error, "message", { get() {
      process.stdout.write("accessor invoked"); return ${message};
    } }); throw error;`), stage3],
    [factory(`throw new Proxy(new Error(${message}), { getOwnPropertyDescriptor() { process.stdout.write("proxy trap invoked"); } });`), stage3],
    [factory(`const error = new Error(${message}, { cause: "synthetic-private-cause" }); error.stack = "synthetic-private-stack"; throw error;`), allowed],
    [factory(`throw new Error(${message});`, "async"), allowed],
  ] as const) {
    write("verify.mjs", source);
    expectExactRefusal(["verify", "--app", join(directory, "verify.mjs")], 74, facts);
  }
});

it("retains a failed pair receipt when published visibility refuses before execution", () => {
  const { directory, write } = fixture(), path = join(directory, "receipt.json");
  const tag = "openlup-core-v0.41.0", commit = "a".repeat(40), previous = env.OPENLUP_REGISTRY_READY;
  write("receipt.json", { ...qualificationReceipt(tag, commit), result: "PASS" });
  try {
    env.OPENLUP_REGISTRY_READY = "false";
    expect(() => qualifyReleasedSet(tag, commit, path, true)).toThrow("published set not visible");
    const receipt = JSON.parse(readFileSync(path, "utf8"));
    expect(receipt.result).toBe("FAIL"); expect(receipt.upgrade.result).toBe("FAIL");
    expect(receipt.upgrade.endedAt).toBe(receipt.endedAt);
  } finally { if (previous === undefined) delete env.OPENLUP_REGISTRY_READY; else env.OPENLUP_REGISTRY_READY = previous; }
});

it.each(["Node", "npm", "repository"])("refuses a qualification toolchain patch mismatch from the %s pins", pin => {
  const { directory, write } = fixture();
  const repository = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
  const realPins = readToolchainPins(repository);
  const nextPatch = (version: string) => version.replace(/\d+$/u, patch => String(Number(patch) + 1));
  const observedNpm = nextPatch(realPins.npm.slice("npm@".length));
  const nodePin = pin === "Node" ? nextPatch(process.versions.node) : process.versions.node;
  const npmPin = "npm@" + (pin === "npm" ? nextPatch(observedNpm) : observedNpm);
  const source = pin === "repository" ? repository : join(directory, "source");
  if (pin !== "repository") {
    copyQualificationSource(source);
    write("source/.nvmrc", nodePin + "\n");
    write("source/package.json", { type: "module", packageManager: npmPin });
  }
  write("bin/npm", `#!/bin/sh\n[ "$1" = --version ] || exit 2\nprintf '%s\\n' '${observedNpm}'\n`);
  chmodSync(join(directory, "bin/npm"), 0o755);
  const receipt = join(directory, "receipt.json");
  const result = spawnSync(process.execPath, [join(source, "scripts/packages/exact-set-qualification.mjs"),
    "openlup-core-v1.0.0", "a".repeat(40), receipt, "--candidate", join(directory, "manifest.json")],
    { cwd: directory, env: { ...env, PATH: join(directory, "bin") + ":" + env.PATH }, encoding: "utf8", timeout: 10_000 });
  const requiredNode = "v" + (pin === "repository" ? realPins.node : nodePin).replace(/^v/u, "");
  const error = requiredNode === process.version
    ? `Qualification requires ${pin === "repository" ? realPins.npm : npmPin}. Found npm@${observedNpm}.`
    : `Qualification requires Node ${requiredNode}. Found ${process.version}.`;
  expect(result.status, result.error?.message ?? result.stderr).toBe(1);
  expect(result.stderr).toContain(error);
  expect(JSON.parse(readFileSync(receipt, "utf8"))).toMatchObject({ result: "FAIL", error: expect.stringContaining(error) });
});

it("moves qualification, schema upgrade, package SBOM and release BOM together on an npm pin update", () => {
  const { directory, write } = fixture(), source = join(directory, "source");
  const realPins = readToolchainPins(resolve(import.meta.dirname, "../.."));
  const updatedNpm = realPins.npm.slice("npm@".length).replace(/\d+$/u, patch => String(Number(patch) + 1));
  const tag = "openlup-core-v1.0.0", commit = "a".repeat(40), receipt = join(directory, "receipt.json");
  copyQualificationSource(source);
  write("source/.nvmrc", process.versions.node + "\n");
  const pin = (packageManager: string) => write("source/package.json", { type: "module", packageManager });
  pin(realPins.npm);
  write("bin/npm", `#!/bin/sh
case "$1" in
  --version) printf '%s\n' '${updatedNpm}' ;;
  sbom) printf '%s\n' '{}' ;;
  *) exit 2 ;;
esac
`);
  write("bin/skopeo", "#!/bin/sh\nprintf '%s\\n' 'different manifest'\n");
  for (const command of ["npm", "skopeo"]) chmodSync(join(directory, "bin", command), 0o755);
  const run = (...args: string[]) => spawnSync(process.execPath, args, {
    cwd: source, encoding: "utf8", timeout: 10_000,
    env: { ...env, PATH: join(directory, "bin") + ":" + env.PATH, OPENLUP_QUALIFICATION_DATABASE_URL: "postgresql://localhost/unused" },
  });
  const script = "scripts/packages/exact-set-qualification.mjs";
  const qualify = () => run(script, tag, commit, receipt, "--candidate", join(directory, "manifest.json"));
  const schema = () => {
    write("receipt.json", { ...qualificationReceipt(tag, commit), result: "PASS", upgrade: { result: "PASS" } });
    return run(script, tag, commit, receipt, "--schema-upgrade");
  };
  const sbom = () => run("--input-type=module", "--eval", `
    import { qualifiedSboms } from "./${script}";
    await qualifiedSboms(".", "unused.tar", { manifestDigest: "different digest" }, [], ${JSON.stringify(receipt)});
  `);
  const scanner = readCiImage("qualification-syft");
  const digest = "sha256:" + "c".repeat(64);
  const bom = () => run("--input-type=module", "--eval", `
    import { generateExactSetReleaseBom } from "./scripts/packages/generate-release-bom.ts";
    generateExactSetReleaseBom(".", ".", ${JSON.stringify({
      image: { name: "ghcr.io/openlup/neutral-store-starter", platform: "linux/amd64", manifestDigest: digest, baseImageDigest: readCiImage("starter-node").digest },
      sbom: {
        packages: { sha256: "a".repeat(64), tool: { name: "npm", version: updatedNpm } },
        image: { sha256: "b".repeat(64), subjectDigest: digest, tool: { name: "syft", version: scanner.tag.slice(1), imageDigest: scanner.digest } },
      },
      setVersion: "invalid",
    })});
  `);
  const npmMismatch = `Qualification requires ${realPins.npm}. Found npm@${updatedNpm}.`;
  const expectRefusal = (result: ReturnType<typeof run>, reason: string) => {
    expect(result.status, result.error?.message ?? result.stderr).toBe(1);
    expect(result.stderr).toContain(reason);
  };
  for (const stage of [qualify, schema, sbom]) expectRefusal(stage(), npmMismatch);
  expectRefusal(bom(), "sbom_identity_mismatch");
  expect(existsSync(receipt + ".packages.cdx.json")).toBe(false);

  pin("npm@" + updatedNpm);
  // Each deliberately incomplete input reaches the next check only after the version passes.
  // The candidate snapshot check runs first and needs the fixture's missing Git revision.
  expectRefusal(qualify(), `Command failed: git rev-parse ${commit}^{commit}`);
  expectRefusal(schema(), "receipt.json.applications");
  expectRefusal(sbom(), "sbom_image_digest_mismatch");
  expect(readFileSync(receipt + ".packages.cdx.json", "utf8")).toBe("{}\n");
  expectRefusal(bom(), "set_identity_mismatch");

  const otherNode = process.versions.node.replace(/\d+$/u, patch => String(Number(patch) + 1));
  write("source/.nvmrc", otherNode + "\n");
  expectRefusal(schema(), `Qualification requires Node v${otherNode}. Found ${process.version}.`);
});

it.each(["1.0.0", "1.1.0"])("migrates the 0.43 starter contracts and creates only the documented target-only owned files through the %s CLI", version => {
  const { directory: app, write } = fixture(), { directory: target, write: candidate } = fixture();
  const created = ["owned/quote-shipping.ts", "owned/renewal-policy.ts", "owned/catalogue.json"];
  const replaced = ["owned/store.config.ts", "owned/quote-copy.ts", "owned/subscription-editing.ts", "owned/catalogue.ts"];
  for (const path of [...created, ...replaced]) candidate(path, `candidate ${path}`);
  for (const path of replaced) write(path, `previous ${path}`);
  write("owned/renewal.config.ts", "previous retention"); candidate("owned/renewal.config.ts", "candidate retention");
  const from = starterUpgradeSnapshot(app, "0.43.0"), to = starterUpgradeSnapshot(target, version);
  migrateStarterOwned(app, target, from, to);
  expect(readFileSync(join(app, "owned/renewal.config.ts"), "utf8")).toBe(version === "1.1.0" ? "candidate retention" : "previous retention");
  expect(Object.keys(to.files).filter(path => path.startsWith("owned/"))).toEqual(created);
  expect(Object.keys(from.files).some(path => path.startsWith("owned/"))).toBe(false);
  for (const path of replaced) expect(readFileSync(join(app, path), "utf8")).toBe(`candidate ${path}`);
  write("from.json", from); write("to.json", to);
  const run = () => spawnSync(process.execPath, [resolve("packages/platform/src/lifecycle/openlup.mjs"), "upgrade", "apply", "--root", app, "--from", join(app, "from.json"), "--to", join(app, "to.json"), "--schema-version", "0", "--json"], { encoding: "utf8" });
  write(created[0], "local divergence");
  const refused = run(); expect(refused.status).toBe(1); assertUpgradeConflict(JSON.parse(refused.stdout), created[0]);
  rmSync(join(app, created[0]));
  const result = run(); expect(result.status, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout).applied.sort()).toEqual([...created].sort());
  for (const path of created) expect(readFileSync(join(app, path), "utf8")).toBe(`candidate ${path}`);
  expect(JSON.parse(run().stdout).applied).toEqual([]);
  write("owned/quote-copy.ts", "later customization");
  migrateStarterOwned(app, target, { ...from, version: "1.0.0" }, { ...to, version: "1.0.0" });
  expect(readFileSync(join(app, "owned/quote-copy.ts"), "utf8")).toBe("later customization");
});

it("migrates only the pristine retention contract from 1.0.0 to 1.1.0", () => {
  const { directory: app, write } = fixture(), { directory: target, write: candidate } = fixture();
  write("owned/renewal.config.ts", "previous retention"); candidate("owned/renewal.config.ts", "candidate retention");
  const from = starterUpgradeSnapshot(app, "1.0.0"), to = starterUpgradeSnapshot(target, "1.1.0");
  migrateStarterOwned(app, target, from, to);
  expect(readFileSync(join(app, "owned/renewal.config.ts"), "utf8")).toBe("candidate retention");
  expect(readFileSync(join(app, "owned.ts"), "utf8")).toBe("local bytes");
  expect(to.files).toEqual(from.files);
});

it.each(["absent", "pristine", "customized"] as const)("upgrades the browser payment declaration when the previous rail is %s", disposition => {
  const { directory: app, write } = fixture(), { directory: target, write: candidate } = fixture();
  const path = "owned/payment-rail.ts";
  const trigger = "shared/payment-element.ts";
  const old = disposition === "customized" ? "export const localProvider = true;\n" : "export const sandbox = true;\n";
  const next = "export const ownedPaymentElement = undefined;\n";
  if (disposition !== "absent") write(path, old);
  candidate(path, next);
  const from = starterUpgradeSnapshot(app, "1.5.0"), to = starterUpgradeSnapshot(target, "1.6.0");
  to.files[trigger] = "export {};\n";
  migrateStarterOwned(app, target, from, to, disposition !== "customized");
  expect(from.files[path]).toBe(disposition === "pristine" ? old : undefined);
  expect(to.files[path]).toBe(disposition === "pristine" ? next : undefined);
  if (disposition !== "absent") expect(readFileSync(join(app, path), "utf8")).toBe(old);
  write("from.json", from); write("to.json", to);
  const apply = () => spawnSync(process.execPath, [resolve("packages/platform/src/lifecycle/openlup.mjs"), "upgrade", "apply",
    "--root", app, "--from", join(app, "from.json"), "--to", join(app, "to.json"), "--schema-version", "0", "--json"], { encoding: "utf8" });
  const result = apply();
  expect(result.status, result.stderr).toBe(0);
  if (disposition === "absent") expect(existsSync(join(app, path))).toBe(false);
  else expect(readFileSync(join(app, path), "utf8")).toBe(disposition === "customized" ? old : next);
  expect(JSON.parse(apply().stdout).applied).toEqual([]);
});

it.each([
  ["owned/storefront-proof.json", "{\"formatVersion\":1,\"configurations\":[\"local\"],\"widths\":[390]}\n"],
  ["owned/host-policy.json", '{"font-src":["https://type.example.test"]}\n'],
  ["owned/host-mount.ts", "export const storeOperations = [];\n"],
  ["owned/operation-types.ts", "export {};\n"],
])("preserves the optional owned starter file %s through upgrade", (path, storeBytes) => {
  expect(starterOptionalOwnedFiles.has(path)).toBe(true);
  expect(JSON.parse(readFileSync(resolve("examples/neutral-store/ownership.json"), "utf8")).owned).toContain(path);
  for (const added of [undefined, storeBytes]) {
    const { directory: app, write } = fixture(), { directory: target, write: candidate } = fixture();
    const ownership = JSON.parse(readFileSync(join(target, "ownership.json"), "utf8"));
    candidate("ownership.json", { ...ownership, owned: [...ownership.owned, path] });
    candidate(path, readFileSync(resolve("examples/neutral-store", path), "utf8"));
    candidate("z.ts", "candidate bytes");
    if (added) write(path, added);
    const from = starterUpgradeSnapshot(app, "1.4.0"), to = starterUpgradeSnapshot(target, "999999.0.0");
    migrateStarterOwned(app, target, from, to);
    expect(Object.keys(to.files)).not.toContain(path);
    write("from.json", from); write("to.json", to);
    const applied = spawnSync(process.execPath, [resolve("packages/platform/src/lifecycle/openlup.mjs"), "upgrade", "apply", "--root", app,
      "--from", join(app, "from.json"), "--to", join(app, "to.json"), "--schema-version", "0", "--json"], { cwd: app, encoding: "utf8" });
    expect(applied.status, applied.stdout + applied.stderr).toBe(0);
    expect(readFileSync(join(app, "z.ts"), "utf8")).toBe("candidate bytes");
    if (added) expect(readFileSync(join(app, path), "utf8")).toBe(added);
    else expect(existsSync(join(app, path))).toBe(false);
  }
});

it("preserves the actual 1.3.0 catalogue and customized JSON through apply, then guides conversion", () => {
  const { directory: app, write } = fixture(), { directory: target, write: candidate } = fixture();
  const ownedPath = "owned/catalogue.ts", jsonPath = "owned/catalogue.json", starter = resolve("examples/neutral-store");
  const released = (file: string) => execFileSync("git", ["show", `openlup-core-v1.3.0:examples/neutral-store/${file}`], { encoding: "utf8" });
  const prior = released(ownedPath).replace("title_required", "adopter_title_required");
  const json = released(jsonPath) + "\n";
  write(ownedPath, prior); write(jsonPath, json); candidate(ownedPath, readFileSync(join(starter, ownedPath), "utf8"));
  write("package.json", released("package.json"));
  candidate("package.json", readFileSync(join(starter, "package.json"), "utf8"));
  for (const directory of ["installation", "host", "owned", "shared"])
    cpSync(join(starter, directory), join(target, directory), { recursive: true, filter: path => !path.endsWith("/settings-host.ts") });
  const ownership = JSON.parse(readFileSync(join(app, "ownership.json"), "utf8"));
  const starterOwnership = JSON.parse(readFileSync(join(starter, "ownership.json"), "utf8")) as { managed: string[]; owned: string[] };
  const installPaths = starterOwnership.managed.filter(path => path.startsWith("installation/") || path.startsWith("host/") || path.startsWith("shared/"));
  candidate("ownership.json", { ...ownership, managed: [...ownership.managed, ...installPaths] });
  for (const filename of starterOwnership.owned.filter(path => path.startsWith("owned/"))) {
    if (existsSync(join(starter, filename)) && !existsSync(join(app, filename))) write(filename, readFileSync(join(starter, filename), "utf8"));
  }
  const from = starterUpgradeSnapshot(app, "1.3.0"), to = starterUpgradeSnapshot(target, "999999.0.0");
  migrateStarterOwned(app, target, from, to);
  write("from.json", from); write("to.json", to);
  const executable = resolve("packages/platform/src/lifecycle/openlup.mjs");
  const applied = spawnSync(process.execPath, [executable, "upgrade", "apply", "--root", app, "--from", join(app, "from.json"),
    "--to", join(app, "to.json"), "--schema-version", "0", "--json"], { cwd: app, encoding: "utf8" });
  expect(applied.status, applied.stdout).toBe(0);
  expect(readFileSync(join(app, ownedPath), "utf8")).toBe(prior);
  expect(readFileSync(join(app, jsonPath), "utf8")).toBe(json);
  for (const link of ["@openlup/core", "@openlup/platform", "@openlup/outbox", "zod", "pg"]) {
    const path = join(app, "node_modules", link);
    mkdirSync(dirname(path), { recursive: true });
    if (existsSync(path)) rmSync(path, { recursive: true });
    symlinkSync(realpathSync(resolve("node_modules", link)), path, "dir");
  }
  mkdirSync(join(app, "node_modules/.bin"), { recursive: true });
  symlinkSync(executable, join(app, "node_modules/.bin/openlup"));
  proveStarterCatalogue130(app, target);
  const validator = execFileSync(process.execPath, ["--input-type=module", "-e", `
    import assert from 'node:assert/strict';
    import { catalogDraftRegistry, catalogueConformance } from './owned/catalogue.ts';
    const type = catalogueConformance.packs[0].pack.types[0];
    assert.equal(catalogDraftRegistry.resolve(type).validateContent, type.validateContent);
    console.log(JSON.stringify(type.validateContent({})));
  `], { cwd: app, encoding: "utf8" });
  expect(JSON.parse(validator)).toEqual([{ path: "title", code: "adopter_title_required" }]);
  expect(readFileSync(join(app, jsonPath), "utf8")).toBe(json);
  proveStarterCatalogueWrappers(app, target, to.files["package.json"]);
});

it.each([true, false])("opts into starter catalogue sizes after 1.16.0, pristine=%s", pristine => {
  const { directory: app, write } = fixture(), { directory: target, write: candidate } = fixture();
  const path = "owned/catalogue.ts", managed = ["host/operator-composition.ts", "browser/acquisition.spec.ts"];
  const released = (file: string) => execFileSync("git", ["show", `openlup-core-v1.16.0:examples/neutral-store/${file}`], { encoding: "utf8" });
  const current = (file: string) => readFileSync(resolve("examples/neutral-store", file), "utf8");
  const previous = released(path), next = current(path);
  const local = pristine ? previous : previous.replace("title_required", "adopter_title_required");
  for (const save of [write, candidate]) {
    save("ownership.json", { managed, owned: [path, "owned/store.config.ts", "owned/fragments.ts", "package.json"], generated: [] });
    save("package.json", { type: "module", dependencies: {} });
    save("owned/store.config.ts", "#3d6657");
    save("owned/fragments.ts", "offer-intro");
  }
  for (const file of managed) {
    write(file, released(file));
    candidate(file, current(file));
  }
  write(path, local);
  candidate(path, next);
  mkdirSync(join(target, "node_modules/.bin"));
  symlinkSync(resolve("packages/platform/src/lifecycle/openlup.mjs"), join(target, "node_modules/.bin/openlup"));
  const evidence = { phases: [] as { name: string; result: string }[] };
  const finish = proveDistributionCliConsumer(target, { from: app, to: target, fromVersion: "1.16.0", toVersion: "999999.0.0", evidence, pristine });
  finish?.();
  for (const name of ["resume", "replay", "installed-application-and-owned-bytes"])
    expect(evidence.phases).toContainEqual({ name, result: "PASS" });
  expect(readFileSync(join(app, path), "utf8")).toBe(pristine ? next : local);
  symlinkSync(realpathSync(resolve("node_modules/@openlup/platform")), join(app, "node_modules/@openlup/platform"), "dir");
  const definition = execFileSync(process.execPath, ["--input-type=module", "-e", `
    import { catalogDraftRegistry } from './owned/catalogue.ts';
    console.log(JSON.stringify(catalogDraftRegistry.resolve({ key: 'starter:item', version: 1 })));
  `], { cwd: app, encoding: "utf8" });
  expect(JSON.parse(definition)).toMatchObject(pristine ? {
    dimensions: [{ key: "size", kind: "choice", values: ["small", "large"] }],
    axes: [{ key: "size", attributeKey: "size" }],
  } : { dimensions: [] });
  if (!pristine) {
    write("released-catalogue.ts", previous);
    const merged = execFileSync("git", ["merge-file", "-p", join(app, path), join(app, "released-catalogue.ts"),
      join(target, path)], { encoding: "utf8" });
    expect(merged).toBe(next.replace("title_required", "adopter_title_required"));
  }
});

it.each([true, false])("names the starter mode after 1.16.0 and keeps a customized earlier configuration, pristine=%s", pristine => {
  const { directory: app, write } = fixture(), { directory: target, write: candidate } = fixture();
  const path = "owned/store.config.ts", managed = ["host/demonstration-marker.ts", "shared/fixture-banner.ts"];
  const released = (file: string) => execFileSync("git", ["show", `openlup-core-v1.16.0:examples/neutral-store/${file}`], { encoding: "utf8" });
  const current = (file: string) => readFileSync(resolve("examples/neutral-store", file), "utf8");
  const previous = released(path);
  expect(previous.match(/demoOnly: true/gu)).toHaveLength(2);
  for (const save of [write, candidate]) {
    save("ownership.json", { managed, owned: [path, "owned/fragments.ts", "package.json"], generated: [] });
    save("package.json", { type: "module", dependencies: {} });
    save("owned/fragments.ts", "offer-intro");
  }
  for (const file of managed) {
    write(file, released(file));
    candidate(file, current(file));
  }
  write(path, previous);
  candidate(path, current(path));
  mkdirSync(join(target, "node_modules/.bin"));
  symlinkSync(resolve("packages/platform/src/lifecycle/openlup.mjs"), join(target, "node_modules/.bin/openlup"));
  const evidence = { phases: [] as { name: string; result: string }[] };
  proveDistributionCliConsumer(target, { from: app, to: target, fromVersion: "1.16.0", toVersion: "999999.0.0", evidence, pristine })?.();
  expect(evidence.phases).toContainEqual({ name: "installed-application-and-owned-bytes", result: "PASS" });
  const upgraded = readFileSync(join(app, path), "utf8");
  expect(upgraded.match(/^ +mode: 'demo',$/gmu) ?? []).toHaveLength(pristine ? 2 : 0);
  expect(upgraded.match(/demoOnly: true/gu) ?? []).toHaveLength(pristine ? 0 : 2);
  // The current managed code accepts both results: the first is strict, the second is an earlier store.
  cpSync(resolve("examples/neutral-store"), join(app, "application"), { recursive: true,
    filter: file => !/(?:\/\.context|\/release-inputs|\/dist|\/node_modules)(?:\/|$)/u.test(file) });
  symlinkSync(realpathSync(resolve("node_modules")), join(app, "application/node_modules"), "dir");
  writeFileSync(join(app, "application", path), upgraded);
  const modes = execFileSync(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", `
    import { configurations } from './owned/store.config.ts';
    import { assertConfig, storeMode } from './shared/config.ts';
    console.log(JSON.stringify(Object.values(configurations).map(config => { assertConfig(config); return storeMode(config); })));
  `], { cwd: join(app, "application"), encoding: "utf8" });
  expect(JSON.parse(modes)).toEqual(Array(2).fill({ mode: "demo", legacy: !pristine }));
});

it("migrates the pristine catalogue after the 1.2.0 starter release", () => {
  const { directory: app, write } = fixture(), { directory: target, write: candidate } = fixture();
  const path = "owned/catalogue.ts", pack = "owned/catalogue.json";
  const released = (file: string) => execFileSync("git", ["show", `openlup-core-v1.2.0:examples/neutral-store/${file}`], { encoding: "utf8" });
  const previous = released(path), packBytes = released(pack);
  const next = readFileSync(resolve("examples/neutral-store", path), "utf8");
  write(path, previous); write(pack, packBytes); candidate(path, next);
  const historicalManifest = released("package.json");
  write("package.json", historicalManifest);
  candidate("package.json", readFileSync(resolve("examples/neutral-store/package.json"), "utf8"));
  const from = starterUpgradeSnapshot(app, "1.2.0"), to = starterUpgradeSnapshot(target, "999999.0.0");
  migrateStarterOwned(app, target, from, { ...to, version: "1.2.0" });
  expect(readFileSync(join(app, path), "utf8")).toBe(previous);
  migrateStarterOwned(app, target, from, to);
  expect(readFileSync(join(app, path), "utf8")).toBe(next);
  expect(readFileSync(join(app, pack), "utf8")).toBe(packBytes);
  expect(next).toContain("export const catalogueConformance");
  expect(next).toContain("get resolve()");

  const bin = resolve("packages/platform/src/lifecycle/openlup.mjs");
  mkdirSync(join(app, "node_modules/.bin"), { recursive: true });
  symlinkSync(bin, join(app, "node_modules/.bin/openlup"));
  symlinkSync(resolve("packages/platform"), join(app, "node_modules/@openlup/platform"));
  const customizedPack = packBytes + "\n";
  write(pack, customizedPack);
  write("from.json", from);
  write("to.json", to);
  const upgraded = spawnSync(process.execPath, [bin, "upgrade", "apply", "--root", app, "--from", join(app, "from.json"),
    "--to", join(app, "to.json"), "--schema-version", "0", "--json"], { cwd: app, encoding: "utf8" });
  expect(upgraded.status, upgraded.stdout).toBe(0);
  const verifyWrappers = () => proveStarterCatalogueWrappers(app, target, to.files["package.json"]);
  expect(retiresStarterCatalogue(from.files["package.json"], to.files["package.json"])).toBe(true);
  const dual = JSON.parse(historicalManifest);
  dual.scripts["catalogue:check:source"] = JSON.parse(to.files["package.json"]).scripts["catalogue:check:source"];
  const fromDual = { ...from, files: { ...from.files, "package.json": JSON.stringify(dual) } };
  expect(retiresStarterCatalogue(fromDual.files["package.json"], to.files["package.json"])).toBe(true);
  expect(readFileSync(join(app, pack), "utf8")).toBe(customizedPack);
  renameSync(join(app, pack), join(app, "owned/catalogue-archive.json"));
  expect(readFileSync(join(app, "owned/catalogue-archive.json"), "utf8")).toBe(customizedPack);
  expect(JSON.parse(readFileSync(join(app, "package.json"), "utf8")).scripts).not.toHaveProperty("catalogue:check");
  verifyWrappers();
  const appliedManifest = readFileSync(join(app, "package.json"), "utf8");
  const missingApply = JSON.parse(appliedManifest);
  delete missingApply.scripts["catalogue:apply"];
  write("package.json", missingApply);
  expect(verifyWrappers).toThrow();
  write("package.json", appliedManifest);

  write("released-catalogue.ts", previous);
  write(path, previous.replace("title_required", "adopter_title_required"));
  const reconciled = execFileSync("git", ["merge-file", "-p", join(app, path), join(app, "released-catalogue.ts"), join(target, path)], { encoding: "utf8" });
  expect(reconciled).toBe(next.replace("title_required", "adopter_title_required"));
  write(path, reconciled);
  verifyWrappers();
  const installed = execFileSync(process.execPath, ["--input-type=module", "-e", `
    const { catalogueConformance, catalogDraftRegistry } = await import(${JSON.stringify(pathToFileURL(join(app, path)).href)});
    const type = { key: "starter:item", version: 1 };
    console.log(JSON.stringify({ effects: catalogDraftRegistry.resolve(type).validateContent({}),
      sameValidator: catalogueConformance.packs[0].pack.types[0].validateContent === catalogDraftRegistry.resolve(type).validateContent }));
  `], { cwd: resolve("examples/neutral-store"), encoding: "utf8" });
  expect(JSON.parse(installed)).toEqual({ effects: [{ code: "adopter_title_required", path: "title" }], sameValidator: true });
});

it.each([false, true])("upgrades the 1.3.0 starter agent guide, customized=%s", customized => {
  const { directory: app, write } = fixture(), { directory: target, write: candidate } = fixture();
  const path = "AGENTS.md";
  const previous = execFileSync("git", ["show", "openlup-core-v1.3.0:examples/neutral-store/AGENTS.template.md"], { encoding: "utf8" });
  const next = readFileSync(resolve("examples/neutral-store/AGENTS.template.md"), "utf8");
  const ownership = {
    schemaVersion: 1, managed: ["z.ts", "lifecycle.mjs", "ownership.json"], owned: [path, starterSettingsHost], generated: [],
  };
  write("ownership.json", ownership); candidate("ownership.json", ownership);
  write("lifecycle.mjs", "export {};"); candidate("lifecycle.mjs", "export {};");
  write(path, previous); candidate(path, next);
  write(starterSettingsHost, ""); candidate(starterSettingsHost, "");
  candidate("z.ts", "candidate bytes");
  const from = starterUpgradeSnapshot(app, "1.3.0"), to = starterUpgradeSnapshot(target, "999999.0.0");
  // An explicit snapshot can omit unchanged managed files even on a starter.
  for (const snapshot of [from, to]) {
    delete snapshot.files["lifecycle.mjs"];
    delete snapshot.files["ownership.json"];
  }
  migrateStarterOwned(app, target, from, to);
  expect(from.files[path]).toBe(previous);
  expect(to.files[path]).toBe(next);
  const apply = (status: number) => {
    candidate("from.json", from); candidate("to.json", to);
    const result = spawnSync(process.execPath, [resolve("packages/platform/src/lifecycle/openlup.mjs"), "upgrade", "apply",
      "--root", app, "--from", join(target, "from.json"), "--to", join(target, "to.json"), "--schema-version", "0", "--json"], { encoding: "utf8" });
    expect(result.status, result.stderr || result.stdout).toBe(status);
    return JSON.parse(result.stdout);
  };
  const before = customized ? previous + "\nRecord local acceptance results in the test log.\n" : previous;
  write(path, before);
  expect(apply(1)).toMatchObject({ applied: [], conflicts: [{ path, code: "upgrade_owned_file" }] });
  expect(readFileSync(join(app, path), "utf8")).toBe(before);
  expect(readFileSync(join(app, "z.ts"), "utf8")).toBe("previous bytes");
  const local = customized ? reconcileStarterAgentGuide(app, next) : undefined;
  if (!customized) write(path, next);
  delete from.files[path];
  delete to.files[path];
  expect(apply(0).applied).toEqual(["z.ts"]);
  expect(readFileSync(join(app, path))).toEqual(local?.bytes ?? Buffer.from(next));
  if (customized) expect(readFileSync(join(app, path), "utf8")).toContain("Record local acceptance results in the test log.");
  expect(apply(0).applied).toEqual([]);
  const guide = readFileSync(join(app, path), "utf8");
  const map = guide.split("<!-- END:openlup-agent-rules -->")[1]?.split("## Catalogue tasks\n")[1] ?? "";
  expect(map).toContain("| Add a product type with a content rule |");
  expect(map).toContain("| Publish a saved catalogue draft (prepare, approve, publish, recover a lost response, read back) |");
  const correction = "When changing lists, set `expected.entryId` and `expected.unitPriceMinor` from the SKU's current one-time base price on the destination list, using `null` for both when there is no current entry, and resolve any pending base price there before publishing.";
  expect(map.split("\n").find(line => line.startsWith("| Correct a refused price-list input |"))).toContain(correction);
  const installed = readFileSync(resolve("packages/core/docs/guide/how-to/build/customize-the-starter.md"), "utf8");
  const refusal = installed.split("### Correct a price-list refusal\n")[1]?.split("\n## ")[0];
  expect(refusal?.replace(/\s+/g, " ")).toContain(correction);
});

it.each([false, true])("replaces the managed subscription offer and preserves reconciled edits, customized=%s", customized => {
  const { directory, write } = fixture();
  const app = join(directory, "app");
  const path = starterSubscriptionOffer;
  const previous = execFileSync("git", ["show", `openlup-core-v1.3.0:examples/neutral-store/${path}`], { encoding: "utf8" });
  const target = readFileSync(resolve("examples/neutral-store", path), "utf8");
  expect(target).not.toBe(previous);
  write(`app/${path}`, previous);
  write("app/other.ts", "previous bytes");
  write("from.json", { version: "1.3.0", schema: { min: 0, max: 0 }, files: { [path]: previous, "other.ts": "previous bytes" } });
  write("to.json", { version: "999999.0.0", schema: { min: 0, max: 0 }, files: { [path]: target, "other.ts": "target bytes" } });
  const apply = (status: number) => {
    const result = spawnSync(process.execPath, [resolve("packages/platform/src/lifecycle/openlup.mjs"), "upgrade", "apply",
      "--root", app, "--from", join(directory, "from.json"), "--to", join(directory, "to.json"), "--schema-version", "0", "--json"],
    { encoding: "utf8", timeout: 10_000 });
    expect(result.status, result.stderr || result.stdout).toBe(status);
    return JSON.parse(result.stdout);
  };
  const local = customized ? reconcileSubscriptionOfferCustomization(app, previous, () => {
    const report = apply(1);
    expect(readFileSync(join(app, "other.ts"), "utf8")).toBe("previous bytes");
    return report;
  }) : undefined;
  expect(apply(0).applied).toEqual(expect.arrayContaining([path, "other.ts"]));
  expect(apply(0).applied).toEqual([]);
  expect(readFileSync(join(app, path), "utf8")).toBe(target);
  if (local) expect(readFileSync(join(app, local.path), "utf8")).toContain("// Adopter offer policy notes.");
});

it.each([true, false])("upgrades the managed client boundary and preserves owned registrations and mount bytes, pristine=%s", pristine => {
  const { directory, write } = fixture();
  const app = join(directory, "app");
  execFileSync(process.execPath, ["examples/neutral-store/extract.mjs", app], { stdio: "pipe" });
  symlinkSync(resolve("node_modules"), join(app, "node_modules"), "dir");
  const managedBoundaryFiles = starterClientBoundaryFiles.filter(path => path !== "package.json");
  const next = Object.fromEntries(managedBoundaryFiles.map(path => [path, readFileSync(join(app, path), "utf8")]));
  const previous = Object.fromEntries(managedBoundaryFiles.map(path => [path, next[path] + "\n"]));
  for (const [path, bytes] of Object.entries(previous)) write(`app/${path}`, bytes);
  const manifest = JSON.parse(readFileSync(join(app, "package.json"), "utf8"));
  manifest.scripts = { ...manifest.scripts, "local:check": "node --version" };
  write("app/package.json", JSON.stringify(manifest, null, 2) + "\n");
  const localRegistration = "// Private operation types belong to this store.\nexport {};\n";
  expect(managedBoundaryFiles).toContain("host/scheduled-renewal.ts");
  const localMount = "export const storeOperations = [];\nexport const providerBindings = { saleOwner: undefined };\n";
  write("app/owned/operation-types.ts", localRegistration);
  write("app/owned/host-mount.ts", localMount);
  const schema = { min: 0, max: 0 };
  write("from.json", { version: "1.5.1", schema, files: previous });
  write("to.json", { version: "999999.0.0", schema, files: next });
  const apply = (status: number) => {
    const run = spawnSync(process.execPath, [resolve("packages/platform/src/lifecycle/openlup.mjs"), "upgrade", "apply",
      "--root", app, "--from", join(directory, "from.json"), "--to", join(directory, "to.json"), "--schema-version", "0", "--json"],
    { encoding: "utf8", timeout: 10_000 });
    expect(run.status, run.stderr || run.stdout).toBe(status);
    return JSON.parse(run.stdout);
  };
  const dispatch = ["client-unit.mjs", "dev.mjs"] as const;
  for (const path of dispatch) expect(next).toHaveProperty([path]);
  const locals = pristine ? [] : dispatch.map(path =>
    reconcileClientBoundaryCustomization(app, previous[path]!, () => {
      const report = apply(1);
      for (const sibling of managedBoundaryFiles.filter(file => file !== path))
        expect(readFileSync(join(app, sibling), "utf8")).toBe(previous[sibling]);
      return report;
    }, path));
  expect(apply(0).applied).toEqual([...managedBoundaryFiles].sort());
  expect(apply(0).applied).toEqual([]);
  for (const [path, bytes] of Object.entries(next)) expect(readFileSync(join(app, path), "utf8")).toBe(bytes);
  for (const local of locals) expect(readFileSync(join(app, local.path))).toEqual(local.bytes);
  expect(JSON.parse(readFileSync(join(app, "package.json"), "utf8")).scripts["local:check"]).toBe("node --version");
  write("shadow-bin/npm", "#!/bin/sh\nexit 91\n");
  chmodSync(join(directory, "shadow-bin/npm"), 0o755);
  const originalPath = env.PATH;
  env.PATH = [join(directory, "shadow-bin"), originalPath].join(delimiter);
  try { proveStarterMountCollision(app); }
  finally {
    if (originalPath === undefined) delete env.PATH;
    else env.PATH = originalPath;
  }
  expect(readFileSync(join(app, "owned/host-mount.ts"), "utf8")).toBe(localMount);
  expect(readFileSync(join(app, "owned/operation-types.ts"), "utf8")).toBe(localRegistration);
});

it("upgrades the starter document readers together and preserves reconciled customizations", () => {
  const { directory: app, write } = fixture();
  const readers = [starterEditorPorts, ...starterDocumentFiles];
  const previous = Object.fromEntries(readers.map(path => [path, execFileSync("git",
    ["show", `openlup-core-v1.3.0:examples/neutral-store/${path}`], { encoding: "utf8" })]));
  const target = Object.fromEntries(readers.map(path => [path, readFileSync(resolve("examples/neutral-store", path), "utf8")]));
  for (const path of readers) write(path, previous[path]);
  const from = { version: "1.3.0", schema: { min: 0, max: 0 }, files: previous };
  const to = { ...from, version: "999999.0.0", files: target };
  write("from.json", from); write("to.json", to);
  const apply = (status: number) => {
    const result = spawnSync(process.execPath, [resolve("packages/platform/src/lifecycle/openlup.mjs"), "upgrade", "apply",
      "--root", app, "--from", join(app, "from.json"), "--to", join(app, "to.json"), "--schema-version", "0", "--json"],
    { encoding: "utf8", timeout: 10_000 });
    expect(result.status, result.stderr || result.stdout).toBe(status);
    return JSON.parse(result.stdout);
  };
  for (const path of starterDocumentFiles) {
    const local = reconcileDocumentCustomization(app, previous[path]!, () => {
      const report = apply(1);
      for (const sibling of readers.filter(file => file !== path))
        expect(readFileSync(join(app, sibling), "utf8")).toBe(previous[sibling]);
      return report;
    }, path);
    expect(local.bytes.toString()).toContain("Adopter document verification policy");
  }
  expect(() => assertCompleteStarter(app, to)).toThrow("incomplete_application_upgrade");
  expect(apply(0).applied).toEqual([...readers].sort());
  expect(apply(0).applied).toEqual([]);
  expect(() => assertCompleteStarter(app, to)).not.toThrow();
  for (const path of starterDocumentFiles)
    expect(readFileSync(join(app, "owned/upgrade-notes", path.split("/").at(-1)!), "utf8")).toContain("Adopter document verification policy");
});

it.each([true, false])("upgrades the operation map, client import checks and root dispatch and preserves client source, pristine=%s", pristine => {
  const { directory: app, write } = fixture(), { directory: target, write: candidate } = fixture();
  const operationMap = "shared/operation-types.ts";
  const checks = ["test/owned-client-imports.ts", "test/import-boundary.test.ts", operationMap, "dev.mjs", ...checkoutAssets];
  const client = "owned/client/src/index.ts";
  const source = "export { cartStatusSchema } from '@openlup/platform/commerce';\r\n";
  const ownership = { managed: ["package.json", ...checks],
    owned: ["owned/store.config.ts", "owned/fragments.ts"], generated: [],
    ownedClient: { directory: "owned/client/", upgrade: "preserve" } };
  for (const save of [write, candidate]) {
    save("ownership.json", ownership);
    save("owned/store.config.ts", "#3d6657");
    save("owned/fragments.ts", "offer-intro");
  }
  write(client, source);
  for (const path of checks) {
    write(path, "// Previous client import check.\n");
    candidate(path, readFileSync(resolve("examples/neutral-store", path), "utf8"));
  }
  const application = JSON.parse(readFileSync(join(app, "package.json"), "utf8"));
  write("package.json", { ...application, scripts: { dev: "node host/server.ts" } });
  candidate("package.json", { ...application, scripts: { dev: "node dev.mjs" } });
  mkdirSync(join(target, "node_modules/.bin"));
  symlinkSync(resolve("packages/platform/src/lifecycle/openlup.mjs"), join(target, "node_modules/.bin/openlup"));
  const evidence = { phases: [] as { name: string; result: string }[] };
  const finish = proveDistributionCliConsumer(target, { from: app, to: target, fromVersion: "1.5.1", toVersion: "999999.0.0", evidence, pristine });
  assert.equal(typeof finish, "function");
  if (finish) finish();
  expect(evidence.phases.some(({ name }) => name === "owned-client-import-reconciliation")).toBe(!pristine);
  if (!pristine) {
    expect(evidence.phases).toContainEqual({ name: "owned-client-boundary-reconciliation", result: "PASS" });
    expect(readFileSync(join(app, "owned/upgrade-notes/client-operation-types.ts.txt"), "utf8"))
      .toContain("// Local client boundary customization.");
    expect(readFileSync(join(app, "owned/upgrade-notes/client-dev.mjs.txt"), "utf8"))
      .toContain("// Local client boundary customization.");
    expect(JSON.parse(readFileSync(join(app, "owned/upgrade-notes/client-package.json.txt"), "utf8")).scripts)
      .toEqual({ dev: "node host/server.ts", "local:check": "node --version" });
  }
  for (const path of [...checks, "package.json"]) expect(readFileSync(join(app, path))).toEqual(readFileSync(join(target, path)));
  expect(readFileSync(join(app, client), "utf8")).toBe(source);
  const expected = starterUpgradeSnapshot(target, "999999.0.0");
  expect(() => assertCompleteStarter(app, expected)).not.toThrow();
  for (const path of [operationMap, ...checkoutAssets]) {
    write(path, "// Stale managed file.\n");
    expect(() => assertCompleteStarter(app, expected), path).toThrow("incomplete_application_upgrade");
    write(path, expected.files[path]!);
  }
  expect(() => assertCompleteStarter(app, expected)).not.toThrow();
});

it.each([true, false])("reconciles owned package.json across adjacent upgrades when neither snapshot manages it, pristine=%s", pristine => {
  const { directory: app, write } = fixture(), { directory: target, write: candidate } = fixture();
  const ownership = { managed: ["client-unit.mjs", "dev.mjs"], owned: ["package.json", "owned/store.config.ts", "owned/fragments.ts"], generated: [] };
  for (const save of [write, candidate]) {
    save("ownership.json", ownership);
    save("owned/store.config.ts", "#3d6657");
    save("owned/fragments.ts", "offer-intro");
  }
  write("client-unit.mjs", "// Previous client unit.\n");
  candidate("client-unit.mjs", "// Next client unit.\n");
  write("dev.mjs", "// Previous dev runner.\n");
  candidate("dev.mjs", "// Next dev runner.\n");
  const baseManifest = JSON.parse(readFileSync(join(app, "package.json"), "utf8"));
  write("package.json", {
    ...baseManifest,
    name: "neutral-store-application",
    private: true,
    scripts: { dev: "node dev.mjs" },
  });
  candidate("package.json", {
    ...baseManifest,
    name: "neutral-store-application",
    private: true,
    scripts: {
      dev: "node dev.mjs",
      "provider:qualify": "node --experimental-strip-types host/provider-qualification.ts",
    },
  });
  mkdirSync(join(target, "node_modules/.bin"));
  symlinkSync(resolve("packages/platform/src/lifecycle/openlup.mjs"), join(target, "node_modules/.bin/openlup"));
  const evidence = { phases: [] as { name: string; result: string }[] };
  const finish = proveDistributionCliConsumer(target, { from: app, to: target, fromVersion: "1.12.0", toVersion: "999999.0.0", evidence, pristine });
  assert.equal(typeof finish, "function");
  if (finish) finish();
  expect(evidence.phases).toContainEqual({ name: "owned-manifest-reconciliation", result: "PASS" });
  expect(readFileSync(join(app, "package.json"))).toEqual(readFileSync(join(target, "package.json")));
  if (!pristine) {
    expect(JSON.parse(readFileSync(join(app, "owned/upgrade-notes/client-package.json.txt"), "utf8")).scripts["local:check"])
      .toBe("node --version");
  }
  expect(() => assertCompleteStarter(app, starterUpgradeSnapshot(target, "999999.0.0"))).not.toThrow();
});

it.each([true, false])("detects incomplete upgrade when package.json is owned and only ownership.json changes, pristine=%s", pristine => {
  const { directory: app, write } = fixture(), { directory: target, write: candidate } = fixture();
  const baseOwnership = {
    managed: ["ownership.json"],
    owned: ["package.json", "owned/store.config.ts", "owned/fragments.ts"],
    generated: [],
  };
  write("ownership.json", { ...baseOwnership, managed: ["ownership.json"] });
  candidate("ownership.json", { ...baseOwnership, managed: ["ownership.json"], owned: [...baseOwnership.owned, "owned/extra.ts"] });
  candidate("owned/extra.ts", "// Default owned addition.\n");
  for (const save of [write, candidate]) {
    save("owned/store.config.ts", "#3d6657");
    save("owned/fragments.ts", "offer-intro");
  }
  const sourceManifest = JSON.stringify({
    name: "neutral-store-application",
    private: true,
    dependencies: { "@openlup/core": "1.19.0", "@openlup/platform": "1.19.0" },
  }, null, 2) + "\n";
  const targetManifest = JSON.stringify({
    name: "neutral-store-application",
    private: true,
    dependencies: { "@openlup/core": "1.20.0", "@openlup/platform": "1.20.0" },
  }, null, 2) + "\n";
  write("package.json", sourceManifest);
  candidate("package.json", targetManifest);
  write("node_modules/@openlup/core/package.json", { version: "1.19.0" });
  write("node_modules/@openlup/platform/package.json", { version: "1.19.0" });
  mkdirSync(join(target, "node_modules/.bin"));
  symlinkSync(resolve("packages/platform/src/lifecycle/openlup.mjs"), join(target, "node_modules/.bin/openlup"));
  const toSnapshot = starterUpgradeSnapshot(target, "999999.0.0");
  // Simulate a single-file managed rename completing while owned package.json and node_modules remain on 1.19.0.
  write("ownership.json", toSnapshot.files["ownership.json"]!);
  expect(() => assertCompleteStarter(app, toSnapshot, targetManifest)).toThrow("incomplete_application_upgrade");
  write("ownership.json", { ...baseOwnership, managed: ["ownership.json"] });

  const evidence = { phases: [] as { name: string; result: string }[] };
  const finish = proveDistributionCliConsumer(target, { from: app, to: target, fromVersion: "1.19.0", toVersion: "999999.0.0", evidence, pristine });
  expect(evidence.phases).toContainEqual({ name: "interrupt-and-refuse", result: "PASS" });
  expect(evidence.phases).toContainEqual({ name: "owned-manifest-reconciliation", result: "PASS" });
  assert.equal(typeof finish, "function");
  // package.json now holds 1.20.0 while node_modules still holds 1.19.0.
  expect(() => finish!()).toThrow("incomplete_application_upgrade");
  write("node_modules/@openlup/core/package.json", { version: "1.20.0" });
  write("node_modules/@openlup/platform/package.json", { version: "1.20.0" });
  expect(() => finish!()).not.toThrow();
});

it.each([
  { files: starterFixtureQuoteFiles, phase: "fixture-quote", customization: "quote", pristine: true },
  { files: starterFixtureQuoteFiles, phase: "fixture-quote", customization: "quote", pristine: false },
  { files: starterFixtureCheckoutFiles, phase: "fixture-checkout", customization: "fixture checkout", pristine: true },
  { files: starterFixtureCheckoutFiles, phase: "fixture-checkout", customization: "fixture checkout", pristine: false },
  { files: ["client/quote-acceptance.ts", "browser/states-sheet.ts"], phase: "fixture-checkout",
    customization: "fixture checkout", pristine: false },
])("upgrades $phase with owned seed bytes intact, pristine=$pristine", ({ files, phase, customization, pristine }) => {
  const { directory: app, write } = fixture(), { directory: target, write: candidate } = fixture();
  const ownedSeed = "owned/demo-seed.ts";
  const ownership = { managed: ["package.json", ...files],
    owned: ["owned/store.config.ts", "owned/fragments.ts", ownedSeed], generated: [] };
  write("ownership.json", { ...ownership,
    managed: pristine ? ownership.managed.filter(path => path !== files[0]) : ownership.managed });
  candidate("ownership.json", ownership);
  for (const save of [write, candidate]) {
    save("owned/store.config.ts", "#3d6657");
    save("owned/fragments.ts", "offer-intro");
  }
  write(ownedSeed, "// Local catalogue and pricing seed.\n");
  candidate(ownedSeed, "// Default catalogue and pricing seed.\n");
  for (const path of files) {
    if (!pristine || path !== files[0]) write(path, "// Previous quote composition.\n");
    candidate(path, readFileSync(resolve("examples/neutral-store", path), "utf8"));
  }
  mkdirSync(join(target, "node_modules/.bin"));
  symlinkSync(resolve("packages/platform/src/lifecycle/openlup.mjs"), join(target, "node_modules/.bin/openlup"));
  const evidence = { phases: [] as { name: string; result: string }[] };
  const finish = proveDistributionCliConsumer(target, { from: app, to: target, fromVersion: "1.5.1", toVersion: "999999.0.0", evidence, pristine });
  expect(typeof finish).toBe("function");
  if (finish) finish();
  expect(evidence.phases).toContainEqual({ name: "interrupt-and-refuse", result: "PASS" });
  expect(evidence.phases.some(({ name }) => name === `${phase}-reconciliation`)).toBe(!pristine);
  for (const path of files) expect(readFileSync(join(app, path))).toEqual(readFileSync(join(target, path)));
  expect(readFileSync(join(app, ownedSeed), "utf8")).toBe("// Local catalogue and pricing seed.\n");
  if (!pristine) expect(readFileSync(join(app, `owned/upgrade-notes/${phase}.ts`), "utf8")).toContain(`// Local ${customization} customization.`);
});

it.each([true, false])("upgrades storefront readiness with the owned proof intact, pristine=%s", pristine => {
  const { directory: app, write } = fixture(), { directory: target, write: candidate } = fixture();
  const files = ["browser/storefront-proof-kit.ts", "browser/storefront-runner.spec.ts",
    "shared/selling-conditions.ts", "test/storefront-proof-kit.test.ts"];
  const proof = "owned/storefront-proof.json";
  const declarations = ["owned/store.config.ts", "owned/brief.ts", "owned/brief-store.ts"];
  const generator = "installation/brief.ts";
  const ownership = { managed: ["package.json", ...files, generator, "z.ts"], owned: [...declarations, "owned/fragments.ts", proof], generated: [] };
  const oldImport = "import type { StoreBrief } from '@openlup/platform/lifecycle';";
  for (const path of [...declarations, generator]) {
    const current = readFileSync(resolve("examples/neutral-store", path), "utf8");
    const previous = current.replace("@openlup/platform/lifecycle/contracts", "@openlup/platform/lifecycle");
    expect(previous).toContain(oldImport);
    write(path, previous);
    candidate(path, current);
  }
  for (const save of [write, candidate]) {
    save("ownership.json", ownership);
    save("owned/fragments.ts", "offer-intro");
  }
  const declaration = { formatVersion: 1, configurations: ["retained_profile"], widths: [320, 1280] };
  const localProof = `${JSON.stringify(declaration)}\n`;
  write(proof, localProof);
  candidate(proof, '{ "formatVersion": 1, "widths": [1280] }\n');
  for (const path of files) {
    write(path, "// Previous storefront proof checks.\n");
    candidate(path, readFileSync(resolve("examples/neutral-store", path), "utf8"));
  }
  const retainedVerdict = {
    build: { clients: [], packages: [], proofFile: null, source: "claimed" },
    channel: "browser_ui", completedAt: "2026-01-01T00:00:00.000Z",
    control: { applied: false, kind: "block_read", negates: "awaiting_payment" },
    durations: { byPhase: {}, totalMs: 0 }, findings: [], formatVersion: 1,
    harness: { adapter: { digest: null, fields: [], kind: "default" }, autoProgress: [],
      catalogueVersion: 1, declaredOutcomes: [], observer: "fixture", runnerVersion: "1.2.0" },
    profile: declaration.configurations[0]!, result: "not_run", retainedAnnotation: { source: "upgrade rehearsal" },
    runId: "retained-verdict", scenario: "lost_response_reload", steps: [], stimulus: {}, tier: "fixture_preview",
    upgrade: { from: "1.1.0", to: "1.2.0" }, width: declaration.widths[0]!,
  };
  const path = `.context/storefront-verdicts/${retainedVerdict.scenario}.${retainedVerdict.width}.${retainedVerdict.runId}.json`;
  const retainedBytes = `${JSON.stringify(retainedVerdict, null, 2)}\n`;
  write(path, retainedBytes);
  candidate("z.ts", "// Another managed replacement for the interrupted upgrade rehearsal.\n");
  mkdirSync(join(target, "node_modules/.bin"));
  symlinkSync(resolve("packages/platform/src/lifecycle/openlup.mjs"), join(target, "node_modules/.bin/openlup"));
  const evidence = { phases: [] as { name: string; result: string }[] };
  const finish = proveDistributionCliConsumer(target, { from: app, to: target, fromVersion: "1.5.1", toVersion: "999999.0.0", evidence, pristine });
  assert.equal(typeof finish, "function");
  if (finish) finish();
  for (const path of files) {
    expect(evidence.phases.some(({ name }) => name === `storefront-readiness-reconciliation:${path}`)).toBe(!pristine);
    expect(readFileSync(join(app, path))).toEqual(readFileSync(join(target, path)));
  }
  for (const path of declarations) {
    const previous = readFileSync(join(target, path), "utf8").replace("@openlup/platform/lifecycle/contracts", "@openlup/platform/lifecycle");
    expect(readFileSync(join(app, path), "utf8")).toBe(!pristine && path === "owned/store.config.ts"
      ? previous.replaceAll("#3d6657", "#663d57") : previous);
  }
  expect(readFileSync(join(app, generator))).toEqual(readFileSync(join(target, generator)));
  expect(readFileSync(join(app, proof), "utf8")).toBe(localProof);
  const after = readFileSync(join(app, path), "utf8");
  expect(after).toBe(retainedBytes);
  const parsed = parseStorefrontVerdict(after);
  expect(parsed).toMatchObject({ ok: true, verdict: retainedVerdict });
  if (parsed.ok) expect(serializeStorefrontVerdict(parsed.verdict)).toBe(retainedBytes);
  if (!pristine)
    expect(readFileSync(join(app, "owned/upgrade-notes/storefront-proof-kit.test.ts"), "utf8")).toContain("// Local storefront verification notes.");
});

it.each([true, false])("upgrades checkout with a changed quota descriptor, pristine=%s", pristine => {
  const { directory: app, write } = fixture(), { directory: target, write: candidate } = fixture();
  const released = (path: string) => execFileSync("git",
    ["show", `openlup-core-v1.3.0:examples/neutral-store/${path}`], { encoding: "utf8", timeout: 5_000 });
  const next = (path: string) => readFileSync(resolve("examples/neutral-store", path), "utf8");
  const copyPath = "owned/copy.ts";
  const ownership = { managed: ["package.json", ...starterCheckoutFiles],
    owned: ["AGENTS.md", "owned/store.config.ts", "owned/fragments.ts", starterSettingsHost, copyPath], generated: [] };
  for (const save of [write, candidate]) {
    save("ownership.json", ownership);
    save("AGENTS.md", "# Application\n\n## Change a business setting\n");
    save("owned/store.config.ts", "#3d6657");
    save("owned/fragments.ts", "offer-intro");
  }
  const effect = (source: string) => source.split("'purchase.attemptLimits': {")[1]!.split("\n")
    .find(line => line.trimStart().startsWith("appliesTo:"))!;
  const releasedSettings = released(starterSettingsHost);
  const localSettings = releasedSettings.replace("const config = selectConfiguration(configuration);",
    "const config = selectConfiguration(configuration); // Keep the adopter's configuration binding.");
  expect(localSettings).not.toBe(releasedSettings);
  write(starterSettingsHost, pristine ? releasedSettings : localSettings);
  const currentSettings = next(starterSettingsHost);
  const renewalEntry = targetRenewalEnablementEntry(currentSettings, "renewal.enabled");
  const targetSettings = currentSettings.replace(renewalEntry!, "");
  candidate(starterSettingsHost, targetSettings);
  expect(effect(targetSettings)).toContain("PostgreSQL");
  expect(effect(targetSettings)).not.toBe(effect(releasedSettings));

  const releasedCopy = released(copyPath), targetCopy = next(copyPath);
  write(copyPath, releasedCopy);
  candidate(copyPath, targetCopy);

  for (const path of starterCheckoutFiles) {
    const before = released(path), after = next(path);
    expect(after, path).not.toBe(before);
    write(path, before);
    candidate(path, after);
  }
  mkdirSync(join(target, "node_modules/.bin"));
  symlinkSync(resolve("packages/platform/src/lifecycle/openlup.mjs"), join(target, "node_modules/.bin/openlup"));
  const evidence = { phases: [] as { name: string; result: string }[] };
  const finish = proveDistributionCliConsumer(target, { from: app, to: target, fromVersion: "1.3.0", toVersion: "999999.0.0", evidence, pristine });
  expect(typeof finish).toBe("function");
  if (finish) finish();
  if (pristine) {
    expect(evidence).not.toHaveProperty("customizations");
    expect(evidence.phases.map(({ name }) => name)).toEqual([
      "migrate-owned-contracts", "plan", "interrupt-and-refuse", "resume", "replay", "installed-application-and-owned-bytes",
    ]);
    expect(readFileSync(join(app, starterSettingsHost), "utf8")).toBe(releasedSettings);
    expect(readFileSync(join(app, copyPath), "utf8")).toBe(releasedCopy);
    return;
  }
  expect(evidence.phases).toEqual([
    "migrate-owned-contracts", "customize-owned", "plan", "managed-conflict", "checkout-host-reconciliation",
    "interrupt-and-refuse", "resume", "replay", "checkout-attempt-effect-reconciliation", "checkout-attempt-copy-reconciliation",
    "installed-application-and-owned-bytes",
  ].map(name => ({ name, result: "PASS" })));
  expect(readFileSync(join(app, "owned/upgrade-notes/checkout.ts"), "utf8")).toContain("// Adopter checkout policy.");
  expect(readFileSync(join(app, starterSettingsHost), "utf8"))
    .toBe(localSettings.replace(effect(releasedSettings), effect(targetSettings)));
  const candidateEntries = targetCopy.split("\n").filter(line => line.startsWith("    attemptLimitsInterim:"));
  expect(candidateEntries).toHaveLength(2);
  let entry = 0;
  const expectedCopy = releasedCopy.replace('    cart: "Cart",', '    cart: "Your local basket",')
    .split("\n").map(line => line.startsWith("    attemptLimitsInterim:") ? candidateEntries[entry++] : line).join("\n");
  expect(entry).toBe(2);
  expect(readFileSync(join(app, copyPath))).toEqual(Buffer.from(expectedCopy));
  for (const path of starterCheckoutFiles) expect(readFileSync(join(app, path), "utf8"), path).toBe(next(path));
});

it.each([true, false])("migrates the owned physical facts and preserves owned bytes, pristine=%s", pristine => {
  const { directory: app, write } = fixture(), { directory: target, write: candidate } = fixture();
  const store = "owned/store.config.ts", fragments = "owned/fragments.ts", config = "shared/config.ts", helper = "shared/seed-physical.ts";
  const released = (path: string) => execFileSync("git", ["show", `openlup-core-v1.3.0:examples/neutral-store/${path}`], { encoding: "utf8" });
  const next = (path: string) => readFileSync(resolve("examples/neutral-store", path), "utf8");
  const ownership = { managed: ["package.json", config], owned: [store, fragments], generated: [] };
  write("ownership.json", ownership);
  candidate("ownership.json", { ...ownership, managed: [...ownership.managed, helper] });
  for (const save of [write, candidate]) save("package.json", { type: "module", dependencies: {} });
  const previous = released(store);
  write(store, previous);
  candidate(store, next(store));
  write(fragments, "offer-intro\n// Keep these owned bytes.");
  candidate(fragments, "Target fragments");
  write(config, released(config));
  for (const path of [config, helper]) candidate(path, next(path));
  mkdirSync(join(target, "node_modules/.bin"));
  symlinkSync(resolve("packages/platform/src/lifecycle/openlup.mjs"), join(target, "node_modules/.bin/openlup"));
  const evidence = { phases: [] as { name: string; result: string }[] };
  const finish = proveDistributionCliConsumer(target, { from: app, to: target, fromVersion: "1.3.0", toVersion: "999999.0.0", evidence, pristine });
  finish?.();
  expect(evidence.phases).toContainEqual({ name: "starter-owned-physical-reconciliation", result: "PASS" });
  const installed = readFileSync(join(app, store), "utf8");
  const grams = [...installed.matchAll(/unscaled: '([0-9]+)'/gu)].map(match => match[1]);
  const facts = [...installed.matchAll(/issuer: '([^']+)', value: '([0-9]+)'/gu)].map(match => match.slice(1));
  expect(grams).toEqual([pristine ? "250" : "275", "250", "250", "250", "250", "250"]);
  expect(facts).toEqual([pristine ? ["demo", "0000000000017"] : ["example:local", "0000000000109"],
    ...["0000000000024", "0000000000031", "0000000000048", "0000000000055", "0000000000062"].map(gtin => ["demo", gtin])]);
  if (pristine) expect(installed).toBe(next(store));
  else expect(installed).toContain("#663d57");
  expect(readFileSync(join(app, fragments), "utf8")).toBe(pristine
    ? "offer-intro\n// Keep these owned bytes." : "adopter-offer-intro\n// Keep these owned bytes.");
});

let starter110ArchiveSeed: { root: string; source: string } | undefined;
let starter110BootstrapSeed: { root: string; app: string; source: string; launcher: string; backfill: string } | undefined;
let targetStarterSeed: { root: string; target: string; ownership: ReturnType<typeof materializeStarter> } | undefined;
afterAll(() => {
  for (const seed of [starter110ArchiveSeed, starter110BootstrapSeed, targetStarterSeed]) {
    if (seed) rmSync(seed.root, { recursive: true, force: true });
  }
});

function archiveStarter110(directory: string) {
  if (!starter110ArchiveSeed) {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "starter-110-archive-")));
    try {
      const seedSource = join(root, "source");
      mkdirSync(seedSource);
      const archive = join(root, "starter.tar");
      execFileSync("git", ["archive", "--output", archive, "openlup-core-v1.1.0", "examples/neutral-store"], { timeout: 5_000 });
      execFileSync("tar", ["-xf", archive, "--strip-components=2", "-C", seedSource], { timeout: 5_000 });
      starter110ArchiveSeed = { root, source: seedSource };
    } catch (error) {
      rmSync(root, { recursive: true, force: true });
      throw error;
    }
  }
  const source = join(directory, "source");
  cpSync(starter110ArchiveSeed.source, source, { recursive: true });
  return source;
}

function materializeStarter(input: string, output: string) {
  const ownership = JSON.parse(readFileSync(join(input, "ownership.json"), "utf8")) as {
    owned: string[]; managed: string[]; sourceMappings?: Record<string, string>;
  };
  for (const path of [...ownership.owned, ...ownership.managed]) {
    mkdirSync(dirname(join(output, path)), { recursive: true });
    cpSync(join(input, ownership.sourceMappings?.[path] ?? path), join(output, path));
  }
  return ownership;
}

function sharedStarter110Bootstrap() {
  if (starter110BootstrapSeed) return starter110BootstrapSeed;
  const root = realpathSync(mkdtempSync(join(tmpdir(), "starter-bootstrap-seed-")));
  try {
    const app = join(root, "app"), launcher = join(root, "launcher");
    const backfill = readFileSync(resolve("examples/neutral-store/release-inputs/openlup-core-v1.1.0/snapshot.json"), "utf8");
    const source = extractStarter110(root, app, backfill);
    execFileSync(process.execPath, [resolve("examples/neutral-store/extract.mjs"), launcher], { timeout: 10_000 });
    starter110BootstrapSeed = { root, app, source, launcher, backfill };
    return starter110BootstrapSeed;
  } catch (error) {
    rmSync(root, { recursive: true, force: true });
    throw error;
  }
}

function sharedTargetStarter(output: string) {
  if (!targetStarterSeed) {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "starter-target-seed-")));
    try {
      const target = join(root, "target");
      const ownership = materializeStarter(resolve("examples/neutral-store"), target);
      targetStarterSeed = { root, target, ownership };
    } catch (error) {
      rmSync(root, { recursive: true, force: true });
      throw error;
    }
  }
  cpSync(targetStarterSeed.target, output, { recursive: true });
  return targetStarterSeed.ownership;
}

function extractStarter110(directory: string, app: string, backfill: string) {
  const tree = join(directory, "tagged"), release = "openlup-core-v1.1.0", version = "1.1.0";
  const source = join(tree, "examples/neutral-store");
  mkdirSync(dirname(source), { recursive: true });
  renameSync(archiveStarter110(directory), source);
  const readTag = (path: string) => execFileSync("git", ["show", `${release}:${path}`], { encoding: "utf8", timeout: 5_000 });
  const inventoryPath = "config/openlup-packages.json", inventory = readTag(inventoryPath);
  const put = (path: string, content: string) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
  };
  put(join(tree, inventoryPath), inventory);
  const revision = execFileSync("git", ["rev-parse", `${release}^{commit}`], { encoding: "utf8" }).trim();
  const application = JSON.parse(JSON.parse(backfill).files["package.json"]);
  const packages = [];
  const lockPackages: Record<string, unknown> = { "": application };
  for (const { name, directory, publish } of JSON.parse(inventory).packages) {
    if (!publish) continue;
    const path = `${directory}/package.json`;
    put(join(tree, path), readTag(path));
    // The launcher needs the extractor's exact managed bytes. Fixture integrity
    // fields pass the metadata checks and no package install consumes this lock.
    const integrity = "sha512-" + Buffer.alloc(64).toString("base64");
    packages.push({ name, version, integrity });
    lockPackages[`node_modules/${name}`] = { version, integrity,
      resolved: `https://registry.npmjs.org/${name}/-/${name.slice(9)}-${version}.tgz` };
  }
  const manifest = join(directory, "manifest.json"), lock = join(directory, "package-lock.json");
  put(manifest, JSON.stringify({ schemaVersion: 2, commit: revision, packages }));
  put(lock, JSON.stringify({ lockfileVersion: 3, packages: lockPackages }));
  execFileSync(process.execPath, [join(source, "extract.mjs"), app, "--mode", "reconstructed",
    "--reason", "1.1.0 carrier bootstrap witness", "--set-version", version, "--source-revision", revision,
    "--manifest", manifest, "--lockfile", lock], { timeout: 10_000 });
  return source;
}

it.each([false, true])("bootstraps the carrier upgrade from the 1.1.0 extraction, customized=%s", customized => {
  const seed = sharedStarter110Bootstrap();
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "starter-bootstrap-")));
  directories.push(directory);
  const app = join(directory, "app"), launcher = join(directory, "launcher");
  const { backfill, source } = seed;
  cpSync(seed.app, app, { recursive: true });
  cpSync(seed.launcher, launcher, { recursive: true });
  const originPath = join(app, ".starter-origin.json");
  const origin = JSON.parse(readFileSync(originPath, "utf8"));
  expect(encodeStarterSnapshot(readStarterCarrierSnapshot(app, "1.1.0"))).toBe(backfill);
  const version = "999999.0.0";
  const target = readStarterCarrierSnapshot(launcher, version);
  const snapshot = encodeStarterSnapshot(target);
  const previousGuide = readFileSync(join(source, "AGENTS.template.md"), "utf8");
  const targetGuide = readFileSync(join(launcher, "AGENTS.md"), "utf8");
  const rules = /^<!-- BEGIN:openlup-agent-rules -->$[\s\S]*?^<!-- END:openlup-agent-rules -->$/mu;
  const hash = (value: string) => createHash("sha256").update(value).digest("hex");
  const pins = {
    "1.1.0": { snapshot: hash(backfill), rules: hash(rules.exec(previousGuide)![0]) },
    [version]: { snapshot: hash(snapshot), rules: hash(rules.exec(targetGuide)![0]) },
  };
  const platform = join(launcher, "node_modules/@openlup/platform");
  mkdirSync(platform, { recursive: true });
  writeFileSync(join(platform, "package.json"), JSON.stringify({ exports: { "./lifecycle": "./lifecycle.mjs" }, openlupStarterSnapshots: pins }));
  writeFileSync(join(platform, "lifecycle.mjs"), `export * from ${JSON.stringify(import.meta.resolve("@openlup/platform/lifecycle"))};\n`);
  const raw = "https://raw.githubusercontent.com/openlup/openlup";
  const responses = {
    [`${raw}/main/examples/neutral-store/release-inputs/openlup-core-v1.1.0/snapshot.json`]: backfill,
    [`${raw}/openlup-core-v1.1.0/examples/neutral-store/AGENTS.template.md`]: previousGuide,
    [`${raw}/openlup-core-v${version}/examples/neutral-store/AGENTS.template.md`]: targetGuide,
    [`${raw}/openlup-core-v${version}/examples/neutral-store/release-inputs/openlup-core-v${version}/snapshot.json`]: snapshot,
  };
  const transport = join(directory, "transport.mjs");
  writeFileSync(transport, `const responses = ${JSON.stringify(responses)};
globalThis.fetch = async url => new Response(responses[url] ?? null, { status: Object.hasOwn(responses, url) ? 200 : 404 });\n`);
  const interrupt = join(directory, "interrupt.mjs");
  writeFileSync(interrupt, `import { promises as fs } from 'node:fs';
const rename = fs.rename;
fs.rename = async (from, to) => {
  await rename(from, to);
  if (to.startsWith(${JSON.stringify(app + "/")}) && !to.endsWith('/.starter-origin.json')) process.kill(process.pid, 'SIGKILL');
};\n`);
  const entry = join(launcher, "lifecycle.mjs");
  const args = ["upgrade", "--root", app, "--to", version];
  const run = (options: string[] = [], stop = false) => spawnSync(process.execPath,
    ["--import", transport, ...(stop ? ["--import", interrupt] : []), entry, ...args, ...options],
    { cwd: app, encoding: "utf8", timeout: 10_000 });
  const read = (path: string) => readFileSync(join(app, path), "utf8");
  const owned = "owned/copy.ts";
  const ownedBytes = read(owned) + (customized ? "\n// Store-owned copy.\n" : "");
  const localRules = "\n## Store rules\n\nKeep this store note.\n";
  if (customized) {
    writeFileSync(join(app, owned), ownedBytes);
    writeFileSync(join(app, "AGENTS.md"), read("AGENTS.md") + localRules);
  }
  const inventory = read("ownership.json");
  const entries = JSON.parse(inventory);
  entries.owned.push("starter-upgrade.mjs");
  writeFileSync(join(app, "ownership.json"), JSON.stringify(entries));
  const refused = run(["--plan"]);
  expect(refused.status, refused.stderr).toBe(1);
  expect(JSON.parse(refused.stdout).conflicts).toContainEqual(expect.objectContaining({ path: "starter-upgrade.mjs", code: "upgrade_owned_file" }));
  expect(existsSync(join(app, "starter-upgrade.mjs"))).toBe(false);
  writeFileSync(join(app, "ownership.json"), inventory);
  const plan = run(["--plan"]);
  expect(plan.status, plan.stderr || plan.stdout).toBe(0);
  const firstWrite = JSON.parse(plan.stdout).files.find(({ action }: { action: string }) => action === "create" || action === "replace").path;
  expect(run([], true).signal).toBe("SIGKILL");
  expect(JSON.parse(read(".starter-origin.json"))).toEqual({
    ...origin, pendingUpgrade: { from: "1.1.0", to: version, source: "released carrier" },
  });
  const partial = run(["--plan"]);
  expect(partial.status, partial.stderr || partial.stdout).toBe(0);
  expect(JSON.parse(partial.stdout).files).toContainEqual({ path: firstWrite, action: "already-applied" });
  const applied = run();
  expect(applied.status, applied.stderr || applied.stdout).toBe(0);
  expect(JSON.parse(read(".starter-origin.json"))).toEqual({ ...origin, upgrade: { from: "1.1.0", to: version, source: "released carrier" } });
  expect(read("starter-upgrade.mjs")).toBe(target.files["starter-upgrade.mjs"]);
  expect(read(owned)).toBe(ownedBytes);
  if (customized) expect(read("AGENTS.md")).toContain(localRules);
  const recorded = read(".starter-origin.json");
  const replay = run();
  expect(replay.status, replay.stderr || replay.stdout).toBe(0);
  expect(JSON.parse(replay.stdout).applied).toEqual([]);
  expect(read(".starter-origin.json")).toBe(recorded);
}, 60_000);

it.each([false, true])("upgrades real 1.1.0 owned contracts to the next set, customized=%s", customized => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "starter-next-set-"))); directories.push(directory);
  const source = archiveStarter110(directory), app = join(directory, "app"), target = join(directory, "target");
  const previousOwnership = materializeStarter(source, app);
  const targetOwnership = sharedTargetStarter(target);
  execFileSync("git", ["init", "--initial-branch=main"], { cwd: app, stdio: "pipe", timeout: 10_000 });
  const read = (path: string) => readFileSync(join(app, path), "utf8");
  const edit = (path: string, before: string, after: string) => {
    const bytes = read(path); expect(bytes, path).toContain(before);
    writeFileSync(join(app, path), bytes.replaceAll(before, after));
  };
  const shipping = "owned/quote-shipping.ts";
  const customizations = new Map<string, readonly [string, string]>([
    ["AGENTS.md", ["Its fictional data", "Record local acceptance results in the test log. Its fictional data"]],
    ["owned/catalogue.ts", ["title_required", "local_title_required"]],
    ["owned/renewal.config.ts", ["batchLimit: 10", "batchLimit: 8"]],
    ["owned/store.config.ts", ["#3d6657", "#663d57"]],
    ["owned/acquisition-addresses.ts", ["Fictional demonstration location", "Local demonstration location"]],
    ["owned/acquisition-policy.ts", ["Invalid recipient", "Enter a recipient name"]],
    ["owned/copy.ts", ['cart: "Cart"', 'cart: "Your basket"']],
    ["owned/editor-copy.ts", ["Back to account", "Return to your account"]],
    [shipping, ["visitorId?: string", "visitorId?: string; localZone?: string"]],
    ["owned/quote-copy.ts", ["Brakuje aktualnego cennika.", "Cennik jest chwilowo niedostępny."]],
    ["owned/renewal-copy.ts", ["Order payment confirmed", "We received your payment"]],
    ["owned/demo-seed.ts", ["Fictional application data only.", "Synthetic fixtures for local acceptance tests."]],
    ["owned/fragments.ts", ["offer-intro", "adopter-offer-intro"]],
  ]);
  const from = starterUpgradeSnapshot(app, "1.1.0"), to = starterUpgradeSnapshot(target, "999999.0.0");
  const managedTarget = { ...to.files };
  const expectations = "owned/commerce-expectations.json";
  const localCases = readFileSync(join(target, expectations), "utf8") + "\n";
  if (customized) writeFileSync(join(app, expectations), localCases);
  const legacyCatalogue = readFileSync(join(app, "owned/catalogue.json"));
  const marketPath = "owned/market.config.ts";
  expect(existsSync(join(app, marketPath))).toBe(false);
  if (customized) {
    const previousFile = (path: string) => join(source, previousOwnership.sourceMappings?.[path] ?? path);
    const changedOwned = previousOwnership.owned.filter(path =>
      existsSync(join(target, path)) && !readFileSync(previousFile(path)).equals(readFileSync(join(target, path))));
    for (const path of changedOwned) expect(customizations.has(path), `missing local edit for ${path}`).toBe(true);
    for (const [path, [before, after]] of customizations) edit(path, before, after);
    // Retain the application shipping factory without adopting the optional ownership hook.
    for (const path of customizations.keys()) {
      if (path === shipping) continue;
      execFileSync("git", ["merge-file", join(app, path), previousFile(path), join(target, path)], { stdio: "pipe", timeout: 5_000 });
    }
    // The merged store configuration imports these files.
    for (const path of starterBriefFiles) writeFileSync(join(app, path), readFileSync(join(target, path)), { flag: "wx" });
    to.files[marketPath] = readFileSync(join(target, marketPath), "utf8");
    includeSettingsHost(app, target, to);
  } else {
    migrateStarterOwned(app, target, from, to);
  }
  expect(to.files).toEqual({ ...managedTarget,
    [marketPath]: readFileSync(join(target, marketPath), "utf8"),
    [starterSettingsHost]: readFileSync(join(target, starterSettingsHost), "utf8"),
  });
  for (const path of targetOwnership.owned) expect(Object.hasOwn(from.files, path), path).toBe(path === "package.json");
  expect(Object.hasOwn(to.files, "package.json")).toBe(false);
  const manifestEdit: readonly [string, string] = ['"private": true,', '"private": true,\n  "description": "Local store manifest",'];
  if (customized) edit("package.json", ...manifestEdit);
  writeFileSync(join(directory, "from.json"), JSON.stringify(from)); writeFileSync(join(directory, "to.json"), JSON.stringify(to));
  const run = () => spawnSync(process.execPath, [resolve("packages/platform/src/lifecycle/openlup.mjs"), "upgrade", "apply", "--root", app,
    "--from", join(directory, "from.json"), "--to", join(directory, "to.json"), "--schema-version", "0", "--json"], { encoding: "utf8", timeout: 10_000 });
  const ownedCreations = [marketPath, starterSettingsHost];
  const conflict = run(); expect(conflict.status).toBe(1);
  expect(JSON.parse(conflict.stdout)).toMatchObject({
    state: "refused", applied: [], conflicts: ownedCreations.map(path => ({ path, code: "upgrade_owned_directory" })),
  });
  // Reconcile the newly required owned files before applying the managed snapshot.
  for (const path of ownedCreations) {
    expect(targetOwnership.owned).toContain(path);
    writeFileSync(join(app, path), to.files[path]!, { flag: "wx" });
    delete to.files[path];
  }
  writeFileSync(join(directory, "to.json"), JSON.stringify(to));
  const localTest = customized ? reconcileReminderInstallationTest(app, from.files[reminderInstallationTest]!, () => {
    const refusal = run(); expect(refusal.status).toBe(1); return JSON.parse(refusal.stdout);
  }) : undefined;
  const localLifecycle = customized ? reconcileLifecycleCustomization(app, from.files[starterLifecycle]!, () => {
    const before = starterUpgradeSnapshot(app, from.version);
    const refusal = run();
    expect(refusal.status).toBe(1);
    expect(starterUpgradeSnapshot(app, from.version)).toEqual(before);
    expect(read(marketPath)).toBe(readFileSync(join(target, marketPath), "utf8"));
    return JSON.parse(refusal.stdout);
  }) : undefined;
  if (customized) expect(reconcileStarterLocalPort(app, from.files, () => {
    const before = starterUpgradeSnapshot(app, from.version);
    const refusal = run();
    expect(refusal.status).toBe(1);
    expect(starterUpgradeSnapshot(app, from.version)).toEqual(before);
    expect(read(marketPath)).toBe(readFileSync(join(target, marketPath), "utf8"));
    return JSON.parse(refusal.stdout);
  })).toBe("4320");
  expect(starterDisplayFiles).toEqual(expect.arrayContaining(["host/server.ts", "client/pages/checkout.ts", "client/forms.ts", "client/pages/account.ts"]));
  const localDisplay = customized ? starterDisplayFiles.map(path =>
    reconcileDisplayCustomization(app, from.files[path]!, () => {
      const before = starterUpgradeSnapshot(app, from.version);
      const refusal = run(); expect(refusal.status).toBe(1);
      expect(starterUpgradeSnapshot(app, from.version)).toEqual(before);
      expect(read(marketPath)).toBe(readFileSync(join(target, marketPath), "utf8"));
      return JSON.parse(refusal.stdout);
    }, path)) : [];
  const checkUpgradedFiles = () => {
    expect(read("AGENTS.md")).toContain("customize-the-starter.md#publish-a-saved-catalogue-draft");
    expect(read("browser/commerce-expectations.spec.ts")).toBe(to.files["browser/commerce-expectations.spec.ts"]);
    if (customized) expect(read(expectations)).toBe(localCases);
    expect(read(reminderInstallationTest)).toBe(to.files[reminderInstallationTest]);
    expect(read(starterLifecycle)).toBe(to.files[starterLifecycle]);
    expect(read("compose.yaml")).toBe(to.files["compose.yaml"]);
    expect(read("README.md")).toContain("OPENLUP_STARTER_PORT");
    if (localTest) expect(read(localTest.path)).toBe(localTest.bytes);
    if (localLifecycle) expect(readFileSync(join(app, localLifecycle.path))).toEqual(localLifecycle.bytes);
    for (const path of starterDisplayFiles) expect(read(path), path).toBe(to.files[path]);
    for (const local of localDisplay) expect(readFileSync(join(app, local.path))).toEqual(local.bytes);
  };
  const replay = () => {
    const result = run();
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout).applied).toEqual([]);
    checkUpgradedFiles();
  };
  const result = run(); expect(result.status, result.stderr).toBe(0);
  const applied = JSON.parse(result.stdout).applied;
  expect(applied).toEqual(expect.arrayContaining([reminderInstallationTest, starterLifecycle, ...starterDisplayFiles]));
  for (const path of ownedCreations) expect(applied).not.toContain(path);
  checkUpgradedFiles();
  replay();
  expect(read("package.json")).toBe(customized ? from.files["package.json"]!.replaceAll(...manifestEdit) : from.files["package.json"]);
  if (customized) {
    customizations.set("package.json", manifestEdit);
    execFileSync("git", ["merge-file", join(app, "package.json"), join(source, "package.json"), join(target, "package.json")], { stdio: "pipe", timeout: 5_000 });
  } else {
    writeFileSync(join(app, "package.json"), readFileSync(join(target, "package.json")));
  }
  expect(readFileSync(join(app, "owned/catalogue.json"))).toEqual(legacyCatalogue);
  // Expected bytes come from the target inventory, including contracts that
  // have no runtime refusal. The customized expectation adds each local edit.
  for (const path of targetOwnership.owned) {
    if (starterOptionalOwnedFiles.has(path)) {
      expect(existsSync(join(app, path)), path).toBe(customized && path === expectations);
      continue;
    }
    let expected = readFileSync(join(customized && path === shipping ? source : target, path));
    const localEdit = customized ? customizations.get(path) : undefined;
    if (localEdit) {
      expect(expected.toString(), path).toContain(localEdit[0]);
      expected = Buffer.from(expected.toString().replaceAll(...localEdit));
    }
    expect(readFileSync(join(app, path)).equals(expected), `owned bytes after upgrade: ${path}`).toBe(true);
  }
  symlinkSync(resolve("node_modules"), join(app, "node_modules"), "dir");
  proveStarterPortRefusals(app);
  proveStarterFixtureRefusals(app);
  proveStarterFixtureCommands(app);
  proveStarterDisposableProofOptions(app);
  if (localLifecycle) {
    const launch = spawnSync(process.execPath, [localLifecycle.path, "ownership"], { cwd: app, encoding: "utf8" });
    expect(launch.status, launch.stderr).toBe(0);
    expect(launch.stderr).toBe("Adopter lifecycle customization\n");
    expect(JSON.parse(launch.stdout)).toEqual(targetOwnership);
  }
  // The full upgraded-starter suite runs in the pre-publication proof (#783);
  // here, run only the owned-contract tests so the root shard stays bounded.
  expect(read(shipping).includes("ownsDefaultShipping")).toBe(!customized);
  if (customized) {
    writeFileSync(join(app, "tsconfig.shipping.json"), JSON.stringify({
      extends: "./tsconfig.json", include: ["test/shipping-change.test.ts"],
    }));
    const types = spawnSync(process.execPath, [resolve("node_modules/typescript/bin/tsc"), "-p", "tsconfig.shipping.json"],
      { cwd: app, encoding: "utf8", timeout: 60_000 });
    expect(types.status, types.error?.message ?? types.stdout + types.stderr).toBe(0);
  }
  const contracts = [
    "test/shipping-change.test.ts",
    "test/locales.test.ts",
    "test/renewal.test.ts",
    "test/policy.test.ts",
    "test/subscription-creation.test.ts",
    "test/fixture-host.test.ts",
    reminderInstallationTest,
  ];
  if (localTest) contracts.push(localTest.path);
  // Reuse compilation across the contract suite's child processes only within this disposable upgrade.
  // The demo journeys use the fixed demo store, not these owned files; the install-starter job runs them in a created store.
  const check = spawnSync(process.execPath, ["--experimental-strip-types", "--test", "--test-skip-pattern=^demo journey: ", ...contracts], {
    cwd: app, encoding: "utf8", timeout: 60_000, env: { ...env, NODE_COMPILE_CACHE: join(directory, "compile-cache") },
  });
  expect(check.status, check.error?.message ?? check.stdout + check.stderr).toBe(0);
  if (localTest) expect(check.stdout).toContain(localTest.name);
  const startup = spawnSync(process.execPath, ["--experimental-strip-types", "--input-type=module", "--eval", `
    import assert from "node:assert/strict";
    import { catalogDraftRegistry } from "./owned/catalogue.ts";
    import { configurations } from "./owned/store.config.ts";
    import { starterPolicyRevision } from "./shared/config.ts";
    import { composeOperatorCapabilities } from "./host/operator-composition.ts";
    import { createApplication } from "./host/server.ts";

    const each = catalogDraftRegistry.resolve({ key: "starter:item", version: 1 })?.units.find(unit => unit.code === "starter:each");
    assert.deepEqual(each?.factor, { canonicalUnit: "openlup:piece", unscaled: "1", scale: 0 }, "starter:each must equal one openlup:piece");

    const operator = composeOperatorCapabilities({ connectionString: "postgresql://localhost/unused", executor: {
      async query(text) {
        assert.match(text, /^SELECT public\\.catalog_draft_get/);
        return { rows: [{ result: null }] };
      },
    } });
    try {
      const id = "10000000-0000-4000-8000-000000000001";
      const result = await operator.actions["operator.catalogDrafts"]({ action: "create", draftId: id, expectedRevision: 0,
        payload: { schemaVersion: 1, skus: [], product: { id, type: { key: "starter:item", version: 1 },
          dimensions: [], sharedContent: { title: "" } } },
      }, { actor: { operatorRef: id }, commandKey: "upgrade-title-rule" });
      assert.deepEqual(result, { ok: false, code: "catalog_draft_payload_invalid",
        issues: [{ path: "product.sharedContent.title", code: ${JSON.stringify(customized ? "local_title_required" : "title_required")} }] });
    } finally { await operator.close(); }

    const expectedRemindersPayload = {
      abandonedCart: [
        { stage: "first", afterHours: 1 },
        { stage: "gentle", afterHours: 24 },
        { stage: "last", afterHours: 72 },
      ],
      checkoutRecovery: [{ stage: "first", afterHours: 1 }, { stage: "last", afterHours: 20 }],
    };
    for (const config of Object.values(configurations)) {
      assert.deepEqual(config.checkoutRecoveryReminders, {
        revision: starterPolicyRevision(expectedRemindersPayload),
        ...expectedRemindersPayload,
      }, config.id);
    }
    const server = createApplication();
    server.listen(0, "127.0.0.1", () => server.close());
  `], { cwd: app, encoding: "utf8", timeout: 10_000 });
  expect(startup.status, startup.error?.message ?? startup.stdout + startup.stderr).toBe(0);
  // A later owned edit also survives replay of the same snapshots.
  edit("owned/store.config.ts", customized ? "#663d57" : "#3d6657", "#123456");
  replay();
  expect(read("owned/store.config.ts")).toContain("#123456");
}, 180_000);

// Inline schema bytes from the managed-only and native descriptors keep these
// witnesses independent of which starter version this branch ships.
const managedPausePresetsSchema = `        schema: z.looseObject({
          allowed: z.array(z.enum(['2_weeks', '1_month', '2_months', 'indefinite'])).min(1).max(4),
          default: z.enum(['2_weeks', '1_month', '2_months', 'indefinite']),
        }).describe(
          "assertSubscriptionCare requires nonempty, distinct choices from 2_weeks, 1_month, 2_months and indefinite, including the default. The native account displays its supported subset. assertRetention requires any configured retention preset to be allowed.",
        ),
`;
const nativePausePresetsSchema = managedPausePresetsSchema.replace("The native account displays its supported subset.",
  "The native save-offer acceptor retains its three supported presets.");
const managedRetentionSchema = `        schema: z.strictObject({
          reasons: z.array(z.string().regex(/^[a-z][a-z0-9_]{0,119}$/)).min(1),
          offerPresentation: z.enum(['ask_permission_first', 'off']),
          offerByReason: z.record(z.string().regex(/^[a-z][a-z0-9_]{0,119}$/), z.enum(['skip', 'reschedule', 'pause'])),
          defaultOffer: z.enum(['skip', 'reschedule', 'pause']),
          pausePreset: z.enum(['2_weeks', '1_month', '2_months', 'indefinite']).optional(),
          rescheduleOfferDays: z.number().int().min(1).max(2147483647),
        }).describe(
          "assertSubscriptionCare checks nonempty snake_case retention reasons and rescheduleOfferDays from 1 through 2147483647. assertRetention requires every offerByReason key to appear in reasons and any pausePreset to be allowed by renewal.subscriptionCare.pausePresets.",
        ),
`;

const pauseSettingsPath = `examples/neutral-store/${starterSettingsHost}`;
const predecessorPauseSettings = (version: string) => {
  const revision = `openlup-core-v${version}`;
  const paths = execFileSync("git", ["ls-tree", "--name-only", revision, "--", pauseSettingsPath], {
    encoding: "utf8", timeout: 5_000,
  });
  return paths ? execFileSync("git", ["show", `${revision}:${pauseSettingsPath}`], { encoding: "utf8", timeout: 5_000 }) : "";
};
const pauseSettings = predecessorPauseSettings("1.6.0");
const managedPauseHost = pauseSettings.replace(nativePausePresetsSchema, managedPausePresetsSchema);
const nativePauseHost = managedPauseHost.replace(managedPausePresetsSchema, nativePausePresetsSchema);
const publishedPausePresetsSchema = managedPausePresetsSchema
  .replaceAll("'1_month', '2_months',", "'1_month',").replace(".max(4)", ".max(3)")
  .replace("1_month, 2_months and", "1_month and").replace(" The native account displays its supported subset.", "");
const publishedRetentionSchema = managedRetentionSchema.replace("'1_month', '2_months',", "'1_month',");
const publishedPauseHost = managedPauseHost.replace(managedPausePresetsSchema, publishedPausePresetsSchema)
  .replace(managedRetentionSchema, publishedRetentionSchema);

const retentionEntry = /^ {4}'renewal\.subscriptionCare\.retention': \{[\s\S]*?^ {4}\},\n/mu.exec(managedPauseHost)![0];
const pauseEffect = "The account page and pause command admission";
const pauseSelector = "config.renewal?.subscriptionCare?.pausePresets";
const localPauseSelector = "localPausePresets(config)";

const pauseTestLineEndings = (input: string, endings: "LF" | "CRLF") => endings === "CRLF" ? input.replaceAll("\n", "\r\n") : input;

it.each(["LF", "CRLF"] as const)("reconciles an inline managed-only pause host and preserves %s bytes outside the schema", endings => {
  const target = nativePauseHost.replace(pauseEffect, "Candidate pause copy");
  const upgraded = managedPauseSettingsTarget(pauseTestLineEndings(managedPauseHost, endings), target);
  expect(upgraded).toBe(pauseTestLineEndings(nativePauseHost, endings));
  expect(managedPauseSettingsTarget(upgraded!, target)).toBeUndefined();
});

it.each(["pausePresets", "retention"] as const)("leaves an inline managed-only pause host with a customized %s schema untouched", setting => {
  const previous = setting === "pausePresets"
    ? managedPauseHost.replace(".min(1).max(4)", ".min(1).max(3)")
    : managedPauseHost.replace("rescheduleOfferDays: z.number().int().min(1).max(2147483647)",
      "rescheduleOfferDays: z.number().int().min(1).max(180)");
  expect(managedPauseSettingsTarget(previous, nativePauseHost)).toBeUndefined();
});

it.each([
  ["R1A-1 bound", "rescheduleOfferDays: z.number().int().min(1).max(2147483647)",
    "rescheduleOfferDays: z.number().int().min(1).max(180)"],
  ["R1B-2 whitespace", "\n          pausePreset: z.enum", "\n           pausePreset: z.enum"],
] as const)("rejects an inline managed-only pause host when both retention schemas share a %s customization", (_, before, after) => {
  expect(managedPauseSettingsTarget(managedPauseHost.replace(before, after), nativePauseHost.replace(before, after)))
    .toBeUndefined();
});

it("R1A-2 rejects an inline managed-only pause upgrade to a changed native schema with its original description", () => {
  expect(managedPauseSettingsTarget(managedPauseHost, nativePauseHost.replace(".min(1).max(4)", ".min(1).max(3)")))
    .toBeUndefined();
});

const extraPauseEntries = [
  ["single-quoted", retentionEntry],
  ["R1A-3 and R1B-1 double-quoted", retentionEntry.replace("'renewal.subscriptionCare.retention'", '"renewal.subscriptionCare.retention"')],
  ["template-quoted", retentionEntry.replace("'renewal.subscriptionCare.retention'", "[`renewal.subscriptionCare.retention`]")],
  ["inline", '    "renewal.subscriptionCare.retention": { value: selectRetention(config) },\n'],
] as const;

it.each(extraPauseEntries)("rejects an inline managed-only pause upgrade with an extra %s installed entry", (_, extra) => {
  expect(managedPauseSettingsTarget(managedPauseHost.replace(retentionEntry, retentionEntry + extra), nativePauseHost)).toBeUndefined();
});

it.each(extraPauseEntries)("rejects an inline managed-only pause upgrade with an extra %s candidate entry", (_, extra) => {
  expect(managedPauseSettingsTarget(managedPauseHost, nativePauseHost.replace(retentionEntry, retentionEntry + extra))).toBeUndefined();
});

it.each(["LF", "CRLF"] as const)("R2A-1 refuses a multiline computed duplicate in either pause settings host (%s)", endings => {
  const quotedPauseKey = (host: string) =>
    host.replace("'renewal.subscriptionCare.pausePresets'", '"renewal.subscriptionCare.pausePresets"');
  const duplicate = retentionEntry.replace("'renewal.subscriptionCare.retention'", '[\n      "renewal.subscriptionCare.retention"\n    ]');
  const installed = quotedPauseKey(managedPauseHost);
  const withDuplicate = (host: string) => host.replace(retentionEntry, retentionEntry + duplicate);
  expect.soft(managedPauseSettingsTarget(pauseTestLineEndings(withDuplicate(installed), endings), nativePauseHost)).toBeUndefined();
  expect.soft(managedPauseSettingsTarget(pauseTestLineEndings(installed, endings), withDuplicate(nativePauseHost))).toBeUndefined();
});

it.each(["LF", "CRLF"] as const)("R2A-2 and R2B-1 preserve setting-shaped effect prose in both pause settings transitions (%s)", endings => {
  const withFirstEffect = (host: string) => pauseTestLineEndings(host.replace(/appliesTo: "[^"\n]*"/u,
    `appliesTo: "For 'renewal.subscriptionCare.retention': use local policy."`), endings);
  const withPauseEffect = (host: string) => pauseTestLineEndings(host.replace(pauseEffect,
    `For 'renewal.subscriptionCare.retention': ${pauseEffect}`), endings);
  expect(withFirstEffect(publishedPauseHost)).not.toBe(pauseTestLineEndings(publishedPauseHost, endings));
  expect(withPauseEffect(publishedPauseHost)).not.toBe(pauseTestLineEndings(publishedPauseHost, endings));
  expect.soft(managedPauseSettingsTarget(withFirstEffect(publishedPauseHost), managedPauseHost)).toBe(withFirstEffect(managedPauseHost));
  expect.soft(managedPauseSettingsTarget(withPauseEffect(publishedPauseHost), managedPauseHost)).toBe(withPauseEffect(managedPauseHost));
  expect.soft(managedPauseSettingsTarget(withPauseEffect(managedPauseHost), nativePauseHost)).toBe(withPauseEffect(nativePauseHost));
});

const insertBeforeSettingsReturn = (host: string, addition: string) =>
  host.replace("  return {\n    stockSourceKey:", addition + "  return {\n    stockSourceKey:");
const retentionOverride = retentionEntry.replace(".max(2147483647)", ".max(180)");

const pauseHostEdits = [
  ["R3A-1 Object.assign override", (host: string) => insertBeforeSettingsReturn(host,
    `  Object.assign(entries, {\n${retentionOverride}  });\n`)],
  ["R3B-1 localEntries spread", (host: string) => insertBeforeSettingsReturn(host,
    `  const localEntries = {\n    ...entries,\n${retentionOverride}  };\n`)
    .replace("Object.entries(entries)", "Object.entries(localEntries)")],
  ["number outside the pause settings schemas", (host: string) => host.replace(".max(720)", ".max(721)")],
  ["added statement", (host: string) => insertBeforeSettingsReturn(host, "  console.info('Local settings');\n")],
  ["extra settings entry", (host: string) => host.replace("  };\n  return {\n    stockSourceKey:", "    local: { value: 1 },\n  };\n  return {\n    stockSourceKey:")],
  ["duplicate settings key through a string edit", (host: string) => host.replace("'offer.freeShippingFromMinor':",
    "'renewal.subscriptionCare.notices':")],
  ["template substitution", (host: string) => host.replace("${config.id}", "${configuration}")],
  ["changed selector", (host: string) => host.replace(pauseSelector, localPauseSelector)],
  ["punctuation around a settings key", (host: string) => host.replace("'renewal.subscriptionCare.pausePresets':",
    '["renewal.subscriptionCare.pausePresets"]:')],
  ["line break terminating a return statement", (host: string) => host.replace("return { configurationIds:",
    "return\n      { configurationIds:")],
] as const;

it.each(pauseHostEdits)("refuses %s in either pause settings host under LF and CRLF", (_, edit) => {
  for (const [previous, candidate] of [[publishedPauseHost, managedPauseHost], [managedPauseHost, nativePauseHost]] as const) {
    const installedEdit = edit(previous);
    const candidateEdit = edit(candidate);
    expect(installedEdit).not.toBe(previous);
    expect(candidateEdit).not.toBe(candidate);
    for (const endings of ["LF", "CRLF"] as const) {
      expect.soft(managedPauseSettingsTarget(pauseTestLineEndings(installedEdit, endings), pauseTestLineEndings(candidate, endings))).toBeUndefined();
      expect.soft(managedPauseSettingsTarget(pauseTestLineEndings(previous, endings), pauseTestLineEndings(candidateEdit, endings))).toBeUndefined();
    }
  }
});

it.each(["LF", "CRLF"] as const)("preserves pause settings comments, template text and line endings (%s)", endings => {
  const withComments = (host: string) => host
    .replaceAll("descriptor: {", "descriptor /* descriptor trivia */: {")
    .replaceAll("        schema: z.", "        schema: /* before */ z.")
    .replaceAll("        ),\n", "        ) /* after */,\n")
    .replace("export function createSettingsBindings", "/** Local settings notes. */\nexport function createSettingsBindings");
  const withLocalText = (host: string) => withComments(host).replace("starter-demo:${config.id}", "local-`demo`:${config.id}".replaceAll("`", "\\`"));
  const expected = pauseTestLineEndings(withLocalText(nativePauseHost), endings);
  const installed = pauseTestLineEndings(withLocalText(managedPauseHost), endings);
  expect(managedPauseSettingsTarget(installed, pauseTestLineEndings(withComments(nativePauseHost), "CRLF"))).toBe(expected);
  expect(managedPauseSettingsTarget(expected, nativePauseHost)).toBeUndefined();
});

it("refuses an installed pause settings host with schemas from different releases", () => {
  const mixed = publishedPauseHost.replace(publishedRetentionSchema, managedRetentionSchema);
  expect(managedPauseSettingsTarget(mixed, nativePauseHost)).toBeUndefined();
});

it("refuses deeply nested additions in either pause settings host", () => {
  const deep = "\nconst nested = " + "(".repeat(10_000) + "0" + ")".repeat(10_000) + ";\n";
  expect(managedPauseSettingsTarget(managedPauseHost + deep, nativePauseHost)).toBeUndefined();
  expect(managedPauseSettingsTarget(managedPauseHost, nativePauseHost + deep)).toBeUndefined();
});

it("refuses pause settings when the registry lacks a key or a schema assignment is duplicated", () => {
  const missing = (host: string) => host.replace("renewal.subscriptionCare.retention': {", "renewal.subscriptionCare.other': {")
    + `const notes = { 'renewal.subscriptionCare.retention': "Local review" };\n`;
  const duplicateSchema = (host: string) => host.replace(managedRetentionSchema, managedRetentionSchema + '        ["schema"]: otherSchema,\n');
  for (const edit of [missing, duplicateSchema]) {
    expect(managedPauseSettingsTarget(edit(managedPauseHost), nativePauseHost)).toBeUndefined();
    expect(managedPauseSettingsTarget(managedPauseHost, edit(nativePauseHost))).toBeUndefined();
  }
});

it.each([
  ["0.43.0", false], ["1.1.0", false], ["1.2.0", false], ["1.3.0", false],
  ["1.4.0", true], ["1.5.0", true], ["1.5.1", true],
] as const)("reconciles published starter %s to the managed pause descriptors", (version, migrates) => {
  const previous = predecessorPauseSettings(version);
  if (!migrates) return expect(managedPauseSettingsTarget(previous, managedPauseHost)).toBeUndefined();
  expect(previous).toContain(publishedPausePresetsSchema);
  expect(previous).toContain(publishedRetentionSchema);
  const edited = previous.replace("The account page and pause command admission", "For 'renewal.subscriptionCare.retention': local policy");
  expect(edited).not.toBe(previous);
  for (const host of [previous, edited]) {
    const expected = host.replace(publishedPausePresetsSchema, managedPausePresetsSchema)
      .replace(publishedRetentionSchema, managedRetentionSchema);
    for (const endings of ["LF", "CRLF"] as const) {
      const target = managedPauseSettingsTarget(pauseTestLineEndings(host, endings), managedPauseHost);
      expect.soft(target).toBe(pauseTestLineEndings(expected, endings));
      expect.soft(managedPauseSettingsTarget(pauseTestLineEndings(expected, endings), managedPauseHost)).toBeUndefined();
    }
  }
});

it("leaves missing entries and the current pause settings alone", () => {
  const previous = predecessorPauseSettings("1.5.1");
  const missing = (input: string) => input.replace("'renewal.subscriptionCare.retention':", "'renewal.subscriptionCare.other':");
  expect(managedPauseSettingsTarget(missing(previous), pauseSettings)).toBeUndefined();
  expect(managedPauseSettingsTarget(previous, missing(pauseSettings))).toBeUndefined();
  expect(managedPauseSettingsTarget(pauseSettings, pauseSettings)).toBeUndefined();
});

it.each(["LF", "CRLF"] as const)("leaves a customized pause schema alone with %s line endings", lineEnding => {
  const previous = predecessorPauseSettings("1.5.1");
  const customized = previous.replace("z.enum(['2_weeks', '1_month', 'indefinite'])).min(1).max(3)",
    "z.enum(['2_weeks', '1_month', 'indefinite'])).min(1).max(2)");
  expect(customized).not.toBe(previous);
  expect(managedPauseSettingsTarget(lineEnding === "CRLF" ? customized.replaceAll("\n", "\r\n") : customized, pauseSettings))
    .toBeUndefined();
});

it("leaves whitespace and mixed line-ending customizations in the retention schema alone", () => {
  const previous = predecessorPauseSettings("1.5.1");
  const line = "          pausePreset: z.enum(['2_weeks', '1_month', 'indefinite']).optional(),\n";
  expect(previous).toContain(line);
  expect(managedPauseSettingsTarget(previous.replace(line, " " + line), pauseSettings)).toBeUndefined();
  expect(managedPauseSettingsTarget(previous.replace(line, line.replace("\n", "\r\n")), pauseSettings)).toBeUndefined();
});

it("reconciles managed pause descriptors and preserves local settings composition", () => {
  const { directory } = fixture();
  const previous = predecessorPauseSettings("1.5.1");
  const target = managedPauseSettingsTarget(previous, pauseSettings)!;
  const local = Buffer.from(previous.replace(pauseSelector, localPauseSelector));
  expect(mergeStarterCareFile(directory, Buffer.from(previous), local, Buffer.from(target)).toString("utf8"))
    .toBe(target.replace(pauseSelector, localPauseSelector));
  expect(managedPauseSettingsTarget(local.toString("utf8"), pauseSettings)).toBeUndefined();
});

it.each([false, true])("upgrades the managed-only pause descriptor to native account support, customized=%s", customized => {
  const { directory } = fixture();
  const nativeDescription = "The native save-offer acceptor retains its three supported presets.";
  const managedDescription = "The native account displays its supported subset.";
  expect(pauseSettings).toContain(nativeDescription);
  const previous = pauseSettings.replace(nativeDescription, managedDescription);
  const selector = "config.renewal?.subscriptionCare?.pausePresets";
  const local = customized ? previous.replace(selector, "localPausePresets(config)") : previous;
  const target = managedPauseSettingsTarget(previous, pauseSettings);
  expect(target).toBeDefined();
  const result = mergeStarterCareFile(directory, Buffer.from(previous), Buffer.from(local), Buffer.from(target!)).toString("utf8");
  expect(result).toBe(local.replace(managedDescription, nativeDescription));
  expect(managedPauseSettingsTarget(result, pauseSettings)).toBeUndefined();
  expect(managedPauseSettingsTarget(previous.replaceAll("\n", "\r\n"), pauseSettings)).toBe(target!.replaceAll("\n", "\r\n"));
});

it("uses pinned 1.6.0 native pause schemas when candidate is omitted", () => {
  expect(managedPauseSettingsTarget(publishedPauseHost)).toBe(nativePauseHost);
  expect(managedPauseSettingsTarget(managedPauseHost)).toBe(nativePauseHost);
  expect(managedPauseSettingsTarget(nativePauseHost)).toBeUndefined();
  expect(managedPauseSettingsTarget(pauseTestLineEndings(publishedPauseHost, "CRLF"))).toBe(pauseTestLineEndings(nativePauseHost, "CRLF"));
});

it("adds just the optional US test retry setting to pristine and customized starter hosts", () => {
  const candidate = readFileSync(resolve("examples/neutral-store", starterSettingsHost), "utf8");
  const entry = targetRenewalEnablementEntry(candidate, "renewal.usSaleRetry", "usSaleRetry")!;
  expect(entry).toContain("usSaleRetry");
  const prior = candidate.replace(entry, "");
  expect(reconcileRenewalEnablement(prior, entry)).toBe(candidate);
  const local = prior + "// keep local rules\n";
  const updated = reconcileRenewalEnablement(local, entry);
  expect(updated.replace(entry, "")).toBe(local);
  expect(reconcileRenewalEnablement(updated, entry)).toBe(updated);
  expect(() => targetRenewalEnablementEntry(prior, "renewal.usSaleRetry", "usSaleRetry")).toThrow("does not register it");
});
