import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import ts from "typescript";
import type { CreateQuoteRequest } from "@openlup/platform/pricing";
import { createPostgresDataGateway, type PgQueryExecutor } from "@openlup/platform/data";
import { installedAcquisitionPredecessors } from "../../examples/neutral-store/host/acquisition-predecessors.ts";
import { composeOperatorCapabilities } from "../../examples/neutral-store/host/operator-composition.ts";
import { createNativeQuoteService, isInclusiveQuoteSnapshot } from "../../examples/neutral-store/host/quote-composition.ts";
import { applyDemoSeed, demonstrationMarker } from "../../examples/neutral-store/installation/install.ts";
import { createAcquisitionFinancialPolicy } from "../../examples/neutral-store/owned/acquisition-policy.ts";
import { configurations } from "../../examples/neutral-store/owned/store.config.ts";
import { uncertainAction } from "../../examples/neutral-store/shared/transport.ts";
import { acquisitionFixture, configured, policy } from "./acquisitionAdmissionFixture.js";
import { postgresSetupTimeoutMs, postgresTeardownTimeoutMs } from "../helpers/postgresContainer.js";

let f: Awaited<ReturnType<typeof acquisitionFixture>>;
beforeAll(async () => { f = await acquisitionFixture(); }, postgresSetupTimeoutMs);
afterAll(async () => { if (f) await f.close(); }, postgresTeardownTimeoutMs);
async function refused(action: () => Promise<unknown>, expected: object) {
  const before = await f.effects();
  await expect(action()).rejects.toMatchObject(expected);
  expect(await f.effects()).toEqual(before);
}

async function addPaidSubscription(store: typeof f, base: string) {
  const subscription = randomUUID(), cycle = randomUUID();
  await store.owner.query("INSERT INTO public.subscriptions(id,client_id,cadence_days,next_cycle_at) VALUES($1,$2,28,clock_timestamp())", [subscription, base]);
  await store.owner.query("INSERT INTO public.subscription_cycles(id,subscription_id,scheduled_at) VALUES($1,$2,clock_timestamp())", [cycle, subscription]);
  const paid = await store.owner.connect();
  try {
    await paid.query("BEGIN");
    const order = randomUUID();
    await paid.query("INSERT INTO public.commerce_orders(id,client_id,status,subscription_cycle_id,currency_code,total_amount_minor) VALUES($1,$2,'paid',$3,'XXX',1000)", [order, base, cycle]);
    await paid.query("INSERT INTO public.commerce_order_items(order_id,line_ordinal,quantity,unit_amount_minor,line_amount_minor) VALUES($1,1,1,1000,1000)", [order]);
    await paid.query("COMMIT");
  } finally { await paid.query("ROLLBACK"); paid.release(); }
}

it("uses the installed restricted runtime, full packaged catalogue and definition lock without definition UPDATE", async () => {
  expect((await f.runtime.query("SELECT current_user,session_user,rolsuper,rolbypassrls FROM pg_roles WHERE rolname=current_user")).rows)
    .toEqual([{ current_user: "acquisition_runtime", session_user: "acquisition_runtime", rolsuper: false, rolbypassrls: false }]);
  expect((await f.owner.query("SELECT catalog_path FROM public.platform_schema_migrations WHERE catalog_path LIKE '%20261101231000%'")).rows).toHaveLength(1);
  await expect(f.runtime.query("UPDATE public.commerce_promotion_definitions SET active=false")).rejects.toMatchObject({ code: "42501" });
  for (const signature of ["public.commerce_promotion_lock_definition(text)", "public.commerce_lock_promotion_scope()",
    "public.commerce_promotion_schedule_introduction_region(text)"]) {
    expect((await f.runtime.query(`SELECT has_function_privilege('anon',$1,'EXECUTE') AS anon,
      has_function_privilege('authenticated',$1,'EXECUTE') AS browser`, [signature])).rows).toEqual([{ anon: false, browser: false }]);
  }
});

it("admits ordinary pricing only outside the exact approved window and retains the original receipt", async () => {
  const db = await f.owner.connect(), actor = randomUUID(), id = "intro-" + actor, clientId = await f.client();
  const offer = { ...configured(id), promotion_engine_version: "promotion-engine.v2", benefit_lane: "product",
    benefit_kind: "target_percentage", benefit_value_bps: 2400, benefit_value_minor: null, v2_mirror_of: null };
  const draft = (input: Awaited<ReturnType<typeof f.request>>) => f.port().createOrderDraft(input, { clientId });
  const selected = async (at: string) => (await db.query("SELECT public.catalog_price_setup_acquisition_terms($1) AS chosen", [at])).rows[0].chosen;
  const apply = async (command: Record<string, string>) => {
    await db.query("BEGIN");
    await db.query("SELECT set_config('request.jwt.claims',$1,true)", [JSON.stringify({ sub: actor, role: "authenticated" })]);
    await db.query("SET LOCAL ROLE authenticated");
    const writer = f.promotions.createPostgresPromotionSchedule(db);
    const input = { promotionId: id, action: command.validFrom ? "schedule" as const : "withdraw" as const, ...command };
    const review = await writer.preview(input, "a".repeat(64));
    const result = await writer.apply(input, "a".repeat(64), review.reviewKey);
    await db.query("COMMIT");
    return result;
  };
  try {
    await db.query("INSERT INTO public.platform_human_principals(principal_id,email) VALUES($1,$2)", [actor, actor + "@example.invalid"]);
    await db.query(`INSERT INTO public.platform_human_memberships(principal_id,role,membership_state,membership_provenance,membership_accepted_at)
      VALUES($1,'admin','active','legacy',statement_timestamp())`, [actor]);
    await db.query("INSERT INTO public.commerce_settings(key,value_text) VALUES('settlement_region','ZZ') ON CONFLICT(key) DO UPDATE SET value_text=excluded.value_text");
    await db.query("INSERT INTO public.commerce_promotion_definitions(promotion_id,definition,active) VALUES($1,$2,true)", [id, offer]);
    const now = Date.now(), at = (offset: number) => new Date(now + offset).toISOString();
    const planned = await apply({ validFrom: at(60_000), validTo: at(90_000) });
    expect(await selected(at(59_999))).toEqual({ kind: "outside_window", nextBoundaryAt: at(60_000) });
    expect(await selected(at(60_000))).toMatchObject({ kind: "v2_standalone", revision: "window-v" + planned.revision });
    expect(await selected(at(89_999))).toMatchObject({ kind: "v2_standalone" });
    expect(await selected(at(90_000))).toEqual({ kind: "outside_window", nextBoundaryAt: null });
    const first = await f.request(id, false);
    const receipt = (await draft(first)).orderDraft;
    const stale = await f.request(id, false);
    const granted = await f.request(id);
    await refused(() => draft(granted), { reason: "acquisition_terms_not_effective" });
    const active = await apply({ validFrom: at(-60_000), validTo: at(90_000) });
    const edited = await db.query(`UPDATE public.commerce_promotion_definitions SET definition=jsonb_set(
      definition,'{applies_to_payload,acquisitionTerms,delivery2DiscountBps}','600') WHERE promotion_id=$1 RETURNING definition`, [id]);
    // Even a freshly assembled candidate matching the edited row must fail under the admission fence.
    granted.quoteSnapshot.quote.context.acquisitionTerms =
      f.pricing.selectAcquisitionTerms([edited.rows[0].definition], at(0), "ZZ", policy)!.terms;
    await refused(() => draft(granted), { reason: "acquisition_terms_not_effective" });
    await expect(selected(at(0))).rejects.toMatchObject({ message: "acquisition_terms_not_effective" });
    // The starter classifies untagged rows as ordinary. The receipt still binds this ID.
    await db.query(`UPDATE public.commerce_promotion_definitions SET definition=definition #- '{applies_to_payload,acquisitionTerms}'
      WHERE promotion_id=$1`, [id]);
    for (const boundary of [at(-60_000), at(90_000)]) {
      await expect(selected(boundary)).rejects.toThrow("acquisition_terms_not_effective");
    }
    const starter = f.checkout.createPostgresAcquisitionCheckoutPersistence(f.runtime, {
      regionCode: "ZZ", financialPolicy: createAcquisitionFinancialPolicy(), isAcquisitionDiscount: () => false,
    });
    delete granted.quoteSnapshot.quote.context.acquisitionTerms;
    for (const request of [granted, stale]) {
      await refused(() => starter.createOrderDraft(request, { clientId }), { reason: "acquisition_terms_not_effective" });
    }
    const returning = await f.client();
    await addPaidSubscription(f, returning);
    await refused(() => starter.createOrderDraft(granted, { clientId: returning }), { reason: "acquisition_terms_not_effective" });
    expect((await starter.createOrderDraft(await f.request(id, false), { clientId: returning })).orderDraft.replayed).toBe(false);
    await db.query("UPDATE public.commerce_promotion_definitions SET definition=$2 WHERE promotion_id=$1", [id, active.definition]);
    await refused(() => draft(stale), { message: "acquisition_terms_changed" });
    expect((await draft(first)).orderDraft).toMatchObject({ orderId: receipt.orderId, replayed: true });
    await apply({});
    expect(await selected(at(0))).toEqual({ kind: "outside_window", nextBoundaryAt: null });
    expect((await draft(stale)).orderDraft.replayed).toBe(false);
    await db.query("UPDATE public.commerce_promotion_definitions SET definition=definition||$2::jsonb WHERE promotion_id=$1", [id, { name: "changed" }]);
    const tampered = await f.request(id, false);
    await refused(() => draft(tampered), { reason: "acquisition_terms_not_effective" });
    await expect(selected(at(0))).rejects.toMatchObject({ message: "acquisition_terms_not_effective" });
  } finally {
    await db.query("ROLLBACK");
    await db.query("DELETE FROM public.commerce_promotion_schedule_receipts WHERE promotion_id=$1", [id]);
    await db.query("DELETE FROM public.commerce_promotion_definitions WHERE promotion_id=$1", [id]);
    db.release();
  }
});

