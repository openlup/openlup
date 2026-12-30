import type { IncomingMessage } from 'node:http';
import { commerceQuoteV2Schema } from '@openlup/platform/pricing';
import { type CatalogSkuRevisionRef, catalogDraftPageSchema, catalogDraftPayloadV3Schema, catalogDraftPublicationStoredRecordSchema,
  catalogDraftPayloadV4Schema, catalogDraftSummarySchema } from '@openlup/platform/catalog';
import { createHash } from 'node:crypto';
import { isIP } from 'node:net';
import type { ZodType } from 'zod';
import type { StoreConfig } from '../shared/config.ts';
import { managedOperations, operations } from '../shared/operation-types.ts';
import { actionAdmissionDocs } from './origin-policy.ts';
import type { ActionInput, ActionResult, ManagedOperation, Operation } from '../shared/api.ts';
import { isConfiguredLocale, isPolish, type Locale } from '../shared/locales.ts';
import { operationLimits } from '../shared/limits.ts';
import { bindCatalogueOffers, evaluateOffer, isRecord, parseCheckoutCart, selectionPaymentRestriction, unsupportedCartField, validateCheckoutCart } from '../shared/offer.ts';
import { assertGovernedSubscriptionOffer, GovernedSubscriptionPolicyError } from '@openlup/platform/subscriptions';
import type { PersonalDataContributorRegistry } from '@openlup/platform/identity';
import type { PgQueryExecutor } from '@openlup/platform/data';
import { starterDiagnostic, type installationFinding } from '../shared/refusals.ts';
import type { StarterCatalogueItem } from '../shared/catalogue-products.ts';
import type { composeCatalogueStorefront } from './catalogue-storefront.ts';
import type { OwnedPaymentElement } from '../shared/payment-element.ts';
import type { FulfillmentProviderRegistry } from '@openlup/platform/fulfillment/contracts';
import type { EmailTransport } from '@openlup/platform/communications';
import type { InvoiceProviderPort } from '@openlup/platform/invoicing/contracts';
import { sandboxDisabledRefusal } from './checkout-recovery.ts';
import type { HostAuthHandlers } from './auth-routes.ts';
import type { StoreJobAdmission } from './job-admission.ts';

export interface VerifiedActor {
  kind?: 'anonymous' | 'customer' | 'operator' | 'delegate';
  customerRef: string | null;
  operatorRef: string | null;
  /** Server-derived values, never populated from action payloads. */
  principalRef?: string;
  sessionToken?: string;
  /** Host-derived peer fingerprint for public intake quotas; never a payload value. */
  requesterKey?: string;
  /** Canonical origin derived from the admitted Host, never a payload or forwarding header. */
  requestOrigin?: string;
}

export interface ActionContext {
  commandKey: string;
  /** Reviewed session supplied in the managed create request header. */
  checkoutScope?: string;
  /** `performance.now()` when the HTTP host received the request, before body and authentication. */
  receivedAt?: number;
  /** Actual transport cookie; never supplied by an action body. */
  requestCookie?: string;
  actor: VerifiedActor;
  config: StoreConfig;
  recurringRevisions?: Record<string, CatalogSkuRevisionRef> | undefined;
  quoteProducts?: readonly StarterCatalogueItem[];
  resolveCheckoutCatalogue?: ApplicationBindings['resolveCatalogue'];
  setCookie?: (cookie: string) => void;
  accept?: () => Promise<void>;
  registerCatalogueBuildCheck?: (check: () => ReturnType<typeof installationFinding>) => void;
}

export type ActionBinding = ((input: ActionInput, context: ActionContext) => Promise<ActionResult>) & {
  /** Native create owns fresh admission after reading the receipt under the key lock. */
  readsCheckoutReceipt?: true;
  /** Host-boundary refusal for an unbound brief-requested provider; short-circuits before DB prechecks. */
  unboundProviderRefusal?: true;
};

export interface PaymentWebhookBinding {
  /** Exact webhook path derived from the mounted payment rail (e.g. `/api/webhooks/<provider>`). */
  readonly path: string;
  receive(input: {
    rawBody: Buffer;
    headers: Record<string, string | string[] | undefined>;
    receivedAt: string;
  }): Promise<{ status: number; data: Record<string, unknown>; responseBody?: string; contentType?: string }>;
}

