/**
 * Shared Docker Compose + PostgreSQL volume-upgrade fixture for starter upgrade suites.
 * Real: both lifecycles, Docker Compose, PostgreSQL and its volumes, and a terminal.
 * Replaced: the application image and the store configuration, so tests need no package install.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { env as processEnv } from "node:process";
import { expect } from "vitest";

export const starter = resolve("examples/neutral-store");
export const released = JSON.parse(readFileSync(join(starter, "release-inputs/openlup-core-v1.16.0/snapshot.json"), "utf8")).files as Record<string, string>;
export const question = "Recreate (data will be lost)";
export const lifecycle = ["--experimental-strip-types", "--no-warnings", "lifecycle.mjs"];
const report = JSON.stringify({ formatVersion: 1, state: "satisfied", exitCode: 0, configuration: "supplements", packs: [], findings: [] });
const databaseImage = /image: (postgres:\S+)/u.exec(released["compose.yaml"]!)![1]!;
const fakeNodeScript = `#!/bin/sh
case "$*" in
  *'lifecycle.mjs install'*)
    if [ "$OPENLUP_STARTER_MARKED_REPORT" = 1 ]; then printf 'openlup-install-report:'; fi
    printf '%s\\n' '${report}' ;;
  *'lifecycle.mjs serve-demo'*) exec sleep 600 ;;
esac
`;

export function setupUpgradeVolumesBaseImage(): string {
  const baseImage = `openlup-upgrade-volumes-base-${process.pid}-${randomUUID().slice(0, 8)}`;
  const buildDir = mkdtempSync(join(realpathSync(tmpdir()), "upgrade-volumes-base-"));
  try {
    writeFileSync(join(buildDir, "node"), fakeNodeScript);
    chmodSync(join(buildDir, "node"), 0o755);
    writeFileSync(join(buildDir, ".dockerignore"), "*\n!node\n");
    writeFileSync(join(buildDir, "Dockerfile"), `FROM ${databaseImage} AS source\nCOPY node /usr/local/bin/node\n# The real image declares no volume of its own.\nFROM scratch\nCOPY --from=source / /\n`);
    execFileSync("docker", ["build", "-q", "-t", baseImage, buildDir], { stdio: "pipe" });
  } finally {
    rmSync(buildDir, { recursive: true, force: true });
  }
  return baseImage;
}

export function teardownUpgradeVolumesBaseImage(baseImage: string): void {
  try { execFileSync("docker", ["image", "rm", "-f", baseImage], { stdio: "pipe" }); } catch { /* ignore if absent */ }
}

const managed = ["compose.yaml", "lifecycle", "lifecycle.mjs", "lifecycle-refusals.mjs", "browser-groups.mjs", "host/healthcheck.ts", "host/runtime-database.ts",
  "installation/refusals.ts", "shared/refusals.ts", "shared/seed-physical.ts", "shared/action-path.ts"];

