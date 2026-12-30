import { createRoot, hydrateRoot, type Root } from 'react-dom/client';
import type { ProductOfferFacts } from '@openlup/platform/marketing';
import { captureRecoveryEntry } from '@starter/shared/account-client';
import { captureCompletionEntry } from '@starter/shared/checkout-browser';
import { selectCatalogueProduct } from '@starter/shared/cart-draft';
import type { StarterCatalogueItem } from '@starter/shared/catalogue-products';
import { isPolish, matchesOwnedClientPrefix, resolveRoute, routes } from '@starter/shared/routes';
import { configuration, storefrontCatalogue } from '@starter/shared/transport';
import './style.css';
import { AccountView } from './account';
import { AuthView } from './auth';
import { PaymentRepairView } from './payment-repair';
import { ReturnsView, TermsView } from './terms';
import { CartView } from './cart';
import { CheckoutView } from './checkout';
import { ConfiguratorView } from './configurator';
import { CompletionView } from './recovery';
import { CatalogView, HomeView, NotFoundView, ProductView, StoreHeader } from './storefront-views';

function readSsrState(): {
  catalogueProducts?: readonly StarterCatalogueItem[];
  catalogueError?: string | null;
  offersBySku?: Readonly<Record<string, readonly ProductOfferFacts[]>>;
} | null {
  try {
    const raw = document.querySelector('script[data-openlup-ssr]')?.textContent;
    return raw ? JSON.parse(raw) as {
      catalogueProducts?: readonly StarterCatalogueItem[];
      catalogueError?: string | null;
      offersBySku?: Readonly<Record<string, readonly ProductOfferFacts[]>>;
    } : null;
  } catch {
    return null;
  }
}

captureCompletionEntry();
captureRecoveryEntry();
const mountNode = document.getElementById('root')!;
const initialSsr = readSsrState();
const cleanPath = (path = location.pathname) => (path.length > 1 ? path.replace(/\/+$/u, '') : path);

const validThemeHex = /^#[0-9a-fA-F]{6}$/u;

