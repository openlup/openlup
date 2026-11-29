import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseError, Pool } from "pg";
import { selectPlatformMigrationManifest } from "../../scripts/platform-migration-manifest.js";
import {
  closePostgres,
  postgresSetupTimeoutMs,
  runPostgresContainer,
  waitForPostgresTcpReady,
} from "../helpers/postgresContainer.js";
import { beforeEach, expect, it } from "vitest";
import { allPublicRows } from "./subscriptionStockWaitCases.js";
import {
  api,
  purchase,
  admin,
  at,
  payments,
  inventory,
  days,
  deps,
  executor,
  facts,
  fulfillment,
  later,
  now,
  retire,
  requireIsolatedRenewalContainer,
  rpc,
  stock,
  transaction,
  loginConnection,
  runtimeLogin,
  runtimeUrl,
  withOccupiedRenewalPrefix,
  expectFrozenGenerationShape,
  frozenGenerationSignature,
  frozenGenerationSql,
  generationForward,
} from "./subscriptionPublicRenewalFixture.js";
import type { NativeRenewalPurchaseFacts } from "@openlup/platform/subscriptions";
import type { RenewalReadback } from "@openlup/platform/subscriptions/contracts";
import {
  binding,
  resizeForRenewal,
  webhookProvider,
  signal,
  parcel,
  retryDriver,
  rawClaim,
  rawPrepare,
  renewalTemplateForward,
  dueClaimSignature,
  withTemplateUpgrade,
  upgradeTransaction,
  predecessorRetryTarget,
  upgradeRenewal,
  runPreForwardRenewal,
  closeWaitingRetry,
  frozenOperation,
  renewalAmounts,
  renewalUpgradeReport,
  prepareIncumbent,
  closeOrder,
  closeUnsent,
  reportRow,
  prepareWebhookRenewal,
  generationAcl,
} from "./subscriptionPublicRenewalCases.js";

requireIsolatedRenewalContainer();

beforeEach(async () => {
  await retire();
  await admin.query("SELECT public.subscription_delivery_alignment_set_mode('off')");
  await stock(1000);
});

const generationErrorKeys = ["length", "name", "message", "severity", "code", "detail", "hint", "position",
  "internalPosition", "internalQuery", "where", "schema", "table", "column", "dataType",
  "constraint", "file", "line", "routine"].sort();

const generationText = `${frozenGenerationSql}::text AS projection`;

const rawReadback = "SELECT public.subscription_read_renewal($1::text)::text AS result";


async function interruptProviderHandoff(owner: Pool, deliver: () => Promise<unknown>) {
  const definition = (await owner.query(`SELECT pg_get_functiondef(
    'public.payment_reconciliation_open_dunning_from_failed_result(text,uuid,text,text,timestamptz,text,uuid,text,text)'::regprocedure) AS body`)).rows[0].body;
  try {
    await owner.query(`CREATE OR REPLACE FUNCTION public.payment_reconciliation_open_dunning_from_failed_result(
      p_idempotency_key text,p_payment_intent_id uuid,p_provider_event_id text,p_failure_reason text,p_occurred_at timestamptz,
      p_failure_class text,p_failed_payment_attempt_id uuid,p_template text,p_recovery_path text)
      RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp
      AS $$ BEGIN RAISE EXCEPTION 'subscription_dunning_case_unattributed' USING ERRCODE='55000'; END; $$`);
    return await deliver();
  } finally { await owner.query(definition); }
}

async function prepareRetry(db: Pool, row: NonNullable<Awaited<ReturnType<ReturnType<typeof api.createPostgresRetryStore>["read"]>>>,
  paymentMethodRef: string, at: string) {
  const key = `${row.identityKey}:retry:${row.retryAttempt}`;
  const input = { paymentIntentId: row.settlementIntentId, orderRef: row.orderId, amountMinor: 200, currency: "XXX",
    idempotencyKey: key, providerIdempotencyKey: `${row.identityKey}:retry-provider:${row.retryAttempt}`,
    providerRequestFingerprint: row.requestFingerprint, paymentMethodRef };
  return { key, input, result: await api.createPostgresRetryStore(db).prepare(row.operationId, key, input, at) };
}

it("reports unpaid intents before provider attachment and takes one read-only cut across verified settlement", async () => {
  await withTemplateUpgrade(async target => {
    const { owner, db, applyForward } = target;
    const unsent = await prepareWebhookRenewal(target, "succeeded", "unbound");
    const beforeCut = await prepareWebhookRenewal(target), afterCut = await prepareWebhookRenewal(target);
    const fresh = await prepareIncumbent(await upgradeRenewal(target, { edited: false }));
    const future = await upgradeRenewal(target, { edited: false });
    const dormant = await upgradeRenewal(target), tagged = await dormant.claim();
    await owner.query(`UPDATE public.subscription_renewal_operations
      SET cycle_snapshot = cycle_snapshot || '{"contractVersion":"platform.subscription.renewal.v3"}'::jsonb WHERE id=$1`, [tagged.operationId]);
    const replay = () => db.query(rawPrepare, [afterCut.id, afterCut.op.claimToken, now]);
    const originalReplay = (await replay()).rows, originalWire = await frozenOperation(db, afterCut.id);
    await applyForward();
    expect((await replay()).rows).toEqual(originalReplay);
    const newOperation = await future.claim();
    await resizeForRenewal(future.f, upgradeTransaction(db));
    expect((await owner.query("SELECT renewal_operation_id FROM public.subscription_renewal_upgrade_cohort WHERE renewal_operation_id=ANY($1)",
      [[fresh.op.operationId, tagged.operationId, newOperation.operationId]])).rows).toEqual([]);
    const before = await allPublicRows(owner);
    const first = await renewalUpgradeReport(owner);
    expect(first.map(row => row.operation_id)).toEqual([unsent.id, beforeCut.id, afterCut.id].sort());
    expect(first).toContainEqual(reportRow(unsent.id, ["prepared_first_charge", "unpaid_intent"], {
      frozen_amount_minor: 200, currency: "XXX",
      payment_artifacts: [expect.objectContaining({ intent_id: unsent.prepared.settlementIntentId, intent_state: "created",
        provider_state: null, provider_attempt_id: null, retry_id: null })],
    }));
    expect(await allPublicRows(owner)).toEqual(before);
    const atCut = await renewalUpgradeReport(owner, { beforeCut: beforeCut.deliver, afterCut: afterCut.deliver });
    expect(atCut.map(row => row.operation_id)).toEqual([unsent.id, afterCut.id].sort());
    expect(await renewalUpgradeReport(owner)).toEqual([reportRow(unsent.id, ["unpaid_intent"])]);
    expect(await frozenOperation(db, afterCut.id)).toEqual(originalWire);
    expect(await renewalAmounts(db, afterCut.prepared.orderId)).toEqual([{ order: 200, intent: 200 }]);
    // Exact stored ownership stays visible through order/cycle lineage without the optional direct intent link.
    await owner.query("UPDATE public.commerce_settlement_intents SET renewal_operation_id=NULL,renewal_operation_fingerprint=NULL WHERE id=$1",
      [unsent.prepared.settlementIntentId]);
    expect(await renewalUpgradeReport(owner)).toEqual([reportRow(unsent.id, ["unpaid_intent"])]);
    await unsent.attachIntent();
    expect(await renewalUpgradeReport(owner)).toEqual([reportRow(unsent.id, ["provider_attempt", "record_attempt"])]);
    await owner.query("UPDATE public.commerce_settlement_intents SET renewal_operation_id=$2,renewal_operation_fingerprint=$3 WHERE id=$1",
      [unsent.prepared.settlementIntentId, unsent.id, unsent.op.operationFingerprint]);
    await closeUnsent(unsent, target);
    expect(await renewalUpgradeReport(owner)).toEqual([]);
  });
}, postgresSetupTimeoutMs);

