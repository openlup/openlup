import { ACQUISITION_TERMS_CAPABILITY } from '@openlup/platform/pricing/read-contracts';
import {
  createQuoteSession, quoteViewSchema, storefrontAnchor, toReportingNumber,
  type QuoteSession, type QuoteSessionSnapshot, type QuoteView,
} from '@openlup/platform/storefront';
import { buyerExplanation, isOfferQuoteView, matchesPurchaseSelection, sameSelection, taxPendingAddress } from './checkout-review.ts';
import type { Locale, PurchaseMode, StoreConfig } from './config.ts';
import type { supportedLocales } from './locales.ts';
import { emptyCart, isRecord, isPurchaseSelection, parseCheckoutCart, validateCheckoutCart, type Cart, type CartLine, type CheckoutSelection, type OfferIssue, type PurchaseSelection, type StockShortage } from './offer.ts';
import { selectionCadence, selectionMode, withPlan } from './cart-draft.ts';
import type { StarterCatalogueItem } from './catalogue-products.ts';
import { routes } from './route-table.ts';
import { checkoutPending } from './storefront-bindings.ts';
import { minimumCart } from './subscription-offer.ts';
import { actWithNewKey } from './transport.ts';

/**
 * The cart route reads a selection from these query parameters, and only these:
 * `line=<sku>:<quantity>` (repeated), `mode` and `cadence`. With `mode=per_line`,
 * each line starts with `<lineKey>:<mode>:`. Every other parameter,
 * price-like ones included, is never read and stays in the address.
 */
export const selectionEntryParameter = Object.freeze({ line: 'line', mode: 'mode', cadence: 'cadence' } as const);

/** The platform's catalogue SKU grammar. A link for a SKU outside it is refused. */
const skuGrammar = /^[A-Za-z0-9._:-]{1,128}$/;
const quantityGrammar = /^(?:0|[1-9][0-9]{0,8})$/;
const cadenceGrammar = /^[1-9][0-9]{0,8}$/;
const maximumLines = 50;
const read = new Set<string>(Object.values(selectionEntryParameter));

export interface SelectionEntrySelection {
  schemaVersion?: 1;
  mode: PurchaseMode;
  /** Subscription cadence in days; absent or null means the store's default cadence. */
  cadenceDays?: number | null;
  lines: readonly CartLine[];
}

/** Builds the localized cart address of a selection. Throws for a SKU outside the grammar, so a broken link fails where it is written. */
export function selectionEntryPath(locale: Locale, selection: SelectionEntrySelection | PurchaseSelection): string {
  const query = new URLSearchParams();
  if (selection.schemaVersion === 2) {
    if (!isPurchaseSelection(selection) || selection.subscription?.groups || selection.lines.some(line => line.bundle)) throw new Error('starter_selection_entry_lines_invalid');
    query.append('mode', 'per_line');
    if (selection.subscription) query.append('cadence', String(selection.subscription.cadenceDays));
    for (const { lineKey, mode, sku, quantity } of selection.lines) query.append('line', `${lineKey}:${mode}:${sku}:${quantity}`);
    return `${routes.cart[locale]}?${query}`;
  }
  query.append(selectionEntryParameter.mode, selection.mode);
  if (selection.mode === 'subscription' && selection.cadenceDays != null) {
    if (!Number.isSafeInteger(selection.cadenceDays) || selection.cadenceDays < 1) throw new Error('starter_selection_entry_cadence_invalid');
    query.append(selectionEntryParameter.cadence, String(selection.cadenceDays));
  }
  if (!selection.lines.length || selection.lines.length > maximumLines) throw new Error('starter_selection_entry_lines_invalid');
  for (const { sku, quantity } of selection.lines) {
    if (!skuGrammar.test(sku)) throw new Error('starter_selection_entry_sku_invalid');
    if (!Number.isSafeInteger(quantity) || quantity < 0 || !quantityGrammar.test(String(quantity))) throw new Error('starter_selection_entry_quantity_invalid');
    query.append(selectionEntryParameter.line, `${sku}:${quantity}`);
  }
  return `${routes.cart[locale]}?${query}`;
}

export type SelectionEntryParse =
  | { kind: 'none'; ignored: string[] }
  | { kind: 'read'; candidate: Cart; ignored: string[] }
  | { kind: 'read_per_line'; candidate: PurchaseSelection; ignored: string[] }
  | { kind: 'refused'; issues: OfferIssue[]; ignored: string[] };

