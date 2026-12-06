
export {
  captureCompletionEntry, completionHandoffPath, currentPurchase, documentCredentials, forgetPurchase, purchaseRecordKey,
  rememberPurchase, visiblePurchase, type PurchaseCredential,
} from '../shared/checkout-credentials.ts';
export type { CheckoutContinuationText } from '../shared/checkout-flow.ts';

/** A managed buyer text with its request-limit wait filled in. */
export { continuationMessage } from '../shared/checkout-browser.ts';
