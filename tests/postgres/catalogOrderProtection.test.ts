import { readAccountRenewal } from "../../examples/neutral-store/host/account-renewal.ts";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createHash, createHmac, randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PaymentAdapter, PaymentRefundLookupResult } from "@openlup/platform/payments/contracts";
import { createStripeWebhookVerifyPort, referenceSignatureHeader, stripePaymentCapabilities } from "./checkoutUsMixedFixture.js";
import { composeOrderRefunds, settleRefundWebhook } from "../../examples/neutral-store/host/order-refund.ts";
import { confirmedRefund, enqueuePartialRefund } from "../../examples/neutral-store/host/post-purchase-mail.ts";
import { inspectReturn } from "../../examples/neutral-store/host/return-inspection.ts";
import * as operatorSchemas from "../../examples/neutral-store/shared/operator-operation-schemas.ts";
import { createPostgresOrderRefunds, refundSimulatedOrder, createPostgresProviderPaymentControlPort, createPostgresProviderPaymentRail, createPostgresPaymentWebhookControlPort, createPostgresSandboxPaymentSimulator, createVerifiedPaymentIngress } from "@openlup/platform/payments";
import { createPostgresDestinationPort } from "@openlup/platform/commerce/server/destinations";
import { createPostgresFulfillmentStockSyncPort } from "@openlup/platform/fulfillment";
import { createPostgresPromotionSchedule } from "@openlup/platform/promotions";
import { applyDemoSeed, demonstrationMarker } from "../../examples/neutral-store/installation/install.ts";
import { demoIdentifier } from "../../examples/neutral-store/owned/demo-seed.ts";
import { addBundle, addProduct, editableCart } from "../../examples/neutral-store/shared/cart-draft.ts";
import { emptyCart } from "../../examples/neutral-store/shared/offer.ts";
import { configurations } from "../../examples/neutral-store/owned/store.config.ts";
import { createNativeRenewalCodec, createPostgresPurchaseRenewalWriter, createPostgresRenewalStore, createPostgresSubscriptionCommandStore, resolveNativePurchaseGroupRefund } from "@openlup/platform/subscriptions";
import { createPostgresCommercePriceAuthorityReadPort, createPostgresCommerceReconciliationReadPort } from "@openlup/platform/commerce/server/postgres";
import { canonicalCatalogPriceSetupCommand, createCatalogPriceSetupHandler, createPostgresCatalogPriceSetupStore } from "@openlup/platform/pricing";
import type { CatalogFactsProvenance } from "@openlup/platform/pricing/contracts";
import type { NativeCheckoutDraftRequest } from "@openlup/platform/commerce/server/native-checkout";
import { createAcquisitionFinancialPolicy } from "../../examples/neutral-store/owned/acquisition-policy.ts";
import { canonicalCatalogDraftJson } from "@openlup/platform/catalog";
import { harness, providerPayment, restartedHost } from "./checkoutOrderRefunds.js";
import { acquisitionFixture, configured } from "./acquisitionAdmissionFixture.js";
import { captureSandboxPurchase } from "../helpers/captureSandboxPurchase.js";
import { postgresSetupTimeoutMs, postgresTeardownTimeoutMs } from "../helpers/postgresContainer.js";

const suffix = "_catalog_order_checkout_protection.sql";
const pair = { offerPolicyVersion: "commerce.offer-policy.v2", promotionEngineVersion: "promotion-engine.v2" };
const prefix = "catalog_price_setup_native_order_";
const claimRefusal = prefix + "claim_guard_unverified";
const guardRefusal = prefix + "guard_unverified";
const admissionRefusal = prefix + "admission_unverified";
const policyRefusal = prefix + "policy_pair_unverified";
const pgClock = `to_char(statement_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
const fixturePolicy = createAcquisitionFinancialPolicy();
const settings = { dunningTemplateSlug: "example-failed", recoveryUrlPath: "/recover", recoveryTemplateSlug: "example-recovered" };
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const val = async (db: Pool | PoolClient, sql: string, args: unknown[] = []) =>
  (await db.query(sql, args)).rows[0]?.value;
const readiness = (db: Pool | PoolClient) => val(db, "SELECT public.commerce_offer_policy_v2_readiness() AS value");
const refuses = (work: Promise<unknown>, message: string = claimRefusal, code = "55000") =>
  expect(work).rejects.toMatchObject({ code, message });
const money = (amountMinor: number, currency = "XXX") => ({ amountMinor, currency });

let f: Awaited<ReturnType<typeof acquisitionFixture>>, read: Pool;

async function configure(owner: Pool, currency = "XXX") {
  await owner.query(`INSERT INTO public.commerce_settings(key,value_text)
    VALUES('settlement_region','ZZ'),('settlement_currency',$1)
    ON CONFLICT(key) DO UPDATE SET value_text=excluded.value_text`, [currency]);
  await owner.query("SELECT public.commerce_capture_offer_policy_v2_legacy_baseline()");
}
const v2 = (id: string, from: string, to: string | null = null) => ({
  ...configured(id), valid_from: from, valid_to: to, promotion_engine_version: "promotion-engine.v2",
  benefit_lane: "product", benefit_kind: "target_percentage", benefit_value_bps: 2400, benefit_value_minor: null, v2_mirror_of: null,
});
async function promotion(db: Pool | PoolClient, row: ReturnType<typeof v2>) {
  await db.query("INSERT INTO public.commerce_promotion_definitions(promotion_id,definition,active) VALUES($1,$2,true)", [row.id, row]);
  return row;
}
const clock = (db: Pool | PoolClient) => val(db, `SELECT ${pgClock} AS value`) as Promise<string>;
const fromYesterday = (db: Pool) => val(db, "SELECT to_char((statement_timestamp() AT TIME ZONE 'UTC')-interval '1 day','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS value") as Promise<string>;
const selector = (db: Pool | PoolClient, at: string) => val(db, "SELECT public.catalog_price_setup_acquisition_terms($1) AS value", [at]);

beforeAll(async () => {
  f = await acquisitionFixture();
  await configure(f.owner);
  read = await f.publication();

}, postgresSetupTimeoutMs);
afterAll(() => f?.close(), postgresTeardownTimeoutMs);
beforeEach(async () => {
  await f.owner.query(`UPDATE public.commerce_orders SET created_at=statement_timestamp()-interval '25 hours'
    WHERE created_at >= statement_timestamp()-interval '24 hours'`);
  await f.owner.query("UPDATE public.commerce_promotion_definitions SET active=false WHERE active");
});

interface PurchaseOptions {
  mode?: "subscription" | "one_time";
  discount?: string;
  extraDiscount?: string;
  threshold?: number;
  shipping?: number;
  terms?: Record<string, unknown>;
  legacy?: boolean;
  bound?: boolean;
  skipAcquisitionAdapter?: boolean;
  clientId?: string;
  useAcquisitionAdapter?: boolean;
  coSettle?: boolean;
  reviewedSelection?: boolean;
  reviewedCode?: string;
  derived?: { quantity: number; unit: number; discount: number; facts: CatalogFactsProvenance };
  /** Another product in the same order. */
  second?: { quantity: number; unit: number };
}
async function purchaseDraft(store: typeof f, options: PurchaseOptions = {}) {
  const { mode = "one_time", threshold = 500, shipping = 0 } = options;
  const promotionIds = [options.discount, options.extraDiscount].filter(id => id !== undefined);
  const discount = options.derived?.discount ?? 240;
  const orderDiscount = discount * promotionIds.length;
  const clientId = options.clientId ?? await store.client();
  const quote = (await store.request("unused", false)).quoteSnapshot.quote;
  quote.context = {
    mode, cadenceDays: mode === "subscription" ? 28 : null, promoCodes: [],
    pricingPolicy: options.legacy
      ? { offerPolicyVersion: "commerce.offer-policy.v1", promotionEngineVersion: "promotion-engine.v1" } : pair,
    shippingTerms: { version: "shipping-threshold.v1", currency: "XXX", flatMinor: 50, freeThresholdMinor: threshold },
    ...(options.terms && { acquisitionTerms: options.terms, acquisitionCapability: "subscription-acquisition.v1" }),
  };
  const line = quote.lines[0]!;
  if (options.derived) {
    const { quantity, unit, facts } = options.derived;
    const subtotal = money(unit * quantity);
    Object.assign(line, { quantity, unitPriceGross: money(unit), lineSubtotalGross: subtotal, catalogFacts: facts });
    Object.assign(line.tax, { netAmount: subtotal, grossAmount: subtotal });
    quote.subtotalGross = subtotal;
  }
  if (options.second) {
    const id = randomUUID(), sku = "SECOND-" + id, { quantity, unit } = options.second, subtotal = money(unit * quantity);
    await store.owner.query("INSERT INTO public.catalog_products(id,slug,name) VALUES($1,$2,'Second item')", [id, sku.toLowerCase()]);
    await store.owner.query("INSERT INTO public.catalog_skus(id,product_id,sku,title,sellable_in_subscription) VALUES($1,$1,$2,'Second item',true)", [id, sku]);
    await store.owner.query("INSERT INTO public.price_entries(price_list_id,variant_id,unit_price_minor) VALUES($1,$2,$3)", [store.list, id, unit]);
    const { catalogFacts: _facts, ...copy } = structuredClone(line) as typeof line & { catalogFacts?: unknown };
    Object.assign(copy, { sku, productSlug: sku.toLowerCase(), quantity, unitPriceGross: money(unit), lineSubtotalGross: subtotal });
    Object.assign(copy.tax, { netAmount: subtotal, grossAmount: subtotal });
    (quote.lines as unknown[]).push(copy);
    quote.subtotalGross = money(quote.subtotalGross.amountMinor + subtotal.amountMinor);
  }
  quote.discounts = promotionIds.map(promotionId => ({ promotionId, appliesTo: "order_total", amountOffMinor: discount, reasonCode: "example" }));
  if (options.reviewedCode) {
    quote.discounts[0]!.code = options.reviewedCode;
    Object.assign(quote.context, { promoCodes: [options.reviewedCode], promotionDigest: digest("reviewed definition") });
  }
  quote.discountTotalGross = money(orderDiscount);
  quote.shippingGross = money(shipping);
  quote.netTotal = quote.totalGross = money(quote.subtotalGross.amountMinor - orderDiscount + shipping);
  const input: NativeCheckoutDraftRequest = { idempotencyKey: `purchase:${randomUUID()}`, quoteSnapshot: { contractVersion: "commerce.v0", quote } };
  const submit = { schemaVersion: 1, ownerNamespace: "example:checkout", clientId, lane: "example-checkout", requestKey: input.idempotencyKey,
    acceptanceTokenDigest: options.terms || options.reviewedSelection || options.reviewedCode ? digest(input.idempotencyKey) : null,
    submitDigest: digest(options.derived ? JSON.stringify({ clientId, requestKey: input.idempotencyKey }) : clientId) };
  if (options.reviewedSelection) {
    const purchaseSelection = { schemaVersion: 2, configuration: "fixture",
      lines: [{ lineKey: "item", sku: line.sku, quantity: line.quantity, mode: "one_time" }] };
    Object.assign(quote.context, { purchaseSelection,
      selectionAcceptanceDigest: digest(canonicalCatalogDraftJson(["selection-acceptance.v1",submit,{ purchaseSelection }])) });
  }
  if (options.reviewedCode) Object.assign(quote.context, {
    promotionAcceptanceDigest: digest(canonicalCatalogDraftJson(["promotion-acceptance.v1",submit,quote.context])) });
  const session = await store.runtime.connect();
  let result;
  try {
    if (mode === "subscription" && (options.terms || options.useAcquisitionAdapter) && !options.skipAcquisitionAdapter) {
      const port = store.checkout.createPostgresAcquisitionCheckoutPersistence({
        async connect() {
          return {
            async query(sql, args) {
              if (sql === "COMMIT" && options.bound !== false) await session.query("SELECT public.catalog_admission_attach_legacy_submit($1,$2,$3)", [input.idempotencyKey,clientId,submit]);
              return session.query(sql, args);
            },
            release() {},
          };
        },
      }, { financialPolicy: fixturePolicy, regionCode: "ZZ", isAcquisitionDiscount: d => d.promotionId === options.discount });
      result = await port.createOrderDraft(input, { clientId });
    } else {
      await session.query("BEGIN");
      result = await store.checkout.createPostgresNativeCheckoutPersistence(session).createOrderDraft(input, { clientId });
      if (options.bound !== false) await session.query("SELECT public.catalog_admission_attach_legacy_submit($1,$2,$3)", [input.idempotencyKey,clientId,submit]);
      await session.query("COMMIT");
    }
  } catch (error) {
    await session.query("ROLLBACK");
    throw error;
  } finally { session.release(); }

  const id = result.orderDraft.orderId.slice(6);
  const at = await clock(store.runtime);
  if (mode === "subscription") {
    await store.runtime.query("SELECT public.subscription_declare_provisional_activation($1,$2,28,$3)", [`declare:${id}`,id,at]);
    await createPostgresDestinationPort(store.runtime).registerOrder({ orderId: id, idempotencyKey: `destination:${id}`, now: at,
      address: { recipientName: "Example Buyer", line1: "1 Example Lane", city: "Example", postalCode: "00000", country: "ZZ" } });
  }
  return { id, clientId, input, submit, result, quote, line, at };
}
async function startPurchase(store: typeof f, options: PurchaseOptions = {}) {
  const { id, clientId, input, submit, result, quote, line, at } = await purchaseDraft(store, options);
  const shipping = options.shipping ?? 0;
  const intent = await val(store.runtime, "SELECT public.commerce_open_settlement_intent($1,$2,'sandbox',$3,'XXX','{}',$4) AS value",
    [`intent:${id}`,id,quote.totalGross.amountMinor,at]);
  const intentId = String(intent.settlement.id);
  const simulator = createPostgresSandboxPaymentSimulator(store.runtime, settings);
  if (options.coSettle) {
    const attempt = await simulator.beginAttempt({ settlementIntentId: intentId, idempotencyKey: `attempt:${id}`, requestFingerprint: digest(id), at });
    for (const outcome of ["indeterminate","captured"] as const) {
      const time = await clock(store.runtime);
      const observation = await simulator.recordObservation({ attemptId: attempt.id, idempotencyKey: `${id}:${outcome}`, outcome, occurredAt: time });
      expect((await simulator.ingress.receive({ headers: {}, receivedAt: time, rawBody: new TextEncoder().encode(JSON.stringify({
        settlementIntentId: intentId, attemptId: attempt.id, observationId: observation.id,
      })) })).status).toBe(200);
    }
  } else {
    expect((await captureSandboxPurchase(simulator, { settlementIntentId: intentId, key: id, at: await clock(store.runtime) })).status).toBe(200);
  }
  async function activate({ complete = true } = {}) {
    const unitAmountMinor = line.unitPriceGross.amountMinor;
    const writer = createPostgresPurchaseRenewalWriter(store.runtime);
    await writer.register(id, { settlementChannelKey: "sandbox", authorizationRef: "example:authorization", unattendedChargeAuthorizedAt: at,
      payerAccountRef: "example:payer", methodRef: "example:method", methodEvidenceRef: "example:evidence", stockSourceKey: "example:stock",
      templateId: "example:template", cadenceDays: 28, currency: "XXX", lines: [{ lineOrdinal: 1, sku: line.sku, quantity: line.quantity, unitAmountMinor }],
      shippingAmountMinor: shipping, acquisitionRef: options.discount ?? "example:acquisition",
      renewalTerms: { version: "native.renewal-terms.v1", linePricing: [{ sku: line.sku, quantity: line.quantity, unitAmountMinor, isAddon: false, quoteLine: { ...line } }] } });
    await store.runtime.query("SELECT public.subscription_activate_from_captured_payment_with_edit_window($1,$2,$3,72)",
      [`activate:${id}`,id,digest(intentId)]);
    if (complete) await writer.complete(id);
  }
  return { id, intentId, clientId, input, submit, result, activate };
}
async function edit(work: (db: PoolClient) => Promise<void>, owner = f.owner) {
  const db = await owner.connect();
  try {
    await db.query("BEGIN");
    await work(db);
  } finally { await db.query("ROLLBACK"); db.release(); }
}
async function assertReadyOrder(db: Pool | PoolClient = read, count = 1) {
  const result = await readiness(db);
  expect(result).toMatchObject({ contractVersion: "commerce-offer-policy-v2-readiness.v1", evidence: {
    automaticV2MoneyCheckedCount: count, automaticV2MoneyMismatchCount: 0,
  } });
  return result;
}

// Each probe rolls back even successful writes, so all paths see the same sale and list.
async function probePriceWrites(blocked: boolean, recordEvidence?: (db: PoolClient) => Promise<void>) {
  await edit(async db => {
    if (recordEvidence) {
      await recordEvidence(db);
      await db.query("SAVEPOINT readiness");
      await refuses(readiness(db), guardRefusal);
      await db.query("ROLLBACK TO readiness");
    }
    const actor = randomUUID(), other = randomUUID();
    await db.query("INSERT INTO public.platform_human_principals(principal_id,email) VALUES($1,$2)", [actor, `${actor}@example.invalid`]);
    await db.query(`INSERT INTO public.platform_human_memberships(principal_id,role,membership_state,membership_provenance,membership_accepted_at)
      VALUES($1,'admin','active','legacy',clock_timestamp())`, [actor]);
    await db.query("SELECT set_config('request.jwt.claims',$1,true)", [JSON.stringify({ sub: actor, role: "authenticated" })]);
    await db.query(`INSERT INTO public.catalog_skus(id,product_id,sku,title,sellable_in_subscription)
      VALUES($1,$2,$3,'Another item',true)`, [other,f.product,`OTHER-${other}`]);
    const entryId = await val(db, `UPDATE public.price_entries SET mode='one_time',min_qty=1,amount_kind='gross'
      WHERE price_list_id=$1 AND variant_id=$2 RETURNING id AS value`, [f.list, f.product]);
    await db.query(`WITH revision AS (SELECT gen_random_uuid() AS id,date_trunc('milliseconds',now()) AS starts)
      INSERT INTO public.subscription_price_policy_revisions
        (id,price_list_id,region_code,currency,channel,revision_no,discount_bps,rounding_quantum_minor,rounding_rule,effective_from,digest)
      SELECT id,$1,'ZZ','XXX','D2C',1,500,10,'FLOOR_TO_QUANTUM',starts,
        public.catalog_price_setup_policy_digest(id,1,$1,'ZZ','XXX','D2C',starts,NULL,500,10,'FLOOR_TO_QUANTUM')
      FROM revision`, [f.list]);
    const probe = async (execute: () => Promise<unknown>, matches: object) => {
      await db.query("SAVEPOINT probe");
      if (blocked) await refuses(execute(), guardRefusal);
      else expect(await execute()).toMatchObject(matches);
      await db.query("ROLLBACK TO probe");
    };
    await db.query("SET LOCAL ROLE authenticated");
    for (const variantId of [f.product, other]) {
      const expected = variantId === other ? { entryId: null, unitPriceMinor: null } : { entryId, unitPriceMinor: 1000 };
      const bytes = canonicalCatalogPriceSetupCommand({ schemaVersion: 1, commandKey: randomUUID(), variantId,
        priceListId: f.list, mode: "one_time", minQty: 1, amountKind: "gross", unitPriceMinor: 1200, expected });
      await probe(() => val(db, "SELECT public.catalog_price_setup_preview($1,$2,1200) AS value", [variantId,f.list]),
        { proposed: { readiness: expect.any(Object) } });
      await probe(() => val(db, "SELECT public.catalog_price_setup_apply($1,$2) AS value", [bytes,digest(bytes)]),
        { outcome: "committed" });
    }
  });
}

it("checks first price and reprice across buyers before and after a provider sale and refunds", async () => {
  const first = await startPurchase(f);
  await startPurchase(f, { clientId: first.clientId });
  const row = await promotion(f.owner, v2("example:price-probe", await fromYesterday(f.owner)));
  await startPurchase(f, { discount: row.id });
  await assertReadyOrder(read, 3);
  await probePriceWrites(false);
  const order = await purchaseDraft(f);
  const payment = await providerPayment(f, order.id, order.at, 1000);
  for (const stage of ["paid","partial","full"]) {
    if (stage === "partial") await payment.refund("partially_refunded",300,"partial");
    if (stage === "full") await payment.refund("refunded",700,"final");
    expect(await val(f.owner,"SELECT status AS value FROM public.commerce_orders WHERE id=$1",[order.id]))
      .toBe(stage === "full" ? "refunded" : "paid");
    expect(await val(f.owner,"SELECT payment_status AS value FROM public.payment_provider_states WHERE id=$1",[payment.intentId]))
      .toBe(stage === "full" ? "refunded" : stage === "partial" ? "partially_refunded" : "succeeded");
    await refuses(readiness(read), guardRefusal);
    await probePriceWrites(true);
  }
});

async function qualifiedPurchase(order: Pick<Awaited<ReturnType<typeof purchaseDraft>>, "id" | "clientId" | "quote" | "at">,
  store: typeof f = f, opened?: string) {
  const provider = "synthetic-provider", account = "fixture-account";
  const { id, clientId, quote } = order, { amountMinor, currency } = quote.totalGross;
  const control = createPostgresProviderPaymentControlPort(store.runtime, settings);
  const { id: intent } = opened ? { id: opened } : await control.createIntent({ idempotencyKey: "intent:" + id, targetKind: "one_time_order",
    orderId: id, amountMinor, currency, metadata: {}, channelKey: provider, at: order.at });
  const request = { idempotencyKey: "prepare:" + id, paymentIntentId: intent, provider,
    providerIdempotencyKey: "provider:" + id, providerRequestFingerprint: digest(id), providerFlow: "one_time_payment" as const,
    requestPayload: { clientId, orderRef: id, purpose: "initial", orderMode: "one_time", mode: "test", amountMinor, currency } };
  const { paymentAttemptId: attempt } = await control.prepareProviderAttempt(request);
  const remote = "payment:" + attempt;
  await control.finalizeProviderAttempt({ ...request, idempotencyKey: "finalize:" + id, paymentAttemptId: attempt,
    providerAttemptId: remote, providerSessionId: null, attemptStatus: "processing", nextActionKind: null, responsePayload: {} });
  const webhook = createPostgresPaymentWebhookControlPort(store.runtime, settings);
  const at = new Date(Math.ceil(Date.parse(order.at) / 1000) * 1000).toISOString();
  const event = { provider, providerEventId: "capture:" + id, providerPaymentId: remote,
    paymentIntentId: intent, paymentAttemptId: attempt, eventType: "payment.succeeded" as const,
    amountMinor, currency, occurredAt: at, capturedAmountBasis: "provider_capture_v1" as const,
    rawPayload: { captureTimeBasis: "signed_event_v1", livemode: false, providerAccountRef: account,
      openlupEvidence: { providerOccurredAt: at }, openlupReceipt: { receivedAt: at } } };
  const { paymentEventId } = await webhook.ingestPaymentEvent(event);
  const result = { idempotencyKey: "apply:" + id, paymentIntentId: intent, paymentEventId,
    resultStatus: "succeeded" as const, occurredAt: at, failureReason: null };
  await webhook.applyPaymentResult!(result);
  expect((await webhook.ingestPaymentEvent(event)).paymentEventId).toBe(paymentEventId);
  await webhook.applyPaymentResult!(result);
  return { provider, account, intent, attempt, paymentEventId, webhook, event };
}

it("requires a qualified one-time provider payment and a consistent result before new prices", async () => {
  const order = await purchaseDraft(f);
  const { provider, account, intent, attempt, paymentEventId, event, webhook } = await qualifiedPurchase(order);
  await refuses(readiness(read), guardRefusal);
  await f.owner.query(`INSERT INTO public.payment_capture_time_test_qualification VALUES(true,now(),$1,'signed_webhook',$2)`, [provider,account]);
  try {
    expect(await val(f.owner, "SELECT kind AS value FROM public.payment_read_capture_time($1,NULL)", [order.id])).toBe("authoritative");
    await assertReadyOrder();
    await probePriceWrites(false);
    for (const [sql, value] of [
      ["UPDATE public.payment_capture_time_test_qualification SET provider_account_ref='other' WHERE provider_ref=$1", provider],
      ["UPDATE public.payment_provider_attempts SET request_payload=request_payload||jsonb_build_object('clientId',gen_random_uuid()) WHERE id=$1", attempt],
      ["UPDATE public.payment_provider_attempts SET request_payload=jsonb_set(request_payload,'{mode}',to_jsonb('live'::text)) WHERE id=$1", attempt],
      ["UPDATE public.payment_provider_attempts SET amount_minor=amount_minor+1 WHERE id=$1", attempt],
      ["UPDATE public.payment_truth_events SET event_fingerprint=repeat('0',64) WHERE settlement_intent_id=$1", intent],
      [`INSERT INTO public.payment_provider_reconciliation_runs(provider,payment_attempt_id,local_status,provider_status,idempotency_key)
        VALUES('synthetic-provider',$1,'succeeded','failed','conflict')`, attempt],
      ["UPDATE public.payment_provider_states SET provider_payment_id='copied' WHERE id=$1", intent],
      ["DELETE FROM public.payment_provider_receipts WHERE scope='commerce.payment_result.apply' AND idempotency_key=$1", "apply:" + order.id],
      ["UPDATE public.payment_provider_attempt_evidence SET signature_verified=false WHERE id=$1", paymentEventId],
    ] as const) await edit(async db => {
      expect((await db.query(sql,[value])).rowCount).toBe(1);
      await refuses(readiness(db), guardRefusal);
    });
    const conflictingMoney = money(event.amountMinor + 1, event.currency);
    for (const payload of [{ observedMoney: conflictingMoney }, { normalizedStatus: "succeeded", ...conflictingMoney }]) {
      await probePriceWrites(true, async db => {
        await db.query(`SELECT public.commerce_payment_control_record_reconciliation(
          $1,$2,$3,$4,$5,'succeeded','succeeded','observed',$6,$7)`,
        ["read:" + order.id, provider, event.providerPaymentId, intent, attempt, event.occurredAt, payload]);
      });
    }
    await probePriceWrites(true, async db => {
      await db.query(`SELECT public.payment_truth_record_reconciliation(
        id,$2,$3,'observed','refused',$4,'authorization_refused',NULL,'{}',$5,$6,$7)
        FROM public.payment_truth_events WHERE settlement_intent_id=$1`,
      [intent, "refused:" + order.id, digest("refused:" + order.id), event.occurredAt,
        settings.dunningTemplateSlug, settings.recoveryUrlPath, settings.recoveryTemplateSlug]);
    });
    await webhook.ingestPaymentEvent({ ...event, providerEventId: "second:" + order.id, amountMinor: event.amountMinor+1 });
    await refuses(readiness(read), guardRefusal);
    await probePriceWrites(true);
  } finally { await f.owner.query("DELETE FROM public.payment_capture_time_test_qualification WHERE singleton"); }
});

it("admits a qualified provider test payment for a reviewed discount code, never an unqualified or refunded one", async () => {
  const row = await promotion(f.owner, v2("example:code", await fromYesterday(f.owner)));
  const { id, ...order } = await purchaseDraft(f, { discount: row.id, reviewedCode: "SAVE24" });
  const { provider, account } = await qualifiedPurchase({ id, ...order });
  await refuses(readiness(read));
  await f.owner.query("INSERT INTO public.payment_capture_time_test_qualification VALUES(true,now(),$1,'signed_webhook',$2)", [provider,account]);
  try {
    await assertReadyOrder();
    await probePriceWrites(false);
    for (const sql of ["UPDATE public.commerce_orders SET status='refunded' WHERE id=$1",
      `UPDATE public.payment_provider_attempts SET request_payload=jsonb_set(request_payload,'{mode}','"live"')
        WHERE settlement_intent_id=(SELECT id FROM public.commerce_settlement_intents WHERE order_id=$1)`]) await edit(async db => {
      await db.query("SET LOCAL session_replication_role='replica'");
      expect((await db.query(sql,[id])).rowCount).toBe(1);
      await evaluateEdited(db,claimRefusal);
    });
  } finally { await f.owner.query("DELETE FROM public.payment_capture_time_test_qualification"); }
});

// Persist a reviewed gross selection through the native draft and provider ports.
// This does not enable provider checkout for selections in the starter.
async function withRefundPurchase(selection: boolean, work: (fixture: {
  orderId: string;
  intent: string;
  refund: (index: number, amountMinor: number, reversal?: "refund" | "chargeback") => Promise<{ eventId: string; replay: () => Promise<void> }>;
}) => Promise<void>, settles = false) {
  const order = await purchaseDraft(f, { reviewedSelection: selection, threshold: 1001, shipping: 50 });
  const { provider, account, intent, attempt, webhook, event } = await qualifiedPurchase(order);
  const refund = async (index: number, amountMinor: number, reversal?: "refund" | "chargeback") => {
    const providerEventId = `evt:${order.id}:${index}`;
    const originalPaymentMoney = money(event.amountMinor);
    const ingress = createVerifiedPaymentIngress({ provider, paymentControlPort: webhook,
      ...(settles && { createPorts: received => ({ paymentControlPort: settleRefundWebhook(f.runtime, { capabilities: { ...stripePaymentCapabilities, providerKind: provider } },
        received, webhook, db => createPostgresPaymentWebhookControlPort(db, settings)) }) }),
      verifyPort: { async verifyAndNormalize() {
        return { kind: "money", provider, providerEventId, providerPaymentRef: event.providerPaymentId,
          providerOccurredAt: event.occurredAt, fingerprint: digest(JSON.stringify([providerEventId, amountMinor, reversal])),
          intentRef: intent, attemptRef: attempt, outcome: "refunded", money: originalPaymentMoney,
          providerAuditPayload: { livemode: false, providerAccountRef: account },
          refund: reversal
            ? { operationId: providerEventId, originalPaymentMoney, kind: "full-reversal", reason: reversal }
            : { operationId: providerEventId, originalPaymentMoney, kind: "event-delta", refundedMoney: money(amountMinor) } };
      } },
    });
    const receive = () => ingress.receive({ receivedAt: event.occurredAt, rawBody: new Uint8Array(), headers: {} });
    const first = await receive();
    expect(first).toMatchObject({ status: 200, data: { replayed: false, paymentEventId: expect.any(String) } });
    const eventId = String(first.data.paymentEventId);
    return { eventId, async replay() {
      expect(await receive()).toMatchObject({ status: 200, data: { paymentEventId: eventId, replayed: true } });
    } };
  };
  await f.owner.query("INSERT INTO public.payment_capture_time_test_qualification VALUES(true,now(),$1,'signed_webhook',$2)", [provider,account]);
  try { await work({ orderId: order.id, intent, refund }); }
  finally { await f.owner.query("DELETE FROM public.payment_capture_time_test_qualification WHERE singleton"); }
}

it("keeps a refund that the store did not request under review", async () => {
  await withRefundPurchase(false, async ({ refund }) => {
    await assertReadyOrder();
    await refund(1,1050);
    await refuses(readiness(read), guardRefusal);
    await probePriceWrites(true);
  });
});

it("admits a reconciled partial refund and final delivery once, refusing pending or ambiguous positions", async () => {
  await withRefundPurchase(true, async ({ orderId, intent, refund }) => {
    const { port, command, evidence, calls } = harness(f, orderId);
    for (const [index, target, amount, remaining] of [
      [1,command(1),1000,50],
      [2,command(),50,0],
    ] as const) {
      expect(await port.request(target)).toMatchObject({ status: "pending", amountMinor: amount });
      await refuses(readiness(read), guardRefusal);
      const { eventId, replay } = await refund(index,amount);
      await replay();
      await refuses(readiness(read), guardRefusal);
      const result = await port.reconcile(evidence(target,index));
      expect(result).toMatchObject({ status: "settled", amountMinor: amount,
        positions: [{ sourceOrdinal: index === 1 ? 1 : 0, lineKey: index === 1 ? "item" : "delivery:0", amountMinor: amount }] });
      await replay();
      expect(await port.reconcile(evidence(target,index))).toEqual({ ...result, replayed: true });
      expect(calls).toHaveLength(index);
      expect(await val(f.owner, `SELECT count(*)::int AS value FROM public.payment_provider_transitions
        WHERE provider_event_id=$1 AND transition_kind='refund'`, [eventId])).toBe(index === 1 ? 1 : 2);
      if (remaining === 0) await edit(async db => {
        expect((await db.query(`DELETE FROM public.payment_provider_receipts
          WHERE scope='commerce.payment_result.apply' AND idempotency_key=$1`, ["order-refund-complete:" + result.id])).rowCount).toBe(1);
        await refuses(readiness(db), guardRefusal);
      });
      expect(await val(f.runtime,"SELECT public.payment_order_refund_balance($1) AS value",[orderId]))
        .toMatchObject({ status: "confirmed", remainingMinor: remaining, currency: "XXX" });
      await assertReadyOrder();
      await probePriceWrites(false);
      for (const [sql, value] of [
        [`UPDATE public.payment_order_refund_requests SET positions=jsonb_set(positions,'{0,lineKey}','"other"') WHERE id=$1`,result.id],
        [`UPDATE public.payment_order_refund_requests SET positions=positions||positions WHERE id=$1`,result.id],
        ["UPDATE public.payment_order_refund_requests SET from_minor=from_minor+1 WHERE id=$1",result.id],
        ["UPDATE public.payment_provider_attempt_evidence SET amount_minor=amount_minor-1 WHERE id=$1",eventId],
        ["UPDATE public.payment_provider_attempt_evidence SET currency='XTS' WHERE id=$1",eventId],
        ["UPDATE public.payment_provider_attempt_evidence SET event_fingerprint=repeat('0',64) WHERE id=$1",eventId],
        [`INSERT INTO public.payment_provider_transitions(settlement_intent_id,payment_attempt_id,provider_event_id,
          transition_kind,from_status,to_status,reason,idempotency_key,occurred_at,payload)
          SELECT settlement_intent_id,payment_attempt_id,provider_event_id,transition_kind,from_status,to_status,
            reason,'duplicate:'||idempotency_key,occurred_at,payload FROM public.payment_provider_transitions
          WHERE provider_event_id=$1 AND transition_kind='refund' AND to_status='partially_refunded'`,eventId],
        [`UPDATE public.payment_provider_attempt_evidence SET payload=jsonb_set(payload,'{providerAccountRef}','"other"') WHERE id=$1`,eventId],
        ["DELETE FROM public.payment_provider_receipts WHERE scope='commerce.payment_result.apply' AND idempotency_key=$1", "provider-webhook:synthetic-provider:evt:" + orderId + ":" + index + ":apply"],
        ["UPDATE public.payment_truth_events SET event_fingerprint=repeat('0',64) WHERE settlement_intent_id=$1",intent],
      ] as const) await edit(async db => {
        expect((await db.query(sql,[value])).rowCount).toBe(1);
        await refuses(readiness(db), guardRefusal);
      });
    }
  });
});

it("admits a signed full-reversal refund only after reconciling the entire charge", async () => {
  await withRefundPurchase(true, async ({ orderId, refund }) => {
    const { port, command, evidence } = harness(f, orderId);
    const target = command();
    expect(await port.request(target)).toMatchObject({ status: "pending", amountMinor: 1050 });
    const { eventId, replay } = await refund(1,1050,"refund");
    await refuses(readiness(read), guardRefusal);
    expect(await port.reconcile(evidence(target,1))).toMatchObject({ status: "settled", amountMinor: 1050,
      positions: [{ sourceOrdinal: 1, amountMinor: 1000 }, { sourceOrdinal: 0, amountMinor: 50 }] });
    await replay();
    expect(await val(f.runtime,"SELECT public.payment_order_refund_balance($1) AS value",[orderId]))
      .toMatchObject({ status: "confirmed", remainingMinor: 0, currency: "XXX" });
    await assertReadyOrder();
    await probePriceWrites(false);
    for (const change of [{ reason: "chargeback" }, { operationId: "other" },
      { originalPaymentMoney: money(1050,"XTS") }, { refundedMoney: money(1050) }]) await edit(async db => {
      expect((await db.query(`UPDATE public.payment_provider_attempt_evidence SET payload=jsonb_set(payload,
        '{openlupEvidence,refund}',(payload#>'{openlupEvidence,refund}') || $2::jsonb) WHERE id=$1`, [eventId,change])).rowCount).toBe(1);
      await refuses(readiness(db), guardRefusal);
    });
  });
});

