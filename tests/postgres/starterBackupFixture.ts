/**
 * Shared Docker Compose + PostgreSQL backup/restore fixture for starter backup suites.
 * Real: backup/restore commands, Docker Compose, PostgreSQL, login rules and volumes.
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
export const compose = readFileSync(join(starter, "compose.yaml"), "utf8");
const databaseImage = /image: (postgres:\S+)/u.exec(compose)![1]!;
export const marker = "openlup-neutral-store-demo-v1";
export const realMarker = "openlup-store-v1:test_store:northleaf:0123456789abcdef";
const managed = ["compose.yaml", "lifecycle", "lifecycle.mjs", "lifecycle-backup.mjs", "lifecycle-refusals.mjs", "browser-groups.mjs", "host/healthcheck.ts",
  "host/runtime-database.ts", "host/demonstration-marker.ts", "installation/refusals.ts", "shared/refusals.ts", "shared/route-table.ts", "shared/store-mode.ts", "shared/seed-physical.ts", "shared/action-path.ts"];
const report = (configuration: string) => JSON.stringify({ formatVersion: 1, state: "satisfied", exitCode: 0, configuration, packs: [], findings: [] });
const fakeNodeScript = `#!/bin/sh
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
`;

export interface Store { directory: string; project: string; port: string }

export function setupStarterBackupBaseImage(): string {
  const baseImage = `openlup-starter-backup-base-${process.pid}-${randomUUID().slice(0, 8)}`;
  const buildDir = mkdtempSync(join(realpathSync(tmpdir()), "starter-backup-base-"));
  try {
    writeFileSync(join(buildDir, "node"), fakeNodeScript);
    chmodSync(join(buildDir, "node"), 0o755);
    writeFileSync(join(buildDir, ".dockerignore"), "*\n!node\n");
    writeFileSync(join(buildDir, "Dockerfile"), `FROM ${databaseImage} AS source\nCOPY node /usr/local/bin/node\nRUN mkdir -p /application/.context/catalogue-builds /application/node_modules/@openlup/platform\n# The real image declares no volume of its own.\nFROM scratch\nCOPY --from=source / /\n`);
    execFileSync("docker", ["build", "-q", "-t", baseImage, buildDir], { stdio: "pipe" });
  } finally {
    rmSync(buildDir, { recursive: true, force: true });
  }
  return baseImage;
}

export function teardownStarterBackupBaseImage(baseImage: string): void {
  try { execFileSync("docker", ["image", "rm", "-f", baseImage], { stdio: "pipe" }); } catch { /* ignore if absent */ }
}

export function createStarterBackupContext(baseImage: string) {
  mkdirSync(join(starter, ".context"), { recursive: true });
  // The starter modules resolve their packages from the repository.
  const scratch = mkdtempSync(join(starter, ".context/starter-backup-"));
  const home = mkdtempSync(join(realpathSync(tmpdir()), "starter-backup-home-"));
  const projects: string[] = [];

  /** The image answers for the installer, the application and its probes. The database work is real. */
  function createStore(name: string): Store {
    const directory = join(scratch, name), project = `backup-${name}-${randomUUID().slice(0, 8)}`;
    const store = { directory, project, port: String(20_000 + Math.floor(Math.random() * 20_000)) };
    projects.push(project);
    const files = {
      ...Object.fromEntries(managed.map(path => [path, readFileSync(join(starter, path), "utf8")])),
      "package.json": '{"type":"module"}',
      "package-lock.json": '{"packages":{"node_modules/@openlup/platform":{"version":"1.2.3"}}}',
      "owned/store.config.ts": 'export const configurations = { supplements: 1, coffee: 1, northleaf: 1 };\nexport const selectConfiguration = (id = "supplements") => ({ id, mode: id === "northleaf" ? "test_store" : "demo", legal: {}, renewal: { enabled: false }, ...(id === "northleaf" ? { soleStore: "0123456789abcdef" } : {}) });',
      "shared/config.ts": `import { env } from "node:process";
export const assertConfig = () => {}, assertConfigurationId = () => {}, isConfigurationId = () => true, parseStarterPort = (value = env.OPENLUP_STARTER_PORT || 4319) => Number(value);`,
      "Dockerfile": `FROM ${baseImage}\nRUN echo '{"version":"1.2.3"}' > /application/node_modules/@openlup/platform/package.json\n`,
      ".dockerignore": "*\n!node\n",
      "node": fakeNodeScript,
    };
    for (const [path, contents] of Object.entries(files)) {
      mkdirSync(dirname(join(directory, path)), { recursive: true });
      writeFileSync(join(directory, path), contents);
    }
    for (const path of ["node", "lifecycle"]) chmodSync(join(directory, path), 0o755);
    return store;
  }

  const environment = (extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({
    PATH: processEnv.PATH, DOCKER_HOST: processEnv.DOCKER_HOST, HOME: home,
    DOCKER_CONFIG: processEnv.DOCKER_CONFIG ?? join(homedir(), ".docker"), ...extra,
  });
  const lifecycle = (store: Store, args: string[], extra?: NodeJS.ProcessEnv) =>
    spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", "lifecycle.mjs", ...args],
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
  const orders = (store: Store, database = "neutral_store") => psql(store, "starter_install", database, "SELECT string_agg(id, ',' ORDER BY id) FROM paid_order");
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

  function cleanup() {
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
  }

  return {
    scratch, home, projects, createStore, environment, lifecycle, succeed, refuse, backup, psql,
    shop, orders, databases, held, createdAt, dockerThat, application, builds, start, cleanup,
  };
}
