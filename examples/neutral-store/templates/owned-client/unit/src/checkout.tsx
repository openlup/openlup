import { useEffect, useRef, useState, type ReactNode } from 'react';
import { storefrontAnchor } from '@openlup/platform/storefront';
import { continuePaymentTarget, continuationMessage } from '@starter/shared/checkout-browser';
import type {
  AnswerLines, CheckoutContinuationText, CheckoutFlow, PanelStatus, ReviewBuyer, ReviewSnapshot,
} from '@starter/shared/checkout-flow';
import { createBrowserCart } from '@starter/shared/cart-draft';
import { parseSelectionEntry } from '@starter/shared/selection-entry';
import { routes } from '@starter/shared/routes';
import type { StoreConfig } from '@starter/shared/config';
import type { Locale } from '@starter/shared/locales';
import { createCheckoutFlow } from './bindings';
import { useCheckoutFlow, usePresentedReview } from './use-snapshot';
import { CardPayment, Output, Refusal, StateLine, displayAmount, formatOrderStatus, shortOrderRef, usePaymentRegionFocus } from './payment-status';

type Cart = NonNullable<ReturnType<typeof readCart>>;
const { action, attribute, field, value: valueAnchor } = storefrontAnchor;
const reviewCopy = {
  loading: 'Checking your total…',
  refresh: 'The total changed. Review it and accept the terms again.',
  unavailable: 'A total is unavailable. Check your cart and details, then try again.',
  second: 'Next delivery',
};

function readCart(config: StoreConfig) {
  const selection = parseSelectionEntry(config, new URLSearchParams(location.search));
  if (selection.kind === 'read') return selection.candidate;
  if (selection.kind === 'refused') return null;
  const draft = createBrowserCart(config, () => undefined, () => undefined);
  try { return draft.get(); } finally { draft.close(); }
}

function buyerFields(config: StoreConfig) {
  const limits = config.purchase.inputLimits;
  const region = config.market.country === 'US' || config.purchase.taxBasis === 'tax_exclusive';
  return [
    { name: 'email', label: 'Email', type: 'email', autoComplete: 'email', anchor: field.email, maxLength: limits.email },
    { name: 'firstName', label: 'First name', autoComplete: 'given-name', anchor: field.first_name, maxLength: limits.name },
    { name: 'lastName', label: 'Last name', autoComplete: 'family-name', anchor: field.last_name, maxLength: limits.name },
    { name: 'phone', label: 'Phone', type: 'tel', autoComplete: 'tel', anchor: field.phone, maxLength: limits.phone },
    { name: 'line1', label: 'Address', autoComplete: 'address-line1', anchor: field.address_line1, maxLength: limits.text },
    { name: 'line2', label: 'Address line 2', autoComplete: 'address-line2', anchor: field.address_line2, maxLength: limits.text, optional: true },
    { name: 'city', label: 'City', autoComplete: 'address-level2', anchor: field.city, maxLength: limits.text },
    ...(region ? [{ name: 'subdivisionCode', label: 'State or region', autoComplete: 'address-level1', anchor: field.address_region,
      maxLength: 16, pattern: '^[A-Z0-9-]{1,16}$', optional: config.market.country !== 'US' }] : []),
    { name: 'postalCode', label: 'Postal code', autoComplete: 'postal-code', anchor: field.postal_code, maxLength: limits.postalCode },
  ] as const;
}

/** The buyer's details as the form holds them; the flow trims and orders them. */
function readBuyer(form: HTMLFormElement): ReviewBuyer {
  const value = (name: string) => {
    const control = form.elements.namedItem(name);
    return control instanceof HTMLInputElement ? control.value : '';
  };
  return { firstName: value('firstName'), lastName: value('lastName'), email: value('email'), phone: value('phone'),
    line1: value('line1'), line2: value('line2'), city: value('city'),
    ...(form.elements.namedItem('subdivisionCode') ? { subdivisionCode: value('subdivisionCode') } : {}), postalCode: value('postalCode') };
}

