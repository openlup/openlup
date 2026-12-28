import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { Pool, type PoolClient } from "pg";
import { expect, it } from "vitest";
import { createPostgresPaymentMethodStore, createPostgresPaymentWebhookControlPort, createPostgresProviderPaymentControlPort,
  createPostgresProviderPaymentRail, createVerifiedPaymentIngress } from "@openlup/platform/payments";
import type { ProviderPaymentAttemptInput } from "@openlup/platform/payments";
import type { PaymentAdapter, PaymentExecutionEnvelope } from "@openlup/platform/payments/contracts";
import { createScriptedPaymentFake } from "@openlup/platform/payments/testing";
import { createPostgresRetryStore, createNativeSubscriptionBinding, createPostgresProviderRenewalBinding, createPostgresRenewalSettlementPort,
  type AutomaticRenewalPolicy, type SubscriptionQueryExecutor } from "@openlup/platform/subscriptions";
import type { RenewalExecutionRequest, RenewalFrozenSnapshot } from "@openlup/platform/subscriptions/contracts";
import { createPostgresRenewalReservationPort } from "@openlup/platform/inventory";
import { createPostgresDestinationPort } from "@openlup/platform/commerce/server/destinations";
import { createCommerceRuntimeService as createRuntime, createRuntimeStartResponse } from "@openlup/platform/commerce/server";
// eslint-disable-next-line no-restricted-imports -- share the checkout test harness without adding an installed export
import { createCheckoutRuntimeFixtures, makeInventoryPort, makePaymentPort, makeReadinessPort, orderDraftSummary } from "../../packages/platform/test/commerce/checkoutRuntimeFixtures.js";
import { sqlStatements } from "../../scripts/migrations/sql-tokenizer.js";
import { readPlatformMigrationManifest, type PlatformMigrationManifest } from "../../scripts/platform-migration-manifest.js";
import { closePostgres, postgresSetupTimeoutMs, postgresTeardownTimeoutMs } from "../helpers/postgresContainer.js";
import { createInventoryRunner, installAccountMutationsBeforeForward, type AccountMutationsStore } from "./customerAccountMutations.fixture.js";
import { AT, codec, later, lifecycleDeclined, truth } from "./subscriptionLifecycleClosureFixture.js";
import { call, failure, prepareOriginal, request, sandboxRenewal, type Db } from "./subscriptionNativeFixture.js";

const signature = "public.payment_provider_attempt_record(text,uuid,text,text,text,text,text,jsonb,jsonb)";
const channel = "card_rail";
const manifest = (() => {
  const value = readPlatformMigrationManifest(process.cwd()) as PlatformMigrationManifest | null;
  if (value?.schemaVersion !== 3) throw new Error("Expected the complete native catalogue");
  return value;
})();
const forwardIndex = manifest.forward.findIndex(unit => unit.file.endsWith("_payment_provider_attempt_closed_settlement.sql"));
if (forwardIndex < 0) throw new Error("Missing the provider attempt recording forward");
const forward = manifest.forward[forwardIndex]!.file;
const portfolio = ["blocked_preflight", "sent_to_provider", "requires_action", "processing"] as const;
const terminal = ["succeeded", "cancelled", "refunded", "partially_refunded", "disputed"] as const;
const refusal = "payment_control_attempt_intent_not_retryable";
const timeout = postgresSetupTimeoutMs + postgresTeardownTimeoutMs + 60_000;
type Target = { client: string; order: string; intent: string; subscription: string | null; cycle: string | null; amount: number };
const control = (db: Db) => createPostgresProviderPaymentControlPort(db, truth);
const { runtimeBindings } = createCheckoutRuntimeFixtures({ createRuntimeStartResponse });

async function target(store: AccountMutationsStore, cycleTarget = false, admitted = true): Promise<Target> {
  const client = randomUUID(), order = randomUUID(), sku = randomUUID();
  const subscription = cycleTarget ? randomUUID() : null, cycle = cycleTarget ? randomUUID() : null;
  await store.owner.query("INSERT INTO public.clients(id,email) VALUES($1,$2)", [client, `${client}@example.invalid`]);
  await store.owner.query("INSERT INTO public.catalog_products(id,slug,name) VALUES($1,$2,'Example')", [sku, sku]);
  await store.owner.query("INSERT INTO public.catalog_skus(id,product_id,sku,title) VALUES($1,$1,$2,'Example')", [sku, sku]);
  if (subscription) {
    await store.owner.query("INSERT INTO public.subscriptions(id,client_id,cadence_days,next_cycle_at,started_at) VALUES($1,$2,28,$3,'2026-01-01T00:00:00Z')", [subscription, client, AT]);
    await store.owner.query("INSERT INTO public.subscription_cycles(id,subscription_id,scheduled_at,status) VALUES($1,$2,$3,'payment_pending')", [cycle, subscription, AT]);
  }
  await store.owner.query(`WITH created AS (INSERT INTO public.commerce_orders(id,client_id,status,currency_code,total_amount_minor,subscription_cycle_id)
    VALUES($1,$2,'pending_payment','XXX',100,$3) RETURNING id)
    INSERT INTO public.commerce_order_items(order_id,sku_id,line_ordinal,quantity,unit_amount_minor,line_amount_minor)
    SELECT id,$4,1,1,100,100 FROM created`, [order, client, cycle, sku]);
  const key = `intent:${order}`;
  const intent = admitted ? (await control(store.runtime).createIntent({
    idempotencyKey: key, targetKind: cycleTarget ? "subscription_cycle" : "one_time_order",
    orderId: order, subscriptionId: subscription, subscriptionCycleId: cycle, amountMinor: 100,
    currency: "XXX", metadata: {}, channelKey: channel, at: AT,
  })).id : String((await call(store.runtime, "commerce_open_settlement_intent", [key, order, channel, 100, "XXX", {}, AT])).settlement.id);
  return { client, order, intent, cycle, subscription, amount: 100 };
}

async function declined(store: AccountMutationsStore) {
  const f = await lifecycleDeclined(store.owner, { runtime: store.runtime, channel });
  const intent = String(f.original.settlementIntentId);
  const bound = (await store.owner.query(`SELECT e.settlement_intent_id AS intent,e.payment_attempt_id AS attempt,e.event_type,e.signature_verified AS verified,
    e.payload->'synthetic' AS synthetic,i.renewal_operation_id AS operation
    FROM public.payment_provider_attempt_evidence e JOIN public.commerce_settlement_intents i ON i.id=e.settlement_intent_id
    WHERE e.id=$1`, [f.decline && f.decline.paymentEventId])).rows[0];
  expect(bound).toEqual({ intent, attempt: f.decline && f.decline.paymentAttemptId, event_type: "payment.failed", verified: true, synthetic: true, operation: f.operation });
  return { ...f, intent, order: String(f.original.orderId), cycle: String(f.original.cycleId), amount: f.snapshot.totalAmountMinor };
}

const policy = { pauseDays: 14, pauseMonths: 1, slideMinDays: 1, slideMaxDays: 40, orderNowDelayMinutes: 17, reactivateDelayDays: 6 };
async function direct(db: Db, f: Target, action: "pause" | "cancel") {
  return call(db, "subscription_apply_lifecycle_action",
    [f.client, `direct:${f.order}:${action}`, f.subscription, action, { pausePreset: "2_weeks", reason: "requested" }, later(1), policy]);
}
async function customer(db: Db, f: Target & { actor: string }, action: "pause" | "resume" | "cancel") {
  const status = { pause: "paused", resume: "active", cancel: "cancelled" }[action];
  expect(await call(db, "subscription_command_apply", [f.actor, f.client, `customer:${f.order}:${action}`, f.subscription,
    action, { pausePreset: "2_weeks", reason: "requested" }, later(action === "resume" ? 50 : 1), policy]))
    .toMatchObject({ status: "applied", subscriptionStatus: status });
}
async function settle(db: Db, f: Target) {
  const result = await call(db, "commerce_record_settlement", [`settle:${f.order}`, f.intent, "succeeded", null, {}, later(0.5)]);
  expect(result.settlement).toMatchObject({ id: f.intent, status: "settled" });
}
async function status(db: Db, f: Target) {
  return (await db.query(`SELECT i.status AS intent,o.status AS orders,c.status AS cycle,s.status AS subscription,p.status AS provider
    FROM public.commerce_settlement_intents i JOIN public.commerce_orders o ON o.id=i.order_id
    LEFT JOIN public.subscription_cycles c ON c.id=o.subscription_cycle_id LEFT JOIN public.subscriptions s ON s.id=c.subscription_id
    LEFT JOIN public.payment_provider_states p ON p.id=i.id WHERE i.id=$1`, [f.intent])).rows[0];
}

function attempt(f: Target, attemptStatus: ProviderPaymentAttemptInput["attemptStatus"], context = "matrix"): ProviderPaymentAttemptInput {
  const key = `record:${context}:${f.order}:${attemptStatus}`, blocked = attemptStatus === "blocked_preflight";
  return { idempotencyKey: key, paymentIntentId: f.intent, provider: channel,
    providerAttemptId: blocked ? null : `synthetic:${key}`, providerSessionId: blocked ? null : `session:${key}`,
    nextActionKind: attemptStatus === "requires_action" ? "redirect" : null,
    attemptStatus, requestPayload: { synthetic: true }, responsePayload: { providerCall: !blocked } };
}

async function record(db: Db, input: ProviderPaymentAttemptInput) {
  let bytes = "";
  const port = createPostgresProviderPaymentControlPort({
    async query(sql, parameters) {
      const result = await db.query(`SELECT response, response::text AS bytes FROM (${sql}) AS recorded`, parameters);
      bytes = result.rows[0]?.bytes;
      return result;
    },
  }, truth);
  const decoded = await port.recordAttempt(input);
  return { decoded, bytes };
}

