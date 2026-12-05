import type { Locale } from '../shared/config.ts';
import { checkoutContinuationCopy } from '../shared/limits.ts';

export {
  captureCompletionEntry, currentPurchase, forgetPurchase, purchaseRecordKey, rememberPurchase, visiblePurchase,
} from '../shared/storefront-bindings.ts';

export type CheckoutContinuationText = keyof typeof checkoutContinuationCopy;

/** A managed buyer text with its request-limit wait filled in. */
export function continuationMessage(text: CheckoutContinuationText, locale: Locale, windowMs: number): string {
  return checkoutContinuationCopy[text][locale].replaceAll('{minutes}', String(Math.ceil(windowMs / 60_000)));
}
