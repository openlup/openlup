import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { request } from 'node:https';
import { isDeepStrictEqual } from 'node:util';
import type ProviderSdk from 'stripe';
import { isPaymentRetryAdviceCode } from '@openlup/core/payment';
import { createStripeTaxAdapter, makeStripeTaxRequestDigest, type StripeTaxAdapterOptions } from '@openlup/platform/tax/stripe';

import { field, literal, readAccount, readBalance, readHttpResponse, readProviderError, declineCode, issuerDecline, reference } from './provider-response.ts';

export { makeStripeTaxRequestDigest as makeReportingDigest };
export const sdkVersion = '22.5.0';
export const credentialRefusal = 'Inject a provider test-mode key for the intended test account.';
export const integrityRefusal = 'Re-obtain evidence for the original operation in the bound owner test account.';
export const accountId = /^acct_[A-Za-z0-9]{8,64}$/u;
const origin = 'https://api.stripe.com';
const apiVersion = '2026-07-29.dahlia';
const replayLimit = 23 * 60 * 60 * 1000;
const deadline = 10_000;

type Http = ProviderSdk.HttpClient;
type Options = StripeTaxAdapterOptions;
type WriteOptions = { idempotencyKey: string };
type Evidence = { operation: string; key: string; reference: string; effect?: 'unknown'; replayAgeMs?: number };
export class ProviderUnavailable extends Error {
  constructor() { super('Provider transport is unavailable. Reconcile the original operation in the bound test account.'); }
}

/** The provider refused the refund before it moved money. */
export class RefundRejection extends Error {
  readonly code: string;
  constructor(code: string) {
    super('Check the original test payment in the bound account.');
    this.code = code;
  }
}

type CardRefusal = ReturnType<typeof declineCode> | ReturnType<typeof issuerDecline>;

// Compare identifiers inside the transport. Only the issuer codes of the
// correlated error can cross the redaction boundary with the declined ID.
function executionError(error: ProviderSdk.errors.StripeCardError, request: unknown) {
  const intent = error.payment_intent;
  const nested = intent?.last_payment_error;
  const charges = [error.charge, nested?.charge,
    typeof intent?.latest_charge === 'string' ? intent.latest_charge : intent?.latest_charge?.id];
  const methods = [field(request, 'payment_method', reference('pm')), error.payment_method,
    nested?.payment_method, intent?.payment_method].map(value => typeof value === 'string' ? value : value?.id);
  if (new Set(charges.filter(Boolean)).size > 1 || new Set(methods.filter(Boolean)).size > 1
    || (intent?.amount_received != null && intent.amount_received !== 0)
    || (intent?.status != null && !['requires_payment_method', 'requires_action', 'requires_confirmation'].includes(intent.status))
    || (intent?.amount != null && intent.amount !== field(request, 'amount', value => value))
    || (intent?.currency != null && intent.currency !== field(request, 'currency', value => value))) throw new ProviderUnavailable();
  if (!nested) return undefined;
  const code = declineCode(nested.code) ?? issuerDecline(nested.code);
  const decline = issuerDecline(nested.decline_code);
  const advice = field(nested, 'advice_code', value => typeof value === 'string' && isPaymentRetryAdviceCode(value) ? value : undefined);
  if (!reference('pi')(intent.id) || nested.type !== 'card_error' || (nested.code && !code)
    || (nested.decline_code && !decline) || (nested.advice_code && !advice)
    || (nested.payment_method?.type && nested.payment_method.type !== 'card')) throw new ProviderUnavailable();
  return { type: 'card_error', ...(code ? { code } : {}), ...(decline ? { decline_code: decline } : {}),
    ...(advice ? { advice_code: advice } : {}) };
}

export class CardRejection extends Error {
  readonly code: CardRefusal;
  declare readonly decline_code?: string;
  declare readonly advice_code?: string;
  /** The declined payment, so that a later charge can close it first. */
  declare readonly payment_intent?: { id: string; status?: string; last_payment_error?: ReturnType<typeof executionError> };
  get type() {
    return this.code && this.code !== 'payment_intent_unexpected_state' ? 'StripeCardError' : undefined;
  }
  constructor(code: CardRefusal, source?: ProviderSdk.errors.StripeCardError, request?: unknown) {
    super('Check the original test intent in the bound account.');
    this.code = code;
    if (this.type) {
      // A redacted unknown must still veto a soft reading of another field.
      const decline = source?.decline_code ? issuerDecline(source.decline_code) ?? 'unknown_decline' : issuerDecline(code);
      const advice = source?.advice_code && (isPaymentRetryAdviceCode(source.advice_code) ? source.advice_code : 'unknown_advice');
      if (decline) this.decline_code = decline;
      if (advice) this.advice_code = advice;
      const declined = field(source, 'payment_intent', intent => field(intent, 'id', reference('pi')));
      const nested = source && executionError(source, request);
      const status = source?.payment_intent?.status;
      if (declined) this.payment_intent = { id: declined,
        ...(status === 'requires_action' || status === 'requires_confirmation' ? { status } : {}),
        ...(nested ? { last_payment_error: nested } : {}) };
    }
  }
}

