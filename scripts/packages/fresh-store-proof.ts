/**
 * A fresh store survives a real change. From the packed packages this creates a store, changes its brand,
 * products, prices and market, adds two recipes of the public catalogue and runs the commands that an adopter runs.
 * The recipe commits are pinned where the workflow checks the catalogue out, in published-tree-ci.yml.
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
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

export async function proveFreshStore(application: string, catalogues: Catalogues): Promise<void> {
  // A starter variable from the caller's shell, such as the database credential flag, must not change the created store.
  const environment = Object.fromEntries(Object.entries(isolatedConsumerEnv()).filter(([name]) => !name.startsWith("OPENLUP_STARTER_")));
  const run = (command: string, args: string[]) => {
    const child = spawnSync(command, args, { cwd: application, env: environment,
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
