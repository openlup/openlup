import { createPostgresCommerceReconciliationReadPort, createPostgresCommerceSettlementReadPort } from "@openlup/platform/commerce/server/postgres";
import { createHmac, randomUUID } from "node:crypto";
import { rootCertificates } from "node:tls";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createPostgresPaymentProviderReconciliationPort, createPostgresProviderPaymentRail, createPostgresPaymentMethodStore, createPostgresPaymentMethodSetup,
  createPostgresPaymentWebhookControlPort, createCheckoutRecoveryPaymentResolver, verifyPaymentAttemptNow } from "@openlup/platform/payments";
import { createStripePaymentAdapter, type StripePaymentAdapterConfig } from "@openlup/platform/payments/stripe";
import { createTpayPaymentAdapter } from "@openlup/platform/payments/tpay";
import type { PaymentVerifyNormalizePort } from "@openlup/platform/payments/contracts";
import { createScriptedPaymentFake } from "@openlup/platform/payments/testing";
import { activateNativePurchaseWithRenewal, createNativeRenewalCodec, createNativeSubscriptionBinding,
  createPostgresProviderRenewalBinding, createPostgresProviderRenewalPaymentRecorder, createPostgresProviderRenewalSettle, createPostgresRenewalSettlementPort,
  createPostgresLifecycleMessages, createPostgresRetryStore, createPostgresSubscriptionCommandStore, type SubscriptionQueryExecutor, type AutomaticRenewalPolicy } from "@openlup/platform/subscriptions";
import { createPostgresRenewalReservationPort } from "@openlup/platform/inventory";
import { createPostgresDestinationPort } from "@openlup/platform/commerce/server/destinations";
import { lifecycleInstallation, call, type LifecycleInstallation } from "./subscriptionLifecycleClosureFixture.js";
import { postgresSetupTimeoutMs, postgresTeardownTimeoutMs } from "../helpers/postgresContainer.js";
import { renewal as renewalFixture } from "./subscriptionNativeFixture.js";
import { mkdtemp, rm } from "node:fs/promises";
import { resolve } from "node:path";
import { createPostgresTransactionalDeliveryStore } from "@openlup/platform/communications";
import { createLifecycleNoticeHost } from "../../examples/neutral-store/host/lifecycle-notices.ts";
import { createPrivateCapture } from "../../examples/neutral-store/host/private-capture.ts";
import { configurations } from "../../examples/neutral-store/owned/store.config.ts";
import { admitCareCommand } from "../../examples/neutral-store/shared/renewal-config.ts";
import { readRecoveryPage } from "../../examples/neutral-store/host/renewal-review.ts";
import { readActiveCardHandoff } from "../../examples/neutral-store/host/purchase-composition.ts";

type ProviderIntent = Awaited<ReturnType<StripePaymentAdapterConfig["client"]["retrievePaymentIntent"]>>;
const AT = "2026-09-01T12:00:00.000Z", firstDue = "2026-09-29T12:01:00.000Z", secondDue = "2026-10-27T12:01:00.000Z";
const truth = { dunningTemplateSlug: "dunning", recoveryUrlPath: "/recover", recoveryTemplateSlug: "recovered" };
const secret = "synthetic-signature", clientId = randomUUID(), principal = randomUUID(), sku = randomUUID(), source = `stock:${randomUUID()}`;
const ownAccountRef = "acct_own_fixture";
const captureScope = "public.payment_capture_time_test_qualification";
let env: LifecycleInstallation, orderId: string, intentId: string, subscriptionId: string, time = AT;
let currentMethod = "pm_primary", declineCode: string | null = null, remote: ProviderIntent;
const fake = createScriptedPaymentFake<{ create: ProviderIntent; read: ProviderIntent; setup: ProviderIntent; customer: string }>();
let rail: ReturnType<typeof createPostgresProviderPaymentRail>, renewal: ReturnType<typeof createPostgresProviderRenewalBinding>;
let binding: ReturnType<typeof createNativeSubscriptionBinding>;
const codec = createNativeRenewalCodec();
const requests: Record<string, unknown>[] = [];
const dispatchedAttempts: { intent: string; attemptId: string | undefined }[] = [];
let pauseNextDispatch: (() => Promise<void>) | undefined;
const transaction = async <T>(work: (db: SubscriptionQueryExecutor) => Promise<T>) => {
  const db = await env.runtime.connect();
  try { await db.query("BEGIN"); const value = await work(db); await db.query("COMMIT"); return value; }
  catch (error) { await db.query("ROLLBACK"); throw error; } finally { db.release(); }
};
const payment = (id: string, status: string): ProviderIntent => ({ id, status, amount: 200,
  currency: "xxx", customer: "cus_primary", payment_method: currentMethod, client_secret: "transient_only",
  latest_charge: `ch_${id}` });
beforeAll(async () => {
  env = await lifecycleInstallation("qualified-v2");
  await env.owner.query("INSERT INTO public.clients(id,email,principal_id) VALUES($1,'synthetic@example.invalid',$2)", [clientId, principal]);
  await env.owner.query("INSERT INTO public.catalog_products(id,slug,name) VALUES($1,$2,'Example')", [sku, sku]);
  await env.owner.query("INSERT INTO public.catalog_skus(id,product_id,sku,title,sellable_in_subscription) VALUES($1,$1,$2,'Example',true)", [sku, sku]);
  await env.owner.query("INSERT INTO public.price_lists(id,name,region_code,currency,valid_from) VALUES($1,'Example','AA','XXX','2026-01-01')", [sku]);
  await env.owner.query("INSERT INTO public.price_entries(price_list_id,variant_id,mode,unit_price_minor,valid_from) VALUES($1,$1,'any',100,'2026-01-01')", [sku]);
  await env.owner.query(`INSERT INTO public.fulfillment_stock_current(source_key,sku,total_quantity,for_sale_quantity,reserved_unavailable_quantity,
    inventory_class,last_synced_at,stale_after,sync_run_id,idempotency_key,operation_fingerprint)
    VALUES($1,$2,100,100,0,'sellable',$3,greatest(now(),$3::timestamptz)+interval '1 year','fixture',$2,$4)`, [source, sku, AT, "a".repeat(64)]);
  const quote = { context: { mode: "subscription", cadenceDays: 28 }, lines: [{ sku, quantity: 2,
    unitPriceGross: { amountMinor: 100, currency: "XXX" }, lineSubtotalGross: { amountMinor: 200, currency: "XXX" } }], totalGross: { amountMinor: 200, currency: "XXX" } };
  const draft = { contractVersion: "commerce.v0", source: "commerce.order_draft.bff.v0", status: "draft", paymentStatus: "not_started",
    currency: "XXX", context: quote.context, lines: quote.lines, totals: { totalGross: quote.totalGross } };
  const made = await call(env.runtime, "commerce_create_order_draft_with_outbox", [`purchase:${sku}`, { quote }, draft, clientId]);
  orderId = String(made.orderDraft.orderId).replace(/^order_/, "");
  await createPostgresDestinationPort(env.runtime).registerOrder({ idempotencyKey: `destination:${orderId}`, orderId,
    address: { recipientName: "Synthetic recipient", line1: "Synthetic street 1", city: "Example", postalCode: "00000", country: "ZZ" }, now: AT });
  await call(env.runtime, "subscription_declare_provisional_activation", [`declare:${orderId}`, orderId, 28, AT]);
  const reference = createStripePaymentAdapter({ client: {
    ownAccountRef,
    async createPaymentIntent(input, options) {
      requests.push({ ...input, key: options.idempotencyKey });
      // Independent owner connection observes committed prepare at dispatch.
      expect((await env.owner.query("SELECT count(*)::int n FROM public.payment_provider_attempts WHERE settlement_intent_id=$1 AND status='created'", [input.metadata.paymentIntentId])).rows[0].n).toBe(1);
      if (declineCode) throw { type: "StripeCardError", code: "card_declined", decline_code: declineCode,
        payment_intent: { id: "pi_declined_diagnostic", status: "requires_payment_method" } };
      const pause = pauseNextDispatch;
      pauseNextDispatch = undefined;
      if (pause) await pause();
      return fake.invoke("create");
    },
    retrievePaymentIntent: () => fake.invoke("read"), createSetupIntent: () => fake.invoke("setup"),
    ensureCustomer: () => fake.invoke("customer"),
  }, mode: "test", supportedCurrencies: ["XXX"], webhookSigningSecrets: [secret], clock: () => Math.floor(Date.parse(time) / 1000) });
  const adapter = { ...reference, attemptPort: { ...reference.attemptPort, execute(input: Parameters<typeof reference.attemptPort.execute>[0]) {
    dispatchedAttempts.push({ intent: input.intentRef, attemptId: input.attemptId });
    return reference.attemptPort.execute(input);
  } } };
  rail = createPostgresProviderPaymentRail({ executor: env.runtime, adapter, mode: "test", truth,
    composeWebhook: (event, control) => renewal ? renewal.composeWebhook(event, control) : control,
    resolveSavedMethodOwner: async () => ({ clientId }), resolveMethodOwner: async () => ({ clientId, subscriptionId }) });
  intentId = (await rail.control.createIntent({ idempotencyKey: `purchase-intent:${orderId}`, targetKind: "one_time_order", orderId,
    amountMinor: 200, currency: "XXX", channelKey: rail.provider, metadata: {}, at: AT })).id;
  renewal = createPostgresProviderRenewalBinding({ enabled: true, channelKey: rail.provider, executor: env.runtime,
    withTransaction: transaction, codec, paymentRail: rail, truth, now: () => time,
    settlement: db => createPostgresRenewalSettlementPort(db, codec, transaction), search: async () => [] });
}, postgresSetupTimeoutMs);
afterAll(async () => { await env?.close(); }, postgresTeardownTimeoutMs);
function signed(type: string, object: Record<string, unknown>, id = `evt_${randomUUID()}`,
  created: number | null = Math.floor(Date.parse(time) / 1000), account?: string | null) {
  const rawBody = Buffer.from(JSON.stringify({ id, type, livemode: false, account, ...(created === null ? {} : { created }), data: { object } }));
  const stamp = Math.floor(Date.parse(time) / 1000), digest = createHmac("sha256", secret).update(`${stamp}.${rawBody.toString()}`).digest("hex");
  return { rawBody, headers: { "stripe-signature": `t=${stamp},v1=${digest}` }, receivedAt: time };
}

it("admits a verified own-account capture and holds a foreign connected-account capture", async () => {
  await env.migration.query(`INSERT INTO ${captureScope} VALUES (true,now(),$1,'signed_webhook',$2)`, [rail.provider, ownAccountRef]);
  try {
    for (const account of [null, "acct_foreign_fixture"]) {
      const order = randomUUID(), remoteRef = `pi_account_${randomUUID()}`;
      const quote = { context: { mode: "one_time" }, currency: "XXX", taxIncluded: false,
        subtotalGross: { amountMinor: 190 }, discountTotalGross: { amountMinor: 0 },
        taxTotal: { amountMinor: 10 }, totalGross: { amountMinor: 200 } };
      const metadata = account === null ? {
        quoteSnapshot: { contractVersion: "commerce.v0", quote },
        orderDraftSnapshot: { contractVersion: "commerce.v0", source: "commerce.order_draft.bff.v0",
          taxIncluded: false, context: quote.context, currency: quote.currency,
          totals: { totalGross: quote.totalGross, taxTotal: quote.taxTotal, discountTotalGross: quote.discountTotalGross }, lines: [{ quantity: 1 }] },
      } : {};
      await env.owner.query(`WITH created AS (
        INSERT INTO public.commerce_orders(id,client_id,status,currency_code,total_amount_minor,tax_minor,metadata)
        VALUES($1,$2,'pending_payment','XXX',200,$4,$5::jsonb) RETURNING id)
        INSERT INTO public.commerce_order_items(order_id,sku_id,line_ordinal,quantity,unit_amount_minor,line_amount_minor)
        SELECT id,$3,1,1,200-$4,200-$4 FROM created`, [order, clientId, sku, account === null ? 10 : 0, JSON.stringify(metadata)]);
      const { id: intent } = await rail.control.createIntent({ idempotencyKey: `account-intent:${order}`, targetKind: "one_time_order", orderId: order,
        amountMinor: 200, currency: "XXX", channelKey: rail.provider, metadata: {}, at: time });
      const request = { paymentIntentId: intent, providerIdempotencyKey: `account-provider:${order}`, providerRequestFingerprint: "b".repeat(64) };
      const { paymentAttemptId } = await rail.control.prepareProviderAttempt({ ...request, idempotencyKey: `account-prepare:${order}`,
        provider: rail.provider, providerFlow: "one_time_payment", paymentMethodRef: null, requestPayload: {} });
      await rail.control.finalizeProviderAttempt({ ...request, idempotencyKey: `account-finalize:${order}`, paymentAttemptId,
        providerAttemptId: remoteRef, providerSessionId: null, attemptStatus: "processing", nextActionKind: null, requestPayload: {}, responsePayload: {} });
      const capture = signed("payment_intent.succeeded", { ...payment(remoteRef, "succeeded"),
        amount_received: 200, metadata: { paymentIntentId: intent } }, undefined, undefined, account);
      expect(await rail.ingress.receive(capture)).toMatchObject({ status: 200 });
      expect((await env.owner.query(`SELECT i.status, e.payload->>'providerAccountRef' AS account
        FROM public.commerce_settlement_intents i JOIN public.payment_provider_attempt_evidence e ON e.settlement_intent_id=i.id WHERE i.id=$1`, [intent])).rows)
        .toEqual([{ status: "settled", account: account ?? ownAccountRef }]);
      const report = createPostgresCommerceSettlementReadPort(env.owner, {
        installation: "test-shop", provider: rail.provider, account: ownAccountRef, mode: "test",
      });
      const { rows } = await report.read([order]);
      expect(rows).toMatchObject([{ orderId: order, mode: "test", eligible: account === null,
        capturedMinor: "200", refundedMinor: null,
        breakdown: account === null ? { merchandiseNetMinor: "190", deliveryNetMinor: "0", taxMinor: "10" } : null }]);
      expect(JSON.stringify(rows)).not.toContain(ownAccountRef);
      if (account === null) {
        const ids = [order, ...Array.from({ length: 99 }, () => randomUUID())];
        const full = await report.read(ids);
        expect(full.coverage).toEqual({ requested: 100, excluded: 99, eligible: 1 });
        expect(full.totals).toMatchObject([{ currency: "XXX", capturedMinor: "200" }]);
        expect((await report.read(ids.reverse())).digest).toBe(full.digest);
        await expect(report.read([...ids, randomUUID()])).rejects.toThrow("settlement_batch_invalid");
        const dispute = signed("charge.dispute.created", { id: "dp_" + remoteRef, payment_intent: remoteRef,
          amount: 200, currency: "xxx", metadata: { paymentIntentId: intent } });
        expect(await rail.ingress.receive(dispute)).toMatchObject({ status: 200 });
        const foreignDispute = signed("charge.dispute.funds_withdrawn", { id: "dp_other_" + remoteRef,
          payment_intent: remoteRef, amount: 200, currency: "xxx", metadata: { paymentIntentId: intent } },
          undefined, undefined, "acct_foreign_fixture");
        expect(await rail.ingress.receive(foreignDispute)).toMatchObject({ status: 200 });
        const observed = await createPostgresCommerceReconciliationReadPort(env.owner, {
          installation: "test-shop", provider: rail.provider, account: ownAccountRef, mode: "test",
        }).read([order]);
        expect(observed.rows).toMatchObject([{ eligible: true, capturedMinor: "200", refundedMinor: null,
          disputeObservations: [{ kind: "dispute", amountMinor: null }], refundAllocations: [] }]);
        const foreignRefund = signed("charge.refunded", { id: "ch_" + remoteRef, payment_intent: remoteRef,
          amount: 200, amount_refunded: 60, currency: "xxx", metadata: { paymentIntentId: intent } },
          undefined, undefined, "acct_foreign_fixture");
        expect(await rail.ingress.receive(foreignRefund)).toMatchObject({ status: 200 });
        const disputed = await report.read([order]);
        expect(disputed.rows).toMatchObject([{ eligible: true, refundStatus: "conflict", refundedMinor: null }]);
        expect(disputed.totals).toMatchObject([{ capturedMinor: "200", capturedLessEvidencedRefundMinor: null }]);
      }
      expect((await env.owner.query("SELECT kind, captured_at FROM public.payment_read_capture_time($1,NULL)", [order])).rows)
        .toEqual([account === null ? { kind: "authoritative", captured_at: new Date(time) } : { kind: "unqualified", captured_at: null }]);
    }
  } finally { await env.migration.query(`DELETE FROM ${captureScope}`); }
});

it("acknowledges a verified capture for an OMS-closed checkout without applying paid or saved-method effects", async () => {
  const order = randomUUID(), methodRef = `review_method_${randomUUID()}`;
  const providerPaymentId = `pi_review_${randomUUID()}`;
  const composed = createPostgresProviderPaymentRail({
    executor: env.runtime, adapter: rail.adapter, mode: rail.mode, truth,
    resolveMethodOwner: async () => null, resolveSavedMethodOwner: async () => ({ clientId }),
  });
  await env.owner.query(`WITH created AS (
    INSERT INTO public.commerce_orders(id,client_id,status,currency_code,total_amount_minor)
    VALUES($1,$2,'pending_payment','XXX',200) RETURNING id)
    INSERT INTO public.commerce_order_items(order_id,sku_id,line_ordinal,quantity,unit_amount_minor,line_amount_minor)
    SELECT id,$3,1,1,200,200 FROM created`, [order, clientId, sku]);
  const intent = (await composed.control.createIntent({
    idempotencyKey: `review-intent:${order}`, targetKind: "one_time_order", orderId: order, amountMinor: 200,
    currency: "XXX", channelKey: composed.provider, metadata: {}, at: time,
  })).id;
  const attemptInput = {
    paymentIntentId: intent, providerIdempotencyKey: `review-provider:${order}`, providerRequestFingerprint: "a".repeat(64),
  };
  const attempt = await composed.control.prepareProviderAttempt({
    ...attemptInput, idempotencyKey: `review-prepare:${order}`, provider: composed.provider,
    providerFlow: "one_time_payment", paymentMethodRef: null, requestPayload: {},
  });
  await composed.control.finalizeProviderAttempt({
    ...attemptInput, idempotencyKey: `review-finalize:${order}`, paymentAttemptId: attempt.paymentAttemptId,
    providerAttemptId: providerPaymentId, providerSessionId: null, attemptStatus: "processing", nextActionKind: null,
    requestPayload: {}, responsePayload: { providerCall: true },
  });
  await composed.control.applyPaymentResult({
    idempotencyKey: `review-decline:${order}`, paymentIntentId: intent,
    paymentEventId: null, resultStatus: "failed", occurredAt: time, failureReason: "declined",
  });
  const cancel = () => call(env.runtime, "oms_cancel_unpaid_order_owned", [`review-cancel:${order}`, order, "buyer_cancelled", null, {}, time]);
  expect(await cancel()).toMatchObject({ status: "cancelled", replayed: false });
  const capture = signed("payment_intent.succeeded", {
    ...payment(providerPaymentId, "succeeded"), amount_received: 200, payment_method: methodRef,
    setup_future_usage: "off_session", metadata: { paymentIntentId: intent, clientId },
  });
  const received = await composed.ingress.receive(capture);
  expect(received).toMatchObject({ status: 200 });
  expect(await composed.ingress.receive(capture)).toMatchObject({ status: 200, data: { replayed: true } });
  const stored = await composed.readAttempt(intent);
  expect(stored).toMatchObject({ captureReviewRequired: true, settlementStatus: "cancelled" });
  const review = await createPostgresCommerceSettlementReadPort(env.owner, {
    installation: "test-shop", mode: "test",
  }).read([order]);
  expect(review.rows).toMatchObject([{ status: "requires_review", capturedMinor: null, eligible: false }]);
  if (!stored) throw new Error("Expected the owned payment attempt");
  const snapshot = {
    orderId: stored.orderId, orderClientId: clientId, orderMode: "one_time", paymentIntentId: intent,
    intentStatus: stored.intentStatus, paymentAttemptId: stored.paymentAttempt.id, paymentId: stored.paymentAttempt.paymentId,
    attemptStatus: stored.paymentAttempt.status, provider: stored.paymentAttempt.provider,
    providerAttemptId: stored.paymentAttempt.providerAttemptId, providerSessionId: stored.paymentAttempt.providerSessionId,
    intentProviderPaymentId: null, amountMinor: stored.amountMinor, currency: stored.currency,
    localUpdatedAt: time, captureReviewRequired: stored.captureReviewRequired,
  };
  expect(await verifyPaymentAttemptNow({
    snapshot, applyPort: composed.reconciliation, providers: {}, now: () => new Date(time),
  })).toMatchObject({ status: "manual_review", applied: false });
  const recovery = createCheckoutRecoveryPaymentResolver({
    readPort: { readVerifiableAttempt: async () => snapshot }, applyPort: composed.reconciliation, providers: {},
  });
  expect(await recovery.resolve({ orderId: order, paymentIntentId: intent })).toEqual({ kind: "manual_review" });
  expect(await createPostgresPaymentMethodStore(env.runtime).read(composed.provider, methodRef)).toBeNull();
  expect(await cancel()).toMatchObject({ status: "cancelled", replayed: true });
  expect((await env.owner.query(`SELECT
    (SELECT count(*)::int FROM public.payment_truth_events WHERE settlement_intent_id=$1 AND outcome='captured' AND review_required_at IS NOT NULL) AS review,
    (SELECT count(*)::int FROM public.commerce_settlement_transitions WHERE intent_id=$1 AND outcome='succeeded') AS paid,
    (SELECT count(*)::int FROM public.outbox_events WHERE aggregate_id=$2 AND event_type='commerce.order.paid') AS paid_events`,
  [intent, order])).rows).toEqual([{ review: 1, paid: 0, paid_events: 0 }]);
});
function executionRequest() {
  return { attemptRef: `purchase-attempt:${orderId}`, intentRef: intentId, fingerprint: "f".repeat(64),
    providerIdempotencyKey: `purchase-provider:${orderId}`, money: { amountMinor: 200, currency: "XXX" }, mode: "test" as const,
    purpose: "initial" as const, orderMode: "subscription_cycle" as const, orderRef: orderId, clientId, customerRef: "cus_primary", saveForFutureUse: true };
}
function policy(): AutomaticRenewalPolicy {
  return { identityKey: due => `subscription:${due.subscriptionId}:cycle:${new Date(due.scheduledAt).toISOString()}`, classifyFailure: () => "soft_retryable", validateInput() {},
    executionInput(_due, operation, prepared) {
      const frozen = operation.cycleSnapshot;
      return { cycleIdempotencyKey: operation.identityKey, executionIdempotencyKey: `${operation.identityKey}:initial`,
        externalIdempotencyKey: `${operation.identityKey}:provider`, requestFingerprint: operation.operationFingerprint,
        paymentIntentId: prepared.settlementIntentId, orderRef: prepared.orderId, orderId: prepared.orderId,
        amountMinor: frozen.pricingSnapshot.totalAmountMinor, currency: frozen.pricingSnapshot.currency, mode: "subscription", flow: "off_session",
        customerRef: "cus_primary", paymentMethodRef: currentMethod, recurringModel: null, clientId, payer: null };
    } };
}
it("prepares a purchase before dispatch and preserves order, client, customer and save-card facts", async () => {
  remote = payment("pi_purchase", "requires_payment_method"); fake.enqueue("create", { kind: "success", value: remote });
  const result = await rail.execute(executionRequest());
  expect(result.execution.handoff).toMatchObject({ kind: "client-confirmed", payload: "transient_only" });
  expect(requests[0]).toMatchObject({ customer: "cus_primary", setupFutureUsage: "off_session", key: executionRequest().providerIdempotencyKey,
    metadata: { orderRef: orderId, clientId, paymentIntentId: intentId, mode: "subscription_cycle" } });
  const a = await rail.readAttempt(intentId);
  // The adapter reports no next action beside a fresh client secret.
  expect(result.execution.persistence?.nextActionKind).toBeNull();
  expect((await env.owner.query("SELECT next_action_kind FROM public.payment_provider_attempts WHERE settlement_intent_id=$1", [intentId])).rows)
    .toEqual([{ next_action_kind: "sca_required" }]);
  expect(a?.responsePayload).not.toHaveProperty("nextActionKindReplaced");
  expect(a).toMatchObject({ requestPayload: { orderRef: orderId, clientId, customerRef: "cus_primary", saveForFutureUse: true } });
  expect(JSON.stringify(a)).not.toContain("transient_only");
  await expect(rail.execute(executionRequest())).rejects.toThrow("provider_attempt_in_flight");
  expect(requests).toHaveLength(1);
});

