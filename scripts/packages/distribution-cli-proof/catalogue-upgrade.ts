/** Catalogue upgrade, care-journey reconciliation, and installed browser replay proofs. */
import assert from "node:assert/strict";
import { execFileSync, spawnSync, type ExecFileSyncOptionsWithStringEncoding } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { isolatedConsumerEnv } from "../pack-manifest-input.ts";

export const retiredCatalogueFile = "owned/catalogue.json";
const catalogueScripts = {
  "catalogue:check": "openlup catalogue check --packs ./owned/catalogue.json --json",
  "catalogue:check:source": "openlup catalogue project --trusted-packs ./owned/catalogue.ts --json",
} as const;
export function readStarterScripts(bytes: string | undefined): Record<string, unknown> {
  return bytes === undefined ? {} : JSON.parse(bytes).scripts ?? {};
}

export function proveStarterCatalogueWrappers(app: string, scratch: string,
  manifest = readFileSync(join(app, "package.json"), "utf8")): void {
  const scripts = readStarterScripts(readFileSync(join(app, "package.json"), "utf8"));
  const expectedScripts = readStarterScripts(manifest);
  for (const [script, expected] of Object.entries(catalogueScripts)) {
    if (!Object.hasOwn(expectedScripts, script)) {
      assert(!Object.hasOwn(scripts, script), `unexpected starter catalogue script: ${script}`);
      continue;
    }
    const command = scripts[script];
    assert(typeof command === "string" && command === expected, `unexpected starter catalogue script: ${script}`);
    const [, ...args] = command.split(" ");
    const report = JSON.parse(execFileSync(process.execPath, [realpathSync(join(app, "node_modules/.bin/openlup")), ...args], {
      cwd: app, encoding: "utf8", env: { ...isolatedConsumerEnv(), TMPDIR: scratch, TMP: scratch, TEMP: scratch },
    }));
    assert.equal(report.command, script.endsWith(":source") ? "catalogue project" : "catalogue check");
    assert.equal(report.exitCode, 0);
  }
  const apply = "catalogue:apply";
  if (Object.hasOwn(expectedScripts, apply)) assert.equal(scripts[apply], "./lifecycle catalogue apply");
  else assert(!Object.hasOwn(scripts, apply), "unexpected starter catalogue apply wrapper");
}

export function retiresStarterCatalogue(from: string | undefined, to: string | undefined): boolean {
  const previous = readStarterScripts(from), next = readStarterScripts(to);
  return previous["catalogue:check"] === catalogueScripts["catalogue:check"] &&
    !Object.hasOwn(next, "catalogue:check") && next["catalogue:check:source"] === catalogueScripts["catalogue:check:source"];
}

export const starterCatalogueFile = "owned/catalogue.ts";
export function reconcileStarterCatalogue130(previous: string, target: string): string {
  const registry = "export const catalogDraftRegistry = createCatalogProductTypeRegistry(types);";
  const declarations = target.slice(target.indexOf("const pack = "));
  assert(previous.includes(registry) && !previous.includes("export const catalogueConformance")
    && declarations.startsWith("const pack = ") && declarations.includes("export const catalogueConformance"),
    "starter_catalogue_owned_module_reconciliation_required");
  return previous.replace(registry, `import type { CatalogPackInput } from '@openlup/platform/catalog';\n\n${declarations.trimEnd()}`);
}

export function assertStarterCatalogueAdmission(app: string, code: string, expectedQueries: number, hasAdopterPack = false): void {
  execFileSync(process.execPath, ["--input-type=module", "-e", `
    import assert from 'node:assert/strict';
    import { readFileSync } from 'node:fs';
    import { applyDemoSeed } from './installation/install.ts';
    import { configurations } from './owned/store.config.ts';
    let queries = 0;
    const connection = { async query(sql) {
      queries++;
      return { rows: sql.startsWith('SELECT session_user') ? [{ login: 'runtime', role: 'runtime' }] : [] };
    } };
    await assert.rejects(applyDemoSeed(Object.values(configurations)[0], {
      connection, installRole: 'installer', runtimeRole: 'runtime',
      catalogueRules: ${hasAdopterPack ? "readFileSync('owned/catalogue-rules.cjs')" : 'undefined'},
    }), { code: ${JSON.stringify(code)} });
    assert.equal(queries, ${expectedQueries});
  `], { cwd: app, env: isolatedConsumerEnv(), stdio: "pipe", timeout: 30_000 });
}

