import { describe, expect, it } from "vitest";
import { expandCheckoutBundles, type CheckoutBundleOffer, type CheckoutBundleLine } from "../../src/catalog/checkoutBundles.js";

const pair: CheckoutBundleOffer = {
  code: "pair", title: "Pair", mode: "one_time", bundleId: "id", priceId: "price", revision: "1",
  targetPriceMinor: 7799, components: [{ sku: "a", quantity: 2, unitPriceMinor: 3900 }],
};
const line = { bundle: { code: pair.code }, lineKey: "pair", quantity: 1, mode: pair.mode };
const total = (prices: { unitGrossMinor: number; quantity: number }[]) =>
  prices.reduce((sum, p) => sum + p.unitGrossMinor * p.quantity, 0);

describe("purchase selection for virtual bundles", () => {
  it.each([7800, 7600, 7799])("allocates %i per set, including each cent remainder", targetPriceMinor => {
    const input = { lines: [{ ...line, quantity: 2 }], offers: [{ ...pair, targetPriceMinor }] };
    const result = expandCheckoutBundles(input);
    expect(total(result.bundlePricing)).toBe(targetPriceMinor * 2);
    for (const index of [1, 2]) {
      const parts = result.bundlePricing.filter((_, i) => result.bundleAllocations[i]!.bundleIndex === index);
      expect(total(parts)).toBe(targetPriceMinor);
      if (targetPriceMinor === 7799) expect(parts.map(p => p.unitGrossMinor)).toEqual([3900, 3899]);
    }
    expect(expandCheckoutBundles(input)).toEqual(result);
  });

  it("keeps loose units and two offers sharing the same SKU separate across reorder", () => {
    const trio = { ...pair, code: "three", bundleId: "three", priceId: "3333", targetPriceMinor: 3333,
      components: ["a", "b", "c"].map((sku, index) => ({ sku, quantity: 1, unitPriceMinor: 3900 - index })) };
    const lines = [line, { ...line, lineKey: "other", bundle: { code: trio.code } },
      { lineKey: "loose", quantity: 1, sku: "a", mode: pair.mode }];
    const expand = (input: CheckoutBundleLine[]) => expandCheckoutBundles({ lines: input, offers: [trio, pair] });
    const first = expand(lines);
    const second = expand([...lines].reverse());
    expect(first.bundlePricing).toHaveLength(5);
    expect(total(first.bundlePricing)).toBe(7799 + 3333);
    expect(first.bundlePricing.some(p => p.lineKey === "loose")).toBe(false);
    expect(second.bundlePricing).toEqual(expect.arrayContaining(first.bundlePricing));
    expect(second.bundleAllocations).toEqual(expect.arrayContaining(first.bundleAllocations));
  });

  it("rejects forged prices, unknown offers, nested contents and line-key collisions", () => {
    for (const lines of [[{ ...line, price: 1 }], [{ ...line, bundle: { code: "retired" } }],
      [{ ...line, bundle: { ...line.bundle, choices: [line] } }], [line, line],
      [line, { sku: "a", lineKey: "b2_1_1", mode: pair.mode, quantity: 1 }]]) {
      expect(() => expandCheckoutBundles({ lines: lines as CheckoutBundleLine[], offers: [pair] })).toThrow(/bundle_/u);
    }
  });

  it("enforces 2 + 4, supports a substitution and prices the selected contents only", () => {
    const select = (a: number, b: number, pricing: "sum" | "fixed" = "fixed", sku = "a") =>
      expandCheckoutBundles({ lines: [{ ...line, mode: "subscription", bundle: { ...line.bundle,
        choices: [{ sku, quantity: a }, { sku: "b", quantity: b }] } }],
        offers: [{ ...pair, mode: "subscription", choice: { pricing, editable: true,
          groups: [{ quantity: 2, skus: ["a", "c"] }, { quantity: 4, skus: ["b"] }] },
          components: ["a", "b", "c"].map((code, index) => ({ sku: code, quantity: 5, unitPriceMinor: 3900 - index })) }] });
    for (const [a, b] of [[2, 3], [2, 5], [1, 5]] as const) expect(() => select(a, b)).toThrow("bundle_choice_invalid");
    expect(total(select(2, 4).bundlePricing)).toBe(7799);
    expect(total(select(2, 4, "fixed", "c").bundlePricing)).toBe(7799);
    expect(total(select(2, 4, "sum").bundlePricing)).toBe(3900 * 2 + 3899 * 4);
    expect(total(select(2, 4, "sum", "c").bundlePricing)).toBe(3898 * 2 + 3899 * 4);
  });
});