it("captures signed evidence, records the saved method, then attaches the paid purchase to renewal", async () => {
  const invalid = signed("payment_intent.succeeded", {}); invalid.headers["stripe-signature"] += "invalid";
  expect((await rail.ingress.receive(invalid)).status).toBe(400);
  const capture = signed("payment_intent.succeeded", { ...remote, status: "succeeded", amount_received: 200, setup_future_usage: "off_session",
    metadata: { paymentIntentId: intentId, clientId, mode: "subscription_cycle" } });
  expect(await rail.ingress.receive(capture)).toMatchObject({ status: 200 });
  expect(await rail.ingress.receive(capture)).toMatchObject({ status: 200, data: { replayed: true } });
  const method = await createPostgresPaymentMethodStore(env.runtime).read(rail.provider, currentMethod);
  expect(method).toMatchObject({ client_id: clientId, active: true, provider_customer_ref: "cus_primary", consent_snapshot: { checkoutMode: "subscription_cycle" } });
  const active = await activateNativePurchaseWithRenewal(env.runtime, { orderId, capturedReference: intentId,
    idempotencyKey: `activate:${orderId}`, facts: { settlementChannelKey: rail.provider, authorizationRef: "purchase-consent",
      unattendedChargeAuthorizedAt: AT, payerAccountRef: "cus_primary", methodRef: currentMethod, methodEvidenceRef: method!.id,
      stockSourceKey: source, templateId: "refill", cadenceDays: 28, currency: "XXX", lines: [{ lineOrdinal: 1, sku, quantity: 2, unitAmountMinor: 100 }],
      shippingAmountMinor: 0, acquisitionRef: null } });
  expect(active.renewalAttachment).toBe("complete"); subscriptionId = String(active.activation.subscriptionId);
  expect(await createPostgresPaymentMethodStore(env.runtime).read(rail.provider, currentMethod)).toMatchObject({ subscription_id: subscriptionId });
});
it.each([{}, { amount: "300", amount_received: 200 }])(
  "acknowledges a completed historical capture through the shipping native rail using one read for %j", async amounts => {
  // Keep the original paid receipt and model the additive column on a migrated row.
  const stored = (await env.owner.query(`UPDATE public.payment_provider_attempt_evidence SET captured_amount_basis=NULL
    WHERE settlement_intent_id=$1 AND event_type='payment.succeeded'
    RETURNING id,provider_event_id`, [intentId])).rows[0];
  const queries: string[] = [];
  const rejectMethodLookup = async () => { throw new Error("historical_capture_must_not_resolve_methods"); };
  const composed = createPostgresProviderPaymentRail({
    executor: { query(sql, values) { queries.push(sql); return env.runtime.query(sql, values); } },
    adapter: rail.adapter, mode: rail.mode, truth, resolveMethodOwner: rejectMethodLookup, resolveSavedMethodOwner: rejectMethodLookup,
  });
  const redelivery = signed("payment_intent.succeeded", { ...remote, ...amounts, status: "succeeded", setup_future_usage: "off_session",
    metadata: { paymentIntentId: intentId, clientId, mode: "subscription_cycle" } }, stored.provider_event_id);
  expect(await composed.ingress.receive(redelivery)).toMatchObject({
    status: 200, data: { paymentEventId: stored.id, replayed: true },
  });
  expect(queries).toHaveLength(1);
  expect(queries[0]).toContain("public.commerce_payment_control_completed_capture_receipt");
});
function nativeWorker(workerId: string) {
  const p = policy();
  return createNativeSubscriptionBinding({ enabled: true, population: "synthetic", executor: env.runtime, withTransaction: transaction,
    // Allow overlapping runs to exercise the row claim independently of the population lease.
    withRunLease: async (_population, work) => work(), codec, settlement: db => createPostgresRenewalSettlementPort(db, codec, transaction),
    inventory: createPostgresRenewalReservationPort(env.runtime), paymentRails: renewal.paymentRails, providerLifecycle: renewal.lifecycle, policy: p,
    retry: { readFrozenMandate: async snapshot => ({ authorized: true, authorizationRef: snapshot.authorizationRef, paymentMethodRef: currentMethod }),
      retryInput: (snapshot, row) => ({ ...p.executionInput(snapshot as never, { identityKey: row.identityKey, operationFingerprint: row.requestFingerprint,
        cycleSnapshot: snapshot } as never, { orderId: row.orderId, settlementIntentId: row.settlementIntentId }),
      executionIdempotencyKey: `${row.identityKey}:retry:${row.retryAttempt}`, externalIdempotencyKey: `${row.identityKey}:retry-provider:${row.retryAttempt}` }),
      payments: renewal.retryPayments, recoveredTemplate: truth.recoveryTemplateSlug },
    failureTemplate: truth.dunningTemplateSlug, recoveryPath: truth.recoveryUrlPath, workerId, now: () => time,
    catalogue: { version: "fixture", migration: "fixture" }, readiness: async () => ({ state: "ready", candidate: { artifact: "fixture", configuration: "fixture", environment: "fixture", database: "fixture", schema: "fixture" }, loadedPackages: [], issues: [] }) });
}

it("claims an off-session renewal once across overlapping workers and settles late evidence after reclaim", async () => {
  time = firstDue;
  remote = payment("pi_renewal", "succeeded");
  fake.enqueue("create", { kind: "success", value: remote });
  fake.enqueue("read", { kind: "success", value: remote }, { kind: "success", value: remote });
  const callsBefore = requests.length;
  const initial = nativeWorker("portable-first");
  expect(initial.services.capabilities.preparedAttemptStore).toEqual({ supported: true });

  let entered!: () => void;
  let resume!: () => void;
  const enteredDispatch = new Promise<void>(resolve => { entered = resolve; });
  const resumeDispatch = new Promise<void>(resolve => { resume = resolve; });
  pauseNextDispatch = () => { entered(); return resumeDispatch; };
  const running = initial.services.run();
  try {
    expect(await Promise.race([enteredDispatch.then(() => "dispatch"), running.then(() => "finished")])).toBe("dispatch");
    expect(await nativeWorker("portable-overlap").services.run()).toMatchObject({ renewals: [] });
    expect(requests).toHaveLength(callsBefore + 1);
  } finally {
    pauseNextDispatch = undefined;
    resume();
    await running;
  }

  expect(await running).toMatchObject({ renewals: [{ status: "awaiting_provider" }] });
  const operations = () => env.owner.query(`SELECT id,state,terminal_outcome,claimed_by,claim_generation,lease_expires_at
    FROM public.subscription_renewal_operations WHERE subscription_id=$1`, [subscriptionId]);
  const { rows: [operation] } = await operations();
  expect(operation).toMatchObject({ state: "attempt_prepared", claimed_by: "portable-first", claim_generation: "1" });
  const { rows: [prepared] } = await env.owner.query("SELECT id FROM public.commerce_settlement_intents WHERE renewal_operation_id=$1", [operation.id]);
  const attempts = () => env.owner.query("SELECT id,provider_attempt_id FROM public.payment_provider_attempts WHERE settlement_intent_id=$1", [prepared.id]);
  const { rows: dispatch } = await attempts();
  expect(dispatch).toEqual([{ id: expect.any(String), provider_attempt_id: remote.id }]);

  time = new Date(operation.lease_expires_at.getTime() + 1).toISOString();
  binding = nativeWorker("portable-restarted");
  expect(await binding.services.run()).toMatchObject({ renewals: [{ operationId: operation.id, status: "awaiting_provider" }] });
  expect((await operations()).rows).toEqual([expect.objectContaining({ id: operation.id, state: "attempt_prepared",
    claimed_by: "portable-restarted", claim_generation: "2" })]);
  expect((await attempts()).rows).toEqual(dispatch);
  expect(requests.slice(callsBefore)).toEqual([expect.objectContaining({ customer: "cus_primary", paymentMethod: "pm_primary", offSession: true })]);

  const event = signed("payment_intent.succeeded", { ...remote, amount_received: 200,
    metadata: { paymentIntentId: prepared.id, clientId, subscriptionId } });
  const receipt = await rail.ingress.receive(event);
  expect(receipt).toMatchObject({ status: 200, data: { paymentEventId: expect.any(String) } });
  expect(await rail.ingress.receive(event)).toMatchObject({ status: 200, data: { replayed: true } });
  expect((await operations()).rows).toEqual([expect.objectContaining({ id: operation.id, state: "succeeded", terminal_outcome: "succeeded" })]);
  expect((await env.owner.query("SELECT outcome FROM public.subscription_renewal_outcomes WHERE renewal_operation_id=$1", [operation.id])).rows)
    .toEqual([{ outcome: "succeeded" }]);
  expect(await binding.services.run()).toMatchObject({ renewals: [] });
  expect(requests).toHaveLength(callsBefore + 1);
  fake.assertDrained();
});
it("attributes a synchronous decline to one rung and one dunning case", async () => {
  time = secondDue; declineCode = "insufficient_funds";
  expect(await binding.services.run()).toMatchObject({ renewals: [{ status: "refused" }] });
  const rows = (await env.owner.query("SELECT retry_attempt,case_id FROM public.subscription_retry_obligations WHERE subscription_id=$1", [subscriptionId])).rows;
  expect(rows).toHaveLength(1); expect(rows[0]).toMatchObject({ retry_attempt: 1, case_id: expect.any(String) });
  expect((await env.owner.query("SELECT count(*)::int n FROM public.payment_dunning_case_attribution WHERE case_id=$1", [rows[0].case_id])).rows[0].n).toBe(1);
});
it("registers a SetupIntent replacement before scheduling the recovery retry", async () => {
  declineCode = null; currentMethod = "pm_replacement"; time = "2026-10-27T12:10:00.000Z";
  const lane = createPostgresPaymentMethodSetup(env.runtime, { enabled: () => true, methodPort: rail.adapter.methodPort!,
    ensureCustomer: async () => { throw new Error("recorded_customer_required"); } });
  const calls = fake.calls.length;
  expect(await lane.execute(randomUUID(), { subscriptionId, idempotencyKey: "replace-card" })).toMatchObject({ kind: "forbidden" });
  expect(fake.calls).toHaveLength(calls);
  fake.enqueue("setup", { kind: "success", value: { id: "seti_replacement", status: "requires_confirmation", client_secret: "transient_only" } });
  expect(await lane.execute(principal, { subscriptionId, idempotencyKey: "replace-card" })).toMatchObject({ kind: "ready", setupRef: "seti_replacement" });
  const setup = signed("setup_intent.succeeded", { id: "seti_replacement", status: "succeeded", customer: "cus_primary", payment_method: currentMethod,
    metadata: { clientId, subscriptionId } });
  expect(await rail.ingress.receive(setup)).toMatchObject({ status: 200 });
  expect(await createPostgresPaymentMethodStore(env.runtime).read(rail.provider, currentMethod)).toMatchObject({ active: true, subscription_id: subscriptionId });
  const obligation = (await env.owner.query("SELECT renewal_operation_id FROM public.subscription_retry_obligations WHERE subscription_id=$1", [subscriptionId])).rows[0];
  expect(await createPostgresRetryStore(env.runtime).read(obligation.renewal_operation_id)).toMatchObject({ retryAttempt: 1, nextRetryAt: expect.any(String) });
  const scheduled = (await createPostgresRetryStore(env.runtime).read(obligation.renewal_operation_id))!.nextRetryAt!;
  time = new Date(Date.parse(scheduled) + 1000).toISOString();
});
it("recovers with the recorded replacement and retains committed accepted-event evidence", async () => {
  remote = payment("pi_recovery", "succeeded"); fake.enqueue("create", { kind: "success", value: remote }); fake.enqueue("read", { kind: "success", value: remote });
  expect(await binding.services.run()).toMatchObject({ retries: [{ status: "awaiting_provider" }] });
  const dispatch = (await env.owner.query(`SELECT r.input FROM public.subscription_retry_receipts r
    JOIN public.subscription_retry_obligations o ON o.id=r.obligation_id
    WHERE o.subscription_id=$1 AND r.kind='prepare' ORDER BY r.attempt_sequence DESC LIMIT 1`, [subscriptionId])).rows[0].input;
  expect(requests.at(-1)).toMatchObject({ paymentMethod: "pm_replacement", key: dispatch.providerIdempotencyKey });
  const intent = (await env.owner.query("SELECT settlement_intent_id FROM public.subscription_retry_obligations WHERE subscription_id=$1", [subscriptionId])).rows[0].settlement_intent_id;
  const retried = (await env.owner.query("SELECT id FROM public.payment_provider_attempts WHERE settlement_intent_id=$1 ORDER BY created_at,id", [intent])).rows;
  expect(retried).toHaveLength(2);
  expect(dispatchedAttempts.filter(item => item.intent === intent).map(item => item.attemptId).sort()).toEqual(retried.map(row => row.id).sort());
  const event = signed("payment_intent.succeeded", { ...remote, amount_received: 200,
    metadata: { paymentIntentId: intent, clientId, subscriptionId } });
  const interrupted = createPostgresProviderPaymentRail({ executor: env.runtime, adapter: rail.adapter, mode: rail.mode, truth,
    resolveMethodOwner: async () => null, resolveSavedMethodOwner: async () => null,
    composeWebhook: (_event, control) => ({ ...control, async applyPaymentResult() { throw new Error("synthetic_application_interruption"); } }) });
  expect(await interrupted.ingress.receive(event)).toMatchObject({ status: 503 });
  expect(await rail.ingress.receive({ ...event, receivedAt: new Date(Date.parse(event.receivedAt) + 60_000).toISOString() })).toMatchObject({ status: 200 });
  expect((await env.owner.query("SELECT state FROM public.subscription_retry_obligations WHERE subscription_id=$1", [subscriptionId])).rows).toEqual([{ state: "recovered" }]);
  expect((await env.owner.query(`SELECT r.input->>'evidenceKey' AS evidence FROM public.subscription_retry_receipts r
    JOIN public.subscription_retry_obligations o ON o.id=r.obligation_id WHERE o.subscription_id=$1 AND r.kind='recovery'`, [subscriptionId])).rows[0].evidence)
    .toMatch(/^provider:[a-f0-9-]{36}$/);
  const receipt = (await env.owner.query(`SELECT r.input FROM public.subscription_retry_receipts r
    JOIN public.subscription_retry_obligations o ON o.id=r.obligation_id WHERE o.subscription_id=$1 AND r.kind='recovery'`, [subscriptionId])).rows[0].input;
  const evidence = (await env.owner.query(`SELECT payload,
    to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS recorded_at
    FROM public.payment_provider_attempt_evidence WHERE provider_event_id=$1`, [JSON.parse(event.rawBody.toString()).id])).rows[0];
  expect(receipt.firstRecordedAt).toBe(evidence.recorded_at);
  expect(evidence.payload.openlupReceipt.receivedAt).toBe(event.receivedAt);
  expect(Date.parse(receipt.occurredAt)).toBe(Math.floor(Date.parse(time) / 1000) * 1000);
  expect((await env.owner.query("SELECT status FROM public.subscriptions WHERE id=$1", [subscriptionId])).rows).toEqual([{ status: "active" }]);
  fake.assertDrained();
});

function recoveryPage() {
  return readRecoveryPage({ pool: env.owner, scope: {
    installation: "test-shop", provider: rail.provider, account: ownAccountRef, mode: "test",
  } }, 1, 100);
}
async function recoveryTotals() {
  return (await recoveryPage()).pageTotals.filter(item => item.state === "recovered");
}
async function subscriptionSchedule() {
  return (await env.owner.query("SELECT status,cadence_days,next_cycle_at::text FROM public.subscriptions WHERE id=$1", [subscriptionId])).rows;
}

