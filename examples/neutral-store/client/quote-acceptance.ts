import { isOfferQuoteView } from './live-quote.ts';
import { ACQUISITION_TERMS_CAPABILITY } from '@openlup/platform/pricing/contracts';
import { checkoutPaymentTerms, checkoutQuoteReview } from '../shared/operation-types.ts';
import type { ActionInput } from '../shared/api.ts';
import type { LocaleCopy } from '../shared/locales.ts';
import { resolveProp65Warning } from '../shared/config.ts';
import type { OfferQuote } from '../shared/offer.ts';
import { buildRoscaDisclosure, MAX_DISCLOSURE_BYTES, type RoscaDisclosure } from '../shared/rosca-disclosure.ts';
import { routes } from '../shared/routes.ts';
import { quoteCopy } from '../owned/quote-copy.ts';
import type { PageContext } from './context.ts';
import { actWithNewKey } from './api.ts';
import { el } from './dom.ts';

const installedHostRequired = {
  en: 'Checkout requires the installed store host.',
  pl: 'Złożenie zamówienia wymaga uruchomienia zainstalowanego hosta sklepu.',
} satisfies LocaleCopy<string>;

function observe(quote: OfferQuote & Record<string, unknown>, binding: string) {
  const review = checkoutQuoteReview(quote);
  if (!review || (quote.mode === 'subscription' && (!Number.isSafeInteger(quote.cadenceDays) || quote.cadenceDays! <= 0))) return;
  const terms = JSON.stringify([
    quote.mode, quote.cadenceDays, quote.currency,
    quote.lines.map(line => [line.sku, line.quantity, line.unitMinor, line.lineMinor, line.baseUnitMinor]),
    quote.subtotalMinor, quote.productPayableMinor ?? null, quote.discountMinor, quote.modeDiscountMinor, quote.shippingMinor, quote.taxMinor ?? 0, quote.taxIncluded ?? true, quote.totalMinor,
    review.total.amountMinor, review.total.currency, review.terms, quote.secondTotalMinor,
  ]);
  return { ...review, binding, terms };
}

export interface QuoteAcceptanceState {
  readonly quoteRendered: boolean;
  readonly consentChecked: boolean;
  readonly disclosure: RoscaDisclosure | null;
}

