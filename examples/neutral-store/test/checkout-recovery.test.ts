import { market } from '../owned/market.config.ts';
import { routes } from '../shared/routes.ts';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, stat, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { configurations } from '../owned/store.config.ts';
import { isOperationValue } from '../shared/operation-types.ts';
import { assertConfig } from '../shared/config.ts';
import { composeExpiredRecovery, createCheckoutRecoveryDelivery, type CheckoutRecoveryMessage } from '../host/checkout-recovery.ts';
import { composePurchaseCapabilities } from '../host/purchase-composition.ts';
import { captureCompletionEntry, currentPurchase, rememberPurchase, visiblePurchase } from '../client/purchase.ts';

test('recovery message values are typed configuration in both configurations and locales', async () => {
  for (const original of Object.values(configurations)) {
    const config = structuredClone(original);
    for (const locale of config.market.locales) {
      config.purchase.recoveryMessage = {
        subject: { en: 'Changed subject', pl: 'Zmieniony temat' }, body: { en: 'Changed body', pl: 'Zmieniona treść' },
        expiryLabel: { en: 'Until', pl: 'Do' }, orderLabel: { en: 'Reference', pl: 'Numer' },
      };
      assertConfig(config);
      const messages: CheckoutRecoveryMessage[] = [];
      await createCheckoutRecoveryDelivery('http://127.0.0.1:4319', async message => { messages.push(message); })({
        email: 'buyer@example.test', rawToken: 'private-value', orderRef: 'order-reference', expiresAt: '2030-01-01T00:00:00.000Z', locale,
        context: { config, actor: { customerRef: null, operatorRef: null }, commandKey: 'test-command' },
      });
      const message = messages[0]!;
      assert.equal(message.kind, 'checkout-recovery');
      assert.equal(message.subject, config.purchase.recoveryMessage.subject[locale]);
      assert.ok(message.body.includes(config.purchase.recoveryMessage.body[locale]));
      assert.ok(message.body.includes(config.purchase.recoveryMessage.expiryLabel[locale]));
      assert.ok(message.body.includes(config.purchase.recoveryMessage.orderLabel[locale]));
      assert.equal(new URL(message.completionUrl).origin, 'http://127.0.0.1:4319');
      assert.equal(new URL(message.completionUrl).searchParams.get('token'), 'private-value');
    }
    Reflect.deleteProperty(config.purchase.recoveryMessage, 'expiryLabel');
    assert.throws(() => assertConfig(config), { message: `starter_locale_copy_missing: purchase.recoveryMessage.expiryLabel (${config.market.locales[0]})` });
    config.purchase.recoveryMessage.expiryLabel = { ...original.purchase.recoveryMessage.expiryLabel, [config.market.locales[0]!]: '' };
    assert.throws(() => assertConfig(config), { message: `starter_locale_copy_missing: purchase.recoveryMessage.expiryLabel (${config.market.locales[0]})` });
  }
});

test('captured checkout mail is separate and private', async () => {
  const cwd = process.cwd(), directory = await mkdtemp(join(tmpdir(), 'starter-recovery-'));
  try {
    process.chdir(directory);
    await createCheckoutRecoveryDelivery('http://127.0.0.1:4319')({ email: 'buyer@example.test', rawToken: 'private-value',
      orderRef: 'order-reference', expiresAt: '2030-01-01T00:00:00.000Z', locale: Object.values(configurations)[0]!.market.defaultLocale,
      context: { config: Object.values(configurations)[0]!, actor: { customerRef: null, operatorRef: null }, commandKey: 'test-command' } });
    const mailbox = join(directory, '.context/captured-messages');
    assert.equal((await stat(mailbox)).mode & 0o777, 0o700);
    assert.equal((await stat(join(mailbox, createHash('sha256').update('checkout-recovery:order-reference').digest('hex') + '.json'))).mode & 0o777, 0o600);
    assert.equal(JSON.parse(await readFile(join(mailbox, createHash('sha256').update('checkout-recovery:order-reference').digest('hex') + '.json'), 'utf8')).record.kind, 'checkout-recovery');
    await assert.rejects(readFile(join(mailbox, 'identity.jsonl')), { code: 'ENOENT' });
  } finally { process.chdir(cwd); await rm(directory, { recursive: true, force: true }); }
});

test('entry removes URL token synchronously and retains a private reload convenience', () => {
  const saved = ['location', 'history', 'sessionStorage'].map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const);
  const data = new Map<string, string>();
  const location = { pathname: routes.completion[market.defaultLocale], search: '?token=private-value&other=kept', hash: '#anchor' };
  let replaced = '';
  try {
    Object.defineProperty(globalThis, 'location', { configurable: true, value: location });
    Object.defineProperty(globalThis, 'history', { configurable: true, value: { replaceState: (_: unknown, __: string, url: string) => {
      replaced = url; location.search = '?other=kept';
    } } });
    Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: {
      getItem: (key: string) => data.get(key) ?? null, setItem: (key: string, value: string) => data.set(key, value),
    } });
    captureCompletionEntry();
    assert.equal(replaced, `${routes.completion[market.defaultLocale]}?other=kept#anchor`);
    // Rendering after bootstrap sees the redacted URL and must retain its entry.
    captureCompletionEntry();
    assert.deepEqual(currentPurchase('entry-test'), { token: 'private-value' });
    assert.ok([...data.values()].some(value => JSON.parse(value).token === 'private-value'));
    rememberPurchase('entry-test', { orderRef: 'other-order', token: 'other-token' });
    location.search = '?token=navigation-token';
    captureCompletionEntry();
    captureCompletionEntry();
    assert.deepEqual(currentPurchase('entry-test'), { token: 'navigation-token' });
    assert.deepEqual(visiblePurchase({ token: 'private-value', status: 'pending_payment' }), { status: 'pending_payment' });
  } finally {
    for (const [name, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor); else Reflect.deleteProperty(globalThis, name);
    }
  }
});


test('continuation keeps same-order credentials across replay without transferring them to another order', () => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage');
  const data = new Map<string, string>();
  try {
    Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: {
      getItem: (key: string) => data.get(key) ?? null, setItem: (key: string, value: string) => data.set(key, value),
    } });
    const configuration = 'continuation-replay';
    rememberPurchase(configuration, { orderRef: 'first', token: 'first-token' });
    rememberPurchase(configuration, { orderRef: 'first' });
    assert.deepEqual(currentPurchase(configuration), { orderRef: 'first', token: 'first-token' });
    assert.deepEqual(JSON.parse(data.get(`neutral-store:purchase:v2:${configuration}`)!), currentPurchase(configuration));
    rememberPurchase(configuration, { orderRef: 'second' });
    assert.deepEqual(currentPurchase(configuration), { orderRef: 'second' });
    rememberPurchase(configuration, { orderRef: 'second', token: 'new-token' });
    assert.deepEqual(currentPurchase(configuration), { orderRef: 'second', token: 'new-token' });
    rememberPurchase(configuration, { token: 'entry-token' });
    assert.deepEqual(currentPurchase(configuration), { token: 'entry-token' });
    const storedConfiguration = 'continuation-storage-only';
    data.set(`neutral-store:purchase:v2:${storedConfiguration}`, JSON.stringify({ orderRef: 'stored', token: 'stored-token' }));
    rememberPurchase(storedConfiguration, { orderRef: 'stored' });
    assert.deepEqual(currentPurchase(storedConfiguration), { orderRef: 'stored', token: 'stored-token' });
    rememberPurchase(storedConfiguration, {});
    assert.deepEqual(currentPurchase(storedConfiguration), {});
  } finally {
    if (descriptor) Object.defineProperty(globalThis, 'sessionStorage', descriptor); else Reflect.deleteProperty(globalThis, 'sessionStorage');
  }
});


