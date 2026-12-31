import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { SYSTEM_GIT } from "./packages/system-git.ts";
import { assertSimulatedUpgradePage, documentedAdapters } from "./packages/release-docs-pass.ts";
import { addReleaseSection } from "./packages/release-bump.ts";
import { coreGatesWithUpgradeBudget } from "./packages/upgrade-budget-fixture.ts";
import { allowedPaymentAdapterWords, allowedFulfillmentAdapterWords, documentedAdapterPairs, reviewedPinnedIntroductions, neutralityIncreases, scanInventory, scanSnapshots, seededIntroductions, storeTermCounts, unreviewedPinnedIntroductionIncreases, validateBaseline, validateReviewedPinnedIntroductions, treeBytes } from "./public-ci-neutrality.mjs";

vi.mock("node:child_process", async importOriginal => {
  const original = await importOriginal<typeof import("node:child_process")>();
  return { ...original, execFileSync: vi.fn(original.execFileSync) };
});

const sourceRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const baselinePath = "config/openlup-neutrality-baseline.json";
const scannerPaths = [
  "packages/core/scripts/neutrality-source-scanner.ts",
  "packages/core/scripts/neutrality-shell-fold.ts",
  "packages/core/scripts/neutrality-tree-counts.ts",
  "packages/ui/smoke/neutrality.ts",
];
const sourcePaths = ["scripts/public-ci-neutrality.mjs", "scripts/oss-strict-json.mts", ...scannerPaths];
const scratch = join(sourceRoot, ".context/scratch/neutrality-cli-tests");
const fixtures: string[] = [];
const hash = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
// Runtime construction prevents the test source itself adding matcher debt.
const debt = String.fromCharCode(118, 101, 108, 105, 112, 101, 116);
// The two counted store terms, built the same way.
const storeWord = String.fromCharCode(112, 101, 116), donorWord = String.fromCharCode(100, 111, 110, 111, 114);
const fixtureEnvironment = { ...Reflect.get(process, "env") } as NodeJS.ProcessEnv;
delete fixtureEnvironment.OPENLUP_NEUTRALITY_CACHE_DIR;
for (const name of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_PREFIX", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY", "GIT_CONFIG", "GIT_CONFIG_COUNT"]) delete fixtureEnvironment[name];

function put(root: string, path: string, bytes: string | Buffer) {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), bytes);
}
function git(root: string, args: string[]) {
  return execFileSync("git", args, { cwd: root, env: fixtureEnvironment, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] }).trim();
}
function commit(root: string) {
  git(root, ["add", "--all"]);
  git(root, ["-c", "user.name=Neutrality fixture", "-c", "user.email=fixture@example.invalid", "commit", "-m", "Synthetic test state"]);
  return git(root, ["rev-parse", "HEAD"]);
}
function cli(root: string, base: string, ...options: string[]) {
  const result = spawnSync(process.execPath, ["scripts/public-ci-neutrality.mjs", "--base-commit", base, ...options], { cwd: root, env: fixtureEnvironment, encoding: "utf8", timeout: 20_000 });
  expect(result.error).toBeUndefined();
  return { status: result.status, output: result.stdout + result.stderr };
}
function cliWithEnv(root: string, base: string, extraEnv: Record<string, string>, ...options: string[]) {
  const result = spawnSync(process.execPath, ["scripts/public-ci-neutrality.mjs", "--base-commit", base, ...options], {
    cwd: root,
    env: { ...fixtureEnvironment, ...extraEnv },
    encoding: "utf8",
    timeout: 20_000,
  });
  expect(result.error).toBeUndefined();
  return { status: result.status, output: result.stdout + result.stderr };
}
function baseline(root: string) {
  return JSON.parse(readFileSync(join(root, baselinePath), "utf8"));
}
function fixture(files: Record<string, string | Buffer> = {}) {
  mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(join(scratch, "repo-"));
  fixtures.push(root);
  git(root, ["init", "--initial-branch=main"]);
  mkdirSync(join(root, "config"));
  put(root, "package.json", '{"type":"module"}\n');
  for (const path of sourcePaths) put(root, path, readFileSync(join(sourceRoot, path)));
  for (const [path, content] of Object.entries(files)) put(root, path, content);
  const base = commit(root);
  return { root, base };
}
let installedSeed: { root: string; base: string } | undefined;
function installed(files: Record<string, string | Buffer> = {}) {
  const empty = Object.keys(files).length === 0;
  if (empty && installedSeed) {
    const root = mkdtempSync(join(scratch, "repo-"));
    fixtures.push(root);
    cpSync(installedSeed.root, root, { recursive: true });
    return { root, base: installedSeed.base };
  }
  const { root, base } = fixture(files);
  const bootstrap = cli(root, base, "--write-baseline");
  expect(bootstrap.status, bootstrap.output).toBe(0);
  const installedBase = commit(root);
  expect(cli(root, installedBase).status).toBe(0);
  if (empty) {
    // Reuse only verified setup bytes; each case owns a full copy, including .git.
    installedSeed = { root: mkdtempSync(join(scratch, "seed-")), base: installedBase };
    cpSync(root, installedSeed.root, { recursive: true });
  }
  return { root, base: installedBase };
}
afterEach(() => { for (const root of fixtures.splice(0)) rmSync(root, { recursive: true, force: true }); });
afterAll(() => {
  if (installedSeed) rmSync(installedSeed.root, { recursive: true, force: true });
});

function validBaseline() {
  return { schemaVersion: 2, sourceCommit: "a".repeat(40), scannerPins: Object.fromEntries(scannerPaths.map((path) => [path, "c".repeat(40)])), counts: { ["b".repeat(64)]: { brand: 1 } } };
}

it("refuses an escaped duplicate JSON key in a neutrality registration carrier", () => {
  const file = "config/openlup-publication-catalog.json";
  const source = String.raw`{"\u0070ublicPaths": false, "publicPaths": []}`;
  expect(() => allowedPaymentAdapterWords(file, source)).toThrow(
    `${file}: duplicate JSON key "publicPaths" at $["publicPaths"]`,
  );
});

