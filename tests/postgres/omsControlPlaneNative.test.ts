import { reconcileSupportAssignments } from '../../examples/neutral-store/host/support-assignments.ts';
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { Pool } from "pg";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { OrderDetailDrawer } from "../../examples/neutral-store/client/admin/OrderDetailDrawer.ts";
import * as review from "../../examples/neutral-store/host/dispatch-review.ts";
import {
  createPostgresCommerceOmsControlPlane,
  createPostgresCommerceOmsPort,
} from "@openlup/platform/commerce/server/postgres";
import { createPostgresFulfillmentShipmentCommandPort } from "@openlup/platform/fulfillment/native";
import { OMS_CSV_EXPORT_MAX_ROWS } from "@openlup/platform/commerce/server";
import { composeAdminPortalActions } from "../../examples/neutral-store/host/admin-composition.ts";
import { exceptionsResult, customerDetailResult, omsGetOrderDetailResult } from "../../examples/neutral-store/shared/operator-operation-schemas.ts";
import { createCapturedTransactionalDelivery, createPostgresTransactionalDeliveryStore, createTransactionalDelivery } from "@openlup/platform/communications";
import { careTransaction } from "../../examples/neutral-store/host/account-renewal.ts";
import { activateNativePurchaseGroups, createPostgresLifecycleMessages, createPostgresSubscriptionCommands } from "@openlup/platform/subscriptions";
import { destinationContext, snapshot, testServicePin } from "./destinationDocumentFixture.js";
import { paidGroupOrder } from "./checkoutGroupFixture.js";
import { createSessions } from "../../examples/neutral-store/host/sessions.ts";
import { configurations } from "../../examples/neutral-store/owned/store.config.ts";
import { createPostgresMigrationRunner } from "../../server/adapters/postgres/migrationRunner.js";
import { qualifiedPostgresStartupOptions, type QualifiedPostgresInstallation } from "../../server/adapters/postgres/qualifiedInstall.js";
import { selectPlatformMigrationManifest } from "../../scripts/platform-migration-manifest.js";
import { closePostgres, dockerAvailable, postgresSetupTimeoutMs, postgresTeardownTimeoutMs,
  runPostgresContainer, waitForPostgresTcpReady, type PostgresContainer } from "../helpers/postgresContainer.js";

const selection: QualifiedPostgresInstallation = { generation: "qualified-v2", roleMode: "installer-managed",
  migrationLogin: "oms_owner", bootstrapLogin: "postgres", runtimeLogin: "oms_runtime", restoreLogin: "oms_restore" };
const selected = selectPlatformMigrationManifest(JSON.parse(readFileSync("config/platform-migration-manifest.json", "utf8")),
  "qualified-v2", { migrationIsBootstrap: false, hasRestore: true });
const units = [selected.baseline, ...selected.forward];
let container: PostgresContainer | undefined;
const pools: Pool[] = [];
let owner: Pool, runtime: Pool, runtimeUrl: string;
let port: ReturnType<typeof createPostgresCommerceOmsControlPlane>;
const visible: string[] = [], hidden: string[] = [];
const markers: Record<string, string>[] = [
  { supersededByStableJourneyKey: "synthetic-successor" },
  { checkoutAbandoned: "checkout_journey_consumed" },
];
type Fact = "none" | "created" | "settled" | "captured" | "indeterminate" | "refused";

beforeAll(async () => {
  if (!await dockerAvailable()) throw new Error("Native OMS proof requires Docker PostgreSQL");
  container = await runPostgresContainer({ name: `m19-g12p-${process.pid}`, password: "synthetic-oms" });
  if (!await waitForPostgresTcpReady(container.connectionString)) throw new Error("Native OMS PostgreSQL unavailable");
  const pool = (connectionString: string) => { const result = new Pool({ connectionString }); pools.push(result); return result; };
  const bootstrap = pool(container.connectionString);
  await bootstrap.query(`CREATE ROLE oms_owner LOGIN INHERIT SUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD 'synthetic-oms';
    ALTER DATABASE postgres OWNER TO oms_owner;
    CREATE ROLE oms_runtime LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD 'synthetic-oms';
    CREATE ROLE oms_restore LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD 'synthetic-oms'`);
  const url = (login: string, startup = false) => {
    const value = new URL(container!.connectionString); value.username = login;
    if (startup) value.searchParams.set("options", qualifiedPostgresStartupOptions(selection));
    return value.toString();
  };
  owner = pool(url(selection.migrationLogin, true));
  const runner = createPostgresMigrationRunner({ connectionString: url(selection.migrationLogin) }, { installation: selection, poolFactory: () => owner });
  expect((await runner.apply()).applied).toEqual(units.map(unit => unit.file));
  expect((await owner.query("SELECT catalog_path,sha256,position FROM public.platform_schema_migrations ORDER BY position")).rows)
    .toEqual(units.map((unit, position) => ({ catalog_path: unit.file, sha256: unit.sha256, position })));
  expect((await runner.apply()).applied).toEqual([]);
  runtimeUrl = url(selection.runtimeLogin);
  runtime = pool(runtimeUrl);
  expect((await runtime.query(`SELECT current_user,session_user,rolsuper,rolbypassrls FROM pg_roles WHERE rolname=current_user`)).rows)
    .toEqual([{ current_user: selection.runtimeLogin, session_user: selection.runtimeLogin, rolsuper: false, rolbypassrls: false }]);
  for (const table of ["commerce_settlement_intents", "payment_truth_events"]) {
    expect((await runtime.query("SELECT has_table_privilege(current_user,$1,'SELECT') AS readable", [`public.${table}`])).rows)
      .toEqual([{ readable: true }]);
  }
  expect((await owner.query("SELECT to_regclass('public.commerce_payments') AS relation")).rows).toEqual([{ relation: null }]);
  // Column-level read through the actual restricted login; no fixture grants.
  await runtime.query("SELECT renewal_operation_id FROM public.commerce_orders LIMIT 0");
  port = createPostgresCommerceOmsControlPlane(runtime);
  for (const marker of markers) {
    for (const fact of ["none", "created", "settled", "captured", "indeterminate", "refused"] as const) {
      const id = await order(marker);
      if (fact !== "none") await moneyFact(id, fact);
      (["settled", "captured", "indeterminate"].includes(fact) ? visible : hidden).push(id);
    }
  }
  for (const marker of markers) visible.push(await order(marker, "cancelled", await preparedRenewal()));
  // Missing and non-matching marker metadata must not become SQL-NULL exclusions.
  visible.push(await order({}), await order({ checkoutAbandoned: "other" }));
  visible.push(await order(markers[0], "pending_payment"), await order(markers[1], "pending_payment"));
}, postgresSetupTimeoutMs);

afterAll(() => closePostgres(container, pools), postgresTeardownTimeoutMs);

async function order(metadata: Record<string, string>, status = "cancelled", renewal: string | null = null): Promise<string> {
  const id = randomUUID();
  const db = await owner.connect();
  try {
    await db.query("BEGIN");
    await db.query(`INSERT INTO public.commerce_orders(id,status,currency_code,total_amount_minor,metadata,renewal_operation_id,renewal_operation_fingerprint)
      VALUES($1,$2,'XTS',1000,$3::jsonb,$4,$5)`, [id, status, JSON.stringify(metadata), renewal, renewal ? "b".repeat(64) : null]);
    await db.query(`INSERT INTO public.commerce_order_items(order_id,line_ordinal,quantity,unit_amount_minor,line_amount_minor)
      VALUES($1,1,1,1000,1000)`, [id]);
    await db.query("COMMIT");
  } catch (error) { await db.query("ROLLBACK"); throw error; } finally { db.release(); }
  return id;
}

async function preparedRenewal(): Promise<string> {
  const client = randomUUID(), subscription = randomUUID(), operation = randomUUID();
  await owner.query("INSERT INTO public.clients(id,email) VALUES($1,$2)", [client, `${client}@example.invalid`]);
  await owner.query("INSERT INTO public.subscriptions(id,client_id,cadence_days,next_cycle_at) VALUES($1,$2,28,'2026-12-01')", [subscription, client]);
  await owner.query(`INSERT INTO public.subscription_renewal_operations(id,subscription_id,scheduled_at,cycle_number,
    identity_key,operation_fingerprint,cycle_snapshot,state,claim_token,claimed_by,claimed_at,lease_expires_at,attempt_prepared_at)
    VALUES($1,$2,'2026-12-01',1,$3,$4,'{}','attempt_prepared',$5,'synthetic-oms',now(),now()+interval '1 hour',now())`,
  [operation, subscription, `subscription:${subscription}:cycle:2026-12-01T00:00:00.000Z`, "b".repeat(64), randomUUID()]);
  return operation;
}

async function moneyFact(orderId: string, fact: Exclude<Fact, "none">): Promise<void> {
  const intent = randomUUID();
  await owner.query(`INSERT INTO public.commerce_settlement_intents(id,order_id,channel_key,status,amount_minor,currency_code,open_idempotency_key,settled_at)
    VALUES($1,$2,'synthetic-oms',$3,1000,'XTS',$4,CASE WHEN $3='settled' THEN now() ELSE NULL END)`,
  [intent, orderId, fact === "settled" ? "settled" : "created", `synthetic-oms:${intent}`]);
  if (fact === "settled" || fact === "created") return;
  await owner.query(`INSERT INTO public.payment_truth_events(source_event_id,event_fingerprint,ingest_idempotency_key,
    settlement_intent_id,outcome,amount_minor,currency_code,failure_class,source_evidence,occurred_at)
    VALUES($1,$2,$1,$3,$4,1000,'XTS',$5,'{}',now())`,
  [randomUUID(), "a".repeat(64), intent, fact, fact === "refused" ? "authorization_refused" : null]);
}

