import { createManagedCommerceOmsPort } from "../../src/commerce/adapters/managed/commerceOmsPort.js";
import { describe, expect, expectTypeOf, it } from "vitest";
import { z } from "zod";
import { buildOmsOrderDetailResponse, buildOmsOrderListResponse } from "../../src/commerce/model/omsReadModel.js";
import { adminCommerceOrderDetailResponseSchema, omsOrderDetailSchema } from "../../src/commerce/oms/omsContracts.js";
import { getCommerceOmsOrderDetail, getCommerceOmsOrderDetails, listCommerceOmsOrders } from "../../src/commerce/adapters/managed/oms/readQueries.js";
import { CommerceOmsPersistenceError } from "../../src/commerce/oms/omsPorts.js";
import type { OmsOrderRow, CommerceOmsStore, ManagedQueryBuilder, ManagedQueryResult, OmsManagedReadProjections } from "../../src/commerce/contracts/index.js";
import { FakeOmsClient } from "./managedReadQueriesTestKit.js";
import { ORDER_A, order as makeOrder, paymentIntent as makePaymentIntent } from "./managedReadQueries.fixtures.js";
const order = ORDER_A as OmsOrderRow;
const detailInput = { order, paymentIntent: null, paymentAttempts: [], paymentTransitions: [], holds: [], operations: [], subscriptionCycleStatus: null };
describe("neutral OMS read-model composition", () => {
  it("returns an unprojected row without private identity or provider assumptions", () => {
    const detail = buildOmsOrderDetailResponse(detailInput);
    expect(detail.order).toMatchObject({ orderId: order.id, customer: null, providerOpsStatus: "none", providerOpsSla: null, providerOrderId: null, paymentStatus: "not_started", attentionReason: "payment_required" });
    expect(Object.keys(detail.order)).not.toContain("exampleExtension");
    expect(detail.order.fulfillmentHealth).toEqual({ healthStatus: "ok", attentionReasons: [], oldestAgeSeconds: null, opaqueIds: { orderId: order.id, fulfillmentOrderId: null, outboxEventId: null, dispatchRefFulfillmentOrderId: null, latestEvidenceFulfillmentOrderId: null } });
    const list = buildOmsOrderListResponse({ orders: [order], paymentIntents: [], activeHoldCounts: {}, totalCount: 1, page: 1, pageSize: 25 });
    expect(list.orders[0]).toMatchObject({ orderId: order.id, attentionReason: detail.order.attentionReason, nextAction: detail.order.nextAction });
    expect(list.summaryTotals.gmv).toEqual({ amountMinor: 0, currency: "XXX" });
  });
  it("preserves opaque host fields and provider facts through the injected final schema", () => {
    const bound = adminCommerceOrderDetailResponseSchema.extend({ order: omsOrderDetailSchema.extend({ exampleExtension: z.object({ token: z.string() }).strict() }) });
    const result = buildOmsOrderDetailResponse({ ...detailInput, projections: { providerOps: () => ({ status: "example_stage", sla: null, providerOrderId: "example-provider-order" }), detailFields: () => ({ exampleExtension: { token: "example" } }), parseDetail: value => bound.parse(value) } });
    expect(bound.parse(result).order.exampleExtension).toEqual({ token: "example" });
    expect(result.order.providerOpsStatus).toBe("example_stage");
  });
  it("hydrates a neutral managed order without invoking any provider projection or lifecycle writer", async () => {
    const store = new FakeOmsClient({ rpcData: {}, rows: { commerce_orders: [order] } });
    const detail = await getCommerceOmsOrderDetail(store, { orderId: order.id });
    expect(detail?.order.orderId).toBe(order.id);
    expect(store.rpcCalls).toEqual([{ functionName: "commerce_oms_resolve_delivery_contact_v1", args: { p_order_id: order.id } }]);
    expect(store.tablesRead).not.toContain("inbound_provider_events");
    expect(store.tablesRead).not.toContain("fulfillment_provider_stock_current");
  });
});

