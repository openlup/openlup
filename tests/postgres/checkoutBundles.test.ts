import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { createPostgresFulfillmentOperatorPort } from "@openlup/platform/fulfillment/native";
import { PgGatewayClient } from "@openlup/platform/data";
import { createBundleAdminWriteStore, resolveCheckoutBundles } from "@openlup/platform/catalog";
import { createPostgresDestinationPort } from "@openlup/platform/commerce/server/destinations";
import { createPostgresStockAvailability, createPostgresPurchaseReservationPort, createPostgresRenewalReservationPort } from "@openlup/platform/inventory";
import { createPostgresSandboxPaymentSimulator, refundSimulatedOrder } from "@openlup/platform/payments";
import {
  activateNativePurchaseWithRenewal, createPostgresRenewalSettlementPort, createPostgresRenewalStore,
  createPostgresSandboxRenewalRail, createSandboxRenewalPolicy, runOneAutomaticSubscriptionRenewal,
} from "@openlup/platform/subscriptions";
import { installedAcquisitionPredecessors } from "../../examples/neutral-store/host/acquisition-predecessors.ts";
import { createNativeQuoteService } from "../../examples/neutral-store/host/quote-composition.ts";
import { reviewedBox } from "../../examples/neutral-store/host/box-command.ts";
import { resolveBundleCards } from "../../examples/neutral-store/host/bundle-cards.ts";
import { configurations } from "../../examples/neutral-store/owned/store.config.ts";
import type { BundleCommand } from "../../examples/neutral-store/shared/operator-catalogue-operation-schemas.ts";
import { selectableBoxProfile } from "../../examples/neutral-store/templates/selectable-box.ts";
import { readAccountRenewal } from "../../examples/neutral-store/host/account-renewal.ts";
import { captureSandboxPurchase } from "../helpers/captureSandboxPurchase.js";
import { postgresSetupTimeoutMs, postgresTeardownTimeoutMs } from "../helpers/postgresContainer.js";
import { codec, lifecycleInstallation, truth, type LifecycleInstallation } from "./subscriptionLifecycleClosureFixture.js";
import { fixture, graph, insertGraph, installPublicationActors, transaction } from "./catalogPublicationFixture.js";
import { approvedReturn } from "./checkoutOrderRefunds.js";
import { bundleFixture } from "./checkoutBundleFixture.js";

let env: LifecycleInstallation;
beforeAll(async () => { env = await lifecycleInstallation("qualified-v2"); }, postgresSetupTimeoutMs);
afterAll(() => env?.close(), postgresTeardownTimeoutMs);
const bundle = (code: string, quantity = 1, lineKey = "pair") => ({ lineKey, quantity, mode: "one_time" as const, bundle: { code } });

async function readyComponent(sku: string, gtin: string) {
  const id = (await env.owner.query("SELECT id FROM public.catalog_skus WHERE sku=$1", [sku])).rows[0].id;
  await env.owner.query("UPDATE public.catalog_skus SET net_weight_g=250 WHERE id=$1", [id]);
  await env.owner.query(`INSERT INTO public.catalog_sku_identifiers(catalog_sku_id,issuer,identifier_kind,normalized_value,pack_kind,quantity,is_primary)
    VALUES($1,'synthetic','gtin',$2,'unit',1,true)`, [id, gtin]);
  const revision = (await env.owner.query(`INSERT INTO public.catalog_product_document_revisions
    (product_id,revision_no,schema_id,document_ref,document_payload,source_ref,provenance,digest)
    VALUES($1,1,'synthetic.v1','synthetic:document','{}','synthetic:source','{}',$2) RETURNING id`, [id, "a".repeat(64)])).rows[0].id;
  await env.owner.query("UPDATE public.catalog_products SET primary_sku_id=$1,current_document_revision_id=$2 WHERE id=$1", [id, revision]);
  return id;
}

