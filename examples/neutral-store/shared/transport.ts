import type { StarterCatalogueItem } from './catalogue-products.ts';
import type { Locale } from './locales.ts';
import type { ActionInput, ActionResult, AppConfigurationResponse, Operation } from './api.ts';
import { actionRequestTimeoutMs, checkoutScopeHeader, isRecord } from './route-table.ts';
import type { Cart, OfferQuote } from './offer.ts';
import { actionPath } from './action-path.ts';
import type { OperationInput, OperationValue, TypedOperation, TypedStoreOperation } from './operation-types.ts';

export { actionPath };

// Account pages and optional account carts share one invalidation. No account data crosses tabs.
export const cartSessionEvent = 'openlup:cart-session-changed';
let cartChannel: BroadcastChannel | undefined;
function notifyCartSessionChange() {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new Event(cartSessionEvent));
  // Older tabs may still have the feature enabled after a configuration change.
  try {
    const sender = cartChannel ?? new BroadcastChannel(cartSessionEvent);
    sender.postMessage(null);
    if (!cartChannel) sender.close();
  } catch { /* Without BroadcastChannel this browser cannot enable account carts. */ }
}

export const browserIdentifierUnavailable = 'starter_browser_identifier_unavailable';

/** Creates a version 4 UUID using the browser's secure entropy source. */
export function createBrowserIdentifier(): string | undefined {
  try {
    const crypto = globalThis.crypto;
    if (typeof crypto?.getRandomValues !== 'function') return undefined;
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    bytes[6] = (bytes[6]! & 0x0f) | 0x40;
    bytes[8] = (bytes[8]! & 0x3f) | 0x80;
    const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
    return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
  } catch {
    return undefined;
  }
}

type TypedAction = TypedOperation | TypedStoreOperation;
type TypedActionResult<K extends TypedAction> =
  | (Extract<ActionResult, { ok: true }> & { value: OperationValue<K> })
  | Extract<ActionResult, { ok: false }>;

/**
 * Moves the end of a quote to the clock of this device, so that every later check compares like with like. Each call
 * sends one uncached request and the host reads its clock for that request, so the send time is never later than the
 * host's reading: an offer cannot live longer here than there, also after a slow answer. `observedAt` is removed. The
 * end is no longer a host time then, and no second conversion can move it.
 */
function quoteOnDeviceClock(value: unknown, sentAt: number): unknown {
  const observed = isRecord(value) && typeof value.observedAt === 'string' ? Date.parse(value.observedAt) : NaN;
  if (!isRecord(value) || !Number.isFinite(observed)) return value;
  const moved = <T extends Record<string, unknown>>(record: T): T => {
    const until = typeof record.validUntil === 'string' ? Date.parse(record.validUntil) : NaN;
    return Number.isFinite(until) ? { ...record, validUntil: new Date(until - observed + sentAt).toISOString() } : record;
  };
  const { observedAt: _hostTime, ...quote } = moved(value);
  return { ...quote, ...(isRecord(value.quoteView) ? { quoteView: moved(value.quoteView) } : {}) };
}

/**
 * Sends one starter action under `commandKey` and reads its answer. It never throws: a lost or unreadable answer
 * resolves `starter_transport_unavailable` or `starter_response_invalid`. `timeoutMs` bounds the request; a
 * replay passes its own deadline. A managed create can carry its reviewed scope in a separate header.
 */
export function act<K extends TypedAction>(operation: K, input: OperationInput<NoInfer<K>>, commandKey: string,
  timeoutMs?: number, checkoutScope?: string, signal?: AbortSignal): Promise<TypedActionResult<K>>;
export function act<K extends Operation>(operation: K, input: NoInfer<K> extends TypedStoreOperation ? never : ActionInput,
  commandKey: string, timeoutMs?: number, checkoutScope?: string, signal?: AbortSignal): Promise<ActionResult>;