async function reopenAbsentAttempt(owner: Pool, entry: Awaited<ReturnType<typeof prepareWebhookRenewal>>, paymentAttemptId: string) {
  // Fixture the age, then use PostgreSQL's current clock for the verified absence.
  await owner.query(`UPDATE public.payment_provider_attempts
    SET created_at=now()-interval '1 hour',updated_at=now()-interval '1 hour' WHERE id=$1`, [paymentAttemptId]);
  const { settlementIntentId, cycleId } = entry.prepared;
  await owner.query(`UPDATE public.payment_provider_states
    SET created_at=now()-interval '1 hour',updated_at=now()-interval '1 hour' WHERE id=$1`, [settlementIntentId]);
  const checkedAt = (await owner.query("SELECT now()::text AS t")).rows[0].t;
  await entry.rail.reconciliation.recordEvidence({ idempotencyKey: `probe:${paymentAttemptId}`, provider: entry.rail.provider,
    providerPaymentId: null, paymentIntentId: settlementIntentId, paymentAttemptId,
    localStatus: "created", providerStatus: "prepared_without_provider_ack", correctionStatus: "observed",
    checkedAt, payload: {} });
  expect(await entry.rail.reconciliation.reopenPreparedAttemptAfterAbsence({ idempotencyKey: `reopen:${paymentAttemptId}`,
    paymentAttemptId, expectedPaymentIntentId: settlementIntentId, expectedSubscriptionCycleId: cycleId,
    operatorRef: "operator.fixture", absenceCheckedAt: checkedAt, nextRetryAt: checkedAt,
    absenceEvidence: { providerAbsenceConfirmed: true },
  })).toEqual({ replayed: false });
}

it("reports local provider preparation through verified absence and fresh preparation", async () => {
  await withTemplateUpgrade(async target => {
    const { owner, db, applyForward } = target;
    const profile = (await db.query("SELECT provider FROM public.payment_provider_profile(NULL) WHERE renewal_absence ORDER BY provider LIMIT 1")).rows[0];
    const local = await prepareWebhookRenewal(target, "succeeded", "intent", String(profile.provider));
    await applyForward();
    const request = { attemptRef: local.preparation.idempotencyKey, intentRef: local.prepared.settlementIntentId,
      fingerprint: local.op.operationFingerprint, providerIdempotencyKey: local.preparation.providerIdempotencyKey,
      money: { amountMinor: 200, currency: "XXX" }, mode: "test" as const, purpose: "renewal-unattended" as const,
      orderRef: local.prepared.orderId, clientId: local.d.due.clientId, customerRef: local.d.due.payerAccountRef!,
      storedMethod: { reference: local.methodRef, mandate: { recurringModel: null } } };
    await expect(local.rail.execute(request)).rejects.toThrow("unexpected_provider_request");
    expect(local.execute.mock.calls.map(([input]) => input.money.amountMinor)).toEqual([200]);
    const saved = (await local.rail.readAttempt(local.prepared.settlementIntentId))!.paymentAttempt;
    expect(await renewalUpgradeReport(owner)).toEqual([reportRow(local.id, ["provider_attempt"], {
      payment_artifacts: [expect.objectContaining({ provider_attempt_id: saved.id,
        provider_attempt_state: "created", provider_has_remote_reference: false })],
    })]);
    await reopenAbsentAttempt(owner, local, saved.id);
    expect(await renewalUpgradeReport(owner)).toEqual([reportRow(local.id, ["provider_attempt", "record_attempt"], {
      payment_artifacts: [expect.objectContaining({ provider_attempt_id: saved.id, provider_attempt_state: "cancelled" })],
    })]);
    const next = await local.rail.control.prepareProviderAttempt({ ...local.preparation,
      idempotencyKey: `fresh:${local.id}`, providerIdempotencyKey: `fresh-provider:${local.id}` });
    expect(next).toMatchObject({ replayed: false });
    expect(next.paymentAttemptId).not.toBe(saved.id);
    await reopenAbsentAttempt(owner, local, next.paymentAttemptId);
    await closeUnsent(local, target);
    expect(await renewalUpgradeReport(owner)).toEqual([]);
  });
}, postgresSetupTimeoutMs);

it("reports independent recordAttempt for a refused renewal with no retry", async () => {
  await withTemplateUpgrade(async target => {
    const { owner, db, applyForward } = target;
    const entry = await prepareWebhookRenewal(target, "succeeded", "intent");
    await applyForward();
    await entry.d.input.settlement.recordTerminalOutcome({ operationId: entry.id, operationFingerprint: entry.op.operationFingerprint,
      outcome: "refused", eventKey: `locally-refused:${entry.id}`, reason: "verified_no_dispatch", occurredAt: later, externalRef: null });
    const unresolved = reportRow(entry.id, ["record_attempt"], {
      operation_state: "refused", payment_artifacts: [expect.objectContaining({ retry_id: null })],
    });
    expect(await renewalUpgradeReport(owner)).toEqual([unresolved]);
    const record = { idempotencyKey: `record:${entry.id}`, paymentIntentId: entry.prepared.settlementIntentId, provider: webhookProvider,
      providerAttemptId: null, providerSessionId: null, attemptStatus: "blocked_preflight" as const, nextActionKind: null,
      requestPayload: {}, responsePayload: { providerCall: false } };
    const result = await entry.rail.control.recordAttempt(record);
    expect(result).toMatchObject({ replayed: false });
    expect(await entry.rail.control.recordAttempt(record)).toEqual({ ...result, replayed: true });
    expect((await owner.query("SELECT count(*)::int AS n FROM public.outbox_events WHERE event_type='commerce.payment_attempt.requested' AND idempotency_key=$1",
      [record.idempotencyKey])).rows).toEqual([{ n: 1 }]);
    expect(await renewalUpgradeReport(owner)).toEqual([unresolved]);
    // The OMS owner closes the open provider state on an unpaid order.
    await closeOrder(target, entry.prepared.orderId);
    expect(await renewalUpgradeReport(owner)).toEqual([]);
  });
}, postgresSetupTimeoutMs);