it("binds reviewed attempts and withdraws a conflicting choice box before activating its correction", async () => {
  const { owner, runtime } = env;
  const f = await bundleFixture(env, "XBU");
  const config = selectableBoxProfile(configurations.supplements!);
  config.market.currency = f.currency;
  const card = config.offer.bundleOffers![0]!;
  const sku = await f.component(), id = await readyComponent(sku, "0000000000017");
  const plan = config.subscriptionOffers.classic;
  plan.bySku = { [sku]: plan.bySku[config.offer.products[0]!.sku]! };
  config.offer.products = [{ ...config.offer.products[0]!, sku }];
  await owner.query("UPDATE public.fulfillment_stock_current SET source_key=$1 WHERE sku=$2", [`starter-demo:${config.id}`, sku]);
  await owner.query("UPDATE public.price_lists SET amount_basis='tax_inclusive' WHERE currency=$1", [f.currency]);
  const entry = async (mode: string, kind = "gross") => owner.query(`INSERT INTO public.price_entries
    (price_list_id,variant_id,mode,unit_price_minor,amount_kind,valid_from)
    SELECT id,$2,$3,3900,$4,now()-interval '1 minute' FROM public.price_lists WHERE currency=$1`, [f.currency, id, mode, kind]);
  await entry("one_time");
  await entry("subscription");
  const actor = { operatorRef: randomUUID(), customerRef: null, sessionToken: randomUUID() };
  const run = (input: BundleCommand, commandKey: string = randomUUID()) => transaction(runtime, db =>
    reviewedBox(new PgGatewayClient(db), { config, actor, commandKey }, input, card));
  async function review(input: BundleCommand) {
    const preview = await run({ ...input, mode: "dry_run" });
    if (!preview.ok || !("review" in preview.value)) throw new Error(JSON.stringify(preview));
    return { ...input, mode: "commit" as const, confirmed: true as const, review: preview.value.review };
  }
  async function apply(input: BundleCommand) {
    expect(await run(await review(input))).toMatchObject({ ok: true, value: { idempotent: false } });
  }
  const databaseTime = async () => (await runtime.query<{ instant: string }>(
    "SELECT clock_timestamp()::text AS instant")).rows[0]!.instant;
  const visible = async (atTime?: string) => (await resolveBundleCards(runtime, config, atTime ?? await databaseTime())).offer.bundleOffers;
  const bundleCode = "SIX-V1", newCode = "SIX-V2";
  await apply({ action: "create", bundleCode, title: "Choose six" });
  await apply({ action: "set_choice", bundleCode, quantity: 6, options: [{ sku, quantity: 6 }] });
  const price = { action: "set_target_price", bundleCode, amountMinor: 7799 } as const;
  const key = randomUUID(), first = await review(price);
  expect(await run(first, key)).toMatchObject({ ok: true, value: { idempotent: false } });
  expect(await run(first, key)).toMatchObject({ ok: true, replayed: true });
  // Keep the old, identical target in place. Merely finding 7799 on the reviewed list cannot prove this write.
  const again = await review(price), other = randomUUID(), attempt = randomUUID();
  await owner.query(`INSERT INTO public.price_lists(id,name,region_code,currency,status,created_at)
    VALUES($1,'Other region','YY',$2,'draft',clock_timestamp())`, [other, f.currency]);
  await owner.query(`INSERT INTO public.price_entries(price_list_id,variant_id,unit_price_minor)
    VALUES($1,$2,3900)`, [other, id]);
  await expect(transaction(runtime, db => reviewedBox(new PgGatewayClient({
    async query(sql, values) {
      if (sql.includes("admin_set_bundle_target_price"))
        await owner.query("UPDATE public.price_lists SET status='active' WHERE id=$1", [other]);
      return db.query(sql, values);
    },
  }), { config, actor, commandKey: attempt }, again, card))).rejects.toThrow("bundle_not_ready");
  expect((await owner.query("SELECT id FROM public.catalog_bundle_prices WHERE price_list_id=$1", [other])).rows).toEqual([]);
  expect((await owner.query("SELECT 1 FROM public.catalog_bundle_write_events WHERE idempotency_key=$1",
    [`starter-box:${attempt}`])).rows).toEqual([]);
  expect(await run({ ...price, mode: "dry_run" })).toEqual({ ok: false, code: "bundle_price_list_required" });
  expect(await run(again, attempt)).toEqual({ ok: false, code: "bundle_review_stale" });
  await owner.query(`UPDATE public.price_lists SET created_at=(SELECT created_at FROM public.price_lists
    WHERE currency=$2 AND region_code='ZZ') WHERE id=$1`, [other, f.currency]);
  expect(await run({ ...price, mode: "dry_run" })).toEqual({ ok: false, code: "bundle_price_list_required" });
  await owner.query("UPDATE public.price_lists SET status='archived' WHERE id=$1", [other]);
  // Legacy writes use the raw HTTP key. Each path must apply and replay its own action in either order.
  const fixed = await f.offer({ [sku]: 2 }, 7799);
  const legacy = createBundleAdminWriteStore(new PgGatewayClient(runtime));
  const deactivate = () => legacy.deactivate(actor.operatorRef, { code: fixed, mode: "commit", idempotencyKey: key });
  expect(await deactivate()).toMatchObject({ idempotent: false });
  expect(await deactivate()).toMatchObject({ idempotent: true });
  const reverse = randomUUID();
  const archive = () => legacy.archive(actor.operatorRef, { code: fixed, mode: "commit", idempotencyKey: reverse });
  expect(await archive()).toMatchObject({ idempotent: false });
  expect((await runtime.query("SELECT status FROM public.catalog_bundles WHERE code=$1", [fixed])).rows).toEqual([{ status: "archived" }]);
  const activate = { action: "activate", bundleCode, mode: "dry_run" } as const;
  const conflict = { ok: false, code: "starter_command_conflict" };
  expect(await run(await review({ ...price, amountMinor: 7899 }), key)).toEqual(conflict);
  const reviewed = await review(activate);
  expect(await run(reviewed, key)).toEqual(conflict);
  expect((await runtime.query(`SELECT after_state->>'targetPriceMinor' AS price FROM public.catalog_bundle_write_events
    WHERE bundle_code=$1 AND action='bundle_target_price_set'`, [bundleCode])).rows).toEqual([{ price: "7799" }]);

  const override = () => runtime.query("SELECT public.admin_set_bundle_target_price($1,$2,'subscription',8999,$3)",
    [actor.operatorRef, bundleCode, f.currency]);
  // The host still sees a valid shared target when the database begins the override.
  const lagging = new Date(await databaseTime());
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    vi.setSystemTime(lagging);
    expect(await run(activate)).toMatchObject({ ok: true });
    await override();
    const effective = await owner.query(`SELECT mode, valid_from <= $2 AS on_host,
      valid_from <= clock_timestamp() AS in_database FROM public.catalog_bundle_prices
      WHERE active AND bundle_id=(SELECT id FROM public.catalog_bundles WHERE code=$1) ORDER BY mode::text`,
    [bundleCode, lagging]);
    expect(effective.rows).toEqual([
      { mode: "any", on_host: true, in_database: true },
      { mode: "subscription", on_host: false, in_database: true },
    ]);
    expect(await run(reviewed)).toEqual({ ok: false, code: "bundle_review_stale" });
    expect(await run(activate)).toEqual({ ok: false, code: "bundle_not_ready" });

    // A fast host must not bring a scheduled override into effect early.
    const future = await owner.query(`UPDATE public.catalog_bundle_prices SET valid_from=clock_timestamp()+interval '5 minutes'
      WHERE mode='subscription' AND active AND bundle_id=(SELECT id FROM public.catalog_bundles WHERE code=$1)
      RETURNING valid_from > clock_timestamp() AS pending, valid_to, valid_from+interval '1 second' AS fast`, [bundleCode]);
    expect(future.rows).toMatchObject([{ pending: true, valid_to: null }]);
    vi.setSystemTime(future.rows[0].fast);
    expect(await run(activate)).toMatchObject({ ok: true });
  } finally {
    vi.useRealTimers();
  }
  await owner.query(`UPDATE public.catalog_bundle_prices SET active=false WHERE mode='subscription'
    AND bundle_id=(SELECT id FROM public.catalog_bundles WHERE code=$1)`, [bundleCode]);
  await apply(activate);
  expect(await visible()).toMatchObject([{ code: bundleCode, permittedPurchaseModes: ["one_time", "subscription"] }]);
  const clone = await review({ action: "clone", bundleCode, newCode });
  expect(await run(clone, reverse)).toMatchObject({ ok: true, value: { idempotent: false } });
  expect(await run(clone, reverse)).toMatchObject({ ok: true, replayed: true });
  expect(await archive()).toMatchObject({ idempotent: true });
  expect((await runtime.query(`SELECT count(*)::int AS events FROM public.catalog_bundle_write_events
    WHERE idempotency_key=ANY($1::text[])`, [[key, reverse, `starter-box:${key}`, `starter-box:${reverse}`]])).rows).toEqual([{ events: 4 }]);
  await apply({ ...price, bundleCode: newCode });
  for (const mode of ["one_time", "subscription"]) {
    await entry(mode, "net");
    expect(await visible()).toMatchObject(mode === "one_time" ? [] : [{ code: bundleCode, permittedPurchaseModes: ["one_time"] }]);
    await apply({ action: "deactivate", bundleCode });
    expect(await run(activate)).toEqual({ ok: false, code: "bundle_not_ready" });
    await owner.query("UPDATE public.price_entries SET active=false WHERE variant_id=$1 AND amount_kind='net'", [id]);
    await apply(activate);
  }
  // Commit an effective override after dispatch has admitted the shared target but before expansion.
  const { projected, atTime } = await transaction(runtime, async db => {
    await db.query("SELECT public.admin_set_bundle_target_price($1,$2,'subscription',8999,$3)",
      [actor.operatorRef, bundleCode, f.currency]);
    const atTime = (await db.query("SELECT clock_timestamp()::text AS instant")).rows[0].instant;
    return { projected: await resolveBundleCards(runtime, config, atTime), atTime };
  });
  expect(projected.offer.bundleOffers).toMatchObject([{ code: bundleCode, permittedPurchaseModes: ["one_time", "subscription"] }]);
  const cart = { schemaVersion: 2, configuration: config.id, subscription: { offerVersion: "classic", cadenceDays: 28 },
    lines: [{ lineKey: "six", mode: "subscription", quantity: 2, bundle: { code: bundleCode, choices: [{ sku, quantity: 6 }] } }] };
  const quotes = createNativeQuoteService(runtime, installedAcquisitionPredecessors());
  await expect(quotes.quote({ cart, acquisitionCapability: "subscription-acquisition.v1" },
    { config: projected, actor, commandKey: randomUUID() }, undefined, atTime)).rejects.toThrow("starter_quote_refresh_required");
  // Native writes start at a PostgreSQL microsecond. The JS clock may still
  // be in the same millisecond, so exercise both sides of that exact boundary.
  const { rows: [window] } = await runtime.query(`SELECT (valid_from-interval '1 microsecond')::text AS prior,
    valid_from::text AS effective FROM public.catalog_bundle_prices WHERE mode='subscription' AND active
    AND bundle_id=(SELECT id FROM public.catalog_bundles WHERE code=$1)`, [bundleCode]);
  expect(await visible(window.prior)).toMatchObject([{ code: bundleCode, permittedPurchaseModes: ["one_time", "subscription"] }]);
  expect(await visible(window.effective)).toEqual([]);
  await owner.query(`INSERT INTO public.catalog_bundle_prices(bundle_id,price_list_id,mode,target_price_minor,valid_from)
    SELECT bundle_id,price_list_id,'any',7999,valid_from-interval '1 minute' FROM public.catalog_bundle_prices
    WHERE mode='any' AND bundle_id=(SELECT id FROM public.catalog_bundles WHERE code=$1)`, [bundleCode]);
  const withdraw = { action: "deactivate", bundleCode } as const;
  const stale = await review(withdraw);
  await owner.query(`UPDATE public.catalog_bundle_prices SET target_price_minor=8000 WHERE target_price_minor=7999
    AND bundle_id=(SELECT id FROM public.catalog_bundles WHERE code=$1)`, [bundleCode]);
  expect(await run(stale)).toEqual({ ok: false, code: "bundle_review_stale" });
  await apply(withdraw);
  await apply({ action: "archive", bundleCode });
  expect(await run(activate)).toEqual({ ok: false, code: "bundle_restore_first" });
  await apply({ ...activate, bundleCode: newCode });
  expect(await run(activate)).toEqual({ ok: false, code: "bundle_restore_first" });
  expect(await run({ ...activate, bundleCode: newCode })).toEqual({ ok: false, code: "bundle_already_active" });
  await apply({ action: "restore", bundleCode });
  expect(await run(activate)).toEqual({ ok: false, code: "bundle_withdraw_first" });
  expect(await visible()).toMatchObject([{ code: newCode, permittedPurchaseModes: ["one_time", "subscription"] }]);
  expect(await run(first, key)).toMatchObject({ ok: true, replayed: true });
});

