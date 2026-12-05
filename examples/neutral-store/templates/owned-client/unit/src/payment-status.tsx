import { useEffect, useRef, useState } from 'react';
import { attachPaymentElement, storefrontAnchor, type PaymentElementBinding, type PaymentElementView } from '@openlup/platform/storefront';
import { checkoutAnswerValue, sandboxOutcomeAttribute, type cardReturnMemory } from '@starter/shared/storefront-bindings';
import { createPaymentSubmission, simulatePayment, type PaymentReading, type Purchase, type SandboxOutcome } from './bindings';

const { action, state } = storefrontAnchor;
const cardReadWindowMs = 60_000;
const elementState = {
  unavailable: state.payment_form_unavailable, loading: state.payment_form_loading,
  ready: state.payment_form_ready, load_failed: state.payment_form_failed,
} as const satisfies Record<PaymentElementView, string>;

const hostElement: PaymentElementBinding = {
  async mount(input) {
    const { paymentElement } = await import('openlup-store-payment-element');
    if (paymentElement) return paymentElement.mount(input);
    input.onView('unavailable');
    return { unmount() {} };
  },
};

function CardElement({ payload, continuation, onSubmitted }: {
  payload: string; continuation: Parameters<typeof attachPaymentElement>[0]; onSubmitted: () => void;
}) {
  const container = useRef<HTMLDivElement>(null);
  const onReturn = useRef(onSubmitted);
  useEffect(() => { onReturn.current = onSubmitted; }, [onSubmitted]);
  const [view, setView] = useState<PaymentElementView>('loading');
  const [failed, setFailed] = useState(false);
  const [revision, retry] = useState(0);
  useEffect(() => {
    const handle = attachPaymentElement(continuation, hostElement, {
      container: container.current!, payload, onView: setView,
      onSubmitted: () => onReturn.current(),
      classifyFailure: () => setFailed(true),
    });
    return () => handle.unmount();
  }, [continuation, payload, revision]);
  return <section aria-label="Card payment">
    <p role="status" data-openlup-state={elementState[view]}>{{
      unavailable: 'The card form is unavailable.', loading: 'Loading the card form…',
      ready: 'The card form is ready.', load_failed: 'The card form could not load.',
    }[view]}</p>
    <div ref={container} />
    {failed && <p role="alert">Confirmation failed. Check your card details and try again.</p>}
    {view === 'load_failed' && <button data-openlup-action={action.reload_payment_form}
      onClick={() => { setFailed(false); retry(value => value + 1); }}>Reload payment form</button>}
  </section>;
}

const statusText: Readonly<Record<string, string>> = {
  awaiting_payment: 'Your order is awaiting payment.',
  awaiting_authority: 'Waiting for payment confirmation…',
  declined: 'Payment declined.',
  paid: 'Payment received.',
  paid_pending_activation: 'Payment received. Activation is pending.',
  closed: 'This order is closed.',
  refused: 'The order was refused. Review your details before trying again.',
  unknown: 'We could not confirm the order status. Check again before trying to pay.',
  details_changed: 'Your details changed. Check the existing order before placing another.',
  storage_unavailable: 'Allow tab storage before placing your order.',
};
const outcomes = { captured: 'Settle payment', refused: 'Decline payment', expired: 'Expire payment',
  indeterminate: 'Leave payment pending' } as const satisfies Record<SandboxOutcome, string>;

