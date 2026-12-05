import type { Product } from '../shared/config.ts';
import type { Cart, OfferQuote } from '../shared/offer.ts';
import { isRecord } from '../shared/offer.ts';
import { quoteCopy, quoteRefusalCopy, isQuoteRefusalCode } from '../owned/quote-copy.ts';
import type { PageContext } from './context.ts';
import { actWithNewKey } from './api.ts';
import { el } from './dom.ts';

/** Failed evidence never becomes a displayed zero or free delivery. */
export function isOfferQuoteView(input: unknown): input is OfferQuote & Record<string,unknown> {
  if (!isRecord(input) || !Array.isArray(input.lines) || !input.lines.length
    || !['one_time','subscription'].includes(String(input.mode)) || typeof input.currency !== 'string'
    || !['subtotalMinor','discountMinor','modeDiscountMinor','shippingMinor','totalMinor'].every(key =>
      typeof input[key] === 'number' && Number.isSafeInteger(input[key]) && (input[key] as number) >= 0)) return false;
  if (!input.lines.every(line => isRecord(line) && typeof line.sku === 'string'
    && ['quantity','baseUnitMinor','unitMinor','lineMinor'].every(key => typeof line[key] === 'number' && Number.isSafeInteger(line[key]) && (line[key] as number) >= 0)
    && (line.quantity as number) > 0 && line.lineMinor === (line.quantity as number) * (line.unitMinor as number))) return false;
  if (input.productPayableMinor !== undefined && (typeof input.productPayableMinor !== 'number'
    || !Number.isSafeInteger(input.productPayableMinor) || input.productPayableMinor < 0)) return false;
  if (input.taxMinor !== undefined && (typeof input.taxMinor !== 'number' || !Number.isSafeInteger(input.taxMinor) || input.taxMinor < 0)) return false;
  if (input.taxIncluded !== undefined && typeof input.taxIncluded !== 'boolean') return false;
  const exclusiveTax = input.taxIncluded === false ? (input.taxMinor as number | undefined ?? 0) : 0;
  return input.lines.reduce((sum,line) => sum + line.lineMinor,0) === input.subtotalMinor
    && (input.subtotalMinor as number) - (input.discountMinor as number) + (input.shippingMinor as number) + exclusiveTax === input.totalMinor;
}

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
