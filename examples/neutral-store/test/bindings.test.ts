import { test } from 'node:test';
import { savedAddressValidation } from '../owned/acquisition-policy.ts';
import assert from 'node:assert/strict';
import pg from 'pg';
import type { ZodType } from 'zod';
import { commerceQuoteV2Schema } from '@openlup/platform/pricing';
import { createFixtureBindings } from '@openlup/platform/storefront/testing';
import { market } from '../owned/market.config.ts';
import { configurations } from '../owned/store.config.ts';
import { selectDemoConfiguration } from './fixtures/demo-store.ts';
import { assertConfig, type StoreConfig } from '../shared/config.ts';
import * as accountSchemas from '../shared/account-operation-schemas.ts';
import * as operatorSchemas from '../shared/operator-operation-schemas.ts';
import * as intakeSchemas from '../shared/intake-operation-schemas.ts';
import * as catalogueSchemas from '../shared/operator-catalogue-operation-schemas.ts';
import { buildDemoSeed } from '../owned/demo-seed.ts';
import { checkedRequesterKey, dispatchAction, customerOperations, pendingBindings, prepareActionSuccess, prepareWireRefusal, requesterKeyFor, type ActionContext } from '../host/bindings.ts';
import { readStarterDiagnostic } from '../shared/refusals.ts';
import { env } from 'node:process';
import { applyFixtureLiveStock, fixtureActions } from '../host/fixture-actions.ts';
import { buildSsrThemeStyle, createApplication } from '../host/server.ts';
import { nativeUnitPrice } from '../client/live-quote.ts';
import { once } from 'node:events';
import { request as httpRequest } from 'node:http';
import { createHash } from 'node:crypto';
import { composeNativeBindings, resolveOwnedPaymentComposition, resolveOwnedStockCountAuthority } from '../host/native-composition.ts';
import { buildProduct, productDraftSummary, readProductForm } from '../host/catalogue-form.ts';
import { starterCatalogue } from '../host/editor-catalogue.ts';
import { composeCatalogueStorefront } from '../host/catalogue-storefront.ts';
import { createManualReturnStockBinding } from '../host/return-stock.ts';
import { composeAdminPortalActions } from '../host/admin-composition.ts';
import { createSessions } from '../host/sessions.ts';
import { composeOperatorCapabilities } from '../host/operator-composition.ts';
import { composeE4Capabilities, composePortalCapabilities } from '../host/e4-composition.ts';
import { composeOperatorRecovery } from '../host/operator-recovery.ts';
import type { IncomingMessage } from 'node:http';
import { isOperation, operations, type ActionInput, type ActionResult, type ManagedOperation } from '../shared/api.ts';
import { isRecord } from '../shared/offer.ts';
import { uncertainAction } from '../shared/transport.ts';
import { operationLimits } from '../shared/limits.ts';
import { acquisitionAddresses } from '../owned/acquisition-addresses.ts';
import { sandboxRecoveryPolicy } from '../owned/acquisition-policy.ts';
import { managedOperations, operationTypes, purchaseSelectionInputs, type OperationInput, type TypedOperation } from '../shared/operation-types.ts';

