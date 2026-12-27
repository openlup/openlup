import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { createNativeRetryDriver, createPostgresRetryStore } from "@openlup/platform/subscriptions";
// eslint-disable-next-line no-restricted-imports -- mutate the private module instance used by the compiled native binding
import * as renewalExecution from "../../packages/platform/dist/subscriptions/automaticRenewalExecution.js";
import type { AutomaticRenewalRunResult } from "@openlup/platform/subscriptions";
import { createPostgresCustomerSubscriptionControlPort } from "../../server/adapters/postgres/customerSubscriptionControl.js";
import { PLATFORM_DEFAULT_CURRENCY } from "../../src/lib/currency/settlementProfile.js";
import { nativeHarness, openCase } from "../helpers/fulfillmentNative.js";
import { postgresSetupTimeoutMs, postgresTeardownTimeoutMs } from "../helpers/postgresContainer.js";
import { bindSubscriptionJob, transaction } from "../helpers/subscriptionJob.fixture.js";
import { AT, call, failure, later, prepareOriginal, renewal as nativeRenewal, recordRenewalMethod, request, unchangedIdentity, type Renewal } from "./subscriptionNativeFixture.js";
import { allPublicRows } from "./subscriptionStockWaitCases.js";

async function renewal(...args:Parameters<typeof nativeRenewal>) {
 const f=await nativeRenewal(...args); await recordRenewalMethod(args[0],f,'frozen-method'); return f;
}

const h = nativeHarness("m10-composition");
beforeAll(() => h.start(), postgresSetupTimeoutMs);
afterAll(() => h.stop(), postgresTeardownTimeoutMs);
beforeEach(async () => {
  // Retire prior synthetic fixtures in this owned disposable database only.
  await h.pool.query("UPDATE public.subscriptions SET status='cancelled'");
});
it.each([
  { source: "derived-only", mode: "one_time", price: 125, total: 220 },
  { source: "legacy stored", mode: "subscription", price: 150, total: 300 },
])("validates a blocked re-preview after deletion of a $source SKU", async ({ mode, price, total }) => {
  const f = await nativeRenewal(h.pool);
  const priceList = randomUUID(), variantId = randomUUID(), currency = PLATFORM_DEFAULT_CURRENCY;
  await h.pool.query("UPDATE public.clients SET principal_id=id WHERE id=$1", [f.client]);
  await h.pool.query("INSERT INTO public.price_lists(id,name,region_code,currency) VALUES($1,'Bundle fixture','ZY',$2)", [priceList, currency]);
  await h.pool.query(`UPDATE public.subscriptions SET price_list_id=$2,currency_code=$3,next_cycle_at=now()+interval '28 days'
    WHERE id=$1`, [f.subscription, priceList, currency]);
  await h.pool.query("UPDATE public.subscription_renewal_terms SET currency_code=$2 WHERE subscription_id=$1", [f.subscription, currency]);
  const retainedSku = f.snapshot.lines[0].sku;
  await h.pool.query(`INSERT INTO public.subscription_lines(subscription_id,variant_id,quantity,sort_order,is_addon,unit_price_minor,currency_code)
    SELECT $1,id,2,0,false,100,$2 FROM public.catalog_skus WHERE sku=$3`, [f.subscription, currency, retainedSku]);
  await h.pool.query(`INSERT INTO public.catalog_skus(id,product_id,sku,title,sellable_in_subscription)
    SELECT $1,product_id,$2,'Fixture',true FROM public.catalog_skus WHERE sku=$3`, [variantId, `SKU-${variantId}`, retainedSku]);
  await h.pool.query("INSERT INTO public.price_entries(price_list_id,variant_id,mode,unit_price_minor) VALUES($1,$2,$3,$4)",
    [priceList, variantId, mode, price]);
  if (mode === "one_time") {
    await h.pool.query(`WITH revision AS (SELECT gen_random_uuid() AS id,now() AS starts)
      INSERT INTO public.subscription_price_policy_revisions
        (id,price_list_id,region_code,currency,channel,revision_no,discount_bps,rounding_quantum_minor,rounding_rule,effective_from,digest)
      SELECT r.id,l.id,l.region_code,l.currency,'D2C',1,500,10,'FLOOR_TO_QUANTUM',r.starts,
        public.catalog_price_setup_policy_digest(r.id,1,l.id,l.region_code,l.currency,'D2C',r.starts,NULL,500,10,'FLOOR_TO_QUANTUM')
      FROM revision r JOIN public.price_lists l ON l.id=$1`, [priceList]);
  }

  const port = createPostgresCustomerSubscriptionControlPort({
    rpc: (name, args) => transaction(h.pool, async db => {
      expect(name).toBe("customer_subscription_preview_bundle_as_actor");
      await db.query("SET LOCAL ROLE authenticated");
      await db.query("SELECT set_config('request.jwt.claims',$1,true)", [JSON.stringify({ sub: f.client, role: "authenticated" })]);
      const { rows: [row] } = await db.query(`SELECT
        public.customer_subscription_preview_bundle_as_actor($1,$2,$3,$4,$5,$6,$7) AS data`,
      [args?.p_subscription_id, args?.p_idempotency_key, args?.p_core_lines, args?.p_addon_lines,
        args?.p_composition_constraint, args?.p_cadence_days, args?.p_expected_template_version]);
      return { data: row.data, error: null };
    }),
  });
  const idempotencyKey = randomUUID();
  const preview = async () => (await port.previewAction(f.client, { subscriptionAction: {
    action: "update_bundle", subscriptionId: f.subscription, idempotencyKey,
    coreLines: [{ variantId, qty: 2, isAddon: false }], addonLines: [],
    compositionConstraint: {}, cadenceDays: 28, expectedTemplateVersion: 1,
  } }))?.preview;
  const saved = await preview();
  expect(saved).toMatchObject({ canApply: true, quoteHash: expect.any(String), quoteExpiresAt: expect.any(String),
    currentTotal: { amountMinor: 200, currency }, newTotal: { amountMinor: total, currency },
    catalogAvailability: { status: "available", blockedReason: null } });
  expect((await h.pool.query("DELETE FROM public.catalog_skus WHERE id=$1 RETURNING id", [variantId])).rows)
    .toEqual([{ id: variantId }]);
  expect(await preview()).toEqual({ ...saved, canApply: false,
    catalogAvailability: { status: "blocked", blockedReason: null } });
});

