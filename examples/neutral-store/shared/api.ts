import type { StoreConfig } from './config.ts';

/** Host operations compose existing public ports; this is an application wire contract. */
export const operations = [
  'checkout.tokenPay', 'checkout.inlineRetry', 'checkout.payment', 'checkout.paymentSimulate', 'checkout.paymentLink',
  'checkout.recovery', 'checkout.recoverySimulate', 'checkout.create', 'checkout.continuation', 'checkout.read', 'payment.simulate', 'payment.recover',
  'account.billing', 'account.defaults', 'account.addresses', 'account.paymentPreference', 'account.deliveryPreference', 'subscription.savedAddress',
  'account.profile', 'account.invoiceCorrection', 'checkout.recoveryStart', 'operator.paymentLink', 'operator.replacement', 'operator.cancelFulfillment',
  'account.read', 'account.orders', 'account.invoice', 'account.consent',
  'subscription.cancelDirect', 'subscription.cancelFeedback', 'subscription.acceptSaveOffer',
  'subscription.command', 'subscription.preview', 'subscription.catalog', 'subscription.address', 'return.request',
  'auth.request', 'auth.verify', 'auth.callback', 'auth.signOut', 'auth.operator',
  'operator.orders', 'operator.order', 'operator.hold', 'operator.release',
  'operator.cancelUnpaid', 'operator.externalRefund', 'operator.customerSearch',
  'operator.customer', 'operator.recovery', 'operator.shipments', 'operator.shipment',
  'operator.label', 'operator.handoff', 'operator.delivery', 'operator.invoice',
  'operator.returnApprove', 'operator.returnReject',
  'operator.bundles', 'operator.bundle', 'operator.bundleCommand', 'operator.catalogDrafts', 'operator.catalogPublication',
  'operator.reviews', 'operator.reviewModerate', 'operator.partners', 'operator.partnerTransition',
  'review.read', 'review.submit', 'unsubscribe.apply',
  'tracking.read', 'acquisition.submit', 'research.submit', 'partners.submit',
  'ingest.submit', 'application.status', 'offer.validate', 'storefront.catalogue', 'catalogue.demoTarget',
] as const;

export type ManagedOperation = typeof operations[number];
export type StoreOperationName = `store.${string}`;
export type Operation = ManagedOperation | StoreOperationName;

/** A fresh `checkout.create` that obtains its key lock later than this after the
 * host received it is refused, so "no order under this key" becomes final once a
 * caller's own request timeout plus this bound have passed. A code constant. */
export const checkoutLateCreateMs = 15_000;
/** Managed create metadata stays outside the idempotent request body. */
export const checkoutScopeHeader = 'x-starter-checkout-scope';
/** The browser gives up on an action request after this. A code constant. */
export const actionRequestTimeoutMs = 20_000;
export type ActionInput = Record<string, unknown>;
export type SubscriptionCancelFeedbackInput = { subscriptionRef: string; cancelCommandKey: string; reasonCode: string };

export type ActionResult =
  | { ok: true; value: unknown; replayed?: boolean }
  | { ok: false; code: string; fix?: string; docs?: string; field?: string; status?: 400 | 403 | 409 | 429 | 503; message?: string; reason?: string; path?: string; subject?: string;
    issues?: readonly { path: string; code: string; message?: string; subject?: string; failedJobs?: readonly string[] }[] };

export interface AppConfigurationResponse {
  config: StoreConfig;
  artifact: { kind: 'local-candidate'; setVersion: string | null; verified: false };
  ownedClientPaths?: readonly string[];
  sandboxPayments?: true;
}

export function isOperation(value: string): value is Operation {
  return isStoreOperation(value) || (operations as readonly string[]).includes(value);
}

export function isStoreOperation(value: string): value is StoreOperationName {
  return /^store\.[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*$/u.test(value);
}
