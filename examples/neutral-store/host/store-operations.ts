import { existsSync } from 'node:fs';
import { z } from 'zod';
import { isStoreOperation, operations, type ActionInput, type ActionResult, type StoreOperationName } from '../shared/api.ts';
import type { StarterCatalogueItem } from '../shared/catalogue-products.ts';
import type { StoreConfig } from '../shared/config.ts';
import { isRecord } from '../shared/offer.ts';
import { isOperationValue, operationTypes, type OperationInput, type OperationValue } from '../shared/operation-types.ts';
import { starterDiagnostic } from '../shared/refusals.ts';
import { actionAdmission, dispatchAction, inspectActionEnvelope, invalidActionResponse, malformedEnvelopeResponse, prepareActionSuccess, prepareWireRefusal,
  type ActionAdmissionClasses, type ActionContext, type ApplicationBindings } from './bindings.ts';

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

export async function loadStoreOperations(): Promise<unknown> {
  // The URL import lets stores typecheck without the optional owned mount.
  const ownedMount = new URL('../owned/host-mount.ts', import.meta.url);
  if (!existsSync(ownedMount)) return [];
  try {
    const mounted: { storeOperations?: unknown } = await import(ownedMount.href);
    return mounted.storeOperations;
  } catch (cause) {
    throw invalidMount('The owned mount failed to load.', 'Correct the reported module error in owned/host-mount.ts or its imports.', undefined, cause);
  }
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
  function admitPublicQuote(key: string | undefined) {
    if (!key) return { ok: false, code: 'starter_requester_unavailable' } as const;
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

      let quoteSettled: Promise<void> | undefined;
      let finished = false;
      let quoteRefusal: Extract<ActionResult, { ok: false }> | undefined;
      let catalogueRefusal: Extract<ActionResult, { ok: false }> | undefined;
      let invalidQuote: Extract<ActionResult, { ok: false }> | undefined;
      function rejectInvalidQuote(refusal: NonNullable<typeof invalidQuote>): never {
        invalidQuote = refusal;
        throw new Error('The internal quote response is invalid.');
      }
      async function quote(payload: QuoteInput): Promise<QuoteResult> {
        const validated = operationTypes['offer.validate'].input.safeParse(payload, { jitless: true });
        if (!validated.success) return { ok: false, code: 'starter_input_invalid', status: 400 };
        // The enclosing owned action sends the response after checking the quote.
        const { accept: _accept, ...quoteContext } = context;
        const result = await dispatchAction(bindings, 'offer.validate', validated.data, quoteContext);
        const envelope = inspectActionEnvelope(result);
        if (envelope.kind === 'refusal') {
          const prepared = prepareWireRefusal('offer.validate', envelope.result);
          if (!prepared.ok) return rejectInvalidQuote(prepared);
          return envelope.result;
        }
        if (envelope.kind !== 'success') return rejectInvalidQuote(malformedEnvelopeResponse('offer.validate'));
        const prepared = prepareActionSuccess('offer.validate', envelope.result, validated.data, Boolean(bindings.actions['offer.validate']));
        if (!prepared.ok) return rejectInvalidQuote(prepared.refusal);
        const { value } = prepared.wire;
        if (!isOperationValue('offer.validate', value)) {
          return rejectInvalidQuote(invalidActionResponse('offer.validate', 'The serialized quote fails the operation’s result contract.', 'value'));
        }
        try {
          return { ...envelope.result, value };
        } catch {
          return rejectInvalidQuote(malformedEnvelopeResponse('offer.validate'));
        }
      }
      const operationContext: StoreOperationContext = {
        configuration: structuredClone(context.config),
        commandKey: context.commandKey,
        async readCatalogue() {
          const result = await readCatalogue();
          try {
            return result.ok ? { ok: true, value: structuredClone(result.value.products) } : structuredClone(result);
          } catch {
            return catalogueRefusal = malformedEnvelopeResponse(name);
          }
        },
        async readAvailability(sku) {
          if (!bindings.readAvailability) return null;
          const result = await readCatalogue();
          let known: boolean;
          try {
            known = result.ok && result.value.products.some(product => product.sku === sku);
          } catch {
            catalogueRefusal = malformedEnvelopeResponse(name);
            return null;
          }
          return known ? bindings.readAvailability(context.config, sku) : null;
        },
        quote(payload) {
          if (finished || quoteSettled) return Promise.resolve(quoteRefusal = { ok: false, code: 'starter_store_quote_limit' });
          if (!operation.quotes) return Promise.resolve(quoteRefusal = { ok: false, code: 'starter_store_quote_not_declared' });
          const pending = quote(payload);
          // Check a started quote even when the handler returns without awaiting it.
          quoteSettled = pending.then(() => {}, () => {});
          return pending;
        },
      };
      try {
        const result = await operation.handler(parsed, actor, operationContext);
        finished = true;
        await quoteSettled;
        return invalidQuote ?? catalogueRefusal ?? quoteRefusal ?? result;
      } catch (cause) {
        finished = true;
        await quoteSettled;
        if (invalidQuote) return invalidQuote;
        throw cause;
      }
    },
  };
}
