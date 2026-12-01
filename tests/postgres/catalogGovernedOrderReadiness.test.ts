import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import type { Pool, PoolClient } from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createPostgresSandboxPaymentSimulator } from "@openlup/platform/payments";
import { prepareLifecycleMigrationPrefix } from "./subscriptionLifecycleClosureFixture.js";
import { seedGovernedOneTimeCatalogue, writeGovernedOneTimeOwnerOrder } from "./catalogGovernedOneTime.fixture.js";
import { postgresSetupTimeoutMs, postgresTeardownTimeoutMs } from "../helpers/postgresContainer.js";
import { actorId, hash, json, transaction } from "./catalogPublicationFixture.js";
import { sampleDraftTime } from "./catalogAdmissionOwnerWrite.fixture.js";
import { serveGovernedOrderStarter } from "./catalogGovernedOrderStarter.fixture.js";

const forward = "db/platform/migrations/20261129170001_catalog_governed_order_readiness.sql";
const readySql = "SELECT public.commerce_offer_policy_v2_readiness() AS result";
const refusal = { code: "55000", message: "catalog_price_setup_native_order_guard_unverified" };
const verifier = "public.catalog_price_setup_governed_order_verified";
type Store = Awaited<ReturnType<typeof prepareLifecycleMigrationPrefix>>;
let store: Store, catalogue: Awaited<ReturnType<typeof seedGovernedOneTimeCatalogue>>;
let paid: { id: string; capturedAt: string }[];
let predecessor: string, command: string;

const captureSettings = { dunningTemplateSlug: "example-failed", recoveryUrlPath: "/recover", recoveryTemplateSlug: "example-recovered" };

async function captureOrder(runtime: Pool, draft: Awaited<ReturnType<typeof writeGovernedOneTimeOwnerOrder>>, history: readonly ("captured" | "indeterminate")[]) {
  const opening = await sampleDraftTime(runtime);
  const intent = (await runtime.query(
    "SELECT public.commerce_open_settlement_intent($1,$2,'sandbox',$3,$4,'{}',$5) AS result",
    [`intent:${draft.id}`, draft.id, draft.payable.amountMinor, draft.payable.currency, opening])).rows[0]!.result.settlement.id;
  const simulator = createPostgresSandboxPaymentSimulator(runtime, captureSettings);
  const attempt = await simulator.beginAttempt({
    settlementIntentId: intent, idempotencyKey: `attempt:${draft.id}`, requestFingerprint: hash(draft.id), at: opening,
  });
  let capturedAt = "";
  for (const outcome of history) {
    const at = await sampleDraftTime(runtime);
    const observation = await simulator.recordObservation({
      attemptId: attempt.id, idempotencyKey: `${draft.id}:${outcome}`, outcome, occurredAt: at,
    });
    const result = await simulator.ingress.receive({ headers: {}, receivedAt: at, rawBody: new TextEncoder().encode(JSON.stringify({
      settlementIntentId: intent, attemptId: attempt.id, observationId: observation.id,
    })) });
    expect(result.status).toBe(200);
    if (outcome === "captured") capturedAt = at;
  }
  expect(capturedAt).not.toBe("");
  return { id: draft.id, capturedAt };
}

async function persistedDraft(db: Pool, id: string) {
  return (await db.query(`SELECT o.created_at, o.total_amount_minor, o.catalog_acceptance, o.catalog_basket, o.catalog_receipt_key,
    o.metadata->'catalogAdmissionOwnerOrigin' AS origin, o.metadata->'catalogAdmissionSubmit' AS submit,
    o.metadata->'quoteSnapshot' AS quote, o.metadata->'orderDraftSnapshot' AS draft,
    (SELECT jsonb_agg(to_jsonb(r) ORDER BY r.order_id) FROM public.commerce_order_draft_receipts r WHERE r.order_id=o.id) AS receipts,
    (SELECT jsonb_agg(to_jsonb(i) ORDER BY i.line_ordinal) FROM public.commerce_order_items i WHERE i.order_id=o.id) AS items,
    (SELECT jsonb_agg(to_jsonb(a) ORDER BY a.id) FROM public.commerce_order_adjustments a WHERE a.order_id=o.id) AS adjustments
    FROM public.commerce_orders o WHERE o.id=$1`, [id])).rows[0];
}