function oneRequest(...[host, port, path, method, headers, data, protocol, timeout]: Parameters<Http['makeRequest']>) {
  const url = new URL(path, origin);
  if (url.origin !== origin || host !== url.hostname || port !== '443' || protocol !== 'https'
    || !path.startsWith('/v1/') || Object.keys(headers).some(name => /^stripe-(?:account|context)$/iu.test(name) && headers[name])) {
    throw new Error(integrityRefusal);
  }
  return new Promise<Awaited<ReturnType<Http['makeRequest']>>>((resolve, reject) => {
    const outgoing = request(url, { method,
      headers: Object.fromEntries(Object.entries(headers).filter(([, value]) => value !== null && value !== undefined)),
      agent: false, signal: AbortSignal.timeout(Math.min(timeout, deadline)) }, async incoming => {
      try {
        const bytes: Buffer[] = [];
        let size = 0;
        for await (const chunk of incoming) {
          if ((size += chunk.length) > 4 * 1024 * 1024) throw new ProviderUnavailable();
          bytes.push(chunk as Buffer);
        }
        const body: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(bytes)));
        const status = readHttpResponse(incoming);
        if (body === null || typeof body !== 'object' || Array.isArray(body) || status === undefined) throw new ProviderUnavailable();
        const headers = Object.fromEntries(
          Object.entries(incoming.headers).flatMap(([name, value]) => typeof value === 'string' ? [[name, value]] : []));
        resolve({ getStatusCode: () => status, getHeaders: () => headers, getRawResponse: () => ({}),
          toJSON: async () => body, toStream: () => undefined });
      } catch {
        incoming.destroy();
        reject(new ProviderUnavailable());
      }
    });
    outgoing.on('error', reject);
    outgoing.end(data);
  });
}

export function oneAttempt(wire: Http['makeRequest'] = oneRequest): Http {
  return {
    getClientName: () => 'qualified-node',
    async makeRequest(...args) {
      try {
        return await wire(...args);
      } catch {
        // The SDK retries closed connections before consulting maxNetworkRetries.
        throw new ProviderUnavailable();
      }
    },
  };
}

const taxRemedies = {
  tax_invalid_input: {
    '/input/destination/address': 'Supply a supported address.',
    '/input/taxDate': 'Supply a whole-second instant within the calculation window.',
    '/postedAt': 'Use a supported posting instant.',
    '/providerRequest': 'Check the documented inputs for this operation.',
  },
  tax_reference_conflict: {
    '/key': 'Reconcile the original request and reference.',
    '/transactionRef': 'Reconcile the original request and reference.',
    '/reversalRef': 'Reconcile the original request and reference.',
  },
  tax_calculation_expired: { '/calculationRef': 'Reconcile the original obligation.' },
  tax_calculation_unusable: {
    '/calculationRef': 'Re-obtain the original reference in the bound account.',
    '/originalRef': 'Re-obtain the original reference in the bound account.',
    '/transaction/id': 'Re-obtain the original reference in the bound account.',
  },
} as const;
type TaxCode = keyof typeof taxRemedies;

export function fixedTaxRemedy(code: string, field: string): string | undefined {
  if (!Object.hasOwn(taxRemedies, code)) return undefined;
  const fields: Readonly<Record<string, string>> = taxRemedies[code as TaxCode];
  return Object.hasOwn(fields, field) ? fields[field] : undefined;
}

export class TaxProviderRejection extends Error {
  readonly code: TaxCode;
  readonly field: string;
  constructor(code: TaxCode, field: string) {
    super(fixedTaxRemedy(code, field) ?? integrityRefusal);
    this.name = 'TaxProviderRejection';
    this.code = code;
    this.field = field;
  }
}