it("blocks a dispute even after a reconciled partial refund", async () => {
  await withRefundPurchase(true, async ({ orderId, refund }) => {
    const { port, command, evidence } = harness(f, orderId);
    const target = command(1);
    await port.request(target);
    await refund(1,1000);
    await port.reconcile(evidence(target,1));
    await assertReadyOrder();
    await refund(2,1050,"chargeback");
    await refuses(readiness(read), guardRefusal);
    await probePriceWrites(true);
  });
});

const refundLine = { kind: "lines", lines: [{ sourceOrdinal: 1, quantity: 1 }] } as const;
const refundRest = { kind: "remaining" } as const;

it("refunds a test purchase in parts once per confirmation and keeps prices open", async () => {
  const { id: orderId, clientId } = await startPurchase(f, { threshold: 1001, shipping: 50 });
  const refunds = composeOrderRefunds(f.runtime);
  const preview = async (target?: typeof refundLine | typeof refundRest) => {
    const result = await refunds.preview({ orderId, ...(target ? { target } : {}) });
    if (!result.ok) throw new Error(result.code);
    return operatorSchemas.refundPreviewResult.parse(result.value);
  };
  expect(await preview()).toMatchObject({ blocked: null, simulated: true, paidMinor: 1050, refundedMinor: 0,
    lines: [{ sourceOrdinal: 1, paidQuantity: 1, refundableQuantity: 1 }], offer: { target: refundRest, amountMinor: 1050 } });
  expect(await preview(refundLine)).toMatchObject({ offer: { target: refundLine, amountMinor: 1000, refundedMinor: 0 } });
  const part = { orderId, target: refundLine, confirmed: { amountMinor: 1000, refundedMinor: 0 }, commandKey: randomUUID() };
  expect(await refunds.refund({ ...part, confirmed: { amountMinor: 999, refundedMinor: 0 } }))
    .toEqual({ ok: false, code: "order_refund_amount_changed" });
  // Two clicks in one tab share the key. Another tab has its own key and the same confirmation.
  const clicks = await Promise.all([refunds.refund(part), refunds.refund(part)]);
  expect(clicks.map(click => click.ok && click.replayed).sort()).toEqual([false, true]);
  expect(await refunds.refund({ ...part, target: refundRest, commandKey: randomUUID() })).toMatchObject({ ok: false });
  expect(await refunds.refund({ ...part, target: refundRest })).toEqual({ ok: false, code: "order_refund_review_required" });
  expect(await val(f.owner, "SELECT count(*)::int AS value FROM public.payment_simulator_refunds")).toBe(1);
  await assertReadyOrder();
  await probePriceWrites(false);
  expect(await preview()).toMatchObject({ refundedMinor: 1000, lines: [{ refundableQuantity: 0 }], offer: { amountMinor: 50, refundedMinor: 1000 } });
  const rest = { orderId, target: refundRest, confirmed: { amountMinor: 50, refundedMinor: 1000 } };
  const tabs = await Promise.all([1, 2].map(() => refunds.refund({ ...rest, commandKey: randomUUID() })));
  expect(tabs.map(tab => tab.ok).sort()).toEqual([false, true]);
  expect(await val(f.owner, "SELECT status AS value FROM public.commerce_orders WHERE id=$1", [orderId])).toBe("refunded");
  expect(await preview()).toMatchObject({ blocked: "refunded", offer: null, refundedMinor: 1050 });
  const principalId = await val(f.owner, "SELECT principal_id AS value FROM public.clients WHERE id=$1", [clientId]);
  if (principalId) expect(await createPostgresOrderRefunds({ db: f.runtime, adapter: harness(f, orderId).adapter })
    .forAccount({ orderId, clientId, principalId: String(principalId) })).toHaveLength(2);
  await assertReadyOrder();
  await probePriceWrites(false);
  for (const sql of ["UPDATE public.payment_simulator_refunds SET amount_minor=amount_minor-1 WHERE amount_minor=50",
    "DELETE FROM public.payment_simulator_refunds WHERE amount_minor=1000",
    "UPDATE public.payment_simulator_refunds SET positions=positions||positions WHERE amount_minor=50"]) await edit(async db => {
    expect((await db.query(sql)).rowCount).toBe(1);
    await refuses(readiness(db), guardRefusal);
  });
});

it("still refuses prices after a test purchase was only marked as refunded by hand", async () => {
  const { id: orderId } = await startPurchase(f);
  await f.owner.query(`UPDATE public.commerce_orders SET status='refunded',
    metadata=metadata||'{"source":"admin_manual_refund"}' WHERE id=$1`, [orderId]);
  await refuses(readiness(read), guardRefusal);
  await probePriceWrites(true);
  expect(await composeOrderRefunds(f.runtime).preview({ orderId })).toMatchObject({ ok: true, value: { blocked: "recorded", offer: null } });
});

async function receivedReturn(orderId: string, clientId: string, preview: (returnRef: string) => Promise<unknown>) {
  const returnRef = randomUUID(), actor = randomUUID();
  await f.owner.query("INSERT INTO public.commerce_operators(id,label) VALUES($1,'Operator')", [actor]);
  await f.owner.query(`INSERT INTO public.commerce_return_requests(id,order_id,requested_by,reason_code,status,refund_mode)
    VALUES ($1,$2,$3,'other','requested','full')`, [returnRef,orderId,clientId]);
  await f.owner.query(`INSERT INTO public.commerce_return_lines(return_request_id,order_item_id,quantity,restock_disposition,sku)
    SELECT $1,id,quantity,'quarantine','ignored' FROM public.commerce_order_items WHERE order_id=$2`, [returnRef,orderId]);
  expect(await preview(returnRef)).toMatchObject({ value: { blocked: "return_open", offer: null } });
  await f.runtime.query("SELECT public.commerce_return_approve($1,$2,$3,'partial',1000,NULL)", [randomUUID(),returnRef,actor]);
  expect(await preview(returnRef)).toMatchObject({ value: { blocked: "return_waiting", offer: null } });
  await f.runtime.query(`SELECT public.commerce_return_receive($1,$2,'intact',
    (SELECT jsonb_object_agg(line->>'orderItemId',line->'quantity')
     FROM jsonb_array_elements(public.commerce_return_contents($1)->'lines') line),$3)`, [returnRef,actor,randomUUID()]);
  expect(await preview(returnRef)).toMatchObject({ value: { blocked: null, offer: { target: refundLine, amountMinor: 1000 } } });
  return returnRef;
}

it("refunds the received items of a return once and shows the return as settled", async () => {
  const { id: orderId, clientId } = await startPurchase(f, { threshold: 1001, shipping: 50 });
  const refunds = composeOrderRefunds(f.runtime);
  const returnRef = await receivedReturn(orderId, clientId, ref => refunds.preview({ orderId, returnRef: ref }));
  const preview = () => refunds.preview({ orderId, returnRef });
  const input = { orderId, returnRef, confirmed: { amountMinor: 1000, refundedMinor: 0 } };
  expect(await refunds.refund({ ...input, target: refundRest, commandKey: randomUUID() })).toMatchObject({ ok: false });
  // Every tab uses the key of the return.
  const tabs = await Promise.all([1, 2].map(() => refunds.refund({ ...input, target: refundLine, commandKey: randomUUID() })));
  expect(tabs.map(tab => tab.ok && tab.replayed).sort()).toEqual([false, true]);
  expect(await preview()).toMatchObject({ value: { blocked: "refunded", refundedMinor: 1000 } });
  await assertReadyOrder();
});

// The reference card's signed running totals over an in-memory provider. Its transport test proves the adapter's own refund calls.
type HeldRefund = Extract<PaymentRefundLookupResult, { kind: "found" }> & { key?: string };
type CardWork = (shop: {
  orderId: string;
  clientId: string;
  total: number;
  held: HeldRefund[];
  sends: string[];
  provider: { reply: "ok" | "lost" | "never" | "refused"; complete: boolean; early: boolean; /** The host of an earlier release, which sent no mail. */ earlier?: boolean };
  refunds: ReturnType<typeof composeOrderRefunds>; adapter: PaymentAdapter;
  /** The signed refund event. Its running total covers every refund unless one is given. */
  deliver: (total?: number, payment?: string) => Promise<{ status: number }>;
  /** The refund ledger without the panel in front of it. */
  ledger: ReturnType<typeof createPostgresOrderRefunds>;
  /** The signed payment event. Without an amount the provider names none. */
  pay: (captured?: number) => Promise<{ status: number }>;
}) => Promise<void>;
async function cardPurchase(work: CardWork, options: Parameters<typeof purchaseDraft>[1] = { threshold: 1001, shipping: 50 }, paid = true) {
  const order = await purchaseDraft(f, options);
  const { id: orderId, clientId, at } = order;
  const account = "acct_fixture", amountMinor = order.quote.totalGross.amountMinor, provider = stripePaymentCapabilities.providerKind;
  const control = createPostgresProviderPaymentControlPort(f.runtime, settings);
  const { id: intent } = await control.createIntent({ idempotencyKey: "intent:" + orderId, targetKind: "one_time_order",
    orderId, amountMinor, currency: "XXX", metadata: {}, channelKey: provider, at });
  const request = { idempotencyKey: "prepare:" + orderId, paymentIntentId: intent, provider,
    providerIdempotencyKey: "provider:" + orderId, providerRequestFingerprint: digest(orderId), providerFlow: "one_time_payment" as const,
    requestPayload: { clientId, orderRef: orderId, purpose: "initial", orderMode: "one_time", mode: "test", amountMinor, currency: "XXX" } };
  const { paymentAttemptId } = await control.prepareProviderAttempt(request);
  const payment = "pi_" + digest(orderId).slice(0, 20);
  await control.finalizeProviderAttempt({ ...request, idempotencyKey: "finalize:" + orderId, paymentAttemptId,
    providerAttemptId: payment, providerSessionId: null, attemptStatus: "processing", nextActionKind: null, responsePayload: {} });
  await onCardAttempt(f, work, { orderId, clientId, amountMinor, currency: "XXX", at }, paid);
}

async function onCardAttempt(shop: typeof f, work: CardWork,
  { orderId, clientId, amountMinor, currency, at }: { orderId: string; clientId: string; amountMinor: number; currency: string; at: string }, paid = true) {
  const account = "acct_fixture", provider = stripePaymentCapabilities.providerKind;
  const payment = "pi_" + digest(orderId).slice(0, 20), charge = "ch_" + digest(orderId).slice(0, 20);
  const state: Parameters<CardWork>[0]["provider"] = { reply: "ok", complete: true, early: false };
  const held: HeldRefund[] = [], sends: string[] = [];
  const secret = "fixture", created = Math.ceil(Date.parse(at) / 1000);
  const unused = async () => { throw new Error("unused"); };
  const adapter: PaymentAdapter = {
    capabilities: { ...stripePaymentCapabilities, supportedCurrencies: [currency], refundCreate: "supported" },
    accountScope: { mode: "test", accountRef: account },
    attemptPort: { validateInput: unused, execute: unused }, readbackPort: { readPayment: unused },
    verifyPort: createStripeWebhookVerifyPort({ webhookSigningSecrets: [secret], mode: "test", clock: () => created, ownAccountRef: account }),
    async createRefund({ providerPaymentRef, providerIdempotencyKey, money: refunded }) {
      sends.push(providerIdempotencyKey);
      expect(providerPaymentRef).toBe(payment);
      if (state.reply === "refused") return { kind: "refused", refusal: { code: "hard_do_not_retry", hints: [] } };
      if (state.reply === "never") throw new Error("timeout");
      const refund = { status: "succeeded", providerRefundRef: "re_" + sends.length, money: refunded } as const;
      held.push({ kind: "found", ...refund, key: providerIdempotencyKey });
      if (state.early) expect(await deliver()).toMatchObject({ status: 200 });
      if (state.reply === "lost") throw new Error("timeout");
      return { kind: "accepted", ...refund };
    },
    async findRefund({ providerIdempotencyKey }) {
      return held.find(item => item.key === providerIdempotencyKey) ?? { kind: state.complete ? "absent" : "unknown" };
    },
  };
  const { ingress } = createPostgresProviderPaymentRail({ executor: shop.runtime, adapter, mode: "test", truth: settings,
    resolveMethodOwner: async () => null, resolveSavedMethodOwner: async () => null,
    composeWebhook: (event, port) => state.earlier ? port
      : settleRefundWebhook(shop.runtime, adapter, event, port, db => createPostgresPaymentWebhookControlPort(db, settings)) });
  const receive = (type: string, object: Record<string, unknown>) => {
    const rawBody = Buffer.from(JSON.stringify({ id: "evt_" + digest(JSON.stringify([type, object])).slice(0, 20), type, created, livemode: false, account,
      data: { object: { currency: currency.toLowerCase(), amount: amountMinor, ...object } } }));
    const signature = createHmac("sha256", secret).update(`${created}.`).update(rawBody).digest("hex");
    return ingress.receive({ rawBody, headers: { [referenceSignatureHeader]: `t=${created},v1=${signature}` }, receivedAt: new Date(created * 1000).toISOString() });
  };
  const deliver = (refunded = held.reduce((sum, item) => sum + (item.status === "failed" ? 0 : item.money.amountMinor), 0), of = payment) =>
    receive("charge.refunded", { id: of === payment ? charge : "ch_" + of, payment_intent: of, amount_refunded: refunded });
  const pay = (captured?: number) => receive("payment_intent.succeeded", { id: payment, latest_charge: charge, payment_method_types: ["card"],
    ...(captured === undefined ? {} : { amount_received: captured }) });
  if (paid) expect(await pay(amountMinor)).toMatchObject({ status: 200 });
  await shop.owner.query("INSERT INTO public.payment_capture_time_test_qualification VALUES(true,now(),$1,'signed_webhook',$2)", [provider,account]);
  try {
    await work({ orderId, clientId, total: amountMinor, held, sends, provider: state, deliver, pay, adapter,
      ledger: createPostgresOrderRefunds({ db: shop.runtime, adapter }), refunds: composeOrderRefunds(shop.runtime, { provider, mode: "test", adapter }) });
  } finally { await shop.owner.query("DELETE FROM public.payment_capture_time_test_qualification WHERE singleton"); }
}

it("sends one card refund for two clicks and opens prices after its signed event", async () => {
  await cardPurchase(async ({ orderId, sends, refunds, deliver }) => {
    await assertReadyOrder();
    const part = { orderId, target: refundLine, confirmed: { amountMinor: 1000, refundedMinor: 0 }, commandKey: randomUUID() };
    const clicks = await Promise.all([refunds.refund(part), refunds.refund(part), refunds.refund({ ...part, commandKey: randomUUID() })]);
    expect(clicks.filter(click => click.ok).length).toBeGreaterThan(0);
    expect(sends).toHaveLength(1);
    await refuses(readiness(read), guardRefusal);
    expect(await refunds.preview({ orderId })).toMatchObject({ value: { blocked: "pending", offer: null } });
    expect(await deliver()).toMatchObject({ status: 200 });
    expect(await deliver()).toMatchObject({ status: 200 });
    await assertReadyOrder();
    await probePriceWrites(false);
    const rest = { orderId, target: refundRest, confirmed: { amountMinor: 50, refundedMinor: 1000 }, commandKey: randomUUID() };
    expect(await refunds.refund({ ...rest, confirmed: { amountMinor: 1050, refundedMinor: 0 }, commandKey: randomUUID() }))
      .toEqual({ ok: false, code: "order_refund_amount_changed" });
    expect(sends).toHaveLength(1);
    expect(await refunds.refund(rest)).toMatchObject({ ok: true, value: { status: "pending", amountMinor: 50 } });
    expect(await deliver()).toMatchObject({ status: 200 });
    expect(await refunds.refund(rest)).toMatchObject({ ok: true, replayed: true, value: { status: "settled" } });
    expect(sends).toHaveLength(2);
    expect(await refunds.preview({ orderId })).toMatchObject({ value: { blocked: "refunded", refundedMinor: 1050 } });
    expect((await createPostgresCommerceReconciliationReadPort(f.owner, { installation: "fixture",
      provider: stripePaymentCapabilities.providerKind, account: "acct_fixture", mode: "test" }).read([orderId])).rows)
      .toMatchObject([{ evidencedRefundMinor: "1050", allocationStatus: "complete", refundAllocations: [{ amountMinor: "1000" }, { amountMinor: "50" }] }]);
    await assertReadyOrder();
    await probePriceWrites(false);
    await edit(async db => {
      expect((await db.query("UPDATE public.payment_order_refund_requests SET provider_ref=NULL WHERE provider_ref='re_2'")).rowCount).toBe(1);
      await refuses(readiness(db), guardRefusal);
    });
  });
});

