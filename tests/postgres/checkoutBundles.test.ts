import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { resolveCheckoutBundles } from "@openlup/platform/catalog";
import { createPostgresDestinationPort } from "@openlup/platform/commerce/server/destinations";
import { createPostgresStockAvailability, createPostgresPurchaseReservationPort, createPostgresRenewalReservationPort } from "@openlup/platform/inventory";
import { createPostgresSandboxPaymentSimulator } from "@openlup/platform/payments";
import {
  activateNativePurchaseWithRenewal, createPostgresRenewalSettlementPort, createPostgresRenewalStore,
  createPostgresSandboxRenewalRail, createSandboxRenewalPolicy, runOneAutomaticSubscriptionRenewal,
} from "@openlup/platform/subscriptions";
import { readAccountRenewal } from "../../examples/neutral-store/host/account-renewal.ts";
import { captureSandboxPurchase } from "../helpers/captureSandboxPurchase.js";
import { postgresSetupTimeoutMs, postgresTeardownTimeoutMs } from "../helpers/postgresContainer.js";
import { codec, lifecycleInstallation, truth, type LifecycleInstallation } from "./subscriptionLifecycleClosureFixture.js";
import { transaction } from "./catalogPublicationFixture.js";
import { bundleFixture } from "./checkoutBundleFixture.js";

let env: LifecycleInstallation;
beforeAll(async () => { env = await lifecycleInstallation("qualified-v2"); }, postgresSetupTimeoutMs);
afterAll(() => env?.close(), postgresTeardownTimeoutMs);
const bundle = (code: string, quantity = 1, lineKey = "pair") => ({ lineKey, quantity, mode: "one_time" as const, bundle: { code } });

it("resolves effective offers as the runtime and admits only one basket against the final pair", async () => {
  const f = await bundleFixture(env, "XTS");
  const sku = await f.component(3900, 2);
  const code = await f.offer({ [sku]: 2 }, 7799);
  const id = (await env.owner.query("SELECT id FROM public.catalog_skus WHERE sku=$1", [sku])).rows[0].id;
  await env.owner.query("UPDATE public.catalog_skus SET net_weight_g=250 WHERE id=$1", [id]);
  await env.owner.query(`INSERT INTO public.catalog_sku_identifiers(catalog_sku_id,issuer,identifier_kind,normalized_value,pack_kind,quantity,is_primary)
    VALUES($1,'synthetic','gtin','0000042000211','unit',1,true)`, [id]);
  const revision = (await env.owner.query(`INSERT INTO public.catalog_product_document_revisions
    (product_id,revision_no,schema_id,document_ref,document_payload,source_ref,provenance,digest)
    VALUES($1,1,'synthetic.v1','synthetic:document','{}','synthetic:source','{}',$2) RETURNING id`, [id, "a".repeat(64)])).rows[0].id;
  await env.owner.query("UPDATE public.catalog_products SET primary_sku_id=$1,current_document_revision_id=$2 WHERE id=$1", [id, revision]);
  const atTime = (await env.owner.query("SELECT clock_timestamp()+interval '1 second' AS at")).rows[0].at.toISOString();
  const resolve = () => resolveCheckoutBundles(env.runtime, { currency: "XTS", regionCode: "ZZ",
    lines: [bundle(code)], atTime, readStock: createPostgresStockAvailability(env.runtime, { sourceKey: f.stockSourceKey, now: () => atTime }).readInstalled });
  const result = await resolve();
  const input = await f.purchase([bundle(code)]);
  expect(result.bundleAllocations).toEqual(input.draft.context.bundleAllocations);
  expect(result.bundlePricing.map(p => p.unitGrossMinor)).toEqual([3900, 3899]);
  async function reservation() {
    const { orderId } = await input.submit(randomUUID());
    const items = (await env.runtime.query<{ orderItemId: string; skuId: string; quantity: number }>(`SELECT id AS "orderItemId",
      sku_id AS "skuId",quantity FROM public.commerce_order_items WHERE order_id=$1 ORDER BY line_ordinal`, [orderId])).rows;
    return { orderId, idempotencyKey: randomUUID(), items, stockSourceKey: f.stockSourceKey, paymentStatus: "created" as const,
      now: atTime, expiresAt: new Date(Date.parse(atTime) + 60_000).toISOString() };
  }
  const first = await reservation(), second = await reservation();
  const port = createPostgresPurchaseReservationPort(env.runtime);
  await transaction(env.runtime, async session => {
    const held = await createPostgresPurchaseReservationPort(session).reserveOrderItems(first);
    expect(held.reservations).toHaveLength(2);
    await expect(port.reserveOrderItems(second)).rejects.toMatchObject({ details: { reason: "inventory_admission_busy" } });
  });
  await expect(port.reserveOrderItems(second)).rejects.toThrow("inventory_external_provider_insufficient_available_stock");
  await expect(resolve()).rejects.toThrow("bundle_stock_unavailable");
  expect(await port.reserveOrderItems(first)).toMatchObject({ replayed: true });
});

