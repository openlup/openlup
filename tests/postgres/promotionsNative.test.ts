/** Native read, lifecycle and approved schedule; no code resolver or mounted acceptance parity claim. */
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { Pool, type PoolClient } from "pg";
import { evaluatePromos } from "@openlup/core/promo";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createPostgresPromotionSchedule, createPostgresCommercePromoDataPort, createPostgresPromotionClaimSweepPort, createPostgresQuoteCustomerEligibility, PROMOTIONS_MIGRATIONS } from "@openlup/platform/promotions";
import { createPostgresMigrationRunner } from "../../server/adapters/postgres/migrationRunner.js";
import { closePostgres, postgresSetupTimeoutMs, postgresTeardownTimeoutMs, dockerAvailable, runPostgresContainer, waitForPostgresTcpReady, type PostgresContainer } from "../helpers/postgresContainer.js";

let container: PostgresContainer | undefined, pool: Pool;
const customer = "c5000000-0000-4000-8000-000000000001";
const at = "2026-10-20T12:00:00.000Z", before = "2026-10-20T10:00:00.000Z";
const sweepInput = { now: at, limit: 1, claimLeaseMinutes: 15, graceMinutes: 5 };
const manifest = JSON.parse(readFileSync("config/platform-migration-manifest.json", "utf8"));
const runner = () => createPostgresMigrationRunner({ connectionString: container!.connectionString }, { poolFactory: () => pool });
const definition = (id: string, status = "active") => ({ id, status, code: null, name: "Example discount", trigger_type: "automatic", discount_type: "percentage", discount_value: 10, applies_to_kind: "order_total", applies_to_payload: {}, stacking_rule: "exclusive", eligibility: {}, valid_from: "2026-01-01T00:00:00Z", valid_to: null, region_availability: ["ZZ"], redemption_limit_global: null, redemption_limit_per_customer: null });
const executor = (db: Pool | PoolClient) => ({ query: (sql: string, values?: readonly unknown[]) => db.query(sql, values ? [...values] : undefined) });
const read = () => createPostgresCommercePromoDataPort(executor(pool));
const sweep = () => createPostgresPromotionClaimSweepPort(executor(pool));
// Assembled so that synthetic mailbox fixtures never appear as literal addresses.
const mail = (local: string, domain: string) => [local, domain].join("@");
async function snapshot() {
  const result: Record<string, unknown> = {};
  for (const table of ["commerce_orders", "commerce_order_items", "commerce_order_adjustments", "commerce_promotion_claims", "commerce_promotion_claim_events", "commerce_order_draft_receipts", "outbox_events"])
    result[table] = (await pool.query(`SELECT to_jsonb(t) AS row FROM public.${table} t ORDER BY to_jsonb(t)::text`)).rows;
  return result;
}
async function draft(key: string, expires = "2026-10-20T11:00:00.000Z") {
  const order = randomUUID();
  const db = await pool.connect();
  try {
  await db.query("BEGIN");
  await db.query("INSERT INTO public.commerce_orders(id,client_id,currency_code,total_amount_minor,created_at) VALUES ($1,$2,'XXX',900,$3)", [order, customer, before]);
  await db.query("INSERT INTO public.commerce_order_items(order_id,line_ordinal,quantity,unit_amount_minor,line_amount_minor) VALUES ($1,1,1,900,900)", [order]);
  const adjustment = (await db.query("INSERT INTO public.commerce_order_adjustments(order_id,kind,scope,amount_minor,promotion_id,definition_fingerprint) SELECT $1,'promotion_discount','order_total',100,promotion_id,definition_fingerprint FROM public.commerce_promotion_definitions WHERE promotion_id='example' RETURNING id", [order])).rows[0].id;
  await db.query("INSERT INTO public.commerce_promotion_claims(promotion_id,definition_fingerprint,adjustment_id,order_id,client_id,amount_off_minor,reserved_at,expires_at) SELECT promotion_id,definition_fingerprint,$1,$2,$3,100,$4,$5 FROM public.commerce_promotion_definitions WHERE promotion_id='example'", [adjustment, order, customer, before, expires]);
  await db.query("INSERT INTO public.commerce_order_draft_receipts(idempotency_key,request_fingerprint,order_id,response_payload) VALUES ($1,$2,$3,'{}')", [key, "a".repeat(32), order]);
  await db.query("INSERT INTO public.outbox_events(aggregate_type,aggregate_id,event_type,idempotency_key,payload) VALUES ('commerce_order',$1,'commerce.order_draft.created',$2,'{}')", [order, key]);
  await db.query("COMMIT");
  } catch (error) { await db.query("ROLLBACK"); throw error; } finally { db.release(); }
  return order;
}
async function promotedDraft(promotionId: string, clientId: string) {
  const money = (amountMinor: number) => ({ amountMinor, currency: "XXX" });
  const quote = { currency: "XXX", taxIncluded: true, lines: [{ sku: "PROMO-LIMIT-SKU", productSlug: "promo-limit-prod", quantity: 1, unitPriceGross: money(1000), lineSubtotalGross: money(1000), tax: { included: true, country: "ZZ", category: "standard", vatRateBps: 0, legalBasis: "Synthetic", netAmount: money(1000), vatAmount: money(0), grossAmount: money(1000) } }], discounts: [{ promotionId, name: "Limited", amountOffMinor: 100, appliesTo: "order_total", source: "automatic" }], context: { mode: "one_time", cadenceDays: null, promoCodes: [] }, subtotalGross: money(1000), discountTotalGross: money(100), shippingGross: money(0), shippingDiscountGross: money(0), totalGross: money(900), netTotal: money(900), taxTotal: money(0) };
  const draftSnapshot = { contractVersion: "commerce.v0", source: "commerce.order_draft.bff.v0", status: "draft", paymentStatus: "not_started", currency: "XXX", taxIncluded: true, lines: quote.lines, discounts: quote.discounts, context: quote.context, totals: { subtotalGross: quote.subtotalGross, discountTotalGross: quote.discountTotalGross, shippingGross: quote.shippingGross, shippingDiscountGross: quote.shippingDiscountGross, totalGross: quote.totalGross, netTotal: quote.netTotal, taxTotal: quote.taxTotal } };
  return pool.query("SELECT public.commerce_create_promoted_order_draft_with_outbox($1,$2::jsonb,$3::jsonb,$4::uuid)", [`promoted:${randomUUID()}`, JSON.stringify({ contractVersion: "commerce.v0", quote }), JSON.stringify(draftSnapshot), clientId]);
}
/** Reserves one active claim for `clientId` against `promotionId`. */
async function reserveClaim(promotionId: string, clientId: string) {
  const order = randomUUID();
  const tx = await pool.connect();
  try {
    await tx.query("BEGIN");
    await tx.query("INSERT INTO public.commerce_orders(id,client_id,currency_code,total_amount_minor) VALUES ($1,$2,'XXX',900)", [order, clientId]);
    await tx.query("INSERT INTO public.commerce_order_items(order_id,line_ordinal,quantity,unit_amount_minor,line_amount_minor) VALUES ($1,1,1,900,900)", [order]);
    const adjustment = (await tx.query("INSERT INTO public.commerce_order_adjustments(order_id,kind,scope,amount_minor,promotion_id,definition_fingerprint) SELECT $1,'promotion_discount','order_total',100,promotion_id,definition_fingerprint FROM public.commerce_promotion_definitions WHERE promotion_id=$2 RETURNING id", [order, promotionId])).rows[0].id;
    await tx.query("INSERT INTO public.commerce_promotion_claims(promotion_id,definition_fingerprint,adjustment_id,order_id,client_id,amount_off_minor,reserved_at,expires_at) SELECT promotion_id,definition_fingerprint,$1,$2,$3,100,now(),now()+interval '1 hour' FROM public.commerce_promotion_definitions WHERE promotion_id=$4", [adjustment, order, clientId, promotionId]);
    await tx.query("COMMIT");
  } catch (error) { await tx.query("ROLLBACK"); throw error; } finally { tx.release(); }
  return order;
}
beforeAll(async () => {
  if (!await dockerAvailable()) throw new Error("Promotions native proof requires real PostgreSQL");
  container = await runPostgresContainer({ name: `promotions-native-${process.pid}`, password: "synthetic-conformance" });
  if (!await waitForPostgresTcpReady(container.connectionString)) throw new Error("Promotions PostgreSQL unavailable");
  pool = new Pool({ connectionString: container.connectionString });
  await runner().apply();
  await pool.query("INSERT INTO public.clients(id,email) VALUES ($1,'customer@example.invalid')", [customer]);
  for (const [id, status, active] of [["example", "active", true], ["inactive", "active", false], ["paused", "paused", true]] as const)
    await pool.query("INSERT INTO public.commerce_promotion_definitions(promotion_id,definition,active) VALUES ($1,$2,$3)", [id, definition(id, status), active]);
}, postgresSetupTimeoutMs);
afterAll(async () => { await closePostgres(container, pool); }, postgresTeardownTimeoutMs);