const censusQueries = {
  intent: "commerce_settlement_intents t WHERE t.id=$1",
  order: "commerce_orders t WHERE t.id=(SELECT i.order_id FROM public.commerce_settlement_intents i WHERE i.id=$1)",
  cycle: "subscription_cycles t WHERE t.id=(SELECT o.subscription_cycle_id FROM public.commerce_orders o JOIN public.commerce_settlement_intents i ON i.order_id=o.id WHERE i.id=$1)",
  subscription: "subscriptions t WHERE t.id=(SELECT c.subscription_id FROM public.subscription_cycles c JOIN public.commerce_orders o ON o.subscription_cycle_id=c.id JOIN public.commerce_settlement_intents i ON i.order_id=o.id WHERE i.id=$1)",
  operation: "subscription_renewal_operations t WHERE t.id=(SELECT i.renewal_operation_id FROM public.commerce_settlement_intents i WHERE i.id=$1)",
  retryObligations: "subscription_retry_obligations t WHERE t.settlement_intent_id=$1",
  retryReceipts: "subscription_retry_receipts t WHERE t.obligation_id IN (SELECT o.id FROM public.subscription_retry_obligations o WHERE o.settlement_intent_id=$1)",
  states: "payment_provider_states t WHERE t.payment_id=(SELECT p.payment_id FROM public.payment_provider_states p WHERE p.id=$1)",
  attempts: "payment_provider_attempts t WHERE t.settlement_intent_id=$1",
  receipts: `payment_provider_receipts t WHERE t.metadata->>'paymentIntentId'=$1::uuid::text OR t.idempotency_key=ANY($2::text[])`,
  transitions: "payment_provider_transitions t WHERE t.settlement_intent_id=$1",
  outbox: `outbox_events t WHERE t.aggregate_id IN ($1,(SELECT i.order_id FROM public.commerce_settlement_intents i WHERE i.id=$1))
    OR t.payload->>'paymentIntentId'=$1::uuid::text OR t.idempotency_key=ANY($2::text[])`,
} as const;

type Row = Record<string, unknown>;
type Census = Record<keyof typeof censusQueries, { count: number; rows: { row: Row; xmin: string; ctid: string }[] }>;
async function census(db: Db, f: Target, ...keys: string[]): Promise<Census> {
  const entries = Object.entries(censusQueries);
  const rows = await db.query(`SELECT $1::uuid AS intent,$2::text[] AS keys,${entries.map(([label, from]) =>
    `(SELECT jsonb_build_object('count',count(*),'rows',COALESCE(jsonb_agg(
      jsonb_build_object('row',to_jsonb(t),'xmin',t.xmin::text,'ctid',t.ctid::text) ORDER BY to_jsonb(t)::text),'[]'::jsonb))
      FROM public.${from}) AS "${label}"`).join(",")}`, [f.intent, keys]);
  const { intent: _intent, keys: _keys, ...snapshots } = rows.rows[0];
  return snapshots as Census;
}

function errorShape(error: unknown) {
  if (!(error instanceof Error)) throw error;
  const { code, message, column, field, hint } = error as Error & { code?: string; column?: string; field?: string; hint?: string };
  return { code, message, column, field, hint };
}
const rejected = (message = refusal, code = "22023") => ({ code, message, column: undefined, field: undefined, hint: undefined });

async function isolatedProbe(store: AccountMutationsStore, f: Target, input: ProviderPaymentAttemptInput, providerStatus?: string, keepState = false) {
  const db = await store.owner.connect();
  try {
    await db.query("BEGIN");
    if (providerStatus) await db.query("UPDATE public.payment_provider_states SET status=$2 WHERE id=$1", [f.intent, providerStatus]);
    const before = await census(db, f, input.idempotencyKey);
    const clocks: Normalization = new Map();
    await observeServerClock(db, clocks);
    await db.query("SAVEPOINT record_probe");
    await db.query("SET LOCAL ROLE service_role");
    const result = await record(db, input).catch(errorShape);
    if ("code" in result) {
      await db.query("ROLLBACK TO SAVEPOINT record_probe");
      expect(await census(db, f, input.idempotencyKey)).toEqual(before);
      return result;
    }
    await db.query("RESET ROLE");
    const after = await census(db, f, input.idempotencyKey);
    const ids: Normalization = new Map([[result.decoded.id, "<attempt id>"]]);
    for (const label of ["attempts", "receipts", "transitions", "outbox"] as const) expect(after[label].count).toBe(before[label].count + 1);
    if (keepState) expect(after.states).toEqual(before.states);
    else expect(after.states.rows).toEqual(expect.arrayContaining([expect.objectContaining({
      row: expect.objectContaining({ id: f.intent, active_attempt_id: result.decoded.id }),
    })]));
    registerGeneratedRows(before, after, ids);
    return { snapshot: normalizedCensus(after, ids, clocks), wire: mapExact(result.bytes, ids), decoded: mapExact(result.decoded, ids) };
  } finally {
    await db.query("ROLLBACK");
    db.release();
  }
}

async function settledTargets(store: AccountMutationsStore) {
  const subjects: Target[] = [];
  for (const linked of [null, "active", "paused", "cancelled"] as const) {
    const f = await target(store, linked !== null);
    if (linked) expect(await status(store.owner, f)).toMatchObject({ subscription: "active", cycle: "payment_pending" });
    await settle(store.runtime, f);
    if (linked === "paused" || linked === "cancelled") await direct(store.runtime, f, linked === "paused" ? "pause" : "cancel");
    expect(await status(store.owner, f)).toMatchObject({ intent: "settled", subscription: linked, provider: "created" });
    subjects.push(f);
  }
  return subjects;
}

async function sameAttemptExpiry(store: AccountMutationsStore) {
  const f = await declined(store);
  if (!f.decline) throw new Error("Expected retained decline");
  expect(await control(store.runtime).applyPaymentResult({
    idempotencyKey: `expiry:${f.order}`, paymentIntentId: f.intent, paymentEventId: null,
    resultStatus: "expired", occurredAt: later(24), failureReason: "window_expired",
  })).toMatchObject({ status: "expired", paymentAttemptId: f.decline.paymentAttemptId });
  expect(await status(store.owner, f)).toMatchObject({ intent: "failed", provider: "expired" });
  return f;
}

async function cancellationMatrix(store: AccountMutationsStore) {
  // Synthetic retained history: current order cancellation closes both stores.
  const oneTime = await target(store);
  await store.owner.query("UPDATE public.commerce_settlement_intents SET status='cancelled' WHERE id=$1", [oneTime.intent]);
  const cancelled = await declined(store), paused = await declined(store), resumed = await declined(store);
  await customer(store.runtime, cancelled, "cancel");
  expect(await status(store.owner, cancelled)).toEqual({ intent: "cancelled", orders: "cancelled", cycle: "cancelled", subscription: "cancelled", provider: "failed" });
  await customer(store.runtime, paused, "pause");
  await customer(store.runtime, resumed, "pause");
  expect(await status(store.owner, paused)).toEqual({ intent: "cancelled", orders: "cancelled", cycle: "skipped", subscription: "paused", provider: "failed" });
  await customer(store.runtime, resumed, "resume");
  expect(await status(store.owner, resumed)).toEqual({ intent: "cancelled", orders: "cancelled", cycle: "skipped", subscription: "active", provider: "failed" });
  const linkedCreated = await target(store, true), linkedFailed = await declined(store);
  for (const [f, intent, provider] of [[linkedCreated, "created", "created"], [linkedFailed, "failed", "failed"]] as const) {
    await direct(store.runtime, f, "cancel");
    expect(await status(store.owner, f)).toMatchObject({ intent, subscription: "cancelled", provider });
  }
  return { paused, subjects: [oneTime, cancelled, paused, resumed, linkedCreated, linkedFailed] };
}

async function historicalReplays(store: AccountMutationsStore) {
  const cancellation = await declined(store), pause = await declined(store), linkedOnly = await target(store, true);
  const linkedFailed = await declined(store), settlement = await target(store, true);
  const histories: (() => Promise<void>)[] = [];
  for (const f of [cancellation, pause, linkedOnly, linkedFailed, settlement]) {
    const input = attempt(f, "processing", "historical");
    const original = await record(store.runtime, input), replay = await record(store.runtime, input);
    expect(original.decoded.replayed).toBe(false);
    expect(replay.decoded).toEqual({ ...original.decoded, replayed: true });
    const receipt = () => store.owner.query("SELECT response_payload::text AS bytes FROM public.payment_provider_receipts WHERE scope='commerce.payment_attempt.record' AND idempotency_key=$1", [input.idempotencyKey]);
    expect((await receipt()).rows).toEqual([{ bytes: original.bytes }]);
    histories.push(async () => {
      const before = await census(store.owner, f, input.idempotencyKey);
      expect(await record(store.runtime, input)).toEqual(replay);
      expect((await receipt()).rows).toEqual([{ bytes: original.bytes }]);
      expect(await record(store.runtime, { ...input, requestPayload: { changed: true } }).catch(errorShape))
        .toEqual(rejected("payment_control_attempt_idempotency_conflict", "23505"));
      expect(await census(store.owner, f, input.idempotencyKey)).toEqual(before);
    });
  }
  await customer(store.runtime, cancellation, "cancel");
  await customer(store.runtime, pause, "pause");
  await direct(store.runtime, linkedOnly, "cancel");
  await direct(store.runtime, linkedFailed, "cancel");
  await settle(store.runtime, settlement);
  return histories;
}

async function cancellationWins(store: AccountMutationsStore) {
  const f = await declined(store), input = attempt(f, "processing", "race");
  const winner = await store.owner.connect(), recorder = await store.runtime.connect();
  let pending: Promise<unknown> | undefined;
  try {
    await winner.query("BEGIN ISOLATION LEVEL READ COMMITTED");
    await recorder.query("BEGIN ISOLATION LEVEL READ COMMITTED");
    await winner.query("SET LOCAL ROLE service_role");
    await customer(winner, f, "cancel");
    await winner.query("RESET ROLE");
    const winnerState = await census(winner, f, input.idempotencyKey);
    expect(await status(winner, f)).toMatchObject({ intent: "cancelled", orders: "cancelled", cycle: "cancelled", provider: "failed" });
    const { writer } = (await winner.query("SELECT pg_backend_pid() AS writer")).rows[0];
    const { waiter } = (await recorder.query("SELECT pg_backend_pid() AS waiter")).rows[0];
    pending = record(recorder, input).catch(errorShape);
    await expect.poll(async () => (await store.owner.query("SELECT pg_blocking_pids($1) AS pids", [waiter])).rows[0].pids,
      { interval: 10, timeout: 5000 }).toContain(writer);
    await winner.query("COMMIT");
    expect(await pending).toEqual(rejected());
    expect(await census(store.owner, f, input.idempotencyKey)).toEqual(winnerState);
  } finally {
    await winner.query("ROLLBACK");
    await pending;
    await recorder.query("ROLLBACK");
    winner.release();
    recorder.release();
  }
}

