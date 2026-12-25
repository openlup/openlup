import { createHash, randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createPostgresRoleFreeTransactionLane, type PgQueryExecutor } from "@openlup/platform/data";
import { createPostgresAbandonedCheckoutCompensationPort, createPostgresPurchaseReservationPort } from "@openlup/platform/inventory";
import { createPostgresNativeCheckoutPersistence } from "@openlup/platform/commerce/server/native-checkout";
import { createPostgresPurchaseRenewalWriter } from "@openlup/platform/subscriptions";
import { createPostgresInvoiceStore } from "@openlup/platform/invoicing";
import { readOperatorInvoiceSummary } from "../../examples/neutral-store/host/e4-invoice-summary.ts";
import { invoiceResult } from "../../examples/neutral-store/shared/operator-operation-schemas.ts";
import { createPostgresSandboxPaymentSimulator } from "@openlup/platform/payments";
import { captureSandboxPurchase } from "../helpers/captureSandboxPurchase.js";
import { postgresSetupTimeoutMs, postgresTeardownTimeoutMs } from "../helpers/postgresContainer.js";
import { lifecycleInstallation } from "./subscriptionLifecycleClosureFixture.js";
import { installOrderRefundTests, prepareProviderPayment, providerPayment } from "./checkoutOrderRefunds.js";
import { assertCheckoutPurchaseTemplate } from "./checkoutPurchaseTemplate.js";
import { fixture, graph, insertGraph, installPublicationActors, transaction } from "./catalogPublicationFixture.js";
import { usMixedQuote, type UsMixedInstallation } from "./checkoutUsMixedFixture.js";
import { call } from "./subscriptionNativeFixture.js";
import { registerRenewal, registrationParents } from "./subscriptionRegistrationFixture.js";

let env: UsMixedInstallation;
const customer = randomUUID(), priceList = randomUUID();
const money = (amountMinor: number) => ({ amountMinor, currency: "XXX" });
type SelectionLine = { lineKey: string; sku: string; quantity: number; mode: "one_time" | "subscription" };
const recurring: SelectionLine = { lineKey: "cycle", sku: "CHECK-A", quantity: 1, mode: "subscription" };
const once: SelectionLine = { lineKey: "today", sku: "CHECK-B", quantity: 1, mode: "one_time" };

beforeAll(async () => {
  const installation = await lifecycleInstallation("qualified-v2");
  const lane = createPostgresRoleFreeTransactionLane<PgQueryExecutor>({ connectionString: "postgresql://localhost" }, { pool: installation.runtime });
  env = { ...installation, lane };
  await env.owner.query("INSERT INTO public.clients(id,email) VALUES($1,$2)", [customer, `${customer}@example.invalid`]);
  await env.owner.query(`INSERT INTO public.price_lists(id,name,region_code,currency,valid_from)
    VALUES($1,'Checkout prices','ZZ','XXX','2026-01-01')`, [priceList]);
  for (const code of ["CHECK-A", "CHECK-B", "CHECK-C"]) {
    const product = randomUUID(), sku = randomUUID();
    await env.owner.query("INSERT INTO public.catalog_products(id,slug,name) VALUES($1,$2,$2)", [product, code.toLowerCase()]);
    await env.owner.query(`INSERT INTO public.catalog_skus(id,product_id,sku,title,sellable_standalone,sellable_in_subscription)
      VALUES($1,$2,$3,$3,true,$4)`, [sku, product, code, code !== once.sku]);
    await env.owner.query(`INSERT INTO public.price_entries(price_list_id,variant_id,mode,unit_price_minor,valid_from)
      VALUES($1,$2,'one_time',100,'2026-01-01')`, [priceList, sku]);
    if (code !== once.sku) await env.owner.query(`INSERT INTO public.price_entries(price_list_id,variant_id,mode,unit_price_minor,valid_from)
      VALUES($1,$2,'subscription',90,'2026-01-01')`, [priceList, sku]);
  }
}, postgresSetupTimeoutMs);
afterAll(() => env?.close(), postgresTeardownTimeoutMs);

function purchase(selection: SelectionLine[], enabled = true) {
  const hasPlan = selection.some(line => line.mode === "subscription");
  const subscription = hasPlan ? { offerVersion: "classic", cadenceDays: 28 } : undefined;
  const purchaseSelection = { schemaVersion: 2, configuration: "demo-us", lines: structuredClone(selection), ...(subscription && { subscription }) };
  const context = { mode: hasPlan ? "subscription" : "one_time", cadenceDays: hasPlan ? 28 : null,
    promoCodes: [] as string[], ...(enabled && { purchaseSelection }) };
  const lines = selection.map(({ sku, mode, quantity }) => {
    const unit = mode === "subscription" ? 90 : 100;
    return { sku, productSlug: sku.toLowerCase(), quantity, unitPriceGross: money(unit), lineSubtotalGross: money(unit * quantity),
      tax: { included: true, country: "ZZ", category: "standard", vatRateBps: 0, legalBasis: "Synthetic test tax",
        netAmount: money(unit * quantity), vatAmount: money(0), grossAmount: money(unit * quantity) } };
  });
  const totalGross = money(lines.reduce((sum, line) => sum + line.lineSubtotalGross.amountMinor, 0));
  const totals = { subtotalGross: totalGross, discountTotalGross: money(0), shippingGross: money(0), shippingDiscountGross: money(0),
    totalGross, netTotal: totalGross, taxTotal: money(0) };
  const discounts: { appliesTo: "order_total"; amountOffMinor: number; promotionId: string; reasonCode: string }[] = [];
  const shared = { currency: "XXX", taxIncluded: true, context, lines, discounts };
  const snapshot = { contractVersion: "commerce.v0", quote: { ...shared, ...totals } };
  const draft = { contractVersion: "commerce.v0", source: "commerce.order_draft.bff.v0", status: "draft", paymentStatus: "not_started",
    ...shared, totals };
  return { snapshot, draft, purchaseSelection, key: randomUUID() };
}
async function submit(input: ReturnType<typeof purchase>, client = customer) {
  const row = (await env.runtime.query(`SELECT public.commerce_create_promoted_order_draft_with_outbox($1,$2,$3,$4) AS result`,
    [input.key, input.snapshot, input.draft, client])).rows[0].result.orderDraft;
  return { orderId: String(row.orderId).replace(/^order_/, ""), replayed: row.replayed };
}

