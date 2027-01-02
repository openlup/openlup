import { existsSync } from 'node:fs';
import type { IncomingHttpHeaders } from 'node:http';
import type { JobLeasePort } from '@openlup/core/platform-runtime';
import type { StoreJobHealthObservation, StoreJobsComposition } from '@openlup/platform/composition';
import { z } from 'zod';
import { isStoreOperation, operations, type ActionInput, type ActionResult, type StoreOperationName } from '../shared/api.ts';
import type { StarterCatalogueItem } from '../shared/catalogue-products.ts';
import type { StoreConfig } from '../shared/config.ts';
import { isRecord } from '../shared/offer.ts';
import { isOperationValue, operationTypes, type OperationInput, type OperationValue } from '../shared/operation-types.ts';
import type { PaymentElementCspDirectives } from '../shared/payment-element.ts';
import { completeRefusal, starterDiagnostic, starterDiagnosticCode, storeRefusal, unusedSeamCodes, unusedSeamGuidance } from '../shared/refusals.ts';
import { actionAdmission, dispatchAction, hostFailure, inspectActionEnvelope, prepareActionSuccess, type ActionAdmissionClasses, type ActionContext, type ApplicationBindings } from './bindings.ts';
import type { RenewalSaleOwner } from './renewal-sale-policy.ts';
import type { StoreReturnStockBinding } from './return-stock.ts';

type ReadonlyData<T> = T extends object ? { readonly [K in keyof T]: ReadonlyData<T[K]> } : T;
type Result<T> = (Extract<ActionResult, { ok: true }> & { value: T }) | Extract<ActionResult, { ok: false }>;
type QuoteInput = OperationInput<'offer.validate'>;
type QuoteResult = Result<OperationValue<'offer.validate'>>;

export interface StoreOperationActor {
  readonly kind: 'anonymous' | 'customer' | 'operator';
  readonly principalRef?: string;
  readonly customerRef: string | null;
  readonly operatorRef: string | null;
}

export interface StoreOperationContext {
  readonly configuration: ReadonlyData<StoreConfig>;
  readonly commandKey: string;
  readCatalogue(): Promise<Result<readonly ReadonlyData<StarterCatalogueItem>[]>>;
  readAvailability(sku: string): Promise<number | null>;
  quote(input: QuoteInput): Promise<QuoteResult>;
}

export interface StoreOperation<Input extends ActionInput = ActionInput, Value = unknown> {
  name: StoreOperationName;
  admission: keyof ActionAdmissionClasses;
  quotes?: boolean;
  parseInput(input: ActionInput): Input | undefined;
  handler(input: Input, actor: StoreOperationActor, context: StoreOperationContext): Result<Value> | Promise<Result<Value>>;
  fixtures?: Readonly<Record<string, Result<Value>>>;
}

export interface SchemaStoreOperation<InputSchema extends z.ZodType, ResultSchema extends z.ZodType>
  extends Omit<StoreOperation<ActionInput, z.input<ResultSchema>>, 'parseInput' | 'handler'> {
  input: z.input<InputSchema> extends ActionInput ? InputSchema : never;
  result: ResultSchema;
  handler(input: z.output<InputSchema>, actor: StoreOperationActor, context: StoreOperationContext):
    Result<z.input<ResultSchema>> | Promise<Result<z.input<ResultSchema>>>;
}

type MountedOperation = Omit<StoreOperation, 'parseInput' | 'handler'> & {
  handler(input: unknown, actor: StoreOperationActor, context: StoreOperationContext): ReturnType<StoreOperation['handler']>;
} & (
  | { parseInput: StoreOperation['parseInput']; input?: never; result?: never }
  | { parseInput?: never; input: z.ZodType; result: z.ZodType }
);

export const storeMountPath = 'owned/host-mount.ts';
const quoteWindowMs = 60_000;
const publicQuoteRequests = 10;
const quoteRequesterCapacity = 4096;

const mountGuidance = {
  starter_store_operation_collision: {
    cause: 'The name is already registered.',
    fix: 'Give each operation definition a unique store.* name.',
  },
  starter_store_operation_namespace: {
    cause: 'Store operation names must use the store.* namespace.',
    fix: 'Give the operation a unique store.* name.',
  },
};