function lineProductLabel(products: StoreConfig['offer']['products'], sku: string, locale: Locale): string {
  const matched = products.find(item => item.sku === sku);
  return matched ? matched.name[locale] : 'Selected item';
}

function Summary({ quote, products, locale }: {
  quote: NonNullable<ReviewSnapshot['quote']>; products: StoreConfig['offer']['products']; locale: Locale;
}) {
  const money = (minor: number) => displayAmount(minor, quote.currency, locale);
  return <section className="summary" aria-label="Order summary">
    <h2>Order summary</h2>
    <ul>{quote.lines.map(line => <li key={line.sku}>{line.quantity} × {lineProductLabel(products, line.sku, locale)}</li>)}</ul>
    <dl>
      <div data-quote-shipping=""><dt>Shipping</dt><dd>{money(quote.shippingMinor)}</dd></div>
      {quote.taxMinor !== undefined && <div {...{ [attribute.value]: valueAnchor.tax_amount }}><dt>{quote.taxIncluded === false ? 'Tax' : 'Tax included'}</dt><dd>{money(quote.taxMinor)}</dd></div>}
      <div className="payable-total" {...{ [attribute.value]: valueAnchor.payable_total }}><dt>Total</dt><dd>{money(quote.totalMinor)}</dd></div>
      {typeof quote.secondTotalMinor === 'number' && <div {...{ [attribute.value]: valueAnchor.recurring_total }}><dt>{reviewCopy.second}</dt><dd>{money(quote.secondTotalMinor)}</dd></div>}
    </dl>
  </section>;
}

/** The review the flow presents: loading, a refresh request, a refusal, a display-only estimate or a payable total. */
function Review({ review, products, locale }: { review: ReviewSnapshot; products: StoreConfig['offer']['products']; locale: Locale }) {
  const copy = reviewCopy;
  let shown: ReactNode = null;
  switch (review.kind) {
    case 'loading': shown = <p>{copy.loading}</p>; break;
    case 'refresh_required': shown = <p>{copy.refresh}</p>; break;
    case 'unavailable': shown = <p data-refusal-code={review.code}>{copy.unavailable}</p>; break;
    case 'estimate': shown = <>{review.quote && <Summary quote={review.quote} products={products} locale={locale} />}
      <p>Checkout requires the installed store host.</p></>; break;
    case 'ready': shown = review.quote && <Summary quote={review.quote} products={products} locale={locale} />; break;
    case 'idle': break;
  }
  return <div aria-live="polite" data-checkout-quote-summary="">{shown}{review.notice && <p>{copy.refresh}</p>}</div>;
}

/** An order answer: its texts, the order's own total and tax, then the way to pay it. */
function OrderLines({ lines, withLink, text, locale, link = {} }: {
  lines: AnswerLines; withLink: boolean; text: (key: CheckoutContinuationText) => string; locale: Locale;
  /** The payment link's anchor attributes: the continue-payment action when this link carries it. */
  link?: Record<string, string>;
}) {
  if (lines.uncertain || (lines.code && !lines.order && !lines.text && !lines.copy)) {
    return <Refusal code={lines.code ?? 'starter_response_invalid'} text={lines.text ? text(lines.text) : undefined} />;
  }
  const order = lines.order;
  return <div className="continuation-answer" data-refusal-code={lines.code}>
    {lines.copy && <p>{lines.copy === 'recoveryPaid' ? 'Payment received.' : 'This order was cancelled.'}</p>}
    {lines.text && <p>{text(lines.text)}</p>}
    {order?.orderRef !== undefined && <>
      <p data-order-ref="" data-full-order-ref={order.orderRef} title={order.orderRef}>{shortOrderRef(order.orderRef)}</p>
      {order.status !== undefined && <p>{formatOrderStatus(order.status)}</p>}
      {order.total && order.tax && <p data-order-tax="">Sales tax {displayAmount(order.tax.amountMinor, order.tax.currency, locale)}</p>}
      {order.total && <p data-order-total="">{displayAmount(order.total.amountMinor, order.total.currency, locale)}</p>}
      {withLink && <a className="button-link" href={routes.completion[locale]} {...link}>Complete payment</a>}
    </>}
  </div>;
}

