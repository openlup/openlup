import type { StoreConfig } from './config.ts';

import { managedOperations, operations } from './operation-types.ts';

export { operations };
export type ManagedOperation = typeof operations[number];
export type StoreOperationName = `store.${string}`;
export type Operation = ManagedOperation | StoreOperationName;

/** A fresh checkout creation that obtains its key lock later than this after the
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
  return isStoreOperation(value) || Object.hasOwn(managedOperations, value);
}

export function isStoreOperation(value: string): value is StoreOperationName {
  return /^store\.[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*$/u.test(value);
}
