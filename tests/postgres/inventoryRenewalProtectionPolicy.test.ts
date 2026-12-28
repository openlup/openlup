import { AT, call, renewal } from "./subscriptionNativeFixture.js";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
// eslint-disable-next-line no-restricted-imports -- exercise the binary-private adapter with the recording PostgreSQL binder
import { callSettingsTool, settingsMcpTools } from "../../packages/platform/src/operations/server/settingsMcp.js";
// eslint-disable-next-line no-restricted-imports -- preserve the direct dispatcher witness without exporting a mountable dispatcher
import { previewSetting } from "../../packages/platform/src/operations/server/settingsRead.js";
import { installCheckoutRecoveryReminderSchedule } from "@openlup/platform/commerce/server";
import { randomUUID } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { createPostgresStockAvailability, installRenewalStockProtectionPolicy, previewRenewalStockProtection, readRenewalStockProtectionPolicy, renewalStockProtectionPreviewResult, type RenewalStockProtectionPolicy } from "@openlup/platform/inventory";
import { createPostgresMigrationRunner } from "../../server/adapters/postgres/migrationRunner.js";
import { qualifiedPostgresStartupOptions } from "../../server/adapters/postgres/qualifiedInstall.js";
import { assertNativeStoreForward, readReviewedForwardRegistry, sqlStatements } from "../../scripts/reviewed-platform-forward.js";
import { postgresBackendPid } from "./postgresLockWitness.js";
import { closePostgres, postgresSetupTimeoutMs, postgresTeardownTimeoutMs, runPostgresContainer, waitForPostgresTcpReady, type PostgresContainer } from "../helpers/postgresContainer.js";
import { configurations, selectConfiguration } from "../../examples/neutral-store/owned/store.config.ts";
import { catalogStockListResult } from "../../examples/neutral-store/shared/operator-operation-schemas.ts";
import { createPostgresSessionStore } from "../../examples/neutral-store/host/sessions.ts";
import { composeNativeBindings } from "../../examples/neutral-store/host/native-composition.ts";
import { sizedHostPorts } from "../../examples/neutral-store/host/editor-ports.ts";
import { applyDemoSeed } from "../../examples/neutral-store/installation/install.ts";
import { createOriginPolicy } from "../../examples/neutral-store/host/origin-policy.ts";
import { installAccountMutations } from "./customerAccountMutations.fixture.js";

const corpus = JSON.parse(readFileSync(
  new URL("../../packages/platform/test/inventory/inventory_renewal_protection.json", import.meta.url), "utf8",
)) as Array<{ name: string; input: string; accepted: boolean; normalized?: RenewalStockProtectionPolicy; decodedNormalized?: RenewalStockProtectionPolicy; code?: string }>;
const source = `starter-demo:${selectConfiguration().id}`, sku = "POLICY-FIXTURE";
const fixtureSkus = [sku, ...Array.from({ length: 24 }, (_, index) => `${sku}-${index + 1}`)];
const noStockSku = `${sku}-NO-STOCK`;
const missingSku = `${sku}-MISSING`;
const previewStockSql = "SELECT public.inventory_new_purchase_stock_preview($1::text,$2::jsonb,$3::timestamptz,$4::jsonb) AS response";
const installation = { generation: "qualified-v2", roleMode: "installer-managed", migrationLogin: "postgres",
  bootstrapLogin: "postgres", runtimeLogin: "starter_runtime", restoreLogin: "starter_restore" } as const;
let resource: PostgresContainer | undefined, db: Pool, asOf: string;
const atp = async (renewal = false, name = "public.inventory_available_to_promise") =>
  (await db.query(`SELECT ${name}($1,$2,$3,$4) AS result`, [source, sku, asOf, renewal])).rows[0].result;
const shape = async () => (await db.query(`SELECT proowner,proacl,prolang,provolatile,prosecdef,proconfig,prorettype,proargtypes
  FROM pg_proc WHERE oid='public.inventory_available_to_promise(text,text,timestamptz,boolean)'::regprocedure`)).rows;

beforeAll(async () => {
  resource = await runPostgresContainer({ name: `inventory-policy-${process.pid}`, password: "synthetic-policy" });
  if (!await waitForPostgresTcpReady(resource.connectionString)) throw new Error("policy PostgreSQL unavailable");
  db = new Pool({ connectionString: resource.connectionString, options: qualifiedPostgresStartupOptions(installation) });
  await db.query(`CREATE ROLE starter_runtime LOGIN NOINHERIT NOSUPERUSER NOBYPASSRLS PASSWORD 'synthetic-runtime';
    CREATE ROLE starter_restore LOGIN NOINHERIT NOSUPERUSER NOBYPASSRLS`);
  await createPostgresMigrationRunner({ connectionString: resource.connectionString }, { installation, poolFactory: () => db }).apply();
  // Independent historical body, retained byte-for-byte apart from the temporary name.
  const old = sqlStatements(readFileSync("db/platform/migrations/20261024183000_inventory_available_to_promise.sql", "utf8"))
    .find(sql => sql.startsWith("CREATE FUNCTION public.inventory_available_to_promise("))!;
  await db.query(old.replace("public.inventory_available_to_promise(", "public.inventory_policy_before_k7("));
  const previousReader = sqlStatements(readFileSync("db/platform/migrations/20261123130000_inventory_renewal_protection_policy.sql", "utf8"))
    .find(sql => sql.startsWith("CREATE FUNCTION public.inventory_renewal_protection_days("))!;
  await db.query(previousReader.replace("public.inventory_renewal_protection_days(", "public.inventory_renewal_protection_before_f2a("));
  asOf = (await db.query("SELECT date_trunc('second', statement_timestamp())::text AS instant")).rows[0].instant;
  const id = randomUUID();
  await db.query("INSERT INTO public.clients(id,email) VALUES ($1,'policy@example.invalid')", [id]);
  await db.query("INSERT INTO public.catalog_products(id,slug,name) VALUES ($1,'policy-fixture','Fixture')", [id]);
  await db.query(`INSERT INTO public.catalog_skus(id,product_id,sku,title)
    SELECT gen_random_uuid(),$1,value,'Fixture' FROM unnest($2::text[]) value`, [id, [...fixtureSkus, noStockSku]]);
  await db.query(`INSERT INTO public.fulfillment_stock_current(source_key,sku,total_quantity,for_sale_quantity,reserved_unavailable_quantity,inventory_class,last_synced_at,stale_after,sync_run_id,idempotency_key,operation_fingerprint)
    VALUES ($1,$2,100,100,0,'sellable',$3,$3::timestamptz + interval '1 day','fixture','policy-fixture',$4)`, [source, sku, asOf, "a".repeat(64)]);
  await db.query(`INSERT INTO public.fulfillment_stock_current(source_key,sku,total_quantity,for_sale_quantity,reserved_unavailable_quantity,inventory_class,last_synced_at,stale_after,sync_run_id,idempotency_key,operation_fingerprint)
    SELECT $1,$2 || '-' || i,100,100,0,'sellable',$3,$3::timestamptz + interval '1 day','fixture','policy-fixture-' || i,$4
    FROM generate_series(1,24) AS i`, [source, sku, asOf, "a".repeat(64)]);
  // 7-day boundary plus the requested 13/14/15-day cohort and 21-day boundary.
  for (const days of [7, 13, 14, 15, 21, 22]) {
    const subscription = randomUUID();
    await db.query("INSERT INTO public.subscriptions(id,client_id,cadence_days,next_cycle_at) VALUES ($1,$2,28,$3::timestamptz+make_interval(days=>$4))", [subscription, id, asOf, days]);
    await db.query("INSERT INTO public.subscription_renewal_terms(subscription_id,currency_code,stock_source_key,settlement_channel_key,unattended_charge_authorized_at,authorization_ref) VALUES ($1,'XXX',$2,'fixture',$3,'fixture')", [subscription, source, asOf]);
    await db.query("INSERT INTO public.subscription_renewal_term_lines(subscription_id,line_ordinal,sku,quantity,unit_amount_minor) VALUES ($1,1,$2,$3,100)", [subscription, sku, days]);
  }
  // Existing eligible-held/committed accounting must remain unchanged by policy.
  const order = randomUUID();
  await db.query("INSERT INTO public.commerce_orders(id,client_id,currency_code,total_amount_minor) VALUES ($1,$2,'XXX',0)", [order, id]);
  for (const [status, quantity, expiryHours] of [["held", 2, 1], ["committed", 3, null], ["held", 9, 0]] as const) {
    const reservation = randomUUID();
    await db.query(`INSERT INTO public.fulfillment_inventory_reservations(id,source_key,purchase_order_id,operation_fingerprint,status,expires_at,created_at)
      VALUES ($1,$2,$3,$4,$5,$6::timestamptz + make_interval(hours=>$7),$6::timestamptz - interval '1 day')`,
    [reservation, source, order, "b".repeat(64), status, asOf, expiryHours]);
    await db.query("INSERT INTO public.fulfillment_inventory_reservation_lines(reservation_id,operation_fingerprint,sku,quantity) VALUES ($1,repeat('b',64),$2,$3)", [reservation, sku, quantity]);
  }
}, postgresSetupTimeoutMs);
beforeEach(async () => { await db.query("DELETE FROM public.commerce_settings WHERE key='inventory_renewal_protection'"); });
afterAll(async () => { await closePostgres(resource, db); }, postgresTeardownTimeoutMs);

it.each([
  "20261123130000_inventory_renewal_protection_policy.sql",
  "20261123142000_inventory_renewal_protection_validation.sql",
  "20261123147000_inventory_atp_aggregate_renewal_credits.sql",
  "20261123152000_inventory_new_purchase_stock_preview.sql",
])("admits %s against its complete native prefix", file => {
  const path = `db/platform/migrations/${file}`;
  const manifest = JSON.parse(readFileSync("config/platform-migration-manifest.json", "utf8"));
  const prefix = [manifest.baseline, ...manifest.forward.filter((unit: { file: string }) => unit.file < path)]
    .map((unit: { file: string }) => ({ path: unit.file, bytes: readFileSync(unit.file) }));
  const registry = readReviewedForwardRegistry(readFileSync("config/reviewed-platform-forwards.json"));
  expect(() => assertNativeStoreForward(registry, path, readFileSync(path), prefix)).not.toThrow();
});