/**
 * Reads an address into the selection shape `validateCheckoutCart` takes. An address without a `line` is not an entry.
 * Only SKU, quantity, line identity, purchase mode and cadence are read; `ignored` names every other parameter.
 */
export function parseSelectionEntry(config: StoreConfig, query: URLSearchParams): SelectionEntryParse {
  const ignored: string[] = [], modes: string[] = [], cadences: string[] = [], lines: CartLine[] = [], issues: OfferIssue[] = [];
  const perLine = query.get('mode') === 'per_line';
  const keyed: PurchaseSelection['lines'] = [];
  let entry = false, overflow = false;
  for (const [name, value] of query) {
    if (!read.has(name)) { if (!ignored.includes(name)) ignored.push(name); continue; }
    if (name === selectionEntryParameter.mode) { modes.push(value); continue; }
    if (name === selectionEntryParameter.cadence) { cadences.push(value); continue; }
    entry = true;
    if (overflow) continue;
    if (lines.length + keyed.length + issues.length >= maximumLines) { overflow = true; continue; }
    const split = value.lastIndexOf(':');
    const sku = split < 0 ? '' : value.slice(0, split), quantity = value.slice(split + 1);
    if (perLine) {
      const match = /^([A-Za-z0-9_-]{1,64}):(one_time|subscription):(.+)$/.exec(sku);
      if (!match || !quantityGrammar.test(quantity)) { issues.push({ code: 'cart_invalid' }); continue; }
      keyed.push({ lineKey: match[1]!, mode: match[2] === 'subscription' ? 'subscription' : 'one_time',
        sku: match[3]!, quantity: Number(quantity) });
      continue;
    }
    if (!skuGrammar.test(sku)) { issues.push({ code: 'cart_invalid' }); continue; }
    if (!quantityGrammar.test(quantity)) { issues.push({ code: 'quantity_invalid', sku }); continue; }
    lines.push({ sku, quantity: Number(quantity) });
  }
  if (!entry) return { kind: 'none', ignored };
  const refuse = (found: OfferIssue[]): SelectionEntryParse => ({ kind: 'refused', issues: found, ignored });
  const invalid = refuse([{ code: 'cart_invalid' }]);
  if (overflow || issues.some(issue => issue.code === 'cart_invalid')) return invalid;
  if (modes.length > 1) return invalid;
  if (perLine) {
    if (config.offer.purchaseSelectionVersion !== 2 || cadences.length > 1) return invalid;
    const cadence = cadences[0];
    if (cadence !== undefined && (!cadenceGrammar.test(cadence) || !keyed.some(line => line.mode === 'subscription'))) return invalid;
    const parsed = parseCheckoutCart(config.id, withPlan(config, keyed, cadence === undefined ? null : Number(cadence)));
    return parsed.ok && parsed.selection ? { kind: 'read_per_line', candidate: parsed.selection, ignored } : invalid;
  }
  const mode = modes[0] ?? emptyCart(config).mode;
  if (mode !== 'one_time' && mode !== 'subscription') return invalid;
  let cadenceDays: number | null = null;
  if (mode === 'subscription') {
    if (cadences.length > 1) return invalid;
    const cadence = cadences[0];
    if (cadence !== undefined && !cadenceGrammar.test(cadence)) return refuse([{ code: 'cadence_unavailable' }]);
    cadenceDays = cadence === undefined ? config.offer.defaultCadenceDays : Number(cadence);
  }
  if (issues.length) return refuse(issues);
  return { kind: 'read', candidate: { schemaVersion: 1, configuration: config.id, mode, cadenceDays, lines }, ignored };
}

/**
 * Runs the storefront catalogue request and applies its answer. A request that rejects, or an answer that cannot be
 * applied, settles as `starter_catalogue_unavailable`, so the entry refuses instead of using the configured products.
 */
export async function settleCatalogueRequest<T>(request: () => Promise<T>, apply: (result: T) => void): Promise<'starter_catalogue_unavailable' | undefined> {
  try {
    apply(await request());
    return undefined;
  } catch {
    return 'starter_catalogue_unavailable';
  }
}

/** `unbound`: the store has no catalogue binding and validates against its configured products. */
export type SelectionEntryCatalogue = 'loading' | 'ready' | 'unbound' | 'unavailable';

export type SelectionEntryDecision =
  | { kind: 'none' }
  | { kind: 'wait' }
  | { kind: 'catalogue_unavailable' }
  | { kind: 'refuse'; issues: OfferIssue[]; ignored: string[] }
  | { kind: 'apply' | 'ask'; cart: CheckoutSelection; ignored: string[] }
  | { kind: 'same'; ignored: string[] };