test('second submit continues through completion and a cold module reload without UI assets', async () => {
  const saved = ['location', 'history', 'sessionStorage'].map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const);
  const data = new Map<string, string>();
  const location = { pathname: routes.completion[market.defaultLocale], search: '', hash: '' };
  try {
    Object.defineProperty(globalThis, 'location', { configurable: true, value: location });
    Object.defineProperty(globalThis, 'history', { configurable: true, value: { replaceState: () => { location.search = ''; } } });
    Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: {
      getItem: (key: string) => data.get(key) ?? null, setItem: (key: string, value: string) => data.set(key, value),
    } });
    const configuration = 'completion-reload';
    rememberPurchase(configuration, { orderRef: 'created', token: 'creating-token' });
    rememberPurchase(configuration, { orderRef: 'created' });
    captureCompletionEntry();
    assert.deepEqual(currentPurchase(configuration), { orderRef: 'created', token: 'creating-token' });
    const reloaded = await import(new URL('../client/purchase.ts?continuation-reload', import.meta.url).href);
    reloaded.captureCompletionEntry();
    assert.deepEqual(reloaded.currentPurchase(configuration), { orderRef: 'created', token: 'creating-token' });
    reloaded.rememberPurchase(configuration, { orderRef: 'different' });
    assert.deepEqual(reloaded.currentPurchase(configuration), { orderRef: 'different' });
    reloaded.rememberPurchase(configuration, { orderRef: 'different', token: 'replacement-token' });
    assert.deepEqual(reloaded.currentPurchase(configuration), { orderRef: 'different', token: 'replacement-token' });
    location.search = '?token=entry-token';
    reloaded.captureCompletionEntry();
    assert.deepEqual(reloaded.currentPurchase(configuration), { token: 'entry-token' });
    assert.equal(location.search, '');
  } finally {
    for (const [name, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor); else Reflect.deleteProperty(globalThis, name);
    }
  }
});

import { supportsRecovery } from '../host/checkout-recovery.ts';
import type { NativeCheckoutRecoveryOrder } from '@openlup/platform/commerce/server';

test('the application content-loss fence refuses only the unsupported bound starter snapshot', () => {
  const order = (context: unknown) => ({ quoteSnapshot: { quote: { context } } }) as NativeCheckoutRecoveryOrder;
  assert.equal(supportsRecovery(order({ offerVersion: 'sized.v1', starterPack: {} })), false);
  assert.equal(supportsRecovery(order({ offerVersion: 'sized.v1' })), true);
  assert.equal(supportsRecovery(order({ starterPack: {} })), true);
});

import { readFrozenCheckoutEmail } from '../host/checkout-recovery.ts';
import type { CaptureValue } from '../host/private-capture.ts';
const orderId = '11111111-1111-4111-8111-111111111111';
test('expired checkout checks owned draft evidence before disclosing the closed catalogue lane', async () => {
  const source = { orderId, orderRef: `order_${orderId}`, orderNumber: 'EXAMPLE-1', clientId: orderId,
    status: 'expired', mode: 'one_time_order', totalMinor: 100, currency: 'XXX', createdAt: '2026-11-20T00:00:00Z',
    cadenceDays: null, customerEmail: null, customerName: null, paymentIntentId: null, paymentIntentStatus: null,
    subscriptionId: null, subscriptionCycleId: null, shippingAddressId: orderId, initialDeclarationId: null,
    initialActivationState: null, quoteSnapshot: { quote: {} }, runtimeMetadata: {}, invoiceBuyerSnapshot: {},
    recoveryRootOrderId: orderId, recreatedFromOrderId: null, technicallyExpired: true };
  let exactReceipt = true;
  const pool = { async query(sql: string) {
    if (sql.includes('checkout_recovery_latest_order_snapshot') || sql.includes('checkout_recovery_order_snapshot'))
      return { rows: [{ result: source }] };
    if (sql.includes('commerce_order_draft_receipts')) return { rows: exactReceipt ? [{ governed: true }] : [] };
    throw new Error('the route must stop before any re-quote');
  } } as unknown as Pool;
  let tokenState = 'order_not_recoverable';
  const tokens = { async inspect() { return { orderId, clientId: orderId, tokenState }; } } as unknown as import('../host/checkout-recovery.ts').PurchaseRecovery['tokens'];
  const action = composeExpiredRecovery(pool, {} as never, tokens)['checkout.recovery']!;
  const context = { config: Object.values(configurations)[0]!, commandKey: 'test-command-identity', actor: { customerRef: null, operatorRef: null } };
  const request = { token: `rcv_${'a'.repeat(43)}`, action: 'pay' };
  assert.deepEqual(await action(request, context), { ok: false, code: 'catalog_admission_quote_authority_required',
    message: 'Governed checkout is unavailable for this selection. Use a supported offer or replay the original request.' });
  // The governed refusal means "not paid", so an expired link answers as it would for a paid order.
  tokenState = 'expired';
  for (const step of ['pay', 'inspect']) assert.deepEqual(await action({ ...request, action: step }, context), { ok: false, code: 'starter_recovery_expired' });
  exactReceipt = false;
  assert.deepEqual(await action(request, context), { ok: false, code: 'starter_recovery_unavailable' });
});

test('a host without sandbox writes refuses every simulator write before reading storage', async () => {
  const pool = { query() { throw new Error('unexpected_sandbox_storage'); } } as unknown as Pool;
  const lane = { run() { throw new Error('unexpected_sandbox_lane'); } } as unknown as PostgresRoleFreeTransactionLane;
  const tokens = { inspect() { throw new Error('unexpected_token_read'); }, validate() { throw new Error('unexpected_token_read'); } } as unknown as import('../host/checkout-recovery.ts').PurchaseRecovery['tokens'];
  const context = { config: Object.values(configurations)[0]!, commandKey: 'test-command-identity', actor: { customerRef: null, operatorRef: null } };
  const id = 'abcdefab-cdef-4abc-8def-abcdefabcdef', token = `rcv_${'a'.repeat(43)}`;
  const recovery = composeExpiredRecovery(pool, lane, tokens, undefined, { sandboxWrites: false });
  const payments = composeSandboxRecoveryPayments(pool, lane, tokens, { current: 'a'.repeat(64) }, { sandboxWrites: false });
  const purchase = composePurchaseCapabilities(pool, {} as never, undefined, { tokens } as never, { sandboxWrites: false });
  const writes: Array<[import('../host/bindings.ts').ActionBinding, Record<string, unknown>]> = [
    [purchase['payment.simulate']!, { orderRef: id, token, outcome: 'captured' }],
    [payments['checkout.paymentSimulate']!, { orderRef: id, token, attemptRef: id, outcome: 'captured' }],
    [payments['checkout.payment']!, { action: 'simulate', orderRef: id, token, attemptRef: id, outcome: 'captured' }],
    [payments['checkout.tokenPay']!, { token, methodKey: 'primary' }],
    [payments['checkout.inlineRetry']!, { orderRef: id, expectedAttemptRef: id, retryRequestId: id, methodKey: 'primary' }],
    [recovery['checkout.recoverySimulate']!, { token, orderRef: id, attemptRef: id, outcome: 'captured' }],
    [recovery['checkout.recovery']!, { action: 'simulate', token, orderRef: id, attemptRef: id, outcome: 'captured' }],
  ];
  const disabled = { ok: false, code: 'starter_sandbox_disabled',
    message: 'Sandbox payment simulation is disabled because this host selects a payment provider rail. Pay through the configured provider flow, or recheck on an isolated sandbox host.' };
  for (const [action, input] of writes) assert.deepEqual(await action(input, context).catch(error => ({ thrown: String(error) })), disabled, JSON.stringify(input));
});
/** A read-only recovery store: every order snapshot comes from `orderAt(read)`, any other query fails the test. */
function recoveryStore(orderAt: (read: number) => Record<string, unknown>, tokenAt: (read: number) => string) {
  const base = { orderId, orderRef: `order_${orderId}`, orderNumber: 'EXAMPLE-1', clientId: orderId, mode: 'one_time_order',
    totalMinor: 100, currency: 'XXX', createdAt: '2026-11-20T00:00:00Z', cadenceDays: null, customerEmail: null, customerName: null,
    paymentIntentId: null, paymentIntentStatus: null, subscriptionId: null, subscriptionCycleId: null, shippingAddressId: orderId,
    initialDeclarationId: null, initialActivationState: null, quoteSnapshot: { quote: {} }, runtimeMetadata: {}, invoiceBuyerSnapshot: {},
    recoveryRootOrderId: orderId, recreatedFromOrderId: null, technicallyExpired: false };
  let orderReads = 0, tokenReads = 0;
  const pool = { async query(sql: string) {
    if (sql.includes('checkout_recovery_latest_order_snapshot') || sql.includes('checkout_recovery_order_snapshot'))
      return { rows: [{ result: { ...base, ...orderAt(orderReads++) } }] };
    if (sql.includes('commerce_order_draft_receipts')) return { rows: [{ governed: false, quote_matches: true }] };
    if (sql.startsWith('SELECT 1 FROM public.subscriptions')) return { rows: [] };
    throw new Error(`unexpected_query: ${sql.slice(0, 60)}`);
  } } as unknown as Pool;
  const tokens = { async validate() { return null; },
    async inspect() { return { orderId, clientId: orderId, tokenState: tokenAt(tokenReads++) }; } } as unknown as import('../host/checkout-recovery.ts').PurchaseRecovery['tokens'];
  return { pool, tokens };
}
const recoveryContext = () => ({ config: Object.values(configurations)[0]!, commandKey: 'test-command-identity', actor: { customerRef: null, operatorRef: null } });
const recoveryToken = `rcv_${'a'.repeat(43)}`;

