/**
 * A fresh store survives a real change. From the packed packages this creates a store, changes its brand,
 * products, prices and market, adds two recipes of the public catalogue and runs the commands that an adopter runs.
 * The recipe commits are pinned where the workflow checks the catalogue out, in published-tree-ci.yml.
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { env as processEnvironment } from "node:process";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { applyChangedStore } from "../../examples/neutral-store/test/fixtures/changed-store.ts";
import { prepareStarterCandidate } from "./exact-set-qualification.mjs";
import { isolatedConsumerEnv } from "./pack-manifest-input.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));
export const RECIPES = {
  // The store's shipping file imports this one, so the host loads it when it starts.
  ts: { id: "shipping/easypost", variable: "OPENLUP_RECIPES_TS", nativeLoad: "loads" },
  js: { id: "communications/postmark", variable: "OPENLUP_RECIPES_JS", nativeLoad: "failed" },
} as const;
export type Catalogues = Record<keyof typeof RECIPES, string>;

/** A missing catalogue is an error, never a skip. */
export function readCatalogues(environment: NodeJS.ProcessEnv): Catalogues {
  const read = ({ variable }: { variable: string }) => {
    const directory = environment[variable];
    if (directory && existsSync(join(directory, "index.json"))) return resolve(directory);
    throw new Error(`${variable} ${directory ? `names ${directory}, which has no index.json` : "is not set"}. Set it to a checkout of `
      + "https://github.com/openlup/recipes at the commit that .github/workflows/published-tree-ci.yml pins for it.");
  };
  return { ts: read(RECIPES.ts), js: read(RECIPES.js) };
}

/** Starts the store without a database, as `npm start` does, and stops it. */
async function proveHost(application: string, environment: NodeJS.ProcessEnv): Promise<void> {
  const host = spawn(process.execPath, ["--experimental-strip-types", "host/server.ts", "--port", "0"],
    { cwd: application, env: environment, stdio: ["ignore", "pipe", "inherit"], timeout: 60_000 });
  const closed = new Promise<number | null>(done => host.once("close", done));
  try {
    let origin: string | undefined;
    for await (const line of createInterface({ input: host.stdout })) {
      origin = /^Neutral store local candidate: (http:\/\/127\.0\.0\.1:\d+)$/u.exec(line)?.[1];
      if (origin) break;
    }
    assert(origin, "The host stopped before it listened");
    const response = await fetch(`${origin}/api/config`, { signal: AbortSignal.timeout(10_000) });
    assert.equal(response.status, 200);
    const { config } = await response.json() as { config: { brand: { name: string } } };
    assert.equal(config.brand.name, "Harbor Goods");
  } finally { host.kill("SIGTERM"); }
  assert.equal(await closed, 0, "The host must stop cleanly");
}

export interface CatalogueIndexEntry {
  readonly id: string;
  readonly manifestPath: string;
  readonly openlupPlatformRange: string;
  readonly testedAgainstPlatformVersion: string;
  readonly contractImports?: readonly string[];
}

export interface EnumeratedCatalogueSummary {
  readonly count: number;
  readonly ids: readonly string[];
  readonly ranges: Readonly<Record<string, number>>;
}

function discoverDiskRecipeIds(catalogueDir: string): string[] {
  const found: string[] = [];
  for (const domain of readdirSync(catalogueDir, { withFileTypes: true })) {
    if (!domain.isDirectory() || domain.name.startsWith(".") || domain.name === "node_modules" || domain.name === "scripts" || domain.name === "schema") continue;
    const domainDir = join(catalogueDir, domain.name);
    for (const provider of readdirSync(domainDir, { withFileTypes: true })) {
      if (!provider.isDirectory() || provider.name.startsWith(".")) continue;
      if (existsSync(join(domainDir, provider.name, "recipe.json"))) found.push(`${domain.name}/${provider.name}`);
    }
  }
  return found.sort();
}

