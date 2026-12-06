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
import type { ActionResult, Operation } from '../shared/api.ts';
import { isOperationValue, type OperationInput, type OperationValue } from '../shared/operation-types.ts';

const config = selectConfiguration();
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

async function previewQuote() {
  const bindings = pendingBindings();
  const result = await dispatchAction(bindings, 'offer.validate', quoteInput,
    { actor: { customerRef: null, operatorRef: null }, commandKey, config });
  assert.ok(result.ok && isOperationValue('offer.validate', result.value));
  return { ...result, value: result.value };
}

test('malformed internal quote envelopes fail the whole owned request', async t => {
  const preview = await previewQuote();
  const cases = [
    ['unreadable replay flag', Object.defineProperty({ ...preview }, 'replayed', { get() { throw new Error('test getter'); } })],
    ['unreadable success value', Object.defineProperty({ ...preview }, 'value', { get() { throw new Error('test getter'); } })],
    ['missing discriminator', { value: preview.value }],
    ['missing result', undefined],
    ['invalid serialized success', { ...preview, value: { ...preview.value, toJSON: () => ({ ...preview.value, totalMinor: null }) } }],
    ['invalid serialized refusal', { ok: false, code: 'example_quote_refused', toJSON: () => ({ ok: false }) }],
  ] as const;
  for (const mode of ['legacy', 'schema'] as const) {
    const bindings = pendingBindings();
    let returnedQuote = false;
    const handler: StoreOperation['handler'] = async (_, __, context) => {
      try {
        await context.quote(quoteInput);
        returnedQuote = true;
      } catch {
        // An owned handler may recover from an unavailable dependency.
      }
      return { ok: true, value: { fallback: true } };
    };
    const operation = { name: 'store.quoteFallback', admission: 'public', quotes: true, handler } as const;
    const schema = { input: z.object({ answer: z.string() }), result: z.object({ fallback: z.boolean() }) };
    const mount = mode === 'legacy' ? { ...operation, parseInput: proposal.parseInput } : { ...operation, ...schema };
    const { request } = await host(t, [mount, { ...mount, name: 'store.unawaitedQuote',
      handler: ((_, __, context) => {
        void context.quote(quoteInput);
        return { ok: true, value: { fallback: true } };
      }) satisfies StoreOperation['handler'],
    }], bindings);
    for (const [label, result] of cases) {
      await t.test(`${mode}: ${label}`, async () => {
        returnedQuote = false;
        bindings.actions['offer.validate'] = async (_, context) => {
          context.setCookie?.('quote-test=staged');
          return result as ActionResult;
        };
        const response = await request(operation.name);
        const refusal = await response.json();
        assert.equal(response.status, 503, JSON.stringify(refusal));
        assert.equal(response.headers.get('set-cookie'), null);
        assert.equal(returnedQuote, false);
        assert.equal(refusal.code, 'starter_response_invalid');
        assert.match(refusal.fix, /Return .*success schema/u);
      });
    }
    await t.test(`${mode}: the binding cannot send a response before the quote is checked`, async () => {
      bindings.actions['offer.validate'] = async (_, context) => {
        context.setCookie?.('quote-test=staged');
        await context.accept?.();
        return { ok: true, value: null };
      };
      const response = await request('store.unawaitedQuote');
      assert.equal(response.status, 503);
      assert.equal(response.headers.get('set-cookie'), null);
      assert.equal((await response.json()).code, 'starter_response_invalid');
    });
    bindings.actions['offer.validate'] = async () => { throw new Error('test dependency error'); };
    const response = await request(operation.name);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true, value: { fallback: true } });
  }
});

test('valid internal quotes keep the released mount status and response bytes', async t => {
  const preview = await previewQuote();
  const limited = Object.defineProperty({ ok: false, code: 'example_quote_throttled' }, 'status', { value: 429 });
  const refused = { ok: false, status: 403, code: 'example_quote_refused', reason: 'test refusal' } as const;
  const replay = Object.defineProperty({ ok: true, replayed: false, value: preview.value }, 'toJSON', {
    value: () => ({ value: preview.value, ok: true, replayed: true }),
  });
  const cases = [
    [limited, 429, '{"ok":false,"code":"example_quote_throttled"}'],
    [refused, 403, JSON.stringify(refused)],
    [preview, 200, JSON.stringify(preview)],
    [replay, 200, JSON.stringify({ ...replay, value: preview.value })],
  ] as const;
  const bindings = pendingBindings();
  let observed: ActionResult | undefined;
  const operation = { name: 'store.quote', admission: 'public', quotes: true,
    handler: (async (_, __, context) => observed = await context.quote(quoteInput)) satisfies StoreOperation['handler'] } as const;
  const { request } = await host(t, [
    { ...operation, parseInput: proposal.parseInput },
    { ...operation, name: 'store.schemaQuote', input: z.object({ answer: z.string() }), result: z.custom<typeof preview.value>(value => isOperationValue('offer.validate', value)) },
  ], bindings);
  for (const [result, status, bytes] of cases) {
    bindings.actions['offer.validate'] = async () => result as ActionResult;
    for (const name of ['store.quote', 'store.schemaQuote'] as const) {
      const response = await request(name);
      assert.equal(response.status, status);
      assert.equal(await response.text(), bytes);
      if (!result.ok) assert.strictEqual(observed, result);
    }
  }
});

test('owned catalogue reads refuse unreadable binding results', async t => {
  const bindings = pendingBindings();
  bindings.resolveCatalogue = async () => ({ get ok(): true { throw new Error('test getter'); }, value: { products: [] } });
  bindings.readAvailability = async () => assert.fail('Unreadable catalogue reached the availability binding');
  const readCatalogue = { ...proposal, name: 'store.catalogue',
    handler: (_, __, context) => context.readCatalogue() } satisfies StoreOperation<{ answer: string }>;
  const readAvailability = { ...proposal, name: 'store.availability', async handler(_, __, context) {
    return { ok: true, value: await context.readAvailability(config.offer.products[0]!.sku) } as const;
  } } satisfies StoreOperation<{ answer: string }>;
  const { action } = await host(t, [readCatalogue, readAvailability], bindings);
  for (const { name } of [readCatalogue, readAvailability]) {
    const response = await action(name);
    assert.equal(response.status, 503);
    assert.equal(response.body.code, 'starter_response_invalid');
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
