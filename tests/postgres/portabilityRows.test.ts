import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { Pool } from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createPostgresMigrationRunner } from "../../server/adapters/postgres/migrationRunner.js";
import { tryLeaseTemplateDatabase, type PgTemplateLease } from "../helpers/pgTemplateBroker.js";
import { closePostgres, dockerAvailable, postgresSetupTimeoutMs, postgresTeardownTimeoutMs, runPostgresContainer, waitForPostgresTcpReady, type PostgresContainer } from "../helpers/postgresContainer.js";
import { captureCompatiblePostgresRows, restoreCompatiblePostgresRows, type TransferPostgresQuery, type CompatiblePostgresTable } from "@openlup/platform/portability";

let source: Pool, target: Pool;
const containers: PostgresContainer[] = [];
const leases: PgTemplateLease[] = [];
const pools: Pool[] = [];
beforeAll(async () => {
  // Separate owned clusters: the immutable auth forward creates global roles.
  // A second database in one existing cluster uses template cloning via broker.
  for (const label of ["source", "target"]) {
    const lease = await tryLeaseTemplateDatabase("legacy", `portability-${label}`);
    if (lease) {
      leases.push(lease);
      pools.push(new Pool({ connectionString: lease.ownerUrl }));
      continue;
    }
    if (!await dockerAvailable()) throw new Error("M14 compatible-row proof requires owned disposable PostgreSQL");
    const container = await runPostgresContainer({ name: `m14-compatible-${label}-${process.pid}`, password: "synthetic-transfer" });
    containers.push(container);
    if (!await waitForPostgresTcpReady(container.connectionString)) throw new Error("M14 PostgreSQL unavailable");
    const pool = new Pool({ connectionString: container.connectionString });
    pools.push(pool);
    const runner = createPostgresMigrationRunner({ connectionString: "owned-test-pool" }, { poolFactory: () => pool });
    await runner.apply();
  }
  [source, target] = pools;
}, postgresSetupTimeoutMs);
afterAll(async () => {
  try { await closePostgres(containers, pools); }
  finally { await Promise.allSettled(leases.map((lease) => lease.release())); }
}, postgresTeardownTimeoutMs);

async function transaction<T>(pool: Pool, readOnly: boolean, work: (db: TransferPostgresQuery) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query(readOnly ? "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY" : "BEGIN");
    const result = await work({ query: (sql, values) => client.query(sql, values ? [...values] : undefined) });
    await client.query("COMMIT"); return result;
  } catch (error) { await client.query("ROLLBACK"); throw error; }
  finally { client.release(); }
}
const snapshot = { withSnapshot: <T>(work: (db: TransferPostgresQuery) => Promise<T>) => transaction(source, true, work) };
const destination = { withTransaction: <T>(work: (db: TransferPostgresQuery) => Promise<T>) => transaction(target, false, work) };
const catalogueId = JSON.parse(readFileSync("config/platform-migration-manifest.json", "utf8")).objectInventorySha256 as string;
const capture = (tables: CompatiblePostgresTable[]) => captureCompatiblePostgresRows({ source: snapshot, sourceId: "owned-native-source", catalogueId, tables, maximumRows: 1000, maximumBytes: 1024 * 1024 });

