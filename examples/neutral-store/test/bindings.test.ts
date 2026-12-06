import { test } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { commerceQuoteV2Schema } from '@openlup/platform/pricing';
import { createFixtureBindings } from '@openlup/platform/storefront/testing';
import { configurations } from '../owned/store.config.ts';
import type { StoreConfig } from '../shared/config.ts';
import { checkedRequesterKey, dispatchAction, customerOperations, pendingBindings, prepareActionSuccess, requesterKeyFor, type ActionContext } from '../host/bindings.ts';
import { fixtureActions } from '../host/fixture-actions.ts';
import { createApplication } from '../host/server.ts';
import { once } from 'node:events';
import { request as httpRequest } from 'node:http';
import { createHash } from 'node:crypto';
import { composeNativeBindings } from '../host/native-composition.ts';
import type { IncomingMessage } from 'node:http';
import { isOperation, operations, type ActionResult } from '../shared/api.ts';
import { isRecord } from '../shared/offer.ts';
import { uncertainAction } from '../shared/transport.ts';
import { managedOperations, operationTypes, type OperationInput, type TypedOperation } from '../shared/operation-types.ts';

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
  const requestConfig = { ...config, purchase: { ...config.purchase, responseFloorMs: 0 } };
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
  const bindings = await composeNativeBindings('postgresql://unused.invalid/none', { secureCookies: false, originFor: () => null }, requestConfig);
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
    } satisfies { [K in TypedOperation]?: { input: OperationInput<K>; query: string | null } };
    for (const operation of Object.keys(cases) as (keyof typeof cases)[]) {
      await t.test(operation, async () => {
        statements.length = 0;
        const { input, query: expectedQuery } = cases[operation];
        const parsed = operationTypes[operation].input.parse(input);
        const actor = operation === 'account.read' ? { ...context.actor, principalRef: reference, customerRef: reference } : context.actor;
        const cookies: string[] = [];
        const result = await dispatchAction(bindings, operation, parsed, { ...context, actor, config: requestConfig, setCookie: cookie => { cookies.push(cookie); } });
        if (expectedQuery) {
          assert.ok(statements.some(sql => sql.includes(expectedQuery)), JSON.stringify(result));
        } else {
          assert.deepEqual(result, { ok: true, value: { signedOut: true } });
          assert.match(cookies[0] ?? '', /Max-Age=0/u);
        }
      });
    }
    await t.test('simulation refuses a non-string outcome before order lookup', async () => {
      statements.length = 0;
      const result = await dispatchAction(bindings, 'payment.simulate',
        { orderRef: reference, token: recoveryToken, outcome: ['captured'] }, context);
      assert.deepEqual(result, { ok: false, code: 'starter_input_invalid' });
      assert.deepEqual(statements, []);
    });
    await t.test('operator token presence never falls through to an email challenge', async () => {
      for (const token of [null, false, 'short']) {
        statements.length = 0;
        const result = await dispatchAction(bindings, 'auth.operator', { email: contact, token },
          { ...context, setCookie: () => assert.fail('invalid token set a cookie'), accept: async () => assert.fail('invalid token acknowledged') });
        assert.ok(!result.ok);
        assert.equal(result.code, 'starter_input_invalid');
        assert.equal(result.status, 400);
        assert.deepEqual(statements, []);
      }
    });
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
      ...(operation === 'checkout.create' ? createInput : {}),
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

