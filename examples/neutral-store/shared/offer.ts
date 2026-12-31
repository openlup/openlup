import { admitsLine, choices, contains, MAX_CHECKOUT_LINE_QUANTITY, recurringTemplateRule, sellsMode } from './subscription-offer.ts';
import { isPolish } from './locales.ts';
import type { BundleCard, Locale, PurchaseMode, StoreConfig } from './config.ts';
import type { StarterCatalogueItem } from './catalogue-products.ts';
import { estimateOffer } from './offer-estimate.ts';
import type { ProductOfferFacts } from '@openlup/platform/marketing/read-contracts';

export interface ExpectedTotal {
  amountMinor: number;
  currency: string;
}

export function isExpectedTotal(value: unknown): value is ExpectedTotal {
  return isRecord(value) && Object.keys(value).length === 2
    && typeof value.amountMinor === 'number' && Number.isSafeInteger(value.amountMinor) && value.amountMinor >= 0
    && typeof value.currency === 'string' && /^[A-Z]{3}$/.test(value.currency);
}

export function matchesExpectedTotal(expected: ExpectedTotal, quoted: ExpectedTotal): boolean {
  return expected.amountMinor === quoted.amountMinor && expected.currency === quoted.currency;
}

export interface CartLine {
  sku: string;
  quantity: number;
}

export interface Cart {
  schemaVersion: 1;
  configuration: string;
  mode: PurchaseMode;
  cadenceDays: number | null;
  lines: CartLine[];
}

export const checkoutSubscriptionOfferVersion = 'classic';

export interface BundleChoice {
  code: string;
  choices?: CartLine[];
}

export type PurchaseLine = { lineKey: string; mode: PurchaseMode; quantity: number }
  & ({ sku: string; bundle?: never } | { bundle: BundleChoice; sku?: never });

export interface RenewalGroup {
  cadenceDays: number;
  lineKeys: string[];
}

export interface RenewalGroupPrice extends RenewalGroup {
  productMinor: number;
  shippingMinor: number;
  totalMinor: number;
}

/** One plan remains the default. Multiple plans partition the recurring lines. */
export interface PurchaseSelection {
  schemaVersion: 2;
  configuration: string;
  lines: PurchaseLine[];
  subscription?: { offerVersion: typeof checkoutSubscriptionOfferVersion; cadenceDays: number; groups?: RenewalGroup[] };
}

export type CheckoutSelection = Cart | PurchaseSelection;

export function purchaseLabel(mode: PurchaseMode, locale: Locale, days?: number): string {
  if (mode === 'subscription' && days) return isPolish(locale) ? `Co ${days} dni` : `Every ${days} days`;
  return mode === 'subscription'
    ? { pl: 'W każdej paczce', en: 'Every delivery' }[locale]
    : { pl: 'Tylko w tym zamówieniu', en: 'This order only' }[locale];
}

export function isPurchaseSelection(value: unknown): value is PurchaseSelection {
  return isRecord(value) && value.schemaVersion === 2 && typeof value.configuration === 'string'
    && parseCheckoutCart(value.configuration, value).ok;
}
type ParsedCheckout = { ok: true; cart: Cart; selection?: PurchaseSelection } | Extract<OfferResult, { ok: false }>;
const keyPattern = /^[A-Za-z0-9_-]{1,64}$/;
const only = (row: Record<string, unknown>, fields: string[]) => Object.keys(row).every(key => fields.includes(key));

// A stored physical selection can have two allocations of the same SKU in the same mode.
// Never use this relaxed reader for a shopper request.
export function isStoredPurchaseSelection(value: unknown): value is PurchaseSelection & {
  lines: Array<CartLine & { lineKey: string; mode: PurchaseMode }>;
} {
  return isRecord(value) && value.schemaVersion === 2 && typeof value.configuration === 'string'
    && readSelection(value.configuration, value, true).ok;
}