function taxRejection(operation: string, { code, parameter, httpCode, rawKind }: ReturnType<typeof readProviderError>) {
  if (httpCode === 404 || code === 'resource_missing') return new TaxProviderRejection('tax_calculation_unusable',
    operation === 'commit' || operation.startsWith('calculation') ? '/calculationRef'
      : operation === 'reverse' ? '/originalRef' : '/transaction/id');
  if (code === 'tax_calculation_expired') return new TaxProviderRejection('tax_calculation_expired', '/calculationRef');
  if (rawKind === 'idempotency_error' || code === 'reference_already_exists') return new TaxProviderRejection('tax_reference_conflict',
    rawKind === 'idempotency_error' ? '/key' : operation === 'reverse' ? '/reversalRef' : '/transactionRef');
  return new TaxProviderRejection('tax_invalid_input', code === 'customer_tax_location_invalid' ? '/input/destination/address'
    : parameter === 'tax_date' ? '/input/taxDate' : parameter === 'posted_at' ? '/postedAt' : '/providerRequest');
}

export const transportStringBytes = 255;
const wireText = (value: unknown): value is string =>
  typeof value === 'string' && value.trim().length > 0 && Buffer.byteLength(value) <= transportStringBytes;

type Input = 'text' | 'integer' | 'boolean' | 'metadata' | { vector: Input }
  | { fields: Readonly<Record<string, Input>>; required: readonly string[] };
const fields = (shape: Readonly<Record<string, Input>>, ...required: string[]): Input => ({ fields: shape, required });
const address = fields({ line1: 'text', line2: 'text', city: 'text', state: 'text', postal_code: 'text', country: 'text' });
const paging = { limit: 'integer', starting_after: 'text', ending_before: 'text' } as const;
const cost = { amount: 'integer', tax_code: 'text', tax_behavior: 'text' } as const;
const inputShapes = {
  customer: fields({ metadata: 'metadata' }),
  intent: fields({ amount: 'integer', currency: 'text', payment_method_types: { vector: 'text' }, capture_method: 'text',
    customer: 'text', metadata: 'metadata', setup_future_usage: 'text', payment_method: 'text',
    confirm: 'boolean', off_session: 'boolean' }, 'amount', 'currency'),
  confirm: fields({ payment_method: 'text', return_url: 'text', use_stripe_sdk: 'boolean',
    off_session: 'boolean', error_on_requires_action: 'boolean' }),
  retrieve: fields({}),
  intents: fields({ customer: 'text', limit: 'integer', starting_after: 'text' }, 'customer'),
  capture: fields({ amount_to_capture: 'integer' }),
  cancel: fields({}),
  charges: fields({}),
  refund: fields({ payment_intent: 'text', amount: 'integer', metadata: 'metadata' }, 'payment_intent', 'amount'),
  refunds: fields({}),
  calculation: fields({ currency: 'text', customer_details: fields({ address, address_source: 'text' }),
    ship_from_details: fields({ address }), expand: { vector: 'text' }, tax_date: 'integer',
    shipping_cost: fields(cost),
    line_items: { vector: fields({ ...cost, quantity: 'integer', reference: 'text', metadata: 'metadata' }, 'reference') } },
  'currency', 'line_items'),
  calculationRead: fields({}),
  calculationLines: fields({ ...paging, expand: { vector: 'text' } }),
  registrations: fields({ ...paging, status: 'text' }),
  commit: fields({ calculation: 'text', reference: 'text', posted_at: 'integer', metadata: 'metadata' }, 'calculation', 'reference'),
  reverse: fields({ original_transaction: 'text', reference: 'text', mode: 'text', metadata: 'metadata',
    shipping_cost: fields({ amount: 'integer', amount_tax: 'integer' }),
    line_items: { vector: fields({ amount: 'integer', amount_tax: 'integer', reference: 'text', original_line_item: 'text' },
      'reference', 'original_line_item') } }, 'original_transaction', 'reference', 'mode'),
  transactionRead: fields({}),
  transactionLines: fields(paging),
};
type Operation = keyof typeof inputShapes;
/** These can take money. Without a known success such a call is never sent again: only a read of the payment says what it did. */
const charges: ReadonlySet<Operation> = new Set(['intent', 'confirm', 'capture']);
const targetOperations: ReadonlySet<Operation> = new Set(['confirm', 'retrieve', 'capture', 'cancel', 'charges', 'refunds',
  'calculationRead', 'calculationLines', 'transactionRead', 'transactionLines']);