it("reports an older provider attempt behind the active pointer until its verified closure", async () => {
  await withTemplateUpgrade(async target => {
    const { owner, db, applyForward } = target;
    const profile = (await db.query("SELECT provider FROM public.payment_provider_profile(NULL) WHERE renewal_absence ORDER BY provider LIMIT 1")).rows[0];
    const open = await prepareWebhookRenewal(target, "succeeded", "intent", String(profile.provider));
    const settled = await prepareWebhookRenewal(target, "succeeded", "intent");
    const older = await open.rail.control.prepareProviderAttempt(open.preparation);
    const olderSettled = await settled.rail.control.prepareProviderAttempt(settled.preparation);
    const record = (entry: typeof open, remote: string | null) => entry.rail.control.recordAttempt({
      idempotencyKey: `newer-attempt:${entry.id}`, paymentIntentId: entry.prepared.settlementIntentId,
      provider: entry.rail.provider, providerAttemptId: remote, providerSessionId: null,
      attemptStatus: remote ? "processing" : "blocked_preflight", nextActionKind: null,
      requestPayload: {}, responsePayload: { providerCall: remote !== null },
    });
    const newer = await record(open, null), remote = `pi_newer_${settled.id}`;
    const newerSettled = await record(settled, remote);
    await settled.d.input.settlement.acknowledgeExternalAttempt({ operationId: settled.id,
      operationFingerprint: settled.op.operationFingerprint, externalAttemptRef: remote, acknowledgedAt: now });
    await settled.deliver({ providerPaymentRef: remote });
    await applyForward();
    const expected = [
      { entry: open, prior: older.paymentAttemptId, active: newer.id, paid: false },
      { entry: settled, prior: olderSettled.paymentAttemptId, active: newerSettled.id, paid: true },
    ].sort((a, b) => a.entry.id.localeCompare(b.entry.id));
    expect(await renewalUpgradeReport(owner)).toEqual(expected.map(({ entry, prior, active, paid }) =>
      reportRow(entry.id, ["provider_attempt"], {
        ...(paid ? { operation_state: "succeeded", reasons: ["provider_attempt"] } : {}),
        payment_artifacts: [expect.objectContaining({ provider_attempt_id: active,
          unresolved_provider_attempts: [{ id: prior, status: "created", has_remote_reference: false }],
        })],
      })));

    // The installed absence owner works on the active attempt. Stage that
    // pointer in this disposable fixture and use the real verified-absence writer.
    await owner.query("UPDATE public.payment_provider_states SET active_attempt_id=$2 WHERE id=$1",
      [open.prepared.settlementIntentId, older.paymentAttemptId]);
    await reopenAbsentAttempt(owner, open, older.paymentAttemptId);
    await closeUnsent(open, target);
    expect(await renewalUpgradeReport(owner)).toEqual([reportRow(settled.id, ["provider_attempt"])]);
    // The earlier case proves the installed closure. Model the same terminal
    // attempt fact on the already-paid graph to verify report selection there.
    await owner.query("UPDATE public.payment_provider_attempts SET status='cancelled' WHERE id=$1", [olderSettled.paymentAttemptId]);
    expect(await renewalUpgradeReport(owner)).toEqual([]);
  });
}, postgresSetupTimeoutMs);

it("keeps the open provider state listed after actual native lifecycle cancellation", async () => {
  await withTemplateUpgrade(async target => {
    const { owner, db, applyForward } = target;
    const entry = await prepareWebhookRenewal(target, "failed");
    await applyForward();
    await entry.deliver();
    const store = api.createPostgresSubscriptionCommandStore({ withTransaction: upgradeTransaction(db) });
    expect(await store.apply({ actorId: randomUUID(), clientId: entry.f.clientId, subscriptionId: entry.f.subscriptionId,
      idempotencyKey: `cancel-native:${entry.id}`, action: "cancel", payload: {}, now: later }))
      .toMatchObject({ status: "applied", subscriptionStatus: "cancelled" });
    const unresolved = () => renewalUpgradeReport(owner);
    const expected = expect.objectContaining({ operation_id: entry.id, reasons: ["provider_state_open_after_cancellation"],
      operation_state: "refused", payment_artifacts: [expect.objectContaining({
        order_state: "cancelled", intent_state: "cancelled", cycle_state: "cancelled",
      })],
    });
    expect(await unresolved()).toEqual([expected]);
    await expect(entry.rail.control.prepareProviderAttempt({ ...entry.preparation,
      idempotencyKey: `prepare-cancelled:${entry.id}`, providerIdempotencyKey: `provider-cancelled:${entry.id}`,
    })).rejects.toMatchObject({ code: "22023", message: "payment_control_provider_attempt_prepare_intent_not_retryable" });
    const mounted = binding({ ...entry.d, input: { ...entry.d.input, paymentRails: entry.paymentRails } },
      () => later, upgradeTransaction(db), db);
    expect(await mounted.services.run()).toMatchObject({ renewals: [], retries: [] });
    expect(entry.execute).not.toHaveBeenCalled();
    expect(await unresolved()).toEqual([expected]);
    const record = { idempotencyKey: `record-cancelled:${entry.id}`, paymentIntentId: entry.prepared.settlementIntentId,
      provider: webhookProvider, providerAttemptId: null, providerSessionId: null, attemptStatus: "blocked_preflight" as const,
      nextActionKind: null, requestPayload: {}, responsePayload: { providerCall: false } };
    const saved = await entry.rail.control.recordAttempt(record);
    expect(saved).toMatchObject({ replayed: false });
    expect(await entry.rail.control.recordAttempt(record)).toEqual({ ...saved, replayed: true });
    await closeOrder(target, entry.prepared.orderId);
    expect(await unresolved()).toEqual([expected]);
    // Stage the terminal provider fact in this disposable fixture.
    const closed = await owner.query(`UPDATE public.payment_provider_states
      SET status='cancelled', payment_status='cancelled' WHERE id=$1 RETURNING id`, [entry.prepared.settlementIntentId]);
    expect(closed.rows).toEqual([{ id: entry.prepared.settlementIntentId }]);
    expect(await unresolved()).toEqual([]);
  });
}, postgresSetupTimeoutMs);

