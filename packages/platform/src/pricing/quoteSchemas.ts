import { MAX_CADENCE_DAYS } from "@openlup/core/subscription";
import { z } from "zod";
import type { CommerceQuote } from "./contracts/quote.js";
import { COMMERCE_CONTRACT_VERSION } from "./contracts/quote.js";
import { createCommerceQuotePrimitives } from "./quotePrimitives.js";
import { catalogFactsProvenanceSchema, rejectCatalogFactsFromPublicQuote } from "./catalogFactsSchemas.js";
import { quoteDiscountSchema } from "./quotePromotionEvidence.js";
import { quoteCodeRejectionDetailSchema } from "./quoteCodeRejectionDetails.js";

/** Split gross tax-included money into net/VAT using an explicit tax rate. */
export function splitIncludedVat(grossMinor: number, vatRateBps: number): { netMinor: number; vatMinor: number } {
  const netMinor = Math.round((grossMinor * 10_000) / (10_000 + vatRateBps));
  const vatMinor = grossMinor - netMinor;
  return { netMinor, vatMinor };
}

function apportionMinorByBigIntWeights(weights: readonly bigint[], totalMinor: number): number[] {
  const sumExact = weights.reduce((acc, weight) => acc + weight, 0n);
  const totalExact = BigInt(totalMinor);
  const scaled = weights.map((weight) => {
    const product = weight * totalExact;
    return { base: product / sumExact, remainder: product % sumExact };
  });
  const allocated = scaled.map(({ base }) => Number(base));
  let remainder = totalMinor - allocated.reduce((acc, value) => acc + value, 0);
  const byFraction = scaled
    .map((entry, index) => ({ index, remainder: entry.remainder }))
    .sort((a, b) => (a.remainder === b.remainder ? a.index - b.index : a.remainder > b.remainder ? -1 : 1));
  for (const { index } of byFraction) {
    if (remainder <= 0) break;
    allocated[index] += 1;
    remainder -= 1;
  }
  return allocated;
}

/** @internal Compute deterministic net/VAT totals for a tax-inclusive mixed-VAT quote. */
export function calculateMixedVatQuoteTotals(input: {
  lines: readonly { lineSubtotalGrossMinor: number; vatRateBps: number }[];
  orderDiscountMinor: number;
  shippingGrossMinor: number;
  shippingDiscountMinor: number;
}): { netMinor: number; taxMinor: number } | null {
  const { lines, orderDiscountMinor, shippingGrossMinor, shippingDiscountMinor } = input;
  if (
    lines.length === 0 ||
    !Number.isSafeInteger(orderDiscountMinor) ||
    !Number.isSafeInteger(shippingGrossMinor) ||
    !Number.isSafeInteger(shippingDiscountMinor) ||
    orderDiscountMinor < 0 ||
    shippingGrossMinor < 0 ||
    shippingDiscountMinor < 0 ||
    shippingDiscountMinor > shippingGrossMinor
  ) {
    return null;
  }
  let subtotalExact = 0n;
  for (const line of lines) {
    if (
      !Number.isSafeInteger(line.lineSubtotalGrossMinor) ||
      line.lineSubtotalGrossMinor < 0 ||
      !Number.isInteger(line.vatRateBps) ||
      line.vatRateBps < 0 ||
      line.vatRateBps > 10_000
    ) {
      return null;
    }
    subtotalExact += BigInt(line.lineSubtotalGrossMinor);
  }
  if (BigInt(orderDiscountMinor) > subtotalExact) return null;

  let effectiveTotals: number[];
  if (orderDiscountMinor === 0) {
    effectiveTotals = lines.map((line) => line.lineSubtotalGrossMinor);
  } else {
    if (subtotalExact === 0n) return null;
    const allocatedDiscounts = apportionMinorByBigIntWeights(
      lines.map((line) => BigInt(line.lineSubtotalGrossMinor)),
      orderDiscountMinor,
    );
    effectiveTotals = lines.map((line, index) => line.lineSubtotalGrossMinor - allocatedDiscounts[index]!);
  }

  let linesNetMinor = 0;
  for (let index = 0; index < lines.length; index += 1) {
    linesNetMinor += splitIncludedVat(effectiveTotals[index]!, lines[index]!.vatRateBps).netMinor;
  }

  const shippingEffective = shippingGrossMinor - shippingDiscountMinor;
  let shippingNetMinor = 0;
  if (shippingEffective > 0) {
    const rateSet = [...new Set(lines.map((line) => line.vatRateBps))].sort((a, b) => a - b);
    const primaryWeights = rateSet.map((rate) => {
      let sum = 0n;
      for (let index = 0; index < lines.length; index += 1) {
        if (lines[index]!.vatRateBps === rate) sum += BigInt(effectiveTotals[index]!);
      }
      return sum;
    });
    const primaryTotal = primaryWeights.reduce((acc, weight) => acc + weight, 0n);
    const weights = primaryTotal > 0n
      ? primaryWeights
      : rateSet.map((rate) => {
          let sum = 0n;
          for (let index = 0; index < lines.length; index += 1) {
            if (lines[index]!.vatRateBps === rate) sum += BigInt(lines[index]!.lineSubtotalGrossMinor);
          }
          return sum;
        });
    const weightTotal = weights.reduce((acc, weight) => acc + weight, 0n);
    if (weightTotal === 0n) return null;

    const activeGroups: { rateBps: number; weight: bigint }[] = [];
    for (let index = 0; index < rateSet.length; index += 1) {
      if (weights[index]! > 0n) {
        activeGroups.push({ rateBps: rateSet[index]!, weight: weights[index]! });
      }
    }
    const shippingShares = apportionMinorByBigIntWeights(
      activeGroups.map((group) => group.weight),
      shippingEffective,
    );
    for (let index = 0; index < activeGroups.length; index += 1) {
      const share = shippingShares[index]!;
      if (share > 0) {
        shippingNetMinor += splitIncludedVat(share, activeGroups[index]!.rateBps).netMinor;
      }
    }
  }

  const totalGrossExact = subtotalExact - BigInt(orderDiscountMinor) + BigInt(shippingEffective);
  if (totalGrossExact < 0n || totalGrossExact > BigInt(Number.MAX_SAFE_INTEGER)) return null;
  const totalGrossMinor = Number(totalGrossExact);
  const netMinor = linesNetMinor + shippingNetMinor;
  const taxMinor = totalGrossMinor - netMinor;
  if (netMinor < 0 || taxMinor < 0 || !Number.isSafeInteger(netMinor) || !Number.isSafeInteger(taxMinor)) {
    return null;
  }
  return { netMinor, taxMinor };
}

