import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  deriveOrderMoney,
  ORDER_HEADER_MONEY_COLUMNS,
  ORDER_ITEM_MONEY_COLUMNS,
  type OrderMoneyHeaderRow,
  type OrderMoneyItemRow,
} from "../../src/commerce/orderMoney.js";

const order: OrderMoneyHeaderRow = {
  id: "order-1",
  currency: "XTS",
  subtotal_cents: 8_940,
  discount_cents: 745,
  shipping_cents: 1_200,
  shipping_discount_cents: 1_200,
  tax_cents: 607,
  total_cents: 8_195,
};

const items: OrderMoneyItemRow[] = [
  {
    id: "line-1",
    quantity: 3,
    unit_price_cents: 745,
    total_cents: 2_235,
    discount_allocated_cents: 186,
    effective_total_cents: 2_049,
    effective_net_cents: 1_897,
    vat_rate_bps: 800,
  },
  {
    id: "line-2",
    quantity: 1,
    unit_price_cents: 6_705,
    total_cents: 6_705,
    discount_allocated_cents: 559,
    effective_total_cents: 6_146,
    effective_net_cents: 5_691,
    vat_rate_bps: 800,
  },
];

describe("deriveOrderMoney", () => {
  it("trusts the frozen item allocation and validates free delivery", () => {
    expect(deriveOrderMoney(order, items)).toEqual({
      orderId: "order-1",
      currency: "XTS",
      subtotal: 8_940,
      productDiscount: 745,
      shippingGross: 1_200,
      shippingDiscount: 1_200,
      shippingEffective: 0,
      tax: 607,
      total: 8_195,
      lines: [
        {
          id: "line-1",
          quantity: 3,
          catalogUnit: 745,
          catalogTotal: 2_235,
          discountAllocated: 186,
          effectiveGross: 2_049,
          effectiveNet: 1_897,
          vatRateBps: 800,
        },
        {
          id: "line-2",
          quantity: 1,
          catalogUnit: 6_705,
          catalogTotal: 6_705,
          discountAllocated: 559,
          effectiveGross: 6_146,
          effectiveNet: 5_691,
          vatRateBps: 800,
        },
      ],
      validationScope: "full",
      reconciled: true,
      issueCodes: [],
    });
  });

  it("uses header-only validation when lines were not selected", () => {
    const result = deriveOrderMoney(order);
    expect(result.validationScope).toBe("header");
    expect(result.reconciled).toBe(true);
    expect(result.lines).toEqual([]);
  });

  it("falls back to catalog values and emits one diagnostic for a NULL trio", () => {
    const diagnostic = vi.fn();
    const result = deriveOrderMoney(order, [{
      ...items[0]!,
      total_cents: 8_940,
      discount_allocated_cents: null,
      effective_total_cents: null,
      effective_net_cents: null,
    }], diagnostic);

    expect(result.lines[0]).toMatchObject({
      catalogTotal: 8_940,
      discountAllocated: 0,
      effectiveGross: 8_940,
      effectiveNet: 8_278,
    });
    expect(result.reconciled).toBe(false);
    expect(result.issueCodes).toEqual(expect.arrayContaining([
      "missing_item_canonical_money",
      "allocated_discount_mismatch",
      "effective_subtotal_mismatch",
      "total_positions_mismatch",
      "tax_total_mismatch",
    ]));
    expect(diagnostic).toHaveBeenCalledOnce();
    expect(diagnostic).toHaveBeenCalledWith(expect.objectContaining({
      event: "commerce_order_money_unreconciled",
      orderId: "order-1",
      validationScope: "full",
    }));
  });

  it("treats a partial trio as unreconciled and never mixes persisted with fallback values", () => {
    const result = deriveOrderMoney(order, [{
      ...items[0]!,
      total_cents: 8_940,
      discount_allocated_cents: 745,
      effective_total_cents: null,
      effective_net_cents: 7_588,
    }], vi.fn());

    expect(result.reconciled).toBe(false);
    expect(result.issueCodes).toContain("missing_item_canonical_money");
    expect(result.lines[0]).toMatchObject({
      catalogTotal: 8_940,
      discountAllocated: 0,
      effectiveGross: 8_940,
      effectiveNet: 8_278,
    });
  });

  it("reports persisted header, gross, net, and allocation mismatches without reallocating", () => {
    const result = deriveOrderMoney(
      { ...order, shipping_discount_cents: 1_300, total_cents: 8_200 },
      [{ ...items[0]!, effective_total_cents: 2_050, effective_net_cents: 1_896 }, items[1]!],
    );

    expect(result.reconciled).toBe(false);
    expect(result.lines[0]).toMatchObject({
      discountAllocated: 186,
      effectiveGross: 2_050,
      effectiveNet: 1_896,
    });
    expect(result.issueCodes).toEqual(expect.arrayContaining([
      "shipping_discount_out_of_range",
      "header_equation_mismatch",
      "item_gross_equation_mismatch",
      "item_net_vat_mismatch",
      "effective_subtotal_mismatch",
      "total_positions_mismatch",
      "tax_total_mismatch",
    ]));
  });

  it("validates the frozen catalog unit-by-quantity equation", () => {
    const result = deriveOrderMoney(order, [
      { ...items[0]!, unit_price_cents: 744 },
      items[1]!,
    ], vi.fn());

    expect(result.reconciled).toBe(false);
    expect(result.issueCodes).toContain("item_catalog_equation_mismatch");
  });

  it("rejects negative allocations even when aggregate equations balance", () => {
    const result = deriveOrderMoney({
      id: "order-balanced-negative-allocation",
      currency: "XTS",
      subtotal_cents: 200,
      discount_cents: 20,
      shipping_cents: 0,
      shipping_discount_cents: 0,
      tax_cents: 0,
      total_cents: 180,
    }, [
      {
        id: "line-negative",
        quantity: 1,
        unit_price_cents: 100,
        total_cents: 100,
        discount_allocated_cents: -10,
        effective_total_cents: 110,
        effective_net_cents: 110,
        vat_rate_bps: 0,
      },
      {
        id: "line-positive",
        quantity: 1,
        unit_price_cents: 100,
        total_cents: 100,
        discount_allocated_cents: 30,
        effective_total_cents: 70,
        effective_net_cents: 70,
        vat_rate_bps: 0,
      },
    ], vi.fn());

    expect(result.reconciled).toBe(false);
    expect(result.issueCodes).toEqual(expect.arrayContaining([
      "item_discount_out_of_range",
      "item_effective_money_out_of_range",
    ]));
    expect(result.lines[0]).toMatchObject({
      discountAllocated: -10,
      effectiveGross: 110,
    });
  });

  it("rejects invalid quantity and VAT without repairing persisted values", () => {
    const result = deriveOrderMoney(order, [
      {
        ...items[0]!,
        quantity: 0,
        vat_rate_bps: 10_001,
      },
      items[1]!,
    ], vi.fn());

    expect(result.reconciled).toBe(false);
    expect(result.issueCodes).toEqual(expect.arrayContaining([
      "item_quantity_out_of_range",
      "item_vat_rate_out_of_range",
    ]));
    expect(result.lines[0]).toMatchObject({ quantity: 0, vatRateBps: 10_001 });
  });

  it("does not let a failing diagnostic sink break the read fallback", () => {
    expect(() => deriveOrderMoney(
      { ...order, total_cents: 1 },
      undefined,
      () => { throw new Error("logger unavailable"); },
    )).not.toThrow();
  });

  it("emits the stable default diagnostic without throwing", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const result = deriveOrderMoney({ ...order, discount_cents: 9_000 });

    expect(result.issueCodes).toEqual(expect.arrayContaining([
      "product_discount_out_of_range",
      "header_equation_mismatch",
    ]));
    expect(warn).toHaveBeenCalledWith(
      "commerce_order_money_unreconciled",
      expect.stringContaining('"orderId":"order-1"'),
    );
    warn.mockRestore();
  });

  it("exports every canonical header and item money column", () => {
    expect(ORDER_HEADER_MONEY_COLUMNS).toBe(
      "currency, subtotal_cents, discount_cents, shipping_cents, shipping_discount_cents, tax_cents, total_cents",
    );
    expect(ORDER_ITEM_MONEY_COLUMNS).toBe(
      "unit_price_cents, total_cents, discount_allocated_cents, effective_total_cents, effective_net_cents, vat_rate_bps",
    );
  });

  it("reconciles tax-exclusive totals only when tax_included is false and keeps tax-inclusive headers fail-closed", () => {
    const exclusiveHeader: OrderMoneyHeaderRow = {
      id: "order-us-exclusive",
      currency: "USD",
      subtotal_cents: 10_000,
      discount_cents: 1_000,
      shipping_cents: 500,
      shipping_discount_cents: 0,
      tax_cents: 888,
      total_cents: 10_388,
      tax_included: false,
    };
    const exclusiveItems: OrderMoneyItemRow[] = [
      {
        id: "line-us-1",
        quantity: 2,
        unit_price_cents: 5_000,
        total_cents: 10_000,
        discount_allocated_cents: 1_000,
        effective_total_cents: 9_000,
        effective_net_cents: 9_000,
        vat_rate_bps: 0,
      },
    ];
    const exclusiveHeaderOnly = deriveOrderMoney(exclusiveHeader, undefined, () => {});
    expect(exclusiveHeaderOnly.reconciled).toBe(true);
    expect(exclusiveHeaderOnly.issueCodes).toEqual([]);
    expect(exclusiveHeaderOnly.tax).toBe(888);

    const exclusiveFull = deriveOrderMoney(exclusiveHeader, exclusiveItems, () => {});
    expect(exclusiveFull.reconciled).toBe(true);
    expect(exclusiveFull.issueCodes).toEqual([]);

    // Nonzero tax rate on single-rate and mixed-rate tax-exclusive orders must reconcile on net line/shipping amounts.
    const ratedExclusive = deriveOrderMoney(
      { ...exclusiveHeader, id: "order-us-exclusive-rated" },
      [{ ...exclusiveItems[0]!, vat_rate_bps: 888 }],
      () => {},
    );
    expect(ratedExclusive.reconciled).toBe(true);
    expect(ratedExclusive.issueCodes).toEqual([]);
    expect(ratedExclusive.tax).toBe(888);
    expect(ratedExclusive.total).toBe(10_388);
    expect(ratedExclusive.lines[0]?.effectiveNet).toBe(9_000);

    const mixedExclusive = deriveOrderMoney(
      {
        id: "order-us-exclusive-mixed",
        currency: "USD",
        subtotal_cents: 9_000,
        discount_cents: 0,
        shipping_cents: 500,
        shipping_discount_cents: 0,
        tax_cents: 454,
        total_cents: 9_954,
        tax_included: false,
      },
      [
        {
          id: "line-exempt",
          quantity: 1,
          unit_price_cents: 4_000,
          total_cents: 4_000,
          discount_allocated_cents: 0,
          effective_total_cents: 4_000,
          effective_net_cents: 4_000,
          vat_rate_bps: 0,
        },
        {
          id: "line-taxable",
          quantity: 1,
          unit_price_cents: 5_000,
          total_cents: 5_000,
          discount_allocated_cents: 0,
          effective_total_cents: 5_000,
          effective_net_cents: 5_000,
          vat_rate_bps: 825,
        },
      ],
      () => {},
    );
    expect(mixedExclusive.reconciled).toBe(true);
    expect(mixedExclusive.issueCodes).toEqual([]);

    // Corrupted effective_net_cents or tax_cents on tax_included: false must fail closed.
    const badNetExclusive = deriveOrderMoney(
      { ...exclusiveHeader, id: "order-us-exclusive-bad-net" },
      [{ ...exclusiveItems[0]!, effective_net_cents: 8_266, vat_rate_bps: 888 }],
      () => {},
    );
    expect(badNetExclusive.reconciled).toBe(false);
    expect(badNetExclusive.issueCodes).toEqual(expect.arrayContaining([
      "item_net_vat_mismatch",
      "tax_total_mismatch",
    ]));

    const badTaxExclusive = deriveOrderMoney(
      { ...exclusiveHeader, id: "order-us-exclusive-bad-tax", tax_cents: 887 },
      [{ ...exclusiveItems[0]!, vat_rate_bps: 888 }],
      () => {},
    );
    expect(badTaxExclusive.reconciled).toBe(false);
    expect(badTaxExclusive.issueCodes).toEqual(expect.arrayContaining([
      "header_equation_mismatch",
      "total_positions_mismatch",
      "tax_total_mismatch",
    ]));

    const mismatchedHeaderOnly = deriveOrderMoney({ ...exclusiveHeader, total_cents: 10_389 }, undefined, () => {});
    expect(mismatchedHeaderOnly.reconciled).toBe(false);
    expect(mismatchedHeaderOnly.issueCodes).toEqual(["header_equation_mismatch"]);

    const mismatchedFull = deriveOrderMoney({ ...exclusiveHeader, total_cents: 10_389 }, exclusiveItems, () => {});
    expect(mismatchedFull.reconciled).toBe(false);
    expect(mismatchedFull.issueCodes).toEqual(expect.arrayContaining([
      "header_equation_mismatch",
      "total_positions_mismatch",
      "tax_total_mismatch",
    ]));

    // Default (omitted) and explicit tax_included: true must fail closed on double-taxed headers.
    for (const taxIncluded of [undefined, true] as const) {
      const doubleTaxed = deriveOrderMoney({
        id: "order-inclusive-double-taxed",
        currency: "XTS",
        subtotal_cents: 10_000,
        discount_cents: 0,
        shipping_cents: 0,
        shipping_discount_cents: 0,
        tax_cents: 1_870,
        total_cents: 11_870,
        ...(taxIncluded !== undefined ? { tax_included: taxIncluded } : {}),
      }, undefined, () => {});
      expect(doubleTaxed.reconciled).toBe(false);
      expect(doubleTaxed.issueCodes).toEqual(["header_equation_mismatch"]);
    }

    const negativeTax = deriveOrderMoney({
      id: "order-negative-tax",
      currency: "USD",
      subtotal_cents: 10_000,
      discount_cents: 0,
      shipping_cents: 0,
      shipping_discount_cents: 0,
      tax_cents: -100,
      total_cents: 9_900,
      tax_included: false,
    }, undefined, () => {});
    expect(negativeTax.reconciled).toBe(false);
    expect(negativeTax.issueCodes).toEqual(["header_equation_mismatch"]);
  });
});

