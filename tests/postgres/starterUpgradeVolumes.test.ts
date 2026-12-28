/**
 * A store started by the released 1.16.0 starter also starts under the current one, on the same volumes.
 * Real: both lifecycles, Docker Compose, PostgreSQL and its volumes, and a terminal.
 * Replaced: the application image and the store configuration, so that the test needs no package installation.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { env as processEnv } from "node:process";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from "vitest";

const starter = resolve("examples/neutral-store");
const released = JSON.parse(readFileSync(join(starter, "release-inputs/openlup-core-v1.16.0/snapshot.json"), "utf8")).files as Record<string, string>;
const question = "Recreate (data will be lost)";
const report = JSON.stringify({ formatVersion: 1, state: "satisfied", exitCode: 0, configuration: "supplements", packs: [], findings: [] });
const databaseImage = /image: (postgres:\S+)/u.exec(released["compose.yaml"]!)![1]!;
const baseImage = `openlup-upgrade-volumes-base-${process.pid}-${randomUUID().slice(0, 8)}`;
const fakeNodeScript = `#!/bin/sh
case "$*" in
  *'lifecycle.mjs install'*)
    if [ "$OPENLUP_STARTER_MARKED_REPORT" = 1 ]; then printf 'openlup-install-report:'; fi
    printf '%s\\n' '${report}' ;;
  *'lifecycle.mjs serve-demo'*) exec sleep 600 ;;
esac
`;

beforeAll(() => {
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
}, 120_000);

afterAll(() => {
  try { execFileSync("docker", ["image", "rm", "-f", baseImage], { stdio: "pipe" }); } catch { /* ignore if absent */ }
}, 60_000);

let scratch: string, store: string, project: string, port: string, env: NodeJS.ProcessEnv;

beforeEach(() => {
  mkdirSync(join(starter, ".context"), { recursive: true });
  // The starter modules resolve their packages from the repository.
  scratch = mkdtempSync(join(starter, ".context/upgrade-volumes-"));
  store = join(scratch, "store");
  project = "volumes-" + randomUUID().slice(0, 8);
  port = String(20_000 + Math.floor(Math.random() * 20_000));
  env = {
    PATH: processEnv.PATH, DOCKER_HOST: processEnv.DOCKER_HOST,
    HOME: mkdtempSync(join(realpathSync(tmpdir()), "upgrade-volumes-home-")),
    DOCKER_CONFIG: processEnv.DOCKER_CONFIG ?? join(homedir(), ".docker"),
    COMPOSE_PROJECT_NAME: project, OPENLUP_STARTER_PORT: port,
  };
});

afterEach(() => {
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
  rmSync(scratch, { recursive: true, force: true });
  rmSync(env.HOME!, { recursive: true, force: true });
}, 60_000);

const managed = ["compose.yaml", "lifecycle", "lifecycle.mjs", "lifecycle-refusals.mjs", "browser-groups.mjs", "host/healthcheck.ts", "host/runtime-database.ts",
  "installation/refusals.ts", "shared/refusals.ts", "shared/seed-physical.ts", "shared/action-path.ts"];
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
    mkdirSync(dirname(join(store, path)), { recursive: true });
    writeFileSync(join(store, path), contents);
  }
  for (const path of ["node", "lifecycle"]) chmodSync(join(store, path), 0o755);
}
const writeReleased = () => writeStore(path => released[path]!);
const writeCurrent = () => writeStore(path => readFileSync(join(starter, path), "utf8"));