it("moves compatible canonical rows atomically, preserves clocks/money/duties and resumes exact replay without touching the target catalogue", async () => {
  const client = randomUUID(), subscription = randomUUID(), event = randomUUID(), outbox = randomUUID();
  // Guarded clients, subscriptions and events are prerequisites supplied by
  // their owner paths; the generic transport still refuses their INSERT triggers.
  for (const pool of [source, target]) {
    await pool.query("INSERT INTO public.clients(id,email) VALUES($1,$2)", [client, `${client}@example.invalid`]);
    await pool.query("INSERT INTO public.subscriptions(id,client_id,cadence_days,next_cycle_at) VALUES($1,$2,28,'2027-01-01T12:00:00.123456Z')", [subscription, client]);
    await pool.query("INSERT INTO public.subscription_events(id,subscription_id,event_type,idempotency_key,payload) VALUES($1,$2,'imported-history','history-key','{\"large\":9007199254740993}')", [event, subscription]);
  }
  await source.query(`INSERT INTO public.subscription_renewal_terms(subscription_id,currency_code,stock_source_key,settlement_channel_key,unattended_charge_authorized_at,authorization_ref)
    VALUES($1,'XXX','synthetic-stock','synthetic-channel','2026-10-26T12:00:00.654321Z','frozen-mandate')`, [subscription]);
  await source.query("INSERT INTO public.subscription_renewal_term_lines(subscription_id,line_ordinal,sku,quantity,unit_amount_minor) VALUES($1,1,'synthetic-sku',1,9007199254740993)", [subscription]);
  await source.query(`INSERT INTO public.outbox_events(id,aggregate_type,aggregate_id,event_type,idempotency_key,payload,status,attempts)
    VALUES($1,'subscription',$2,'synthetic.owed','original-key','{"unknownEffect":true}','processing',3)`, [outbox, subscription]);
  const beforeLedger = (await target.query("SELECT to_jsonb(t)::text AS value FROM public.platform_schema_migrations t ORDER BY position")).rows;
  const beforeAcl = (await target.query("SELECT relname,relacl::text FROM pg_class WHERE relnamespace='public'::regnamespace ORDER BY relname")).rows;
  const guardedOutbox = (await target.query("SELECT to_regclass('public.sales_channel_control_operations') IS NOT NULL AS installed")).rows[0].installed;
  const tables: CompatiblePostgresTable[] = ["subscription_renewal_terms", "subscription_renewal_term_lines", ...(guardedOutbox ? [] : ["outbox_events" as const])];
  if (guardedOutbox) {
    expect((await target.query("SELECT count(*)::int AS count FROM pg_trigger WHERE tgrelid='public.outbox_events'::regclass AND tgname='channel_purchase_outbox_guard' AND NOT tgisinternal AND tgenabled<>'D' AND (tgtype & 4)<>0")).rows[0].count).toBe(1);
    const outboxPacket = await capture(["outbox_events"]);
    await expect(restoreCompatiblePostgresRows({ target: destination, catalogueId, packet: outboxPacket })).rejects.toMatchObject({ code: "insert_trigger_requires_owner", table: "outbox_events" });
    expect((await target.query("SELECT id FROM public.outbox_events WHERE id=$1", [outbox])).rows).toEqual([]);
    expect((await source.query("SELECT status,attempts,payload FROM public.outbox_events WHERE id=$1", [outbox])).rows[0]).toEqual({ status: "processing", attempts: 3, payload: { unknownEffect: true } });
  }
  const packet = await capture(tables);
  expect(packet.tables.find(table => table.table === "subscription_renewal_term_lines")?.rows.join("")).toContain("9007199254740993");
  expect(packet.tables.find(table => table.table === "subscription_renewal_terms")?.rows.join("")).toContain("654321");
  const copyStarted = performance.now();
  const first = await restoreCompatiblePostgresRows({ target: destination, catalogueId, packet });
  const copyMs = performance.now() - copyStarted;
  expect(first.inserted).toBe(tables.length);
  for (const table of tables) {
    // Independent row census; no JS Date or numeric deserialization.
    const sql = `SELECT to_jsonb(t)::text AS value FROM public.${table} t`;
    expect((await target.query(sql)).rows.map(row => row.value).sort()).toEqual((await source.query(sql)).rows.map(row => row.value).sort());
  }
  const tupleVersions = (await target.query("SELECT xmin::text FROM public.subscriptions WHERE id=$1", [subscription])).rows;
  const resumeStarted = performance.now();
  expect(await restoreCompatiblePostgresRows({ target: destination, catalogueId, packet })).toEqual({ inserted: 0, replayed: tables.length, sha256: packet.sha256 });
  console.info(`M14 local selected-row recovery rows=${tables.length} missing=0 bytes=${packet.tables.reduce((total, table) => total + table.rows.reduce((bytes, row) => bytes + Buffer.byteLength(row), 0), 0)} copyMs=${copyMs.toFixed(2)} replayMs=${(performance.now() - resumeStarted).toFixed(2)}`);
  expect((await target.query("SELECT xmin::text FROM public.subscriptions WHERE id=$1", [subscription])).rows).toEqual(tupleVersions);
  expect((await target.query("SELECT status,next_cycle_at::text FROM public.subscriptions WHERE id=$1", [subscription])).rows[0]).toMatchObject({ status: "active", next_cycle_at: "2027-01-01 12:00:00.123456+00" });
  if (!guardedOutbox) expect((await target.query("SELECT status,attempts,payload FROM public.outbox_events WHERE id=$1", [outbox])).rows[0]).toEqual({ status: "processing", attempts: 3, payload: { unknownEffect: true } });
  expect((await target.query("SELECT to_jsonb(t)::text AS value FROM public.platform_schema_migrations t ORDER BY position")).rows).toEqual(beforeLedger);
  expect((await target.query("SELECT relname,relacl::text FROM pg_class WHERE relnamespace='public'::regnamespace ORDER BY relname")).rows).toEqual(beforeAcl);
  // Source catch-up may append compatible terms. A changed retained row
  // refuses the whole new packet, including the earlier inserted new terms.
  const secondSubscription = randomUUID();
  for (const pool of [source, target]) await pool.query("INSERT INTO public.subscriptions(id,client_id,cadence_days,next_cycle_at) VALUES($1,$2,28,'2027-02-01T12:00:00Z')", [secondSubscription, client]);
  await source.query(`INSERT INTO public.subscription_renewal_terms(subscription_id,currency_code,stock_source_key,settlement_channel_key,unattended_charge_authorized_at,authorization_ref)
    VALUES($1,'XXX','synthetic-stock','synthetic-channel','2026-10-26T12:00:00.654321Z','later-mandate')`, [secondSubscription]);
  await source.query("UPDATE public.subscription_renewal_term_lines SET unit_amount_minor=42 WHERE subscription_id=$1", [subscription]);
  await expect(restoreCompatiblePostgresRows({ target: destination, catalogueId, packet: await capture(tables) })).rejects.toMatchObject({ code: "target_conflict", table: "subscription_renewal_term_lines" });
  expect((await target.query("SELECT 1 FROM public.subscription_renewal_terms WHERE subscription_id=$1", [secondSubscription])).rows).toEqual([]);
  expect((await target.query("SELECT unit_amount_minor::text FROM public.subscription_renewal_term_lines WHERE subscription_id=$1", [subscription])).rows[0].unit_amount_minor).toBe("9007199254740993");
});

