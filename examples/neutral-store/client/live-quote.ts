import type { Product } from '../shared/config.ts';
import type { Cart, OfferQuote } from '../shared/offer.ts';
import { isOfferQuoteView } from '../shared/checkout-review.ts';
import { quoteCopy, quoteRefusalCopy, isQuoteRefusalCode } from '../owned/quote-copy.ts';
import type { PageContext } from './context.ts';
import { actWithNewKey } from './api.ts';
import { el } from './dom.ts';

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
  const result = await actWithNewKey('offer.validate',{ cart,acquisitionCapability: 'subscription-acquisition.v1' });
  if (generations.get(target) !== own || !target.isConnected) return;
  const quote = result.ok && isOfferQuoteView(result.value) ? result.value : null;
  if (!quote || quote.currency !== context.config.market.currency || quote.mode !== cart.mode
    || quote.lines.length !== cart.lines.length || !cart.lines.every(line =>
      quote.lines.filter(item => item.sku === line.sku && item.quantity === line.quantity).length === 1)) {
    target.replaceChildren(el('p', {}, !result.ok && isQuoteRefusalCode(result.code)
      ? quoteRefusalCopy[context.locale][result.code] : quoteCopy[context.locale].unavailable)); return;
  }
  render(quote);
}
export function nativeUnitPrice(context: PageContext, product: Product): HTMLElement {
  const target = el('div', { class: 'price', 'aria-live': 'polite' });
  const published = context.catalogueProducts.find(item => item.sku === product.sku && item.minQuantity !== undefined);
  const cartMode = context.getCart().mode;
  const mode = published && !product.permittedPurchaseModes.includes(cartMode) ? product.permittedPurchaseModes[0]! : cartMode;
  if (published && ['home', 'catalog'].includes(context.route.key)) {
    target.textContent = context.money(published.unitPrice.amountMinor);
    return target;
  }
  const cart: Cart = { schemaVersion: 1,configuration: context.config.id,mode,
    cadenceDays: mode === 'subscription' ? context.config.offer.defaultCadenceDays : null,
    lines: [{ sku: product.sku,quantity: Math.max(published?.minQuantity ?? 1, context.config.offer.minUnits) }] };
  queueMicrotask(() => { if (target.isConnected) void refreshLiveQuote(context,cart,target,quote => {
    const line = quote.lines.find(item => item.sku === product.sku);
    target.replaceChildren(el('span', {},line && Number.isSafeInteger(line.unitMinor)
      ? context.money(line.unitMinor) : quoteCopy[context.locale].unavailable));
  }); });
  return target;
}
