/** Native lifecycle delivery characterization through the installed restricted runtime. */
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createPostgresLifecycleMessages, type NativeLifecycleMessagesOptions, type NativeLifecycleNotice } from "@openlup/platform/subscriptions";
import { createPostgresOperatorAuthority } from "@openlup/platform/account-support";
import { createPostgresProviderPaymentControlPort } from "@openlup/platform/payments";
import { createStoreEmailDelivery } from "../../examples/neutral-store/host/email-delivery.ts";
import { createGuardedEmailTransport, createInMemoryEmailTransport, createPostgresTransactionalDeliveryStore, createTransactionalDelivery } from "@openlup/platform/communications";
import { createPostgresMigrationRunner } from "../../server/adapters/postgres/migrationRunner.js";
import { qualifiedPostgresStartupOptions, type QualifiedPostgresInstallation } from "../../server/adapters/postgres/qualifiedInstall.js";
import { closePostgres, runPostgresContainer, waitForPostgresTcpReady, postgresSetupTimeoutMs, postgresTeardownTimeoutMs, type PostgresContainer } from "../helpers/postgresContainer.js";
import { fixture as parcelFixture } from "../helpers/fulfillmentNative.js";
import { createLifecycleNoticeHost } from "../../examples/neutral-store/host/lifecycle-notices.ts";
import { createPrivateCapture } from "../../examples/neutral-store/host/private-capture.ts";
import { composeAdminPortalActions } from "../../examples/neutral-store/host/admin-composition.ts";
import { createSessions } from "../../examples/neutral-store/host/sessions.ts";
import { configurations } from "../../examples/neutral-store/owned/store.config.ts";
import { dunningListResult } from "../../examples/neutral-store/shared/operator-operation-schemas.ts";
import { AT, call, claimFixtureRenewal, failure as decline, positive, prepareOriginal, renewal, request, sandboxRenewal, seedRenewal } from "./subscriptionNativeFixture.js";
import { nativeNoticeOrder } from "./m19NoticeFixture.js";

type Delivery = NativeLifecycleMessagesOptions["delivery"];
type Command = Parameters<Delivery["send"]>[0];
type QueryHook = (sql: string, values: unknown[]) => Promise<{ sql: string; values: unknown[] }>;
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const installation: QualifiedPostgresInstallation = {
  generation: "qualified-v2", roleMode: "installer-managed", migrationLogin: "postgres",
  bootstrapLogin: "postgres", runtimeLogin: "notice_runtime", restoreLogin: "notice_restore",
};
let container: PostgresContainer | undefined;
let admin: Pool, migration: Pool, runtime: Pool;
let runtimeUrl: string;

beforeAll(async () => {
  container = await runPostgresContainer({ name: `m19-v-notices-${process.pid}`, password: "synthetic-conformance" });
  if (!await waitForPostgresTcpReady(container.connectionString)) throw new Error("Native notice PostgreSQL unavailable");
  admin = new Pool({ connectionString: container.connectionString });
  await admin.query(`CREATE ROLE notice_runtime LOGIN PASSWORD 'synthetic-only' NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
    CREATE ROLE notice_restore LOGIN PASSWORD 'synthetic-only' NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`);
  migration = new Pool({ connectionString: container.connectionString, options: qualifiedPostgresStartupOptions(installation) });
  const runner = createPostgresMigrationRunner({ connectionString: container.connectionString }, { installation, poolFactory: () => migration });
  await runner.apply();
  expect((await runner.status()).pending).toEqual([]);
  const url = new URL(container.connectionString);
  url.username = installation.runtimeLogin;
  url.password = "synthetic-only";
  runtimeUrl = url.toString();
  runtime = new Pool({ connectionString: runtimeUrl });
  expect((await runtime.query("SELECT current_user AS login,rolsuper,rolbypassrls FROM pg_roles WHERE rolname=current_user")).rows)
    .toEqual([{ login: "notice_runtime", rolsuper: false, rolbypassrls: false }]);
  await expect(runtime.query("CREATE TABLE public.notice_forbidden(id integer)")).rejects.toMatchObject({ code: "42501" });
}, postgresSetupTimeoutMs);
afterAll(async () => { await closePostgres(container, [runtime, migration, admin]); }, postgresTeardownTimeoutMs);
beforeEach(async () => {
  await admin.query("UPDATE public.subscription_dunning_notifications SET status='skipped',claim_token=NULL,lease_expires_at=NULL WHERE status IN ('queued','sending')");
  const store = createPostgresTransactionalDeliveryStore({ connectionString: runtimeUrl });
  try {
    const delivery = createTransactionalDelivery({ store, delivery: { async deliver(command) {
      return { deliveryReference: `fixture:${command.idempotencyKey}` };
    } } });
    await binding("UTC", { send: delivery.send, readReceipt: store.readReceipt }).run(100);
  } finally { await store.close(); }
});

