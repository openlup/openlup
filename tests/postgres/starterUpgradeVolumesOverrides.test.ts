/**
 * Override, relink, reset and workspace-label continuity proofs for starter upgrades (split from starterUpgradeVolumes.test.ts).
 */
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from "vitest";
import {
  createUpgradeVolumesContext,
  lifecycle,
  setupUpgradeVolumesBaseImage,
  teardownUpgradeVolumesBaseImage,
} from "./starterUpgradeVolumesFixture.js";

let baseImage: string;
let u: ReturnType<typeof createUpgradeVolumesContext>;

beforeAll(() => { baseImage = setupUpgradeVolumesBaseImage(); }, 120_000);
afterAll(() => { teardownUpgradeVolumesBaseImage(baseImage); }, 60_000);
beforeEach(() => { u = createUpgradeVolumesContext(baseImage); });
afterEach(() => { u.cleanup(); }, 60_000);

it("continues with the volume of an override when compose.yaml names it too", () => {
  const { ctx, writeCurrent, succeed, placeOrder, volumes, containers, mount, refusal, expectKept } = u;
  const external = `${ctx.project}-external`, entry = `database: { external: true, name: ${external} }`;
  execFileSync("docker", ["volume", "create", external], { stdio: "pipe" });
  // The state after one start with Compose versions that keep the installer's database: the orders are in this volume.
  writeCurrent();
  const path = join(ctx.store, "compose.yaml"), compose = readFileSync(path, "utf8");
  writeFileSync(path, compose.replace("\n  database:\n  installation-socket:", `\n  ${entry}\n  installation-socket:`));
  succeed("up", "--json");
  placeOrder();
  writeFileSync(path, compose);
  const before = volumes(), running = containers();
  expect(mount()).toBe(external);
  for (const override of [`volumes:\n  ${entry}\n`,
    `services:\n  database:\n    volumes: ["extra:/var/lib/postgresql/data"]\nvolumes:\n  extra: { external: true, name: ${external} }\n`]) {
    writeFileSync(join(ctx.store, "compose.override.yaml"), override);
    const { code, finding } = refusal(ctx.store, "up", "--json");
    expect(code).toBe("starter_compose_storage_unsupported");
    expect(finding.observed).toContain(external);
  }
  expect(containers()).toBe(running);
  expectKept(before);
  // The advice for orders in this volume, the same for both forms: compose.yaml names it.
  rmSync(join(ctx.store, "compose.override.yaml"));
  writeFileSync(path, compose.replace("\n  database:\n  installation-socket:", `\n  ${entry}\n  installation-socket:`));
  for (const args of [["up", "--json"], ["down"], ["up", "--json"]]) {
    succeed(...args);
    if (args[0] === "up") expect(mount()).toBe(external);
  }
  expectKept(before);
}, 240_000);

it("refuses the project of a store in another directory until that store is down", () => {
  const { ctx, writeCurrent, succeed, placeOrder, volumes, containers, refusal, refused, expectKept } = u;
  writeCurrent();
  succeed("up", "--json");
  placeOrder();
  const first = ctx.store, before = volumes(), running = containers();
  ctx.store = join(ctx.scratch, "second");
  writeCurrent();
  const second = ctx.store, code = "starter_runtime_project_other_store";
  for (const args of [["up", "--json"], ["up"], ["down"]]) expect(refused(second, ...args)).toBe(code);
  // A copied directory brings the project record of the original with it.
  mkdirSync(join(second, ".context"), { mode: 0o700, recursive: true });
  writeFileSync(join(second, ".context/compose-project"), ctx.project + "\n", { mode: 0o600 });
  for (const args of [["up", "--json"], ["down"]]) expect(refused(second, ...args)).toBe(code);
  // Compose would change this name to lowercase and stop the first store.
  rmSync(join(second, ".context/compose-project"));
  ctx.env.COMPOSE_PROJECT_NAME = ctx.project.toUpperCase();
  expect(refused(second, "down")).toBe("starter_installation_failed");
  ctx.env.COMPOSE_PROJECT_NAME = ctx.project;
  expect(containers()).toBe(running);
  expectKept(before);
  ctx.store = first;
  succeed("up", "--json");
  succeed("down");
  // The second directory can now take the store over, for example after an upgrade in a new directory.
  ctx.store = second;
  succeed("up", "--json");
  expectKept(before);
  expect(refused(first, "down")).toBe(code);
  expect(refused(first, "up", "--json")).toBe(code);
  // The second directory moves, and another store takes its old path. The printed command stops the moved store only.
  ctx.store = join(ctx.scratch, "moved");
  renameSync(second, ctx.store);
  mkdirSync(second);
  writeFileSync(join(second, "compose.yaml"), "");
  const advice = /`(docker compose --project-name \S+ down)`/u.exec(refusal(ctx.store, "up", "--json").finding.fix)![1]!;
  execFileSync("sh", ["-c", advice], { cwd: ctx.store, env: { ...ctx.env, COMPOSE_PROJECT_NAME: "another" }, stdio: "pipe" });
  succeed("up", "--json");
  expectKept(before);
  succeed("down");
}, 240_000);