test('managed dispatch retains the original ordered names and admission', async () => {
  const original = [
    'checkout.tokenPay', 'checkout.inlineRetry', 'checkout.payment', 'checkout.paymentSimulate', 'checkout.paymentLink',
  'checkout.recovery', 'checkout.recoverySimulate', 'checkout.create', 'checkout.continuation', 'checkout.read', 'payment.simulate', 'payment.recover',
  'account.billing', 'account.defaults', 'account.addresses', 'account.paymentPreference', 'account.deliveryPreference', 'subscription.savedAddress',
  'account.profile', 'account.invoiceCorrection', 'checkout.recoveryStart', 'operator.paymentLink', 'operator.replacement', 'operator.cancelFulfillment',
  'account.read', 'account.orders', 'account.invoice', 'account.consent',
  'subscription.cancelDirect', 'subscription.cancelFeedback', 'subscription.acceptSaveOffer',
  'subscription.command', 'subscription.preview', 'subscription.catalog', 'subscription.address', 'return.request',
  'auth.request', 'auth.verify', 'auth.callback', 'auth.signOut', 'auth.operator',
  'operator.orders', 'operator.order', 'operator.hold', 'operator.release',
  'operator.cancelUnpaid', 'operator.externalRefund', 'operator.customerSearch',
  'operator.customer', 'operator.recovery', 'operator.shipments', 'operator.shipment',
  'operator.label', 'operator.handoff', 'operator.delivery', 'operator.invoice',
  'operator.returnApprove', 'operator.returnReject',
  'operator.bundles', 'operator.bundle', 'operator.bundleCommand', 'operator.catalogDrafts', 'operator.catalogPublication',
  'operator.reviews', 'operator.reviewModerate', 'operator.partners', 'operator.partnerTransition',
  'review.read', 'review.submit', 'unsubscribe.apply',
  'tracking.read', 'acquisition.submit', 'research.submit', 'partners.submit',
  'ingest.submit', 'application.status', 'offer.validate', 'storefront.catalogue', 'catalogue.demoTarget',
  ];
  const originalCustomers = [
    'account.billing', 'account.defaults', 'account.addresses', 'account.paymentPreference', 'account.deliveryPreference',
    'subscription.savedAddress', 'account.profile', 'account.invoiceCorrection', 'checkout.recoveryStart', 'account.read',
    'account.orders', 'account.invoice', 'account.consent', 'subscription.cancelDirect', 'subscription.cancelFeedback',
    'subscription.acceptSaveOffer', 'subscription.command', 'subscription.preview', 'subscription.catalog', 'subscription.address', 'return.request',
  ];
  assert.deepEqual(operations, original);
  assert.deepEqual([...customerOperations], originalCustomers);
  for (const name of operations) {
    const expected = name.startsWith('operator.') || name === 'ingest.submit' ? 'operator'
      : originalCustomers.includes(name) ? 'customer' : 'public';
    assert.equal(managedOperations[name].admission, expected, name);
  }
  assert.ok(isOperation('store.custom'));
  assert.ok(!isOperation('store..custom'));
  for (const key of ['constructor', 'toString', '__proto__']) assert.ok(!isOperation(key));
});

function actionOn(port: number, operation: string, input: unknown, key = context.commandKey) {
  return new Promise<{ status: number; bytes: string; cookie: string[] | undefined }>((resolve, reject) => {
    const outgoing = httpRequest({ host: '127.0.0.1', port, path: `/api/actions/${operation}`, method: 'POST',
      headers: { Host: '127.0.0.1:4319', Origin: 'http://127.0.0.1:4319', 'X-Starter-Request': '1',
        'Content-Type': 'application/json', 'Idempotency-Key': key } }, incoming => {
      incoming.setEncoding('utf8');
      let bytes = '';
      incoming.on('data', chunk => { bytes += chunk; });
      incoming.on('end', () => resolve({ status: incoming.statusCode!, bytes, cookie: incoming.headers['set-cookie'] }));
    });
    outgoing.on('error', reject);
    outgoing.end(JSON.stringify(input));
  });
}

