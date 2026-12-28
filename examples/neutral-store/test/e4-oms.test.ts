import { test } from 'node:test';
import assert from 'node:assert/strict';
import pg, { type Pool } from 'pg';
import { accountPolicyForMarket, composePortalCapabilities, composeE4Capabilities } from '../host/e4-composition.ts';
import { configurations } from '../owned/store.config.ts';
import { type ActionContext } from '../host/bindings.ts';
import { returnRequestCreateSchema } from '@openlup/platform/commerce';
import { createCustomerSavedAddressRequestSchemas } from '@openlup/platform/shipping';
import { customerAccountPolicy, savedAddressValidation } from '../owned/acquisition-policy.ts';
import { isValidTaxId } from '../shared/config.ts';
import { demoSavedAddressValidation } from './fixtures/demo-store.ts';

const context: ActionContext = { actor: { customerRef: null, operatorRef: 'verified-operator' },
  commandKey: 'hold-command-123456', config: Object.values(configurations)[0]! };

test('upgraded stores retain the merchant phone policy until they opt into market selection', () => {
  const fixed = { ...customerAccountPolicy, phone: { callingCode: '88', localDigits: 9 } };
  const legacy = { customerAccountPolicy: fixed };
  assert.equal(accountPolicyForMarket('US', legacy), fixed);
  const selected = { ...fixed, phone: { callingCode: '1', localDigits: 10 } };
  assert.equal(accountPolicyForMarket('US', {
    ...legacy, accountPolicyForMarket: country => country === 'US' ? selected : fixed,
  }), selected);
});

const address = { kind: 'shipping', line1: '1 Example Lane', city: 'Example' };
/** What the saved-address action does with an input: refuse it before storage, or reach the store. */
async function savedAddress(config: ActionContext['config'], input: object) {
  const ref = 'abcdefab-cdef-4abc-8def-abcdefabcdef';
  const queries: string[] = [];
  const pool = { query(sql: string | { text: string }) { queries.push(typeof sql === 'string' ? sql : sql.text); throw new Error('invalid_address_store'); } } as unknown as Pool;
  const customer = { ...context, config, actor: { principalRef: ref, customerRef: ref, operatorRef: null } };
  const result = await composeE4Capabilities(pool, async () => false)['account.addresses']!({ ...input, action: 'upsert' }, customer)
    .catch((error: Error) => error.message);
  return { result, queries };
}

test('the demo address format normalizes a saved address and refuses other formats', () => {
  const schema = createCustomerSavedAddressRequestSchemas(demoSavedAddressValidation('ZZ')).customerAddressUpsertRequestSchema;
  const input = { ...address, idempotencyKey: context.commandKey, postalCode: ' 10001 1234 ', contactPhone: '(202) 555-0143' };
  assert.deepEqual(schema.safeParse(input), { success: true, data: { ...input, country: 'ZZ', postalCode: '10001-1234',
    contactPhone: '+12025550143', recipientName: null, companyName: null, taxId: null } });
  assert.equal(schema.safeParse({ ...input, contactPhone: '+12025550143' }).success, true);
  for (const invalid of [{ postalCode: 'AB1234' }, { postalCode: '1234' }, { contactPhone: '555000111' }]) assert.equal(schema.safeParse({ ...input, ...invalid }).success, false);
});

for (const config of Object.values(configurations)) {
  test(`${config.id}: a saved address reaches storage only in the format of the owned policy`, async () => {
    const schema = createCustomerSavedAddressRequestSchemas(savedAddressValidation(config.market.country)).customerAddressUpsertRequestSchema;
    const postalCodes = [' ab 1234 ', ' 10001 1234 ', '12345', '00-950', 'SW1A 1AA', '1234 AB'], phones = ['1234 5678', '500100100', '(202) 555-0143', '+12025550143'];
    for (const postalCode of [...postalCodes, '', ' ', '\u2603']) for (const contactPhone of [...phones, '\u2603']) {
      const input = { ...address, postalCode, contactPhone };
      const accepted = schema.safeParse({ ...input, idempotencyKey: context.commandKey }).success;
      if (!postalCode.trim() || postalCode === '\u2603' || contactPhone === '\u2603') assert.equal(accepted, false, JSON.stringify(input));
      const { result, queries } = await savedAddress(config, input);
      if (accepted) assert.match(queries.join(), /customer_saved_address_upsert_atomic/u, JSON.stringify(input));
      else assert.deepEqual({ result, queries }, { result: { ok: false, code: 'starter_input_invalid' }, queries: [] }, JSON.stringify(input));
    }
  });
}