const registryPath = "config/reviewed-platform-forwards.json";
const operationsSql = "packages/platform/sql/20260814010000_platform_control_plane.sql";
const paymentAttemptSql = "db/platform/migrations/20261114100000_payment_provider_attempt_store.sql";
const paymentAttemptMirror = "packages/platform/sql/20261114100000_payment_provider_attempt_store.sql";
const providerProfilePaths = ["db/platform/migrations/20261121090000_payment_provider_profiles.sql", "packages/platform/sql/20261121090000_payment_provider_profiles.sql"];
const paymentAttemptFixture = "tests/postgres/fixtures/paymentProvider/durability.sql";
const refundRail = "supabase/migrations/20261024185000_provider_refund_evidence.sql";
const refundFixture = `scripts/fixtures/reviewed-m10/${refundRail}`;
function managedPinnedSources() {
  const registryBytes = readFileSync(join(sourceRoot, registryPath));
  const pins = JSON.parse(registryBytes.toString()).batchedForwards as { path: string }[];
  const sources = new Map<string, Buffer>([[registryPath, registryBytes]]);
  for (const pin of pins.filter(pin => pin.path.startsWith("supabase/"))) {
    const path = `scripts/fixtures/reviewed-m10/${pin.path}`;
    const bytes = readFileSync(join(sourceRoot, path));
    sources.set(path, bytes); sources.set(pin.path, bytes);
  }
  return sources;
}
describe("tree-wide neutrality ratchet", () => {
  it("binds the M10 managed debt to exact measured fixture/rail counts and refuses noun-count drift", () => {
    const approved = JSON.parse(readFileSync(join(sourceRoot, baselinePath), "utf8")).counts;
    const sources = managedPinnedSources();
    const measured = scanSnapshots(sources);
    expect(Object.keys(measured.rows)).toHaveLength(13);
    for (const [path] of sources) {
      if (path.startsWith("supabase/") && !existsSync(join(sourceRoot, path))) expect(approved[hash(path)]).toBeUndefined();
      else expect(approved[hash(path)]).toEqual(measured.rows[hash(path)]);
    }
    const introductions = neutralityIncreases({}, measured.rows);
    expect(introductions).toHaveLength(15); // 13 paths; two dunning copies each have two categories.
    expect(unreviewedPinnedIntroductionIncreases(introductions, sources)).toEqual([]);
    const path = refundFixture;
    const original = sources.get(path)!;
    const noun = String.fromCharCode(115, 116, 114, 105, 112, 101);
    sources.set(path, Buffer.concat([original, Buffer.from(`\n-- ${noun}\n`)]));
    const drift = scanSnapshots(sources);
    expect(neutralityIncreases(measured.rows, drift.rows)).toEqual([
      { path: hash(path), category: "ui-13", before: 7, after: 8 },
    ]);
    expect(unreviewedPinnedIntroductionIncreases(neutralityIncreases({}, drift.rows), sources)).toEqual([
      { path: hash(path), category: "ui-13", before: 0, after: 8 },
    ]);
  });

  it("requires every present C94 baseline key to contain exactly its pinned category counts", () => {
    const measured = scanSnapshots(managedPinnedSources());
    for (const [path, counts] of Object.entries(measured.rows)) {
      const candidate = { ...validBaseline(), counts: { [path]: counts } };
      expect(() => validateBaseline(candidate)).not.toThrow();
      for (const [category, count] of Object.entries(counts)) {
        for (const wrong of [count - 1, count + 1]) {
          expect(() => validateBaseline({ ...candidate, counts: { [path]: { ...counts, [category]: wrong } } })).toThrow(/pinned introduction baseline count mismatch/);
        }
        const missing = { ...counts };
        delete missing[category];
        expect(() => validateBaseline({ ...candidate, counts: { [path]: missing } })).toThrow(/pinned introduction baseline count mismatch/);
      }
      expect(() => validateBaseline({ ...candidate, counts: { [path]: { ...counts, brand: 1 } } })).toThrow(/pinned introduction baseline count mismatch/);
    }
  });

  it.each(["changed byte", "missing file", "different before", "different count", "above pin", "other category", "other path", "same digest at other path"])("refuses a C94 introduction with %s", plant => {
    const bytes = readFileSync(join(sourceRoot, refundFixture));
    const sources = new Map([[refundFixture, bytes]]);
    const row = { path: hash(refundFixture), category: "ui-13", before: 0, after: 7 };
    expect(unreviewedPinnedIntroductionIncreases([row], sources)).toEqual([]);
    if (plant === "changed byte") sources.set(refundFixture, Buffer.concat([bytes, Buffer.from("\n")]));
    if (plant === "missing file") sources.delete(refundFixture);
    if (plant === "different before") row.before = 1;
    if (plant === "different count") row.after = 6;
    if (plant === "above pin") row.after = 8;
    if (plant === "other category") row.category = "ui-14";
    if (plant === "other path" || plant === "same digest at other path") {
      const otherPath = refundFixture.replace("185000", "185001");
      row.path = hash(otherPath);
      if (plant === "same digest at other path") sources.set(otherPath, bytes);
    }
    expect(unreviewedPinnedIntroductionIncreases([row], sources)).toEqual([row]);
  });

  it.each([
    "db/platform/migrations/20261024185000_provider_refund_evidence.sql",
    "packages/platform/sql/20261024185000_provider_refund_evidence.sql",
    "db/platform/migrations/20261114100001_payment_provider_attempt_store.sql",
    "db/platform/migrations/20261114110000_payment_method_refs.sql",
    "packages/platform/sql/20261114110000_payment_method_refs.sql",
    "db/platform/migrations/20261121090001_payment_provider_profiles.sql",
    "packages/platform/sql/20261121090001_payment_provider_profiles.sql",
    "packages/platform/sql/20261114120001_payment_reconciliation_refund_evidence.sql",
    "scripts/fixtures/reviewed-m10/db/platform/migrations/example.sql",
    "tests/postgres/fixtures/paymentProvider/another.sql",
    "tests/postgres/paymentProviderStore.test.ts",
    "supabase/migrations/example.ts", "scripts/example.ts", "package.json", "docs/example.md",
    "config/another-registry.json", "supabase/migrations/../example.sql",
  ])("refuses adding a C94 entry outside the exact reviewed path classes: %s", path => {
    expect(() => validateReviewedPinnedIntroductions([[path, "a".repeat(64), [["ui-13", 0, 7]]]])).toThrow(/unsupported .*path/);
  });

  it.each([
    "20261114100000_payment_provider_attempt_store.sql",
    "20261114120000_payment_reconciliation_refund_evidence.sql",
  ])("admits the N6 native and package path class for %s without granting an unpinned introduction", name => {
    for (const prefix of ["db/platform/migrations/", "packages/platform/sql/"]) {
      const path = `${prefix}${name}`;
      expect(() => validateReviewedPinnedIntroductions([[path, "a".repeat(64), [["ui-13", 0, 4]]]])).not.toThrow();
      if (path === paymentAttemptSql || path === paymentAttemptMirror) continue;
      const row = { path: hash(path), category: "ui-13", before: 0, after: 4 };
      expect(unreviewedPinnedIntroductionIncreases([row], new Map([[path, Buffer.from("unreviewed")]]))).toEqual([row]);
    }
  });

  it("pins the R1 slot, mirror and witness to unchanged bytes, measured tuples and exact baseline keys", () => {
    const approved = JSON.parse(readFileSync(join(sourceRoot, baselinePath), "utf8")).counts;
    const paths = [paymentAttemptSql, paymentAttemptMirror, paymentAttemptFixture];
    const sources = new Map(paths.map(path => [path, readFileSync(join(sourceRoot, path))]));
    expect(sources.get(paymentAttemptSql)).toEqual(sources.get(paymentAttemptMirror));
    const measured = scanSnapshots(sources);
    expect(measured.rows).toEqual(Object.fromEntries(paths.map(path => [hash(path), path === paymentAttemptFixture
      ? { "ui-13": 6, "ui-14": 5 } : { "ui-13": 4, "ui-14": 3 }])));
    const introductions = neutralityIncreases({}, measured.rows);
    expect(introductions).toHaveLength(6);
    expect(unreviewedPinnedIntroductionIncreases(introductions, sources)).toEqual([]);
    for (const path of paths) {
      const counts = measured.rows[hash(path)];
      expect(() => validateReviewedPinnedIntroductions([[path, hash(sources.get(path)!), Object.entries(counts).map(([category, count]) => [category, 0, count])]])).not.toThrow();
      expect(approved[hash(path)]).toEqual(counts);
      const candidate = { ...validBaseline(), counts: { [hash(path)]: counts } };
      expect(() => validateBaseline(candidate)).not.toThrow();
      for (const [category, count] of Object.entries(counts)) {
        for (const wrong of [count - 1, count + 1]) {
          expect(() => validateBaseline({ ...candidate, counts: { [hash(path)]: { ...counts, [category]: wrong } } })).toThrow(/pinned introduction baseline count mismatch/);
        }
        const missing = { ...counts };
        delete missing[category];
        expect(() => validateBaseline({ ...candidate, counts: { [hash(path)]: missing } })).toThrow(/pinned introduction baseline count mismatch/);
      }
      const changed = new Map(sources);
      changed.set(path, Buffer.concat([sources.get(path)!, Buffer.from("\n")]));
      expect(scanSnapshots(changed).rows).toEqual(measured.rows);
      expect(unreviewedPinnedIntroductionIncreases(introductions, changed)).toEqual(introductions.filter(row => row.path === hash(path)));
    }
    const otherPath = paymentAttemptFixture.replace("durability.sql", "another.sql");
    const copied = new Map([[otherPath, sources.get(paymentAttemptFixture)!]]);
    const copiedRows = neutralityIncreases({}, scanSnapshots(copied).rows);
    expect(copiedRows).toHaveLength(2);
    expect(unreviewedPinnedIntroductionIncreases(copiedRows, copied)).toEqual(copiedRows);
  });

  it("binds the operations compatibility carrier to unchanged canonical bytes, one exact count and its baseline key", () => {
    const bytes = readFileSync(join(sourceRoot, operationsSql));
    expect(bytes).toEqual(readFileSync(join(sourceRoot, "db/platform/migrations/20260814010000_platform_control_plane.sql")));
    expect(hash(bytes)).toBe("b0c8ef6424ebc6f1a84cb132c37908f4831fa40484a729c3713cfb35936559c9");
    const sources = new Map([[operationsSql, bytes]]);
    const measured = scanSnapshots(sources);
    expect(measured.rows).toEqual({ [hash(operationsSql)]: { "ui-12": 1 } });
    expect(JSON.parse(readFileSync(join(sourceRoot, baselinePath), "utf8")).counts[hash(operationsSql)]).toEqual({ "ui-12": 1 });
    expect(() => validateReviewedPinnedIntroductions(reviewedPinnedIntroductions)).not.toThrow();
    const row = { path: hash(operationsSql), category: "ui-12", before: 0, after: 1 };
    expect(unreviewedPinnedIntroductionIncreases([row], sources)).toEqual([]);
    const otherPath = operationsSql.replace("010000", "010001");
    const plants = [
      { row, sources: new Map([[operationsSql, Buffer.concat([bytes, Buffer.from("\n")])]]) },
      { row, sources: new Map<string, Buffer>() },
      { row: { ...row, before: 1 }, sources },
      { row: { ...row, after: 0 }, sources },
      { row: { ...row, after: 2 }, sources },
      { row: { ...row, category: "ui-13" }, sources },
      { row: { ...row, path: hash(otherPath) }, sources: new Map([[otherPath, bytes]]) },
    ];
    for (const plant of plants) expect(unreviewedPinnedIntroductionIncreases([plant.row], plant.sources)).toEqual([plant.row]);
    for (const counts of [{ "ui-12": 0 }, { "ui-12": 2 }, {}, { "ui-12": 1, brand: 1 }]) {
      expect(() => validateBaseline({ ...validBaseline(), counts: { [hash(operationsSql)]: counts } })).toThrow(/pinned introduction baseline count mismatch/);
    }
  });

  it("admits only the exact operations SQL introduction and retains missing-key, digest and unrelated-vocabulary refusals", () => {
    const { root, base } = installed();
    const bytes = readFileSync(join(sourceRoot, operationsSql));
    const approved = baseline(root);
    put(root, operationsSql, bytes);
    let result = cli(root, base);
    expect(result.status, result.output).toBe(1);
    expect(result.output).toContain(`"${operationsSql}": ui-12 increased 0 -> 1`);
    approved.counts[hash(operationsSql)] = { "ui-12": 1 };
    put(root, baselinePath, JSON.stringify(approved));
    result = cli(root, base);
    expect(result.status, result.output).toBe(0);
    put(root, operationsSql, Buffer.concat([bytes, Buffer.from("\n")]));
    result = cli(root, base);
    expect(result.status, result.output).toBe(1);
    expect(result.output).toContain(`"${operationsSql}": ui-12 increased 0 -> 1`);
    put(root, operationsSql, bytes);
    put(root, "src/unrelated.ts", `export const label = "${debt}";\n`);
    result = cli(root, base);
    expect(result.status, result.output).toBe(1);
    expect(result.output).toContain('"src/unrelated.ts": brand increased 0 -> 1');
  }, 30_000);

  it("pins the exact registry COMMENT independently of unrelated registry edits", () => {
    const bytes = readFileSync(join(sourceRoot, registryPath));
    const registry = JSON.parse(bytes.toString());
    const pin = registry.batchedForwards.find(pin => pin.path.endsWith("20261024185100_m07_refund_parity.sql"));
    const statement = pin.statements.find(statement => statement.sql?.startsWith("COMMENT ON FUNCTION"));
    const row = { path: hash(registryPath), category: "ui-13", before: 0, after: 1 };
    const check = () => unreviewedPinnedIntroductionIncreases([row], new Map([[registryPath, Buffer.from(JSON.stringify(registry))]]));
    registry.unrelated = "neutral later control entry";
    expect(check()).toEqual([]);
    const comment = statement.sql;
    statement.sql += " ";
    expect(check()).toEqual([row]);
    statement.sql = comment;
    pin.statements.push({ ...statement });
    expect(check()).toEqual([row]);
    expect(unreviewedPinnedIntroductionIncreases([row], new Map([[registryPath, Buffer.from("invalid JSON")]]))).toEqual([row]);
  });

  it("admits C94 counts and regeneration on the introduction base and a later base with landed rails, retaining unrelated failures", () => {
    const { root, base } = installed();
    const sources = managedPinnedSources();
    const approved = baseline(root);
    const measured = scanSnapshots(sources);
    expect(Object.keys(measured.rows)).toHaveLength(13);
    const existing = new Map([...sources].filter(([path]) => !path.startsWith("supabase/")));
    approved.counts = { ...approved.counts, ...scanSnapshots(existing).rows };
    put(root, baselinePath, JSON.stringify(approved));
    for (const [path, bytes] of sources) if (!path.startsWith("supabase/")) put(root, path, bytes);
    let result = cli(root, base);
    expect(result.status, result.output).toBe(0);
    result = cli(root, base, "--write-baseline");
    expect(result.status, result.output).toBe(0);
    // Regeneration measures existing paths only; the original base now carries
    // fixture counts, while its next candidate introduces the exact rail copies.
    const laterBase = commit(root);
    // A landing key without its candidate file cannot consume the allowance.
    const landingBaseline = { ...baseline(root), counts: { ...baseline(root).counts, ...measured.rows } };
    put(root, baselinePath, JSON.stringify(landingBaseline));
    result = cli(root, laterBase);
    expect(result.status, result.output).toBe(1);
    expect(result.output).toContain(`"${hash(refundRail)}": ui-13 increased 0 -> 7`);
    for (const [path, bytes] of sources) if (path.startsWith("supabase/")) put(root, path, bytes);
    // A present rail must carry its exact baseline key.
    const missingLandingKey = { ...landingBaseline.counts };
    delete missingLandingKey[hash(refundRail)];
    put(root, baselinePath, JSON.stringify({ ...landingBaseline, counts: missingLandingKey }));
    result = cli(root, laterBase);
    expect(result.status, result.output).toBe(1);
    expect(result.output).toContain(`"${refundRail}": ui-13 increased 0 -> 7`);
    // Both higher and lower counts refuse despite the exact pinned file.
    for (const count of [6, 8]) {
      put(root, baselinePath, JSON.stringify({ ...landingBaseline, counts: { ...landingBaseline.counts, [hash(refundRail)]: { "ui-13": count } } }));
      result = cli(root, laterBase);
      expect(result.status, result.output).toBe(1);
      expect(result.output).toContain(`pinned introduction baseline count mismatch: "${refundRail}"`);
    }
    put(root, baselinePath, JSON.stringify(landingBaseline));
    result = cli(root, laterBase);
    expect(result.status, result.output).toBe(0);
    result = cli(root, laterBase, "--write-baseline");
    expect(result.status, result.output).toBe(0);
    for (const [path, counts] of Object.entries(measured.rows)) expect(baseline(root).counts[path]).toEqual(counts);
    put(root, refundRail, Buffer.concat([sources.get(refundRail)!, Buffer.from("\n")]));
    result = cli(root, laterBase);
    expect(result.status, result.output).toBe(1);
    expect(result.output).toContain(`"${refundRail}": ui-13 increased 0 -> 7`);
    put(root, refundRail, sources.get(refundRail)!);
    const otherRail = refundRail.replace("185000", "185001");
    put(root, otherRail, sources.get(refundRail)!);
    put(root, baselinePath, JSON.stringify({ ...landingBaseline, counts: { ...landingBaseline.counts, [hash(otherRail)]: { "ui-13": 7 } } }));
    result = cli(root, laterBase);
    expect(result.status, result.output).toBe(1);
    expect(result.output).toContain(`"${otherRail}": ui-13 increased 0 -> 7`);
    rmSync(join(root, otherRail));
    put(root, baselinePath, JSON.stringify(landingBaseline));
    put(root, "src/unrelated.ts", `export const label = "${debt}";\n`);
    result = cli(root, base);
    expect(result.status, result.output).toBe(1);
    expect(result.output).toContain('"src/unrelated.ts": brand increased 0 -> 1');
    result = cli(root, base, "--write-baseline");
    expect(result.status, result.output).toBe(1);
    expect(result.output).toContain("baseline regeneration would increase accepted debt");
  }, 70_000);

  it("subtracts only the fulfillment vendor category at its exact paths and complete carrier tokens", () => {
    const { root, base } = installed();
    const vendor = ["omni", "pack"].join("");
    const before = readFileSync(join(root, baselinePath), "utf8");
    const paths = [`packages/platform/src/fulfillment/${vendor}/client.ts`, `packages/platform/test/fulfillment/${vendor}/wire.test.ts`,
      `packages/platform/api/fulfillment-${vendor}.api.md`, "docs/platform/plans/oss-a3-fulfillment-adapter.md"];
    for (const path of paths) put(root, path, `${vendor} ${vendor.toUpperCase()}\n`);
    const carriers = ["packages/platform/package.json", "packages/platform/release-gates.json", "packages/platform/test/packageBoundary.test.ts",
      "packages/platform/README.md", "config/openlup-publication-catalog.json", "docs/platform/ARCHITECTURE_AND_EXTENSIONS.md",
      "docs/platform/CANONICAL_CONTRACTS.md", "scripts/packages/platform-cold-consumer.ts", "scripts/packages/platform-cold-consumer.test.ts",
      "packages/platform/changes/a-three.md", "packages/platform/AGENTS.md"];
    for (const path of carriers) put(root, path, `fulfillment/${vendor}\n`);
    for (const path of [carriers[1], carriers[4]]) put(root, path, `fulfillment/${vendor} fulfillment-${vendor}.api.md\n`);
    expect(cli(root, base).status).toBe(0);
    expect(readFileSync(join(root, baselinePath), "utf8")).toBe(before);
  }, 30_000);

  it("refuses fulfillment outside-path, bare-prose, casing and lookalike plants while retaining other categories", () => {
    const vendor = ["omni", "pack"].join("");
    const plants: Array<[string, string, string]> = [
      ["src/example.ts", vendor, "ui-15"],
      [`packages/core/src/fulfillment/${vendor}/x.ts`, vendor, "ui-15"],
      [`docs/packages/platform/src/fulfillment/${vendor}/x.ts`, vendor, "ui-15"],
      [`packages/platform/lib/fulfillment/${vendor}/x.ts`, vendor, "ui-15"],
      ["docs/platform/plans/other.md", vendor, "ui-15"],
      ["packages/platform/api/other.api.md", vendor, "ui-15"],
      ["packages/platform/changes/a-three.txt", `fulfillment/${vendor}`, "ui-15"],
      ["packages/platform/README.md", `x-fulfillment/${vendor}`, "ui-15"],
      ["packages/platform/README.md", `bare ${vendor}`, "ui-15"],
      ["packages/platform/README.md", `fulfillment/${vendor}-x`, "ui-15"],
      ["packages/platform/README.md", `fulfillment/${vendor.toUpperCase()}`, "ui-15"],
      ["packages/platform/README.md", `fulfillment-${vendor}.api.md`, "ui-15"],
      [`packages/platform/src/fulfillment/${vendor}-x/client.ts`, vendor, "ui-15"],
      [`packages/platform/src/fulfillment/${vendor.toUpperCase()}/client.ts`, vendor, "ui-15"],
      ["packages/platform/changes/nested/a-three.md", `fulfillment/${vendor}`, "ui-15"],
      [`packages/platform/src/fulfillment/${vendor}/client.ts`, `${vendor} ${["str", "ipe"].join("")}`, "ui-13"],
      [`packages/platform/test/fulfillment/${vendor}/wire.test.ts`, `${vendor} ${String.fromCharCode(80, 76, 78)}`, "ui-5"],
    ];
    const cliPlants = [...plants];
    // Keep the real CLI plants above; exercise the larger matcher matrix at its
    // exported pure boundary to avoid one Git/scanner subprocess per permutation.
    const ownPaths = [`packages/platform/src/fulfillment/${vendor}/client.ts`,
      `packages/platform/test/fulfillment/${vendor}/wire.test.ts`];
    const exactPaths = [`packages/platform/api/fulfillment-${vendor}.api.md`,
      "docs/platform/plans/oss-a3-fulfillment-adapter.md"];
    for (const path of [...ownPaths, ...exactPaths, "packages/platform/changes/a-three.md"]) {
      const contents = path.includes("/changes/") ? `fulfillment/${vendor}` : vendor;
      for (const outside of [`x/${path}`, `x\n${path}`, `${path}x`, `${path}\nx`, path.toUpperCase(),
        ...path.split("/").slice(0, -1).flatMap((_segment, index) =>
          ["other", "other/nested"].map(segment => path.split("/").map((part, offset) => offset === index ? segment : part).join("/"))),
        path.replace(/\.md$/, ".txt"), path.replace(/\.api\.md$/, ".api.txt")]) {
        // Own directories intentionally allow arbitrary descendants.
        if (ownPaths.includes(path) && [`${path}x`, `${path}\nx`].includes(outside)) continue;
        if (outside !== path) plants.push([outside, contents, "ui-15"]);
      }
    }
    for (const path of exactPaths) {
      const parts = path.split("/");
      for (let index = 1; index < parts.length; index++) {
        plants.push([`${parts.slice(0, index).join("/")}/other.md`, vendor, "ui-15"],
          [`other/${parts.slice(index).join("/")}`, vendor, "ui-15"]);
      }
      for (let index = 0; index < path.length; index++) {
        if ("/.-".includes(path[index])) {
          plants.push([path.slice(0, index), vendor, "ui-15"],
            [path.slice(index + 1), vendor, "ui-15"]);
        }
      }
    }
    plants.push(["docs/platform/plans/oss-a3-other.md", vendor, "ui-15"],
      [`packages/platform/api/other-fulfillment-${vendor}.api.md`, vendor, "ui-15"],
      ["packages/platform/changes/a-three.mdx", `fulfillment/${vendor}`, "ui-15"]);
    const carriers = ["packages/platform/package.json", "packages/platform/release-gates.json", "packages/platform/test/packageBoundary.test.ts",
      "packages/platform/README.md", "config/openlup-publication-catalog.json", "docs/platform/ARCHITECTURE_AND_EXTENSIONS.md",
      "docs/platform/CANONICAL_CONTRACTS.md", "scripts/packages/platform-cold-consumer.ts", "scripts/packages/platform-cold-consumer.test.ts",
      "packages/platform/AGENTS.md"];
    for (const path of carriers) {
      for (const outside of [`x/${path}`, `${path}x`, `${path}/extra`, `x\n${path}`, `${path}\nx`, path.toUpperCase()]) {
        plants.push([outside, `fulfillment/${vendor}`, "ui-15"]);
      }
      for (const contents of [`Xfulfillment/${vendor}`, `-fulfillment/${vendor}`, `fulfillment/${vendor}X`,
        `fulfillment/${vendor}-`, `FULFILLMENT/${vendor}`, `fulfillment/${vendor.toUpperCase()}`,
        `other/${vendor}`, `other/nested/${vendor}`, "fulfillment/other"]) {
        plants.push([path, contents, "ui-15"]);
      }
    }
    for (const path of ["packages/platform/release-gates.json", "config/openlup-publication-catalog.json"]) {
      const report = `fulfillment-${vendor}.api.md`;
      for (const contents of [
        ...["X", "-", "."].map(prefix => `${prefix}${report}`),
        ...["X", ".", "/", "-"].map(suffix => `${report}${suffix}`),
        report.toUpperCase(), `FULFILLMENT-${vendor}.api.md`, `fulfillment-${vendor.toUpperCase()}.api.md`,
        `fulfillment-${vendor}.API.md`, `fulfillment-${vendor}.api.MD`,
        `fulfillment-${vendor}.api.txt`, `fulfillment-${vendor}.other.md`, `other-${vendor}.api.md`,
        `fulfillment-other-${vendor}.api.md`, `fulfillment-${vendor}-other.api.md`,
        `fulfillment-${vendor}/nested.api.md`, `fulfillment-${vendor}Xapi.md`, `fulfillment-${vendor}.apiXmd`,
      ]) plants.push([path, contents, "ui-15"]);
    }
    for (const [path, contents, category] of plants) {
      if (category === "ui-15") expect(allowedFulfillmentAdapterWords(path, contents), JSON.stringify([path, contents])).toBe(0);
    }
    const { root, base } = installed();
    for (const [path, contents, category] of cliPlants) {
      put(root, path, contents);
      const result = cli(root, base);
      expect(result.status, result.output).toBe(1); expect(result.output).toContain(`${category} increased`);
      rmSync(join(root, path));
    }
  }, 65_000);

  it("admits the current roadmap provider matrix without changing the baseline", () => {
    const { root, base } = installed();
    const before = readFileSync(join(root, baselinePath));
    put(root, "ROADMAP.md", readFileSync(join(sourceRoot, "ROADMAP.md")));
    const result = cli(root, base);
    expect(result.status, result.output).toBe(0);
    expect(readFileSync(join(root, baselinePath))).toEqual(before);
  });

  it.each([
    [["res", "end"].join(""), "ui-12"],
    [["str", "ipe"].join(""), "ui-13"],
    [["tp", "ay"].join(""), "ui-14"],
    [["omni", "pack"].join(""), "ui-15"],
  ])("refuses a third roadmap occurrence of %s", (vendor, category) => {
    const { root, base } = installed();
    const contents = readFileSync(join(sourceRoot, "ROADMAP.md"), "utf8");
    expect([...contents.matchAll(new RegExp(`\\b${vendor}\\b`, "gi"))]).toHaveLength(2);
    put(root, "ROADMAP.md", `${contents}\n${vendor}\n`);
    const result = cli(root, base);
    expect(result.status, result.output).toBe(1);
    expect(result.output).toContain(`"ROADMAP.md": ${category} increased 0 -> 1`);
  });

  it("refuses the roadmap provider terms at other paths", () => {
    const { root, base } = installed();
    const contents = [["res", "end"], ["str", "ipe"], ["tp", "ay"], ["omni", "pack"]]
      .map(parts => parts.join("")).join(" ");
    for (const path of ["README.md", "docs/ROADMAP.md", "roadmap.md", "ROADMAP.md.txt", "src/example.ts"]) {
      put(root, path, contents);
      const result = cli(root, base);
      expect(result.status, result.output).toBe(1);
      for (const category of ["ui-12", "ui-13", "ui-14", "ui-15"]) {
        expect(result.output).toContain(`${JSON.stringify(path)}: ${category} increased 0 -> 1`);
      }
      rmSync(join(root, path));
    }
  }, 30_000);

  it.each([
    [["d", "hl"].join(""), "ui-16"],
    [["faktu", "rownia"].join(""), "ui-17"],
    [String.fromCharCode(80, 76, 78), "ui-5"],
    [debt, "brand"],
  ])("refuses unrelated roadmap vocabulary in %s", (term, category) => {
    const { root, base } = installed();
    const contents = readFileSync(join(sourceRoot, "ROADMAP.md"), "utf8");
    put(root, "ROADMAP.md", `${contents}\n${term}\n`);
    const result = cli(root, base);
    expect(result.status, result.output).toBe(1);
    expect(result.output).toContain(`"ROADMAP.md": ${category} increased 0 -> 1`);
  });

  it("fails closed when the fulfillment allowance exceeds the ui-15 scanner count", () => {
    const vendor = ["omni", "pack"].join("");
    const path = `packages/platform/src/fulfillment/${vendor}/client.ts`;
    const invoke = vi.mocked(execFileSync);
    invoke.mockReturnValueOnce(JSON.stringify({ counts: [{ path, counts: { "ui-15": 1 } }],
      policy: { rules: [{ id: "tree-brand", terms: [debt] }] } }));
    invoke.mockReturnValueOnce(JSON.stringify([]));
    try {
      expect(() => scanSnapshots(new Map([[path, Buffer.from(`${vendor} ${vendor}`)]])))
        .toThrow(`neutrality allowance over-subtracted ui-15 in ${JSON.stringify(path)}: -1`);
    } finally { invoke.mockClear(); }
  });

  it("fails closed when the communications allowance exceeds the ui-12 scanner count", () => {
    const vendor = ["res", "end"].join("");
    const path = `packages/platform/src/communications/${vendor}/index.ts`;
    const invoke = vi.mocked(execFileSync);
    invoke.mockReturnValueOnce(JSON.stringify({ counts: [{ path, counts: { "ui-12": 1 } }],
      policy: { rules: [{ id: "tree-brand", terms: [debt] }] } }));
    invoke.mockReturnValueOnce(JSON.stringify([]));
    try {
      expect(() => scanSnapshots(new Map([[path, Buffer.from(`${vendor} ${vendor}`)]])))
        .toThrow(`neutrality allowance over-subtracted ui-12 in ${JSON.stringify(path)}: -1`);
    } finally { invoke.mockClear(); }
  });

  it.each(["brand", "ui-0", "ui-2"])("fails closed when the adoption allowance exceeds the %s scanner count", category => {
    const path = "README.md";
    const display = debt[0].toUpperCase() + debt.slice(1);
    const contents = `Shaped by real subscription-commerce work at [${display}](https://${debt}.com/)\n`
      + `OpenLup's development is grounded in [${display}](https://${debt}.com/), a D2C\n`;
    const counts = { [category]: 1 };
    const invoke = vi.mocked(execFileSync);
    invoke.mockReturnValueOnce(JSON.stringify({ counts: category === "brand" ? [] : [{ path, counts }],
      policy: { rules: [{ id: "tree-brand", terms: [debt] }] } }));
    invoke.mockReturnValueOnce(JSON.stringify(category === "brand" ? [{ path, counts }] : []));
    try {
      expect(() => scanSnapshots(new Map([[path, Buffer.from(contents)]])))
        .toThrow(`neutrality allowance over-subtracted ${category} in ${JSON.stringify(path)}: ${category === "ui-2" ? -1 : -3}`);
    } finally { invoke.mockClear(); }
  });

  it("admits only the approved adoption prose and screenshot references without raising the baseline", () => {
    const { root, base } = installed();
    const before = readFileSync(join(root, baselinePath), "utf8");
    for (const path of ["README.md", "docs/platform/DOCUMENTATION.md", "config/openlup-publication-catalog.json"]) {
      const lines = readFileSync(join(sourceRoot, path), "utf8").split("\n")
        .filter((line) => line.toLowerCase().includes(debt));
      expect(lines.length).toBeGreaterThan(0);
      put(root, path, `${lines.join("\n")}\n`);
    }
    const image = `docs/platform/assets/${debt}-storefront-en.png`;
    put(root, image, Buffer.from([0, 1, 2, 3]));
    const accepted = cli(root, base);
    expect(accepted.status, accepted.output).toBe(0);
    expect(readFileSync(join(root, baselinePath), "utf8")).toBe(before);
  }, 30_000);

  it("still refuses the approved prose in code or any other documentation path", () => {
    const { root, base } = installed();
    const approved = readFileSync(join(sourceRoot, "README.md"), "utf8").split("\n")
      .find((line) => line.startsWith("Shaped by real subscription-commerce work"))!;
    for (const path of ["src/example.ts", "server/example.ts", "packages/core/src/example.ts", "docs/example.md"]) {
      put(root, path, `${approved}\n`);
      const refused = cli(root, base);
      expect(refused.status, refused.output).toBe(1);
      expect(refused.output).toContain("brand increased");
      rmSync(join(root, path));
    }
  }, 30_000);

  it("refuses changed or duplicated prose and unrelated categories at an approved carrier", () => {
    const { root, base } = installed();
    const approved = readFileSync(join(sourceRoot, "README.md"), "utf8").split("\n")
      .find((line) => line.startsWith("Shaped by real subscription-commerce work"))!;
    for (const contents of [`${approved} changed\n`, `${approved}\n${approved}\n`,
      `${approved}\nconst brand = "${debt}";\n`,
      `${approved}\n${debt.toUpperCase()}_TOKEN\n`,
      `${approved}\n${String.fromCharCode(112, 114, 111, 116, 101, 105, 110, 101)}\n`]) {
      put(root, "README.md", contents);
      const refused = cli(root, base);
      expect(refused.status, refused.output).toBe(1);
    }
    put(root, "README.md", `${approved}\n`);
    expect(cli(root, base).status).toBe(0);
  }, 30_000);

  it("limits communications vocabulary to complete adapter subpaths in approved documentation carriers", () => {
    const { root, base } = installed();
    const vendor = String.fromCharCode(114, 101, 115, 101, 110, 100);
    const carriers = ["packages/core/CHANGELOG.md", "packages/platform/CHANGELOG.md", "packages/platform/changes/a-one.md", "packages/platform/AGENTS.md"];
    for (const path of carriers) put(root, path, `- Add communications/${vendor}.\n`);
    expect(cli(root, base).status).toBe(0);
    for (const wrong of ["packages/outbox/CHANGELOG.md", "packages/core/changes/a-one.md", "packages/platform/changes/nested/a.md", "packages/platform/changes/a.txt"]) {
      put(root, wrong, `- Add communications/${vendor}.\n`);
      const refused = cli(root, base); expect(refused.status, refused.output).toBe(1); rmSync(join(root, wrong));
    }
    for (const path of carriers) {
      put(root, path, `- Bare ${vendor}.\n`); expect(cli(root, base).status).toBe(1);
      put(root, path, `- Add communications/${vendor}.\n`);
    }
  }, 35_000);

  it("does not let another path or category pay for new debt", () => {
    expect(neutralityIncreases({ a: { brand: 3 }, b: { brand: 2 } }, { a: { brand: 2 }, b: { brand: 3 } })).toEqual([{ path: "b", category: "brand", before: 2, after: 3 }]);
    expect(neutralityIncreases({ a: { brand: 3 } }, { a: { brand: 2, "ui-1": 1 } })).toEqual([{ path: "a", category: "ui-1", before: 0, after: 1 }]);
  });
  it("refuses new paths and permits shrinking or deleting findings", () => {
    expect(neutralityIncreases({}, { newPath: { brand: 1 } })).toHaveLength(1);
    expect(neutralityIncreases({ a: { brand: 3 } }, { a: { brand: 2 } })).toEqual([]);
    expect(neutralityIncreases({ a: { brand: 3 } }, {})).toEqual([]);
  });
  it("refuses malformed counts", () => {
    for (const count of [-1, 1.5, NaN, "1"]) expect(() => neutralityIncreases({}, { a: { brand: count } })).toThrow("nonnegative integers");
  });
  it("validates categories, full identities and the exact complete pin set", () => {
    const value = validBaseline();
    expect(() => validateBaseline(value)).not.toThrow();
    expect(() => validateBaseline(null)).toThrow();
    expect(() => validateBaseline({ ...value, sourceCommit: "main" })).toThrow();
    expect(() => validateBaseline({ ...value, counts: { path: { brand: 1 } } })).toThrow();
    for (const counts of [{ brand: "10" }, { brand: -1 }, { unknown: 1 }]) expect(() => validateBaseline({ ...value, counts: { ["b".repeat(64)]: counts } })).toThrow();
    const missing = { ...value.scannerPins }; delete missing[scannerPaths[1]];
    for (const scannerPins of [missing, { ...value.scannerPins, extra: "c".repeat(40) }, { ...value.scannerPins, [scannerPaths[0]]: "HEAD" }]) expect(() => validateBaseline({ ...value, scannerPins })).toThrow();
  });
});