it("keeps native settled or possibly captured money visible for both markers with exact list/count and repeat reads", async () => {
  const request = { view: "control_plane_v1" as const, page: 1, pageSize: 50 };
  const result = await port.listOrders(request);
  expect(result.orders.map(row => row.orderId).sort()).toEqual([...visible].sort());
  expect(result.totalCount).toBe(visible.length);
  expect(result.totalCount).toBe(result.orders.length);
  expect(await port.listOrders(request)).toEqual(result);
  const rich = await createPostgresCommerceOmsPort(runtime).listOrders({ page: 1, pageSize: 50, sort: "created_desc" });
  expect(rich.orders.map(row => row.orderId)).toEqual(result.orders.map(row => row.orderId));
  expect(rich.totalCount).toBe(result.totalCount);
  const cancelled = await port.listOrders({ ...request, status: "cancelled" });
  expect(cancelled.totalCount).toBe(visible.length - 2);
  expect(cancelled.totalCount).toBe(cancelled.orders.length);
  const pages: string[] = [];
  for (let page = 1; page <= Math.ceil(visible.length / 3); page++) {
    const chunk = await port.listOrders({ ...request, page, pageSize: 3 });
    expect(chunk.totalCount).toBe(visible.length);
    pages.push(...chunk.orders.map(row => row.orderId));
  }
  expect(pages).toEqual(result.orders.map(row => row.orderId));
});

it("reads reduced native detail by id including a hidden marker and returns null for a missing order", async () => {
  const result = await port.getOrderDetail({ view: "control_plane_v1", orderId: hidden[0] });
  expect(result).toMatchObject({ contractVersion: "commerce.oms_control_plane.v1",
    order: { orderId: hidden[0], status: "cancelled", money: { amountMinor: 1000, currency: "XTS" }, activeHoldCount: 0 },
    holds: [], operations: [] });
  expect(await port.getOrderDetail({ view: "control_plane_v1", orderId: randomUUID() })).toBeNull();
});

it("executes sessions RPCs, customer payment methods RPC, OMS port notes/destination RPCs, redaction, and alignment execute privilege under oms_runtime NOBYPASSRLS", async () => {
  const clientId = randomUUID();
  const principalId = randomUUID();
  const operatorId = randomUUID();
  const orderId = randomUUID();
  const otherOrderId = randomUUID();
  const paymentMethodId = randomUUID();
  const destinationId = randomUUID();
  const sessionId1 = `sess-1-${randomUUID()}`;
  const sessionId2 = `sess-2-${randomUUID()}`;
  const nowIso = "2026-12-10T12:00:00.000Z";
  const futureIso = "2026-12-10T13:00:00.000Z";

  await owner.query("INSERT INTO public.clients(id, email) VALUES($1, $2)", [clientId, `${clientId}@example.invalid`]);
  await owner.query("INSERT INTO public.commerce_operators(id, label) VALUES($1, $2)", [operatorId, "synthetic-operator"]);
  const db = await owner.connect();
  try {
    await db.query("BEGIN");
    await db.query(
      `INSERT INTO public.commerce_orders(id, client_id, status, currency_code, total_amount_minor, metadata)
       VALUES ($1, $2, 'paid', 'XTS', 2400, '{"orderNumber":"OL-9001"}'::jsonb),
              ($3, $2, 'paid', 'XTS', 1200, '{"orderNumber":"OL-9002"}'::jsonb)`,
      [orderId, clientId, otherOrderId],
    );
    await db.query(
      `INSERT INTO public.commerce_order_items(order_id, line_ordinal, quantity, unit_amount_minor, line_amount_minor)
       VALUES ($1, 1, 1, 2400, 2400), ($2, 1, 1, 1200, 1200)`,
      [orderId, otherOrderId],
    );
    await db.query("COMMIT");
  } catch (error) { await db.query("ROLLBACK"); throw error; } finally { db.release(); }
  await owner.query(
    `INSERT INTO public.commerce_settlement_intents(id, order_id, channel_key, status, amount_minor, currency_code, open_idempotency_key, settled_at)
     VALUES ($1, $2, 'synthetic-oms', 'settled', 2400, 'XTS', $3, now()),
            ($4, $5, 'synthetic-oms', 'settled', 1200, 'XTS', $6, now())`,
    [randomUUID(), orderId, `s:${orderId}`, randomUUID(), otherOrderId, `s:${otherOrderId}`],
  );
  await owner.query(
    `INSERT INTO public.commerce_destinations(id, client_id, address, purchase_order_id, registration_key, registration_fingerprint)
     VALUES ($1, $2, '{"line1":"Main 1","city":"Example City","postalCode":"00-001","country":"ZZ"}'::jsonb, $3, $4, $5)`,
    [destinationId, clientId, orderId, `reg:${orderId}`, "c".repeat(64)],
  );
  await owner.query(
    `INSERT INTO public.payment_method_refs(id, client_id, provider_kind, method_kind, provider_method_ref, status, active, metadata)
     VALUES ($1, $2, 'sandbox', 'card', $3, 'active', true, '{"brand":"visa","last4":"4242"}'::jsonb)`,
    [paymentMethodId, clientId, `pm_${paymentMethodId}`],
  );

  // 1. Direct runtime table access to platform_sessions / commerce_order_notes is blocked; SECURITY DEFINER RPCs work.
  await expect(runtime.query("SELECT * FROM public.platform_sessions LIMIT 1")).rejects.toThrow();
  await expect(runtime.query("SELECT * FROM public.commerce_order_notes LIMIT 1")).rejects.toThrow();

  await runtime.query(
    `SELECT public.platform_session_issue($1::text, 'customer', $2::text, NULL, 'otp_6d', 'csrf-token-00000001', $3::timestamptz, $4::timestamptz)`,
    [sessionId1, principalId, futureIso, nowIso],
  );
  await runtime.query(
    `SELECT public.platform_session_issue($1::text, 'customer', $2::text, NULL, 'otp_6d', 'csrf-token-00000002', $3::timestamptz, $4::timestamptz)`,
    [sessionId2, principalId, futureIso, nowIso],
  );
  const readSess1 = (await runtime.query(
    `SELECT public.platform_session_read($1::text, $2::timestamptz) AS session`,
    [sessionId1, nowIso],
  )).rows[0]?.session as Record<string, unknown>;
  expect(readSess1).toMatchObject({ session_id: sessionId1, principal_id: principalId, actor_kind: "customer" });

  await runtime.query(`SELECT public.platform_session_revoke($1::text, $2::timestamptz)`, [sessionId1, nowIso]);
  expect((await runtime.query(`SELECT public.platform_session_read($1::text, $2::timestamptz) AS session`, [sessionId1, nowIso])).rows[0]?.session).toBeNull();

  // 2. Customer payment methods list via RPC
  const methods = (await runtime.query(`SELECT public.customer_payment_method_refs_list($1::uuid) AS methods`, [clientId])).rows[0]?.methods as Array<Record<string, unknown>>;
  expect(methods).toHaveLength(1);
  expect(methods[0]?.id).toBe(paymentMethodId);

  // 3. OMS port under oms_runtime: listOrders, getOrderDetail (destination + notes), addNote (null actor + operator actor + replay + conflict + missing order)
  const oms = createPostgresCommerceOmsPort(runtime);
  const omsList = await oms.listOrders({ page: 1, pageSize: 25, search: "OL-9001", sort: "created_desc" });
  expect(omsList.orders.some(o => o.orderId === orderId)).toBe(true);

  await expect(oms.addNote({
    idempotencyKey: `note-missing-${randomUUID()}`,
    orderId: randomUUID(),
    actorUserId: "",
    note: "Missing order note",
  })).rejects.toMatchObject({ name: "CommerceOmsConflictError", details: { code: "order_not_found" } });

  const nullAuthorKey = `note-null-${randomUUID()}`;
  const noteNullAuthor = await oms.addNote({
    idempotencyKey: nullAuthorKey,
    orderId,
    actorUserId: "",
    note: "Customer note without commerce_operators row",
    metadata: { visibility: "internal" },
  });
  expect(noteNullAuthor.replayed).toBe(false);
  expect(noteNullAuthor.operation.actorUserId).toBeNull();

  const noteReplay = await oms.addNote({
    idempotencyKey: nullAuthorKey,
    orderId,
    actorUserId: "",
    note: "Customer note without commerce_operators row",
    metadata: { visibility: "internal" },
  });
  expect(noteReplay.replayed).toBe(true);

  await expect(oms.addNote({
    idempotencyKey: nullAuthorKey,
    orderId: otherOrderId,
    actorUserId: "",
    note: "Cross-order key collision",
  })).rejects.toMatchObject({ details: { code: "23505" } });

  const noteWithOperator = await oms.addNote({
    idempotencyKey: `note-op-${randomUUID()}`,
    orderId,
    actorUserId: operatorId,
    note: "Operator note",
    metadata: { visibility: "customer" },
  });
  expect(noteWithOperator.operation.actorUserId).toBe(operatorId);

  const detail = await oms.getOrderDetail({ orderId });
  expect(detail?.order.shippingAddress).toMatchObject({ id: destinationId, city: "Example City", country: "ZZ" });
  expect(detail?.order.operations.some(op => op.type === "support_note" && op.payload.note === "Operator note")).toBe(true);

  expect(detail?.order.operations.map(op => op.payload.visibility).sort()).toEqual(["customer", "internal"]);
  expect((await port.getOrderDetail({ view: "control_plane_v1", orderId }))?.operations).toEqual([]);

  // 4. Privacy redaction + principal session revocation via RPCs under runtime
  const redactedCount = (await runtime.query(`SELECT public.commerce_order_notes_redact_for_client($1::uuid) AS redacted`, [clientId])).rows[0]?.redacted;
  expect(redactedCount).toBe(2);
  const redacted = await oms.getOrderDetail({ orderId });
  expect(redacted?.order.operations.map(op => op.payload.note)).toEqual(["[redacted]", "[redacted]"]);
  expect(JSON.stringify(redacted)).not.toContain("Operator note");
  await runtime.query(`SELECT public.platform_session_revoke_by_principal($1::text, $2::timestamptz)`, [principalId, nowIso]);
  expect((await runtime.query(`SELECT public.platform_session_read($1::text, $2::timestamptz) AS session`, [sessionId2, nowIso])).rows[0]?.session).toBeNull();

  // 5. Delivery alignment replacement confirmation RPC privilege under oms_runtime
  const priv = (await runtime.query(
    `SELECT has_function_privilege(current_user, 'public.subscription_delivery_alignment_confirm_replacement(uuid,text)', 'EXECUTE') AS allowed`,
  )).rows[0];
  expect(priv?.allowed).toBe(true);
});