/** Equal observations retain the acceptance and deadline the customer reviewed. */
export function createQuoteAcceptance(
  context: PageContext,
  summary: HTMLElement,
  options?: {
    disclosure?: HTMLElement;
    bindCheckoutScope?: boolean;
    onStateChange?: (state: QuoteAcceptanceState) => void;
  },
) {
  let form: HTMLFormElement;
  let generation = 0;
  let current: ReturnType<typeof observe>;
  let disclosure: RoscaDisclosure | null = null;
  let rendered = false;
  let reviewPending = false;
  let previewOnly = false;
  let cardConfirmation = false;
  let pricing: HTMLElement | undefined;
  let productWarnings: HTMLElement[] = [];
  function showQuotePricing() {
    if (!pricing || pricing.parentElement !== summary) return;
    pricing.hidden = cardConfirmation;
    if (productWarnings.length) (cardConfirmation ? summary : pricing).append(...productWarnings);
  }
  let disposed = false;
  let expiry: ReturnType<typeof setTimeout> | undefined;
  const copy = quoteCopy[context.locale];
  const base = () => ({ cart: context.getCart(), configuration: context.config.id, country: context.config.market.country,
    termsRevision: context.config.legal.revision, acquisitionCapability: ACQUISITION_TERMS_CAPABILITY });
  const binding = (input: ActionInput) => Object.fromEntries(Object.entries(input)
    .filter(([key]) => !['termsAccepted','quoteAcceptance','expectedTotal','disclosureVersion','renderedDisclosure','locale'].includes(key))
    .sort(([a],[b]) => a.localeCompare(b))
    .map(([key, value]) => [key, typeof value === 'string' ? value.trim() : value]));
  const values = () => ({ ...Object.fromEntries(new FormData(form).entries()), ...base() });
  const consent = () => form.querySelector<HTMLInputElement>('input[name="termsAccepted"]')!;
  function notify() {
    options?.onStateChange?.({
      quoteRendered: rendered,
      consentChecked: Boolean(form && consent()?.checked),
      disclosure,
    });
  }
  function renderDisclosure(quote: OfferQuote | null) {
    if (!quote || quote.mode !== 'subscription') {
      disclosure = null;
      if (options?.disclosure) {
        options.disclosure.replaceChildren();
        options.disclosure.hidden = true;
      }
      return;
    }
    const built = buildRoscaDisclosure({
      quote,
      locale: context.locale,
      legalRevision: context.config.legal.revision,
      money: context.money,
      cancelPath: `${routes.account[context.locale]}#subscriptions`,
    });
    disclosure = built;
    if (options?.disclosure) {
      options.disclosure.setAttribute('data-disclosure-version', built.disclosureVersion);
      options.disclosure.setAttribute('data-disclosure-bytes', String(built.byteLength));
      options.disclosure.setAttribute('data-pricing-mode', built.pricingMode);
      options.disclosure.replaceChildren(
        el('h2', {}, context.locale === 'pl' ? 'Warunki odnawiania subskrypcji' : 'Subscription renewal terms'),
        el('p', { 'data-rosca-disclosure-text': '' }, built.renderedDisclosure),
      );
      options.disclosure.hidden = false;
    }
  }
  function setPreviewOnly(active: boolean) {
    if (previewOnly === active) return;
    previewOnly = active;
    const consentField = consent().parentElement;
    if (consentField) consentField.hidden = active;
    form.querySelector('button[type="submit"]')?.setAttribute('aria-disabled', String(active));
  }
  function clear() {
    clearTimeout(expiry);
    expiry = undefined;
    current = undefined;
    rendered = false;
    reviewPending = false;
    if (form) consent().checked = false;
    renderDisclosure(null);
    notify();
  }
  function dispose() {
    if (disposed) return;
    disposed = true;
    ++generation;
    clearTimeout(expiry);
    expiry = undefined;
    current = undefined;
    rendered = false;
    reviewPending = false;
    if (form) {
      const checkbox = consent();
      if (checkbox) checkbox.checked = false;
    }
    renderDisclosure(null);
  }
  context.onDispose?.(dispose);
  async function refresh(input: ActionInput) {
    if (disposed) return false;
    const ownGeneration = ++generation;
    const review = binding(input);
    const scope = JSON.stringify(review);
    if (current && (current.binding !== scope || current.validUntil <= Date.now())) clear();
    const reviewed = consent().checked ? current : undefined;
    rendered = false;
    reviewPending = true;
    summary.replaceChildren(el('p', {}, copy.loading));
    const result = await actWithNewKey('offer.validate', options?.bindCheckoutScope ? { ...review, checkoutScope: true } : review);
    if (disposed || ownGeneration !== generation) return false;
    reviewPending = false;
    if (!form.isConnected) { clear(); return false; }
    const quote = result.ok && isOfferQuoteView(result.value) ? result.value : undefined;
    if (!quote || quote.currency !== context.config.market.currency) {
      setPreviewOnly(false);
      clear();
      summary.replaceChildren(el('p', {},copy.unavailable),el('code', {},result.ok ? 'starter_quote_unavailable' : result.code));
      return false;
    }
    const next = observe(quote, scope);
    if (!next) {
      const estimate = quote.mode === 'one_time' && quote.expectedTotal === undefined
        && quote.quoteAcceptance === undefined && quote.acquisitionTerms === undefined;
      if (!previewOnly || !estimate) clear();
      setPreviewOnly(estimate);
      if (estimate) summary.replaceChildren(context.fragments.checkoutSummary(context,quote), el('p', {}, installedHostRequired[context.locale]));
      else summary.replaceChildren(el('p', {},copy.unavailable));
      return false;
    }
    setPreviewOnly(false);
    if (!reviewed || reviewed !== current || reviewed.terms !== next.terms || reviewed.checkoutScope !== next.checkoutScope ||
      reviewed.validUntil <= Date.now() || !consent().checked) {
      clear();
      current = next;
      if (Number.isFinite(next.validUntil)) expiry = setTimeout(() => {
        if (disposed || current !== next) return;
        clear();
        if (form.isConnected) summary.replaceChildren(el('p', {},copy.refresh));
      }, Math.max(0,next.validUntil - Date.now()));
    }
    pricing = context.fragments.checkoutSummary(context, quote);
    productWarnings = decorateCheckoutSummary(context, pricing, quote);
    summary.replaceChildren(pricing);
    if (typeof quote.secondTotalMinor === 'number' && Number.isSafeInteger(quote.secondTotalMinor)) {
      summary.append(el('p', {},`${copy.second}: ${context.money(quote.secondTotalMinor)}`));
    }
    showQuotePricing();
    try {
      renderDisclosure(quote);
    } catch {
      clear();
      summary.replaceChildren(el('p', {}, copy.unavailable));
      return false;
    }
    rendered = true;
    notify();
    return true;
  }
  return { input: base,
    dispose,
    setCardConfirmation(active: boolean) {
      cardConfirmation = active;
      showQuotePricing();
    },
    attach(element: HTMLElement) {
      if (disposed) return;
      if (form) clear();
      ++generation;
      const attached = form = element as HTMLFormElement;
      previewOnly = false;
      attached.addEventListener('change',event => {
        if (disposed || attached !== form) return;
        if ((event.target as HTMLInputElement).name === 'termsAccepted') {
          notify();
          return;
        }
        void refresh(values());
      });
      queueMicrotask(() => { if (!disposed && attached === form && form.isConnected) void refresh(values()); });
    },
    // A total refusal writes nothing, so the command keeps its key: a repeat under it cannot create a second order.
    refused(code: string) {
      if (disposed) return;
      const totalRefused = code === 'starter_expected_total_required' || code === 'starter_quote_price_changed';
      if (totalRefused || code === 'starter_checkout_review_session_changed' || (code === 'starter_quote_refresh_required' && context.getCart().mode === 'one_time')) {
        ++generation;
        clear();
        void refresh(values());
      } else if (code === 'starter_quote_refresh_required' || code.startsWith('acquisition_terms_')) {
        ++generation; clear(); summary.replaceChildren(el('p', {},copy.refresh));
      }
    },
    async prepare(input: ActionInput): Promise<ActionInput | null> {
      if (disposed || previewOnly) return null;
      const matching = current?.binding === JSON.stringify(binding(input)) ? current : undefined;
      const reviewed = consent().checked ? matching : undefined;
      const oneTime = context.getCart().mode === 'one_time';
      if (oneTime && !(context.config.purchase.taxBasis === 'tax_exclusive'
        && document.querySelector('[data-openlup-fixture-banner]'))) {
        if (rendered && reviewed && form.isConnected) return { ...input, ...checkoutPaymentTerms(reviewed) };
        if (!matching && !reviewPending) await refresh(input);
        if (!previewOnly) summary.append(el('p', {}, copy.refresh));
        return null;
      }
      const refreshed = await refresh(input);
      if (!refreshed) return null;
      if (reviewed && reviewed === current && form.isConnected && consent().checked && reviewed.validUntil > Date.now()) {
        if (oneTime) return { ...input, ...checkoutPaymentTerms(reviewed) };
        const requireDisclosure = Boolean(options?.disclosure) || context.config.purchase.taxBasis === 'tax_exclusive';
        if (requireDisclosure) {
          if (!disclosure || disclosure.byteLength < 1 || disclosure.byteLength > MAX_DISCLOSURE_BYTES) {
            summary.append(el('p', {}, copy.refresh));
            return null;
          }
          return {
            ...input,
            quoteAcceptance: reviewed.acceptance,
            ...checkoutPaymentTerms(reviewed),
            disclosureVersion: disclosure.disclosureVersion,
            renderedDisclosure: disclosure.renderedDisclosure,
          };
        }
        return { ...input, quoteAcceptance: reviewed.acceptance, ...checkoutPaymentTerms(reviewed) };
      }
      if (current && current.validUntil <= Date.now()) clear();
      summary.append(el('p', {},copy.refresh));
      return null;
    },
  };
}

