import {
  evaluatePromotionAdjustmentsV2,
  type PromotionAdjustmentCandidate,
  type PromotionAdjustmentContext,
  type PromotionAdjustmentResult,
} from "@openlup/core/promo";

export interface QuoteAdjustmentBounds {
  rawProductMinor: number;
  rawShippingMinor: number;
}

/**
 * Quote-boundary wrapper around the strict v2 kernel for code adjustments.
 *
 * The kernel enforces `referenceProductMinor >= 1` and
 * `currentProductMinor >= minimumProductPayableMinor` as preconditions for
 * product-lane math. A cart whose raw subtotal is already below the floor
 * must still fail closed with `RangeError` (preserving the 1.x starter and
 * quote refusal contract). Only when the raw cart met the product floor and
 * prior legacy discounts reduced `currentProductMinor` below the floor (or
 * `shippingMinor` below zero) may we clamp the reduced lane so no further
 * product discount applies while shipping-lane codes and rejection reasons
 * still evaluate cleanly.
 */
export function evaluateQuoteAdjustmentsV2(
  context: PromotionAdjustmentContext,
  candidates: readonly PromotionAdjustmentCandidate[],
  bounds: QuoteAdjustmentBounds,
): PromotionAdjustmentResult {
  const floor = context.minimumProductPayableMinor;
  const shippingClampedByPriorDiscounts =
    Number.isSafeInteger(bounds.rawShippingMinor) &&
    bounds.rawShippingMinor >= 0 &&
    Number.isSafeInteger(context.shippingMinor) &&
    context.shippingMinor < 0;
  const shippingMinor = shippingClampedByPriorDiscounts ? 0 : context.shippingMinor;

  const productReducedBelowFloorByPriorDiscounts =
    Number.isSafeInteger(floor) &&
    floor >= 1 &&
    Number.isSafeInteger(bounds.rawProductMinor) &&
    bounds.rawProductMinor >= floor &&
    Number.isSafeInteger(context.referenceProductMinor) &&
    bounds.rawProductMinor <= context.referenceProductMinor &&
    Number.isSafeInteger(context.currentProductMinor) &&
    context.currentProductMinor < floor;

  if (!productReducedBelowFloorByPriorDiscounts) {
    return evaluatePromotionAdjustmentsV2(
      { ...context, shippingMinor },
      candidates,
    );
  }

  const productMinor = Math.max(0, context.currentProductMinor);
  const result = evaluatePromotionAdjustmentsV2(
    {
      purchaseScope: context.purchaseScope,
      referenceProductMinor: context.referenceProductMinor,
      currentProductMinor: floor,
      shippingMinor,
      minimumProductPayableMinor: floor,
    },
    candidates,
  );

  return {
    ...result,
    productPayableMinor: productMinor,
    effectiveProductDiscountBps:
      context.referenceProductMinor > 0 && productMinor <= context.referenceProductMinor
        ? Number(
            (BigInt(context.referenceProductMinor - productMinor) * 10_000n) /
            BigInt(context.referenceProductMinor),
          )
        : 0,
  };
}
