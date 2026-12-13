import { useEffect, useMemo, useRef, useState } from 'react';
import {
  formatAmount, storefrontAnchor,
  type QuoteSessionSnapshot, type QuoteView,
} from '@openlup/platform/storefront';
import { createBrowserCart } from '@starter/shared/cart-draft';
import { quoteStateAnchors } from '@starter/shared/checkout-browser';
import type { StoreConfig } from '@starter/shared/config';
import type { Locale } from '@starter/shared/locales';
import { validateCart, type Cart, type OfferIssue } from '@starter/shared/offer';
import { routes } from '@starter/shared/routes';
import {
  createStarterQuoteSession, decideSelectionEntry, defaultSellableCart, deriveQuotePresentation,
  parseSelectionEntry, resolveFixtureQuoteAction, selectionEntryCopy, withoutSelectionEntry,
} from '@starter/shared/selection-entry';
import { StateLine } from './payment-status';

const { action, attribute, field, value: valueAnchor } = storefrontAnchor;

type SelectionChoice =
  | { readonly kind: 'ready' }
  | { readonly kind: 'ask'; readonly offered: Cart; readonly held: Cart }
  | { readonly kind: 'refused'; readonly issues: readonly OfferIssue[] };

function readSelectionState(config: StoreConfig): {
  cart: Cart;
  choice: SelectionChoice;
  shouldPersist: boolean;
  shouldCleanAddress: boolean;
} {
  const draft = createBrowserCart(config, () => undefined, () => undefined);
  try {
    const held = draft.get();
    const query = new URLSearchParams(location.search);
    const decision = decideSelectionEntry(config, {
      query, cart: held, products: config.offer.products, catalogue: 'ready',
    });
    if (decision.kind === 'apply') {
      return { cart: decision.cart, choice: { kind: 'ready' }, shouldPersist: true, shouldCleanAddress: true };
    }
    if (decision.kind === 'same') {
      return { cart: held, choice: { kind: 'ready' }, shouldPersist: false, shouldCleanAddress: true };
    }
    if (decision.kind === 'refuse') {
      return { cart: held, choice: { kind: 'refused', issues: decision.issues }, shouldPersist: false, shouldCleanAddress: true };
    }
    if (decision.kind === 'ask') {
      return { cart: held, choice: { kind: 'ask', offered: decision.cart, held }, shouldPersist: false, shouldCleanAddress: false };
    }
    return { cart: held, choice: { kind: 'ready' }, shouldPersist: false, shouldCleanAddress: false };
  } finally {
    draft.close();
  }
}