async function routine(owner: Pool) {
  return (await owner.query(`SELECT p.oid,p.prosrc AS body,pg_get_function_identity_arguments(p.oid) AS arguments,
    pg_get_function_result(p.oid) AS returns, p.proowner::regrole::text AS owner,
    p.prosecdef AS definer,p.proconfig AS settings,p.proacl::text AS acl,
    has_function_privilege(p.proowner,p.oid,'EXECUTE') AS owner_execute,
    has_function_privilege('public',p.oid,'EXECUTE') AS public_execute,
    (SELECT jsonb_object_agg(rolname,has_function_privilege(r.oid,p.oid,'EXECUTE'))
      FROM pg_roles r WHERE rolname IN ('service_role','anon','authenticated')) AS grants
    FROM pg_proc p WHERE p.oid=$1::regprocedure`, [signature])).rows[0];
}

// An exact positive grammar keeps writes, volatile calls, dynamic SQL and new locks out of this seam.
const guard = `  IF EXISTS (
    SELECT 1
      FROM public.commerce_settlement_intents i
     WHERE i.id = p_settlement_intent_id
       AND (i.status = 'cancelled' OR (i.status <> 'settled'
         AND v_intent.target_kind = 'subscription_cycle'
         AND EXISTS (
           SELECT 1 FROM public.subscriptions s
            WHERE s.id = v_intent.subscription_id AND s.status = 'cancelled'
         )))
  ) THEN
    RAISE EXCEPTION 'payment_control_attempt_intent_not_retryable' USING ERRCODE = '22023';
  END IF;

`;
const payerGuard = `  -- Protect the automatic predecessor even if an old no-call import
  -- displaced the active pointer. Replay has already returned above.
  IF v_intent.target_kind='subscription_cycle' AND (
    EXISTS (SELECT FROM public.subscription_retry_obligations WHERE settlement_intent_id=v_intent.id)
    OR EXISTS (SELECT FROM public.payment_provider_attempts a WHERE a.settlement_intent_id=v_intent.id
      AND a.request_payload->>'providerFlow' IN ('off_session_payment','recurring_charge'))
    OR EXISTS (SELECT FROM public.payment_provider_transitions t WHERE t.settlement_intent_id=v_intent.id
      AND t.reason='provider_attempt_prepared' AND t.payload->>'providerFlow' IN ('off_session_payment','recurring_charge'))
  ) THEN
    IF p_attempt_status='blocked_preflight' THEN
      v_keep_state := true;
    ELSIF (p_request_payload->>'providerFlow' IN ('off_session_payment','recurring_charge')) IS NOT TRUE THEN
      RAISE EXCEPTION 'subscription_retry_recovery_not_authorized' USING ERRCODE='22023';
    END IF;
  END IF;

`;
const seam = "  END IF;\n\n  INSERT INTO public.payment_provider_receipts (";
const inserted = seam.replace("  INSERT", guard + "  INSERT");
const digest = (source: string) => createHash("sha256").update(source).digest("hex");

function sourceBodies() {
  const definition = /^CREATE (?:OR REPLACE )?FUNCTION public\.payment_provider_attempt_record\(/u;
  const predecessor = [manifest.baseline, ...manifest.forward.slice(0, forwardIndex)].reverse().flatMap(unit => {
    const source = readFileSync(unit.file, "utf8");
    return source.includes("FUNCTION public.payment_provider_attempt_record(")
      ? sqlStatements(source).filter(sql => definition.test(sql)) : [];
  })[0];
  expect(predecessor).toBeDefined();
  const candidate = sqlStatements(readFileSync(forward, "utf8"));
  expect(candidate).toHaveLength(1);
  const normalized = candidate[0]!.replace(/^CREATE OR REPLACE /u, "CREATE ");
  expect(normalized.split(inserted)).toHaveLength(2);
  expect(normalized.replace(inserted, seam)).toBe(predecessor);
  return { before: predecessor!, normalized };
}

async function upgrade(store: AccountMutationsStore) {
  const source = sourceBodies();
  const { body: before, ...attributes } = await routine(store.owner);
  expect(attributes).toMatchObject({ returns: "jsonb", definer: true, settings: ["search_path=pg_catalog, pg_temp"],
    owner_execute: true, public_execute: false });
  expect(attributes.grants ?? {}).toEqual(Object.fromEntries(Object.keys(attributes.grants ?? {}).map(role => [role, role === "service_role"])));
  if (store.installation.generation !== "legacy") {
    expect(attributes.grants).toMatchObject({ service_role: true, anon: false, authenticated: false });
    await expect(store.runtime.query("SELECT * FROM public.payment_provider_receipts LIMIT 1")).rejects.toMatchObject({ code: "42501" });
  }
  expect(source.before).toContain(`$$${before}$$;`);
  expect((await store.runner.apply()).applied[0]).toBe(forward);
  const { body: after, ...installed } = await routine(store.owner);
  expect(installed).toEqual(attributes);
  const closed = before.replace(seam, inserted);
  expect(source.normalized).toContain(`$$${closed}$$;`);
  expect(after).toBe(closed.replace(guard, guard + payerGuard)
    .replace("  v_provider_call boolean;", "  v_provider_call boolean;\n  v_keep_state boolean := false;")
    .replace("WHERE id = v_intent.id;", "WHERE id = v_intent.id AND NOT v_keep_state;")
    .replace("WHERE payment_id = v_intent.payment_id;", "WHERE payment_id = v_intent.payment_id AND NOT v_keep_state;"));
  expect((await store.runner.apply()).applied).toEqual([]);
  console.info(`Recorder statement ${digest(source.before)} -> ${digest(source.normalized)}. Installed body ${digest(before)} -> ${digest(after)}. Added ${(guard + payerGuard).trimEnd().split("\n").length} lines at the first-write seam.`);
}

it.each(["legacy", "admin-managed"] as const)("upgrades the installed recorder and retains grants on %s", async profile => {
  const store = await installAccountMutationsBeforeForward(manifest, forward, profile, "attempt-record-upgrade");
  try {
    await upgrade(store);
    const f = await target(store);
    expect((await record(store.runtime, attempt(f, "processing"))).decoded.replayed).toBe(false);
  } finally { await store.close(); }
}, timeout);

it("compares the isolated refusal and parity matrix and replays committed history across the qualified upgrade", async () => {
  const store = await installAccountMutationsBeforeForward(manifest, forward, "bootstrap", "attempt-record-matrix");
  try {
    const settled = await settledTargets(store);
    const pausedOpen = await target(store, true);
    await direct(store.runtime, pausedOpen, "pause");
    expect(await status(store.owner, pausedOpen)).toMatchObject({ intent: "created", subscription: "paused", provider: "created" });
    const protectedRenewals = [await sameAttemptExpiry(store), await declined(store)];
    const open = [await target(store), await target(store, true), pausedOpen, ...protectedRenewals];
    const { paused, subjects: closed } = await cancellationMatrix(store);
    const history = await historicalReplays(store);
    const unavailable = await target(store, false, false);
    const matched: (() => Promise<void>)[] = [];
    for (const f of [...settled, ...open, ...closed]) {
      for (const variant of portfolio) {
        for (const state of closed.includes(f) ? [undefined] : [undefined, ...terminal]) {
          const input = attempt(f, variant);
          const before = await isolatedProbe(store, f, input, state);
          if (state) expect(before).toEqual(rejected());
          else expect(before).toMatchObject({ decoded: { status: variant, replayed: false } });
          const protectedImport = !state && protectedRenewals.some(item => item.intent === f.intent);
          const blocked = protectedImport && variant === "blocked_preflight";
          const automatic = { ...input, requestPayload: { providerFlow: "off_session_payment" } };
          const admitted = protectedImport && !blocked ? await isolatedProbe(store, f, automatic) : null;
          matched.push(async () => {
            const after = await isolatedProbe(store, f, input, state, blocked);
            if (blocked) {
              // The state rows were checked byte-for-byte against their preimage above.
              if (!("snapshot" in before && "snapshot" in after)) throw new Error("Missing blocked receipt");
              expect(after).toEqual({ ...before, snapshot: { ...before.snapshot, states: after.snapshot.states } });
              return;
            }
            if (protectedImport) {
              expect(after).toEqual(rejected("subscription_retry_recovery_not_authorized"));
              expect(await isolatedProbe(store, f, automatic)).toEqual(admitted);
              return;
            }
            expect(after, `${variant} / ${state ?? "admissible"} / ${f.order}`).toEqual(closed.includes(f) ? rejected() : before);
          });
        }
      }
    }
    for (const variant of portfolio) {
      const input = attempt(unavailable, variant);
      const before = await isolatedProbe(store, unavailable, input);
      expect(before).toEqual(rejected("payment_control_attempt_intent_not_found"));
      matched.push(async () => { expect(await isolatedProbe(store, unavailable, input)).toEqual(before); });
    }
    await upgrade(store);
    for (const compare of matched) await compare();
    await customer(store.runtime, paused, "resume");
    expect(await status(store.owner, paused)).toMatchObject({ intent: "cancelled", cycle: "skipped", subscription: "active", provider: "failed" });
    for (const variant of portfolio) expect(await isolatedProbe(store, paused, attempt(paused, variant, "after-resume"))).toEqual(rejected());
    for (const replay of history) await replay();
    await cancellationWins(store);
    const distinct = await target(store);
    expect((await record(store.runtime, attempt(distinct, "processing", "distinct"))).decoded).toMatchObject({
      paymentIntentId: distinct.intent, status: "processing", replayed: false,
    });
  } finally { await store.close(); }
}, timeout);

// Fork the committed fixture data in its disposable cluster so both versions
// receive the same identities, requests and retained evidence.
async function forkSeededStore(seed: AccountMutationsStore) {
  const pools: Pool[] = [];
  const open = (source: Pool, database: string) => {
    const url = new URL(source.options.connectionString!);
    url.pathname = `/${database}`;
    const pool = new Pool({ ...source.options, connectionString: url.toString() });
    pools.push(pool);
    return pool;
  };
  try {
    await closePostgres([], [seed.owner, seed.runtime, seed.migrator]);
    const admin = open(seed.owner, "template1");
    await admin.query("CREATE DATABASE attempt_record_candidate TEMPLATE postgres");
    const make = (database: string) => {
      const owner = open(seed.owner, database);
      const runtime = open(seed.runtime, database);
      const migrator = open(seed.migrator, database);
      let inventory = seed.inventory;
      return { ...seed, owner, runtime, migrator, get inventory() { return inventory; },
        runner: createInventoryRunner(migrator.options.connectionString!, migrator, seed.installation, value => { inventory = value; }) };
    };
    return { predecessor: make("postgres"), candidate: make("attempt_record_candidate"), close: () => closePostgres([], pools) };
  } catch (error) {
    await closePostgres([], pools);
    throw error;
  }
}

function promiseBarrier() {
  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  return { blocked, release };
}

type Normalization = Map<string, string>;
function mapExact(value: unknown, values: Normalization): unknown {
  const identities = [...values].filter(([raw]) => /^[a-f0-9-]{36}$/u.test(raw));
  return JSON.parse(JSON.stringify(value, (_key, entry: unknown) => {
    if (typeof entry !== "string") return entry;
    return values.get(entry) ?? identities.reduce((text, [raw, fixed]) => text.replaceAll(raw, fixed), entry);
  }));
}

async function observeServerClock(db: PoolClient, clocks: Normalization) {
  const { at } = (await db.query<{ at: string }>("SELECT to_jsonb(transaction_timestamp()) #>> '{}' AS at")).rows[0]!;
  if (!clocks.has(at)) clocks.set(at, `<server clock ${clocks.size}>`);
}

async function withServerClock<T>(pool: Pool, clocks: Normalization, work: (db: PoolClient) => Promise<T>): Promise<T> {
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    await observeServerClock(db, clocks);
    const result = await work(db);
    await db.query("COMMIT");
    return result;
  } catch (error) {
    await db.query("ROLLBACK");
    throw error;
  } finally { db.release(); }
}

