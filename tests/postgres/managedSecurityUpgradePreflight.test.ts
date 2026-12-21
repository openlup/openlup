/**
 * Executes the read-only managed upgrade preflight published in the release
 * notes on a managed-compatible database replayed up to, but excluding,
 * 20261219090000_security_managed_closure_and_recovery.sql, then shows that each
 * flagged condition is the one that aborts (or silently changes) that upgrade.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { Pool, type PoolClient } from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { runManagedCompatPostgres } from "../helpers/managedCompatPostgres.js";
import { closePostgres, postgresSetupTimeoutMs, postgresTeardownTimeoutMs, waitForPostgresTcpReady, type PostgresContainer } from "../helpers/postgresContainer.js";

const TARGET = "20261219090000_security_managed_closure_and_recovery.sql";

// Mirrors the [MED-06] loop: definers in public/private that are not extension
// members and whose last non-empty search_path token is not pg_temp.
const DEFINER_PREFLIGHT_SQL = `WITH definer AS (
  SELECT n.nspname AS schema_name, p.proname AS routine_name,
    pg_catalog.pg_get_function_identity_arguments(p.oid) AS identity_args,
    pg_catalog.pg_get_userbyid(p.proowner) AS owner_name,
    (SELECT pg_catalog.substr(cfg, 13) FROM pg_catalog.unnest(p.proconfig) AS cfg
      WHERE cfg LIKE 'search_path=%' LIMIT 1) AS search_path
  FROM pg_catalog.pg_proc p
  JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname IN ('public', 'private') AND p.prosecdef
    AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_depend dep
      WHERE dep.classid = 'pg_catalog.pg_proc'::regclass AND dep.objid = p.oid AND dep.deptype = 'e')
), parsed AS (
  SELECT definer.*, ARRAY(
    SELECT token.value
    FROM pg_catalog.unnest(pg_catalog.string_to_array(definer.search_path, ',')) WITH ORDINALITY AS raw(value, ordinal)
    CROSS JOIN LATERAL (SELECT pg_catalog.btrim(pg_catalog.btrim(raw.value), '''') AS value) AS token
    WHERE token.value <> '' ORDER BY raw.ordinal
  ) AS tokens
  FROM definer
)
SELECT schema_name, routine_name, identity_args, owner_name, search_path,
  pg_catalog.cardinality(tokens) = 0 AS no_search_path,
  '""' = ANY (tokens) AS empty_token,
  owner_name <> current_user
    AND NOT (SELECT rolsuper FROM pg_catalog.pg_roles WHERE rolname = current_user)
    AND NOT pg_catalog.pg_has_role(current_user, owner_name, 'MEMBER WITH ADMIN OPTION') AS owner_not_administered
FROM parsed
WHERE pg_catalog.cardinality(tokens) = 0
  OR pg_catalog.lower(tokens[pg_catalog.cardinality(tokens)]) <> 'pg_temp'
ORDER BY schema_name, routine_name, identity_args;`;

// Rows that make CREATE UNIQUE INDEX idx_customer_account_events_idempotency fail.
const EVENT_PREFLIGHT_SQL = `SELECT client_id, event_type, payload ->> 'idempotencyKey' AS idempotency_key, count(*) AS row_count
FROM public.customer_account_events
WHERE payload ->> 'idempotencyKey' IS NOT NULL
GROUP BY client_id, event_type, payload ->> 'idempotencyKey'
HAVING count(*) > 1
ORDER BY client_id, event_type, idempotency_key;`;

const client = "ab500000-0000-4000-8000-000000000001";
let container: PostgresContainer | undefined, pool: Pool, db: PoolClient;
const target = () => readFileSync(`supabase/migrations/${TARGET}`, "utf8").replace(/^\\(?:un)?restrict .*$/gmu, "");
const preflight = async () => ({
  definers: (await db.query(DEFINER_PREFLIGHT_SQL)).rows,
  events: (await db.query(EVENT_PREFLIGHT_SQL)).rows,
});
/** Runs the upgrade in a rolled-back transaction and returns its SQLSTATE, or null when it applies. */
async function attemptUpgrade(inspect?: () => Promise<void>): Promise<string | null> {
  await db.query("BEGIN");
  try {
    await db.query(target());
    await inspect?.();
    return null;
  } catch (error) {
    return (error as { code?: string }).code ?? "unknown";
  } finally { await db.query("ROLLBACK"); await db.query("SET ROLE postgres"); }
}

