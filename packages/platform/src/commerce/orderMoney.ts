import type { OrderMoneyIssueCode, OrderMoneyHeaderRow, OrderMoneyItemRow, CanonicalOrderMoneyLine, CanonicalOrderMoney, OrderMoneyDiagnostic } from "./contracts/orderMoney.js";
export type { OrderMoneyIssueCode, OrderMoneyHeaderRow, OrderMoneyItemRow, CanonicalOrderMoneyLine, CanonicalOrderMoney, OrderMoneyDiagnostic } from "./contracts/orderMoney.js";

export const ORDER_HEADER_MONEY_COLUMNS = [
  "currency",
  "subtotal_cents",
  "discount_cents",
  "shipping_cents",
  "shipping_discount_cents",
  "tax_cents",
  "total_cents",
].join(", ");

export const ORDER_ITEM_MONEY_COLUMNS = [
  "unit_price_cents",
  "total_cents",
  "discount_allocated_cents",
  "effective_total_cents",
  "effective_net_cents",
  "vat_rate_bps",
].join(", ");

export function deriveOrderMoney(
  order: OrderMoneyHeaderRow,
  items?: readonly OrderMoneyItemRow[],
  onDiagnostic: (diagnostic: OrderMoneyDiagnostic) => void = emitOrderMoneyDiagnostic,
): CanonicalOrderMoney {
  const issueCodes = new Set<OrderMoneyIssueCode>();
  const shippingEffective = order.shipping_cents - order.shipping_discount_cents;

  if (
    order.shipping_discount_cents < 0
    || order.shipping_discount_cents > order.shipping_cents
  ) {
    issueCodes.add("shipping_discount_out_of_range");
  }
  if (order.discount_cents < 0 || order.discount_cents > order.subtotal_cents) {
    issueCodes.add("product_discount_out_of_range");
  }
  const taxExclusive = order.tax_included === false;
  const preTaxTotal = order.subtotal_cents - order.discount_cents + shippingEffective;
  if (
    taxExclusive
      ? !isNonNegativeSafeInteger(order.tax_cents) || preTaxTotal + order.tax_cents !== order.total_cents
      : preTaxTotal !== order.total_cents
  ) {
    issueCodes.add("header_equation_mismatch");
  }

  const lines = items?.map((item) => mapLine(item, issueCodes, taxExclusive)) ?? [];
  if (items) validateLines(order, lines, issueCodes, taxExclusive);

  const result: CanonicalOrderMoney = {
    orderId: order.id ?? null,
    currency: order.currency,
    subtotal: order.subtotal_cents,
    productDiscount: order.discount_cents,
    shippingGross: order.shipping_cents,
    shippingDiscount: order.shipping_discount_cents,
    shippingEffective,
    tax: order.tax_cents,
    total: order.total_cents,
    lines,
    validationScope: items ? "full" : "header",
    reconciled: issueCodes.size === 0,
    issueCodes: [...issueCodes],
  };

  if (!result.reconciled) {
    try {
      onDiagnostic({
        event: "commerce_order_money_unreconciled",
        orderId: result.orderId,
        validationScope: result.validationScope,
        issueCodes: result.issueCodes,
      });
    } catch {
      // Diagnostics must never turn the rollback-only read fallback into a
      // customer-facing outage.
    }
  }
  return result;
}

export function emitOrderMoneyDiagnostic(diagnostic: OrderMoneyDiagnostic): void {
  console.warn(diagnostic.event, JSON.stringify({
    orderId: diagnostic.orderId,
    validationScope: diagnostic.validationScope,
    issueCodes: diagnostic.issueCodes,
  }));
}