async function truth(db: Pool | PoolClient, id: string) {
  return (await db.query(`SELECT coalesce(jsonb_agg(to_jsonb(row)), '[]') AS facts FROM (
    SELECT t.id,t.source_event_id,t.event_fingerprint,t.ingest_idempotency_key,t.settlement_intent_id,
      t.settlement_transition_id,t.state,t.outcome,t.amount_minor,t.currency_code,
      t.source_evidence,t.review_required_at,t.occurred_at,t.settled_at
    FROM public.commerce_settlement_intents i JOIN public.payment_truth_events t ON t.settlement_intent_id=i.id
    WHERE i.order_id=$1 AND i.channel_key='sandbox' AND i.status='settled') row`, [id])).rows[0]!.facts;
}

async function verify(db: Pool | PoolClient, id: string, claims: unknown = [], projection?: unknown) {
  const value = projection === undefined ? await truth(db, id) : projection;
  return (await db.query(`SELECT ${verifier}($1,$2,$3) AS accepted`,
    [id, JSON.stringify(claims), JSON.stringify(value)])).rows[0]!.accepted;
}

async function operator<T>(operation: (db: PoolClient) => Promise<T>) {
  return transaction(store.runtime, async db => {
    await db.query("SET LOCAL ROLE authenticated");
    await db.query("SELECT set_config('request.jwt.claims',$1,true)", [JSON.stringify({ sub: actorId, role: "authenticated" })]);
    return operation(db);
  });
}

const preview = () => operator(db => db.query("SELECT public.catalog_price_setup_preview($1,$2,NULL) AS result",
  [catalogue.issued.skuId, catalogue.priceListId]));
const apply = () => operator(db => db.query("SELECT public.catalog_price_setup_apply($1,$2) AS result", [command, hash(command)]));

beforeAll(async () => {
  store = await prepareLifecycleMigrationPrefix("qualified-v2", "governed-readiness");
  await store.runnerBefore(forward).apply();
  await store.owner.query(readFileSync("tests/postgres/fixtures/catalogPricePublicationV2/grants.sql", "utf8"));
  catalogue = await seedGovernedOneTimeCatalogue(store.owner);
  paid = [];
  for (const input of [{ signedIn: true, shipping: 0 }, { signedIn: false, shipping: 150 }]) {
    const draft = await writeGovernedOneTimeOwnerOrder(store.owner, catalogue, input);
    const before = await persistedDraft(store.owner, draft.id);
    paid.push(await captureOrder(store.runtime, draft, input.signedIn ? ["captured"] : ["indeterminate", "captured"]));
    expect(await persistedDraft(store.owner, draft.id)).toEqual(before);
  }
  predecessor = (await store.owner.query("SELECT pg_get_functiondef('public.catalog_price_setup_assert_order_guards(timestamptz)'::regprocedure) AS body")).rows[0]!.body;
  const entryId = (await store.owner.query("SELECT id FROM public.price_entries WHERE variant_id=$1 AND mode='one_time'", [catalogue.issued.skuId])).rows[0]!.id;
  command = json({ schemaVersion: 2, commandKey: randomUUID(), variantId: catalogue.issued.skuId, priceListId: catalogue.priceListId,
    mode: "one_time", minQty: 1, amountKind: "gross", expectedListAmountBasis: "tax_inclusive", unitPriceMinor: 1500,
    expected: { entryId, unitPriceMinor: 1490, amountKind: "gross" } });
  await expect(store.owner.query(readySql)).rejects.toMatchObject(refusal);
  await expect(preview()).rejects.toMatchObject(refusal);
  await expect(apply()).rejects.toMatchObject(refusal);
  expect((await store.owner.query("SELECT count(*)::int AS receipts FROM public.catalog_price_setup_receipts")).rows)
    .toEqual([{ receipts: 0 }]);
  expect((await store.owner.query("SELECT unit_price_minor FROM public.price_entries WHERE id=$1", [entryId])).rows)
    .toEqual([{ unit_price_minor: 1490 }]);
  expect((await store.runnerBefore("db/platform/migrations/20261129170002_").apply()).applied).toEqual([forward]);
}, 2 * postgresSetupTimeoutMs);
afterAll(() => store?.close(), postgresTeardownTimeoutMs);