async function failure() {
  const client = randomUUID(), subscription = randomUUID(), cycle = randomUUID();
  await admin.query("INSERT INTO public.clients(id,email,lifecycle_stage) VALUES($1,$2,'customer')", [client, `${client}@example.invalid`]);
  await admin.query("INSERT INTO public.subscriptions(id,client_id,cadence_days,next_cycle_at) VALUES($1,$2,28,now()+interval '90 days')", [subscription, client]);
  await admin.query("INSERT INTO public.subscription_cycles(id,subscription_id,scheduled_at,status) VALUES($1,$2,now(),'payment_pending')", [cycle, subscription]);
  const row = (await runtime.query(`SELECT public.dunning_lifecycle_open_case($1,$2::uuid,$3::uuid,$4::uuid,1,
    now()+interval '1 day','temporary','synthetic',now(),200,'XXX','subscription-payment-failed-1',NULL) AS result`,
  [`case:${cycle}`, subscription.toUpperCase(), cycle.toUpperCase(), client.toUpperCase()])).rows[0].result;
  // The inherited courtesy producer selects every future cycle. Capture that separate duty before this case's dunning assertions.
  await runtime.query("SELECT public.dunning_lifecycle_renewal_reminder_enqueue(100)");
  const store = createPostgresTransactionalDeliveryStore({ connectionString: runtimeUrl });
  try {
    const delivery = createTransactionalDelivery({ store, delivery: { async deliver(command) { return { deliveryReference: `fixture:${command.idempotencyKey}` }; } } });
    const reminders = (await runtime.query("SELECT id,subscription_id FROM public.subscription_reminder_ledger")).rows;
    for (const reminder of reminders) await delivery.send({ idempotencyKey: `subscription-notice:reminder:${reminder.id}`,
      recipientReference: `subscription:${reminder.subscription_id}`, templateReference: "subscription-renewal-upcoming" });
  } finally { await store.close(); }
  return { client, subscription, cycle, caseId: String(row.caseId), noticeId: String(row.notificationId) };
}
async function operatorCase() {
  const f = await failure(), operator = randomUUID();
  const order = await nativeNoticeOrder(admin, runtime, f.client);
  await admin.query("UPDATE public.commerce_orders SET subscription_cycle_id=$2 WHERE id=$1", [order.order, f.cycle]);
  await admin.query("INSERT INTO public.platform_human_principals(principal_id,email) VALUES($1,$2)", [operator, `${operator}@example.invalid`]);
  await admin.query("INSERT INTO public.platform_human_memberships(principal_id,role,membership_state,membership_provenance,membership_accepted_at) VALUES($1,'admin','active','legacy',now())", [operator]);
  await admin.query("INSERT INTO public.platform_communication_operators(principal_id,active) VALUES($1,true)", [operator]);
  return { ...f, operator, orderId: order.order };
}
async function notice(id: string) {
  return (await runtime.query("SELECT *,scheduled_at::text AS scheduled_text FROM public.subscription_dunning_notifications WHERE id=$1::uuid", [id.toUpperCase()])).rows[0];
}
async function protectedRows() {
  const rows: Record<string, unknown> = {};
  for (const table of ["commerce_orders", "commerce_settlement_intents", "payment_truth_events", "subscriptions", "subscription_cycles",
    "subscription_dunning_cases", "subscription_delivery_alignment_cases", "fulfillment_shipments", "fulfillment_inventory_reservations"]) {
    rows[table] = (await admin.query(`SELECT to_jsonb(t) AS row,xmin::text AS version FROM public.${table} t ORDER BY to_jsonb(t)::text`)).rows;
  }
  return rows;
}
function binding(zone: string, delivery: Delivery, extra: {
  bind?: NativeLifecycleMessagesOptions["bind"]; query?: QueryHook;
  isObsoleteCapture?: NativeLifecycleMessagesOptions["isObsoleteCapture"];
  dispatch?: NativeLifecycleMessagesOptions["dispatch"]; recovered?: NativeLifecycleMessagesOptions["recovered"];
  bindOperator?: NativeLifecycleMessagesOptions["bindOperator"];
} = {}) {
  return createPostgresLifecycleMessages({
    delivery, dispatch: extra.dispatch, recovered: extra.recovered, bindOperator: extra.bindOperator,
    isObsoleteCapture: extra.isObsoleteCapture,
    bind: extra.bind ?? (async value => ({ recipientReference: `client:${value.clientId}`, templateReference: value.templateSlug })),
    async withSession(work) {
      const db = await runtime.connect();
      try {
        await db.query("SELECT set_config('TimeZone',$1,false)", [zone]);
        return await work({ async query(sql, values = []) {
          // Every new predicate/finalizer receives uppercase UUIDs through the real driver.
          const uppercase = values.map(value => typeof value === "string" && uuid.test(value) ? value.toUpperCase() : value);
          const query = extra.query ? await extra.query(sql, uppercase) : { sql, values: uppercase };
          return db.query(query.sql, query.values);
        } });
      } finally { db.release(); }
    },
  });
}
const accepted: Delivery = {
  readReceipt: async () => null,
  send: async command => ({ state: "accepted", deliveryReference: `captured:${command.idempotencyKey}` }),
};

const context = { config: configurations.supplements!, actor: { operatorRef: randomUUID(), customerRef: null }, commandKey: randomUUID() };
function list(enabled = true, authorized = true, mode: "test" | "live" = "test") {
  return composeAdminPortalActions({ pool: runtime, sessions: createSessions(false), authorizeOperator: async () => authorized,
    ...(enabled ? { recoveryReporting: { pool: admin, scope: { installation: "fixture", provider: "sandbox", mode } } } : {}),
  })["operator.dunningList"]!;
}
async function report(page = 1, pageSize = 25, mode: "test" | "live" = "test") {
  const result = await list(true, true, mode)({ includeRecovery: true, page, pageSize }, context);
  if (!result.ok) throw new Error(result.code);
  return dunningListResult.parse(result.value).recovery!;
}
async function capture(f: Awaited<ReturnType<typeof sandboxRenewal>>, intent: string, prepareKey?: string) {
  const at = new Date().toISOString(), fingerprint = "e".repeat(64);
  const attempt = await call(admin, "payment_simulator_begin_attempt", [randomUUID(), intent, fingerprint, {}, at]);
  const observation = await call(admin, "payment_simulator_record_observation", [attempt.id, randomUUID(), fingerprint, "captured", at]);
  const key = randomUUID();
  return () => call(runtime, "subscription_retry_record_recovery", [f.operation, key, {
    ...positive(f, prepareKey, at), evidenceKey: "sandbox:" + observation.id, sourceKind: "accepted_event",
    sourceReference: observation.id, attemptRef: attempt.id, observedStatus: "captured", observedAt: at, payloadFingerprint: fingerprint,
  }]);
}

it("withdraws a claimed exhaustion notice when callbacks settle the same obligation during binding", async () => {
  const f = await sandboxRenewal(admin), original = await prepareOriginal(admin, f);
  const failed = await call(runtime, "subscription_retry_apply_failure", [f.operation, randomUUID(), decline(), { backoffHours: [] }]);
  const opened = await call(runtime, "subscription_retry_open_case", [f.operation, "failed", "/repair"]);
  await call(runtime, "dunning_lifecycle_issue_recovery_token", [opened.caseId, "f".repeat(64), "2099-01-01"]);
  expect(await report()).toMatchObject({ totalCount: 1, obligations: [{ obligationId: failed.id, state: "exhausted" }],
    pageTotals: [{ count: 1, cause: "transient", currency: "XXX", channel: "sandbox", amountMinor: "200", oldestAgeSeconds: expect.any(Number) }] });
  const sent: string[] = [];
  let outcomes: unknown[] = [];
  const worker = binding("UTC", { ...accepted, async send(command) {
    sent.push(command.templateReference);
    return accepted.send(command);
  } }, { async bind(value) {
    if (value.id === opened.notificationId) {
      const settle = await capture(f, original.settlementIntentId);
      outcomes = await Promise.all([settle(), settle()]);
    }
    return { recipientReference: value.clientId, templateReference: value.templateSlug };
  } });
  await worker.run();
  expect(outcomes).toEqual([expect.objectContaining({ state: "recovered" }), outcomes[0]]);
  expect(sent).toEqual([]);
  expect(await notice(opened.notificationId)).toMatchObject({ status: "skipped" });
  await worker.run();
  await worker.run();
  expect(sent).toEqual(["subscription-payment-recovered"]);
  expect(await report()).toMatchObject({ totalCount: 1, obligations: [{ obligationId: failed.id, orderId: original.orderId,
    operationId: f.operation, state: "recovered", amountMinor: "200", refundedMinor: null, afterRefundMinor: null }],
    pageTotals: [{ count: 1, state: "recovered", amountMinor: "200", oldestAgeSeconds: null }] });
  expect((await report(1, 25, "live")).pageTotals).toMatchObject([{ state: "unresolved", afterRefundMinor: null }]);
  expect((await runtime.query(`SELECT o.state,o.next_retry_at,
      (SELECT count(*)::int FROM public.subscription_retry_receipts WHERE obligation_id=o.id AND kind='recovery') AS recoveries,
      (SELECT count(*)::int FROM public.commerce_checkout_recovery_tokens WHERE order_id=o.order_id AND revoked_at IS NULL) AS links
    FROM public.subscription_retry_obligations o WHERE id=$1`, [failed.id])).rows)
    .toEqual([{ state: "recovered", next_retry_at: null, recoveries: 1, links: 0 }]);
});

