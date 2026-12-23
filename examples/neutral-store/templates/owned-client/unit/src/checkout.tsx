import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { storefrontAnchor } from '@openlup/platform/storefront';
import { continuePaymentTarget, continuationMessage, receiptAccountPath } from '@starter/shared/checkout-browser';
import type {
  AnswerLines, CheckoutContinuationText, CheckoutEntryView, CheckoutFlow, CheckoutFlowSnapshot, PanelStatus, ReviewBuyer, ReviewSnapshot,
} from '@starter/shared/checkout-flow';
import type { StarterCatalogueItem } from '@starter/shared/catalogue-products';
import { Prop65Warnings } from './storefront-views';
import { createBrowserCart, lineCadence, lineProductLabel, quoteLineLabel, purchaseLabel, selectionCadence, selectionMode, supportsDiscountCode } from '@starter/shared/cart-draft';
import { decideSelectionEntry, selectionEntryCopy, withoutSelectionEntry } from '@starter/shared/selection-entry';
import { postalCodePattern, shortageText, validateCheckoutCart, type CheckoutSelection } from '@starter/shared/offer';
import { SelectionIssues } from './cart';
import { isPolish, routes } from '@starter/shared/routes';
import type { StoreConfig } from '@starter/shared/config';
import type { Locale } from '@starter/shared/locales';
import { createCheckoutFlow } from './bindings';
import { useCheckoutFlow, usePresentedReview } from './use-snapshot';
import { CardPayment, Output, Refusal, StateLine, displayAmount, formatOrderStatus, shortOrderRef, usePaymentRegionFocus } from './payment-status';

const { action, attribute, field, value: valueAnchor } = storefrontAnchor;
const reviewCopy = {
  loading: 'Checking your total…',
  refresh: 'The total changed. Review it and accept the terms again.',
  unavailable: 'A total is unavailable. Check your cart and details, then try again.',
  second: 'Renewal price',
};

function readCart(config: StoreConfig, products: readonly StarterCatalogueItem[], catalogueUnavailable = false) {
  const draft = createBrowserCart(config, () => undefined, () => products);
  try {
    const held = draft.get();
    const query = new URLSearchParams(location.search);
    const selection = decideSelectionEntry(config, {
      query, cart: held, products, catalogue: catalogueUnavailable ? 'unavailable' : 'ready',
    });
    if (selection.kind === 'refuse') {
      return { ...selection, shouldPersist: false, shouldCleanAddress: true };
    }
    if (selection.kind === 'ask') {
      const entry = new URLSearchParams([...query].filter(([key]) => ['mode', 'line', 'cadence'].includes(key)));
      return { kind: 'ask' as const, entry, shouldPersist: false, shouldCleanAddress: false };
    }
    return {
      kind: 'ready' as const,
      cart: selection.kind === 'apply' ? selection.cart : held,
      shouldPersist: selection.kind === 'apply',
      shouldCleanAddress: selection.kind === 'apply' || selection.kind === 'same',
    };
  } finally { draft.close(); }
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
    { name: 'postalCode', label: 'Postal code', autoComplete: 'postal-code', anchor: field.postal_code, maxLength: limits.postalCode, pattern: postalCodePattern(config) },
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
    ...(form.elements.namedItem('subdivisionCode') ? { subdivisionCode: value('subdivisionCode') } : {}), postalCode: value('postalCode'), promoCode: value('promoCode') };
}

function consentScopeKey(
  cart: CheckoutSelection,
  buyer: ReviewBuyer,
  quote: ReviewSnapshot['quote'],
  disclosure: ReviewSnapshot['disclosure'],
): string {
  return JSON.stringify({
    cart,
    buyer,
    quote: quote ? {
      totalMinor: quote.totalMinor,
      secondTotalMinor: quote.secondTotalMinor ?? null,
      taxMinor: quote.taxMinor ?? null,
      shippingMinor: quote.shippingMinor,
      currency: quote.currency,
    } : null,
    disclosure: disclosure ? {
      disclosureVersion: disclosure.disclosureVersion,
      renderedDisclosure: disclosure.renderedDisclosure,
    } : null,
  });
}

