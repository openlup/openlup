import { compareCommerceConversions } from "../../src/marketing/server/index.js";
import { expect, it } from "vitest";
import {
  createPostgresCommerceReconciliationReadPort, createPostgresCommerceSettlementReadPort, type RefundCoverage,
} from "../../src/commerce/server/postgres/index.js";

const scope = { installation: "north", mode: "test", provider: "demo", account: "demo" } as const;
function capture(no: number, subtotal: string, tax: string) {
  const total = String(BigInt(subtotal) + 500n + BigInt(tax));
  return {
    orderId: "00000000-0000-0000-0000-00000000000" + no, bound: true, present: true,
    environment: "test", currency: "USD", scoped: true, version: null,
    cycleId: no === 3 ? "cycle" : null, cycleSubtotal: no === 3 ? subtotal : null, cycleShipping: no === 3 ? "500" : null,
    draft: no !== 3, included: "false", total, quoteTotal: total, quoteCurrency: "USD",
    subtotal, goods: subtotal, discount: "0", tax, taxHeader: tax, shipping: "500", shippingDiscount: null,
    activated: no === 2, renewalId: no === 3 ? "renewal" : null, mode: no === 1 ? "one_time" : "subscription",
  };
}
const first = capture(1, "3900", "440");
const snapshot = {
  typedShape: true, typedKind: null, same: true, sameScope: true, state: "accepted", amount: "4840", ref: "charge", kind: "cumulative-snapshot",
};
const delta = {
  ...snapshot, amount: "2000", kind: "event-delta", typedKind: "event-delta", original: "4840",
  originalCurrency: "USD", refund: "2000", refundCurrency: "USD", operation: "r1",
};
const rest = { ...delta, operation: "r2", refund: "2840", amount: "2840" };
const reversal = { ...delta, typedKind: "full-reversal", reason: "refund", amount: "4840", refund: null, refundCurrency: null };
async function report(...rows: Array<Record<string, unknown> & {orderId: string}>) {
  const port = createPostgresCommerceSettlementReadPort({ query: async () => ({ rows }) }, scope);
  return port.read(rows.map(row => row.orderId));
}

it("reconciles independent purchases with retained net shipping and separates the activation", async () => {
  const { rows, totals } = await report({ ...first, refunds: [snapshot] }, capture(2, "3500", "400"), capture(3, "3500", "320"));
  expect(totals).toMatchObject([{ currency: "USD", capturedMinor: "13560", refundedMinor: null,
    capturedLessEvidencedRefundMinor: null, deliveryNetMinor: "1500", taxMinor: "1160" }]);
  expect(rows.map(row => row.purchase)).toEqual(["one_time", "activation", "renewal"]);
  expect(rows.reduce((sum, row) => sum + BigInt(row.capturedMinor!), 0n)).toBe(13560n);
  expect(rows.reduce((sum, row) => sum + BigInt(row.breakdown!.taxMinor), 0n)).toBe(1160n);
  expect(rows.reduce((sum, row) => sum + BigInt(row.breakdown!.deliveryNetMinor), 0n)).toBe(1500n);
  expect(rows.reduce((sum, row) => sum + BigInt(row.breakdown!.merchandiseNetMinor), 0n)).toBe(10900n);
  expect(rows[0]).toMatchObject({ allocationStatus: "unsupported", capturedLessEvidencedRefundMinor: "0" });
  expect(rows.slice(1).every(row => row.refundStatus === "unknown")).toBe(true);
  expect(BigInt(totals[0]!.capturedMinor!) - BigInt(rows[0]!.refundedMinor!)).toBe(8720n);
  expect(totals[0]).not.toHaveProperty("marginMinor");
});