const bind = (f: Renewal, enabled?: boolean, ambiguous?: Renewal, beforeQuery?: (sql: string) => Promise<void>) =>
  bindSubscriptionJob(h.pool, f, enabled, ambiguous, beforeQuery);
async function predecessor(f: Renewal, mode: string) {
  const cycle = randomUUID(), order = randomUUID(), shipment = randomUUID(), operation = randomUUID();
  await h.pool.query(`INSERT INTO public.subscription_renewal_operations(id,subscription_id,scheduled_at,cycle_number,identity_key,operation_fingerprint,cycle_snapshot,state,claim_token,claimed_by,claimed_at,lease_expires_at,terminal_outcome,terminal_at)
    VALUES($1,$2,'2026-08-04T12:00:00Z',1,public.subscription_renewal_identity($2,'2026-08-04T12:00:00Z'),$3,'{}','succeeded',$4,'fixture',$5,$5::timestamptz+interval '5 minutes','succeeded',$5)`, [operation, f.subscription, "a".repeat(64), randomUUID(), AT]);
  await h.pool.query("INSERT INTO public.subscription_cycles(id,subscription_id,scheduled_at,status,renewal_operation_id,renewal_operation_fingerprint) VALUES($1,$2,'2026-08-04T12:00:00Z','paid',$3,$4)", [cycle, f.subscription, operation, "a".repeat(64)]);
  await transaction(h.pool, async db => {
    await db.query("INSERT INTO public.commerce_orders(id,client_id,subscription_cycle_id,status,currency_code,total_amount_minor) VALUES($1,$2,$3,'paid','XXX',200)", [order, f.client, cycle]);
    await db.query("INSERT INTO public.commerce_order_items(order_id,line_ordinal,quantity,unit_amount_minor,line_amount_minor) VALUES($1,1,2,100,200)", [order]);
  });
  await h.pool.query("INSERT INTO public.fulfillment_ports(port_key,provider_type,routable) VALUES('fixture-port','3pl',true) ON CONFLICT DO NOTHING");
  await h.pool.query("INSERT INTO public.fulfillment_shipments(id,order_id,port_key,provider_type,create_idempotency_key) VALUES($1,$2,'fixture-port','3pl',$3)", [shipment, order, `shipment:${shipment}`]);
  await openCase(h.pool, { ...f, token: randomUUID(), cycle, order, shipment, operation }, mode);
  return shipment;
}

