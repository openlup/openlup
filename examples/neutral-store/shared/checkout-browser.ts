/**
 * The browser adapter of the starter checkout flow, shared by the managed pages and owned clients. It supplies the
 * document's credential store, tab storage, secure identifiers, the window's timers and lifecycle events, and the
 * embedded-browser markers. The composition root passes only the bound action transport.
 */
import { embeddedCheckoutBrowserMarkers } from '../owned/quote-copy.ts';
import { captureCompletionEntry, documentCredentials } from './checkout-credentials.ts';
import { isRecord } from './offer.ts';
import { purchaseLabel } from './cart-draft.ts';
import { isOfferQuoteView } from './checkout-review.ts';
import { createCheckoutFlow, recoveryLineage, type CheckoutFlow, type CheckoutFlowOptions } from './checkout-flow.ts';
import { createBrowserIdentifier } from './transport.ts';
import { checkoutContinuationCopy } from './limits.ts';
import type { Locale } from './locales.ts';
import type { CheckoutContinuationText } from './checkout-flow.ts';

/**
 * Run synchronously at bootstrap, before configuration is read, anything renders or a request is sent: it moves a
 * completion query token or the account handoff fragment into the document's credential store and scrubs the address.
 */
export { captureCompletionEntry };

/** The localized line each storefront state anchor shows. */
export { checkoutStateCopy, paymentConfirmingCopy } from './limits.ts';
export { quoteStateAnchors } from './checkout-flow.ts';

/** A starter buyer text of the flow (`CheckoutContinuationText`), with its request-limit wait filled in. */
export function continuationMessage(text: CheckoutContinuationText, locale: Locale, windowMs: number): string {
  return checkoutContinuationCopy[text][locale].replaceAll('{minutes}', String(Math.ceil(windowMs / 60_000)));
}

export function isEmbeddedCheckoutBrowser(userAgent = navigator.userAgent): boolean {
  return embeddedCheckoutBrowserMarkers.some(marker => userAgent.includes(marker));
}

/** What a view supplies; the adapter supplies the browser ports. */
export type BrowserCheckoutFlowOptions = Pick<CheckoutFlowOptions,
  'config' | 'locale' | 'money' | 'cancelPath' | 'entry' | 'transport' | 'sandboxPayments' | 'readConsent' | 'onPaid'>
  & Partial<Pick<CheckoutFlowOptions, 'isQuote' | 'sandboxEligibility'>>;

/** Select the single continuation element carrying `storefrontAnchor.action.continue_payment`. */
export function continuePaymentTarget({ hasPanelLink, hasBodyLink, hasResume }: {
  hasPanelLink: boolean; hasBodyLink: boolean; hasResume: boolean;
}): 'panel' | 'link' | 'resume' | null {
  return hasPanelLink ? 'panel' : hasBodyLink ? 'link' : hasResume ? 'resume' : null;
}

/** One flow for one mounted checkout or payment-status surface. Dispose it when the surface unmounts. */
export function createBrowserCheckoutFlow(options: BrowserCheckoutFlowOptions): CheckoutFlow {
  // The fixture preview's tax-exclusive review reads its quote again right before create.
  const fixtureReview = options.entry.kind === 'checkout' && options.config.purchase.taxBasis === 'tax_exclusive'
    && Boolean(document.querySelector('[data-openlup-fixture-banner]'));
  return createCheckoutFlow({
    ...options,
    isQuote: options.isQuote ?? isOfferQuoteView,
    credentials: documentCredentials, tabStorage: () => sessionStorage, nextId: createBrowserIdentifier,
    timers: { setTimeout: (callback, ms) => window.setTimeout(callback, ms), clearTimeout: handle => { window.clearTimeout(handle as number); }, now: () => Date.now() },
    events: { document, window },
    embeddedBrowser: isEmbeddedCheckoutBrowser(),
    revalidateOneTime: fixtureReview,
  });
}

/** The receipt and history describe the original purchase, not the current editable subscription. */
export function purchaseSummary(value: unknown, locale: Locale) {
  const lines: { key: string; text: string }[] = [];
  if (!isRecord(value) || !Array.isArray(value.purchaseLines)) return { details: value, lines };
  const { purchaseLines, ...details } = value;
  for (const item of purchaseLines) {
    if (!isRecord(item) || typeof item.lineKey !== 'string' || typeof item.sku !== 'string'
      || typeof item.quantity !== 'number' || (item.mode !== 'subscription' && item.mode !== 'one_time')) continue;
    const days = typeof item.cadenceDays === 'number' ? item.cadenceDays : undefined;
    lines.push({ key: item.lineKey, text: `${item.quantity} × ${item.sku} — ${purchaseLabel(item.mode, locale, days)}` });
  }
  return { details, lines };
}

export function receiptAccountPath(value: unknown, account: string) {
  if (!isRecord(value)) return account;
  let orderRef = value.orderRef;
  if (value.terminalStatus === 'paid' && value.recoverable === false) {
    const lineage = recoveryLineage(value, undefined);
    if (lineage.kind !== 'valid') return account;
    orderRef = lineage.latest;
  }
  return typeof orderRef === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/iu.test(orderRef)
    ? account + '?order=' + orderRef : account;
}