it("keeps the original single-mode price check when the selection is disabled", async () => {
  await expect(submit(purchase([recurring, { ...once, sku: recurring.sku }], false))).rejects.toMatchObject({
    code: "22023", message: "commerce_order_draft_catalog_price_changed",
  });
});

async function physicalStock(lines: SelectionLine[], units = 1) {
  const stockSourceKey = randomUUID();
  const clock = Date.now(), now = new Date(clock).toISOString(), expiresAt = new Date(clock + 900_000).toISOString();
  for (const sku of new Set(lines.map(line => line.sku))) {
    await env.owner.query(`INSERT INTO public.fulfillment_stock_current(source_key,sku,total_quantity,for_sale_quantity,
      reserved_unavailable_quantity,inventory_class,last_synced_at,stale_after,sync_run_id,idempotency_key,operation_fingerprint)
      VALUES($1,$2,$6,$6,0,'sellable',$3,$4,'fixture',$5,repeat('a',64))`, [stockSourceKey, sku, now, expiresAt, randomUUID(), units]);
  }
  return { stockSourceKey, now, expiresAt };
}
async function reservation(orderId: string, stock: Awaited<ReturnType<typeof physicalStock>>) {
  const items = (await env.runtime.query<{ orderItemId: string; skuId: string; quantity: number }>(`SELECT id AS "orderItemId",
    sku_id AS "skuId",quantity FROM public.commerce_order_items WHERE order_id=$1 ORDER BY line_ordinal`, [orderId])).rows;
  return { orderId, idempotencyKey: randomUUID(), items, paymentStatus: "created" as const, ...stock };
}
async function reservePhysicalItems(orderId: string, lines: SelectionLine[]) {
  const input = await reservation(orderId, await physicalStock(lines));
  const { items, stockSourceKey } = input;
  const port = createPostgresPurchaseReservationPort(env.runtime);
  const reserve = () => port.reserveOrderItems(input);
  if (lines[0]!.sku === lines[1]!.sku) {
    await expect(reserve()).rejects.toMatchObject({ message: "inventory_external_provider_insufficient_available_stock" });
    await env.owner.query("UPDATE public.fulfillment_stock_current SET total_quantity=2,for_sale_quantity=2 WHERE source_key=$1", [stockSourceKey]);
  }
  const held = await reserve();
  expect(held.reservations.map(item => item.orderItemId)).toEqual(items.map(item => item.orderItemId));
  expect(await reserve()).toMatchObject({ replayed: true, reservations: held.reservations.map(({ reservationId }) => ({ reservationId })) });
  expect((await env.owner.query(`SELECT sum(l.quantity)::int AS units FROM public.fulfillment_inventory_reservation_lines l
    JOIN public.fulfillment_inventory_reservations r ON r.id=l.reservation_id WHERE r.purchase_order_id=$1`, [orderId])).rows)
    .toEqual([{ units: 2 }]);
}

it("keeps the last A available when two mixed A + A orders overlap, then retries after expiry", async () => {
  const lines = [{ ...once, sku: recurring.sku }, recurring];
  const stock = await physicalStock(lines, 3);
  const retryAt = new Date(Date.parse(stock.now) + 60_000).toISOString();
  const first = await reservation((await submit(purchase(lines))).orderId, { ...stock, expiresAt: retryAt });
  const second = await reservation((await submit(purchase(lines))).orderId, stock);
  const port = createPostgresPurchaseReservationPort(env.runtime);
  const budget = (now: string) => call(env.runtime, "inventory_available_to_promise", [stock.stockSourceKey, recurring.sku, now, false]);
  await transaction(env.runtime, async session => {
    const held = await createPostgresPurchaseReservationPort(session).reserveOrderItems(first);
    expect(held.reservations.map(item => item.orderItemId)).toEqual(first.items.map(item => item.orderItemId));
    await expect(port.reserveOrderItems(second)).rejects.toMatchObject({ details: { code: "55P03", reason: "inventory_admission_busy" } });
  });
  await expect(port.reserveOrderItems(second)).rejects.toMatchObject({ message: "inventory_external_provider_insufficient_available_stock" });
  expect(await budget(stock.now)).toMatchObject({ hard_hold_quantity: 2, available_quantity: 1 });
  expect((await env.owner.query(`SELECT
    (SELECT count(*)::int FROM public.fulfillment_inventory_reservations WHERE purchase_order_id=$1) AS reservations,
    (SELECT count(*)::int FROM public.fulfillment_purchase_reservation_receipts WHERE idempotency_key=$2) AS receipts`,
  [second.orderId, second.idempotencyKey])).rows).toEqual([{ reservations: 0, receipts: 0 }]);
  expect(await port.expireReservations({ now: retryAt })).toMatchObject({ expiredCount: 2 });
  expect(await port.reserveOrderItems({ ...first, now: retryAt })).toMatchObject({ replayed: true,
    reservations: [{ status: "expired" }, { status: "expired" }] });
  expect(await budget(retryAt)).toMatchObject({ hard_hold_quantity: 0, available_quantity: 3 });
  const retry = { ...second, now: retryAt };
  expect(await port.reserveOrderItems(retry)).toMatchObject({ replayed: false,
    reservations: [{ status: "reserved" }, { status: "reserved" }] });
  expect(await port.reserveOrderItems(retry)).toMatchObject({ replayed: true });
  expect(await budget(retryAt)).toMatchObject({ hard_hold_quantity: 2, available_quantity: 1 });
  const compensation = createPostgresAbandonedCheckoutCompensationPort(env.runtime, () => retryAt);
  const abandon = { idempotencyKey: randomUUID(), orderId: second.orderId, reason: "checkout_failed_before_dispatch" };
  for (let i = 0; i < 2; i++) expect(await compensation.cancelAbandonedOrder(abandon)).toEqual({ cancelled: true });
  expect(await port.reserveOrderItems(retry)).toMatchObject({ replayed: true,
    reservations: [{ status: "released" }, { status: "released" }] });
  expect(await budget(retryAt)).toMatchObject({ hard_hold_quantity: 0, available_quantity: 3 });
});