function adminActions(operatorRef = randomUUID(), authorized = true) {
  const actions = composeAdminPortalActions({ pool: runtime, sessions: createSessions(false), authorizeOperator: async () => authorized });
  const actor = { operatorRef, customerRef: null };
  return (key: keyof typeof actions, input: Record<string, unknown>, commandKey = randomUUID()) =>
    actions[key]!(input, { actor, commandKey, config: configurations.supplements! });
}

async function reviewSubscription(act: ReturnType<typeof adminActions>, customerId: string, subscriptionId: string) {
  const result = await act("operator.customerDetail", { customerId });
  if (!result.ok) throw new Error(result.code);
  const row = customerDetailResult.parse(result.value).subscriptions.find(item => item.subscriptionId === subscriptionId)!;
  return { subscriptionId, revision: row.revision, reason: "Customer requested a schedule change" };
}

async function checkNoticeDelivery(events: string[]) {
  const store = createPostgresTransactionalDeliveryStore({ connectionString: runtimeUrl }), sent: string[] = [];
  try {
    const delivery = createTransactionalDelivery({ store, delivery: createCapturedTransactionalDelivery({ outcome(command) {
      sent.push(command.idempotencyKey); return { state: "accepted" };
    } }) });
    const notices = createPostgresLifecycleMessages({ delivery: { send: delivery.send, readReceipt: store.readReceipt },
      async withSession(work) { const db = await runtime.connect(); try { return await work(db); } finally { db.release(); } },
      async bind(notice) { return { recipientReference: `client:${notice.clientId}`, templateReference: notice.templateSlug }; } });
    await notices.run(100); await notices.run(100);
    for (const event of events) expect(sent.filter(id => id === `subscription-notice:event:${event}`)).toHaveLength(1);
  } finally { await store.close(); }
}

it("refuses resume when the recorded card expires while the operator waits for the subscription lock", async () => {
  const customerId = randomUUID(), subscriptionId = randomUUID(), act = adminActions();
  await owner.query("INSERT INTO public.clients(id,email) VALUES($1,$2)", [customerId, `${customerId}@example.invalid`]);
  await owner.query("INSERT INTO public.subscriptions(id,client_id,cadence_days,next_cycle_at) VALUES($1,$2,28,now()+interval '10 days')",
    [subscriptionId, customerId]);
  await owner.query(`INSERT INTO public.payment_method_refs(client_id,subscription_id,provider_kind,method_kind,provider_method_ref,status,active)
    VALUES($1,$2,'simulator','card','resume-card','active',true)`, [customerId, subscriptionId]);
  const review = () => reviewSubscription(act, customerId, subscriptionId);
  expect(await act("operator.subscriptionPause", await review())).toMatchObject({ ok: true });
  const paused = await review();
  const holder = await owner.connect();
  try {
    await holder.query("BEGIN");
    const { rows: [lock] } = await holder.query("SELECT pg_backend_pid() AS pid FROM public.subscriptions WHERE id=$1 FOR UPDATE", [subscriptionId]);
    const resume = act("operator.subscriptionResume", paused);
    try {
      await expect.poll(async () => (await owner.query(`SELECT EXISTS (
        SELECT 1 FROM pg_stat_activity WHERE $1::integer=ANY(pg_blocking_pids(pid)) AND query LIKE '%FOR UPDATE%'
      ) AS blocked`, [lock.pid])).rows[0].blocked, { timeout: 5000 }).toBe(true);
      // Put expiry between BEGIN and lock acquisition without relying on a fixed sleep.
      await owner.query("UPDATE public.payment_method_refs SET expires_at=clock_timestamp() WHERE subscription_id=$1", [subscriptionId]);
    } finally {
      await holder.query("ROLLBACK");
      await Promise.allSettled([resume]);
    }
    expect(await resume).toMatchObject({ code: "subscription_command_payment_blocked" });
    expect(await review()).toEqual(paused);
  } finally { holder.release(); }
}, 30_000);

it("serializes operator and buyer decisions, preserves payment locks and replays one attributable change", async () => {
  const customerId = randomUUID(), subscriptionId = randomUUID(), actorId = randomUUID(), key = randomUUID();
  await owner.query("INSERT INTO public.clients(id,email) VALUES($1,$2)", [customerId, `${customerId}@example.invalid`]);
  await owner.query("INSERT INTO public.subscriptions(id,client_id,cadence_days,next_cycle_at) VALUES($1,$2,28,now()+interval '10 days')",
    [subscriptionId, customerId]);
  const act = adminActions(actorId);
  const review = () => reviewSubscription(act, customerId, subscriptionId);
  const initial = await review();
  expect(await adminActions(actorId, false)("operator.subscriptionPause", initial, key)).toMatchObject({ code: "operator_required" });
  expect(await act("operator.subscriptionPause", { subscriptionId, reason: initial.reason })).toMatchObject({ code: "starter_input_invalid" });
  expect(await act("operator.subscriptionCancel", initial)).toMatchObject({ code: "starter_input_invalid" });
  expect(await act("operator.subscriptionCancel", { ...initial, confirmed: true, reason: " " })).toMatchObject({ code: "starter_input_invalid" });
  expect(await act("operator.subscriptionPause", { ...initial, pauseDays: 11 })).toMatchObject({ code: "starter_pause_preset_not_admitted" });
  expect(await act("operator.subscriptionPause", initial, key)).toMatchObject({ ok: true, value: { status: "paused" } });
  expect(await act("operator.subscriptionPause", { ...initial, reason: "New intent" }, key))
    .toMatchObject({ code: "subscription_command_idempotency_conflict" });
  expect(await act("operator.subscriptionCancel", { ...initial, confirmed: true })).toMatchObject({ code: "starter_subscription_stale" });
  const paused = await review();
  expect(await act("operator.subscriptionResume", paused)).toMatchObject({ code: "subscription_command_payment_blocked" });
  await owner.query("INSERT INTO public.subscription_method_states(subscription_id,health_state) VALUES($1,'healthy')", [subscriptionId]);
  expect(await act("operator.subscriptionResume", paused)).toMatchObject({ ok: true, value: { status: "active" } });
  expect(await act("operator.subscriptionPause", initial, key)).toMatchObject({ ok: true, replayed: true, value: { status: "paused" } });
  const resumed = await review();
  const after = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString();
  expect(await act("operator.subscriptionNextDate", { ...resumed, nextCycleAt: after(6) }))
    .toMatchObject({ code: "subscription_delivery_alignment_monotonic_violation" });
  const nextCycleAt = after(20);
  expect(await act("operator.subscriptionNextDate", { ...resumed, nextCycleAt })).toMatchObject({ ok: true, value: { updated: true } });
  const shifted = await review();
  expect(await act("operator.subscriptionNextDate", { ...shifted, nextCycleAt })).toMatchObject({ ok: true, value: { updated: false } });
  const events = (await owner.query(`SELECT e.id,e.payload->>'reason' AS reason,e.payload#>>'{payload,actorKind}' AS kind,r.actor_id
    FROM public.subscription_events e JOIN public.subscription_command_receipts r ON r.result->>'eventId'=e.id::text
    WHERE e.subscription_id=$1`, [subscriptionId])).rows;
  expect(events).toHaveLength(3);
  for (const event of events) expect(event).toMatchObject({ actor_id: actorId, reason: initial.reason, kind: "operator" });
  await checkNoticeDelivery(events.map(event => event.id));
  // Even a principal who holds both roles can reuse the raw wire key independently.
  const buyer = createPostgresSubscriptionCommands({ withTransaction: careTransaction(runtime), async futureTerms() { throw new Error(); } });
  const [operator, customer] = await Promise.all([
    act("operator.subscriptionPause", shifted),
    buyer.apply({ actor: { kind: "customer", actorId, clientId: customerId }, subscriptionId, idempotencyKey: key,
      now: new Date().toISOString(), action: "pause", pausePreset: "indefinite", reason: null, survey: null, saveOffer: null }),
  ]);
  if (operator.ok) expect(customer).toMatchObject({ outcome: "refused", reason: "subscription_lifecycle_invalid_transition" });
  else {
    expect(operator.code).toBe("starter_subscription_stale");
    expect(customer).toMatchObject({ outcome: "applied" });
  }
  expect((await owner.query("SELECT * FROM public.subscription_pause_windows WHERE subscription_id=$1 AND resumed_at IS NULL", [subscriptionId])).rows).toHaveLength(1);
  const locked = await review();
  await owner.query("INSERT INTO public.subscription_cycles(subscription_id,scheduled_at,status) VALUES($1,$2,'paid')", [subscriptionId, nextCycleAt]);
  expect(await act("operator.subscriptionCancel", { ...locked, confirmed: true })).toMatchObject({ code: "subscription_lifecycle_payment_blocked" });
  expect(await review()).toEqual(locked);
}, 30_000);