// Keep this client literal limited to the public structural contract. The usual
// fake builder has extra methods and can hide an undeclared required capability.
const declaredQueryMethods = ["select", "order", "eq", "is", "in", "gte", "lte", "ilike", "insert", "update", "range", "maybeSingle", "then"] as const;
class DeclaredOmsStore implements CommerceOmsStore {
  readonly queries: ManagedQueryBuilder[] = [];
  async rpc(functionName: string) {
    return { data: functionName === "commerce_oms_admin_list_queue"
      ? { orderIds: [order.id], totalCount: 1 }
      : { resolutionVersion: 1, scope: "missing", baseline: null, contact: null, contactDigest: null }, error: null };
  }
  query(table: string): ManagedQueryBuilder {
    const rows = table === "commerce_orders" ? [order] : [];
    const result: ManagedQueryResult = { data: rows, error: null };
    const query: ManagedQueryBuilder = {
      select() { return query; }, order() { return query; }, eq() { return query; }, is() { return query; }, in() { return query; },
      gte() { return query; }, lte() { return query; }, ilike() { return query; },
      insert() { return query; }, update() { return query; },
      range: async () => result,
      maybeSingle: async () => ({ data: rows[0] ?? null, error: null }),
      then(onfulfilled, onrejected) { return Promise.resolve(result).then(onfulfilled, onrejected); },
    };
    this.queries.push(query);
    return query;
  }
}
it.each(["list", "detail"] as const)("hydrates %s using exactly the declared query capability", async view => {
  expectTypeOf<keyof ManagedQueryBuilder>().toEqualTypeOf<typeof declaredQueryMethods[number]>();
  const store = new DeclaredOmsStore();
  const queries = store.queries;
  if (view === "list") expect((await listCommerceOmsOrders(store, { page: 1, pageSize: 25, sort: "created_desc" })).orders[0]?.orderId).toBe(order.id);
  else expect((await getCommerceOmsOrderDetail(store, { orderId: order.id }))?.order.orderId).toBe(order.id);
  for (const query of queries) expect(Object.keys(query).sort()).toEqual([...declaredQueryMethods].sort());
});

it.each(["list", "detail"] as const)("hydrates %s through the public adapter factory with the declared class client", async view => {
  const store = new DeclaredOmsStore();
  const port = createManagedCommerceOmsPort(store, { queries: store });
  if (view === "list") expect((await port.listOrders({ page: 1, pageSize: 25, sort: "created_desc" })).orders[0]?.orderId).toBe(order.id);
  else expect((await port.getOrderDetail({ orderId: order.id }))?.order.orderId).toBe(order.id);
  for (const query of store.queries) expect(Object.keys(query).sort()).toEqual([...declaredQueryMethods].sort());
});

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks(turns = 12) {
  for (let i = 0; i < turns; i += 1) await Promise.resolve();
}

function makeOrderId(index: number): string {
  return `42222222-2222-4222-8222-${String(index).padStart(12, "0")}`;
}

function wrapQueryThen(
  store: CommerceOmsStore,
  onTableThen: (table: string, base: PromiseLike<ManagedQueryResult>) => PromiseLike<ManagedQueryResult>,
): CommerceOmsStore {
  return {
    rpc: (fn, args) => store.rpc(fn, args),
    query(table: string): ManagedQueryBuilder {
      const inner = store.query(table);
      const wrapped: ManagedQueryBuilder = {
        select(cols) { inner.select(cols); return wrapped; },
        order(col, opts) { inner.order(col, opts); return wrapped; },
        eq(col, val) { inner.eq(col, val); return wrapped; },
        is(col, val) { inner.is(col, val); return wrapped; },
        in(col, vals) { inner.in(col, vals); return wrapped; },
        gte(col, val) { inner.gte(col, val); return wrapped; },
        lte(col, val) { inner.lte(col, val); return wrapped; },
        ilike(col, val) { inner.ilike(col, val); return wrapped; },
        insert(vals) { inner.insert(vals); return wrapped; },
        update(vals) { inner.update(vals); return wrapped; },
        range: (from, to) => inner.range(from, to),
        maybeSingle: () => inner.maybeSingle(),
        then(onfulfilled, onrejected) {
          return onTableThen(table, inner).then(onfulfilled, onrejected);
        },
      };
      return wrapped;
    },
  };
}