it("refuses history-producing canonical INSERT triggers, schema drift, unbounded input and migration-ledger copying", async () => {
  const clientPacket = await capture(["clients"]);
  await expect(restoreCompatiblePostgresRows({ target: destination, catalogueId, packet: clientPacket })).rejects.toMatchObject({ code: "insert_trigger_requires_owner", table: "clients" });
  for (const table of ["subscriptions", "subscription_events"] as const) {
    const guardedPacket = await capture([table]);
    await expect(restoreCompatiblePostgresRows({ target: destination, catalogueId, packet: guardedPacket }))
      .rejects.toMatchObject({ code: "insert_trigger_requires_owner", table });
  }
  const cyclePacket = await capture(["subscription_cycles"]);
  await expect(restoreCompatiblePostgresRows({ target: destination, catalogueId, packet: cyclePacket })).rejects.toMatchObject({ code: "insert_trigger_requires_owner", table: "subscription_cycles" });
  const orderPacket = await capture(["commerce_orders"]);
  await expect(restoreCompatiblePostgresRows({ target: destination, catalogueId, packet: orderPacket })).rejects.toMatchObject({ code: "insert_trigger_requires_owner", table: "commerce_orders" });
  const packet = await capture(["subscriptions"]);
  await expect(restoreCompatiblePostgresRows({ target: destination, catalogueId: "different-selected-catalogue", packet })).rejects.toMatchObject({ code: "schema_conflict" });
  await expect(captureCompatiblePostgresRows({ source: snapshot, sourceId: "source", catalogueId, tables: ["platform_schema_migrations" as CompatiblePostgresTable], maximumRows: 10, maximumBytes: 1024 })).rejects.toMatchObject({ code: "unsupported_table" });
  await expect(captureCompatiblePostgresRows({ source: snapshot, sourceId: "source", catalogueId, tables: ["subscriptions"], maximumRows: 10001, maximumBytes: 1024 })).rejects.toMatchObject({ code: "invalid_input" });
});

