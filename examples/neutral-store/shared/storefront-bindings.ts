/** The starter adds document credentials and payment-page reads to the injected checkout binding. */
import type { ActionResult } from './api.ts';
import { checkoutAnswerValue, checkoutPaymentFacts, type CheckoutStorage } from './checkout-continuation.ts';
import { purchaseRecordKey, rememberPurchase } from './checkout-credentials.ts';
import { isRecord } from './route-table.ts';
import { actWithNewKey } from './transport.ts';

export * from './checkout-continuation.ts';

/**
 * The starter's own marker on each sandbox simulate button; its value is the simulated payment outcome (`captured`,
 * `refused`, `expired` or `indeterminate`). It lets the storefront proof kit find a sandbox control without copy text
 * or page structure. It is not a storefront anchor, and the platform never reads it.
 */
export const sandboxOutcomeAttribute = 'data-starter-sandbox-outcome';

// The purchase credential has one owner, `checkout-credentials.ts`; these names stay for existing importers.
export {
  captureCompletionEntry, currentPurchase, forgetPurchase, purchaseRecordKey, rememberPurchase, visiblePurchase,
  type PurchaseCredential,
} from './checkout-credentials.ts';

/** Record a provider submission before rendering or re-reading payment status. */
export function cardReturnMemory(storage: CheckoutStorage, configuration: string) {
  const submitted = new Map<string, Set<string>>();
  const attempts = (orderRef: string) => {
    const key = `neutral-store:card-return:v1:${configuration}:${orderRef}`;
    let saved = submitted.get(key);
    if (!saved) {
      saved = new Set<string>();
      try {
        const value: unknown = JSON.parse(storage.getItem(key) ?? 'null');
        if (Array.isArray(value)) for (const attempt of value) if (typeof attempt === 'string') saved.add(attempt);
        if (storage.getItem(`owned-client:card-return:${configuration}`) === orderRef) saved.add('');
      } catch { /* The active document still records a return. */ }
      submitted.set(key, saved);
    }
    return { key, saved };
  };
  return {
    has(orderRef: string, attemptRef?: string) {
      const { saved } = attempts(orderRef);
      return attemptRef === undefined ? saved.size > 0 : saved.has(attemptRef) || saved.has('');
    },
    record(orderRef: string, attemptRef: string) {
      const { key, saved } = attempts(orderRef);
      saved.add(attemptRef);
      try { storage.setItem(key, JSON.stringify([...saved])); }
      catch { /* The active document still records a return. */ }
    },
  };
}

/** The host has admitted a replacement for an expired checkout. */
export function canRecreateCheckout(value: unknown): boolean {
  return isRecord(value) && value.recoverable === true && value.recoveryKind === 'recreate_expired';
}

export function rememberCheckoutPurchase(storage: CheckoutStorage, configuration: string, value: unknown): void {
  if (!isRecord(value) || typeof value.orderRef !== 'string' || typeof value.token !== 'string') return;
  const { orderRef, token } = value;
  try { storage.setItem(purchaseRecordKey(configuration), JSON.stringify({ orderRef, token })); }
  catch { /* The caller can still render the current answer. */ }
}

async function readOrderStatus(token: string, orderRef?: string) {
  const result = await actWithNewKey('checkout.read', { token, ...(orderRef ? { orderRef } : {}) });
  return result.ok && orderRef && checkoutAnswerValue(result)?.orderRef !== orderRef
    ? { ok: false as const, code: 'starter_response_invalid' } : result;
}

export async function inspectRecovery(configuration: string, token: string, orderRef?: string, returned = false): Promise<ActionResult> {
  const credential = { token, ...(orderRef ? { orderRef } : {}) };
  if (returned) return readOrderStatus(token, orderRef);

  // The host can admit a replacement even when the ordinary order read refuses an expired link.
  const recovery = await actWithNewKey('checkout.recovery', { token, action: 'inspect' });
  if (!recovery.ok && recovery.code === 'starter_recovery_payment_unresolved') return recovery;
  if (recovery.ok && isRecord(recovery.value)) {
    const value: Record<string, unknown> = recovery.value;
    if (value.terminalStatus === 'paid' && typeof value.latestOrderRef === 'string') {
      return { ok: true, value: { ...credential, orderRef: value.latestOrderRef, status: 'paid' } };
    }
    if (value.terminalStatus === 'cancelled' || value.terminalStatus === 'order_changed') {
      return { ok: false, code: value.terminalStatus === 'cancelled' ? 'starter_recovery_cancelled' : 'starter_recovery_order_changed' };
    }
    const execution = value.recreatedExecution;
    if (isRecord(execution) && typeof execution.latestOrderRef === 'string' && typeof execution.attemptRef === 'string'
      && execution.state !== 'captured') {
      // The receipt identifies the replacement; the host separately admits simulator writes or supplies a provider action.
      const payment = checkoutAnswerValue(await readPaymentStatus(configuration, token, execution.latestOrderRef));
      return { ok: true, value: { token, orderRef: execution.latestOrderRef, status: 'pending_payment',
        attemptRef: execution.attemptRef, attemptState: execution.state, recreated: true, sandboxPayment: value.sandboxPayment === true,
        ...(payment?.paymentHandoff ? { paymentHandoff: payment.paymentHandoff } : {}),
        ...(payment?.action ? { action: payment.action } : {}),
        ...(payment?.paymentBlocked === true ? { paymentBlocked: true } : {}) } };
    }
    if (canRecreateCheckout(value)) {
      return { ok: true, value: { ...credential, status: 'expired', canRecreate: true } };
    }
  }

  return readPaymentStatus(configuration, token, orderRef);
}

export async function readPaymentStatus(configuration: string, token: string, orderRef?: string, returned = false): Promise<ActionResult> {
  const result = await readOrderStatus(token, orderRef);
  const value = checkoutAnswerValue(result);
  if (returned || value?.status !== 'pending_payment') return result;
  const observedRef = value.orderRef;
  if (typeof observedRef !== 'string') return { ok: false, code: 'starter_response_invalid' };
  const saved = { orderRef: observedRef, token };
  rememberPurchase(configuration, saved);
  if ('paymentHandoff' in value) return { ok: true, value: { ...value, ...saved } };
  const attempt = await actWithNewKey('checkout.payment', { action: 'inspect', ...saved });
  if (!attempt.ok) return attempt;
  return { ok: true, value: { ...value, ...saved, ...checkoutPaymentFacts(checkoutAnswerValue(attempt) ?? {}) } };
}
