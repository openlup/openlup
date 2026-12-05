import { test } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { configurations } from '../owned/store.config.ts';
import type { StoreConfig } from '../shared/config.ts';
import { checkedRequesterKey, dispatchAction, pendingBindings, requesterKeyFor, type ActionContext } from '../host/bindings.ts';
import { createApplication } from '../host/server.ts';
import { once } from 'node:events';
import { request as httpRequest } from 'node:http';
import { createHash } from 'node:crypto';
import { composeNativeBindings } from '../host/native-composition.ts';
import type { IncomingMessage } from 'node:http';
import { operationTypes, type OperationInput, type TypedOperation } from '../shared/operation-types.ts';

const context: ActionContext = {
  commandKey: 'test-command-123456', actor: { customerRef: null, operatorRef: null }, config: Object.values(configurations)[0]!,
};

const config = context.config;
const contact = 'buyer@example.test';
const reference = '11111111-1111-4111-8111-111111111111';
const recoveryToken = `rcv_${'a'.repeat(43)}`;
const challenge = 'b'.repeat(43);
const cart = { schemaVersion: 1, configuration: config.id, mode: 'one_time', cadenceDays: null,
  lines: [{ sku: config.offer.products[0]!.sku, quantity: config.offer.minUnits }] } as const;
const createInput = { cart: { ...cart, lines: [...cart.lines] }, locale: config.market.defaultLocale,
  configuration: config.id, country: config.market.country, email: contact, termsRevision: config.legal.revision,
  termsAccepted: true, firstName: 'Example', lastName: 'Buyer', phone: '12345', line1: '1 Example Lane', city: 'Example',
  postalCode: '12345', expectedTotal: { amountMinor: 1234, currency: config.market.currency },
} satisfies OperationInput<'checkout.create'>;

test('mapped action inputs pass the database composition’s request checks', async t => {
  const statements: string[] = [];
  const settings = { inventory_renewal_protection: config.inventory.renewalProtection,
    checkout_recovery_reminders: config.checkoutRecoveryReminders };
  async function query(sql: string, values?: unknown[]) {
    statements.push(sql);
    if (sql.includes('rolsuper, rolbypassrls')) return { rows: [{ login: 'starter_runtime', role: 'starter_runtime', rolsuper: false, rolbypassrls: false }] };
    if (sql.includes('AS checkout_ledger')) return { rows: [{ present: true, executable: true }] };
    if (sql.includes('FROM public.commerce_settings')) return { rows: [{ value_text: JSON.stringify(settings[values?.[0] as keyof typeof settings]) }] };
    if (sql.includes('invoicing_capture_duty_with_buyer')) return { rows: [{ ready: true }] };
    if (sql.includes('pg_has_role')) return { rows: [{ allowed: true }] };
    if (sql.includes('customer_identity_challenge_issue')) return { rows: [{ result: { deliverable: false } }] };
    return { rows: [] };
  }
  t.mock.method(pg.Pool.prototype, 'query', query);
  t.mock.method(pg.Pool.prototype, 'connect', async () => ({ query, release() {} }));
  const bindings = await composeNativeBindings('postgresql://unused.invalid/none', { secureCookies: false, originFor: () => null }, config);
  try {
    const cases = {
      'offer.validate': { input: { cart: createInput.cart }, query: 'FROM public.catalog_skus' },
      'checkout.create': { input: createInput, query: 'FROM public.catalog_skus' },
      'checkout.read': { input: { orderRef: reference, token: recoveryToken }, query: 'customer_checkout_recovery_token_inspect' },
      'checkout.payment': { input: { action: 'inspect', orderRef: reference, token: recoveryToken }, query: 'customer_checkout_recovery_token_inspect' },
      'checkout.recovery': { input: { action: 'inspect', token: recoveryToken }, query: 'customer_checkout_recovery_token_inspect' },
      'auth.request': { input: { email: contact }, query: 'customer_identity_challenge_issue' },
      'auth.verify': { input: { token: challenge }, query: 'customer_identity_challenge_redeem' },
      'auth.callback': { input: { token: challenge, state: 'example' }, query: 'customer_identity_challenge_redeem' },
      'auth.signOut': { input: {}, query: null },
      'account.read': { input: { saveOfferFor: reference }, query: 'SELECT s.id FROM public.subscriptions' },
    } satisfies { [K in TypedOperation]: { input: OperationInput<K>; query: string | null } };
    for (const operation of Object.keys(cases) as TypedOperation[]) {
      await t.test(operation, async () => {
        statements.length = 0;
        const { input, query: expectedQuery } = cases[operation];
        const parsed = operationTypes[operation].input.parse(input);
        const actor = operation === 'account.read' ? { ...context.actor, principalRef: reference, customerRef: reference } : context.actor;
        const cookies: string[] = [];
        const result = await dispatchAction(bindings, operation, parsed, { ...context, actor, setCookie: cookie => { cookies.push(cookie); } });
        if (expectedQuery) {
          assert.ok(statements.some(sql => sql.includes(expectedQuery)), JSON.stringify(result));
        } else {
          assert.deepEqual(result, { ok: true, value: { signedOut: true } });
          assert.match(cookies[0] ?? '', /Max-Age=0/u);
        }
      });
    }
  } finally { await bindings.close?.(); }
});