type SqlCall = { sql: string; values: unknown[] | undefined };
function traceExecutor(db: Db, trace: SqlCall[]): SubscriptionQueryExecutor {
  return { query(sql, values) {
    trace.push({ sql, values });
    return db.query(sql, values);
  } };
}

function tracedRuntime(store: AccountMutationsStore, trace: SqlCall[], clocks: Normalization): SubscriptionQueryExecutor {
  return { query: (sql, values) => withServerClock(store.runtime, clocks, db => traceExecutor(db, trace).query(sql, values)) };
}

const receiptIdentity = (row: Row) => JSON.stringify([row.scope, row.idempotency_key]);

// Verify hashed receipts by exact replay. When a request uses a generated ID,
// compare its normalized SQL arguments as the fingerprint's preimage witness.
async function receiptPreimages(db: Db, final: Census, trace: SqlCall[], ids: Normalization) {
  const preimages = new Map<string, string>();
  const routines: Record<string, string> = {
    "commerce.payment_intent.create": "payment_provider_intent_create",
    "commerce.payment_attempt.prepare_provider": "payment_provider_attempt_prepare",
    "commerce.payment_attempt.finalize_provider": "payment_provider_attempt_finalize",
    "commerce.payment_result.apply": "payment_provider_result_apply",
  };
  for (const { row } of final.receipts.rows) {
    const routine = routines[String(row.scope)];
    if (!routine) continue;
    const original = trace.find(entry => entry.values?.[0] === row.idempotency_key && entry.sql.includes(`public.${routine}(`));
    if (!original) continue;
    const normalized = JSON.stringify(mapExact(original.values, ids));
    if (normalized === JSON.stringify(original.values)) continue;
    const { response } = (await db.query(original.sql, original.values)).rows[0];
    expect(Object.values(response)).toContainEqual(expect.objectContaining({ replayed: true }));
    preimages.set(receiptIdentity(row), normalized);
  }
  return preimages;
}

function registerGeneratedRows(before: Census, after: Census, ids: Normalization) {
  const ledgerKeys = {
    outbox: (row: Row) => [row.event_type, row.idempotency_key],
    transitions: (row: Row) => [row.idempotency_key],
    retryReceipts: (row: Row) => [row.receipt_key],
    retryObligations: (row: Row) => [row.identity_key],
  };
  for (const name of Object.keys(ledgerKeys) as (keyof typeof ledgerKeys)[]) {
    const retained = new Set(before[name].rows.map(({ row }) => row.id));
    for (const { row } of after[name].rows) {
      if (typeof row.id !== "string" || retained.has(row.id) || ids.has(row.id)) continue;
      const key = JSON.stringify(mapExact(ledgerKeys[name](row), ids));
      ids.set(row.id, `<${name} ${key}>`);
    }
  }
}

const auditClockColumns = ["created_at", "updated_at", "available_at"];

function censusClockColumns(table: string, row: Row): readonly string[] {
  // Business results, reconciliation and refunds carry an input instant.
  const serverOccurrence = table === "transitions" && ["intent", "attempt"].includes(String(row.transition_kind));
  return serverOccurrence ? [...auditClockColumns, "occurred_at"] : auditClockColumns;
}

function compactCensusClocks(clocks: Normalization, snapshots: Census[]): Normalization {
  const retained = new Set<string>();
  for (const snapshot of snapshots) {
    for (const [table, { rows }] of Object.entries(snapshot)) {
      for (const { row } of rows) {
        for (const column of censusClockColumns(table, row)) {
          const value = row[column];
          if (typeof value === "string" && clocks.has(value)) retained.add(value);
        }
      }
    }
  }
  // Read-only scheduler transactions can observe a clock without persisting it.
  return new Map([...retained].sort().map((value, index) => [value, `<server clock ${index}>`]));
}

function normalizeAuditClocks(row: Row, clocks: Normalization, columns: readonly string[] = auditClockColumns): Row {
  const normalized = { ...row };
  for (const column of columns) {
    const value = row[column];
    if (typeof value === "string" && clocks.has(value)) normalized[column] = clocks.get(value);
  }
  return normalized;
}

function normalizedCensus(snapshot: Census, ids: Normalization, clocks: Normalization, preimages?: Map<string, string>) {
  return Object.fromEntries(Object.entries(snapshot).map(([table, { count, rows }]) => [table, {
    count,
    rows: rows.map(({ row }) => {
      const normalized = normalizeAuditClocks(row, clocks, censusClockColumns(table, row));
      if (table === "order") {
        // Expand-only forward 20261129160026_commerce_orders_tax_columns.sql adds default tax columns.
        if (normalized.tax_minor === 0) delete normalized.tax_minor;
        if (normalized.tax_calculation_id === null) delete normalized.tax_calculation_id;
      }
      const preimage = table === "receipts" ? preimages?.get(receiptIdentity(row)) : undefined;
      if (preimage !== undefined) normalized.request_fingerprint = { verifiedInputs: JSON.parse(preimage) };
      return JSON.stringify(mapExact(normalized, ids));
    }).sort().map(row => JSON.parse(row)),
  }]));
}

it("detects a removed retained row and a changed input occurrence time in parity snapshots", () => {
  const callerTime = later(2);
  const attemptId = "10000000-0000-4000-8000-000000000001";
  const otherAttemptId = "20000000-0000-4000-8000-000000000002";
  const beforeClock = "2032-02-01T00:00:01+00:00", afterClock = "2032-02-01T00:00:02+00:00";
  const sample = (id: string, clock: string): Census => {
    const rows: Partial<Record<keyof Census, Row[]>> = {
      outbox: [{ id: "retained", payload: { amount: 100 } }],
      receipts: [{ scope: "commerce.payment_result.apply", idempotency_key: "retained-decline", status: "completed" }],
      attempts: [{ id, created_at: clock, updated_at: clock }],
      transitions: [{ id: "transition", transition_kind: "business_result", payment_attempt_id: id, occurred_at: callerTime, created_at: clock }],
    };
    return Object.fromEntries((Object.keys(censusQueries) as (keyof Census)[]).map(table => {
      const contents = rows[table] ?? [];
      return [table, { count: contents.length, rows: contents.map(row => ({ row, xmin: "1", ctid: "(0,1)" })) }];
    })) as Census;
  };
  const expected = normalizedCensus(sample(attemptId, beforeClock), new Map([[attemptId, "<attempt>"]]),
    new Map([[beforeClock, "<server clock 0>"]]));
  const candidate = (snapshot: Census) => normalizedCensus(snapshot, new Map([[otherAttemptId, "<attempt>"]]),
    compactCensusClocks(new Map([
      ["2032-02-01T00:00:00+00:00", "<server clock 0>"], [afterClock, "<server clock 1>"],
    ]), [snapshot]));
  expect(candidate(sample(otherAttemptId, afterClock))).toEqual(expected);
  for (const table of ["outbox", "receipts"] as const) {
    const missing = sample(otherAttemptId, afterClock);
    missing[table] = { count: 0, rows: [] };
    expect(candidate(missing)).not.toEqual(expected);
  }
  const changed = sample(otherAttemptId, afterClock);
  changed.transitions.rows[0]!.row.occurred_at = afterClock;
  expect(candidate(changed)).not.toEqual(expected);
  const splitClock = sample(otherAttemptId, afterClock);
  splitClock.attempts.rows[0]!.row.updated_at = "2032-02-01T00:00:00+00:00";
  expect(candidate(splitClock)).not.toEqual(expected);
});