function mapLine(
  item: OrderMoneyItemRow,
  issueCodes: Set<OrderMoneyIssueCode>,
  taxExclusive: boolean,
): CanonicalOrderMoneyLine {
  const trioComplete = item.discount_allocated_cents != null
    && item.effective_total_cents != null
    && item.effective_net_cents != null;
  if (!trioComplete) issueCodes.add("missing_item_canonical_money");

  const discountAllocated = trioComplete ? item.discount_allocated_cents as number : 0;
  const effectiveGross = trioComplete ? item.effective_total_cents as number : item.total_cents;
  const effectiveNet = trioComplete
    ? item.effective_net_cents as number
    : taxExclusive
      ? item.total_cents
      : netFromGross(item.total_cents, item.vat_rate_bps);

  if (!isPositiveSafeInteger(item.quantity)) {
    issueCodes.add("item_quantity_out_of_range");
  }
  if (
    !isNonNegativeSafeInteger(item.unit_price_cents)
    || !isNonNegativeSafeInteger(item.total_cents)
  ) {
    issueCodes.add("item_catalog_money_out_of_range");
  }
  if (
    !isNonNegativeSafeInteger(item.vat_rate_bps)
    || item.vat_rate_bps > 10_000
  ) {
    issueCodes.add("item_vat_rate_out_of_range");
  }
  if (trioComplete) {
    if (
      !isNonNegativeSafeInteger(discountAllocated)
      || discountAllocated > item.total_cents
    ) {
      issueCodes.add("item_discount_out_of_range");
    }
    if (
      !isNonNegativeSafeInteger(effectiveGross)
      || !isNonNegativeSafeInteger(effectiveNet)
      || effectiveGross > item.total_cents
      || effectiveNet > effectiveGross
    ) {
      issueCodes.add("item_effective_money_out_of_range");
    }
  }

  if (effectiveGross + discountAllocated !== item.total_cents) {
    issueCodes.add("item_gross_equation_mismatch");
  }
  if (item.unit_price_cents * item.quantity !== item.total_cents) {
    issueCodes.add("item_catalog_equation_mismatch");
  }
  const expectedNet = taxExclusive
    ? effectiveGross
    : netFromGross(effectiveGross, item.vat_rate_bps);
  if (effectiveNet !== expectedNet) {
    issueCodes.add("item_net_vat_mismatch");
  }
  return {
    id: item.id ?? null,
    quantity: item.quantity,
    catalogUnit: item.unit_price_cents,
    catalogTotal: item.total_cents,
    discountAllocated,
    effectiveGross,
    effectiveNet,
    vatRateBps: item.vat_rate_bps,
  };
}

function validateLines(
  order: OrderMoneyHeaderRow,
  lines: readonly CanonicalOrderMoneyLine[],
  issueCodes: Set<OrderMoneyIssueCode>,
  taxExclusive: boolean,
): void {
  const catalogTotal = sum(lines, (line) => line.catalogTotal);
  const allocatedDiscount = sum(lines, (line) => line.discountAllocated);
  const effectiveTotal = sum(lines, (line) => line.effectiveGross);

  if (catalogTotal !== order.subtotal_cents) issueCodes.add("catalog_subtotal_mismatch");
  if (allocatedDiscount !== order.discount_cents) issueCodes.add("allocated_discount_mismatch");
  if (effectiveTotal !== order.subtotal_cents - order.discount_cents) {
    issueCodes.add("effective_subtotal_mismatch");
  }
  const shippingEffective = order.shipping_cents - order.shipping_discount_cents;
  if (
    taxExclusive
      ? !isNonNegativeSafeInteger(order.tax_cents) || effectiveTotal + shippingEffective + order.tax_cents !== order.total_cents
      : effectiveTotal + shippingEffective !== order.total_cents
  ) {
    issueCodes.add("total_positions_mismatch");
  }

  if (taxExclusive) {
    if (
      !isNonNegativeSafeInteger(order.tax_cents)
      || order.total_cents - (sum(lines, (line) => line.effectiveNet) + shippingEffective) !== order.tax_cents
    ) {
      issueCodes.add("tax_total_mismatch");
    }
    return;
  }

  const rates = new Set(lines.map((line) => line.vatRateBps));
  if (lines.length > 0 && rates.size === 1) {
    const vatRateBps = lines[0]?.vatRateBps ?? 0;
    const netTotal = sum(lines, (line) => line.effectiveNet)
      + netFromGross(order.shipping_cents - order.shipping_discount_cents, vatRateBps);
    if (order.total_cents - netTotal !== order.tax_cents) {
      issueCodes.add("tax_total_mismatch");
    }
  } else if (lines.length > 0 && rates.size > 1) {
    const shippingEffective = order.shipping_cents - order.shipping_discount_cents;
    const canReconcileMixed =
      isNonNegativeSafeInteger(shippingEffective) &&
      isNonNegativeSafeInteger(order.total_cents) &&
      isNonNegativeSafeInteger(order.tax_cents) &&
      lines.every(
        (line) =>
          isNonNegativeSafeInteger(line.vatRateBps) &&
          line.vatRateBps <= 10_000 &&
          isNonNegativeSafeInteger(line.effectiveGross) &&
          isNonNegativeSafeInteger(line.catalogTotal) &&
          isNonNegativeSafeInteger(line.effectiveNet),
      );
    if (!canReconcileMixed) {
      issueCodes.add("mixed_vat_rates");
    } else if (shippingEffective === 0) {
      const netTotal = sum(lines, (line) => line.effectiveNet);
      if (order.total_cents - netTotal !== order.tax_cents) {
        issueCodes.add("tax_total_mismatch");
      }
    } else {
      const shippingNet = splitMixedVatShippingNet(lines, shippingEffective);
      if (shippingNet === null) {
        issueCodes.add("mixed_vat_rates");
      } else {
        const netTotal = sum(lines, (line) => line.effectiveNet) + shippingNet;
        if (order.total_cents - netTotal !== order.tax_cents) {
          issueCodes.add("tax_total_mismatch");
        }
      }
    }
  } else if (lines.length === 0 && order.total_cents !== order.tax_cents) {
    issueCodes.add("tax_total_mismatch");
  }
}

