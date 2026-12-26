import { createPostgresCommerceOmsPort } from "@openlup/platform/commerce/server/postgres";
import {
  createPostgresRenewalSettlementPort as mainSettlement,
} from "../../server/adapters/postgres/commerce/renewalSettlement.js";
import {
  createPostgresAutomaticRenewalPort,
  automaticRenewalIdentity,
  automaticRenewalFingerprint,
} from "../../server/adapters/postgres/subscription/automaticRenewal.js";
import {
  connectedNativeStoreTables,
  readPrivacyDeclarationCensus,
  requiredPrivacyDeclarationTable,
} from "../../server/adapters/postgres/connectedStoreCapture.js";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { Pool } from "pg";
import { selectPlatformMigrationManifest } from "../../scripts/platform-migration-manifest.js";
import { postgresSetupTimeoutMs } from "../helpers/postgresContainer.js";
import { beforeEach, expect, it, vi } from "vitest";
import { allPublicRows } from "./subscriptionStockWaitCases.js";
import {
  api,
  active,
  purchase,
  admin,
  at,
  payments,
  destinations,
  inventory,
  captureStore,
  withRestoredStore,
  days,
  deps,
  executor,
  facts,
  fulfillment,
  later,
  now,
  retire,
  requireIsolatedRenewalContainer,
  restartDatabase,
  freshRetryReadback,
  normalRenewalWorkerPopulation,
  rpc,
  runtime,
  settlement,
  stock,
  transaction,
  withNormalRenewalWorker,
  loginConnection,
  runtimeUrl,
} from "./subscriptionPublicRenewalFixture.js";
import type { NativeRetryDriverOptions, NativeRenewalPurchaseFacts } from "@openlup/platform/subscriptions";
import {
  binding,
  resizeForRenewal,
  signal,
  renewalPurchase,
  bindRenewalDestination,
  claimWire,
  parcel,
  retryDriver,
  rawClaim,
  renewalTemplateForward,
  dueClaimSignature,
  withTemplateUpgrade,
  upgradeTransaction,
  predecessorRetryTarget,
  upgradeRenewal,
  reserveIncumbent,
  closeWaitingRetry,
  frozenOperation,
  renewalAmounts,
  upgradeGuide,
  guideSql,
  ownershipMarker,
  upgradeReportStatements,
  readRenewalUpgradeReport,
  renewalUpgradeReport,
  ownerRepairSql,
  repairAlignment,
  reportGap,
  alignmentState,
  recordArrival,
  prepareIncumbent,
  refuseUnprepared,
  closeOrder,
  closeUnsent,
  reportRow,
  waitForSubscriptionLock,
  attachRenewalGeneration,
  selectRenewalGeneration,
  generationAcl,
} from "./subscriptionPublicRenewalCases.js";

requireIsolatedRenewalContainer();

beforeEach(async () => {
  await retire();
  await admin.query("SELECT public.subscription_delivery_alignment_set_mode('off')");
  await stock(1000);
});

it.each(["succeeded", "declined"] as const)("replays %s through the installed public runner before and after cancellation with zero writes or payment execution", async scenario => {
  const f = await active(), d = await deps(f.subscriptionId, scenario);
  const result = await api.runOneAutomaticSubscriptionRenewal(d.input, d.due, now);
  expect(result.status).toBe(scenario === "succeeded" ? "succeeded" : "refused");
  const original = (await d.input.store.readRenewal(result.identityKey))!;
  const wire = d.codec.encode(original.cycleSnapshot);
  for (const cancelled of [false, true]) {
    if (cancelled) await rpc("subscription_apply_lifecycle_action", [f.clientId, `cancel:${f.subscriptionId}`, f.subscriptionId, "cancel", "{}", later]);
    const before = await allPublicRows(admin), count = d.execute.mock.calls.length;
    for (let n = 0; n < 2; n++) expect(await api.runOneAutomaticSubscriptionRenewal(d.input, d.due, later)).toMatchObject({ status: "terminal_replay", replayed: true, operationId: result.operationId });
    await expect(rpc("subscription_claim_due_renewal", [original.identityKey, "f".repeat(64), wire, "changed", 300, later])).rejects.toMatchObject({ code: "23505" });
    await expect(rpc("subscription_claim_due_renewal", [original.identityKey, original.operationFingerprint, JSON.stringify({ ...wire, authorizationRef: "changed" }), "changed", 300, later])).rejects.toMatchObject({ code: "23505" });
    expect(d.execute).toHaveBeenCalledTimes(count);
    expect(await allPublicRows(admin)).toEqual(before);
  }
});

it("cancellation refuses new work and nonterminal takeover without changing the historical operation", async () => {
  for (const claimed of [false, true]) {
    const f = await active(), d = await deps(f.subscriptionId, "succeeded");
    if (claimed) await d.input.store.claimDue({ snapshot: await d.input.store.buildCycleSnapshots(d.due), workerId: "first", now });
    await rpc("subscription_apply_lifecycle_action", [f.clientId, `cancel:${f.subscriptionId}`, f.subscriptionId, "cancel", "{}", later]);
    const before = await allPublicRows(admin);
    await expect(api.runOneAutomaticSubscriptionRenewal(d.input, d.due, later)).rejects.toMatchObject({ code: "22023", message: "subscription_renewal_claim_not_due" });
    expect(d.execute).not.toHaveBeenCalled(); expect(await allPublicRows(admin)).toEqual(before);
  }
});


const staleClaim = {
  code: "22023", message: "subscription_renewal_snapshot_stale", detail: "/cycleSnapshot",
  hint: "Re-read the due subscription and rebuild its cycle snapshot before claiming again.",
};


it("rebuilds one stale mounted renewal at the accepted amount on the next tick", async () => {
  const f = await active(), d = await deps(f.subscriptionId, "succeeded");
  const held = await d.input.store.buildCycleSnapshots(d.due);
  expect(held.templateSnapshot).toMatchObject({ version: 1, lines: [{ quantity: 2, unitAmountMinor: 100 }] });
  expect(held.pricingSnapshot.totalAmountMinor).toBe(200);
  await resizeForRenewal(f);
  expect((await runtime.query(`SELECT s.template_version,s.cadence_days,s.next_cycle_at=$2::timestamptz AS same,t.catalog_acceptance
    FROM public.subscriptions s JOIN public.subscription_renewal_terms t ON t.subscription_id=s.id WHERE s.id=$1`,
  [f.subscriptionId, d.due.scheduledAt])).rows).toEqual([{ template_version: 2, cadence_days: 28, same: true, catalog_acceptance: null }]);
  const before = await allPublicRows(admin), errors: unknown[] = [];
  const build = vi.spyOn(d.codec, "freeze").mockReturnValueOnce(held);
  let clock = now;
  const b = binding(d, () => clock, async work => {
    try { return await transaction(work); }
    catch (error) { errors.push(error); throw error; }
  });
  const [job] = b.contributions[0].schedules!;
  expect(job.id).toBe("subscriptions-renewal");
  const charged = () => d.execute.mock.calls.map(([input]) => input.amountMinor);
  const first = await job.run();
  expect(charged(), JSON.stringify(first)).toEqual([]);
  expect(first).toMatchObject({ renewals: [{ subscriptionId: f.subscriptionId, status: "error", reason: "renewal_processing_failed" }] });
  expect(errors).toMatchObject([staleClaim]);
  expect(await allPublicRows(admin)).toEqual(before);
  clock = new Date(Date.parse(now) + 60_000).toISOString();
  const second = await job.run() as Awaited<ReturnType<typeof b.services.run>>;
  expect(second).toMatchObject({ renewals: [{ status: "succeeded", identityKey: d.codec.identity(held) }] });
  const operation = (await d.input.store.readRenewal(d.codec.identity(held)))!;
  expect(operation.cycleSnapshot).toMatchObject({ scheduledAt: held.scheduledAt, cycle: held.cycle,
    templateSnapshot: { version: 2, lines: [{ quantity: 3, unitAmountMinor: 100 }] },
    pricingSnapshot: { totalAmountMinor: 300 } });
  expect(operation.operationFingerprint).not.toBe(d.codec.fingerprint(held));
  expect((await runtime.query(`SELECT o.total_amount_minor::int AS ordered,i.amount_minor::int AS payable
    FROM public.commerce_orders o JOIN public.commerce_settlement_intents i ON i.order_id=o.id WHERE o.id=$1`, [operation.orderId])).rows)
    .toEqual([{ ordered: 300, payable: 300 }]);
  expect(await job.run()).toMatchObject({ renewals: [] });
  expect(charged()).toEqual([300]);
  expect(build).toHaveBeenCalledTimes(2);
}, 30_000);


it.each([false, true])("checks current native renewal wires in SQL and the store (retained=%s)", async retained => {
  const f = await renewalPurchase(retained), d = await deps(f.subscriptionId, "succeeded");
  const held = await d.input.store.buildCycleSnapshots(d.due);
  expect(held.frozenRevision).toBe(retained ? "native.purchase-renewal.v2" : "native.purchase-renewal.v1");
  const stale = await bindRenewalDestination(d, held);
  await resizeForRenewal(f);
  const before = await allPublicRows(admin);
  await expect(runtime.query(rawClaim, claimWire(d, stale))).rejects.toMatchObject(staleClaim);
  await expect(d.input.store.claimDue({ snapshot: held, workerId: "transactional", now })).rejects.toMatchObject(staleClaim);
  const direct = api.createPostgresRenewalStore(executor, d.codec);
  await expect(direct.claimDue({ snapshot: stale, workerId: "direct", now })).rejects.toMatchObject(staleClaim);
  expect(await allPublicRows(admin)).toEqual(before);

  const fresh = await d.input.store.buildCycleSnapshots(d.due);
  expect(fresh.templateSnapshot).toMatchObject({ version: 2, lines: [{ quantity: 3, unitAmountMinor: 100 }] });
  expect(fresh.pricingSnapshot.totalAmountMinor).toBe(300);
  const bound = await bindRenewalDestination(d, fresh);
  const wire = d.codec.encode(bound);
  for (const bad of [
    { ...wire, templateSnapshot: undefined },
    { ...wire, templateSnapshot: { ...fresh.templateSnapshot, version: "2" } },
    { ...wire, frozenRevision: undefined, templateSnapshot: { version: null } },
  ]) {
    await expect(runtime.query(rawClaim, claimWire(d, bound, bad))).rejects.toMatchObject({
      code: "22023", message: "subscription_renewal_claim_invalid_snapshot",
    });
  }
  if (retained) {
    const different = { ...fresh, payerAccountRef: "sandbox:other-payer" };
    different.frozenFingerprint = d.codec.fingerprint(different);
    await expect(d.input.store.claimDue({ snapshot: different, workerId: "fingerprint", now })).rejects.toMatchObject({
      ...staleClaim, message: "subscription_renewal_snapshot_fingerprint_mismatch",
    });
    expect(await allPublicRows(admin)).toEqual(before);
  }
  const future = { ...wire, frozenRevision: "native.purchase-renewal.test-revision" };
  const laterWire = await runtime.connect();
  try {
    await laterWire.query("BEGIN");
    expect(JSON.parse((await laterWire.query(rawClaim, claimWire(d, bound, future))).rows[0].result)).toMatchObject({ acquired: true });
  } finally {
    await laterWire.query("ROLLBACK");
    laterWire.release();
  }
  expect(await d.input.store.claimDue({ snapshot: fresh, workerId: "fresh", now })).toMatchObject({ acquired: true });
}, 30_000);

it("requires positive build evidence on legacy PostgreSQL billing claims and preserves exact replay", async () => {
  const f = await active(), d = await deps(f.subscriptionId, "succeeded");
  const legacy = createPostgresAutomaticRenewalPort(executor);
  const held = await legacy.buildCycleSnapshots(d.due);
  expect(held.totalAmountMinor).toBe(200);
  const identity = automaticRenewalIdentity(f.subscriptionId, held.scheduledAt);
  const heldFingerprint = automaticRenewalFingerprint(held);

  const client = await runtime.connect();
  try {
    await client.query("BEGIN");
    const transactional = createPostgresAutomaticRenewalPort({ query: (sql, values) => client.query(sql, values) });
    const sameVersion = await transactional.buildCycleSnapshots(d.due);
    await admin.query("UPDATE public.subscription_renewal_term_lines SET unit_amount_minor=999 WHERE subscription_id=$1", [f.subscriptionId]);
    expect(await transactional.claimDue({ snapshot: sameVersion, workerId: "same-version", now }))
      .toMatchObject({ acquired: true, cycleSnapshot: { totalAmountMinor: 200 } });
    await client.query("ROLLBACK");
    await admin.query("UPDATE public.subscription_renewal_term_lines SET unit_amount_minor=100 WHERE subscription_id=$1", [f.subscriptionId]);

    await resizeForRenewal(f);
    const before = await allPublicRows(admin);
    await expect(legacy.claimDue({ snapshot: held, workerId: "unversioned", now })).rejects.toMatchObject(staleClaim);
    expect(await allPublicRows(admin)).toEqual(before);

    await client.query("BEGIN");
    const bare = JSON.parse((await client.query(rawClaim, [identity, heldFingerprint, held, now])).rows[0].result);
    expect(bare).toMatchObject({ acquired: true, operationFingerprint: heldFingerprint, cycleSnapshot: held });
    await client.query("ROLLBACK");
    expect(await allPublicRows(admin)).toEqual(before);
  } finally {
    await client.query("ROLLBACK");
    client.release();
  }

  const fresh = await legacy.buildCycleSnapshots(d.due);
  expect(fresh.totalAmountMinor).toBe(300);
  const claim = await legacy.claimDue({ snapshot: fresh, workerId: "unversioned", now });
  expect(claim).toMatchObject({ acquired: true, cycleSnapshot: fresh, operationFingerprint: automaticRenewalFingerprint(fresh) });
  expect((await runtime.query("SELECT cycle_snapshot,operation_fingerprint FROM public.subscription_renewal_operations WHERE id=$1",
    [claim.operationId])).rows).toEqual([{ cycle_snapshot: fresh, operation_fingerprint: automaticRenewalFingerprint(fresh) }]);
  expect(JSON.parse((await runtime.query(rawClaim, [identity, claim.operationFingerprint, fresh, now])).rows[0].result))
    .toMatchObject({ replayed: true, operationId: claim.operationId, cycleSnapshot: fresh });
  expect(await legacy.claimDue({ snapshot: fresh, workerId: "unversioned", now }))
    .toMatchObject({ replayed: true, operationId: claim.operationId, cycleSnapshot: fresh });
}, 30_000);

it("prepares a post-forward claim at its frozen amount after an accepted edit", async () => {
  const f = await active(), d = await deps(f.subscriptionId, "succeeded");
  const snapshot = await d.input.store.buildCycleSnapshots(d.due);
  const claim = await d.input.store.claimDue({ snapshot, workerId: "first", leaseSeconds: 30, now });
  expect(claim.acquired).toBe(true);
  await resizeForRenewal(f);
  expect((await admin.query("SELECT renewal_operation_id FROM public.subscription_renewal_upgrade_cohort WHERE renewal_operation_id=$1",
    [claim.operationId])).rows).toEqual([]);
  expect((await renewalUpgradeReport(admin)).some(row => row.operation_id === claim.operationId)).toBe(false);

  const result = await api.runOneAutomaticSubscriptionRenewal(d.input, d.due, days(now, 1 / 1440));
  expect(result).toMatchObject({ status: "succeeded", operationId: claim.operationId });
  expect(d.execute.mock.calls.map(([charge]) => charge.amountMinor)).toEqual([200]);

  const next = (await d.input.store.listDue(100, days(now, 30))).find(row => row.subscriptionId === f.subscriptionId)!;
  expect(next).toBeDefined();
  expect(await d.input.store.buildCycleSnapshots(next)).toMatchObject({
    templateSnapshot: { version: 2 }, pricingSnapshot: { totalAmountMinor: 300 },
  });
}, 30_000);

it("checks template freshness after a concurrent accepted edit releases the subscription lock", async () => {
  const f = await active(), d = await deps(f.subscriptionId, "succeeded");
  const stale = await bindRenewalDestination(d, await d.input.store.buildCycleSnapshots(d.due));
  const a = await runtime.connect(), b = await runtime.connect();
  const entered = signal(), release = signal();
  let transactions = 0;
  const edit = resizeForRenewal(f, async work => {
    if (++transactions === 1) return transaction(work);
    await a.query("BEGIN");
    try {
      const result = await work(a);
      entered.resolve();
      await release.promise;
      await a.query("COMMIT");
      return result;
    } catch (error) { entered.reject(error); await a.query("ROLLBACK"); throw error; }
  });
  edit.catch(entered.reject);
  try {
    await entered.promise;
    const pids = await Promise.all([a.query("SELECT pg_backend_pid() AS pid"), b.query("SELECT pg_backend_pid() AS pid")]);
    const [editor, claimer] = pids.map(result => result.rows[0].pid);
    await b.query("SET statement_timeout='10s'");
    const claiming = b.query(rawClaim, claimWire(d, stale)).catch(error => error);
    await expect.poll(async () => (await a.query("SELECT pg_blocking_pids($1) AS pids", [claimer])).rows[0].pids).toContain(editor);
    release.resolve();
    await edit;
    expect(await claiming).toMatchObject(staleClaim);
    expect((await runtime.query("SELECT id FROM public.subscription_renewal_operations WHERE subscription_id=$1", [f.subscriptionId])).rows).toEqual([]);
  } finally {
    release.resolve();
    await edit.catch(() => {});
    a.release();
    b.release(true);
  }
}, 30_000);

async function paidStockWait(overlap = false) {
  const f = await active(), d = await deps(f.subscriptionId, "succeeded");
  let clock = now;
  await stock(0);
  const b = binding(d, () => clock);
  expect(b.contributions[0].schedules).toHaveLength(1);
  expect(Object.values(b.triggers)).toEqual([b.services.run]);
  expect(await b.services.run()).toMatchObject({ renewals: [{ status: "refused", reason: "inventory_unavailable" }] });
  expect(d.execute).not.toHaveBeenCalled();
  expect(b.queries.mock.calls.some(([sql, values]) => sql.includes("subscription_stock_wait_normal_due") && values?.[0] === 7)).toBe(true);
  const waiting = (await runtime.query("SELECT * FROM public.subscription_stock_wait_cases WHERE subscription_id=$1", [f.subscriptionId])).rows[0];
  expect(waiting.state).toBe("waiting");
  const frozen = JSON.stringify(waiting.cycle_snapshot), operationId = waiting.renewal_operation_id;
  const before = await allPublicRows(admin);
  await expect(api.createPostgresStockWaitStore({ executor, codec: d.codec, withTransaction: transaction, workerId: "refusal" }).admit({
    operationId, claimToken: randomUUID(), snapshot: { ...d.codec.decode(waiting.cycle_snapshot), frozenFingerprint: "0".repeat(64) }, now,
  })).rejects.toThrow();
  expect(await allPublicRows(admin)).toEqual(before);
  await stock(1000); clock = later;
  // Enter the competing run from dispatch so the first still owns the population lease.
  const competitor = binding(d, () => clock);
  const contend = vi.fn(() => competitor.services.run());
  if (overlap) {
    const resolve = d.input.paymentRails.resolve;
    d.input.paymentRails = { resolve(channel) {
      const rail = resolve(channel);
      return rail && { ...rail, async execute(request) {
        await contend();
        return rail.execute(request);
      } };
    } };
  }
  expect(await binding(d, () => clock).services.run()).toMatchObject({ renewals: [{ status: "succeeded", operationId }] });
  if (overlap) {
    expect(contend).toHaveBeenCalledTimes(1);
    expect(await contend.mock.results[0].value).toBeNull();
    expect(competitor.queries).not.toHaveBeenCalled();
  }
  expect(d.execute).toHaveBeenCalledTimes(1);
  expect(JSON.stringify((await runtime.query("SELECT cycle_snapshot FROM public.subscription_stock_wait_cases WHERE id=$1", [waiting.id])).rows[0].cycle_snapshot)).toBe(frozen);
  const operation = (await d.input.store.readRenewal(d.codec.identity(d.codec.decode(waiting.cycle_snapshot))))!;
  await expect(b.realizationAdmitted(operation.orderId!)).rejects.toThrow("realization_admission_missing");
  return { f, b, d, waiting, operation, clock };
}

it("waits for stock and resumes the same frozen obligation through the installed public composition", async () => {
  const { f, b, operation } = await paidStockWait(true);
  await parcel(operation.orderId!);
  expect(await b.realizationAdmitted(operation.orderId!)).toMatchObject({ state: "resumed" });
  expect(await b.realizationAdmitted(operation.orderId!)).toMatchObject({ state: "resumed" });
  expect((await runtime.query("SELECT status FROM public.subscriptions WHERE id=$1", [f.subscriptionId])).rows[0].status).toBe("active");
});