function matchesInput(input: unknown, shape: Input): boolean {
  if (shape === 'text') return wireText(input);
  if (shape === 'integer') return typeof input === 'number' && Number.isSafeInteger(input);
  if (shape === 'boolean') return input === true || input === false;
  if (input === null || typeof input !== 'object') return false;
  if (typeof shape === 'object' && 'vector' in shape) {
    if (!Array.isArray(input)) return false;
    const indices = Object.keys(input);
    return indices.length === input.length && Reflect.ownKeys(input).length === input.length + 1
      && indices.every((key, index) => {
        const descriptor = Object.getOwnPropertyDescriptor(input, key);
        return key === String(index) && descriptor !== undefined && Object.hasOwn(descriptor, 'value')
          && matchesInput(descriptor.value, shape.vector);
      });
  }
  const prototype: unknown = Object.getPrototypeOf(input);
  if (prototype !== Object.prototype && prototype !== null) return false;
  if (shape !== 'metadata' && !shape.required.every(key => Object.hasOwn(input, key))) return false;
  return Reflect.ownKeys(input).every(key => {
    if (typeof key !== 'string' || !wireText(key)) return false;
    const descriptor = Object.getOwnPropertyDescriptor(input, key);
    if (descriptor?.enumerable !== true || !Object.hasOwn(descriptor, 'value')) return false;
    const item = shape === 'metadata' ? 'text' : Object.hasOwn(shape.fields, key) ? shape.fields[key] : undefined;
    return item !== undefined && matchesInput(descriptor.value, item);
  });
}