it("keeps prices closed after a card refund made outside the store", async () => {
  await cardPurchase(async ({ orderId, held, refunds, deliver }) => {
    held.push({ kind: "found", status: "succeeded", providerRefundRef: "re_outside", money: money(300) });
    expect(await deliver()).toMatchObject({ status: 200 });
    await refuses(readiness(read), guardRefusal);
    await probePriceWrites(true);
    expect(await refunds.preview({ orderId })).toMatchObject({ value: { blocked: "observed", offer: null } });
    expect(await refunds.refund({ orderId, target: refundRest, confirmed: { amountMinor: 1050, refundedMinor: 0 }, commandKey: randomUUID() }))
      .toEqual({ ok: false, code: "order_refund_review_required" });
  });
});

it("accepts the signed refund event before the provider's reply", async () => {
  await cardPurchase(async ({ orderId, refunds, provider, sends }) => {
    provider.early = true;
    expect(await refunds.refund({ orderId, target: refundRest, confirmed: { amountMinor: 1050, refundedMinor: 0 }, commandKey: randomUUID() }))
      .toMatchObject({ ok: true, replayed: false, value: { status: "settled", amountMinor: 1050 } });
    expect(sends).toHaveLength(1);
    await assertReadyOrder();
  });
});

it("looks up a refund after a lost reply and never sends it again", async () => {
  await cardPurchase(async ({ orderId, refunds, provider, sends, deliver }) => {
    provider.reply = "lost";
    const input = { orderId, target: refundRest, confirmed: { amountMinor: 1050, refundedMinor: 0 }, commandKey: randomUUID() };
    expect(await refunds.refund(input)).toMatchObject({ ok: true, value: { status: "unknown" } });
    expect(await refunds.refund(input)).toMatchObject({ ok: true, replayed: true, value: { status: "unknown" } });
    expect(await refunds.refund({ ...input, commandKey: randomUUID() })).toMatchObject({ ok: false });
    expect(await deliver()).toMatchObject({ status: 200 });
    expect(await refunds.check(orderId)).toEqual({ ok: true, value: { orderId, status: "settled", tax: null } });
    expect(await refunds.check(orderId)).toEqual({ ok: true, value: { orderId, status: null, tax: null } });
    expect(sends).toHaveLength(1);
    await assertReadyOrder();
    await probePriceWrites(false);
  });
});

it("releases a refund that the provider never received only after an hour", async () => {
  await cardPurchase(async ({ orderId, refunds, provider, sends }) => {
    provider.reply = "never";
    const input = { orderId, target: refundRest, confirmed: { amountMinor: 1050, refundedMinor: 0 }, commandKey: randomUUID() };
    expect(await refunds.refund(input)).toMatchObject({ ok: true, value: { status: "unknown" } });
    const unknown = { ok: true, value: { orderId, status: "unknown", tax: null } };
    expect(await refunds.check(orderId)).toEqual(unknown);
    await f.owner.query(`UPDATE public.payment_order_refund_requests SET created_at=created_at-interval '61 minutes'
      WHERE intent_id=(SELECT id FROM public.commerce_settlement_intents WHERE order_id=$1)`, [orderId]);
    provider.complete = false;
    expect(await refunds.check(orderId)).toEqual(unknown);
    provider.complete = true;
    expect(await refunds.check(orderId)).toEqual({ ok: true, value: { orderId, status: "refused", tax: null } });
    expect(sends).toHaveLength(1);
    provider.reply = "refused";
    expect(await refunds.refund({ ...input, commandKey: randomUUID() })).toMatchObject({ ok: true, value: { status: "refused" } });
    expect(await refunds.preview({ orderId })).toMatchObject({ value: { blocked: null, offer: { amountMinor: 1050 } } });
    await assertReadyOrder();
  });
});

it("refunds a return after a changed amount and after a released attempt, still once", async () => {
  await cardPurchase(async ({ orderId, clientId, refunds, provider, sends, deliver }) => {
    const returnRef = await receivedReturn(orderId, clientId, ref => refunds.preview({ orderId, returnRef: ref }));
    const confirm = (amountMinor = 1000) => refunds.refund({ orderId, returnRef, target: refundLine,
      confirmed: { amountMinor, refundedMinor: 0 }, commandKey: randomUUID() });
    expect(await confirm(999)).toEqual({ ok: false, code: "order_refund_amount_changed" });
    expect(sends).toHaveLength(0);
    provider.reply = "never";
    expect(await confirm()).toMatchObject({ ok: true, value: { status: "unknown" } });
    expect(await confirm()).toMatchObject({ ok: true, replayed: true, value: { status: "unknown" } });
    await f.owner.query(`UPDATE public.payment_order_refund_requests SET created_at=created_at-interval '61 minutes'
      WHERE intent_id=(SELECT id FROM public.commerce_settlement_intents WHERE order_id=$1)`, [orderId]);
    expect(await refunds.check(orderId)).toEqual({ ok: true, value: { orderId, status: "refused", tax: null } });
    provider.reply = "ok";
    const tabs = await Promise.all([confirm(), confirm()]);
    expect(tabs.map(tab => tab.ok && tab.replayed).sort()).toEqual([false, true]);
    expect(sends).toHaveLength(2);
    expect(await deliver()).toMatchObject({ status: 200 });
    expect(await confirm()).toMatchObject({ ok: true, replayed: true, value: { status: "settled", amountMinor: 1000 } });
    expect(sends).toHaveLength(2);
    expect(await refunds.preview({ orderId, returnRef })).toMatchObject({ value: { blocked: "refunded" } });
    await assertReadyOrder();
  });
});

it.each([["no", undefined, 503], ["zero", 0, 409], ["a lower", 1049, 409], ["a higher", 1051, 409]] as const)(
  "refunds nothing after %s captured amount, and the whole payment once it is confirmed", async (_label, captured, status) => {
  await cardPurchase(async ({ orderId, refunds, ledger, sends, pay }) => {
    const whole = { orderId, target: refundRest, confirmed: { amountMinor: 1050, refundedMinor: 0 } };
    expect(await pay(captured)).toMatchObject({ status });
    expect(await refunds.preview({ orderId })).toMatchObject({ ok: true, value: { blocked: "unpaid", offer: null } });
    expect(await refunds.refund({ ...whole, commandKey: randomUUID() })).toEqual({ ok: false, code: "order_refund_review_required" });
    await expect(ledger.request({ ...whole, idempotencyKey: randomUUID() })).rejects.toThrow("payment_refund_capture_unproven");
    expect(sends).toHaveLength(0);
    expect(await pay(1050)).toMatchObject({ status: 200 });
    expect(await refunds.refund({ ...whole, commandKey: randomUUID() })).toMatchObject({ ok: true, value: { status: "pending", amountMinor: 1050 } });
    expect(sends).toHaveLength(1);
  }, undefined, false);
});

const bothRefunds = (["simulator", "card"] as const).flatMap(rail => (["one unit", "the rest"] as const).flatMap(chosen =>
  (["order", "return"] as const).map(first => [rail, chosen, first] as const)));
it.each(bothRefunds)("pays once when an order refund and a return refund meet (%s, %s, %s first)", async (rail, chosen, first) => {
  const work = async ({ orderId, clientId, refunds, sends, deliver }: Pick<Parameters<Parameters<typeof cardPurchase>[0]>[0],
    "orderId" | "clientId" | "refunds" | "sends"> & { deliver?: () => Promise<{ status: number }> }) => {
    const returnRef = await receivedReturn(orderId, clientId, ref => refunds.preview({ orderId, returnRef: ref }));
    const line = chosen === "one unit", orderKey = randomUUID(), returnKey = randomUUID();
    const order = () => refunds.refund({ orderId, target: line ? refundLine : refundRest, confirmed: { amountMinor: line ? 1000 : 1050, refundedMinor: 0 }, commandKey: orderKey });
    const goods = () => refunds.refund({ orderId, returnRef, target: refundLine, confirmed: { amountMinor: 1000, refundedMinor: 0 }, commandKey: returnKey });
    const answers = await Promise.all(first === "order" ? [order(), goods()] : [goods(), order()]);
    const paid = answers.flatMap(answer => answer.ok ? [answer.value.amountMinor] : []);
    expect(paid).toHaveLength(1);
    if (deliver) expect(await deliver()).toMatchObject({ status: 200 });
    // Both operators try again.
    await order();
    await goods();
    expect(await val(f.owner, "SELECT jsonb_agg(jsonb_build_array(r->'status',r->'amountMinor')) AS value FROM jsonb_array_elements(public.payment_order_refunds($1)) r", [orderId]))
      .toEqual([["settled", paid[0]]]);
    expect(sends).toHaveLength(rail === "card" ? 1 : 0);
  };
  if (rail === "card") return cardPurchase(work);
  const { id: orderId, clientId } = await startPurchase(f, { threshold: 1001, shipping: 50 });
  await work({ orderId, clientId, refunds: composeOrderRefunds(f.runtime), sends: [] });
});

const settledBy = (["simulator", "card"] as const).flatMap(rail => (["its own refund", "an order refund"] as const).map(by => [rail, by] as const));
it.each(settledBy)("pays nothing again when a settled return and a refund are repeated after a restart (%s, settled by %s)", async (rail, by) => {
  type Shop = Parameters<Parameters<typeof cardPurchase>[0]>[0];
  const work = async ({ orderId, clientId, refunds, sends, adapter, deliver }: Pick<Shop, "orderId" | "clientId" | "refunds"> & Partial<Shop>) => {
    const returnRef = await receivedReturn(orderId, clientId, ref => refunds.preview({ orderId, returnRef: ref })), own = by === "its own refund";
    const goods = { orderId, ...(own && { returnRef }), target: refundLine, confirmed: { amountMinor: 1000, refundedMinor: 0 }, commandKey: randomUUID() };
    const rest = { orderId, target: refundRest, confirmed: { amountMinor: 50, refundedMinor: 1000 }, commandKey: randomUUID() };
    const paid = () => val(f.owner, "SELECT jsonb_agg(r->'amountMinor' ORDER BY r->'amountMinor') AS value FROM jsonb_array_elements(public.payment_order_refunds($1)) r WHERE r->>'status'='settled'", [orderId]);
    const again = (amountMinor: number) => ({ ok: true, replayed: true, value: { status: "settled", amountMinor } });
    const first = await refunds.refund(goods);
    expect(first).toMatchObject({ ok: true, replayed: false });
    if (deliver) expect(await deliver()).toMatchObject({ status: 200 });
    if (!own) expect(await refunds.linkReturn({ returnRef, refundRef: first.ok ? first.receiptId : "" })).toMatchObject({ ok: true });
    expect(await refunds.preview({ orderId, returnRef })).toMatchObject({ value: { blocked: "refunded", refundedMinor: 1000 } });
    // The return is paid. It has no claim to the 50 that are left on the order.
    const spend = { ...rest, returnRef, commandKey: randomUUID() }, repeat = { ...goods, returnRef, commandKey: randomUUID() };
    const answers = [again(1000), own ? again(1000) : { ok: false }, { ok: false }];
    expect(await restartedHost(f.runtime, [goods, repeat, spend], adapter)).toMatchObject({ answers });
    expect(await paid()).toEqual([1000]);
    // The operator refunds the rest of the order. Another restart and a repeat of everything move no money.
    expect(await refunds.refund(rest)).toMatchObject({ ok: true, replayed: false, value: { amountMinor: 50 } });
    if (deliver) expect(await deliver()).toMatchObject({ status: 200 });
    expect(await restartedHost(f.runtime, [rest, goods, repeat, spend], adapter)).toMatchObject({ answers: [again(50), ...answers] });
    expect(await paid()).toEqual([50, 1000]);
    // The card provider ran through both restarts and saw one request for each refund.
    if (sends) expect(sends).toHaveLength(2);
  };
  if (rail === "card") return cardPurchase(work);
  const { id: orderId, clientId } = await startPurchase(f, { threshold: 1001, shipping: 50 });
  await work({ orderId, clientId, refunds: composeOrderRefunds(f.runtime) });
});

/** Approve a return of these units and receive it. Without `received` the approval still waits for the goods. */
async function approvedReturn(orderId: string, clientId: string, items: Record<number, number>, approvedMinor?: number, received = true) {
  const returnRef = randomUUID(), actor = randomUUID();
  await f.owner.query("INSERT INTO public.commerce_operators(id,label) VALUES($1,'Operator')", [actor]);
  await f.owner.query(`INSERT INTO public.commerce_return_requests(id,order_id,requested_by,reason_code,status,refund_mode)
    VALUES ($1,$2,$3,'other','requested','full')`, [returnRef,orderId,clientId]);
  await f.owner.query(`INSERT INTO public.commerce_return_lines(return_request_id,order_item_id,quantity,restock_disposition,sku)
    SELECT $1,id,($3::jsonb->>line_ordinal::text)::int,'quarantine','ignored' FROM public.commerce_order_items
    WHERE order_id=$2 AND $3::jsonb ? line_ordinal::text`, [returnRef,orderId,JSON.stringify(items)]);
  await f.runtime.query("SELECT public.commerce_return_approve($1,$2,$3,$4,$5,NULL)",
    [randomUUID(),returnRef,actor,approvedMinor === undefined ? "full" : "partial",approvedMinor ?? null]);
  if (received) await f.runtime.query(`SELECT public.commerce_return_receive($1,$2,'intact',
    (SELECT jsonb_object_agg(line->>'orderItemId',line->'quantity')
     FROM jsonb_array_elements(public.commerce_return_contents($1)->'lines') line),$3)`, [returnRef,actor,randomUUID()]);
  return returnRef;
}
const units = (quantity: number, shipping = 0, second?: { quantity: number; unit: number }): PurchaseOptions =>
  ({ threshold: shipping ? 50000 : 500, shipping, derived: { quantity, unit: 1000, discount: 0, facts: undefined as never }, ...(second && { second }) });
const lineItems = (items: Record<number, number>) => ({ kind: "lines" as const,
  lines: Object.entries(items).map(([ordinal, quantity]) => ({ sourceOrdinal: Number(ordinal), quantity })) });
type RefundTarget = Parameters<ReturnType<typeof composeOrderRefunds>["refund"]>[0]["target"];
/** One paid order on the simulator or on a card. `pay` confirms what the panel would show now. */
function returnShop(rail: "simulator" | "card", options: PurchaseOptions, work: (shop: {
  orderId: string;
  refunds: ReturnType<typeof composeOrderRefunds>;
  received: (items: Record<number, number>, approvedMinor?: number, received?: boolean) => Promise<string>;
  pay: (target: RefundTarget, amountMinor: number, returnRef?: string) => Promise<string>;
  /** The refund command without the panel, under the documented key of a return. */
  direct: (returnRef: string, target: RefundTarget, amountMinor: number) => Promise<string>;
  link: (returnRef: string) => Promise<string>;
  shown: (returnRef: string) => Promise<unknown>;
  /** What left the store, by the order's own refund records. */
  paid: () => Promise<number>;
  found: (returnRef: string) => Promise<string[]>;
}) => Promise<void>) {
  const open = async (orderId: string, clientId: string, refunds: ReturnType<typeof composeOrderRefunds>, settle: () => Promise<unknown>,
    request: (input: Parameters<typeof refundSimulatedOrder>[1]) => Promise<unknown>) => {
    const preview = async (returnRef: string) => {
      const result = await refunds.preview({ orderId, returnRef });
      if (!result.ok) throw new Error(result.code);
      return operatorSchemas.refundPreviewResult.parse(result.value);
    };
    const paid = async () => ((await val(f.owner, "SELECT public.payment_order_refunds($1) AS value", [orderId]) ?? []) as { status: string; amountMinor: number }[])
      .filter(refund => refund.status !== "refused").reduce((sum, refund) => sum + refund.amountMinor, 0);
    const found = async (returnRef: string) => (await preview(returnRef)).found.map(refund => refund.refundId);
    await work({ orderId, refunds, paid, found,
      received: (items, approvedMinor, received) => approvedReturn(orderId, clientId, items, approvedMinor, received),
      async pay(target, amountMinor, returnRef) {
        const answer = await refunds.refund({ orderId, ...(returnRef ? { returnRef } : {}), target, commandKey: randomUUID(),
          confirmed: { amountMinor, refundedMinor: await paid() } });
        await settle();
        return answer.ok ? "paid" : answer.code;
      },
      direct: async (returnRef, target, amountMinor) => request({ orderId, idempotencyKey: "return:" + returnRef, target,
        confirmed: { amountMinor, refundedMinor: await paid() } }).then(() => settle()).then(() => "paid", (error: Error) => error.message),
      async link(returnRef) {
        const answer = await refunds.linkReturn({ returnRef, refundRef: (await found(returnRef))[0] ?? randomUUID() });
        return answer.ok ? "linked" : answer.code;
      },
      async shown(returnRef) {
        const { blocked, offer } = await preview(returnRef);
        return [blocked ?? offer?.amountMinor, (await inspectReturn(f.runtime as Pool, returnRef, true))?.decision];
      } });
  };
  if (rail === "card") return cardPurchase(({ orderId, clientId, refunds, ledger, held, deliver }) => open(orderId, clientId, refunds,
    async () => { if (held.length) expect(await deliver()).toMatchObject({ status: 200 }); }, input => ledger.request(input)), options);
  return startPurchase(f, options).then(({ id, clientId }) => open(id, clientId, composeOrderRefunds(f.runtime), async () => {},
    input => refundSimulatedOrder(f.runtime, input)));
}
const closed = ["refunded", "settled"], undecided = ["return_refund_found", "review"];

describe.each(["simulator", "card"] as const)("a received return on the %s rail", rail => {
  it("counts settled units against return decisions without reserving the money twice", async () => {
    await returnShop(rail, units(1, 0, { quantity: 1, unit: 1000 }), async ({ received, pay, paid }) => {
      const first = await received({ 1: 1 }, 1000);
      expect(await pay(refundLine, 1000, first)).toBe("paid");
      await expect(received({ 1: 1 }, 1000, false)).rejects.toThrow("commerce_return_amount_exceeded");
      await received({ 2: 1 }, 1000, false);
      expect(await paid()).toBe(1000);
    });
  });

  it("serializes a correction against the actual payout and never pays a corrected mismatch", async () => {
    await returnShop(rail, units(1), async ({ received, pay, paid }) => {
      const id = await received({ 1: 1 }, 1000);
      const actor = (await f.owner.query("SELECT decided_by FROM public.commerce_return_requests WHERE id=$1", [id])).rows[0].decided_by;
      const correct = () => f.runtime.query("SELECT public.commerce_return_correct_amount($1,$2,$3,1000,0,999,'Adjust')",
        [randomUUID(), id, actor]);
      const [correction, payout] = await Promise.allSettled([correct(), pay(refundLine, 1000, id)]);
      const amount = (await f.owner.query("SELECT refund_amount_minor::int AS amount FROM public.commerce_return_requests WHERE id=$1", [id])).rows[0].amount;
      if (correction.status === "fulfilled") {
        expect(amount).toBe(999);
        expect(await paid()).toBe(0);
        expect(await pay(refundLine, 1000, id)).toBe("order_refund_return_amount");
      } else {
        expect(correction.reason.message).toBe("commerce_return_payment_review");
        expect(payout).toMatchObject({ status: "fulfilled", value: "paid" });
        expect(amount).toBe(1000);
        expect(await paid()).toBe(1000);
        await expect(correct()).rejects.toThrow("commerce_return_payment_review");
      }
    });
  });

  it("is paid only for its own items, up to the approved amount and after receipt", async () => {
    await returnShop(rail, units(2, 50), async ({ received, pay, direct, shown, paid }) => {
      const cheaper = await received({ 1: 1 }, 500), waiting = await received({ 1: 1 }, undefined, false);
      expect(await shown(cheaper)).toEqual(["return_amount", "review"]);
      expect(await pay(refundLine, 1000, cheaper)).toBe("order_refund_return_amount");
      expect(await direct(cheaper, refundLine, 1000)).toBe("payment_refund_return_amount");
      expect(await direct(cheaper, refundRest, 2050)).toBe("payment_refund_return_items");
      expect(await pay(refundLine, 1000, waiting)).toBe("order_refund_return_waiting");
      expect(await direct(waiting, refundLine, 1000)).toBe("payment_refund_return_waiting");
      expect(await paid()).toBe(0);
    });
  });

  it.each([["two full approvals", undefined, undefined], ["a full and a partial approval", undefined, 1000], ["two equal partial approvals", 1000, 1000]] as const)(
    "is closed only by its own payout (%s)", async (_label, one, other) => {
    await returnShop(rail, units(2, 50), async ({ received, pay, direct, shown, paid }) => {
      const [first, second] = [await received({ 1: 1 }, one), await received({ 1: 1 }, other)];
      expect(await pay(refundLine, 1000, first)).toBe("paid");
      expect(await shown(first)).toEqual(closed);
      expect(await shown(second)).toEqual([1000, "review"]);
      // Neither the delivery nor another unit is left to a paid return.
      expect(await pay(refundRest, 1050, first)).toBe("order_refund_review_required");
      expect(await paid()).toBe(1000);
      // An earlier host sends only the documented key. It gets the same decision, and a repeat pays nothing.
      expect(await direct(second, refundLine, 1000)).toBe("paid");
      expect(await direct(second, refundLine, 1000)).toBe("paid");
      expect(await shown(second)).toEqual(closed);
      expect(await paid()).toBe(2000);
    });
  });

  it("counts a matching unlinked refund only once before receipt", async () => {
    await returnShop(rail, units(3), async ({ received, pay, paid }) => {
      expect(await pay(refundLine, 1000)).toBe("paid");
      expect(await pay(lineItems({ 1: 2 }), 2000)).toBe("paid");
      await received({ 1: 1 }, undefined, false);
      await expect(received({ 1: 1 }, undefined, false)).rejects.toThrow("commerce_return_amount_exceeded");
      expect(await paid()).toBe(3000);
    });
  });

  it.each([["before", undefined], ["before", 1000], ["after", undefined], ["after", 1000]] as const)(
    "waits for the operator when an order refund came %s its approval (partial: %s)", async (when, approvedMinor) => {
    await returnShop(rail, units(3, 50), async ({ received, pay, direct, link, shown, found, paid }) => {
      if (when === "before") expect(await pay(refundLine, 1000)).toBe("paid");
      const returnRef = await received({ 1: 1 }, approvedMinor);
      if (when === "after") expect(await pay(refundLine, 1000)).toBe("paid");
      expect(await shown(returnRef)).toEqual(undecided);
      expect(await pay(refundLine, 1000, returnRef)).toBe("order_refund_return_refund_found");
      expect(await pay(refundRest, 2050, returnRef)).toBe("order_refund_return_refund_found");
      expect(await direct(returnRef, refundLine, 1000)).toBe("payment_refund_return_refund_found");
      expect(await paid()).toBe(1000);
      // It was goodwill, so the operator refunds the received unit from the order and names that refund.
      expect(await pay(refundLine, 1000)).toBe("paid");
      expect(await found(returnRef)).toHaveLength(2);
      expect(await link(returnRef)).toBe("linked");
      expect(await shown(returnRef)).toEqual(closed);
      expect(await paid()).toBe(2000);
    });
  });

  it.each([["all items", 0], ["a part of the order", 50]] as const)("is closed with another one by a single refund of both (%s)", async (_label, shipping) => {
    await returnShop(rail, units(1, shipping, { quantity: 1, unit: 500 }), async ({ orderId, refunds, received, pay, link, shown, found, paid }) => {
      const returns = [await received({ 1: 1 }), await received({ 2: 1 })] as const;
      expect(await pay(lineItems({ 1: 1, 2: 1 }), 1500)).toBe("paid");
      for (const returnRef of returns) expect(await shown(returnRef)).toEqual(undecided);
      for (const returnRef of returns) expect(await link(returnRef)).toBe("linked");
      for (const returnRef of returns) expect(await shown(returnRef)).toEqual(closed);
      // A repeated confirmation answers the same, and another refund cannot replace it.
      const [refundRef] = (await f.owner.query("SELECT refund_id FROM public.commerce_return_receipts WHERE return_request_id=$1", [returns[0]])).rows.map(row => row.refund_id);
      expect(await refunds.linkReturn({ returnRef: returns[0], refundRef })).toEqual({ ok: true, replayed: true, orderId,
        value: { returnRequestId: returns[0], refundId: refundRef, amountMinor: 1500, approvedMinor: null } });
      expect(await refunds.linkReturn({ returnRef: returns[0], refundRef: randomUUID() })).toEqual({ ok: false, code: "order_refund_return_refunded" });
      expect(await found(returns[0])).toEqual([]);
      expect(await paid()).toBe(1500);
    });
  });

  it.each([
    ["two equal returns and an earlier goodwill refund", 3, [{ 1: 1 }, { 1: 1 }], [undefined, undefined], true],
    ["a smaller return paid from the order", 4, [{ 1: 2 }, { 1: 1 }], [undefined, undefined], false],
    ["returns with different approvals", 3, [{ 1: 1 }, { 1: 1 }], [500, undefined], false],
  ] as const)("offers nothing until the operator decides between %s", async (_label, quantity, items, amounts, goodwill) => {
    await returnShop(rail, units(quantity, 50), async ({ received, pay, link, shown, paid }) => {
      if (goodwill) expect(await pay(refundLine, 1000)).toBe("paid");
      const first = await received(items[0], amounts[0]), second = await received(items[1], amounts[1]);
      if (!goodwill) expect(await pay(refundLine, 1000)).toBe("paid");
      const owed = 1000 * items[0][1];
      expect([await shown(first), await shown(second)]).toEqual([undecided, undecided]);
      expect(await pay(lineItems(items[0]), owed, first)).toBe("order_refund_return_refund_found");
      expect(await pay(lineItems(items[1]), 1000, second)).toBe("order_refund_return_refund_found");
      expect(await paid()).toBe(1000);
      expect(await link(second)).toBe("linked");
      expect(await shown(second)).toEqual(closed);
      // The other return is now payable for its own items, but never above its approval.
      expect(await shown(first)).toEqual([amounts[0] === undefined ? owed : "return_amount", "review"]);
      expect(await pay(lineItems(items[0]), owed, first)).toBe(amounts[0] === undefined ? "paid" : "order_refund_return_amount");
      expect(await paid()).toBe(amounts[0] === undefined ? 1000 + owed : 1000);
    });
  });

  it("closes a shipping-inclusive settlement before whole-order approval without another payout", async () => {
    await returnShop(rail, units(2, 50), async ({ received, pay, shown, paid }) => {
      expect(await pay(refundRest, 2050)).toBe("paid");
      const ref = await received({ 1: 2 });
      expect(await shown(ref)).toEqual(closed);
      expect(await paid()).toBe(2050);
    });
  });

  it("is paid for a whole order, with the delivery only under a full approval", async () => {
    await returnShop(rail, units(2, 50), async ({ received, pay, shown, paid }) => {
      const returnRef = await received({ 1: 2 }, 2000);
      expect(await shown(returnRef)).toEqual([2000, "review"]);
      expect(await pay(refundRest, 2050, returnRef)).toBe("order_refund_return_items");
      expect(await pay(lineItems({ 1: 2 }), 2000, returnRef)).toBe("paid");
      expect(await shown(returnRef)).toEqual(closed);
      expect(await paid()).toBe(2000);
    });
    for (const earlier of [false, true]) await returnShop(rail, units(2, 50), async ({ received, pay, shown, paid }) => {
      if (earlier) expect(await pay(refundLine, 1000)).toBe("paid");
      const returnRef = await received({ 1: 2 }), rest = earlier ? 1050 : 2050;
      expect(await shown(returnRef)).toEqual([rest, earlier ? "review" : "request_remaining"]);
      expect(await pay(refundRest, rest, returnRef)).toBe("paid");
      expect(await shown(returnRef)).toEqual(closed);
      expect(await paid()).toBe(2050);
    });
  });

  it("is paid under its documented key with its items in any order, and never with one named twice", async () => {
    await returnShop(rail, units(2, 50, { quantity: 1, unit: 500 }), async ({ received, direct, shown, paid }) => {
      const returnRef = await received({ 1: 2, 2: 1 }, 2500);
      const lines = (...ordinals: [number, number][]) => ({ kind: "lines" as const, lines: ordinals.map(([sourceOrdinal, quantity]) => ({ sourceOrdinal, quantity })) });
      expect(await direct(returnRef, lines([1, 1], [2, 1], [1, 1]), 2500)).toMatch(/^payment_refund_/u);
      expect(await paid()).toBe(0);
      expect(await direct(returnRef, lines([2, 1], [1, 2]), 2500)).toBe("paid");
      expect(await shown(returnRef)).toEqual(closed);
      expect(await paid()).toBe(2500);
    });
  });

  it("refuses a refund that does not cover it, belongs to another order or is already used", async () => {
    await returnShop(rail, units(4, 50), async ({ received, pay, refunds, link, found, paid }) => {
      const larger = await received({ 1: 2 }), smaller = await received({ 1: 1 }), equal = await received({ 1: 1 });
      const refundRef = await val(f.owner, "SELECT id AS value FROM public.payment_simulator_refunds LIMIT 1") ?? randomUUID();
      expect(await refunds.linkReturn({ returnRef: smaller, refundRef })).toEqual({ ok: false, code: "order_refund_return_payable" });
      expect(await pay(refundLine, 1000)).toBe("paid");
      expect(await found(larger)).toEqual([]);
      const [own] = await found(smaller);
      for (const [returnRef, ref] of [[larger, own!], [smaller, refundRef]] as const)
        expect(await refunds.linkReturn({ returnRef, refundRef: ref })).toEqual({ ok: false, code: "order_refund_return_not_covered" });
      // Two tabs name the same refund for two returns. It has units for one.
      const answers = await Promise.all([smaller, equal].map(returnRef => refunds.linkReturn({ returnRef, refundRef: own! })));
      expect(answers.map(answer => answer.ok).sort()).toEqual([false, true]);
      expect(await link(randomUUID())).toBe("order_refund_return_open");
      expect(await paid()).toBe(1000);
    });
  });
});