it("commits shipment and wait together before aligning a late arrival once", async () => {
  const { f, b, d, waiting, operation, clock } = await paidStockWait();
  const request = { caseId: waiting.id, orderId: operation.orderId!, portKey: "g7-parcels",
    shipmentPort: fulfillment.createPostgresFulfillmentShipmentSpinePort };
  const page = api.createPostgresStockWaitReads({ graph: "native", authorizeOperator: async () => true,
    authorizeEvidence: async () => false, readOwnedAccount: async () => null, withReadSnapshot: transaction });
  const timeline = async () => api.stockWaitTimeline((await page.listAdmin({ state: "all", page: 1, pageSize: 100 }))
    .cases.find(row => row.id === waiting.id)!);
  expect(await timeline()).toMatchObject({ next: "review_shipment_admission", orderId: request.orderId });
  const due = async () => (await runtime.query<{ next_cycle_at: Date }>(
    "SELECT next_cycle_at FROM public.subscriptions WHERE id=$1", [f.subscriptionId])).rows[0]!.next_cycle_at.toISOString();
  const originalDue = await due();
  const paid = await allPublicRows(admin);
  await expect(b.admitStockWaitShipment({ ...request, caseId: randomUUID() })).rejects.toThrow("stock_wait_shipment_mismatch");
  const interrupted = binding(d, () => clock, work => transaction(async db => {
    await work(db);
    throw new Error("disconnect_before_commit");
  }));
  await expect(interrupted.admitStockWaitShipment(request)).rejects.toThrow("disconnect_before_commit");
  expect(await allPublicRows(admin)).toEqual(paid);
  const lost = binding(d, () => clock, async work => {
    await transaction(work);
    throw new Error("response_lost");
  });
  await expect(lost.admitStockWaitShipment(request)).rejects.toThrow("response_lost");
  const committed = await allPublicRows(admin);
  const replay = await binding(d, () => clock).admitStockWaitShipment(request);
  expect(replay).toMatchObject({ replayed: true, orderId: request.orderId });
  if (!("shipmentId" in replay)) throw new Error("shipment_missing");
  await expect(b.admitStockWaitShipment({ ...request, portKey: "changed-port" })).rejects.toThrow();
  expect(await b.realizationAdmitted(request.orderId)).toMatchObject({ state: "resumed", fulfillmentRef: replay.shipmentId });
  expect(await b.realizationAdmitted(request.orderId)).toMatchObject({ state: "resumed" });
  expect(await timeline()).toMatchObject({ next: "check_delivery", fulfillmentId: replay.shipmentId,
    events: [{ state: "waiting" }, { state: "stock_secured" }, { state: "resumed" }] });
  expect(await allPublicRows(admin)).toEqual(committed);
  expect((await runtime.query("SELECT id, delivered_at FROM public.fulfillment_shipments WHERE order_id=$1", [request.orderId])).rows)
    .toEqual([{ id: replay.shipmentId, delivered_at: null }]);
  expect((await runtime.query("SELECT id FROM public.outbox_events WHERE aggregate_id=$1 AND event_type='subscription_stock_wait.resumed'", [waiting.id])).rows).toHaveLength(1);
  expect((await runtime.query("SELECT status FROM public.subscriptions WHERE id=$1", [f.subscriptionId])).rows[0].status).toBe("active");
  await rpc("subscription_delivery_alignment_set_mode", ["auto_align"], admin);
  const arrival = fulfillment.createPostgresDeliveryAlignmentPort(executor);
  expect(await due()).toBe(originalDue);
  const deliveredAt = days(originalDue, 7);
  const evidence = { requestKey: `verified:${replay.shipmentId}`, parcelRef: replay.shipmentId,
    deliveredAt, evidenceRef: `evidence:${replay.shipmentId}` as const };
  const nextCycleAt = days(deliveredAt, facts.cadenceDays);
  expect(await arrival.recordArrival(evidence)).toMatchObject({ disposition: "aligned", nextCycleAt });
  expect(await arrival.recordArrival(evidence)).toMatchObject({ replayed: true, nextCycleAt });
  expect(await due()).toBe(nextCycleAt);
  expect(d.execute).toHaveBeenCalledTimes(1);
});

it("keeps one acknowledged renewal readable after cancellation without authorizing another charge", async () => {
  const f = await active(), d = await deps(f.subscriptionId, "ambiguous");
  const pending = await api.runOneAutomaticSubscriptionRenewal(d.input, d.due, now);
  expect(pending.status).toBe("awaiting_provider");
  expect(d.execute).toHaveBeenCalledTimes(1);
  const [charge] = d.execute.mock.calls[0];
  const operation = (await d.input.store.readRenewal(pending.identityKey))!;
  expect(operation).toMatchObject({ operationId: pending.operationId, state: "attempt_prepared",
    orderId: charge.orderId, settlementIntentId: charge.paymentIntentId, operationFingerprint: charge.requestFingerprint,
    externalAttemptRef: expect.any(String), externalAttemptAcknowledgedAt: expect.any(String) });
  const externalAttemptRef = operation.externalAttemptRef!;
  const lookup = { externalAttemptRef, settlementIntentId: charge.paymentIntentId, subscriptionId: f.subscriptionId,
    orderId: charge.orderId, amountMinor: charge.amountMinor, currency: charge.currency };
  expect(await d.rail.readOutcome(lookup)).toMatchObject({ status: "unknown" });
  await rpc("subscription_apply_lifecycle_action", [f.clientId, `cancel:${f.subscriptionId}`, f.subscriptionId, "cancel", "{}", later]);
  const status = async () => (await runtime.query("SELECT status FROM public.subscriptions WHERE id=$1", [f.subscriptionId])).rows;
  expect(await status()).toEqual([{ status: "cancelled" }]);

  // A late observation belongs to the original dispatch. It does not settle the order by itself.
  const observation = { operationId: operation.operationId, fingerprint: charge.requestFingerprint,
    externalAttemptRef, outcome: "succeeded" as const, occurredAt: now };
  await d.rail.observe(observation);
  const evidence = await d.rail.readOutcome(lookup);
  expect(evidence).toMatchObject({ status: "succeeded", disposition: "observed", operationId: operation.operationId,
    requestFingerprint: operation.operationFingerprint, externalAttemptRef, amountMinor: 200, currency: charge.currency });
  expect(evidence.verifiedEvidenceRef).toBeTruthy();
  await d.rail.observe(observation);
  await expect(d.rail.readOutcome({ ...lookup, amountMinor: 201 })).rejects.toThrow("subscription_sandbox_readback_mismatch");
  const beforeRetry = await allPublicRows(admin);
  const afterLease = new Date(Math.max(Date.parse(later), Date.parse(operation.leaseExpiresAt)) + 1).toISOString();
  await expect(api.runOneAutomaticSubscriptionRenewal(d.input, d.due, afterLease))
    .rejects.toMatchObject({ code: "22023", message: "subscription_renewal_claim_not_due" });
  expect(await allPublicRows(admin)).toEqual(beforeRetry);
  expect(await d.rail.readOutcome(lookup)).toEqual(evidence);
  expect(await d.input.store.readRenewal(pending.identityKey)).toMatchObject({
    operationId: operation.operationId, state: "attempt_prepared", externalAttemptRef, terminalOutcome: null,
  });
  expect((await admin.query(`SELECT count(*)::int AS n FROM public.subscription_renewal_outcomes
    WHERE renewal_operation_id=$1 AND outcome='succeeded'`, [operation.operationId])).rows).toEqual([{ n: 1 }]);
  expect(await status()).toEqual([{ status: "cancelled" }]);
  expect(d.execute).toHaveBeenCalledTimes(1);
});

it("recovers a provider acceptance lost before local acknowledgement through a rail outage without a second charge", async () => {
  const f = await active(), first = await deps(f.subscriptionId, "ambiguous");
  const snapshot = await first.input.store.buildCycleSnapshots(first.due);
  const claim = await first.input.store.claimDue({ snapshot, workerId: "before-edit", leaseSeconds: 30, now });
  await resizeForRenewal(f);
  // An external owner accepts the frozen charge and retains its receipt independently of the shop.
  const provider = new Map<string, string>();
  first.execute.mockImplementationOnce(async input => {
    provider.set(input.paymentIntentId, `sandbox-renewal:${claim.operationId}:accepted`);
    throw new Error("reply lost before acknowledgement");
  });
  const tick = (minutes: number) => days(now, minutes / 1440);
  const lost = await api.runOneAutomaticSubscriptionRenewal(first.input, first.due, tick(1));
  expect(lost).toMatchObject({ operationId: claim.operationId, status: "awaiting_provider", reason: "provider_execution_indeterminate" });
  expect(first.execute).toHaveBeenCalledTimes(1);
  const [charge] = first.execute.mock.calls[0];
  expect(charge).toMatchObject({ amountMinor: 200, requestFingerprint: claim.operationFingerprint });
  const attempt = provider.get(charge.paymentIntentId)!;
  await restartDatabase();
  const recovered = await deps(f.subscriptionId, "ambiguous", tick(10));
  const disconnected = { ...recovered.input, paymentRails: { resolve: () => null } };
  expect(await api.runOneAutomaticSubscriptionRenewal(disconnected, recovered.due, tick(10)))
    .toMatchObject({ operationId: claim.operationId, status: "awaiting_provider", reason: "settlement_channel_not_configured" });
  const run = (minutes: number) => api.runOneAutomaticSubscriptionRenewal(recovered.input, recovered.due, tick(minutes));
  expect(await run(20)).toMatchObject({ status: "awaiting_provider", reason: "prepared_attempt_ack_missing" });
  const lookup = vi.spyOn(recovered.rail, "findExternalAttempt").mockImplementation(async input => provider.get(input.settlementIntentId) ?? null);
  expect(await run(30)).toMatchObject({ status: "awaiting_provider" });
  expect(lookup).toHaveBeenCalledWith({ settlementIntentId: charge.paymentIntentId });
  const observation = { operationId: claim.operationId, fingerprint: claim.operationFingerprint,
    externalAttemptRef: attempt, outcome: "succeeded" as const, occurredAt: tick(1) };
  await Promise.all([recovered.rail.observe(observation), recovered.rail.observe(observation)]);
  expect(await run(40)).toMatchObject({ operationId: claim.operationId, status: "succeeded" });
  await recovered.rail.observe(observation);
  await expect(recovered.rail.observe({ ...observation, outcome: "refused" })).rejects.toThrow("subscription_sandbox_observation_conflict");
  expect(await run(50)).toMatchObject({ status: "terminal_replay" });
  expect(recovered.execute).not.toHaveBeenCalled();
  expect((await admin.query(`SELECT i.id, i.order_id, i.status, i.amount_minor, r.external_attempt_ref, s.next_cycle_at,
    (SELECT count(*)::int FROM public.commerce_settlement_transitions WHERE intent_id=i.id AND outcome='succeeded') AS settlements,
    (SELECT count(*)::int FROM public.subscription_renewal_outcomes WHERE renewal_operation_id=r.id AND outcome='succeeded'
      AND event_key='sandbox-observation:'||r.id::text AND external_ref=r.external_attempt_ref) AS observations,
    (SELECT count(*)::int FROM public.subscription_cycles WHERE renewal_operation_id=r.id AND status='paid') AS cycles,
    (SELECT count(*)::int FROM public.fulfillment_inventory_reservations WHERE renewal_operation_id=r.id AND status='consumed') AS consumed
    FROM public.subscription_renewal_operations r JOIN public.commerce_settlement_intents i ON i.renewal_operation_id=r.id
    JOIN public.subscriptions s ON s.id=r.subscription_id WHERE r.id=$1`, [claim.operationId])).rows)
    .toEqual([{ id: charge.paymentIntentId, order_id: charge.orderId, status: "settled", amount_minor: "200",
      external_attempt_ref: attempt, next_cycle_at: new Date(days(first.due.scheduledAt, facts.cadenceDays)),
      settlements: 1, observations: 1, cycles: 1, consumed: 1 }]);
}, 30_000);
it.each(["SIGKILL", "disconnect"] as const)("resumes an acknowledged normal renewal without redispatch after %s", async stopAfterDispatch => {
  const { subscriptionId } = await active();
  const operations = () => admin.query(`SELECT id, identity_key, state, operation_fingerprint, external_attempt_ref, scheduled_at,
    claimed_by, claim_generation, lease_expires_at FROM public.subscription_renewal_operations WHERE subscription_id=$1`, [subscriptionId]);
  const afterLease = (at: Date) => new Date(at.getTime() + 1).toISOString();
  const first = await withNormalRenewalWorker({ when: now, workerId: "before-crash", stopAfterDispatch }, async (message, pid) => {
    const { rows } = await operations();
    expect(rows).toEqual([expect.objectContaining({ state: "attempt_prepared", claimed_by: "before-crash", claim_generation: "1",
      external_attempt_ref: expect.stringContaining("sandbox-renewal:") })]);
    expect(message).toMatchObject({ stage: "acknowledged", executions: 1, reads: 0, externalAttemptRef: rows[0].external_attempt_ref });
    await withNormalRenewalWorker({ when: now, workerId: "contender" }, async (contending, otherPid) => {
      expect(otherPid).not.toBe(pid);
      expect(contending).toEqual({ stage: "complete", result: null, executions: 0, reads: 0 });
    });
    return { operation: rows[0], pid };
  });
  const { operation } = first;
  // The child exit and the database's release of its advisory lock are asynchronous.
  await transaction(async db => {
    await db.query("SET LOCAL statement_timeout='5s'");
    await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [normalRenewalWorkerPopulation]);
  });

  const reclaimed = await withNormalRenewalWorker({ when: afterLease(operation.lease_expires_at), workerId: "after-crash" }, async (message, pid) => {
    expect(pid).not.toBe(first.pid);
    expect(message).toMatchObject({ stage: "complete", result: { retries: [], renewals: [{ operationId: operation.id, status: "awaiting_provider" }] }, executions: 0, reads: 1 });
    const { rows } = await operations();
    expect(rows).toEqual([expect.objectContaining({ ...operation, claimed_by: "after-crash", claim_generation: "2", lease_expires_at: expect.any(Date) })]);
    return rows[0];
  });

  const when = afterLease(reclaimed.lease_expires_at);
  await api.createPostgresSandboxRenewalRail(executor, { scenario: "ambiguous" }).observe({ operationId: operation.id,
    fingerprint: operation.operation_fingerprint, externalAttemptRef: operation.external_attempt_ref, outcome: "succeeded", occurredAt: when });
  const completed = await withNormalRenewalWorker({ when, workerId: "after-observation" }, async message => {
    expect(message).toMatchObject({ stage: "complete", result: { retries: [], renewals: [{ operationId: operation.id, status: "succeeded" }] }, executions: 0, reads: 1 });
    const { rows } = await operations();
    return rows;
  });
  expect(completed).toEqual([expect.objectContaining({ ...operation, state: "succeeded",
    claimed_by: "after-observation", claim_generation: "3", lease_expires_at: expect.any(Date) })]);
  expect((await admin.query(`SELECT event_key, outcome FROM public.subscription_renewal_outcomes
    WHERE renewal_operation_id=$1 ORDER BY event_key`, [operation.id])).rows).toEqual([
    { event_key: `sandbox-observation:${operation.id}`, outcome: "succeeded" },
    { event_key: `${operation.identity_key}:provider-success:${operation.external_attempt_ref}`, outcome: "succeeded" },
  ]);
  expect((await admin.query(`SELECT count(*)::int AS paid FROM public.subscription_cycles WHERE subscription_id=$1 AND status='paid'`, [subscriptionId])).rows)
    .toEqual([{ paid: 2 }]);
  expect((await admin.query("SELECT next_cycle_at FROM public.subscriptions WHERE id=$1", [subscriptionId])).rows)
    .toEqual([{ next_cycle_at: new Date(days(operation.scheduled_at.toISOString(), facts.cadenceDays)) }]);
}, 45_000);


async function grantArrivalAlignment(role: "renewal_column_arrival" | "upgrade_alignment_parent", owner = admin) {
  await owner.query(`GRANT EXECUTE ON FUNCTION public.subscription_delivery_alignment_get_mode(),
    public.subscription_delivery_alignment_upsert_case(uuid,uuid,uuid,uuid,integer,text,text,timestamptz,text) TO ${role};
    GRANT UPDATE (next_cycle_at,updated_at) ON public.subscriptions TO ${role};
    GRANT INSERT (shipment_id,predecessor_order_id,subscription_id,predecessor_cycle_id,predecessor_cycle_number,
      captured_mode,state,evidence_kind,observed_next_cycle_at,manual_review_reason,metadata)
      ON public.subscription_delivery_alignment_cases TO ${role};
    GRANT UPDATE (updated_at,observed_next_cycle_at,evidence_kind,state,captured_mode,manual_review_reason,
      delivered_at,aligned_next_cycle_at,aligned_at) ON public.subscription_delivery_alignment_cases TO ${role};
    GRANT SELECT ON public.fulfillment_shipments,public.subscription_delivery_alignment_cases,public.subscription_delivery_alignment_control,
      public.subscription_renewal_terms,public.subscription_renewal_operations,public.subscription_dunning_cases,
      public.subscription_delivery_alignment_cycles TO ${role}`);
}

async function columnGrantedArrivalLogin() {
  const role = "renewal_column_arrival", password = randomUUID();
  await admin.query(`CREATE ROLE renewal_column_arrival LOGIN PASSWORD '${password}';
    GRANT USAGE ON SCHEMA public TO renewal_column_arrival;
    GRANT EXECUTE ON FUNCTION public.fulfillment_record_alignment_arrival(text,uuid,timestamptz,text) TO renewal_column_arrival;
    GRANT SELECT,INSERT ON public.subscription_delivery_alignment_arrivals TO renewal_column_arrival;
    GRANT UPDATE (delivered_at,updated_at) ON public.fulfillment_shipments TO renewal_column_arrival;
    GRANT SELECT ON public.commerce_orders,public.subscription_cycles,public.subscriptions TO renewal_column_arrival`);
  await grantArrivalAlignment(role);
  const url = new URL(loginConnection(runtimeUrl, role));
  url.password = password;
  return new Pool({ connectionString: url.toString() });
}

const deliveryArrivalCases = [
  { parcels: "single", shadow: false, retained: false, columnGrants: true },
  { parcels: "single", shadow: true, retained: false, columnGrants: false },
  { parcels: "split", shadow: false, retained: false, columnGrants: false },
  { parcels: "split", shadow: true, retained: false, columnGrants: false },
  { parcels: "replacement", shadow: false, retained: false, columnGrants: false },
  { parcels: "replacement", shadow: true, retained: false, columnGrants: false },
  { parcels: "single", shadow: false, retained: true, columnGrants: false },
] as const;

it.each([
  ...deliveryArrivalCases.map(row => ({ ...row, originalFirst: false })),
  ...deliveryArrivalCases.filter(row => row.parcels === "replacement").map(row => ({ ...row, originalFirst: true })),
])(
  "aligns after a mounted stale refusal (parcels=$parcels, shadow=$shadow, retained=$retained, columnGrants=$columnGrants, originalFirst=$originalFirst)",
  async ({ parcels, shadow, retained, columnGrants, originalFirst }) => {
  const f = await renewalPurchase(retained), d = await deps(f.subscriptionId, "succeeded");
  const held = await d.input.store.buildCycleSnapshots(d.due);
  const original = await parcel(f.orderId);
  const addSuccessor = async (sequence: number) => {
    const id = randomUUID();
    await admin.query(`INSERT INTO public.fulfillment_shipments(id,order_id,port_key,provider_type,create_idempotency_key,
      sequence_no,replaces_shipment_id,replacement_reason) VALUES($1,$2,'g7-parcels','3pl',$3,$4,$5,'lost')`,
    [id, f.orderId, `successor:${id}`, sequence, original]);
    return id;
  };
  // A split has two current parcels superseding the original.
  const earlier = parcels === "split" ? await addSuccessor(1) : null;
  let final = parcels === "split" ? await addSuccessor(2) : original;
  if (shadow) {
    await rpc("subscription_delivery_alignment_set_mode", ["shadow"], admin);
    const spine = fulfillment.createPostgresFulfillmentShipmentSpinePort(executor, { portKey: "g7-parcels" });
    await spine.raiseException({ idempotencyKey: `shadow:${original}`, shipmentId: original, reason: "provider_rejected" });
  }
  if (parcels === "replacement") final = await addSuccessor(1);
  const cases = async () => (await runtime.query<{ state: string }>(`SELECT state
    FROM public.subscription_delivery_alignment_cases WHERE predecessor_order_id=$1`, [f.orderId])).rows.map(row => row.state);
  const before = await cases();
  expect(before).toEqual(Array.from({ length: shadow ? (parcels === "split" ? 3 : 1) : 0 }, () => "shadow"));

  await resizeForRenewal(f);
  await rpc("subscription_delivery_alignment_set_mode", ["auto_align"], admin);
  let clock = now;
  const refusals: unknown[] = [];
  const mounted = binding(d, () => clock, async work => {
    try { return await transaction(work); }
    catch (error) { refusals.push(error); throw error; }
  });
  const [job] = mounted.contributions[0].schedules!;
  vi.spyOn(d.codec, "freeze").mockReturnValueOnce(held);
  expect(await job.run()).toMatchObject({ renewals: [{ status: "error", reason: "renewal_processing_failed" }] });
  expect(refusals).toMatchObject([staleClaim]);
  expect(mounted.queries.mock.calls.some(([sql]) => sql.includes("SELECT public.subscription_delivery_alignment_admit_renewal("))).toBe(false);
  expect(await cases()).toEqual(before);

  const originalDue = new Date(held.scheduledAt).toISOString();
  const deliveredAt = days(originalDue, 7), shifted = days(deliveredAt, facts.cadenceDays);
  const due = async () => (await runtime.query<{ next_cycle_at: Date }>(
    "SELECT next_cycle_at FROM public.subscriptions WHERE id=$1", [f.subscriptionId])).rows[0]!.next_cycle_at.toISOString();
  const noOldOccurrence = async () => {
    expect((await runtime.query(`SELECT EXISTS (
      SELECT FROM public.subscription_renewal_operations WHERE subscription_id=$1 AND scheduled_at=$2
      UNION ALL SELECT FROM public.subscription_cycles WHERE subscription_id=$1 AND scheduled_at=$2
    ) AS found`, [f.subscriptionId, originalDue])).rows).toEqual([{ found: false }]);
  };
  await noOldOccurrence();
  expect(d.execute).not.toHaveBeenCalled();

  const direct = columnGrants ? await columnGrantedArrivalLogin() : null;
  try {
    if (direct) {
      expect((await direct.query(`SELECT session_user, current_user,
        pg_has_role(current_user,'service_role','MEMBER') AS service_member,
        has_table_privilege('public.subscriptions','UPDATE') AS subscription_update,
        has_table_privilege('public.subscription_delivery_alignment_cases','UPDATE') AS case_update`)).rows)
        .toEqual([{ session_user: "renewal_column_arrival", current_user: "renewal_column_arrival",
          service_member: false, subscription_update: false, case_update: false }]);
      expect((await readRenewalUpgradeReport(admin)).alignment).toEqual([]);
    }
    const arrival = fulfillment.createPostgresDeliveryAlignmentPort(direct ?? executor);
    const evidence = (parcelRef: string, arrivalTime: string) =>
      ({ requestKey: `verified:${parcelRef}`, parcelRef, deliveredAt: arrivalTime, evidenceRef: `evidence:${parcelRef}` as const });
    if (earlier) {
      await arrival.recordArrival(evidence(earlier, days(deliveredAt, -1)));
      expect(await due()).toBe(originalDue);
    }
    if (originalFirst) {
      // The superseded parcel arrived later but its webhook was processed first.
      await arrival.recordArrival(evidence(original, days(deliveredAt, 1)));
      expect(await due()).toBe(originalDue);
    }
    const verified = evidence(final, deliveredAt);
    expect(await arrival.recordArrival(verified)).toMatchObject({ disposition: "aligned", nextCycleAt: shifted });
    expect(await due()).toBe(shifted);
    expect(await arrival.recordArrival(verified)).toMatchObject({ replayed: true, nextCycleAt: shifted });
    expect(await arrival.recordArrival({ ...verified, requestKey: `older:${final}`, deliveredAt: days(deliveredAt, -1) }))
      .toMatchObject({ nextCycleAt: shifted });
    expect(await due()).toBe(shifted);
    if (final !== original && !originalFirst) {
      expect((await runtime.query("SELECT delivered_at FROM public.fulfillment_shipments WHERE id=$1", [original])).rows)
        .toEqual([{ delivered_at: null }]);
      // A late report on the superseded original must not shift the replacement's schedule again.
      await arrival.recordArrival(evidence(original, days(deliveredAt, 1)));
      expect(await due()).toBe(shifted);
    }
  } finally {
    if (direct) {
      await direct.end();
      await admin.query("DROP OWNED BY renewal_column_arrival; DROP ROLE renewal_column_arrival");
    }
  }

  clock = days(deliveredAt, 1 / 1440);
  expect(await job.run()).toMatchObject({ renewals: [] });
  expect(await due()).toBe(shifted);
  await noOldOccurrence();
  expect(d.execute).not.toHaveBeenCalled();

  clock = shifted;
  expect(await job.run()).toMatchObject({ renewals: [{ status: "succeeded" }] });
  expect(await job.run()).toMatchObject({ renewals: [] });
  expect(await due()).toBe(days(shifted, facts.cadenceDays));
  await noOldOccurrence();
  expect(d.execute.mock.calls.map(([charge]) => charge.amountMinor)).toEqual([300]);
}, 30_000);