test('on a host without sandbox writes an expired link answers every order state alike, a current link answers truthfully', async () => {
  const states: Record<string, Record<string, unknown>> = {
    paid: { status: 'paid' }, cancelled: { status: 'cancelled' },
    cycle: { status: 'paid', mode: 'subscription_cycle', subscriptionCycleId: orderId },
  };
  const answers: Record<string, Record<string, string>> = {};
  for (const tokenState of ['expired', 'active']) for (const [name, state] of Object.entries(states)) {
    const { pool, tokens } = recoveryStore(() => state, () => tokenState);
    const action = composeExpiredRecovery(pool, {} as never, tokens, undefined, { sandboxWrites: false })['checkout.recovery']!;
    const result = await action({ token: recoveryToken, action: 'pay' }, recoveryContext());
    (answers[tokenState] ??= {})[name] = result.ok ? 'ok' : result.code;
  }
  assert.deepEqual(answers, {
    expired: { paid: 'starter_recovery_expired', cancelled: 'starter_recovery_expired', cycle: 'starter_recovery_expired' },
    active: { paid: 'starter_recovery_paid', cancelled: 'starter_sandbox_disabled', cycle: 'starter_recovery_unavailable' },
  });
});

test('a link that expires before the shared inspection reads the paid order answers the expiry refusal without references', async () => {
  // The starter reads an active link and a pending order; the shared inspection then reads an expired link and a paid order.
  const { pool, tokens } = recoveryStore(read => ({ status: read < 2 ? 'pending_payment' : 'paid' }), read => read < 1 ? 'active' : 'expired');
  const action = composeExpiredRecovery(pool, {} as never, tokens)['checkout.recovery']!;
  assert.deepEqual(await action({ token: recoveryToken, action: 'inspect' }, recoveryContext()), { ok: false, code: 'starter_recovery_expired' });
});

const frozen = { kind: 'checkout-recovery', orderRef: orderId, email: 'original@example.test' };
const capture = (value: CaptureValue) => ({ read: async () => value, writeOnce: async () => { throw new Error('frozen_capture_write_forbidden'); } });
test('re-quote email uses the original immutable capture and canonical order identity', async () => {
  assert.equal(await readFrozenCheckoutEmail(orderId.toUpperCase(), capture(frozen)), frozen.email);
});
test('missing or erased original capture refuses a frozen re-quote', async () => {
  assert.equal(await readFrozenCheckoutEmail(orderId, capture(null)), null);
});
test('corrupt, malformed and foreign original captures refuse a frozen re-quote', async () => {
  assert.equal(await readFrozenCheckoutEmail(orderId, { ...capture(null), read: async () => { throw new Error('corrupt'); } }), null);
  for (const value of [{ ...frozen, email: '' }, { ...frozen, kind: 'later-profile' }, { ...frozen, orderRef: 'foreign' }])
    assert.equal(await readFrozenCheckoutEmail(orderId, capture(value)), null);
});

import { matchesRecreatedPaymentReceipt, recreatedExecutionForInspection } from '../host/checkout-recovery.ts';
import { createCheckoutRecoveryInspection } from '@openlup/platform/commerce/server';
import type { SandboxPaymentAttempt } from '@openlup/platform/payments/contracts';
const predecessorId = '22222222-2222-4222-8222-222222222222';
const executionOrder = { orderId, paymentIntentId: orderId, status: 'pending_payment', technicallyExpired: false, recreatedFromOrderId: predecessorId } as NativeCheckoutRecoveryOrder;
const executionAttempt = { id: orderId, orderId, settlementIntentId: orderId, requestKey: `checkout-recovery-recreate:${predecessorId}:payment-execution`, state: 'dispatched', orderStatus: 'pending_payment', settlementStatus: 'created', latestObservation: null } as SandboxPaymentAttempt;

test('only a host with sandbox writes affirms sandbox eligibility on a current replacement receipt', async () => {
  const at = '2001-01-01T00:00:00Z';
  const replacement = { ...executionOrder, orderRef: `order_${orderId}`, orderNumber: 'EXAMPLE-2', clientId: predecessorId,
    recoveryRootOrderId: predecessorId, mode: 'one_time_order', totalMinor: 100, currency: 'XXX', createdAt: at,
    cadenceDays: null, customerEmail: null, customerName: null, paymentIntentStatus: null, subscriptionId: null,
    subscriptionCycleId: null, shippingAddressId: null, initialDeclarationId: null, initialActivationState: null,
    quoteSnapshot: {}, runtimeMetadata: {}, invoiceBuyerSnapshot: {} };
  const source = { ...replacement, orderId: predecessorId, orderRef: `order_${predecessorId}`, orderNumber: 'EXAMPLE-1',
    status: 'expired', paymentIntentId: null, recreatedFromOrderId: null };
  const attempt = { ...executionAttempt, dispatchedAt: at, methodFacts: { unattendedChargeAuthorizedAt: at },
    requestFingerprint: checkoutRecoveryExecutionFingerprint({ idempotencyKey: executionAttempt.requestKey,
      settlementIntentId: orderId, orderId, clientId: predecessorId }) };
  const pool = { async query(sql: string, args: string[]) {
    if (sql.includes('checkout_recovery_latest_order_snapshot')) return { rows: [{ result: replacement }] };
    if (sql.includes('checkout_recovery_order_snapshot')) return { rows: [{ result: args[0] === orderId ? replacement : source }] };
    if (sql.includes('commerce_order_draft_receipts')) return { rows: [{ governed: false, quote_matches: true }] };
    if (sql.includes('commerce_settlement_intents')) return { rows: [{}] };
    if (sql.includes('payment_simulator_read_attempt')) return { rows: [{ response: attempt }] };
    if (sql.startsWith('SELECT 1 FROM public.subscriptions')) return { rows: [] };
    throw new Error(`unexpected_query: ${sql}`);
  } } as unknown as Pool;
  const tokens = { async validate() { return null; }, async inspect() {
    return { orderId: predecessorId, clientId: predecessorId, tokenState: 'expired', mode: 'one_time_order' };
  } } as unknown as import('../host/checkout-recovery.ts').PurchaseRecovery['tokens'];
  for (const sandboxWrites of [false, true]) {
    const inspect = composeExpiredRecovery(pool, {} as never, tokens, undefined, { sandboxWrites })['checkout.recovery']!;
    const result = await inspect({ token: recoveryToken, action: 'inspect' }, recoveryContext());
    assert.deepEqual(result, { ok: true, value: { recoverable: false, fallback: 'fresh_checkout',
      originalOrderRef: predecessorId, latestOrderRef: orderId,
      recreatedExecution: { latestOrderRef: orderId, attemptRef: orderId, state: 'dispatched' },
      ...(sandboxWrites ? { sandboxPayment: true } : {}) } });
  }
});

