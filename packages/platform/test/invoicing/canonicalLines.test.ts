import { expect, it } from "vitest";
import { mapCanonicalIssueLines, mapInvoiceClaimToProviderSnapshot, projectPostgresTaxInclusiveInvoicePositions } from "../../src/invoicing/index.js";

const item = { positionKind: "item", name: "Saved item", quantity: 1, unitGrossMinor: 1080, unitNetMinor: 1000, totalGrossMinor: 1080, totalNetMinor: 1000, vatRate: "8", vatRateBps: 800, catalogTotalGrossMinor: 1180, discountAllocatedMinor: 100 };
const delivery = { positionKind: "delivery", name: "Host delivery", quantity: 1, unitGrossMinor: 108, unitNetMinor: 100, totalGrossMinor: 108, totalNetMinor: 100, vatRate: "8", vatRateBps: 800, shippingGrossMinor: 208, shippingDiscountMinor: 100 };
const options = { defaultLineLabel: "Host item", defaultBuyerLabel: "Host buyer", deliveryLabel: "Host delivery", defaultTaxRate: "8" };
const input = { orderRef: "ORDER", issueDate: "2026-10-22", sellDate: "2026-10-21", currency: "XTS", seller: { name: "Host seller" }, buyerSnapshot: { name: " Saved buyer ", email: "buyer@example.test", taxId: null }, documentKind: "host-consumer", governmentClearanceRequired: false, payment: { provider: "money-a", providerPaymentId: "saved-payment", paymentCompletedAt: "2026-10-21" }, linesSnapshot: [item, delivery], totalGrossMinor: 1188, totalNetMinor: 1100, orderMoney: null };

it("keeps canonical ordered positions and the entire projected snapshot with injected host captions", () => {
  const lines = [
    { name: "Saved item", quantity: 1, unitGrossMinor: 1080, unitNetMinor: 1000, totalGrossMinor: 1080, totalNetMinor: 1000, vatRate: "8" },
    { name: "Host delivery", quantity: 1, unitGrossMinor: 108, unitNetMinor: 100, totalGrossMinor: 108, totalNetMinor: 100, vatRate: "8" },
  ];
  expect(mapCanonicalIssueLines([item, delivery], 1188, 1100, options.defaultLineLabel)).toEqual(lines);
  const snapshot = mapInvoiceClaimToProviderSnapshot(input, options);
  const expected = {
    orderRef: "ORDER", issueDate: "2026-10-22", sellDate: "2026-10-21", currency: "XTS", seller: input.seller,
    buyer: { name: "Saved buyer", email: "buyer@example.test", taxId: null, companyName: null, address: { line1: null, postalCode: null, city: null, country: null } },
    documentKind: "host-consumer", governmentClearanceRequired: false, payment: input.payment, lines, chargedTotalGrossMinor: 1188,
  };
  expect(snapshot).toEqual(expected);
  expect(JSON.stringify(snapshot)).toBe(JSON.stringify(expected));
  const legacy = mapInvoiceClaimToProviderSnapshot({ ...input, buyerSnapshot: {}, linesSnapshot: [{ quantity: 1, totalGrossMinor: 1080 }], orderMoney: { subtotalCents: 1080, discountCents: 0, totalCents: 1188 } }, options);
  expect(legacy.buyer.name).toBe("Host buyer");
  expect(legacy.lines).toEqual([{ ...lines[0], name: "Host item" }, lines[1]]);
});

it("refuses unproved canonical amounts, mixed legacy kinds, bad delivery and header drift", () => {
  for (const lines of [
    [{ ...item, totalNetMinor: 999 }, delivery],
    [{ ...item, vatRate: "7" }, delivery],
    [{ ...item, discountAllocatedMinor: 99 }, delivery],
    [item, { ...delivery, shippingDiscountMinor: 99 }],
    [item, { ...delivery, positionKind: undefined }],
  ]) expect(() => mapInvoiceClaimToProviderSnapshot({ ...input, linesSnapshot: lines }, options)).toThrow(/accounting_invoice_canonical_/);
  expect(() => mapCanonicalIssueLines([item, delivery], 1188, 1099, "Host item")).toThrow(/header_mismatch/);
});