/** Verifies every enumerated recipe in a pinned catalogue and loads all server entries natively against the store's packages. */
export function verifyEnumeratedCatalogue(
  catalogueDir: string,
  application: string,
  run: (command: string, args: string[], cwd?: string) => string,
): EnumeratedCatalogueSummary {
  const index = JSON.parse(readFileSync(join(catalogueDir, "index.json"), "utf8")) as {
    schemaVersion?: number;
    recipes?: CatalogueIndexEntry[];
  };
  assert.equal(index.schemaVersion, 1, "Catalogue index.json must use schemaVersion 1");
  assert(Array.isArray(index.recipes) && index.recipes.length > 0, "Catalogue index.json must enumerate recipes");
  const seen = new Set<string>();
  const ranges: Record<string, number> = {};
  const entries: { id: string; serverEntry: string; recipeDir: string }[] = [];
  for (const entry of index.recipes) {
    assert(!seen.has(entry.id), `Duplicate recipe id in index.json: ${entry.id}`);
    assert.match(entry.id, /^[a-z][a-z0-9-]*\/[a-z][a-z0-9-]*$/u, `Invalid recipe id: ${entry.id}`);
    seen.add(entry.id);
    const manifestPath = resolve(catalogueDir, entry.manifestPath);
    assert(manifestPath.startsWith(`${resolve(catalogueDir)}/`), `Manifest path escapes catalogue for ${entry.id}`);
    assert(existsSync(manifestPath), `Missing manifest for ${entry.id}: ${entry.manifestPath}`);
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
      id: string;
      openlupPlatformRange: string;
      testedAgainstPlatformVersion: string;
      files: { serverEntry: string; allFiles: string[] };
    };
    assert.equal(manifest.id, entry.id, `Manifest id mismatch for ${entry.id}`);
    assert.equal(typeof entry.openlupPlatformRange, "string", `Missing openlupPlatformRange for ${entry.id}`);
    assert.equal(manifest.openlupPlatformRange, entry.openlupPlatformRange, `openlupPlatformRange drift for ${entry.id}`);
    assert.equal(manifest.testedAgainstPlatformVersion, entry.testedAgainstPlatformVersion, `testedAgainstPlatformVersion drift for ${entry.id}`);
    const recipeDir = dirname(manifestPath);
    for (const rel of manifest.files.allFiles) {
      const abs = resolve(recipeDir, rel);
      assert(abs.startsWith(`${recipeDir}/`), `Declared file escapes recipe directory for ${entry.id}: ${rel}`);
      assert(existsSync(abs), `Missing declared file ${entry.id}/${rel}`);
    }
    const serverEntryAbs = resolve(recipeDir, manifest.files.serverEntry);
    assert(serverEntryAbs.startsWith(`${recipeDir}/`), `serverEntry escapes recipe directory for ${entry.id}: ${manifest.files.serverEntry}`);
    assert(existsSync(serverEntryAbs), `Missing serverEntry for ${entry.id}`);
    for (const specifier of entry.contractImports ?? []) assert(specifier.startsWith("@openlup/"), `Non-platform contractImport in ${entry.id}: ${specifier}`);
    ranges[entry.openlupPlatformRange] = (ranges[entry.openlupPlatformRange] ?? 0) + 1;
    entries.push({ id: entry.id, serverEntry: manifest.files.serverEntry, recipeDir });
  }
  const indexIds = [...seen].sort();
  assert.deepEqual(discoverDiskRecipeIds(catalogueDir), indexIds, "Catalogue index.json does not match on-disk recipes");
  // Resolve @openlup/* from the store's packed node_modules inside an isolated temp directory.
  const sandbox = mkdtempSync(join(tmpdir(), "openlup-recipe-load-"));
  try {
    symlinkSync(join(application, "node_modules"), join(sandbox, "node_modules"), "dir");
    const targets = entries.map(({ id, serverEntry, recipeDir }) => {
      const copyDir = join(sandbox, ...id.split("/"));
      cpSync(recipeDir, copyDir, { recursive: true });
      return { id, url: pathToFileURL(join(copyDir, serverEntry)).href };
    });
    const probe = `const failed = [];
for (const { id, url } of ${JSON.stringify(targets)}) {
  try { await import(url); } catch (error) { failed.push(id + ": " + (error?.code ?? "") + " " + (error?.message ?? error)); }
}
console.log(JSON.stringify(failed));`;
    const output = run(process.execPath, ["--experimental-strip-types", "--input-type=module", "--eval", probe], sandbox);
    const failed = JSON.parse(output) as string[];
    assert.deepEqual(failed, [], `Enumerated recipe native load failed: ${failed.join("; ")}`);
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
  return { count: indexIds.length, ids: indexIds, ranges };
}

