import { allocateBundleTargetPrice } from "@openlup/core/pricing";
import { describe, expect, it, vi } from "vitest";
import { allocateChannelMoney, channelComponentMoneyRows, normalizedChannelOrderSchema, channelPurchaseCaptureSchema,
  channelPurchaseCaptureReadSchema, channelPullPageSchema, channelPullCursorReceiptSchema, channelPurchasedExpandedLineSchema,
  channelOrderIngestedPayloadSchema } from "../../src/channels/index.js";
import { resolveChannelPurchasedBundles, prepareChannelPurchasedRows, bindChannelPurchasedRows, consumeChannelPurchasedCapture,
  recoverChannelPurchasedOrders, acknowledgeChannelPurchasedOutcome, ChannelControlError,
  canonicalChannelSource, createChannelExposureReservationRail, createManagedChannelPurchasedContextRead,
  type PurchasedReadClient, type PurchasedReadQuery } from "../../src/channels/server/index.js";
import { digest, id, orderFixture, purchaseFixture } from "./fixtures.js";

function resolution(f = purchaseFixture()) {
  return resolveChannelPurchasedBundles({ order: f.capture.normalized, products: f.capture.products,
    observed: { scope: f.capture.scope, namespace: f.capture.namespace }, contexts: [f.context] });
}
describe("R1 exact retained purchase witness", () => {
  it("allocates quantity three, final five, discount four into exact integer groups", () => {
    const result = allocateChannelMoney({ finalMinor: 5, discountMinor: 4, purchasedSets: 3,
      components: [{ skuId: id(107), skuCode: "PART-A", quantityPerSet: 1, weightMinor: 1 }] });
    expect(result.normalizationFactor).toBe(2);
    expect(result.rawComponents).toEqual([{ skuId: id(107), skuCode: "PART-A", quantityPerSet: 1, weightMinor: 1 }]);
    expect(result.groups.map(row => [row.quantity, row.lineGrossMinor, row.lineDiscountMinor])).toEqual([[1, 4, 2], [1, 3, 1], [1, 2, 1]]);
    expect(result.groups.map(row => [row.unitFinalMinor, row.unitDiscountMinor, row.groupIndex])).toEqual([[2, 2, 0], [2, 1, 1], [1, 1, 2]]);
  });
  it.each([[0, 0], [0, 8], [7, 0], [43, 29]])("conserves final %s and discount %s across exact component groups", (finalMinor, discountMinor) => {
    const components = [{ skuId: id(401), skuCode: "PART-B", quantityPerSet: 2, weightMinor: 7 }, { skuId: id(409), skuCode: "PART-A", quantityPerSet: 3, weightMinor: 2 }];
    const result = allocateChannelMoney({ finalMinor, discountMinor, purchasedSets: 2, components });
    expect(allocateChannelMoney({ finalMinor, discountMinor, purchasedSets: 2, components: [...components].reverse() })).toEqual(result);
    expect(result.groups.reduce((sum, row) => sum + row.lineFinalMinor, 0)).toBe(finalMinor);
    expect(result.groups.reduce((sum, row) => sum + row.lineDiscountMinor, 0)).toBe(discountMinor);
    expect(result.groups.reduce((sum, row) => sum + row.lineGrossMinor, 0)).toBe(finalMinor + discountMinor);
    expect(result.groups.filter(row => row.skuCode === "PART-A").reduce((sum, row) => sum + row.quantity, 0)).toBe(6);
    expect(result.groups.filter(row => row.skuCode === "PART-B").reduce((sum, row) => sum + row.quantity, 0)).toBe(4);
  });
  it.each(["negative", "fraction", "sets", "weight", "duplicate", "unsafe-gross", "unsafe-product", "empty"])("refuses invalid %s money without rounding or a retail cap", defect => {
    const input = { finalMinor: 5, discountMinor: 4, purchasedSets: 3, components: [{ skuId: id(107), skuCode: "PART-A", quantityPerSet: 1, weightMinor: 1 }] };
    if (defect === "negative") input.discountMinor = -1;
    if (defect === "fraction") input.finalMinor = 1.2;
    if (defect === "sets") input.purchasedSets = 0;
    if (defect === "weight") input.components[0].weightMinor = 0;
    if (defect === "duplicate") input.components.push({ ...input.components[0] });
    if (defect === "unsafe-gross") input.finalMinor = Number.MAX_SAFE_INTEGER;
    if (defect === "unsafe-product") input.components[0].quantityPerSet = Number.MAX_SAFE_INTEGER;
    if (defect === "empty") input.components = [];
    expect(() => allocateChannelMoney(input)).toThrow(RangeError);
  });
  it("preserves independently allocated per-SKU final/discount, lexical ties and isolated raw provenance", () => {
    const components = [{ skuId: id(451), skuCode: "PART-B", quantityPerSet: 3, weightMinor: 2 }, { skuId: id(453), skuCode: "PART-A", quantityPerSet: 1, weightMinor: 1 }];
    const result = allocateChannelMoney({ finalMinor: 1001, discountMinor: 1199, purchasedSets: 2, components });
    expect(result.normalizationFactor).toBe(86);
    const weights = result.rawComponents.map(c => ({ sku: c.skuCode, quantity: c.quantityPerSet * 2, unitPriceMinor: c.weightMinor * 86 }));
    for (const [targetPriceMinor, field] of [[1001, "lineFinalMinor"], [1199, "lineDiscountMinor"]] as const) {
      const expected = allocateBundleTargetPrice({ components: weights, targetPriceMinor, minimumUnitPayableMinor: 0 });
      if (!expected.ok) throw new Error("supported target refused");
      for (const c of expected.components) expect(result.groups.filter(row => row.skuCode === c.sku).reduce((sum,row) => sum + row[field],0)).toBe(c.targetSubtotalMinor);
    }
    components[0].weightMinor = 99; expect(result.rawComponents.find(c => c.skuCode === "PART-B")?.weightMinor).toBe(2);
    const zero = allocateChannelMoney({ finalMinor: 1, discountMinor: 2, purchasedSets: 1, components: [{ ...components[1], quantityPerSet: 3 }] });
    expect(zero.groups.map(row => [row.quantity,row.unitFinalMinor,row.unitDiscountMinor])).toEqual([[1,1,1],[1,0,1],[1,0,0]]);
    const tied = allocateChannelMoney({ finalMinor: 5, discountMinor: 2, purchasedSets: 1, components: ["C","A","B"].map((skuCode,i) => ({ skuId:id(460+i),skuCode,quantityPerSet:1,weightMinor:1 })) });
    expect(tied.groups.find(row=>row.skuCode==="A")?.lineDiscountMinor).toBe(1);
  });
  it.each(["duplicate-sku", "duplicate-id", "raw-total", "scaled-total"])("refuses the distinct %s boundary", defect => {
    const c = { skuId:id(470),skuCode:"PART-A",quantityPerSet:1,weightMinor:1 };
    const input = { finalMinor:12,discountMinor:2,purchasedSets:1,components:[c] };
    if (defect === "duplicate-sku") input.components.push({ ...c,skuId:id(471) });
    if (defect === "duplicate-id") input.components.push({ ...c,skuCode:"PART-B" });
    if (defect === "raw-total") input.components = [{...c,weightMinor:Number.MAX_SAFE_INTEGER},{...c,skuId:id(471),skuCode:"PART-B"}];
    if (defect === "scaled-total") { input.finalMinor=Number.MAX_SAFE_INTEGER;input.discountMinor=0;input.components=[{...c,quantityPerSet:2,weightMinor:4_000_000_000_000_000}]; }
    expect(()=>allocateChannelMoney(input)).toThrow(RangeError);
  });
  it("preserves six physical components per purchased set and refuses missing retained qualification/basis/mapping", () => {
    const f=purchaseFixture(); f.context.bundle.components[0].quantity=6; f.context.firstQualification.offer.products[0].quantity=6;f.capture.products[0].products[0].quantityPerSet=6;
    const resolved=resolution(f);if(!resolved.ok)throw new Error(resolved.reason);
    expect(resolved.rows.reduce((sum,row)=>sum+row.line.quantity,0)).toBe(18);
    f.context.firstQualification.basis=[];expect(resolution(f).ok).toBe(false);
    const absent=purchaseFixture();Object.assign(absent.context,{firstQualification:null});expect(resolution(absent).ok).toBe(false);
    const changed=purchaseFixture();changed.context.firstQualification.mapping[0].externalProductRef="other:product";expect(resolution(changed).ok).toBe(false);
  });
  it("rejects invalid partitions and preserves the maximum safe money boundary", () => {
    expect(() => channelComponentMoneyRows({ skuId: id(107), skuCode: "PART-A", quantity: 3 }, [], [])).toThrow("channel_money_partition_invalid");
    const result = allocateChannelMoney({ finalMinor: Number.MAX_SAFE_INTEGER, discountMinor: 0, purchasedSets: 1,
      components: [{ skuId: id(107), skuCode: "PART-A", quantityPerSet: 1, weightMinor: 1 }] });
    expect(result.groups[0].lineGrossMinor).toBe(Number.MAX_SAFE_INTEGER);
  });
  it("uses first locked BOM and exact historical IDs, money, Unicode/nulls, never today's commercial facts", () => {
    const f = purchaseFixture(), before = structuredClone(f), result = resolution(f);
    expect(result.ok).toBe(true); if (!result.ok) throw new Error(result.reason);
    expect(result.rows.map(row => [row.line.quantity, row.line.lineGrossMinor, row.line.lineDiscountMinor])).toEqual([[1, 4, 2], [1, 3, 1], [1, 2, 1]]);
    result.rows.forEach((row, index) => expect(row.provenance).toEqual({ skuId: id(107), groupIndex: index, listingId: id(103), bundleDigest: digest,
      firstApprovalId: id(105), firstQualificationId: id(106), weightMinor: 1, normalizationFactor: 2 }));
    expect(f).toEqual(before);
    f.context.listing.state = "draft"; f.context.listing.manualStop = true; f.context.listing.version = 900; f.context.listing.approvalId = id(419);
    f.context.scope.connectionVersion = 901; f.context.scope.registryVersion = 902;
    f.context.firstQualification.offer.sellingState = "ENDED";
    // The stored qualification is already expired at purchase time in this synthetic history.
    expect(resolution(f)).toEqual(result);
  });
  it.each(["application", "surface", "seller", "environment", "channel", "currency", "slug"])("refuses conflicting %s authority instead of guessing retained ownership", defect => {
    const f = purchaseFixture(); f.capture.scope = { ...f.capture.scope }; f.capture.namespace = { ...f.capture.namespace };
    if (defect === "application") f.capture.namespace.applicationRef = "different:application";
    if (defect === "surface") f.capture.namespace.channelExternalRef = "different:surface";
    if (defect === "seller") f.capture.scope.sellerRef = "different:seller";
    if (defect === "environment") f.capture.scope.environmentRef = "different:environment";
    if (defect === "channel") f.capture.scope.channelId = id(421);
    if (defect === "currency") f.capture.scope.currency = "USD";
    if (defect === "slug") f.capture.normalized.channelSlug = "another-surface";
    expect(resolution(f)).toEqual({ ok: false, reason: "retained_binding_conflict" });
  });
  it.each(["digest", "lock", "first-approval", "first-qualification", "policy", "price", "addon", "pre-approval"])("refuses broken historical %s", defect => {
    const f = purchaseFixture();
    if (defect === "digest") f.context.bundle.compositionDigest = "e".repeat(64);
    if (defect === "lock") f.context.bundle.lockedAt = null;
    if (defect === "first-approval") f.context.firstApproval.firstBasisApprovalId = id(431);
    if (defect === "first-qualification") f.context.firstApproval.qualificationId = id(433);
    if (defect === "policy") f.context.firstApproval.policyRef = "different:policy";
    if (defect === "price") f.context.firstApproval.requestedPrice.grossMinor = 19;
    if (defect === "addon") f.context.bundle.components[0].isAddon = true;
    if (defect === "pre-approval") f.capture.products[0].purchasedAt = "2026-02-09T10:00:00Z";
    expect(resolution(f)).toEqual({ ok: false, reason: "retained_binding_conflict" });
  });
  it.each(["quantity", "product", "duplicate", "offer", "time", "unpaid"])("refuses conflicting purchased %s", defect => {
    const f = purchaseFixture();
    if (defect === "quantity") f.capture.products[0].products = [{ externalProductRef: "product:59", quantityPerSet: 2 }];
    if (defect === "product") f.capture.products[0].products = [{ externalProductRef: "product:other", quantityPerSet: 1 }];
    if (defect === "duplicate") f.capture.products.push(structuredClone(f.capture.products[0]));
    if (defect === "offer") f.capture.products[0].externalOfferRef = "offer:other";
    if (defect === "time") f.capture.products[0].purchasedAt = "yesterday";
    if (defect === "unpaid") f.capture.normalized.payment.state = "pending";
    expect(resolution(f).ok).toBe(false);
  });
  it("refuses absent or ambiguous retained listing contexts", () => {
    const f = purchaseFixture(), input = { order: f.capture.normalized, products: f.capture.products, observed: { scope: f.capture.scope, namespace: f.capture.namespace } };
    expect(resolveChannelPurchasedBundles({ ...input, contexts: [] })).toEqual({ ok: false, reason: "retained_binding_missing" });
    expect(resolveChannelPurchasedBundles({ ...input, contexts: [f.context, structuredClone(f.context)] })).toEqual({ ok: false, reason: "retained_binding_missing" });
  });
  it("pins exact rows once and leaves the already pinned capture unchanged without a current facts lookup", () => {
    const f = purchaseFixture(), rows = prepareChannelPurchasedRows({ capture: f.capture, contexts: [f.context] });
    const bound = bindChannelPurchasedRows({ capture: f.capture, contexts: [f.context] });
    expect(bound.retainedRows).toEqual(rows);
    expect(bindChannelPurchasedRows({ capture: bound, contexts: [] })).toEqual(bound);
    expect(() => prepareChannelPurchasedRows({ capture: f.capture, contexts: [] })).toThrow(ChannelControlError);
  });
  it("consumes an accepted alias using original rows, event/payment identity and ledger without another write", async () => {
    const f = purchaseFixture(), original = bindChannelPurchasedRows({ capture: f.capture, contexts: [f.context] });
    const alias = structuredClone(f.capture); alias.providerEventId = "alias:439"; alias.normalized.providerEventId = "alias:439";
    const contexts = vi.fn(), record = vi.fn(), ingest = vi.fn(async () => "consumed"), unresolved = vi.fn();
    expect(await consumeChannelPurchasedCapture({ capture: alias, accepted: async () => "ledger:443", contexts, record,
      original: async ledgerId => { expect(ledgerId).toBe("ledger:443"); return original; }, ingest, unresolved })).toBe("consumed");
    expect(contexts).not.toHaveBeenCalled(); expect(record).not.toHaveBeenCalled(); expect(unresolved).not.toHaveBeenCalled();
    expect(ingest).toHaveBeenCalledWith(original, "ledger:443");
  });
  it("records unresolved source before reporting it and never guesses physical rows", async () => {
    const f = purchaseFixture(), effects: string[] = [];
    const outcome = await consumeChannelPurchasedCapture({ capture: f.capture, accepted: async () => null, contexts: async () => [],
      record: async capture => { effects.push("capture"); expect(capture.retainedRows).toBeUndefined(); return "ledger:449"; },
      original: async () => { effects.push("original"); return f.capture; }, ingest: async () => { throw new Error("must not ingest"); },
      unresolved: async (_, ledger) => { effects.push("unresolved"); return ledger; } });
    expect(outcome).toBe("ledger:449"); expect(effects).toEqual(["capture", "original", "unresolved"]);
  });
  it("preserves non-conflict owner errors as retryable before recording a new capture", async () => {
    const f = purchaseFixture(), error = new Error("owner_busy"), record = vi.fn();
    await expect(consumeChannelPurchasedCapture({ capture: f.capture, accepted: async () => null, contexts: async () => { throw error; },
      record, original: async () => f.capture, ingest: vi.fn(), unresolved: vi.fn() })).rejects.toBe(error);
    expect(record).not.toHaveBeenCalled();
  });
  it("recovers independent captures despite one unavailable result and completes only after actual ACK", async () => {
    const f = purchaseFixture(), captures = [f.capture, { ...f.capture, captureId: id(457) }], recover = vi.fn()
      .mockRejectedValueOnce(new Error("busy")).mockResolvedValueOnce({ kind: "replayed", ledgerId: "ledger:461", orderId: "order:463" });
    expect(await recoverChannelPurchasedOrders({ signal: new AbortController().signal, list: async () => captures, recover })).toEqual([
      { unavailable: true }, { outcome: { kind: "replayed", ledgerId: "ledger:461", orderId: "order:463" } }]);
    const acknowledge = vi.fn().mockResolvedValueOnce({ acknowledged: false }).mockResolvedValueOnce({ acknowledged: true }), complete = vi.fn();
    const input = { capture: f.capture, outcome: { kind: "replayed" as const, ledgerId: "ledger:461", orderId: "order:463" }, acknowledge, complete };
    expect(await acknowledgeChannelPurchasedOutcome(input)).toBe(false); expect(complete).not.toHaveBeenCalled();
    expect(await acknowledgeChannelPurchasedOutcome(input)).toBe(true); expect(complete).toHaveBeenCalledWith("ledger:461");
    expect(acknowledge).toHaveBeenCalledWith({ externalOrderRef: "sale:47", localOrderRef: "order:463" });
  });
});