it("quotes cloned starter windows and recovers a lost operator COMMIT acknowledgement", async () => {
  const app = await acquisitionFixture(undefined, "starter_runtime");
  const config = structuredClone(configurations.coffee!);
  config.quote.acquisition.revision = "window-vintage";
  const actor = randomUUID(), connectionString = app.runtimeUrl;
  const gateway = createPostgresDataGateway({ connectionString }, { pool: app.runtime });
  let loseReply = false, lookupUnavailable = false;
  const host = composeOperatorCapabilities({ executor: app.runtime, connectionString,
    publication: { async run() { throw new Error("unexpected publication"); }, async close() {} },
    async asOperator(sub, work) {
      if (lookupUnavailable) return work({ query: async () => { throw new Error("receipt unavailable"); } });
      const result = await gateway.asActor({ role: "authenticated", sub }, db => work(db as PgQueryExecutor));
      if (loseReply) { loseReply = false; throw new Error("COMMIT reply lost"); }
      return result;
    } });
  const seed = async () => {
    const connection = await app.owner.connect();
    try {
      await applyDemoSeed(config, { connection, installRole: "postgres", runtimeRole: "starter_runtime",
        catalogueBuildDirectory: app.consumer, close: async () => {} });
    } finally { connection.release(); }
  };
  try {
    // The bare draft fixture SKU has no trade item or document for starter quotes.
    await app.owner.query("DELETE FROM public.price_entries WHERE price_list_id=$1", [app.list]);
    await app.owner.query("DELETE FROM public.catalog_skus WHERE id=$1", [app.product]);
    await app.owner.query(`COMMENT ON DATABASE "${app.database}" IS '${demonstrationMarker}'`);
    await seed();
    await app.owner.query("INSERT INTO public.platform_human_principals(principal_id,email) VALUES($1,$2)", [actor, actor + "@example.invalid"]);
    await app.owner.query(`INSERT INTO public.platform_human_memberships(principal_id,role,membership_state,membership_provenance,membership_accepted_at)
      VALUES($1,'admin','active','legacy',statement_timestamp())`, [actor]);
    const now = Date.now(), at = (offset: number) => new Date(now + offset).toISOString();
    const line = { sku: config.offer.products[0]!.sku, quantity: 3 };
    const quotes = createNativeQuoteService(app.runtime, installedAcquisitionPredecessors(), { current: "fixture-only-acceptance-key-00000000000000" });
    const quote = (offset: number, mode = "subscription", promoCodes: string[] = [], email = "new@example.invalid") => quotes.quote({
      promoCodes,
      cart: { schemaVersion: 1, configuration: config.id, mode, lines: [line],
        cadenceDays: mode === "subscription" ? config.offer.defaultCadenceDays : null },
      acquisitionCapability: "subscription-acquisition.v1", email,
    }, { config, actor: { customerRef: null, operatorRef: null }, commandKey: randomUUID() }, undefined, at(offset));
    expect((await quote(0)).terms?.revision).toBe("window-vintage");
    expect((await quote(0, "one_time")).terms).toBeUndefined();

    const introduction = async () => (await app.owner.query("SELECT definition FROM public.commerce_promotion_definitions WHERE promotion_id=$1",
      ["demo-acquisition:" + config.id])).rows[0].definition;
    const original = await introduction();
    const action = host.actions["operator.catalogPublication"]!;
    const context = { config, actor: { operatorRef: actor, customerRef: null, sessionToken: "fixture" }, commandKey: randomUUID() };
    const input = { ...line, benefit: "intro", change: "schedule", validFrom: at(60_000), validTo: at(90_000) };
    const preview = await action({ ...input, action: "benefit-preview" }, context);
    expect(preview).toMatchObject({ ok: true, value: { revision: 2, applied: false } });
    if (!preview.ok) throw new Error(preview.code);
    const { reviewKey } = preview.value as { reviewKey: string };
    const confirm = () => action({ ...input, action: "benefit-apply", reviewKey }, { ...context, commandKey: reviewKey });
    const stale = "a".repeat(64);
    expect(await action({ ...input, action: "benefit-apply", reviewKey: stale }, { ...context, commandKey: stale }))
      .toEqual({ ok: false, code: "starter_quote_refresh_required" });
    loseReply = true;
    expect(uncertainAction(await confirm())).toBe(true);
    lookupUnavailable = true;
    expect(uncertainAction(await confirm())).toBe(true);
    lookupUnavailable = false;
    loseReply = true;
    expect(uncertainAction(await confirm())).toBe(true);
    expect(await confirm()).toMatchObject({ ok: true, replayed: true, value: { reviewKey, revision: 2, applied: true } });
    const scheduled = await introduction();
    expect((await quote(59_999)).terms).toBeUndefined();
    expect((await quote(60_000)).terms?.revision).toBe("window-v2");
    expect((await quote(89_999)).terms?.revision).toBe("window-v2");
    expect((await quote(90_000)).terms).toBeUndefined();
    await seed();
    for (const field of ["initialDiscountBps", "delivery2DiscountBps"] as const) {
      config.quote.acquisition[field] += 100;
      await expect(seed()).rejects.toThrow("starter_promotion_seed_conflict");
      config.quote.acquisition[field] -= 100;
    }
    const coupon = { ...input, benefit: "coupon", validFrom: at(-60_000), coupon: { code: "LAST", percent: 15, limit: 1 } };
    const reviewCoupon = async (proposal: typeof coupon) => {
      const review = await action({ ...proposal, action: "benefit-preview" }, context);
      if (!review.ok) throw new Error(review.code);
      const { reviewKey } = review.value as { reviewKey: string };
      return () => action({ ...proposal, action: "benefit-apply", reviewKey }, { ...context, commandKey: reviewKey });
    };
    const schedule = await reviewCoupon(coupon);
    expect(await schedule()).toMatchObject({ ok: true, value: { revision: 1 } });
    const reschedule = await reviewCoupon({ ...coupon, validTo: at(120_000) });
    const buyer = await quote(0, "one_time", [coupon.coupon.code]);
    if (!("expectedOneTimePromotion" in buyer) || !buyer.expectedOneTimePromotion || !isInclusiveQuoteSnapshot(buyer.snapshot))
      throw new Error("Expected one-time code");
    const checkout = (expectedOneTimePromotion?: typeof buyer.expectedOneTimePromotion) =>
      app.checkout.createPostgresAcquisitionCheckoutPersistence(app.runtime, {
        regionCode: config.market.country, financialPolicy: policy, isAcquisitionDiscount: () => false,
        ...(expectedOneTimePromotion && { expectedOneTimePromotion }),
      });
    const originalDraft = { idempotencyKey: randomUUID(), quoteSnapshot: buyer.snapshot };
    const identity = { clientId: await app.client() };
    const approved = checkout(buyer.expectedOneTimePromotion);
    const unsigned = structuredClone(originalDraft);
    unsigned.quoteSnapshot.quote.context!.promoCodes = [];
    delete unsigned.quoteSnapshot.quote.discounts[0]!.code;
    await expect(approved.createOrderDraft(unsigned, identity)).rejects.toThrow("acquisition_terms_changed");
    await expect(checkout().createOrderDraft(unsigned, identity)).rejects.toThrow("acquisition_terms_changed");
    const order = await approved.createOrderDraft(originalDraft, identity);
    await app.owner.query("UPDATE public.commerce_orders SET status='paid',paid_at=now() WHERE id=$1", [order.orderDraft.orderId.slice(6)]);
    await expect(quote(0, "one_time", [coupon.coupon.code])).rejects.toThrow("starter_promotion_codes_unsupported");
    const previous = await app.publicTableDigests();
    expect(await reschedule()).toEqual({ ok: false, code: "starter_quote_refresh_required" });
    expect(await app.publicTableDigests()).toEqual(previous);

    // Even a caller carrying the edited definition must fail under the lock.
    const edited = (await app.owner.query(`UPDATE public.commerce_promotion_definitions
      SET definition=jsonb_set(definition,'{redemption_limit_global}','2') WHERE promotion_id=$1 RETURNING definition`,
    [buyer.expectedOneTimePromotion.id])).rows[0].definition;
    const before = await app.effects();
    await expect(quote(0, "one_time", [coupon.coupon.code])).rejects.toThrow("starter_promotion_codes_unsupported");
    await expect(checkout(edited).createOrderDraft({ ...originalDraft, idempotencyKey: randomUUID() }, identity))
      .rejects.toThrow("acquisition_terms_changed");
    expect((await approved.createOrderDraft(originalDraft, identity)).orderDraft)
      .toMatchObject({ orderId: order.orderDraft.orderId, replayed: true });
    expect(await app.effects()).toEqual(before);

    // An unrelated legacy code has no receipt and remains usable.
    const legacy = { ...buyer.expectedOneTimePromotion, id: "legacy-code", code: "LEGACY", name: "LEGACY" };
    await app.owner.query("INSERT INTO public.commerce_promotion_definitions(promotion_id,definition,active) VALUES($1,$2,true)",
      [legacy.id, legacy]);
    const other = await quote(0, "one_time", [legacy.code]);
    if (!isInclusiveQuoteSnapshot(other.snapshot)) throw new Error("Expected inclusive quote");
    expect(other.snapshot.quote.discounts[0]?.promotionId).toBe(legacy.id);
    expect((await checkout(legacy).createOrderDraft({ idempotencyKey: randomUUID(), quoteSnapshot: other.snapshot }, identity))
      .orderDraft.replayed).toBe(false);

    // Changing the exhausted code into a no-code winner cannot grant use two.
    const automatic = { ...edited, trigger_type: "automatic", code: null };
    await app.owner.query("UPDATE public.commerce_promotion_definitions SET definition=$2 WHERE promotion_id=$1",
      [automatic.id, automatic]);
    const exhausted = await app.effects();
    await expect(quote(0, "one_time")).rejects.toThrow("starter_promotion_codes_unsupported");
    unsigned.idempotencyKey = randomUUID();
    await expect(checkout().createOrderDraft(unsigned, identity)).rejects.toThrow("acquisition_terms_changed");
    expect((await checkout().createOrderDraft(originalDraft, identity)).orderDraft)
      .toMatchObject({ orderId: order.orderDraft.orderId, replayed: true });
    expect(await app.effects()).toEqual(exhausted);

    // An unselected one-time row cannot block subscription pricing or a stronger legacy winner.
    const ordinary = await quote(0);
    expect(ordinary.terms).toBeUndefined();
    if (!isInclusiveQuoteSnapshot(ordinary.snapshot)) throw new Error("Expected inclusive quote");
    expect((await checkout().createOrderDraft({ idempotencyKey: randomUUID(), quoteSnapshot: ordinary.snapshot }, identity))
      .orderDraft.replayed).toBe(false);
    const stronger = { ...automatic, id: "legacy-auto", name: "Ordinary", discount_value: 20, benefit_value_bps: 2000 };
    await app.owner.query("INSERT INTO public.commerce_promotion_definitions(promotion_id,definition,active) VALUES($1,$2,true)",
      [stronger.id, stronger]);
    const winner = await quote(0, "one_time");
    if (!isInclusiveQuoteSnapshot(winner.snapshot)) throw new Error("Expected inclusive quote");
    expect(winner.token).toBeNull();
    expect(winner.snapshot.quote.discounts.map(d => d.promotionId)).toEqual([stronger.id]);
    expect((await checkout().createOrderDraft({ idempotencyKey: randomUUID(), quoteSnapshot: winner.snapshot }, identity))
      .orderDraft.replayed).toBe(false);

    // A second lane must not hide a changed managed definition behind the product winner.
    await app.owner.query("UPDATE public.commerce_promotion_definitions SET definition=$2 WHERE promotion_id=$1",
      [automatic.id, { ...automatic, discount_type: "free_shipping", benefit_lane: "shipping",
        benefit_kind: "free_shipping", benefit_value_bps: null }]);
    config.offer.freeShippingFromMinor = 20_000;
    await expect(quote(0, "one_time")).rejects.toThrow("starter_promotion_codes_unsupported");
    config.offer.freeShippingFromMinor = configurations.coffee!.offer.freeShippingFromMinor;

    await app.owner.query(`UPDATE public.commerce_promotion_definitions SET definition=jsonb_set(
      definition,'{applies_to_payload,acquisitionTerms,delivery2DiscountBps}','600') WHERE promotion_id=$1`,
    ["demo-acquisition:" + config.id]);
    await expect(quote(60_000)).rejects.toThrow("acquisition_terms_not_effective");
    await expect(quote(90_000)).rejects.toThrow("acquisition_terms_not_effective");
    await app.owner.query(`UPDATE public.commerce_promotion_definitions SET definition=definition #- '{applies_to_payload,acquisitionTerms}'
      WHERE promotion_id=$1`, ["demo-acquisition:" + config.id]);
    const returning = "returning@example.invalid";
    await addPaidSubscription(app, await app.client(returning));
    for (const offset of [60_000, 90_000]) {
      await expect(quote(offset)).rejects.toThrow("acquisition_terms_not_effective");
      const ordinary = await quote(offset, "subscription", [], returning);
      expect(ordinary.terms).toBeUndefined();
      expect(ordinary.snapshot.quote.discounts).toEqual([]);
    }
    expect((await quote(60_000, "one_time")).terms).toBeUndefined();
    // Reclassifying the approved ID must never turn a stale plain draft into a new sale.
    const reclassified = { applies_to_payload: { cart_mode: "one_time" }, eligibility: {} };
    const locked = app.checkout.createPostgresAcquisitionCheckoutPersistence(app.runtime, {
      regionCode: config.market.country, financialPolicy: createAcquisitionFinancialPolicy(), isAcquisitionDiscount: () => false,
    });
    const plain = { idempotencyKey: randomUUID(), quoteSnapshot: ordinary.snapshot };
    for (const edit of [reclassified, { ...reclassified, trigger_type: "coupon_code", code: "MOVED" },
      { ...reclassified, region_availability: ["YY"] }, { ...reclassified, status: "paused" }]) {
      await app.owner.query("UPDATE public.commerce_promotion_definitions SET definition=$2::jsonb || $3::jsonb WHERE promotion_id=$1",
        ["demo-acquisition:" + config.id, scheduled, edit]);
      await expect(app.owner.query("SELECT public.catalog_price_setup_acquisition_terms($1)", [at(60_000)]))
        .rejects.toThrow("acquisition_terms_not_effective");
      await expect(quote(60_000)).rejects.toThrow("acquisition_terms_not_effective");
      await expect(locked.createOrderDraft(plain, identity)).rejects.toMatchObject({ reason: "acquisition_terms_not_effective" });
      expect((await quote(60_000, "subscription", [], returning)).snapshot.quote.discounts).toEqual([]);
    }
    await app.owner.query("UPDATE public.commerce_promotion_definitions SET definition=$2 WHERE promotion_id=$1",
      ["demo-acquisition:" + config.id, original]);
    await expect(seed()).rejects.toThrow("starter_promotion_seed_conflict");
  } finally { await host.close?.(); await app.close(); }
}, postgresSetupTimeoutMs);