it("D: absence and the adopter 14-day literal equal the historical ATP body; 7/21 change only soft priority", async () => {
  const attributes = await shape(), baseline = await atp(false, "public.inventory_policy_before_k7");
  expect(baseline).toMatchObject({ available_quantity: 61, hard_hold_quantity: 5, soft_subscription_demand_quantity: 34 });
  const fallback = await readRenewalStockProtectionPolicy(db);
  expect(fallback).toEqual({ revision: "default", renewalProtectionDays: 14 });
  const sqlFallback = (await db.query("SELECT public.inventory_renewal_protection_days() AS days")).rows[0]?.days;
  expect(sqlFallback).toBe(fallback.renewalProtectionDays);
  const stock = createPostgresStockAvailability(db, { sourceKey: source, now: () => asOf });
  expect((await stock.readInstalled([sku])).get(sku)).toMatchObject({ availableForNewPurchases: 61, renewalDemand: 34 });
  expect((await db.query("SELECT key FROM public.commerce_settings WHERE key='inventory_renewal_protection'")).rows).toEqual([]);
  expect(await atp()).toEqual(baseline);
  // An adopter revision labels the installed value without changing its stock behavior.
  await installRenewalStockProtectionPolicy(db, { revision: "adopter-1", renewalProtectionDays: 14 });
  expect(await atp()).toEqual(baseline);
  for (const [days, demand] of [[7, 7], [21, 70]]) {
    await installRenewalStockProtectionPolicy(db, { revision: `fixture-${days}`, renewalProtectionDays: days });
    expect(await atp()).toEqual({ ...baseline, soft_subscription_demand_quantity: demand, available_quantity: 95 - demand });
    expect(await atp(true)).toEqual({ ...baseline, soft_subscription_demand_quantity: demand, available_quantity: 95 });
    expect((await stock.readPort.read({ skus: [sku], horizonDays: days, excludeOrderId: null })).get(sku))
      .toMatchObject({ renewalDemand: demand, availableForNewPurchases: 95 - demand });
    const before = (await db.query("SELECT * FROM public.fulfillment_inventory_reservations ORDER BY id")).rows;
    await expect(stock.readPort.read({ skus: [sku], horizonDays: 14, excludeOrderId: null })).rejects.toThrow("native_stock_read_options_unsupported");
    expect((await db.query("SELECT * FROM public.fulfillment_inventory_reservations ORDER BY id")).rows).toEqual(before);
  }
  expect(await shape()).toEqual(attributes);
});

it.each(corpus)("shared corpus (PostgreSQL): $name", async ({ input, accepted, normalized, code }) => {
  await db.query("INSERT INTO public.commerce_settings(key,value_text) VALUES('inventory_renewal_protection',$1)", [input]);
  const previous = () => db.query("SELECT public.inventory_renewal_protection_before_f2a() AS days");
  const current = () => db.query("SELECT public.inventory_renewal_protection_days() AS days");
  const validate = () => db.query(`SELECT result, result->>'renewalProtectionDays' AS days_text
    FROM (SELECT public.inventory_renewal_protection_validate($1::jsonb) AS result) AS validated`, [input]);
  if (accepted) {
    const days = normalized!.renewalProtectionDays;
    expect((await previous()).rows).toEqual([{ days }]);
    expect((await current()).rows).toEqual([{ days }]);
    expect((await validate()).rows).toEqual([{ result: normalized, days_text: String(days) }]);
  } else {
    const refusal = { code: "22023", message: code };
    await expect(previous()).rejects.toMatchObject(refusal);
    await expect(current()).rejects.toMatchObject(refusal);
    await expect(validate()).rejects.toMatchObject(refusal);
  }
});

it("reads the installer change without restart in one query for either 1 or 25 SKUs", async () => {
  const client = await db.connect();
  const install = await db.connect();
  try {
    await installRenewalStockProtectionPolicy(install, { revision: "initial-14", renewalProtectionDays: 14 });
    const calls: string[] = [];
    const stock = createPostgresStockAvailability({
      query(sql, params) {
        calls.push(sql);
        return client.query(sql, params);
      },
    }, { sourceKey: source, now: () => asOf });
    expect((await stock.readInstalled([sku])).get(sku)).toMatchObject({ availableForNewPurchases: 61, renewalDemand: 34 });
    expect(calls.splice(0)).toEqual([expect.stringContaining("public.inventory_new_purchase_stock_read(")]);
    await installRenewalStockProtectionPolicy(install, { revision: "change-21", renewalProtectionDays: 21 });
    const skus = [sku, ...Array.from({ length: 24 }, (_, index) => `${sku}-${index + 1}`)];
    const result = await stock.readInstalled(skus);
    expect(result.size).toBe(25);
    expect(result.get(sku)).toMatchObject({ availableForNewPurchases: 25, renewalDemand: 70 });
    expect(result.get(skus[24]!)).toMatchObject({ availableForNewPurchases: 100, renewalDemand: 0 });
    expect(calls).toEqual([expect.stringContaining("public.inventory_new_purchase_stock_read(")]);
  } finally {
    client.release();
    install.release();
  }
});

it("malformed installed policy always names the error, including empty demand and renewal exemption", async () => {
  const stock = createPostgresStockAvailability(db, { sourceKey: source, now: () => asOf });
  for (const value of [null, "{bad", ...corpus.filter(row => !row.accepted).map(row => row.input)]) {
    await db.query("INSERT INTO public.commerce_settings(key,value_text) VALUES('inventory_renewal_protection',$1) ON CONFLICT(key) DO UPDATE SET value_text=EXCLUDED.value_text", [value]);
    for (const renewal of [false, true]) await expect(atp(renewal)).rejects.toMatchObject({ code: "22023", message: "inventory_renewal_protection_policy_invalid" });
    await expect(db.query("SELECT public.inventory_available_to_promise('missing','missing',$1,false)", [asOf]))
      .rejects.toMatchObject({ code: "22023", message: "inventory_renewal_protection_policy_invalid" });
    await expect(stock.readInstalled(["missing"]))
      .rejects.toMatchObject({ code: "22023", message: "inventory_renewal_protection_policy_invalid" });
    const decoded = corpus.find(row => row.input === value)?.decodedNormalized;
    if (decoded) await expect(readRenewalStockProtectionPolicy(db)).resolves.toEqual(decoded);
    else await expect(readRenewalStockProtectionPolicy(db)).rejects.toThrow("inventory_renewal_protection_policy_invalid");
  }
});

async function expectValidatorAccess(runtime: Pool) {
  const sql = "SELECT public.inventory_renewal_protection_validate($1::jsonb) AS result";
  const valid = '{"revision":"fixture","renewalProtectionDays":14.0}';
  expect((await runtime.query(sql, [valid])).rows).toEqual([{ result: { revision: "fixture", renewalProtectionDays: 14 } }]);
  await expect(runtime.query(sql, ['{"revision":"fixture","renewalProtectionDays":0}']))
    .rejects.toMatchObject({ code: "22023", message: "inventory_renewal_protection_policy_invalid" });
  expect((await runtime.query(`SELECT rolname FROM pg_catalog.pg_roles
    WHERE has_function_privilege(oid, 'public.inventory_renewal_protection_validate(jsonb)', 'EXECUTE')
    <> has_function_privilege(oid, 'public.inventory_renewal_protection_days()', 'EXECUTE')`)).rows).toEqual([]);

  const client = await runtime.connect();
  try {
    await client.query("SET ROLE anon");
    await expect(client.query(sql, [valid]))
      .rejects.toMatchObject({ code: "42501", message: "permission denied for function inventory_renewal_protection_validate" });
  } finally {
    try { await client.query("RESET ROLE"); } finally { client.release(); }
  }
}

it.each(["legacy", "separate", "admin-managed", "admin-operator"] as const)(
  "matches horizon reader permissions for the %s runtime", async profile => {
    const fixture = await installAccountMutations(profile);
    try { await expectValidatorAccess(fixture.runtime); }
    finally { await fixture.close(); }
  }, postgresSetupTimeoutMs,
);

it("revokes default validator execution grants for anon and authenticated", async () => {
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    // Replay the unlanded forward as its owner with browser-role defaults in place.
    await client.query(`DROP FUNCTION public.inventory_renewal_protection_validate(jsonb);
      ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO anon, authenticated`);
    await client.query(readFileSync("db/platform/migrations/20261123142000_inventory_renewal_protection_validation.sql", "utf8"));
    for (const role of ["anon", "authenticated"]) {
      await client.query(`SET LOCAL ROLE ${role}; SAVEPOINT validator_call`);
      await expect(client.query("SELECT public.inventory_renewal_protection_validate($1::jsonb)", [
        '{"revision":"fixture","renewalProtectionDays":14}',
      ])).rejects.toMatchObject({ code: "42501", message: "permission denied for function inventory_renewal_protection_validate" });
      await client.query("ROLLBACK TO SAVEPOINT validator_call; RESET ROLE");
    }
  } finally {
    try { await client.query("ROLLBACK"); } finally { client.release(); }
  }
});

it("a custom runtime needs a direct validator grant only for direct calls", async () => {
  const client = await db.connect();
  const proposed = '{"revision":"proposed","renewalProtectionDays":14.0}';
  try {
    await client.query("BEGIN");
    await installRenewalStockProtectionPolicy(client, { revision: "installed", renewalProtectionDays: 21 });
    await client.query(`CREATE ROLE inventory_preview_runtime NOLOGIN;
      GRANT EXECUTE ON FUNCTION public.inventory_renewal_protection_days() TO inventory_preview_runtime;
      SET LOCAL ROLE inventory_preview_runtime;
      SAVEPOINT horizon_only`);
    expect((await client.query(`SELECT pg_has_role(current_user, 'service_role', 'MEMBER') AS member,
      has_table_privilege(current_user, 'public.commerce_settings', 'SELECT') AS reads_settings`)).rows)
      .toEqual([{ member: false, reads_settings: false }]);
    await expect(client.query("SELECT public.inventory_renewal_protection_validate($1::jsonb)", [proposed]))
      .rejects.toMatchObject({ code: "42501", message: "permission denied for function inventory_renewal_protection_validate" });
    await client.query("ROLLBACK TO SAVEPOINT horizon_only");
    expect((await client.query("SELECT public.inventory_renewal_protection_days() AS days")).rows)
      .toEqual([{ days: 21 }]);

    await client.query(`RESET ROLE;
      GRANT EXECUTE ON FUNCTION public.inventory_renewal_protection_validate(jsonb) TO inventory_preview_runtime;
      SET LOCAL ROLE inventory_preview_runtime`);
    expect((await client.query(`SELECT public.inventory_renewal_protection_days() AS days,
      public.inventory_renewal_protection_validate($1::jsonb) AS policy`, [proposed])).rows)
      .toEqual([{ days: 21, policy: { revision: "proposed", renewalProtectionDays: 14 } }]);
  } finally {
    try { await client.query("ROLLBACK"); } finally { client.release(); }
  }
});