it("observes a cumulative partial refund without cancelling or pausing service", async () => {
  const before = await subscriptionSchedule();
  expect(before).toEqual([{ status: "active", cadence_days: 28, next_cycle_at: expect.any(String) }]);
  const intent = (await env.owner.query("SELECT settlement_intent_id FROM public.subscription_retry_obligations WHERE subscription_id=$1", [subscriptionId])).rows[0].settlement_intent_id;
  const result = await rail.ingress.receive(signed("charge.refunded", { id: "ch_recovery", payment_intent: "pi_recovery", amount: 200,
    amount_refunded: 60, currency: "xxx", metadata: { paymentIntentId: intent } }));
  expect(result.status).toBe(200);
  expect(await call(env.runtime, "payment_refund_readback", [intent])).toMatchObject({ refundCents: 60 });
  const { rows: [purchase] } = await env.owner.query("SELECT order_id FROM public.commerce_settlement_intents WHERE id=$1", [intent]);
  const report = createPostgresCommerceSettlementReadPort(env.owner, {
    installation: "test-shop", provider: rail.provider, account: ownAccountRef, mode: "test",
  });
  const resultRows = await report.read([purchase.order_id]);
  expect(resultRows.rows).toMatchObject([{ capturedMinor: "200", refundedMinor: "60", capturedLessEvidencedRefundMinor: "140" }]);
  expect(await recoveryTotals()).toMatchObject([{ count: 1, amountMinor: "200", refundedMinor: "60", afterRefundMinor: "140" }]);
  // Retain the signed snapshot while varying only the typed projection in a rolled-back copy.
  const db = await env.owner.connect();
  try {
    await db.query("BEGIN");
    const reader = createPostgresCommerceSettlementReadPort(db, { installation: "test-shop", provider: rail.provider, account: ownAccountRef, mode: "test" });
    const id = resultRows.rows[0]!.refundObservations[0]!.id;
    const { rows: [stored] } = await db.query("SELECT payload#>'{openlupEvidence,refund}' AS typed FROM public.payment_provider_attempt_evidence WHERE id=$1", [id]);
    const typed = stored.typed;
    for (const invalid of [
      { ...typed, operationId: 123 }, { ...typed, operationId: " " },
      { ...typed, originalPaymentMoney: { ...typed.originalPaymentMoney, amountMinor: "200" } },
      { ...typed, refundedMoney: { ...typed.refundedMoney, amountMinor: "60" } },
      { ...typed, kind: "event-delta" }, { ...typed, operationId: "different-charge" },
    ]) {
      await db.query("UPDATE public.payment_provider_attempt_evidence SET payload=jsonb_set(payload,'{openlupEvidence,refund}',$2) WHERE id=$1", [id, invalid]);
      const rejected = await reader.read([purchase.order_id]);
      expect(rejected.rows).toMatchObject([{ capturedMinor: "200", refundStatus: "conflict", refundedMinor: null }]);
      expect(rejected.totals).toMatchObject([{ capturedLessEvidencedRefundMinor: null }]);
    }
    await db.query("UPDATE public.payment_provider_attempt_evidence SET payload=payload #- '{openlupEvidence,refund}' WHERE id=$1", [id]);
    expect((await reader.read([purchase.order_id])).rows).toMatchObject([{ refundedMinor: "60" }]);
  } finally { await db.query("ROLLBACK"); db.release(); }
  expect(await subscriptionSchedule()).toEqual(before);
});
it("takes the maximum cumulative refund and emits one evidence-gated financial notice", async () => {
  const before = await subscriptionSchedule();
  expect(before).toEqual([{ status: "active", cadence_days: 28, next_cycle_at: expect.any(String) }]);
  const intent = (await env.owner.query("SELECT settlement_intent_id,order_id FROM public.subscription_retry_obligations WHERE subscription_id=$1", [subscriptionId])).rows[0];
  const event = signed("charge.refunded", { id: "ch_recovery", payment_intent: "pi_recovery", amount: 200,
    amount_refunded: 200, currency: "xxx", metadata: { paymentIntentId: intent.settlement_intent_id } });
  expect((await rail.ingress.receive(event)).status).toBe(200);
  expect(await subscriptionSchedule()).toEqual(before);
  expect((await rail.ingress.receive(event)).status).toBe(200);
  expect(await subscriptionSchedule()).toEqual(before);
  expect(await call(env.runtime, "payment_refund_readback", [intent.settlement_intent_id])).toMatchObject({ refundCents: 200 });
  const afterReplay = await createPostgresCommerceSettlementReadPort(env.owner, {
    installation: "test-shop", mode: "test",
  }).read([intent.order_id]);
  expect(await recoveryTotals()).toMatchObject([{ count: 1, amountMinor: "200", refundedMinor: "200", afterRefundMinor: "0" }]);
  expect(afterReplay.rows).toMatchObject([{ capturedMinor: "200", refundedMinor: "200", capturedLessEvidencedRefundMinor: "0" }]);
  expect((await rail.ingress.receive(signed("charge.refunded", { id: "ch_recovery", payment_intent: "pi_recovery", amount: 200,
    amount_refunded: 200, currency: "xxx", metadata: { paymentIntentId: intent.settlement_intent_id } }))).status).toBe(200);
  // A stale cumulative total is acknowledged. A total above capture is invalid.
  for (const [amount, expectedStatus] of [[60, 200], [201, 400]] as const) {
    const late = signed("charge.refunded", { id: "ch_recovery", payment_intent: "pi_recovery", amount: 200,
      amount_refunded: amount, currency: "xxx", metadata: { paymentIntentId: intent.settlement_intent_id } });
    expect((await rail.ingress.receive(late)).status).toBe(expectedStatus);
    expect(await call(env.runtime, "payment_refund_readback", [intent.settlement_intent_id])).toMatchObject({ refundCents: 200 });
    expect(await subscriptionSchedule()).toEqual(before);
  }
  expect((await env.owner.query("SELECT count(*)::int n FROM public.outbox_events WHERE aggregate_id=$1 AND event_type='commerce.order.refund_processed'", [intent.order_id])).rows[0].n).toBe(1);
});

describe("durable dispatch boundaries", () => {
  let intent: string, order: string;
  beforeEach(async () => {
    order = randomUUID();
    await env.owner.query(`WITH made AS (INSERT INTO public.commerce_orders(id,client_id,status,currency_code,total_amount_minor)
      VALUES($1,$2,'pending_payment','XXX',200) RETURNING id)
      INSERT INTO public.commerce_order_items(order_id,sku_id,line_ordinal,quantity,unit_amount_minor,line_amount_minor)
      SELECT id,$3,1,2,100,200 FROM made`, [order, clientId, sku]);
    intent = (await rail.control.createIntent({ idempotencyKey: `intent:${order}`, targetKind: "one_time_order", orderId: order,
      amountMinor: 200, currency: "XXX", metadata: {}, channelKey: rail.provider, at: time })).id;
  });
  const request = () => ({ ...executionRequest(), attemptRef: `attempt:${intent}`, intentRef: intent, orderRef: order,
    providerIdempotencyKey: `provider:${intent}`, saveForFutureUse: false, orderMode: "one_time" as const });
  it("retains uncertainty after a lost provider reply and never dispatches on restart", async () => {
    fake.enqueue("create", { kind: "timeout-after-dispatch" });
    await expect(rail.execute(request())).rejects.toThrow("timeout-after-dispatch");
    const before = await rail.readAttempt(intent), calls = requests.length;
    const restarted = createPostgresProviderPaymentRail({ executor: env.runtime, adapter: rail.adapter, mode: rail.mode, truth,
      resolveMethodOwner: async () => null, resolveSavedMethodOwner: async () => null });
    await expect(restarted.execute(request())).rejects.toThrow("provider_attempt_in_flight");
    await expect(restarted.execute({ ...request(), attemptRef: `other:${intent}` })).rejects.toThrow("provider_attempt_in_flight");
    expect(await rail.readAttempt(intent)).toEqual(before); expect(requests).toHaveLength(calls);
    await expect(restarted.execute({ ...request(), customerRef: "changed" })).rejects.toThrow("payment_control_provider_attempt_prepare_idempotency_conflict");
  });
  it("keeps a committed prepare after finalization fails and excludes transient response bytes", async () => {
    const broken = createPostgresProviderPaymentRail({ executor: { query(sql, values) {
      if (sql.includes("payment_provider_attempt_finalize")) throw new Error("synthetic_finalize_failure");
      return env.runtime.query(sql, values);
    } }, adapter: rail.adapter, mode: rail.mode, truth, resolveMethodOwner: async () => null, resolveSavedMethodOwner: async () => null });
    fake.enqueue("create", { kind: "success", value: payment(`pi_${intent}`, "requires_action") });
    await expect(broken.execute(request())).rejects.toThrow("synthetic_finalize_failure");
    expect(await rail.readAttempt(intent)).toMatchObject({ paymentAttempt: { status: "created", providerAttemptId: null } });
    expect(JSON.stringify(await rail.readAttempt(intent))).not.toContain("transient_only");
    const calls = requests.length; await expect(rail.execute(request())).rejects.toThrow("provider_attempt_in_flight"); expect(requests).toHaveLength(calls);
  });
  it("refuses a newly signed success with conflicting amounts before recording capture or paying the order", async () => {
    fake.enqueue("create", { kind: "success", value: payment(`pi_${intent}`, "requires_action") });
    await rail.execute(request());
    const delivery = signed("payment_intent.succeeded", { id: `pi_${intent}`, amount: 300,
      amount_received: 200, currency: "xxx", metadata: { paymentIntentId: intent } });
    expect(await rail.ingress.receive(delivery)).toMatchObject({ status: 409 });
    expect((await env.owner.query(`SELECT
      (SELECT status FROM public.commerce_orders WHERE id=$1) AS order_status,
      (SELECT status FROM public.commerce_settlement_intents WHERE id=$2) AS settlement_status,
      (SELECT count(*)::int FROM public.payment_truth_events WHERE settlement_intent_id=$2 AND outcome='captured') AS captures`,
    [order, intent])).rows).toEqual([{ order_status: "pending_payment", settlement_status: "created", captures: 0 }]);
  });
  it("retains missing provider time without applying capture or inventing a financial timestamp", async () => {
    fake.enqueue("create", { kind: "success", value: payment(`pi_${intent}`, "requires_action") }); await rail.execute(request());
    const result = await rail.ingress.receive(signed("payment_intent.succeeded", { id: `pi_${intent}`, amount: 200,
      amount_received: 200, currency: "xxx", metadata: { paymentIntentId: intent } }, `evt_${intent}`, null));
    expect(result.status).toBe(200);
    expect((await env.owner.query("SELECT status FROM public.commerce_settlement_intents WHERE id=$1", [intent])).rows).toEqual([{ status: "created" }]);
    expect((await env.owner.query("SELECT processing_status,payload#>'{openlupEvidence,providerOccurredAt}' AS provider_time FROM public.payment_provider_attempt_evidence WHERE settlement_intent_id=$1", [intent])).rows)
      .toEqual([{ processing_status: "received", provider_time: null }]);
  });
});

describe("off-session customer confirmation", () => {
  beforeAll(async () => {
    const row = (await env.runtime.query("SELECT next_cycle_at FROM public.subscriptions WHERE id=$1", [subscriptionId])).rows[0];
    time = new Date(new Date(row.next_cycle_at).getTime() + 60_000).toISOString();
  });
  it("records the canonical SCA class on a finalized native attempt", async () => {
    fake.enqueue("create", { kind: "success", value: payment("pi_confirmation", "requires_action") });
    expect(await binding.services.run()).toMatchObject({ renewals: [{ status: "refused" }] });
    expect((await env.owner.query(`SELECT a.failure_class,a.next_action_kind FROM public.payment_provider_attempts a
      WHERE a.provider_attempt_id='pi_confirmation'`)).rows).toEqual([{ failure_class: "sca_required", next_action_kind: "sca_required" }]);
    const op = (await env.owner.query("SELECT id,operation_fingerprint FROM public.subscription_renewal_operations WHERE external_attempt_ref='pi_confirmation'")).rows[0];
    await expect(renewal.lifecycle.settlement.acknowledgeExternalAttempt({ operationId: op.id,
      operationFingerprint: op.operation_fingerprint, externalAttemptRef: "pi_other", acknowledgedAt: time }))
      .rejects.toThrow("commerce_renewal_attempt_ack_not_prepared");
    fake.assertDrained();
  });
});

describe("exact local-intent search after uncertain dispatch", () => {
  let fixture: Awaited<ReturnType<typeof renewalFixture>>, prepared: { settlementIntentId: string; orderId: string };
  beforeAll(async () => {
    fixture = await renewalFixture(env.owner, 10, 1, randomUUID(), true, rail.provider);
    await createPostgresPaymentMethodStore(env.runtime).upsert({ key: `method:${fixture.operation}`, clientId: fixture.client,
      subscriptionId: fixture.subscription, provider: rail.provider, methodKind: "card", customer: "cus_primary", reference: "pm_search",
      mandate: null, status: "active", active: true, expiresAt: null, consent: {}, payload: {} });
    await call(env.runtime, "fulfillment_reserve_subscription_renewal", [fixture.operation, fixture.token, 900, AT]);
    prepared = await call(env.runtime, "commerce_prepare_subscription_renewal", [fixture.operation, fixture.token, AT]);
    await rail.control.createIntent({ idempotencyKey: `search-intent:${fixture.operation}`, targetKind: "subscription_cycle",
      orderId: prepared.orderId, subscriptionId: fixture.subscription,
      subscriptionCycleId: (await env.owner.query("SELECT subscription_cycle_id FROM public.commerce_orders WHERE id=$1", [prepared.orderId])).rows[0].subscription_cycle_id,
      amountMinor: 200, currency: "XXX", metadata: {}, channelKey: rail.provider, at: AT });
    fake.enqueue("create", { kind: "timeout-after-dispatch" });
    await expect(rail.execute({ ...executionRequest(), attemptRef: `search:${fixture.operation}`, intentRef: prepared.settlementIntentId,
      orderRef: prepared.orderId, clientId: fixture.client, fingerprint: fixture.fingerprint, saveForFutureUse: false,
      purpose: "renewal-unattended", storedMethod: { reference: "pm_search", mandate: {} },
      providerIdempotencyKey: `search-provider:${fixture.operation}` })).rejects.toThrow("timeout-after-dispatch");
  });
  function selected(ids: string[], enabled = true) {
    return createPostgresProviderRenewalBinding({ enabled, channelKey: rail.provider, executor: env.runtime, withTransaction: transaction,
      paymentRail: rail, truth, now: () => time, codec: { ...codec,
        // This fixture retains the older correlated dialect; its logical cycle
        // is supplied by paid-history evidence, never inferred from a counter.
        decode: wire => ({ ...wire, cycle: fixture.snapshot.cycle, settlementChannelKey: rail.provider }) as unknown as ReturnType<typeof codec.decode> },
      settlement: db => createPostgresRenewalSettlementPort(db, codec, transaction),
      search: async request => { expect(request).toEqual({ localIntentId: prepared.settlementIntentId, limit: 2 }); return ids; } });
  }
  it("refuses unselected/unknown channels without provider calls", async () => {
    expect(selected([]).paymentRails.resolve("unknown")).toBeNull();
    expect(selected([], false).paymentRails.resolve(rail.provider)).toBeNull();
    const calls = requests.length;
    await expect(selected([], false).rail.execute({} as never)).rejects.toThrow("settlement_channel_not_configured");
    expect(requests).toHaveLength(calls);
  });
  it.each([{ ids: [] }, { ids: ["pi_found"] }, { ids: ["pi_first", "pi_second"] }])("keeps zero/one/two search matches bounded: $ids", async ({ ids }) => {
    const before = await rail.readAttempt(prepared.settlementIntentId), calls = requests.length;
    const result = selected(ids).rail.findExternalAttempt({ settlementIntentId: prepared.settlementIntentId });
    if (ids.length > 1) await expect(result).rejects.toThrow("subscription_renewal_provider_attempt_conflict");
    else expect(await result).toBe(ids[0] ?? null);
    expect(await rail.readAttempt(prepared.settlementIntentId)).toEqual(before); expect(requests).toHaveLength(calls);
  });
  it("opens attributed dunning on webhook-first failure and absorbs a later direct failure", async () => {
    const attempt = (await rail.readAttempt(prepared.settlementIntentId))!;
    await rail.control.finalizeProviderAttempt({ idempotencyKey: `search-finalize:${fixture.operation}`, paymentIntentId: prepared.settlementIntentId,
      paymentAttemptId: attempt.paymentAttempt.id, providerIdempotencyKey: `search-provider:${fixture.operation}`,
      providerRequestFingerprint: fixture.fingerprint, providerAttemptId: "pi_found", providerSessionId: "pi_found", attemptStatus: "processing",
      nextActionKind: null, requestPayload: attempt.requestPayload, responsePayload: { providerStatus: "processing" } });
    await call(env.runtime, "commerce_acknowledge_subscription_renewal_attempt", [fixture.operation, fixture.fingerprint, "pi_found", time]);
    expect((await rail.ingress.receive(signed("payment_intent.payment_failed", { id: "pi_found", amount: 200, currency: "xxx",
      metadata: { paymentIntentId: prepared.settlementIntentId }, last_payment_error: { code: "card_declined", decline_code: "insufficient_funds" } }))).status).toBe(200);
    expect(await rail.control.applyPaymentResult({ idempotencyKey: `late-direct:${fixture.operation}`, paymentIntentId: prepared.settlementIntentId,
      paymentEventId: null, resultStatus: "failed", occurredAt: time, failureReason: "declined" })).toMatchObject({ kind: "ignored_duplicate_terminal_failure" });
    expect(await createPostgresRetryStore(env.runtime).read(fixture.operation)).toMatchObject({ retryAttempt: 1, state: "waiting", caseId: expect.any(String) });
    expect((await env.owner.query("SELECT count(*)::int n FROM public.subscription_dunning_cases WHERE subscription_id=$1", [fixture.subscription])).rows[0].n).toBe(1);
  });
  it("recovers the waiting retry once when a verified late success races authenticated readback", async () => {
    const event = signed("payment_intent.succeeded", { id: "pi_found", amount: 200, amount_received: 200, currency: "xxx",
      metadata: { paymentIntentId: prepared.settlementIntentId } });
    const attempt = (await rail.readAttempt(prepared.settlementIntentId))!;
    const [webhook, duplicate, readback] = await Promise.all([
      rail.ingress.receive(event),
      rail.ingress.receive(event),
      rail.reconciliation.applyTerminalResult({
        idempotencyKey: `late-readback:${fixture.operation}`, expectedOrderId: prepared.orderId,
        expectedPaymentIntentId: prepared.settlementIntentId, expectedPaymentAttemptId: attempt.paymentAttempt.id,
        expectedPaymentId: attempt.paymentAttempt.paymentId, provider: rail.provider, providerPaymentId: "pi_found",
        localStatus: attempt.paymentAttempt.status, providerStatus: "succeeded", resultStatus: "succeeded", occurredAt: time,
        failureReason: null, checkedAt: time,
        payload: { observedMoney: { amountMinor: 200, currency: "XXX" }, providerOccurredAt: time, capturedAmountBasis: "provider_capture_v1" },
      }),
    ]);
    expect(webhook).toMatchObject({ status: 200 });
    expect(duplicate).toMatchObject({ status: 200 });
    expect(["corrected", "ignored"]).toContain(readback.correctionStatus);
    expect(await rail.ingress.receive(event)).toMatchObject({ status: 200, data: { replayed: true } });
    expect(await createPostgresRetryStore(env.runtime).read(fixture.operation)).toMatchObject({ state: "recovered", retryAttempt: 1 });
    expect((await recoveryPage()).obligations.find(item => item.operationId === fixture.operation)?.cause).toBe("transient");
    expect((await env.owner.query(`SELECT
      (SELECT count(*)::int FROM public.subscription_retry_receipts r JOIN public.subscription_retry_obligations o
        ON o.id=r.obligation_id WHERE o.renewal_operation_id=$2 AND r.kind='recovery') AS recoveries,
      (SELECT count(*)::int FROM public.payment_provider_transitions WHERE settlement_intent_id=$1
        AND transition_kind='business_result' AND to_status='succeeded') AS results,
      (SELECT count(*)::int FROM public.commerce_settlement_transitions WHERE intent_id=$1 AND outcome='succeeded') AS settlements,
      (SELECT status FROM public.payment_provider_states WHERE id=$1) AS provider_status,
      (SELECT provider_payment_id FROM public.payment_provider_states WHERE id=$1) AS provider_ref`,
    [prepared.settlementIntentId, fixture.operation])).rows[0]).toEqual({
      recoveries: 1, results: 1, settlements: 1, provider_status: "succeeded", provider_ref: "pi_found",
    });
    fake.assertDrained();
  });
});