it("defers an undelivered parcel, then extends only the next cycle for genuinely past delivery, without stacking", async () => {
  const f = await active(), d = await deps(f.subscriptionId, "succeeded");
  await admin.query("SELECT public.subscription_delivery_alignment_set_mode('auto_align')");
  const shipmentId = await parcel(f.orderId);
  const aligned = { ...d.input, store: api.withNativeDeliveryAlignmentRenewalAdmission(d.input.store, executor) };
  expect(await api.runOneAutomaticSubscriptionRenewal(aligned, d.due, now)).toMatchObject({ status: "deferred" });
  expect(d.execute).not.toHaveBeenCalled();
  expect((await runtime.query("SELECT next_cycle_at FROM public.subscriptions WHERE id=$1", [f.subscriptionId])).rows[0].next_cycle_at.toISOString()).toBe(d.due.scheduledAt);
  const deliveredAt = days(d.due.scheduledAt, 7);
  expect(Date.parse(deliveredAt)).toBeLessThan(Number((await admin.query("SELECT extract(epoch FROM now())*1000 AS ms")).rows[0].ms));
  const arrival = fulfillment.createPostgresDeliveryAlignmentPort(executor), input = { requestKey: `delivery:${shipmentId}`, parcelRef: shipmentId, deliveredAt, evidenceRef: `evidence:${shipmentId}` as const };
  expect(await arrival.recordArrival(input)).toMatchObject({ disposition: "aligned", nextCycleAt: days(deliveredAt, 28) });
  const before = await allPublicRows(admin);
  expect(await arrival.recordArrival(input)).toMatchObject({ replayed: true, nextCycleAt: days(deliveredAt, 28) });
  expect(await allPublicRows(admin)).toEqual(before);
  expect(await arrival.recordArrival({ ...input, requestKey: `older-delivery:${shipmentId}`, deliveredAt: days(deliveredAt, -1) })).toMatchObject({ nextCycleAt: days(deliveredAt, 28) });
  expect((await runtime.query("SELECT status,started_at FROM public.subscriptions WHERE id=$1", [f.subscriptionId])).rows[0]).toMatchObject({ status: "active", started_at: new Date(at) });
  // No replacement confirmation is called. An undelivered replacement remains
  // an outstanding obligation in the unchanged alignment characterization.
});


it.each(["canonical", "uppercase", "compact", "braced", "grouped"] as const)("matches prepare UUIDs by value for retry and recovery (%s)", async spelling => {
  const f = await active(), d = await deps(f.subscriptionId, "declined");
  const first = await api.runOneAutomaticSubscriptionRenewal(d.input, d.due, now), store = api.createPostgresRetryStore(executor);
  const row = (await store.read(first.operationId))!, retryAt = row.nextRetryAt!;
  if (spelling === "uppercase") {
    const snapshot = await d.input.store.buildCycleSnapshots(d.due);
    expect(d.codec.withDestination!(snapshot, snapshot.orderSnapshot.shippingAddressRef!.toUpperCase())).toMatchObject({ orderSnapshot: { shippingAddressRef: snapshot.orderSnapshot.shippingAddressRef!.toUpperCase() }, pricingSnapshot: snapshot.pricingSnapshot });
    expect(() => d.codec.withDestination!(snapshot, "not-a-uuid")).toThrow();
  }
  const spell = (id: string) => spelling === "canonical" ? id : spelling === "uppercase" ? id.toUpperCase()
    : spelling === "compact" ? id.replaceAll("-", "") : spelling === "braced" ? `{${id.toUpperCase()}}`
    : id.replaceAll("-", "").match(/.{4}/g)!.join("-").toUpperCase();
  for (const id of [row.settlementIntentId, row.orderId, first.operationId]) {
    expect((await runtime.query("SELECT $1::uuid::text AS id", [spell(id)])).rows[0].id).toBe(id);
  }
  const recovery = retryDriver(d, "succeeded", retryAt), original = recovery.options;
  const retry = api.createNativeRetryDriver({ ...original,
    retryInput: (snapshot, obligation) => ({ ...original.retryInput(snapshot, obligation),
      paymentIntentId: spell(obligation.settlementIntentId), orderRef: spell(obligation.orderId) }),
  });
  expect(await retry.run(retryAt, 50)).toEqual([{ operationId: first.operationId, status: "succeeded" }]);
  expect(recovery.execute).toHaveBeenCalledTimes(1);
  expect(await store.read(first.operationId)).toMatchObject({ state: "recovered", externalAttemptSequence: 1 });
  const prepared = (await runtime.query("SELECT input FROM public.subscription_retry_receipts WHERE obligation_id=(SELECT id FROM public.subscription_retry_obligations WHERE renewal_operation_id=$1) AND kind='prepare'", [first.operationId])).rows;
  expect(prepared).toHaveLength(1);
  expect(prepared[0].input).toMatchObject({ paymentIntentId: row.settlementIntentId, orderRef: row.orderId });
  expect((await runtime.query(`SELECT
    (SELECT count(*)::integer FROM public.payment_truth_events WHERE settlement_intent_id=$1 AND outcome='captured') AS captures,
    (SELECT status FROM public.commerce_settlement_intents WHERE id=$1) AS status,
    (SELECT count(*)::integer FROM public.subscription_cycles WHERE subscription_id=$2) AS cycles`, [row.settlementIntentId, f.subscriptionId])).rows[0])
    .toEqual({ captures: 1, status: "settled", cycles: 2 });
  const before = await allPublicRows(admin);
  expect(await retry.run(retryAt, 50)).toEqual([]);
  expect(recovery.execute).toHaveBeenCalledTimes(1); expect(await allPublicRows(admin)).toEqual(before);
});

it.each(["paymentIntentId", "orderRef"] as const)("refuses an invalid retry UUID in %s without preparing or charging", async field => {
  const f = await active(), d = await deps(f.subscriptionId, "declined");
  const first = await api.runOneAutomaticSubscriptionRenewal(d.input, d.due, now), store = api.createPostgresRetryStore(executor);
  const row = (await store.read(first.operationId))!, retryAt = row.nextRetryAt!;
  const recovery = retryDriver(d, "succeeded", retryAt), original = recovery.options;
  const retry = api.createNativeRetryDriver({ ...original, retryInput: (snapshot, obligation) => ({ ...original.retryInput(snapshot, obligation), [field]: "not-a-uuid" }) });
  const before = await allPublicRows(admin);
  expect(await retry.run(retryAt, 50)).toEqual([{ operationId: first.operationId, status: "frozen_mandate_mismatch" }]);
  expect(recovery.execute).not.toHaveBeenCalled(); expect(await allPublicRows(admin)).toEqual(before);
});

it("refuses an invalid operation UUID in outcome evidence without settlement or redispatch", async () => {
  const f = await active(), d = await deps(f.subscriptionId, "declined");
  const first = await api.runOneAutomaticSubscriptionRenewal(d.input, d.due, now), store = api.createPostgresRetryStore(executor);
  const row = (await store.read(first.operationId))!, retryAt = row.nextRetryAt!;
  const recovery = retryDriver(d, "succeeded", retryAt), original = recovery.options;
  const retry = api.createNativeRetryDriver({ ...original, payments: { ...original.payments,
    readOutcome: async (prepared, snapshot) => ({ ...await original.payments.readOutcome(prepared, snapshot), operationId: "not-a-uuid" }) } });
  expect(await retry.run(retryAt, 50)).toEqual([{ operationId: first.operationId, status: "awaiting_provider" }]);
  expect(recovery.execute).toHaveBeenCalledTimes(1);
  expect(await store.read(first.operationId)).toMatchObject({ state: "prepared" });
  expect((await runtime.query("SELECT status FROM public.commerce_settlement_intents WHERE id=$1", [row.settlementIntentId])).rows[0].status).toBe("failed");
  const readbackAt = new Date(Date.parse(retryAt) + 30_000).toISOString();
  // The scheduler advances while the observed provider event keeps its time.
  const next = retryDriver(d, "succeeded", retryAt);
  expect(await next.driver.run(retryAt, 50)).toEqual([]);
  expect(await next.driver.run(readbackAt, 50)).toEqual([{ operationId: first.operationId, status: "succeeded" }]);
  expect(next.execute).not.toHaveBeenCalled();
});

it.each(["declined", "succeeded"] as const)("runs the 96-hour slot only after retry two fails on a 24/48/96-hour ladder (%s)", async outcome => {
  const f = await active(), d = await deps(f.subscriptionId, "declined");
  const retryCadence = { backoffHours: [24, 48, 96] };
  const failed = retryDriver(d, "declined", days(now, 1));
  const options = { ...failed.options, retryCadence };
  const mounted = binding(d, () => now, transaction, runtime, options);
  expect(await mounted.services.run()).toMatchObject({ renewals: [{ status: "refused" }] });
  const operationId = (await runtime.query("SELECT id FROM public.subscription_renewal_operations WHERE subscription_id=$1",
    [f.subscriptionId])).rows[0].id;
  const store = api.createPostgresRetryStore(executor, retryCadence);
  const due = async () => new Date((await store.read(operationId))!.nextRetryAt!).toISOString();
  expect(await due()).toBe(days(now, 1));
  expect(await api.createNativeRetryDriver(options).run(days(now, 1), 50)).toEqual([{ operationId, status: "refused" }]);
  expect(failed.execute).toHaveBeenCalledTimes(1);
  expect(await due()).toBe(days(now, 3));
  const recovered = retryDriver(d, outcome, days(now, 3));
  const driver = api.createNativeRetryDriver({ ...recovered.options, retryCadence });
  if (outcome === "declined") {
    expect(await driver.run(days(now, 3), 50)).toEqual([{ operationId, status: "refused" }]);
    expect(await due()).toBe(days(now, 7));
    const last = retryDriver(d, "declined", days(now, 7));
    const finalDriver = api.createNativeRetryDriver({ ...last.options, retryCadence });
    expect(await finalDriver.run(days(now, 6), 50)).toEqual([]);
    expect(await finalDriver.run(days(now, 7), 50)).toEqual([{ operationId, status: "refused" }]);
    expect(last.execute).toHaveBeenCalledTimes(1);
    expect((await store.read(operationId))!.nextRetryAt).toBeNull();
    return;
  }
  expect(await driver.run(days(now, 2), 50)).toEqual([]);
  expect(await driver.run(days(now, 3), 50)).toEqual([{ operationId, status: "succeeded" }]);
  expect(await store.read(operationId)).toMatchObject({ state: "recovered", externalAttemptSequence: 2, nextRetryAt: null });
  const after = await allPublicRows(admin);
  expect(await driver.run(days(now, 7), 50)).toEqual([]);
  expect(recovered.execute).toHaveBeenCalledTimes(1);
  expect(await allPublicRows(admin)).toEqual(after);
});

it("exhausts the real retry ladder without pausing, refuses unhealthy recovery, and authorizes only after bounded method repair", async () => {
  const f = await active(), d = await deps(f.subscriptionId, "declined");
  const result = await api.runOneAutomaticSubscriptionRenewal(d.input, d.due, now);
  const store = api.createPostgresRetryStore(executor);
  for (let sequence = 1; sequence <= 3; sequence++) {
    const row = (await store.read(result.operationId))!;
    const r = retryDriver(d, "declined", row.nextRetryAt!);
    expect(await r.driver.run(row.nextRetryAt!, 50)).toEqual([{ operationId: result.operationId, status: "refused" }]);
    expect(r.execute).toHaveBeenCalledTimes(1);
  }
  const exhausted = (await store.read(result.operationId))!;
  expect(exhausted).toMatchObject({ state: "waiting", retryAttempt: 4, nextRetryAt: null });
  expect((await runtime.query("SELECT status,next_retry_at,expired_at FROM public.subscription_dunning_cases WHERE id=$1", [exhausted.caseId])).rows)
    .toEqual([{ status: "open", next_retry_at: null, expired_at: null }]);
  expect((await runtime.query("SELECT status FROM public.subscriptions WHERE id=$1", [f.subscriptionId])).rows[0].status).toBe("active");
  const beforeExhausted = await allPublicRows(admin), noMore = retryDriver(d, "declined", days(now, 50));
  expect(await noMore.driver.run(days(now, 50), 50)).toEqual([]); expect(noMore.execute).not.toHaveBeenCalled();
  expect(await allPublicRows(admin)).toEqual(beforeExhausted);
  const writer = api.createPostgresPurchaseRenewalWriter(executor);
  await writer.transitionMethod({ subscriptionId: f.subscriptionId, eventKey: `missing:${f.subscriptionId}`, expectedState: "healthy", healthState: "method_missing", methodRef: facts.methodRef, evidenceRef: "sandbox-missing" });
  const liveNow = (await admin.query("SELECT now() AS now")).rows[0].now.toISOString();
  const tokenHash = randomUUID().replaceAll("-", "").repeat(2);
  expect(await rpc("dunning_lifecycle_issue_recovery_token", [exhausted.caseId, tokenHash, days(liveNow, 2)])).toMatchObject({ issued: true });
  const token = (await runtime.query("SELECT id FROM public.commerce_checkout_recovery_tokens WHERE token_hash=$1", [tokenHash])).rows[0].id;
  const beforeUnhealthy = await allPublicRows(admin);
  await expect(store.authorizeRecovery(result.operationId, token, facts.methodRef, "fresh-sandbox-evidence", liveNow)).rejects.toMatchObject({ code: "22023" });
  expect(await allPublicRows(admin)).toEqual(beforeUnhealthy);
  await writer.transitionMethod({ subscriptionId: f.subscriptionId, eventKey: `repaired:${f.subscriptionId}`, expectedState: "method_missing", healthState: "healthy", methodRef: facts.methodRef, evidenceRef: "fresh-sandbox-evidence" });
  expect(await writer.readMethod(f.subscriptionId)).toMatchObject({ healthState: "healthy", evidenceRef: "fresh-sandbox-evidence" });
  const auth = await store.authorizeRecovery(result.operationId, token, facts.methodRef, "fresh-sandbox-evidence", liveNow);
  expect(await store.authorizeRecovery(result.operationId, token, facts.methodRef, "fresh-sandbox-evidence", liveNow)).toEqual(auth);
  await expect(store.authorizeRecovery(result.operationId, token, "changed", "fresh-sandbox-evidence", liveNow)).rejects.toMatchObject({ code: "23505" });
  await store.scheduleRecovery(result.operationId, `schedule:${result.operationId}`, String(auth.id), liveNow);
  const recovery = retryDriver(d, "succeeded", liveNow);
  expect(await recovery.driver.run(liveNow, 50)).toEqual([{ operationId: result.operationId, status: "succeeded" }]);
  expect(recovery.execute).toHaveBeenCalledTimes(1);
  expect(await store.read(result.operationId)).toMatchObject({ state: "recovered", retryAttempt: 4 });
  expect((await runtime.query("SELECT consumed_at FROM public.subscription_retry_recovery_authorizations WHERE id=$1", [auth.id])).rows[0].consumed_at).not.toBeNull();
  expect((await runtime.query("SELECT revoked_at FROM public.commerce_checkout_recovery_tokens WHERE id=$1", [token])).rows[0].revoked_at).not.toBeNull();
});

it("never redispatches an ambiguous prepared retry, accepts matching late evidence, and extends by eleven whole past days once", async () => {
  const f = await active(), d = await deps(f.subscriptionId, "declined");
  const first = await api.runOneAutomaticSubscriptionRenewal(d.input, d.due, now), store = api.createPostgresRetryStore(executor);
  const row = (await store.read(first.operationId))!, retryAt = row.nextRetryAt!;
  const refusedBefore = await allPublicRows(admin), wrongMethod = retryDriver(d, "ambiguous", retryAt, "changed-method");
  expect(await wrongMethod.driver.run(retryAt, 50)).toEqual([{ operationId: first.operationId, status: "frozen_mandate_mismatch" }]);
  expect(wrongMethod.execute).not.toHaveBeenCalled(); expect(await allPublicRows(admin)).toEqual(refusedBefore);
  const pending = retryDriver(d, "ambiguous", retryAt);
  const dispatchEntered = signal(), allowDispatch = signal();
  const initialRead = vi.fn(pending.options.payments.readOutcome);
  const dispatching = api.createNativeRetryDriver({ ...pending.options, population: "retry-dispatch-witness", payments: {
    ...pending.options.payments, readOutcome: initialRead, async execute(input) {
      dispatchEntered.resolve();
      await allowDispatch.promise;
      return pending.execute(input);
    },
  } }).run(retryAt, 50);
  const afterContentionAt = new Date(Date.parse(retryAt) + 30_000).toISOString();
  const afterContention = retryDriver(d, "ambiguous", afterContentionAt);
  const contenderRead = vi.fn(afterContention.options.payments.readOutcome);
  const contender = api.createNativeRetryDriver({ ...afterContention.options, population: "retry-poll-witness",
    payments: { ...afterContention.options.payments, readOutcome: contenderRead } });
  try {
    await Promise.race([dispatchEntered.promise, dispatching.then(() => { throw new Error("retry_finished_before_dispatch_barrier"); })]);
    expect(await store.read(first.operationId)).toMatchObject({ state: "prepared", externalAttemptSequence: 1 });
    await runtime.query("SELECT id FROM public.subscription_retry_obligations WHERE renewal_operation_id=$1 FOR UPDATE NOWAIT", [first.operationId]);
    expect(await contender.run(retryAt, 50)).toEqual([]);
    expect(contenderRead).not.toHaveBeenCalled();
    expect(initialRead).not.toHaveBeenCalled();
  } finally {
    allowDispatch.resolve();
    await dispatching;
  }
  expect(await dispatching).toEqual([{ operationId: first.operationId, status: "awaiting_provider" }]);
  expect(pending.execute).toHaveBeenCalledTimes(1);
  expect(initialRead).toHaveBeenCalledTimes(1);
  expect(await contender.run(retryAt, 50)).toEqual([]);
  expect(await contender.run(afterContentionAt, 50)).toEqual([{ operationId: first.operationId, status: "awaiting_provider" }]);
  expect(await contender.run(afterContentionAt, 50)).toEqual([]);
  expect(contenderRead).toHaveBeenCalledTimes(1);
  expect(afterContention.execute).not.toHaveBeenCalled();
  const prepared = (await runtime.query("SELECT receipt_key,input,result FROM public.subscription_retry_receipts WHERE obligation_id=(SELECT id FROM public.subscription_retry_obligations WHERE renewal_operation_id=$1) AND kind='prepare'", [first.operationId])).rows[0];
  await expect(store.prepare(first.operationId, `other-key:${first.operationId}`, prepared.input, days(retryAt, 1))).rejects.toThrow("ambiguous");
  await expect(store.prepare(first.operationId, prepared.receipt_key, { ...prepared.input, paymentMethodRef: "changed" }, retryAt)).rejects.toMatchObject({ code: "23505" });
  await restartDatabase();
  expect(await freshRetryReadback(first.operationId, days(retryAt, 1))).toEqual({ results: [{ operationId: first.operationId, status: "awaiting_provider" }], executions: 0, reads: 1 });
  // New driver instances skip an already polled generation until its persisted deadline.
  const before = await allPublicRows(admin);
  for (let n = 0; n < 2; n++) {
    const restarted = retryDriver(d, "ambiguous", days(retryAt, 1));
    expect(await restarted.driver.run(days(retryAt, 1), 50)).toEqual([]);
    expect(restarted.execute).not.toHaveBeenCalled();
  }
  expect(await allPublicRows(admin)).toEqual(before);
  const recoveredAt = days(d.due.scheduledAt, 11.25);
  expect(Date.parse(recoveredAt)).toBeLessThan(Date.now());
  const recovery = retryDriver(d, "succeeded", recoveredAt);
  expect(await recovery.driver.run(recoveredAt, 50)).toEqual([{ operationId: first.operationId, status: "succeeded" }]);
  expect(recovery.execute).not.toHaveBeenCalled();
  const expected = days(d.due.scheduledAt, 28 + 11);
  expect((await runtime.query("SELECT next_cycle_at,status FROM public.subscriptions WHERE id=$1", [f.subscriptionId])).rows[0]).toEqual({ next_cycle_at: new Date(expected), status: "active" });
  const paid = await allPublicRows(admin);
  expect(await retryDriver(d, "succeeded", recoveredAt).driver.run(days(recoveredAt, 1), 50)).toEqual([]);
  expect(await allPublicRows(admin)).toEqual(paid);
  expect((await runtime.query("SELECT count(*)::integer AS n FROM public.subscription_cycles WHERE subscription_id=$1", [f.subscriptionId])).rows[0].n).toBe(2);
}, 15_000);