test('managed entry refuses malformed create and retry before fixture effects', async t => {
  const owned = structuredClone(config);
  const scenario = 'client_action_pending_reload_return';
  const clock = Date.UTC(2035, 0, 1);
  const script = createFixtureBindings({ scenario, clock: { now: () => clock }, identifierSeed: scenario });
  const { bindings } = fixtureActions(script, reference, owned, clock, false, `scenario:${scenario}`);
  const call = { ...context, config: owned };
  const server = createApplication(bindings, owned).listen(0, '127.0.0.1');
  t.after(() => { server.close(); });
  await once(server, 'listening');
  const port = (server.address() as { port: number }).port;
  const quote = await dispatchAction(bindings, 'offer.validate', { cart }, call);
  assert.ok(quote.ok && isRecord(quote.value));
  const before = await script.observer.ledger(contact);
  let retries = 0, incompleteCreates = 0;
  bindings.actions['checkout.inlineRetry'] = async () => {
    retries++;
    return { ok: true, value: { orderRef: reference, attemptRef: reference, state: 'refused', clientAction: { kind: 'none' } } };
  };
  for (const [operation, input] of [
    ['checkout.create', { ...createInput, expectedTotal: quote.value.expectedTotal, firstName: 42 }],
    ['checkout.inlineRetry', { orderRef: reference }],
    ['checkout.create', { cart }],
  ] as const) {
    if (operation === 'checkout.create' && !('firstName' in input)) {
      bindings.actions[operation] = async () => {
        incompleteCreates++;
        return { ok: false, code: 'checkout_create_binding_reached' };
      };
    }
    for (const transport of ['dispatch', 'HTTP'] as const) {
      await t.test(`${transport} ${operation} with ${Object.keys(input).join(', ')}`, async () => {
        if (transport === 'dispatch') {
          const refusal = await dispatchAction(bindings, operation, input, call);
          assert.ok(!refusal.ok, JSON.stringify(refusal));
          assert.equal(refusal.status, 400);
          assert.equal(refusal.code, 'starter_input_invalid');
        } else {
          const refusal = await actionOn(port, operation, input, 'another-test-command');
          assert.equal(refusal.status, 400, refusal.bytes);
          assert.equal(JSON.parse(refusal.bytes).code, 'starter_input_invalid');
        }
        assert.deepEqual(await script.observer.ledger(contact), before);
        assert.equal(retries, 0);
        assert.equal(incompleteCreates, 0);
      });
    }
  }
});

test('managed success refuses malformed native tax and incomplete or inconsistent quotes', async t => {
  const owned = structuredClone(config);
  owned.purchase.taxBasis = 'tax_exclusive';
  const clock = Date.UTC(2035, 0, 1);
  const script = createFixtureBindings({ scenario: 'client_action_pending_reload_return', identifierSeed: 'quote-contract', clock: { now: () => clock } });
  const { bindings } = fixtureActions(script, reference, owned, clock, false, 'scenario:client_action_pending_reload_return');
  const input = { cart, checkoutScope: true };
  const quote = await dispatchAction(bindings, 'offer.validate', input, { ...context, config: owned });
  assert.ok(quote.ok && isRecord(quote.value) && isRecord(quote.value.quote) && isRecord(quote.value.expectedTotal));
  assert.equal(commerceQuoteV2Schema.safeParse(quote.value.quote).success, true);
  const { checkoutScope, ...unscoped } = quote.value;
  assert.equal(typeof checkoutScope, 'string');
  const total = { amountMinor: 1200, currency: 'XTS' };
  const order = { orderRef: reference, status: 'pending_payment', total };
  const cases = [
    ['checkout.create', createInput, order, { ...order, tax: { ...total, amountMinor: -1 } }, 'negative tax'],
    ['checkout.create', createInput, order, { ...order, tax: { ...total, currency: 'USD' } }, 'tax currency'],
    ['offer.validate', input, quote.value, unscoped, 'missing scope'],
    ['offer.validate', input, quote.value, { ...quote.value, expectedTotal: { ...quote.value.expectedTotal,
      amountMinor: Number(quote.value.expectedTotal.amountMinor) + 1 } }, 'expected total'],
    ['offer.validate', input, quote.value, { ...quote.value, quote: { ...quote.value.quote,
      payableMinor: Number(quote.value.quote.payableMinor) + 1 } }, 'quote payable'],
    ['offer.validate', input, quote.value, { ...quote.value, quote: { ...quote.value.quote,
      quoteDigest: 'a'.repeat(64) } }, 'quote integrity'],
  ] as const;
  const server = createApplication(bindings, owned).listen(0, '127.0.0.1');
  t.after(() => { server.close(); });
  await once(server, 'listening');
  const port = (server.address() as { port: number }).port;
  t.mock.method(console, 'error', () => {});
  for (const [operation, body, valid, malformed, label] of cases) {
    const success = { ok: true, value: valid } as const;
    bindings.actions[operation] = async () => success;
    assert.deepEqual(await actionOn(port, operation, body), { status: 200, bytes: JSON.stringify(success), cookie: undefined });
    const corrupt = { ...success, value: malformed };
    await t.test(`in memory: ${label}`, () => {
      const prepared = prepareActionSuccess(operation, corrupt, body);
      assert.ok(!prepared.ok);
      assert.equal(prepared.status, 503);
      assert.equal(prepared.code, 'starter_response_invalid');
    });
    await t.test(`HTTP: ${label}`, async () => {
      bindings.actions[operation] = async () => corrupt;
      const response = await actionOn(port, operation, body);
      assert.equal(response.status, 503, response.bytes);
      assert.equal(JSON.parse(response.bytes).code, 'starter_response_invalid');
    });
  }
});