it("installs the complete canonical chain, validates 47/48 projections and replays with no pending work", async () => {
  expect(PROMOTIONS_MIGRATIONS.map(unit => unit.position)).toEqual([47, 48]);
  for (const unit of PROMOTIONS_MIGRATIONS) {
    const bytes = readFileSync(unit.catalogPath);
    expect(readFileSync(unit.url)).toEqual(bytes);
    expect(createHash("sha256").update(bytes).digest("hex")).toBe(unit.sha256);
    expect([manifest.baseline, ...manifest.forward][unit.position]).toEqual({ file: unit.catalogPath, sha256: unit.sha256 });
  }
  const history = (await pool.query("SELECT * FROM public.platform_schema_migrations ORDER BY position")).rows;
  expect(history.map(({ catalog_path, sha256, position }) => ({ file: catalog_path, sha256, position }))).toEqual([manifest.baseline, ...manifest.forward].map((unit: { file: string; sha256: string }, position: number) => ({ ...unit, position })));
  await runner().apply();
  expect((await runner().status()).pending).toEqual([]);
  expect((await pool.query("SELECT * FROM public.platform_schema_migrations ORDER BY position")).rows).toEqual(history);
  expect((await pool.query("SELECT convalidated FROM pg_constraint WHERE conname IN ('commerce_order_items_promoted_allocation_check','commerce_order_draft_receipts_invalidation_check')")).rows).toEqual([{ convalidated: true }, { convalidated: true }]);
});
it("reads active evaluator rows, paid/redemption counts and conservative device evidence without durable writes", async () => {
  const order = await draft("read-lifecycle");
  await pool.query("UPDATE public.commerce_orders SET status='paid',paid_at=$2 WHERE id=$1", [order, at]);
  // Repeating the terminal transition creates no second claim event.
  await pool.query("UPDATE public.commerce_orders SET status='paid' WHERE id=$1", [order]);
  const subscription = randomUUID(), cycle = randomUUID(), subscriptionOrder = await draft("read-subscription");
  await pool.query("INSERT INTO public.subscriptions(id,client_id,cadence_days,next_cycle_at) VALUES ($1,$2,28,$3)", [subscription, customer, at]);
  await pool.query("INSERT INTO public.subscription_cycles(id,subscription_id,scheduled_at) VALUES ($1,$2,$3)", [cycle, subscription, at]);
  await pool.query("UPDATE public.commerce_orders SET status='paid',subscription_cycle_id=$2,paid_at=$3 WHERE id=$1", [subscriptionOrder, cycle, at]);
  const initial = await snapshot();
  const candidates = await read().listActivePromotions();
  expect(candidates).toEqual([definition("example")]);
  expect(evaluatePromos({ candidates, now: at, cart: { region_code: "ZZ", cart_mode: "one_time", cart_subtotal_minor: 10000, shipping_amount_minor: 500, client_orders_count: await read().countPaidOrders(customer), applied_codes: [] } })).toMatchObject([{ promotion_id: "example", amount_off_minor: 1000 }]);
  expect(await read().countPaidOrders(customer)).toBe(2);
  expect(await read().countPaidOrdersByMode(customer)).toEqual({ oneTime: 1, subscription: 1 });
  expect(await read().redemptionCounts(customer)).toEqual(new Map([["example", { global: 2, perCustomer: 2 }]]));
  expect(await read().redemptionCounts(null)).toEqual(new Map([["example", { global: 2, perCustomer: 0 }]]));
  expect(await read().deviceFirstOrderRedeemed("visitor")).toBe(false);
  expect(await read().deviceFirstOrderRedeemed(" ")).toBe(false);
  expect(await snapshot()).toEqual(initial);
  expect((await pool.query("SELECT transition FROM public.commerce_promotion_claim_events")).rows).toEqual([{ transition: "redeemed" }, { transition: "redeemed" }]);
});
it("bounds sweep, releases claims, fences receipts/outbox, preserves money and makes replay inert", async () => {
  const orders = [await draft("sweep-first"), await draft("sweep-second")];
  const money = (await pool.query("SELECT * FROM public.commerce_order_adjustments ORDER BY id")).rows;
  expect(await sweep().sweep(sweepInput)).toEqual({ checked: 1, cancelled: 1, skipped: 0 });
  expect((await pool.query("SELECT status FROM public.commerce_orders WHERE id=ANY($1) ORDER BY status", [orders])).rows).toEqual([{ status: "cancelled" }, { status: "pending_payment" }]);
  expect(await sweep().sweep(sweepInput)).toEqual({ checked: 1, cancelled: 1, skipped: 0 });
  const terminal = await snapshot();
  expect(await sweep().sweep(sweepInput)).toEqual({ checked: 0, cancelled: 0, skipped: 0 });
  expect(await snapshot()).toEqual(terminal);
  expect((await pool.query("SELECT * FROM public.commerce_order_adjustments ORDER BY id")).rows).toEqual(money);
  expect((await pool.query("SELECT status,release_reason FROM public.commerce_promotion_claims WHERE order_id=ANY($1)", [orders])).rows).toEqual(orders.map(() => ({ status: "released", release_reason: "order_cancelled" })));
  expect((await pool.query("SELECT invalidation_reason,invalidated_at IS NOT NULL AS fenced FROM public.commerce_order_draft_receipts WHERE order_id=ANY($1)", [orders])).rows).toEqual(orders.map(() => ({ invalidation_reason: "stale_promotion_claim", fenced: true })));
  expect((await pool.query("SELECT processed_at IS NOT NULL AS terminal,metadata->>'terminalReason' AS reason FROM public.outbox_events WHERE aggregate_id=ANY($1)", [orders])).rows).toEqual(orders.map(() => ({ terminal: true, reason: "stale_promotion_claim" })));
  for (const limit of [0, 201]) await expect(sweep().sweep({ ...sweepInput, limit })).rejects.toMatchObject({ code: "22023", message: "promotion_claim_sweep_invalid_input" });
});
it("skips locked orders and settlement work without consuming claims", async () => {
  const locked = await draft("sweep-locked"), settling = await draft("sweep-settling");
  await pool.query("INSERT INTO public.commerce_settlement_intents(order_id,channel_key,amount_minor,currency_code,open_idempotency_key) VALUES ($1,'synthetic',900,'XXX','settling-key')", [settling]);
  const client = await pool.connect();
  try {
    await client.query("BEGIN"); await client.query("SELECT 1 FROM public.commerce_orders WHERE id=$1 FOR UPDATE", [locked]);
    expect(await sweep().sweep({ ...sweepInput, limit: 2 })).toEqual({ checked: 1, cancelled: 0, skipped: 1 });
    expect((await pool.query("SELECT status FROM public.commerce_promotion_claims WHERE order_id=ANY($1)", [[locked, settling]])).rows).toEqual([{ status: "reserved" }, { status: "reserved" }]);
  } finally { await client.query("ROLLBACK"); client.release(); }
  expect(await sweep().sweep({ ...sweepInput, limit: 2 })).toEqual({ checked: 2, cancelled: 1, skipped: 1 });
  await pool.query("UPDATE public.commerce_orders SET status='cancelled' WHERE id=$1", [settling]);
});
it("denies unauthorized roles and admits only explicit invoker read grants", async () => {
  await pool.query("CREATE ROLE promotions_reader NOLOGIN; CREATE ROLE promotions_denied NOLOGIN");
  const client = await pool.connect();
  try {
    await client.query("SET ROLE promotions_denied");
    for (const operation of [() => createPostgresCommercePromoDataPort(executor(client)).listActivePromotions(), () => createPostgresPromotionClaimSweepPort(executor(client)).sweep(sweepInput), () => client.query("SELECT * FROM public.commerce_promotion_claims"), () => client.query("INSERT INTO public.commerce_promotion_definitions(promotion_id,definition) VALUES ('denied','{}')")])
      await expect(operation()).rejects.toMatchObject({ code: "42501" });
    await client.query("RESET ROLE");
    await client.query("GRANT EXECUTE ON FUNCTION public.commerce_promotion_active_definitions() TO promotions_reader");
    await client.query("SET ROLE promotions_reader");
    // Invoker rights still require the relation grant; execute alone is insufficient.
    await expect(createPostgresCommercePromoDataPort(executor(client)).listActivePromotions()).rejects.toMatchObject({ code: "42501" });
    await client.query("RESET ROLE");
    await client.query("GRANT SELECT ON public.commerce_promotion_definitions TO promotions_reader");
    await client.query("SET ROLE promotions_reader");
    expect(await createPostgresCommercePromoDataPort(executor(client)).listActivePromotions()).toEqual([definition("example")]);
    await expect(createPostgresPromotionClaimSweepPort(executor(client)).sweep(sweepInput)).rejects.toMatchObject({ code: "42501" });
    await expect(client.query("UPDATE public.commerce_promotion_definitions SET active=false")).rejects.toMatchObject({ code: "42501" });
    await expect(client.query("SELECT public.commerce_create_promoted_order_draft_with_outbox('denied','{}','[]',NULL)")).rejects.toMatchObject({ code: "42501" });
    await client.query("RESET ROLE");
    const surfaces = ["commerce_promotion_definitions", "commerce_order_adjustments", "commerce_promotion_claims", "commerce_promotion_claim_events"];
    expect((await client.query("SELECT c.relname FROM pg_class c, LATERAL aclexplode(COALESCE(c.relacl,acldefault('r',c.relowner))) a WHERE c.relnamespace='public'::regnamespace AND c.relname=ANY($1) AND a.grantee=0", [surfaces])).rows).toEqual([]);
  } finally { await client.query("RESET ROLE"); client.release(); }
});

