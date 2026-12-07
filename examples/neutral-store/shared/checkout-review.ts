import type { ActionInput, ActionResult } from './api.ts';
import { isRecord, type Cart, type OfferQuote } from './offer.ts';
import { checkoutPaymentTerms, checkoutQuoteReview } from './operation-types.ts';
import { buildRoscaDisclosure, type RoscaDisclosure } from './rosca-disclosure.ts';

type QuoteView = OfferQuote & Record<string, unknown>;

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

function observe(quote: QuoteView, binding: string) {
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

function normalized(input: ActionInput) {
  return Object.fromEntries(Object.entries(input)
    .filter(([key]) => !['termsAccepted','quoteAcceptance','expectedTotal','disclosureVersion','renderedDisclosure','locale'].includes(key))
    .sort(([a],[b]) => a.localeCompare(b))
    .map(([key, value]) => [key, typeof value === 'string' ? value.trim() : value]));
}

export interface CheckoutReviewState {
  readonly quoteRendered: boolean;
  readonly consentChecked: boolean;
  readonly disclosure: RoscaDisclosure | null;
}

type ReviewView =
  | { kind: 'loading' | 'refresh' | 'refresh_notice' }
  | { kind: 'unavailable'; code?: string }
  | { kind: 'estimate'; quote: OfferQuote }
  | { kind: 'ready'; revision: number; quote: QuoteView; disclosure: RoscaDisclosure | null };

interface ReviewOptions {
  currency: string;
  bindCheckoutScope: boolean;
  revalidateOneTime: boolean;
  requireDisclosure: boolean;
  disclosure: Omit<Parameters<typeof buildRoscaDisclosure>[0], 'quote'>;
  validate(input: ActionInput): Promise<ActionResult>;
  isQuote(value: unknown): value is QuoteView;
  isActive(): boolean;
  readConsent?(): boolean;
  render(view: ReviewView): void;
  onClear(): void;
  onStateChange(state: CheckoutReviewState): void;
}

/** Equal observations retain the acceptance and deadline the customer reviewed. */
export function createCheckoutReview(options: ReviewOptions) {
  let generation = 0;
  let revision = 0;
  let current: (NonNullable<ReturnType<typeof observe>> & { revision: number; disclosure: RoscaDisclosure | null }) | undefined;
  let presented = false;
  let consent = false;
  let pending = false;
  let estimate = false;
  let disposed = false;
  let expiry: ReturnType<typeof setTimeout> | undefined;

  function hasConsent() {
    return presented && (options.readConsent?.() ?? consent);
  }

  function notify() {
    options.onStateChange({ quoteRendered: presented && !pending, consentChecked: hasConsent(), disclosure: current?.disclosure ?? null });
  }

  function clear() {
    clearTimeout(expiry);
    expiry = undefined;
    current = undefined;
    pending = false;
    presented = false;
    consent = false;
    options.onClear();
    if (!disposed) notify();
  }

  function reset() {
    ++generation;
    clear();
    estimate = false;
  }

  async function refresh(input: ActionInput) {
    if (disposed) return false;
    const ownGeneration = ++generation;
    const review = normalized(input);
    const binding = JSON.stringify(review);
    if (current && (current.binding !== binding || current.validUntil <= Date.now())) clear();
    const reviewed = hasConsent() ? current : undefined;
    // Loading can replace the display while the same input still has a presented review.
    pending = true;
    options.render({ kind: 'loading' });
    const result = await options.validate(options.bindCheckoutScope ? { ...review, checkoutScope: true } : review);
    if (disposed || ownGeneration !== generation) return false;
    pending = false;
    if (!options.isActive()) { clear(); return false; }
    const quote = result.ok && options.isQuote(result.value) ? result.value : undefined;
    if (!quote || quote.currency !== options.currency) {
      estimate = false;
      clear();
      options.render({ kind: 'unavailable', code: result.ok ? 'starter_quote_unavailable' : result.code });
      return false;
    }
    const next = observe(quote, binding);
    if (!next) {
      const preview = quote.mode === 'one_time' && quote.expectedTotal === undefined
        && quote.quoteAcceptance === undefined && quote.acquisitionTerms === undefined;
      if (!estimate || !preview) clear();
      estimate = preview;
      options.render(preview ? { kind: 'estimate', quote } : { kind: 'unavailable' });
      return false;
    }
    estimate = false;
    if (!reviewed || reviewed !== current || reviewed.terms !== next.terms || reviewed.checkoutScope !== next.checkoutScope ||
      reviewed.validUntil <= Date.now() || !hasConsent()) {
      clear();
      let disclosure: RoscaDisclosure | null;
      try {
        disclosure = quote.mode === 'subscription' ? buildRoscaDisclosure({ ...options.disclosure, quote }) : null;
      } catch {
        options.render({ kind: 'unavailable' });
        return false;
      }
      const accepted = current = { ...next, revision: ++revision, disclosure };
      if (Number.isFinite(accepted.validUntil)) expiry = setTimeout(() => {
        if (disposed || current !== accepted) return;
        clear();
        if (options.isActive()) options.render({ kind: 'refresh' });
      }, Math.max(0, accepted.validUntil - Date.now()));
    }
    const ready = current!;
    options.render({ kind: 'ready', quote, revision: ready.revision, disclosure: ready.disclosure });
    return true;
  }

  return {
    refresh,
    reset,
    dispose() {
      if (disposed) return;
      disposed = true;
      reset();
    },
    markPresented(revision: number) {
      if (current?.revision !== revision || pending || current.validUntil <= Date.now()) return;
      presented = true;
      notify();
    },
    setConsent(revision: number, checked: boolean) {
      if (current?.revision !== revision || current.validUntil <= Date.now() || (checked && !presented)) return;
      consent = checked;
      notify();
    },
    // A definitive total refusal writes nothing. Review again under the existing purchase key.
    refused(code: string, mode: Cart['mode'], input: () => ActionInput) {
      if (disposed) return;
      const totalRefused = code === 'starter_expected_total_required' || code === 'starter_quote_price_changed';
      if (totalRefused || code === 'starter_checkout_review_session_changed' || (code === 'starter_quote_refresh_required' && mode === 'one_time')) {
        ++generation;
        clear();
        void refresh(input());
      } else if (code === 'starter_quote_refresh_required' || code.startsWith('acquisition_terms_')) {
        ++generation;
        clear();
        options.render({ kind: 'refresh' });
      }
    },
    async prepare(input: ActionInput, mode: Cart['mode']): Promise<ActionInput | null> {
      if (disposed || estimate) return null;
      const matching = current?.binding === JSON.stringify(normalized(input)) ? current : undefined;
      const reviewed = hasConsent() ? matching : undefined;
      const oneTime = mode === 'one_time';
      if (oneTime && !options.revalidateOneTime) {
        if (!pending && reviewed && reviewed.validUntil > Date.now() && options.isActive()) return { ...input, ...checkoutPaymentTerms(reviewed) };
        if (!matching && !pending) {
          const ownGeneration = generation + 1;
          await refresh(input);
          if (ownGeneration !== generation) return null;
        }
        if (!estimate) options.render({ kind: 'refresh_notice' });
        return null;
      }
      const ownGeneration = generation + 1;
      if (!await refresh(input) || ownGeneration !== generation) return null;
      if (reviewed && reviewed === current && options.isActive() && hasConsent() && reviewed.validUntil > Date.now()) {
        if (oneTime) return { ...input, ...checkoutPaymentTerms(reviewed) };
        if (!options.requireDisclosure) return { ...input, quoteAcceptance: reviewed.acceptance, ...checkoutPaymentTerms(reviewed) };
        if (reviewed.disclosure) return {
          ...input,
          quoteAcceptance: reviewed.acceptance,
          ...checkoutPaymentTerms(reviewed),
          disclosureVersion: reviewed.disclosure.disclosureVersion,
          renderedDisclosure: reviewed.disclosure.renderedDisclosure,
        };
      }
      if (current && current.validUntil <= Date.now()) clear();
      options.render({ kind: 'refresh_notice' });
      return null;
    },
  };
}