it("reports one obligation per order across manual retry, cancellation and pending cases without granting authority", async () => {
  expect(await list(false)({ includeRecovery: true }, context)).toEqual({ ok: false, code: "starter_recovery_reporting_required" });
  expect(await list(true, false)({ includeRecovery: true }, context)).toEqual({ ok: false, code: "operator_required" });
  expect(await list()({ includeRecovery: true, provider: "sandbox" }, context)).toEqual({ ok: false, code: "starter_input_invalid" });
  const defaultList = await list()({}, context);
  expect(defaultList.ok).toBe(true);
  if (defaultList.ok) expect(defaultList.value).not.toHaveProperty("recovery");
  async function example(open = true, currency = "XXX", channel = "sandbox") {
    const seed = await seedRenewal(admin, 10, 1, randomUUID(), false, channel);
    const snapshot = { ...seed.snapshot, currency };
    const fingerprint = createHash("sha256").update(JSON.stringify(snapshot)).digest("hex");
    const f = await claimFixtureRenewal(admin, { ...seed, snapshot, fingerprint });
    const original = await prepareOriginal(admin, f);
    const failed = await call(runtime, "subscription_retry_apply_failure", [f.operation, randomUUID(), decline()]);
    if (open) await call(runtime, "subscription_retry_open_case", [f.operation, "failed", "/repair"]);
    return { ...f, original, failed };
  }
  const manual = await example(), cancelled = await example(), pending = await example(false);
  await example(true, "XTS");
  await example(true, "XXX", "fixture");
  const before = await report();
  expect(before.pageTotals.filter(item => item.state === "outstanding")).toEqual(expect.arrayContaining([
    expect.objectContaining({ channel: "sandbox", currency: "XXX", count: 2, amountMinor: "400" }),
    expect.objectContaining({ channel: "sandbox", currency: "XTS", count: 1, amountMinor: "200" }),
    expect.objectContaining({ channel: "fixture", currency: "XXX", count: 1, amountMinor: "200" }),
  ]));
  const key = `operator-dunning:${context.actor.operatorRef}:${manual.failed.id}:1`;
  await call(runtime, "subscription_retry_prepare", [manual.operation, key, request(manual), manual.failed.next_retry_at]);
  expect((await report()).obligations.find(item => item.operationId === manual.operation)?.state).toBe("unresolved");
  await (await capture(manual, manual.original.settlementIntentId, key))();
  expect(await call(runtime, "subscription_command_apply", [randomUUID(), cancelled.client, randomUUID(), cancelled.subscription,
    "cancel", {}, new Date().toISOString()])).toMatchObject({ status: "applied" });
  const current = await report();
  expect(current.obligations).toEqual(expect.arrayContaining([
    expect.objectContaining({ obligationId: manual.failed.id, state: "operator_assisted" }),
    expect.objectContaining({ obligationId: cancelled.failed.id, state: "cancelled" }),
    expect.objectContaining({ obligationId: pending.failed.id, state: "unresolved" }),
  ]));
  expect(current.pageTotals.reduce((sum, item) => sum + BigInt(item.amountMinor), 0n)).toBe(BigInt(current.totalCount) * 200n);
  const ids = (await Promise.all([report(1, 3), report(2, 3)])).flatMap(batch => batch.obligations.map(item => item.obligationId));
  expect(ids).toEqual(current.obligations.map(item => item.obligationId));
  expect(await report(100)).toEqual({ totalCount: current.totalCount, mode: "test", obligations: [], pageTotals: [] });
});

it.each([true, false])("backs off a delivery independently and suppresses customer-action dates with decision installed=%s", async installed => {
  const standalone = await failure();
  const f = await sandboxRenewal(admin);
  await prepareOriginal(admin, f);
  const failed = await call(runtime, "subscription_retry_apply_failure", [f.operation, randomUUID(), decline(0, new Date().toISOString(), "sca_required")]);
  const opened = await call(runtime, "subscription_retry_open_case", [f.operation, "failed", "/repair"]);
  expect(failed.next_retry_at).toBeNull();
  const messages: NativeLifecycleNotice[] = [];
  const worker = binding("UTC", { ...accepted, async send() {
    return { state: "failed", deliveryReference: null, retryable: true };
  } }, { async bind(value) {
    messages.push(value);
    return { recipientReference: value.clientId, templateReference: value.templateSlug };
  } });
  // Hide only the optional function to exercise the supported predecessor path.
  if (!installed) await admin.query("ALTER FUNCTION public.subscription_retry_decision RENAME TO fixture_hidden_decision");
  try { await worker.run(); }
  finally { if (!installed) await admin.query("ALTER FUNCTION public.fixture_hidden_decision RENAME TO subscription_retry_decision"); }
  expect(messages.find(item => item.id === standalone.noticeId)?.payload.nextRetryAt).toBeTruthy();
  const mailed = await notice(opened.notificationId);
  expect(mailed).toMatchObject({ status: "queued", attempt_count: 1 });
  expect(mailed.scheduled_at.getTime()).toBeGreaterThanOrEqual(Date.parse(failed.failed_at));
  const rendered = messages.find(item => item.id === opened.notificationId);
  expect(rendered?.payload.failureClass).toBe("sca_required");
  expect(rendered?.payload.nextRetryAt).toBeUndefined();
  expect(mailed.payload.nextRetryAt ?? null).toBeNull();
  expect(await call(runtime, "subscription_retry_read", [f.operation])).toMatchObject({
    next_retry_at: failed.next_retry_at, attempt_sequence: 0, retry_attempt: 1,
  });
});

