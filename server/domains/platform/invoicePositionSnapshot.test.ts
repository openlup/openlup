import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { z } from "zod";
import { deriveOrderMoney } from "@openlup/platform/commerce";
import { sumCanonicalInvoicePositions } from "./invoicePositionSnapshot.js";

const moneyGoldenFixture: { rows: { id: string; operation: string; input: unknown; expected: unknown }[] } =
  JSON.parse(readFileSync(new URL("../../../packages/core/test/fixtures/catalogue-money.v1.json", import.meta.url), "utf8"));
const positionMinor = z.string().regex(/^(0|[1-9]\d*)$/).transform(Number);

it.each(moneyGoldenFixture.rows.filter(row => row.operation === "position_net"))("$id (L2 independent fiscal owner)", row => {
  const input = z.object({ grossMinor: positionMinor, vatRateBps: positionMinor, vatRate: z.string() }).parse(row.input);
  const expected = z.object({ netMinor: positionMinor }).parse(row.expected);
  expect(sumCanonicalInvoicePositions([{
    positionKind: "item", orderItemId: row.id, allocationOrdinal: 1, quantity: 1,
    totalGrossMinor: input.grossMinor, unitGrossMinor: input.grossMinor,
    totalNetMinor: expected.netMinor, unitNetMinor: expected.netMinor,
    catalogTotalGrossMinor: input.grossMinor, discountAllocatedMinor: 0,
    vatRate: input.vatRate, vatRateBps: input.vatRateBps,
  }])).toMatchObject({ valid: true, grossCents: input.grossMinor, netCents: expected.netMinor });
});