test('a captured replacement between reads keeps native paid presentation above its stored attempt', async () => {
  const paid = { orderId, clientId: orderId, status: 'paid', subscriptionCycleId: null } as NativeCheckoutRecoveryOrder;
  const inspection = createCheckoutRecoveryInspection({
    tokenPort: { validate: async () => null, inspect: async () => ({ tokenId: orderId, orderId, clientId: orderId,
      mode: 'one_time_order', status: 'expired', subscriptionId: null, tokenState: 'order_not_recoverable' }) },
    orderPort: { getRecoveryOrder: async () => paid, getLatestRecoveryOrder: async () => paid },
    validation: { validate: async () => true }, clientHasLiveOrPendingSubscription: async () => false,
  });
  const result = await inspection.inspect({ token: 'opaque', capabilities: ['recreate_expired_order'] });
  assert.equal(result.recoverable, false);
  assert.equal('terminalStatus' in result && result.terminalStatus, 'paid');
  assert.equal(recreatedExecutionForInspection(executionOrder, executionAttempt, result), null);
});

test('expired-policy inspection preserves the separately admitted replacement execution receipt', async () => {
  const pending = { orderId, clientId: orderId, status: 'pending_payment', subscriptionCycleId: null,
    paymentIntentId: orderId, technicallyExpired: false } as NativeCheckoutRecoveryOrder;
  const inspection = createCheckoutRecoveryInspection({
    tokenPort: { validate: async () => null, inspect: async () => ({ tokenId: orderId, orderId, clientId: orderId,
      mode: 'one_time_order', status: 'expired', subscriptionId: null, tokenState: 'expired' }) },
    orderPort: { getRecoveryOrder: async () => pending, getLatestRecoveryOrder: async () => pending },
    validation: { validate: async () => true }, clientHasLiveOrPendingSubscription: async () => false,
  });
  const result = await inspection.inspect({ token: 'opaque', capabilities: ['recreate_expired_order'] });
  assert.equal(result.recoverable, false);
  assert.deepEqual(recreatedExecutionForInspection(executionOrder, executionAttempt, result), { latestOrderRef: orderId, attemptRef: orderId, state: 'dispatched' });
});


test('captured observations and mismatched receipts cannot expose replacement simulator controls', () => {
  const result = { recoverable: false as const, fallback: 'fresh_checkout' as const };
  assert.equal(recreatedExecutionForInspection(executionOrder, { ...executionAttempt, state: 'captured' }, result), null);
  assert.equal(recreatedExecutionForInspection(executionOrder, { ...executionAttempt, latestObservation: { outcome: 'captured' } as NonNullable<SandboxPaymentAttempt['latestObservation']> }, result), null);
  for (const attempt of [null, { ...executionAttempt, orderId: predecessorId }, { ...executionAttempt, settlementIntentId: predecessorId }, { ...executionAttempt, requestKey: 'ordinary-payment' }]) {
    assert.equal(matchesRecreatedPaymentReceipt(executionOrder, attempt), false);
    assert.equal(recreatedExecutionForInspection(executionOrder, attempt, result), null);
  }
});


test('optional guidance preserves the ordinary reader when lookup or native snapshot is unavailable', async () => {
  const { readCheckoutGuidance } = await import('../host/checkout-recovery.ts');
  const ref = 'abcdefab-cdef-4abc-8def-abcdefabcdef';
  const tokens = { async validate() { return { orderId: ref, clientId: ref, tokenId: ref }; } } as unknown as import('../host/checkout-recovery.ts').PurchaseRecovery['tokens'];
  for (const query of [async () => { throw new Error('offline'); }, async () => ({ rows: [] }),
    async (sql: string) => sql.includes('settlement_intents') ? { rows: [{ id: ref }] } : { rows: [{ result: { malformed: true } }] }]) {
    const pool = { query } as unknown as import('pg').Pool;
    assert.equal(await readCheckoutGuidance(pool, tokens, 'private-bearer', { id: ref, client_id: ref }), undefined);
  }
});


import { composeSandboxRecoveryPayments, sandboxRecoveryMethod } from '../host/checkout-recovery.ts';
import type { Pool } from 'pg';
import type { PostgresRoleFreeTransactionLane } from '@openlup/platform/data';
import { checkoutRecoveryExecutionFingerprint, createCheckoutPaymentContinuationCodec } from '@openlup/platform/commerce/server';
import { sandboxRecoveryPolicy } from '../owned/acquisition-policy.ts';

for (const operation of ['checkout.tokenPay','checkout.inlineRetry','checkout.payment','checkout.paymentLink'] as const) {
  test(`${operation} refuses caller identities before constructing durable payment work`, async () => {
    const pool = { query() { throw new Error('unexpected_payment_storage'); } } as unknown as Pool;
    const lane = { run() { throw new Error('unexpected_payment_lane'); } } as unknown as PostgresRoleFreeTransactionLane;
    const tokens = { validate() { throw new Error('unexpected_token_read'); } } as unknown as import('../host/checkout-recovery.ts').PurchaseRecovery['tokens'];
    const action = composeSandboxRecoveryPayments(pool,lane,tokens)[operation]!;
    const context = { config: Object.values(configurations)[0]!, commandKey: 'test-command-identity',actor: { customerRef:null,operatorRef:null } };
    for (const field of ['actorUserId','principalRef','clientId','paymentIntentId','cookie','idempotencyKey'])
      assert.deepEqual(await action({ [field]: 'forged' },context), { ok:false,code:'starter_input_invalid' });
  });
}