function QuoteBreakdown({ quote, cart, config, locale }: { quote: QuoteView; cart: Cart; config: StoreConfig; locale: Locale }) {
  const tax = quote.derivedAmounts?.tax;
  const taxPendingAddress = quote.notAcceptableReason === 'tax_calculated_at_address';
  const nextChargeDate = quote.recurringTotal && quote.cadenceDays
    ? new Intl.DateTimeFormat(locale, { year: 'numeric', month: 'short', day: 'numeric' }).format(
        new Date(Date.now() + quote.cadenceDays * 86_400_000))
    : null;
  const lineLabels = cart.lines.map(line => {
    const product = config.offer.products.find(item => item.sku === line.sku);
    return {
      key: line.sku,
      label: product ? `${product.name[locale]} × ${line.quantity}` : `${locale === 'pl' ? 'Pozycja' : 'Item'} × ${line.quantity}`,
    };
  });
  return (
    <section className="summary" aria-label={locale === 'pl' ? 'Podsumowanie wyceny' : 'Quote summary'}>
      <h2>{locale === 'pl' ? 'Wycena' : 'Quote summary'}</h2>
      {lineLabels.length > 0 && (
        <ul>
          {lineLabels.map(entry => (
            <li key={entry.key}>{entry.label}</li>
          ))}
        </ul>
      )}
      <dl>
        {quote.deliveryAmount && (
          <div>
            <dt>{locale === 'pl' ? 'Dostawa' : 'Shipping'}</dt>
            <dd>{formatAmount(quote.deliveryAmount, { locale })}</dd>
          </div>
        )}
        {tax && (
          <div {...{ [attribute.value]: valueAnchor.tax_amount }}>
            <dt>{locale === 'pl' ? 'Podatek' : 'Tax'}</dt>
            <dd>{formatAmount(tax, { locale })}</dd>
          </div>
        )}
        {!tax && taxPendingAddress && (
          <div data-tax-pending-address="">
            <dt>{locale === 'pl' ? 'Podatek' : 'Tax'}</dt>
            <dd>{locale === 'pl' ? 'Obliczany po podaniu adresu' : 'Calculated after address'}</dd>
          </div>
        )}
        <div className="payable-total" {...{ [attribute.value]: valueAnchor.payable_total }}>
          <dt>{taxPendingAddress
            ? (locale === 'pl' ? 'Szacowana suma (bez podatku)' : 'Estimated total (excl. tax)')
            : (locale === 'pl' ? 'Razem' : 'Total')}</dt>
          <dd>{formatAmount(quote.total, { locale })}</dd>
        </div>
        {quote.recurringTotal && (
          <div>
            <dt>{locale === 'pl' ? 'Kwota odnowienia' : 'Renewal price'}</dt>
            <dd>{formatAmount(quote.recurringTotal, { locale })}</dd>
          </div>
        )}
        {nextChargeDate && (
          <div data-next-charge-date="">
            <dt>{locale === 'pl' ? 'Data kolejnego obciążenia' : 'Next charge date'}</dt>
            <dd>{nextChargeDate}</dd>
          </div>
        )}
      </dl>
      {quote.disclosures.length > 0 && (
        <section className="panel" aria-label={locale === 'pl' ? 'Warunki cykliczne' : 'Recurring disclosures'}>
          <h3>{locale === 'pl' ? 'Warunki subskrypcji' : 'Subscription disclosures'}</h3>
          <ul>
            {quote.disclosures.map(disclosure => (
              <li key={disclosure.kind}>
                {disclosure.summary}
                {disclosure.recurringAmount ? ` (${formatAmount(disclosure.recurringAmount, { locale })})` : ''}
              </li>
            ))}
          </ul>
          <p className="small"><a href={`${routes.account[locale]}#subscriptions`}>
            {locale === 'pl' ? 'Zarządzaj lub anuluj w koncie klienta' : 'Manage or cancel anytime in your account'}
          </a></p>
        </section>
      )}
    </section>
  );
}

