import type { Locale } from '../shared/config.ts';
import { checkoutContinuationCopy } from '../shared/limits.ts';
import type { CheckoutContinuationText } from '../shared/checkout-flow.ts';

export {
  captureCompletionEntry, completionHandoffPath, currentPurchase, documentCredentials, forgetPurchase, purchaseRecordKey,
  rememberPurchase, visiblePurchase, type PurchaseCredential,
} from '../shared/checkout-credentials.ts';
export type { CheckoutContinuationText } from '../shared/checkout-flow.ts';

/** A managed buyer text with its request-limit wait filled in. */
export function continuationMessage(text: CheckoutContinuationText, locale: Locale, windowMs: number): string {
  return checkoutContinuationCopy[text][locale].replaceAll('{minutes}', String(Math.ceil(windowMs / 60_000)));
}