export async function openTestProvider(
  { secretKey, accountRef }: { secretKey: string; accountRef: string },
  { http = oneRequest, record = () => {}, now = Date.now }: { http?: Http['makeRequest']; record?: (entry: Evidence) => void; now?: () => number } = {},
) {
  if (!wireText(secretKey) || !/^sk_test_[A-Za-z0-9]+$/u.test(secretKey)) throw new Error(credentialRefusal);
  if (!wireText(accountRef) || !accountId.test(accountRef)) throw new Error(integrityRefusal);
  const { default: Sdk } = await import('stripe');
  if (Sdk.PACKAGE_VERSION !== sdkVersion) throw new Error(integrityRefusal);
  const sdk = new Sdk(secretKey, { apiVersion, maxNetworkRetries: 0, timeout: deadline, telemetry: false,
    emitEventBodies: false, httpClient: oneAttempt(http) });
  const scope = Object.freeze({ accountRef, mode: 'test' as const });
  let observedVersion: string | undefined;
  sdk.on('request', (event: ProviderSdk.RequestEvent) => { observedVersion = field(event, 'api_version', literal(apiVersion)); });
  try {
    const account = readAccount(await sdk.accounts.retrieveCurrent());
    if (account.kind !== 'account' || account.ref !== accountRef) throw new Error();
    const balance = readBalance(await sdk.balance.retrieve());
    if (balance.kind !== 'balance' || balance.live !== false || observedVersion !== apiVersion) throw new Error();
  } catch { throw new Error(integrityRefusal); }

  const salt = randomBytes(32);
  const hash = (value: string) => createHash('sha256').update(salt).update(value).digest('hex');
  const bindings = new Map<string, { request: unknown; sentAt: number; before: number; succeeded: boolean }>();
  async function call<T, P>(kind: 'card' | 'tax', operation: Operation, parameters: P,
    invoke: (request: P, options?: WriteOptions) => Promise<T>, target?: string,
    mutation?: { options: WriteOptions; ref?: (request: P) => unknown; before?: number }): Promise<T> {
    if (!matchesInput(parameters, inputShapes[operation]) || (targetOperations.has(operation) && !wireText(target))) {
      throw new Error(integrityRefusal);
    }
    const request = structuredClone(parameters);
    const key = mutation?.options?.idempotencyKey;
    let binding;
    let evidence: Evidence | undefined;
    let options: WriteOptions | undefined;
    if (mutation !== undefined) {
      if (!wireText(key)) throw new Error(integrityRefusal);
      const reference = mutation.ref === undefined ? target ?? key : mutation.ref(request);
      if (!wireText(reference)) throw new Error(integrityRefusal);
      const { before } = mutation;
      options = { idempotencyKey: key };
      const fingerprint = { kind, operation, reference, request };
      binding = bindings.get(key);
      const time = now();
      if (before !== undefined && !Number.isFinite(before)) throw new Error(integrityRefusal);
      const cutoff = before ?? Infinity;
      if (binding) {
        // The worker and the host keep this connection for their whole life. So every other call that failed can be repeated with
        // its key and its first request, or a refund that timed out once would wait for a restart.
        const failed = !binding.succeeded && !charges.has(operation);
        if (!isDeepStrictEqual(binding.request, fingerprint) || cutoff > binding.before || time >= Math.min(cutoff, binding.before)
          || (!failed && (!binding.succeeded || time >= binding.sentAt + replayLimit))) throw new Error(integrityRefusal);
        record({ operation, key: hash(key), reference: hash(reference), replayAgeMs: time - binding.sentAt });
      } else {
        if (time >= cutoff) throw new Error(integrityRefusal);
        binding = { request: structuredClone(fingerprint), sentAt: time, before: cutoff, succeeded: false };
        bindings.set(key, binding);
      }
      evidence = { operation, key: hash(key), reference: hash(reference) };
    }
    try {
      const result = await invoke(request, options);
      if (binding) binding.succeeded = true;
      return result;
    } catch (error) {
      if (error instanceof Sdk.errors.StripeError) {
        const rejected = readProviderError(error);
        if (operation === 'refund') {
          if (rejected.httpCode === 400 && rejected.code !== undefined) throw new RefundRejection(rejected.code);
        } else if (kind === 'card') {
          // The pinned SDK constructs a card error for every 402, even a contradictory error body.
          // An expired card, for example, has its own code. A code that this store does not know leaves the result unknown.
          const refusal = rejected.code === 'card_declined' ? rejected.code : field(error, 'code', issuerDecline);
          if (error instanceof Sdk.errors.StripeCardError && rejected.httpCode === 402 && rejected.rawKind === 'card_error' && refusal) {
            throw new CardRejection(refusal, error, request);
          }
          if (rejected.code === 'payment_intent_unexpected_state' && rejected.httpCode === 400) {
            throw new CardRejection(rejected.code);
          }
        } else if (rejected.httpCode === 400 || rejected.httpCode === 402 || rejected.httpCode === 404 || rejected.rawKind === 'idempotency_error') {
          const refusal = taxRejection(operation, rejected);
          if (evidence !== undefined && refusal.code === 'tax_reference_conflict') record({ ...evidence, effect: 'unknown' });
          throw refusal;
        }
      }
      if (evidence) record({ ...evidence, effect: 'unknown' });
      throw new ProviderUnavailable();
    }
  }

  const card = Object.freeze({
    customer: (parameters: ProviderSdk.CustomerCreateParams, options: WriteOptions) =>
      call('card', 'customer', parameters, (body, bound) => sdk.customers.create(body, bound), undefined, { options }),
    create: (parameters: ProviderSdk.PaymentIntentCreateParams, options: WriteOptions) =>
      call('card', 'intent', parameters, (body, bound) => sdk.paymentIntents.create(body, bound), undefined, { options }),
    confirm: (id: string, parameters: ProviderSdk.PaymentIntentConfirmParams, options: WriteOptions) =>
      call('card', 'confirm', parameters, (body, bound) => sdk.paymentIntents.confirm(id, body, bound), id, { options }),
    retrieve: (id: string, timeout = deadline) =>
      call('card', 'retrieve', {}, () => sdk.paymentIntents.retrieve(id, { expand: ['latest_charge'] }, { timeout }), id),
    intents: (parameters: ProviderSdk.PaymentIntentListParams) =>
      call('card', 'intents', parameters, body => sdk.paymentIntents.list(body)),
    capture: (id: string, options: WriteOptions, before: number) =>
      call('card', 'capture', { amount_to_capture: 1000 }, (body, bound) => sdk.paymentIntents.capture(id, body, bound), id, { options, before }),
    cancel: (id: string, options: WriteOptions) =>
      call('card', 'cancel', {}, (body, bound) => sdk.paymentIntents.cancel(id, body, bound), id, { options }),
    charges: (id: string) => call('card', 'charges', {}, () => sdk.charges.list({ payment_intent: id, limit: 100 }), id),
    refund: (parameters: ProviderSdk.RefundCreateParams, options: WriteOptions) =>
      call('card', 'refund', parameters, (body, bound) => sdk.refunds.create(body, bound), undefined, { options }),
    refunds: (id: string) => call('card', 'refunds', {}, () => sdk.refunds.list({ payment_intent: id, limit: 100 }), id),
  });
  const tax = Object.freeze({
    scope,
    calculations: Object.freeze({
      create: (params: ProviderSdk.Tax.CalculationCreateParams, options: WriteOptions) =>
        call('tax', 'calculation', params, (body, bound) => sdk.tax.calculations.create(body, bound), undefined,
          { options, ref: body => body.line_items[0]?.reference }),
      retrieve: (id: string) => call('tax', 'calculationRead', {},
        () => sdk.tax.calculations.retrieve(id, { expand: ['shipping_cost.tax_breakdown'] }), id),
      listLineItems: (id: string, params: ProviderSdk.Tax.CalculationListLineItemsParams) =>
        call('tax', 'calculationLines', params, body => sdk.tax.calculations.listLineItems(id, body), id),
    }),
    registrations: Object.freeze({ list: (params: ProviderSdk.Tax.RegistrationListParams) =>
      call('tax', 'registrations', params, body => sdk.tax.registrations.list(body)) }),
    transactions: Object.freeze({
      createFromCalculation: (params: ProviderSdk.Tax.TransactionCreateFromCalculationParams, options: WriteOptions, before?: number) =>
        call('tax', 'commit', params, (body, bound) => sdk.tax.transactions.createFromCalculation(body, bound), undefined,
          { options, ref: body => body.reference, ...(before === undefined ? {} : { before }) }),
      createReversal: (params: ProviderSdk.Tax.TransactionCreateReversalParams, options: WriteOptions, before?: number) =>
        call('tax', 'reverse', params, (body, bound) => sdk.tax.transactions.createReversal(body, bound), undefined,
          { options, ref: body => body.reference, ...(before === undefined ? {} : { before }) }),
      retrieve: (id: string) => call('tax', 'transactionRead', {}, () => sdk.tax.transactions.retrieve(id), id),
      listLineItems: (id: string, params: ProviderSdk.Tax.TransactionListLineItemsParams) =>
        call('tax', 'transactionLines', params, body => sdk.tax.transactions.listLineItems(id, body), id),
    }),
  } satisfies Options['client']);
  return Object.freeze({ scope, card, tax, apiVersion: observedVersion });
}