it("accepts both captures in the occupied store and admits fresh preview and Apply V2", async () => {
  for (const order of paid) {
    expect((await store.owner.query("SELECT paid_at=$2::timestamptz AS captured FROM public.commerce_orders WHERE id=$1",
      [order.id, order.capturedAt])).rows).toEqual([{ captured: true }]);
    expect(await verify(store.owner, order.id)).toBe(true);
  }
  expect((await store.owner.query(readySql)).rows[0]!.result).toMatchObject({
    evidence: { automaticV2MoneyCheckedCount: 2, automaticV2MoneyMismatchCount: 0 },
  });
  expect((await preview()).rows[0]!.result).toMatchObject({ outcome: "preview", current: { unitPriceMinor: 1490 } });
  const result = (await apply()).rows[0]!.result;
  expect(result).toMatchObject({ outcome: "committed", receipt: { current: { unitPriceMinor: 1500 } } });
  expect((await apply()).rows[0]!.result).toEqual({ ...result, outcome: "replayed" });
  expect((await store.owner.query("SELECT status,response_payload FROM public.catalog_price_setup_receipts WHERE idempotency_key=$1",
    [JSON.parse(command).commandKey])).rows).toEqual([{ status: "completed", response_payload: result }]);
});

it("recovers the incumbent refusal when the routing insertion is reverted", async () => {
  const db = await store.owner.connect();
  try {
    await db.query("BEGIN");
    await db.query(predecessor);
    await expect(db.query(readySql)).rejects.toMatchObject(refusal);
  } finally { await db.query("ROLLBACK"); db.release(); }
});

async function verifierDefinition(db: PoolClient) {
  return (await db.query<{ body: string }>("SELECT pg_get_functiondef($1::regprocedure) AS body",
    [`${verifier}(uuid,jsonb,jsonb)`])).rows[0]!.body;
}

function withoutCheck(definition: string, marker: string) {
  const suffix = `END IF; -- check ${marker}\n`;
  const end = definition.indexOf(suffix);
  const start = definition.lastIndexOf("\n  IF ", end);
  expect(end).toBeGreaterThan(start);
  expect(start).toBeGreaterThan(-1);
  expect(definition.lastIndexOf(suffix)).toBe(end);
  return definition.slice(0, start + 1) + definition.slice(end + suffix.length);
}

it("keeps the verifier private and reads through row locks", async () => {
  const id = paid[0]!.id;
  const signature = `${verifier}(uuid,jsonb,jsonb)`;
  expect((await store.owner.query(`SELECT role,has_function_privilege(role,$1,'EXECUTE') AS allowed
    FROM unnest(ARRAY['anon','authenticated','service_role']) role`, [signature])).rows)
    .toEqual(["anon", "authenticated", "service_role"].map(role => ({ role, allowed: false })));
  expect((await store.owner.query("SELECT has_function_privilege(0::oid,$1,'EXECUTE') AS allowed", [signature])).rows)
    .toEqual([{ allowed: false }]);
  const blocker = await store.owner.connect();
  const reader = await store.owner.connect();
  try {
    await blocker.query("BEGIN");
    for (const [relation, column] of [["commerce_orders", "id"], ["commerce_order_draft_receipts", "order_id"],
      ["commerce_settlement_intents", "order_id"]]) {
      expect(await blocker.query(`SELECT 1 FROM public.${relation} WHERE ${column}=$1 FOR UPDATE`, [id])).toMatchObject({ rowCount: 1 });
    }
    await reader.query("BEGIN; SET LOCAL statement_timeout='2s'");
    expect(await verify(reader, id)).toBe(true);
  } finally {
    await reader.query("ROLLBACK"); reader.release();
    await blocker.query("ROLLBACK"); blocker.release();
  }
});

it("routes only stamped objects and preserves the incumbent fallback", async () => {
  const id = paid[0]!.id;
  const db = await store.owner.connect();
  try {
    await db.query("BEGIN");
    await db.query("ALTER TABLE public.commerce_orders DISABLE TRIGGER commerce_orders_catalog_owner_origin_guard");
    const definition = await verifierDefinition(db);
    const sentinel = definition.replace("BEGIN", "BEGIN RAISE EXCEPTION 'fixture_verifier_invoked' USING ERRCODE='55000';");
    expect(sentinel).not.toBe(definition);
    await db.query(sentinel);
    const route = () => db.query("SELECT public.catalog_price_setup_assert_order_guards(created_at) FROM public.commerce_orders WHERE id=$1", [id]);
    const initial = (await db.query("SELECT metadata FROM public.commerce_orders WHERE id=$1", [id])).rows[0]!.metadata;
    for (const [metadata, message] of [
      [initial, "fixture_verifier_invoked"],
      [{ ...initial, catalogAdmissionOwnerOrigin: null }, "fixture_verifier_invoked"],
      [Object.fromEntries(Object.entries(initial).filter(([key]) => key !== "catalogAdmissionOwnerOrigin")), refusal.message],
      [["catalogAdmissionOwnerOrigin"], "catalog_price_setup_native_order_admission_unverified"],
    ] as const) {
      expect(await db.query("UPDATE public.commerce_orders SET metadata=$2 WHERE id=$1", [id, JSON.stringify(metadata)]))
        .toMatchObject({ rowCount: 1 });
      await db.query("SAVEPOINT route");
      await expect(route()).rejects.toMatchObject({ code: "55000", message });
      await db.query("ROLLBACK TO route");
    }
  } finally { await db.query("ROLLBACK"); db.release(); }
});

