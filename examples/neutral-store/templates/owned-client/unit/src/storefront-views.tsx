import { useEffect, useState } from 'react';
import { requestLiveQuote } from '@starter/shared/transport';
import { formatAmount, storefrontAnchor, toDisplayAmount } from '@openlup/platform/storefront';
import { addBundle, addProduct, saleBundleCards, bundleSlots, purchaseHref, purchaseLabel, createBrowserCart, lineProductLabel, selectCatalogueProduct } from '@starter/shared/cart-draft';
import type { StoreConfig } from '@starter/shared/config';
import { validateCheckoutCart, type PageOffer } from '@starter/shared/offer';
import type { StarterCatalogueItem } from '@starter/shared/catalogue-products';
import type { Locale } from '@starter/shared/locales';
import { isPolish, productPath, routes } from '@starter/shared/routes';

const { action, attribute } = storefrontAnchor;

const uiCopy = {
  en: { nav: 'Storefront navigation', catalog: 'Catalog', builder: 'Build your box', cart: 'Cart', account: 'Account', details: 'View product', preview: 'Store preview', sandboxOnly: 'Simulated preview environment. Live provider credentials require explicit host composition.', terms: 'Terms', limits: 'View storefront limits', offerCta: 'Configure & checkout', packContents: 'Pack contents', quantity: 'Quantity', addToCart: 'Add to cart', added: 'Saved to your cart.', qtyInvalid: 'Enter a valid quantity within the product minimum and store limit.', maxUnits: 'Total cart units exceed the store maximum.', unavailable: 'Catalogue temporarily unavailable. Please try again later.', notFound: 'Page not found (404)', notFoundBody: 'The requested storefront route does not exist.', goHome: 'Store home', subscribeOption: 'Subscription offer', days: 'days' },
  pl: { nav: 'Nawigacja sklepu', catalog: 'Katalog', builder: 'Konfigurator', cart: 'Koszyk', account: 'Konto', details: 'Zobacz produkt', preview: 'Podgląd sklepu', sandboxOnly: 'Środowisko podglądu testowego. Dostawcy produkcyjni wymagają jawnej konfiguracji hosta.', terms: 'Regulamin', limits: 'Zobacz ograniczenia', offerCta: 'Konfiguruj i zamów', packContents: 'Zawartość opakowania', quantity: 'Ilość', addToCart: 'Dodaj do koszyka', added: 'Zapisano w koszyku.', qtyInvalid: 'Podaj poprawną liczbę sztuk w zakresie limitu sklepu.', maxUnits: 'Łączna liczba sztuk przekracza limit zamówienia.', unavailable: 'Katalog jest chwilowo niedostępny. Spróbuj ponownie później.', notFound: 'Nie znaleziono strony (404)', notFoundBody: 'Podany adres sklepu nie istnieje.', goHome: 'Strona główna', subscribeOption: 'Oferta subskrypcyjna', days: 'dni' },
} as const;

function defaultSelectionHref(config: StoreConfig, locale: Locale, products: readonly StarterCatalogueItem[]): string {
  const first = products[0];
  return first ? purchaseHref(config, first, locale) : routes.cart[locale];
}

const itemHref = (p: StarterCatalogueItem, locale: Locale) =>
  p.variantTitle !== undefined ? `${productPath(p.slug, locale)}?sku=${encodeURIComponent(p.sku)}` : productPath(p.slug, locale);

export function StoreHeader({ config, locale }: { config: StoreConfig; locale: Locale }) {
  const t = uiCopy[locale];
  return (
    <header className="store-header"><div className="store-header-inner">
      <a className="brand-link" href={routes.home[locale]}>{config.brand.name}</a>
      <nav className="store-nav" aria-label={t.nav}>
        <a href={routes.catalog[locale]}>{t.catalog}</a><a href={routes.builder[locale]}>{t.builder}</a><a href={routes.cart[locale]}>{t.cart}</a><a href={routes.terms[locale]}>{t.terms}</a><a href={routes.account[locale]}>{t.account}</a>
      </nav>
    </div></header>
  );
}

export function NotFoundView({ locale, alert }: { locale: Locale; alert?: boolean }) {
  const t = uiCopy[locale];
  return (
    <main className="checkout-layout">
      <h1>{t.notFound}</h1>
      {alert ? <p className="refusal" role="alert">{t.unavailable}</p> : <p>{t.notFoundBody}</p>}
      <p><a className="button-link" href={routes.home[locale]}>{t.goHome}</a> · <a href={routes.support[locale]}>{isPolish(locale) ? 'Pomoc' : 'Support'}</a></p>
    </main>
  );
}