function readBundle(raw: unknown): BundleChoice | undefined {
  if (!isRecord(raw) || !only(raw, ['code', 'choices']) || typeof raw.code !== 'string'
    || !/^[A-Za-z0-9._:-]{1,128}$/.test(raw.code)) return;
  if (!Object.hasOwn(raw, 'choices')) return { code: raw.code };
  if (!Array.isArray(raw.choices) || !raw.choices.length || raw.choices.length > 50) return;
  const choices: CartLine[] = [];
  for (const item of raw.choices) {
    if (!isRecord(item) || !only(item, ['sku', 'quantity']) || typeof item.sku !== 'string'
      || !/^[A-Za-z0-9._:-]{1,160}$/.test(item.sku) || choices.some(choice => choice.sku === item.sku)
      || typeof item.quantity !== 'number' || !Number.isSafeInteger(item.quantity) || item.quantity < 1 || item.quantity > MAX_CHECKOUT_LINE_QUANTITY) return;
    choices.push({ sku: item.sku, quantity: item.quantity });
  }
  return { code: raw.code, choices };
}

/** Structural parsing is also used to resume accepted orders after a store stops offering v2. */
export function parseCheckoutCart(configuration: string, value: unknown): ParsedCheckout {
  return readSelection(configuration, value, false);
}

function readSelection(configuration: string, value: unknown, stored: boolean): ParsedCheckout {
  if (!isRecord(value) || value.schemaVersion !== 2) return parseCart(configuration, value);
  const invalid = (): ParsedCheckout => ({ ok: false, issues: [{ code: 'cart_invalid' }] });
  if (value.configuration !== configuration) return { ok: false, issues: [{ code: 'cart_configuration_changed' }] };
  if (!keyPattern.test(configuration) || !only(value, ['schemaVersion', 'configuration', 'lines', 'subscription'])
    || !Array.isArray(value.lines) || !value.lines.length || value.lines.length > 50) return invalid();
  const keys = new Set<string>(), entries = new Set<string>();
  const lines: PurchaseSelection['lines'] = [];
  for (const raw of value.lines) {
    if (!isRecord(raw) || !only(raw, ['lineKey', 'sku', 'bundle', 'quantity', 'mode'])) return invalid();
    const { lineKey, sku, quantity, mode } = raw;
    if (typeof lineKey !== 'string' || !keyPattern.test(lineKey) || keys.has(lineKey)
      || typeof quantity !== 'number' || !Number.isSafeInteger(quantity) || quantity < 1 || quantity > MAX_CHECKOUT_LINE_QUANTITY
      || (mode !== 'one_time' && mode !== 'subscription')) return invalid();
    keys.add(lineKey);
    if (Object.hasOwn(raw, 'bundle')) {
      const bundle = readBundle(raw.bundle);
      if (stored || !bundle || Object.hasOwn(raw, 'sku')) return invalid();
      lines.push({ lineKey, bundle, quantity, mode });
    } else {
      if (typeof sku !== 'string' || !/^[A-Za-z0-9._:-]{1,160}$/.test(sku)
        || (!stored && entries.has(`${mode}:${sku}`))) return invalid();
      entries.add(`${mode}:${sku}`);
      lines.push({ lineKey, sku, quantity, mode });
    }
  }
  const selection: PurchaseSelection = { schemaVersion: 2, configuration, lines };
  if (lines.some(line => line.mode === 'subscription')) {
    const plan = value.subscription;
    if (!isRecord(plan) || !only(plan, stored ? ['offerVersion', 'cadenceDays'] : ['offerVersion', 'cadenceDays', 'groups']) || plan.offerVersion !== checkoutSubscriptionOfferVersion
      || typeof plan.cadenceDays !== 'number' || !Number.isSafeInteger(plan.cadenceDays)
      || plan.cadenceDays < 1 || plan.cadenceDays > 3660) return invalid();
    selection.subscription = { offerVersion: plan.offerVersion, cadenceDays: plan.cadenceDays };
    if (Object.hasOwn(plan, 'groups')) {
      const remaining = new Set(lines.filter(line => line.mode === 'subscription').map(line => line.lineKey));
      if (!Array.isArray(plan.groups) || plan.groups.length < 2 || plan.groups.length > remaining.size) return invalid();
      const groups: RenewalGroup[] = [];
      for (const group of plan.groups) {
        if (!isRecord(group) || !only(group, ['cadenceDays', 'lineKeys']) || !Array.isArray(group.lineKeys)
          || !group.lineKeys.length || group.lineKeys.length > remaining.size
          || typeof group.cadenceDays !== 'number' || !Number.isSafeInteger(group.cadenceDays)
          || group.cadenceDays <= (groups.at(-1)?.cadenceDays ?? 0) || group.cadenceDays > 3660
          || group.lineKeys.some(key => typeof key !== 'string' || !remaining.delete(key))) return invalid();
        groups.push({ cadenceDays: group.cadenceDays, lineKeys: [...group.lineKeys] });
      }
      if (remaining.size || groups[0]!.cadenceDays !== plan.cadenceDays) return invalid();
      selection.subscription.groups = groups;
    }
  } else if (Object.hasOwn(value, 'subscription')) return invalid();
  // Only the existing continuation and payment adapters consume this summary.
  // The quote and the stored order carry the full, separate selection.
  return { ok: true, selection, cart: { schemaVersion: 1, configuration,
    lines: lines.flatMap(line => line.bundle ? [] : [line]),
    mode: selection.subscription ? 'subscription' : 'one_time', cadenceDays: selection.subscription?.cadenceDays ?? null } };
}
export const starterQuoteCatalogMaxItems = 500;
const classic = (config: StoreConfig) => config.subscriptionOffers[checkoutSubscriptionOfferVersion];
const checkoutDays = (plan: ReturnType<typeof classic>) => plan.checkoutDays ?? plan.days;
const subscriptionCap = (config: StoreConfig) => Math.min(config.offer.maxUnits, classic(config).maximumUnits);