it("counts canonical plus-address families and active unexpired reservations, ignoring expired holds", async () => {
  const baseClient = randomUUID(), aliasClient = randomUUID();
  await pool.query("INSERT INTO public.clients(id,email) VALUES ($1,'promo-family@example.invalid'),($2,'promo-family+alias@example.invalid')", [baseClient, aliasClient]);
  const skuId = randomUUID(), priceListId = randomUUID();
  await pool.query("INSERT INTO public.catalog_products(id,slug,name) VALUES ($1,'promo-limit-prod','Promo limit prod')", [skuId]);
  await pool.query("INSERT INTO public.catalog_skus(id,product_id,sku,title,sellable_standalone) VALUES ($1,$1,'PROMO-LIMIT-SKU','Promo limit SKU',true)", [skuId]);
  await pool.query("INSERT INTO public.price_lists(id,name,region_code,currency) VALUES ($1,'Promo limit list','ZZ','XXX')", [priceListId]);
  await pool.query("INSERT INTO public.price_entries(price_list_id,variant_id,mode,unit_price_minor) VALUES ($1,$2,'any',1000)", [priceListId, skuId]);
  const limitedId = "limited-family-promo";
  await pool.query("INSERT INTO public.commerce_promotion_definitions(promotion_id,definition,active) VALUES ($1,$2,true)",
    [limitedId, { ...definition(limitedId, "active"), redemption_limit_global: 2, redemption_limit_per_customer: 1 }]);
  const baseOrder = randomUUID(), expOrder = randomUUID();
  const tx = await pool.connect();
  try {
    await tx.query("BEGIN");
    await tx.query("INSERT INTO public.commerce_orders(id,client_id,currency_code,total_amount_minor) VALUES ($1,$2,'XXX',900),($3,$2,'XXX',900)", [baseOrder, baseClient, expOrder]);
    await tx.query("INSERT INTO public.commerce_order_items(order_id,line_ordinal,quantity,unit_amount_minor,line_amount_minor) VALUES ($1,1,1,900,900),($2,1,1,900,900)", [baseOrder, expOrder]);
    const adj1 = (await tx.query("INSERT INTO public.commerce_order_adjustments(order_id,kind,scope,amount_minor,promotion_id,definition_fingerprint) SELECT $1,'promotion_discount','order_total',100,promotion_id,definition_fingerprint FROM public.commerce_promotion_definitions WHERE promotion_id=$2 RETURNING id", [baseOrder, limitedId])).rows[0].id;
    const adj2 = (await tx.query("INSERT INTO public.commerce_order_adjustments(order_id,kind,scope,amount_minor,promotion_id,definition_fingerprint) SELECT $1,'promotion_discount','order_total',100,promotion_id,definition_fingerprint FROM public.commerce_promotion_definitions WHERE promotion_id=$2 RETURNING id", [expOrder, limitedId])).rows[0].id;
    // One active unexpired reservation on baseClient, one expired reservation on baseClient.
    await tx.query("INSERT INTO public.commerce_promotion_claims(promotion_id,definition_fingerprint,adjustment_id,order_id,client_id,amount_off_minor,reserved_at,expires_at) SELECT promotion_id,definition_fingerprint,$1,$2,$3,100,now(),now()+interval '1 hour' FROM public.commerce_promotion_definitions WHERE promotion_id=$4", [adj1, baseOrder, baseClient, limitedId]);
    await tx.query("INSERT INTO public.commerce_promotion_claims(promotion_id,definition_fingerprint,adjustment_id,order_id,client_id,amount_off_minor,reserved_at,expires_at) SELECT promotion_id,definition_fingerprint,$1,$2,$3,100,now()-interval '2 hours',now()-interval '1 hour' FROM public.commerce_promotion_definitions WHERE promotion_id=$4", [adj2, expOrder, baseClient, limitedId]);
    await tx.query("COMMIT");
  } catch (error) { await tx.query("ROLLBACK"); throw error; } finally { tx.release(); }
  const counts = await read().redemptionCounts(aliasClient);
  expect(counts.get(limitedId)).toEqual({ global: 1, perCustomer: 0 });
  await expect(promotedDraft(limitedId, aliasClient))
    .rejects.toMatchObject({ code: "40001", message: "commerce_promotion_customer_limit_reached" });
  await pool.query("UPDATE public.commerce_orders SET status='paid',paid_at=$2 WHERE id=$1", [baseOrder, at]);
  expect((await read().redemptionCounts(aliasClient)).get(limitedId)).toEqual({ global: 1, perCustomer: 1 });
});