it("reports simulator begin and synthetic ACK before dispatch and through unobserved ACK", async () => {
  await withTemplateUpgrade(async target => {
    const { owner, db, applyForward } = target;
    const sandbox = payments.createPostgresSandboxPaymentSimulator(db,
      { dunningTemplateSlug: "failed", recoveryUrlPath: "/recover", recoveryTemplateSlug: "recovered" });
    const simulator = await prepareIncumbent(await upgradeRenewal(target));
    const synthetic = await prepareIncumbent(await upgradeRenewal(target, { scenario: "ambiguous" }));
    const request = synthetic.d.input.policy.executionInput(synthetic.d.due, synthetic.op, synthetic.prepared);
    await applyForward();
    const rows = await renewalUpgradeReport(owner);
    expect(rows.map(row => row.operation_id)).toEqual([simulator.op.operationId, synthetic.op.operationId].sort());
    expect(rows).toEqual(expect.arrayContaining([
      reportRow(simulator.op.operationId, ["sandbox_attempt"]),
      reportRow(synthetic.op.operationId, ["sandbox_ack"]),
    ]));
    const simulatorInput = { settlementIntentId: simulator.prepared.settlementIntentId, idempotencyKey: `sandbox:${simulator.op.operationId}`,
      requestFingerprint: simulator.op.operationFingerprint, at: now };
    const attempt = await sandbox.beginAttempt(simulatorInput);
    expect(await sandbox.beginAttempt(simulatorInput)).toMatchObject({ id: attempt.id, replayed: true });
    await sandbox.recordObservation({ attemptId: attempt.id, idempotencyKey: `expiry:${attempt.id}`, outcome: "expired", occurredAt: later });
    const next = await sandbox.beginAttempt({ ...simulatorInput, idempotencyKey: `sandbox-next:${simulator.op.operationId}`, at: later });
    expect(next.id).not.toBe(attempt.id);
    expect(await renewalUpgradeReport(owner)).toContainEqual(reportRow(simulator.op.operationId, ["sandbox_attempt"], {
      payment_artifacts: [expect.objectContaining({ simulator_attempt_id: next.id, simulator_attempt_state: "dispatched" })],
    }));
    await sandbox.recordObservation({ attemptId: next.id, idempotencyKey: `refusal:${next.id}`, outcome: "refused", occurredAt: later });
    await closeUnsent(simulator, target);
    const acknowledged = await synthetic.d.rail.execute(request);
    expect(acknowledged.externalAttemptRef).toBeTruthy();
    expect(await synthetic.d.rail.execute(request)).toEqual(acknowledged);
    expect(await renewalUpgradeReport(owner)).toEqual([reportRow(synthetic.op.operationId, ["sandbox_ack"], {
      payment_artifacts: [expect.objectContaining({ simulator_attempt_id: null })],
    })]);
    await synthetic.d.rail.observe({ operationId: synthetic.op.operationId, fingerprint: synthetic.op.operationFingerprint,
      externalAttemptRef: acknowledged.externalAttemptRef!, outcome: "succeeded", occurredAt: later });
    await synthetic.d.input.settlement.recordTerminalOutcome({ operationId: synthetic.op.operationId,
      operationFingerprint: synthetic.op.operationFingerprint, outcome: "succeeded", occurredAt: later,
      eventKey: `upgrade-settle:${synthetic.op.operationId}`, externalRef: acknowledged.externalAttemptRef });
    expect(await renewalUpgradeReport(owner)).toEqual([]);
  });
}, postgresSetupTimeoutMs);




async function retryOutcome(entry: Awaited<ReturnType<typeof prepareWebhookRenewal>>, db: Pool, remote: boolean) {
  const waiting = (await api.createPostgresRetryStore(db).read(entry.id))!;
  const at = waiting.nextRetryAt!;
  const { input, result } = await prepareRetry(db, waiting, entry.methodRef, at);
  expect(result).toMatchObject({ execute: true, replayed: false, attemptSequence: 1 });
  const request = { ...entry.preparation, ...input };
  const { paymentAttemptId } = await entry.rail.control.prepareProviderAttempt(request);
  const providerPaymentId = `pi_${paymentAttemptId}`;
  const finalize = () => entry.rail.control.finalizeProviderAttempt({
    ...request, idempotencyKey: `finalize:${paymentAttemptId}`, paymentAttemptId,
    providerAttemptId: providerPaymentId, providerSessionId: null,
    attemptStatus: "processing", nextActionKind: null, responsePayload: {},
  });
  if (remote) await finalize();
  return {
    paymentAttemptId, at, finalize, async applyFailure() {
      const attempt = (await entry.rail.readAttempt(waiting.settlementIntentId, paymentAttemptId))!;
      return entry.rail.reconciliation.applyTerminalResult({
        idempotencyKey: `observed:${paymentAttemptId}`, expectedOrderId: waiting.orderId,
        expectedPaymentIntentId: waiting.settlementIntentId, expectedPaymentAttemptId: paymentAttemptId,
        expectedPaymentId: attempt.paymentAttempt.paymentId, provider: webhookProvider, providerPaymentId,
        localStatus: "processing", providerStatus: "failed", resultStatus: "failed", occurredAt: at, checkedAt: at,
        failureReason: "declined", failureClassification: { failureClass: "soft_retryable", decidedBy: "fixture" }, payload: {},
      });
    },
    deliverCapture: () => entry.deliver({ providerPaymentRef: providerPaymentId, providerEventId: `capture:${paymentAttemptId}`,
      providerOccurredAt: at, outcome: "succeeded" }),
  };
}

it("reports receipt-only and both provider-prepared retries by the exact current request", async () => {
  await withTemplateUpgrade(async target => {
    const { owner, db, applyForward } = target;
    const receipt = await prepareWebhookRenewal(target, "failed");
    const local = await prepareWebhookRenewal(target, "failed");
    const remote = await prepareWebhookRenewal(target, "failed");
    for (const entry of [receipt, local, remote]) await entry.deliver();
    const store = api.createPostgresRetryStore(db);
    const waiting = (await store.read(receipt.id))!;
    const prepared = await prepareRetry(db, waiting, receipt.methodRef, waiting.nextRetryAt!);
    expect(await store.prepare(receipt.id, prepared.key, prepared.input, waiting.nextRetryAt!))
      .toMatchObject({ execute: false, replayed: true, attemptSequence: 1 });
    const savedLocal = await retryOutcome(local, db, false), savedRemote = await retryOutcome(remote, db, true);
    // An older active pointer and prior remote reference cannot identify the current request.
    await owner.query("UPDATE public.payment_provider_states SET active_attempt_id=$2 WHERE id=$1",
      [local.prepared.settlementIntentId, local.paymentAttemptId]);
    await applyForward();
    const rows = await renewalUpgradeReport(owner);
    expect(rows.map(row => row.operation_id)).toEqual([receipt.id, local.id, remote.id].sort());
    for (const [entry, exact, hasRemote] of [[receipt, null, false], [local, savedLocal.paymentAttemptId, false],
      [remote, savedRemote.paymentAttemptId, true]] as const) {
      expect(rows).toContainEqual(reportRow(entry.id, ["retry"], { payment_artifacts: [expect.objectContaining({
        retry_state: "prepared", retry_attempt: 1, attempt_sequence: 1, prepare_receipt_id: expect.any(String),
        retry_attempt_id: exact, retry_has_remote_reference: hasRemote,
      })] }));
    }
    await closeOrder(target, receipt.prepared.orderId);
    await owner.query("UPDATE public.payment_provider_states SET active_attempt_id=$2 WHERE id=$1",
      [local.prepared.settlementIntentId, savedLocal.paymentAttemptId]);
    await savedLocal.finalize();
    expect(await savedLocal.applyFailure()).toMatchObject({ correctionStatus: "corrected" });
    await closeOrder(target, local.prepared.orderId);
    await savedRemote.deliverCapture();
    expect(await store.read(remote.id)).toMatchObject({ state: "recovered" });
    expect(await renewalUpgradeReport(owner)).toEqual([]);
  });
}, postgresSetupTimeoutMs);

