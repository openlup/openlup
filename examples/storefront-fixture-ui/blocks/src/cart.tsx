import { useEffect, useMemo, useRef, useState } from 'react';
import {
  formatAmount, storefrontAnchor,
  type QuoteSessionSnapshot, type QuoteView,
} from '@openlup/platform/storefront';
import { createBrowserCart, editableCart, cartModes, staleSelection, lineActions, lineCadence, selectionLineLabel, purchaseLabel, removeCartLine, selectionCadence, selectionMode, withPlan, shortageText } from '@starter/shared/cart-draft';
import { quoteStateAnchors } from '@starter/shared/checkout-browser';
import type { StoreConfig } from '@starter/shared/config';
import type { Locale } from '@starter/shared/locales';
import { validateCheckoutCart, type CheckoutSelection, type OfferIssue } from '@starter/shared/offer';
import { isPolish, routes } from '@starter/shared/routes';
import {
  createStarterQuoteSession, type CartAnswer, decideSelectionEntry, defaultSellableCart, deriveQuotePresentation,
  parseSelectionEntry, resolveFixtureQuoteAction, selectionEntryCopy, withoutSelectionEntry,
} from '@starter/shared/selection-entry';
import type { StarterCatalogueItem } from '@starter/shared/catalogue-products';
import { StateLine } from './payment-status';

const { action, attribute, field, value: valueAnchor } = storefrontAnchor;

type SelectionChoice =
  | { readonly kind: 'ready' }
  | { readonly kind: 'ask'; readonly offered: CheckoutSelection; readonly held: CheckoutSelection }
  | { readonly kind: 'refused'; readonly issues: readonly OfferIssue[] };