export interface ApplicationBindings {
  /** Programmatic owner composition only; never serialized as an HTTP action. */
  personalData?: PersonalDataContributorRegistry<PgQueryExecutor>;
  /** Asked by an authenticated `/api/cron/<instanceKey>` call before its job runs. */
  admitJob?(definitionId: string): Promise<StoreJobAdmission>;
  /** Asked before processing provider webhook ingress (`paymentWebhook` and `providerWebhookRoutes`). */
  admitWebhook?(): Promise<StoreJobAdmission>;
  /** Optional provider webhook ingress routed before same-origin browser admission. */
  paymentWebhook?: PaymentWebhookBinding;
  /** Optional Payment Element CSP directive additions when an interactive card rail is mounted. */
  paymentElement?: OwnedPaymentElement;
  /** Optional application-owned provider seam compositions (programmatic only; never serialized over HTTP). */
  ownedSeams?: {
    readonly paymentRail?: {
      readonly mode: 'sandbox' | 'provider';
      readonly providerKinds: readonly string[];
    };
    readonly fulfillment?: {
      readonly mode: 'sandbox' | 'provider';
      readonly registry: FulfillmentProviderRegistry | null;
      readonly stockAuthority?: 'manual' | 'provider';
    };
    readonly email?: {
      readonly mode: 'sandbox' | 'provider';
      readonly transport: EmailTransport;
    };
    readonly invoicing?: {
      readonly mode: 'sandbox' | 'provider';
      readonly provider: InvoiceProviderPort | null;
    };
  };
  /** Native compositions declare sandbox write admission. A true value also opts the owned client in. */
  sandboxPayments?: boolean;
  /** Exact local trial configuration, never emitted as part of the HTTP response. */
  localStorefrontTrial?: StoreConfig;
  /** A controlled tax quote does not authorize opening a payment. */
  offlineMixedQuotes?: boolean;
  scopedMixedQuotes?: boolean;
  grossBoxQuotes?: boolean;
  /** Optional programmatic auth handlers & capabilities manifest; never serialized directly over HTTP. */
  authHandlers?: HostAuthHandlers;
  /** The requester key of this host for the sign-in limits; requesterKeyFor when absent. */
  requesterKey?: ((request: IncomingMessage) => string | undefined) | undefined;
  actions: Partial<Record<ManagedOperation, ActionBinding>>;
  resolveCatalogue?: ReturnType<typeof composeCatalogueStorefront>['resolveCatalogue'];
  resolveSaleCatalogue?: ReturnType<typeof composeCatalogueStorefront>['resolveSaleCatalogue'];
  resolvePublishedOffers?: (config: StoreConfig, shown: (products: readonly StarterCatalogueItem[]) => StarterCatalogueItem | undefined) =>
    ReturnType<ReturnType<typeof composeCatalogueStorefront>['resolvePublishedOffers']>;
  resolveBundleCards?(config: StoreConfig, saleProducts?: readonly StarterCatalogueItem[]): Promise<StoreConfig>;
  resolvePolicyConfig?(config: StoreConfig): Promise<StoreConfig>;
  readAvailability?(config: StoreConfig, sku: string): Promise<number | null>;
  authenticate: ((request: IncomingMessage) => Promise<VerifiedActor>) & {
    /** Specific to the native authenticator and its actor-independent catalogue binding. */
    publicCatalogue?: { action: ActionBinding; requester(request: IncomingMessage): VerifiedActor };
    /** Specific to the native intake binding, whose quota uses request metadata. */
    publicAcquisition?: { action: ActionBinding; requester(request: IncomingMessage): VerifiedActor };
  };
  /** Lightweight database liveness check for Host-agnostic `/healthz`. Must never leak secrets or errors. */
  checkHealth?(timeoutMs?: number): Promise<boolean>;
  close(): Promise<void>;
}

/** One written form for each address: a plain IPv4 text, also from its IPv6 mapping, or the short IPv6 text. */
export function canonicalAddress(text: string): string | undefined {
  if (isIP(text) !== 6) return isIP(text) === 4 ? text : undefined;
  // The URL parser writes every spelling of a mapped address as ::ffff:hhhh:hhhh, and refuses a zone.
  const short = URL.parse(`http://[${text}]/`)?.hostname.slice(1, -1);
  const mapped = /^::ffff:([\da-f]+):([\da-f]+)$/u.exec(short ?? '');
  return mapped ? mapped.slice(1).map(part => parseInt(part, 16)).flatMap(pair => [pair >> 8, pair & 255]).join('.') : short;
}

