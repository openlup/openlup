import { captureRecoveryEntry } from './recovery-session.ts';
import './style.css';
import { captureCompletionEntry } from './purchase.ts';
import { copy, type CopyKey } from '../owned/copy.ts';
import { fragments } from '../owned/fragments.ts';
import { watchAccountSession } from '../shared/account-client.ts';
import { assertConfig } from '../shared/config.ts';
import { storeSign } from '../shared/store-sign.ts';
import { matchesOwnedClientPrefix, productPath, resolveRoute, routes, type RouteKey } from '../shared/routes.ts';
import { configuration, storefrontCatalogue } from './api.ts';
import type { StarterCatalogueItem } from '../shared/catalogue-products.ts';
import { settleCatalogueRequest } from '../shared/selection-entry.ts';
import { bindAccountCart, isSplitShoppingClient } from './account-cart.ts';
import { createBrowserCart } from './cart.ts';
import { append, button, el, link } from './dom.ts';
import { price } from './buyer-view.ts';
import type { PageContext } from './context.ts';
import { homePage, catalogPage, productPage, builderPage, cartPage } from './pages/storefront.ts';
import { checkoutPage, completionPage, repairPage } from './pages/checkout.ts';
import { accountPage, invoicesPage, authPage, callbackPage } from './pages/account.ts';
import { classicEditorPage } from './pages/classic-editor.ts';
import { sizedEditorPage } from './pages/sized-editor.ts';
import { operatorPage } from './pages/operator.ts';
import { acquisitionPage, partnersPage, researchPage } from './pages/participation.ts';
import { returnsPage, termsPage, reviewPage, unsubscribePage, supportPage,
  trackingPage, destinationsPage, limitsPage } from './pages/destinations.ts';

captureCompletionEntry();
captureRecoveryEntry();

const root = document.querySelector<HTMLElement>('#app');
if (!root) throw new Error('starter_root_missing');

const pages: Record<RouteKey | 'product' | 'notFound', (context: PageContext) => HTMLElement> = {
  home: homePage,
  catalog: catalogPage,
  product: productPage,
  builder: builderPage,
  cart: cartPage,
  checkout: checkoutPage,
  account: accountPage,
  classicEdit: classicEditorPage,
  sizedEdit: sizedEditorPage,
  repair: repairPage,
  completion: completionPage,
  returns: returnsPage,
  terms: termsPage,
  invoices: invoicesPage,
  admin: operatorPage,
  unsubscribe: unsubscribePage,
  legacyUnsubscribe: unsubscribePage,
  auth: authPage,
  callback: callbackPage,
  support: supportPage,
  tracking: trackingPage,
  review: reviewPage,
  acquisition: acquisitionPage,
  research: researchPage,
  partners: partnersPage,
  limits: limitsPage,
  destinations: destinationsPage,
  notFound: context => el('section', {}, el('h1', {}, context.t('notFound')),
    el('p', {}, context.t('notFoundBody')), link(context.t('home'), routes.home[context.locale])),
};