it.each([
  [[snapshot, { ...snapshot, amount: "2000" }], "4840", "evidenced"],
  [[delta, rest, delta], "4840", "evidenced"],
  [[snapshot, delta], null, "unknown"],
  [[{ ...snapshot, amount: "2000" }, snapshot, { ...snapshot, amount: "2000", state: "ignored" }, delta, rest], null, "unknown"],
  [[{ ...delta, kind: "cumulative-snapshot" }], null, "conflict"],
  [[reversal, reversal], "4840", "evidenced"],
  [[{ ...reversal, reason: "chargeback" }], null, "unknown"],
  [[{ ...reversal, refund: "2000" }], null, "conflict"],
  [[{ ...delta, operation: " " }], null, "unknown"],
  [[{ ...delta, operation: null }], null, "unknown"],
  [[{ ...snapshot, state: "ignored" }], null, "unknown"],
  [[{ ...snapshot, same: false }], null, "conflict"],
  [[{ ...snapshot, sameScope: false }], null, "conflict"],
  [[{ ...delta, sameScope: null }], null, "unknown"],
  [[{ ...snapshot, amount: "4841" }], null, "conflict"],
  [[delta, { ...rest, operation: "r1" }], null, "conflict"],
  [[delta, rest, { ...delta, operation: "r3" }], null, "conflict"],
] as const)("reconciles refund evidence %# without assuming coverage", async (refunds, refundedMinor, refundStatus) => {
  const { rows } = await report({ ...first, refunds });
  expect(rows[0]).toMatchObject({ refundedMinor, refundStatus });
});

it("keeps status-only refunds unknown and never repairs a broken V2 snapshot with a V0 quote", async () => {
  const { rows } = await report({ ...first, orderStatus: "refunded", version: "v2", readKind: "refused", bound: false });
  expect(rows[0]).toMatchObject({ status: "conflict", eligible: false, capturedMinor: null, breakdown: null, refundedMinor: null });
});

it("rejects incomplete or reordered data instead of publishing a partial batch", async () => {
  const port = createPostgresCommerceSettlementReadPort({ query: async () => ({ rows: [] }) }, scope);
  await expect(port.read([first.orderId])).rejects.toThrow("settlement_batch_incomplete");
});

it("never nets distinct currencies or mixes installation modes in the eligible subtotal", async () => {
  const { totals, coverage } = await report(first, { ...capture(2, "3500", "400"), currency: "EUR" },
    { ...capture(3, "3500", "320"), environment: "live" });
  expect(coverage).toEqual({ requested: 3, excluded: 1, eligible: 2 });
  expect(totals).toMatchObject([{ currency: "EUR", capturedMinor: "4400", taxMinor: null },
    { currency: "USD", capturedMinor: "4840", taxMinor: "440" }]);
});

it("never substitutes a checkout quote for missing or inconsistent renewal pricing", async () => {
  const renewal = { ...capture(3, "3500", "320"), draft: true };
  for (const change of [{ cycleId: null }, { cycleSubtotal: null }, { cycleShipping: "501" }]) {
    const { rows } = await report({ ...renewal, ...change });
    expect(rows[0]).toMatchObject({ purchase: "renewal", capturedMinor: "4320", breakdown: null });
  }
});

it("checks effective order lines after a product discount before exposing merchandise", async () => {
  const discounted = { ...first, subtotal: "4400", discount: "500" };
  expect((await report(discounted)).rows[0]?.breakdown?.merchandiseNetMinor).toBe("3900");
  expect((await report({ ...discounted, goods: "4400" })).rows[0]?.breakdown).toBeNull();
});

const recordedAt = "2020-10-10T12:00:01.000001Z";
const asOf = "2020-10-10T12:00:01.000002Z";
const mixed = [
  { ...delta, id: "d1", recordedAt }, { ...delta, id: "replay", recordedAt }, { ...rest, id: "d2", recordedAt },
  { ...snapshot, amount: "2000", id: "s1", recordedAt }, { ...snapshot, id: "s2", recordedAt },
  { ...snapshot, amount: "2000", id: "delayed", state: "ignored", recordedAt },
];
const operations = [{ operationId: "r1", amountMinor: "2000" }, { operationId: "r2", amountMinor: "2840" }];
const snapshots = [
  { evidenceId: "s1", operationIds: ["r1"] }, { evidenceId: "s2", operationIds: ["r1", "r2"] },
  { evidenceId: "delayed", operationIds: ["r1"] },
];
function fact(row = first, refunds: readonly unknown[] = []) {
  return { ...row, refunds, review: false, disputes: null, allocations: null, intent: "intent-" + row.orderId, evidenceId: "capture-" + row.orderId,
    attemptId: "attempt-" + row.orderId, occurredAt: "2020-10-10T12:00:00.000001Z", observedAt: "2020-10-10T12:00:02.000000Z" };
}
function receipt(capture: RefundCoverage["capture"]): RefundCoverage {
  const full = capture.orderId === first.orderId;
  return { capture, receiptId: "statement-" + capture.orderId, asOf, complete: true,
    operations: full ? operations : [], snapshots: full ? snapshots : [] };
}
function reconcile(rows: ReturnType<typeof fact>[], change?: (proof: RefundCoverage) => RefundCoverage) {
  const port = createPostgresCommerceReconciliationReadPort({ query: async () => ({ rows }) }, scope,
    change && { load: async captures => captures.map(capture => change(receipt(capture))) });
  return port.read(rows.map(row => row.orderId));
}

