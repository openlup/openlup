/** Disposable contributor diagnostics. Never consume a release, tag or caller-supplied pack directory. */
import { execFileSync } from "node:child_process";
import { createHash, randomInt, randomUUID } from "node:crypto";
import { cpSync, lstatSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { assertInstalledPackages, isolatedConsumerEnv, readCurrentPackManifest, type VerifiedPack } from "./pack-manifest-input.ts";

const root = resolve(import.meta.dirname, "../..");
const names = ["@openlup/core", "@openlup/outbox", "@openlup/platform"];
const json = (file: string) => JSON.parse(readFileSync(file, "utf8"));
const sha = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");
function requirePreview(ok: unknown, detail: string): asserts ok {
  if (!ok) throw new Error(`starter-preview: ${detail}. Check the handle and rebuild from a clean commit.`);
}

function command(cwd: string, file: string, args: string[], env = isolatedConsumerEnv(), capture = false) {
  return execFileSync(file, args, { cwd, env, encoding: "utf8", stdio: ["ignore", capture ? "pipe" : 2, "inherit"] })?.trim();
}

function cleanHead() {
  const git = (...args: string[]) => command(root, "git", args, undefined, true);
  requirePreview(!git("status", "--porcelain", "--untracked-files=all"), "commit or set aside local changes first");
  return git("rev-parse", "HEAD");
}

// Include dotfiles, ignored archives, empty directories and executable bits. Never follow links.
export function contextDigest(directory: string) {
  const hash = createHash("sha256");
  function visit(path: string) {
    const file = join(directory, path), stat = lstatSync(file);
    requirePreview(stat.isDirectory() || stat.isFile(), `unexpected context entry ${path}`);
    hash.update(JSON.stringify([path, stat.mode, stat.isFile() ? sha(file) : null]));
    if (stat.isDirectory()) for (const child of readdirSync(file).sort()) visit(join(path, child));
  }
  visit("");
  return hash.digest("hex");
}

export function inspectContext(app: string, packs: Map<string, VerifiedPack>) {
  const lock = join(app, "package-lock.json"), { packages, lockfileVersion } = json(lock);
  const identity = json(join(app, "artifacts/identity.json"));
  const { dependencies } = json(join(app, "package.json"));
  requirePreview(lockfileVersion === 3 && identity.kind === "local-candidate" && identity.artifacts.length === 3
    && packs.size === 3 && new Set([...packs.values()].map(p => p.version)).size === 1, "expected one local three-package set");
  const archives = names.map((name, i) => {
    const pack = packs.get(name), artifact = identity.artifacts[i];
    const target = `artifacts/openlup-${name.slice(9)}.tgz`, ref = `file:${target}`;
    const entry = packages[`node_modules/${name}`];
    requirePreview(pack && artifact.name === name && artifact.target === target && artifact.version === pack.version
      && artifact.sha256 === pack.sha256 && sha(join(app, target)) === pack.sha256, `wrong archive for ${name}`);
    requirePreview(dependencies[name] === ref && packages[""].dependencies[name] === ref
      && entry?.resolved === ref && !entry.link && entry.version === pack.version && entry.integrity === pack.integrity,
    `expected a matching local lock for ${name}`);
    return { ...pack, path: basename(pack.path), target };
  });
  for (const [path, entry] of Object.entries<{ name?: string; resolved?: string }>(packages)) {
    if (names.some(name => path === `node_modules/${name}`)) continue;
    requirePreview(![path, entry.name, entry.resolved].some(value => /@openlup\/|%40openlup/i.test(value ?? "")),
      `unexpected platform dependency at ${path}`);
  }
  return { archives, lock: sha(lock), context: contextDigest(app) };
}

export function previewHandle(run: string) {
  return basename(run) + "." + contextDigest(run);
}

function inspect(run: string, commit: string) {
  const manifest = join(run, "packs/packages-manifest.json");
  const packs = readCurrentPackManifest(root, manifest, commit);
  const evidence = { commit, manifest: sha(manifest), ...inspectContext(join(run, "app"), packs) };
  return { ...evidence, handle: previewHandle(run) };
}

function build() {
  const commit = cleanHead(), run = mkdtempSync(join(tmpdir(), "openlup-preview-"));
  const app = join(run, "app"), packs = join(run, "packs");
  try {
    command(root, "npm", ["run", "packages:check", "--", "--cold", "--out", packs]);
    const set = readCurrentPackManifest(root, join(packs, "packages-manifest.json"), commit);
    command(root, process.execPath, ["examples/neutral-store/extract.mjs", app]);
    rmSync(join(app, ".git"), { recursive: true });
    command(app, "./lifecycle", ["candidate", ...names.map(name => set.get(name)!.path)]);
    const evidence = inspect(run, commit);
    requirePreview(cleanHead() === commit, "HEAD changed while building");
    console.error(JSON.stringify({ app, ...evidence }));
    console.log(evidence.handle);
  } catch (error) {
    rmSync(run, { recursive: true, force: true });
    throw error;
  }
}

// A local daemon alone is insufficient. Compose can independently select a remote builder.
export function pinDocker(env: NodeJS.ProcessEnv, endpoint: string, config: string) {
  requirePreview(!env.DOCKER_HOST && !env.BUILDX_BUILDER && !env.BUILDKIT_HOST && !env.BUILDX_CONFIG,
    "unset DOCKER_HOST, BUILDX_BUILDER, BUILDKIT_HOST and BUILDX_CONFIG before smoke");
  requirePreview(endpoint.startsWith("unix:///"),
    "select a local Docker context");
  // Compose may reject a named context as a builder. Use the built-in builder
  // on the socket itself, with no persisted builder selection from the host.
  delete env.DOCKER_CONTEXT;
  env.DOCKER_HOST = endpoint;
  env.BUILDX_CONFIG = config;
  env.BUILDX_BUILDER = "default";
}

function smoke(app: string, evidence: ReturnType<typeof inspect>) {
  const project = "preview-" + randomUUID(), env = isolatedConsumerEnv();
  for (const key of Object.keys(env)) if (/^(COMPOSE_|OPENLUP_)/.test(key)) delete env[key];
  Object.assign(env, { COMPOSE_PROJECT_NAME: project, DOCKER_DEFAULT_PLATFORM: "linux/amd64",
    OPENLUP_STARTER_PORT: String(randomInt(41000, 49000)), OPENLUP_STARTER_PREFLIGHT_HANDOFF: "/dev/null" });
  const docker = (...args: string[]) => command(app, "docker", args, env, true);
  pinDocker(env, docker("context", "inspect", "--format", "{{.Endpoints.docker.Host}}"), join(app, "../buildx"));
  const builder = docker("buildx", "inspect", "default");
  requirePreview(/^Driver:\s+docker$/m.test(builder)
    && /^Endpoint:\s+default$/m.test(builder),
    "use the Docker context's built-in local builder");
  // The host-side configuration imports Core before lifecycle starts Compose.
  command(app, "npm", ["ci", "--ignore-scripts"], env);
  assertInstalledPackages(app, names);
  const compose = (...args: string[]) => docker("compose", "-p", project, ...args);
  const exec = (...args: string[]) => compose("exec", "-T", "application", ...args);
  console.error(`Temporary project ${project} in ${app}`);
  try {
    const report = JSON.parse(command(app, "./lifecycle", ["up", "--json"], env, true));
    requirePreview(report.state === "satisfied", "installation failed");
    const worker = JSON.parse(exec("node", "lifecycle.mjs", "background-status", "--configuration", report.configuration));
    requirePreview(worker.worker === true && worker.configuration === report.configuration, "worker unavailable");
    const container = compose("ps", "-q", "application");
    const image = docker("inspect", "--format", "{{.Image}}", container);
    requirePreview(docker("image", "inspect", "--format", "{{.Os}}/{{.Architecture}}", image) === "linux/amd64"
      && docker("inspect", "--format", "{{.State.Health.Status}}", container) === "healthy", "expected healthy linux/amd64 web");
    const files = ["package-lock.json", ...evidence.archives.map(p => p.target)];
    requirePreview(exec("sha256sum", ...files) === files.map(file => sha(join(app, file)) + "  " + file).join("\n"),
      "running image inputs differ");
    return { ...evidence, project, image, configuration: report.configuration, worker: true, web: "healthy" };
  } finally {
    compose("down", "-v", "--rmi", "local");
    // Compose can leave the one-shot installer image after its container exits.
    const remaining = docker("image", "ls", "--filter", "label=com.docker.compose.project=" + project,
      "--format", "{{.Repository}}:{{.Tag}}").split("\n");
    for (const service of ["installation", "application"]) {
      const tag = project + "-" + service + ":latest";
      if (remaining.includes(tag)) docker("image", "rm", tag);
    }
  }
}

function main([action, handle, ...extra]: string[]) {
  if (action === "build" && handle === undefined) return build();
  if (!["verify", "smoke", "cleanup"].includes(action) || extra.length
    || !/^openlup-preview-[a-zA-Z0-9]{6}\.[a-f0-9]{64}$/.test(handle)) {
    throw new Error("Use build or verify|smoke|cleanup <handle printed by build>");
  }
  const run = join(tmpdir(), handle.split(".")[0]);
  requirePreview(lstatSync(run).isDirectory(), "missing preview directory");
  if (action === "cleanup") {
    requirePreview(handle === previewHandle(run), "refusing to delete changed preview");
    return rmSync(run, { recursive: true });
  }
  const evidence = inspect(run, cleanHead());
  requirePreview(handle === evidence.handle, "preview inputs changed");
  const app = join(run, "app");
  if (action === "verify") return console.log(JSON.stringify({ app, ...evidence }));
  const scratch = mkdtempSync(join(tmpdir(), "openlup-smoke-")), copy = join(scratch, "app");
  try {
    cpSync(app, copy, { recursive: true });
    requirePreview(contextDigest(copy) === evidence.context, "smoke copy changed");
    console.log(JSON.stringify(smoke(copy, evidence)));
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) main(process.argv.slice(2));
