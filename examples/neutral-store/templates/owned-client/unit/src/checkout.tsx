import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { storefrontAnchor } from '@openlup/platform/storefront';
import { ACQUISITION_TERMS_CAPABILITY } from '@openlup/platform/pricing/contracts';
import { checkoutPaymentTerms, checkoutQuoteReview, readCheckoutQuote, type OperationInput } from '@starter/shared/operation-types';
import { buildRoscaDisclosure } from '@starter/shared/rosca-disclosure';
import { actWithNewKey } from '@starter/shared/transport';
import { createBrowserCart } from '@starter/shared/cart-draft';
import { parseSelectionEntry } from '@starter/shared/selection-entry';
import { readPaymentStatus } from '@starter/shared/storefront-bindings';
import { routes } from '@starter/shared/routes';
import { usePurchaseContinuation } from './use-snapshot';
import { createCheckout, purchase, purchaseReference, recoveryStatus, type Checkout, type Config, type CreateInput, type Locale, type PaymentReading, type Quote } from './bindings';
import { PaymentStatus } from './payment-status';

type Buyer = Pick<CreateInput, (typeof buyerFields)[number]['name']>;

const { action, field } = storefrontAnchor;
const buyerFields = [
  { name: 'email', label: 'Email', type: 'email', autoComplete: 'email', anchor: field.email },
  { name: 'firstName', label: 'First name', autoComplete: 'given-name', anchor: field.first_name },
  { name: 'lastName', label: 'Last name', autoComplete: 'family-name', anchor: field.last_name },
  { name: 'phone', label: 'Phone', type: 'tel', autoComplete: 'tel', anchor: field.phone },
  { name: 'line1', label: 'Address', autoComplete: 'address-line1', anchor: field.address_line1 },
  { name: 'line2', label: 'Address line 2', autoComplete: 'address-line2', anchor: field.address_line2, optional: true },
  { name: 'city', label: 'City', autoComplete: 'address-level2', anchor: field.city },
  { name: 'postalCode', label: 'Postal code', autoComplete: 'postal-code', anchor: field.postal_code },
  { name: 'subdivisionCode', label: 'Region', autoComplete: 'address-level1', anchor: field.address_region, optional: true },
] as const;

function readBuyer(form: HTMLFormElement): Buyer {
  const values = new FormData(form);
  const text = (name: string) => String(values.get(name) ?? '').trim();
  return { email: text('email'), firstName: text('firstName'), lastName: text('lastName'),
    phone: text('phone'), line1: text('line1'), line2: text('line2'), city: text('city'),
    postalCode: text('postalCode'), subdivisionCode: text('subdivisionCode') || null };
}

function displayAmount(minor: number, currency: string, locale: Locale): string {
  const formatter = new Intl.NumberFormat(locale, { style: 'currency', currency });
  return formatter.format(minor / 10 ** (formatter.resolvedOptions().maximumFractionDigits ?? 2));
}

function Review({ quote, locale }: { quote: Quote; locale: Locale }) {
  return <section className="summary" aria-label="Order summary">
    <h2>Order summary</h2>
    <ul>{quote.lines.map(line => <li key={line.sku}>{line.quantity} × {line.sku}</li>)}</ul>
    <dl>
      <div><dt>Shipping</dt><dd>{displayAmount(quote.shippingMinor, quote.currency, locale)}</dd></div>
      {quote.taxMinor !== undefined && <div><dt>{quote.taxIncluded ? 'Tax included' : 'Tax'}</dt>
        <dd>{displayAmount(quote.taxMinor, quote.currency, locale)}</dd></div>}
      <div><dt>Total</dt><dd>{displayAmount(quote.totalMinor, quote.currency, locale)}</dd></div>
      {quote.secondTotalMinor !== undefined && <div><dt>Second delivery</dt>
        <dd>{displayAmount(quote.secondTotalMinor, quote.currency, locale)}</dd></div>}
    </dl>
  </section>;
}

