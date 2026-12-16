import { expect, it } from "vitest";
import { createPostgresCommerceSettlementReadPort } from "../../src/commerce/server/postgres/index.js";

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