test('inline authority is the exact transport cookie, never a bearer or body cookie', async () => {
  const pool = { query() { throw new Error('unexpected_cookie_read'); } } as unknown as Pool;
  const lane = {} as PostgresRoleFreeTransactionLane;
  const tokens = {} as import('../host/checkout-recovery.ts').PurchaseRecovery['tokens'];
  const secret = 'a'.repeat(64), codec = createCheckoutPaymentContinuationCodec(secret,{cookieName:sandboxRecoveryPolicy.cookieName,executionRails:sandboxRecoveryPolicy.rails})!;
  const id='abcdefab-cdef-4abc-8def-abcdefabcdef', other='bcdefabc-defa-4bcd-8efa-bcdefabcdefa';
  const cookie=codec.issue({ journeyId:`checkout:${id}`,orderId:id,clientId:id,paymentIntentId:id,paymentAttemptId:id,executionRail:'sandbox' }).setCookie.split(';')[0]!;
  const action=composeSandboxRecoveryPayments(pool,lane,tokens,{current:secret})['checkout.inlineRetry']!;
  const context={ config:Object.values(configurations)[0]!,commandKey:'test-command-identity',actor:{customerRef:null,operatorRef:null} };
  const input={orderRef:id,expectedAttemptRef:id,retryRequestId:id,methodKey:'primary'};
  assert.deepEqual(await action(input,context),{ok:false,code:'starter_continuation_required'});
  assert.deepEqual(await action({...input,orderRef:other},{...context,requestCookie:cookie}),{ok:false,code:'starter_continuation_required'});
  assert.deepEqual(await action({...input,expectedAttemptRef:other},{...context,requestCookie:cookie}),{ok:false,code:'starter_continuation_required'});
  assert.deepEqual(await action(input,{...context,requestCookie:cookie.replace(sandboxRecoveryPolicy.cookieName,'other_cookie')}),{ok:false,code:'starter_continuation_required'});
  assert.equal(sandboxRecoveryMethod({authorizationRef:'opaque',unattendedChargeAuthorizedAt:new Date().toISOString(),payerAccountRef:null,methodRef:'card',methodEvidenceRef:'card'}),null);
});


import { createBuyerLinkConfirmation, isEmbeddedCheckoutBrowser } from '../client/pages/checkout.ts';
import { embeddedCheckoutBrowserMarkers } from '../owned/quote-copy.ts';
test('embedded detection is a display hint for the measured markers only', () => {
  assert.deepEqual(embeddedCheckoutBrowserMarkers, ['FBAN/', 'FB_IAB/', 'Instagram']);
  for (const marker of embeddedCheckoutBrowserMarkers) assert.equal(isEmbeddedCheckoutBrowser(`Example ${marker} browser`),true);
  assert.equal(isEmbeddedCheckoutBrowser('Example ordinary browser'),false);
});

test('buyer-link confirmation survives remounts only for the continuation order that sent it', () => {
  const confirmation = createBuyerLinkConfirmation();
  const first = 'abcdefab-cdef-4abc-8def-abcdefabcdef', second = 'bcdefabc-defa-4bcd-8efa-bcdefabcdefa';
  assert.equal(confirmation.wasSent(first), false);
  confirmation.markSent(first);
  assert.equal(confirmation.wasSent(first), true);
  assert.equal(confirmation.wasSent(second), false);
  confirmation.markSent(second);
  assert.equal(confirmation.wasSent(first), true);
  assert.equal(confirmation.wasSent(second), true);
  assert.equal(createBuyerLinkConfirmation().wasSent(first), false);
});


// S1: the sandbox simulate operations run the same simulate code as the retained `action: 'simulate'` branches:
// for each input they answer the same result after the same storage reads.
type Settled = { value?: unknown; error?: string; queries: string[] };
async function settleWith(queries: string[], run: () => Promise<unknown>): Promise<Settled> {
  queries.length = 0;
  try { return { value: await run(), queries: [...queries] }; } catch (error) { return { error: String(error), queries: [...queries] }; }
}

test('S1: checkout.paymentSimulate answers what checkout.payment with action simulate answers', async () => {
  const id = 'abcdefab-cdef-4abc-8def-abcdefabcdef';
  const queries: string[] = [];
  let order: Record<string, unknown> | null = null;
  const pool = { async query(sql: string) {
    queries.push(sql.replace(/\s+/g, ' ').trim());
    if (sql.includes('checkout_recovery_order_snapshot')) return { rows: [{ result: order }] };
    return { rows: [] };
  } } as unknown as Pool;
  const tokens = { async inspect() { return null; } } as unknown as import('../host/checkout-recovery.ts').PurchaseRecovery['tokens'];
  const secret = 'a'.repeat(64), codec = createCheckoutPaymentContinuationCodec(secret, { cookieName: sandboxRecoveryPolicy.cookieName, executionRails: sandboxRecoveryPolicy.rails })!;
  const cookie = codec.issue({ journeyId: `checkout:${id}`, orderId: id, clientId: id, paymentIntentId: id, paymentAttemptId: id, executionRail: 'sandbox' }).setCookie.split(';')[0]!;
  const actions = composeSandboxRecoveryPayments(pool, {} as PostgresRoleFreeTransactionLane, tokens, { current: secret });
  const context = { config: Object.values(configurations)[0]!, commandKey: 'test-command-identity', actor: { customerRef: null, operatorRef: null } };
  const cases: Array<[Record<string, unknown>, typeof context & { requestCookie?: string }, Record<string, unknown> | null]> = [
    [{ orderRef: 'not-a-uuid', attemptRef: id, outcome: 'captured' }, context, null],
    [{ orderRef: id, attemptRef: id, outcome: 'captured', clientId: id }, context, null],
    [{ orderRef: id, attemptRef: id, outcome: 'captured' }, context, null],
    [{ orderRef: id, attemptRef: id, outcome: 'refused', token: 'rcv_opaque' }, context, null],
    [{ orderRef: id, attemptRef: id, outcome: 'captured' }, { ...context, requestCookie: cookie }, null],
    [{ orderRef: id, attemptRef: id, outcome: 'refused' }, { ...context, requestCookie: cookie },
      { orderId: id, clientId: id, status: 'pending_payment', subscriptionCycleId: null, paymentIntentId: id, technicallyExpired: false }],
    [{ orderRef: id, attemptRef: id, outcome: 'unknown' }, { ...context, requestCookie: cookie },
      { orderId: id, clientId: 'bcdefabc-defa-4bcd-8efa-bcdefabcdefa', status: 'pending_payment', subscriptionCycleId: null, paymentIntentId: id }],
  ];
  const codes = new Set<unknown>();
  for (const [input, callContext, stored] of cases) {
    order = stored;
    const retained = await settleWith(queries, () => actions['checkout.payment']!({ ...input, action: 'simulate' }, callContext));
    const moved = await settleWith(queries, () => actions['checkout.paymentSimulate']!(input, callContext));
    assert.deepEqual(moved, retained, JSON.stringify(input));
    codes.add(JSON.stringify(moved.value));
  }
  assert.ok(codes.size >= 3, [...codes].join(' '));
  // The new operation never inspects and takes no action field.
  for (const action of ['simulate', 'inspect']) {
    assert.deepEqual(await actions['checkout.paymentSimulate']!({ orderRef: id, attemptRef: id, outcome: 'captured', action }, { ...context, requestCookie: cookie }),
      { ok: false, code: 'starter_input_invalid' });
  }
});