it.each([
  ["schemaVersion", 2, "G2-fields"], ["orderId", randomUUID(), "G2-fields"], ["receiptKey", randomUUID(), "G2-fields"],
  ["nativeFingerprint", "a".repeat(32), "G4-fingerprint"], ["ownerQuoteDigest", "b".repeat(64), "G3-evidence"],
] as const)("refuses an independent mutation of %s", async (field, value, check) => {
  const id = paid[0]!.id;
  const db = await store.owner.connect();
  try {
    await db.query("BEGIN");
    await db.query("ALTER TABLE public.commerce_orders DISABLE TRIGGER commerce_orders_catalog_owner_origin_guard");
    expect(await verify(db, id)).toBe(true);
    await db.query(`UPDATE public.commerce_orders
      SET metadata=jsonb_set(metadata,ARRAY['catalogAdmissionOwnerOrigin',$2],$3::jsonb) WHERE id=$1`,
    [id, field, JSON.stringify(value)]);
    expect(await verify(db, id)).toBe(false);
    await db.query(withoutCheck(await verifierDefinition(db), check));
    expect(await verify(db, id)).toBe(true);
  } finally { await db.query("ROLLBACK"); db.release(); }
});

it("rejects a valid-shaped accepted reference outside the frozen roster", async () => {
  const id = paid[0]!.id;
  const db = await store.owner.connect();
  try {
    await db.query("BEGIN");
    await db.query("ALTER TABLE public.commerce_orders DISABLE TRIGGER commerce_orders_catalog_owner_origin_guard");
    expect(await verify(db, id)).toBe(true);
    await db.query(`UPDATE public.commerce_orders SET catalog_acceptance=jsonb_set(
      catalog_acceptance,'{lines,0,skuRevisionId}',to_jsonb(gen_random_uuid())) WHERE id=$1`, [id]);
    expect(await verify(db, id)).toBe(false);
    await db.query(withoutCheck(await verifierDefinition(db), "G3-roster"));
    expect(await verify(db, id)).toBe(true);
  } finally { await db.query("ROLLBACK"); db.release(); }
});

type SnapshotInputs = { context: { pricingPolicy: { promotionEngineVersion: string } }; discounts: unknown[] };
type QuoteInputs = SnapshotInputs & { netTotal: { amountMinor: number } };