export function recurringCheckoutChoices(config: StoreConfig, minQuantity = 1) {
  const plan = classic(config);
  return { cadenceDays: choices(checkoutDays(plan)), minQuantity,
    maxQuantity: Math.min(MAX_CHECKOUT_LINE_QUANTITY, subscriptionCap(config)) };
}

/** Bind only this read's verified template variants. Owned rules and sized offers stay unchanged. */
export function bindRecurringVariants(config: StoreConfig, variants: readonly { sku: string; minQuantity: number }[]): StoreConfig {
  if (!variants.length || config.purchase.taxBasis === 'tax_exclusive') return config;
  const plan = classic(config);
  const additions = Object.fromEntries(variants.flatMap(({ sku, minQuantity }) => {
    const rule = recurringTemplateRule(plan, minQuantity);
    return rule ? [[sku, [rule]] as const] : [];
  }));
  return { ...config, subscriptionOffers: { ...config.subscriptionOffers,
    classic: { ...plan, bySku: { ...additions, ...plan.bySku } } } };
}

export function bindCatalogueOffers(config: StoreConfig, products: readonly StarterCatalogueItem[]) {
  return bindRecurringVariants(config, products.flatMap(({ sku, recurring }) => recurring ? [{ sku, minQuantity: recurring.minQuantity }] : []));
}

export function canCheckoutSubscriptionSku(config: StoreConfig, sku: string, minimum: number): boolean {
  const plan = classic(config), { maxQuantity: limit, cadenceDays } = recurringCheckoutChoices(config);
  if (!Object.hasOwn(plan.bySku, sku) || minimum > limit) return false;
  for (const day of cadenceDays) {
    for (let quantity = minimum; quantity <= limit; quantity++) {
      if (admitsLine(plan, sku, day, quantity)) return true;
    }
  }
  return false;
}

export function checkoutOfferContext(mode: PurchaseMode) {
  return mode === 'subscription' ? { offerVersion: checkoutSubscriptionOfferVersion } : {};
}