describe("store vocabulary ratchet", () => {
  it("counts singular and plural store terms in any case, never longer words or identifiers", () => {
    const upper = storeWord.toUpperCase();
    expect(storeTermCounts(`A ${storeWord}, ${upper}s, ${storeWord}al, ${storeWord}_id, ${donorWord}s and ${donorWord}.`)).toEqual({ "store-0": 2, "store-1": 2 });
    expect(storeTermCounts("neutral subscription commerce")).toEqual({});
  });
  it("counts store terms in Markdown only", () => {
    const line = Buffer.from(`A ${storeWord} and a ${donorWord}.\n`);
    expect(scanSnapshots(new Map([["docs/page.md", line], ["src/page.ts", line], ["db/page.sql", line]])).rows).toEqual({ [hash("docs/page.md")]: { "store-0": 1, "store-1": 1 } });
  });
  it("seeds a newly introduced store category up to the measured base and never above it", () => {
    const increases = [{ path: "a", category: "store-0", before: 0, after: 2 }, { path: "b", category: "store-0", before: 0, after: 3 }];
    expect(seededIntroductions(increases, { a: { brand: 1 } }, { a: { "store-0": 2 }, b: { "store-0": 2 } })).toEqual([increases[1]]);
    expect(seededIntroductions([{ path: "c", category: "store-1", before: 0, after: 1 }], {}, {})).toHaveLength(1);
  });
  it("ratchets a store category once any accepted row carries it", () => {
    const increases = [{ path: "b", category: "store-0", before: 0, after: 1 }];
    expect(seededIntroductions(increases, { a: { "store-0": 1 } }, { b: { "store-0": 1 } })).toEqual(increases);
    expect(seededIntroductions([{ path: "a", category: "ui-1", before: 0, after: 1 }], {}, { a: { "ui-1": 1 } })).toHaveLength(1);
  });
  it("accepts store categories in a baseline and refuses unknown ones", () => {
    const value = validBaseline();
    expect(() => validateBaseline({ ...value, counts: { ["b".repeat(64)]: { "store-0": 2, "store-1": 1 } } })).not.toThrow();
    expect(() => validateBaseline({ ...value, counts: { ["b".repeat(64)]: { "store-2": 1 } } })).toThrow();
  });
  it("introduces store counts from the base tree, then refuses new store terms and a candidate-derived seed", () => {
    const { root } = installed({ "existing.md": `A ${storeWord} and a ${donorWord}.\n` });
    // The accepted baseline before the introduction: no row carries a store category.
    const before = baseline(root);
    for (const counts of Object.values(before.counts) as Record<string, number>[]) { delete counts["store-0"]; delete counts["store-1"]; }
    before.counts = Object.fromEntries(Object.entries(before.counts).filter(([, counts]) => Object.keys(counts as object).length));
    put(root, baselinePath, `${JSON.stringify(before, null, 2)}\n`);
    const parent = commit(root);
    put(root, "existing.md", `A ${storeWord}, a ${storeWord} and a ${donorWord}.\n`);
    expect(cli(root, parent, "--write-baseline").status).toBe(1);
    put(root, "existing.md", `A ${storeWord} and a ${donorWord}.\n`);
    const seeded = cli(root, parent, "--write-baseline");
    expect(seeded.status, seeded.output).toBe(0);
    expect(baseline(root).counts[hash("existing.md")]).toEqual({ "store-0": 1, "store-1": 1 });
    expect(cli(root, parent).status).toBe(0);
    const introduced = commit(root);
    put(root, "guide.md", `Choose a ${storeWord} food plan.\n`);
    const refused = cli(root, introduced);
    expect(refused.status).toBe(1);
    expect(refused.output).toContain('"guide.md": store-0 increased 0 -> 1');
  }, 60_000);
});