it.each([
  ["policy pair", "G4-pair", (quote: QuoteInputs, draft: SnapshotInputs) => {
    quote.context.pricingPolicy.promotionEngineVersion = draft.context.pricingPolicy.promotionEngineVersion = "promotion-engine.v1";
  }],
  ["discount", "G5", (quote: QuoteInputs, draft: SnapshotInputs) => {
    quote.discounts = draft.discounts = [{ promotionId: "example:promotion", appliesTo: "order_total", amountOffMinor: 1 }];
  }],
  ["net total", "G6", (quote: QuoteInputs) => {
    quote.netTotal.amountMinor -= 1;
  }],
] as const)("isolates %s from the receipt fingerprint and the other checks", async (_label, check, mutate) => {
  const id = paid[0]!.id;
  const db = await store.owner.connect();
  try {
    await db.query("BEGIN");
    await db.query(`ALTER TABLE public.commerce_orders DISABLE TRIGGER commerce_orders_catalog_owner_origin_guard;
      ALTER TABLE public.commerce_order_draft_receipts DISABLE TRIGGER commerce_order_draft_receipts_catalog_owner_origin_guard`);
    const { rows: [stored] } = await db.query(`SELECT metadata->'quoteSnapshot' AS snapshot,
      metadata->'orderDraftSnapshot' AS draft FROM public.commerce_orders WHERE id=$1`, [id]);
    mutate(stored!.snapshot.quote, stored!.draft);
    const { rows: [order] } = await db.query(`WITH input AS (
      SELECT $2::jsonb AS snapshot,$3::jsonb AS draft,
        md5(($2::jsonb)::text || '|' || ($3::jsonb)::text || '|' || client_id::text) AS fingerprint
      FROM public.commerce_orders WHERE id=$1
    ) UPDATE public.commerce_orders SET metadata=jsonb_set(metadata || jsonb_build_object(
      'quoteSnapshot',input.snapshot,'orderDraftSnapshot',input.draft),
      '{catalogAdmissionOwnerOrigin,nativeFingerprint}',to_jsonb(input.fingerprint))
      FROM input WHERE id=$1 RETURNING input.fingerprint`, [id, stored!.snapshot, stored!.draft]);
    await db.query(`UPDATE public.commerce_order_draft_receipts SET request_fingerprint=$2,
      response_payload=jsonb_set(response_payload,'{orderDraft,quoteSnapshot}',$3) WHERE order_id=$1`,
    [id, order!.fingerprint, stored!.snapshot]);
    expect(await verify(db, id)).toBe(false);
    await db.query(withoutCheck(await verifierDefinition(db), check));
    if (check === "G4-pair") {
      await expect(verify(db, id)).rejects.toMatchObject({
        code: "55000", message: "catalog_price_setup_native_order_policy_pair_unverified",
      });
    } else {
      expect(await verify(db, id)).toBe(true);
    }
  } finally { await db.query("ROLLBACK"); db.release(); }
});

it("fails closed on malformed input and isolates the claim gate", async () => {
  const id = paid[0]!.id;
  const facts = await truth(store.owner, id);
  expect(await verify(store.owner, id)).toBe(true);
  for (const bad of [null, {}, "[]", [{}]]) expect(await verify(store.owner, id, bad, facts)).toBe(false);
  expect((await store.owner.query(`SELECT ${verifier}($1,NULL,$2) AS verified`, [id, JSON.stringify(facts)])).rows)
    .toEqual([{ verified: false }]);
  for (const bad of [null, false, [false], [{ ...facts[0], unknown: "field" }],
    [{ ...facts[0], id: "invalid" }], [{ ...facts[0], amount_minor: 9.5 }], [{ ...facts[0], amount_minor: 1e24 }],
    [{ ...facts[0], source_evidence: "invalid" }], [{ ...facts[0], occurred_at: "invalid" }],
    [{ ...facts[0], occurred_at: "infinity" }]]) {
    expect(await verify(store.owner, id, [], bad)).toBe(false);
  }
  const db = await store.owner.connect();
  try {
    await db.query("BEGIN");
    const definition = await verifierDefinition(db);
    await db.query(withoutCheck(definition, "G0-claims"));
    expect(await verify(db, id, [{}], facts)).toBe(true);
  } finally { await db.query("ROLLBACK"); db.release(); }
});

it.each(["opened", "failed"] as const)("checks indeterminate truth attached to a different %s transition", async kind => {
  const id = paid[1]!.id;
  const db = await store.owner.connect();
  try {
    await db.query("BEGIN");
    const facts = await truth(db, id);
    const earlier = facts.find((row: { source_evidence: { observedStatus: string } }) =>
      row.source_evidence.observedStatus === "indeterminate");
    const capture = facts.find((row: { source_evidence: { observedStatus: string } }) =>
      row.source_evidence.observedStatus === "captured");
    expect(facts).toHaveLength(2);
    expect(earlier.settlement_transition_id).toBe(capture.settlement_transition_id);
    const other = kind === "opened" ? (await db.query(`SELECT id FROM public.commerce_settlement_transitions
      WHERE intent_id=$1 AND outcome='opened'`, [earlier.settlement_intent_id])).rows[0]!.id
      : (await db.query(`INSERT INTO public.commerce_settlement_transitions
        (intent_id,from_status,to_status,outcome,idempotency_key,occurred_at)
        VALUES($1,'open','failed','failed',$2,$3) RETURNING id`,
      [earlier.settlement_intent_id, randomUUID(), earlier.occurred_at])).rows[0]!.id;
    expect(other).not.toBe(capture.settlement_transition_id);
    expect(await verify(db, id)).toBe(true);
    expect(await db.query(`UPDATE public.payment_truth_events SET outcome='indeterminate',settlement_transition_id=$2,
      review_required_at=NULL,accounting_document_id=NULL,dunning_case_id=NULL
      WHERE id=$1 RETURNING state,outcome,settlement_transition_id,review_required_at`, [earlier.id, other]))
      .toMatchObject({ rows: [{ state: "settled", outcome: "indeterminate", settlement_transition_id: other, review_required_at: null }] });
    const retained = await truth(db, id);
    expect(retained).toContainEqual(capture);
    expect(await verify(db, id, [], retained)).toBe(false);
    await db.query("SAVEPOINT settled_row");
    await expect(db.query("SELECT public.catalog_price_setup_assert_order_guards(clock_timestamp())")).rejects.toMatchObject(refusal);
    await db.query("ROLLBACK TO settled_row");
    const definition = await verifierDefinition(db);
    const oldFilter = definition.replace(" OR t.state = 'settled'", "");
    expect(oldFilter).not.toBe(definition);
    await db.query(oldFilter);
    expect(await verify(db, id, [], retained)).toBe(true);
  } finally { await db.query("ROLLBACK"); db.release(); }
});

