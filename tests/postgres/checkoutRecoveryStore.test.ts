import { createHash } from "node:crypto";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Pool } from "pg";
import { expect, it } from "vitest";
import { copyTransferObjects, createFilesystemTransferObjects, type TransferObject } from "@openlup/platform/portability";
import { installAccountCart } from "../../examples/neutral-store/installation/account-cart.js";
import { selectPlatformMigrationManifest } from "../../scripts/platform-migration-manifest.js";
import { restoreConnectedNativeStore } from "../../server/adapters/postgres/connectedStoreRestore.js";
import { persistRecoveryJson } from "./m14OlderSnapshotRecovery.js";
import { capture, census } from "./connectedStoreTransfer.fixture.js";
import { lifecycleInstallation, type LifecycleInstallation } from "./subscriptionLifecycleClosureFixture.js";
import { seedCart } from "./checkoutRecoveryCart.js";
import { seedCommerce } from "./checkoutRecoveryCommerce.js";
import { seedPrivacy } from "./checkoutRecoveryPrivacy.js";

const installation = { generation: "qualified-v2", roleMode: "installer-managed", bootstrapLogin: "postgres",
  migrationLogin: "postgres", runtimeLogin: "lifecycle_r", restoreLogin: "lifecycle_s" } as const;

async function cartDatabase(env: LifecycleInstallation) {
  await env.owner.query("CREATE DATABASE carts");
  const url = new URL(env.owner.options.connectionString!);
  url.pathname = "/carts";
  return new Pool({ connectionString: url.href });
}

async function carts(db: Pool) {
  expect((await db.query(`SELECT schemaname,tablename FROM pg_tables
    WHERE schemaname NOT IN ('pg_catalog','information_schema')`)).rows)
    .toEqual([{ schemaname: "public", tablename: "starter_account_carts" }]);
  return (await db.query("SELECT to_jsonb(c)::text AS value FROM public.starter_account_carts c ORDER BY configuration,customer_id"))
    .rows.map(row => row.value as string);
}

async function balances(db: Pool) {
  return (await db.query(`SELECT currency_code,status,count(*) AS intents,sum(amount_minor) AS amount
    FROM public.commerce_settlement_intents GROUP BY 1,2 ORDER BY 1,2`)).rows;
}

