import { firstOrderNote, isOfferQuoteView } from './live-quote.ts';
import { ACQUISITION_TERMS_CAPABILITY } from '@openlup/platform/pricing/read-contracts';
import { createCheckoutReview, taxPendingAddress, type CheckoutReviewState } from '../shared/checkout-review.ts';
import type { LocaleCopy } from '../shared/locales.ts';
import { resolveProp65Warning } from '../shared/config.ts';
import { shortageText, type OfferQuote } from '../shared/offer.ts';
import { lineCadence, lineProductLabel, quoteLineLabel, purchaseLabel, selectionMode } from '../shared/cart-draft.ts';
import type { RoscaDisclosure } from '../shared/rosca-disclosure.ts';
import { isPolish, routes } from '../shared/routes.ts';
import { quoteCopy } from '../owned/quote-copy.ts';
import type { PageContext } from './context.ts';
import { actWithNewKey } from './api.ts';
import { el, link } from './dom.ts';

const installedHostRequired = {
  en: 'Checkout requires the installed store host.',
  pl: 'Złożenie zamówienia wymaga uruchomienia zainstalowanego hosta sklepu.',
} satisfies LocaleCopy<string>;

/** What the review shows: the shared review's render kinds. */
export type ReviewRenderView =
  | { kind: 'loading' | 'refresh' | 'refresh_notice' }
  | { kind: 'unavailable'; code?: string; explanation?: string }
  | { kind: 'estimate'; quote: OfferQuote }
  | { kind: 'ready'; revision: number; quote: OfferQuote & Record<string, unknown>; disclosure: RoscaDisclosure | null };

/**
 * Renders a review into the summary and its form: the summary fragments, the disclosure, the preview-only state and
 * the card confirmation that hides quote pricing once the order's own total is shown.
 */
export function createReviewRenderer(context: PageContext, summary: HTMLElement, options?: { disclosure?: HTMLElement }) {
  let form: HTMLFormElement | undefined;
  let previewOnly = false;
  let cardConfirmation = false;
  let pricing: HTMLElement | undefined;
  let productWarnings: HTMLElement[] = [];
  const copy = quoteCopy[context.locale];
  const consent = () => form?.querySelector<HTMLInputElement>('input[name="termsAccepted"]') ?? null;

  function showQuotePricing() {
    if (!pricing || pricing.parentElement !== summary) return;
    pricing.hidden = cardConfirmation;
    if (productWarnings.length) (cardConfirmation ? summary : pricing).append(...productWarnings);
  }

  function renderDisclosure(disclosure: RoscaDisclosure | null) {
    const target = options?.disclosure;
    if (!target) return;
    if (!disclosure) {
      target.replaceChildren();
      target.hidden = true;
      return;
    }
    target.setAttribute('data-disclosure-version', disclosure.disclosureVersion);
    target.setAttribute('data-disclosure-bytes', String(disclosure.byteLength));
    target.setAttribute('data-pricing-mode', disclosure.pricingMode);
    target.replaceChildren(
      el('h2', {}, isPolish(context.locale) ? 'Warunki odnawiania subskrypcji' : 'Subscription renewal terms'),
      el('p', { 'data-rosca-disclosure-text': '' }, disclosure.renderedDisclosure),
    );
    target.hidden = false;
  }

  function withdraw() {
    const checkbox = form && consent();
    if (checkbox) checkbox.checked = false;
  }

  function setPreviewOnly(active: boolean) {
    if (previewOnly === active || !form) return;
    previewOnly = active;
    const consentField = consent()?.parentElement;
    if (consentField) consentField.hidden = active;
    form.querySelector('button[type="submit"]')?.setAttribute('aria-disabled', String(active));
  }

  return {
    consent,
    attach(element: HTMLElement) {
      form = element as HTMLFormElement;
      previewOnly = false;
    },
    /** Assent was withdrawn: the consent control clears; the disclosure stays. */
    withdraw,
    /** The review is gone: the consent control clears and the disclosure goes. */
    clear() {
      withdraw();
      renderDisclosure(null);
    },
    show(view: ReviewRenderView) {
      switch (view.kind) {
        case 'loading':
          summary.replaceChildren(el('p', {}, copy.loading));
          break;
        case 'refresh':
          summary.replaceChildren(el('p', {}, copy.refresh));
          break;
        case 'refresh_notice':
          summary.append(el('p', {}, copy.refresh));
          break;
        case 'unavailable':
          setPreviewOnly(false);
          summary.replaceChildren(el('p', {}, view.code === 'starter_promotion_codes_unsupported'
          ? (isPolish(context.locale) ? 'Kod nie działa w tym koszyku. Zmień go lub usuń.' : 'This code does not apply to your cart. Change or remove it.')
          : view.explanation ?? copy.unavailable), ...(view.code === undefined ? [] : [el('code', {}, view.code)]));
          break;
        case 'estimate':
          setPreviewOnly(true);
          summary.replaceChildren(context.fragments.checkoutSummary(context, view.quote), ...shortageNotes(context, view.quote.stock),
            taxPendingNote(context, view.quote) ?? el('p', {}, installedHostRequired[context.locale]));
          break;
        case 'ready': {
          setPreviewOnly(false);
          const { quote, disclosure } = view;
          pricing = context.fragments.checkoutSummary(context, quote);
          productWarnings = decorateCheckoutSummary(context, pricing, quote);
          summary.replaceChildren(pricing, ...shortageNotes(context, quote.stock));
          const note = firstOrderNote(context, quote);
          if (note) summary.append(note);
          const schedule = quote.renewalSchedule;
          const next = schedule?.nextTotalMinor ?? quote.secondTotalMinor;
          const pl = isPolish(context.locale);
          const taxNote = quote.taxIncluded === false ? (pl ? ' + podatek' : ' + tax') : '';
          if (quote.oneTimeSubtotalMinor !== undefined) {
            pricing.append(el('p', { 'data-one-time-subtotal': '' }, pl
              ? `Przy zakupie jednorazowym te produkty kosztują ${context.money(quote.oneTimeSubtotalMinor)} przed rabatami i doliczeniem dostawy.`
              : `A one-time purchase of these items costs ${context.money(quote.oneTimeSubtotalMinor)} before shipping and promotions.`));
          }
          if (!schedule?.groups && typeof next === 'number' && Number.isSafeInteger(next)) {
            summary.append(el('p', {}, `${copy.second}: ${context.money(next)}${taxNote}`));
          }
          if (schedule?.changesAfterSecond) {
            summary.append(el('p', { 'data-regular-charge': '' },
              `${pl ? 'Od trzeciej dostawy' : 'From delivery 3'}: ${context.money(schedule.regularTotalMinor)}${taxNote}`));
          }
          showQuotePricing();
          renderDisclosure(disclosure);
          break;
        }
      }
    },
    setCardConfirmation(active: boolean) {
      if (cardConfirmation === active) return;
      cardConfirmation = active;
      showQuotePricing();
    },
  };
}