it("operator availability follows installed checkout priority, sync time and active rosters", async () => {
  const config = structuredClone(selectConfiguration()), principalId = randomUUID(), owner = randomUUID(), email = "operator@example.test";
  const zero = "OP-ZERO", stale = "OP-STALE";
  config.offer.products = [sku, noStockSku, zero, stale].map(code => ({ ...config.offer.products[0]!, sku: code }));
  const url = new URL(resource!.connectionString); url.username = "starter_runtime"; url.password = "synthetic-runtime";
  await installRenewalStockProtectionPolicy(db, config.inventory.renewalProtection);
  await installCheckoutRecoveryReminderSchedule(db, config.checkoutRecoveryReminders);
  const bindings = await composeNativeBindings(url.toString(), createOriginPolicy(config, 4319), config);
  try {
    await db.query("INSERT INTO public.platform_human_principals(principal_id,email) VALUES ($1,$2),($3,'owner@example.test')", [principalId, email, owner]);
    await db.query(`INSERT INTO public.platform_human_memberships(principal_id,role,membership_state,membership_provenance,membership_accepted_at)
      VALUES ($1,'admin','active','legacy',now()),($2,'admin','active','legacy',now())`, [principalId, owner]);
    const session = await createPostgresSessionStore(db, false).issuer("operator").issue({ principalId, email, role: "admin" });
    const context = { config, commandKey: randomUUID(), actor: { operatorRef: principalId, customerRef: null, sessionToken: session.accessToken } };
    const read = (op: "operator.catalogStockList" | "operator.systemDiagnostics") => bindings.actions[op]!({}, context);
    const diagnostics = () => read("operator.systemDiagnostics");
    expect(await diagnostics()).toMatchObject({ ok: true, value: { access: {
      mode: "postgres", omsAddNote: false, customerCorrectEmail: true, notificationOperator: false } } });
    await db.query("INSERT INTO public.commerce_operators(id,label) VALUES($1,'Operator')", [principalId]);
    await db.query("INSERT INTO public.platform_communication_operators(principal_id,active) VALUES($1,true)", [principalId]);
    expect(await diagnostics()).toMatchObject({ value: { access: { omsAddNote: true, notificationOperator: true } } });
    await db.query("UPDATE public.platform_communication_operators SET active=false WHERE principal_id=$1", [principalId]);
    expect(await diagnostics()).toMatchObject({ value: { access: { omsAddNote: true, notificationOperator: false } } });
    await db.query(`INSERT INTO public.fulfillment_stock_current(source_key,sku,total_quantity,for_sale_quantity,reserved_unavailable_quantity,
      inventory_class,last_synced_at,stale_after,sync_run_id,idempotency_key,operation_fingerprint)
      SELECT $1,code,n,n,0,'sellable',now()-interval '2 hours',expiry,'fixture',code,repeat('a',64)
      FROM (VALUES ($2::text,0,now()+interval '1 hour'), ($3::text,88,now()-interval '1 hour')) s(code,n,expiry)`, [source, zero, stale]);
    const result = await read("operator.catalogStockList");
    // 100 observed minus five held/committed and 34 protected for upcoming renewals.
    if (!result.ok) throw new Error(result.code);
    const { items, waiting } = catalogStockListResult.parse(result.value);
    expect(waiting).toMatchObject({ protectionDays: 14, totalCount: 0, cases: [] });
    expect(items[0]!.allocation).toEqual({ observed: 100, held: 5, renewalDemand: 34, sellable: 100 });
    expect(items[3]!.allocation?.observed).toBe(88);
    await installRenewalStockProtectionPolicy(db, { revision: "operator", renewalProtectionDays: 7 });
    expect(await read("operator.catalogStockList")).toMatchObject({ value: {
      waiting: { protectionDays: 7 }, items: expect.arrayContaining([expect.objectContaining({
        sku, availableQuantity: 88, allocation: { observed: 100, held: 5, renewalDemand: 7, sellable: 100 },
      })]),
    } });
    expect(items).toMatchObject([
      { sku, source, availableQuantity: 61, stale: false, updatedAt: new Date(asOf).toISOString() },
      { sku: noStockSku, source: null, availableQuantity: null, updatedAt: null, ageSeconds: null },
      { sku: zero, source, availableQuantity: 0, stale: false },
      { sku: stale, source, availableQuantity: 0, stale: true, ageSeconds: expect.any(Number) },
    ]);
    const f = await renewal(db, 0);
    const admitted = await call(db, "subscription_stock_wait_admit", [{
      operationId: f.operation, claimToken: f.token, snapshot: f.snapshot, operationFingerprint: f.fingerprint,
      identityKey: f.identity, worker: "fixture",
    }, {}, AT]);
    expect(admitted.waiting).toBe(true);
    const wait = await read("operator.catalogStockList");
    if (!wait.ok) throw new Error(wait.code);
    const parsed = catalogStockListResult.parse(wait.value);
    expect(parsed.waiting).toMatchObject({ totalCount: 1, cases: [{
      subscriptionId: f.subscription, clientId: f.client, id: admitted.caseId, reviewBlock: false,
      deficits: [{ sku: f.snapshot.lines[0]!.sku, required: 2, reserved: 0, missing: 2 }],
    }] });
    expect(parsed.items.at(-1)).toMatchObject({ sku: f.snapshot.lines[0]!.sku, source: null, availableQuantity: null });
    expect(await read("operator.catalogStockList")).toMatchObject({ value: { waiting: parsed.waiting } });
    expect(items[3]!.ageSeconds).toBeGreaterThanOrEqual(7199);
    await db.query("SELECT public.platform_revoke_human_membership($1,$2,'offboarding')", [owner, principalId]);
    for (const op of ["operator.catalogStockList", "operator.systemDiagnostics"] as const)
      expect(await read(op)).toEqual({ ok: false, code: "operator_required" });
  } finally { await bindings.close(); }
});

async function waitForLock(holder: number, waiting = 1) {
  const observer = await db.connect();
  try {
    await expect.poll(async () => (await observer.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))", [holder])).rows[0].n,
      { timeout: 10_000 }).toBeGreaterThanOrEqual(waiting);
  } finally { observer.release(); }
}