async function lateAcknowledgement(store: AccountMutationsStore, f: Target) {
  const key = `late:${f.order}`, receiptKey = `${key}:payment-attempt`, handle = `synthetic:${f.order}`;
  const trace: SqlCall[] = [], clocks: Normalization = new Map();
  const executor = tracedRuntime(store, trace, clocks);
  const port = createPostgresPaymentWebhookControlPort(executor, truth);
  const paymentPort = makePaymentPort();
  const observe = (eventId: string) => port.ingestPaymentEvent({
    provider: channel, providerEventId: eventId, providerPaymentId: handle, eventType: "payment.succeeded",
    amountMinor: f.amount, currency: "XXX", occurredAt: later(2), rawPayload: { synthetic: true },
    capturedAmountBasis: "provider_capture_v1",
  });
  const unresolved = !f.cycle ? await observe(`${key}:unresolved`) : null;
  const eventRow = async (id: string) => (await store.owner.query("SELECT to_jsonb(e) AS row FROM public.payment_provider_attempt_evidence e WHERE e.id=$1", [id])).rows[0].row;
  const unresolvedBefore = unresolved ? await eventRow(unresolved.paymentEventId) : null;
  if (unresolved) expect(unresolved).toMatchObject({ paymentIntentId: null, paymentAttemptId: null, replayed: false });
  const dispatched = promiseBarrier(), response = promiseBarrier();
  let dispatches = 0;
  let acknowledgement!: Awaited<ReturnType<typeof record>>;
  const baseline = await census(store.owner, f, receiptKey);
  paymentPort.createIntent.mockImplementation(async input => {
    expect(input).toMatchObject({ targetKind: f.cycle ? "subscription_cycle" : "one_time_order",
      orderId: f.order, subscriptionId: f.subscription, subscriptionCycleId: f.cycle });
    const { id, paymentId, status, replayed } = await control(store.runtime).createIntent({
      ...input, idempotencyKey: `intent:${f.order}`, channelKey: channel, at: AT, metadata: {},
    });
    return { paymentIntentId: id, paymentId, status, replayed };
  });
  paymentPort.recordAttempt.mockImplementation(async ({ idempotencyKey, paymentIntentId, execution }) => {
    expect(await status(store.owner, f)).toMatchObject({ intent: "settled", cycle: f.cycle ? "paid" : null,
      subscription: f.cycle ? "cancelled" : null, provider: "created" });
    const recordBaseline = await census(store.owner, f, receiptKey);
    expect(recordBaseline.attempts.count).toBe(0);
    expect(recordBaseline.receipts.rows.some(({ row }) => row.scope === "commerce.payment_attempt.record")).toBe(false);
    acknowledgement = await withServerClock(store.runtime, clocks,
      db => record(db, { ...execution, provider: channel, idempotencyKey, paymentIntentId }));
    return { paymentAttemptId: acknowledgement.decoded.id, status: acknowledgement.decoded.status };
  });
  const picked = { kind: "hidden_rehearsal" as const, mode: f.cycle ? "subscription_cycle" as const : "one_time" as const };
  expect(runtimeBindings.requiresPreparedProviderAttempt(picked.kind)).toBe(false);
  const service = createRuntime(runtimeBindings)({
    paymentPort, inventoryPort: makeInventoryPort(), readinessPort: makeReadinessPort(),
    orderPort: { async finalizeOrderForCheckout() {
      return { orderId: f.order, orderRef: f.order, mode: picked.mode, clientId: f.client, shippingAddressId: f.client,
        subscriptionId: f.subscription, subscriptionCycleId: f.cycle, total: { amountMinor: f.amount, currency: "XXX" }, items: [], replayed: false };
    } },
    executionPort: { async execute(input) {
      expect(input.paymentIntentId).toBe(f.intent);
      dispatches++;
      dispatched.release();
      await response.blocked;
      return { provider: picked.kind, providerAttemptId: handle, providerSessionId: null, attemptStatus: "processing",
        nextActionKind: null, requestPayload: { synthetic: true }, responsePayload: { providerCall: true } };
    } },
  });
  const pending = service.startRuntime({ idempotencyKey: key, mode: picked.mode, clientId: f.client, shippingAddressId: f.client,
    orderDraft: orderDraftSummary(), paymentProvider: picked.kind, providerFlow: "one_time_payment", metadata: {} });
  try {
    await Promise.race([dispatched.blocked, pending.then(() => { throw new Error("Checkout completed before dispatch"); })]);
    await withServerClock(store.runtime, clocks, db => settle(db, f));
    if (f.cycle) await withServerClock(store.runtime, clocks, db => direct(db, f, "cancel"));
  } finally { response.release(); }
  const checkout = await pending, id = acknowledgement.decoded.id;
  expect(dispatches).toBe(1);
  expect(checkout.runtime.payment).toMatchObject({ paymentAttemptId: id, providerAttemptId: handle, continuationActionOrigin: null });
  const recorded = await census(store.owner, f, receiptKey);
  expect(recorded.attempts.rows).toMatchObject([{ row: { id, provider_attempt_id: handle, status: "processing" } }]);
  const values: Normalization = new Map([[id, "<late attempt>"]]);
  registerGeneratedRows(baseline, recorded, values);
  const acknowledgementRows = normalizedCensus(recorded, values, clocks);
  const bound = await observe(`${key}:resolved`);
  expect(bound).toMatchObject({ paymentIntentId: f.intent, paymentAttemptId: id, replayed: false });
  if (unresolved) {
    expect(await observe(`${key}:unresolved`)).toEqual({ ...unresolved, replayed: true });
    expect(await eventRow(unresolved.paymentEventId)).toEqual(unresolvedBefore);
    const final = await census(store.owner, f, receiptKey);
    registerGeneratedRows(recorded, final, values);
    return { acknowledgementRows, final: normalizedCensus(final, values, clocks),
      checkout: mapExact(checkout, values), wire: mapExact(acknowledgement.bytes, values) };
  }

  const settlements = () => store.owner.query("SELECT to_jsonb(t) AS row FROM public.commerce_settlement_transitions t WHERE intent_id=$1 ORDER BY id", [f.intent]);
  const settledBefore = (await settlements()).rows;
  expect(await createPostgresProviderPaymentControlPort(executor, truth).applyPaymentResult({ idempotencyKey: `${key}:capture`, paymentIntentId: f.intent,
    paymentEventId: bound.paymentEventId, resultStatus: "succeeded", occurredAt: later(2), failureReason: null }))
    .toMatchObject({ kind: "state_changed", paymentAttemptId: id, status: "succeeded" });
  expect((await settlements()).rows).toEqual(settledBefore);
  const money = { amountMinor: f.amount, currency: "XXX" };
  const refund = createVerifiedPaymentIngress({ provider: channel, paymentControlPort: port,
    verifyPort: { async verifyAndNormalize() {
      return { kind: "money", provider: channel, providerEventId: `${key}:refund`, fingerprint: "a".repeat(64),
        providerOccurredAt: later(3), providerPaymentRef: handle, intentRef: null, attemptRef: null, outcome: "refunded", money,
        refund: { kind: "event-delta", operationId: `${key}:refund-operation`, originalPaymentMoney: money, refundedMoney: money } };
    } } });
  const refunded = await refund.receive({ rawBody: new Uint8Array(), headers: {}, receivedAt: later(3) });
  expect(refunded).toMatchObject({ status: 200 });
  const evidence = (await store.owner.query(`SELECT id,event_type,settlement_intent_id,payment_attempt_id,provider_payment_id,signature_verified
    FROM public.payment_provider_attempt_evidence WHERE settlement_intent_id=$1 ORDER BY event_type`, [f.intent])).rows;
  expect(evidence).toMatchObject(["payment.refunded", "payment.succeeded"].map(event_type => ({
    event_type, settlement_intent_id: f.intent, payment_attempt_id: id, provider_payment_id: handle, signature_verified: true,
  })));
  expect(await status(store.owner, f)).toMatchObject({ intent: "settled", cycle: "paid", subscription: "cancelled", provider: "refunded" });
  evidence.forEach(row => values.set(row.id, `<${row.event_type} evidence>`));
  const refundRows = (await store.owner.query("SELECT to_jsonb(r) AS row FROM public.payment_refund_evidence r WHERE payment_intent_id=$1", [f.intent])).rows;
  expect(refundRows).toHaveLength(1);
  values.set(refundRows[0]!.row.id, "<refund fact>");
  const final = await census(store.owner, f, receiptKey);
  registerGeneratedRows(recorded, final, values);
  const preimages = await receiptPreimages(store.runtime, final, trace, values);
  return { acknowledgementRows, checkout: mapExact(checkout, values), wire: mapExact(acknowledgement.bytes, values),
    refund: mapExact({ refunded, evidence, refundRows: refundRows.map(({ row }) => normalizeAuditClocks(row, clocks)) }, values),
    final: normalizedCensus(final, values, clocks, preimages) };
}

it("matches the first late acknowledgement, immutable attribution and settled-cycle capture and refund across the forward", async () => {
  const seed = await installAccountMutationsBeforeForward(manifest, forward, "bootstrap", "late-acknowledgement");
  try {
    const targets = [await target(seed), await target(seed, true)];
    const { predecessor, candidate, close } = await forkSeededStore(seed);
    try {
      // The replacement is installed on one fork. The other retains the verified prefix.
      await upgrade(candidate);
      for (const f of targets) {
        const before = await lateAcknowledgement(predecessor, f);
        expect(await lateAcknowledgement(candidate, f)).toEqual(before);
      }
    } finally { await close(); }
  } finally { await seed.close(); }
}, timeout);

type Declined = Awaited<ReturnType<typeof declined>>;
const paymentMethod = (f: Declined) => `pm_${f.subscription}`;
const providerCustomer = (f: Declined) => `cus_${f.client}`;

async function portableSubscription(store: AccountMutationsStore, f: Declined) {
  await createPostgresPaymentMethodStore(store.runtime).upsert({ key: `method:${f.subscription}`, clientId: f.client,
    subscriptionId: f.subscription, provider: channel, methodKind: "card", customer: providerCustomer(f),
    reference: paymentMethod(f), mandate: null, status: "active", active: true, expiresAt: null, consent: {}, payload: {} });
  await store.owner.query("UPDATE public.subscription_renewal_terms SET payer_account_ref=$2 WHERE subscription_id=$1", [f.subscription, providerCustomer(f)]);
  // Model the retained paid activation and paid cycles needed for native cycle correlation.
  const prior = [later(-28 * 24 * 2), later(-28 * 24)];
  const { id: activationCycle } = (await store.owner.query(`INSERT INTO public.subscription_cycles(subscription_id,scheduled_at,status)
    VALUES($1,$2,'paid'),($1,$3,'paid') RETURNING id`, [f.subscription, ...prior])).rows[0];
  const { id: activationOrder } = (await store.owner.query(`WITH created AS (
    INSERT INTO public.commerce_orders(client_id,status,currency_code,total_amount_minor,subscription_cycle_id,paid_at)
    VALUES($1,'paid','XXX',$2,$3,$4) RETURNING id), lines AS (
    INSERT INTO public.commerce_order_items(order_id,sku_id,line_ordinal,quantity,unit_amount_minor,line_amount_minor)
    SELECT c.id,i.sku_id,i.line_ordinal,i.quantity,i.unit_amount_minor,i.line_amount_minor
    FROM created c CROSS JOIN public.commerce_order_items i WHERE i.order_id=$5)
    SELECT id FROM created`, [f.client, f.amount, activationCycle, prior[0], f.order])).rows[0];
  await store.owner.query(`INSERT INTO public.subscription_activations(order_id,client_id,subscription_id,cadence_days,state,
      payment_fingerprint,activation_idempotency_key,declare_idempotency_key,activated_at)
    VALUES($1,$2,$3,28,'active',$4,$5,$6,$7)`,
  [activationOrder, f.client, f.subscription, "a".repeat(64), `activate:${f.subscription}`, `declare:${f.subscription}`, prior[0]]);
  await store.owner.query(`INSERT INTO public.subscription_renewal_attachments(order_id,subscription_id,purchase_facts,completed_at)
    VALUES($1,$2,'{"templateId":"fixture","shippingAmountMinor":0}',$3)`, [activationOrder, f.subscription, prior[0]]);
  await createPostgresDestinationPort(store.runtime).registerOrder({ idempotencyKey: `destination:${activationOrder}`, orderId: activationOrder,
    now: prior[0], address: { recipientName: "Synthetic recipient", line1: "1 Example Street", city: "Example", postalCode: "00000", country: "ZZ" } });
}