it("distinguishes captured and indeterminate events from settlement without exposing provider payloads", async () => {
  const act = adminActions();
  for (const fact of ["created", "captured", "indeterminate"] as const) {
    const id = await order(markers[0]);
    await moneyFact(id, fact);
    const result = await act("operator.omsGetOrderDetail", { orderId: id });
    if (!result.ok) throw new Error(result.code);
    const { order: detail } = omsGetOrderDetailResult.parse(result.value);
    expect(detail.payment.status).toBe("created");
    expect(detail.paymentEvents).toEqual(fact === "created" ? [] : [{ outcome: fact, occurredAt: expect.any(String) }]);
  }
});

it("joins only accepted bundle lines, group links, payment, returns and parcel-scoped tracking to the admitted order", async () => {
  const first = randomUUID(), next = randomUUID(), request = randomUUID();
  const input = await paidGroupOrder({ owner, runtime });
  const { orderId: id } = input;
  const { client_id: client } = (await owner.query("SELECT client_id FROM public.commerce_orders WHERE id=$1", [id])).rows[0];
  await owner.query(`INSERT INTO public.commerce_return_requests(id,order_id,reason_code,customer_note)
    VALUES($1,$2,'other','private-reason')`, [request, id]);
  await owner.query("INSERT INTO public.fulfillment_ports(port_key,provider_type,routable) VALUES('read-port','3pl',true)");
  await owner.query(`INSERT INTO public.fulfillment_shipments(id,order_id,port_key,provider_type,create_idempotency_key,sequence_no,replaces_shipment_id,replacement_reason)
    VALUES($1,$2,'read-port','3pl',$1::uuid::text,0,NULL,NULL),($3,$2,'read-port','3pl',$3::uuid::text,1,$1,'lost')`, [first, id, next]);
  await owner.query(`INSERT INTO public.shipment_external_refs(shipment_id,ref_role,external_id)
    VALUES($1,'tracking','first'),($2,'tracking','next')`, [first, next]);
  const act = adminActions();
  const result = await act("operator.omsGetOrderDetail", { orderId: id });
  if (!result.ok) throw new Error(result.code);
  const { order } = omsGetOrderDetailResult.parse(result.value);
  expect(order).toMatchObject({
    customer: { id: client }, payment: { status: "succeeded", intentId: expect.any(String) },
    purchaseLines: [{ lineKey: "extra", mode: "one_time" }, { lineKey: "b3_1_1", cadenceDays: 28 },
      { lineKey: "b3_1_2", cadenceDays: 28 }, { lineKey: "loose", cadenceDays: 56 }],
    bundleComponents: [{ lineKey: "b3_1_1", bundleLineKey: "pair" }, { lineKey: "b3_1_2", bundleLineKey: "pair" }],
    groups: [{ cadenceDays: 28, status: "pending" }, { cadenceDays: 56, status: "pending" }],
    returns: [{ returnRequestId: request }], fulfillment: { fulfillmentOrderId: next, trackingReferences: [{ trackingNumber: "next" }] },
    replacementChain: { supersededParcels: [{ fulfillmentOrderId: first, trackingReferences: [{ trackingNumber: "first" }] }] },
  });
  expect(JSON.stringify(result.value)).not.toMatch(/private-reason|priceId|quoteSnapshot/);
  const activated = await activateNativePurchaseGroups(runtime, input);
  const [short, long] = activated.groups;
  const inspectGroups = async () => {
    const current = await act("operator.omsGetOrderDetail", { orderId: id });
    if (!current.ok) throw new Error(current.code);
    return omsGetOrderDetailResult.parse(current.value).order.groups;
  };
  expect(await inspectGroups()).toMatchObject([
    { subscriptionStatus: "active", nextCycleAt: expect.any(String) },
    { subscriptionStatus: "active", nextCycleAt: expect.any(String) },
  ]);
  const frozen = async () => (await owner.query("SELECT * FROM public.subscription_cycles WHERE id=$1", [short!.cycleId])).rows;
  const before = await frozen();
  expect(before).toHaveLength(1);
  const sibling = await reviewSubscription(act, client, long!.subscriptionId!);
  const selected = await reviewSubscription(act, client, short!.subscriptionId!);
  expect(await act("operator.subscriptionPause", { ...selected, pauseDays: 14 })).toMatchObject({ ok: true });
  expect((await owner.query("SELECT ends_at-starts_at=interval '14 days' AS timed FROM public.subscription_pause_windows WHERE subscription_id=$1",
    [short!.subscriptionId])).rows).toEqual([{ timed: true }]);
  expect(await reviewSubscription(act, client, long!.subscriptionId!)).toEqual(sibling);
  const cancellation = { ...sibling, confirmed: true }, key = randomUUID();
  expect(await act("operator.subscriptionCancel", cancellation, key)).toMatchObject({ ok: true });
  expect(await act("operator.subscriptionCancel", cancellation, key)).toMatchObject({ ok: true, replayed: true });
  expect(await frozen()).toEqual(before);
  const cancelled = (await owner.query(`SELECT id FROM public.subscription_events
    WHERE subscription_id=$1 AND event_type='subscription.customer_self_service.cancel'
    AND payload->>'reason'=$2 AND payload#>>'{payload,confirmed}'='true'`, [long!.subscriptionId, sibling.reason])).rows;
  expect(cancelled).toHaveLength(1);
  await checkNoticeDelivery(cancelled.map(event => event.id));
  expect(await inspectGroups()).toMatchObject([
    { status: "active", subscriptionStatus: "paused", nextCycleAt: null },
    { status: "active", subscriptionStatus: "cancelled", nextCycleAt: null },
  ]);
  const buyer = await act("operator.customerDetail", { customerId: client });
  if (!buyer.ok) throw new Error(buyer.code);
  expect(customerDetailResult.parse(buyer.value)).toMatchObject({ orders: [{ orderId: id }], consent: { marketingEmail: null } });
});

it("refuses unsupported native list and export selectors", async () => {
  const oms = createPostgresCommerceOmsPort(runtime), act = adminActions();
  for (const selector of [{ paymentStatus: "failed" as const }, { attentionOnly: true },
    { sort: "attention_priority_desc" as const }, { accountingStatus: "requested" }]) {
    await expect(oms.listOrders({ page: 1, pageSize: 25, sort: "created_desc", ...selector })).rejects.toThrow();
    for (const op of ["operator.omsListOrders", "operator.omsExportCsv"] as const) {
      expect(await act(op, selector)).toEqual({ ok: false, code: "starter_input_invalid" });
    }
  }
});

it("keeps the filtered count, page summaries and CSV order through the exact export cap", async () => {
  const oms = createPostgresCommerceOmsPort(runtime), act = adminActions();
  const search = "Export-" + randomUUID();
  const seed = async (count: number) => owner.query(`WITH inserted AS (
    INSERT INTO public.commerce_orders(status,currency_code,total_amount_minor,metadata)
      SELECT 'pending_payment','XTS',1000,jsonb_build_object('orderNumber',$1::text)
        FROM generate_series(1,$2::integer) RETURNING id)
    INSERT INTO public.commerce_order_items(order_id,line_ordinal,quantity,unit_amount_minor,line_amount_minor)
      SELECT id,1,1,1000,1000 FROM inserted`, [search, count]);
  await seed(OMS_CSV_EXPORT_MAX_ROWS);
  const ids = (await owner.query("SELECT id FROM public.commerce_orders WHERE metadata->>'orderNumber'=$1 ORDER BY created_at,id", [search]))
    .rows.map(row => row.id);
  const query = { search, status: "pending_payment" as const, sort: "created_asc" as const };
  for (const page of [1, 2]) {
    const result = await oms.listOrders({ ...query, pageSize: 25, page });
    expect(result.totalCount).toBe(OMS_CSV_EXPORT_MAX_ROWS);
    expect(result.orders.map(row => row.orderId)).toEqual(ids.slice((page - 1) * 25, page * 25));
    expect(result.summaryCounts).toMatchObject({ needsAttention: 25, paymentIssues: 25 });
    expect(result.summaryTotals.orderCount).toBe(0);
  }
  const csv = await act("operator.omsExportCsv", query);
  expect(csv).toMatchObject({ ok: true, value: { rowCount: OMS_CSV_EXPORT_MAX_ROWS } });
  if (!csv.ok) throw new Error(csv.code);
  expect((csv.value as { csv: string }).csv.trimEnd().split("\r\n").slice(1).map(row => row.split(",")[0])).toEqual(ids);
  await seed(1);
  expect(await act("operator.omsExportCsv", query)).toEqual({ ok: false, code: "oms_export_row_limit_exceeded" });
});