it("resolves effective offers as the runtime and admits only one basket against the final pair", async () => {
  const f = await bundleFixture(env, "XTS");
  const sku = await f.component(3900, 2);
  const code = await f.offer({ [sku]: 2 }, 7799);
  await readyComponent(sku, "0000042000211");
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
  // An activation preview cannot put a draft back on sale. A committed
  // activation restores visibility but still requires new quote evidence.
  const actor = randomUUID();
  await env.runtime.query("SELECT public.admin_deactivate_bundle($1,$2)", [actor, code]);
  const preview = await env.runtime.query("SELECT public.admin_activate_bundle($1,$2,'dry_run') AS result", [actor, code]);
  expect(preview.rows[0].result.dryRun).toBe(true);
  await expect(resolve()).rejects.toThrow("bundle_unavailable");
  await expect(input.submit(randomUUID())).rejects.toThrow("commerce_order_draft_catalog_price_changed");
  await env.runtime.query("SELECT public.admin_activate_bundle($1,$2)", [actor, code]);
  await expect(resolve()).rejects.toThrow("bundle_stock_unavailable");
  await expect(input.submit(randomUUID())).rejects.toThrow("commerce_order_draft_catalog_price_changed");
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

it("keeps the active renewal date when competing refunds split a rounded bundle", async () => {
  const f = await bundleFixture(env);
  const sku = await f.component();
  const code = await f.offer({ [sku]: 2 }, 7799, "subscription");
  const purchase = await f.purchase([{ lineKey: "pair", mode: "subscription", quantity: 1, bundle: { code } }]);
  const { orderId, subscriptionId } = await activate(f, purchase);
  const schedule = async () => (await env.owner.query(
    "SELECT status, cadence_days, next_cycle_at::text FROM public.subscriptions WHERE id=$1", [subscriptionId])).rows[0];
  const before = await schedule();
  expect(before).toMatchObject({ status: "active", cadence_days: 28, next_cycle_at: expect.any(String) });
  const commands = [3900, 3899].map((amountMinor, index) => ({
    orderId, idempotencyKey: randomUUID(), confirmed: { amountMinor, refundedMinor: 0 },
    target: { kind: "lines" as const, lines: [{ sourceOrdinal: index + 1, quantity: 1 }] },
  }));
  const results = await Promise.allSettled(commands.map(command => refundSimulatedOrder(env.runtime, command)));
  const winner = results.findIndex(result => result.status === "fulfilled");
  expect(winner).toBeGreaterThanOrEqual(0);
  expect(results[1 - winner]).toMatchObject({ status: "rejected", reason: { message: "payment_refund_amount_changed" } });
  const refundedMinor = commands[winner]!.confirmed.amountMinor;
  expect(results[winner]).toMatchObject({ value: { status: "settled", amountMinor: refundedMinor,
    positions: [{ sourceOrdinal: winner + 1, amountMinor: refundedMinor }] } });
  expect(await schedule()).toEqual(before);
  const amountMinor = 7799 - refundedMinor;
  const rest = { orderId, idempotencyKey: randomUUID(), target: { kind: "remaining" }, confirmed: { amountMinor, refundedMinor } } as const;
  const receipt = await refundSimulatedOrder(env.runtime, rest);
  expect(receipt).toMatchObject({ status: "settled", amountMinor, positions: [{ sourceOrdinal: 2 - winner, amountMinor }] });
  expect(await refundSimulatedOrder(env.runtime, rest)).toEqual({ ...receipt, replayed: true });
  expect(await schedule()).toEqual(before);
});

it.each(["full refund", "partial refund", "exchange only"])("separates a received return from exchange delivery (%s)", async scenario => {
  const f = await bundleFixture(env);
  const sku = await f.component();
  const code = await f.offer({ [sku]: 2 }, 7799, "subscription");
  const purchase = await f.purchase([{ lineKey: "pair", mode: "subscription", quantity: 1, bundle: { code } }]);
  const { orderId, subscriptionId } = await activate(f, purchase);
  const { owner, runtime } = env;
  const mode = (await owner.query("SELECT public.subscription_delivery_alignment_get_mode() AS mode")).rows[0].mode;
  const date = async () => (await owner.query("SELECT status,next_cycle_at FROM public.subscriptions WHERE id=$1", [subscriptionId])).rows[0];
  const original = randomUUID(), port = randomUUID();
  const deliver = (parcel: string, at: Date) => owner.query("SELECT public.fulfillment_record_alignment_arrival($1,$2,$3,$4)",
    [parcel, parcel, at, "evidence:" + parcel]);
  try {
    await owner.query("SELECT public.subscription_delivery_alignment_set_mode('auto_align')");
    await owner.query("INSERT INTO public.fulfillment_ports(port_key,provider_type,routable) VALUES($1,'3pl',true)", [port]);
    await owner.query("INSERT INTO public.fulfillment_shipments(id,order_id,port_key,provider_type,create_idempotency_key) VALUES($1,$2,$3,'3pl',$4)",
      [original, orderId, port, randomUUID()]);
    await runtime.query("SELECT public.fulfillment_capture_parcel_contact($1,$2)", [original, {
      schemaVersion: 1, source: "contact", revision: 1, recipientName: "Buyer", contactEmail: "buyer@example.test",
      contactPhone: "+000001", line1: "Example street", line2: null, city: "Example", postalCode: "00000", country: "ZZ",
      deliveryInstructions: null, courierInstructions: null,
      selectedDelivery: { providerKind: "warehouse", carrierKind: "carrier", service: "service", deliveryKind: "courier" },
    }]);
    const promised = (await date()).next_cycle_at;
    const days = (n: number) => new Date(promised.getTime() + n * 86400000);
    await deliver(original, days(1));
    expect(await date()).toEqual({ status: "active", next_cycle_at: days(29) });
    const full = scenario === "full refund";
    const returned = await approvedReturn(env, orderId, f.clientId, full ? null : 1);
    await returned.receive();
    if (scenario !== "exchange only") {
      const command = { orderId, idempotencyKey: randomUUID(), confirmed: { amountMinor: full ? 7799 : 3900, refundedMinor: 0 },
        target: full ? { kind: "remaining" as const } : { kind: "lines" as const, lines: [{ sourceOrdinal: 1, quantity: 1 }] } };
      const receipt = await refundSimulatedOrder(runtime, command);
      expect(receipt).toMatchObject({ status: "settled", amountMinor: command.confirmed.amountMinor });
      expect(await refundSimulatedOrder(runtime, command)).toEqual({ ...receipt, replayed: true });
    }
    const ledger = async () => (await owner.query("SELECT public.payment_order_refunds($1) AS entries", [orderId])).rows[0].entries;
    const before = await ledger();
    expect((await owner.query("SELECT id FROM public.fulfillment_shipments WHERE order_id=$1", [orderId])).rows).toEqual([{ id: original }]);
    expect(await date()).toEqual({ status: "active", next_cycle_at: days(29) });
    const operator = createPostgresFulfillmentOperatorPort(runtime, { providerRef: "warehouse", stockSourceKey: f.stockSourceKey });
    const key = randomUUID();
    const replace = () => operator.requestReplacementShipment({ idempotencyKey: key, actorUserId: returned.actor, orderId, reason: "damaged" });
    if (full) {
      await expect(replace()).rejects.toThrow("commerce_oms_replacement_order_not_replaceable");
      return;
    }
    const result = await replace();
    if (!("replacement" in result)) throw new Error("Expected an authorized replacement");
    const parcel = result.replacement.fulfillmentOrderId;
    expect(await replace()).toMatchObject({ replayed: true, replacement: { fulfillmentOrderId: parcel } });
    expect(await date()).toEqual({ status: "active", next_cycle_at: days(29) });
    await deliver(parcel, days(5));
    await deliver(parcel, days(5));
    expect(await date()).toEqual({ status: "active", next_cycle_at: days(33) });
    expect(await ledger()).toEqual(before);
  } finally {
    await owner.query("SELECT public.subscription_delivery_alignment_set_mode($1)", [mode]);
  }
});

it("retains a paid unedited choice and both allocations through withdrawal and two renewals", async () => {
  const f = await bundleFixture(env);
  const a = await f.component(), b = await f.component();
  const code = await f.offer({ [a]: 2, [b]: 2 }, 7799, "subscription",
    { groups: [{ quantity: 2, skus: [a, b] }], editable: true, pricing: "fixed" });
  const purchase = await f.purchase([{ lineKey: "pair", mode: "subscription", quantity: 1,
    bundle: { code, choices: [{ sku: a, quantity: 2 }] } }]);
  const { orderId, subscriptionId } = await activate(f, purchase);
  const paid = async () => (await env.owner.query(`SELECT o.status, o.metadata->'orderDraftSnapshot' AS draft,
    array_agg(i.unit_amount_minor::int ORDER BY i.line_ordinal) AS prices
    FROM public.commerce_orders o JOIN public.commerce_order_items i ON i.order_id=o.id
    WHERE o.id=$1 GROUP BY o.id`, [orderId])).rows[0];
  const original = await paid();
  expect(original).toEqual({ status: "paid", draft: purchase.draft, prices: [3900, 3899] });
  await env.runtime.query("SELECT public.admin_archive_bundle($1,$2)", [randomUUID(), code]);
  await expect(purchase.submit(randomUUID())).rejects.toThrow("commerce_order_draft_catalog_price_changed");
  expect(await purchase.submit()).toMatchObject({ orderId, replayed: true });
  await renewTwice(subscriptionId, 7799, a, 1);
  expect(await paid()).toEqual(original);
});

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
  await env.runtime.query("SELECT public.admin_archive_bundle($1,$2)", [randomUUID(), code]);
  await expect(purchase.submit(randomUUID())).rejects.toThrow("commerce_order_draft_catalog_price_changed");
  expect(await purchase.submit()).toMatchObject({ orderId, replayed: true });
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

it("keeps catalog_bound_obligations_v2 complete for single-attachment editable virtual bundles before and after edit", async () => {
  await installPublicationActors(env.owner);
  const f = await bundleFixture(env);
  const skuA = `BND-A-${randomUUID()}`;
  const skuB = `BND-B-${randomUUID()}`;
  const builtA = await transaction(env.owner, async db => {
    const built = await graph(db, { ...fixture(), skuCode: skuA }, null, true, { lifecycle: "active", subscriptionEligible: true });
    await insertGraph(db, built);
    await db.query("UPDATE public.catalog_skus SET sellable_standalone=true, sellable_in_subscription=true, min_order_qty=1 WHERE id=$1", [built.skuId]);
    await db.query(`INSERT INTO public.price_entries(price_list_id,variant_id,mode,unit_price_minor)
      SELECT id,$1,'any',3900 FROM public.price_lists WHERE currency=$2 ORDER BY created_at DESC LIMIT 1`, [built.skuId, f.currency]);
    await db.query(`INSERT INTO public.fulfillment_stock_current(source_key,sku,total_quantity,for_sale_quantity,
      reserved_unavailable_quantity,inventory_class,last_synced_at,stale_after,sync_run_id,idempotency_key,operation_fingerprint)
      VALUES($1,$2,20,20,0,'sellable',now(),now()+interval '1 year','fixture',$3,repeat('a',64))`,
    [f.stockSourceKey, skuA, randomUUID()]);
    return built;
  });
  const builtB = await transaction(env.owner, async db => {
    const built = await graph(db, { ...fixture(), skuCode: skuB }, null, true, { lifecycle: "active", subscriptionEligible: true });
    await insertGraph(db, built);
    await db.query("UPDATE public.catalog_skus SET sellable_standalone=true, sellable_in_subscription=true, min_order_qty=1 WHERE id=$1", [built.skuId]);
    await db.query(`INSERT INTO public.price_entries(price_list_id,variant_id,mode,unit_price_minor)
      SELECT id,$1,'any',3900 FROM public.price_lists WHERE currency=$2 ORDER BY created_at DESC LIMIT 1`, [built.skuId, f.currency]);
    await db.query(`INSERT INTO public.fulfillment_stock_current(source_key,sku,total_quantity,for_sale_quantity,
      reserved_unavailable_quantity,inventory_class,last_synced_at,stale_after,sync_run_id,idempotency_key,operation_fingerprint)
      VALUES($1,$2,20,20,0,'sellable',now(),now()+interval '1 year','fixture',$3,repeat('a',64))`,
    [f.stockSourceKey, skuB, randomUUID()]);
    return built;
  });

  const bundleId = randomUUID(), priceId = randomUUID(), code = randomUUID();
  const priceListId = (await env.owner.query("SELECT id FROM public.price_lists WHERE currency=$1 ORDER BY created_at DESC LIMIT 1", [f.currency])).rows[0].id;
  const revision = (await env.owner.query(`INSERT INTO public.catalog_bundles(id,code,title,status,composition_constraint)
    VALUES($1,$2,$2,'active',$3) RETURNING (extract(epoch FROM updated_at)*1000000)::bigint::text AS revision`,
  [bundleId, code, { kind: "choice", version: 1, data: { groups: [{ quantity: 2, skus: [skuA, skuB] }], editable: true, pricing: "fixed" } }])).rows[0].revision;
  for (const skuId of [builtA.skuId, builtB.skuId]) {
    await env.owner.query("INSERT INTO public.catalog_bundle_components(bundle_id,catalog_sku_id,quantity) VALUES($1,$2,2)", [bundleId, skuId]);
  }
  await env.owner.query("INSERT INTO public.catalog_bundle_prices(id,bundle_id,price_list_id,mode,target_price_minor) VALUES($1,$2,$3,'subscription',7799)",
    [priceId, bundleId, priceListId]);
  const entryA = (await env.owner.query("SELECT id FROM public.price_entries WHERE variant_id=$1 AND price_list_id=$2 LIMIT 1", [builtA.skuId, priceListId])).rows[0].id;
  const entryB = (await env.owner.query("SELECT id FROM public.price_entries WHERE variant_id=$1 AND price_list_id=$2 LIMIT 1", [builtB.skuId, priceListId])).rows[0].id;

  const makeDraft = async (chosenSku: string, skuId: string, entryId: string, minimumUnits?: number) => {
    const at = new Date().toISOString();
    const makeLine = (unit: number, lineKey: string) => ({
      sku: chosenSku, productSlug: chosenSku, quantity: 1,
      unitPriceGross: { amountMinor: unit, currency: f.currency },
      lineSubtotalGross: { amountMinor: unit, currency: f.currency },
      catalogFacts: { version: "catalog_facts_v1", skuId, resolvedPriceEntryId: entryId, mode: "subscription", currency: f.currency,
        resolvedUnitAmountMinor: unit, resolvedLineAmountMinor: unit, baseUnitAmountMinor: 3900,
        basePriceEntryId: entryId, documentRevisionId: randomUUID(), documentDigest: "a".repeat(64), atTime: at },
      tax: { included: true, country: "ZZ", category: "standard", vatRateBps: 0, legalBasis: "Synthetic test tax",
        netAmount: { amountMinor: unit, currency: f.currency }, vatAmount: { amountMinor: 0, currency: f.currency },
        grossAmount: { amountMinor: unit, currency: f.currency } },
      lineKey,
    });
    const l1 = makeLine(3900, "p1");
    const l2 = makeLine(3899, "p2");
    const stripKey = ({ lineKey: _k, ...rest }: ReturnType<typeof makeLine>) => rest;
    const draft = {
      contractVersion: "commerce.v0", source: "commerce.order_draft.bff.v0", status: "draft", paymentStatus: "not_started",
      currency: f.currency, taxIncluded: true,
      context: {
        mode: "subscription", cadenceDays: 28, promoCodes: [],
        bundleAllocations: [
          { lineKey: "p1", bundleLineKey: "pair", bundleIndex: 1, bundleCode: code, bundleId, revision, priceId, referenceUnitPriceMinor: 3900 },
          { lineKey: "p2", bundleLineKey: "pair", bundleIndex: 1, bundleCode: code, bundleId, revision, priceId, referenceUnitPriceMinor: 3900 },
        ],
        purchaseSelection: {
          schemaVersion: 2, configuration: "bundle-demo",
          lines: [
            { lineKey: "p1", sku: chosenSku, quantity: 1, mode: "subscription" },
            { lineKey: "p2", sku: chosenSku, quantity: 1, mode: "subscription" },
          ],
          subscription: { offerVersion: "classic", cadenceDays: 28 },
        },
        ...(minimumUnits !== undefined ? { bundleEditMinimumBaseUnits: String(minimumUnits) } : {}),
      },
      lines: [stripKey(l1), stripKey(l2)],
      discounts: [],
      totals: {
        subtotalGross: { amountMinor: 7799, currency: f.currency },
        discountTotalGross: { amountMinor: 0, currency: f.currency },
        shippingGross: { amountMinor: 0, currency: f.currency },
        shippingDiscountGross: { amountMinor: 0, currency: f.currency },
        totalGross: { amountMinor: 7799, currency: f.currency },
        netTotal: { amountMinor: 7799, currency: f.currency },
        taxTotal: { amountMinor: 0, currency: f.currency },
      },
    };
    const key = randomUUID();
    return {
      key, draft,
      async submit() {
        const snapshot = { contractVersion: "commerce.v0", quote: { currency: f.currency, taxIncluded: true, context: draft.context, lines: draft.lines, discounts: [], ...draft.totals } };
        const row = (await env.runtime.query("SELECT public.commerce_create_order_draft_with_outbox($1,$2,$3,$4) AS result",
          [key, snapshot, draft, f.clientId])).rows[0].result.orderDraft;
        return { orderId: String(row.orderId).replace(/^order_/, ""), replayed: Boolean(row.replayed) };
      },
    };
  };

  const purchase = await makeDraft(skuA, builtA.skuId, entryA);
  const { subscriptionId } = await activate(f, purchase as unknown as Purchase);
  const censusA = (await env.owner.query("SELECT public.catalog_bound_obligations_v2($1) AS c", [builtA.skuId])).rows[0].c;
  expect(censusA.outcome).toBe("complete");
  expect(censusA.obligations).toEqual(expect.arrayContaining([
    expect.objectContaining({ family: "template", subscriptionId, skuId: builtA.skuId }),
  ]));

  await installServicingMinimum(2);
  const editedDraft = await makeDraft(skuB, builtB.skuId, entryB, 2);
  expect((await env.runtime.query("SELECT public.subscription_edit_bundle_template($1,$2,1,$3,$4) AS r",
    [subscriptionId, f.clientId, editedDraft.draft, randomUUID()])).rows[0].r).toEqual({ replay: false, templateVersion: 2 });

  const censusB = (await env.owner.query("SELECT public.catalog_bound_obligations_v2($1) AS c", [builtB.skuId])).rows[0].c;
  expect(censusB.outcome).toBe("complete");
  expect(censusB.obligations).toEqual(expect.arrayContaining([
    expect.objectContaining({ family: "template", subscriptionId, skuId: builtB.skuId }),
  ]));
});

it("enforces read-committed isolation and 50ms lock_timeout cap in subscription_edit_bundle_template", async () => {
  const f = await bundleFixture(env);
  const a = await f.component(), b = await f.component();
  const code = await f.offer({ [a]: 2, [b]: 2 }, 7799, "subscription",
    { groups: [{ quantity: 2, skus: [a, b] }], editable: true, pricing: "fixed" });
  const choose = (sku: string) => ({ lineKey: "pair", mode: "subscription" as const, quantity: 2,
    bundle: { code, choices: [{ sku, quantity: 2 }] } });
  const purchase = await f.purchase([choose(a)]);
  const { subscriptionId } = await activate(f, purchase);
  const { draft } = await f.purchase([choose(b)]);
  Object.assign(draft.context, { bundleEditMinimumBaseUnits: "2" });
  await installServicingMinimum(2);

  await transaction(env.runtime, async db => {
    await db.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ");
    await expect(db.query("SELECT public.subscription_edit_bundle_template($1,$2,1,$3,$4)",
      [subscriptionId, f.clientId, draft, randomUUID()])).rejects.toThrow("inventory_admission_isolation_unsupported");
  });

  const blocker = await env.owner.connect();
  try {
    await blocker.query("BEGIN");
    await blocker.query("SELECT 1 FROM public.fulfillment_stock_current WHERE source_key=$1 AND sku=$2 FOR UPDATE", [f.stockSourceKey, b]);
    const caller = await env.runtime.connect();
    try {
      await caller.query("BEGIN");
      await caller.query("SET LOCAL lock_timeout = '5000ms'");
      await expect(caller.query("SELECT public.subscription_edit_bundle_template($1,$2,1,$3,$4)",
        [subscriptionId, f.clientId, draft, randomUUID()])).rejects.toMatchObject({ code: "55P03" });
      await caller.query("ROLLBACK");
    } finally { caller.release(); }
    await blocker.query("ROLLBACK");
  } finally { blocker.release(); }

  await transaction(env.runtime, async db => {
    await db.query("SET LOCAL lock_timeout = '5000ms'");
    expect((await db.query("SELECT public.subscription_edit_bundle_template($1,$2,1,$3,$4) AS r",
      [subscriptionId, f.clientId, draft, randomUUID()])).rows[0].r).toEqual({ replay: false, templateVersion: 2 });
    expect((await db.query("SELECT current_setting('lock_timeout') AS lt")).rows[0].lt).toBe("50ms");
  });
});

it("falls back to quantity weights for shipping on 0-minor items in payment_order_refund_positions and never returns NULL", async () => {
  const f = await bundleFixture(env);
  const skuA = await f.component(0), skuB = await f.component(0);
  const idA = (await env.owner.query("SELECT id FROM public.catalog_skus WHERE sku=$1", [skuA])).rows[0].id;
  const idB = (await env.owner.query("SELECT id FROM public.catalog_skus WHERE sku=$1", [skuB])).rows[0].id;
  const orderId = randomUUID();
  const quote = {
    taxIncluded: true,
    currency: f.currency,
    shippingGross: { amountMinor: 400, currency: f.currency },
    shippingDiscountGross: { amountMinor: 0, currency: f.currency },
    context: {
      purchaseSelection: {
        schemaVersion: 2,
        lines: [{ lineKey: "l1" }, { lineKey: "l2" }],
      },
    },
    lines: [
      { tax: { vatRateBps: 2300 } },
      { tax: { vatRateBps: 800 } },
    ],
  };
  await transaction(env.owner, async db => {
    await db.query(
      `INSERT INTO public.commerce_orders(id,client_id,status,currency_code,total_amount_minor,metadata)
       VALUES($1,$2,'paid',$3,400,$4)`,
      [orderId, f.clientId, f.currency, { quoteSnapshot: { quote } }],
    );
    await db.query(
      `INSERT INTO public.commerce_order_adjustments(order_id,kind,scope,amount_minor)
       VALUES($1,'shipping_charge','shipping',400)`,
      [orderId],
    );
    await db.query(
      `INSERT INTO public.commerce_order_items(order_id,sku_id,line_ordinal,source_line_ordinal,quantity,unit_amount_minor,line_amount_minor,catalog_line_amount_minor)
       VALUES($1,$2,1,1,3,0,0,0),($1,$3,2,2,1,0,0,0)`,
      [orderId, idA, idB],
    );
  });

  const positions = (await env.owner.query("SELECT public.payment_order_refund_positions($1,'{\"kind\":\"remaining\"}'::jsonb) AS p", [orderId])).rows[0].p;
  expect(positions).toEqual([
    expect.objectContaining({ sourceOrdinal: 1, lineKey: "l1", amountMinor: 0, quantity: 3, vatRateBps: 2300 }),
    expect.objectContaining({ sourceOrdinal: 2, lineKey: "l2", amountMinor: 0, quantity: 1, vatRateBps: 800 }),
    expect.objectContaining({ sourceOrdinal: 0, lineKey: "delivery:800", amountMinor: 100, vatRateBps: 800 }),
    expect.objectContaining({ sourceOrdinal: 0, lineKey: "delivery:2300", amountMinor: 300, vatRateBps: 2300 }),
  ]);

  // Invalid VAT rate on amounts still leaves positions as '[]', never NULL
  const emptyOrderId = randomUUID();
  await transaction(env.owner, async db => {
    await db.query(
      `INSERT INTO public.commerce_orders(id,client_id,status,currency_code,total_amount_minor,metadata)
       VALUES($1,$2,'paid',$3,100,$4)`,
      [emptyOrderId, f.clientId, f.currency, {
        quoteSnapshot: {
          quote: {
            taxIncluded: true, currency: f.currency,
            shippingGross: { amountMinor: 100, currency: f.currency },
            shippingDiscountGross: { amountMinor: 0, currency: f.currency },
            context: { purchaseSelection: { schemaVersion: 2, lines: [{ lineKey: "l1" }] } },
            lines: [{ tax: { vatRateBps: 20000 } }],
          },
        },
      }],
    );
    await db.query(
      `INSERT INTO public.commerce_order_adjustments(order_id,kind,scope,amount_minor)
       VALUES($1,'shipping_charge','shipping',100)`,
      [emptyOrderId],
    );
    await db.query(
      `INSERT INTO public.commerce_order_items(order_id,sku_id,line_ordinal,source_line_ordinal,quantity,unit_amount_minor,line_amount_minor)
       VALUES($1,$2,1,1,1,0,0)`,
      [emptyOrderId, idA],
    );
  });
  const emptyPositions = (await env.owner.query("SELECT public.payment_order_refund_positions($1,'{\"kind\":\"remaining\"}'::jsonb) AS p", [emptyOrderId])).rows[0].p;
  expect(emptyPositions).toEqual([]);
});

it("locks subscriptions before commerce_orders in subscription_complete_renewal_attachment and avoids duplicate bundle subscription_lines", async () => {
  const f = await bundleFixture(env);
  const sku = `ATT-${randomUUID()}`;
  const built = await transaction(env.owner, async db => {
    const g = await graph(db, { ...fixture(), skuCode: sku }, null, true, { lifecycle: "active", subscriptionEligible: true });
    await insertGraph(db, g);
    await db.query("UPDATE public.catalog_skus SET sellable_standalone=true, sellable_in_subscription=true, min_order_qty=1 WHERE id=$1", [g.skuId]);
    await db.query(`INSERT INTO public.price_entries(price_list_id,variant_id,mode,unit_price_minor)
      SELECT id,$1,'any',3900 FROM public.price_lists WHERE currency=$2 ORDER BY created_at DESC LIMIT 1`, [g.skuId, f.currency]);
    return g;
  });
  const bundleId = randomUUID(), priceId = randomUUID(), code = randomUUID();
  const priceListId = (await env.owner.query("SELECT id FROM public.price_lists WHERE currency=$1 ORDER BY created_at DESC LIMIT 1", [f.currency])).rows[0].id;
  const revision = (await env.owner.query(`INSERT INTO public.catalog_bundles(id,code,title,status,composition_constraint)
    VALUES($1,$2,$2,'active','{}'::jsonb) RETURNING (extract(epoch FROM updated_at)*1000000)::bigint::text AS revision`,
  [bundleId, code])).rows[0].revision;
  await env.owner.query("INSERT INTO public.catalog_bundle_components(bundle_id,catalog_sku_id,quantity) VALUES($1,$2,2)", [bundleId, built.skuId]);
  await env.owner.query("INSERT INTO public.catalog_bundle_prices(id,bundle_id,price_list_id,mode,target_price_minor) VALUES($1,$2,$3,'subscription',7799)",
    [priceId, bundleId, priceListId]);
  const entryId = (await env.owner.query("SELECT id FROM public.price_entries WHERE variant_id=$1 AND price_list_id=$2 LIMIT 1", [built.skuId, priceListId])).rows[0].id;
  const at = new Date().toISOString();
  const makeLine = (unit: number, lineKey: string) => ({
    sku, productSlug: sku, quantity: 1,
    unitPriceGross: { amountMinor: unit, currency: f.currency },
    lineSubtotalGross: { amountMinor: unit, currency: f.currency },
    catalogFacts: { version: "catalog_facts_v1", skuId: built.skuId, resolvedPriceEntryId: entryId, mode: "subscription", currency: f.currency,
      resolvedUnitAmountMinor: unit, resolvedLineAmountMinor: unit, baseUnitAmountMinor: 3900,
      basePriceEntryId: entryId, documentRevisionId: randomUUID(), documentDigest: "a".repeat(64), atTime: at },
    tax: { included: true, country: "ZZ", category: "standard", vatRateBps: 0, legalBasis: "Synthetic test tax",
      netAmount: { amountMinor: unit, currency: f.currency }, vatAmount: { amountMinor: 0, currency: f.currency },
      grossAmount: { amountMinor: unit, currency: f.currency } },
    lineKey,
  });
  const l1 = makeLine(3900, "h1"), l2 = makeLine(3899, "h2");
  const strip = ({ lineKey: _k, ...rest }: ReturnType<typeof makeLine>) => rest;
  const draft = {
    contractVersion: "commerce.v0", source: "commerce.order_draft.bff.v0", status: "draft", paymentStatus: "not_started",
    currency: f.currency, taxIncluded: true,
    context: {
      mode: "subscription", cadenceDays: 28, promoCodes: [],
      bundleAllocations: [
        { lineKey: "h1", bundleLineKey: "pair", bundleIndex: 1, bundleCode: code, bundleId, revision, priceId, referenceUnitPriceMinor: 3900 },
        { lineKey: "h2", bundleLineKey: "pair", bundleIndex: 1, bundleCode: code, bundleId, revision, priceId, referenceUnitPriceMinor: 3900 },
      ],
      purchaseSelection: {
        schemaVersion: 2, configuration: "bundle-demo",
        lines: [{ lineKey: "h1", sku, quantity: 1, mode: "subscription" }, { lineKey: "h2", sku, quantity: 1, mode: "subscription" }],
        subscription: { offerVersion: "classic", cadenceDays: 28 },
      },
    },
    lines: [strip(l1), strip(l2)], discounts: [],
    totals: {
      subtotalGross: { amountMinor: 7799, currency: f.currency }, discountTotalGross: { amountMinor: 0, currency: f.currency },
      shippingGross: { amountMinor: 0, currency: f.currency }, shippingDiscountGross: { amountMinor: 0, currency: f.currency },
      totalGross: { amountMinor: 7799, currency: f.currency }, netTotal: { amountMinor: 7799, currency: f.currency }, taxTotal: { amountMinor: 0, currency: f.currency },
    },
  };
  const key = randomUUID();
  const snapshot = { contractVersion: "commerce.v0", quote: { currency: f.currency, taxIncluded: true, context: draft.context, lines: draft.lines, discounts: [], ...draft.totals } };
  const row = (await env.runtime.query("SELECT public.commerce_create_order_draft_with_outbox($1,$2,$3,$4) AS result",
    [key, snapshot, draft, f.clientId])).rows[0].result.orderDraft;
  const orderId = String(row.orderId).replace(/^order_/, "");
  const acceptance = { schemaVersion: 2, lines: [{
    schemaVersion: 2, skuCode: sku, skuId: built.skuId, skuRevisionId: built.skuRevisionId,
    publicationHead: built.head, typeRef: built.product.type, netContent: built.facts.netContent,
    optionDigest: Reflect.get(built.facts, "optionDigest"), definitionDigest: Reflect.get(built.product, "definitionDigest"),
  }] };
  await env.owner.query("SELECT public.catalog_attach_order_acceptance($1,$2,$3,$4)", [orderId, acceptance, key, { [sku]: 2 }]);
  const intent = (await env.runtime.query("SELECT public.commerce_open_settlement_intent($1,$2,'sandbox',$3,$4,'{}',$5) AS result",
    [randomUUID(), orderId, 7799, f.currency, at])).rows[0].result.settlement.id;
  const simulator = createPostgresSandboxPaymentSimulator(env.runtime, truth);
  expect(await captureSandboxPurchase(simulator, { settlementIntentId: intent, key, at })).toMatchObject({ status: 200 });
  const subId = randomUUID();
  await env.owner.query("INSERT INTO public.subscriptions(id,client_id,status,cadence_days,next_cycle_at) VALUES($1,$2,'active',28,now()+interval '28 days')",
    [subId, f.clientId]);
  await env.owner.query(`INSERT INTO public.subscription_activations(order_id,client_id,subscription_id,state,cadence_days,activated_at,
    payment_fingerprint,activation_idempotency_key,declare_idempotency_key)
    VALUES($1,$2,$3,'active',28,$4,repeat('a',64),$5,$6)`, [orderId, f.clientId, subId, at, `act:${key}`, `dec:${key}`]);
  await env.owner.query("UPDATE public.commerce_orders SET status='paid',paid_at=$2 WHERE id=$1", [orderId, at]);
  await env.owner.query("INSERT INTO public.subscription_renewal_attachments(order_id,subscription_id,purchase_facts) VALUES($1,$2,$3)",
    [orderId, subId, {
      settlementChannelKey: "sandbox", authorizationRef: "sandbox:authorization", unattendedChargeAuthorizedAt: at,
      payerAccountRef: null, methodRef: "sandbox:method", methodEvidenceRef: "sandbox:evidence", stockSourceKey: f.stockSourceKey,
      templateId: "checkout-template", cadenceDays: 28, currency: f.currency, shippingAmountMinor: 0, acquisitionRef: null,
      lines: [{ lineOrdinal: 1, sku, quantity: 1, unitAmountMinor: 3900 }, { lineOrdinal: 2, sku, quantity: 1, unitAmountMinor: 3899 }],
    }]);
  // Pre-seed a subscription_line to confirm NOT EXISTS guards duplicate insertion on completion
  await env.owner.query("INSERT INTO public.subscription_lines(subscription_id,variant_id,quantity,sort_order,is_addon,unit_price_minor,currency_code) VALUES($1,$2,2,0,false,3900,$3)",
    [subId, built.skuId, f.currency]);

  // Verify lock order: holding commerce_orders FOR UPDATE blocks completion AFTER it has already acquired subscriptions FOR UPDATE
  const holder = await env.owner.connect(), completer = await env.runtime.connect();
  try {
    await holder.query("BEGIN");
    await holder.query("SELECT id FROM public.commerce_orders WHERE id=$1 FOR UPDATE", [orderId]);
    const holderPid = (await holder.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
    const completerPid = (await completer.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
    await completer.query("BEGIN; SET LOCAL statement_timeout='10s'");
    const running = completer.query("SELECT public.subscription_complete_renewal_attachment($1) AS res", [orderId]);
    void running.catch(() => undefined);
    await expect.poll(async () => (await env.owner.query(`SELECT $1::int=ANY(pg_blocking_pids($2)) AND EXISTS (
      SELECT 1 FROM pg_locks WHERE pid=$2 AND relation='public.subscriptions'::regclass AND mode='RowShareLock' AND granted
    ) AS ok`, [holderPid, completerPid])).rows[0].ok, { timeout: 4_000 }).toBe(true);
    await holder.query("COMMIT");
    expect((await running).rows[0].res).toEqual({ subscriptionId: subId, replayed: false });
    await completer.query("COMMIT");
  } finally {
    await Promise.all([holder.query("ROLLBACK"), completer.query("ROLLBACK")]);
    holder.release(); completer.release();
  }
  expect((await env.owner.query("SELECT count(*)::int AS c FROM public.subscription_lines WHERE subscription_id=$1", [subId])).rows[0].c).toBe(1);
});