test('S1: checkout.recoverySimulate answers what checkout.recovery with action simulate answers', async () => {
  const source = { orderId, orderRef: `order_${orderId}`, orderNumber: 'EXAMPLE-1', clientId: orderId,
    status: 'expired', mode: 'one_time_order', totalMinor: 100, currency: 'XXX', createdAt: '2026-11-20T00:00:00Z',
    cadenceDays: null, customerEmail: null, customerName: null, paymentIntentId: null, paymentIntentStatus: null,
    subscriptionId: null, subscriptionCycleId: null, shippingAddressId: orderId, initialDeclarationId: null,
    initialActivationState: null, quoteSnapshot: { quote: {} }, runtimeMetadata: {}, invoiceBuyerSnapshot: {},
    recoveryRootOrderId: orderId, recreatedFromOrderId: null as string | null, technicallyExpired: true };
  const replacementId = '33333333-3333-4333-8333-333333333333';
  const intentId = '44444444-4444-4444-8444-444444444444';
  const attemptId = '55555555-5555-4555-8555-555555555555';
  const observationId = '66666666-6666-4666-8666-666666666666';
  const requestKey = `checkout-recovery-recreate:${orderId}:payment-execution`;
  const replacement = { ...source, orderId: replacementId, status: 'pending_payment', paymentIntentId: intentId,
    recreatedFromOrderId: orderId, technicallyExpired: false };
  let latest: typeof source | typeof replacement = source;
  const dispatchedAt = source.createdAt;
  const attempt = { id: attemptId, orderId: replacementId, settlementIntentId: intentId, requestKey,
    requestFingerprint: checkoutRecoveryExecutionFingerprint({ idempotencyKey: requestKey, settlementIntentId: intentId,
      orderId: replacementId, clientId: source.clientId }),
    orderStatus: 'pending_payment', settlementStatus: 'open', state: 'dispatched', dispatchedAt,
    methodFacts: { unattendedChargeAuthorizedAt: dispatchedAt } };
  const queries: string[] = [];
  let governed = true;
  const pool = { async query(sql: string) {
    queries.push(sql.replace(/\s+/g, ' ').trim());
    if (sql.includes('checkout_recovery_latest_order_snapshot')) return { rows: [{ result: latest }] };
    if (sql.includes('checkout_recovery_order_snapshot')) return { rows: [{ result: source }] };
    if (sql.includes('commerce_order_draft_receipts')) return { rows: [{ governed }] };
    if (sql.includes('payment_simulator_read_attempt')) return { rows: [{ response: { ...attempt,
      latestObservation: queries.some(query => query.includes('payment_simulator_record_observation'))
        ? { id: observationId, fingerprint: 'a'.repeat(64), outcome: 'refused', occurredAt: dispatchedAt, recordedAt: dispatchedAt }
        : null } }] };
    if (sql.includes('payment_simulator_record_observation')) return { rows: [{ response: { id: observationId, replayed: false } }] };
    if (sql.includes('payment_truth_events')) return { rows: [] };
    if (sql.includes('commerce_settlement_intents')) return { rows: [{ amount_minor: 100, currency_code: 'XXX' }] };
    if (sql.includes('payment_truth_ingest_event')) return { rows: [{ response: {
      event: { id: observationId, sourceEventId: `sandbox:${observationId}`, fingerprint: 'a'.repeat(64),
        state: 'settled', outcome: 'refused', replayed: false },
      effects: { paymentResultRecorded: true, dunningOpened: false, accountingRequested: false },
      financial: { amountMinor: 100, currency: 'XXX' },
    } }] };
    throw new Error('unexpected_recovery_storage');
  } } as unknown as Pool;
  let tokenState = 'expired';
  const tokens = { async inspect() { return { orderId, clientId: orderId, tokenState }; } } as unknown as import('../host/checkout-recovery.ts').PurchaseRecovery['tokens'];
  const actions = composeExpiredRecovery(pool, {} as never, tokens);
  const context = { config: Object.values(configurations)[0]!, commandKey: 'test-command-identity', actor: { customerRef: null, operatorRef: null } };
  const token = `rcv_${'a'.repeat(43)}`;
  const cases: Array<[Record<string, unknown>, () => void]> = [
    [{ token: 'not-a-token', orderRef: orderId, attemptRef: orderId, outcome: 'captured' }, () => {}],
    [{ token, orderRef: orderId, attemptRef: orderId, outcome: 'captured', clientId: orderId }, () => {}],
    [{ token, orderRef: orderId, attemptRef: orderId, outcome: 'captured' }, () => {}],
    [{ token, orderRef: orderId, attemptRef: orderId, outcome: 'refused' }, () => { governed = false; }],
    [{ token, orderRef: '33333333-3333-4333-8333-333333333333', attemptRef: orderId, outcome: 'captured' }, () => { governed = true; }],
    [{ token, orderRef: orderId, attemptRef: orderId, outcome: 'captured' }, () => { source.clientId = '44444444-4444-4444-8444-444444444444'; }],
    [{ token, orderRef: orderId, attemptRef: orderId, outcome: 'captured' }, () => { source.clientId = orderId; tokenState = 'revoked'; }],
  ];
  for (const [input, arrange] of cases) {
    arrange();
    const retained = await settleWith(queries, () => actions['checkout.recovery']!({ ...input, action: 'simulate' }, context));
    const moved = await settleWith(queries, () => actions['checkout.recoverySimulate']!(input, context));
    assert.deepEqual(moved, retained, JSON.stringify(input));
  }
  tokenState = 'expired';
  latest = replacement;
  const input = { token, orderRef: replacementId, attemptRef: attemptId, outcome: 'refused' };
  const expected = { ok: true, value: { originalOrderRef: orderId, latestOrderRef: replacementId, state: 'refused' } };
  const retained = await settleWith(queries, () => actions['checkout.recovery']!({ ...input, action: 'simulate' }, context));
  const dedicated = await settleWith(queries, () => actions['checkout.recoverySimulate']!(input, context));
  assert.deepEqual(retained.value, expected, JSON.stringify(retained));
  assert.deepEqual(dedicated, retained);
  for (const result of [retained, dedicated]) {
    const answer = result.value as { value: unknown };
    assert.equal(isOperationValue('checkout.recovery', answer.value), true);
  }
  assert.equal(isOperationValue('checkout.recovery', { latestOrderRef: replacementId, state: 'refused' }), false);
  for (const field of ['originalOrderRef', 'latestOrderRef']) {
    assert.equal(isOperationValue('checkout.recovery', { ...expected.value, [field]: 'invalid' }), false, field);
  }
  assert.equal(isOperationValue('checkout.recovery', { ...expected.value, state: 'paid' }), false);

  for (const action of ['simulate', 'inspect', 'pay']) {
    assert.deepEqual(await actions['checkout.recoverySimulate']!({ token, orderRef: orderId, attemptRef: orderId, outcome: 'captured', action }, context),
      { ok: false, code: 'starter_recovery_unavailable' });
  }
});