it("an operator records a stock count once, repeats it safely and cannot overwrite a newer count", async () => {
  const config = structuredClone(selectConfiguration()), principalId = randomUUID(), counted = "OP-COUNT";
  const url = new URL(resource!.connectionString); url.username = "starter_runtime"; url.password = "synthetic-runtime";
  await installRenewalStockProtectionPolicy(db, config.inventory.renewalProtection);
  await installCheckoutRecoveryReminderSchedule(db, config.checkoutRecoveryReminders);
  await db.query(`WITH product AS (INSERT INTO public.catalog_products(slug,name) VALUES ('op-count','Counted item') RETURNING id)
    INSERT INTO public.catalog_skus(product_id,sku,title) SELECT id,$1,$1 FROM product`, [counted]);
  const bindings = await composeNativeBindings(url.toString(), createOriginPolicy(config, 4319), config);
  try {
    await db.query("INSERT INTO public.platform_human_principals(principal_id,email) VALUES ($1,'counter@example.test')", [principalId]);
    await db.query(`INSERT INTO public.platform_human_memberships(principal_id,role,membership_state,membership_provenance,membership_accepted_at)
      VALUES ($1,'admin','active','legacy',now())`, [principalId]);
    const session = await createPostgresSessionStore(db, false).issuer("operator").issue({ principalId, email: "counter@example.test", role: "admin" });
    const record = (quantity: number, commandKey: string, code = counted, sessionToken: string | null = session.accessToken) =>
      bindings.actions["operator.stockCount"]!({ sku: code, quantity }, { config, commandKey,
        actor: { operatorRef: sessionToken && principalId, customerRef: null, ...(sessionToken && { sessionToken }) } });
    const stored = async () => (await db.query(`SELECT source_key,for_sale_quantity::int AS quantity FROM public.fulfillment_stock_current WHERE sku=$1`, [counted])).rows;
    const first = randomUUID();
    expect(await record(40, first, counted, null)).toEqual({ ok: false, code: "operator_required" });
    expect(await record(-1, first)).toEqual({ ok: false, code: "starter_input_invalid" });
    expect(await record(1, first, "OP-UNKNOWN")).toEqual({ ok: false, code: "operator_stock_sku_unknown" });
    expect(await stored()).toEqual([]);
    expect(await record(40, first)).toEqual({ ok: true, value: { sku: counted, quantity: 40 } });
    expect(await record(40, first)).toMatchObject({ ok: true, value: { sku: counted, quantity: 40 }, replayed: true });
    expect(await record(41, first)).toEqual({ ok: false, code: "operator_stock_count_superseded" });
    expect(await stored()).toEqual([{ source_key: `starter-demo:${config.id}`, quantity: 40 }]);
    expect(await record(12, randomUUID())).toMatchObject({ ok: true, value: { quantity: 12 } });
    expect(await record(40, first)).toEqual({ ok: false, code: "operator_stock_count_superseded" });
    expect(await stored()).toMatchObject([{ quantity: 12 }]);
    const source = `starter-demo:${config.id}`, actor = { operatorRef: principalId, customerRef: null, sessionToken: session.accessToken };
    const form = async () => {
      const read = await bindings.actions["operator.catalogStockList"]!({ includeSku: counted }, { config, commandKey: randomUUID(), actor });
      if (!read.ok) throw new Error(read.code);
      return catalogStockListResult.parse(read.value).items.find(item => item.sku === counted)!;
    };
    const count = (quantity: number, basis: unknown, commandKey: string = randomUUID()) =>
      bindings.actions["operator.stockCount"]!({ sku: counted, quantity, basis }, { config, commandKey, actor });
    const reserved = async (quantity: number) => {
      const id = randomUUID();
      await db.query(`WITH orders AS (INSERT INTO public.commerce_orders(client_id,currency_code,total_amount_minor)
          SELECT id,'XXX',0 FROM public.clients WHERE email='policy@example.invalid' RETURNING id)
        INSERT INTO public.fulfillment_inventory_reservations(id,purchase_order_id,operation_fingerprint,source_key,status)
        SELECT $1,id,repeat('a',64),$2,'committed' FROM orders`, [id, source]);
      await db.query(`INSERT INTO public.fulfillment_inventory_reservation_lines(reservation_id,operation_fingerprint,sku,quantity) VALUES($1,repeat('a',64),$2,$3)`, [id, counted, quantity]);
      return id;
    };
    const leave = (id: string) => db.query("UPDATE public.fulfillment_inventory_reservations SET status='consumed',updated_at=now() WHERE id=$1", [id]);
    const outdated = { ok: false, code: "operator_stock_count_outdated" };

    // The last units leave. Only a count that knows of them raises what the store sells.
    const opened = await form();
    expect(opened).toMatchObject({ availableQuantity: 12, allocation: { observed: 12, sellable: 12 }, basis: { movementId: null }, movedAt: null });
    const last = await reserved(12);
    await leave(last);
    const soldOut = await form();
    expect(soldOut).toMatchObject({ availableQuantity: 0, allocation: { observed: 12, sellable: 0 }, basis: { countKey: opened.basis!.countKey, movementId: last } });
    expect(soldOut.movedAt).not.toBeNull();
    expect(await count(100, opened.basis)).toEqual(outdated);
    expect(await record(100, randomUUID())).toEqual(outdated);
    expect(await form()).toEqual({ ...soldOut, ageSeconds: expect.any(Number) });
    const refill = randomUUID();
    expect(await count(100, soldOut.basis, refill)).toEqual({ ok: true, value: { sku: counted, quantity: 100 } });
    expect(await form()).toMatchObject({ availableQuantity: 100, allocation: { observed: 100, sellable: 100 }, basis: { movementId: last } });

    // Units that leave later stay withheld when the same request arrives again.
    await leave(await reserved(3));
    expect(await count(100, soldOut.basis, refill)).toMatchObject({ ok: true, replayed: true });
    const after = await form();
    expect(after).toMatchObject({ availableQuantity: 97, allocation: { observed: 100, sellable: 97 } });

    // Of two operators who counted from the same facts, one records and the other counts again.
    const both = await Promise.all([count(50, after.basis), count(60, after.basis)]);
    expect(both.filter(answer => answer.ok)).toHaveLength(1);
    expect(both).toContainEqual(outdated);
    const twice = randomUUID(), before = await form();
    expect((await Promise.all([count(70, before.basis, twice), count(70, before.basis, twice)])).map(answer => answer.ok && Boolean(answer.replayed)).sort()).toEqual([false, true]);

    // A handover that commits while the count waits for the stock row wins.
    const leaving = await reserved(5), facts = await form(), handover = await db.connect();
    try {
      await handover.query("BEGIN");
      await handover.query("UPDATE public.fulfillment_inventory_reservations SET status='consumed',updated_at=now() WHERE id=$1", [leaving]);
      const waiting = count(80, facts.basis);
      await waitForLock(await postgresBackendPid(handover));
      await handover.query("COMMIT");
      expect(await waiting).toEqual(outdated);
    } finally { await handover.query("ROLLBACK").catch(() => {}); handover.release(); }
    expect(await form()).toMatchObject({ availableQuantity: 65, allocation: { observed: 70, sellable: 65 } });

    // Without the confirmation nothing of the count stays.
    const kept = await form();
    await db.query("ALTER FUNCTION public.inventory_confirm_stock_count(text,text,text,uuid) RENAME TO inventory_confirm_stock_count_away");
    try { await expect(count(90, kept.basis)).rejects.toMatchObject({ code: "42883" }); }
    finally { await db.query("ALTER FUNCTION public.inventory_confirm_stock_count_away(text,text,text,uuid) RENAME TO inventory_confirm_stock_count"); }
    expect((await form()).basis).toEqual(kept.basis);
    expect(await count(0, kept.basis)).toMatchObject({ ok: true });
    expect(await form()).toMatchObject({ availableQuantity: 0, allocation: { observed: 0, sellable: 0 } });

    // The first count of a SKU without a record: one of two operators writes it.
    await db.query("INSERT INTO public.catalog_skus(product_id,sku,title) SELECT product_id,'OP-FIRST','First' FROM public.catalog_skus WHERE sku=$1", [counted]);
    const none = { countKey: null, movementId: null };
    // Both read "no record" and wait for the same lock, so neither sees the other's count early.
    const gate = await db.connect();
    let firsts;
    try {
      await gate.query("BEGIN");
      await gate.query("SELECT pg_advisory_xact_lock(hashtextextended('starter-stock:OP-FIRST',0))");
      const answers = Promise.all([4, 9].map(quantity => bindings.actions["operator.stockCount"]!({ sku: "OP-FIRST", quantity, basis: none },
        { config, commandKey: randomUUID(), actor })));
      await waitForLock(await postgresBackendPid(gate), 2);
      await gate.query("COMMIT");
      firsts = await answers;
    } finally { await gate.query("ROLLBACK").catch(() => {}); gate.release(); }
    expect(firsts.filter(answer => answer.ok)).toHaveLength(1);
    expect(firsts).toContainEqual(outdated);
    config.purchase.stock.staleAfter = "2020-01-01T00:00:00.000Z";
    expect(await record(5, randomUUID())).toEqual({ ok: false, code: "operator_stock_policy_expired" });
  } finally { await bindings.close(); }
});

it("restricted native startup refuses drift before serving or writing, with installer-only policy writes", async () => {
  const config = structuredClone(Object.values(configurations)[0]!);
  // Deliberately avoid assuming a built-in configuration ID.
  config.id = "policy-startup-fixture";
  const url = new URL(resource!.connectionString); url.username = "starter_runtime"; url.password = "synthetic-runtime";
  const runtime = new Pool({ connectionString: url.toString() });
  try {
    for (const policy of [{ ...config.inventory.renewalProtection, revision: "different" },
      { ...config.inventory.renewalProtection, renewalProtectionDays: 21 }]) {
      await installRenewalStockProtectionPolicy(db, policy);
      const before = (await db.query("SELECT * FROM public.commerce_settings ORDER BY key")).rows;
      await expect(composeNativeBindings(url.toString(), createOriginPolicy(config, 4319), config)).rejects.toThrow("starter_installed_policy_drift");
      expect((await db.query("SELECT * FROM public.commerce_settings ORDER BY key")).rows).toEqual(before);
    }
    await installRenewalStockProtectionPolicy(db, config.inventory.renewalProtection);
    expect(await readRenewalStockProtectionPolicy(runtime)).toEqual(config.inventory.renewalProtection);
    expect(await createPostgresStockAvailability(runtime, { sourceKey: source, now: () => asOf }).availableToPromise(sku, asOf))
      .toMatchObject({ availableQuantity: 61 });
    expect((await createPostgresStockAvailability(runtime, { sourceKey: source, now: () => asOf }).readInstalled([sku])).get(sku))
      .toMatchObject({ availableForNewPurchases: 61 });
    await expectValidatorAccess(runtime);
    const key = "inventory_renewal_protection";
    const preview = await previewSetting({ key, proposed: config.inventory.renewalProtection }, {
      [key]: (proposed, input) => previewRenewalStockProtection(key, proposed, { ...input, db: runtime, sourceKey: source }),
    });
    expect(preview).toMatchObject({ validation: { state: "valid", value: config.inventory.renewalProtection } });
    await expect(installRenewalStockProtectionPolicy(runtime, config.inventory.renewalProtection)).rejects.toMatchObject({ code: "42501" });
    await installCheckoutRecoveryReminderSchedule(db, config.checkoutRecoveryReminders);
    const bindings = await composeNativeBindings(url.toString(), createOriginPolicy(config, 4319), config);
    await bindings.close();
  } finally { await runtime.end(); }
});

it.each([0, 3661, null, 14.5])("refuses proposed SQL horizon %s", async days => {
  await expect(db.query(previewStockSql, [source, JSON.stringify([sku]), asOf, days]))
    .rejects.toMatchObject({ code: "22023", message: "inventory_renewal_protection_policy_invalid" });
});

it("preview denies browser roles and uses the caller's stock privileges", async () => {
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query(`SELECT rolname,
      has_function_privilege(oid,'public.inventory_new_purchase_stock_preview(text,jsonb,timestamptz,jsonb)','EXECUTE') AS allowed
      FROM pg_roles WHERE rolname IN ('anon', 'authenticated') ORDER BY rolname`);
    expect(rows).toEqual([{ rolname: "anon", allowed: false }, { rolname: "authenticated", allowed: false }]);
    await client.query(`CREATE ROLE inventory_preview_table_denied NOLOGIN;
      GRANT EXECUTE ON FUNCTION public.inventory_new_purchase_stock_preview(text,jsonb,timestamptz,jsonb),
        public.inventory_renewal_protection_validate(jsonb) TO inventory_preview_table_denied;
      SET LOCAL ROLE inventory_preview_table_denied`);
    await expect(client.query(previewStockSql, [source, JSON.stringify([sku]), asOf, 14]))
      .rejects.toMatchObject({ code: "42501", message: expect.stringMatching(/^permission denied for table /u) });
  } finally {
    try { await client.query("ROLLBACK"); }
    finally { client.release(); }
  }
});

