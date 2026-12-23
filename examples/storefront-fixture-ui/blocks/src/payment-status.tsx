import { useEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { attachPaymentElement, storefrontAnchor, type PaymentElementBinding, type PaymentElementView } from '@openlup/platform/storefront';
import { checkoutStateCopy, continuationMessage, paymentConfirmingCopy, purchaseSummary, receiptAccountPath } from '@starter/shared/checkout-browser';
import {
  sandboxOutcomeAttribute, type CardView, type CheckoutFlow, type FormOutput, type OrderAmount, type PaymentAction,
  type PaymentActionOutput, type PaymentMethodKey, type PaymentSnapshot, type SafeOrder, type SimulatedOutcome, type StateAnchor,
} from '@starter/shared/checkout-flow';
import { isPolish, routes } from '@starter/shared/routes';
import type { Locale } from '@starter/shared/locales';

const { action, attribute, state } = storefrontAnchor;

/** An amount in its own currency; the flow verifies every amount it hands to a view. */
export function displayAmount(minor: number, currency: string, locale: Locale): string {
  const formatter = new Intl.NumberFormat(locale, { style: 'currency', currency });
  return formatter.format(minor / 10 ** (formatter.resolvedOptions().maximumFractionDigits ?? 2));
}
const orderAmount = (amount: OrderAmount, locale: Locale) => displayAmount(amount.amountMinor, amount.currency, locale);

/** The one element that names the page's state, with visible text, so a reader that measures it sees it. */
export function StateLine({ anchor, locale }: { anchor: StateAnchor | null; locale: Locale }) {
  return <p role="status" {...(anchor ? { [attribute.state]: anchor } : {})}>{anchor ? checkoutStateCopy[anchor][locale] : ''}</p>;
}

const orderStatusLabels: Readonly<Record<string, string>> = {
  pending_payment: 'Waiting for payment',
  dispatched: 'Waiting for payment',
  requires_action: 'Waiting for payment',
  processing: 'Confirming payment',
  succeeded: 'Payment received',
  paid: 'Payment received',
  paid_pending_activation: 'Payment received; subscription activation in progress',
  cancelled: 'Cancelled',
  expired: 'Expired',
  refused: 'Payment declined',
  declined: 'Payment declined',
  failed: 'Payment declined',
  captured: 'Payment received',
  indeterminate: 'Waiting for payment confirmation',
};

export function shortOrderRef(orderRef: string): string {
  if (/^[0-9a-f]{32,}$/iu.test(orderRef)) return `${orderRef.slice(0, 8)}…${orderRef.slice(-4)}`;
  if (/^[0-9a-f]{8}-[0-9a-f-]{27}$/iu.test(orderRef)) return orderRef.slice(0, 8);
  return orderRef;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function hasAsciiControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function toSafeHttpUrl(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || hasAsciiControlChar(trimmed) || /^https?:\/\/\//iu.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
    return parsed.hostname ? parsed.href : null;
  } catch {
    return null;
  }
}

function refusalMessage(code: string, text?: string | undefined): string {
  if (isNonEmptyString(text)) return text;
  switch (code) {
    case 'starter_recovery_unavailable': return recoveryCopy.recoveryUnavailable;
    case 'starter_recovery_expired': return recoveryCopy.recoveryExpired;
    case 'starter_recovery_paid': return recoveryCopy.recoveryPaid;
    case 'host_binding_required': return 'Checkout is not active in this preview session. Reload from the store home page or open a preview state and try again.';
    case 'storefront_fixture_outcome_refused': return 'This simulated payment outcome is not available in the current scenario step.';
    default: return 'The request could not be completed. Please review and try again.';
  }
}

export function formatOrderStatus(rawStatus: string): string {
  return orderStatusLabels[rawStatus] ?? rawStatus.replaceAll('_', ' ');
}

/** Buyer-facing summary extracted from payment or action result details without raw JSON or internal tokens. */
function Details({ value }: { value: unknown }) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const orderRef = isNonEmptyString(record.orderRef) ? record.orderRef : undefined;
  const rawStatus = isNonEmptyString(record.status) ? record.status
    : isNonEmptyString(record.state) ? record.state : undefined;
  const statusLabel = rawStatus ? formatOrderStatus(rawStatus) : undefined;
  if (!orderRef && !statusLabel) return null;
  return <div className="details" data-payment-details="">
    {orderRef && <p>Order reference: <span data-order-ref="" data-full-order-ref={orderRef} title={orderRef}>{shortOrderRef(orderRef)}</span></p>}
    {statusLabel && <p>Status: {statusLabel}</p>}
  </div>;
}