it.each(["off", "protect", "arrival", "rollback", "dunning", "stock", "prepared", "static"] as const)("composes %s through one executor without interrupting the subscription", async scenario => {
  const f = await renewal(h.pool, scenario === "stock" ? 0 : 10), b = bind(f);
  expect(b.binding.contributions[0].schedules).toHaveLength(1);
  expect(Object.values(b.binding.triggers)).toEqual([b.binding.services.run]);
  expect(b.binding.services.capabilities.stockRecovery).toBe("selected");
  if (["protect", "arrival", "rollback"].includes(scenario)) {
    const shipment = await predecessor(f, "protect");
    const first = await b.binding.services.run();
    expect(first).toMatchObject({ renewals: [{ status: "deferred" }] }); expect(b.execute).not.toHaveBeenCalled();
    expect((await call(h.pool, "subscription_read_renewal", [f.identity])).state).toBe("claimed");
    await call(h.pool, "subscription_delivery_alignment_set_mode", ["off"]);
    b.time(later(2));
    expect(await b.binding.services.run()).toMatchObject({ renewals: [{ status: "deferred" }] });
    if (scenario !== "protect") {
      await call(h.pool, "fulfillment_record_alignment_arrival", [`arrival:${shipment}`, shipment, later(3), `evidence:${shipment}`]);
      await h.pool.query("UPDATE public.subscription_renewal_term_lines SET unit_amount_minor=999 WHERE subscription_id=$1", [f.subscription]);
      b.time(later(4));
      expect(await b.binding.services.run()).toMatchObject({ renewals: [{ status: "succeeded" }] });
      expect(b.execute).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ amountMinor: f.snapshot.totalAmountMinor }));
      expect((await h.pool.query("SELECT state FROM public.subscription_delivery_alignment_cases WHERE subscription_id=$1", [f.subscription])).rows).toEqual([{ state: "released" }]);
    }
  } else if (scenario === "dunning") {
    b.decline();
    expect(await b.binding.services.run()).toMatchObject({ renewals: [{ status: "refused" }] });
    expect(await createPostgresRetryStore(h.pool).read(f.operation)).toMatchObject({ state: "waiting", retryAttempt: 1 });
    const before = b.queries.filter(sql => sql.includes("subscription_delivery_alignment_admit_renewal(")).length;
    b.time(later(26));
    expect(await b.binding.services.run()).toMatchObject({ retries: [{ status: "refused" }] });
    expect(b.queries.filter(sql => sql.includes("subscription_delivery_alignment_admit_renewal(")).length).toBe(before);
    expect(await createPostgresRetryStore(h.pool).read(f.operation)).toMatchObject({ retryAttempt: 2 });
    expect(b.execute).toHaveBeenCalledTimes(2);
  } else if (scenario === "stock") {
    expect(await b.binding.services.run()).toMatchObject({ renewals: [{ status: "refused", reason: "inventory_unavailable" }] });
    expect(b.execute).not.toHaveBeenCalled();
    await h.pool.query("UPDATE public.fulfillment_stock_current SET for_sale_quantity=10,total_quantity=10 WHERE source_key=$1", [f.source]);
    b.time(later(2));
    expect(await b.binding.services.run()).toMatchObject({ renewals: [{ status: "succeeded" }] });
    expect(b.execute).toHaveBeenCalledTimes(1);
    const order = (await h.pool.query("SELECT id FROM public.commerce_orders WHERE renewal_operation_id=$1", [f.operation])).rows[0].id;
    await expect(b.binding.realizationAdmitted(order)).rejects.toThrow("realization_admission_missing");
    await h.pool.query("INSERT INTO public.fulfillment_ports(port_key,provider_type,routable) VALUES('fixture-port','3pl',true) ON CONFLICT DO NOTHING");
    await h.pool.query("INSERT INTO public.fulfillment_shipments(order_id,port_key,provider_type,create_idempotency_key) VALUES($1,'fixture-port','3pl',$2)", [order, `realized:${order}`]);
    expect(await b.binding.realizationAdmitted(order)).toMatchObject({ state: "resumed" });
    expect(await b.binding.realizationAdmitted(order)).toMatchObject({ state: "resumed" });
    expect((await h.pool.query("SELECT event_type FROM public.outbox_events WHERE aggregate_id=(SELECT id FROM public.subscription_stock_wait_cases WHERE renewal_operation_id=$1) ORDER BY event_type", [f.operation])).rows)
      .toEqual([{ event_type: "subscription_stock_wait.resumed" }, { event_type: "subscription_stock_wait.started" }]);
  } else if (scenario === "prepared") {
    await prepareOriginal(h.pool, f);
    await call(h.pool, "subscription_delivery_alignment_set_mode", ["protect"]);
    expect(await b.binding.services.run()).toMatchObject({ renewals: [{ status: "succeeded" }] });
    expect(b.execute).not.toHaveBeenCalled();
    expect(b.queries.some(sql => sql.includes("existing_cycle"))).toBe(false);
  } else if (scenario === "static") {
    await h.pool.query("UPDATE public.subscription_renewal_terms SET delivery_admission='blocked',delivery_block_reason='static-block' WHERE subscription_id=$1", [f.subscription]);
    expect(await b.binding.services.run()).toMatchObject({ renewals: [{ status: "refused", reason: "static-block" }] });
    expect(b.queries.some(sql => sql.includes("existing_cycle"))).toBe(false); expect(b.execute).not.toHaveBeenCalled();
  } else {
    const results = await Promise.all([b.binding.services.run(), b.binding.services.run()]);
    expect(results.filter(result => result === null)).toHaveLength(1);
    expect(results.find(result => result !== null)).toMatchObject({ renewals: [{ status: "succeeded" }] });
    expect(b.execute).toHaveBeenCalledTimes(1);
    expect(b.queries.some(sql => sql.includes("subscription_delivery_alignment_admit_renewal("))).toBe(false);
  }
  await unchangedIdentity(h.pool, f);
});
it("default off and unknown readiness refuse before database work or the shared job lease", async () => {
  const f = await renewal(h.pool), off = bind(f, false), unready = bind(f);
  expect(await off.binding.services.run()).toEqual({ kind: "refused", code: "disabled" });
  expect(off.queries).toEqual([]); expect(off.readiness).not.toHaveBeenCalled(); expect(off.lease).not.toHaveBeenCalled();
  expect(off.binding.contributions[0].schedules).toEqual([]);
  unready.unready(); expect(await unready.binding.services.run()).toEqual({ kind: "refused", code: "schema_unknown" });
  expect(unready.queries).toEqual([]); expect(unready.lease).not.toHaveBeenCalled();
});
it("subsequent failure replay after committed propagation has zero delta; interrupted propagation still completes", async () => {
  const f = await renewal(h.pool), original = await prepareOriginal(h.pool, f), store = createPostgresRetryStore(h.pool), b = bind(f);
  await recordRenewalMethod(h.pool, f);
  const driver = createNativeRetryDriver(b.retryOptions);
  await driver.propagateFailure(f.operation, `initial:${f.operation}`, failure());
  await store.prepare(f.operation, `prepare:${f.operation}`, request({ ...f, original }), later(24));
  const input = failure(1, later(25)), key = `retry-failure:${f.operation}`;
  await store.applyFailure(f.operation, key, input); // committed failure with interrupted case propagation
  expect(await store.failureProgress(f.operation, key)).toEqual({ replayed: true, caseAdvanced: false });
  expect(await driver.propagateFailure(f.operation, key, input)).toMatchObject({ replayed: true, caseAdvanced: false });
  expect(await store.failureProgress(f.operation, key)).toEqual({ replayed: true, caseAdvanced: true });
  const before = await allPublicRows(h.pool);
  for (let n = 0; n < 3; n++) expect(await driver.propagateFailure(f.operation, key, input)).toMatchObject({ replayed: true, caseAdvanced: true });
  await expect(driver.propagateFailure(f.operation, key, { ...input, reason: "conflict" })).rejects.toThrow("replay_conflict");
  expect(await allPublicRows(h.pool)).toEqual(before);
  await unchangedIdentity(h.pool, f);
});
it("ordinary retries refuse a method different from the frozen mandate, then recover on the same cycle", async () => {
  const f = await renewal(h.pool), b = bind(f); b.decline();
  await b.binding.services.run(); b.time(later(26)); b.method("mutable-future-method");
  const before = await allPublicRows(h.pool);
  const driver = createNativeRetryDriver(b.retryOptions);
  expect(await driver.run(later(26), 50)).toEqual([{ operationId: f.operation, status: "frozen_mandate_mismatch" }]);
  expect(await allPublicRows(h.pool)).toEqual(before); expect(b.execute).toHaveBeenCalledTimes(1);
  b.method("frozen-method");
  const recovered = createNativeRetryDriver({ ...b.retryOptions, payments: { ...b.retryOptions.payments,
    readOutcome: async prepared => ({ ...await b.retryOptions.payments.readOutcome(prepared), status: "succeeded", reason: null }) } });
  expect(await recovered.run(later(26), 50)).toEqual([{ operationId: f.operation, status: "succeeded" }]);
  expect(await createPostgresRetryStore(h.pool).read(f.operation)).toMatchObject({ state: "recovered", cycleId: expect.any(String) });
  await unchangedIdentity(h.pool, f);
});