it("matches installed availability field for field across instants and horizons with renewal credits", async () => {
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const original = sqlStatements(readFileSync("db/platform/migrations/20261123130000_inventory_renewal_protection_policy.sql", "utf8"))
      .find(sql => sql.startsWith("CREATE OR REPLACE FUNCTION public.inventory_available_to_promise("))!;
    await client.query(original.replace("public.inventory_available_to_promise(", "public.inventory_before_credit_aggregation("));
    await client.query(`WITH operations AS (
      INSERT INTO public.subscription_renewal_operations (
        subscription_id,scheduled_at,cycle_number,identity_key,operation_fingerprint,cycle_snapshot,
        claim_token,claimed_by,claimed_at,lease_expires_at)
      SELECT s.id, s.next_cycle_at + CASE WHEN l.quantity=15 THEN interval '1 day' ELSE interval '0' END,
        1, 'atp-fixture:' || s.id || ':new', repeat('c',64), '{}', gen_random_uuid(), 'fixture',
        $1::timestamptz, $1::timestamptz + interval '5 minutes'
      FROM public.subscriptions s JOIN public.subscription_renewal_term_lines l ON l.subscription_id=s.id
      WHERE l.sku=$3 AND l.quantity IN (7,13,14,15)
      RETURNING id,subscription_id,operation_fingerprint
    ), terminal AS (
      INSERT INTO public.subscription_cycles (
        subscription_id,scheduled_at,status,renewal_operation_id,renewal_operation_fingerprint)
      SELECT o.subscription_id, s.next_cycle_at, 'skipped', o.id, o.operation_fingerprint
      FROM operations o JOIN public.subscriptions s ON s.id=o.subscription_id
      JOIN public.subscription_renewal_term_lines l ON l.subscription_id=o.subscription_id
      WHERE l.quantity=13
    ), reservations AS (
      INSERT INTO public.fulfillment_inventory_reservations (
        renewal_operation_id,operation_fingerprint,source_key,status,expires_at,created_at)
      SELECT o.id,o.operation_fingerprint,$2,'held',
        $1::timestamptz + CASE WHEN l.quantity=14 THEN interval '0' ELSE interval '1 day' END,
        $1::timestamptz - interval '1 day'
      FROM operations o JOIN public.subscription_renewal_term_lines l ON l.subscription_id=o.subscription_id
      RETURNING id,operation_fingerprint
    )
    INSERT INTO public.fulfillment_inventory_reservation_lines(reservation_id,operation_fingerprint,sku,quantity)
    SELECT id,operation_fingerprint,$3,10 FROM reservations`, [asOf, source, sku]);
    const expectPreviewParity = async () => {
      const { rows } = await client.query(`SELECT
        public.inventory_new_purchase_stock_read($1,$2,instant) AS installed,
        public.inventory_new_purchase_stock_preview($1,$2,instant,to_jsonb(public.inventory_renewal_protection_days())) AS proposed
        FROM (VALUES ($3::timestamptz - interval '1 second'), ($3::timestamptz),
          ($3::timestamptz + interval '1 day')) observations(instant)`,
      [source, JSON.stringify([...fixtureSkus, noStockSku, missingSku]), asOf]);
      expect(rows).toHaveLength(3);
      for (const { installed, proposed } of rows) {
        expect(installed).toHaveLength(fixtureSkus.length + 2);
        expect(proposed).toEqual(installed);
      }
    };
    await expectPreviewParity();
    await installRenewalStockProtectionPolicy(client, { revision: "fixture-21", renewalProtectionDays: 21 });
    await expectPreviewParity();
    const { rows } = await client.query(`SELECT mode,
      public.inventory_before_credit_aggregation($1,$2,$3,mode) AS before,
      public.inventory_available_to_promise($1,$2,$3,mode) AS after
      FROM (VALUES (false), (true), (NULL)) AS modes(mode)`, [source, sku, asOf]);
    for (const { mode, before, after } of rows) {
      expect(after).toEqual(before);
      expect(after).toMatchObject({
        available_quantity: mode === true ? 65 : 2,
        hard_hold_quantity: 35,
        soft_subscription_demand_quantity: 63,
      });
    }
  } finally {
    try { await client.query("ROLLBACK"); }
    finally { client.release(); }
  }
});

it("matches CLI JSON and MCP for a refusal and a 14 to 21 preview with six queries for 1 or 25 SKUs and no writes", async () => {
  const key = "inventory_renewal_protection";
  const current = { revision: "fixture-14", renewalProtectionDays: 14 };
  const proposed = { revision: "fixture-21", renewalProtectionDays: 21 };
  await installRenewalStockProtectionPolicy(db, current);
  const state = async () => (await db.query(`SELECT
    (SELECT jsonb_agg(s ORDER BY key) FROM public.commerce_settings s) AS settings,
    (SELECT jsonb_agg(r ORDER BY id) FROM public.fulfillment_inventory_reservations r) AS reservations,
    (SELECT jsonb_agg(l ORDER BY reservation_id, sku) FROM public.fulfillment_inventory_reservation_lines l) AS reservation_lines,
    (SELECT jsonb_agg(s ORDER BY source_key, sku) FROM public.fulfillment_stock_current s) AS stock`)).rows;
  const before = await state();
  const url = new URL(resource!.connectionString);
  url.username = installation.runtimeLogin;
  url.password = "synthetic-runtime";
  const runtime = new Pool({ connectionString: url.toString(), options: "-c default_transaction_read_only=on" });
  const instant = new Date(asOf).toISOString();
  const calls: string[] = [];
  const tool = settingsMcpTools(renewalStockProtectionPreviewResult).find(candidate => candidate.command === "preview")!;
  const preview = async (skus: string[], value: unknown = proposed, selectedKey = key) => {
    const result = await callSettingsTool(tool, { key: selectedKey, value, skus, asOf: instant },
      { "database-url": url.toString() }, { bind: async () => ({
        previewers: {
          [key]: (candidate, input) => previewRenewalStockProtection(key, candidate, {
            ...input, sourceKey: source,
            db: { async connect() {
              const client = await runtime.connect();
              return {
                query(sql, params) { calls.push(sql); return client.query(sql, params); },
                release: error => client.release(error),
              };
            } },
          }),
        },
      }) });
    return result.structuredContent;
  };
  try {
    expect((await runtime.query("SELECT session_user AS role")).rows).toEqual([{ role: installation.runtimeLogin }]);
    const options = { cwd: fileURLToPath(new URL("../../examples/neutral-store/", import.meta.url)), encoding: "utf8" } as const;
    const unknownKey = "unknown_setting";
    const refused = await preview([], proposed, unknownKey);
    expect(refused).toMatchObject({ schemaVersion: 1, refusal: { code: "commerce_setting_unknown" } });
    const cliRefused = spawnSync("npm", ["--silent", "run", "settings", "--", "preview",
      unknownKey, "--value", JSON.stringify(proposed), "--json"], options);
    expect(cliRefused.status, cliRefused.stderr).toBe(1);
    expect(JSON.parse(cliRefused.stdout)).toEqual(refused);

    for (const selected of [[sku], fixtureSkus]) {
      const result = await preview(selected);
      expect(result).toMatchObject({
        key, asOf: instant, current, proposed, difference: { renewalProtectionDays: 7 },
        validation: { state: "valid", value: proposed },
        effect: {
          existingReservations: "unchanged", newPurchaseAvailability: "equal-or-lower",
          skus: expect.arrayContaining([{ sku, source: "provider", stale: false,
            currentAvailableForNewPurchases: 61, proposedAvailableForNewPurchases: 25 }]),
        },
        uncertainty: expect.stringMatching(/estimate at the same instant and in the same snapshot.*Recorded stock and demand can change/u),
      });
      expect(renewalStockProtectionPreviewResult.parse(result).effect.skus).toHaveLength(selected.length);
      expect(calls.splice(0)).toEqual([
        "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY",
        expect.stringContaining("SELECT value_text FROM public.commerce_settings"),
        expect.stringContaining("SELECT public.inventory_new_purchase_stock_read("),
        expect.stringContaining("SELECT public.inventory_renewal_protection_validate("),
        expect.stringContaining("SELECT public.inventory_new_purchase_stock_preview("),
        "ROLLBACK",
      ]);
      if (selected.length === 1) {
        const args = ["--silent", "run", "settings", "--", "preview", key, "--value", JSON.stringify(proposed),
          "--database-url", url.toString(), "--sku", sku, "--as-of", instant];
        const json = spawnSync("npm", [...args, "--json"], options);
        expect(json.status, json.stderr).toBe(0);
        expect(JSON.parse(json.stdout)).toEqual(result);
        const readable = spawnSync("npm", args, options);
        expect(readable.status, readable.stderr).toBe(0);
        expect(readable.stdout).toContain(`${sku}: 61 currently available, 25 estimated under the proposal (provider)\n`);
        expect(readable.stdout).toContain("New purchase availability: equal-or-lower");
      }
    }
    const stockRow = (result: unknown) => renewalStockProtectionPreviewResult.parse(result).effect.skus.find(row => row.sku === sku);
    expect(stockRow(await preview([sku], current))).toMatchObject({
      currentAvailableForNewPurchases: 61, proposedAvailableForNewPurchases: 61,
    });
    expect(stockRow(await preview([sku], { revision: "shorter", renewalProtectionDays: 7 }))).toMatchObject({
      currentAvailableForNewPurchases: 61, proposedAvailableForNewPurchases: 88,
    });
    const missing = renewalStockProtectionPreviewResult.parse(await preview([noStockSku, missingSku]));
    expect(missing.effect.skus).toEqual([missingSku, noStockSku].map(sku => ({
      sku, source: "missing", stale: false, currentAvailableForNewPurchases: null, proposedAvailableForNewPurchases: null,
    })));
    expect(stockRow(await preview([sku], { revision: "invalid", renewalProtectionDays: 0 }))).toMatchObject({
      currentAvailableForNewPurchases: 61, proposedAvailableForNewPurchases: null,
    });
    for (const entry of corpus) {
      const decoded = JSON.parse(entry.input);
      const expected = entry.decodedNormalized ?? entry.normalized;
      const structuredContent = await preview([], decoded);
      expect(structuredContent, entry.name).toMatchObject({
        schemaVersion: 1, validation: expected ? { state: "valid", value: expected } : { state: "invalid", code: entry.code },
      });
      expect(JSON.stringify(structuredContent), entry.name).toContain(`"proposed":${JSON.stringify(decoded)}`);
      if (decoded === null || typeof decoded !== "object" || entry.decodedNormalized || entry.name === "additional field") {
        const cli = spawnSync("npm", ["--silent", "run", "settings", "--", "preview",
          key, `--value=${entry.input}`, "--database-url", url.toString(), "--as-of", instant, "--json"], options);
        expect(cli.status, cli.stderr).toBe(0);
        expect(JSON.parse(cli.stdout)).toEqual(structuredContent);
      }
    }
  } finally {
    await runtime.end();
  }
  expect(await state()).toEqual(before);
});