function mountRefusal(code: keyof typeof mountGuidance | 'starter_store_mount_invalid', subject: string | undefined,
  { cause: explanation, fix }: { cause: string; fix: string }, cause?: unknown) {
  const observed = `${storeMountPath}${subject === undefined ? '' : ` (${JSON.stringify(subject)})`}`;
  const error = new Error(`${code}: ${observed}\nObserved: ${observed}\nCause: ${explanation}\nFix: ${fix}\nRecheck: Run \`npm start\`.`, { cause });
  return starterDiagnostic(code, error, { path: storeMountPath, fix });
}

function invalidMount(explanation: string, fix: string, subject?: string, cause?: unknown) {
  return mountRefusal('starter_store_mount_invalid', subject, { cause: explanation, fix }, cause);
}

/** Use declared sources even when no adapter has yet been constructed. */
export function mountedPaymentRefusal(slot: Pick<StoreProviderBindings, 'paymentAdapter' | 'paymentRailMode'> | undefined,
  hasOwnedAdapters = false, trialSource?: 'composeNativeBindings' | 'createApplication') {
  const prefix = trialSource === 'composeNativeBindings' ? 'options.' : 'providerBindings.';
  const mounted: string[] = [];
  if (hasOwnedAdapters) mounted.push('ownedPaymentAdapters');
  if (slot?.paymentAdapter) mounted.push(prefix + 'paymentAdapter');
  if (slot?.paymentRailMode === 'live') mounted.push(prefix + 'paymentRailMode');
  if (!mounted.length) return;
  const observed = `The store configures ${mounted.map(name => '`' + name + '`').join(' and ')}.`;
  if (!trialSource) return storeRefusal('payment_test_key_required', mounted[0]!, observed);
  const source = trialSource === 'composeNativeBindings'
    ? 'the options passed to composeNativeBindings'
    : 'the mount passed to createApplication (owned/host-mount.ts for the default mount)';
  const fix = mounted.map(name => name === 'ownedPaymentAdapters'
    ? 'Clear ownedPaymentAdapters in owned/payment-rail.ts.'
    : 'Remove ' + name + ' from ' + source + '.').join(' ');
  return completeRefusal('payment_test_key_required', mounted[0]!, observed,
    'The local storefront trial accepts only simulated payments.', fix,
    "Restart the same local trial harness and POST to storefrontV1Path('application.status') again.");
}

/** This host has no consumer for these seams. Accepting an adapter would look like a working integration. */
export function refuseUnusedProviderSeams(
  mounted: Readonly<Record<keyof typeof unusedSeamCodes, boolean>>,
) {
  for (const seam of ['fulfillment', 'email', 'invoicing'] as const) {
    if (!mounted[seam]) continue;
    const code = unusedSeamCodes[seam];
    throw starterDiagnostic(code, undefined, { path: storeMountPath, fix: unusedSeamGuidance[code].fix });
  }
}

const webhookPathPattern = /^\/api\/webhooks\/[a-z0-9][a-z0-9_-]*$/u;

export interface ProviderWebhookRoute {
  readonly path: `/api/webhooks/${string}`;
  handle(input: {
    readonly rawBody: Buffer;
    readonly headers: IncomingHttpHeaders;
    readonly receivedAt: string;
  }): Promise<{ status: number; body?: unknown }> | { status: number; body?: unknown };
}

export interface StoreProviderBindings {
  /** Dedicated host-owned database, outside the platform transfer set. */
  readonly savedCartPool?: import('pg').Pool;
  readonly paymentAdapter?: unknown;
  readonly paymentRailMode?: 'test' | 'live';
  /** Optional server authority for the store's own test payment and tax composition. */
  readonly saleOwner?: RenewalSaleOwner;
  readonly paymentElement?: ApplicationBindings['paymentElement'];
  readonly fulfillmentAdapters?: readonly unknown[];
  readonly taxAdapter?: unknown;
  readonly emailTransport?: unknown;
  readonly invoiceProvider?: unknown;
  /** Optional return stock owner binding or `{ mode: 'manual', readCondition }` for manual-only starter restocks. */
  readonly decideReturnStock?: StoreReturnStockBinding;
  /** Names the requester of a limit: a lowercase 64-hex SHA-256 digest, or undefined. Not together with `--trusted-proxy`. */
  readonly requesterKey?: ApplicationBindings['requesterKey'];
  readonly csp?: PaymentElementCspDirectives;
}

