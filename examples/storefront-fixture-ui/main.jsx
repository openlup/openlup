import React, { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter, Link, Navigate, useLocation, useNavigate } from 'react-router';
import { storefrontAnchor } from '@openlup/platform/storefront';
import { action, createCheckout, reviewedPurchase, sendPayment } from './checkout.js';
import './styles.css';

const { action: actions, field, state } = storefrontAnchor;
const steps = ['Details', 'Review', 'Payment status'];
const paths = ['/checkout', '/checkout/review', '/checkout/status'];
const recoveryPaths = ['/account/complete-payment', '/konto/dokoncz-platnosc'];
const startFixture = '/api/fixtures/state/cart.with_selection';
const initialDetails = { email: '', firstName: '', lastName: '' };
const statusText = {
  idle: 'Checking for an existing order…',
  awaiting_payment: 'Your order is awaiting payment.',
  awaiting_authority: 'Waiting for payment confirmation…',
  declined: 'Payment declined.',
  paid: 'Payment received.',
  paid_pending_activation: 'Payment received. Activation is pending.',
  closed: 'This order is closed.',
};
const refusals = {
  starter_email_invalid: 'Enter a valid email address and review your order again.',
  starter_terms_required: 'Review and accept the current terms to place the order.',
  starter_quote_price_changed: 'The price changed. Review the updated total before placing your order.',
  starter_recovery_expired: 'This payment recovery link has expired.',
  starter_recovery_unavailable: 'This payment recovery link could not be opened.',
  starter_checkout_not_payable: 'This order is no longer payable.',
};
const refusalMessage = code => Object.hasOwn(refusals, code) ? refusals[code] : undefined;

function usePurchaseContinuation(controller) {
  return useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot);
}

function readSelection(search) {
  const params = new URLSearchParams(search);
  if (params.get('mode') !== 'one_time') return [];
  const lines = params.getAll('line').map(line => {
    const match = /^([^:]+):([1-9]\d?)$/.exec(line);
    return match && { sku: match[1], quantity: Number(match[2]) };
  });
  return lines.every(Boolean) && new Set(lines.map(line => line.sku)).size === lines.length ? lines : [];
}

function money(minor, currency) {
  const formatter = new Intl.NumberFormat(undefined, { style: 'currency', currency });
  return formatter.format(minor / 10 ** formatter.resolvedOptions().maximumFractionDigits);
}

function reviewTerms(quote) {
  return JSON.stringify([
    quote.lines.map(line => [line.sku, line.quantity, line.title ?? line.name, line.unitMinor, line.lineMinor]),
    quote.subtotalMinor, quote.discountMinor, quote.shippingMinor, quote.taxIncluded, quote.taxMinor,
    quote.totalMinor, quote.currency, quote.expectedTotal?.amountMinor, quote.expectedTotal?.currency,
  ]);
}

async function fetchReview(cart, buyer, termsRevision) {
  const quoted = await action('offer.validate', { cart });
  if (!quoted.ok) return null;
  const quote = quoted.value;
  const purchase = await reviewedPurchase({ cart, ...buyer, termsAccepted: true,
    termsRevision, expectedTotal: quote.expectedTotal });
  return { buyer, quote, purchase };
}

function Details({ details, setDetails, onReview, busy }) {
  const inputs = [
    { key: 'email', id: 'email', label: 'Email', type: 'email', autoComplete: 'email', anchor: field.email },
    { key: 'firstName', id: 'first-name', label: 'First name', autoComplete: 'given-name' },
    { key: 'lastName', id: 'last-name', label: 'Last name', autoComplete: 'family-name', anchor: field.last_name },
  ];
  return <form onSubmit={onReview}>
    <p className="intro">We’ll use these details for your order and receipt.</p>
    <div className="fields">
      {inputs.map(({ key, id, label, type, autoComplete, anchor }) => <label key={key} htmlFor={id}>
        {label}
        <input id={id} type={type ?? 'text'} autoComplete={autoComplete} data-openlup-field={anchor}
          value={details[key]} onChange={event => setDetails({ ...details, [key]: event.target.value })}
          required disabled={busy} />
      </label>)}
    </div>
    <button id="review-order" disabled={busy}>{busy ? 'Loading your total…' : 'Review order'}</button>
  </form>;
}

