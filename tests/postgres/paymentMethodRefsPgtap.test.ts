import { nativeNoticeOrder } from "./m19NoticeFixture.js";
import { createHash, randomUUID } from "node:crypto";
import { createPostgresProviderPaymentControlPort, createPostgresPaymentMethodStore, createPostgresPaymentMethodSetup, createPostgresPaymentWebhookControlPort,
  createPostgresPaymentWebhookMethodRefPort, createVerifiedPaymentIngress, consumePostgresPaymentMethodDelivery,
  applyPostgresPaymentMethodLifecycleEvent, schedulePostgresRetryOnDurableMethodUpdate, createPostgresRecordedSubscriptionMethodReader } from "@openlup/platform/payments";
import type { VerifiedMethodEvidence } from "@openlup/platform/payments/contracts";
import type { RenewalFrozenSnapshot } from "@openlup/platform/subscriptions/contracts";
import { createPostgresAccountReadSources, createPostgresCustomerOrderHistoryReadStore, createSelfServiceCommandFacade } from "@openlup/platform/account-support";
import { createPostgresPurchaseRenewalWriter, createPostgresRenewalStore, createNativeRenewalCodec, createNativeRetryDriver, createPostgresRetryStore, NATIVE_SUBSCRIPTION_CAPABILITIES } from "@openlup/platform/subscriptions";
import type { PaymentMethodLifecycleEvent, PaymentMethodReplacementFacts } from "@openlup/core/payment";
import { call, failure, prepareOriginal, renewal, request, retryDueAt, sandboxRenewal, later } from "./subscriptionNativeFixture.js";
import { readFileSync } from "node:fs";
import { Pool, type PoolClient } from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { runManagedCompatPostgres } from "../helpers/managedCompatPostgres.js";
import { closePostgres, postgresSetupTimeoutMs, postgresTeardownTimeoutMs, type PostgresContainer } from "../helpers/postgresContainer.js";