it("support exception queue reads live owner cases across pages and operators", async () => {
  const { orderId } = await paidGroupOrder({ owner, runtime }, "2026-08-05T00:00:00.000Z");
  const uncertain = await order({});
  await moneyFact(uncertain, "indeterminate");
  const refund = await order({});
  await owner.query("UPDATE public.commerce_orders SET status='refunded',refunded_at=now() WHERE id=$1", [refund]);
  await owner.query("INSERT INTO public.fulfillment_ports(port_key,provider_type,routable) VALUES('queue-port','3pl',true)");
  await owner.query(`INSERT INTO public.fulfillment_shipments(order_id,port_key,provider_type,create_idempotency_key,status)
    VALUES($1,'queue-port','3pl',$2,'exception')`, [orderId, randomUUID()]);
  await owner.query("INSERT INTO public.commerce_order_holds(order_id,reason) VALUES($1,'manual_support')", [orderId]);
  await owner.query(`WITH doc AS (INSERT INTO public.accounting_documents(order_id,document_ref,total_gross_minor,updated_at)
    VALUES($1,$2,1000,'2026-08-03 09:00Z') RETURNING id), positions AS (
      INSERT INTO public.accounting_document_positions(document_id,position_ordinal,description,quantity,unit_gross_minor,total_gross_minor)
      SELECT id,1,'Unit',1,1000,1000 FROM doc), requests AS (
      INSERT INTO public.accounting_document_requests(document_id,request_kind,status,updated_at)
      SELECT id,'issue','failed','2026-08-04 10:00Z' FROM doc)
    INSERT INTO public.accounting_document_deliveries(document_id,channel,recipient_reference,status,updated_at)
    SELECT id,'email','recipient','failed','2026-08-04 09:00Z' FROM doc`, [orderId, randomUUID()]);
  const net = await preparedRenewal();
  await owner.query(`UPDATE public.subscription_renewal_operations SET cycle_snapshot='{"pricingSnapshot":{"pricingMode":"net_fixed"}}' WHERE id=$1`, [net]);
  const op = await preparedRenewal();
  const { rows: [stock] } = await owner.query(`INSERT INTO public.subscription_stock_wait_cases(subscription_id,client_id,
    renewal_operation_id,scheduled_at,cycle_number,state,due_snapshot,cycle_snapshot,fingerprint,identity_key,deficits)
    SELECT s.id,s.client_id,r.id,r.scheduled_at,1,'waiting','{}','{}',r.operation_fingerprint,r.identity_key,'[]'
      FROM public.subscription_renewal_operations r JOIN public.subscriptions s ON s.id=r.subscription_id WHERE r.id=$1
      RETURNING client_id,subscription_id`, [op]);

  const operator = randomUUID(), act = adminActions(operator);
  const read = async (input: Record<string, unknown>, reader = act) => {
    const response = await reader("operator.exceptionsList", input);
    if (!response.ok) throw new Error(response.code);
    return exceptionsResult.parse(response.value);
  };
  const [first, concurrent] = await Promise.all([read({ limit: 2 }), read({ limit: 2 }, adminActions())]);
  expect(concurrent).toEqual(first);
  expect(first.next).toBeTruthy();
  const items = [...first.items];
  let page = first;
  while (page.next && items.length < 100) {
    page = await read({ limit: 2, after: page.next });
    items.push(...page.items);
  }
  expect(items).toEqual((await read({ limit: 50 })).items);
  expect(new Set(items.map(item => item.reference)).size).toBe(items.length);
  expect(items).toContainEqual(expect.objectContaining({ reference: "net_review:" + net, team: "payments" }));
  expect(items).toContainEqual(expect.objectContaining({ kind: "payment", orderId: uncertain }));
  expect(items).toContainEqual(expect.objectContaining({ kind: "refund", orderId: refund }));
  for (const [kind,id] of [["subscription",stock.subscription_id],["customer",stock.client_id]]) {
    expect((await read({ scope: { kind,id } })).items).toMatchObject([{ kind: "stock", action: "inspect_customer", orderId: null }]);
  }
  const scope = { kind: "order", id: orderId };
  const scoped = (await read({ scope })).items;
  expect(scoped.map(row => row.kind).sort()).toEqual(["activation","delivery","document","hold"]);
  expect(scoped.every(row => row.action === "inspect_order" && row.orderId === orderId)).toBe(true);
  await owner.query("UPDATE public.commerce_order_holds SET status='released',released_at=now() WHERE order_id=$1", [orderId]);
  expect((await read({ scope })).items).toEqual(scoped.filter(row => row.kind !== "hold"));
  const deliveryRows = async () => (await read({ scope })).items.filter(row => row.kind === 'delivery');
  const pending = randomUUID();
  await owner.query(`INSERT INTO public.fulfillment_shipments(id,order_id,port_key,provider_type,create_idempotency_key,status,
      sequence_no,replaces_shipment_id,replacement_reason)
    SELECT $2,order_id,port_key,provider_type,$3,'handed_over',1,id,'lost' FROM public.fulfillment_shipments WHERE order_id=$1`,
    [orderId,pending,randomUUID()]);
  expect(await deliveryRows()).toMatchObject([{ reference: 'delivery:' + pending }]);
  await owner.query("UPDATE public.fulfillment_shipments SET status='cancelled',cancelled_at=now() WHERE id=$1", [pending]);
  expect(await deliveryRows()).toMatchObject([{ reference: 'delivery:' + pending }]);
  const finalParcel = randomUUID();
  await owner.query(`INSERT INTO public.fulfillment_shipments(id,order_id,port_key,provider_type,create_idempotency_key,status,
      sequence_no,replaces_shipment_id,replacement_reason,delivered_at)
    SELECT $2,order_id,port_key,provider_type,$3,'delivered',2,id,'lost',now() FROM public.fulfillment_shipments WHERE id=$1`,
    [pending,finalParcel,randomUUID()]);
  expect(await deliveryRows()).toEqual([]);
  const storeId = configurations.supplements!.id;
  const supervisor = randomUUID();
  for (const id of [operator, supervisor]) {
    await owner.query("INSERT INTO public.platform_human_principals(principal_id,email) VALUES ($1,$2)", [id,id+"@example.invalid"]);
    await owner.query(`INSERT INTO public.platform_human_memberships(principal_id,role,membership_state,membership_provenance,membership_accepted_at)
      VALUES ($1,'admin','active','legacy',now())`, [id]);
  }
  await owner.query("INSERT INTO public.support_assignment_roster(store_id,lead_id,supervisor_id) VALUES($1,$2,$3)", [storeId,operator,supervisor]);
  const reconcile = (now: string) => reconcileSupportAssignments(runtime,storeId,now);
  const detectedAt = "2026-08-04T15:00:00.123456Z";
  const firstDeadline = "2026-08-04T19:00:00.123Z";
  await reconcile(detectedAt);
  const assignment = async () => {
    const row = (await read({ scope })).items.find(item => item.kind === "document")!;
    if (row.assignment?.status !== "assigned") throw new Error("Missing document assignment");
    return row.assignment;
  };
  const initial = await assignment();
  expect(initial).toMatchObject({ ownerId: operator, ageUnknown: true, claimed: false, escalated: false });
  expect(new Date(initial.originalDueAt).toISOString()).toBe(firstDeadline);
  // The scheduler records microseconds. The cursor and inclusive cutoff use the displayed milliseconds.
  const boundary = await read({ scope, limit: 1 });
  expect(boundary.items).toMatchObject([{ kind: "document", dueAt: firstDeadline }]);
  expect(boundary.next).toMatchObject({ dueAt: firstDeadline });
  expect((await read({ scope, limit: 1, after: boundary.next })).items).toMatchObject([{ kind: "activation" }]);
  expect((await read({ scope, dueThrough: boundary.next!.dueAt })).items).toEqual(boundary.items);
  const documentDue = async () => (await read({ scope })).items.filter(row => row.kind === "document").map(row => row.dueAt);
  expect(await documentDue()).toEqual([firstDeadline]);
  expect((await read({ scope })).items.find(row => row.kind === 'document')?.evidenceAt).toBe("2026-08-04T09:00:00.000Z");
  await owner.query(`UPDATE public.accounting_document_deliveries SET status='pending'
    WHERE document_id IN (SELECT id FROM public.accounting_documents WHERE order_id=$1)`, [orderId]);
  expect(await documentDue()).toEqual([firstDeadline]);
  expect((await read({ scope })).items.find(row => row.kind === 'document')?.evidenceAt).toBe("2026-08-04T10:00:00.000Z");
  await owner.query(`UPDATE public.accounting_documents SET submission_state='rejected',
    submission_updated_at='2026-08-04 08:00Z',updated_at='2026-08-04 11:00Z' WHERE order_id=$1`, [orderId]);
  expect(await documentDue()).toEqual([firstDeadline]);
  expect((await read({ scope })).items.find(row => row.kind === 'document')?.evidenceAt).toBe("2026-08-04T08:00:00.000Z");
  // Moving the oldest evidence while another failure is live never moves the target.
  await reconcile("2026-08-04T18:59:59Z");
  expect(await assignment()).toEqual(initial);
  await reconcile("2026-08-04T19:00:00.123456Z");
  await reconcile("2026-08-04T20:00:00Z");
  expect(await assignment()).toMatchObject({ ownerId: supervisor, revision: 2, originalDueAt: initial.originalDueAt,
    history: [{ action: "escalate", reason: "unattended" }, { action: "open" }] });
  // Both the last failure clearing and the next rejection occur between polls.
  await owner.query(`UPDATE public.accounting_document_requests SET status='pending'
    WHERE document_id IN (SELECT id FROM public.accounting_documents WHERE order_id=$1)`, [orderId]);
  expect((await assignment()).occurrenceId).toBe(initial.occurrenceId);
  await owner.query("UPDATE public.accounting_documents SET submission_state='pending' WHERE order_id=$1", [orderId]);
  await owner.query("UPDATE public.accounting_documents SET submission_state='rejected' WHERE order_id=$1", [orderId]);
  expect((await read({ scope })).items.find(row => row.kind === 'document')?.assignment).toEqual({ status: "unknown", reason: "pending" });
  await reconcile("2026-08-04T21:00:00Z");
  const next = await assignment();
  expect(next.occurrenceId).not.toBe(initial.occurrenceId);
  expect(next).toMatchObject({ ownerId: operator, claimed: false, history: [{ action: "open" }] });
  const paymentScope = { scope: { kind: "order", id: uncertain } };
  const paymentRow = (await read(paymentScope)).items.find(item => item.kind === "payment")!;
  const paymentId = paymentRow.reference.split(":")[1];
  expect(paymentRow.assignment).toMatchObject({ status: "assigned", ownerId: operator });
  await owner.query("UPDATE public.payment_truth_events SET outcome='captured' WHERE settlement_intent_id=$1", [paymentId]);
  await owner.query(`INSERT INTO public.payment_truth_events(source_event_id,event_fingerprint,ingest_idempotency_key,
    settlement_intent_id,outcome,amount_minor,currency_code,source_evidence,occurred_at)
    VALUES($1,$2,$1,$3,'indeterminate',1000,'XTS','{}',now())`, [randomUUID(), "a".repeat(64), paymentId]);
  expect((await read(paymentScope)).items.find(item => item.kind === "payment")?.assignment)
    .toEqual({ status: "unknown", reason: "pending" });

  const supervise = adminActions(supervisor);
  // The same wait row can re-enter waiting after a secured reservation expires between polls.
  const stockRow = async () => (await read({ scope: { kind: "subscription", id: stock.subscription_id } })).items[0]!;
  const waiting = await stockRow();
  if (waiting.assignment?.status !== "assigned") throw new Error("Missing stock assignment");
  const wait = { reference: waiting.reference, occurrenceId: waiting.assignment.occurrenceId };
  expect(await act("operator.exceptionsAssign", { ...wait, action: "claim", expectedRevision: 1 })).toMatchObject({ ok: true });
  expect(await act("operator.exceptionsAssign", { ...wait, action: "transfer", recipientId: supervisor,
    expectedRevision: 2 })).toMatchObject({ ok: true });
  await owner.query("UPDATE public.subscription_stock_wait_cases SET state='stock_secured',stock_secured_at=now() WHERE renewal_operation_id=$1", [op]);
  await owner.query("UPDATE public.subscription_stock_wait_cases SET state='waiting' WHERE renewal_operation_id=$1", [op]);
  expect(await supervise("operator.exceptionsAssign", { ...wait, action: "accept", expectedRevision: 3 }))
    .toMatchObject({ code: "support_assignment_stale" });
  expect((await stockRow()).assignment).toEqual({ status: "unknown", reason: "pending" });
  await reconcile("2026-08-04T21:00:00Z");
  const reopened = (await stockRow()).assignment;
  if (reopened?.status !== "assigned") throw new Error("Missing reopened stock assignment");
  expect(reopened.occurrenceId).not.toBe(wait.occurrenceId);
  expect(reopened).toMatchObject({ ownerId: operator, claimed: false, proposedId: null });

  // The new occurrence can expire unattended and then again after an extension and handoff.
  await reconcile(next.originalDueAt);
  const expired = await assignment();
  expect(expired).toMatchObject({ ownerId: supervisor, revision: next.revision + 1 });
  const target = { reference: scoped.find(item => item.kind === "document")!.reference, occurrenceId: next.occurrenceId };
  const extended = new Date(Math.max(Date.now(), Date.parse(next.originalDueAt)) + 3600000).toISOString();
  expect(await supervise("operator.exceptionsAssign", { ...target, action: "extend", dueAt: extended,
    reason: "Awaiting review", expectedRevision: expired.revision })).toMatchObject({ ok: true });
  expect(await supervise("operator.exceptionsAssign", { ...target, action: "transfer", recipientId: operator,
    expectedRevision: expired.revision + 1 })).toMatchObject({ ok: true });
  expect(await act("operator.exceptionsAssign", { ...target, action: "accept", expectedRevision: expired.revision + 2 })).toMatchObject({ ok: true });
  expect(await documentDue()).toEqual([extended]);
  await reconcile(new Date(Date.parse(extended) - 1).toISOString());
  expect(await assignment()).toMatchObject({ ownerId: operator, revision: expired.revision + 3, dueAt: extended });
  await reconcile(extended);
  await reconcile(extended);
  expect(await assignment()).toMatchObject({ ownerId: supervisor, revision: expired.revision + 4, originalDueAt: next.originalDueAt,
    dueAt: extended, history: expect.arrayContaining([expect.objectContaining({ revision: expired.revision + 4, action: "escalate", reason: "overdue" })]) });

  const customerId = randomUUID();
  await owner.query("INSERT INTO public.clients(id,email) VALUES($1,$2)", [customerId, customerId + "@example.invalid"]);
  await owner.query(`WITH orders AS (
    INSERT INTO public.commerce_orders(client_id,status,currency_code,total_amount_minor,metadata)
    SELECT $1,'paid','XTS',2400,'{}'::jsonb FROM generate_series(1,50) RETURNING id), lines AS (
      INSERT INTO public.commerce_order_items(order_id,line_ordinal,quantity,unit_amount_minor,line_amount_minor)
      SELECT id,1,1,2400,2400 FROM orders)
    INSERT INTO public.commerce_order_holds(order_id,reason,created_at)
    SELECT id,'manual_support','2026-08-04 10:00Z' FROM orders`, [customerId]);
  const batch = { scope: { kind: "customer", id: customerId }, limit: 25 };
  await reconcile("2026-08-06T00:00:00Z");
  await reconcile("2026-08-06T00:00:00Z");
  const tied = await read(batch);
  const rest = await read({ ...batch, after: tied.next }, supervise);
  expect([tied.items.length,rest.items.length,rest.next]).toEqual([25,25,null]);
  const all = [...tied.items,...rest.items];
  const refs = all.map(row => row.reference);
  expect(refs).toEqual([...new Set(refs)].sort());
  expect(new Set(all.map(row => row.dueAt)).size).toBe(1);
  const head = tied.items[0]!;
  if (head.assignment?.status !== "assigned") throw new Error("Missing hold assignment");
  const later = new Date(Math.max(Date.now(), Date.parse(head.dueAt)) + 7200000).toISOString();
  expect(await supervise("operator.exceptionsAssign", { reference: head.reference, occurrenceId: head.assignment.occurrenceId,
    expectedRevision: head.assignment.revision, action: "extend", dueAt: later, reason: "Warehouse review" })).toMatchObject({ ok: true });
  const refreshed = await read(batch);
  const finalPage = await read({ ...batch, after: refreshed.next }, supervise);
  expect([...refreshed.items,...finalPage.items].map(row => row.reference)).toEqual([...refs.slice(1), head.reference]);
  expect(finalPage.items.at(-1)?.dueAt).toBe(later);
  const due = await read({ ...batch, limit: 50, dueThrough: head.dueAt });
  expect(due.items.map(row => row.reference)).toEqual(refs.slice(1));
  expect(due.next).toBeNull();
  await owner.query("DELETE FROM public.support_assignment_roster WHERE store_id=$1", [storeId]);
  expect(await adminActions(operator,false)("operator.exceptionsList", { after: first.next })).toMatchObject({ ok: false, code: "operator_required" });
  expect(await act("operator.exceptionsList", { limit: 0 })).toMatchObject({ ok: false, code: "starter_input_invalid" });
  const unavailablePool = new Pool();
  await unavailablePool.end();
  const offline = composeAdminPortalActions({ pool: unavailablePool, sessions: createSessions(false), authorizeOperator: async () => true });
  expect(await offline["operator.exceptionsList"]!({}, { actor: { operatorRef: operator,customerRef: null },
    config: configurations.supplements!,commandKey: randomUUID() })).toMatchObject({ ok: false, code: "support_queue_unavailable" });
});