it("reports waiting, quarantined, unscheduled, and recovery-authorized retries without dispatching them", async () => {
  await withTemplateUpgrade(async target => {
    const { owner, db, applyForward } = target;
    const exhausted = await upgradeRenewal(target, { scenario: "declined" });
    const exhaustedId = (await runPreForwardRenewal(exhausted)).operationId;
    const store = api.createPostgresRetryStore(db);
    for (let n = 0; n < 3; n++) {
      const retryAt = (await store.read(exhaustedId))!.nextRetryAt!;
      expect(await retryDriver(exhausted.d, "declined", retryAt, undefined, predecessorRetryTarget(db)).driver.run(retryAt, 1))
        .toEqual([{ operationId: exhaustedId, status: "refused" }]);
    }
    const future = await upgradeRenewal(target, { scenario: "declined" }), quarantined = await upgradeRenewal(target, { scenario: "declined" });
    const futureId = (await runPreForwardRenewal(future)).operationId, quarantinedId = (await runPreForwardRenewal(quarantined)).operationId;
    const until = days(later, 20);
    await owner.query("UPDATE public.subscription_retry_obligations SET renewal_quarantined_until=$2 WHERE renewal_operation_id=$1", [quarantinedId, until]);
    await applyForward();
    let rows = await renewalUpgradeReport(owner);
    expect(rows.map(row => row.operation_id)).toEqual([exhaustedId, futureId, quarantinedId].sort());
    expect(rows).toEqual(expect.arrayContaining([
      reportRow(exhaustedId, ["retry"], { payment_artifacts: [expect.objectContaining({ retry_state: "waiting", retry_attempt: 4, next_retry_at: null })] }),
      reportRow(futureId, ["retry"], { payment_artifacts: [expect.objectContaining({ retry_state: "waiting", next_retry_at: expect.any(String), renewal_quarantined_until: null })] }),
      reportRow(quarantinedId, ["retry"], { payment_artifacts: [expect.objectContaining({ retry_state: "waiting", renewal_quarantined_until: expect.any(String) })] }),
    ]));
    const saved = (await store.read(exhaustedId))!;
    const liveNow = (await owner.query("SELECT now() AS now")).rows[0].now.toISOString();
    const tokenHash = randomUUID().replaceAll("-", "").repeat(2);
    await rpc("dunning_lifecycle_issue_recovery_token", [saved.caseId, tokenHash, days(liveNow, 2)], db);
    const token = (await db.query("SELECT id FROM public.commerce_checkout_recovery_tokens WHERE token_hash=$1", [tokenHash])).rows[0].id;
    const auth = await store.authorizeRecovery(exhaustedId, token, facts.methodRef, "fresh-sandbox-evidence", liveNow);
    await store.scheduleRecovery(exhaustedId, `schedule:${exhaustedId}`, String(auth.id), liveNow);
    rows = await renewalUpgradeReport(owner);
    expect(rows).toContainEqual(reportRow(exhaustedId, ["retry"], { payment_artifacts: [
      expect.objectContaining({ retry_state: "waiting", retry_attempt: 4, next_retry_at: expect.any(String) }),
    ] }));
    for (const [entry, id] of [[exhausted, exhaustedId], [future, futureId], [quarantined, quarantinedId]] as const) {
      await closeWaitingRetry(db, entry, id, until);
    }
    expect(await renewalUpgradeReport(owner)).toEqual([]);
  });
}, postgresSetupTimeoutMs);

it.each(["missing", "behind", "conflict"] as const)("reports a provider failure handoff with a %s case", async shape => {
  await withTemplateUpgrade(async target => {
    const { owner, db, applyForward } = target;
    const entry = await prepareWebhookRenewal(target, "failed");
    await applyForward();
    expect(await renewalUpgradeReport(owner)).toEqual([reportRow(entry.id, ["provider_attempt"], { payment_artifacts: [
      expect.objectContaining({ provider_has_remote_reference: true }),
    ] })]);
    if (shape === "missing") {
      await interruptProviderHandoff(owner, entry.deliver);
    } else {
      await entry.deliver();
      const retry = await retryOutcome(entry, db, true);
      expect(await interruptProviderHandoff(owner, () => retry.applyFailure()))
        .toMatchObject({ correctionStatus: "corrected", subscriptionWebhookDunning: { opened: false } });
      if (shape === "conflict") {
        // Advance the existing case through the native failure owner. Its original provider attribution remains.
        await rpc("subscription_retry_open_case", [entry.id, "failed", "/recover"], db);
        await expect(rpc("payment_reconciliation_open_dunning_from_failed_result", [
          `handoff-conflict:${entry.id}`, entry.prepared.settlementIntentId, null, "declined", retry.at, "soft_retryable",
          retry.paymentAttemptId, "failed", "/recover",
        ], db)).rejects.toMatchObject({ code: "55000", message: "subscription_dunning_failed_attempt_ambiguous" });
      }
    }
    const handoff = { missing: "case_missing", behind: "case_behind", conflict: "case_attribution_conflict" }[shape];
    expect(await renewalUpgradeReport(owner)).toEqual([reportRow(entry.id, ["retry", "failure_handoff"], {
      operation_state: "refused", payment_artifacts: [expect.objectContaining({
        failure_receipt_id: expect.any(String), failure_handoff: handoff,
      })],
    })]);
    if (shape !== "conflict") {
      await entry.recoverDunning();
      expect(await renewalUpgradeReport(owner)).toEqual([reportRow(entry.id, ["retry"])]);
    }
    await closeOrder(target, entry.prepared.orderId);
    await closeWaitingRetry(db, entry, entry.id, later);
    expect(await renewalUpgradeReport(owner)).toEqual([]);
  });
}, postgresSetupTimeoutMs);

it("reports a committed driver failure while separate case propagation is interrupted", async () => {
  await withTemplateUpgrade(async target => {
    const { owner, db, applyForward } = target;
    const entry = await upgradeRenewal(target, { scenario: "declined" });
    const root = await runPreForwardRenewal(entry), store = api.createPostgresRetryStore(db);
    const wait = (await store.read(root.operationId))!, retryAt = wait.nextRetryAt!;
    const retry = retryDriver(entry.d, "ambiguous", retryAt, undefined, predecessorRetryTarget(db));
    expect(await retry.driver.run(retryAt, 1)).toEqual([{ operationId: root.operationId, status: "awaiting_provider" }]);
    const sandbox = payments.createPostgresSandboxPaymentSimulator(db,
      { dunningTemplateSlug: "failed", recoveryUrlPath: "/recover", recoveryTemplateSlug: "recovered" });
    const attempt = (await sandbox.readAttempt({ settlementIntentId: wait.settlementIntentId }))!;
    const observation = await sandbox.recordObservation({ attemptId: attempt.id, idempotencyKey: `failed:${attempt.id}`,
      outcome: "refused", occurredAt: retryAt });
    const failure = { attemptSequence: 1, logicalCycleNumber: wait.logicalCycleNumber, occurredAt: retryAt,
      failureClass: "temporary", reason: "declined", externalRef: attempt.id,
      evidenceKey: `sandbox:${observation.id}`, firstRecordedAt: retryAt };
    const failureKey = `failure:${observation.id}`;
    // A previously committed driver receipt can survive an interrupted case handoff.
    expect(await store.applyFailure(root.operationId, failureKey, failure))
      .toMatchObject({ state: "waiting", retryAttempt: 2 });
    const interrupted = api.createNativeRetryDriver({ ...retry.options, withTransaction: work => transaction(async tx => work({
      query(sql, values) {
        if (sql.includes("subscription_retry_open_case")) throw new Error("case_propagation_interrupted");
        return tx.query(sql, values);
      },
    }), db) });
    await expect(interrupted.propagateFailure(root.operationId, failureKey, failure)).rejects.toThrow("case_propagation_interrupted");
    expect(await store.read(root.operationId)).toMatchObject({ state: "waiting", retryAttempt: 2 });
    await applyForward();
    expect(await renewalUpgradeReport(owner)).toEqual([reportRow(root.operationId, ["failure_handoff", "retry"], {
      payment_artifacts: [expect.objectContaining({ failure_handoff: "case_behind", case_rung: 1, retry_attempt: 2 })],
    })]);
    await rpc("subscription_retry_open_case", [root.operationId, "failed", "/recover"], db);
    expect(await renewalUpgradeReport(owner)).toEqual([reportRow(root.operationId, ["retry"])]);
    await closeWaitingRetry(db, entry, root.operationId, retryAt);
    expect(await renewalUpgradeReport(owner)).toEqual([]);
  });
}, postgresSetupTimeoutMs);

