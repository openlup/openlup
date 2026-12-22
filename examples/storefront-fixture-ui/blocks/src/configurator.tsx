import { useEffect, useMemo, useState } from 'react';
import { storefrontAnchor, type QuoteSessionSnapshot } from '@openlup/platform/storefront';
import { cartModes, createBrowserCart, lineProductLabel } from '@starter/shared/cart-draft';
import type { StarterCatalogueItem } from '@starter/shared/catalogue-products';
import { CartView, QuoteBreakdown } from './cart';
import type { StoreConfig } from '@starter/shared/config';
import type { Locale } from '@starter/shared/locales';
import { validateCart, type Cart } from '@starter/shared/offer';
import { isPolish, routes } from '@starter/shared/routes';
import { createStarterQuoteSession, deriveQuotePresentation, resolveFixtureQuoteAction, selectionEntryParameter } from '@starter/shared/selection-entry';

const { action, attribute } = storefrontAnchor;

function readInitialConfigurator(config: StoreConfig, products: readonly StarterCatalogueItem[]): {
  quantities: Record<string, number>;
  mode: Cart['mode'];
  cadenceDays: number;
} | null {
  const draft = createBrowserCart(config, () => undefined, () => products);
  try {
    const saved = draft.get();
    if (saved.schemaVersion === 2) return null;
    const quantities = Object.fromEntries(saved.lines.map(line => [line.sku, line.quantity]));
    const first = products[0];
    if (saved.lines.length === 0 && first) {
      quantities[first.sku] = Math.max(first.minQuantity ?? 1, config.offer.minUnits);
    }
    return {
      quantities,
      mode: saved.mode,
      cadenceDays: saved.cadenceDays ?? config.offer.defaultCadenceDays,
    };
  } finally {
    draft.close();
  }
}

export function ConfiguratorView({
  config, products, locale, onNavigate,
}: { config: StoreConfig; products: readonly StarterCatalogueItem[]; locale: Locale; onNavigate: (path: string) => void }) {
  const initial = useMemo(() => readInitialConfigurator(config, products), [config, products]);
  if (!initial) return <CartView {...{ config, products, locale, onNavigate }} catalogueUnavailable={false} />;
  return <BoxBuilder {...{ config, products, locale, onNavigate, initial }} />;
}

