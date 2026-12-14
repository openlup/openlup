import { admitsLine, choices, contains } from './subscription-offer.ts';
import type { Locale, PurchaseMode, StoreConfig } from './config.ts';
import type { StarterCatalogueItem } from './catalogue-products.ts';
import { estimateOffer } from './offer-estimate.ts';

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

/** The wire selection has no order-wide mode or independent cadence. */
export interface PurchaseSelection {
  schemaVersion: 2;
  configuration: string;
  lines: Array<CartLine & { lineKey: string; mode: PurchaseMode }>;
  subscription?: { offerVersion: typeof checkoutSubscriptionOfferVersion; cadenceDays: number };
}

export type CheckoutSelection = Cart | PurchaseSelection;

export function purchaseLabel(mode: PurchaseMode, locale: Locale): string {
  return mode === 'subscription'
    ? (locale === 'pl' ? 'W każdej paczce' : 'Every delivery')
    : (locale === 'pl' ? 'Tylko w tym zamówieniu' : 'This order only');
}

export function isPurchaseSelection(value: unknown): value is PurchaseSelection {
  return isRecord(value) && value.schemaVersion === 2 && typeof value.configuration === 'string'
    && parseCheckoutCart(value.configuration, value).ok;
}
type ParsedCheckout = { ok: true; cart: Cart; selection?: PurchaseSelection } | Extract<OfferResult, { ok: false }>;
const keyPattern = /^[A-Za-z0-9_-]{1,64}$/;
const only = (row: Record<string, unknown>, fields: string[]) => Object.keys(row).every(key => fields.includes(key));

/** Structural parsing is also used to resume accepted orders after a store stops offering v2. */
export function parseCheckoutCart(configuration: string, value: unknown): ParsedCheckout {
  if (!isRecord(value) || value.schemaVersion !== 2) return parseCart(configuration, value);
  const invalid = (): ParsedCheckout => ({ ok: false, issues: [{ code: 'cart_invalid' }] });
  if (value.configuration !== configuration) return { ok: false, issues: [{ code: 'cart_configuration_changed' }] };
  if (!keyPattern.test(configuration) || !only(value, ['schemaVersion', 'configuration', 'lines', 'subscription'])
    || !Array.isArray(value.lines) || !value.lines.length || value.lines.length > 50) return invalid();
  const keys = new Set<string>(), entries = new Set<string>();
  const lines: PurchaseSelection['lines'] = [];
  for (const raw of value.lines) {
    if (!isRecord(raw) || !only(raw, ['lineKey', 'sku', 'quantity', 'mode'])) return invalid();
    const { lineKey, sku, quantity, mode } = raw;
    if (typeof lineKey !== 'string' || !keyPattern.test(lineKey) || keys.has(lineKey)
      || typeof sku !== 'string' || !/^[A-Za-z0-9._:-]{1,160}$/.test(sku)
      || typeof quantity !== 'number' || !Number.isSafeInteger(quantity) || quantity < 1 || quantity > 99
      || (mode !== 'one_time' && mode !== 'subscription') || entries.has(`${mode}:${sku}`)) return invalid();
    keys.add(lineKey);
    entries.add(`${mode}:${sku}`);
    lines.push({ lineKey, sku, quantity, mode });
  }
  const selection: PurchaseSelection = { schemaVersion: 2, configuration, lines };
  if (lines.some(line => line.mode === 'subscription')) {
    const plan = value.subscription;
    if (!isRecord(plan) || !only(plan, ['offerVersion', 'cadenceDays']) || plan.offerVersion !== checkoutSubscriptionOfferVersion
      || typeof plan.cadenceDays !== 'number' || !Number.isSafeInteger(plan.cadenceDays)
      || plan.cadenceDays < 1 || plan.cadenceDays > 3660) return invalid();
    selection.subscription = { offerVersion: plan.offerVersion, cadenceDays: plan.cadenceDays };
  } else if (Object.hasOwn(value, 'subscription')) return invalid();
  // Only the existing continuation and payment adapters consume this summary.
  // The quote and the stored order carry the full, separate selection.
  return { ok: true, selection, cart: { schemaVersion: 1, configuration, lines,
    mode: selection.subscription ? 'subscription' : 'one_time', cadenceDays: selection.subscription?.cadenceDays ?? null } };
}
export const starterQuoteCatalogMaxItems = 500;
const classic = (config: StoreConfig) => config.subscriptionOffers[checkoutSubscriptionOfferVersion];
const checkoutDays = (plan: ReturnType<typeof classic>) => plan.checkoutDays ?? plan.days;
const subscriptionCap = (config: StoreConfig) => Math.min(config.offer.maxUnits, classic(config).maximumUnits);