test('hold and release recheck admission on every replay before storage', async () => {
  let checks = 0;
  const pool = { query() { throw new Error('unauthorized_store_touched'); } } as unknown as Pool;
  const actions = composeE4Capabilities(pool, async () => { checks++; return false; });
  for (const operation of ['operator.hold', 'operator.release'] as const) {
    for (const commandKey of [context.commandKey, context.commandKey, 'another-command-123'])
      assert.deepEqual(await actions[operation]!({}, { ...context, commandKey }), { ok: false, code: 'operator_required' });
  }
  assert.equal(checks, 6);
});

for (const operation of ['operator.shipments', 'operator.shipment'] as const) {
  test(`${operation} refuses foreign authority and invalid selectors before connecting`, async () => {
    const pool = { connect() { throw new Error('shipment_query_before_admission'); } } as unknown as Pool;
    const input = operation === 'operator.shipment' ? { shipmentRef: 'wrong-object' } : { pageSize: 101 };
    assert.deepEqual(await composeE4Capabilities(pool, async () => false)[operation]!(input, context),
      { ok: false, code: 'operator_required' });
    assert.deepEqual(await composeE4Capabilities(pool, async () => true)[operation]!(input, context),
      { ok: false, code: 'starter_input_invalid' });
    assert.deepEqual(await composeE4Capabilities(pool, async () => true)[operation]!(
      { ...(operation === 'operator.shipment' ? { shipmentRef: 'abcdefab-cdef-4abc-8def-abcdefabcdef' } : {}),
        operatorRef: 'forged' }, context), { ok: false, code: 'starter_input_invalid' });
    if (operation === 'operator.shipment') {
      assert.deepEqual(await composeE4Capabilities(pool, async () => true)[operation]!({ documentRef: 'forged' }, context),
        { ok: false, code: 'starter_input_invalid' });
    }
  });
}