it.each([true, false])("holds late money for review and ships only the new buyer's last unit (swept %s)", async swept => {
  const stock = await physicalStock([once]);
  const start = new Date(Date.parse(stock.now) - 120_000).toISOString();
  const deadline = new Date(Date.parse(stock.now) - 60_000).toISOString();
  const buyer = randomUUID();
  await env.owner.query("INSERT INTO public.clients(id,email) VALUES($1,$2)", [buyer, `${buyer}@example.invalid`]);
  const a = await reservation((await submit(purchase([once]))).orderId, { ...stock, now: start, expiresAt: deadline });
  const b = await reservation((await submit(purchase([once]), buyer)).orderId, stock);
  const port = createPostgresPurchaseReservationPort(env.runtime);
  await port.reserveOrderItems(a);
  const late = await prepareProviderPayment(env, a.orderId, start, 100);
  await expect(port.reserveOrderItems({ ...b, now: start })).rejects.toThrow("inventory_external_provider_insufficient_available_stock");
  if (swept) await port.expireReservations({ now: deadline });
  const held = await port.reserveOrderItems(b);

  const ship = (id: string) => call(env.runtime, "fulfillment_create_shipment", [`shipment:${id}`, id, "last-unit"]);
  await env.owner.query("INSERT INTO public.fulfillment_ports(port_key,provider_type,routable) VALUES('last-unit','3pl',true) ON CONFLICT DO NOTHING");
  // The event describes an earlier capture. The unit has already been promised elsewhere.
  const first = await late.capture("late");
  expect(first).toMatchObject({ paymentResult: { kind: "ignored_success_requiring_review" } });
  expect(await late.capture("late")).toMatchObject({ paymentResult: { replayed: true } });
  expect(await call(env.runtime, "payment_provider_attempt_read", [late.intentId, late.attempt]))
    .toMatchObject({ captureReviewRequired: true, observedSuccess: true });
  await expect(ship(a.orderId)).rejects.toThrow("fulfillment_create_shipment_order_not_fulfillable");

  const paid = await providerPayment(env, b.orderId, stock.now, 100);
  expect(await paid.capture("original")).toMatchObject({ paymentResult: { replayed: true } });
  const shipment = (await ship(b.orderId)).shipment.id;
  const consume = () => call(env.runtime, "fulfillment_consume_parcel_reservations", [`consume:${shipment}`, shipment]);
  expect(await consume()).toEqual({ consumedReservationIds: [held.reservations[0]!.reservationId], replayed: false });
  expect(await consume()).toMatchObject({ replayed: true });
  expect(await late.capture("after-shipment")).toMatchObject({ paymentResult: { kind: "ignored_success_requiring_review" } });
  const effects = await env.owner.query(`SELECT o.client_id, o.status, r.status AS hold,
      (SELECT count(*)::int FROM public.commerce_settlement_transitions WHERE intent_id=i.id AND outcome='succeeded') AS settlements,
      (SELECT count(*)::int FROM public.payment_truth_events WHERE settlement_intent_id=i.id
        AND outcome='captured' AND state='open' AND review_required_at IS NOT NULL) AS reviews,
      (SELECT count(*)::int FROM public.fulfillment_shipments WHERE order_id=o.id) AS shipments
    FROM public.commerce_orders o JOIN public.commerce_settlement_intents i ON i.order_id=o.id
    JOIN public.fulfillment_inventory_reservations r ON r.purchase_order_id=o.id
    WHERE o.id IN ($1,$2) ORDER BY o.id=$2`, [a.orderId, b.orderId]);
  expect(effects.rows).toEqual([
    { client_id: customer, status: "pending_payment", hold: swept ? "expired" : "held", settlements: 0, reviews: 1, shipments: 0 },
    { client_id: buyer, status: "paid", hold: "consumed", settlements: 1, reviews: 0, shipments: 1 },
  ]);
});

async function settle(orderId: string, key: string, total: number) {
  const at = new Date().toISOString();
  const intent = (await env.runtime.query("SELECT public.commerce_open_settlement_intent($1,$2,'sandbox',$3,'XXX','{}',$4) AS result",
    [`open:${key}`, orderId, total, at])).rows[0].result.settlement.id;
  const simulator = createPostgresSandboxPaymentSimulator(env.runtime, {
    dunningTemplateSlug: "failed", recoveryUrlPath: "/recover", recoveryTemplateSlug: "recovered",
  });
  expect(await captureSandboxPurchase(simulator, { settlementIntentId: intent, key, at })).toMatchObject({ status: 200 });
  await env.runtime.query("SELECT public.subscription_declare_provisional_activation($1,$2,28,$3)", [`declare:${key}`, orderId, at]);
  const settled = (await env.runtime.query("SELECT external_ref,id FROM public.commerce_settlement_intents WHERE id=$1", [intent])).rows[0];
  return { at, fingerprint: createHash("sha256").update(settled.external_ref ?? settled.id).digest("hex") };
}