function CheckoutView({ checkout, config, locale, openStatus, sandboxPayments }: {
  checkout: Checkout; config: Config; locale: Locale; openStatus: () => void; sandboxPayments: boolean;
}) {
  const snapshot = usePurchaseContinuation(checkout.controller);
  const [cart] = useState(() => {
    const selection = parseSelectionEntry(config, new URLSearchParams(location.search));
    if (selection.kind === 'read') return selection.candidate;
    if (selection.kind === 'refused') return null;
    const draft = createBrowserCart(config, () => undefined, () => undefined);
    try { return draft.get(); } finally { draft.close(); }
  });
  const subscription = cart?.mode === 'subscription';
  const [buyer, setBuyer] = useState<Buyer | null>(null);
  const [observation, setObservation] = useState<{ buyer: Buyer; quote: NonNullable<ReturnType<typeof readCheckoutQuote>> } | null>(null);
  const quote = observation?.buyer === buyer ? observation?.quote ?? null : null;
  const [issue, setIssue] = useState('');
  const [consent, setConsent] = useState(false);
  const [revision, setRevision] = useState(0);

  useEffect(() => { void checkout.controller.begin(); }, [checkout]);
  useEffect(() => {
    if (!cart?.lines.length || !buyer) return;
    let active = true;
    const input = {
      ...buyer, cart, locale, configuration: config.id, country: config.market.country,
      termsRevision: config.legal.revision, checkoutScope: true,
      ...(subscription ? { acquisitionCapability: ACQUISITION_TERMS_CAPABILITY } : {}),
    } satisfies OperationInput<'offer.validate'>;
    const timer = setTimeout(() => {
      void actWithNewKey('offer.validate', input).then(answer => {
        if (!active) return;
        const offered = answer.ok ? readCheckoutQuote(answer.value) : null;
        if (offered && offered.mode === cart.mode && offered.currency === config.market.currency && checkoutQuoteReview(offered)?.checkoutScope) {
          setObservation({ buyer, quote: offered });
        } else setIssue('A total is unavailable. Check your cart and try again.');
      });
    }, 250);
    return () => { active = false; clearTimeout(timer); };
  }, [buyer, cart, config, locale, revision, subscription]);

  useEffect(() => {
    if (!quote?.acquisitionTerms || !quote.validUntil) return;
    const timer = setTimeout(() => {
      setObservation(null);
      setConsent(false);
      setRevision(value => value + 1);
    }, Math.max(0, Date.parse(quote.validUntil) - Date.now()));
    return () => clearTimeout(timer);
  }, [quote]);

  let disclosure: ReturnType<typeof buildRoscaDisclosure> | null = null;
  if (quote && subscription) {
    try {
      disclosure = buildRoscaDisclosure({ quote, locale, legalRevision: config.legal.revision,
        money: minor => displayAmount(minor, quote.currency, locale), cancelPath: `${routes.account[locale]}#subscriptions` });
    } catch { /* An incomplete quote cannot be accepted. */ }
  }

  function updateBuyer(form: HTMLFormElement) {
    setObservation(null);
    setConsent(false);
    const complete = Array.from(form.elements).every(input => !(input instanceof HTMLInputElement)
      || input.type === 'checkbox' || input.validity.valid);
    setBuyer(complete ? readBuyer(form) : null);
  }

  async function placeOrder(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const review = quote && checkoutQuoteReview(quote);
    if (!cart || !consent || !review || (subscription && !disclosure) || checkout.controller.getSnapshot().busy) return;
    const details = readBuyer(event.currentTarget);
    if (JSON.stringify(details) !== JSON.stringify(buyer)) {
      updateBuyer(event.currentTarget);
      return;
    }
    const intent = { cart, configuration: config.id, email: details.email, firstName: details.firstName,
      lastName: details.lastName, country: config.market.country, phone: details.phone, line1: details.line1,
      line2: details.line2, city: details.city, postalCode: details.postalCode, subdivisionCode: details.subdivisionCode,
      termsAccepted: true, termsRevision: config.legal.revision } satisfies Omit<CreateInput, 'locale' | 'expectedTotal'>;
    const { expectedTotal, checkoutScope } = checkoutPaymentTerms(review);
    const quoted = { expectedTotal, ...(review.acceptance ? { quoteAcceptance: review.acceptance } : {}) };
    // Preserve one-time continuation records. Subscription identity also survives a renewed quote token.
    const reviewed = JSON.stringify(subscription ? intent : { ...intent, ...quoted });
    const body: CreateInput & { checkoutScope?: string } = { ...intent, locale, ...quoted,
      ...(checkoutScope === undefined ? {} : { checkoutScope }),
      ...(subscription ? { acquisitionCapability: ACQUISITION_TERMS_CAPABILITY } : {}),
      ...(disclosure ? { disclosureVersion: disclosure.disclosureVersion, renderedDisclosure: disclosure.renderedDisclosure } : {}),
    };
    setIssue('');
    try {
      checkout.adoptFingerprint(reviewed);
      const { snapshot: after } = await checkout.controller.submit({ payload: { reviewed, body } });
      if (after.result?.ok === false) {
        if (['starter_quote_price_changed', 'starter_quote_refresh_required', 'starter_checkout_review_session_changed'].includes(after.result.code)
          || after.result.code.startsWith('acquisition_terms_')) {
          setIssue('Review the refreshed checkout total and accept the terms again.');
          setConsent(false);
          setObservation(null);
          setRevision(value => value + 1);
        } else setIssue(after.result.fix ?? after.result.code);
      }
    } catch { setIssue('Allow tab storage before placing your order.'); }
  }

  const reference = purchaseReference(snapshot.result, purchase(config.id));
  const resumeOnDemand = snapshot.hasContinuation && !snapshot.result && checkout.pending()
    && (snapshot.status === 'idle' || snapshot.status === 'unknown');
  const canConsent = Boolean(quote && (!subscription || disclosure));
  const read = async () => { await checkout.controller.resume(); };
  return <main className="checkout">
    <h1>Checkout</h1>
    {issue && <p className="refusal" role="alert">{issue}</p>}
    {cart?.lines.length ? <form onSubmit={placeOrder}
      onInput={event => {
        if (event.target instanceof HTMLInputElement && event.target.name) updateBuyer(event.currentTarget);
      }}>
      <div className="fields">
        {buyerFields.map(input => <label key={input.name}>
          {input.label}
          <input name={input.name} type={'type' in input ? input.type : 'text'} autoComplete={input.autoComplete}
            data-openlup-field={input.anchor}
            required={!('optional' in input) || (input.name === 'subdivisionCode' && config.market.country === 'US')} />
        </label>)}
      </div>
      {quote && <Review quote={quote} locale={locale} />}
      {disclosure && <section aria-label="Subscription renewal terms" data-rosca-disclosure=""
        data-disclosure-version={disclosure.disclosureVersion} data-disclosure-bytes={disclosure.byteLength}
        data-pricing-mode={disclosure.pricingMode}>
        <h2>Subscription renewal terms</h2>
        <p data-rosca-disclosure-text="">{disclosure.renderedDisclosure}</p>
      </section>}
      <label className="consent">
        <input type="checkbox" required data-openlup-field={field.terms_accepted}
          checked={consent} disabled={!canConsent} onChange={event => setConsent(event.target.checked)} />
        I accept the <a href={routes.terms[locale]}>store’s terms</a>.
      </label>
      <button data-openlup-action={action.place_order} disabled={!canConsent || !consent || snapshot.busy}>Place order</button>
    </form> : <p>Choose items in your <a href={routes.cart[locale]}>cart</a>.</p>}
    <PaymentStatus reading={snapshot} reference={reference} read={read} onPay={openStatus}
      continuation={checkout.controller} sandboxPayments={sandboxPayments} resumeOnDemand={resumeOnDemand}
      returned={checkout.returned}
      startOver={async () => { await checkout.controller.startOver(); }} />
  </main>;
}