export function Refusal({ code, text }: { code: string; text?: string | undefined }) {
  return <div className="refusal" role="alert" data-refusal-code={code}>
    <strong>Not completed</strong>
    <p>{refusalMessage(code, text)}</p>
  </div>;
}

/** What a form shows below it: nothing, loading, a refusal or a result. Order answers render through `answer`. */
export function Output({ output, text, answer }: {
  output: FormOutput; text: (key: NonNullable<Extract<FormOutput, { kind: 'refusal' }>['text']>) => string;
  answer?: (lines: Extract<FormOutput, { kind: 'answer' }>['lines']) => ReactNode;
}) {
  switch (output.kind) {
    case 'none': return null;
    case 'loading': return <p>Loading…</p>;
    case 'refusal': return <Refusal code={output.code} text={output.text ? text(output.text) : output.explanation} />;
    case 'answer': return <>{answer?.(output.lines)}</>;
    case 'storage_refused': return <Refusal code={output.code} text={text(output.text)} />;
    case 'result': return <Details value={output.details} />;
  }
}

const elementState = {
  unavailable: state.payment_form_unavailable, loading: state.payment_form_loading,
  ready: state.payment_form_ready, load_failed: state.payment_form_failed,
} as const satisfies Record<PaymentElementView, StateAnchor>;

/**
 * The host card form for the flow's card. The frozen order total, and its tax when the order has one, are shown before
 * the form; a quote never substitutes for them. The provider's return goes straight to the card's `recordReturn`.
 */
export function CardPayment({ card, locale }: { card: CardView; locale: Locale }) {
  const container = useRef<HTMLDivElement>(null);
  const latest = useRef(card);
  latest.current = card;
  const [view, setView] = useState<PaymentElementView>('loading');
  const [failed, setFailed] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const [mounts, remount] = useState(0);
  const reloadFromKeyboard = useRef(false);
  const section = useRef<HTMLElement>(null);
  useEffect(() => {
    const { payload, recordReturn } = latest.current;
    const target = container.current;
    if (payload === null || !target || !latest.current.amount) return;
    let active = true;
    const binding: PaymentElementBinding = {
      async mount(input) {
        const { paymentElement } = await import('openlup-store-payment-element');
        if (!active) return { unmount() {} };
        if (!paymentElement || typeof paymentElement.mount !== 'function') {
          input.onView('unavailable');
          return { unmount() {} };
        }
        return await paymentElement.mount({ ...input, onResult(result) { if (active) input.onResult(result); } });
      },
    };
    const handle = attachPaymentElement({ recordReturn }, binding, {
      container: target, payload,
      onView: next => { if (active) setView(next); },
      onSubmitted: () => { if (active) setSubmitted(true); },
      classifyFailure: () => { if (active) setFailed(true); },
    });
    return () => { active = false; handle.unmount(); };
  }, [mounts]);

  useEffect(() => {
    if (!reloadFromKeyboard.current || submitted || view === 'loading') return;
    const node = section.current;
    if (!node) return;
    if (document.activeElement && document.activeElement !== document.body && document.activeElement !== document.documentElement
      && !node.contains(document.activeElement)) {
      reloadFromKeyboard.current = false;
      return;
    }
    if (view === 'ready') {
      reloadFromKeyboard.current = false;
      node.querySelector<HTMLElement>(`[data-openlup-action="${CSS.escape(action.submit_payment)}"]:not(:disabled)`)?.focus();
    } else if (view === 'unavailable' || view === 'load_failed') {
      reloadFromKeyboard.current = false;
      const heading = node.closest('section.payment-status, [data-payment-element-host]')?.parentElement?.querySelector<HTMLElement>('h1[tabindex="-1"], h2[tabindex="-1"]');
      heading?.focus();
    }
  }, [view, submitted]);

  if (!card.amount) {
    return <section ref={section} aria-label="Card payment" data-card-payment-element="">
      <p role="status" {...{ [attribute.state]: state.payment_form_unavailable }}>
        The order total could not be confirmed, so the card form stays closed.
      </p>
    </section>;
  }
  const awaiting = submitted || card.payload === null;
  return <section ref={section} aria-label="Card payment" data-card-payment-element="">
    {card.tax && <p data-order-tax="">Sales tax {orderAmount(card.tax, locale)}</p>}
    <p data-card-payment-total="">Amount to pay {orderAmount(card.amount, locale)}</p>
    <div key={mounts} ref={container} data-payment-element-mount="" hidden={view === 'load_failed' || view === 'unavailable'} />
    <p role="status" data-payment-element-status="" {...(awaiting ? {} : { [attribute.state]: elementState[view] })}>
      {awaiting ? checkoutStateCopy.awaiting_authority[locale] : checkoutStateCopy[elementState[view]][locale]}
    </p>
    {failed && !awaiting && <p role="alert">Confirmation failed. Check your card details and try again.</p>}
    {view === 'load_failed' && !awaiting && <button type="button" data-openlup-action={action.reload_payment_form}
      onKeyDown={event => { if (event.key === 'Enter' || event.key === ' ') reloadFromKeyboard.current = true; }}
      onClick={() => { setFailed(false); setView('loading'); remount(value => value + 1); }}>Reload payment form</button>}
  </section>;
}