beforeAll(async () => {
  container = await runManagedCompatPostgres({ name: `managed-upgrade-preflight-${process.pid}`, password: "synthetic-preflight" });
  if (!await waitForPostgresTcpReady(container.connectionString)) throw new Error("Managed preflight PostgreSQL unavailable");
  pool = new Pool({ connectionString: container.connectionString.replace("postgres://postgres:", "postgres://supabase_admin:") });
  db = await pool.connect();
  await db.query(readFileSync("scripts/public-reference/subscription-prereqs.sql", "utf8"));
  await db.query("SET ROLE postgres");
  const names = readdirSync("supabase/migrations").filter(name => name.endsWith(".sql")).sort();
  expect(names).toContain(TARGET);
  for (const name of names.filter(name => name < TARGET))
    await db.query(readFileSync(`supabase/migrations/${name}`, "utf8").replace(/^\\(?:un)?restrict .*$/gmu, ""));
  // Created by the platform superuser, so the installer holds no ADMIN on the owner.
  await db.query(`RESET ROLE;
    CREATE ROLE preflight_other_owner NOLOGIN;
    CREATE FUNCTION private.preflight_other_owner() RETURNS integer LANGUAGE sql SECURITY DEFINER SET search_path = public AS 'SELECT 1';
    ALTER FUNCTION private.preflight_other_owner() OWNER TO preflight_other_owner;
    SET ROLE postgres;`);
  await db.query(`
    CREATE FUNCTION public.preflight_empty_path() RETURNS integer LANGUAGE sql SECURITY DEFINER SET search_path = '' AS 'SELECT 1';
    CREATE FUNCTION public.preflight_no_path() RETURNS integer LANGUAGE sql SECURITY DEFINER AS 'SELECT 1';
    CREATE FUNCTION public.preflight_compliant() RETURNS integer LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS 'SELECT 1';
    CREATE FUNCTION public.preflight_empty_then_temp() RETURNS integer LANGUAGE sql SECURITY DEFINER SET search_path = '', pg_temp AS 'SELECT 1';
  `);
  await db.query("INSERT INTO public.clients(id,email) VALUES ($1,'preflight@example.invalid')", [client]);
  await db.query(`INSERT INTO public.customer_account_events(client_id,event_type,entity_type,payload) VALUES
    ($1,'preflight.duplicate','client','{"idempotencyKey":"repeat"}'),
    ($1,'preflight.duplicate','client','{"idempotencyKey":"repeat"}'),
    ($1,'preflight.duplicate','client','{"idempotencyKey":"single"}'),
    ($1,'preflight.duplicate','client','{}'),
    ($1,'preflight.duplicate','client','{}')`, [client]);
}, postgresSetupTimeoutMs);
afterAll(async () => { db?.release(); await closePostgres(container, pool); }, postgresTeardownTimeoutMs);

it("flags each managed upgrade blocker before 20261219090000 and leaves compliant definers out", async () => {
  expect((await db.query("SELECT current_user, rolsuper FROM pg_roles WHERE rolname = current_user")).rows)
    .toEqual([{ current_user: "postgres", rolsuper: false }]);
  const { definers, events } = await preflight();
  const flagged = (name: string) => definers.find(row => row.routine_name === name);
  expect(flagged("preflight_empty_path")).toMatchObject({ schema_name: "public", search_path: '""', no_search_path: false, empty_token: true, owner_not_administered: false });
  expect(flagged("preflight_no_path")).toMatchObject({ schema_name: "public", search_path: null, no_search_path: true, empty_token: false, owner_not_administered: false });
  expect(flagged("preflight_other_owner")).toMatchObject({ schema_name: "private", owner_name: "preflight_other_owner", search_path: "public", no_search_path: false, empty_token: false, owner_not_administered: true });
  expect(flagged("preflight_compliant")).toBeUndefined();
  expect(flagged("preflight_empty_then_temp")).toBeUndefined();
  // The platform's own definers that the upgrade rewrites carry no blocking flag.
  expect(definers.filter(row => !row.routine_name.startsWith("preflight_")
    && (row.no_search_path || row.empty_token || row.owner_not_administered))).toEqual([]);
  expect(events).toEqual([{ client_id: client, event_type: "preflight.duplicate", idempotency_key: "repeat", row_count: "2" }]);
}, postgresSetupTimeoutMs);

it("confirms every flagged condition against the real upgrade and clears after the documented remedies", async () => {
  // Duplicate idempotency rows abort the unique index build.
  expect(await attemptUpgrade()).toBe("23505");
  await db.query("DELETE FROM public.customer_account_events WHERE id IN (SELECT id FROM public.customer_account_events WHERE payload->>'idempotencyKey'='repeat' ORDER BY created_at, id OFFSET 1)");
  // A definer the installer cannot administer aborts the ownership switch.
  expect(await attemptUpgrade()).toBe("42501");
  await db.query("RESET ROLE; ALTER FUNCTION private.preflight_other_owner() OWNER TO postgres; SET ROLE postgres");
  // An empty search_path token produces an invalid ALTER FUNCTION.
  expect(await attemptUpgrade()).not.toBeNull();
  await db.query("ALTER FUNCTION public.preflight_empty_path() SET search_path = pg_catalog, pg_temp");
  const remaining = await preflight();
  expect(remaining.events).toEqual([]);
  expect(remaining.definers.filter(row => row.empty_token || row.owner_not_administered)).toEqual([]);
  expect(remaining.definers.filter(row => row.no_search_path).map(row => row.routine_name)).toEqual(["preflight_no_path"]);
  // A definer without a search_path is silently pinned to pg_catalog, pg_temp.
  expect(await attemptUpgrade(async () => {
    expect((await db.query("SELECT proconfig FROM pg_proc WHERE oid='public.preflight_no_path()'::regprocedure")).rows)
      .toEqual([{ proconfig: ["search_path=pg_catalog, pg_temp"] }]);
  })).toBeNull();
}, postgresSetupTimeoutMs);

it("publishes the executed preflight text in the release notes", () => {
  const carriers = [
    // A release bump consumes the fragments; the upgrade page then carries the text.
    ...(existsSync("packages/platform/changes") ? readdirSync("packages/platform/changes") : []).map(name => `packages/platform/changes/${name}`),
    ...readdirSync("packages/core/docs/guide/upgrade").map(name => `packages/core/docs/guide/upgrade/${name}`),
  ].map(path => readFileSync(path, "utf8"));
  for (const query of [DEFINER_PREFLIGHT_SQL, EVENT_PREFLIGHT_SQL])
    expect(carriers.some(text => text.includes(query))).toBe(true);
});
