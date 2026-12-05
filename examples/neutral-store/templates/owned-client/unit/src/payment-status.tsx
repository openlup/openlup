import { useEffect, useRef, useState } from 'react';
import { storefrontAnchor } from '@openlup/platform/storefront';
import { sandboxOutcomeAttribute } from '@starter/shared/storefront-bindings';
import { createPaymentSubmission, simulatePayment, type PaymentReading, type Purchase, type SandboxOutcome } from './bindings';

const { action, state } = storefrontAnchor;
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

export function PaymentStatus({ reading, reference, read, startOver, onPay }: {
  reading: PaymentReading; reference: Purchase | null; read: () => Promise<void>;
  startOver?: () => Promise<void>; onPay?: () => void;
}) {
  const [working, setWorking] = useState(false);
  const [issue, setIssue] = useState('');
  const [sendPayment] = useState(createPaymentSubmission);
  const locked = useRef(false);
  const { status, result } = reading;
  const busy = working || reading.busy;
  const value = result?.ok && result.value !== null && typeof result.value === 'object' ? result.value : null;
  const attempt = value && 'attemptRef' in value && typeof value.attemptRef === 'string' ? value.attemptRef : null;
  const expired = value && 'status' in value && value.status === 'expired' || result?.ok === false && result.code === 'starter_recovery_expired';

  useEffect(() => {
    if (busy || status !== 'awaiting_authority') return;
    const timer = setTimeout(() => { void read(); }, 4_000);
    return () => clearTimeout(timer);
  }, [busy, read, reading, status]);

  async function pay(outcome?: SandboxOutcome) {
    if (locked.current || busy || !reference || (outcome && !attempt)) return;
    locked.current = true;
    setWorking(true);
    setIssue('');
    try {
      const answer = outcome && attempt ? await simulatePayment(reference, attempt, outcome)
        : await sendPayment(reference.token, attempt, status);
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
    <p role="status" aria-atomic="true" data-openlup-state={anchor}>{expired ? 'This payment link or order has expired.' : statusText[status]}</p>
    {issue && <p className="refusal" role="alert">{issue}</p>}
    {status === 'awaiting_payment' && reference && <button data-openlup-action={action.continue_payment}
      disabled={busy} onClick={() => void pay()}>Continue to payment</button>}
    {status === 'declined' && reference && attempt && <button data-openlup-action={action.retry_payment}
      disabled={busy} onClick={() => void pay()}>Retry payment</button>}
    {status === 'details_changed' && <>
      <button data-openlup-action={action.continue_payment} disabled={busy} onClick={() => void read()}>Continue with existing order</button>
      {startOver && <button data-openlup-action={action.start_over} disabled={busy} onClick={() => void startOver()}>Start over</button>}
    </>}
    {(status === 'awaiting_authority' || (status === 'unknown' && !expired)) &&
      <button disabled={busy} onClick={() => void read()}>Check status</button>}
    {status === 'awaiting_authority' && reference && attempt && <div className="sandbox-outcomes">
      {(Object.keys(outcomes) as SandboxOutcome[]).map(outcome => <button key={outcome} disabled={busy}
        {...{ [sandboxOutcomeAttribute]: outcome }} onClick={() => void pay(outcome)}>{outcomes[outcome]}</button>)}
    </div>}
  </section>;
}
