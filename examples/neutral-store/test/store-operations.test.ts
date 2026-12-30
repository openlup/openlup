import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import { test, type TestContext } from 'node:test';
import ts from 'typescript';
import { z } from 'zod';
import { dispatchAction, pendingBindings, type ApplicationBindings } from '../host/bindings.ts';
import { createFixtureHost, readFixtureProof } from '../host/fixture-mode.ts';
import { createApplication } from '../host/server.ts';
import type { SchemaStoreOperation, StoreOperation } from '../host/store-operations.ts';
import { selectConfiguration } from '../owned/store.config.ts';
import { selectDemoConfiguration } from './fixtures/demo-store.ts';
import type { ActionResult, Operation } from '../shared/api.ts';
import { fixtureQuote } from '../host/fixture-quote.ts';
import { createCheckoutReview, isOfferQuoteView } from '../shared/checkout-review.ts';
import { isOperationValue, operationTypes, type OperationInput, type OperationValue } from '../shared/operation-types.ts';

const config = selectDemoConfiguration();
const commandKey = 'store-proposal-test-1234';
const quoteInput: OperationInput<'offer.validate'> = { cart: { schemaVersion: 1, configuration: config.id, mode: 'one_time',
  cadenceDays: null, lines: [{ sku: config.offer.products[0]!.sku, quantity: config.offer.minUnits }] } };
const proposal = {
  name: 'store.proposal',
  admission: 'public',
  parseInput: input => typeof input.answer === 'string' ? { answer: input.answer } : undefined,
  async handler(input, actor, context) {
    const catalogue = await context.readCatalogue();
    assert.ok(catalogue.ok);
    const sku = catalogue.value[0]!.sku;
    return { ok: true, value: { input, actor, sku, quantity: await context.readAvailability(sku), key: context.commandKey } };
  },
} satisfies StoreOperation<{ answer: string }>;