describe("neutrality CLI on synthetic Git objects", () => {
  it("refuses an escaped duplicate JSON key in the neutrality baseline", () => {
    const { root, base } = installed();
    const source = readFileSync(join(root, baselinePath), "utf8");
    put(root, baselinePath, source.replace('"schemaVersion": 2', String.raw`"\u0073chemaVersion": 1, "schemaVersion": 2`));
    const result = cli(root, base);
    expect(result.status).toBe(1);
    expect(result.output).toContain(`${baselinePath}: duplicate JSON key "schemaVersion" at $["schemaVersion"]`);
  });
  it("preserves large Unicode scanner input and cleans temporary files on success and failure", () => {
    const contents = `${'雪🐾 "quoted" \\ line\n'.repeat(4096)}${debt} ${debt}\n`;
    expect(Buffer.byteLength(JSON.stringify([{ path: "unicode-data", contents }]), "utf8")).toBeGreaterThan(64 * 1024);
    const { root, base } = fixture({ "unicode-data": contents });
    const temporary = join(root, "temporary-input");
    mkdirSync(temporary);
    const temporaryEnvironment = { ...fixtureEnvironment, TMPDIR: temporary, TMP: temporary, TEMP: temporary };
    // macOS's Git launcher can create its own xcrun database in TMPDIR.
    // Initialize that dependency before observing files owned by the CLI.
    execFileSync("git", ["--version"], { env: temporaryEnvironment, timeout: 20_000, stdio: "pipe" });
    const initialFiles = readdirSync(temporary);
    const run = (...options: string[]) => {
      const result = spawnSync(process.execPath, ["scripts/public-ci-neutrality.mjs", "--base-commit", base, ...options], {
        cwd: root, env: temporaryEnvironment, encoding: "utf8", timeout: 20_000,
      });
      expect(result.error).toBeUndefined();
      expect(readdirSync(temporary)).toEqual(initialFiles);
      return { status: result.status, output: result.stdout + result.stderr };
    };
    const bootstrap = run("--write-baseline");
    expect(bootstrap.status, bootstrap.output).toBe(0);
    expect(baseline(root).counts[hash("unicode-data")]).toEqual({ "ui-0": 2, brand: 2 });
    const unchanged = run();
    expect(unchanged.status, unchanged.output).toBe(0);
    put(root, "unicode-data", `${contents}${debt}\n`);
    const growth = run();
    expect(growth.status, growth.output).toBe(1);
    expect(growth.output).toContain("brand increased 2 -> 3");
    expect(growth.output).toContain("ui-0 increased 2 -> 3");
    put(root, "package.json", '{"type":"commonjs"}\n');
    const failed = run();
    expect(failed.status, failed.output).toBe(1);
    expect(failed.output).toContain("neutrality scanner failed");
  }, 30_000);
  it("bootstraps from the full measured base and refuses a candidate-derived allowance", () => {
    const { root, base } = fixture({ "existing": debt });
    const bootstrap = cli(root, base, "--write-baseline");
    expect(bootstrap.status, bootstrap.output).toBe(0);
    expect(baseline(root).sourceCommit).toBe(base);
    expect(cli(root, base).status).toBe(0);
    const value = baseline(root); value.counts[hash("existing")].brand += 1;
    put(root, baselinePath, JSON.stringify(value));
    expect(cli(root, base).output).toContain("initial neutrality baseline must equal");
    value.sourceCommit = "a".repeat(40);
    put(root, baselinePath, JSON.stringify(value));
    expect(cli(root, base).status).toBe(1);
  }, 30_000);
  it("refuses shrink then regrowth even with the old ceiling, and lowers deterministically", () => {
    const { root, base } = installed({ "existing": `${debt}\n`.repeat(3) });
    put(root, "existing", debt);
    expect(cli(root, base).status).toBe(0);
    const shrunk = commit(root);
    put(root, "existing", `${debt}\n`.repeat(2));
    expect(cli(root, shrunk).status).toBe(1);
    expect(cli(root, shrunk, "--write-baseline").status).toBe(1);
    put(root, "existing", debt);
    expect(cli(root, shrunk, "--write-baseline").status).toBe(0);
    const bytes = readFileSync(join(root, baselinePath), "utf8");
    expect(baseline(root).counts[hash("existing")].brand).toBe(1);
    expect(cli(root, shrunk, "--write-baseline").status).toBe(0);
    expect(readFileSync(join(root, baselinePath), "utf8")).toBe(bytes);
    expect(cli(root, shrunk).status).toBe(0);
  }, 30_000);
  it("refuses raised, removed and malformed established baselines", () => {
    const { root, base } = installed({ "existing": debt });
    const value = baseline(root); value.counts[hash("existing")].brand += 1;
    put(root, baselinePath, JSON.stringify(value));
    expect(cli(root, base).status).toBe(1);
    put(root, baselinePath, "{not valid");
    expect(cli(root, base).output).toContain("invalid neutrality baseline JSON");
    rmSync(join(root, baselinePath));
    expect(cli(root, base).output).toContain("baseline missing or removed");
  }, 30_000);
  it("refuses new extensionless debt without compensation from a deletion", () => {
    const { root, base } = installed({ "existing": debt });
    rmSync(join(root, "existing"));
    put(root, "new-extensionless", debt);
    expect(cli(root, base).status).toBe(1);
  });
  it("permits clean rename and deletion but refuses contaminated rename and reintroduction", () => {
    const { root, base } = installed({ "existing": debt, "clean": "unrelated text" });
    renameSync(join(root, "clean"), join(root, "clean-renamed"));
    expect(cli(root, base).status).toBe(0);
    renameSync(join(root, "existing"), join(root, "debt-renamed"));
    expect(cli(root, base).status).toBe(1);
    rmSync(join(root, "debt-renamed"));
    expect(cli(root, base).status).toBe(0);
    const deleted = commit(root);
    put(root, "existing", debt);
    expect(cli(root, deleted).status).toBe(1);
  }, 30_000);
  it("inventories binary data and refuses text-debt converted to binary", () => {
    const { root, base } = installed({ "existing": debt, "binary": Buffer.from([0, 255]) });
    expect(cli(root, base).output).toContain("1 binary files inventoried");
    put(root, "existing", Buffer.from([0, 255]));
    expect(cli(root, base).output).toContain("contaminated text became binary");
  }, 30_000);
  it("reads newline filenames by object identity and escapes their diagnostics", () => {
    const path = "line\nbreak";
    const { root, base } = installed({ [path]: "clean" });
    put(root, path, debt);
    const result = cli(root, base);
    expect(result.status).toBe(1);
    expect(result.output).toContain('"line\\nbreak"');
  }, 30_000);
  it("refuses non-UTF-8 Git paths instead of replacing their identity bytes", () => {
    const { root, base } = installed();
    // Construct raw Git objects: some filesystems cannot materialize this name.
    const options = { cwd: root, env: fixtureEnvironment, stdio: "pipe" as const };
    const blob = execFileSync("git", ["hash-object", "-w", "--stdin"], { ...options, input: "clean", encoding: "utf8" }).trim();
    const entries = execFileSync("git", ["ls-tree", "-z", base], options);
    const tree = execFileSync("git", ["mktree", "-z"], { ...options, input: Buffer.concat([entries, Buffer.from(`100644 blob ${blob}\t`), Buffer.from([255, 0])]), encoding: "utf8" }).trim();
    const invalidBase = git(root, ["-c", "user.name=Neutrality fixture", "-c", "user.email=fixture@example.invalid", "commit-tree", tree, "-p", base, "-m", "Synthetic unsupported pathname"]);
    expect(cli(root, invalidBase).output).toContain("unsupported or unavailable UTF-8 Git inventory");
    git(root, ["read-tree", tree]);
    expect(cli(root, base).output).toContain("unsupported or unavailable UTF-8 Git inventory");
  });
  it("refuses working symlinks, tracked symlinks and gitlinks", () => {
    const { root, base } = installed({ "regular": "clean" });
    symlinkSync("regular", join(root, "link"));
    expect(cli(root, base).output).toContain("unsupported filesystem entry");
    const symlinkBase = commit(root);
    expect(cli(root, symlinkBase).output).toContain("unsupported Git inventory object");
    rmSync(join(root, "link")); git(root, ["add", "--all"]);
    git(root, ["update-index", "--add", "--cacheinfo", `160000,${base},module`]);
    expect(cli(root, base).output).toContain("unsupported or unmerged Git index object");
  });
  it("refuses unsupported base and malformed categories without echoing JSON contents", () => {
    const { root, base } = installed();
    for (const ref of ["main", "0".repeat(40), "a".repeat(40)]) expect(cli(root, ref).status).toBe(1);
    const value = baseline(root); value.counts[hash("payload")] = { unknown: 1 };
    put(root, baselinePath, JSON.stringify(value));
    expect(cli(root, base).output).toContain("invalid neutrality baseline count");
  });
  it.each([scannerPaths[0], scannerPaths[1], scannerPaths[2], scannerPaths[3]])("refuses changed matcher-chain bytes and self-approved pins: %s", (path) => {
    const { root, base } = installed();
    put(root, path, readFileSync(join(root, path), "utf8") + "\n// changed chain\n");
    const value = baseline(root);
    value.scannerPins[path] = git(root, ["hash-object", path]);
    put(root, baselinePath, JSON.stringify(value));
    expect(cli(root, base).output).toContain("scanner pin drift");
  });
  it("refuses unchecked imports and a missing transitive scanner", () => {
    const { root, base } = installed();
    const path = scannerPaths[2];
    const original = readFileSync(join(root, path), "utf8");
    put(root, path, 'import { surprise } from "./unchecked.ts";\n' + original);
    expect(cli(root, base).output).toContain("unchecked scanner dependency");
    put(root, path, original);
    rmSync(join(root, scannerPaths[1]));
    expect(cli(root, base).output).toContain("missing scanner source");
  });
  it.each(["remove", "reorder"])("refuses matcher %s even when it would reduce counts", (operation) => {
    const { root, base } = installed({ "existing": debt });
    const path = scannerPaths[3];
    const lines = readFileSync(join(root, path), "utf8").split("\n");
    const first = lines.findIndex((line) => line.includes('label: "brand name"'));
    expect(first).toBeGreaterThan(0);
    if (operation === "remove") lines.splice(first, 1);
    else [lines[first], lines[first + 1]] = [lines[first + 1], lines[first]];
    put(root, path, lines.join("\n"));
    expect(cli(root, base).output).toContain("scanner pin drift");
  });
  it("refuses scanner execution failure instead of interpreting it as zero findings", () => {
    const { root } = installed();
    const path = scannerPaths[2];
    put(root, path, readFileSync(join(root, path), "utf8") + '\nthrow new Error("synthetic scanner failure");\n');
    const value = baseline(root); value.scannerPins[path] = git(root, ["hash-object", path]);
    put(root, baselinePath, JSON.stringify(value));
    const base = commit(root);
    const result = cli(root, base);
    expect(result.output).toContain("neutrality scanner failed");
    expect(result.output).not.toContain("throw new Error");
    expect(result.output).not.toContain(root);
  });
});