const showsLink = (status: PanelStatus) => status.kind === 'answer' && status.withLink && status.lines.order?.orderRef !== undefined
  && !status.lines.uncertain && !(status.lines.code && !status.lines.order && !status.lines.text && !status.lines.copy);

function CheckoutForm({ config, locale, cart, sandboxPayments }: { config: StoreConfig; locale: Locale; cart: Cart; sandboxPayments: boolean }) {
  const form = useRef<HTMLFormElement>(null);
  const consent = useRef<HTMLInputElement>(null);
  const panel = useRef<HTMLElement>(null);
  const paymentRegion = useRef<HTMLDivElement>(null);
  const paymentHeading = useRef<HTMLHeadingElement>(null);
  const [flow, snapshot] = useCheckoutFlow(() => createCheckoutFlow({
    config, locale, money: minor => displayAmount(minor, config.market.currency, locale),
    cancelPath: `${routes.account[locale]}#subscriptions`, entry: { kind: 'checkout', mode: cart.mode }, sandboxPayments,
    // Sandbox outcome controls follow the host's answer as well as the configuration; a replacement follows only the answer.
    sandboxEligibility: 'answer',
    readConsent: () => consent.current?.checked === true,
  }));
  const text = (key: CheckoutContinuationText) => continuationMessage(key, locale, config.purchase.attemptLimits.windowMs);
  const { review } = snapshot;

  useEffect(() => listen(flow, form.current!, consent, cart), [cart, flow]);
  usePresentedReview(flow, review, consent);
  useEffect(() => {
    if (review.kind !== 'ready' || !review.quote) return;
    try {
      const raw = sessionStorage.getItem('openlup.cartConsent');
      if (!raw) return;
      sessionStorage.removeItem('openlup.cartConsent');
      const parsed = JSON.parse(raw) as {
        cartKey?: string;
        locale?: string;
        currency?: string;
        totalFormatted?: string;
        taxFormatted?: string | null;
        taxBasis?: string;
        recurringFormatted?: string | null;
        termsRevision?: string;
        validUntil?: string;
      };
      const expectedKey = JSON.stringify({
        configuration: cart.configuration,
        mode: cart.mode,
        cadenceDays: cart.cadenceDays,
        lines: cart.lines,
      });
      if (parsed.cartKey !== expectedKey || parsed.locale !== locale) return;
      if (parsed.currency !== review.quote.currency) return;
      if (parsed.totalFormatted !== displayAmount(review.quote.totalMinor, review.quote.currency, locale)) return;
      const expectedTaxFormatted = review.quote.taxMinor !== undefined
        ? displayAmount(review.quote.taxMinor, review.quote.currency, locale)
        : null;
      if (parsed.taxFormatted !== expectedTaxFormatted) return;
      const expectedTaxBasis = review.quote.taxIncluded === false ? 'tax_exclusive' : 'tax_inclusive';
      if (parsed.taxBasis !== expectedTaxBasis) return;
      const expectedRecurringFormatted = typeof review.quote.secondTotalMinor === 'number'
        ? displayAmount(review.quote.secondTotalMinor, review.quote.currency, locale)
        : null;
      if (parsed.recurringFormatted !== expectedRecurringFormatted) return;
      if (typeof parsed.termsRevision !== 'string' || parsed.termsRevision === '' || parsed.termsRevision !== config.legal.revision) return;
      if (typeof parsed.validUntil !== 'string' || parsed.validUntil === '') return;
      const validTime = Date.parse(parsed.validUntil);
      if (!Number.isFinite(validTime) || validTime <= Date.now()) return;
      if (consent.current) consent.current.checked = true;
      flow.setConsent(review.revision, true);
    } catch {
      // Ignore invalid or inaccessible session storage state.
    }
  }, [cart, config.legal.revision, flow, locale, review.kind, review.quote, review.revision]);
  const view = snapshot.checkout;
  const focus = view?.panel.focus ?? 0;
  useEffect(() => { if (focus > 0) panel.current?.focus(); }, [focus]);
  const hasPaymentStatus = Boolean(view && !view.links.hidden && view.links.content.kind !== 'none');
  usePaymentRegionFocus(paymentRegion, paymentHeading, hasPaymentStatus,
    `${snapshot.paymentView}:${view?.links.content.kind ?? 'none'}`);
  if (!view) return null;

  const { choices, separate } = snapshot.continuation;
  const content = view.links.content;
  // At most one visible element carries the continue-payment action: the payment link when one is shown, else resume.
  const carrier = continuePaymentTarget({
    hasPanelLink: view.panel.shown && showsLink(view.panel.status),
    hasBodyLink: content.kind === 'link',
    hasResume: view.panel.shown && choices !== 'none',
  });
  const continueOn = (place: typeof carrier) => carrier === place ? { [attribute.action]: action.continue_payment } : {};
  const status = view.panel.status;
  const fields = buyerFields(config);
  return <>
    {view.storageNotice !== 'none' && <div>
      <p className="notice" data-storage-notice="" data-refusal-code={view.storageNotice}>{text(view.storageNotice)}</p>
      {view.storageNotice !== 'starter_checkout_storage_unreadable' && <div className="actions">
        <button type="button" className="secondary" disabled={view.controlsBusy} onClick={() => flow.resetCheckout()}>Start a new checkout</button>
      </div>}
    </div>}
    <div className="checkout-layout">
      <form ref={form} className="action-form" aria-busy={view.formBusy || undefined} onSubmit={event => {
        event.preventDefault();
        const target = event.currentTarget;
        const submit = target.querySelector<HTMLButtonElement>('button[type="submit"]');
        if (!submit || submit.disabled || review.previewOnly || !target.reportValidity()) return;
        void flow.updateReview({ cart, buyer: readBuyer(target) }, { refresh: false });
        void flow.placeOrder();
      }}>
        <div className="fields">
          {fields.map(input => <label key={input.name}>
            {input.label}
            <input name={input.name} type={'type' in input ? input.type : 'text'} autoComplete={input.autoComplete}
              maxLength={input.maxLength} {...('pattern' in input ? { pattern: input.pattern } : {})}
              {...{ [attribute.field]: input.anchor }} required={!('optional' in input) || !input.optional} />
          </label>)}
        </div>
        {/* Present the reviewed total and tax breakdown before recurring disclosure, consent, and submission in DOM and visual order. */}
        {content.kind !== 'card' && <Review review={review} products={config.offer.products} locale={locale} />}
        {review.kind === 'ready' && review.disclosure && <section aria-label="Subscription renewal terms" data-rosca-disclosure=""
          data-disclosure-version={review.disclosure.disclosureVersion} data-disclosure-bytes={review.disclosure.byteLength}
          data-pricing-mode={review.disclosure.pricingMode}>
          <h2>Subscription renewal terms</h2>
          <p data-rosca-disclosure-text="">{review.disclosure.renderedDisclosure}</p>
        </section>}
        <label className="consent" hidden={review.previewOnly}>
          <input ref={consent} type="checkbox" name="termsAccepted" {...{ [attribute.field]: field.terms_accepted }} />
          I accept the <a href={routes.terms[locale]}>store’s terms</a>.
        </label>
        <div className="actions">
          {/* A stale review leaves Place order enabled: placing reads a fresh review, which the buyer accepts again. */}
          <button type="submit" data-openlup-action={action.place_order}
            disabled={view.submitDisabled || !review.previewOnly && !review.canPlaceOrder && review.kind !== 'refresh_required'}
            aria-disabled={review.previewOnly ? 'true' : undefined}>Place order</button>
        </div>
        <div className="action-result" role="status" aria-live="polite">
          <Output output={view.output} text={text} answer={lines => <OrderLines lines={lines} withLink={false} text={text} locale={locale} />} />
        </div>
      </form>
    </div>
    <StateLine anchor={view.stateAnchor} locale={locale} />
    <div ref={paymentRegion} aria-live="polite" data-payment-element-host="" hidden={!hasPaymentStatus}>
      <h2 ref={paymentHeading} tabIndex={-1}>Payment status</h2>
      {content.kind === 'link' && <a className="button-link" href={routes.completion[locale]} {...continueOn('link')}>Complete payment</a>}
      {content.kind === 'answer' && <OrderLines lines={content.lines} withLink={false} text={text} locale={locale} />}
      {content.kind === 'card' && <CardPayment key={content.card.id} card={content.card} locale={locale} />}
    </div>
    {view.panel.shown && <section ref={panel} className="panel" tabIndex={-1} aria-label={text('heading')}
      aria-busy={view.controlsBusy || undefined} data-checkout-continuation="">
      <h2>{text('heading')}</h2>
      <p>{text('intro')}</p>
      {choices !== 'none' && <div className="actions">
        <button type="button" disabled={view.controlsBusy} {...continueOn('resume')} onClick={() => void flow.resume()}>{text('resume')}</button>
        {choices === 'both' && <button type="button" className="secondary" disabled={view.controlsBusy}
          {...{ [attribute.action]: action.start_over }} onClick={() => void flow.startOver()}>{text('abandon')}</button>}
      </div>}
      {choices === 'both' && <p className="small">{text('abandonDetail')}</p>}
      {separate && <>
        <button type="button" className="secondary" disabled={view.controlsBusy} onClick={() => void flow.startDifferent()}>{text('different')}</button>
        <p className="small">{text(separate === 'check' ? 'abandonDetail' : 'differentDetail')}</p>
      </>}
      <div role="status" aria-live="polite">
        {status.kind === 'loading' && <p>Loading…</p>}
        {status.kind === 'different_started' && <p>{text('differentStarted')}</p>}
        {status.kind === 'cancelled' && <p>This order was cancelled.</p>}
        {status.kind === 'answer' && <OrderLines lines={status.lines} withLink={status.withLink} text={text} locale={locale}
          link={continueOn('panel')} />}
      </div>
    </section>}
  </>;
}