// Captured from d2cda7d5's implementation with the same neutral input corpus.
it("preserves the complete BASE money and diagnostic transcript for 63 boundary cases", () => {
  const header: OrderMoneyHeaderRow = { id: "order-example", currency: "XTS", subtotal_cents: 100,
    discount_cents: 10, shipping_cents: 20, shipping_discount_cents: 5, tax_cents: 5, total_cents: 105 };
  const line: OrderMoneyItemRow = { id: "line-example", quantity: 2, unit_price_cents: 50,
    total_cents: 100, discount_allocated_cents: 10, effective_total_cents: 90, effective_net_cents: 86, vat_rate_bps: 500 };
  const cases: Array<[OrderMoneyHeaderRow, OrderMoneyItemRow[] | undefined]> = [[header, undefined], [header, []], [header, [line]]];
  for (const key of Object.keys(header).filter(key => !["id", "currency"].includes(key))) {
    for (const value of [-1, 0, 1, Number.MAX_SAFE_INTEGER + 1]) cases.push([{ ...header, [key]: value }, [line]]);
  }
  for (const key of Object.keys(line).filter(key => key !== "id")) {
    for (const value of [-1, 0, 1, null, Number.MAX_SAFE_INTEGER + 1]) cases.push([header, [{ ...line, [key]: value }]]);
  }
  cases.push([header, [line, { ...line, id: "line-other", vat_rate_bps: 1000 }]]);
  const transcript = cases.map(([row, lines]) => {
    const diagnostics: unknown[] = [];
    const result = deriveOrderMoney(row, lines, diagnostic => diagnostics.push(diagnostic));
    return { result, diagnostics };
  });
  expect(cases).toHaveLength(63);
  expect(transcript[62]!.result.issueCodes).toEqual([
    "item_net_vat_mismatch",
    "catalog_subtotal_mismatch",
    "allocated_discount_mismatch",
    "effective_subtotal_mismatch",
    "total_positions_mismatch",
    "tax_total_mismatch",
  ]);
  expect(createHash("sha256").update(JSON.stringify(transcript)).digest("hex"))
    .toBe("b40e135648fd3e6a47681de3f40e7e5b041c6e685f67352e53a2b092de266785");
});