describe("R1 source/page and privacy contracts", () => {
  it("roundtrips exact source Unicode/nulls and read canonical text/digest", () => {
    const { capture } = purchaseFixture();
    expect(channelPurchaseCaptureSchema.parse(capture)).toEqual(capture);
    const canonicalText = '{"text":"χ","nullable":null,"space":"  "}\n';
    expect(channelPurchaseCaptureReadSchema.parse({ ledgerId: id(467), canonicalText, inputDigest: digest })).toEqual({ ledgerId: id(467), canonicalText, inputDigest: digest });
  });
  it.each(["event", "revision", "currency", "product-line", "empty-retained", "extra"])("rejects conflicting capture %s", defect => {
    const { capture } = purchaseFixture();
    if (defect === "event") capture.providerEventId = "wrong:event";
    if (defect === "revision") capture.externalOrderRevision = null;
    if (defect === "currency") capture.scope.currency = "USD";
    if (defect === "product-line") capture.products[0].externalLineRef = "wrong:line";
    if (defect === "empty-retained") capture.retainedRows = [];
    if (defect === "extra") Object.assign(capture, { buyerCopy: capture.normalized.buyer });
    expect(channelPurchaseCaptureSchema.safeParse(capture).success).toBe(false);
  });
  it("validates page progress from observed events and refuses fabricated cursor/generation receipts", () => {
    const f = purchaseFixture(), page = { schemaVersion: "channel.pull-page.v1" as const, pagePacketId: id(479), scope: f.capture.scope,
      namespace: f.capture.namespace, execution: f.capture.execution, expected: { cursor: "event:old", watermark: "2026-02-11T10:00:00Z", generation: 7 },
      request: { from: "event:old", limit: 3 }, events: [{ providerEventId: "event:next", externalOrderRef: "sale:47", externalOrderRevision: null,
        occurredAt: "2026-02-12T07:12:00Z", rawSourceDigest: digest, disposition: "purchase" as const, captureRef: f.capture.captureId }],
      observedHead: { providerEventId: "event:head", occurredAt: "2026-02-12T07:19:00Z" }, observedAt: "2026-02-12T07:20:00Z",
      next: { cursor: "event:next", watermark: "2026-02-12T07:12:00Z", generation: 8 } };
    expect(channelPullPageSchema.parse(page)).toEqual(page);
    expect(channelPullPageSchema.safeParse({ ...page, next: { ...page.next, cursor: "fabricated" } }).success).toBe(false);
    expect(channelPullPageSchema.safeParse({ ...page, next: { ...page.next, watermark: page.observedHead.occurredAt } }).success).toBe(false);
    expect(channelPullPageSchema.safeParse({ ...page, events: [...page.events, ...page.events] }).success).toBe(false);
    expect(channelPullCursorReceiptSchema.safeParse({ pagePacketId: page.pagePacketId, before: page.expected, after: { ...page.next, generation: 99 } }).success).toBe(false);
    const empty = { ...page, events: [], next: { ...page.expected, generation: 8 } };
    expect(channelPullPageSchema.parse(empty)).toEqual(empty);
  });
  it("rejects item/header money lies and inexact retained item products", () => {
    const order = orderFixture(); order.lines[0].lineGrossMinor = 8;
    expect(normalizedChannelOrderSchema.safeParse(order).success).toBe(false);
    const f = purchaseFixture(), row = prepareChannelPurchasedRows({ capture: f.capture, contexts: [f.context] })[0];
    expect(channelPurchasedExpandedLineSchema.safeParse({ ...row, quantity: 2 }).success).toBe(false);
  });
  it("generic ingested outbox permits only identifiers and time, rejecting nested buyer/address copies", () => {
    const payload = { contract_version: "channel.order.ingested.v1", order_id: id(487), channel_slug: "synthetic-surface",
      external_order_ref: "sale:47", ingested_at: "2026-02-12T07:30:00Z" };
    expect(channelOrderIngestedPayloadSchema.parse(payload)).toEqual(payload);
    expect(channelOrderIngestedPayloadSchema.safeParse({ ...payload, normalized: { buyer: orderFixture().buyer } }).success).toBe(false);
  });
});