/** Adapts a generic action form and its summary fragments to the shared review. */
export function createQuoteAcceptance(
  context: PageContext,
  summary: HTMLElement,
  options?: {
    disclosure?: HTMLElement;
    bindCheckoutScope?: boolean;
    onStateChange?: (state: CheckoutReviewState) => void;
  },
) {
  let form: HTMLFormElement;
  let presentedRevision: number | undefined;
  let disposed = false;
  const view = createReviewRenderer(context, summary, options?.disclosure ? { disclosure: options.disclosure } : {});
  const base = () => ({ cart: context.getCart(), configuration: context.config.id, country: context.config.market.country,
    termsRevision: context.config.legal.revision, acquisitionCapability: ACQUISITION_TERMS_CAPABILITY });
  const values = () => ({ ...Object.fromEntries(new FormData(form).entries()), ...base() });
  const consent = () => form.querySelector<HTMLInputElement>('input[name="termsAccepted"]')!;

  const taxExclusive = context.config.purchase.taxBasis === 'tax_exclusive';
  const review = createCheckoutReview({
    currency: context.config.market.currency,
    bindCheckoutScope: Boolean(options?.bindCheckoutScope),
    revalidateOneTime: taxExclusive && Boolean(document.querySelector('[data-openlup-fixture-banner]')),
    requireDisclosure: Boolean(options?.disclosure) || taxExclusive,
    disclosure: {
      locale: context.locale,
      legalRevision: context.config.legal.revision,
      money: context.money,
      cancelPath: `${routes.account[context.locale]}#subscriptions`,
    },
    validate: input => actWithNewKey('offer.validate', input),
    isQuote: isOfferQuoteView,
    isActive: () => Boolean(form?.isConnected),
    readConsent: () => consent().checked,
    onClear() {
      presentedRevision = undefined;
      view.clear();
    },
    onWithdraw: () => view.withdraw(),
    onStateChange: state => options?.onStateChange?.(state),
    render(next) {
      view.show(next);
      if (next.kind === 'ready') {
        presentedRevision = next.revision;
        review.markPresented(next.revision);
      }
    },
  });

  function dispose() {
    if (disposed) return;
    disposed = true;
    review.dispose();
  }
  context.onDispose?.(dispose);

  return {
    input: base,
    dispose,
    setCardConfirmation: view.setCardConfirmation,
    attach(element: HTMLElement) {
      if (disposed) return;
      if (form) review.reset();
      const attached = form = element as HTMLFormElement;
      view.attach(attached);
      attached.addEventListener('change', event => {
        if (disposed || attached !== form) return;
        if ((event.target as HTMLInputElement).name === 'termsAccepted') {
          if (presentedRevision !== undefined) review.setConsent(presentedRevision, consent().checked);
          return;
        }
        void review.refresh(values());
      });
      queueMicrotask(() => { if (!disposed && attached === form && form.isConnected) void review.refresh(values()); });
    },
    refused: (code: string) => review.refused(code, selectionMode(context.getCart()), values),
    prepare: (input: Parameters<typeof review.prepare>[0]) => review.prepare(input, selectionMode(context.getCart())),
  };
}