export interface RenewalSchedule {
  readonly editWindowHours?: number | undefined;
  readonly groups?: RenewalGroupPrice[];
  readonly version: 1;
  readonly revision: string;
  readonly changesAfterSecond: boolean;
  readonly nextTotalMinor: number;
  readonly nextShippingMinor: number;
  readonly regularTotalMinor: number;
  readonly regularShippingMinor: number;
  /** Applies after the third charge. Its already scheduled due date does not move earlier. */
  readonly regularCadenceDays: number;
}

/** A product of a quote that a new buyer cannot reserve in full. `wanted` is the sum over all of its lines. */
export interface StockShortage { readonly sku: string; readonly wanted: number; readonly available: number }

/** What the buyer can do about a shortage. `minimum` is the smallest quantity that the store sells of the product. */
export function shortageText(available: number, minimum: number, locale: Parameters<typeof isPolish>[0]): string {
  const pl = isPolish(locale);
  if (available < Math.max(1, minimum)) return pl ? 'Brak w magazynie. Usuń produkt.' : 'Out of stock. Remove the product.';
  return pl ? `Dostępne sztuki: ${available}. Zmniejsz ilość do ${available} lub usuń produkt.`
    : `Only ${available} left. Lower the quantity to ${available} or remove the product.`;
}

/** A US postal code has five digits, or nine with an optional hyphen. Spaces do not count. The starter knows no other format. */
export const usablePostalCode = (config: StoreConfig, value: string) =>
  config.market.country !== 'US' || /^\d{5}(-?\d{4})?$/u.test(value.replace(/\s/gu, ''));

export interface OfferEstimate {
  /** Only the products that are short, and only from an installed host. The price stays; the checkout refuses the order. */
  stock?: readonly StockShortage[] | undefined;
  /** Gross one-time merchandise only, before shipping and promotions. */
  oneTimeSubtotalMinor?: number | undefined;
  purchaseSelection?: PurchaseSelection;
  renewalSchedule?: RenewalSchedule | undefined;
  lines: Array<CartLine & { lineKey?: string; mode?: PurchaseMode; bundleLineKey?: string | undefined; bundleRevision?: string | undefined; bundleIndex?: number | undefined; baseUnitMinor: number; unitMinor: number; lineMinor: number }>;
  subtotalMinor: number;
  discountMinor: number;
  modeDiscountMinor: number;
  shippingMinor: number;
  productPayableMinor?: number | undefined;
  taxMinor?: number;
  taxIncluded?: boolean;
  totalMinor: number;
  currency: string;
  mode: PurchaseMode;
  cadenceDays: number | null;
}

/** @deprecated Use OfferEstimate for the local estimate shape. */
export type OfferQuote = OfferEstimate;

export type OfferIssue = {
  code: 'cart_invalid' | 'cart_configuration_changed' | 'cart_empty' | 'unknown_sku'
    | 'quantity_invalid' | 'duplicate_sku' | 'purchase_mode_unavailable'
    | 'cadence_unavailable' | 'minimum_units' | 'maximum_units' | 'amount_overflow';
  sku?: string;
  /** The purchase mode in which the store does not sell the product. */
  mode?: PurchaseMode;
  limit?: number;
  path?: string;
};

export type OfferResult =
  | { ok: true; cart: Cart; quote: OfferEstimate }
  | { ok: false; issues: OfferIssue[]; selection?: Cart };

// v1 deliberately ignores technical extensions. These fields would change
// what is sold, so detect them on the original input before projecting SKU and quantity.
const selectionFields = ['purchaseMode', 'modeAtLine', 'cadence', 'interval', 'intervalDays', 'planDays',
  'groups', 'renewalGroups', 'plan', 'planId', 'sellingPlan', 'sellingPlanId', 'subscription', 'subscriptionId', 'subscriptionPlanId',
  'offerVersion', 'bundle', 'bundleId', 'bundleCode', 'bundleRef', 'bundleKey', 'bundleVersion'];
const lineFields = ['mode', 'cadenceDays', ...selectionFields];

