import { createRoot } from 'react-dom/client';
import { captureCompletionEntry } from '@starter/shared/checkout-browser';
import { configuration } from '@starter/shared/transport';
import { routes } from '@starter/shared/routes';
import type { StoreConfig } from '@starter/shared/config';
import type { Locale } from '@starter/shared/locales';
import './style.css';
import { CartView } from './cart';
import { CheckoutView } from './checkout';
import { ConfiguratorView } from './configurator';
import { CompletionView } from './recovery';

function StoreHeader({ config, locale }: { config: StoreConfig; locale: Locale }) {
  return (
    <header className="store-header">
      <div className="store-header-inner">
        <a className="brand-link" href={routes.catalog[locale]}>{config.brand.name}</a>
        <nav className="store-nav" aria-label={locale === 'pl' ? 'Nawigacja sklepu' : 'Storefront navigation'}>
          <a href={routes.catalog[locale]}>{locale === 'pl' ? 'Katalog' : 'Catalog'}</a>
          <a href={routes.builder[locale]}>{locale === 'pl' ? 'Konfigurator' : 'Build your box'}</a>
          <a href={routes.cart[locale]}>{locale === 'pl' ? 'Koszyk' : 'Cart'}</a>
        </nav>
      </div>
    </header>
  );
}

function NotFoundView({ locale }: { locale: Locale }) {
  return (
    <main className="checkout-layout">
      <h1>{locale === 'pl' ? 'Nie znaleziono strony (404)' : 'Page not found (404)'}</h1>
      <p>{locale === 'pl' ? 'Podany adres sklepu nie istnieje.' : 'The requested storefront route does not exist.'}</p>
      <p><a className="button-link" href={routes.cart[locale]}>{locale === 'pl' ? 'Koszyk' : 'Go to cart'}</a></p>
    </main>
  );
}

// Before configuration is read or anything renders: a completion token or account handoff moves into the document's
// credentials and leaves the address.
captureCompletionEntry();
const root = createRoot(document.getElementById('root')!);
const current = () => location.pathname.replace(/\/+$/u, '');

void configuration().then(({ config, sandboxPayments, ownedClientPaths }) => {
  const sandbox = sandboxPayments === true;
  const knownOwned = (path: string) => config.market.locales.some(item =>
    path === routes.cart[item]
    || path === routes.builder[item]
    || path === routes.completion[item]
    || path === routes.checkout[item]
    || path === `${routes.checkout[item]}/status`);
  // A page of this client that the host also serves with this client: no list means every path, a list names its prefixes.
  const owned = (path: string) => knownOwned(path)
    && (ownedClientPaths === undefined || ownedClientPaths.some(prefix => path === prefix || path.startsWith(`${prefix}/`)));
  const navigate = (to: string) => {
    const url = new URL(to, location.href);
    if (url.origin !== location.origin || !owned(url.pathname.replace(/\/+$/u, ''))) {
      location.assign(url.href);
      return;
    }
    history.pushState(null, '', url.pathname + url.search + url.hash);
    captureCompletionEntry();
    render();
    window.scrollTo(0, 0);
  };
  function render() {
    const path = current();
    const locale = config.market.locales.find(item =>
      path === routes.cart[item]
      || path === routes.builder[item]
      || path === routes.completion[item]
      || path === routes.checkout[item]
      || path === `${routes.checkout[item]}/status`) ?? config.market.defaultLocale;
    document.documentElement.lang = locale;
    const header = <StoreHeader config={config} locale={locale} />;
    if (path === routes.cart[locale]) {
      root.render(<>{header}<CartView key={`${path}${location.search}`} config={config} locale={locale} onNavigate={navigate} /></>);
    } else if (path === routes.builder[locale]) {
      root.render(<>{header}<ConfiguratorView key={path} config={config} locale={locale} onNavigate={navigate} /></>);
    } else if (path === routes.completion[locale] || path === `${routes.checkout[locale]}/status`) {
      root.render(<>{header}<CompletionView key={path} config={config} locale={locale} sandboxPayments={sandbox}
        title={path === routes.completion[locale] ? 'Complete payment' : 'Payment status'} /></>);
    } else if (path === routes.checkout[locale]) {
      root.render(<>{header}<CheckoutView key={path} config={config} locale={locale} sandboxPayments={sandbox} /></>);
    } else {
      root.render(<>{header}<NotFoundView locale={locale} /></>);
    }
  }
  // A link to another page this client serves opens in this document, as the managed pages do, so the purchase credential
  // this document holds reaches completion even when tab storage cannot keep it. It never travels in the address. A link
  // to a path the host serves with another client navigates normally.
  document.addEventListener('click', event => {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const target = event.target instanceof Element ? event.target.closest('a') : null;
    if (!target || target.target || target.hasAttribute('download')) return;
    const url = new URL(target.href, location.href);
    if (url.origin !== location.origin || !owned(url.pathname.replace(/\/+$/u, ''))) return;
    if (url.pathname === location.pathname && url.search === location.search && url.hash) return;
    event.preventDefault();
    navigate(url.pathname + url.search + url.hash);
  });
  window.addEventListener('popstate', render);
  render();
}).catch(() => root.render(<main><p role="alert">Store configuration is unavailable. Try reloading this page.</p></main>));
