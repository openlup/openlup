import type { Product } from '../shared/config.ts';
import { bindCatalogueOffers, smallestCart, type Cart, type OfferQuote } from '../shared/offer.ts';
import { requestLiveQuote } from '../shared/transport.ts';
import { quoteCopy, quoteRefusalCopy, isQuoteRefusalCode } from '../owned/quote-copy.ts';
import type { PageContext } from './context.ts';
import { el } from './dom.ts';
import { isPolish } from '../shared/routes.ts';

/**
 * A quote with acquisition terms carries discounts, over its first two deliveries, that only a first subscription
 * gets. A later quote for a known buyer drops them, so the price is announced with that condition.
 */
export function firstOrderNote(context: PageContext, quote: object): HTMLElement | null {
  return 'acquisitionTerms' in quote && quote.acquisitionTerms !== undefined
    ? el('p', { 'data-first-order-discount': '' }, isPolish(context.locale)
      ? 'Rabat powitalny obowiązuje tylko przy pierwszej subskrypcji.'
      : 'The welcome discount applies to your first subscription only.')
    : null;
}

/** The display predicate moved to the shared review; preview and checkout keep this import. */
export { isOfferQuoteView } from '../shared/checkout-review.ts';

const generations = new WeakMap<HTMLElement, number>();
export function clearLiveQuote(target: HTMLElement): void {
  generations.set(target,(generations.get(target) ?? 0) + 1);
}
/** Display native mode prices; a failed refresh withholds the previous amount. */
export async function refreshLiveQuote(context: PageContext, cart: Cart, target: HTMLElement,
  render: (quote: OfferQuote) => void): Promise<void> {
  clearLiveQuote(target); const own = generations.get(target);
  target.replaceChildren(el('p', {},quoteCopy[context.locale].loading));
  const result = await requestLiveQuote(cart, context.config.market.currency, context.locale);
  if (generations.get(target) !== own || !target.isConnected) return;
  if (!result.ok) {
    target.replaceChildren(el('p', {}, isQuoteRefusalCode(result.code)
      ? quoteRefusalCopy[context.locale][result.code] : quoteCopy[context.locale].unavailable)); return;
  }
  render(result.quote);
}
export function nativeUnitPrice(context: PageContext, product: Product): HTMLElement {
  const target = el('div', { class: 'price', 'aria-live': 'polite', 'data-openlup-value': 'unit_price' });
  const published = context.catalogueProducts.find(item => item.sku === product.sku && item.minQuantity !== undefined);
  const saved = context.getCart();
  const cartMode = saved.schemaVersion === 2 ? 'one_time' : saved.mode;
  const mode = !product.permittedPurchaseModes.includes(cartMode) ? product.permittedPurchaseModes[0]! : cartMode;
  if (published && ['home', 'catalog'].includes(context.route.key)) {
    target.textContent = context.money(published.unitPrice.amountMinor);
    return target;
  }
  // The quote refuses a cart below the store's minimum product amount, so ask for the smallest cart that reaches it.
  const smallest = smallestCart(bindCatalogueOffers(context.config, context.catalogueProducts), published ?? product, mode);
  const cart: Cart = smallest.ok ? smallest.cart : { schemaVersion: 1,configuration: context.config.id,mode,
    cadenceDays: mode === 'subscription' ? context.config.offer.defaultCadenceDays : null,
    lines: [{ sku: product.sku,quantity: Math.max(published?.minQuantity ?? 1, context.config.offer.minUnits) }] };
  queueMicrotask(() => { if (target.isConnected) void refreshLiveQuote(context,cart,target,quote => {
    const line = quote.lines.find(item => item.sku === product.sku);
    target.replaceChildren(el('span', {},line && Number.isSafeInteger(line.unitMinor)
      ? context.money(line.unitMinor) : quoteCopy[context.locale].unavailable));
  }); });
  return target;
}