/** Replace an empty cart, ask before replacing a different one, never merge. Nothing is validated before the catalogue answered. */
export function decideSelectionEntry(config: StoreConfig, input: {
  query: URLSearchParams; cart: CheckoutSelection; products: readonly StarterCatalogueItem[]; catalogue: SelectionEntryCatalogue;
}): SelectionEntryDecision {
  if (!input.query.has(selectionEntryParameter.line)) return { kind: 'none' };
  if (input.catalogue === 'loading') return { kind: 'wait' };
  if (input.catalogue === 'unavailable') return { kind: 'catalogue_unavailable' };
  const parsed = parseSelectionEntry(config, input.query);
  if (parsed.kind === 'none') return { kind: 'none' };
  if (parsed.kind === 'refused') return { kind: 'refuse', issues: parsed.issues, ignored: parsed.ignored };
  const products = input.catalogue === 'unbound' ? config.offer.products : input.products;
  const validated = validateCheckoutCart(config, parsed.candidate, products);
  if (!validated.ok) return { kind: 'refuse', issues: validated.issues, ignored: parsed.ignored };
  const cart = validated.selection ?? validated.cart, held = input.cart;
  if (!held.lines.length) return { kind: 'apply', cart, ignored: parsed.ignored };
  if (cart.schemaVersion === 2) {
    return sameSelection(cart, held) ? { kind: 'same', ignored: parsed.ignored } : { kind: 'ask', cart, ignored: parsed.ignored };
  }
  // An unkeyed link may reopen a selection the cart editor already upgraded.
  // Keep the original keys for replay only when every line has that same mode.
  const sameMode = held.schemaVersion === 2 ? held.lines.every(line => line.mode === cart.mode) : held.mode === cart.mode;
  const quantities = new Map(held.lines.map(line => [line.sku, line.quantity] as const));
  const same = held.configuration === cart.configuration && sameMode && !(held.schemaVersion === 2 && held.subscription?.groups)
    && selectionCadence(held) === cart.cadenceDays && held.lines.length === cart.lines.length
    && quantities.size === cart.lines.length && cart.lines.every(line => quantities.get(line.sku) === line.quantity);
  return same ? { kind: 'same', ignored: parsed.ignored } : { kind: 'ask', cart, ignored: parsed.ignored };
}

/** The address without `line`, `mode` and `cadence`. Every other query pair keeps its original bytes and order; the hash stays. */
export function withoutSelectionEntry(pathname: string, search: string, hash: string): string {
  const kept = search.replace(/^\?/, '').split('&').filter(pair => {
    if (!pair) return false;
    const name = new URLSearchParams(pair).keys().next().value;
    return name === undefined || !read.has(name);
  });
  return pathname + (kept.length ? `?${kept.join('&')}` : '') + hash;
}

type Text = Record<(typeof supportedLocales)[number], string>;

/** Managed buyer texts of the selection entry. A store that customises them re-applies them on upgrade. */
export const selectionEntryCopy = Object.freeze({
  refusalHeading: { en: "The link's selection could not be used", pl: 'Nie można użyć wyboru z linku' },
  refusalIntro: { en: 'Nothing from the link was added to your cart:', pl: 'Nic z linku nie zostało dodane do koszyka:' },
  questionHeading: { en: "Replace your cart with the link's selection?", pl: 'Zastąpić koszyk wyborem z linku?' },
  questionIntro: {
    en: 'Your cart already holds a different selection. Choose which one to keep; nothing changes until you choose.',
    pl: 'Twój koszyk zawiera już inny wybór. Wybierz, który zachować; do tego czasu nic się nie zmieni.',
  },
  offered: { en: 'From the link', pl: 'Z linku' },
  current: { en: 'Your cart now', pl: 'Twój obecny koszyk' },
  useSelection: { en: 'Use the selection from the link', pl: 'Użyj wyboru z linku' },
  keepCart: { en: 'Keep my cart', pl: 'Zachowaj mój koszyk' },
} satisfies Record<string, Text>);

export function emptySelection(config: StoreConfig): Cart {
  return emptyCart(config);
}

/** The smallest cart checkout accepts, in the requested purchase mode where the store sells it. */
export function defaultSellableCart(config: StoreConfig, mode: Cart['mode'], cadenceDays: number | null): Cart {
  const offer = { ...config.offer, defaultCadenceDays: cadenceDays ?? config.offer.defaultCadenceDays };
  for (const candidate of [mode, mode === 'one_time' ? 'subscription' : 'one_time'] as const) {
    const cart = minimumCart(offer, config.subscriptionOffers.classic, candidate);
    if (cart) return { schemaVersion: 1, configuration: config.id, mode: candidate, cadenceDays: cart.cadence, lines: [...cart.lines] };
  }
  return emptyCart(config);
}