function Review({ review, consent, setConsent, detailsLocation, onPlace, busy }) {
  const { quote, buyer } = review;
  return <form onSubmit={onPlace}>
    <div className="summary">
      <h2>Contact</h2>
      <p>{buyer.firstName} {buyer.lastName}<br />{buyer.email}</p>
      <h2>Order summary</h2>
      <ul>
        {quote.lines.map(line => <li key={line.sku}>{line.quantity} × {line.title ?? line.name ?? line.sku}</li>)}
      </ul>
      <dl>
        <div><dt>Shipping</dt><dd>{money(quote.shippingMinor, quote.currency)}</dd></div>
        {quote.taxIncluded === false && quote.taxMinor !== undefined
          && <div><dt>Sales tax</dt><dd>{money(quote.taxMinor, quote.currency)}</dd></div>}
        <div className="total"><dt>Total</dt><dd>{money(quote.totalMinor, quote.currency)}</dd></div>
      </dl>
    </div>
    <label className="consent">
      <input type="checkbox" required data-openlup-field={field.terms_accepted}
        checked={consent} disabled={busy} onChange={event => setConsent(event.target.checked)} />
      I accept the store’s terms.
    </label>
    <div className="buttons">
      <button data-openlup-action={actions.place_order} disabled={!consent || busy}>Place order</button>
      <Link to={detailsLocation}>Edit details</Link>
    </div>
  </form>;
}

function PaymentStatus({ snapshot, controller, recovery, detailsLocation, onIssue }) {
  const [paying, setPaying] = useState(false);
  const paymentLock = useRef(false);
  const { status, result } = snapshot;
  const code = result?.ok === false ? result.code : null;
  const busy = paying || snapshot.busy;
  const expired = result?.value?.status === 'expired';
  const linkUnavailable = code === 'starter_recovery_expired' || code === 'starter_recovery_unavailable';
  const mayPay = status === 'awaiting_payment' || status === 'declined';
  const mayRead = !expired && !linkUnavailable && (status === 'awaiting_authority' || status === 'unknown' || status === 'details_changed');
  const empty = status === 'idle' && !snapshot.hasContinuation && !snapshot.busy;

  useEffect(() => {
    if (busy || status !== 'awaiting_authority') return;
    const timer = setTimeout(() => { void controller.resume(); }, 1_000);
    return () => clearTimeout(timer);
  }, [busy, controller, snapshot, status]);

  useEffect(() => {
    let notice = expired ? 'This order has expired.' : refusalMessage(code) ?? '';
    if (status === 'storage_unavailable') notice = 'Allow tab storage before placing your order.';
    if (status === 'details_changed') notice = 'Your details changed. Check the existing order before placing another.';
    if (status === 'unknown' && !notice) notice = 'We could not confirm the order status. Check again before trying to pay.';
    if (status === 'refused' && !notice) notice = 'The order was refused. Review your details before trying again.';
    onIssue(notice);
  }, [code, expired, status, onIssue]);

  async function pay() {
    if (paymentLock.current || controller.getSnapshot().busy) return;
    paymentLock.current = true;
    setPaying(true);
    onIssue('');
    try {
      const answer = await sendPayment(snapshot);
      if (!answer.ok) onIssue(refusalMessage(answer.code) ?? 'Payment was refused. Check your payment status.');
    } catch {
      onIssue('The payment response was unavailable. Check your payment status.');
    } finally {
      await controller.resume();
      paymentLock.current = false;
      setPaying(false);
    }
  }

  return <>
    <p className="payment-status" role="status" aria-live="polite" aria-atomic="true" data-openlup-state={state[status]}>
      {empty ? 'No order to check yet.' : statusText[status] ?? ''}
    </p>
    <div className="buttons">
      {status === 'awaiting_payment' && <button id="continue-payment" onClick={pay} disabled={busy}>Continue to payment</button>}
      {status === 'declined' && <button data-openlup-action={actions.retry_payment} onClick={pay} disabled={busy}>Retry payment</button>}
      {mayRead && <button className="secondary" onClick={() => void controller.resume()} disabled={busy}>Check status</button>}
      {!recovery && !mayPay && (empty || status === 'refused' || status === 'storage_unavailable') && <Link to={detailsLocation}>Back to details</Link>}
    </div>
  </>;
}