function portableWorker(store: AccountMutationsStore, f: Declined, now: string, retry: boolean, method = paymentMethod(f)) {
  const trace: SqlCall[] = [], clocks: Normalization = new Map();
  const executor = tracedRuntime(store, trace, clocks);
  const withTransaction = <T>(work: (db: SubscriptionQueryExecutor) => Promise<T>) =>
    withServerClock(store.runtime, clocks, db => work(traceExecutor(db, trace)));
  const money = { amountMinor: f.amount, currency: "XXX" };
  type Readback = { kind: "pending"; observedMoney: typeof money; providerOccurredAt: null };
  const fake = createScriptedPaymentFake<{ create: PaymentExecutionEnvelope; read: Readback }>();
  const handle = `synthetic_${retry ? "retry" : "renewal"}_${f.subscription}`;
  fake.enqueue("create", { kind: "success", value: { outcome: { kind: "attempt", status: "processing" },
    dispatch: { kind: "dispatched", providerPaymentRef: handle }, diagnostics: {} } });
  fake.enqueue("read", { kind: "success", value: { kind: "pending", observedMoney: money, providerOccurredAt: null } });
  const prepared: { intent: string; id: string }[] = [];
  const adapter: PaymentAdapter = {
    capabilities: { providerKind: channel, captureFlows: [], requiresStoredMandateEvidence: false,
      assessMandate: () => ({ chargeable: true }), unattendedChargeFlow: "off_session_payment",
      payerContext: { requiresPayerBlock: false, customerRefFallsBackToContactEmail: false },
      methodHealth: { requiresCustomerRef: true, requiredMethodKind: "card", requiresPayerContact: false },
      terminalOutcomeReporting: { kind: "status_field", silenceBecomesSuspectAfterMinutes: 360 },
      mandateUpsertIsSubscriptionScoped: false, supportedCurrencies: ["XXX"], unattended: "supported",
      readback: "supported", close: "unsupported", exactAbsence: "unsupported", refundObservation: "unsupported",
      refundCreate: "unsupported", authorizationCaptureSplit: "unsupported" },
    attemptPort: { validateInput(input) {
      expect(input).toMatchObject({ purpose: "renewal-unattended", money, customerRef: providerCustomer(f),
        storedMethod: { reference: method } });
    }, async execute({ intentRef: intent }) {
      const facts = (await store.owner.query(`SELECT i.status AS intent,s.status AS subscription,a.id
        FROM public.payment_provider_attempts a JOIN public.commerce_settlement_intents i ON i.id=a.settlement_intent_id
        JOIN public.payment_provider_states p ON p.id=i.id JOIN public.subscriptions s ON s.id=p.subscription_id
        WHERE i.id=$1 AND a.status='created'`, [intent])).rows;
      expect(facts).toEqual([{ intent: retry ? "failed" : "created", subscription: "active", id: expect.any(String) }]);
      if (retry) expect(intent).toBe(f.intent);
      prepared.push({ intent, id: facts[0].id });
      return fake.invoke("create");
    } },
    verifyPort: { async verifyAndNormalize() { throw new Error("Unexpected provider ingress in worker proof"); } },
    readbackPort: { async readPayment(input) {
      expect(input.identity.providerPaymentRef).toBe(handle);
      return { ...input, ...await fake.invoke("read") };
    } },
  };
  const rail = createPostgresProviderPaymentRail({ executor, adapter, mode: "test", truth,
    resolveMethodOwner: async () => ({ clientId: f.client, subscriptionId: f.subscription }),
    resolveSavedMethodOwner: async () => ({ clientId: f.client }) });
  const settlement = (db: SubscriptionQueryExecutor) => createPostgresRenewalSettlementPort(db, codec, withTransaction);
  const provider = createPostgresProviderRenewalBinding({ enabled: true, channelKey: rail.provider,
    executor, withTransaction, codec, paymentRail: rail, truth, settlement, search: async () => [], now: () => now });
  const execution = (snapshot: RenewalFrozenSnapshot, identityKey: string, fingerprint: string, orderId: string, intentId: string,
    sequence: number | null): RenewalExecutionRequest => ({
    cycleIdempotencyKey: identityKey, executionIdempotencyKey: `${identityKey}:${sequence === null ? "initial" : `retry:${sequence}`}`,
    externalIdempotencyKey: `${identityKey}:${sequence === null ? "provider" : `retry-provider:${sequence}`}`, requestFingerprint: fingerprint,
    paymentIntentId: intentId, orderRef: orderId, orderId, amountMinor: snapshot.pricingSnapshot.totalAmountMinor,
    currency: snapshot.pricingSnapshot.currency, mode: "subscription", flow: "off_session",
    customerRef: providerCustomer(f), paymentMethodRef: method, recurringModel: null, clientId: f.client, payer: null,
  });
  const policy: AutomaticRenewalPolicy = {
    identityKey: due => `subscription:${due.subscriptionId}:cycle:${due.scheduledAt}`,
    classifyFailure: () => "soft_retryable", validateInput() {},
    executionInput(_due, operation, obligation) {
      return execution(operation.cycleSnapshot, operation.identityKey, operation.operationFingerprint, obligation.orderId, obligation.settlementIntentId, null);
    },
  };
  const worker = createNativeSubscriptionBinding({ enabled: true, population: "synthetic", executor, withTransaction,
    withRunLease: async (_population, work) => work(), codec, settlement,
    inventory: createPostgresRenewalReservationPort(executor), paymentRails: provider.paymentRails, providerLifecycle: provider.lifecycle, policy,
    retry: { readFrozenMandate: async snapshot => ({ authorized: true, authorizationRef: snapshot.authorizationRef, paymentMethodRef: method }),
      retryInput: (snapshot, row) => execution(snapshot, row.identityKey, row.requestFingerprint, row.orderId, row.settlementIntentId, row.retryAttempt),
      payments: provider.retryPayments, recoveredTemplate: truth.recoveryTemplateSlug },
    failureTemplate: truth.dunningTemplateSlug, recoveryPath: truth.recoveryUrlPath, workerId: "synthetic-worker", now: () => now,
    catalogue: { version: "fixture", migration: "fixture" }, readiness: async () => ({ state: "ready", candidate: { artifact: "fixture",
      configuration: "fixture", environment: "fixture", database: "fixture", schema: "fixture" }, loadedPackages: [], issues: [] }) });
  return { worker, trace, clocks, prepared, handle, fake, execution, retryPayments: provider.retryPayments };
}

const intentsFor = async (store: AccountMutationsStore, f: Declined) => (await store.owner.query(`SELECT i.id,o.id AS "order",c.id AS cycle
  FROM public.commerce_settlement_intents i JOIN public.commerce_orders o ON o.id=i.order_id
  JOIN public.subscription_cycles c ON c.id=o.subscription_cycle_id WHERE c.subscription_id=$1 ORDER BY c.scheduled_at,i.id`, [f.subscription])).rows;

async function portableRetrySubject(store: AccountMutationsStore, failureClass: "soft_retryable" | "soft_retry_delayed" | "indeterminate" | null = "soft_retryable",
  timing?: { at: string; hours: number }) {
  const f = await declined(store);
  await customer(store.runtime, f, "pause");
  await portableSubscription(store, f);
  await customer(store.runtime, f, "resume");
  const now = (await store.owner.query("SELECT next_cycle_at FROM public.subscriptions WHERE id=$1", [f.subscription])).rows[0].next_cycle_at.toISOString();
  const { worker, prepared, handle, fake } = portableWorker(store, f, now, false);
  const response = await worker.services.run();
  if (!response || !("renewals" in response)) throw new Error("Expected a scheduled worker run");
  expect(response.renewals).toEqual([expect.objectContaining({ status: "awaiting_provider" })]);
  expect(prepared).toHaveLength(1);
  fake.assertDrained();
  const { intent, id: paymentAttemptId } = prepared[0]!;
  const next = (await intentsFor(store, f)).find(row => row.id === intent)!;
  const { operation } = (await store.owner.query("SELECT renewal_operation_id AS operation FROM public.commerce_settlement_intents WHERE id=$1", [intent])).rows[0];
  const at = timing?.at ?? new Date(Date.parse(now) + 60_000).toISOString();
  const { paymentEventId } = await createPostgresPaymentWebhookControlPort(store.runtime, truth).ingestPaymentEvent({
    provider: channel, providerEventId: `verified-decline:${intent}`, providerPaymentId: handle, eventType: "payment.failed",
    paymentIntentId: intent, amountMinor: null, currency: "XXX", occurredAt: at, rawPayload: { synthetic: true },
  });
  const port = timing ? createPostgresProviderPaymentControlPort(store.runtime,
    { ...truth, retryCadence: { backoffHours: [timing.hours, 72, 168] } }) : control(store.runtime);
  expect(await port.applyPaymentResult({ idempotencyKey: `verified-decline:${intent}`, paymentIntentId: intent,
    paymentEventId, resultStatus: "failed", failureReason: "declined", failureClass, occurredAt: at,
  })).toMatchObject({ paymentAttemptId, status: "failed" });
  await call(store.owner, "subscription_retry_open_case", [operation, truth.dunningTemplateSlug, truth.recoveryUrlPath]);
  expect((await store.owner.query(`SELECT input FROM public.subscription_retry_receipts r JOIN public.subscription_retry_obligations o
    ON o.id=r.obligation_id WHERE o.renewal_operation_id=$1 AND r.kind='failure'`, [operation])).rows).toEqual([
    { input: expect.objectContaining({ paymentIntentId: intent, paymentAttemptId, evidenceKey: paymentEventId }) },
  ]);
  // The retry is due on the failed intent. Keep this subscription out of the independent due-renewal batch.
  await store.owner.query("UPDATE public.subscriptions SET next_cycle_at=$2 WHERE id=$1", [f.subscription, later(24 * 365)]);
  return { ...f, intent, order: String(next.order), cycle: String(next.cycle), operation: String(operation) };
}

