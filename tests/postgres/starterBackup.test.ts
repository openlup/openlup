/**
 * `./lifecycle backup` and `restore` keep a store's orders safe.
 * Real: both commands, Docker Compose, PostgreSQL, its login rules and its volumes.
 * Replaced: the application image and the store configuration, so that the test needs no package installation.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from "vitest";
import {
  createStarterBackupContext,
  realMarker,
  setupStarterBackupBaseImage,
  teardownStarterBackupBaseImage,
} from "./starterBackupFixture.js";

let baseImage: string;
let b: ReturnType<typeof createStarterBackupContext>;

beforeAll(() => { baseImage = setupStarterBackupBaseImage(); }, 120_000);
afterAll(() => { teardownStarterBackupBaseImage(baseImage); }, 60_000);
beforeEach(() => { b = createStarterBackupContext(baseImage); });
afterEach(() => { b.cleanup(); }, 60_000);

it("backs up and restores the store of the directory, and leaves the other store alone", () => {
  const { scratch, environment, succeed, refuse, backup, psql, shop, orders, databases, held, createdAt, application, builds, start } = b;
  const coffee = start("coffee", "coffee"), other = start("other", "northleaf");
  // No project name, port or configuration in the shell: the directory decides.
  const run = succeed(coffee, ["backup"]), first = run.stdout.trim();
  expect(run.stderr.split("\n")[0]).toBe(`Store: ${coffee.project} (${coffee.directory}), configuration coffee`);
  expect(statSync(first).mode & 0o777).toBe(0o600);
  expect(statSync(dirname(first)).mode & 0o777).toBe(0o700);
  expect(JSON.parse(execFileSync("tar", ["-xOf", first, "manifest.json"], { encoding: "utf8" }))).toMatchObject({
    kind: "openlup-store-backup", store: coffee.project, configuration: "coffee", openlupVersion: "1.2.3", createdAt: expect.stringMatching(/^\d{4}-/u) });
  const packed = spawnSync("sh", ["-c", `tar -xOf '${first}' catalogue-builds.tar | tar -tf -`], { encoding: "utf8" }).stdout;
  expect(packed).toContain("one.json");
  expect(packed).not.toContain("password");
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

  const [oldest, previous] = databases(coffee).slice(1);
  expect(restored.stderr).toContain(`The previous one is kept as ${previous}. Earlier restores kept ${oldest}.`);
  expect(held(coffee, previous)).toBe(`replaced ${createdAt(second)}`);
  expect(orders(coffee, previous)).toBe("coffee-1,coffee-3,coffee-4");
  expect(builds(coffee, `cat /builds/.publication-password; ls /builds/.before-${previous!.slice(-15)}/packs`).trim()).toBe("secret\none.json\ntwo.json");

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
  const { scratch, start, succeed, refuse, backup, psql, shop, orders, databases, held, createdAt, dockerThat, application, builds } = b;
  const store = start("fails", "coffee"), good = backup(store), files = () => readdirSync(dirname(good));
  const unchanged = () => {
    expect(orders(store)).toBe("fails-1");
    expect(databases(store)).toEqual(["neutral_store"]);
    expect(application(store).State.Running).toBe(true);
    expect(builds(store, "ls /builds/packs").trim()).toBe("one.json");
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

  // The exchange works, but its answer is lost and the database does not say which one is in use. Then a restore exchanges the
  // databases, but not the builds. The next restore completes both, so that every database keeps its own builds.
  builds(store, "echo later > /builds/packs/two.json");
  expect(refuse(store, ["restore", good], "starter_restore_incomplete", dockerThat(`case "$*" in *' psql '*) [ ! -e "$0.silent" ] || exit 1; cat > "$0.in"
    if grep -q 'RENAME TO neutral_store;' "$0.in"; then "$real" "$@" < "$0.in"; touch "$0.silent"; exit 1; fi; exec "$real" "$@" < "$0.in" ;; esac`)).stderr).toContain("The database stopped answering during the exchange.");
  refuse(store, ["restore", good], "starter_restore_incomplete", dockerThat(`case "$*" in *'take() {'*) exit 1 ;; esac`));
  // A refused restore in between does not say that the orders from before are back, and moves no builds that are in use.
  expect(refuse(store, ["restore", broken], "starter_restore_failed").stderr).toContain("The store uses the same database as before this command.");
  expect(builds(store, "ls /builds/packs").trim()).toBe("one.json\ntwo.json");
  // The first attempt can also have stopped in the middle of its work, and a start after that has written a new build.
  const [first, second] = databases(store).slice(1).map(name => name.slice(-15));
  builds(store, `cd /builds; echo own > .incoming-${first}/packs/second.json; mkdir .before-${first}.part; mv packs .before-${first}.part/; mkdir packs; echo new > packs/new.json`);
  succeed(store, ["restore", good]);
  expect(orders(store)).toBe("fails-1");
  expect(builds(store, `cd /builds; ls packs .before-${first}/packs .before-${second}/packs; ls -d .incoming* || true`).trim().split(/\n+/u)).toEqual(
    [`.before-${first}/packs:`, "new.json", "one.json", "two.json", `.before-${second}/packs:`, "one.json", "second.json", "packs:", "one.json"]);
  expect(application(store).State.Running).toBe(true);
}, 600_000);