it("nets a mixed refund once alongside two independently attested zero balances", async () => {
  const facts = [fact(first, mixed), fact(capture(2, "3500", "400")), fact(capture(3, "3500", "320"))];
  const batch = await reconcile(facts, proof => proof);
  expect(batch.schemaVersion).toBe(2);
  expect(batch.totals).toMatchObject([{ currency: "USD", capturedMinor: "13560", refundedMinor: "4840",
    capturedLessRefundsMinor: "8720", merchandiseNetMinor: "10900", deliveryNetMinor: "1500", taxMinor: "1160" }]);
  expect(batch.rows.map(row => row.refundedMinor)).toEqual(["4840", "0", "0"]);
  expect(batch.rows[0]).toMatchObject({ refundStatus: "complete", evidencedRefundMinor: null, refundAsOf: asOf,
    refundReceiptId: "statement-" + first.orderId, refundCoverageDigest: expect.stringMatching(/^[a-f0-9]{64}$/) });
  const replay = await reconcile(facts, p => ({ ...p, operations: [...p.operations].reverse(),
    snapshots: [...p.snapshots].reverse().map(s => ({ ...s, operationIds: [...s.operationIds].reverse() })) }));
  expect(replay.digest).toBe(batch.digest);
});

it("keeps local evidence separate when no source certifies the entire list", async () => {
  const batch = await reconcile([fact(first, [mixed[0]]), fact(capture(2, "3500", "400"))]);
  expect(batch.rows.map(row => row.evidencedRefundMinor)).toEqual(["2000", null]);
  for (const row of batch.rows) expect(row).toMatchObject({ refundStatus: "unknown", refundedMinor: null,
    capturedLessRefundsMinor: null, refundCoverageDigest: null });
  expect(batch.totals[0]).toMatchObject({ capturedMinor: "9240", refundedMinor: null, capturedLessRefundsMinor: null });
});

it("detects changed operations under a reused receipt identity even for identical totals", async () => {
  const one = await reconcile([fact()], p => ({ ...p, snapshots: [] }));
  const two = await reconcile([fact()], p => ({ ...p, snapshots: [], operations: [{ operationId: "other", amountMinor: "4840" }] }));
  expect(one.rows[0]).toMatchObject({ refundStatus: "complete", refundedMinor: "4840", capturedLessRefundsMinor: "0" });
  expect(two.totals).toEqual(one.totals);
  expect(two.rows[0]?.refundCoverageDigest).not.toEqual(one.rows[0]?.refundCoverageDigest);
  expect(two.digest).not.toEqual(one.digest);
});

it.each([
  ["unknown", { complete: false }],
  ["unknown", { asOf: "2020-10-10T12:00:01.000000Z" }],
  ["unknown", { snapshots: snapshots.slice(0, 2) }],
  ["conflict", { asOf: "2020-10-10T12:00:02.000001Z" }],
  ["conflict", { asOf: "2020-02-30T00:00:00Z" }],
  ["conflict", { receiptId: " " }],
  ["conflict", { operations: [...operations, operations[0]] }],
  ["conflict", { operations: [{ operationId: "r1", amountMinor: "4841" }] }],
  ["conflict", { operations: [{ operationId: "r1", amountMinor: "2000.0" }] }],
  ["conflict", { operations: operations.slice(1) }],
  ["conflict", { snapshots: [...snapshots, snapshots[0]] }],
  ["conflict", { snapshots: [...snapshots, { evidenceId: "extra", operationIds: ["r1"] }] }],
  ["conflict", { snapshots: [{ evidenceId: "s1", operationIds: ["r1", "r1"] }] }],
  ["conflict", { snapshots: [{ evidenceId: "s1", operationIds: ["r2"] }] }],
] as const)("keeps a broken receipt out of net totals %#", async (refundStatus, change) => {
  const batch = await reconcile([fact(first, mixed)], p => ({ ...p, ...change } as RefundCoverage));
  expect(batch.rows[0]).toMatchObject({ refundStatus, refundedMinor: null, capturedLessRefundsMinor: null,
    refundReceiptId: null, refundAsOf: null, refundCoverageDigest: null });
  expect(batch.totals[0]).toMatchObject({ refundedMinor: null, capturedLessRefundsMinor: null });
});