it("matches the installed stock read with contrasting sources, classes, due terms, cycle statuses, and exposure", async () => {
  const [, sourceSku, packagingSku, pausedSku, foreignTermsSku, paidSku, skippedSku, cancelledSku,
    nullClassSku, cancelledSubscriptionSku] = fixtureSkus;
  const otherSource = "policy-fixture:other";
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    // Pins the stock source filter: this SKU has a different quantity in the other source.
    await client.query(`INSERT INTO public.fulfillment_stock_current
      (source_key,sku,total_quantity,for_sale_quantity,reserved_unavailable_quantity,inventory_class,
       last_synced_at,stale_after,sync_run_id,idempotency_key,operation_fingerprint)
      VALUES ($1,$2,37,37,0,'sellable',$3,$3::timestamptz + interval '1 day','fixture','other-source',repeat('a',64))`,
    [otherSource, sourceSku, asOf]);
    // Pins r.source_key=p_source_key in 20261123152000_inventory_new_purchase_stock_preview.sql:29 with a live hold from the other source.
    await client.query(`WITH other_order AS (
      INSERT INTO public.commerce_orders(client_id,currency_code,total_amount_minor)
      SELECT id,'XXX',0 FROM public.clients WHERE email='policy@example.invalid' RETURNING id
    ), other_hold AS (
      INSERT INTO public.fulfillment_inventory_reservations
        (source_key,purchase_order_id,operation_fingerprint,status,expires_at,created_at)
      SELECT $1,id,repeat('b',64),'held',$2::timestamptz + interval '1 day',$2::timestamptz
      FROM other_order RETURNING id
    )
    INSERT INTO public.fulfillment_inventory_reservation_lines(reservation_id,operation_fingerprint,sku,quantity)
    SELECT id,repeat('b',64),$3,12 FROM other_hold`, [otherSource, asOf, sourceSku]);
    // Pins the sellable inventory-class filter: packaging has 100 units and contributes zero to ATP.
    await client.query("UPDATE public.fulfillment_stock_current SET inventory_class='packaging' WHERE source_key=$1 AND sku=$2",
      [source, packagingSku]);
    // Pins stock.inventory_class='sellable' in 20261123152000_inventory_new_purchase_stock_preview.sql:41 against treating NULL as sellable.
    await client.query("UPDATE public.fulfillment_stock_current SET inventory_class=NULL WHERE source_key=$1 AND sku=$2",
      [source, nullClassSku]);
    for (const [item, subscriptionStatus, termsSource, cycleStatus] of [
      // Pins the active-subscription filter: the paused subscription has due terms.
      [pausedSku, "paused", source, null],
      // Pins s.status='active' in 20261123152000_inventory_new_purchase_stock_preview.sql:49 against admitting cancelled subscriptions with due terms.
      [cancelledSubscriptionSku, "cancelled", source, null],
      // Pins the renewal-terms source match: active demand belongs to another source.
      [foreignTermsSku, "active", otherSource, null],
      // Pins the paid exclusion: this cycle's live hold must not credit its due terms.
      [paidSku, "active", source, "paid"],
      // Pins the skipped exclusion: this cycle's live hold must not credit its due terms.
      [skippedSku, "active", source, "skipped"],
      // Pins the cancelled exclusion: this cycle's live hold must not credit its due terms.
      [cancelledSku, "active", source, "cancelled"],
    ] as const) {
      const subscription = randomUUID();
      await client.query(`INSERT INTO public.subscriptions(id,client_id,cadence_days,next_cycle_at,status)
        SELECT $1,id,28,$2::timestamptz,$3 FROM public.clients WHERE email='policy@example.invalid'`,
      [subscription, asOf, subscriptionStatus]);
      await client.query(`INSERT INTO public.subscription_renewal_terms
        (subscription_id,currency_code,stock_source_key,settlement_channel_key,unattended_charge_authorized_at,authorization_ref)
        VALUES ($1,'XXX',$2,'fixture',$3,'fixture')`, [subscription, termsSource, asOf]);
      await client.query(`INSERT INTO public.subscription_renewal_term_lines(subscription_id,line_ordinal,sku,quantity,unit_amount_minor)
        VALUES ($1,1,$2,11,100)`, [subscription, item]);
      if (cycleStatus === null) continue;
      const operation = randomUUID();
      await client.query(`INSERT INTO public.subscription_renewal_operations
        (id,subscription_id,scheduled_at,cycle_number,identity_key,operation_fingerprint,cycle_snapshot,
         claim_token,claimed_by,claimed_at,lease_expires_at)
        VALUES ($1::uuid,$2,$3,1,'policy-parity:' || $1::uuid::text,repeat('c',64),'{}',gen_random_uuid(),'fixture',$3,$3::timestamptz + interval '5 minutes')`,
      [operation, subscription, asOf]);
      await client.query(`INSERT INTO public.subscription_cycles
        (subscription_id,scheduled_at,status,renewal_operation_id,renewal_operation_fingerprint)
        VALUES ($1,$2,$3,$4,repeat('c',64))`, [subscription, asOf, cycleStatus, operation]);
      const reservation = randomUUID();
      await client.query(`INSERT INTO public.fulfillment_inventory_reservations
        (id,renewal_operation_id,operation_fingerprint,source_key,status,expires_at,created_at)
        VALUES ($1,$2,repeat('c',64),$3,'held',$4::timestamptz + interval '1 day',$4)`, [reservation, operation, source, asOf]);
      await client.query(`INSERT INTO public.fulfillment_inventory_reservation_lines(reservation_id,operation_fingerprint,sku,quantity)
        VALUES ($1,repeat('c',64),$2,4)`, [reservation, item]);
    }
    // Pins exposure's p_source_key and requested.sku arguments in 20261123152000_inventory_new_purchase_stock_preview.sql:55.
    await client.query(`CREATE OR REPLACE FUNCTION public.inventory_channel_exposure_quantity(p_source_key text, p_sku text)
      RETURNS jsonb LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
        SELECT to_jsonb((CASE WHEN p_source_key = '${otherSource}' THEN 10 ELSE 0 END)
                       + (CASE WHEN p_sku = '${sourceSku}' THEN 5 ELSE 3 END));
      $$`);
    // Pins request-SKU de-duplication: the repeated SKU must still produce one result row.
    const { rows } = await client.query(`SELECT
      public.inventory_new_purchase_stock_read(source_key,$2,$3) AS installed,
      public.inventory_new_purchase_stock_preview(source_key,$2,$3,to_jsonb(public.inventory_renewal_protection_days())) AS proposed
      FROM (VALUES (1,$1::text), (2,$4::text)) sources(ordinal,source_key) ORDER BY ordinal`,
    [source, JSON.stringify([...fixtureSkus, sku]), asOf, otherSource]);
    const [primary, other] = rows;
    expect(primary.installed).toEqual(expect.arrayContaining([
      expect.objectContaining({ sku: sourceSku, providerForSale: 100, activeHolds: 0, channelExposure: 5, availableForNewPurchases: 95 }),
      ...[packagingSku, nullClassSku].map(item => expect.objectContaining({ sku: item, providerForSale: 100, availableForNewPurchases: 0 })),
      ...[pausedSku, cancelledSubscriptionSku, foreignTermsSku].map(item => expect.objectContaining({
        sku: item, renewalDemand: 0, channelExposure: 3, availableForNewPurchases: 97,
      })),
      ...[paidSku, skippedSku, cancelledSku].map(item => expect.objectContaining({
        sku: item, activeHolds: 4, renewalDemand: 11, availableForNewPurchases: 82,
      })),
    ]));
    expect(other.installed).toContainEqual(expect.objectContaining({
      sku: sourceSku, providerForSale: 37, activeHolds: 12, channelExposure: 15, availableForNewPurchases: 10,
    }));
    for (const { installed, proposed } of rows) {
      expect(installed).toHaveLength(fixtureSkus.length);
      expect(proposed).toEqual(installed);
    }
  } finally {
    try { await client.query("ROLLBACK"); }
    finally { client.release(); }
  }
});

it("keeps an estimate null for provider stock outside the catalogue and skips estimate queries for empty and invalid requests", async () => {
  const key = "inventory_renewal_protection";
  const value = { revision: "fixture-21", renewalProtectionDays: 21 };
  const uncataloguedSku = `${sku}-UNCATALOGUED`;
  const calls: string[] = [];
  const preview = (skus: string[], proposed = value) => previewSetting({
    key, proposed, skus, asOf: new Date(asOf).toISOString(),
  }, {
    [key]: (candidate, input) => previewRenewalStockProtection(key, candidate, {
      ...input, sourceKey: source,
      db: { async connect() {
        const client = await db.connect();
        return {
          query(statement, params) { calls.push(statement); return client.query(statement, params); },
          release: error => client.release(error),
        };
      } },
    }),
  });
  await db.query(`INSERT INTO public.fulfillment_stock_current
    (source_key,sku,total_quantity,for_sale_quantity,reserved_unavailable_quantity,inventory_class,
     last_synced_at,stale_after,sync_run_id,idempotency_key,operation_fingerprint)
    VALUES ($1,$2,17,17,0,'sellable',$3,$3::timestamptz + interval '1 day','fixture','uncatalogued',repeat('a',64))`,
  [source, uncataloguedSku, asOf]);
  try {
    expect(await preview([uncataloguedSku])).toMatchObject({
      validation: { state: "valid" },
      effect: { skus: [{ sku: uncataloguedSku, source: "provider", stale: false,
        currentAvailableForNewPurchases: 17, proposedAvailableForNewPurchases: null }] },
    });
    expect(calls.splice(0)).toContainEqual(expect.stringContaining("SELECT public.inventory_new_purchase_stock_preview("));
    expect(await preview([])).toMatchObject({ validation: { state: "valid" }, effect: { skus: [] } });
    expect(calls.splice(0)).toEqual([
      "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY",
      expect.stringContaining("SELECT value_text FROM public.commerce_settings"),
      expect.stringContaining("SELECT public.inventory_renewal_protection_validate("),
      "ROLLBACK",
    ]);
    expect(await preview([sku], { ...value, renewalProtectionDays: 0 })).toMatchObject({
      validation: { state: "invalid" },
      effect: { skus: [{ sku, currentAvailableForNewPurchases: 61, proposedAvailableForNewPurchases: null }] },
    });
    expect(calls).toEqual([
      "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY",
      expect.stringContaining("SELECT value_text FROM public.commerce_settings"),
      expect.stringContaining("SELECT public.inventory_new_purchase_stock_read("),
      expect.stringContaining("SELECT public.inventory_renewal_protection_validate("),
      "ROLLBACK",
    ]);
  } finally {
    await db.query("DELETE FROM public.fulfillment_stock_current WHERE source_key=$1 AND sku=$2", [source, uncataloguedSku]);
  }
});

