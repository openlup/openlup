/** Shared installed-consumer harness, isolation guards, and process helpers. */
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { env as processEnvironment } from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { assertInstalledPackages, isolatedConsumerEnv, readCurrentPackManifest } from "../pack-manifest-input.ts";
import { STARTER_PROOF_PARTS } from "../starter-source-tests.mjs";

export const OPTIONAL_PEERS = ["pg", "@types/pg", "@aws-sdk/client-s3"] as const;
export const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

export function command(name: string, args: string[], cwd: string, env: NodeJS.ProcessEnv = {}): string {
  return execFileSync(name, args, { cwd, env, encoding: "utf8", timeout: 120_000, maxBuffer: 8 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
}
export function commandAsync(name: string, args: string[], cwd: string, env: NodeJS.ProcessEnv = {}): Promise<string> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(name, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => { stdout += chunk; });
    child.stderr?.on("data", (chunk: string) => { stderr += chunk; });
    const timer = setTimeout(() => {
      try {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      } catch {
        // Child exited cleanly right before the timeout fired.
      }
    }, 120_000);
    timer.unref();
    let settled = false;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) rejectPromise(error);
      else resolvePromise(stdout);
    };
    child.once("error", finish);
    child.once("close", (code, signal) => {
      if (code === 0) finish();
      else finish(Object.assign(new Error(`${name} ${args.join(" ")} exited with ${signal ?? code}\n${stdout}${stderr}`), { status: code, signal, stdout, stderr }));
    });
  });
}
let testPostgresImage: string | undefined;
export function pinnedTestPostgresImage(): string {
  return testPostgresImage ??= command(process.execPath, ["--import", import.meta.resolve("tsx"), "--input-type=module", "-e", `
    import { readCiImage, pullWithRetry } from ${JSON.stringify(pathToFileURL(join(root, "scripts/ci-image-pull.mjs")).href)};
    process.stdout.write(await pullWithRetry(readCiImage("test-postgres")));
  `], root, isolatedConsumerEnv()).trim();
}
export function consumerNode(consumer: string, source: string, args: string[] = []): string {
  // The file (rather than --eval in the checkout) anchors both ESM and CJS resolution.
  const script = join(consumer, "proof.mjs");
  writeFileSync(script, source);
  return command(process.execPath, [script, ...args], consumer);
}
export async function consumerNodeAsync(consumer: string, source: string, args: string[] = []): Promise<string> {
  const script = join(consumer, `proof-${randomUUID()}.mjs`);
  writeFileSync(script, source);
  try {
    return await commandAsync(process.execPath, [script, ...args], consumer);
  } finally {
    rmSync(script, { force: true });
  }
}