export function CartView({
  config, locale, onNavigate,
}: { config: StoreConfig; locale: Locale; onNavigate: (path: string) => void }) {
  const initial = useMemo(() => readSelectionState(config), [config]);
  const [cart, setCart] = useState<Cart>(initial.cart);
  const [selectionChoice, setSelectionChoice] = useState<SelectionChoice>(initial.choice);
  const [qtyNotice, setQtyNotice] = useState<string | null>(null);
  const [consentNotice, setConsentNotice] = useState<string | null>(null);
  const [draftQty, setDraftQty] = useState<Record<string, string>>({});
  const cartRef = useRef<Cart>(cart);
  cartRef.current = cart;

  useEffect(() => {
    if (initial.shouldPersist) {
      const draft = createBrowserCart(config, () => undefined, () => undefined);
      try { draft.set(initial.cart); } finally { draft.close(); }
    }
    if (initial.shouldCleanAddress) {
      history.replaceState(null, '', withoutSelectionEntry(location.pathname, location.search, location.hash));
    }
  }, [config, initial]);

  const session = useMemo(
    () => createStarterQuoteSession({ expectedCurrency: config.market.currency }),
    [config.market.currency],
  );

  const [snapshot, setSnapshot] = useState<QuoteSessionSnapshot>(() => session.getSnapshot());
  useEffect(() => session.subscribe(() => setSnapshot(session.getSnapshot())), [session]);
  useEffect(() => () => session.dispose(), [session]);
  useEffect(() => {
    if (!snapshot.quote?.validUntil) return;
    session.checkExpiry();
    const timer = setInterval(() => { session.checkExpiry(); }, 1_000);
    return () => clearInterval(timer);
  }, [session, snapshot.quote?.validUntil]);

  const localValidation = useMemo(() => validateCart(config, cart, 'checkout', config.offer.products), [cart, config]);
  const cartKey = useMemo(() => JSON.stringify({
    configuration: cart.configuration,
    mode: cart.mode,
    cadenceDays: cart.cadenceDays,
    lines: cart.lines,
  }), [cart]);
  const blockedBySelectionQuestion = selectionChoice.kind === 'ask';

  useEffect(() => {
    if (blockedBySelectionQuestion) {
      session.invalidateRequest();
      return;
    }
    const current = cartRef.current;
    if (current.lines.length === 0 || !localValidation.ok) {
      session.invalidateRequest();
      return;
    }
    void session.refresh(current);
  }, [blockedBySelectionQuestion, cartKey, localValidation.ok, session]);

  useEffect(() => {
    const syncHandler = () => {
      const current = cartRef.current;
      if (current.lines.length > 0) void session.refresh(current, { force: true });
    };
    window.addEventListener('openlup:quote-sync', syncHandler);
    return () => window.removeEventListener('openlup:quote-sync', syncHandler);
  }, [session]);

  function commitCart(next: Cart): void {
    const draft = createBrowserCart(config, () => undefined, () => undefined);
    try { draft.set(next); } finally { draft.close(); }
    setCart(next);
  }

  function updateQuantity(sku: string, rawValue: string): void {
    setDraftQty(prev => ({ ...prev, [sku]: rawValue }));
    if (rawValue.trim() === '') return;
    const qty = Number(rawValue);
    if (!Number.isSafeInteger(qty) || qty < 1) {
      setQtyNotice(locale === 'pl'
        ? 'Podaj całkowitą liczbę sztuk (co najmniej 1) lub użyj przycisku Usuń.'
        : 'Enter a whole quantity of 1 or more, or use Remove.');
      return;
    }
    setQtyNotice(null);
    setDraftQty(prev => {
      const next = { ...prev };
      delete next[sku];
      return next;
    });
    const nextLines = cart.lines.map(line => line.sku === sku ? { ...line, quantity: qty } : line);
    commitCart({ ...cart, lines: nextLines });
  }

  function removeLine(sku: string): void {
    setQtyNotice(null);
    setDraftQty(prev => {
      const next = { ...prev };
      delete next[sku];
      return next;
    });
    commitCart({ ...cart, lines: cart.lines.filter(line => line.sku !== sku) });
  }

  async function handleRefreshQuote(): Promise<void> {
    await resolveFixtureQuoteAction('refresh_quote');
    if (cartRef.current.lines.length > 0) await session.refresh(cartRef.current, { force: true });
  }

  function inFixtureMode(): boolean {
    return typeof document !== 'undefined' && Boolean(document.querySelector('[data-openlup-fixture-banner]'));
  }

  async function handleSignIn(): Promise<void> {
    if (!inFixtureMode()) {
      const returnTo = `${routes.cart[locale]}${typeof window !== 'undefined' ? window.location.search : ''}`;
      onNavigate(`${routes.auth[locale]}?returnTo=${encodeURIComponent(returnTo)}`);
      return;
    }
    await resolveFixtureQuoteAction('sign_in');
    if (cartRef.current.lines.length > 0) await session.refresh(cartRef.current, { force: true });
  }

  async function handleEditSelection(): Promise<void> {
    if (!inFixtureMode()) {
      onNavigate(routes.builder[locale]);
      return;
    }
    await resolveFixtureQuoteAction('edit_selection');
    const next = !localValidation.ok || cartRef.current.lines.length === 0
      ? defaultSellableCart(config, cartRef.current.mode, cartRef.current.cadenceDays)
      : cartRef.current;
    commitCart(next);
    await session.refresh(next, { force: true });
  }

  async function handleChoosePurchaseMode(mode: Cart['mode']): Promise<void> {
    await resolveFixtureQuoteAction('choose_purchase_mode');
    const cadenceDays = mode === 'subscription' ? (cartRef.current.cadenceDays ?? config.offer.defaultCadenceDays) : null;
    const next: Cart = { ...cartRef.current, mode, cadenceDays };
    commitCart(next);
    await session.refresh(next, { force: true });
  }

  function handleProceedToCheckout(): void {
    const checked = session.checkExpiry();
    if (checked.status !== 'current' || !checked.quote) return;
    const requiresConsent = checked.quote.mode === 'subscription'
      || checked.quote.recurringTotal !== null
      || checked.quote.disclosures.length > 0;
    if (requiresConsent && !checked.consentAccepted) {
      setConsentNotice(locale === 'pl'
        ? 'Zaakceptuj warunki subskrypcji przed przejściem do kasy.'
        : 'Please confirm the recurring subscription terms before proceeding to checkout.');
      return;
    }
    setConsentNotice(null);
    const draft = createBrowserCart(config, () => undefined, () => undefined);
    try { draft.set(cart); } finally { draft.close(); }
    onNavigate(routes.checkout[locale]);
  }

  const presentation = deriveQuotePresentation(cart, localValidation.ok, snapshot);
  const quote = presentation.showTotals ? snapshot.quote : null;
  const heading = locale === 'pl' ? 'Koszyk' : 'Cart';
  const entryText = (key: keyof typeof selectionEntryCopy) => selectionEntryCopy[key][locale];

  return (
    <main className="checkout-layout">
      <h1>{heading}</h1>
      <p><a href={routes.catalog[locale]}>{locale === 'pl' ? 'Katalog' : 'Catalog'}</a>{' · '}
        <a href={routes.builder[locale]}>{locale === 'pl' ? 'Skomponuj pakiet' : 'Build your box'}</a></p>

      {selectionChoice.kind === 'ask' && (
        <section className="panel selection-entry" aria-labelledby="selection-entry-question">
          <h2 id="selection-entry-question">{entryText('questionHeading')}</h2>
          <p>{entryText('questionIntro')}</p>
          <div className="actions">
            <button type="button" onClick={() => {
              const parsed = parseSelectionEntry(config, new URLSearchParams(location.search));
              const validated = parsed.kind === 'read' ? validateCart(config, parsed.candidate, 'checkout', config.offer.products) : undefined;
              if (validated?.ok) commitCart(validated.cart);
              history.replaceState(null, '', withoutSelectionEntry(location.pathname, location.search, location.hash));
              setSelectionChoice({ kind: 'ready' });
            }}>{entryText('useSelection')}</button>
            <button type="button" className="secondary" onClick={() => {
              history.replaceState(null, '', withoutSelectionEntry(location.pathname, location.search, location.hash));
              setSelectionChoice({ kind: 'ready' });
            }}>{entryText('keepCart')}</button>
          </div>
        </section>
      )}

      {selectionChoice.kind === 'refused' && (
        <section className="refusal" role="status">
          <h2>{entryText('refusalHeading')}</h2>
          <p>{entryText('refusalIntro')}</p>
        </section>
      )}

      {!blockedBySelectionQuestion && (
        <>
          <StateLine anchor={presentation.anchor} locale={locale} />

          {(presentation.transportError || presentation.anchor === quoteStateAnchors.quote_unavailable) && (
            <div className="refusal" role="alert">
              <strong>{locale === 'pl' ? 'Nie udało się pobrać wyceny.' : 'Quote could not be loaded.'}</strong>
            </div>
          )}

          {cart.lines.length > 0 && presentation.anchor !== quoteStateAnchors.selection_empty && (
            <section className="panel" aria-label={locale === 'pl' ? 'Pozycje koszyka' : 'Cart items'}>
              <h2>{locale === 'pl' ? 'Wybrane produkty' : 'Selected items'}</h2>
              <div className="fields">
                {cart.lines.map(line => {
                  const product = config.offer.products.find(item => item.sku === line.sku);
                  return (
                    <div key={line.sku} className="field">
                      <label>
                        <span>{product ? product.name[locale] : (locale === 'pl' ? 'Pozycja' : 'Item')}</span>
                        <input
                          name={line.sku}
                          type="number"
                          min={1}
                          max={config.offer.maxUnits}
                          value={draftQty[line.sku] ?? String(line.quantity)}
                          onChange={event => updateQuantity(line.sku, event.target.value)}
                        />
                      </label>
                      <button type="button" onClick={() => removeLine(line.sku)}>
                        {locale === 'pl' ? 'Usuń' : 'Remove'}
                      </button>
                    </div>
                  );
                })}
                {qtyNotice && <p className="refusal">{qtyNotice}</p>}
                <label>
                  <span>{locale === 'pl' ? 'Tryb zakupu' : 'Purchase mode'}</span>
                  <select
                    name="mode"
                    value={cart.mode}
                    onChange={event => {
                      const nextMode = event.target.value === 'subscription' ? 'subscription' : 'one_time';
                      commitCart({
                        ...cart,
                        mode: nextMode,
                        cadenceDays: nextMode === 'subscription' ? (cart.cadenceDays ?? config.offer.defaultCadenceDays) : null,
                      });
                    }}
                  >
                    <option value="one_time">{locale === 'pl' ? 'Jednorazowo' : 'One-time'}</option>
                    <option value="subscription">{locale === 'pl' ? 'Subskrypcja' : 'Subscription'}</option>
                  </select>
                </label>
                {cart.mode === 'subscription' && (
                  <label>
                    <span>{locale === 'pl' ? 'Częstotliwość (dni)' : 'Cadence (days)'}</span>
                    <select
                      name="cadenceDays"
                      value={String(cart.cadenceDays ?? config.offer.defaultCadenceDays)}
                      onChange={event => commitCart({ ...cart, cadenceDays: Number(event.target.value) })}
                    >
                      {config.offer.cadenceDays.map(days => (
                        <option key={days} value={String(days)}>{days}</option>
                      ))}
                    </select>
                  </label>
                )}
              </div>
            </section>
          )}

          {quote && <QuoteBreakdown quote={quote} cart={cart} config={config} locale={locale} />}

          {quote && (quote.mode === 'subscription' || quote.recurringTotal !== null || quote.disclosures.length > 0) && (
            presentation.anchor === quoteStateAnchors.consent_required
            || presentation.anchor === quoteStateAnchors.quote_ready
          ) && (
            <>
              <label className="consent">
                <input
                  type="checkbox"
                  checked={snapshot.consentAccepted}
                  onChange={event => {
                    if (event.target.checked) setConsentNotice(null);
                    session.setConsent(event.target.checked);
                  }}
                  {...{ [attribute.field]: field.terms_accepted }}
                />
                <span>{locale === 'pl' ? 'Akceptuję warunki cyklicznych dostaw.' : 'I acknowledge the recurring subscription terms.'}</span>
              </label>
              {consentNotice && <p className="refusal" role="alert" data-cart-consent-refusal="">{consentNotice}</p>}
            </>
          )}

          <div className="actions">
            {(presentation.anchor === quoteStateAnchors.quote_ready || presentation.anchor === quoteStateAnchors.consent_required) && (
              <button
                type="button"
                onClick={handleProceedToCheckout}
                {...{ [attribute.action]: action.proceed_to_checkout }}
              >
                {locale === 'pl' ? 'Przejdź do kasy' : 'Proceed to checkout'}
              </button>
            )}

            {(presentation.anchor === quoteStateAnchors.quote_expired
              || presentation.anchor === quoteStateAnchors.quote_price_changed
              || presentation.anchor === quoteStateAnchors.quote_unavailable
              || presentation.anchor === quoteStateAnchors.quote_ready
              || presentation.transportError) && (
              <button
                type="button"
                className={presentation.anchor === quoteStateAnchors.quote_ready ? 'secondary' : ''}
                onClick={() => { void handleRefreshQuote(); }}
                {...{ [attribute.action]: action.refresh_quote }}
              >
                {locale === 'pl' ? 'Odśwież wycenę' : 'Refresh quote'}
              </button>
            )}

            {presentation.anchor === quoteStateAnchors.sign_in_required && (
              <button
                type="button"
                onClick={() => { void handleSignIn(); }}
                {...{ [attribute.action]: action.sign_in }}
              >
                {locale === 'pl' ? 'Zaloguj się' : 'Sign in'}
              </button>
            )}

            {(presentation.anchor === quoteStateAnchors.selection_empty
              || presentation.anchor === quoteStateAnchors.selection_unsellable) && (
              <button
                type="button"
                onClick={() => { void handleEditSelection(); }}
                {...{ [attribute.action]: action.edit_selection }}
              >
                {locale === 'pl' ? 'Uaktualnij wybór' : 'Edit selection'}
              </button>
            )}

            {presentation.anchor === quoteStateAnchors.mode_switch_conflict && (
              <button
                type="button"
                onClick={() => { void handleChoosePurchaseMode(cart.mode); }}
                {...{ [attribute.action]: action.choose_purchase_mode }}
              >
                {locale === 'pl' ? 'Potwierdź tryb zakupu' : 'Choose purchase mode'}
              </button>
            )}
          </div>
        </>
      )}
    </main>
  );
}