describe("neutrality scan reuse", () => {
  it("reuses scanner results only for exact complete inventories within one invocation", () => {
    const { root } = fixture({ "ordinary.txt": "alpha\n", "binary.dat": Buffer.from([0, 1, 2]) });
    const checker = "scripts/public-ci-neutrality.mjs";
    const source = readFileSync(join(root, checker), "utf8");
    const anchor = "const invoke = (path, input, args = []) => {";
    expect(source.split(anchor)).toHaveLength(2);
    // Instrument only the copied checker. Real scanner argv, code and pins stay
    // unchanged; .git is outside its inventory and belongs to fixture cleanup.
    const log = ".git/neutrality-invocations";
    put(root, checker, source.replace(anchor, `${anchor}\n    writeFileSync(join(root, ${JSON.stringify(log)}), JSON.stringify(path) + "\\n", { flag: "a" });`));
    const instrumentedBase = commit(root);
    const bootstrap = cli(root, instrumentedBase, "--write-baseline");
    expect(bootstrap.status, bootstrap.output).toBe(0);
    const base = commit(root);
    const pair = [scannerPaths[3], scannerPaths[2]];
    const run = (expected: string[], label: string, ...options: string[]) => {
      put(root, log, "");
      const result = cliWithEnv(root, base, { OPENLUP_NEUTRALITY_CACHE_DIR: "off" }, ...options);
      expect(result.status, `${label}: ${result.output}`).toBe(0);
      const calls = readFileSync(join(root, log), "utf8").trim().split("\n").map((line) => JSON.parse(line));
      expect(calls, label).toEqual(expected);
    };
    run(pair, "identical check");
    run(pair, "identical regeneration", "--write-baseline");
    const differences: Array<[string, () => void]> = [
      ["same-length clean content", () => put(root, "ordinary.txt", "omega\n")],
      ["addition", () => put(root, "added.txt", "new\n")],
      ["deletion", () => rmSync(join(root, "ordinary.txt"))],
      ["same-byte rename", () => renameSync(join(root, "ordinary.txt"), join(root, "renamed.txt"))],
      ["same-size replaced path", () => {
        rmSync(join(root, "ordinary.txt"));
        put(root, "replacement.txt", "other\n");
      }],
      ["binary-only content", () => put(root, "binary.dat", Buffer.from([0, 1, 3]))],
      ["baseline-only formatting", () => put(root, baselinePath, `${JSON.stringify(baseline(root))}\n\n`)],
    ];
    for (const [difference, change] of differences) {
      git(root, ["checkout", "--", "."]);
      for (const path of ["added.txt", "renamed.txt", "replacement.txt"]) rmSync(join(root, path), { force: true });
      change();
      run([...pair, ...pair], difference);
    }
  }, 35_000);

  it("caches verified per-path blob results across invocations in .git/openlup-cache and scans only uncached (path, bytes) pairs", () => {
    const { root } = fixture({ "ordinary.txt": "alpha\n", "binary.dat": Buffer.from([0, 1, 2]) });
    const checker = "scripts/public-ci-neutrality.mjs";
    const source = readFileSync(join(root, checker), "utf8");
    const anchor = "const invoke = (path, input, args = []) => {";
    expect(source.split(anchor)).toHaveLength(2);
    const log = ".git/neutrality-invocations";
    put(root, checker, source.replace(anchor, `${anchor}\n    writeFileSync(join(root, ${JSON.stringify(log)}), JSON.stringify(path) + "\\n", { flag: "a" });`));
    const instrumentedBase = commit(root);
    const bootstrap = cli(root, instrumentedBase, "--write-baseline");
    expect(bootstrap.status, bootstrap.output).toBe(0);
    const base = commit(root);
    const pair = [scannerPaths[3], scannerPaths[2]];
    const run = (expected: string[], label: string, ...options: string[]) => {
      put(root, log, "");
      const result = cli(root, base, ...options);
      expect(result.status, `${label}: ${result.output}`).toBe(0);
      const raw = readFileSync(join(root, log), "utf8").trim();
      const calls = raw ? raw.split("\n").map((line) => JSON.parse(line)) : [];
      expect(calls, label).toEqual(expected);
    };
    run(pair, "initial check with newly committed baseline");
    run([], "warm identical check");
    run([], "warm identical regeneration", "--write-baseline");
    const expectations: Array<[string, string[], () => void]> = [
      ["same-length clean content", pair, () => put(root, "ordinary.txt", "omega\n")],
      ["addition", pair, () => put(root, "added.txt", "new\n")],
      ["deletion", [], () => rmSync(join(root, "ordinary.txt"))],
      ["same-byte rename", pair, () => renameSync(join(root, "ordinary.txt"), join(root, "renamed.txt"))],
      ["same-size replaced path", pair, () => {
        rmSync(join(root, "ordinary.txt"));
        put(root, "replacement.txt", "other\n");
      }],
      ["binary-only content", pair, () => put(root, "binary.dat", Buffer.from([0, 1, 3]))],
      ["baseline-only formatting", pair, () => put(root, baselinePath, `${JSON.stringify(baseline(root))}\n\n`)],
    ];
    for (const [difference, expected, change] of expectations) {
      git(root, ["checkout", "--", "."]);
      for (const path of ["added.txt", "renamed.txt", "replacement.txt"]) rmSync(join(root, path), { force: true });
      change();
      run(expected, difference);
    }
  }, 35_000);

});

it("limits mixed checkout vocabulary to the published adapter imports in their owners", () => {
  const vendor = documentedAdapterPairs.find(([family]) => family === "tax")![1];
  const taxImport = (symbols: string) => `import { ${symbols} } from '@openlup/platform/tax/${vendor}';`;
  const transaction = "examples/neutral-store/host/tax-transactions.ts";
  const legacy = taxImport("makeStripeTaxRequestDigest");
  const current = taxImport("makeStripeTaxRequestDigest, verifyRenewalTaxProbe");
  expect(allowedPaymentAdapterWords(transaction, [legacy, current].join("\n"))).toBe(1);
  expect(allowedPaymentAdapterWords(transaction, taxImport("verifyRenewalTaxProbe"))).toBe(0);
  expect(allowedPaymentAdapterWords(transaction, taxImport("makeStripeTaxRequestDigest, verifyRenewalTaxProbe, other"))).toBe(0);
  for (const [file, line] of [
    ["examples/neutral-store/host/us-exclusive-tax.ts", `import { stripePaymentCapabilities } from '@openlup/platform/payments/${vendor}';`],
    [transaction, legacy],
    [transaction, current],
    ["tests/postgres/checkoutUsMixedFixture.ts", `import { createStripeWebhookVerifyPort, stripePaymentCapabilities } from "@openlup/platform/payments/${vendor}";`],
  ] as const) {
    expect(allowedPaymentAdapterWords(file, [line, line, vendor].join("\n"))).toBe(1);
    expect(allowedPaymentAdapterWords(file, line.replace("@openlup", "@other"))).toBe(0);
    expect(allowedPaymentAdapterWords(file, vendor)).toBe(0);
    expect(allowedPaymentAdapterWords("examples/neutral-store/host/bindings.ts", line)).toBe(0);
  }
});