it("lets one of a payout and a confirmation decide a return", async () => {
  await returnShop("simulator", units(3, 50), async ({ orderId, refunds, received, pay, found, shown, paid }) => {
    expect(await pay(refundLine, 1000)).toBe("paid");
    const returnRef = await received({ 1: 1 }), [refundRef] = await found(returnRef);
    const payout = () => refunds.refund({ orderId, returnRef, target: refundLine, confirmed: { amountMinor: 1000, refundedMinor: 1000 }, commandKey: randomUUID() });
    const answers = await Promise.all([payout(), refunds.linkReturn({ returnRef, refundRef: refundRef! }), payout()]);
    expect(answers.map(answer => answer.ok)).toEqual([false, true, false]);
    expect(await shown(returnRef)).toEqual(closed);
    expect(await paid()).toBe(1000);
  });
});

it("keeps the stored payout of a return out of reach of the runtime role and of another isolation level", async () => {
  await returnShop("simulator", units(3, 50), async ({ received, pay, found, shown }) => {
    expect(await pay(refundLine, 1000)).toBe("paid");
    const returnRef = await received({ 1: 1 }), [refundRef] = await found(returnRef);
    await expect(f.runtime.query("UPDATE public.commerce_return_receipts SET refund_id=$2 WHERE return_request_id=$1", [returnRef, refundRef]))
      .rejects.toMatchObject({ code: "42501" });
    for (const [name, args] of [["store", [returnRef, null, refundRef]], ["claim", [randomUUID(), returnRef, "{}", 1]], ["named", [randomUUID(), "return:x", "{}"]]] as const)
      await expect(f.runtime.query(`SELECT public.payment_return_refund_${name}(${args.map((_, index) => "$" + (index + 1)).join()})`, [...args]))
        .rejects.toMatchObject({ code: "42501" });
    for (const level of ["REPEATABLE READ", "SERIALIZABLE"]) {
      const db = await f.runtime.connect();
      try {
        await db.query("BEGIN ISOLATION LEVEL " + level);
        await expect(db.query("SELECT public.payment_return_refund_link($1,$2)", [returnRef, refundRef]))
          .rejects.toThrow("payment_return_refund_requires_read_committed");
      } finally { await db.query("ROLLBACK"); db.release(); }
    }
    expect(await shown(returnRef)).toEqual(undecided);
  });
});

it("shows for every reason to send no refund whether the return is already paid, before it names another way to pay", async () => {
  await returnShop("simulator", units(6, 50, { quantity: 2, unit: 500 }), async ({ orderId, refunds, received, pay, found }) => {
    for (let refund = 0; refund < 2; refund += 1) expect(await pay(refundLine, 1000)).toBe("paid");
    const linked = await received({ 1: 1 });
    expect(await refunds.linkReturn({ returnRef: linked, refundRef: (await found(linked))[0]! })).toMatchObject({ ok: true });
    /** One refund could have paid the first return, none covers the second one, and the last one is still owed. */
    const returns = [await received({ 1: 1 }), await received({ 1: 2 }), linked, await received({ 1: 1 }, undefined, false), await received({ 2: 1 })];
    const card = stripePaymentCapabilities.providerKind, settled = 2000;
    const taxed = (context = {}) => ({ quoteSnapshot: { quote: { taxIncluded: false, context } } });
    const mixed = taxed({ paymentChannel: card, purchaseSelection: { lines: [{ mode: "one_time" }, { mode: "subscription" }] } });
    const connected = (mode: string, state: string) => ({ channel_key: card, metadata: mode === "full" ? taxed() : mixed, tax: { mode, state } });
    // The order row that causes each reason. The return decision itself comes from the database.
    type Case = { row: Record<string, unknown>; /** The same order after the reason's own next step. */ then?: Record<string, unknown> };
    const stays: Record<string, Case> = {
      pending: { row: { refunds: [{ status: "pending", amountMinor: 1 }] } },
      unknown: { row: { refunds: [{ status: "unknown", amountMinor: 1 }] } },
      observed: { row: { observed: settled + 1 } },
      tax_items_observed: { row: { observed: settled + 1, metadata: mixed } },
      tax_provider_observed: { row: { observed: settled + 1, metadata: taxed() } },
      review: { row: { balance: { status: "payment_review" } } },
      tax_correction: { row: { correction_due: true } },
      unpaid: { row: { intent_status: "open" } },
      recorded: { row: { metadata: { source: "admin_manual_refund" } } },
    };
    // The way out of these is another way to pay, or a step that may never end. The answer of the return comes first.
    const yields: Record<string, Case> = {
      group: { row: { group_open: true }, then: { group_open: false } },
      tax_sale: { row: connected("lines", "sale_pending"), then: connected("lines", "ready") },
      provider: { row: { channel_key: "another-provider" } },
      renewal: { row: { channel_key: card, renewal: true } },
      renewal_simulator: { row: { renewal: true } },
      tax_simulator: { row: { metadata: taxed() } },
      tax_items: { row: { channel_key: card, metadata: mixed } },
      tax_provider: { row: { channel_key: card, metadata: taxed() } },
      tax_part: { row: connected("full", "ready") },
    };
    const refunded = { status: "refunded", total: settled };
    /** Each of these comes from the return and not from its order. */
    const own = ["return_open", "return_waiting", "return_items", "return_amount", "return_refund_found"];
    expect([...Object.keys(stays), ...Object.keys(yields), ...own, "refunded"].sort()).toEqual([...operatorSchemas.refundBlocks].sort());

    const shown = async (row: Record<string, unknown>, returnRef: string, decision?: unknown) => {
      const pool = { query: async (sql: string, args: unknown[]) => {
        const result = await f.runtime.query(sql, args), [first] = result.rows;
        return first && "intent_status" in first ? { rows: [{ ...first, ...row }] } : decision && first && "decision" in first ? { rows: [{ decision }] } : result;
      } } as unknown as Pool;
      const preview = await composeOrderRefunds(pool, { provider: card, mode: "test", adapter: { capabilities: { ...stripePaymentCapabilities, refundCreate: "supported" } } },
        { corrects: async () => true } as unknown as Parameters<typeof composeOrderRefunds>[2]).preview({ orderId, returnRef });
      if (!preview.ok) throw new Error(preview.code);
      const { blocked, found: choices } = operatorSchemas.refundPreviewResult.parse(preview.value);
      return blocked === "return_refund_found" ? blocked + ":" + choices.length : blocked;
    };
    const all = (row: Record<string, unknown>) => Promise.all(returns.map(returnRef => shown(row, returnRef)));
    const answers = ["return_refund_found:1", "return_refund_found:0", "refunded", "return_waiting"];
    expect(await all({})).toEqual([...answers, null]);
    for (const [reason, { row }] of Object.entries(stays)) expect.soft(await all(row), reason).toEqual(returns.map(() => reason));
    for (const [reason, { row, then }] of Object.entries(yields)) {
      expect.soft(await all(row), reason).toEqual([...answers, reason]);
      if (then) expect.soft(await all(then), reason + " after its next step").toEqual([...answers, null]);
    }
    // Nothing is left to refund, so only a refund that covers the return can still be named.
    expect.soft(await all(refunded), "refunded").toEqual(["return_refund_found:1", ...returns.slice(1).map(() => "refunded")]);
    for (const row of [{}, yields.provider!.row]) {
      expect.soft(await shown(row, randomUUID())).toBe("return_open");
      expect.soft(await shown(row, returns[0]!, { state: "return_items" })).toBe("return_items");
    }
    expect.soft(await shown({}, await received({ 2: 1 }, 300))).toBe("return_amount");
  });
});

it("lets the operator name a refund from the provider's dashboard while the store sends no live refunds", async () => {
  await cardPurchase(async ({ orderId, clientId, held, ledger, sends, deliver }) => {
    const live = composeOrderRefunds(f.runtime, { provider: stripePaymentCapabilities.providerKind, mode: "live",
      adapter: { capabilities: { ...stripePaymentCapabilities, refundCreate: "supported" } } });
    const returnRef = await approvedReturn(orderId, clientId, { 1: 1 }, 1000);
    const shown = async () => {
      const preview = await live.preview({ orderId, returnRef });
      if (!preview.ok) throw new Error(preview.code);
      return [preview.value.blocked, (await inspectReturn(f.runtime as Pool, returnRef, true))?.decision, preview.value.found.length];
    };
    expect(await shown()).toEqual(["provider", "review", 0]);
    held.push({ kind: "found", status: "succeeded", providerRefundRef: "re_dashboard", money: money(1000) });
    expect(await deliver()).toMatchObject({ status: 200 });
    expect(await shown()).toEqual(["observed", "review", 0]);
    const providerEventId = await val(f.owner, `SELECT e.provider_event_id AS value FROM public.payment_provider_attempt_evidence e
      JOIN public.commerce_settlement_intents i ON i.id=e.settlement_intent_id WHERE i.order_id=$1 AND e.event_type='payment.refunded'`, [orderId]) as string;
    expect(await ledger.recordExternal({ orderId, idempotencyKey: randomUUID(), target: refundLine, providerEventId })).toMatchObject({ status: "settled", amountMinor: 1000 });
    // The refund is recorded. The panel must not ask for it again.
    expect(await shown()).toEqual(["return_refund_found", "review", 1]);
    await expect(enqueuePartialRefund(f.runtime, returnRef)).rejects.toThrow("starter_refund_unconfirmed");
    const preview = await live.preview({ orderId, returnRef });
    expect(await live.linkReturn({ returnRef, refundRef: preview.ok ? preview.value.found[0]!.refundId : "" })).toMatchObject({ ok: true, replayed: false });
    expect(await shown()).toEqual(["refunded", "settled", 0]);
    expect(await enqueuePartialRefund(f.runtime, returnRef)).toEqual(expect.any(String));
    expect(sends).toHaveLength(0);
  }, units(2, 50));
});

it("names the own refund of a subscription group in the return of its goods, and offers no second one", async () => {
  await cardPurchase(async ({ orderId, clientId, refunds, ledger, sends, deliver }) => {
    // The group was paid for and never activated, so its two units are refunded on their own.
    await f.owner.query("INSERT INTO public.subscription_purchase_groups(order_id,cadence_days,source_ordinals) VALUES($1,28,'{1}')", [orderId]);
    const shown = async (returnRef?: string) => {
      const preview = await refunds.preview({ orderId, ...(returnRef ? { returnRef } : {}) });
      if (!preview.ok) throw new Error(preview.code);
      return [preview.value.blocked, preview.value.offer, preview.value.found.map(refund => refund.amountMinor)];
    };
    const returnRef = await approvedReturn(orderId, clientId, { 1: 1 });
    expect(await shown(returnRef)).toEqual(["group", null, []]);
    const resolve = () => resolveNativePurchaseGroupRefund(f.runtime, orderId, 28), { lines } = await resolve();
    expect(await ledger.request({ orderId, idempotencyKey: randomUUID(), target: { kind: "lines", lines } })).toMatchObject({ status: "pending", amountMinor: 2000 });
    expect(await deliver()).toMatchObject({ status: 200 });
    expect(await resolve()).toEqual({ status: "refunded", lines: [] });
    expect([await shown(returnRef), await shown()]).toEqual([["return_refund_found", null, [2000]], ["group", null, []]]);
    const pay = () => refunds.refund({ orderId, returnRef, target: refundLine, confirmed: { amountMinor: 1000, refundedMinor: 2000 }, commandKey: randomUUID() });
    expect(await pay()).toEqual({ ok: false, code: "order_refund_review_required" });
    const preview = await refunds.preview({ orderId, returnRef });
    expect(await refunds.linkReturn({ returnRef, refundRef: preview.ok ? preview.value.found[0]!.refundId : "" })).toMatchObject({ ok: true });
    expect(await shown(returnRef)).toEqual(["refunded", null, []]);
    expect(await pay()).toEqual({ ok: false, code: "order_refund_review_required" });
    expect(sends).toHaveLength(1);
  }, units(2, 50));
});

/** The mails about refunds that wait for this order, by amount. The worker checks each one again before it sends. */
async function refundMails(orderId: string) {
  const { rows } = await f.owner.query(`SELECT payload FROM public.outbox_events WHERE aggregate_id=$1
    AND event_type='commerce.order.refund_processed' ORDER BY (payload->>'refundCents')::int`, [orderId]);
  for (const { payload } of rows) {
    expect(await confirmedRefund(f.runtime, orderId, payload)).toBe(true);
    expect(await confirmedRefund(f.runtime, orderId, { ...payload, ...(payload.refundedCents ? { refundedCents: 9999 } : { refundCents: 1049 }) })).toBe(false);
    expect(await confirmedRefund(f.runtime, orderId, { ...payload, currency: "XTS" })).toBe(false);
  }
  return rows.map(({ payload }) => payload.refundCents);
}

it.each(["simulator", "card"] as const)("queues one confirmation for each settled refund, with its own amount (%s)", async rail => {
  type Shop = Parameters<Parameters<typeof cardPurchase>[0]>[0];
  const work = async ({ orderId, clientId, refunds, deliver }: Pick<Shop, "orderId" | "clientId" | "refunds"> & Partial<Shop>) => {
    const part = { orderId, target: refundLine, confirmed: { amountMinor: 1000, refundedMinor: 0 }, commandKey: randomUUID() };
    const rest = { orderId, target: refundRest, confirmed: { amountMinor: 50, refundedMinor: 1000 }, commandKey: randomUUID() };
    await Promise.all([refunds.refund(part), refunds.refund(part)]);
    // The provider has taken the request. No money is confirmed before its signed event.
    if (deliver) expect(await refundMails(orderId)).toEqual([]);
    if (deliver) for (let time = 0; time < 2; time++) expect(await deliver()).toMatchObject({ status: 200 });
    expect(await refundMails(orderId)).toEqual([1000]);
    // Naming the return that this refund paid, now or by an adapter, sends nothing more.
    const returnRef = await approvedReturn(orderId, clientId, { 1: 1 }, 1000), preview = await refunds.preview({ orderId, returnRef });
    expect(await refunds.linkReturn({ returnRef, refundRef: preview.ok ? preview.value.found[0]!.refundId : "" })).toMatchObject({ ok: true });
    expect(await enqueuePartialRefund(f.runtime, returnRef)).toBe(await enqueuePartialRefund(f.runtime, returnRef));
    expect(await refundMails(orderId)).toEqual([1000]);
    // The last part completes the order. Its mail states the whole amount, as before.
    expect(await refunds.refund(rest)).toMatchObject({ ok: true, replayed: false });
    if (deliver) for (let time = 0; time < 2; time++) expect(await deliver()).toMatchObject({ status: 200 });
    expect(await refunds.refund(rest)).toMatchObject({ ok: true, replayed: true });
    expect(await refundMails(orderId)).toEqual([1000, 1050]);
  };
  if (rail === "card") return cardPurchase(work);
  const { id: orderId, clientId } = await startPurchase(f, { threshold: 1001, shipping: 50 });
  await work({ orderId, clientId, refunds: composeOrderRefunds(f.runtime) });
});

it("queues one confirmation for each refund when the provider's events carry single refunds", async () => {
  await withRefundPurchase(true, async ({ orderId, refund }) => {
    const { port, command } = harness(f, orderId);
    for (const [index, target, amount, mails] of [[1, command(1), 1000, [1000]], [2, command(), 50, [1000, 1050]]] as const) {
      expect(await port.request(target)).toMatchObject({ status: "pending", amountMinor: amount });
      await (await refund(index, amount)).replay();
      expect(await refundMails(orderId)).toEqual(mails);
    }
    expect(await val(f.owner, "SELECT status AS value FROM public.commerce_orders WHERE id=$1", [orderId])).toBe("refunded");
  }, true);
});

it("records every single refund that the provider reports, also above the order total", async () => {
  await withRefundPurchase(true, async ({ orderId, refund }) => {
    // From the dashboard, so no request of the store completes the order. The bank returned the 50 and the merchant sends them again.
    for (const [index, amount, mails] of [[1, 1000, [1000]], [2, 50, [1000, 1050]], [3, 50, [50, 1000, 1050]], [4, 30, [30, 50, 1000, 1050]]] as const) {
      await (await refund(index, amount)).replay();
      expect(await refundMails(orderId)).toEqual(mails);
    }
  }, true);
});

it("returns the event of a completed order to an adapter that confirms the return which completed it", async () => {
  const { id: orderId, clientId } = await startPurchase(f), refunds = composeOrderRefunds(f.runtime);
  expect(await refunds.refund({ orderId, target: refundLine, confirmed: { amountMinor: 1000, refundedMinor: 0 }, commandKey: randomUUID() })).toMatchObject({ ok: true });
  const returnRef = await approvedReturn(orderId, clientId, { 1: 1 }, 1000), preview = await refunds.preview({ orderId, returnRef });
  expect(await refunds.linkReturn({ returnRef, refundRef: preview.ok ? preview.value.found[0]!.refundId : "" })).toMatchObject({ ok: true });
  const own = await val(f.owner, "SELECT id AS value FROM public.outbox_events WHERE idempotency_key=$1", ["order_refund_processed:" + orderId]);
  expect(await enqueuePartialRefund(f.runtime, returnRef)).toBe(own);
  expect(await refundMails(orderId)).toEqual([1000]);
});

it("sends no order mail for the refund of another payment", async () => {
  await cardPurchase(async ({ orderId, deliver, refunds }) => {
    // A payment that the store never booked.
    expect((await deliver(1050, "pi_unbooked")).status).toBe(200);
    // One that it knows, but that did not pay the order.
    await f.owner.query(`INSERT INTO public.payment_provider_attempts SELECT (jsonb_populate_record(a,jsonb_build_object('id',gen_random_uuid(),
      'provider_attempt_id','pi_second','idempotency_key',a.idempotency_key||':second',
      'status','failed'))).* FROM public.payment_provider_attempts a
      JOIN public.commerce_settlement_intents i ON i.id=a.settlement_intent_id WHERE i.order_id=$1`, [orderId]);
    expect((await deliver(1050, "pi_second")).status).toBe(200);
    expect(await refundMails(orderId)).toEqual([]);
    expect(await refunds.preview({ orderId })).toMatchObject({ value: { refundedMinor: 0 } });
    expect(await val(f.owner, "SELECT status AS value FROM public.commerce_orders WHERE id=$1", [orderId])).not.toBe("refunded");
  });
});

it("queues one confirmation for a whole refund in one step on the simulator", async () => {
  const { id: orderId } = await startPurchase(f, { threshold: 1001, shipping: 50 });
  const whole = { orderId, target: refundRest, confirmed: { amountMinor: 1050, refundedMinor: 0 }, commandKey: randomUUID() };
  const refunds = composeOrderRefunds(f.runtime);
  expect(await refunds.refund({ ...whole, confirmed: { amountMinor: 1049, refundedMinor: 0 } })).toMatchObject({ ok: false });
  expect(await refundMails(orderId)).toEqual([]);
  expect(await Promise.all([refunds.refund(whole), refunds.refund(whole)])).toMatchObject([{ ok: true }, { ok: true }]);
  expect(await refundMails(orderId)).toEqual([1050]);
});

it("confirms refunds from the provider's dashboard by what each signed event adds", async () => {
  await cardPurchase(async ({ orderId, deliver }) => {
    // Two events at once, then an older total that arrives late.
    expect(await Promise.all([deliver(300), deliver(700)])).toMatchObject([{ status: 200 }, { status: 200 }]);
    expect((await refundMails(orderId)).reduce((sum: number, amount: number) => sum + amount, 0)).toBe(700);
    const before = await refundMails(orderId);
    expect(await deliver(600)).toMatchObject({ status: 200 });
    expect(await refundMails(orderId)).toEqual(before);
    expect(await deliver(1050)).toMatchObject({ status: 200 });
    expect(await refundMails(orderId)).toEqual([...before, 1050]);
  });
});

it("keeps the refund and its confirmation together when the store stops between them", async () => {
  const blocked = async (work: () => Promise<void>) => {
    await f.owner.query(`ALTER TABLE public.outbox_events ADD CONSTRAINT refund_mail_blocked
      CHECK (event_type<>'commerce.order.refund_processed') NOT VALID`);
    try { await work(); } finally { await f.owner.query("ALTER TABLE public.outbox_events DROP CONSTRAINT refund_mail_blocked"); }
  };
  const observed = (orderId: string) => val(f.owner, "SELECT public.payment_refund_readback(id) AS value FROM public.commerce_settlement_intents WHERE order_id=$1", [orderId]);
  await cardPurchase(async ({ orderId, deliver }) => {
    await blocked(async () => { expect((await deliver(400)).status).toBeGreaterThanOrEqual(500); });
    expect(await observed(orderId)).toBeNull();
    // The provider sends the event again.
    expect(await deliver(400)).toMatchObject({ status: 200 });
    expect(await refundMails(orderId)).toEqual([400]);
  });
  const { id: orderId } = await startPurchase(f, { threshold: 1001, shipping: 50 }), refunds = composeOrderRefunds(f.runtime);
  const part = { orderId, target: refundLine, confirmed: { amountMinor: 1000, refundedMinor: 0 }, commandKey: randomUUID() };
  await blocked(async () => { await expect(refunds.refund(part)).rejects.toThrow(); });
  expect(await refunds.preview({ orderId })).toMatchObject({ value: { refundedMinor: 0 } });
  expect(await refunds.refund(part)).toMatchObject({ ok: true, replayed: false });
  expect(await refundMails(orderId)).toEqual([1000]);
});

it("sends no confirmation for refunds of an earlier release, or for one that was only recorded", async () => {
  await cardPurchase(async ({ orderId, deliver, provider }) => {
    provider.earlier = true;
    expect(await deliver(400)).toMatchObject({ status: 200 });
    provider.earlier = false;
    // The provider repeats the old event after the upgrade. The next refund has only its own amount.
    expect(await deliver(400)).toMatchObject({ status: 200 });
    expect(await refundMails(orderId)).toEqual([]);
    expect(await deliver(500)).toMatchObject({ status: 200 });
    expect(await refundMails(orderId)).toEqual([100]);
  });
  await cardPurchase(async ({ orderId, deliver }) => {
    await f.owner.query(`UPDATE public.commerce_orders SET status='refunded',
      metadata=metadata||'{"source":"admin_manual_refund"}' WHERE id=$1`, [orderId]);
    expect(await refundMails(orderId)).toEqual([]);
    await deliver(400);
    expect(await refundMails(orderId)).toEqual([]);
  });
});