it("requires the primary capture even when an indeterminate observation was co-settled", async () => {
  const id = paid[1]!.id;
  const db = await store.owner.connect();
  try {
    await db.query("BEGIN");
    const facts = await truth(db, id);
    const earlier = facts.find((row: { source_evidence: { observedStatus: string } }) =>
      row.source_evidence.observedStatus === "indeterminate");
    const capture = facts.find((row: { source_evidence: { observedStatus: string } }) =>
      row.source_evidence.observedStatus === "captured");
    expect(facts).toHaveLength(2);
    expect(earlier).toMatchObject({ state: "settled", settlement_transition_id: capture.settlement_transition_id });
    expect(await verify(db, id, [], facts)).toBe(true);
    expect(await verify(db, id, [], [earlier])).toBe(false);

    const definition = await verifierDefinition(db);
    const withoutPrimaryCount = definition.replace(
      "count(*) FILTER (WHERE t.id::text = settlement.payload->>'paymentTruthEventId') = 1\n      AND ", "");
    expect(withoutPrimaryCount).not.toBe(definition);
    await db.query(withoutPrimaryCount);
    expect(await verify(db, id, [], [earlier])).toBe(true);
  } finally { await db.query("ROLLBACK"); db.release(); }
});

it("requires the succeeded settlement transition to share the order paid instant", async () => {
  const db = await store.owner.connect();
  const assertGuards = "SELECT public.catalog_price_setup_assert_order_guards(clock_timestamp())";
  try {
    await db.query("BEGIN");
    await db.query(assertGuards);
    expect(await db.query(`UPDATE public.commerce_settlement_transitions t
      SET occurred_at=t.occurred_at-interval '1 second'
      FROM public.commerce_settlement_intents i
      WHERE t.intent_id=i.id AND i.order_id=$1 AND i.channel_key='sandbox'
        AND t.to_status='settled' AND t.outcome='succeeded'`, [paid[0]!.id])).toMatchObject({ rowCount: 1 });
    await db.query("SAVEPOINT settlement_time");
    await expect(db.query(assertGuards)).rejects.toMatchObject(refusal);
    await db.query("ROLLBACK TO settlement_time");

    const definition = await verifierDefinition(db);
    const withoutTransitionTime = definition.replace(" OR settlement.occurred_at IS DISTINCT FROM o.paid_at", "");
    expect(withoutTransitionTime).not.toBe(definition);
    await db.query(withoutTransitionTime);
    await db.query(assertGuards);
  } finally { await db.query("ROLLBACK"); db.release(); }
});