/** One client usually holds a whole IPv6 /64 network, so its addresses count together. */
export function clientNetwork(address: string): string {
  if (!address.includes(':')) return address;
  const [head = [], tail = []] = address.split('::').map(side => side.split(':').filter(Boolean));
  const groups = [...head, ...Array<string>(8 - head.length - tail.length).fill('0'), ...tail];
  return `${groups.slice(0, 4).join(':')}::/64`;
}

/** The default per-requester quota key: a digest of the socket peer address.
 * It trusts the socket peer only, never forwarding headers or a contact supplied
 * by the caller, so requests behind one proxy share its quota. `--trusted-proxy`
 * and a store's own `requesterKey` replace it in host/requester.ts. A
 * replacement returns a lowercase 64-hex SHA-256 digest, or `undefined` when it
 * cannot identify the requester; quotas then fail closed. */
export function requesterKeyFor(request: IncomingMessage): string | undefined {
  const peer = request.socket.remoteAddress?.trim();
  if (!peer) return undefined;
  const canonical = canonicalAddress(peer);
  return digestAddress(canonical ? clientNetwork(canonical) : peer.toLowerCase());
}

export const digestAddress = (address: string) => createHash('sha256').update(address).digest('hex');

export const requesterKeyRefusal = () => {
  const code = 'OPENLUP_E_STARTER_REQUESTER_KEY_INVALID' as const;
  const error = Object.assign(new Error(`${code}\n`
    + 'Observed: The requesterKey option of composeNativeBindings is not a function or returned a value that is not a digest.\n'
    + 'Cause: Quotas are keyed on a lowercase 64-hex SHA-256 digest of the requester, or on no key at all.\n'
    + 'Fix: Pass a function that returns such a digest, for example of a verified client address, or undefined.\n'
    + 'Recheck: Restart the host and repeat the request.'), { code });
  return starterDiagnostic(code, error);
};

/** Checks a requester key replacement. A value that is not a function is refused
 * at once, at composition. A returned value that is not a digest throws the same
 * refusal on that request: the HTTP host logs its code to stderr and answers 503
 * `starter_dependency_unavailable`, so every request fails until it is fixed. */
export function checkedRequesterKey(replacement: unknown): (request: IncomingMessage) => string | undefined {
  if (typeof replacement !== 'function') throw requesterKeyRefusal();
  return request => {
    const value: unknown = replacement(request);
    if (value !== undefined && (typeof value !== 'string' || !/^[0-9a-f]{64}$/u.test(value))) throw requesterKeyRefusal();
    return value;
  };
}

/** Pending native dependencies remain visibly unbound. Never use browser fixtures as a store. */
export function pendingBindings(): ApplicationBindings {
  return {
    actions: {},
    authenticate: async () => ({ customerRef: null, operatorRef: null }),
    close: async () => {},
  };
}

export const customerOperations = new Set(operations.filter(name => managedOperations[name].admission === 'customer'));

type Success = Extract<ActionResult, { ok: true }>;
type Refusal = Extract<ActionResult, { ok: false }>;

const safeFields = new Set([
  'action', 'attemptRef', 'cart', 'checkoutScope', 'configuration', 'country', 'email', 'expectedAttemptRef', 'expectedTotal',
  'expiresAt', 'firstName', 'lastName', 'lines', 'locale', 'methodKey', 'orderRef', 'outcome', 'quote',
  'replayed', 'retryRequestId', 'status', 'tax', 'termsRevision', 'token', 'total', 'subscriptionRef', 'saveOfferFor',
  'request', 'subscriptionId', 'subscriptionEditors', 'accountEvents', 'orders', 'products', 'candidates', 'documents',
  'addresses', 'ordererProfiles', 'preferences', 'preference', 'profile', 'buyerSnapshot', 'quantity', 'currentParcel',
  'hold', 'replacement',
]);
const safePath = (path: readonly PropertyKey[]) =>
  path.filter(part => typeof part === 'number' || (typeof part === 'string' && safeFields.has(part)));

export function validateActionInput(operation: ManagedOperation, input: ActionInput): Refusal | undefined {
  const parsed = managedOperations[operation].request?.safeParse(input, { jitless: true });
  if (parsed && !parsed.success) {
    const field = safePath(parsed.error.issues[0]?.path ?? []).join('.');
    return { ok: false, code: 'starter_input_invalid', status: 400,
      fix: 'Send a JSON object matching the operation input. Refer to the operation types for mapped actions.',
      docs: actionAdmissionDocs, ...(field ? { field } : {}) };
  }
}