it.each([
  { name: "A recurring + B once", lines: [recurring, once], ordinal: 1 },
  { name: "A once + A recurring at a different price", lines: [{ ...once, sku: recurring.sku }, recurring], ordinal: 2 },
])("persists one purchase and attaches only the exact recurring line after reconnecting for $name", async ({ lines, ordinal }) => {
  const input = purchase(lines);
  const { orderId } = await submit(input);
  const db = await env.runtime.connect();
  try {
    const stored = (await db.query("SELECT metadata,total_amount_minor::int FROM public.commerce_orders WHERE id=$1", [orderId])).rows[0];
    expect(stored.total_amount_minor).toBe(190);
    expect(stored.metadata.orderDraftSnapshot.context.purchaseSelection).toEqual(input.purchaseSelection);
    expect(stored.metadata.quoteSnapshot.quote.context.purchaseSelection).toEqual(input.purchaseSelection);
    expect((await db.query(`SELECT i.line_ordinal,k.sku,i.quantity,i.unit_amount_minor::int FROM public.commerce_order_items i
      JOIN public.catalog_skus k ON k.id=i.sku_id WHERE order_id=$1 ORDER BY line_ordinal`, [orderId])).rows)
      .toEqual(lines.map(({ sku, quantity, mode }, index) => ({ line_ordinal: index + 1, sku, quantity, unit_amount_minor: mode === "subscription" ? 90 : 100 })));
  } finally { db.release(true); }

  expect(await submit(input)).toEqual({ orderId, replayed: true });
  const changed = purchase(lines.map(line => ({ ...line, lineKey: randomUUID() })));
  await expect(submit({ ...changed, key: input.key })).rejects.toMatchObject({ code: "23505" });
  await reservePhysicalItems(orderId, lines);
  const { at, fingerprint } = await settle(orderId, input.key, 190);
  const line = { lineOrdinal: ordinal, sku: recurring.sku, quantity: 1, unitAmountMinor: 90 };
  const facts = renewalFacts(at, [line]);
  const addedTerms = { version: "native.renewal-terms.v1",
    shippingTerms: { version: "shipping-threshold.v1", currency: "XXX", flatMinor: 30, freeThresholdMinor: 90 } };
  await expect(registerRenewal(env.runtime, registrationParents[1], orderId, { ...facts, renewalTerms: addedTerms }))
    .rejects.toMatchObject({ message: "subscription_renewal_purchase_selection_mismatch" });
  const wrongTerms = { version: "native.renewal-terms.v1", linePricing: [{ sku: line.sku, quantity: line.quantity,
    unitAmountMinor: line.unitAmountMinor, isAddon: false, quoteLine: input.draft.lines[2 - ordinal] }] };
  await expect(registerRenewal(env.runtime, registrationParents[1], orderId, { ...facts, renewalTerms: wrongTerms }))
    .rejects.toMatchObject({ message: "subscription_renewal_purchase_selection_mismatch" });
  await expect(registerRenewal(env.runtime, registrationParents[1], orderId, { ...facts, acquisitionRef: "promotion" }))
    .rejects.toMatchObject({ message: "subscription_renewal_purchase_selection_mismatch" });
  const subscriptionId = await assertAttachment(orderId, input.key, fingerprint, facts, ordinal);
  await assertCheckoutPurchaseTemplate(env, orderId, subscriptionId, customer, ordinal);
});

function renewalFacts(at: string, lines: { lineOrdinal: number; sku: string; quantity: number; unitAmountMinor: number }[]) {
  return { settlementChannelKey: "sandbox", authorizationRef: "sandbox:authorization", unattendedChargeAuthorizedAt: at,
    payerAccountRef: null, methodRef: "sandbox:method", methodEvidenceRef: "sandbox:evidence", stockSourceKey: "checkout-stock",
    templateId: "checkout-template", cadenceDays: 28, currency: "XXX", lines, shippingAmountMinor: 0, acquisitionRef: null };
}

it.each([
  { freeThresholdMinor: 150, shippingAmountMinor: 30, pricingMode: "gross_fixed" as const },
  { freeThresholdMinor: 90, shippingAmountMinor: 0, pricingMode: undefined },
])("binds renewal shipping and the gross basis at the paid threshold of $freeThresholdMinor", async ({ freeThresholdMinor, shippingAmountMinor, pricingMode }) => {
  const input = purchase([recurring, once]);
  const shippingTerms = { version: "shipping-threshold.v1" as const, currency: "XXX", flatMinor: 30, freeThresholdMinor };
  Object.assign(input.draft.context, { shippingTerms });
  const { orderId } = await submit(input);
  const { at, fingerprint } = await settle(orderId, input.key, 190);
  const facts = renewalFacts(at, [{ lineOrdinal: 1, sku: recurring.sku, quantity: 1, unitAmountMinor: 90 }]);
  const renewalTerms = { version: "native.renewal-terms.v1" as const, shippingTerms,
    ...(pricingMode ? { pricingMode } : {}) };
  const valid = { ...facts, renewalTerms, shippingAmountMinor };
  const net = { ...valid, renewalTerms: { ...renewalTerms, pricingMode: "net_fixed" as const } };
  const mismatch = { code: "22023", message: "subscription_renewal_purchase_selection_mismatch" };
  for (const parent of registrationParents) {
    await expect(registerRenewal(env.runtime, parent, orderId, facts)).rejects.toMatchObject(mismatch);
  }
  for (const invalid of [{ ...valid, shippingAmountMinor: 30 - shippingAmountMinor },
    { ...valid, renewalTerms: { ...renewalTerms, shippingTerms: { ...shippingTerms, freeThresholdMinor: freeThresholdMinor - 1 } } }]) {
    await expect(registerRenewal(env.runtime, registrationParents[1], orderId, invalid)).rejects.toMatchObject(mismatch);
  }
  await expect(createPostgresPurchaseRenewalWriter(env.runtime).register(orderId, net)).rejects.toMatchObject(mismatch);
  const subscriptionId = await activate(orderId, input.key, fingerprint, valid);
  for (const invalid of [facts, net]) {
    await expect(transaction(env.owner, async db => {
      await db.query("UPDATE public.subscription_renewal_attachments SET purchase_facts=$2 WHERE order_id=$1", [orderId, invalid]);
      await db.query("SELECT public.subscription_complete_renewal_attachment($1)", [orderId]);
    })).rejects.toMatchObject(mismatch);
  }
  expect(await createPostgresPurchaseRenewalWriter(env.runtime).complete(orderId)).toMatchObject({ subscriptionId, replayed: false });
  expect((await env.runtime.query("SELECT public.subscription_renewal_purchase_terms($1) AS terms", [subscriptionId])).rows[0].terms)
    .toMatchObject({ renewalTerms, shippingAmountMinor });
});