// Expected values follow the managed definition in
// supabase/migrations/20261219090000_security_managed_closure_and_recovery.sql.
const canonicalCases: ReadonlyArray<readonly [string | null, string | null]> = [
  [mail("A.l.i.c.e+x", "googlemail.com"), mail("alice", "gmail.com")],
  [mail("  Alice.Smith+promo1", "Googlemail.com "), mail("alicesmith", "gmail.com")],
  [mail("a.b+tag", "GMAIL.com"), mail("ab", "gmail.com")],
  [mail(".", "gmail.com"), mail("", "gmail.com")],
  [mail("a.b", "gmail.com.example"), mail("a.b", "gmail.com.example")],
  [mail("a.b", "example.com"), mail("a.b", "example.com")],
  [mail("ab", "example.com"), mail("ab", "example.com")],
  [mail("first+tag", "corp.example"), mail("first", "corp.example")],
  [mail("Bob+tag", "Example.COM"), mail("bob", "example.com")],
  [mail("a+b+c", "example.com"), mail("a", "example.com")],
  [mail("x+t", mail("y", "example.com")), mail("x", mail("y", "example.com"))],
  [mail("+tag", "example.com"), mail("", "example.com")],
  [mail("", "example.com"), mail("", "example.com")],
  ["no-at-sign", "no-at-sign"],
  ["  MiXeD  ", "mixed"],
  ["\t", "\t"],
  ["", null],
  ["   ", null],
  [null, null],
];