export function createUpgradeVolumesContext(baseImage: string) {
  mkdirSync(join(starter, ".context"), { recursive: true });
  // The starter modules resolve their packages from the repository.
  const scratch = mkdtempSync(join(starter, ".context/upgrade-volumes-"));
  const project = "volumes-" + randomUUID().slice(0, 8);
  const port = String(20_000 + Math.floor(Math.random() * 20_000));
  const ctx = {
    scratch,
    store: join(scratch, "store"),
    project,
    port,
    env: {
      PATH: processEnv.PATH, DOCKER_HOST: processEnv.DOCKER_HOST,
      HOME: mkdtempSync(join(realpathSync(tmpdir()), "upgrade-volumes-home-")),
      DOCKER_CONFIG: processEnv.DOCKER_CONFIG ?? join(homedir(), ".docker"),
      COMPOSE_PROJECT_NAME: project, OPENLUP_STARTER_PORT: port,
    } as NodeJS.ProcessEnv,
  };

  /** Write one starter version. The image answers for the installer, the application and its probes. */
  function writeStore(read: (path: string) => string) {
    const files = Object.fromEntries(managed.map(path => [path, read(path)]));
    for (const [path, contents] of Object.entries({ ...files,
      "package.json": '{"type":"module"}',
      "owned/store.config.ts": 'export const selectConfiguration = (id = "supplements") => ({ id, renewal: { enabled: false } });',
      "shared/config.ts": `export const assertConfig = () => {}, assertConfigurationId = () => {}, isConfigurationId = () => true, parseStarterPort = () => ${port};`,
      "Dockerfile": `FROM ${baseImage}\n`,
      ".dockerignore": "*\n!node\n",
      "node": fakeNodeScript })) {
      mkdirSync(dirname(join(ctx.store, path)), { recursive: true });
      writeFileSync(join(ctx.store, path), contents);
    }
    for (const path of ["node", "lifecycle"]) chmodSync(join(ctx.store, path), 0o755);
  }
  const writeReleased = () => writeStore(path => released[path]!);
  const writeCurrent = () => writeStore(path => readFileSync(join(starter, path), "utf8"));

  function succeed(...args: string[]) {
    const run = spawnSync(process.execPath, [...lifecycle, ...args], { cwd: ctx.store, env: { ...ctx.env, PWD: ctx.store }, encoding: "utf8" });
    expect(run.status, run.stdout + run.stderr).toBe(0);
    expect(run.stdout + run.stderr).not.toContain(question);
    if (args.includes("--json")) expect(JSON.parse(run.stdout)).toMatchObject({ command: "up", state: "satisfied" });
  }

  /** Run in a terminal and never answer. A question leaves the command waiting. */
  function succeedInTerminal(command: string[], extra: NodeJS.ProcessEnv = {}) {
    const run = spawnSync("python3", ["-c", `
import os, pty, select, sys, time
pid, terminal = pty.fork()
if pid == 0: os.execvp(sys.argv[1], sys.argv[1:])
output, end, code = b'', time.time() + 90, None
while time.time() < end and b'${question}' not in output:
    if select.select([terminal], [], [], 0.5)[0]:
        try: piece = os.read(terminal, 65536)
        except OSError: piece = b''
        if not piece: code = os.waitstatus_to_exitcode(os.waitpid(pid, 0)[1]); break
        output += piece
if code is None: os.kill(pid, 9); os.waitpid(pid, 0); code = 124
sys.stdout.buffer.write(output); sys.exit(code)
`, ...command], { cwd: ctx.store, env: { ...ctx.env, ...extra }, encoding: "utf8" });
    expect(run.stdout).not.toContain(question);
    expect(run.status, run.stdout + run.stderr).toBe(0);
  }

  const psql = (sql: string) => execFileSync("docker", ["exec", `${project}-database-1`, "psql", "-XAtqw", "-U", "postgres", "-c", sql], { encoding: "utf8" }).trim();
  const placeOrder = () => psql("CREATE TABLE paid_order (id text); INSERT INTO paid_order VALUES ('kept');");
  /** Names, creation times and labels: a recreated volume differs in at least one. */
  function volumes() {
    const names = execFileSync("docker", ["volume", "ls", "-q", "--filter", `name=${project}`], { encoding: "utf8" }).split("\n").filter(Boolean).sort();
    return execFileSync("docker", ["volume", "inspect", "--format", "{{.Name}} {{.CreatedAt}} {{json .Labels}}", ...names], { encoding: "utf8" });
  }
  const containers = () => execFileSync("docker", ["ps", "--all", "--quiet", "--no-trunc", "--filter", `label=com.docker.compose.project=${project}`], { encoding: "utf8" });
  const mount = () => execFileSync("docker", ["inspect", "--format", '{{range .Mounts}}{{if eq .Destination "/var/lib/postgresql/data"}}{{.Name}}{{end}}{{end}}', `${project}-database-1`], { encoding: "utf8" }).trim();
  function refusal(cwd: string, ...args: string[]) {
    const run = spawnSync(process.execPath, [...lifecycle, ...args], { cwd, env: { ...ctx.env, PWD: cwd }, encoding: "utf8" });
    expect(run.status, run.stdout + run.stderr).toBe(2);
    const text = args.includes("--json") ? run.stdout : run.stderr;
    return { code: /starter_[a-z_]+/u.exec(text)?.[0], finding: args.includes("--json") ? JSON.parse(text).findings[0] : undefined };
  }
  const refused = (cwd: string, ...args: string[]) => refusal(cwd, ...args).code;
  function expectKept(before: string) {
    expect(psql("SELECT id FROM paid_order")).toBe("kept");
    expect(volumes()).toBe(before);
  }
  function startReleased() {
    writeReleased();
    succeed("up");
    placeOrder();
    return volumes();
  }
  function cleanup() {
    const labelled = ["--filter", `label=com.docker.compose.project=${project}`];
    const list = (...args: string[]) => execFileSync("docker", [...args, "-q", ...labelled], { encoding: "utf8" }).split("\n").filter(Boolean);
    const remove = (command: string[], found: string[]) => {
      if (found.length) execFileSync("docker", [...command, ...new Set(found)], { stdio: "pipe" });
    };
    remove(["rm", "-f"], list("ps", "-a"));
    remove(["volume", "rm"], list("volume", "ls"));
    remove(["volume", "rm"], execFileSync("docker", ["volume", "ls", "-q", "--filter", `name=${project}`], { encoding: "utf8" }).split("\n").filter(Boolean));
    remove(["network", "rm"], list("network", "ls"));
    remove(["image", "rm", "-f"], list("image", "ls"));
    rmSync(ctx.scratch, { recursive: true, force: true });
    rmSync(ctx.env.HOME!, { recursive: true, force: true });
  }

  return {
    ctx, writeReleased, writeCurrent, succeed, succeedInTerminal, psql, placeOrder, volumes, containers,
    mount, refusal, refused, expectKept, startReleased, cleanup,
  };
}