async function portableRenewalOrRetry(store: AccountMutationsStore, f: Declined, retry: boolean) {
  const ids = await intentsFor(store, f);
  let now: string;
  if (retry) {
    const row = (await store.owner.query("SELECT next_retry_at FROM public.subscription_retry_obligations WHERE renewal_operation_id=$1", [f.operation])).rows[0];
    expect(row.next_retry_at).toBeInstanceOf(Date);
    now = new Date(row.next_retry_at.getTime() + 1000).toISOString();
  } else {
    await customer(store.runtime, f, "resume");
    expect(await intentsFor(store, f)).toEqual(ids);
    now = (await store.owner.query("SELECT next_cycle_at FROM public.subscriptions WHERE id=$1", [f.subscription])).rows[0].next_cycle_at.toISOString();
  }
  const before = await census(store.owner, f);
  const { worker, trace, clocks, prepared, handle, fake } = portableWorker(store, f, now, retry);
  const response = await worker.services.run();
  if (!response || !("renewals" in response)) throw new Error("Expected a scheduled worker run");
  expect(response[retry ? "retries" : "renewals"]).toEqual([expect.objectContaining({ status: "awaiting_provider" })]);
  expect(response[retry ? "renewals" : "retries"]).toEqual([]);
  expect(prepared).toHaveLength(1);
  expect(fake.calls.filter(entry => entry.call === "create")).toHaveLength(1);
  fake.assertDrained();
  const [dispatch] = prepared;
  const finals = trace.filter(({ sql }) => sql.includes("payment_provider_attempt_finalize("));
  expect(finals).toHaveLength(1);
  expect(finals[0]!.values?.slice(1, 3)).toEqual([dispatch!.intent, dispatch!.id]);
  expect(trace.some(({ sql }) => sql.includes("payment_provider_attempt_record("))).toBe(false);
  const current = await intentsFor(store, f);
  if (retry) {
    expect(dispatch!.intent).toBe(f.intent);
    expect(current).toEqual(ids);
  } else {
    expect(current).toHaveLength(ids.length + 1);
    expect(current.slice(0, ids.length)).toEqual(ids);
    expect(current.at(-1)).toMatchObject({ id: dispatch!.intent, order: expect.any(String), cycle: expect.any(String) });
    expect(current.at(-1)!.order).not.toBe(f.order);
    expect(current.at(-1)!.cycle).not.toBe(f.cycle);
    expect(await status(store.owner, f)).toMatchObject({ intent: "cancelled", cycle: "skipped", subscription: "active" });
  }
  const next = current.find(row => row.id === dispatch!.intent)!;
  const final = await census(store.owner, { ...f, intent: next.id, order: next.order, cycle: next.cycle });
  expect(final.attempts.rows).toEqual(expect.arrayContaining([expect.objectContaining({
    row: expect.objectContaining({ id: dispatch!.id, settlement_intent_id: next.id, provider_attempt_id: handle, status: "processing" }),
  })]));
  const values: Normalization = new Map([[dispatch!.id, "<prepared attempt>"]]);
  if (!retry) {
    const state = final.states.rows[0]!.row;
    for (const [name, id] of [["intent", next.id], ["order", next.order], ["cycle", next.cycle],
      ["payment", state.payment_id], ["operation", final.operation.rows[0]!.row.id]] as const) values.set(String(id), `<${name}>`);
    values.set(String(final.operation.rows[0]!.row.claim_token), "<claim token>");
  }
  registerGeneratedRows(before, final, values);
  const preimages = await receiptPreimages(store.runtime, final, trace, values);
  const original = retry ? null : await census(store.owner, f);
  const persistedClocks = compactCensusClocks(clocks, original ? [final, original] : [final]);
  return { response: mapExact(response, values), snapshot: normalizedCensus(final, values, persistedClocks, preimages),
    original: original && normalizedCensus(original, values, persistedClocks) };
}

const authority = "db/platform/migrations/20261219231833_retry_authority.sql";

it("keeps the existing retry promise and active subscription across attempt isolation", async () => {
  const isolation = manifest.forward.find(unit => unit.file.endsWith("_renewal_attempt_isolation.sql"))!.file;
  const seed = await installAccountMutationsBeforeForward(manifest, isolation, "bootstrap", "attempt-isolation");
  try {
    const at = (await seed.owner.query("SELECT now()-interval '1 hour' AS at")).rows[0].at.toISOString();
    const f = await portableRetrySubject(seed, "soft_retryable", { at, hours: 168 });
    const store = createPostgresRetryStore(seed.runtime);
    const before = (await store.read(f.operation))!;
    const due = new Date(Date.parse(at) + 168 * 3600000).toISOString();
    expect(new Date(before.nextRetryAt!).toISOString()).toBe(due);
    expect((await seed.runner.apply()).applied[0]).toBe(isolation);
    expect(await store.read(f.operation)).toEqual(before);
    expect((await seed.owner.query("SELECT status FROM public.subscriptions WHERE id=$1", [f.subscription])).rows)
      .toEqual([{ status: "active" }]);
    expect(await store.candidates(1, new Date(Date.parse(due) - 1).toISOString())).toEqual([]);
    expect(await store.candidates(1, due)).toMatchObject([{ operationId: f.operation }]);
  } finally { await seed.close(); }
}, timeout);

it("restores waiting promises shortened by a predecessor method callback before reserving stock", async () => {
  const seed = await installAccountMutationsBeforeForward(manifest, authority, "bootstrap", "waiting-retry");
  const store = createPostgresRetryStore(seed.runtime);
  try {
    // Use the predecessor callback's database clock. Its old timer would fail
    // the starter's 72-hour age check by the time the promise is due.
    const at = (await seed.owner.query("SELECT now()-interval '1 hour' AS at")).rows[0].at.toISOString();
    const f = await portableRetrySubject(seed, "soft_retryable", { at, hours: 168 });
    const row = (await store.read(f.operation))!;
    const due = new Date(Date.parse(at) + 168 * 3600000).toISOString();
    const early = new Date(Date.parse(due) - 1).toISOString();
    expect(new Date(row.nextRetryAt!).toISOString()).toBe(due);
    await seed.owner.query("UPDATE public.payment_method_refs SET updated_at=now() WHERE subscription_id=$1", [f.subscription]);
    const observe = () => call(seed.runtime, "subscription_try_schedule_recovery_retry", [row.caseId, paymentMethod(f), at, "method_ref_webhook"]);
    expect(await observe()).toMatchObject({ scheduled: true });
    const shortened = (await store.read(f.operation))!.nextRetryAt!;
    expect(Date.parse(shortened)).toBeLessThan(Date.parse(due) - 72 * 3600000);
    expect((await seed.runner.apply()).applied[0]).toBe(authority);
    expect(await observe()).toMatchObject({ scheduled: false });
    const state = async () => (await seed.owner.query(`SELECT o.next_retry_at AS live,c.next_retry_at AS notice,
      o.state,o.attempt_sequence,r.status AS stock FROM public.subscription_retry_obligations o
      JOIN public.subscription_dunning_cases c ON c.id=o.case_id
      JOIN public.fulfillment_inventory_reservations r USING(renewal_operation_id) WHERE o.renewal_operation_id=$1`, [f.operation])).rows[0];
    expect.soft(await state()).toMatchObject({ live: new Date(due), notice: new Date(due), stock: "released" });
    // Even an out-of-date timer must not authorize selection or a stale prepare.
    const restored = (await store.read(f.operation))!.nextRetryAt!;
    const timer = (value: string) => seed.owner.query("UPDATE public.subscription_retry_obligations SET next_retry_at=$2 WHERE renewal_operation_id=$1", [f.operation, value]);
    await timer(shortened);
    const jobs = async (now: string) => (await seed.runtime.query("SELECT renewal_operation_id FROM public.subscription_retry_job_candidates($1,1,'native')", [now])).rows;
    expect.soft(await jobs(early)).toEqual([]);
    expect.soft(await store.candidates(1, early)).toEqual([]);
    const run = portableWorker(seed, f, due, true);
    const request = run.execution(codec.decode((await call(seed.runtime, "subscription_retry_read", [f.operation])).cycle_snapshot),
      row.identityKey, row.requestFingerprint, row.orderId, row.settlementIntentId, row.retryAttempt);
    const prepare = (now: string) => store.prepare(f.operation, request.executionIdempotencyKey, {
      paymentIntentId: f.intent, orderRef: f.order, amountMinor: f.amount, currency: request.currency,
      idempotencyKey: request.executionIdempotencyKey, providerIdempotencyKey: request.externalIdempotencyKey,
      providerRequestFingerprint: request.requestFingerprint, paymentMethodRef: paymentMethod(f),
    }, now);
    await expect(prepare(early)).rejects.toThrow("subscription_retry_recovery_not_authorized");
    expect(await state()).toMatchObject({ state: "waiting", attempt_sequence: 0, stock: "released" });
    await timer(restored);
    expect(await jobs(due)).toEqual([{ renewal_operation_id: f.operation }]);
    expect(await store.candidates(1, due)).toMatchObject([{ operationId: f.operation }]);
    expect(await run.worker.services.run()).toMatchObject({ retries: [{ status: "awaiting_provider" }] });
    expect(await prepare(due)).toMatchObject({ execute: false, replayed: true });
    expect(await state()).toMatchObject({ state: "prepared", attempt_sequence: 1, stock: "committed" });
    expect(run.fake.calls.filter(entry => entry.call === "create")).toHaveLength(1);
    run.fake.assertDrained();
  } finally { await seed.close(); }
}, timeout);