// A rung recorded through the sandbox lane, optionally carried by the historical webhook reason.
async function sandboxRung(reason = "declined") {
  const f = await sandboxRenewal(admin), original = await prepareOriginal(admin, f);
  const failed = await call(runtime, "subscription_retry_apply_failure", [f.operation, randomUUID(),
    { ...decline(0, new Date().toISOString(), "soft_retryable"), reason }]);
  const opened = await call(runtime, "subscription_retry_open_case", [f.operation, "failed", "/repair"]);
  const o = await call(runtime, "subscription_retry_read", [f.operation]);
  return { f: { ...f, original }, failed, caseId: String(opened.caseId), notificationId: String(opened.notificationId),
    obligation: String(o.id), intent: String(original.settlementIntentId) };
}
// A rung recorded through the provider control port, so the decision replays a real failed attempt.
async function providerRung(failureClass: "soft_retryable" | "hard_do_not_retry") {
  const f = await renewal(admin, 10, 1, randomUUID(), true), at = AT;
  await call(admin, "fulfillment_reserve_subscription_renewal", [f.operation, f.token, 900, at]);
  const original = await call(admin, "commerce_prepare_subscription_renewal", [f.operation, f.token, at]);
  const intent = String(original.settlementIntentId);
  const cycle = (await admin.query("SELECT subscription_cycle_id FROM public.commerce_orders WHERE id=$1", [original.orderId])).rows[0].subscription_cycle_id;
  const control = createPostgresProviderPaymentControlPort(admin, { dunningTemplateSlug: "failed", recoveryUrlPath: "/repair", recoveryTemplateSlug: "recovered" });
  await control.createIntent({ idempotencyKey: `provider:${intent}`, targetKind: "subscription_cycle", orderId: original.orderId,
    subscriptionId: f.subscription, subscriptionCycleId: cycle, amountMinor: 200, currency: "XXX", metadata: {}, channelKey: "fixture", at });
  const prepared = await control.prepareProviderAttempt({ idempotencyKey: `prepare:${intent}`, paymentIntentId: intent, provider: "card_rail",
    providerIdempotencyKey: `provider:${intent}`, providerRequestFingerprint: "f".repeat(64), providerFlow: "off_session_payment", paymentMethodRef: "method-primary", requestPayload: {} });
  const external = `provider-attempt:${prepared.paymentAttemptId}`;
  await control.finalizeProviderAttempt({ idempotencyKey: `finalize:${intent}`, paymentIntentId: intent, paymentAttemptId: prepared.paymentAttemptId,
    providerIdempotencyKey: `provider:${intent}`, providerRequestFingerprint: "f".repeat(64), providerAttemptId: external,
    providerSessionId: null, attemptStatus: "processing", nextActionKind: null, requestPayload: {}, responsePayload: {} });
  await call(admin, "commerce_acknowledge_subscription_renewal_attempt", [f.operation, f.fingerprint, external, at]);
  await control.applyPaymentResult({ idempotencyKey: `result:${intent}`, paymentIntentId: intent, paymentEventId: null,
    resultStatus: "failed", occurredAt: at, failureReason: "declined", failureClass });
  const opened = await call(runtime, "subscription_retry_open_case", [f.operation, "failed", "/repair"]);
  const o = await call(runtime, "subscription_retry_read", [f.operation]);
  return { caseId: String(opened.caseId), notificationId: String(opened.notificationId), obligation: String(o.id), intent,
    attempt: String(prepared.paymentAttemptId) };
}
type Rung = { caseId: string; notificationId: string; obligation: string; intent: string };
const historyGap = async (rung: Rung) => {
  await admin.query("UPDATE public.subscription_retry_receipts SET attempt_sequence=7 WHERE obligation_id=$1 AND kind='failure'", [rung.obligation]);
  return rung;
};
// A verified success webhook for the intent that matched no attempt row.
const verifiedSuccess = async (rung: Rung) => {
  await admin.query(`INSERT INTO public.payment_provider_attempt_evidence(provider,provider_event_id,event_type,settlement_intent_id,signature_verified,received_via)
    VALUES('card_rail',$2,'payment.succeeded',$1,true,'webhook')`, [rung.intent, `evt_${randomUUID()}`]);
  return rung;
};

// Only a reconcile cause that confirms the failure, with no success evidence, lets the operator failure notice through.
it.each([
  ["prepared", "a prepared next rung", async () => {
    const rung = await sandboxRung();
    await call(runtime, "subscription_retry_prepare", [rung.f.operation, `operator-dunning:${randomUUID()}`, request(rung.f), rung.failed.next_retry_at]);
    return rung;
  }, "skipped"],
  ["attempt_history_gap", "a gap in the failure history", async () => historyGap(await sandboxRung()), "sent"],
  ["payment_outcome_unconfirmed", "a failure naming an unknown attempt", async () => {
    const rung = await sandboxRung();
    await admin.query("UPDATE public.subscription_retry_receipts SET input=input||jsonb_build_object('paymentAttemptId',gen_random_uuid()) WHERE obligation_id=$1 AND kind='failure'", [rung.obligation]);
    return rung;
  }, "skipped"],
  ["failure_evidence_inconsistent", "an attempt whose class contradicts the receipt", async () => {
    const rung = await providerRung("soft_retryable");
    await admin.query("UPDATE public.payment_provider_attempts SET failure_class='indeterminate' WHERE id=$1", [rung.attempt]);
    return rung;
  }, "skipped"],
  ["legacy_carrier", "a webhook failure recorded without its attempt", async () => sandboxRung("provider_webhook_failed"), "sent"],
  // The cause admits the operator failure notice, but this exhausted rung has no retry date for it.
  ["refused_method_unknown", "a definite refusal whose attempt names no method", async () => {
    const rung = await providerRung("hard_do_not_retry");
    await admin.query("UPDATE public.payment_provider_attempts SET request_payload=request_payload-'paymentMethodRef' WHERE id=$1", [rung.attempt]);
    return rung;
  }, "skipped"],
  ["payment_outcome_unconfirmed", "a history gap with verified success evidence", async () => verifiedSuccess(await historyGap(await sandboxRung())), "skipped"],
  ["payment_outcome_unconfirmed", "a legacy carrier with verified success evidence", async () => verifiedSuccess(await sandboxRung("provider_webhook_failed")), "skipped"],
] as const)("keeps the customer failure notice closed for reconcile %s from %s and gates the operator notice by its cause", async (reason, _title, arrange, operatorStatus) => {
  const recipient = randomUUID();
  await admin.query("INSERT INTO public.notification_recipients(id,email,notification_type) VALUES($1,$2,'commerce_payment_critical')", [recipient, `${recipient}@example.invalid`]);
  try {
    const rung = await arrange();
    expect(await call(admin, "subscription_retry_decision", [rung.obligation, new Date().toISOString()])).toEqual({ route: "reconcile", reconcileReason: reason });
    const rows = (await admin.query(`SELECT id::text,recipient_kind,notification_kind FROM public.subscription_dunning_notifications
      WHERE case_id=$1 AND (recipient_kind='customer' OR operator_recipient_ref=$2)`, [rung.caseId, recipient])).rows;
    const operators = rows.filter(row => row.recipient_kind === "operator" && row.notification_kind === "payment_failed");
    expect(operators).toHaveLength(1);
    expect(rows.map(row => row.id)).toContain(rung.notificationId);
    const customers: string[] = [], operatorBound: string[] = [];
    await binding("UTC", accepted, {
      async bind(value) { customers.push(value.id); return { recipientReference: value.clientId, templateReference: value.templateSlug }; },
      async bindOperator(value) { operatorBound.push(value.notificationId); return { recipientReference: `operator:${recipient}`, templateReference: value.templateSlug }; },
    }).run();
    for (const row of rows.filter(item => item !== operators[0])) {
      expect(customers).not.toContain(row.id);
      expect(operatorBound).not.toContain(row.id);
      expect(await notice(row.id)).toMatchObject({ status: "skipped" });
    }
    expect(operatorBound.includes(operators[0].id)).toBe(operatorStatus === "sent");
    expect(await notice(operators[0].id)).toMatchObject({ status: operatorStatus });
  } finally {
    await admin.query("UPDATE public.notification_recipients SET active=false WHERE id=$1", [recipient]);
  }
});