it("retains protected admission after mode rollback, then resumes the same frozen schedule only after actual arrival", async () => {
  const f = await active(), d = await deps(f.subscriptionId, "succeeded", days(now, 8));
  await admin.query("SELECT public.subscription_delivery_alignment_set_mode('protect')");
  const shipmentId = await parcel(f.orderId), input = { ...d.input, store: api.withNativeDeliveryAlignmentRenewalAdmission(d.input.store, executor) };
  expect(await api.runOneAutomaticSubscriptionRenewal(input, d.due, now)).toMatchObject({ status: "deferred" });
  const original = (await input.store.readRenewal(d.codec.identity(await input.store.buildCycleSnapshots(d.due))))!;
  await admin.query("SELECT public.subscription_delivery_alignment_set_mode('off')");
  expect(await api.runOneAutomaticSubscriptionRenewal(input, d.due, later)).toMatchObject({ status: "deferred" });
  expect(d.execute).not.toHaveBeenCalled();
  await fulfillment.createPostgresDeliveryAlignmentPort(executor).recordArrival({ requestKey: `protect-arrival:${shipmentId}`, parcelRef: shipmentId,
    deliveredAt: days(d.due.scheduledAt, 7), evidenceRef: `evidence:${shipmentId}` });
  expect((await runtime.query("SELECT state FROM public.subscription_delivery_alignment_cases WHERE subscription_id=$1", [f.subscriptionId])).rows).toEqual([{ state: "released" }]);
  expect((await runtime.query("SELECT next_cycle_at FROM public.subscriptions WHERE id=$1", [f.subscriptionId])).rows[0].next_cycle_at.toISOString()).toBe(d.due.scheduledAt);
  const resumed = await api.runOneAutomaticSubscriptionRenewal(input, d.due, days(later, 8));
  expect(resumed).toMatchObject({ status: "succeeded", operationId: original.operationId });
  expect((await input.store.readRenewal(original.identityKey))!.cycleSnapshot).toEqual(original.cycleSnapshot);
  expect(d.execute).toHaveBeenCalledTimes(1);
});


it("forwards the payment owner's captured observation into the real recovery writer", async () => {
  const f = await active(), d = await deps(f.subscriptionId, "declined");
  const first = await api.runOneAutomaticSubscriptionRenewal(d.input, d.due, now);
  const store = api.createPostgresRetryStore(executor), row = (await store.read(first.operationId))!;
  const recoveredAt = row.nextRetryAt!, recovery = retryDriver(d, "succeeded", recoveredAt);
  let sourceEvidence: Awaited<ReturnType<NativeRetryDriverOptions["payments"]["readOutcome"]>>["sourceEvidence"];
  const read = recovery.options.payments.readOutcome;
  recovery.options.payments.readOutcome = async (...input) => {
    const result = await read(...input); sourceEvidence = result.sourceEvidence; return result;
  };
  expect(await recovery.driver.run(recoveredAt, 50)).toEqual([{ operationId: first.operationId, status: "succeeded" }]);
  expect(recovery.execute).toHaveBeenCalledTimes(1);
  const receipt = (await runtime.query(`SELECT receipt_key,input FROM public.subscription_retry_receipts
    WHERE obligation_id=(SELECT id FROM public.subscription_retry_obligations WHERE renewal_operation_id=$1) AND kind='recovery'`, [first.operationId])).rows[0];
  expect(receipt.input).toMatchObject({ ...sourceEvidence, evidenceKey: `sandbox:${sourceEvidence!.sourceReference}` });
  const before = await allPublicRows(admin);
  await store.recordRecovery(first.operationId, receipt.receipt_key, receipt.input);
  await expect(store.recordRecovery(first.operationId, receipt.receipt_key, { ...receipt.input, attemptRef: randomUUID() })).rejects.toMatchObject({ code: "23505" });
  expect(await allPublicRows(admin)).toEqual(before);
});

it("does not report retry-driver success when capture is retained for review after OMS cancellation", async () => {
  const f = await active(), d = await deps(f.subscriptionId, "declined");
  const first = await api.runOneAutomaticSubscriptionRenewal(d.input, d.due, now);
  const row = (await api.createPostgresRetryStore(executor).read(first.operationId))!;
  const operator = randomUUID();
  await admin.query("INSERT INTO public.commerce_operators(id,label) VALUES($1,'Synthetic operator')", [operator]);
  const recovery = retryDriver(d, "succeeded", row.nextRetryAt!), read = recovery.options.payments.readOutcome;
  let counter: number | undefined;
  recovery.options.payments.readOutcome = async (...input) => {
    const attempt = await payments.createPostgresSandboxPaymentSimulator(executor, {
      dunningTemplateSlug: "failed", recoveryUrlPath: "/recover", recoveryTemplateSlug: "recovered"
    }).readAttempt({ settlementIntentId: row.settlementIntentId! });
    // Accept cancellation on terminal unpaid work before the provider's late capture.
    await rpc("payment_simulator_record_observation", [attempt!.id, `expired:${attempt!.id}`, "e".repeat(64), "expired", row.nextRetryAt!]);
    await createPostgresCommerceOmsPort(executor).cancelOrder({ idempotencyKey: `cancel:${row.orderId}`, orderId: row.orderId, reason: "synthetic cancellation", actorUserId: operator });
    counter = Number((await runtime.query("SELECT next_cycle_number FROM public.subscription_renewal_terms WHERE subscription_id=$1", [f.subscriptionId])).rows[0].next_cycle_number);
    return read(...input);
  };
  expect(await recovery.driver.run(row.nextRetryAt!, 50)).toEqual([{ operationId: first.operationId, status: "error" }]);
  expect((await runtime.query("SELECT next_cycle_number FROM public.subscription_renewal_terms WHERE subscription_id=$1", [f.subscriptionId])).rows[0].next_cycle_number).toBe(counter);
  expect((await api.createPostgresRetryStore(executor).read(first.operationId))!.state).toBe("prepared");
  expect((await runtime.query("SELECT kind FROM public.subscription_retry_receipts WHERE obligation_id=(SELECT id FROM public.subscription_retry_obligations WHERE renewal_operation_id=$1) AND kind='recovery'", [first.operationId])).rows).toEqual([]);
  expect((await runtime.query("SELECT review_required_at IS NOT NULL AS review,settlement_transition_id FROM public.payment_truth_events WHERE settlement_intent_id=$1 AND outcome='captured'", [row.settlementIntentId])).rows).toEqual([{ review: true, settlement_transition_id: null }]);
});

it("captures populated retry, token, destination and draft rows, restores cleanly, completes a pending duty and continues", async () => {
  const f = await active(), d = await deps(f.subscriptionId, "declined");
  const first = await api.runOneAutomaticSubscriptionRenewal(d.input, d.due, now);
  const store = api.createPostgresRetryStore(executor), row = (await store.read(first.operationId))!;
  const liveNow = (await admin.query("SELECT now() AS now")).rows[0].now.toISOString();
  const tokenHash = randomUUID().replaceAll("-", "").repeat(2);
  expect(await rpc("dunning_lifecycle_issue_recovery_token", [row.caseId, tokenHash, days(liveNow, 2)])).toMatchObject({ issued: true });
  const token = (await runtime.query("SELECT id FROM public.commerce_checkout_recovery_tokens WHERE token_hash=$1", [tokenHash])).rows[0].id;
  const authorization = await store.authorizeRecovery(first.operationId, token, facts.methodRef, facts.methodEvidenceRef, liveNow);
  await store.scheduleRecovery(first.operationId, `transfer-recovery:${first.operationId}`, String(authorization.id), liveNow);
  const pending = retryDriver(d, "ambiguous", liveNow);
  expect(await pending.driver.run(liveNow, 50)).toEqual([{ operationId: first.operationId, status: "awaiting_provider" }]);
  expect(pending.execute).toHaveBeenCalledTimes(1);
  const next = await active(), waiting = await deps(next.subscriptionId, "succeeded");
  await stock(0);
  await binding(waiting, () => now).services.run();
  const tables = ["subscription_retry_obligations", "subscription_retry_receipts", "subscription_retry_recovery_authorizations",
    "commerce_checkout_recovery_tokens", "subscription_stock_wait_cases", "subscription_dunning_cases", "subscription_dunning_notifications"];
  for (const table of tables) expect(Number((await runtime.query(`SELECT count(*) AS n FROM public.${table}`)).rows[0].n)).toBeGreaterThan(0);
  const receipts = (await admin.query("SELECT response_payload FROM public.commerce_order_draft_receipts")).rows;
  expect(receipts.length).toBeGreaterThan(0);
  expect(receipts.every(row => row.response_payload.orderDraft.quoteSnapshot)).toBe(true);
  expect(Number((await admin.query("SELECT count(*) AS n FROM public.fulfillment_stock_operations")).rows[0].n)).toBeGreaterThan(0);
  const profile = new Set<string>(connectedNativeStoreTables), outside: string[] = [];
  const relations = (await admin.query("SELECT tablename FROM pg_tables WHERE schemaname='public' ORDER BY tablename")).rows;
  for (const { tablename } of relations) {
    if (profile.has(tablename) || tablename === "platform_schema_migrations" || tablename === requiredPrivacyDeclarationTable
      || tablename === "subscription_retry_readback_leases" || tablename === "subscription_retry_queue_turns"
      || tablename === "subscription_retry_prepared_escalations") continue;
    const identifier = String(tablename).replaceAll('"', '""');
    if ((await admin.query(`SELECT 1 FROM public."${identifier}" LIMIT 1`)).rows.length) outside.push(tablename);
  }
  expect(outside).toEqual([]);
  await stock(1000);
  const pendingPurchase = await purchase();
  const fault = { async query(sql: string, args?: unknown[]) {
    if (sql.includes("subscription_complete_renewal_attachment")) throw new Error("synthetic_completion_unavailable");
    return executor.query(sql, args);
  } };
  const duty = await api.activateNativePurchaseWithRenewal(fault, { ...pendingPurchase, facts });
  expect(duty.renewalAttachment).toBe("pending");
  const before = await allPublicRows(admin), packet = await captureStore(admin, "public-renewal-source");
  expect(packet.requiredPrivacyContributorIds).toEqual(await readPrivacyDeclarationCensus(admin));
  for (const table of ["subscription_retry_readback_leases","subscription_retry_queue_turns"]) {
    expect(packet.outsideProfileCensus).toContainEqual(expect.objectContaining({
      relation: `public.${table}`, disposition: "rebuildable",
    }));
  }
  expect(await allPublicRows(admin)).toEqual(before);
  for (const table of [...tables, "commerce_destinations", "commerce_destination_bindings", "commerce_order_draft_receipts"]) {
    const index = packet.owned.findIndex(relation => relation.table === table), relation = packet.owned[index]!;
    expect(relation.rows.length).toBeGreaterThan(0);
    const prior = [...packet.compatible.tables, ...packet.owned.slice(0, index)];
    const rows = prior.reduce((n, row) => n + row.rows.length, 0) + relation.rows.length;
    const bytes = [...prior, relation].reduce((n, row) => n + row.rows.reduce((sum, value) => sum + Buffer.byteLength(value), 0), 0);
    await expect(captureStore(admin, "renewal-row-bound", { maximumRows: rows - 1, maximumBytes: 64 * 1024 * 1024 })).rejects.toMatchObject({ code: "limit_exceeded", table });
    await expect(captureStore(admin, "renewal-byte-bound", { maximumRows: 10000, maximumBytes: bytes - 1 })).rejects.toMatchObject({ code: "limit_exceeded", table });
  }
  await withRestoredStore(packet, async target => {
    for (const table of tables) expect((await target.runtime.query(`SELECT count(*) AS n FROM public.${table}`)).rows)
      .toEqual((await runtime.query(`SELECT count(*) AS n FROM public.${table}`)).rows);
    expect((await target.runtime.query("SELECT token_hash FROM public.commerce_checkout_recovery_tokens WHERE id=$1", [token])).rows[0].token_hash).toBe(tokenHash);
    const recovered = retryDriver(d, "succeeded", liveNow, facts.methodRef, { executor: target.runtime, transaction: target.transaction });
    expect(await recovered.driver.run(liveNow, 50)).toContainEqual({ operationId: first.operationId, status: "succeeded" });
    expect(recovered.execute).not.toHaveBeenCalled();
    await api.createPostgresPurchaseRenewalWriter(target.runtime).complete(pendingPurchase.orderId);
    const codec = api.createNativeRenewalCodec(), store = api.createPostgresRenewalStore(target.runtime, codec, target.transaction);
    const due = (await store.listDue(500, now)).find(row => row.subscriptionId === duty.activation.subscriptionId)!;
    expect(due).toBeDefined();
    const lifecycle = api.createPostgresRetryLifecycleBinding({ executor: target.runtime, withTransaction: target.transaction,
      settlement: db => settlement(codec, db), correlate: wire => codec.decode(wire).cycle, failureTemplate: "failed", recoveryPath: "/recover" });
    const rail = api.createPostgresSandboxRenewalRail(target.runtime, { scenario: "succeeded", now: () => now }), execute = vi.spyOn(rail, "execute");
    const input = { ...d.input, store, settlement: lifecycle.settlement, failureHandoff: lifecycle.failureHandoff,
      inventory: inventory.createPostgresRenewalReservationPort(target.runtime), paymentRails: { resolve: () => rail } };
    expect(await api.runOneAutomaticSubscriptionRenewal(input, due, now)).toMatchObject({ status: "succeeded" });
    expect(execute).toHaveBeenCalledTimes(1);
    const paid = await allPublicRows(target.owner);
    expect(await api.runOneAutomaticSubscriptionRenewal(input, due, later)).toMatchObject({ status: "terminal_replay" });
    expect(execute).toHaveBeenCalledTimes(1); expect(await allPublicRows(target.owner)).toEqual(paid);
    const address = await destinations.createPostgresDestinationPort(target.runtime).read("subscription", due.subscriptionId);
    expect((await store.readRenewal(codec.identity(await store.buildCycleSnapshots(due))))!.cycleSnapshot.orderSnapshot.shippingAddressRef).toBe(address.destinationId);
  });
}, 95_000);

it("views the current and pinned shipment destination without writes or waiting for dispatch locks", async () => {
  const f = await active(), shipmentId = await parcel(f.orderId);
  const expected = await destinations.createPostgresDestinationPort(executor).read("order", f.orderId);
  for (const pinned of [false, true]) {
    if (pinned) await destinations.createPostgresDestinationPort(executor).read("shipment", shipmentId);
    const before = await allPublicRows(admin), holder = await admin.connect(), reader = await runtime.connect();
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [`native-dispatch|${shipmentId}`]);
      await holder.query("SELECT id FROM public.fulfillment_shipments WHERE id=$1 FOR UPDATE", [shipmentId]);
      await reader.query("BEGIN READ ONLY"); await reader.query("SET LOCAL statement_timeout='500ms'");
      const result = (await reader.query("SELECT public.commerce_view_shipment_destination($1::uuid) AS value", [shipmentId])).rows[0].value;
      expect(result).toEqual({ ...expected, pinned });
      await reader.query("COMMIT");
    } finally { await reader.query("ROLLBACK"); reader.release(); await holder.query("ROLLBACK"); holder.release(); }
    expect(await allPublicRows(admin)).toEqual(before);
  }
  await expect(rpc("commerce_view_shipment_destination", [null])).rejects.toMatchObject({ code: "22023", message: "commerce_destination_invalid_scope" });
  await expect(rpc("commerce_view_shipment_destination", [randomUUID()])).rejects.toMatchObject({ code: "22023", message: "commerce_destination_parent_missing" });
});

it("settles one destination-bound sub-millisecond cycle and replays without another charge or cycle", async () => {
  const paidAt = at.replace(/\.\d{3}Z$/, ".123456Z"), f = await purchase(true, true, paidAt);
  const activated = await api.activateNativePurchaseWithRenewal(executor, { ...f, facts });
  expect(activated.renewalAttachment).toBe("complete");
  const subscriptionId = String(activated.activation.subscriptionId), d = await deps(subscriptionId, "succeeded");
  expect(d.due.scheduledAt).toMatch(/\.123456Z$/);
  const snapshot = await d.input.store.buildCycleSnapshots(d.due);
  expect(snapshot.scheduledAt).toBe(d.due.scheduledAt); expect(snapshot.scheduledInstant).toBe(Date.parse(snapshot.scheduledAt));
  const results = await Promise.all([api.runOneAutomaticSubscriptionRenewal(d.input, d.due, now),
    api.runOneAutomaticSubscriptionRenewal(d.input, d.due, now)]);
  const result = results.find(row => row.status === "succeeded")!;
  expect(result).toBeDefined(); expect(results.every(row => ["succeeded", "lease_active", "terminal_replay"].includes(row.status))).toBe(true);
  expect(d.execute).toHaveBeenCalledTimes(1);
  const read = (await d.input.store.readRenewal(result.identityKey))!;
  expect(read.claimGeneration).toBe(1); expect(read.cycleSnapshot.scheduledAt).toBe(snapshot.scheduledAt);
  const destination = await destinations.createPostgresDestinationPort(executor).read("subscription", subscriptionId);
  expect(read.cycleSnapshot.orderSnapshot.shippingAddressRef).toBe(destination.destinationId);
  expect(read.cycleSnapshot.orderSnapshot.shippingQuoteRef).toEqual({ kind: "zero_shipping", shippingAmountMinor: 0 });
  expect((await runtime.query("SELECT count(*)::integer AS n FROM public.subscription_renewal_operations WHERE subscription_id=$1", [subscriptionId])).rows[0].n).toBe(1);
  expect((await runtime.query("SELECT count(*)::integer AS n FROM public.subscription_cycles WHERE subscription_id=$1", [subscriptionId])).rows[0].n).toBe(2);
  const before = await allPublicRows(admin);
  expect(await api.runOneAutomaticSubscriptionRenewal(d.input, d.due, later)).toMatchObject({ status: "terminal_replay", operationId: result.operationId });
  expect(d.execute).toHaveBeenCalledTimes(1); expect(await allPublicRows(admin)).toEqual(before);
});

it("refuses a non-zero renewal shipping amount through the restricted purchase writer", async () => {
  const f = await purchase(), before = await allPublicRows(admin);
  await expect(api.createPostgresPurchaseRenewalWriter(executor).register(f.orderId,
    { ...facts, shippingAmountMinor: 1 } as unknown as NativeRenewalPurchaseFacts)).rejects.toMatchObject({ code: "22023" });
  expect(await allPublicRows(admin)).toEqual(before);
});