export function unsupportedCartField(cart: unknown, envelope?: Record<string, unknown>): (string | number)[] | undefined {
  const misplaced = envelope && lineFields.find(key => Object.hasOwn(envelope, key));
  if (misplaced) return [misplaced];
  if (!isRecord(cart) || cart.schemaVersion === 2) return;
  const field = selectionFields.find(key => Object.hasOwn(cart, key));
  if (field) return ['cart', field];
  if (!Array.isArray(cart.lines)) return;
  for (const [index, line] of cart.lines.entries()) {
    if (!isRecord(line)) continue;
    const field = lineFields.find(key => Object.hasOwn(line, key));
    if (field) return ['cart', 'lines', index, field];
  }
}

/** Structural request identity is independent of current commercial membership. */
export function parseCart(configuration: string, input: unknown):
  | { ok: true; cart: Cart } | Extract<OfferResult, { ok: false }> {
  if (!isRecord(input) || input.schemaVersion !== 1 || !Array.isArray(input.lines)
    || (input.mode !== 'one_time' && input.mode !== 'subscription')) {
    return fail('cart_invalid');
  }
  if (input.configuration !== configuration) return fail('cart_configuration_changed');
  if (input.lines.length === 0) return fail('cart_empty');
  if (input.lines.length > 50) return fail('cart_invalid');
  const mode = input.mode;
  const cadenceDays = mode === 'subscription' ? input.cadenceDays : null;
  if (mode === 'subscription' && (typeof cadenceDays !== 'number' || !Number.isSafeInteger(cadenceDays) || cadenceDays < 1 || cadenceDays > 2_147_483_647)) return fail('cadence_unavailable');
  const issues: OfferIssue[] = [];
  const lines: CartLine[] = [];
  const seen = new Set<string>();
  for (const [index, raw] of input.lines.entries()) {
    if (!isRecord(raw) || typeof raw.sku !== 'string' || typeof raw.quantity !== 'number') {
      issues.push({ code: 'cart_invalid' });
      continue;
    }
    const sku = raw.sku;
    if (seen.has(sku)) issues.push({ code: 'duplicate_sku', sku, path: `cart.lines.${index}.sku` });
    seen.add(sku);
    if (!Number.isSafeInteger(raw.quantity) || raw.quantity < 1 || raw.quantity > MAX_CHECKOUT_LINE_QUANTITY) {
      issues.push({ code: 'quantity_invalid', sku });
      continue;
    }
    lines.push({ sku, quantity: raw.quantity });
  }
  const cart: Cart = { schemaVersion: 1, configuration, mode,
    cadenceDays: typeof cadenceDays === 'number' ? cadenceDays : null,
    lines: lines.map(({ sku, quantity }) => ({ sku, quantity })) };
  if (issues.length > 0) return { ok: false,issues };
  return { ok: true, cart };
}