const recoveryCopy = {
  recoveryPaid: 'Payment received.',
  recoveryCancelled: 'This order was cancelled.',
  recoveryChanged: 'This order changed. Start a new checkout from your cart.',
  recoveryExpired: 'This payment link or order has expired.',
  recoveryUnavailable: 'This order cannot be paid here. Check your account for payment options.',
} as const;
const outcomeLabels = { captured: 'Settle payment', refused: 'Decline payment', expired: 'Expire payment',
  indeterminate: 'Leave payment pending' } as const satisfies Record<SimulatedOutcome, string>;
const actionLabels = { pay: 'Continue to payment', recreate: 'Continue to payment', retry_token: 'Retry payment',
  retry_card: 'Retry payment', retry_inline: 'Retry payment' } as const;
const methodLabels = { primary: 'Primary sandbox method', secondary: 'Secondary sandbox method' } as const satisfies Record<PaymentMethodKey, string>;

/** One payment command form: its fields, submit, reset and output. The flow chooses the operation, key and credential. */
function ActionForm({ label, anchor, outcome, methods, showReset = true, state: output, locale, send, reset, edit }: {
  label: string; anchor?: string | undefined; outcome?: SimulatedOutcome; methods?: readonly PaymentMethodKey[] | undefined;
  showReset?: boolean; state: PaymentActionOutput; locale: Locale; send(methodKey: PaymentMethodKey | undefined): void; reset(): void; edit(): void;
}) {
  const method = useRef<HTMLSelectElement>(null);
  return <form className="action-form" aria-busy={output.busy || undefined} onInput={edit} onChange={edit}
    onSubmit={event => {
      event.preventDefault();
      if (!output.busy) send(method.current?.value as PaymentMethodKey | undefined);
    }}>
    {methods && <label>Payment method <select ref={method} name="methodKey">
      {methods.map(key => <option key={key} value={key}>{methodLabels[key]}</option>)}
    </select></label>}
    <button type="submit" disabled={output.busy} {...(anchor ? { [attribute.action]: anchor } : {})}
      {...(outcome ? { [sandboxOutcomeAttribute]: outcome } : {})}>{label}</button>
    {showReset && <button type="button" className="secondary" disabled={output.busy} onClick={reset}>New attempt</button>}
    <div className="action-result" role="status" aria-live="polite">
      <Output output={output.output} text={key => continuationMessage(key, locale, 15 * 60_000)} />
    </div>
  </form>;
}

/** The controls of one payment action descriptor. */
export function ActionControls({ flow, item, locale }: { flow: CheckoutFlow; item: PaymentAction; locale: Locale }) {
  switch (item.kind) {
    case 'retry_inline_unavailable': return <Refusal code={item.code} />;
    case 'buyer_link':
      return <section data-buyer-link="" aria-label="Send the payment link to yourself">
        <p>Open this payment in your own browser: we can send you the link.</p>
        <p role="status">{item.status === 'sent' ? 'The payment link was sent.' : item.status === 'failed' ? 'The payment link could not be sent.' : ''}</p>
        <button type="button" disabled={item.busy}
          onClick={() => void flow.performPaymentAction({ id: item.id, kind: 'buyer_link' })}>{item.sent ? 'Send the link again' : 'Send the link'}</button>
      </section>;
    case 'simulate':
      return <div className="sandbox-outcomes">{item.outcomes.map(outcome => <ActionForm key={outcome} label={outcomeLabels[outcome]}
        outcome={outcome} showReset={false} state={item.states[outcome]} locale={locale}
        send={() => void flow.performPaymentAction({ id: item.id, kind: 'simulate', outcome })}
        reset={() => flow.forgetPaymentAction({ id: item.id, outcome })}
        edit={() => flow.editPaymentAction({ id: item.id, outcome })} />)}</div>;
    default: {
      const kind = item.kind;
      return <ActionForm label={actionLabels[kind]} anchor={item.anchor} methods={'methods' in item ? item.methods : undefined}
        state={item.state} locale={locale}
        send={methodKey => {
          if (kind === 'pay' || kind === 'retry_token' || kind === 'retry_inline') {
            if (methodKey) void flow.performPaymentAction({ id: item.id, kind, methodKey });
          } else void flow.performPaymentAction({ id: item.id, kind });
        }}
        reset={() => flow.forgetPaymentAction({ id: item.id })}
        edit={() => flow.editPaymentAction({ id: item.id })} />;
    }
  }
}