it("withdraws the original exhaustion alert when the replacement fails on the same case", async () => {
  const f = await sandboxRenewal(admin), original = await prepareOriginal(admin, f);
  const at = new Date().toISOString();
  await call(runtime, "subscription_retry_apply_failure", [f.operation, randomUUID(), decline(0, at, "hard_do_not_retry")]);
  const open = () => call(runtime, "subscription_retry_open_case", [f.operation, "failed", "/repair"]);
  const first = await open();
  expect(await notice(first.notificationId)).toMatchObject({ notification_kind: "payment_expired", status: "queued" });
  const hash = "b".repeat(64);
  await call(runtime, "dunning_lifecycle_issue_recovery_token", [first.caseId, hash, "2099-01-01"]);
  const token = (await admin.query("SELECT id FROM public.commerce_checkout_recovery_tokens WHERE token_hash=$1", [hash])).rows[0];
  await admin.query("INSERT INTO public.subscription_method_states(subscription_id,health_state) VALUES($1,'healthy')", [f.subscription]);
  const auth = await call(runtime, "subscription_retry_authorize_recovery", [f.operation, token.id, "method-1", "repair", at]);
  await call(runtime, "subscription_retry_schedule_recovery", [f.operation, randomUUID(), auth.id, at]);
  await call(runtime, "subscription_retry_prepare", [f.operation, randomUUID(), request({ ...f, original }), at]);
  await call(runtime, "subscription_retry_apply_failure", [f.operation, randomUUID(), decline(1, at, "sca_required"), { backoffHours: [] }]);
  expect(await open()).toMatchObject({ notificationId: expect.not.stringMatching(first.notificationId), retryAttempt: 2 });
  const bound: string[] = [];
  await binding("UTC", accepted, { async bind(value) {
    bound.push(value.id);
    return { recipientReference: value.clientId, templateReference: value.templateSlug };
  } }).run();
  expect(bound).not.toContain(first.notificationId);
  expect(await notice(first.notificationId)).toMatchObject({ status: "skipped" });
});

it.each(["replay", "replay expired", "lost reply", "paid", "changed address", "revoked link", "consent", "wrong mailbox", "disconnected", "exhausted", "manual", "manual after claim"])(
  "guards renewal mailbox delivery after claiming the send · %s", async scenario => {
    const f = await sandboxRenewal(admin), original = await prepareOriginal(admin, f);
    await call(runtime, "subscription_retry_apply_failure", [f.operation, randomUUID(), decline(0, new Date().toISOString()),
      ...(["exhausted", "replay expired"].includes(scenario) ? [{ backoffHours: [] }] : [])]);
    const opened = await call(runtime, "subscription_retry_open_case", [f.operation, "failed", "/repair"]);
    const key = `subscription-notice:dunning:${opened.notificationId}`;
    const makeManual = async () => {
      await admin.query(`UPDATE public.subscription_retry_obligations SET cycle_snapshot=jsonb_set(cycle_snapshot,
        '{pricingSnapshot}',coalesce(cycle_snapshot->'pricingSnapshot','{}')||'{"pricingMode":"net_fixed"}')
        WHERE renewal_operation_id=$1`, [f.operation]);
    };
    if (scenario === "manual") await makeManual();
    const directory = `.context/scratch/v/mail-${randomUUID()}`;
    const store = createPostgresTransactionalDeliveryStore({ connectionString: runtimeUrl });
    const recipient = `${f.client}@example.invalid`;
    const inbox = createInMemoryEmailTransport();
    const env = { OPENLUP_EMAIL_MODE: "test", OPENLUP_EMAIL_FROM: "sender@example.test", OPENLUP_EMAIL_API_KEY: "synthetic",
      OPENLUP_EMAIL_TEST_RECIPIENT: scenario === "wrong mailbox" ? "other@example.test" : recipient };
    let claims = 0;
    const settle = async () => (await capture(f, original.settlementIntentId))();
    const email = createStoreEmailDelivery({ env, receipts: { ...store, async recordFailed(input) {
      const result = await store.recordFailed(input);
      if (input.errorCode === "email_delivery_unknown" && ++claims === 1) {
        if (scenario === "paid") await settle();
        if (scenario === "manual after claim") await makeManual();
        if (scenario === "changed address") await admin.query("UPDATE public.clients SET email=$2 WHERE id=$1", [f.client, "changed@example.invalid"]);
        if (scenario === "consent") await admin.query(`INSERT INTO public.communication_recipient_consents
          (recipient_fingerprint,purpose,state) VALUES($1,'subscription_dunning','denied')`, [createHash("sha256").update(recipient).digest("hex")]);
        if (scenario === "revoked link") await admin.query("UPDATE public.commerce_checkout_recovery_tokens SET revoked_at=now() WHERE order_id=$1", [original.orderId]);
      }
      return result;
    } }, createTransport: policy => scenario === "disconnected" ? null : createGuardedEmailTransport({
      policy, providerKind: "synthetic", async send(message) {
        const result = await inbox.send(message);
        if (scenario === "lost reply") throw new Error("no reply");
        return result;
      },
    }) });
    const attempt = (interrupt = false, channel = email) => createLifecycleNoticeHost({ config: context.config, publicOrigin: "http://localhost:4319",
      email: channel, capture: createPrivateCapture(directory), receipts: { ...store, async recordAccepted(input) {
        if (interrupt && input.idempotencyKey === key) throw new Error("interrupted");
        return store.recordAccepted(input);
      } }, async withTransaction(work) {
        const db = await runtime.connect();
        try { await db.query("BEGIN"); const result = await work(db); await db.query("COMMIT"); return result; }
        catch (error) { await db.query("ROLLBACK"); throw error; }
        finally { db.release(); }
      },
    });
    const run = (host = attempt()) => binding("UTC", host.delivery, host).run();
    try {
      const interrupted = scenario.startsWith("replay");
      await run(attempt(interrupted));
      const expected = interrupted || scenario === "lost reply" || scenario === "exhausted";
      expect(inbox.sent.length).toBe(expected ? 1 : 0);
      expect(claims).toBe(["wrong mailbox", "disconnected", "manual"].includes(scenario) ? 0 : 1);
      if (scenario.startsWith("manual")) {
        expect((await runtime.query(`SELECT public.subscription_retry_decision(id,now())->>'route' AS route
          FROM public.subscription_retry_obligations WHERE renewal_operation_id=$1`, [f.operation])).rows[0].route).toBe("manual");
        expect((await email.read(key))?.state).toBe(scenario === "manual" ? undefined : "refused");
      }
      if (scenario === "manual") {
        expect((await notice(opened.notificationId)).status).toBe("skipped");
        expect((await runtime.query("SELECT id FROM public.commerce_checkout_recovery_tokens WHERE order_id=$1", [original.orderId])).rows).toHaveLength(0);
      }
      if (expected) expect(inbox.sent[0]!.text?.includes("token=")).toBe(true);
      if (interrupted) {
        expect(await store.readReceipt(key)).toBeNull();
        expect((await email.read(key))?.state).toBe("accepted");
        await settle();
        const changed = createStoreEmailDelivery({ receipts: store, env: { ...env, OPENLUP_EMAIL_FROM: "other@example.test" },
          createTransport: policy => createGuardedEmailTransport({ policy, providerKind: "synthetic", send: message => inbox.send(message) }) });
        await expect(attempt(false, changed).delivery.readReceipt(key)).rejects.toThrow("starter_notice_identity_unavailable");
        expect(await store.readReceipt(key)).toBeNull();
        // Settlement withdraws an in-flight payment_failed. A receipt read still
        // repairs the missing acknowledgement without reopening that notice.
        if (scenario === "replay") expect((await attempt().delivery.readReceipt(key))?.state).toBe("accepted");
      }
      await admin.query("UPDATE public.subscription_dunning_notifications SET lease_expires_at=now()-interval '1 second' WHERE id=$1 AND status='sending'", [opened.notificationId]);
      await run();
      if (scenario === "paid" || interrupted) {
        const recovered = inbox.sent.filter(message => !message.text?.includes("token="));
        expect(recovered.length).toBe(1);
      }
      expect(inbox.sent.filter(message => message.text?.includes("token=")).length).toBe(expected ? 1 : 0);
      if (scenario === "lost reply") expect((await email.read(key))?.state).toBe("unknown");
      if (interrupted || scenario === "exhausted") {
        expect((await notice(opened.notificationId)).status).toBe(scenario === "replay" ? "skipped" : "sent");
        expect((await store.readReceipt(key))?.deliveryReference).toBe((await email.read(key))?.deliveryReference);
      } else expect((await store.readReceipt(key))?.state).not.toBe("accepted");
    } finally { await store.close(); await rm(directory, { recursive: true, force: true }); }
  },
);