export interface StoreJobsMountOptions {
  readonly composition: StoreJobsComposition;
  readonly runnerMode?: 'http-cron' | 'worker' | 'none';
  readonly cronSecretEnv?: () => { CRON_SECRET?: string };
  readonly invocationSource?: string;
  readonly lease?: JobLeasePort;
  readonly timeoutMs?: number;
  readonly onError?: (jobId: string, error: unknown) => void;
  readonly observations?: Record<string, StoreJobHealthObservation>;
  readonly runtimeIdentityStatus?: 'matched' | 'unseeded' | 'mismatch' | 'ambiguous';
}

export type StoreJobsMount = StoreJobsComposition | StoreJobsMountOptions;

export interface StoreMount {
  readonly storeOperations: unknown;
  readonly providerBindings?: StoreProviderBindings | undefined;
  readonly providerWebhookRoutes?: readonly ProviderWebhookRoute[] | undefined;
  readonly storeJobs?: StoreJobsMount | undefined;
}

const VALID_RUNNER_MODES = new Set(['http-cron', 'worker', 'none']);
const VALID_IDENTITY_STATUSES = new Set(['matched', 'unseeded', 'mismatch', 'ambiguous']);

function isStoreJobsComposition(value: unknown): value is StoreJobsComposition {
  return isRecord(value)
    && !Array.isArray(value)
    && Array.isArray(value.jobs)
    && isRecord(value.projection)
    && Array.isArray(value.projection.jobs)
    && typeof value.projection.definitionDigest === 'string';
}

function validateStoreJobs(value: unknown): StoreJobsMount | undefined {
  if (value === undefined) return undefined;
  if (isStoreJobsComposition(value)) return value;
  if (!isRecord(value) || Array.isArray(value) || !isStoreJobsComposition(value.composition)) {
    throw invalidMount(
      'The storeJobs export must be a composeStoreJobs() composition or { composition, ... } mount options.',
      'Export storeJobs from composeStoreJobs() (or { composition, ... }) in owned/host-mount.ts, or leave undefined.',
      'storeJobs',
    );
  }
  if (value.runnerMode !== undefined && (typeof value.runnerMode !== 'string' || !VALID_RUNNER_MODES.has(value.runnerMode))) {
    throw invalidMount('storeJobs.runnerMode must be http-cron, worker, or none.', 'Set a valid storeJobs.runnerMode.', 'storeJobs.runnerMode');
  }
  if (value.cronSecretEnv !== undefined && typeof value.cronSecretEnv !== 'function') {
    throw invalidMount('storeJobs.cronSecretEnv must be a function.', 'Provide () => ({ CRON_SECRET }) for storeJobs.cronSecretEnv.', 'storeJobs.cronSecretEnv');
  }
  if (value.invocationSource !== undefined && (typeof value.invocationSource !== 'string' || !value.invocationSource.trim())) {
    throw invalidMount('storeJobs.invocationSource must be a non-empty string.', 'Set a non-empty invocationSource string.', 'storeJobs.invocationSource');
  }
  if (value.timeoutMs !== undefined && (typeof value.timeoutMs !== 'number' || !Number.isSafeInteger(value.timeoutMs) || value.timeoutMs <= 0 || value.timeoutMs > 2_147_483_647)) {
    throw invalidMount('storeJobs.timeoutMs must be a positive 32-bit integer.', 'Pass a valid timeoutMs in milliseconds.', 'storeJobs.timeoutMs');
  }
  if (value.onError !== undefined && typeof value.onError !== 'function') {
    throw invalidMount('storeJobs.onError must be a function.', 'Pass a function (jobId, error) => void.', 'storeJobs.onError');
  }
  if (value.runtimeIdentityStatus !== undefined && (typeof value.runtimeIdentityStatus !== 'string' || !VALID_IDENTITY_STATUSES.has(value.runtimeIdentityStatus))) {
    throw invalidMount('storeJobs.runtimeIdentityStatus is invalid.', 'Use matched, unseeded, mismatch, or ambiguous.', 'storeJobs.runtimeIdentityStatus');
  }
  return value as unknown as StoreJobsMountOptions;
}