it("the running starter editor sees the installer change from 14 to 21 via readInstalled", async () => {
  const config = structuredClone(selectConfiguration());
  config.inventory.renewalProtection = { revision: "editor-14", renewalProtectionDays: 14 };
  config.purchase.stock.collectedAt = new Date(asOf).toISOString();
  config.purchase.stock.staleAfter = (await db.query("SELECT ($1::timestamptz + interval '1 day') AS instant", [asOf]))
    .rows[0]?.instant.toISOString();
  // The existing installer admits only a database explicitly marked as a disposable demonstration.
  await db.query("COMMENT ON DATABASE postgres IS 'openlup-neutral-store-demo-v1'");
  const installer = await db.connect();
  const demonstration = {
    connection: installer, installRole: "postgres", runtimeRole: "starter_runtime",
    close: async () => installer.release(),
  };
  try {
    await applyDemoSeed(config, demonstration);
    const editorSku = Object.entries(config.purchase.stock.quantities).find(([, quantity]) => quantity > 4)![0];
    const sourceKey = `starter-demo:${config.id}`;
    const subscription = randomUUID();
    const { rows: [saved] } = await installer.query(`INSERT INTO public.subscriptions(id,client_id,cadence_days,next_cycle_at)
      SELECT $1,id,28,$2::timestamptz + interval '15 days' FROM public.clients WHERE email='policy@example.invalid'
      RETURNING client_id,next_cycle_at`, [subscription, asOf]);
    await installer.query(`INSERT INTO public.subscription_renewal_terms
      (subscription_id,currency_code,stock_source_key,settlement_channel_key,unattended_charge_authorized_at,authorization_ref)
      VALUES ($1,'XXX',$2,'fixture',$3,'fixture')`, [subscription, sourceKey, asOf]);
    await installer.query(`INSERT INTO public.subscription_renewal_term_lines
      (subscription_id,line_ordinal,sku,quantity,unit_amount_minor) VALUES ($1,1,$2,4,100)`, [subscription, editorSku]);

    const url = new URL(resource!.connectionString);
    url.username = "starter_runtime"; url.password = "synthetic-runtime";
    const runtime = new Pool({ connectionString: url.toString() });
    try {
      const now = () => asOf;
      const editor = sizedHostPorts(config, now, runtime);
      const context: Parameters<typeof editor.readCatalog>[1] = {
        subscriptionId: subscription, clientId: saved!.client_id, binding: "sized.v1", templateVersion: 1,
        cadenceDays: 28, compositionConstraint: null, nextCycleAt: saved!.next_cycle_at.toISOString(),
        paidCycleCount: 0, marker: null, lines: [], graduationLines: [],
      };
      const availability = async () => (await editor.readCatalog(runtime, context)).find(fact => fact.sku === editorSku)?.sellableNow;
      const before = config.purchase.stock.quantities[editorSku]!;
      expect(await availability()).toBe(before);
      await installRenewalStockProtectionPolicy(installer, { revision: "editor-21", renewalProtectionDays: 21 });
      expect(await availability()).toBe(before - 4);
      await expect(createPostgresStockAvailability(runtime, { sourceKey, now }).readPort.read({
        skus: [editorSku], horizonDays: 14, excludeOrderId: null,
      })).rejects.toThrow("native_stock_read_options_unsupported");
    } finally {
      await runtime.end();
    }
  } finally {
    await demonstration.close();
  }
});