it("rejects two balanced snapshot links whose membership cannot be cumulative", async () => {
  const refunds = [{ ...snapshot, recordedAt, amount: "2000", id: "a" }, { ...snapshot, recordedAt, amount: "2840", id: "b" }];
  const batch = await reconcile([fact(first, refunds)], p => ({ ...p, snapshots: [
    { evidenceId: "a", operationIds: ["r1"] }, { evidenceId: "b", operationIds: ["r2"] },
  ] }));
  expect(batch.rows[0]).toMatchObject({ refundStatus: "conflict", refundedMinor: null });
});

it.each([
  { installation: "south" }, { mode: "live" }, { provider: "other" }, { account: null },
  { intent: "other" }, { evidenceId: "other" }, { attemptId: null }, { renewalId: "other" },
  { total: "0" }, { currency: "EUR" }, { occurredAt: "2020-10-10T12:00:00.000000Z" },
] as const)("checks every capture binding before certifying zero %#", async change => {
  const batch = await reconcile([fact()], p => ({ ...p, capture: { ...p.capture, ...change }, operations: [], snapshots: [] }));
  expect(batch.rows[0]).toMatchObject({ refundStatus: "conflict", refundedMinor: null });
});

it("requires a fresh receipt even for a capture without local refunds", async () => {
  const batch = await reconcile([fact()], p => ({ ...p, asOf: "2020-10-10T12:00:00Z", operations: [], snapshots: [] }));
  expect(batch.rows[0]).toMatchObject({ refundStatus: "unknown", refundedMinor: null });
});

it("fails closed on absent, ambiguous and foreign statements", async () => {
  function read(count: number, foreign = false) {
    const port = createPostgresCommerceReconciliationReadPort({ query: async () => ({ rows: [fact()] }) }, scope, {
      load: async captures => Array.from({ length: count }, () =>
        receipt(foreign ? { ...captures[0]!, orderId: "other" } : captures[0]!)),
    });
    return port.read([first.orderId]);
  }
  expect((await read(0)).rows[0]).toMatchObject({ refundStatus: "unknown", refundedMinor: null });
  await expect(read(2)).rejects.toThrow("settlement_coverage_invalid");
  await expect(read(1, true)).rejects.toThrow("settlement_coverage_invalid");
});

it.each([
  { sameScope: false }, { same: false }, { typedShape: false }, { originalCurrency: "EUR" },
  { refund: "1999", amount: "1999" }, { operation: "another" },
])("rejects a claim inconsistent with a local delta %#", async change => {
  const batch = await reconcile([fact(first, [{ ...delta, id: "d", recordedAt, ...change }])], p => ({ ...p, snapshots: [] }));
  expect(batch.rows[0]).toMatchObject({ refundedMinor: null, capturedLessRefundsMinor: null });
});

it("commits to equal-value snapshot membership in the receipt digest", async () => {
  const local = fact(first, [{ ...snapshot, amount: "2000", id: "s", recordedAt }]);
  const read = (id: string) => reconcile([local], p => ({ ...p,
    operations: ["a", "b"].map(operationId => ({ operationId, amountMinor: "2000" })),
    snapshots: [{ evidenceId: "s", operationIds: [id] }],
  }));
  const a = await read("a"), b = await read("b");
  expect(a.rows[0]).toMatchObject({ refundStatus: "complete", refundedMinor: "4000", evidencedRefundMinor: "2000" });
  expect(b.totals).toEqual(a.totals);
  expect(a.rows[0]?.refundCoverageDigest).not.toEqual(b.rows[0]?.refundCoverageDigest);
});