const successFix = 'Return a JSON value matching the starter operation’s success schema.';
const envelopeFix = 'Return { ok: true, value } with a value matching the operation’s success schema, or refuse with '
  + '{ ok: false, code } and a status of 400, 403, 409, 429 or 503.';

// Failures the host raised itself, as opposed to refusals a binding or handler chose.
const hostFailures = new WeakSet<object>();

export function hostFailure<T extends Refusal>(refusal: T): T {
  hostFailures.add(refusal);
  return refusal;
}

export function isHostFailure(result: unknown): boolean {
  return typeof result === 'object' && result !== null && hostFailures.has(result);
}

export function invalidActionResponse(operation: Operation, cause: string, field?: string, fix = successFix): Refusal {
  console.error(`starter_response_invalid\nObserved: ${operation}${field ? ` at ${field}` : ''}.\nCause: ${cause}\nFix: ${fix}\nRecheck: Run the action’s contract witness.`);
  return hostFailure({ ok: false, code: 'starter_response_invalid', status: 503, fix, docs: actionAdmissionDocs, ...(field ? { field } : {}) });
}

export function malformedEnvelopeResponse(operation: Operation): Refusal {
  return invalidActionResponse(operation, 'The binding returned a malformed action envelope.', undefined, envelopeFix);
}

function isActionRefusal(result: unknown): result is Refusal {
  return isRecord(result) && Object.hasOwn(result, 'ok') && result.ok === false
    && Object.hasOwn(result, 'code') && typeof result.code === 'string' && result.code.length > 0
    && (result.status === undefined || result.status === 400 || result.status === 403 || result.status === 409
      || result.status === 429 || result.status === 503)
    && ['fix', 'docs', 'field', 'message', 'reason', 'path', 'subject'].every(key => result[key] === undefined || typeof result[key] === 'string')
    && (result.issues === undefined || Array.isArray(result.issues) && result.issues.every(issue => isRecord(issue)
      && typeof issue.path === 'string' && typeof issue.code === 'string'
      && (issue.message === undefined || typeof issue.message === 'string')
      && (issue.subject === undefined || typeof issue.subject === 'string')
      && (issue.failedJobs === undefined || Array.isArray(issue.failedJobs) && issue.failedJobs.every(job => typeof job === 'string'))));
}

export function inspectActionEnvelope(result: unknown) {
  try {
    if (isRecord(result) && Object.hasOwn(result, 'ok') && result.ok === true && Object.hasOwn(result, 'value')) {
      const replayed = Object.hasOwn(result, 'replayed') ? result.replayed : undefined;
      if (replayed === undefined || typeof replayed === 'boolean') return { kind: 'success', result: result as Success } as const;
    } else if (isActionRefusal(result)) {
      return { kind: 'refusal', result, code: result.code } as const;
    }
    return { kind: 'malformed' } as const;
  } catch {
    return { kind: 'unreadable' } as const;
  }
}

export function prepareWireRefusal(operation: Operation, result: Refusal): { ok: true; bytes: string; status: number } | Refusal {
  try {
    const bytes = JSON.stringify(result);
    const wire: unknown = JSON.parse(bytes);
    if (isActionRefusal(wire)) return { ok: true, bytes, status: wire.status ?? 409 };
  } catch {
    return invalidActionResponse(operation, 'The refusal could not be serialized.', undefined, envelopeFix);
  }
  return invalidActionResponse(operation, 'The serialized refusal does not match the action envelope.', undefined, envelopeFix);
}