describe("canonical invoice position snapshot", () => {
  it("validates and sums canonical item allocations and discounted delivery", () => {
    expect(sumCanonicalInvoicePositions(canonicalPositions())).toEqual({
      valid: true,
      grossCents: 3001,
      netCents: 2779,
      itemGrossCents: 2001,
      itemNetCents: 1853,
      itemCatalogGrossCents: 2002,
      itemDiscountAllocatedCents: 1,
      deliveryGrossCents: 1000,
      deliveryNetCents: 926,
      shippingGrossCents: 1500,
      shippingDiscountCents: 500,
      items: [
        {
          orderItemId: "item-1",
          allocationOrdinal: 1,
          quantity: 1,
          unitGrossCents: 1000,
          unitNetCents: 926,
          totalGrossCents: 1000,
          totalNetCents: 926,
          catalogGrossCents: 1001,
          discountAllocatedCents: 1,
          vatRateBps: 800,
        },
        {
          orderItemId: "item-2",
          allocationOrdinal: 2,
          quantity: 1,
          unitGrossCents: 1001,
          unitNetCents: 927,
          totalGrossCents: 1001,
          totalNetCents: 927,
          catalogGrossCents: 1001,
          discountAllocatedCents: 0,
          vatRateBps: 800,
        },
      ],
    });
  });

  it("parses the SQL decimal VAT label exactly in basis points", () => {
    const item = canonicalItem({
      totalGrossMinor: 10_007,
      unitGrossMinor: 10_007,
      totalNetMinor: 10_000,
      unitNetMinor: 10_000,
      vatRate: "0.07",
      vatRateBps: 7,
      catalogTotalGrossMinor: 10_007,
    });

    expect(sumCanonicalInvoicePositions([item])).toMatchObject({
      valid: true,
      grossCents: 10_007,
      netCents: 10_000,
    });
  });

  it("accepts mixed item VAT rates with no effective delivery on either source", () => {
    const rows = [
      canonicalItem({
        orderItemId: "item-1", allocationOrdinal: 1, totalGrossMinor: 1080,
        unitGrossMinor: 1080, totalNetMinor: 1000, unitNetMinor: 1000,
        catalogTotalGrossMinor: 1080,
      }),
      canonicalItem({
        orderItemId: "item-2", allocationOrdinal: 2, totalGrossMinor: 1230,
        unitGrossMinor: 1230, totalNetMinor: 1000, unitNetMinor: 1000,
        vatRate: "23", vatRateBps: 2300, catalogTotalGrossMinor: 1230,
      }),
    ];

    for (const source of ["storefront", "marketplace"]) {
      expect(sumCanonicalInvoicePositions(rows, source)).toMatchObject({ valid: true, grossCents: 2310, netCents: 2000 });
    }
  });

  it("requires the complete, ordered storefront split and puts the discount on its first position", () => {
    const items = [mixedItem(1, 3000, 2778, 800), mixedItem(2, 3000, 2439, 2300)];
    const low = mixedDelivery(745, 690, 800, 10);
    const high = mixedDelivery(745, 606, 2300);
    expect(sumCanonicalInvoicePositions([...items, low, high], "storefront")).toMatchObject({
      valid: true, deliveryGrossCents: 1490, deliveryNetCents: 1296,
      shippingGrossCents: 1500, shippingDiscountCents: 10,
    });
    for (const deliveries of [
      [mixedDelivery(744, 689, 800, 10), mixedDelivery(746, 607, 2300)],
      [high, low],
      [mixedDelivery(745, 690, 800), mixedDelivery(745, 606, 2300, 10)],
    ]) {
      expect(sumCanonicalInvoicePositions([...items, ...deliveries], "storefront")).toMatchObject({ valid: false });
    }
    expect(sumCanonicalInvoicePositions([...items, mixedDelivery(1, 1, 800, 10)], "storefront")).toMatchObject({ valid: true });
    expect(sumCanonicalInvoicePositions([...items, mixedDelivery(1, 1, 2300, 10)], "storefront")).toMatchObject({ valid: false });
    expect(sumCanonicalInvoicePositions([...items, mixedDelivery(1490, 1380, 800, 10)], "marketplace")).toMatchObject({ valid: false });
  });

  it("attaches the shipping discount to the first nonzero share", () => {
    const items = [mixedItem(1, 1, 1, 800), mixedItem(2, 3000, 2439, 2300)];
    expect(sumCanonicalInvoicePositions([...items, mixedDelivery(1, 1, 2300, 10)], "storefront"))
      .toMatchObject({ valid: true, deliveryGrossCents: 1, shippingDiscountCents: 10 });
  });

  it("validates promoted mixed-VAT items with equal-price tie-break and post-discount delivery split", () => {
    // 3000 @ 8% + 3000 @ 23%, order discount = 1 -> eff [2999@8% (net 2777), 3000@23% (net 2439)].
    // Shipping 1490 split on [2999, 3000] -> [745@8% (net 690), 745@23% (net 606)].
    const items = [
      canonicalItem({
        orderItemId: "item-1", allocationOrdinal: 1, catalogTotalGrossMinor: 3000,
        discountAllocatedMinor: 1, unitGrossMinor: 2999, totalGrossMinor: 2999,
        unitNetMinor: 2777, totalNetMinor: 2777, vatRateBps: 800, vatRate: "8",
      }),
      canonicalItem({
        orderItemId: "item-2", allocationOrdinal: 2, catalogTotalGrossMinor: 3000,
        discountAllocatedMinor: 0, unitGrossMinor: 3000, totalGrossMinor: 3000,
        unitNetMinor: 2439, totalNetMinor: 2439, vatRateBps: 2300, vatRate: "23",
      }),
    ];
    expect(sumCanonicalInvoicePositions([...items, mixedDelivery(745, 690, 800), mixedDelivery(745, 606, 2300)], "storefront"))
      .toMatchObject({ valid: true, grossCents: 7489, netCents: 6512, itemDiscountAllocatedCents: 1 });
  });

  it.each([
    ["missing VAT bps", (rows: CanonicalRow[]) => { delete rows[0].vatRateBps; }],
    ["negative VAT", (rows: CanonicalRow[]) => { rows[0].vatRate = "-1"; rows[0].vatRateBps = -100; }],
    ["VAT above 100%", (rows: CanonicalRow[]) => { rows[0].vatRate = "200"; rows[0].vatRateBps = 20_000; }],
    ["VAT representations disagree", (rows: CanonicalRow[]) => { rows[0].vatRateBps = 500; }],
    ["wrong effective net", (rows: CanonicalRow[]) => { rows[0].totalNetMinor = 925; rows[0].unitNetMinor = 925; }],
    ["missing unit gross", (rows: CanonicalRow[]) => { delete rows[0].unitGrossMinor; }],
    ["wrong rounded unit gross", (rows: CanonicalRow[]) => { rows[0].unitGrossMinor = 999; }],
    ["missing allocation ordinal", (rows: CanonicalRow[]) => { delete rows[0].allocationOrdinal; }],
    ["duplicate allocation ordinal", (rows: CanonicalRow[]) => { rows[1].allocationOrdinal = 1; }],
    ["descending allocation ordinal", (rows: CanonicalRow[]) => {
      rows[0].allocationOrdinal = 3; rows[1].allocationOrdinal = 2;
    }],
    ["missing item id", (rows: CanonicalRow[]) => { delete rows[0].orderItemId; }],
    ["duplicate item id", (rows: CanonicalRow[]) => { rows[1].orderItemId = rows[0].orderItemId; }],
    ["catalog allocation equation", (rows: CanonicalRow[]) => { rows[0].catalogTotalGrossMinor = 1002; }],
    ["allocator tie break", (rows: CanonicalRow[]) => {
      rows[0].totalGrossMinor = 1001; rows[0].unitGrossMinor = 1001;
      rows[0].totalNetMinor = 927; rows[0].unitNetMinor = 927; rows[0].discountAllocatedMinor = 0;
      rows[1].totalGrossMinor = 1000; rows[1].unitGrossMinor = 1000;
      rows[1].totalNetMinor = 926; rows[1].unitNetMinor = 926; rows[1].discountAllocatedMinor = 1;
    }],
    ["delivery quantity", (rows: CanonicalRow[]) => { rows[2].quantity = 2; }],
    ["delivery unit gross", (rows: CanonicalRow[]) => { rows[2].unitGrossMinor = 999; }],
    ["delivery shipping residual", (rows: CanonicalRow[]) => { rows[2].shippingDiscountMinor = 499; }],
    ["delivery VAT differs from goods", (rows: CanonicalRow[]) => {
      rows[2].vatRate = "23"; rows[2].vatRateBps = 2300;
      rows[2].totalNetMinor = 813; rows[2].unitNetMinor = 813;
    }],
    ["delivery before an item", (rows: CanonicalRow[]) => { rows.splice(0, 3, rows[0], rows[2], rows[1]); }],
    ["delivery carries ordinal", (rows: CanonicalRow[]) => { rows[2].allocationOrdinal = null; }],
    ["legacy row without position kind", (rows: CanonicalRow[]) => { delete rows[0].positionKind; }],
  ])("rejects %s", (_label, mutate) => {
    const rows = canonicalPositions();
    mutate(rows);
    expect(sumCanonicalInvoicePositions(rows)).toEqual({ valid: false, grossCents: null, netCents: null });
  });

  it("rejects a delivery-only snapshot without a canonical order item", () => {
    expect(sumCanonicalInvoicePositions([canonicalDelivery()]))
      .toEqual({ valid: false, grossCents: null, netCents: null });
  });

  it("accepts positive ordered allocation ordinals with legacy gaps", () => {
    const rows = canonicalPositions();
    rows[0].allocationOrdinal = 2;
    rows[1].allocationOrdinal = 4;

    expect(sumCanonicalInvoicePositions(rows)).toMatchObject({ valid: true, grossCents: 3001 });
  });

  it("computes VAT net and unit rounding exactly at the safe-integer boundary", () => {
    const gross = Number.MAX_SAFE_INTEGER;
    const denominator = 10_800n;
    const net = Number((BigInt(gross) * 10_000n + denominator / 2n) / denominator);

    expect(sumCanonicalInvoicePositions([canonicalItem({
      orderItemId: "item-max-safe",
      totalGrossMinor: gross,
      unitGrossMinor: gross,
      totalNetMinor: net,
      unitNetMinor: net,
      catalogTotalGrossMinor: gross,
    })])).toMatchObject({ valid: true, grossCents: gross, netCents: net });
  });
});