it("separates local fulfillment work from an unknown dispatch and preserves the original reference", async () => {
  const act = adminActions(), nextShift = adminActions();
  const orderId = await order({}, "paid");
  await moneyFact(orderId, "settled");
  const read = async (operator = act) => {
    const result = await operator("operator.omsGetOrderDetail", { orderId, includeDispatch: true });
    if (!result.ok) throw new Error(result.code);
    return omsGetOrderDetailResult.parse(result.value).order.dispatch;
  };
  const old = await act("operator.omsGetOrderDetail", { orderId });
  expect(old.ok && omsGetOrderDetailResult.parse(old.value).order.dispatch).toBeUndefined();
  expect(await adminActions(randomUUID(), false)("operator.omsGetOrderDetail", { orderId, includeDispatch: true }))
    .toMatchObject({ ok: false, code: "operator_required" });
  expect(await read()).toEqual({ route: "inspect" });
  const outboxEventId = randomUUID();
  await owner.query(`INSERT INTO public.outbox_events(id,aggregate_type,aggregate_id,event_type,idempotency_key,payload)
    VALUES($1,'order',$2,'commerce.order.paid',$3,'{}')`, [outboxEventId, orderId, randomUUID()]);
  expect(await read()).toEqual({ route: "wait", outboxEventId });
  await owner.query("UPDATE public.outbox_events SET status='discarded' WHERE id=$1", [outboxEventId]);
  expect(await read()).toEqual({ route: "local", outboxEventId });
  await owner.query("INSERT INTO public.commerce_order_holds(order_id,reason) VALUES($1,'manual_support')", [orderId]);
  expect(await read(nextShift)).toEqual({ route: "hold", outboxEventId });
  const shipment = randomUUID(), dispatchRefId = randomUUID();
  await owner.query("INSERT INTO public.fulfillment_ports(port_key,provider_type) VALUES('review-port','3pl')");
  await owner.query(`INSERT INTO public.fulfillment_shipments(id,order_id,port_key,provider_type,create_idempotency_key,status)
    VALUES($1,$2,'review-port','3pl',$3,'created')`, [shipment,orderId,randomUUID()]);
  expect(await read()).toEqual({ route: "inspect", outboxEventId });
  await owner.query(`INSERT INTO public.fulfillment_dispatch_refs(id,request_key,shipment_id,order_id,mode,status,evidence)
    VALUES($1,$2,$3,$4,'shadow','uncertain','{}')`, [dispatchRefId,randomUUID(),shipment,orderId]);
  expect(await read()).toEqual({ route: "reconcile", dispatchRefId, outboxEventId });
  expect(await read(nextShift)).toEqual({ route: "reconcile", dispatchRefId, outboxEventId });
  await owner.query("UPDATE public.fulfillment_dispatch_refs SET status='created',external_ref='accepted' WHERE id=$1", [dispatchRefId]);
  expect(await read()).toEqual({ route: "track", dispatchRefId });
  await owner.query("UPDATE public.fulfillment_shipments SET status='in_transit' WHERE id=$1", [shipment]);
  expect(await read()).toEqual({ route: "track", dispatchRefId });
  const replacement = randomUUID();
  await owner.query(`INSERT INTO public.fulfillment_shipments(id,order_id,port_key,provider_type,create_idempotency_key,
    sequence_no,replaces_shipment_id,replacement_reason) VALUES($1,$2,'review-port','3pl',$3,1,$4,'lost')`,
    [replacement,orderId,randomUUID(),shipment]);
  expect(await read()).toEqual({ route: "inspect", outboxEventId });
  await owner.query("UPDATE public.fulfillment_shipments SET status='in_transit' WHERE id=$1", [replacement]);
  expect(await read(nextShift)).toEqual({ route: "track" });
  expect((await owner.query("SELECT status FROM public.outbox_events WHERE id=$1", [outboxEventId])).rows)
    .toEqual([{ status: "discarded" }]);
});