/**
 * Buyer input goes to the flow: typing records it, and a complete form asks for a review once typing pauses or a field
 * is left. Details already reviewed, or being reviewed, are not reviewed again, so leaving a field does not withdraw
 * assent given meanwhile. The consent control records assent for the review on screen.
 */
function listen(flow: CheckoutFlow, form: HTMLFormElement, consent: { current: HTMLInputElement | null }, cart: Cart) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let reviewed: string | undefined;
  const input = () => ({ cart, buyer: readBuyer(form) });
  const terms = (event: Event) => (event.target as HTMLInputElement | null)?.name === 'termsAccepted';
  const review = () => {
    clearTimeout(timer);
    timer = undefined;
    const next = input();
    const key = JSON.stringify(next);
    const current = ['ready', 'loading'].includes(flow.getSnapshot().review.kind) && key === reviewed;
    const refresh = form.checkValidity() && !current;
    if (refresh) reviewed = key;
    void flow.updateReview(next, refresh ? undefined : { refresh: false });
  };
  const typed = (event: Event) => {
    if (terms(event)) return;
    void flow.updateReview(input(), { refresh: false });
    clearTimeout(timer);
    timer = form.checkValidity() ? setTimeout(review, 250) : undefined;
  };
  const changed = (event: Event) => {
    if (terms(event)) flow.setConsent(flow.getSnapshot().review.revision, consent.current?.checked === true);
    else review();
  };
  form.addEventListener('input', typed);
  form.addEventListener('change', changed);
  if (form.checkValidity()) review();
  return () => {
    clearTimeout(timer);
    form.removeEventListener('input', typed);
    form.removeEventListener('change', changed);
  };
}

export function CheckoutView({ config, locale, sandboxPayments }: { config: StoreConfig; locale: Locale; sandboxPayments: boolean }) {
  const [cart] = useState(() => readCart(config));
  return <main className="checkout">
    <h1>Checkout</h1>
    {cart?.lines.length
      ? <CheckoutForm config={config} locale={locale} cart={cart} sandboxPayments={sandboxPayments} />
      : <p>Choose items in your <a href={routes.cart[locale]}>cart</a>.</p>}
  </main>;
}
