import { useEffect, useMemo, useState } from 'react';
import { formatAmount, storefrontAnchor, type QuoteSessionSnapshot } from '@openlup/platform/storefront';
import { createBrowserCart } from '@starter/shared/cart-draft';
import type { StoreConfig } from '@starter/shared/config';
import type { Locale } from '@starter/shared/locales';
import { validateCart, type Cart } from '@starter/shared/offer';
import { routes } from '@starter/shared/routes';
import { createStarterQuoteSession, resolveFixtureQuoteAction } from '@starter/shared/selection-entry';

const { action, attribute, value: valueAnchor } = storefrontAnchor;

function readInitialConfigurator(config: StoreConfig): {
  quantities: Record<string, number>;
  mode: Cart['mode'];
  cadenceDays: number;
} {
  const quantities: Record<string, number> = {};
  const draft = createBrowserCart(config, () => undefined, () => undefined);
  try {
    const saved = draft.get();
    for (const product of config.offer.products) {
      const match = saved.lines.find(line => line.sku === product.sku);
      quantities[product.sku] = match?.quantity ?? 0;
    }
    if (saved.lines.length === 0 && config.offer.products[0]) {
      quantities[config.offer.products[0].sku] = config.offer.minUnits;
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
  config, locale, onNavigate,
}: { config: StoreConfig; locale: Locale; onNavigate: (path: string) => void }) {
  const initial = useMemo(() => readInitialConfigurator(config), [config]);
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

  const validated = useMemo(
    () => validateCart(config, candidateCart, 'checkout', config.offer.products),
    [candidateCart, config],
  );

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

  useEffect(() => {
    if (!validated.ok) {
      session.invalidateRequest();
      return;
    }
    void session.refresh(validated.cart);
  }, [session, validated]);

  function saveAndOpen(targetPath: string, requireCurrentQuote = false): void {
    if (!validated.ok) return;
    if (requireCurrentQuote) {
      const checked = session.checkExpiry();
      if (checked.status !== 'current' || !checked.acceptable) return;
    }
    const draft = createBrowserCart(config, () => undefined, () => undefined);
    try { draft.set(validated.cart); } finally { draft.close(); }
    onNavigate(targetPath);
  }

  async function handleRefreshQuote(): Promise<void> {
    await resolveFixtureQuoteAction('refresh_quote');
    if (validated.ok) await session.refresh(validated.cart, { force: true });
  }

  return (
    <main className="checkout-layout">
      <h1>{config.copy.offerTitle[locale]}</h1>
      <p><a href={routes.cart[locale]}>{locale === 'pl' ? 'Koszyk' : 'Cart'}</a></p>

      <section className="panel">
        <h2>{locale === 'pl' ? 'Krok 1: Wybierz produkty' : 'Step 1: Choose products'}</h2>
        <div className="fields">
          {config.offer.products.map(product => (
            <label key={product.sku}>
              <span>{product.name[locale]}</span>
              <input
                name={product.sku}
                type="number"
                min={0}
                max={config.offer.maxUnits}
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
        <h2>{locale === 'pl' ? 'Krok 2: Wybierz tryb zakupu' : 'Step 2: Choose purchase mode'}</h2>
        <div className="fields">
          <label>
            <span>{locale === 'pl' ? 'Tryb zakupu' : 'Purchase mode'}</span>
            <select
              name="mode"
              value={mode}
              onChange={event => setMode(event.target.value === 'subscription' ? 'subscription' : 'one_time')}
            >
              <option value="one_time">{locale === 'pl' ? 'Jednorazowo' : 'One-time'}</option>
              <option value="subscription">{locale === 'pl' ? 'Subskrypcja' : 'Subscription'}</option>
            </select>
          </label>
          {mode === 'subscription' && (
            <label>
              <span>{locale === 'pl' ? 'Częstotliwość (dni)' : 'Cadence (days)'}</span>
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

      {snapshot.status === 'unavailable' && (
        <div className="refusal" role="alert">
          {locale === 'pl' ? 'Nie udało się wyliczyć aktualnej wyceny dla tego zestawu.' : 'Unable to calculate a live quote for this selection.'}
        </div>
      )}

      {(snapshot.status === 'expired' || (snapshot.quote && snapshot.quote.notAcceptableReason !== null)) && (
        <div className="notice" role="status">
          <p>
            {locale === 'pl'
              ? 'Wycena zestawu wygasła lub wymaga odświeżenia przed przejściem dalej.'
              : 'Your quote expired or needs a refresh before continuing.'}
          </p>
          <div className="actions">
            <button
              type="button"
              onClick={() => { void handleRefreshQuote(); }}
              {...{ [attribute.action]: action.refresh_quote }}
            >
              {locale === 'pl' ? 'Odśwież wycenę' : 'Refresh quote'}
            </button>
          </div>
        </div>
      )}

      {snapshot.quote && snapshot.quote.notAcceptableReason === null && (
        <section className="summary">
          <h2>{locale === 'pl' ? 'Podsumowanie wyceny' : 'Live quote'}</h2>
          <ul>
            {candidateCart.lines.map(line => {
              const product = config.offer.products.find(item => item.sku === line.sku);
              return (
                <li key={line.sku}>
                  {product ? product.name[locale] : (locale === 'pl' ? 'Produkt' : 'Item')} × {line.quantity}
                </li>
              );
            })}
          </ul>
          <dl>
            {snapshot.quote.deliveryAmount && (
              <div>
                <dt>{locale === 'pl' ? 'Dostawa' : 'Shipping'}</dt>
                <dd>{formatAmount(snapshot.quote.deliveryAmount, { locale })}</dd>
              </div>
            )}
            {snapshot.quote.derivedAmounts?.tax && (
              <div {...{ [attribute.value]: valueAnchor.tax_amount }}>
                <dt>{locale === 'pl' ? 'Podatek' : 'Tax'}</dt>
                <dd>{formatAmount(snapshot.quote.derivedAmounts.tax, { locale })}</dd>
              </div>
            )}
            <div className="payable-total" {...{ [attribute.value]: valueAnchor.payable_total }}>
              <dt>{locale === 'pl' ? 'Razem' : 'Total'}</dt>
              <dd>{formatAmount(snapshot.quote.total, { locale })}</dd>
            </div>
            {snapshot.quote.recurringTotal && (
              <div>
                <dt>{locale === 'pl' ? 'Kwota odnowienia' : 'Renewal price'}</dt>
                <dd>{formatAmount(snapshot.quote.recurringTotal, { locale })}</dd>
              </div>
            )}
          </dl>
          {snapshot.quote.disclosures.length > 0 && (
            <section className="panel" aria-label={locale === 'pl' ? 'Warunki subskrypcji' : 'Subscription disclosures'}>
              <h3>{locale === 'pl' ? 'Warunki subskrypcji' : 'Subscription disclosures'}</h3>
              <ul>
                {snapshot.quote.disclosures.map(disclosure => (
                  <li key={disclosure.kind}>
                    {disclosure.summary}
                    {disclosure.recurringAmount ? ` (${formatAmount(disclosure.recurringAmount, { locale })})` : ''}
                  </li>
                ))}
              </ul>
            </section>
          )}
        </section>
      )}

      {!validated.ok && (
        <div className="notice" role="status">
          {locale === 'pl' ? 'Upewnij się, że liczba sztuk spełnia wymagania pakietu.' : 'Adjust quantities to match the offer rules.'}
        </div>
      )}

      <div className="actions">
        <button type="button" disabled={!validated.ok} onClick={() => saveAndOpen(routes.cart[locale], false)}>
          {locale === 'pl' ? 'Zapisz zestaw do koszyka' : 'Save box to cart'}
        </button>
        <button
          type="button"
          className="secondary"
          disabled={!validated.ok || snapshot.status !== 'current' || !snapshot.acceptable}
          onClick={() => saveAndOpen(routes.checkout[locale], true)}
        >
          {locale === 'pl' ? 'Przejdź do kasy' : 'Save & checkout'}
        </button>
      </div>
    </main>
  );
}