it("confirms a partial refund to the buyer without a receipt by the rule of the earlier release, and leaves that return open", async () => {
  await returnShop("simulator", units(3, 50), async ({ orderId, received, pay, shown }) => {
    const notice = (returnRequestId: string, refundCents = 1000) => confirmedRefund(f.runtime, orderId,
      { returnRequestId, refundCents, currency: "XXX", refundEvidenceVersion: "provider-refund.v2" });
    const returnRef = await received({ 1: 1 }, 1000, false), other = await received({ 1: 1 }, 900, false);
    expect(await notice(returnRef)).toBe(false);
    await expect(enqueuePartialRefund(f.runtime, returnRef)).rejects.toThrow("starter_refund_unconfirmed");
    expect(await pay(refundLine, 1000)).toBe("paid");
    const event = await enqueuePartialRefund(f.runtime, returnRef);
    expect(await enqueuePartialRefund(f.runtime, returnRef)).toBe(event);
    expect([await notice(returnRef), await notice(returnRef, 900), await notice(other, 900), await notice(other)]).toEqual([true, false, false, false]);
    expect((await shown(returnRef) as unknown[])[0]).toBe("return_waiting");
    // A second equal approval makes the refund ambiguous, with or without its goods.
    const equal = await received({ 1: 1 }, 1000);
    expect([await notice(returnRef), await notice(equal)]).toEqual([false, false]);
  });
});

const upgradeStatements = () => readFileSync(new URL("../../db/platform/migrations/20261219231828_us_tax_order_refunds.sql", import.meta.url), "utf8")
  .match(/^UPDATE public\.commerce_return_receipts h[\s\S]+?;\n/gmu)!;

it.each(["settled", "pending"] as const)("answers the payout that 1.17.1 made for a returned whole order under the same key after the upgrade (%s)", async status => {
  // The function of 1.17.1 writes the rows of this order. It sent refunds only to providers that report each one separately.
  const earlier = /CREATE OR REPLACE FUNCTION public\.payment_order_refund\([\s\S]+?\n\$\$;/u.exec(
    readFileSync(new URL("../../db/platform/migrations/20261207140027_checkout_payment_scope.sql", import.meta.url), "utf8"))![0];
  const current = await val(f.owner, "SELECT pg_get_functiondef('public.payment_order_refund(uuid,text,text,text,jsonb,text,text,text[])'::regprocedure) AS value") as string;
  await withRefundPurchase(true, async ({ orderId, refund }) => {
    const { port, calls, evidence } = harness(f, orderId);
    const clientId = await val(f.owner, "SELECT client_id AS value FROM public.commerce_orders WHERE id=$1", [orderId]) as string;
    const returnRef = await approvedReturn(orderId, clientId, { 1: 1 });
    const command = { orderId, idempotencyKey: "return:" + returnRef, target: refundRest };
    const settle = async () => {
      await refund(1, 1050);
      expect(await port.reconcile(evidence(command, 1))).toMatchObject({ status: "settled", amountMinor: 1050 });
    };
    await f.owner.query(earlier);
    try {
      expect(await port.request(command)).toMatchObject({ status: "pending", amountMinor: 1050, replayed: false });
      if (status === "settled") await settle();
    } finally { await f.owner.query(current); }
    const stored = () => val(f.owner, "SELECT to_jsonb(refund_id) AS value FROM public.commerce_return_receipts WHERE return_request_id=$1", [returnRef]);
    expect(await stored()).toBeNull();
    const decision = async () => (await inspectReturn(f.runtime as Pool, returnRef, true))?.decision;
    for (let run = 0; run < 2; run += 1) for (const statement of upgradeStatements()) await f.owner.query(statement);
    expect(await stored()).toEqual(expect.any(String));
    expect(await port.request(command)).toMatchObject({ status, amountMinor: 1050, replayed: true });
    if (status === "pending") {
      expect(await decision()).not.toBe("settled");
      await settle();
    }
    expect(await decision()).toBe("settled");
    expect(await port.request(command)).toMatchObject({ status: "settled", replayed: true });
    expect(calls).toHaveLength(1);
  });
});

it("links at the upgrade only the pairs that the earlier release showed as settled", async () => {
  const upgrade = upgradeStatements().join("\n");
  const forget = () => f.owner.query("UPDATE public.commerce_return_receipts SET refund_id=NULL");
  await returnShop("simulator", units(5, 50), async ({ received, pay, shown, paid }) => {
    const partial = await received({ 1: 2 }, 2000), full = await received({ 1: 1 });
    expect(await pay(lineItems({ 1: 2 }), 2000, partial)).toBe("paid");
    expect(await pay(refundLine, 1000, full)).toBe("paid");
    await forget();
    expect(await shown(partial)).toEqual(undecided);
    for (let run = 0; run < 2; run += 1) await f.owner.query(upgrade);
    expect([await shown(partial), await shown(full)]).toEqual([closed, undecided]);
    // Two equal approvals and one refund: the earlier release showed neither as settled.
    const equal = [await received({ 1: 1 }, 1000), await received({ 1: 1 }, 1000)];
    await forget();
    await f.owner.query(upgrade);
    for (const returnRef of equal) expect(await shown(returnRef)).toEqual(undecided);
    expect(await paid()).toBe(3000);
  });
});

it("pays a return by the next attempt after the provider refused the first", async () => {
  await cardPurchase(async ({ orderId, clientId, refunds, provider, sends, deliver }) => {
    const returnRef = await approvedReturn(orderId, clientId, { 1: 1 }, 1000);
    const pay = () => refunds.refund({ orderId, returnRef, target: refundLine, confirmed: { amountMinor: 1000, refundedMinor: 0 }, commandKey: randomUUID() });
    provider.reply = "refused";
    expect(await pay()).toMatchObject({ ok: true, value: { status: "refused" } });
    provider.reply = "ok";
    expect(await pay()).toMatchObject({ ok: true, value: { status: "pending" } });
    expect(await refunds.preview({ orderId, returnRef })).toMatchObject({ value: { blocked: "pending" } });
    expect(await deliver()).toMatchObject({ status: 200 });
    expect(await refunds.preview({ orderId, returnRef })).toMatchObject({ value: { blocked: "refunded", refundedMinor: 1000 } });
    expect(sends).toHaveLength(2);
  });
});

it("releases an accepted refund only after the provider reports that exactly this refund failed", async () => {
  await cardPurchase(async ({ orderId, clientId, refunds, held, provider, sends, deliver }) => {
    const returnRef = await approvedReturn(orderId, clientId, { 1: 1 }, 1000);
    const pay = () => refunds.refund({ orderId, returnRef, target: refundLine, confirmed: { amountMinor: 1000, refundedMinor: 0 }, commandKey: randomUUID() });
    const check = async () => { const answer = await refunds.check(orderId); return answer.ok ? answer.value.status : answer.code; };
    expect(await pay()).toMatchObject({ ok: true, value: { status: "pending" } });
    expect(await check()).toBe("pending");
    const [sent] = held;
    held.length = 0;
    for (const complete of [false, true]) {
      provider.complete = complete;
      expect(await check()).toBe("pending");
    }
    held.push({ ...sent!, status: "failed", providerRefundRef: "re_other" });
    expect(await check()).toBe("pending");
    held[0] = { ...sent!, status: "failed" };
    expect(await check()).toBe("refused");
    expect(await check()).toBe(null);
    expect(await refunds.preview({ orderId, returnRef })).toMatchObject({ value: { blocked: null, refundedMinor: 0, offer: { amountMinor: 1000 } } });
    expect(await pay()).toMatchObject({ ok: true, value: { status: "pending" } });
    expect(sends).toHaveLength(2);
    expect(await deliver()).toMatchObject({ status: 200 });
    expect(await refunds.preview({ orderId, returnRef })).toMatchObject({ value: { blocked: "refunded", refundedMinor: 1000 } });
    await assertReadyOrder();
  });
});

it.each(["event", "check", "both"] as const)("decides once between a signed refund event and a reported failure (%s first)", async first => {
  await cardPurchase(async ({ orderId, refunds, held, sends, deliver }) => {
    expect(await refunds.refund({ orderId, target: refundLine, confirmed: { amountMinor: 1000, refundedMinor: 0 }, commandKey: randomUUID() }))
      .toMatchObject({ ok: true, value: { status: "pending" } });
    held[0]!.status = "failed";
    const event = () => deliver(1000), check = () => refunds.check(orderId);
    if (first === "both") await Promise.all([event(), check()]);
    else for (const step of first === "event" ? [event, check] : [check, event]) await step();
    await check();
    const settled = await val(f.owner, "SELECT public.payment_order_refunds($1)->0->>'status' AS value", [orderId]);
    if (first !== "both") expect(settled).toBe(first === "event" ? "settled" : null);
    // A signed event wins. After an earlier failure it leaves the order to the operator, and the money is never offered again.
    expect(await refunds.preview({ orderId })).toMatchObject({ value: settled ? { blocked: null, refundedMinor: 1000, offer: { amountMinor: 50 } }
      : { blocked: "observed", offer: null } });
    expect(sends).toHaveLength(1);
  });
});

it("keeps prices open after a full refund of an activated acquisition subscription", async () => {
  const row = await promotion(f.owner, v2("example:refund-activation", await fromYesterday(f.owner)));
  const selected = f.pricing.selectAcquisitionTerms([row], await clock(f.owner), "ZZ", fixturePolicy)!;
  const order = await startPurchase(f, { mode: "subscription", discount: row.id, terms: { ...selected.terms } });
  await order.activate();
  await assertReadyOrder();
  await edit(async db => {
    await db.query("SET LOCAL session_replication_role='replica'");
    await db.query("UPDATE public.commerce_orders SET status='refunded' WHERE id=$1", [order.id]);
    await evaluateEdited(db, claimRefusal);
  });
  const refunds = composeOrderRefunds(f.runtime);
  const preview = await refunds.preview({ orderId: order.id });
  if (!preview.ok || !preview.value.offer) throw new Error("no offer");
  const { target, amountMinor, refundedMinor } = preview.value.offer;
  expect(await refunds.refund({ orderId: order.id, target, confirmed: { amountMinor, refundedMinor }, commandKey: randomUUID() }))
    .toMatchObject({ ok: true, value: { status: "settled" } });
  expect(await val(f.owner, "SELECT status AS value FROM public.commerce_orders WHERE id=$1", [order.id])).toBe("refunded");
  await assertReadyOrder();
  await probePriceWrites(false);
});

it("keeps prices open after a card refund of an order with a discount code", async () => {
  const row = await promotion(f.owner, v2("example:refund-code", await fromYesterday(f.owner)));
  await cardPurchase(async ({ orderId, total, refunds, deliver }) => {
    const refund = async (target: typeof refundLine | typeof refundRest) => {
      const preview = await refunds.preview({ orderId, target });
      if (!preview.ok || !preview.value.offer) throw new Error("no offer");
      const { amountMinor, refundedMinor } = preview.value.offer;
      expect(await refunds.refund({ orderId, target, confirmed: { amountMinor, refundedMinor }, commandKey: randomUUID() }))
        .toMatchObject({ ok: true, value: { status: "pending" } });
      await refuses(readiness(read));
      expect(await deliver()).toMatchObject({ status: 200 });
      await assertReadyOrder();
      await probePriceWrites(false);
      return amountMinor;
    };
    await assertReadyOrder();
    const line = await refund(refundLine);
    expect(line).toBe(total - 50);
    expect(await refund(refundRest)).toBe(50);
    expect(await refunds.preview({ orderId })).toMatchObject({ value: { blocked: "refunded", refundedMinor: total } });
    await edit(async db => {
      expect((await db.query(`UPDATE public.payment_order_refund_requests SET positions=jsonb_set(positions,'{0,amountMinor}','1')
        WHERE from_minor=0 AND intent_id=(SELECT id FROM public.commerce_settlement_intents WHERE order_id=$1)`, [orderId])).rowCount).toBe(1);
      await refuses(readiness(db));
    });
  }, { discount: row.id, reviewedCode: "SAVE24", threshold: 1001, shipping: 50 });
});

it.each([
  ["charged shipping", { threshold: 1001, shipping: 50 }],
  ["the exact free threshold", { threshold: 1000 }],
  ["free shipping above the threshold", { threshold: 999 }],
] as const)("admits an undiscounted one-time order with %s", async (_label, options) => {
  await startPurchase(f, options);
  await assertReadyOrder();
});

it("admits a promoted order with compacted draft payload and co-settled truth", async () => {
  const row = await promotion(f.owner, v2("example:current", await fromYesterday(f.owner)));
  const order = await startPurchase(f, { discount: row.id, coSettle: true });
  const totals = await f.owner.query("SELECT count(*)::int AS n FROM public.payment_truth_events WHERE settlement_intent_id=$1 AND state='settled'", [order.intentId]);
  expect(totals.rows[0].n).toBe(2);
  await f.owner.query("UPDATE public.outbox_events SET status='processed',processed_at=statement_timestamp() WHERE aggregate_id=$1 AND event_type='commerce.order_draft.created'", [order.id]);
  await f.owner.query("SELECT public.commerce_outbox_compact_terminal(500,statement_timestamp()+interval '31 days')");
  expect(await val(f.owner, "SELECT payload AS value FROM public.outbox_events WHERE aggregate_id=$1 AND event_type='commerce.order_draft.created'", [order.id])).toEqual({});
  await assertReadyOrder();
  for (const status of ["fulfillment_pending","fulfilled"]) {
    await f.owner.query("UPDATE public.commerce_orders SET status=$2 WHERE id=$1", [order.id,status]);
    await assertReadyOrder();
  }
});

it("rejects a zero-amount discount entry despite zero adjustments", async () => {
  const order = await startPurchase(f);
  const entries = [{ promotionId:"example:zero",appliesTo:"order_total",amountOffMinor:0,reasonCode:"example" }];
  expect(await val(f.owner,"SELECT count(*)::integer AS value FROM public.commerce_order_adjustments WHERE order_id=$1",[order.id])).toBe(0);
  await edit(async db => { await replaceSnapshot(db,order.id,["discounts"],entries); await evaluateEdited(db,guardRefusal); });
});

// The activation test is the revert-failing A1 proof. The standalone parity test checks selector agreement.
it("admits the captured subscription only after activation and sees only committed evidence", async () => {
  const row = await promotion(f.owner, v2("example:activation", await fromYesterday(f.owner)));
  const selected = f.pricing.selectAcquisitionTerms([row], await clock(f.owner), "ZZ", fixturePolicy)!;
  const order = await startPurchase(f, { mode: "subscription", discount: row.id, terms: { ...selected.terms } });
  await refuses(readiness(read));
  await order.activate();
  await assertReadyOrder();
  const peer = await f.owner.connect();
  const reader = await read.connect();
  try {
    await f.owner.query("UPDATE public.subscription_activations SET activated_at=activated_at-interval '1 microsecond' WHERE order_id=$1",[order.id]);
    await peer.query("BEGIN");
    await peer.query("UPDATE public.subscription_activations SET activated_at=(SELECT paid_at FROM public.commerce_orders WHERE id=$1) WHERE order_id=$1",[order.id]);
    await reader.query("SET statement_timeout='1s'");
    await refuses(readiness(reader));
    await peer.query("COMMIT");
    await assertReadyOrder(reader);
  } finally {
    try { await peer.query("ROLLBACK"); } finally {
      peer.release();
      try { await reader.query("RESET statement_timeout"); } finally { reader.release(); }
    }
  }
  await f.owner.query("UPDATE public.subscription_activations SET repaired=true WHERE order_id=$1", [order.id]);
  await assertReadyOrder();
});

async function asActor<T>(owner: Pool, principal: string, work: (db: PoolClient) => Promise<T>) {
  const db = await owner.connect();
  try {
    await db.query("BEGIN ISOLATION LEVEL READ COMMITTED");
    await db.query("SET LOCAL ROLE authenticated");
    await db.query("SELECT set_config('request.jwt.claims',$1,true)", [JSON.stringify({ sub: principal, role: "authenticated" })]);
    const result = await work(db);
    await db.query("COMMIT");
    return result;
  } catch (error) {
    await db.query("ROLLBACK");
    throw error;
  } finally { db.release(); }
}

async function grantPriceAdmin(owner: Pool, admin: string) {
  await owner.query("INSERT INTO public.platform_human_principals(principal_id,email) VALUES($1,$2)", [admin, `${admin}@example.invalid`]);
  await owner.query(`INSERT INTO public.platform_human_memberships(principal_id,role,membership_state,membership_provenance,membership_accepted_at)
      VALUES($1,'admin','active','legacy',clock_timestamp())`, [admin]);
}

it.each(["actor", "command", "frozen"] as const)("prices and applies a derived-only bundle after purchase-context recovery (%s)", async path => {
  const store = await acquisitionFixture();
  const { owner, runtime, list, product: skuId, sku } = store;
  const admin = randomUUID(), buyer = randomUUID();
  try {
    const baseId = await val(owner, `UPDATE public.price_entries SET mode='one_time',unit_price_minor=125,min_qty=1,amount_kind='gross'
      WHERE price_list_id=$1 AND variant_id=$2 RETURNING id AS value`, [list, skuId]);
    const policyId = await val(owner, `WITH revision AS (SELECT gen_random_uuid() AS id,date_trunc('milliseconds',now()) AS starts)
      INSERT INTO public.subscription_price_policy_revisions
        (id,price_list_id,region_code,currency,channel,revision_no,discount_bps,rounding_quantum_minor,rounding_rule,effective_from,digest)
      SELECT id,$1,'ZZ','XXX','D2C',1,500,10,'FLOOR_TO_QUANTUM',starts,
        public.catalog_price_setup_policy_digest(id,1,$1,'ZZ','XXX','D2C',starts,NULL,500,10,'FLOOR_TO_QUANTUM')
      FROM revision RETURNING id AS value`, [list]);
    expect(await val(owner, `SELECT count(*)::int AS value FROM public.price_entries
      WHERE price_list_id=$1 AND variant_id=$2 AND mode IN ('subscription','any')`, [list, skuId])).toBe(0);
    const collectedAt = await clock(owner);
    const stock = createPostgresFulfillmentStockSyncPort(runtime, { sourceKey: "example:stock", readLocalInventoryStock: async () => [] });
    await stock.recordProviderStockCurrent({ requestKey: `stock:${sku}`, snapshot: { providerRef: "sandbox-stock",
      collectedAt, sourceRevision: null, revisionSource: "collection", quantityKind: "snapshot", skuRef: sku,
      totalQuantity: 100, forSaleQuantity: 100, reservedOrUnavailableQuantity: 0, syncRunId: "example-stock" },
    inventoryClass: "sellable", lastSyncedAt: collectedAt,
    staleAfter: await val(owner, "SELECT (clock_timestamp()+interval '1 day') AS value").then((value: Date) => value.toISOString()) });
    await configure(owner);
    await grantPriceAdmin(owner, admin);
    const clientId = String(await val(owner, "INSERT INTO public.clients(email,principal_id) VALUES($1,$2) RETURNING id AS value",
      [`${buyer}@example.invalid`, buyer]));
    const promotionRow = await promotion(owner, v2("example:derived-acquisition", await fromYesterday(owner)));
    const publication = await store.publication();
    const census = (at: string) => owner.query(`SELECT id,created_at::text FROM public.commerce_orders
      WHERE created_at BETWEEN $1::timestamptz-interval '24 hours' AND $1 AND status IN ('paid','fulfillment_pending','fulfilled','refunded')`, [at]);
    expect((await census(await clock(owner))).rows).toEqual([]);

    const atTime = await clock(owner);
    const query = { variantId: skuId, regionCode: "ZZ", currency: "XXX", channel: "D2C", mode: "subscription" } as const;
    const priceAt = (atTime: string) => store.pricing.createCommercePriceAuthorityPort(createPostgresCommercePriceAuthorityReadPort(runtime))
      .resolvePrice({ ...query, atTime });
    const price = await priceAt(atTime);
    expect(price).toMatchObject({ kind: "subscription_policy", base: { priceEntryId: baseId, unitPriceMinor: 125 },
      policy: { id: policyId }, unitPriceMinor: 110 });
    if (price.kind !== "subscription_policy") throw new Error("Expected a derived subscription price");
    const quantity = 5, unit = price.unitPriceMinor;
    const catalogFacts: CatalogFactsProvenance = { version: "catalog_facts_v2", skuId, documentRevisionId: randomUUID(),
      documentDigest: "a".repeat(64), basePriceEntryId: price.base.priceEntryId, baseUnitAmountMinor: price.base.unitPriceMinor,
      policyRevisionId: price.policy.id, policyDigest: price.policy.digest, resolvedUnitAmountMinor: unit,
      resolvedLineAmountMinor: quantity * unit, currency: "XXX", mode: "subscription", atTime };
    const selected = store.pricing.selectAcquisitionTerms([promotionRow], atTime, "ZZ", fixturePolicy)!;
    expect(selected.kind).toBe("v2_standalone");
    const discount = quantity * unit * promotionRow.benefit_value_bps / 10000;
    const order = await startPurchase(store, { clientId, mode: "subscription", discount: promotionRow.id, terms: { ...selected.terms },
      threshold: 400, derived: { quantity, unit, discount, facts: catalogFacts } });
    expect(order.result.orderDraft.quoteSnapshot.quote).toMatchObject({ subtotalGross: money(550), totalGross: money(418),
      lines: [{ quantity, unitPriceGross: money(110), catalogFacts }] });
    const { rows: [paid] } = await owner.query(`SELECT id,created_at::text,status,catalog_acceptance,
      metadata->'catalogAdmissionSubmit' AS submit, metadata#>'{orderDraftSnapshot,lines,0}' AS line
      FROM public.commerce_orders WHERE id=$1`, [order.id]);
    expect(paid).toMatchObject({ status: "paid", catalog_acceptance: null, submit: order.submit,
      line: { quantity, unitPriceGross: money(110), catalogFacts } });
    expect((await owner.query(`SELECT promotion_id,status,amount_off_minor::int FROM public.commerce_promotion_claims WHERE order_id=$1`, [order.id])).rows)
      .toEqual([{ promotion_id: promotionRow.id, status: "redeemed", amount_off_minor: 132 }]);
    expect((await owner.query(`SELECT state,outcome FROM public.payment_truth_events
      WHERE settlement_intent_id=$1 AND outcome='captured'`, [order.intentId])).rows).toEqual([{ state: "settled", outcome: "captured" }]);
    await order.activate({ complete: false });
    const writer = createPostgresPurchaseRenewalWriter(runtime);
    const { rows: [activation] } = await owner.query(`SELECT a.subscription_id,a.client_id,a.state,c.status AS cycle_status,
      a.activated_at=i.settled_at AS activation_matches_settlement
      FROM public.subscription_activations a JOIN public.commerce_orders o ON o.id=a.order_id
      JOIN public.subscription_cycles c ON c.id=o.subscription_cycle_id AND c.subscription_id=a.subscription_id
      JOIN public.commerce_settlement_intents i ON i.id=$2 WHERE a.order_id=$1`, [order.id, order.intentId]);
    expect(activation).toMatchObject({ client_id: clientId, state: "active", cycle_status: "paid", activation_matches_settlement: true });
    const subscriptionId = String(activation.subscription_id);
    expect(await writer.pending()).toContainEqual(expect.objectContaining({ orderId: order.id }));
    const subscription = async () => (await owner.query(`SELECT price_list_id,currency_code,template_version,next_cycle_at::text
      FROM public.subscriptions WHERE id=$1`, [subscriptionId])).rows[0];
    expect(await subscription()).toMatchObject({ price_list_id: null, currency_code: null });
    const verifyCensus = async () => {
      const reader = await publication.connect();
      try {
        const ready = await assertReadyOrder(reader);
        expect(ready.evidence).toMatchObject({ legacyFrozenBaselineMatches: true, legacyFrozenBaselineCount: 0,
          acquisition: { kind: selected.kind, standaloneCount: 1, delivery2DiscountBps: selected.terms.delivery2DiscountBps } });
        expect((await census(ready.checkedAt)).rows).toEqual([{ id: order.id, created_at: paid.created_at }]);
      } finally { reader.release(true); }
    };
    await verifyCensus();

    const committed = await asActor(owner, admin, async db => {
      const preview = await val(db, "SELECT public.catalog_price_setup_preview($1,$2,230) AS value", [skuId, list]);
      expect(preview).toMatchObject({ outcome: "preview", inGate: true, current: { entryId: baseId, unitPriceMinor: 125 } });
      expect(preview.proposed.readiness.reasons.filter((code: string) => !preview.readiness.reasons.includes(code))).toEqual([]);
      const handler = createCatalogPriceSetupHandler({ store: createPostgresCatalogPriceSetupStore(db), authorizeOperator: async () => ({ actorId: admin }) });
      const result = await handler.apply({ schemaVersion: 1, commandKey: randomUUID(), variantId: skuId, priceListId: list,
        mode: "one_time", minQty: 1, amountKind: "gross", unitPriceMinor: 230, expected: { entryId: baseId, unitPriceMinor: 125 } }, undefined);
      expect(result).toMatchObject({ outcome: "committed", receipt: { previous: { entryId: baseId, unitPriceMinor: 125 }, current: { unitPriceMinor: 230 } } });
      if (result.outcome !== "committed") throw new Error("Expected a committed base price replacement");
      return result.receipt;
    });
    const { rows: [replacement] } = await owner.query(`SELECT base.active,base.valid_to::text AS cutoff,
      successor.active AS successor_active,successor.unit_price_minor AS successor_unit,
      base.valid_from<=o.created_at AND o.created_at<base.valid_to AS order_in_interval,
      (SELECT bool_and(occurred_at<base.valid_to) FROM public.payment_truth_events WHERE settlement_intent_id=$5 AND state='settled') AS settled_before
      FROM public.price_entries base JOIN public.price_entries successor ON successor.price_list_id=base.price_list_id
        AND successor.variant_id=base.variant_id AND successor.mode=base.mode AND successor.min_qty=base.min_qty
        AND successor.valid_from=base.valid_to
      JOIN public.commerce_orders o ON o.id=$3 WHERE base.id=$1 AND successor.id=$2 AND o.created_at=$4`,
    [baseId, committed.current.entryId, order.id, paid.created_at, order.intentId]);
    expect(replacement).toMatchObject({ active: false, successor_active: true, successor_unit: 230, order_in_interval: true, settled_before: true });
    await verifyCensus();

    await expect.poll(async () => {
      const { rows: [check] } = await owner.query(`SELECT date_trunc('milliseconds',clock_timestamp()) >= $1::timestamptz AS ready,
        clock_timestamp()::text AS observed`, [replacement.cutoff]);
      return check.ready ? "ready" : `cutoff ${replacement.cutoff}, database clock ${check.observed}`;
    }, { interval: 5, timeout: 1000 }).toBe("ready");
    expect(await priceAt(await clock(owner))).toMatchObject({ unitPriceMinor: 210 });
    const log = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(await writer.complete(order.id)).toEqual({ subscriptionId, replayed: false });
      expect(await writer.pending()).not.toContainEqual(expect.objectContaining({ orderId: order.id }));
      expect(log.mock.calls).toEqual([]);
    } finally { log.mockRestore(); }
    const bound = await subscription();
    expect(bound).toMatchObject({ price_list_id: list, currency_code: "XXX", template_version: 1 });
    expect((await owner.query(`SELECT sku,quantity,unit_amount_minor::int FROM public.subscription_renewal_term_lines WHERE subscription_id=$1`, [subscriptionId])).rows)
      .toEqual([{ sku, quantity, unit_amount_minor: 110 }]);
    expect((await owner.query(`SELECT variant_id,quantity,unit_price_minor::int FROM public.subscription_lines WHERE subscription_id=$1`, [subscriptionId])).rows)
      .toEqual([{ variant_id: skuId, quantity, unit_price_minor: 110 }]);
    const editNow = await clock(owner);
    expect(await val(owner, `SELECT $2::timestamptz < next_cycle_at-make_interval(hours=>edit_window_hours) AS value
      FROM public.subscriptions WHERE id=$1`, [subscriptionId, editNow])).toBe(true);
    expect(await val(owner, "SELECT health_state AS value FROM public.subscription_method_states WHERE subscription_id=$1", [subscriptionId])).toBe("healthy");
    const newQuantity = 6, coreLines = [{ variantId: skuId, qty: newQuantity }];
    const scheduledAt = String(await val(owner, `SELECT to_char(next_cycle_at AT TIME ZONE 'UTC',
      'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS value FROM public.subscriptions WHERE id=$1`, [subscriptionId]));
    const withTransaction = async <T>(work: (db: PoolClient) => Promise<T>) => {
      const db = await runtime.connect();
      try {
        await db.query("BEGIN");
        const result = await work(db);
        await db.query("COMMIT");
        return result;
      } catch (error) { await db.query("ROLLBACK"); throw error; }
      finally { db.release(); }
    };
    const operations = async () => (await owner.query(
      "SELECT id,identity_key,scheduled_at::text,cycle_snapshot::text FROM public.subscription_renewal_operations WHERE subscription_id=$1",
      [subscriptionId])).rows;
    const renewals = createPostgresRenewalStore(runtime, createNativeRenewalCodec(), withTransaction);
    const claim = async (qty: number, unitAmountMinor: number) => {
      const snapshot = await renewals.buildCycleSnapshots({ subscriptionId, scheduledAt, scheduledInstant: Date.parse(scheduledAt) });
      const line = { sku, quantity: qty, unitAmountMinor };
      expect(snapshot).toMatchObject({ scheduledAt, templateSnapshot: { lines: [line] }, orderSnapshot: { lines: [line] },
        pricingSnapshot: { currency: "XXX" } });
      const claimed = await renewals.claimDue({ snapshot, workerId: "fixture-renewal", now: scheduledAt });
      const stored = await operations();
      expect(stored).toHaveLength(1);
      const [operation] = stored;
      expect(operation.id).toBe(claimed.operationId);
      expect(operation.scheduled_at).toBe(bound.next_cycle_at);
      expect(JSON.parse(operation.cycle_snapshot)).toMatchObject({ scheduledAt, templateSnapshot: { lines: [line] },
        orderSnapshot: { lines: [line] }, pricingSnapshot: { currency: "XXX" } });
    };
    expect(await operations()).toEqual([]);
    if (path === "frozen") await claim(quantity, 110);
    const frozen = await operations();
    const line = { variantId: skuId, quantity: newQuantity, unitPriceMinor: 210, currency: "XXX", isAddon: false, sortOrder: 0 };
    const key = randomUUID();
    if (path === "command") {
      const commands = createPostgresSubscriptionCommandStore({ withTransaction });
      const input = { actorId: buyer, clientId, subscriptionId, idempotencyKey: key, action: "resize_bundle", now: editNow,
        payload: { expectedTemplateVersion: 1, cadenceDays: 28, coreLines, compositionConstraint: { kind: "units", value: newQuantity } } };
      const preview = await commands.preview(input);
      expect(preview).toMatchObject({ status: "previewed", canApply: true, lines: [line], newTotalMinor: newQuantity * 210 });
      if (preview.status !== "previewed") throw new Error("Expected a native command quote");
      expect(await commands.apply({ ...input, payload: { ...input.payload, acceptedQuoteHash: preview.quoteHash } }))
        .toMatchObject({ status: "applied", templateVersion: 2 });
    } else {
      const preview = await asActor(owner, buyer, db => val(db, "SELECT public.customer_subscription_preview_bundle_as_actor($1,$2,$3) AS value",
        [subscriptionId, key, JSON.stringify(coreLines)]));
      expect(preview).toMatchObject({ preview: { canApply: true, newTotal: money(newQuantity * 210) } });
      expect(await asActor(owner, buyer, db => val(db, "SELECT public.customer_subscription_apply_bundle_as_actor($1,$2,$3,$4) AS value",
        [subscriptionId, key, preview.preview.quoteHash, JSON.stringify(coreLines)]))).toMatchObject({
        subscriptionAction: { status: "applied", templateVersion: 2 },
      });
    }
    expect(await subscription()).toEqual({ ...bound, template_version: 2 });
    expect((await owner.query(`SELECT status,proposed_lines,currency_code,accepted_event_id FROM public.subscription_edit_quotes
      WHERE subscription_id=$1`, [subscriptionId])).rows).toEqual([
      { status: "accepted", proposed_lines: [line], currency_code: "XXX", accepted_event_id: expect.any(String) },
    ]);
    expect((await owner.query(`SELECT variant_id,quantity,sort_order,is_addon,unit_price_minor::int,currency_code
      FROM public.subscription_lines WHERE subscription_id=$1`, [subscriptionId])).rows).toEqual([
      { variant_id: skuId, quantity: newQuantity, sort_order: 0, is_addon: false, unit_price_minor: 210, currency_code: "XXX" },
    ]);
    expect((await owner.query(`SELECT line_ordinal,sku,quantity,unit_amount_minor::int,currency_code FROM public.subscription_renewal_term_lines
      JOIN public.subscription_renewal_terms USING (subscription_id) WHERE subscription_id=$1`, [subscriptionId])).rows).toEqual([
      { line_ordinal: 1, sku, quantity: newQuantity, unit_amount_minor: 210, currency_code: "XXX" },
    ]);
    expect(await operations()).toEqual(frozen);
    if (path !== "frozen") await claim(newQuantity, 210);
    else {
      const account = await readAccountRenewal(runtime, { principalId: buyer, clientId });
      const { pricingSnapshot } = JSON.parse(frozen[0].cycle_snapshot);
      expect(account.subscriptions.find(row => row.subscriptionId === subscriptionId)?.nextCharge).toMatchObject({
        source: "frozen_claim", chargeAt: scheduledAt, items: [{ sku, quantity }],
        itemAmountMinor: quantity * 110, amountMinor: pricingSnapshot.totalAmountMinor,
      });
    }
    expect(await subscription()).toEqual({ ...bound, template_version: 2 });
  } finally { await store.close(); }
}, postgresSetupTimeoutMs);