it("admits the renewal acceptance trigger at its earlier or pinned search path and refuses any other setting", async () => {
  const admit = "public.catalog_acceptance_record_admit_v2()";
  const pinned = "SET search_path = pg_catalog, public, pg_temp";
  expect((await target.query("SELECT proconfig FROM pg_proc WHERE oid=$1::regprocedure", [admit])).rows)
    .toEqual([{ proconfig: ["search_path=pg_catalog, public, pg_temp"] }]);
  const packets = [await capture(["subscription_renewal_terms"]), await capture(["subscription_renewal_operations"])];
  try {
    for (const [setting, admitted] of [["SET search_path = pg_catalog, public", true], [pinned, true],
      ["SET search_path = pg_catalog, pg_temp", false], ["RESET search_path", false]] as const) {
      await target.query(`ALTER FUNCTION ${admit} ${setting}`);
      for (const packet of packets) {
        const result = restoreCompatiblePostgresRows({ target: destination, catalogueId, packet });
        if (admitted) await expect(result, setting).resolves.toMatchObject({ sha256: packet.sha256 });
        else await expect(result, setting).rejects.toMatchObject({ code: "insert_trigger_requires_owner", table: packet.tables[0]!.table });
      }
    }
  } finally { await target.query(`ALTER FUNCTION ${admit} ${pinned}`); }
});