test('HTTP success validates serialized values before releasing a cookie', async t => {
  const bindings = pendingBindings();
  const valid = { ok: true, value: { expiresAt: '2035-01-01T00:00:00.000Z', extension: null }, replayed: false } as const;
  const cyclic: { value?: unknown } = {};
  cyclic.value = cyclic;
  const cookie = 'test-session=value; Path=/; HttpOnly';
  const diagnostics: string[] = [];
  t.mock.method(console, 'error', (message: string) => { diagnostics.push(message); });
  let result: unknown = valid;
  const keys: string[] = [];
  bindings.actions['auth.verify'] = async (input, call) => {
    assert.equal(input.token, challenge);
    keys.push(call.commandKey);
    call.setCookie?.(cookie);
    return result as ActionResult;
  };
  const server = createApplication(bindings).listen(0, '127.0.0.1');
  t.after(() => { server.close(); });
  await once(server, 'listening');
  const port = (server.address() as { port: number }).port;
  const invoke = () => actionOn(port, 'auth.verify', { token: challenge });
  assert.deepEqual(await invoke(), { status: 200, bytes: JSON.stringify(valid), cookie: [cookie] });
  const bad = [
    { ...valid, value: undefined }, { ...valid, replayed: null }, { ...valid, value: cyclic },
    { ...valid, value: 1n }, { ...valid, value: { toJSON: () => ({ expiresAt: challenge }) } },
  ];
  for (result of bad) {
    const response = await invoke();
    assert.equal(response.status, 503);
    assert.equal(response.cookie, undefined);
    const refusal = JSON.parse(response.bytes);
    assert.equal(refusal.code, 'starter_response_invalid');
    assert.equal(uncertainAction(refusal), true);
  }
  assert.deepEqual(keys, Array.from({ length: 1 + bad.length }, () => context.commandKey));
  assert.equal(diagnostics.length, bad.length);
  for (const diagnostic of diagnostics) {
    assert.match(diagnostic, /auth\.verify[\s\S]*Cause: [\s\S]*Fix: [\s\S]*Recheck:/u);
    assert.ok(!diagnostic.includes(challenge) && !diagnostic.includes(cookie));
  }
});

test('HTTP status and early acceptance use the same success path and preserve refusal order', async t => {
  const bindings = pendingBindings();
  let authenticated = 0, accepted = 0, reached = 0;
  bindings.authenticate = async () => { authenticated++; return context.actor; };
  bindings.actions['auth.operator'] = async (_input, call) => {
    accepted++;
    await call.accept?.();
    return { ok: true, value: undefined };
  };
  bindings.actions['checkout.recoveryStart'] = async () => { reached++; return { ok: true, value: null }; };
  bindings.actions['checkout.create'] = async () => { reached++; return { ok: true, value: null }; };
  bindings.actions['ingest.submit'] = async () => { reached++; return { ok: true, value: null }; };
  const server = createApplication(bindings).listen(0, '127.0.0.1');
  t.after(() => { server.close(); });
  await once(server, 'listening');
  const port = (server.address() as { port: number }).port;
  const status = await actionOn(port, 'application.status', {});
  assert.equal(status.status, 200);
  assert.deepEqual(JSON.parse(status.bytes).value.bindings.slice(0, operations.length).map((binding: { operation: string }) => binding.operation), operations);
  assert.equal(authenticated, 0);
  assert.equal((await actionOn(port, '__proto__', null)).status, 404);
  assert.equal(JSON.parse((await actionOn(port, 'checkout.recoveryStart', { orderRef: false })).bytes).code, 'customer_session_required');
  assert.equal(JSON.parse((await actionOn(port, 'ingest.submit', { example: false })).bytes).code, 'operator_required');
  assert.equal(JSON.parse((await actionOn(port, 'checkout.create', { cart: null })).bytes).code, 'cart_invalid');
  assert.equal(reached, 0);
  const early = await actionOn(port, 'auth.operator', { email: contact });
  assert.equal(early.status, 200);
  assert.equal(early.bytes, '{"ok":true,"value":{"accepted":true}}');
  const statusSchema = managedOperations['application.status'].wire;
  const statusRefusal = statusSchema.safeParse(null);
  const statusCheck = t.mock.method(statusSchema, 'safeParse', () => statusRefusal);
  assert.equal((await actionOn(port, 'application.status', {})).status, 503);
  statusCheck.mock.restore();
  const earlySchema = managedOperations['auth.operator'].select?.({ email: contact });
  assert.ok(earlySchema);
  const earlyRefusal = earlySchema.safeParse(null);
  const earlyCheck = t.mock.method(earlySchema, 'safeParse', () => earlyRefusal);
  assert.equal((await actionOn(port, 'auth.operator', { email: contact })).status, 503);
  earlyCheck.mock.restore();
  assert.equal(accepted, 2);
  const quote = await actionOn(port, 'offer.validate', { cart });
  assert.equal(quote.status, 200);
  assert.equal(quote.bytes, JSON.stringify(await dispatchAction(bindings, 'offer.validate', { cart }, context)));
  assert.equal(JSON.parse((await actionOn(port, 'unsubscribe.apply', { token: false })).bytes).code, 'host_binding_required');
  bindings.actions['unsubscribe.apply'] = async input => ({ ok: true, value: [input, null] });
  assert.equal((await actionOn(port, 'unsubscribe.apply', { token: false })).bytes, '{"ok":true,"value":[{"token":false},null]}');
});