function Summary({ quote, products, locale, cadenceDays }: {
  quote: NonNullable<ReviewSnapshot['quote']>; products: readonly StarterCatalogueItem[]; locale: Locale; cadenceDays: number | null;
}) {
  const money = (minor: number) => displayAmount(minor, quote.currency, locale);
  const pl = isPolish(locale);
  const schedule = quote.renewalSchedule;
  const plan = quote.purchaseSelection?.subscription;
  const next = schedule?.nextTotalMinor ?? quote.secondTotalMinor;
  const regular = schedule?.changesAfterSecond;
  const taxNote = quote.taxIncluded === false ? (pl ? ' + podatek' : ' + tax') : '';
  const skus = new Set(quote.lines.map(line => line.sku));
  return <section className="summary" aria-label={pl ? 'Podsumowanie zamówienia' : 'Order summary'}>
    <h2>{pl ? 'Podsumowanie zamówienia' : 'Order summary'}</h2>
    <Prop65Warnings products={products.filter(product => skus.has(product.sku))} locale={locale} />
    <ul>{quote.lines.map(line => <li key={line.lineKey ?? line.sku} data-line-key={line.lineKey} data-purchase-mode={line.mode}>
      {line.quantity} × {quoteLineLabel(products, quote.purchaseSelection, line, locale)}{line.mode && ` — ${purchaseLabel(line.mode, locale,
        plan?.groups && lineCadence(plan, line.bundleLineKey ?? line.lineKey!))} · ${money(line.lineMinor)}`}
    </li>)}</ul>
    <dl>
      {quote.discountMinor > 0 && <div data-quote-discount=""><dt>{pl ? 'Rabat' : 'Discount'}</dt><dd>-{money(quote.discountMinor)}</dd></div>}
      <div data-quote-shipping=""><dt>{pl ? 'Dostawa' : 'Shipping'}</dt><dd>{money(quote.shippingMinor)}</dd></div>
      {quote.taxMinor !== undefined && <div {...{ [attribute.value]: valueAnchor.tax_amount }}><dt>{quote.taxIncluded === false ? (pl ? 'Podatek' : 'Tax') : (pl ? 'Podatek w cenie' : 'Tax included')}</dt><dd>{money(quote.taxMinor)}</dd></div>}
      {quote.taxMinor === undefined && quote.taxIncluded === false && <div data-tax-pending-address=""><dt>{pl ? 'Podatek' : 'Tax'}</dt><dd>{pl ? 'Po podaniu adresu' : 'Calculated after address'}</dd></div>}
      <div className="payable-total" {...{ [attribute.value]: valueAnchor.payable_total }}><dt>{pl ? 'Razem' : 'Total'}</dt><dd>{money(quote.totalMinor)}</dd></div>
      {!schedule?.groups && typeof next === 'number' && <div {...{ [attribute.value]: valueAnchor.recurring_total }}>
        <dt>{pl ? 'Kwota odnowienia' : reviewCopy.second}</dt><dd>{money(next)}{taxNote}</dd></div>}
      {!schedule?.groups && cadenceDays && <div data-next-charge-date=""><dt>{pl ? 'Kolejne obciążenie' : 'Next charge'}</dt>
        <dd>{pl ? `${cadenceDays} dni od płatności` : `${cadenceDays} days after payment`}</dd></div>}
      {regular && <div data-regular-charge=""><dt>{pl ? 'Od trzeciej dostawy' : 'From delivery 3'}</dt>
        <dd>{money(schedule.regularTotalMinor)}{taxNote}</dd></div>}
    </dl>
    {quote.stock?.map(({ sku, available }) => <p key={sku} className="refusal" data-stock-shortage={sku}>
      {lineProductLabel(products, sku, locale)}: {shortageText(available, products.find(item => item.sku === sku)?.minQuantity ?? 1, locale)}{' '}
      <a href={routes.cart[locale]}>{pl ? 'Zmień koszyk' : 'Change your cart'}</a>
    </p>)}
    {quote.oneTimeSubtotalMinor !== undefined && <p data-one-time-subtotal="">{pl
      ? `Przy zakupie jednorazowym te produkty kosztują ${money(quote.oneTimeSubtotalMinor)} przed rabatami i doliczeniem dostawy.`
      : `A one-time purchase of these items costs ${money(quote.oneTimeSubtotalMinor)} before shipping and promotions.`}</p>}
  </section>;
}