/** Current owned admission runs only for fresh work, after structural identity/replay. */
export function validateCart(config: StoreConfig, input: unknown, phase: 'checkout' | 'graduation' = 'checkout',
  products: readonly StarterCatalogueItem[] = config.offer.products): ReturnType<typeof parseCart> {
  const parsed = parseCart(config.id,input);
  if (!parsed.ok) return parsed;
  const path = unsupportedCartField(input);
  if (path) return { ok: false, issues: [{ code: 'cart_invalid', path: path.join('.') }] };
  const { cart } = parsed, issues: OfferIssue[] = [], plan = classic(bindCatalogueOffers(config, products));
  if (cart.mode === 'subscription' && cart.lines.length > plan.maximumBaseLines) return fail('cart_invalid');
  if (cart.mode === 'subscription' && !contains(phase === 'checkout' ? checkoutDays(plan) : plan.days,cart.cadenceDays!)) return fail('cadence_unavailable');
  for (const line of cart.lines) {
    const product = products.find(item => item.sku === line.sku);
    if (!product) { issues.push({ code: 'unknown_sku',sku: line.sku }); continue; }
    if (!product.permittedPurchaseModes.includes(cart.mode)) issues.push({ code: 'purchase_mode_unavailable',sku: line.sku,mode: cart.mode });
    if (line.quantity < (product.minQuantity ?? 1) || line.quantity > config.offer.maxUnits
      || cart.mode === 'subscription' && !admitsLine(plan,line.sku,cart.cadenceDays!,line.quantity)) {
      issues.push({ code: 'quantity_invalid',sku: line.sku });
    }
  }
  const units = cart.lines.reduce((sum,line) => sum+line.quantity,0);
  const minimum = cart.mode === 'subscription' ? Math.max(config.offer.minUnits,plan.checkoutMinimumBaseUnits ?? plan.minimumBaseUnits) : config.offer.minUnits;
  const maximum = cart.mode === 'subscription' ? subscriptionCap(config) : config.offer.maxUnits;
  if (units < minimum) issues.push({ code: 'minimum_units',limit: minimum });
  if (units > maximum) issues.push({ code: 'maximum_units',limit: maximum });
  return issues.length ? { ok: false,issues,...(issues.every(issue => issue.code === 'minimum_units') ? { selection: cart } : {}) } : parsed;
}

export function bundleContents(card: BundleCard, choice: BundleChoice): readonly CartLine[] | undefined {
  if (card.nativeVersions) return;
  const { contents } = card;
  if (!('groups' in contents)) return choice.choices ? undefined : contents;
  const items = choice.choices;
  if (!items || items.some(item => !contents.groups.some(group => group.skus.includes(item.sku))
    || contents.limits && item.quantity > (contents.limits[item.sku] ?? 0))) return;
  for (const group of contents.groups) {
    const count = items.reduce((sum, item) => group.skus.includes(item.sku) ? sum + item.quantity : sum, 0);
    if (count !== group.quantity) return;
  }
  return items;
}

export function benefitRestriction(config: StoreConfig, benefit: 'intro' | 'coupon') {
  if (config.purchase.taxBasis === 'tax_exclusive') return 'exclusive_tax';
  if (config.offer.purchaseSelectionVersion === 2) return 'v2_scheduling_unavailable';
  if (benefit === 'intro' && !config.quote.acquisition.enabled) return 'acquisition_disabled';
  return null;
}

/** Fresh native V2 quotes and purchases. A retained receipt keeps its original payment channel. */
/** One single-purchase box and one separately priced item, in either order. */
export function grossBoxAndExtra(config: StoreConfig, selection: PurchaseSelection): boolean {
  return config.offer.purchaseSelectionVersion === 2 && config.purchase.taxBasis !== 'tax_exclusive'
    && config.market.country !== 'US' && !selection.subscription && selection.lines.length === 2
    && selection.lines.every(line => line.mode === 'one_time' && line.quantity === 1)
    && selection.lines.filter(line => line.bundle).length === 1;
}

export function selectionPaymentRestriction(config: StoreConfig, sandboxWrites: boolean | undefined, selection?: PurchaseSelection, grossBoxBound?: boolean) {
  if (config.offer.purchaseSelectionVersion !== 2) return 'v2_disabled';
  if (config.purchase.taxBasis !== 'tax_exclusive' && !sandboxWrites
    && !(grossBoxBound && selection && grossBoxAndExtra(config, selection))) return 'v2_sandbox_only';
  return null;
}

// Passing this profile gate still requires validation of the actual lines and a fresh quote.
export function selectionRestriction(config: StoreConfig, mixed: boolean, independent: boolean) {
  if (config.offer.purchaseSelectionVersion !== 2) return 'v2_disabled';
  // US checkout supports either a single plan with an extra or independent subscriptions alone.
  if (config.purchase.taxBasis === 'tax_exclusive' && (mixed === independent || config.market.country !== 'US'
    || config.market.currency !== 'USD' || config.purchase.taxExclusive?.mode !== 'test')) return 'exclusive_tax';
  if ((mixed || independent) && config.quote.acquisition.enabled) return 'acquisition_enabled';
  if (independent && config.offer.independentRenewals !== true) return 'independent_disabled';
  return null;
}