describe("OMS readQueries parallelization and bounded concurrency", () => {
  it("runs readActivePaymentAttempts in parallel with stage-2 list reads in listCommerceOmsOrders", async () => {
    const attemptId = "72222222-2222-4222-8222-000000000001";
    const fulfillmentOrderId = "52222222-2222-4222-8222-000000000001";
    const intent = { ...makePaymentIntent(order.id), active_attempt_id: attemptId };
    const baseStore = new FakeOmsClient({
      rpcData: { orderIds: [order.id], totalCount: 1 },
      rows: {
        commerce_orders: [order],
        commerce_payment_intents: [intent],
        commerce_payment_attempts: [{
          id: attemptId,
          payment_intent_id: intent.id,
          status: "succeeded",
          provider: "example",
          provider_attempt_id: "pa_1",
          next_action_kind: null,
          updated_at: "2026-06-05T10:02:00+00:00",
        }],
        commerce_fulfillment_orders: [{ id: fulfillmentOrderId, order_id: order.id, sequence_no: 0, status: "created" }],
      },
    });
    const started: string[] = [];
    const attemptsStarted = deferred();
    const opsStarted = deferred();
    const attemptsGate = deferred();
    const opsGate = deferred();
    const store = wrapQueryThen(baseStore, async (table, base) => {
      if (table === "commerce_payment_attempts") {
        started.push("paymentAttempts");
        attemptsStarted.resolve();
        await attemptsGate.promise;
      }
      return base;
    });
    const projections: OmsManagedReadProjections = {
      readFulfillmentOperations: async () => {
        started.push("fulfillmentOperations");
        opsStarted.resolve();
        await opsGate.promise;
        return [];
      },
    };

    const listPromise = listCommerceOmsOrders(store, { page: 1, pageSize: 25, sort: "created_desc" }, { projections });
    await Promise.all([attemptsStarted.promise, opsStarted.promise]);

    expect(started).toEqual(expect.arrayContaining(["paymentAttempts", "fulfillmentOperations"]));
    attemptsGate.resolve();
    opsGate.resolve();

    const result = await listPromise;
    expect(result.orders).toHaveLength(1);
    expect(result.orders[0]?.orderId).toBe(order.id);
  });

  it("handles empty list and propagates payment attempt read errors in listCommerceOmsOrders", async () => {
    const emptyStore = new FakeOmsClient({ rpcData: { orderIds: [], totalCount: 0 }, rows: {} });
    const empty = await listCommerceOmsOrders(emptyStore, { page: 1, pageSize: 25, sort: "created_desc" });
    expect(empty.orders).toEqual([]);
    expect(emptyStore.tablesRead).toEqual([]);

    const attemptErrorStore = new FakeOmsClient({
      rpcData: { orderIds: [order.id], totalCount: 1 },
      rows: {
        commerce_orders: [order],
        commerce_payment_intents: [{ ...makePaymentIntent(order.id), active_attempt_id: "att-1" }],
      },
      selectErrors: [{ table: "commerce_payment_attempts", whenColumnsInclude: "provider_attempt_id", error: { message: "attempt boom" } }],
    });
    await expect(listCommerceOmsOrders(attemptErrorStore, { page: 1, pageSize: 25, sort: "created_desc" }))
      .rejects.toThrow(new CommerceOmsPersistenceError("Commerce OMS payment attempt list read failed"));
  });

  it("runs readProviderStockCurrent in parallel with detail expansion reads and preserves error precedence", async () => {
    const baseStore = new FakeOmsClient({ rpcData: {}, rows: { commerce_orders: [order] } });
    const started: string[] = [];
    const commStarted = deferred();
    const stockStarted = deferred();
    const commGate = deferred();
    const stockGate = deferred();
    const store = wrapQueryThen(baseStore, async (table, base) => {
      if (table === "communication_email_deliveries") {
        started.push("communication");
        commStarted.resolve();
        await commGate.promise;
      }
      return base;
    });

    const detailPromise = getCommerceOmsOrderDetail(store, { orderId: order.id }, {
      projections: {
        readProviderStockCurrent: async () => {
          started.push("stock");
          stockStarted.resolve();
          await stockGate.promise;
          return [];
        },
      },
    });
    await Promise.all([commStarted.promise, stockStarted.promise]);

    expect(started).toEqual(expect.arrayContaining(["communication", "stock"]));
    commGate.resolve();
    stockGate.resolve();
    const detail = await detailPromise;
    expect(detail?.order.orderId).toBe(order.id);

    // Precedence 1: expansion error beats readProviderStockCurrent rejection
    const expansionErrorStore = new FakeOmsClient({
      rpcData: {},
      rows: { commerce_orders: [order] },
      selectErrors: [{ table: "communication_email_deliveries", whenColumnsInclude: "template_slug", error: { message: "comm err" } }],
    });
    await expect(getCommerceOmsOrderDetail(expansionErrorStore, { orderId: order.id }, {
      projections: {
        readProviderStockCurrent: async () => {
          throw new Error("stock err");
        },
      },
    })).rejects.toThrow(new CommerceOmsPersistenceError("Commerce OMS detail expansion read failed"));

    // Precedence 2: readInboundEvents rejection beats readProviderStockCurrent rejection
    const okStore = new FakeOmsClient({ rpcData: {}, rows: { commerce_orders: [order] } });
    await expect(getCommerceOmsOrderDetail(okStore, { orderId: order.id }, {
      projections: {
        readInboundEvents: async () => {
          throw new Error("inbound err");
        },
        readProviderStockCurrent: async () => {
          throw new Error("stock err");
        },
      },
    })).rejects.toThrow("inbound err");

    // Precedence 3: readProviderStockCurrent rejection surfaces when expansion and inbound succeed
    await expect(getCommerceOmsOrderDetail(okStore, { orderId: order.id }, {
      projections: {
        readInboundEvents: async () => [],
        readProviderStockCurrent: async () => {
          throw new Error("stock err");
        },
      },
    })).rejects.toThrow("stock err");
  });

  it("bounds getCommerceOmsOrderDetails concurrency to 5 and preserves request order across duplicates and missing ids", async () => {
    const orders = Array.from({ length: 12 }, (_, idx) => makeOrder(makeOrderId(idx + 1), `OMS-CONC-${idx + 1}`));
    const baseStore = new FakeOmsClient({
      rpcData: {},
      rows: { commerce_orders: orders },
    });
    let inFlight = 0;
    let maxInFlight = 0;
    const gates: Array<{ orderId: string; gate: ReturnType<typeof deferred> }> = [];
    const store: CommerceOmsStore = {
      query: (table) => baseStore.query(table),
      rpc: async (fn, args) => {
        if (fn !== "commerce_oms_resolve_delivery_contact_v1") return baseStore.rpc(fn, args);
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        const gate = deferred();
        gates.push({ orderId: String(args.p_order_id), gate });
        try {
          await gate.promise;
          return await baseStore.rpc(fn, args);
        } finally {
          inFlight -= 1;
        }
      },
    };

    const reversedIds = [...orders].reverse().map((o) => o.id);
    const batchPromise = getCommerceOmsOrderDetails(store, reversedIds);
    await flushMicrotasks();

    // First wave must start exactly 5 concurrent order detail hydrations.
    expect(gates).toHaveLength(5);
    expect(maxInFlight).toBe(5);

    // Drain gates in reverse/LIFO order so completion order differs from request order.
    let resolvedCount = 0;
    while (resolvedCount < orders.length) {
      const next = gates.pop();
      if (next) {
        next.gate.resolve();
        resolvedCount += 1;
      }
      await flushMicrotasks();
      expect(maxInFlight).toBeLessThanOrEqual(5);
    }

    const details = await batchPromise;
    expect(maxInFlight).toBe(5);
    expect(details.map((entry) => entry?.order.orderId ?? null)).toEqual(reversedIds);

    // Duplicates + missing ids across > 5 entries preserve exact slots.
    const missingId = makeOrderId(999);
    const mixedIds = [
      orders[3]!.id,
      missingId,
      orders[0]!.id,
      orders[3]!.id,
      orders[1]!.id,
      missingId,
      orders[2]!.id,
    ];
    const mixedDetails = await getCommerceOmsOrderDetails(baseStore, mixedIds);
    expect(mixedDetails.map((entry) => entry?.order.orderId ?? null)).toEqual([
      orders[3]!.id,
      null,
      orders[0]!.id,
      orders[3]!.id,
      orders[1]!.id,
      null,
      orders[2]!.id,
    ]);
  });

  it("stops scheduling remaining queued orders when a detail read fails in getCommerceOmsOrderDetails", async () => {
    const orders = Array.from({ length: 12 }, (_, idx) => makeOrder(makeOrderId(idx + 1), `OMS-ERR-${idx + 1}`));
    const baseStore = new FakeOmsClient({ rpcData: {}, rows: { commerce_orders: orders } });
    const startedOrderIds: string[] = [];
    const gates: Array<ReturnType<typeof deferred>> = [];
    const failingId = orders[1]!.id;

    const promise = getCommerceOmsOrderDetails(baseStore, orders.map((o) => o.id), {
      projections: {
        readReleasedProviderExceptionHolds: async (_store, ids) => {
          const id = ids[0]!;
          startedOrderIds.push(id);
          if (id === failingId) throw new CommerceOmsPersistenceError("detail worker failed");
          const gate = deferred();
          gates.push(gate);
          await gate.promise;
          return [];
        },
      },
    });

    await flushMicrotasks();
    await expect(promise).rejects.toThrow("detail worker failed");
    for (const gate of gates) gate.resolve();
    await flushMicrotasks();
    expect(startedOrderIds.length).toBeLessThanOrEqual(5);
  });
});
