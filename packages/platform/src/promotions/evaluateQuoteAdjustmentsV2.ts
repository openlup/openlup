import {
  evaluatePromotionAdjustmentsV2,
  type PromotionAdjustmentCandidate,
  type PromotionAdjustmentContext,
  type PromotionAdjustmentResult,
} from "@openlup/core/promo";

/**
 * Quote-boundary wrapper around the strict v2 kernel.
 *
 * The kernel enforces `referenceProductMinor >= 1` and
 * `currentProductMinor >= minimumProductPayableMinor` as preconditions for
 * product-lane math. On a quote where the cart is already below the product
 * floor (sub-floor item price, zero-priced cart, or a legacy order-total
 * discount that reduced payable below the floor), no product-lane adjustment
 * may reduce the product further while shipping-lane adjustments and code
 * rejection classification must still evaluate cleanly.
 */
export function evaluateQuoteAdjustmentsV2(
  context: PromotionAdjustmentContext,
  candidates: readonly PromotionAdjustmentCandidate[],
): PromotionAdjustmentResult {
  const floor = context.minimumProductPayableMinor;
  const shippingMinor = Number.isSafeInteger(context.shippingMinor)
    ? Math.max(0, context.shippingMinor)
    : context.shippingMinor;
  const subFloor =
    Number.isSafeInteger(floor) &&
    floor >= 1 &&
    Number.isSafeInteger(context.referenceProductMinor) &&
    Number.isSafeInteger(context.currentProductMinor) &&
    (context.referenceProductMinor < 1 || context.currentProductMinor < floor);

  if (!subFloor) {
    return evaluatePromotionAdjustmentsV2(
      { ...context, shippingMinor },
      candidates,
    );
  }

  const productMinor = Math.max(0, context.currentProductMinor);
  const result = evaluatePromotionAdjustmentsV2(
    {
      purchaseScope: context.purchaseScope,
      referenceProductMinor: Math.max(context.referenceProductMinor, floor),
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