async function assertAttachment(orderId: string, key: string, fingerprint: string,
  facts: ReturnType<typeof renewalFacts>, ordinal: number) {
  const line = facts.lines[0]!;
  for (const parent of registrationParents) {
    for (const changedLine of [{ lineOrdinal: 3 - ordinal }, { quantity: 2 }, { unitAmountMinor: 100 }, { sku: once.sku }]) {
      await expect(registerRenewal(env.runtime, parent, orderId, { ...facts, lines: [{ ...line, ...changedLine }] }))
        .rejects.toMatchObject({ code: "22023", message: "subscription_renewal_purchase_selection_mismatch" });
    }
  }
  const subscriptionId = await activate(orderId, key, fingerprint, facts);
  // A stale repair must not bind a different line after initial registration succeeded.
  await expect(transaction(env.owner, async db => {
    await db.query(`UPDATE public.subscription_renewal_attachments SET purchase_facts=jsonb_set(purchase_facts,
      '{lines,0,lineOrdinal}',to_jsonb($2::integer)) WHERE order_id=$1`, [orderId, 3 - ordinal]);
    await db.query("SELECT public.subscription_complete_renewal_attachment($1)", [orderId]);
  })).rejects.toMatchObject({ message: "subscription_renewal_purchase_selection_mismatch" });
  const complete = async () => (await env.runtime.query("SELECT public.subscription_complete_renewal_attachment($1) AS result", [orderId])).rows[0].result;
  expect(await complete()).toEqual({ subscriptionId, replayed: false });
  expect(await complete()).toEqual({ subscriptionId, replayed: true });
  expect((await env.runtime.query(`SELECT line_ordinal,sku,quantity,unit_amount_minor::int
    FROM public.subscription_renewal_term_lines WHERE subscription_id=$1`, [subscriptionId])).rows)
    .toEqual([{ line_ordinal: ordinal, sku: recurring.sku, quantity: 1, unit_amount_minor: 90 }]);
  return subscriptionId;
}

async function activate(orderId: string, key: string, fingerprint: string, facts: ReturnType<typeof renewalFacts>) {
  expect(await registerRenewal(env.runtime, registrationParents[1], orderId, facts)).toMatchObject({ orderId, replayed: false });
  expect(await registerRenewal(env.runtime, registrationParents[1], orderId, facts)).toMatchObject({ orderId, replayed: true });
  const activated = (await env.runtime.query("SELECT public.subscription_activate_from_captured_payment($1,$2,$3) AS result",
    [`activate:${key}`, orderId, fingerprint])).rows[0].result;
  return String(activated.subscriptionId);
}

it.each([recurring, once])("keeps homogeneous $mode selection totals equal to v1", async line => {
  const orders = await Promise.all([submit(purchase([line], false)), submit(purchase([line]))]);
  const result = await env.runtime.query(`SELECT total_amount_minor::int FROM public.commerce_orders WHERE id=ANY($1::uuid[])`,
    [orders.map(order => order.orderId)]);
  expect(result.rows).toHaveLength(2);
  expect(result.rows[0]).toEqual(result.rows[1]);
  const legacy = await readOperatorInvoiceSummary(env.runtime, orders[0].orderId);
  if (legacy.kind !== "found") throw new Error("expected the legacy order");
  expect(invoiceResult.parse(legacy.summary)).not.toHaveProperty("purchaseLines");
});

it("refuses ambiguous, mismatched and promotional selections before creating a receipt", async () => {
  const malformed = purchase([recurring, once]);
  const noPlan = purchase([recurring, once]);
  delete noPlan.purchaseSelection.subscription;
  const unknown = purchase([recurring, once]);
  unknown.purchaseSelection.schemaVersion = 3;
  const mismatched = purchase([recurring, once]);
  mismatched.draft = structuredClone(mismatched.draft);
  mismatched.draft.context.purchaseSelection!.lines[0]!.lineKey = "other";
  const unwantedPlan = purchase([once]);
  unwantedPlan.purchaseSelection.subscription = { offerVersion: "classic", cadenceDays: 28 };
  const quantity = purchase([{ ...recurring, quantity: 100 }, once]);
  const role = purchase([recurring, once]);
  role.draft.context.mode = "one_time";
  const unknownField = purchase([recurring, once]);
  Object.assign(unknownField.purchaseSelection.lines[0]!, { price: 90 });
  malformed.draft.context.cadenceDays = 1;
  const exclusive = purchase([recurring, once]);
  exclusive.draft.taxIncluded = exclusive.snapshot.quote.taxIncluded = false;
  const cases = [malformed, mismatched, noPlan, unwantedPlan, unknown, quantity, role, unknownField, exclusive,
    purchase([recurring, { ...once, lineKey: recurring.lineKey }]), purchase([recurring, { ...recurring, lineKey: once.lineKey }])];
  for (const input of cases) await expect(submit(input)).rejects.toMatchObject({ message: "commerce_order_draft_invalid_purchase_selection" });
  const code = purchase([recurring, once]);
  code.draft.context.promoCodes.push("PROMO");
  const promotion = purchase([recurring, once]);
  Object.assign(promotion.draft.context, { acquisitionTerms: {} });
  for (const input of [code, promotion]) await expect(submit(input)).rejects.toMatchObject({ message: "commerce_order_draft_mixed_promotion_unsupported" });
  expect((await env.runtime.query(`SELECT order_id FROM public.commerce_order_draft_receipts WHERE idempotency_key=ANY($1::text[])`,
    [[...cases, code, promotion].map(input => input.key)])).rows).toEqual([]);
});

// The first payment covers the complete order. No live provider or renewal credential is involved.
installOrderRefundTests(() => env, (...args) => providerPayment(env, ...args), async () => {
  const input = purchase([{ ...once, quantity: 2 }]);
  const promotionId = randomUUID();
  await env.owner.query("INSERT INTO public.commerce_promotion_definitions(promotion_id,definition,active) VALUES($1,$2,true)",
    [promotionId, { id: promotionId, status: "active", trigger_type: "automatic", discount_type: "fixed_amount", discount_value: 1,
      applies_to_kind: "order_total", applies_to_payload: {}, stacking_rule: "exclusive", eligibility: {}, region_availability: ["ZZ"] }]);
  input.draft.discounts.push({ promotionId, appliesTo: "order_total", amountOffMinor: 1, reasonCode: "promotion_fixed_amount" });
  Object.assign(input.draft.lines[0]!.tax, { vatRateBps: 2000, netAmount: money(167), vatAmount: money(33) });
  for (const totals of [input.draft.totals, input.snapshot.quote]) {
    Object.assign(totals, { discountTotalGross: money(1), shippingGross: money(29),
      totalGross: money(228), netTotal: money(190), taxTotal: money(38) });
  }
  return { ...await submit(input), clientId: customer };
});