export function prepareWireSuccess(operation: Operation, result: Success, schema: () => ZodType,
  checkValue?: (value: unknown) => { cause: string; field: string } | undefined):
  { ok: true; bytes: string; wire: Success } | { ok: false; refusal: Refusal } {
  const invalid = (cause: string, field?: string) => ({ ok: false, refusal: invalidActionResponse(operation, cause, field) }) as const;
  let bytes: string;
  try {
    bytes = JSON.stringify(result);
  } catch {
    return invalid('The success could not be serialized.');
  }
  try {
    const wire: unknown = JSON.parse(bytes);
    if (!isRecord(wire) || wire.ok !== true || !Object.hasOwn(wire, 'value')) {
      return invalid('The serialized success is missing its value.', 'value');
    }
    if (Object.hasOwn(wire, 'replayed') && typeof wire.replayed !== 'boolean') {
      return invalid('The serialized replay indicator must be boolean.', 'replayed');
    }
    const parsed = schema().safeParse(wire.value, { jitless: true });
    if (!parsed.success) {
      // Union failures name the common prefix. Avoid arbitrary keys and validator messages.
      const path = safePath(parsed.error.issues[0]?.path ?? []);
      return invalid('The serialized value does not match the operation’s success schema.', ['value', ...path].join('.'));
    }
    const issue = checkValue?.(wire.value);
    if (issue) return invalid(issue.cause, issue.field);
    return { ok: true, bytes, wire: wire as Success };
  } catch {
    return invalid('The success could not be serialized or checked.');
  }
}

const governedDraftRecord = catalogDraftSummarySchema.extend({ payload: catalogDraftPayloadV4Schema }).strict()
  .refine(record => record.productId === record.payload.product.id);

export function prepareActionSuccess(operation: ManagedOperation, result: Success, input: ActionInput, quoteCanScope = true,
  context?: Pick<ActionContext, 'commandKey' | 'actor'>) {
  const contract = managedOperations[operation];
  return prepareWireSuccess(operation, result, () => contract.select?.(input, context && { commandKey: context.commandKey, operatorRef: context.actor.operatorRef }) ?? contract.wire, value => {
    if (!isRecord(value)) return;
    if (operation === 'operator.catalogDrafts') {
      const field = input.action === 'example' && !catalogDraftPayloadV3Schema.safeParse(value).success ? 'value'
        : (input.action === 'build' || input.action === 'activation' || input.action === 'successor') && !catalogDraftPayloadV4Schema.safeParse(value).success ? 'value'
        : value.outcome === 'listed' && !catalogDraftPageSchema.safeParse(value.page).success ? 'value.page'
        : value.record !== undefined && value.record !== null && !catalogDraftPublicationStoredRecordSchema.safeParse(value.record).success
          && !governedDraftRecord.safeParse(value.record).success
          ? 'value.record' : undefined;
      if (field) return { cause: 'The serialized draft fails the platform’s catalogue draft contract.', field };
    }
    if (operation !== 'offer.validate') return;
    if (quoteCanScope && input.checkoutScope === true && !Object.hasOwn(value, 'checkoutScope')) {
      return { cause: 'The quote is missing the requested checkout scope.', field: 'value.checkoutScope' };
    }
    const quote = value.quote;
    if (isRecord(quote) && quote.contractVersion === 'commerce.v1' && !commerceQuoteV2Schema.safeParse(quote).success) {
      return { cause: 'The serialized quote fails the platform’s Quote V2 contract.', field: 'value.quote' };
    }
  });
}

export interface ActionAdmissionClasses {
  public: true;
  customer: true;
  operator: true;
}

export function actionAdmission(admission: keyof ActionAdmissionClasses, actor: VerifiedActor) {
  if (actor.kind === 'delegate') return { ok: false, code: 'starter_principal_not_admitted' } as const;
  if (admission === 'operator' && actor.operatorRef === null) return { ok: false, code: 'operator_required' } as const;
  if (admission === 'customer' && actor.customerRef === null) return { ok: false, code: 'customer_session_required' } as const;
}

export function unsupportedSelection(input: ActionInput): Refusal | undefined {
  const field = unsupportedCartField(input.cart, input);
  if (!field) return;
  const path = field.join('.');
  return { ok: false, code: 'cart_invalid', path, field: path,
    message: 'Cart v1 accepts one purchase mode and one subscription cadence for all items. It does not accept a plan or bundle selection.',
    fix: 'Use cart.mode and cart.cadenceDays with SKU and quantity per line. Review separate purchases for different terms.' };
}

/** The buyer's language for a message on a refusal. */
export const messageLocale = (payload: Record<string, unknown>, { config }: Pick<ActionContext, 'config'>): Locale =>
  isConfiguredLocale(payload.locale, config.market) ? payload.locale : config.market.defaultLocale;