const offerPrice = (offer: PageOffer, locale: Locale) =>
  new Intl.NumberFormat(locale, { style: 'currency', currency: offer.priceCurrency }).format(Number(offer.price));

const leadSubscription = (config: StoreConfig, product: StarterCatalogueItem) =>
  product.permittedPurchaseModes.includes('subscription')
  && (config.offer.leadingMode === 'subscription' || !product.permittedPurchaseModes.includes('one_time'));

/** With `offer`, the price that the server's quote accepted for this page. */
function UnitPrice({ config, product, locale, offer }: { config: StoreConfig; product: StarterCatalogueItem; locale: Locale; offer?: PageOffer | undefined }) {
  const leadRecurring = leadSubscription(config, product);
  const [amount, setAmount] = useState<number | null>(leadRecurring && product.recurring?.unitPrice
    ? product.recurring.unitPrice.amountMinor : product.unitPrice.amountMinor);
  useEffect(() => {
    // Published variants already carry the price from the catalogue reader.
    // Seeded products carry a configured reference price that can be superseded.
    if (offer || product.minQuantity !== undefined) return;
    let active = true;
    const mode = leadRecurring ? 'subscription' : 'one_time';
    void requestLiveQuote({ schemaVersion: 1, configuration: config.id, mode,
      cadenceDays: mode === 'subscription' ? config.offer.defaultCadenceDays : null,
      lines: [{ sku: product.sku, quantity: config.offer.minUnits }] }, config.market.currency, locale).then(result => {
      if (active) setAmount(result.ok ? result.quote.lines[0]!.unitMinor : null);
    });
    return () => { active = false; };
  }, [config, product, locale, offer, leadRecurring]);
  return <p className="price" aria-live="polite" {...{ [attribute.value]: 'unit_price' }}>
    {offer ? offerPrice(offer, locale) : amount === null ? (isPolish(locale) ? 'Cena niedostępna' : 'Price unavailable')
      : formatAmount(toDisplayAmount(amount, product.unitPrice.currency), { locale })}
  </p>;
}

function BundleView({ config, locale, card, products }: {
  config: StoreConfig; locale: Locale; card: ReturnType<typeof saleBundleCards>[number]; products: readonly StarterCatalogueItem[];
}) {
  const t = uiCopy[locale];
  const slots = bundleSlots(card);
  const [notice, setNotice] = useState('');
  return <article className="product-card" data-bundle-code={card.code}>
    <form onSubmit={event => {
      event.preventDefault();
      const form = new FormData(event.currentTarget);
      const mode = card.permittedPurchaseModes.find(item => item === form.get('mode'));
      const draft = createBrowserCart(config, () => {}, () => products);
      try {
        const cart = mode && addBundle(config, draft.get(), card, mode, form.getAll('slot').map(String));
        if (!cart) { setNotice(t.unavailable); return; }
        const result = validateCheckoutCart(config, cart, products, 'bundle_only');
        if (!result.ok && result.issues.some(issue => issue.code !== 'minimum_units')) {
          setNotice(result.issues.some(issue => issue.code === 'maximum_units') ? t.maxUnits : t.unavailable);
          return;
        }
        draft.set(cart);
        setNotice(t.added);
      } finally { draft.close(); }
    }}>
      <h3>{card.title[locale]}</h3><p>{card.code}</p>
      {'groups' in card.contents ? slots.map((allowed, index) => (
        <select key={index} name="slot" data-bundle-slot={index} aria-label={`${card.title[locale]} · ${index + 1}`}>
          {allowed.map(sku => <option key={sku} value={sku}>{lineProductLabel(products, sku, locale)}</option>)}
        </select>
      )) : card.contents.map(item => <p key={item.sku}>{item.quantity} × {lineProductLabel(products, item.sku, locale)}</p>)}
      <select name="mode" aria-label={isPolish(locale) ? 'Tryb zakupu' : 'Purchase mode'}>
        {card.permittedPurchaseModes.map(mode => <option key={mode} value={mode}>{purchaseLabel(mode, locale)}</option>)}
      </select>
      <button type="submit">{t.addToCart}</button>
      <p role="status">{notice} {notice === t.added && <a href={routes.cart[locale]}>{t.cart}</a>}</p>
    </form>
  </article>;
}