// The signed-in client's read of its own initial checkout order's attempt, row by row, with the SQL each row issues.
test('checkout.payment inspect answers the signed-in owner only where no token or continuation admits it, and never settles', async () => {
  const id = 'abcdefab-cdef-4abc-8def-abcdefabcdef', other = 'bcdefabc-defa-4bcd-8efa-bcdefabcdefa', attemptId = 'cdefabcd-efab-4cde-8fab-cdefabcdefab';
  const at = '2001-01-01T00:00:00.000Z';
  const stored = () => ({ orderId: id, orderRef: `order_${id}`, orderNumber: 'EXAMPLE-1', clientId: id, status: 'pending_payment',
    mode: 'subscription_cycle', totalMinor: 100, currency: 'XXX', createdAt: at, cadenceDays: 30, customerEmail: null, customerName: null,
    paymentIntentId: id as string | null, paymentIntentStatus: null, subscriptionId: null, subscriptionCycleId: null as string | null,
    shippingAddressId: id, initialDeclarationId: null, initialActivationState: null, quoteSnapshot: { quote: {} }, runtimeMetadata: {},
    invoiceBuyerSnapshot: {}, recoveryRootOrderId: id, recreatedFromOrderId: null, technicallyExpired: false });
  const pending = () => ({ id: attemptId, settlementIntentId: id, orderId: id, settlementChannelKey: 'sandbox', orderStatus: 'pending_payment',
    settlementStatus: 'open', requestKey: 'request', requestFingerprint: 'fingerprint', active: true, state: 'indeterminate', dispatchedAt: at,
    methodFacts: { authorizationRef: 'opaque', unattendedChargeAuthorizedAt: at, payerAccountRef: null, methodRef: 'opaque', methodEvidenceRef: 'opaque' },
    latestObservation: null });
  let order: ReturnType<typeof stored> | null = stored(), attempt: ReturnType<typeof pending> | null = pending(), initial = true, failing = false;
  const queries: string[] = [];
  const pool = { async query(sql: string) {
    queries.push(/public\.(\w+)\(/.exec(sql)?.[1] ?? (sql.includes('initial_checkout') ? 'initial_checkout' : sql.replace(/\s+/g, ' ').trim()));
    if (failing) throw new Error('storage_unavailable');
    if (sql.includes('checkout_recovery_order_snapshot')) return { rows: [{ result: order }] };
    if (sql.includes('payment_simulator_read_attempt')) return { rows: [{ response: attempt }] };
    if (sql.includes('initial_checkout')) return { rows: [{ initial_checkout: initial }] };
    return { rows: [] };
  } } as unknown as Pool;
  const tokens = { async inspect() { return null; } } as unknown as import('../host/checkout-recovery.ts').PurchaseRecovery['tokens'];
  const secret = 'a'.repeat(64), codec = createCheckoutPaymentContinuationCodec(secret, { cookieName: sandboxRecoveryPolicy.cookieName, executionRails: sandboxRecoveryPolicy.rails })!;
  const cookieFor = (paymentAttemptId: string) => codec.issue({ journeyId: `checkout:${id}`, orderId: id, clientId: id, paymentIntentId: id,
    paymentAttemptId, executionRail: 'sandbox' }).setCookie.split(';')[0]!;
  const actions = composeSandboxRecoveryPayments(pool, {} as PostgresRoleFreeTransactionLane, tokens, { current: secret });
  const base = { config: Object.values(configurations)[0]!, commandKey: 'test-command-identity' };
  const anonymous = { ...base, actor: { customerRef: null as string | null, operatorRef: null } }, signedIn = { ...base, actor: { customerRef: id, operatorRef: null } };
  const run = async (input: Record<string, unknown>, context: typeof anonymous & { requestCookie?: string },
    operation: 'checkout.payment' | 'checkout.paymentSimulate' = 'checkout.payment') => {
    queries.length = 0;
    return { result: await actions[operation]!(input, context), queries: [...queries] };
  };
  const inspect = { action: 'inspect', orderRef: id };
  const continuationRequired = { ok: false, code: 'starter_continuation_required' };
  const owned = { ok: true, value: { orderRef: id, attemptRef: attemptId, state: 'indeterminate', paymentBlocked: false, readerAuthority: 'customer' } };
  // A token takes the token path, which refuses an unknown token before any storage read.
  assert.deepEqual(await run({ ...inspect, token: 'rcv_opaque' }, signedIn), { result: continuationRequired, queries: [] });
  // A continuation bound to the current attempt answers what it answers without the session, with no marker.
  const cookie = cookieFor(attemptId);
  const bound = await run(inspect, { ...signedIn, requestCookie: cookie });
  assert.deepEqual(bound, await run(inspect, { ...anonymous, requestCookie: cookie }));
  const boundValue = (bound.result.ok ? bound.result.value : {}) as Record<string, unknown>;
  assert.ok(!('readerAuthority' in boundValue) && 'canTokenPay' in boundValue, JSON.stringify(bound.result));
  // No session, no continuation: refused before any storage read.
  assert.deepEqual(await run(inspect, anonymous), { result: continuationRequired, queries: [] });
  // Exactly the narrow answer, after the order, initial-order and attempt reads; no attempt yet answers nulls.
  assert.deepEqual(await run(inspect, signedIn), { result: owned,
    queries: ['commerce_checkout_recovery_order_snapshot', 'initial_checkout', 'payment_simulator_read_attempt'] });
  attempt = null;
  assert.deepEqual((await run(inspect, signedIn)).result, { ok: true, value: { ...owned.value, attemptRef: null, state: null } });
  attempt = pending();
  // Another client, an unknown order, a non-initial order, a subscription cycle, no payment intent or a storage failure
  // answer what that caller gets without a session, so a non-owner cannot tell an existing order from an unknown one.
  const refusals: Array<() => void> = [() => { order = { ...stored(), clientId: other }; }, () => { order = null; },
    () => { order = stored(); initial = false; }, () => { initial = true; order = { ...stored(), subscriptionCycleId: other }; },
    () => { order = { ...stored(), paymentIntentId: null }; }, () => { order = stored(); failing = true; }];
  for (const arrange of refusals) {
    arrange();
    assert.deepEqual((await run(inspect, signedIn)).result, continuationRequired);
    assert.deepEqual((await run(inspect, signedIn)).result, (await run(inspect, anonymous)).result);
  }
  failing = false;
  // A settle on the session alone issues no SQL at all.
  for (const [operation, input] of [['checkout.payment', { action: 'simulate', orderRef: id, attemptRef: attemptId, outcome: 'captured' }],
    ['checkout.paymentSimulate', { orderRef: id, attemptRef: attemptId, outcome: 'captured' }]] as const)
    assert.deepEqual(await run(input, signedIn, operation), { result: continuationRequired, queries: [] });
  // With a continuation naming an earlier attempt, the same reads as without the session, and no observation or ingress.
  const stale = cookieFor(other);
  for (const context of [signedIn, anonymous]) {
    const settled = await run({ orderRef: id, attemptRef: attemptId, outcome: 'captured' }, { ...context, requestCookie: stale }, 'checkout.paymentSimulate');
    assert.deepEqual(settled, { result: continuationRequired, queries: ['commerce_checkout_recovery_order_snapshot', 'payment_simulator_read_attempt'] });
    assert.ok(!settled.queries.some(sql => /observation|payment_truth|settlement_intents/.test(sql)), settled.queries.join());
  }
  // The same stale continuation on a read falls back to the owner's read.
  assert.deepEqual((await run(inspect, { ...signedIn, requestCookie: stale })).result, owned);
  assert.deepEqual((await run(inspect, { ...anonymous, requestCookie: stale })).result, continuationRequired);
  // A continuation refused for its order keeps its own refusal on a read with the session.
  order = { ...stored(), subscriptionCycleId: other };
  assert.deepEqual((await run(inspect, { ...signedIn, requestCookie: cookie })).result, { ok: false, code: 'starter_recovery_unavailable' });
});

test('the payment-status view reads the signed-in owner answer first and offers it no control', async () => {
  const source = await readFile(new URL('../shared/checkout-flow.ts', import.meta.url), 'utf8');
  const view = source.slice(source.indexOf('const renderExecution ='), source.indexOf('const refuseRead ='));
  const start = view.indexOf("if (value?.readerAuthority === 'customer') {"), blocked = view.indexOf('if (value?.paymentBlocked === true)');
  // First statement: a blocked owner answer is no payment answer (the form), never the blocked view of a continuation.
  assert.match(view, /keep: boolean\): RereadAnswer \| null => \{\s*(?:\/\/[^\n]*\n\s*)*if \(value\?\.readerAuthority === 'customer'\) \{/);
  assert.ok(start > 0 && start < blocked);
  const branch = view.slice(start, blocked);
  assert.match(branch, /value\.paymentBlocked === false && typeof attemptRef === 'string' \? pendingAttempt\(/);
  assert.match(branch, /if \(!answer\) return null;/);
  assert.doesNotMatch(branch, /formAction|freshPay|buyerLinkAction|simulateAction/);
  assert.match(branch, /actions: \[\] \}/);
});

test('a continuation view with sandbox controls followed by the owner answer for the same attempt re-renders without a control', async t => {
  // A minimal document: nodes track their parent, so the page's keep check sees the shown view.
  class FakeNode {
    readonly attributes = new Map<string, string>();
    readonly children: FakeNode[] = [];
    parentNode: FakeNode | null = null;
    className = ''; disabled = false; textContent = ''; isConnected = true;
    readonly tag: string;
    constructor(tag: string) { this.tag = tag; }
    setAttribute(name: string, value: string) { this.attributes.set(name, value); }
    getAttribute(name: string) { return this.attributes.get(name) ?? null; }
    removeAttribute(name: string) { this.attributes.delete(name); }
    hasAttribute(name: string) { return this.attributes.has(name); }
    appendChild(child: FakeNode) { child.parentNode = this; this.children.push(child); return child; }
    replaceChildren(...nodes: FakeNode[]) { for (const child of this.children.splice(0)) child.parentNode = null; for (const node of nodes) this.appendChild(node); }
    addEventListener() {}
    removeEventListener() {}
    all(): FakeNode[] { return [this, ...this.children.flatMap(child => child.all())]; }
  }
  const orderRef = '00000000-0000-4000-8000-0000000000a1', attemptRef = '00000000-0000-4000-8000-0000000000a2';
  const bound = { orderRef, attemptRef, state: 'indeterminate', methodKey: 'primary', paymentBlocked: false };
  const owner = { orderRef, attemptRef, state: 'indeterminate', paymentBlocked: false, readerAuthority: 'customer' };
  const answers: unknown[] = [bound, owner];
  const loop: Array<() => void> = [];
  const globals: Array<[string, unknown]> = [
    ['document', { createElement: (tag: string) => new FakeNode(tag), createTextNode: (text: string) => Object.assign(new FakeNode('#text'), { textContent: text }),
      visibilityState: 'visible', addEventListener() {}, removeEventListener() {} }],
    ['window', { setTimeout: (callback: () => void) => loop.push(callback), clearTimeout() {}, addEventListener() {}, removeEventListener() {} }],
    ['Node', FakeNode],
    // The signed-in customer's order, remembered without a token: its order read is the authority for the order.
    ['sessionStorage', { getItem: (key: string) => key === 'neutral-store:purchase:v2:unit-owner-view' ? JSON.stringify({ orderRef }) : null,
      setItem() {}, removeItem() {} }],
    ['fetch', async (url: string) => Response.json({ ok: true, value: String(url).endsWith('/checkout.read')
      ? { orderRef, status: 'pending_payment' } : answers.shift() })],
  ];
  // After hooks run in order: the page is disposed while the fake globals are still in place.
  const disposers: Array<() => void> = [];
  t.after(() => { for (const dispose of disposers) dispose(); });
  for (const [name, value] of globals) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, value });
    t.after(() => { if (previous) Object.defineProperty(globalThis, name, previous); else Reflect.deleteProperty(globalThis, name); });
  }
  const { completionPage } = await import('../client/pages/checkout.ts');
  const page = completionPage({ t: (key: string) => key, locale: 'en', config: { id: 'unit-owner-view' },
    onDispose: (callback: () => void) => { disposers.push(callback); } } as never) as unknown as FakeNode;
  const controls = () => page.all().filter(node => node.hasAttribute('data-starter-sandbox-outcome')).length;
  const settled = async () => { for (let turn = 0; turn < 20; turn++) await new Promise(resolve => setImmediate(resolve)); };
  // The first load reads the attempt through the continuation: its four sandbox controls are shown and the loop is armed.
  await settled();
  assert.equal(controls(), 4);
  assert.equal(loop.length, 1);
  // The continuation lapsed: the next loop reading names the same order, attempt and state with the owner's authority.
  loop.shift()!();
  await settled();
  assert.equal(answers.length, 0, 'the loop reading made its payment read');
  assert.equal(controls(), 0, 'no sandbox control survives the owner answer');
  assert.equal(page.all().filter(node => node.tag === 'form').length, 0);
  // The owner view still waits for the attempt, so the loop keeps reading.
  assert.equal(loop.length, 1);
});

