/**
 * `./lifecycle backup` and `restore` keep a store's orders safe.
 * Real: both commands, Docker Compose, PostgreSQL, its login rules and its volumes.
 * Replaced: the application image and the store configuration, so that the test needs no package installation.
 */
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { env as processEnv } from "node:process";
import { afterEach, beforeEach, expect, it } from "vitest";

const starter = resolve("examples/neutral-store");
const compose = readFileSync(join(starter, "compose.yaml"), "utf8");
const databaseImage = /image: (postgres:\S+)/u.exec(compose)![1]!;
const marker = "openlup-neutral-store-demo-v1", realMarker = "openlup-store-v1:test_store:northleaf:0123456789abcdef";
const managed = ["compose.yaml", "lifecycle", "lifecycle.mjs", "lifecycle-backup.mjs", "lifecycle-refusals.mjs", "browser-groups.mjs", "host/healthcheck.ts",
  "host/runtime-database.ts", "host/demonstration-marker.ts", "installation/refusals.ts", "shared/refusals.ts", "shared/route-table.ts", "shared/store-mode.ts", "shared/seed-physical.ts", "shared/action-path.ts"];

let scratch: string, home: string, projects: string[];
interface Store { directory: string; project: string; port: string }

beforeEach(() => {
  mkdirSync(join(starter, ".context"), { recursive: true });
  // The starter modules resolve their packages from the repository.
  scratch = mkdtempSync(join(starter, ".context/starter-backup-"));
  home = mkdtempSync(join(realpathSync(tmpdir()), "starter-backup-home-"));
  projects = [];
});