it.each([7800, 7600, 7799])("checks each split against %i, retaining historical shares after archival", async price => {
  const f = await bundleFixture(env);
  const sku = await f.component();
  const code = await f.offer({ [sku]: 2 }, price);
  const input = await f.purchase([bundle(code, 2)]);
  const { orderId } = await input.submit();
  const result = await env.runtime.query(`SELECT quantity,unit_amount_minor::int AS unit FROM public.commerce_order_items
    WHERE order_id=$1 ORDER BY line_ordinal`, [orderId]);
  const shares = price === 7799 ? [{ quantity: 1, unit: 3900 }, { quantity: 1, unit: 3899 }] : [{ quantity: 2, unit: price / 2 }];
  expect(result.rows).toEqual([...shares, ...shares]);
  expect((await env.runtime.query("SELECT total_amount_minor::int AS total FROM public.commerce_orders WHERE id=$1", [orderId])).rows)
    .toEqual([{ total: 2 * price }]);
  await env.owner.query("UPDATE public.catalog_bundles SET status='archived' WHERE code=$1", [code]);
  expect(await input.submit()).toMatchObject({ orderId, replayed: true });
  await expect(input.submit(randomUUID())).rejects.toThrow("commerce_order_draft_catalog_price_changed");
});

it("keeps overlapping offers separate from a loose unit, rejecting redistributed and unbound amounts", async () => {
  const f = await bundleFixture(env);
  const a = await f.component(), b = await f.component(2200), c = await f.component(1700);
  const code = await f.offer({ [a]: 2 }, 7799);
  const other = await f.offer({ [a]: 1, [b]: 2, [c]: 1 }, 3333);
  const lines = [bundle(other, 1, "other"), { lineKey: "loose", quantity: 1, mode: "one_time" as const, sku: a }, bundle(code)];
  for (const order of [lines, [...lines].reverse()]) {
    const input = await f.purchase(order);
    const { orderId } = await input.submit();
    expect((await env.runtime.query("SELECT total_amount_minor::int AS total FROM public.commerce_orders WHERE id=$1", [orderId])).rows)
      .toEqual([{ total: 15032 }]);
    const split = input.draft.lines.filter(line => line.sku === a && line.unitPriceGross.amountMinor >= 3899);
    for (const [index, item] of split.slice(-2).entries()) {
      const price = item.unitPriceGross.amountMinor + (index ? -1 : 1);
      item.unitPriceGross.amountMinor = item.lineSubtotalGross.amountMinor = price;
      item.catalogFacts.resolvedUnitAmountMinor = item.catalogFacts.resolvedLineAmountMinor = price;
    }
    await expect(input.submit(randomUUID())).rejects.toThrow("commerce_order_draft_catalog_price_changed");
  }
  const input = await f.purchase(lines);
  input.draft.context.bundleAllocations[0]!.lineKey = "absent";
  await expect(input.submit()).rejects.toThrow("commerce_order_draft_invalid_purchase_selection");
});