it("a committed retry preparation reconciles the exact attempt without executing again", async () => {
  const f = await renewal(h.pool), original = await prepareOriginal(h.pool, f), b = bind(f);
  await recordRenewalMethod(h.pool, f);
  const store = createPostgresRetryStore(h.pool);
  await createNativeRetryDriver(b.retryOptions).propagateFailure(f.operation, `failure:${f.operation}`, failure());
  const prepared = await store.prepare(f.operation, `prepare:${f.operation}`, request({ ...f, original }), later(24));
  const readOutcome = vi.fn(b.retryOptions.payments.readOutcome);
  const driver = createNativeRetryDriver({ ...b.retryOptions, payments: { ...b.retryOptions.payments, readOutcome } });
  expect(await driver.run(later(26), 1)).toEqual([{ operationId: f.operation, status: "succeeded" }]);
  expect(b.execute).not.toHaveBeenCalled();
  expect(readOutcome).toHaveBeenCalledExactlyOnceWith({ ...prepared, execute: false, replayed: true }, b.snapshot);
  expect(await store.read(f.operation)).toMatchObject({ state: "recovered", cycleId: original.cycleId });
  await unchangedIdentity(h.pool, f);
});

it("skips a fresh dispatch readback after another population takes over its expired deadline", async () => {
  const f = await renewal(h.pool), b = bind(f);
  b.decline();
  expect(await b.binding.services.run()).toMatchObject({ renewals: [{ status: "refused" }] });
  const now = later(26), leaseExpires = new Date(Date.parse(now) + 30_000).toISOString();
  let enterDispatch!: () => void;
  let releaseDispatch!: () => void;
  const dispatchEntered = new Promise<void>(resolve => { enterDispatch = resolve; });
  const dispatchReleased = new Promise<void>(resolve => { releaseDispatch = resolve; });
  const execute = vi.fn(async () => {
    enterDispatch();
    await dispatchReleased;
    return { status: "pending" as const, externalAttemptRef: "fresh-attempt" };
  });
  const pendingEvidence = async (preparation: { attemptSequence: number }) => ({
    ...await b.retryOptions.payments.readOutcome(preparation), status: "pending" as const, disposition: "ambiguous" as const,
  });
  const originalRead = vi.fn(pendingEvidence), replacementRead = vi.fn(pendingEvidence), replacementDispatch = vi.fn();
  const suffix = randomUUID();
  const fresh = createNativeRetryDriver({ ...b.retryOptions, population: `dispatch:${suffix}`,
    payments: { execute, readOutcome: originalRead } }).run(now, 1);
  const replacement = createNativeRetryDriver({ ...b.retryOptions, population: `replacement:${suffix}`,
    payments: { execute: replacementDispatch, readOutcome: replacementRead } });
  try {
    await Promise.race([dispatchEntered, fresh.then(() => { throw new Error("retry_finished_before_dispatch_barrier"); })]);
    expect(await replacement.run(now, 1)).toEqual([]);
    expect(replacementRead).not.toHaveBeenCalled();
    expect(await replacement.run(leaseExpires, 1)).toEqual([{ operationId: f.operation, status: "awaiting_provider" }]);
    expect(await replacement.run(leaseExpires, 1)).toEqual([]);
    expect(replacementRead).toHaveBeenCalledTimes(1);
  } finally {
    releaseDispatch();
    await fresh;
  }
  expect(await fresh).toEqual([]);
  expect(originalRead).not.toHaveBeenCalled();
  expect(execute).toHaveBeenCalledTimes(1);
  expect(replacementDispatch).not.toHaveBeenCalled();
});

it.each(["paid_cycle", "settled_intent"] as const)("the retry driver filters %s before LIMIT without starving unpaid work", async kind => {
  const stale: Renewal[] = [];
  for (let n = 0; n < 2; n++) {
    const f = await renewal(h.pool), original = await prepareOriginal(h.pool, f), b = bind(f);
    await createNativeRetryDriver(b.retryOptions).propagateFailure(f.operation, `failure:${f.operation}`, failure());
    if (kind === "paid_cycle") await h.pool.query("UPDATE public.subscription_cycles SET status='paid' WHERE id=$1", [original.cycleId]);
    else await h.pool.query("UPDATE public.commerce_settlement_intents SET status='settled',settled_at=$2 WHERE id=$1", [original.settlementIntentId, later(23)]);
    await h.pool.query("UPDATE public.subscription_retry_obligations SET next_retry_at=$2 WHERE renewal_operation_id=$1", [f.operation, later(23)]);
    stale.push(f);
  }
  const f = await renewal(h.pool), b = bind(f);
  await prepareOriginal(h.pool, f);
  const driver = createNativeRetryDriver(b.retryOptions);
  await driver.propagateFailure(f.operation, `failure:${f.operation}`, failure());
  expect(await driver.run(later(26), 1)).toEqual([{ operationId: f.operation, status: "succeeded" }]);
  expect(b.execute).toHaveBeenCalledTimes(1);
  for (const prior of stale) expect(await createPostgresRetryStore(h.pool).read(prior.operation)).toMatchObject({ state: "waiting" });
  for (const fixture of [...stale, f]) await unchangedIdentity(h.pool, fixture);
});