/** The review the flow presents: loading, a refresh request, a refusal, a display-only estimate or a payable total. */
function Review({ review, displayQuote, products, locale, cadenceDays }: {
  review: ReviewSnapshot; displayQuote?: ReviewSnapshot['quote']; products: readonly StarterCatalogueItem[]; locale: Locale; cadenceDays: number | null;
}) {
  const copy = reviewCopy;
  let shown: ReactNode = null;
  switch (review.kind) {
    case 'loading': shown = <>{displayQuote && <Summary quote={displayQuote} products={products} locale={locale} cadenceDays={cadenceDays} />}<p>{copy.loading}</p></>; break;
    case 'refresh_required': shown = <p>{copy.refresh}</p>; break;
    case 'unavailable': shown = <p data-refusal-code={review.code}>{review.code === 'starter_promotion_codes_unsupported'
          ? (isPolish(locale) ? 'Kod nie działa w tym koszyku. Zmień go lub usuń.' : 'This code does not apply to your cart. Change or remove it.')
          : review.explanation ?? copy.unavailable}</p>; break;
    case 'estimate': shown = <>{review.quote && <Summary quote={review.quote} products={products} locale={locale} cadenceDays={cadenceDays} />}
      <p>Checkout requires the installed store host.</p></>; break;
    case 'ready': shown = review.quote && <Summary quote={review.quote} products={products} locale={locale} cadenceDays={cadenceDays} />; break;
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
      {!withLink && (lines.copy === 'recoveryPaid' || order.status === 'paid') &&
        <a href={receiptAccountPath(order, routes.account[locale])}>{isPolish(locale) ? 'Moje zamówienia' : 'My orders'}</a>}
      {withLink && <a className="button-link" href={routes.completion[locale]} {...link}>Complete payment</a>}
    </>}
  </div>;
}

const showsLink = (status: PanelStatus) => status.kind === 'answer' && status.withLink && status.lines.order?.orderRef !== undefined
  && !status.lines.uncertain && !(status.lines.code && !status.lines.order && !status.lines.text && !status.lines.copy);

type CheckoutProps = {
  config: StoreConfig;
  products: readonly StarterCatalogueItem[];
  catalogueUnavailable?: boolean;
  locale: Locale;
  sandboxPayments: boolean;
  layout?: 'single' | 'steps';
};

function StorageNoticeBanner({ view, text, onReset }: {
  view: CheckoutEntryView;
  text: (key: CheckoutContinuationText) => string;
  onReset: () => void;
}) {
  if (view.storageNotice === 'none') return null;
  return <div>
    <p className="notice" data-storage-notice="" data-refusal-code={view.storageNotice}>{text(view.storageNotice)}</p>
    {view.storageNotice !== 'starter_checkout_storage_unreadable' && <div className="actions">
      <button type="button" className="secondary" disabled={view.controlsBusy} onClick={onReset}>Start a new checkout</button>
    </div>}
  </div>;
}