it.each([true, false])("classifies native renewal readback with conflicting paid fields=%s", async conflict => {
  const remoteRef = `provider_${randomUUID()}`;
  const configuredMoney = { amountMinor: 200, currency: "XXX" };
  const adapter = createTpayPaymentAdapter({
    mode: "test", modelOActivationEnabled: true,
    http: { baseUrl: "https://example.test", clientId: "fixture-client", clientSecret: "fixture-secret",
      async fetchImpl(url) {
        return { ok: true, status: 200, text: async () => "", json: async () => url.endsWith("/oauth/auth")
          ? { access_token: "fixture", expires_in: 3600 }
          : { transactionId: remoteRef, status: "correct", amount: "2.00", paidAmount: conflict ? "3.00" : "2.00", payments: { amountPaid: "2.00" },
            currency: "XXX", date: { realization: AT } } };
      } },
    notification: { rootCertificatePem: rootCertificates[0],
      allowedCertificateUrlPrefix: "https://example.test/certs/", resolveCertificate: async () => { throw new Error("Unexpected certificate read"); } },
    urls: { notificationUrl: "https://example.test/notify", successUrl: "https://example.test/success", errorUrl: "https://example.test/error" },
  });
  const f = await renewalFixture(env.owner, 10, 1, randomUUID(), true, adapter.capabilities.providerKind);
  await call(env.runtime, "fulfillment_reserve_subscription_renewal", [f.operation, f.token, 900, AT]);
  const prepared = await call(env.runtime, "commerce_prepare_subscription_renewal", [f.operation, f.token, AT]);
  const { settlementIntentId, orderId } = prepared;
  const paymentRail = createPostgresProviderPaymentRail({ executor: env.runtime, adapter, mode: "test", truth,
    resolveMethodOwner: async () => null, resolveSavedMethodOwner: async () => null });
  await paymentRail.control.createIntent({ idempotencyKey: `provider-intent:${f.operation}`, targetKind: "subscription_cycle",
    orderId, subscriptionId: f.subscription,
    subscriptionCycleId: (await env.owner.query("SELECT subscription_cycle_id FROM public.commerce_orders WHERE id=$1", [orderId])).rows[0].subscription_cycle_id,
    ...configuredMoney, metadata: {}, channelKey: paymentRail.provider, at: AT });
  const providerIdempotencyKey = `provider:${f.operation}`, providerRequestFingerprint = "a".repeat(64);
  const attempt = await paymentRail.control.prepareProviderAttempt({ idempotencyKey: `prepare:${f.operation}`,
    paymentIntentId: settlementIntentId, provider: paymentRail.provider, providerIdempotencyKey,
    providerRequestFingerprint, providerFlow: "recurring_charge", requestPayload: {} });
  await paymentRail.control.finalizeProviderAttempt({ idempotencyKey: `finalize:${f.operation}`, paymentIntentId: settlementIntentId,
    paymentAttemptId: attempt.paymentAttemptId, providerIdempotencyKey, providerRequestFingerprint, providerAttemptId: remoteRef,
    providerSessionId: remoteRef, attemptStatus: "processing", nextActionKind: null, requestPayload: {}, responsePayload: {} });
  const fixtureCodec = { ...codec, decode: (wire: Record<string, unknown>) => ({
    ...wire, cycle: f.snapshot.cycle, settlementChannelKey: paymentRail.provider,
  }) as unknown as ReturnType<typeof codec.decode> };
  const binding = createPostgresProviderRenewalBinding({ enabled: true, channelKey: paymentRail.provider, executor: env.runtime,
    withTransaction: transaction, paymentRail, codec: fixtureCodec, truth, now: () => AT,
    settlement: db => createPostgresRenewalSettlementPort(db, fixtureCodec, transaction), search: async () => [] });
  expect(await binding.rail.readOutcome({ settlementIntentId, orderId, subscriptionId: f.subscription,
    ...configuredMoney, externalAttemptRef: remoteRef })).toMatchObject(conflict ? { status: "unknown", disposition: "ambiguous" } : { status: "succeeded" });
  if (!conflict) {
    await env.migration.query(`INSERT INTO ${captureScope} VALUES (true,now(),$1,'signed_webhook',$2)`, [rail.provider, ownAccountRef]);
    try {
      expect((await env.owner.query("SELECT kind,provider,route,fallback_at FROM public.payment_read_capture_time($1,NULL)", [orderId])).rows)
        .toEqual([{ kind: "unqualified", provider: paymentRail.provider, route: "reconciliation_read", fallback_at: null }]);
    } finally { await env.migration.query(`DELETE FROM ${captureScope}`); }
    return;
  }
  expect(await paymentRail.readAttempt(settlementIntentId)).toMatchObject({ settlementStatus: "created",
    paymentAttempt: { status: "processing" } });
  expect((await env.owner.query("SELECT count(*)::int AS captures FROM public.payment_truth_events WHERE settlement_intent_id=$1 AND outcome='captured'",
    [settlementIntentId])).rows).toEqual([{ captures: 0 }]);
});

type CardIntent = Awaited<ReturnType<StripePaymentAdapterConfig["client"]["createPaymentIntent"]>>;
/** An application's own card client can keep fields of its own on a payment. This must compile. */
interface OwnedIntent extends CardIntent { metadata: { paymentIntentId: string; localSequence: number } }
it("accepts a card client whose payment has metadata of its own", () => {
  const owned: OwnedIntent = { id: "pi_owned", status: "processing", metadata: { paymentIntentId: "intent", localSequence: 1 } };
  const accepted: CardIntent = owned;
  expect(accepted.id).toBe("pi_owned");
});