const Guidance = () => <section data-payment-guidance=""><h2>Need help paying?</h2>
  <p>The store kept your order. Try another payment method or contact the store.</p></section>;

/** Focuses a programmatically focusable region heading on entry and restores or recovers focus after async payment transitions. */
export function usePaymentRegionFocus(
  regionRef: RefObject<HTMLElement | null>,
  headingRef: RefObject<HTMLHeadingElement | null>,
  active: boolean,
  revisionKey: string,
): void {
  const wasActive = useRef(false);
  const lastControl = useRef<string | null>(null);
  const hadFocus = useRef(false);
  const reloadTriggered = useRef(false);

  useEffect(() => {
    const region = regionRef.current;
    if (!region) return;
    const descriptor = (target: Element): string | null => {
      const actionAttr = target.getAttribute('data-openlup-action');
      if (actionAttr) return `[data-openlup-action="${CSS.escape(actionAttr)}"]`;
      const outcomeAttr = target.getAttribute('data-openlup-outcome');
      if (outcomeAttr) return `[data-openlup-outcome="${CSS.escape(outcomeAttr)}"]`;
      return null;
    };
    const onFocusIn = (event: FocusEvent) => {
      const target = event.target instanceof Element ? event.target.closest('button, a, select, input') : null;
      if (target && region.contains(target)) {
        hadFocus.current = true;
        lastControl.current = descriptor(target);
      } else {
        hadFocus.current = false;
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.key === 'Enter' || event.key === ' ') && event.target instanceof Element
        && event.target.matches(`[data-openlup-action="${CSS.escape(action.reload_payment_form)}"]`)) {
        reloadTriggered.current = true;
      }
    };
    document.addEventListener('focusin', onFocusIn);
    region.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('focusin', onFocusIn);
      region.removeEventListener('keydown', onKeyDown);
    };
  }, [regionRef]);

  useEffect(() => {
    if (!active) { wasActive.current = false; return; }
    if (!wasActive.current) {
      wasActive.current = true;
      headingRef.current?.focus();
      return;
    }
    const region = regionRef.current;
    if (!region || !hadFocus.current) return;
    if (document.activeElement && document.activeElement !== document.body && document.activeElement !== document.documentElement) return;
    if (reloadTriggered.current) {
      const cardSubmit = region.querySelector<HTMLElement>(`[data-openlup-action="${CSS.escape(action.submit_payment)}"]:not(:disabled)`);
      if (cardSubmit) {
        reloadTriggered.current = false;
        cardSubmit.focus();
        return;
      }
    }
    if (lastControl.current) {
      const existing = region.querySelector<HTMLElement>(`${lastControl.current}:not(:disabled)`);
      if (existing) { existing.focus(); return; }
    }
    reloadTriggered.current = false;
    headingRef.current?.focus();
  }, [active, revisionKey, regionRef, headingRef]);
}

/** Order total rendered above a payable action; shows an unavailable notice when absent or mismatched in currency. */
function OrderTotal({ order, currency, locale, shown }: {
  order?: SafeOrder | undefined; currency?: string | undefined; locale: Locale; shown: boolean;
}) {
  if (!shown) return null;
  const usable = order?.total && (!currency || order.total.currency === currency) ? order.total : null;
  const nextCharge = order?.mode === 'subscription' && order.cadenceDays
    ? (isPolish(locale) ? `${order.cadenceDays} dni od płatności` : `${order.cadenceDays} days after payment`)
    : null;
  return <>
    {usable
      ? <p className="order-total" data-order-total="">Order total {orderAmount(usable, locale)}</p>
      : <p className="order-total muted" data-order-total-unavailable="">Order total unavailable</p>}
    {nextCharge && <p className="order-next-charge" data-order-next-charge="">
      {isPolish(locale) ? `Kolejne obciążenie: ${nextCharge}` : `Next charge: ${nextCharge}`}
    </p>}
  </>;
}

