import { createPurchaseContinuation } from '@openlup/platform/storefront';
import { act, browserIdentifierUnavailable, createBrowserIdentifier, uncertainAction } from '@starter/shared/transport';
import {
  classifyCheckoutAnswer, createCheckoutBindings, purchaseRecordKey, rememberCheckoutPurchase,
  type CheckoutStorage,
} from '@starter/shared/storefront-bindings';
import type { ActionResult, AppConfigurationResponse } from '@starter/shared/api';
import type { OperationInput, OperationValue } from '@starter/shared/operation-types';

export type Config = AppConfigurationResponse['config'];
export type Locale = Config['market']['defaultLocale'];
export type CreateInput = OperationInput<'checkout.create'>;
export type Quote = OperationValue<'offer.validate'>;
export type Purchase = { token: string; orderRef: string };
export type PaymentReading = { result: ActionResult | null; status: string; busy: boolean };

const nextKey = () => crypto.randomUUID();
const tab: CheckoutStorage = {
  getItem: key => sessionStorage.getItem(key),
  setItem: (key, value) => sessionStorage.setItem(key, value),
  removeItem: key => sessionStorage.removeItem(key),
};

export function purchase(configuration: string): Purchase | null {
  try { return purchaseFrom(JSON.parse(tab.getItem(purchaseRecordKey(configuration)) ?? 'null')); }
  catch { return null; }
}

export function purchaseFrom(value: unknown): Purchase | null {
  return value !== null && typeof value === 'object' && 'orderRef' in value && typeof value.orderRef === 'string'
    && 'token' in value && typeof value.token === 'string' ? { orderRef: value.orderRef, token: value.token } : null;
}

export function purchaseReference(result: ActionResult | null, saved: Purchase | null): Purchase | null {
  if (!result?.ok || result.value === null || typeof result.value !== 'object' || !('orderRef' in result.value)) return saved;
  return purchaseFrom(result.value) ?? (result.value.orderRef === saved?.orderRef ? saved : null);
}

export function createCheckout(configuration: string, locale: Locale) {
  const returnKey = `owned-client:card-return:${configuration}`;
  let returned: string | null = null;
  try { returned = tab.getItem(returnKey); } catch { /* The active document still records a return. */ }
  const shared = createCheckoutBindings({ configuration, locale: () => locale, storage: tab, act,
    now: Date.now, nextId: nextKey, token: () => purchase(configuration)?.token ?? null,
    cardReturned: orderRef => orderRef === returned && purchase(configuration)?.orderRef === orderRef });
  const controller = createPurchaseContinuation(shared.bindings);
  controller.subscribe(() => {
    const answer = controller.getSnapshot().result;
    if (answer?.ok) rememberCheckoutPurchase(tab, configuration, answer.value);
  });
  return {
    ...shared, controller,
    hasCardReturn: (saved: Purchase | null) => Boolean(saved && saved.orderRef === returned),
    recordCardReturn(saved: Purchase) {
      returned = saved.orderRef;
      try { tab.setItem(returnKey, returned); } catch { /* This document can still read the order. */ }
    },
  };
}

export type Checkout = ReturnType<typeof createCheckout>;

async function readOrderStatus(token: string, orderRef?: string) {
  const result = await act('checkout.read', { token, ...(orderRef ? { orderRef } : {}) }, nextKey());
  return result.ok && orderRef && result.value.orderRef !== orderRef
    ? { ok: false as const, code: 'starter_response_invalid' } : result;
}

export async function inspectRecovery(token: string, orderRef?: string): Promise<ActionResult> {
  const result = await readOrderStatus(token, orderRef);
  if (!result.ok || result.value.status !== 'pending_payment') return result;
  const observedRef = result.value.orderRef;
  if (typeof observedRef !== 'string') return { ok: false, code: 'starter_response_invalid' };
  const attempt = await act('checkout.payment', { action: 'inspect', orderRef: observedRef, token }, nextKey());
  if (!attempt.ok) return attempt;
  return { ok: true, value: { ...result.value, token,
    ...('attemptRef' in attempt.value ? { attemptRef: attempt.value.attemptRef, attemptState: attempt.value.state } : {}) } };
}

export function recoveryStatus(result: ActionResult | null): string {
  if (!result) return 'idle';
  switch (classifyCheckoutAnswer(result)) {
    case 'settled': return result.ok && result.value !== null && typeof result.value === 'object'
      && 'activationPending' in result.value && result.value.activationPending === true ? 'paid_pending_activation' : 'paid';
    case 'declined': return 'declined';
    case 'needs_client_action': return 'awaiting_payment';
    case 'awaiting_authority': return 'awaiting_authority';
    case 'closed': return 'closed';
    default: return 'unknown';
  }
}

export type SandboxOutcome = 'captured' | 'refused' | 'expired' | 'indeterminate';

async function paymentKey(...intent: string[]): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify(intent));
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('');
}

export function createPaymentSubmission() {
  let pending: { intent: string; key: string } | undefined;
  return async (token: string, attemptRef: string | null, status: string): Promise<ActionResult> => {
    const intent = JSON.stringify([token, attemptRef, status]);
    const key = (pending?.intent === intent ? pending.key : undefined) ?? createBrowserIdentifier();
    if (key === undefined) return { ok: false, code: browserIdentifierUnavailable };
    const answer = await act('checkout.tokenPay', { token, executionRail: 'sandbox', methodKey: 'primary' }, key);
    pending = uncertainAction(answer) ? { intent, key } : undefined;
    return answer;
  };
}

export async function simulatePayment(reference: Purchase, attemptRef: string, outcome: SandboxOutcome) {
  const key = await paymentKey('checkout.paymentSimulate', reference.orderRef, attemptRef, outcome);
  return act('checkout.paymentSimulate', { ...reference, attemptRef, outcome }, key);
}