function runOpenlupCli(openlupBin: string, args: string[], cwd: string, environment: NodeJS.ProcessEnv): { status: number | null; stdout: string; stderr: string } {
  const child = spawnSync(process.execPath, [openlupBin, ...args], { cwd, env: environment, encoding: "utf8", timeout: 120_000, maxBuffer: 16 * 1024 * 1024 });
  if (child.error) throw child.error;
  return { status: child.status, stdout: child.stdout ?? "", stderr: child.stderr ?? "" };
}

/** Proves compatible plan success and pre-write refusal across plan, add (with and without --verify), and verify. */
export function proveVersionRangeRefusal(
  application: string,
  catalogueDir: string,
  recipeId: string,
  environment: NodeJS.ProcessEnv,
): void {
  const index = JSON.parse(readFileSync(join(catalogueDir, "index.json"), "utf8")) as { recipes: CatalogueIndexEntry[] };
  const entry = index.recipes.find(item => item.id === recipeId);
  assert(entry, `Recipe ${recipeId} missing from catalogue index.json`);
  const platformPkgDir = resolve(application, "node_modules/@openlup/platform");
  const platformPkg = JSON.parse(readFileSync(join(platformPkgDir, "package.json"), "utf8")) as { version: string; bin?: { openlup?: string } };
  const installedVersion = platformPkg.version;
  const openlupBin = resolve(platformPkgDir, platformPkg.bin?.openlup ?? "src/lifecycle/openlup.mjs");
  assert(openlupBin.startsWith(`${platformPkgDir}/`), `openlup bin escapes @openlup/platform: ${openlupBin}`);
  assert(existsSync(openlupBin), `Missing openlup CLI entry: ${openlupBin}`);

  // 1. Compatible recipe plan succeeds on the changed US store.
  const compatible = runOpenlupCli(openlupBin, ["recipe", "plan", recipeId, "--catalog", catalogueDir, "--json"], application, environment);
  assert.equal(compatible.status, 0, compatible.stdout || compatible.stderr);
  assert.equal((JSON.parse(compatible.stdout) as { state: string }).state, "complete");

  // 2. A recipe declaring a higher minimum compatible version refuses before mutating the store.
  const scratch = mkdtempSync(join(tmpdir(), "openlup-recipe-refusal-"));
  const incompatibleRange = "^99.0.0";
  try {
    const recipeSrc = dirname(join(catalogueDir, entry.manifestPath));
    const recipeCopy = join(scratch, ...recipeId.split("/"));
    mkdirSync(dirname(recipeCopy), { recursive: true });
    cpSync(recipeSrc, recipeCopy, { recursive: true });
    const manifest = JSON.parse(readFileSync(join(recipeCopy, "recipe.json"), "utf8")) as Record<string, unknown>;
    manifest.openlupPlatformRange = incompatibleRange;
    writeFileSync(join(recipeCopy, "recipe.json"), `${JSON.stringify(manifest, null, 2)}\n`);
    writeFileSync(join(scratch, "index.json"), `${JSON.stringify({
      schemaVersion: 1,
      recipes: [{ ...entry, openlupPlatformRange: incompatibleRange }],
    }, null, 2)}\n`);

    const adaptersRoot = join(application, "owned/adapters");
    const indexPath = join(adaptersRoot, "index.json");
    const provPath = join(adaptersRoot, ".openlup-provenance.json");
    const beforeIndex = existsSync(indexPath) ? readFileSync(indexPath, "utf8") : undefined;
    const beforeProv = existsSync(provPath) ? readFileSync(provPath, "utf8") : undefined;
    const beforeEntries = existsSync(adaptersRoot) ? readdirSync(adaptersRoot).sort() : undefined;
    const assertUnmutated = (dest: string) => {
      assert.equal(existsSync(dest), false, `Refused command mutated destination: ${dest}`);
      assert.equal(existsSync(`${dest}.provenance.json`), false, `Refused command wrote sibling provenance: ${dest}.provenance.json`);
      assert.deepEqual(existsSync(adaptersRoot) ? readdirSync(adaptersRoot).sort() : undefined, beforeEntries, "Refused command mutated owned/adapters entries");
      assert.equal(existsSync(indexPath) ? readFileSync(indexPath, "utf8") : undefined, beforeIndex, "Refused command mutated owned/adapters/index.json");
      assert.equal(existsSync(provPath) ? readFileSync(provPath, "utf8") : undefined, beforeProv, "Refused command mutated provenance ledger");
    };

    const plan = runOpenlupCli(openlupBin, ["recipe", "plan", recipeId, "--catalog", scratch, "--json"], application, environment);
    assert.equal(plan.status, 1, plan.stdout);
    const planReport = JSON.parse(plan.stdout) as { conflicts: { code: string }[] };
    assert(planReport.conflicts.some(c => c.code === "OPENLUP_E_RECIPE_PLAN_PLATFORM_CONFLICT"), plan.stdout);
    assertUnmutated(join(adaptersRoot, "refused-plan"));

    for (const extra of [[], ["--verify"], ["--force"], ["--allow-unverified"]] as const) {
      const tag = extra.length ? extra[0]!.slice(2) : "plain";
      const dest = join(adaptersRoot, recipeId.split("/")[0]!, `refused-${tag}`);
      const added = runOpenlupCli(openlupBin, ["recipe", "add", recipeId, "--dest", dest, "--catalog", scratch, ...extra, "--json"], application, environment);
      assert.equal(added.status, 1, added.stdout);
      const addReport = JSON.parse(added.stdout) as { state: string; installedPlatformVersion: string; requiredPlatformRange: string; findings: { code: string }[] };
      assert.equal(addReport.state, "refused", added.stdout);
      assert.equal(addReport.installedPlatformVersion, installedVersion, added.stdout);
      assert.equal(addReport.requiredPlatformRange, incompatibleRange, added.stdout);
      assert.equal(addReport.findings[0]?.code, "OPENLUP_E_RECIPE_PLATFORM_RANGE", added.stdout);
      assertUnmutated(dest);
    }

    const verified = runOpenlupCli(openlupBin, ["recipe", "verify", recipeCopy, "--skip-tests", "--skip-typecheck", "--json"], application, environment);
    assert.equal(verified.status, 1, verified.stdout);
    const verifyReport = JSON.parse(verified.stdout) as { findings: { code: string }[] };
    assert(verifyReport.findings.some(f => f.code === "OPENLUP_E_RECIPE_PLATFORM_RANGE"), verified.stdout);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

export async function proveFreshStore(application: string, catalogues: Catalogues): Promise<void> {
  // A starter variable from the caller's shell, such as the database credential flag, must not change the created store.
  const environment = Object.fromEntries(Object.entries(isolatedConsumerEnv()).filter(([name]) => !name.startsWith("OPENLUP_STARTER_")));
  const run = (command: string, args: string[], cwd = application) => {
    const child = spawnSync(command, args, { cwd, env: environment,
      encoding: "utf8", timeout: 300_000, maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "inherit"] });
    if (child.status === 0) return child.stdout;
    process.stdout.write(child.stdout ?? "");
    throw child.error ?? new Error(`${command} ${args.join(" ")} ended with ${child.signal ?? `exit code ${child.status}`}`);
  };
  const step = async (name: string, work: () => unknown) => {
    const started = performance.now();
    try { await work(); } catch (error) { throw new Error(`Fresh store proof failed: ${name}`, { cause: error }); }
    console.log(`Fresh store proof: ${name}, ${((performance.now() - started) / 1000).toFixed(1)} s`);
  };

  let assertManagedUnchanged = () => {};
  await step("change the store", () => { assertManagedUnchanged = applyChangedStore(application); });
  // The provider recipe guide asks for Vitest. Use the version that this repository locks.
  const vitest = JSON.parse(readFileSync(join(root, "package-lock.json"), "utf8")).packages["node_modules/vitest"].version;
  await step("install Vitest", () => run("npm", ["install", "--save-dev", `vitest@${vitest}`, "--ignore-scripts", "--prefer-offline", "--no-audit", "--fund=false"]));
  await step("verify full enumerated pinned recipe inventory loads in plain Node", () => {
    const summary = verifyEnumeratedCatalogue(catalogues.ts, application, run);
    assert(summary.ids.includes(RECIPES.ts.id), `Enumerated catalogue missing ${RECIPES.ts.id}`);
    console.log(`Fresh store proof: enumerated ${summary.count} pinned recipes, ranges=${JSON.stringify(summary.ranges)}`);
  });
  for (const kind of ["ts", "js"] as const) {
    const { id, nativeLoad } = RECIPES[kind];
    await step(`add ${id}`, () => run("npx", ["--no", "--", "openlup", "recipe", "add", id, "--catalog", catalogues[kind]]));
    await step(`verify ${id} with .${kind} imports`, () => {
      const report = JSON.parse(run("npx", ["--no", "--", "openlup", "recipe", "verify", `owned/adapters/${id}`, "--json"]));
      assert.equal(report.state, "satisfied");
      assert.equal(report.stages.nativeLoad.state, nativeLoad, JSON.stringify(report.stages.nativeLoad));
      if (kind === "js") assert.match(report.stages.nativeLoad.output, /ERR_MODULE_NOT_FOUND/u);
    });
  }
  await step("prove compatible plan success and pre-write older-version refusal", () => {
    proveVersionRangeRefusal(application, catalogues.ts, RECIPES.ts.id, environment);
  });
  await step("import the .ts recipe from an owned file", () => {
    const owned = join(application, "owned/quote-shipping.ts");
    writeFileSync(owned, `${readFileSync(owned, "utf8")}\nexport { createEasyPostCarrierRateAdapter } from './adapters/${RECIPES.ts.id}/server/index.ts';\n`);
    run(process.execPath, ["--experimental-strip-types", "--input-type=module", "--eval",
      "import { createEasyPostCarrierRateAdapter as create } from './owned/quote-shipping.ts'; if (typeof create !== 'function') process.exit(1);"]);
  });
  await step("npm test", () => run("npm", ["test"]));
  await step("npm run typecheck", () => run("npm", ["run", "typecheck"]));
  await step("npm run build", () => run("npm", ["run", "build"]));
  await step("start and stop the host", () => proveHost(application, environment));
  await step("no managed file changed", () => assertManagedUnchanged());
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { values } = parseArgs({ options: { packages: { type: "string" }, "expected-commit": { type: "string" } } });
  assert(values.packages && values["expected-commit"], "Usage: fresh-store-proof.ts --packages <directory> --expected-commit <full commit>");
  const catalogues = readCatalogues(processEnvironment);
  const scratch = mkdtempSync(join(tmpdir(), "openlup-fresh-store-"));
  const started = performance.now();
  try {
    const { application } = prepareStarterCandidate(values["expected-commit"], join(resolve(values.packages), "packages-manifest.json"), scratch);
    console.log(`Fresh store proof: create the store, ${((performance.now() - started) / 1000).toFixed(1)} s`);
    await proveFreshStore(application, catalogues);
    console.log(`Fresh store proof PASS: ${((performance.now() - started) / 1000).toFixed(1)} s`);
  } finally { rmSync(scratch, { recursive: true, force: true }); }
}