test('checkout.recovery action pay returns starter_recovery_paid for fulfillment_pending and fulfilled orders', async () => {
  for (const status of ['fulfillment_pending', 'fulfilled'] as const) {
    const snapshot = {
      orderId, orderRef: `order_${orderId}`, orderNumber: 'EXAMPLE-1', clientId: orderId,
      status, mode: 'one_time_order', totalMinor: 100, currency: 'XXX', createdAt: '2030-01-01T00:00:00Z',
      cadenceDays: null, customerEmail: null, customerName: null, paymentIntentId: null, paymentIntentStatus: 'succeeded',
      subscriptionId: null, subscriptionCycleId: null, shippingAddressId: orderId, initialDeclarationId: null,
      initialActivationState: null, quoteSnapshot: { quote: {} }, runtimeMetadata: {}, invoiceBuyerSnapshot: {},
      recoveryRootOrderId: orderId, recreatedFromOrderId: null, technicallyExpired: false,
    };
    const pool = {
      async query(sql: string) {
        if (sql.includes('checkout_recovery_latest_order_snapshot') || sql.includes('checkout_recovery_order_snapshot')) {
          return { rows: [{ result: snapshot }] };
        }
        if (sql.includes('commerce_order_draft_receipts')) return { rows: [{ governed: false, quote_matches: true }] };
        throw new Error(`unexpected statement: ${sql}`);
      },
    } as unknown as Pool;
    const tokens = {
      async inspect() { return { orderId, clientId: orderId, tokenState: 'order_not_recoverable' }; },
    } as unknown as import('../host/checkout-recovery.ts').PurchaseRecovery['tokens'];
    const context = { config: Object.values(configurations)[0]!, commandKey: 'test-command-identity', actor: { customerRef: null, operatorRef: null } };
    const request = { token: `rcv_${'a'.repeat(43)}`, action: 'pay' };
    for (const sandboxWrites of [false, true]) {
      const action = composeExpiredRecovery(pool, {} as never, tokens, undefined, { sandboxWrites })['checkout.recovery']!;
      assert.deepEqual(await action(request, context), { ok: false, code: 'starter_recovery_paid' });
    }
  }
});

test('expired keyed selections require proof of non-settlement before a new review, with no draft writes', async () => {
  for (const state of ['refused', 'indeterminate', 'captured']) {
    const { pool, tokens } = recoveryStore(() => ({ status: 'expired', technicallyExpired: true,
      createdAt: new Date().toISOString(), quoteSnapshot: { quote: { context: { purchaseSelection: { lines: [] } } } } }),
    () => 'order_not_recoverable');
    const read = pool.query.bind(pool);
    const db = { async query(sql: string) {
      if (sql.includes('FROM public.commerce_settlement_intents')) return { rows: [{ id: orderId, status: 'failed',
        channel_key: 'sandbox', amount_minor: 100, currency_code: 'XXX' }] };
      if (sql.includes('payment_simulator_read_attempt')) return { rows: [{ result: { state, latestObservation: { outcome: state } } }] };
      return read(sql);
    } } as unknown as Pool;
    const run = composeExpiredRecovery(db, {} as never, tokens)['checkout.recovery']!;
    for (const action of ['inspect', 'pay']) {
      const result = await run({ action, token: recoveryToken }, recoveryContext());
      if (state === 'refused' && action === 'inspect') {
        assert.ok(result.ok);
        assert.equal((result.value as { terminalStatus: string }).terminalStatus, 'order_changed');
      } else assert.deepEqual(result, { ok: false, code: 'starter_recovery_' +
        (state === 'refused' ? 'order_changed' : state === 'captured' && action === 'pay' ? 'paid' : 'payment_unresolved') });
    }
  }
});