async function start(): Promise<void> {
  const response = await configuration();
  const config = response.config;
  assertConfig(config);
  const notices = new Set<'storageUnavailable' | 'cartReset' | 'storageChanged'>();
  let renderReady = false;
  let products: readonly StarterCatalogueItem[] | undefined;
  let catalogueError: string | undefined;
  const cart = createBrowserCart(config, kind => {
    notices.add(kind);
    if (renderReady) render(false);
  }, () => products);
  // A full navigation into a separately owned shopping route would lose the tab's
  // imported selection. Leave that integration to the owned client.
  const splitShopping = isSplitShoppingClient(response.ownedClientPaths, config.market);
  const accountCart = response.accountCart && !splitShopping
    ? bindAccountCart(cart, () => {
      if (['cart', 'checkout', 'builder', 'product', 'catalog', 'home'].includes(resolveRoute(location.pathname, config.market).key)) render(false);
    }) : undefined;
  const required = config.purchase.deliveryAlignment;
  const saleRoutes = ['home', 'catalog', 'product', 'cart', 'builder', 'checkout'];
  let catalogueSettled = false;
  let navigation = 0;
  // The page on screen's disposers: every render runs them before it builds the next page and replaces the content.
  const disposers: Array<() => void> = [];
  function navigate(path: string, options: { replace?: boolean } = {}): void {
    if (!path.startsWith('/') || path.startsWith('//')) throw new Error('starter_navigation_not_local');
    const destination = new URL(path, location.origin);
    const target = destination.pathname;
    if (response.ownedClientPaths?.some(prefix => matchesOwnedClientPrefix(target, prefix))) {
      if (options.replace) location.replace(path);
      else location.assign(path);
      return;
    }
    if (options.replace) history.replaceState(null, '', path);
    else history.pushState(null, '', path);
    enterPage();
  }
  function render(focus: boolean): void {
    for (const dispose of disposers.splice(0)) dispose();
    captureCompletionEntry();
    captureRecoveryEntry();
    const route = resolveRoute(location.pathname, config.market);
    const locale = route.locale;
    const sale = saleRoutes.includes(route.key);
    let active = true;
    if (accountCart) disposers.push(() => { active = false; });
    const context: PageContext = {
      config, locale, route, query: new URLSearchParams(location.search), fragments,
      catalogueProducts: required && !sale ? config.offer.products
        : products ?? (catalogueError || required ? [] : config.offer.products), ...(catalogueError ? { catalogueError } : {}), catalogueSettled,
      t: key => copy[locale][key],
      money: amountMinor => price({ locale }, { amountMinor, currency: config.market.currency }),
      ...(accountCart ? { accountCart } : {}),
      ...(response.capabilities ? { capabilities: response.capabilities } : {}),
      getCart: accountCart?.get ?? cart.get,
      setCart: accountCart ? value => { if (active) accountCart.set(value); } : cart.set,
      navigate,
      onDispose: callback => { disposers.push(callback); },
    };
    document.documentElement.lang = locale;
    // The host puts the sign on the page. Keep its language with the route.
    const sign = storeSign(config, locale), signElement = document.querySelector('[data-openlup-store-sign]');
    if (sign && signElement) signElement.textContent = sign;
    let content: HTMLElement;
    try {
      content = required && sale && !catalogueSettled ? el('p', { role: 'status' }, context.t('loading')) : pages[route.key](context);
      if (['invoices', 'classicEdit', 'sizedEdit'].includes(route.key)) {
        context.onDispose(watchAccountSession(() => content.isConnected));
      }
    } catch {
      for (const dispose of disposers.splice(0)) {
        try { dispose(); } catch { /* ignore cleanup errors during error fallback */ }
      }
      content = renderErrorFallback(locale, 'starter_render_failed', routes.home[locale]);
    }
    const main = el('main', { id: 'content', tabindex: '-1' }, content);
    root!.replaceChildren(link(context.t('skip'), location.pathname + location.search + '#content', 'skip-link'),
      ...(sign ? [] : [el('div', { class: 'demo-banner' }, context.t('demo'))]),
      shellHeader(context),
      el('div', { class: 'notices', 'aria-live': 'polite' },
        ...[...notices].map(kind => el('p', { class: 'notice' }, context.t(kind)))),
      main, shellFooter(context));
    const title = main.querySelector('h1')?.textContent ?? config.brand.name;
    document.title = `${title} · ${config.brand.name}`;
    const tokens: Record<string, string> = {
      '--ink': config.theme.ink, '--paper': config.theme.paper, '--accent': config.theme.accent,
      '--accent-ink': config.theme.accentInk, '--border': config.theme.border,
    };
    for (const [name, value] of Object.entries(tokens)) document.documentElement.style.setProperty(name, value);
    if (focus) { main.focus(); window.scrollTo(0, 0); }
    if (location.hash) document.getElementById(location.hash.slice(1))?.scrollIntoView();
  }
  window.addEventListener('popstate', () => enterPage());
  document.addEventListener('click', event => {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const target = event.target instanceof Element ? event.target.closest('a') : null;
    if (!target || target.target || target.hasAttribute('download')) return;
    const url = new URL(target.href, location.href);
    if (url.origin !== location.origin || url.pathname.startsWith('/api/')) return;
    if (url.pathname === location.pathname && url.search === location.search && url.hash) return;
    event.preventDefault();
    navigate(url.pathname + url.search + url.hash);
  });
  window.addEventListener('beforeunload', () => cart.close());
  renderReady = true;
  enterPage(true);

  function enterPage(initial = false): void {
    const entry = ++navigation;
    const key = resolveRoute(location.pathname, config.market).key;
    // Published cards share one price snapshot per list visit. Local redraws keep that snapshot.
    const refresh = required ? saleRoutes.includes(key) : key === 'home' || key === 'catalog';
    if (catalogueSettled && !refresh) return render(true);
    catalogueSettled = false;
    catalogueError = undefined;
    products = undefined;
    render(!initial);
    void settleCatalogueRequest(storefrontCatalogue, result => {
      if (entry !== navigation) return;
      if (!result.ok && (required || result.code !== 'host_binding_required')) {
        catalogueError = result.code;
        return;
      }
      products = result.ok ? result.products : config.offer.products;
      cart.reconcile();
    }).then(failure => {
      if (entry !== navigation) return;
      if (failure) {
        products = undefined;
        catalogueError = failure;
      }
      catalogueSettled = true;
      if (['home', 'catalog', 'product', 'cart', 'builder'].includes(key)
        || (key === 'checkout' && root?.querySelector('form') === null)) render(false);
    }).catch(() => { /* Render boundary handles route failures; avoid unhandled rejection. */ });
  }
}