it.each(["provisional", "active"])("keeps the A + A agreement separate from provider refunds when %s", async state => {
  const lines = [{ ...once, sku: recurring.sku }, recurring];
  const input = purchase(lines);
  const { orderId } = await submit(input);
  await reservePhysicalItems(orderId, lines);
  const at = new Date().toISOString();
  await env.runtime.query("SELECT public.subscription_declare_provisional_activation($1,$2,28,$3)", [`declare:${input.key}`, orderId, at]);
  const facts = renewalFacts(at, [{ lineOrdinal: 2, sku: recurring.sku, quantity: 1, unitAmountMinor: 90 }]);
  await registerRenewal(env.runtime, registrationParents[1], orderId, facts);
  const { capture, refund, fingerprint } = await providerPayment(env, orderId, at);
  const activateNow = () => call(env.runtime, "subscription_activate_from_captured_payment", [`activate:${input.key}`, orderId, fingerprint]);
  if (state === "active") {
    const activation = await activateNow();
    expect(await createPostgresPurchaseRenewalWriter(env.runtime).complete(orderId))
      .toMatchObject({ subscriptionId: activation.subscriptionId, replayed: false });
  }
  const agreement = async () => (await env.owner.query(`SELECT a.state, a.subscription_id, s.status, s.next_cycle_at,
    l.line_ordinal, l.quantity, l.sku, l.unit_amount_minor::int FROM public.subscription_activations a
    LEFT JOIN public.subscriptions s ON s.id=a.subscription_id
    LEFT JOIN public.subscription_renewal_term_lines l ON l.subscription_id=a.subscription_id WHERE a.order_id=$1`, [orderId])).rows;
  const holds = async () => (await env.owner.query(`SELECT status FROM public.fulfillment_inventory_reservations
    WHERE purchase_order_id=$1`, [orderId])).rows.map(row => row.status);
  const original = await agreement();
  expect(original).toMatchObject([state === "active" ? { state, status: state, sku: recurring.sku, line_ordinal: 2,
    quantity: 1, unit_amount_minor: 90 } : { state, subscription_id: null }]);
  expect(await holds()).toEqual(["committed", "committed"]);
  // A financial signal worth today's item does not assign that refund to either equal SKU.
  expect(await refund("partially_refunded", 100)).toMatchObject({ paymentResult: { status: "partially_refunded", replayed: false } });
  expect(await agreement()).toEqual(original);
  expect(await holds()).toEqual(["committed", "committed"]);
  expect(await refund("refunded", 190)).toMatchObject({ paymentResult: { status: "refunded", replayed: false } });
  expect(await refund("refunded", 190)).toMatchObject({ paymentResult: { status: "refunded", replayed: true } });
  expect(await capture("original")).toMatchObject({ paymentResult: { replayed: true } });
  expect(await capture("late")).toMatchObject({ paymentResult: { kind: "ignored_duplicate_success" } });
  if (state === "provisional") await expect(activateNow()).rejects.toMatchObject({ message: "subscription_activation_order_not_paid" });
  expect((await env.runtime.query("SELECT status FROM public.commerce_orders WHERE id=$1", [orderId])).rows).toEqual([{ status: "refunded" }]);
  expect(await holds()).toEqual(["released", "released"]);
  expect(await agreement()).toEqual(original);
});

it("keeps A + A + B distinct on one paid invoice and its operator readback", async () => {
  const lines = [{ ...once, lineKey: "extra", sku: recurring.sku }, recurring, once];
  const input = purchase(lines);
  const { orderId } = await submit(input);
  const store = createPostgresInvoiceStore(env.runtime, { localDocumentTaxMode: "captured_inclusive_vat" });
  const request = { requestKey: `document:${orderId}`, orderId, providerRef: "captured-demo" };
  await expect(store.requestLocalDocument(request)).rejects.toMatchObject({ message: "accounting_document_request_order_not_paid" });
  await settle(orderId, input.key, 290);
  const document = await store.requestLocalDocument(request);
  if (document.kind !== "requested") throw new Error("expected a local invoice");
  expect(await store.requestLocalDocument(request)).toEqual({ ...document, replayed: true });
  expect((await env.runtime.query(`SELECT
    (SELECT count(*)::int FROM public.commerce_settlement_intents WHERE order_id=$1 AND status='settled') AS captures,
    (SELECT count(*)::int FROM public.accounting_documents WHERE order_id=$1) AS documents,
    (SELECT count(*)::int FROM public.accounting_document_requests WHERE document_id=$2) AS requests`,
  [orderId, document.documentId])).rows).toEqual([{ captures: 1, documents: 1, requests: 1 }]);
  const positions = (await env.runtime.query(`SELECT p.position_ordinal, p.description, p.quantity, p.total_gross_minor::int AS gross,
    i.line_amount_minor::int AS paid, o.metadata#>'{orderDraftSnapshot,context,purchaseSelection,lines}'->(i.line_ordinal-1) AS source
    FROM public.accounting_document_positions p JOIN public.accounting_documents d ON d.id=p.document_id
    JOIN public.commerce_orders o ON o.id=d.order_id
    JOIN public.commerce_order_items i ON i.order_id=o.id AND i.line_ordinal=p.position_ordinal
    WHERE p.document_id=$1 ORDER BY p.position_ordinal`, [document.documentId])).rows;
  expect(positions).toEqual(lines.map((line, index) => {
    const paid = line.mode === "subscription" ? 90 : 100;
    return { position_ordinal: index + 1, description: line.sku, quantity: line.quantity, gross: paid, paid, source: line };
  }));
  const read = await readOperatorInvoiceSummary(env.runtime, orderId);
  if (read.kind !== "found") throw new Error("expected the invoice summary");
  expect(invoiceResult.parse(read.summary)).toMatchObject({ orderId, purchaseLines: lines,
    documents: [{ documentRef: document.documentId, role: "original", totalGrossMinor: 290, status: "issue_requested" }] });
});