it("accepts mixed-VAT canonical items with split per-rate delivery positions and refuses invalid multi-delivery rows", () => {
  const itemReduced = {
    positionKind: "item",
    name: "Saved reduced item",
    quantity: 1,
    unitGrossMinor: 972,
    unitNetMinor: 900,
    totalGrossMinor: 972,
    totalNetMinor: 900,
    vatRate: "8",
    vatRateBps: 800,
    catalogTotalGrossMinor: 1080,
    discountAllocatedMinor: 108,
  };
  const itemStandard = {
    positionKind: "item",
    name: "Saved standard item",
    quantity: 1,
    unitGrossMinor: 1107,
    unitNetMinor: 900,
    totalGrossMinor: 1107,
    totalNetMinor: 900,
    vatRate: "23",
    vatRateBps: 2300,
    catalogTotalGrossMinor: 1230,
    discountAllocatedMinor: 123,
  };
  const deliveryReduced = {
    positionKind: "delivery",
    name: "Host delivery (8%)",
    quantity: 1,
    unitGrossMinor: 94,
    unitNetMinor: 87,
    totalGrossMinor: 94,
    totalNetMinor: 87,
    vatRate: "8",
    vatRateBps: 800,
    shippingGrossMinor: 118,
    shippingDiscountMinor: 24,
  };
  const deliveryStandard = {
    positionKind: "delivery",
    name: "Host delivery (23%)",
    quantity: 1,
    unitGrossMinor: 106,
    unitNetMinor: 86,
    totalGrossMinor: 106,
    totalNetMinor: 86,
    vatRate: "23",
    vatRateBps: 2300,
    shippingGrossMinor: 132,
    shippingDiscountMinor: 26,
  };

  // Zero-delivery mixed-VAT items
  expect(mapCanonicalIssueLines([itemReduced, itemStandard], 2079, 1800, options.defaultLineLabel)).toHaveLength(2);
  // Single-delivery mixed-VAT items (e.g., fixed shipping VAT rate)
  expect(mapCanonicalIssueLines([itemReduced, itemStandard, deliveryStandard], 2185, 1886, options.defaultLineLabel)).toHaveLength(3);
  // Multi-rate split delivery positions
  const mapped = mapCanonicalIssueLines(
    [itemReduced, itemStandard, deliveryReduced, deliveryStandard],
    2279,
    1973,
    options.defaultLineLabel,
  );
  expect(mapped).toEqual([
    { name: "Saved reduced item", quantity: 1, unitGrossMinor: 972, unitNetMinor: 900, totalGrossMinor: 972, totalNetMinor: 900, vatRate: "8" },
    { name: "Saved standard item", quantity: 1, unitGrossMinor: 1107, unitNetMinor: 900, totalGrossMinor: 1107, totalNetMinor: 900, vatRate: "23" },
    { name: "Host delivery (8%)", quantity: 1, unitGrossMinor: 94, unitNetMinor: 87, totalGrossMinor: 94, totalNetMinor: 87, vatRate: "8" },
    { name: "Host delivery (23%)", quantity: 1, unitGrossMinor: 106, unitNetMinor: 86, totalGrossMinor: 106, totalNetMinor: 86, vatRate: "23" },
  ]);
  const snapshot = mapInvoiceClaimToProviderSnapshot(
    {
      ...input,
      linesSnapshot: [itemReduced, itemStandard, deliveryReduced, deliveryStandard],
      totalGrossMinor: 2279,
      totalNetMinor: 1973,
    },
    options,
  );
  expect(snapshot.lines).toEqual(mapped);

  // Duplicate delivery VAT rate fails closed
  expect(() =>
    mapCanonicalIssueLines(
      [itemReduced, itemStandard, deliveryReduced, { ...deliveryReduced, name: "Duplicate 8%" }],
      2267,
      1974,
      options.defaultLineLabel,
    ),
  ).toThrow("accounting_invoice_canonical_position_cardinality_invalid");

  // Unknown positionKind fails closed
  expect(() =>
    mapCanonicalIssueLines(
      [itemReduced, { ...deliveryReduced, positionKind: "fee" }],
      1066,
      987,
      options.defaultLineLabel,
    ),
  ).toThrow("accounting_invoice_canonical_position_cardinality_invalid");

  // Zero-gross or quantity !== 1 or mismatched unit/shipping on split delivery fails closed
  for (const badDelivery of [
    { ...deliveryStandard, totalGrossMinor: 0, totalNetMinor: 0, unitGrossMinor: 0, unitNetMinor: 0, shippingGrossMinor: 0, shippingDiscountMinor: 0 },
    { ...deliveryStandard, quantity: 2 },
    { ...deliveryStandard, unitGrossMinor: 105 },
    { ...deliveryStandard, shippingDiscountMinor: 25 },
  ]) {
    expect(() =>
      mapCanonicalIssueLines([itemReduced, itemStandard, deliveryReduced, badDelivery], 2279, 1973, options.defaultLineLabel),
    ).toThrow("accounting_invoice_canonical_delivery_mismatch");
  }
});