it("rejects a stale revision, a withdrawn price and an equal-total component replacement before the first receipt", async () => {
  const f = await bundleFixture(env);
  const a = await f.component(), b = await f.component();
  const code = await f.offer({ [a]: 2 }, 7799);
  const { draft, submit } = await f.purchase([bundle(code)]);
  const evidence = draft.context.bundleAllocations;
  const { revision, priceId, bundleId } = evidence[0]!;
  for (const part of evidence) part.revision = "0";
  await expect(submit()).rejects.toThrow("commerce_order_draft_catalog_price_changed");
  for (const part of evidence) part.revision = revision;
  await env.owner.query("UPDATE public.catalog_bundle_prices SET active=false WHERE id=$1", [priceId]);
  await expect(submit()).rejects.toThrow("commerce_order_draft_catalog_price_changed");
  await env.owner.query("UPDATE public.catalog_bundle_prices SET active=true WHERE id=$1", [priceId]);
  await env.owner.query(`UPDATE public.catalog_bundle_components SET catalog_sku_id=(SELECT id FROM public.catalog_skus WHERE sku=$1)
    WHERE bundle_id=$2`, [b, bundleId]);
  await expect(submit()).rejects.toThrow("commerce_order_draft_catalog_price_changed");
});

it("checks category quantities against the active choice rules even at an unchanged total", async () => {
  const f = await bundleFixture(env);
  const a = await f.component(1000), b = await f.component(1000);
  const groups = [{ quantity: 2, skus: [a] }, { quantity: 4, skus: [b] }];
  const code = await f.offer({ [a]: 6, [b]: 6 }, 6000, "one_time", { groups, editable: false, pricing: "sum" });
  const choose = (qa: number, qb: number) => f.purchase([{ ...bundle(code),
    bundle: { code, choices: [{ sku: a, quantity: qa }, { sku: b, quantity: qb }] } }]);
  for (const [qa, qb] of [[2, 3], [2, 5], [3, 3]]) await expect(choose(qa!, qb!)).rejects.toThrow("bundle_choice_invalid");
  const valid = await choose(2, 4);
  expect(await valid.submit()).toMatchObject({ replayed: false });
  const altered = await choose(2, 4);
  for (const [index, item] of altered.draft.lines.entries()) {
    item.quantity = altered.draft.context.purchaseSelection.lines[index]!.quantity = 3;
    item.lineSubtotalGross.amountMinor = item.catalogFacts.resolvedLineAmountMinor = 3000;
  }
  await expect(altered.submit()).rejects.toThrow("commerce_order_draft_catalog_price_changed");
});

type Fixture = Awaited<ReturnType<typeof bundleFixture>>;
type Purchase = Awaited<ReturnType<Fixture["purchase"]>>;

async function activate(f: Fixture, purchase: Purchase) {
  const { runtime } = env;
  const { orderId } = await purchase.submit();
  const at = new Date().toISOString();
  await createPostgresDestinationPort(runtime).registerOrder({ orderId, idempotencyKey: randomUUID(), now: at,
    address: { recipientName: "Buyer", line1: "Example street", city: "Example", postalCode: "00000", country: "ZZ" } });
  const intent = (await runtime.query("SELECT public.commerce_open_settlement_intent($1,$2,'sandbox',$3,$4,'{}',$5) AS result",
    [randomUUID(), orderId, purchase.draft.totals.totalGross.amountMinor, f.currency, at])).rows[0].result.settlement.id;
  const simulator = createPostgresSandboxPaymentSimulator(runtime, truth);
  expect(await captureSandboxPurchase(simulator, { settlementIntentId: intent, key: purchase.key, at })).toMatchObject({ status: 200 });
  await runtime.query("SELECT public.subscription_declare_provisional_activation($1,$2,28,$3)", [randomUUID(), orderId, at]);
  const settled = (await runtime.query("SELECT external_ref,id FROM public.commerce_settlement_intents WHERE id=$1", [intent])).rows[0];
  const lines = purchase.draft.lines.flatMap((line, index) => purchase.draft.context.purchaseSelection.lines[index]!.mode === "subscription"
    ? [{ lineOrdinal: index + 1, sku: line.sku, quantity: line.quantity, unitAmountMinor: line.unitPriceGross.amountMinor }] : []);
  const shippingTerms = (purchase.draft.context as { shippingTerms?: { version: "shipping-threshold.v1"; currency: string;
    freeThresholdMinor: number; flatMinor: number } }).shippingTerms;
  const facts = { settlementChannelKey: "sandbox", authorizationRef: "sandbox:authorization", unattendedChargeAuthorizedAt: at,
    payerAccountRef: null, methodRef: "sandbox:method", methodEvidenceRef: "sandbox:evidence", stockSourceKey: f.stockSourceKey,
    templateId: "checkout-template", cadenceDays: 28, currency: f.currency, lines, shippingAmountMinor: 0, acquisitionRef: null,
    renewalTerms: { version: "native.renewal-terms.v1" as const, pricingMode: "gross_fixed" as const, ...(shippingTerms && { shippingTerms }) } };
  const input = { orderId, capturedReference: settled.external_ref ?? settled.id, idempotencyKey: randomUUID(), facts };
  const activated = await activateNativePurchaseWithRenewal(runtime, input);
  expect(activated.renewalAttachment).toBe("complete");
  expect(await activateNativePurchaseWithRenewal(runtime, input)).toEqual({ ...activated, activation: { ...activated.activation, replayed: true } });
  return { orderId, subscriptionId: String(activated.activation.subscriptionId) };
}