function Checkout({ recoveryToken }) {
  const { pathname, search } = useLocation();
  const navigate = useNavigate();
  const [controller] = useState(() => createCheckout(recoveryToken));
  const snapshot = usePurchaseContinuation(controller);
  const [details, setDetails] = useState(initialDetails);
  const [review, setReview] = useState(null);
  const [consent, setConsent] = useState(false);
  const [quoting, setQuoting] = useState(false);
  const [issue, setIssue] = useState('');
  const placing = useRef(false);
  const heading = useRef(null);
  const step = recoveryToken ? 2 : paths.indexOf(pathname);
  const lines = readSelection(search);
  const locationFor = path => ({ pathname: path, search });
  const title = steps[step] ?? 'Your cart';

  useEffect(() => {
    void controller.begin().then(({ snapshot }) => {
      if (snapshot.hasContinuation) return controller.resume();
    });
  }, [controller]);

  useEffect(() => {
    document.title = `${title} | Checkout`;
    heading.current?.focus();
    window.scrollTo(0, 0);
  }, [title]);

  async function prepareReview(event) {
    event.preventDefault();
    setQuoting(true);
    setIssue('');
    try {
      const buyer = { email: details.email.trim(), firstName: details.firstName.trim(), lastName: details.lastName.trim() };
      if (!buyer.firstName || !buyer.lastName) {
        setIssue('Enter your first and last name.');
        return;
      }
      const response = await fetch('/api/config', { signal: AbortSignal.timeout(10_000) });
      if (!response.ok) throw new Error('Store configuration unavailable');
      const { config } = await response.json();
      const cart = { schemaVersion: 1, configuration: config.id, mode: 'one_time', lines };
      const next = await fetchReview(cart, buyer, config.legal.revision);
      if (!next) {
        setIssue('This selection could not be quoted. Return to the cart and check your items.');
        return;
      }
      setReview(next);
      setConsent(false);
      navigate(locationFor(paths[1]));
    } catch {
      setIssue('The order total is unavailable. Try reviewing your order again.');
    } finally {
      setQuoting(false);
    }
  }

  async function placeOrder(event) {
    event.preventDefault();
    if (!consent || placing.current || controller.getSnapshot().busy) return;
    placing.current = true;
    setQuoting(true);
    setIssue('');
    try {
      if (review.quote.taxIncluded === false) {
        const { cart, termsRevision } = review.purchase.body;
        const next = await fetchReview(cart, review.buyer, termsRevision);
        if (window.location.pathname !== pathname || window.location.search !== search) return;
        if (!next) throw new Error('Review quote unavailable');
        if (reviewTerms(next.quote) !== reviewTerms(review.quote)) {
          setReview(next);
          setConsent(false);
          setIssue(refusals.starter_quote_price_changed);
          return;
        }
      }
      void controller.submit({ payload: review.purchase });
      navigate(locationFor(paths[2]), { replace: true });
    } catch {
      setConsent(false);
      setIssue('The order total is unavailable. Try reviewing your order again.');
    } finally {
      placing.current = false;
      setQuoting(false);
    }
  }

  if (step === 1 && !review) return <Navigate to={locationFor(paths[0])} replace />;

  return <main className="checkout">
    {step >= 0 && <ol className="steps" aria-label="Checkout steps">
      {steps.map((label, index) => <li key={label} aria-current={index === step ? 'step' : undefined}>{label}</li>)}
    </ol>}
    <section className="panel" aria-labelledby="page-title">
      <h1 id="page-title" ref={heading} tabIndex={-1}>{title}</h1>
      <p className="refusal" role="alert" aria-atomic="true">{issue}</p>
      {step < 0 && (lines.length > 0 ? <>
        <ul className="selection">{lines.map(line => <li key={line.sku}>{line.quantity} × {line.sku}</li>)}</ul>
        <Link className="primary" to={locationFor(paths[0])} data-openlup-action={actions.proceed_to_checkout}>Proceed to checkout</Link>
      </> : <a className="primary" href={startFixture}>Open the fixture cart</a>)}
      {step === 0 && (lines.length > 0
        ? <Details details={details} setDetails={setDetails} onReview={prepareReview} busy={quoting} />
        : <a href={startFixture}>Open the fixture cart</a>)}
      {step === 0 && snapshot.hasContinuation && <p><Link to={locationFor(paths[2])}>Check existing order</Link></p>}
      {step === 1 && <Review review={review} consent={consent} setConsent={setConsent} onPlace={placeOrder}
        detailsLocation={locationFor(paths[0])} busy={quoting || snapshot.busy} />}
      {step === 2 && <PaymentStatus snapshot={snapshot} controller={controller} recovery={Boolean(recoveryToken)}
        detailsLocation={locationFor(paths[0])} onIssue={setIssue} />}
    </section>
  </main>;
}

function App() {
  const { pathname, search } = useLocation();
  const token = recoveryPaths.includes(pathname) ? new URLSearchParams(search).get('token') : null;
  return <Checkout key={token ?? 'checkout'} recoveryToken={token} />;
}

createRoot(document.getElementById('root')).render(<BrowserRouter><App /></BrowserRouter>);