describe("deriveOrderMoney mixed-VAT reconciliation", () => {
  it("reconciles mixed-VAT orders with zero shipping and proportional shipping independently of line order", () => {
    const lineReduced: OrderMoneyItemRow = {
      id: "line-8",
      quantity: 1,
      unit_price_cents: 1080,
      total_cents: 1080,
      discount_allocated_cents: 108,
      effective_total_cents: 972,
      effective_net_cents: 900,
      vat_rate_bps: 800,
    };
    const lineStandard: OrderMoneyItemRow = {
      id: "line-23",
      quantity: 1,
      unit_price_cents: 1230,
      total_cents: 1230,
      discount_allocated_cents: 123,
      effective_total_cents: 1107,
      effective_net_cents: 900,
      vat_rate_bps: 2300,
    };
    const freeShipHeader: OrderMoneyHeaderRow = {
      id: "order-mixed-free-ship",
      currency: "XXX",
      subtotal_cents: 2310,
      discount_cents: 231,
      shipping_cents: 0,
      shipping_discount_cents: 0,
      tax_cents: 279,
      total_cents: 2079,
    };
    expect(deriveOrderMoney(freeShipHeader, [lineReduced, lineStandard], () => {})).toMatchObject({
      reconciled: true,
      issueCodes: [],
    });

    // Effective shipping 200 -> weights [972 @ 8%, 1107 @ 23%] -> [94 @ 8% (net 87), 106 @ 23% (net 86)] = 173 net.
    // Total net = 1800 + 173 = 1973, total gross = 2279, tax = 306.
    const paidShipHeader: OrderMoneyHeaderRow = {
      id: "order-mixed-paid-ship",
      currency: "XXX",
      subtotal_cents: 2310,
      discount_cents: 231,
      shipping_cents: 250,
      shipping_discount_cents: 50,
      tax_cents: 306,
      total_cents: 2279,
    };
    expect(deriveOrderMoney(paidShipHeader, [lineReduced, lineStandard], () => {})).toMatchObject({
      reconciled: true,
      issueCodes: [],
    });
    expect(deriveOrderMoney(paidShipHeader, [lineStandard, lineReduced], () => {})).toMatchObject({
      reconciled: true,
      issueCodes: [],
    });
    expect(
      deriveOrderMoney({ ...paidShipHeader, tax_cents: 305 }, [lineReduced, lineStandard], () => {}).issueCodes,
    ).toEqual(["tax_total_mismatch"]);
  });

  it("uses pre-discount catalog weights on 100%-discounted mixed-VAT orders and never throws on zero-weight or malformed rows", () => {
    const zeroEffReduced: OrderMoneyItemRow = {
      id: "line-8",
      quantity: 1,
      unit_price_cents: 1000,
      total_cents: 1000,
      discount_allocated_cents: 1000,
      effective_total_cents: 0,
      effective_net_cents: 0,
      vat_rate_bps: 800,
    };
    const zeroEffStandard: OrderMoneyItemRow = {
      id: "line-23",
      quantity: 1,
      unit_price_cents: 1000,
      total_cents: 1000,
      discount_allocated_cents: 1000,
      effective_total_cents: 0,
      effective_net_cents: 0,
      vat_rate_bps: 2300,
    };
    const fullDiscountHeader: OrderMoneyHeaderRow = {
      id: "order-mixed-full-discount",
      currency: "XXX",
      subtotal_cents: 2000,
      discount_cents: 2000,
      shipping_cents: 200,
      shipping_discount_cents: 0,
      tax_cents: 26,
      total_cents: 200,
    };
    expect(deriveOrderMoney(fullDiscountHeader, [zeroEffReduced, zeroEffStandard], () => {})).toMatchObject({
      reconciled: true,
      issueCodes: [],
    });

    // Odd shipping (201) across equal weights ties to ascending vatRateBps: 101 @ 8% (net 94) + 100 @ 23% (net 81) = 175 net, 26 tax.
    const oddTieHeader: OrderMoneyHeaderRow = {
      ...fullDiscountHeader,
      id: "order-mixed-odd-ship-tie",
      shipping_cents: 201,
      tax_cents: 26,
      total_cents: 201,
    };
    expect(deriveOrderMoney(oddTieHeader, [zeroEffReduced, zeroEffStandard], () => {})).toMatchObject({
      reconciled: true,
      issueCodes: [],
    });
    expect(deriveOrderMoney(oddTieHeader, [zeroEffStandard, zeroEffReduced], () => {})).toMatchObject({
      reconciled: true,
      issueCodes: [],
    });

    const zeroCatalogHeader: OrderMoneyHeaderRow = {
      id: "order-mixed-zero-catalog",
      currency: "XXX",
      subtotal_cents: 0,
      discount_cents: 0,
      shipping_cents: 200,
      shipping_discount_cents: 0,
      tax_cents: 26,
      total_cents: 200,
    };
    const zeroCatalogResult = deriveOrderMoney(
      zeroCatalogHeader,
      [
        { ...zeroEffReduced, unit_price_cents: 0, total_cents: 0, discount_allocated_cents: 0 },
        { ...zeroEffStandard, unit_price_cents: 0, total_cents: 0, discount_allocated_cents: 0 },
      ],
      () => {},
    );
    expect(zeroCatalogResult.reconciled).toBe(false);
    expect(zeroCatalogResult.issueCodes).toEqual(["mixed_vat_rates"]);

    const malformedResult = deriveOrderMoney(
      { ...fullDiscountHeader, shipping_discount_cents: 300 },
      [zeroEffReduced, { ...zeroEffStandard, vat_rate_bps: 10_001 }],
      () => {},
    );
    expect(malformedResult.reconciled).toBe(false);
    expect(malformedResult.issueCodes).toContain("mixed_vat_rates");
    expect(malformedResult.issueCodes).toContain("item_vat_rate_out_of_range");
  });
});