function BoxBuilder({ config, products, locale, onNavigate, initial }: Parameters<typeof ConfiguratorView>[0] & {
  initial: NonNullable<ReturnType<typeof readInitialConfigurator>>;
}) {
  const pl = isPolish(locale);
  const quiz = new URLSearchParams(location.search).get('quiz') === '1';
  const [quantities, setQuantities] = useState<Record<string, number>>(initial.quantities);
  const [mode, setMode] = useState<Cart['mode']>(initial.mode);
  const [cadenceDays, setCadenceDays] = useState<number>(initial.cadenceDays);

  const candidateCart: Cart = useMemo(() => ({
    schemaVersion: 1,
    configuration: config.id,
    mode,
    cadenceDays: mode === 'subscription' ? cadenceDays : null,
    lines: Object.entries(quantities)
      .filter(([, quantity]) => quantity > 0)
      .map(([sku, quantity]) => ({ sku, quantity })),
  }), [cadenceDays, config.id, mode, quantities]);

  const modes = cartModes(config, products, candidateCart.lines);
  const stale = !modes.includes(mode);
  const validated = useMemo(
    () => validateCart(config, candidateCart, 'checkout', products),
    [candidateCart, config, products],
  );

  const session = useMemo(
    () => createStarterQuoteSession({ locale, expectedCurrency: config.market.currency }),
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

  useEffect(() => {
    if (!validated.ok) {
      session.invalidateRequest();
      return;
    }
    void session.refresh(validated.cart);
  }, [session, validated]);

  // A tax estimate permits entry to the address form, never submission of an order.
  function mayEnterCheckout(view: QuoteSessionSnapshot): boolean {
    return (view.acceptable || view.quote?.notAcceptableReason === 'tax_calculated_at_address')
      && deriveQuotePresentation(candidateCart, validated.ok, view).offers.includes(action.proceed_to_checkout);
  }

  function proposeSelection(): void {
    if (!validated.ok) return;
    const { mode, cadenceDays, lines } = validated.cart;
    const query = new URLSearchParams({ [selectionEntryParameter.mode]: mode });
    if (cadenceDays !== null) query.set(selectionEntryParameter.cadence, String(cadenceDays));
    for (const line of lines) query.append(selectionEntryParameter.line, `${line.sku}:${line.quantity}`);
    // Let the cart ask before replacing a different selection.
    onNavigate(`${routes.cart[locale]}?${query}`);
  }

  function saveAndOpen(targetPath: string, requireCurrentQuote = false): void {
    if (!validated.ok) return;
    if (requireCurrentQuote) {
      const checked = session.checkExpiry();
      if (!mayEnterCheckout(checked)) return;
    }
    const draft = createBrowserCart(config, () => undefined, () => products);
    try { draft.set(validated.cart); } finally { draft.close(); }
    onNavigate(targetPath);
  }

  async function handleRefreshQuote(): Promise<void> {
    await resolveFixtureQuoteAction('refresh_quote');
    if (validated.ok) await session.refresh(validated.cart, { force: true });
  }

  return (
    <main className="checkout-layout">
      <h1>{quiz ? (pl ? 'Co wybierasz i jak często?' : 'What would you like and how often?') : config.copy.offerTitle[locale]}</h1>
      <p><a href={routes.cart[locale]}>{pl ? 'Koszyk' : 'Cart'}</a></p>

      <section className="panel">
        <h2>{pl ? 'Krok 1: Wybierz produkty' : 'Step 1: Choose products'}</h2>
        <div className="fields">
          {candidateCart.lines.filter(line => !products.some(item => item.sku === line.sku)).map(line => (
            <div key={line.sku} className="refusal">
              <p>{line.sku} × {line.quantity} · {pl ? 'Produkt niedostępny' : 'Unavailable'}</p>
              <button type="button" onClick={() => setQuantities(prev => ({ ...prev, [line.sku]: 0 }))}>
                {pl ? 'Usuń' : 'Remove'}
              </button>
            </div>
          ))}
          {products.map(product => (
            <label key={product.sku}>
              <span>{lineProductLabel(products, product.sku, locale)}</span>
              {(product.minQuantity ?? 1) > 1 && <span>{pl ? `Minimum ${product.minQuantity} szt.` : `Minimum ${product.minQuantity} units`}</span>}
              {!product.permittedPurchaseModes.includes(mode) && <span>{pl ? 'Ten tryb zakupu jest niedostępny.' : 'This purchase mode is unavailable.'}</span>}
              <input
                name={product.sku}
                type="number"
                min={0}
                max={config.offer.maxUnits}
                disabled={!product.permittedPurchaseModes.includes(mode) && !quantities[product.sku]}
                value={quantities[product.sku] ?? 0}
                onChange={event => {
                  const qty = Number(event.target.value);
                  if (Number.isSafeInteger(qty) && qty >= 0) {
                    setQuantities(prev => ({ ...prev, [product.sku]: qty }));
                  }
                }}
              />
            </label>
          ))}
        </div>
      </section>

      <section className="panel">
        <h2>{pl ? 'Krok 2: Wybierz tryb zakupu' : 'Step 2: Choose purchase mode'}</h2>
        <div className="fields">
          <label>
            <span>{pl ? 'Tryb zakupu' : 'Purchase mode'}</span>
            <select
              name="mode"
              disabled={!modes.length}
              value={stale ? '' : mode}
              onChange={event => setMode(event.target.value === 'subscription' ? 'subscription' : 'one_time')}
            >
              {stale && <option value="" disabled>{pl ? 'Tryb zakupu niedostępny' : 'Purchase mode unavailable'}</option>}
              {modes.includes('one_time') && <option value="one_time">{pl ? 'Jednorazowo' : 'One-time'}</option>}
              {modes.includes('subscription') && <option value="subscription">{pl ? 'Subskrypcja' : 'Subscription'}</option>}
            </select>
          </label>
          {!stale && mode === 'subscription' && (
            <label>
              <span>{pl ? 'Częstotliwość (dni)' : 'Cadence (days)'}</span>
              <select
                name="cadenceDays"
                value={String(cadenceDays)}
                onChange={event => setCadenceDays(Number(event.target.value))}
              >
                {config.offer.cadenceDays.map(days => (
                  <option key={days} value={String(days)}>{days}</option>
                ))}
              </select>
            </label>
          )}
        </div>
      </section>

      {snapshot.status === 'unavailable' && snapshot.errorCode !== 'quote_expired' && (
        <div className="refusal" role="alert">
          {pl ? 'Nie udało się wyliczyć aktualnej wyceny dla tego zestawu.' : 'Unable to calculate a live quote for this selection.'}
        </div>
      )}

      {(snapshot.status === 'expired' || snapshot.errorCode === 'quote_expired' || (snapshot.quote && snapshot.quote.notAcceptableReason !== null
        && snapshot.quote.notAcceptableReason !== 'tax_calculated_at_address')) && (
        <div className="notice" role="status">
          <p>
            {pl
              ? 'Wycena zestawu wygasła lub wymaga odświeżenia przed przejściem dalej.'
              : 'Your quote expired or needs a refresh before continuing.'}
          </p>
          <div className="actions">
            <button
              type="button"
              onClick={() => { void handleRefreshQuote(); }}
              {...{ [attribute.action]: action.refresh_quote }}
            >
              {pl ? 'Odśwież wycenę' : 'Refresh quote'}
            </button>
          </div>
        </div>
      )}

      {snapshot.quote && mayEnterCheckout(snapshot) && (
        <QuoteBreakdown quote={snapshot.quote} cart={candidateCart} products={products} locale={locale} />
      )}

      {!validated.ok && (
        <div className="notice" role="status">
          {pl ? 'Upewnij się, że liczba sztuk spełnia wymagania pakietu.' : 'Adjust quantities to match the offer rules.'}
        </div>
      )}

      {quiz ? <button type="button" disabled={!validated.ok} onClick={proposeSelection}>
        {pl ? 'Porównaj z koszykiem' : 'Compare with cart'}
      </button> : <div className="actions">
        <button type="button" disabled={!validated.ok} onClick={() => saveAndOpen(routes.cart[locale], false)}>
          {pl ? 'Zapisz zestaw do koszyka' : 'Save box to cart'}
        </button>
        <button
          type="button"
          className="secondary"
          disabled={!mayEnterCheckout(snapshot)}
          {...{ [attribute.action]: action.proceed_to_checkout }}
          onClick={() => saveAndOpen(routes.checkout[locale], true)}
        >
          {pl ? 'Przejdź do kasy' : 'Save & checkout'}
        </button>
      </div>}
    </main>
  );
}