/** Names the product that the store does not sell, or not in the wanted mode. Every other refusal keeps its code alone. */
export function unsoldRefusal(code: string, { sku, mode }: Record<string, unknown>, payload: Record<string, unknown>, context: ActionContext): Refusal {
  const gone = code === 'unknown_sku', { cart } = payload;
  if (typeof sku !== 'string' || !(gone || (code === 'purchase_mode_unavailable' && mode)) || !isRecord(cart) || !Array.isArray(cart.lines)) return { ok: false, code };
  const product = (context.quoteProducts ?? context.config.offer.products).find(item => item.sku === sku);
  // One product can be on a line of each mode. A part of a box has no line of its own.
  const index = cart.lines.findIndex(line => isRecord(line) && line.sku === sku && (gone || (line.mode ?? cart.mode) === mode));
  const locale = messageLocale(payload, context), pl = isPolish(locale), recurring = mode === 'subscription';
  const reason = gone ? pl ? 'już nie do kupienia. Usuń produkt.' : 'no longer sold. Remove the product.'
    : pl ? `sprzedaż ${recurring ? 'w subskrypcji' : 'jednorazowa'} jest teraz wyłączona. Wybierz inny sposób zakupu lub usuń produkt.`
      : `not sold as a ${recurring ? 'subscription' : 'one-time purchase'} now. Choose another purchase option or remove the product.`;
  return { ok: false, code, fix: gone ? 'Remove the named product.' : 'Choose another purchase mode for the named product, or remove it.',
    issues: [{ path: index < 0 ? 'cart.lines' : `cart.lines.${index}`, code: 'product_not_sold', subject: sku, message: `${product?.name[locale] ?? sku}: ${reason}` }] };
}

