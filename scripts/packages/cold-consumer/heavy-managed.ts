/** Heavy managed consumer canary across platform and outbox subpaths. */
import { consumerNode } from "./harness.ts";

/** Heavy managed consumer canary: standalone non-starter subpath surface across platform & outbox. */
export function proveHeavyManagedConsumer(consumer: string): void {
  consumerNode(consumer, `
import assert from "node:assert/strict";
import { OMS_OPERATIONAL_LADDER, resolveOmsOperationalState } from "@openlup/platform/commerce";
import { readInvoicePaymentEvidence } from "@openlup/platform/invoicing";
import { createPostgresMigrationRunner } from "@openlup/platform/migrations";
import { createNodeHost } from "@openlup/platform/composition";
import { verifyPaymentAttemptNow } from "@openlup/platform/payments";
import { runOutboxDispatchWorker, composeIndependentHandlers, uniqueRegistry } from "@openlup/outbox";

const installedRoot = new URL("./node_modules/", import.meta.url).href;
for (const specifier of [
  "@openlup/platform/commerce",
  "@openlup/platform/invoicing",
  "@openlup/platform/migrations",
  "@openlup/platform/composition",
  "@openlup/platform/payments",
  "@openlup/outbox",
]) {
  assert(import.meta.resolve(specifier).startsWith(installedRoot), "Heavy managed import escaped consumer: " + specifier);
}

// 1. @openlup/platform/commerce: OMS_OPERATIONAL_LADDER structure & resolveOmsOperationalState.
assert(Array.isArray(OMS_OPERATIONAL_LADDER) && OMS_OPERATIONAL_LADDER.length > 0, "OMS_OPERATIONAL_LADDER must be non-empty");
for (const rung of OMS_OPERATIONAL_LADDER) {
  assert.equal(typeof rung.id, "string");
  assert.equal(typeof rung.sqlPredicate, "string");
  assert.equal(typeof rung.attentionReason, "string");
  assert.equal(typeof rung.nextAction, "string");
  assert.equal(typeof rung.matches, "function");
}
const rungIds = OMS_OPERATIONAL_LADDER.map(r => r.id);
assert(rungIds.indexOf("terminal_order") < rungIds.indexOf("active_hold"), "terminal_order must precede active_hold");
assert(rungIds.indexOf("active_hold") < rungIds.indexOf("payment_not_succeeded"), "active_hold must precede payment_not_succeeded");
const missingAddressRung = OMS_OPERATIONAL_LADDER.find(r => r.id === "missing_shipping_address");
assert.equal(missingAddressRung?.sqlPredicate, "shipping_address_id IS NULL");
const baseOrder = {
  orderStatus: "paid",
  activeHoldCount: 0,
  paymentStatus: "succeeded",
  hasShippingAddress: true,
  inventoryStatus: "reserved",
  fulfillmentStatus: "delivered",
  fulfillmentAllowed: true,
  accountingStatus: "issued",
};
assert.deepEqual(resolveOmsOperationalState(baseOrder), { attentionReason: "none", nextAction: "none" });
assert.deepEqual(
  resolveOmsOperationalState({ ...baseOrder, orderStatus: "cancelled", activeHoldCount: 2, paymentStatus: "failed", hasShippingAddress: false }),
  { attentionReason: "none", nextAction: "none" },
);
assert.deepEqual(
  resolveOmsOperationalState({ ...baseOrder, hasShippingAddress: false }),
  { attentionReason: "missing_shipping_address", nextAction: "review_address" },
);

// 2. @openlup/platform/invoicing: readInvoicePaymentEvidence identity-mismatch contract.
const invoicePayment = { provider: "managed-psp", providerPaymentId: "pay-ref-1" };
const mismatch = await readInvoicePaymentEvidence(invoicePayment, {
  readPayment: async () => { throw { code: "provider_payment_identity_mismatch" }; },
});
assert.equal(mismatch.providerStatus, "unknown");
assert.equal(mismatch.providerAmountCents, null);
assert.equal(mismatch.providerCurrency, null);
assert.equal(mismatch.providerEvidence.unavailableReason, "provider_payment_identity_mismatch");
const plainError = await readInvoicePaymentEvidence(invoicePayment, {
  readPayment: async () => { throw new Error("provider_payment_identity_mismatch"); },
});
assert.equal(plainError.providerStatus, "unavailable");
assert.equal(plainError.providerEvidence.unavailableReason, "provider_read_failed");
let missingIdCalls = 0;
const missingId = await readInvoicePaymentEvidence(
  { ...invoicePayment, providerPaymentId: null },
  { readPayment: async () => { missingIdCalls++; return { status: "succeeded", providerStatus: "settled", amountMinor: 100, currency: "XTS" }; } },
);
assert.equal(missingIdCalls, 0);
assert.equal(missingId.providerStatus, "unavailable");
assert.equal(missingId.providerEvidence.unavailableReason, "provider_payment_id_missing");

// 3. @openlup/platform/migrations: createPostgresMigrationRunner exported API & input guards.
assert.equal(typeof createPostgresMigrationRunner, "function");
const syntheticSource = {
  readMigrations: () => ({ migrations: [], errors: [] }),
  readManifest: () => null,
  evaluate: () => [],
};
const runner = createPostgresMigrationRunner(
  { connectionString: "" },
  { lockName: "managed-canary", source: syntheticSource, catalogProjectionPayload: async () => "{}" },
);
assert.equal(typeof runner.status, "function");
assert.equal(typeof runner.apply, "function");
await assert.rejects(() => runner.status(), /connectionString|DATABASE_URL|required/i);
assert.throws(
  () => createPostgresMigrationRunner(
    { connectionString: "postgresql://unused.invalid/managed" },
    { lockName: "managed-canary", source: syntheticSource, catalogProjectionPayload: async () => "{}", pool: {}, poolFactory: () => ({}) },
  ),
  /postgres_pool_and_factory_mutually_exclusive/,
);

// 4. @openlup/platform/composition: createNodeHost API & bundle readiness contract.
assert.equal(typeof createNodeHost, "function");
let withHttp = true;
const host = createNodeHost({
  composeBundle: () => ({
    id: "managed-canary",
    descriptor: { readReadiness: () => ({ ok: true }) },
    ports: withHttp ? { http: { kind: "node" } } : {},
  }),
  createHttpRuntime: () => ({ listen: async () => ({ port: 0, close: async () => {} }) }),
  loadSchedulerJobs: () => [],
});
assert.equal(typeof host.assertBundleReady, "function");
assert.equal(typeof host.serveNode, "function");
assert.deepEqual(host.assertBundleReady({}), { bundleId: "managed-canary" });
withHttp = false;
assert.throws(() => host.assertBundleReady({}), /has no http runtime/);

// 5. @openlup/platform/payments: verifyPaymentAttemptNow canonical reconciliation contract.
assert.equal(typeof verifyPaymentAttemptNow, "function");
const baseSnapshot = {
  orderId: "order-1",
  orderClientId: "client-1",
  paymentIntentId: "intent-1",
  paymentAttemptId: "attempt-1",
  paymentId: "payment-1",
  provider: "managed-psp",
  attemptStatus: "processing",
  intentStatus: "processing",
  providerAttemptId: "prov-pay-1",
  intentProviderPaymentId: null,
  providerSessionId: null,
  amountMinor: 999,
  currency: "XTS",
  orderMode: "one_time",
  localUpdatedAt: "2026-11-27T00:00:00.000Z",
  captureReviewRequired: false,
};
let applyCalls = 0, readCalls = 0;
const reviewed = await verifyPaymentAttemptNow({
  snapshot: { ...baseSnapshot, captureReviewRequired: true },
  applyPort: {
    applyTerminalResult: async () => { applyCalls++; throw new Error("unexpected apply"); },
    readCaptureReview: async () => false,
  },
  providers: {
    "managed-psp": { readPayment: async () => { readCalls++; throw new Error("unexpected read"); } },
  },
  now: () => new Date("2026-11-27T00:00:00.000Z"),
});
assert.deepEqual(reviewed, { status: "manual_review", verified: true, applied: false, providerPaymentId: null, attempt: null });
assert.equal(applyCalls, 0);
assert.equal(readCalls, 0);

let lastApplied = null;
const settled = await verifyPaymentAttemptNow({
  snapshot: baseSnapshot,
  applyPort: {
    applyTerminalResult: async input => {
      applyCalls++;
      lastApplied = input;
      return { correctionStatus: "corrected", replayed: false, paymentResult: { kind: "settled" } };
    },
    readCaptureReview: async () => false,
  },
  providers: {
    "managed-psp": {
      readPayment: async () => {
        readCalls++;
        return {
          status: "succeeded",
          providerStatus: "paid",
          amountMinor: 999,
          capturedAmountBasis: "provider_capture_v1",
          currency: "XTS",
          occurredAt: "2026-11-27T00:00:00.000Z",
          failureReason: null,
          rawPayload: {},
        };
      },
    },
  },
  now: () => new Date("2026-11-27T00:00:00.000Z"),
});
assert.equal(settled.status, "succeeded");
assert.equal(settled.verified, true);
assert.equal(settled.applied, true);
assert.equal(settled.providerPaymentId, "prov-pay-1");
assert.equal(applyCalls, 1);
assert.equal(readCalls, 1);
assert.equal(lastApplied?.expectedOrderId, "order-1");

const amountMismatch = await verifyPaymentAttemptNow({
  snapshot: baseSnapshot,
  applyPort: {
    applyTerminalResult: async () => { applyCalls++; throw new Error("mismatch must not apply"); },
    readCaptureReview: async () => false,
  },
  providers: {
    "managed-psp": {
      readPayment: async () => ({
        status: "succeeded",
        providerStatus: "paid",
        amountMinor: 500,
        capturedAmountBasis: "provider_capture_v1",
        currency: "XTS",
        failureReason: null,
        rawPayload: {},
      }),
    },
  },
  now: () => new Date("2026-11-27T00:00:00.000Z"),
});
assert.equal(amountMismatch.status, "manual_review");
assert.equal(amountMismatch.applied, false);
assert.equal(applyCalls, 1);

// 6. @openlup/outbox: composeIndependentHandlers + runOutboxDispatchWorker.
assert.equal(typeof runOutboxDispatchWorker, "function");
assert.equal(typeof composeIndependentHandlers, "function");
const executed = [];
const composed = composeIndependentHandlers([
  { eventType: "order.paid", timeoutMs: 2000, handle: async () => { executed.push("a"); return { kind: "processed", detail: { lane: "a" } }; } },
  { eventType: "order.paid", timeoutMs: 2000, handle: async () => { executed.push("b"); return { kind: "processed", detail: { lane: "b" } }; } },
], {
  maxConcurrency: 2,
  timeoutMs: 5000,
  projectProcessedDetail: outcomes => ({ destinations: outcomes.length }),
});
let claimedOnce = false, markedMetadata = null;
const workerResult = await runOutboxDispatchWorker({
  store: {
    claimBatch: async () => {
      if (claimedOnce) return [];
      claimedOnce = true;
      return [{
        id: "11111111-1111-4111-8111-111111111111",
        created_at: "2026-11-27T00:00:00.000Z",
        available_at: "2026-11-27T00:00:00.000Z",
        processed_at: null,
        aggregate_type: "order",
        aggregate_id: "22222222-2222-4222-8222-222222222222",
        event_type: "order.paid",
        idempotency_key: "managed-canary-key",
        status: "processing",
        attempts: 1,
        payload: { orderId: "order-1" },
        error: null,
        metadata: { claimToken: "claim-token-1" },
      }];
    },
    markProcessed: async input => {
      markedMetadata = input.metadata;
      return { applied: true };
    },
    markFailed: async () => { throw new Error("unexpected markFailed"); },
    releaseUnprocessed: async () => 0,
    hasPendingEventType: async () => false,
  },
  registry: uniqueRegistry([composed]),
  config: {
    batchSize: 10,
    visibilitySeconds: 300,
    maxAttempts: 5,
    backoffBaseSeconds: 30,
    backoffCapSeconds: 300,
    snoozeSeconds: 60,
    maxSnoozes: 3,
    softBudgetMs: 10000,
  },
  knownEventTypes: ["order.paid"],
});
assert.deepEqual(executed.sort(), ["a", "b"]);
assert.equal(workerResult.claimed, 1);
assert.equal(workerResult.processed, 1);
assert.equal(workerResult.batches, 1);
assert.deepEqual(markedMetadata, { destinations: 2 });
console.log("Heavy managed consumer canary PASS");
`);
}