const payableActionKinds = new Set<PaymentAction['kind']>(['pay', 'recreate', 'retry_token', 'retry_card', 'retry_inline']);

/** The completion page's payment state; a card renders through `CardPayment`. */
export function PaymentState({ flow, payment, locale, currency }: {
  flow: CheckoutFlow; payment: Exclude<PaymentSnapshot, { view: 'card' }>; locale: Locale; currency?: string | undefined;
}) {
  const actions = (items: readonly PaymentAction[]) => items.map(item => <ActionControls key={item.id} flow={flow} item={item} locale={locale} />);
  switch (payment.kind) {
    case 'none': case 'loading': return <p>Loading…</p>;
    case 'awaiting_authority':
      return <>
        <OrderTotal order={payment.order} currency={currency} locale={locale} shown={Boolean(payment.order?.total)} />
        <Details value={{ orderRef: payment.order.orderRef }} />
        <p>Confirming your payment status.</p>
      </>;
    case 'paid': case 'paid_pending_activation': {
      const summary = purchaseSummary(payment.details, locale);
      const receiptPath = receiptAccountPath(payment.details, routes.account[locale]);
      return <>
        {payment.copy && <p>{recoveryCopy.recoveryPaid}</p>}
        <OrderTotal order={payment.order} currency={currency} locale={locale} shown={Boolean(payment.order?.total)} />
        <Details value={summary.details} />
        {receiptPath !== routes.account[locale] && <a href={receiptPath}>{isPolish(locale) ? 'Moje zamówienia' : 'My orders'}</a>}
        {summary.lines.map(line => <p key={line.key}>{line.text}</p>)}
      </>;
    }
    case 'closed':
      return <><p>{recoveryCopy[payment.copy]}</p><Details value={payment.details} />
        {payment.next === 'builder' && <a href={routes.builder[locale]}>Build a new order</a>}
        {payment.next === 'cart' && <a href={routes.cart[locale]} {...{ [attribute.action]: action.start_over }}>Back to your cart</a>}</>;
    case 'refused':
      return <div data-refusal-code={payment.code}>
        <p>{recoveryCopy[payment.copy]}</p><Details value={payment.details} />
        {payment.next === 'sign_in' && <a href={routes.auth[locale]}>Sign in</a>}
        {payment.next === 'builder' && <a href={routes.builder[locale]}>Build a new order</a>}
      </div>;
    case 'awaiting_payment': {
      const safeDestination = toSafeHttpUrl(payment.destination);
      const hasPayable = Boolean(safeDestination) || payment.actions.some(item => payableActionKinds.has(item.kind));
      // The provider's address is the buyer's continuation; a sandbox payment, where the host admits one, follows it.
      if (payment.view === 'redirect') return <>
        <OrderTotal order={payment.order} currency={currency} locale={locale} shown={hasPayable} />
        {safeDestination && <a className="button-link" {...{ [attribute.action]: action.continue_payment }} href={safeDestination}>Continue payment</a>}
        {actions(payment.actions)}
      </>;
      if (payment.view === 'recreate') return <>
        <OrderTotal order={payment.order} currency={currency} locale={locale} shown={hasPayable} />
        <Details value={payment.details} />{actions(payment.actions)}
      </>;
      return <><p className="notice">Sandbox payments only: no real money moves.</p><Details value={payment.details} />
        {payment.guidance && <Guidance />}<h2>Payment</h2>
        <OrderTotal order={payment.order} currency={currency} locale={locale} shown={hasPayable} />
        {actions(payment.actions)}</>;
    }
    case 'attempt': {
      const hasPayable = payment.actions.some(item => payableActionKinds.has(item.kind));
      if (payment.view === 'confirming') return <><p>{paymentConfirmingCopy[locale]}</p><Details value={payment.details} /></>;
      if (payment.view === 'recreated') return <>
        <OrderTotal order={payment.order} currency={currency} locale={locale} shown={hasPayable} />
        <Details value={payment.details} />{actions(payment.actions)}
      </>;
      return <><p className="notice">Sandbox payments only: no real money moves.</p><Details value={payment.details} />
        {payment.attempt.guidance && <Guidance />}
        <OrderTotal order={payment.order} currency={currency} locale={locale} shown={hasPayable} />
        {actions(payment.actions)}</>;
    }
  }
}