it("refuses a saved retry promise on lease reclaim if the method has become unavailable", async () => {
  const f = await sandboxRenewal(admin);
  await prepareOriginal(admin, f);
  await call(runtime, "subscription_retry_apply_failure", [f.operation, randomUUID(), decline(0, new Date().toISOString())]);
  const { notificationId } = await call(runtime, "subscription_retry_open_case", [f.operation, "failed", "/repair"]);
  const key = `subscription-notice:dunning:${notificationId}`, directory = `.context/scratch/v/repair-${randomUUID()}`;
  const receipts = createPostgresTransactionalDeliveryStore({ connectionString: runtimeUrl });
  const capture = createPrivateCapture(directory);
  const host = () => createLifecycleNoticeHost({ config: context.config, publicOrigin: "http://localhost:4319", capture, receipts,
    async withTransaction(work) {
      const db = await runtime.connect();
      try { await db.query("BEGIN"); const result = await work(db); await db.query("COMMIT"); return result; }
      catch (error) { await db.query("ROLLBACK"); throw error; }
      finally { db.release(); }
    },
  });
  const reclaim = async () => {
    await admin.query("UPDATE public.subscription_dunning_notifications SET lease_expires_at=now()-interval '1 second' WHERE id=$1", [notificationId]);
    const restarted = host();
    await binding("UTC", restarted.delivery, restarted).run();
  };
  try {
    const initial = host();
    await binding("UTC", { ...initial.delivery, async send() { throw new Error("interrupted"); } }, initial).run();
    const artifact = await capture.read(key);
    const copy = context.config.renewal.notices;
    expect(JSON.stringify(artifact).includes(copy.copy[copy.locale].retry)).toBe(true);
    await admin.query("INSERT INTO public.subscription_method_states(subscription_id,health_state) VALUES($1,'method_missing')", [f.subscription]);
    await reclaim();
    expect(await receipts.readReceipt(key)).toBeNull();
    expect(await notice(notificationId)).toMatchObject({ status: "sending", attempt_count: 2 });
    await admin.query("UPDATE public.subscription_method_states SET health_state='healthy' WHERE subscription_id=$1", [f.subscription]);
    await reclaim();
    expect(await receipts.readReceipt(key)).toMatchObject({ state: "accepted" });
    expect(JSON.stringify(await capture.read(key)) === JSON.stringify(artifact)).toBe(true);
  } finally { await receipts.close(); await rm(directory, { recursive: true, force: true }); }
});