afterEach(() => {
  const list = (args: string[]) => execFileSync("docker", args, { encoding: "utf8" }).split("\n").filter(Boolean);
  for (const project of projects) {
    const labelled = ["-q", "--filter", `label=com.docker.compose.project=${project}`];
    for (const [found, remove] of [[["ps", "-a"], ["rm", "-f"]], [["volume", "ls"], ["volume", "rm"]], [["network", "ls"], ["network", "rm"]],
      [["image", "ls"], ["image", "rm", "-f"]]] as const) {
      const ids = new Set(list([...found, ...labelled]));
      if (ids.size) execFileSync("docker", [...remove, ...ids], { stdio: "pipe" });
    }
  }
  rmSync(scratch, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
}, 60_000);

/** The image answers for the installer, the application and its probes. The database work is real. */
function createStore(name: string): Store {
  const directory = join(scratch, name), project = `backup-${name}-${randomUUID().slice(0, 8)}`;
  const store = { directory, project, port: String(20_000 + Math.floor(Math.random() * 20_000)) };
  projects.push(project);
  const report = (configuration: string) => JSON.stringify({ formatVersion: 1, state: "satisfied", exitCode: 0, configuration, packs: [], findings: [] });
  const files = {
    ...Object.fromEntries(managed.map(path => [path, readFileSync(join(starter, path), "utf8")])),
    "package.json": '{"type":"module"}',
    "package-lock.json": '{"packages":{"node_modules/@openlup/platform":{"version":"1.2.3"}}}',
    "owned/store.config.ts": 'export const configurations = { supplements: 1, coffee: 1, northleaf: 1 };\nexport const selectConfiguration = (id = "supplements") => ({ id, mode: id === "northleaf" ? "test_store" : "demo", legal: {}, renewal: { enabled: false }, ...(id === "northleaf" ? { soleStore: "0123456789abcdef" } : {}) });',
    "shared/config.ts": `import { env } from "node:process";
export const assertConfig = () => {}, assertConfigurationId = () => {}, isConfigurationId = () => true, parseStarterPort = (value = env.OPENLUP_STARTER_PORT || 4319) => Number(value);`,
    "Dockerfile": `FROM ${databaseImage} AS source\nCOPY node /usr/local/bin/node\nRUN mkdir -p /application/.context/catalogue-builds /application/node_modules/@openlup/platform && echo '{"version":"1.2.3"}' > /application/node_modules/@openlup/platform/package.json\n# The real image declares no volume of its own.\nFROM scratch\nCOPY --from=source / /\n`,
    ".dockerignore": "*\n!node\n",
    "node": `#!/bin/sh
set -e
install_store() {
  sql() { psql -XAtqw -v ON_ERROR_STOP=1 -h /var/run/postgresql -U postgres -d postgres -c "$1"; }
  if [ "$(sql "SELECT count(*) FROM pg_database WHERE datname = 'neutral_store'")" = 0 ]; then
    sql 'CREATE ROLE starter_install LOGIN SUPERUSER'
    sql 'CREATE ROLE starter_runtime LOGIN'
    sql 'CREATE DATABASE neutral_store OWNER starter_install'
    case "$1" in *northleaf*) marker='${realMarker}' ;; *) marker='${marker}' ;; esac
    sql "COMMENT ON DATABASE neutral_store IS '$marker'"
  fi
}
on() { psql -XAtqw -v ON_ERROR_STOP=1 -h /var/run/postgresql -U starter_install -d "$1" -c "$2"; }
hold() { on "$1" "CREATE TABLE IF NOT EXISTS commerce_settings (key text PRIMARY KEY, value_text text); INSERT INTO commerce_settings VALUES ('starter_jobs_hold', '$2') ON CONFLICT (key) DO UPDATE SET value_text = excluded.value_text"; }
case "$*" in
  *'lifecycle.mjs install'*)
    install_store "$*"
    builds=/application/.context/catalogue-builds
    [ -e $builds/.publication-password ] || echo secret > $builds/.publication-password
    case "$*" in *coffee*) printf '%s%s\\n' openlup-install-report: '${report("coffee")}' ;; *northleaf*) printf '%s%s\\n' openlup-install-report: '${report("northleaf")}' ;; *) printf '%s%s\\n' openlup-install-report: '${report("supplements")}' ;; esac ;;
  *'lifecycle.mjs restore-prepare'*) install_store "$*" ;;
  *'lifecycle.mjs restore-check'*)
    [ "$(on neutral_store_incoming "SELECT count(*) FROM pg_class WHERE relname = 'broken'")" = 0 ]
    hold neutral_store_incoming "restored $3" ;;
  *'lifecycle.mjs restore-hold'*)
    [ "$(on neutral_store "SELECT count(*) FROM pg_class WHERE relname = 'damaged'")" = 0 ]
    hold neutral_store "replaced $3"
    echo '{"record":null}' ;;
  *'lifecycle.mjs restore-put-back'*) [ "$(cat)" = '{"record":null}' ] && on neutral_store 'DELETE FROM commerce_settings' ;;
  *'lifecycle.mjs serve-demo'*) exec sleep 600 ;;
esac
`,
  };
  for (const [path, contents] of Object.entries(files)) {
    mkdirSync(dirname(join(directory, path)), { recursive: true });
    writeFileSync(join(directory, path), contents);
  }
  for (const path of ["node", "lifecycle"]) chmodSync(join(directory, path), 0o755);
  return store;
}
const environment = (extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({ PATH: processEnv.PATH, DOCKER_HOST: processEnv.DOCKER_HOST, HOME: home,
  DOCKER_CONFIG: processEnv.DOCKER_CONFIG ?? join(homedir(), ".docker"), ...extra });
const lifecycle = (store: Store, args: string[], extra?: NodeJS.ProcessEnv) => spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", "lifecycle.mjs", ...args],
  { cwd: store.directory, env: environment({ PWD: store.directory, ...extra }), encoding: "utf8" });
function succeed(store: Store, args: string[], extra?: NodeJS.ProcessEnv) {
  const run = lifecycle(store, args, extra);
  expect(run.status, run.stdout + run.stderr).toBe(0);
  return run;
}
function refuse(store: Store, args: string[], code: string, extra?: NodeJS.ProcessEnv) {
  const run = lifecycle(store, args, extra);
  expect(run.status, run.stdout + run.stderr).toBe(2);
  expect(run.stderr).toContain(code + "\n");
  return run;
}
const backup = (store: Store, ...args: string[]) => succeed(store, ["backup", ...args]).stdout.trim();
const psql = (store: Store, login: string, database: string, sql: string) => execFileSync("docker", ["exec", `${store.project}-database-1`,
  "psql", "-XAtqw", "-v", "ON_ERROR_STOP=1", "-U", login, "-d", database, "-c", sql], { encoding: "utf8" }).trim();
const shop = (store: Store, sql: string) => psql(store, "starter_install", "neutral_store", sql);
const orders = (store: Store) => shop(store, "SELECT string_agg(id, ',' ORDER BY id) FROM paid_order");
const databases = (store: Store) => psql(store, "postgres", "postgres", "SELECT datname FROM pg_database WHERE datname LIKE 'neutral%' ORDER BY 1").split("\n");
/** The stand-in image writes down which hold it was asked for. The hold itself has its own test. */
const held = (store: Store, database = "neutral_store") => psql(store, "starter_install", database, "SELECT value_text FROM commerce_settings WHERE key = 'starter_jobs_hold'");
const createdAt = (file: string) => JSON.parse(execFileSync("tar", ["-xOf", file, "manifest.json"], { encoding: "utf8" })).createdAt as string;
/** A Docker command that first follows `script`. There, "$real" is the true Docker. */
function dockerThat(script: string, name = "docker"): NodeJS.ProcessEnv {
  const directory = mkdtempSync(join(scratch, "bin-")), real = execFileSync("sh", ["-c", `command -v ${name}`], { encoding: "utf8" }).trim();
  writeFileSync(join(directory, name), `#!/bin/sh\nreal='${real}'\n${script}\nexec "$real" "$@"\n`, { mode: 0o755 });
  return { PATH: `${directory}:${processEnv.PATH}` };
}
const application = (store: Store) => JSON.parse(execFileSync("docker", ["inspect", `${store.project}-application-1`], { encoding: "utf8" }))[0];
const builds = (store: Store, script: string) => execFileSync("docker", ["run", "--rm", "--volumes-from", `${store.project}-installation-files`, databaseImage, "sh", "-ec", script], { encoding: "utf8" });
function start(name: string, configuration: string) {
  const store = createStore(name);
  succeed(store, ["up", "--configuration", configuration], { COMPOSE_PROJECT_NAME: store.project, OPENLUP_STARTER_PORT: store.port });
  shop(store, `CREATE TABLE paid_order (id text); INSERT INTO paid_order VALUES ('${name}-1'); CREATE TABLE commerce_settings (key text PRIMARY KEY, value_text text)`);
  // A writable view of the build volume, like the installer has.
  execFileSync("docker", ["create", "--name", `${store.project}-installation-files`, "--label", `com.docker.compose.project=${store.project}`,
    "--volume", `${store.project}_catalogue-builds:/builds`, databaseImage, "true"], { stdio: "pipe" });
  builds(store, "mkdir -p /builds/packs; echo first > /builds/packs/one.json");
  return store;
}

it("backs up and restores the store of the directory, and leaves the other store alone", () => {
  const coffee = start("coffee", "coffee"), other = start("other", "northleaf");
  // No project name, port or configuration in the shell: the directory decides.
  const run = succeed(coffee, ["backup"]), first = run.stdout.trim();
  expect(run.stderr.split("\n")[0]).toBe(`Store: ${coffee.project} (${coffee.directory}), configuration coffee`);
  expect(statSync(first).mode & 0o777).toBe(0o600);
  expect(statSync(dirname(first)).mode & 0o777).toBe(0o700);
  expect(JSON.parse(execFileSync("tar", ["-xOf", first, "manifest.json"], { encoding: "utf8" }))).toMatchObject({
    kind: "openlup-store-backup", store: coffee.project, configuration: "coffee", openlupVersion: "1.2.3", createdAt: expect.stringMatching(/^\d{4}-/u) });
  expect(spawnSync("sh", ["-c", `tar -xOf '${first}' catalogue-builds.tar | tar -tf -`], { encoding: "utf8" }).stdout).not.toContain("password");
  expect(application(coffee).State.Running).toBe(true);

  shop(coffee, "INSERT INTO paid_order VALUES ('coffee-2')");
  builds(coffee, "echo later > /builds/packs/two.json");
  succeed(coffee, ["restore", first]);
  expect(orders(coffee)).toBe("coffee-1");
  expect(builds(coffee, "ls /builds/packs").trim()).toBe("one.json");
  expect(databases(coffee)).toHaveLength(2);
  expect(databases(coffee)[1]).toMatch(/^neutral_store_before_\d{8}_\d{6}$/u);
  // Neither database runs its recurring jobs before a person has compared them.
  expect(held(coffee)).toBe(`restored ${createdAt(first)}`);
  expect(held(coffee, databases(coffee)[1])).toBe(`replaced ${createdAt(first)}`);
  // Its own configuration and port, not the defaults.
  const command: string[] = application(coffee).Config.Cmd;
  expect(command[command.indexOf("--configuration") + 1]).toBe("coffee");
  expect(command[command.indexOf("--port") + 1]).toBe(coffee.port);

  // A later build replaces the image of the running shop. Docker may remove the old one at any time.
  writeFileSync(join(coffee.directory, "Dockerfile"), readFileSync(join(coffee.directory, "Dockerfile"), "utf8").replace('"1.2.3"', '"9.9.9"'));
  execFileSync("docker", ["compose", "--project-name", coffee.project, "build"], { cwd: coffee.directory, env: environment({ OPENLUP_STARTER_PREFLIGHT_HANDOFF: "/dev/null" }), stdio: "pipe" });
  // A second restore uses its own file and keeps both earlier databases.
  shop(coffee, "INSERT INTO paid_order VALUES ('coffee-3')");
  const second = backup(coffee);
  expect(JSON.parse(execFileSync("tar", ["-xOf", second, "manifest.json"], { encoding: "utf8" })).openlupVersion).toBe("1.2.3");
  shop(coffee, "INSERT INTO paid_order VALUES ('coffee-4')");
  builds(coffee, "echo later > /builds/packs/two.json");
  // The containers are gone, as after `docker compose down`. The data is not.
  const containers = ["application", "database"].map(name => `${coffee.project}-${name}-1`);
  for (const action of ["stop", "rm"]) execFileSync("docker", [action, ...containers], { stdio: "pipe" });
  const restored = succeed(coffee, ["restore", second], { OPENLUP_STARTER_PORT: coffee.port });
  expect(orders(coffee)).toBe("coffee-1,coffee-3");
  expect(databases(coffee)).toHaveLength(3);
  expect(builds(coffee, "ls /builds/packs").trim()).toBe("one.json");

  // The printed command brings the previous store back with its builds, and keeps the restored one. It can run again after a failure.
  const [, back] = /To go back to it, run `\.\/lifecycle (restore --back \S+ --configuration coffee)`\./u.exec(restored.stderr)!;
  expect(refuse(coffee, back!.split(" "), "starter_restore_incomplete", dockerThat(`case "$*" in *' psql '*) cat > "$0.in"
    if grep -q 'RENAME TO neutral_store;' "$0.in"; then exit 1; fi; exec "$real" "$@" < "$0.in" ;; esac`)).stderr).toContain("run the same command again");
  succeed(coffee, back!.split(" "));
  expect(orders(coffee)).toBe("coffee-1,coffee-3,coffee-4");
  expect(builds(coffee, "ls /builds/packs; cat /builds/.publication-password").trim()).toBe("one.json\ntwo.json\nsecret");
  expect(held(coffee)).toBe(`replaced ${createdAt(second)}`);
  expect(databases(coffee)).toHaveLength(3);
  // After its success it changes nothing, and names the databases that can still be chosen.
  const serving = application(coffee).State.StartedAt, [, oldest, restoredOne] = databases(coffee);
  expect(refuse(coffee, back!.split(" "), "starter_restore_failed").stderr).toContain(`No database is named ${/neutral\w+/u.exec(back!)![0]}.`);
  expect(refuse(coffee, ["restore", "--back"], "starter_restore_failed").stderr)
    .toMatch(new RegExp(`The database in use is neutral_store\\. You can choose ${oldest}, in use until \\d{4}-\\S+Z; ${restoredOne}, in use until \\S+Z\\.`, "u"));
  expect(application(coffee).State).toMatchObject({ Running: true, StartedAt: serving });
  succeed(coffee, ["restore", "--back", restoredOne!]);
  expect(orders(coffee)).toBe("coffee-1,coffee-3");
  expect(builds(coffee, "ls /builds/packs").trim()).toBe("one.json");

  expect(refuse(other, ["restore", second], "starter_restore_other_store").stderr).toContain(coffee.project);
  // The other store is not a demo. Its database keeps its own mark, and no demo replaces it.
  expect(refuse(other, ["restore", second, "--from", coffee.project], "store_mode_mismatch").stderr).toContain("The database belongs to `test_store` store `northleaf`");
  // Another store from a brief with the same name has other products, prices or plans.
  const foreign = join(scratch, "foreign.tar"), parts = mkdtempSync(join(scratch, "foreign-"));
  execFileSync("tar", ["-xf", backup(other), "-C", parts]);
  writeFileSync(join(parts, "manifest.json"), readFileSync(join(parts, "manifest.json"), "utf8").replace("0123456789abcdef", "fedcba9876543210"));
  execFileSync("tar", ["-cf", foreign, "-C", parts, "manifest.json", "database.dump", "catalogue-builds.tar"]);
  expect(refuse(other, ["restore", foreign], "starter_restore_other_store").stderr).toContain("with other products, prices, plans or market");
  expect(orders(other)).toBe("other-1");
  expect(databases(other)).toEqual(["neutral_store"]);
  succeed(other, ["restore", backup(other)]);
  expect(orders(other)).toBe("other-1");
  expect(psql(other, "postgres", "postgres", "SELECT shobj_description(oid, 'pg_database') FROM pg_database WHERE datname = 'neutral_store'")).toBe(realMarker);
}, 500_000);

it("keeps the running database and the last good file when a step fails", () => {
  const store = start("fails", "coffee"), good = backup(store), files = () => readdirSync(dirname(good));
  const unchanged = () => {
    expect(orders(store)).toBe("fails-1");
    expect(databases(store)).toEqual(["neutral_store"]);
    expect(application(store).State.Running).toBe(true);
    // Its own jobs run again too, because this store was not replaced.
    expect(held(store)).toBe("");
  };
  psql(store, "postgres", "postgres", "ALTER ROLE starter_install NOLOGIN");
  expect(refuse(store, ["backup", "--stop"], "starter_backup_failed").stderr).toContain("The shop is started again.");
  psql(store, "postgres", "postgres", "ALTER ROLE starter_install LOGIN");
  expect(files()).toEqual([good.slice(dirname(good).length + 1)]);

  const bytes = readFileSync(good), damaged = join(scratch, "damaged.tar");
  writeFileSync(damaged, bytes.subarray(0, bytes.length / 2));
  refuse(store, ["restore", damaged], "starter_restore_file_invalid");
  const flipped = Buffer.from(bytes);
  flipped[bytes.indexOf("PGDMP") + 200]! ^= 1;
  writeFileSync(damaged, flipped);
  refuse(store, ["restore", damaged], "starter_restore_file_invalid");
  refuse(store, ["restore", join(scratch, "none.tar")], "starter_restore_file_invalid");
  // Ctrl-C while the command reads a good file does not make it a damaged one.
  refuse(store, ["restore", good], "starter_restore_failed", dockerThat('case "$*" in *" database.dump") kill -INT $PPID; exit 130 ;; esac', "tar"));
  unchanged();

  // A backup that needs more space than the volume has. Loading it would stop PostgreSQL, and with it the shop.
  const parts = join(scratch, "parts"), huge = join(scratch, "huge.tar");
  mkdirSync(parts);
  execFileSync("tar", ["-xf", good, "-C", parts]);
  writeFileSync(join(parts, "manifest.json"), readFileSync(join(parts, "manifest.json"), "utf8").replace(/"databaseBytes": \d+/u, '"databaseBytes": 4000000000000000'));
  execFileSync("tar", ["-cf", huge, "-C", parts, "manifest.json", "database.dump", "catalogue-builds.tar"]);
  expect(refuse(store, ["restore", huge], "starter_restore_failed").stderr).toMatch(/needs \d+ MB of free space/u);
  unchanged();

  // A database that loads but does not pass the installation check never replaces the current one.
  shop(store, "CREATE TABLE broken ()");
  const broken = backup(store);
  shop(store, "DROP TABLE broken");
  const serving = application(store).State.StartedAt;
  expect(refuse(store, ["restore", broken], "starter_restore_failed").stderr).toContain("The shop still serves.");
  unchanged();
  expect(application(store).State.StartedAt).toBe(serving);

  // The stop of the shop takes effect, but its answer is lost, as after Ctrl-C. The shop runs again.
  const lost = refuse(store, ["restore", good], "starter_restore_failed",
    dockerThat(`case "$*" in *' stop application') [ -e "$0.failed" ] || { touch "$0.failed"; "$real" "$@"; exit 1; } ;; esac`));
  expect(lost.stderr).toContain("The shop is started again.");
  unchanged();

  // A program that still uses the store database stops the exchange, and the shop runs again.
  const session = `${store.project}-database-1`;
  execFileSync("docker", ["exec", "--detach", session, "psql", "-U", "starter_install", "-d", "neutral_store", "-c", "SELECT pg_sleep(600)"]);
  refuse(store, ["restore", good], "starter_restore_failed");
  unchanged();
  // The hold of its jobs worked too, but the answer is lost. The command asks the database.
  expect(refuse(store, ["restore", good], "starter_restore_failed", dockerThat(`case "$*" in *' restore-hold '*) "$real" "$@" > /dev/null; exit 1 ;; esac`)).stderr)
    .toContain("The recurring jobs of this store are held now.");
  expect(held(store)).toBe(`replaced ${createdAt(good)}`);
  shop(store, "DELETE FROM commerce_settings");
  unchanged();
  execFileSync("docker", ["exec", session, "psql", "-U", "postgres", "-c", "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE query LIKE '%pg_sleep%' AND pid <> pg_backend_pid()"], { stdio: "pipe" });

  // Ctrl-C ends the loading, but PostgreSQL still works on it. The unfinished database goes away all the same.
  refuse(store, ["restore", good], "starter_restore_failed", dockerThat(`case "$*" in *' pg_restore '*)
    "$real" exec --detach ${session} psql -U starter_install -d neutral_store_incoming -c 'SELECT pg_sleep(600)'; sleep 1; exit 1 ;; esac`));
  unchanged();

  // The answer to the exchange is lost while the exchange still waits. It must not take effect after the command has named the database in use.
  refuse(store, ["restore", good], "starter_restore_failed", dockerThat(`case "$*" in *' psql '*) cat > "$0.in"
    if grep -q 'RENAME TO neutral_store;' "$0.in"; then
      "$real" exec --detach ${session} psql -U starter_install -d neutral_store -c 'SELECT pg_sleep(3)'; sleep 1
      { "$real" "$@" < "$0.in" > /dev/null 2>&1 & }; sleep 1; exit 1
    fi
    exec "$real" "$@" < "$0.in" ;; esac`));
  execFileSync("sleep", ["6"]);
  unchanged();

  // The databases are exchanged, but the builds stop halfway. A repeated restore completes them first, so that the way
  // back to the first database still finds its own.
  builds(store, "echo later > /builds/packs/two.json");
  const halfway = refuse(store, ["restore", good], "starter_restore_incomplete", dockerThat(`case "$*" in *'mv .incoming '*) exit 1 ;; esac`));
  const [, first, at] = /restore --back (neutral_store_before_(\w+))/u.exec(halfway.stderr)!;
  builds(store, `cd /builds; mv .incoming .incoming-${at}; mkdir .before-${at}.part; mv packs .before-${at}.part/`);
  shop(store, "INSERT INTO paid_order VALUES ('restored')");
  expect(succeed(store, ["restore", good]).stderr).toContain(`Earlier restores kept ${first}.`);
  succeed(store, ["restore", "--back", first!]);
  expect(orders(store)).toBe("fails-1");
  expect(builds(store, "ls /builds/packs").trim()).toBe("one.json\ntwo.json");
  expect(application(store).State.Running).toBe(true);
}, 600_000);

it("finishes a restore after the connection is lost, and uses the port that was asked for", async () => {
  const store = start("connection", "coffee"), file = backup(store);
  const server = createServer().listen(0, "127.0.0.1");
  await new Promise(done => server.once("listening", done));
  try {
    const taken = String((server.address() as AddressInfo).port);
    expect(refuse(store, ["restore", file], "starter_restore_failed", { OPENLUP_STARTER_PORT: taken }).stderr).toContain(`Another program uses port ${taken}.`);
    expect(orders(store)).toBe("connection-1");
  } finally { await new Promise(done => server.close(done)); }

  // The terminal goes away right after the shop has stopped: a signal for the whole session, and nobody who reads the output.
  shop(store, "INSERT INTO paid_order VALUES ('connection-2'); CREATE TABLE damaged ()");
  const port = String(Number(store.port) + 1);
  const run = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings", "lifecycle.mjs", "restore", file], { cwd: store.directory, detached: true,
    env: environment({ PWD: store.directory, OPENLUP_STARTER_PORT: port, ...dockerThat(`case "$*" in *' stop application') "$real" "$@"; kill -HUP -- "-$PPID"; sleep 1; exit 0 ;; esac`) }) });
  let output = "";
  run.stderr.on("data", (bytes: Buffer) => {
    output += bytes.toString();
    if (output.includes("Interrupted.")) { run.stdout.destroy(); run.stderr.destroy(); }
  });
  const [status, signal] = await new Promise<[number | null, string | null]>(done => run.once("exit", (code, name) => done([code, name])));
  expect([status, signal], output).toEqual([0, null]);
  expect(output).toContain(`Port: ${port}\n`);
  expect(output).toContain("Interrupted. The change has begun, so the command finishes it.");
  expect(orders(store)).toBe("connection-1");
  expect(held(store)).toBe(`restored ${createdAt(file)}`);
  expect(application(store).State.Running).toBe(true);
  const command: string[] = application(store).Config.Cmd;
  expect(command[command.indexOf("--port") + 1]).toBe(port);

  // The damaged database could not take the hold of its jobs. It never comes back into use without one, because the
  // restored store can have charged the same renewals. That holds after a restart of the computer too.
  const before = databases(store), [, previous] = before, containers = ["database", "application"].map(name => `${store.project}-${name}-1`);
  const refusedAsUnheld = (running: boolean) => {
    expect(refuse(store, ["restore", "--back", previous!], "starter_restore_failed").stderr).toContain(`The recurring jobs of ${previous} are not held.`);
    expect(databases(store)).toEqual(before);
    expect(orders(store)).toBe("connection-1");
    expect(held(store)).toBe(`restored ${createdAt(file)}`);
    expect(application(store).State.Running).toBe(running);
  };
  refusedAsUnheld(true);
  execFileSync("docker", ["stop", ...containers], { stdio: "pipe" });
  refusedAsUnheld(false);
  execFileSync("docker", ["start", ...containers], { stdio: "pipe" });
  refusedAsUnheld(true);
  psql(store, "starter_install", previous!, "INSERT INTO commerce_settings VALUES ('starter_jobs_hold', 'by hand')");
  succeed(store, ["restore", "--back", previous!]);
  expect(orders(store)).toBe("connection-1,connection-2");
  expect(held(store)).toBe("by hand");
  expect(application(store).State.Running).toBe(true);
}, 500_000);