it("canonicalizes customer email with the managed rule, including Gmail dot folding and blank input", async () => {
  const managed = /CREATE OR REPLACE FUNCTION public\.commerce_canonical_customer_email\(p_email text\)[\s\S]*?\n\$\$;/u
    .exec(readFileSync("supabase/migrations/20261219090000_security_managed_closure_and_recovery.sql", "utf8"))?.[0];
  expect(managed).toBeDefined();
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("CREATE SCHEMA managed_parity");
    await client.query(managed!.replace("public.commerce_canonical_customer_email(", "managed_parity.commerce_canonical_customer_email("));
    const rows = (await client.query(
      "SELECT public.commerce_canonical_customer_email(input) AS native, managed_parity.commerce_canonical_customer_email(input) AS managed FROM unnest($1::text[]) WITH ORDINALITY AS t(input, n) ORDER BY n",
      [canonicalCases.map(([input]) => input)],
    )).rows;
    expect(rows).toEqual(canonicalCases.map(([, expected]) => ({ native: expected, managed: expected })));
  } finally { await client.query("ROLLBACK"); client.release(); }
  const attributes = (await pool.query("SELECT provolatile, proisstrict, proconfig FROM pg_proc WHERE oid='public.commerce_canonical_customer_email(text)'::regprocedure")).rows;
  expect(attributes).toEqual([{ provolatile: "i", proisstrict: true, proconfig: ["search_path=pg_catalog, pg_temp"] }]);
});