// Mirrors the pgTAP vectors for commerce_split_vat_delivery. The expected
// delivery net is pinned independently of the TypeScript implementation.
it.each<[number[], number[], number, number | null, number[]?]>([
  [[3000, 0], [3000, 0], 0, 0],
  [[3000, 0], [3000, 0], 1, 1],
  [[3000, 0], [3000, 0], 1490, 1380],
  [[3000, 1], [3000, 1], 0, 0],
  [[3000, 1], [3000, 1], 1, 1],
  [[3000, 1], [3000, 1], 1490, 1380],
  [[3000, 2999], [3000, 2999], 0, 0],
  [[3000, 2999], [3000, 2999], 1, 1],
  [[3000, 2999], [3000, 2999], 1490, 1296],
  [[3000, 3000], [3000, 3000], 1, 1],
  [[0, 0], [3000, 2999], 1490, 1296],
  [[0, 0], [0, 0], 1490, null],
  [[0, 0], [0, 0], 1490, 1211, [2300, 2300]],
])("reconciles platform shipping with effective %j, catalog %j and charged %i", (effective, catalog, charged, deliveryNet, rates = [800, 2300]) => {
  const items = rates.map((rate, index) => ({
    quantity: 1,
    unit_price_cents: catalog[index],
    total_cents: catalog[index],
    discount_allocated_cents: catalog[index] - effective[index],
    effective_total_cents: effective[index],
    effective_net_cents: Math.round(effective[index] * 10_000 / (10_000 + rate)),
    vat_rate_bps: rate,
  }));
  const total = effective[0] + effective[1] + charged;
  const tax = total - items[0].effective_net_cents - items[1].effective_net_cents - (deliveryNet ?? 0);
  const order = {
    currency: "XTS",
    subtotal_cents: catalog[0] + catalog[1],
    discount_cents: catalog[0] + catalog[1] - effective[0] - effective[1],
    shipping_cents: charged,
    shipping_discount_cents: 0,
    tax_cents: tax,
    total_cents: total,
  };
  expect(deriveOrderMoney(order, items, () => {}).issueCodes).toEqual(deliveryNet === null ? ["mixed_vat_rates"] : []);
  if (deliveryNet !== null) {
    expect(deriveOrderMoney({ ...order, tax_cents: tax + 1 }, items, () => {}).issueCodes).toEqual(["tax_total_mismatch"]);
  }
});