export function convertStarterCatalogue130(app: string, target: string): Buffer {
  const path = join(app, starterCatalogueFile);
  const converted = Buffer.from(reconcileStarterCatalogue130(
    readFileSync(path, "utf8"), readFileSync(join(target, starterCatalogueFile), "utf8")));
  writeFileSync(path, converted);
  return converted;
}

export function proveStarterCatalogue130(app: string, target: string): void {
  assertStarterCatalogueAdmission(app, "starter_catalogue_pack_invalid", 0);
  convertStarterCatalogue130(app, target);
  assertStarterCatalogueAdmission(app, "starter_seed_runtime_role_forbidden", 3);
}

export const starterCareJourney = "browser/acquisition.spec.ts";
export const starterCareWitness = "ask_first_offer_only_after_yes";
export const careAccount = "client/pages/account.ts";
export const careCopy = "owned/copy.ts";
export const careSettings = "owned/renewal.config.ts";
export function needsStarterCareUpgrade(from: string, to: string): boolean {
  const oldJourney = join(from, starterCareJourney), newJourney = join(to, starterCareJourney);
  return existsSync(join(to, careCopy)) && existsSync(newJourney)
    && readFileSync(newJourney, "utf8").includes(starterCareWitness)
    && !(existsSync(oldJourney) && readFileSync(oldJourney, "utf8").includes(starterCareWitness));
}

