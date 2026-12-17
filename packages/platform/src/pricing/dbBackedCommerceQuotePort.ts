import type { ShippingTerms } from "../shipping/index.js";
import { MAX_CADENCE_DAYS } from "@openlup/core/subscription";
import type { ResolvedAcquisitionTerms } from "./contracts/acquisitionTerms.js";
import type { QuoteShippingPromotionInput, QuoteShippingPromotionResult } from "./quoteShippingPromotions.js";
import type { PricingResolverPort } from "@openlup/core/pricing";
import { buildLineBreakdown } from "@openlup/core/pricing";
import type { CreateQuoteResponse, PricingPolicySnapshot, CreateQuoteRequest, CommerceQuoteContext, CommerceQuoteLine, CommerceQuotePricingComponent, CommerceTaxProfile, CommerceQuoteDiscount, CommerceCodeRejection, CommerceCodeRejectionDetail, CartLineInput } from "./contracts/index.js";
import { COMMERCE_CONTRACT_VERSION, PROMOTION_ENGINE_V2 } from "./contracts/index.js";
import { CommerceQuoteError, type CreateQuoteOptions } from "./quotePorts.js";
import { calculateMixedVatQuoteTotals, splitIncludedVat } from "./quoteSchemas.js";
import type { CommercePriceAuthorityPort } from "./ports.js";
import { assertSubscriptionCheapest, buildSkuIndex, calculateIncludedVat, eligibleQtyForMode, mapPricingComponent, moneyIn, resolveOneTimeComparison, resolveStrictQuotePrice, sum, toGrossMinor } from "./dbBackedCommerceQuoteHelpers.js";
import { assertSupportedCommerceTaxProfile } from "./taxProfileGuard.js";
import type { CommerceQuoteCatalogItem } from "./commerceQuoteCatalogReadPort.js";
import { catalogFactsForQuoteLine, projectPublicQuoteSnapshot } from "./catalogFactsProvenance.js";
import { invalidOfferPricing, resolveOneTimeOfferPricing } from "./oneTimeOfferPricing.js";

export interface QuotePromotionResult {
  discounts: CommerceQuoteDiscount[];
  codeRejections: CommerceCodeRejection[];
  codeRejectionDetails: CommerceCodeRejectionDetail[];
}

export interface DbBackedCommerceQuotePortDeps<Request extends CreateQuoteRequest, Item extends CommerceQuoteCatalogItem, LineContext extends object, Context extends CommerceQuoteContext> {
  quoteCatalogReadPort: { listQuoteCatalogItems(): Promise<Item[]> };
  isStrictD1Quote: boolean;
  commercePriceAuthorityPort?: CommercePriceAuthorityPort;
  pricingResolverPort?: PricingResolverPort;
  taxProfile: CommerceTaxProfile;
  supportedTaxProfiles: readonly CommerceTaxProfile[];
  /**
   * Optional per-line tax profile resolver for baskets with multiple VAT rates.
   * Each resolved profile is validated against `supportedTaxProfiles`.
   * Hosts verifying mixed-VAT quotes via `createCommerceQuoteSchemas` must pass `allowMixedVatRates: true`.
   */
  resolveLineTaxProfile?: (item: Item, line: CartLineInput) => CommerceTaxProfile;
  /**
   * How a mixed-VAT quote treats an `order_total` discount. `"refuse"`, the default, rejects
   * the quote with `mixed_vat_order_discount_unsupported`, as in 1.6.0. `"allocate"` splits the
   * discount across the VAT rates; choose it only when the host's order-draft writer stores that
   * allocation, such as the platform writer from `20261206140001_promoted_mixed_vat_order_draft.sql`.
   */
  mixedVatOrderDiscounts?: "refuse" | "allocate";
  regionCode: string;
  currency: string;
  now?: () => string;
  shippingFlatMinor?: () => Promise<number>;
  resolveQuoteShippingPromotions?: (input: QuoteShippingPromotionInput<Request>) => Promise<QuoteShippingPromotionResult>;
  hasPromotionCodePort: boolean;
  lineContext(line: CartLineInput, item: Item): LineContext;
  quoteContext(request: Request, lines: Array<LineContext & { line: CommerceQuoteLine }>): () => Context;
  resolveAutomaticQuotePromotions(input: {
    request: Request; options?: CreateQuoteOptions; regionCode: string;
    referenceProductMinor: number; subtotalGrossMinor: number; shippingGrossMinor: number; atTime: string;
  }): Promise<Pick<QuotePromotionResult, "discounts" | "codeRejections">>;
  applyPromotionCodesV2(input: {
    preserveLegacyDiscountsWhenNoCandidates: boolean; clientId: string | null;
    mode: Request["mode"]; promoCodes: string[]; referenceProductMinor: number;
    subtotalGrossMinor: number; shippingGrossMinor: number;
    discounts: CommerceQuoteDiscount[]; codeRejections: CommerceCodeRejection[]; atTime: string;
  }): Promise<QuotePromotionResult>;
}