it("admits only the exact published adapter import in each native money witness", () => {
  const vendor = ["tp", "ay"].join("");
  const worker = "tests/postgres/paymentReconciliationStore.test.ts";
  const renewal = "tests/postgres/stripePortableRail.test.ts";
  const importFor = (symbol: string) => `import { ${symbol} } from "@openlup/platform/payments/${vendor}";`;
  const readback = importFor("createTpayPaymentReconciliationProvider");
  const adapter = importFor("createTpayPaymentAdapter");
  expect(allowedPaymentAdapterWords(worker, [readback, readback, vendor].join("\n"), "ui-14")).toBe(1);
  expect(allowedPaymentAdapterWords(renewal, adapter, "ui-14")).toBe(1);
  expect(allowedPaymentAdapterWords(worker, adapter, "ui-14")).toBe(0);
  expect(allowedPaymentAdapterWords(renewal, readback, "ui-14")).toBe(0);
  expect(allowedPaymentAdapterWords(renewal, adapter, "ui-13")).toBe(0);
  expect(allowedPaymentAdapterWords("tests/postgres/another.test.ts", readback, "ui-14")).toBe(0);
});

const firstPaymentVendor = ["str", "ipe"].join("");
const secondPaymentVendor = ["tp", "ay"].join("");
describe.each([
  ["payments", firstPaymentVendor, "ui-13"],
  ["payments", secondPaymentVendor, "ui-14"],
  ["tax", firstPaymentVendor, "ui-13"],
])("%s adapter neutrality allowance (%s)", (module, vendor, category) => {
  const subpath = `${module}/${vendor}`;
  const report = `api/${module}-${vendor}.api.md`;
  const snapshot = `packages/platform/${report}`;
  const source = `packages/platform/src/${subpath}/index.ts`;
  const test = `packages/platform/test/${subpath}/factory.test.ts`;
  const catalogue = "config/openlup-publication-catalog.json";
  const manifest = "packages/platform/package.json";
  const gates = "packages/platform/release-gates.json";
  const fragment = "packages/platform/changes/adapter.md";
  const agentGuide = "packages/platform/AGENTS.md";
  const fragmentText = `- Adds the experimental \`@openlup/platform/${subpath}\` adapter.\n`;
  const snapshotText = `# ./${subpath} API declaration snapshot\n\n## dist/${subpath}/index.d.ts\n`;
  const exportTargets = { types: `./dist/${subpath}/index.d.ts`, import: `./dist/${subpath}/index.js`, default: `./dist/${subpath}/index.js` };
  const gate = {
    packageSmokeEvidence: [`test/${subpath}/factory.test.ts`],
    entrypoint: `dist/${subpath}/index.d.ts`,
    snapshot: report,
  };
  const catalogueRows = (...paths: string[]) => JSON.stringify({ publicPaths: paths.map(path => ({ path })) });
  const approved: [string, string][] = [
    [source, `export { quoteTax } from "../../${subpath}/quoteTax.js";`],
    [test, `import { quoteTax } from "../../../src/${subpath}/index.js";`],
    [catalogue, catalogueRows(source, test, snapshot)],
    [manifest, JSON.stringify({ exports: { [`./${subpath}`]: exportTargets } })],
    [gates, JSON.stringify({ packageSurface: {
      [`./${subpath}`]: gate,
      "./neutral": { packageSmokeEvidence: gate.packageSmokeEvidence },
    } })],
    [snapshot, snapshotText],
    [fragment, fragmentText],
    [agentGuide, `| \`./${subpath}\` | capability | experimental |\n`],
    ["packages/platform/test/packageBoundary.test.ts", `["${subpath}/index.ts", "${subpath}"]`],
    ...[
      "packages/platform/README.md", "docs/platform/ARCHITECTURE_AND_EXTENSIONS.md", "docs/platform/CANONICAL_CONTRACTS.md",
      "scripts/packages/platform-cold-consumer.ts", "scripts/packages/platform-cold-consumer.test.ts",
    ].map((file): [string, string] => [file, `"@openlup/platform/${subpath}"`]),
  ];
  const scan = (files: [string, string][]) => scanSnapshots(new Map(
    files.map(([path, contents]) => [path, Buffer.from(contents)]),
  )).rows;

  it("admits the exact paths, imports, exports, reports and change fragment token", () => {
    expect(scan(approved)).toEqual({});
  });

  it("allows provider words in its own files and keeps bare prose counted in shared carriers", () => {
    const [otherVendor, otherCategory] = category === "ui-13" ? [secondPaymentVendor, "ui-14"] : [firstPaymentVendor, "ui-13"];
    const description = `Uses ${vendor} and ${otherVendor}.`;
    const files: [string, string][] = approved.map(([path, contents]) => [
      path, path.endsWith(".json") ? JSON.stringify({ ...JSON.parse(contents), description }) : `${contents}\n${description}\n`,
    ]);
    expect(scan(files)).toEqual(Object.fromEntries(approved.map(([path]) => [
      hash(path), [source, test, snapshot].includes(path) ? { [otherCategory]: 1 } : { [category]: 1, [otherCategory]: 1 },
    ])));
  });

  it("admits registration tokens only in the exact export and gate fields", () => {
    expect(scan([
      [manifest, JSON.stringify({
        exports: {
          [`./${subpath}`]: { ...exportTargets, note: `./dist/${subpath}/unrelated.js` },
          [`./docs/${subpath}`]: "./dist/docs/index.js",
        },
        description: `See https://example.invalid/${subpath}.`,
      }, null, 2)],
      [gates, JSON.stringify({
        packageSurface: {
          [`./${subpath}`]: { ...gate, note: `test/${subpath}/unrelated.test.ts` },
          [`./docs/${subpath}`]: { entrypoint: "dist/docs/index.d.ts" },
        },
        straySnapshot: report,
      }, null, 2)],
    ])).toEqual({
      [hash(manifest)]: { [category]: 3 },
      [hash(gates)]: { [category]: 3 },
    });
  });

  it("keeps literal prose counted when a registration uses JSON escapes", () => {
    const escaped = `\\u${vendor.charCodeAt(0).toString(16).padStart(4, "0")}${vendor.slice(1)}`;
    expect(scan([
      [manifest, JSON.stringify({
        description: "Provider prose",
        exports: { [`./${subpath}`]: exportTargets },
      }).replaceAll(vendor, escaped).replace("Provider prose", vendor)],
      [gates, JSON.stringify({
        packageSurface: { [`./${subpath}`]: { ...gate, snapshot: "Report path" } },
        description: vendor,
      }).replace("Report path", report.replace(vendor, escaped))],
    ])).toEqual({
      [hash(manifest)]: { [category]: 1 },
      [hash(gates)]: { [category]: 1 },
    });
  });

  it("keeps exact adapter tokens admissible when the release notes assemble a fragment", () => {
    const changelog = "packages/platform/CHANGELOG.md";
    const assembled = addReleaseSection(changelog, "# Changelog\n\n## [Unreleased]\n\n", "7.0.0", "release", [
      { path: fragment, contents: fragmentText },
    ]);
    const files: [string, string][] = [
      [changelog, assembled],
      ["packages/core/CHANGELOG.md", fragmentText],
      ["packages/core/docs/guide/upgrade/v7-0-0.md", `### \`${snapshot}\`\n\n${fragmentText}`],
    ];
    expect(assembled).toContain(fragmentText);
    expect(scan(files)).toEqual({});
    expect(scan(files.map(([path, contents]) => [path, `${contents}\nUses ${vendor}.\n`])))
      .toEqual(Object.fromEntries(files.map(([path]) => [hash(path), { [category]: 1 }])));
  });

  it("uses the payment subpath boundaries", () => {
    expect(scan([[agentGuide, `.${subpath}\n${subpath}.js\n`]])).toEqual({});
  });

  it("admits catalogue paths only from publicPaths", () => {
    expect(scan([[catalogue, JSON.stringify({
      publicPaths: [{ path: snapshot, class: "public-output" }],
      metadata: { path: snapshot },
    })]])).toEqual({ [hash(catalogue)]: { [category]: 1 } });
  });

  it.each([
    ["traversal", (root: string, leaf: string) => `${root}../../${leaf}`],
    ["relative re-entry", (root: string, leaf: string) => `${root}./${leaf}`],
    ["backslash", (root: string, leaf: string) => `${root}nested\\${leaf}`],
    ["absolute path", (root: string, leaf: string) => `/${root}${leaf}`],
  ])("keeps %s in registration paths counted", (_name, alter) => {
    const target = alter(`./dist/${subpath}/`, "index.d.ts");
    const contents: [string, string][] = [
      [manifest, JSON.stringify({ exports: { [`./${subpath}`]: { ...exportTargets, types: target } } })],
      [gates, JSON.stringify({ packageSurface: { [`./${subpath}`]: {
        entrypoint: alter(`dist/${subpath}/`, "index.d.ts"),
        snapshot: alter("api/", report.slice("api/".length)),
        packageSmokeEvidence: [alter(`test/${subpath}/`, "packageBoundary.test.ts")],
      } } })],
      [catalogue, catalogueRows(
        alter(`packages/platform/src/${subpath}/`, "index.ts"),
        alter(`packages/platform/test/${subpath}/`, "factory.test.ts"),
        alter("packages/platform/api/", report.slice("api/".length)),
      )],
    ];
    expect(scan(contents)).toEqual({
      [hash(manifest)]: { [category]: 1 },
      [hash(gates)]: { [category]: 3 },
      [hash(catalogue)]: { [category]: 3 },
    });
  });

  it("keeps lookalikes, other casing, and tokens outside their approved paths counted", () => {
    const lookalikes = [`pre-${subpath}`, `${subpath}-extra`, `${module}/${vendor.toUpperCase()}`];
    const wrongReports = [`api/pre-${module}-${vendor}.api.md`, `${report}.bak`, `api/${module}-${vendor.toUpperCase()}.api.md`];
    const outside = [
      `packages/platform/src/${module}/index.ts`, `packages/platform/test/${module}/factory.test.ts`,
      source.replace(vendor, `${vendor}-extra`), test.replace(vendor, vendor.toUpperCase()),
      "packages/core/docs/guide/upgrade/README.md",
      "packages/platform/changes/nested/tax-adapter.md", "packages/core/changes/tax-adapter.md",
    ];
    expect(scan([
      [agentGuide, lookalikes.join("\n")],
      [gates, JSON.stringify({ packageSurface: { [`./${subpath}`]: {
        snapshot: wrongReports[0],
        entrypoint: wrongReports[1],
        packageSmokeEvidence: [wrongReports[2]],
      } } })],
      [catalogue, catalogueRows(`docs/${subpath}/index.ts`, `docs/${report}`, `packages/platform/src/${subpath}/${vendor}.ts`)],
      [manifest, report],
      [fragment, report],
      ...outside.map((path): [string, string] => [path, subpath]),
    ])).toEqual({
      [hash(agentGuide)]: { [category]: lookalikes.length },
      [hash(gates)]: { [category]: wrongReports.length },
      [hash(catalogue)]: { [category]: 3 },
      [hash(manifest)]: { [category]: 1 },
      [hash(fragment)]: { [category]: 1 },
      ...Object.fromEntries(outside.map(path => [hash(path), { [category]: 1 }])),
    });
    // The pinned scanner already excludes words with adjacent word characters.
    expect(allowedPaymentAdapterWords(agentGuide, `${subpath}x api/${module}-${vendor}s.api.md`, category)).toBe(0);
  });
});

it("keeps the packed release-note audit in parity with the neutrality adapter pairs", () => {
  const auditPairs = documentedAdapters.flatMap(([module, providers]) => providers.map(provider => module + "/" + provider));
  expect(auditPairs.sort()).toEqual(documentedAdapterPairs.map(pair => pair.join("/")).sort());
});