test('all declared managed wire contracts are enforced', async t => {
  const bindings = pendingBindings();
  const actor = { ...context.actor, customerRef: reference, operatorRef: reference, principalRef: reference };
  bindings.authenticate = async () => actor;
  const server = createApplication(bindings).listen(0, '127.0.0.1');
  t.after(() => { server.close(); });
  await once(server, 'listening');
  const port = (server.address() as { port: number }).port;
  const order = { orderRef: reference };
  const simulation = { ...order, attemptRef: reference, outcome: 'refused' };
  const samples = {
    'application.status': {},
    'auth.operator': { email: contact },
    'auth.request': { email: contact },
    'auth.verify': { token: challenge },
    'auth.callback': { token: challenge },
    'auth.signOut': {},
    'offer.validate': { cart },
    'checkout.create': createInput,
    'checkout.continuation': { action: 'resume' },
    'checkout.read': order,
    'checkout.payment': { action: 'inspect', ...order },
    'checkout.paymentSimulate': simulation,
    'checkout.recovery': { action: 'inspect', token: recoveryToken },
    'checkout.recoverySimulate': { ...simulation, token: recoveryToken },
    'checkout.recoveryStart': order,
    'checkout.tokenPay': { token: recoveryToken, methodKey: 'primary' },
    'checkout.inlineRetry': { ...order, expectedAttemptRef: reference, retryRequestId: reference, methodKey: 'primary' },
    'checkout.paymentLink': {},
    'payment.recover': { token: recoveryToken },
    'payment.simulate': { ...order, outcome: 'refused' },
  };
  t.mock.method(console, 'error', () => {});
  for (const operation of operations) {
    const { request, wire, select } = managedOperations[operation];
    if (!request && !wire) continue;
    await t.test(operation, async t => {
      assert.ok(request && wire && Object.hasOwn(samples, operation));
      const input = samples[operation as keyof typeof samples];
      assert.equal(request.safeParse(input).success, true);
      const invalid = request.safeParse(null);
      assert.equal(invalid.success, false);
      let calls = 0;
      bindings.actions[operation] = async () => { calls++; return { ok: true, value: null }; };
      // The cart and envelope gates run first. Inject the schema's actual refusal to
      // check that the host honours it even for a request those gates admit.
      const check = t.mock.method(request, 'safeParse', () => invalid);
      const refused = await actionOn(port, operation, input);
      assert.equal(refused.status, 400, refused.bytes);
      assert.equal(JSON.parse(refused.bytes).code, 'starter_input_invalid');
      assert.equal(calls, 0);
      check.mock.restore();

      const selected = select?.(input) ?? wire;
      const invalidValue = selected.safeParse(null);
      assert.equal(invalidValue.success, false);
      // Status constructs its own value, so inject the actual schema refusal there.
      if (operation === 'application.status') t.mock.method(selected, 'safeParse', () => invalidValue);
      const response = await actionOn(port, operation, input);
      assert.equal(response.status, 503, response.bytes);
      assert.equal(JSON.parse(response.bytes).code, 'starter_response_invalid');
      assert.equal(calls, operation === 'application.status' ? 0 : 1);
    });
  }
});