it("locks the reviewed one-time definition before reserving a claim, but replays the original receipt", async () => {
  const id = "fixed-" + randomUUID(), clientId = await f.client();
  const definition = { ...configured(id), discount_type: "fixed_amount" as const, discount_value: 240,
    applies_to_payload: { cart_mode: "one_time" }, eligibility: {} };
  await f.owner.query("INSERT INTO public.commerce_promotion_definitions(promotion_id,definition,active) VALUES($1,$2,true)", [id, definition]);
  const input = await f.request(id);
  input.quoteSnapshot.quote.context = { mode: "one_time", promoCodes: [] };
  input.quoteSnapshot.quote.discounts[0]!.reasonCode = "promotion_v2:fixed_amount";
  const port = f.checkout.createPostgresAcquisitionCheckoutPersistence(f.runtime, {
    regionCode: "ZZ", financialPolicy: policy, isAcquisitionDiscount: () => false, expectedOneTimePromotion: definition,
  });
  const draft = () => port.createOrderDraft(input, { clientId });
  const replace = (discount_value: number) => f.owner.query(
    "UPDATE public.commerce_promotion_definitions SET definition=$2 WHERE promotion_id=$1", [id, { ...definition, discount_value }]);
  await replace(100);
  await refused(draft, { message: "acquisition_terms_changed" });
  await replace(240);
  const original = (await draft()).orderDraft;
  expect(original.replayed).toBe(false);
  await replace(100);
  await f.owner.query("UPDATE public.commerce_promotion_definitions SET active=false WHERE promotion_id=$1", [id]);
  const before = await f.effects();
  expect((await draft()).orderDraft).toMatchObject({ orderId: original.orderId, replayed: true });
  expect(await f.effects()).toEqual(before);
});