function validateProviderBindings(value: unknown): StoreProviderBindings | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value) || Array.isArray(value)) {
    throw invalidMount('The providerBindings export must be a plain object when defined.',
      'Export an object (or undefined) as providerBindings from owned/host-mount.ts.', 'providerBindings');
  }
  if (value.fulfillmentAdapters !== undefined && !Array.isArray(value.fulfillmentAdapters)) {
    throw invalidMount('providerBindings.fulfillmentAdapters must be an array when defined.',
      'Export an array of fulfillment adapters or remove providerBindings.fulfillmentAdapters from owned/host-mount.ts.',
      'providerBindings.fulfillmentAdapters');
  }
  if (value.decideReturnStock !== undefined) {
    const binding = value.decideReturnStock;
    const validManual = isRecord(binding) && !Array.isArray(binding) && binding.mode === 'manual'
      && (binding.readCondition === undefined || typeof binding.readCondition === 'function')
      && (binding.now === undefined || typeof binding.now === 'function');
    const validOwner = isRecord(binding) && !Array.isArray(binding) && !('mode' in binding)
      && typeof binding.readCondition === 'function' && typeof binding.decide === 'function'
      && (binding.readDecision === undefined || typeof binding.readDecision === 'function');
    if (!validManual && !validOwner) {
      throw invalidMount('providerBindings.decideReturnStock must provide mode: "manual" or a ReturnStockBinding with readCondition and decide.',
        'Provide { mode: "manual" } (with optional readCondition) or a ReturnStockBinding with readCondition and decide in owned/host-mount.ts.',
        'providerBindings.decideReturnStock');
    }
  }
  return value as StoreProviderBindings;
}

function validateWebhookRoutes(value: unknown): readonly ProviderWebhookRoute[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    throw invalidMount('The providerWebhookRoutes export must be an array when defined.',
      'Export an array of webhook route handlers from owned/host-mount.ts.', 'providerWebhookRoutes');
  }
  const seen = new Set<string>();
  const routes: ProviderWebhookRoute[] = [];
  for (const [index, entry] of value.entries()) {
    if (!isRecord(entry) || typeof entry.path !== 'string' || !webhookPathPattern.test(entry.path)) {
      throw invalidMount('A provider webhook route has a missing or invalid path.',
        'Use paths matching /api/webhooks/<provider> in providerWebhookRoutes.', `providerWebhookRoutes[${index}]`);
    }
    if (seen.has(entry.path)) {
      throw invalidMount('Duplicate provider webhook path.',
        'Give each entry in providerWebhookRoutes a unique /api/webhooks/<provider> path.', entry.path);
    }
    if (typeof entry.handle !== 'function') {
      throw invalidMount('A provider webhook route lacks a handle function.',
        'Provide a handle({ rawBody, headers, receivedAt }) function.', entry.path);
    }
    seen.add(entry.path);
    routes.push(entry as unknown as ProviderWebhookRoute);
  }
  return routes;
}

export function resolveStoreMountInput(source: unknown): {
  operations: unknown;
  providerBindings?: StoreProviderBindings | undefined;
  providerWebhookRoutes: readonly ProviderWebhookRoute[];
  storeJobs?: StoreJobsMount | undefined;
} {
  if (isRecord(source) && !Array.isArray(source) && 'storeOperations' in source) {
    return {
      operations: source.storeOperations,
      providerBindings: validateProviderBindings(source.providerBindings),
      providerWebhookRoutes: validateWebhookRoutes(source.providerWebhookRoutes),
      storeJobs: validateStoreJobs(source.storeJobs),
    };
  }
  return { operations: source, providerWebhookRoutes: [] };
}

export async function loadStoreMount(
  loader?: () => Promise<{
    storeOperations?: unknown;
    providerBindings?: unknown;
    providerWebhookRoutes?: unknown;
    storeJobs?: unknown;
  }>,
): Promise<StoreMount> {
  // The URL import lets stores typecheck without the optional owned mount.
  const ownedMount = new URL('../owned/host-mount.ts', import.meta.url);
  if (!loader && !existsSync(ownedMount)) return { storeOperations: [], providerWebhookRoutes: [] };
  try {
    const mounted = await (loader ? loader() : import(ownedMount.href) as Promise<{
      storeOperations?: unknown;
      providerBindings?: unknown;
      providerWebhookRoutes?: unknown;
      storeJobs?: unknown;
    }>);
    return {
      storeOperations: mounted.storeOperations,
      providerBindings: validateProviderBindings(mounted.providerBindings),
      providerWebhookRoutes: validateWebhookRoutes(mounted.providerWebhookRoutes),
      storeJobs: validateStoreJobs(mounted.storeJobs),
    };
  } catch (cause) {
    if (starterDiagnosticCode(cause) === 'starter_store_mount_invalid') throw cause;
    throw invalidMount('The owned mount failed to load.', 'Correct the reported module error in owned/host-mount.ts or its imports.', undefined, cause);
  }
}

