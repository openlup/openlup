import { existsSync } from 'node:fs';
import { isStoreOperation, operations, type ActionInput, type ActionResult, type StoreOperationName } from '../shared/api.ts';
import type { StarterCatalogueItem } from '../shared/catalogue-products.ts';
import type { StoreConfig } from '../shared/config.ts';
import { isRecord } from '../shared/offer.ts';
import { isOperationValue, operationTypes, type OperationInput, type OperationValue } from '../shared/operation-types.ts';
import { starterDiagnostic } from '../shared/refusals.ts';
import { actionAdmission, dispatchAction, type ActionAdmissionClasses, type ActionContext, type ApplicationBindings } from './bindings.ts';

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
  starter_store_mount_invalid: {
    cause: 'The owned mount could not be loaded or its operation definitions are invalid.',
    fix: 'Export a valid storeOperations list from owned/host-mount.ts.',
  },
};

function mountRefusal(code: keyof typeof mountGuidance, subject?: string, cause?: unknown) {
  const { cause: explanation, fix } = mountGuidance[code];
  const observed = `${storeMountPath}${subject === undefined ? '' : ` (${JSON.stringify(subject)})`}`;
  const error = new Error(`${code}: ${observed}\nObserved: ${observed}\nCause: ${explanation}\nFix: ${fix}\nRecheck: Run \`npm start\`.`, { cause });
  return starterDiagnostic(code, error, { path: storeMountPath, fix });
}

export async function loadStoreOperations(): Promise<unknown> {
  // The URL import lets stores typecheck without the optional owned mount.
  const ownedMount = new URL('../owned/host-mount.ts', import.meta.url);
  if (!existsSync(ownedMount)) return [];
  try {
    const mounted: { storeOperations?: unknown } = await import(ownedMount.href);
    return mounted.storeOperations;
  } catch (cause) {
    throw mountRefusal('starter_store_mount_invalid', undefined, cause);
  }
}

export function composeStoreOperations(source: unknown, managed: ApplicationBindings['actions']) {
  if (!Array.isArray(source)) throw mountRefusal('starter_store_mount_invalid');
  const entries = new Map<StoreOperationName, StoreOperation>();
  const reserved = new Set<string>(operations);
  for (const definition of source as unknown[]) {
    if (!isRecord(definition) || typeof definition.name !== 'string') throw mountRefusal('starter_store_mount_invalid');
    const { name, admission, quotes, parseInput, handler, fixtures } = definition;
    if (reserved.has(name) || Object.hasOwn(managed, name)) throw mountRefusal('starter_store_operation_collision', name);
    if (!isStoreOperation(name)) throw mountRefusal('starter_store_operation_namespace', name);
    if (!(admission === 'public' || admission === 'customer' || admission === 'operator')
      || (quotes !== undefined && typeof quotes !== 'boolean') || typeof parseInput !== 'function'
      || typeof handler !== 'function' || (fixtures !== undefined && !isRecord(fixtures))) {
      throw mountRefusal('starter_store_mount_invalid', name);
    }
    reserved.add(name);
    entries.set(name, { name, admission, ...(quotes === undefined ? {} : { quotes }),
      parseInput: parseInput as StoreOperation['parseInput'], handler: handler as StoreOperation['handler'],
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

  return {
    names: [...entries.keys()],
    has: (name: StoreOperationName) => entries.has(name),
    async dispatch(name: StoreOperationName, input: ActionInput, context: ActionContext, bindings: ApplicationBindings,
      fixtureState?: string): Promise<ActionResult> {
      const operation = entries.get(name);
      if (!operation) return { ok: false, code: 'starter_operation_unknown', status: 400 };
      const refusal = actionAdmission(operation.admission, context.actor);
      if (refusal) return refusal;
      const parsed = operation.parseInput(input);
      if (parsed === undefined) return { ok: false, code: 'starter_input_invalid', status: 400 };
      if (operation.quotes && operation.admission === 'public') {
        const quota = admitPublicQuote(context.actor.requesterKey);
        if (quota) return quota;
      }
      if (fixtureState !== undefined) {
        return operation.fixtures && Object.hasOwn(operation.fixtures, fixtureState)
          ? structuredClone(operation.fixtures[fixtureState]!)
          : { ok: false, code: 'starter_store_fixture_answer_missing', path: storeMountPath, subject: name };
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
          if (!result.ok) return result;
          return isOperationValue('offer.validate', result.value)
            ? { ...result, value: result.value } : { ok: false, code: 'starter_response_invalid' };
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