it.each([true, false])("requires draining in-flight renewal dispatch before the forward (drain first: %s)", async drainFirst => {
  await withTemplateUpgrade(async target => {
    const { owner, db, applyForward } = target, transact = upgradeTransaction(db);
    const first = await upgradeRenewal(target, { scenario: "declined" });
    const separate = await upgradeRenewal(target, { scenario: "declined", claimAt: days(now, 2) });
    const firstId = (await runPreForwardRenewal(first)).operationId;
    const separateId = (await runPreForwardRenewal(separate, days(now, 2))).operationId;
    const store = api.createPostgresRetryStore(db);
    const firstAt = (await store.read(firstId))!.nextRetryAt!, separateAt = (await store.read(separateId))!.nextRetryAt!;
    const retry = retryDriver(first.d, "ambiguous", firstAt, undefined, predecessorRetryTarget(db));
    const atDispatch = signal(), release = signal();
    const charges: number[] = [];
    let forwardStarted = false;
    const pending = binding(first.d, () => firstAt, transact, db, { ...retry.options, payments: { ...retry.options.payments,
      async execute(input) {
        atDispatch.resolve();
        await release.promise;
        if (forwardStarted) charges.push(input.amountMinor);
        return retry.execute(input);
      },
    } }).services.run();
    try {
      await Promise.race([atDispatch.promise, pending.then(() => { throw new Error("retry_finished_before_dispatch_barrier"); })]);
      if (drainFirst) {
        release.resolve();
        expect(await pending).toMatchObject({ retries: [{ operationId: firstId, status: "awaiting_provider" }] });
      }
      forwardStarted = true;
      expect((await applyForward()).applied).toEqual([expect.stringMatching(renewalTemplateForward)]);
      if (!drainFirst) {
        release.resolve();
        await pending;
        expect(charges).toEqual([200]);
        return;
      }
      expect((await renewalUpgradeReport(owner)).map(row => row.operation_id)).toEqual([firstId, separateId].sort());
      const reconcile = retryDriver(first.d, "succeeded", firstAt, undefined, predecessorRetryTarget(db));
      expect(await reconcile.driver.run(firstAt, 1)).toEqual([{ operationId: firstId, status: "succeeded" }]);
      expect(reconcile.execute).not.toHaveBeenCalled();
      await closeWaitingRetry(db, separate, separateId, separateAt);
      expect(await renewalUpgradeReport(owner)).toEqual([]);
      const resumed = retryDriver(first.d, "ambiguous", separateAt, undefined, predecessorRetryTarget(db));
      expect(await binding(first.d, () => separateAt, transact, db, resumed.options).services.run()).toMatchObject({ retries: [], renewals: [] });
      expect(resumed.execute).not.toHaveBeenCalled();
      expect(charges).toEqual([]);
    } finally {
      release.resolve();
      await pending;
    }
  });
}, postgresSetupTimeoutMs);