const STRICT_D1_COMMERCE_CHANNEL = "D2C";
export function createDbBackedCommerceQuotePort<
  Request extends CreateQuoteRequest, Item extends CommerceQuoteCatalogItem,
  LineContext extends object, Context extends CommerceQuoteContext,
>(deps: DbBackedCommerceQuotePortDeps<Request, Item, LineContext, Context>) {
  const {
    taxProfile, supportedTaxProfiles, resolveLineTaxProfile, regionCode, currency,
    now = () => new Date().toISOString(),
    quoteCatalogReadPort, isStrictD1Quote, pricingResolverPort,
    commercePriceAuthorityPort, shippingFlatMinor, resolveAutomaticQuotePromotions,
    applyPromotionCodesV2, hasPromotionCodePort, lineContext, quoteContext, resolveQuoteShippingPromotions,
    mixedVatOrderDiscounts = "refuse",
  } = deps;
  assertSupportedCommerceTaxProfile(taxProfile, supportedTaxProfiles);
  const money = moneyIn(currency);
  async function createServerAuthoritativeQuote(
      request: Request,
      options?: CreateQuoteOptions,
    ): Promise<Omit<CreateQuoteResponse, "quote"> & { quote: Omit<CreateQuoteResponse["quote"], "context"> & { context: Context & { pricingPolicy?: PricingPolicySnapshot; shippingTerms?: ShippingTerms; acquisitionTerms?: ResolvedAcquisitionTerms } } }> {
      const cadenceDays = request.cadenceDays;
      if (cadenceDays != null && (!Number.isInteger(cadenceDays) || cadenceDays < 1 || cadenceDays > MAX_CADENCE_DAYS)) {
        throw new CommerceQuoteError("cadence_limit_exceeded",
          `Choose a subscription cadence from 1..${MAX_CADENCE_DAYS} days before requesting a fresh quote`,
          { reason: "cadence_limit_exceeded", cadenceDays, maximumCadenceDays: MAX_CADENCE_DAYS });
      }
      const atTime = now();
      const offer = resolveOneTimeOfferPricing(options?.oneTimeOfferPricing, request, currency, isStrictD1Quote);
      const bundle = new Map(options?.bundlePricing?.map(line => [line.lineKey, line]));
      if (options?.bundlePricing && (!isStrictD1Quote || offer || !bundle.size || bundle.size !== options.bundlePricing.length
        || request.lines.filter(line => line.lineKey && bundle.has(line.lineKey)).length !== bundle.size
        // `priceReference` is an input-shape assertion only; authoritative bundle price binding lives in `context.bundleAllocations`.
        || options.bundlePricing.some(part => !part.lineKey || !part.priceReference.startsWith("bundle:")
          || !Number.isSafeInteger(part.unitGrossMinor) || part.unitGrossMinor < 1
          || !request.lines.some(line => line.lineKey === part.lineKey && line.sku === part.sku && line.quantity === part.quantity)))) {
        throw invalidOfferPricing();
      }
      const skuIndex = await buildSkuIndex(quoteCatalogReadPort);
      const pricedLines = await Promise.all(request.lines.map(async (requestLine) => {
        const entry = skuIndex.get(requestLine.sku);
        if (!entry || (requestLine.variantId && requestLine.variantId !== entry.item.variantId)) {
          throw new CommerceQuoteError("UNKNOWN_SKU", "Unknown commerce SKU", {
            sku: requestLine.sku,
            variantId: requestLine.variantId ?? null,
          });
        }
        const modeAtLine = requestLine.modeAtLine ?? request.mode;
        if (!entry.item.sellability[modeAtLine === "one_time" ? "oneTime" : "subscription"]) {
          throw new CommerceQuoteError("UNKNOWN_SKU", "Commerce SKU is not sellable in this purchase mode", {
            sku: requestLine.sku,
            variantId: entry.item.variantId,
            mode: modeAtLine,
          });
        }
        const eligibleCartQty = eligibleQtyForMode(request, modeAtLine);
        const strictResolution = isStrictD1Quote
          ? await resolveStrictQuotePrice({
              commercePriceAuthorityPort: commercePriceAuthorityPort!,
              variantId: entry.item.variantId,
              mode: modeAtLine,
              regionCode,
              currency,
              channel: STRICT_D1_COMMERCE_CHANNEL,
              atTime,
            })
          : undefined;
        const resolved = strictResolution?.resolved ?? await pricingResolverPort!.resolvePrice({
          variantId: entry.item.variantId,
          mode: modeAtLine,
          lineQty: requestLine.quantity,
          eligibleCartQty,
          regionCode,
          currency,
          atTime,
        });
        if (!resolved) {
          throw new CommerceQuoteError("PRICE_NOT_CONFIGURED", "Commerce price is not configured", {
            sku: requestLine.sku,
            variantId: entry.item.variantId,
            mode: modeAtLine,
          });
        }
        const oneTime = strictResolution?.base ?? await resolveOneTimeComparison({
          pricingResolverPort: pricingResolverPort!,
          variantId: entry.item.variantId,
          lineQty: requestLine.quantity,
          eligibleCartQty,
          regionCode,
          currency,
          atTime,
        });
        const promotionReference = hasPromotionCodePort && request.promoCodes.length > 0
          ? strictResolution?.base ?? await resolveOneTimeComparison({
              pricingResolverPort: pricingResolverPort!,
              variantId: entry.item.variantId,
              lineQty: requestLine.quantity,
              eligibleCartQty: 1,
              regionCode,
              currency,
              atTime,
            })
          : oneTime;
        const lineTaxProfile = resolveLineTaxProfile
          ? resolveLineTaxProfile(entry.item, requestLine)
          : taxProfile;
        if (resolveLineTaxProfile) {
          if (!lineTaxProfile || typeof lineTaxProfile !== "object") {
            throw new CommerceQuoteError("UNSUPPORTED_TAX_PROFILE", "Unsupported commerce tax profile", {
              sku: requestLine.sku,
              reason: "resolveLineTaxProfile must return a CommerceTaxProfile declared in supportedTaxProfiles",
            });
          }
          assertSupportedCommerceTaxProfile(lineTaxProfile, supportedTaxProfiles);
        }
        assertSubscriptionCheapest({
          requestSku: requestLine.sku,
          modeAtLine,
          resolved,
          oneTime,
          vatRateBps: lineTaxProfile.vatRateBps,
        });
        const part = requestLine.lineKey === undefined ? undefined : bundle.get(requestLine.lineKey);
        const allocated = part ?? offer?.bySku.get(requestLine.sku);
        const reference = toGrossMinor(resolved, lineTaxProfile.vatRateBps);
        if (part && (strictResolution?.policy || resolved.amountKind !== "gross" || part.unitGrossMinor > reference)) {
          throw invalidOfferPricing();
        }
        const unitPriceGrossMinor = allocated?.unitGrossMinor ?? reference;
        const baseUnitGrossMinor = oneTime ? toGrossMinor(oneTime, lineTaxProfile.vatRateBps) : unitPriceGrossMinor;
        if (allocated && (oneTime?.amountKind !== "gross" || unitPriceGrossMinor > baseUnitGrossMinor
          || !Number.isSafeInteger(baseUnitGrossMinor * requestLine.quantity))) throw invalidOfferPricing();
        const grossMinor = unitPriceGrossMinor * requestLine.quantity;
        const tax = calculateIncludedVat(grossMinor, lineTaxProfile.vatRateBps);
        const pricingComponents = buildLineBreakdown({
          variant_id: entry.item.variantId,
          line_qty: requestLine.quantity,
          base_unit_price_minor: baseUnitGrossMinor,
          resolved_unit_price_minor: part ? reference : unitPriceGrossMinor,
          matched_tier_min_qty: resolved.matchedMinQty,
          mode_at_line: modeAtLine,
          mode_resolved_via_fallback: resolved.mode === "any",
          ...(allocated ? { bundle_allocated_discount_minor: (part ? reference : baseUnitGrossMinor) * requestLine.quantity - grossMinor } : {}),
        }).map((component) => mapPricingComponent(component, "line"));
        const catalogFacts = isStrictD1Quote
          ? catalogFactsForQuoteLine(true, entry.item, resolved, oneTime!, modeAtLine, atTime, currency, unitPriceGrossMinor, grossMinor, toGrossMinor(oneTime!, lineTaxProfile.vatRateBps), strictResolution?.policy, offer?.priceReference)
          : undefined;
        return {
          line: {
            sku: entry.item.skuCode,
            productSlug: entry.item.productSlug,
            quantity: requestLine.quantity,
            unitPriceGross: money(unitPriceGrossMinor),
            lineSubtotalGross: money(grossMinor),
            tax: {
              ...lineTaxProfile,
              netAmount: money(tax.netMinor),
              vatAmount: money(tax.vatMinor),
              grossAmount: money(grossMinor),
            },
            pricingComponents,
            ...(catalogFacts ? { catalogFacts } : {}),
          },
          pricingComponents,
          ...lineContext(requestLine, entry.item),
          referenceGrossMinor: toGrossMinor(promotionReference ?? oneTime ?? resolved, lineTaxProfile.vatRateBps)
            * requestLine.quantity,
        };
      }));
      const lines: CommerceQuoteLine[] = pricedLines.map((entry) => entry.line);
      const quoteComponents: CommerceQuotePricingComponent[] = pricedLines.flatMap((entry) => entry.pricingComponents);
      const context = quoteContext(request, pricedLines);
      const subtotalGrossMinor = sum(lines.map((line) => line.lineSubtotalGross.amountMinor));
      const referenceProductMinor = sum(pricedLines.map((entry) => entry.referenceGrossMinor));
      const netTotalMinor = sum(lines.map((line) => line.tax.netAmount.amountMinor));
      const taxTotalMinor = sum(lines.map((line) => line.tax.vatAmount.amountMinor));
      let shippingGrossMinor: number;
      let promotionResult: QuotePromotionResult;
      let hasShipping: boolean;
      let shippingTerms: ShippingTerms | undefined;
      let acquisitionTerms: ResolvedAcquisitionTerms | undefined;
      if (resolveQuoteShippingPromotions) {
        const resolved = await resolveQuoteShippingPromotions({ request, options, regionCode, currency, referenceProductMinor, subtotalGrossMinor, atTime });
        shippingGrossMinor = resolved.shippingGrossMinor;
        promotionResult = resolved;
        hasShipping = resolved.hasShipping;
        shippingTerms = resolved.shippingTerms;
        acquisitionTerms = resolved.acquisitionTerms;
      } else {
        // Shipping is a flat per-order gross from settings; absent settings port ⇒ no
        // shipping (byte-identical to pre-shipping quotes). Resolved before promo eval so
        // the free-shipping lane has a real amount to zero.
        shippingGrossMinor = shippingFlatMinor
          ? await shippingFlatMinor()
          : 0;
        const automaticPromotionResult = await resolveAutomaticQuotePromotions({
          request,
          options,
          regionCode,
          referenceProductMinor,
          subtotalGrossMinor,
          shippingGrossMinor,
          atTime,
        });
        promotionResult = await applyPromotionCodesV2({
          preserveLegacyDiscountsWhenNoCandidates: options?.pricingPolicy?.promotionEngineVersion !== PROMOTION_ENGINE_V2,
          clientId: options?.clientId ?? null,
          mode: request.mode,
          promoCodes: request.promoCodes,
          referenceProductMinor: sum(pricedLines.map((entry) => entry.referenceGrossMinor)),
          subtotalGrossMinor,
          shippingGrossMinor,
          discounts: automaticPromotionResult.discounts,
          codeRejections: automaticPromotionResult.codeRejections,
          atTime,
        });
        hasShipping = shippingFlatMinor != null;
      }
      const { discounts, codeRejections, codeRejectionDetails } = promotionResult;
      // Two lanes: order_total/line discounts reduce the subtotal; a shipping discount
      // (free-shipping promo) reduces the shipping gross. They are summed and validated
      // independently by the quote schema.
      const orderDiscountMinor = discounts
        .filter((d) => d.appliesTo !== "shipping")
        .reduce((total, d) => total + d.amountOffMinor, 0);
      const shippingDiscountMinor = discounts
        .filter((d) => d.appliesTo === "shipping")
        .reduce((total, d) => total + d.amountOffMinor, 0);

      const singleRateBps = lines[0]?.tax.vatRateBps ?? taxProfile.vatRateBps;
      const singleTaxRate = lines.every((line) => line.tax.vatRateBps === singleRateBps);
      let finalNetTotalMinor: number;
      let finalTaxTotalMinor: number;
      // A bundle is invoiced and reversed by the discounted gross of each
      // source line. Rounding just the order discount loses cents even at one rate.
      if (singleTaxRate && !bundle.size) {
        const { netMinor: discountNetMinor, vatMinor: discountVatMinor } = splitIncludedVat(
          orderDiscountMinor,
          singleRateBps,
        );
        const ship = splitIncludedVat(shippingGrossMinor, singleRateBps);
        const shipDiscount = splitIncludedVat(shippingDiscountMinor, singleRateBps);
        finalNetTotalMinor = netTotalMinor - discountNetMinor + ship.netMinor - shipDiscount.netMinor;
        finalTaxTotalMinor = taxTotalMinor - discountVatMinor + ship.vatMinor - shipDiscount.vatMinor;
      } else {
        if (discounts.some((discount) => discount.appliesTo === "line")) {
          throw new CommerceQuoteError(
            "PRICING_INVARIANT_VIOLATION",
            "Untargeted line discounts are not supported on mixed-VAT quotes",
            { reason: "mixed_vat_line_discount_unsupported" },
          );
        }
        // A host whose order-draft writer predates the allocating writer would store item nets
        // and tax that disagree with this quote, so it keeps the refusal unless it opts in.
        if (!singleTaxRate && orderDiscountMinor > 0 && mixedVatOrderDiscounts !== "allocate") {
          throw new CommerceQuoteError(
            "PRICING_INVARIANT_VIOLATION",
            "Order discounts are not supported on mixed-VAT quotes",
            { reason: "mixed_vat_order_discount_unsupported" },
          );
        }
        const mixed = calculateMixedVatQuoteTotals({
          lines: lines.map((line) => ({
            lineSubtotalGrossMinor: line.lineSubtotalGross.amountMinor,
            vatRateBps: line.tax.vatRateBps,
          })),
          orderDiscountMinor,
          shippingGrossMinor,
          shippingDiscountMinor,
        });
        if (!mixed) {
          if (orderDiscountMinor > subtotalGrossMinor || shippingDiscountMinor > shippingGrossMinor) {
            throw new CommerceQuoteError(
              "PRICING_INVARIANT_VIOLATION",
              "Mixed-VAT discount exceeds merchandise or shipping gross basis",
              { reason: "mixed_vat_discount_exceeds_basis" },
            );
          }
          throw new CommerceQuoteError(
            "PRICING_INVARIANT_VIOLATION",
            "Mixed-VAT shipping cannot be allocated without positive merchandise basis",
            { reason: "mixed_vat_shipping_basis_empty" },
          );
        }
        finalNetTotalMinor = mixed.netMinor;
        finalTaxTotalMinor = mixed.taxMinor;
      }
      if (finalNetTotalMinor < 0 || finalTaxTotalMinor < 0) {
        throw new CommerceQuoteError(
          "PRICING_INVARIANT_VIOLATION",
          "Included VAT calculation returned a negative total",
          { reason: "included_vat_quote_total_negative" },
        );
      }
      const shippingFields = hasShipping
        ? {
            shippingGross: money(shippingGrossMinor),
            shippingDiscountGross: money(shippingDiscountMinor),
          }
        : {};
      return {
        contractVersion: COMMERCE_CONTRACT_VERSION,
        quote: {
          currency,
          taxIncluded: true,
          ...(bundle.size ? { vatAllocation: "effective_lines_v1" as const } : {}),
          lines,
          discounts,
          ...(codeRejections.length ? { codeRejections } : {}),
          ...(codeRejectionDetails.length ? { codeRejectionDetails } : {}),
          pricingComponents: quoteComponents,
          context: {
            ...context(),
            ...(resolveQuoteShippingPromotions && acquisitionTerms ? { acquisitionTerms } : {}),
            ...(resolveQuoteShippingPromotions && shippingTerms ? { shippingTerms } : {}),
            ...(options?.pricingPolicy ? { pricingPolicy: options.pricingPolicy } : {}),
          },
          subtotalGross: money(subtotalGrossMinor),
          discountTotalGross: money(orderDiscountMinor),
          ...shippingFields,
          totalGross: money(subtotalGrossMinor - orderDiscountMinor + shippingGrossMinor - shippingDiscountMinor),
          netTotal: money(finalNetTotalMinor),
          taxTotal: money(finalTaxTotalMinor),
        },
      };
    }

  return {
    createQuote: async (request: Request, options?: CreateQuoteOptions) => projectPublicQuoteSnapshot(await createServerAuthoritativeQuote(request, options)),
    createServerAuthoritativeQuote,
  };
}