export async function act(operation: Operation, input: unknown, commandKey: string,
  timeoutMs: number = actionRequestTimeoutMs, checkoutScope?: string, signal?: AbortSignal): Promise<ActionResult> {
  const changesSession = operation === 'auth.signOut' || operation === 'auth.verify' || operation === 'auth.callback'
    || (operation === 'auth.operator' && isRecord(input) && 'token' in input);
  const sentAt = Date.now();
  try {
    const response = await fetch(actionPath(operation), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Starter-Request': '1', 'Idempotency-Key': commandKey,
        ...(checkoutScope === undefined ? {} : { [checkoutScopeHeader]: checkoutScope }) },
      credentials: 'same-origin',
      cache: 'no-store',
      body: JSON.stringify(input),
      signal: composeTimeoutSignal(timeoutMs, signal),
    });
    const result: unknown = await response.json();
    if (isRecord(result) && result.ok === false && typeof result.code === 'string') {
      const issues = Array.isArray(result.issues) ? result.issues.flatMap(issue =>
        isRecord(issue) && typeof issue.path === 'string' && typeof issue.code === 'string'
          ? [{ path: issue.path, code: issue.code, ...(typeof issue.message === 'string' ? { message: issue.message } : {}),
            ...(typeof issue.subject === 'string' ? { subject: issue.subject } : {}) }] : []) : [];
      return { ok: false, code: result.code, ...(issues.length ? { issues } : {}),
        ...(response.status === 503 ? { status: 503 as const } : {}),
        ...(typeof result.fix === 'string' ? { fix: result.fix } : {}),
        ...(typeof result.docs === 'string' ? { docs: result.docs } : {}),
        ...(typeof result.message === 'string' ? { message: result.message } : {}),
        ...(typeof result.path === 'string' ? { path: result.path } : {}),
        ...(typeof result.subject === 'string' ? { subject: result.subject } : {}) };
    }
    if (response.ok && isRecord(result) && result.ok === true && 'value' in result) {
      return { ok: true, value: operation === 'offer.validate' ? quoteOnDeviceClock(result.value, sentAt) : result.value, ...(result.replayed === true ? { replayed: true } : {}) };
    }
    return { ok: false, code: 'starter_response_invalid' };
  } catch {
    return { ok: false, code: signal?.aborted ? 'starter_request_aborted' : 'starter_transport_unavailable' };
  } finally {
    // The browser may already have applied Set-Cookie even if the body was lost.
    if (changesSession) notifyCartSessionChange();
  }
}

export function actWithNewKey<K extends TypedAction>(operation: K, input: OperationInput<NoInfer<K>>,
  timeoutMs?: number, signal?: AbortSignal): Promise<TypedActionResult<K>>;
export function actWithNewKey<K extends Operation>(operation: K,
  input: NoInfer<K> extends TypedStoreOperation ? never : ActionInput, timeoutMs?: number, signal?: AbortSignal): Promise<ActionResult>;
export async function actWithNewKey(operation: Operation, input: unknown, timeoutMs?: number, signal?: AbortSignal): Promise<ActionResult> {
  const commandKey = createBrowserIdentifier();
  return commandKey === undefined
    ? { ok: false, code: browserIdentifierUnavailable }
    : act(operation, input as ActionInput, commandKey, timeoutMs, undefined, signal);
}

/** The answer does not say whether the host applied the request. */
export function uncertainAction(result: ActionResult): boolean {
  return !result.ok && (result.status === 503 || ['starter_transport_unavailable', 'starter_response_invalid'].includes(result.code));
}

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

const defaultFetchTimeoutMs = 15_000;

function composeTimeoutSignal(timeoutMs: number, signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

export async function configuration(
  options?: { signal?: AbortSignal; timeoutMs?: number },
): Promise<AppConfigurationResponse> {
  const signal = composeTimeoutSignal(options?.timeoutMs ?? defaultFetchTimeoutMs, options?.signal);
  const response = await fetch('/api/config', { credentials: 'same-origin', cache: 'no-store', signal });
  if (!response.ok) throw new Error('starter_configuration_unavailable');
  const value = await response.json() as AppConfigurationResponse;
  if (typeof window !== 'undefined' && !cartChannel) {
    try {
      cartChannel = new BroadcastChannel(cartSessionEvent);
      cartChannel.onmessage = () => window.dispatchEvent(new Event(cartSessionEvent));
    } catch { delete value.accountCart; }
  }
  return value;
}

/** Unit prices in both clients come from the host for the requested selection. */
export async function requestLiveQuote(cart: Cart, currency: string, locale?: Locale) {
  const result = await actWithNewKey('offer.validate', { cart, locale, acquisitionCapability: 'subscription-acquisition.v1' });
  if (!result.ok) return result;
  const quote = result.value;
  if (!isOfferQuoteView(quote) || quote.currency !== currency || quote.mode !== cart.mode
    || quote.lines.length !== cart.lines.length || !cart.lines.every(line =>
      quote.lines.filter(item => item.sku === line.sku && item.quantity === line.quantity).length === 1)) {
    return { ok: false as const, code: 'quote_mismatch' };
  }
  return { ok: true as const, quote };
}

export async function storefrontCatalogue() {
  const result = await actWithNewKey('storefront.catalogue', {});
  if (!result.ok) return result;
  const value = result.value;
  return isRecord(value) && Array.isArray(value.products)
    ? { ok: true as const, products: value.products as StarterCatalogueItem[] }
    : { ok: false as const, code: 'starter_response_invalid' };
}