async function renewTwice(subscriptionId: string, expected: number, sku: string, copies: number) {
  const { runtime } = env;
  const withTransaction = <T>(work: Parameters<typeof transaction<T>>[1]) => transaction(runtime, work);
  const store = createPostgresRenewalStore(runtime, codec, withTransaction);
  for (let index = 0; index < 2; index++) {
    const next = (await runtime.query("SELECT next_cycle_at FROM public.subscriptions WHERE id=$1", [subscriptionId])).rows[0].next_cycle_at;
    const at = new Date(new Date(next).getTime() + 60_000).toISOString();
    const due = (await store.listDue(100, at)).find(row => row.subscriptionId === subscriptionId)!;
    const snapshot = await store.buildCycleSnapshots(due);
    expect(snapshot.pricingSnapshot.totalAmountMinor).toBe(expected);
    expect(snapshot.orderSnapshot.lines.map(line => line.sku)).toEqual(Array(copies * 2).fill(sku));
    expect(snapshot.pricingSnapshot.linePricing!.map(p => (p.quoteLine.bundleAllocation as { bundleIndex: number }).bundleIndex))
      .toEqual(Array.from({ length: copies }, (_, i) => [i + 1, i + 1]).flat());
    const rail = createPostgresSandboxRenewalRail(runtime, { scenario: "succeeded", now: () => at });
    const run = () => runOneAutomaticSubscriptionRenewal({ store, settlement: createPostgresRenewalSettlementPort(runtime, codec, withTransaction),
      inventory: createPostgresRenewalReservationPort(runtime), paymentRails: { resolve: () => rail },
      policy: createSandboxRenewalPolicy("sandbox:method"), workerId: "bundle-renewal",
      failureHandoff: { async handoffFailure() { throw new Error("unexpected_bundle_renewal_failure"); } } }, due, at);
    const result = await run();
    expect(result).toMatchObject({ status: "succeeded" });
    expect(await run()).toMatchObject({ status: "terminal_replay", operationId: result.operationId });
    const held = await runtime.query(`SELECT sku,quantity FROM public.fulfillment_inventory_reservation_lines l
      JOIN public.fulfillment_inventory_reservations r ON r.id=l.reservation_id WHERE r.renewal_operation_id=$1`, [result.operationId]);
    expect(held.rows).toEqual([{ sku, quantity: copies * 2 }]);
    const paid = await runtime.query(`SELECT o.status,o.total_amount_minor::int AS total,
      array_agg(i.unit_amount_minor::int ORDER BY i.line_ordinal) AS prices
      FROM public.commerce_orders o JOIN public.commerce_order_items i ON i.order_id=o.id
      WHERE o.renewal_operation_id=$1 GROUP BY o.id`, [result.operationId]);
    expect(paid.rows).toEqual([{ status: "paid", total: expected, prices: Array.from({ length: copies }, () => [3900, 3899]).flat() }]);
  }
}