export function assertConsumerIsolation(consumer: string, checkout: string, peersAbsent = true): void {
  const owned = realpathSync(consumer), repository = realpathSync(checkout);
  if (owned === repository || owned.startsWith(repository + sep) || repository.startsWith(owned + sep)) throw new Error("Consumer must be outside the repository and its ancestors");
  // With no ancestor node_modules and no module-path environment, even transitive
  // dependency resolution cannot accidentally borrow a checkout/host dependency.
  for (let parent = dirname(owned); ; parent = dirname(parent)) {
    if (lstatSync(join(parent, "node_modules"), { throwIfNoEntry: false })) throw new Error(`Ancestor node_modules can supply packages: ${parent}`);
    if (parent === dirname(parent)) break;
  }
  assertInstalledPackages(consumer, ["@openlup/core", "@openlup/platform", "zod"]);
  consumerNode(consumer, `
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { lstatSync, readdirSync, realpathSync } from "node:fs";
import { join, sep } from "node:path";
import { fileURLToPath } from "node:url";
const owned = realpathSync(process.cwd()), require = createRequire(import.meta.url);
const peers = ${JSON.stringify(OPTIONAL_PEERS)};
function walk(directory) {
  const segments = directory.slice(owned.length + 1).split(sep);
  const packageSegments = segments.slice(segments.lastIndexOf("node_modules") + 1);
  const isPackage = packageSegments.length === (packageSegments[0]?.startsWith("@") ? 2 : 1);
  ${peersAbsent ? 'if (isPackage && !peers.includes(packageSegments.join("/"))) assert(["@openlup/core", "@openlup/platform", "zod", "@types/node", "undici-types"].includes(packageSegments.join("/")), "Unexpected cold dependency: " + packageSegments.join("/"));' : ''}
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    assert(!lstatSync(path).isSymbolicLink(), "Installed package tree contains a symlink: " + path);
    if (!entry.isDirectory() || entry.name === ".bin") continue;
    ${peersAbsent ? 'assert(!peers.some(peer => path.endsWith(sep + "node_modules" + sep + peer) || (peer.startsWith("@") && path.endsWith(sep + "node_modules" + sep + peer.split("/").join(sep)))), "Optional peer is physically present: " + path);' : ''}
    walk(path);
  }
}
// .bin consists of npm-generated executable symlinks, not resolvable package directories.
for (const entry of readdirSync(join(owned, "node_modules"))) {
  if (entry === ".bin") continue;
  const path = join(owned, "node_modules", entry);
  assert(!lstatSync(path).isSymbolicLink(), "Installed package is a symlink: " + path);
  if (lstatSync(path).isDirectory()) walk(path);
}
${peersAbsent ? `for (const peer of peers) {
  assert(!lstatSync(join(owned, "node_modules", peer), { throwIfNoEntry: false }), "Optional peer is physically present: " + peer);
  for (const resolve of [name => require.resolve(name), name => import.meta.resolve(name)]) {
    assert.throws(() => resolve(peer), error => ["ERR_MODULE_NOT_FOUND", "MODULE_NOT_FOUND"].includes(error.code), "Optional peer resolves: " + peer);
  }
}` : ''}
for (const name of ["@openlup/core", "@openlup/platform"]) {
  const metadata = JSON.parse(require("node:fs").readFileSync(join(owned, "node_modules", name, "package.json"), "utf8"));
  for (const entry of Object.keys(metadata.exports)) {
    const specifier = name + (entry === "." ? "" : entry.slice(1));
    for (const resolved of [require.resolve(specifier), fileURLToPath(import.meta.resolve(specifier))]) {
      assert(realpathSync(resolved).startsWith(owned + sep), "OpenLup resolves outside consumer: " + specifier);
    }
  }
}
`);
}

export function assertExportInventoryWithAdapters(
  consumer: string,
  nonAdapterEntries: readonly string[],
  adapterEntries: readonly string[],
): readonly string[] {
  const metadata = JSON.parse(readFileSync(join(consumer, "node_modules/@openlup/platform/package.json"), "utf8"));
  const expected = [...nonAdapterEntries, ...adapterEntries].map(name => `./${name}`).sort();
  if (JSON.stringify(Object.keys(metadata.exports).filter(entry => entry !== "./package.json").sort()) !== JSON.stringify(expected)) throw new Error("Platform export inventory needs classification");
  return nonAdapterEntries;
}

// Observe built bytes in a separate process from the installed-artifact proof.
export const namespaceKinds = '(entry) => Object.fromEntries(Object.entries(entry).map(([name, value]) => [name, typeof value]))';
export function builtNamespaceKinds(subpath: string): string {
  return loadedNamespaceKinds(`const entry = await import(${JSON.stringify("@openlup/platform/" + subpath)});`, "entry");
}

export function loadedNamespaceKinds(load: string, namespace: string): string {
  const observed = command(process.execPath, ["--input-type=module", "-e",
    `${load}\nprocess.stdout.write(JSON.stringify((${namespaceKinds})(${namespace})));`,
  ], root);
  return `JSON.parse(${JSON.stringify(observed)})`;
}

export function platformConsumerInstallArgs(packages: string[], sdkPresent = false): string[] {
  return ["install", ...(sdkPresent ? ["--prefer-offline", "--min-release-age=3"] : ["--offline"]), "--ignore-scripts", "--omit=optional", "--legacy-peer-deps", "--no-audit", "--fund=false", ...packages];
}

export function killProcessGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  if (process.platform !== "win32" && child.pid) {
    try { process.kill(-child.pid, signal); return; } catch { /* process group may already have exited */ }
  }
  child.kill(signal);
}