type CanonicalRow = Record<string, unknown>;

function mixedItem(ordinal: number, gross: number, net: number, rate: number): CanonicalRow {
  return canonicalItem({
    orderItemId: `item-${ordinal}`, allocationOrdinal: ordinal, catalogTotalGrossMinor: gross,
    unitGrossMinor: gross, totalGrossMinor: gross, unitNetMinor: net, totalNetMinor: net,
    vatRateBps: rate, vatRate: String(rate / 100),
  });
}

function mixedDelivery(gross: number, net: number, rate: number, discount = 0): CanonicalRow {
  return {
    ...canonicalDelivery(),
    unitGrossMinor: gross, totalGrossMinor: gross, unitNetMinor: net, totalNetMinor: net,
    vatRateBps: rate, vatRate: String(rate / 100),
    shippingGrossMinor: gross + discount, shippingDiscountMinor: discount,
  };
}

function canonicalPositions(): CanonicalRow[] {
  return [
    canonicalItem({
      orderItemId: "item-1",
      allocationOrdinal: 1,
      totalGrossMinor: 1000,
      unitGrossMinor: 1000,
      totalNetMinor: 926,
      unitNetMinor: 926,
      discountAllocatedMinor: 1,
    }),
    canonicalItem({ orderItemId: "item-2", allocationOrdinal: 2 }),
    canonicalDelivery(),
  ];
}

function canonicalItem(overrides: CanonicalRow = {}): CanonicalRow {
  return {
    positionKind: "item",
    orderItemId: "item-1",
    allocationOrdinal: 1,
    name: "Karma",
    quantity: 1,
    unitGrossMinor: 1001,
    totalGrossMinor: 1001,
    unitNetMinor: 927,
    totalNetMinor: 927,
    vatRate: "8",
    vatRateBps: 800,
    discountAllocatedMinor: 0,
    catalogTotalGrossMinor: 1001,
    ...overrides,
  };
}

function canonicalDelivery(): CanonicalRow {
  return {
    positionKind: "delivery",
    orderItemId: null,
    name: "Dostawa",
    quantity: 1,
    unitGrossMinor: 1000,
    totalGrossMinor: 1000,
    unitNetMinor: 926,
    totalNetMinor: 926,
    vatRate: "8",
    vatRateBps: 800,
    shippingGrossMinor: 1500,
    shippingDiscountMinor: 500,
  };
}