it("shares one slot or two among saturated retry lanes across restarted drivers", async () => {
  const fixtures = new Map<string, { f: Renewal; b: ReturnType<typeof bind>; method: string }>();
  const prepared = new Set<string>();
  const store = createPostgresRetryStore(h.pool);
  const scope = `fixture:retry-rotation:${randomUUID()}`;
  const now = later(26);
  for (let index = 0; index < 4; index++) {
    const f = await nativeRenewal(h.pool), b = bind(f), method = `fixture-method:${f.subscription}`;
    await recordRenewalMethod(h.pool, f, method);
    fixtures.set(f.subscription, { f, b, method });
    b.method(method);
    b.decline();
    expect(await b.binding.services.run()).toMatchObject({ renewals: [{ status: "refused" }] });
  }
  for (const { f, method } of [...fixtures.values()].slice(0, 2)) {
    const original = (await store.read(f.operation))!;
    await store.prepare(f.operation, `prepare:${f.operation}`, { ...request({ ...f, original }), paymentMethodRef: method }, now);
    prepared.add(f.operation);
  }
  const interrupted = await nativeRenewal(h.pool), interruptedBinding = bind(interrupted);
  fixtures.set(interrupted.subscription, { f: interrupted, b: interruptedBinding, method: "unused-for-propagation" });
  await prepareOriginal(h.pool, interrupted);
  const failureKey = `interrupted:${interrupted.operation}`;
  await store.applyFailure(interrupted.operation, failureKey, failure(0, later(10)));
  expect(await store.failureProgress(interrupted.operation, failureKey)).toEqual({ replayed: true, caseAdvanced: false });
  const first = [...fixtures.values()][0]!.b;
  const dispatch = vi.fn(async () => ({ status: "pending" as const, externalAttemptRef: "fresh-attempt" }));
  const sqlErrors: unknown[] = [];
  const observe = vi.fn(async () => { throw new Error("simulate worker loss after claim"); });
  const create = (population: string, admittedLanes?: number[]) => createNativeRetryDriver({
    ...first.retryOptions, population,
    executor: { async query(sql, values) {
      try {
        const result = await first.retryOptions.executor.query(sql, values);
        if (!admittedLanes || !sql.includes("SELECT * FROM public.subscription_retry_job_candidates(")) return result;
        // Observe actual SQL admission without consuming these same fixtures.
        admittedLanes.push(...result.rows.map(row => {
          const operation = String(row.renewal_operation_id);
          return prepared.has(operation) ? 0 : operation === interrupted.operation ? 2 : 1;
        }));
        return { rows: [] };
      } catch (error) { sqlErrors.push(error); throw error; }
    } },
    decode: wire => fixtures.get(String(wire.subscriptionId))!.b.codec.decode(wire),
    readFrozenMandate: async snapshot => ({ authorized: true, authorizationRef: snapshot.authorizationRef,
      paymentMethodRef: fixtures.get(snapshot.subscriptionId)!.method }),
    retryInput: (snapshot, row) => fixtures.get(snapshot.subscriptionId)!.b.retryOptions.retryInput(snapshot, row),
    payments: { execute: dispatch, readOutcome: observe },
  });
  expect(await create(scope).run(now, 0)).toEqual([]);
  const admittedLanes: number[] = [];
  for (let run = 0; run < 3; run++) await create(`${scope}:limit-two`, admittedLanes).run(now, 2);
  expect(admittedLanes).toEqual([0, 1, 1, 2, 2, 0]);
  const [firstResult] = await create(scope).run(now, 1, { diagnostics: true });
  expect(prepared.has(firstResult.operationId)).toBe(true);
  expect(firstResult).toMatchObject({ status: "error", reason: "retry_row_failed" });
  expect(dispatch).not.toHaveBeenCalled();
  expect((await h.pool.query(`SELECT last_lane FROM public.subscription_retry_queue_turns WHERE population=$1`, [scope])).rows)
    .toEqual([{ last_lane: 0 }]);
  await create(`${scope}:another`).run(now, 1);
  // A different scope's readback cannot advance this scope's durable choice.
  const [next] = await create(scope).run(now, 1, { diagnostics: true });
  expect(prepared.has(next.operationId)).toBe(false);
  expect(sqlErrors).toEqual([]);
  expect(next).toMatchObject({ status: "error", reason: "retry_row_failed" });
  expect(dispatch).toHaveBeenCalledTimes(1);
  expect((await h.pool.query(`SELECT last_lane FROM public.subscription_retry_queue_turns WHERE population=$1`, [scope])).rows)
    .toEqual([{ last_lane: 1 }]);
  expect((await h.pool.query(`SELECT leased.available_at FROM public.subscription_retry_readback_leases leased
    JOIN public.subscription_retry_obligations o ON o.id=leased.obligation_id WHERE o.renewal_operation_id=$1`,
  [firstResult.operationId])).rows).toEqual([{ available_at: new Date(Date.parse(now) + 30_000) }]);
  expect(await store.read(firstResult.operationId)).toMatchObject({ state: "prepared", externalAttemptSequence: 1 });
  expect(await create(scope).run(now, 1)).toEqual([]);
  expect(await store.failureProgress(interrupted.operation, failureKey)).toEqual({ replayed: true, caseAdvanced: true });
  expect(dispatch).toHaveBeenCalledTimes(1);
  expect((await h.pool.query(`SELECT last_lane FROM public.subscription_retry_queue_turns WHERE population=$1`, [scope])).rows)
    .toEqual([{ last_lane: 2 }]);
});