test('mapped action schemas refuse malformed request fields', () => {
  const cases: Partial<Record<TypedOperation, unknown[]>> = {
    'offer.validate': [{ cart: { ...cart, mode: 'subscription', cadenceDays: null } },
      { cart: { ...cart, mode: 'subscription', cadenceDays: 28 } }, { cart: { ...cart, lines: [...cart.lines, ...cart.lines] } }],
    'checkout.create': [{ ...createInput, locale: undefined }, { ...createInput, locale: 'xx' },
      { ...createInput, termsAccepted: false }, { ...createInput, firstName: ' ' }, { ...createInput, country: 'US' },
      { ...createInput, expectedTotal: { amountMinor: 1234, currency: 'usd' } }],
    'checkout.read': [{ orderRef: 'not-an-order' }, { token: 'not-a-token' }],
    'checkout.payment': [{ action: 'simulate', orderRef: reference, attemptRef: reference, outcome: 'paid' },
      { action: 'inspect', orderRef: 'a'.repeat(64) }],
    'checkout.recovery': [{ action: 'pay', token: 'not-a-token' }, { action: 'simulate', token: recoveryToken, orderRef: reference, outcome: 'refused' }],
    'auth.request': [{ email: 'not-an-email' }], 'auth.verify': [{ token: 'short' }], 'auth.callback': [{ token: 'short' }],
    'account.read': [{ saveOfferFor: 'not-a-subscription-reference' }],
  };
  for (const operation of Object.keys(cases) as TypedOperation[]) {
    for (const input of cases[operation] ?? []) assert.equal(operationTypes[operation].input.safeParse(input).success, false, operation);
  }
});

test('operator and account actions refuse before touching an injected store', async () => {
  let called = 0;
  const bindings = pendingBindings();
  bindings.actions['operator.orders'] = async () => { called++; return { ok: true, value: [] }; };
  bindings.actions['account.orders'] = async () => { called++; return { ok: true, value: [] }; };
  assert.deepEqual(await dispatchAction(bindings, 'operator.orders', {}, context), { ok: false, code: 'operator_required' });
  assert.deepEqual(await dispatchAction(bindings, 'account.orders', {}, context), { ok: false, code: 'customer_session_required' });
  assert.equal(called, 0);
});

test('missing native checkout binding cannot produce a fake order', async () => {
  const config = context.config;
  const input = { cart: { schemaVersion: 1, configuration: config.id, mode: 'one_time', cadenceDays: null,
    lines: [{ sku: config.offer.products[0]!.sku, quantity: config.offer.minUnits }] },
  termsAccepted: true, termsRevision: config.legal.revision };
  assert.deepEqual(await dispatchAction(pendingBindings(), 'checkout.create', input, context),
    { ok: false, code: 'host_binding_required' });
});

test('malformed cart identity refuses before delegating to a checkout binding', async () => {
  let called = 0;
  const bindings = pendingBindings();
  bindings.actions['checkout.create'] = async () => { called++; return { ok: true, value: null }; };
  const result = await dispatchAction(bindings, 'checkout.create', { cart: { schemaVersion: 1,
    configuration: context.config.id, mode: 'one_time', lines: [{ sku: 'UNKNOWN', quantity: 0 }] },
  termsAccepted: true, termsRevision: context.config.legal.revision }, context);
  assert.equal(result.ok, false);
  assert.equal(called, 0);
});

test('declared customer identifiers in browser payload do not establish a session', async () => {
  const result = await dispatchAction(pendingBindings(), 'account.read',
    { customerRef: 'somebody-else', operatorRef: 'administrator' }, context);
  assert.deepEqual(result, { ok: false, code: 'customer_session_required' });
});

for (const original of Object.values(configurations)) {
  test(`${original.id}: checkout delegates current membership to the receipt-aware binding`, async () => {
    const config: StoreConfig = structuredClone(original);
    config.offer.minUnits = 3;
    let called = 0;
    const bindings = pendingBindings();
    bindings.actions['checkout.create'] = async () => { called++; return { ok: false, code: 'fixture_receipt_binding' }; };
    const result = await dispatchAction(bindings, 'checkout.create', {
      cart: { schemaVersion: 1, configuration: config.id, mode: 'one_time', cadenceDays: null,
        lines: [{ sku: config.offer.products[0]!.sku, quantity: 1 }] },
      termsAccepted: true, termsRevision: config.legal.revision,
    }, { ...context, config });
    assert.deepEqual(result, { ok: false, code: 'fixture_receipt_binding' });
    assert.equal(called, 1);
  });
}