describe("reviewed native execution boundaries", () => {
  let f: Awaited<ReturnType<typeof renewalFixture>>, prepared: { settlementIntentId: string; orderId: string };
  let local: ReturnType<typeof createPostgresProviderPaymentRail>, selected: ReturnType<typeof compose>;
  let primary: string;
  const namedRefusals: string[] = [];
  /** The host's own name for its connection, when it is not the provider's name. */
  let channel: string | undefined;
  function parts(paymentRail = local, withTransaction = transaction, executor: Pick<typeof env.runtime, "query"> = env.runtime): Parameters<typeof createPostgresProviderRenewalBinding>[0] {
    const dialect = { ...codec, decode: (wire: Record<string, unknown>) => ({ ...wire, cycle: f.snapshot.cycle,
      pricingSnapshot: { pricingMode: "gross_fixed" }, settlementChannelKey: channel ?? rail.provider }) as unknown as ReturnType<typeof codec.decode>,
      readback: (wire: Record<string, unknown>) => ({ ...wire,
        cycleSnapshot: { pricingSnapshot: { totalAmountMinor: 200, currency: "XXX" } } }) as unknown as ReturnType<typeof codec.readback> };
    return { enabled: true, channelKey: channel ?? rail.provider, executor,
      withTransaction, paymentRail, codec: dialect, truth, now: () => time,
      settlement: db => createPostgresRenewalSettlementPort(db, dialect, transaction), search: async () => [] };
  }
  const compose = (...from: Parameters<typeof parts>) => createPostgresProviderRenewalBinding(parts(...from));
  const input = () => ({ cycleIdempotencyKey: f.identity, executionIdempotencyKey: `review:${f.operation}`,
    externalIdempotencyKey: `review-provider:${f.operation}`, requestFingerprint: f.fingerprint,
    paymentIntentId: prepared.settlementIntentId, orderId: prepared.orderId, orderRef: prepared.orderId, clientId: f.client,
    amountMinor: 200, currency: "XXX", mode: "subscription" as const, flow: "off_session" as const,
    customerRef: "cus_primary", paymentMethodRef: primary, recurringModel: null, payer: null });
  async function state() {
    return (await env.owner.query(`SELECT jsonb_build_array(
      (SELECT to_jsonb(i) FROM public.commerce_settlement_intents i WHERE id=$1),
      (SELECT to_jsonb(o) FROM public.subscription_renewal_operations o WHERE id=$2),
      (SELECT jsonb_agg(to_jsonb(a) ORDER BY id) FROM public.payment_provider_attempts a WHERE settlement_intent_id=$1),
      (SELECT jsonb_agg(to_jsonb(r) ORDER BY scope,idempotency_key) FROM public.payment_provider_receipts r WHERE metadata->>'paymentIntentId'=$1::text),
      (SELECT jsonb_agg(to_jsonb(o)) FROM public.subscription_retry_obligations o WHERE renewal_operation_id=$2)) AS value`,
    [prepared.settlementIntentId, f.operation])).rows[0].value;
  }
  beforeEach(async () => {
    f = await renewalFixture(env.owner, 10, 1, randomUUID(), true, channel ?? rail.provider); primary = `pm_review_${f.subscription}`;
    await createPostgresPaymentMethodStore(env.runtime).upsert({ key: `review-method:${f.subscription}`, clientId: f.client,
      subscriptionId: f.subscription, provider: rail.provider, methodKind: "card", customer: "cus_primary", reference: primary,
      mandate: null, status: "active", active: true, expiresAt: null, consent: {}, payload: {} });
    await call(env.runtime, "fulfillment_reserve_subscription_renewal", [f.operation, f.token, 900, AT]);
    prepared = await call(env.runtime, "commerce_prepare_subscription_renewal", [f.operation, f.token, AT]);
    namedRefusals.length = 0;
    local = createPostgresProviderPaymentRail({ executor: env.runtime, adapter: rail.adapter, mode: rail.mode, truth,
      resolveMethodOwner: async () => null, resolveSavedMethodOwner: async () => null,
      composeWebhook: (event, control) => selected.composeWebhook(event, { ...control, async applyPaymentResult(request: Parameters<NonNullable<typeof control.applyPaymentResult>>[0]) {
        try { return await control.applyPaymentResult!(request); }
        catch (error) { namedRefusals.push((error as Error).message); throw error; }
      } }) });
    selected = compose();
  });
  describe.each([
    { kind: "inactive", reason: "payment_method_revoked" },
    { kind: "unrecorded", reason: "missing_provider_method_ref" },
    { kind: "foreign", reason: "payment_method_cross_client" },
    { kind: "customer", reason: "payment_method_invalid" },
  ])("addressed method $kind", ({ kind, reason }) => {
    let request: ReturnType<typeof input>;
    beforeEach(async () => {
      request = input();
      if (kind === "inactive") {
        const old = await createPostgresPaymentMethodStore(env.runtime).read(rail.provider, primary);
        await createPostgresPaymentMethodStore(env.runtime).upsert({ key: `replacement:${f.subscription}`, clientId: f.client,
          subscriptionId: f.subscription, provider: rail.provider, methodKind: "card", customer: "cus_primary", reference: `${primary}_new`,
          mandate: null, status: "active", active: true, expiresAt: null, consent: {}, payload: {} });
        await call(env.runtime, "payment_method_ref_deactivate", [`deactivate:${f.subscription}`, old!.id, "replaced", {}]);
      } else if (kind === "unrecorded") request.paymentMethodRef = `${primary}_absent`;
      else if (kind === "foreign") request.paymentMethodRef = "pm_replacement";
      else request.customerRef = "cus_wrong";
    });
    it("refuses before admission, mutation or provider I/O", async () => {
      const before = await state(), calls = requests.length;
      await expect(selected.rail.execute(request)).rejects.toThrow(reason);
      expect(requests).toHaveLength(calls); expect(await state()).toEqual(before);
    });
  });
  describe("original renewal without a recorded ref", () => {
    beforeEach(async () => { await env.owner.query("DELETE FROM public.payment_method_refs WHERE subscription_id=$1", [f.subscription]); });
    it("preserves the original dispatch path without inferring a recorded row", async () => {
      fake.enqueue("create", { kind: "success", value: { ...payment(`pi_${f.operation}`, "processing"), payment_method: primary } });
      expect(await selected.rail.execute(input())).toMatchObject({ status: "pending" });
      expect(requests.at(-1)).toMatchObject({ paymentMethod: primary, customer: "cus_primary" });
      expect((await env.owner.query("SELECT count(*)::int n FROM public.payment_method_refs WHERE subscription_id=$1", [f.subscription])).rows[0].n).toBe(0);
    });
  });
  describe("untimestamped native ingress", () => {
    let event: ReturnType<typeof signed>;
    beforeEach(async () => {
      await local.control.createIntent({ idempotencyKey: `${f.identity}:provider-intent`, targetKind: "subscription_cycle",
        orderId: prepared.orderId, subscriptionId: f.subscription,
        subscriptionCycleId: (await env.owner.query("SELECT subscription_cycle_id FROM public.commerce_orders WHERE id=$1", [prepared.orderId])).rows[0].subscription_cycle_id,
        amountMinor: 200, currency: "XXX", metadata: {}, channelKey: rail.provider, at: AT });
      event = signed("payment_intent.succeeded", { id: `pi_${f.operation}`, amount: 200, amount_received: 200,
        currency: "xxx", metadata: { paymentIntentId: prepared.settlementIntentId } }, `evt_${f.operation}`, null);
    });
    it("keeps native source and returned occurrence absent across receipt-time redelivery", async () => {
      expect(await local.ingress.receive(event)).toMatchObject({ status: 200 });
      const row = (await env.owner.query("SELECT * FROM public.payment_provider_attempt_evidence WHERE provider_event_id=$1", [`evt_${f.operation}`])).rows[0];
      expect(row.source_evidence.observedAt).toBeNull();
      expect(row.payload.openlupReceipt.receivedAt).toBe(event.receivedAt);
      const replay = await createPostgresPaymentWebhookControlPort(env.runtime, truth).ingestPaymentEvent({
        provider: rail.provider, providerEventId: row.provider_event_id, eventType: "payment.succeeded", providerPaymentId: row.provider_payment_id,
        paymentIntentId: prepared.settlementIntentId, amountMinor: 200, currency: "XXX", rawPayload: row.payload,
        occurredAt: new Date(Date.parse(event.receivedAt) + 60_000).toISOString() });
      expect(replay).toMatchObject({ replayed: true }); expect(replay.occurredAt).toBeUndefined();
      expect((await env.owner.query("SELECT source_evidence FROM public.payment_provider_attempt_evidence WHERE id=$1", [row.id])).rows[0].source_evidence).toEqual(row.source_evidence);
    });
  });
  async function refuseRenewal(source: string, code: string | null) {
    const remoteId = `pi_${f.operation}`;
    const before = requests.length;
    if (source === "direct") {
      declineCode = code;
      try { expect(await selected.rail.execute(input())).toMatchObject({ status: "failed" }); }
      finally { declineCode = null; }
    } else {
      fake.enqueue("create", { kind: "success", value: { ...payment(remoteId, "processing"), payment_method: primary } });
      await selected.rail.execute(input());
      const event = signed("payment_intent.payment_failed", { id: remoteId, amount: 200, currency: "xxx",
        metadata: { paymentIntentId: prepared.settlementIntentId }, last_payment_error: { code: "card_declined", decline_code: code ?? undefined } });
      expect(await local.ingress.receive(event)).toMatchObject({ status: 200 });
      expect(await local.ingress.receive(event)).toMatchObject({ status: 200, data: { replayed: true } });
    }
    const decision = async () => (await env.runtime.query(`SELECT o.retry_attempt,
      public.subscription_retry_decision(o.id,now()) AS decision FROM public.subscription_retry_obligations o
      JOIN public.subscription_retry_receipts r ON r.obligation_id=o.id AND r.kind='failure'
      WHERE o.renewal_operation_id=$1 AND r.attempt_sequence=o.attempt_sequence`, [f.operation])).rows;
    return { before, remoteId, decision };
  }

  it.each([
    ["payment_intent.succeeded", "before execution"],
    ["payment_intent.payment_failed", "before execution"],
    ["payment_intent.payment_failed", "after the outer authority check"],
    ["method revocation", "after the outer authority check"],
  ])("stops a prepared dispatch when %s arrives %s", async (eventType, timing) => {
      const { before, remoteId } = await refuseRenewal("webhook", "insufficient_funds");
      const store = createPostgresRetryStore(env.runtime);
      const due = (await store.read(f.operation))!.nextRetryAt!;
      const retry = { ...input(), executionIdempotencyKey: randomUUID(), externalIdempotencyKey: randomUUID() };
      await store.prepare(f.operation, retry.executionIdempotencyKey, {
        paymentIntentId: retry.paymentIntentId, orderRef: retry.orderRef, amountMinor: retry.amountMinor,
        currency: retry.currency, idempotencyKey: retry.executionIdempotencyKey, providerIdempotencyKey: retry.externalIdempotencyKey,
        providerRequestFingerprint: retry.requestFingerprint, paymentMethodRef: primary,
      }, due);
      const late = signed(eventType, { id: remoteId, amount: 200, currency: "xxx",
        metadata: { paymentIntentId: prepared.settlementIntentId },
        ...(eventType === "payment_intent.succeeded" ? { amount_received: 200 }
          : { last_payment_error: { code: "card_declined", decline_code: "stolen_card" } }) });
      const deliver = async () => {
        if (eventType === "method revocation") {
          const method = await createPostgresPaymentMethodStore(env.runtime).read(rail.provider, primary);
          await call(env.runtime, "payment_method_ref_deactivate", [`deactivate:${f.subscription}`, method!.id, "revoked", {}]);
        } else {
          expect(await local.ingress.receive(late)).toMatchObject({ status: 200 });
        }
      };
      if (timing === "before execution") {
        await deliver();
        await expect(selected.retryPayments.execute(retry)).rejects.toThrow(/subscription_retry_recovery_not_authorized|subscription_renewal_provider_result_required/);
      } else {
        let entered = false;
        const competing = compose({ ...local, async execute(request) {
          entered = true;
          await deliver();
          return local.execute(request);
        } });
        await expect(competing.retryPayments.execute(retry)).rejects.toThrow("subscription_retry_recovery_not_authorized");
        expect(entered).toBe(true);
        expect((await env.owner.query("SELECT id FROM public.payment_provider_attempts WHERE settlement_intent_id=$1",
          [retry.paymentIntentId])).rows).toHaveLength(1);
      }
      expect(requests).toHaveLength(before + 1);
    },
  );

  it.each([
    { declineEvidence: "attempt_code:104" },
    { providerErrorCodes: ["payment_intent_action_required", "try_again_later"] },
    { failureEvidence: { refusalVerified: true, code: "payment_intent_mandate_invalid", adviceCode: "try_again_later" } },
  ])("rechecks historical execution evidence %o on selection and prepared dispatch", async payload => {
    const { before, decision } = await refuseRenewal("direct", "insufficient_funds");
    const store = createPostgresRetryStore(env.runtime);
    const due = (await store.read(f.operation))!.nextRetryAt!;
    const retry = { ...input(), executionIdempotencyKey: randomUUID(), externalIdempotencyKey: randomUUID() };
    const original = (await env.owner.query("SELECT response_payload FROM public.payment_provider_attempts WHERE settlement_intent_id=$1",
      [retry.paymentIntentId])).rows[0].response_payload;
    const replace = (value: unknown) => env.owner.query(
      "UPDATE public.payment_provider_attempts SET response_payload=$2 WHERE settlement_intent_id=$1", [retry.paymentIntentId, value]);
    await replace({ ...original, ...payload });
    expect(await decision()).toEqual([{ retry_attempt: 1, decision: { route: "reconcile", reconcileReason: "failure_evidence_inconsistent" } }]);
    expect((await store.candidates(500, due)).some(row => row.operationId === f.operation)).toBe(false);
    await replace(original);
    await store.prepare(f.operation, retry.executionIdempotencyKey, {
      paymentIntentId: retry.paymentIntentId, orderRef: retry.orderRef, amountMinor: retry.amountMinor,
      currency: retry.currency, idempotencyKey: retry.executionIdempotencyKey, providerIdempotencyKey: retry.externalIdempotencyKey,
      providerRequestFingerprint: retry.requestFingerprint, paymentMethodRef: primary,
    }, due);
    const competing = compose({ ...local, async execute(request) {
      await replace({ ...original, ...payload });
      return local.execute(request);
    } });
    await expect(competing.retryPayments.execute(retry)).rejects.toThrow("subscription_retry_recovery_not_authorized");
    expect((await env.owner.query("SELECT id FROM public.payment_provider_attempts WHERE settlement_intent_id=$1",
      [retry.paymentIntentId])).rows).toHaveLength(1);
    expect(requests).toHaveLength(before + 1);
  });

  it.each([
    ["direct", "unmapped_decline", "indeterminate", "unclassified", false],
    ["webhook", "unmapped_decline", "indeterminate", "unclassified", false],
    ["webhook", null, "indeterminate", "unclassified", false],
    ["direct", "insufficient_funds", "soft_retryable", "transient", true],
    ["webhook", "insufficient_funds", "soft_retryable", "transient", true],
    ["direct", "authentication_required", "sca_required", "confirmation", false],
    ["webhook", "authentication_required", "sca_required", "confirmation", false],
    ["webhook", "incorrect_cvc", "fix_and_retry_customer_action", "method", false],
  ] as const)("checks due admission after %s decline %s", async (source, code, failureClass, cause, allowed) => {
    const { before, decision } = await refuseRenewal(source, code);
    expect(await decision()).toEqual([{ retry_attempt: 1, decision: { route: allowed ? "retry" : "customer", failureClass } }]);
    expect((await recoveryPage()).obligations.find(item => item.operationId === f.operation)?.cause).toBe(cause);
    const store = createPostgresRetryStore(env.runtime);
    const obligation = await store.read(f.operation);
    expect(obligation).toMatchObject({ state: "waiting", nextRetryAt: allowed ? expect.any(String) : null });
    const due = Date.parse(obligation!.nextRetryAt ?? obligation!.occurredAt);
    if (!allowed) {
      // A stale timer from a previous installation cannot authorize a dispatch.
      await env.owner.query("UPDATE public.subscription_retry_obligations SET next_retry_at=$2 WHERE renewal_operation_id=$1",
        [f.operation, new Date(due).toISOString()]);
    }
    const early = new Date(due - 1000).toISOString(), after = new Date(due + 1000).toISOString();
    const listed = async (at: string) => (await store.candidates(500, at)).some(item => item.operationId === f.operation);
    const retry = { ...input(), executionIdempotencyKey: randomUUID(), externalIdempotencyKey: randomUUID() };
    const prepare = (at: string) => store.prepare(f.operation, retry.executionIdempotencyKey, {
      paymentIntentId: retry.paymentIntentId, orderRef: retry.orderRef, amountMinor: retry.amountMinor,
      currency: retry.currency, idempotencyKey: retry.executionIdempotencyKey, providerIdempotencyKey: retry.externalIdempotencyKey,
      providerRequestFingerprint: retry.requestFingerprint, paymentMethodRef: primary,
    }, at);
    const waiting = await state();
    expect(await listed(early)).toBe(false);
    await expect(prepare(early)).rejects.toThrow("subscription_retry_not_due_or_ambiguous");
    expect(await state()).toEqual(waiting);
    expect(await listed(after)).toBe(allowed);
    expect(requests).toHaveLength(before + 1);
    if (!allowed) {
      await expect(prepare(after)).rejects.toThrow("subscription_retry_recovery_not_authorized");
      expect(await state()).toEqual(waiting);
      expect(requests).toHaveLength(before + 1);
      return;
    }
    // A verified, retryable refusal still permits exactly one preparation.
    const receipts = await Promise.all([prepare(after), prepare(after)]);
    expect(receipts).toEqual(expect.arrayContaining([
      expect.objectContaining({ execute: true, replayed: false, settlementIntentId: prepared.settlementIntentId }),
      expect.objectContaining({ execute: false, replayed: true, settlementIntentId: prepared.settlementIntentId }),
    ]));
    const previousTime = time;
    time = after;
    declineCode = "insufficient_funds";
    try { expect(await selected.retryPayments.execute(retry)).toMatchObject({ status: "failed" }); }
    finally { declineCode = null; time = previousTime; }
    expect(requests).toHaveLength(before + 2);
    expect(requests.at(-1)).toMatchObject({ key: retry.externalIdempotencyKey, paymentMethod: primary, offSession: true });
    expect(await decision()).toEqual([{ retry_attempt: 2, decision: { route: "retry", failureClass: "soft_retryable" } }]);
  });

  it.each([
    ["direct", "insufficient_funds", "retry", "soft_retryable"],
    ["webhook", "insufficient_funds", "retry", "soft_retryable"],
    ["direct", "stolen_card", "customer", "hard_do_not_retry"],
    ["webhook", "stolen_card", "customer", "hard_do_not_retry"],
  ])("keeps one obligation and the same decision after %s refusal %s", async (source, code, route, failureClass) => {
    const { remoteId, before, decision } = await refuseRenewal(source, code);
    expect(await decision()).toEqual([{ retry_attempt: 1, decision: { route, failureClass } }]);
    const original = async () => (await recoveryPage()).obligations.find(item => item.operationId === f.operation);
    expect(await original()).toMatchObject({ cause: route === "retry" ? "transient" : "final", amountMinor: "200", ageSeconds: expect.any(Number) });
    expect(requests).toHaveLength(before + 1);
    if (source === "direct" && route === "customer") {
      await env.owner.query("UPDATE public.payment_provider_attempts SET request_payload=request_payload-'paymentMethodRef' WHERE settlement_intent_id=$1", [prepared.settlementIntentId]);
      expect(await decision()).toEqual([{ retry_attempt: 1, decision: { route: "reconcile", reconcileReason: "refused_method_unknown" } }]);
    } else if (source === "webhook" && route === "retry") {
      await env.owner.query(`UPDATE public.payment_provider_attempt_evidence SET payload=payload#-'{openlupEvidence,fingerprint}'
        WHERE settlement_intent_id=$1 AND provider_payment_id=$2`, [prepared.settlementIntentId, remoteId]);
      expect((await original())?.cause).toBe("unclassified");
      await env.owner.query(`UPDATE public.payment_provider_attempt_evidence
        SET payload=jsonb_set(payload,'{openlupEvidence,fingerprint}',to_jsonb(event_fingerprint))
        WHERE settlement_intent_id=$1 AND provider_payment_id=$2`, [prepared.settlementIntentId, remoteId]);
      expect(await decision()).toEqual([{ retry_attempt: 1, decision: { route, failureClass } }]);
      const conflict = signed("payment_intent.payment_failed", { id: remoteId, amount: 200, currency: "xxx",
        metadata: { paymentIntentId: prepared.settlementIntentId }, last_payment_error: { code: "card_declined", decline_code: "stolen_card" } });
      expect(await local.ingress.receive(conflict)).toMatchObject({ status: 200 });
      expect(await decision()).toEqual([{ retry_attempt: 1, decision: { route: "reconcile", reconcileReason: "failure_evidence_inconsistent" } }]);
    }
    if (source === "webhook") {
      const o = await call(env.owner, "subscription_retry_read", [f.operation]);
      const reference = `pm_new_${f.subscription}`, methods = createPostgresPaymentMethodStore(env.runtime);
      const old = await methods.read(rail.provider, primary);
      const replacement = await methods.upsert({ key: randomUUID(), clientId: f.client, subscriptionId: f.subscription,
        provider: rail.provider, methodKind: "card", customer: "cus_primary", reference, mandate: null, status: "active",
        active: true, expiresAt: null, consent: { recoveryCaseId: o.case_id }, payload: {} });
      const hash = randomUUID().replaceAll("-", "").repeat(2);
      await env.owner.query("SELECT public.dunning_lifecycle_issue_recovery_token($1,$2,now()+interval '30 days')", [o.case_id, hash]);
      const token = (await env.owner.query("SELECT id FROM public.commerce_checkout_recovery_tokens WHERE token_hash=$1", [hash])).rows[0].id;
      const auth = await call(env.runtime, "subscription_retry_authorize_recovery", [f.operation, token, reference, replacement.id, time]);
      const retry = { ...input(), executionIdempotencyKey: randomUUID(), externalIdempotencyKey: randomUUID(), paymentMethodRef: reference };
      const request = { paymentIntentId: retry.paymentIntentId, orderRef: retry.orderRef, amountMinor: retry.amountMinor,
        currency: retry.currency, idempotencyKey: retry.executionIdempotencyKey, providerIdempotencyKey: retry.externalIdempotencyKey,
        providerRequestFingerprint: retry.requestFingerprint, paymentMethodRef: reference };
      const store = createPostgresRetryStore(env.runtime);
      const schedule = () => call(env.runtime, "subscription_retry_schedule_recovery", [f.operation, randomUUID(), auth.id, time]);
      if (route === "retry") {
        // A fresh method cannot settle contradictory observations of the failed attempt.
        const snapshot = async () => ({ payment: await state(), recovery: (await env.owner.query(`SELECT
          to_jsonb(c) AS dunning, to_jsonb(a) AS authority, to_jsonb(m) AS method,
          (SELECT count(*) FROM public.subscription_events WHERE subscription_id=c.subscription_id) AS events
          FROM public.subscription_dunning_cases c JOIN public.payment_method_recovery_authorities a ON a.case_id=c.id
          LEFT JOIN public.subscription_method_states m ON m.subscription_id=c.subscription_id
          WHERE c.id=$1 AND a.id=$2`, [o.case_id, auth.id])).rows });
        const bound = await snapshot();
        expect(bound.recovery).toMatchObject([{ authority: { used_at: expect.any(String), scheduled_at: null } }]);
        const refused = { scheduled: false, reason: "recovery_reconciliation_required" };
        expect(await methods.schedule(o.case_id, reference, time)).toEqual(refused);
        expect(await snapshot()).toEqual(bound);
        expect(await schedule()).toEqual(refused);
        expect(await snapshot()).toEqual(bound);
        expect(await decision()).toEqual([{ retry_attempt: 1, decision: { route: "reconcile", reconcileReason: "failure_evidence_inconsistent" } }]);
        const due = new Date(Date.parse((await store.read(f.operation))!.nextRetryAt!) + 1000).toISOString();
        expect((await store.candidates(500, due)).some(row => row.operationId === f.operation)).toBe(false);
        await expect(store.prepare(f.operation, retry.executionIdempotencyKey, request, due))
          .rejects.toThrow("subscription_retry_recovery_not_authorized");
        expect(await snapshot()).toEqual(bound);
        expect(requests).toHaveLength(before + 1);
        return;
      }
      expect(await schedule()).toMatchObject({ scheduled: true });
      time = new Date(Date.parse((await store.read(f.operation))!.nextRetryAt!) + 1000).toISOString();
      await store.prepare(f.operation, retry.executionIdempotencyKey, request, time);
      declineCode = "insufficient_funds";
      try { expect(await selected.retryPayments.execute(retry)).toMatchObject({ status: "failed" }); }
      finally { declineCode = null; }
      expect(await decision()).toEqual([{ retry_attempt: 2, decision: { route: "retry", failureClass: "soft_retryable" } }]);
      expect((await original())?.cause).toBe("final");
      await call(env.runtime, "payment_method_ref_switch_active", [randomUUID(), old!.id, f.subscription]);
      expect(await decision()).toEqual([{ retry_attempt: 2, decision: { route: "customer", methodUnavailable: true, failureClass: "soft_retryable" } }]);
      const due = new Date(Date.parse((await store.read(f.operation))!.nextRetryAt!) + 1000).toISOString();
      await expect(store.prepare(f.operation, randomUUID(), { ...request, idempotencyKey: randomUUID(),
        providerIdempotencyKey: randomUUID(), paymentMethodRef: primary }, due)).rejects.toThrow("subscription_retry_recovery_not_authorized");
      expect(requests).toHaveLength(before + 2);
      // Corrupt only the now-historical event on this disposable owner connection.
      await env.owner.query(`UPDATE public.payment_provider_attempt_evidence SET provider_payment_id='other'
        WHERE settlement_intent_id=$1 AND provider_payment_id=$2`, [prepared.settlementIntentId, remoteId]);
      expect(await decision()).toEqual([{ retry_attempt: 2, decision: { route: "reconcile", reconcileReason: "failure_evidence_inconsistent" } }]);
      expect((await original())?.cause).toBe("unclassified");
    }
  });
  describe("a channel that is not named after its provider", () => {
    beforeAll(() => { channel = "online"; });
    afterAll(() => { channel = undefined; });
    const reference = () => `pi_${f.operation}`;
    const booked = async () => {
      const [intent, operation] = await state();
      return { intent: intent.status, operation: operation.state, reference: operation.external_attempt_ref };
    };
    const settled = () => ({ intent: "settled", operation: "succeeded", reference: reference() });

    it("books the signed success of a payment whose reply was lost", async () => {
      fake.enqueue("create", { kind: "timeout-after-dispatch" });
      await expect(selected.rail.execute(input())).rejects.toThrow("timeout-after-dispatch");
      expect(await local.ingress.receive(signed("payment_intent.succeeded", { id: reference(), amount: 200, amount_received: 200,
        currency: "xxx", metadata: { paymentIntentId: prepared.settlementIntentId } }))).toMatchObject({ status: 200 });
      expect(await booked()).toEqual(settled());
    });
    it("adds the payment that a stopped process never saved, and the settle job books it", async () => {
      const read = async () => ({ intent: { ...payment(reference(), "succeeded"), amount_received: 200 },
        localIntentId: prepared.settlementIntentId, chargedAt: Math.floor(Date.parse(AT) / 1000) });
      const adapter = createStripePaymentAdapter({ client: { ownAccountRef,
        createPaymentIntent: async () => { throw new Error("The settle job must not charge"); },
        retrievePaymentIntent: async () => (await read()).intent, retrievePaymentIntentForRecovery: read },
      mode: "test", supportedCurrencies: ["XXX"], webhookSigningSecrets: [secret] });
      const settle = createPostgresProviderRenewalSettle({ ...parts({ ...local, adapter } as typeof local), search: async () => [reference()],
        now: () => new Date(Date.parse(AT) + 3_600_000).toISOString(),
        reconciliationFor: db => createPostgresPaymentProviderReconciliationPort(db, truth) });
      expect(await settle.settlePayments()).toMatchObject({ asked: 1, paid: 1, failures: [] });
      expect(await booked()).toEqual(settled());
      // The key that the store records for it is the one of its channel.
      expect((await state())[2]).toMatchObject([{ request_payload: { providerIdempotencyKey: `${f.identity}:online` } }]);
    });
  });
  describe("a payment that an operator found at the provider", () => {
    type Found = Awaited<ReturnType<NonNullable<StripePaymentAdapterConfig["client"]["retrievePaymentIntentForRecovery"]>>>;
    let answer: Found | Error, reads: number, duringRead: (() => Promise<unknown>) | undefined;
    const found = (over: Partial<Found["intent"]> = {}, facts: Partial<Omit<Found, "intent">> = {}): Found => ({
      intent: { ...payment(`pi_${f.operation}`, "succeeded"), amount_received: 200, ...over },
      localIntentId: prepared.settlementIntentId, chargedAt: Math.floor(Date.parse(time) / 1000), ...facts });
    /** `facts: false` is a card client that has only the ordinary read. */
    const adapterFor = (facts = true) => {
      const read = async () => {
        reads += 1; await duringRead?.();
        if (answer instanceof Error) throw answer;
        return answer;
      };
      return createStripePaymentAdapter({ client: { ownAccountRef,
        createPaymentIntent: async () => { throw new Error("The command must not charge"); },
        retrievePaymentIntent: async () => { if (facts) throw new Error("One read is enough"); return (await read()).intent; },
        ...(facts ? { retrievePaymentIntentForRecovery: read } : {}) },
      mode: "test", supportedCurrencies: ["XXX"], webhookSigningSecrets: [secret] });
    };
    const record = (over: { reference?: string; operator?: string; facts?: boolean } = {}) => createPostgresProviderRenewalPaymentRecorder({
      ...parts({ ...local, adapter: adapterFor(over.facts) } as typeof local),
      reconciliationFor: db => createPostgresPaymentProviderReconciliationPort(db, truth),
    }).recordProviderPayment({ operationId: f.operation, providerPaymentRef: over.reference ?? `pi_${f.operation}`, operator: over.operator ?? "Example", reason: "Case 42" });
    const refusedAs = (reason: string) => ({ kind: "refused", reason });
    const audits = async () => (await env.owner.query(`SELECT payload->>'operator' AS operator, payload->>'stored' AS stored
      FROM public.payment_provider_reconciliation_runs WHERE payload->>'renewalOperationId'=$1 ORDER BY created_at,id`, [f.operation])).rows;
    const recovery = async () => (await env.owner.query(`SELECT o.state, o.next_retry_at AS retry, c.next_retry_at AS "caseRetry", c.status,
        (SELECT count(*)::int FROM public.subscription_dunning_notifications n WHERE n.case_id=c.id) AS notices, s.status AS subscription
      FROM public.subscription_retry_obligations o JOIN public.subscriptions s ON s.id=o.subscription_id
      LEFT JOIN public.subscription_dunning_cases c ON c.id=o.case_id WHERE o.renewal_operation_id=$1`, [f.operation])).rows[0];
    /** What the retry worker does with this renewal when its retry is due, or a year later when it has no date. It returns the number of charges. */
    const workerCharges = async () => {
      const before = requests.length, store = createPostgresRetryStore(env.runtime), previous = time;
      const due = (await store.read(f.operation))!.nextRetryAt;
      time = new Date(due ? Date.parse(due) + 1000 : Date.parse(time) + 365 * 86_400_000).toISOString();
      try {
        if (!(await store.candidates(500, time)).some(item => item.operationId === f.operation)) return 0;
        const retry = { ...input(), executionIdempotencyKey: randomUUID(), externalIdempotencyKey: randomUUID() };
        await store.prepare(f.operation, retry.executionIdempotencyKey, { paymentIntentId: retry.paymentIntentId, orderRef: retry.orderRef,
          amountMinor: retry.amountMinor, currency: retry.currency, idempotencyKey: retry.executionIdempotencyKey,
          providerIdempotencyKey: retry.externalIdempotencyKey, providerRequestFingerprint: retry.requestFingerprint, paymentMethodRef: primary }, time);
        fake.enqueue("create", { kind: "success", value: { ...payment(`pi_second_${f.operation}`, "processing"), payment_method: primary } });
        await selected.retryPayments.execute(retry);
        return requests.length - before;
      } finally { time = previous; }
    };
    /** The run asked for the payment and ended before it saved the provider's reference. */
    const lose = async () => {
      await local.control.createIntent({ idempotencyKey: `${f.identity}:provider-intent`, targetKind: "subscription_cycle",
        orderId: prepared.orderId, subscriptionId: f.subscription,
        subscriptionCycleId: (await env.owner.query("SELECT subscription_cycle_id FROM public.commerce_orders WHERE id=$1", [prepared.orderId])).rows[0].subscription_cycle_id,
        amountMinor: 200, currency: "XXX", metadata: {}, channelKey: rail.provider, at: AT });
      await local.control.prepareProviderAttempt({ idempotencyKey: `lost:${f.operation}`, paymentIntentId: prepared.settlementIntentId,
        provider: rail.provider, providerIdempotencyKey: `lost-provider:${f.operation}`, providerRequestFingerprint: f.fingerprint,
        providerFlow: "off_session_payment", paymentMethodRef: primary, requestPayload: {} });
    };
    const settled = async () => { const now = await state(); return { intent: now[0].status, operation: now[1].state, reference: now[1].external_attempt_ref }; };
    beforeEach(() => { answer = found(); reads = 0; duringRead = undefined; });

    it("settles a paid renewal once from one read, and a repeat asks nobody", async () => {
      await lose();
      expect(await record()).toEqual({ kind: "recorded", result: "succeeded", replayed: false });
      expect(await settled()).toEqual({ intent: "settled", operation: "succeeded", reference: `pi_${f.operation}` });
      expect(await audits()).toEqual([{ operator: "Example", stored: "succeeded" }]);
      const after = await state();
      expect(await record({ operator: "Second" })).toEqual({ kind: "recorded", result: "succeeded", replayed: true });
      expect(await record({ reference: "pi_other" })).toEqual(refusedAs("already_settled"));
      expect(reads).toBe(1); expect(await state()).toEqual(after); expect(await audits()).toHaveLength(1);
      // The provider's own event for the same payment changes nothing.
      expect(await local.ingress.receive(signed("payment_intent.succeeded", { id: `pi_${f.operation}`, amount: 200, amount_received: 200,
        currency: "xxx", metadata: { paymentIntentId: prepared.settlementIntentId } }))).toMatchObject({ status: 200 });
      expect(await settled()).toMatchObject({ intent: "settled", operation: "succeeded" });
    });
    it.each<[string, () => Found | Error, string, boolean?]>([
      ["payment of another renewal with the same price", () => found({}, { localIntentId: randomUUID() }), "provider_payment_mismatch"],
      ["record that names no order", () => found({}, { localIntentId: null }), "provider_payment_unproven"],
      ["client without the recovery read", () => found(), "provider_payment_unproven", false],
      ["other amount", () => found({ amount: 201, amount_received: 201 }), "provider_money_mismatch"],
      ["other currency", () => found({ currency: "xxy" }), "provider_money_mismatch"],
      ["part of the money", () => found({ amount_received: 100 }), "provider_capture_review"],
      ["captured amount that the provider does not give", () => found({ amount_received: null }), "provider_capture_review"],
      ["other payment in the answer", () => found({ id: "pi_other" }), "provider_payment_mismatch"],
      ["failed read", () => new Error("synthetic outage"), "provider_result_unknown"],
      ["refused payment", () => found({ status: "requires_payment_method", amount_received: 0, last_payment_error: { code: "card_declined" } }), "refusal_not_supported_yet"],
      ["cancelled payment", () => found({ status: "canceled", amount_received: 0 }, { chargedAt: null }), "refusal_not_supported_yet"],
    ])("writes nothing for a %s", async (_name, given, reason, facts) => {
      await lose();
      const before = await state();
      answer = given();
      expect(await record({ facts })).toEqual(refusedAs(reason));
      expect(await state()).toEqual(before); expect(await audits()).toEqual([]); expect(reads).toBe(1);
    });
    it.each([
      ["processing", "provider_processing"], ["requires_capture", "provider_processing"], ["requires_action", "provider_unfinished"],
    ])("keeps the reference of a payment that is %s, and the later result ends the case without a second command", async (status, reason) => {
      await lose();
      answer = found({ status, amount_received: 0 });
      expect(await record()).toEqual({ kind: "recorded", result: "pending", replayed: false, reason });
      expect(await settled()).toEqual({ intent: "created", operation: "attempt_prepared", reference: `pi_${f.operation}` });
      expect(await createPostgresRetryStore(env.runtime).read(f.operation)).toBeNull();
      if (status === "processing") {
        // No event comes. A later run reads the payment and closes the renewal.
        answer = found();
        const later = compose({ ...local, adapter: adapterFor() } as typeof local);
        expect(await later.rail.readOutcome({ settlementIntentId: prepared.settlementIntentId, orderId: prepared.orderId, subscriptionId: f.subscription,
          amountMinor: 200, currency: "XXX", externalAttemptRef: `pi_${f.operation}` })).toMatchObject({ status: "succeeded", disposition: "observed" });
      } else {
        expect(await local.ingress.receive(signed("payment_intent.succeeded", { id: `pi_${f.operation}`, amount: 200, amount_received: 200,
          currency: "xxx", metadata: { paymentIntentId: prepared.settlementIntentId } }))).toMatchObject({ status: 200 });
      }
      expect((await settled()).intent).toBe("settled");
    });
    it("closes a renewal whose run ended between the payment and the end of the renewal", async () => {
      await lose();
      answer = found({ status: "processing", amount_received: 0 });
      expect(await record()).toMatchObject({ result: "pending" });
      answer = found();
      await compose({ ...local, adapter: adapterFor() } as typeof local).rail.readOutcome({ settlementIntentId: prepared.settlementIntentId, orderId: prepared.orderId,
        subscriptionId: f.subscription, amountMinor: 200, currency: "XXX", externalAttemptRef: `pi_${f.operation}` });
      expect(await settled()).toMatchObject({ intent: "settled", operation: "attempt_prepared" });
      const asked = reads;
      expect(await record({ reference: "pi_other" })).toEqual(refusedAs("already_settled"));
      expect(await record({ operator: "Second" })).toEqual({ kind: "recorded", result: "succeeded", replayed: false });
      expect(await settled()).toEqual({ intent: "settled", operation: "succeeded", reference: `pi_${f.operation}` });
      expect(await audits()).toEqual([{ operator: "Example", stored: "pending" }, { operator: "Second", stored: "succeeded" }]);
      expect(await record()).toEqual({ kind: "recorded", result: "succeeded", replayed: true });
      expect(reads).toBe(asked);
    });
    it("changes nothing for the paid payment of a refused attempt after the subscription was paused", async () => {
      await refuseRenewal("webhook", "insufficient_funds");
      const care = configurations.supplements!.renewal.subscriptionCare, actorId = randomUUID();
      await createPostgresSubscriptionCommandStore({ lifecycleTerms: care.terms, withTransaction: transaction,
        admitSubscriptionCommand: facts => admitCareCommand(care, facts) }).apply({ actorId, clientId: f.client, idempotencyKey: `operator:${randomUUID()}`,
        subscriptionId: f.subscription, now: new Date().toISOString(), action: "pause",
        payload: { actorKind: "operator", operatorId: actorId, reason: "Case 42", pausePreset: "indefinite" } });
      const before = [await state(), await recovery()];
      expect(await record()).toEqual(refusedAs("payment_not_recordable"));
      expect([await state(), await recovery()]).toEqual(before); expect(await audits()).toEqual([]);
    });
    it("records a refusal event after a pending answer as an ordinary refusal", async () => {
      await lose();
      answer = found({ status: "processing", amount_received: 0 });
      expect(await record()).toMatchObject({ result: "pending" });
      expect(await local.ingress.receive(signed("payment_intent.payment_failed", { id: `pi_${f.operation}`, amount: 200, currency: "xxx",
        metadata: { paymentIntentId: prepared.settlementIntentId }, last_payment_error: { code: "card_declined", decline_code: "insufficient_funds" } }))).toMatchObject({ status: 200 });
      expect(await recovery()).toMatchObject({ state: "waiting", retry: expect.any(Date), status: "open", notices: expect.any(Number) });
    });
    it("invents no time for a paid answer without one, and a second person can finish it", async () => {
      await lose();
      answer = found({}, { chargedAt: null });
      expect(await record()).toEqual({ kind: "recorded", result: "pending", replayed: false, reason: "provider_time_missing" });
      expect(await record({ reference: "pi_other" })).toEqual(refusedAs("another_reference_saved"));
      answer = found();
      expect(await record({ operator: "Second" })).toEqual({ kind: "recorded", result: "succeeded", replayed: false });
      expect(await audits()).toEqual([{ operator: "Example", stored: "pending" }, { operator: "Second", stored: "succeeded" }]);
    });
    it.each<[string, Partial<Found["intent"]>, boolean]>([["is not finished", { status: "processing", amount_received: 0 }, false], ["has an earlier time", {}, true]])(
      "stores what the first read says when a second one would say something else (the payment %s)", async (_name, first, paid) => {
      await lose();
      const chargedAt = Math.floor(Date.parse(time) / 1000) - 60;
      answer = found(first, { chargedAt });
      duringRead = async () => { if (reads > 1) answer = found(); };
      expect(await record()).toMatchObject({ kind: "recorded", result: paid ? "succeeded" : "pending" });
      expect(await settled()).toMatchObject(paid ? { intent: "settled", operation: "succeeded" } : { intent: "created", operation: "attempt_prepared" });
      expect((await env.owner.query("SELECT occurred_at AS at FROM public.payment_truth_events WHERE settlement_intent_id=$1 AND outcome='captured'",
        [prepared.settlementIntentId])).rows).toEqual(paid ? [{ at: new Date(chargedAt * 1000) }] : []);
      expect(await audits()).toEqual([{ operator: "Example", stored: paid ? "succeeded" : "pending" }]);
    });
    it("changes nothing when the provider's event settles the renewal during the read", async () => {
      await lose();
      duringRead = () => local.ingress.receive(signed("payment_intent.succeeded", { id: `pi_${f.operation}`, amount: 200, amount_received: 200,
        currency: "xxx", metadata: { paymentIntentId: prepared.settlementIntentId } }));
      expect(await record()).toEqual(refusedAs("renewal_changed"));
      expect(await settled()).toMatchObject({ intent: "settled", operation: "succeeded" }); expect(await audits()).toEqual([]);
    });
    it("settles a late success after a refund event came first", async () => {
      await lose();
      await local.ingress.receive(signed("charge.refunded", { id: `ch_${f.operation}`, payment_intent: `pi_${f.operation}`, amount: 200, amount_refunded: 200,
        currency: "xxx", metadata: { paymentIntentId: prepared.settlementIntentId } }));
      expect(await record()).toEqual({ kind: "recorded", result: "succeeded", replayed: false });
      expect(await settled()).toMatchObject({ intent: "settled", operation: "succeeded" });
    });
    it("recovers a recorded refusal whose payment the provider has, and no retry charges again", async () => {
      await refuseRenewal("webhook", "insufficient_funds");
      expect(await recovery()).toMatchObject({ state: "waiting", retry: expect.any(Date) });
      expect(await record()).toEqual({ kind: "recorded", result: "succeeded", replayed: false });
      expect((await state())[0]).toMatchObject({ status: "settled" });
      expect(await recovery()).toMatchObject({ state: "recovered", status: "recovered" });
      expect(await workerCharges()).toBe(0);
      expect(await record()).toEqual({ kind: "recorded", result: "succeeded", replayed: true });
    });
    it("waits for the payer session to close before sending the promised retry", async () => {
      await refuseRenewal("direct", "insufficient_funds");
      const promised = await recovery(), payer = randomUUID();
      expect(promised).toMatchObject({ state: "waiting", retry: expect.any(Date), subscription: "active" });
      await env.owner.query(`INSERT INTO public.payment_provider_attempts
        (id,settlement_intent_id,payment_id,provider,idempotency_key,status,amount_minor,currency,request_payload)
        SELECT $2,settlement_intent_id,payment_id,provider,$2::uuid::text,'requires_action',amount_minor,currency,'{"providerFlow":"one_time_payment"}'
        FROM public.payment_provider_attempts WHERE settlement_intent_id=$1`, [prepared.settlementIntentId, payer]);
      expect(await workerCharges()).toBe(0);
      expect(await recovery()).toEqual(promised);
      await env.owner.query("UPDATE public.payment_provider_attempts SET status='expired' WHERE id=$1", [payer]);
      expect(await workerCharges()).toBe(1);
    });
    it("shows that the retry charges when nobody runs the command", async () => {
      await refuseRenewal("direct", "insufficient_funds");
      expect(await workerCharges()).toBe(1);
      expect(await record()).toEqual(refusedAs("payment_ambiguous")); expect(reads).toBe(0);
    });
    it.each([["insufficient_funds", false], ["insufficient_funds", true], ["expired_card", false], ["expired_card", true]] as const)(
      "changes nothing for a paid payment that the store cannot settle, and a pause ends the retry and the messages (%s, paused: %s)", async (code, paused) => {
      const dated = code === "insufficient_funds";
      await env.owner.query("UPDATE public.subscription_dunning_notifications SET status='skipped' WHERE status='queued'");
      await refuseRenewal("direct", code);
      const caseId = (await createPostgresRetryStore(env.runtime).read(f.operation))!.caseId;
      const mail = async () => (await env.owner.query(`SELECT notification_kind AS kind, status FROM public.subscription_dunning_notifications
        WHERE case_id=$1 AND recipient_kind='customer' ORDER BY notification_kind DESC`, [caseId])).rows;
      const links = async () => Number((await env.owner.query("SELECT count(*) AS n FROM public.commerce_checkout_recovery_tokens WHERE order_id=$1 AND revoked_at IS NULL", [prepared.orderId])).rows[0].n);
      const before = [await state(), await recovery(), await mail()];
      expect(before[1]).toMatchObject({ state: "waiting", retry: dated ? expect.any(Date) : null, status: "open" });
      const kinds = dated ? ["payment_failed"] : ["payment_failed", "payment_expired"];
      expect(before[2]).toEqual(kinds.map(kind => ({ kind, status: "queued" })));
      const reference = `pi_older_${f.operation}`;
      answer = found({ id: reference });
      expect(await record({ reference })).toEqual(refusedAs("payment_not_recordable"));
      expect([await state(), await recovery(), await mail()]).toEqual(before); expect(await audits()).toEqual([]);

      const config = configurations.supplements!, care = config.renewal.subscriptionCare, actorId = randomUUID();
      // The operator panel gives the same command and the same policy to this store.
      if (paused) expect(await createPostgresSubscriptionCommandStore({ lifecycleTerms: care.terms, withTransaction: transaction,
        admitSubscriptionCommand: facts => admitCareCommand(care, facts) }).apply({ actorId, clientId: f.client, idempotencyKey: `operator:${randomUUID()}`,
        subscriptionId: f.subscription, now: new Date().toISOString(), action: "pause",
        payload: { actorKind: "operator", operatorId: actorId, reason: "Case 42", pausePreset: "indefinite" } })).toMatchObject({ status: "applied", subscriptionStatus: "paused" });
      const directory = await mkdtemp(resolve(".context/scratch", "renewal-pause-"));
      const receipts = createPostgresTransactionalDeliveryStore({ connectionString: env.runtime.options.connectionString! });
      try {
        const host = createLifecycleNoticeHost({ config, publicOrigin: "http://localhost:4319", capture: createPrivateCapture(directory), receipts, withTransaction: transaction });
        await createPostgresLifecycleMessages({ ...host, reconcileChanges: true,
          async withSession(work) { const db = await env.runtime.connect(); try { return await work(db); } finally { db.release(); } } }).run(100);
      } finally { await receipts.close(); await rm(directory, { recursive: true, force: true }); }
      expect(await mail()).toEqual(kinds.map((kind, index) => ({ kind, status: !paused && index === kinds.length - 1 ? "sent" : "skipped" })));
      expect(await links()).toBe(paused ? 0 : 1);
      expect(await workerCharges()).toBe(dated && !paused ? 1 : 0);
    });
    it("changes nothing for the paid payment of a refused attempt when the provider gives no time", async () => {
      await refuseRenewal("webhook", "insufficient_funds");
      const before = [await state(), await recovery()];
      answer = found({}, { chargedAt: null });
      expect(await record()).toEqual(refusedAs("payment_not_recordable"));
      expect([await state(), await recovery()]).toEqual(before); expect(await audits()).toEqual([]);
    });
    it.each<[string, () => Found, string]>([
      ["names no order", () => found({}, { localIntentId: null }), "provider_payment_unproven"],
      ["names another order", () => found({}, { localIntentId: randomUUID() }), "provider_payment_mismatch"],
      ["has part of the money", () => found({ amount_received: 100 }), "provider_capture_review"],
      ["is not finished", () => found({ status: "processing", amount_received: 0 }), "provider_payment_unfinished"],
      ["failed without a saved attempt reference", () => found({ status: "requires_payment_method", amount_received: 0, last_payment_error: { code: "card_declined" } }), "refusal_not_supported_yet"],
    ])("leaves the retry as it is when the payment %s", async (_name, given, reason) => {
      await refuseRenewal("direct", "insufficient_funds");
      const before = [await state(), await recovery()];
      answer = given();
      expect(await record()).toEqual(refusedAs(reason));
      expect([await state(), await recovery()]).toEqual(before); expect(await audits()).toEqual([]);
    });
    it("replays a failed readback only for the refused attempt's own reference and refuses mismatched or unfinished refs", async () => {
      await refuseRenewal("webhook", "insufficient_funds");
      const before = [await state(), await recovery()];
      const failed = (id: string) => found({ id, status: "requires_payment_method", amount_received: 0, last_payment_error: { code: "card_declined" } });
      const other = `pi_other_${f.operation}`;
      answer = failed(`pi_${f.operation}`);
      expect(await record()).toEqual({ kind: "recorded", result: "failed", replayed: true });
      answer = failed(other);
      expect(await record({ reference: other })).toEqual(refusedAs("another_reference_saved"));
      answer = found({ id: other, status: "canceled", amount_received: 0 }, { chargedAt: null });
      expect(await record({ reference: other })).toEqual(refusedAs("another_reference_saved"));
      answer = found({ id: other, status: "processing", amount_received: 0 });
      expect(await record({ reference: other })).toEqual(refusedAs("provider_payment_unfinished"));
      answer = found({ id: `pi_${f.operation}`, status: "requires_action", amount_received: 0 });
      expect(await record()).toEqual(refusedAs("provider_payment_unfinished"));
      expect([await state(), await recovery()]).toEqual(before); expect(await audits()).toEqual([]);
    });
  });
  it("locks the exact prepared retry before applying interrupted SCA and refuses a switched active attempt", async () => {
    const initialRef = `pi_initial_${f.operation}`;
    fake.enqueue("create", { kind: "success", value: { ...payment(initialRef, "processing"), payment_method: primary } });
    await compose().rail.execute(input());
    const initial = (await local.readAttempt(prepared.settlementIntentId))!.paymentAttempt.id;
    const failure = signed("payment_intent.payment_failed", { id: initialRef, amount: 200, currency: "xxx",
      metadata: { paymentIntentId: prepared.settlementIntentId }, last_payment_error: { code: "card_declined", decline_code: "insufficient_funds" } });
    expect(await local.ingress.receive(failure)).toMatchObject({ status: 200 });
    const store = createPostgresRetryStore(env.runtime);
    const obligation = await store.read(f.operation);
    expect(obligation).toMatchObject({ state: "waiting", nextRetryAt: expect.any(String) });
    time = new Date(Date.parse(obligation!.nextRetryAt!) + 1000).toISOString();
    const retry = { ...input(), executionIdempotencyKey: `review-retry:${f.operation}`, externalIdempotencyKey: `review-retry-provider:${f.operation}` };
    const receipt = await store.prepare(f.operation, retry.executionIdempotencyKey, { paymentIntentId: retry.paymentIntentId,
      orderRef: retry.orderRef, amountMinor: retry.amountMinor, currency: retry.currency, idempotencyKey: retry.executionIdempotencyKey,
      providerIdempotencyKey: retry.externalIdempotencyKey, providerRequestFingerprint: retry.requestFingerprint,
      paymentMethodRef: retry.paymentMethodRef }, time);
    expect(receipt.execute).toBe(true);
    fake.enqueue("create", { kind: "success", value: { ...payment(`pi_retry_${f.operation}`, "requires_action"), payment_method: primary } });
    const interrupted = compose({ ...local, control: { ...local.control, async applyPaymentResult() { throw new Error("synthetic_before_retry_apply"); } } });
    await expect(interrupted.retryPayments.execute(retry)).rejects.toThrow("synthetic_before_retry_apply");
    const active = (await local.readAttempt(prepared.settlementIntentId))!.paymentAttempt.id;
    expect(active).not.toBe(initial);
    const calls = fake.calls.length;
    let duringSwitch: unknown;
    const setActive = (id: string) => env.owner.query("UPDATE public.payment_provider_states SET active_attempt_id=$2 WHERE id=$1",
      [prepared.settlementIntentId, id]);
    // Deliberate persisted pointer switch in this disposable database, after prefetched read and before the owner lock.
    const switchedTransaction: typeof transaction = async work => {
      await setActive(initial);
      duringSwitch = await state();
      return transaction(work);
    };
    const replay = { ...receipt, execute: false, replayed: true };
    try {
      expect(await compose(local, switchedTransaction).retryPayments.readOutcome(replay, f.snapshot as never))
        .toMatchObject({ status: "unknown", reason: "prepared_attempt_mismatch" });
      expect(await state()).toEqual(duringSwitch);
      expect((await local.readAttempt(prepared.settlementIntentId))!.paymentAttempt.id).toBe(initial);
    } finally { await setActive(active); }
    expect(await compose().retryPayments.readOutcome(replay, f.snapshot as never))
      .toMatchObject({ status: "failed", disposition: "observed", reason: "off_session_sca_required" });
    expect((await local.readAttempt(prepared.settlementIntentId))!.paymentAttempt).toMatchObject({ id: active, status: "failed" });
    expect(fake.calls).toHaveLength(calls);
  });
  describe("finalized SCA interruption", () => {
    beforeEach(async () => {
      fake.enqueue("create", { kind: "success", value: { ...payment(`pi_${f.operation}`, "requires_action"), payment_method: primary } });
      const interrupted = compose({ ...local, control: { ...local.control, async applyPaymentResult() { throw new Error("synthetic_before_failure_apply"); } } });
      await expect(interrupted.rail.execute(input())).rejects.toThrow("synthetic_before_failure_apply");
    });
    it("replays the persisted refusal once without provider readback or another dispatch", async () => {
      const before = fake.calls.length;
      const request = { settlementIntentId: prepared.settlementIntentId, orderId: prepared.orderId, subscriptionId: f.subscription,
        amountMinor: 200, currency: "XXX", externalAttemptRef: `pi_${f.operation}` };
      const untouched = await state();
      await expect(compose().rail.readOutcome({ ...request, externalAttemptRef: "pi_wrong" })).rejects.toThrow("subscription_renewal_provider_attempt_conflict");
      expect(await state()).toEqual(untouched);
      const first = await compose().rail.readOutcome(request);
      expect(first).toMatchObject({ status: "failed", disposition: "observed", reason: "off_session_sca_required" });
      const preparedInstantMatches = (await env.owner.query(`SELECT created_at=$2::timestamptz AS matches
        FROM public.payment_provider_attempts WHERE settlement_intent_id=$1`, [prepared.settlementIntentId, first.occurredAt])).rows[0].matches;
      expect(preparedInstantMatches).toBe(true);
      time = new Date(Date.parse(time) + 60_000).toISOString();
      expect(await compose().rail.readOutcome(request)).toMatchObject({ status: "failed", disposition: "observed",
        occurredAt: first.occurredAt, firstRecordedAt: first.firstRecordedAt, verifiedEvidenceRef: first.verifiedEvidenceRef });
      expect(fake.calls).toHaveLength(before);
      expect(await createPostgresRetryStore(env.runtime).read(f.operation)).toMatchObject({ retryAttempt: 1, caseId: expect.any(String) });
      expect((await env.owner.query("SELECT failure_class FROM public.payment_provider_attempts WHERE settlement_intent_id=$1",
        [prepared.settlementIntentId])).rows).toEqual([{ failure_class: "sca_required" }]);
      expect((await env.owner.query(`SELECT count(*)::int n FROM public.payment_dunning_case_attribution a
        JOIN public.subscription_dunning_cases c ON c.id=a.case_id WHERE c.subscription_id=$1`, [f.subscription])).rows[0].n).toBe(1);
    });
  });
  describe.each(["superseded", "unsaved", "unresolved"])("%s success delivery", kind => {
    let event: ReturnType<typeof signed>;
    beforeEach(async () => {
      fake.enqueue("create", { kind: "success", value: { ...payment(`pi_${f.operation}`, "processing"), payment_method: primary } });
      await selected.rail.execute(input());
      await local.control.applyPaymentResult({ idempotencyKey: `review-decline:${f.operation}`, paymentIntentId: prepared.settlementIntentId,
        paymentEventId: null, resultStatus: "failed", occurredAt: time, failureReason: "declined", failureClass: "soft_retryable" });
      const attempt = { idempotencyKey: `review-next:${f.operation}`, paymentIntentId: prepared.settlementIntentId,
        provider: rail.provider, providerIdempotencyKey: `review-next-provider:${f.operation}`, providerRequestFingerprint: f.fingerprint,
        providerFlow: "off_session_payment", paymentMethodRef: primary, requestPayload: {} };
      await expect(local.control.prepareProviderAttempt(attempt)).rejects.toThrow("subscription_retry_recovery_not_authorized");
      const store = createPostgresRetryStore(env.runtime);
      const due = (await store.read(f.operation))!.nextRetryAt!;
      await store.prepare(f.operation, attempt.idempotencyKey, { ...attempt, orderRef: prepared.orderId,
        amountMinor: 200, currency: "XXX" }, due);
      const next = await local.control.prepareProviderAttempt(attempt);
      // A missing reference can be recovered by signed success. An unrelated one cannot.
      if (kind === "unresolved") await local.control.finalizeProviderAttempt({
        ...attempt, idempotencyKey: `review-finalize:${f.operation}`, paymentAttemptId: next.paymentAttemptId,
        providerAttemptId: `pi_next_${f.operation}`, providerSessionId: null, attemptStatus: "sent_to_provider",
        nextActionKind: null, responsePayload: { providerStatus: "processing" },
      });
      event = signed("payment_intent.succeeded", { id: kind === "superseded" ? `pi_${f.operation}` : `pi_unknown_${f.operation}`,
        amount: 200, amount_received: 200, currency: "xxx", metadata: { paymentIntentId: prepared.settlementIntentId } });
    });
    it(kind === "unresolved" ? "books nothing beside another saved reference, and keeps the payment for the provider's answer"
      : "makes the renewal paid once by the payment that the provider names, on every delivery", async () => {
      if (kind === "unresolved") {
        const before = await state(), sent = requests.length;
        for (let delivery = 0; delivery < 2; delivery++) expect(await local.ingress.receive(event)).toMatchObject({ status: 200, data: { skipped: "result_attempt_mismatch" } });
        expect(namedRefusals).toEqual(Array(2).fill("payment_control_result_attempt_unresolved"));
        expect(await state()).toEqual(before); expect(requests).toHaveLength(sent);
        expect((await env.owner.query(`SELECT payload->>'providerPaymentRef' AS reference FROM public.subscription_events
          WHERE subscription_id=$1 AND event_type='subscription.renewal_payment_review'`, [f.subscription])).rows).toEqual([{ reference: `pi_unknown_${f.operation}` }]);
        return;
      }
      const calls = requests.length, paidRef = kind === "superseded" ? `pi_${f.operation}` : `pi_unknown_${f.operation}`;
      expect(await local.ingress.receive(event)).toMatchObject({ status: 200, data: { replayed: false } });
      const paid = await state();
      expect(paid[0]).toMatchObject({ status: "settled" });
      expect(paid[2].filter((attempt: { status: string }) => attempt.status === "succeeded")).toEqual([expect.objectContaining({ provider_attempt_id: paidRef })]);
      expect(await local.ingress.receive(event)).toMatchObject({ status: 200 });
      expect((await env.owner.query("SELECT count(*)::int n FROM public.payment_truth_events WHERE settlement_intent_id=$1 AND outcome='captured'", [prepared.settlementIntentId])).rows[0].n).toBe(1);
      expect(await state()).toEqual(paid);
      expect(namedRefusals).toEqual([]); expect(requests).toHaveLength(calls);
    });
  });
  describe("unresolved evidence redelivery after finalization", () => {
    let event: ReturnType<typeof signed>, attemptId: string;
    beforeEach(async () => {
      await local.control.createIntent({ idempotencyKey: `${f.identity}:provider-intent`, targetKind: "subscription_cycle",
        orderId: prepared.orderId, subscriptionId: f.subscription,
        subscriptionCycleId: (await env.owner.query("SELECT subscription_cycle_id FROM public.commerce_orders WHERE id=$1", [prepared.orderId])).rows[0].subscription_cycle_id,
        amountMinor: 200, currency: "XXX", metadata: {}, channelKey: rail.provider, at: AT });
      const attempt = await local.control.prepareProviderAttempt({ idempotencyKey: `early:${f.operation}`, paymentIntentId: prepared.settlementIntentId,
        provider: rail.provider, providerIdempotencyKey: `early-provider:${f.operation}`, providerRequestFingerprint: f.fingerprint,
        providerFlow: "off_session_payment", paymentMethodRef: primary, requestPayload: {} });
      attemptId = attempt.paymentAttemptId;
      event = signed("payment_intent.succeeded", { id: `pi_early_${f.operation}`, amount: 200, amount_received: 200,
        currency: "xxx", metadata: { paymentIntentId: prepared.settlementIntentId } }, `evt_early_${f.operation}`);
    });
    /** The provider's reference is lost and the lease of the run that asked for the payment ended. */
    const leaseEnds = () => env.owner.query(`UPDATE public.subscription_renewal_operations SET claimed_at=now()-interval '10 minutes',
      attempt_prepared_at=now()-interval '10 minutes', lease_expires_at=now()-interval '5 minutes' WHERE id=$1`, [f.operation]);
    /** The fixture claims its renewal on an old calendar date. This gives the run that asked for the payment a live lease. */
    const leaseLives = () => env.owner.query(`UPDATE public.subscription_renewal_operations SET claimed_at=now()-interval '2 seconds',
      attempt_prepared_at=now()-interval '1 second', lease_expires_at=now()+interval '5 minutes' WHERE id=$1`, [f.operation]);
    const references = async () => { const now = await state(); return { operation: now[1].external_attempt_ref, attempts: now[2].map((row: { provider_attempt_id: string | null }) => row.provider_attempt_id) }; };
    const none = { operation: null, attempts: [null] };
    const refusal = () => signed("payment_intent.payment_failed", { id: `pi_early_${f.operation}`, amount: 200, currency: "xxx",
      metadata: { paymentIntentId: prepared.settlementIntentId }, last_payment_error: { code: "card_declined", decline_code: "insufficient_funds" } }, `evt_refused_${f.operation}`);
    /** The rail of a release that did not know late events. */
    const earlierRail = () => createPostgresProviderPaymentRail({ executor: env.runtime, adapter: rail.adapter, mode: rail.mode, truth,
      resolveMethodOwner: async () => null, resolveSavedMethodOwner: async () => null });
    const scoped = async () => {
      const scope = { providerKey: rail.provider, channelKey: rail.provider, methodKey: "card", currency: "XXX", accountRef: ownAccountRef }, first = randomUUID();
      await env.owner.query(`WITH made AS (INSERT INTO public.commerce_orders(id,client_id,status,currency_code,total_amount_minor,metadata)
        VALUES($1,$2,'paid','XXX',200,$3::jsonb) RETURNING id)
        INSERT INTO public.commerce_order_items(order_id,sku_id,line_ordinal,quantity,unit_amount_minor,line_amount_minor)
        SELECT id,$4,1,1,200,200 FROM made`, [first, f.client, JSON.stringify({ quoteSnapshot: { quote: { context: {
        paymentScope: scope, paymentChannel: rail.provider, purchaseSelection: {} } } } }), sku]);
      await env.owner.query("DELETE FROM public.subscription_activations WHERE subscription_id=$1", [f.subscription]);
      await env.owner.query(`INSERT INTO public.subscription_activations(order_id,client_id,subscription_id,cadence_days,state,payment_fingerprint,
        activation_idempotency_key,declare_idempotency_key,activated_at) VALUES($1::uuid,$2,$3,28,'active',repeat('a',64),'activate:'||$1,'declare:'||$1,now())`, [first, f.client, f.subscription]);
      await env.owner.query("UPDATE public.payment_provider_attempts SET request_payload=request_payload||jsonb_build_object('paymentScope',$2::jsonb) WHERE id=$1", [attemptId, JSON.stringify(scope)]);
      return scope;
    };
    it("saves the lost reference from the signed success and settles once", async () => {
      const calls = requests.length;
      expect(await local.ingress.receive(event)).toMatchObject({ status: 200 });
      const settled = await state();
      expect(settled[0]).toMatchObject({ status: "settled" });
      expect(settled[1]).toMatchObject({ state: "succeeded", external_attempt_ref: `pi_early_${f.operation}` });
      expect(settled[2]).toMatchObject([{ id: attemptId, status: "succeeded", provider_attempt_id: `pi_early_${f.operation}` }]);
      expect(await local.ingress.receive(event)).toMatchObject({ status: 200 });
      expect(await state()).toEqual(settled); expect(requests).toHaveLength(calls); expect(namedRefusals).toEqual([]);
    });
    it("keeps no second payment when the run saves the same reference after the event's first read", async () => {
      await leaseLives();
      let saved = false;
      // The run's two commits, after the event read the renewal without a reference and before the event's transaction.
      selected = compose(local, async work => {
        if (!saved) {
          saved = true;
          await local.control.finalizeProviderAttempt({ idempotencyKey: `early-finalize:${f.operation}`, paymentIntentId: prepared.settlementIntentId,
            paymentAttemptId: attemptId, providerIdempotencyKey: `early-provider:${f.operation}`, providerRequestFingerprint: f.fingerprint,
            providerAttemptId: `pi_early_${f.operation}`, providerSessionId: `pi_early_${f.operation}`, attemptStatus: "sent_to_provider",
            nextActionKind: null, requestPayload: {}, responsePayload: { providerStatus: "processing" } });
          await call(env.runtime, "commerce_acknowledge_subscription_renewal_attempt", [f.operation, f.fingerprint, `pi_early_${f.operation}`, time]);
        }
        return transaction(work);
      });
      expect(await local.ingress.receive(event)).toMatchObject({ status: 200 });
      expect({ saved, settled: (await state())[0].status }).toEqual({ saved: true, settled: "settled" });
      expect((await env.owner.query(`SELECT payload->>'providerPaymentRef' AS reference FROM public.subscription_events
        WHERE subscription_id=$1 AND event_type='subscription.renewal_payment_review'`, [f.subscription])).rows).toEqual([]);
    });
    it.each([true, false])("takes nothing from a late refusal, and a later success still settles (asking run ended: %s)", async ended => {
      await (ended ? leaseEnds : leaseLives)();
      const before = await state();
      for (let repeat = 0; repeat < 2; repeat += 1) expect(await local.ingress.receive(refusal())).toMatchObject({ status: 200, data: { skipped: "result_attempt_mismatch" } });
      expect(await state()).toEqual(before);
      expect(await createPostgresRetryStore(env.runtime).read(f.operation)).toBeNull();
      expect((await env.owner.query("SELECT count(*)::int n FROM public.subscription_dunning_cases WHERE subscription_id=$1", [f.subscription])).rows[0].n).toBe(0);
      expect(await local.ingress.receive(event)).toMatchObject({ status: 200 });
      const settled = await state();
      expect({ intent: settled[0].status, operation: settled[1].state, retries: settled[4] }).toEqual({ intent: "settled", operation: "succeeded", retries: null });
    });
    it("answers 503 for a fault in the store's settings, saves nothing, and the same event works after the repair", async () => {
      await leaseEnds();
      const before = await state();
      let broken = true;
      // A retry schedule with one step. The database refuses it with the code that it also uses for an event it cannot use.
      selected = compose({ ...local, controlFor: executor => local.controlFor({ query: (sql, values) => broken && sql.includes("public.payment_provider_result_apply(")
        ? executor.query(sql.replace("$11)", "$11,$12::jsonb)"), [...values!, JSON.stringify({ backoffHours: [24] })]) : executor.query(sql, values) }) });
      const log = vi.spyOn(console, "error").mockImplementation(() => {});
      const answer = await local.ingress.receive(event), logged = log.mock.calls.flat().join(" ");
      log.mockRestore();
      expect(answer.status).toBe(503); expect(logged).toContain("subscription_retry_cadence_invalid");
      expect(await state()).toEqual(before);
      expect((await env.owner.query("SELECT count(*)::int n FROM public.payment_provider_attempt_evidence WHERE provider_event_id=$1", [`evt_early_${f.operation}`])).rows[0].n).toBe(0);
      broken = false;
      expect(await local.ingress.receive(event)).toMatchObject({ status: 200 });
      expect((await state())[0]).toMatchObject({ status: "settled" });
    });
    it("applies the success with its reference, so a refusal right after it changes nothing", async () => {
      await leaseEnds();
      const refused = refusal(), bound = selected, between: unknown[] = [];
      selected = { ...bound, composeWebhook: ((delivery: never, control: never) => {
        const composed = bound.composeWebhook(delivery, control);
        return { ...composed, async applyPaymentResult(request: Parameters<typeof composed.applyPaymentResult>[0]) {
          if (request.resultStatus === "succeeded" && !between.length) {
            const stored = await state();
            between.push({ intent: stored[0].status, operation: stored[1].state }, (await local.ingress.receive(refused)).status);
          }
          return composed.applyPaymentResult(request);
        } };
      }) as unknown as typeof bound.composeWebhook };
      expect(await local.ingress.receive(event)).toMatchObject({ status: 200 });
      expect(between).toEqual([{ intent: "settled", operation: "succeeded" }, 200]);
      const settled = await state();
      expect({ intent: settled[0].status, operation: settled[1].state, attempt: settled[2][0].status, retries: settled[4] })
        .toEqual({ intent: "settled", operation: "succeeded", attempt: "succeeded", retries: null });
    });
    it.each([true, false])("keeps an earlier unlinked event without effect (asking run ended: %s)", async ended => {
      await (ended ? leaseEnds : leaseLives)();
      const before = await state(), first = await earlierRail().ingress.receive(event);
      expect(first).toMatchObject({ status: 200, data: { skipped: "result_attempt_mismatch" } });
      const evidence = async () => (await env.owner.query("SELECT * FROM public.payment_provider_attempt_evidence WHERE provider_event_id=$1",
        [`evt_early_${f.operation}`])).rows[0];
      const stored = await evidence();
      expect(stored.payment_attempt_id).toBeNull();
      expect(await local.ingress.receive(event)).toEqual(first);
      expect(await state()).toEqual(before); expect(await evidence()).toEqual(stored);
    });
    it("leaves no reference from the event of another account, and the right event then settles", async () => {
      await leaseEnds();
      const scope = await scoped();
      expect((await env.owner.query("SELECT public.commerce_checkout_payment_scope_v1($1) AS scope", [prepared.settlementIntentId])).rows[0].scope).toEqual(scope);
      const card = { amount: 200, amount_received: 200, currency: "xxx", payment_method_types: ["card"], metadata: { paymentIntentId: prepared.settlementIntentId } };
      const foreign = await local.ingress.receive(signed("payment_intent.succeeded", { ...card, id: `pi_foreign_${f.operation}` }, undefined, undefined, "acct_foreign_fixture"));
      expect(foreign.status).toBe(503); expect(await references()).toEqual(none);
      const unnamed = { provider: rail.provider, providerEventId: `evt_unnamed_${f.operation}`, eventType: "payment.succeeded" as const, providerPaymentId: `pi_unnamed_${f.operation}`,
        paymentIntentId: prepared.settlementIntentId, amountMinor: 200, currency: "XXX", occurredAt: time, rawPayload: { livemode: false, cardOnly: true } };
      await expect(selected.composeWebhook(unnamed, createPostgresPaymentWebhookControlPort(env.runtime, truth)).ingestPaymentEvent!(unnamed)).rejects.toThrow("payment_provider_scope_mismatch");
      expect(await references()).toEqual(none);
      const right = await local.ingress.receive(signed("payment_intent.succeeded", { ...card, id: `pi_early_${f.operation}` }));
      expect({ status: right.status, references: await references(), settled: (await state())[0].status })
        .toEqual({ status: 200, references: { operation: `pi_early_${f.operation}`, attempts: [`pi_early_${f.operation}`] }, settled: "settled" });
    });
    it("takes no account from an event but the store's own, when the purchase fixed none", async () => {
      await leaseEnds();
      const before = await state(), success = { amount: 200, amount_received: 200, currency: "xxx", metadata: { paymentIntentId: prepared.settlementIntentId } };
      expect(await local.ingress.receive(signed("payment_intent.succeeded", { ...success, id: `pi_foreign_${f.operation}` }, undefined, undefined, "acct_foreign_fixture")))
        .toMatchObject({ status: 200, data: { skipped: "result_attempt_mismatch" } });
      expect(await state()).toEqual(before);
      // Without its own account the binding saves nothing from an event that names one.
      const known = selected;
      selected = compose({ ...local, adapter: { readbackPort: local.adapter.readbackPort } } as unknown as typeof local);
      expect(await local.ingress.receive(signed("payment_intent.succeeded", { ...success, id: `pi_unknown_${f.operation}` }))).toMatchObject({ status: 200 });
      expect(await state()).toEqual(before);
      selected = known;
      expect(await local.ingress.receive(event)).toMatchObject({ status: 200 });
      expect((await state())[0]).toMatchObject({ status: "settled" });
    });
    it("keeps the earlier behaviour in a host whose rail has no transaction port", async () => {
      await leaseEnds();
      const before = await state();
      // The database role of such a host may not run a function that only a late event needs.
      const role = { query: (sql: string, values?: unknown[]) => sql.includes("commerce_checkout_payment_guidance_snapshot")
        ? Promise.reject(Object.assign(new Error("permission denied for function"), { code: "42501" })) : env.runtime.query(sql, values) };
      selected = compose({ ...local, controlFor: executor => ({ ...local.controlFor(executor), ingestPaymentEvent: undefined }) }, transaction, role as typeof env.runtime);
      expect(await local.ingress.receive(event)).toMatchObject({ status: 200, data: { skipped: "result_attempt_mismatch" } });
      expect(await state()).toEqual(before);
    });
    it("turns away a reference that the database never saves, at the same length as the database", async () => {
      await leaseEnds();
      // Both sides of the limit run here against the database function and against the event, so the two cannot drift apart.
      const before = await state(), longest = `pi_${"x".repeat(237)}`;
      const acknowledge = (reference: string) => env.owner.query("SELECT public.commerce_acknowledge_subscription_renewal_attempt($1,$2,$3)", [f.operation, f.fingerprint, reference]);
      await expect(acknowledge(longest + "x")).rejects.toThrow("commerce_renewal_attempt_ack_invalid_input");
      const success = (id: string) => signed("payment_intent.succeeded", { id, amount: 200, amount_received: 200, currency: "xxx", metadata: { paymentIntentId: prepared.settlementIntentId } });
      for (let repeat = 0; repeat < 2; repeat += 1) expect(await local.ingress.receive(success(longest + "x"))).toMatchObject({ status: 200, data: { skipped: "result_attempt_mismatch" } });
      expect(await state()).toEqual(before);
      expect(await local.ingress.receive(success(longest))).toMatchObject({ status: 200 });
      expect((await state())[0]).toMatchObject({ status: "settled" }); expect(await references()).toEqual({ operation: longest, attempts: [longest] });
    });
    it("books the payment that the provider names, and gives its name to no other attempt", async () => {
      await leaseEnds();
      const blocked = await local.control.recordAttempt({ idempotencyKey: `blocked:${f.operation}`, paymentIntentId: prepared.settlementIntentId, provider: rail.provider,
        providerAttemptId: null, providerSessionId: null, attemptStatus: "blocked_preflight", nextActionKind: null, requestPayload: {}, responsePayload: { providerCall: false } });
      const second = () => local.control.prepareProviderAttempt({ idempotencyKey: `second:${f.operation}`, paymentIntentId: prepared.settlementIntentId,
        provider: rail.provider, providerIdempotencyKey: `second-provider:${f.operation}`, providerRequestFingerprint: f.fingerprint,
        providerFlow: "off_session_payment", paymentMethodRef: primary, requestPayload: {} });
      expect(await second()).toMatchObject({ replayed: true, paymentAttemptId: attemptId });
      // Reconstruct the old displaced pointer and verify exclusion there too.
      await env.owner.query("UPDATE public.payment_provider_states SET active_attempt_id=$2 WHERE id=$1",
        [prepared.settlementIntentId, blocked.id]);
      await expect(second()).rejects.toThrow("payment_control_renewal_attempt_unresolved");
      // Older versions could prepare that second attempt after a blocked
      // preflight moved the pointer. Retain the three-attempt settlement proof.
      await env.owner.query(`WITH retained AS (
        INSERT INTO public.payment_provider_attempts
          (settlement_intent_id,payment_id,provider,idempotency_key,status,amount_minor,currency,request_payload,response_payload)
        SELECT settlement_intent_id,payment_id,provider,$2,'created',amount_minor,currency,
          request_payload || jsonb_build_object('providerIdempotencyKey',$3::text),response_payload
        FROM public.payment_provider_attempts WHERE id=$1 RETURNING id,settlement_intent_id)
        UPDATE public.payment_provider_states s SET active_attempt_id=r.id,status='processing',payment_status='pending'
        FROM retained r WHERE s.id=r.settlement_intent_id`, [attemptId, `second:${f.operation}`, `second-provider:${f.operation}`]);
      for (let repeat = 0; repeat < 2; repeat += 1) expect(await local.ingress.receive(event)).toMatchObject({ status: 200 });
      const { operation, attempts } = await references();
      expect({ operation, named: attempts.filter((reference: string | null) => reference !== null), saved: attempts.length, settled: (await state())[0].status })
        .toEqual({ operation: `pi_early_${f.operation}`, named: [`pi_early_${f.operation}`], saved: 3, settled: "settled" });
    });
  });
});