function renderErrorFallback(locale: keyof typeof copy, code: string, homeHref?: string): HTMLElement {
  const reload = button(copy[locale].reload, () => { location.reload(); });
  return el('section', { class: 'panel', role: 'alert' },
    el('h1', {}, copy[locale].applicationUnavailable),
    el('p', {}, copy[locale].error),
    el('code', {}, code),
    el('div', { class: 'actions' }, reload, homeHref ? link(copy[locale].home, homeHref) : null));
}

function shellHeader(context: PageContext): HTMLElement {
  const nav = el('nav', { 'aria-label': context.t('home') });
  const keys: Array<[RouteKey, CopyKey]> = [
    ['catalog', 'catalog'], ['builder', 'builder'], ['cart', 'cart'], ['account', 'account'],
  ];
  for (const [key, label] of keys) {
    const item = link(context.t(label), routes[key][context.locale]);
    if (context.route.key === key) item.setAttribute('aria-current', 'page');
    append(nav, item);
  }
  const languages = context.config.market.locales.filter(locale => locale !== context.locale).map(alternate => {
    const alternatePath = context.route.key === 'product'
      ? productPath(context.route.slug ?? '', alternate)
      : context.route.key === 'notFound' ? routes.home[alternate] : routes[context.route.key][alternate];
    const language = link(copy[alternate][({ en: 'languageEnglish', pl: 'languagePolish' } as const)[alternate]], alternatePath + location.search);
    language.hreflang = alternate;
    language.lang = alternate;
    return language;
  });
  return el('header', { class: 'site-header' },
    link(context.config.brand.name, routes.home[context.locale], 'wordmark'), nav, ...languages);
}

function shellFooter(context: PageContext): HTMLElement {
  const links: Array<[RouteKey, CopyKey]> = [
    ['returns', 'returns'], ['terms', 'terms'], ['support', 'support'], ['partners', 'partners'],
    ['acquisition', 'acquisition'], ['research', 'research'], ['review', 'review'],
    ['destinations', 'destinations'], ['admin', 'admin'],
  ];
  // A form that the store turned off gets no link.
  const features: Partial<Record<RouteKey, boolean>> = context.config.features;
  return el('footer', {}, el('p', {}, context.config.brand.description[context.locale]),
    el('nav', { 'aria-label': context.t('support') },
      ...links.filter(([key]) => features[key] !== false).map(([key, label]) => link(context.t(label), routes[key][context.locale]))),
    el('p', { class: 'small muted' }, context.t('preview')));
}

void start().catch(() => {
  const locale = resolveRoute(location.pathname).locale;
  document.documentElement.lang = locale;
  document.title = copy[locale].applicationUnavailable;
  root.replaceChildren(el('main', { id: 'content', tabindex: '-1' },
    renderErrorFallback(locale, 'starter_configuration_unavailable')));
});