it("restores and replays >200-row batches with bigint precision, ordering, empty tables, and conflict rollbacks", async () => {
  const client = randomUUID(), sub = randomUUID();
  for (const pool of [source, target]) {
    await pool.query("INSERT INTO public.clients(id,email) VALUES($1,$2)", [client, `${client}@example.invalid`]);
    await pool.query("INSERT INTO public.subscriptions(id,client_id,cadence_days,next_cycle_at) VALUES($1,$2,28,'2027-03-01T00:00:00Z')", [sub, client]);
  }
  await source.query(`INSERT INTO public.subscription_renewal_terms(subscription_id,currency_code,stock_source_key,settlement_channel_key,unattended_charge_authorized_at,authorization_ref)
    VALUES($1,'XXX','synthetic-stock','synthetic-channel','2026-10-26T12:00:00.654321Z','batch-mandate')`, [sub]);
  const rowCount = 205;
  for (let ordinal = 1; ordinal <= rowCount; ordinal++) {
    const amount = ordinal === 1 ? "9007199254740993" : ordinal === rowCount ? "9007199254740995" : String(1000 + ordinal);
    await source.query(
      "INSERT INTO public.subscription_renewal_term_lines(subscription_id,line_ordinal,sku,quantity,unit_amount_minor) VALUES($1,$2,$3,$4,$5)",
      [sub, ordinal, `BATCH-SKU-${String(ordinal).padStart(3, "0")}`, 1, amount],
    );
  }
  const termsPacket = await captureCompatiblePostgresRows({
    source: snapshot,
    sourceId: "owned-native-source",
    catalogueId,
    tables: ["subscription_renewal_terms"],
    maximumRows: 1000,
    maximumBytes: 1024 * 1024,
  });
  await restoreCompatiblePostgresRows({ target: destination, catalogueId, packet: termsPacket });

  // Empty table restore runs cleanly with zero inserted/replayed.
  const emptyPacket = await captureCompatiblePostgresRows({
    source: snapshot,
    sourceId: "owned-native-source",
    catalogueId,
    tables: ["subscription_pause_windows"],
    maximumRows: 1000,
    maximumBytes: 1024 * 1024,
  });
  expect(emptyPacket.tables[0]!.rows).toEqual([]);
  expect(await restoreCompatiblePostgresRows({ target: destination, catalogueId, packet: emptyPacket })).toEqual({
    inserted: 0,
    replayed: 0,
    sha256: emptyPacket.sha256,
  });

  const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
  const packetWithRows = (
    packet: Awaited<ReturnType<typeof captureCompatiblePostgresRows>>,
    rows: string[],
  ) => {
    const payload = {
      format: packet.format,
      sourceId: packet.sourceId,
      catalogueId: packet.catalogueId,
      tables: [{ ...packet.tables[0]!, rows }],
    };
    return { ...payload, sha256: hash(payload) };
  };

  // Restore >200 rows spanning 2 batches (200 + 5) and verify replay parity.
  const capturedLines = await captureCompatiblePostgresRows({
    source: snapshot,
    sourceId: "owned-native-source",
    catalogueId,
    tables: ["subscription_renewal_term_lines"],
    maximumRows: 1000,
    maximumBytes: 1024 * 1024,
  });
  const subRows = capturedLines.tables[0]!.rows.filter(
    row => (JSON.parse(row) as { subscription_id: string }).subscription_id === sub,
  );
  expect(subRows).toHaveLength(rowCount);
  const linesPacket = packetWithRows(capturedLines, subRows);
  const firstRestore = await restoreCompatiblePostgresRows({ target: destination, catalogueId, packet: linesPacket });
  expect(firstRestore).toEqual({ inserted: rowCount, replayed: 0, sha256: linesPacket.sha256 });
  const replayRestore = await restoreCompatiblePostgresRows({ target: destination, catalogueId, packet: linesPacket });
  expect(replayRestore).toEqual({ inserted: 0, replayed: rowCount, sha256: linesPacket.sha256 });

  const targetRows = (await target.query<{ line_ordinal: number; unit_amount_minor: string }>(
    "SELECT line_ordinal, unit_amount_minor::text FROM public.subscription_renewal_term_lines WHERE subscription_id=$1 ORDER BY line_ordinal",
    [sub],
  )).rows;
  expect(targetRows).toHaveLength(rowCount);
  expect(targetRows[0]).toEqual({ line_ordinal: 1, unit_amount_minor: "9007199254740993" });
  expect(targetRows[rowCount - 1]).toEqual({ line_ordinal: rowCount, unit_amount_minor: "9007199254740995" });

  // Secondary UNIQUE collision (different PK line_ordinal, same (subscription_id, sku)) must refuse target_conflict.
  const secondaryConflictRow = subRows[0]!.replace(/"line_ordinal":\s*1\b/, '"line_ordinal":999');
  await expect(restoreCompatiblePostgresRows({
    target: destination,
    catalogueId,
    packet: packetWithRows(capturedLines, [secondaryConflictRow]),
  })).rejects.toMatchObject({ code: "target_conflict", table: "subscription_renewal_term_lines" });

  // Duplicate PK with differing values in the same batch must also refuse target_conflict and roll back.
  const duplicateConflictRow = subRows[0]!.replace(/"unit_amount_minor":\s*9007199254740993\b/, '"unit_amount_minor":123');
  const freshRow = subRows[0]!
    .replace(/"line_ordinal":\s*1\b/, '"line_ordinal":998')
    .replace(/"sku":\s*"BATCH-SKU-001"/, '"sku":"BATCH-SKU-998"');
  await expect(restoreCompatiblePostgresRows({
    target: destination,
    catalogueId,
    packet: packetWithRows(capturedLines, [freshRow, subRows[0]!, duplicateConflictRow]),
  })).rejects.toMatchObject({ code: "target_conflict", table: "subscription_renewal_term_lines" });
  expect((await target.query("SELECT 1 FROM public.subscription_renewal_term_lines WHERE subscription_id=$1 AND line_ordinal=998", [sub])).rows).toEqual([]);
}, 30_000);