it.each(["v1", "v2"] as const)("reads the original frozen generation for %s through takeover and late delivery", async revision => {
  const paidAt = at.replace(/\.\d{3}Z$/, ".123456Z"), f = await purchase(true, true, paidAt);
  const purchaseFacts: NativeRenewalPurchaseFacts = revision === "v2"
    ? { ...facts, renewalTerms: { version: "native.renewal-terms.v1" } } : facts;
  const activated = await api.activateNativePurchaseWithRenewal(executor, { ...f, facts: purchaseFacts });
  const d = await deps(String(activated.activation.subscriptionId), "succeeded");
  await admin.query("SELECT public.subscription_delivery_alignment_set_mode('auto_align')");
  const shipmentId = await parcel(f.orderId);
  const aligned = api.withNativeDeliveryAlignmentRenewalAdmission(d.input.store, executor);
  expect(await aligned.admitDeliveryAlignment({ ...d.due, occurredAt: now })).toMatchObject({ allowed: false, state: "protected" });
  const snapshot = await d.input.store.buildCycleSnapshots(d.due);
  const claim = await d.input.store.claimDue({ snapshot, workerId: "original", now });
  expect(claim.acquired).toBe(true);
  // Distinguish the persisted root counter from both counters in the frozen wire.
  const storedCycle = (await admin.query<{ cycle_number: number }>(`UPDATE public.subscription_renewal_operations
    SET cycle_number=17 WHERE id=$1 RETURNING cycle_number`, [claim.operationId])).rows[0]!.cycle_number;
  expect(storedCycle).toBe(17);
  const pair = [claim.operationId, claim.operationId], absent = randomUUID();
  const inherited = new Pool({ connectionString: loginConnection(runtimeUrl, runtimeLogin()) });
  try {
    expect((await inherited.query("SELECT current_user,session_user")).rows).toEqual([
      { current_user: runtimeLogin(), session_user: runtimeLogin() },
    ]);
    const initial = (await inherited.query(generationText, pair)).rows[0].projection;
    const legacy = JSON.parse((await inherited.query(rawReadback, [claim.identityKey])).rows[0].result);
    expect(legacy).toMatchObject({ cycleNumber: storedCycle, cycleSnapshot: { frozenRevision: `native.purchase-renewal.${revision}`,
      cycle: { nativeRenewalCounter: 1, logicalCycleNumber: 2 } } });
    const projection = JSON.parse(initial);
    expect(projection).toMatchObject({ operationId: claim.operationId, commercialGenerationId: claim.operationId,
      scheduledAt: d.due.scheduledAt, cycleNumber: String(storedCycle), operationFingerprint: claim.operationFingerprint,
      logicalCycle: { activationCycleId: legacy.cycleSnapshot.cycle.activationCycleId, evidenceRef: legacy.cycleSnapshot.cycle.evidenceRef },
      discountTerms: null, shippingTerms: null, linePricing: [] });
    expect(projection.scheduledAt).toMatch(/\.123456Z$/);
    expect(expectFrozenGenerationShape(projection)).toEqual(["lines[].unitAmountMinor"]);
    const noWrites = await allPublicRows(admin);
    for (const [ids, code, message, hint] of [
      [[null, absent], "22023", "subscription_renewal_generation_invalid_input", "Recover both coordinates from the operation owner and recheck the lookup."],
      [[absent, null], "22023", "subscription_renewal_generation_invalid_input", "Recover both coordinates from the operation owner and recheck the lookup."],
      [[absent, claim.operationId], "22023", "subscription_renewal_generation_mismatch", "Recover the original operation and generation binding through its owner and recheck it."],
      [[absent, absent], "22023", "commerce_renewal_operation_not_found", "Verify the selected installation and recover the stored operation through its owner. Recheck the original pair."],
      [["malformed", absent], "22P02", 'invalid input syntax for type uuid: "malformed"', undefined],
    ] as const) {
      const error: unknown = await inherited.query(generationText, [...ids]).catch((cause: unknown) => cause);
      expect(error).toBeInstanceOf(DatabaseError);
      expect(Object.getPrototypeOf(error)).toBe(DatabaseError.prototype);
      expect(Reflect.ownKeys(error as object).filter(key => key !== "stack").sort()).toStrictEqual(generationErrorKeys);
      expect(error).toMatchObject({ code, message, hint, constraint: undefined });
      expect(await allPublicRows(admin)).toEqual(noWrites);
    }
    const peer = await admin.connect();
    try {
      await peer.query("BEGIN");
      await peer.query("SELECT id FROM public.subscription_renewal_operations WHERE id=$1 FOR UPDATE", [claim.operationId]);
      const underLock = await transaction(async db => {
        await db.query("SET TRANSACTION READ ONLY");
        await db.query("SET LOCAL lock_timeout='750ms'");
        await db.query("SET LOCAL TIME ZONE 'Etc/GMT-9'");
        return (await db.query(generationText, [claim.operationId.toUpperCase(), claim.operationId])).rows[0].projection;
      }, inherited);
      expect(underLock).toBe(initial);
    } finally { await peer.query("ROLLBACK"); peer.release(); }
    expect(await allPublicRows(admin)).toEqual(noWrites);

    const takeover = await d.input.store.claimDue({ snapshot, workerId: "takeover", now: later });
    expect(takeover).toMatchObject({ operationId: claim.operationId, claimGeneration: 2, acquired: true });
    expect(takeover.claimToken).not.toBe(claim.claimToken);
    const afterTakeover = (await inherited.query(generationText, pair)).rows[0].projection;
    expect(JSON.parse(afterTakeover).cycleNumber).toBe(String(storedCycle));
    expect(afterTakeover).toBe(initial);
    const deliveredAt = days(d.due.scheduledAt, 7);
    const arrival = fulfillment.createPostgresDeliveryAlignmentPort(executor);
    expect(await arrival.recordArrival({ requestKey: `delivery:${shipmentId}`, parcelRef: shipmentId, deliveredAt,
      evidenceRef: `evidence:${shipmentId}` })).toMatchObject({ disposition: "aligned", nextCycleAt: days(deliveredAt, 28) });
    const moved = await allPublicRows(admin);
    expect((await inherited.query(generationText, pair)).rows[0].projection).toBe(initial);
    expect(JSON.parse((await inherited.query(rawReadback, [claim.identityKey])).rows[0].result))
      .toMatchObject({ operationId: claim.operationId, identityKey: claim.identityKey, claimGeneration: 2, cycleSnapshot: { scheduledAt: d.due.scheduledAt } });
    expect(await allPublicRows(admin)).toEqual(moved);
  } finally { await inherited.end(); }
}, 30_000);


it("checks exact generation ACLs on a native installation without the service role", async () => {
  const container = await runPostgresContainer({ name: `renewal-bare-${process.pid}`, password: randomUUID() });
  const owner = new Pool({ connectionString: container.connectionString });
  try {
    expect(await waitForPostgresTcpReady(container.connectionString)).toBe(true);
    const { baseline, forward } = selectPlatformMigrationManifest(JSON.parse(readFileSync("config/platform-migration-manifest.json", "utf8")), "legacy");
    const boundary = forward.findIndex(unit => renewalTemplateForward.test(unit.file));
    expect(boundary).toBeGreaterThan(0);
    for (const { file } of [baseline, ...forward.slice(0, boundary)]) await owner.query(readFileSync(file, "utf8"));
    const claimAcl = await generationAcl(owner, dueClaimSignature);
    await owner.query(readFileSync(forward[boundary]!.file, "utf8"));
    await owner.query("CREATE ROLE renewal_unrelated NOLOGIN");
    expect((await owner.query("SELECT to_regrole('service_role') AS service")).rows).toEqual([{ service: null }]);
    expect(await generationAcl(owner)).toEqual([{ owner: "postgres", definer: false, volatility: "s",
      config: ["search_path=pg_catalog, pg_temp"], acl: [["postgres", "EXECUTE", false]] }]);
    expect(await generationAcl(owner, dueClaimSignature)).toEqual(claimAcl);
    expect((await owner.query(`SELECT rolname FROM pg_roles WHERE NOT rolsuper AND has_function_privilege(oid,$1,'EXECUTE')`,
      [frozenGenerationSignature])).rows).toEqual([]);
    const id = randomUUID();
    await expect(owner.query(generationText, [id, id])).rejects.toMatchObject({ code: "22023", message: "commerce_renewal_operation_not_found" });
  } finally { await closePostgres(container, owner); }
}, postgresSetupTimeoutMs);