/** Names each product that is short. The cart holds the quantities, so the checkout links to it. */
export function shortageNotes(context: PageContext, stock: OfferQuote['stock'], cartLink = true): HTMLElement[] {
  return (stock ?? []).map(({ sku, available }) => el('p', { class: 'notice', 'data-stock-shortage': sku },
    `${lineProductLabel(context.catalogueProducts, sku, context.locale)}: ${shortageText(available,
      context.catalogueProducts.find(item => item.sku === sku)?.minQuantity ?? 1, context.locale)} `,
    cartLink ? link(context.t('cart'), routes.cart[context.locale]) : null));
}

/** A quote with separate tax and no tax amount waits for the buyer's address. */
export function taxPendingNote(context: Pick<PageContext, 'locale'>, quote: OfferQuote): HTMLElement | null {
  if (!taxPendingAddress(quote)) return null;
  return el('p', { 'data-tax-pending-address': '' }, isPolish(context.locale)
    ? 'Szacowana suma bez podatku. Podatek obliczymy po podaniu adresu.'
    : 'Estimated total before tax. Tax is calculated after you enter your address.');
}

export function appendQuoteTax(context: PageContext, summaryNode: HTMLElement, quote: OfferQuote) {
  const taxLabel = isPolish(context.locale) ? 'Podatek' : 'Sales tax';
  const taxRow = el('div', { 'data-quote-tax': '' }, el('dt', {}, taxLabel), el('dd', {}, context.money(quote.taxMinor ?? 0)));
  let payable = summaryNode.querySelector('[data-quote-payable]');
  if (!payable) {
    const totalLabel = context.t('total');
    const payableAmount = context.money(quote.totalMinor);
    payable = Array.from(summaryNode.querySelectorAll('dl > div')).find(row =>
      row.querySelector('dt')?.textContent?.trim() === totalLabel
      && row.querySelector('dd')?.textContent?.trim() === payableAmount) ?? null;
  }
  if (quote.taxIncluded === false) payable?.setAttribute('data-quote-payable', '');
  const list = summaryNode.querySelector('dl');
  if (list) list.insertBefore(taxRow, payable?.parentElement === list ? payable : null);
  else summaryNode.append(taxRow);
}

function decorateCheckoutSummary(context: PageContext, summaryNode: HTMLElement, quote: OfferQuote): HTMLElement[] {
  if (!summaryNode || typeof summaryNode.querySelector !== 'function') return [];
  if (quote.taxIncluded === false || (quote.taxMinor ?? 0) > 0) appendQuoteTax(context, summaryNode, quote);
  const products = [...(context.catalogueProducts ?? []), ...(context.config?.offer?.products ?? [])];
  if (quote.purchaseSelection) {
    const plan = quote.purchaseSelection.subscription;
    summaryNode.prepend(el('ul', {}, ...quote.lines.map(line => {
      const days = plan?.groups && lineCadence(plan, line.bundleLineKey ?? line.lineKey!);
      return el('li', {
        'data-line-key': line.lineKey, 'data-purchase-mode': line.mode,
      }, `${line.quantity} × ${quoteLineLabel(products, quote.purchaseSelection, line, context.locale)} — ${purchaseLabel(line.mode!, context.locale, days)} · ${context.money(line.lineMinor)}`);
    })));
  }
  const warnings = [...new Set(quote.lines
    .map(line => resolveProp65Warning(products.find(item => item.sku === line.sku), context.locale))
    .filter((value): value is string => value !== null))];
  return warnings.map(warning => el('aside', { class: 'prop65-warning', role: 'note', 'data-prop65': 'true' }, warning));
}