export async function resolveFixtureQuoteAction(actionName: string): Promise<void> {
  if (typeof document === 'undefined' || !document.querySelector('[data-openlup-fixture-banner]')) return;
  try {
    const response = await fetch('/api/fixtures/resolve', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', 'X-Starter-Request': '1' },
      body: JSON.stringify({ action: actionName }),
    });
    await response.text();
  } catch { /* Fixture host may not be active outside scripted preview runs. */ }
}

export interface StarterQuoteSessionOptions {
  readonly locale?: Locale | undefined;
  readonly clock?: { readonly now: () => number } | undefined;
  readonly expectedCurrency?: string | undefined;
  readonly onQuoteValue?: ((value: unknown, req: CheckoutSelection) => void) | undefined;
  /** What the buyer can correct: products that are short, or the sentence of a refusal. */
  readonly onAnswer?: ((req: CheckoutSelection, answer: CartAnswer) => void) | undefined;
}
export interface CartAnswer {
  readonly stock: readonly StockShortage[];
  readonly explanation?: string | undefined;
  /** The total has no tax yet. The quote names this reason too, but not while it says that the price changed. */
  readonly taxPendingAddress?: boolean | undefined;
}

/** Verifies server quote response parity (currency, mode, cadenceDays, SKUs and quantities) against the requested cart. */
export function checkQuoteResponseParity(
  value: unknown,
  req: CheckoutSelection,
  expectedCurrency?: string,
): { readonly ok: true; readonly quoteView: QuoteView } | { readonly ok: false; readonly code: string } {
  if (!isRecord(value) || !('quoteView' in value) || !value.quoteView) {
    return { ok: false, code: 'quote_invalid' };
  }
  const parsed = quoteViewSchema.safeParse(value.quoteView);
  if (!parsed.success) return { ok: false, code: 'quote_invalid' };
  const quoteView = parsed.data;
  if (expectedCurrency !== undefined && quoteView.currency !== expectedCurrency) {
    return { ok: false, code: 'quote_mismatch' };
  }
  const mode = selectionMode(req), cadence = selectionCadence(req);
  if (quoteView.mode !== mode) return { ok: false, code: 'quote_mismatch' };
  if (mode === 'subscription' && cadence !== null && quoteView.cadenceDays !== cadence) {
    return { ok: false, code: 'quote_mismatch' };
  }
  if (!isOfferQuoteView(value)) return { ok: false, code: 'quote_mismatch' };
  if (quoteView.currency !== value.currency) return { ok: false, code: 'quote_mismatch' };
  if (expectedCurrency !== undefined && value.currency !== expectedCurrency) {
    return { ok: false, code: 'quote_mismatch' };
  }
  if (value.mode !== mode || !matchesPurchaseSelection(req, value)) return { ok: false, code: 'quote_mismatch' };
  if (mode === 'subscription' && cadence !== null && value.cadenceDays !== cadence) {
    return { ok: false, code: 'quote_mismatch' };
  }
  if (req.schemaVersion === 1 && (value.lines.length !== req.lines.length || !req.lines.every(line =>
    value.lines.filter(item => item.sku === line.sku && item.quantity === line.quantity).length === 1))) {
    return { ok: false, code: 'quote_mismatch' };
  }
  return { ok: true, quoteView };
}