it.each(["missing", "mismatched"] as const)("holds a prepared head with a %s receipt so the next row is observed", async damaged => {
  const store = createPostgresRetryStore(h.pool), now = later(26);
  const fixtures = new Map<string, { fixture: Renewal; host: ReturnType<typeof bind>; method: string }>();
  for (let index = 0; index < 2; index++) {
    const fixture = await nativeRenewal(h.pool), host = bind(fixture), method = `fixture-method:${fixture.subscription}`;
    await recordRenewalMethod(h.pool, fixture, method);
    host.method(method);
    host.decline();
    expect(await host.binding.services.run()).toMatchObject({ renewals: [{ status: "refused" }] });
    fixtures.set(fixture.subscription, { fixture, host, method });
  }
  for (const { fixture, method } of fixtures.values()) {
    const original = (await store.read(fixture.operation))!;
    await store.prepare(fixture.operation, `prepare:${fixture.operation}`,
      { ...request({ ...fixture, original }), paymentMethodRef: method }, now);
  }
  const { rows: [head, next] } = await h.pool.query(`SELECT o.id,o.renewal_operation_id FROM public.subscription_retry_obligations o
    JOIN public.subscriptions s ON s.id=o.subscription_id WHERE s.status='active' ORDER BY o.id`);
  if (damaged === "missing") {
    await h.pool.query("DELETE FROM public.subscription_retry_receipts WHERE obligation_id=$1 AND kind='prepare'", [head.id]);
  } else {
    await h.pool.query(`UPDATE public.subscription_retry_receipts SET result=jsonb_set(result,'{attemptSequence}','99')
      WHERE obligation_id=$1 AND kind='prepare'`, [head.id]);
  }
  const execute = vi.fn(), readOutcome = vi.fn(async () => { throw new Error("simulated unavailable provider"); });
  const options = { ...[...fixtures.values()][0]!.host.retryOptions, population: `fixture:malformed:${randomUUID()}`,
    decode: (wire: Record<string, unknown>) => fixtures.get(String(wire.subscriptionId))!.host.codec.decode(wire),
    payments: { execute, readOutcome } };
  expect(await createNativeRetryDriver(options).run(now, 1, { diagnostics: true })).toEqual([{
    operationId: head.renewal_operation_id,
    ...(damaged === "missing" ? { status: "error", reason: "prepared_receipt_missing" }
      : { status: "awaiting_provider", reason: "prepared_attempt_mismatch" }),
  }]);
  expect(readOutcome).not.toHaveBeenCalled();
  expect(await createNativeRetryDriver(options).run(now, 1)).toEqual([{ operationId: next.renewal_operation_id, status: "error" }]);
  expect(readOutcome).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ obligationId: next.id, attemptSequence: 1 }), expect.anything());
  expect(execute).not.toHaveBeenCalled();
  expect((await h.pool.query(`SELECT attempt_sequence,available_at FROM public.subscription_retry_readback_leases WHERE obligation_id=$1`,
    [head.id])).rows).toEqual([{ attempt_sequence: 1, available_at: new Date(Date.parse(now) + 30_000) }]);
});

it("every composed schema probe resolves its own installed object without assuming the M10 suffix is last", async () => {
  const f = await renewal(h.pool), b = bind(f);
  for (const object of b.binding.schema.objects) {
    const reference = object.kind === "function" ? `${object.name}(${object.signature})` : object.name;
    const result = object.kind === "function"
      ? await h.pool.query("SELECT to_regprocedure($1) IS NOT NULL AS present", [reference])
      : await h.pool.query("SELECT to_regclass($1) IS NOT NULL AS present", [reference]);
    expect(result.rows[0].present, reference).toBe(true);
  }
  const files = ["20261022160000_subscription_retry_lifecycle.sql", "20261024170000_subscription_command_lifecycle.sql", "20261024180000_subscription_stock_wait.sql"];
  for (const file of files) {
    const applied = await h.pool.query("SELECT position FROM public.platform_schema_migrations WHERE catalog_path=$1", [`db/platform/migrations/${file}`]);
    expect(applied.rows, file).toHaveLength(1);
  }
});

it("ambiguous logical-cycle history refuses before the original claim, prepare or charge", async () => {
  const f = await renewal(h.pool), b = bind(f);
  b.snapshot.cycle = { status: "ambiguous", logicalCycleNumber: null, nativeRenewalCounter: 2, activationCycleId: null, reason: "unknown_activation" };
  const before = await allPublicRows(h.pool);
  expect(await b.binding.services.run()).toMatchObject({ renewals: [{ subscriptionId: f.subscription, status: "error", reason: "renewal_processing_failed" }] });
  expect(b.execute).not.toHaveBeenCalled(); expect(await allPublicRows(h.pool)).toEqual(before);
});

// Hold the gate only at row admission, after the run's unchanged expiry prelude.
it("completes a stock-wait busy-only run without an error row or new ledger outcome", async () => {
  const f = await renewal(h.pool, 0);
  expect(await bind(f).binding.services.run()).toMatchObject({ renewals: [{ status: "refused", reason: "inventory_unavailable" }] });
  const blocker = await h.pool.connect();
  let admissions = 0;
  let before: Awaited<ReturnType<typeof allPublicRows>> | undefined;
  const b = bind(f, true, undefined, async sql => {
    if (sql.includes("public.subscription_stock_wait_admit(")) {
      admissions++;
      // Candidate discovery has already recorded its unchanged fairness timestamp.
      before = await allPublicRows(h.pool);
      await blocker.query("SELECT pg_advisory_xact_lock(846832106,1)");
    }
  });
  b.time(later(2));
  try {
    await blocker.query("BEGIN");
    expect(await b.binding.services.run()).toEqual({ retries: [], renewals: [] });
    expect(admissions).toBe(1);
    expect(b.execute).not.toHaveBeenCalled();
    expect(before).toBeDefined();
    expect(await allPublicRows(h.pool)).toEqual(before);
  } finally { await blocker.query("ROLLBACK"); blocker.release(); }
}, 10_000);


