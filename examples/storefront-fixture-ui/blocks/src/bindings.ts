import { createPurchaseContinuation } from '@openlup/platform/storefront';
import { act, browserIdentifierUnavailable, createBrowserIdentifier, uncertainAction } from '@starter/shared/transport';
import {
  cardReturnMemory, classifyCheckoutAnswer, createCheckoutBindings,
  currentPurchase, rememberPurchase, type CheckoutStorage,
} from '@starter/shared/storefront-bindings';
import type { ActionResult, AppConfigurationResponse } from '@starter/shared/api';
import type { OperationInput, OperationValue } from '@starter/shared/operation-types';

export type Config = AppConfigurationResponse['config'];
export type Locale = Config['market']['defaultLocale'];
export type CreateInput = OperationInput<'checkout.create'>;
export type Quote = OperationValue<'offer.validate'>;
export type Purchase = { token: string; orderRef: string };
export type PaymentReading = { result: ActionResult | null; status: string; busy: boolean };

const tab: CheckoutStorage = {
  getItem: key => sessionStorage.getItem(key),
  setItem: (key, value) => sessionStorage.setItem(key, value),
  removeItem: key => sessionStorage.removeItem(key),
};

export function purchase(configuration: string): Purchase | null {
  return purchaseFrom(currentPurchase(configuration));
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
  const returned = cardReturnMemory(tab, configuration);
  const shared = createCheckoutBindings({ configuration, locale: () => locale, storage: tab, act,
    now: Date.now, nextId: createBrowserIdentifier, token: () => purchase(configuration)?.token ?? null,
    cardReturned: orderRef => returned.has(orderRef) && purchase(configuration)?.orderRef === orderRef });
  const controller = createPurchaseContinuation(shared.bindings);
  controller.subscribe(() => {
    const answer = controller.getSnapshot().result;
    if (answer?.ok && purchaseFrom(answer.value)) rememberPurchase(configuration, answer.value);
  });
  return { ...shared, controller, returned };
}

export type Checkout = ReturnType<typeof createCheckout>;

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
  return async (token: string, attemptRef: string | null, status: string, recreate = false): Promise<ActionResult> => {
    const intent = JSON.stringify([token, attemptRef, status, recreate]);
    const key = (pending?.intent === intent ? pending.key : undefined) ?? createBrowserIdentifier();
    if (key === undefined) return { ok: false, code: browserIdentifierUnavailable };
    const answer = recreate ? await act('checkout.recovery', { action: 'pay', token }, key)
      : await act('checkout.tokenPay', { token, executionRail: 'sandbox', methodKey: 'primary' }, key);
    pending = uncertainAction(answer) ? { intent, key } : undefined;
    return answer;
  };
}

export async function simulatePayment(reference: Purchase, attemptRef: string, outcome: SandboxOutcome, recreated: boolean) {
  const operation = recreated ? 'checkout.recoverySimulate' : 'checkout.paymentSimulate';
  const key = await paymentKey(operation, reference.orderRef, attemptRef, outcome);
  return act(operation, { ...reference, attemptRef, outcome }, key);
}