export function mergeStarterCareFile(directory: string, previous: Buffer, local: Buffer, candidate: Buffer,
  conflict = "starter_care_upgrade_manual_reconciliation_required") {
  const merge = mkdtempSync(join(directory, "care-reconcile-"));
  try {
    for (const [name, bytes] of [["local", local], ["from", previous], ["to", candidate]] as const) writeFileSync(join(merge, name), bytes);
    const result = spawnSync("/usr/bin/git", ["merge-file", "-p", "local", "from", "to"], {
      cwd: merge,
      env: { ...isolatedConsumerEnv(), PATH: "/usr/bin:/bin" },
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, conflict);
    return result.stdout;
  } finally { rmSync(merge, { recursive: true, force: true }); }
}

// Only called on disposable, freshly extracted predecessors before fixture customization.
export function captureBriefUpgrade(app: string, from: string, to: string) {
  if (from !== "1.23.0" || !/^1\.24\.0(?:-candidate\.[a-f0-9]{12})?$/u.test(to)) return;
  const baseline = ["owned/acquisition-policy.ts", "owned/brief-store.ts", "owned/store.config.ts"]
    .map(path => ({ path, previous: readFileSync(join(app, path)) }));
  return {
    baseline,
    reconcile(workspace: string, target: string) {
      // A conflict in any file must stop the entire reconciliation before writing.
      const changes = baseline.map(({ path, previous }) => ({
        path, bytes: mergeStarterCareFile(workspace, previous, readFileSync(join(app, path)), readFileSync(join(target, path)),
          `starter_brief_upgrade_manual_reconciliation_required: ${path}`),
      }));
      for (const { path, bytes } of changes) writeFileSync(join(app, path), bytes);
      return changes;
    },
  };
}

export type CatalogueBrowser = {
  reference: string;
  localImage?: string | undefined;
  containerArguments(app: string, reference: string, name: string, localImage?: string, mounts?: string[]): string[];
};

const catalogueBrowserReadiness = "/catalogue-browser-readiness";
const catalogueBrowserResult = catalogueBrowserReadiness + "/result.json";
const launchCatalogueBrowser = `
  const { renameSync, writeFileSync } = require("node:fs");
  const report = value => {
    writeFileSync("${catalogueBrowserResult}.tmp", JSON.stringify(value), { mode: 0o600 });
    renameSync("${catalogueBrowserResult}.tmp", "${catalogueBrowserResult}");
  };
  Promise.resolve().then(() => {
    const { chromium } = require("playwright");
    return chromium.launchServer({ host: "127.0.0.1", timeout: 10_000 });
  }).then(server => {
    report({ endpoint: server.wsEndpoint() });
  }, error => {
    report({ error: String(error) });
    setTimeout(() => process.exit(1), 25_000);
  });
`;
const readCatalogueBrowser = `
  const { existsSync, readFileSync } = require("node:fs");
  const { setTimeout: sleep } = require("node:timers/promises");
  (async () => {
    const deadline = Date.now() + 20_000;
    while (!existsSync("${catalogueBrowserResult}")) {
      if (Date.now() >= deadline) return process.stdout.write(JSON.stringify("deadline"));
      await sleep(100);
    }
    process.stdout.write(readFileSync("${catalogueBrowserResult}", "utf8"));
  })().catch(error => { console.error(error.message); process.exitCode = 1; });
`;

function refuseCatalogueBrowser(code: string, cause?: unknown): never {
  throw Object.assign(new Error(code, { cause }), { code });
}

/** Exercise the installed recipe on the upgraded app with its target package bytes. */
export function proveInstalledCatalogueUpgrade(app: string, preservedHashes: Record<string, string>, browser?: CatalogueBrowser,
  run: (file: string, args: readonly string[], options: ExecFileSyncOptionsWithStringEncoding) => string = execFileSync,
  migratedPort?: string) {
  const lockfile = join(app, "package-lock.json");
  const retained = readFileSync(lockfile);
  const lock = JSON.parse(retained.toString("utf8"));
  const artifacts: string[] = [];
  let lockRemapped = false, container: string | undefined, failure: { error: unknown } | undefined;
  let readinessDirectory: string | undefined;
  const options = { cwd: app, env: { ...isolatedConsumerEnv(), OPENLUP_STARTER_CATALOGUE_RECIPE_APP: app,
    OPENLUP_STARTER_CATALOGUE_RECIPE_HASHES: JSON.stringify(preservedHashes) },
    stdio: "pipe" as const, encoding: "utf8" as const,
    timeout: 600_000, maxBuffer: 8 * 1024 * 1024 };
  try {
    for (const name of ["core", "outbox", "platform"]) {
      const entry = lock.packages["node_modules/@openlup/" + name];
      assert(typeof entry?.resolved === "string", "Catalogue recipe is missing an installed dependency");
      if (!entry.resolved.startsWith("file:")) continue;
      const bytes = readFileSync(resolve(app, entry.resolved.slice(5)));
      assert.equal("sha512-" + createHash("sha512").update(bytes).digest("base64"), entry.integrity);
      const local = `artifacts/openlup-${name}.tgz`, path = join(app, local);
      if (existsSync(path)) assert.deepEqual(readFileSync(path), bytes, "Catalogue recipe artifact differs from the target lock");
      else { writeFileSync(path, bytes, { flag: "wx" }); artifacts.push(path); }
      if (entry.resolved !== "file:" + local) {
        entry.resolved = "file:" + local;
        lockRemapped = true;
      }
    }
    if (lockRemapped) writeFileSync(lockfile, JSON.stringify(lock) + "\n");
    const recipeProject = "st1-pr2-recipe-" + randomBytes(6).toString("hex");
    const source = existsSync(join(app, "host/runtime-database.ts"))
      ? join(realpathSync(homedir()), ".local/state/openlup/neutral-store", recipeProject, "runtime-password") : undefined;
    const recipe = { ...options, env: { ...options.env, OPENLUP_STARTER_PORT: isolatedConsumerEnv().OPENLUP_STARTER_PORT ?? "4319",
      OPENLUP_STARTER_CATALOGUE_RECIPE_PROJECT: recipeProject } as NodeJS.ProcessEnv };
    const dockerOptions = { ...options, timeout: 30_000 };
    if (browser) {
      let url: URL | undefined;
      try {
        const name = "starter-catalogue-browser-" + randomBytes(6).toString("hex");
        readinessDirectory = mkdtempSync(join(tmpdir(), "openlup-catalogue-browser-"));
        const readinessMount = `type=bind,src=${realpathSync(readinessDirectory)},dst=${catalogueBrowserReadiness}`;
        const [action, ...args] = browser.containerArguments(app, browser.reference, name, browser.localImage, ["--mount", readinessMount]);
        container = name;
        if (source) {
          run("docker", [action!, "--detach", ...args, "sleep", "900"], dockerOptions);
          const mounts = JSON.parse(run("docker", ["inspect", "--format", "{{json .Mounts}}", name], dockerOptions));
          for (const mount of mounts) if (mount.Type === "bind") {
            const root = realpathSync(mount.Source);
            assert(!source.startsWith(root + "/") && source !== root, "Starter browser mount overlaps private state");
          }
          run("docker", ["exec", "-d", name, "node", "-e", launchCatalogueBrowser], dockerOptions);
        } else run("docker", [action!, "--detach", ...args, "node", "-e", launchCatalogueBrowser], dockerOptions);
        const readiness = JSON.parse(run("docker", ["exec", name, "node", "-e", readCatalogueBrowser], dockerOptions));
        if (readiness !== "deadline") {
          if (readiness?.error) throw new Error(readiness.error);
          const endpoint = typeof readiness?.endpoint === "string" ? URL.parse(readiness.endpoint) : null;
          assert(endpoint?.protocol === "ws:" && endpoint.hostname === "127.0.0.1" && endpoint.port && !endpoint.username && !endpoint.password,
            "Invalid catalogue browser endpoint");
          url = endpoint;
        }
      } catch (error) { refuseCatalogueBrowser("starter_catalogue_browser_startup_failed", error); }
      if (!url) refuseCatalogueBrowser("starter_catalogue_browser_server_not_ready");
      recipe.env.OPENLUP_STARTER_CATALOGUE_RECIPE_WS_ENDPOINT = url.href;
    } else {
      run(process.execPath, [realpathSync(join(app, "node_modules/.bin/playwright")), "install", "chromium"], options);
    }
    const result = run(process.execPath, ["--test", "--test-reporter=spec", "--test-name-pattern=^up_json_installed_starter_recipe$", "test/lifecycle.test.ts"], recipe);
    assert.match(result, /✔ up_json_installed_starter_recipe/u);
    if (source) {
      const freshMarker = "Fresh PostgreSQL temporary socket, rules, TCP transition and deny-only fallback PASS";
      const restartMarker = "Fresh PostgreSQL crash recovery with the stock deny-only fallback PASS";
      assert(result.includes(freshMarker) && result.includes(restartMarker), "Fresh PostgreSQL controls did not execute");
      console.log(freshMarker);
      console.log(restartMarker);
    }
    if (container && source) {
      assert.equal(realpathSync(source), source);
      const check = `const {openSync,closeSync}=require('node:fs'), {argv}=require('node:process');
        for(const path of argv.slice(1)) {
        try { closeSync(openSync(path,'r')); } catch (error) { if (['ENOENT','EACCES'].includes(error.code)) continue; throw error; }
        process.exit(2);
      } console.log('PASS');`;
      assert.equal(run("docker", ["exec", container, "timeout", "5", "node", "-e", check, source,
        "/run/secrets/starter_runtime_password"], { ...dockerOptions, timeout: 5000 }).trim(), "PASS");
      console.log("Installed starter browser credential visibility PASS");
    }
    if (migratedPort) {
      const migrated = { ...options, env: { ...options.env, OPENLUP_STARTER_PORT: migratedPort,
        COMPOSE_PROJECT_NAME: `starter-upgrade-${randomBytes(6).toString("hex")}` } };
      try {
        const up = JSON.parse(run("./lifecycle", ["up", "--configuration", "coffee", "--json"], migrated));
        assert.equal(up.exitCode, 0);
        assert.equal(run("docker", ["compose", "port", "application", migratedPort], migrated).trim(), `127.0.0.1:${migratedPort}`);
        run("curl", ["--fail", "--silent", `http://127.0.0.1:${migratedPort}/api/config`], migrated);
        console.log(`Upgraded starter healthy on migrated port ${migratedPort}`);
      } finally {
        try { run("./lifecycle", ["down"], migrated); }
        finally { run("docker", ["compose", "down", "--volumes", "--rmi", "local"], migrated); }
      }
    }
    if (browser) console.log(`Catalogue replay operator connected to pinned browser image ${browser.reference}`);
  } catch (error) {
    failure = { error };
  } finally {
    try {
      if (container) run("docker", ["rm", "-f", container], { ...options, timeout: 30_000 });
    } catch (error) {
      failure ??= { error };
    }
    try {
      if (readinessDirectory) rmSync(readinessDirectory, { recursive: true, force: true });
      if (lockRemapped) writeFileSync(lockfile, retained);
      for (const path of artifacts) rmSync(path);
    } catch (error) {
      failure ??= { error };
    }
  }
  if (failure) throw failure.error;
}