export async function loadStoreOperations(): Promise<unknown> {
  return (await loadStoreMount()).storeOperations;
}

export function composeStoreOperations(source: unknown, managed: ApplicationBindings['actions']) {
  if (!Array.isArray(source)) throw invalidMount('The storeOperations export is missing or is not an array.',
    'Export a storeOperations array from owned/host-mount.ts.');
  const entries = new Map<StoreOperationName, MountedOperation>();
  const reserved = new Set<string>(operations);
  for (const [index, definition] of (source as unknown[]).entries()) {
    if (!isRecord(definition) || typeof definition.name !== 'string') throw invalidMount('The operation definition lacks a string name.',
      'Use an operation object with a name in the store.* namespace.', `storeOperations[${index}]`);
    const { name, admission, quotes, parseInput, handler, fixtures, input, result } = definition;
    if (reserved.has(name) || Object.hasOwn(managed, name)) {
      throw mountRefusal('starter_store_operation_collision', name, mountGuidance.starter_store_operation_collision);
    }
    if (!isStoreOperation(name)) throw mountRefusal('starter_store_operation_namespace', name, mountGuidance.starter_store_operation_namespace);
    if (admission !== 'public' && admission !== 'customer' && admission !== 'operator') {
      throw invalidMount('The admission field is missing or unsupported.', 'Set admission to public, customer, or operator.', name);
    }
    if (quotes !== undefined && typeof quotes !== 'boolean') {
      throw invalidMount('The quotes field must be a boolean when present.', 'Set quotes to true or false, or omit it.', name);
    }
    const schemaBacked = 'input' in definition || 'result' in definition;
    if (schemaBacked && ('parseInput' in definition || !(input instanceof z.ZodType) || !(result instanceof z.ZodType))) {
      throw invalidMount('A schema-backed mount requires input and result schemas and cannot declare parseInput.',
        'Provide both synchronous Zod schemas or use only a legacy parseInput function.', name);
    }
    if (!schemaBacked && typeof parseInput !== 'function') throw invalidMount('The parseInput field is missing or is not a function.',
      'Provide a parseInput function that validates the operation input.', name);
    if (typeof handler !== 'function') throw invalidMount('The handler field is missing or is not a function.',
      'Provide a handler function that returns an operation result.', name);
    if (fixtures !== undefined && !isRecord(fixtures)) {
      throw invalidMount('The fixtures field must be an object when present.', 'Map fixture states to operation results, or omit fixtures.', name);
    }
    reserved.add(name);
    entries.set(name, { name, admission, ...(quotes === undefined ? {} : { quotes }),
      ...(schemaBacked ? { input: input as z.ZodType, result: result as z.ZodType } : { parseInput: parseInput as StoreOperation['parseInput'] }),
      handler: handler as MountedOperation['handler'],
      ...(fixtures === undefined ? {} : { fixtures: fixtures as NonNullable<StoreOperation['fixtures']> }) });
  }

  let windowEndsAt = 0;
  const counts = new Map<string, number>();
  const requesterDigest = /^[0-9a-f]{64}$/u;
  function admitPublicQuote(key: string | undefined) {
    if (!key || !requesterDigest.test(key)) return { ok: false, code: 'starter_requester_unavailable' } as const;
    const now = performance.now();
    if (now >= windowEndsAt) {
      windowEndsAt = now + quoteWindowMs;
      counts.clear();
    }
    const count = counts.get(key);
    if (count === publicQuoteRequests || (count === undefined && counts.size >= quoteRequesterCapacity)) {
      return { ok: false, code: 'starter_store_quote_throttled', status: 429 } as const;
    }
    counts.set(key, (count ?? 0) + 1);
  }

  function parseSchemaInput(name: StoreOperationName, input: ActionInput) {
    const schema = entries.get(name)?.input;
    if (!schema) return;
    const checked = schema.safeParse(input, { jitless: true });
    return checked.success ? { ok: true as const, value: checked.data } : { ok: false as const,
      code: 'starter_input_invalid', status: 400 as const, fix: 'Send a JSON object matching the input schema in owned/host-mount.ts.' };
  }

  return {
    names: [...entries.keys()],
    has: (name: StoreOperationName) => entries.has(name),
    resultSchema: (name: StoreOperationName) => entries.get(name)?.result,
    parseSchemaInput,
    async dispatch(name: StoreOperationName, input: ActionInput, context: ActionContext, bindings: ApplicationBindings,
      fixtureState?: string, ownedInput?: Extract<ReturnType<typeof parseSchemaInput>, { ok: true }>): Promise<ActionResult> {
      const operation = entries.get(name);
      if (!operation) return { ok: false, code: 'starter_operation_unknown', status: 400 };
      const refusal = actionAdmission(operation.admission, context.actor);
      if (refusal) return refusal;
      let parsed: unknown;
      if (operation.input) {
        const checked = ownedInput ?? parseSchemaInput(name, input)!;
        if (!checked.ok) return checked;
        parsed = checked.value;
      } else {
        parsed = operation.parseInput(input);
        if (parsed === undefined) return { ok: false, code: 'starter_input_invalid', status: 400 };
      }
      if (operation.quotes && operation.admission === 'public') {
        const quota = admitPublicQuote(context.actor.requesterKey);
        if (quota) return quota;
      }
      if (fixtureState !== undefined) {
        if (!operation.fixtures || !Object.hasOwn(operation.fixtures, fixtureState)) {
          return { ok: false, code: 'starter_store_fixture_answer_missing', path: storeMountPath, subject: name };
        }
        const answer = operation.fixtures[fixtureState]!;
        return operation.result ? answer : structuredClone(answer);
      }
      const { customerRef, operatorRef, principalRef } = context.actor;
      const actor: StoreOperationActor = { customerRef, operatorRef,
        kind: operatorRef !== null ? 'operator' : customerRef !== null ? 'customer' : 'anonymous',
        ...(principalRef === undefined ? {} : { principalRef }) };
      let catalogue: ReturnType<NonNullable<ApplicationBindings['resolveCatalogue']>> | undefined;
      const readCatalogue = () => catalogue ??= bindings.resolveCatalogue?.(context.config)
        ?? Promise.resolve({ ok: true, value: { products: [...context.config.offer.products] } });

      let quoteCalled = false;
      let finished = false;
      let quoteRefusal: Extract<ActionResult, { ok: false }> | undefined;
      const operationContext: StoreOperationContext = {
        configuration: structuredClone(context.config),
        commandKey: context.commandKey,
        async readCatalogue() {
          const result = await readCatalogue();
          return result.ok ? { ok: true, value: structuredClone(result.value.products) } : structuredClone(result);
        },
        async readAvailability(sku) {
          if (!bindings.readAvailability) return null;
          const result = await readCatalogue();
          return result.ok && result.value.products.some(product => product.sku === sku)
            ? bindings.readAvailability(context.config, sku) : null;
        },
        async quote(payload) {
          if (finished || quoteCalled) return quoteRefusal = { ok: false, code: 'starter_store_quote_limit' };
          if (!operation.quotes) return quoteRefusal = { ok: false, code: 'starter_store_quote_not_declared' };
          quoteCalled = true;
          const validated = operationTypes['offer.validate'].input.safeParse(payload, { jitless: true });
          if (!validated.success) return { ok: false, code: 'starter_input_invalid', status: 400 };
          const result = await dispatchAction(bindings, 'offer.validate', validated.data, context);
          // The host's request handler answers any thrown error with 503 starter_dependency_unavailable, as before.
          if (result === undefined) throw new Error('The offer.validate binding returned no result.');
          const envelope = inspectActionEnvelope(result);
          if (envelope.kind === 'unreadable') throw new Error('The offer.validate binding returned an unreadable result.');
          if (envelope.kind === 'refusal') return envelope.result;
          if (envelope.kind !== 'success') return hostFailure({ ok: false, code: 'starter_response_invalid' });
          const prepared = prepareActionSuccess('offer.validate', envelope.result, validated.data, Boolean(bindings.actions['offer.validate']));
          return prepared.ok && isOperationValue('offer.validate', prepared.wire.value)
            ? { ...envelope.result, value: prepared.wire.value } : hostFailure({ ok: false, code: 'starter_response_invalid' });
        },
      };
      try {
        const result = await operation.handler(parsed, actor, operationContext);
        return quoteRefusal ?? result;
      } finally {
        finished = true;
      }
    },
  };
}