const orderMutations = [
  ["receipt digest", "UPDATE public.commerce_order_draft_receipts SET request_fingerprint=repeat('f',32) WHERE order_id=$1"],
  ["receipt invalidation", "UPDATE public.commerce_order_draft_receipts SET invalidated_at=now(), invalidation_reason='order_cancelled' WHERE order_id=$1"],
  ["receipt timestamp", "UPDATE public.commerce_order_draft_receipts SET created_at=created_at-interval '1 second' WHERE order_id=$1"],
  ["receipt contract", "UPDATE public.commerce_order_draft_receipts SET response_payload=response_payload-'contractVersion' WHERE order_id=$1"],
  ["receipt response order", "UPDATE public.commerce_order_draft_receipts SET response_payload=response_payload #- '{orderDraft,orderId}' WHERE order_id=$1"],
  ["receipt replay flag", "UPDATE public.commerce_order_draft_receipts SET response_payload=jsonb_set(response_payload,'{orderDraft,replayed}','true') WHERE order_id=$1"],
  ["receipt request key", "UPDATE public.commerce_order_draft_receipts SET response_payload=jsonb_set(response_payload,'{orderDraft,idempotencyKey}','\"other-request\"') WHERE order_id=$1"],
  ["populated order receipt key", "UPDATE public.commerce_orders SET catalog_receipt_key='wrong-receipt-key' WHERE id=$1"],
  ["receipt quote", "UPDATE public.commerce_order_draft_receipts SET response_payload=response_payload #- '{orderDraft,quoteSnapshot}' WHERE order_id=$1"],
  ["duplicate receipt", `INSERT INTO public.commerce_order_draft_receipts(idempotency_key,request_fingerprint,order_id,response_payload)
    SELECT idempotency_key||':copy',request_fingerprint,order_id,response_payload FROM public.commerce_order_draft_receipts WHERE order_id=$1`],
  ["outbox key", "UPDATE public.outbox_events SET idempotency_key='wrong-draft-key' WHERE aggregate_id=$1 AND event_type='commerce.order_draft.created'"],
  ["outbox boundary", "UPDATE public.outbox_events SET metadata=metadata-'boundary' WHERE aggregate_id=$1 AND event_type='commerce.order_draft.created'"],
  ["outbox timestamp", "UPDATE public.outbox_events SET created_at=created_at-interval '1 second' WHERE aggregate_id=$1 AND event_type='commerce.order_draft.created'"],
  ["duplicate draft event", `INSERT INTO public.outbox_events(aggregate_type,aggregate_id,event_type,idempotency_key,payload,metadata)
    SELECT aggregate_type,aggregate_id,event_type,idempotency_key||':copy',payload,metadata FROM public.outbox_events
    WHERE aggregate_id=$1 AND event_type='commerce.order_draft.created'`],
  ["order money", "UPDATE public.commerce_orders SET total_amount_minor=total_amount_minor+1 WHERE id=$1"],
  ["provider channel", "UPDATE public.commerce_settlement_intents SET channel_key='example-provider' WHERE order_id=$1"],
  ["intent money", "UPDATE public.commerce_settlement_intents SET amount_minor=amount_minor+1 WHERE order_id=$1"],
  ["intent currency", "UPDATE public.commerce_settlement_intents SET currency_code='XTS' WHERE order_id=$1"],
  ["intent settlement instant", "UPDATE public.commerce_settlement_intents SET settled_at=settled_at-interval '1 second' WHERE order_id=$1"],
  ["shipping charge", "DELETE FROM public.commerce_order_adjustments WHERE order_id=$1 AND kind='shipping_charge'"],
  ["adjustment scope", "UPDATE public.commerce_order_adjustments SET scope='line' WHERE order_id=$1 AND kind='promotion_discount'"],
  ["adjustment amount", "UPDATE public.commerce_order_adjustments SET amount_minor=amount_minor+1 WHERE order_id=$1 AND kind='promotion_discount'"],
  ["adjustment fingerprint", "UPDATE public.commerce_order_adjustments SET definition_fingerprint=repeat('f',64) WHERE order_id=$1 AND kind='promotion_discount'"],
  ["claim promotion", "UPDATE public.commerce_promotion_claims SET promotion_id='example:other' WHERE order_id=$1"],
  ["claim client", "UPDATE public.commerce_promotion_claims SET client_id=NULL WHERE order_id=$1"],
  ["claim fingerprint", "UPDATE public.commerce_promotion_claims SET definition_fingerprint=repeat('f',64) WHERE order_id=$1"],
  ["claim amount", "UPDATE public.commerce_promotion_claims SET amount_off_minor=amount_off_minor+1 WHERE order_id=$1"],
  ["claim redemption time", "UPDATE public.commerce_promotion_claims SET redeemed_at=redeemed_at+interval '1 microsecond' WHERE order_id=$1"],
  ["claim reservation time", "UPDATE public.commerce_promotion_claims SET reserved_at=reserved_at-interval '1 microsecond' WHERE order_id=$1"],
  ["claim reservation event", `UPDATE public.commerce_promotion_claim_events SET occurred_at=occurred_at-interval '1 second'
    WHERE transition='reserved' AND claim_id IN (SELECT id FROM public.commerce_promotion_claims WHERE order_id=$1)`],
  ["claim redemption event", `DELETE FROM public.commerce_promotion_claim_events WHERE transition='redeemed'
    AND claim_id IN (SELECT id FROM public.commerce_promotion_claims WHERE order_id=$1)`],
  ["release followed by redemption", `INSERT INTO public.commerce_promotion_claim_events(claim_id,event_key,transition)
    SELECT id,'released:expired','released' FROM public.commerce_promotion_claims WHERE order_id=$1`],
  ["allocation fingerprint", "UPDATE public.commerce_order_items SET promotion_allocation_fingerprint=repeat('f',64) WHERE order_id=$1"],
  ["source line", "UPDATE public.commerce_order_items SET source_line_ordinal=source_line_ordinal+1 WHERE order_id=$1"],
  ["publication acceptance", "UPDATE public.commerce_orders SET catalog_acceptance='{}' WHERE id=$1"],
  ["renewal operation", "UPDATE public.commerce_orders SET renewal_operation_id=gen_random_uuid() WHERE id=$1"],
  ["recovery predecessor", "UPDATE public.commerce_orders SET recreated_from_order_id=gen_random_uuid() WHERE id=$1"],
  ["recovery root", "UPDATE public.commerce_orders SET recovery_root_order_id=gen_random_uuid() WHERE id=$1"],
  ["renewal marker", "UPDATE public.commerce_orders SET metadata=metadata||'{\"renewalOperationId\":\"example\"}' WHERE id=$1"],
  ["refund", "UPDATE public.commerce_orders SET status='refunded' WHERE id=$1"],
] as const;
const intentLookup = "(SELECT id FROM public.commerce_settlement_intents WHERE order_id=$1)";
const captureMutations = [
  ["transition time", `UPDATE public.commerce_settlement_transitions SET occurred_at=occurred_at-interval '1 second' WHERE intent_id=${intentLookup}`],
  ["transition key", `UPDATE public.commerce_settlement_transitions SET idempotency_key=idempotency_key||':wrong' WHERE intent_id=${intentLookup}`],
  ["transition primary event", `UPDATE public.commerce_settlement_transitions SET payload=payload-'paymentTruthEventId' WHERE intent_id=${intentLookup}`],
  ["transition source evidence", `UPDATE public.commerce_settlement_transitions SET payload=payload-'sourceEvidence' WHERE intent_id=${intentLookup}`],
  ["attempt state", `UPDATE public.payment_simulator_attempts SET state='indeterminate' WHERE settlement_intent_id=${intentLookup}`],
  ["inactive attempt", `UPDATE public.payment_simulator_attempts SET is_active=false WHERE settlement_intent_id=${intentLookup}`],
  ["observation time", `UPDATE public.payment_simulator_observations SET occurred_at=occurred_at+interval '1 second'
    WHERE id IN (SELECT last_observation_id FROM public.payment_simulator_attempts WHERE settlement_intent_id=${intentLookup})`],
  ["observation fingerprint", `UPDATE public.payment_simulator_observations SET event_fingerprint=repeat('f',64)
    WHERE id IN (SELECT last_observation_id FROM public.payment_simulator_attempts WHERE settlement_intent_id=${intentLookup})`],
  ["truth source ID", `UPDATE public.payment_truth_events SET source_event_id=source_event_id||':wrong' WHERE settlement_intent_id=${intentLookup}`],
  ["truth ingress key", `UPDATE public.payment_truth_events SET ingest_idempotency_key=ingest_idempotency_key||':wrong' WHERE settlement_intent_id=${intentLookup}`],
  ["truth currency", `UPDATE public.payment_truth_events SET currency_code='XTS' WHERE settlement_intent_id=${intentLookup}`],
  ["truth money", `UPDATE public.payment_truth_events SET amount_minor=amount_minor+1 WHERE settlement_intent_id=${intentLookup}`],
  ["truth occurrence", `UPDATE public.payment_truth_events SET occurred_at=occurred_at-interval '1 second' WHERE settlement_intent_id=${intentLookup}`],
  ["truth settlement time", `UPDATE public.payment_truth_events SET settled_at=settled_at-interval '1 second' WHERE settlement_intent_id=${intentLookup}`],
  ["truth fingerprint", `UPDATE public.payment_truth_events SET event_fingerprint=repeat('e',64) WHERE settlement_intent_id=${intentLookup}`],
  ["truth source", `UPDATE public.payment_truth_events SET source_evidence=jsonb_set(source_evidence,'{sourceKind}','"reconciliation_read"')
    WHERE settlement_intent_id=${intentLookup}`],
  ["truth observation reference", `UPDATE public.payment_truth_events SET source_evidence=jsonb_set(source_evidence,'{sourceReference}','[]')
    WHERE settlement_intent_id=${intentLookup}`],
  ["truth observed time", `UPDATE public.payment_truth_events SET source_evidence=jsonb_set(source_evidence,'{observedAt}','"invalid-time"')
    WHERE settlement_intent_id=${intentLookup}`],
  ["truth attempt", `UPDATE public.payment_truth_events SET source_evidence=source_evidence-'attemptRef' WHERE settlement_intent_id=${intentLookup}`],
  ["truth observed status", `UPDATE public.payment_truth_events SET source_evidence=source_evidence-'observedStatus' WHERE settlement_intent_id=${intentLookup}`],
  ["review-required capture", `UPDATE public.payment_truth_events SET state='open', review_required_at=now(), settled_at=NULL,
    settlement_transition_id=NULL, accounting_document_id=NULL WHERE settlement_intent_id=${intentLookup}`],
  ["contradictory co-settlement", `UPDATE public.payment_truth_events SET amount_minor=amount_minor+1
    WHERE settlement_intent_id=${intentLookup} AND source_evidence->>'observedStatus'='indeterminate'`],
  ["extra primary capture", `INSERT INTO public.payment_truth_events(source_event_id,event_fingerprint,ingest_idempotency_key,
    settlement_intent_id,state,outcome,amount_minor,currency_code,source_evidence,settlement_transition_id,occurred_at,settled_at)
    SELECT source_event_id||':extra',event_fingerprint,ingest_idempotency_key||':extra',settlement_intent_id,
      state,outcome,amount_minor,currency_code,source_evidence,settlement_transition_id,occurred_at,settled_at
    FROM public.payment_truth_events WHERE settlement_intent_id=${intentLookup} AND source_evidence->>'observedStatus'='captured'`],
] as const;

async function evaluateEdited(db: PoolClient, message: string, code = "55000") {
  await db.query("SET LOCAL ROLE openlup_catalog_publication");
  await refuses(readiness(db),message,code);
}

it("rejects independent receipt, outbox, order, claim, allocation and capture defects", async () => {
  const row = await promotion(f.owner, v2("example:protection", await fromYesterday(f.owner)));
  const { id } = await startPurchase(f, { discount: row.id, coSettle: true, threshold: 900, shipping: 50 });
  await assertReadyOrder();
  for (const [name, sql] of [...orderMutations, ...captureMutations]) {
    await edit(async db => {
      await db.query("SET LOCAL session_replication_role='replica'");
      if (name === "duplicate receipt") await db.query("ALTER TABLE public.commerce_order_draft_receipts DROP CONSTRAINT commerce_order_draft_receipts_order_id_key");
      const mutated = await db.query(sql,[id]);
      expect(mutated.rowCount,name).toBeGreaterThan(0);
      await evaluateEdited(db,claimRefusal);
    });
  }
  await assertReadyOrder();
});

async function replaceSnapshot(db: PoolClient, id: string, path: string[], replacement: unknown, both = true) {
  await db.query("SET LOCAL session_replication_role='replica'");
  await db.query(`UPDATE public.commerce_orders SET metadata=jsonb_set(
    CASE WHEN $4 THEN jsonb_set(metadata, ARRAY['orderDraftSnapshot']||$2::text[], $3::jsonb) ELSE metadata END,
    ARRAY['quoteSnapshot','quote']||$2::text[], $3::jsonb) WHERE id=$1`, [id,path,JSON.stringify(replacement),both]);
  await db.query(`UPDATE public.commerce_order_draft_receipts r SET
    request_fingerprint=md5((o.metadata->'quoteSnapshot')::text||'|'||(o.metadata->'orderDraftSnapshot')::text||'|'||o.client_id::text),
    response_payload=jsonb_set(r.response_payload,'{orderDraft,quoteSnapshot}',o.metadata->'quoteSnapshot')
    FROM public.commerce_orders o WHERE r.order_id=o.id AND o.id=$1`,[id]);
}

it.each([
  { label: "shipping contradicts the free threshold", path: ["context","shippingTerms","freeThresholdMinor"], value: 2000, both: true },
  { label: "quote lines differ from draft", path: ["lines","0","productSlug"], value: "different-product", both: false },
  { label: "quote discounts differ from draft", path: ["discounts","0","reasonCode"], value: "different-reason", both: false },
  { label: "quote context differs from draft", path: ["context","promoCodes"], value: ["example"], both: false },
  ...["acquisitionTerms","starterPack","starterRenewalTerms","renewalTerms"].map(key => ({
    label: `one-time has ${key}`, path: ["context",key], value: {}, both: true,
  })),
])("refuses $label", async ({ path,value,both }) => {
  const discount = path[0] === "discounts"
    ? (await promotion(f.owner,v2("example:quote-discount",await fromYesterday(f.owner)))).id : undefined;
  const { id } = await startPurchase(f,{discount});
  await assertReadyOrder();
  await edit(async db => {
    await replaceSnapshot(db,id,path,value,both);
    await evaluateEdited(db,discount ? claimRefusal : guardRefusal);
  });
});

it.each([
  ["one-time submit has an acceptance digest", `UPDATE public.commerce_orders SET metadata=jsonb_set(
    metadata,'{catalogAdmissionSubmit,acceptanceTokenDigest}',to_jsonb(repeat('a',64))) WHERE id=$1`],
  ["one-time order has a subscription cycle", "UPDATE public.commerce_orders SET subscription_cycle_id=gen_random_uuid() WHERE id=$1"],
  ["undiscounted order has allocation columns", `UPDATE public.commerce_order_items SET
    source_line_ordinal=line_ordinal, catalog_unit_amount_minor=unit_amount_minor, catalog_line_amount_minor=line_amount_minor,
    promotion_discount_allocated_minor=0, promotion_allocation_fingerprint=repeat('a',64) WHERE order_id=$1`],
  ["duplicate succeeded settlement transition", `INSERT INTO public.commerce_settlement_transitions
    (intent_id,from_status,to_status,outcome,idempotency_key,payload,occurred_at)
    SELECT intent_id,from_status,to_status,outcome,idempotency_key||':copy',payload,occurred_at
    FROM public.commerce_settlement_transitions WHERE intent_id=${intentLookup} AND outcome='succeeded'`],
])("refuses %s", async (_label,sql) => {
  const { id } = await startPurchase(f);
  await assertReadyOrder();
  await edit(async db => {
    await db.query("SET LOCAL session_replication_role='replica'");
    expect((await db.query(sql,[id])).rowCount).toBe(1);
    await evaluateEdited(db,guardRefusal);
  });
});

it("refuses duplicate discount promotion IDs even when the counts and money agree", async () => {
  const from = await fromYesterday(f.owner);
  const first = await promotion(f.owner,v2("example:first-discount",from));
  const second = await promotion(f.owner,v2("example:second-discount",from));
  const { id } = await startPurchase(f,{ discount:first.id,extraDiscount:second.id });
  await assertReadyOrder();
  await edit(async db => {
    await replaceSnapshot(db,id,["discounts","1","promotionId"],first.id);
    // Keep the allocation bound to the edited draft so it cannot mask the duplicate.
    await db.query(`UPDATE public.commerce_order_items i SET promotion_allocation_fingerprint=encode(
      sha256(convert_to((o.metadata->'orderDraftSnapshot')::text||'|effective-line-allocation.v1','UTF8')),'hex')
      FROM public.commerce_orders o WHERE i.order_id=o.id AND o.id=$1`,[id]);
    await evaluateEdited(db,claimRefusal);
  });
});

it("checks malformed persisted JSON and preserves hard refusal precedence", async () => {
  const row = await promotion(f.owner, v2("example:json", await fromYesterday(f.owner)));
  const { id } = await startPurchase(f,{discount:row.id});
  await assertReadyOrder();
  const cases: [string[], unknown, string?][] = [
    [["lines"],{}], [["lines", "0", "quantity"],2147483648], [["lines", "0", "quantity"],1.5],
    [["lines", "0", "quantity"],"1"], [["lines", "0", "unitPriceGross", "amountMinor"],{}],
    [["discounts"],{}], [["discounts", "0", "appliesTo"],"line"], [["discounts", "0", "amountOffMinor"],0],
    [["context","shippingTerms","freeThresholdMinor"],"invalid"], [["context","mode"],"unknown"],
    [["context","pricingPolicy","offerPolicyVersion"],"unsupported",policyRefusal],
  ];
  for (const [path,value,reason] of cases) await edit(async db => {
    await replaceSnapshot(db,id,path,value);
    await evaluateEdited(db,reason ?? claimRefusal);
  });
});

it("propagates unrelated failures from the canonical money reader", async () => {
  await startPurchase(f);
  await edit(async db => {
    await db.query(`CREATE OR REPLACE FUNCTION public.catalog_price_setup_order_inputs(p_order_id uuid)
      RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path=pg_catalog, pg_temp AS $$
      BEGIN RAISE EXCEPTION 'unrelated_order_reader_failure' USING ERRCODE='55000'; END; $$`);
    await evaluateEdited(db,"unrelated_order_reader_failure");
  });
});

