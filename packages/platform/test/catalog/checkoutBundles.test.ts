import { describe, expect, it, vi } from "vitest";
import { expandCheckoutBundles, listCheckoutBundles, type CheckoutBundleOffer, type CheckoutBundleLine } from "../../src/catalog/checkoutBundles.js";
import { readEffectiveBundles } from "../../src/catalog/effectiveBundleCatalogStore.js";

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

  it("splits a fixed net target over the chosen six units before tax and keeps the gross path separate", () => {
    const offer: CheckoutBundleOffer = { ...pair, amountKind: "net", mode: "subscription", targetPriceMinor: 5000,
      choice: { pricing: "fixed", editable: true, groups: [{ quantity: 2, skus: ["a", "c"] }, { quantity: 4, skus: ["b"] }] },
      components: ["a", "b", "c"].map(sku => ({ sku, quantity: 6, unitPriceMinor: 1000,
        anchor: { skuId: sku, basePriceEntryId: sku, priceListId: "list", documentRevisionId: sku, documentDigest: "a".repeat(64) } })) };
    const choose = (a: number, b: number, sku = "a") => ({ ...line, mode: offer.mode,
      bundle: { code: offer.code, choices: [{ sku, quantity: a }, { sku: "b", quantity: b }] } });
    const expand = (box: CheckoutBundleLine) => expandCheckoutBundles({ amountKind: "net", lines: [box], offers: [offer] });
    for (const [a, b] of [[2, 3], [2, 5], [3, 3]] as const) expect(() => expand(choose(a, b))).toThrow("bundle_choice_invalid");
    for (const sku of ["a", "c"]) {
      const result = expand(choose(2, 4, sku));
      expect(result.bundlePricing).toHaveLength(4);
      expect(result.bundlePricing.map(p => [p.sku, p.quantity, p.unitNetMinor])).toEqual(expect.arrayContaining([
        [sku, 1, 834], [sku, 1, 833], ["b", 1, 834], ["b", 3, 833],
      ]));
      for (const part of result.bundlePricing) expect(part).not.toHaveProperty("unitGrossMinor");
    }
    expect(() => expandCheckoutBundles({ lines: [choose(2, 4)], offers: [offer] })).toThrow("bundle_unavailable");
    expect(() => expandCheckoutBundles({ amountKind: "net", lines: [line], offers: [pair] })).toThrow("bundle_unavailable");
    expect(() => expandCheckoutBundles({ amountKind: "net", lines: [line], offers: [{ ...pair, amountKind: "net" }] }))
      .toThrow("bundle_price_invalid");
    expect(expandCheckoutBundles({ amountKind: "gross", lines: [line], offers: [pair] }))
      .toEqual(expandCheckoutBundles({ lines: [line], offers: [pair] }));
  });

  it("filters out misconfigured choice bundles in listCheckoutBundles before surfacing", async () => {
    const gtin = (seed: number) => {
      const body = `0000042${String(seed).padStart(5, "0")}`;
      const sum = [...body].reverse().reduce((acc, digit, index) => acc + Number(digit) * (index % 2 ? 1 : 3), 0);
      return body + String((10 - sum % 10) % 10);
    };
    const makeComponent = (bundleId: string, sku: string, quantity: number, seed: number) => ({
      bundle_id: bundleId, sku, title: sku, product_slug: sku.toLowerCase(), variant_id: bundleId,
      quantity, is_addon: false, sort_order: seed, sku_status: "active", product_status: "active",
      net_weight_g: 250, sellable_standalone: true, sellable_in_subscription: true, document_ready: true,
      identifiers: [{ issuer: "synthetic", normalizedValue: gtin(seed), kind: "gtin", packKind: "unit", packQuantity: 1, isPrimary: true }],
      reference_unit_price_minor: 1000, reference_price_count: 1,
    });
    const feedRows = [
      { id: "ok", code: "CHOICE-OK", title: "Valid", fulfillment_mode: "virtual", mode: "one_time", target_price_minor: 2000,
        price_list_id: "pl-1", currency: "XXX", region_code: "ZZ", revision: "1", price_id: "p-ok",
        composition_constraint: { kind: "choice", version: 1, data: { pricing: "fixed", editable: true, groups: [{ quantity: 2, skus: ["A", "B"] }] } } },
      { id: "dup", code: "CHOICE-DUP", title: "Duplicate SKU", fulfillment_mode: "virtual", mode: "one_time", target_price_minor: 2000,
        price_list_id: "pl-1", currency: "XXX", region_code: "ZZ", revision: "1", price_id: "p-dup",
        composition_constraint: { kind: "choice", version: 1, data: { pricing: "fixed", editable: true, groups: [{ quantity: 1, skus: ["A"] }, { quantity: 1, skus: ["A"] }] } } },
      { id: "part", code: "CHOICE-PART", title: "Missing Component", fulfillment_mode: "virtual", mode: "one_time", target_price_minor: 2000,
        price_list_id: "pl-1", currency: "XXX", region_code: "ZZ", revision: "1", price_id: "p-part",
        composition_constraint: { kind: "choice", version: 1, data: { pricing: "fixed", editable: true, groups: [{ quantity: 1, skus: ["A"] }] } } },
      { id: "cap", code: "CHOICE-CAP", title: "Unreachable Capacity", fulfillment_mode: "virtual", mode: "one_time", target_price_minor: 2000,
        price_list_id: "pl-1", currency: "XXX", region_code: "ZZ", revision: "1", price_id: "p-cap",
        composition_constraint: { kind: "choice", version: 1, data: { pricing: "fixed", editable: true, groups: [{ quantity: 3, skus: ["A", "B"] }] } } },
    ];
    const componentRows = [
      makeComponent("ok", "A", 1, 1), makeComponent("ok", "B", 1, 2),
      makeComponent("dup", "A", 2, 3),
      makeComponent("part", "A", 1, 4), makeComponent("part", "B", 1, 5),
      makeComponent("cap", "A", 1, 6), makeComponent("cap", "B", 1, 7),
    ];
    const query = vi.fn(async (sql: string) => {
      if (sql.includes("FROM public.catalog_bundles b")) return { rows: feedRows };
      if (sql.includes("FROM public.price_lists")) return { rows: [{ id: "pl-1", currency: "XXX", region_code: "ZZ" }] };
      if (sql.includes("FROM unnest")) return { rows: componentRows };
      return { rows: [] };
    });
    const offers = await listCheckoutBundles({ query }, { currency: "XXX", regionCode: "ZZ", atTime: "2040-01-01T00:00:00Z", mode: "one_time" });
    expect(offers.map(o => o.code)).toEqual(["CHOICE-OK"]);
  });

  it("groups feed rows by bundle id and selects mode-specific prices without duplicate list lookups", async () => {
    const gtin = (seed: number) => {
      const body = `0000042${String(seed).padStart(5, "0")}`;
      const sum = [...body].reverse().reduce((acc, digit, index) => acc + Number(digit) * (index % 2 ? 1 : 3), 0);
      return body + String((10 - sum % 10) % 10);
    };
    const feedRows = [
      { id: "b1", code: "SET-1", title: "Set 1", fulfillment_mode: "virtual", composition_constraint: {}, mode: "any", target_price_minor: 1500, price_list_id: "pl-1", currency: "XXX", region_code: "ZZ" },
      { id: "b1", code: "SET-1", title: "Set 1", fulfillment_mode: "virtual", composition_constraint: {}, mode: "one_time", target_price_minor: 1600, price_list_id: "pl-1", currency: "XXX", region_code: "ZZ" },
      { id: "b2", code: "SET-2", title: "Set 2", fulfillment_mode: "virtual", composition_constraint: {}, mode: "one_time", target_price_minor: 1800, price_list_id: "pl-1", currency: "XXX", region_code: "ZZ" },
    ];
    const componentRows = [
      {
        bundle_id: "b1", sku: "SKU-1", title: "Sku 1", product_slug: "sku-1", variant_id: "v1", quantity: 1, is_addon: false, sort_order: 0,
        sku_status: "active", product_status: "active", net_weight_g: 250, sellable_standalone: true, sellable_in_subscription: true, document_ready: true,
        identifiers: [{ issuer: "synthetic", normalizedValue: gtin(1), kind: "gtin", packKind: "unit", packQuantity: 1, isPrimary: true }],
        reference_unit_price_minor: 1000, reference_price_count: 1,
      },
      {
        bundle_id: "b2", sku: "SKU-2", title: "Sku 2", product_slug: "sku-2", variant_id: "v2", quantity: 1, is_addon: false, sort_order: 0,
        sku_status: "archived", product_status: "active", net_weight_g: 250, sellable_standalone: true, sellable_in_subscription: true, document_ready: true,
        identifiers: [{ issuer: "synthetic", normalizedValue: gtin(2), kind: "gtin", packKind: "unit", packQuantity: 1, isPrimary: true }],
        reference_unit_price_minor: 1000, reference_price_count: 1,
      },
    ];
    const query = vi.fn(async (sql: string) => {
      if (sql.includes("FROM public.catalog_bundles b")) return { rows: feedRows };
      if (sql.includes("FROM public.price_lists")) return { rows: [{ id: "pl-1", currency: "XXX", region_code: "ZZ" }] };
      if (sql.includes("FROM unnest")) return { rows: componentRows };
      return { rows: [] };
    });

    const result = await readEffectiveBundles({ query }, { currency: "XXX", regionCode: "ZZ", atTime: "2040-01-01T00:00:00Z", mode: "one_time" });
    expect(result).toHaveLength(1);
    expect(result[0]?.row).toMatchObject({ id: "b1", target_price_minor: 1600, mode: "one_time" });
    expect(query.mock.calls.filter(([sql]) => sql.includes("FROM public.price_lists"))).toHaveLength(1);
  });
});
