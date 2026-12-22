import type { BrowserCart } from '../shared/cart-draft.ts';
import { selectionCadence } from '../shared/cart-draft.ts';
import type { StoreConfig } from '../shared/config.ts';
import { namesOneDay, type LocaleMarket } from '../shared/locales.ts';
import type { CheckoutSelection } from '../shared/offer.ts';
import { isPolish, matchesOwnedClientPrefix, resolveRoute, routes } from '../shared/routes.ts';
import { cartSessionEvent } from '../shared/transport.ts';
import { actWithNewKey, isOperationValue, type OperationValue } from './api.ts';
import type { PageContext } from './context.ts';
import { append, button, el, link } from './dom.ts';

type Snapshot = OperationValue<'account.cart'>;

const shoppingRouteKeys = ['checkout', 'cart', 'builder', 'catalog'] as const;

export function isSplitShoppingClient(ownedClientPaths: readonly string[] | undefined, market: LocaleMarket): boolean {
  return Boolean(ownedClientPaths?.some(prefix =>
    resolveRoute(prefix, market).key === 'product'
    || market.locales.some(locale => shoppingRouteKeys.some(key => matchesOwnedClientPrefix(routes[key][locale], prefix)))));
}

export function canRestoreAccountCart(config: StoreConfig, cart: CheckoutSelection): boolean {
  if (cart.schemaVersion === 2 && config.offer.purchaseSelectionVersion !== 2) return false;
  const cadence = selectionCadence(cart);
  const groups = cart.schemaVersion === 2 ? cart.subscription?.groups : undefined;
  if (groups && (config.offer.independentRenewals !== true || config.quote.acquisition.enabled === true)) return false;
  const cadences = [...(cadence !== null ? [cadence] : []), ...(groups?.map(group => group.cadenceDays) ?? [])];
  return cadences.every(days => config.offer.cadenceDays.includes(days));
}

/** Imported choices and subsequent edits live in this tab only. The guest
 * cart continues to receive guest storage events underneath the overlay. */
export function bindAccountCart(guest: BrowserCart, redraw: () => void) {
  let imported: CheckoutSelection | undefined;
  let scope: string | undefined;
  let comparing = false;
  let expiry: ReturnType<typeof setTimeout> | undefined;
  function forget() {
    clearTimeout(expiry);
    const affected = imported !== undefined || comparing;
    imported = scope = undefined;
    if (affected) redraw();
  }
  window.addEventListener(cartSessionEvent, forget);
  window.addEventListener('pageshow', event => { if (event.persisted) forget(); });
  return {
    get: () => imported ? structuredClone(imported) : guest.get(),
    set(cart: CheckoutSelection) {
      if (imported) imported = structuredClone(cart);
      else guest.set(cart);
    },
    scope: () => scope,
    comparing(value: boolean) { comparing = value; },
    forget,
    accept(value: Snapshot) {
      const remaining = Date.parse(value.sessionExpiresAt) - Date.now();
      if ((scope && scope !== value.scope) || remaining <= 0) { forget(); return false; }
      scope = value.scope;
      clearTimeout(expiry);
      expiry = setTimeout(forget, remaining);
      return true;
    },
    load(cart: CheckoutSelection) { imported = structuredClone(cart); },
    imported: () => Boolean(imported),
  };
}

export function accountCartPanel(context: PageContext, page: HTMLElement, current: () => CheckoutSelection,
  summary: (context: PageContext, cart: CheckoutSelection) => HTMLElement) {
  if (!context.accountCart || !context.catalogueSettled) return;
  const account = context.accountCart;
  const pl = isPolish(context.locale);
  const review = button(pl ? 'Porównaj z koszykiem na koncie' : 'Review account cart', () => request('read'), 'secondary');
  const output = el('div', { role: 'status' });
  const panel = el('section', { class: 'panel', 'data-account-cart': '' }, review, output);
  append(page, panel);
  if (account.imported()) append(panel, button(pl ? 'Wróć do koszyka gościa' : 'Return to guest cart', account.forget, 'secondary'));
  let active = true;
  context.onDispose(() => { active = false; account.comparing(false); });
  let preview: Snapshot | undefined;
  const changed = pl ? 'Koszyk się zmienił. Porównaj ponownie przed zapisem lub wczytaniem.'
    : 'The cart changed. Review it again before saving or loading.';
  const unavailable = pl ? 'Nie udało się potwierdzić koszyka. Porównaj ponownie.'
    : 'Could not confirm the cart. Review it again.';
  async function request(action: 'read' | 'save' | 'load') {
    if (!active || review.disabled) return;
    const before = preview;
    const cart = current();
    const scope = account.scope();
    if (action !== 'read' && !before) return;
    // Include the first in-flight read, before there is a session scope to clear.
    account.comparing(true);
    preview = undefined;
    review.disabled = true;
    output.replaceChildren(context.t('loading'));
    const result = await actWithNewKey('account.cart', action === 'save' && before
      ? { action, scope: before.scope, revision: before.revision, cart }
      : { action: 'read', ...(scope ? { scope } : {}) });
    if (!active) return;
    review.disabled = false;
    if (!result.ok) {
      if (result.code === 'customer_session_required') {
        if (scope) { account.forget(); return; }
        output.replaceChildren(link(context.t('signIn'), routes.auth[context.locale]));
      } else output.replaceChildren(result.code === 'starter_cart_conflict' ? changed : unavailable);
      return;
    }
    const value = result.value;
    if (!isOperationValue('account.cart', value) || (value.saved && value.saved.cart.configuration !== context.config.id)) {
      output.replaceChildren(unavailable);
      return;
    }
    if (!account.accept(value)) return;
    if (action === 'load') {
      // The buyer approved this version only. Never load a replacement
      // published since review, or overwrite edits made during the request.
      if (!value.saved || before?.revision !== value.revision || JSON.stringify(cart) !== JSON.stringify(current())
        || !canRestoreAccountCart(context.config, value.saved.cart)) {
        output.replaceChildren(changed);
        return;
      }
      account.load(value.saved.cart);
      context.navigate(routes.cart[context.locale], { replace: true });
      return;
    }
    preview = value;
    compare(action === 'save');
  }
  function compare(saved = false) {
    if (!preview) return;
    const local = current();
    const remote = preview.saved;
    const actions = el('div', { class: 'actions' });
    output.replaceChildren(el('h3', {}, pl ? 'W tej karcie' : 'In this tab'),
      local.lines.length ? summary(context, local) : context.t('cartEmpty'),
      el('h3', {}, pl ? 'Na koncie' : 'On your account'),
      remote ? summary(context, remote.cart) : context.t('cartEmpty'));
    if (saved) append(output, el('p', {}, pl ? 'Zapisano koszyk.' : 'Cart saved.'));
    if (remote) {
      append(output, el('p', {}, pl ? 'Ważny do ' : 'Available until ', namesOneDay(remote.expiresAt) ? new Date(remote.expiresAt).toLocaleString(context.locale) : remote.expiresAt));
      if (!canRestoreAccountCart(context.config, remote.cart)) {
        append(output, el('p', {}, context.t('purchase_mode_unavailable')));
      } else append(actions, button(pl ? 'Zastąp wybór w tej karcie' : 'Replace this tab’s cart', () => request('load')));
    }
    if (local.lines.length) append(actions, button(remote
      ? pl ? 'Zastąp koszyk na koncie' : 'Replace account cart'
      : pl ? 'Zapisz na koncie' : 'Save to account', () => request('save'), 'secondary'));
    append(output, actions);
  }
  page.addEventListener('input', () => compare());
}