it("upgrades occupied v1 and retained v2 roots with exact legacy bytes and one private signature", async () => {
  await withOccupiedRenewalPrefix(async target => {
    const { owner, db, applyForward } = target;
    const withTransaction: typeof transaction = work => transaction(work, db);
    const codec = api.createNativeRenewalCodec(), store = api.createPostgresRenewalStore(db, codec, withTransaction);
    const graphs: { claim: RenewalReadback; wire: Record<string, unknown>; retained: boolean }[] = [];
    for (const retained of [false, true]) {
      const f = await purchase(true, true, at, target);
      const activation = await api.activateNativePurchaseWithRenewal(db, { ...f, facts: { ...facts,
        ...(retained ? { renewalTerms: { version: "native.renewal-terms.v1" as const, minimumPayableMinor: 23, normalCadenceDays: [30],
          shippingTerms: { version: "shipping-threshold.v1" as const, currency: "XXX", flatMinor: 37, freeThresholdMinor: 150 },
          starterPack: { schemaVersion: "1" as const, starterIntervalDays: 28, basisTemplateVersion: 777,
            delivery2: { discountBps: 2500, discountMinor: 51, basisSubtotalMinor: 200 }, graduation: { cadenceDays: 30,
              lines: [{ sku: facts.lines[0]!.sku, qty: 2, sortOrder: 0, isAddon: false,
                quoteLine: { unitPriceGross: { amountMinor: 100 }, lineSubtotalGross: { amountMinor: 200 } } }] } } } } : {}) } });
      const due = (await store.listDue(100, now)).find(row => row.subscriptionId === String(activation.activation.subscriptionId))!;
      expect(due).toBeDefined();
      const snapshot = await store.buildCycleSnapshots(due);
      const claim = await store.claimDue({ snapshot, now, workerId: "renewal-witness" });
      expect(claim.acquired).toBe(true);
      expect(await inventory.createPostgresRenewalReservationPort(db).reserve({ operationId: claim.operationId,
        claimToken: claim.claimToken, now })).toMatchObject({ reserved: true });
      let firstPrepare: string | undefined;
      const incumbentSettlement = api.createPostgresRenewalSettlementPort(db, codec, work => withTransaction(tx => work({
        async query(sql, values) {
          if (!sql.includes("public.commerce_prepare_subscription_renewal(")) return tx.query(sql, values);
          await tx.query("SET LOCAL TIME ZONE 'UTC'");
          const result = await tx.query(`WITH result AS MATERIALIZED (${sql}) SELECT response,response::text AS raw FROM result`, values);
          firstPrepare = String(result.rows[0]?.raw);
          return result;
        },
      })));
      const prepared = await incumbentSettlement.prepareRenewal({ operationId: claim.operationId, claimToken: claim.claimToken, now });
      expect(firstPrepare).toBeDefined();
      expect(JSON.parse(firstPrepare!)).toMatchObject({ replayed: false, orderId: prepared.orderId, operationId: claim.operationId });
      expect((await owner.query(`SELECT o.total_amount_minor::int AS total,
        (SELECT sum(promotion_discount_allocated_minor)::int FROM public.commerce_order_items WHERE order_id=o.id) AS discount,
        (SELECT sum(amount_minor)::int FROM public.commerce_order_adjustments WHERE order_id=o.id) AS shipping
        FROM public.commerce_orders o WHERE id=$1`, [prepared.orderId])).rows)
        .toEqual([{ total: retained ? 186 : 200, discount: retained ? 51 : null, shipping: retained ? 37 : null }]);
      graphs.push({ claim, wire: codec.encode(claim.cycleSnapshot), retained });
    }

    const replay = () => withTransaction(async tx => {
      await tx.query("SET LOCAL TIME ZONE 'UTC'");
      async function raw(sql: string, values: unknown[]) {
        const value = (await tx.query(sql, values)).rows[0]?.result;
        if (typeof value !== "string") throw new Error("Expected raw PostgreSQL JSONB text");
        return value;
      }
      const results: { stored: string; claimReplay: string; prepareReplay: string; readback: string }[] = [];
      for (const { claim, wire } of graphs) {
        const stored = await raw("SELECT cycle_snapshot::text AS result FROM public.subscription_renewal_operations WHERE id=$1", [claim.operationId]);
        const claimReplay = await raw(rawClaim, [claim.identityKey, claim.operationFingerprint, JSON.stringify(wire), now]);
        const prepareReplay = await raw(rawPrepare, [claim.operationId, claim.claimToken, now]);
        const readback = await raw(rawReadback, [claim.identityKey]);
        expect(JSON.parse(claimReplay)).toMatchObject({ claimToken: claim.claimToken, replayed: true, reason: "lease_active" });
        expect(JSON.parse(prepareReplay)).toMatchObject({ replayed: true, operationId: claim.operationId });
        expect(JSON.parse(readback).cycleSnapshot).toEqual(wire);
        expect(JSON.parse(stored)).toEqual(wire);
        results.push({ stored, claimReplay, prepareReplay, readback });
      }
      return results;
    });
    const definitions = async () => (await owner.query(`SELECT p.oid::regprocedure::text AS name,pg_get_functiondef(p.oid) AS definition,p.proacl::text AS acl
      FROM pg_proc p WHERE p.pronamespace='public'::regnamespace AND p.prokind IN ('f','p') ORDER BY 1`)).rows;
    const relationAcl = async () => (await owner.query(`SELECT relname,relacl::text,relrowsecurity,relforcerowsecurity
      FROM pg_class WHERE relnamespace='public'::regnamespace ORDER BY relname`)).rows;
    const applicationRows = async () => {
      const rows = await allPublicRows(owner);
      delete rows.platform_schema_migrations;
      return rows;
    };
    const rows = await applicationRows(), routines = await definitions(), relations = await relationAcl();
    const before = await replay();
    expect(await applicationRows()).toEqual(rows);
    expect(await generationAcl(owner)).toEqual([]);
    expect(await applyForward()).toEqual({ applied: [generationForward] });
    expect(await applyForward()).toEqual({ applied: [] });
    expect(await replay()).toEqual(before);
    const after = await definitions();
    expect(after.filter(row => row.name.startsWith("subscription_read_frozen_renewal_generation("))).toHaveLength(1);
    expect(after.filter(row => !row.name.startsWith("subscription_read_frozen_renewal_generation("))).toEqual(routines);
    expect(await relationAcl()).toEqual(relations);
    expect(await generationAcl(owner)).toEqual([{ owner: "postgres", definer: false, volatility: "s", config: ["search_path=pg_catalog, pg_temp"],
      acl: [["postgres", "EXECUTE", false], ["service_role", "EXECUTE", false]] }]);
    for (const { claim, retained } of graphs) {
      const pair = [claim.operationId, claim.operationId];
      const result = (await db.query(generationText, pair)).rows[0].projection;
      expect(JSON.parse(result)).toMatchObject({ operationId: claim.operationId, operationFingerprint: claim.operationFingerprint,
        shippingTerms: retained ? { version: "shipping-threshold.v1", currency: "XXX", flatMinor: 37, freeThresholdMinor: 150 } : null });
      expect(await withTransaction(async tx => {
        await tx.query("SET LOCAL ROLE service_role");
        expect((await tx.query("SELECT current_user")).rows).toEqual([{ current_user: "service_role" }]);
        return (await tx.query(generationText, pair)).rows[0].projection;
      })).toBe(result);
    }
    const { operationId } = graphs[0]!.claim, pair = [operationId, operationId];
    for (const role of ["anon", "authenticated"]) {
      await expect(withTransaction(async tx => {
        await tx.query(`SET LOCAL ROLE ${role}`);
        await tx.query(generationText, pair);
      })).rejects.toMatchObject({ code: "42501", message: "permission denied for function subscription_read_frozen_renewal_generation" });
    }
    const loginPassword = randomUUID();
    await owner.query(`CREATE ROLE renewal_unrelated LOGIN PASSWORD '${loginPassword}';
      ALTER ROLE openlup_catalog_publication PASSWORD '${loginPassword}'`);
    for (const role of ["openlup_catalog_publication", "renewal_unrelated"]) {
      const url = new URL(target.connectionString); url.username = role; url.password = loginPassword;
      const restricted = new Pool({ connectionString: url.toString() });
      try {
        expect((await restricted.query("SELECT current_user,session_user")).rows).toEqual([{ current_user: role, session_user: role }]);
        await expect(restricted.query(generationText, pair)).rejects.toMatchObject({
          code: "42501", message: "permission denied for function subscription_read_frozen_renewal_generation",
        });
      } finally { await restricted.end(); }
    }
    expect(await applicationRows()).toEqual(rows);
  });
}, postgresSetupTimeoutMs);