const context: ActionContext = {
  commandKey: 'test-command-123456', actor: { customerRef: null, operatorRef: null }, config: selectDemoConfiguration(),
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

const legacyCataloguePage = async (): Promise<{ protocol: 'legacy'; products: []; nextCursor: null }> =>
  ({ protocol: 'legacy', products: [], nextCursor: null });

test('mapped action inputs pass the database composition’s request checks', async t => {
  const requestConfig = { ...config, purchase: { ...config.purchase, responseFloorMs: 0 } };
  const statements: string[] = [];
  let detailLines: 'failed' | 'empty' | 'partial' | 'missing-split' | 'present' | undefined;
  let detailShape: 'v1' | 'repeated' | 'v2' = 'v1';
  let admitSubscription = false;
  let methods: unknown = [];
  let stopAt: string | undefined;
  const reachedLane = new Error('test reached the installed lane');
  const settings = { inventory_renewal_protection: config.inventory.renewalProtection,
    checkout_recovery_reminders: config.checkoutRecoveryReminders };
  async function query(sql: string, values?: unknown[]) {
    statements.push(sql);
    if (detailLines) {
      const owned = (rows: unknown[]) => ({ rows: rows.map(row => ({ row })) });
      const unit = { amountMinor: 100, currency: 'USD' }, zero = { ...unit, amountMinor: 0 };
      const total = { ...unit, amountMinor: 300 };
      const selection = [{ lineKey: 'a', sku: 'A', quantity: 2, mode: 'subscription' },
        { lineKey: 'b', sku: detailShape === 'v1' ? 'B' : 'A', quantity: 1, mode: 'one_time' }];
      const metadata = { quoteSnapshot: { quote: { subtotalGross: total, totalGross: total, discountTotalGross: zero, taxTotal: zero,
        context: detailShape === 'v2' ? { purchaseSelection: { schemaVersion: 2, lines: selection } } : {},
        lines: selection.map(({ sku, quantity }) => ({ sku, quantity, unitPriceGross: unit,
          lineSubtotalGross: { ...unit, amountMinor: quantity * 100 }, tax: { vatRateBps: 0 } })) } } };
      if (sql.includes('FROM owned_orders o')) return owned([{ id: reference, status: 'paid',
        created_at: '2026-10-10T00:00:00Z', currency_code: 'USD', total_amount_minor: 300, metadata }]);
      if (sql.includes('FROM public.commerce_order_items item')) {
        if (detailLines === 'failed') throw new Error('incomplete read');
        const sources = detailLines === 'empty' ? [] : detailLines === 'partial' ? [1, 1]
          : detailLines === 'missing-split' ? [1, 2] : [1, 1, 2];
        return owned(sources.map((source, i) => ({ id: String(i + 1), metadata, source_line_ordinal: source,
          quantity: 1, catalog_unit_amount_minor: 100, catalog_line_amount_minor: 100,
          promotion_discount_allocated_minor: 0, line_amount_minor: 100 })));
      }
      if (sql.includes('SELECT shipment.id,shipment.order_id')) return owned([{ id: 'a' }, { id: 'b' }]);
      if (sql.includes('FROM public.shipment_external_refs')) return owned(['a','b'].map(id =>
        ({ order_id: reference, fulfillment_order_id: id, provider_tracking_id: 'track-' + id })));
      if (sql.includes('subscription_purchase_group_links')) return { rows: [{ pending: false, groups: [{ cadenceDays: 28, status: 'pending' },
        { cadenceDays: 56, status: 'refund_required' }] }] };
    }
    if (sql.includes('subscription_command_apply(') && values?.[4] === 'pause') {
      assert.equal((values[5] as { pausePreset: unknown }).pausePreset, '2_weeks');
    }
    if (sql.includes('oms_control_resolve_operator') || sql.includes('WHERE orders.id = $1')
      || sql.includes('FROM public.catalog_bundles')) return { rows: [] };
    if (stopAt && sql.includes(stopAt)) throw reachedLane;
    if (sql.includes('AS as_of')) return { rows: [{ as_of: new Date().toISOString() }] };
    if (sql.includes('rolsuper, rolbypassrls')) return { rows: [{ login: 'starter_runtime', role: 'starter_runtime', rolsuper: false, rolbypassrls: false, rolcreaterole: false, rolcreatedb: false, rolreplication: false, is_db_owner: false }] };
    if (sql.includes('AS checkout_ledger')) return { rows: [{ present: true, executable: true }] };
    if (sql.includes('FROM public.commerce_settings')) return { rows: [{ value_text: JSON.stringify(settings[values?.[0] as keyof typeof settings]) }] };
    if (sql.includes('invoicing_capture_duty_with_buyer')) return { rows: [{ ready: true }] };
    if (sql.includes('pg_has_role')) return { rows: [{ allowed: true }] };
    if (sql.includes('customer_identity_challenge_issue')) return { rows: [{ result: { deliverable: false } }] };
    if (sql.includes('SELECT s.id FROM public.subscriptions')) return { rows: admitSubscription ? [{ id: reference }] : [] };
    if (sql.includes('SELECT template_version FROM public.subscriptions')) return { rows: [{ template_version: 1 }] };
    if (sql.includes('SELECT status FROM public.subscriptions')) return { rows: [{ status: 'active' }] };
    if (sql.includes('AS payment_blocker')) return { rows: [{ isolation: 'read committed', payment_blocker: null }] };
    if (sql.includes('subscription_command_apply(')) {
      return { rows: [{ response: { status: 'applied', subscriptionId: reference, subscriptionStatus: 'paused', eventId: reference,
        commandFingerprint: 'a'.repeat(64), templateVersion: 1 } }] };
    }
    if (sql.includes('SELECT command_fingerprint')) return { rows: [{ command_fingerprint: 'a'.repeat(64) }] };
    if (sql.includes('pg_try_advisory_lock')) return { rows: [{ acquired: true }] };
    if (sql.includes('pg_advisory_unlock')) return { rows: [{ released: true }] };
    if (sql.includes('customer_payment_method_refs_list')) return { rows: [{ methods }] };
    if (sql.includes('subscription_method_health_read(s.id) AS health')) return { rows: [{ id: reference, eligible: true, health: {
      payment_method_ref_id: reference, provider_method_ref: 'original', provider_customer_ref: 'customer',
      provider_kind: 'fixture', method_kind: 'card', consent_snapshot: {},
    } }] };
    if (sql.includes('payment_method_setup_resolve_owner')) return { rows: [{ response: {
      clientId: reference, subscriptionId: reference, providerCustomerRef: 'customer',
    } }] };
    if (sql.includes('payment_provider_event_ingest')) return { rows: [{ response: { paymentEvent: {
      id: reference, paymentIntentId: null, paymentAttemptId: null, replayed: true, occurredAt: '2026-01-01T00:00:00Z',
    } } }] };
    if (sql.includes('payment_control_mark_setup_event_processed')) return { rows: [{ response: { setupEventProcessed: { updated: false } } }] };
    if (sql.includes('customer_billing_profiles_read')) return { rows: [{ value: [] }] };
    if (sql.includes('subscription_cancel_feedback') && sql.includes('AS ready')) return { rows: [{ ready: true }] };
    if (sql.includes("r.result->>'eventId'")) return { rows: [{ event_id: reference }] };
    return { rows: [] };
  }
  t.mock.method(pg.Pool.prototype, 'query', query);
  t.mock.method(pg.Pool.prototype, 'connect', async () => {
    statements.push('connect');
    if (stopAt === 'connect') throw reachedLane;
    return { query, release() {} };
  });
  const bindings = await composeNativeBindings('postgresql://unused.invalid/none', { secureCookies: false, originFor: () => null }, requestConfig);
  try {
    assert.equal(bindings.actions['account.cart'], undefined);
    const enabled = { ...requestConfig, offer: { ...requestConfig.offer, savedCartDays: 7 } };
    const pool = new pg.Pool({ connectionString: 'postgresql://unused.invalid/none' });
    const withCart = await composeNativeBindings('postgresql://unused.invalid/none', { secureCookies: false, originFor: () => null },
      enabled, undefined, undefined, { savedCartPool: pool });
    try {
      assert.equal(typeof withCart.actions['account.cart'], 'function');
      assert.deepEqual(await dispatchAction(withCart, 'account.cart', { action: 'read' }, context),
        { ok: false, code: 'customer_session_required' });
    } finally { await withCart.close(); }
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
    await t.test('order lines must load and tracking stays with the correct parcel', async t => {
      t.after(() => { detailLines = undefined; });
      const customer = { ...context, actor: { principalRef: reference, customerRef: reference, operatorRef: null } };
      const read = () => dispatchAction(bindings, 'account.orderDetail', { orderRef: reference }, customer);
      for (detailShape of ['v1', 'repeated', 'v2'] as const) {
        for (const result of ['failed', 'empty', 'partial', 'missing-split'] as const) {
          detailLines = result;
          assert.deepEqual(await read(), { ok: false, code: 'starter_order_lines_unavailable' }, result);
        }
        detailLines = 'present';
        assert.partialDeepStrictEqual(await read(), { ok: true, value: { order: {
          parcels: [{ fulfillmentOrderId: 'a', trackingNumber: 'track-a' }, { fulfillmentOrderId: 'b', trackingNumber: 'track-b' }],
          fulfillment: { fulfillmentOrderId: 'b', trackingNumber: 'track-b' },
          groups: [{ cadenceDays: 28, status: 'pending' }, { cadenceDays: 56, status: 'refund_required' }],
        } } });
      }
    });
    await t.test('only hosted collection can offer replacement and a late registration cannot upsert a saved card', async () => {
      const customer = { ...context, actor: { principalRef: reference, customerRef: reference, operatorRef: null } };
      let handoff: unknown = { kind: 'redirect', url: 'https://collect.example.test/start' };
      const receivedAt = '2026-01-01T00:00:00Z';
      const adapter = { accountScope: { mode: 'test', accountRef: 'merchant' },
        capabilities: { providerKind: 'fixture', unattended: 'supported', readback: 'supported' },
        methodPort: { setupMethod: async () => ({ kind: 'ready', setupRef: 'setup', handoff, replayed: false }) },
        verifyPort: { verifyAndNormalize: async () => ({
          provider: 'fixture', providerEventId: 'earlier-setup', fingerprint: 'b'.repeat(64), providerOccurredAt: receivedAt,
          kind: 'method', outcome: 'registered', methodRef: 'original', setupRef: 'earlier', intentRef: null,
          reusableMethod: { providerCustomerRef: 'customer', providerMethodRef: 'original', methodKind: 'card', status: 'active' },
        }) },
      } as never;
      const host = await composeNativeBindings('postgresql://unused.invalid/none', { secureCookies: false, originFor: () => null },
        requestConfig, undefined, undefined, { paymentAdapter: adapter, paymentRailMode: 'test', cardSetup: {
          adapter, redirectOrigin: 'https://collect.example.test', read: async () => ({ status: 'pending' }),
        } });
      try {
        const input = { subscriptionId: reference, methodId: reference, requestId: reference };
        const run = () => dispatchAction(host, 'account.paymentMethodSetup', { ...input, phase: 'start' }, customer);
        assert.deepEqual(await run(), { ok: true, value: { status: 'ready', setupUrl: 'https://collect.example.test/start' } });
        for (handoff of [{ kind: 'redirect', url: 'https://other.example.test/start' }, { kind: 'client-confirmed', payload: 'transient' }]) {
          assert.deepEqual(await run(), { ok: true, value: { status: 'unavailable' } });
        }
        assert.deepEqual(await dispatchAction(host, 'account.paymentMethodSetup', { ...input, phase: 'confirm' }, customer),
          { ok: true, value: { status: 'pending' } });
        statements.length = 0;
        const result = await host.paymentWebhook!.receive({ rawBody: Buffer.from('{}'), headers: {}, receivedAt });
        assert.equal(result.status, 200);
        assert.ok(statements.some(sql => sql.includes('payment_control_mark_setup_event_processed')));
        assert.ok(!statements.some(sql => sql.includes('payment_method_ref_')));
      } finally { await host.close(); }
    });
    await t.test('saved methods expose only known details and a purchase rail cannot set up a replacement', async () => {
      const customer = { ...context, actor: { principalRef: reference, customerRef: reference, operatorRef: null } };
      const rail = await composeNativeBindings('postgresql://unused.invalid/none', { secureCookies: false, originFor: () => null },
        requestConfig, undefined, undefined, { paymentRail: { provider: 'offline', mode: 'test' } as never });
      try {
        for (const host of [bindings, rail]) {
          statements.length = 0;
          assert.deepEqual(await dispatchAction(host, 'account.paymentMethodSetup', {}, customer),
            { ok: true, value: { status: 'unconfigured', reasonCode: 'native_prepared_attempt_store_unsupported' } });
          assert.deepEqual(statements, []);
        }
        const read = () => dispatchAction(rail, 'account.paymentMethods', {}, customer);
        assert.deepEqual(await read(), { ok: true, value: { methods: [], setupAvailable: false } });
        methods = [
          { id: 'one', method_kind: 'wallet', metadata: {} },
          { id: 'expiry', method_kind: 'card', expires_at: '2032-03-31T23:59:59Z' },
          { id: 'two', method_kind: 'card', metadata: { brand: 'Visa', last4: '1234', expMonth: 7, expYear: 2031 } },
          { id: 'three', method_kind: 'card', metadata: { last4: 'abcd', expMonth: 2.5, expYear: 99 } },
        ];
        const result = await read();
        assert.deepEqual(result, { ok: true, value: { methods: [
          { id: 'one', brand: 'wallet', last4: null, expMonth: null, expYear: null, isDefault: null },
          { id: 'expiry', brand: 'card', last4: null, expMonth: 3, expYear: 2032, isDefault: null },
          { id: 'two', brand: 'Visa', last4: '1234', expMonth: 7, expYear: 2031, isDefault: null },
          { id: 'three', brand: 'card', last4: null, expMonth: null, expYear: null, isDefault: null },
        ], setupAvailable: false } });
        assert.ok(result.ok && accountSchemas.paymentMethodsResult.safeParse(result.value).success);
        for (const invalid of [null, [{}]]) {
          methods = invalid;
          assert.deepEqual(await read(), { ok: false, code: 'starter_payment_methods_unavailable' });
        }
      } finally {
        methods = [];
        await rail.close();
      }
    });
    await t.test('account requests keep legacy refusals before mutation or retained-state queries', async () => {
      const actor = { principalRef: reference, customerRef: reference, operatorRef: null };
      const care = { subscriptionRef: reference };
      const noReturns = { ...requestConfig, returns: { ...requestConfig.returns, reasons: [] } };
      const cases: ReadonlyArray<readonly [ManagedOperation, ActionInput, string, StoreConfig?]> = [
        ['account.read', { saveOfferFor: 'fixture-only-subscription' }, 'starter_input_invalid'],
        ['account.orders', { orderRef: null, orderId: null }, 'starter_input_invalid'],
        ['account.consent', { purpose: 'unsupported', granted: true }, 'host_binding_required'],
        ['account.billing', { action: 'read', label: null }, 'starter_input_invalid'],
        ['account.addresses', { action: 'delete', addressId: false }, 'starter_input_invalid'],
        ['account.defaults', { checkoutKind: false }, 'starter_input_invalid'],
        ['account.paymentPreference', { action: 'read', scope: 'any' }, 'starter_input_invalid'],
        ['account.deliveryPreference', { action: 'save', scope: 'any', deliveryKind: 'parcel-locker' }, 'starter_input_invalid'],
        ['account.profile', { idempotencyKey: context.commandKey }, 'starter_input_invalid'],
        ['account.invoiceCorrection', { invoiceId: reference, idempotencyKey: context.commandKey }, 'starter_input_invalid'],
        ['account.invoice', { orderRef: reference, documentRef: null }, 'starter_input_invalid'],
        ['subscription.savedAddress', { ...care, savedAddressId: false }, 'starter_input_invalid'],
        ['subscription.address', { ...care, countryCode: 'wrong' }, 'starter_input_invalid'],
        ['subscription.command', { ...care, action: 'cancel', request: null }, 'starter_input_invalid'],
        ['subscription.preview', { request: { subscriptionId: null } }, 'starter_input_invalid'],
        ['subscription.catalog', { ...care, mode: 'classic', optIn: null }, 'starter_input_invalid'],
        ['subscription.cancelDirect', { ...care, action: 'cancel' }, 'starter_input_invalid'],
        ['subscription.cancelFeedback', { ...care, cancelCommandKey: context.commandKey, reasonCode: false }, 'starter_cancel_feedback_invalid_reason'],
        ['subscription.acceptSaveOffer', { ...care, generation: 'a'.repeat(64), kind: 'pause', pausePreset: 'indefinite',
          duration: { unit: 'indefinite', value: 1 } }, 'starter_input_invalid'],
        ['return.request', { lines: [{ forged: true }] }, 'starter_input_invalid', noReturns],
        ['return.request', { lines: [{ orderItemId: false }] }, 'starter_return_unavailable', noReturns],
        ['return.request', { lines: [{ orderItemId: false }] }, 'starter_input_invalid'],
        ['storefront.catalogue', { unexpected: true }, 'starter_input_invalid'],
      ];
      for (const [operation, input, code, selected = requestConfig] of cases) {
        statements.length = 0;
        const result = await dispatchAction(bindings, operation, input, { ...context, actor, config: selected });
        assert.partialDeepStrictEqual(result, { ok: false, code }, operation);
        assert.deepEqual(statements, [], operation);
      }
      for (const input of [{ ...care, action: 'order_now', confirmedChargeTiming: false },
        { ...care, action: 'set_pause_resume_date', mode: 'extend', pausePreset: '2_weeks' }]) {
        const result = await dispatchAction(bindings, 'subscription.command', input, { ...context, actor });
        assert.deepEqual(result, { ok: false, code: 'starter_subscription_not_found' });
      }
      const result = await dispatchAction(bindings, 'subscription.preview',
        { request: { subscriptionId: reference, action: 'update_portion' } }, { ...context, actor });
      assert.deepEqual(result, { ok: false, code: 'subscription_command_forbidden', status: 403 });
    });
    await t.test('every binding-checked input fences its installed lane', async t => {
      admitSubscription = true;
      t.after(() => { admitSubscription = false; });
      const actor = { principalRef: reference, customerRef: reference, operatorRef: reference, sessionToken: challenge,
        requestOrigin: 'http://127.0.0.1', requesterKey: 'a'.repeat(64) };
      const care = { subscriptionRef: reference };
      const pause = { ...care, action: 'pause', pausePreset: '2_weeks' };
      const pauseBody = { ...pause, pausePreset: ['2_weeks'] };
      const pool = new pg.Pool({ connectionString: 'postgresql://unused.invalid/none' });
      t.after(() => pool.end());
      const actions = { ...bindings.actions, ...composeE4Capabilities(pool, async () => true),
        ...composePortalCapabilities(pool, async () => true), ...composeOperatorRecovery(pool),
        ...composeOperatorCapabilities({ executor: { query },
        connectionString: 'postgresql://unused.invalid/none', publication: { async run(work) {
          statements.push('publication');
          return work({ query });
        }, async close() {} }, asOperator: (_actor, work) => work({ query }) }).actions,
        'storefront.catalogue': composeCatalogueStorefront({ async run(work) {
          statements.push('catalogue');
          return work({ query });
        } }, legacyCataloguePage).action };
      const withExtra = (gate: ZodType, admitted: ActionInput, lane = 'connect') =>
        ({ gate, admitted, body: { ...admitted, unexpected: true }, lane });
      const confirmed = { orderRef: reference, confirmed: true, reason: 'operator request' };
      const parcel = { shipmentRef: reference, confirmed: true };
      const reviewGrant = `review-grant:${reference}`;
      const partner = { company: 'Example', country: 'ZZ', firstName: 'Alex', lastName: 'Example', email: contact };
      const transition = { id: 'case', expectedVersion: 1, status: 'contacted' };
      const { local } = savedAddressValidation(config.market.country);
      const postalCode = ['AB1234', '12345', '00-950', 'SW1A 1AA', '1234 AB'].find(value => local.isValidPostalCode(local.normalizePostalCode(value)));
      const rows = {
        'account.read': withExtra(accountSchemas.nativeAccountReadInput, {}),
        'account.orders': { gate: accountSchemas.accountOrdersInput, admitted: {}, body: { orderRef: false }, lane: 'FROM owned_orders' },
        'account.orderDetail': withExtra(accountSchemas.orderDetailInput, { orderRef: reference }, 'FROM owned_orders'),
        'account.paymentMethods': withExtra(accountSchemas.paymentMethodsInput, {}, 'customer_payment_method_refs_list'),
        'account.deliveryAlignmentConfirm': withExtra(accountSchemas.deliveryAlignmentConfirmInput,
          { subscriptionRef: reference, shipmentRef: reference, deliveredConfirmed: true }, 'FROM public.fulfillment_shipments'),
        'account.consent': { gate: accountSchemas.consentInput, admitted: {}, body: { purpose: false }, lane: 'connect', refusal: 'host_binding_required' },
        'account.billing': withExtra(accountSchemas.billingInput, { action: 'delete', profileId: reference }, 'customer_billing_profile_delete'),
        // A store whose policy accepts none of these postal codes deletes an address instead.
        'account.addresses': postalCode === undefined
          ? withExtra(accountSchemas.addressesInput, { action: 'delete', addressId: reference }, 'customer_saved_address')
          : withExtra(accountSchemas.addressesInput, { action: 'upsert', kind: 'shipping', line1: 'Example', city: 'Example', postalCode }, 'customer_saved_address_upsert_atomic'),
        'account.defaults': withExtra(accountSchemas.defaultsInput, { checkoutKind: 'one_time' }, 'customer_default_address_hints'),
        'account.paymentPreference': withExtra(accountSchemas.paymentPreferenceInput, { action: 'read' }, 'customer_preferences_read'),
        'account.deliveryPreference': withExtra(accountSchemas.deliveryPreferenceInput, { action: 'read' }, 'customer_preferences_read'),
        'account.profile': withExtra(accountSchemas.profileInput, { firstName: 'Example' }, 'customer_account_profile_update'),
        'account.invoiceCorrection': withExtra(accountSchemas.invoiceCorrectionInput, { invoiceId: reference, reason: 'Correct the invoice' },
          'connect'),
        'account.invoice': { gate: accountSchemas.invoiceInput, admitted: { orderRef: reference }, body: { orderRef: false }, lane: 'AS documents' },
        'subscription.savedAddress': withExtra(accountSchemas.savedAddressInput, { ...care, savedAddressId: reference }, 'subscription_select_saved_shipping_address'),
        'subscription.address': withExtra(accountSchemas.destinationInput, { ...care, recipientName: 'Example', phone: '12345', line1: 'Example',
          city: 'Example', postalCode: '12345', countryCode: config.market.country }, 'subscription_change_shipping_destination'),
        'subscription.command': { gate: accountSchemas.lifecycleInput, admitted: pause, body: pauseBody, lane: 'subscription_command_apply(' },
        'subscription.preview': withExtra(accountSchemas.editorEnvelope, { request: { subscriptionId: reference, action: 'update_plan_length', planDays: 14 } }),
        'subscription.catalog': withExtra(accountSchemas.editorCatalogueInput, { ...care, mode: 'classic' }),
        'subscription.cancelDirect': withExtra(accountSchemas.cancelDirectInput, care, 'subscription_command_apply('),
        'subscription.cancelFeedback': withExtra(accountSchemas.feedbackEnvelope, { ...care, cancelCommandKey: context.commandKey, reasonCode: 'other' },
          'subscription_cancel_feedback_submit('),
        'subscription.acceptSaveOffer': withExtra(accountSchemas.saveOfferInput, { ...care, generation: 'a'.repeat(64), kind: 'skip' }),
        'return.request': withExtra(accountSchemas.returnEnvelope, { orderRef: reference, reasonCode: config.returns.reasons[0]!.code,
          lines: [{ orderItemId: reference, quantity: 1 }] }, 'return_request_create'),
        'storefront.catalogue': withExtra(accountSchemas.storefrontCatalogueInput, {}, 'catalogue'),
        'catalogue.demoTarget': withExtra(accountSchemas.demoTargetInput, {}, 'publication'),
        'operator.order': { gate: operatorSchemas.operatorOrderInput, admitted: { orderRef: reference }, body: { orderRef: false },
          lane: 'WHERE orders.id = $1' },
        'operator.customerSearch': withExtra(operatorSchemas.customerSearchInput, { query: 'example' }),
        'operator.customer': withExtra(operatorSchemas.customerInput, { customerRef: reference }),
        'operator.hold': withExtra(operatorSchemas.holdInput, { orderRef: reference, reason: config.orderControls.holdReasons[0]!.code }, 'oms_control_resolve_operator'),
        'operator.release': withExtra(operatorSchemas.releaseInput, { holdRef: reference }, 'oms_control_resolve_operator'),
        'operator.cancelUnpaid': withExtra(operatorSchemas.orderTransitionInput, confirmed, 'oms_control_resolve_operator'),
        'operator.externalRefund': withExtra(operatorSchemas.orderTransitionInput, confirmed, 'oms_control_resolve_operator'),
        'operator.recovery': { ...withExtra(operatorSchemas.recoveryInput,
          { customerRef: reference, caseRef: reference, locale: config.market.defaultLocale }), refusal: 'starter_recovery_unavailable' },
        'operator.shipments': withExtra(operatorSchemas.shipmentsInput, { page: null, pageSize: '25' }),
        'operator.shipment': withExtra(operatorSchemas.shipmentInput, { fulfillmentOrderId: reference }),
        'operator.invoice': { gate: operatorSchemas.invoiceInput, admitted: { orderRef: reference }, body: { orderRef: false }, lane: 'connect' },
        'operator.label': withExtra(operatorSchemas.labelInput, { ...parcel, providerKind: 'sandbox', providerTrackingId: 'test-reference' }),
        'operator.handoff': withExtra(operatorSchemas.handoffInput, parcel),
        'operator.delivery': withExtra(operatorSchemas.deliveryInput, { ...parcel, status: 'delivered' }),
        'operator.replacement': withExtra(operatorSchemas.replacementInput, { ...confirmed, reason: 'lost' }, 'commerce_oms_request_replacement_shipment'),
        'operator.cancelFulfillment': withExtra(operatorSchemas.cancelFulfillmentInput, { ...parcel, reason: 'operator request' }, 'fulfillment_operator_cancel_order'),
        'operator.prepareShipment': withExtra(operatorSchemas.prepareShipmentInput, { orderRef: reference, confirmed: true }, 'fulfillment_operator_create_order'),
        'operator.releaseRenewalHold': withExtra(operatorSchemas.releaseRenewalHoldInput, { orderRef: reference, confirmed: true, note: 'never sent' }, 'FROM public.subscription_delivery_alignment_cases'),
        'operator.paymentLink': withExtra(operatorSchemas.paymentLinkInput, { orderRef: reference, delivery: 'copy' }, 'FROM public.commerce_orders o JOIN'),
        'operator.returnApprove': withExtra(operatorSchemas.returnApproveInput, { returnRef: reference }, 'oms_control_resolve_operator'),
        'operator.returnReject': withExtra(operatorSchemas.returnRejectInput, { returnRef: reference }, 'oms_control_resolve_operator'),
        'operator.catalogDrafts': { gate: catalogueSchemas.draftInput, admitted: {}, body: { action: 'get', draftId: false },
          lane: 'catalog_draft_list', refusal: 'catalog_draft_input_invalid' },
        'operator.catalogPublication': withExtra(catalogueSchemas.priceAction, { action: 'price-target' }, 'publication'),
        'operator.bundles': withExtra(catalogueSchemas.bundlesInput, {}, 'FROM public.catalog_bundles'),
        'operator.bundle': withExtra(catalogueSchemas.bundleInput, { bundleCode: 'test' }, 'FROM public.catalog_bundles'),
        'operator.bundleCommand': withExtra(catalogueSchemas.bundleCommandInput, { bundleCode: 'test', action: 'activate' }),
        'acquisition.submit': withExtra(intakeSchemas.acquisitionInput,
          { email: contact, consent: true, addressChoiceId: acquisitionAddresses[0]!.id, locale: config.market.defaultLocale }),
        'partners.submit': { gate: intakeSchemas.partnerInput, admitted: partner, body: { ...partner, phone: false }, lane: 'connect' },
        'operator.partnerTransition': { gate: intakeSchemas.partnerTransitionInput, admitted: transition,
          body: { ...transition, expectedVersion: false }, lane: 'connect' },
        'review.read': { gate: intakeSchemas.reviewReadInput, admitted: { grant: reviewGrant }, body: {},
          lane: 'order_review_read', refusal: 'access_grant_unavailable' },
        'review.submit': { gate: intakeSchemas.reviewSubmitInput, admitted: { grant: reviewGrant, rating: 5 }, body: { grant: reviewGrant, rating: 6 },
          lane: 'order_review_submit' },
        'operator.reviewModerate': { gate: intakeSchemas.reviewModerationInput, admitted: { reviewRef: `order-review:${reference}`, action: 'publish' },
          body: { reviewRef: false, action: 'publish' }, lane: 'order_review_moderate', refusal: 'order_review_invalid' },
      } satisfies Partial<Record<ManagedOperation, { gate: ZodType; admitted: ActionInput; body: ActionInput; lane: string; refusal?: string }>>;
      const converted = operations.filter(name => managedOperations[name].request === null && managedOperations[name].wire);
      assert.deepEqual([...converted].sort(), Object.keys(rows).sort());
      for (const operation of converted as (keyof typeof rows)[]) {
        await t.test(operation, async t => {
          const row = rows[operation];
          assert.equal(operationTypes[operation].input.safeParse(row.body).success, false);
          const call = () => dispatchAction({ ...bindings, actions }, operation, row.body, { ...context, actor });
          const admitted = row.gate.safeParse(row.admitted);
          assert.ok(admitted.success);
          const bypass = t.mock.method(row.gate, 'safeParse', () => admitted);
          statements.length = 0;
          stopAt = row.lane;
          try {
            await call().catch(error => { if (error !== reachedLane) throw error; });
            assert.ok(statements.some(sql => sql.includes(row.lane)), 'bypassing the gate reaches the installed lane');
          } finally {
            stopAt = undefined;
            bypass.mock.restore();
          }
          statements.length = 0;
          // Unsupported consent choices retain the existing unbound refusal.
          const code = 'refusal' in row ? row.refusal : 'starter_input_invalid';
          assert.partialDeepStrictEqual(await call(), { ok: false, code });
          if (operation === 'subscription.command') {
            assert.equal(statements.length, 1);
            assert.match(statements[0]!, /SELECT s.id FROM public.subscriptions/u);
          } else assert.deepEqual(statements, []);
        });
      }
    });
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
        const input = { email: contact, token };
        const requestContext = { ...context, config: requestConfig,
          setCookie: () => assert.fail('invalid token set a cookie'), accept: async () => assert.fail('invalid token acknowledged') };
        const result = await dispatchAction(bindings, 'auth.operator', input, requestContext);
        assert.ok(!result.ok);
        assert.equal(result.code, 'starter_input_invalid');
        assert.equal(result.status, 400);
        assert.deepEqual(statements, []);
        assert.deepEqual(await bindings.actions['auth.operator']!(input, requestContext),
          { ok: false, code: 'starter_input_invalid' });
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

test('offer.validate validates the HTTP request schema once before pricing', async t => {
  const request = managedOperations['offer.validate'].request;
  assert.ok(request);
  const parse = request.safeParse.bind(request);
  const validate = t.mock.method(request, 'safeParse', parse);
  const bindings = pendingBindings();
  const server = createApplication(bindings, config).listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const port = (server.address() as { port: number }).port;

  const preview = await actionOn(port, 'offer.validate', { cart });
  assert.equal(preview.status, 200);
  assert.equal(validate.mock.callCount(), 1);
  validate.mock.resetCalls();

  bindings.actions['offer.validate'] = async () => ({ ok: false, code: 'starter_quote_unavailable' });
  const bound = await actionOn(port, 'offer.validate', { cart });
  assert.equal(JSON.parse(bound.bytes).code, 'starter_quote_unavailable');
  assert.equal(validate.mock.callCount(), 1);
  validate.mock.resetCalls();

  const malformed = await actionOn(port, 'offer.validate', { cart, country: false });
  assert.equal(malformed.status, 400);
  assert.equal(JSON.parse(malformed.bytes).field, 'country');
  assert.equal(validate.mock.callCount(), 1);
  validate.mock.resetCalls();

  const duplicate = await actionOn(port, 'offer.validate', { cart: { ...cart, lines: [cart.lines[0], cart.lines[0]] }, country: false });
  assert.equal(JSON.parse(duplicate.bytes).code, 'duplicate_sku');
  assert.equal(validate.mock.callCount(), 0);
});

test('the requester key is the socket peer digest unless replaced', () => {
  const peer = (remoteAddress: string | undefined) => ({ socket: { remoteAddress } }) as IncomingMessage;
  const digest = (value: string) => createHash('sha256').update(value).digest('hex');
  assert.equal(requesterKeyFor(peer('127.0.0.1')), digest('127.0.0.1'));
  assert.equal(requesterKeyFor(peer('::FFFF:127.0.0.1')), digest('127.0.0.1'));
  assert.equal(requesterKeyFor(peer('2001:DB8::1')), digest('2001:db8:0:0::/64'));
  assert.equal(requesterKeyFor(peer('2001:db8:0:0:ffff::99')), digest('2001:db8:0:0::/64'));
  assert.equal(requesterKeyFor(peer(undefined)), undefined);
  // The replacement reaching the limiter is proved against PostgreSQL, where the native host is composed.
});

test('a requester key replacement that is not a function refuses at composition with a fix', async () => {
  await assert.rejects(composeNativeBindings('postgresql://unused.invalid/none', {} as never, context.config, undefined, undefined,
    { requesterKey: 'peer' as never }), error => {
    assert.match(error instanceof Error ? error.message : '', /OPENLUP_E_STARTER_REQUESTER_KEY_INVALID[\s\S]*Fix: /u);
    assert.equal((error as { code?: unknown }).code, 'OPENLUP_E_STARTER_REQUESTER_KEY_INVALID');
    assert.equal(readStarterDiagnostic(error)?.code, 'OPENLUP_E_STARTER_REQUESTER_KEY_INVALID');
    return true;
  });
});

test('an unexpected failure names its operation and code in the log, without the text that can quote a buyer', async t => {
  const written: string[] = [];
  t.mock.method(process.stderr, 'write', (chunk: unknown) => { written.push(String(chunk)); return true; });
  const bindings = pendingBindings();
  const failures = [Object.assign(new Error('duplicate key: (email)=(buyer@example.test)\n    at buyer@example.test (x.ts:1:1)'), { code: '23505' }),
    new Error('native_fulfillment_state_invalid'),
    Object.assign(new Error('changed'), { name: 'X\nforged line buyer@example.test', message: 'private\n    at buyer.ts:1:1' }),
    new Error('stock_backend_down')];
  bindings.authenticate = () => Promise.reject(failures.shift()!);
  const added = 'store.back_in-stock2.join';
  const server = createApplication(bindings, config, undefined, { dataMode: 'preview' }, [{ name: added, admission: 'public',
    parseInput: (value: unknown) => value, handler: () => ({ ok: true, value: null }) }]).listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    for (const operation of ['checkout.read', 'checkout.read', 'checkout.read', added]) await new Promise<void>((resolve, reject) => {
      const outgoing = httpRequest({ host: '127.0.0.1', port: address.port, path: `/api/actions/${operation}?token=private`, method: 'POST',
        headers: { Host: '127.0.0.1:4319', Origin: 'http://127.0.0.1:4319', 'X-Starter-Request': '1', 'Content-Type': 'application/json',
          'Idempotency-Key': 'x'.repeat(24) } }, incoming => { incoming.resume(); incoming.on('end', () => {
          try { assert.equal(incoming.statusCode, 503); resolve(); } catch (error) { reject(error as Error); } }); });
      outgoing.on('error', reject);
      outgoing.end('{}');
    });
  } finally { server.close(); }
  const log = written.filter(line => line.startsWith('starter_dependency_unavailable'));
  assert.equal(log.length, 4);
  assert.match(log[3]!, /^starter_dependency_unavailable: store\.back_in-stock2\.join, Error, stock_backend_down, at bindings\.test\.ts:\d+\n$/u);
  assert.match(log[0]!, /^starter_dependency_unavailable: checkout\.read, Error, code 23505, at bindings\.test\.ts:\d+\n$/u);
  assert.match(log[2]!, /^starter_dependency_unavailable: checkout\.read, Error, at bindings\.test\.ts:\d+\n$/u);
  assert.match(log[1]!, /^starter_dependency_unavailable: checkout\.read, Error, native_fulfillment_state_invalid, at bindings\.test\.ts:\d+\n$/u);
  assert.doesNotMatch(written.join(''), /buyer|private/u);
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
    const server = createApplication(bindings, config).listen(0, '127.0.0.1');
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
  'account.profile', 'account.support', 'account.invoiceCorrection', 'checkout.recoveryStart', 'operator.paymentLink', 'operator.replacement', 'operator.cancelFulfillment', 'operator.prepareShipment', 'operator.releaseRenewalHold',
  'account.read', 'account.orders', 'account.orderDetail', 'account.paymentMethods', 'account.paymentMethodSetup', 'account.deliveryAlignmentConfirm', 'account.invoice', 'account.consent',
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
  'operator.exceptionsAssign', 'operator.exceptionsList', 'operator.omsListOrders', 'operator.omsGetOrderDetail', 'operator.omsGroupActivation', 'operator.omsAddNote', 'operator.omsExportCsv',
  'operator.customersList', 'operator.customerDetail', 'operator.customerCorrectEmail',
  'operator.subscriptionPause', 'operator.subscriptionResume', 'operator.subscriptionCancel', 'operator.subscriptionNextDate',
  'operator.dunningList', 'operator.dunningRetry',
  'operator.support', 'operator.adminList', 'operator.adminInvite', 'operator.adminRemove', 'operator.workspaceMetadata',
  'operator.returnsList', 'operator.returnInspect', 'operator.returnRecordReceipt', 'operator.returnDecideStock',
  'operator.refundPreview', 'operator.refundOrder', 'operator.refundCheck', 'operator.returnLinkRefund', 'operator.returnIssueRefund',
  'operator.commsHistory', 'operator.commsCopy', 'operator.commsPreview', 'operator.commsOutboxList', 'operator.commsOutboxReplay',
  'operator.privacyListRequests', 'operator.privacyApproveExport', 'operator.privacyExecuteErasure',
  'operator.settingsRead', 'operator.catalogStockList', 'operator.stockCount', 'operator.systemDiagnostics',
  'review.read', 'review.submit', 'unsubscribe.apply',
  'tracking.read', 'acquisition.submit', 'research.submit', 'partners.submit',
  'ingest.submit', 'application.status', 'offer.validate', 'storefront.catalogue', 'catalogue.demoTarget', 'account.cart',
  ];
  const originalCustomers = [
    'account.billing', 'account.defaults', 'account.addresses', 'account.paymentPreference', 'account.deliveryPreference',
    'subscription.savedAddress', 'account.profile', 'account.support', 'account.invoiceCorrection', 'checkout.recoveryStart', 'account.read',
    'account.orders', 'account.orderDetail', 'account.paymentMethods', 'account.paymentMethodSetup', 'account.deliveryAlignmentConfirm', 'account.invoice', 'account.consent', 'subscription.cancelDirect', 'subscription.cancelFeedback',
    'subscription.acceptSaveOffer', 'subscription.command', 'subscription.preview', 'subscription.catalog', 'subscription.address', 'return.request', 'account.cart',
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

test('v1 refuses unsupported commercial intent before dropping extra fields or calling the binding', async t => {
  const bindings = pendingBindings();
  let calls = 0;
  bindings.resolveCatalogue = async () => { calls++; return { ok: true, value: { products: [] } }; };
  const server = createApplication(bindings, config).listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const port = (server.address() as { port: number }).port;
  const line = cart.lines[0];
  const published = { ...line, sku: 'ARTICLE-SIBLING' };
  const technical = { ...cart, metadata: { note: 'example' }, lines: [{ ...line, unitMinor: 1 }] };
  for (const operation of ['offer.validate', 'checkout.create'] as const) {
    bindings.actions[operation] = async () => { calls++; return { ok: false, code: 'binding_called' }; };
    const input = operation === 'offer.validate' ? {} : createInput;
    const schema = operationTypes[operation].input;
    assert.equal(schema.safeParse({ ...input, cart: technical }).success, true);
    for (const [invalid, path] of [
      [{ ...cart, planId: 'unknown' }, 'cart.planId'],
      [{ ...cart, bundleId: 'unknown' }, 'cart.bundleId'],
      [{ ...cart, lines: [line, line] }, 'cart.lines.1.sku'],
      ...['mode', 'modeAtLine', 'cadenceDays', 'sellingPlanId', 'bundleCode'].map(field =>
        [{ ...cart, lines: [line, { ...published, [field]: 'private-example' }] }, 'cart.lines.1.' + field] as const),
    ] as const) {
      const body = { ...input, cart: invalid };
      const response = await actionOn(port, operation, body);
      const refusal = JSON.parse(response.bytes);
      assert.equal(refusal.code, path.endsWith('.sku') ? 'duplicate_sku' : 'cart_invalid', response.bytes);
      assert.equal(refusal.path, path);
      assert.ok(refusal.message && refusal.fix);
      assert.ok(!response.bytes.includes('private-example'));
      assert.equal(schema.safeParse(body).success, false, path);
    }
    assert.equal(calls, 0);
    const response = await actionOn(port, operation, { ...input, cart: technical });
    assert.equal(JSON.parse(response.bytes).code, 'binding_called');
    assert.equal(calls, 1);
    calls = 0;
  }
});

test('the storefront returns an admitted seed product with an empty title unchanged', async t => {
  const owned = structuredClone(config);
  const product = owned.offer.products[0]!;
  product.title = '';
  assertConfig(owned);
  assert.equal(buildDemoSeed(owned).skus.find(sku => sku.sku === product.sku)?.title, '');
  const storefront = composeCatalogueStorefront({ async run(work) {
    return work({ query: async () => ({ rows: [{ count: owned.offer.products.length }] }) } as Parameters<typeof work>[0]);
  } }, legacyCataloguePage);
  const bindings = pendingBindings();
  bindings.actions['storefront.catalogue'] = storefront.action;
  const server = createApplication(bindings, owned).listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const response = await actionOn((server.address() as { port: number }).port, 'storefront.catalogue', {});
  assert.equal(response.status, 200);
  assert.deepEqual(JSON.parse(response.bytes), { ok: true, value: { products: owned.offer.products } });
});

test('catalogue uses request metadata only for the registered public binding', async t => {
  const bindings = pendingBindings();
  let requests = 0, authentications = 0;
  const catalogue = composeCatalogueStorefront({ async run(work) {
    return work({ query: async () => ({ rows: [{ count: config.offer.products.length }] }) } as Parameters<typeof work>[0]);
  } }, legacyCataloguePage);
  bindings.actions['storefront.catalogue'] = catalogue.action;
  bindings.authenticate = async () => {
    authentications++;
    return { kind: 'delegate', customerRef: null, operatorRef: null };
  };
  bindings.authenticate.publicCatalogue = { action: catalogue.action, requester() {
    requests++;
    return { customerRef: null, operatorRef: null, requesterKey: 'a'.repeat(64) };
  } };
  const server = createApplication(bindings, config).listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const port = (server.address() as { port: number }).port;

  assert.equal((await actionOn(port, 'storefront.catalogue', {})).status, 200);
  assert.equal(JSON.parse((await actionOn(port, 'storefront.catalogue', { unexpected: true })).bytes).code, 'starter_input_invalid');
  assert.equal(JSON.parse((await actionOn(port, 'account.read', {})).bytes).code, 'starter_principal_not_admitted');

  bindings.actions['storefront.catalogue'] = async () => {
    assert.fail('replacement catalogue must still enforce ordinary actor admission');
  };
  assert.equal(JSON.parse((await actionOn(port, 'storefront.catalogue', {})).bytes).code, 'starter_principal_not_admitted');
  bindings.actions['storefront.catalogue'] = catalogue.action;
  const authenticate = bindings.authenticate;
  bindings.authenticate = request => authenticate(request);
  assert.equal(JSON.parse((await actionOn(port, 'storefront.catalogue', {})).bytes).code, 'starter_principal_not_admitted');
  assert.deepEqual({ requests, authentications }, { requests: 2, authentications: 3 });
});

test('only the registered public acquisition binding uses requester metadata without loading an actor', async t => {
  const bindings = pendingBindings();
  const requesterKey = 'a'.repeat(64);
  let requests = 0, authentications = 0;
  bindings.authenticate = async () => {
    authentications++;
    return { kind: 'delegate', customerRef: null, operatorRef: null };
  };
  const intake: NonNullable<typeof bindings.actions['acquisition.submit']> = async (_payload, context) => {
    assert.equal(context.actor.requesterKey, requesterKey);
    return { ok: true, value: { caseRef: 'abcdefab-cdef-4abc-8def-abcdefabcdef' } };
  };
  bindings.actions['acquisition.submit'] = intake;
  bindings.authenticate.publicAcquisition = { action: intake, requester() {
    requests++;
    return { customerRef: null, operatorRef: null, requesterKey };
  } };
  const server = createApplication(bindings, config).listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const port = (server.address() as { port: number }).port;
  const input = { email: 'synthetic@example.test', consent: true, addressChoiceId: 'demo-location', locale: 'en' };
  assert.equal((await actionOn(port, 'acquisition.submit', input)).status, 200);
  assert.equal(JSON.parse((await actionOn(port, 'partners.submit', {})).bytes).code, 'starter_principal_not_admitted');
  bindings.actions['acquisition.submit'] = async () => assert.fail('replacement must use ordinary actor admission');
  assert.equal(JSON.parse((await actionOn(port, 'acquisition.submit', input)).bytes).code, 'starter_principal_not_admitted');
  assert.deepEqual({ requests, authentications }, { requests: 1, authentications: 2 });
});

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
      assert.equal(prepared.refusal.status, 503);
      assert.equal(prepared.refusal.code, 'starter_response_invalid');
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
  const server = createApplication(bindings, config).listen(0, '127.0.0.1');
  t.after(() => { server.close(); });
  await once(server, 'listening');
  const port = (server.address() as { port: number }).port;
  const invoke = () => actionOn(port, 'auth.verify', { token: challenge });
  assert.deepEqual(await invoke(), { status: 200, bytes: JSON.stringify(valid), cookie: [cookie] });
  const bad = [
    { ...valid, value: undefined }, { ...valid, replayed: null }, { ...valid, value: cyclic },
    { ...valid, value: 1n }, { ...valid, value: { toJSON: () => ({ expiresAt: challenge }) } },
    { ...valid, get replayed() { throw new Error(challenge); } },
    { ...valid, get value() { throw new Error(challenge); } },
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
  const server = createApplication(bindings, config).listen(0, '127.0.0.1');
  t.after(() => { server.close(); });
  await once(server, 'listening');
  const port = (server.address() as { port: number }).port;
  const status = await actionOn(port, 'application.status', {});
  assert.equal(status.status, 200);
  const statusBody = JSON.parse(status.bytes).value;
  assert.equal(statusBody.configuration, config.id);
  assert.deepEqual(statusBody.bindings.slice(0, operations.length).map((binding: { operation: string }) => binding.operation), operations);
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
  const unsubscribe = { token: 'example', extension: null };
  const malformed = [{}, { token: false }, { token: null }];
  for (const input of [unsubscribe, ...malformed]) {
    const response = await actionOn(port, 'unsubscribe.apply', input);
    assert.equal(response.status, 409);
    assert.equal(JSON.parse(response.bytes).code, 'host_binding_required');
  }
  let unsubscribed = 0;
  bindings.actions['unsubscribe.apply'] = async input => {
    unsubscribed++;
    return { ok: true, value: [input, null] };
  };
  for (const input of malformed) {
    const response = await actionOn(port, 'unsubscribe.apply', input);
    assert.equal(response.status, 400, response.bytes);
    assert.equal(JSON.parse(response.bytes).code, 'starter_input_invalid');
  }
  assert.equal(unsubscribed, 0);
  assert.equal((await actionOn(port, 'unsubscribe.apply', unsubscribe)).bytes,
    '{"ok":true,"value":[{"token":"example","extension":null},null]}');
  assert.equal(unsubscribed, 1);
});

test('all declared managed wire contracts are enforced', async t => {
  const bindings = pendingBindings();
  const actor = { ...context.actor, customerRef: reference, operatorRef: reference, principalRef: reference };
  bindings.authenticate = async () => actor;
  const server = createApplication(bindings, config).listen(0, '127.0.0.1');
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
    'account.cart': { action: 'read' },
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
    'operator.orders': { ignored: true },
    'operator.reviews': {},
    'operator.partners': {},
    'unsubscribe.apply': { token: 'example' },
    'account.paymentMethodSetup': {},
    'operator.exceptionsList': {},
    'operator.exceptionsAssign': { reference: 'hold:' + reference, occurrenceId: reference, expectedRevision: 1, action: 'claim' },
    'operator.omsListOrders': {},
    'operator.omsGetOrderDetail': { orderId: reference },
    'operator.omsGroupActivation': { orderId: reference, action: 'repair' },
    'operator.omsAddNote': { orderId: reference, note: 'Check address' },
    'operator.omsExportCsv': {},
    'operator.customersList': {},
    'operator.customerDetail': { customerId: reference },
    'operator.customerCorrectEmail': { customerId: reference, newEmail: contact, reason: 'typo' },
    'operator.subscriptionPause': { subscriptionId: reference, revision: 'a'.repeat(64), reason: 'pause' },
    'operator.subscriptionResume': { subscriptionId: reference, revision: 'a'.repeat(64), reason: 'resume' },
    'operator.subscriptionCancel': { subscriptionId: reference, revision: 'a'.repeat(64), confirmed: true, reason: 'cancel' },
    'operator.subscriptionNextDate': { subscriptionId: reference, revision: 'a'.repeat(64), nextCycleAt: '2027-02-01T00:00:00.000Z', reason: 'shift' },
    'operator.dunningList': {},
    'operator.dunningRetry': { operationId: reference },
    'account.support': { action: 'list' },
    'operator.support': { action: 'list' },
    'operator.adminList': {},
    'operator.adminInvite': { email: contact },
    'operator.adminRemove': { principalId: reference, reason: 'offboarded' },
    'operator.workspaceMetadata': {},
    'operator.returnsList': {},
    'operator.returnInspect': { returnRef: reference },
    'operator.returnRecordReceipt': { returnRef: reference, receivedCondition: 'opened', lines: [{ orderItemId: reference, quantity: 1 }] },
    'operator.returnDecideStock': { returnRef: reference, orderItemId: reference, disposition: 'quarantine' },
    'operator.returnIssueRefund': { returnRef: reference, reason: 'refund' },
    'operator.refundPreview': { orderRef: reference },
    'operator.refundOrder': { orderRef: reference, target: { kind: 'remaining' }, amountMinor: 100, refundedMinor: 0, reason: 'refund', confirmed: true },
    'operator.refundCheck': { orderRef: reference },
    'operator.returnLinkRefund': { returnRef: reference, refundRef: reference, confirmed: true },
    'operator.commsHistory': { scope: 'order', reference },
    'operator.commsCopy': { messageId: reference, reason: 'customer_request', confirmed: true },
    'operator.commsPreview': { templateKey: 'order.paid' },
    'operator.commsOutboxList': {},
    'operator.commsOutboxReplay': { outboxId: reference },
    'operator.privacyListRequests': {},
    'operator.privacyApproveExport': { requestId: reference },
    'operator.privacyExecuteErasure': { requestId: reference },
    'operator.settingsRead': {},
    'operator.catalogStockList': {},
    'operator.stockCount': { sku: 'ONE', quantity: 0 },
    'operator.systemDiagnostics': {},
  };
  const atBinding = operations.filter(name => managedOperations[name].request === null);
  const limits = Object.keys(operationLimits);
  assert.equal(operations.length, 129);
  assert.deepEqual([...Object.keys(samples), ...limits, ...atBinding].sort(), [...operations].sort());
  t.mock.method(console, 'error', () => {});
  for (const operation of operations) {
    const { request, wire, select } = managedOperations[operation];
    await t.test(operation, async t => {
      assert.ok(wire);
      const limit = operationLimits[operation];
      if (limit) {
        assert.ok(request);
        void request.safeParse;
        bindings.actions[operation] = async () => assert.fail('fixed refusal reached a binding');
        const check = t.mock.method(request, 'safeParse', () => assert.fail('fixed refusal reached a schema'));
        const refused = await actionOn(port, operation, { ignored: true });
        assert.equal(JSON.parse(refused.bytes).code, limit.code);
        assert.equal(check.mock.callCount(), 0);
        assert.equal(wire.safeParse(null).success, false);
        return;
      }
      if (request === null) {
        // The native parser is proved in the installed-lane table above.
        bindings.actions[operation] = async () => ({ ok: true, value: false });
        const reply = await actionOn(port, operation, {});
        assert.equal(reply.status, 503, reply.bytes);
        assert.equal(JSON.parse(reply.bytes).code, 'starter_response_invalid');
        return;
      }
      assert.ok(Object.hasOwn(samples, operation));
      const input = samples[operation as keyof typeof samples];
      assert.equal(request.safeParse(input).success, true);
      const invalid = request.safeParse(null);
      assert.equal(invalid.success, false);
      let calls = 0;
      bindings.actions[operation] = async () => { calls++; return { ok: true, value: operation === 'unsubscribe.apply' ? undefined : null }; };
      // The cart and envelope gates run first. Inject the schema's actual refusal to
      // check that the host honours it even for a request those gates admit.
      const check = t.mock.method(request, 'safeParse', () => invalid);
      const refused = await actionOn(port, operation, input);
      assert.equal(refused.status, 400, refused.bytes);
      assert.equal(JSON.parse(refused.bytes).code, 'starter_input_invalid');
      assert.equal(calls, 0);
      check.mock.restore();

      const selected = select?.(input) ?? wire;
      // Status constructs its own value, so inject the actual schema refusal there.
      if (operation === 'application.status') {
        const invalidValue = selected.safeParse(null);
        assert.equal(invalidValue.success, false);
        t.mock.method(selected, 'safeParse', () => invalidValue);
      }
      const response = await actionOn(port, operation, input);
      assert.equal(response.status, 503, response.bytes);
      assert.equal(JSON.parse(response.bytes).code, 'starter_response_invalid');
      assert.equal(calls, operation === 'application.status' ? 0 : 1);
    });
  }
});

test('product search forwards the native cursor only for an authorized draft list', async t => {
  const calls: unknown[] = [];
  const host = composeOperatorCapabilities({ connectionString: 'postgresql://unused.invalid/none',
    executor: { async query(_sql, params) {
      calls.push(params);
      return { rows: [{ result: { items: [], nextCursor: null } }] };
    } } });
  t.after(() => host.close?.());
  const list = host.actions['operator.catalogDrafts']!;
  const input = { afterDraftId: reference, productDetails: true };
  assert.deepEqual(await list(input, context), { ok: false, code: 'operator_required' });
  assert.deepEqual(calls, []);
  const result = await list(input, { ...context, actor: { ...context.actor, operatorRef: reference } });
  assert.deepEqual(calls, [[reference, 30]]);
  assert.deepEqual(result, { ok: true, value: { outcome: 'listed', page: { items: [], nextCursor: null }, products: [] } });
  const legacy = await list({}, { ...context, actor: { ...context.actor, operatorRef: reference } });
  assert.deepEqual(legacy, { ok: true, value: { outcome: 'listed', page: { items: [], nextCursor: null } } });
});

test('first product form binds the installed type and refuses a lossy advanced edit', async () => {
  const operation = 'operator.catalogDrafts', definition = starterCatalogue().current!;
  const noSize = { ok: false, code: 'starter_catalogue_declaration_required' };
  assert.deepEqual(readProductForm({ ...definition, dimensions: [], attributes: [], axes: [] }), noSize);
  const blank = readProductForm(definition);
  if (!definition.dimensions.some(dimension => dimension.key === 'size')) return assert.deepEqual(blank, noSize);
  assert.ok(blank.ok);
  const { type } = blank.value;
  const name = Object.fromEntries(market.locales.map(locale => [locale, 'Sample ' + locale]));
  const fields = { slug: 'single-item', sku: 'SAMPLE-ONE', name, variant: name, unit: 'starter:each', net: '1', grams: '100',
    size: 'large', taxClass: null, logisticsRef: 'warehouse:sample', mediaRef: '/media/dawn.svg',
    gtin: '5901234123457', issuer: 'starter:example' };
  const input = { action: 'build', type, fields };
  const built = await buildProduct(definition, type, fields, { query: async () => ({ rows: [] }) });
  assert.ok(built.ok);
  assert.equal(prepareActionSuccess(operation, built, input).ok, true);
  assert.equal(prepareActionSuccess(operation, built, { ...input, type: { ...type, version: type.version + 1 } }).ok, false);
  assert.equal(prepareActionSuccess(operation, built, { ...input, fields: { ...fields, sku: 'SAMPLE-TWO' } }).ok, false);
  const record = { draftId: reference, revision: 1, status: 'open' as const, productId: built.value.product.id, payload: built.value,
    commandKey: context.commandKey, fingerprint: 'f'.repeat(64), actorId: reference, createdAt: '2025-01-01T00:00:00Z' };
  assert.deepEqual(built.value.product.sharedContent.document?.variantName, fields.variant);
  assert.deepEqual(built.value.product.sharedContent.publicationSkus[0]!.facts, {});
  const products = productDraftSummary(definition, record);
  assert.deepEqual(products, [{ draftId: reference, name, slug: fields.slug, skus: [fields.sku] }]);
  const { payload: _payload, ...summary } = record;
  const page = { items: [summary], nextCursor: reference };
  assert.equal(catalogueSchemas.draftInput.safeParse({ afterDraftId: 'invalid' }).success, false);
  assert.equal(prepareActionSuccess(operation, { ok: true, value: { outcome: 'listed', page, products } }, { productDetails: true }).ok, true);
  const loaded = readProductForm(definition, record);
  assert.ok(loaded.ok);
  assert.deepEqual(loaded.value.saved?.fields, fields);
  assert.equal(prepareActionSuccess(operation, loaded, { action: 'form', draftId: reference }).ok, true);
  assert.equal(prepareActionSuccess(operation, loaded, { action: 'form' }).ok, false);
  for (const separator of ['\r', '\n']) {
    const advanced = structuredClone(record);
    const presentation = advanced.payload.product.sharedContent.presentation;
    presentation.shortName = { ...name, [market.locales.at(-1)!]: 'A' + separator + 'B' };
    const operation = advanced.payload.publication.operations.find(row => row.op === 'set_product_presentation');
    assert.ok(operation);
    operation.presentation = presentation;
    assert.deepEqual(readProductForm(definition, advanced), { ok: false, code: 'starter_catalogue_advanced_draft' });
  }
  record.payload.product.taxClass = 'override';
  assert.deepEqual(readProductForm(definition, record), { ok: false, code: 'starter_catalogue_advanced_draft' });
  record.payload.product.taxClass = null;
  record.payload.product.sharedContent.presentation.extra = 'retain me';
  const original = structuredClone(record);
  assert.deepEqual(readProductForm(definition, record), { ok: false, code: 'starter_catalogue_advanced_draft' });
  assert.deepEqual(productDraftSummary(definition, record), []);
  assert.deepEqual(record, original);
});

test('operator and intake replies preserve wire values and reject malformed branch values', async t => {
  const bindings = pendingBindings();
  bindings.authenticate = async () => ({ ...context.actor, operatorRef: reference });
  const server = createApplication(bindings, config).listen(0, '127.0.0.1');
  t.after(() => { server.close(); });
  await once(server, 'listening');
  const port = (server.address() as { port: number }).port;
  const replayed = false;
  const draftPage = { outcome: 'listed', page: { items: [], nextCursor: null } };
  const structural = { outcome: 'unknown', issues: [] };
  const governed = { candidateRef: `v1:${reference}@1/unpublished`, candidateDigest: 'a'.repeat(64), issues: [],
    impact: { productId: reference, skuIds: [], priceOperationCount: 0 }, expectedHead: null };
  const price = { outcome: 'preview', variantId: reference, priceListId: reference, inGate: false,
    current: null, currentCount: 0, subscription: { kind: 'unresolved', reason: 'policy_missing' },
    readiness: { ready: false, reasons: ['policy_missing'] }, hasPending: false };
  const reviewed = { contractVersion: 'commerce.order-review.v1', reviewRef: `order-review:${reference}`,
    rating: 5, comment: null, moderation: 'pending', createdAt: '2035-01-01T00:00:00Z' };
  const receipt = { caseRef: `acquisition-case:${reference}` };
  const savedCase = { ...receipt, contractVersion: 'partner_acquisition_v1', contactRef: `acquisition-contact:${reference}`,
    organization: { name: 'Fictional Studio', country: 'ZZ' },
    contact: { firstName: 'Alex', lastName: 'Example', email: contact, phone: null }, notes: null,
    status: 'contacted', version: 2, createdAt: reviewed.createdAt, updatedAt: reviewed.createdAt };
  const cases: ReadonlyArray<readonly [ManagedOperation, ActionInput, unknown, unknown]> = [
    ['operator.catalogDrafts', {}, draftPage, { outcome: 'found', record: null }],
    ['operator.catalogDrafts', { action: 'get', draftId: reference }, { outcome: 'found', record: null }, draftPage],
    ['operator.catalogDrafts', { action: 'prepare', draftId: reference, expectedRevision: 1 }, { structural },
      { structural, expectedHead: false }],
    ['operator.catalogDrafts', { action: 'prepare', draftId: reference, expectedRevision: 1 }, governed,
      { ...governed, expectedHead: false, structural }],
    ['operator.catalogDrafts', { action: 'prepare', draftId: reference, expectedRevision: 1, expectedHead: null }, governed,
      { structural }],
    ['operator.catalogPublication', { action: 'price-preview', variantId: reference, priceListId: reference },
      { listEffective: true, currency: 'XTS', priceSetup: price },
      { listEffective: true, currency: 'XTS', priceSetup: { ...price, hasPending: undefined } }],
    ['operator.catalogPublication', { action: 'current', productId: reference }, { outcome: 'unpublished' }, { outcome: 'absent' }],
    ['operator.catalogPublication', { action: 'receipt', productId: reference, commandKey: context.commandKey }, { outcome: 'absent' },
      { outcome: 'unpublished' }],
    ['operator.reviews', {}, { items: [reviewed] }, { items: [{ ...reviewed, rating: 6 }] }],
    ['review.read', { grant: `review-grant:${reference}` }, { review: null, media: [] }, { review: null }],
    ['review.submit', { grant: `review-grant:${reference}`, rating: 5 }, reviewed, { ...reviewed, moderation: 'invalid' }],
    ['acquisition.submit', { email: contact, consent: true }, receipt, { caseRef: false }],
    ['partners.submit', {}, receipt, { receipt }],
    ['operator.partnerTransition', { id: receipt.caseRef, expectedVersion: 1, status: 'contacted' }, savedCase,
      { ...savedCase, contact: { ...savedCase.contact, phone: false } }],
  ];
  t.mock.method(console, 'error', () => {});
  for (const [operation, input, good, bad] of cases) {
    await t.test(`${operation} ${String(input.action ?? '')}`, async () => {
      bindings.actions[operation] = async () => ({ ok: true, value: good, replayed });
      const admitted = await actionOn(port, operation, input);
      assert.equal(admitted.status, 200, admitted.bytes);
      assert.equal(admitted.bytes, JSON.stringify({ ok: true, value: good, replayed }));
      bindings.actions[operation] = async (_, context) => {
        context.setCookie?.('response-test=staged');
        return { ok: true, value: bad, replayed };
      };
      const refused = await actionOn(port, operation, input);
      assert.equal(refused.status, 503, refused.bytes);
      assert.equal(JSON.parse(refused.bytes).code, 'starter_response_invalid');
      assert.equal(refused.cookie, undefined);
    });
  }
});

test('HTTP validates the binding envelope before routing and releasing cookies', async t => {
  const bindings = pendingBindings();
  bindings.authenticate = async () => ({ ...context.actor, operatorRef: reference });
  const server = createApplication(bindings, config).listen(0, '127.0.0.1');
  t.after(() => { server.close(); });
  await once(server, 'listening');
  const port = (server.address() as { port: number }).port;
  t.mock.method(console, 'error', () => {});
  for (const [label, answer, code] of [
    ['missing discriminator', () => ({ value: { orderRef: reference } }), 'starter_response_invalid'],
    ['nonboolean discriminator', () => ({ ok: 1, value: null }), 'starter_response_invalid'],
    ['refusal without code', () => ({ ok: false }), 'starter_response_invalid'],
    ['refusal with invalid status', () => ({ ok: false, code: 'example', status: 201 }), 'starter_response_invalid'],
    ['unreadable discriminator', () => ({ get ok() { throw new Error('test getter'); } }), 'starter_response_invalid'],
    ['unreadable refusal', () => ({ ok: false, get code() { throw new Error('test getter'); } }), 'starter_response_invalid'],
    ['success without value', () => ({ ok: true }), 'starter_response_invalid'],
    ['undefined result', () => undefined, 'starter_response_invalid'],
    ['throwing binding', () => { throw new Error('test binding unavailable'); }, 'starter_dependency_unavailable'],
  ] as const) {
    await t.test(label, async () => {
      bindings.actions['operator.order'] = async (_, current) => {
        current.setCookie?.('response-test=staged');
        return answer() as ActionResult;
      };
      const response = await actionOn(port, 'operator.order', { orderRef: reference });
      assert.equal(response.status, 503, response.bytes);
      assert.equal(JSON.parse(response.bytes).code, code);
      // A malformed refusal is told how to refuse, never to report a success instead.
      if (code === 'starter_response_invalid') assert.match(JSON.parse(response.bytes).fix, /refuse with \{ ok: false, code \} and a status of 400, 403, 409, 429 or 503/u);
      assert.equal(response.cookie, undefined);
    });
  }
  bindings.actions['operator.catalogDrafts'] = async (_, current) => {
    current.setCookie?.('response-test=staged');
    return { ok: false, get code(): string { throw new Error('test getter'); } };
  };
  const draft = await actionOn(port, 'operator.catalogDrafts', { action: 'prepare', draftId: reference, expectedRevision: 1 });
  assert.equal(draft.status, 503);
  assert.equal(JSON.parse(draft.bytes).code, 'starter_response_invalid');
  assert.equal(draft.cookie, undefined);

  bindings.resolveCatalogue = async () => ({ get ok(): true { throw new Error('test getter'); }, value: { products: [] } });
  let quoted = 0;
  bindings.actions['offer.validate'] = async () => {
    quoted++;
    return { ok: false, code: 'example_quote_reached' };
  };
  const quote = await actionOn(port, 'offer.validate', { cart: { ...cart, lines: [{ sku: 'UNKNOWN', quantity: 1 }] } });
  assert.equal(quoted, 0);
  assert.equal(quote.status, 503);
  // An unreadable catalogue is a dependency failure, not an invalid offer.validate success.
  assert.equal(JSON.parse(quote.bytes).code, 'starter_dependency_unavailable');
  assert.equal(quote.cookie, undefined);
});

test('physical return receipt requires the current operator and unambiguous contents', async t => {
  const pool = new pg.Pool();
  const query = t.mock.method(pool, 'query', async () => ({ rows: [] }));
  let authorized = false;
  const actions = composeAdminPortalActions({ pool, sessions: createSessions(false), authorizeOperator: async () => authorized });
  const operator = { ...context, actor: { customerRef: null, operatorRef: reference } };
  const line = { orderItemId: reference, quantity: 1 };
  const input = { returnRef: reference, receivedCondition: 'opened', lines: [line] };
  const receive = () => actions['operator.returnRecordReceipt']!(input, operator);
  assert.deepEqual(await receive(), { ok: false, code: 'operator_required' });
  assert.equal(query.mock.callCount(), 0);
  authorized = true;
  assert.deepEqual(await receive(), { ok: false, code: 'operator_required' });
  assert.equal(query.mock.callCount(), 1);
  for (const invalid of [{ returnRef: reference, note: 'received' }, { ...input, lines: [] },
    { ...input, lines: [line, line] }, { ...input, receivedCondition: undefined }, { ...input, actorUserId: reference }])
    assert.equal(operatorSchemas.returnRecordReceiptInput.safeParse(invalid).success, false);
});

test('return inspection keeps paid positions distinct and separates approval, warehouse and finance evidence', async t => {
  const pool = new pg.Pool();
  const loose = '22222222-2222-4222-8222-222222222222';
  const received = new Date('2026-09-11T08:30:00Z');
  const due = new Date('2026-09-11T09:30:00Z');
  const row = {
    id: reference, order_id: loose, status: 'approved', currency_code: 'EUR', refund_amount_minor: '300',
    refund_mode: 'partial', decided_by: reference, whole_order: false, order_status: 'paid',
    requested_at: received, updated_at: received, contents: { receivedAt: received.toISOString(), lines: [
      { orderItemId: reference, quantity: 1, sku: 'A' }, { orderItemId: loose, quantity: 1, sku: 'A' },
    ] },
    positions: [
      { orderItemId: reference, paidQuantity: 2, sourceOrdinal: 1, lineKey: 'box-a', box: 'BOX #1' },
      { orderItemId: loose, paidQuantity: 1, sourceOrdinal: 2, lineKey: 'loose-a', box: null },
    ],
  };
  t.mock.method(pool, 'query', async (sql: string, values: unknown[]) => {
    if (sql.includes('support_assignment_staff')) return { rows: [{ staff: null }] };
    if (!sql.includes('FROM projected')) return { rows: [row] };
    assert.equal(values.at(-1), 'refund:' + reference);
    return { rows: [{ reference: 'refund:' + reference, kind: 'refund', team: 'payments', priority: 'P1',
      orderId: loose, customerId: null, subscriptionId: null, action: 'inspect_order', witness: reference,
      due, deadline: due, evidence: received }] };
  });
  let authorized = true;
  const reads: string[] = [];
  const actions = composeAdminPortalActions({ pool, sessions: createSessions(false), authorizeOperator: async () => authorized,
    issueReturnRefund: async () => assert.fail('inspection cannot pay'),
    decideReturnStock: {
      async readCondition(id) {
        reads.push(id);
        if (reads.length > 1) throw Error('receipt reader unavailable');
        return 'opened';
      },
      decide: async () => assert.fail('inspection cannot move stock'),
      readDecision: async (returnRequestId, orderItemId) => ({
        returnRequestId, orderItemId, quantity: orderItemId === reference ? 1 : 2,
        disposition: 'quarantine', movement: 'pending',
      }),
    },
  });
  const legacy = { returnRef: reference, locale: config.market.defaultLocale };
  const details = { ...legacy, includeReceiptAndHandoff: true };
  const inspect = async (input: OperationInput<'operator.returnInspect'> = details) => {
    const response = await actions['operator.returnInspect']!(input,
      { ...context, actor: { customerRef: null, operatorRef: reference } });
    assert.ok(response.ok);
    return operatorSchemas.returnInspectResult.parse(response.value);
  };
  const pay = () => actions['operator.returnIssueRefund']!({ returnRef: reference, reason: 'Approved return' },
    { ...context, actor: { customerRef: null, operatorRef: reference } });
  assert.deepEqual(await pay(), { ok: false, code: 'return_refund_review_required' });
  // Already loaded admin clients reject any additional keys in review or finance.
  const legacyReview = {
    mode: 'partial', approvedBy: reference, decision: 'review', balance: null, refunds: [],
    positions: [{ ...row.positions[0], stock: { disposition: 'quarantine', movement: 'pending' } },
      { ...row.positions[1], stock: null }],
    finance: { reference: 'refund:' + reference, ownerId: null, dueAt: due.toISOString() },
  };
  assert.deepEqual((await inspect(legacy)).review, legacyReview);
  assert.deepEqual((await inspect({ ...legacy, includeReceiptAndHandoff: false })).review, legacyReview);
  assert.deepEqual(reads, []);
  const result = await inspect();
  assert.equal(result.currency, 'EUR');
  assert.equal(result.refundAmountMinor, 300);
  assert.deepEqual(result.review, {
    ...legacyReview, receivedCondition: 'opened', finance: { ...legacyReview.finance, proposedId: null },
  });
  assert.deepEqual(reads, [reference]);
  const unavailable = await inspect();
  assert.equal(unavailable.review?.receivedCondition, null);
  assert.deepEqual(unavailable.review?.positions, result.review?.positions);
  assert.equal(unavailable.receivedAt, result.receivedAt);
  Object.assign(row.contents, { receivedAt: null });
  assert.equal(Object.hasOwn((await inspect(legacy)).review!, 'receivedCondition'), false);
  assert.equal((await inspect()).review?.receivedCondition, null);
  row.contents.receivedAt = received.toISOString();
  authorized = false;
  for (const input of [legacy, details]) {
    assert.deepEqual(await actions['operator.returnInspect']!(input,
      { ...context, actor: { customerRef: null, operatorRef: reference } }), { ok: false, code: 'operator_required' });
  }
  assert.deepEqual(reads, [reference, reference]);
  authorized = true;
  row.refund_mode = 'full';
  assert.equal((await inspect()).review?.decision, 'review');
  row.whole_order = true;
  row.contents.lines[0]!.quantity = 2;
  assert.equal((await inspect()).review?.decision, 'request_remaining');
  Object.assign(row, { balance: { status: 'payment_review', currency: 'EUR', remainingMinor: null, groups: [] } });
  assert.equal((await inspect()).review?.decision, 'review');
  assert.deepEqual(await pay(), { ok: false, code: 'return_refund_review_required' });
  const refund = { amountMinor: 300, currency: 'EUR', positions: [
    { sourceOrdinal: 1, lineKey: 'box-a', quantity: 2, amountMinor: 200, vatRateBps: 0, netDeltaMinor: -200, taxDeltaMinor: 0 },
    { sourceOrdinal: 2, lineKey: 'loose-a', quantity: 1, amountMinor: 100, vatRateBps: 0, netDeltaMinor: -100, taxDeltaMinor: 0 },
  ] };
  Object.assign(row, { settled: false, refunds: [{ ...refund, status: 'pending' }],
    balance: { status: 'payment_pending', currency: 'EUR', remainingMinor: null, groups: [] } });
  assert.deepEqual(await pay(), { ok: false, code: 'return_refund_review_required' });
  Object.assign(row, { matches_receipt: true });
  assert.deepEqual(await pay(), { ok: false, code: 'return_refund_review_required' });
  Object.assign(row, { settled: true, refunds: [{ ...refund, status: 'settled' }],
    balance: { status: 'confirmed', currency: 'EUR', remainingMinor: 0, groups: [] } });
  assert.deepEqual(await pay(), { ok: false, code: 'return_refund_review_required' });
  const reconciled = await inspect();
  assert.equal(reconciled.review?.decision, 'settled');
  assert.equal(reconciled.review?.finance, null);
});

test('damaged returns cannot be restocked or have their original quantities overridden', async t => {
  const pool = new pg.Pool();
  t.mock.method(pool, 'query', async () => ({ rows: [{ id: reference, order_id: reference, item_id: reference,
    quantity: 2 }] }));
  const actions = composeAdminPortalActions({ pool, sessions: createSessions(false), authorizeOperator: async () => true,
    decideReturnStock: { readCondition: async () => 'damaged', async decide(command) {
      assert.equal(command.disposition, 'quarantine');
      assert.equal(command.quantity, 2);
      return { ok: true, replayed: false };
    } } });
  const operator = { ...context, actor: { customerRef: null, operatorRef: reference } };
  const input = { returnRef: reference, orderItemId: reference, disposition: 'quarantine' };
  const decide = actions['operator.returnDecideStock']!;
  assert.deepEqual(await decide({ ...input, disposition: 'restock' }, operator), { ok: false, code: 'return_stock_ineligible' });
  assert.deepEqual(await decide({ ...input, quantity: 1 }, operator), { ok: false, code: 'starter_input_invalid' });
  assert.equal((await decide(input, operator)).ok, true);
});

test('scripted operator previews label simulated access and never invent missing stock', async () => {
  const owned = structuredClone(config), [missing, zero] = owned.offer.products;
  delete owned.purchase.stock.quantities[missing!.sku];
  owned.purchase.stock.quantities[zero!.sku] = 0;
  const scenario = 'client_action_pending_reload_return', clock = Date.UTC(2035, 0, 1);
  const script = createFixtureBindings({ scenario, clock: { now: () => clock }, identifierSeed: scenario });
  const { bindings } = fixtureActions(script, reference, owned, clock, false);
  const operator = { ...context, config: owned, actor: { customerRef: null, operatorRef: reference } };
  const stock = await dispatchAction(bindings, 'operator.catalogStockList', { includeSku: 'RELEASED-ONLY' }, operator);
  assert.ok(stock.ok);
  const rows = operatorSchemas.catalogStockListResult.parse(stock.value).items;
  assert.deepEqual(rows.at(-1), { sku: 'RELEASED-ONLY', source: null, availableQuantity: null,
    updatedAt: null, ageSeconds: null, stale: false });
  assert.deepEqual(rows.slice(0, 2), [
    { sku: missing!.sku, source: null, availableQuantity: null, updatedAt: null, stale: false, ageSeconds: null },
    { sku: zero!.sku, source: 'fixture', availableQuantity: 0, updatedAt: null, stale: false, ageSeconds: null },
  ]);
  const diagnostics = await dispatchAction(bindings, 'operator.systemDiagnostics', {}, operator);
  assert.ok(diagnostics.ok);
  assert.deepEqual(operatorSchemas.systemDiagnosticsResult.parse(diagnostics.value).access,
    { mode: 'fixture', omsAddNote: true, customerCorrectEmail: true, notificationOperator: false });

  // Verified live stock override applies strictly to known SKUs in fixture mode and ignores invalid payloads.
  const emptyOwned = structuredClone(config);
  const firstSku = emptyOwned.offer.products[0]!.sku;
  emptyOwned.purchase.stock.quantities[firstSku] = 0;
  const overridden = applyFixtureLiveStock(emptyOwned, JSON.stringify({ [firstSku]: 25, UNKNOWN_SKU: 99 }));
  assert.equal(overridden.purchase.stock.quantities[firstSku], 25);
  assert.equal(Object.hasOwn(overridden.purchase.stock.quantities, 'UNKNOWN_SKU'), false);
  assert.equal(emptyOwned.purchase.stock.quantities[firstSku], 0);
  for (const invalid of ['', 'not-json', '[]', '{}', JSON.stringify({ [firstSku]: -1 }), JSON.stringify({ [firstSku]: 1.5 })]) {
    assert.equal(applyFixtureLiveStock(emptyOwned, invalid), emptyOwned);
  }
  const previousLive = env.OPENLUP_STOREFRONT_LIVE_STOCK;
  env.OPENLUP_STOREFRONT_LIVE_STOCK = JSON.stringify({ [firstSku]: 25 });
  try {
    const liveFixture = fixtureActions(script, reference, emptyOwned, clock, false);
    const liveStockReply = await dispatchAction(liveFixture.bindings, 'operator.catalogStockList', {}, operator);
    assert.ok(liveStockReply.ok);
    const liveRow = operatorSchemas.catalogStockListResult.parse(liveStockReply.value).items.find(item => item.sku === firstSku);
    assert.equal(liveRow?.availableQuantity, 25);
  } finally {
    if (previousLive === undefined) delete env.OPENLUP_STOREFRONT_LIVE_STOCK;
    else env.OPENLUP_STOREFRONT_LIVE_STOCK = previousLive;
  }
});

test('admin metadata and dunning read failures cannot stand in for an active admin or an empty queue', async t => {
  const pool = new pg.Pool();
  t.mock.method(pool, 'query', async () => { throw new Error('offline'); });
  t.mock.method(pool, 'connect', async () => { throw new Error('offline'); });
  const actions = composeAdminPortalActions({ pool, sessions: createSessions(false), authorizeOperator: async () => true });
  const operator = { ...context, actor: { customerRef: null, operatorRef: reference } };
  const customer = { ...context, actor: { customerRef: reference, operatorRef: null } };
  for (const [name, code] of [
    ['operator.workspaceMetadata', 'operator_metadata_unavailable'],
    ['operator.dunningList', 'operator_dunning_unavailable'],
    ['operator.systemDiagnostics', 'operator_diagnostics_unavailable'],
    ['operator.catalogStockList', 'operator_stock_unavailable'],
  ] as const) {
    assert.deepEqual(await actions[name]!({}, customer), { ok: false, code: 'operator_required' });
    assert.deepEqual(await actions[name]!({}, operator), { ok: false, code });
  }
});

test('admin commands refuse missing integrations before any lookup, mutation or session revocation', async t => {
  const pool = new pg.Pool();
  const query = t.mock.method(pool, 'query', async () => ({ rows: [] }));
  const sessions = createSessions(false);
  const revoke = t.mock.method(sessions, 'revokeByPrincipal');
  const actions = composeAdminPortalActions({ pool, sessions, authorizeOperator: async () => true });
  const operator = { ...context, actor: { customerRef: null, operatorRef: reference } };
  for (const [name, input, code] of [
    ['operator.dunningRetry', { operationId: reference }, 'dunning_retry_rail_required'],
    ['operator.returnIssueRefund', { returnRef: reference, reason: 'Damaged' }, 'return_refund_settlement_rail_required'],
    ['operator.refundPreview', { orderRef: reference }, 'return_refund_settlement_rail_required'],
    ['operator.refundCheck', { orderRef: reference }, 'return_refund_settlement_rail_required'],
    ['operator.privacyApproveExport', { requestId: reference }, 'privacy_dsar_export_approval_unavailable'],
    ['operator.privacyExecuteErasure', { requestId: reference }, 'privacy_dsar_erasure_execution_unavailable'],
    ['operator.adminInvite', { email: contact }, 'operator_invite_unavailable'],
    ['operator.adminRemove', { principalId: reference, reason: 'Left' }, 'operator_revoke_unavailable'],
  ] as const) assert.deepEqual(await actions[name]!(input, operator), { ok: false, code });
  assert.equal(query.mock.callCount(), 0);
  assert.equal(revoke.mock.callCount(), 0);
});

test('disconnecting one admin command leaves the others bound and never bypasses membership', async t => {
  const pool = new pg.Pool(), sessions = createSessions(false);
  const query = t.mock.method(pool, 'query', async () => ({ rows: [{ email: contact, role: 'admin' }] }));
  const denied = async (): Promise<never> => assert.fail('unexpected integration call');
  const ports = { retryDunning: denied, decideReturnStock: { readCondition: denied, decide: denied }, issueReturnRefund: denied, approvePrivacyExport: denied,
    executePrivacyErasure: denied, inviteOperator: denied, removeOperator: denied };
  const operator = { ...context, actor: { customerRef: null, operatorRef: reference } };
  const customer = { ...context, actor: { customerRef: reference, operatorRef: null } };
  const commands = [
    ['retryDunning', 'dunningRetry', { operationId: reference }, 'dunning_retry_rail_required'],
    ['decideReturnStock', 'returnDecideStock', { returnRef: reference, orderItemId: reference, disposition: 'quarantine' }, 'return_stock_owner_required'],
    ['issueReturnRefund', 'returnIssueRefund', { returnRef: reference, reason: 'Damaged' }, 'return_refund_settlement_rail_required'],
    ['approvePrivacyExport', 'privacyApproveExport', { requestId: reference }, 'privacy_dsar_export_approval_unavailable'],
    ['executePrivacyErasure', 'privacyExecuteErasure', { requestId: reference }, 'privacy_dsar_erasure_execution_unavailable'],
    ['inviteOperator', 'adminInvite', { email: contact }, 'operator_invite_unavailable'],
    ['removeOperator', 'adminRemove', { principalId: reference, reason: 'Left' }, 'operator_revoke_unavailable'],
  ] as const;
  let active = true;
  const host = { pool, sessions, authorizeOperator: async () => active };
  const connected = composeAdminPortalActions({ ...host, ...ports });
  for (const [missing, key, payload, code] of commands) {
    const { [missing]: _detached, ...remaining } = ports;
    const actions = composeAdminPortalActions({ ...host, ...remaining });
    const metadata = await actions['operator.workspaceMetadata']!({}, operator);
    assert.ok(metadata.ok);
    const caps = operatorSchemas.workspaceMetadataResult.parse(metadata.value).capabilities;
    for (const [, other] of commands) assert.equal(caps[other], key !== other);
    const run = `operator.${key}` as const;
    const before = query.mock.callCount();
    assert.deepEqual(await actions[run]!(payload, operator), { ok: false, code });
    assert.deepEqual(await connected[run]!(payload, customer), { ok: false, code: 'operator_required' });
    active = false;
    assert.deepEqual(await connected[run]!(payload, operator), { ok: false, code: 'operator_required' });
    active = true;
    assert.equal(query.mock.callCount(), before);
  }
});

test('admin metadata follows each binding and staff removal invalidates sessions only after revocation', async t => {
  const pool = new pg.Pool();
  t.mock.method(pool, 'query', async () => ({ rows: [{ email: 'admin@example.test', role: 'admin' }] }));
  const sessions = createSessions(false);
  const target = '22222222-2222-4222-8222-222222222222';
  const calls: string[] = [];
  t.mock.method(sessions, 'revokeByPrincipal', async (id: string) => { calls.push('sessions:' + id); });
  const operator = { ...context, actor: { customerRef: null, operatorRef: reference } };
  const host = { pool, sessions, authorizeOperator: async () => true };
  const actions = composeAdminPortalActions({ ...host,
    approvePrivacyExport: async () => ({ ok: false, code: 'pending' }),
    removeOperator: async input => {
      assert.deepEqual(input, { actorPrincipalId: reference, targetPrincipalId: target, reason: 'Left' });
      calls.push('remove:' + target);
      return { revoked: true };
    },
  });
  const metadata = await actions['operator.workspaceMetadata']!({}, operator);
  assert.ok(metadata.ok);
  const caps = operatorSchemas.workspaceMetadataResult.parse(metadata.value).capabilities;
  assert.deepEqual(caps, { returns: true, communications: true, privacyDsar: true, settings: true, diagnostics: true,
    adminInvite: false, adminRemove: true, dunningRetry: false, returnDecideStock: false, returnIssueRefund: false, privacyApproveExport: true, privacyExecuteErasure: false });
  const remove = (principalId: string) => actions['operator.adminRemove']!({ principalId, reason: 'Left' }, operator);
  assert.deepEqual(await remove(reference), { ok: false, code: 'operator_self_revoke_refused' });
  assert.equal((await remove(target)).ok, true);
  assert.deepEqual(calls, ['remove:' + target, 'sessions:' + target]);
  const invite = composeAdminPortalActions({ ...host, inviteOperator: async input => {
    assert.deepEqual(input, { actorPrincipalId: reference, email: contact, role: 'admin' });
    return { ok: true, principalId: target };
  } });
  assert.deepEqual(await invite['operator.adminInvite']!({ email: contact }, operator), { ok: true,
    value: { principalId: target, email: contact, role: 'admin', membershipState: 'invited' } });
});

test('native payment link preserves its refusal after operator admission', async t => {
  const bindings = pendingBindings();
  bindings.authenticate = async () => ({ ...context.actor, operatorRef: reference });
  const pool = { query: () => assert.fail('Invalid delivery must reach no database read') } as unknown as pg.Pool;
  bindings.actions = composePortalCapabilities(pool, async () => true);
  const server = createApplication(bindings, config).listen(0, '127.0.0.1');
  t.after(() => { server.close(); });
  await once(server, 'listening');
  const port = (server.address() as { port: number }).port;
  for (const [delivery, code] of [[['copy'], 'starter_checkout_bad_request'], ['other', 'starter_input_invalid']] as const) {
    const response = await actionOn(port, 'operator.paymentLink', { orderRef: reference, delivery });
    assert.equal(response.status, 409);
    assert.equal(response.bytes, JSON.stringify({ ok: false, code }));
    assert.equal(response.cookie, undefined);
  }
});

test('operator receipts reject malformed native bounds and command echoes over HTTP', async t => {
  const bindings = pendingBindings();
  bindings.authenticate = async () => ({ ...context.actor, operatorRef: reference });
  const server = createApplication(bindings, config).listen(0, '127.0.0.1');
  t.after(() => { server.close(); });
  await once(server, 'listening');
  const port = (server.address() as { port: number }).port;
  t.mock.method(console, 'error', () => {});
  const selector = { variantId: reference, priceListId: reference };
  const alternate = '22222222-2222-4222-8222-222222222222';
  const unitPriceMinor = 750;
  const amount = { entryId: reference, unitPriceMinor, validFrom: '2035-01-01T00:00:00Z' };
  const readiness = { ready: true, reasons: [] };
  const subscription = { kind: 'derived', revisionId: reference, discountBps: 10_000,
    roundingQuantumMinor: 1, derivedUnitPriceMinor: 0 };
  const preview = { ...selector, outcome: 'preview', inGate: false, current: null, currentCount: 0, subscription,
    readiness, proposed: { unitPriceMinor, readiness }, hasPending: false };
  const pricePreview = { currency: 'XTS', listEffective: true, priceSetup: preview };
  const apply = { ...selector, commandKey: context.commandKey, actorId: reference, previous: null, current: amount };
  const priceApply = { currency: 'XTS', outcome: 'committed', receipt: apply };
  const bundle = { idempotent: false, dryRun: false, code: 'test-bundle' };
  const previewInput = { action: 'price-preview', ...selector, unitPriceMinor };
  const applyInput = { action: 'price-apply', ...selector, unitPriceMinor, policyRevisionId: reference };
  const bundleInput = { action: 'set_target_price', bundleCode: bundle.code, amountMinor: unitPriceMinor };
  const payment = { orderRef: reference, token: recoveryToken, expiresAt: amount.validFrom, emailQueued: false };
  const draftHead = { publicationId: reference, revision: 1, documentDigest: 'a'.repeat(64) };
  const draft = { candidateRef: `v1:${reference}@1/${reference}@1`, candidateDigest: 'a'.repeat(64), issues: [],
    impact: { productId: reference, skuIds: [], priceOperationCount: 0 }, expectedHead: draftHead };
  const bundleList = { total: 1, bundles: [{ code: 'test-bundle', title: 'Bundle', status: 'draft', fulfillmentMode: 'virtual',
    componentCount: 0, hasActiveTargetPrice: false, updatedAt: amount.validFrom }] };
  const transitionInput = { orderRef: reference, confirmed: true, reason: 'Reviewed' };
  const transition = { contractVersion: 'commerce.v0', orderId: reference, replayed: false };
  const returnReceipt = { returnRequestId: reference, replayed: false };
  const shipmentInput = { shipmentRef: reference, confirmed: true };
  const shipment = { contractVersion: 'commerce.fulfillment.v0', fulfillmentOrderId: reference, orderId: reference, replayed: false };
  const hold = { id: reference, orderId: reference, reason: 'manual_support', note: null, createdAt: amount.validFrom, releasedAt: null };
  const holdReceipt = { contractVersion: 'commerce.v0', operationId: alternate, replayed: false };
  const activeHold = { ...holdReceipt, hold: { ...hold, status: 'active' } };
  const releasedHold = { ...holdReceipt, hold: { ...hold, status: 'released', releasedAt: amount.validFrom } };
  const replacementInput = { ...transitionInput, reason: 'damaged' };
  const replacementReceipt = { ...holdReceipt, releasedHoldIds: [],
    operation: { id: alternate, orderId: reference, type: 'replacement_shipment_requested', holdId: null,
      actorUserId: reference, occurredAt: amount.validFrom, payload: {} },
    replacement: { fulfillmentOrderId: alternate, orderId: reference, sequenceNo: 1, replacesFulfillmentOrderId: reference,
      reason: replacementInput.reason, status: 'created' } };
  const cases: ReadonlyArray<readonly [string, ManagedOperation, ActionInput, unknown, unknown, string?]> = [
    ['discount bound', 'operator.catalogPublication', previewInput, pricePreview,
      { ...pricePreview, priceSetup: { ...preview, subscription: { ...subscription, discountBps: 10_001 } } }],
    ['proposed amount bound', 'operator.catalogPublication', previewInput, pricePreview,
      { ...pricePreview, priceSetup: { ...preview, proposed: { unitPriceMinor: 0, readiness } } }],
    ['preview selector', 'operator.catalogPublication', previewInput, pricePreview,
      { ...pricePreview, priceSetup: { ...preview, variantId: alternate } }],
    ['preview amount', 'operator.catalogPublication', previewInput, pricePreview,
      { ...pricePreview, priceSetup: { ...preview, proposed: { unitPriceMinor: 751, readiness } } }],
    ['applied amount', 'operator.catalogPublication', applyInput, priceApply,
      { ...priceApply, receipt: { ...apply, current: { ...amount, unitPriceMinor: 0 } } }],
    ['applied selector', 'operator.catalogPublication', applyInput, priceApply,
      { ...priceApply, receipt: { ...apply, priceListId: alternate } }],
    ['applied command key', 'operator.catalogPublication', applyInput, priceApply,
      { ...priceApply, receipt: { ...apply, commandKey: 'wrong-command-key' } }],
    ['commit mode', 'operator.bundleCommand', bundleInput, bundle, { ...bundle, dryRun: true }],
    ['bundle code', 'operator.bundleCommand', bundleInput, bundle, { ...bundle, code: 'different-bundle' }],
    ['clone code', 'operator.bundleCommand', { action: 'clone', bundleCode: bundle.code, newCode: 'test-clone' },
      { ...bundle, code: 'test-clone', bundleId: alternate }, { ...bundle, bundleId: alternate }],
    ['composition count', 'operator.bundleCommand', { action: 'set_composition', bundleCode: bundle.code,
      components: [{ sku: 'TEST', quantity: 1, isAddon: false }] }, { ...bundle, componentCount: 1 }, { ...bundle, componentCount: 0 }],
    ['bundle persisted status', 'operator.bundles', {}, bundleList,
      { ...bundleList, bundles: [{ ...bundleList.bundles[0], status: 'cancelled' }] }],
    ['draft selected head', 'operator.catalogDrafts', { action: 'prepare', draftId: reference, expectedRevision: 1, expectedHead: draftHead },
      draft, { ...draft, expectedHead: { ...draftHead, documentDigest: 'b'.repeat(64) } }],
    ['payment link target', 'operator.paymentLink', { orderRef: reference, delivery: 'copy' },
      payment, { ...payment, orderRef: alternate }],
    ['payment link delivery', 'operator.paymentLink', { orderRef: reference, delivery: 'copy' },
      payment, { ...payment, emailQueued: true }],
    ['return target', 'operator.returnReject', { returnRef: reference },
      { returnRequestId: reference, status: 'rejected', replayed: false }, { returnRequestId: alternate, status: 'rejected', replayed: false }],
    ['fresh cancellation status', 'operator.cancelUnpaid', transitionInput,
      { ...transition, status: 'cancelled' }, { ...transition, status: 'pending_payment' }, 'value.status'],
    ['fresh external refund status', 'operator.externalRefund', transitionInput,
      { ...transition, status: 'refunded' }, { ...transition, status: 'paid' }, 'value.status'],
    ['fresh return approval status', 'operator.returnApprove', { returnRef: reference },
      { ...returnReceipt, status: 'approved' }, { ...returnReceipt, status: 'requested' }, 'value.status'],
    ['fresh return rejection status', 'operator.returnReject', { returnRef: reference },
      { ...returnReceipt, status: 'rejected' }, { ...returnReceipt, status: 'requested' }, 'value.status'],
    ['fresh hold status', 'operator.hold', { orderRef: reference, reason: hold.reason }, activeHold, releasedHold, 'value.hold.status'],
    ['fresh release status', 'operator.release', { holdRef: reference }, releasedHold, activeHold, 'value.hold.status'],
    ['fresh label status', 'operator.label', { ...shipmentInput, providerKind: 'test', providerTrackingId: 'test-tracking' },
      { ...shipment, status: 'label_created' }, { ...shipment, status: 'packed' }, 'value.status'],
    ['fresh handoff status', 'operator.handoff', shipmentInput,
      { ...shipment, status: 'handed_over' }, { ...shipment, status: 'label_created' }, 'value.status'],
    ['fresh delivery status', 'operator.delivery', { ...shipmentInput, status: 'delivered' },
      { ...shipment, status: 'delivered' }, { ...shipment, status: 'in_transit' }, 'value.status'],
    ['fresh replacement status', 'operator.replacement', replacementInput,
      replacementReceipt, { ...replacementReceipt, replacement: { ...replacementReceipt.replacement, status: 'packed' } }, 'value.replacement.status'],
  ];
  for (const [label, operation, input, good, bad, field] of cases) {
    await t.test(label, async t => {
      const log = field && t.mock.method(console, 'error', () => {});
      for (const [value, status] of [[good, 200], [bad, 503]] as const) {
        bindings.actions[operation] = async (_, current) => {
          current.setCookie?.('response-test=staged');
          return { ok: true, value, ...(isRecord(value) && typeof value.replayed === 'boolean' ? { replayed: value.replayed } : {}) };
        };
        const response = await actionOn(port, operation, input);
        assert.equal(response.status, status, response.bytes);
        assert.deepEqual(response.cookie, status === 200 ? ['response-test=staged'] : undefined);
        if (status === 503) {
          const refusal = JSON.parse(response.bytes);
          assert.equal(refusal.code, 'starter_response_invalid');
          if (field && log) {
            assert.equal(refusal.field, field);
            assert.ok(log.mock.calls[0]?.arguments[0].includes(`Observed: ${operation} at ${field}.`));
          }
        }
      }
    });
  }
  for (const [operation, input, value] of [
    ['operator.cancelUnpaid', transitionInput, { ...transition, status: 'paid', replayed: true }],
    ['operator.externalRefund', transitionInput, { ...transition, status: 'fulfilled', replayed: true }],
    ['operator.hold', { orderRef: reference, reason: hold.reason }, { ...releasedHold, replayed: true }],
    ['operator.label', { ...shipmentInput, providerKind: 'test', providerTrackingId: 'test-tracking' },
      { ...shipment, fulfillmentOrderId: alternate, status: 'delivered', replayed: true }],
  ] as const) {
    const replay = { ok: true, value, replayed: true } as const;
    bindings.actions[operation] = async () => replay;
    assert.deepEqual(await actionOn(port, operation, input), { status: 200, bytes: JSON.stringify(replay), cookie: undefined });
  }
});

test('HTTP checks each checkout payment and recovery success branch', async t => {
  const fixtures = pendingBindings();
  fixtures.authenticate = async () => ({ ...context.actor, customerRef: reference, principalRef: reference });
  const server = createApplication(fixtures, config).listen(0, '127.0.0.1');
  t.after(() => { server.close(); });
  await once(server, 'listening');
  const port = (server.address() as { port: number }).port;
  const createdAt = '2035-01-01T00:00:00Z';
  const total = { amountMinor: 1200, currency: 'XTS' };
  const order = { orderRef: reference, status: 'pending_payment', total };
  const timed = { orderRef: 'a'.repeat(64), status: 'pending_payment', createdAt, updatedAt: createdAt };
  const fixtureTax = { amountMinor: 0, currency: total.currency };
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
  const cases: ReadonlyArray<readonly [
    typeof operations[number], Record<string, unknown>, Record<string, unknown>, Record<string, unknown>,
  ]> = [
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
    ...([
      ['checkout.create', createInput],
      ['checkout.read', { orderRef: timed.orderRef, token: recoveryToken }],
      ['checkout.continuation', { action: 'resume' }],
    ] as const).flatMap(([operation, input]) => [
      [operation, input, { ...timed, token: recoveryToken, total, tax: fixtureTax },
        { ...timed, token: recoveryToken, total, tax: { ...fixtureTax, amountMinor: -1 } }] as const,
      [operation, input, { ...timed, token: recoveryToken, total, tax: fixtureTax },
        { ...timed, token: recoveryToken, total, tax: { ...fixtureTax, currency: 'USD' } }] as const,
    ]),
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

test('account and catalogue HTTP contracts preserve response bytes and reject malformed success branches', async t => {
  const bindings = pendingBindings();
  const customer = { customerRef: reference, principalRef: reference, operatorRef: null };
  let actor: ActionContext['actor'] = customer;
  bindings.authenticate = async () => actor;
  const server = createApplication(bindings, config).listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const { port } = server.address() as { port: number };
  const date = '2035-01-01T00:00:00Z';
  const total = { amountMinor: 123, currency: config.market.currency };
  const order = { orderId: reference, status: 'pending_payment', total, createdAt: date, recoverableCheckout: true };
  const account = { profile: null, subscriptionControl: null, renewal: null, subscriptionEditors: [],
    accountEvents: null, fullProjection: { ok: false, code: 'starter_account_projection_binding_required' } };
  const invoice = { kind: 'found', accountRef: reference, orderId: reference, buyerSnapshot: null, documents: [{
    documentRef: reference, invoiceRef: 'invoice-example', parentDocumentRef: null, role: 'correction', status: 'issued',
    issuedAt: '2035-01-01 00:00:00+00', clearance: null, documentKind: null, artifact: 'correction',
    providerDocumentNumber: null, totalGrossMinor: -123, currency: total.currency, emailState: 'not_requested',
    isCurrent: true, createdAt: date, downloadAvailable: true,
  }] };
  const download = { contentType: 'application/pdf', fileName: 'invoice.pdf', base64: 'Zml4dHVyZQ==' };
  const lifecycle = { actorId: reference, idempotencyKey: context.commandKey, outcome: 'applied', subscriptionId: reference,
    commandFingerprint: 'a'.repeat(64), originalState: 'active', nextCycleAt: date, revision: '2', eventId: reference };
  const applied = { status: 'noop', subscriptionId: reference, action: 'update_bundle', subscriptionStatus: 'active',
    nextCycleAt: date, templateVersion: 2, eventId: null };
  const edit = { request: { subscriptionId: reference, action: 'update_bundle', coreLines: [{ variantId: reference, qty: 1 }],
    compositionConstraint: {} } };
  const blocked = { preview: { subscriptionId: reference, action: 'update_bundle', canApply: false, blockedReason: 'cycle_locked',
    nextCycleAt: date, editCutoffAt: null, templateVersion: 2 },
    lockedCycle: { locked: true, status: 'blocked_preflight' },
    futureTemplate: { templateVersion: 2, effectiveCycleAt: date, priceAgreementPolicy: 'lock_until_edit' } };
  const currentTotal = { ...total, amountMinor: 2000 }, newTotal = { ...total, amountMinor: 2500 };
  const delta = { ...total, amountMinor: 500 }, quoteHash = 'a'.repeat(64);
  const priced = { ...blocked, preview: { ...blocked.preview, canApply: true, blockedReason: null },
    currentTotal, newTotal, delta, quoteHash, quoteExpiresAt: date,
    packageEdit: { currentRecurringPrice: currentTotal, newRecurringPrice: newTotal, delta, quoteHash,
      effectiveCycleAt: date, priceAgreementPolicy: 'lock_until_edit' } };
  const wrongDelta = { ...delta, amountMinor: 1 };
  const invoiceWithDatabaseDateStyle = { ...invoice, documents: [{ ...invoice.documents[0]!,
    issuedAt: '01/01/2035 00:00:00 UTC', createdAt: '01/01/2035 00:00:00 UTC' }] };
  const invoiceAt = (stamp: string) => ({ ...invoice, documents: [{ ...invoice.documents[0]!, issuedAt: stamp, createdAt: stamp }] });
  // Captured from PostgreSQL 16 timestamptz::text in each DateStyle and field order, with named,
  // numeric and local-mean-time zones, fractions, BC and infinity.
  const databaseStamps = ['1997-12-07 13:07:16.5+05:30', '0044-03-15 04:07:02-07:52:58 BC', '12/06/1997 23:37:16.5 PST',
    '07/12/1997 11:37:16.5 +04', 'Sat Dec 06 23:37:16.5 1997 PST', 'Sun 07 Dec 13:07:16.5 1997 IST',
    'Fri 15 Mar 04:07:02 0044 LMT BC', '17.12.2035 00:00:00 UTC', '01/02/2035 05:00:00 +5', '29.02.2024 23:59:59.999999 UTC',
    '12345-06-01 00:00:00+00', '280000-01-01 00:00:00+00', '294277-01-02 00:59:59+25', '2030-02-04 12:00:00-100:30', '12/06/1997 23:37:16.5 +100:30', '4713-11-24 00:00:00+00 BC', '0001-02-29 12:00:00+00 BC', '0005-02-29 12:00:00+00 BC',
    'infinity', '-infinity'];
  // Shapes PostgreSQL can never emit as timestamptz text: impossible calendar dates and clock values.
  const impossibleStamps = ['2035-13-01 00:00:00+00', '2035-00-00 99:99:99+00', '2035-02-29 00:00:00+00',
    '30.02.2035 00:00:00 UTC', '31/31/2035 00:00:00 UTC', 'Mon Feb 30 00:00:00 2035 UTC', '2035-01-01 24:00:00+00',
    '0004-02-29 00:00:00+00 BC', '1900-02-29 00:00:00+00', '0000-01-01 00:00:00+00',
    '9007199254740993-02-29 00:00:00+00'];
  const method = { scope: 'any', methodKind: 'test', lastSelectedAt: date };
  const delivery = { scope: 'any', deliveryKind: 'courier', providerKind: 'test', carrierKind: 'test',
    carrierCode: 'test', serviceCode: 'test', pickupPoint: null, lastSelectedAt: date };
  const profile = { profileId: reference, label: null, fullName: 'Example Buyer', email: contact, phone: null,
    companyName: null, taxId: null, isDefault: true, createdAt: date, updatedAt: date };
  const address = { addressId: reference, kind: 'shipping', label: null, recipientName: null, contactPhone: null,
    companyName: null, taxId: null, line1: 'Example', line2: null, city: 'Example', postalCode: '12345',
    country: config.market.country, isDefault: false, deliveryNotes: null, courierInstructions: null,
    lastUsedAt: null, createdAt: date, updatedAt: date };
  const defaults = { version: 'commerce.customer_defaults_snapshot.v1', clientId: reference, redactedFields: ['contact'],
    payment: { available: false, scope: null, methodKind: null, source: 'customer_payment_preferences', applied: false },
    addresses: { hasDefaultShippingAddress: false, defaultShippingAddressId: null, hasDefaultBillingAddress: false,
      defaultBillingAddressId: null, hasDefaultOrdererProfile: false, defaultOrdererProfileId: null, hasDeliveryNotes: false,
      hasCourierInstructions: false, source: 'customer_address_profiles', applied: false } };
  const consent = { contractVersion: 'customer.communication_preferences.v1', contact: null,
    marketingNewsletter: { purpose: 'marketing_newsletter', state: 'denied', granted: false,
      source: null, reason: null, capturedAt: null, updatedAt: null } };
  const returns = { returnRequestId: reference, status: 'requested', replayed: true };
  const saved = { ...applied, status: 'replayed', nextCycleAt: null, shippingAddressId: null, eventId: reference };
  const changedAddress = { outcome: 'applied_from_next_parcel', appliesFrom: 'next_parcel', futureDestinationId: reference,
    replayed: false, currentParcel: { outcome: 'skipped', reason: null, orderId: null, shipmentId: null, destinationId: null } };
  const product = { ...config.offer.products[0]!, variantTitle: 'Published', minQuantity: 2, attributes: { published: ['yes'] } };
  const sizedContext = { subscriptionId: reference, clientId: reference, binding: 'sized.v1', templateVersion: 2, cadenceDays: 30,
    compositionConstraint: null, nextCycleAt: date, paidCycleCount: 0, marker: null, lines: [], graduationLines: [] };
  const cases: ReadonlyArray<readonly [ManagedOperation, ActionInput, unknown, unknown]> = [
    ['account.read', {}, account, { ...account, subscriptionEditors: undefined }],
    ['account.read', { saveOfferFor: reference }, { ...account, saveOffer: null }, account],
    ['account.orders', { orderRef: null }, { orders: [order] }, { order }],
    ['account.orders', { orderRef: reference, orderId: false }, { order }, { orders: [order] }],
    ['account.consent', {}, consent, { ...consent, contact: { contactId: reference } }],
    ['account.consent', { granted: false }, null, { marketingNewsletter: false }],
    ['account.billing', { action: 'read' }, { contractVersion: 'customer.billing.v1', ordererProfiles: [profile] },
      { contractVersion: 'customer.billing.v1', ordererProfiles: [{ ...profile, isDefault: null }] }],
    ['account.addresses', { action: 'read' }, { contractVersion: 'customer.addresses.v1', ordererProfiles: [profile],
      addresses: [address], billingProfilesAvailable: true }, { contractVersion: 'customer.addresses.v1',
      ordererProfiles: [profile], addresses: [{ ...address, lastUsedAt: false }], billingProfilesAvailable: true }],
    ['account.defaults', { checkoutKind: 'one_time' }, defaults, { ...defaults, payment: { ...defaults.payment, applied: true } }],
    ['account.paymentPreference', { action: 'read' }, { preferences: [method] }, { preference: method }],
    ['account.paymentPreference', { action: 'save', scope: 'any', methodKind: 'test' }, { preference: method }, { preferences: [method] }],
    ['account.deliveryPreference', { action: 'read' }, { preferences: [delivery] }, { preferences: [{ ...delivery, deliveryKind: 'parcel-locker' }] }],
    ['account.deliveryPreference', { action: 'save', ...delivery, lastSelectedAt: undefined }, { preference: delivery }, { preferences: [delivery] }],
    ['account.profile', { firstName: null }, { contractVersion: 'customer.self_service.v1', profile: {
      clientId: reference, email: contact, firstName: null, lastName: null, phone: null, lifecycleStage: 'customer',
    } }, { contractVersion: 'customer.self_service.v1', profile: { clientId: reference } }],
    ['account.invoiceCorrection', { invoiceId: reference, reason: 'Correction' }, { contractVersion: 'customer.billing.v1', eventId: reference },
      { contractVersion: 'customer.billing.v1', eventId: 'invalid' }],
    ['account.invoice', { orderRef: reference }, invoice, { ...download, ...invoice, documents: [{ ...invoice.documents[0], role: false }] }],
    ['account.invoice', { orderRef: reference }, invoiceWithDatabaseDateStyle,
      { ...invoiceWithDatabaseDateStyle, documents: [{ ...invoiceWithDatabaseDateStyle.documents[0], createdAt: 2035 }] }],
    ['account.invoice', { orderRef: reference }, invoiceWithDatabaseDateStyle,
      { ...invoiceWithDatabaseDateStyle, documents: [{ ...invoiceWithDatabaseDateStyle.documents[0], createdAt: 'not a timestamp' }] }],
    ['account.invoice', { orderRef: reference }, invoiceWithDatabaseDateStyle,
      { ...invoiceWithDatabaseDateStyle, documents: [{ ...invoiceWithDatabaseDateStyle.documents[0], issuedAt: '' }] }],
    ...databaseStamps.map(stamp => ['account.invoice', { orderRef: reference }, invoiceAt(stamp), invoiceAt('0')] as const),
    ...impossibleStamps.map(stamp => ['account.invoice', { orderRef: reference }, invoice, invoiceAt(stamp)] as const),
    ['account.invoice', { orderRef: reference, documentRef: reference }, download, invoice],
    ['subscription.savedAddress', { subscriptionRef: reference, savedAddressId: 'retained' }, saved, { ...saved, eventId: null }],
    ['subscription.address', { subscriptionRef: reference, recipientName: 'Example', phone: '123456',
      line1: 'Example', city: 'Example', postalCode: '12345', countryCode: config.market.country },
      changedAddress, { ...changedAddress, currentParcel: { ...changedAddress.currentParcel, orderId: false } }],
    ['subscription.command', { subscriptionRef: reference, action: 'skip' }, lifecycle, applied],
    ['subscription.command', edit, applied, lifecycle],
    ['subscription.preview', edit, blocked, { ...blocked, quoteHash: 'invalid' }],
    ['subscription.preview', edit, priced, { ...priced, newTotal: { ...newTotal, amountMinor: 1 } }],
    ['subscription.preview', edit, priced, { ...priced, delta: wrongDelta, packageEdit: { ...priced.packageEdit, delta: wrongDelta } }],
    ['subscription.catalog', { subscriptionRef: reference, mode: 'classic' }, { candidates: [] }, { candidates: [], context: sizedContext }],
    ['subscription.catalog', { subscriptionRef: reference, mode: 'sized' }, { context: sizedContext, candidates: [] }, { candidates: [] }],
    ['subscription.cancelDirect', { subscriptionRef: reference }, lifecycle, { ...lifecycle, revision: null }],
    ['subscription.cancelFeedback', { subscriptionRef: reference, cancelCommandKey: context.commandKey, reasonCode: 'other' },
      { status: 'recorded' }, { status: 'applied' }],
    ['subscription.acceptSaveOffer', { subscriptionRef: reference, generation: 'a'.repeat(64), kind: 'skip' },
      { ...lifecycle, outcome: 'replayed' }, { ...lifecycle, commandFingerprint: false }],
    ['return.request', { orderRef: reference, reasonCode: 'damaged', lines: [{ orderItemId: reference, quantity: 1 }] },
      returns, { ...returns, replayed: 'true' }],
    ['storefront.catalogue', {}, { products: [product] }, { products: [{ ...product, attributes: { published: 1 } }] }],
    ['catalogue.demoTarget', {}, { marked: false, configurationId: config.id }, { marked: 'false', configurationId: config.id }],
  ];

  const cookie = 'account-witness=value; Path=/; HttpOnly';
  const diagnostics: string[] = [];
  t.mock.method(console, 'error', (message: string) => diagnostics.push(message));
  for (const [operation, input, value, broken] of cases) {
    await t.test(operation + ' ' + JSON.stringify(input), async () => {
      const expected = { ok: true, value, replayed: false } as const;
      let answer: unknown = expected;
      const keys: string[] = [];
      bindings.actions[operation] = async (original, ctx) => {
        assert.deepEqual(original, JSON.parse(JSON.stringify(input)));
        keys.push(ctx.commandKey);
        ctx.setCookie?.(cookie);
        return answer as ActionResult;
      };
      assert.equal(operationTypes[operation as TypedOperation].input.safeParse(JSON.parse(JSON.stringify(input))).success, true);
      assert.deepEqual(await actionOn(port, operation, input), { status: 200, bytes: JSON.stringify(expected), cookie: [cookie] });
      answer = { ...expected, value: broken };
      const response = await actionOn(port, operation, input);
      assert.equal(response.status, 503, response.bytes);
      assert.equal(response.cookie, undefined);
      assert.ok(uncertainAction(JSON.parse(response.bytes)));
      assert.equal(JSON.parse(response.bytes).code, 'starter_response_invalid');
      assert.deepEqual(keys, [context.commandKey, context.commandKey]);
      assert.match(diagnostics.at(-1) ?? '', new RegExp(operation.replace('.', '\\.') + ' at value'));
      assert.doesNotMatch(diagnostics.at(-1) ?? '', /buyer@example|account-witness|test-command-123456/u);
    });
  }
  actor = { customerRef: null, operatorRef: reference };
  assert.deepEqual(JSON.parse((await actionOn(port, 'account.read', { saveOfferFor: false })).bytes),
    { ok: false, code: 'customer_session_required' });
  actor = { ...customer, kind: 'delegate' };
  assert.deepEqual(JSON.parse((await actionOn(port, 'storefront.catalogue', { wrong: true })).bytes),
    { ok: false, code: 'starter_principal_not_admitted' });
  actor = customer;
  delete bindings.actions['storefront.catalogue'];
  assert.deepEqual(JSON.parse((await actionOn(port, 'storefront.catalogue', {})).bytes),
    { ok: false, code: 'host_binding_required' });
});

test('checkout.create validates request fields before resolving an unknown-SKU catalogue', async () => {
  const bindings = pendingBindings();
  let catalogueWalks = 0;
  let boundCalls = 0;
  bindings.resolveCatalogue = async () => {
    catalogueWalks++;
    return { ok: true, value: { products: [] } };
  };
  bindings.actions['checkout.create'] = async () => {
    boundCalls++;
    return { ok: true, value: null };
  };
  const result = await dispatchAction(bindings, 'checkout.create', {
    cart: { ...cart, lines: [{ sku: 'UNKNOWN-SKU', quantity: config.offer.minUnits }] },
  }, context);
  assert.equal(result.ok, false);
  assert.equal(result.code, 'starter_input_invalid');
  assert.equal(catalogueWalks, 0);
  assert.equal(boundCalls, 0);
});

test('resolveOwnedPaymentComposition picks up ownedPaymentAdapters and ownedPaymentElement and refuses multiple adapters', () => {
  const adapter = { capabilities: { providerKind: 'fixture_pay' } } as unknown as NonNullable<Parameters<typeof resolveOwnedPaymentComposition>[0]>['ownedPaymentAdapters'] extends readonly (infer T)[] | undefined ? T : never;
  const element = { modulePath: '/assets/payment-element.mjs', csp: {} } as unknown as NonNullable<Parameters<typeof resolveOwnedPaymentComposition>[0]>['ownedPaymentElement'];
  assert.deepEqual(resolveOwnedPaymentComposition({ ownedPaymentAdapters: [], ownedPaymentElement: element }), {
    configuredPaymentAdapter: undefined,
    paymentElement: undefined,
  });
  assert.deepEqual(resolveOwnedPaymentComposition({ ownedPaymentAdapters: [adapter], ownedPaymentElement: element }), {
    configuredPaymentAdapter: adapter,
    paymentElement: element,
  });
  assert.throws(
    () => resolveOwnedPaymentComposition({ ownedPaymentAdapters: [adapter, adapter] }),
    /starter_multiple_payment_adapters_unsupported/,
  );
});

test('checkout.recoveryStart reads sandboxRecoveryPolicy.buyerLifetimeMs for token expiry', async t => {
  const originalLifetimeMs = sandboxRecoveryPolicy.buyerLifetimeMs;
  const createdAt = new Date().toISOString();
  let issuedExpiresAt: string | undefined;
  const settings = { inventory_renewal_protection: config.inventory.renewalProtection,
    checkout_recovery_reminders: config.checkoutRecoveryReminders };
  const query = async (sql: string, values?: unknown[]) => {
    if (sql.includes('pg_roles')) return { rows: [{ login: 'starter_runtime', role: 'starter_runtime', rolsuper: false, rolbypassrls: false, rolcreaterole: false, rolcreatedb: false, rolreplication: false, is_db_owner: false }] };
    if (sql.includes('commerce_record_checkout_attempt')) return { rows: [{ present: true, executable: true }] };
    if (sql.includes('FROM public.commerce_settings')) return { rows: [{ value_text: JSON.stringify(settings[values?.[0] as keyof typeof settings]) }] };
    if (sql.includes('invoicing_capture_duty_with_buyer')) return { rows: [{ ready: true }] };
    if (sql.includes('pg_has_role')) return { rows: [{ allowed: true }] };
    if (sql.includes('customer_checkout_recovery_find_as_actor')) {
      return { rows: [{ result: { orderId: reference, mode: 'one_time_order', subscriptionId: null, createdAt, clientHasLiveOrPendingSubscription: false } }] };
    }
    if (sql.includes('customer_checkout_recovery_token_issue_as_actor')) {
      issuedExpiresAt = String(values?.[2]);
      return { rows: [{ result: reference }] };
    }
    return { rows: [] };
  };
  t.mock.method(pg.Pool.prototype, 'query', query);
  t.mock.method(pg.Pool.prototype, 'connect', async () => ({ query, release() {} }));
  const nativeConfig = structuredClone(config);
  nativeConfig.features.normalizedIngest = false;
  nativeConfig.features.partners = false;
  sandboxRecoveryPolicy.buyerLifetimeMs = 1_800_000;
  const bindings = await composeNativeBindings('postgresql://unused.invalid/none', { secureCookies: false, originFor: () => null }, nativeConfig);
  try {
    const result = await bindings.actions['checkout.recoveryStart']!({ orderRef: reference }, {
      ...context,
      config: nativeConfig,
      actor: { principalRef: reference, customerRef: reference, operatorRef: null },
    });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(Date.parse(issuedExpiresAt ?? ''), Date.parse(createdAt) + 1_800_000);
    sandboxRecoveryPolicy.buyerLifetimeMs = 86_400_001;
    await assert.rejects(
      () => bindings.actions['checkout.recoveryStart']!({ orderRef: reference }, {
        ...context,
        config: nativeConfig,
        actor: { principalRef: reference, customerRef: reference, operatorRef: null },
      }),
      /checkout_link_policy_invalid/,
    );
  } finally {
    sandboxRecoveryPolicy.buyerLifetimeMs = originalLifetimeMs;
    await bindings.close?.();
  }
});

test('operationTypes match tracking.read, research.submit, and ingest.submit form payloads (#1661)', () => {
  const ops = operationTypes;
  assert.equal(ops['tracking.read'].input.safeParse({ shipmentRef: 'shp_1', grant: 'grant_1' }).success, true);
  assert.equal(ops['tracking.read'].input.safeParse({ token: 't', orderRef: 'o' }).success, false);
  assert.equal(
    ops['research.submit'].input.safeParse({
      view: 'acquisition_survey_v1',
      caseReference: 'case_1',
      surveyType: 'consumer',
      responseData: { feedback: 'helpful' },
    }).success,
    true,
  );
  assert.equal(ops['research.submit'].input.safeParse({ topic: 'sleep', notes: 'n' }).success, false);
  assert.equal(ops['ingest.submit'].input.safeParse({ order: { externalOrderId: 'ext-1' } }).success, true);
  assert.equal(ops['ingest.submit'].input.safeParse({ source: 'shopify', payload: {} }).success, false);
});

test('a valid v2 selection is refused before quote or payment when the store has not opted in', async () => {
  const sku = config.offer.products[0]!.sku;
  const cart = { schemaVersion: 2, configuration: config.id,
    lines: [{ lineKey: 'a', sku, quantity: 1, mode: 'subscription' }, { lineKey: 'b', sku, quantity: 1, mode: 'one_time' }],
    subscription: { offerVersion: 'classic', cadenceDays: 28 } };
  const bindings = pendingBindings();
  let calls = 0;
  for (const operation of ['offer.validate', 'checkout.create'] as const) {
    const result = await dispatchAction({ ...bindings, actions: {
      [operation]: async () => { calls++; return { ok: false, code: 'unexpected' }; },
    } }, operation, { cart, configuration: config.id, acquisitionCapability: 'subscription-acquisition.v1' }, context);
    assert.deepEqual(result, { ok: false, code: 'purchase_mode_unavailable' });
  }
  assert.equal(calls, 0);
});

test('v2 typed callers retain line identity and require the host acknowledgment on every mode', () => {
  const once = { lineKey: 'b', mode: 'one_time', sku: cart.lines[0].sku, quantity: 1 };
  const recurring = { ...once, lineKey: 'a', mode: 'subscription' };
  const single = { schemaVersion: 2, configuration: config.id, lines: [once] };
  const mixed = { ...single, lines: [recurring, once], subscription: { offerVersion: 'classic', cadenceDays: 28 } };
  const capability = { acquisitionCapability: 'subscription-acquisition.v1' };
  const submit = { ...createInput, ...capability, quoteAcceptance: 'test-review' };
  for (const selection of [single, mixed]) {
    const offer = { cart: selection, ...capability };
    const accepted = { ...submit, cart: selection };
    assert.deepEqual(purchaseSelectionInputs.offer.parse(offer).cart, selection);
    assert.deepEqual(purchaseSelectionInputs.checkout.parse(accepted).cart, selection);
    assert.equal(purchaseSelectionInputs.checkout.safeParse({ ...accepted, quoteAcceptance: '' }).success, false);
    assert.equal(purchaseSelectionInputs.checkout.safeParse({ ...accepted, configuration: 'other' }).success, false);
    assert.equal(operationTypes['checkout.create'].input.safeParse(accepted).success, false);
  }
  assert.equal(purchaseSelectionInputs.offer.safeParse({ cart: mixed }).success, false);
  assert.equal(purchaseSelectionInputs.checkout.safeParse({ ...submit, cart: mixed, acquisitionCapability: undefined }).success, false);
});

test('dispatchAction populates quoteProducts via resolveCatalogue for bundle edit preview and command (UI-2)', async () => {
  const bindings = pendingBindings();
  const publishedSku = { ...config.offer.products[0]!, sku: 'PUBLISHED-BUNDLE-COMP' };
  let resolves = 0;
  bindings.resolveCatalogue = async () => {
    resolves += 1;
    return { ok: true, value: { products: [...config.offer.products, publishedSku] } };
  };
  for (const operation of ['subscription.preview', 'subscription.command'] as const) {
    bindings.actions[operation] = async (_input, bound) => ({
      ok: true, value: bound.quoteProducts?.map(item => item.sku) ?? null,
    });
  }
  const customerContext: ActionContext = {
    ...context,
    actor: { customerRef: reference, principalRef: reference, operatorRef: null },
  };
  const bundleReq = {
    request: {
      subscriptionId: reference, expectedTemplateVersion: 1, action: 'edit_checkout_bundle',
      bundleLineKey: 'box', choices: [{ sku: publishedSku.sku, quantity: 1 }],
    },
  };
  for (const operation of ['subscription.preview', 'subscription.command'] as const) {
    const res = await dispatchAction(bindings, operation, bundleReq, customerContext);
    assert.ok(res.ok);
    assert.ok(Array.isArray(res.value) && res.value.includes('PUBLISHED-BUNDLE-COMP'));
  }
  assert.equal(resolves, 2);
  const classicRes = await dispatchAction(bindings, 'subscription.preview', {
    request: { subscriptionId: reference, planDays: 28, base: [], addons: [], expectedTemplateVersion: 1 },
  }, customerContext);
  assert.deepEqual(classicRes, { ok: true, value: null });
  assert.equal(resolves, 2);
});

test('communications outbox is read-only even for older operator clients', async t => {
  const pool = new pg.Pool();
  const query = t.mock.method(pool, 'query', async () => ({ rows: [] }));
  let authorized = false;
  const actions = composeAdminPortalActions({ pool, sessions: createSessions(false), authorizeOperator: async () => authorized });
  const operator = { ...context, actor: { customerRef: null, operatorRef: reference } };
  const replay = () => actions['operator.commsOutboxReplay']!({ outboxId: reference }, operator);
  const preview = () => actions['operator.commsPreview']!({ templateKey: 'order.paid' }, operator);
  const history = () => actions['operator.commsHistory']!({ scope: 'order', reference }, operator);
  const copy = () => actions['operator.commsCopy']!({ messageId: reference, reason: 'customer_request', confirmed: true }, operator);
  for (const call of [preview, replay, history, copy]) assert.deepEqual(await call(), { ok: false, code: 'operator_required' });
  authorized = true;
  for (const invalid of [{ reason: 'customer_request' }, { confirmed: true }, { confirmed: false, reason: 'customer_request' },
    { confirmed: true, reason: 'customer_request', recipient: 'other@example.invalid' }]) {
    assert.deepEqual(await actions['operator.commsCopy']!({ messageId: reference, ...invalid }, operator),
      { ok: false, code: 'starter_input_invalid' });
  }
  assert.deepEqual(await copy(), { ok: false, code: 'starter_outbox_read_only' });
  assert.deepEqual(await replay(), { ok: false, code: 'starter_outbox_read_only' });
  assert.deepEqual(await preview(), { ok: false, code: 'starter_template_preview_unavailable' });
  assert.equal(query.mock.callCount(), 0, 'no event is read, claimed or reset, regardless of type or status');
  assert.deepEqual(await actions['operator.commsOutboxList']!({}, operator), { ok: true, value: { items: [] } });
  assert.equal(query.mock.callCount(), 1);
  assert.match(String(Array.from(query.mock.calls[0]!.arguments)[0]), /^\s*SELECT /);
});

test('sale eligibility can be empty without invalidating the shell or changing editor products', async () => {
  const store = structuredClone(config);
  let mode = 'protect', parcels = true, reads = 0;
  const catalogue = composeCatalogueStorefront({ async run(work) {
    return work({ async query(sql) {
      if (sql.includes('subscription_delivery_alignment_get_mode')) {
        reads++;
        if (mode === 'failed') throw new Error('test failure');
        return { rows: [{ mode: mode || null, parcels }] };
      }
      assert.match(sql, /FROM public\.catalog_skus/u);
      return { rows: [{ count: 0 }] };
    } });
  } }, legacyCataloguePage);
  const sale = () => catalogue.action({}, { ...context, config: store });
  const original = { ok: true, value: { products: store.offer.products } };
  assert.deepEqual(await sale(), original);
  assert.equal(reads, 0);
  store.purchase.deliveryAlignment = 'auto_align';
  const products = store.offer.products.map(item => ({ ...item, permittedPurchaseModes: ['subscription' as const] }));
  store.offer.products = products;
  assertConfig(store);
  assert.deepEqual(await sale(), { ok: true, value: { products: [] } });
  assert.equal(reads, 1);
  assert.deepEqual(await catalogue.resolveCatalogue(store), { ok: true, value: { products } });
  assert.equal(reads, 1);
  assertConfig(store);
  store.offer.products = [config.offer.products[0]!, ...products.slice(1)];
  for (mode of ['off', '', 'protect']) {
    const expected = { ok: true, value: { products: [{ ...store.offer.products[0], permittedPurchaseModes: ['one_time'] }] } };
    assert.deepEqual(await sale(), expected);
    assert.deepEqual(await catalogue.resolveSaleCatalogue(store), expected);
  }
  mode = 'auto_align';
  assert.deepEqual(await sale(), { ok: true, value: { products: store.offer.products } });
  parcels = false;
  assert.deepEqual(await sale(), { ok: true, value: { products: [{ ...store.offer.products[0], permittedPurchaseModes: ['one_time'] }] } },
    'a store that cannot prepare a parcel sells no subscription that waits for one');
  mode = 'failed';
  assert.equal((await sale()).ok, false);
  assertConfig(store);
});

test('operator.stockCount requires explicitly declared manual stock ownership before touching PostgreSQL', async t => {
  assert.deepEqual(resolveOwnedStockCountAuthority(undefined), { kind: 'unavailable' });
  assert.deepEqual(resolveOwnedStockCountAuthority({ mode: 'sandbox', registry: null }), { kind: 'unmarked' });
  assert.deepEqual(resolveOwnedStockCountAuthority({ mode: 'sandbox', registry: null, stockAuthority: 'other' }), { kind: 'unmarked' });
  assert.deepEqual(resolveOwnedStockCountAuthority({ mode: 'provider', registry: null, stockAuthority: 'manual' }), { kind: 'provider_owned' });
  assert.deepEqual(resolveOwnedStockCountAuthority({ mode: 'sandbox', registry: {}, stockAuthority: 'manual' }), { kind: 'provider_owned' });
  assert.deepEqual(resolveOwnedStockCountAuthority({ mode: 'sandbox', registry: null, stockAuthority: 'provider' }), { kind: 'provider_owned' });
  assert.deepEqual(resolveOwnedStockCountAuthority({ mode: 'sandbox', registry: null, stockAuthority: 'manual' }, [{} as never]), { kind: 'provider_owned' });
  assert.deepEqual(resolveOwnedStockCountAuthority({ mode: 'sandbox', registry: null, stockAuthority: 'manual' }), { kind: 'manual' });

  const pool = new pg.Pool();
  const query = t.mock.method(pool, 'query', async () => { throw new Error('unexpected query'); });
  const connect = t.mock.method(pool, 'connect', async () => { throw new Error('unexpected connect'); });
  const operator = { ...context, actor: { customerRef: null, operatorRef: reference } };
  const input = { sku: 'ONE', quantity: 10 };

  for (const [authority, expectedReason] of [
    [undefined, 'stock_owner_unmarked'],
    [{ kind: 'unavailable' as const }, 'fulfillment_adapter_unavailable'],
    [{ kind: 'unmarked' as const }, 'stock_owner_unmarked'],
    [{ kind: 'provider_owned' as const }, 'provider_owned_stock'],
  ] as const) {
    const actions = composeAdminPortalActions({
      pool,
      sessions: createSessions(false),
      authorizeOperator: async () => true,
      ...(authority ? { stockCountAuthority: authority } : {}),
    });
    const result = await actions['operator.stockCount']!(input, operator);
    assert.equal(result.ok, false);
    assert.equal(result.code, 'operator_stock_count_authority_required');
    assert.equal(result.reason, expectedReason);
    assert.equal(result.path, 'owned/fulfillment-adapter.ts');
    assert.ok(result.fix && result.fix.length > 0);
    assert.match(result.message ?? '', /Observed:[\s\S]*Cause:[\s\S]*Fix:[\s\S]*Recheck:/u);
    assert.equal(prepareWireRefusal('operator.stockCount', result).ok, true);
  }
  assert.equal(query.mock.callCount(), 0);
  assert.equal(connect.mock.callCount(), 0);
});

test('manual-only decideReturnStock requires explicitly declared manual stock ownership before touching PostgreSQL', async t => {
  const pool = new pg.Pool();
  const query = t.mock.method(pool, 'query', async () => { throw new Error('unexpected query'); });
  const connect = t.mock.method(pool, 'connect', async () => { throw new Error('unexpected connect'); });
  const operator = { ...context, actor: { customerRef: null, operatorRef: reference } };
  const input = { returnRef: reference, orderItemId: reference, disposition: 'restock' as const };

  for (const [authority, expectedReason] of [
    [undefined, 'stock_owner_unmarked'],
    [{ kind: 'unavailable' as const }, 'fulfillment_adapter_unavailable'],
    [{ kind: 'unmarked' as const }, 'stock_owner_unmarked'],
    [{ kind: 'provider_owned' as const }, 'provider_owned_stock'],
  ] as const) {
    const manualBinding = createManualReturnStockBinding({
      pool,
      sourceKey: `starter-demo:${config.id}`,
      providerRef: config.purchase.stock.providerRef,
      staleAfter: config.purchase.stock.staleAfter,
      ...(authority ? { stockCountAuthority: authority } : {}),
      readCondition: async () => 'intact',
    });
    const actions = composeAdminPortalActions({
      pool,
      sessions: createSessions(false),
      authorizeOperator: async () => true,
      ...(authority ? { stockCountAuthority: authority } : {}),
      decideReturnStock: manualBinding,
    });
    const result = await actions['operator.returnDecideStock']!(input, operator);
    assert.equal(result.ok, false);
    assert.equal(result.code, 'return_stock_owner_required');
    assert.equal(result.reason, expectedReason);
    assert.equal(result.path, 'owned/fulfillment-adapter.ts');
    assert.ok(result.fix && result.fix.length > 0);
    assert.match(result.message ?? '', /Observed:[\s\S]*Cause:[\s\S]*Fix:[\s\S]*Recheck:/u);
    assert.equal(prepareWireRefusal('operator.returnDecideStock', result).ok, true);

    // Direct call to the manual binding enforces the same authority boundary.
    const direct = await manualBinding.decide({
      returnRequestId: reference,
      orderId: reference,
      orderItemId: reference,
      quantity: 1,
      disposition: 'restock',
      receivedCondition: 'intact',
      actorUserId: reference,
      idempotencyKey: `return-stock:${reference}:${reference}`,
    });
    assert.equal(direct.ok, false);
    assert.equal(direct.code, 'return_stock_owner_required');
  }
  assert.equal(query.mock.callCount(), 0);
  assert.equal(connect.mock.callCount(), 0);
});

test('manual return stock defaults readCondition to commerce_return_contents and non-manual authority returns 4-part refusal without binding', async t => {
  const pool = new pg.Pool();
  const responses: unknown[] = ['intact', 'opened', 'damaged', null, 'unexpected'];
  let index = 0;
  const query = t.mock.method(pool, 'query', async (sql: string, params: unknown[]) => {
    assert.match(sql, /public\.commerce_return_contents\(\$1::uuid\)->>'receivedCondition'/u);
    assert.deepEqual(params, [reference]);
    return { rows: [{ condition: responses[index++] }] };
  });
  const manualBinding = createManualReturnStockBinding({
    pool,
    sourceKey: `starter-demo:${config.id}`,
    providerRef: config.purchase.stock.providerRef,
    staleAfter: config.purchase.stock.staleAfter,
    stockCountAuthority: { kind: 'manual' },
  });
  assert.equal(await manualBinding.readCondition(reference), 'intact');
  assert.equal(await manualBinding.readCondition(reference), 'opened');
  assert.equal(await manualBinding.readCondition(reference), 'damaged');
  assert.equal(await manualBinding.readCondition(reference), null);
  assert.equal(await manualBinding.readCondition(reference), null);
  assert.equal(query.mock.callCount(), 5);

  const idlePool = new pg.Pool();
  const idleQuery = t.mock.method(idlePool, 'query', async () => { throw new Error('unexpected query'); });
  const idleConnect = t.mock.method(idlePool, 'connect', async () => { throw new Error('unexpected connect'); });
  const operator = { ...context, actor: { customerRef: null, operatorRef: reference } };
  const input = { returnRef: reference, orderItemId: reference, disposition: 'restock' as const };
  for (const [authority, expectedReason] of [
    [{ kind: 'unavailable' as const }, 'fulfillment_adapter_unavailable'],
    [{ kind: 'unmarked' as const }, 'stock_owner_unmarked'],
    [{ kind: 'provider_owned' as const }, 'provider_owned_stock'],
  ] as const) {
    const actions = composeAdminPortalActions({
      pool: idlePool,
      sessions: createSessions(false),
      authorizeOperator: async () => true,
      stockCountAuthority: authority,
    });
    const result = await actions['operator.returnDecideStock']!(input, operator);
    assert.equal(result.ok, false);
    assert.equal(result.code, 'return_stock_owner_required');
    assert.equal(result.reason, expectedReason);
    assert.equal(result.path, 'owned/fulfillment-adapter.ts');
    assert.ok(result.fix && result.fix.length > 0);
    assert.match(result.message ?? '', /Observed:[\s\S]*Cause:[\s\S]*Fix:[\s\S]*Recheck:/u);
    assert.equal(prepareWireRefusal('operator.returnDecideStock', result).ok, true);
  }
  assert.equal(idleQuery.mock.callCount(), 0);
  assert.equal(idleConnect.mock.callCount(), 0);
});

test('buildSsrThemeStyle emits validated hex custom properties and omits malformed or injected values', () => {
  assert.equal(
    buildSsrThemeStyle({ ink: '#102030', paper: '#F4F1EA', accent: '#7a2e1d', accentInk: '#fffef9', border: '#c7b8a1' }),
    '<style data-openlup-theme>:root{--ink:#102030;--paper:#F4F1EA;--accent:#7a2e1d;--accent-ink:#fffef9;--border:#c7b8a1}</style>',
  );
  assert.equal(
    buildSsrThemeStyle({ ink: '#112233', accent: '#445566' }),
    '<style data-openlup-theme>:root{--ink:#112233;--accent:#445566}</style>',
  );
  assert.equal(
    buildSsrThemeStyle({
      ink: '#112233; } body { background: url(https://evil.invalid); }',
      paper: '</style><script>alert(1)</script>',
      accent: '#fff',
      accentInk: 'red',
      border: undefined as unknown as string,
    }),
    '',
  );
  assert.equal(buildSsrThemeStyle(undefined), '');
});

test('managed nativeUnitPrice exposes the unit_price semantic anchor alongside price class and live region', t => {
  const previousDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
  t.after(() => {
    if (previousDocument) Object.defineProperty(globalThis, 'document', previousDocument);
    else Reflect.deleteProperty(globalThis, 'document');
  });
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: {
      createElement(tag: string) {
        const attributes = new Map<string, string>();
        return {
          tagName: tag.toUpperCase(),
          className: '',
          textContent: '',
          isConnected: false,
          attributes,
          setAttribute(name: string, value: string) { attributes.set(name, value); },
          getAttribute(name: string) { return attributes.get(name) ?? null; },
          appendChild() {},
        };
      },
      createTextNode(text: string) { return { textContent: text }; },
    },
  });
  const product = config.offer.products[0]!;
  const element = nativeUnitPrice({
    config,
    locale: config.market.defaultLocale,
    route: { key: 'home', locale: config.market.defaultLocale },
    catalogueProducts: [{ ...product, minQuantity: 1 }],
    getCart: () => ({ schemaVersion: 1, configuration: config.id, mode: product.permittedPurchaseModes[0]!, cadenceDays: null, lines: [] }),
    money: (minor: number) => `${minor}`,
  } as never, product) as unknown as { className: string; getAttribute(name: string): string | null; textContent: string };
  assert.equal(element.className, 'price');
  assert.equal(element.getAttribute('aria-live'), 'polite');
  assert.equal(element.getAttribute('data-openlup-value'), 'unit_price');
  assert.equal(element.textContent, `${product.unitPrice.amountMinor}`);
});

test('account.deliveryAlignmentConfirm returns a customer-safe hint on delivery_alignment_case_not_found without querying inside the transaction', async t => {
  let alignmentMode = 'off';
  let controlQueriesOnTx = 0;
  let controlQueriesOnPool = 0;
  const settings = { inventory_renewal_protection: config.inventory.renewalProtection,
    checkout_recovery_reminders: config.checkoutRecoveryReminders };
  async function baseQuery(sql: string, values?: unknown[]) {
    if (sql.includes('AS as_of')) return { rows: [{ as_of: new Date().toISOString() }] };
    if (sql.includes('rolsuper, rolbypassrls')) return { rows: [{ login: 'starter_runtime', role: 'starter_runtime', rolsuper: false, rolbypassrls: false, rolcreaterole: false, rolcreatedb: false, rolreplication: false, is_db_owner: false }] };
    if (sql.includes('AS checkout_ledger')) return { rows: [{ present: true, executable: true }] };
    if (sql.includes('FROM public.commerce_settings')) return { rows: [{ value_text: JSON.stringify(settings[values?.[0] as keyof typeof settings]) }] };
    if (sql.includes('invoicing_capture_duty_with_buyer')) return { rows: [{ ready: true }] };
    if (sql.includes('pg_has_role')) return { rows: [{ allowed: true }] };
    if (sql.includes('subscription_cancel_feedback') && sql.includes('AS ready')) return { rows: [{ ready: true }] };
    if (sql.includes('FROM public.fulfillment_shipments fs JOIN chain')) {
      return { rows: [{ status: 'delivered', delivered_at: '2035-10-10T00:00:00Z', replaces_shipment_id: reference, superseded: false, outstanding: false, case_id: null }] };
    }
    if (sql.includes('FROM public.subscription_delivery_alignment_control WHERE singleton')) {
      return { rows: [{ mode: alignmentMode }] };
    }
    return { rows: [] };
  }
  t.mock.method(pg.Pool.prototype, 'query', async (sql: string, values?: unknown[]) => {
    if (sql.includes('subscription_delivery_alignment_control')) controlQueriesOnPool += 1;
    return baseQuery(sql, values);
  });
  t.mock.method(pg.Pool.prototype, 'connect', async () => ({
    query: async (sql: string, values?: unknown[]) => {
      if (sql.includes('subscription_delivery_alignment_control')) controlQueriesOnTx += 1;
      return baseQuery(sql, values);
    },
    release() {},
  }));
  const bindings = await composeNativeBindings('postgresql://unused.invalid/none', { secureCookies: false, originFor: () => null }, config);
  try {
    const customer = { ...context, actor: { principalRef: reference, customerRef: reference, operatorRef: null } };
    const input = { subscriptionRef: reference, shipmentRef: reference, deliveredConfirmed: true as const };

    alignmentMode = 'off';
    const whenOff = await dispatchAction(bindings, 'account.deliveryAlignmentConfirm', input, customer);
    assert.equal(whenOff.ok, false);
    assert.equal(whenOff.code, 'delivery_alignment_case_not_found');
    assert.match(whenOff.message ?? '', /delivery alignment is not enabled/iu);
    assert.ok(whenOff.fix && !whenOff.fix.includes('./lifecycle') && !whenOff.fix.includes(config.id));
    assert.equal(prepareWireRefusal('account.deliveryAlignmentConfirm', whenOff).ok, true);

    alignmentMode = 'protect';
    const whenProtect = await dispatchAction(bindings, 'account.deliveryAlignmentConfirm', input, customer);
    assert.equal(whenProtect.ok, false);
    assert.equal(whenProtect.code, 'delivery_alignment_case_not_found');
    assert.equal(whenProtect.message, undefined);
    assert.ok(whenProtect.fix && !whenProtect.fix.includes('./lifecycle') && !whenProtect.fix.includes(config.id));
    assert.equal(prepareWireRefusal('account.deliveryAlignmentConfirm', whenProtect).ok, true);

    alignmentMode = 'auto_align';
    const whenAuto = await dispatchAction(bindings, 'account.deliveryAlignmentConfirm', input, customer);
    assert.equal(whenAuto.ok, false);
    assert.equal(whenAuto.code, 'delivery_alignment_case_not_found');
    assert.equal(whenAuto.message, undefined);
    assert.ok(whenAuto.fix && !whenAuto.fix.includes('./lifecycle') && !whenAuto.fix.includes(config.id));
    assert.equal(prepareWireRefusal('account.deliveryAlignmentConfirm', whenAuto).ok, true);

    assert.equal(controlQueriesOnTx, 0);
    assert.equal(controlQueriesOnPool, 3);
  } finally { await bindings.close(); }
});