it("operator.stockCount refuses absent, unmarked, and provider-owned fulfillment seams and allows only declared manual stock authority", async () => {
  const config = structuredClone(selectConfiguration()), principalId = randomUUID(), authSku = "OP-AUTH-COUNT";
  const url = new URL(resource!.connectionString); url.username = "starter_runtime"; url.password = "synthetic-runtime";
  const sourceKey = `starter-demo:${config.id}`;
  await installRenewalStockProtectionPolicy(db, config.inventory.renewalProtection);
  await installCheckoutRecoveryReminderSchedule(db, config.checkoutRecoveryReminders);
  await db.query(`WITH product AS (INSERT INTO public.catalog_products(slug,name) VALUES ('op-auth-count','Authority item') RETURNING id)
    INSERT INTO public.catalog_skus(product_id,sku,title) SELECT id,$1,$1 FROM product`, [authSku]);
  await db.query("INSERT INTO public.platform_human_principals(principal_id,email) VALUES ($1,'authority@example.test')", [principalId]);
  await db.query(`INSERT INTO public.platform_human_memberships(principal_id,role,membership_state,membership_provenance,membership_accepted_at)
    VALUES ($1,'admin','active','legacy',now())`, [principalId]);
  const session = await createPostgresSessionStore(db, false).issuer("operator").issue({ principalId, email: "authority@example.test", role: "admin" });
  const initialKey = `operator-stock:${principalId}:${randomUUID()}`;
  await db.query(`INSERT INTO public.fulfillment_stock_current(source_key,sku,total_quantity,for_sale_quantity,reserved_unavailable_quantity,
    inventory_class,last_synced_at,stale_after,sync_run_id,idempotency_key,operation_fingerprint)
    VALUES ($1,$2,10,10,0,'sellable',now(),now()+interval '1 day',$3,$4,repeat('a',64))`, [sourceKey, authSku, `operator:${principalId}`, initialKey]);
  const consumedId = randomUUID();
  await db.query(`WITH orders AS (INSERT INTO public.commerce_orders(client_id,currency_code,total_amount_minor)
      SELECT id,'XXX',0 FROM public.clients WHERE email='policy@example.invalid' RETURNING id)
    INSERT INTO public.fulfillment_inventory_reservations(id,purchase_order_id,operation_fingerprint,source_key,status)
    SELECT $1,id,repeat('a',64),$2,'committed' FROM orders`, [consumedId, sourceKey]);
  await db.query(`INSERT INTO public.fulfillment_inventory_reservation_lines(reservation_id,operation_fingerprint,sku,quantity) VALUES($1,repeat('a',64),$2,10)`, [consumedId, authSku]);
  await db.query("UPDATE public.fulfillment_inventory_reservations SET status='consumed',updated_at=now() WHERE id=$1", [consumedId]);
  const stockState = async () => (await db.query<{ qty: number; ceiling: number | null; count_key: string }>(
    `SELECT for_sale_quantity::int AS qty, sale_ceiling::int AS ceiling, idempotency_key AS count_key
       FROM public.fulfillment_stock_current WHERE source_key=$1 AND sku=$2`, [sourceKey, authSku])).rows[0]!;
  expect(await stockState()).toEqual({ qty: 10, ceiling: 0, count_key: initialKey });

  const starterRoot = fileURLToPath(new URL("../../examples/neutral-store/", import.meta.url));
  const scratchRoot = join(starterRoot, ".context");
  mkdirSync(scratchRoot, { recursive: true });
  const tempRoot = mkdtempSync(join(scratchRoot, "stock-authority-"));
  try {
    for (const dir of ["host", "shared", "owned", "installation"]) {
      cpSync(join(starterRoot, dir), join(tempRoot, dir), { recursive: true });
    }
    const adapterPath = join(tempRoot, "owned/fulfillment-adapter.ts");
    const runStockCount = () => {
      const program = `
        import { composeNativeBindings } from './host/native-composition.ts';
        import { createOriginPolicy } from './host/origin-policy.ts';
        const config = ${JSON.stringify(config)};
        const bindings = await composeNativeBindings(${JSON.stringify(url.toString())}, createOriginPolicy(config, 4319), config);
        try {
          const result = await bindings.actions['operator.stockCount'](
            { sku: ${JSON.stringify(authSku)}, quantity: 50, basis: { countKey: ${JSON.stringify(initialKey)}, movementId: ${JSON.stringify(consumedId)} } },
            { config, commandKey: ${JSON.stringify(randomUUID())}, actor: { operatorRef: ${JSON.stringify(principalId)}, customerRef: null, sessionToken: ${JSON.stringify(session.accessToken)} } },
          );
          console.log(JSON.stringify(result));
        } finally { await bindings.close(); }
      `;
      const run = spawnSync(process.execPath, ["--experimental-strip-types", "--input-type=module", "--eval", program],
        { cwd: tempRoot, encoding: "utf8" });
      expect(run.status, run.stderr).toBe(0);
      return JSON.parse(run.stdout.trim()) as Record<string, unknown>;
    };

    // (a) owned/fulfillment-adapter.ts absent
    rmSync(adapterPath);
    expect(runStockCount()).toMatchObject({
      ok: false,
      code: "operator_stock_count_authority_required",
      reason: "fulfillment_adapter_unavailable",
      path: "owned/fulfillment-adapter.ts",
      fix: expect.any(String),
      message: expect.stringMatching(/Observed:[\s\S]*Cause:[\s\S]*Fix:[\s\S]*Recheck:/u),
    });
    expect(await stockState()).toEqual({ qty: 10, ceiling: 0, count_key: initialKey });

    // (b) unmarked / customized upgraded owned/fulfillment-adapter.ts (no stockAuthority declaration)
    writeFileSync(adapterPath, `// Customized adopter fulfillment seam preserved across starter upgrade.\nexport function createOwnedFulfillmentRegistry() { return { mode: 'sandbox', registry: null }; }\n`);
    expect(runStockCount()).toMatchObject({
      ok: false,
      code: "operator_stock_count_authority_required",
      reason: "stock_owner_unmarked",
      path: "owned/fulfillment-adapter.ts",
      fix: expect.any(String),
      message: expect.stringMatching(/Observed:[\s\S]*Cause:[\s\S]*Fix:[\s\S]*Recheck:/u),
    });
    expect(await stockState()).toEqual({ qty: 10, ceiling: 0, count_key: initialKey });

    // (c) provider-owned stock source
    writeFileSync(adapterPath, `export function createOwnedFulfillmentRegistry() { return { mode: 'sandbox', registry: null, stockAuthority: 'provider' }; }\n`);
    expect(runStockCount()).toMatchObject({
      ok: false,
      code: "operator_stock_count_authority_required",
      reason: "provider_owned_stock",
      path: "owned/fulfillment-adapter.ts",
      fix: expect.any(String),
      message: expect.stringMatching(/Observed:[\s\S]*Cause:[\s\S]*Fix:[\s\S]*Recheck:/u),
    });
    expect(await stockState()).toEqual({ qty: 10, ceiling: 0, count_key: initialKey });

    // Upgraded store explicitly opts in to manual stock ownership -> reopens sales cleanly
    writeFileSync(adapterPath, `// Customized adopter fulfillment seam explicitly declaring manual stock ownership.\nexport function createOwnedFulfillmentRegistry() { return { mode: 'sandbox', registry: null, stockAuthority: 'manual' }; }\n`);
    expect(runStockCount()).toEqual({ ok: true, value: { sku: authSku, quantity: 50 } });
    expect(await stockState()).toMatchObject({ qty: 50, ceiling: 50 });
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

it("first checkout and manual zero count serialize per SKU in both write orders without overwriting a manual zero", async () => {
  const raceResource = await runPostgresContainer({ name: `stock-race-${process.pid}`, password: "synthetic-race" });
  if (!await waitForPostgresTcpReady(raceResource.connectionString)) throw new Error("race PostgreSQL unavailable");
  const raceDb = new Pool({ connectionString: raceResource.connectionString, options: qualifiedPostgresStartupOptions(installation) });
  const runtimeUrl = new URL(raceResource.connectionString);
  runtimeUrl.username = "starter_runtime";
  runtimeUrl.password = "synthetic-runtime";
  const config = structuredClone(selectConfiguration()), principalId = randomUUID();
  const [skuA, skuB, skuC] = config.offer.products.map(product => product.sku) as [string, string, string];
  config.purchase.stock.quantities[skuA] = 25;
  config.purchase.stock.quantities[skuB] = 25;
  config.purchase.stock.quantities[skuC] = 25;
  const sourceKey = `starter-demo:${config.id}`;
  let bindings: Awaited<ReturnType<typeof composeNativeBindings>> | undefined;
  try {
    await raceDb.query(`CREATE ROLE starter_runtime LOGIN NOINHERIT NOSUPERUSER NOBYPASSRLS PASSWORD 'synthetic-runtime';
      CREATE ROLE starter_restore LOGIN NOINHERIT NOSUPERUSER NOBYPASSRLS`);
    await createPostgresMigrationRunner({ connectionString: raceResource.connectionString }, { installation, poolFactory: () => raceDb }).apply();
    await raceDb.query("COMMENT ON DATABASE postgres IS 'openlup-neutral-store-demo-v1'");
    const installer = await raceDb.connect();
    const demonstration = {
      connection: installer, installRole: "postgres", runtimeRole: "starter_runtime",
      close: async () => installer.release(),
    };
    try {
      await applyDemoSeed(config, demonstration);
    } finally {
      await demonstration.close();
    }
    await installRenewalStockProtectionPolicy(raceDb, config.inventory.renewalProtection);
    await installCheckoutRecoveryReminderSchedule(raceDb, config.checkoutRecoveryReminders);
    await raceDb.query("INSERT INTO public.platform_human_principals(principal_id,email) VALUES ($1,'race-op@example.test')", [principalId]);
    await raceDb.query(`INSERT INTO public.platform_human_memberships(principal_id,role,membership_state,membership_provenance,membership_accepted_at)
      VALUES ($1,'admin','active','legacy',now())`, [principalId]);
    const session = await createPostgresSessionStore(raceDb, false).issuer("operator").issue({ principalId, email: "race-op@example.test", role: "admin" });
    bindings = await composeNativeBindings(runtimeUrl.toString(), createOriginPolicy(config, 4319), config);
    const clearStock = async (targetSku: string) => {
      await raceDb.query("DELETE FROM public.fulfillment_stock_current WHERE source_key=$1 AND sku=$2", [sourceKey, targetSku]);
      await raceDb.query("DELETE FROM public.fulfillment_stock_operations WHERE source_key=$1 AND sku=$2", [sourceKey, targetSku]);
    };
    const readStock = async (targetSku: string) => (await raceDb.query<{ qty: number; ceiling: number | null; count_key: string }>(
      `SELECT for_sale_quantity::int AS qty, sale_ceiling::int AS ceiling, idempotency_key AS count_key
         FROM public.fulfillment_stock_current WHERE source_key=$1 AND sku=$2`, [sourceKey, targetSku])).rows[0];
    const blockedPid = async (holderPid: number) => {
      const observer = await raceDb.connect();
      try {
        let pid: number | undefined;
        await expect.poll(async () => {
          const { rows } = await observer.query<{ pid: number }>(
            "SELECT pid FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid)) ORDER BY pid LIMIT 1", [holderPid]);
          pid = rows[0]?.pid;
          return pid ?? null;
        }, { timeout: 10_000 }).not.toBeNull();
        return pid!;
      } finally { observer.release(); }
    };
    const waitRaceLock = async (holderPid: number, waiter: Promise<unknown>) => {
      const observer = await raceDb.connect();
      try {
        await Promise.race([
          expect.poll(async () => (await observer.query(
            "SELECT count(*)::int AS n FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))", [holderPid])).rows[0].n,
          { timeout: 10_000 }).toBeGreaterThanOrEqual(1),
          waiter.then(result => { throw new Error(`Waiter settled before blocking on pid ${holderPid}: ${JSON.stringify(result)}`); }),
        ]);
      } finally { observer.release(); }
    };
    const prepareCheckout = async (targetSku: string) => {
      const cart = { schemaVersion: 1, configuration: config.id, mode: "one_time", cadenceDays: null, lines: [{ sku: targetSku, quantity: config.offer.minUnits }] };
      const input = {
        cart,
        locale: config.market.defaultLocale,
        configuration: config.id,
        country: config.market.country,
        email: `race-${randomUUID()}@example.test`,
        termsRevision: config.legal.revision,
        termsAccepted: true,
        firstName: "Race",
        lastName: "Buyer",
        phone: "00000",
        line1: "1 Example Lane",
        city: "Example",
        postalCode: "00000",
      };
      const validated = await bindings!.actions["offer.validate"]!(input, { config, commandKey: randomUUID(), actor: { customerRef: null, operatorRef: null } });
      if (!validated.ok) throw new Error(`offer.validate failed: ${validated.code}`);
      const quote = validated.value as { expectedTotal?: unknown; quoteAcceptance?: string };
      return {
        ...input,
        expectedTotal: quote.expectedTotal,
        ...(quote.quoteAcceptance ? { quoteAcceptance: quote.quoteAcceptance } : {}),
      };
    };
    const opActor = { operatorRef: principalId, customerRef: null, sessionToken: session.accessToken };
    const buyerActor = { customerRef: null, operatorRef: null, requesterKey: "a".repeat(64) };

    // Write order 1: Manual 0 acquires starter-stock:<sku> first while first checkout races it (sale_ceiling IS NULL).
    await clearStock(skuA);
    const checkoutPayloadA = await prepareCheckout(skuA);
    const gateA = await raceDb.connect();
    try {
      await gateA.query("BEGIN");
      await gateA.query("LOCK TABLE public.fulfillment_stock_operations IN SHARE MODE");
      const gatePid = await postgresBackendPid(gateA);
      const manualZero = bindings.actions["operator.stockCount"]!({ sku: skuA, quantity: 0 }, { config, commandKey: randomUUID(), actor: opActor });
      const opPid = await blockedPid(gatePid);
      const racingCheckout = bindings.actions["checkout.create"]!(checkoutPayloadA, { config, commandKey: randomUUID(), actor: buyerActor });
      await waitRaceLock(opPid, racingCheckout);
      await gateA.query("COMMIT");
      expect(await manualZero).toEqual({ ok: true, value: { sku: skuA, quantity: 0 } });
      expect(await racingCheckout).toMatchObject({ ok: false, code: "starter_purchase_unavailable" });
    } finally {
      await gateA.query("ROLLBACK").catch(() => {});
      gateA.release();
    }
    expect(await readStock(skuA)).toMatchObject({ qty: 0, ceiling: null, count_key: expect.stringMatching(/^operator-stock:/u) });
    expect((await raceDb.query("SELECT o.status FROM public.commerce_orders o JOIN public.clients c ON c.id=o.client_id WHERE c.email=$1",
      [checkoutPayloadA.email])).rows).toEqual([{ status: "cancelled" }]);

    // Write order 2a: First checkout starts first and races manual 0 carrying basis { countKey: null, movementId: null }.
    await clearStock(skuB);
    const checkoutPayloadB = await prepareCheckout(skuB);
    const gateB = await raceDb.connect();
    try {
      await gateB.query("BEGIN");
      await gateB.query("LOCK TABLE public.fulfillment_stock_operations IN SHARE MODE");
      const gatePid = await postgresBackendPid(gateB);
      const firstCheckout = bindings.actions["checkout.create"]!(checkoutPayloadB, { config, commandKey: randomUUID(), actor: buyerActor });
      const checkoutPid = await blockedPid(gatePid);
      const racingManual = bindings.actions["operator.stockCount"]!({ sku: skuB, quantity: 0, basis: { countKey: null, movementId: null } },
        { config, commandKey: randomUUID(), actor: opActor });
      await waitRaceLock(checkoutPid, racingManual);
      await gateB.query("COMMIT");
      expect(await firstCheckout).toMatchObject({ ok: true });
      expect(await racingManual).toEqual({ ok: false, code: "operator_stock_count_outdated" });
    } finally {
      await gateB.query("ROLLBACK").catch(() => {});
      gateB.release();
    }
    expect(await readStock(skuB)).toEqual({ qty: 25, ceiling: null, count_key: `starter-stock:${skuB}` });

    // Write order 2b: First checkout starts first while unconditional manual 0 races it; manual 0 commits strictly after seed and is never overwritten.
    await clearStock(skuC);
    const checkoutPayloadC = await prepareCheckout(skuC);
    const gateC = await raceDb.connect();
    try {
      await gateC.query("BEGIN");
      await gateC.query("LOCK TABLE public.fulfillment_stock_operations IN SHARE MODE");
      const gatePid = await postgresBackendPid(gateC);
      const firstCheckout = bindings.actions["checkout.create"]!(checkoutPayloadC, { config, commandKey: randomUUID(), actor: buyerActor });
      const checkoutPid = await blockedPid(gatePid);
      const racingManual = bindings.actions["operator.stockCount"]!({ sku: skuC, quantity: 0 }, { config, commandKey: randomUUID(), actor: opActor });
      await waitRaceLock(checkoutPid, racingManual);
      await gateC.query("COMMIT");
      await firstCheckout;
      expect(await racingManual).toEqual({ ok: true, value: { sku: skuC, quantity: 0 } });
    } finally {
      await gateC.query("ROLLBACK").catch(() => {});
      gateC.release();
    }
    expect(await readStock(skuC)).toMatchObject({ qty: 0, ceiling: null, count_key: expect.stringMatching(/^operator-stock:/u) });
  } finally {
    await bindings?.close();
    await closePostgres(raceResource, raceDb);
  }
}, postgresSetupTimeoutMs);