async function provePopulationIsolation(population: "normal" | "stock") {
  const bad = await renewal(h.pool, population === "stock" ? 0 : 10, 1, `00000000-${randomUUID().slice(9)}` as ReturnType<typeof randomUUID>);
  if (population === "stock") {
    expect(await bind(bad).binding.services.run()).toMatchObject({ renewals: [{ status: "refused" }] });
  }
  const before = (await h.pool.query("SELECT * FROM public.subscription_renewal_operations WHERE id=$1", [bad.operation])).rows;
  for (let run = 0; run < 2; run++) {
    // Each run has a later healthy obligation; the unchanged bad row remains first.
    const healthy = await renewal(h.pool, 10, 1, `ffffffff-${randomUUID().slice(9)}` as ReturnType<typeof randomUUID>), b = bind(healthy, true, bad);
    b.time(later(2 + run)); // Stock candidates become eligible after their existing claim lease expires.
    const result = await b.binding.services.run();
    expect(result).toMatchObject({ renewals: [
      { subscriptionId: bad.subscription, identityKey: bad.identity, status: "error", reason: "renewal_processing_failed" },
      { subscriptionId: healthy.subscription, status: "succeeded" },
    ] });
    expect(b.execute).toHaveBeenCalledTimes(1);
    expect((await h.pool.query("SELECT * FROM public.subscription_renewal_operations WHERE id=$1", [bad.operation])).rows).toEqual(before);
    await unchangedIdentity(h.pool, healthy);
  }
}
it.each(["normal", "stock"] as const)("isolates an earlier ambiguous %s row across consecutive population runs", provePopulationIsolation);
it.each(["normal", "stock"] as const)("the %s population witness rejects the no-isolation mutant", async population => {
  const mutant = vi.spyOn(renewalExecution, "runRenewalBatchRows").mockImplementation(async (rows, run) => {
    const results: AutomaticRenewalRunResult[] = [];
    for (const row of rows) results.push(await run(row));
    return results;
  });
  try { await expect(provePopulationIsolation(population)).rejects.toThrow("cycle_correlation_required"); }
  finally { mutant.mockRestore(); }
});

it("escalates a crashed prepared retry past preparedTimeoutMs out of the 30s loop without re-preparing (R-17)", async () => {
  await h.pool.query("UPDATE public.subscriptions SET status = 'cancelled' WHERE status = 'active'");
  const f = await renewal(h.pool), b = bind(f);
  b.decline();
  expect(await b.binding.services.run()).toMatchObject({ renewals: [{ status: "refused" }] });

  const preparedAt = later(26);
  const beforeTimeoutAt = new Date(Date.parse(preparedAt) + 19 * 60_000).toISOString();
  const timeoutAt = new Date(Date.parse(preparedAt) + 20 * 60_000).toISOString();
  const afterEscalationAt = new Date(Date.parse(preparedAt) + 25 * 60_000).toISOString();

  const alerts: Array<{ operationId: string; attemptSequence: number; reason: string }> = [];
  const execute = vi.fn(async () => { throw new Error("simulated_crash_between_prepare_and_execute"); });
  const readOutcome = vi.fn(async () => { throw new Error("payment_control_result_active_attempt_not_found"); });
  const driver = createNativeRetryDriver({
    ...b.retryOptions,
    population: `fault:${randomUUID()}`,
    preparedTimeoutMs: 20 * 60_000,
    onPreparedEscalation: alert => { alerts.push(alert); },
    payments: { execute, readOutcome },
  });

  // 1. Crash occurs after prepare commits: row stays prepared and must never re-prepare.
  expect(await driver.run(preparedAt, 1, { diagnostics: true })).toEqual([
    { operationId: f.operation, status: "error", reason: "retry_row_failed" },
  ]);
  expect(execute).toHaveBeenCalledTimes(1);

  // 2. Polling before preparedTimeoutMs stays on the readback path without re-executing or escalating.
  expect(await driver.run(beforeTimeoutAt, 1, { diagnostics: true })).toEqual([
    { operationId: f.operation, status: "error", reason: "provider_attempt_missing" },
  ]);
  const obligationId = (await h.pool.query(
    "SELECT id FROM public.subscription_retry_obligations WHERE renewal_operation_id = $1",
    [f.operation],
  )).rows[0].id as string;
  expect((await h.pool.query("SELECT public.subscription_retry_decision($1, $2::timestamptz) AS decision", [obligationId, beforeTimeoutAt])).rows[0].decision)
    .toEqual({ route: "reconcile", reconcileReason: "prepared" });
  expect(execute).toHaveBeenCalledTimes(1);
  expect(readOutcome).toHaveBeenCalledTimes(1);
  expect(alerts).toEqual([]);

  // 3. Exactly at the configured deadline, escalates into an explicit actionable state (even without diagnostics flag) and emits alert.
  expect(await driver.run(timeoutAt, 1)).toEqual([
    { operationId: f.operation, status: "prepared_timeout_escalated" },
  ]);
  expect(execute).toHaveBeenCalledTimes(1);
  expect(readOutcome).toHaveBeenCalledTimes(2);
  expect(alerts).toEqual([expect.objectContaining({
    operationId: f.operation,
    attemptSequence: 1,
    preparedAt, escalatedAt: timeoutAt,
    reason: "provider_attempt_missing",
  })]);

  // 4. Financial dispatch fence remains prepared, read decision surfaces prepared_timeout_escalated, and subsequent polls never re-select the row.
  expect(await createPostgresRetryStore(h.pool).read(f.operation)).toMatchObject({ state: "prepared", externalAttemptSequence: 1 });
  const escalatedDecision = (await h.pool.query(
    "SELECT public.subscription_retry_decision($1, $2::timestamptz) AS decision",
    [obligationId, afterEscalationAt],
  )).rows[0].decision;
  expect(escalatedDecision).toMatchObject({
    route: "reconcile",
    reconcileReason: "prepared_timeout_escalated",
    escalationReason: "provider_attempt_missing",
  });
  expect(new Date(escalatedDecision.escalatedAt).toISOString()).toBe(timeoutAt);
  expect(Date.parse(escalatedDecision.preparedAt)).not.toBeNaN();
  const lease = (await h.pool.query(
    `SELECT e.escalated_at, e.escalation_reason
     FROM public.subscription_retry_prepared_escalations e
     JOIN public.subscription_retry_obligations o ON o.id = e.obligation_id
     WHERE o.renewal_operation_id = $1`,
    [f.operation],
  )).rows[0];
  expect(lease).toEqual({ escalated_at: new Date(timeoutAt), escalation_reason: "provider_attempt_missing" });

  expect(await driver.run(afterEscalationAt, 1, { diagnostics: true })).toEqual([]);
  expect(readOutcome).toHaveBeenCalledTimes(2);
});