async function bankAttempt() {
  const remoteRef = randomUUID();
  const adapter = createTpayPaymentAdapter({
    mode: "test", modelOActivationEnabled: true,
    http: { baseUrl: "https://example.test", clientId: "fixture-client", clientSecret: "fixture-secret",
      async fetchImpl() { throw new Error("Unexpected provider read"); } },
    notification: { rootCertificatePem: rootCertificates[0],
      allowedCertificateUrlPrefix: "https://example.test/certs/", resolveCertificate: async () => { throw new Error("Unexpected certificate read"); } },
    urls: { notificationUrl: "https://example.test/notify", successUrl: "https://example.test/success", errorUrl: "https://example.test/error" },
  });
  const f = await renewalFixture(env.owner, 10, 1, randomUUID(), true, adapter.capabilities.providerKind);
  await call(env.runtime, "fulfillment_reserve_subscription_renewal", [f.operation, f.token, 900, AT]);
  const { settlementIntentId, orderId } = await call(env.runtime, "commerce_prepare_subscription_renewal", [f.operation, f.token, AT]);
  const paymentRail = createPostgresProviderPaymentRail({ executor: env.runtime, adapter, mode: "test", truth,
    resolveMethodOwner: async () => null, resolveSavedMethodOwner: async () => null });
  await paymentRail.control.createIntent({ idempotencyKey: `provider-intent:${f.operation}`, targetKind: "subscription_cycle", orderId, subscriptionId: f.subscription,
    subscriptionCycleId: (await env.owner.query("SELECT subscription_cycle_id FROM public.commerce_orders WHERE id=$1", [orderId])).rows[0].subscription_cycle_id,
    amountMinor: 200, currency: "XXX", metadata: {}, channelKey: paymentRail.provider, at: AT });
  await paymentRail.control.prepareProviderAttempt({ idempotencyKey: `prepare:${f.operation}`, paymentIntentId: settlementIntentId, provider: paymentRail.provider,
    providerIdempotencyKey: `provider:${f.operation}`, providerRequestFingerprint: "a".repeat(64), providerFlow: "recurring_charge", requestPayload: {} });
  await env.owner.query(`UPDATE public.subscription_renewal_operations SET claimed_at=now()-interval '10 minutes',
    attempt_prepared_at=now()-interval '10 minutes', lease_expires_at=now()-interval '5 minutes' WHERE id=$1`, [f.operation]);
  const fixtureCodec = { ...codec, decode: (wire: Record<string, unknown>) => ({ ...wire, cycle: f.snapshot.cycle, pricingSnapshot: { pricingMode: "gross_fixed" },
    settlementChannelKey: paymentRail.provider }) as unknown as ReturnType<typeof codec.decode>,
  readback: (wire: Record<string, unknown>) => ({ ...wire, cycleSnapshot: { pricingSnapshot: { totalAmountMinor: 200, currency: "XXX" } } }) as unknown as ReturnType<typeof codec.readback> };
  const binding = createPostgresProviderRenewalBinding({ enabled: true, channelKey: paymentRail.provider, executor: env.runtime,
    withTransaction: transaction, paymentRail, codec: fixtureCodec, truth, now: () => AT,
    settlement: db => createPostgresRenewalSettlementPort(db, fixtureCodec, transaction), search: async () => [] });

  return { remoteRef, settlementIntentId, paymentRail, binding };
}

