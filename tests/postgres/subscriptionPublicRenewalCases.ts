import { createPostgresCommerceOmsPort } from "@openlup/platform/commerce/server/postgres";
import { createHmac, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { Pool, type PoolClient } from "pg";
import { expect, vi } from "vitest";
import {
  api,
  active,
  purchase,
  at,
  composition,
  payments,
  days,
  deps,
  executor,
  facts,
  fulfillment,
  later,
  now,
  rpc,
  runtime,
  settlement,
  transaction,
  runtimeUrl,
  withOccupiedRenewalPrefix,
  frozenGenerationSignature,
} from "./subscriptionPublicRenewalFixture.js";
import type { NativeRetryDriverOptions } from "@openlup/platform/subscriptions";
import type { RenewalReadback } from "@openlup/platform/subscriptions/contracts";

export function binding(d: Awaited<ReturnType<typeof deps>>, clock: () => string, transact = transaction, dbPool = runtime,
  retry?: ReturnType<typeof retryDriver>["options"], batchLimit = 7,
  initialPurchaseIssue?: (subscriptionId: string) => Promise<string | null>) {
  const unused = async (): Promise<never> => { throw new Error("unexpected_retry_on_stock_fixture"); };
  const queries = vi.fn<typeof executor.query>((sql, values) => dbPool.query(sql, values));
  const prepare = vi.fn(async (db: Parameters<typeof settlement>[1], request: Parameters<ReturnType<typeof settlement>["prepareRenewal"]>[0]) =>
    api.createPostgresRenewalSettlementPort(db ?? dbPool, d.codec, transact).prepareRenewal(request));
  const native = api.createNativeSubscriptionBinding({ enabled: true, batchLimit, population: `public-renewal:${d.due.subscriptionId}`, executor: { query: queries },
    withTransaction: transact, withRunLease: async (_population, work) => {
      const db = await dbPool.connect();
      try {
        if (!(await db.query("SELECT pg_try_advisory_lock(hashtextextended($1,0)) AS acquired", ["g7-population"])).rows[0].acquired) return null;
        try { return await work(); } finally { await db.query("SELECT pg_advisory_unlock(hashtextextended($1,0))", ["g7-population"]); }
      } finally { db.release(); }
    }, codec: d.codec, settlement: db => ({ ...settlement(d.codec, db), prepareRenewal: request => prepare(db, request) }), inventory: d.input.inventory,
    paymentRails: d.input.paymentRails, policy: d.input.policy,
    ...(initialPurchaseIssue ? { initialPurchaseIssue } : {}),
    retry: retry ?? { readFrozenMandate: unused, retryInput: () => { throw new Error("unexpected_retry"); }, payments: { execute: unused, readOutcome: unused }, recoveredTemplate: "recovered" },
    failureTemplate: "failed", recoveryPath: "/recover", workerId: "public-binding", now: clock,
    catalogue: { version: "complete-test-catalogue", migration: "native-test-catalogue" },
    readiness: async () => ({ state: "ready", candidate: { artifact: "fixture", configuration: "fixture", environment: "disposable", database: "fixture", schema: "complete" }, loadedPackages: [], issues: [] }),
  });
  return { ...native, queries, prepare, ...composition.createSubscriptionContribution({ version: "fixture", requiredSchema: native.schema, run: native.services.run, cadenceSeconds: 60 }) };
}

export async function resizeForRenewal(f: Awaited<ReturnType<typeof active>>, transact = transaction,
  variantId = "22222222-2222-4222-8222-222222222222") {
  const store = api.createPostgresSubscriptionCommandStore({ withTransaction: transact });
  const request = { actorId: randomUUID(), clientId: f.clientId, subscriptionId: f.subscriptionId,
    idempotencyKey: randomUUID(), action: "resize_bundle" as const, now: days(at, 1),
    payload: { expectedTemplateVersion: 1, cadenceDays: 28,
      coreLines: [{ variantId, qty: 3 }],
      compositionConstraint: { kind: "units" as const, value: 3 } } };
  const preview = await store.preview(request);
  expect(preview.status).toBe("previewed");
  if (preview.status !== "previewed") throw new Error("expected_resize_preview");
  expect(await store.apply({ ...request, payload: { ...request.payload, acceptedQuoteHash: preview.quoteHash } }))
    .toMatchObject({ status: "applied", templateVersion: 2 });
}

export const webhookProvider = "fixture-gateway";

export function signal() {
  let resolve!: () => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<void>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}


export async function renewalPurchase(retained = false, target = { db: runtime, connectionString: runtimeUrl }, paidAt = at,
  providerBacked: boolean | string = false) {
  const f = await purchase(true, true, paidAt, target);
  let renewalFacts = facts;
  if (providerBacked) {
    const provider = typeof providerBacked === "string" ? providerBacked : webhookProvider;
    const methodRef = `pm_${f.clientId}`, payerAccountRef = `cus_${f.clientId}`;
    const method = await payments.createPostgresPaymentMethodStore(target.db).upsert({ key: `method:${f.clientId}`,
      clientId: f.clientId, subscriptionId: null, provider, methodKind: "card", customer: payerAccountRef,
      reference: methodRef, mandate: null, status: "active", active: true, expiresAt: null, consent: {}, payload: {} });
    renewalFacts = { ...facts, settlementChannelKey: provider, payerAccountRef, methodRef, methodEvidenceRef: method.id };
  }
  const activation = await api.activateNativePurchaseWithRenewal(target.db, { ...f, facts: {
    ...renewalFacts, ...(retained ? { renewalTerms: { version: "native.renewal-terms.v1" as const, minimumPayableMinor: 1 } } : {}),
  } });
  expect(activation.renewalAttachment).toBe("complete");
  return { ...f, subscriptionId: String(activation.activation.subscriptionId), methodRef: renewalFacts.methodRef };
}

export async function bindRenewalDestination(d: Awaited<ReturnType<typeof deps>>,
  snapshot: Awaited<ReturnType<typeof d.input.store.buildCycleSnapshots>>, db = runtime) {
  const destination = await rpc<{ destinationId: string }>("commerce_read_destination", ["subscription", d.due.subscriptionId], db);
  return d.codec.withDestination!(snapshot, destination.destinationId);
}

export function claimWire(d: Awaited<ReturnType<typeof deps>>, snapshot: Awaited<ReturnType<typeof d.input.store.buildCycleSnapshots>>, wire = d.codec.encode(snapshot), when = now) {
  return [d.codec.identity(snapshot), d.codec.fingerprint(snapshot), JSON.stringify(wire), when];
}


export async function parcel(orderId: string, db = executor) {
  // Parcel facts use the bounded writer and the installation's synthetic port.
  const spine = fulfillment.createPostgresFulfillmentShipmentSpinePort(db, { portKey: "g7-parcels" });
  return (await spine.createShipment({ idempotencyKey: `parcel:${orderId}`, orderId, requestedAt: at })).shipmentId;
}


export function retryDriver(d: Awaited<ReturnType<typeof deps>>, observation: "ambiguous" | "declined" | "succeeded", observedAt: string, method = facts.methodRef, target = { executor, transaction }) {
  const retryExecutor = target.executor, retryTransaction = target.transaction;
  const operationStore = api.createPostgresRenewalStore(retryExecutor, d.codec, retryTransaction);
  const simulator = payments.createPostgresSandboxPaymentSimulator(retryExecutor, {
    dunningTemplateSlug: "failed", recoveryUrlPath: "/recover", recoveryTemplateSlug: "recovered" });
  const execute = vi.fn(async (input: Parameters<NativeRetryDriverOptions["payments"]["execute"]>[0]) => {
    const attempt = await simulator.beginAttempt({ settlementIntentId: input.paymentIntentId, idempotencyKey: input.executionIdempotencyKey,
      requestFingerprint: input.requestFingerprint, methodFacts: { authorizationRef: d.due.authorizationRef,
        unattendedChargeAuthorizedAt: d.due.unattendedChargeAuthorizedAt, payerAccountRef: d.due.payerAccountRef,
        methodRef: method, methodEvidenceRef: facts.methodEvidenceRef }, at: observedAt });
    return { status: "pending" as const, externalAttemptRef: attempt.id };
  });
  // The simulator owns attempts and observations; recovery owns truth ingestion.
  const options: NativeRetryDriverOptions = { executor: retryExecutor, withTransaction: retryTransaction, decode: d.codec.decode,
    readFrozenMandate: async snapshot => ({ authorized: (await api.createPostgresPurchaseRenewalWriter(retryExecutor).readMethod(snapshot.subscriptionId))?.healthState === "healthy",
      authorizationRef: snapshot.authorizationRef, paymentMethodRef: facts.methodRef }),
    retryInput: (snapshot, row) => ({ ...api.createSandboxRenewalPolicy(method).executionInput(d.due,
      { cycleSnapshot: snapshot, identityKey: row.identityKey, operationFingerprint: row.requestFingerprint } as RenewalReadback,
      { settlementIntentId: row.settlementIntentId, orderId: row.orderId }),
      executionIdempotencyKey: `${row.identityKey}:retry:${row.retryAttempt}`, externalIdempotencyKey: `${row.identityKey}:retry-provider:${row.retryAttempt}` }),
    validateInput: d.input.policy.validateInput, classifyFailure: () => "soft_retryable", failureTemplate: "failed", recoveredTemplate: "recovered", recoveryPath: "/recover",
    payments: { execute, readOutcome: async (prepared, snapshot) => {
      const attempt = await simulator.readAttempt({ settlementIntentId: prepared.settlementIntentId });
      if (!attempt) throw new Error("missing_saved_simulator_attempt");
      const eventKey = `retry-observation:${prepared.obligationId}:${prepared.attemptSequence}:${observation}`;
      if (observation !== "ambiguous") await simulator.recordObservation({ attemptId: attempt.id, idempotencyKey: eventKey,
        outcome: observation === "succeeded" ? "captured" : "refused", occurredAt: observedAt });
      const saved = await simulator.readAttempt({ settlementIntentId: prepared.settlementIntentId, attemptId: attempt.id });
      const evidence = saved!.latestObservation;
      return {
        status: observation === "succeeded" ? "succeeded" : observation === "declined" ? "failed" : "unknown",
        disposition: observation === "ambiguous" ? "ambiguous" : "observed", operationId:
          (await operationStore.readRenewal(prepared.identityKey))!.operationId,
        eventKey, requestFingerprint: prepared.operationFingerprint,
        verifiedEvidenceRef: evidence ? `sandbox:${evidence.id}` : "", externalAttemptRef: attempt.id,
        occurredAt: evidence?.occurredAt ?? null, observedAt, firstRecordedAt: observedAt,
        amountMinor: snapshot.pricingSnapshot.totalAmountMinor, currency: snapshot.pricingSnapshot.currency,
        reason: observation === "declined" ? "fixture_declined" : null,
        ...(evidence ? { sourceEvidence: { sourceKind: "accepted_event" as const, sourceReference: evidence.id,
          attemptRef: attempt.id, observedStatus: evidence.outcome, observedAt: evidence.occurredAt, payloadFingerprint: evidence.fingerprint } } : {}),
      };
    } },
  };
  return { driver: api.createNativeRetryDriver(options), execute, options };
}

export const rawClaim = "SELECT public.subscription_claim_due_renewal($1::text,$2::text,$3::jsonb,'renewal-witness',300,$4::timestamptz)::text AS result";
export const rawPrepare = "SELECT public.commerce_prepare_subscription_renewal($1::uuid,$2::uuid,$3::timestamptz)::text AS result";


export const renewalTemplateForward = /_subscription_renewal_current_template\.sql$/u;
export const dueClaimSignature = "subscription_claim_due_renewal(text,text,jsonb,text,integer,timestamptz)";

export type UpgradeTarget = Parameters<Parameters<typeof withOccupiedRenewalPrefix>[0]>[0];
export const withTemplateUpgrade = (work: (target: UpgradeTarget) => Promise<void>, options?: { isolated?: boolean }) =>
  withOccupiedRenewalPrefix(work, file => renewalTemplateForward.test(file), options);
export const upgradeTransaction = (db: Pool): typeof transaction => work => transaction(work, db);


export function predecessorRetryTarget(db: Pool) {
  return { executor: db, transaction: upgradeTransaction(db) };
}

export async function upgradeRenewal(target: UpgradeTarget, options: {
  retained?: boolean; scenario?: "succeeded" | "declined" | "ambiguous"; edited?: boolean;
  paidAt?: string; claimAt?: string; providerBacked?: boolean | string;
} = {}) {
  const claimAt = options.claimAt ?? now;
  const f = await renewalPurchase(options.retained, target, options.paidAt, options.providerBacked);
  const d = await deps(f.subscriptionId, options.scenario ?? "succeeded", claimAt, target.db);
  const held = await d.input.store.buildCycleSnapshots(d.due);
  const snapshot = await bindRenewalDestination(d, held, target.db);
  if (options.edited !== false) await resizeForRenewal(f, upgradeTransaction(target.db));
  const claim = () => api.createPostgresRenewalStore(target.db, d.codec)
    .claimDue({ snapshot, workerId: "before-upgrade", now: claimAt });
  return { f, d, held, snapshot, claim };
}

export async function reserveIncumbent(d: Awaited<ReturnType<typeof deps>>, claim: RenewalReadback) {
  expect(await d.input.inventory.reserve({ operationId: claim.operationId, claimToken: claim.claimToken, now }))
    .toMatchObject({ reserved: true });
}


export function runPreForwardRenewal(entry: Awaited<ReturnType<typeof upgradeRenewal>>, when = now) {
  const { d, snapshot, claim } = entry;
  return api.runOneAutomaticSubscriptionRenewal({ ...d.input, store: {
    ...d.input.store, buildCycleSnapshots: async () => snapshot, claimDue: claim,
  } }, d.due, when);
}


export async function closeWaitingRetry(db: Pool, { f }: Awaited<ReturnType<typeof upgradeRenewal>>, id: string, when: string) {
  await transaction(async tx => {
    await rpc("subscription_apply_lifecycle_action", [f.clientId, `cancel:${id}`, f.subscriptionId, "cancel", "{}", when], tx);
    await rpc("subscription_terminalize_unpaid_artifacts", [f.subscriptionId, when, "subscription_cancelled", "cancelled"], tx);
  }, db);
}

export async function frozenOperation(db: Pool, id: string) {
  const { rows: [row] } = await db.query(`SELECT identity_key,operation_fingerprint,cycle_snapshot::text AS wire
    FROM public.subscription_renewal_operations WHERE id=$1`, [id]);
  return row;
}

export async function renewalAmounts(db: Pool, orderId: string) {
  return (await db.query(`SELECT o.total_amount_minor::int AS "order",i.amount_minor::int AS intent
    FROM public.commerce_orders o JOIN public.commerce_settlement_intents i ON i.order_id=o.id WHERE o.id=$1`, [orderId])).rows;
}


type UpgradeReportHooks = { beforeCut?: () => Promise<void>; afterCut?: () => Promise<void> };
export const upgradeGuide = () => readFileSync("packages/core/docs/guide/upgrade/database-migrations.md", "utf8");
export const guideSql = (heading: string) => upgradeGuide().split(heading)[1]!.split("```sql\n")[1]!.split("```")[0]!.trim();

export const ownershipMarker = "/* Paste the shared renewal ownership predicate here. */";
const alignmentMarker = "/* Paste the expanded alignment statement here. */";

export function upgradeReportStatements() {
  const fragment = guideSql("### Shared renewal ownership predicate");
  const report = guideSql("### Run the read-only checks");
  const statements = report.split(/;\s*(?:\n|$)/u).filter(Boolean);
  expect(statements).toHaveLength(5);
  const [begin, cut, billing, alignment, commit] = statements as [string, string, string, string, string];
  return [begin, cut, billing.replace(ownershipMarker, fragment), alignment.replace(ownershipMarker, fragment), commit] as const;
}

export async function readRenewalUpgradeReport(db: Pool, hooks: UpgradeReportHooks = {}) {
  const [begin, readCut, population, alignmentCheck, commit] = upgradeReportStatements();
  const client = await db.connect();
  try {
    await client.query(begin);
    await hooks.beforeCut?.();
    expect((await client.query(readCut)).rows).toEqual([{ cut_snapshot: expect.stringMatching(/^\d+:\d+:/u),
      cut_statement_started_at: expect.any(Date) }]);
    expect((await client.query("SHOW transaction_read_only")).rows).toEqual([{ transaction_read_only: "on" }]);
    expect((await client.query("SHOW transaction_isolation")).rows).toEqual([{ transaction_isolation: "repeatable read" }]);
    await hooks.afterCut?.();
    const { rows: operations } = await client.query(population);
    const { rows: alignment } = await client.query(alignmentCheck);
    await client.query(commit);
    return { operations, alignment };
  } finally {
    await client.query("ROLLBACK");
    client.release();
  }
}

export async function renewalUpgradeReport(db: Pool, hooks?: UpgradeReportHooks) {
  return (await readRenewalUpgradeReport(db, hooks)).operations;
}

export function ownerRepairSql(subscriptionId: string) {
  return guideSql("### Repair a pending delivery alignment")
    .replace("<arrival time zone>", "UTC").replace("<subscription ID>", subscriptionId)
    .replace(alignmentMarker, upgradeReportStatements()[3]);
}

export async function repairAlignment(owner: Pool, subscriptionId: string, sql = ownerRepairSql(subscriptionId)) {
  const client = await owner.connect();
  try { await client.query(sql); }
  finally { await client.query("ROLLBACK"); client.release(); }
}

export function reportGap(subscription_id: string, shipment_id: string, facts: object = {}) {
  return expect.objectContaining({ subscription_id, shipment_id, reason: "late_arrival_alignment_pending", ...facts });
}

export async function alignmentState(owner: Pool, subscriptionId: string) {
  return (await owner.query(`SELECT next_cycle_at, updated_at,
    (SELECT COALESCE(jsonb_agg(c ORDER BY c.id),'[]') FROM public.subscription_delivery_alignment_cases c
      WHERE c.subscription_id=s.id) AS cases
    FROM public.subscriptions s WHERE id=$1`, [subscriptionId])).rows[0];
}

export function recordArrival(shipment: string, deliveredAt: string, db: Parameters<typeof rpc>[2] = executor) {
  return rpc("fulfillment_record_alignment_arrival", [`verified:${shipment}`, shipment, deliveredAt, `evidence:${shipment}`], db);
}


export async function prepareIncumbent(entry: Awaited<ReturnType<typeof upgradeRenewal>>) {
  const op = await entry.claim();
  await reserveIncumbent(entry.d, op);
  const prepared = await entry.d.input.settlement.prepareRenewal({ operationId: op.operationId, claimToken: op.claimToken, now });
  return { ...entry, op, prepared };
}

export async function refuseUnprepared(entry: Awaited<ReturnType<typeof upgradeRenewal>>, op: RenewalReadback, occurredAt = now) {
  await entry.d.input.store.refuseBeforePayment({ operationId: op.operationId, claimToken: op.claimToken,
    occurredAt, reason: "upgrade_reconciled" });
}

export async function closeOrder({ db, owner }: UpgradeTarget, orderId: string) {
  const actorUserId = randomUUID();
  await owner.query("INSERT INTO public.commerce_operators(id,label) VALUES($1,'Synthetic operator')", [actorUserId]);
  await createPostgresCommerceOmsPort(db).cancelOrder({ idempotencyKey: `upgrade-close:${orderId}`,
    orderId, reason: "upgrade reconciliation", actorUserId });
}

export async function closeUnsent(entry: Awaited<ReturnType<typeof prepareIncumbent>>, target: UpgradeTarget) {
  await entry.d.input.settlement.recordTerminalOutcome({ operationId: entry.op.operationId,
    operationFingerprint: entry.op.operationFingerprint, eventKey: `upgrade-refusal:${entry.op.operationId}`,
    occurredAt: later, outcome: "refused", externalRef: null, reason: "upgrade_reconciled" });
  await closeOrder(target, entry.prepared.orderId);
}

export const reportRow = (operation_id: string, reasons: string[], facts: object = {}) =>
  expect.objectContaining({ operation_id, reasons: expect.arrayContaining(reasons), ...facts });


export async function waitForSubscriptionLock(owner: Pool, blockerPid: number) {
  await expect.poll(async () => (await owner.query(`SELECT EXISTS (
    SELECT 1 FROM pg_stat_activity a JOIN pg_locks l ON l.pid = a.pid
    WHERE a.datname = current_database() AND $1 = ANY(pg_blocking_pids(a.pid))
      AND l.relation = 'public.subscriptions'::regclass AND l.granted
  ) AS waiting`, [blockerPid])).rows, { timeout: 20_000 }).toEqual([{ waiting: true }]);
}


export async function attachRenewalGeneration(owner: Pool | PoolClient, cycleKey: string, operationId: string) {
  await owner.query(`INSERT INTO public.subscription_cycle_generations
    (cycle_key,operation_id,commercial_generation_id,agreement,agreement_fingerprint,claim_token,lease_expires_at,lease_generation)
    SELECT $1,id,id,'{}',operation_fingerprint,claim_token,lease_expires_at,1
    FROM public.subscription_renewal_operations WHERE id=$2`, [cycleKey, operationId]);
}

export async function selectRenewalGeneration(owner: Pool, cycleKey: string, operationId: string) {
  await owner.query(`UPDATE public.subscription_cycle_occurrences SET operation_id=$2,commercial_generation_id=$2
    WHERE cycle_key=$1`, [cycleKey, operationId]);
}


export async function prepareWebhookRenewal(target: UpgradeTarget, outcome: "succeeded" | "failed" = "succeeded",
  stage: "unbound" | "intent" | "dispatched" = "dispatched", provider = webhookProvider,
  withTransaction = upgradeTransaction(target.db)) {
  const { db } = target;
  const entry = await prepareIncumbent(await upgradeRenewal(target, { providerBacked: provider }));
  const { f, d, op, prepared } = entry;
  const intentId = prepared.settlementIntentId, providerPaymentId = `pi_${op.operationId}`;
  const event = { provider, providerEventId: `evt_${op.operationId}`, providerPaymentRef: providerPaymentId,
    intentRef: intentId, providerOccurredAt: later, outcome, money: { amountMinor: 200, currency: "XXX" } };
  const deliveries = new Map<string, typeof event>();
  const sign = (raw: Uint8Array) => createHmac("sha256", "synthetic-renewal-signature").update(raw).digest("hex");
  const unexpected = async (): Promise<never> => { throw new Error("unexpected_provider_request"); };
  const execute = vi.fn<Parameters<typeof payments.createPostgresProviderPaymentRail>[0]["adapter"]["attemptPort"]["execute"]>(unexpected);
  const adapter: Parameters<typeof payments.createPostgresProviderPaymentRail>[0]["adapter"] = {
    capabilities: { providerKind: provider, captureFlows: [], requiresStoredMandateEvidence: false,
      assessMandate: () => ({ chargeable: true }), unattendedChargeFlow: "off_session_payment",
      payerContext: { requiresPayerBlock: false, customerRefFallsBackToContactEmail: false },
      methodHealth: { requiresCustomerRef: false, requiredMethodKind: null, requiresPayerContact: false },
      terminalOutcomeReporting: { kind: "status_field", silenceBecomesSuspectAfterMinutes: 360 },
      mandateUpsertIsSubscriptionScoped: false, supportedCurrencies: ["XXX"], unattended: "supported",
      readback: "unsupported", close: "unsupported", exactAbsence: "unsupported", refundObservation: "unsupported",
      refundCreate: "unsupported", authorizationCaptureSplit: "unsupported" },
    attemptPort: { validateInput() {}, execute },
    readbackPort: { readPayment: unexpected },
    verifyPort: { async verifyAndNormalize({ rawBody, headers }) {
      const delivery = deliveries.get(Buffer.from(rawBody).toString("utf8"));
      if (!delivery || headers["x-fixture-signature"] !== sign(rawBody)) return { kind: "refusal", reason: "malformed" };
      return { ...delivery, kind: "money", attemptRef: null, fingerprint: sign(rawBody), capturedAmountBasis: "provider_capture_v1",
        ...(delivery.outcome === "failed" ? { refusal: { code: "soft_retryable", hints: [] } } : {}),
        providerAuditPayload: { livemode: false, captureTimeBasis: "signed_event_v1", providerAccountRef: "acct_fixture" } };
    } },
  };
  const truth = { dunningTemplateSlug: "failed", recoveryUrlPath: "/recover", recoveryTemplateSlug: "recovered" };
  const bindingOptions = { enabled: true, channelKey: provider, executor: db, withTransaction,
    codec: d.codec, truth, settlement: (tx: Parameters<typeof settlement>[1]) => settlement(d.codec, tx),
    now: () => later, search: async () => [] };
  const rail = payments.createPostgresProviderPaymentRail({ executor: db, adapter, mode: "test", truth,
    resolveMethodOwner: async () => null, resolveSavedMethodOwner: async () => null,
    composeWebhook: (event, control) => bindingForWebhook.composeWebhook(event, control) });
  const bindingForWebhook = api.createPostgresProviderRenewalBinding({ ...bindingOptions, paymentRail: rail });
  const request = { paymentIntentId: intentId, providerIdempotencyKey: `${op.identityKey}:provider`, providerRequestFingerprint: op.operationFingerprint };
  const attachIntent = () => rail.control.createIntent({ idempotencyKey: `${op.identityKey}:provider-intent`, targetKind: "subscription_cycle",
    orderId: prepared.orderId, subscriptionId: d.due.subscriptionId, subscriptionCycleId: prepared.cycleId,
    amountMinor: 200, currency: "XXX", channelKey: provider, metadata: {}, at: now });
  if (stage !== "unbound") await attachIntent();
  const preparation = { ...request, idempotencyKey: `${op.identityKey}:provider-prepare`,
    provider, providerFlow: "off_session_payment" as const, paymentMethodRef: f.methodRef, requestPayload: {} };
  let paymentAttemptId = "";
  if (stage === "dispatched") {
    ({ paymentAttemptId } = await rail.control.prepareProviderAttempt(preparation));
    await rail.control.finalizeProviderAttempt({ ...request, idempotencyKey: `${op.identityKey}:provider-finalize`, paymentAttemptId,
    providerAttemptId: providerPaymentId, providerSessionId: null, attemptStatus: "processing", nextActionKind: null,
    requestPayload: {}, responsePayload: {} });
    await d.input.settlement.acknowledgeExternalAttempt({ operationId: op.operationId, operationFingerprint: op.operationFingerprint,
    externalAttemptRef: providerPaymentId, acknowledgedAt: now });
  }
  return { ...entry, id: op.operationId, methodRef: f.methodRef, execute, rail, preparation, paymentAttemptId, attachIntent,
    retryPayments: bindingForWebhook.retryPayments, paymentRails: bindingForWebhook.paymentRails,
    recoverDunning: () => bindingForWebhook.lifecycle.failureHandoff.handoffFailure({
      idempotencyKey: `${op.identityKey}:handoff`, subscriptionId: f.subscriptionId, clientId: f.clientId,
      cycleId: prepared.cycleId, orderId: prepared.orderId, paymentIntentId: intentId, retryAttempt: 1,
      failureClass: "soft_retryable", failureReason: "declined", nextRetryAt: null, occurredAt: later,
      amountMinor: 200, currency: "XXX",
    }),
    async deliver(input: Partial<Pick<typeof event, "providerPaymentRef" | "providerOccurredAt" | "providerEventId" | "outcome" | "intentRef">> = {},
      operationId = op.operationId) {
      const delivery = { ...event, ...input };
      const payload = JSON.stringify(delivery);
      deliveries.set(payload, delivery);
      const body = Buffer.from(payload);
      expect(await rail.ingress.receive({
        rawBody: body, headers: { "x-fixture-signature": sign(body) }, receivedAt: delivery.providerOccurredAt,
      })).toMatchObject({ status: 200 });
      if (input.providerPaymentRef === undefined || input.intentRef !== undefined) {
        expect((await db.query("SELECT state FROM public.subscription_renewal_operations WHERE id=$1", [operationId])).rows)
          .toEqual([{ state: delivery.outcome === "succeeded" ? "succeeded" : "refused" }]);
      }
    },
  };
}


export async function generationAcl(owner: Pool, signature = frozenGenerationSignature) {
  const info = (await owner.query(`SELECT p.proowner::regrole::text AS owner, p.prosecdef AS definer,
    p.provolatile AS volatility, p.proconfig AS config,
    (SELECT jsonb_agg(jsonb_build_array(grantee::regrole::text,privilege_type,is_grantable) ORDER BY grantee::regrole::text)
      FROM aclexplode(p.proacl)) AS acl
    FROM pg_proc p WHERE p.oid=to_regprocedure($1)`, [signature])).rows;
  return info;
}