// Two-session witness measured 1.2 s solo before repair; allow 30 s under load.
it("locks the subscription before prepare so a concurrent claim creates one artifact set", async () => {
  const f = await active(), d = await deps(f.subscriptionId, "succeeded");
  const snapshot = await d.input.store.buildCycleSnapshots(d.due);
  const claim = await d.input.store.claimDue({ snapshot, workerId: "lock-order", now });
  expect((await inventory.createPostgresRenewalReservationPort(executor).reserve({
    operationId: claim.operationId, claimToken: claim.claimToken, now,
  })).reserved).toBe(true);
  const operation = (await d.input.store.readRenewal(d.codec.identity(snapshot)))!;
  const before = await allPublicRows(admin), a = await runtime.connect(), b = await runtime.connect();
  const run = async (db: typeof a, sql: string, values: unknown[]) => {
    try {
      const result = (await db.query(sql, values)).rows[0].result;
      await db.query("COMMIT"); return { result, code: null };
    } catch (error) {
      await db.query("ROLLBACK"); return { result: null, code: (error as { code: string }).code };
    }
  };
  try {
    await a.query("BEGIN"); await b.query("BEGIN");
    await a.query("SELECT id FROM public.subscriptions WHERE id=$1 FOR UPDATE", [f.subscriptionId]);
    const aPid = Number((await a.query("SELECT pg_backend_pid() AS pid")).rows[0].pid);
    const bPid = Number((await b.query("SELECT pg_backend_pid() AS pid")).rows[0].pid);
    const preparation = run(b, "SELECT public.commerce_prepare_subscription_renewal($1::uuid,$2::uuid,$3::timestamptz) AS result",
      [claim.operationId, claim.claimToken, now]);
    let blockers: number[] = [];
    for (let n = 0; n < 500; n++) {
      blockers = (await a.query("SELECT pg_blocking_pids($1) AS pids", [bPid])).rows[0].pids;
      if (blockers.includes(aPid)) break;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    expect(blockers).toContain(aPid);
    // B is blocked by A's subscription lock; B must not already own the operation.
    await a.query("SAVEPOINT operation_probe");
    let operationAvailable = true;
    try { await a.query("SELECT id FROM public.subscription_renewal_operations WHERE id=$1 FOR UPDATE NOWAIT", [claim.operationId]); }
    catch (error) {
      expect(error).toMatchObject({ code: "55P03" }); operationAvailable = false;
      await a.query("ROLLBACK TO SAVEPOINT operation_probe");
    }
    const reclaim = run(a, "SELECT public.subscription_claim_due_renewal($1::text,$2::text,$3::jsonb,'lock-order',300,$4::timestamptz) AS result",
      [operation.identityKey, operation.operationFingerprint, JSON.stringify(d.codec.encode(operation.cycleSnapshot)), now]);
    const [prepared, replay] = await Promise.all([preparation, reclaim]);
    console.log(JSON.stringify({ witness: "renewal-lock-order", operationAvailable, codes: [prepared.code, replay.code] }));
    expect([prepared.code, replay.code]).toEqual([null, null]);
    expect(operationAvailable).toBe(true);
    expect(prepared.result).toMatchObject({ replayed: false, state: "attempt_prepared" });
    expect(replay.result).toMatchObject({ acquired: false, replayed: true });
    for (const table of ["subscription_cycles", "commerce_orders", "commerce_settlement_intents"]) {
      expect((await runtime.query(`SELECT count(*)::integer AS n FROM public.${table} WHERE renewal_operation_id=$1`, [claim.operationId])).rows[0].n).toBe(1);
    }
    const after = await allPublicRows(admin);
    for (const table of Object.keys(before).filter(table => /^(payment_|subscription_delivery_|subscription_method|subscriptions$)/.test(table))) {
      expect(after[table]).toEqual(before[table]);
    }
    expect(d.execute).not.toHaveBeenCalled();
    expect(await rpc("commerce_prepare_subscription_renewal", [claim.operationId, claim.claimToken, now])).toMatchObject({ replayed: true });
    expect(await allPublicRows(admin)).toEqual(after);
    await expect(rpc("commerce_prepare_subscription_renewal", [randomUUID(), claim.claimToken, now]))
      .rejects.toMatchObject({ code: "22023", message: "commerce_renewal_operation_not_found" });
    expect(await allPublicRows(admin)).toEqual(after);
  } finally {
    await a.query("ROLLBACK"); await b.query("ROLLBACK"); a.release(); b.release();
  }
}, 30_000);

// Real two-session admission refusals are subsecond; allow 30 s for installed-consumer work.
it.each(["generic", "native"] as const)("keeps %s reservation busy retryable without charge, dunning, terminal outcome or message", async path => {
  const f = await active(), d = await deps(f.subscriptionId, "succeeded"), a = await runtime.connect();
  let clock = now;
  const b = binding(d, () => clock);
  const effects = async () => {
    const rows = await allPublicRows(admin);
    // Claim is a durable retry obligation; every other public row must stay identical on busy.
    delete rows.subscription_renewal_operations;
    return rows;
  };
  let before = await effects();
  try {
    if (path === "generic") {
      await a.query("BEGIN"); await a.query("SELECT pg_advisory_xact_lock(846832106,1)");
      await expect(api.runOneAutomaticSubscriptionRenewal(d.input, d.due, now))
        .rejects.toMatchObject({ code: "55P03", message: "inventory_admission_busy" });
      await a.query("ROLLBACK");
    } else {
      // Enter contention only at reservation, after the batch's expiry and claim steps.
      b.queries.mockImplementation(async (sql, values) => {
        if (!sql.includes("public.subscription_stock_wait_admit(")) return executor.query(sql, values);
        const atReservation = await effects();
        console.info("busy witness pre-reservation maintenance", Object.keys(before).filter(key => JSON.stringify(before[key]) !== JSON.stringify(atReservation[key])));
        before = atReservation; // Batch discovery may close earlier, cancelled stock-wait cases.
        await a.query("BEGIN"); await a.query("SELECT pg_advisory_xact_lock(846832106,1)");
        try { return await executor.query(sql, values); }
        finally { await a.query("ROLLBACK"); }
      });
      expect(await b.services.run()).toEqual({ retries: [], renewals: [] });
      b.queries.mockImplementation(executor.query);
    }
    expect(d.execute).not.toHaveBeenCalled();
    expect(await effects()).toEqual(before);
    const operation = (await runtime.query("SELECT id,state,terminal_outcome,terminal_reason,attempt_prepared_at FROM public.subscription_renewal_operations WHERE subscription_id=$1", [f.subscriptionId])).rows;
    expect(operation).toMatchObject([{ state: "claimed", terminal_outcome: null, terminal_reason: null, attempt_prepared_at: null }]);
    expect((await runtime.query("SELECT status FROM public.subscriptions WHERE id=$1", [f.subscriptionId])).rows).toEqual([{ status: "active" }]);
    clock = later; // Past the existing claim lease; the schedule remains due.
    const result = path === "generic" ? await api.runOneAutomaticSubscriptionRenewal(d.input, d.due, later) : await b.services.run();
    expect(result).toMatchObject(path === "generic" ? { status: "succeeded", operationId: operation[0].id } : { renewals: [{ status: "succeeded", operationId: operation[0].id }] });
    expect(d.execute).toHaveBeenCalledTimes(1);
    expect((await runtime.query("SELECT count(*)::integer AS n FROM public.subscription_renewal_operations WHERE subscription_id=$1", [f.subscriptionId])).rows).toEqual([{ n: 1 }]);
  } finally { await a.query("ROLLBACK"); a.release(); }
}, 30_000);


// The existing stock-wait flow is subsecond per mutation; allow 30 s for the installed consumer.
it("matches frozen stock-wait UUID bindings by value and keeps changed identities refused", async () => {
  const f = await active(), d = await deps(f.subscriptionId, "succeeded");
  await stock(0);
  expect(await binding(d, () => now).services.run()).toMatchObject({ renewals: [{ status: "refused", reason: "inventory_unavailable" }] });
  const waiting = (await runtime.query("SELECT id FROM public.subscription_stock_wait_cases WHERE subscription_id=$1", [f.subscriptionId])).rows[0];
  await stock(1000);
  expect(await binding(d, () => later).services.run()).toMatchObject({ renewals: [{ status: "succeeded" }] });
  const row = (await runtime.query(`SELECT c.id AS "caseId",cycle.id AS "cycleId",ord.id AS "orderId",intent.id AS "paymentId",op.identity_key AS "engineIdempotencyKey"
    FROM public.subscription_stock_wait_cases c JOIN public.subscription_renewal_operations op ON op.id=c.renewal_operation_id
    JOIN public.subscription_cycles cycle ON cycle.renewal_operation_id=op.id
    JOIN public.commerce_orders ord ON ord.renewal_operation_id=op.id
    JOIN public.commerce_settlement_intents intent ON intent.renewal_operation_id=op.id WHERE c.id=$1::uuid`, [waiting.id])).rows[0];
  const store = api.createPostgresStockWaitStore({ executor, codec: d.codec, withTransaction: transaction, workerId: "uuid-readback" });
  const original = await store.readFrozenCase(row);
  const before = await allPublicRows(admin);
  expect(original).toMatchObject({ caseId: waiting.id, binding: row });
  for (const key of ["cycleId", "orderId", "paymentId", "caseId"] as const) {
    expect(await store.readFrozenCase({ ...row, [key]: row[key].toUpperCase() })).toEqual(original);
  }
  for (const key of ["cycleId", "orderId", "paymentId"] as const) {
    await expect(store.readFrozenCase({ ...row, [key]: randomUUID() })).rejects.toThrow("stock_wait_frozen_binding_changed");
    await expect(store.readFrozenCase({ ...row, [key]: "invalid-uuid" })).rejects.toThrow("stock_wait_frozen_binding_changed");
  }
  await expect(store.readFrozenCase({ ...row, engineIdempotencyKey: row.engineIdempotencyKey + ":changed" })).rejects.toThrow("stock_wait_frozen_binding_changed");
  expect(await allPublicRows(admin)).toEqual(before);
  expect(d.execute).toHaveBeenCalledTimes(1);
}, 30_000);

// Admission mutations measured below one second; retain a 30 s installed-consumer bound.
it("preserves exact frozen recovery JSON and keeps changed bindings refused", async () => {
  const f = await active(), d = await deps(f.subscriptionId, "succeeded");
  await stock(0);
  expect(await binding(d, () => now).services.run()).toMatchObject({ renewals: [{ status: "refused", reason: "inventory_unavailable" }] });
  const store = api.createPostgresStockWaitStore({ executor, codec: d.codec, withTransaction: transaction, workerId: "uuid-recovery" });
  const frozen = (await store.readFrozen(d.due))!;
  const op = (await runtime.query("SELECT claim_token FROM public.subscription_renewal_operations WHERE id=$1", [frozen.operationId])).rows[0];
  const input = { operationId: frozen.operationId, claimToken: op.claim_token, snapshot: frozen.frozenSnapshot, now: later };
  const db = await runtime.connect();
  try {
    await db.query("BEGIN");
    const local = api.createPostgresStockWaitStore({ executor: db, codec: d.codec, withTransaction: transaction, workerId: "uuid-recovery" });
    const original = await local.admit({ ...input, recovery: frozen.binding });
    expect(original).toMatchObject({ waiting: true, caseId: frozen.binding.caseId });
    expect(await local.admit({ ...input, recovery: frozen.binding })).toEqual(original);
    await db.query("COMMIT");
  } finally { await db.query("ROLLBACK"); db.release(); }
  expect((await runtime.query("SELECT count(*)::integer AS n FROM public.subscription_stock_wait_cases WHERE subscription_id=$1", [f.subscriptionId])).rows).toEqual([{ n: 1 }]);
  const before = await allPublicRows(admin);
  // Await rollback before the next probe can try the transaction advisory lock.
  const admitWithRecovery = (recovery: typeof frozen.binding) => transaction(pinned =>
    api.createPostgresStockWaitStore({ executor: pinned, codec: d.codec, withTransaction: transaction, workerId: "uuid-recovery" })
      .admit({ ...input, recovery }));
  for (const caseId of [randomUUID(), "invalid-uuid"]) {
    await expect(admitWithRecovery({ ...frozen.binding, caseId }))
      .rejects.toMatchObject({ code: "23505", message: "stock_wait_frozen_binding_changed" });
  }
  await expect(admitWithRecovery({ ...frozen.binding, engineIdempotencyKey: frozen.binding.engineIdempotencyKey + ":changed" }))
    .rejects.toMatchObject({ code: "23505", message: "stock_wait_frozen_binding_changed" });
  expect(await allPublicRows(admin)).toEqual(before);
  expect(d.execute).not.toHaveBeenCalled();
}, 30_000);

// Prepared simulator recovery is subsecond per case; retain the measured 30 s consumer bound.
it.each(["sourceReference", "attemptRef", "externalAttemptRef", "all"] as const)("preserves raw recovery identity and fails closed on uppercase sandbox evidence (%s)", async field => {
  const f = await active(), d = await deps(f.subscriptionId, "declined");
  const first = await api.runOneAutomaticSubscriptionRenewal(d.input, d.due, now), store = api.createPostgresRetryStore(executor);
  const row = (await store.read(first.operationId))!, retryAt = row.nextRetryAt!;
  const recovery = retryDriver(d, "succeeded", retryAt), original = recovery.options;
  let observed: Awaited<ReturnType<typeof original.payments.readOutcome>> | undefined;
  const prepare = api.createNativeRetryDriver({ ...original, payments: { ...original.payments,
    readOutcome: async (prepared, snapshot) => { observed = await original.payments.readOutcome(prepared, snapshot); return { ...observed, disposition: "ambiguous" }; } } });
  expect(await prepare.run(retryAt, 50)).toEqual([{ operationId: first.operationId, status: "awaiting_provider" }]);
  expect(recovery.execute).toHaveBeenCalledTimes(1);
  expect(await store.read(first.operationId)).toMatchObject({ state: "prepared" });
  const evidence = observed!, errors: { code?: string; message?: string }[] = [];
  const guarded = { query: async (sql: string, values?: unknown[]) => {
    try { return await executor.query(sql, values); } catch (error) { errors.push(error as { code?: string; message?: string }); throw error; }
  } };
  const before = await allPublicRows(admin);
  delete before.subscription_retry_readback_leases;
  let readbackAt = new Date(Date.parse(retryAt) + 30_000).toISOString();
  async function expectFinancialRowsUnchanged() {
    const actual = await allPublicRows(admin);
    delete actual.subscription_retry_readback_leases;
    expect(actual).toEqual(before);
  }
  for (const key of ["sourceReference", "attemptRef"] as const) {
    const refused = api.createNativeRetryDriver({ ...original, executor: guarded,
      payments: { ...original.payments, readOutcome: async () => ({ ...evidence, sourceEvidence: { ...evidence.sourceEvidence!, [key]: randomUUID() } }) } });
    expect(await refused.run(readbackAt, 50)).toEqual([{ operationId: first.operationId, status: "error" }]);
    expect(errors.at(-1)).toMatchObject({ code: "22023", message: "wrong_attempt" });
    await expectFinancialRowsUnchanged();
    readbackAt = new Date(Date.parse(readbackAt) + 30_000).toISOString();
  }
  const upper = { ...evidence, sourceEvidence: { ...evidence.sourceEvidence! } };
  if (field === "all" || field === "externalAttemptRef") upper.externalAttemptRef = evidence.externalAttemptRef!.toUpperCase();
  for (const key of ["sourceReference", "attemptRef"] as const) if (field === "all" || field === key) upper.sourceEvidence[key] = evidence.sourceEvidence![key].toUpperCase();
  if (field !== "externalAttemptRef") {
    const refused = api.createNativeRetryDriver({ ...original, executor: guarded, payments: { ...original.payments, readOutcome: async () => upper } });
    expect(await refused.run(readbackAt, 50)).toEqual([{ operationId: first.operationId, status: "error" }]);
    expect(errors.at(-1)).toMatchObject({ code: "22023", message: "wrong_attempt" });
    await expectFinancialRowsUnchanged();
    readbackAt = new Date(Date.parse(readbackAt) + 30_000).toISOString();
    upper.sourceEvidence = { ...evidence.sourceEvidence! };
  }
  const finish = api.createNativeRetryDriver({ ...original, payments: { ...original.payments, readOutcome: async () => upper } });
  expect(await finish.run(readbackAt, 50)).toEqual([{ operationId: first.operationId, status: "succeeded" }]);
  expect(await store.read(first.operationId)).toMatchObject({ state: "recovered", externalAttemptSequence: 1 });
  expect((await runtime.query(`SELECT
    (SELECT count(*)::integer FROM public.payment_truth_events WHERE settlement_intent_id=$1 AND outcome='captured') AS captures,
    (SELECT status FROM public.commerce_settlement_intents WHERE id=$1) AS status,
    (SELECT count(*)::integer FROM public.subscription_dunning_cases WHERE id=$2 AND status='open') AS unpaid`, [row.settlementIntentId, row.caseId])).rows[0])
    .toEqual({ captures: 1, status: "settled", unpaid: 0 });
  const receipt = (await runtime.query("SELECT input FROM public.subscription_retry_receipts WHERE obligation_id=(SELECT id FROM public.subscription_retry_obligations WHERE renewal_operation_id=$1) AND kind='recovery'", [first.operationId])).rows;
  expect(receipt).toHaveLength(1);
  expect(receipt[0].input).toMatchObject({ sourceReference: evidence.sourceEvidence!.sourceReference, attemptRef: evidence.sourceEvidence!.attemptRef, externalRef: upper.externalAttemptRef });
  const after = await allPublicRows(admin);
  expect(await finish.run(retryAt, 50)).toEqual([]);
  expect(await allPublicRows(admin)).toEqual(after);
  expect(recovery.execute).toHaveBeenCalledTimes(1);
}, 30_000);

// ACK/outcome mutations measured below one second; allow 30 s for the installed artifact.
it.each(["new completion", "historical outcome"] as const)("replays an old uppercase ACK and accepts %s with exact provider references", async terminalPath => {
  for (const ref of [randomUUID().toUpperCase(), "Opaque-Attempt-Ref"]) {
    const f = await active(), d = await deps(f.subscriptionId, "succeeded");
    const snapshot = await d.input.store.buildCycleSnapshots(d.due);
    const claim = await d.input.store.claimDue({ snapshot, workerId: "raw-ack", now });
    expect(await d.input.inventory.reserve({ operationId: claim.operationId, claimToken: claim.claimToken, now })).toMatchObject({ reserved: true });
    const port = settlement(d.codec), old = mainSettlement(executor);
    await port.prepareRenewal({ operationId: claim.operationId, claimToken: claim.claimToken, now });
    const ack = { operationId: claim.operationId, operationFingerprint: claim.operationFingerprint, externalAttemptRef: ` ${ref} `, acknowledgedAt: now };
    await old.acknowledgeExternalAttempt(ack);
    expect((await runtime.query("SELECT external_attempt_ref FROM public.subscription_renewal_operations WHERE id=$1", [claim.operationId])).rows).toEqual([{ external_attempt_ref: ref }]);
    const acknowledged = await allPublicRows(admin);
    expect(await port.acknowledgeExternalAttempt(ack)).toMatchObject({ replayed: true, externalAttemptRef: ref });
    await expect(port.acknowledgeExternalAttempt({ ...ack, externalAttemptRef: randomUUID() })).rejects.toMatchObject({ code: "23505" });
    await expect(port.acknowledgeExternalAttempt({ ...ack, externalAttemptRef: "  " })).rejects.toThrow("subscription_renewal_external_attempt_ref_required");
    expect(await allPublicRows(admin)).toEqual(acknowledged);
    const terminal = { operationId: claim.operationId, operationFingerprint: claim.operationFingerprint, eventKey: `raw-ref:${claim.operationId}`, outcome: "succeeded" as const, externalRef: ref, occurredAt: now };
    await expect(port.recordTerminalOutcome({ ...terminal, externalRef: ` ${ref} ` })).rejects.toMatchObject({ code: "23505" });
    await expect(port.recordTerminalOutcome({ ...terminal, externalRef: null })).rejects.toThrow("subscription_renewal_success_external_ref_required");
    expect(await allPublicRows(admin)).toEqual(acknowledged);
    if (terminalPath === "historical outcome") await old.recordTerminalOutcome(terminal);
    expect(await port.recordTerminalOutcome(terminal)).toMatchObject({ state: "succeeded", replayed: terminalPath === "historical outcome" });
    const before = await allPublicRows(admin);
    expect(await port.recordTerminalOutcome(terminal)).toMatchObject({ replayed: true });
    await expect(port.recordTerminalOutcome({ ...terminal, externalRef: randomUUID() })).rejects.toMatchObject({ code: "23505" });
    await expect(port.recordTerminalOutcome({ ...terminal, externalRef: ref.toLowerCase() })).rejects.toMatchObject({ code: "23505" });
    expect(await allPublicRows(admin)).toEqual(before);
    expect((await runtime.query(`SELECT
      (SELECT count(*)::integer FROM public.subscription_cycles WHERE renewal_operation_id=$1) AS cycles,
      (SELECT count(*)::integer FROM public.commerce_orders WHERE renewal_operation_id=$1) AS orders,
      (SELECT count(*)::integer FROM public.commerce_settlement_intents WHERE renewal_operation_id=$1) AS intents,
      (SELECT count(*)::integer FROM public.subscription_renewal_outcomes WHERE renewal_operation_id=$1) AS outcomes,
      (SELECT status FROM public.commerce_settlement_intents WHERE renewal_operation_id=$1) AS status`, [claim.operationId])).rows[0])
      .toEqual({ cycles: 1, orders: 1, intents: 1, outcomes: 1, status: "settled" });
    expect(d.execute).not.toHaveBeenCalled();
  }
}, 30_000);

// This maps synthetic platform references to the simulator namespace; each DB mutation is subsecond.
it("preserves stored uppercase provider references and canonicalizes only prepare ids", async () => {
  const p = await purchase(), authorizationRef = randomUUID().toUpperCase(), methodRef = randomUUID().toUpperCase(), payerAccountRef = randomUUID().toUpperCase();
  const activation = await api.activateNativePurchaseWithRenewal(executor, { ...p, facts: { ...facts, authorizationRef, methodRef, payerAccountRef } });
  const subscriptionId = String(activation.activation.subscriptionId), d = await deps(subscriptionId, "declined");
  const first = await api.runOneAutomaticSubscriptionRenewal({ ...d.input, policy: api.createSandboxRenewalPolicy(methodRef) }, d.due, now);
  const store = api.createPostgresRetryStore(executor), row = (await store.read(first.operationId))!, retryAt = row.nextRetryAt!;
  const recovery = retryDriver(d, "succeeded", retryAt, methodRef), original = recovery.options;
  const simulator = payments.createPostgresSandboxPaymentSimulator(executor, { dunningTemplateSlug: "failed", recoveryUrlPath: "/recover", recoveryTemplateSlug: "recovered" });
  const execute = vi.fn(async (input: Parameters<typeof original.payments.execute>[0]) => {
    expect(input).toMatchObject({ paymentIntentId: row.settlementIntentId, orderRef: row.orderId, orderId: row.orderId,
      clientId: p.clientId, customerRef: payerAccountRef.toUpperCase(), paymentMethodRef: methodRef });
    const attempt = await simulator.beginAttempt({ settlementIntentId: input.paymentIntentId, idempotencyKey: input.executionIdempotencyKey,
      requestFingerprint: input.requestFingerprint, methodFacts: { authorizationRef: `sandbox:${authorizationRef}`,
        unattendedChargeAuthorizedAt: d.due.unattendedChargeAuthorizedAt, payerAccountRef: `sandbox:${input.customerRef}`,
        methodRef: `sandbox:${input.paymentMethodRef}`, methodEvidenceRef: facts.methodEvidenceRef }, at: retryAt });
    return { status: "pending" as const, externalAttemptRef: attempt.id };
  });
  const mandate = { authorized: true, authorizationRef: authorizationRef.toUpperCase(), paymentMethodRef: methodRef };
  const options = { ...original, readFrozenMandate: async () => ({ ...mandate, authorized: (await api.createPostgresPurchaseRenewalWriter(executor).readMethod(subscriptionId))?.healthState === "healthy" }),
    retryInput: (snapshot: Parameters<typeof original.retryInput>[0], obligation: Parameters<typeof original.retryInput>[1]) => {
      const supplied = original.retryInput(snapshot, obligation);
      return { ...supplied, paymentIntentId: supplied.paymentIntentId.toUpperCase(), orderRef: supplied.orderRef.toUpperCase(),
        orderId: supplied.orderId, clientId: supplied.clientId, customerRef: supplied.customerRef, paymentMethodRef: supplied.paymentMethodRef };
    }, payments: { ...original.payments, execute } };
  const before = await allPublicRows(admin);
  for (const key of ["authorizationRef", "paymentMethodRef"] as const) {
    const refused = api.createNativeRetryDriver({ ...options, readFrozenMandate: async () => ({ ...mandate, [key]: randomUUID() }) });
    expect(await refused.run(retryAt, 50)).toEqual([{ operationId: first.operationId, status: "frozen_mandate_mismatch" }]);
    expect(await allPublicRows(admin)).toEqual(before);
  }
  const driver = api.createNativeRetryDriver(options);
  const result = await driver.run(retryAt, 50);
  expect(result, JSON.stringify({ result, executed: execute.mock.calls.length })).toEqual([{ operationId: first.operationId, status: "succeeded" }]);
  expect(execute).toHaveBeenCalledTimes(1);
  expect(await store.read(first.operationId)).toMatchObject({ state: "recovered" });
  expect((await runtime.query("SELECT status FROM public.commerce_settlement_intents WHERE id=$1", [row.settlementIntentId])).rows).toEqual([{ status: "settled" }]);
  expect((await runtime.query("SELECT count(*)::integer AS n FROM public.payment_truth_events WHERE settlement_intent_id=$1 AND outcome='captured'", [row.settlementIntentId])).rows).toEqual([{ n: 1 }]);
  expect((await runtime.query("SELECT count(*)::integer AS n FROM public.subscription_dunning_cases WHERE id=$1 AND status='open'", [row.caseId])).rows).toEqual([{ n: 0 }]);
  const after = await allPublicRows(admin); expect(await driver.run(retryAt, 50)).toEqual([]);
  expect(await allPublicRows(admin)).toEqual(after); expect(execute).toHaveBeenCalledTimes(1);
}, 30_000);

// Retry failure and receipt replay are subsecond, with the same 30 s installed-consumer allowance.
it("replays a pre-fix uppercase failure receipt without changing its identity", async () => {
  const f = await active(), d = await deps(f.subscriptionId, "declined");
  const first = await api.runOneAutomaticSubscriptionRenewal(d.input, d.due, now), store = api.createPostgresRetryStore(executor);
  const row = (await store.read(first.operationId))!, recovery = retryDriver(d, "declined", row.nextRetryAt!), original = recovery.options;
  let externalRef = "";
  const driver = api.createNativeRetryDriver({ ...original, payments: { ...original.payments, readOutcome: async (prepared, snapshot) => {
    const evidence = await original.payments.readOutcome(prepared, snapshot); externalRef = evidence.externalAttemptRef!;
    return { ...evidence, externalAttemptRef: externalRef.toUpperCase() };
  } } });
  expect(await driver.run(row.nextRetryAt!, 50)).toEqual([{ operationId: first.operationId, status: "refused" }]);
  const receipt = (await runtime.query("SELECT receipt_key,input FROM public.subscription_retry_receipts WHERE obligation_id=(SELECT id FROM public.subscription_retry_obligations WHERE renewal_operation_id=$1) AND kind='failure' AND attempt_sequence=1", [first.operationId])).rows[0];
  expect(receipt.input.externalRef).toBe(externalRef.toUpperCase());
  // Literal pre-fix receipt bytes: replay must preserve the uppercase identity.
  await admin.query("UPDATE public.subscription_retry_receipts SET input=$2::jsonb WHERE receipt_key=$1", [receipt.receipt_key, { ...receipt.input, externalRef: externalRef.toUpperCase() }]);
  const before = await allPublicRows(admin);
  expect(await driver.propagateFailure(first.operationId.toUpperCase(), receipt.receipt_key, { ...receipt.input, externalRef: externalRef.toUpperCase() })).toMatchObject({ replayed: true, caseAdvanced: true });
  await expect(driver.propagateFailure(first.operationId, receipt.receipt_key, { ...receipt.input, externalRef: randomUUID() })).rejects.toMatchObject({ code: "23505" });
  expect(await allPublicRows(admin)).toEqual(before); expect(recovery.execute).toHaveBeenCalledTimes(1);
}, 30_000);

// Whole-input replay witnesses are subsecond; use the measured 30 s database allowance.
it.each(["sourceReference", "attemptRef", "externalRef"] as const)("replays a pre-fix uppercase recovery receipt (%s) without another effect", async field => {
  const f = await active(), d = await deps(f.subscriptionId, "declined");
  const first = await api.runOneAutomaticSubscriptionRenewal(d.input, d.due, now), store = api.createPostgresRetryStore(executor);
  const row = (await store.read(first.operationId))!, recovery = retryDriver(d, "succeeded", row.nextRetryAt!);
  expect(await recovery.driver.run(row.nextRetryAt!, 50)).toEqual([{ operationId: first.operationId, status: "succeeded" }]);
  const receipt = (await runtime.query("SELECT receipt_key,input FROM public.subscription_retry_receipts WHERE obligation_id=(SELECT id FROM public.subscription_retry_obligations WHERE renewal_operation_id=$1) AND kind='recovery'", [first.operationId])).rows[0];
  // A literal pre-fix receipt fixture preserves an already-accepted historical JSON spelling.
  const historical = { ...receipt.input, [field]: receipt.input[field].toUpperCase() };
  await admin.query("UPDATE public.subscription_retry_receipts SET input=$2::jsonb WHERE receipt_key=$1", [receipt.receipt_key, historical]);
  const before = await allPublicRows(admin);
  expect(await store.recordRecovery(first.operationId.toUpperCase(), receipt.receipt_key, historical)).toMatchObject({ state: "recovered" });
  await expect(store.recordRecovery(first.operationId, receipt.receipt_key, { ...historical, [field]: randomUUID() })).rejects.toMatchObject({ code: "23505" });
  expect(await allPublicRows(admin)).toEqual(before);
  expect(recovery.execute).toHaveBeenCalledTimes(1);
  expect((await runtime.query("SELECT count(*)::integer AS n FROM public.payment_truth_events WHERE settlement_intent_id=$1 AND outcome='captured'", [row.settlementIntentId])).rows).toEqual([{ n: 1 }]);
}, 30_000);

// Prepare/replay mutations are subsecond; retain the measured 30 s consumer bound.
it("accepts uppercase prepare ids, replays once, and preserves a historical raw method reference", async () => {
  const f = await active(), d = await deps(f.subscriptionId, "declined");
  const first = await api.runOneAutomaticSubscriptionRenewal(d.input, d.due, now), store = api.createPostgresRetryStore(executor);
  const row = (await store.read(first.operationId))!, recovery = retryDriver(d, "ambiguous", row.nextRetryAt!), original = recovery.options;
  const driver = api.createNativeRetryDriver({ ...original, retryInput: (snapshot, obligation) => {
    const input = original.retryInput(snapshot, obligation);
    return { ...input, paymentIntentId: input.paymentIntentId.toUpperCase(), orderRef: input.orderRef.toUpperCase() };
  } });
  expect(await driver.run(row.nextRetryAt!, 50)).toEqual([{ operationId: first.operationId, status: "awaiting_provider" }]);
  const receipt = (await runtime.query("SELECT receipt_key,input FROM public.subscription_retry_receipts WHERE obligation_id=(SELECT id FROM public.subscription_retry_obligations WHERE renewal_operation_id=$1) AND kind='prepare'", [first.operationId])).rows[0];
  expect(receipt.input).toMatchObject({ paymentIntentId: row.settlementIntentId, orderRef: row.orderId });
  const before = await allPublicRows(admin);
  expect(await driver.run(row.nextRetryAt!, 50)).toEqual([]);
  expect(await allPublicRows(admin)).toEqual(before);
  const readbackAt = new Date(Date.parse(row.nextRetryAt!) + 30_000).toISOString();
  expect(await driver.run(readbackAt, 50)).toEqual([{ operationId: first.operationId, status: "awaiting_provider" }]);
  const observed = await allPublicRows(admin);
  expect(await driver.run(readbackAt, 50)).toEqual([]);
  expect(await allPublicRows(admin)).toEqual(observed); expect(recovery.execute).toHaveBeenCalledTimes(1);
  const historical = { ...receipt.input, paymentMethodRef: randomUUID().toUpperCase() };
  await admin.query("UPDATE public.subscription_retry_receipts SET input=$2::jsonb WHERE receipt_key=$1", [receipt.receipt_key, historical]);
  const saved = await allPublicRows(admin);
  expect(await store.prepare(first.operationId.toUpperCase(), receipt.receipt_key, historical, row.nextRetryAt!)).toMatchObject({ replayed: true, execute: false });
  await expect(store.prepare(first.operationId, receipt.receipt_key, { ...historical, paymentMethodRef: randomUUID() }, row.nextRetryAt!)).rejects.toMatchObject({ code: "23505" });
  expect(await allPublicRows(admin)).toEqual(saved); expect(recovery.execute).toHaveBeenCalledTimes(1);
}, 30_000);

it("accepts an uppercase subscription UUID through the restricted installed renewal runner", async () => {
  const f = await active(), d = await deps(f.subscriptionId, "succeeded");
  const upper = f.subscriptionId.toUpperCase();
  expect(upper).not.toBe(f.subscriptionId);
  const due = { ...d.due, subscriptionId: upper };
  const snapshot = await d.input.store.buildCycleSnapshots(due);
  expect(snapshot.subscriptionId).toBe(f.subscriptionId);
  const result = await api.runOneAutomaticSubscriptionRenewal(d.input, due, now);
  expect(result.status).toBe("succeeded");
  expect(d.execute).toHaveBeenCalledTimes(1);
  const before = await allPublicRows(admin);
  expect(await api.runOneAutomaticSubscriptionRenewal(d.input, due, later))
    .toMatchObject({ status: "terminal_replay", operationId: result.operationId });
  expect(d.execute).toHaveBeenCalledTimes(1);
  expect(await allPublicRows(admin)).toEqual(before);
}, 30_000);

function normalWorkerRendezvous(candidateIds: ReadonlySet<string>) {
  const entered = new Set<string>();
  let releasePeer!: () => void;
  const peer = new Promise<void>(resolve => { releasePeer = resolve; });
  let timer: ReturnType<typeof setTimeout> | undefined;
  let missingPeer = false;
  let inFlight = 0, peak = 0;
  return {
    get peak() { return peak; },
    get missingPeer() { return missingPeer; },
    async query(sql: string, values?: unknown[]) {
      const id = String(values?.[0]);
      if (!sql.startsWith("SELECT cycle_snapshot FROM public.subscription_renewal_operations") || !candidateIds.has(id) || entered.has(id)) {
        return executor.query(sql, values);
      }
      if (entered.size === 0) timer = setTimeout(() => { missingPeer = true; releasePeer(); }, 1_000);
      entered.add(id);
      if (entered.size === 2) { clearTimeout(timer); releasePeer(); }
      peak = Math.max(peak, ++inFlight);
      try {
        await peer;
        if (missingPeer) throw new Error("Normal renewal worker did not reach the rendezvous");
        return await executor.query(sql, values);
      } finally { inFlight--; }
    },
  };
}

it("drains normal due renewals concurrently with zero duplicate dispatch and monotonic cycle advance", async () => {
  const subs = [await active(), await active(), await active(), await active()];
  const candidateIds = new Set(subs.map(s => s.subscriptionId));
  const d = await deps(subs[0].subscriptionId, "succeeded");
  const executedByOrder = new Map<string, number>();
  const baseRail = d.input.paymentRails.resolve("sandbox")!;
  const countedRail = {
    ...baseRail,
    async execute(input: Parameters<typeof baseRail.execute>[0]) {
      executedByOrder.set(input.orderId, (executedByOrder.get(input.orderId) ?? 0) + 1);
      return baseRail.execute(input);
    },
  };
  const unused = async (): Promise<never> => { throw new Error("unexpected_retry_on_concurrent_renewal"); };
  let clock = now;
  let rendezvous: ReturnType<typeof normalWorkerRendezvous> | undefined;
  let admit = executor.query;
  const bindingFor = (concurrency: number) => api.createNativeSubscriptionBinding({
    enabled: true, batchLimit: 10, concurrency, population: `concurrent-renewal:${subs[0].subscriptionId}`,
    executor: { query: (sql, values) => sql.startsWith("SELECT public.subscription_stock_wait_admit(")
      ? admit(sql, values) : (rendezvous?.query ?? executor.query)(sql, values) },
    withTransaction: transaction,
    withRunLease: async (_population, work) => work(),
    codec: d.codec, settlement: db => settlement(d.codec, db), inventory: d.input.inventory,
    paymentRails: { resolve: channel => channel === "sandbox" ? countedRail : null },
    policy: d.input.policy,
    retry: { readFrozenMandate: unused, retryInput: () => { throw new Error("unexpected_retry"); }, payments: { execute: unused, readOutcome: unused }, recoveredTemplate: "recovered" },
    failureTemplate: "failed", recoveryPath: "/recover", workerId: "concurrent-worker", now: () => clock,
    catalogue: { version: "complete-test-catalogue", migration: "native-test-catalogue" },
    readiness: async () => ({ state: "ready", candidate: { artifact: "fixture", configuration: "fixture", environment: "disposable", database: "fixture", schema: "complete" }, loadedPackages: [], issues: [] }),
  });

  const serial = normalWorkerRendezvous(candidateIds);
  rendezvous = serial;
  expect(await bindingFor(1).services.run()).toMatchObject({ renewals: Array.from(candidateIds, () => ({ status: "error" })) });
  expect(serial.missingPeer).toBe(true);
  expect(serial.peak).toBe(1);
  expect(executedByOrder.size).toBe(0);

  rendezvous = normalWorkerRendezvous(candidateIds);
  const native = bindingFor(4);
  const settledIds: string[] = [];
  for (let pass = 0; pass < 4 && settledIds.length < 4; pass++) {
    const run = await transaction(async lockDb => {
      let winner: ReturnType<typeof executor.query> | undefined;
      let busyLock: ReturnType<typeof executor.query> | undefined;
      admit = async (sql, values) => {
        if (!winner) {
          winner = executor.query(sql, values);
          return winner;
        }
        // Once the first real admission commits, force the other rows down the real busy path.
        busyLock ??= winner.then(() => lockDb.query("SELECT pg_advisory_xact_lock(846832106,1)"));
        await busyLock;
        return executor.query(sql, values);
      };
      try { return await native.services.run(); }
      finally { admit = executor.query; }
    });
    if (rendezvous) {
      expect(rendezvous.missingPeer, "Normal renewal worker did not reach the rendezvous").toBe(false);
      expect(rendezvous.peak).toBeGreaterThanOrEqual(2);
      // This counts four fixture candidates. The batch helper test exercises the worker cap with more rows.
      expect(rendezvous.peak).toBeLessThanOrEqual(4);
      rendezvous = undefined;
    }
    expect(run).not.toBeNull();
    const renewals = "renewals" in run! ? run.renewals : [];
    expect(renewals).toHaveLength(1);
    expect(renewals.every(r => r.status === "succeeded")).toBe(true);
    settledIds.push(...renewals.map(r => r.subscriptionId));
    // Rows omitted by 55P03 hot-SKU admission busy retain their 5-minute claim lease until expiry.
    if (settledIds.length < 4) clock = new Date(Date.parse(clock) + 6 * 60_000).toISOString();
  }
  expect(settledIds).toHaveLength(4);
  expect(new Set(settledIds)).toEqual(candidateIds);
  expect(executedByOrder.size).toBe(4);
  expect([...executedByOrder.values()].every(count => count === 1)).toBe(true);

  const schedules = (await runtime.query("SELECT id, next_cycle_at FROM public.subscriptions WHERE id = ANY($1::uuid[])", [subs.map(s => s.subscriptionId)])).rows;
  expect(schedules).toHaveLength(4);
  for (const row of schedules) {
    expect(new Date(String(row.next_cycle_at)).getTime()).toBeGreaterThan(Date.parse(now));
  }

  // Re-running immediately must find no due renewals and dispatch nothing again.
  const dispatches = [...executedByOrder];
  expect(await native.services.run()).toMatchObject({ renewals: [] });
  expect([...executedByOrder]).toEqual(dispatches);
}, 30_000);

const deliveryTriggerSignature = "subscription_delivery_alignment_on_delivery()";
const arrivalSignature = "fulfillment_record_alignment_arrival(text,uuid,timestamptz,text)";


async function applyTemplateForwardWithCustomGrants(owner: Pool) {
  // The qualified runner restricts catalogue access to its selected principals.
  // Apply the bundled SQL with the existing custom grants in place.
  const { forward } = selectPlatformMigrationManifest(
    JSON.parse(readFileSync("config/platform-migration-manifest.json", "utf8")), "legacy");
  const { file } = forward.find(unit => renewalTemplateForward.test(unit.file))!;
  await owner.query(readFileSync(file, "utf8"));
}


it("bills a fresh pre-forward claim exactly once at its frozen price after a later accepted edit", async () => {
  await withTemplateUpgrade(async target => {
    const { db, applyForward } = target, transact = upgradeTransaction(db);
    const { f, d, claim } = await upgradeRenewal(target, { edited: false });
    const operation = await claim();
    await applyForward();
    await resizeForRenewal(f, transact);
    const tick = binding(d, () => later, transact, db);
    expect(await tick.services.run()).toMatchObject({ renewals: [{ operationId: operation.operationId, status: "succeeded" }] });
    expect(await tick.services.run()).toMatchObject({ renewals: [] });
    expect(d.execute.mock.calls.map(([charge]) => charge.amountMinor)).toEqual([200]);
    const bill = (await d.input.store.readRenewal(operation.identityKey))!;
    expect(await renewalAmounts(db, bill.orderId!)).toEqual([{ order: 200, intent: 200 }]);
    expect((await target.owner.query("SELECT renewal_operation_id FROM public.subscription_renewal_upgrade_cohort WHERE renewal_operation_id=$1",
      [operation.operationId])).rows).toEqual([]);
    expect(await renewalUpgradeReport(target.owner)).toEqual([]);
    const next = (await d.input.store.listDue(100, days(later, 30))).find(row => row.subscriptionId === f.subscriptionId)!;
    expect(await d.input.store.buildCycleSnapshots(next)).toMatchObject({
      templateSnapshot: { version: 2 }, pricingSnapshot: { totalAmountMinor: 300 },
    });
  });
}, postgresSetupTimeoutMs);


it("captures stale terminal history but excludes its settled graph from the report", async () => {
  await withTemplateUpgrade(async target => {
    const { db, applyForward } = target, entry = await upgradeRenewal(target);
    vi.spyOn(entry.d.codec, "freeze").mockReturnValueOnce(entry.held);
    const retry = retryDriver(entry.d, "ambiguous", now, undefined, predecessorRetryTarget(db));
    const mounted = binding(entry.d, () => now, upgradeTransaction(db), db, retry.options);
    expect(await mounted.services.run()).toMatchObject({ renewals: [{ subscriptionId: entry.f.subscriptionId, status: "succeeded" }] });
    const settled = (await entry.d.input.store.readRenewal(entry.d.codec.identity(entry.held)))!;
    expect(entry.d.execute.mock.calls.map(([request]) => request.amountMinor)).toEqual([200]);
    expect(await renewalAmounts(db, settled.orderId!)).toEqual([{ order: 200, intent: 200 }]);
    await applyForward();
    expect((await target.owner.query(`SELECT state, cohort.unknown_provenance
      FROM public.subscription_renewal_operations o
      JOIN public.subscription_renewal_upgrade_cohort cohort ON cohort.renewal_operation_id=o.id
      WHERE o.id=$1`, [settled.operationId])).rows)
      .toEqual([{ state: "succeeded", unknown_provenance: false }]);
    expect(await renewalUpgradeReport(target.owner)).toEqual([]);
  });
}, postgresSetupTimeoutMs);


it("uses the one verbatim ownership definition for billing, candidate, occupant and locked repair", () => {
  const fragment = guideSql("### Shared renewal ownership predicate");
  const report = guideSql("### Run the read-only checks");
  const [, , billing, alignment] = upgradeReportStatements();
  expect(upgradeGuide().split("FROM ownership_subjects subject")).toHaveLength(2);
  expect(report.split(ownershipMarker)).toHaveLength(3);
  const selection = `  )
  SELECT
${fragment}
) ownership(is_legacy)`;
  expect(billing).toContain(`${selection}
  WHERE ownership.is_legacy
), financial AS (`);
  expect(alignment).toContain(`${selection}
CROSS JOIN LATERAL (`);
  expect(alignment).toContain("  AND ownership.is_legacy\n  AND NOT EXISTS (SELECT 1 FROM public.subscription_dunning_cases");
  const subjects = (statement: string) => statement.split("order_id, check_current) AS (\n")[1]?.split("\n  )\n  SELECT")[0];
  const operation = subjects(billing);
  expect(operation).toContain("o.id, booked_order.subscription_cycle_id, booked_order.id, false");
  expect(subjects(alignment)).toBe(`    SELECT s.id, s.client_id, predecessor.cycle_snapshot->>'contractVersion',
           predecessor.id, c.id, c.order_id, true
    UNION ALL
${operation}`);
  for (const statement of [billing, alignment]) expect(statement.split(fragment)).toHaveLength(2);
  const repair = ownerRepairSql(randomUUID());
  expect(repair).toContain(`FOR UPDATE;
  FOR gap IN
    SELECT pending.* FROM (
      ${alignment}
    ) pending`);
  expect(repair.split(fragment)).toHaveLength(2);
});

it("starts the checklist before a pending forward, including from released Platform 1.4.0", () => {
  const guide = upgradeGuide();
  const workflow = readFileSync("docs/platform/SUBSCRIPTION_WORKFLOWS.md", "utf8");
  expect(guide).toContain("If this renewal forward is pending on your installation, start this checklist before applying it. It applies to installations upgrading from Platform 1.0.0 through 1.4.x.");
  expect(workflow).toContain("If this renewal forward is pending, follow the\n"
    + "[stale renewal upgrade checklist](../../packages/core/docs/guide/upgrade/database-migrations.md#reconcile-stale-native-renewals)\n"
    + "before applying it. Complete the checklist before resuming renewal or retry dispatch.");
  expect(guide).toContain("## Reconcile stale native renewals\n");
  const fromGit = (revision: string, file: string) => execFileSync("git", ["show", `${revision}:${file}`], { encoding: "utf8" });
  const manifestPath = "config/platform-migration-manifest.json";
  const released = JSON.parse(fromGit("openlup-platform-v1.4.0", manifestPath));
  const candidate = JSON.parse(readFileSync(manifestPath, "utf8"));
  for (const plan of [released, released.qualified, released.qualifiedAdmin]) {
    expect(plan.forward.some(({ file }: { file: string }) => renewalTemplateForward.test(file))).toBe(false);
  }
  for (const plan of [candidate, candidate.qualified, candidate.qualifiedAdmin]) {
    expect(plan.forward.filter(({ file }: { file: string }) => renewalTemplateForward.test(file))).toHaveLength(1);
  }
  const releasedPage = "packages/core/docs/guide/upgrade/v1-4-0.md";
  const releasedPageText = readFileSync(releasedPage, "utf8");
  // Each release bump re-pins the page's links to the prepared tag; nothing else on the released page may change.
  const prepared = JSON.parse(readFileSync("packages/core/package.json", "utf8")).version as string;
  expect(createHash("sha256").update(releasedPageText.replaceAll(`/blob/openlup-core-v${prepared}/`, "/blob/openlup-core-v1.4.0/")).digest("hex"))
    .toBe("91cb369c12542904ece4f6399e798eae1f759876bdee96930ddff724ada6630e");
});


it("uses persisted gaps across column INSERT, inherited authority, replay and owner repair", async () => {
  const f = await renewalPurchase(), d = await deps(f.subscriptionId, "succeeded");
  const originalDue = d.due.scheduledAt, deliveredAt = days(originalDue, 1), shifted = days(deliveredAt, facts.cadenceDays);
  const held = await d.input.store.buildCycleSnapshots(d.due);
  await resizeForRenewal(f);
  await expect(runtime.query(rawClaim, claimWire(d, held))).rejects.toMatchObject(staleClaim);
  await rpc("subscription_delivery_alignment_set_mode", ["auto_align"], admin);
  const role = "upgrade_alignment_parent";
  await admin.query(`CREATE ROLE upgrade_alignment_parent; CREATE ROLE upgrade_arrival_member INHERIT;
    GRANT upgrade_alignment_parent TO upgrade_arrival_member;
    GRANT SELECT ON public.commerce_orders, public.subscription_cycles, public.subscriptions TO upgrade_arrival_member;
    GRANT INSERT (id, order_id, port_key, provider_type, create_idempotency_key, delivered_at)
      ON public.fulfillment_shipments TO upgrade_arrival_member`);
  const writer = await admin.connect();
  try {
    const qualified = await renewalPurchase(false, undefined, days(at, 3));
    const first = randomUUID(), shipment = randomUUID();
    const insert = (id: string, orderId: string, arrived: string) => writer.query(
      `INSERT INTO public.fulfillment_shipments(id, order_id, port_key, provider_type, create_idempotency_key, delivered_at)
       VALUES($1::uuid,$2,'g7-parcels','3pl',($1::uuid)::text,$3)`, [id, orderId, arrived]);
    await grantArrivalAlignment(role);
    await writer.query("BEGIN; SET LOCAL ROLE upgrade_arrival_member");
    expect((await writer.query(`SELECT has_table_privilege('public.fulfillment_shipments','INSERT') AS full_insert,
      has_column_privilege('public.fulfillment_shipments','delivered_at','UPDATE') AS arrival_update`)).rows)
      .toEqual([{ full_insert: false, arrival_update: false }]);
    const qualifiedAt = days(deliveredAt, 4);
    await insert(first, qualified.orderId, qualifiedAt);
    await writer.query("COMMIT");
    expect(await alignmentState(admin, qualified.subscriptionId)).toMatchObject({
      next_cycle_at: new Date(days(qualifiedAt, facts.cadenceDays)), cases: [{ state: "aligned" }],
    });

    await admin.query("REVOKE UPDATE (next_cycle_at) ON public.subscriptions FROM upgrade_alignment_parent");
    const before = await alignmentState(admin, f.subscriptionId);
    await writer.query("BEGIN; SET LOCAL ROLE upgrade_arrival_member");
    await insert(shipment, f.orderId, deliveredAt);
    // The old writer is still admitted while the new route receives evidence.
    expect(await recordArrival(first, qualifiedAt, runtime)).toMatchObject({ replayed: false });
    expect(await readRenewalUpgradeReport(admin, { afterCut: async () => { await writer.query("COMMIT"); } }))
      .toEqual({ operations: [], alignment: [] });
    expect(await alignmentState(admin, f.subscriptionId)).toEqual(before);
    const listed = reportGap(f.subscriptionId, shipment, { observed_due_at: new Date(originalDue),
      latest_delivery_at: new Date(deliveredAt), occupying_operation_id: null });
    expect((await readRenewalUpgradeReport(admin)).alignment).toEqual([listed]);
    await grantArrivalAlignment(role);
    await admin.query("REVOKE INSERT (id, order_id, port_key, provider_type, create_idempotency_key, delivered_at) ON public.fulfillment_shipments FROM upgrade_arrival_member");
    // Already recorded chronology stays unchanged even when the next writer has full authority.
    expect(await recordArrival(shipment, deliveredAt, runtime)).toMatchObject({ replayed: false });
    expect(await alignmentState(admin, f.subscriptionId)).toEqual(before);
    expect((await readRenewalUpgradeReport(admin)).alignment).toEqual([listed]);
    await repairAlignment(admin, f.subscriptionId);
    const repaired = await alignmentState(admin, f.subscriptionId);
    expect(repaired).toMatchObject({ next_cycle_at: new Date(shifted),
      cases: [{ shipment_id: shipment, state: "aligned", evidence_kind: "overdue_renewal" }] });
    await repairAlignment(admin, f.subscriptionId);
    expect(await alignmentState(admin, f.subscriptionId)).toEqual(repaired);
    expect((await readRenewalUpgradeReport(admin)).alignment).toEqual([]);
    expect(await binding(d, () => deliveredAt).services.run()).toMatchObject({ renewals: [] });
    expect(await binding(d, () => shifted).services.run()).toMatchObject({ renewals: [{ status: "succeeded" }] });
    expect(d.execute.mock.calls.map(([charge]) => charge.amountMinor)).toEqual([300]);
  } finally {
    await writer.query("ROLLBACK");
    writer.release();
    await admin.query("DROP OWNED BY upgrade_arrival_member, upgrade_alignment_parent; DROP ROLE upgrade_arrival_member, upgrade_alignment_parent");
  }
}, 30_000);

it("checks delivery effects under the authority of the tracking command owner", async () => {
  const signature = "public.fulfillment_operator_record_tracking(text,uuid,jsonb,uuid)";
  const withoutTracking = "public.fulfillment_intake_record_delivery_without_tracking(text,uuid,uuid)";
  const deliveredAt = days(now, 1), shifted = new Date(days(deliveredAt, facts.cadenceDays));
  const subjects = await Promise.all([renewalPurchase(), renewalPurchase(), renewalPurchase()]);
  const [qualified, deficient, delegated] = await Promise.all(subjects.map(async f => ({ ...f, shipment: await parcel(f.orderId) })));
  await admin.query("UPDATE public.fulfillment_shipments SET status='handed_over',created_at=$2 WHERE id=ANY($1::uuid[])",
    [[qualified!.shipment, deficient!.shipment, delegated!.shipment], now]);
  await rpc("subscription_delivery_alignment_set_mode", ["auto_align"], admin);
  const client = await admin.connect();
  try {
    await client.query(`BEGIN;
      CREATE ROLE upgrade_tracking_caller; CREATE ROLE upgrade_tracking_owner BYPASSRLS;
      GRANT USAGE ON SCHEMA public TO upgrade_tracking_caller,upgrade_tracking_owner;
      GRANT pg_read_all_data TO upgrade_tracking_owner;
      GRANT UPDATE (updated_at) ON public.subscriptions,public.subscription_delivery_alignment_cases TO upgrade_tracking_owner;
      GRANT UPDATE (status,delivered_at,updated_at) ON public.fulfillment_shipments TO upgrade_tracking_owner;
      GRANT INSERT ON public.fulfillment_operator_receipts,public.fulfillment_shipment_operations,
        public.subscription_delivery_alignment_arrivals,public.outbox_events TO upgrade_tracking_owner;
      GRANT EXECUTE ON FUNCTION public.${arrivalSignature},public.fulfillment_emit_shipment_dispatched(uuid) TO upgrade_tracking_owner;
      GRANT EXECUTE ON FUNCTION ${signature},${withoutTracking} TO upgrade_tracking_caller`);
    const direct = (shipment: string) => rpc("fulfillment_operator_record_tracking",
      [`tracking:${shipment}`, shipment, { status: "delivered", rawEvent: { occurredAt: deliveredAt } }, null], client);
    await client.query("SET LOCAL ROLE upgrade_tracking_caller");
    expect((await client.query(`SELECT has_column_privilege('public.fulfillment_shipments','delivered_at','UPDATE') AS direct`)).rows)
      .toEqual([{ direct: false }]);
    expect(await direct(qualified!.shipment)).toMatchObject({ status: "delivered" });
    await client.query(`RESET ROLE; ALTER FUNCTION ${signature} OWNER TO upgrade_tracking_owner; SET LOCAL ROLE upgrade_tracking_caller`);
    expect(await direct(deficient!.shipment)).toMatchObject({ status: "delivered" });
    await client.query("RESET ROLE");
    const { shipment, orderId } = delegated!, dispatch = randomUUID(), event = randomUUID();
    await client.query(`INSERT INTO public.fulfillment_dispatch_refs
      (id,request_key,shipment_id,order_id,parcel_ref,mode,status,evidence)
      VALUES($1,$4,$2,$3,$4,'live','created','{"providerRef":"fixture-carrier"}')`, [dispatch, shipment, orderId, event]);
    await client.query(`INSERT INTO public.shipment_external_refs(shipment_id,ref_role,provider_kind,external_id)
      VALUES($1,'tracking','fixture-carrier',$2)`, [shipment, event]);
    await rpc("fulfillment_intake_record_observation", [event, shipment, { eventKey: event, trackingRefs: [],
      correlation: { fulfillmentRef: shipment }, intake: { occurredAt: deliveredAt, occurrenceKey: event },
      fact: { providerKind: "fixture-carrier", canonicalStatus: "delivered", occurredAt: deliveredAt,
        rawEvent: { reference: event }, provenance: { source: "provider_webhook", authority: "provider_asserted" } } }, days(deliveredAt, 0.001)], client);
    await client.query(`INSERT INTO public.fulfillment_operator_status_evidence
      (event_key,shipment_id,provider_status,occurred_at,canonical_status,occurrence_key)
      VALUES($1,$2,'delivered',$3,'delivered',$1)`, [event, shipment, deliveredAt]);
    await client.query("SET LOCAL ROLE upgrade_tracking_caller");
    expect(await rpc("fulfillment_intake_record_delivery_without_tracking", [event, dispatch, shipment], client)).toEqual({ readBack: true });
    await client.query("RESET ROLE");
    const { rows: gaps } = await client.query(upgradeReportStatements()[3]);
    expect(gaps).toEqual([deficient!, delegated!].sort((a, b) => a.subscriptionId.localeCompare(b.subscriptionId))
      .map(f => reportGap(f.subscriptionId, f.shipment)));
    expect((await client.query("SELECT next_cycle_at FROM public.subscriptions WHERE id=$1", [qualified!.subscriptionId])).rows)
      .toEqual([{ next_cycle_at: shifted }]);
  } finally { await client.query("ROLLBACK"); client.release(); }
}, 30_000);

it.each([true, false])("keeps rewrites outside the report cut (deferred=%s)", async defer => {
  const f = await renewalPurchase(), shipment = await parcel(f.orderId);
  await recordArrival(shipment, days(now, 1), runtime);
  await rpc("subscription_delivery_alignment_set_mode", ["auto_align"], admin);
  const rewrite = () => admin.query("ALTER TABLE public.fulfillment_shipments ADD COLUMN rewrite_witness timestamptz DEFAULT clock_timestamp()");
  const listed = [reportGap(f.subscriptionId, shipment)];
  try {
    const cut = await readRenewalUpgradeReport(admin, { afterCut: async () => { if (!defer) await rewrite(); } });
    expect(cut.alignment).toEqual(defer ? listed : []);
    if (defer) await rewrite();
    expect((await readRenewalUpgradeReport(admin)).alignment).toEqual(listed);
  } finally { await admin.query("ALTER TABLE public.fulfillment_shipments DROP COLUMN IF EXISTS rewrite_witness"); }
}, 30_000);

it.each(["deferred", "raced", "already present"])("fences real OMS replacements through owner repair (%s)", async arm => {
  const f = await renewalPurchase(), shipment = await parcel(f.orderId), deliveredAt = days(now, 1);
  const intake = await renewalPurchase(), intakeShipment = await parcel(intake.orderId);
  await recordArrival(shipment, deliveredAt, runtime);
  const actor = randomUUID();
  await admin.query("INSERT INTO public.commerce_operators(id,label) VALUES($1,'Fixture operator')", [actor]);
  await rpc("fulfillment_capture_parcel_contact", [shipment, { schemaVersion: 1, source: "contact", revision: 1,
    recipientName: "Recipient", contactPhone: "+000001", line1: "Fixture street", city: "Example", postalCode: "00000", country: "ZZ",
    selectedDelivery: { providerKind: "warehouse", deliveryKind: "courier" } }], admin);
  const replace = () => rpc("commerce_oms_request_replacement_shipment",
    [`replacement:${shipment}`, f.orderId, "lost", actor, "warehouse", facts.stockSourceKey, {}], runtime);
  await rpc("subscription_delivery_alignment_set_mode", ["auto_align"], admin);
  const before = await alignmentState(admin, f.subscriptionId);
  if (arm === "already present") {
    await replace();
    expect((await readRenewalUpgradeReport(admin)).alignment).toEqual([]);
    await repairAlignment(admin, f.subscriptionId);
    expect(await alignmentState(admin, f.subscriptionId)).toEqual(before);
    return;
  }

  expect((await readRenewalUpgradeReport(admin)).alignment).toEqual([reportGap(f.subscriptionId, shipment)]);
  const barrier = await admin.connect();
  let pending: Promise<void> | undefined;
  try {
    await barrier.query("BEGIN; SELECT pg_advisory_xact_lock(71642, 1)");
    pending = repairAlignment(admin, f.subscriptionId, ownerRepairSql(f.subscriptionId).replace(
      "    PERFORM public.subscription_delivery_alignment_upsert_case(",
      "    PERFORM pg_advisory_xact_lock(71642, 1);\n    PERFORM public.subscription_delivery_alignment_upsert_case("));
    void pending.catch(() => {});
    await expect.poll(async () => (await admin.query(`SELECT EXISTS (
      SELECT 1 FROM pg_locks WHERE locktype='advisory' AND classid=71642 AND objid=1 AND NOT granted) AS waiting`)).rows,
    { timeout: 10_000 }).toEqual([{ waiting: true }]);
    if (arm === "raced") await replace();
    await recordArrival(intakeShipment, deliveredAt, runtime);
    await barrier.query("COMMIT");
    await pending;
    expect((await readRenewalUpgradeReport(admin)).alignment).toEqual([]);
    expect(await alignmentState(admin, f.subscriptionId)).toMatchObject({
      next_cycle_at: new Date(days(deliveredAt, facts.cadenceDays)), cases: [{ state: "aligned" }],
    });
    expect((await admin.query("SELECT delivered_at FROM public.fulfillment_shipments WHERE replaces_shipment_id=$1", [shipment])).rows)
      .toEqual(arm === "raced" ? [{ delivered_at: null }] : []);
    if (arm === "deferred") await replace();
  } finally {
    await barrier.query("ROLLBACK");
    await pending?.catch(() => {});
    barrier.release();
  }
}, 30_000);


it("lists the claimed, reserved, and unknown legacy cohort until reconciled", async () => {
  await withTemplateUpgrade(async target => {
    const { owner, db, applyForward } = target, transact = upgradeTransaction(db);
    const ordinary = await upgradeRenewal(target), reserved = await upgradeRenewal(target, { retained: true });
    const claim = await ordinary.claim(), reservation = await reserved.claim();
    await reserveIncumbent(reserved.d, reservation);
    const legacy = await upgradeRenewal(target, { edited: false });
    const old = await createPostgresAutomaticRenewalPort(db).buildCycleSnapshots(legacy.d.due);
    const wire = [automaticRenewalIdentity(old.subscriptionId, old.scheduledAt), automaticRenewalFingerprint(old), old];
    const legacyId = JSON.parse((await db.query(rawClaim, [...wire, now])).rows[0].result).operationId;
    await resizeForRenewal(legacy.f, transact);

    const signatures = [
      "commerce_prepare_subscription_renewal(uuid,uuid,timestamptz)",
      "subscription_retry_prepare(uuid,text,jsonb,timestamptz)",
      "payment_provider_attempt_prepare(text,uuid,text,text,text,text,text,jsonb)",
      "payment_simulator_begin_attempt(text,uuid,text,jsonb,timestamptz)",
      "commerce_acknowledge_subscription_renewal_attempt(uuid,text,text,timestamptz)",
    ];
    const owners = async () => (await owner.query(`SELECT name, pg_get_functiondef(('public.'||name)::regprocedure) AS definition,
      proacl, proowner FROM unnest($1::text[]) AS name JOIN pg_proc
      ON pg_proc.oid = ('public.'||name)::regprocedure ORDER BY name`, [signatures])).rows;
    const predecessor = await owners();
    expect(predecessor).toHaveLength(signatures.length);
    const bytes = await frozenOperation(db, claim.operationId);
    await applyForward();
    expect(await owners()).toEqual(predecessor);
    expect((await owner.query(`SELECT column_name, data_type, is_nullable FROM information_schema.columns
      WHERE table_schema='public' AND table_name='subscription_renewal_upgrade_cohort' ORDER BY ordinal_position`)).rows)
      .toEqual([{ column_name: "renewal_operation_id", data_type: "uuid", is_nullable: "NO" },
        { column_name: "unknown_provenance", data_type: "boolean", is_nullable: "NO" }]);
    expect((await owner.query(`SELECT contype FROM pg_constraint
      WHERE conrelid='public.subscription_renewal_upgrade_cohort'::regclass AND contype IN ('p','f')`)).rows)
      .toEqual([{ contype: "p" }]);
    await expect(db.query("SELECT renewal_operation_id FROM public.subscription_renewal_upgrade_cohort"))
      .rejects.toMatchObject({ code: "42501" });
    const before = await allPublicRows(owner);
    const rows = await renewalUpgradeReport(owner);
    expect(rows.map(row => row.operation_id)).toEqual([claim.operationId, reservation.operationId, legacyId].sort());
    expect(rows).toEqual(expect.arrayContaining([
      reportRow(claim.operationId, ["first_charge"], { operation_state: "claimed" }),
      reportRow(reservation.operationId, ["first_charge"], { operation_state: "reserved", reservation_state: "held" }),
      reportRow(legacyId, ["first_charge", "unknown_provenance"], { frozen_amount_minor: 200 }),
    ]));
    expect(await allPublicRows(owner)).toEqual(before);

    const takeover = JSON.parse((await db.query(rawClaim, claimWire(ordinary.d, ordinary.snapshot, undefined, later))).rows[0].result);
    expect(takeover).toMatchObject({ operationId: claim.operationId, acquired: true, claimGeneration: 2 });
    expect(await frozenOperation(db, claim.operationId)).toEqual(bytes);
    expect((await owner.query("SELECT renewal_operation_id FROM public.subscription_renewal_upgrade_cohort WHERE renewal_operation_id=$1",
      [claim.operationId])).rows).toEqual([{ renewal_operation_id: claim.operationId }]);
    // Connected restore requires a source at the target's current inventory.
    const report = await renewalUpgradeReport(owner);
    await target.applyCurrent();
    expect(await renewalUpgradeReport(owner)).toEqual(report);
    const packet = await captureStore(owner, "renewal-upgrade-source");
    await withRestoredStore(packet, async restored => {
      expect(await renewalUpgradeReport(restored.owner)).toEqual(await renewalUpgradeReport(owner));
    });
    await refuseUnprepared(ordinary, takeover, later);
    await rpc("fulfillment_release_subscription_renewal", [reservation.operationId, reservation.claimToken, "upgrade_reconciled", now], db);
    const legacyReplay = JSON.parse((await db.query(rawClaim, [...wire, now])).rows[0].result);
    expect(legacyReplay).toMatchObject({ operationId: legacyId, replayed: true });
    await rpc("fulfillment_release_subscription_renewal", [legacyId, legacyReplay.claimToken, "upgrade_reconciled", now], db);
    expect(await renewalUpgradeReport(owner)).toEqual([]);
  });
}, postgresSetupTimeoutMs);

it("omits a held v1 billing root attached to a v3 occurrence from the upgrade report", async () => {
  await withTemplateUpgrade(async target => {
    const { owner, applyForward } = target;
    const { f, d, claim } = await upgradeRenewal(target);
    const root = await claim();
    await reserveIncumbent(d, root);
    await applyForward();
    expect((await owner.query(`SELECT o.cycle_snapshot->>'contractVersion' AS wire
      FROM public.subscription_renewal_operations o JOIN public.subscription_renewal_upgrade_cohort c
      ON c.renewal_operation_id=o.id WHERE o.id=$1`, [root.operationId])).rows)
      .toEqual([{ wire: "platform.subscription.renewal.v1" }]);
    const held = reportRow(root.operationId, ["first_charge"], { operation_state: "reserved", reservation_state: "held" });
    const cycleKey = randomUUID();
    await owner.query(`INSERT INTO public.subscription_cycle_occurrences
      (cycle_key,subscription_id,client_id,original_anchor_at,effective_due_at,cadence_seconds,rail,lifecycle,is_current)
      VALUES($1,$2,$3,$4,$5,2419200,'v3','active',true)`,
    [cycleKey, f.subscriptionId, f.clientId, d.due.scheduledAt, days(d.due.scheduledAt, 1)]);
    expect(await renewalUpgradeReport(owner)).toEqual([held]);
    await attachRenewalGeneration(owner, cycleKey, root.operationId);
    expect(await renewalUpgradeReport(owner)).toEqual([]);
    await selectRenewalGeneration(owner, cycleKey, root.operationId);
    expect(await renewalUpgradeReport(owner)).toEqual([]);
  });
}, postgresSetupTimeoutMs);

it("reports legacy billing with only a shipping reference in the order snapshot", async () => {
  await withTemplateUpgrade(async target => {
    const { db, owner, applyForward } = target;
    const entry = await upgradeRenewal(target, { edited: false });
    const old = await createPostgresAutomaticRenewalPort(db).buildCycleSnapshots(entry.d.due);
    const snapshot = { ...old, orderSnapshot: { shippingAddressRef: entry.snapshot.orderSnapshot.shippingAddressRef } };
    expect(snapshot.orderSnapshot).toEqual({ shippingAddressRef: expect.any(String) });
    const identity = automaticRenewalIdentity(old.subscriptionId, old.scheduledAt);
    const op = JSON.parse((await db.query(rawClaim, [identity, automaticRenewalFingerprint(snapshot), snapshot, now])).rows[0].result);
    expect(op).toMatchObject({ acquired: true });
    await resizeForRenewal(entry.f, upgradeTransaction(db));
    await applyForward();
    expect(await renewalUpgradeReport(owner)).toEqual([reportRow(op.operationId, ["first_charge", "unknown_provenance"], {
      frozen_amount_minor: 200,
    })]);

    await reserveIncumbent(entry.d, op);
    const prepared = await entry.d.input.settlement.prepareRenewal({ operationId: op.operationId, claimToken: op.claimToken, now });
    expect(await renewalAmounts(db, prepared.orderId)).toEqual([{ order: 200, intent: 200 }]);
    await mainSettlement(db).recordTerminalOutcome({ operationId: op.operationId,
      operationFingerprint: op.operationFingerprint, eventKey: `upgrade-refusal:${op.operationId}`,
      occurredAt: later, outcome: "refused", externalRef: null, reason: "upgrade_reconciled" });
    await closeOrder(target, prepared.orderId);
    expect(await renewalUpgradeReport(owner)).toEqual([]);
  });
}, postgresSetupTimeoutMs);

it("reports historical billing markers without a usable template version", async () => {
  await withTemplateUpgrade(async target => {
    const { db, owner, applyForward } = target;
    const legacy = createPostgresAutomaticRenewalPort(db);
    const claims: { operationId: string; claimToken: string }[] = [];
    for (const markers of [
      { frozenRevision: "native.purchase-renewal.v1" },
      { templateSnapshot: { version: "1" } },
      { templateSnapshot: { version: 2147483648 } },
    ]) {
      const entry = await upgradeRenewal(target, { edited: false });
      const snapshot = { ...await legacy.buildCycleSnapshots(entry.d.due), ...markers };
      const identity = automaticRenewalIdentity(snapshot.subscriptionId, snapshot.scheduledAt);
      const op = JSON.parse((await db.query(rawClaim, [identity, automaticRenewalFingerprint(snapshot), snapshot, now])).rows[0].result);
      expect(op).toMatchObject({ acquired: true });
      claims.push(op);
      await resizeForRenewal(entry.f, upgradeTransaction(db));
    }
    await applyForward();
    expect(await renewalUpgradeReport(owner)).toEqual(claims.sort((a, b) => a.operationId.localeCompare(b.operationId))
      .map(op => reportRow(op.operationId, ["first_charge", "unknown_provenance"], { frozen_amount_minor: 200 })));
    for (const op of claims) {
      await rpc("fulfillment_release_subscription_renewal", [op.operationId, op.claimToken, "upgrade_reconciled", now], db);
    }
    expect(await renewalUpgradeReport(owner)).toEqual([]);
  });
}, postgresSetupTimeoutMs);

async function verifyCaseFreeArrival(owner: Pool, direct: Pool, shipmentId: string, subscriptionId: string) {
  const requestKey = `verified:${shipmentId}`, deliveredAt = days(at, 35), evidenceRef = `evidence:${shipmentId}`;
  const cases = () => owner.query("SELECT id FROM public.subscription_delivery_alignment_cases WHERE subscription_id=$1", [subscriptionId]);
  const due = () => owner.query("SELECT next_cycle_at FROM public.subscriptions WHERE id=$1", [subscriptionId]);
  expect((await cases()).rows).toEqual([]);
  const before = (await due()).rows;
  expect(await rpc("fulfillment_record_alignment_arrival", [requestKey, shipmentId, deliveredAt, evidenceRef], direct))
    .toEqual({ replayed: false });
  expect((await owner.query(`SELECT a.shipment_id, a.evidence_ref, a.delivered_at, s.delivered_at AS shipment_delivered_at
    FROM public.subscription_delivery_alignment_arrivals a
    JOIN public.fulfillment_shipments s ON s.id=a.shipment_id WHERE a.request_key=$1`, [requestKey])).rows)
    .toEqual([{ shipment_id: shipmentId, evidence_ref: evidenceRef,
      delivered_at: new Date(deliveredAt), shipment_delivered_at: new Date(deliveredAt) }]);
  expect((await cases()).rows).toEqual([]);
  expect((await due()).rows).toEqual(before);
}

it("preserves first claims and case-free arrivals for an existing directly granted runtime login", async () => {
  await withTemplateUpgrade(async target => {
    const { db, owner } = target;
    const before = await upgradeRenewal(target, { edited: false });
    const fresh = await upgradeRenewal(target, { edited: false });
    const stale = await upgradeRenewal(target);
    const beforeParcel = await parcel(before.f.orderId, db);
    const afterParcel = await parcel(fresh.f.orderId, db);
    const role = "renewal_direct_claim", password = randomUUID();
    await owner.query(`CREATE ROLE renewal_direct_claim LOGIN PASSWORD '${password}';
      GRANT USAGE ON SCHEMA public TO renewal_direct_claim;
      GRANT EXECUTE ON FUNCTION public.${dueClaimSignature},
        public.${arrivalSignature},
        public.subscription_renewal_identity(uuid,timestamptz),
        public.subscription_renewal_operation_response(public.subscription_renewal_operations,boolean,boolean,text) TO renewal_direct_claim;
      GRANT SELECT,UPDATE ON public.subscriptions TO renewal_direct_claim;
      GRANT SELECT,INSERT,UPDATE ON public.subscription_renewal_operations TO renewal_direct_claim;
      GRANT SELECT,INSERT ON public.subscription_delivery_alignment_arrivals TO renewal_direct_claim;
      GRANT UPDATE (delivered_at,updated_at) ON public.fulfillment_shipments TO renewal_direct_claim;
      GRANT UPDATE (updated_at) ON public.subscription_delivery_alignment_cases TO renewal_direct_claim;
      GRANT SELECT ON public.subscription_renewal_terms,public.fulfillment_inventory_reservations,
        public.subscription_cycles,public.commerce_orders,public.commerce_settlement_intents,
        public.fulfillment_shipments,public.subscription_delivery_alignment_cases TO renewal_direct_claim`);
    const url = new URL(loginConnection(target.connectionString, role));
    url.password = password;
    const direct = new Pool({ connectionString: url.toString() });
    try {
      expect((await direct.query(`SELECT session_user, current_user,
        pg_has_role(current_user,'service_role','MEMBER') AS service_member`)).rows)
        .toEqual([{ session_user: role, current_user: role, service_member: false }]);
      const claim = async (entry: typeof fresh) =>
        JSON.parse((await direct.query(rawClaim, claimWire(entry.d, entry.snapshot))).rows[0].result);
      expect(await rpc("subscription_delivery_alignment_get_mode", [], owner)).toBe("off");
      await verifyCaseFreeArrival(owner, direct, beforeParcel, before.f.subscriptionId);
      expect(await claim(before)).toMatchObject({ acquired: true });
      const readAuthority = async () => (await owner.query<{ authority: string }>(`SELECT json_build_array(
        claim.proacl::text, claim.proowner, claim.prosecdef, claim.provolatile, claim.proconfig,
        delivery.proacl::text, t.oid, t.tgrelid, t.tgfoid, t.tgenabled, pg_get_triggerdef(t.oid)
      )::text AS authority
      FROM pg_trigger t
      JOIN pg_proc delivery ON delivery.oid=t.tgfoid
      JOIN pg_proc claim ON claim.oid=$1::regprocedure
      WHERE t.tgrelid='public.fulfillment_shipments'::regclass
        AND t.tgname='trg_subscription_delivery_alignment_on_delivery'
        AND delivery.oid=$2::regprocedure`, [`public.${dueClaimSignature}`, `public.${deliveryTriggerSignature}`])).rows[0]?.authority;
      const authority = await readAuthority();
      expect(authority).toBeDefined();
      await applyTemplateForwardWithCustomGrants(owner);
      expect(await readAuthority()).toBe(authority);
      expect(await rpc("subscription_delivery_alignment_get_mode", [], owner)).toBe("off");
      await verifyCaseFreeArrival(owner, direct, afterParcel, fresh.f.subscriptionId);
      expect(await claim(fresh)).toMatchObject({ acquired: true });
      await expect(claim(stale)).rejects.toMatchObject(staleClaim);
      expect((await db.query("SELECT id FROM public.subscription_renewal_operations WHERE subscription_id=$1",
        [stale.f.subscriptionId])).rows).toEqual([]);
    } finally {
      await direct.end();
    }
  }, { isolated: true });
}, postgresSetupTimeoutMs);

it("preserves arrival and claim authority for an existing directly granted fulfillment login", async () => {
  await withTemplateUpgrade(async target => {
    const { db, owner } = target;
    const entry = await upgradeRenewal(target, { edited: false });
    const arrivals: { shipmentId: string; subscriptionId: string }[] = [];
    for (let i = 0; i < 3; i++) {
      const { orderId, subscriptionId } = await renewalPurchase(false, target);
      arrivals.push({ shipmentId: await parcel(orderId, db), subscriptionId });
    }
    const role = "renewal_direct_arrival", password = randomUUID();
    // Model an installation that restricts the claim RPC to its renewal logins.
    await owner.query(`REVOKE EXECUTE ON FUNCTION public.${dueClaimSignature} FROM PUBLIC;
      CREATE ROLE renewal_direct_arrival LOGIN PASSWORD '${password}';
      GRANT USAGE ON SCHEMA public TO renewal_direct_arrival;
      GRANT EXECUTE ON FUNCTION public.${arrivalSignature} TO renewal_direct_arrival;
      GRANT SELECT,INSERT ON public.subscription_delivery_alignment_arrivals TO renewal_direct_arrival;
      GRANT SELECT ON public.fulfillment_shipments,public.commerce_orders,public.subscription_cycles,
        public.subscriptions,public.subscription_delivery_alignment_cases TO renewal_direct_arrival;
      GRANT UPDATE (delivered_at,updated_at) ON public.fulfillment_shipments TO renewal_direct_arrival;
      GRANT UPDATE (updated_at) ON public.subscriptions,public.subscription_delivery_alignment_cases TO renewal_direct_arrival`);
    const url = new URL(loginConnection(target.connectionString, role));
    url.password = password;
    const direct = new Pool({ connectionString: url.toString() });
    try {
      expect((await direct.query(`SELECT session_user, current_user,
        pg_has_role(current_user,'service_role','MEMBER') AS service_member,
        has_function_privilege('public.subscription_delivery_alignment_get_mode()', 'EXECUTE') AS read_mode`)).rows)
        .toEqual([{ session_user: role, current_user: role, service_member: false, read_mode: false }]);
      const arrival = ({ shipmentId, subscriptionId }: (typeof arrivals)[number]) =>
        verifyCaseFreeArrival(owner, direct, shipmentId, subscriptionId);
      const readClaimAcl = async () => (await owner.query<{ acl: string | null }>(
        "SELECT proacl::text AS acl FROM pg_proc WHERE oid=$1::regprocedure", [`public.${dueClaimSignature}`])).rows[0]!.acl;
      const expectClaimRefused = async () =>
        expect(direct.query(rawClaim, claimWire(entry.d, entry.snapshot))).rejects.toMatchObject({
          code: "42501", message: "permission denied for function subscription_claim_due_renewal",
        });
      const acl = await Promise.all([deliveryTriggerSignature, arrivalSignature].map(signature => generationAcl(owner, signature)));
      expect(acl.map(([routine]) => routine.definer)).toEqual([false, false]);
      expect(await rpc("subscription_delivery_alignment_get_mode", [], owner)).toBe("off");
      await arrival(arrivals[0]!);
      const claimAcl = await readClaimAcl();
      await expectClaimRefused();
      await applyTemplateForwardWithCustomGrants(owner);
      expect(await Promise.all([deliveryTriggerSignature, arrivalSignature].map(signature => generationAcl(owner, signature))))
        .toEqual(acl);
      await arrival(arrivals[1]!);
      await expectClaimRefused();
      expect(await readClaimAcl()).toBe(claimAcl);

      // A mode reader alone still lacks the fallback's other capabilities.
      await owner.query(`GRANT EXECUTE ON FUNCTION public.subscription_delivery_alignment_get_mode() TO renewal_direct_arrival;
        GRANT SELECT ON public.subscription_delivery_alignment_control TO renewal_direct_arrival`);
      await rpc("subscription_delivery_alignment_set_mode", ["auto_align"], owner);
      expect(await rpc("subscription_delivery_alignment_get_mode", [], direct)).toBe("auto_align");
      await arrival(arrivals[2]!);
      expect((await readRenewalUpgradeReport(owner)).alignment).toEqual(arrivals
        .sort((one, two) => one.subscriptionId.localeCompare(two.subscriptionId))
        .map(({ subscriptionId, shipmentId }) => reportGap(subscriptionId, shipmentId, { occupying_operation_id: null })));
    } finally {
      await direct.end();
    }
  }, { isolated: true });
}, postgresSetupTimeoutMs);


it("keeps occupied gaps visible and repairs only after exact owner disposition", async () => {
  await withTemplateUpgrade(async target => {
    const { db, owner, applyForward } = target;
    const entry = await upgradeRenewal(target, { edited: false }), prepared = await upgradeRenewal(target, { edited: false });
    const { f, d, snapshot } = entry, shipment = await parcel(f.orderId, db), second = await parcel(prepared.f.orderId, db);
    const deliveredAt = days(d.due.scheduledAt, 1), shifted = days(deliveredAt, facts.cadenceDays);
    // The incumbent case-free arrival leaves the due date alone.
    await recordArrival(shipment, deliveredAt, db);
    await recordArrival(second, deliveredAt, db);
    const op = await entry.claim(), competing = await prepareIncumbent(prepared);
    const frozen = await frozenOperation(db, op.operationId);
    await applyForward();
    await rpc("subscription_delivery_alignment_set_mode", ["auto_align"], owner);
    const expected = (state: string) => [
      reportGap(f.subscriptionId, shipment, { occupying_operation_id: op.operationId, occupying_operation_state: state }),
      reportGap(prepared.f.subscriptionId, second, { occupying_operation_id: competing.op.operationId, successor_cycle_id: competing.prepared.cycleId }),
    ];
    const report = await readRenewalUpgradeReport(owner);
    expect(report.operations).toEqual([]);
    expect(report.alignment).toHaveLength(2);
    expect(report.alignment).toEqual(expect.arrayContaining(expected("claimed")));
    for (const id of [f.subscriptionId, prepared.f.subscriptionId]) {
      const before = await alignmentState(owner, id);
      await repairAlignment(owner, id);
      expect(await alignmentState(owner, id)).toEqual(before);
    }
    await reserveIncumbent(d, op);
    const reserved = await alignmentState(owner, f.subscriptionId);
    expect((await readRenewalUpgradeReport(owner)).alignment).toEqual(expect.arrayContaining(expected("reserved")));
    await repairAlignment(owner, f.subscriptionId);
    expect(await alignmentState(owner, f.subscriptionId)).toEqual(reserved);
    const takeover = JSON.parse((await db.query(rawClaim, claimWire(d, snapshot, undefined, later))).rows[0].result);
    expect(takeover).toMatchObject({ operationId: op.operationId, acquired: true });
    await rpc("fulfillment_release_subscription_renewal", [op.operationId, takeover.claimToken, "upgrade_reconciled", later], db);
    expect((await readRenewalUpgradeReport(owner)).alignment).toEqual(expect.arrayContaining(expected("refused")));
    await repairAlignment(owner, f.subscriptionId);
    expect(await frozenOperation(db, op.operationId)).toEqual(frozen);
    expect((await readRenewalUpgradeReport(owner)).alignment).toEqual([expected("refused")[1]]);
    await closeUnsent(competing, target);
    await closeWaitingRetry(db, competing, competing.op.operationId, later);
    const tick = binding(d, () => deliveredAt, upgradeTransaction(db), db);
    expect(await tick.services.run()).toMatchObject({ renewals: [] });
    expect(await binding(d, () => shifted, upgradeTransaction(db), db).services.run())
      .toMatchObject({ renewals: [{ status: "succeeded" }] });
    expect(d.execute.mock.calls.map(([charge]) => charge.amountMinor)).toEqual([200]);
  });
}, postgresSetupTimeoutMs);

it.each(["READ COMMITTED", "REPEATABLE READ"])("requires fresh arrival snapshots for simultaneous split delivery (%s)", async isolation => {
  const f = await renewalPurchase(), d = await deps(f.subscriptionId, "succeeded"), original = await parcel(f.orderId);
  const { rows: [{ id: first }, { id: second }] } = await admin.query(`INSERT INTO public.fulfillment_shipments
    (order_id,port_key,provider_type,create_idempotency_key,sequence_no,replaces_shipment_id,replacement_reason)
    VALUES($1,'g7-parcels','3pl',$2,1,$4,'lost'),($1,'g7-parcels','3pl',$3,2,$4,'lost') RETURNING id`,
  [f.orderId, randomUUID(), randomUUID(), original]);
  const deliveredAt = days(d.due.scheduledAt, 1), shifted = days(deliveredAt, facts.cadenceDays);
  await rpc("subscription_delivery_alignment_set_mode", ["auto_align"], admin);
  const one = await runtime.connect(), two = await runtime.connect();
  const update = "UPDATE public.fulfillment_shipments SET delivered_at=$2 WHERE id=$1";
  let waiting: Promise<unknown> | undefined;
  try {
    await one.query("BEGIN ISOLATION LEVEL READ COMMITTED");
    const { rows: [{ pid }] } = await one.query("SELECT pg_backend_pid() AS pid");
    await one.query(update, [first, days(deliveredAt, -0.5)]);
    await two.query(`BEGIN ISOLATION LEVEL ${isolation}`);
    await two.query("SELECT pg_current_snapshot()");
    waiting = two.query(update, [second, deliveredAt]);
    void waiting.catch(() => {});
    await waitForSubscriptionLock(admin, pid);
    expect((await readRenewalUpgradeReport(admin)).alignment).toEqual([]);
    await one.query("COMMIT");
    await waiting;
    await two.query("COMMIT");
    const qualified = isolation === "READ COMMITTED";
    expect(await alignmentState(admin, f.subscriptionId)).toMatchObject({
      next_cycle_at: new Date(qualified ? shifted : d.due.scheduledAt),
    });
    expect((await readRenewalUpgradeReport(admin)).alignment).toEqual(qualified ? [] : [reportGap(f.subscriptionId, second)]);
    await binding(d, () => deliveredAt).services.run();
    expect(d.execute.mock.calls.map(([charge]) => charge.amountMinor)).toEqual(qualified ? [] : [200]);
  } finally {
    await one.query("ROLLBACK");
    await waiting?.catch(() => {});
    await two.query("ROLLBACK");
    one.release();
    two.release();
  }
}, 30_000);