it("uses the same SQL-valid standalone terms as the installed TypeScript selector", async () => {
  const from = await fromYesterday(f.owner);
  const end = (await clock(f.owner)).replace(/(\.\d{3})\d+Z$/u,"$1Z");
  const first = v2("example:earlier",from,end);
  const second = v2("example:later",end);
  second.applies_to_payload = { ...second.applies_to_payload, acquisitionTerms: {
    ...second.applies_to_payload.acquisitionTerms, revision: "example:later",
  } };
  await promotion(f.owner,first); await promotion(f.owner,second);
  const order = await startPurchase(f);
  const created = await val(f.owner,`SELECT to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS value
    FROM public.commerce_orders WHERE id=$1`,[order.id]);
  for (const at of [from,end,created]) {
    const ts = f.pricing.selectAcquisitionTerms([first,second],at,"ZZ",fixturePolicy)!;
    const { kind, legacyPairCount, standaloneCount, nextBoundaryAt, ...terms } = await selector(f.owner,at);
    expect({ kind, terms, nextBoundaryAt }).toEqual({ kind:ts.kind,terms:ts.terms,nextBoundaryAt:ts.nextBoundaryAt });
    expect([legacyPairCount,standaloneCount]).toEqual([0,1]);
  }
  const bad = [
    [v2("example:ambiguous",from), "acquisition_terms_ambiguous", "55000"],
    [{ ...v2("example:invalid",from), applies_to_payload: { ...first.applies_to_payload,
      acquisitionTerms: { ...first.applies_to_payload.acquisitionTerms, delivery2DiscountBps: -1 } } }, "acquisition_terms_invalid","22023"],
  ] as const;
  for (const [invalid,reason,code] of bad) await edit(async db => {
    await promotion(db,invalid);
    expect(() => f.pricing.selectAcquisitionTerms([first,second,invalid],end,"ZZ",fixturePolicy)).toThrow(reason);
    await refuses(selector(db,end),reason,code);
  });
  const tooEarly = new Date(Date.parse(from)-1000).toISOString();
  expect(() => f.pricing.selectAcquisitionTerms([first,second],tooEarly,"ZZ",fixturePolicy)).toThrow("acquisition_terms_not_effective");
  await refuses(selector(f.owner,tooEarly),"acquisition_terms_not_effective");
});

it("refuses acquisition changes independently after a real activation", async () => {
  const row = await promotion(f.owner,v2("example:source",await fromYesterday(f.owner)));
  const terms = f.pricing.selectAcquisitionTerms([row],await clock(f.owner),"ZZ",fixturePolicy)!.terms;
  const order = await startPurchase(f,{mode:"subscription",discount:row.id,terms:{...terms}});
  await order.activate();
  await assertReadyOrder();
  for (const key of Object.keys(terms)) await edit(async db => {
    await replaceSnapshot(db,order.id,["context","acquisitionTerms",key],"changed");
    await evaluateEdited(db,claimRefusal);
  });
  for (const [path,value,message] of [
    [["context","acquisitionTerms","extra"],true,claimRefusal],
    [["context","acquisitionCapability"],null,claimRefusal],
    [["context","pricingPolicy","promotionEngineVersion"],"promotion-engine.v1",policyRefusal],
  ] as const) await edit(async db => {
    await replaceSnapshot(db,order.id,[...path],value);
    await evaluateEdited(db,message);
  });
  for (const sql of [
    "UPDATE public.commerce_promotion_definitions SET definition=definition||'{\"name\":\"Edited\"}' WHERE promotion_id=$1",
    "UPDATE public.commerce_promotion_definitions SET active=false WHERE promotion_id=$1",
  ]) await edit(async db => {
    await db.query(sql,[row.id]);
    await evaluateEdited(db,claimRefusal);
  });
  for (const sql of [
    "UPDATE public.subscription_activations SET client_id=gen_random_uuid() WHERE order_id=$1",
    "UPDATE public.commerce_orders SET subscription_cycle_id=NULL WHERE id=$1",
  ]) await edit(async db => {
    await db.query("SET LOCAL session_replication_role='replica'");
    await db.query(sql,[order.id]);
    await evaluateEdited(db,claimRefusal);
  });
});

it.each(["ambiguous","invalid","missing region"] as const)("refuses an activated acquisition with %s", async problem => {
  const from = await fromYesterday(f.owner);
  const source = await promotion(f.owner,v2(`example:active-acquisition-${problem.replace(" ","-")}`,from));
  const selected = f.pricing.selectAcquisitionTerms([source],await clock(f.owner),"ZZ",fixturePolicy)!;
  const order = await startPurchase(f,{ mode:"subscription",discount:source.id,terms:{...selected.terms} });
  await order.activate();
  await assertReadyOrder();
  await edit(async db => {
    if (problem === "missing region") {
      await db.query("DELETE FROM public.commerce_settings WHERE key='settlement_region'");
      // Call the order guard directly so the outer readiness region check cannot mask propagation here.
      await refuses(db.query("SELECT public.catalog_price_setup_assert_order_guards(statement_timestamp())"),
        "catalog_price_setup_settlement_context_unverified");
      return;
    }
    const extra = v2("example:conflicting-acquisition",from);
    if (problem === "invalid") extra.applies_to_payload.acquisitionTerms.delivery2DiscountBps = -1;
    await promotion(db,extra);
    await evaluateEdited(db,claimRefusal);
  });
});

it("retains hard guards for unbound, no-terms and legacy-pair purchases", async () => {
  const unbound = await startPurchase(f,{bound:false});
  await refuses(readiness(read),guardRefusal);
  await f.owner.query("UPDATE public.commerce_orders SET created_at=now()-interval '25 hours' WHERE id=$1",[unbound.id]);
  const available = await promotion(f.owner,v2("example:prior-offer",await fromYesterday(f.owner)));
  const initial = await startPurchase(f,{mode:"subscription",discount:available.id,
    terms:{...f.pricing.selectAcquisitionTerms([available],await clock(f.owner),"ZZ",fixturePolicy)!.terms}});
  await initial.activate();
  await f.owner.query("UPDATE public.commerce_orders SET created_at=now()-interval '25 hours' WHERE id=$1",[initial.id]);
  await f.owner.query("UPDATE public.commerce_promotion_definitions SET active=false WHERE promotion_id=$1",[available.id]);
  const noTerms = await startPurchase(f,{mode:"subscription",clientId:initial.clientId,useAcquisitionAdapter:true});
  await refuses(readiness(read),guardRefusal);
  await f.owner.query("UPDATE public.commerce_orders SET created_at=now()-interval '25 hours' WHERE id=$1",[noTerms.id]);
  const legacyWithoutClaim = await startPurchase(f,{mode:"subscription",legacy:true});
  await refuses(readiness(read),admissionRefusal);
  await f.owner.query("UPDATE public.commerce_orders SET created_at=now()-interval '25 hours' WHERE id=$1",[legacyWithoutClaim.id]);
  const from = await fromYesterday(f.owner);
  const legacy = v2("example:legacy",from);
  const mirror = v2("example:mirror",from);
  const metadata = { schemaVersion:"subscription-acquisition.v1",revision:"legacy-50-35",delivery2DiscountBps:3500 };
  for (const definition of [
    { ...legacy, discount_value:44.404, promotion_engine_version:"promotion-engine.v1", benefit_kind:"percentage", benefit_value_bps:null },
    { ...mirror, discount_value:50, benefit_value_bps:5000, v2_mirror_of:legacy.id },
  ]) await f.owner.query("INSERT INTO public.commerce_promotion_definitions(promotion_id,definition,active) VALUES($1,$2,true)",
    [definition.id,{ ...definition, applies_to_payload:{cart_mode:"subscription",acquisitionTerms:metadata} }]);
  const selected = await selector(f.owner,await clock(f.owner));
  expect(selected.kind).toBe("legacy_pair");
  const terms = Object.fromEntries(Object.entries(selected)
    .filter(([key]) => !["kind","legacyPairCount","standaloneCount","nextBoundaryAt"].includes(key)));
  const order = await startPurchase(f,{ mode:"subscription", discount:mirror.id,terms,skipAcquisitionAdapter:true });
  await order.activate();
  await refuses(readiness(read));
});

it.each([[-86400000001,false],[-86400000000,true],[0,true],[1,false]])(
  "keeps the exact window decision for creation offset %s microseconds", async (offset, inside) => {
    await edit(async db => {
      const instant = await clock(db);
      await db.query("INSERT INTO public.commerce_orders(status,created_at,metadata) VALUES('paid',$1::timestamptz + $2*interval '1 microsecond','{}')",
        [instant,offset]);
      const checked = db.query("SELECT public.catalog_price_setup_assert_order_guards($1)",[instant]);
      if (inside) await refuses(checked,admissionRefusal);
      else await expect(checked).resolves.toBeDefined();
    });
  },
);

it("upgrades the existing evidence through the real runner", async () => {
  const old = await acquisitionFixture(suffix);
  try {
    await configure(old.owner);
    const readOld = await old.publication();
    const qualifying = await startPurchase(old);
    const incomplete = await startPurchase(old,{bound:false});
    // The full suffix also adds nullable order money markers outside this forward.
    const readEvidence = () => old.effects({ omitOrderMoneyMarkers: true });
    const evidence = await readEvidence();
    await refuses(readiness(readOld),guardRefusal);
    const forward = (await old.runner.status()).pending.find(file => file.endsWith(suffix));
    expect(forward).toBeDefined();
    expect((await old.runner.apply()).applied.slice(0,1)).toEqual([forward]);
    expect(await readEvidence()).toEqual(evidence);
    await refuses(readiness(readOld),guardRefusal);
    await old.owner.query("UPDATE public.commerce_orders SET created_at=now()-interval '25 hours' WHERE id=$1",[incomplete.id]);
    await assertReadyOrder(readOld);
    expect(qualifying.id).toBeDefined();
  } finally { await old.close(); }
}, postgresSetupTimeoutMs);