export function canCheckoutSubscriptionSku(config: StoreConfig, sku: string, minimum: number): boolean {
  const plan = classic(config), limit = Math.min(99, subscriptionCap(config));
  if (!Object.hasOwn(plan.bySku, sku) || minimum > limit) return false;
  for (const day of choices(checkoutDays(plan))) {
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

export interface OfferEstimate {
  purchaseSelection?: PurchaseSelection;
  renewalSchedule?: RenewalSchedule | undefined;
  lines: Array<CartLine & { lineKey?: string; mode?: PurchaseMode; baseUnitMinor: number; unitMinor: number; lineMinor: number }>;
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
  limit?: number;
  path?: string;
};

export type OfferResult =
  | { ok: true; cart: Cart; quote: OfferEstimate }
  | { ok: false; issues: OfferIssue[]; selection?: Cart };

// v1 deliberately ignores technical extensions. These fields would change
// what is sold, so detect them on the original input before projecting SKU and quantity.
const selectionFields = ['purchaseMode', 'modeAtLine', 'cadence', 'interval', 'intervalDays', 'planDays',
  'plan', 'planId', 'sellingPlan', 'sellingPlanId', 'subscription', 'subscriptionId', 'subscriptionPlanId',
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
    if (!Number.isSafeInteger(raw.quantity) || raw.quantity < 1 || raw.quantity > 99) {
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
  const { cart } = parsed, issues: OfferIssue[] = [], plan = classic(config);
  if (cart.mode === 'subscription' && cart.lines.length > plan.maximumBaseLines) return fail('cart_invalid');
  if (cart.mode === 'subscription' && !contains(phase === 'checkout' ? checkoutDays(plan) : plan.days,cart.cadenceDays!)) return fail('cadence_unavailable');
  for (const line of cart.lines) {
    const product = products.find(item => item.sku === line.sku);
    if (!product) { issues.push({ code: 'unknown_sku',sku: line.sku }); continue; }
    if (!product.permittedPurchaseModes.includes(cart.mode)) issues.push({ code: 'purchase_mode_unavailable',sku: line.sku });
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

/** Fresh v2 admission also reuses each mode’s existing catalogue and plan rules. */
export function validateCheckoutCart(config: StoreConfig, input: unknown,
  products: readonly StarterCatalogueItem[] = config.offer.products): ParsedCheckout {
  if (!isRecord(input) || input.schemaVersion !== 2) return validateCart(config, input, 'checkout', products);
  const parsed = parseCheckoutCart(config.id, input);
  if (!parsed.ok || !parsed.selection) return parsed;
  const { lines, subscription } = parsed.selection;
  const recurring = lines.filter(line => line.mode === 'subscription');
  const mixed = recurring.length > 0 && recurring.length < lines.length;
  if (config.offer.purchaseSelectionVersion !== 2 || config.purchase.taxBasis === 'tax_exclusive'
    || (mixed && config.quote.acquisition.enabled)) {
    return { ok: false, issues: [{ code: 'purchase_mode_unavailable' }] };
  }
  for (const mode of ['subscription', 'one_time'] as const) {
    const group = lines.filter(line => line.mode === mode).map(({ sku, quantity }) => ({ sku, quantity }));
    if (!group.length) continue;
    const scope = mixed ? { ...config, offer: { ...config.offer, minUnits: 1 } } : config;
    const validated = validateCart(scope, { schemaVersion: 1, configuration: config.id, mode,
      cadenceDays: mode === 'subscription' ? subscription?.cadenceDays : null, lines: group }, 'checkout', products);
    if (!validated.ok) return validated;
  }
  const totalUnits = lines.reduce((units, line) => units + line.quantity, 0);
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

export function emptyCart(config: StoreConfig): Cart {
  return { schemaVersion: 1, configuration: config.id, mode: 'one_time', cadenceDays: null, lines: [] };
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function fail(code: OfferIssue['code']): OfferResult {
  return { ok: false, issues: [{ code }] };
}
