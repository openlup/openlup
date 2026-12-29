/**
 * A store started by the released 1.16.0 starter also starts under the current one, on the same volumes.
 * Real: both lifecycles, Docker Compose, PostgreSQL and its volumes, and a terminal.
 * Replaced: the application image and the store configuration, so that the test needs no package installation.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from "vitest";
import {
  createUpgradeVolumesContext,
  lifecycle,
  question,
  released,
  setupUpgradeVolumesBaseImage,
  starter,
  teardownUpgradeVolumesBaseImage,
} from "./starterUpgradeVolumesFixture.js";

let baseImage: string;
let u: ReturnType<typeof createUpgradeVolumesContext>;

beforeAll(() => { baseImage = setupUpgradeVolumesBaseImage(); }, 120_000);
afterAll(() => { teardownUpgradeVolumesBaseImage(baseImage); }, 60_000);
beforeEach(() => { u = createUpgradeVolumesContext(baseImage); });
afterEach(() => { u.cleanup(); }, 60_000);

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
  const { ctx, writeCurrent, succeed, succeedInTerminal, expectKept, startReleased } = u;
  const before = startReleased();
  writeCurrent();
  succeed("up", "--json");
  expectKept(before);
  succeedInTerminal([process.execPath, ...lifecycle, "up"]);
  // Compose itself, with the one input that it otherwise refuses to start without.
  writeFileSync(join(ctx.store, "handoff"), "");
  succeedInTerminal(["docker", "compose", "up", "--detach", "database"], { OPENLUP_STARTER_PREFLIGHT_HANDOFF: join(ctx.store, "handoff") });
  expectKept(before);
}, 240_000);

it("upgrades a store that 1.16.0 stopped", () => {
  const { writeCurrent, succeed, expectKept, startReleased } = u;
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
  const { ctx, writeCurrent, succeed, expectKept, startReleased } = u;
  const real = ctx.store, link = join(ctx.scratch, "link");
  mkdirSync(real);
  symlinkSync(real, link);
  ctx.store = link;
  const before = startReleased();
  writeCurrent();
  for (const args of [["up", "--json"], ["up", "--json"], ["down"], ["up", "--json"]]) succeed(...args);
  expectKept(before);
  ctx.store = join(ctx.scratch, "renamed");
  renameSync(real, ctx.store);
  succeed("up", "--json");
  succeed("down");
  succeed("up", "--json");
  expectKept(before);
}, 240_000);

it("upgrades a store whose override changes storage options and the listener", () => {
  const { ctx, writeCurrent, succeed, expectKept, startReleased } = u;
  const bound = join(ctx.scratch, "bound");
  mkdirSync(bound);
  mkdirSync(ctx.store);
  writeFileSync(join(ctx.store, "compose.override.yaml"), `services:
  application:
    ports: !override ["0.0.0.0:${ctx.port}:8080"]
volumes:
  catalogue-builds: { driver_opts: { type: none, o: bind, device: ${JSON.stringify(bound)} } }
`);
  const before = startReleased();
  writeCurrent();
  for (const args of [["up", "--json"], ["up", "--json"], ["down"], ["up", "--json"]]) succeed(...args);
  expectKept(before);
}, 240_000);

it("refuses an override that names another database volume, and keeps the one in use", () => {
  const { ctx, writeReleased, writeCurrent, succeed, placeOrder, volumes, containers, mount, refused, expectKept } = u;
  const external = `${ctx.project}-external`;
  execFileSync("docker", ["volume", "create", external], { stdio: "pipe" });
  mkdirSync(ctx.store);
  writeFileSync(join(ctx.store, "compose.override.yaml"), `volumes:\n  database: { external: true, name: ${external} }\n`);
  // 1.16.0 applies the override to the installer only. Depending on the Compose version, its first or second start
  // moves the database to the volume of compose.yaml.
  writeReleased();
  succeed("up");
  succeed("up");
  expect(mount()).toBe(`${ctx.project}_database`);
  placeOrder();
  const before = volumes(), running = containers();
  expect(before).toContain(external);
  writeCurrent();
  // The installer would otherwise update one volume, and the application would use the other.
  expect(refused(ctx.store, "up", "--json")).toBe("starter_compose_storage_unsupported");
  expect(containers()).toBe(running);
  expectKept(before);
  rmSync(join(ctx.store, "compose.override.yaml"));
  for (const args of [["up", "--json"], ["down"], ["up", "--json"]]) {
    succeed(...args);
    if (args[0] === "up") expect(mount()).toBe(`${ctx.project}_database`);
  }
  expectKept(before);
}, 240_000);