it.each(["legacy", "qualified"] as const)("settles a delayed %s bank notification once after nonterminal attempts", async dialect => {
  const { remoteRef, settlementIntentId, paymentRail, binding } = await bankAttempt();
  // The selected adapter owns the signed wire format and the certificate chain.
  const fixtures = import.meta.glob<{
    signedTransactionFixture(dialect: "legacy" | "qualified", title: string, intent: string, at: string): {
      verifyPort: PaymentVerifyNormalizePort;
      notification(status: string, code?: string): Parameters<PaymentVerifyNormalizePort["verifyAndNormalize"]>[0];
    };
  }>("../../packages/platform/test/payments/*/webhookJws.testFixtures.ts");
  const load = fixtures[`../../packages/platform/test/payments/${paymentRail.provider}/webhookJws.testFixtures.ts`];
  const title = `TR-${remoteRef}`;
  const { verifyPort, notification } = (await load()).signedTransactionFixture(dialect, title, settlementIntentId, AT);
  const receiver = createPostgresProviderPaymentRail({ executor: env.runtime, adapter: { ...paymentRail.adapter, verifyPort },
    mode: "test", truth, resolveMethodOwner: async () => null, resolveSavedMethodOwner: async () => null,
    composeWebhook: binding.composeWebhook });
  const deliver = (status: string, code?: string) => receiver.ingress.receive(notification(status, code));
  const facts = async () => (await env.owner.query(`SELECT i.status, op.state, op.external_attempt_ref AS reference,
    (SELECT count(*)::int FROM public.payment_provider_attempt_evidence WHERE settlement_intent_id=i.id) AS evidence,
    (SELECT count(*)::int FROM public.payment_provider_transitions WHERE settlement_intent_id=i.id AND transition_kind='business_result') AS results,
    (SELECT count(*)::int FROM public.commerce_settlement_transitions WHERE intent_id=i.id AND outcome='succeeded') AS settlements,
    (SELECT count(*)::int FROM public.subscription_retry_obligations WHERE settlement_intent_id=i.id) AS retries
    FROM public.commerce_settlement_intents i JOIN public.subscription_renewal_operations op ON op.id=i.renewal_operation_id
    WHERE i.id=$1`, [settlementIntentId])).rows[0];
  for (const code of ["103", "104", "106"]) {
    expect(await deliver("PENDING", code)).toMatchObject({ status: 200, data: { skipped: "unsupported_event" } });
  }
  expect(await deliver("UNRECOGNIZED")).toMatchObject({ status: 200, data: { skipped: "unsupported_event" } });
  expect(await facts()).toEqual({ status: "created", state: "attempt_prepared", reference: null,
    evidence: 0, results: 0, settlements: 0, retries: 0 });
  const providerEventId = dialect === "legacy" ? title : `${title}:succeeded`;
  expect(await deliver("TRUE")).toMatchObject({ status: 200, data: { providerEventId } });
  expect(await deliver("TRUE")).toMatchObject({ status: 200, data: { providerEventId, replayed: true } });
  expect(await facts()).toEqual({ status: "settled", state: "succeeded", reference: title,
    evidence: 1, results: 1, settlements: 1, retries: 0 });
});