it("gives an existing store the commands after its usual start", () => {
  const released = JSON.parse(readFileSync(join(starter, "release-inputs/openlup-core-v1.17.1/snapshot.json"), "utf8")).files["compose.yaml"] as string;
  const store = createStore("existing"), path = join(store.directory, "compose.yaml");
  writeFileSync(path, released);
  succeed(store, ["up", "--configuration", "coffee"], { COMPOSE_PROJECT_NAME: store.project, OPENLUP_STARTER_PORT: store.port });
  shop(store, "CREATE TABLE paid_order (id text); INSERT INTO paid_order VALUES ('existing-1')");
  writeFileSync(path, compose);
  const file = backup(store), refused = refuse(store, ["restore", file], "starter_restore_update_required");
  // The printed command works as it is, in a shell that knows nothing about the store.
  const [, project, port, args] = /`COMPOSE_PROJECT_NAME=(\S+) OPENLUP_STARTER_PORT=(\d+) \.\/lifecycle (up --configuration \S+)`/u.exec(refused.stderr)!;
  expect([project, port]).toEqual([store.project, store.port]);
  succeed(store, args!.split(" "), { COMPOSE_PROJECT_NAME: project, OPENLUP_STARTER_PORT: port });
  shop(store, "CREATE TABLE commerce_settings (key text PRIMARY KEY, value_text text); CREATE TABLE damaged ()");
  expect(succeed(store, ["restore", file]).stderr).toContain("Its recurring jobs are not held. The command refuses before they are.");
  expect(orders(store)).toBe("existing-1");

  writeFileSync(join(store.directory, "package-lock.json"), '{"packages":{"node_modules/@openlup/platform":{"version":"1.2.2"}}}');
  refuse(store, ["restore", file], "starter_restore_version_newer");
  expect(refuse(store, ["backup"], "starter_runtime_project_mismatch", { COMPOSE_PROJECT_NAME: "another" }).stderr).toContain("Unset COMPOSE_PROJECT_NAME");
}, 400_000);

