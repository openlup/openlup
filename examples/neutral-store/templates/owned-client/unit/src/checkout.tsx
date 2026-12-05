import { useEffect, useState, type FormEvent } from 'react';
import { storefrontAnchor } from '@openlup/platform/storefront';
import { act } from '@starter/shared/transport';
import { createBrowserCart } from '@starter/shared/cart-draft';
import { parseSelectionEntry } from '@starter/shared/selection-entry';
import { routes } from '@starter/shared/routes';
import { usePurchaseContinuation } from './use-snapshot';
import { createCheckout, purchase, purchaseFrom, type Checkout, type Config, type CreateInput, type Locale, type Quote } from './bindings';
import { PaymentStatus } from './payment-status';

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
    </dl>
  </section>;
}

function CheckoutView({ checkout, config, locale, openStatus }: {
  checkout: Checkout; config: Config; locale: Locale; openStatus: () => void;
}) {
  const snapshot = usePurchaseContinuation(checkout.controller);
  const [cart] = useState(() => {
    const selection = parseSelectionEntry(config, new URLSearchParams(location.search));
    if (selection.kind === 'read') return selection.candidate;
    if (selection.kind === 'refused') return null;
    const draft = createBrowserCart(config, () => undefined, () => undefined);
    try { return draft.get(); } finally { draft.close(); }
  });
  const [quote, setQuote] = useState<Quote | null>(null);
  const [issue, setIssue] = useState('');
  const [consent, setConsent] = useState(false);
  const [revision, setRevision] = useState(0);

  useEffect(() => { void checkout.controller.begin(); }, [checkout]);
  useEffect(() => {
    if (!cart?.lines.length) return;
    let active = true;
    void act('offer.validate', { cart, locale }, crypto.randomUUID()).then(answer => {
      if (!active) return;
      if (answer.ok && 'expectedTotal' in answer.value) setQuote(answer.value);
      else setIssue('A total is unavailable. Check your cart and try again.');
    });
    return () => { active = false; };
  }, [cart, locale, revision]);

  async function placeOrder(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!cart || !consent || !quote || !('expectedTotal' in quote) || checkout.controller.getSnapshot().busy) return;
    const form = new FormData(event.currentTarget);
    const text = (name: string) => String(form.get(name) ?? '').trim();
    const { expectedTotal, quoteAcceptance } = quote;
    const reviewed = { cart, configuration: config.id, email: text('email'), firstName: text('firstName'), lastName: text('lastName'),
      country: config.market.country, phone: text('phone'), line1: text('line1'), line2: text('line2'), city: text('city'),
      postalCode: text('postalCode'), subdivisionCode: text('subdivisionCode') || null, termsAccepted: true,
      termsRevision: config.legal.revision, expectedTotal, ...(quoteAcceptance ? { quoteAcceptance } : {}) } satisfies Omit<CreateInput, 'locale'>;
    const body: CreateInput = { ...reviewed, locale };
    setIssue('');
    try {
      checkout.adoptFingerprint(JSON.stringify(reviewed));
      const { snapshot: after } = await checkout.controller.submit({ payload: { reviewed: JSON.stringify(reviewed), body } });
      if (after.result?.ok === false) {
        if (after.result.code === 'starter_quote_price_changed') {
          setIssue('The price changed. Review the refreshed total and accept the terms again.');
          setConsent(false);
          setQuote(null);
          setRevision(value => value + 1);
        } else setIssue(after.result.fix ?? after.result.code);
      }
    } catch { setIssue('Allow tab storage before placing your order.'); }
  }

  const storedPurchase = purchase(config.id);
  const reference = snapshot.result?.ok ? purchaseFrom(snapshot.result.value) ?? storedPurchase : storedPurchase;
  const read = async () => { await checkout.controller.resume(); };
  return <main className="checkout">
    <h1>Checkout</h1>
    {issue && <p className="refusal" role="alert">{issue}</p>}
    {cart?.lines.length ? <form onSubmit={placeOrder}>
      <div className="fields">
        {buyerFields.map(input => <label key={input.name}>
          {input.label}
          <input name={input.name} type={'type' in input ? input.type : 'text'} autoComplete={input.autoComplete}
            data-openlup-field={input.anchor} required={!('optional' in input)} />
        </label>)}
      </div>
      {quote && <Review quote={quote} locale={locale} />}
      <label className="consent">
        <input type="checkbox" required data-openlup-field={field.terms_accepted}
          checked={consent} onChange={event => setConsent(event.target.checked)} />
        I accept the <a href={routes.terms[locale]}>store’s terms</a>.
      </label>
      <button data-openlup-action={action.place_order} disabled={!quote || !consent || snapshot.busy}>Place order</button>
    </form> : <p>Choose items in your <a href={routes.cart[locale]}>cart</a>.</p>}
    <PaymentStatus reading={snapshot} reference={reference} read={read} onPay={openStatus}
      startOver={async () => { await checkout.controller.startOver(); }} />
  </main>;
}

export function CheckoutClient({ config, locale, completion, statusPath }: {
  config: Config; locale: Locale; completion: boolean; statusPath: string;
}) {
  const [checkout] = useState(() => createCheckout(config.id, locale));
  const [showStatus, setShowStatus] = useState(completion || location.pathname.replace(/\/+$/u, '') === statusPath);
  const snapshot = usePurchaseContinuation(checkout.controller);
  useEffect(() => {
    if (showStatus && checkout.controller.getSnapshot().status === 'idle') {
      void checkout.controller.begin().then(() => checkout.controller.resume());
    }
  }, [checkout, showStatus]);
  if (!showStatus) return <CheckoutView checkout={checkout} config={config} locale={locale} openStatus={() => {
    history.replaceState(null, '', statusPath);
    setShowStatus(true);
  }} />;
  const reference = (snapshot.result?.ok ? purchaseFrom(snapshot.result.value) : null) ?? purchase(config.id);
  return <main className="checkout">
    <h1>Payment status</h1>
    {!snapshot.hasContinuation && !reference && <p>No order to check yet.</p>}
    <PaymentStatus reading={snapshot} reference={reference} read={async () => { await checkout.controller.resume(); }} />
    <a href={routes.checkout[locale]}>Back to checkout</a>
  </main>;
}