it("admits the generated tax adapter section and inline fragment reference", () => {
  const { root } = fixture({
    "config/documentation-guide-allowlist.json": JSON.stringify({ schemaVersion: 1, terms: [] }),
    "config/openlup-packages.json": JSON.stringify({ schemaVersion: 2, packages: [
      { name: "@openlup/core", directory: "packages/core", publish: true },
    ], unreleased: [] }),
    "packages/core/package.json": '{"name":"@openlup/core","version":"0.4.0"}',
    "packages/core/release-gates.json": JSON.stringify(coreGatesWithUpgradeBudget()),
  });
  git(root, ["tag", "openlup-core-v0.4.0"]);
  const provider = ["str", "ipe"].join("");
  const subpath = "tax/" + provider;
  const report = "packages/platform/api/tax-" + provider + ".api.md";
  const fragment = "packages/core/changes/tax-adapter.md";
  const inline = "Use `@openlup/platform/" + subpath + "`.";
  put(root, fragment, inline + "\n");
  put(root, "packages/platform/release-gates.json", JSON.stringify({
    packageSurface: { ["./" + subpath]: { snapshot: "api/tax-" + provider + ".api.md" } },
  }));
  put(root, report, "## dist/" + subpath + "/index.d.ts\n\n```ts\nexport declare const factory: unknown;\n```\n");
  commit(root);

  const upgrade = assertSimulatedUpgradePage(root)?.text;
  expect(upgrade).toContain("### `" + report + "`");
  expect(upgrade).toContain(inline);
  expect(upgrade).toContain("Added package subpath `./" + subpath + "`.");
  put(root, fragment, inline + " Bare " + provider + " prose.\n");
  commit(root);
  expect(() => assertSimulatedUpgradePage(root)).toThrow(/downstream provider dependency/u);
});

it("admits only approved adapter tokens for all three families in assembled release notes", () => {
  const families = [
    ["communications", ["res", "end"].join("")],
    ["payments", ["tp", "ay"].join("")],
    ["fulfillment", ["omni", "pack"].join("")],
  ];
  const tokens = families.map(([family, name]) => [
    "### `packages/platform/api/" + family + "-" + name + ".api.md`",
    "@openlup/platform/" + family + "/" + name,
  ].join("\n")).join("\n");
  const path = "packages/core/docs/guide/upgrade/v1-3-0.md";
  const changelogs = ["packages/core/CHANGELOG.md", "packages/platform/CHANGELOG.md", "packages/core/CHANGELOG-HISTORY.md", "packages/platform/CHANGELOG-HISTORY.md"];
  expect(scanSnapshots(new Map([path, ...changelogs].map(file => [file, Buffer.from(tokens)]))).rows).toEqual({});

  const bare = families.map(([, name]) => name).join(" ");
  const outside = "packages/core/docs/guide/upgrade/README.md";
  const outboxHistory = "packages/outbox/CHANGELOG-HISTORY.md";
  expect(scanSnapshots(new Map([
    [path, Buffer.from(tokens + "\n" + bare)],
    [outside, Buffer.from(tokens)],
    [outboxHistory, Buffer.from(tokens)],
  ])).rows).toEqual({
    [hash(path)]: { "ui-12": 1, "ui-14": 1, "ui-15": 1 },
    [hash(outside)]: { "ui-12": 2, "ui-14": 2, "ui-15": 2 },
    [hash(outboxHistory)]: { "ui-12": 2, "ui-14": 2, "ui-15": 2 },
  });
});

const retryForward = "supabase/migrations/20261219231834_managed_retry_authority.sql";
const terminalCycleForward = "supabase/migrations/20261225095200_managed_apply_result_terminal_cycle_guard.sql";
const renewalPauseDunningForward = "supabase/migrations/20261226120002_managed_renewal_pause_dunning_hardening.sql";
const fullCorrectionForward = "supabase/migrations/20261227140019_managed_full_correction.sql";

it("admits only the reviewed managed retry forward and its exact provider counts", () => {
  const bytes = readFileSync(join(sourceRoot, retryForward));
  expect(hash(bytes)).toBe("6d8a3366441b2d40807e2a409dd8e698c223a9c478228002f00385c2975f07b5");
  const rows = [
    { path: hash(retryForward), category: "ui-13", before: 0, after: 8 },
    { path: hash(retryForward), category: "ui-14", before: 0, after: 3 },
  ];
  const exact = new Map([[retryForward, bytes]]);
  expect(unreviewedPinnedIntroductionIncreases(rows, exact)).toEqual([]);
  const changed = Buffer.concat([bytes, Buffer.from(" ")]);
  expect(unreviewedPinnedIntroductionIncreases(rows, new Map([[retryForward, changed]]))).toEqual(rows);
  const renamed = retryForward.replace("authority", "copy");
  const copied = rows.map(row => ({ ...row, path: hash(renamed) }));
  expect(unreviewedPinnedIntroductionIncreases(copied, new Map([[renamed, bytes]]))).toEqual(copied);
  const extra = rows.map(row => ({ ...row, after: row.after + 1 }));
  expect(unreviewedPinnedIntroductionIncreases(extra, exact)).toEqual(extra);
});

it("admits only the reviewed managed terminal cycle guard forward and its exact provider counts", () => {
  const bytes = readFileSync(join(sourceRoot, terminalCycleForward));
  expect(hash(bytes)).toBe("3877e29d094e8062a356fc9cb73f4855ae2e89d53f331f26353cab32bb889b99");
  const rows = [
    { path: hash(terminalCycleForward), category: "ui-13", before: 0, after: 6 },
  ];
  const exact = new Map([[terminalCycleForward, bytes]]);
  expect(unreviewedPinnedIntroductionIncreases(rows, exact)).toEqual([]);
  const changed = Buffer.concat([bytes, Buffer.from(" ")]);
  expect(unreviewedPinnedIntroductionIncreases(rows, new Map([[terminalCycleForward, changed]]))).toEqual(rows);
  const renamed = terminalCycleForward.replace("guard", "copy");
  const copied = rows.map(row => ({ ...row, path: hash(renamed) }));
  expect(unreviewedPinnedIntroductionIncreases(copied, new Map([[renamed, bytes]]))).toEqual(copied);
  const extra = rows.map(row => ({ ...row, after: row.after + 1 }));
  expect(unreviewedPinnedIntroductionIncreases(extra, exact)).toEqual(extra);
});

it("admits only the reviewed managed renewal pause dunning hardening forward and its exact provider counts", () => {
  const bytes = readFileSync(join(sourceRoot, renewalPauseDunningForward));
  expect(hash(bytes)).toBe("902611fd49fecf09a65f02dbfaf7297aa0a35af7fd6a3c7e49041eaf8acad193");
  const rows = [
    { path: hash(renewalPauseDunningForward), category: "ui-13", before: 0, after: 4 },
    { path: hash(renewalPauseDunningForward), category: "ui-14", before: 0, after: 5 },
  ];
  const exact = new Map([[renewalPauseDunningForward, bytes]]);
  expect(unreviewedPinnedIntroductionIncreases(rows, exact)).toEqual([]);
  const changed = Buffer.concat([bytes, Buffer.from(" ")]);
  expect(unreviewedPinnedIntroductionIncreases(rows, new Map([[renewalPauseDunningForward, changed]]))).toEqual(rows);
  const renamed = renewalPauseDunningForward.replace("hardening", "copy");
  const copied = rows.map(row => ({ ...row, path: hash(renamed) }));
  expect(unreviewedPinnedIntroductionIncreases(copied, new Map([[renamed, bytes]]))).toEqual(copied);
  const extra = rows.map(row => ({ ...row, after: row.after + 1 }));
  expect(unreviewedPinnedIntroductionIncreases(extra, exact)).toEqual(extra);
});

it("binds the managed full correction to its payment reader and two legacy defaults", () => {
  const bytes = readFileSync(join(sourceRoot, fullCorrectionForward));
  expect(hash(bytes)).toBe("f156ca4b8c75100586fa2b52c3edbf684c3e768ca0c97ccd23ecb7c49c157b97");
  const exact = new Map([[fullCorrectionForward, bytes]]);
  const path = hash(fullCorrectionForward);
  expect(scanSnapshots(exact).rows).toEqual({ [path]: { "ui-13": 1, "ui-17": 2 } });
  const rows = [
    { path, category: "ui-13", before: 0, after: 1 },
    { path, category: "ui-17", before: 0, after: 2 },
  ];
  expect(unreviewedPinnedIntroductionIncreases(rows, exact)).toEqual([]);
  const changed = Buffer.concat([bytes, Buffer.from(" ")]);
  expect(unreviewedPinnedIntroductionIncreases(rows, new Map([[fullCorrectionForward, changed]]))).toEqual(rows);
  const renamed = fullCorrectionForward.replace("correction", "copy");
  const copied = rows.map(row => ({ ...row, path: hash(renamed) }));
  expect(unreviewedPinnedIntroductionIncreases(copied, new Map([[renamed, bytes]]))).toEqual(copied);
  const drift = rows.flatMap(row => [
    { ...row, category: "ui-14" }, { ...row, before: 1 }, { ...row, after: row.after + 1 },
  ]);
  expect(unreviewedPinnedIntroductionIncreases(drift, exact)).toEqual(drift);
});

it("keeps the payment and managed pins closed at exactly 31 paths and 45 tuples", () => {
  expect(reviewedPinnedIntroductions).toHaveLength(31);
  expect(new Set(reviewedPinnedIntroductions.map(([path]) => path)).size).toBe(31);
  expect(reviewedPinnedIntroductions.flatMap(([, , counts]) => counts)).toHaveLength(45);
  const portablePaymentWitness = "tests/postgres/stripePortableRail.test.ts";
  expect(reviewedPinnedIntroductions.filter(([path]) => path === portablePaymentWitness)).toEqual([
    [portablePaymentWitness, "98f85b2f79092329224af5771f83110884582276eb5679ead1d1cbc4e096e057", [["ui-13", 0, 3]]],
  ]);
  const paymentPaths = [paymentAttemptSql, paymentAttemptMirror];
  const reconciliationPins = [["db/platform/migrations/20261114120000_payment_reconciliation_refund_evidence.sql","53e6675a8346accaf31805d03118940df09c5dfc1cc063578af53714d2abcc5f",[["ui-13",0,9],["ui-14",0,5]]],["packages/platform/sql/20261114120000_payment_reconciliation_refund_evidence.sql","53e6675a8346accaf31805d03118940df09c5dfc1cc063578af53714d2abcc5f",[["ui-13",0,9],["ui-14",0,5]]],["tests/postgres/fixtures/paymentReconciliation/setup.sql","8a17e1de319f07597dc2ca606800c08b9fcf5fba2e7231c06c21fd50ed6bca20",[["ui-13",0,4],["ui-14",0,2]]],["tests/postgres/fixtures/paymentReconciliation/evidence.sql","e55fa02a9d000143617a73fad40f1e760125bc3aebf6192476015d145f69d95c",[["ui-13",0,1]]]];
  expect(reviewedPinnedIntroductions.filter(([path]) => reconciliationPins.some(([p]) => p === path))).toEqual(reconciliationPins);
  const methodPins = [["tests/postgres/fixtures/paymentMethods/replayed.sql","039b65952dfacf1810f60e327dcab41b2d5df858a74d4b0ec76e03562e2dc41e",[["ui-14",0,6]]],["tests/postgres/fixtures/paymentMethods/subscription_switch.sql","cf453ffcae8f3a61375595e9241b0a430d43c6208f4d9b2585627c8f6e12c55e",[["ui-13",0,3]]],["tests/postgres/fixtures/paymentMethods/scope_repair.sql","e2dcc12ff8f76ec519bdb5444c83fb1e748b341c135cff1f3b92de1ea33cacc2",[["ui-13",0,10],["ui-14",0,1]]]];
  const methodPaths = methodPins.map(([path]) => path);
  expect(reviewedPinnedIntroductions.filter(([path]) => methodPaths.includes(path))).toEqual(methodPins);
  const reconciliationPaths = reconciliationPins.map(([path]) => path);
  const c94 = reviewedPinnedIntroductions.filter(([path]) => path !== retryForward && path !== terminalCycleForward && path !== renewalPauseDunningForward && path !== fullCorrectionForward && !providerProfilePaths.includes(path) && path !== operationsSql && !paymentPaths.includes(path) && path !== paymentAttemptFixture && path !== portablePaymentWitness && !reconciliationPaths.includes(path) && !methodPaths.includes(path));
  expect(c94).toHaveLength(13);
  expect(c94.flatMap(([, , counts]) => counts)).toHaveLength(15);
  const paymentPins = reviewedPinnedIntroductions.filter(([path]) => paymentPaths.includes(path));
  expect(paymentPins.map(([path]) => path)).toEqual(paymentPaths);
  for (const [, digest, counts] of paymentPins) {
    expect(digest).toBe("e99f59e7146ee5cdd57c9b24c60ba7951db264d332d24a9c84b3bb1e9de61511");
    expect(counts).toEqual([["ui-13", 0, 4], ["ui-14", 0, 3]]);
  }
  expect(reviewedPinnedIntroductions.filter(([path]) => path === paymentAttemptFixture)).toEqual([
    [paymentAttemptFixture, "968618b954dd39f33034076633daa618ca81208ac27b7bc039e5a7988661da59", [["ui-13", 0, 6], ["ui-14", 0, 5]]],
  ]);
});