/** Fresh v2 admission also reuses each mode’s existing catalogue and plan rules. */
export function validateCheckoutCart(config: StoreConfig, input: unknown,
  products: readonly StarterCatalogueItem[] = config.offer.products, purpose: 'checkout' | 'bundle_only' = 'checkout'): ParsedCheckout {
  if (!isRecord(input) || input.schemaVersion !== 2) return validateCart(config, input, 'checkout', products);
  const parsed = parseCheckoutCart(config.id, input);
  if (!parsed.ok || !parsed.selection) return parsed;
  const { lines, subscription } = parsed.selection;
  const recurring = lines.filter(line => line.mode === 'subscription');
  const mixed = recurring.length > 0 && recurring.length < lines.length;
  const groups = subscription?.groups;
  // Composing a draft or editing a future box does not require the initial purchase's one-time extra.
  const boxOnly = purpose === 'bundle_only' && lines.every(line => line.mode === 'subscription' && line.bundle);
  if (selectionRestriction(config, mixed || boxOnly, !!groups)) return fail('purchase_mode_unavailable');
  if (config.purchase.taxBasis === 'tax_exclusive' && !groups && lines.some(line => line.bundle)
    && lines.some(line => Boolean(line.bundle) !== (line.mode === 'subscription'))) return fail('purchase_mode_unavailable');
  let totalUnits = 0;
  const batches = groups ?? [{ cadenceDays: subscription?.cadenceDays ?? null, lineKeys: recurring.map(line => line.lineKey) }];
  for (const batch of [...batches, null]) {
    const mode = batch ? 'subscription' : 'one_time';
    const units = new Map<string, number>();
    for (const line of lines) {
      if (line.mode !== mode || (batch && !batch.lineKeys.includes(line.lineKey))) continue;
      if (!line.bundle) {
        units.set(line.sku, (units.get(line.sku) ?? 0) + line.quantity);
        continue;
      }
      const card = config.offer.bundleOffers?.find(item => item.code === line.bundle.code);
      if (config.offer.bundleSales === false || !card || !card.permittedPurchaseModes.includes(mode) || (subscription && config.quote.acquisition.enabled)) {
        return fail('purchase_mode_unavailable');
      }
      const contents = bundleContents(card, line.bundle);
      if (!contents) return fail('cart_invalid');
      for (const item of contents) units.set(item.sku, (units.get(item.sku) ?? 0) + item.quantity * line.quantity);
    }
    const group = Array.from(units, ([sku, quantity]) => ({ sku, quantity }));
    totalUnits += group.reduce((sum, item) => sum + item.quantity, 0);
    if (!group.length) continue;
    const scope = mixed || groups ? { ...config, offer: { ...config.offer, minUnits: 1 } } : config;
    const validated = validateCart(scope, { schemaVersion: 1, configuration: config.id, mode,
      cadenceDays: batch?.cadenceDays ?? null, lines: group }, 'checkout', products);
    if (!validated.ok) return validated;
  }
  if (totalUnits < config.offer.minUnits) {
    return { ok: false, issues: [{ code: 'minimum_units', limit: config.offer.minUnits }] };
  }
  if (totalUnits > config.offer.maxUnits) {
    return { ok: false, issues: [{ code: 'maximum_units', limit: config.offer.maxUnits }] };
  }
  return parsed;
}

/** Local display estimate only; the native binding is the executable money authority. */
export function evaluateOffer(
  config: StoreConfig,
  input: unknown,
  products: readonly StarterCatalogueItem[] = config.offer.products,
): OfferResult {
  const selected = validateCart(config, input, 'checkout', products);
  if (!selected.ok) return selected;
  const { cart } = selected;
  const quote = estimateOffer(config, cart.mode, cart.lines, products);
  if (![quote.subtotalMinor, quote.modeDiscountMinor, quote.shippingMinor, quote.totalMinor,
    ...quote.lines.flatMap(line => [line.unitMinor, line.lineMinor])].every(Number.isSafeInteger)) return fail('amount_overflow');
  return { ok: true, cart, quote: { ...quote, mode: cart.mode, cadenceDays: cart.cadenceDays } };
}