void configuration().then(({ config, sandboxPayments, ownedClientPaths }) => {
  const theme = config.theme;
  if (theme) {
    const tokens: readonly [string, unknown][] = [
      ['--ink', theme.ink],
      ['--paper', theme.paper],
      ['--accent', theme.accent],
      ['--accent-ink', theme.accentInk],
      ['--border', theme.border],
    ];
    for (const [name, value] of tokens) {
      if (typeof value === 'string' && validThemeHex.test(value)) {
        document.documentElement.style.setProperty(name, value);
      }
    }
  }
  const sandbox = sandboxPayments === true;
  // A direct cart, builder or checkout visit has no server-rendered catalogue.
  // Only an explicitly unbound store without alignment requirements uses configured products.
  let catalogue = initialSsr;
  let navigation = 0, shown = '';
  const required = config.purchase.deliveryAlignment;
  // The catalogue action omits offer prices, intervals and stock. A product link and going back to a product use a
  // fresh SSR document. When alignment is required, so does every step away from a product.
  const productDocument = required && resolveRoute(cleanPath(), config.market).key === 'product';
  const knownOwned = (path: string) => {
    const route = resolveRoute(path, config.market);
    if (productDocument || route.key === 'product') return false;
    if (['home', 'catalog', 'product', 'account', 'auth', 'callback', 'repair', 'returns', 'terms'].includes(route.key)) return true;
    return config.market.locales.some(item =>
      path === routes.cart[item] || path === routes.builder[item] || path === routes.completion[item]
      || path === routes.checkout[item] || path === `${routes.checkout[item]}/status`);
  };
  const owned = (path: string) => knownOwned(path) && (ownedClientPaths === undefined
    || ownedClientPaths.some(prefix => matchesOwnedClientPrefix(path, prefix)));
  let root: Root | undefined;
  const mount = (node: React.ReactElement, hydrate: boolean) => {
    if (!root) {
      if (hydrate && mountNode.hasChildNodes()) { root = hydrateRoot(mountNode, node); return; }
      root = createRoot(mountNode);
    }
    root.render(node);
  };
  const render = async (canHydrate: boolean) => {
    const entry = ++navigation;
    shown = location.pathname + location.search;
    const path = cleanPath();
    const route = resolveRoute(path, config.market);
    const locale = config.market.locales.find(item =>
      path === routes.cart[item] || path === routes.builder[item] || path === routes.completion[item]
      || path === routes.checkout[item] || path === `${routes.checkout[item]}/status`) ?? route.locale;
    document.documentElement.lang = locale;
    // Refresh prices on each list visit and eligibility on every opted-in shopping visit.
    if (!canHydrate && (required || route.key === 'home' || route.key === 'catalog')) catalogue = null;
    const header = <StoreHeader config={config} locale={locale} />;
    const pl = isPolish(locale);
    if (!catalogue?.catalogueProducts && ['home', 'catalog', 'product', 'cart', 'builder', 'checkout'].includes(route.key)) {
      mount(<>{header}<main><p role="status">{pl ? 'Wczytywanie…' : 'Loading…'}</p></main></>, false);
      const result = await storefrontCatalogue().catch(() => ({ ok: false as const, code: 'starter_catalogue_unavailable' }));
      if (entry !== navigation) return;
      catalogue = result.ok ? { catalogueProducts: result.products }
        : !required && result.code === 'host_binding_required' ? { catalogueProducts: config.offer.products }
        : { catalogueProducts: [], catalogueError: result.code };
    }
    const catalogueError = catalogue?.catalogueError ?? null;
    const products = catalogueError ? [] : catalogue?.catalogueProducts ?? [];
    let body: React.ReactElement;
    let isSsr = false;
    let pageTitle = config.brand.name;
    if (route.key === 'home') {
      isSsr = true;
      pageTitle = `${config.copy.heroTitle[locale]} — ${config.brand.name}`;
      body = <HomeView key={entry} config={config} locale={locale} products={products} catalogueError={catalogueError} />;
    } else if (route.key === 'catalog') {
      isSsr = true;
      pageTitle = `${pl ? 'Katalog' : 'Catalog'} — ${config.brand.name}`;
      body = <CatalogView key={entry} config={config} locale={locale} products={products} catalogueError={catalogueError} />;
    } else if (route.key === 'product') {
      isSsr = true;
      const slug = route.slug ?? '';
      const skuSelection = new URLSearchParams(location.search).getAll('sku');
      const matched = skuSelection.length <= 1 ? selectCatalogueProduct(products, slug, skuSelection[0] ?? null) : undefined;
      pageTitle = `${matched ? matched.name[locale] : (pl ? 'Nie znaleziono produktu' : 'Product not found')} — ${config.brand.name}`;
      body = <ProductView key={`${slug}:${location.search}`} config={config} locale={locale} products={products} slug={slug}
        selections={skuSelection} catalogueError={catalogueError} offers={matched && catalogue?.offersBySku?.[matched.sku]} />;
    } else if (path === routes.cart[locale]) {
      pageTitle = `${pl ? 'Koszyk' : 'Cart'} — ${config.brand.name}`;
      body = <CartView key={`${path}${location.search}`} config={config} locale={locale} products={products}
        catalogueUnavailable={Boolean(catalogueError)} onNavigate={navigate} />;
    } else if (path === routes.builder[locale]) {
      pageTitle = `${pl ? 'Konfigurator' : 'Build your box'} — ${config.brand.name}`;
      body = <ConfiguratorView key={path} config={config} locale={locale} products={products} onNavigate={navigate} />;
    } else if (path === routes.completion[locale] || path === `${routes.checkout[locale]}/status`) {
      pageTitle = `${path === routes.completion[locale] ? (pl ? 'Dokończ płatność' : 'Complete payment') : (pl ? 'Status płatności' : 'Payment status')} — ${config.brand.name}`;
      body = <CompletionView key={path} config={config} locale={locale} sandboxPayments={sandbox}
        title={path === routes.completion[locale] ? 'Complete payment' : 'Payment status'} />;
    } else if (path === routes.checkout[locale]) {
      pageTitle = `${pl ? 'Kasa' : 'Checkout'} — ${config.brand.name}`;
      body = <CheckoutView key={path} config={config} locale={locale} products={products} sandboxPayments={sandbox}
        catalogueUnavailable={Boolean(catalogueError)}
        layout={new URLSearchParams(location.search).get('layout') === 'steps' ? 'steps' : 'single'} />;
    } else if (route.key === 'account') {
      pageTitle = `${pl ? 'Konto klienta' : 'Account'} — ${config.brand.name}`;
      body = <AccountView key={path} config={config} locale={locale} onNavigate={navigate} />;
    } else if (route.key === 'auth' || route.key === 'callback') {
      pageTitle = `${pl ? 'Logowanie' : 'Sign in'} — ${config.brand.name}`;
      body = <AuthView key={path} config={config} locale={locale} isCallback={route.key === 'callback'} onNavigate={navigate} />;
    } else if (route.key === 'repair') {
      pageTitle = `${pl ? 'Aktualizacja płatności' : 'Payment repair'} — ${config.brand.name}`;
      body = <PaymentRepairView key={path + location.search} config={config} locale={locale} />;
    } else if (route.key === 'returns') {
      isSsr = true;
      pageTitle = `${pl ? 'Zwroty i wymiana' : 'Returns & Exchanges'} — ${config.brand.name}`;
      body = <ReturnsView locale={locale} returnsDays={config.legal.returnsDays} />;
    } else if (route.key === 'terms') {
      isSsr = true;
      pageTitle = `${pl ? 'Regulamin' : 'Terms'} — ${config.brand.name}`;
      body = <TermsView locale={locale} returnsDays={config.legal.returnsDays} />;
    } else {
      isSsr = initialSsr !== null;
      pageTitle = `${pl ? 'Nie znaleziono strony' : 'Page not found'} — ${config.brand.name}`;
      body = <NotFoundView locale={locale} />;
    }
    if (catalogueError && ['cart', 'builder', 'checkout'].includes(route.key)) {
      body = <><p className="refusal" role="alert">{pl ? 'Katalog jest chwilowo niedostępny. Odśwież stronę.' : 'The catalog is unavailable. Reload the page.'}</p>{body}</>;
    }
    document.title = pageTitle;
    mount(<>{header}{body}</>, canHydrate && isSsr);
  };
  function navigate(to: string) {
    const url = new URL(to, location.href);
    if (url.origin !== location.origin || !owned(cleanPath(url.pathname))) {
      location.assign(url.href);
      return;
    }
    history.pushState(null, '', url.pathname + url.search + url.hash);
    captureCompletionEntry();
    captureRecoveryEntry();
    void render(false);
    window.scrollTo(0, 0);
  }
  document.addEventListener('click', event => {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const target = event.target instanceof Element ? event.target.closest('a') : null;
    if (!target || target.target || target.hasAttribute('download')) return;
    const url = new URL(target.href, location.href);
    if (url.origin !== location.origin || !owned(cleanPath(url.pathname))) return;
    if (url.pathname === location.pathname && url.search === location.search && url.hash) return;
    event.preventDefault();
    navigate(url.pathname + url.search + url.hash);
  });
  if (productDocument) {
    window.addEventListener('pageshow', event => { if (event.persisted) location.reload(); });
  } else {
    window.addEventListener('popstate', () => {
      captureRecoveryEntry();
      if (owned(cleanPath())) void render(false);
      // A link inside the page also comes here. It keeps the page.
      else if (shown !== location.pathname + location.search) location.reload();
    });
  }
  return render(true);
}).catch(() => createRoot(mountNode).render(<main><p role="alert">Store configuration is unavailable. Try reloading this page.</p></main>));
