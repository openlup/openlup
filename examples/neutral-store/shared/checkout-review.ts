import type { ActionInput, ActionResult } from './api.ts';
import { isPurchaseSelection, isRecord, type Cart, type OfferQuote, type PurchaseSelection } from './offer.ts';
import { checkoutPaymentTerms, checkoutQuoteReview } from './operation-types.ts';
import { buildRoscaDisclosure, disclosureRefusals, type RoscaDisclosure } from './rosca-disclosure.ts';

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

function sameChoices(left: Cart['lines'] = [], right: Cart['lines'] = []) {
  return left.length === right.length && left.every(item => right.some(line => item.sku === line.sku && item.quantity === line.quantity));
}

function quotedSelection(selection: PurchaseSelection, lines: OfferQuote['lines']): boolean {
  if (new Set(lines.map(line => line.lineKey)).size !== lines.length) return false;
  const seen = new Set<string>();
  for (const line of selection.lines) {
    if (!line.bundle) {
      const row = lines.find(item => line.lineKey === item.lineKey);
      if (!row || row.bundleLineKey || row.sku !== line.sku || row.quantity !== line.quantity || row.mode !== line.mode) return false;
      seen.add(line.lineKey);
      continue;
    }
    const items = lines.filter(item => item.bundleLineKey === line.lineKey);
    for (let index = 1; index <= line.quantity; index++) {
      const units = new Map<string, number>();
      for (const row of items.filter(item => item.bundleIndex === index)) {
        if (!row.lineKey || !row.bundleRevision || row.mode !== line.mode || seen.has(row.lineKey)) return false;
        seen.add(row.lineKey);
        units.set(row.sku, (units.get(row.sku) ?? 0) + row.quantity);
      }
      if (!units.size || (line.bundle.choices && !sameChoices(line.bundle.choices,
        Array.from(units, ([sku, quantity]) => ({ sku, quantity }))))) return false;
    }
  }
  return seen.size === lines.length;
}

export function sameSelection(selection: PurchaseSelection, other: unknown): boolean {
  return isPurchaseSelection(other) && other.configuration === selection.configuration
    && other.subscription?.cadenceDays === selection.subscription?.cadenceDays
    && other.subscription?.offerVersion === selection.subscription?.offerVersion
    && other.subscription?.groups?.length === selection.subscription?.groups?.length
    && (selection.subscription?.groups ?? []).every((group, index) => {
      const match = other.subscription?.groups?.[index];
      return match?.cadenceDays === group.cadenceDays && match.lineKeys.length === group.lineKeys.length
        && group.lineKeys.every(key => match.lineKeys.includes(key));
    })
    && selection.lines.length === other.lines.length && selection.lines.every(line => other.lines.some(item =>
      item.lineKey === line.lineKey && item.mode === line.mode && item.sku === line.sku && item.quantity === line.quantity
      && item.bundle?.code === line.bundle?.code && sameChoices(line.bundle?.choices, item.bundle?.choices)));
}

/** Equal totals never excuse a different renewal scope or a response from the other wire version. */
export function matchesPurchaseSelection(cart: unknown, quote: QuoteView): boolean {
  if (!isRecord(cart) || cart.schemaVersion !== 2) return quote.purchaseSelection === undefined;
  return isPurchaseSelection(cart) && sameSelection(cart, quote.purchaseSelection) && quotedSelection(cart, quote.lines)
    && quote.mode === (cart.subscription ? 'subscription' : 'one_time')
    && quote.cadenceDays === (cart.subscription?.cadenceDays ?? null);
}

/** Separate tax without an amount: the host calculates it after the buyer enters an address. */
export const taxPendingAddress = (quote: Pick<OfferQuote, 'taxIncluded' | 'taxMinor'>) =>
  quote.taxIncluded === false && quote.taxMinor === undefined;

function observe(quote: QuoteView, binding: string) {
  const review = checkoutQuoteReview(quote);
  if (!review || (quote.mode === 'subscription' && (!Number.isSafeInteger(quote.cadenceDays) || quote.cadenceDays! <= 0))) return;
  const terms = JSON.stringify([
    quote.mode, quote.cadenceDays, quote.currency,
    quote.lines.map(line => [line.sku, line.quantity, line.unitMinor, line.lineMinor, line.baseUnitMinor, line.lineKey, line.mode, line.bundleLineKey, line.bundleIndex, line.bundleRevision]),
    quote.subtotalMinor, quote.productPayableMinor ?? null, quote.discountMinor, quote.modeDiscountMinor, quote.shippingMinor, quote.taxMinor ?? 0, quote.taxIncluded ?? true, quote.totalMinor,
    review.acceptance?.startsWith('us-order-v1.') ? review.acceptance : null,
    review.total.amountMinor, review.total.currency, review.terms, quote.secondTotalMinor, quote.renewalSchedule, quote.renewalNotice,
  ]);
  return { ...review, binding, terms };
}

/** The host's own sentence for a refusal that the buyer can correct, in the language of the request. */
export function buyerExplanation(answer: ActionResult): string | undefined {
  if (answer.ok) return;
  return answer.issues?.flatMap(({ code, message }) => message && ['insufficient_stock', 'postal_code_invalid', 'product_not_sold'].includes(code) ? [message] : []).join(' ')
    || (answer.code === 'starter_attempt_limited' ? answer.message : undefined);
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
  | { kind: 'unavailable'; code?: string; explanation?: string }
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
  /** The input changed: the assent given for it is withdrawn while the shown terms stay for the next read. */
  onWithdraw(): void;
  onStateChange(state: CheckoutReviewState): void;
}