function ProductGrid({ config, locale, products, catalogueError }: { config: StoreConfig; locale: Locale; products: readonly StarterCatalogueItem[]; catalogueError: string | null }) {
  const t = uiCopy[locale];
  return (
    <div className={`products ${config.offer.layout}`}>
      {catalogueError ? <p className="refusal" role="alert">{t.unavailable}</p> : null}
      {saleBundleCards(config, products).map(card => <BundleView key={card.code} {...{ card, config, products, locale }} />)}
      {products.map(p => (
        <article key={p.sku} className="product-card">
          {p.media ? <img src={p.media} alt={p.mediaAlt[locale]} width={320} height={320} loading="lazy" /> : null}
          <div>
            <h3>{p.name[locale]}</h3>{p.variantTitle ? <p className="small">{p.variantTitle}</p> : null}<p>{p.description[locale]}</p>
            <UnitPrice config={config} product={p} locale={locale} />
            <a href={itemHref(p, locale)}>{t.details}</a>
          </div>
        </article>
      ))}
    </div>
  );
}

export function HomeView({ config, locale, products, catalogueError }: { config: StoreConfig; locale: Locale; products: readonly StarterCatalogueItem[]; catalogueError: string | null }) {
  const t = uiCopy[locale];
  return (
    <main>
      <section className="hero">
        <div>
          <p className="eyebrow">{config.brand.strapline[locale]}</p><h1>{config.copy.heroTitle[locale]}</h1><p>{config.copy.heroBody[locale]}</p>
          <div className="actions">
            <a className="button-link" href={routes.catalog[locale]}>{t.catalog}</a>
            <a className="button-link secondary" href={defaultSelectionHref(config, locale, products)} {...{ [attribute.action]: action.proceed_to_checkout }}>{t.offerCta}</a>
          </div>
        </div>
        {config.media.hero ? <img src={config.media.hero} alt={config.media.heroAlt[locale]} width={320} height={320} /> : null}
      </section>
      <section className="offer-intro"><h2>{config.copy.offerTitle[locale]}</h2><p>{config.copy.offerBody[locale]}</p></section>
      <ProductGrid config={config} locale={locale} products={products} catalogueError={catalogueError} />
      <section className="panel"><h2>{t.preview}</h2><p>{config.brand.description[locale]}</p><p className="small">{t.sandboxOnly}</p><a href={routes.terms[locale]}>{t.terms}</a></section>
    </main>
  );
}

export function CatalogView({ config, locale, products, catalogueError }: { config: StoreConfig; locale: Locale; products: readonly StarterCatalogueItem[]; catalogueError: string | null }) {
  const t = uiCopy[locale];
  return (
    <main>
      <div className="actions"><h1>{t.catalog}</h1><a className="button-link" href={defaultSelectionHref(config, locale, products)} {...{ [attribute.action]: action.proceed_to_checkout }}>{t.offerCta}</a></div>
      <ProductGrid config={config} locale={locale} products={products} catalogueError={catalogueError} />
      <section className="offer-intro"><h2>{config.copy.offerTitle[locale]}</h2><p>{config.copy.offerBody[locale]}</p></section>
    </main>
  );
}

function prop65WarningText(product: StarterCatalogueItem, locale: Locale): string | null {
  const value = product.prop65Warning ?? product.attributes?.prop65Warning;
  if (typeof value === 'string' && value.trim()) return value.trim();
  if (!value || typeof value !== 'object') return null;
  const localized = (value as Record<string, unknown>)[locale] ?? Object.values(value as Record<string, unknown>)[0];
  return typeof localized === 'string' && localized.trim() ? localized.trim() : null;
}

export function Prop65Warnings({ products, locale }: { products: readonly StarterCatalogueItem[]; locale: Locale }) {
  const warnings = new Set(products.map(product => prop65WarningText(product, locale)));
  return <>{[...warnings].map(warning => warning && <aside key={warning} className="prop65-warning" role="note" data-prop65="true">{warning}</aside>)}</>;
}