async function host(t: TestContext, mount: unknown, bindings?: ApplicationBindings,
  mode?: Parameters<typeof createApplication>[3], activeConfig = config) {
  const server = createApplication(bindings, activeConfig, 0, mode, mount).listen(0, '127.0.0.1');
  t.after(() => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const origin = `http://127.0.0.1:${address.port}`;
  const request = (name: Operation, input: unknown = { answer: 'yes' }, headers: Record<string, string> = {}) =>
    fetch(`${origin}/api/actions/${name}`, { method: 'POST',
      headers: { origin, 'content-type': 'application/json', 'x-starter-request': '1', 'idempotency-key': commandKey, ...headers },
      body: JSON.stringify(input) });
  return {
    origin, request,
    async action(...args: Parameters<typeof request>) {
      const response = await request(...args);
      return { status: response.status, body: await response.json() };
    },
  };
}

test('store operations use HTTP admission and see verified actor references and read-only ports', async t => {
  const bindings = pendingBindings();
  bindings.authenticate = async request => request.headers.cookie === 'authorized'
    ? { customerRef: 'buyer', operatorRef: null, principalRef: 'principal', sessionToken: 'internal-token' }
    : request.headers.cookie === 'delegated'
      ? { kind: 'delegate', customerRef: 'buyer', operatorRef: 'operator' }
      : { customerRef: null, operatorRef: null };
  bindings.readAvailability = async (_config, sku) => sku === config.offer.products[0]!.sku ? 5 : null;
  const { action } = await host(t, [proposal, { ...proposal, name: 'store.customer', admission: 'customer' },
    { ...proposal, name: 'store.operator', admission: 'operator' }], bindings);
  assert.deepEqual(await action('store.proposal', { answer: 'yes', actor: 'caller supplied' }, { cookie: 'authorized' }), {
    status: 200, body: { ok: true, value: { input: { answer: 'yes' }, key: commandKey, sku: config.offer.products[0]!.sku, quantity: 5,
      actor: { kind: 'customer', customerRef: 'buyer', operatorRef: null, principalRef: 'principal' } } },
  });
  assert.partialDeepStrictEqual(await action('store.proposal', {}, { origin: 'https://other.example.test' }),
    { status: 403, body: { code: 'starter_same_origin_required' } });
  assert.partialDeepStrictEqual(await action('store.proposal', {}, { 'idempotency-key': 'short' }),
    { status: 400, body: { code: 'starter_command_identity_required' } });
  assert.deepEqual(await action('store.proposal', { answer: 42 }), { status: 400, body: { ok: false, code: 'starter_input_invalid', status: 400 } });
  for (const [name, code] of [['store.customer', 'customer_session_required'], ['store.operator', 'operator_required']] as const) {
    assert.deepEqual((await action(name)).body, { ok: false, code });
  }
  assert.equal((await action('store.customer', undefined, { cookie: 'authorized' })).status, 200);
  for (const name of ['store.proposal', 'account.read', 'operator.orders'] as const) {
    assert.deepEqual((await action(name, {}, { cookie: 'delegated' })).body, { ok: false, code: 'starter_principal_not_admitted' });
  }
  const refusal = await action('store.unmounted');
  assert.partialDeepStrictEqual(refusal,
    { status: 404, body: { ok: false, code: 'starter_operation_unknown' } });
  assert.match(refusal.body.fix, /\S/u);
  assert.match(refusal.body.docs, /\S/u);
  const status = (await action('application.status')).body;
  assert.deepEqual(status.value.bindings.find((row: { operation: string }) => row.operation === 'store.proposal'),
    { operation: 'store.proposal', declared: true, bound: true, checked: false, path: 'owned/host-mount.ts' });
});

test('a required pack operation distinguishes a matching SKU, missing data and a disconnected host', async t => {
  const operation = {
    name: 'store.packContents', admission: 'public',
    parseInput: value => typeof value.sku === 'string' ? { sku: value.sku } : undefined,
    async handler({ sku }) {
      calls++;
      if (sku !== 'JUN-60') return { ok: false, code: 'unknown_sku', status: 409 };
      if (!dataAvailable) return { ok: false, code: 'pack_unavailable', status: 503 };
      return { ok: true, value: { sku, count: 60 } };
    },
  } satisfies StoreOperation<{ sku: string }>;
  let calls = 0, dataAvailable = true;
  const connected = await host(t, [operation]);
  const disconnected = await host(t, []);
  const input = { sku: 'JUN-60' };
  const expected = { status: 200, body: { ok: true, value: { sku: 'JUN-60', count: 60 } } };
  assert.deepEqual(await connected.action(operation.name, input), expected);
  assert.partialDeepStrictEqual(await connected.action(operation.name, { sku: 'unknown' }),
    { status: 409, body: { ok: false, code: 'unknown_sku' } });
  dataAvailable = false;
  assert.partialDeepStrictEqual(await connected.action(operation.name, input),
    { status: 503, body: { ok: false, code: 'pack_unavailable' } });
  assert.equal((await disconnected.action('application.status', {})).status, 200);
  assert.partialDeepStrictEqual(await disconnected.action(operation.name, input),
    { status: 404, body: { ok: false, code: 'starter_operation_unknown' } });
  assert.equal(calls, 3);
  dataAvailable = true;
  assert.deepEqual(await connected.action(operation.name, input), expected);
  assert.equal(calls, 4);
});

test('startup refuses managed names, duplicate names and names outside the store namespace', () => {
  for (const [name, code] of [['checkout.create', 'starter_store_operation_collision'], ['store.proposal', 'starter_store_operation_collision'],
    ['proposal', 'starter_store_operation_namespace'], ['store.', 'starter_store_operation_namespace']] as const) {
    assert.throws(() => createApplication(undefined, config, 0, undefined, [proposal, { ...proposal, name }]),
      new RegExp(`${code}: owned/host-mount\\.ts`, 'u'));
  }
});

test('startup identifies the invalid store operation field and its repair', () => {
  for (const [field, value, fix] of [
    ['admission', 'member', 'Set admission to public, customer, or operator'],
    ['quotes', 'true', 'Set quotes to true or false'],
    ['parseInput', null, 'Provide a parseInput function'],
    ['handler', null, 'Provide a handler function'],
    ['fixtures', [], 'Map fixture states to operation results'],
  ] as const) {
    assert.throws(() => createApplication(undefined, config, 0, undefined, [{ ...proposal, [field]: value }]),
      new RegExp(`starter_store_mount_invalid: .*"store\\.proposal".*\\nObserved: .*\\nCause: .*\\b${field}\\b.*\\nFix: ${fix}`, 'u'));
  }
});

test('the store operation context declares only the projected fields and ports', () => {
  const file = new URL('../host/store-operations.ts', import.meta.url);
  const source = ts.createSourceFile(file.pathname, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
  const declaration = source.statements.find(node => ts.isInterfaceDeclaration(node) && node.name.text === 'StoreOperationContext');
  assert.ok(declaration && ts.isInterfaceDeclaration(declaration));
  assert.deepEqual(declaration.members.map(member => member.name?.getText(source)),
    ['configuration', 'commandKey', 'readCatalogue', 'readAvailability', 'quote']);
});

test('public store quote calls share a requester quota and the host enforces declaration and call count', async t => {
  const quoteHandler: StoreOperation['handler'] = async (_input, _actor, context) => context.quote(quoteInput);
  const quoted = { ...proposal, name: 'store.quote', quotes: true, handler: quoteHandler } as const;
  const bindings = pendingBindings();
  bindings.authenticate = async request => ({ customerRef: null, operatorRef: null,
    requesterKey: request.headers.cookie === 'other-requester' ? 'b'.repeat(64) : 'a'.repeat(64) });
  const { action } = await host(t, [quoted, { ...quoted, name: 'store.otherQuote' },
    { ...quoted, name: 'store.undeclaredQuote', quotes: false, handler: async (_input: unknown, _actor: unknown, context: Parameters<StoreOperation['handler']>[2]) => {
      await context.quote(quoteInput);
      return { ok: true, value: null };
    } },
    { ...quoted, name: 'store.doubleQuote', handler: async (_input: unknown, _actor: unknown, context: Parameters<StoreOperation['handler']>[2]) => {
      const [first] = await Promise.all([context.quote(quoteInput), context.quote(quoteInput)]);
      return first;
    } }], bindings);
  assert.equal((await action('store.undeclaredQuote')).body.code, 'starter_store_quote_not_declared');
  assert.equal((await action('store.doubleQuote')).body.code, 'starter_store_quote_limit');
  for (let count = 0; count < 9; count++) assert.equal((await action('store.quote')).status, 200);
  assert.partialDeepStrictEqual(await action('store.otherQuote'), { status: 429, body: { code: 'starter_store_quote_throttled' } });
  assert.equal((await action('store.otherQuote', undefined, { cookie: 'other-requester' })).status, 200);
});

test('internal quotes check the serialized public response before returning a value', async t => {
  const operation = { ...proposal, name: 'store.serializedQuote', quotes: true,
    handler: ((_, __, context) => context.quote(quoteInput)) satisfies StoreOperation['handler'],
  } as const;
  const bindings = pendingBindings();
  const preview = await previewQuote();
  bindings.actions['offer.validate'] = async () => ({ ...preview, value: Object.defineProperty(
    { ...preview.value }, 'toJSON', { value: () => ({ ...preview.value, totalMinor: null }) },
  ) });
  const { action } = await host(t, [operation], bindings);
  assert.deepEqual((await action(operation.name)).body, { ok: false, code: 'starter_response_invalid' });
  bindings.actions['offer.validate'] = async () => ({ value: preview.value }) as typeof preview;
  assert.deepEqual((await action(operation.name)).body, { ok: false, code: 'starter_response_invalid' });
  bindings.actions['offer.validate'] = async () => undefined as unknown as typeof preview;
  assert.deepEqual(await action(operation.name), { status: 503, body: { ok: false, code: 'starter_dependency_unavailable' } });
});

// Checkout recipe. An adopter can copy this operation into owned/host-mount.ts
// and register it in storeOperations. The starter exposes no upsell by default.
type BumpInput = OperationInput<'offer.validate'> & { bumpSku: string };
type BumpResult = { cart: BumpInput['cart']; quote: OperationValue<'offer.validate'> };
const orderBump: StoreOperation<BumpInput, BumpResult> = {
  name: 'store.orderBump', admission: 'public', quotes: true,
  parseInput({ bumpSku, ...input }) {
    const parsed = operationTypes['offer.validate'].input.safeParse(input);
    if (!parsed.success || parsed.data.cart.mode !== 'one_time' || typeof bumpSku !== 'string' || !bumpSku) return;
    return { ...parsed.data, bumpSku };
  },
  async handler({ bumpSku, ...input }, _actor, context) {
    const catalogue = await context.readCatalogue();
    if (!catalogue.ok) return catalogue;
    const product = catalogue.value.find(item => item.sku === bumpSku);
    if (!product?.permittedPurchaseModes.includes('one_time')) return { ok: false, code: 'purchase_mode_unavailable' };
    const lines = input.cart.lines.map(line => ({ ...line }));
    const found = lines.find(line => line.sku === bumpSku);
    if (found) found.quantity += 1;
    else lines.push({ sku: bumpSku, quantity: product.minQuantity ?? 1 });
    const cart = { ...input.cart, lines };
    const result = await context.quote({ ...input, cart });
    return result.ok ? { ok: true, value: { cart, quote: result.value } } : result;
  },
};

test('a store.orderBump proposal needs a fresh quote and consent before checkout', async t => {
  const bindings = pendingBindings();
  const observations: unknown[] = [];
  bindings.authenticate = async () => ({ customerRef: null, operatorRef: null, requesterKey: 'b'.repeat(64) });
  bindings.actions['offer.validate'] = async input => {
    observations.push(input);
    return fixtureQuote(config, input.cart, Date.now());
  };
  let creates = 0;
  bindings.actions['checkout.create'] = async () => { creates++; return { ok: false, code: 'unexpected_create' }; };
  const { action } = await host(t, [orderBump], bindings);
  const input = { ...quoteInput, city: 'Portland', postalCode: '97205', subdivisionCode: 'OR' };
  const extra = config.offer.products[1]!.sku;
  let revision = 0;
  const review = createCheckoutReview({
    currency: config.market.currency, bindCheckoutScope: false, requireDisclosure: false, revalidateOneTime: false,
    disclosure: { locale: config.market.defaultLocale, legalRevision: config.legal.revision,
      money: String, cancelPath: '/account#subscriptions' },
    isQuote: isOfferQuoteView, isActive: () => true,
    validate: async request => (await action('offer.validate', request)).body,
    render(view) { if (view.kind === 'ready') revision = view.revision; }, onStateChange() {}, onClear() {}, onWithdraw() {},
  });
  t.after(() => review.dispose());
  await review.refresh(input);
  review.markPresented(revision);
  review.setConsent(revision, true);
  const before = await review.prepare(input, 'one_time');
  assert.ok(before?.expectedTotal);
  const { status, body } = await action(orderBump.name, { ...input, bumpSku: extra });
  assert.equal(status, 200);
  assert.ok(body.ok);
  const { cart, quote } = body.value;
  assert.deepEqual(cart.lines, [...input.cart.lines, { sku: extra, quantity: 1 }]);
  assert.partialDeepStrictEqual(observations.at(-1), { ...input, cart });
  assert.notDeepEqual(quote.expectedTotal, before.expectedTotal);
  assert.deepEqual(await review.prepare(input, 'one_time'), before); // Declining changes nothing.

  const accepted = { ...input, cart };
  const earlier = revision;
  await review.refresh(accepted);
  assert.notEqual(revision, earlier);
  // The buyer's review adds only the language of a refusal.
  assert.deepEqual(observations.at(-1), { ...observations.at(-2) as object, locale: config.market.defaultLocale });
  review.markPresented(revision);
  review.setConsent(earlier, true);
  assert.equal(await review.prepare(accepted, 'one_time'), null);
  review.setConsent(revision, true);
  assert.deepEqual((await review.prepare(accepted, 'one_time'))?.expectedTotal, quote.expectedTotal);
  assert.equal((await action(orderBump.name, { ...input, bumpSku: 'unknown' })).body.ok, false);
  assert.equal((await action(orderBump.name, { ...input, bumpSku: extra, expectedTotal: before.expectedTotal })).status, 400);
  assert.equal(creates, 0);
});

async function previewQuote() {
  const result = await dispatchAction(pendingBindings(), 'offer.validate', quoteInput,
    { actor: { customerRef: null, operatorRef: null }, commandKey, config });
  assert.ok(result.ok && isOperationValue('offer.validate', result.value));
  return { ...result, value: result.value };
}

test('internal quote answers on legacy and schema-backed mounts', async t => {
  const preview = await previewQuote();
  const unlisted: OperationInput<'offer.validate'> = { cart: { ...quoteInput.cart,
    lines: [{ sku: 'example-unlisted', quantity: config.offer.minUnits }] } };
  type Handler = StoreOperation['handler'];
  const handlers = {
    available: input => async (_, __, context) => ({ ok: true, value: { quoteAvailable: (await context.quote(input)).ok } }),
    forward: input => (_, __, context) => context.quote(input),
    race: input => async (_, __, context) => {
      const fallback = new Promise<'fallback'>(resolve => setTimeout(resolve, 5, 'fallback'));
      const winner = await Promise.race([context.quote(input), fallback]);
      return { ok: true, value: { quoteAvailable: winner !== 'fallback' && winner.ok } };
    },
  } satisfies Record<string, (input: OperationInput<'offer.validate'>) => Handler>;
  const results = { available: z.object({ quoteAvailable: z.boolean() }), race: z.object({ quoteAvailable: z.boolean() }),
    forward: z.custom<typeof preview.value>(value => isOperationValue('offer.validate', value)) };
  const mounts = [];
  for (const kind of ['available', 'forward', 'race'] as const) {
    for (const [suffix, input] of [['', quoteInput], ['Unlisted', unlisted]] as const) {
      const operation = { name: `store.${kind}${suffix}`, admission: 'public', quotes: true, handler: handlers[kind](input) } as const;
      mounts.push({ ...operation, parseInput: proposal.parseInput },
        { ...operation, name: `${operation.name}Schema`, input: z.object({ answer: z.string() }), result: results[kind] });
    }
  }
  const bindings = pendingBindings();
  let requester = 0;
  bindings.authenticate = async () => ({ customerRef: null, operatorRef: null, requesterKey: (++requester).toString(16).padStart(64, '0') });
  const { origin } = await host(t, mounts, bindings);
  const staged = (result: () => unknown): NonNullable<ApplicationBindings['actions']['offer.validate']> => async (_, context) => {
    context.setCookie?.('quote-test=staged');
    return result() as ActionResult;
  };
  let release: (() => void) | undefined;
  let quoted = 0;
  const unreached: NonNullable<ApplicationBindings['actions']['offer.validate']> = async () => {
    quoted++;
    return { ok: false, code: 'example_quote_reached' };
  };
  const bindingInvalid = { ok: false, code: 'starter_response_invalid', status: 409 } as const;
  const hostInvalid = '{"ok":false,"code":"starter_response_invalid"}';
  const refused = { ok: false, status: 403, code: 'example_quote_refused', reason: 'test refusal' } as const;
  const throttled = '{"ok":false,"code":"example_quote_throttled"}';
  const unavailable = '{"ok":false,"code":"starter_dependency_unavailable"}';
  const unreadableCatalogue = async () => ({ get ok(): true { throw new Error('test getter'); }, value: { products: [] } });
  type Answer = readonly [status: number, body: string, cookie: string | null];
  // Each row is the answer the host gave before the internal quote path was last revised.
  const rows: ReadonlyArray<readonly [label: string, mount: string, binding: NonNullable<ApplicationBindings['actions']['offer.validate']>,
    legacy: Answer, schema?: Answer | undefined, catalogue?: typeof unreadableCatalogue, input?: unknown]> = [
    // A legacy mount released the staged cookie with this 503 before the host withheld cookies on failed requests.
    ['staged cookie and unreadable replay flag', 'store.available',
      staged(() => Object.defineProperty({ ...preview }, 'replayed', { enumerable: true, get() { throw new Error('test getter'); } })),
      [503, unavailable, null], [503, unavailable, null]],
    ['forwarded refusal with a non-enumerable status', 'store.forward',
      staged(() => Object.defineProperty({ ok: false, code: 'example_quote_throttled' }, 'status', { value: 429 })),
      [429, throttled, 'quote-test=staged'], [409, throttled, null]],
    ['unreadable catalogue on the managed quote', 'offer.validate', unreached,
      [503, unavailable, null], undefined, unreadableCatalogue, unlisted],
    ['unreadable catalogue on an owned quote', 'store.availableUnlisted', unreached,
      [503, unavailable, null], [503, unavailable, null], unreadableCatalogue],
    ['pending quote and a 5 ms fallback', 'store.race',
      () => new Promise(resolve => { release = () => resolve(preview); }),
      [200, '{"ok":true,"value":{"quoteAvailable":false}}', null], [200, '{"ok":true,"value":{"quoteAvailable":false}}', null]],
    ['valid quote success', 'store.forward', staged(() => preview),
      [200, JSON.stringify(preview), 'quote-test=staged'], [200, JSON.stringify(preview), 'quote-test=staged']],
    ['valid quote refusal', 'store.forward', staged(() => refused),
      [403, JSON.stringify(refused), 'quote-test=staged'], [403, JSON.stringify(refused), null]],
    ['binding refusal that uses the invalid-response code', 'store.forward', staged(() => bindingInvalid),
      [409, JSON.stringify(bindingInvalid), 'quote-test=staged'], [409, JSON.stringify(bindingInvalid), null]],
    // The host raised this refusal itself, so a legacy mount withholds the staged cookie, as in the first row.
    ['forwarded host refusal for a malformed quote', 'store.forward', staged(() => ({ value: preview.value })),
      [409, hostInvalid, null], [409, hostInvalid, null]],
  ];
  for (const [label, mount, binding, legacy, schema, catalogue, input = { answer: 'yes' }] of rows) {
    for (const [name, expected] of [[mount, legacy], [`${mount}Schema`, schema]] as const) {
      if (!expected) continue;
      await t.test(`${name}: ${label}`, async () => {
        delete bindings.resolveCatalogue;
        if (catalogue) bindings.resolveCatalogue = catalogue;
        bindings.actions['offer.validate'] = binding;
        quoted = 0;
        try {
          const response = await fetch(`${origin}/api/actions/${name}`, { method: 'POST', signal: AbortSignal.timeout(5_000),
            headers: { origin, 'content-type': 'application/json', 'x-starter-request': '1', 'idempotency-key': commandKey },
            body: JSON.stringify(input) });
          const body = await response.text();
          assert.deepEqual([response.status, body, response.headers.get('set-cookie')], expected);
          assert.equal(JSON.parse(body).code, JSON.parse(expected[1]).code);
          assert.equal(quoted, 0);
        } finally {
          release?.();
          release = undefined;
        }
      });
    }
  }
});

test('fixture mode selects an owned answer for the active state without invoking the handler', {
  skip: !existsSync(new URL('../owned/storefront-proof.json', import.meta.url)),
}, async t => {
  const proof = await readFixtureProof();
  const activeConfig = selectConfiguration(proof.configurations[0]);
  const fixture = await createFixtureHost(activeConfig);
  const { action, origin } = await host(t, [{ ...proposal, handler: () => assert.fail('Live handler in fixture mode'),
    fixtures: { 'account.signed_in': { ok: true, value: { proposal: 'scripted' } } } }], undefined, { dataMode: 'fixture', fixture }, activeConfig);
  assert.deepEqual((await action('store.proposal')).body, { ok: false, code: 'starter_store_fixture_answer_missing',
    path: 'owned/host-mount.ts', subject: 'store.proposal' });
  const open = await fetch(`${origin}/api/fixtures/state/account.signed_in`, { redirect: 'manual' });
  assert.equal(open.status, 303);
  const cookie = open.headers.get('set-cookie')!.split(';')[0]!;
  assert.deepEqual(await action('store.proposal', undefined, { cookie }), { status: 200, body: { ok: true, value: { proposal: 'scripted' } } });
});

const schemaInput = z.object({ answer: z.string().trim().min(1), quantity: z.string().regex(/^\d+$/u).transform(Number).default(1) });
const schemaResult = z.object({ answer: z.string().transform(value => value.toUpperCase()), quantity: z.int(),
  note: z.string().default('local') });

declare module '../shared/operation-types.ts' {
  interface StoreOperationTypes {
    'store.schemaTest': { input: z.input<typeof schemaInput>; result: z.input<typeof schemaResult> };
  }
}

test('a schema mount requires exactly one complete definition', () => {
  const { parseInput, ...legacy } = proposal;
  for (const fields of [{ input: schemaInput }, { result: schemaResult }, { parseInput, input: schemaInput, result: schemaResult },
    { parseInput, result: undefined }, { input: schemaInput, result: {} }]) {
    assert.throws(() => createApplication(undefined, config, 0, undefined, [{ ...legacy, ...fields }]),
      /starter_store_mount_invalid: .*"store\.proposal".*\nObserved: .*\nCause: .*schemas.*\nFix: Provide both/u);
  }
});

test('owned schemas parse input before live effects or fixture reads and check the same wire contract', {
  skip: !existsSync(new URL('../owned/storefront-proof.json', import.meta.url)),
}, async t => {
  const proof = await readFixtureProof();
  const activeConfig = selectConfiguration(proof.configurations[0]);
  const fixture = await createFixtureHost(activeConfig);
  const selection = t.mock.method(fixture, 'selection');
  const name = 'store.schemaTest';
  const input: OperationInput<typeof name> = { answer: '  yes  ', quantity: '2' };
  const wire: OperationValue<typeof name> = { answer: 'yes', quantity: 2 };
  let liveCalls = 0, fixtureReads = 0, replayed: boolean | undefined = false, inherited = false;
  let liveValue: unknown = { ...wire, extension: null };
  let fixtureValue: unknown = { ...wire, extension: null };
  const definition: SchemaStoreOperation<typeof schemaInput, typeof schemaResult> = {
    name, admission: 'public', quotes: true, input: schemaInput, result: schemaResult,
    handler(parsed) {
      liveCalls++;
      assert.deepEqual(parsed, wire);
      return inherited ? Object.assign(Object.create({ replayed: 'audit metadata' }) as object, { ok: true as const, value: liveValue as typeof wire })
        : { ok: true, value: liveValue as typeof wire, replayed: replayed as boolean };
    },
    fixtures: { get 'account.signed_in'() {
      fixtureReads++;
      return { ok: true as const, value: fixtureValue as typeof wire, replayed: replayed as boolean };
    } },
  };
  const live = await host(t, [definition], undefined, undefined, activeConfig);
  const scripted = await host(t, [definition], undefined, { dataMode: 'fixture', fixture }, activeConfig);
  const open = await fetch(`${scripted.origin}/api/fixtures/state/account.signed_in`, { redirect: 'manual' });
  assert.equal(open.status, 303);
  const cookie = open.headers.get('set-cookie')!.split(';')[0]!;
  const cases = [live.action, (operation: Operation, data: unknown) => scripted.action(operation, data, { cookie })];
  for (const request of cases) {
    for (let count = 0; count <= 10; count++) {
      assert.partialDeepStrictEqual(await request(name, { answer: ' ' }), { status: 400, body: { code: 'starter_input_invalid' } });
    }
  }
  assert.equal(liveCalls, 0);
  assert.equal(fixtureReads, 0);
  assert.partialDeepStrictEqual(await scripted.action(name, { answer: false }), { status: 400, body: { code: 'starter_input_invalid' } });
  assert.equal(selection.mock.callCount(), 0);
  assert.partialDeepStrictEqual(await scripted.action(name, input), { body: { code: 'starter_store_fixture_answer_missing' } });
  for (const request of cases) {
    assert.deepEqual(await request(name, { ...input, ignored: true }), { status: 200,
      body: { ok: true, replayed: false, value: { ...wire, extension: null } } });
  }
  assert.equal(liveCalls, 1);
  assert.equal(fixtureReads, 1);
  // An explicitly undefined replay flag serializes away and keeps the valid success bytes.
  replayed = undefined;
  for (const request of cases) {
    assert.deepEqual(await request(name, input), { status: 200, body: { ok: true, value: { ...wire, extension: null } } });
  }
  // A replay flag inherited from a prototype is not serialized and is not part of the envelope.
  inherited = true;
  assert.deepEqual(await live.action(name, input), { status: 200, body: { ok: true, value: { ...wire, extension: null } } });
  inherited = false;
  replayed = false;

  const logs = t.mock.method(console, 'error', () => {});
  const cyclic = { ...wire, extension: {} };
  cyclic.extension = cyclic;
  for (const bad of [{ ...wire, quantity: '2' }, undefined, cyclic, { ...wire, extension: 1n }]) {
    liveValue = bad;
    fixtureValue = bad;
    for (const request of cases) assert.partialDeepStrictEqual(await request(name, input),
      { status: 503, body: { ok: false, code: 'starter_response_invalid' } });
  }
  assert.equal(logs.mock.callCount(), 8);
});

test('local mounted providerBindings.requesterKey propagates digests and fails closed on missing or invalid values', async t => {
  const quoteOp = {
    ...proposal,
    name: 'store.localQuote',
    quotes: true,
    handler: async (_input, _actor, context) => context.quote(quoteInput),
  } satisfies StoreOperation<{ answer: string }>;

  // Non-function requesterKey is rejected immediately at host startup.
  assert.throws(() => createApplication(
    pendingBindings(),
    config,
    0,
    { dataMode: 'preview' },
    { storeOperations: [quoteOp], providerBindings: { requesterKey: 'not-a-function' as never } },
  ), /OPENLUP_E_STARTER_REQUESTER_KEY_INVALID/u);

  const keyA = 'a'.repeat(64);
  const keyB = 'b'.repeat(64);
  const stderrChunks: string[] = [];
  t.mock.method(process.stderr, 'write', (chunk: string | Uint8Array) => {
    stderrChunks.push(String(chunk));
    return true;
  });

  const { action } = await host(t, {
    storeOperations: [quoteOp],
    providerBindings: {
      requesterKey(request: import('node:http').IncomingMessage) {
        const cookie = request.headers.cookie;
        if (cookie === 'client-a') return keyA;
        if (cookie === 'client-b') return keyB;
        if (cookie === 'missing') return undefined;
        if (cookie === 'invalid') return 'NOT-A-VALID-DIGEST';
        return keyA;
      },
    },
  });

  // Valid digest isolates per-requester public quote quotas.
  for (let i = 0; i < 10; i++) {
    assert.equal((await action('store.localQuote', { answer: 'yes' }, { cookie: 'client-a' })).status, 200);
  }
  assert.partialDeepStrictEqual(
    await action('store.localQuote', { answer: 'yes' }, { cookie: 'client-a' }),
    { status: 429, body: { code: 'starter_store_quote_throttled' } },
  );
  assert.equal((await action('store.localQuote', { answer: 'yes' }, { cookie: 'client-b' })).status, 200);

  // Returning undefined fails closed without falling back to socket peer digest.
  assert.deepEqual(
    (await action('store.localQuote', { answer: 'yes' }, { cookie: 'missing' })).body,
    { ok: false, code: 'starter_requester_unavailable' },
  );

  // Returning a non-digest fails closed with 503 and logs the actionable error code.
  assert.deepEqual(
    await action('store.localQuote', { answer: 'yes' }, { cookie: 'invalid' }),
    { status: 503, body: { ok: false, code: 'starter_dependency_unavailable' } },
  );
  assert.ok(stderrChunks.some(line => line.includes('OPENLUP_E_STARTER_REQUESTER_KEY_INVALID')));

  // Defense-in-depth: a malformed actor.requesterKey from a custom authenticator also fails closed.
  const badAuthBindings = pendingBindings();
  badAuthBindings.authenticate = async () => ({ customerRef: null, operatorRef: null, requesterKey: 'A'.repeat(64) });
  const badAuthHost = await host(t, [quoteOp], badAuthBindings);
  assert.deepEqual(
    (await badAuthHost.action('store.localQuote', { answer: 'yes' })).body,
    { ok: false, code: 'starter_requester_unavailable' },
  );
});

test('providerBindings.decideReturnStock validates manual and custom owner shapes at mount time', () => {
  assert.doesNotThrow(() => createApplication(
    pendingBindings(),
    config,
    0,
    { dataMode: 'preview' },
    { storeOperations: [], providerBindings: { decideReturnStock: { mode: 'manual' } } },
  ));
  assert.doesNotThrow(() => createApplication(
    pendingBindings(),
    config,
    0,
    { dataMode: 'preview' },
    { storeOperations: [], providerBindings: { decideReturnStock: { mode: 'manual', readCondition: async () => 'intact' } } },
  ));
  assert.doesNotThrow(() => createApplication(
    pendingBindings(),
    config,
    0,
    { dataMode: 'preview' },
    { storeOperations: [], providerBindings: { decideReturnStock: { readCondition: async () => 'intact', decide: async () => ({ ok: true, replayed: false }) } } },
  ));
  for (const bad of [{}, { mode: 'manual', readCondition: 'bad' }, { mode: 'other', readCondition: async () => null }, { readCondition: async () => null }]) {
    assert.throws(() => createApplication(
      pendingBindings(),
      config,
      0,
      { dataMode: 'preview' },
      { storeOperations: [], providerBindings: { decideReturnStock: bad as never } },
    ), /starter_store_mount_invalid: .*"providerBindings\.decideReturnStock"/u);
  }
});