export function PaymentStatus({ reading, reference, read, startOver, onPay, continuation,
  sandboxPayments, resumeOnDemand, returned, recoveryToken }: {
  reading: PaymentReading; reference: Purchase | null; read: () => Promise<void>;
  startOver?: () => Promise<void>; onPay?: () => void; sandboxPayments?: boolean;
  continuation: Parameters<typeof attachPaymentElement>[0]; resumeOnDemand?: boolean;
  returned: ReturnType<typeof cardReturnMemory>; recoveryToken?: string;
}) {
  const [working, setWorking] = useState(false);
  const [issue, setIssue] = useState('');
  const [sendPayment] = useState(createPaymentSubmission);
  const locked = useRef(false);
  const [returnDeadline, setReturnDeadline] = useState(() => Date.now() + cardReadWindowMs);
  const { result } = reading;
  const busy = working || reading.busy;
  const value = checkoutAnswerValue(result);
  const attempt = value && 'attemptRef' in value && typeof value.attemptRef === 'string' ? value.attemptRef : null;
  const handoff = value && 'paymentHandoff' in value ? value.paymentHandoff : null;
  const card = handoff && typeof handoff === 'object' && 'kind' in handoff && handoff.kind === 'client-confirmed'
    && 'clientSecret' in handoff && typeof handoff.clientSecret === 'string'
    && 'attemptRef' in handoff && typeof handoff.attemptRef === 'string'
    ? { payload: handoff.clientSecret, attemptRef: handoff.attemptRef } : null;
  const submitted = Boolean(reference && returned.has(reference.orderRef, card?.attemptRef));
  const returning = submitted && ['idle', 'awaiting_payment', 'awaiting_authority', 'unknown'].includes(reading.status);
  const providerAction = value?.action;
  const redirect = providerAction && typeof providerAction === 'object' && 'kind' in providerAction
    && providerAction.kind === 'redirect' && 'url' in providerAction && typeof providerAction.url === 'string'
    && /^https?:\/\//iu.test(providerAction.url) ? providerAction.url : null;
  const canRecreate = value?.canRecreate === true && recoveryToken !== undefined;
  const recreated = value?.recreated === true;
  const status = returning ? 'awaiting_authority' : reading.status;
  const sandbox = !card && !submitted && !redirect && value?.paymentBlocked !== true
    && (value?.sandboxPayment === true || (!recreated && sandboxPayments === true));
  const cardPending = card && !submitted && value?.paymentBlocked !== true
    && ['awaiting_payment', 'awaiting_authority', 'declined'].includes(status);
  const redirectPending = redirect && !submitted && value?.paymentBlocked !== true
    && (['awaiting_payment', 'awaiting_authority'].includes(status) || (recreated && status === 'declined'));
  const expired = value && 'status' in value && value.status === 'expired' || result?.ok === false && result.code === 'starter_recovery_expired';

  useEffect(() => {
    if (busy || cardPending || status !== 'awaiting_authority' || (returning && Date.now() >= returnDeadline)) return;
    const timer = setTimeout(() => { void read(); }, returning ? 1_000 : 4_000);
    return () => clearTimeout(timer);
  }, [busy, cardPending, read, reading, returning, returnDeadline, status]);

  async function pay(outcome?: SandboxOutcome) {
    const token = canRecreate ? recoveryToken : reference?.token;
    if (!sandbox || locked.current || busy || !token || (outcome && (!attempt || !reference))) return;
    locked.current = true;
    setWorking(true);
    setIssue('');
    try {
      const answer = outcome && attempt && reference ? await simulatePayment(reference, attempt, outcome, recreated)
        : await sendPayment(token, attempt, status, canRecreate);
      if (!answer.ok) setIssue(answer.fix ?? answer.code);
      if (!outcome && answer.ok) onPay?.();
      // Payment acknowledgements trigger a read. The visible order status comes from the read.
      await read();
    } catch {
      setIssue('Payment status is unavailable. Try checking it again.');
    } finally {
      locked.current = false;
      setWorking(false);
    }
  }

  const anchor = Object.hasOwn(state, status) ? state[status as keyof typeof state] : undefined;
  return <section className="payment-status" aria-label="Payment status">
    {!cardPending && <p role="status" aria-atomic="true" data-openlup-state={anchor}>
      {expired ? 'This payment link or order has expired.' : statusText[status]}
    </p>}
    {issue && <p className="refusal" role="alert">{issue}</p>}
    {cardPending && <CardElement key={card.attemptRef} payload={card.payload} continuation={continuation}
      onSubmitted={() => {
        if (reference) returned.record(reference.orderRef, card.attemptRef);
        setReturnDeadline(Date.now() + cardReadWindowMs);
      }} />}
    {redirectPending && <a data-openlup-action={action.continue_payment} href={redirect}>Continue payment</a>}
    {resumeOnDemand && !returning && <button data-openlup-action={action.continue_payment} disabled={busy}
      onClick={() => void read()}>Continue with existing order</button>}
    {sandbox && (canRecreate || (status === 'awaiting_payment' && reference)) && <button data-openlup-action={action.continue_payment}
      disabled={busy} onClick={() => void pay()}>Continue to payment</button>}
    {!sandbox && !cardPending && !redirectPending && !submitted && (canRecreate || recreated)
      && <p className="refusal">Payment is unavailable here. Check your account for payment options.</p>}
    {sandbox && status === 'declined' && !recreated && reference && attempt && <button data-openlup-action={action.retry_payment}
      disabled={busy} onClick={() => void pay()}>Retry payment</button>}
    {status === 'details_changed' && <>
      <button data-openlup-action={action.continue_payment} disabled={busy} onClick={() => void read()}>Continue with existing order</button>
      {startOver && <button data-openlup-action={action.start_over} disabled={busy} onClick={() => void startOver()}>Start over</button>}
    </>}
    {!cardPending && (!resumeOnDemand || returning) && (status === 'awaiting_authority' || (status === 'unknown' && !expired) || (status === 'awaiting_payment' && !sandbox)) &&
      <button disabled={busy} onClick={() => void read()}>Check status</button>}
    {sandbox && status === 'awaiting_authority' && reference && attempt && <div className="sandbox-outcomes">
      {(Object.keys(outcomes) as SandboxOutcome[]).map(outcome => <button key={outcome} disabled={busy}
        {...{ [sandboxOutcomeAttribute]: outcome }} onClick={() => void pay(outcome)}>{outcomes[outcome]}</button>)}
    </div>}
  </section>;
}
