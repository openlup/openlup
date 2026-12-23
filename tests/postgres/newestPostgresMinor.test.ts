// Installs the shipped schemas on the newest PostgreSQL minor of each supported
// major version. Pull requests use the pinned images; the weekly workflow sets
// OPENLUP_POSTGRES_NEWEST=1 to take the moving `postgres:16` and `postgres:17`
// tags, so a changed PostgreSQL rule fails here before it reaches an adopter.
import { readdirSync, readFileSync } from "node:fs";
import { env } from "node:process";
import { Pool, type PoolClient } from "pg";
import { expect, it } from "vitest";
import { createPlatformPostgresMigrationRunner } from "@openlup/platform/migrations";
import { imageReference, readCiImage } from "../../scripts/ci-image-pull.mjs";
import { runManagedCompatPostgres } from "../helpers/managedCompatPostgres.js";
import { closePostgres, postgresSetupTimeoutMs, runPostgresContainer, waitForPostgresTcpReady, type PostgresContainer } from "../helpers/postgresContainer.js";

const newest = env.OPENLUP_POSTGRES_NEWEST === "1";
const image = (major: 16 | 17) => newest ? `docker.io/library/postgres:${major}` : imageReference(readCiImage(`test-postgres-${major}-attver`));
const password = "synthetic-conformance";
const manifest = JSON.parse(readFileSync("config/platform-migration-manifest.json", "utf8"));
const catalogue: string[] = [manifest.baseline, ...manifest.forward].map((entry: { file: string }) => entry.file);
const taxColumns = "db/platform/migrations/20261129160026_commerce_orders_tax_columns.sql";
const legacyRunner = (container: PostgresContainer, pool: Pool) =>
  createPlatformPostgresMigrationRunner({ connectionString: container.connectionString }, { installation: { generation: "legacy" }, poolFactory: () => pool });

it("installs the platform schema on the newest PostgreSQL 16 and keeps the held function's identity", { timeout: postgresSetupTimeoutMs, retry: 0 }, async () => {
  const container = await runPostgresContainer({ name: `newest-minor-16-${process.pid}`, password, image: image(16) });
  const pool = new Pool({ connectionString: container.connectionString, max: 1 });
  const reader = new Pool({ connectionString: container.connectionString, max: 1 });
  try {
    expect(await waitForPostgresTcpReady(container.connectionString)).toBe(true);
    // Observe the function row in the same transaction, before the unit starts and after its ledger row is written.
    const observed: unknown[] = [];
    const connect = pool.connect.bind(pool) as () => Promise<PoolClient>;
    const watched = new WeakSet<PoolClient>();
    pool.connect = (async () => {
      const client = await connect();
      if (watched.has(client)) return client;
      watched.add(client);
      const query = client.query.bind(client) as (sql: string, values?: unknown[]) => Promise<{ rows: unknown[] }>;
      const observe = async () => observed.push((await query(`SELECT pg_catalog.to_jsonb(p) - 'proargdefaults' AS stored,
        pg_catalog.pg_get_functiondef(p.oid) AS definition FROM pg_catalog.pg_proc p WHERE p.proname = 'catalog_order_line_sum_acceptance'`)).rows);
      client.query = (async (sql: string, values?: unknown[]) => {
        const held = typeof sql === "string" && sql.startsWith("SELECT pg_catalog.pg_get_functiondef(pg_catalog.to_regprocedure");
        if (held) await observe();
        const result = await query(sql, values);
        if (values?.[0] === taxColumns) await observe();
        return result;
      }) as unknown as typeof client.query;
      return client;
    }) as typeof pool.connect;

    const runner = legacyRunner(container, pool);
    // The final step compares definitions, owners and grants with the inventory measured on the pinned 16.15.
    await expect(runner.apply()).resolves.toEqual({ applied: catalogue });
    await expect(runner.status()).resolves.toEqual({ applied: catalogue, pending: [] });
    expect(observed).toHaveLength(2);
    expect(observed[0]).toHaveLength(1);
    expect(observed[1]).toEqual(observed[0]);
    expect((await reader.query("SELECT 1 FROM pg_catalog.pg_proc WHERE proname = 'openlup_migration_row_type_default'")).rows).toEqual([]);
  } finally { await closePostgres(container, [pool, reader]); }
});

it("on the newest PostgreSQL 17 installs the managed and outbox schemas and refuses the platform schema before any change", { timeout: postgresSetupTimeoutMs, retry: 0 }, async () => {
  const container = await runManagedCompatPostgres({ name: `newest-minor-17-${process.pid}`, password, image: image(17) });
  const pools: Pool[] = [];
  const open = (url: string) => { const pool = new Pool({ connectionString: url, max: 1 }); pools.push(pool); return pool; };
  try {
    const admin = open(container.connectionString.replace("postgres://postgres:", "postgres://supabase_admin:"));
    await admin.query("CREATE DATABASE platform_refusal");
    await admin.query("CREATE DATABASE outbox_only");

    const refused = open(container.connectionStringFor("platform_refusal"));
    await expect(legacyRunner(container, refused).apply()).rejects.toThrow(/PostgreSQL 16 is supported for a new platform schema; this server runs 17\..*Nothing was installed/u);
    expect((await refused.query("SELECT relname FROM pg_catalog.pg_class WHERE relnamespace = 'public'::pg_catalog.regnamespace")).rows).toEqual([]);

    const outbox = open(container.connectionString.replace("postgres://postgres:", "postgres://supabase_admin:").replace(/\/postgres$/u, "/outbox_only"));
    for (const { file } of JSON.parse(readFileSync("packages/outbox/sql/manifest.json", "utf8")).migrations) await outbox.query(readFileSync(`packages/outbox/sql/${file}`, "utf8"));

    await admin.query(readFileSync("scripts/public-reference/subscription-prereqs.sql", "utf8"));
    await admin.query("SET ROLE postgres; SET search_path=public,extensions");
    for (const file of readdirSync("supabase/migrations").filter(name => name.endsWith(".sql")).sort()) {
      try { await admin.query(readFileSync(`supabase/migrations/${file}`, "utf8").replace(/^\\(?:un)?restrict [A-Za-z0-9]+\r?$/gmu, "")); }
      catch (error) { throw new Error(`managed migration ${file} failed: ${(error as Error).message}`); }
    }
    expect((await admin.query("SELECT pg_catalog.to_regclass('public.commerce_orders') IS NOT NULL AS installed")).rows).toEqual([{ installed: true }]);
  } finally { await closePostgres(container, pools); }
});