export function spawnNeutralStarterConsumer(
  checkout: string,
  manifestPath: string,
  commit: string,
  starterTmp: string,
  part?: string,
): { child: ChildProcess; done: Promise<{ stdout: string; stderr: string }> } {
  const qualificationUrl = pathToFileURL(resolve(dirname(fileURLToPath(import.meta.url)), "..", "exact-set-qualification.mjs")).href;
  const packInputUrl = pathToFileURL(resolve(dirname(fileURLToPath(import.meta.url)), "..", "pack-manifest-input.ts")).href;
  const script = `
import { execFileSync, spawn } from "node:child_process";
import { lstatSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { join } from "node:path";
import { proveNeutralStarterConsumer, starterDependencyMatchesPlatform } from ${JSON.stringify(qualificationUrl)};
import { isolatedConsumerEnv, readCurrentPackManifest } from ${JSON.stringify(packInputUrl)};
const [checkout, manifestPath, commit, part] = process.argv.slice(1);
const packs = readCurrentPackManifest(checkout, manifestPath, commit);
const lock = JSON.parse(readFileSync(join(checkout, "package-lock.json"), "utf8"));
const locked = (name) => {
  const version = lock.packages?.["node_modules/" + name]?.version;
  if (typeof version !== "string") throw new Error("Missing locked consumer input: " + name);
  return name + "@" + version;
};
const artifacts = mkdtempSync(join(tmpdir(), "openlup-starter-packs-"));
const basePackEnv = isolatedConsumerEnv();
const verifyInstalledDir = (name) => {
  const directory = join(checkout, "node_modules", name);
  if (!lstatSync(directory).isDirectory() || lstatSync(directory).isSymbolicLink()) throw new Error("Consumer input " + name + " must be an ordinary installed directory");
  const version = JSON.parse(readFileSync(join(directory, "package.json"), "utf8")).version;
  if (name + "@" + version !== locked(name)) throw new Error("Consumer input " + name + " differs from the lockfile");
  return directory;
};
const packOne = (directory, workerEnv, signal) => new Promise((resolvePack, rejectPack) => {
  if (signal.aborted) { rejectPack(new Error("aborted")); return; }
  const child = spawn("npm", ["pack", "--json", "--ignore-scripts", "--pack-destination", artifacts], {
    cwd: directory, env: workerEnv, stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "", stderr = "", timedOut = false, aborted = false, killTimer;
  const terminate = () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    try { child.kill("SIGTERM"); } catch {}
    if (!killTimer) {
      killTimer = setTimeout(() => { try { child.kill("SIGKILL"); } catch {} }, 250);
      killTimer.unref();
    }
  };
  const onAbort = () => { aborted = true; terminate(); };
  signal.addEventListener("abort", onAbort, { once: true });
  const timeoutTimer = setTimeout(() => { timedOut = true; terminate(); }, 120_000);
  timeoutTimer.unref();
  child.stdout?.setEncoding("utf8");
  child.stderr?.setEncoding("utf8");
  child.stdout?.on("data", (chunk) => { stdout += chunk; });
  child.stderr?.on("data", (chunk) => { stderr += chunk; });
  let settled = false;
  const finish = (err) => {
    if (settled) return;
    settled = true;
    clearTimeout(timeoutTimer);
    if (killTimer) clearTimeout(killTimer);
    signal.removeEventListener("abort", onAbort);
    if (err) rejectPack(err);
    else resolvePack(stdout);
  };
  child.on("error", (err) => finish(err));
  child.on("close", (code, exitSignal) => {
    if (aborted) finish(new Error("aborted"));
    else if (timedOut) finish(new Error("npm pack timed out in " + directory + (stderr ? ": " + stderr.trim() : "")));
    else if (code === 0) finish(null);
    else finish(new Error("npm pack failed in " + directory + " (code " + code + (exitSignal ? ", signal " + exitSignal : "") + ")" + (stderr ? ": " + stderr.trim() : "")));
  });
});
let bodyFailed = false;
try {
  // Pre-pack the locked starter dependency closure in parallel with per-worker npm caches
  // so proveNeutralStarterConsumer stays synchronous while avoiding ~47 serial npm pack calls.
  const starterMeta = JSON.parse(readFileSync(join(checkout, "examples/neutral-store/package.json"), "utf8"));
  const platform = { os: process.platform, cpu: process.arch, libc: process.platform === "linux"
    ? ((process.report.getReport()).header.glibcVersionRuntime ? "glibc" : "musl") : undefined };
  const deps = new Set();
  const collect = (name, optional = false) => {
    if (deps.has(name) || name.startsWith("@openlup/")) return;
    const directory = join(checkout, "node_modules", name);
    if (!lstatSync(directory, { throwIfNoEntry: false })?.isDirectory()) return;
    const dependency = JSON.parse(readFileSync(join(directory, "package.json"), "utf8"));
    if (!starterDependencyMatchesPlatform(dependency, optional, platform)) return;
    deps.add(name);
    for (const child of Object.keys(dependency.dependencies ?? {})) collect(child);
    for (const child of Object.keys(dependency.optionalDependencies ?? {})) {
      if (lstatSync(join(checkout, "node_modules", child), { throwIfNoEntry: false })) collect(child, true);
    }
  };
  for (const name of [...Object.keys(starterMeta.dependencies ?? {}), ...Object.keys(starterMeta.devDependencies ?? {}), "zod"]) collect(name);
  const prepacked = new Map();
  // Only the application part installs an application; the others need no dependency tarballs.
  const queue = part !== undefined && part !== "application" ? [] : [...deps].sort();
  const workers = Math.max(1, Math.min(4, availableParallelism(), queue.length));
  const controller = new AbortController();
  let firstError;
  const recordError = (error) => {
    if (firstError === undefined) firstError = error;
    controller.abort();
  };
  await Promise.allSettled(Array.from({ length: workers }, async (_, index) => {
    const workerEnv = { ...basePackEnv, npm_config_cache: join(artifacts, ".npm-cache-" + index) };
    for (let name = queue.shift(); name; name = queue.shift()) {
      if (controller.signal.aborted) return;
      try {
        const directory = verifyInstalledDir(name);
        const stdout = await packOne(directory, workerEnv, controller.signal);
        const [info] = JSON.parse(stdout);
        prepacked.set(name, join(artifacts, info.filename));
      } catch (error) {
        if (!controller.signal.aborted) recordError(error);
        else if (firstError === undefined) firstError = error;
        return;
      }
    }
  }));
  if (firstError !== undefined) throw firstError;
  const fallbackEnv = { ...basePackEnv, npm_config_cache: join(artifacts, ".npm-cache-sync") };
  const packInstalled = (name) => {
    const cached = prepacked.get(name);
    if (cached) return cached;
    const directory = verifyInstalledDir(name);
    const [info] = JSON.parse(execFileSync("npm", ["pack", "--json", "--ignore-scripts", "--pack-destination", artifacts], {
      cwd: directory, env: fallbackEnv, encoding: "utf8", timeout: 120_000, maxBuffer: 8 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"],
    }));
    return join(artifacts, info.filename);
  };
  proveNeutralStarterConsumer(checkout, packs, packInstalled, part);
} catch (error) {
  bodyFailed = true;
  throw error;
} finally {
  if (bodyFailed) {
    try { rmSync(artifacts, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); } catch {}
  } else {
    rmSync(artifacts, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
}
`;
  const child = spawn(
    process.execPath,
    ["--experimental-strip-types", "--input-type=module", "-e", script, checkout, manifestPath, commit, ...(part ? [part] : [])],
    {
      cwd: checkout,
      env: { ...isolatedConsumerEnv(), TMPDIR: starterTmp, TMP: starterTmp, TEMP: starterTmp },
      stdio: ["ignore", "pipe", "pipe"],
      detached: process.platform !== "win32",
    },
  );
  const done = new Promise<{ stdout: string; stderr: string }>((resolvePromise, rejectPromise) => {
    let stdout = "";
    let stderr = "";
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => { stdout += chunk; });
    child.stderr?.on("data", (chunk: string) => { stderr += chunk; });
    let settled = false;
    child.once("error", error => {
      if (settled) return;
      settled = true;
      rejectPromise(Object.assign(error, { stdout, stderr }));
    });
    child.once("close", (code, signal) => {
      if (settled) return;
      settled = true;
      if (code === 0) resolvePromise({ stdout, stderr });
      else rejectPromise(Object.assign(new Error(`Neutral starter consumer proof exited with ${signal ?? code}`), { status: code, signal, stdout, stderr }));
    });
  });
  return { child, done };
}