it("counts Gmail dot and Googlemail variants as one customer for per-customer limits", async () => {
  const dotted = randomUUID(), undotted = randomUUID(), promotionId = "mailbox-family-promo";
  await pool.query("INSERT INTO public.clients(id,email) VALUES ($1,$2)", [dotted, mail("family.member", "gmail.com")]);
  await pool.query("INSERT INTO public.clients(id,email) VALUES ($1,$2)", [undotted, mail("familymember", "googlemail.com")]);
  await pool.query("INSERT INTO public.commerce_promotion_definitions(promotion_id,definition,active) VALUES ($1,$2,true)",
    [promotionId, { ...definition(promotionId, "active"), redemption_limit_per_customer: 1 }]);
  const order = await reserveClaim(promotionId, dotted);
  await expect(promotedDraft(promotionId, undotted))
    .rejects.toMatchObject({ code: "40001", message: "commerce_promotion_customer_limit_reached" });
  await pool.query("UPDATE public.commerce_orders SET status='paid',paid_at=$2 WHERE id=$1", [order, at]);
  expect((await read().redemptionCounts(undotted)).get(promotionId)).toEqual({ global: 1, perCustomer: 1 });
  await expect(createPostgresQuoteCustomerEligibility(executor(pool)).resolve(mail(" Family.Member+promo", "GMAIL.com ")))
    .resolves.toEqual({ clientId: dotted, source: "resolved_client", matchKind: "plus_normalized" });
  // A plus tag that leaves no local part never resolves a shared family.
  await expect(createPostgresQuoteCustomerEligibility(executor(pool)).resolve(mail("+promo", "gmail.com")))
    .resolves.toEqual({ clientId: null, source: "anonymous", matchKind: null });
});