it("restores a quiesced checkout outside the source and refuses a stale return after target writes", async () => {
  const started = performance.now();
  const elapsed = () => Math.round(performance.now() - started);
  const root = await realpath(await mkdtemp(join(tmpdir(), "checkout-restore-")));
  const manifest = selectPlatformMigrationManifest(JSON.parse(await readFile("config/platform-migration-manifest.json", "utf8")),
    "qualified-v2", { migrationIsBootstrap: true, hasRestore: true });
  const snapshot = (db: Pool, id: string) => capture(db, id, undefined, manifest.objectInventorySha256);
  let source: LifecycleInstallation | undefined, target: LifecycleInstallation | undefined;
  let from: Pool | undefined, to: Pool | undefined;
  try {
    source = await lifecycleInstallation("qualified-v2", { freshCluster: true });
    target = await lifecycleInstallation("qualified-v2", { freshCluster: true });
    from = await cartDatabase(source);
    to = await cartDatabase(target);
    await installAccountCart(to);
    const freshTarget = await snapshot(target.owner, "destination");

    // Before any import, unexplained data aborts the move. Resume only the source.
    await source.owner.query("CREATE TABLE public.extra AS SELECT 1 AS pending");
    await expect(snapshot(source.owner, "store")).rejects.toMatchObject({ code: "unsupported_table", table: "public.extra" });
    await source.owner.query("DROP TABLE public.extra");
    expect(await carts(to)).toEqual([]);
    const recoverCommerce = await seedCommerce(source);
    const recoverPrivacy = await seedPrivacy(source);
    const recoverCart = await seedCart(from);
    const order = (await source.owner.query("SELECT id FROM public.commerce_orders ORDER BY id LIMIT 1")).rows[0].id;
    const bytes = Buffer.from(JSON.stringify({ order, kind: "private-receipt" }));
    const object = { key: "receipts/" + order, version: "1", access: "private", bytes: bytes.length,
      metadata: { order }, sha256: createHash("sha256").update(bytes).digest("hex") };
    const storage = (path: string) => createFilesystemTransferObjects({ root: join(root, path), maximumObjectBytes: 1024, access: "private" });
    const files = await storage("source");
    await files.createIfAbsent(object, bytes);

    // All fixture writers are awaited. No schedulers, webhooks or external providers are running.
    const stopped = elapsed();
    await source.runtime.end();
    const packet = await snapshot(source.owner, "store");
    const selection = await carts(from);
    const totals = await balances(source.owner);
    const rows = await census(source.owner);
    expect(packet.outsideProfileCensus.filter(item => item.rows !== "0").map(item => item.relation).sort())
      .toEqual(["acquisition_private.installation_key", "public.platform_schema_migrations"]);
    expect(totals).toEqual([
      { currency_code: "XTS", status: "settled", intents: "1", amount: "7799" },
      { currency_code: "XXX", status: "settled", intents: "1", amount: "15599" },
    ]);
    const archive = await storage("backup");
    const transfer = (source: typeof files, destination: typeof files, receipt: TransferObject, sourceId: string) =>
      copyTransferObjects({ source, destination, maximumObjectBytes: 1024, maximumTotalBytes: 1024,
        inventory: { sourceId, snapshot: { kind: "quiesced", id: packet.sha256 }, objects: [receipt] },
        accessMapping: { private: "private" } });
    expect(await transfer(files, archive, object, "store")).toMatchObject({ copied: 1 });
    const archived = (await archive.read(object.key)).object;
    const path = join(root, "store.json");
    persistRecoveryJson(path, { packet, selection, archived });
    const archiveBytes = await readFile(path);
    const seal = createHash("sha256").update(archiveBytes).digest("hex");
    const backedUp = elapsed();
    await from.end();
    await source.close();
    source = undefined;
    await rm(join(root, "source"), { recursive: true });

    const contents = await readFile(path);
    expect(createHash("sha256").update(contents).digest("hex")).toBe(seal);
    const backup: { packet: typeof packet; selection: string[]; archived: typeof archived } = JSON.parse(contents.toString("utf8"));
    const owner = target.migration;
    const restore = () => restoreConnectedNativeStore({ owner, installation, packet: backup.packet, freshTarget });
    expect(await restore()).toMatchObject({ replayed: false });
    // A partial destination cannot serve. Keep the data and resume from the verified backup.
    const destination = await storage("destination");
    await expect(destination.read(object.key)).rejects.toMatchObject({ code: "absent" });
    expect(await carts(to)).toEqual([]);
    expect(await restore()).toMatchObject({ replayed: true });
    await to.query(`INSERT INTO public.starter_account_carts
      SELECT * FROM jsonb_populate_recordset(NULL::public.starter_account_carts,$1::jsonb)`, ["[" + backup.selection.join(",") + "]"]);
    expect(await carts(to)).toEqual(selection);
    expect(await census(owner)).toEqual(rows);
    expect(await balances(owner)).toEqual(totals);
    const copy = () => transfer(archive, destination, backup.archived, "backup");
    expect(await copy()).toMatchObject({ copied: 1 });
    expect(await copy()).toMatchObject({ replayed: 1 });
    await recoverPrivacy(target);
    await expect(restore()).rejects.toMatchObject({ code: "target_conflict" });
    await recoverCart(to);
    const ready = elapsed();
    await recoverCommerce(target);
    const finished = elapsed();
    // The old packet must never overwrite a later erasure, purchase, refund or renewal.
    const current = await census(owner);
    await expect(restore()).rejects.toMatchObject({ code: "target_conflict" });
    expect(await census(owner)).toEqual(current);
    console.info(JSON.stringify({ downtimeMs: ready - stopped, recoveryMs: finished - stopped, backupAgeAtReadyMs: ready - backedUp,
      archiveBytes: contents.length + bytes.length, totals }));
    expect(finished - stopped).toBeLessThan(120_000);
  } finally {
    await Promise.all([!from?.ended && from?.end(), to?.end()]);
    await Promise.all([source?.close(), target?.close()]);
    await rm(root, { recursive: true, force: true });
  }
}, 180_000);
