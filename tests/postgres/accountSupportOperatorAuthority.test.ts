import { createHash, randomUUID } from "node:crypto";
import { Pool, type PoolClient } from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { nativeHarness } from "../helpers/fulfillmentNative.js";
import { postgresSetupTimeoutMs, postgresTeardownTimeoutMs } from "../helpers/postgresContainer.js";
import { readAccountRenewal } from "../../examples/neutral-store/host/account-renewal.ts";
import { composeAdminPortalActions } from "../../examples/neutral-store/host/admin-composition.ts";
import { createSessions } from "../../examples/neutral-store/host/sessions.ts";
import { configurations } from "../../examples/neutral-store/owned/store.config.ts";
import { dunningListResult } from "../../examples/neutral-store/shared/operator-operation-schemas.ts";
import { renewal, seedRenewal, claimFixtureRenewal, AT, later, call, prepareOriginal, failure, request, recordRenewalMethod, sandboxRenewal } from "./subscriptionNativeFixture.js";
import { createPostgresOperatorAuthority } from "@openlup/platform/account-support";
import { createPostgresSubscriptionCommands } from "@openlup/platform/subscriptions";
import type { SubscriptionCommand } from "@openlup/platform/subscriptions/contracts";
const h = nativeHarness("m12-operator-authority");
beforeAll(() => h.start(), postgresSetupTimeoutMs);
afterAll(() => h.stop(), postgresTeardownTimeoutMs);
async function fixture(keepOperation = false) {
  const f = await renewal(h.pool); const operator = randomUUID(), principal = randomUUID();
  if (!keepOperation) await h.pool.query("DELETE FROM public.subscription_renewal_operations WHERE id=$1", [f.operation]);
  await h.pool.query("INSERT INTO public.platform_human_principals(principal_id,email) VALUES($1,$2),($3,$4)", [operator, `${operator}@example.invalid`, principal, `${principal}@example.invalid`]);
  await h.pool.query("INSERT INTO public.platform_human_memberships(principal_id,role,membership_state,membership_provenance,membership_accepted_at) VALUES($1,'admin','active','legacy',$2)", [operator, AT]);
  await h.pool.query("INSERT INTO public.platform_communication_operators(principal_id,active) VALUES($1,true)", [operator]);
  await h.pool.query("UPDATE public.clients SET principal_id=$2,lifecycle_stage='customer' WHERE id=$1", [f.client, principal]);
  // A prepared operation can survive a later schedule change.
  if (keepOperation) await prepareOriginal(h.pool, f);
  await h.pool.query("UPDATE public.subscriptions SET next_cycle_at=$2,started_at='2026-01-01' WHERE id=$1", [f.subscription, later(240)]);
  await h.pool.query("INSERT INTO public.subscription_method_states(subscription_id,health_state) VALUES($1,'healthy')", [f.subscription]);
  return { ...f, operator, principal };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
const invoke = (f: Fixture, key: string, action: string, payload: unknown = {}, version = 1, db: Pool | PoolClient = h.pool) =>
  call(db, "customer_support_apply_subscription_action_v1", [f.operator, f.subscription, action, payload, version, key, AT]);
async function snapshot(db: Pool | PoolClient = h.pool) {
  const tables = (await db.query("SELECT tablename FROM pg_tables WHERE schemaname='public' ORDER BY tablename")).rows;
  const result: Record<string, unknown[]> = {};
  for (const { tablename } of tables) {
    const name = String(tablename).replaceAll('"', '""');
    result[name] = (await db.query(`SELECT to_jsonb(t) AS row,xmin::text AS xmin FROM public."${name}" t ORDER BY to_jsonb(t)::text`)).rows;
  }
  return result;
}
async function assertRefusalDelta(before: Awaited<ReturnType<typeof snapshot>>, sql: boolean, key: string, outcome = "refused") {
  const after = await snapshot();
  if (sql) {
    for (const table of ["customer_support_subscription_commands", "customer_support_subscription_audit_events"]) {
      expect(after[table].length - before[table].length, table).toBe(1);
      const added = after[table].filter(row => !before[table].some(old => JSON.stringify(old) === JSON.stringify(row)));
      expect(added).toHaveLength(1); expect(added[0]).toMatchObject({ row: { idempotency_key: key, command_kind: "subscription_action" } });
      if (table === "customer_support_subscription_commands") {
        expect(added[0]).toMatchObject({ row: { response: { outcome,
          ...(outcome === "refused" ? { refusalCode: "operator_subscription_authority_unavailable" } : {}) } } });
      } else expect(added[0]).toMatchObject({ row: { outcome,
        refusal_code: outcome === "refused" ? "operator_subscription_authority_unavailable" : null } });
      delete after[table]; delete before[table];
    }
  }
  expect(after).toEqual(before);
}
it("admin dunning lists only unresolved renewals, with the recorded retry schedule and count", async () => {
  const f = await sandboxRenewal(h.pool);
  const original = await prepareOriginal(h.pool, f);
  const context = { config: configurations.supplements!, actor: { operatorRef: randomUUID(), customerRef: null }, commandKey: randomUUID() };
  let dispatches = 0;
  let queued = 0;
  let claimRetry = false;
  const actions = composeAdminPortalActions({ pool: h.pool, sessions: createSessions(false), authorizeOperator: async () => true,
    retryDunning: async ({ operationId, prepareKey }) => {
      dispatches++;
      if (claimRetry) {
        const prepared = await call(h.pool, "subscription_retry_prepare", [operationId, prepareKey, request({ ...f, original })]);
        expect(prepared.execute).toBe(true);
        expect(prepareKey).toBe(`operator-dunning:${prepared.obligationId}:${prepared.attemptSequence}`);
        queued++;
      }
      return { ok: true, queued: true, status: "pending" };
    } });
  const list = async () => {
    const result = await actions["operator.dunningList"]!({}, context);
    if (!result.ok) throw new Error(result.code);
    const page = dunningListResult.parse(result.value);
    expect(await actions["operator.systemDiagnostics"]!({}, context)).toMatchObject({ ok: true, value: { failedRenewalCount: page.totalCount } });
    return page;
  };
  const retry = (operationId = f.operation) => actions["operator.dunningRetry"]!({ operationId }, context);
  const principalId = randomUUID();
  await h.pool.query("UPDATE public.clients SET principal_id=$2 WHERE id=$1", [f.client, principalId]);
  const account = async () => (await readAccountRenewal(h.pool, { clientId: f.client, principalId })).subscriptions[0]?.review;
  expect(await list()).toMatchObject({ items: [{ operationId: f.operation, issue: "unresolved", retryEligible: false }], totalCount: 1 });
  expect(await account()).toMatchObject({ operationId: f.operation, issue: "unresolved", nextRetryAt: null });
  expect(await retry()).toMatchObject({ ok: false });
  const waitingStock = async () => {
    const stock = await renewal(h.pool, 0);
    await call(h.pool, "fulfillment_reserve_subscription_renewal", [stock.operation, stock.token, 900, AT]);
    expect(await call(h.pool, "subscription_stock_wait_recover_refusal", [stock.operation, stock.fingerprint, "worker", later(1)]))
      .toMatchObject({ waiting: true });
    return stock;
  };
  const stock = await waitingStock();
  // Equal timestamps use a UUID tie-breaker, so these rows can appear in either order.
  expect(await list()).toMatchObject({ items: expect.arrayContaining([
    expect.objectContaining({ operationId: stock.operation, state: "refused", failureCode: "inventory_unavailable", issue: "stock" }),
    expect.objectContaining({ operationId: f.operation, issue: "unresolved" }),
  ]), totalCount: 2 });
  await h.pool.query("UPDATE public.subscriptions SET next_cycle_at=$2 WHERE id=$1", [stock.subscription, later(24)]);
  expect(await call(h.pool, "subscription_stock_wait_job_close_stale_bounded", [10, later(2)])).toBe(1);
  expect(await list()).toMatchObject({ items: [{ operationId: f.operation, issue: "unresolved" }], totalCount: 1 });

  // Restoring the original date must not revive the superseded wait.
  await h.pool.query("UPDATE public.subscriptions SET next_cycle_at=$2 WHERE id=$1", [stock.subscription, AT]);
  expect(await list()).toMatchObject({ items: [{ operationId: f.operation, issue: "unresolved" }], totalCount: 1 });
  const claimed = await renewal(h.pool);
  const actor = randomUUID();
  for (const action of ["pause", "resume"]) {
    expect(await call(h.pool, "subscription_command_apply", [actor, claimed.client, randomUUID(), claimed.subscription,
      action, {}, later(action === "pause" ? 1 : 2)])).toMatchObject({ status: "applied" });
    expect((await h.pool.query("SELECT state, terminal_reason FROM public.subscription_renewal_operations WHERE id=$1", [claimed.operation])).rows)
      .toEqual([{ state: "refused", terminal_reason: "subscription_paused" }]);
    expect(await list()).toMatchObject({ items: [{ operationId: f.operation, issue: "unresolved" }], totalCount: 1 });
  }
  await call(h.pool, "commerce_record_subscription_renewal_outcome",
    [f.operation, randomUUID(), f.fingerprint, "refused", "original-ack", "declined", AT]);
  expect(await list()).toMatchObject({ items: [{ state: "refused", attemptCount: null, nextRetryAt: null }] });
  for (let sequence = 0, at = AT; sequence < 4; sequence++) {
    const failed = await call(h.pool, "subscription_retry_apply_failure", [f.operation, randomUUID(), failure(sequence, at)]);
    await call(h.pool, "subscription_retry_open_case", [f.operation, "failed", "/recover"]);
    const next = failed.next_retry_at ? new Date(failed.next_retry_at).toISOString() : null;
    expect(await list()).toMatchObject({ items: [{ operationId: f.operation, cycleId: original.cycleId, failureCode: "temporary",
      attemptCount: sequence + 1, nextRetryAt: next, state: next ? "retry_scheduled" : "review_required" }], totalCount: 1 });
    expect(await account()).toMatchObject({ operationId: f.operation, issue: "transient", nextRetryAt: next });
    if (sequence === 0) {
      await h.pool.query("UPDATE public.subscription_retry_obligations SET next_retry_at=now()+interval '1 day' WHERE renewal_operation_id=$1", [f.operation]);
      expect(await retry()).toMatchObject({ ok: false });
      await h.pool.query("UPDATE public.subscription_retry_obligations SET next_retry_at=now() WHERE renewal_operation_id=$1", [f.operation]);
      // Legacy sandbox rows can lack a mirror. An explicit loss of method blocks even a due soft retry.
      expect(await list()).toMatchObject({ items: [{ issue: "transient", retryEligible: true }] });
      await h.pool.query("INSERT INTO public.subscription_method_states(subscription_id,health_state) VALUES($1,'method_missing')", [f.subscription]);
      expect(await account()).toMatchObject({ issue: "method", nextRetryAt: null });
      expect(await list()).toMatchObject({ items: [{ issue: "method", nextRetryAt: null, retryEligible: false }] });
      expect(await retry()).toMatchObject({ ok: false, code: "starter_dunning_retry_not_due" });
      expect(dispatches).toBe(0);
      expect(await call(h.pool, "subscription_retry_candidates", [1])).toEqual([]);
      expect((await h.pool.query("SELECT id FROM public.subscription_retry_job_candidates(now(),1,'native')")).rows).toEqual([]);
      await expect(call(h.pool, "subscription_retry_prepare", [f.operation, randomUUID(), request({ ...f, original })]))
        .rejects.toThrow("subscription_retry_recovery_not_authorized");
      await h.pool.query("UPDATE public.subscription_method_states SET health_state='healthy' WHERE subscription_id=$1", [f.subscription]);
      expect(await list()).toMatchObject({ items: [{ issue: "transient", retryEligible: true }] });
      const revoked = await recordRenewalMethod(h.pool, f, randomUUID());
      await call(h.pool, "payment_method_ref_deactivate", [randomUUID(), revoked.paymentMethodRef.id, "revoked", {}]);
      expect(await account()).toMatchObject({ issue: "method", nextRetryAt: null });
      expect(await list()).toMatchObject({ items: [{ issue: "method", nextRetryAt: null, retryEligible: false }] });
      expect(await retry()).toMatchObject({ ok: false, code: "starter_dunning_retry_not_due" });
      expect(dispatches).toBe(0);
      expect(await call(h.pool, "subscription_retry_candidates", [1])).toEqual([]);
      expect((await h.pool.query("SELECT id FROM public.subscription_retry_job_candidates(now(),1,'native')")).rows).toEqual([]);
      const caseId = (await call(h.pool, "subscription_retry_read", [f.operation])).case_id;
      const method = await call(h.pool, "payment_method_ref_upsert", [randomUUID(), f.client, f.subscription,
        "card_rail", "card", `customer:${f.client}`, "method-1", null, "active", true, null, { recoveryCaseId: caseId }, {}]);
      const hash = randomUUID().replaceAll("-", "").repeat(2);
      await h.pool.query("SELECT public.dunning_lifecycle_issue_recovery_token($1,$2,now()+interval '30 days')", [caseId, hash]);
      const token = (await h.pool.query("SELECT id FROM public.commerce_checkout_recovery_tokens WHERE token_hash=$1", [hash])).rows[0].id;
      const grant = await call(h.pool, "subscription_retry_authorize_recovery", [f.operation, token, "method-1", method.paymentMethodRef.id]);
      expect(await call(h.pool, "subscription_retry_schedule_recovery", [f.operation, randomUUID(), grant.id])).toMatchObject({ scheduled: true });
      await h.pool.query("UPDATE public.commerce_checkout_recovery_tokens SET created_at=now()-interval '2 days',expires_at=now()-interval '1 day' WHERE id=$1", [token]);
      expect(await account()).toMatchObject({ issue: "method", nextRetryAt: null });
      expect(await list()).toMatchObject({ items: [{ issue: "method", nextRetryAt: null, retryEligible: false }] });
      expect(await retry()).toMatchObject({ ok: false, code: "starter_dunning_retry_not_due" });
      expect(dispatches).toBe(0);
      await h.pool.query("UPDATE public.commerce_checkout_recovery_tokens SET expires_at=now()+interval '30 days' WHERE id=$1", [token]);
      expect(await retry()).toMatchObject({ ok: false, code: "starter_dunning_retry_unconfirmed" });
      claimRetry = true;
      expect(await retry()).toMatchObject({ ok: true, value: { queued: true, status: "pending" } });
    }
    if (!next) { expect(sequence).toBe(3); break; }
    at = next;
    if (sequence > 0) await call(h.pool, "subscription_retry_prepare", [f.operation, randomUUID(), request({ ...f, original }), at]);
    expect(await list()).toMatchObject({
      items: [{ operationId: f.operation, cycleId: original.cycleId, state: "retry_processing",
        attemptCount: sequence + 1, nextRetryAt: null, retryEligible: false }],
      totalCount: 1,
    });
    expect(await retry()).toMatchObject({ ok: false });
  }
  expect(await retry()).toMatchObject({ ok: false });
  expect(queued).toBe(1);

  // The latest retry failure sorts ahead of a refusal newer than the original decline.
  const direct = await renewal(h.pool);
  const taxRefusal = { state: "refused", issue: "tax", failureCode: "tax_deferral_cap_exceeded", cycleId: null,
    attemptCount: null, nextRetryAt: null, retryEligible: false };
  await call(h.pool, "subscription_refuse_renewal_preflight", [direct.operation, direct.token, taxRefusal.failureCode, later(1 / 60)]);
  expect(await list()).toMatchObject({ items: [{ operationId: f.operation }, { operationId: direct.operation, ...taxRefusal }], totalCount: 2 });
  await h.pool.query("UPDATE public.subscriptions SET next_cycle_at=$2 WHERE id=$1", [direct.subscription, later(24)]);
  await h.pool.query("UPDATE public.subscription_retry_obligations SET state='recovered' WHERE renewal_operation_id=$1", [f.operation]);
  expect(await list()).toMatchObject({ items: [], totalCount: 0 });
  expect(await account()).toBeUndefined();

  const escalated = await waitingStock();
  await call(h.pool, "subscription_refuse_renewal_preflight", [escalated.operation, escalated.token, taxRefusal.failureCode, later(73)]);
  expect((await h.pool.query("SELECT state, block_reason FROM public.subscription_stock_wait_cases WHERE renewal_operation_id=$1",
    [escalated.operation])).rows).toEqual([{ state: "closed", block_reason: taxRefusal.failureCode }]);
  expect(await list()).toMatchObject({ items: [{ operationId: escalated.operation, ...taxRefusal }], totalCount: 1 });
  const beforeRetry = dispatches;
  expect(await retry(escalated.operation)).toEqual({ ok: false, code: "starter_dunning_retry_not_due" });
  expect(dispatches).toBe(beforeRetry);
});

it("shows a declined renewal with tax on top like any other one, and prepares its retry on its date", async () => {
  const seed = await seedRenewal(h.pool, 10, 1, randomUUID(), true, "sandbox");
  const snapshot = { ...seed.snapshot, pricingMode: "net_fixed",
    pricingSnapshot: { pricingMode: "net_fixed", totalAmountMinor: 200, currency: "XXX" } };
  const fingerprint = createHash("sha256").update(JSON.stringify(snapshot)).digest("hex");
  const f = await claimFixtureRenewal(h.pool, { ...seed, snapshot, fingerprint });
  const principalId = randomUUID();
  await h.pool.query("UPDATE public.clients SET principal_id=$2 WHERE id=$1", [f.client, principalId]);
  const original = await prepareOriginal(h.pool, f);
  const key = randomUUID(), input = failure(0, AT, "soft_retryable");
  const apply = () => call(h.pool, "subscription_retry_apply_failure", [f.operation, key, input]);
  const first = await apply();
  expect(await apply()).toEqual(first);
  expect(first).toMatchObject({ case_id: null, next_retry_at: expect.any(String) });
  const context = { config: configurations.supplements!, actor: { operatorRef: randomUUID(), customerRef: null }, commandKey: randomUUID() };
  let calls = 0;
  const actions = composeAdminPortalActions({ pool: h.pool, sessions: createSessions(false), authorizeOperator: async () => true,
    retryDunning: async () => { calls++; return { ok: true, queued: true, status: "pending" }; } });
  // The next run opens the case. Until then there is no date.
  const review = { operationId: f.operation, netFixed: false, issue: "transient", nextRetryAt: null };
  const shown = async () => { const answer = await actions["operator.dunningList"]!({}, context); if (!answer.ok) throw new Error(answer.code);
    return dunningListResult.parse(answer.value).items.filter(item => item.operationId === f.operation); };
  expect(await shown()).toMatchObject([{ ...review, state: "review_required", retryEligible: false, cycleId: original.cycleId }]);
  expect(await actions["operator.dunningRetry"]!({ operationId: f.operation }, context)).toMatchObject({ ok: false });
  expect(calls).toBe(0);
  await call(h.pool, "subscription_retry_open_case", [f.operation, "failed", "/recover"]);
  const nextRetryAt = new Date(first.next_retry_at).toISOString();
  expect(await shown()).toMatchObject([{ ...review, state: "retry_scheduled", nextRetryAt }]);
  expect((await readAccountRenewal(h.pool, { clientId: f.client, principalId })).subscriptions[0]?.review).toEqual({ ...review, nextRetryAt });
  expect(await call(h.pool, "subscription_retry_prepare", [f.operation, randomUUID(), request({ ...f, original }), later(24)])).toMatchObject({ orderId: original.orderId, execute: true, request: { amountMinor: 200 } });
});

it.each(["2_weeks", "1_month", "indefinite"] as const)("delegates pause %s then resume in one owner/support transaction, replays and conflicts without writes", async preset => {
  const f = await fixture(); const key = `pause-${randomUUID()}`;
  const paused = await invoke(f, key, "pause", { pausePreset: preset, reason: "customer request" });
  expect(paused).toMatchObject({ outcome: "applied", subscriptionStatus: "paused", appliedBy: null, ownerReceipt: { actorId: f.operator } });
  const receipt = (await h.pool.query("SELECT * FROM public.subscription_command_receipts WHERE id=$1", [paused.ownerReceipt.id])).rows[0];
  expect(paused.ownerReceipt).toEqual({ id: receipt.id, actorId: receipt.actor_id, idempotencyKey: receipt.idempotency_key, commandFingerprint: receipt.command_fingerprint, result: receipt.result });
  expect(receipt.idempotency_key).toMatch(/^m12-support:[0-9a-f]{64}$/);
  expect((await h.pool.query("SELECT pause_preset,starts_at,ends_at,reason FROM public.subscription_pause_windows WHERE subscription_id=$1", [f.subscription])).rows).toEqual([{
    pause_preset: preset, starts_at: new Date(AT), reason: "customer request",
    ends_at: preset === "indefinite" ? null : new Date(preset === "2_weeks" ? later(14 * 24) : "2026-10-01T12:00:00.000Z"),
  }]);
  expect((await h.pool.query("SELECT payload FROM public.subscription_events WHERE id=$1", [paused.eventId])).rows[0].payload).toMatchObject({ payload: { actorKind: "operator", operatorId: f.operator } });
  const before = await snapshot();
  expect(await invoke(f, key, "pause", { pausePreset: preset, reason: "customer request" })).toEqual({ ...paused, outcome: "replayed" });
  expect(await snapshot()).toEqual(before);
  await expect(invoke(f, key, "resume")).rejects.toMatchObject({ code: "23505", message: "customer_support_idempotency_conflict" });
  expect(await snapshot()).toEqual(before);
  const refusedKey = `already-paused-${randomUUID()}`;
  const refused = await invoke(f, refusedKey, "pause");
  expect(refused).toMatchObject({ outcome: "refused", refusalCode: "invalid_transition", ownerReceipt: {
    actorId: f.operator, result: { status: "refused", reason: "subscription_lifecycle_invalid_transition" },
  } });
  expect((await h.pool.query("SELECT id FROM public.subscription_command_receipts WHERE id=$1", [refused.ownerReceipt.id])).rows).toHaveLength(1);
  expect((await h.pool.query("SELECT outcome FROM public.customer_support_subscription_audit_events WHERE idempotency_key=$1", [refusedKey])).rows).toEqual([{ outcome: "refused" }]);
  const refusedBefore = await snapshot(); expect(await invoke(f, refusedKey, "pause")).toEqual(refused); expect(await snapshot()).toEqual(refusedBefore);
  expect(await invoke(f, `resume-${randomUUID()}`, "resume", {}, paused.templateVersion)).toMatchObject({ outcome: "applied", subscriptionStatus: "active", ownerReceipt: { actorId: f.operator } });
});
it("reports the stale pause lifecycle clock through the operator authority", async () => {
  const f = await fixture(), payload = { pausePreset: "indefinite" as const };
  const key = randomUUID();
  const first = await call(h.pool, "customer_support_apply_subscription_action_v1", [
    f.operator, f.subscription, "pause", payload, 1, key, later(1),
  ]);
  expect(first).toMatchObject({ outcome: "applied", subscriptionStatus: "paused" });
  const authority = createPostgresOperatorAuthority({ run: work => work(h.pool) }, {
    operatorId: f.operator, now: () => Date.parse(AT), recoveryPath: token => `/repair?token=${token}`,
  });
  const command = { operatorId: f.operator, subscriptionId: f.subscription, subscriptionAction: "pause" as const,
    idempotencyKey: key, expectedVersion: 1, payload };
  expect(await authority.applySubscriptionAction(command)).toMatchObject({ outcome: "replayed", eventId: first.eventId });
  expect(await authority.applySubscriptionAction({ ...command, subscriptionAction: "resume", payload: {},
    idempotencyKey: randomUUID(), expectedVersion: first.templateVersion }))
    .toMatchObject({ outcome: "refused", refusalCode: "invalid_pause_request_clock" });
  expect((await h.pool.query("SELECT status FROM public.subscriptions WHERE id=$1", [f.subscription])).rows)
    .toEqual([{ status: "paused" }]);
  expect(await call(h.pool, "customer_support_apply_subscription_action_v1", [
    f.operator, f.subscription, "resume", {}, first.templateVersion, randomUUID(), null,
  ])).toMatchObject({ outcome: "applied", subscriptionStatus: "active" });
});
it.each([3, 60])("delegates the %s-day slide window edge without changing the operator actor", async days => {
  const f = await fixture(); const target = later(days * 24);
  const result = await invoke(f, `slide-${randomUUID()}`, "slide_next_cycle", { newNextCycleAt: target });
  expect(result).toMatchObject({ outcome: "applied", appliedBy: null, ownerReceipt: { actorId: f.operator } });
  expect(new Date(result.nextCycleAt).toISOString()).toBe(new Date(target).toISOString());
  expect((await h.pool.query("SELECT next_cycle_at FROM public.subscriptions WHERE id=$1", [f.subscription])).rows[0].next_cycle_at.toISOString()).toBe(new Date(target).toISOString());
});
it.each(["short band", "address", "expired-dunning resume", "residual-unpaid resume", "prepared-attempt pause", "email", "phone", "link"] as const)("native named refusal: %s", async name => {
  const f = await fixture(name === "prepared-attempt pause"); const key = `refusal-${randomUUID()}`;
  let action = "pause", payload: unknown = {};
  if (name === "short band") { action = "slide_next_cycle"; payload = { slideMinDays: 1, newNextCycleAt: later(48) }; }
  if (name === "address") { action = "change_shipping_address"; payload = { shippingAddressId: randomUUID() }; }
  if (name.includes("resume")) {
    action = "resume"; await h.pool.query("UPDATE public.subscriptions SET status='paused' WHERE id=$1", [f.subscription]);
    const cycle = randomUUID();
    await h.pool.query("INSERT INTO public.subscription_cycles(id,subscription_id,scheduled_at,status) VALUES($1,$2,$3,$4)", [cycle, f.subscription, AT, name.startsWith("expired") ? "paid" : "payment_pending"]);
    if (name.startsWith("expired")) await h.pool.query("INSERT INTO public.subscription_dunning_cases(id,subscription_id,cycle_id,client_id,status,opened_at,expired_at,idempotency_key) VALUES($1::uuid,$2,$3,$4,'expired',$5,$5,$1::uuid::text)", [randomUUID(), f.subscription, cycle, f.client, AT]);
  }
  const before = await snapshot();
  const native = createPostgresOperatorAuthority({ run: work => work(h.pool) }, { operatorId: f.operator, now: () => Date.parse(AT), recoveryPath: token => `/repair?token=${token}` });
  const result = name === "email" ? await native.correctSubjectEmail({ operatorId: f.operator, subjectId: f.client, expectedEmail: "old@example.invalid", newEmail: "new@example.invalid", idempotencyKey: key })
    : name === "phone" ? await native.correctSubjectPhone({ operatorId: f.operator, subjectId: f.client, expectedPhone: "old", newPhone: "new", idempotencyKey: key })
    : name === "link" ? await native.linkSubjectAccount({ operatorId: f.operator, subjectId: f.client, expectedEmail: "old@example.invalid", authUserId: null, idempotencyKey: key })
    : await invoke(f, key, action, payload);
  expect(result).toMatchObject({ outcome: "refused", refusalCode: "operator_subscription_authority_unavailable" });
  await assertRefusalDelta(before, !["email", "phone", "link"].includes(name), key);
});
it("resume refuses with a payment_pending cycle and proceeds without one", async () => {
  const f = await fixture(); const cycle = randomUUID(), refusedKey = `pending-resume-${randomUUID()}`;
  await h.pool.query("UPDATE public.subscriptions SET status='paused' WHERE id=$1", [f.subscription]);
  await h.pool.query("INSERT INTO public.subscription_cycles(id,subscription_id,scheduled_at,status) VALUES($1,$2,$3,'payment_pending')", [cycle, f.subscription, AT]);
  expect((await h.pool.query("SELECT id FROM public.subscription_dunning_cases WHERE subscription_id=$1 AND status IN ('open','expired')", [f.subscription])).rows).toEqual([]);
  const before = await snapshot();
  expect(await invoke(f, refusedKey, "resume")).toMatchObject({ outcome: "refused", refusalCode: "operator_subscription_authority_unavailable" });
  await assertRefusalDelta(before, true, refusedKey);
  expect((await h.pool.query("SELECT status FROM public.subscriptions WHERE id=$1", [f.subscription])).rows).toEqual([{ status: "paused" }]);
  await h.pool.query("UPDATE public.subscription_cycles SET status='paid' WHERE id=$1", [cycle]);
  const applied = await invoke(f, `paid-resume-${randomUUID()}`, "resume");
  expect(applied).toMatchObject({ outcome: "applied", subscriptionStatus: "active", appliedBy: null, ownerReceipt: { actorId: f.operator } });
  const receipt = (await h.pool.query("SELECT * FROM public.subscription_command_receipts WHERE id=$1", [applied.ownerReceipt.id])).rows[0];
  expect(applied.ownerReceipt).toEqual({ id: receipt.id, actorId: receipt.actor_id, idempotencyKey: receipt.idempotency_key, commandFingerprint: receipt.command_fingerprint, result: receipt.result });
  expect((await h.pool.query("SELECT status FROM public.subscriptions WHERE id=$1", [f.subscription])).rows).toEqual([{ status: "active" }]);
});
it.each(["owner exception", "owner receipt mismatch"] as const)("rolls back %s and every support/owner row atomically", async failure => {
  const f = await fixture(); const db = await h.pool.connect();
  try {
    await db.query("BEGIN");
    await db.query(`CREATE FUNCTION pg_temp.break_m12_owner() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN ${failure === "owner exception" ? "RAISE EXCEPTION 'injected owner exception';" : "RETURN NULL;"} END $$`);
    await db.query("CREATE TRIGGER break_m12_owner BEFORE INSERT ON public.subscription_command_receipts FOR EACH ROW EXECUTE FUNCTION pg_temp.break_m12_owner()");
    await db.query("SAVEPOINT attempted"); const before = await snapshot(db);
    await expect(invoke(f, `atomic-${randomUUID()}`, "pause", {}, 1, db)).rejects.toThrow();
    await db.query("ROLLBACK TO attempted"); expect(await snapshot(db)).toEqual(before);
  } finally { await db.query("ROLLBACK"); db.release(); }
});
it("same-UTC-day slide writes only support receipt/audit; stale version becomes a conflict", async () => {
  const f = await fixture(), key = `noop-${randomUUID()}`; const before = await snapshot();
  expect(await invoke(f, key, "slide_next_cycle", { newNextCycleAt: later(240 + 1) })).toMatchObject({ outcome: "noop", templateVersion: 1 });
  await assertRefusalDelta(before, true, key, "noop");
  expect(await invoke(f, `stale-${randomUUID()}`, "pause", {}, 99)).toMatchObject({ outcome: "conflict", refusalCode: "version_conflict" });
});
it.each(["apply", "recovery", "absorption"] as const)("machine %s is fenced before state reads and writes", async action => {
  const f = await fixture(); await h.pool.query("INSERT INTO public.platform_control_operators(principal_id,active) VALUES($1,true)", [f.operator]);
  const before = await snapshot();
  const command = action === "apply" ? invoke(f, `machine-${randomUUID()}`, "pause")
    : action === "recovery" ? call(h.pool, "customer_support_issue_recovery", [f.operator, randomUUID(), randomUUID(), `machine-${randomUUID()}`, "a".repeat(64), "b".repeat(64), later(24), "/repair"])
    : call(h.pool, "customer_support_absorb_lead_v1", [f.operator, randomUUID(), randomUUID(), "lead@example.invalid", `machine-${randomUUID()}`, AT]);
  await expect(command).rejects.toMatchObject({ code: "42501", message: "customer_support_command_requires_human" });
  expect(await snapshot()).toEqual(before);
});
it("inactive operator is refused before all writes", async () => {
  const f = await fixture(); await h.pool.query("UPDATE public.platform_communication_operators SET active=false WHERE principal_id=$1", [f.operator]);
  const before = await snapshot(); await expect(invoke(f, `inactive-${randomUUID()}`, "pause")).rejects.toMatchObject({ code: "42501" }); expect(await snapshot()).toEqual(before);
});
it("same-key racers produce one effect and one replay", async () => {
  const f = await fixture(), key = `race-${randomUUID()}`;
  const results = await Promise.all([invoke(f, key, "pause"), invoke(f, key, "pause")]);
  expect(results.map(r => r.outcome).sort()).toEqual(["applied", "replayed"]);
  expect((await h.pool.query("SELECT count(*)::int AS n FROM public.customer_support_subscription_commands WHERE idempotency_key=$1", [key])).rows[0].n).toBe(1);
  expect(results[0].ownerReceipt.id).toBe(results[1].ownerReceipt.id);
});
it("different-key racers serialize on the same anchor without stacking", async () => {
  const f = await fixture(); const target = later(20 * 24);
  const results = await Promise.all([invoke(f, `race-a-${randomUUID()}`, "slide_next_cycle", { newNextCycleAt: target }), invoke(f, `race-b-${randomUUID()}`, "slide_next_cycle", { newNextCycleAt: target })]);
  expect(results.map(r => r.outcome).sort()).toEqual(["applied", "noop"]);
  expect((await h.pool.query("SELECT next_cycle_at,template_version FROM public.subscriptions WHERE id=$1", [f.subscription])).rows[0]).toEqual({ next_cycle_at: new Date(target), template_version: 1 });
});

it("prices a trusted operator edit and preserves the support RPC action boundary", async () => {
  const f = await fixture();
  const variant = randomUUID(), list = randomUUID(), sku = `Example-${variant}`;
  const { rows: [clock] } = await h.pool.query("SELECT clock_timestamp()::text AS now");
  await h.pool.query("INSERT INTO public.price_lists(id,name,region_code,currency) VALUES($1,'Fixture','ZZ','XXX')", [list]);
  await h.pool.query("INSERT INTO public.catalog_products(id,slug,name) VALUES($1,$2,'Fixture')", [variant, sku]);
  await h.pool.query(`INSERT INTO public.catalog_skus(id,product_id,sku,title,sellable_in_subscription)
    VALUES($1,$1,$2,'Fixture',true)`, [variant, sku]);
  await h.pool.query(`INSERT INTO public.price_entries(price_list_id,variant_id,mode,unit_price_minor)
    VALUES($1,$2,'one_time',125)`, [list, variant]);
  await h.pool.query(`WITH policy AS (SELECT gen_random_uuid() AS id,now() AS starts)
    INSERT INTO public.subscription_price_policy_revisions
      (id,price_list_id,region_code,currency,channel,revision_no,discount_bps,rounding_quantum_minor,rounding_rule,effective_from,digest)
    SELECT id,$1,'ZZ','XXX','D2C',1,500,10,'FLOOR_TO_QUANTUM',starts,
      public.catalog_price_setup_policy_digest(id,1,$1,'ZZ','XXX','D2C',starts,NULL,500,10,'FLOOR_TO_QUANTUM') FROM policy`, [list]);
  const anchor = (await h.pool.query(`UPDATE public.subscriptions SET price_list_id=$2,currency_code='XXX',
    next_cycle_at=now()+interval '30 days' WHERE id=$1 RETURNING next_cycle_at::text`, [f.subscription, list])).rows[0].next_cycle_at;
  let translated = 3, translations = 0;
  const commands = createPostgresSubscriptionCommands({
    async withTransaction(work) {
      const db = await h.pool.connect();
      try {
        await db.query("BEGIN");
        const value = await work(db);
        await db.query("COMMIT");
        return value;
      } catch (error) { await db.query("ROLLBACK"); throw error; }
      finally { db.release(); }
    },
    async futureTerms() {
      translations++;
      return { coreLines: [{ variantId: variant, qty: translated }], addonLines: [],
        compositionConstraint: { kind: "units", value: translated } };
    },
  });
  const command: Extract<SubscriptionCommand, { action: "edit_future_terms" }> = {
    action: "edit_future_terms", actor: { kind: "operator", actorId: f.operator, clientId: f.client },
    idempotencyKey: randomUUID(), subscriptionId: f.subscription, now: clock.now, shippingAddressId: "host-address",
    planDays: 21, cadenceDays: 21, expectedTemplateVersion: 1, acceptedQuoteHash: "", confirmedChargeTiming: true,
    coreLines: [{ sku, quantity: 3 }], addonLines: [], compositionConstraint: "host-units",
  };
  const preview = await commands.preview(command);
  expect(preview).toMatchObject({ status: "previewed", canApply: true, newTotalMinor: 330,
    lines: [{ variantId: variant, quantity: 3, unitPriceMinor: 110, currency: "XXX" }] });
  expect(translations).toBe(1);
  translated = 7;
  expect(await commands.apply({ ...command, acceptedQuoteHash: String("quoteHash" in preview ? preview.quoteHash : "") }))
    .toMatchObject({ outcome: "applied", actorId: f.operator, revision: "2" });
  expect(translations).toBe(1);
  expect((await h.pool.query(`SELECT command#>'{payload,coreLines}' AS core FROM public.subscription_command_receipts
    WHERE actor_id=$1 AND idempotency_key=$2`, [f.operator, command.idempotencyKey])).rows).toEqual([{ core: [{ variantId: variant, qty: 3 }] }]);
  expect((await h.pool.query(`SELECT line_ordinal,sku,quantity,unit_amount_minor::int,subscription_renewal_terms.currency_code,next_cycle_at::text
    FROM public.subscription_renewal_term_lines JOIN public.subscription_renewal_terms USING (subscription_id)
    JOIN public.subscriptions s ON s.id=subscription_id WHERE subscription_id=$1`,
  [f.subscription])).rows).toEqual([{ line_ordinal: 1, sku, quantity: 3, unit_amount_minor: 110, currency_code: "XXX", next_cycle_at: anchor }]);
  const before = await snapshot();
  await expect(call(h.pool, "customer_support_apply_subscription_action_v1",
    [f.operator, f.subscription, "edit_future_terms", {}, 2, randomUUID(), clock.now]))
    .rejects.toMatchObject({ code: "22023", message: "customer_support_subscription_command_invalid" });
  expect(await snapshot()).toEqual(before);
});