it("refuses regenerated C94 counts below their pin without writing the baseline", () => {
  const { root, base } = installed(Object.fromEntries(managedPinnedSources()));
  const before = readFileSync(join(root, baselinePath));
  // A decrease passes the ratchet, but cannot regenerate an inexact pinned key.
  const source = readFileSync(join(root, refundRail), "utf8");
  const word = ["str", "ipe"].join("");
  expect(source.toLowerCase()).toContain(word);
  put(root, refundRail, source.replace(`'${word}'`, "'neutral'"));
  const result = cli(root, base, "--write-baseline");
  expect(result.status, result.output).toBe(1);
  expect(result.output).toContain(`pinned introduction baseline count mismatch: "${refundRail}"`);
  expect(readFileSync(join(root, baselinePath))).toEqual(before);
}, 15_000);

it("pins only the two declaration carriers to final bytes and one occurrence per category",()=>{
  const sources=new Map(providerProfilePaths.map(path=>[path,readFileSync(join(sourceRoot,path))]));
  const rows=neutralityIncreases({},scanSnapshots(sources).rows);
  expect(rows).toHaveLength(4);
  expect(unreviewedPinnedIntroductionIncreases(rows,sources)).toEqual([]);
  expect(sources.get(providerProfilePaths[0]!)).toEqual(sources.get(providerProfilePaths[1]!));
  for(const path of providerProfilePaths){
    expect(reviewedPinnedIntroductions.filter(([p])=>p===path)).toEqual([[path,hash(sources.get(path)!),[["ui-13",0,1],["ui-14",0,1]]]]);
    const changed=new Map(sources);changed.set(path,Buffer.concat([sources.get(path)!,Buffer.from("\n")]));
    expect(unreviewedPinnedIntroductionIncreases(rows,changed)).toEqual(rows.filter(row=>row.path===hash(path)));
    const extra=rows.filter(row=>row.path===hash(path)).map(row=>({...row,after:2}));
    expect(unreviewedPinnedIntroductionIncreases(extra,sources)).toEqual(extra);
  }
});

describe("content-addressed neutrality blob cache", () => {
  it("matches cold runs on warm hits across pass, new debt, binary transition, and --write-baseline", () => {
    const { root, base } = installed({ "src/legacy.ts": `export const legacy = "${debt}";\n`, "src/clean.ts": "export const ok = 1;\n" });
    const cacheDir = mkdtempSync(join(tmpdir(), "openlup-neutrality-warm-"));
    fixtures.push(cacheDir);
    const run = (...args: string[]) => cliWithEnv(root, base, { OPENLUP_NEUTRALITY_CACHE_DIR: cacheDir }, ...args);

    const coldPass = run();
    expect(coldPass.status, coldPass.output).toBe(0);
    const cacheFiles = readdirSync(cacheDir).filter(name => name.endsWith(".json"));
    expect(cacheFiles).toHaveLength(1);

    const warmPass = run();
    expect(warmPass.status, warmPass.output).toBe(0);
    expect(warmPass.output).toBe(coldPass.output);

    put(root, "src/clean.ts", `export const bad = "${debt}";\n`);
    const debtHit = run();
    expect(debtHit.status, debtHit.output).toBe(1);
    expect(debtHit.output).toContain('"src/clean.ts": brand increased 0 -> 1');

    put(root, "src/clean.ts", "export const ok = 1;\n");
    put(root, "src/legacy.ts", Buffer.from([0x00, 0x01, 0x02]));
    const binaryTransition = run();
    expect(binaryTransition.status, binaryTransition.output).toBe(1);
    expect(binaryTransition.output).toContain('contaminated text became binary: "src/legacy.ts"');

    put(root, "src/legacy.ts", "export const cleaned = 1;\n");
    const regen = run("--write-baseline");
    expect(regen.status, regen.output).toBe(0);
    expect(baseline(root).counts[hash("src/legacy.ts")]).toBeUndefined();
  });

  it("falls back to full scanning when cache JSON or entry schema is corrupted", () => {
    const { root, base } = installed({ "src/clean.ts": "export const ok = 1;\n" });
    const cacheDir = mkdtempSync(join(tmpdir(), "openlup-neutrality-corrupt-"));
    fixtures.push(cacheDir);
    const run = () => cliWithEnv(root, base, { OPENLUP_NEUTRALITY_CACHE_DIR: cacheDir });

    expect(run().status).toBe(0);
    const [cacheFile] = readdirSync(cacheDir).filter(name => name.endsWith(".json"));
    expect(cacheFile).toBeTruthy();

    writeFileSync(join(cacheDir, cacheFile!), "{not valid json");
    expect(run().status).toBe(0);

    writeFileSync(join(cacheDir, cacheFile!), JSON.stringify({
      version: 1,
      entries: { [hash("src/clean.ts\0export const ok = 1;\n")]: { c: { unknownCategory: 99 } } },
    }));
    const repaired = run();
    expect(repaired.status, repaired.output).toBe(0);
    expect(JSON.parse(readFileSync(join(cacheDir, cacheFile!), "utf8")).version).toBe(1);
  });
});

describe("starter release snapshot payment adapter word allowance", () => {
  it("counts exact approved starterWords lines wrapped inside a release snapshot and refuses unapproved occurrences", () => {
    const adapter = String.fromCharCode(115, 116, 114, 105, 112, 101);
    const titleAdapter = String.fromCharCode(83) + adapter.slice(1);
    const snapshotPath = "examples/neutral-store/release-inputs/openlup-core-v1.16.0/snapshot.json";
    const approvedExclusive = `import { ${adapter}PaymentCapabilities } from '@openlup/platform/payments/${adapter}';\n`;
    const approvedTax = `import { make${titleAdapter}TaxRequestDigest } from '@openlup/platform/tax/${adapter}';\n`;

    const validSnapshot = JSON.stringify({
      version: 1,
      files: {
        "host/us-exclusive-tax.ts": approvedExclusive,
        "host/tax-transactions.ts": approvedTax,
        "host/other.ts": `// unrelated ${adapter} mention\n`,
      },
    });
    expect(allowedPaymentAdapterWords(snapshotPath, validSnapshot)).toBe(2);

    const extraUnapprovedSnapshot = JSON.stringify({
      version: 1,
      files: {
        "host/us-exclusive-tax.ts": `${approvedExclusive}// extra ${adapter} mention\n`,
        "host/tax-transactions.ts": approvedTax,
      },
    });
    expect(allowedPaymentAdapterWords(snapshotPath, extraUnapprovedSnapshot)).toBe(2);
    expect(allowedPaymentAdapterWords(snapshotPath, "{not json")).toBe(0);
    expect(allowedPaymentAdapterWords(snapshotPath, JSON.stringify({ version: 1 }))).toBe(0);

    // Unicode escape smuggling inside snapshot.json (values, keys, or nested package.json) must not mint allowances.
    const rest = adapter.slice(1);
    const cap = String.fromCharCode(80, 97, 121, 109, 101, 110, 116, 67, 97, 112, 97, 98, 105, 108, 105, 116, 105, 101, 115);
    const escapedImport = `import { \\u0073${rest}${cap} } from '@openlup/platform/payments/\\u0073${rest}';\\n`;
    const smuggledValue = `{"version":"1.16.0","files":{"host/us-exclusive-tax.ts":"${escapedImport}","host/evil.ts":"// ${adapter}\\n"}}`;
    expect(allowedPaymentAdapterWords(snapshotPath, smuggledValue)).toBe(0);
    const smuggledKey = `{"version":"1.16.0","files":{"host/us-exclusive-tax\\u002ets":"${approvedExclusive.replace("\n", "\\n")}"}}`;
    expect(allowedPaymentAdapterWords(snapshotPath, smuggledKey)).toBe(0);
    const duplicateKey = `{"version":"1.16.0","files":{"host/us-exclusive-tax.ts":"","host/us-exclusive-tax\\u002ets":""}}`;
    expect(() => allowedPaymentAdapterWords(snapshotPath, duplicateKey)).toThrow(/duplicate JSON key/);
    const pkgEscapedRaw = JSON.stringify({
      version: "1.16.0",
      files: {
        "package.json": `{\n  "providerQualification": { "dependencies": { "\\u0073${rest}": "22.5.0" } },\n  "x": "      \\"${adapter}\\": \\"22.5.0\\""\n}`,
      },
    });
    expect(allowedPaymentAdapterWords(snapshotPath, pkgEscapedRaw)).toBe(0);
  });
});

describe("bounded Git tree transport", () => {
  const bytes = Buffer.from([0, 10, 255]);
  const oid = createHash("sha1").update("blob 3\0").update(bytes).digest("hex");
  const entry = "100644 blob " + oid + "    3\t";
  const frame = Buffer.concat([Buffer.from(oid + " blob 3\n"), bytes, Buffer.from("\n")]);
  const invoke = vi.mocked(execFileSync);
  afterEach(() => { invoke.mockClear(); });

  it("counts framing and retains duplicate objects at distinct paths across batches", () => {
    invoke.mockReturnValueOnce(Buffer.from(entry + "a\0" + entry + "b\tc\0" + entry + "d\0"))
      .mockReturnValueOnce(Buffer.concat([frame, frame])).mockReturnValueOnce(frame);
    expect([...treeBytes("HEAD", frame.length * 2)]).toEqual([["a", bytes], ["b\tc", bytes], ["d", bytes]]);
    expect(invoke.mock.calls.slice(-3).map(call => call[0])).toEqual([SYSTEM_GIT, SYSTEM_GIT, SYSTEM_GIT]);
    expect(invoke.mock.calls.slice(-2).map(call => call[2])).toMatchObject([
      { input: oid + "\n" + oid + "\n" }, { input: oid + "\n" },
    ]);
  });

  it("reports the offending path before requesting a single blob over the hard limit", () => {
    invoke.mockReturnValueOnce(Buffer.from("100755 blob " + oid + " 268435456\tlarge-file\0"));
    expect(() => treeBytes("HEAD")).toThrow(/exceeds Git buffer including framing: .*large-file/);
    expect(invoke.mock.calls.at(-1)?.[1]).toContain("ls-tree");
  });

  it("retains executable blobs above the batch target and rejects symlinks", () => {
    invoke.mockReturnValueOnce(Buffer.from(entry.replace("100644", "100755") + "cmd\0")).mockReturnValueOnce(frame);
    expect([...treeBytes("HEAD", 1)]).toEqual([["cmd", bytes]]);
    invoke.mockReturnValueOnce(Buffer.from(entry.replace("100644", "120000") + "link\0"));
    expect(() => treeBytes("HEAD")).toThrow(/unsupported Git inventory object/);
  });

  it("fails closed on truncated inventory and duplicate paths", () => {
    for (const inventory of [entry + "a", entry + "a\0" + entry + "a\0"]) {
      invoke.mockReturnValueOnce(Buffer.from(inventory));
      expect(() => treeBytes("HEAD")).toThrow(/inventory/);
    }
  });

  it("rejects malformed or corrupted final batches even after a valid oversized singleton", () => {
    for (const bad of [frame.subarray(1), frame.subarray(0, -1), Buffer.concat([frame, bytes]), Buffer.concat([frame.subarray(0, -4), Buffer.from("abc\n")])]) {
      invoke.mockReturnValueOnce(Buffer.from(entry + "a\0" + entry + "b\0")).mockReturnValueOnce(frame).mockReturnValueOnce(bad);
      expect(() => treeBytes("HEAD", 1)).toThrow(/inventory blob|blob transport/);
    }
  });
});

describe("cold neutrality partitions", () => {
  it("preserves global counts, binary order and path keys across the split", async () => {
    const files = new Map([
      ["a.md", Buffer.from(debt)], ["b", Buffer.from([0])],
      ["c", Buffer.from([255])], ["d.md", Buffer.from(debt)],
    ]);
    const serial = scanSnapshots(files);
    expect(serial.binary).toEqual(["b", "c"]);
    expect(Object.keys(serial.rows)).toHaveLength(2);
    expect(JSON.stringify(await scanInventory(files, 2, 1))).toBe(JSON.stringify(serial));
    expect(await scanInventory(files, 1, 1)).toEqual(serial);
  });

  it("rejects a worker that exits unsuccessfully after sending its result without publishing a cache", () => {
    const { root, base } = installed();
    const cacheDir = mkdtempSync(join(tmpdir(), "openlup-neutrality-failed-"));
    fixtures.push(cacheDir);
    // Exercise the standalone CLI on a small fixture even on a single-core runner.
    const script = "scripts/public-ci-neutrality.mjs";
    const source = readFileSync(join(root, script), "utf8");
    put(root, script, source.replace("slots = availableParallelism(), threshold = 64 * 1024 * 1024", "slots = 2, threshold = 1")
      + "\nif (!isMainThread) process.exitCode = 1;\n");
    const result = cliWithEnv(root, base, { OPENLUP_NEUTRALITY_CACHE_DIR: cacheDir });
    expect(result.status).toBe(1);
    expect(result.output).toContain("neutrality worker failed");
    expect(readdirSync(cacheDir)).toEqual([]);
  });
});