/** Mirrors GOVERNED_US_CADENCE_DAYS, which only a server can import: the plans that a new subscription may have when tax is added at checkout. */
export const taxExclusiveCadenceDays: readonly number[] = [28, 30, 56, 60];
/** The host refuses other plans in such a store, and every new subscription while an introductory offer is on. */
const permittedPlan = ({ purchase, quote }: StoreConfig, cadenceDays: number | null) => cadenceDays === null
  || purchase.taxBasis !== 'tax_exclusive' || !quote.acquisition.enabled && taxExclusiveCadenceDays.includes(cadenceDays);

/** An offer in the page state. `units` is the quantity of its link when that is above one. `firstOrderPercent` is there only while
 * the quote gives a new buyer the introductory offer: the discount on this offer's price that the cart then shows. */
export type PageOffer = ProductOfferFacts & { units?: number; firstOrderPercent?: number };

/** The carts that a link to one product can open: on each plan, the default plan first, the smallest cart that the store sells,
 * then the smallest that the plan after an introductory offer also takes (`continues`). Their amounts are an estimate, and only
 * the server quote knows which offers and prices apply now. It refuses a cart below the store's minimum product amount, which
 * is measured at the current unit price where the caller has read one. */
export function* productCarts(config: StoreConfig, product: StarterCatalogueItem, mode: PurchaseMode, unitMinor?: number) {
  const { offer, quote: { acquisition } } = config, most = Math.min(offer.maxUnits, MAX_CHECKOUT_LINE_QUANTITY);
  const later = mode === 'subscription' && acquisition.enabled ? acquisition.graduationCadenceDays : null;
  if (!product.permittedPurchaseModes.includes(mode)) return;
  for (const cadenceDays of mode === 'subscription' ? new Set([offer.defaultCadenceDays, ...offer.cadenceDays]) : [null]) {
    if (!permittedPlan(config, cadenceDays)) continue;
    let smallest = true;
    for (let quantity = Math.max(product.minQuantity ?? 1, offer.minUnits); quantity <= most; quantity++) {
      const result = evaluateOffer(config, { schemaVersion: 1, configuration: config.id, mode, cadenceDays,
        lines: [{ sku: product.sku, quantity }] }, [product]);
      if (!result.ok || (unitMinor === undefined ? result.quote.subtotalMinor : unitMinor * quantity) < acquisition.minimumProductPayableMinor) continue;
      const continues = later === null || validateCart(config, { ...result.cart, cadenceDays: later }, 'graduation', [product]).ok;
      if (smallest || continues) yield { ...result, continues };
      if (continues) break;
      smallest = false;
    }
  }
}

/** The smallest cart of one product that the store's configuration sells to a new buyer. */
export function smallestCart(config: StoreConfig, product: StarterCatalogueItem, mode: PurchaseMode, unitMinor?: number): OfferResult {
  for (const cart of productCarts(config, product, mode, unitMinor)) if (cart.continues) return cart;
  return fail(product.permittedPurchaseModes.includes(mode) ? 'quantity_invalid' : 'purchase_mode_unavailable');
}

/** A cart starts with subscriptions when the store leads with or sells only subscriptions, else one-time purchases. */
export function emptyCart(config: StoreConfig): Cart {
  const recurring = sellsMode(config, 'subscription') && (config.offer.leadingMode === 'subscription' || !sellsMode(config, 'one_time'));
  return { schemaVersion: 1, configuration: config.id, mode: recurring ? 'subscription' : 'one_time',
    cadenceDays: recurring ? config.offer.defaultCadenceDays : null, lines: [] };
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function fail(code: OfferIssue['code']): OfferResult {
  return { ok: false, issues: [{ code }] };
}
