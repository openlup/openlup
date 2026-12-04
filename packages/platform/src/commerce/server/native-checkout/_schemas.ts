import { z } from "zod";
import {
  createCommerceQuoteSchemas,
  quoteDiscountSchema,
  catalogFactsProvenanceSchema,
  COMMERCE_CONTRACT_VERSION,
} from "../../../pricing/index.js";
import { commerceIdempotencyKeySchema } from "../../contractPrimitives.js";

const currencySchema = z.string().regex(/^[A-Z]{3}$/);
const contextSchema = z.object({
  mode: z.enum(["one_time", "subscription"]),
  cadenceDays: z.number().int().positive().max(2_147_483_647).nullable().optional(),
  promoCodes: z.array(z.string().trim().min(1).max(80)).max(20).default([]),
  taxCalculationId: z.guid().optional(),
}).passthrough();

const { createQuoteResponseSchema, quotePricingComponentSchema, quoteCodeRejectionSchema } = createCommerceQuoteSchemas({
  currencySchema,
  productSlugSchema: z.string().trim().min(1),
  contextSchema,
  allowMixedVatRates: true,
});

const exclusiveMoneySchema = z.object({ amountMinor: z.number().int().min(0), currency: currencySchema });
const exclusiveTaxBreakdownSchema = z.object({
  included: z.literal(false),
  country: z.string().regex(/^[A-Z]{2}$/),
  category: z.string().trim().min(1).max(80),
  vatRateBps: z.number().int().min(0).max(10_000),
  legalBasis: z.string().trim().min(1).max(200),
  netAmount: exclusiveMoneySchema,
  vatAmount: exclusiveMoneySchema,
  grossAmount: exclusiveMoneySchema,
}).refine(
  (tax) => tax.netAmount.currency === tax.vatAmount.currency
    && tax.vatAmount.currency === tax.grossAmount.currency
    && tax.netAmount.amountMinor + tax.vatAmount.amountMinor === tax.grossAmount.amountMinor,
  { message: "exclusive tax breakdown must balance" },
);

const exclusiveQuoteLineSchema = z.object({
  sku: z.string().trim().min(1).max(80),
  productSlug: z.string().trim().min(1),
  quantity: z.number().int().min(1).max(99),
  unitPriceGross: exclusiveMoneySchema,
  lineSubtotalGross: exclusiveMoneySchema,
  tax: exclusiveTaxBreakdownSchema,
  pricingComponents: z.array(quotePricingComponentSchema).optional(),
  catalogFacts: catalogFactsProvenanceSchema.optional(),
}).refine(
  (line) => line.unitPriceGross.currency === line.lineSubtotalGross.currency
    && line.lineSubtotalGross.currency === line.tax.grossAmount.currency
    && line.unitPriceGross.amountMinor * line.quantity === line.lineSubtotalGross.amountMinor,
  { message: "exclusive quote line subtotal must match unit price and quantity" },
);

const exclusiveQuoteResponseSchema = z.object({
  contractVersion: z.literal(COMMERCE_CONTRACT_VERSION),
  quote: z.object({
    currency: currencySchema,
    taxIncluded: z.literal(false),
    lines: z.array(exclusiveQuoteLineSchema).min(1).max(50),
    discounts: z.array(quoteDiscountSchema).max(20),
    codeRejections: z.array(quoteCodeRejectionSchema).max(20).optional(),
    pricingComponents: z.array(quotePricingComponentSchema).optional(),
    context: contextSchema.optional(),
    subtotalGross: exclusiveMoneySchema,
    discountTotalGross: exclusiveMoneySchema,
    shippingGross: exclusiveMoneySchema.optional(),
    shippingDiscountGross: exclusiveMoneySchema.optional(),
    totalGross: exclusiveMoneySchema,
    netTotal: exclusiveMoneySchema,
    taxTotal: exclusiveMoneySchema,
  }).refine((quote) => {
    const subtotal = quote.lines.reduce((acc, line) => acc + line.lineSubtotalGross.amountMinor, 0);
    const discountTotal = quote.discountTotalGross.amountMinor;
    const orderDiscountSum = quote.discounts
      .filter((discount) => discount.appliesTo !== "shipping")
      .reduce((acc, discount) => acc + discount.amountOffMinor, 0);
    const shippingDiscountSum = quote.discounts
      .filter((discount) => discount.appliesTo === "shipping")
      .reduce((acc, discount) => acc + discount.amountOffMinor, 0);
    const shippingGross = quote.shippingGross?.amountMinor ?? 0;
    const shippingDiscount = quote.shippingDiscountGross?.amountMinor ?? 0;
    const currencies = [
      ...quote.lines.flatMap((line) => [line.unitPriceGross.currency, line.lineSubtotalGross.currency, line.tax.netAmount.currency, line.tax.vatAmount.currency, line.tax.grossAmount.currency]),
      quote.subtotalGross.currency,
      quote.discountTotalGross.currency,
      ...(quote.shippingGross ? [quote.shippingGross.currency] : []),
      ...(quote.shippingDiscountGross ? [quote.shippingDiscountGross.currency] : []),
      quote.totalGross.currency,
      quote.netTotal.currency,
      quote.taxTotal.currency,
    ];
    return currencies.every((c) => c === quote.currency)
      && quote.subtotalGross.amountMinor === subtotal
      && discountTotal >= 0
      && discountTotal <= subtotal
      && orderDiscountSum === discountTotal
      && shippingGross >= 0
      && shippingDiscount >= 0
      && shippingDiscount <= shippingGross
      && shippingDiscountSum === shippingDiscount
      && quote.netTotal.amountMinor === subtotal - discountTotal + shippingGross - shippingDiscount
      && quote.taxTotal.amountMinor >= 0
      && quote.totalGross.amountMinor === quote.netTotal.amountMinor + quote.taxTotal.amountMinor;
  }, { message: "exclusive quote totals must balance" }),
}).strict();

const anyQuoteResponseSchema = z.union([createQuoteResponseSchema, exclusiveQuoteResponseSchema]);

export const requestSchema = z.object({
  idempotencyKey: commerceIdempotencyKeySchema,
  quoteSnapshot: anyQuoteResponseSchema,
}).strict();

export const exclusiveRequestSchema = z.object({
  idempotencyKey: commerceIdempotencyKeySchema,
  quoteSnapshot: exclusiveQuoteResponseSchema,
}).strict();

export const clientIdSchema = z.guid().nullable();

export const responseSchema = z.object({
  contractVersion: z.literal(COMMERCE_CONTRACT_VERSION),
  orderDraft: z.object({
    orderId: z.string().regex(/^order_[0-9a-f-]{36}$/),
    status: z.literal("draft"),
    paymentStatus: z.literal("not_started"),
    idempotencyKey: commerceIdempotencyKeySchema,
    quoteSnapshot: anyQuoteResponseSchema,
    replayed: z.boolean(),
  }),
});

export const exclusiveResponseSchema = z.object({
  contractVersion: z.literal(COMMERCE_CONTRACT_VERSION),
  orderDraft: z.object({
    orderId: z.string().regex(/^order_[0-9a-f-]{36}$/),
    status: z.literal("draft"),
    paymentStatus: z.literal("not_started"),
    idempotencyKey: commerceIdempotencyKeySchema,
    quoteSnapshot: exclusiveQuoteResponseSchema,
    replayed: z.boolean(),
  }),
});

export type NativeCheckoutDraftInput = z.infer<typeof requestSchema>;