test('only a structured published quote or checkout request resolves a fresh private catalogue', async () => {
  const config = context.config;
  const seedProducts = config.offer.products;
  const getBindings = () => {
    const bindings = pendingBindings();
    for (const operation of ['offer.validate', 'checkout.create'] as const) {
      bindings.actions[operation] = async (_input, bound) => ({
        ok: true, value: bound.quoteProducts?.map(({ sku }) => sku) ?? 'seed-only',
      });
    }
    return bindings;
  };
  const baseline = getBindings(), bindings = getBindings();
  let walks = 0;
  bindings.resolveCatalogue = async () => {
    walks++;
    return { ok: true, value: { products: [...seedProducts, { ...seedProducts[0]!, sku: 'ARTICLE-SIBLING' }] } };
  };
  const cart = { schemaVersion: 1, configuration: config.id, mode: 'one_time',
    lines: [{ sku: seedProducts[0]!.sku, quantity: config.offer.minUnits }] };
  for (const operation of ['offer.validate', 'checkout.create'] as const) {
    for (const input of [{ cart }, { cart: { ...cart, lines: [{ sku: 'ARTICLE-SIBLING', quantity: 0 }] } }, { cart: null }]) {
      assert.equal(JSON.stringify(await dispatchAction(bindings, operation, input, context)),
        JSON.stringify(await dispatchAction(baseline, operation, input, context)));
    }
  }
  assert.equal(walks, 0);
  for (const operation of ['offer.validate', 'checkout.create'] as const) {
    const result = await dispatchAction(bindings, operation, {
      cart: { ...cart, lines: [{ sku: 'ARTICLE-SIBLING', quantity: config.offer.minUnits }] },
    }, context);
    assert.deepEqual(result, { ok: true, value: [...seedProducts.map(item => item.sku), 'ARTICLE-SIBLING'] });
  }
  assert.equal(walks, 2);
  assert.equal(context.quoteProducts, undefined);
  assert.deepEqual(await dispatchAction(bindings, 'storefront.catalogue', {}, context), { ok: false, code: 'host_binding_required' });
});

test('the requester key is the socket peer digest unless replaced', () => {
  const peer = (remoteAddress: string | undefined) => ({ socket: { remoteAddress } }) as IncomingMessage;
  const digest = (value: string) => createHash('sha256').update(value).digest('hex');
  assert.equal(requesterKeyFor(peer('127.0.0.1')), digest('127.0.0.1'));
  assert.equal(requesterKeyFor(peer('::FFFF:127.0.0.1')), digest('::ffff:127.0.0.1'));
  assert.equal(requesterKeyFor(peer('2001:DB8::1')), digest('2001:db8::1'));
  assert.equal(requesterKeyFor(peer(undefined)), undefined);
  // The replacement reaching the limiter is proved against PostgreSQL, where the native host is composed.
});

test('a requester key replacement that is not a function refuses at composition with a fix', async () => {
  await assert.rejects(composeNativeBindings('postgresql://unused.invalid/none', {} as never, context.config, undefined, undefined,
    { requesterKey: 'peer' as never }), /OPENLUP_E_STARTER_REQUESTER_KEY_INVALID[\s\S]*Fix: /);
});

test('a requester key replacement that returns a non-digest answers 503 and logs its code', async t => {
  const written: string[] = [];
  const write = process.stderr.write.bind(process.stderr);
  t.mock.method(process.stderr, 'write', (chunk: unknown, ...rest: unknown[]) => {
    if (String(chunk).startsWith('OPENLUP_E_')) { written.push(String(chunk)); return true; }
    return write(chunk as string, ...(rest as []));
  });
  for (const value of ['A'.repeat(64), '127.0.0.1']) {
    const requesterKey = checkedRequesterKey(() => value);
    const bindings = pendingBindings();
    bindings.authenticate = async request => {
      const key = requesterKey(request);
      return { customerRef: null, operatorRef: null, ...(key ? { requesterKey: key } : {}) };
    };
    const server = createApplication(bindings).listen(0, '127.0.0.1');
    try {
      await once(server, 'listening');
      const address = server.address();
      assert.ok(address && typeof address !== 'string');
      const response = await new Promise<{ status: number; value: unknown }>((resolve, reject) => {
        const outgoing = httpRequest({ host: '127.0.0.1', port: address.port, path: '/api/actions/checkout.read', method: 'POST',
          headers: { Host: '127.0.0.1:4319', Origin: 'http://127.0.0.1:4319', 'X-Starter-Request': '1', 'Content-Type': 'application/json',
            'Idempotency-Key': 'requester-key-check-0001' } }, incoming => {
          let body = '';
          incoming.on('data', chunk => { body += String(chunk); });
          incoming.on('end', () => resolve({ status: incoming.statusCode!, value: JSON.parse(body) }));
        });
        outgoing.on('error', reject);
        outgoing.end('{}');
      });
      assert.deepEqual(response, { status: 503, value: { ok: false, code: 'starter_dependency_unavailable' } });
    } finally { server.close(); }
  }
  assert.equal(written.length, 2);
  assert.ok(written.every(line => line.startsWith('OPENLUP_E_STARTER_REQUESTER_KEY_INVALID\n')));
  // A digest or no key passes through unchanged.
  const digest = 'a'.repeat(64);
  assert.equal(checkedRequesterKey(() => digest)({} as IncomingMessage), digest);
  assert.equal(checkedRequesterKey(() => undefined)({} as IncomingMessage), undefined);
});