async function dispatchFixture() {
  const act = adminActions(), orderId = await order({}, "paid"), shipment = randomUUID();
  await moneyFact(orderId, "settled");
  const portKey = randomUUID(), provider = "fixture_" + randomUUID().replaceAll("-", "");
  await owner.query("INSERT INTO public.fulfillment_ports(port_key,provider_type) VALUES($1,'3pl')", [portKey]);
  await owner.query(`INSERT INTO public.fulfillment_shipments(id,order_id,port_key,provider_type,create_idempotency_key)
    VALUES($1,$2,$3,'3pl',$4)`, [shipment, orderId, portKey, randomUUID()]);
  const read = async () => {
    const result = await act("operator.omsGetOrderDetail", { orderId, includeDispatch: true });
    if (!result.ok) throw new Error(result.code);
    return omsGetOrderDetailResult.parse(result.value).order.dispatch;
  };
  expect(await read()).toEqual({ route: "inspect" });
  const enqueue = (budget = 2) => runtime.query(`SELECT public.commerce_fulfillment_enqueue_provider_command($1,$2,'dispatch_create','1',$3,
    repeat('a',64),repeat('b',64),NULL,repeat('c',64),repeat('d',64),repeat('e',64),$4)`, [shipment, provider, randomUUID(), budget]);
  const claimCommand = async () => (await runtime.query(`SELECT public.commerce_fulfillment_claim_provider_commands(
    $1,'dispatch_create',1,repeat('f',64),900) AS value`, [provider])).rows[0].value;
  const cancel = () => runtime.query("SELECT public.fulfillment_cancel_shipment($1,$2,'Synthetic cancellation','{}',now())",
    [randomUUID(), shipment]);
  return { orderId, shipment, portKey, provider, read, enqueue, claimCommand, cancel };
}

it.each(["queued", "claimed", "submitting"])("stops waiting after parcel cancellation with a %s command", async status => {
  const { shipment, read, enqueue, claimCommand, cancel } = await dispatchFixture();
  await enqueue();
  if (status !== "queued") {
    const claim = await claimCommand();
    if (status === "submitting") await runtime.query("SELECT public.commerce_fulfillment_mark_command_submitting($1,$2,$3,$4,NULL)",
      [claim.commandId, claim.claimToken, claim.claimGeneration, claim.version]);
  }
  expect(await read()).toEqual({ route: "wait" });
  await cancel();
  expect(await read()).toEqual({ route: status === "submitting" ? "reconcile" : "inspect" });
  expect((await owner.query("SELECT status FROM public.commerce_fulfillment_provider_commands WHERE shipment_id=$1", [shipment])).rows)
    .toEqual([{ status }]);
});

it.each(["expired claim", "exhausted budget", "bound destination"])("inspects blocked dispatch work due to %s", async reason => {
  const { orderId, shipment, read, enqueue } = await dispatchFixture();
  await enqueue(reason === "exhausted budget" ? 0 : 2);
  if (reason === "expired claim") {
    await owner.query(`UPDATE public.commerce_fulfillment_provider_commands SET status='claimed', claim_token=gen_random_uuid(),
      claim_generation=1, claim_expires_at=now()-interval '1 minute', version=version+1 WHERE shipment_id=$1`, [shipment]);
  } else if (reason === "bound destination") {
    const issued = await snapshot(owner, await destinationContext(owner));
    await owner.query("INSERT INTO public.commerce_destination_v2_order_bindings(order_id,snapshot_ref) VALUES($1,$2)",
      [orderId, issued.binding.snapshotRef]);
  }
  expect(await read()).toEqual({ route: "inspect" });
});

async function draftFixture() {
  const fixture = await dispatchFixture();
  const { orderId, shipment, provider } = fixture;
  const evidence = { providerRef: provider, contactRevision: { revision: 1 }, commandFingerprint: "a".repeat(64) };
  await owner.query("INSERT INTO public.fulfillment_dispatch_contexts(shipment_id,provider_ref,contact_revision) VALUES($1,$2,$3)",
    [shipment, evidence.providerRef, evidence.contactRevision]);
  const claim = await runtime.query("SELECT public.fulfillment_dispatch_claim($1,$2,$3,NULL,'stage',$4) AS value",
    [randomUUID(), shipment, orderId, evidence]);
  const dispatchRefId = claim.rows[0].value.record.dispatchRef;
  const begin = async () => (await runtime.query("SELECT public.fulfillment_dispatch_begin($1,$2) AS value",
    [dispatchRefId, evidence.commandFingerprint])).rows[0].value;
  return { ...fixture, dispatchRefId, begin };
}

it.each(["cancelled", "terminal_rejected"])("inspects a draft blocked by a %s provider command", async status => {
  const { dispatchRefId, read, enqueue, claimCommand, begin } = await draftFixture();
  await enqueue();
  const claim = await claimCommand();
  const fence = [claim.commandId, claim.claimToken, claim.claimGeneration];
  expect(await read()).toEqual({ route: "inspect", dispatchRefId });
  if (status === "cancelled") {
    await runtime.query("SELECT public.commerce_fulfillment_release_or_cancel_command($1,$2,$3,$4,'cancel','operator_cancelled')",
      [...fence, claim.version]);
  } else {
    const submitting = (await runtime.query("SELECT public.commerce_fulfillment_mark_command_submitting($1,$2,$3,$4,NULL) AS value",
      [...fence, claim.version])).rows[0].value;
    expect(await read()).toEqual({ route: "reconcile", dispatchRefId });
    await runtime.query(`SELECT public.commerce_fulfillment_apply_command_write_outcome(
      $1,$2,$3,$4,repeat('a',64),'rejected','terminal_rejection',NULL,NULL,NULL,
      'definitive_provider_rejection',repeat('1',64),now(),'provider_response')`, [...fence, submitting.version]);
  }
  expect(await read()).toEqual({ route: "inspect", dispatchRefId });
  expect(await begin()).toMatchObject({ kind: "refused", refusal: { reason: "not_dispatchable" } });
  expect((await owner.query("SELECT status FROM public.commerce_fulfillment_provider_commands WHERE id=$1", [claim.commandId])).rows)
    .toEqual([{ status }]);
});

it("inspects an intact draft after its destination has been erased", async () => {
  const { orderId, provider, dispatchRefId, read, begin } = await draftFixture();
  const ctx = await destinationContext(owner), issued = await snapshot(owner, ctx);
  await owner.query(`INSERT INTO public.commerce_destination_v2_order_bindings(order_id,snapshot_ref,selection,service)
    VALUES($1,$2,$3,$4)`, [orderId, issued.binding.snapshotRef, issued.selection, { ...testServicePin, providerRef: provider }]);
  expect((await runtime.query("SELECT public.commerce_destination_v2_erase($1) AS count", [ctx.clientId])).rows).toEqual([{ count: 1 }]);
  expect(await read()).toEqual({ route: "inspect", dispatchRefId });
  expect(await begin()).toMatchObject({ kind: "refused", refusal: { reason: "not_dispatchable" } });
});

it("reconciles an operator success recorded against a draft", async () => {
  const { shipment, provider, dispatchRefId, read } = await draftFixture();
  await runtime.query(`SELECT public.fulfillment_record_operator_attempt($1,$2,$3,'succeeded','{}',NULL,'operator',$4,'{}')`,
    [randomUUID(), shipment, provider, randomUUID()]);
  expect(await read()).toEqual({ route: "reconcile", dispatchRefId });
});

it.each(["cancelled", "held", "unroutable", "withheld", "packed", "submitting"])("rechecks a dispatch draft when %s", async state => {
  const { orderId, shipment, portKey, read, cancel, dispatchRefId, begin } = await draftFixture();
  expect(await read()).toEqual({ route: "inspect", dispatchRefId });
  if (state === "held") await owner.query("INSERT INTO public.commerce_order_holds(order_id,reason) VALUES($1,'manual_support')", [orderId]);
  else if (state === "unroutable") await owner.query("UPDATE public.fulfillment_ports SET routable=false, unavailable_reason='offline' WHERE port_key=$1", [portKey]);
  else if (state === "withheld") await owner.query("UPDATE public.fulfillment_dispatch_contexts SET withheld=true WHERE shipment_id=$1", [shipment]);
  else if (state === "packed") await owner.query("UPDATE public.fulfillment_shipments SET status='packed' WHERE id=$1", [shipment]);
  else {
    if (state === "submitting") {
      expect((await begin()).begun).toBe(true);
      expect(await read()).toEqual({ route: "wait", dispatchRefId });
    }
    await cancel();
  }
  expect(await read()).toEqual({ route: state === "submitting" ? "reconcile" : "inspect", dispatchRefId });
});