async function installServicingMinimum(units: number) {
  await env.owner.query(`INSERT INTO public.commerce_settings(key,value_text) VALUES('subscription_minimum_base_units',$1)
    ON CONFLICT(key) DO UPDATE SET value_text=excluded.value_text`, [String(units)]);
}

it("edits a recurring choice before freeze and renews two split sets twice without the one-time extra", async () => {
  const f = await bundleFixture(env);
  const a = await f.component(), b = await f.component();
  const code = await f.offer({ [a]: 2, [b]: 2 }, 7799, "subscription",
    { groups: [{ quantity: 2, skus: [a, b] }], editable: true, pricing: "fixed" });
  const choose = (sku: string) => ({ lineKey: "pair", mode: "subscription" as const, quantity: 2,
    bundle: { code, choices: [{ sku, quantity: 2 }] } });
  const purchase = await f.purchase([{ lineKey: "once", mode: "one_time", sku: a, quantity: 1 }, choose(a)]);
  const { orderId, subscriptionId } = await activate(f, purchase);
  const { draft } = await f.purchase([choose(b)]);
  const key = randomUUID();
  const edit = async (version: number, idempotencyKey: string = key, actor: string = f.clientId) =>
    (await env.runtime.query("SELECT public.subscription_edit_bundle_template($1,$2,$3,$4,$5) AS result",
      [subscriptionId, actor, version, draft, idempotencyKey])).rows[0].result;
  await expect(edit(1, key, randomUUID())).rejects.toThrow("subscription_edit_bundle_not_allowed");
  await installServicingMinimum(2_147_483_648);
  await expect(edit(1)).rejects.toThrow("subscription_reprice_minimum_base_units_unavailable");
  await installServicingMinimum(6);
  Object.assign(draft.context, { bundleEditMinimumBaseUnits: 6 });
  await expect(edit(1)).rejects.toThrow("subscription_edit_below_minimum_order_units");
  await installServicingMinimum(4);
  await expect(edit(1)).rejects.toThrow("subscription_reprice_terms_not_admitted");
  Object.assign(draft.context, { bundleEditMinimumBaseUnits: 4 });
  await env.owner.query("UPDATE public.fulfillment_stock_current SET for_sale_quantity=3 WHERE sku=$1", [b]);
  await expect(edit(1)).rejects.toThrow("subscription_edit_inventory_unavailable");
  await env.owner.query("UPDATE public.fulfillment_stock_current SET for_sale_quantity=20 WHERE sku=$1", [b]);
  expect(await edit(1)).toEqual({ replay: false, templateVersion: 2 });
  await expect(edit(1, randomUUID())).rejects.toThrow("subscription_edit_stale_template");
  await expect(edit(2)).rejects.toThrow("subscription_edit_idempotency_conflict");
  const original = (await env.owner.query("SELECT metadata FROM public.commerce_orders WHERE id=$1", [orderId])).rows[0].metadata;
  expect(original.orderDraftSnapshot).toEqual(purchase.draft);
  const next = (await env.owner.query("SELECT next_cycle_at FROM public.subscriptions WHERE id=$1", [subscriptionId])).rows[0].next_cycle_at;
  await env.owner.query("UPDATE public.subscriptions SET next_cycle_at=now()+interval '1 hour' WHERE id=$1", [subscriptionId]);
  await expect(edit(2, randomUUID())).rejects.toThrow("subscription_edit_window_closed");
  await installServicingMinimum(6);
  expect(await edit(1)).toEqual({ replay: true, templateVersion: 2 });
  await env.owner.query("UPDATE public.subscriptions SET next_cycle_at=$2 WHERE id=$1", [subscriptionId, next]);
  await env.owner.query("UPDATE public.catalog_bundles SET status='archived' WHERE code=$1", [code]);
  await renewTwice(subscriptionId, 15598, b, 2);
});