// Reuse the prepared-winner installation. These independent sandbox obligations
// exercise the early-return path without a recorded method or recovery grant.
async function waitingControls(db: Pool) {
  async function subject(code = "soft_retryable", hours?: number[]) {
    const f = await sandboxRenewal(db);
    const original = await prepareOriginal(db, f);
    const args = [f.operation, randomUUID(), failure(0, AT, code), ...(hours ? [{ backoffHours: hours }] : [])];
    const row = await call(db, "subscription_retry_apply_failure", args);
    await call(db, "subscription_retry_open_case", [f.operation, "failed", "/recover"]);
    const prepare = (at: string) => call(db, "subscription_retry_prepare", [f.operation, randomUUID(), request({ ...f, original }), at]);
    const timer = (at: string | null) => db.query("UPDATE public.subscription_retry_obligations SET next_retry_at=$2 WHERE id=$1", [row.id, at]);
    return { id: String(row.id), prepare, timer };
  }
  const first = await subject(), second = await subject("soft_retryable", [24, 72, 168]), postponed = await subject();
  await postponed.timer(later(26));
  const held = await subject(), unset = await subject("soft_retryable", []);
  await held.timer(null);
  const controls = [first, second, postponed, held, unset].map(f => f.id);
  const snapshot = async () => (await db.query(`SELECT
    (SELECT jsonb_agg(to_jsonb(o) ORDER BY o.id)::text FROM public.subscription_retry_obligations o WHERE o.id=ANY($1)) AS retained,
    (SELECT jsonb_agg(x ORDER BY position)::text FROM jsonb_array_elements(public.subscription_retry_candidates(50,$2))
      WITH ORDINALITY AS rows(x,position) WHERE (x->>'id')::uuid=ANY($1)) AS candidates,
    (SELECT jsonb_agg(to_jsonb(q)-'ordinality' ORDER BY q.ordinality)::text FROM public.subscription_retry_job_candidates($2,50,'native')
      WITH ORDINALITY q WHERE q.id=ANY($1)) AS jobs`, [controls, later(26)])).rows[0];
  const before = await snapshot();
  const order = [...[first.id, second.id].sort(), postponed.id];
  for (const rows of [before.jobs, before.candidates]) expect(JSON.parse(rows).map((r: Row) => r.id)).toEqual(order);
  const delayed = await subject("soft_retry_delayed", [1]);
  const shortened = await subject();
  await shortened.timer(later(1));
  return async () => {
    expect(await snapshot()).toEqual(before);
    await expect(postponed.prepare(later(25))).rejects.toThrow("subscription_retry_not_due");
    await unset.timer(later(1));
    await expect(unset.prepare(later(25))).rejects.toThrow("subscription_retry_recovery_not_authorized");
    for (const f of [shortened, delayed]) {
      expect((await db.query("SELECT next_retry_at FROM public.subscription_retry_obligations WHERE id=$1", [f.id])).rows)
        .toEqual([{ next_retry_at: new Date(later(24)) }]);
      await f.timer(later(1));
      await expect(f.prepare(later(23))).rejects.toThrow("subscription_retry_recovery_not_authorized");
      expect(await f.prepare(later(24))).toMatchObject({ execute: true });
      expect(await call(db, "subscription_retry_decision", [f.id, later(24), "method-1"])).toEqual({ route: "reconcile", reconcileReason: "prepared" });
    }
  };
}

it("revalidates committed preparation winners across the retry authority upgrade", async () => {
  const seed = await installAccountMutationsBeforeForward(manifest, authority, "bootstrap", "prepared-retry");
  const store = createPostgresRetryStore(seed.runtime);
  try {
    const winners: {
      f: Awaited<ReturnType<typeof portableRetrySubject>>;
      failureClass: Parameters<typeof portableRetrySubject>[1];
      grant: "valid" | "revoked" | "wrong_dispatch" | null;
      worker: ReturnType<typeof portableWorker>;
      request: RenewalExecutionRequest;
      prepare: () => ReturnType<typeof store.prepare>;
    }[] = [];
    for (const [failureClass, grant] of [
      ["indeterminate", null], [null, null], ["soft_retry_delayed", null], ["soft_retryable", null],
      ["indeterminate", "valid"], ["indeterminate", "revoked"], ["soft_retryable", "wrong_dispatch"],
    ] as const) {
      const f = await portableRetrySubject(seed, failureClass);
      const row = (await store.read(f.operation))!;
      expect(row).toMatchObject({ failureClass, nextRetryAt: expect.any(String) });
      let now = new Date(Date.parse(row.nextRetryAt!) + 1000).toISOString();
      let method = paymentMethod(f);
      if (grant) {
        method = `replacement_${f.subscription}`;
        const replacement = await createPostgresPaymentMethodStore(seed.runtime).upsert({ key: randomUUID(), clientId: f.client,
          subscriptionId: f.subscription, provider: channel, methodKind: "card", customer: providerCustomer(f),
          reference: method, mandate: null, status: "active", active: true, expiresAt: null, consent: { recoveryCaseId: row.caseId }, payload: {} });
        const hash = randomUUID().replaceAll("-", "").repeat(2);
        await seed.owner.query("SELECT public.dunning_lifecycle_issue_recovery_token($1,$2,now()+interval '30 days')", [row.caseId, hash]);
        const token = (await seed.owner.query("SELECT id FROM public.commerce_checkout_recovery_tokens WHERE token_hash=$1", [hash])).rows[0].id;
        const auth = await store.authorizeRecovery(f.operation, token, method, replacement.id, now);
        expect(await store.scheduleRecovery(f.operation, randomUUID(), String(auth.id), now)).toMatchObject({ scheduled: true });
        now = new Date(Math.max(Date.parse(now), Date.parse((await store.read(f.operation))!.nextRetryAt!) + 1000)).toISOString();
      }
      const worker = portableWorker(seed, f, now, true, method);
      const request = worker.execution(codec.decode((await call(seed.runtime, "subscription_retry_read", [f.operation])).cycle_snapshot),
        row.identityKey, row.requestFingerprint, row.orderId, row.settlementIntentId, row.retryAttempt);
      if (failureClass === "soft_retry_delayed") {
        // A legacy method observation moved the mutable timer ahead of the promised date.
        await seed.owner.query("UPDATE public.subscription_retry_obligations SET next_retry_at=failed_at WHERE renewal_operation_id=$1", [f.operation]);
      }
      const prepare = () => store.prepare(f.operation, request.executionIdempotencyKey, {
        paymentIntentId: request.paymentIntentId, orderRef: f.order, amountMinor: f.amount, currency: request.currency,
        idempotencyKey: request.executionIdempotencyKey, providerIdempotencyKey: request.externalIdempotencyKey,
        providerRequestFingerprint: request.requestFingerprint, paymentMethodRef: method,
      }, failureClass === "soft_retry_delayed" ? row.occurredAt : now);
      expect(await prepare()).toMatchObject({ execute: true, replayed: false });
      winners.push({ f, failureClass, grant, worker, request, prepare });
    }
    const checkWaiting = await waitingControls(seed.owner);
    expect((await seed.runner.apply()).applied[0]).toBe(authority);
    await checkWaiting();
    for (const { f, failureClass, grant, worker, request, prepare } of winners) {
      expect(await prepare()).toMatchObject({ execute: false, replayed: true });
      if (grant === "revoked") await seed.owner.query(`UPDATE public.commerce_checkout_recovery_tokens SET revoked_at=now()
        WHERE id IN (SELECT token_id FROM public.payment_method_recovery_authorities WHERE subscription_id=$1)`, [f.subscription]);
      if (grant === "wrong_dispatch") await seed.owner.query(`UPDATE public.payment_method_recovery_authorities SET dispatch_key='another-request'
        WHERE subscription_id=$1 AND dispatch_key IS NOT NULL`, [f.subscription]);
      const allowed = grant === "valid" || (!grant && failureClass === "soft_retryable");
      const outcome = await worker.retryPayments.execute(request).catch((error: Error) => error.message);
      if (allowed) await expect(worker.retryPayments.execute(request)).rejects.toThrow("subscription_retry_recovery_not_authorized");
      expect.soft(worker.fake.calls.filter(entry => entry.call === "create"), `${failureClass} / ${grant}`).toHaveLength(allowed ? 1 : 0);
      expect.soft((await seed.owner.query("SELECT id FROM public.payment_provider_attempts WHERE settlement_intent_id=$1", [f.intent])).rows)
        .toHaveLength(allowed ? 2 : 1);
      if (allowed) expect(outcome).toMatchObject({ status: "pending" });
      else expect.soft(outcome).toBe("subscription_retry_recovery_not_authorized");
    }
  } finally { await seed.close(); }
}, timeout);

it("cannot dispatch a provider retry on a predecessor without the admission function", async () => {
  const seed = await installAccountMutationsBeforeForward(manifest, forward, "bootstrap", "portable-retry-admission");
  try {
    const fixture = await portableRetrySubject(seed);
    const { next_retry_at: due } = (await seed.owner.query(
      "SELECT next_retry_at FROM public.subscription_retry_obligations WHERE renewal_operation_id=$1", [fixture.operation])).rows[0];
    const { worker, prepared, fake } = portableWorker(seed, fixture, new Date(due.getTime() + 1000).toISOString(), true);
    expect(await worker.services.run()).toMatchObject({ retries: [{ status: "error" }] });
    expect((await seed.owner.query("SELECT to_regprocedure('public.subscription_retry_decision(uuid,timestamptz,text)') AS decision")).rows)
      .toEqual([{ decision: null }]);
    expect(prepared).toEqual([]);
    expect(fake.calls.filter(entry => entry.call === "create")).toEqual([]);
  } finally { await seed.close(); }
}, timeout);

it.each(["next renewal after resume", "same-intent dunning retry"] as const)("preserves the composed %s", async scenario => {
  const seed = await installAccountMutationsBeforeForward(manifest, forward, "bootstrap", "portable-renewal");
  try {
    // Each run owns a single obligation and its clock. A later run in a shared
    // store would also see the other scenario's pending provider operations.
    const isRetry = scenario === "same-intent dunning retry";
    const fixture = isRetry ? await portableRetrySubject(seed) : await declined(seed);
    if (!isRetry) {
      await customer(seed.runtime, fixture, "pause");
      await portableSubscription(seed, fixture);
    }
    const { predecessor, candidate, close } = await forkSeededStore(seed);
    try {
      await upgrade(candidate);
      if (isRetry) {
        // Both workers need the later retry admission function. Isolate the
        // recorder change by restoring its exact predecessor on the reference fork.
        const original = await routine(predecessor.owner);
        await upgrade(predecessor);
        await predecessor.migrator.query(sourceBodies().before.replace(/^CREATE /u, "CREATE OR REPLACE "));
        expect(await routine(predecessor.owner)).toEqual(original);
      }
      const before = await portableRenewalOrRetry(predecessor, fixture, isRetry);
      expect(await portableRenewalOrRetry(candidate, fixture, isRetry)).toEqual(before);
    } finally { await close(); }
  } finally { await seed.close(); }
}, timeout);
