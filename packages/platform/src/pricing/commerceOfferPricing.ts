import {
  COMMERCE_OFFER_PRICING_CONTRACT_VERSION,
  COMMERCE_OFFER_PRICING_V2_CONTRACT_VERSION,
  type CommerceOfferPricingResponse,
  type CommerceProductOfferPricing,
} from "./contracts/offer.js";
import {
  OFFER_POLICY_V2,
  PROMOTION_ENGINE_V2,
  type PricingPolicySnapshot,
} from "./contracts/offerPolicy.js";
import type { CreateQuoteRequest } from "./contracts/quote.js";
import type { CommerceCurrency, CommerceQuote } from "./contracts/index.js";
import {
  CommerceQuoteError,
  type CommerceQuotePort,
} from "./quotePorts.js";
import type {
  CommerceQuoteCatalogItem,
} from "./commerceQuoteCatalogReadPort.js";

/**
 * Why one product was left out of the offer projection.
 *
 * The projection's `minimumBy` produces the customer-facing "from" figure, so a
 * silently shrunken product set would advertise a price that is not the real
 * minimum. A dropped product cannot pull that minimum DOWN - the reachable error
 * is always a HIGHER advertised price, never an undersell - but it must still be
 * legible, so every exclusion is recorded. The response contract deliberately
 * does not move: this is the whole signal.
 *
 * Private, bounded operational fact; no request or customer data.
 */
interface OfferPricingExclusionDiagnostic {
  event: "commerce_offer_pricing_product_excluded";
  product_slug: string;
  refusal_code: string;
}

function recordOfferPricingExclusion(diagnostic: OfferPricingExclusionDiagnostic): void {
  try {
    console.info(JSON.stringify(diagnostic));
  } catch {
    // A private diagnostic sink must never alter the projection it observes.
  }
}

export interface CommerceOfferPricingDeps<Item extends CommerceQuoteCatalogItem, ScopeV1 extends string, ScopeV2 extends string> {
  quoteCatalogReadPort: { listQuoteCatalogItems(): Promise<Item[]> };
  quoteWithPromotions: CommerceQuotePort;
  quoteWithoutPromotions: CommerceQuotePort;
  pricingPolicy?: PricingPolicySnapshot;
  isOfferProduct(product: Item): boolean;
  requestFor(product: Item, mode: "one_time" | "subscription"): CreateQuoteRequest;
  unitCount: number;
  minimumProductPayableMinor: number;
  scopeV1: ScopeV1;
  scopeV2: ScopeV2;
}

/**
 * Product-only price projection over injected quote ports. It excludes delivery
 * and is not a transaction-bound quote or checkout expectation. The current
 * reference consumes it for non-transactional display copy.
 */
export async function projectCommerceOfferPricing<Item extends CommerceQuoteCatalogItem, ScopeV1 extends string, ScopeV2 extends string>({
  quoteCatalogReadPort,
  quoteWithPromotions,
  quoteWithoutPromotions,
  pricingPolicy, isOfferProduct, requestFor, unitCount: COMMERCE_MIN_AUTO_ORDER_UNITS,
  minimumProductPayableMinor: MINIMUM_PRODUCT_PAYABLE_MINOR, scopeV1, scopeV2,
}: CommerceOfferPricingDeps<Item, ScopeV1, ScopeV2>): Promise<CommerceOfferPricingResponse<ScopeV1, ScopeV2>> {
  const products = (await quoteCatalogReadPort.listQuoteCatalogItems()).filter(isOfferProduct);
  if (products.length === 0) throw new Error("commerce_offer_pricing_unavailable");

  const settled = await Promise.all(
    products.map(async (product) => {
      try {
        return {
          product,
          entry: await projectProduct(
            product, quoteWithPromotions, quoteWithoutPromotions, requestFor, COMMERCE_MIN_AUTO_ORDER_UNITS, pricingPolicy,
          ),
        };
      } catch (error) {
        // One SKU the strict money authority cannot price must not remove every
        // PDP price block. Only that refusal degrades; an infrastructure failure
        // or a violated pricing invariant still refuses the whole projection.
        if (error instanceof CommerceQuoteError && error.code === "PRICE_NOT_CONFIGURED") {
          recordOfferPricingExclusion({
            event: "commerce_offer_pricing_product_excluded",
            product_slug: product.productSlug,
            refusal_code: typeof error.details.reason === "string" ? error.details.reason : "unknown",
          });
          return null;
        }
        throw error;
      }
    }),
  );
  const priced = settled.flatMap((outcome) => (outcome ? [outcome] : []));
  const projected = priced.map((outcome) => outcome.entry);
  // The minimum below is the customer-facing "from" figure. Over an EMPTY set it
  // would be meaningless, so a projection that priced nothing refuses exactly as
  // an empty catalogue does rather than answering with an invented floor.
  if (projected.length === 0) throw new Error("commerce_offer_pricing_unavailable");
  const oneTime = minimumBy(projected, (entry) => entry.oneTime.unitGross.amountMinor);
  const subscription = minimumBy(
    projected,
    (entry) => entry.subscriptionInitial.unitGross.amountMinor,
  );

  const legacy = {
    contractVersion: COMMERCE_OFFER_PRICING_CONTRACT_VERSION,
    scope: scopeV1,
    products: projected,
    minimum: { oneTime, subscription },
  } as const;
  if (pricingPolicy?.offerPolicyVersion !== OFFER_POLICY_V2 ||
      pricingPolicy.promotionEngineVersion !== PROMOTION_ENGINE_V2) return legacy;

  // The representative quote must come from a product that actually PRICED. Using
  // the catalogue's first product would re-raise the very refusal just excluded
  // and refuse the whole response despite another product having priced.
  const representative = await quoteWithPromotions.createQuote(
    requestFor(priced[0]!.product, "one_time"),
    pricingPolicy ? { pricingPolicy } : undefined,
  );
  // An absent shipping figure is zero in the currency the quote came back in.
  // It used to be zero in a named currency, which is a coercion rather than a
  // default: a quote in one currency would have carried a shipping line in
  // another, and the two would have been summed.
  const quoteCurrency = representative.quote.currency;
  const gross = representative.quote.shippingGross ?? { amountMinor: 0, currency: quoteCurrency };
  const discountGross = representative.quote.shippingDiscountGross
    ?? { amountMinor: 0, currency: quoteCurrency };
  return {
    contractVersion: COMMERCE_OFFER_PRICING_V2_CONTRACT_VERSION,
    scope: scopeV2,
    pricingPolicy,
    products: projected,
    minimum: { oneTime, subscription },
    shipping: {
      gross,
      discountGross,
      payable: { amountMinor: gross.amountMinor - discountGross.amountMinor, currency: gross.currency },
    },
    // Both halves come from the injected settlement policy, which supplies the
    // denomination and left the amount, which was one major unit written out as
    // a hundredths-assuming literal.
    minimumProductPayable: {
      amountMinor: MINIMUM_PRODUCT_PAYABLE_MINOR,
      currency: quoteCurrency,
    },
  };
}