export function CheckoutClient({ config, locale, completion, statusPath, sandboxPayments }: {
  config: Config; locale: Locale; completion: boolean; statusPath: string; sandboxPayments: boolean;
}) {
  const [checkout] = useState(() => createCheckout(config.id, locale));
  const [showStatus, setShowStatus] = useState(completion || location.pathname.replace(/\/+$/u, '') === statusPath);
  const snapshot = usePurchaseContinuation(checkout.controller);
  const [savedReading, setSavedReading] = useState<PaymentReading | null>(null);
  const readingSaved = useRef(false);
  const read = useCallback(async () => {
    if (checkout.controller.getSnapshot().hasContinuation) {
      await checkout.controller.resume();
      return;
    }
    const saved = purchase(config.id);
    if (!saved || readingSaved.current) return;
    readingSaved.current = true;
    setSavedReading(previous => ({ result: previous?.result ?? null, status: previous?.status ?? 'idle', busy: true }));
    try {
      const result = await readPaymentStatus(config.id, saved.token, saved.orderRef, checkout.returned.has(saved.orderRef));
      setSavedReading({ result, status: recoveryStatus(result), busy: false });
    } finally { readingSaved.current = false; }
  }, [checkout, config.id]);
  useEffect(() => {
    if (showStatus && checkout.controller.getSnapshot().status === 'idle') {
      void checkout.controller.begin().then(read);
    }
  }, [checkout, read, showStatus]);
  if (!showStatus) return <CheckoutView checkout={checkout} config={config} locale={locale}
    sandboxPayments={sandboxPayments} openStatus={() => {
      history.replaceState(null, '', statusPath);
      setShowStatus(true);
    }} />;
  const reference = purchaseReference(snapshot.result, purchase(config.id));
  return <main className="checkout">
    <h1>Payment status</h1>
    {!snapshot.hasContinuation && !reference && <p>No order to check yet.</p>}
    <PaymentStatus reading={savedReading ?? snapshot} reference={reference} read={read}
      continuation={checkout.controller} sandboxPayments={sandboxPayments}
      returned={checkout.returned} />
    <a href={routes.checkout[locale]}>Back to checkout</a>
  </main>;
}