/** Backstop: every Money in a quote must use the quote's own currency. */
export function quoteMoneyCurrenciesMatch(quote: CommerceQuote): boolean {
  const monies = [
    quote.subtotalGross,
    quote.discountTotalGross,
    ...(quote.shippingGross ? [quote.shippingGross] : []),
    ...(quote.shippingDiscountGross ? [quote.shippingDiscountGross] : []),
    quote.totalGross,
    quote.netTotal,
    quote.taxTotal,
    ...quote.lines.flatMap((line) => [
      line.unitPriceGross,
      line.lineSubtotalGross,
      line.tax.netAmount,
      line.tax.vatAmount,
      line.tax.grossAmount,
    ]),
  ];
  return monies.every((money) => money.currency === quote.currency);
}

/** Preserve quote validation while hosts bind currency, product identifiers and context. */
export function createCommerceQuoteSchemas<Context extends z.ZodType>(input: {
  currencySchema: z.ZodType<string>;
  productSlugSchema: z.ZodType<string>;
  contextSchema: Context;
  /** Opt in to mixed-VAT inclusive quotes produced with per-line tax profiles. */
  allowMixedVatRates?: boolean;
}) {
  const allowMixedVatRates = input.allowMixedVatRates === true;
  const { commerceCurrencySchema, commerceMoneySchema, commerceSkuSchema, commerceTaxCategorySchema,
    commerceTaxCountrySchema, commerceTaxLegalBasisSchema } = createCommerceQuotePrimitives(input.currencySchema);
  const commerceProductSlugSchema = input.productSlugSchema;
  const quoteContextSchema = input.contextSchema;
  const quotePricingComponentSchema = z
    .object({
      scope: z.enum(["line", "order"]),
      componentType: z.enum(["base_unit", "mode_discount", "qty_tier", "promo", "loyalty", "shipping", "bundle"]),
      amountMinor: z.number().int(),
      reasonCode: z.string().trim().min(1).max(120),
      reasonPayload: z.record(z.string(), z.unknown()).default({}),
    })
    .strict();
  const cartLineInputSchema = z.object({
    sku: commerceSkuSchema,
    quantity: z.number().int().min(1).max(99),
    variantId: z.string().trim().min(1).max(120).optional(),
    modeAtLine: z.enum(["one_time", "subscription"]).optional(),
    isAddon: z.boolean().optional(),
  });
  const commerceTaxBreakdownSchema = z
    .object({
      included: z.literal(true),
      country: commerceTaxCountrySchema,
      category: commerceTaxCategorySchema,
      vatRateBps: z.number().int().min(0).max(10_000),
      legalBasis: commerceTaxLegalBasisSchema,
      netAmount: commerceMoneySchema,
      vatAmount: commerceMoneySchema,
      grossAmount: commerceMoneySchema,
    })
    .refine(
      (tax) =>
        tax.netAmount.currency === tax.vatAmount.currency &&
        tax.netAmount.currency === tax.grossAmount.currency &&
        tax.netAmount.amountMinor + tax.vatAmount.amountMinor === tax.grossAmount.amountMinor,
      {
        message: "tax net and VAT amounts must add up to gross amount",
        path: ["grossAmount"],
      },
    );

  const quoteLineSchema = z
    .object({
      sku: commerceSkuSchema,
      productSlug: commerceProductSlugSchema,
      quantity: z.number().int().min(1).max(99),
      unitPriceGross: commerceMoneySchema,
      lineSubtotalGross: commerceMoneySchema,
      tax: commerceTaxBreakdownSchema,
      pricingComponents: z.array(quotePricingComponentSchema).optional(),
      catalogFacts: catalogFactsProvenanceSchema.optional(),
    })
    .refine(
      (line) =>
        line.unitPriceGross.currency === line.lineSubtotalGross.currency &&
        line.lineSubtotalGross.currency === line.tax.grossAmount.currency &&
        line.unitPriceGross.amountMinor * line.quantity === line.lineSubtotalGross.amountMinor,
      {
        message: "quote line subtotal must match unit price and quantity",
        path: ["lineSubtotalGross"],
      },
    );

  const quoteCodeRejectionSchema = z
    .object({
      code: z.string().trim().min(1).max(80),
      reason: z.enum([
        "not_recognized",
        "already_used",
        "not_eligible",
        "expired",
        "better_price_exists",
        "scope_not_applicable",
      ]),
    })
    .strict();

  const commerceQuoteSchema = z
    .object({
      currency: commerceCurrencySchema,
      taxIncluded: z.literal(true),
      vatAllocation: z.literal("effective_lines_v1").optional(),
      lines: z.array(quoteLineSchema).min(1).max(50),
      discounts: z.array(quoteDiscountSchema).max(20),
      codeRejections: z.array(quoteCodeRejectionSchema).max(20).optional(),
      codeRejectionDetails: z.array(quoteCodeRejectionDetailSchema).max(20).optional(),
      pricingComponents: z.array(quotePricingComponentSchema).optional(),
      context: quoteContextSchema.optional(),
      subtotalGross: commerceMoneySchema,
      discountTotalGross: commerceMoneySchema,
      // Legacy single-rate quotes split shipping and discounts separately.
      shippingGross: commerceMoneySchema.optional(),
      shippingDiscountGross: commerceMoneySchema.optional(),
      totalGross: commerceMoneySchema,
      netTotal: commerceMoneySchema,
      taxTotal: commerceMoneySchema,
    })
    .refine(
      (quote) => allowMixedVatRates || quote.lines.every((line) => line.tax.vatRateBps === quote.lines[0]?.tax.vatRateBps),
      {
        message: "mixed VAT rates are not supported by quote discount and shipping tax allocation",
        path: ["lines"],
      },
    )
    .refine(
      (quote) => {
        const subtotal = sumAmounts(quote.lines.map((line) => line.lineSubtotalGross));
        const lineNet = sumAmounts(quote.lines.map((line) => line.tax.netAmount));
        const lineVat = sumAmounts(quote.lines.map((line) => line.tax.vatAmount));
        const vatRateBps = quote.lines[0]?.tax.vatRateBps ?? 0;
        const singleTaxRate = quote.lines.every((line) => line.tax.vatRateBps === vatRateBps);
        const discountTotal = quote.discountTotalGross.amountMinor;
        const orderDiscountSum = quote.discounts
          .filter((discount) => discount.appliesTo !== "shipping")
          .reduce((sum, discount) => sum + discount.amountOffMinor, 0);
        const shippingDiscountSum = quote.discounts
          .filter((discount) => discount.appliesTo === "shipping")
          .reduce((sum, discount) => sum + discount.amountOffMinor, 0);
        const shippingGross = quote.shippingGross?.amountMinor ?? 0;
        const shippingDiscount = quote.shippingDiscountGross?.amountMinor ?? 0;
        const commonValid =
          quote.subtotalGross.amountMinor === subtotal &&
          discountTotal >= 0 &&
          discountTotal <= subtotal &&
          orderDiscountSum === discountTotal &&
          shippingGross >= 0 &&
          shippingDiscount >= 0 &&
          shippingDiscount <= shippingGross &&
          shippingDiscountSum === shippingDiscount &&
          quote.totalGross.amountMinor === subtotal - discountTotal + shippingGross - shippingDiscount &&
          quote.netTotal.amountMinor + quote.taxTotal.amountMinor === quote.totalGross.amountMinor;
        if (!commonValid) return false;

        if (singleTaxRate && !quote.vatAllocation) {
          const { netMinor: discountNet, vatMinor: discountVat } = splitIncludedVat(discountTotal, vatRateBps);
          const { netMinor: shipNet, vatMinor: shipVat } = splitIncludedVat(shippingGross, vatRateBps);
          const { netMinor: shipDiscNet, vatMinor: shipDiscVat } = splitIncludedVat(shippingDiscount, vatRateBps);
          return (
            quote.netTotal.amountMinor === lineNet - discountNet + shipNet - shipDiscNet &&
            quote.taxTotal.amountMinor === lineVat - discountVat + shipVat - shipDiscVat
          );
        }

        if (!singleTaxRate && !allowMixedVatRates) return false;
        if (quote.discounts.some((discount) => discount.appliesTo === "line")) return false;
        const lineTaxConsistent = quote.lines.every((line) => {
          const expected = splitIncludedVat(line.lineSubtotalGross.amountMinor, line.tax.vatRateBps);
          return (
            line.tax.grossAmount.amountMinor === line.lineSubtotalGross.amountMinor &&
            line.tax.netAmount.amountMinor === expected.netMinor
          );
        });
        if (!lineTaxConsistent) return false;

        const mixed = calculateMixedVatQuoteTotals({
          lines: quote.lines.map((line) => ({
            lineSubtotalGrossMinor: line.lineSubtotalGross.amountMinor,
            vatRateBps: line.tax.vatRateBps,
          })),
          orderDiscountMinor: discountTotal,
          shippingGrossMinor: shippingGross,
          shippingDiscountMinor: shippingDiscount,
        });
        return (
          mixed !== null &&
          quote.netTotal.amountMinor === mixed.netMinor &&
          quote.taxTotal.amountMinor === mixed.taxMinor
        );
      },
      {
        message: "quote totals must match quote lines, discounts and shipping",
        path: ["totalGross"],
      },
    )
    // The currency backstop reads the validated money fields.
    .refine((quote) => quoteMoneyCurrenciesMatch(quote as CommerceQuote), {
      message: "all quote money amounts must use the quote currency",
      path: ["currency"],
    });

  const createQuoteRequestSchema = z.object({
    mode: z.enum(["one_time", "subscription"]).default("one_time"),
    lines: z.array(cartLineInputSchema).min(1).max(50).superRefine(validateCartLines),
    cadenceDays: z.number().int().positive().max(MAX_CADENCE_DAYS).nullable().optional(),
    promoCodes: z.array(z.string().trim().min(1).max(80)).max(20).default([]),
  }).superRefine(validateQuoteRequest);
  const createQuoteResponseSchema = z.object({
    contractVersion: z.literal(COMMERCE_CONTRACT_VERSION), quote: commerceQuoteSchema,
  }).strict();
  const publicCreateQuoteResponseSchema = createQuoteResponseSchema.extend({
    promotionAcceptanceToken: z.string().min(1).max(8_300).optional(),
  }).superRefine(rejectCatalogFactsFromPublicQuote);
  const createQuoteBatchResponseSchema = z.object({
    contractVersion: z.literal(COMMERCE_CONTRACT_VERSION), quotes: z.array(commerceQuoteSchema),
  });
  const publicCreateQuoteBatchResponseSchema = createQuoteBatchResponseSchema
    .superRefine((response, ctx) => response.quotes.forEach((quote, index) =>
      rejectCatalogFactsFromPublicQuote({ quote }, ctx, ["quotes", index])));
  return { createQuoteRequestSchema, quotePricingComponentSchema, cartLineInputSchema, commerceTaxBreakdownSchema, quoteLineSchema,
    quoteCodeRejectionSchema, commerceQuoteSchema, createQuoteResponseSchema, publicCreateQuoteResponseSchema,
    createQuoteBatchResponseSchema, publicCreateQuoteBatchResponseSchema };
}

function sumAmounts(amounts: Array<{ amountMinor?: number }>): number {
  return amounts.reduce((sum, amount) => sum + (amount.amountMinor ?? 0), 0);
}

const MAX_QUOTE_TOTAL_UNITS = 500;

function validateCartLines(
  lines: ReadonlyArray<{ sku: string; quantity: number }>,
  ctx: z.RefinementCtx,
): void {
  let totalUnits = 0;
  const seenSkus = new Set<string>();
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    totalUnits += line.quantity;
    const normalizedSku = line.sku.trim().toLowerCase();
    if (seenSkus.has(normalizedSku)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "quote lines must not contain duplicate SKUs",
        path: [index, "sku"],
      });
    }
    seenSkus.add(normalizedSku);
  }
  if (totalUnits > MAX_QUOTE_TOTAL_UNITS) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: `total quote units must not exceed ${MAX_QUOTE_TOTAL_UNITS}`,
      path: [],
    });
  }
}

function validateQuoteRequest(
  request: { mode: "one_time" | "subscription"; cadenceDays?: number | null },
  ctx: z.RefinementCtx,
): void {
    if (request.mode === "subscription" && !request.cadenceDays) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "subscription quote requires cadenceDays",
        path: ["cadenceDays"],
      });
    }
}