async function publishedSku(skuCode: string) {
  return transaction(env.owner, async db => {
    const issued = await graph(db, { ...fixture(), skuCode }, null, true, { lifecycle: "active", subscriptionEligible: true });
    await insertGraph(db, issued);
    await db.query("UPDATE public.catalog_skus SET sellable_standalone=true, sellable_in_subscription=true, min_order_qty=1 WHERE id=$1", [issued.skuId]);
    await db.query(`INSERT INTO public.price_entries(price_list_id,variant_id,mode,unit_price_minor,valid_from)
      VALUES($1,$2,'one_time',100,'2026-01-01')`, [priceList, issued.skuId]);
    return { schemaVersion: 2, skuCode, skuId: issued.skuId, skuRevisionId: issued.skuRevisionId,
      publicationHead: issued.head, typeRef: issued.product.type, netContent: issued.facts.netContent,
      optionDigest: Reflect.get(issued.facts, "optionDigest"), definitionDigest: Reflect.get(issued.product, "definitionDigest") };
  });
}

it("retains the full admission and projects the original recurring revision and derived price for B + A + A", async () => {
  await installPublicationActors(env.owner);
  const a = await publishedSku("PUBLISHED-A"), b = await publishedSku("PUBLISHED-B");
  const id = randomUUID(), from = "2026-01-01T00:00:00.000Z";
  await env.owner.query(`INSERT INTO public.subscription_price_policy_revisions
    (id,price_list_id,region_code,currency,channel,revision_no,discount_bps,rounding_quantum_minor,rounding_rule,effective_from,digest)
    VALUES($1,$2,'ZZ','XXX','D2C',1,1000,1,'FLOOR_TO_QUANTUM',$3,
      public.catalog_price_setup_policy_digest($1,1,$2,'ZZ','XXX','D2C',$3,NULL,1000,1,'FLOOR_TO_QUANTUM'))`, [id, priceList, from]);
  const derived = (await env.runtime.query("SELECT * FROM public.catalog_admission_derived_subscription_prices($1,'XXX',$2,1,now())",
    [priceList, a.skuId])).rows[0];
  expect(derived.unit_price_minor).toBe(90);
  const input = purchase([{ ...once, sku: b.skuCode }, { ...once, sku: a.skuCode, lineKey: "extra" }, { ...recurring, sku: a.skuCode }]);
  const catalogFacts = { version: "catalog_facts_v2", skuId: a.skuId, basePriceEntryId: derived.base_price_entry_id, baseUnitAmountMinor: 100,
    policyRevisionId: id, policyDigest: "mismatch", resolvedUnitAmountMinor: 90, resolvedLineAmountMinor: 90, currency: "XXX", mode: "subscription" };
  Object.assign(input.draft.lines[2]!, { catalogFacts });
  await expect(submit(input)).rejects.toMatchObject({ message: "commerce_order_draft_catalog_price_changed" });
  catalogFacts.policyDigest = derived.policy_digest;
  const { orderId } = await submit(input);
  const acceptance = { schemaVersion: 2, lines: [a, b] };
  await env.owner.query("SELECT public.catalog_attach_order_acceptance($1,$2,$3,$4)", [orderId, acceptance, input.key, { [a.skuCode]: 2, [b.skuCode]: 1 }]);
  const { at, fingerprint } = await settle(orderId, input.key, 290);
  const facts = renewalFacts(at, [{ lineOrdinal: 3, sku: a.skuCode, quantity: 1, unitAmountMinor: 90 }]);
  const subscriptionId = await activate(orderId, input.key, fingerprint, facts);
  await env.runtime.query("SELECT public.subscription_complete_renewal_attachment($1)", [orderId]);
  expect((await env.owner.query("SELECT catalog_acceptance FROM public.commerce_orders WHERE id=$1", [orderId])).rows[0].catalog_acceptance)
    .toEqual(acceptance);
  expect((await env.owner.query("SELECT catalog_acceptance FROM public.subscription_renewal_terms WHERE subscription_id=$1",
    [subscriptionId])).rows[0].catalog_acceptance).toEqual({ schemaVersion: 2, lines: [a] });
  expect((await env.owner.query(`SELECT variant_id,quantity,unit_price_minor::int,catalog_sku_revision_id
    FROM public.subscription_lines WHERE subscription_id=$1`, [subscriptionId])).rows).toEqual([
    { variant_id: a.skuId, quantity: 1, unit_price_minor: 90, catalog_sku_revision_id: a.skuRevisionId },
  ]);

  const obligations = async (sku: string) => (await env.owner.query(
    "SELECT public.catalog_bound_obligations_v2($1) AS census", [sku])).rows[0].census;
  const aCensus = await obligations(a.skuId), bCensus = await obligations(b.skuId);
  expect(aCensus).toMatchObject({ outcome: "complete", obligations: expect.arrayContaining([
    expect.objectContaining({ family: "template", subscriptionId }), expect.objectContaining({ family: "outstanding_order", sourceId: orderId }),
  ]) });
  expect(bCensus).toMatchObject({ outcome: "complete", obligations: [{ family: "outstanding_order", sourceId: orderId }] });
  await transaction(env.owner, async db => {
    await db.query(`UPDATE public.subscription_renewal_attachments SET purchase_facts=jsonb_set(purchase_facts,
      '{lines,0,lineOrdinal}','2'::jsonb) WHERE order_id=$1`, [orderId]);
    expect((await db.query("SELECT public.catalog_bound_obligations_v2($1) AS census", [a.skuId])).rows[0].census)
      .toMatchObject({ outcome: "unknown" });
    await db.query(`UPDATE public.subscription_renewal_attachments SET purchase_facts=jsonb_set(purchase_facts,
      '{lines,0,lineOrdinal}','3'::jsonb) WHERE order_id=$1`, [orderId]);
  });
});