it.each(["locked", "superseded"] as const)("withholds a prepared escalation when the selected attempt is %s", async race => {
  const f = await renewal(h.pool), original = await prepareOriginal(h.pool, f), b = bind(f);
  await recordRenewalMethod(h.pool, f);
  const store = createPostgresRetryStore(h.pool);
  const owner = createNativeRetryDriver(b.retryOptions);
  await owner.propagateFailure(f.operation, `initial:${f.operation}`, failure());
  const prepare = (sequence: number, at: string) => store.prepare(f.operation,
    `prepare:${f.operation}:${sequence}`, request({ ...f, original }), at);
  const first = await prepare(1, later(24));
  const now = later(26), deadline = Date.parse(now) + 30_000;
  const locker = await h.pool.connect();
  const execute = vi.fn(), alert = vi.fn();
  const readOutcome = vi.fn(async () => {
    if (race === "locked") {
      // Claim must succeed before the competing transaction acquires this row.
      await locker.query("SELECT id FROM public.subscription_retry_obligations WHERE id=$1 FOR UPDATE", [first.obligationId]);
      throw new Error("payment_control_result_active_attempt_not_found");
    }
    // While the first read is outstanding another worker advances the generation.
    await owner.propagateFailure(f.operation, `next:${f.operation}`, failure(1, later(27)));
    await prepare(2, later(100));
    return { ...await b.retryOptions.payments.readOutcome(first), disposition: "ambiguous" as const,
      reason: "provider_capture_manual_review" };
  });
  const options = { ...b.retryOptions, payments: { execute, readOutcome }, onPreparedEscalation: alert };
  const escalation = async () => (await locker.query(
    "SELECT attempt_sequence, escalated_at FROM public.subscription_retry_prepared_escalations WHERE obligation_id=$1",
    [first.obligationId])).rows;
  try {
    await locker.query("BEGIN");
    const result = await createNativeRetryDriver(options).run(now, 1, { diagnostics: true })
      .finally(async () => { await locker.query("ROLLBACK"); });
    expect(readOutcome).toHaveBeenCalledOnce();
    expect(execute).not.toHaveBeenCalled();
    expect(await escalation()).toEqual([]);
    expect(await store.read(f.operation)).toMatchObject({ state: "prepared", externalAttemptSequence: race === "locked" ? 1 : 2 });
    expect((await locker.query("SELECT attempt_sequence, available_at FROM public.subscription_retry_readback_leases WHERE obligation_id=$1",
      [first.obligationId])).rows).toEqual([{ attempt_sequence: 1, available_at: new Date(deadline) }]);
    expect.soft(alert).not.toHaveBeenCalled();
    expect(result).toEqual([{ operationId: f.operation, ...(race === "locked"
      ? { status: "error", reason: "provider_attempt_missing" }
      : { status: "awaiting_provider", reason: "provider_capture_manual_review" }) }]);
    if (race === "superseded") return;

    const restarted = createNativeRetryDriver(options);
    expect(await restarted.run(new Date(deadline - 1).toISOString(), 1)).toEqual([]);
    const due = new Date(deadline).toISOString();
    readOutcome.mockRejectedValueOnce(new Error("payment_control_result_active_attempt_not_found"));
    expect(await restarted.run(due, 1)).toEqual([{ operationId: f.operation, status: "prepared_timeout_escalated" }]);
    expect(await escalation()).toEqual([{ attempt_sequence: 1, escalated_at: new Date(deadline) }]);
    expect(alert).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      operationId: f.operation, obligationId: first.obligationId, attemptSequence: 1,
      escalatedAt: due, reason: "provider_attempt_missing",
    }));
    expect(await restarted.run(later(100), 1)).toEqual([]);
    expect(readOutcome).toHaveBeenCalledTimes(2);
    expect(execute).not.toHaveBeenCalled();
    expect(await store.read(f.operation)).toMatchObject({ state: "prepared", externalAttemptSequence: 1 });
  } finally {
    locker.release();
  }
});

it("bounds subscription_stock_wait_job candidate cursor scans with SQL LIMIT (R-17)", async () => {
  await h.pool.query("UPDATE public.subscriptions SET status = 'cancelled' WHERE status = 'active'");
  for (const signature of [
    "public.subscription_stock_wait_job_candidates_bounded(integer,timestamp with time zone)",
    "public.subscription_stock_wait_job_close_stale_bounded(integer,timestamp with time zone)",
  ]) {
    const def = (await h.pool.query("SELECT pg_get_functiondef(to_regprocedure($1)) AS sql", [signature])).rows[0]?.sql as string;
    expect(def).toMatch(/\bLIMIT\s+LEAST\(/u);
  }
  const f1 = await renewal(h.pool, 0);
  expect(await bind(f1).binding.services.run()).toMatchObject({ renewals: [{ status: "refused", reason: "inventory_unavailable" }] });
  const f2 = await renewal(h.pool, 0);
  expect(await bind(f2).binding.services.run()).toMatchObject({ renewals: [{ status: "refused", reason: "inventory_unavailable" }] });
  const rows = (await h.pool.query("SELECT * FROM public.subscription_stock_wait_job_candidates_bounded(1, $1::timestamptz)", [later(2)])).rows;
  expect(rows).toHaveLength(1);
});