it("never asks the provider to attest out-of-scope or unbound captures", async () => {
  const rows = [{ ...fact(), environment: "live" }, { ...fact(capture(2, "3500", "400")), scoped: false },
    { ...fact(capture(3, "3500", "320")), bound: false }];
  const batch = await reconcile(rows, () => { throw new Error("unexpected lookup"); });
  expect(batch.coverage).toEqual({ requested: 3, eligible: 0, excluded: 3 });
  expect(batch.totals).toEqual([]);
  expect(batch.rows.every(row => row.refundedMinor === null)).toBe(true);
});

it("does not allocate the same operation as both a delta and a snapshot increment", async () => {
  const row = { ...fact(first, mixed), allocations: [
    { valid: true, requestId: "a", fromMinor: "0", amountMinor: "2000", evidenceId: "d1" },
    { valid: true, requestId: "b", fromMinor: "2000", amountMinor: "2000", evidenceId: "s1" },
  ] };
  const port = createPostgresCommerceReconciliationReadPort({ query: async () => ({ rows: [row] }) },
    scope, { load: async captures => captures.map(receipt) });
  expect((await port.read([first.orderId])).rows).toMatchObject([
    { refundedMinor: "4840", allocationStatus: "conflict", refundAllocations: [] },
  ]);
});

it("compares consented buyer and server observations once against each settled order", async () => {
  const batch = await reconcile([fact(first, mixed), fact({ ...capture(2, "3500", "400"), currency: "EUR" }),
    fact(capture(3, "3500", "320"))], proof => proof);
  const purchase = { eventId: "paid", eventName: "purchase", orderId: first.orderId, eventTimeIso: recordedAt,
    currency: "USD", valueMinor: 4840, consent: { marketingAnalytics: true }, actionSource: "website" } as const;
  const refunds = operations.map(op => ({ ...purchase, eventName: "refund" as const, eventId: op.operationId,
    valueMinor: Number(op.amountMinor) }));
  const result = compareCommerceConversions(batch, {
    buyer: [purchase, ...refunds, { ...purchase, consent: { marketingAnalytics: false }, valueMinor: 1 }],
    server: [purchase, purchase, ...refunds, { ...purchase, eventId: "second", orderId: batch.rows[1]!.orderId,
      valueMinor: 4400 }, { ...purchase, eventId: "other", orderId: "unknown" }],
  });
  expect(result.orders).toEqual([
    { orderId: first.orderId, purchase: { buyer: "matched", server: "matched", combined: "matched" },
      refund: { buyer: "matched", server: "matched", combined: "matched" } },
    { orderId: batch.rows[1]!.orderId, purchase: { buyer: "unobserved", server: "mismatch", combined: "mismatch" },
      refund: { buyer: "unobserved", server: "unobserved", combined: "unobserved" } },
    { orderId: batch.rows[2]!.orderId, purchase: { buyer: "unobserved", server: "unobserved", combined: "unobserved" },
      refund: { buyer: "unobserved", server: "unobserved", combined: "unobserved" } },
  ]);
  expect(result.unmatched).toEqual(["other"]);
  expect(batch.totals).toMatchObject([{ currency: "EUR", capturedLessRefundsMinor: "4400" },
    { currency: "USD", capturedLessRefundsMinor: "4320" }]);
});

it("keeps conflicting identities, missing evidence and non-money signals out of matches", async () => {
  const batch = await reconcile([fact(first), { ...fact(capture(2, "3500", "400")), review: true }]);
  const event = { eventId: "paid", eventName: "purchase", orderId: first.orderId, eventTimeIso: recordedAt,
    currency: "USD", valueMinor: 4840, consent: { marketingAnalytics: true }, actionSource: "website" } as const;
  const result = compareCommerceConversions(batch, {
    buyer: [event, { ...event, eventId: "refund", eventName: "refund" }],
    server: [{ ...event, valueMinor: 1 }, { ...event, eventId: "other", orderId: batch.rows[1]!.orderId },
      ...["click", "message", "retry_authorized"].map(customEventName =>
        ({ ...event, eventName: "custom" as const, eventId: customEventName, customEventName }))],
  });
  expect(result.orders[0]).toMatchObject({ purchase: { combined: "mismatch" }, refund: { combined: "unknown" } });
  expect(result.unmatched).toEqual(["other"]);
  expect(batch.totals[0]).toMatchObject({ capturedMinor: "4840", capturedLessRefundsMinor: null });
});