function splitMixedVatShippingNet(
  lines: readonly CanonicalOrderMoneyLine[],
  shippingEffective: number,
): number | null {
  const orderedRates = [...new Set(lines.map((line) => line.vatRateBps))].sort((a, b) => a - b);
  const primaryWeights = orderedRates.map((rate) =>
    lines.reduce((acc, line) => (line.vatRateBps === rate ? acc + BigInt(line.effectiveGross) : acc), 0n),
  );
  const primarySum = primaryWeights.reduce((acc, weight) => acc + weight, 0n);
  const weights = primarySum > 0n
    ? primaryWeights
    : orderedRates.map((rate) =>
        lines.reduce((acc, line) => (line.vatRateBps === rate ? acc + BigInt(line.catalogTotal) : acc), 0n),
      );
  const weightSum = weights.reduce((acc, weight) => acc + weight, 0n);
  if (weightSum === 0n) return null;

  const activeGroups: { rateBps: number; weight: bigint }[] = [];
  for (let index = 0; index < orderedRates.length; index += 1) {
    if (weights[index]! > 0n) {
      activeGroups.push({ rateBps: orderedRates[index]!, weight: weights[index]! });
    }
  }
  const shippingExact = BigInt(shippingEffective);
  const scaled = activeGroups.map((group) => {
    const product = group.weight * shippingExact;
    return { base: product / weightSum, remainder: product % weightSum };
  });
  const shares = scaled.map(({ base }) => Number(base));
  let remainder = shippingEffective - shares.reduce((acc, value) => acc + value, 0);
  const byFraction = scaled
    .map((entry, index) => ({ index, remainder: entry.remainder }))
    .sort((a, b) => (a.remainder === b.remainder ? a.index - b.index : a.remainder > b.remainder ? -1 : 1));
  for (const { index } of byFraction) {
    if (remainder <= 0) break;
    shares[index] += 1;
    remainder -= 1;
  }

  let shippingNet = 0;
  for (let index = 0; index < activeGroups.length; index += 1) {
    const share = shares[index]!;
    if (share > 0) {
      shippingNet += netFromGross(share, activeGroups[index]!.rateBps);
    }
  }
  return shippingNet;
}

function netFromGross(gross: number, vatRateBps: number): number {
  return Math.round(gross * 10_000 / (10_000 + vatRateBps));
}

function isNonNegativeSafeInteger(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

function isPositiveSafeInteger(value: number): boolean {
  return isNonNegativeSafeInteger(value) && value > 0;
}

function sum<T>(items: readonly T[], value: (item: T) => number): number {
  return items.reduce((total, item) => total + value(item), 0);
}