it.each(["external", "uncertain", "accepted", "expired"])("routes %s carrier evidence without a direct dispatch row on the current parcel", async evidence => {
  const { orderId, shipment, portKey, read, enqueue, claimCommand } = await dispatchFixture();
  if (evidence === "external") {
    await runtime.query("SELECT public.fulfillment_record_evidence($1,$2,'push','dispatch',$3)", [randomUUID(), shipment, randomUUID()]);
  } else {
    await enqueue();
    expect(await read()).toEqual({ route: "wait" });
    const claim = await claimCommand();
    expect(await read()).toEqual({ route: "wait" });
    if (evidence === "expired") {
      await owner.query(`UPDATE public.commerce_fulfillment_provider_commands SET status='submitting',
        claim_expires_at=now()-interval '1 minute', version=version+1 WHERE id=$1`, [claim.commandId]);
    } else {
      const submitting = (await runtime.query("SELECT public.commerce_fulfillment_mark_command_submitting($1,$2,$3,$4,NULL) AS value",
        [claim.commandId, claim.claimToken, claim.claimGeneration, claim.version])).rows[0].value;
      expect(await read()).toEqual({ route: "wait" });
      const outcome = (await runtime.query(`SELECT public.commerce_fulfillment_apply_command_write_outcome(
        $1,$2,$3,$4,repeat('a',64),$5,$6,NULL,$7) AS value`, [claim.commandId, claim.claimToken, claim.claimGeneration,
        submitting.version, evidence, evidence === "accepted" ? "provider_accepted" : "write_uncertain",
        evidence === "accepted" ? "1".repeat(64) : null])).rows[0].value;
      expect(await read()).toEqual({ route: "reconcile" });
      if (evidence === "accepted") {
        await runtime.query(`SELECT public.commerce_fulfillment_reconcile_provider_command($1,$2,repeat('e',64),
          'correlation_key',repeat('1',64),now(),'provider_lookup')`, [claim.commandId, outcome.version]);
      } else {
        await runtime.query(`SELECT public.commerce_fulfillment_resolve_uncertain_command($1,$2,repeat('e',64),
          'manual_review','effect_unknown','correlation_key',repeat('1',64),now(),'provider_lookup')`, [claim.commandId, outcome.version]);
      }
    }
  }
  expect((await owner.query("SELECT id FROM public.fulfillment_dispatch_refs WHERE shipment_id=$1", [shipment])).rows).toEqual([]);
  expect(await read()).toEqual({ route: evidence === "accepted" ? "track" : "reconcile" });
  if (evidence === "accepted") {
    await runtime.query("SELECT public.fulfillment_record_evidence($1,$2,'push','dispatch',$3)", [randomUUID(), shipment, randomUUID()]);
    expect(await read()).toEqual({ route: "reconcile" });
  }
  await owner.query("UPDATE public.fulfillment_shipments SET status='in_transit' WHERE id=$1", [shipment]);
  expect(await read()).toEqual({ route: "track" });
  await owner.query(`INSERT INTO public.fulfillment_shipments(order_id,port_key,provider_type,create_idempotency_key,
    sequence_no,replaces_shipment_id,replacement_reason) VALUES($1,$4,'3pl',$2,1,$3,'lost')`, [orderId, randomUUID(), shipment, portKey]);
  expect(await read()).toEqual({ route: "inspect" });
});

async function labelledManualShipment() {
  const act = adminActions(), orderId = await order({}, "paid"), actorUserId = randomUUID();
  await moneyFact(orderId, "settled");
  const fulfillmentOrderId = randomUUID(), providerTrackingId = randomUUID();
  await owner.query("INSERT INTO public.platform_human_principals(principal_id,email) VALUES($1,$2)", [actorUserId, actorUserId + "@example.invalid"]);
  await owner.query("INSERT INTO public.fulfillment_ports(port_key,provider_type) VALUES('manual-port','3pl') ON CONFLICT (port_key) DO NOTHING");
  await owner.query(`INSERT INTO public.fulfillment_shipments(id,order_id,port_key,provider_type,create_idempotency_key)
    VALUES($1,$2,'manual-port','3pl',$3)`, [fulfillmentOrderId, orderId, randomUUID()]);
  const commands = createPostgresFulfillmentShipmentCommandPort(runtime);
  const read = async () => {
    const result = await act("operator.omsGetOrderDetail", { orderId, includeDispatch: true });
    if (!result.ok) throw new Error(result.code);
    return omsGetOrderDetailResult.parse(result.value).order;
  };
  await commands.recordCommerceFulfillmentLabel({ idempotencyKey: randomUUID(), fulfillmentOrderId, actorUserId,
    providerKind: "carrier-a", providerTrackingId, labelUrl: "https://labels.example.invalid/unit",
    deliveryEstimateDays: 3, rawProviderPayload: {}, metadata: {} });
  return { commands, read, fulfillmentOrderId, actorUserId, providerTrackingId };
}

it.each([
  { handoff: false, route: "inspect" },
  { handoff: true, route: "track" },
])("routes a tracking exception to $route when manual handoff is $handoff", async ({ handoff, route }) => {
  const { commands, read, fulfillmentOrderId, actorUserId, providerTrackingId } = await labelledManualShipment();
  if (handoff) await commands.handOffCommerceFulfillmentOrder({ idempotencyKey: randomUUID(), fulfillmentOrderId, actorUserId });
  await commands.recordCommerceFulfillmentTrackingEvent({ idempotencyKey: randomUUID(), fulfillmentOrderId, actorUserId,
    status: "exception", providerTrackingId });
  const detail = await read();
  expect(detail.fulfillment).toMatchObject({ fulfillmentOrderId, status: "exception",
    trackingReferences: [{ trackingNumber: providerTrackingId }] });
  expect(detail.dispatch).toEqual({ route });
});

it("tracks a manual handoff without treating the label alone as dispatch", async () => {
  const { commands, read, fulfillmentOrderId, actorUserId, providerTrackingId } = await labelledManualShipment();
  const labelled = await read();
  expect(labelled.dispatch).toEqual({ route: "inspect" });
  await commands.handOffCommerceFulfillmentOrder({ idempotencyKey: randomUUID(), fulfillmentOrderId, actorUserId });
  expect(await inspectOldDetail(labelled)).toEqual({ route: "refresh" });
  const handedOver = await read();
  expect(handedOver.fulfillment).toMatchObject({ fulfillmentOrderId, status: "handed_over",
    trackingReferences: [{ trackingNumber: providerTrackingId }] });
  expect(handedOver.dispatch).toEqual({ route: "track" });
  for (const status of ["in_transit", "delivered"] as const) {
    await commands.recordCommerceFulfillmentTrackingEvent({ idempotencyKey: randomUUID(), fulfillmentOrderId, actorUserId, status, providerTrackingId });
    const detail = await read();
    expect(detail.fulfillment.status).toBe(status);
    expect(detail.dispatch).toEqual({ route: "track" });
  }
});

async function inspectOldDetail(detail: Parameters<typeof review.inspectDispatch>[1]) {
  const db = await runtime.connect();
  try {
    await db.query("BEGIN");
    return await review.inspectDispatch(db, detail);
  } finally {
    await db.query("ROLLBACK");
    db.release();
  }
}

it("refreshes dispatch guidance when a hold changes or the secondary read fails", async () => {
  const act = adminActions(), orderId = await order({}, "paid"), outboxEventId = randomUUID();
  await moneyFact(orderId, "settled");
  await owner.query(`INSERT INTO public.outbox_events(id,aggregate_type,aggregate_id,event_type,idempotency_key,payload)
    VALUES($1,'order',$2,'commerce.order.paid',$3,'{}')`, [outboxEventId, orderId, randomUUID()]);
  const hold = async () => (await owner.query(
    "INSERT INTO public.commerce_order_holds(order_id,reason) VALUES($1,'manual_support') RETURNING id", [orderId])).rows[0].id;
  const release = (id: string) => owner.query(
    "UPDATE public.commerce_order_holds SET status='released',released_at=now() WHERE id=$1", [id]);
  const read = async () => {
    const result = await act("operator.omsGetOrderDetail", { orderId, includeDispatch: true });
    if (!result.ok) throw new Error(result.code);
    return omsGetOrderDetailResult.parse(result.value).order;
  };
  const first = await hold(), detail = await read();
  expect(detail.dispatch).toEqual({ route: "wait", outboxEventId });
  expect(detail.actionEligibility.releaseHold.allowed).toBe(false);
  const render = (order: typeof detail) => renderToStaticMarkup(createElement(OrderDetailDrawer, { detail: order, locale: "en", extensions: {},
    orderControls: configurations.supplements!.orderControls, onClose() {}, onMutated: async () => false }));
  const html = render(detail);
  expect(html).toContain("Active hold · manual_support · " + first);
  expect(html).toContain("Wait for existing processing.");
  expect(html).toContain(outboxEventId);
  const withoutDispatch = { ...detail, dispatch: undefined };
  for (const input of [{ orderId }, { orderId, includeDispatch: false }]) {
    const result = await act("operator.omsGetOrderDetail", input);
    if (!result.ok) throw new Error(result.code);
    const plain = omsGetOrderDetailResult.parse(result.value).order;
    expect(JSON.stringify(plain)).toBe(JSON.stringify(withoutDispatch));
    expect(render(plain)).not.toMatch(/Active hold ·|dispatch-review/);
  }

  await owner.query("UPDATE public.outbox_events SET status='discarded' WHERE id=$1", [outboxEventId]);
  await release(first);
  expect(await inspectOldDetail(detail)).toEqual({ route: "refresh" });
  const second = await hold();
  expect(await inspectOldDetail(detail)).toEqual({ route: "refresh" });
  expect((await read()).dispatch).toEqual({ route: "hold", outboxEventId });
  await release(second);
  const failed = vi.spyOn(review, "inspectDispatch").mockRejectedValueOnce(new Error("snapshot unavailable"));
  try {
    expect((await read()).dispatch).toEqual({ route: "refresh" });
  } finally {
    failed.mockRestore();
  }
  expect((await read()).dispatch).toEqual({ route: "local", outboxEventId });
});