it.each([
  ["v1 and v2 one-time orders above the free-shipping threshold, including a bundle and loose unit of the same SKU", "one_time"],
  ["one-time box and extra on the bound test card", "provider_box"],
  ["subscriptions for one buyer with the acquisition discount only on the first purchase", "subscription"],
] as const)("protects paid starter %s", async (_label,mode) => {
  const starter = await acquisitionFixture(undefined,"starter_runtime");
  try {
    const config = structuredClone(Object.values(configurations)[0]!);
    await starter.owner.query("DELETE FROM public.price_entries WHERE price_list_id=$1",[starter.list]);
    await starter.owner.query("DELETE FROM public.catalog_skus WHERE id=$1",[starter.product]);
    await starter.owner.query(`COMMENT ON DATABASE "${starter.database}" IS '${demonstrationMarker}'`);
    await applyDemoSeed(config, { connection: starter.owner, installRole:"postgres", runtimeRole:"starter_runtime",
      stock: createPostgresFulfillmentStockSyncPort(starter.runtime, {
        sourceKey:`starter-demo:${config.id}`,readLocalInventoryStock:async () => [],
      }), close:async () => {} });
    await configure(starter.owner,config.market.currency);
    const reader = await starter.publication();
    const product = config.offer.products[0]!;
    const host = new URL("../../examples/neutral-store/host/", import.meta.url);
    const driver = `
      import {createHash,randomUUID} from "node:crypto";
      import {readFileSync} from "node:fs";
      import {createPostgresAccountLinkStore} from "@openlup/platform/identity";
      import {createPostgresProviderPaymentControlPort,createPostgresProviderPaymentRail} from "@openlup/platform/payments";
      import {stripePaymentCapabilities,createStripeWebhookVerifyPort} from "@openlup/platform/payments/${stripePaymentCapabilities.providerKind}";
      import {dispatchAction} from ${JSON.stringify(new URL("bindings.ts",host).href)};
      import {Pool} from "pg";
      import assert from "node:assert/strict";
      import {composeNativeBindings} from ${JSON.stringify(new URL("native-composition.ts",host).href)};
      import {createOriginPolicy} from ${JSON.stringify(new URL("origin-policy.ts",host).href)};
      const {url,config,cart,buyer,promoCodes,unneeded,provider,box,retry} = JSON.parse(readFileSync(0,"utf8"));
      const accounts = createPostgresAccountLinkStore({connectionString:url});
      const pool = box && new Pool({connectionString:url});
      const grossBoxPayment = {installationRef:"shop-fixture",accountRef:"acct_fixture"};
      let calls = 0, reads = 0;
      const handoff = {kind:"client-confirmed",payload:"fixture-handoff"};
      const card = box && createPostgresProviderPaymentRail({
        executor:pool,mode:"test",truth:config.purchase.sandbox,
        resolveMethodOwner:async () => null,resolveSavedMethodOwner:async () => null,
        adapter:{
          capabilities:{...stripePaymentCapabilities,supportedCurrencies:[config.market.currency]},
          accountScope:{mode:"test",accountRef:grossBoxPayment.accountRef},
          verifyPort:createStripeWebhookVerifyPort({webhookSigningSecrets:["fixture"],mode:"test",ownAccountRef:grossBoxPayment.accountRef}),
          readbackPort:{readPayment:async ({expectedMoney}) => { reads++; return {kind:"pending",observedMoney:expectedMoney,handoff}; }},
          attemptPort:{validateInput:() => {},execute:async input => {
            calls++;
            const providerPaymentRef = "pi_"+createHash("sha256").update(input.orderRef).digest("hex").slice(0,20);
            return {dispatch:{kind:"dispatched",providerPaymentRef},outcome:{kind:"attempt",status:"processing"},handoff,diagnostics:{}};
          }},
        },
      });
      const open = options => composeNativeBindings(url,createOriginPolicy(config,3210),config,
        {current:"example-acquisition-test-material-000000000000000"},undefined,options);
      let bindings = await open(box ? {paymentRail:card,grossBoxPayment} : provider && {paymentRail:{
          provider,mode:"test",adapter:{capabilities:{unattended:"supported",readback:"supported"},readbackPort:{}},
          controlFor:session => createPostgresProviderPaymentControlPort(session,config.purchase.sandbox),
          readAttempt:async () => null,execute:async () => ({execution:{},attempt:{}})}});
      try {
        const principalRef = buyer?.principalRef ?? randomUUID();
        const client = buyer ?? await accounts.createAccount({email:principalRef+"@example.invalid",principalId:principalRef,
          acquisitionSource:"example",lifecycleStage:"customer"});
        const actor = {customerRef:client.id,principalRef,operatorRef:null,
          requesterKey:createHash("sha256").update(principalRef).digest("hex"),requestOrigin:"http://127.0.0.1:3210"};
        const call = async (action,payload,commandKey=randomUUID()) => {
          const context = {config,actor,commandKey};
          const result = box ? await dispatchAction(bindings,action,payload,context) : await bindings.actions[action](payload,context);
          if (!result.ok) throw new Error(action+" refused: "+result.code);
          return result.value;
        };
        if (retry) {
          const result = await call("checkout.create",retry.request,retry.commandKey);
          assert.equal(result.paymentHandoff,undefined);
          assert.equal(reads,0);
          assert.equal(calls,0);
          process.stdout.write(JSON.stringify({id:result.orderRef,buyer,acceptanceDigest:null}));
        } else {
          const submit = {acquisitionCapability:"subscription-acquisition.v1",locale:"en",configuration:config.id,country:config.market.country,
            termsRevision:config.legal.revision,termsAccepted:true,firstName:"Example",lastName:"Buyer",phone:"000000000",
            line1:"1 Example Lane",city:"Example",postalCode:"00000",cart,...(promoCodes && {promoCodes})};
          const review = await call("offer.validate",submit);
          if (box) assert.doesNotMatch(JSON.stringify(review),/paymentScope|paymentChannel|acct_fixture|shop-fixture/);
          const {expectedTotal,quoteAcceptance,renewalNotice} = review;
          const commandKey = randomUUID(), request = {...submit,...renewalNotice,expectedTotal,...(quoteAcceptance && {quoteAcceptance}),...(unneeded && {quoteAcceptance:unneeded})};
          const reopen = async binding => {
            await bindings.close();
            bindings = await open({paymentRail:card,grossBoxPayment:binding});
          };
          if (box) {
            await reopen(undefined);
            await assert.rejects(call("offer.validate",submit),/purchase_mode_unavailable/);
            await reopen({...grossBoxPayment,installationRef:"other"});
            await assert.rejects(call("checkout.create",request),/refused/);
            await reopen(grossBoxPayment);
          }
          const {orderRef,paymentHandoff} = await call("checkout.create",request,commandKey);
          if (box) {
            assert.equal(paymentHandoff?.clientSecret,handoff.payload);
            const resume = async expected => {
              const before = reads;
              const result = await dispatchAction(bindings,"checkout.continuation",{action:"resume",locale:"en"},{config,actor,commandKey});
              assert.ok(result.ok && result.replayed && result.value.token);
              assert.equal(result.value.orderRef,orderRef);
              assert.equal(result.value.status,"pending_payment");
              assert.deepEqual(result.value.total,expectedTotal);
              assert.deepEqual(result.value.paymentHandoff,expected);
              assert.equal(result.value.originalReviewAccepted,expected ? true : undefined);
              assert.equal(reads,before + (expected ? 1 : 0));
            };
            await reopen({...grossBoxPayment,accountRef:"other"});
            const changed = await dispatchAction(bindings,"checkout.create",request,{config,actor,commandKey});
            assert.ok(!changed.ok || !changed.value.paymentHandoff);
            await resume(undefined);
            await reopen(grossBoxPayment);
            const again = await call("checkout.create",request,commandKey);
            assert.equal(again.orderRef,orderRef);
            assert.deepEqual(again.paymentHandoff,paymentHandoff);
            await resume(paymentHandoff);
            assert.equal(calls,1);
          } else if (!provider) await call("payment.simulate",{orderRef,outcome:"captured"});
          const {quoteAcceptance:_unneeded,...without} = request;
          for (const repeat of provider || box ? [] : unneeded ? [request,{...request,quoteAcceptance:"another"},without] : [request]) {
            const replay = await call("checkout.create",repeat,commandKey);
            if (replay.orderRef !== orderRef) throw new Error("checkout replay changed the order");
          }
          const acceptanceDigest = quoteAcceptance ? createHash("sha256").update(JSON.stringify(quoteAcceptance)).digest("hex") : null;
          process.stdout.write(JSON.stringify({id:orderRef,acceptanceDigest,buyer:{id:client.id,principalRef},
            ...(box && {retry:{request,commandKey}})}));
        }
      } finally { await bindings.close(); await accounts.close(); if (pool) await pool.end(); }
    `;
    type Buyer = { id: string; principalRef: string };
    function purchase(cart: unknown, buyer?: Buyer, promoCodes?: string[], options: { unneeded?: string; provider?: string; box?: boolean; retry?: unknown } = {}): { id: string; acceptanceDigest: string | null; buyer: Buyer; retry?: unknown } {
      return JSON.parse(execFileSync(process.execPath,["--experimental-strip-types","--input-type=module","-e",driver],{
        cwd:starter.consumer,input:JSON.stringify({url:starter.runtimeUrl,config,cart,buyer,promoCodes,...options}),encoding:"utf8",timeout:20_000,
      }));
    }
    const storedAcceptance = (id: string) => val(starter.owner,
      "SELECT metadata#>'{catalogAdmissionSubmit,acceptanceTokenDigest}' AS value FROM public.commerce_orders WHERE id=$1",[id]);
    async function verifyDraftCompaction(id: string, count: number, refusal: string = guardRefusal) {
      await edit(async db => {
        await db.query("UPDATE public.outbox_events SET payload='{}' WHERE aggregate_id=$1 AND event_type='commerce.order_draft.created'",[id]);
        await evaluateEdited(db,refusal);
      },starter.owner);
      // A terminal event may legitimately lack its payload. The receipt and acceptance checks still apply.
      await starter.owner.query("UPDATE public.outbox_events SET status='processed',processed_at=now() WHERE aggregate_id=$1 AND event_type='commerce.order_draft.created'",[id]);
      await starter.owner.query("SELECT public.commerce_outbox_compact_terminal(500,now()+interval '31 days')");
      expect(await val(starter.owner,"SELECT payload AS value FROM public.outbox_events WHERE aggregate_id=$1 AND event_type='commerce.order_draft.created'",[id])).toEqual({});
      await assertReadyOrder(reader,count);
      for (const invalid of ['""', 'false', '"not a date"']) {
        await edit(async db => {
          await db.query(`UPDATE public.outbox_events SET metadata=jsonb_set(metadata,'{retentionCompactedAt}',$2::jsonb)
            WHERE aggregate_id=$1 AND event_type='commerce.order_draft.created'`,[id,invalid]);
          await evaluateEdited(db,refusal);
        },starter.owner);
      }
    }
    if (mode === "subscription") {
      const cart = { ...emptyCart(config), mode, cadenceDays: config.offer.defaultCadenceDays,
        lines: [{ sku: product.sku, quantity: 1 }] };
      const first = purchase(cart);
      await assertReadyOrder(reader);
      const second = purchase(cart,first.buyer);
      expect(second.id).not.toBe(first.id);
      const { rows } = await starter.owner.query(`SELECT o.id,o.status,o.metadata#>'{quoteSnapshot,quote}' AS quote,
        o.metadata#>>'{catalogAdmissionSubmit,acceptanceTokenDigest}' AS digest,a.subscription_id,
        a.state,c.status AS cycle_status,r.completed_at IS NOT NULL AS attached,
        t.id AS acceptance_id,t.pricing_mode,t.rendered_disclosure
        FROM public.commerce_orders o LEFT JOIN public.subscription_activations a ON a.order_id=o.id AND a.client_id=o.client_id
        LEFT JOIN public.subscription_cycles c ON c.id=o.subscription_cycle_id AND c.subscription_id=a.subscription_id
        LEFT JOIN public.subscription_renewal_attachments r ON r.order_id=o.id AND r.subscription_id=a.subscription_id
        LEFT JOIN public.subscription_terms_acceptances t ON t.order_id=o.id AND t.subscription_id=a.subscription_id AND t.client_id=o.client_id
        WHERE o.client_id=$1 ORDER BY o.id=$2 DESC`,[first.buyer.id,first.id]);
      expect(rows).toHaveLength(2);
      expect(first.acceptanceDigest).toMatch(/^[a-f0-9]{64}$/u);
      expect(second.acceptanceDigest).toBeNull();
      for (const [index,order] of [first,second].entries()) {
        expect(rows[index]).toMatchObject({ id:order.id, status:"paid", digest:order.acceptanceDigest, state:"active",
          cycle_status:"paid", attached:true, pricing_mode:"gross_fixed", acceptance_id:expect.any(String),
          quote:{ context:{mode:"subscription",acquisitionCapability:"subscription-acquisition.v1"} } });
        expect(rows[index].rendered_disclosure).toBe(rows[index].quote.context.termsDisclosure.renderedDisclosure);
      }
      expect(rows[1].acceptance_id).not.toBe(rows[0].acceptance_id);
      expect(rows[1].subscription_id).not.toBe(rows[0].subscription_id);
      const promotionId = `demo-acquisition:${config.id}`;
      expect(rows[0].quote.context.acquisitionTerms.sourcePromotionId).toBe(promotionId);
      expect(rows[0].quote.discounts).toMatchObject([{ promotionId }]);
      expect(rows[1].quote.context.acquisitionTerms).toBeUndefined();
      expect(rows[1].quote.discounts).toEqual([]);
      expect(rows[1].quote.discountTotalGross.amountMinor).toBe(0);
      expect(await val(starter.owner,"SELECT count(*)::int AS value FROM public.commerce_order_adjustments WHERE order_id=$1",[second.id])).toBe(0);
      expect((await starter.owner.query(`SELECT order_id,promotion_id,status FROM public.commerce_promotion_claims
        WHERE client_id=$1`,[first.buyer.id])).rows).toEqual([{order_id:first.id,promotion_id:promotionId,status:"redeemed"}]);
      expect((await starter.owner.query(`SELECT i.order_id,e.state,e.outcome FROM public.commerce_settlement_intents i
        LEFT JOIN public.payment_truth_events e ON e.settlement_intent_id=i.id ORDER BY i.order_id=$1 DESC`,[first.id])).rows)
        .toEqual([first,second].map(order => ({order_id:order.id,state:"settled",outcome:"captured"})));
      const before = await starter.effects();
      const result = await assertReadyOrder(reader,2);
      expect(result.evidence.priceMismatchCount).toBe(0);
      expect(await starter.effects()).toEqual(before);
      const { id } = second;
      const { context } = rows[1].quote;
      expect(context.subscriptionAcceptanceDigest).toMatch(/^[a-f0-9]{64}$/u);
      await verifyDraftCompaction(id,2);
      // Without the event payload, the receipt and both snapshots must still bind the accepted context.
      await edit(async db => {
        const previous = { ...context };
        delete previous.subscriptionAcceptanceDigest;
        await replaceSnapshot(db,id,["context"],previous);
        await evaluateEdited(db,guardRefusal);
      },starter.owner);
      await edit(async db => {
        await replaceSnapshot(db,id,["context","renewalLegalRevision"],"other-revision");
        await evaluateEdited(db,guardRefusal);
      },starter.owner);
      // The buyer and method are shared. Each settlement still has its own authorization.
      await edit(async db => {
        await db.query("SET LOCAL session_replication_role='replica'");
        expect((await db.query(`UPDATE public.subscription_activations a SET payment_fingerprint=b.payment_fingerprint
          FROM public.subscription_activations b WHERE a.order_id=$1 AND b.order_id=$2
          AND a.payment_fingerprint<>b.payment_fingerprint`,[id,first.id])).rowCount).toBe(1);
        await evaluateEdited(db,guardRefusal);
      },starter.owner);
      for (const field of ["authorizationRef","methodEvidenceRef","unattendedChargeAuthorizedAt"]) await edit(async db => {
        await db.query("SET LOCAL session_replication_role='replica'");
        expect((await db.query(`UPDATE public.subscription_renewal_attachments r
          SET purchase_facts=jsonb_set(r.purchase_facts,ARRAY[$3::text],b.purchase_facts->$3::text)
          FROM public.subscription_renewal_attachments b WHERE r.order_id=$1 AND b.order_id=$2
          AND r.purchase_facts->$3::text <> b.purchase_facts->$3::text`,[id,first.id,field])).rowCount,field).toBe(1);
        await evaluateEdited(db,guardRefusal);
      },starter.owner);
      for (const [label,sql] of [
        ["changed submit", `UPDATE public.commerce_orders SET metadata=jsonb_set(metadata,
          '{catalogAdmissionSubmit,submitDigest}',to_jsonb(repeat('a',64))) WHERE id=$1`],
        ["activation cadence", "UPDATE public.subscription_activations SET cadence_days=cadence_days+1 WHERE order_id=$1"],
        ["paid cycle time", `UPDATE public.subscription_cycles SET scheduled_at=scheduled_at+interval '1 second'
          WHERE id=(SELECT subscription_cycle_id FROM public.commerce_orders WHERE id=$1)`],
        ["pending attachment", "UPDATE public.subscription_renewal_attachments SET completed_at=NULL WHERE order_id=$1"],
        ["changed payer", `UPDATE public.subscription_renewal_attachments
          SET purchase_facts=jsonb_set(purchase_facts,'{payerAccountRef}','"sandbox:other"') WHERE order_id=$1`],
        ["changed method", `UPDATE public.subscription_renewal_attachments
          SET purchase_facts=jsonb_set(purchase_facts,'{methodRef}','"sandbox:other"') WHERE order_id=$1`],
        ["changed renewal line", `UPDATE public.subscription_renewal_attachments
          SET purchase_facts=jsonb_set(purchase_facts,'{lines,0,quantity}','2') WHERE order_id=$1`],
        ["foreign consent", "UPDATE public.subscription_terms_acceptances SET client_id=gen_random_uuid() WHERE order_id=$1"],
        ["changed disclosure", "UPDATE public.subscription_terms_acceptances SET rendered_disclosure='Changed' WHERE order_id=$1"],
      ] as const) await edit(async db => {
        await db.query("SET LOCAL session_replication_role='replica'");
        expect((await db.query(sql,[id])).rowCount,label).toBe(1);
        await evaluateEdited(db,guardRefusal);
      },starter.owner);
      // An acceptance that this agreement does not need is not evidence, and is not stored.
      const presented = purchase(cart,first.buyer,undefined,{ unneeded:"not needed" });
      expect(presented.acceptanceDigest).toBeNull();
      expect(await storedAcceptance(presented.id)).toBeNull();
      await assertReadyOrder(reader,3);
      return;
    }
    const card = { code: "PAIR", title: { en: "Dawn pair", pl: "Para Świt" },
      permittedPurchaseModes: ["one_time"], contents: [{ sku: product.sku, quantity: 2 }] } as const;
    config.offer.purchaseSelectionVersion = 2;
    config.offer.bundleOffers = [card];
    const bundleId = randomUUID();
    await starter.owner.query("INSERT INTO public.catalog_bundles(id,code,title,status) VALUES($1,$2,$3,'active')",
      [bundleId,card.code,card.title.en]);
    await starter.owner.query("INSERT INTO public.catalog_bundle_components(bundle_id,catalog_sku_id,quantity) VALUES($1,$2,2)",
      [bundleId,demoIdentifier(config,"sku",product.sku)]);
    await starter.owner.query(`INSERT INTO public.catalog_bundle_prices(bundle_id,price_list_id,mode,target_price_minor,valid_from)
      VALUES($1,$2,'any',7799,statement_timestamp()-interval '1 day')`,[bundleId,demoIdentifier(config,"price-list",config.market.currency)]);
    const single = addProduct(config,emptyCart(config),product,1);
    const bundle = addBundle(config,emptyCart(config),card,"one_time",[])!;
    const carts = [single,editableCart(config,single),addProduct(config,bundle,product,1)];
    async function scheduleCoupon() {
      const [actor,promotionId] = [randomUUID(),randomUUID()];
      await starter.owner.query("INSERT INTO public.platform_human_principals(principal_id,email) VALUES($1,$2)",[actor,`${actor}@example.invalid`]);
      await starter.owner.query(`INSERT INTO public.platform_human_memberships(principal_id,role,membership_state,membership_provenance,membership_accepted_at)
        VALUES($1,'admin','active','legacy',statement_timestamp())`,[actor]);
      const panel = await starter.owner.connect();
      try {
        await panel.query("SELECT set_config('request.jwt.claims',$1,false)",[JSON.stringify({ sub:actor,role:"authenticated" })]);
        await panel.query("SET ROLE authenticated");
        const schedule = createPostgresPromotionSchedule({ query: (sql,args) => panel.query(sql,args as unknown[]) });
        const input = { promotionId,action:"schedule",validFrom:await fromYesterday(starter.owner),validTo:"2099-01-01T00:00:00.000Z",
          coupon:{ code:"SAVE10",region:config.market.country,discountBps:1000,limit:5 } } as const;
        const review = await schedule.preview(input,"a".repeat(64));
        expect(await schedule.apply(input,"a".repeat(64),review.reviewKey)).toMatchObject({ active:true });
      } finally { panel.release(true); }
      return promotionId;
    }
    if (mode === "provider_box") {
      const { id, buyer, acceptanceDigest, retry } = purchase(carts[2],undefined,undefined,{ box: true });
      expect(acceptanceDigest).toMatch(/^[0-9a-f]{64}$/u);
      expect(await storedAcceptance(id)).toBe(acceptanceDigest);
      const currency = config.market.currency;
      const scope = { installationRef: "shop-fixture", accountRef: "acct_fixture", mode: "test", currency, methodKey: "card",
        providerKey: stripePaymentCapabilities.providerKind, channelKey: stripePaymentCapabilities.providerKind };
      const { rows } = await starter.owner.query(`SELECT o.status, o.metadata#>'{quoteSnapshot,quote,context}' AS context,
        a.request_payload->'paymentScope' AS scope FROM public.commerce_orders o
        LEFT JOIN public.commerce_settlement_intents i ON i.order_id=o.id
        LEFT JOIN public.payment_provider_attempts a ON a.settlement_intent_id=i.id`);
      expect(rows).toMatchObject([{ status: "pending_payment", context: { paymentScope: scope }, scope }]);
      expect(await val(starter.owner,`SELECT jsonb_agg(status) AS value FROM public.fulfillment_inventory_reservations
        WHERE purchase_order_id=$1`,[id])).toEqual(["held","held","held"]);
      // Resubmit both sides of a consistent snapshot at the native SQL writer.
      // An accepted box cannot be attached to a different physical extra or parent.
      const { rows: [original] } = await starter.owner.query(`SELECT metadata->'quoteSnapshot' AS snapshot,
        metadata->'orderDraftSnapshot' AS draft,metadata->'catalogAdmissionSubmit' AS submit FROM public.commerce_orders WHERE id=$1`,[id]);
      const pair = { sku: product.sku, quantity: 2 };
      const other = config.offer.products[1]!.sku;
      for (const change of ["us","loose-country","missing-country","exclusive","other-market","foreign-price",
        "loose-key","box-parent","second-instance","fixed-mismatch","fixed-match",
        "choice-match","choice-mismatch","choice-omitted","choice-duplicate","choice-includes-extra"]) await edit(async db => {
        const { snapshot, draft, submit } = structuredClone(original);
        const context = snapshot.quote.context;
        const { purchaseSelection,bundleSelection,bundleAllocations,paymentChannel,paymentScope } = context;
        const box = bundleSelection.lines[0];
        // A matching pair of snapshots is not proof of the market. The loose
        // third position has the same SKU and money as the first component.
        const lines = draft.lines = snapshot.quote.lines;
        if (change === "us" || change === "other-market") for (const line of lines)
          line.tax.country = change === "us" ? "US" : "DE";
        if (change === "loose-country") lines[2].tax.country = "US";
        if (change === "missing-country") delete lines[0].tax.country;
        if (change === "exclusive") lines[1].tax.included = false;
        if (change === "foreign-price") {
          const list = randomUUID(), entry = randomUUID();
          await db.query("INSERT INTO public.price_lists(id,name,region_code,currency) VALUES($1,'Other market','US',$2)",[list,currency]);
          await db.query(`INSERT INTO public.price_entries(id,price_list_id,variant_id,mode,unit_price_minor)
            VALUES($1,$2,$3,'one_time',3900)`,[entry,list,lines[2].catalogFacts.skuId]);
          lines[2].catalogFacts.basePriceEntryId = lines[2].catalogFacts.resolvedPriceEntryId = entry;
          await db.query("SET LOCAL ROLE starter_runtime");
        }
        if (change === "loose-key") bundleSelection.lines[1].lineKey = "other";
        if (change === "box-parent") box.lineKey = "other";
        if (change === "second-instance") for (const part of bundleAllocations) part.bundleIndex = 2;
        if (change === "fixed-mismatch") box.bundle.choices = [{ sku: other, quantity: 2 }];
        if (change === "fixed-match") box.bundle.choices = [pair];
        if (change.startsWith("choice-")) {
          // Both SKUs are permitted. Physical lines split two units of the first across prices.
          await db.query("INSERT INTO public.catalog_bundle_components(bundle_id,catalog_sku_id,quantity) VALUES($1,$2,2)",
            [bundleId,demoIdentifier(config,"sku",other)]);
          const rules = { kind: "choice", version: 1, data: { pricing: "fixed", editable: true,
            groups: [{ quantity: 2, skus: [product.sku,other] }] } };
          const revision = await val(db,`UPDATE public.catalog_bundles SET composition_constraint=$2 WHERE id=$1
            RETURNING (extract(epoch FROM updated_at)*1000000)::bigint::text AS value`,[bundleId,rules]);
          for (const part of bundleAllocations) part.revision = revision;
          if (change === "choice-match") box.bundle.choices = [pair];
          if (change === "choice-mismatch") box.bundle.choices = [{ sku: other, quantity: 2 }];
          if (change === "choice-duplicate") box.bundle.choices = [1,1].map(quantity => ({ sku: product.sku,quantity }));
          if (change === "choice-includes-extra") box.bundle.choices = [{ ...pair, quantity: 3 }];
          await db.query("SET LOCAL ROLE starter_runtime");
        }
        context.selectionAcceptanceDigest = digest(canonicalCatalogDraftJson(["selection-acceptance.v1",submit,
          { purchaseSelection,bundleSelection,bundleAllocations,paymentChannel,paymentScope }]));
        draft.context = context;
        const write = db.query("SELECT public.commerce_create_promoted_order_draft_with_outbox($1,$2,$3,$4) AS result",
          [randomUUID(),snapshot,draft,buyer.id]);
        if (change === "choice-match") expect((await write).rows[0].result.orderDraft).toMatchObject({ replayed: false });
        else await refuses(write,change === "other-market" || change === "foreign-price"
          ? "commerce_order_draft_catalog_price_changed" : "commerce_order_draft_invalid_purchase_selection","22023");
      },change.startsWith("choice-") || change === "foreign-price" ? starter.owner : starter.runtime);
      // An empty request list does not make an adjustment automatic. Exercise
      // both the frozen discount and the definition used for the claim.
      const coupon = await scheduleCoupon();
      const auto = `demo-bundle:${config.id}`;
      for (const [promotionId,code] of [[coupon,"SAVE10"],[coupon,undefined],[auto,"SAVE10"],[auto,null]] as const) {
        await edit(async db => {
          const { snapshot, draft } = structuredClone(original);
          const amountOffMinor = promotionId === coupon ? 1169 : 584;
          if (promotionId === auto) await db.query(`UPDATE public.commerce_promotion_definitions
            SET definition=jsonb_set(definition,'{eligibility,min_cart_minor}','10000') WHERE promotion_id=$1`,[auto]);
          const discounts = [{ promotionId,code,appliesTo:"order_total",amountOffMinor,reasonCode:"promotion_v2:legacy_parity_floor" }];
          snapshot.quote.discounts = draft.discounts = discounts;
          for (const totals of [snapshot.quote,draft.totals]) {
            totals.discountTotalGross.amountMinor = amountOffMinor;
            totals.netTotal.amountMinor = totals.totalGross.amountMinor = 11699 - amountOffMinor;
          }
          await db.query("SET LOCAL ROLE starter_runtime");
          const key = randomUUID();
          const write = () => db.query("SELECT public.commerce_create_promoted_order_draft_with_outbox($1,$2,$3,$4) AS result",
            [key,snapshot,draft,buyer.id]);
          if (promotionId === auto && code === null) {
            const order = (await write()).rows[0].result.orderDraft;
            expect(order.replayed).toBe(false);
            await db.query("RESET ROLE");
            expect(await val(db,`SELECT amount_off_minor::int AS value FROM public.commerce_promotion_claims
              WHERE promotion_id=$1 AND order_id=$2 AND status='reserved'`,[auto,order.orderId.slice(6)])).toBe(amountOffMinor);
            await db.query("UPDATE public.commerce_promotion_definitions SET active=false WHERE promotion_id=$1",[auto]);
            await db.query("SET LOCAL ROLE starter_runtime");
            expect((await write()).rows[0].result.orderDraft).toMatchObject({ orderId: order.orderId, replayed: true });
          } else await refuses(write(),"commerce_order_draft_invalid_purchase_selection","22023");
        },starter.owner);
      }
      // The restarted host sees the original order but the attempt now names a different installation.
      const alter = await starter.owner.connect();
      try {
        await alter.query("SET session_replication_role='replica'");
        const updateScope = async (value: string) => expect((await alter.query(`UPDATE public.payment_provider_attempts SET
          request_payload=jsonb_set(request_payload,'{paymentScope,installationRef}',to_jsonb($1::text))`,[value])).rowCount).toBe(1);
        await updateScope("other");
        expect(purchase(carts[2],buyer,undefined,{ box: true,retry }).id).toBe(id);
        await updateScope(scope.installationRef);
      } finally { alter.release(true); }
      await onCardAttempt(starter, async ({ orderId, refunds, sends, pay, deliver }) => {
        expect(await pay(11699)).toMatchObject({ status: 200 });
        await assertReadyOrder(reader);
        await edit(async db => {
          await db.query("SET LOCAL session_replication_role='replica'");
          expect((await db.query(`UPDATE public.payment_provider_attempts SET request_payload=
            jsonb_set(request_payload,'{paymentScope,installationRef}','"other"')`)).rowCount).toBe(1);
          await evaluateEdited(db,guardRefusal);
        },starter.owner);
        const admin = randomUUID();
        await grantPriceAdmin(starter.owner, admin);
        const expected = { entryId: demoIdentifier(config,"price",product.sku+":one_time"), unitPriceMinor: 3900 };
        const bytes = canonicalCatalogPriceSetupCommand({ schemaVersion: 1, commandKey: randomUUID(),
          variantId: demoIdentifier(config,"sku",product.sku), priceListId: demoIdentifier(config,"price-list",currency),
          mode: "one_time", minQty: 1, amountKind: "gross", unitPriceMinor: 4000, expected });
        expect(await asActor(starter.owner,admin,db => val(db,"SELECT public.catalog_price_setup_apply($1,$2) AS value",[bytes,digest(bytes)])))
          .toMatchObject({ outcome: "committed", receipt: { previous: expected, current: { unitPriceMinor: 4000 } } });
        expect(await val(starter.owner,`SELECT jsonb_agg(unit_amount_minor ORDER BY unit_amount_minor) AS value
          FROM public.commerce_order_items WHERE order_id=$1`,[id])).toEqual([3899,3900,3900]);
        await assertReadyOrder(reader);
        const part = { orderId, target: { kind: "lines", lines: [{ sourceOrdinal: 2, quantity: 1 }] } as const,
          confirmed: { amountMinor: 3899, refundedMinor: 0 }, commandKey: randomUUID() };
        expect(await refunds.refund(part)).toMatchObject({ ok: true, value: { status: "pending" } });
        await refuses(readiness(reader),guardRefusal);
        expect(await deliver()).toMatchObject({ status: 200 });
        expect(await refunds.refund(part)).toMatchObject({ ok: true, replayed: true, value: { status: "settled" } });
        expect(sends).toHaveLength(1);
        expect(await refunds.preview({ orderId })).toMatchObject({ value: { refundedMinor: 3899, offer: { amountMinor: 7800 } } });
        expect(await val(starter.owner,"SELECT positions AS value FROM public.payment_order_refund_requests")).toMatchObject([
          { sourceOrdinal: 2, amountMinor: 3899, lineKey: rows[0].context.purchaseSelection.lines[1].lineKey }]);
        await edit(async db => {
          await db.query("SET LOCAL session_replication_role='replica'");
          expect((await db.query(`UPDATE public.payment_order_refund_requests SET positions=
            jsonb_set(positions,'{0,lineKey}',to_jsonb($1::text))`,[rows[0].context.purchaseSelection.lines[2].lineKey])).rowCount).toBe(1);
          await evaluateEdited(db,guardRefusal);
        },starter.owner);
        await assertReadyOrder(reader);
      }, { orderId: id, clientId: buyer.id, amountMinor: 11699, currency, at: new Date().toISOString() });
      return;
    }
    for (const [index,cart] of carts.entries()) {
      const { id, acceptanceDigest } = purchase(cart);
      expect(id).toMatch(/^[0-9a-f-]{36}$/u);
      const { rows: [order] } = await starter.owner.query(`SELECT status,metadata#>'{quoteSnapshot,quote}' AS quote,
        metadata#>'{catalogAdmissionSubmit,acceptanceTokenDigest}' AS digest FROM public.commerce_orders WHERE id=$1`,[id]);
      expect(order).toMatchObject({ status: "paid", digest: acceptanceDigest });
      const { quote } = order;
      expect(quote.subtotalGross.amountMinor).toBeGreaterThan(config.offer.freeShippingFromMinor);
      expect(quote.discounts).toEqual([]);
      expect(quote.shippingGross.amountMinor).toBe(0);
      expect(await val(starter.owner,"SELECT count(*)::integer AS value FROM public.commerce_order_adjustments WHERE order_id=$1",[id])).toBe(0);
      if (index === 0) {
        expect(acceptanceDigest).toBeNull();
        expect(quote.context.purchaseSelection).toBeUndefined();
      } else {
        expect(acceptanceDigest).toMatch(/^[0-9a-f]{64}$/u);
        expect(quote.context.purchaseSelection.schemaVersion).toBe(2);
        if (cart.lines.length > 1) {
          expect(quote.context.bundleSelection).toEqual(cart);
          expect(quote.context.bundleAllocations).toHaveLength(2);
        } else expect(quote.context.purchaseSelection).toEqual(cart);
      }
      const units = await val(starter.owner,`SELECT jsonb_agg(i.unit_amount_minor ORDER BY i.unit_amount_minor) AS value
        FROM public.commerce_order_items i JOIN public.catalog_skus s ON s.id=i.sku_id
        WHERE i.order_id=$1 AND s.sku=$2 AND i.quantity=1`,[id,product.sku]);
      expect(units).toEqual(index === 2 ? [3899,3900,3900] : [3900]);
      const before = await starter.effects();
      const result = await assertReadyOrder(reader,index+1);
      expect(result.evidence.priceMismatchCount).toBe(0);
      expect(await starter.effects()).toEqual(before);
      if (cart.schemaVersion !== 2) continue;
      expect(quote.context.selectionAcceptanceDigest).toMatch(/^[a-f0-9]{64}$/u);
      for (const [field,invalid] of [
        ["lane",'"other-checkout"'], ["submitDigest",JSON.stringify(digest("different submit"))],
        ["acceptanceTokenDigest","null"], ["acceptanceTokenDigest",'"malformed"'],
        ["acceptanceTokenDigest","1".repeat(64)], ["acceptanceTokenDigest",JSON.stringify(digest("different acceptance"))],
      ] as const) {
        await edit(async db => {
          await db.query("SET LOCAL session_replication_role='replica'");
          await db.query(`UPDATE public.commerce_orders SET metadata=jsonb_set(metadata,
            ARRAY['catalogAdmissionSubmit',$2],$3::jsonb) WHERE id=$1`,[id,field,invalid]);
          await evaluateEdited(db,guardRefusal);
        },starter.owner);
      }
      await verifyDraftCompaction(id,index+1);
      if (quote.context.bundleSelection) {
        for (const [path,value] of [
          [["bundleAllocations","0","bundleCode"],"DIFFERENT"],
          [["bundleAllocations","0","bundleIndex"],99],
          [["bundleSelection","lines","0","bundle","code"],"DIFFERENT"],
        ] as const) {
          await edit(async db => {
            await replaceSnapshot(db,id,["context",...path],value);
            await evaluateEdited(db,guardRefusal);
          },starter.owner);
        }
      }
      // Rebuild both snapshots and the receipt as they were before the acceptance binding existed.
      await edit(async db => {
        const previous = { ...quote.context };
        delete previous.selectionAcceptanceDigest;
        await replaceSnapshot(db,id,["context"],previous);
        await evaluateEdited(db,guardRefusal);
      },starter.owner);
      await edit(async db => {
        await replaceSnapshot(db,id,["context","purchaseSelection","lines","0","quantity"],2);
        await evaluateEdited(db,guardRefusal);
      },starter.owner);
    }
    // The same simple cart with a code from the Promotions panel carries a signed review and no selection.
    const promotionId = await scheduleCoupon();
    const { id, acceptanceDigest } = purchase(single,undefined,["SAVE10"]);
    const { rows: [{ quote, draft, submit }] } = await starter.owner.query(`SELECT metadata#>'{quoteSnapshot,quote}' AS quote,
      metadata->'orderDraftSnapshot' AS draft,(metadata->'catalogAdmissionSubmit')-'legacyReviewEvidence' AS submit
      FROM public.commerce_orders WHERE id=$1`,[id]);
    expect(submit.acceptanceTokenDigest).toBe(acceptanceDigest);
    expect(acceptanceDigest).toMatch(/^[0-9a-f]{64}$/u);
    expect(quote.context.purchaseSelection).toBeUndefined();
    expect(quote.discounts).toMatchObject([{ promotionId,code:"SAVE10" }]);
    const orders = carts.length + 1;
    expect((await assertReadyOrder(reader,orders)).evidence.priceMismatchCount).toBe(0);
    await verifyDraftCompaction(id,orders,claimRefusal);
    // Rebuild every record that hashes the frozen draft, so that only the named fact is wrong.
    const rebuild = async (db: PoolClient, contextPatch: Record<string,unknown>, discountPatch: Record<string,unknown> = {}, reviewed?: string | null) => {
      const context = { ...quote.context,...contextPatch };
      delete context.promotionAcceptanceDigest;
      if (reviewed !== null) context.promotionAcceptanceDigest = reviewed ?? digest(canonicalCatalogDraftJson(["promotion-acceptance.v1",submit,context]));
      await replaceSnapshot(db,id,["discounts"],[{ ...draft.discounts[0],...discountPatch }]);
      await replaceSnapshot(db,id,["context"],context);
      await db.query(`UPDATE public.commerce_order_items SET promotion_allocation_fingerprint=encode(sha256(convert_to(
        (SELECT (metadata->'orderDraftSnapshot')::text FROM public.commerce_orders WHERE id=$1)||'|effective-line-allocation.v1','UTF8')),'hex')
        WHERE order_id=$1`,[id]);
    };
    await edit(async db => {
      await rebuild(db,{ starterRequest:"another request" });
      await db.query("SET LOCAL ROLE openlup_catalog_publication");
      await assertReadyOrder(db,orders);
    },starter.owner);
    for (const [label,patch,discount] of [
      ["another code",{ promoCodes:["OTHER"] }], ["a second code",{ promoCodes:["SAVE10","OTHER"] }], ["no code",{ promoCodes:[] }],
      ["another discount",{},{ code:"OTHER" }], ["a shipping discount",{},{ appliesTo:"shipping" }], ["no reviewed definition",{ promotionDigest:"unknown" }],
      ["the first policy pair",{ pricingPolicy:{ offerPolicyVersion:"commerce.offer-policy.v1",promotionEngineVersion:"promotion-engine.v1" } }],
    ] as [string,Record<string,unknown>,Record<string,unknown>?][]) await edit(async db => {
      await rebuild(db,patch,discount);
      await db.query("SET LOCAL ROLE openlup_catalog_publication");
      await expect(readiness(db),label).rejects.toMatchObject({ code:"55000",message:claimRefusal });
    },starter.owner);
    // An order frozen before the host recorded its review, and a review of other facts.
    await edit(async db => { await rebuild(db,{},{},null); await evaluateEdited(db,claimRefusal); },starter.owner);
    await edit(async db => { await rebuild(db,{},{},"0".repeat(64)); await evaluateEdited(db,claimRefusal); },starter.owner);
    for (const field of ["submitDigest","acceptanceTokenDigest"]) await edit(async db => {
      await db.query("SET LOCAL session_replication_role='replica'");
      await db.query(`UPDATE public.commerce_orders SET metadata=jsonb_set(metadata,ARRAY['catalogAdmissionSubmit',$2],to_jsonb(repeat('a',64)))
        WHERE id=$1`,[id,field]);
      await evaluateEdited(db,claimRefusal);
    },starter.owner);
    for (const [name,sql] of orderMutations) if (name.startsWith("claim ")) await edit(async db => {
      await db.query("SET LOCAL session_replication_role='replica'");
      expect((await db.query(sql,[id])).rowCount,name).toBeGreaterThan(0);
      await evaluateEdited(db,claimRefusal);
    },starter.owner);
    // The verified acceptance above is stored. A plain cart needs none, so the host does not store one it did not check.
    const presented = purchase(single,undefined,undefined,{ unneeded:"not needed" });
    expect(await storedAcceptance(presented.id)).toBeNull();
    await assertReadyOrder(reader,orders+1);
    // The same through a provider in test mode, on the payment intent that the host opened.
    const paid = purchase(single,undefined,undefined,{ unneeded:"not needed",provider:"synthetic-provider" });
    expect(await storedAcceptance(paid.id)).toBeNull();
    const { rows: [opened] } = await starter.owner.query(`SELECT i.id AS intent,o.metadata#>'{quoteSnapshot,quote}' AS quote
      FROM public.commerce_orders o JOIN public.commerce_settlement_intents i ON i.order_id=o.id WHERE o.id=$1`,[paid.id]);
    const { provider,account } = await qualifiedPurchase({ id:paid.id,clientId:paid.buyer.id,quote:opened.quote,at:new Date().toISOString() },
      starter,opened.intent);
    await refuses(readiness(reader),guardRefusal);
    await starter.owner.query("INSERT INTO public.payment_capture_time_test_qualification VALUES(true,now(),$1,'signed_webhook',$2)",[provider,account]);
    await assertReadyOrder(reader,orders+2);
  } finally { await starter.close(); }
}, postgresSetupTimeoutMs);

it("rolls back a written draft and replays a completed bound draft without appending evidence", async () => {
  const order = await startPurchase(f);
  const before = await f.effects();
  const replay = await val(f.runtime,"SELECT public.catalog_admission_replay_order_draft($1,$2,$3,$4) AS value",
    [order.input.idempotencyKey,order.clientId,order.submit.lane,order.submit.submitDigest]);
  expect(replay).toEqual({ ...order.result,orderDraft:{...order.result.orderDraft,replayed:true} });
  const witness = await f.runtime.connect();
  try {
    await witness.query("BEGIN");
    const input = {...order.input,idempotencyKey:`purchase:${randomUUID()}`};
    const result = await f.checkout.createPostgresNativeCheckoutPersistence(witness).createOrderDraft(input,{clientId:order.clientId});
    expect(result.orderDraft.replayed).toBe(false);
    await witness.query("SELECT public.catalog_admission_attach_legacy_submit($1,$2,$3)",
      [input.idempotencyKey,order.clientId,{ ...order.submit,requestKey:input.idempotencyKey }]);
    await witness.query("ROLLBACK");
  } finally { witness.release(); }
  expect(await f.effects()).toEqual(before);
  await assertReadyOrder();
});