it("accepts a one-minor capture through fulfillment and refuses a refunded order", async () => {
  expect(await store.owner.query(`UPDATE public.price_entries SET unit_price_minor=1
    WHERE variant_id=$1 AND active AND mode='one_time'`, [catalogue.issued.skuId])).toMatchObject({ rowCount: 1 });
  const draft = await writeGovernedOneTimeOwnerOrder(store.owner, catalogue, { signedIn: true, shipping: 0, quantity: 1 });
  expect(draft.payable.amountMinor).toBe(1);
  const captured = await captureOrder(store.runtime, draft, ["captured"]);
  expect(await verify(store.owner, captured.id)).toBe(true);
  const db = await store.owner.connect();
  try {
    await db.query("BEGIN");
    for (const [status, accepted] of [["fulfillment_pending", true], ["fulfilled", true], ["refunded", false]] as const) {
      expect(await db.query("UPDATE public.commerce_orders SET status=$2 WHERE id=$1", [captured.id, status]))
        .toMatchObject({ rowCount: 1 });
      expect(await verify(db, captured.id)).toBe(accepted);
    }
    await db.query(withoutCheck(await verifierDefinition(db), "G1"));
    expect(await verify(db, captured.id)).toBe(true);
  } finally { await db.query("ROLLBACK"); db.release(); }
});

it("publishes a presentation-only Copy through the real starter on the occupied database", async () => {
  const demo = await prepareLifecycleMigrationPrefix("qualified-v2", "governed-copy", "starter_runtime");
  let starter: Awaited<ReturnType<typeof serveGovernedOrderStarter>> | undefined;
  try {
    await demo.runnerBefore(forward).apply();
    starter = await serveGovernedOrderStarter(demo);
    const installed = await starter.apply(false);
    expect(installed).toMatchObject({ exitCode: 0, report: { findings: [], receipts: expect.arrayContaining([
      expect.objectContaining({ stage: "release.publish", outcome: "committed" }),
      expect.objectContaining({ stage: "activation.publish", outcome: "committed" }),
    ]) } });
    const currentHead = async () => (await demo.owner.query(`SELECT h.publication_id,h.revision,p.previous_id,
      (SELECT count(*)::int FROM public.catalog_publications WHERE product_id=h.product_id) AS count,
      d.payload#>'{publication,operations}' AS operations
      FROM public.catalog_publication_heads h JOIN public.catalog_publications p ON p.id=h.publication_id
      JOIN public.catalog_draft_revisions d ON d.draft_id=p.draft_id AND d.revision=p.draft_revision
      WHERE h.product_id=$1`, [starter!.productId])).rows[0]!;
    const head = await currentHead();
    expect(head).toMatchObject({ revision: 2, count: 2 });
    const list = (await demo.owner.query("SELECT price_list_id FROM public.price_entries WHERE variant_id=$1 AND active AND mode='one_time'",
      [starter.skuId])).rows[0]!.price_list_id as string;
    const activation = await starter.prepareReadinessPublish(list);
    const activationHead = await activation.head();
    // The starter declaration publishes a compatible presentation SKU. Use an
    // issued governed revision on the same effective price list for the purchase.
    const purchaseCatalogue = await seedGovernedOneTimeCatalogue(demo.owner, list);
    const draft = await writeGovernedOneTimeOwnerOrder(demo.owner, purchaseCatalogue, { signedIn: true, shipping: 0 });
    await captureOrder(demo.runtime, draft, ["captured"]);
    await expect(demo.owner.query(readySql)).rejects.toMatchObject(refusal);
    expect(await activation.publish()).toMatchObject({
      outcome: "dependency_unavailable", reason: "publication_authority_unavailable",
      path: "pricing.readiness", subject: "native_order_guard_unverified",
    });
    expect(await activation.head()).toEqual(activationHead);
    expect(await starter.apply(true)).toMatchObject({
      exitCode: 2, report: { findings: [expect.objectContaining({ code: "native_order_guard_unverified", path: "basePrices" })] },
    });
    expect(await currentHead()).toEqual(head);

    expect((await demo.runnerBefore("db/platform/migrations/20261129170002_").apply()).applied).toEqual([forward]);
    expect(await starter.apply(true)).toMatchObject({ exitCode: 0, report: { findings: [], receipts: expect.arrayContaining([
      expect.objectContaining({ stage: "price.apply", outcome: "observed", prices: [expect.objectContaining({ skuId: starter.skuId })] }),
      expect.objectContaining({ stage: "copy.publish", outcome: "committed" }),
    ]) } });
    expect(await currentHead()).toMatchObject({ revision: 3, previous_id: head.publication_id, count: 3,
      operations: [expect.objectContaining({ op: "set_product_presentation" })] });
    expect(await activation.publish()).toMatchObject({ outcome: "committed" });
    expect(await activation.head()).toMatchObject({ revision: 2 });
  } finally {
    try { await starter?.close(); } finally { await demo.close(); }
  }
}, 2 * postgresSetupTimeoutMs);
