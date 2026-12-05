import { createPurchaseContinuation, toCommandKey, toContinuationId } from '@openlup/platform/storefront';

const recordKey = 'storefront-fixture-ui:continuation:v1';
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
const digest = /^[a-f0-9]{64}$/i;
const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const beforeOrder = new Set(['starter_email_invalid', 'starter_terms_required', 'starter_quote_price_changed']);
const requestTimeout = 20_000;

const tabStorage = {
  read() {
    try {
      const record = JSON.parse(sessionStorage.getItem(recordKey));
      if (!record || typeof record.continuationId !== 'string' || !uuid.test(record.continuationId)
        || typeof record.fingerprint !== 'string' || !digest.test(record.fingerprint)
        || (record.attempt !== undefined && (!Number.isSafeInteger(record.attempt) || record.attempt < 0))) return null;
      return record;
    } catch {
      return null;
    }
  },
  write: record => sessionStorage.setItem(recordKey, JSON.stringify(record)),
  clear: () => sessionStorage.removeItem(recordKey),
};

export async function action(operation, body, key = crypto.randomUUID(), timeoutMs = requestTimeout) {
  const response = await fetch(`/api/actions/${operation}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Starter-Request': '1', 'Idempotency-Key': key },
    credentials: 'same-origin',
    cache: 'no-store',
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (response.status < 500) {
    const result = await response.json();
    if (isRecord(result) && (result.ok === false && typeof result.code === 'string'
      || response.ok && result.ok === true && isRecord(result.value))) return result;
  }
  throw new TypeError('Checkout response unavailable');
}

function classifyOutcome(answer) {
  if (!answer.ok) return beforeOrder.has(answer.code) ? 'refused' : 'unknown';
  const { status, attemptState } = answer.value;
  if (status === 'paid') return 'settled';
  if (status === 'cancelled') return 'closed';
  if (status === 'pending_payment') {
    if (attemptState == null) return 'needs_client_action';
    if (attemptState === 'refused') return 'declined';
    if (attemptState === 'dispatched' || attemptState === 'indeterminate') return 'awaiting_authority';
  }
  return 'unknown';
}

async function readPurchase(continuationId, recoveryToken) {
  const result = recoveryToken
    ? await action('checkout.read', { token: recoveryToken })
    : await action('checkout.continuation', { action: 'resume', locale: 'en' }, continuationId);
  if (!result.ok || result.value.status !== 'pending_payment') return result;
  const { orderRef, token = recoveryToken } = result.value;
  if (typeof token !== 'string' || typeof orderRef !== 'string') throw new TypeError('Checkout reference unavailable');
  const inspection = await action('checkout.payment', { action: 'inspect', token, orderRef });
  if (!inspection.ok) return inspection;
  const { state, attemptRef } = inspection.value;
  return { ...result, value: { ...result.value, token, attemptState: state, attemptRef } };
}

export function createCheckout(recoveryToken) {
  // A recovery link addresses its own purchase without changing the tab's checkout record.
  let recoveryRecord = recoveryToken ? { continuationId: toContinuationId(crypto.randomUUID()), fingerprint: '' } : null;
  return createPurchaseContinuation({
    storage: recoveryToken ? {
      read: () => recoveryRecord,
      write: record => { recoveryRecord = record; },
      clear: () => { recoveryRecord = null; },
    } : tabStorage,
    identifier: { next: () => crypto.randomUUID(), accepts: value => uuid.test(value) },
    changedPayload: 'refuse_changed',
    // The starter uses the continuation UUID itself as the create and resume key.
    commandKeyFor: ({ continuationId }) => toCommandKey(continuationId),
    request: {
      fingerprint: purchase => purchase.fingerprint,
      build: ({ body }, { commandKey }) => ({ body, commandKey }),
    },
    transport: {
      submit: ({ body, commandKey }) => action('checkout.create', body, commandKey),
      replay: ({ body, commandKey }, _options, ms) => action('checkout.create', body, commandKey, ms),
      read: ({ continuationId }) => readPurchase(continuationId, recoveryToken),
      async abandon({ continuationId }) {
        if (recoveryToken) return { kind: 'checking' };
        const answer = await action('checkout.continuation', { action: 'abandon', locale: 'en' }, continuationId);
        return { kind: answer.ok && answer.value.abandoned === true ? 'terminal' : 'checking' };
      },
    },
    classifyOutcome,
    classifySubmitFailure(error) {
      if (error?.name === 'TimeoutError' || error?.name === 'AbortError') return 'timeout';
      if (error instanceof TypeError || error instanceof SyntaxError) return 'transport_uncertain';
      return 'other';
    },
    activationPending: answer => answer.ok && answer.value.activationPending === true,
    declinedAttempt: () => null,
  });
}

export async function reviewedPurchase(body) {
  const bytes = new TextEncoder().encode(JSON.stringify(body));
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  const fingerprint = Array.from(hash, byte => byte.toString(16).padStart(2, '0')).join('');
  return { body, fingerprint };
}

export async function sendPayment(snapshot) {
  const { token, orderRef, attemptRef } = snapshot.result?.value ?? {};
  const retry = snapshot.status === 'declined';
  const reference = retry ? attemptRef : orderRef;
  if (typeof token !== 'string' || typeof reference !== 'string' || !digest.test(reference)) {
    throw new TypeError('Payment reference unavailable');
  }
  return action('checkout.tokenPay', { token, orderRef, ...(retry ? { expectedAttemptRef: attemptRef } : {}) }, `fixture-pay-${reference}`);
}