/** Binds one independent browser quote session to starter `offer.validate`. */
export function createStarterQuoteSession(
  optionsOrClock: StarterQuoteSessionOptions | { readonly now: () => number } = { now: () => Date.now() },
  onQuoteValue?: (value: unknown, req: CheckoutSelection) => void,
): QuoteSession<CheckoutSelection> {
  const options: StarterQuoteSessionOptions = 'now' in optionsOrClock
    ? { clock: optionsOrClock, onQuoteValue }
    : optionsOrClock;
  const clock = options.clock ?? { now: () => Date.now() };
  const expectedCurrency = options.expectedCurrency;
  const callback = options.onQuoteValue ?? onQuoteValue;
  const session: QuoteSession<CheckoutSelection> = createQuoteSession<CheckoutSelection>({
    clock,
    requestKeyFor: req => JSON.stringify(req),
    fetchQuote: async req => {
      // The session retains a quote during refresh only for the same unexpired selection.
      const prior = session.getSnapshot().quote;
      const result = await actWithNewKey('offer.validate', {
        cart: req, locale: options.locale,
        ...(selectionMode(req) === 'subscription' ? { acquisitionCapability: ACQUISITION_TERMS_CAPABILITY } : {}),
      });
      const stock = result.ok && isOfferQuoteView(result.value) && !checkoutPending(() => sessionStorage, req.configuration) ? result.value.stock : undefined;
      options.onAnswer?.(req, { stock: stock ?? [], explanation: buyerExplanation(result),
        taxPendingAddress: result.ok && isOfferQuoteView(result.value) && taxPendingAddress(result.value) });
      if (!result.ok) return { ok: false, code: result.code };
      const parity = checkQuoteResponseParity(result.value, req, expectedCurrency);
      if (!parity.ok) return parity;
      callback?.(result.value, req);
      const current = parity.quoteView;
      // Totals compare only when both are final, or both still wait for the address that decides the tax.
      const priceChanged = current.mode === 'subscription' && prior?.mode === 'subscription'
        && (current.notAcceptableReason === null || current.notAcceptableReason === 'tax_calculated_at_address')
        && prior.notAcceptableReason === current.notAcceptableReason
        && toReportingNumber(prior.total) !== toReportingNumber(current.total);
      return { ok: true, quote: priceChanged ? { ...current, notAcceptableReason: 'quote_price_changed' } : current };
    },
  });
  return session;
}

export type QuotePresentation = {
  readonly anchor: (typeof storefrontAnchor.state)[keyof typeof storefrontAnchor.state] | null;
  readonly offers: readonly (typeof storefrontAnchor.action)[keyof typeof storefrontAnchor.action][];
  readonly transportError: boolean;
  readonly showTotals: boolean;
};

const transportFailureCodes = new Set(['quote_fetch_failed', 'starter_transport_unavailable']);

/** Maps cart selection + `QuoteSessionSnapshot` to the canonical storefront state anchor and offered actions. */
export function deriveQuotePresentation(
  cart: CheckoutSelection,
  localValid: boolean,
  snapshot: QuoteSessionSnapshot,
): QuotePresentation {
  const { state, action } = storefrontAnchor;
  if (cart.lines.length === 0) {
    return { anchor: state.selection_empty, offers: [action.edit_selection], transportError: false, showTotals: false };
  }
  if (!localValid) {
    return { anchor: state.selection_unsellable, offers: [action.edit_selection], transportError: false, showTotals: false };
  }
  const quote = snapshot.quote;
  const reason = quote?.notAcceptableReason ?? null;
  if (reason === 'selection_empty') {
    return { anchor: state.selection_empty, offers: [action.edit_selection], transportError: false, showTotals: false };
  }
  if (reason === 'selection_unsellable') {
    return { anchor: state.selection_unsellable, offers: [action.edit_selection], transportError: false, showTotals: false };
  }
  if (reason === 'mode_switch_conflict') {
    return { anchor: state.mode_switch_conflict, offers: [action.choose_purchase_mode], transportError: false, showTotals: false };
  }
  if (reason === 'sign_in_required') {
    return { anchor: state.sign_in_required, offers: [action.sign_in], transportError: false, showTotals: Boolean(quote) };
  }
  if (reason === 'quote_price_changed') {
    return { anchor: state.quote_price_changed, offers: [action.refresh_quote], transportError: false, showTotals: Boolean(quote) };
  }
  if (snapshot.status === 'expired' || snapshot.errorCode === 'quote_expired' || reason === 'quote_expired') {
    return { anchor: state.quote_expired, offers: [action.refresh_quote], transportError: false, showTotals: false };
  }
  if (snapshot.status === 'unavailable') {
    const transportError = snapshot.errorCode !== null && transportFailureCodes.has(snapshot.errorCode);
    return {
      anchor: transportError ? null : state.quote_unavailable,
      offers: [action.refresh_quote],
      transportError,
      showTotals: false,
    };
  }
  if (snapshot.status === 'current' && quote && (reason === null || reason === 'tax_calculated_at_address')) {
    if ((quote.mode === 'subscription' || quote.recurringTotal !== null || quote.disclosures.length > 0) && !snapshot.consentAccepted) {
      return { anchor: state.consent_required, offers: [action.proceed_to_checkout], transportError: false, showTotals: true };
    }
    return {
      anchor: state.quote_ready,
      offers: [action.proceed_to_checkout, action.refresh_quote],
      transportError: false,
      showTotals: true,
    };
  }
  return { anchor: null, offers: [], transportError: false, showTotals: false };
}