it("admits a plain first purchase only against an absent or explicitly retired acquisition row", async () => {
  const id = 'disabled-' + randomUUID(), clientId = await f.client();
  const port = (retiredVersion?: string) => f.checkout.createPostgresAcquisitionCheckoutPersistence(f.runtime, {
    regionCode: "ZZ", financialPolicy: policy, isAcquisitionDiscount: discount => discount.promotionId === id,
    requireNoAcquisition: { promotionId: id, ...(retiredVersion ? { retiredVersion } : {}) },
  });
  const changed = { message: "acquisition_terms_changed" };
  const marker = await f.request(id, false);
  marker.quoteSnapshot.quote.context.starterPack = { delivery2: { discountBps: 1200 } };
  await refused(() => port().createOrderDraft(marker, { clientId }), changed);
  const stale = await f.request(id);
  delete stale.quoteSnapshot.quote.context.acquisitionTerms;
  await refused(() => port().createOrderDraft(stale, { clientId }), changed);
  const nested = await f.request(id, false);
  nested.quoteSnapshot.quote.context.starterRenewalTerms = { starterPack: marker.quoteSnapshot.quote.context.starterPack };
  await refused(() => port().createOrderDraft(nested, { clientId }), changed);
  const termsOnly = await f.request(id, false);
  termsOnly.quoteSnapshot.quote.context.acquisitionTerms = (await f.request(id)).quoteSnapshot.quote.context.acquisitionTerms;
  await refused(() => port().createOrderDraft(termsOnly, { clientId }), changed);
  const ordinaryId = 'ordinary-' + randomUUID();
  await f.owner.query("INSERT INTO public.commerce_promotion_definitions(promotion_id,definition,active) VALUES($1,$2,true)",
    [ordinaryId, { ...configured(ordinaryId), eligibility: {}, applies_to_payload: { cart_mode: "subscription" } }]);
  const ordinary = await f.request(ordinaryId);
  delete ordinary.quoteSnapshot.quote.context.acquisitionTerms;
  const discounted = await port().createOrderDraft(ordinary, { clientId });
  expect(discounted.orderDraft.quoteSnapshot.quote.totalGross.amountMinor).toBe(760);
  const fresh = await f.request(id, false);
  expect((await port().createOrderDraft(fresh, { clientId })).orderDraft.replayed).toBe(false);
  await f.owner.query("INSERT INTO public.commerce_promotion_definitions(promotion_id,definition,active) VALUES($1,$2,false)",
    [id, { ...configured(id), status: "paused" }]);
  const input = await f.request(id, false);
  await refused(() => port().createOrderDraft(input, { clientId }), changed);
  const version = (await f.owner.query(`SELECT encode(sha256(convert_to(jsonb_build_array(current_database(),
    d.promotion_id,d.definition_fingerprint,extract(epoch from d.created_at),d.revision,d.xmin::text)::text,
    'UTF8')),'hex') AS row_version FROM public.commerce_promotion_definitions d WHERE promotion_id=$1`, [id])).rows[0].row_version;
  await refused(() => port(version).createOrderDraft(marker, { clientId }), changed);
  await refused(() => port(version).createOrderDraft(stale, { clientId }), changed);
  const accepted = await port(version).createOrderDraft(input, { clientId });
  expect(accepted.orderDraft.replayed).toBe(false);
  // A concurrent scope move must be observed after the lock wait. A second
  // pause must invalidate the old decision even when the definition matches.
  const other = 'moving-' + randomUUID();
  const outside = { ...configured(other), region_availability: ["YY"] };
  await f.owner.query("INSERT INTO public.commerce_promotion_definitions(promotion_id,definition,active) VALUES($1,$2,true)", [other, outside]);
  for (const change of ["move", "pause"]) {
    const owner = await f.owner.connect();
    let pending: Promise<unknown> | undefined;
    try {
      await owner.query("BEGIN");
      const pid = (await owner.query("SELECT pg_backend_pid() AS pid FROM public.commerce_promotion_definitions WHERE promotion_id=$1 FOR UPDATE", [id])).rows[0].pid;
      const attempt = await f.request(id, false);
      const before = await f.effects();
      pending = port(version).createOrderDraft(attempt, { clientId }).then(value => ({ value }), error => ({ error }));
      expect(await blockedBy(pid)).toBe(true);
      if (change === "move") {
        await owner.query("UPDATE public.commerce_promotion_definitions SET definition=$2 WHERE promotion_id=$1", [other, configured(other)]);
      } else {
        for (const active of [true, false]) {
          await owner.query("UPDATE public.commerce_promotion_definitions SET active=$2 WHERE promotion_id=$1", [id, active]);
        }
      }
      await owner.query("COMMIT");
      expect(await pending).toMatchObject({ error: changed });
      expect(await f.effects()).toEqual(before);
    } finally { await owner.query("ROLLBACK"); owner.release(); if (pending) await pending; }
    if (change === "move") {
      await f.owner.query("UPDATE public.commerce_promotion_definitions SET definition=$2 WHERE promotion_id=$1", [other, outside]);
      const allowed = await f.request(id, false);
      expect((await port(version).createOrderDraft(allowed, { clientId })).orderDraft.replayed).toBe(false);
    }
  }
  await f.owner.query("UPDATE public.commerce_promotion_definitions SET active=true WHERE promotion_id=$1", [id]);
  await f.owner.query("UPDATE public.commerce_promotion_definitions SET active=false WHERE promotion_id=$1", [id]);
  const another = await f.request(id, false);
  await refused(() => port(version).createOrderDraft(another, { clientId }), changed);
  expect((await port(version).createOrderDraft(input, { clientId })).orderDraft.replayed).toBe(true);
}, 30_000);