test('HTTP checks each checkout payment and recovery success branch', async t => {
  const fixtures = pendingBindings();
  fixtures.authenticate = async () => ({ ...context.actor, customerRef: reference, principalRef: reference });
  const server = createApplication(fixtures).listen(0, '127.0.0.1');
  t.after(() => { server.close(); });
  await once(server, 'listening');
  const port = (server.address() as { port: number }).port;
  const createdAt = '2035-01-01T00:00:00Z';
  const total = { amountMinor: 1200, currency: 'XTS' };
  const order = { orderRef: reference, status: 'pending_payment', total };
  const timed = { orderRef: 'a'.repeat(64), status: 'pending_payment', createdAt, updatedAt: createdAt };
  const attempt = { orderRef: reference, attemptRef: reference, state: 'refused' };
  const attemptRead = { ...attempt, paymentBlocked: false };
  const recoveryGuidance = { version: 1, paymentAttemptId: reference, purchaseContext: 'one_time',
    cause: 'generic_decline', methodKind: null, methodKey: null, operation: null, restriction: null,
    actions: ['change_instrument', 'change_method'], consecutiveRefusals: null, emphasis: 'normal' };
  const lineage = { originalOrderRef: reference, latestOrderRef: reference };
  const handoff = { kind: 'client-confirmed', clientSecret: 'fixture-handoff', attemptRef: reference };
  const paid = { orderRef: reference, status: 'paid' };
  const scope = 'b'.repeat(64);
  const started = { contractVersion: 'commerce.checkout-recovery.v1', recoverable: true, mode: 'one_time_order', token: recoveryToken };
  const recreated = { latestOrderRef: reference, attemptRef: reference, state: 'processing' };
  const inspectOrder = { orderId: reference, orderRef: reference, orderNumber: '1', clientId: reference,
    paymentIntentId: reference, mode: 'one_time_order', cadenceDays: null, createdAt, total };
  const cases: readonly [
    typeof operations[number], Record<string, unknown>, Record<string, unknown>, Record<string, unknown>,
  ][] = [
    ['checkout.create', createInput, { ...order, token: recoveryToken, paymentHandoff: handoff },
      { ...order, paymentHandoff: { ...handoff, attemptRef: null } }],
    ['checkout.continuation', { action: 'resume' }, { ...order, token: recoveryToken }, { abandoned: false }],
    ['checkout.continuation', { action: 'resume' }, { ...timed, token: recoveryToken }, timed],
    ['checkout.continuation', { action: 'abandon' }, { abandoned: false }, { ...paid, abandoned: false, status: null }],
    ['checkout.continuation', { action: 'abandon', checkoutScope: scope }, { abandoned: false, checkoutScope: scope },
      { abandoned: false, checkoutScope: reference }],
    ['checkout.continuation', { action: 'abandon' }, { abandoned: false, ...paid }, { abandoned: true, orderRef: null }],
    ['checkout.continuation', { action: 'abandon' }, { abandoned: true, orderRef: reference }, { abandoned: true }],
    ['checkout.read', { orderRef: reference }, order, { ...paid, total: {} }],
    ['checkout.read', { token: recoveryToken }, paid, { ...paid, status: 'pending_payment' }],
    ['checkout.read', { token: recoveryToken }, timed, { ...timed, paymentHandoff: null }],
    ['checkout.payment', { action: 'inspect', orderRef: reference }, { ...attemptRead, readerAuthority: 'customer' }, attempt],
    ['checkout.payment', { action: 'inspect', orderRef: reference, token: recoveryToken },
      { ...attemptRead, canTokenPay: true, continuationAvailable: false, methodKey: null, canInlineRetry: false },
      { ...attemptRead, canTokenPay: true, continuationAvailable: null, methodKey: null, canInlineRetry: false }],
    ['checkout.payment', { action: 'inspect', orderRef: reference, token: recoveryToken },
      { ...attemptRead, canTokenPay: true, continuationAvailable: false, methodKey: null, canInlineRetry: false, recoveryGuidance },
      { ...attemptRead, canTokenPay: true, continuationAvailable: false, methodKey: null, canInlineRetry: false,
        recoveryGuidance: { ...recoveryGuidance, operation: 42 } }],
    ['checkout.payment', { action: 'inspect', token: recoveryToken }, { methodKey: null }, { methodKey: null, orderRef: timed.orderRef }],
    ['checkout.payment', { action: 'inspect', token: recoveryToken },
      { orderRef: timed.orderRef, attemptRef: timed.orderRef, state: 'refused', methodKey: 'primary', canInlineRetry: true },
      { methodKey: null, canInlineRetry: true }],
    ['checkout.payment', { action: 'simulate', orderRef: reference, attemptRef: reference, outcome: 'refused' }, attempt, { ...attempt, state: 'processing' }],
    ['checkout.paymentSimulate', { orderRef: reference, attemptRef: reference, outcome: 'refused' }, attempt, { ...attempt, state: 'processing' }],
    ['checkout.paymentSimulate', { token: recoveryToken, outcome: 'refused' }, timed, { ...timed, updatedAt: null }],
    ['checkout.recovery', { action: 'inspect', token: recoveryToken }, { recoverable: false }, { recoverable: false, order: {} }],
    ['checkout.recovery', { action: 'inspect', token: recoveryToken },
      { ...lineage, recoverable: false, fallback: 'fresh_checkout', recreatedExecution: recreated },
      { ...lineage, recoverable: false, fallback: 'fresh_checkout', recreatedExecution: {} }],
    ['checkout.recovery', { action: 'inspect', token: recoveryToken }, { ...lineage, recoverable: true, order: inspectOrder },
      { ...lineage, recoverable: true, order: { ...inspectOrder, total: null } }],
    ['checkout.recovery', { action: 'pay', token: recoveryToken }, { ...lineage, ...recreated }, { ...lineage, state: 'processing' }],
    ['checkout.recovery', { action: 'simulate', token: recoveryToken, orderRef: reference, attemptRef: reference, outcome: 'captured' }, { ...lineage, state: 'captured' }, { ...lineage, state: 'paid' }],
    ['checkout.recoverySimulate', { token: recoveryToken, orderRef: reference, attemptRef: reference, outcome: 'captured' }, { ...lineage, state: 'captured' }, { ...lineage, state: 'paid' }],
    ['checkout.tokenPay', { token: recoveryToken }, attempt, { ...attempt, state: null }],
    ['checkout.tokenPay', { token: recoveryToken }, { ...timed, action: null }, { ...timed, action: { kind: 'redirect' } }],
    ['checkout.inlineRetry', { orderRef: reference, expectedAttemptRef: reference, retryRequestId: reference, methodKey: 'primary' }, { ...attempt, clientAction: { kind: 'none' } }, attempt],
    ['checkout.inlineRetry', { orderRef: timed.orderRef, expectedAttemptRef: timed.orderRef, retryRequestId: reference }, { ...timed, attemptRef: timed.orderRef, state: 'refused' },
      { ...timed, attemptRef: reference, state: 'refused' }],
    ['checkout.paymentLink', {}, { sent: true }, { sent: false }],
    ['checkout.recoveryStart', { orderRef: reference }, started, { ...started, token: null }],
    ['checkout.recoveryStart', { subscriptionRef: reference }, { ...started, recoverable: false, fallback: 'customer_account' },
      { ...started, recoverable: false }],
    ['payment.recover', { token: recoveryToken }, { state: 'exhausted' }, { state: 'pending' }],
    ['payment.simulate', { orderRef: reference, outcome: 'refused' }, { ...order, renewalAttachment: 'pending' }, { ...order, renewalAttachment: false }],
    ['payment.simulate', { token: recoveryToken, outcome: 'refused' }, timed, { ...timed, total: null }],
  ];
  t.mock.method(console, 'error', () => {});
  for (const [index, [operation, input, good, broken]] of cases.entries()) {
    await t.test(`${operation} branch ${index + 1}`, async () => {
      fixtures.actions[operation] = async () => ({ ok: true, value: good });
      const pass = await actionOn(port, operation, input);
      assert.deepEqual({ status: pass.status, value: JSON.parse(pass.bytes) }, { status: 200, value: { ok: true, value: good } });
      fixtures.actions[operation] = async () => ({ ok: true, value: broken });
      const fail = await actionOn(port, operation, input);
      assert.equal(fail.status, 503);
      assert.equal(JSON.parse(fail.bytes).code, 'starter_response_invalid');
    });
  }
});
