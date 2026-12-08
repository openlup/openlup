import { createRoot } from 'react-dom/client';
import { captureCompletionEntry } from '@starter/shared/checkout-browser';
import { configuration } from '@starter/shared/transport';
import { routes } from '@starter/shared/routes';
import './style.css';
import { CheckoutView } from './checkout';
import { CompletionView } from './recovery';

// Before configuration is read or anything renders: a completion token or account handoff moves into the document's
// credentials and leaves the address.
captureCompletionEntry();
const root = createRoot(document.getElementById('root')!);
const current = () => location.pathname.replace(/\/+$/u, '');

void configuration().then(({ config, sandboxPayments, ownedClientPaths }) => {
  const sandbox = sandboxPayments === true;
  // A page of this client that the host also serves with this client: no list means every path, a list names its prefixes.
  const owned = (path: string) => config.market.locales.some(item => path === routes.completion[item]
    || path === routes.checkout[item] || path === `${routes.checkout[item]}/status`)
    && (ownedClientPaths === undefined || ownedClientPaths.some(prefix => path === prefix || path.startsWith(`${prefix}/`)));
  function render() {
    const path = current();
    const locale = config.market.locales.find(item => path === routes.completion[item]
      || path === routes.checkout[item] || path === `${routes.checkout[item]}/status`) ?? config.market.defaultLocale;
    document.documentElement.lang = locale;
    if (path === routes.completion[locale] || path === `${routes.checkout[locale]}/status`) {
      root.render(<CompletionView key={path} config={config} locale={locale} sandboxPayments={sandbox}
        title={path === routes.completion[locale] ? 'Complete payment' : 'Payment status'} />);
    } else root.render(<CheckoutView key={path} config={config} locale={locale} sandboxPayments={sandbox} />);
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
    history.pushState(null, '', url.pathname + url.search + url.hash);
    captureCompletionEntry();
    render();
    window.scrollTo(0, 0);
  });
  window.addEventListener('popstate', render);
  render();
}).catch(() => root.render(<main><p role="alert">Store configuration is unavailable. Try reloading this page.</p></main>));