it("ignores a container that docker compose run left behind", () => {
  const { ctx, writeCurrent, succeed, placeOrder, volumes, containers, refusal, refused, expectKept } = u;
  writeCurrent();
  succeed("up", "--json");
  placeOrder();
  const first = ctx.store, before = volumes(), second = join(ctx.scratch, "second"), code = "starter_runtime_project_other_store";
  ctx.store = second;
  writeCurrent();
  // From the second directory, with the exported name of the first store and without --rm.
  writeFileSync(join(second, "handoff"), "");
  execFileSync("docker", ["compose", "run", "--no-deps", "--no-TTY", "--entrypoint", "true", "database"],
    { cwd: second, env: { ...ctx.env, PWD: second, OPENLUP_STARTER_PREFLIGHT_HANDOFF: join(second, "handoff") }, stdio: "pipe" });
  const folders = () => execFileSync("docker", ["ps", "--all", "--filter", `label=com.docker.compose.project=${ctx.project}`,
    "--format", '{{.Label "com.docker.compose.project.working_dir"}}'], { encoding: "utf8" }).split("\n");
  expect(folders()[0]).toBe(realpathSync(second));
  const running = containers();
  // The guide's command still prints the volume of the running store.
  const guide = readFileSync("packages/core/docs/guide/how-to/build/customize-the-starter.md", "utf8");
  const inspect = /```sh\n([^`]*docker inspect[^`]*)```/u.exec(guide)![1]!;
  expect(execFileSync("sh", ["-c", inspect], { env: { ...ctx.env, PROJECT: ctx.project }, encoding: "utf8" }).trim()).toBe(`${ctx.project}_database`);
  // `down` in the second directory does not stop the first store.
  const answer = refusal(second, "up", "--json");
  expect([answer.code, refused(second, "down")]).toEqual([code, code]);
  expect(containers()).toBe(running);
  expectKept(before);
  // The first store is not refused in its own directory.
  ctx.store = first;
  succeed("up", "--json");
  expectKept(before);
  // The printed command leaves that container behind, and the second directory can continue the store.
  execFileSync("sh", ["-c", /`(docker compose --project-name \S+ down)`/u.exec(answer.finding.fix)![1]!], { cwd: second, env: ctx.env, stdio: "pipe" });
  expect(folders()[0]).toBe(realpathSync(second));
  ctx.store = second;
  succeed("up", "--json");
  expectKept(before);
  succeed("down");
}, 240_000);

it("stops the printed reset recipe at a refusal, before it deletes the volumes of another store", () => {
  const { ctx, writeCurrent, succeed, psql, placeOrder, volumes, containers, expectKept } = u;
  const guide = readFileSync("packages/core/docs/guide/how-to/build/customize-the-starter.md", "utf8");
  const section = guide.slice(guide.indexOf("## Reset an interrupted first install"));
  const recipe = /```sh\n([^`]+)```/u.exec(section)![1]!;
  // A shell that reads its input goes on after a failed line, as after a paste.
  const paste = (cwd: string, PROJECT = ctx.project) => spawnSync("sh", [], { cwd, input: recipe, encoding: "utf8",
    env: { ...ctx.env, PWD: cwd, PATH: `${dirname(process.execPath)}:${ctx.env.PATH}`, PROJECT } });
  writeCurrent();
  succeed("up", "--json");
  placeOrder();
  const first = ctx.store, before = volumes(), running = containers();
  ctx.store = join(ctx.scratch, "second");
  writeCurrent();
  // Without a name, nothing runs, not even in the directory of the store.
  for (const cwd of [first, ctx.store]) expect(paste(cwd, "").status).not.toBe(0);
  expect(containers()).toBe(running);
  const stopped = paste(ctx.store);
  expect(stopped.stderr).toContain("starter_runtime_project_other_store");
  expect(containers()).toBe(running);
  expectKept(before);
  // A directory that is assigned to another project.
  mkdirSync(join(ctx.store, ".context"), { mode: 0o700, recursive: true });
  writeFileSync(join(ctx.store, ".context/compose-project"), "volumes-another\n", { mode: 0o600 });
  expect(paste(ctx.store).stderr).toContain("starter_runtime_project_mismatch");
  expect(containers()).toBe(running);
  expectKept(before);
  // In its own directory the recipe resets the store.
  ctx.store = first;
  const reset = paste(ctx.store);
  expect(reset.status, reset.stdout + reset.stderr).toBe(0);
  expect(psql("SELECT to_regclass('paid_order') IS NULL")).toBe("t");
  succeed("down");
}, 240_000);

it("keeps the data of a store made by an unreleased starter that labelled its volumes", () => {
  const { ctx, writeCurrent, succeed, placeOrder, volumes, expectKept } = u;
  writeCurrent();
  const path = join(ctx.store, "compose.yaml"), compose = readFileSync(path, "utf8"), start = compose.indexOf("\nvolumes:\n");
  const workspace = createHash("sha256").update(ctx.store).digest("hex");
  writeFileSync(path, compose.slice(0, start) + compose.slice(start).replace(/^ {2}(?:database|installation-socket|catalogue-builds):$/gmu,
    line => `${line}\n    labels:\n      com.openlup.starter.workspace: "${workspace}"`));
  succeed("up");
  placeOrder();
  const before = volumes();
  expect(before).toContain(workspace);
  writeFileSync(path, compose);
  const run = spawnSync(process.execPath, [...lifecycle, "up", "--json"], { cwd: ctx.store, env: ctx.env, encoding: "utf8" });
  expect(run.status, run.stdout + run.stderr).toBe(0);
  expect(JSON.parse(run.stdout).state).toBe("satisfied");
  expectKept(before);
}, 240_000);