it("moves a store to a new server with the file and the store directory", () => {
  const old = start("old", "coffee"), file = backup(old, "--stop");
  expect(application(old).State.Running).toBe(false);
  const moved = createStore("moved"), copy = join(scratch, "store-backup.tar"), shell = { COMPOSE_PROJECT_NAME: moved.project, OPENLUP_STARTER_PORT: moved.port };
  cpSync(file, copy);
  // Inside the store directory, the image build would copy the customer data.
  const inside = join(moved.directory, "store-backup.tar");
  cpSync(file, inside);
  refuse(moved, ["restore", "store-backup.tar", "--from", old.project], "starter_restore_file_invalid", shell);
  rmSync(inside);
  refuse(moved, ["restore", "../store-backup.tar"], "starter_restore_other_store", shell);
  // The empty database that made the logins cannot be removed. The restored store starts all the same.
  const unremoved = succeed(moved, ["restore", copy, "--from", old.project], { ...shell, ...dockerThat(`case "$*" in *' psql '*) cat > "$0.in"
    if grep -q '^DROP DATABASE neutral_store_before_' "$0.in"; then exit 1; fi; exec "$real" "$@" < "$0.in" ;; esac`) });
  const [, empty] = databases(moved);
  expect(unremoved.stderr).toContain(`The empty database ${empty} could not be removed.`);
  psql(moved, "postgres", "postgres", `DROP DATABASE ${empty}`);
  succeed(moved, ["down"]);
  execFileSync("docker", ["volume", "rm", `${moved.project}_database`, `${moved.project}_catalogue-builds`], { stdio: "pipe" });
  succeed(moved, ["restore", copy, "--from", old.project], shell);
  expect(orders(moved)).toBe("old-1");
  expect(databases(moved)).toEqual(["neutral_store"]);
  expect(application(moved).Config.Cmd).toContain("coffee");

  // A copied directory still names the old project. It must not reach the store there.
  const copied = { ...old, directory: join(scratch, "copied") };
  cpSync(old.directory, copied.directory, { recursive: true });
  refuse(copied, ["backup"], "starter_runtime_project_other_store");
  refuse(copied, ["restore", file], "starter_runtime_project_other_store");
  refuse(old, ["backup", "--database-url", "postgresql://db.example.test/store"], "starter_backup_external_database");
  expect(existsSync(join(copied.directory, ".context/compose-project"))).toBe(true);
}, 400_000);