function purchasedReadQuery(resolveData: () => { data: unknown; error: unknown }): PurchasedReadQuery {
  const query: PurchasedReadQuery = {
    select: () => query,
    eq: () => query,
    in: () => query,
    not: () => query,
    order: () => query,
    limit: () => query,
    maybeSingle: () => Promise.resolve(resolveData()),
    then(onfulfilled, onrejected) {
      return Promise.resolve(resolveData()).then(onfulfilled, onrejected);
    },
  };
  return query;
}

describe("channel read batching and non-quadratic reservation verification", () => {
  it("reads commerce_order_items and inventory_reservations once per order across N lines", async () => {
    const f = purchaseFixture();
    const orderId = id(700);
    const ledgerId = id(701);
    const jobRunId = id(702);
    const lines = [1, 2, 3].map(n => ({
      ...f.capture.normalized.lines[0],
      externalLineRef: `line:${n}`,
      sellable: { kind: "bundle" as const, externalOfferRef: `offer:${n}`, bundleCode: null },
      quantity: 1,
    }));
    const retainedRows = lines.map((line, idx) => ({
      externalLineRef: line.externalLineRef,
      externalOfferRef: line.sellable.externalOfferRef,
      skuCode: "PART-A",
      quantity: 1,
      unitGrossMinor: 3,
      lineGrossMinor: 3,
      lineDiscountMinor: 0,
      vatRateBps: 1900,
      bundleCode: "LOCKED-KIT",
      bundleQty: 1,
      retained: {
        skuId: id(710 + idx),
        groupIndex: 0,
        listingId: id(720 + idx),
        bundleDigest: digest,
        firstApprovalId: id(105),
        firstQualificationId: id(106),
        weightMinor: 1,
        normalizationFactor: 1,
      },
    }));
    const capture = {
      ...f.capture,
      normalized: { ...f.capture.normalized, lines },
      retainedRows,
    };
    const orderItems = lines.map((line, idx) => ({
      orderItemId: id(730 + idx),
      skuId: id(710 + idx),
      quantity: 1,
      externalLineRef: line.externalLineRef,
    }));

    const tableCounts = new Map<string, number>();
    const client: PurchasedReadClient = {
      from(table: string) {
        tableCounts.set(table, (tableCounts.get(table) ?? 0) + 1);
        if (table === "commerce_order_items") {
          return purchasedReadQuery(() => ({
            data: orderItems.map(item => ({
              id: item.orderItemId,
              sku_id: item.skuId,
              quantity: item.quantity,
              product_snapshot: { externalLineRef: item.externalLineRef },
            })),
            error: null,
          }));
        }
        if (table === "inventory_reservations") {
          return purchasedReadQuery(() => ({
            data: orderItems.map((item, idx) => ({
              id: id(740 + idx),
              order_item_id: item.orderItemId,
              sku_id: item.skuId,
              quantity: item.quantity,
              status: "reserved",
              expires_at: null,
              idempotency_key: `ch:${capture.scope.channelId}:ord:${capture.externalOrderRef}:inventory:${item.orderItemId}`,
              metadata: {},
            })),
            error: null,
          }));
        }
        return purchasedReadQuery(() => ({ data: [], error: null }));
      },
      rpc: vi.fn(async () => ({ data: null, error: null })),
    };

    const read = createManagedChannelPurchasedContextRead({
      client,
      actorId: id(111),
      bundles: { read: vi.fn(async () => f.context.bundle) },
    });
    const sealed = new Map<string, string>();
    lines.forEach((line, idx) => {
      sealed.set(line.externalLineRef, canonicalChannelSource({
        operation: "exposure_convert_sale",
        resourceId: id(720 + idx),
        payload: {
          ingestId: ledgerId,
          orderId,
          externalLineRef: line.externalLineRef,
          purchasedSets: line.quantity,
        },
      }));
    });
    const rail = createChannelExposureReservationRail({
      jobRunId,
      ledgerId,
      capture,
      source: {
        originalConversion: vi.fn(async ({ externalLineRef }) => sealed.get(externalLineRef) ?? null),
      },
      read,
      newId: () => id(799),
    });

    const outcome = await rail.reserveChannelOrderItems({
      idempotencyKey: "inv-key",
      orderId,
      items: orderItems.map(({ orderItemId, skuId, quantity }) => ({ orderItemId, skuId, quantity })),
      providerKind: null,
    });

    expect(outcome).toEqual({ reservedItemCount: 3 });
    expect(tableCounts.get("commerce_order_items")).toBe(1);
    expect(tableCounts.get("inventory_reservations")).toBe(1);
  });

  it("batches external_offer_ref listing lookups in chunks of 200 and deduplicates bundles.read", async () => {
    const f = purchaseFixture();
    const offerCount = 205;
    const products = Array.from({ length: offerCount }, (_, idx) => ({
      externalLineRef: `line:${idx}`,
      externalOfferRef: `offer:${idx}`,
      purchasedAt: "2026-02-12T07:12:00Z",
      products: [{ externalProductRef: "product:59", quantityPerSet: 1 }],
    }));
    const capture = { ...f.capture, products };

    const listingInChunks: unknown[][] = [];
    const listingByOffer = new Map<string, string>();
    const offerByListing = new Map<string, string>();
    for (let idx = 0; idx < offerCount; idx += 1) {
      const listingId = id(1000 + idx);
      listingByOffer.set(`offer:${idx}`, listingId);
      offerByListing.set(listingId, `offer:${idx}`);
    }

    const client: PurchasedReadClient = {
      from(table: string) {
        if (table === "sales_channel_connections") {
          return purchasedReadQuery(() => ({ data: { application_ref: f.capture.namespace.applicationRef }, error: null }));
        }
        if (table === "sales_channels") {
          return purchasedReadQuery(() => ({
            data: {
              connection_id: f.capture.scope.connectionId,
              channel_external_ref: f.capture.namespace.channelExternalRef,
              slug: f.context.channelSlug,
            },
            error: null,
          }));
        }
        if (table === "sales_channel_listings") {
          let chunkValues: unknown[] = [];
          const query: PurchasedReadQuery = {
            select: () => query,
            eq: () => query,
            in: (_key: string, values: readonly unknown[]) => {
              chunkValues = [...values];
              listingInChunks.push(chunkValues);
              return query;
            },
            not: () => query,
            order: () => query,
            limit: () => query,
            maybeSingle: () => Promise.resolve({ data: null, error: null }),
            then(onfulfilled, onrejected) {
              const data = chunkValues.map(ref => ({
                id: listingByOffer.get(String(ref)),
                external_offer_ref: String(ref),
              }));
              return Promise.resolve({ data, error: null }).then(onfulfilled, onrejected);
            },
          };
          return query;
        }
        return purchasedReadQuery(() => ({ data: [], error: null }));
      },
      rpc: vi.fn(async (_name: string, args: Record<string, unknown>) => {
        const listingId = String(args.p_listing_id);
        const offerRef = offerByListing.get(listingId)!;
        return {
          data: {
            listing: { ...f.context.listing, id: listingId, externalOfferRef: offerRef },
            qualification: null,
            currentApproval: null,
            firstApproval: { ...f.context.firstApproval, listingId },
            firstQualification: {
              ...f.context.firstQualification,
              listingId,
              offer: { ...f.context.firstQualification.offer, externalOfferRef: offerRef },
            },
          },
          error: null,
        };
      }),
    };

    const bundlesRead = vi.fn(async () => f.context.bundle);
    const read = createManagedChannelPurchasedContextRead({
      client,
      actorId: id(111),
      bundles: { read: bundlesRead },
    });

    const contexts = await read.contexts(capture);
    expect(contexts).toHaveLength(offerCount);
    expect(contexts[0].listing.externalOfferRef).toBe("offer:0");
    expect(contexts[offerCount - 1].listing.externalOfferRef).toBe(`offer:${offerCount - 1}`);
    expect(listingInChunks.map(chunk => chunk.length)).toEqual([200, 5]);
    expect(bundlesRead).toHaveBeenCalledTimes(1);
    expect(contexts[0].bundle).not.toBe(contexts[1].bundle);
    expect(contexts[0].bundle.components).not.toBe(contexts[1].bundle.components);
  });

  it("fails fast on missing listings before firing any channel_listing_read RPC", async () => {
    const f = purchaseFixture();
    const capture = {
      ...f.capture,
      products: [
        { ...f.capture.products[0], externalLineRef: "line:0", externalOfferRef: "offer:0" },
        { ...f.capture.products[0], externalLineRef: "line:1", externalOfferRef: "offer:missing" },
      ],
    };
    const rpc = vi.fn();
    const bundlesRead = vi.fn();
    const client: PurchasedReadClient = {
      from(table: string) {
        if (table === "sales_channel_connections") {
          return purchasedReadQuery(() => ({ data: { application_ref: f.capture.namespace.applicationRef }, error: null }));
        }
        if (table === "sales_channels") {
          return purchasedReadQuery(() => ({
            data: {
              connection_id: f.capture.scope.connectionId,
              channel_external_ref: f.capture.namespace.channelExternalRef,
              slug: f.context.channelSlug,
            },
            error: null,
          }));
        }
        if (table === "sales_channel_listings") {
          return purchasedReadQuery(() => ({
            data: [{ id: f.context.listing.id, external_offer_ref: "offer:0" }],
            error: null,
          }));
        }
        return purchasedReadQuery(() => ({ data: [], error: null }));
      },
      rpc,
    };

    const read = createManagedChannelPurchasedContextRead({
      client,
      actorId: id(111),
      bundles: { read: bundlesRead },
    });

    await expect(read.contexts(capture)).rejects.toThrow(ChannelControlError);
    expect(rpc).not.toHaveBeenCalled();
    expect(bundlesRead).not.toHaveBeenCalled();
  });

  it("bounds concurrent channel_listing_read RPCs to 5 and deduplicates concurrent bundle reads without unhandled rejections", async () => {
    const f = purchaseFixture();
    const offerCount = 12;
    const capture = {
      ...f.capture,
      products: Array.from({ length: offerCount }, (_, idx) => ({
        externalLineRef: `line:${idx}`,
        externalOfferRef: `offer:${idx}`,
        purchasedAt: "2026-02-12T07:12:00Z",
        products: [{ externalProductRef: "product:59", quantityPerSet: 1 }],
      })),
    };
    const listingByOffer = new Map<string, string>();
    const offerByListing = new Map<string, string>();
    for (let idx = 0; idx < offerCount; idx += 1) {
      const listingId = id(1200 + idx);
      listingByOffer.set(`offer:${idx}`, listingId);
      offerByListing.set(listingId, `offer:${idx}`);
    }

    let inFlightRpc = 0;
    let maxInFlightRpc = 0;
    const rpcResolvers: Array<() => void> = [];
    const client: PurchasedReadClient = {
      from(table: string) {
        if (table === "sales_channel_connections") {
          return purchasedReadQuery(() => ({ data: { application_ref: f.capture.namespace.applicationRef }, error: null }));
        }
        if (table === "sales_channels") {
          return purchasedReadQuery(() => ({
            data: {
              connection_id: f.capture.scope.connectionId,
              channel_external_ref: f.capture.namespace.channelExternalRef,
              slug: f.context.channelSlug,
            },
            error: null,
          }));
        }
        if (table === "sales_channel_listings") {
          let chunkValues: unknown[] = [];
          const query: PurchasedReadQuery = {
            select: () => query,
            eq: () => query,
            in: (_key: string, values: readonly unknown[]) => { chunkValues = [...values]; return query; },
            not: () => query,
            order: () => query,
            limit: () => query,
            maybeSingle: () => Promise.resolve({ data: null, error: null }),
            then(onfulfilled, onrejected) {
              const data = chunkValues.map(ref => ({ id: listingByOffer.get(String(ref)), external_offer_ref: String(ref) }));
              return Promise.resolve({ data, error: null }).then(onfulfilled, onrejected);
            },
          };
          return query;
        }
        return purchasedReadQuery(() => ({ data: [], error: null }));
      },
      rpc: vi.fn((_name: string, args: Record<string, unknown>) => {
        inFlightRpc += 1;
        maxInFlightRpc = Math.max(maxInFlightRpc, inFlightRpc);
        const listingId = String(args.p_listing_id);
        const offerRef = offerByListing.get(listingId)!;
        return new Promise((resolve) => {
          rpcResolvers.push(() => {
            inFlightRpc -= 1;
            resolve({
              data: {
                listing: { ...f.context.listing, id: listingId, externalOfferRef: offerRef },
                qualification: null,
                currentApproval: null,
                firstApproval: { ...f.context.firstApproval, listingId },
                firstQualification: {
                  ...f.context.firstQualification,
                  listingId,
                  offer: { ...f.context.firstQualification.offer, externalOfferRef: offerRef },
                },
              },
              error: null,
            });
          });
        });
      }),
    };

    const bundlesRead = vi.fn(async () => f.context.bundle);
    const read = createManagedChannelPurchasedContextRead({
      client,
      actorId: id(111),
      bundles: { read: bundlesRead },
    });

    const pending = read.contexts(capture);
    for (let completed = 0; completed < offerCount; completed += 1) {
      await vi.waitFor(() => { expect(rpcResolvers.length).toBeGreaterThan(completed); });
      rpcResolvers[completed]();
    }

    const contexts = await pending;
    expect(contexts).toHaveLength(offerCount);
    expect(maxInFlightRpc).toBe(5);
    expect(bundlesRead).toHaveBeenCalledTimes(1);
  });

  it("deduplicates in-flight RPC calls, cleans up failures for retry, and isolates distinct tenant/listing keys", async () => {
    const f = purchaseFixture();
    const channelB = id(901);
    const connectionB = id(902);
    const listingA = f.context.listing.id;
    const listingB = id(903);
    const channelC = id(904);
    const connectionC = id(905);

    const captureA1 = {
      ...f.capture,
      products: [{ ...f.capture.products[0], externalOfferRef: "offer:a" }],
    };
    const captureB = {
      ...f.capture,
      scope: { ...f.capture.scope, connectionId: connectionB, channelId: channelB },
      products: [{ ...f.capture.products[0], externalOfferRef: "offer:b" }],
    };
    const captureC = {
      ...f.capture,
      scope: { ...f.capture.scope, connectionId: connectionC, channelId: channelC },
      products: [{ ...f.capture.products[0], externalOfferRef: "offer:a" }],
    };

    type RpcGate = {
      listingId: string;
      resolve: (value: { data: unknown; error: unknown }) => void;
    };
    const gates: RpcGate[] = [];
    const client: PurchasedReadClient = {
      from(table: string) {
        let eqChannelId: string | undefined;
        const query: PurchasedReadQuery = {
          select: () => query,
          eq(key: string, value: unknown) {
            if (table === "sales_channels" && key === "id") eqChannelId = String(value);
            if (table === "sales_channel_listings" && key === "channel_id") eqChannelId = String(value);
            return query;
          },
          in: () => query,
          not: () => query,
          order: () => query,
          limit: () => query,
          maybeSingle() {
            if (table === "sales_channel_connections") {
              return Promise.resolve({ data: { application_ref: f.capture.namespace.applicationRef }, error: null });
            }
            if (table === "sales_channels") {
              const connId = eqChannelId === channelB
                ? connectionB
                : eqChannelId === channelC
                  ? connectionC
                  : f.capture.scope.connectionId;
              return Promise.resolve({
                data: {
                  connection_id: connId,
                  channel_external_ref: f.capture.namespace.channelExternalRef,
                  slug: f.context.channelSlug,
                },
                error: null,
              });
            }
            return Promise.resolve({ data: null, error: null });
          },
          then(onfulfilled, onrejected) {
            const data = eqChannelId === channelB
              ? [{ id: listingB, external_offer_ref: "offer:b" }]
              : [{ id: listingA, external_offer_ref: "offer:a" }];
            return Promise.resolve({ data, error: null }).then(onfulfilled, onrejected);
          },
        };
        return query;
      },
      rpc: vi.fn((_name: string, args: Record<string, unknown>) => {
        const listingId = String(args.p_listing_id);
        return new Promise<{ data: unknown; error: unknown }>((resolve) => {
          gates.push({ listingId, resolve });
        });
      }),
    };

    const read = createManagedChannelPurchasedContextRead({
      client,
      actorId: id(111),
      bundles: { read: vi.fn(async () => f.context.bundle) },
    });

    const detailFor = (listingId: string, offerRef: string, scope: typeof f.capture.scope) => ({
      listing: { ...f.context.listing, id: listingId, externalOfferRef: offerRef, scope },
      qualification: null,
      currentApproval: null,
      firstApproval: { ...f.context.firstApproval, listingId },
      firstQualification: {
        ...f.context.firstQualification,
        listingId,
        offer: { ...f.context.firstQualification.offer, scope, externalOfferRef: offerRef },
      },
    });

    // 1. Two concurrent calls for the same key share one in-flight RPC; distinct listing and distinct tenant keys stay isolated.
    const p1 = read.contexts(captureA1);
    const p2 = read.contexts(captureA1);
    const pB = read.contexts(captureB);
    const pC = read.contexts(captureC);
    await vi.waitFor(() => { expect(gates).toHaveLength(3); });
    expect(client.rpc).toHaveBeenCalledTimes(3);

    const listingAGates = gates.filter(g => g.listingId === listingA);
    expect(listingAGates).toHaveLength(2);
    listingAGates[0].resolve({
      data: detailFor(listingA, "offer:a", f.capture.scope),
      error: null,
    });
    listingAGates[1].resolve({
      data: detailFor(listingA, "offer:a", captureC.scope),
      error: null,
    });
    gates.find(g => g.listingId === listingB)!.resolve({
      data: detailFor(listingB, "offer:b", captureB.scope),
      error: null,
    });

    const [res1, res2, resB, resC] = await Promise.all([p1, p2, pB, pC]);
    expect(res1).toEqual(res2);
    expect(res1[0].listing).not.toBe(res2[0].listing);
    expect(resB[0].listing.id).toBe(listingB);
    expect(resB[0].scope.connectionId).toBe(connectionB);
    expect(resC[0].scope.connectionId).toBe(connectionC);

    // 2. Failure cleans up the in-flight entry so the next call retries instead of replaying the rejection.
    gates.length = 0;
    const pFail1 = read.contexts(captureA1);
    const pFail2 = read.contexts(captureA1);
    await vi.waitFor(() => { expect(gates).toHaveLength(1); });
    expect(client.rpc).toHaveBeenCalledTimes(4);

    gates[0].resolve({ data: null, error: { message: "transient" } });
    await expect(pFail1).rejects.toThrow(ChannelControlError);
    await expect(pFail2).rejects.toThrow(ChannelControlError);

    const pRetry = read.contexts(captureA1);
    await vi.waitFor(() => { expect(gates).toHaveLength(2); });
    expect(client.rpc).toHaveBeenCalledTimes(5);
    gates[1].resolve({ data: detailFor(listingA, "offer:a", f.capture.scope), error: null });
    const retried = await pRetry;
    expect(retried[0].listing.id).toBe(listingA);
  });
});