export function appendQuoteTax(context: PageContext, summaryNode: HTMLElement, quote: OfferQuote) {
  const taxLabel = context.locale === 'pl' ? 'Podatek' : 'Sales tax';
  const taxRow = el('div', { 'data-quote-tax': '' }, el('dt', {}, taxLabel), el('dd', {}, context.money(quote.taxMinor ?? 0)));
  let payable = summaryNode.querySelector('[data-quote-payable]');
  if (!payable) {
    const payableAmount = context.money(quote.totalMinor);
    const label = (row: Element) => row.querySelector('dt')?.textContent?.trim();
    const candidates = Array.from(summaryNode.querySelectorAll('dl > div')).filter(row =>
      !row.closest('[hidden]') && row.querySelector('dd')?.textContent?.trim() === payableAmount);
    // Older fragments can rename the payable row, and their subtotal can match its amount.
    payable = candidates.find(row => label(row) === context.t('total'))
      ?? candidates.reverse().find(row => label(row) !== context.t('subtotal'))
      ?? null;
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
  const warnings = [...new Set(quote.lines
    .map(line => resolveProp65Warning(products.find(item => item.sku === line.sku), context.locale))
    .filter((value): value is string => value !== null))];
  return warnings.map(warning => el('aside', { class: 'prop65-warning', role: 'note', 'data-prop65': 'true' }, warning));
}