it("reconciles projectPostgresTaxInclusiveInvoicePositions with mapCanonicalIssueLines at zero minor-unit drift", () => {
  const mixed = projectPostgresTaxInclusiveInvoicePositions({
    lines: [
      { description: "Kibble 8%", quantity: 3, catalogUnitGrossMinor: 101, catalogTotalGrossMinor: 303, vatRateBps: 800 },
      { description: "Accessory 23%", quantity: 1, catalogUnitGrossMinor: 1230, catalogTotalGrossMinor: 1230, vatRateBps: 2300 },
    ],
    orderDiscountMinor: 150,
    shippingGrossMinor: 250,
    shippingDiscountMinor: 50,
    totalGrossMinor: 1583,
    deliveryDescription: "Courier",
  });
  expect(mapCanonicalIssueLines([...mixed.positions], mixed.totalGrossMinor, mixed.totalNetMinor, "Fallback")).toHaveLength(
    mixed.positions.length,
  );
  expect(mixed.positions.filter(p => p.positionKind === "delivery").map(p => p.taxRateBps)).toEqual([800, 2300]);

  const equalTie = projectPostgresTaxInclusiveInvoicePositions({
    lines: [
      { description: "First 8%", quantity: 1, catalogUnitGrossMinor: 1000, catalogTotalGrossMinor: 1000, vatRateBps: 800 },
      { description: "Second 23%", quantity: 1, catalogUnitGrossMinor: 1000, catalogTotalGrossMinor: 1000, vatRateBps: 2300 },
    ],
    orderDiscountMinor: 1,
    shippingGrossMinor: 201,
    shippingDiscountMinor: 1,
    totalGrossMinor: 2199,
  });
  expect(equalTie.positions[0]!.discountAllocatedMinor).toBe(1);
  expect(equalTie.positions[1]!.discountAllocatedMinor).toBe(0);
  expect(mapCanonicalIssueLines([...equalTie.positions], equalTie.totalGrossMinor, equalTie.totalNetMinor, "Fallback")).toHaveLength(4);

  const zeroEffectiveLines = projectPostgresTaxInclusiveInvoicePositions({
    lines: [
      { description: "Reduced", quantity: 1, catalogUnitGrossMinor: 108, catalogTotalGrossMinor: 108, vatRateBps: 800 },
      { description: "Standard", quantity: 1, catalogUnitGrossMinor: 123, catalogTotalGrossMinor: 123, vatRateBps: 2300 },
    ],
    orderDiscountMinor: 231,
    shippingGrossMinor: 200,
    shippingDiscountMinor: 0,
    totalGrossMinor: 200,
  });
  expect(mapCanonicalIssueLines(
    [...zeroEffectiveLines.positions],
    zeroEffectiveLines.totalGrossMinor,
    zeroEffectiveLines.totalNetMinor,
    "Fallback",
  )).toHaveLength(4);

  const singleRate = projectPostgresTaxInclusiveInvoicePositions({
    lines: [
      { description: "Only 8%", quantity: 2, catalogUnitGrossMinor: 540, catalogTotalGrossMinor: 1080, vatRateBps: 800 },
    ],
    orderDiscountMinor: 100,
    shippingGrossMinor: 208,
    shippingDiscountMinor: 100,
    totalGrossMinor: 1088,
  });
  expect(singleRate.positions).toHaveLength(2);
  expect(singleRate.positions[1]).toMatchObject({
    positionKind: "delivery", taxRateBps: 800, totalGrossMinor: 108, shippingGrossMinor: 208, shippingDiscountMinor: 100,
  });
  expect(mapCanonicalIssueLines([...singleRate.positions], singleRate.totalGrossMinor, singleRate.totalNetMinor, "Fallback")).toHaveLength(2);
});