// The longest case waits 4.1 seconds; the measured full matrix takes 18.43 seconds. Each case has a 30-second budget.
describe.each(["UTC", "Etc/GMT-9", "Etc/GMT+5"])("native notice policy in %s", zone => {
  it("delivers an owner-issued operator precondition through restricted routing, capture and receipt replay", async () => {
    const f = await operatorCase();
    const operator = f.operator;
    for (const [rung, template] of [[2, "subscription-payment-failed-2"], [3, "subscription-payment-failed-3"]]) {
      await runtime.query("SELECT public.dunning_lifecycle_queue_notice($1::uuid,'payment_failed',$2,$3::integer,NULL)", [f.caseId.toUpperCase(), template, rung]);
    }
    await admin.query("UPDATE public.subscription_dunning_notifications SET created_at='2026-01-01',status='sent' WHERE case_id=$1", [f.caseId]);
    await admin.query("UPDATE public.subscription_dunning_notifications SET created_at='2025-01-01' WHERE id=$1", [f.noticeId]);
    const source = (await runtime.query("SELECT * FROM public.subscription_dunning_notifications WHERE case_id=$1 AND recipient_kind='customer' AND notification_kind='payment_failed' ORDER BY created_at DESC,id DESC LIMIT 1", [f.caseId])).rows[0];
    // Precondition only: the owner executes the real operator routine. This does not establish runtime issuance.
    const authority = createPostgresOperatorAuthority({ async run(work) {
      const db = await admin.connect();
      try { await db.query("BEGIN"); const result = await work(db); await db.query("COMMIT"); return result; }
      catch (error) { await db.query("ROLLBACK"); throw error; }
      finally { db.release(); }
    } }, { operatorId: operator.toUpperCase(), now: () => Date.now(), recoveryPath: () => "/account/recovery" });
    const command = { operatorId: operator.toUpperCase(), subjectId: f.client.toUpperCase(), caseId: f.caseId.toUpperCase(), idempotencyKey: `operator:${randomUUID()}` };
    expect((await authority.issueRecovery(command)).outcome).toBe("issued");
    const repair = (await runtime.query("SELECT * FROM public.subscription_dunning_notifications WHERE case_id=$1 AND notification_kind='payment_recovery'", [f.caseId])).rows[0];
    expect(repair.template_slug).toBe("payment_recovery");
    expect(source.retry_attempt).not.toBe(repair.retry_attempt);
    const seen: NativeLifecycleNotice[] = [];
    const store = createPostgresTransactionalDeliveryStore({ connectionString: runtimeUrl });
    const captureRoot = `.context/scratch/v/operator-captured/${randomUUID()}`;
    await mkdir(captureRoot, { recursive: true, mode: 0o700 });
    const capturePath = `${captureRoot}/message.json`;
    let captures = 0;
    const delivery = createTransactionalDelivery({ store, delivery: { async deliver(value) {
      const body = JSON.stringify({ template: value.templateReference, subject: "Payment needs attention", body: "Service continues." });
      await writeFile(capturePath, body, { flag: "wx", mode: 0o600 }); captures++;
      expect(JSON.parse(await readFile(capturePath, "utf8"))).toMatchObject({ template: source.template_slug });
      return { deliveryReference: `captured:${value.idempotencyKey}` };
    } } });
    const run = binding(zone, { send: delivery.send, readReceipt: store.readReceipt }, { async bind(value) {
      seen.push({ ...value, recoveryUrlPath: value.recoveryUrlPath ? createHash("sha256").update(value.recoveryUrlPath).digest("hex") : null });
      return { recipientReference: `client:${value.clientId}`, templateReference: value.templateSlug };
    } });
    const before = await protectedRows();
    try {
      expect((await run.run()).sent).toBe(1);
      expect(seen).toEqual([expect.objectContaining({ id: repair.id, kind: "payment_recovery", clientId: f.client,
        messageKey: `subscription-notice:dunning:${repair.id}`, templateSlug: source.template_slug, payload: source.payload,
        recoveryUrlPath: createHash("sha256").update(String(repair.recovery_url_path)).digest("hex") })]);
      expect((await notice(repair.id)).status).toBe("sent");
      expect(await store.readReceipt(`subscription-notice:dunning:${repair.id}`)).toMatchObject({ state: "accepted" });
      expect((await authority.issueRecovery(command)).outcome).toBe("replayed");
      await run.run(); expect(seen).toHaveLength(1); expect(captures).toBe(1);
      expect(await protectedRows()).toEqual(before);
    } finally { await store.close(); }
  }, 30_000);

  // The shared lock and conflict completion admits the operator receipt lock on the restricted runtime.
  it("issues operator recovery through the restricted runtime with one command, notice and token", async () => {
    const f = await operatorCase(), key = `operator-recovery:${randomUUID()}`, token = createHash("sha256").update(key).digest("hex");
    const counts = async () => (await admin.query(`SELECT
      (SELECT count(*)::int FROM public.customer_recovery_commands WHERE idempotency_key=$1) AS commands,
      (SELECT count(*)::int FROM public.subscription_dunning_notifications WHERE case_id=$2::uuid AND notification_kind='payment_recovery') AS notices,
      (SELECT count(*)::int FROM public.commerce_checkout_recovery_tokens WHERE order_id=$3::uuid) AS tokens`,
    [key, f.caseId, f.orderId])).rows[0];
    expect(await counts()).toEqual({ commands: 0, notices: 0, tokens: 0 });
    const issue = async () => (await runtime.query(`SELECT public.customer_support_issue_recovery($1::uuid,$2::uuid,$3::uuid,$4,$5,$6,
      clock_timestamp()+interval '1 day','/account/recovery') AS result`,
    [f.operator.toUpperCase(), f.client.toUpperCase(), f.caseId.toUpperCase(), key, "a".repeat(64), token])).rows[0].result;
    const issued = await issue();
    expect(issued).toMatchObject({ outcome: "issued" });
    expect(await counts()).toEqual({ commands: 1, notices: 1, tokens: 1 });
    expect(await issue()).toEqual({ ...issued, outcome: "replayed" });
    expect(await counts()).toEqual({ commands: 1, notices: 1, tokens: 1 });
  }, 30_000);

  it("refuses a missing source before recipient lookup or binding with a sanitized terminal skip", async () => {
    const f = await failure();
    const id = (await runtime.query("SELECT public.dunning_lifecycle_queue_notice($1::uuid,'payment_recovery','payment_recovery',1,NULL) AS id", [f.caseId.toUpperCase()])).rows[0].id;
    await admin.query("DELETE FROM public.subscription_dunning_notifications WHERE notification_kind='payment_failed'");
    expect(await binding(zone, accepted, { bind: async () => { throw new Error("unexpected bind"); } }).run()).toMatchObject({ skipped: 1, failed: 0 });
    expect(await notice(id)).toMatchObject({ status: "skipped", error: "notice_source_unavailable" });
  }, 30_000);

  it("requeues returned transient and unspecified failures at two SQL-clock seconds, but makes final failure unclaimable", async () => {
    const parcel = await parcelFixture(admin);
    // Synthetic pre-existing alignment obligation for conservation, with default admission policy retained.
    await admin.query(`INSERT INTO public.subscription_delivery_alignment_cases(shipment_id,predecessor_order_id,
      subscription_id,predecessor_cycle_id,predecessor_cycle_number,captured_mode,state,evidence_kind)
      VALUES($1,$2,$3,$4,1,'protect','protected','fulfillment_exception')`,
    [parcel.shipment, parcel.order, parcel.subscription, parcel.cycle]);
    await admin.query("UPDATE public.subscriptions SET next_cycle_at=now()+interval '90 days'");
    const f = await failure(), before = await protectedRows();
    let sends = 0;
    const run = binding(zone, { readReceipt: async () => null, send: async () => {
      sends++; return sends <= 2 ? { state: "failed", deliveryReference: null, ...(sends === 1 ? { retryable: true } : {}) }
        : { state: "accepted", deliveryReference: "captured:retry" };
    } }, { dispatch: { leaseSeconds: 7, maxAttempts: 4, transientBackoffSeconds: 2 } });
    for (let attempt = 0; attempt < 2; attempt++) {
      const start = (await runtime.query("SELECT clock_timestamp() AS at")).rows[0].at;
      expect(await run.run()).toMatchObject({ requeued: 1, failed: 0 });
      const row = await notice(f.noticeId);
      expect(row).toMatchObject({ status: "queued", attempt_count: attempt + 1, claim_token: null });
      expect((await runtime.query("SELECT $1::timestamptz >= $2::timestamptz+interval '2 seconds' AS delayed", [row.scheduled_text, start])).rows[0].delayed).toBe(true);
      expect((await runtime.query("SELECT * FROM public.subscription_dunning_claim_batch(100,7,4)")).rows).toEqual([]);
      await runtime.query("SELECT pg_sleep(2.05)");
    }
    expect(await run.run()).toMatchObject({ sent: 1 });
    expect(sends).toBe(3);
    expect(await protectedRows()).toEqual(before);
    const final = await failure();
    const beforeFinal = await protectedRows();
    expect(await binding(zone, { readReceipt: async () => null, send: async () => ({ state: "failed", deliveryReference: null, retryable: false }) }).run()).toMatchObject({ failed: 1, requeued: 0 });
    expect(await notice(final.noticeId)).toMatchObject({ status: "failed", error: "notice_delivery_rejected" });
    expect((await runtime.query("SELECT * FROM public.subscription_dunning_claim_batch(100,7,4)")).rows).toEqual([]);
    expect(await protectedRows()).toEqual(beforeFinal);
  }, 30_000);

  it("passes nondefault lease and attempt ceiling to SQL and rejects both stale finalizers after takeover", async () => {
    const f = await failure();
    await binding(zone, accepted, { dispatch: { leaseSeconds: 7, maxAttempts: 2 }, bind: async () => { throw new Error("synthetic bind fault"); } }).run();
    const first = await notice(f.noticeId);
    expect(first.status).toBe("sending");
    expect((await runtime.query("SELECT extract(epoch FROM lease_expires_at-updated_at)::int AS lease FROM public.subscription_dunning_notifications WHERE id=$1", [f.noticeId])).rows[0].lease).toBe(7);
    await admin.query("UPDATE public.subscription_dunning_notifications SET lease_expires_at=now()-interval '1 second' WHERE id=$1", [f.noticeId]);
    const second = (await runtime.query("SELECT * FROM public.subscription_dunning_claim_batch(100,7,2)")).rows[0];
    expect(second.claim_token).not.toBe(first.claim_token);
    expect((await runtime.query("SELECT public.subscription_dunning_mark_sent($1::uuid,$2::uuid,'captured:stale') AS ok", [f.noticeId.toUpperCase(), first.claim_token.toUpperCase()])).rows[0].ok).toBe(false);
    expect((await runtime.query("SELECT public.subscription_dunning_mark_result($1::uuid,$2::uuid,'queued','stale',now()) AS ok", [f.noticeId.toUpperCase(), first.claim_token.toUpperCase()])).rows[0].ok).toBe(false);
    await admin.query("UPDATE public.subscription_dunning_notifications SET lease_expires_at=now()-interval '1 second' WHERE id=$1", [f.noticeId]);
    let binds = 0;
    expect(await binding(zone, accepted, { dispatch: { maxAttempts: 2 }, bind: async () => { binds++; throw new Error("unexpected bind"); } }).run()).toMatchObject({ sent: 0, failed: 0 });
    expect(binds).toBe(0);
    expect((await notice(f.noticeId)).attempt_count).toBe(2);
  }, 30_000);

  it.each(["read", "bind", "send", "acceptance_ack", "finalize"] as const)("keeps a thrown %s error sending and reconciles accepted history before binding", async fault => {
    const f = await failure();
    const store = createPostgresTransactionalDeliveryStore({ connectionString: runtimeUrl });
    const captureRoot = `.context/scratch/v/captured/${randomUUID()}`;
    await mkdir(captureRoot, { recursive: true, mode: 0o700 });
    let captures = 0, broken = true;
    const deliver = createTransactionalDelivery({ store, delivery: { async deliver(command: Command) {
      const path = `${captureRoot}/${createHash("sha256").update(command.idempotencyKey).digest("hex")}.json`;
      const body = JSON.stringify({ template: command.templateReference, body: "Payment needs attention. Service continues." });
      try { await writeFile(path, body, { flag: "wx", mode: 0o600 }); captures++; }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; expect(await readFile(path, "utf8")).toBe(body); }
      if (fault === "send" && broken) { broken = false; throw new Error("synthetic lost capture acknowledgement"); }
      return { deliveryReference: `captured:${command.idempotencyKey}` };
    } } });
    const before = await protectedRows();
    try {
      const run = binding(zone, { async send(command) {
        const receipt = await deliver.send(command);
        if (fault === "acceptance_ack" && broken) { broken = false; throw new Error("synthetic accepted acknowledgement fault"); }
        return receipt;
      }, async readReceipt(key) {
        if (fault === "read" && broken) { broken = false; throw new Error("synthetic receipt read fault"); }
        return store.readReceipt(key);
      } }, {
        async bind(value) {
          if (fault === "bind" && broken) { broken = false; throw new Error("synthetic bind fault"); }
          return { recipientReference: `client:${value.clientId}`, templateReference: value.templateSlug };
        },
        async query(sql, values) {
          if (fault === "finalize" && broken && sql.includes("subscription_dunning_mark_sent")) { broken = false; throw new Error("synthetic finalization fault"); }
          return { sql, values };
        },
      });
      expect((await run.run()).failed).toBe(1);
      expect((await notice(f.noticeId)).status).toBe("sending");
      await admin.query("UPDATE public.subscription_dunning_notifications SET lease_expires_at=now()-interval '1 second' WHERE id=$1", [f.noticeId]);
      // A new binding/process-equivalent instance shares only the durable capture and receipt.
      const resumed = binding(zone, { send: deliver.send, readReceipt: store.readReceipt }, {
        bind: ["finalize", "acceptance_ack"].includes(fault) ? async () => { throw new Error("accepted receipt must precede bind"); } : undefined,
      });
      expect(await resumed.run()).toMatchObject(["finalize", "acceptance_ack"].includes(fault) ? { replayed: 1 } : { sent: 1 });
      expect((await notice(f.noticeId)).status).toBe("sent");
      await resumed.run(); expect(captures).toBe(1);
      expect(await protectedRows()).toEqual(before);
    } finally { await store.close(); }
  }, 30_000);

  it("bounds unreceipted recovery by current case truth and one-hour recency while reconciling old accepted history", async () => {
    const recent = await failure(), old = await failure(), changed = await failure(), acknowledged = await failure();
    const ids: string[] = [];
    for (const f of [recent, old, changed, acknowledged]) {
      const result = (await runtime.query("SELECT public.dunning_lifecycle_record_recovery($1::uuid,now(),'subscription-payment-recovered') AS result", [f.caseId.toUpperCase()])).rows[0].result;
      ids.push(String(result.notificationId));
    }
    await admin.query("UPDATE public.subscription_dunning_cases SET recovered_at=now()-interval '2 hours' WHERE id=ANY($1::uuid[])", [[old.caseId, acknowledged.caseId]]);
    await admin.query("UPDATE public.subscription_dunning_cases SET status='open',recovered_at=NULL WHERE id=$1", [changed.caseId]);
    const seen: string[] = [];
    const run = binding(zone, { async readReceipt(key) {
      return key.endsWith(ids[3]!) ? { state: "accepted", deliveryReference: "captured:old" } : null;
    }, async send(command) { seen.push(command.idempotencyKey); return { state: "accepted", deliveryReference: "captured:recent" }; } }, { recovered: { windowSeconds: 3600 } });
    const before = await protectedRows();
    expect(await run.run()).toMatchObject({ sent: 1, skipped: 2, replayed: 1 });
    expect(seen).toEqual([`subscription-notice:dunning:${ids[0]}`]);
    for (const id of [ids[1]!, ids[2]!]) expect(await notice(id)).toMatchObject({ status: "skipped", error: "notice_recovery_ineligible" });
    await run.run(); expect(seen).toHaveLength(1);
    expect(await protectedRows()).toEqual(before);
  }, 30_000);

  it("includes the exact SQL timestamp cutoff and excludes one microsecond earlier", async () => {
    const inside = await failure(), outside = await failure();
    // Sample the real SQL clock once, then hold that comparison instant through the executor.
    const sampled = (await runtime.query("SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"') AS at")).rows[0].at;
    await runtime.query("SELECT public.dunning_lifecycle_record_recovery($1::uuid,$2::timestamptz-interval '1 hour','subscription-payment-recovered')", [inside.caseId.toUpperCase(), sampled]);
    await runtime.query("SELECT public.dunning_lifecycle_record_recovery($1::uuid,$2::timestamptz-interval '1 hour 0.000001 seconds','subscription-payment-recovered')", [outside.caseId.toUpperCase(), sampled]);
    const seen: string[] = [];
    const result = await binding(zone, accepted, { recovered: { windowSeconds: 3600 }, async bind(value) {
      seen.push(value.subscriptionId); return { recipientReference: `client:${value.clientId}`, templateReference: value.templateSlug };
    }, async query(sql, values) {
      if (sql.includes("recovered_at>=")) return { sql: sql.replace("clock_timestamp()", "$5::timestamptz"), values: [...values, sampled] };
      return { sql, values };
    } }).run();
    expect(result).toMatchObject({ sent: 1, skipped: 1 });
    expect(seen).toEqual([inside.subscription]);
  }, 30_000);
});