export type VerifiedTestProvider = Awaited<ReturnType<typeof openTestProvider>>;

export function composeProviderTax(provider: VerifiedTestProvider, options: Omit<Options, 'client'>) {
  return composeProviderTaxClient({ ...options, client: provider.tax });
}

export function composeProviderTaxClient(options: Options) {
  // The installation is part of the provider's recovery key. Carry the
  // same frozen value through the bridge for both posting and reversal.
  return Object.assign(createStripeTaxAdapter({ ...options }), { reportingInstallationRef: options.installationRef });
}

function refundFacts({ id, status, amount, currency, metadata }: ProviderSdk.Refund) {
  return { id, status, amount, currency, metadata };
}

/**
 * Card-only PaymentIntent client over a verified provider transport.
 * Pins `payment_method_types: ['card']` and `capture_method: 'automatic'`
 * without enabling automatic payment methods or unconfigured wallets.
 */
export function createCardPaymentIntentClient(provider: VerifiedTestProvider) {
  type ReadIntent = Awaited<ReturnType<VerifiedTestProvider['card']['retrieve']>>;
  function readCardError(intent: ReadIntent, error: NonNullable<ReadIntent['last_payment_error']>) {
    const code = declineCode(error.code);
    // Keep an untyped observation in its original redacted form. Only a
    // current, correlated card error can supply additional issuer facts.
    if (intent.status !== 'requires_payment_method' || error.type === undefined) return { code: code ?? null };
    const charge = typeof intent.latest_charge === 'string' ? intent.latest_charge : intent.latest_charge?.id;
    const method = typeof intent.payment_method === 'string' ? intent.payment_method : intent.payment_method?.id;
    const previous = field(error, 'payment_method', value => typeof value === 'string' ? value : field(value, 'id', reference('pm')));
    const reason = code ?? issuerDecline(error.code);
    const decline = issuerDecline(error.decline_code);
    const advice = field(error, 'advice_code', value => typeof value === 'string' && isPaymentRetryAdviceCode(value) ? value : undefined);
    if (error.type !== 'card_error' || !reason
      || (error.charge && charge && error.charge !== charge)
      || (error.payment_method && (!previous || (method && previous !== method)))
      || (error.payment_method?.type && error.payment_method.type !== 'card')
      || (error.decline_code && !decline) || (error.advice_code && !advice)) throw new ProviderUnavailable();
    return { type: error.type, code: reason, ...(decline ? { decline_code: decline } : {}), ...(advice ? { advice_code: advice } : {}) };
  }
  // The cancel reply normally carries only a charge ID. Check any
  // expanded evidence before reducing it to the same references.
  function cardRef(card: ReadIntent['payment_method'] | undefined, customer: ReadIntent['customer']) {
    return card && typeof card === 'object' && card.type === 'card' && card.livemode === false
      && (card.customer === undefined || card.customer === customer) ? reference('pm')(card.id) : undefined;
  }
  function renewalMethod(payment: ReadIntent) {
    const method = payment.payment_method;
    if (payment.livemode !== false || payment.capture_method !== 'automatic' || payment.next_action !== null
      || payment.amount_capturable !== 0 || typeof payment.customer !== 'string') return;
    if (method === null) return null;
    return typeof method === 'string' ? reference('pm')(method) : cardRef(method, payment.customer);
  }
  function renewalFacts(payment: ReadIntent) {
    const charge = payment.latest_charge;
    const metadata = payment.metadata;
    const error = payment.last_payment_error;
    const method = renewalMethod(payment);
    if (!charge || typeof charge !== 'object' || metadata?.mode !== 'subscription_cycle'
      || metadata.providerFlow !== 'off_session_payment' || metadata.source !== 'openlup.payment-control'
      || !metadata.orderRef || !metadata.providerRequestFingerprint
      || charge.livemode !== false || charge.status !== 'failed' || !reference('pm')(charge.payment_method)
      || (method !== null && method !== charge.payment_method)
      || (error !== null && cardRef(error?.payment_method, payment.customer) !== charge.payment_method)
      || charge.payment_method_details?.type !== 'card' || charge.payment_intent !== payment.id
      || charge.amount !== payment.amount || charge.currency !== payment.currency
      || typeof charge.customer !== 'string' || charge.customer !== payment.customer
      || charge.amount_captured !== 0 || charge.amount_refunded !== 0
      || charge.paid !== false || charge.captured !== false || charge.refunded !== false) return {};
    return { renewal: {
      livemode: payment.livemode, source: metadata.source, providerFlow: metadata.providerFlow, mode: metadata.mode,
      orderRef: metadata.orderRef, providerRequestFingerprint: metadata.providerRequestFingerprint,
      amountCapturable: payment.amount_capturable, errorCharge: error?.charge ?? null, errorMethod: error?.payment_method?.id ?? null,
      charge: { id: charge.id, intent: charge.payment_intent, customer: charge.customer, method: charge.payment_method,
        methodType: charge.payment_method_details.type, status: charge.status, amount: charge.amount, currency: charge.currency,
        livemode: charge.livemode, paid: charge.paid, captured: charge.captured, refunded: charge.refunded,
        amountCaptured: charge.amount_captured, amountRefunded: charge.amount_refunded },
    } };
  }
  const readFacts = (intent: ReadIntent, cancel = false) => ({
    id: intent.id,
    status: intent.status,
    amount: intent.amount,
    amount_received: intent.amount_received,
    currency: intent.currency,
    client_secret: intent.client_secret ?? null,
    customer: typeof intent.customer === 'string' ? intent.customer : intent.customer?.id ?? null,
    payment_method: typeof intent.payment_method === 'string' ? intent.payment_method : intent.payment_method?.id ?? null,
    latest_charge: typeof intent.latest_charge === 'string' ? intent.latest_charge : intent.latest_charge?.id ?? null,
    next_action: intent.next_action ? { type: intent.next_action.type ?? null } : null,
    ...(intent.last_payment_error && (!cancel || intent.status === 'canceled')
      ? { last_payment_error: readCardError(intent, intent.last_payment_error) } : {}),
  });
  return {
    ownAccountRef: provider.scope.accountRef,
    async createPaymentIntent(
      input: {
        amount: number;
        currency: string;
        customer?: string;
        paymentMethod?: string;
        offSession?: boolean;
        setupFutureUsage?: 'off_session';
        metadata: Record<string, string>;
      },
      options: { idempotencyKey: string },
    ) {
      if (input.offSession && (!input.customer || !input.paymentMethod || input.setupFutureUsage)) {
        throw new Error(integrityRefusal);
      }
      const intent = await provider.card.create(
        {
          amount: input.amount,
          currency: input.currency,
          payment_method_types: ['card'],
          capture_method: 'automatic',
          ...(input.customer ? { customer: input.customer } : {}),
          ...(input.offSession ? { off_session: true, confirm: true, payment_method: input.paymentMethod } : {}),
          ...(input.setupFutureUsage ? { setup_future_usage: input.setupFutureUsage } : {}),
          metadata: input.metadata,
        },
        options,
      );
      return {
        id: intent.id,
        status: intent.status,
        amount: intent.amount,
        amount_received: intent.amount_received,
        currency: intent.currency,
        client_secret: intent.client_secret ?? null,
        customer: typeof intent.customer === 'string' ? intent.customer : intent.customer?.id ?? null,
        payment_method: typeof intent.payment_method === 'string' ? intent.payment_method : intent.payment_method?.id ?? null,
        latest_charge: typeof intent.latest_charge === 'string' ? intent.latest_charge : intent.latest_charge?.id ?? null,
        next_action: intent.next_action ? { type: intent.next_action.type ?? null } : null,
      };
    },
    retrievePaymentIntent: async (paymentIntentId: string) => readFacts(await provider.card.retrieve(paymentIntentId)),
    /** One read of the payment with the order that it names and the time of its latest charge. */
    async retrievePaymentIntentForRecovery(paymentIntentId: string) {
      const payment = await provider.card.retrieve(paymentIntentId);
      return { ...renewalFacts(payment), intent: readFacts(payment), localIntentId: payment.metadata?.paymentIntentId ?? null,
        chargedAt: typeof payment.latest_charge === 'object' ? payment.latest_charge?.created ?? null : null };
    },
    /** Every payment of one customer with the order that it names. The provider shows a new payment in this list at once. */
    async listCustomerPaymentIntents(customer: string) {
      const payments: { id: string; localIntentId: string | null }[] = [];
      for (let page = 0; page < 10; page++) {
        const last = payments.at(-1)?.id;
        const { data, has_more } = await provider.card.intents({ customer, limit: 100, ...(last ? { starting_after: last } : {}) });
        payments.push(...data.map(payment => ({ id: payment.id, localIntentId: payment.metadata?.paymentIntentId ?? null })));
        if (has_more === false) return { payments, complete: true };
        if (has_more !== true || !data.length) break;
      }
      return { payments, complete: false };
    },
    async cancelPaymentIntent(paymentIntentId: string) {
      // Cancelling twice is harmless. The provider repeats its first answer to a key, also an error, so each call has its own key.
      const intent = await provider.card.cancel(paymentIntentId, { idempotencyKey: `cancel:${paymentIntentId}:${randomUUID()}` });
      // A transport rejection can mean a lost reply. A returned conflict
      // must survive the subsequent clean read. Closure requires an explicit
      // null or the exact card reference, never an omitted method.
      if (!intent) return { id: '', status: '' };
      const facts = readFacts(intent, true);
      if (intent.status !== 'canceled' || !facts.latest_charge) return facts;
      const method = typeof intent.latest_charge === 'string' ? renewalMethod(intent)
        : renewalFacts(intent).renewal?.charge.method;
      if (intent.last_payment_error === null && method !== undefined) {
        const { paymentIntentId, orderRef, providerRequestFingerprint, mode, providerFlow, source } = intent.metadata ?? {};
        const metadata = { paymentIntentId, orderRef, providerRequestFingerprint, mode, providerFlow, source };
        if (Object.values(metadata).every(value => typeof value === 'string' && value.length > 0)) {
          return { ...facts, payment_method: method, metadata };
        }
      }
      const { payment_method: _unverified, ...incomplete } = facts;
      return incomplete;
    },
    async createRefund(input: { paymentIntent: string; amount: number; metadata: Record<string, string> },
      options: { idempotencyKey: string }) {
      return refundFacts(await provider.card.refund(
        { payment_intent: input.paymentIntent, amount: input.amount, metadata: input.metadata }, options));
    },
    async listRefunds(paymentIntentId: string) {
      const page = await provider.card.refunds(paymentIntentId);
      return { refunds: page.data.map(refundFacts), complete: !page.has_more };
    },
    async ensureCustomer(input: { clientId: string; metadata: Record<string, string> }, options: { idempotencyKey: string }) {
      const customer = await provider.card.customer({ metadata: { ...input.metadata, clientId: input.clientId } }, options);
      return customer.id;
    },
  };
}