it("reassembles an allocated homogeneous promotion by source, requiring both recurring items", async () => {
  const input = purchase([{ ...recurring, quantity: 2 }, { ...recurring, quantity: 2, sku: "CHECK-C", lineKey: "other" }]);
  const promotionId = randomUUID();
  await env.owner.query("INSERT INTO public.commerce_promotion_definitions(promotion_id,definition,active) VALUES($1,$2,true)",
    [promotionId, { id: promotionId, status: "active", trigger_type: "automatic", discount_type: "fixed_amount", discount_value: 1,
      applies_to_kind: "order_total", applies_to_payload: {}, stacking_rule: "exclusive", eligibility: {}, region_availability: ["ZZ"] }]);
  input.draft.discounts.push({ promotionId, appliesTo: "order_total", amountOffMinor: 1, reasonCode: "promotion_fixed_amount" });
  for (const totals of [input.draft.totals, input.snapshot.quote]) {
    totals.discountTotalGross = money(1);
    totals.totalGross = totals.netTotal = money(359);
  }
  const { orderId } = await submit(input);
  const items = (await env.runtime.query(`SELECT source_line_ordinal AS ordinal,quantity,unit_amount_minor::int AS price
    FROM public.commerce_order_items WHERE order_id=$1 ORDER BY line_ordinal`, [orderId])).rows;
  expect(items).toEqual([{ ordinal: 1, quantity: 1, price: 89 }, { ordinal: 1, quantity: 1, price: 90 }, { ordinal: 2, quantity: 2, price: 90 }]);
  const { at, fingerprint } = await settle(orderId, input.key, 359);
  const facts = renewalFacts(at, input.draft.lines.map(({ sku, quantity }, index) => ({ sku, quantity, unitAmountMinor: 90, lineOrdinal: index + 1 })));
  await expect(registerRenewal(env.runtime, registrationParents[0], orderId, { ...facts, lines: facts.lines.slice(0, 1) }))
    .rejects.toMatchObject({ message: "subscription_renewal_purchase_selection_mismatch" });
  const retained = { ...facts, renewalTerms: { version: "native.renewal-terms.v1", linePricing: input.draft.lines.map(quoteLine =>
    ({ sku: quoteLine.sku, quantity: quoteLine.quantity, unitAmountMinor: 90, quoteLine, isAddon: false })) } };
  const subscriptionId = await activate(orderId, input.key, fingerprint, retained);
  await env.runtime.query("SELECT public.subscription_complete_renewal_attachment($1)", [orderId]);
  expect((await env.runtime.query(`SELECT line_ordinal AS ordinal,sku,quantity,unit_amount_minor::int AS price
    FROM public.subscription_renewal_term_lines WHERE subscription_id=$1 ORDER BY line_ordinal`, [subscriptionId])).rows)
    .toEqual([{ ordinal: 1, sku: "CHECK-A", quantity: 2, price: 90 }, { ordinal: 2, sku: "CHECK-C", quantity: 2, price: 90 }]);
});

it.each([false, true])("replays one sealed USD purchase and retains only its net agreement (repeated SKU %s)", async repeatedSku => {
  const { clientId, total, snapshot, submit, selection, key, list, taxPostingSnapshot } = await usMixedQuote(env, { repeatedSku });
  expect(total).toBe(6436);
  if (!repeatedSku) {
    const db = await env.owner.connect();
    try {
      await db.query("BEGIN");
      await db.query("ALTER FUNCTION public.commerce_checkout_us_mixed_v1(jsonb,uuid) RENAME TO absent_for_upgrade_test");
      await db.query("SET LOCAL ROLE service_role");
      await expect(createPostgresNativeCheckoutPersistence(db).createExclusiveOrderDraft({ idempotencyKey: key, quoteSnapshot: snapshot }))
        .rejects.toMatchObject({ details: { reason: "exclusive_purchase_selection_unavailable" } });
    } finally { await db.query("ROLLBACK"); db.release(); }
  }
  if (!repeatedSku) for (const change of [{ paymentChannel: "sandbox" }, { termsDisclosure: null },
    { taxPostingSnapshot: { ...taxPostingSnapshot, lines: [...taxPostingSnapshot.lines].reverse() } },
    { purchaseSelection: { ...selection, lines: selection.lines.map(line => ({ ...line, lineKey: randomUUID() })) } },
    { shippingTerms: { version: "shipping-threshold.v1", currency: "USD", flatMinor: 501, freeThresholdMinor: 6000 } }]) {
    const altered = structuredClone(snapshot);
    Object.assign(altered.quote.context, change);
    await expect(submit(altered)).rejects.toThrow();
  }
  expect((await env.runtime.query("SELECT * FROM public.commerce_order_draft_receipts WHERE idempotency_key=$1", [key])).rows).toEqual([]);
  const results = await Promise.all([submit(), submit()]);
  const { orderId } = results[0]!;
  expect(results.map(r => r.replayed).sort()).toEqual([false, true]);
  expect(results[1]!.orderId).toBe(orderId);
  const changed = structuredClone(snapshot);
  changed.quote.context.paymentChannel = "sandbox";
  await expect(submit(changed)).rejects.toMatchObject({ name: "CommerceOrderDraftConflictError" });
  await reservePhysicalItems(orderId, selection.lines);
  await env.owner.query("UPDATE public.price_entries SET unit_price_minor=unit_price_minor+20 WHERE price_list_id=$1", [list]);
  expect(await submit()).toEqual({ orderId, replayed: true });
  const at = new Date().toISOString();
  await env.runtime.query("SELECT public.subscription_declare_provisional_activation($1,$2,28,$3)", [`declare:${key}`, orderId, at]);
  const { paymentMethodRef } = await call(env.runtime, "payment_method_ref_upsert", [
    randomUUID(), clientId, null, "card_gateway", "card", null, randomUUID(), null, "active", true, null, {}, {},
  ]);
  const facts = { ...renewalFacts(at, [{ lineOrdinal: 1, sku: selection.lines[0]!.sku, quantity: 1, unitAmountMinor: 5000 }]),
    currency: "USD", settlementChannelKey: "card_gateway", shippingAmountMinor: 500, authorizationRef: key,
    methodEvidenceRef: paymentMethodRef.id, methodRef: paymentMethodRef.providerMethodRef,
    renewalTerms: { version: "native.renewal-terms.v1", pricingMode: "net_fixed", shippingTerms: snapshot.quote.context.shippingTerms } };
  const register = (change: object) => registerRenewal(env.runtime, registrationParents[1], orderId, { ...facts, ...change });
  for (const change of [{ settlementChannelKey: "sandbox" }, { shippingAmountMinor: 0 },
    { renewalTerms: { ...facts.renewalTerms, pricingMode: "gross_fixed" } },
    { lines: [{ ...facts.lines[0], lineOrdinal: 2 }] }]) {
    await expect(register(change)).rejects.toMatchObject({ message: "subscription_renewal_purchase_selection_mismatch" });
  }
  expect(await register({})).toMatchObject({ orderId, replayed: false });
  expect(await register({})).toMatchObject({ orderId, replayed: true });
});