export function runNeutralStarterColdConsumer(checkout = root, environment = processEnvironment, part?: string): Promise<void> {
  const manifest = environment.OPENLUP_PACK_MANIFEST, commit = environment.OPENLUP_PACK_COMMIT;
  if (!manifest || !commit || !/^[a-f0-9]{40}$/u.test(commit)) throw new Error("Missing or malformed OPENLUP_PACK_MANIFEST / OPENLUP_PACK_COMMIT");
  const resolvedManifest = resolve(manifest);
  readCurrentPackManifest(checkout, resolvedManifest, commit); // Refuse before temp setup or starter execution.
  return (async () => {
    const starterTmp = mkdtempSync(join(tmpdir(), "openlup-starter-tmp-"));
    const starter = spawnNeutralStarterConsumer(checkout, resolvedManifest, commit, starterTmp, part);
    let starterSettled = false;
    const starterDone = starter.done.then(output => ({ ok: true as const, ...output }), error => ({ ok: false as const, error })).finally(() => { starterSettled = true; });
    let shuttingDownBySignal = false;
    const stopStarter = async (signal: NodeJS.Signals) => {
      if (!starterSettled) {
        killProcessGroup(starter.child, signal);
        const killTimer = setTimeout(() => { killProcessGroup(starter.child, "SIGKILL"); }, 5_000);
        killTimer.unref();
        try { await starterDone; } finally { clearTimeout(killTimer); }
      }
    };
    const removeTempRoots = () => {
      rmSync(starterTmp, { recursive: true, force: true, maxRetries: 3 });
    };
    const onSignal = (signal: NodeJS.Signals) => {
      if (shuttingDownBySignal) return;
      shuttingDownBySignal = true;
      process.removeListener("SIGTERM", onSigterm);
      process.removeListener("SIGINT", onSigint);
      void stopStarter(signal).finally(() => { removeTempRoots(); process.exit(signal === "SIGINT" ? 130 : 143); });
    };
    const onSigterm = () => onSignal("SIGTERM");
    const onSigint = () => onSignal("SIGINT");
    process.once("SIGTERM", onSigterm);
    process.once("SIGINT", onSigint);
    try {
      const starterOutcome = await starterDone;
      if (shuttingDownBySignal) return;
      if (starterOutcome.ok) {
        if (starterOutcome.stdout) process.stdout.write(starterOutcome.stdout);
        if (starterOutcome.stderr) process.stderr.write(starterOutcome.stderr);
      } else {
        const failure = starterOutcome.error as Error & { stdout?: string; stderr?: string };
        if (failure.stdout) process.stdout.write(failure.stdout);
        if (failure.stderr) process.stderr.write(failure.stderr);
        throw failure;
      }
    } finally {
      process.removeListener("SIGTERM", onSigterm);
      process.removeListener("SIGINT", onSigint);
      if (!shuttingDownBySignal) {
        await stopStarter("SIGTERM");
        removeTempRoots();
      }
    }
  })();
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const cliArgs = process.argv.slice(2);
  if (cliArgs.length === 1 && cliArgs[0] === "--starter-only") {
    await runNeutralStarterColdConsumer();
  } else if (cliArgs.length === 3 && cliArgs[0] === "--starter-only" && cliArgs[1] === "--part" && STARTER_PROOF_PARTS.includes(cliArgs[2]!)) {
    await runNeutralStarterColdConsumer(root, processEnvironment, cliArgs[2]);
  } else {
    throw new Error(`Use cold-consumer/harness.ts with --starter-only, optionally followed by --part ${STARTER_PROOF_PARTS.join(", ")}`);
  }
}
