/**
 * Interrupted-restore, upgrade-before-restore and server-move proofs (split from starterBackup.test.ts).
 */
import { execFileSync, spawn } from "node:child_process";
import { cpSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from "vitest";
import {
  compose,
  createStarterBackupContext,
  setupStarterBackupBaseImage,
  starter,
  teardownStarterBackupBaseImage,
} from "./starterBackupFixture.js";

let baseImage: string;
let b: ReturnType<typeof createStarterBackupContext>;

beforeAll(() => { baseImage = setupStarterBackupBaseImage(); }, 120_000);
afterAll(() => { teardownStarterBackupBaseImage(baseImage); }, 60_000);
beforeEach(() => { b = createStarterBackupContext(baseImage); });
afterEach(() => { b.cleanup(); }, 60_000);

it("finishes a restore after the connection is lost, and uses the port that was asked for", async () => {
  const { start, backup, refuse, shop, orders, held, createdAt, application, environment, dockerThat } = b;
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
    env: environment({ PWD: store.directory, OPENLUP_STARTER_PORT: port, ...dockerThat(`case "$*" in *' stop application') "$real" "$@"; kill -s HUP -- "-$PPID"; sleep 1; exit 0 ;; esac`) }) });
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
}, 500_000);

it("gives an existing store the commands after its usual start", () => {
  const { createStore, succeed, refuse, backup, shop, orders } = b;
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
  expect(succeed(store, ["restore", file]).stderr).toContain("Its recurring jobs are not held. Do not start a store with it.");
  expect(orders(store)).toBe("existing-1");

  writeFileSync(join(store.directory, "package-lock.json"), '{"packages":{"node_modules/@openlup/platform":{"version":"1.2.2"}}}');
  refuse(store, ["restore", file], "starter_restore_version_newer");
  expect(refuse(store, ["backup"], "starter_runtime_project_mismatch", { COMPOSE_PROJECT_NAME: "another" }).stderr).toContain("Unset COMPOSE_PROJECT_NAME");
}, 400_000);

it("moves a store to a new server with the file and the store directory", () => {
  const { scratch, createStore, start, succeed, refuse, backup, psql, orders, databases, application, dockerThat } = b;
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
  refuse(old, ["backup", "--database-url", "http://db.example.test/store"], "starter_external_database_url_invalid");
  refuse(old, ["backup", "--database-url", "postgresql://db.example.test/store?options=-c%20search_path=public"], "starter_external_database_url_invalid");
  refuse(old, ["backup", "--database-url", "postgresql://user:pw@127.0.0.1:1/store"], "starter_backup_failed");
  expect(existsSync(join(copied.directory, ".context/compose-project"))).toBe(true);
}, 400_000);