it.each(["succeeded", "failed"] as const)("saves a lost bank reference from a signed success only: %s", async outcome => {
  const { remoteRef, settlementIntentId, paymentRail, binding } = await bankAttempt();
  // An event without an amount, a time or the captured amount proves too little and saves nothing.
  const deliver = async (id: string, currency: string | null, evidence: { reference?: string; captured?: false; rawPayload?: Record<string, unknown> } = {}) => {
    const event = { provider: paymentRail.provider, providerEventId: id, eventType: `payment.${outcome}` as const, providerPaymentId: evidence.reference ?? `TR-${remoteRef}`,
      paymentIntentId: settlementIntentId, amountMinor: currency ? 200 : null, currency, occurredAt: AT, rawPayload: evidence.rawPayload ?? {},
      ...(currency && evidence.captured !== false && outcome === "succeeded" ? { capturedAmountBasis: "provider_capture_v1" as const } : {}) };
    const control = binding.composeWebhook(event, { ...paymentRail.control, ingestPaymentEvent: paymentRail.controlFor(env.runtime).ingestPaymentEvent! });
    const ingested = await control.ingestPaymentEvent(event);
    if (ingested.paymentAttemptId) await control.applyPaymentResult({ idempotencyKey: `apply:${id}`, paymentIntentId: settlementIntentId,
      paymentEventId: ingested.paymentEventId, resultStatus: outcome, occurredAt: AT, failureReason: outcome === "failed" ? "provider_declined" : null });
    return (await env.owner.query(`SELECT i.status AS intent, op.state, op.external_attempt_ref AS reference FROM public.commerce_settlement_intents i
      JOIN public.subscription_renewal_operations op ON op.id=i.renewal_operation_id WHERE i.id=$1`, [settlementIntentId])).rows[0];
  };
  const waiting = { intent: "created", state: "attempt_prepared", reference: null };
  expect(await deliver(`TR-none-${remoteRef}`, null)).toEqual(waiting);
  expect(await deliver(`TR-untimed-${remoteRef}`, "XXX", { reference: `TR-other-${remoteRef}`, rawPayload: { openlupEvidence: { providerOccurredAt: null } } })).toEqual(waiting);
  if (outcome === "succeeded") expect(await deliver(`TR-uncaptured-${remoteRef}`, "XXX", { reference: `TR-other-${remoteRef}`, captured: false })).toEqual(waiting);
  expect(await deliver(`TR-paid-${remoteRef}`, "XXX")).toEqual(outcome === "failed" ? waiting
    : { intent: "settled", state: "succeeded", reference: `TR-${remoteRef}` });
});

it("verifies signed webhooks through the adapter verify port and recovers active_checkout client_secret handoff on readback", async () => {
  // 1. Create a real PostgreSQL order + settlement intent + attempt for active checkout readback & webhook verification.
  const order = randomUUID();
  const remoteId = `pi_handoff_${randomUUID()}`;
  await env.owner.query(`WITH made AS (
    INSERT INTO public.commerce_orders(id,client_id,status,currency_code,total_amount_minor)
    VALUES($1,$2,'pending_payment','XXX',200) RETURNING id)
    INSERT INTO public.commerce_order_items(order_id,sku_id,line_ordinal,quantity,unit_amount_minor,line_amount_minor)
    SELECT id,$3,1,2,100,200 FROM made`, [order, clientId, sku]);
  const createdIntent = (await rail.control.createIntent({
    idempotencyKey: `handoff-intent:${order}`, targetKind: "one_time_order", orderId: order,
    amountMinor: 200, currency: "XXX", channelKey: rail.provider, metadata: {}, at: time,
  })).id;
  const reqKeys = {
    paymentIntentId: createdIntent,
    providerIdempotencyKey: `handoff-provider:${order}`,
    providerRequestFingerprint: "c".repeat(64),
  };
  const attempt = await rail.control.prepareProviderAttempt({
    ...reqKeys, idempotencyKey: `handoff-prepare:${order}`, provider: rail.provider,
    providerFlow: "one_time_payment", paymentMethodRef: null, requestPayload: {},
  });
  await rail.control.finalizeProviderAttempt({
    ...reqKeys, idempotencyKey: `handoff-finalize:${order}`, paymentAttemptId: attempt.paymentAttemptId,
    providerAttemptId: remoteId, providerSessionId: remoteId, attemptStatus: "sent_to_provider",
    nextActionKind: null, requestPayload: {}, responsePayload: { providerStatus: "requires_payment_method" },
  });

  // 2. Readback recovers transient client-confirmed handoff for active_checkout, omits it for recovery.
  const unsettledIntent: ProviderIntent = {
    id: remoteId, status: "requires_payment_method", amount: 200, currency: "xxx",
    client_secret: "pi_transient_checkout_secret",
  };
  fake.enqueue("read", { kind: "success", value: unsettledIntent }, { kind: "success", value: unsettledIntent });
  const readInput = {
    identity: { provider: rail.provider, providerPaymentRef: remoteId, intentRef: createdIntent, attemptRef: `handoff-prepare:${order}` },
    expectedMoney: { amountMinor: 200, currency: "XXX" },
  };
  const activeRead = await rail.adapter.readbackPort.readPayment({ ...readInput, purpose: "active_checkout" });
  expect(activeRead).toMatchObject({
    kind: "pending",
    purpose: "active_checkout",
    observedMoney: { amountMinor: 200, currency: "XXX" },
    handoff: { kind: "client-confirmed", payload: "pi_transient_checkout_secret" },
  });
  const recoveryRead = await rail.adapter.readbackPort.readPayment({ ...readInput, purpose: "recovery" });
  expect(recoveryRead).toMatchObject({ kind: "failed", purpose: "recovery" });
  expect(recoveryRead).not.toHaveProperty("handoff");

  // 3. Adapter verifyPort (powered by the standalone webhook verify port) and real-PostgreSQL ingress refuse tampered signatures and settle valid webhooks.
  const validWebhook = signed("payment_intent.succeeded", {
    id: remoteId, status: "succeeded", amount: 200, amount_received: 200, currency: "xxx",
    metadata: { paymentIntentId: createdIntent },
  });
  const tamperedWebhook = {
    ...validWebhook,
    headers: Object.fromEntries(Object.entries(validWebhook.headers).map(([headerKey, headerVal]) => [headerKey, `${headerVal}tampered`])),
  };
  expect(await rail.adapter.verifyPort.verifyAndNormalize(tamperedWebhook)).toEqual({ kind: "refusal", reason: "signature" });
  expect(await rail.adapter.verifyPort.verifyAndNormalize(validWebhook)).toMatchObject({
    kind: "money", outcome: "succeeded", providerPaymentRef: remoteId,
  });

  expect(await rail.ingress.receive(tamperedWebhook)).toMatchObject({ status: 400 });
  expect((await env.owner.query("SELECT status FROM public.commerce_settlement_intents WHERE id=$1", [createdIntent])).rows)
    .toEqual([{ status: "created" }]);

  expect(await rail.ingress.receive(validWebhook)).toMatchObject({ status: 200 });
  expect((await env.owner.query("SELECT status FROM public.commerce_settlement_intents WHERE id=$1", [createdIntent])).rows)
    .toEqual([{ status: "settled" }]);
  expect((await env.owner.query("SELECT status FROM public.commerce_orders WHERE id=$1", [order])).rows)
    .toEqual([{ status: "paid" }]);
  fake.assertDrained();
});

describe("a declined card checkout keeps its one provider attempt", () => {
  const readsSoFar = () => fake.calls.filter(entry => entry.call === "read").length;
  const attemptsOf = async (intent: string) => (await env.owner.query(
    "SELECT count(*)::int n FROM public.payment_provider_attempts WHERE settlement_intent_id=$1", [intent])).rows[0].n;
  async function pendingOrder(subscription: boolean) {
    if (!subscription) {
      const order = randomUUID();
      await env.owner.query(`WITH made AS (
        INSERT INTO public.commerce_orders(id,client_id,status,currency_code,total_amount_minor)
        VALUES($1,$2,'pending_payment','XXX',200) RETURNING id)
        INSERT INTO public.commerce_order_items(order_id,sku_id,line_ordinal,quantity,unit_amount_minor,line_amount_minor)
        SELECT id,$3,1,2,100,200 FROM made`, [order, clientId, sku]);
      return order;
    }
    const quote = { context: { mode: "subscription", cadenceDays: 28 }, lines: [{ sku, quantity: 2,
      unitPriceGross: { amountMinor: 100, currency: "XXX" }, lineSubtotalGross: { amountMinor: 200, currency: "XXX" } }], totalGross: { amountMinor: 200, currency: "XXX" } };
    const draft = { contractVersion: "commerce.v0", source: "commerce.order_draft.bff.v0", status: "draft", paymentStatus: "not_started",
      currency: "XXX", context: quote.context, lines: quote.lines, totals: { totalGross: quote.totalGross } };
    const made = await call(env.runtime, "commerce_create_order_draft_with_outbox", [`declined-purchase:${randomUUID()}`, { quote }, draft, clientId]);
    const order = String(made.orderDraft.orderId).replace(/^order_/, "");
    await createPostgresDestinationPort(env.runtime).registerOrder({ idempotencyKey: `declined-destination:${order}`, orderId: order,
      address: { recipientName: "Synthetic recipient", line1: "Synthetic street 1", city: "Example", postalCode: "00000", country: "ZZ" }, now: AT });
    await call(env.runtime, "subscription_declare_provisional_activation", [`declined-declare:${order}`, order, 28, AT]);
    return order;
  }
  /** One card attempt opened by checkout, then declined by the issuer through a signed webhook. */
  async function declinedCheckout(subscription = false) {
    const order = await pendingOrder(subscription);
    const intent = (await rail.control.createIntent({ idempotencyKey: `declined-intent:${order}`, targetKind: "one_time_order", orderId: order,
      amountMinor: 200, currency: "XXX", channelKey: rail.provider, metadata: {}, at: time })).id;
    const providerRef = `pi_declined_${randomUUID()}`;
    fake.enqueue("create", { kind: "success", value: { id: providerRef, status: "requires_payment_method", amount: 200, currency: "xxx",
      client_secret: `secret_${providerRef}` } });
    const { attempt } = await rail.execute({ attemptRef: `declined-attempt:${order}`, intentRef: intent, fingerprint: "e".repeat(64),
      providerIdempotencyKey: `declined-provider:${order}`, money: { amountMinor: 200, currency: "XXX" }, mode: "test", purpose: "initial",
      orderMode: subscription ? "subscription_cycle" : "one_time", orderRef: order, clientId,
      ...(subscription ? { customerRef: "cus_primary", saveForFutureUse: true } : {}) });
    expect(await rail.ingress.receive(signed("payment_intent.payment_failed", { id: providerRef, status: "requires_payment_method",
      amount: 200, currency: "xxx", latest_charge: `ch_${providerRef}`, metadata: { paymentIntentId: intent },
      last_payment_error: { code: "card_declined", decline_code: "insufficient_funds" } }))).toMatchObject({ status: 200 });
    expect(await rail.readAttempt(intent)).toMatchObject({ intentStatus: "failed",
      paymentAttempt: { id: attempt.paymentAttemptId, status: "failed", providerAttemptId: providerRef } });
    expect((await env.owner.query("SELECT status, metadata->>'paymentStatus' AS payment FROM public.commerce_orders WHERE id=$1", [order])).rows)
      .toEqual([{ status: "pending_payment", payment: "declined" }]);
    return { order, intent, providerRef, attemptId: attempt.paymentAttemptId };
  }
  /** The provider's view of a declined intent: it takes another card and has received nothing. */
  const providerSaysDeclined = (providerRef: string) => fake.enqueue("read", { kind: "success", value: {
    id: providerRef, status: "requires_payment_method", amount: 200, currency: "xxx", client_secret: `secret_${providerRef}`,
    latest_charge: `ch_${providerRef}`, last_payment_error: { code: "card_declined", decline_code: "insufficient_funds" } } });
  const handoffFor = (order: string, caller = clientId) => readActiveCardHandoff(env.runtime, rail, order, caller, 200, "XXX", undefined, rail.provider);

  it("hands the declined intent back to its own pending order on every reload, then applies that intent's later success", async () => {
    const declined = await declinedCheckout();
    const dispatched = requests.length;
    for (let reload = 0; reload < 2; reload++) {
      providerSaysDeclined(declined.providerRef);
      expect(await handoffFor(declined.order)).toEqual({ kind: "client-confirmed",
        clientSecret: `secret_${declined.providerRef}`, attemptRef: declined.attemptId });
    }
    expect(requests).toHaveLength(dispatched);
    expect(await attemptsOf(declined.intent)).toBe(1);

    // The buyer pays the same intent with another card: its success applies and the order is paid.
    expect(await rail.ingress.receive(signed("payment_intent.succeeded", { id: declined.providerRef, status: "succeeded", amount: 200,
      amount_received: 200, currency: "xxx", metadata: { paymentIntentId: declined.intent } }))).toMatchObject({ status: 200 });
    expect((await env.owner.query(`SELECT o.status AS "order", i.status AS settlement FROM public.commerce_orders o
      JOIN public.commerce_settlement_intents i ON i.order_id=o.id WHERE o.id=$1`, [declined.order])).rows)
      .toEqual([{ order: "paid", settlement: "settled" }]);
    expect(await rail.readAttempt(declined.intent)).toMatchObject({ intentStatus: "succeeded", settlementStatus: "settled",
      captureReviewRequired: false, paymentAttempt: { id: declined.attemptId, status: "succeeded" } });
    expect(await attemptsOf(declined.intent)).toBe(1);
    expect(requests).toHaveLength(dispatched);

    const reads = readsSoFar();
    providerSaysDeclined(declined.providerRef);
    expect(await handoffFor(declined.order)).toBeUndefined();
    expect(readsSoFar()).toBe(reads);
    await fake.invoke("read");
  });

  it.each([
    { name: "a cancelled order", subscription: false, close: (order: string) =>
      call(env.runtime, "oms_cancel_unpaid_order_owned", [`declined-cancel:${order}`, order, "buyer_cancelled", null, {}, time]) },
    { name: "an order expired by its payment result", subscription: false, close: (order: string, intent: string) =>
      rail.control.applyPaymentResult({ idempotencyKey: `declined-expire:${order}`, paymentIntentId: intent, paymentEventId: null,
        resultStatus: "expired", occurredAt: time, failureReason: "checkout_expired" }) },
    { name: "a pending order whose payment expired", subscription: false, close: (order: string) =>
      env.owner.query("UPDATE public.commerce_orders SET metadata=metadata||'{\"paymentStatus\":\"expired\"}'::jsonb WHERE id=$1", [order]) },
    { name: "a subscription order whose activation was compensated", subscription: true, close: (order: string) =>
      env.owner.query("SELECT public.commerce_compensate_abandoned_checkout($1,$2,'subscription_activation_failed',now())",
        [`declined-compensate:${order}`, order]) },
    { name: "another client's order", subscription: false, caller: randomUUID(), close: async () => undefined },
  ])("refuses the declined intent's handoff for $name", async ({ subscription, close, caller }) => {
    const declined = await declinedCheckout(subscription);
    await close(declined.order, declined.intent);
    const reads = readsSoFar(), dispatched = requests.length;
    providerSaysDeclined(declined.providerRef);
    expect(await handoffFor(declined.order, caller)).toBeUndefined();
    expect(readsSoFar()).toBe(reads);
    expect(requests).toHaveLength(dispatched);
    expect(await attemptsOf(declined.intent)).toBe(1);
    await fake.invoke("read");
  });

  it("refuses a cancelled subscription checkout, whose settlement is cancelled", async () => {
    const cancelled = await declinedCheckout(true);
    await call(env.runtime, "oms_cancel_unpaid_order_owned", [`declined-cancel:${cancelled.order}`, cancelled.order, "buyer_cancelled", null, {}, time]);
    expect(await rail.readAttempt(cancelled.intent)).toMatchObject({ settlementStatus: "cancelled", intentStatus: "cancelled" });
    const reads = readsSoFar();
    providerSaysDeclined(cancelled.providerRef);
    expect(await handoffFor(cancelled.order)).toBeUndefined();
    expect(readsSoFar()).toBe(reads);
    await fake.invoke("read");
    fake.assertDrained();
  });
});