const lifecycle = ["--experimental-strip-types", "--no-warnings", "lifecycle.mjs"];
function succeed(...args: string[]) {
  const run = spawnSync(process.execPath, [...lifecycle, ...args], { cwd: store, env: { ...env, PWD: store }, encoding: "utf8" });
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
`, ...command], { cwd: store, env: { ...env, ...extra }, encoding: "utf8" });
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
function refusal(cwd: string, ...args: string[]) {
  const run = spawnSync(process.execPath, [...lifecycle, ...args], { cwd, env: { ...env, PWD: cwd }, encoding: "utf8" });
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

it("keeps the volumes, networks and configs of 1.16.0", () => {
  const settings = (compose: string) => compose.slice(compose.indexOf("\nvolumes:\n")).replace(/^ *#.*\n/gmu, "");
  expect(settings(released["compose.yaml"]!)).toContain("\nconfigs:\n");
  // Two added login rules let `./lifecycle restore` load a backup beside the database in use, and read the previous one.
  const restoreRules = '      local neutral_store_incoming starter_install trust\n      local "/^neutral_store_before_[0-9]{8}_[0-9]{6}$$" starter_install trust\n';
  const current = settings(readFileSync(join(starter, "compose.yaml"), "utf8"));
  expect(current.split(restoreRules)).toHaveLength(2);
  expect(current.replace(restoreRules, "")).toBe(settings(released["compose.yaml"]!));
});

it("upgrades a running store without a question, in a terminal too", () => {
  const before = startReleased();
  writeCurrent();
  succeed("up", "--json");
  expectKept(before);
  succeedInTerminal([process.execPath, ...lifecycle, "up"]);
  // Compose itself, with the one input that it otherwise refuses to start without.
  writeFileSync(join(store, "handoff"), "");
  succeedInTerminal(["docker", "compose", "up", "--detach", "database"], { OPENLUP_STARTER_PREFLIGHT_HANDOFF: join(store, "handoff") });
  expectKept(before);
}, 240_000);

it("upgrades a store that 1.16.0 stopped", () => {
  const before = startReleased();
  succeed("down");
  writeCurrent();
  succeed("up", "--json");
  expectKept(before);
  succeed("down");
  succeed("up", "--json");
  expectKept(before);
}, 240_000);

it("upgrades a store in a directory reached through a symbolic link, and follows a renamed one", () => {
  const real = store, link = join(scratch, "link");
  mkdirSync(real);
  symlinkSync(real, link);
  store = link;
  const before = startReleased();
  writeCurrent();
  for (const args of [["up", "--json"], ["up", "--json"], ["down"], ["up", "--json"]]) succeed(...args);
  expectKept(before);
  store = join(scratch, "renamed");
  renameSync(real, store);
  succeed("up", "--json");
  succeed("down");
  succeed("up", "--json");
  expectKept(before);
}, 240_000);

it("upgrades a store whose override changes storage options and the listener", () => {
  const bound = join(scratch, "bound");
  mkdirSync(bound);
  mkdirSync(store);
  writeFileSync(join(store, "compose.override.yaml"), `services:
  application:
    ports: !override ["0.0.0.0:${port}:8080"]
volumes:
  catalogue-builds: { driver_opts: { type: none, o: bind, device: ${JSON.stringify(bound)} } }
`);
  const before = startReleased();
  writeCurrent();
  for (const args of [["up", "--json"], ["up", "--json"], ["down"], ["up", "--json"]]) succeed(...args);
  expectKept(before);
}, 240_000);

const mount = () => execFileSync("docker", ["inspect", "--format", '{{range .Mounts}}{{if eq .Destination "/var/lib/postgresql/data"}}{{.Name}}{{end}}{{end}}', `${project}-database-1`], { encoding: "utf8" }).trim();
it("refuses an override that names another database volume, and keeps the one in use", () => {
  const external = `${project}-external`;
  execFileSync("docker", ["volume", "create", external], { stdio: "pipe" });
  mkdirSync(store);
  writeFileSync(join(store, "compose.override.yaml"), `volumes:\n  database: { external: true, name: ${external} }\n`);
  // 1.16.0 applies the override to the installer only. Depending on the Compose version, its first or second start
  // moves the database to the volume of compose.yaml.
  writeReleased();
  succeed("up");
  succeed("up");
  expect(mount()).toBe(`${project}_database`);
  placeOrder();
  const before = volumes(), running = containers();
  expect(before).toContain(external);
  writeCurrent();
  // The installer would otherwise update one volume, and the application would use the other.
  expect(refused(store, "up", "--json")).toBe("starter_compose_storage_unsupported");
  expect(containers()).toBe(running);
  expectKept(before);
  rmSync(join(store, "compose.override.yaml"));
  for (const args of [["up", "--json"], ["down"], ["up", "--json"]]) {
    succeed(...args);
    if (args[0] === "up") expect(mount()).toBe(`${project}_database`);
  }
  expectKept(before);
}, 240_000);

it("continues with the volume of an override when compose.yaml names it too", () => {
  const external = `${project}-external`, entry = `database: { external: true, name: ${external} }`;
  execFileSync("docker", ["volume", "create", external], { stdio: "pipe" });
  // The state after one start with Compose versions that keep the installer's database: the orders are in this volume.
  writeCurrent();
  const path = join(store, "compose.yaml"), compose = readFileSync(path, "utf8");
  writeFileSync(path, compose.replace("\n  database:\n  installation-socket:", `\n  ${entry}\n  installation-socket:`));
  succeed("up", "--json");
  placeOrder();
  writeFileSync(path, compose);
  const before = volumes(), running = containers();
  expect(mount()).toBe(external);
  for (const override of [`volumes:\n  ${entry}\n`,
    `services:\n  database:\n    volumes: ["extra:/var/lib/postgresql/data"]\nvolumes:\n  extra: { external: true, name: ${external} }\n`]) {
    writeFileSync(join(store, "compose.override.yaml"), override);
    const { code, finding } = refusal(store, "up", "--json");
    expect(code).toBe("starter_compose_storage_unsupported");
    expect(finding.observed).toContain(external);
  }
  expect(containers()).toBe(running);
  expectKept(before);
  // The advice for orders in this volume, the same for both forms: compose.yaml names it.
  rmSync(join(store, "compose.override.yaml"));
  writeFileSync(path, compose.replace("\n  database:\n  installation-socket:", `\n  ${entry}\n  installation-socket:`));
  for (const args of [["up", "--json"], ["down"], ["up", "--json"]]) {
    succeed(...args);
    if (args[0] === "up") expect(mount()).toBe(external);
  }
  expectKept(before);
}, 240_000);

it("refuses the project of a store in another directory until that store is down", () => {
  writeCurrent();
  succeed("up", "--json");
  placeOrder();
  const first = store, before = volumes(), running = containers();
  store = join(scratch, "second");
  writeCurrent();
  const second = store, code = "starter_runtime_project_other_store";
  for (const args of [["up", "--json"], ["up"], ["down"]]) expect(refused(second, ...args)).toBe(code);
  // A copied directory brings the project record of the original with it.
  mkdirSync(join(second, ".context"), { mode: 0o700, recursive: true });
  writeFileSync(join(second, ".context/compose-project"), project + "\n", { mode: 0o600 });
  for (const args of [["up", "--json"], ["down"]]) expect(refused(second, ...args)).toBe(code);
  // Compose would change this name to lowercase and stop the first store.
  rmSync(join(second, ".context/compose-project"));
  env.COMPOSE_PROJECT_NAME = project.toUpperCase();
  expect(refused(second, "down")).toBe("starter_installation_failed");
  env.COMPOSE_PROJECT_NAME = project;
  expect(containers()).toBe(running);
  expectKept(before);
  store = first;
  succeed("up", "--json");
  succeed("down");
  // The second directory can now take the store over, for example after an upgrade in a new directory.
  store = second;
  succeed("up", "--json");
  expectKept(before);
  expect(refused(first, "down")).toBe(code);
  expect(refused(first, "up", "--json")).toBe(code);
  // The second directory moves, and another store takes its old path. The printed command stops the moved store only.
  store = join(scratch, "moved");
  renameSync(second, store);
  mkdirSync(second);
  writeFileSync(join(second, "compose.yaml"), "");
  const advice = /`(docker compose --project-name \S+ down)`/u.exec(refusal(store, "up", "--json").finding.fix)![1]!;
  execFileSync("sh", ["-c", advice], { cwd: store, env: { ...env, COMPOSE_PROJECT_NAME: "another" }, stdio: "pipe" });
  succeed("up", "--json");
  expectKept(before);
  succeed("down");
}, 240_000);

it("ignores a container that docker compose run left behind", () => {
  writeCurrent();
  succeed("up", "--json");
  placeOrder();
  const first = store, before = volumes(), second = join(scratch, "second"), code = "starter_runtime_project_other_store";
  store = second;
  writeCurrent();
  // From the second directory, with the exported name of the first store and without --rm.
  writeFileSync(join(second, "handoff"), "");
  execFileSync("docker", ["compose", "run", "--no-deps", "--no-TTY", "--entrypoint", "true", "database"],
    { cwd: second, env: { ...env, PWD: second, OPENLUP_STARTER_PREFLIGHT_HANDOFF: join(second, "handoff") }, stdio: "pipe" });
  const folders = () => execFileSync("docker", ["ps", "--all", "--filter", `label=com.docker.compose.project=${project}`,
    "--format", '{{.Label "com.docker.compose.project.working_dir"}}'], { encoding: "utf8" }).split("\n");
  expect(folders()[0]).toBe(realpathSync(second));
  const running = containers();
  // The guide's command still prints the volume of the running store.
  const guide = readFileSync("packages/core/docs/guide/how-to/build/customize-the-starter.md", "utf8");
  const inspect = /```sh\n([^`]*docker inspect[^`]*)```/u.exec(guide)![1]!;
  expect(execFileSync("sh", ["-c", inspect], { env: { ...env, PROJECT: project }, encoding: "utf8" }).trim()).toBe(`${project}_database`);
  // `down` in the second directory does not stop the first store.
  const answer = refusal(second, "up", "--json");
  expect([answer.code, refused(second, "down")]).toEqual([code, code]);
  expect(containers()).toBe(running);
  expectKept(before);
  // The first store is not refused in its own directory.
  store = first;
  succeed("up", "--json");
  expectKept(before);
  // The printed command leaves that container behind, and the second directory can continue the store.
  execFileSync("sh", ["-c", /`(docker compose --project-name \S+ down)`/u.exec(answer.finding.fix)![1]!], { cwd: second, env, stdio: "pipe" });
  expect(folders()[0]).toBe(realpathSync(second));
  store = second;
  succeed("up", "--json");
  expectKept(before);
  succeed("down");
}, 240_000);

it("stops the printed reset recipe at a refusal, before it deletes the volumes of another store", () => {
  const guide = readFileSync("packages/core/docs/guide/how-to/build/customize-the-starter.md", "utf8");
  const section = guide.slice(guide.indexOf("## Reset an interrupted first install"));
  const recipe = /```sh\n([^`]+)```/u.exec(section)![1]!;
  // A shell that reads its input goes on after a failed line, as after a paste.
  const paste = (cwd: string, PROJECT = project) => spawnSync("sh", [], { cwd, input: recipe, encoding: "utf8",
    env: { ...env, PWD: cwd, PATH: `${dirname(process.execPath)}:${env.PATH}`, PROJECT } });
  writeCurrent();
  succeed("up", "--json");
  placeOrder();
  const first = store, before = volumes(), running = containers();
  store = join(scratch, "second");
  writeCurrent();
  // Without a name, nothing runs, not even in the directory of the store.
  for (const cwd of [first, store]) expect(paste(cwd, "").status).not.toBe(0);
  expect(containers()).toBe(running);
  const stopped = paste(store);
  expect(stopped.stderr).toContain("starter_runtime_project_other_store");
  expect(containers()).toBe(running);
  expectKept(before);
  // A directory that is assigned to another project.
  mkdirSync(join(store, ".context"), { mode: 0o700, recursive: true });
  writeFileSync(join(store, ".context/compose-project"), "volumes-another\n", { mode: 0o600 });
  expect(paste(store).stderr).toContain("starter_runtime_project_mismatch");
  expect(containers()).toBe(running);
  expectKept(before);
  // In its own directory the recipe resets the store.
  store = first;
  const reset = paste(store);
  expect(reset.status, reset.stdout + reset.stderr).toBe(0);
  expect(psql("SELECT to_regclass('paid_order') IS NULL")).toBe("t");
  succeed("down");
}, 240_000);

it("keeps the data of a store made by an unreleased starter that labelled its volumes", () => {
  writeCurrent();
  const path = join(store, "compose.yaml"), compose = readFileSync(path, "utf8"), start = compose.indexOf("\nvolumes:\n");
  const workspace = createHash("sha256").update(store).digest("hex");
  writeFileSync(path, compose.slice(0, start) + compose.slice(start).replace(/^ {2}(?:database|installation-socket|catalogue-builds):$/gmu,
    line => `${line}\n    labels:\n      com.openlup.starter.workspace: "${workspace}"`));
  succeed("up");
  placeOrder();
  const before = volumes();
  expect(before).toContain(workspace);
  writeFileSync(path, compose);
  const run = spawnSync(process.execPath, [...lifecycle, "up", "--json"], { cwd: store, env, encoding: "utf8" });
  expect(run.status, run.stdout + run.stderr).toBe(0);
  expect(JSON.parse(run.stdout).state).toBe("satisfied");
  expectKept(before);
}, 240_000);