test('shipment list and missing detail use one read-only snapshot and release it', async () => {
  const calls: string[] = [];
  const pool = { async connect() { return {
    async query(sql: string) {
      calls.push(sql);
      return { rows: sql.startsWith('WITH selected') ? [{ total: 0, shipments: null }] : [] };
    }, release() { calls.push('release'); },
  }; } } as unknown as Pool;
  const actions = composeE4Capabilities(pool, async () => true);
  assert.deepEqual(await actions['operator.shipments']!({}, context), { ok: true,
    value: { contractVersion: 'commerce.fulfillment.v0', orders: [], totalCount: 0, page: 1, pageSize: 25 } });
  assert.deepEqual(await actions['operator.shipment']!({ shipmentRef: 'ABCDEFAB-CDEF-4ABC-8DEF-ABCDEFABCDEF' }, context),
    { ok: false, code: 'starter_shipment_not_found' });
  assert.equal(calls.filter(sql => sql === 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY').length, 2);
  assert.deepEqual(calls.filter(sql => ['COMMIT', 'ROLLBACK', 'release'].includes(sql)),
    ['COMMIT', 'release', 'COMMIT', 'release']);
});

for (const { failure, beforeRollback } of [
  { failure: 'BEGIN', beforeRollback: ['BEGIN'] },
  { failure: 'read', beforeRollback: ['BEGIN', 'read'] },
  { failure: 'COMMIT', beforeRollback: ['BEGIN', 'read', 'COMMIT'] },
  { failure: 'ROLLBACK', beforeRollback: ['BEGIN', 'read'] },
]) {
  test(`shipment read attempts rollback and releases its client when ${failure} rejects`, async () => {
    const calls: string[] = [];
    const queryError = new Error('shipment query failed');
    const rollbackError = new Error('shipment rollback failed');
    const failedQuery = failure === 'ROLLBACK' ? 'read' : failure;
    const pool = { async connect() { return {
      async query(sql: string) {
        const command = sql === 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY' ? 'BEGIN'
          : sql.startsWith('WITH selected') ? 'read' : sql;
        calls.push(command);
        if (command === failedQuery) throw queryError;
        if (command === 'ROLLBACK' && failure === 'ROLLBACK') throw rollbackError;
        return { rows: command === 'read' ? [{ total: 0, shipments: null }] : [] };
      }, release() { calls.push('release'); },
    }; } } as unknown as Pool;
    const action = composeE4Capabilities(pool, async () => true)['operator.shipments']!;
    const expectedError = failure === 'ROLLBACK' ? rollbackError : queryError;
    await assert.rejects(action({}, context), error => error === expectedError);
    assert.deepEqual(calls, [...beforeRollback, 'ROLLBACK', 'release']);
  });
}

for (const operation of ['operator.paymentLink', 'operator.replacement', 'operator.cancelFulfillment', 'operator.prepareShipment', 'operator.releaseRenewalHold'] as const) {
  test(`${operation} rechecks human admin admission before validation and storage on every replay`, async () => {
    let checks = 0;
    const pool = { query() { throw new Error('unauthorized_store_touched'); } } as unknown as Pool;
    const action = composePortalCapabilities(pool, async () => { checks++; return false; })[operation]!;
    for (const commandKey of [context.commandKey, context.commandKey, 'another-command-123']) {
      assert.deepEqual(await action({ actorUserId: 'forged', confirmed: true }, { ...context, commandKey }), { ok: false, code: 'operator_required' });
    }
    assert.equal(checks, 3);
  });
}

test('profile/correction bindings reject caller identity and command keys before native access', async () => {
  const pool = { query() { throw new Error('unvalidated_account_store_touched'); } } as unknown as Pool;
  const actor = { principalRef: 'abcdefab-cdef-4abc-8def-abcdefabcdef', customerRef: 'abcdefab-cdef-4abc-8def-abcdefabcdee', operatorRef: null };
  const actions = composePortalCapabilities(pool, async () => false);
  for (const operation of ['account.profile', 'account.invoiceCorrection'] as const) {
    for (const payload of [{ principalId: actor.principalRef }, { idempotencyKey: 'browser-command-key' }, { email: 'other@example.test' }]) {
      assert.deepEqual(await actions[operation]!(payload, { ...context, actor }), { ok: false, code: 'starter_input_invalid' });
    }
    assert.deepEqual(await actions[operation]!({}, context), { ok: false, code: 'customer_session_required' });
  }
});

test('parcel mutations require the explicit confirmation before a native call', async () => {
  const pool = { query() { throw new Error('unconfirmed_parcel_store_touched'); } } as unknown as Pool;
  const actions = composePortalCapabilities(pool, async () => true);
  for (const operation of ['operator.replacement', 'operator.cancelFulfillment'] as const) {
    assert.deepEqual(await actions[operation]!({ orderRef: 'abcdefab-cdef-4abc-8def-abcdefabcdef',
      shipmentRef: 'abcdefab-cdef-4abc-8def-abcdefabcdef', reason: 'lost', confirmed: false }, context),
    { ok: false, code: 'starter_input_invalid' });
  }
  const orderRef = 'abcdefab-cdef-4abc-8def-abcdefabcdef';
  for (const [operation, payload] of [['operator.prepareShipment', { orderRef }], ['operator.prepareShipment', { orderRef, confirmed: false }],
    ['operator.releaseRenewalHold', { orderRef, note: 'never sent' }], ['operator.releaseRenewalHold', { orderRef, confirmed: true, note: ' ' }]] as const) {
    assert.deepEqual(await actions[operation]!(payload, context), { ok: false, code: 'starter_input_invalid' });
  }
});

test('a disabled local checkout-recovery pass creates no job or database work', async () => {
  const { runCheckoutRecovery } = await import('../host/paid-mail.ts');
  const executor = { query() { throw new Error('disabled_checkout_persistence_touched'); } } as unknown as Pool;
  assert.deepEqual(await runCheckoutRecovery({ executor, config: context.config, publicOrigin: 'http://127.0.0.1:4319', enabled: false }),
    { enqueued: { ok: true, skipped: true, reason: 'checkout_recovery_disabled' } });
});


test('fulfillment cancellation retains the native 240-character reason boundary', async () => {
  const pool = { query() { throw new Error('oversized_reason_store_touched'); } } as unknown as Pool;
  const action = composePortalCapabilities(pool, async () => true)['operator.cancelFulfillment']!;
  assert.deepEqual(await action({ shipmentRef: 'abcdefab-cdef-4abc-8def-abcdefabcdef', reason: 'x'.repeat(241), confirmed: true }, context),
    { ok: false, code: 'starter_input_invalid' });
});

test('hold and release reject every caller-supplied identity before Commerce access', async () => {
  const pool = { query() { throw new Error('forged_identity_store_touched'); } } as unknown as Pool;
  const actions = composeE4Capabilities(pool, async () => true);
  const ref = 'abcdefab-cdef-4abc-8def-abcdefabcdef';
  for (const operation of ['operator.hold', 'operator.release'] as const) {
    const target = operation === 'operator.hold' ? { orderRef: ref, reason: 'manual_support' } : { holdRef: ref };
    for (const field of ['actorUserId', 'principalRef', 'operatorRef', 'clientId', 'customerRef'])
      assert.deepEqual(await actions[operation]!({ ...target, [field]: ref }, context), { ok: false, code: 'starter_input_invalid' });
  }
});


test('order cancellation and manual refund recheck admission and reject forged identity before Commerce access', async () => {
  const pool = { query() { throw new Error('unadmitted_order_transition_store_touched'); } } as unknown as Pool;
  const ref = 'abcdefab-cdef-4abc-8def-abcdefabcdef';
  const input = { orderRef: ref, reason: 'Reviewed external outcome', confirmed: true };
  for (const operation of ['operator.cancelUnpaid', 'operator.externalRefund'] as const) {
    let checks = 0;
    const denied = composeE4Capabilities(pool, async () => { checks++; return false; })[operation]!;
    for (const commandKey of [context.commandKey, context.commandKey, 'another-command-123'])
      assert.deepEqual(await denied(input, { ...context, commandKey }), { ok: false, code: 'operator_required' });
    assert.equal(checks, 3);
    const action = composeE4Capabilities(pool, async () => true)[operation]!;
    for (const forged of [{ confirmed: false }, { actorUserId: ref }, { principalRef: ref }, { metadata: {} }, { idempotencyKey: 'forged' }, { reason: ' ' }, { reason: 'x'.repeat(2001) }])
      assert.deepEqual(await action({ ...input, ...forged }, context), { ok: false, code: 'starter_input_invalid' });
  }
});


test('return commands reject caller identities and validate native decisions before access', async () => {
  const pool = { query() { throw new Error('unvalidated_return_store_touched'); } } as unknown as Pool;
  const actions = composeE4Capabilities(pool, async () => true);
  const ref = 'abcdefab-cdef-4abc-8def-abcdefabcdef';
  const customer = { ...context, actor: { principalRef: ref, customerRef: ref, operatorRef: null } };
  const input = { orderRef: ref, reasonCode: context.config.returns.reasons[0]!.code, lines: [{ orderItemId: ref, quantity: 1 }] };
  for (const field of ['actorUserId','principalRef','requestedBy','customerRef','clientId','idempotencyKey']) {
    assert.deepEqual(await actions['return.request']!({ ...input, [field]: ref }, customer), { ok: false, code: 'starter_input_invalid' });
    for (const operation of ['operator.returnApprove','operator.returnReject'] as const)
      assert.deepEqual(await actions[operation]!({ returnRef: ref, [field]: ref }, context), { ok: false, code: 'starter_input_invalid' });
  }
  for (const invalid of [{ ...input, reasonCode: 'unconfigured' }, { ...input, lines: [...input.lines, ...input.lines] },
    { ...input, lines: [{ orderItemId: ref, quantity: 0 }] }, { ...input, lines: [{ ...input.lines[0], actorUserId: ref }] }])
    assert.deepEqual(await actions['return.request']!(invalid, customer), { ok: false, code: 'starter_input_invalid' });
  assert.deepEqual(await actions['operator.returnApprove']!({ returnRef: ref, refundMode: 'partial' }, context), { ok: false, code: 'starter_input_invalid' });
  assert.deepEqual(await actions['return.request']!(input, context), { ok: false, code: 'customer_session_required' });
  let checks = 0;
  const denied = composeE4Capabilities(pool, async () => { checks++; return false; });
  for (const operation of ['operator.returnApprove','operator.returnReject'] as const)
    for (let replay = 0; replay < 3; replay++) assert.deepEqual(await denied[operation]!({ returnRef: ref }, context), { ok: false, code: 'operator_required' });
  assert.equal(checks, 6);
});

test('every configured starter return reason is admitted by the native return schema', () => {
  const ref = 'abcdefab-cdef-4abc-8def-abcdefabcdef';
  for (const config of Object.values(configurations)) {
    for (const reason of config.returns.reasons) {
      assert.equal(
        returnRequestCreateSchema.safeParse({
          idempotencyKey: context.commandKey,
          orderId: ref,
          reasonCode: reason.code,
          lines: [{ orderItemId: ref, quantity: 1 }],
        }).success,
        true,
        `${config.id}: ${reason.code}`,
      );
    }
  }
  assert.equal(
    returnRequestCreateSchema.safeParse({
      idempotencyKey: context.commandKey,
      orderId: ref,
      reasonCode: 'damaged_item',
      lines: [{ orderItemId: ref, quantity: 1 }],
    }).success,
    false,
  );
});

for (const operation of ['operator.label','operator.handoff','operator.delivery'] as const) {
  test(`${operation} rechecks human admin, confirmation and strict identity before a connection`, async () => {
    let checks = 0;
    const pool = { connect() { throw new Error('unadmitted_shipment_connection'); } } as unknown as Pool;
    const ref = 'abcdefab-cdef-4abc-8def-abcdefabcdef';
    const input = { shipmentRef: ref, confirmed: true, ...(operation === 'operator.label' ? { providerKind: 'synthetic-carrier', providerTrackingId: 'parcel-evidence' }
      : operation === 'operator.delivery' ? { status: 'delivered', rawEvent: {} } : {}) };
    const denied = composeE4Capabilities(pool, async () => { checks++; return false; })[operation]!;
    for (const commandKey of [context.commandKey, context.commandKey, 'another-shipment-command'])
      assert.deepEqual(await denied(input, { ...context, commandKey }), { ok: false, code: 'operator_required' });
    assert.equal(checks, 3);
    const allowed = composeE4Capabilities(pool, async () => true)[operation]!;
    for (const field of ['actorUserId','principalRef','operatorRef','clientId','customerRef','idempotencyKey','fulfillmentOrderId'])
      assert.deepEqual(await allowed({ ...input, [field]: ref }, context), { ok: false, code: 'starter_input_invalid' });
    for (const invalid of [{ ...input, confirmed: false }, { ...input, shipmentRef: 'invalid' },
      { ...input, ...(operation === 'operator.label' ? { providerKind: '' } : operation === 'operator.delivery' ? { rawEvent: [] } : { metadata: [] }) }])
      assert.deepEqual(await allowed(invalid, context), { ok: false, code: 'starter_input_invalid' });
  });
}

test('shipment command transaction supplies the verified human, commits success and rolls back private diagnostics', async () => {
  const ref = 'abcdefab-cdef-4abc-8def-abcdefabcdef';
  for (const failing of [false,true]) {
    const calls: string[] = []; let actor: unknown;
    const pool = { async connect() { return { async query(sql: string, values?: unknown[]) {
      calls.push(sql);
      if (sql.includes('fulfillment_operator_record_label')) {
        actor = values?.[3];
        if (failing) throw new Error('private-provider-diagnostic');
        return { rows: [{ response: { contractVersion: 'commerce.fulfillment.v0', fulfillmentOrderId: ref,
          orderId: ref, status: 'label_created', replayed: false } }] };
      }
      return { rows: [] };
    }, release() { calls.push('release'); } }; } } as unknown as Pool;
    const action = composeE4Capabilities(pool, async () => true)['operator.label']!;
    const result = await action({ shipmentRef: ref, confirmed: true, providerKind: 'synthetic-carrier', providerTrackingId: 'parcel-evidence' },
      { ...context, actor: { ...context.actor, operatorRef: ref } });
    assert.equal(actor, ref);
    assert.ok(calls.indexOf('BEGIN ISOLATION LEVEL READ COMMITTED') < calls.findIndex(sql => sql.includes('fulfillment_operator_record_label')));
    assert.equal(calls.includes('COMMIT'), !failing);
    assert.equal(calls.at(-1), 'release');
    if (failing) { assert.deepEqual(result, { ok: false, code: 'starter_shipment_unavailable' }); assert.ok(calls.includes('ROLLBACK')); }
    else assert.equal(result.ok, true);
  }
});

for (const operation of ['account.addresses','account.paymentPreference','account.deliveryPreference','subscription.savedAddress'] as const) {
  test(`${operation} admits only the server customer pair and rejects supplied authority before storage`, async () => {
    const pool = { query() { throw new Error('unadmitted_customer_preferences_store'); } } as unknown as Pool;
    const action = composeE4Capabilities(pool, async () => false)[operation]!;
    const ref = 'abcdefab-cdef-4abc-8def-abcdefabcdef';
    const customer = { ...context, actor: { principalRef: ref, customerRef: ref, operatorRef: null } };
    const input = operation === 'subscription.savedAddress' ? { subscriptionRef: ref, savedAddressId: ref } : { action: 'read' };
    assert.deepEqual(await action(input, context), { ok: false, code: 'customer_session_required' });
    for (const field of ['actorUserId','actorId','principalRef','principalId','clientId','customerRef','userId','idempotencyKey'])
      assert.deepEqual(await action({ ...input, [field]: ref }, customer), { ok: false, code: 'starter_input_invalid' });
    assert.deepEqual(await action({ ...input, action: 'defaults' }, customer), { ok: false, code: 'starter_input_invalid' });
  });
}

test('preference schema refusal precedes storage, and saved selection replay retains the native parsing order', async () => {
  const ref = 'abcdefab-cdef-4abc-8def-abcdefabcdef';
  const customer = { ...context, actor: { principalRef: ref, customerRef: ref, operatorRef: null } };
  const pool = { query() { throw new Error('invalid_preference_store'); } } as unknown as Pool;
  const actions = composeE4Capabilities(pool, async () => false);
  for (const input of [{ action: 'save', scope: 'foreign', methodKind: 'demo-card' }, { action: 'save', scope: 'any', methodKind: 'provider-secret' }])
    assert.deepEqual(await actions['account.paymentPreference']!(input, customer), { ok: false, code: 'starter_input_invalid' });
  assert.deepEqual(await actions['account.deliveryPreference']!({ action: 'save', scope: 'any', deliveryKind: 'parcel-locker',
    providerKind: 'demo-simulator', carrierKind: 'demo-carrier', carrierCode: 'courier', serviceCode: 'standard', pickupPoint: null }, customer),
  { ok: false, code: 'starter_input_invalid' });
  let args: unknown[] = [];
  const replayPool = { async query(_sql: string, values: unknown[]) { args = values;
    return { rows: [{ result: { status: 'replayed', shippingAddressId: ref } }] }; } } as unknown as Pool;
  const result = await composeE4Capabilities(replayPool, async () => false)['subscription.savedAddress']!(
    { subscriptionRef: ref, savedAddressId: 'malformed-replay-input' }, customer);
  assert.equal(result.ok, true); assert.equal(result.ok && result.replayed, true);
  assert.deepEqual(args.slice(0, 4), [ref, ref, customer.commandKey, ref]);
  assert.equal(JSON.parse(String(args[4])).shippingAddressId, 'malformed-replay-input');
});

test('the selected scoped billing reader returns the real book and never hides a read error', async () => {
  const ref = 'abcdefab-cdef-4abc-8def-abcdefabcdef';
  const customer = { ...context, actor: { principalRef: ref, customerRef: ref, operatorRef: null } };
  const pool = { async query(sql: string) { return { rows: [sql.includes('customer_billing_profiles_read') ? { value: [] } : { result: [] }] }; } } as unknown as Pool;
  assert.deepEqual(await composeE4Capabilities(pool, async () => false)['account.addresses']!({ action: 'read' }, customer),
    { ok: true, value: { contractVersion: 'customer.addresses.v1', ordererProfiles: [], addresses: [], billingProfilesAvailable: true } });
  const failed = { async query() { throw new Error('address-read-offline'); } } as unknown as Pool;
  assert.deepEqual(await composeE4Capabilities(failed, async () => false)['account.addresses']!({ action: 'read' }, customer),
    { ok: false, code: 'starter_account_data_unavailable' });
});


import { composeNativeBindings, createStarterPersonalDataRegistry } from '../host/native-composition.ts';
import { createOriginPolicy } from '../host/origin-policy.ts';

test('native composition requires the selected StoreConfig before constructing a pool', async t => {
  const message = [
    'OPENLUP_E_STARTER_STORE_CONFIG_REQUIRED',
    'Observed: The third argument is missing a starter StoreConfig.',
    'Cause: Native composition needs the selected configuration for its installed-policy checks.',
    'Fix: Pass the selected StoreConfig as argument three and the optional keyring as argument four.',
    'Recheck: Rerun the same readiness check or startup after correcting the call.',
  ].join('\n');
  const reachedPool = new Error('pool constructor tripwire');
  const pool = t.mock.method(pg, 'Pool', function () { throw reachedPool; });
  const selected = context.config;
  const origin = createOriginPolicy(selected, 4319);
  const unusable = 'not a connection string';
  const call = composeNativeBindings as (connection: string, policy: typeof origin, config?: unknown) => ReturnType<typeof composeNativeBindings>;
  const keyring = { current: 'synthetic-acceptance-key' };
  const missingConfig = (error: Error) => {
    assert.equal(Object.getPrototypeOf(error), Error.prototype);
    assert.equal(error.message, message);
    assert.deepEqual(Reflect.ownKeys(error).filter(key => key !== 'stack'), ['message']);
    return true;
  };
  await assert.rejects(call(unusable, origin), missingConfig);
  for (const missing of [
    keyring, { ...selected, inventory: undefined }, { ...selected, inventory: {} },
    { ...selected, checkoutRecoveryReminders: undefined },
  ]) await assert.rejects(call(unusable, origin, missing), missingConfig);
  assert.equal(pool.mock.callCount(), 0);
  await assert.rejects(composeNativeBindings(unusable, origin, selected), error => error === reachedPool);
  await assert.rejects(composeNativeBindings(unusable, origin, selected, keyring), error => error === reachedPool);
  assert.equal(pool.mock.callCount(), 2);
});

test('the host registers complete native privacy coverage including identity, subscriptions, destination v2, and tax calculations', () => {
  const registry=createStarterPersonalDataRegistry();
  assert.ok(registry.contributors.some(c=>c.id==='customer-billing'));
  assert.deepEqual(registry.missingContributors,[]);
  assert.ok(registry.contributors.some(c=>c.id==='account-support'));
  for (const id of ['identity', 'subscriptions', 'destination-receipts', 'destination-documents', 'tax-calculations', 'communication-events', 'starter-checkout-contacts']) {
    assert.ok(registry.contributors.some(c => c.id === id), `expected contributor ${id}`);
  }
});
for(const operation of ['account.billing','account.defaults'] as const)test(`${operation} refuses caller-supplied identity before native storage`,async()=>{
  const ref='abcdefab-cdef-4abc-8def-abcdefabcdef';
  const pool={query(){throw Error('unexpected_billing_storage');}} as unknown as Pool;
  const actor={principalRef:ref,customerRef:ref,operatorRef:null};
  const action=composeE4Capabilities(pool,async()=>false)[operation]!;
  for(const key of ['actorUserId','principalRef','clientId','idempotencyKey'])assert.deepEqual(await action({action:'read',[key]:ref},{...context,actor}),{ok:false,code:'starter_input_invalid'});
});

test('account.billing enforces 9-digit US EIN validation when market country is US', async () => {
  const ref = 'abcdefab-cdef-4abc-8def-abcdefabcdef';
  const usContext: ActionContext = {
    ...context,
    config: { ...context.config, market: { ...context.config.market, country: 'US' } },
    actor: { principalRef: ref, customerRef: ref, operatorRef: null },
  };
  const writes: unknown[] = [];
  const pool = {
    async query(sql: string, values?: unknown[]) {
      if (sql.includes('customer_billing_profiles_read')) return { rows: [{ value: [] }] };
      if (sql.includes('customer_billing_profile_write')) {
        writes.push(values?.[3]);
        return { rows: [{ value: ref }] };
      }
      if (sql.includes('customer_account_event_append')) return { rows: [{ value: ref }] };
      return { rows: [{ value: [] }] };
    },
  } as unknown as Pool;
  const billing = composeE4Capabilities(pool, async () => false)['account.billing']!;
  assert.deepEqual(
    await billing({ action: 'upsert', fullName: 'US Buyer', email: 'buyer@example.invalid', taxId: '1234567890' }, usContext),
    { ok: false, code: 'starter_input_invalid' },
  );
  assert.equal(writes.length, 0);
  const okResult = await billing({ action: 'upsert', fullName: 'US Buyer', email: 'buyer@example.invalid', taxId: '12-3456789' }, usContext);
  assert.equal(okResult.ok, true);
  assert.equal(writes.length, 1);
  assert.equal((writes[0] as { taxId?: string } | undefined)?.taxId, '123456789');
});

test('isValidTaxId and savedAddressValidation enforce market-aware US EIN and 10-digit checksum rules', () => {
  const tenDigitMarket = String.fromCharCode(80, 76);
  for (const ein of ['12-3456789', '123456789', '01-2345678', '98-7654321']) {
    assert.equal(isValidTaxId(ein, 'US'), true, ein);
    assert.equal(savedAddressValidation('US').isValidTaxId(ein), true, ein);
  }
  for (const badEin of ['00-1234567', '07-1234567', '12-0000000', '12345678', '1234567890', 'AB-1234567', '']) {
    assert.equal(isValidTaxId(badEin, 'US'), false, badEin);
    assert.equal(savedAddressValidation('US').isValidTaxId(badEin), false, badEin);
  }
  for (const taxId of ['1234563218', '123-456-32-18', '5261040828']) {
    assert.equal(isValidTaxId(taxId, tenDigitMarket), true, taxId);
    assert.equal(isValidTaxId(taxId, 'ZZ'), true, taxId);
  }
  assert.equal(savedAddressValidation(tenDigitMarket).isValidTaxId('1234563218'), true);
  for (const badTaxId of ['1234563219', '0000000000', '12-3456789', '123456789']) {
    assert.equal(isValidTaxId(badTaxId, tenDigitMarket), false, badTaxId);
    assert.equal(savedAddressValidation(tenDigitMarket).isValidTaxId(badTaxId.replace(/\D/g, '')), false, badTaxId);
  }
  assert.equal(isValidTaxId('DE123456789', 'DE'), true);
  assert.equal(isValidTaxId('ABC', 'DE'), false);
});