async function projectProduct<Item extends CommerceQuoteCatalogItem>(
  product: Item,
  quoteWithPromotions: CommerceQuotePort,
  quoteWithoutPromotions: CommerceQuotePort,
  requestFor: (product: Item, mode: "one_time" | "subscription") => CreateQuoteRequest,
  COMMERCE_MIN_AUTO_ORDER_UNITS: number,
  pricingPolicy?: PricingPolicySnapshot,
): Promise<CommerceProductOfferPricing> {
  const options = pricingPolicy ? { pricingPolicy } : undefined;
  // Only a missing price can wait for its siblings. All other failures stay fatal.
  async function quote(port: CommerceQuotePort, mode: "one_time" | "subscription") {
    try {
      return await port.createQuote(requestFor(product, mode), options);
    } catch (error) {
      if (error instanceof CommerceQuoteError && error.code === "PRICE_NOT_CONFIGURED") return error;
      throw error;
    }
  }
  const [oneTime, subscriptionInitial, subscriptionRecurring] = await Promise.all([
    quote(quoteWithPromotions, "one_time"),
    quote(quoteWithPromotions, "subscription"),
    quote(quoteWithoutPromotions, "subscription"),
  ]);
  if (oneTime instanceof CommerceQuoteError) throw oneTime;
  if (subscriptionInitial instanceof CommerceQuoteError) throw subscriptionInitial;
  if (subscriptionRecurring instanceof CommerceQuoteError) throw subscriptionRecurring;
  const oneTimeProductGross = productGross(oneTime.quote);
  const initialProductGross = productGross(subscriptionInitial.quote);
  const recurringProductGross = productGross(subscriptionRecurring.quote);
  const anchorUnitGross = oneTime.quote.lines[0]?.unitPriceGross;
  if (!anchorUnitGross) throw new Error("commerce_offer_pricing_line_missing");
  const anchorPackageGross =
    anchorUnitGross.amountMinor * COMMERCE_MIN_AUTO_ORDER_UNITS;

  return {
    productSlug: product.productSlug,
    unitCount: COMMERCE_MIN_AUTO_ORDER_UNITS,
    oneTime: price(oneTimeProductGross, oneTime.quote.currency, COMMERCE_MIN_AUTO_ORDER_UNITS),
    subscriptionInitial: price(initialProductGross, subscriptionInitial.quote.currency, COMMERCE_MIN_AUTO_ORDER_UNITS),
    subscriptionRecurring: price(
      recurringProductGross,
      subscriptionRecurring.quote.currency,
      COMMERCE_MIN_AUTO_ORDER_UNITS,
    ),
    catalogAnchorUnitGross: anchorUnitGross,
    initialDiscountPercent: discountPercent(anchorPackageGross, initialProductGross),
    recurringDiscountPercent: discountPercent(anchorPackageGross, recurringProductGross),
  };
}

function productGross(quote: CommerceQuote): number {
  return quote.subtotalGross.amountMinor - quote.discountTotalGross.amountMinor;
}

// Carries whatever currency the quote came back in; it is not this helper's job
// to name one (src/lib/currency/platformCurrency.ts owns that question).
function price(amountMinor: number, currency: CommerceCurrency, COMMERCE_MIN_AUTO_ORDER_UNITS: number) {
  return {
    packageGross: { amountMinor, currency },
    unitGross: {
      amountMinor: Math.round(amountMinor / COMMERCE_MIN_AUTO_ORDER_UNITS),
      currency,
    },
  };
}

function discountPercent(anchorMinor: number, effectiveMinor: number): number {
  if (anchorMinor <= 0 || effectiveMinor >= anchorMinor) return 0;
  return Math.round(((anchorMinor - effectiveMinor) / anchorMinor) * 100);
}

function minimumBy(
  entries: CommerceProductOfferPricing[],
  amount: (entry: CommerceProductOfferPricing) => number,
): CommerceProductOfferPricing {
  return entries.reduce((minimum, entry) =>
    amount(entry) < amount(minimum) ? entry : minimum,
  );
}