/**
 * Equal observations retain the acceptance and deadline the customer reviewed. A changed input withdraws assent at once;
 * assent given again while the same terms are still shown is kept only if the new read returns those terms.
 */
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

  function expireAt(accepted: NonNullable<typeof current>) {
    clearTimeout(expiry);
    if (Number.isFinite(accepted.validUntil)) expiry = setTimeout(() => {
      if (disposed || current !== accepted) return;
      clear();
      if (options.isActive()) options.render({ kind: 'refresh' });
    }, Math.max(0, accepted.validUntil - Date.now()));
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
    if (current && current.validUntil <= Date.now()) clear();
    const reviewed = current;
    // Loading can replace the display while the presented terms are still shown.
    pending = true;
    if (current && current.binding !== binding && hasConsent()) {
      consent = false;
      options.onWithdraw();
      notify();
    }
    options.render({ kind: 'loading' });
    const result = await options.validate({ ...review,
      ...(options.bindCheckoutScope ? { checkoutScope: true } : {}),
      locale: options.disclosure.locale,
    });
    if (disposed || ownGeneration !== generation) return false;
    pending = false;
    if (!options.isActive()) { clear(); return false; }
    const quote = result.ok && options.isQuote(result.value) ? result.value : undefined;
    if (!quote || quote.currency !== options.currency || !matchesPurchaseSelection(review.cart, quote)) {
      estimate = false;
      clear();
      const explanation = buyerExplanation(result);
      options.render({ kind: 'unavailable', code: result.ok ? 'starter_quote_unavailable' : result.code, ...(explanation && { explanation }) });
      return false;
    }
    const next = observe(quote, binding);
    if (Array.isArray(review.promoCodes) && review.promoCodes.length && (!next?.acceptance || !quote.discountMinor)) {
      estimate = false;
      clear();
      options.render({ kind: 'unavailable', code: 'starter_promotion_codes_unsupported' });
      return false;
    }
    const waitsForTax = taxPendingAddress(quote);
    if (!next || waitsForTax) {
      // Neither can be ordered: a price without an installed host, and a total whose tax is not known yet.
      const preview = waitsForTax || (quote.mode === 'one_time' && quote.expectedTotal === undefined
        && quote.quoteAcceptance === undefined && quote.acquisitionTerms === undefined);
      if (!estimate || !preview) clear();
      estimate = preview;
      options.render(preview ? { kind: 'estimate', quote } : { kind: 'unavailable' });
      return false;
    }
    estimate = false;
    if (!reviewed || reviewed !== current || reviewed.terms !== next.terms || reviewed.checkoutScope !== next.checkoutScope ||
      reviewed.validUntil <= Date.now() || (reviewed.binding === binding && !hasConsent())) {
      clear();
      let disclosure: RoscaDisclosure | null;
      try {
        disclosure = quote.mode === 'subscription' ? buildRoscaDisclosure({ ...options.disclosure, quote }) : null;
        // A scheduled quote may be waiting for a destination or may have changed in transit.
        // Never turn it into a payable review using an earlier disclosure.
        if (quote.renewalSchedule || quote.renewalNotice) {
          const notice = quote.renewalNotice;
          if (!disclosure || !quote.renewalSchedule || !isRecord(notice)
            || disclosure.disclosureVersion !== notice.disclosureVersion
            || disclosure.renderedDisclosure !== notice.renderedDisclosure
            || (quote.secondTotalMinor !== undefined && quote.secondTotalMinor !== quote.renewalSchedule.nextTotalMinor)) {
            throw new Error('subscription_disclosure_mismatch');
          }
        }
      } catch {
        options.render({ kind: 'unavailable' });
        return false;
      }
      expireAt(current = { ...next, revision: ++revision, disclosure });
    } else if (reviewed.binding !== binding) {
      // Same terms for the new input: the revision and its assent stay, the acceptance and deadline are the new read's.
      expireAt(current = { ...next, revision: reviewed.revision, disclosure: reviewed.disclosure });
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
    // A definitive review refusal writes nothing. Review again under the existing purchase key.
    refused(code: string, mode: Cart['mode'], input: () => ActionInput) {
      if (disposed) return;
      const totalRefused = code === 'starter_expected_total_required' || code === 'starter_quote_price_changed';
      if (totalRefused || code === 'starter_checkout_review_session_changed' || (code === 'starter_quote_refresh_required' && mode === 'one_time')) {
        reset();
        void refresh(input());
      } else if (code === 'starter_quote_refresh_required' || code.startsWith('acquisition_terms_')
        || code === 'starter_terms_required' || Object.hasOwn(disclosureRefusals, code)) {
        reset();
        options.render({ kind: 'refresh' });
      }
    },
    async prepare(input: ActionInput, mode: Cart['mode']): Promise<ActionInput | null> {
      if (disposed || estimate) return null;
      const matching = current?.binding === JSON.stringify(normalized(input)) ? current : undefined;
      const reviewed = hasConsent() ? matching : undefined;
      const oneTime = mode === 'one_time';
      const oneTimeTerms = (review: NonNullable<typeof reviewed>) => ({
        ...checkoutPaymentTerms(review),
        ...(review.acceptance === null ? {} : { quoteAcceptance: review.acceptance }),
      });
      if (oneTime && !options.revalidateOneTime) {
        if (!pending && reviewed && reviewed.validUntil > Date.now() && options.isActive()) return { ...input, ...oneTimeTerms(reviewed) };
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
        if (oneTime) return { ...input, ...oneTimeTerms(reviewed) };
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