it("holds an empty acquisition scope until the purchase commits, then preserves its receipt", async () => {
  const id = "introduced-" + randomUUID(), clientId = await f.client(), input = await f.request(id, false);
  const publisher = await f.owner.connect();
  const insert = () => publisher.query("INSERT INTO public.commerce_promotion_definitions(promotion_id,definition,active) VALUES($1,$2,true)",
    [id, { ...configured(id), region_availability: ["XX"] }]);
  let publication: Promise<unknown> | undefined;
  try {
    const writerPid = (await publisher.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
    const port = f.checkout.createPostgresAcquisitionCheckoutPersistence({ async connect() {
      const db = await f.runtime.connect();
      const buyerPid = (await db.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
      return { release: () => db.release(), async query(sql, values) {
        if (sql === "COMMIT" && !publication) {
          publication = insert();
          expect(await blockedBy(buyerPid, writerPid)).toBe(true);
        }
        return db.query(sql, values);
      } };
    } }, { regionCode: "XX", financialPolicy: policy, isAcquisitionDiscount: () => false, requireNoAcquisition: { promotionId: id } });
    const first = await port.createOrderDraft(input, { clientId });
    expect(publication).toBeDefined();
    await publication;
    expect(first.orderDraft.replayed).toBe(false);
    const fresh = await f.request(id, false);
    await refused(() => port.createOrderDraft(fresh, { clientId }), { message: "acquisition_terms_changed" });
    await publisher.query("UPDATE public.commerce_promotion_definitions SET definition=$2 WHERE promotion_id=$1",
      [id, { ...configured(id), region_availability: ["YY"] }]);
    await refused(() => port.createOrderDraft(fresh, { clientId }), { message: "acquisition_terms_changed" });
    expect((await port.createOrderDraft(input, { clientId })).orderDraft).toMatchObject({ orderId: first.orderDraft.orderId, replayed: true });
  } finally { publisher.release(); }
}, 30_000);

it("refuses a plain purchase while a new campaign is still uncommitted", async () => {
  const id = "publishing-" + randomUUID(), clientId = await f.client(), input = await f.request(id, false);
  const port = f.checkout.createPostgresAcquisitionCheckoutPersistence(f.runtime, {
    regionCode: "XY", financialPolicy: policy, isAcquisitionDiscount: () => false, requireNoAcquisition: { promotionId: id },
  });
  const publisher = await f.owner.connect();
  try {
    await publisher.query("BEGIN");
    await publisher.query("INSERT INTO public.commerce_promotion_definitions(promotion_id,definition,active) VALUES($1,$2,true)",
      [id, { ...configured(id), region_availability: ["XY"] }]);
    await refused(() => port.createOrderDraft(input, { clientId }), { message: "acquisition_terms_changed" });
  } finally { await publisher.query("ROLLBACK"); publisher.release(); }
  expect((await port.createOrderDraft(input, { clientId })).orderDraft.replayed).toBe(false);
});

it("refuses a stale supplied second-delivery marker on a legacy pair without any public-table effects", async () => {
  const pair = await f.legacyPair(), clientId = await f.client();
  pair.input.quoteSnapshot.quote.context.starterPack = { delivery2: { discountBps: pair.terms.delivery2DiscountBps } };
  await f.owner.query("UPDATE public.commerce_promotion_definitions SET definition=jsonb_set(definition,'{applies_to_payload,acquisitionTerms,delivery2DiscountBps}','1300') WHERE promotion_id=ANY($1::text[])", [[pair.id, pair.legacyId]]);
  const before = await f.publicTableDigests();
  expect(Object.keys(before)).toEqual(expect.arrayContaining(["commerce_orders", "commerce_order_items", "commerce_order_adjustments",
    "commerce_promotion_claims", "commerce_order_draft_receipts", "outbox_events"]));
  await expect(pair.port().createOrderDraft(pair.input, { clientId })).rejects.toMatchObject({ message: "acquisition_terms_changed" });
  expect(await f.publicTableDigests()).toEqual(before);
}, 30_000);

it.each([
  { label: "alone", withTopLevel: false },
  { label: "alongside a matching top-level marker", withTopLevel: true },
])("refuses a stale nested second-delivery marker $label without any public-table effects", async ({ withTopLevel }) => {
  const pair = await f.legacyPair(), clientId = await f.client();
  const context = pair.input.quoteSnapshot.quote.context;
  if (withTopLevel) context.starterPack = { delivery2: { discountBps: pair.terms.delivery2DiscountBps } };
  context.starterRenewalTerms = { starterPack: { delivery2: { discountBps: pair.terms.delivery2DiscountBps + 1 } } };
  const before = await f.publicTableDigests();
  await expect(pair.port().createOrderDraft(pair.input, { clientId })).rejects.toMatchObject({ message: "acquisition_terms_changed" });
  expect(await f.publicTableDigests()).toEqual(before);
}, 30_000);

it("admits a matching nested-only second-delivery marker on a legacy pair and preserves it in the receipt", async () => {
  const pair = await f.legacyPair(), clientId = await f.client();
  const renewalTerms = { starterPack: { delivery2: { discountBps: pair.terms.delivery2DiscountBps } } };
  pair.input.quoteSnapshot.quote.context.starterRenewalTerms = renewalTerms;
  const result = await pair.port().createOrderDraft(pair.input, { clientId });
  expect(result.orderDraft.replayed).toBe(false);
  const receipt = await f.owner.query(`SELECT response_payload #> '{orderDraft,quoteSnapshot,quote,context}' AS context
    FROM public.commerce_order_draft_receipts WHERE idempotency_key=$1`, [pair.input.idempotencyKey]);
  expect(receipt.rows[0]?.context.starterRenewalTerms).toEqual(renewalTerms);
}, 30_000);

it.each([
  { label: "without a second-delivery marker", supplied: false },
  { label: "with a matching supplied second-delivery marker", supplied: true },
])("admits a valid legacy pair quote $label", async ({ supplied }) => {
  const pair = await f.legacyPair(), clientId = await f.client();
  const marker = { delivery2: { discountBps: pair.terms.delivery2DiscountBps } };
  if (supplied) pair.input.quoteSnapshot.quote.context.starterPack = marker;
  const result = await pair.port().createOrderDraft(pair.input, { clientId });
  expect(result.orderDraft.replayed).toBe(false);
  const context = result.orderDraft.quoteSnapshot.quote.context as typeof pair.input.quoteSnapshot.quote.context;
  expect(context?.acquisitionTerms).toBeUndefined();
  expect(context?.starterPack).toEqual(supplied ? marker : undefined);
  expect(result.orderDraft.quoteSnapshot.quote.totalGross.amountMinor).toBe(760);
  expect((await f.owner.query("SELECT amount_off_minor FROM public.commerce_promotion_claims WHERE order_id=$1::uuid", [result.orderDraft.orderId.slice(6)])).rows)
    .toEqual([{ amount_off_minor: "240" }]);
}, 30_000);

it("replays a legacy pair draft unchanged after its supplied marker becomes stale", async () => {
  const pair = await f.legacyPair(), clientId = await f.client();
  pair.input.quoteSnapshot.quote.context.starterPack = { delivery2: { discountBps: pair.terms.delivery2DiscountBps } };
  const first = await pair.port().createOrderDraft(pair.input, { clientId });
  await f.owner.query("UPDATE public.commerce_promotion_definitions SET definition=jsonb_set(definition,'{applies_to_payload,acquisitionTerms,delivery2DiscountBps}','1300') WHERE promotion_id=ANY($1::text[])", [[pair.id, pair.legacyId]]);
  const before = await f.publicTableDigests();
  const replay = await pair.port().createOrderDraft(pair.input, { clientId: clientId.toUpperCase() });
  expect(replay.orderDraft).toEqual({ ...first.orderDraft, replayed: true });
  expect(await f.publicTableDigests()).toEqual(before);
}, 30_000);

it("preserves exact-first preview, normalized aliases, unrelated identities and bounded escaped fallback", async () => {
  const key = `person${randomUUID()}`, domain = "example.invalid";
  const base = await f.client(`${key}@${domain}`), alias = await f.client(`${key}+exact@${domain}`, "2026-02-01T00:00:00Z");
  expect(await f.eligibility().resolve(null)).toEqual({ clientId: null, source: "anonymous", matchKind: null });
  expect(await f.eligibility().resolve(`  ${key.toUpperCase()}+EXACT@${domain.toUpperCase()}  `))
    .toEqual({ clientId: alias, source: "resolved_client", matchKind: "exact" });
  expect(await f.eligibility().resolve(`${key}+new@${domain}`)).toEqual({ clientId: base, source: "resolved_client", matchKind: "plus_normalized" });
  for (const email of [`${key}+new@unrelated.invalid`, `other${key}@${domain}`])
    expect(await f.eligibility().resolve(email)).toEqual({ clientId: null, source: "anonymous", matchKind: null });
  const escaped = `literal_${randomUUID()}`, escapedId = await f.client(`${escaped}@${domain}`);
  expect(await f.eligibility().resolve(`${escaped}+tag@${domain}`)).toMatchObject({ clientId: escapedId, matchKind: "plus_normalized" });
  const bounded = `bounded${randomUUID()}`;
  for (let i = 0; i < 25; i++) await f.client(`${bounded}other${i}@${domain}`);
  const boundedId = await f.client(`${bounded}@${domain}`, "2026-03-01T00:00:00Z");
  expect(await f.eligibility().resolve(`${bounded}+tag@${domain}`)).toMatchObject({ clientId: boundedId, matchKind: "plus_normalized" });
  expect((await f.runtime.query("SELECT email FROM public.clients WHERE id=$1", [alias])).rows).toEqual([{ email: `${key}+exact@${domain}` }]);
});

it("fails closed by name on quote and checkout without capability, with zero durable effects", async () => {
  const id = await f.promotion(), clientId = await f.client();
  type CapableRequest = CreateQuoteRequest & { acquisitionCapability?: string };
  const acquisition = { financialPolicy: policy, capability: (request: CreateQuoteRequest) => (request as CapableRequest).acquisitionCapability };
  const legacy = f.promotions.createQuotePromoDiscounts({ promotionCustomerSemantic: () => undefined, acquisition });
  const v2 = f.promotions.createQuotePromotionV2({ promotionCustomerSemantic: () => undefined, minimumProductPayableMinor: 1,
    evaluateOrderTotalDiscounts: legacy.evaluateOrderTotalDiscounts, acquisition });
  const automatic = f.promotions.createQuoteAutomaticPromotions<CapableRequest>({ resolveEmailEligibility: () => true,
    evaluateOrderTotalDiscounts: legacy.evaluateOrderTotalDiscounts, evaluateAutomaticPromotionV2: v2.evaluateAutomaticPromotionV2,
    legacyPromotionDataPort: v2.legacyPromotionDataPort, acquisition });
  const before = await f.effects();
  for (const capability of [undefined, "unsupported"]) {
    const request = await f.request(id);
    request.quoteSnapshot.quote.context.acquisitionCapability = capability;
    await refused(() => f.port().createOrderDraft(request, { clientId }), { reason: "acquisition_terms_capability_required" });
    await expect(automatic.resolveAutomaticQuotePromotions({ promoDataPort: f.promotions.createPostgresCommercePromoDataPort(f.runtime),
      request: { mode: "subscription", promoCodes: [], lines: [], acquisitionCapability: capability },
      options: { clientId, pricingPolicy: { offerPolicyVersion: "commerce.offer-policy.v2", promotionEngineVersion: "promotion-engine.v2" } },
      regionCode: "ZZ", atTime: new Date().toISOString(), referenceProductMinor: 1000, subtotalGrossMinor: 1000, shippingGrossMinor: 0 }))
      .rejects.toMatchObject({ reason: "acquisition_terms_capability_required" });
  }
  const incompatible = await f.request(id);
  incompatible.quoteSnapshot.quote.context.pricingPolicy = { offerPolicyVersion: "commerce.offer-policy.v2", promotionEngineVersion: "promotion-engine.v1" };
  await refused(() => f.port().createOrderDraft(incompatible, { clientId }), { reason: "acquisition_terms_v2_required" });
  expect(await f.effects()).toEqual(before);
});

it("refuses equal-money changed second promises, source revisions, omitted grants and paused definitions", async () => {
  const id = await f.promotion(), clientId = await f.client(), input = await f.request(id);
  await f.owner.query("UPDATE public.commerce_promotion_definitions SET definition=jsonb_set(definition,'{applies_to_payload,acquisitionTerms,delivery2DiscountBps}','1300') WHERE promotion_id=$1", [id]);
  await refused(() => f.port().createOrderDraft(input, { clientId }), { message: "acquisition_terms_changed" });
  await f.owner.query("UPDATE public.commerce_promotion_definitions SET definition=jsonb_set($2::jsonb,'{applies_to_payload,acquisitionTerms,revision}','\"demo-revised\"') WHERE promotion_id=$1", [id, configured(id)]);
  await refused(() => f.port().createOrderDraft(input, { clientId }), { message: "acquisition_terms_changed" });
  await f.owner.query("UPDATE public.commerce_promotion_definitions SET definition=$2 WHERE promotion_id=$1", [id, configured(id)]);
  for (const window of [{ valid_from: "2100-01-01T00:00:00.000Z" }, { valid_to: "2021-01-01T00:00:00.000Z" }]) {
    await f.owner.query("UPDATE public.commerce_promotion_definitions SET definition=$2 WHERE promotion_id=$1", [id, { ...configured(id), ...window }]);
    await refused(() => f.port().createOrderDraft(input, { clientId }), { reason: "acquisition_terms_not_effective" });
  }
  await f.owner.query("UPDATE public.commerce_promotion_definitions SET definition=$2 WHERE promotion_id=$1", [id, configured(id)]);
  const withoutOffer = await f.request(id, false);
  await refused(() => f.port().createOrderDraft(withoutOffer, { clientId }), { message: "acquisition_terms_changed" });
  await f.owner.query("UPDATE public.commerce_promotion_definitions SET active=false WHERE promotion_id=$1", [id]);
  await refused(() => f.port().createOrderDraft(input, { clientId }), { reason: "acquisition_terms_not_effective" });
});

it("retains paid-family ordinary admission for a new alias, rejects stale grant/marker, and matches uppercase UUIDs", async () => {
  const id = await f.promotion(), key = `paid${randomUUID()}`, base = await f.client(`${key}@example.invalid`);
  await addPaidSubscription(f, base);
  const alias = await f.client(`${key}+new@example.invalid`, "2026-01-01T00:00:00Z", "ab127300-abcd-4123-8123-000000000007");
  expect(await f.eligibility().resolve(`${key}+new@example.invalid`)).toMatchObject({ clientId: alias, matchKind: "exact" });
  expect(await f.eligibility().hasPaidSubscription(alias.toUpperCase())).toBe(true);
  expect(await f.eligibility().hasPaidSubscription((await f.client()).toUpperCase())).toBe(false);
  const input = await f.request(id, false);
  delete input.quoteSnapshot.quote.context.acquisitionCapability;
  delete input.quoteSnapshot.quote.context.pricingPolicy;
  const result = await f.port().createOrderDraft(input, { clientId: alias.toUpperCase() });
  expect((await f.runtime.query("SELECT client_id::text FROM public.commerce_orders WHERE id=$1::uuid", [result.orderDraft.orderId.slice(6)])).rows).toEqual([{ client_id: alias }]);
  const stale = await f.request(id); stale.quoteSnapshot.quote.context.acquisitionTerms = { ...configured(id).applies_to_payload.acquisitionTerms as object, revision: "stale" };
  await refused(() => f.port().createOrderDraft(stale, { clientId: alias.toUpperCase() }), { message: "acquisition_terms_changed" });
  for (const semantic of [false, true]) {
    const grant = await f.request(id);
    delete grant.quoteSnapshot.quote.context.acquisitionTerms;
    if (semantic) grant.quoteSnapshot.quote.discounts[0] = { ...grant.quoteSnapshot.quote.discounts[0],
      promotionId: "retired-acquisition", reasonCode: "configured_acquisition" };
    await refused(() => f.port().createOrderDraft(grant, { clientId: alias.toUpperCase() }), { message: "acquisition_terms_changed" });
  }
  const marker = await f.request(id, false); marker.quoteSnapshot.quote.context.starterPack = { delivery2: { discountBps: 350 } };
  await refused(() => f.port().createOrderDraft(marker, { clientId: alias }), { message: "acquisition_terms_changed" });
});

it("rolls back the complete graph when persistence refuses stale catalogue money after admission", async () => {
  const id = await f.promotion(), clientId = await f.client(), input = await f.request(id), quote = input.quoteSnapshot.quote;
  quote.lines[0].unitPriceGross.amountMinor++;
  quote.lines[0].lineSubtotalGross.amountMinor++;
  quote.lines[0].tax.grossAmount.amountMinor++;
  quote.lines[0].tax.netAmount.amountMinor++;
  quote.subtotalGross.amountMinor++; quote.totalGross.amountMinor++; quote.netTotal.amountMinor++;
  await refused(() => f.port().createOrderDraft(input, { clientId }), { name: "CommerceOrderDraftPriceChangedError" });
});

async function blockedBy(pid: number | null, waiter: number | null = null) {
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    if ((await f.owner.query("SELECT EXISTS(SELECT FROM pg_stat_activity WHERE wait_event_type='Lock' AND ($2::integer IS NULL OR pid=$2) AND ($1::integer IS NULL OR pg_blocking_pids(pid) @> ARRAY[$1]::integer[])) AS blocked", [pid, waiter])).rows[0].blocked) return true;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  return false;
}

it("holds the definition row lock through the actual draft and commit on one runtime connection", async () => {
  const id = await f.promotion(), clientId = await f.client(), input = await f.request(id);
  let writer: Promise<unknown> | undefined, holderPid = 0;
  let retry: Promise<{ value: unknown } | { error: unknown }> | undefined, retryPid = 0;
  let connected: () => void = () => undefined;
  const retryConnected = new Promise<void>(resolve => { connected = resolve; });
  const retryPort = f.checkout.createPostgresAcquisitionCheckoutPersistence({ async connect() {
    const db = await f.runtime.connect(); retryPid = (await db.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
    connected(); return db;
  } }, { regionCode: "ZZ", financialPolicy: policy, isAcquisitionDiscount: () => false });
  const observed: string[] = [];
  const port = f.checkout.createPostgresAcquisitionCheckoutPersistence({ async connect() {
    const db = await f.runtime.connect(); holderPid = (await db.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
    return { release: () => db.release(), async query(sql, values) {
      observed.push(sql);
      const result = await db.query(sql, values);
      if (sql.includes("commerce_create_promoted_order_draft_with_outbox")) {
        writer = f.owner.query("UPDATE public.commerce_promotion_definitions SET active=false WHERE promotion_id=$1", [id]);
        expect(await blockedBy(holderPid)).toBe(true);
        retry = retryPort.createOrderDraft(input, { clientId }).then(value => ({ value }), error => ({ error }));
        await retryConnected;
        expect(await blockedBy(null, retryPid)).toBe(true);
      }
      return result;
    } };
  } }, { regionCode: "ZZ", financialPolicy: policy, isAcquisitionDiscount: () => false });
  const result = await port.createOrderDraft(input, { clientId });
  await writer;
  expect(await retry).toMatchObject({ value: { orderDraft: { orderId: result.orderDraft.orderId, replayed: true } } });
  expect(observed.at(-1)).toBe("COMMIT");
  expect(result.orderDraft.replayed).toBe(false);
  // Replay precedes current offer checks, including after a process-equivalent new factory.
  expect(await f.port().createOrderDraft({ ...input, idempotencyKey: ` ${input.idempotencyKey} ` }, { clientId: clientId.toUpperCase() }))
    .toMatchObject({ orderDraft: { orderId: result.orderDraft.orderId, replayed: true } });
  const restart = join(f.consumer, "restart.mjs");
  writeFileSync(restart, `import {readFileSync} from 'node:fs'; import {Pool} from 'pg';
import {createPostgresAcquisitionCheckoutPersistence} from '@openlup/platform/commerce/server/native-checkout';
const input=JSON.parse(readFileSync(0,'utf8')),db=new Pool({connectionString:input.url});
try {console.log(JSON.stringify(await createPostgresAcquisitionCheckoutPersistence(db,{regionCode:'ZZ',financialPolicy:{},isAcquisitionDiscount:()=>false}).createOrderDraft(input.request,{clientId:input.clientId})));}
finally {await db.end();}`);
  const replay = JSON.parse(execFileSync(process.execPath, [restart], { cwd: f.consumer, encoding: "utf8", timeout: 15_000,
    input: JSON.stringify({ url: f.runtimeUrl, request: input, clientId: clientId.toUpperCase() }) }));
  expect(replay).toMatchObject({ orderDraft: { orderId: result.orderDraft.orderId, replayed: true } });
  const changed = structuredClone(input); changed.quoteSnapshot.quote.context.cadenceDays = 42;
  await refused(() => f.port().createOrderDraft(changed, { clientId }), { name: "CommerceOrderDraftConflictError" });
});

it("waits behind an updating owner connection, then refuses the stale promise without a partial graph", async () => {
  const id = await f.promotion(), clientId = await f.client(), input = await f.request(id), owner = await f.owner.connect();
  let pending: Promise<unknown> | undefined;
  const before = await f.effects();
  try {
    await owner.query("BEGIN");
    const pid = (await owner.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
    await owner.query("UPDATE public.commerce_promotion_definitions SET definition=jsonb_set(definition,'{applies_to_payload,acquisitionTerms,delivery2DiscountBps}','1400') WHERE promotion_id=$1", [id]);
    pending = f.port().createOrderDraft(input, { clientId }).then(value => ({ value }), error => ({ error }));
    expect(await blockedBy(pid)).toBe(true);
    await owner.query("COMMIT");
    expect(await pending).toMatchObject({ error: { message: "acquisition_terms_changed" } });
    expect(await f.effects()).toEqual(before);
  } finally { await owner.query("ROLLBACK"); owner.release(); if (pending) await pending; }
});

it("routes mounted checkout through the acquisition adapter without a lower persistence fallback", () => {
  const walk = (directory: string): string[] => readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const path = join(directory, entry.name);
    return entry.isDirectory() ? walk(path) : /\.tsx?$/.test(path) && !/\.(test|spec)\./.test(path) ? [path] : [];
  });
  const callers: { path: string; factory: string; owner: string | undefined }[] = [];
  const persistenceFactories = new Set(["createPostgresNativeCheckoutPersistence", "createPostgresCommerceOrderJourneyPorts", "nativeCheckoutPersistence"]);
  for (const path of ["api", "mcp", "server", "src", "examples", "packages/core/src", "packages/outbox/src", "packages/platform/src"].flatMap(walk)) {
    const text = readFileSync(path, "utf8");
    if (![...persistenceFactories].some(factory => text.includes(factory))) continue;
    const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
    const visit = (node: ts.Node) => {
      if (ts.isCallExpression(node)) {
        const expression = node.expression;
        const factory = ts.isIdentifier(expression) ? expression.text : ts.isPropertyAccessExpression(expression) ? expression.name.text : "";
        if (persistenceFactories.has(factory)) {
          let parent: ts.Node | undefined = node.parent;
          while (parent && !ts.isFunctionDeclaration(parent)) parent = parent.parent;
          callers.push({ path, factory, owner: parent && ts.isFunctionDeclaration(parent) ? parent.name?.text : undefined });
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  expect(callers).toEqual(["createPostgresNativeCheckoutPersistence", "createPostgresAcquisitionCheckoutPersistence"].map(owner => ({
    path: "packages/platform/src/commerce/server/native-checkout/index.ts", factory: "nativeCheckoutPersistence", owner,
  })));
  const host = "examples/neutral-store/host/purchase-composition.ts";
  const source = ts.createSourceFile(host, readFileSync(host, "utf8"), ts.ScriptTarget.Latest, true);
  const declarations = new Map<string, ts.Expression>();
  const drafts: ts.CallExpression[] = [];
  const inspect = (node: ts.Node) => {
    if (ts.isVariableDeclaration(node) && node.initializer) declarations.set(node.name.getText(source), node.initializer);
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)
      && node.expression.name.text === "createOrderDraft") drafts.push(node);
    ts.forEachChild(node, inspect);
  };
  inspect(source);
  expect(declarations.get("quoteSnapshot")?.getText(source)).toBe("observed.snapshot");
  expect(declarations.get("drafts")?.getText(source)).toMatch(/^predecessors\.checkout\(\{ async connect\(\)/);
  expect(drafts).toHaveLength(1);
  expect(drafts[0]!.expression.getText(source)).toBe("drafts.createOrderDraft");
  expect(drafts[0]!.arguments[0]!.getText(source)).toBe("{ idempotencyKey: key, quoteSnapshot }");
  const binding = readFileSync("examples/neutral-store/host/acquisition-predecessors.ts", "utf8");
  expect(binding).toContain("createPostgresAcquisitionCheckoutPersistence");
  expect(binding).toContain("starter_acquisition_admission_binding_required");
});