function CheckoutContinuation({ flow, snapshot, locale, text }: {
  flow: CheckoutFlow;
  snapshot: CheckoutFlowSnapshot;
  locale: Locale;
  text: (key: CheckoutContinuationText) => string;
}) {
  const panel = useRef<HTMLElement>(null);
  const paymentRegion = useRef<HTMLDivElement>(null);
  const paymentHeading = useRef<HTMLHeadingElement>(null);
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
  return <>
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

function CheckoutContinuationOnly({ config, locale, sandboxPayments }: Pick<CheckoutProps, 'config' | 'locale' | 'sandboxPayments'>) {
  const [flow, snapshot] = useCheckoutFlow(() => createCheckoutFlow({
    config, locale, money: minor => displayAmount(minor, config.market.currency, locale),
    cancelPath: `${routes.account[locale]}#subscriptions`, entry: { kind: 'checkout', mode: null }, sandboxPayments,
    sandboxEligibility: 'answer',
    readConsent: () => false,
  }));
  const text = (key: CheckoutContinuationText) => continuationMessage(key, locale, config.purchase.attemptLimits.windowMs);
  const view = snapshot.checkout;
  return <>
    {view && <StorageNoticeBanner view={view} text={text} onReset={() => flow.resetCheckout()} />}
    <CheckoutContinuation flow={flow} snapshot={snapshot} locale={locale} text={text} />
  </>;
}

const contactFields = new Set(['email', 'firstName', 'lastName', 'phone']);

function CheckoutForm({ config, products, locale, cart, sandboxPayments, layout }: CheckoutProps & { cart: CheckoutSelection }) {
  const form = useRef<HTMLFormElement>(null);
  const title = useRef<HTMLHeadingElement>(null);
  const [step, setStep] = useState(0);
  const steps = layout === 'steps';
  const pl = isPolish(locale);
  const headings = pl ? ['Kontakt', 'Dostawa', 'Płatność'] : ['Contact', 'Delivery', 'Payment'];
  const reviewing = !steps || step === 2;
  useEffect(() => {
    if (steps) title.current?.focus();
  }, [steps, step]);
  useEffect(() => {
    if (!steps && document.activeElement === document.body) form.current?.querySelector<HTMLInputElement>('input[name="email"]')?.focus();
  }, [steps]);
  const consent = useRef<HTMLInputElement>(null);
  const pendingConsentKey = useRef<string | null>(null);
  const lastReady = useRef<{ quote: NonNullable<ReviewSnapshot['quote']>; disclosure: ReviewSnapshot['disclosure'] } | null>(null);
  const [flow, snapshot] = useCheckoutFlow(() => createCheckoutFlow({
    config, locale, money: minor => displayAmount(minor, config.market.currency, locale),
    cancelPath: `${routes.account[locale]}#subscriptions`, entry: { kind: 'checkout', mode: selectionMode(cart) }, sandboxPayments,
    // Sandbox outcome controls follow the host's answer as well as the configuration; a replacement follows only the answer.
    sandboxEligibility: 'answer',
    readConsent: () => consent.current?.checked === true,
  }));
  const text = (key: CheckoutContinuationText) => continuationMessage(key, locale, config.purchase.attemptLimits.windowMs);
  const { review } = snapshot;
  if (review.kind === 'ready' && review.quote) lastReady.current = { quote: review.quote, disclosure: review.disclosure };
  else if (review.kind === 'unavailable') lastReady.current = null;
  const displayQuote = review.quote ?? (review.kind === 'loading' ? lastReady.current?.quote : undefined);
  const displayDisclosure = review.disclosure ?? (review.kind === 'loading' ? lastReady.current?.disclosure ?? null : null);
  const displayedRef = useRef<{ quote: ReviewSnapshot['quote']; disclosure: ReviewSnapshot['disclosure'] }>({
    quote: displayQuote,
    disclosure: displayDisclosure,
  });
  displayedRef.current = { quote: displayQuote, disclosure: displayDisclosure };

  useEffect(() => listen(flow, form.current!, consent, cart, pendingConsentKey, displayedRef), [cart, flow]);
  usePresentedReview(flow, review, consent);
  useLayoutEffect(() => {
    if (!pendingConsentKey.current || !form.current) return;
    if (review.notice || review.kind === 'unavailable' || review.kind === 'refresh_required') {
      pendingConsentKey.current = null;
      return;
    }
    if (review.kind !== 'loading' && review.kind !== 'ready') return;
    const expected = consentScopeKey(
      cart,
      readBuyer(form.current),
      review.kind === 'ready' ? review.quote : displayedRef.current.quote,
      review.kind === 'ready' ? review.disclosure : displayedRef.current.disclosure,
    );
    if (pendingConsentKey.current !== expected) {
      pendingConsentKey.current = null;
      return;
    }
    if (consent.current) consent.current.checked = true;
    if (review.kind === 'ready') {
      pendingConsentKey.current = null;
      if (!review.consent) flow.setConsent(review.revision, true);
    }
  }, [cart, flow, review.clears, review.consent, review.disclosure, review.kind, review.notice, review.quote, review.revision]);
  const view = snapshot.checkout;
  const hasPaymentStatus = Boolean(view && !view.links.hidden && view.links.content.kind !== 'none');
  if (!view) return null;

  const content = view.links.content;
  const fields = buyerFields(config);
  return <>
    <StorageNoticeBanner view={view} text={text} onReset={() => flow.resetCheckout()} />
    <div className="checkout-layout" hidden={view.resumedPayment}>
      <form ref={form} className="action-form" noValidate={!reviewing} aria-busy={view.formBusy || undefined} onSubmit={event => {
        event.preventDefault();
        const target = event.currentTarget;
        if (!reviewing) {
          if (view.controlsBusy || hasPaymentStatus) return;
          for (const input of target.querySelectorAll<HTMLInputElement>('label:not([hidden]) > input[required], label:not([hidden]) > input[pattern]')) {
            if (!input.reportValidity()) return;
          }
          setStep(step + 1);
          return;
        }
        const submit = target.querySelector<HTMLButtonElement>('button[type="submit"]');
        if (!submit || submit.disabled || review.previewOnly || !target.reportValidity()) return;
        void flow.updateReview({ cart, buyer: readBuyer(target) }, { refresh: false });
        void flow.placeOrder();
      }}>
        {steps && <h2 tabIndex={-1} ref={title} data-checkout-step={step + 1}>
          {step + 1} / 3 · {headings[step]}
        </h2>}
        <div className="fields">
          {fields.map(input => <label key={input.name} hidden={steps && step !== (contactFields.has(input.name) ? 0 : 1)}>
            {input.label}
            <input name={input.name} type={'type' in input ? input.type : 'text'} autoComplete={input.autoComplete}
              maxLength={input.maxLength} {...('pattern' in input ? { pattern: input.pattern } : {})}
              {...{ [attribute.field]: input.anchor }} required={!('optional' in input) || !input.optional} />
          </label>)}
          {supportsDiscountCode(cart, config)
            && !document.querySelector('[data-openlup-fixture-banner]') && <label hidden={steps && step !== 1}>
              {pl ? 'Kod rabatowy (opcjonalnie)' : 'Discount code (optional)'}
              <input name="promoCode" autoComplete="off" maxLength={64} />
            </label>}
        </div>
        {steps && <div className="actions">
          {step > 0 && <button type="button" className="secondary" disabled={view.controlsBusy || hasPaymentStatus}
            onClick={() => {
              pendingConsentKey.current = null;
              if (consent.current) consent.current.checked = false;
              flow.setConsent(review.revision, false);
              setStep(step - 1);
            }}>{pl ? 'Wstecz' : 'Back'}</button>}
          {!reviewing && <button type="submit" data-openlup-action={step === 0 ? action.enter_delivery : action.review_order}
            disabled={view.controlsBusy || hasPaymentStatus}>
            {pl ? 'Dalej' : 'Continue'}
          </button>}
        </div>}
        <div hidden={!reviewing}>
        {/* Present the reviewed total and tax breakdown before recurring disclosure, consent, and submission in DOM and visual order. */}
        {content.kind !== 'card' && <Review review={review} displayQuote={displayQuote} products={products} locale={locale} cadenceDays={selectionMode(cart) === 'subscription' ? (selectionCadence(cart) ?? config.offer.defaultCadenceDays) : null} />}
        {(review.kind === 'ready' || review.kind === 'loading') && displayDisclosure && <section aria-label={pl ? 'Warunki odnawiania subskrypcji' : 'Subscription renewal terms'} data-rosca-disclosure=""
          data-disclosure-version={displayDisclosure.disclosureVersion} data-disclosure-bytes={displayDisclosure.byteLength}
          data-pricing-mode={displayDisclosure.pricingMode}>
          <h2>{pl ? 'Warunki odnawiania subskrypcji' : 'Subscription renewal terms'}</h2>
          <p data-rosca-disclosure-text="">{displayDisclosure.renderedDisclosure}</p>
          <p className="small"><a href={`${routes.account[locale]}#subscriptions`}>{pl ? 'Zarządzaj subskrypcją lub anuluj ją na swoim koncie' : 'Manage or cancel subscription in your account'}</a></p>
        </section>}
        <label className="consent" hidden={review.previewOnly || (!displayQuote && (review.kind === 'idle' || review.kind === 'loading'))}>
          <input ref={consent} type="checkbox" name="termsAccepted" {...{ [attribute.field]: field.terms_accepted }} />
          <span>{selectionMode(cart) === 'subscription'
            ? (pl ? 'Zgadzam się na automatyczne obciążenia według powyższych warunków.'
              : 'I authorize recurring renewal charges on the terms shown above.')
            : <>{pl ? 'Akceptuję ' : 'I accept the '}<a href={routes.terms[locale]}>{pl ? 'regulamin sklepu' : 'store’s terms'}</a>.</>}</span>
        </label>
        {selectionMode(cart) === 'subscription' && <p className="small">
          {pl ? 'Składając zamówienie, akceptujesz ' : 'By placing the order you agree to the '}
          <a href={routes.terms[locale]}>{pl ? 'regulamin sklepu' : 'store’s terms'}</a>.
        </p>}
        <div className="actions">
          {/* A stale review leaves Place order enabled: placing reads a fresh review, which the buyer accepts again. */}
          <button type="submit" data-openlup-action={action.place_order}
            disabled={view.submitDisabled || !review.previewOnly && !review.canPlaceOrder && review.kind !== 'refresh_required'}
            aria-disabled={review.previewOnly ? 'true' : undefined}>{pl ? 'Złóż zamówienie' : 'Place order'}</button>
        </div>
        </div>
        <div className="action-result" role="status" aria-live="polite">
          <Output output={view.output} text={text} answer={lines => <OrderLines lines={lines} withLink={false} text={text} locale={locale} />} />
          {'issues' in view.output && view.output.issues?.some(issue => issue.code === 'insufficient_stock')
            && <a href={routes.cart[locale]}>{pl ? 'Zmień koszyk' : 'Change your cart'}</a>}
        </div>
      </form>
    </div>
    <CheckoutContinuation flow={flow} snapshot={snapshot} locale={locale} text={text} />
  </>;
}

/**
 * Buyer input goes to the flow: typing records it, and a complete form asks for a review once typing pauses or a field
 * is left. Details already reviewed, or being reviewed, are not reviewed again, so leaving a field does not withdraw
 * assent given meanwhile. The consent control records assent for the review on screen.
 */
function listen(
  flow: CheckoutFlow,
  form: HTMLFormElement,
  consent: { current: HTMLInputElement | null },
  cart: CheckoutSelection,
  pendingConsentKey: { current: string | null },
  displayedRef: { current: { quote: ReviewSnapshot['quote']; disclosure: ReviewSnapshot['disclosure'] } },
) {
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
    pendingConsentKey.current = null;
    void flow.updateReview(input(), { refresh: false });
    clearTimeout(timer);
    timer = form.checkValidity() ? setTimeout(review, 250) : undefined;
  };
  const changed = (event: Event) => {
    if (terms(event)) {
      const snapshotReview = flow.getSnapshot().review;
      const accepted = consent.current?.checked === true;
      pendingConsentKey.current = accepted && snapshotReview.kind !== 'ready'
        ? consentScopeKey(cart, readBuyer(form), displayedRef.current.quote, displayedRef.current.disclosure)
        : null;
      flow.setConsent(snapshotReview.revision, accepted);
    } else {
      review();
    }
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

export function CheckoutView(props: CheckoutProps) {
  const { config, products, locale, catalogueUnavailable = false } = props;
  const pl = isPolish(locale);
  const [selection] = useState(() => readCart(config, products, catalogueUnavailable));
  useEffect(() => {
    if (selection.kind === 'ready' && selection.shouldPersist) {
      const draft = createBrowserCart(config, () => undefined, () => products);
      try { draft.set(selection.cart); } finally { draft.close(); }
    }
    if (selection.shouldCleanAddress) {
      history.replaceState(null, '', withoutSelectionEntry(location.pathname, location.search, location.hash));
    }
  }, [config, products, selection]);
  const validation = selection.kind === 'ready' && selection.cart.lines.length > 0
    ? validateCheckoutCart(config, selection.cart, products) : null;
  const refusalIssues = selection.kind === 'refuse' ? selection.issues : validation && !validation.ok ? validation.issues : null;
  return <main className="checkout">
    <h1>{pl ? 'Kasa' : 'Checkout'}</h1>
    {selection.kind === 'ask' ? <section>
      <h2>{selectionEntryCopy.questionHeading[locale]}</h2>
      <p>{selectionEntryCopy.questionIntro[locale]}</p>
      <a href={`${routes.cart[locale]}?${selection.entry}`}>{pl ? 'Porównaj w koszyku' : 'Compare in cart'}</a>
    </section> : selection.kind === 'ready' && validation?.ok ? <CheckoutForm {...props} cart={selection.cart} /> : <>
      {refusalIssues ? <section role="alert">
        {selection.kind === 'refuse' && <h2>{selectionEntryCopy.refusalHeading[locale]}</h2>}
        <SelectionIssues issues={refusalIssues} locale={locale} />
        <a href={routes.cart[locale]}>{pl ? 'Wróć do koszyka' : 'Back to cart'}</a>
      </section> : <p>Choose items in your <a href={routes.cart[locale]}>cart</a>.</p>}
      <CheckoutContinuationOnly config={config} locale={locale} sandboxPayments={props.sandboxPayments} />
    </>}
  </main>;
}