function readSelectionState(config: StoreConfig, products: readonly StarterCatalogueItem[], catalogueUnavailable: boolean): {
  cart: CheckoutSelection;
  choice: SelectionChoice;
  shouldPersist: boolean;
  shouldCleanAddress: boolean;
} {
  const draft = createBrowserCart(config, () => undefined, () => products);
  try {
    const held = draft.get();
    const query = new URLSearchParams(location.search);
    const decision = decideSelectionEntry(config, {
      query, cart: held, products, catalogue: catalogueUnavailable ? 'unavailable' : 'ready',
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

export function SelectionIssues({ issues, locale }: { issues: readonly OfferIssue[]; locale: Locale }) {
  const pl = isPolish(locale);
  return <ul>{issues.map(({ code, limit }, index) => {
    const message = code === 'unknown_sku' ? (pl ? 'Produktu nie ma już w tym katalogu.' : 'A product is no longer in this catalogue.')
      : code === 'maximum_units' ? (pl ? 'Maksymalna liczba sztuk' : 'Maximum items')
      : code === 'minimum_units' ? (pl ? 'Minimalna liczba sztuk' : 'Minimum items')
      : code === 'quantity_invalid' ? (pl ? 'Popraw liczbę sztuk.' : 'Check the quantity for this product.')
      : (pl ? 'Sprawdź produkt i sposób zakupu.' : 'Check the product and purchase mode.');
    return <li key={index} data-refusal-code={code}>{message}{limit !== undefined && ` (${limit})`}</li>;
  })}</ul>;
}

export function QuoteBreakdown({ quote, cart, products, locale, taxPendingAddress = quote.notAcceptableReason === 'tax_calculated_at_address' }: {
  quote: QuoteView; cart: CheckoutSelection; products: readonly StarterCatalogueItem[]; locale: Locale; taxPendingAddress?: boolean | undefined;
}) {
  const pl = isPolish(locale);
  const tax = quote.derivedAmounts?.tax;
  const plan = cart.schemaVersion === 2 ? cart.subscription : undefined;
  const nextChargeDate = !plan?.groups && quote.recurringTotal && quote.cadenceDays
    ? (pl ? `${quote.cadenceDays} dni od płatności` : `${quote.cadenceDays} days after payment`)
    : null;
  const lineLabels = cart.lines.map(line => ({
    key: 'lineKey' in line ? line.lineKey : line.sku,
    label: `${selectionLineLabel(products, line, locale)} × ${line.quantity}` + ('mode' in line ? ` — ${purchaseLabel(line.mode, locale,
      plan?.groups && lineCadence(plan, line.lineKey))}` : ''),
  }));
  return (
    <section className="summary" aria-label={pl ? 'Podsumowanie wyceny' : 'Quote summary'}>
      <h2>{pl ? 'Wycena' : 'Quote summary'}</h2>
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
            <dt>{pl ? 'Dostawa' : 'Shipping'}</dt>
            <dd>{formatAmount(quote.deliveryAmount, { locale })}</dd>
          </div>
        )}
        {tax && (
          <div {...{ [attribute.value]: valueAnchor.tax_amount }}>
            <dt>{pl ? 'Podatek' : 'Tax'}</dt>
            <dd>{formatAmount(tax, { locale })}</dd>
          </div>
        )}
        {!tax && taxPendingAddress && (
          <div data-tax-pending-address="">
            <dt>{pl ? 'Podatek' : 'Tax'}</dt>
            <dd>{pl ? 'Obliczany po podaniu adresu' : 'Calculated after address'}</dd>
          </div>
        )}
        <div className="payable-total" {...{ [attribute.value]: valueAnchor.payable_total }}>
          <dt>{taxPendingAddress
            ? (pl ? 'Szacowana suma (bez podatku)' : 'Estimated total (excl. tax)')
            : (pl ? 'Razem' : 'Total')}</dt>
          <dd>{formatAmount(quote.total, { locale })}</dd>
        </div>
        {!plan?.groups && quote.recurringTotal && (
          <div {...{ [attribute.value]: valueAnchor.recurring_total }}>
            <dt>{pl ? 'Kwota odnowienia' : 'Renewal price'}</dt>
            <dd>{formatAmount(quote.recurringTotal, { locale })}</dd>
          </div>
        )}
        {nextChargeDate && (
          <div data-next-charge-date="">
            <dt>{pl ? 'Kolejne obciążenie' : 'Next charge'}</dt>
            <dd>{nextChargeDate}</dd>
          </div>
        )}
      </dl>
      {quote.disclosures.length > 0 && (
        <section className="panel" aria-label={pl ? 'Warunki cykliczne' : 'Recurring disclosures'}>
          <h3>{pl ? 'Warunki subskrypcji' : 'Subscription disclosures'}</h3>
          <ul>
            {quote.disclosures.map(disclosure => (
              <li key={`${disclosure.kind}-${disclosure.cadenceDays ?? ''}`}>
                {disclosure.summary}
                {disclosure.recurringAmount && (plan?.groups
                  ? <strong> — {formatAmount(disclosure.recurringAmount, { locale })}</strong>
                  : ` (${formatAmount(disclosure.recurringAmount, { locale })})`)}
              </li>
            ))}
          </ul>
          <p className="small"><a href={`${routes.account[locale]}#subscriptions`}>
            {pl ? 'Zarządzaj lub anuluj w koncie klienta' : 'Manage or cancel anytime in your account'}
          </a></p>
        </section>
      )}
    </section>
  );
}

export function CartView({
  config, products, catalogueUnavailable, locale, onNavigate,
}: { config: StoreConfig; products: readonly StarterCatalogueItem[]; catalogueUnavailable: boolean; locale: Locale; onNavigate: (path: string) => void }) {
  const pl = isPolish(locale);
  const initial = useMemo(() => readSelectionState(config, products, catalogueUnavailable), [config, products, catalogueUnavailable]);
  const [cart, setCart] = useState<CheckoutSelection>(() => staleSelection(config, products, initial.cart)
    ? initial.cart : editableCart(config, initial.cart));
  const stale = staleSelection(config, products, cart);
  const modes = cart.schemaVersion === 1 ? cartModes(config, products, cart.lines) : [];
  const [selectionChoice, setSelectionChoice] = useState<SelectionChoice>(initial.choice);
  const [qtyNotice, setQtyNotice] = useState<string | null>(null);
  const [consentNotice, setConsentNotice] = useState<string | null>(null);
  const [draftQty, setDraftQty] = useState<Record<string, string>>({});
  const cartRef = useRef<CheckoutSelection>(cart);
  cartRef.current = cart;

  useEffect(() => {
    if (initial.shouldPersist || (initial.choice.kind === 'ready' && cartRef.current.schemaVersion !== initial.cart.schemaVersion)) {
      const draft = createBrowserCart(config, () => undefined, () => products);
      try { draft.set(cartRef.current); } finally { draft.close(); }
    }
    if (initial.shouldCleanAddress) {
      history.replaceState(null, '', withoutSelectionEntry(location.pathname, location.search, location.hash));
    }
  }, [config, initial, products]);

  const [answered, setAnswered] = useState<CartAnswer & { cart: string }>();
  const session = useMemo(
    () => createStarterQuoteSession({ locale, expectedCurrency: config.market.currency,
      // A late answer for an earlier cart must not replace the current one.
      onAnswer: (req, answer) => { const of = JSON.stringify(req); if (of === JSON.stringify(cartRef.current)) setAnswered({ ...answer, cart: of }); } }),
    [config.market.currency, locale],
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

  const localValidation = useMemo(() => validateCheckoutCart(config, cart, products), [cart, config, products]);
  const cartKey = useMemo(() => JSON.stringify(cart), [cart]);
  const blockedBySelectionQuestion = selectionChoice.kind === 'ask';
  const question = useRef<HTMLElement>(null);
  useEffect(() => { if (blockedBySelectionQuestion) question.current?.focus(); }, [blockedBySelectionQuestion]);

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
      if (current.lines.length > 0 && !stale) void session.refresh(current, { force: true });
    };
    window.addEventListener('openlup:quote-sync', syncHandler);
    return () => window.removeEventListener('openlup:quote-sync', syncHandler);
  }, [session, stale]);

  function commitCart(next: CheckoutSelection): void {
    const draft = createBrowserCart(config, () => undefined, () => products);
    try { draft.set(next); } finally { draft.close(); }
    setCart(next);
  }

  function updateQuantity(key: string, rawValue: string): void {
    setDraftQty(prev => ({ ...prev, [key]: rawValue }));
    if (rawValue.trim() === '') return;
    const qty = Number(rawValue);
    if (!Number.isSafeInteger(qty) || qty < 1) {
      setQtyNotice(pl
        ? 'Podaj całkowitą liczbę sztuk (co najmniej 1) lub użyj przycisku Usuń.'
        : 'Enter a whole quantity of 1 or more, or use Remove.');
      return;
    }
    setQtyNotice(null);
    setDraftQty(prev => {
      const next = { ...prev };
      delete next[key];
      return next;
    });
    const next = structuredClone(cart);
    const line = next.lines.find(item => ('lineKey' in item ? item.lineKey : item.sku) === key);
    if (line) line.quantity = qty;
    commitCart(next);
  }

  function removeLine(key: string): void {
    setQtyNotice(null);
    setDraftQty(prev => {
      const next = { ...prev };
      delete next[key];
      return next;
    });
    commitCart(removeCartLine(config, cart, key));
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
      ? defaultSellableCart(config, selectionMode(cartRef.current), selectionCadence(cartRef.current))
      : cartRef.current;
    commitCart(next);
    await session.refresh(next, { force: true });
  }

  async function handleChoosePurchaseMode(): Promise<void> {
    await resolveFixtureQuoteAction('choose_purchase_mode');
    await session.refresh(cartRef.current, { force: true });
  }

  function handleProceedToCheckout(): void {
    const checked = session.checkExpiry();
    if (checked.status !== 'current' || !checked.quote) return;
    const requiresConsent = checked.quote.mode === 'subscription'
      || checked.quote.recurringTotal !== null
      || checked.quote.disclosures.length > 0;
    if (requiresConsent && !checked.consentAccepted) {
      setConsentNotice(pl
        ? 'Zaakceptuj warunki subskrypcji przed przejściem do kasy.'
        : 'Please confirm the recurring subscription terms before proceeding to checkout.');
      return;
    }
    setConsentNotice(null);
    const draft = createBrowserCart(config, () => undefined, () => products);
    try { draft.set(cart); } finally { draft.close(); }
    onNavigate(routes.checkout[locale]);
  }

  const presentation = deriveQuotePresentation(cart, localValidation.ok && !Object.keys(draftQty).length, snapshot);
  const quote = presentation.showTotals ? snapshot.quote : null;
  const answer = answered?.cart === cartKey ? answered : undefined;
  const modeLabel = (mode: 'one_time' | 'subscription') => mode === 'subscription' && cart.schemaVersion === 2 && cart.subscription?.groups
    ? (pl ? 'Subskrypcja' : 'Subscription') : purchaseLabel(mode, locale);
  const heading = pl ? 'Koszyk' : 'Cart';
  const entryText = (key: keyof typeof selectionEntryCopy) => selectionEntryCopy[key][locale];

  return (
    <main className="checkout-layout">
      <h1>{heading}</h1>
      <p><a href={routes.catalog[locale]}>{pl ? 'Katalog' : 'Catalog'}</a>{' · '}
        <a href={routes.builder[locale]}>{pl ? 'Skomponuj pakiet' : 'Build your box'}</a></p>

      {selectionChoice.kind === 'ask' && (
        <section className="panel selection-entry" ref={question} tabIndex={-1} aria-labelledby="selection-entry-question">
          <h2 id="selection-entry-question">{entryText('questionHeading')}</h2>
          <p>{entryText('questionIntro')}</p>
          {([['offered', selectionChoice.offered], ['current', selectionChoice.held]] as const).map(([source, selection]) =>
            <div key={source}><h3>{entryText(source)}</h3>
              <p>{staleSelection(config, products, selection) ? (pl ? 'Tryb zakupu niedostępny' : 'Purchase mode unavailable')
                : selectionMode(selection) === 'one_time' ? (pl ? 'Jednorazowo' : 'One-time')
                : selection.schemaVersion === 2 && selection.subscription?.groups
                  ? (pl ? 'Osobne subskrypcje' : 'Separate subscriptions')
                  : (pl ? `Co ${selectionCadence(selection)} dni` : `Every ${selectionCadence(selection)} days`)}</p>
              <ul>{selection.lines.map(line => <li key={'lineKey' in line ? line.lineKey : line.sku}>
                {selectionLineLabel(products, line, locale)} × {line.quantity}{'mode' in line && !staleSelection(config, products, selection) && ` — ${purchaseLabel(line.mode, locale,
                  selection.schemaVersion === 2 && selection.subscription?.groups ? lineCadence(selection.subscription, line.lineKey) : undefined)}`}
              </li>)}</ul>
            </div>)}
          <div className="actions">
            <button type="button" onClick={() => {
              const parsed = parseSelectionEntry(config, new URLSearchParams(location.search));
              const validated = parsed.kind === 'read' || parsed.kind === 'read_per_line' ? validateCheckoutCart(config, parsed.candidate, products) : undefined;
              if (validated?.ok) commitCart(editableCart(config, validated.selection ?? validated.cart));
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
          <SelectionIssues issues={selectionChoice.issues} locale={locale} />
        </section>
      )}

      {!blockedBySelectionQuestion && (
        <>
          <StateLine anchor={presentation.anchor} locale={locale} />

          {(presentation.transportError || presentation.anchor === quoteStateAnchors.quote_unavailable) && (
            <div className="refusal" role="alert">
              <strong>{pl ? 'Nie udało się pobrać wyceny.' : 'Quote could not be loaded.'}</strong>
              {answer?.explanation && <p>{answer.explanation}</p>}
            </div>
          )}

          {cart.lines.length > 0 && presentation.anchor !== quoteStateAnchors.selection_empty && (
            <section className="panel" aria-label={pl ? 'Pozycje koszyka' : 'Cart items'}>
              <h2>{pl ? 'Wybrane produkty' : 'Selected items'}</h2>
              <div className="fields">
                {cart.lines.map(line => {
                  const product = products.find(item => item.sku === line.sku);
                  const key = 'lineKey' in line ? line.lineKey : line.sku;
                  const short = !('bundle' in line) && answer?.stock.find(item => item.sku === line.sku);
                  const actions = cart.schemaVersion === 2 && 'lineKey' in line ? lineActions(config, cart, line, product, products) : null;
                  return (
                    <div key={key} className="field" data-line-key={actions ? key : undefined}>
                      <label>
                        <span>{selectionLineLabel(products, line, locale)}</span>
                        {!product && !('bundle' in line) && <span className="refusal">{pl ? 'Produkt niedostępny. Usuń go z koszyka.' : 'Unavailable. Remove this item from your cart.'}</span>}
                        {product && line.quantity < (product.minQuantity ?? 1) && <span className="refusal">
                          {pl ? `Minimum ${product.minQuantity} szt.` : `Minimum ${product.minQuantity} units`}
                        </span>}
                        {short && <span className="refusal" data-stock-shortage={line.sku}>{shortageText(short.available, product?.minQuantity ?? 1, locale)}</span>}
                        <input
                          name={key}
                          type="number"
                          min={product?.minQuantity ?? 1}
                          max={config.offer.maxUnits}
                          value={draftQty[key] ?? String(line.quantity)}
                          onChange={event => updateQuantity(key, event.target.value)}
                        />
                      </label>
                      {actions && 'mode' in line && <label>
                        <span>{pl ? 'Tryb zakupu' : 'Purchase mode'}</span>
                        <select data-line-mode="" disabled={!actions.canChange} value={actions.stale ? '' : line.mode} onChange={() => commitCart(actions.change())}>
                          {actions.stale && <option value="" disabled>{pl ? 'Tryb zakupu niedostępny' : 'Purchase mode unavailable'}</option>}
                          {actions.options.map(mode => <option key={mode} value={mode}>{modeLabel(mode)}</option>)}
                        </select>
                      </label>}
                      {cart.schemaVersion === 2 && (config.offer.independentRenewals || cart.subscription?.groups)
                        && !actions?.stale && 'mode' in line && line.mode === 'subscription' && <label>
                        <span>{pl ? 'Częstotliwość (dni)' : 'Cadence (days)'}</span>
                        <select data-line-cadence="" value={lineCadence(cart.subscription, key)}
                          onChange={event => commitCart(withPlan(config, cart.lines, cart.subscription, { key, days: Number(event.target.value) }))}>
                          {config.offer.cadenceDays.map(days => <option key={days} value={days}>{days}</option>)}
                        </select>
                      </label>}
                      {actions?.canAdd && <button type="button" data-add-alternate="" onClick={() => commitCart(actions.add())}>
                        + {modeLabel(actions.other)}
                      </button>}
                      <button type="button" onClick={() => removeLine(key)}>
                        {pl ? 'Usuń' : 'Remove'}
                      </button>
                    </div>
                  );
                })}
                {qtyNotice && <p className="refusal">{qtyNotice}</p>}
                {cart.schemaVersion === 1 && <label>
                  <span>{pl ? 'Tryb zakupu' : 'Purchase mode'}</span>
                  <select
                    name="mode"
                    disabled={!modes.length}
                    value={stale ? '' : cart.mode}
                    onChange={event => {
                      const nextMode = event.target.value === 'subscription' ? 'subscription' : 'one_time';
                      commitCart({
                        ...cart,
                        mode: nextMode,
                        cadenceDays: nextMode === 'subscription' ? (cart.cadenceDays ?? config.offer.defaultCadenceDays) : null,
                      });
                    }}
                  >
                    {stale && <option value="" disabled>{pl ? 'Tryb zakupu niedostępny' : 'Purchase mode unavailable'}</option>}
                    {modes.includes('one_time') && <option value="one_time">{pl ? 'Jednorazowo' : 'One-time'}</option>}
                    {modes.includes('subscription') && <option value="subscription">{pl ? 'Subskrypcja' : 'Subscription'}</option>}
                  </select>
                </label>}
                {!stale && selectionMode(cart) === 'subscription' && !(cart.schemaVersion === 2 && (config.offer.independentRenewals || cart.subscription?.groups)) && (
                  <label>
                    <span>{pl ? 'Częstotliwość (dni)' : 'Cadence (days)'}</span>
                    <select
                      name="cadenceDays"
                      data-plan-cadence={cart.schemaVersion === 2 ? '' : undefined}
                      value={String(selectionCadence(cart) ?? config.offer.defaultCadenceDays)}
                      onChange={event => commitCart(cart.schemaVersion === 2 ? withPlan(config, cart.lines, Number(event.target.value))
                        : { ...cart, cadenceDays: Number(event.target.value) })}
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

          {quote && <QuoteBreakdown quote={quote} cart={cart} products={products} locale={locale} taxPendingAddress={answer?.taxPendingAddress} />}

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
                <span>{pl ? 'Akceptuję warunki cyklicznych dostaw.' : 'I acknowledge the recurring subscription terms.'}</span>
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
                {pl ? 'Przejdź do kasy' : 'Proceed to checkout'}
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
                {pl ? 'Odśwież wycenę' : 'Refresh quote'}
              </button>
            )}

            {presentation.anchor === quoteStateAnchors.sign_in_required && (
              <button
                type="button"
                onClick={() => { void handleSignIn(); }}
                {...{ [attribute.action]: action.sign_in }}
              >
                {pl ? 'Zaloguj się' : 'Sign in'}
              </button>
            )}

            {(presentation.anchor === quoteStateAnchors.selection_empty
              || presentation.anchor === quoteStateAnchors.selection_unsellable) && (
              <button
                type="button"
                onClick={() => { void handleEditSelection(); }}
                {...{ [attribute.action]: action.edit_selection }}
              >
                {pl ? 'Uaktualnij wybór' : 'Edit selection'}
              </button>
            )}

            {presentation.anchor === quoteStateAnchors.mode_switch_conflict && (
              <button
                type="button"
                onClick={() => { void handleChoosePurchaseMode(); }}
                {...{ [attribute.action]: action.choose_purchase_mode }}
              >
                {pl ? 'Potwierdź tryb zakupu' : 'Choose purchase mode'}
              </button>
            )}
          </div>
        </>
      )}
    </main>
  );
}
