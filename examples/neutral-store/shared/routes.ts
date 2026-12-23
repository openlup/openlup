import type { Locale, LocaleMarket } from './locales.ts';
import { market as defaultMarket } from '../owned/market.config.ts';
import { exactClientPrefixes, matchesOwnedClientPrefix, productPath, routes, type RouteKey } from './route-table.ts';

export { isPolish } from './locales.ts';
export { exactClientPrefixes, matchesOwnedClientPrefix, productPath, routes, type RouteKey };

export interface ResolvedRoute {
  key: RouteKey | 'product' | 'notFound';
  locale: Locale;
  slug?: string;
}

export function resolveRoute(path: string, market: LocaleMarket = defaultMarket): ResolvedRoute {
  const clean = path.length > 1 ? path.replace(/\/+$/, '') : path;
  for (const [key, locales] of Object.entries(routes)) {
    for (const locale of market.locales) {
      if (locales[locale] === clean) return { key: key as RouteKey, locale };
    }
  }
  for (const locale of market.locales) {
    const prefix = `${routes.catalog[locale]}/`;
    if (clean.startsWith(prefix)) {
      try {
        return { key: 'product', locale, slug: decodeURIComponent(clean.slice(prefix.length)) };
      } catch {
        return { key: 'notFound', locale };
      }
    }
  }
  return { key: 'notFound', locale: market.locales.find(locale => routes.home[locale].length > 1 && clean.startsWith(routes.home[locale])) ?? market.defaultLocale };
}

export function nonSsrOwnedPaths(market: LocaleMarket = defaultMarket): readonly string[] {
  return [...new Set(market.locales.flatMap(locale => [
    routes.cart[locale], routes.builder[locale], routes.completion[locale],
    routes.checkout[locale], `${routes.checkout[locale]}/status`,
    routes.account[locale], routes.auth[locale], routes.callback[locale], routes.repair[locale],
  ]))];
}

export function checkoutCompletionUrl(origin: string, locale: Locale, token: string): URL {
  const url = new URL(routes.completion[locale], origin);
  url.searchParams.set('token', token);
  return url;
}

/** These host destinations are also used in captured demo messages. */
export const messageDestinations: readonly { id: string; route: RouteKey; query?: string; hash?: string }[] = [
  { id: 'T07-01', route: 'builder' },
  { id: 'T07-02', route: 'account' },
  { id: 'T07-03', route: 'repair', query: 'token=invalid-demo-token' },
  { id: 'T07-04', route: 'completion', query: 'order=invalid-demo-order' },
  { id: 'T07-05', route: 'returns' },
  { id: 'T07-06', route: 'terms' },
  { id: 'T07-07', route: 'invoices' },
  { id: 'T07-08', route: 'admin' },
  { id: 'T07-09', route: 'unsubscribe', query: 'token=invalid-demo-token' },
  { id: 'T07-10', route: 'legacyUnsubscribe' },
  { id: 'T07-11', route: 'auth' },
  { id: 'T07-12', route: 'admin', hash: 'partners' },
  { id: 'T07-13', route: 'support' },
  { id: 'T07-14', route: 'tracking', query: 'shipment=invalid-demo-shipment' },
  { id: 'T07-15', route: 'review', query: 'grant=invalid-demo-grant' },
];

/** A provider address that the buyer's page may link: `https:` and no user info, or null. */
export function buyerPaymentAddress(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  let url: URL;
  try { url = new URL(value); } catch { return null; }
  return url.protocol === 'https:' && !url.username && !url.password ? url.href : null;
}
