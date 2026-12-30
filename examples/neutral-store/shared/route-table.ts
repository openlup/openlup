import type { Locale, LocaleCopy } from './locales.ts';

export const routes = {
  home: { en: '/', pl: '/pl' },
  catalog: { en: '/products', pl: '/produkty' },
  builder: { en: '/build-your-box', pl: '/skomponuj-pakiet' },
  cart: { en: '/cart', pl: '/koszyk' },
  checkout: { en: '/checkout', pl: '/zamowienie' },
  account: { en: '/account', pl: '/konto' },
  classicEdit: { en: '/account/edit-package', pl: '/konto/edytuj-pakiet' },
  sizedEdit: { en: '/account/edit-sizes', pl: '/konto/edytuj-rozmiary' },
  repair: { en: '/account/payment/recover', pl: '/konto/platnosc/napraw' },
  completion: { en: '/account/complete-payment', pl: '/konto/dokoncz-platnosc' },
  returns: { en: '/returns', pl: '/zwroty' },
  terms: { en: '/terms', pl: '/regulamin' },
  invoices: { en: '/account/orders', pl: '/konto/zamowienia' },
  admin: { en: '/admin', pl: '/pl/admin' },
  unsubscribe: { en: '/unsubscribe', pl: '/pl/unsubscribe' },
  legacyUnsubscribe: { en: '/unsubscribe/legacy', pl: '/pl/unsubscribe/legacy' },
  auth: { en: '/auth/sign-in', pl: '/pl/auth/sign-in' },
  callback: { en: '/auth/callback', pl: '/pl/auth/callback' },
  support: { en: '/support', pl: '/pomoc' },
  tracking: { en: '/tracking', pl: '/przesylka' },
  review: { en: '/review', pl: '/opinia' },
  acquisition: { en: '/participate', pl: '/zgloszenie' },
  research: { en: '/research', pl: '/badanie' },
  partners: { en: '/partners', pl: '/partnerzy' },
  limits: { en: '/limits', pl: '/ograniczenia' },
  destinations: { en: '/destinations', pl: '/linki' },
} as const satisfies Record<string, LocaleCopy<string>>;

export type RouteKey = keyof typeof routes;

export function isConfigurationId(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 80 && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value);
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** A fresh checkout creation that obtains its key lock later than this after the
 * host received it is refused, so "no order under this key" becomes final once a
 * caller's own request timeout plus this bound have passed. A code constant. */
export const checkoutLateCreateMs = 15_000;
/** The browser gives up on an action request after this. A code constant. */
export const actionRequestTimeoutMs = 20_000;

/** Managed create metadata stays outside the idempotent request body. */
export const checkoutScopeHeader = 'x-starter-checkout-scope';

/** Sandbox payment simulate outcome button attribute used by the proof kit. */
export const sandboxOutcomeAttribute = 'data-starter-sandbox-outcome';

/** The tab-storage purchase record key for one store configuration. */
export const purchaseRecordKey = (configuration: string) => `neutral-store:purchase:v2:${configuration}`;

export function isStoreOperation(value: string): value is `store.${string}` {
  return /^store\.[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*$/u.test(value);
}

export function productPath(slug: string, locale: Locale): string {
  return `${routes.catalog[locale]}/${encodeURIComponent(slug)}`;
}

const allExactClientPrefixes: readonly string[] = [
  ...new Set([...Object.values(routes.home), ...Object.values(routes.account)]),
];

export function exactClientPrefixes(): readonly string[] {
  return allExactClientPrefixes;
}

export function matchesOwnedClientPrefix(path: string, prefix: string): boolean {
  const clean = path.length > 1 ? path.replace(/\/+$/u, '') : path;
  if (allExactClientPrefixes.includes(prefix)) return clean === prefix;
  return clean === prefix || clean.startsWith(`${prefix}/`);
}

export function buildSelectionEntryPath(locale: Locale, mode: 'one_time' | 'subscription', sku: string, units: number): string {
  const query = new URLSearchParams([['mode', mode], ['line', `${sku}:${units}`]]);
  return `${routes.cart[locale]}?${query}`;
}