it("keeps a fixed sibling unchanged and recalculates shipping after a sum-priced swap", async () => {
  const f = await bundleFixture(env);
  const a = await f.component(1250), b = await f.component(850);
  const groups = [{ quantity: 2, skus: [a, b] }];
  const code = await f.offer({ [a]: 2, [b]: 2 }, 1700, "subscription", { groups, editable: true, pricing: "sum" });
  const locked = await f.offer({ [a]: 2, [b]: 2 }, 1699, "subscription", { groups, editable: false, pricing: "fixed" });
  const choose = (sku: string, lineKey = "config") => ({ lineKey, quantity: 1, mode: "subscription" as const,
    bundle: { code: lineKey === "config" ? code : locked, choices: [{ sku, quantity: 2 }] } });
  const first = await f.purchase([choose(a), choose(a, "fixed")]);
  const shippingTerms = { version: "shipping-threshold.v1", currency: f.currency, freeThresholdMinor: 4000, flatMinor: 350 };
  Object.assign(first.draft.context, { shippingTerms });
  const { subscriptionId } = await activate(f, first);
  const key = randomUUID();
  await installServicingMinimum(4);
  const replace = async (second: string) => {
    const { draft } = await f.purchase([choose(second, "fixed"), choose(b)]);
    Object.assign(draft.context, { bundleEditMinimumBaseUnits: 4, bundleEditRequest: { second, review: "accepted" } });
    return (await env.runtime.query("SELECT public.subscription_edit_bundle_template($1,$2,1,$3,$4) AS result",
      [subscriptionId, f.clientId, draft, key])).rows[0].result;
  };
  await expect(replace(b)).rejects.toThrow("subscription_edit_bundle_not_allowed");
  expect(await replace(a)).toEqual({ replay: false, templateVersion: 2 });
  expect(await replace(a)).toEqual({ replay: true, templateVersion: 2 });
  const store = createPostgresRenewalStore(env.runtime, codec, work => transaction(env.runtime, work));
  const due = (await store.listDue(100, new Date(Date.now() + 40 * 86_400_000).toISOString()))
    .find(row => row.subscriptionId === subscriptionId)!;
  const principalId = randomUUID();
  await env.owner.query("UPDATE public.clients SET principal_id=$2 WHERE id=$1", [f.clientId, principalId]);
  const account = await readAccountRenewal(env.runtime, { principalId, clientId: f.clientId });
  expect(account.subscriptions[0]?.nextCharge).toMatchObject({ amountMinor: 3749, currency: f.currency });
  const frozen = await store.buildCycleSnapshots(due);
  expect(frozen.pricingSnapshot).toMatchObject({ productSubtotalAmountMinor: 3399, shippingAmountMinor: 350, totalAmountMinor: 3749 });
  expect(frozen.orderSnapshot.lines.map(row => [row.sku, row.quantity, row.unitAmountMinor])).toEqual([
    [a, 1, 850], [a, 1, 849], [b, 2, 850],
  ]);
  const now = new Date(due.scheduledInstant + 60_000).toISOString();
  const wire = codec.encode(frozen);
  for (const invalid of [
    { ...wire, lines: [{ lineOrdinal: 1, sku: a, quantity: 2, unitAmountMinor: 1250 }] },
    { ...wire, currency: "USD", pricingSnapshot: { ...frozen.pricingSnapshot, currency: "USD" } },
    { ...wire, totalAmountMinor: 3399, orderSnapshot: { ...frozen.orderSnapshot, shippingQuoteRef: null },
      pricingSnapshot: { ...frozen.pricingSnapshot, shippingTerms: undefined, shippingAmountMinor: 0, totalAmountMinor: 3399 } },
  ]) {
    await expect(env.runtime.query("SELECT public.subscription_claim_due_renewal($1,$2,$3,'old-worker',300,$4)",
      [codec.identity(frozen), codec.fingerprint(frozen), invalid, now])).rejects.toThrow("subscription_renewal_snapshot_stale");
  }
  expect(await store.claimDue({ snapshot: frozen, workerId: "freeze-test", now })).toMatchObject({ acquired: true });
  const changed = await f.purchase([choose(a), choose(a, "fixed")]);
  await expect(env.runtime.query("SELECT public.subscription_edit_bundle_template($1,$2,2,$3,$4)",
    [subscriptionId, f.clientId, changed.draft, randomUUID()])).rejects.toThrow("subscription_edit_window_closed");
});