it("reviews a bounded promotion schedule and fences stale approvals, foreign or revoked replay and duplicate codes", async () => {
  const [actor, other] = [randomUUID(), randomUUID()] as const;
  for (const id of [actor, other]) {
    await pool.query("INSERT INTO public.platform_human_principals(principal_id,email) VALUES($1,$2)", [id, mail(id, "example.invalid")]);
    await pool.query(`INSERT INTO public.platform_human_memberships(principal_id,role,membership_state,membership_provenance,membership_accepted_at)
      VALUES($1,'admin','active','legacy',statement_timestamp())`, [id]);
  }
  const db = await pool.connect();
  const identify = (sub: string) => db.query("SELECT set_config('request.jwt.claims',$1,false)", [JSON.stringify({ sub, role: "authenticated" })]);
  const writer = createPostgresPromotionSchedule(executor(db));
  const price = "a".repeat(64), promotionId = randomUUID();
  const input = { promotionId, action: "schedule", validFrom: before, validTo: "2099-01-01T00:00:00.000Z" } as const;
  const withdrawal = { promotionId, action: "withdraw" } as const;
  const managed = async () => (await pool.query(`SELECT public.commerce_promotion_schedule_managed(promotion_id,revision,definition,active) AS ok
    FROM public.commerce_promotion_definitions WHERE promotion_id=$1`, [promotionId])).rows[0].ok;
  const installed = { ...definition(promotionId), promotion_engine_version: "promotion-engine.v2", benefit_lane: "product",
    benefit_kind: "target_percentage", benefit_value_bps: 1000, benefit_value_minor: null, v2_mirror_of: null,
    redemption_limit_per_customer: 1, eligibility: { first_subscription_purchase: true }, applies_to_payload: { cart_mode: "subscription",
      acquisitionTerms: { schemaVersion: "subscription-acquisition.v1", revision: "initial", delivery2DiscountBps: 500 } } };
  await pool.query("INSERT INTO public.commerce_promotion_definitions(promotion_id,definition,active) VALUES($1,$2,true)", [promotionId, installed]);
  try {
    await db.query("SET ROLE authenticated");
    await identify(actor);
    await expect(db.query("SELECT * FROM public.commerce_promotion_schedule_receipts")).rejects.toMatchObject({ code: "42501" });
    for (const endpoint of ["validFrom", "validTo"] as const) {
      for (const clock of ["24:00:00", "12:60:00", "23:59:60"]) {
        await expect(writer.preview({ ...input, [endpoint]: `2098-01-01T${clock}.000Z` }, price))
          .rejects.toThrow("promotion_schedule_invalid_window");
      }
    }
    const first = await writer.preview(input, price);
    expect(first).toMatchObject({ revision: 2, active: true, definition: { applies_to_payload: { acquisitionTerms: { revision: "window-v2" } } } });
    expect(await managed()).toBeNull();
    expect(await writer.replay(input, first.reviewKey)).toBeNull();
    await expect(writer.apply(input, "b".repeat(64), first.reviewKey)).rejects.toThrow("promotion_schedule_stale");
    const competing = await writer.preview(withdrawal, price);
    expect(await writer.apply(input, price, first.reviewKey)).toEqual(first);
    expect(await managed()).toBe(true);
    await expect(writer.apply(withdrawal, price, competing.reviewKey)).rejects.toThrow("promotion_schedule_stale");
    await expect(writer.replay(withdrawal, first.reviewKey)).rejects.toThrow("promotion_schedule_conflict");
    const stop = await writer.preview(withdrawal, price);
    const reschedule = await writer.preview(input, price);
    await pool.query(`UPDATE public.commerce_promotion_definitions SET definition=jsonb_set(
      definition,'{applies_to_payload,acquisitionTerms,delivery2DiscountBps}','600') WHERE promotion_id=$1`, [promotionId]);
    expect(await managed()).toBe(false);
    for (const [command, review] of [[input, reschedule], [withdrawal, stop]] as const) {
      await expect(writer.preview(command, price)).rejects.toThrow("promotion_schedule_unsupported");
      await expect(writer.apply(command, price, review.reviewKey)).rejects.toThrow("promotion_schedule_unsupported");
    }
    await pool.query("UPDATE public.commerce_promotion_definitions SET definition=$2 WHERE promotion_id=$1", [promotionId, first.definition]);
    expect(await writer.apply(withdrawal, price, stop.reviewKey)).toMatchObject({ active: false, revision: 3, definition: { status: "paused" } });
    expect(await managed()).toBe(true);
    expect(await writer.replay(input, first.reviewKey)).toEqual(first);
    expect(await writer.apply(input, price, first.reviewKey)).toEqual(first);
    expect((await pool.query("SELECT revision,active FROM public.commerce_promotion_definitions WHERE promotion_id=$1", [promotionId])).rows)
      .toEqual([{ revision: 3, active: false }]);

    const code = { ...input, promotionId: randomUUID(), coupon: { code: "SAVE10", region: "ZZ", discountBps: 1000, limit: 1 } };
    await expect(writer.preview({ ...code, validTo: code.validFrom }, price)).rejects.toThrow("promotion_schedule_invalid_window");
    await expect(writer.preview({ ...code, coupon: { ...code.coupon, limit: 0 } }, price)).rejects.toThrow("promotion_schedule_invalid_coupon");
    const coupon = await writer.preview(code, price);
    const unowned = randomUUID();
    await pool.query("INSERT INTO public.commerce_promotion_definitions(promotion_id,definition,active) VALUES($1,$2,true)",
      [unowned, { ...coupon.definition, id: unowned, code: "UNOWNED" }]);
    await expect(writer.preview({ ...code, promotionId: unowned, coupon: { ...code.coupon, code: "UNOWNED" } }, price))
      .rejects.toThrow("promotion_schedule_unsupported");
    expect(await writer.apply(code, price, coupon.reviewKey)).toMatchObject({ revision: 1, definition: { discount_value: 10, stacking_rule: "exclusive" } });
    await expect(writer.preview({ ...code, promotionId: randomUUID() }, price)).rejects.toThrow("promotion_schedule_duplicate_code");
    const order = await reserveClaim(code.promotionId, customer);
    await pool.query("UPDATE public.commerce_orders SET status='paid',paid_at=now() WHERE id=$1", [order]);
    const removeCode = { ...withdrawal, promotionId: code.promotionId };
    const close = await writer.preview(removeCode, price);
    await writer.apply(removeCode, price, close.reviewKey);
    expect((await read().redemptionCounts(customer)).get(code.promotionId)).toEqual({ global: 1, perCustomer: 1 });
    await identify(other);
    await expect(writer.replay(input, first.reviewKey)).rejects.toThrow("promotion_schedule_conflict");
    await pool.query("SELECT public.platform_revoke_human_membership($1,$2,'Synthetic revocation')", [other, actor]);
    await identify(actor);
    await expect(writer.replay(input, first.reviewKey)).rejects.toMatchObject({ code: "42501" });
  } finally {
    await db.query("RESET ROLE");
    await db.query("RESET request.jwt.claims");
    db.release();
  }
});