let container: PostgresContainer | undefined, pool: Pool, db: PoolClient;
let predecessorDispatches: string[];
let originalHeaders: Record<string, unknown>[];
let sandboxBefore: Awaited<ReturnType<typeof sandboxCompatibilityOutcomes>>;
beforeAll(async () => {
  container = await runManagedCompatPostgres({ name: `method-native-pgtap-${process.pid}`, password: "synthetic-conformance" });
  pool = new Pool({ connectionString: container.connectionString.replace("postgres://postgres:", "postgres://supabase_admin:") });
  db = await pool.connect();
  await db.query("DROP SCHEMA auth CASCADE; DROP OWNED BY anon,authenticated,service_role CASCADE; DROP ROLE anon,authenticated,service_role; CREATE ROLE service_role");
  const manifest = JSON.parse(readFileSync("config/platform-migration-manifest.json", "utf8"));
  for (const unit of [manifest.baseline, ...manifest.forward]) {
    if (unit.file.endsWith("20261114110000_payment_method_refs.sql")) {
      originalHeaders = await headers();
      sandboxBefore = await sandboxCompatibilityOutcomes();
    }
    if (unit.file.endsWith("_subscription_retry_decision.sql")) predecessorDispatches = await pollPredecessor();
    await db.query(readFileSync(unit.file, "utf8"));
  }
  await db.query("CREATE EXTENSION IF NOT EXISTS pgtap WITH SCHEMA extensions; SET search_path=public,extensions");
}, postgresSetupTimeoutMs);
afterAll(async () => { db?.release(); await closePostgres(container, pool); }, postgresTeardownTimeoutMs);
async function headers() {
  const registry = JSON.parse(readFileSync("config/reviewed-platform-forwards.json", "utf8"));
  const slot = registry.nativeStoreForwardClass.slots.find((row: { row: string }) => row.row === "n6-method-refs");
  return (await db.query(`SELECT oid::regprocedure::text AS signature,prosecdef,proacl,proconfig,provolatile,proparallel,proisstrict,
    pg_get_function_arguments(oid) AS arguments,pg_get_function_result(oid) AS result
    FROM pg_proc WHERE oid=ANY($1::regprocedure[]) ORDER BY oid::regprocedure::text`,
  [slot.replacedFunctions.map((fn: { signature: string }) => fn.signature)])).rows;
}
it("preserves every replaced function's signature, security, configuration and ACL", async () => {
  expect(originalHeaders).toHaveLength(16);
  // The later search-path forward appends pg_temp to each pinned path; nothing else changes.
  expect(await headers()).toEqual(originalHeaders.map(row => ({ ...row, proconfig: (row.proconfig as string[]).map(setting =>
    setting.startsWith("search_path=") && !setting.endsWith(", pg_temp") ? `${setting}, pg_temp` : setting) })));
});
it.each([["replayed", 7], ["subscription_switch", 4], ["consent_snapshot_merge", 8], ["scope_repair", 24], ["health", 16]] as const)("retains %s assertions on native PostgreSQL", async (file, count) => {
  try {
    const response = await db.query(readFileSync(`tests/postgres/fixtures/paymentMethods/${file}.sql`, "utf8"));
    const results = Array.isArray(response) ? response : [response];
    const lines = results.flatMap(result => result.rows.flatMap((row: Record<string, unknown>) => Object.values(row).filter((value): value is string => typeof value === "string")));
    expect(lines.filter(line => /^(?:not ok|# Looks like)/u.test(line))).toEqual([]);
    expect(lines.filter(line => /^(?:ok|not ok) \d+/u.test(line))).toHaveLength(count);
  } finally { await db.query("ROLLBACK"); }
});

const AT = "2026-11-13T12:00:00.000Z";
const store = () => createPostgresPaymentMethodStore(db);
async function subject() {
  const client = randomUUID(), subscription = randomUUID(), principal = randomUUID();
  await db.query("INSERT INTO public.platform_human_principals(principal_id,email) VALUES($1,$2)", [principal, `${principal}@example.invalid`]);
  await db.query("INSERT INTO public.clients(id,email,principal_id) VALUES($1,$2,$3)", [client, `${client}@example.invalid`, principal]);
  await db.query("INSERT INTO public.subscriptions(id,client_id,cadence_days,next_cycle_at) VALUES($1,$2,28,$3)", [subscription, client, AT]);
  return { client, subscription, principal };
}
async function method(f: { client: string; subscription: string }, reference: string = randomUUID(), consent: Record<string, unknown> = {}, scoped = true) {
  const result = await store().upsert({ key: randomUUID(), clientId: f.client, subscriptionId: scoped ? f.subscription : null, provider: "card_rail",
    methodKind: "card", customer: `customer:${f.client}`, reference, mandate: null, status: "active", active: true, expiresAt: null, consent, payload: {} });
  return { ...result, reference };
}
const lifecycle = (reference: string, kind: "method_updated" | "method_revoked" = "method_updated", replacement: PaymentMethodReplacementFacts = { lastDigits: "1234", schemeLabel: null, expiresAt: null }): PaymentMethodLifecycleEvent => ({
  providerKind: "card_rail", providerMethodRef: reference, providerEventId: randomUUID(), occurredAt: AT, kind, replacement,
});

it("authorizes setup before provider I/O, reuses the customer and preserves both stable keys", async () => {
  const f = await subject(), trace: string[] = [];
  const lane = createPostgresPaymentMethodSetup(db, { enabled: () => true,
    ensureCustomer: async input => { trace.push(input.idempotencyKey); return "customer-created"; },
    methodPort: { async setupMethod(input) { trace.push(input.idempotencyKey); return { kind: "ready", setupRef: "setup-1", handoff: { kind: "client-confirmed", payload: "transient" as never }, replayed: false }; } } });
  expect(await lane.execute(randomUUID(), { subscriptionId: f.subscription, idempotencyKey: "setup-key" })).toMatchObject({ kind: "forbidden" });
  expect(trace).toEqual([]);
  expect(await lane.execute(f.principal, { subscriptionId: f.subscription, idempotencyKey: "setup-key" })).toMatchObject({ kind: "ready" });
  expect(trace).toEqual([`account-card-customer:${f.subscription}:setup-key`, `account-card-setup:${f.subscription}:setup-key`]);
  await method(f); trace.length = 0;
  expect(await lane.execute(f.principal, { subscriptionId: f.subscription.toUpperCase(), idempotencyKey: "again-key" })).toMatchObject({ kind: "ready" });
  expect(trace).toEqual([`account-card-setup:${f.subscription}:again-key`]);
  const unavailable = { supported: false, refusalCode: "host_binding_required" } as const;
  const facade = createSelfServiceCommandFacade({ context: { principalId: f.principal, clientId: f.client, graph: "native" },
    capabilities: { graph: "native", accountRead: unavailable, customer360Read: unavailable, invoiceAccess: unavailable,
      paymentMethodSetup: { supported: true }, commerceRecovery: unavailable, configuredPurchase: unavailable,
      operatorSubscription: { supported: false, refusalCode: "operator_subscription_authority_unavailable" },
      operatorContact: { supported: false, refusalCode: "operator_subscription_authority_unavailable" },
      subscriptions: { ...NATIVE_SUBSCRIPTION_CAPABILITIES, genericBundleCommands: { supported: false, refusalCode: "native_generic_bundle_commands_unsupported" },
        commandBoundReceipts: { supported: false, refusalCode: "native_command_bound_receipts_unsupported" } },
      communicationGifts: { supported: false, refusalCode: "unsupported_preference" } }, paymentMethod: lane });
  await expect(facade.paymentMethod.execute(randomUUID(), { subscriptionId: f.subscription, idempotencyKey: "foreign" })).rejects.toThrow("customer_principal_mismatch");
  expect(await facade.paymentMethod.execute(f.principal, { subscriptionId: f.subscription, idempotencyKey: "account-key" })).toMatchObject({ kind: "ready" });
  const disabled = createPostgresPaymentMethodSetup(db, { enabled: () => false, ensureCustomer: async () => { throw new Error("unreachable"); }, methodPort: { async setupMethod() { throw new Error("unreachable"); } } });
  expect(await disabled.execute(f.principal, { subscriptionId: f.subscription, idempotencyKey: "disabled" })).toEqual({ kind: "disabled" });
  expect(await lane.execute(f.principal, { subscriptionId: "invalid", idempotencyKey: "" })).toEqual({ kind: "invalid" });
  const unsupported = createPostgresPaymentMethodSetup(db, { enabled: () => true, ensureCustomer: async () => "unused", methodPort: { async setupMethod() { return { kind: "unsupported" }; } } });
  expect(await unsupported.execute(f.principal, { subscriptionId: f.subscription, idempotencyKey: "unsupported" })).toEqual({ kind: "unsupported" });
});

it("falls back to the client's most active recent customer, preserving the resolver selection", async () => {
  const f = await subject(); await method(f, "account-method", {}, false);
  expect(await call(db, "payment_method_setup_resolve_owner", [f.principal, f.subscription])).toMatchObject({ providerCustomerRef: `customer:${f.client}` });
  expect(await call(db, "payment_method_setup_resolve_owner", [randomUUID(), f.subscription])).toBeNull();
});

it("merges lifecycle facts, skips absent/inactive deaths, retains first deactivation and expires stale arrivals", async () => {
  const f = await subject(), m = await method(f, "lifecycle-primary", { recurringModel: "O", source: "registration" });
  const refresh = lifecycle(m.reference);
  expect(await applyPostgresPaymentMethodLifecycleEvent(db, refresh)).toEqual({ outcome: "metadata_refreshed", reason: null });
  expect((await store().read("card_rail", m.reference))?.consent_snapshot).toMatchObject({ recurringModel: "O", source: "registration", methodLastDigits: "1234" });
  await applyPostgresPaymentMethodLifecycleEvent(db, refresh);
  expect((await db.query("SELECT count(*)::int AS n FROM public.payment_method_ref_receipts WHERE idempotency_key=$1", [`provider-webhook:card_rail:${refresh.providerEventId}:method-lifecycle`])).rows[0].n).toBe(1);
  expect(await applyPostgresPaymentMethodLifecycleEvent(db, lifecycle("unknown"))).toEqual({ outcome: "skipped", reason: "method_ref_absent" });
  const death = lifecycle(m.reference, "method_revoked");
  expect(await applyPostgresPaymentMethodLifecycleEvent(db, death)).toEqual({ outcome: "deactivated", reason: null });
  const first = (await db.query("SELECT deactivated_at FROM public.payment_method_refs WHERE id=$1", [m.id])).rows[0];
  expect(await applyPostgresPaymentMethodLifecycleEvent(db, death)).toEqual({ outcome: "skipped", reason: "method_ref_already_inactive" });
  expect((await db.query("SELECT deactivated_at FROM public.payment_method_refs WHERE id=$1", [m.id])).rows[0]).toEqual(first);
  const next = await method(f, "expired-arrival");
  expect(await applyPostgresPaymentMethodLifecycleEvent(db, { ...lifecycle(next.reference), replacement: { schemeLabel: null, lastDigits: null, expiresAt: "2020-01-01T00:00:00Z" } })).toEqual({ outcome: "deactivated", reason: null });
});

it("keeps setup ingress retryable after a concrete method write failure and closes only after redelivery succeeds", async () => {
  const f = await subject(), evidence: VerifiedMethodEvidence = { provider: "card_rail", providerEventId: randomUUID(), fingerprint: "a".repeat(64), providerOccurredAt: AT,
    kind: "method", outcome: "registered", methodRef: "pipeline-method", setupRef: "setup-pipeline", intentRef: null,
    reusableMethod: { providerCustomerRef: "customer", providerMethodRef: "pipeline-method", methodKind: "card", status: "active", consentSnapshot: { source: "setup" } } };
  const control = createPostgresPaymentWebhookControlPort(db, { dunningTemplateSlug: "dunning", recoveryUrlPath: "/recover", recoveryTemplateSlug: "recovered" });
  let fail = true;
  const ingress = createVerifiedPaymentIngress({ provider: "card_rail", verifyPort: { async verifyAndNormalize() { return evidence; } }, paymentControlPort: control,
    resolveMethodOwner: async () => ({ clientId: f.client, subscriptionId: f.subscription }),
    methodRefPort: { async upsertFromWebhook(event) {
      if (fail) {
        // Storage's active/expiry invariant refuses this write; no mock persistence result.
        await store().upsert({ key: "invalid-pipeline", clientId: f.client, subscriptionId: f.subscription, provider: event.provider,
          methodKind: "card", customer: null, reference: "invalid", mandate: null, status: "active", active: true, expiresAt: (await db.query("SELECT now()-interval '1 day' AS at")).rows[0].at.toISOString(), consent: {}, payload: {} });
      }
      return createPostgresPaymentWebhookMethodRefPort(db).upsertFromWebhook(event);
    } }, afterProcessed: async ({ event }) => consumePostgresPaymentMethodDelivery(db, event) });
  const input = { rawBody: new Uint8Array(), headers: {}, receivedAt: AT };
  expect((await ingress.receive(input)).status).toBe(503);
  const row = () => db.query("SELECT processing_status,processed_at FROM public.payment_provider_attempt_evidence WHERE provider_event_id=$1", [evidence.providerEventId]);
  expect((await row()).rows[0]).toEqual({ processing_status: "received", processed_at: null });
  fail = false;
  expect((await ingress.receive(input)).status).toBe(200);
  expect((await row()).rows[0].processing_status).toBe("processed");
  expect((await ingress.receive(input)).status).toBe(200);
  expect((await store().read("card_rail", "pipeline-method"))?.subscription_id).toBe(f.subscription);
  expect((await db.query("SELECT count(*)::int AS n FROM public.payment_truth_events")).rows[0].n).toBe(0);
  expect(await control.markSetupEventProcessed!({ paymentEventId: randomUUID() })).toEqual({ updated: false });
  await expect(call(db, "payment_control_mark_setup_event_processed", [null])).rejects.toThrow("payment_control_mark_setup_event_invalid_input");
});

it("retains safe historical refusals, dry-run bounds, fingerprint exclusions and direct switch semantics", async () => {
  const f = await subject(), reference = "historical-mirror";
  await db.query("INSERT INTO public.subscription_method_states(subscription_id,health_state,method_ref,method_kind) VALUES($1,'healthy',$2,'card')", [f.subscription, reference]);
  expect((await db.query("SELECT count(*)::int AS n FROM public.payment_method_refs WHERE provider_method_ref=$1", [reference])).rows[0].n).toBe(0);
  const missingBefore = await methodRows();
  expect(await createPostgresRecordedSubscriptionMethodReader(db).read(f.subscription)).toEqual({ kind: "unavailable", reason: "method_ref_not_recorded" });
  expect(await call(db, "payment_method_ref_repair_subscription_scope", ["missing-historical", f.subscription, AT, "native-test"]))
    .toMatchObject({ paymentMethodRefScopeRepair: { status: "skipped", reason: "no_matching_method_ref" } });
  // Scope-repair refusal records its receipt, but never manufactures a reusable method.
  expect((await methodRows()).payment_method_refs).toEqual(missingBefore.payment_method_refs);
  const m = await method(f, reference, { recurringModel: "O", source: "first" }, false);
  const before = (await db.query("SELECT to_jsonb(m) AS row FROM public.payment_method_refs m WHERE id=$1", [m.id])).rows;
  expect(await call(db, "payment_method_ref_repair_subscription_scope_batch", [100, false, "native-test"])).toMatchObject({ paymentMethodRefScopeRepairBatch: { apply: false, repairableCount: 1, repairedCount: 0 } });
  expect((await db.query("SELECT to_jsonb(m) AS row FROM public.payment_method_refs m WHERE id=$1", [m.id])).rows).toEqual(before);
  for (const limit of [0, 501, null]) await expect(call(db, "payment_method_ref_repair_subscription_scope_batch", [limit, false, "native-test"])).rejects.toThrow("payment_method_ref_scope_repair_batch_invalid_limit");
  expect(await call(db, "payment_method_ref_repair_subscription_scope_batch", [1, true, "native-test"])).toMatchObject({ paymentMethodRefScopeRepairBatch: { repairedCount: 1 } });
  expect(await createPostgresRecordedSubscriptionMethodReader(db).read(f.subscription)).toMatchObject({ kind: "recorded", methodRef: m.reference });
  const second = await method(f, "switch-target", {}, false);
  await call(db, "payment_method_ref_switch_active", ["direct-switch", second.id, f.subscription]);
  expect((await store().read("card_rail", m.reference))?.active).toBe(false);
  const state = (await db.query("SELECT status,next_cycle_at FROM public.subscriptions WHERE id=$1", [f.subscription])).rows[0];
  await call(db, "payment_method_ref_link_subscription_mirror", ["direct-link", f.subscription, second.id]);
  expect((await db.query("SELECT status,next_cycle_at FROM public.subscriptions WHERE id=$1", [f.subscription])).rows[0]).toEqual(state);
  const key = randomUUID(), base = { key, clientId: f.client, subscriptionId: null, provider: "alias_rail", methodKind: "alias", customer: null,
    reference: "fingerprint", mandate: null, status: "active", active: true, expiresAt: null, consent: { source: "first" }, payload: { first: true } };
  await store().upsert(base);
  expect(await store().upsert({ ...base, consent: { source: "changed" }, payload: { changed: true } })).toMatchObject({ replayed: true });
  expect((await store().read("alias_rail", "fingerprint"))?.consent_snapshot).toEqual({ source: "first" });
  await expect(store().upsert({ ...base, reference: "different" })).rejects.toThrow("payment_method_ref_idempotency_conflict");
});

// Exercise the real prior queue before applying the decision forward.
async function pollPredecessor() {
  await db.query("BEGIN");
  try {
    const dispatched: string[] = [];
    for (const [index, code] of ["sca_required", "mandate_dead", "soft_retryable"].entries()) {
      const f = await sandboxRenewal(db, 10, 1, randomUUID(), true);
      await prepareOriginal(db, f);
      await call(db, "subscription_retry_apply_failure", [f.operation, randomUUID(), failure(0, later(index), code)]);
      await call(db, "subscription_retry_open_case", [f.operation, "failed", "/recover"]);
      if (code === "mandate_dead") {
        // This predecessor let an early dated mandate refusal run on the next rung.
        const row = await call(db, "subscription_retry_read", [f.operation]);
        const original = { settlementIntentId: row.settlement_intent_id, orderId: row.order_id };
        await call(db, "subscription_retry_prepare", [f.operation, randomUUID(), request({ ...f, original }), later(26)]);
        await call(db, "subscription_retry_apply_failure", [f.operation, randomUUID(), failure(1, later(26), "temporary")]);
        await db.query("UPDATE public.subscription_retry_obligations SET next_retry_at=$2 WHERE id=$1", [row.id, later(25)]);
        // Leave case propagation pending. It must not bypass historical admission.
      }
    }
    const driver = createNativeRetryDriver({ executor: db, withTransaction: work => work(db),
      decode: wire => ({ ...wire, pricingSnapshot: { totalAmountMinor: 200, currency: "XXX" } }) as RenewalFrozenSnapshot,
      readFrozenMandate: async () => ({ authorized: true, authorizationRef: "frozen-mandate", paymentMethodRef: "method-1" }),
      retryInput: (snapshot, row) => ({ paymentIntentId: row.settlementIntentId, orderRef: row.orderId,
        amountMinor: 200, currency: "XXX", paymentMethodRef: "method-1", mode: "recurring", orderId: row.orderId,
        flow: "off_session_payment", customerRef: null, recurringModel: null, clientId: snapshot.clientId,
        payer: null, cycleIdempotencyKey: row.identityKey, executionIdempotencyKey: randomUUID(),
        externalIdempotencyKey: randomUUID(), requestFingerprint: "f".repeat(64) }),
      validateInput() {}, payments: { async execute(input) {
        const result = await db.query("SELECT failure_class FROM public.subscription_retry_obligations WHERE order_id=$1", [input.orderId]);
        dispatched.push(result.rows[0].failure_class);
        return { status: "pending", externalAttemptRef: "waiting" };
      }, async readOutcome() { return { disposition: "ambiguous" } as never; } },
      classifyFailure: () => "temporary", failureTemplate: "failed", recoveredTemplate: "recovered", recoveryPath: "/recover" });
    await driver.run(later(26), 1);
    await driver.run(later(26), 1);
    await driver.run(later(26), 1);
    return dispatched;
  } finally { await db.query("ROLLBACK"); }
}
it("admits a later soft retry once with limit one behind a stopped predecessor row", () => {
  expect(predecessorDispatches).toEqual(["soft_retryable"]);
});

async function declined(code = "soft_retryable") {
  const f = await renewal(pool), original = await prepareOriginal(pool, f);
  await call(db, "subscription_retry_apply_failure", [f.operation, `decline:${f.operation}`, failure(0, undefined, code)]);
  await call(db, "subscription_retry_open_case", [f.operation, "dunning", "/recover"]);
  const o = (await db.query("SELECT * FROM public.subscription_retry_obligations WHERE renewal_operation_id=$1", [f.operation])).rows[0];
  return { ...f, original, obligation: o.id as string, caseId: o.case_id as string };
}
async function authorize(f: Awaited<ReturnType<typeof declined>>, m: { id: string; reference: string }, at = AT) {
  const hash = randomUUID().replaceAll("-", "").repeat(2);
  await db.query("SELECT public.dunning_lifecycle_issue_recovery_token($1,$2,now()+interval '30 days')", [f.caseId, hash]);
  const token = (await db.query("SELECT id FROM public.commerce_checkout_recovery_tokens WHERE token_hash=$1", [hash])).rows[0].id;
  return call(db, "subscription_retry_authorize_recovery", [f.operation, token, m.reference, m.id, at]);
}

async function expectOnlyCandidate(id: string, at: string) {
  expect(await call(db, "subscription_retry_candidates", [1, at])).toMatchObject([{ id }]);
  expect((await db.query("SELECT id FROM public.subscription_retry_job_candidates($1,1,'native')", [at])).rows).toEqual([{ id }]);
}

it("skips a soft decline whose grant expires before quarantine ends and accepts fresh consent", async () => {
  const f = await declined(), m = await method(f, randomUUID(), { recoveryCaseId: f.caseId });
  const a = await authorize(f, m);
  await call(db, "subscription_retry_schedule_recovery", [f.operation, randomUUID(), a.id, AT]);
  const due = await retryDueAt(db, f.operation);
  const laterDue = new Date(Date.parse(due) + 3600000).toISOString();
  await db.query("UPDATE public.subscription_retry_obligations SET renewal_quarantined_until=$2 WHERE id=$1", [f.obligation, laterDue]);
  await db.query("UPDATE public.commerce_checkout_recovery_tokens SET expires_at=$2 WHERE id=$1", [a.token_id, laterDue]);
  const healthy = await declined();
  await method(healthy);
  const after = new Date(Date.parse(laterDue) + 60000).toISOString();
  await db.query("UPDATE public.subscription_retry_obligations SET next_retry_at=$2 WHERE id=$1", [healthy.obligation, after]);
  for (const at of [due, laterDue]) {
    expect(await call(db, "subscription_retry_decision", [f.obligation, at])).toMatchObject({ route: "customer", methodUnavailable: true });
  }
  await expectOnlyCandidate(healthy.obligation, after);
  const replacement = await authorize(f, m);
  expect(await call(db, "subscription_retry_schedule_recovery", [f.operation, randomUUID(), replacement.id, AT])).toMatchObject({ scheduled: true });
  expect(await call(db, "subscription_retry_prepare", [f.operation, randomUUID(),
    { ...request(f), paymentMethodRef: m.reference }, laterDue])).toMatchObject({ execute: true });
});

it("keeps the promised date through fresh and repeated method observations", async () => {
  const f = await declined(), m = await method(f);
  const event = { provider: "card_rail", providerEventId: randomUUID(), providerPaymentId: "setup", eventType: "setup.succeeded" as const, occurredAt: AT, rawPayload: {},
    reusableMethod: { clientId: f.client, subscriptionId: f.subscription, providerMethodRef: m.reference, methodKind: "card", status: "active" as const } };
  await db.query("UPDATE public.payment_method_refs SET updated_at=(SELECT opened_at-interval '1 day' FROM public.subscription_dunning_cases WHERE id=$2) WHERE id=$1", [m.id, f.caseId]);
  expect(await schedulePostgresRetryOnDurableMethodUpdate(db, event)).toEqual({ outcome: "not_scheduled", reason: "recovery_not_ready" });
  await db.query("UPDATE public.payment_method_refs SET updated_at=now() WHERE id=$1", [m.id]);
  const promised = await retryDueAt(db, f.operation);
  for (let count = 0; count < 2; count++) {
    expect(await schedulePostgresRetryOnDurableMethodUpdate(db, event)).toEqual({ outcome: "not_scheduled", reason: "recovery_not_ready" });
    expect(await retryDueAt(db, f.operation)).toBe(promised);
  }
  await db.query("UPDATE public.subscription_retry_obligations SET retry_attempt=4,next_retry_at=NULL WHERE id=$1", [f.obligation]);
  expect(await schedulePostgresRetryOnDurableMethodUpdate(db, event)).toEqual({ outcome: "not_scheduled", reason: "recovery_not_ready" });
  expect(await schedulePostgresRetryOnDurableMethodUpdate(db, { ...event, reusableMethod: undefined })).toEqual({ outcome: "skipped", reason: "no_usable_method_signal" });
  expect(await schedulePostgresRetryOnDurableMethodUpdate(db, { ...event, reusableMethod: { ...event.reusableMethod, providerMethodRef: "unrecorded" } })).toEqual({ outcome: "skipped", reason: "method_ref_not_usable" });
  expect(await call(db, "subscription_try_schedule_recovery_retry", [randomUUID(), m.reference, AT, "method_ref_webhook"])).toEqual({ scheduled: false, reason: "case_not_found" });
});

it("rebinds undispatched authority, respects quarantine, preserves rung/counters and freezes the exact binding at dispatch", async () => {
  const f = await declined(), a = await method(f, "repair-a", { recoveryCaseId: f.caseId });
  const first = await authorize(f, a);
  expect(await call(db, "subscription_retry_schedule_recovery", [f.operation, "schedule-a", first.id, AT])).toMatchObject({ scheduled: true });
  await db.query("UPDATE public.subscription_retry_obligations SET renewal_quarantined_until=now()+interval '1 day',renewal_row_error_key='stale',renewal_row_error_count=3 WHERE id=$1", [f.obligation]);
  const b = await method(f, "repair-b", { recoveryCaseId: f.caseId }), second = await authorize(f, b);
  expect(await call(db, "subscription_retry_schedule_recovery", [f.operation, "schedule-b", second.id, AT])).toMatchObject({ scheduled: true });
  expect((await db.query("SELECT retry_attempt,attempt_sequence,method_recovery_authority_id,renewal_quarantined_until,renewal_row_error_key,renewal_row_error_count FROM public.subscription_retry_obligations WHERE id=$1", [f.obligation])).rows[0])
    .toEqual({ retry_attempt: 1, attempt_sequence: 0, method_recovery_authority_id: second.id, renewal_quarantined_until: expect.any(Date), renewal_row_error_key: "stale", renewal_row_error_count: 3 });
  const input = { ...request(f), paymentMethodRef: b.reference };
  const dispatchAt = await retryDueAt(db, f.operation);
  // Expired authority cannot dispatch even when its method remains active.
  await db.query("UPDATE public.commerce_checkout_recovery_tokens SET created_at=$2::timestamptz-interval '2 days',expires_at=$2::timestamptz-interval '1 day' WHERE id=$1", [second.token_id, dispatchAt]);
  expect(await call(db, "subscription_retry_decision", [f.obligation, dispatchAt])).toMatchObject({ route: "customer", methodUnavailable: true });
  await expect(call(db, "subscription_retry_prepare", [f.operation, "expired-prepare", input, dispatchAt])).rejects.toThrow("subscription_retry_method_mismatch");
  await db.query("UPDATE public.commerce_checkout_recovery_tokens SET expires_at=$2::timestamptz+interval '30 days' WHERE id=$1", [second.token_id, dispatchAt]);
  expect(await call(db, "subscription_retry_prepare", [f.operation, "prepare-b", input, dispatchAt])).toMatchObject({ execute: true, attemptSequence: 1 });
  expect((await db.query("SELECT dispatch_key FROM public.payment_method_recovery_authorities WHERE id=$1", [second.id])).rows[0].dispatch_key).toBe("prepare-b");
  expect(await call(db, "subscription_retry_prepare", [f.operation, "prepare-b", input, dispatchAt])).toMatchObject({ execute: false, replayed: true });
  expect((await db.query("SELECT count(*)::int AS n FROM public.payment_method_recovery_authorities WHERE case_id=$1", [f.caseId])).rows[0].n).toBe(2);
  const c = await method(f, "repair-c", { recoveryCaseId: f.caseId });
  expect(await call(db, "subscription_try_schedule_recovery_retry", [f.caseId, c.reference, AT, "method_ref_webhook"])).toMatchObject({ scheduled: false, reason: "cycle_not_retryable" });
});

it.each(["hard_do_not_retry", "mandate_dead"])("requires a different reference after a repaired attempt fails with %s", async code => {
  const f = await declined(), refused = await method(f, randomUUID(), { recoveryCaseId: f.caseId });
  async function schedule(m: typeof refused, at = AT) {
    const authority = await authorize(f, m, at);
    expect(await call(db, "subscription_retry_schedule_recovery", [f.operation, randomUUID(), authority.id, at])).toMatchObject({ scheduled: true });
    return retryDueAt(db, f.operation);
  }
  const prepare = (reference: string, at: string) => call(db, "subscription_retry_prepare", [f.operation, randomUUID(),
    { ...request(f), paymentMethodRef: reference }, at]);
  const first = await schedule(refused);
  await prepare(refused.reference, first);
  await call(db, "subscription_retry_apply_failure", [f.operation, randomUUID(), failure(1, first, code)]);
  await call(db, "subscription_retry_open_case", [f.operation, "failed", "/recover"]);
  const again = await schedule(refused, first);
  expect(await call(db, "subscription_retry_decision", [f.obligation, again])).toMatchObject({ route: "customer" });
  await expect(prepare(refused.reference, again)).rejects.toThrow("subscription_retry_recovery_not_authorized");
  const fresh = await method(f, randomUUID(), { recoveryCaseId: f.caseId });
  const secondAt = await schedule(fresh, first);
  expect(await prepare(fresh.reference, secondAt)).toMatchObject({ execute: true, attemptSequence: 2 });
  await call(db, "subscription_retry_apply_failure", [f.operation, randomUUID(), failure(2, secondAt, "soft_retryable")]);
  await call(db, "subscription_retry_open_case", [f.operation, "failed", "/recover"]);
  const due = await retryDueAt(db, f.operation);
  if (code === "hard_do_not_retry") await call(db, "payment_method_ref_switch_active", [randomUUID(), refused.id, f.subscription]);
  else await method(f, refused.reference);
  expect(await call(db, "subscription_retry_decision", [f.obligation, due])).toMatchObject({ route: "customer", methodUnavailable: true });
  await expect(prepare(refused.reference, due)).rejects.toThrow("subscription_retry_recovery_not_authorized");
  for (const candidates of [await call(db, "subscription_retry_candidates", [500, due]),
    (await db.query("SELECT id FROM public.subscription_retry_job_candidates($1,500,'native')", [due])).rows]) {
    expect(candidates).not.toContainEqual(expect.objectContaining({ id: f.obligation }));
  }
  const third = await method(f);
  expect(await prepare(third.reference, due)).toMatchObject({ execute: true, attemptSequence: 3 });
});

it.each(["sca_required", "mandate_dead"])("leaves %s repair open for redemption after a method webhook", async code => {
  const f = await declined(code), fresh = await method(f, randomUUID(), { recoveryCaseId: f.caseId });
  expect(await call(db, "subscription_try_schedule_recovery_retry", [f.caseId, fresh.reference, AT, "method_ref_webhook"]))
    .toMatchObject({ scheduled: false });
  // An older installation could already have consumed the case event key.
  await db.query(`INSERT INTO public.subscription_events(subscription_id,event_type,idempotency_key,payload,occurred_at)
    VALUES($1,'subscription.retry_scheduled',$2,'{"entry":"method_ref_webhook"}',now())`, [f.subscription, `payment-recovery-retry:${f.caseId}`]);
  const auth = await authorize(f, fresh);
  if (code === "sca_required") {
    expect(await call(db, "subscription_retry_schedule_recovery", [f.operation, randomUUID(), auth.id, AT])).toMatchObject({ scheduled: false });
    expect(await call(db, "subscription_retry_read", [f.operation])).toMatchObject({ next_retry_at: null, attempt_sequence: 0 });
    return;
  }
  expect(await call(db, "subscription_retry_schedule_recovery", [f.operation, randomUUID(), auth.id, AT])).toMatchObject({ scheduled: true });
  const due = await retryDueAt(db, f.operation);
  expect(await call(db, "subscription_retry_decision", [f.obligation, due])).toMatchObject({ route: "authorized", failureClass: code });
  expect(await call(db, "subscription_retry_prepare", [f.operation, randomUUID(),
    { ...request(f), paymentMethodRef: fresh.reference }, due])).toMatchObject({ execute: true });
});

it("allows an exhausted rung only through recorded token authority without replenishing its budget", async () => {
  const f = await declined(), m = await method(f, randomUUID(), { recoveryCaseId: f.caseId });
  await db.query("UPDATE public.subscription_retry_obligations SET retry_attempt=4,next_retry_at=NULL WHERE id=$1", [f.obligation]);
  expect(await call(db, "subscription_try_schedule_recovery_retry", [f.caseId, m.reference, AT, "method_ref_webhook"])).toEqual({ scheduled: false, reason: "recovery_not_ready" });
  const authority = await authorize(f, m);
  expect(await call(db, "subscription_retry_schedule_recovery", [f.operation, "exhausted-token", authority.id, AT])).toMatchObject({ scheduled: true });
  expect(await call(db, "subscription_retry_schedule_recovery", [f.operation, "exhausted-replay", authority.id, AT])).toMatchObject({ scheduled: false });
  const dispatchAt = await retryDueAt(db, f.operation);
  expect((await db.query("SELECT retry_attempt,attempt_sequence FROM public.subscription_retry_obligations WHERE id=$1", [f.obligation])).rows[0]).toEqual({ retry_attempt: 4, attempt_sequence: 0 });
  expect(await call(db, "subscription_retry_prepare", [f.operation, "exhausted-prepare", { ...request(f), paymentMethodRef: m.reference }, dispatchAt])).toMatchObject({ execute: true, attemptSequence: 1 });
});


it("refuses to schedule a net-priced repair that prepare would refuse and writes no schedule event", async () => {
  const f = await declined(), m = await method(f, randomUUID(), { recoveryCaseId: f.caseId });
  await db.query(`UPDATE public.subscription_retry_obligations
    SET cycle_snapshot=jsonb_set(cycle_snapshot,'{pricingSnapshot}',coalesce(cycle_snapshot->'pricingSnapshot','{}')||'{"pricingMode":"net_fixed"}') WHERE id=$1`, [f.obligation]);
  expect(await call(db, "subscription_retry_decision", [f.obligation, AT])).toEqual({ route: "manual", failureClass: "soft_retryable" });
  const authority = await authorize(f, m);
  const before = await methodRows();
  const refused = { scheduled: false, reason: "recovery_manual_review" };
  expect(await call(db, "subscription_try_schedule_recovery_retry", [f.caseId, m.reference, AT, "recovery_redeem"])).toEqual(refused);
  expect(await call(db, "subscription_retry_schedule_recovery", [f.operation, "manual-review", authority.id, AT])).toEqual(refused);
  expect(await call(db, "subscription_try_schedule_recovery_retry", [f.caseId, m.reference, AT, "method_ref_webhook"])).toEqual(refused);
  expect((await db.query("SELECT count(*)::int AS n FROM public.subscription_events WHERE subscription_id=$1 AND event_type='subscription.retry_scheduled'", [f.subscription])).rows[0].n).toBe(0);
  expect(await methodRows()).toEqual(before);
});

it("consumes the provider owner's canonical failure once and replays its original result without another rung or case", async () => {
  const f = await renewal(pool, 10, 1, randomUUID(), true);
  await call(db, "fulfillment_reserve_subscription_renewal", [f.operation, f.token, 900, "2026-09-01T12:00:00Z"]);
  const original = await call(db, "commerce_prepare_subscription_renewal", [f.operation, f.token, "2026-09-01T12:00:00Z"]);
  const cycle = (await db.query("SELECT subscription_cycle_id FROM public.commerce_orders WHERE id=$1", [original.orderId])).rows[0].subscription_cycle_id;
  const control = createPostgresProviderPaymentControlPort(db, { dunningTemplateSlug: "failed", recoveryUrlPath: "/recover", recoveryTemplateSlug: "recovered" });
  const intent = original.settlementIntentId as string;
  await control.createIntent({ idempotencyKey: `provider:${intent}`, targetKind: "subscription_cycle", orderId: original.orderId,
    subscriptionId: f.subscription, subscriptionCycleId: cycle, amountMinor: 200, currency: "XXX", metadata: {}, channelKey: "fixture", at: AT });
  const prepared = await control.prepareProviderAttempt({ idempotencyKey: `prepare:${intent}`, paymentIntentId: intent, provider: "card_rail",
    providerIdempotencyKey: `provider:${intent}`, providerRequestFingerprint: "f".repeat(64), providerFlow: "off_session_payment", paymentMethodRef: "method-primary", requestPayload: {} });
  const external = `provider-attempt:${prepared.paymentAttemptId}`;
  await control.finalizeProviderAttempt({ idempotencyKey: `finalize:${intent}`, paymentIntentId: intent, paymentAttemptId: prepared.paymentAttemptId,
    providerIdempotencyKey: `provider:${intent}`, providerRequestFingerprint: "f".repeat(64), providerAttemptId: external,
    providerSessionId: null, attemptStatus: "processing", nextActionKind: null, requestPayload: {}, responsePayload: {} });
  await call(db, "commerce_acknowledge_subscription_renewal_attempt", [f.operation, f.fingerprint, external, AT]);
  await control.applyPaymentResult({ idempotencyKey: `result:${intent}`, paymentIntentId: intent, paymentEventId: null,
    resultStatus: "failed", occurredAt: AT, failureReason: "declined", failureClass: "soft_retryable" });
  const receipt = (await db.query("SELECT * FROM public.subscription_retry_receipts WHERE receipt_key=$1", [`result:${intent}:truth`])).rows[0];
  const retry = createPostgresRetryStore(db);
  const expected = await retry.applyFailure(f.operation, receipt.receipt_key, receipt.input);
  const unreachable = () => { throw new Error("unexpected payment I/O"); };
  const driver = createNativeRetryDriver({ executor: db, withTransaction: async work => {
    await db.query("BEGIN");
    try { const result = await work(db); await db.query("COMMIT"); return result; }
    catch (error) { await db.query("ROLLBACK"); throw error; }
  }, decode: unreachable, readFrozenMandate: unreachable, retryInput: unreachable, validateInput: unreachable,
  payments: { execute: unreachable, readOutcome: unreachable }, classifyFailure: unreachable,
  failureTemplate: "failed", recoveredTemplate: "recovered", recoveryPath: "/recover" });
  const before = (await db.query(`SELECT jsonb_build_array(
    (SELECT to_jsonb(o) FROM public.subscription_retry_obligations o WHERE renewal_operation_id=$1),
    (SELECT jsonb_agg(to_jsonb(t) ORDER BY id) FROM public.commerce_settlement_transitions t WHERE intent_id=$2),
    (SELECT jsonb_agg(to_jsonb(r) ORDER BY id) FROM public.subscription_retry_receipts r WHERE obligation_id=$3),
    (SELECT jsonb_agg(to_jsonb(c) ORDER BY id) FROM public.subscription_dunning_cases c WHERE cycle_id=$4)) AS value`,
  [f.operation, intent, receipt.obligation_id, cycle])).rows[0].value;
  for (const key of ["retry-handoff:first", "retry-handoff:replay", receipt.receipt_key]) {
    expect(await driver.propagateFailure(f.operation, key, receipt.input)).toEqual({ obligation: expected, replayed: true, caseAdvanced: false });
  }
  await expect(driver.propagateFailure(f.operation, "wrong-attempt", { ...receipt.input, externalRef: "another-attempt" }))
    .rejects.toThrow("subscription_retry_provider_failure_mismatch");
  expect(await call(db, "subscription_retry_apply_failure", [f.operation, receipt.receipt_key, receipt.input])).toEqual(receipt.result);
  expect((await db.query(`SELECT jsonb_build_array(
    (SELECT to_jsonb(o) FROM public.subscription_retry_obligations o WHERE renewal_operation_id=$1),
    (SELECT jsonb_agg(to_jsonb(t) ORDER BY id) FROM public.commerce_settlement_transitions t WHERE intent_id=$2),
    (SELECT jsonb_agg(to_jsonb(r) ORDER BY id) FROM public.subscription_retry_receipts r WHERE obligation_id=$3),
    (SELECT jsonb_agg(to_jsonb(c) ORDER BY id) FROM public.subscription_dunning_cases c WHERE cycle_id=$4)) AS value`,
  [f.operation, intent, receipt.obligation_id, cycle])).rows[0].value).toEqual(before);
  expect(before[0].retry_attempt).toBe(1);
  expect(before[1].filter((row: { outcome: string }) => row.outcome !== "opened")).toHaveLength(1);
  expect(before[2]).toHaveLength(1); expect(before[3]).toBeNull();
});


async function methodRows(includeRecorded = true) {
  const rows: Record<string, unknown> = {};
  for (const table of ["subscriptions", "subscription_cycles", "subscription_renewal_operations", "subscription_retry_obligations",
    "subscription_retry_receipts", "subscription_retry_recovery_authorizations", "subscription_dunning_cases", "subscription_events",
    "subscription_method_states", ...(includeRecorded ? ["payment_method_refs", "payment_method_ref_receipts", "payment_method_recovery_authorities"] : []), "commerce_checkout_recovery_tokens",
    "commerce_orders", "commerce_settlement_intents", "commerce_settlement_transitions", "payment_provider_attempt_evidence", "fulfillment_inventory_reservations"]) {
    rows[table] = (await db.query(`SELECT to_jsonb(t) AS row,xmin::text AS version FROM public.${table} t ORDER BY to_jsonb(t)::text`)).rows;
  }
  return rows;
}

it("refuses historical provider work without reusable refs or recorded recovery context with zero state change", async () => {
  const f = await declined();
  // Provider/renewal context remains recorded even when the method mirror predates reusable refs.
  await createPostgresProviderPaymentControlPort(db, { dunningTemplateSlug: "failed", recoveryUrlPath: "/recover", recoveryTemplateSlug: "recovered" })
    .createIntent({ idempotencyKey: `historical:${f.operation}`, targetKind: "subscription_cycle", orderId: f.original.orderId,
      subscriptionId: f.subscription, subscriptionCycleId: (await db.query("SELECT cycle_id FROM public.subscription_retry_obligations WHERE id=$1", [f.obligation])).rows[0].cycle_id,
      amountMinor: f.snapshot.totalAmountMinor, currency: "XXX", metadata: {}, channelKey: "fixture", at: AT });
  await db.query("INSERT INTO public.subscription_method_states(subscription_id,health_state,method_ref,method_kind) VALUES($1,'healthy','legacy-ref','card')", [f.subscription]);
  const token = randomUUID();
  await db.query("INSERT INTO public.commerce_checkout_recovery_tokens(id,token_hash,order_id,client_id,expires_at) VALUES($1,$2,$3,$4,now()+interval '30 days')",
    [token, randomUUID().replaceAll("-", "").repeat(2), f.original.orderId, f.client]);
  // The original renewal prepared above has real provider history but no ref.
  // Its mandate read keeps the pre-forward authority while retry/recovery refuse.
  expect((await db.query("SELECT id FROM public.payment_method_refs WHERE subscription_id=$1", [f.subscription])).rows).toEqual([]);
  expect(await createPostgresRenewalStore(db, createNativeRenewalCodec()).readMandateEvidence({ subscriptionId: f.subscription, scheduledAt: f.snapshot.scheduledAt, scheduledInstant: Date.parse(f.snapshot.scheduledAt) }))
    .toMatchObject({ authorized: true, authorizationRef: "frozen-mandate" });
  expect(await createPostgresPurchaseRenewalWriter(db).readMethod(f.subscription)).toBeNull();
  const before = await methodRows();
  expect(await call(db, "subscription_method_uses_recorded_refs", [f.subscription])).toBe(true);
  expect(await createPostgresRecordedSubscriptionMethodReader(db).read(f.subscription)).toEqual({ kind: "unavailable", reason: "method_ref_not_recorded" });
  await expect(call(db, "subscription_retry_prepare", [f.operation, "historical-no-ref", { ...request(f), paymentMethodRef: "legacy-ref" }, AT]))
    .rejects.toThrow("subscription_missing_payment_method_ref");
  await expect(call(db, "subscription_retry_authorize_recovery", [f.operation, token, "legacy-ref", "legacy-evidence", AT]))
    .rejects.toThrow("subscription_retry_recovery_not_authorized");
  expect(await methodRows()).toEqual(before);
  const m = await method(f, "recorded-after-history", { recoveryCaseId: f.caseId }), recordedBefore = await methodRows();
  await expect(call(db, "subscription_retry_authorize_recovery", [f.operation, token, m.reference, m.id, AT]))
    .rejects.toThrow("subscription_retry_recovery_not_authorized");
  expect(await methodRows()).toEqual(recordedBefore);
});

it("returns recovery_not_ready for an open payment_pending case without reconstructing an obligation", async () => {
  const f = await subject(), cycle = randomUUID(), caseId = randomUUID(), m = await method(f);
  await db.query("INSERT INTO public.subscription_cycles(id,subscription_id,scheduled_at,status) VALUES($1,$2,$3,'payment_pending')", [cycle, f.subscription, AT]);
  await db.query("INSERT INTO public.subscription_dunning_cases(id,subscription_id,cycle_id,client_id,idempotency_key) VALUES($1::uuid,$2,$3,$4,$1::uuid::text)", [caseId, f.subscription, cycle, f.client]);
  const before = await methodRows();
  for (const entry of ["method_ref_webhook", "recovery_redeem"]) expect(await call(db, "subscription_try_schedule_recovery_retry", [caseId, m.reference, AT, entry]))
    .toEqual({ scheduled: false, reason: "recovery_not_ready" });
  expect(await methodRows()).toEqual(before);
});

it("enqueues a renewal reminder for an active card expiring in ten days", async () => {
  const f = await subject();
  await store().upsert({ key: randomUUID(), clientId: f.client, subscriptionId: f.subscription, provider: "card_rail", methodKind: "card",
    customer: null, reference: randomUUID(), mandate: null, status: "active", active: true,
    expiresAt: (await db.query("SELECT now()+interval '10 days' AS at")).rows[0].at.toISOString(), consent: {}, payload: {} });
  await db.query("UPDATE public.subscriptions SET next_cycle_at=now()+interval '4 days',updated_at=now()-interval '6 days' WHERE id=$1", [f.subscription]);
  expect(await call(db, "subscription_method_health_read", [f.subscription])).toMatchObject({ health_state: "method_expiring" });
  await call(db, "dunning_lifecycle_renewal_reminder_enqueue", [100]);
  expect((await db.query("SELECT reminder_kind FROM public.subscription_reminder_ledger WHERE subscription_id=$1", [f.subscription])).rows)
    .toEqual([{ reminder_kind: "renewal_due_soon" }]);
});

it("uses the current recorded method after a repaired attempt soft-fails and the next scheduled rung proceeds", async () => {
  const f = await declined(), repaired = await method(f, randomUUID(), { recoveryCaseId: f.caseId });
  const authority = await authorize(f, repaired);
  await call(db, "subscription_retry_schedule_recovery", [f.operation, "repair:soft-failure", authority.id, AT]);
  const first = { ...request(f), paymentMethodRef: repaired.reference };
  const dispatchAt = await retryDueAt(db, f.operation);
  await call(db, "subscription_retry_prepare", [f.operation, "repair:dispatch", first, dispatchAt]);
  await call(db, "subscription_retry_apply_failure", [f.operation, "repair:declined", failure(1, dispatchAt, "soft_retryable")]);
  await call(db, "subscription_retry_open_case", [f.operation, "failed", "/recover"]);
  const current = await method(f);
  const snapshot = { cycle: { status: "correlated", logicalCycleNumber: 3, nativeRenewalCounter: 2 },
    authorizationRef: "frozen-mandate", pricingSnapshot: { totalAmountMinor: f.snapshot.totalAmountMinor, currency: "XXX" } } as RenewalFrozenSnapshot;
  const executed: string[] = [];
  const driver = createNativeRetryDriver({ executor: db, withTransaction: async work => {
    await db.query("BEGIN");
    try { const result = await work(db); await db.query("COMMIT"); return result; } catch (error) { await db.query("ROLLBACK"); throw error; }
  }, decode: () => snapshot, readFrozenMandate: async () => ({ authorized: true, authorizationRef: snapshot.authorizationRef, paymentMethodRef: "original-frozen-method" }),
  retryInput: () => ({ paymentIntentId: f.original.settlementIntentId, orderRef: f.original.orderId,
    amountMinor: f.snapshot.totalAmountMinor, currency: "XXX", paymentMethodRef: current.reference,
    mode: "recurring", orderId: f.original.orderId, flow: "off_session_payment", customerRef: null,
    recurringModel: null, clientId: f.client, payer: null, cycleIdempotencyKey: f.identity,
    executionIdempotencyKey: `later:${f.operation}`, externalIdempotencyKey: `provider:later:${f.operation}`, requestFingerprint: "f".repeat(64) }),
  validateInput: () => {}, payments: { async execute(input) { executed.push(input.paymentMethodRef); return { status: "pending", externalAttemptRef: "later-attempt" }; },
    async readOutcome() { return { operationId: f.operation, requestFingerprint: "f".repeat(64), status: "processing", disposition: "ambiguous" } as never; } },
  classifyFailure: () => "soft_retryable", failureTemplate: "failed", recoveredTemplate: "recovered", recoveryPath: "/recover" });
  const due = await retryDueAt(db, f.operation);
  await db.query("UPDATE public.subscription_retry_obligations SET renewal_quarantined_until=$2::timestamptz+interval '1 day' WHERE id=$1", [f.obligation, due]);
  const quarantined = await call(db, "subscription_retry_read", [f.operation]);
  expect(await driver.run(due, 500)).not.toContainEqual(expect.objectContaining({ operationId: f.operation }));
  expect(executed).toEqual([]);
  expect(await call(db, "subscription_retry_read", [f.operation])).toEqual(quarantined);
  await expect(call(db, "subscription_retry_prepare", [f.operation, "quarantine:direct", { ...request(f), paymentMethodRef: current.reference }, due]))
    .rejects.toThrow("subscription_retry_not_due_or_ambiguous");
  expect(await call(db, "subscription_retry_read", [f.operation])).toEqual(quarantined);
  await db.query("UPDATE public.subscription_retry_obligations SET renewal_quarantined_until=$2 WHERE id=$1", [f.obligation, due]);
  expect(await driver.run(due, 500)).toContainEqual({ operationId: f.operation, status: "awaiting_provider" });
  expect(executed).toContain(current.reference);
  expect(await call(db, "payment_method_recovery_authority_read", [authority.id])).toMatchObject({ dispatch_key: "repair:dispatch", retry_attempt: 1, method_ref: repaired.reference });
  expect((await db.query("SELECT retry_attempt,attempt_sequence,state FROM public.subscription_retry_obligations WHERE id=$1", [f.obligation])).rows[0])
    .toEqual({ retry_attempt: 2, attempt_sequence: 2, state: "prepared" });
});

it("holds the exact authorized method through admission and re-reads rotation after the method lock", async () => {
  const f = await declined(), m = await method(f, randomUUID(), { recoveryCaseId: f.caseId });
  const authority = await authorize(f, m);
  await call(db, "subscription_retry_schedule_recovery", [f.operation, "lock:schedule", authority.id, AT]);
  const dispatchAt = await retryDueAt(db, f.operation);
  const admission = await pool.connect(), rotation = await pool.connect(); let pending: Promise<unknown> | undefined;
  const pids = (await db.query("SELECT $1::int AS admission,$2::int AS rotation", [
    (await admission.query("SELECT pg_backend_pid() AS pid")).rows[0].pid, (await rotation.query("SELECT pg_backend_pid() AS pid")).rows[0].pid])).rows[0];
  const input = { ...request(f), paymentMethodRef: m.reference };
  try {
    await admission.query("BEGIN");
    expect(await call(admission, "subscription_retry_prepare", [f.operation, "lock:dispatch", input, dispatchAt])).toMatchObject({ execute: true });
    await rotation.query("BEGIN");
    pending = call(rotation, "payment_method_ref_deactivate", ["rotate:blocked", m.id, "revoked", {}]).catch(error => error);
    let blockers: number[] = [];
    for (let n = 0; n < 300 && !blockers.length; n++) blockers = (await db.query("SELECT pg_blocking_pids($1) AS pids", [pids.rotation])).rows[0].pids;
    expect(blockers).toContain(pids.admission);
    await admission.query("ROLLBACK");
    expect(await pending).not.toBeInstanceOf(Error);
    // Rotation now holds the method row; admission must block there and reject its post-rotation state.
    pending = call(admission, "subscription_retry_prepare", [f.operation, "lock:after-rotation", input, dispatchAt]).catch(error => error);
    blockers = [];
    for (let n = 0; n < 300 && !blockers.length; n++) blockers = (await db.query("SELECT pg_blocking_pids($1) AS pids", [pids.admission])).rows[0].pids;
    expect(blockers).toContain(pids.rotation);
    await rotation.query("COMMIT");
    expect(await pending).toMatchObject({ message: "subscription_missing_payment_method_ref" });
    expect((await db.query("SELECT state,attempt_sequence FROM public.subscription_retry_obligations WHERE id=$1", [f.obligation])).rows[0]).toEqual({ state: "waiting", attempt_sequence: 0 });
    expect(await call(db, "payment_method_recovery_authority_read", [authority.id])).toMatchObject({ dispatch_key: null });
  } finally { await Promise.all([admission.query("ROLLBACK"), rotation.query("ROLLBACK")]); await pending; admission.release(); rotation.release(); }
});


it("refuses a direct non-setup event close and leaves the received event and money rows unchanged", async () => {
  const f = await declined(), id = randomUUID();
  await db.query(`INSERT INTO public.payment_provider_attempt_evidence(id,provider,provider_event_id,event_type,processing_status,payload,settlement_intent_id)
    VALUES($1,'card_rail',$1::uuid::text,'payment.succeeded','received','{}',$2)`, [id, f.original.settlementIntentId]);
  const before = await methodRows();
  expect(await call(db, "payment_control_mark_setup_event_processed", [id])).toMatchObject({ setupEventProcessed: { updated: false } });
  expect((await db.query("SELECT processing_status,processed_at FROM public.payment_provider_attempt_evidence WHERE id=$1", [id])).rows)
    .toEqual([{ processing_status: "received", processed_at: null }]);
  expect(await methodRows()).toEqual(before);
});

it("refuses another provider's same-text method at admission and at the dispatch freeze", async () => {
  const f = await declined(), a = await method(f, randomUUID(), { recoveryCaseId: f.caseId });
  const authority = await authorize(f, a);
  await call(db, "subscription_retry_schedule_recovery", [f.operation, "identity:schedule", authority.id, AT]);
  const dispatchAt = await retryDueAt(db, f.operation);
  const b = await store().upsert({ key: randomUUID(), clientId: f.client, subscriptionId: f.subscription, provider: "other_rail",
    methodKind: "card", customer: null, reference: a.reference, mandate: null, status: "active", active: true, expiresAt: null,
    consent: { recoveryCaseId: f.caseId }, payload: {} });
  expect(b.id).not.toBe(a.id);
  expect(await call(db, "payment_method_recovery_authority_read", [authority.id])).toMatchObject({ method_id: a.id, method_ref: a.reference });
  const before = await methodRows();
  await expect(call(db, "subscription_retry_prepare", [f.operation, "identity:prepare", { ...request(f), paymentMethodRef: a.reference }, dispatchAt]))
    .rejects.toThrow("subscription_retry_method_mismatch");
  expect(await methodRows()).toEqual(before);
  // Exercise the bounded writer separately from the caller's admission check.
  await db.query("UPDATE public.subscription_retry_obligations SET state='prepared' WHERE id=$1", [f.obligation]);
  const freezeBefore = await methodRows();
  await expect(call(db, "payment_method_recovery_authority_freeze", [authority.id, f.operation, "identity:freeze", a.reference, dispatchAt]))
    .rejects.toThrow("payment_method_recovery_authority_dispatch_mismatch");
  expect(await methodRows()).toEqual(freezeBefore);
});

it.each(["settlement", "frozen"] as const)("refuses historical %s provider-channel context without reusable evidence and changes no rows", async context => {
  const f = await declined();
  // Isolate each recorded context from method/provider state and from the other channel.
  await db.query("UPDATE public.commerce_settlement_intents SET channel_key=$2 WHERE id=$1", [f.original.settlementIntentId, context === "settlement" ? "card_rail" : "sandbox"]);
  await db.query("UPDATE public.subscription_renewal_operations SET cycle_snapshot=jsonb_set(cycle_snapshot,'{settlementChannelKey}',to_jsonb($2::text)) WHERE id=$1", [f.operation, context === "frozen" ? "card_rail" : "sandbox"]);
  await db.query("INSERT INTO public.subscription_method_states(subscription_id,health_state,method_ref) VALUES($1,'healthy','historical-channel-method')", [f.subscription]);
  const token = randomUUID();
  await db.query("INSERT INTO public.commerce_checkout_recovery_tokens(id,token_hash,order_id,client_id,expires_at) VALUES($1,$2,$3,$4,now()+interval '30 days')",
    [token, randomUUID().replaceAll("-", "").repeat(2), f.original.orderId, f.client]);
  const before = await methodRows();
  expect(await call(db, "subscription_method_uses_recorded_refs", [f.subscription])).toBe(true);
  expect(await createPostgresRecordedSubscriptionMethodReader(db).read(f.subscription)).toEqual({ kind: "unavailable", reason: "method_ref_not_recorded" });
  await expect(call(db, "subscription_retry_prepare", [f.operation, `historical:${context}`, { ...request(f), paymentMethodRef: "historical-channel-method" }, AT]))
    .rejects.toThrow("subscription_missing_payment_method_ref");
  await expect(call(db, "subscription_retry_authorize_recovery", [f.operation, token, "historical-channel-method", "historical-evidence", AT]))
    .rejects.toThrow("subscription_retry_recovery_not_authorized");
  expect(await methodRows()).toEqual(before);
});

it("keeps a hard stop below rung four closed to a bare webhook and repairs it once in webhook-first order", async () => {
  const f = await renewal(pool), original = await prepareOriginal(pool, f);
  await call(db, "subscription_retry_apply_failure", [f.operation, `hard:${f.operation}`, failure(0, AT, "hard_do_not_retry")]);
  await call(db, "subscription_retry_open_case", [f.operation, "failed", "/recover"]);
  const row = (await db.query("SELECT * FROM public.subscription_retry_obligations WHERE renewal_operation_id=$1", [f.operation])).rows[0];
  const subject = { ...f, original, obligation: row.id as string, caseId: row.case_id as string };
  const m = await method(subject, randomUUID(), { recoveryCaseId: subject.caseId });
  expect(row).toMatchObject({ state: "waiting", retry_attempt: 1, next_retry_at: null });
  expect((await db.query("SELECT status FROM public.subscription_dunning_cases WHERE id=$1", [subject.caseId])).rows).toEqual([{ status: "open" }]);
  expect((await db.query("SELECT status FROM public.subscriptions WHERE id=$1", [subject.subscription])).rows).toEqual([{ status: "active" }]);
  const before = await methodRows();
  expect(await call(db, "subscription_try_schedule_recovery_retry", [subject.caseId, m.reference, AT, "method_ref_webhook"]))
    .toEqual({ scheduled: false, reason: "recovery_not_ready" });
  expect((await call(db, "subscription_retry_candidates", [500])).filter((item: { id: string }) => item.id === subject.obligation)).toHaveLength(0);
  expect(await methodRows()).toEqual(before);
  const authority = await authorize(subject, m);
  expect(await call(db, "subscription_retry_schedule_recovery", [subject.operation, "hard:repair", authority.id, AT])).toMatchObject({ scheduled: true });
  expect(await call(db, "subscription_try_schedule_recovery_retry", [subject.caseId, m.reference, AT, "method_ref_webhook"]))
    .toMatchObject({ scheduled: false });
  expect((await call(db, "subscription_retry_candidates", [500])).filter((item: { id: string }) => item.id === subject.obligation)).toHaveLength(1);
  expect((await db.query("SELECT retry_attempt,attempt_sequence FROM public.subscription_retry_obligations WHERE id=$1", [subject.obligation])).rows)
    .toEqual([{ retry_attempt: 1, attempt_sequence: 0 }]);
  expect((await db.query("SELECT count(*)::int AS n FROM public.subscription_events WHERE subscription_id=$1 AND event_type='subscription.retry_scheduled' AND payload->>'source'='subscription.payment_recovery'", [subject.subscription])).rows).toEqual([{ n: 1 }]);
  const dispatchAt = await retryDueAt(db, subject.operation);
  const admission = () => call(db, "subscription_retry_decision", [subject.obligation, dispatchAt]);
  expect(await admission()).toMatchObject({ route: "authorized", failureClass: "hard_do_not_retry" });
  await call(db, "payment_method_ref_deactivate", [randomUUID(), m.id, "revoked", {}]);
  expect(await admission()).toMatchObject({ route: "customer" });
  await expect(call(db, "subscription_retry_prepare", [subject.operation, randomUUID(),
    { ...request(subject), paymentMethodRef: m.reference }, dispatchAt])).rejects.toThrow("subscription_missing_payment_method_ref");
});

// Execute identical public lifecycle requests before and after the method forward.
// All identifiers are discarded from the comparison; observable verdicts remain.
async function sandboxCompatibilityFixture(channel: "sandbox" | "captured", initialProvider = false) {
  const purchase = await nativeNoticeOrder(db, db, undefined, "subscription", channel);
  const { client, order, sku, variantId } = purchase, source = randomUUID();
  if (initialProvider) {
    const control = createPostgresProviderPaymentControlPort(db, { dunningTemplateSlug: "failed", recoveryUrlPath: "/recover", recoveryTemplateSlug: "recovered" });
    await control.createIntent({ idempotencyKey: `provider:${order}`, targetKind: "one_time_order", orderId: order,
      subscriptionId: null, subscriptionCycleId: null, amountMinor: 200, currency: "XXX", metadata: {}, channelKey: channel, at: AT });
    const attempt = await control.prepareProviderAttempt({ idempotencyKey: `prepare:${order}`, paymentIntentId: purchase.intent, provider: "card_rail",
      providerIdempotencyKey: `provider:${order}`, providerRequestFingerprint: "e".repeat(64), providerFlow: "one_time_payment", paymentMethodRef: "initial-method", requestPayload: {} });
    await control.finalizeProviderAttempt({ idempotencyKey: `finalize:${order}`, paymentIntentId: purchase.intent, paymentAttemptId: attempt.paymentAttemptId,
      providerIdempotencyKey: `provider:${order}`, providerRequestFingerprint: "e".repeat(64), providerAttemptId: `attempt:${order}`, providerSessionId: null,
      attemptStatus: "processing", nextActionKind: null, requestPayload: {}, responsePayload: {} });
    const ingress = createPostgresPaymentWebhookControlPort(db, { dunningTemplateSlug: "failed", recoveryUrlPath: "/recover", recoveryTemplateSlug: "recovered" });
    const observed = await ingress.ingestPaymentEvent({
      provider: "card_rail", providerEventId: `fixture-capture:${order}`, eventType: "payment.succeeded",
      paymentIntentId: purchase.intent, paymentAttemptId: attempt.paymentAttemptId, providerPaymentId: `attempt:${order}`,
      amountMinor: 200, currency: "XXX", occurredAt: AT, rawPayload: {}, capturedAmountBasis: "provider_capture_v1",
    });
    await control.applyPaymentResult({ idempotencyKey: `result:${order}`, paymentIntentId: purchase.intent,
      paymentEventId: observed.paymentEventId, resultStatus: "succeeded", occurredAt: AT, failureReason: null });
  } else await purchase.settle();
  await call(db, "subscription_declare_provisional_activation", [`declare:${order}`, order, 28]);
  const facts = { settlementChannelKey: "sandbox", authorizationRef: "sandbox-authorization", unattendedChargeAuthorizedAt: new Date().toISOString(),
    payerAccountRef: null, methodRef: "compatibility-method", methodEvidenceRef: "sandbox-evidence", stockSourceKey: source,
    templateId: "compatibility-template", cadenceDays: 28, currency: "XXX", lines: [{ lineOrdinal: 1, sku, quantity: 2, unitAmountMinor: 100 }],
    shippingAmountMinor: 0, acquisitionRef: null };
  await call(db, "subscription_register_renewal_purchase", [order, facts]);
  const external = (await db.query("SELECT external_ref FROM public.commerce_settlement_intents WHERE id=$1", [purchase.intent])).rows[0].external_ref;
  const activation = await call(db, "subscription_activate_from_captured_payment", [`activate:${order}`, order, createHash("sha256").update(external ?? purchase.intent).digest("hex")]);
  await call(db, "subscription_complete_renewal_attachment", [order]);
  const subscription = String(activation.subscriptionId), actor = randomUUID();
  await db.query("INSERT INTO public.subscription_lines(subscription_id,variant_id,quantity,sort_order,is_addon,unit_price_minor,currency_code) VALUES($1,$2,2,0,false,100,'XXX')", [subscription, variantId]);
  await db.query("UPDATE public.subscriptions SET next_cycle_at=now()+interval '4 days',updated_at=now()-interval '6 days',started_at=now()-interval '1 year' WHERE id=$1", [subscription]);
  return { client, subscription, actor, source, sku, order, intent: purchase.intent };
}
type SandboxCompatibilityOutcome = {
  reminder: boolean; reactivation: string; autoResume: string; authorizedTokenRevoked: boolean;
  scheduled: boolean; scheduleReplay: boolean; retry: boolean; retryReplay: boolean; replayUnchanged: boolean;
};
async function sandboxCompatibilityOutcomes() {
  const outcomes: SandboxCompatibilityOutcome[] = [];
  for (const channel of ["sandbox", "captured"] as const) {
    await db.query("BEGIN");
    try {
      const f = await sandboxCompatibilityFixture(channel);
      await call(db, "dunning_lifecycle_renewal_reminder_enqueue", [500, 3 * 86400, 5 * 86400, 86400, 86400]);
      const reminder = (await db.query("SELECT 1 FROM public.subscription_reminder_ledger WHERE subscription_id=$1 AND reminder_kind='renewal_due_soon'", [f.subscription])).rowCount === 1;
      const command = (action: string, payload: unknown = {}) => call(db, "subscription_command_apply",
        [f.actor, f.client, `${action}:${f.subscription}`, f.subscription, action, payload]);
      await command("cancel");
      const reactivated = await command("reactivate", { confirmedChargeTiming: true });
      await command("pause", { pausePreset: "2_weeks" });
      const end = (await db.query("SELECT to_char(ends_at AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"') AS ends_at FROM public.subscription_pause_windows WHERE subscription_id=$1 AND resumed_at IS NULL", [f.subscription])).rows[0].ends_at;
      await call(db, "subscription_auto_resume_due", [500, end]);
      const resumed = (await db.query("SELECT status,to_char(next_cycle_at AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"') AS scheduled FROM public.subscriptions WHERE id=$1", [f.subscription])).rows[0];
      const scheduled = resumed.scheduled;
      const snapshot = { contractVersion: "platform.subscription.renewal.v1", subscriptionId: f.subscription, clientId: f.client, scheduledAt: scheduled,
        cycleNumber: 1, currency: "XXX", stockSourceKey: f.source, settlementChannelKey: "sandbox", authorizationRef: "sandbox-authorization",
        payerAccountRef: null, totalAmountMinor: 200, lines: [{ lineOrdinal: 1, sku: f.sku, quantity: 2, unitAmountMinor: 100 }] };
      await db.query(`INSERT INTO public.fulfillment_stock_current(source_key,sku,total_quantity,for_sale_quantity,reserved_unavailable_quantity,inventory_class,
        last_synced_at,stale_after,sync_run_id,idempotency_key,operation_fingerprint) VALUES($1,$2,10,10,0,'sellable',now(),$5::timestamptz+interval '30 days','compatibility',$3,$4)`, [f.source, f.sku, randomUUID(), "a".repeat(64), scheduled]);
      const identity = await call(db, "subscription_renewal_identity", [f.subscription, scheduled]);
      const claimed = await call(db, "subscription_claim_due_renewal", [identity, "b".repeat(64), snapshot, "compatibility", 300, scheduled]);
      await call(db, "fulfillment_reserve_subscription_renewal", [claimed.operationId, claimed.claimToken, 900, scheduled]);
      const original = await call(db, "commerce_prepare_subscription_renewal", [claimed.operationId, claimed.claimToken, scheduled]);
      await call(db, "commerce_acknowledge_subscription_renewal_attempt", [claimed.operationId, "b".repeat(64), "compatibility-attempt", scheduled]);
      const failed = await call(db, "subscription_retry_apply_failure", [claimed.operationId, `failed:${identity}`, failure(0, scheduled)]);
      const opened = await call(db, "subscription_retry_open_case", [claimed.operationId, "failed", "/recover"]);
      const due = failed.next_retry_at, tokenHash = randomUUID().replaceAll("-", "").repeat(2);
      await db.query("SELECT public.dunning_lifecycle_issue_recovery_token($1,$2,$3::timestamptz+interval '30 days')", [opened.caseId, tokenHash, due]);
      const token = (await db.query("SELECT id FROM public.commerce_checkout_recovery_tokens WHERE token_hash=$1", [tokenHash])).rows[0].id;
      const auth = await call(db, "subscription_retry_authorize_recovery", [claimed.operationId, token, "compatibility-method", "sandbox-evidence", due]);
      const authorizedTokenRevoked = (await db.query("SELECT revoked_at IS NOT NULL AS revoked FROM public.commerce_checkout_recovery_tokens WHERE id=$1", [token])).rows[0].revoked;
      const scheduleArgs = [claimed.operationId, `schedule:${identity}`, auth.id, due];
      const schedule = await call(db, "subscription_retry_schedule_recovery", scheduleArgs);
      const scheduleReplay = await call(db, "subscription_retry_schedule_recovery", scheduleArgs);
      const input = { paymentIntentId: original.settlementIntentId, orderRef: original.orderId, amountMinor: 200, currency: "XXX",
        idempotencyKey: `execute:${identity}`, providerIdempotencyKey: `provider:${identity}`, providerRequestFingerprint: "c".repeat(64), paymentMethodRef: "compatibility-method" };
      const prepared = await call(db, "subscription_retry_prepare", [claimed.operationId, `prepare:${identity}`, input, due]);
      const before = await methodRows(false);
      const replay = await call(db, "subscription_retry_prepare", [claimed.operationId, `prepare:${identity}`, input, due]);
      outcomes.push({ reminder, reactivation: reactivated.status, autoResume: resumed.status, authorizedTokenRevoked,
        scheduled: schedule.scheduled, scheduleReplay: JSON.stringify(scheduleReplay) === JSON.stringify(schedule), retry: prepared.execute,
        retryReplay: replay.replayed && !replay.execute, replayUnchanged: JSON.stringify(await methodRows(false)) === JSON.stringify(before) });
    } finally { await db.query("ROLLBACK"); }
  }
  return outcomes;
}
it("preserves identical sandbox retry, recovery, reactivation, auto-resume and reminder outcomes across the forward, including a captured initial checkout", async () => {
  const expected = { reminder: true, reactivation: "applied", autoResume: "active", authorizedTokenRevoked: true,
    scheduled: true, scheduleReplay: true, retry: true, retryReplay: true, replayUnchanged: true };
  expect(sandboxBefore).toEqual([expected, expected]);
  expect(await sandboxCompatibilityOutcomes()).toEqual(sandboxBefore);
});
it.each(["inactive_ref", "provider_marker", "provider_state", "real_renewal", "provider_retry"] as const)("retains strict authority for %s after a mixed sandbox attachment", async signal => {
  await db.query("BEGIN");
  try {
    const f = await sandboxCompatibilityFixture("captured");
    expect(await call(db, "subscription_method_uses_recorded_refs", [f.subscription])).toBe(false);
    if (signal === "inactive_ref") {
      const m = await method(f, `inactive:${f.subscription}`);
      await call(db, "payment_method_ref_deactivate", [randomUUID(), m.id, "revoked", {}]);
    } else if (signal === "provider_marker") await db.query("UPDATE public.subscription_method_states SET provider_kind='card_rail' WHERE subscription_id=$1", [f.subscription]);
    else if (signal === "provider_state") {
      // Installer-owned historical marker isolates this predicate independently of channel labels.
      await db.query(`INSERT INTO public.payment_provider_states(id,target_kind,subscription_id,subscription_cycle_id)
        SELECT $1,'subscription_cycle',$2,subscription_cycle_id FROM public.commerce_orders WHERE id=$3`, [f.intent, f.subscription, f.order]);
    }
    else {
      const at = (await db.query("SELECT to_char(next_cycle_at AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"') AS scheduled FROM public.subscriptions WHERE id=$1", [f.subscription])).rows[0].scheduled;
      const identity = await call(db, "subscription_renewal_identity", [f.subscription, at]);
      const snapshot = { contractVersion: "platform.subscription.renewal.v1", subscriptionId: f.subscription, scheduledAt: at, cycleNumber: 1,
        currency: "XXX", totalAmountMinor: 200, settlementChannelKey: signal === "real_renewal" ? "card_rail" : "sandbox", lines: [{ sku: f.sku, quantity: 2, unitAmountMinor: 100 }] };
      const claimed = await call(db, "subscription_claim_due_renewal", [identity, "d".repeat(64), snapshot, "compatibility", 300, at]);
      if (signal === "provider_retry") {
        // The provider receipt is durable independent evidence, even with sandbox channel labels.
        const cycle = randomUUID(), order = randomUUID(), intent = randomUUID(), obligation = randomUUID();
        await db.query("INSERT INTO public.subscription_cycles(id,subscription_id,scheduled_at,status) VALUES($1,$2,$3,'payment_pending')", [cycle, f.subscription, at]);
        await db.query("INSERT INTO public.commerce_orders(id,client_id,currency_code,total_amount_minor,subscription_cycle_id) VALUES($1,$2,'XXX',200,$3)", [order, f.client, cycle]);
        await db.query("INSERT INTO public.commerce_order_items(order_id,line_ordinal,quantity,unit_amount_minor,line_amount_minor) VALUES($1,1,2,100,200)", [order]);
        await db.query("INSERT INTO public.commerce_settlement_intents(id,order_id,channel_key,amount_minor,currency_code,open_idempotency_key,status) VALUES($1,$2,'sandbox',200,'XXX',$1::uuid::text,'failed')", [intent, order]);
        await db.query(`INSERT INTO public.subscription_retry_obligations(id,renewal_operation_id,subscription_id,logical_cycle_number,scheduled_at,cycle_id,order_id,settlement_intent_id,identity_key,operation_fingerprint,cycle_snapshot)
          VALUES($1,$2,$3,1,$4,$5,$6,$7,$8,$9,$10)`, [obligation, claimed.operationId, f.subscription, at, cycle, order, intent, identity, "d".repeat(64), snapshot]);
        await db.query("INSERT INTO public.subscription_retry_receipts(obligation_id,receipt_key,kind,attempt_sequence,input,result) VALUES($1,$2,'failure',0,$3,'{}')", [obligation, randomUUID(), { provider: "card_rail", paymentAttemptId: randomUUID() }]);
      }
    }
    expect(await call(db, "subscription_method_uses_recorded_refs", [f.subscription])).toBe(true);
    const before = await methodRows();
    expect(await call(db, "subscription_method_chargeable_unattended", [f.subscription])).toBe(false);
    expect(await createPostgresRecordedSubscriptionMethodReader(db).read(f.subscription)).toEqual({ kind: "unavailable", reason: "method_ref_not_recorded" });
    expect(await methodRows()).toEqual(before);
  } finally { await db.query("ROLLBACK"); }
});

it("keeps real-history lifecycle refusals and reminder/auto-resume skips free of business effects", async () => {
  await db.query("BEGIN");
  try {
    const f = await sandboxCompatibilityFixture("captured");
    // Isolate producer selection from earlier independent fixtures in this transaction.
    await db.query("UPDATE public.subscriptions SET status='cancelled' WHERE id<>$1", [f.subscription]);
    await db.query("UPDATE public.subscription_method_states SET provider_kind='card_rail' WHERE subscription_id=$1", [f.subscription]);
    let before = await methodRows();
    await call(db, "dunning_lifecycle_renewal_reminder_enqueue", [500, 3 * 86400, 5 * 86400, 86400, 86400]);
    expect((await db.query("SELECT id FROM public.subscription_reminder_ledger WHERE subscription_id=$1", [f.subscription])).rows).toEqual([]);
    expect(await methodRows()).toEqual(before);
    const command = (action: string, payload: unknown = {}) => call(db, "subscription_command_apply", [f.actor, f.client, `${action}:${f.subscription}`, f.subscription, action, payload]);
    await command("cancel");
    before = await methodRows();
    expect(await command("reactivate", { confirmedChargeTiming: true })).toMatchObject({ status: "refused", reason: "subscription_command_payment_blocked" });
    // The normal command refusal receipt is audit-only; all business/evidence rows retain xmin.
    expect(await methodRows()).toEqual(before);
    await db.query("UPDATE public.subscriptions SET status='active' WHERE id=$1", [f.subscription]);
    await command("pause", { pausePreset: "2_weeks" });
    const window = (await db.query("SELECT id,to_char(ends_at AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"') AS ends_at FROM public.subscription_pause_windows WHERE subscription_id=$1 AND resumed_at IS NULL", [f.subscription])).rows[0];
    before = await methodRows();
    await call(db, "subscription_auto_resume_due", [500, window.ends_at]);
    expect((await db.query("SELECT resumed_at FROM public.subscription_pause_windows WHERE id=$1", [window.id])).rows[0].resumed_at).toBeNull();
    expect(await methodRows()).toEqual(before);
  } finally { await db.query("ROLLBACK"); }
});

it("selects strict authority for an initial purchase's one-time provider state and attempt linked only through its order", async () => {
  await db.query("BEGIN");
  try {
    const f = await sandboxCompatibilityFixture("captured", true);
    const state = (await db.query("SELECT target_kind,subscription_id,subscription_cycle_id,active_attempt_id FROM public.payment_provider_states WHERE id=$1", [f.intent])).rows[0];
    expect(state).toMatchObject({ target_kind: "one_time_order", subscription_id: null, subscription_cycle_id: null, active_attempt_id: expect.any(String) });
    expect(await call(db, "subscription_method_uses_recorded_refs", [f.subscription])).toBe(true);
    expect(await call(db, "subscription_method_has_recorded_ref", [f.subscription])).toBe(false);
    // Original renewal evidence remains legacy until a recorded row exists.
    expect(await createPostgresPurchaseRenewalWriter(db).readMethod(f.subscription)).toMatchObject({ healthState: "healthy", methodRef: "compatibility-method" });
    const at = (await db.query("SELECT to_char(next_cycle_at AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"') AS at FROM public.subscriptions WHERE id=$1", [f.subscription])).rows[0].at;
    expect(await createPostgresRenewalStore(db, createNativeRenewalCodec()).readMandateEvidence({ subscriptionId: f.subscription, scheduledAt: at, scheduledInstant: Date.parse(at) }))
      .toMatchObject({ authorized: true });
    const principal = randomUUID();
    await db.query("UPDATE public.clients SET principal_id=$2 WHERE id=$1", [f.client, principal]);
    expect((await accountMethodSources({ ...f, principal }).readPaymentEvidence([f.subscription])).get(f.subscription)?.healthState).toBe("method_missing");
    const before = await methodRows();
    expect(await call(db, "subscription_method_chargeable_unattended", [f.subscription])).toBe(false);
    expect(await createPostgresRecordedSubscriptionMethodReader(db).read(f.subscription)).toEqual({ kind: "unavailable", reason: "method_ref_not_recorded" });
    expect(await methodRows()).toEqual(before);
  } finally { await db.query("ROLLBACK"); }
});
function accountMethodSources(f: { client: string; principal: string }) {
  const scope = { principalId: f.principal, clientId: f.client };
  return createPostgresAccountReadSources(db, { ...scope, orders: createPostgresCustomerOrderHistoryReadStore(db, { ...scope, readInvoiceSummaries: async () => new Map() }),
    orderProjection: { automaticHoldSource: "fixture.hold", automaticReleaseSource: "fixture.release", orderReference: id => id,
      presentation: { display: () => ({ title: "Fixture", variantName: null, productSlug: null, displayLabel: null, accentColor: null }) },
      fulfillmentEvidence: () => ({ trackingReferences: [], trackingNumbers: [], trackingNumber: null, trackingUrl: null, carrierKind: null, service: null, trackingTimeline: [] }) },
    now: () => AT, additional: { readExtension: async () => null, readNextCharges: async () => new Map() } });
}
it.each(["revoked", "expired", "expiring"] as const)("all native readers retain recorded authority after a sandbox subscription's real method is %s", async status => {
  await db.query("BEGIN");
  try {
    const f = await sandboxCompatibilityFixture("sandbox"), principal = randomUUID();
    await db.query("UPDATE public.clients SET principal_id=$2 WHERE id=$1", [f.client, principal]);
    const writer = createPostgresPurchaseRenewalWriter(db), sources = accountMethodSources({ ...f, principal });
    expect(await writer.readMethod(f.subscription)).toMatchObject({ healthState: "healthy", methodRef: "compatibility-method" });
    const m = await method(f, `recorded:${f.subscription}`);
    expect((await db.query("SELECT provider_kind FROM public.subscription_method_states WHERE subscription_id=$1", [f.subscription])).rows[0].provider_kind).toBeNull();
    expect(await writer.readMethod(f.subscription)).toMatchObject({ healthState: "healthy", methodRef: m.reference });
    if (status === "revoked") await call(db, "payment_method_ref_deactivate", [randomUUID(), m.id, "revoked", {}]);
    else await db.query("UPDATE public.payment_method_refs SET expires_at=now()+$2::interval WHERE id=$1", [m.id, status === "expired" ? "-1 second" : "10 days"]);
    expect(await call(db, "subscription_method_uses_recorded_refs", [f.subscription])).toBe(true);
    expect(await call(db, "subscription_method_has_recorded_ref", [f.subscription])).toBe(true);
    expect((await sources.readPaymentEvidence([f.subscription])).get(f.subscription)?.healthState).toBe(status === "revoked" ? "method_missing" : "method_expiring");
    expect(await writer.readMethod(f.subscription)).toMatchObject({ healthState: status === "revoked" ? "method_missing" : "method_expiring", methodRef: status === "revoked" ? null : m.reference });
    const at = (await db.query("SELECT to_char(next_cycle_at AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"') AS at FROM public.subscriptions WHERE id=$1", [f.subscription])).rows[0].at;
    const evidence = await createPostgresRenewalStore(db, createNativeRenewalCodec()).readMandateEvidence({ subscriptionId: f.subscription, scheduledAt: at, scheduledInstant: Date.parse(at) });
    expect(evidence.authorized).toBe(status === "expiring");
    expect(await call(db, "subscription_method_chargeable_unattended", [f.subscription])).toBe(status === "expiring");
  } finally { await db.query("ROLLBACK"); }
});
it("reads the card of a paused or cancelled subscription as healthy only while it can be charged", async () => {
  await db.query("BEGIN");
  try {
    const f = await sandboxCompatibilityFixture("sandbox"), principal = randomUUID();
    await db.query("UPDATE public.clients SET principal_id=$2 WHERE id=$1", [f.client, principal]);
    const m = await method(f, `recorded:${f.subscription}`);
    const health = async (status: string, expiresIn: string | null) => {
      await db.query("UPDATE public.subscriptions SET status=$2 WHERE id=$1", [f.subscription, status]);
      await db.query("UPDATE public.payment_method_refs SET expires_at=now()+$2::interval WHERE id=$1", [m.id, expiresIn]);
      return (await accountMethodSources({ ...f, principal }).readPaymentEvidence([f.subscription])).get(f.subscription)?.healthState;
    };
    const states = async (expiresIn: string | null) => [await health("active", expiresIn), await health("paused", expiresIn), await health("cancelled", expiresIn)];
    expect(await states(null)).toEqual(["healthy", "healthy", "healthy"]);
    // Resume and restart accept a card until its last day. The warning before that belongs to an active subscription.
    expect(await states("10 days")).toEqual(["method_expiring", "healthy", "healthy"]);
    expect(await states("-1 second")).toEqual(["method_expiring", null, null]);
    await call(db, "payment_method_ref_deactivate", [randomUUID(), m.id, "revoked", {}]);
    expect([await health("paused", null), await health("cancelled", null)]).toEqual([null, null]);
  } finally { await db.query("ROLLBACK"); }
});
it("validates and trims setup keys before ownership lookup or provider I/O", async () => {
  const f = await subject(), keys: string[] = [], queries: string[] = [];
  const lane = createPostgresPaymentMethodSetup({ async query(sql, values) { queries.push(sql); return db.query(sql, values); } }, {
    enabled: () => true, ensureCustomer: async input => { keys.push(input.idempotencyKey); return "customer"; },
    methodPort: { async setupMethod(input) { keys.push(input.idempotencyKey); return { kind: "ready", setupRef: "setup", handoff: { kind: "client-confirmed", payload: "transient" as never }, replayed: false }; } } });
  for (const key of ["", "       ", "1234567", "x".repeat(181)]) expect(await lane.execute(f.principal, { subscriptionId: f.subscription, idempotencyKey: key })).toEqual({ kind: "invalid" });
  expect(queries).toEqual([]); expect(keys).toEqual([]);
  for (const key of ["  stable-key  ", "stable-key", "stable-key\t"]) expect(await lane.execute(f.principal, { subscriptionId: f.subscription, idempotencyKey: key })).toMatchObject({ kind: "ready" });
  expect(keys).toEqual(Array.from({ length: 3 }, () => [`account-card-customer:${f.subscription}:stable-key`, `account-card-setup:${f.subscription}:stable-key`]).flat());
  for (const key of ["a".repeat(8), `  ${"b".repeat(180)}  `]) expect(await lane.execute(f.principal, { subscriptionId: f.subscription, idempotencyKey: key })).toMatchObject({ kind: "ready" });
  expect(keys.slice(-4)).toEqual([`account-card-customer:${f.subscription}:${"a".repeat(8)}`, `account-card-setup:${f.subscription}:${"a".repeat(8)}`,
    `account-card-customer:${f.subscription}:${"b".repeat(180)}`, `account-card-setup:${f.subscription}:${"b".repeat(180)}`]);
});
it("selects only the newest open case for a durable method update", async () => {
  const f = await declined(), m = await method(f), newer = randomUUID(), closed = randomUUID();
  await db.query("INSERT INTO public.subscription_dunning_cases(id,subscription_id,client_id,status,idempotency_key,opened_at,recovered_at) VALUES($1,$2,$3,'open',$1::uuid::text,now()+interval '1 second',NULL),($4,$2,$3,'recovered',$4::uuid::text,now()+interval '2 seconds',now()+interval '2 seconds')", [newer, f.subscription, f.client, closed]);
  expect((await store().read("card_rail", m.reference))?.open_case_id).toBe(newer);
  const event = { provider: "card_rail", providerEventId: randomUUID(), providerPaymentId: "setup", eventType: "setup.succeeded" as const, occurredAt: AT, rawPayload: {},
    reusableMethod: { clientId: f.client, subscriptionId: f.subscription, providerMethodRef: m.reference, methodKind: "card", status: "active" as const } };
  const before = await methodRows();
  expect(await schedulePostgresRetryOnDurableMethodUpdate(db, event)).toEqual({ outcome: "not_scheduled", reason: "cycle_not_retryable" });
  expect(await methodRows()).toEqual(before);
  const body = (await db.query("SELECT pg_get_functiondef('public.payment_method_ref_read(text,text)'::regprocedure) AS body")).rows[0].body;
  // Retain the query-shape contract against the actual bounded native reader.
  const calls = { subscription_dunning_cases: {
    eq: [...body.matchAll(/(?:WHERE|AND)\s+(subscription_id|status)\s*=\s*(m\.subscription_id|'[^']*')/gu)].map((match: RegExpMatchArray) => [match[1], match[2] === "m.subscription_id" ? f.subscription : match[2].slice(1, -1)]),
    order: [...body.matchAll(/ORDER BY\s+(\w+)\s+(ASC|DESC)/gu)].map((match: RegExpMatchArray) => [match[1], { ascending: match[2] === "ASC" }]),
    limit: [...body.matchAll(/LIMIT\s+(\d+)/gu)].map((match: RegExpMatchArray) => Number(match[1])),
  } };
  const SUBSCRIPTION_ID = f.subscription;
  expect(calls.subscription_dunning_cases).toEqual({
    eq: [["subscription_id", SUBSCRIPTION_ID], ["status", "open"]],
    order: [["opened_at", { ascending: false }]],
    limit: [1],
  });
});

it("writes a published future expiry and retains it on a digits-only native lifecycle refresh", async () => {
  const f = await subject(), m = await method(f, randomUUID(), { recurringModel: "O", source: "rail_webhook" });
  const expiresAt = (await db.query("SELECT now()+interval '1 year' AS at")).rows[0].at.toISOString();
  expect(await applyPostgresPaymentMethodLifecycleEvent(db, lifecycle(m.reference, "method_updated", { schemeLabel: "visa", lastDigits: "8210", expiresAt: expiresAt })))
    .toEqual({ outcome: "metadata_refreshed", reason: null });
  const read = () => db.query("SELECT expires_at,active,consent_snapshot FROM public.payment_method_refs WHERE id=$1", [m.id]);
  expect((await read()).rows[0]).toMatchObject({ expires_at: new Date(expiresAt), active: true,
    consent_snapshot: { source: "rail_webhook", recurringModel: "O", methodScheme: "visa", methodLastDigits: "8210", methodExpiresAt: expiresAt } });
  await applyPostgresPaymentMethodLifecycleEvent(db, { ...lifecycle(m.reference), replacement: { schemeLabel: null, lastDigits: "0001", expiresAt: null } });
  expect((await read()).rows[0].expires_at).toEqual(new Date(expiresAt));
});

it("selects strict authority for provider delivery evidence linked to an initial intent without a provider-state row", async () => {
  await db.query("BEGIN");
  try {
    const f = await sandboxCompatibilityFixture("captured");
    expect(await call(db, "subscription_method_uses_recorded_refs", [f.subscription])).toBe(false);
    const control = createPostgresPaymentWebhookControlPort(db, { dunningTemplateSlug: "failed", recoveryUrlPath: "/recover", recoveryTemplateSlug: "recovered" });
    await control.ingestPaymentEvent({ provider: "card_rail", providerEventId: randomUUID(), providerPaymentId: "initial-payment",
      paymentIntentId: f.intent, eventType: "payment.succeeded", amountMinor: 200, currency: "XXX", occurredAt: AT, rawPayload: {} });
    expect((await db.query("SELECT count(*)::int AS n FROM public.payment_provider_states WHERE id=$1", [f.intent])).rows[0].n).toBe(0);
    expect((await db.query("SELECT count(*)::int AS n FROM public.payment_provider_attempt_evidence WHERE settlement_intent_id=$1", [f.intent])).rows[0].n).toBe(1);
    const before = await methodRows();
    expect(await call(db, "subscription_method_uses_recorded_refs", [f.subscription])).toBe(true);
    expect(await call(db, "subscription_method_chargeable_unattended", [f.subscription])).toBe(false);
    expect(await methodRows()).toEqual(before);
  } finally { await db.query("ROLLBACK"); }
});

it("orders payment method registrations by event time, tombstones absent revocations, blocks CAS revival, and records revocation events", async () => {
  await db.query("BEGIN");
  try {
    const f = await subject();
    const newerAt = "2029-05-02T12:00:00.000Z";
    const olderAt = "2029-05-01T12:00:00.000Z";
    const newer = await store().upsert({
      key: `setup-newer:${randomUUID()}`, clientId: f.client, subscriptionId: f.subscription, provider: "card_rail",
      methodKind: "card", customer: `customer:${f.client}`, reference: `pm-newer-${randomUUID()}`, mandate: null,
      status: "active", active: true, expiresAt: null, consent: { recurringModel: "O" }, payload: { _eventOccurredAt: newerAt },
    });
    const olderRef = `pm-older-${randomUUID()}`;
    const older = await store().upsert({
      key: `setup-older:${randomUUID()}`, clientId: f.client, subscriptionId: f.subscription, provider: "card_rail",
      methodKind: "card", customer: `customer:${f.client}`, reference: olderRef, mandate: null,
      status: "active", active: true, expiresAt: null, consent: { recurringModel: "O" }, payload: { _eventOccurredAt: olderAt },
    });
    const afterOutOfOrder = await db.query(
      "SELECT id, active, status FROM public.payment_method_refs WHERE id IN ($1,$2)",
      [newer.id, older.id],
    );
    expect(afterOutOfOrder.rows.find(r => r.id === newer.id)).toMatchObject({ active: true, status: "active" });
    expect(afterOutOfOrder.rows.find(r => r.id === older.id)).toMatchObject({ active: false, status: "inactive" });

    // CAS anti-revival: an incoming active upsert cannot revive the deactivated older method.
    await store().upsert({
      key: `cas-revive:${randomUUID()}`, clientId: f.client, subscriptionId: f.subscription, provider: "card_rail",
      methodKind: "card", customer: `customer:${f.client}`, reference: olderRef, mandate: null,
      status: "active", active: true, expiresAt: null, consent: { recurringModel: "O" }, payload: { _eventOccurredAt: "2029-05-03T12:00:00.000Z" },
    });
    expect((await db.query("SELECT active, status FROM public.payment_method_refs WHERE id=$1", [older.id])).rows[0])
      .toEqual({ active: false, status: "inactive" });

    // Tombstone: a revocation arriving before registration blocks an older late setup.
    const preRevokedRef = `pm-tomb-${randomUUID()}`;
    expect(await applyPostgresPaymentMethodLifecycleEvent(db, {
      providerKind: "card_rail", providerMethodRef: preRevokedRef, providerEventId: randomUUID(),
      occurredAt: newerAt, kind: "method_revoked",
    })).toEqual({ outcome: "tombstoned", reason: "method_ref_absent" });
    await store().upsert({
      key: `late-after-tombstone:${randomUUID()}`, clientId: f.client, subscriptionId: f.subscription, provider: "card_rail",
      methodKind: "card", customer: `customer:${f.client}`, reference: preRevokedRef, mandate: null,
      status: "active", active: true, expiresAt: null, consent: { recurringModel: "O" }, payload: { _eventOccurredAt: olderAt },
    });
    expect((await db.query("SELECT active, status FROM public.payment_method_refs WHERE provider_method_ref=$1", [preRevokedRef])).rows[0])
      .toEqual({ active: false, status: "revoked" });

    // Deactivation with method_revoked sets status='revoked' and emits subscription.payment_method.revoked event.
    expect(await applyPostgresPaymentMethodLifecycleEvent(db, {
      providerKind: "card_rail", providerMethodRef: (await store().read("card_rail", `pm-newer-${newer.id}`))?.provider_method_ref ?? (await db.query("SELECT provider_method_ref FROM public.payment_method_refs WHERE id=$1", [newer.id])).rows[0].provider_method_ref,
      providerEventId: randomUUID(), occurredAt: "2029-05-04T12:00:00.000Z", kind: "method_revoked",
    })).toEqual({ outcome: "deactivated", reason: null });
    expect((await db.query("SELECT active, status FROM public.payment_method_refs WHERE id=$1", [newer.id])).rows[0])
      .toEqual({ active: false, status: "revoked" });
    expect((await db.query(
      "SELECT count(*)::int AS n FROM public.subscription_events WHERE subscription_id=$1 AND event_type='subscription.payment_method.revoked'",
      [f.subscription],
    )).rows[0].n).toBe(1);

    // Next cycle 12 hours away (< default 2-day min window) is surfaced by revoked-method scan immediately.
    await db.query("UPDATE public.subscriptions SET next_cycle_at=now()+interval '12 hours' WHERE id=$1", [f.subscription]);
    expect((await db.query("SELECT * FROM public.dunning_lifecycle_scan_at_risk_page_service(2,5,50,NULL,NULL)")).rows
      .some(row => row.subscription_id === f.subscription)).toBe(false);
    expect((await db.query("SELECT * FROM public.dunning_lifecycle_scan_revoked_method_notices_service(50,NULL,NULL)")).rows
      .some(row => row.subscription_id === f.subscription && row.health_state === "method_missing")).toBe(true);

    // Delayed older sibling after a newer sibling was revoked stays inactive; replacement after revocation activates.
    const delayedOldRef = `pm-delayed-${randomUUID()}`;
    await store().upsert({
      key: `delayed-after-revoked-sibling:${randomUUID()}`, clientId: f.client, subscriptionId: f.subscription, provider: "card_rail",
      methodKind: "card", customer: `customer:${f.client}`, reference: delayedOldRef, mandate: null,
      status: "active", active: true, expiresAt: null, consent: { recurringModel: "O" }, payload: { _eventOccurredAt: olderAt },
    });
    expect((await db.query("SELECT active, status FROM public.payment_method_refs WHERE provider_method_ref=$1", [delayedOldRef])).rows[0])
      .toEqual({ active: false, status: "inactive" });

    const replacementRef = `pm-replacement-${randomUUID()}`;
    await store().upsert({
      key: `replacement-after-revoked:${randomUUID()}`, clientId: f.client, subscriptionId: f.subscription, provider: "card_rail",
      methodKind: "card", customer: `customer:${f.client}`, reference: replacementRef, mandate: null,
      status: "active", active: true, expiresAt: null, consent: { recurringModel: "O" }, payload: { _eventOccurredAt: "2029-05-05T12:00:00.000Z" },
    });
    expect((await db.query("SELECT active, status FROM public.payment_method_refs WHERE provider_method_ref=$1", [replacementRef])).rows[0])
      .toEqual({ active: true, status: "active" });

    // Stale upsert against a revoked row preserves its newer metadata.
    await store().upsert({
      key: `stale-on-revoked:${randomUUID()}`, clientId: f.client, subscriptionId: f.subscription, provider: "card_rail",
      methodKind: "card", customer: `customer:${f.client}`, reference: (await db.query("SELECT provider_method_ref FROM public.payment_method_refs WHERE id=$1", [newer.id])).rows[0].provider_method_ref,
      mandate: null, status: "active", active: true, expiresAt: null,
      consent: { recurringModel: "C", staleMarker: true }, payload: { _eventOccurredAt: olderAt, staleOverwrite: true },
    });
    const preserved = (await db.query("SELECT active, status, consent_snapshot, raw_provider_payload FROM public.payment_method_refs WHERE id=$1", [newer.id])).rows[0];
    expect(preserved.active).toBe(false);
    expect(preserved.status).toBe("revoked");
    expect(preserved.consent_snapshot.staleMarker).toBeUndefined();
    expect(preserved.raw_provider_payload.staleOverwrite).toBeUndefined();
  } finally { await db.query("ROLLBACK"); }
});

it("replays payment_method_ref_record_tombstone when p_occurred_at is null across transactions while rejecting key mismatches", async () => {
  const key = `tombstone-null-at:${randomUUID()}`;
  const ref = `pm-null-at-${randomUUID()}`;
  const first = (await db.query(
    "SELECT public.payment_method_ref_record_tombstone($1, 'card_rail', $2, NULL, 'method_revoked', '{}'::jsonb) AS r",
    [key, ref],
  )).rows[0].r;
  expect(first.tombstone.replayed).toBe(false);
  await db.query("SELECT pg_sleep(0.01)");
  const second = (await db.query(
    "SELECT public.payment_method_ref_record_tombstone($1, 'card_rail', $2, NULL, 'method_revoked', '{}'::jsonb) AS r",
    [key, ref],
  )).rows[0].r;
  expect(second.tombstone.replayed).toBe(true);
  await expect(db.query(
    "SELECT public.payment_method_ref_record_tombstone($1, 'card_rail', $2, NULL, 'payment_method_detached', '{}'::jsonb) AS r",
    [key, ref],
  )).rejects.toThrow(/payment_method_ref_idempotency_conflict/);
});

it("keeps active replacement methods active across stale refreshes and detachment of superseded siblings (subscription and account scopes)", async () => {
  await db.query("BEGIN");
  try {
    for (const subscriptionScoped of [true, false] as const) {
      const f = await subject();
      const subId = subscriptionScoped ? f.subscription : null;
      const oldRef = `pm-sub-old-${randomUUID()}`;
      const newRef = `pm-sub-new-${randomUUID()}`;
      const oldRow = await store().upsert({
        key: `old-init:${randomUUID()}`, clientId: f.client, subscriptionId: subId, provider: "card_rail",
        methodKind: "card", customer: `customer:${f.client}`, reference: oldRef, mandate: null,
        status: "active", active: true, expiresAt: null, consent: { recurringModel: "O" }, payload: { _eventOccurredAt: "2029-05-01T12:00:00.000Z" },
      });
      const newRow = await store().upsert({
        key: `new-replace:${randomUUID()}`, clientId: f.client, subscriptionId: subId, provider: "card_rail",
        methodKind: "card", customer: `customer:${f.client}`, reference: newRef, mandate: null,
        status: "active", active: true, expiresAt: null, consent: { recurringModel: "O" }, payload: { _eventOccurredAt: "2029-05-02T12:00:00.000Z" },
      });
      // Detach previously superseded old card at T4 > T2.
      expect(await applyPostgresPaymentMethodLifecycleEvent(db, {
        providerKind: "card_rail", providerMethodRef: oldRef, providerEventId: randomUUID(),
        occurredAt: "2029-05-04T12:00:00.000Z", kind: "method_revoked",
      })).toEqual({ outcome: "deactivated", reason: null });
      // Non-stale refresh on replacement at T3 (T2 < T3 < T4) must keep replacement active.
      await store().upsert({
        key: `new-refresh-after-old-detach:${randomUUID()}`, clientId: f.client, subscriptionId: subId, provider: "card_rail",
        methodKind: "card", customer: `customer:${f.client}`, reference: newRef, mandate: null,
        status: "active", active: true, expiresAt: null, consent: { recurringModel: "O", refreshed: true }, payload: { _eventOccurredAt: "2029-05-03T12:00:00.000Z" },
      });
      const afterNonStale = (await db.query("SELECT active, status, consent_snapshot, last_event_at FROM public.payment_method_refs WHERE id=$1", [newRow.id])).rows[0];
      expect(afterNonStale.active).toBe(true);
      expect(afterNonStale.status).toBe("active");
      expect(afterNonStale.consent_snapshot.refreshed).toBe(true);

      // Stale event for replacement at T0 < T3 (even though oldRef was revoked at T4 > T0) must preserve active replacement and T3 state.
      await store().upsert({
        key: `stale-on-active-replacement:${randomUUID()}`, clientId: f.client, subscriptionId: subId, provider: "card_rail",
        methodKind: "card", customer: `customer:${f.client}`, reference: newRef, mandate: null,
        status: "active", active: true, expiresAt: null, consent: { recurringModel: "C", staleOverwrite: true }, payload: { _eventOccurredAt: "2029-04-30T12:00:00.000Z" },
      });
      const afterStale = (await db.query("SELECT active, status, consent_snapshot, last_event_at FROM public.payment_method_refs WHERE id=$1", [newRow.id])).rows[0];
      expect(afterStale.active).toBe(true);
      expect(afterStale.status).toBe("active");
      expect(afterStale.consent_snapshot.staleOverwrite).toBeUndefined();
      expect(afterStale.last_event_at.toISOString()).toBe("2029-05-03T12:00:00.000Z");
      expect((await db.query("SELECT active, status FROM public.payment_method_refs WHERE id=$1", [oldRow.id])).rows[0])
        .toEqual({ active: false, status: "revoked" });
    }
  } finally { await db.query("ROLLBACK"); }
});

it("keeps group-bound account methods independent of newer account-default siblings during initial bind and refreshes", async () => {
  await db.query("BEGIN");
  try {
    const f = await subject();
    const customerRef = `cus_group_${randomUUID()}`;
    const defaultAt = "2029-05-05T12:00:00.000Z";
    const groupInitialAt = "2029-05-01T12:00:00.000Z";
    const nonGroupStaleAt = "2029-05-01T10:00:00.000Z";
    const groupRefreshAt = "2029-05-02T12:00:00.000Z";

    // Register a newer ordinary account-default card first.
    const defaultRow = await store().upsert({
      key: `account-default:${randomUUID()}`,
      clientId: f.client,
      subscriptionId: null,
      provider: "card_gateway",
      methodKind: "card",
      customer: customerRef,
      reference: `pm-default-${randomUUID()}`,
      mandate: null,
      status: "active",
      active: true,
      expiresAt: null,
      consent: { recurringModel: "O" },
      payload: { _eventOccurredAt: defaultAt },
    });
    expect((await db.query("SELECT active, status FROM public.payment_method_refs WHERE id=$1", [defaultRow.id])).rows[0])
      .toEqual({ active: true, status: "active" });

    // Negative control: an out-of-order non-group provider webhook card behind pm_default is demoted in RPC response, SQL, and receipt.
    const staleNonGroupKey = `provider-webhook:card_gateway:evt-nongroup-${randomUUID()}:method-ref`;
    const staleNonGroupRpc = await call(db, "payment_method_ref_upsert", [
      staleNonGroupKey,
      f.client,
      null,
      "card_gateway",
      "card",
      customerRef,
      `pm-nongroup-${randomUUID()}`,
      null,
      "active",
      true,
      null,
      JSON.stringify({ recurringModel: "O" }),
      JSON.stringify({ _eventOccurredAt: nonGroupStaleAt }),
    ]);
    expect(staleNonGroupRpc.paymentMethodRef).toMatchObject({ active: false, status: "inactive" });
    expect((await db.query("SELECT active, status FROM public.payment_method_refs WHERE id=$1", [staleNonGroupRpc.paymentMethodRef.id])).rows[0])
      .toEqual({ active: false, status: "inactive" });
    expect((await db.query("SELECT response_payload->'paymentMethodRef' AS payload FROM public.payment_method_ref_receipts WHERE scope='commerce.payment_method_ref.upsert' AND idempotency_key=$1", [staleNonGroupKey])).rows[0].payload)
      .toMatchObject({ active: false, status: "inactive" });
    expect((await db.query("SELECT active, status FROM public.payment_method_refs WHERE id=$1", [defaultRow.id])).rows[0])
      .toEqual({ active: true, status: "active" });

    // Out-of-order initial payment.succeeded group-capture webhook behind pm_default stays active and binds the group.
    const orderId = (await db.query(
      "INSERT INTO public.commerce_orders (client_id, currency_code, total_amount_minor, status, metadata) VALUES ($1, 'USD', 5000, 'paid', $2::jsonb) RETURNING id",
      [f.client, JSON.stringify({ quoteSnapshot: { quote: { context: { paymentChannel: "offline_card", purchaseSelection: { lines: [] } } } } })],
    )).rows[0].id as string;
    const intentId = (await db.query(
      "INSERT INTO public.commerce_settlement_intents (order_id, channel_key, status, amount_minor, currency_code, open_idempotency_key, settled_at) VALUES ($1, 'card_gateway', 'settled', 5000, 'USD', $2, $3::timestamptz) RETURNING id",
      [orderId, randomUUID(), groupInitialAt],
    )).rows[0].id as string;
    const paymentId = (await db.query(
      "INSERT INTO public.payment_provider_states (id, target_kind, status, payment_status, provider, provider_payment_id) VALUES ($1, 'one_time_order', 'succeeded', 'succeeded', 'card_gateway', 'pi_group_1') RETURNING payment_id",
      [intentId],
    )).rows[0].payment_id as string;
    const attemptId = (await db.query(
      "INSERT INTO public.payment_provider_attempts (settlement_intent_id, payment_id, provider, provider_attempt_id, idempotency_key, status, amount_minor, currency, request_payload) VALUES ($1, $2, 'card_gateway', 'pi_group_1', $3, 'succeeded', 5000, 'USD', '{\"mode\":\"test\",\"purpose\":\"initial\"}'::jsonb) RETURNING id",
      [intentId, paymentId, randomUUID()],
    )).rows[0].id as string;
    const groupEventId = `evt-group-${randomUUID()}`;
    await db.query(
      "INSERT INTO public.payment_provider_attempt_evidence (provider, provider_event_id, event_type, settlement_intent_id, payment_attempt_id, provider_payment_id, signature_verified) VALUES ('card_gateway', $1, 'payment.succeeded', $2, $3, 'pi_group_1', true)",
      [groupEventId, intentId, attemptId],
    );
    const transitionId = (await db.query(
      "INSERT INTO public.commerce_settlement_transitions (intent_id, from_status, to_status, outcome, idempotency_key, occurred_at) VALUES ($1, 'open', 'settled', 'succeeded', $2, $3::timestamptz) RETURNING id",
      [intentId, randomUUID(), groupInitialAt],
    )).rows[0].id as string;
    await db.query(
      "INSERT INTO public.payment_truth_events (source_event_id, event_fingerprint, ingest_idempotency_key, settlement_intent_id, state, outcome, amount_minor, currency_code, source_evidence, settlement_transition_id, occurred_at, settled_at) VALUES ($1, $2, $3, $4, 'settled', 'captured', 5000, 'USD', $5::jsonb, $6, $7::timestamptz, $7::timestamptz)",
      [randomUUID(), "a".repeat(64), randomUUID(), intentId, JSON.stringify({ sourceKind: "accepted_event", attemptRef: attemptId }), transitionId, groupInitialAt],
    );
    await db.query(
      "INSERT INTO public.subscription_purchase_groups (order_id, cadence_days, source_ordinals, status) VALUES ($1, 28, '{1}', 'pending')",
      [orderId],
    );

    const groupRef = `pm-group-${randomUUID()}`;
    const groupRow = await store().upsert({
      key: `provider-webhook:card_gateway:${groupEventId}:method-ref`,
      clientId: f.client,
      subscriptionId: null,
      provider: "card_gateway",
      methodKind: "card",
      customer: customerRef,
      reference: groupRef,
      mandate: null,
      status: "active",
      active: true,
      expiresAt: null,
      consent: { recurringModel: "O" },
      payload: { _eventOccurredAt: groupInitialAt },
    });
    expect((await db.query("SELECT active, status FROM public.payment_method_refs WHERE id=$1", [groupRow.id])).rows[0])
      .toEqual({ active: true, status: "active" });
    expect((await db.query("SELECT payment_method_ref_id FROM public.subscription_purchase_groups WHERE order_id=$1 AND cadence_days=28", [orderId])).rows[0].payment_method_ref_id)
      .toBe(groupRow.id);
    expect((await db.query("SELECT active, status FROM public.payment_method_refs WHERE id=$1", [defaultRow.id])).rows[0])
      .toEqual({ active: true, status: "active" });

    // Activate the group against the subscription and deliver a method_updated refresh newer than pm_group but still older than pm_default.
    const cycleId = randomUUID();
    await db.query("INSERT INTO public.subscription_cycles (id, subscription_id, scheduled_at, status) VALUES ($1, $2, $3::timestamptz, 'paid')", [cycleId, f.subscription, groupInitialAt]);
    await db.query("SELECT public.subscription_terms_acceptance_record($1, $2, NULL, 'groups-v1', '[]', 'gross_fixed', $3::timestamptz)", [f.client, orderId, groupInitialAt]);
    const acceptanceId = (await db.query("SELECT id FROM public.subscription_terms_acceptances WHERE order_id=$1 LIMIT 1", [orderId])).rows[0].id as string;
    await db.query(
      "UPDATE public.subscription_purchase_groups SET status='active', subscription_id=$2, cycle_id=$3, acceptance_id=$4, activation_key=$5, edit_window_hours=72, purchase_facts=$6::jsonb WHERE order_id=$1 AND cadence_days=28",
      [orderId, f.subscription, cycleId, acceptanceId, randomUUID(), JSON.stringify({ settlementChannelKey: "card_gateway", methodRef: groupRef, payerAccountRef: customerRef })],
    );
    expect((await db.query("SELECT public.subscription_active_method_id($1) AS id", [f.subscription])).rows[0].id).toBe(groupRow.id);

    expect(await applyPostgresPaymentMethodLifecycleEvent(db, {
      providerKind: "card_gateway",
      providerMethodRef: groupRef,
      providerEventId: randomUUID(),
      occurredAt: groupRefreshAt,
      kind: "method_updated",
      replacement: { schemeLabel: "visa", lastDigits: "4242", expiresAt: "2030-12-31T23:59:59.999Z" },
    })).toEqual({ outcome: "metadata_refreshed", reason: null });

    expect((await db.query("SELECT active, status, consent_snapshot FROM public.payment_method_refs WHERE id=$1", [groupRow.id])).rows[0])
      .toMatchObject({ active: true, status: "active", consent_snapshot: { methodLastDigits: "4242" } });
    expect((await db.query("SELECT public.subscription_active_method_id($1) AS id", [f.subscription])).rows[0].id).toBe(groupRow.id);
    expect((await db.query("SELECT active, status FROM public.payment_method_refs WHERE id=$1", [defaultRow.id])).rows[0])
      .toEqual({ active: true, status: "active" });
  } finally { await db.query("ROLLBACK"); }
});

it("serializes concurrent absent-row tombstone vs upsert races without leaving a revoked credential active", async () => {
  const f = await subject();
  const raceRef = `pm-tomb-race-${randomUUID()}`;
  const tombKey = `tombstone-race:${randomUUID()}`;
  const upsertKey = `upsert-race:${randomUUID()}`;
  const sessionA = await pool.connect();
  const sessionB = await pool.connect();
  let pending: Promise<unknown> | undefined;
  try {
    const pidA = (await sessionA.query("SELECT pg_backend_pid() AS pid")).rows[0].pid as number;
    const pidB = (await sessionB.query("SELECT pg_backend_pid() AS pid")).rows[0].pid as number;

    await sessionA.query("BEGIN");
    await call(sessionA, "payment_method_ref_record_tombstone", [
      tombKey, "card_rail", raceRef, "2029-05-02T12:00:00.000Z", "method_revoked", "{}",
    ]);

    await sessionB.query("BEGIN");
    pending = call(sessionB, "payment_method_ref_upsert", [
      upsertKey, f.client, f.subscription, "card_rail", "card", null, raceRef, null,
      "active", true, null, JSON.stringify({ recurringModel: "O" }), JSON.stringify({ _eventOccurredAt: "2029-05-01T12:00:00.000Z" }),
    ]);

    let blockers: number[] = [];
    for (let n = 0; n < 300 && !blockers.includes(pidA); n++) {
      blockers = (await db.query("SELECT pg_blocking_pids($1) AS pids", [pidB])).rows[0].pids as number[];
    }
    expect(blockers).toContain(pidA);

    await sessionA.query("COMMIT");
    const upsertResult = (await pending) as { paymentMethodRef: { active: boolean; status: string } };
    await sessionB.query("COMMIT");

    expect(upsertResult.paymentMethodRef).toMatchObject({ active: false, status: "revoked" });
    expect((await db.query("SELECT active, status FROM public.payment_method_refs WHERE provider_kind='card_rail' AND provider_method_ref=$1", [raceRef])).rows[0])
      .toEqual({ active: false, status: "revoked" });
  } finally {
    await Promise.all([sessionA.query("ROLLBACK").catch(() => {}), sessionB.query("ROLLBACK").catch(() => {})]);
    await pending?.catch(() => {});
    sessionA.release();
    sessionB.release();
    await db.query("DELETE FROM public.payment_method_ref_receipts WHERE idempotency_key IN ($1, $2)", [tombKey, upsertKey]);
    await db.query("DELETE FROM public.payment_method_ref_tombstones WHERE provider_kind='card_rail' AND provider_method_ref=$1", [raceRef]);
    await db.query("DELETE FROM public.payment_method_refs WHERE provider_kind='card_rail' AND provider_method_ref=$1", [raceRef]);
  }
});

it("serializes concurrent first-time subscription active upserts without 23505 across arrival orders", async () => {
  for (const newerFirst of [true, false]) {
    const f = await subject();
    const olderRef = `pm-sub-old-${randomUUID()}`;
    const newerRef = `pm-sub-new-${randomUUID()}`;
    const olderKey = `first-old:${randomUUID()}`;
    const newerKey = `first-new:${randomUUID()}`;
    const firstArgs = newerFirst
      ? [newerKey, f.client, f.subscription, "card_rail", "card", null, newerRef, null, "active", true, null, JSON.stringify({ recurringModel: "O" }), JSON.stringify({ _eventOccurredAt: "2029-05-02T12:00:00.000Z" })]
      : [olderKey, f.client, f.subscription, "card_rail", "card", null, olderRef, null, "active", true, null, JSON.stringify({ recurringModel: "O" }), JSON.stringify({ _eventOccurredAt: "2029-05-01T12:00:00.000Z" })];
    const secondArgs = newerFirst
      ? [olderKey, f.client, f.subscription, "card_rail", "card", null, olderRef, null, "active", true, null, JSON.stringify({ recurringModel: "O" }), JSON.stringify({ _eventOccurredAt: "2029-05-01T12:00:00.000Z" })]
      : [newerKey, f.client, f.subscription, "card_rail", "card", null, newerRef, null, "active", true, null, JSON.stringify({ recurringModel: "O" }), JSON.stringify({ _eventOccurredAt: "2029-05-02T12:00:00.000Z" })];

    const sessionA = await pool.connect();
    const sessionB = await pool.connect();
    let pending: Promise<unknown> | undefined;
    try {
      const pidA = (await sessionA.query("SELECT pg_backend_pid() AS pid")).rows[0].pid as number;
      const pidB = (await sessionB.query("SELECT pg_backend_pid() AS pid")).rows[0].pid as number;

      expect((await db.query("SELECT count(*)::int AS n FROM public.payment_method_refs WHERE subscription_id=$1", [f.subscription])).rows[0].n).toBe(0);

      await sessionA.query("BEGIN");
      await call(sessionA, "payment_method_ref_upsert", firstArgs);

      await sessionB.query("BEGIN");
      pending = call(sessionB, "payment_method_ref_upsert", secondArgs);

      let blockers: number[] = [];
      for (let n = 0; n < 300 && !blockers.includes(pidA); n++) {
        blockers = (await db.query("SELECT pg_blocking_pids($1) AS pids", [pidB])).rows[0].pids as number[];
      }
      expect(blockers).toContain(pidA);

      await sessionA.query("COMMIT");
      await pending;
      await sessionB.query("COMMIT");

      const rows = (await db.query("SELECT provider_method_ref, active, status FROM public.payment_method_refs WHERE subscription_id=$1", [f.subscription])).rows;
      expect(rows.find(r => r.provider_method_ref === newerRef)).toEqual({ provider_method_ref: newerRef, active: true, status: "active" });
      expect(rows.find(r => r.provider_method_ref === olderRef)).toEqual({
        provider_method_ref: olderRef,
        active: false,
        status: newerFirst ? "inactive" : "active",
      });
    } finally {
      await Promise.all([sessionA.query("ROLLBACK").catch(() => {}), sessionB.query("ROLLBACK").catch(() => {})]);
      await pending?.catch(() => {});
      sessionA.release();
      sessionB.release();
      await db.query("DELETE FROM public.payment_method_ref_receipts WHERE idempotency_key IN ($1, $2)", [olderKey, newerKey]);
      await db.query("DELETE FROM public.payment_method_refs WHERE subscription_id=$1", [f.subscription]);
    }
  }
});