export async function dispatchAction(
  bindings: ApplicationBindings,
  operation: ManagedOperation,
  input: ActionInput,
  context: ActionContext,
): Promise<ActionResult> {
  const originalInput = input;
  const admission = managedOperations[operation].admission;
  const refusal = actionAdmission(admission, context.actor);
  if (refusal) return refusal;
  const limit = operationLimits[operation];
  if (limit) return { ok: false, code: limit.code };
  const action = bindings.actions[operation];
  if (action?.unboundProviderRefusal) return action(input, context);
  if (operation === 'offer.validate' || operation === 'checkout.create') {
    const preCheck = parseCheckoutCart(context.config.id, input.cart);
    if (!preCheck.ok) {
      const { code, path } = preCheck.issues[0]!;
      if (code === 'duplicate_sku' && path) return { ok: false, code, path, field: path,
        message: 'Cart v1 accepts each SKU once.',
        fix: 'Combine quantities with identical terms. Review separate purchases for different terms.' };
      return unsupportedSelection(input) ?? { ok: false, code };
    }
    // A native receipt is still recoverable when a store switches off new v2 purchases.
    const receiptReader = operation === 'checkout.create' && action?.readsCheckoutReceipt;
    const netQuoteUnavailable = context.config.purchase.taxBasis === 'tax_exclusive'
      && (operation !== 'offer.validate' || !(bindings.offlineMixedQuotes || bindings.scopedMixedQuotes));
    if (preCheck.selection && !receiptReader && (!action || netQuoteUnavailable
      || selectionPaymentRestriction(context.config, bindings.sandboxPayments, preCheck.selection, bindings.grossBoxQuotes))) {
      return { ok: false, code: 'purchase_mode_unavailable' };
    }
    if (action || operation === 'offer.validate') {
      const invalid = validateActionInput(operation, originalInput);
      if (invalid) return invalid;
    }
    const resolve = action && bindings.resolveCatalogue && preCheck.cart.lines.some(({ sku }) =>
      !context.config.offer.products.some(item => item.sku === sku)
      && !context.config.subscriptionEditing.catalogue.some(item => item.sku === sku)) ? bindings.resolveCatalogue : undefined;
    if (operation === 'checkout.create' && action?.readsCheckoutReceipt) {
      return action(input, resolve ? { ...context, resolveCheckoutCatalogue: resolve } : context);
    }
    const unsupported = unsupportedSelection(input);
    if (unsupported) return unsupported;
    if (resolve) {
      const result = await resolve(context.config);
      if (!result.ok) return result;
      context = { ...context, config: bindCatalogueOffers(context.config, result.value.products),
        recurringRevisions: result.recurringRevisions, quoteProducts: result.value.products };
      if (operation === 'offer.validate') input = { ...input, cart: preCheck.selection ?? preCheck.cart };
    }
    if (bindings.resolveBundleCards && preCheck.selection?.lines.some(line => line.bundle)) {
      context = { ...context, config: await bindings.resolveBundleCards(context.config) };
    }
    if (preCheck.cart.mode === 'subscription' && context.config.purchase.taxBasis === 'tax_exclusive') {
      try {
        assertGovernedSubscriptionOffer({
          pricingMode: 'net_fixed',
          cadenceDays: preCheck.cart.cadenceDays ?? 0,
          hasTrial: Boolean(input.hasTrial || input.trialDays),
          hasIntroOffer: Boolean(input.hasIntroOffer || input.introOffer),
          hasAcquisitionTerms: Boolean(context.config.quote.acquisition.enabled),
          delivery2DiscountBps: context.config.quote.acquisition.enabled ? context.config.quote.acquisition.delivery2DiscountBps : 0,
        });
      } catch (error) {
        if (error instanceof GovernedSubscriptionPolicyError) return { ok: false, code: error.code };
        throw error;
      }
    }
    const selected = operation === 'checkout.create' && bindings.actions[operation]
      ? preCheck : validateCheckoutCart(context.config, input.cart, context.quoteProducts);
    if (!selected.ok) return unsoldRefusal(selected.issues[0]!.code, selected.issues[0]!, input, context);
    if (selected.cart.mode === 'subscription' && (operation === 'offer.validate' || !bindings.actions[operation])
      && input.acquisitionCapability !== 'subscription-acquisition.v1') return { ok: false,code: 'acquisition_terms_capability_required' };
    if (selected.cart.mode === 'subscription' && operation === 'offer.validate' && !bindings.actions[operation]) return { ok: false,code: 'host_binding_required' };
  }
  if (operation === 'checkout.create' && !bindings.actions[operation]) {
    const offer = evaluateOffer(context.config, input.cart);
    if (!offer.ok) return { ok: false, code: offer.issues[0]!.code };
    if (input.termsAccepted !== true || input.termsRevision !== context.config.legal.revision) {
      return { ok: false, code: 'starter_terms_required' };
    }
  }
  if (action && bindings.sandboxPayments === false
    && (operation === 'checkout.inlineRetry' || operation === 'checkout.tokenPay')) return sandboxDisabledRefusal;
  // The quote request has already passed this schema before catalogue resolution.
  if (action && operation !== 'offer.validate') {
    const invalid = validateActionInput(operation, originalInput);
    if (invalid) return invalid;
  }
  // Another tab may have switched the session since the workspace read.
  if (operation === 'operator.systemDiagnostics' && typeof input.expectedPrincipalId === 'string'
    && input.expectedPrincipalId.toLowerCase() !== context.actor.operatorRef?.toLowerCase())
    return { ok: false, code: 'operator_required' };
  if (!action && operation === 'offer.validate') {
    const result = evaluateOffer(context.config, input.cart);
    return result.ok ? { ok: true, value: result.quote } : { ok: false, code: result.issues[0]!.code };
  }
  if (!action) return { ok: false, code: 'host_binding_required' };
  if ((operation === 'subscription.preview' || operation === 'subscription.command')
    && bindings.resolveCatalogue && !context.quoteProducts
    && isRecord(input.request) && input.request.action === 'edit_checkout_bundle') {
    const result = await bindings.resolveCatalogue(context.config);
    if (!result.ok) return result;
    context = { ...context, quoteProducts: result.value.products };
  }
  if (operation === 'operator.catalogPublication' && bindings.resolveCatalogue
    && (input.action === 'benefit-preview' || input.action === 'benefit-apply'))
    return action(input, { ...context, resolveCheckoutCatalogue: bindings.resolveCatalogue });
  if (operation !== 'operator.catalogDrafts' || !['create', 'revise', 'prepare'].some(value => value === input.action))
    return action(input, context);
  let check: (() => ReturnType<typeof installationFinding>) | undefined;
  const result = await action(input, { ...context, registerCatalogueBuildCheck: registered => { check = registered; } });
  const trigger = input.action === 'prepare' ? 'candidate_dependency_unavailable' : 'catalog_draft_dependency_unavailable';
  const envelope = inspectActionEnvelope(result);
  if (envelope.kind === 'unreadable') return malformedEnvelopeResponse(operation);
  const finding = envelope.kind === 'refusal' && envelope.code === trigger ? check?.() : undefined;
  return finding ? { ok: false, ...finding, message: finding.observed } : result;
}