export function ProductView({ config, locale, products, slug, selections, catalogueError, offers }: {
  config: StoreConfig; locale: Locale; products: readonly StarterCatalogueItem[]; slug: string; selections: readonly string[];
  catalogueError: string | null; offers?: readonly PageOffer[] | undefined;
}) {
  const t = uiCopy[locale];
  const product = selections.length <= 1 ? selectCatalogueProduct(products, slug, selections[0] ?? null) : undefined;
  const [qtyText, setQtyText] = useState(() => String(product?.minQuantity ?? 1));
  const [feedback, setFeedback] = useState<'none' | 'added' | 'qty_invalid' | 'max_units' | 'unavailable'>('none');
  if (!product) return <NotFoundView locale={locale} alert={Boolean(catalogueError)} />;
  const minimum = product.minQuantity ?? 1;
  const siblings = products.filter(item => item.slug === slug && item.sku !== product.sku);
  const subOffer = offers?.find(o => o.mode === 'subscription');
  const oneTimeOffer = offers?.find(o => o.mode === 'one_time');
  const from = (units: number) => isPolish(locale) ? `od ${units} szt.` : `from ${units} units`;
  const soldOut = Boolean(offers?.length) && offers!.every(o => o.availability === 'OutOfStock');
  const recurring = product.recurring?.unitPrice;
  const subscriptionPrice = subOffer
    ? offerPrice(subOffer, locale)
    : recurring && formatAmount(toDisplayAmount(recurring.amountMinor, recurring.currency), { locale });
  const add = () => {
    const count = Number(qtyText);
    if (!Number.isSafeInteger(count) || count < minimum || count > config.offer.maxUnits) { setFeedback('qty_invalid'); return; }
    const storeCart = createBrowserCart(config, () => {}, () => products);
    try {
      const next = addProduct(config, storeCart.get(), product, count);
      const result = validateCheckoutCart(config, next, products);
      if (!result.ok && result.issues.some(issue => issue.code !== 'minimum_units')) {
        setFeedback(result.issues.some(issue => issue.code === 'maximum_units') ? 'max_units'
          : result.issues.some(issue => issue.code === 'quantity_invalid') ? 'qty_invalid' : 'unavailable');
        return;
      }
      storeCart.set(next);
      setFeedback('added');
    } finally { storeCart.close(); }
  };
  return (
    <main><article className="product-detail">
      {product.media ? <img src={product.media} alt={product.mediaAlt[locale]} width={440} height={440} /> : null}
      <div>
        <p><a href={routes.catalog[locale]}>{t.catalog}</a></p><h1>{product.name[locale]}</h1>
        {product.variantTitle ? <p className="small">{lineProductLabel(products, product.sku, locale)}</p> : null}
        {siblings.length > 0 && <div className="actions">{siblings.map(item => <a key={item.sku} className="button-link secondary" href={itemHref(item, locale)}>{item.variantTitle ?? item.name[locale]}</a>)}</div>}
        {product.description[locale] ? <p>{product.description[locale]}</p> : null}
        {product.details[locale] ? <p>{product.details[locale]}</p> : null}
        {product.contents ? <p className="small">{t.packContents}: {product.contents}</p> : null}
        <Prop65Warnings products={[product]} locale={locale} />
        <UnitPrice config={config} product={product} locale={locale} offer={leadSubscription(config, product) ? (subOffer ?? oneTimeOffer) : (oneTimeOffer ?? subOffer)} />
        {oneTimeOffer?.units ? <p className="small">{isPolish(locale) ? 'Zakup jednorazowy' : 'One-time purchase'} {from(oneTimeOffer.units)}</p> : null}
        {product.permittedPurchaseModes.includes('subscription') && subscriptionPrice && (
          <p className="small">
            {t.subscribeOption}: <span {...{ [attribute.value]: 'recurring_total' }}>
              {subscriptionPrice}
            </span> {isPolish(locale) ? 'za sztukę' : 'per unit'} / {subOffer?.billingDurationDays ?? config.offer.defaultCadenceDays} {t.days}
            {subOffer?.units ? `, ${from(subOffer.units)}` : ''}
            {subOffer?.firstOrderPercent
              ? (isPolish(locale)
                ? ` (pierwsze zamówienie z rabatem ${subOffer.firstOrderPercent}% w koszyku)`
                : ` (${subOffer.firstOrderPercent}% first-order discount in cart)`)
              : ''}
          </p>
        )}
        <div className="field"><label htmlFor="product-quantity">{t.quantity}</label><input id="product-quantity" type="number" min={minimum} max={config.offer.maxUnits} value={qtyText} onChange={e => setQtyText(e.target.value)} /></div>
        <div className="actions"><button type="button" onClick={add} disabled={soldOut}>{soldOut ? (isPolish(locale) ? 'Brak w magazynie' : 'Out of stock') : t.addToCart}</button><a className="button-link secondary" href={routes.cart[locale]} {...{ [attribute.action]: action.proceed_to_checkout }}>{t.cart}</a></div>
        <div aria-live="polite">{feedback === 'added' ? <p className="notice">{t.added} <a href={routes.cart[locale]}>{t.cart}</a></p> : feedback === 'qty_invalid' ? <p className="refusal">{t.qtyInvalid}</p> : feedback === 'max_units' ? <p className="refusal">{t.maxUnits}</p> : feedback === 'unavailable' ? <p className="refusal">{t.unavailable}</p> : null}</div>
      </div>
    </article></main>
  );
}
