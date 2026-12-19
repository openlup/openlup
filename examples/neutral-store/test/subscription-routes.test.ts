import { test } from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import type { PaymentAdapter } from '@openlup/platform/payments/contracts';
import { createNativeRenewalCodec } from '@openlup/platform/subscriptions';
import { composeSubscriptionEditors } from '../host/subscription-editors.ts';
import { composeStripePortableRail } from '../host/provider-portable.ts';
import { composeCareActions, composeSubscriptionCare, composeSubscriptionCommands } from '../host/native-composition.ts';
import { dispatchAction, type VerifiedActor } from '../host/bindings.ts';
import { createApplication } from '../host/server.ts';
import { configurations } from '../owned/store.config.ts';
import type { Operation } from '../shared/api.ts';

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12,'0')}`;
type EditorCall = { sql: string; values: unknown[] | undefined };
function editorStep(sql: string) {
  if (sql === "SELECT pg_advisory_xact_lock(hashtextextended($1::uuid::text||':'||$2::text,0))") return 'command key';
  if (sql.startsWith('SELECT s.configured_offer_version,') && sql.includes('AS has_bundle')
    && sql.includes('FROM public.subscriptions s JOIN public.clients c ON c.id=s.client_id')) return sql.endsWith('FOR UPDATE OF s') ? 'locked ownership' : 'ownership';
  if (sql.startsWith('SELECT r.status,r.result,') && sql.includes('FROM public.subscription_command_receipts r WHERE r.actor_id=$3::uuid AND r.idempotency_key=$4::text')) return 'receipt';
  if (sql === "SELECT public.subscription_renewal_purchase_terms($1::uuid)#>>'{renewalTerms,pricingMode}' AS pricing_mode") return 'pricing terms';
  if (sql.startsWith('SELECT s.*,') && sql.includes('EXISTS(SELECT 1 FROM public.subscription_dunning_cases d')
    && sql.includes('public.subscription_method_chargeable_unattended(s.id,now())')
    && sql.endsWith('FROM public.subscriptions s WHERE s.id=$1::uuid AND s.client_id=$2::uuid FOR UPDATE OF s')) return 'locked package ownership';
  if (sql.startsWith('SELECT r.*,r.client_id=$1::uuid AND r.subscription_id=$2::uuid')
    && sql.includes("r.quote_hash IS NOT DISTINCT FROM ($4::jsonb->>'acceptedQuoteHash')")
    && sql.endsWith('FROM public.subscription_command_receipts r WHERE r.actor_id=$3::uuid AND r.idempotency_key=$5::text')) return 'package receipt';
  if (sql.startsWith('SELECT t.currency_code, public.subscription_renewal_purchase_terms(t.subscription_id) AS purchase_facts,')
    && sql.endsWith('FROM public.subscription_renewal_terms t WHERE t.subscription_id=$1::uuid AND t.bundle_template IS NULL')) return 'group pricing';
  return sql;
}
function assertApplySteps(calls: EditorCall[], key: string, steps: string[]) {
  assert.deepEqual(calls.map(({ sql }) => editorStep(sql)), ['BEGIN','command key','locked ownership',...steps]);
  for (const call of calls) {
    const step = editorStep(call.sql);
    if (step === 'command key') assert.deepEqual(call.values, [id(3),key]);
    if (step === 'locked package ownership') assert.deepEqual(call.values, [id(1),id(2)]);
    if (step === 'pricing terms' || step === 'group pricing') assert.deepEqual(call.values, [id(1)]);
  }
  assert.deepEqual(calls[2]!.values, [id(1),id(2),id(3)]);
  const receipt = calls.find(({ sql }) => editorStep(sql) === 'receipt');
  if (receipt) assert.deepEqual(receipt.values?.slice(0,4), [id(2),id(1),id(3),key]);
}
function fixture(owned = true, pricingMode?: 'net_fixed', completed?: { action: string; subscriptionId: string; status: 'applied' }) {
  const calls: EditorCall[] = [];
  let releases = 0;
  const db = { async query(sql: string,values?: unknown[]) {
    calls.push({ sql,values });
    switch (editorStep(sql)) {
      case 'BEGIN': case 'COMMIT': case 'ROLLBACK': case 'command key': case 'package receipt': return { rows: [] };
      case 'receipt': return { rows: completed ? [{ matches: true, status: completed.status, action: completed.action,
        subscription_id: completed.subscriptionId, result: completed }] : [] };
      case 'locked ownership': case 'ownership': return { rows: owned ? [{ configured_offer_version: 'classic' }] : [] };
      case 'locked package ownership': return { rows: owned ? [{ grouped: true }] : [] };
      case 'group pricing': return { rows: [] };
      case 'pricing terms':
        if (pricingMode) return { rows: [{ pricing_mode: pricingMode }] };
        break;
    }
    throw new Error('unexpected_editor_database_read');
  },release() { releases++; } };
  const pool = { async connect() { return db; } } as unknown as Pool;
  const actions = composeSubscriptionEditors(pool);
  return { calls,actions,pool,releases: () => releases };
}
const actor: VerifiedActor = { customerRef: id(2),principalRef: id(3),operatorRef: null };
test('cancel_never_requires_offer_or_reason with disabled policy, rejected feedback and missing setup', async () => {
  const config = structuredClone(configurations.supplements!);
  config.renewal.subscriptionCare.actions = { active: [], paused: [], cancelled: [], whilePaymentBlocked: [], whilePaymentExpired: [] };
  config.renewal.subscriptionCare.retention.offerPresentation = 'off';
  const subscriptionRef = id(1), context = { actor, config, commandKey: randomUUID() };
  let ready = false, state = 'active', blocker: string | null = null, status = 'recorded';
  let outcome: Record<string, unknown> | undefined;
  const db = { release() {}, async query(sql: string, values?: unknown[]) {
    if (['BEGIN ISOLATION LEVEL READ COMMITTED','COMMIT','ROLLBACK'].includes(sql) || sql.includes('pg_advisory_xact_lock')) return { rows: [] };
    if (sql.includes('WITH stored AS')) return { rows: outcome ? [{ response: { ...outcome, status: 'replayed' } }] : [] };
    if (sql.includes('SELECT status FROM public.subscriptions')) return { rows: [{ status: state }] };
    if (sql.includes('AS payment_blocker')) return { rows: [{ isolation: 'read committed', payment_blocker: blocker }] };
    if (sql.includes('subscription_command_apply(')) {
      assert.equal(values?.[4], 'cancel');
      assert.deepEqual(values?.[5], { actorKind: 'customer', reason: null, survey: null, saveOffer: null, confirmedChargeTiming: false });
      outcome = { status: 'applied', subscriptionId: subscriptionRef, subscriptionStatus: 'cancelled', eventId: id(4),
        commandFingerprint: 'a'.repeat(64), templateVersion: 1 };
      return { rows: [{ response: outcome }] };
    }
    if (sql.includes('SELECT command_fingerprint')) return { rows: [outcome && { command_fingerprint: outcome.commandFingerprint }] };
    if (sql.includes('to_regclass')) return { rows: [{ ready }] };
    if (sql.includes('r.result')) {
      assert.deepEqual(values, [id(3), id(2), subscriptionRef, context.commandKey]);
      return { rows: [{ event_id: id(4) }] };
    }
    if (sql.includes('subscription_cancel_feedback_submit(')) {
      assert.deepEqual(values, [id(4), id(2), 'retired_reason', false]); return { rows: [{ status }] };
    }
    throw Error('unexpected_care_query');
  } };
  const actions = composeCareActions({ async query() { return { rows: [{ id: subscriptionRef }] }; }, async connect() { return db; } } as unknown as Pool);
  const direct = actions['subscription.cancelDirect'], feedback = actions['subscription.cancelFeedback'];
  assert.deepEqual(await direct({ subscriptionRef, reason: 'other' }, context), { ok: false, code: 'starter_input_invalid', status: 400 });
  for (const [subscriptionStatus, paymentBlocker] of [['active', null], ['paused', null], ['active', 'payment_blocked']] as const) {
    outcome = undefined; state = subscriptionStatus; blocker = paymentBlocker;
    assert.partialDeepStrictEqual(await direct({ subscriptionRef }, context), { ok: true, replayed: false, value: { idempotencyKey: context.commandKey } });
  }
  const input = { subscriptionRef, cancelCommandKey: context.commandKey, reasonCode: 'retired_reason' };
  for (const reasonCode of ['a'.repeat(121), 'bad\0reason', 42]) {
    assert.deepEqual(await feedback({ ...input, reasonCode }, context), { ok: false, code: 'starter_cancel_feedback_invalid_reason', status: 400 });
  }
  assert.deepEqual(await feedback(input, context), { ok: false, code: 'starter_cancel_feedback_setup_required' });
  ready = true;
  for (const [feedbackStatus, code] of [['reason_not_offered', 'starter_cancel_feedback_reason_not_offered'],
    ['reason_conflict', 'starter_cancel_feedback_conflict'], ['cancel_not_found', 'starter_cancel_feedback_cancel_not_found']]) {
    status = feedbackStatus!;
    assert.deepEqual(await feedback(input, context), { ok: false, code, status: 409 });
  }
  status = 'replayed';
  assert.deepEqual(await feedback(input, context), { ok: true, value: { status } });
  assert.partialDeepStrictEqual(await direct({ subscriptionRef }, context), { ok: true, replayed: true });
});

test('mounted care replays a removed preset and returns named fresh admission refusals',async () => {
  const config = structuredClone(Object.values(configurations)[0]!);
  config.renewal.subscriptionCare.pausePresets = { allowed: ['2_weeks'],default: '2_weeks' };
  let replay = true;
  const calls: string[] = [];
  const db = { release() {},async query(sql: string) {
    calls.push(sql);
    if (['BEGIN','COMMIT','ROLLBACK'].includes(sql) || sql.includes('pg_advisory_xact_lock')) return { rows: [] };
    if (sql.includes('WITH stored AS')) return { rows: replay ? [{ response: { status: 'replayed',subscriptionId: id(1),subscriptionStatus: 'paused',
      templateVersion: 2,nextCycleAt: null,eventId: id(4),commandFingerprint: 'a'.repeat(64) } }] : [] };
    if (sql.includes('SELECT status FROM public.subscriptions')) return { rows: [{ status: 'active' }] };
    if (sql.includes('AS payment_blocker')) return { rows: [{ isolation: 'read committed',payment_blocker: null }] };
    throw Error('must_not_dispatch_a_refused_command');
  } };
  const command = composeSubscriptionCare({ async query() { return { rows: [{ id: id(1) }] }; },async connect() { return db; } } as unknown as Pool);
  const input = { subscriptionRef: id(1),action: 'pause',pausePreset: '1_month' };
  const context = { actor,config,commandKey: 'removed-pause-preset' };
  assert.equal((await command(input,context)).ok,true);
  replay = false; calls.length = 0;
  assert.deepEqual(await command(input,{ ...context,commandKey: 'fresh-pause-preset' }),{ ok: false,code: 'starter_pause_preset_not_admitted' });
  assert.equal(calls.at(-1),'ROLLBACK');
  config.renewal.subscriptionCare.actions.active = ['cancel'];
  assert.deepEqual(await command({ ...input,pausePreset: '2_weeks' },{ ...context,commandKey: 'disabled-pause-action' }),{ ok: false,code: 'starter_subscription_action_not_admitted' });
});
test('all three editor operations refuse a missing customer session before database access',async () => {
  const f = fixture();
  for (const operation of ['subscription.preview','subscription.command','subscription.catalog'] as const) {
    const result = await dispatchAction({ actions: f.actions,authenticate: async () => actor,close: async () => {} },operation,{},
      { actor: { customerRef: null,operatorRef: null },config: configurations.supplements!,commandKey: 'editor-test-123456' });
    assert.deepEqual(result,{ ok: false,code: 'customer_session_required' });
  }
  assert.equal(f.calls.length,0);
});
test('editor ownership uses only the session principal/client and releases a refused connection',async () => {
  const f = fixture(false),result = await f.actions['subscription.preview']!({ request: { subscriptionId: id(1),action: 'update_plan_length',planDays: 14 } },
    { actor,config: configurations.supplements!,commandKey: 'editor-test-123456' });
  assert.deepEqual(result,{ ok: false,code: 'subscription_command_forbidden',status: 403 });
  assert.deepEqual(f.calls[0]!.values,[id(1),id(2),id(3)]); assert.equal(f.releases(),1);
});
test('unconfigured plan/portion refusals remain named after ownership, with no quote or mutation',async () => {
  const f = fixture(), key = 'editor-test-123456';
  for (const operation of ['subscription.preview','subscription.command'] as const) {
    for (const input of [{ action: 'update_plan_length',planDays: 14 },{ action: 'update_portion',portionMode: 'reduced' }]) {
      const offset = f.calls.length;
      const result = await f.actions[operation]!({ request: { subscriptionId: id(1),...input } },{ actor,config: configurations.supplements!,commandKey: key });
      assert.deepEqual(result,{ ok: false,code: 'starter_subscription_resize_unconfigured',status: 409 });
      const calls = f.calls.slice(offset);
      if (operation === 'subscription.preview') assert.deepEqual(calls.map(({ sql }) => editorStep(sql)), ['ownership']);
      else assertApplySteps(calls, key, ['receipt','ownership','ROLLBACK']);
    }
  }
  assert.equal(f.releases(),4);
});
test('browser-supplied identity or quoted evidence is rejected by the route/package schema',async () => {
  const f = fixture(),context = { actor,config: configurations.supplements!,commandKey: 'editor-test-123456' };
  assert.deepEqual(await f.actions['subscription.preview']!({ actorId: id(9),request: { subscriptionId: id(1) } },context),{ ok: false,code: 'starter_input_invalid',status: 400 });
  const result = await f.actions['subscription.preview']!({ request: { subscriptionId: id(1),planDays: 28,base: [{ variantId: id(4),qty: 6 }],currentTotal: { amountMinor: 1,currency: 'XTS' } } },context);
  assert.deepEqual(result,{ ok: false,code: 'subscription_reprice_invalid_request',status: 400 });
  assert.equal(f.calls.length,2); assert.ok(f.calls.every(call => call.sql.includes('SELECT s.configured_offer_version')));
});

test('a classic dispatch racing opt-in rechecks the offer under the same transaction lock before pricing',async () => {
  const calls: string[] = [];
  const db = { release() {},async query(sql: string) {
    calls.push(sql);
    if (sql === 'BEGIN' || sql === 'ROLLBACK') return { rows: [] };
    if (sql.includes('SELECT s.configured_offer_version')) return { rows: [{ configured_offer_version: sql.includes('FOR UPDATE OF s') ? 'sized.v1' : 'classic' }] };
    throw new Error('must_not_quote_a_changed_offer');
  } };
  const actions = composeSubscriptionEditors({ async connect() { return db; } } as unknown as Pool);
  const result = await actions['subscription.preview']!({ request: { subscriptionId: id(1),planDays: 28,base: [{ variantId: id(4),qty: 6 }] } },
    { actor,config: configurations.supplements!,commandKey: 'editor-race-123456' });
  assert.deepEqual(result,{ ok: false,code: 'subscription_reprice_configured_offer_action_mismatch',status: 400 });
  assert.equal(calls.at(-1),'ROLLBACK'); assert.ok(calls.some(sql => sql.includes('FOR UPDATE OF s')));
});
test('the mounted HTTP action preserves the named resize status and requires a session',async () => {
  const f = fixture(),server = createApplication({ actions: f.actions,close: async () => {},
    authenticate: async incoming => incoming.headers.cookie === 'fixture-session=customer' ? actor : { customerRef: null,operatorRef: null } });
  await new Promise<void>(resolve => server.listen(0,'127.0.0.1',resolve));
  const address = server.address(); if (!address || typeof address === 'string') throw new Error('fixture_listener_required');
  const call = (operation: Operation,session: boolean) => new Promise<{ status: number; body: { code: string } }>((resolve,reject) => {
    const input = JSON.stringify({ request: { subscriptionId: id(1),action: 'update_plan_length',planDays: 14 } });
    const outgoing = request({ hostname: '127.0.0.1',port: address.port,path: `/api/actions/${operation}`,method: 'POST',
      headers: { Host: '127.0.0.1:4319',Origin: 'http://127.0.0.1:4319','Content-Type': 'application/json','X-Starter-Request': '1',
        'Idempotency-Key': 'editor-http-123456',...(session ? { Cookie: 'fixture-session=customer' } : {}) } },response => {
      let result = ''; response.on('data',chunk => { result += chunk; }); response.on('end',() => resolve({ status: response.statusCode!,body: JSON.parse(result) }));
    });
    outgoing.on('error',reject); outgoing.end(input);
  });
  try {
    for (const operation of ['subscription.preview','subscription.command'] as const) {
      assert.equal((await call(operation,false)).body.code,'customer_session_required');
    }
    assert.equal(f.calls.length,0);
    assert.equal(f.releases(),0);
    for (const operation of ['subscription.preview','subscription.command'] as const) {
      const result = await call(operation,true); assert.equal(result.status,409); assert.equal(result.body.code,'starter_subscription_resize_unconfigured');
    }
    assert.equal(editorStep(f.calls[0]!.sql), 'ownership');
    assertApplySteps(f.calls.slice(1), 'editor-http-123456', ['receipt','ownership','ROLLBACK']);
  } finally { await new Promise<void>((resolve,reject) => server.close(error => error ? reject(error) : resolve())); }
});


test('the composed command retains editor and care ownership checks without falling through',async () => {
  const f = fixture(false), careCalls: EditorCall[] = [];
  const query = async (sql: string,values: unknown[]) => {
    careCalls.push({ sql,values });
    assert.ok(sql.startsWith('SELECT s.id FROM public.subscriptions'));
    return { rows: [] };
  };
  const command = composeSubscriptionCommands({ ...f.pool,query } as unknown as Pool);
  const context = { actor,config: configurations.supplements!,commandKey: 'composed-command-123456' };
  assert.deepEqual(await command({ request: { subscriptionId: id(1),action: 'update_plan_length',planDays: 14 } },context),
    { ok: false,code: 'subscription_command_forbidden',status: 403 });
  assertApplySteps(f.calls, context.commandKey, ['ROLLBACK']);
  assert.equal(f.releases(),1);
  assert.equal(careCalls.length,0);
  assert.deepEqual(await command({ subscriptionRef: id(1),action: 'pause',pausePreset: '2_weeks' },context),
    { ok: false,code: 'starter_subscription_not_found' });
  assert.equal(careCalls.length,1);
  assert.deepEqual(careCalls[0]!.values,[id(1),id(2),id(3)]);
  assertApplySteps(f.calls, context.commandKey, ['ROLLBACK']);
  for (const input of [{ request: {} },{ action: 'pause',subscriptionRef: id(1) }]) {
    assert.equal((await command(input,{ ...context,actor: { customerRef: null,operatorRef: null } })).ok,false);
  }
  assertApplySteps(f.calls, context.commandKey, ['ROLLBACK']);
  assert.equal(careCalls.length,1);
  assert.equal(f.releases(),1);
});

for (const capturedAmountBasis of ['provider_capture_v1', undefined] as const) {
  test(`portable renewal preserves prototype readback fields with ${capturedAmountBasis ?? 'undefined basis'}`, async () => {
    const at = '2099-01-01T12:00:00.000Z', recordedAt = '2099-01-01T12:00:00.000000Z';
    const money = { amountMinor: 200, currency: 'XXX' }, provider = 'fixture-card';
    const request = { ...money, settlementIntentId: id(10), orderId: id(11), subscriptionId: id(12), externalAttemptRef: 'pi_fixture' };
    const codec = createNativeRenewalCodec();
    const cycleSnapshot = codec.encode(codec.freeze({
      subscription_id: request.subscriptionId, client_id: id(13), cadence_days: 28, next_cycle_number: 1,
      activation_cycle_id: id(14), activation_cycle_paid: true, paid_cycle_count: 1, template_version: 1,
      currency_code: money.currency, stock_source_key: 'fixture', settlement_channel_key: provider,
      authorization_ref: 'fixture', unattended_charge_authorized_at: at,
      purchase_facts: { templateId: 'fixture', shippingAmountMinor: 0 },
      lines: [{ lineOrdinal: 1, sku: 'FIXTURE', quantity: 1, unitAmountMinor: money.amountMinor }],
    }, { subscriptionId: request.subscriptionId, scheduledAt: at, scheduledInstant: Date.parse(at) }));
    const evidence: unknown[] = [], applied: unknown[] = [];
    const executor = { async query(sql: string, values?: unknown[]) {
      if (sql.includes('JOIN public.subscription_renewal_operations op')) return { rows: [{
        id: id(15), order_id: request.orderId, subscription_id: request.subscriptionId, amount_minor: money.amountMinor,
        currency_code: money.currency, operation_fingerprint: 'a'.repeat(64), cycle_snapshot: cycleSnapshot,
      }] };
      if (sql.includes('public.payment_provider_attempt_read(')) return { rows: [{ response: {
        ...money, orderId: request.orderId, intentStatus: 'processing', settlementStatus: applied.length ? 'settled' : 'created',
        requestPayload: {}, responsePayload: {}, paymentAttempt: { id: id(16), paymentIntentId: request.settlementIntentId,
          paymentId: id(17), provider, status: 'processing', providerAttemptId: request.externalAttemptRef,
          providerSessionId: request.externalAttemptRef, idempotencyKey: 'fixture' },
      } }] };
      if (sql.includes('public.commerce_payment_control_record_reconciliation(')) {
        evidence.push(JSON.parse(String(values?.[9])));
        return { rows: [{ response: { paymentReconciliation: { id: id(18) } } }] };
      }
      if (sql.includes('public.commerce_payment_control_apply_reconciliation_result(')) {
        applied.push(JSON.parse(String(values?.[13])));
        return { rows: [{ response: { paymentReconciliationApply: { paymentReconciliation: { id: id(18) },
          correctionStatus: 'corrected', replayed: false, paymentResult: { orderId: request.orderId,
            paymentIntentId: request.settlementIntentId, paymentAttemptId: id(16), paymentId: id(17),
            status: 'succeeded', kind: 'applied', replayed: false } } } }] };
      }
      throw new Error('unexpected_portable_renewal_query');
    } };
    const unavailable = () => { throw new Error('unexpected_portable_renewal_call'); };
    const adapter: PaymentAdapter = {
      capabilities: {
        providerKind: provider, supportedCurrencies: [money.currency], captureFlows: [],
        requiresStoredMandateEvidence: false, assessMandate: unavailable, unattendedChargeFlow: 'off_session_payment',
        payerContext: { requiresPayerBlock: false, customerRefFallsBackToContactEmail: false },
        methodHealth: { requiresCustomerRef: true, requiredMethodKind: null, requiresPayerContact: false },
        terminalOutcomeReporting: { kind: 'status_field', silenceBecomesSuspectAfterMinutes: 15 },
        mandateUpsertIsSubscriptionScoped: false, unattended: 'unsupported', readback: 'supported',
        close: 'unsupported', exactAbsence: 'unsupported', refundObservation: 'unsupported',
        refundCreate: 'unsupported', authorizationCaptureSplit: 'unsupported',
      },
      attemptPort: { validateInput: unavailable, execute: unavailable },
      verifyPort: { verifyAndNormalize: unavailable },
      readbackPort: { async readPayment({ identity, expectedMoney, purpose }) {
        const readback = new class {
          readonly kind = 'succeeded' as const;
          readonly identity = identity;
          readonly expectedMoney = expectedMoney;
          readonly purpose = purpose;
          readonly capturedAmountBasis = capturedAmountBasis;
          get observedMoney() { return money; }
          get providerOccurredAt() { return at; }
        }();
        assert.equal(Object.hasOwn(readback, 'observedMoney'), false);
        assert.equal(Object.hasOwn(readback, 'providerOccurredAt'), false);
        return readback;
      } },
    };
    const composition = composeStripePortableRail({
      enabled: true, mode: 'test', executor, withTransaction: unavailable, adapter,
      searchPaymentIntentsByMetadata: unavailable, ensureCustomer: unavailable,
      resolveMethodOwner: unavailable, resolveSavedMethodOwner: unavailable,
      retry: { readFrozenMandate: unavailable, retryInput: unavailable },
      failureTemplate: 'fixture-failure', recoveredTemplate: 'fixture-recovered', recoveryPath: '/fixture', now: () => at,
    });
    const result = await composition.subscriptionPorts.paymentRails.resolve(provider)!.readOutcome(request);
    const historical = { observedMoney: money, providerOccurredAt: recordedAt };
    assert.deepEqual(evidence, [historical]);
    assert.deepEqual(applied, capturedAmountBasis ? [{ ...historical, capturedAmountBasis }] : []);
    assert.equal(result.status, capturedAmountBasis ? 'succeeded' : 'unknown');
  });
}

test('net_fixed active subscription reprice guard uses acceptedQuoteHash and refuses unaccepted or operator applies with 403', async () => {
  const config = configurations.supplements!;
  for (const [commandKey, who, acceptedQuoteHash] of [
    ['reprice-case-one-0000',actor,undefined],
    ['reprice-case-two-0000',{ ...actor,operatorRef: id(9) },'a'.repeat(64)],
  ] as const) {
    const f = fixture(true, 'net_fixed');
    const result = await f.actions['subscription.command']!(
      { request: { subscriptionId: id(1), planDays: 30, base: [{ variantId: id(4), qty: 1 }],
        ...(acceptedQuoteHash ? { acceptedQuoteHash } : {}) } },
      { actor: who, config, commandKey },
    );
    assert.deepEqual(result, { ok: false, code: 'subscription_active_reprice_forbidden', status: 403 });
    assertApplySteps(f.calls, commandKey, ['receipt','ownership','pricing terms','ROLLBACK']);
  }

  const f = fixture(true, 'net_fixed'), commandKey = 'reprice-case-three-00';
  const input = { planDays: 30, base: [{ variantId: id(4), qty: 1 }], acceptedQuoteHash: 'a'.repeat(64) };
  const request = { subscriptionId: id(1), ...input };
  const result = await f.actions['subscription.command']!({ request }, { actor, config, commandKey });
  // The accepted request reaches repricing under lock. This fixture has no retained group price.
  assert.deepEqual(result, { ok: false, code: 'subscription_reprice_current_package_unpriceable', status: 400 });
  assertApplySteps(f.calls, commandKey, ['receipt','ownership','pricing terms','ownership','command key','locked package ownership',
    'package receipt','group pricing','ROLLBACK']);
  const payload = { ...input, addons: [] };
  assert.deepEqual(f.calls.find(call => editorStep(call.sql) === 'package receipt')!.values, [id(2),id(1),id(3),payload,commandKey]);

  const completed = { status: 'applied' as const, subscriptionId: id(1), action: 'update_package_template',
    subscriptionStatus: 'active', nextCycleAt: null, templateVersion: 2, eventId: id(5) };
  const replay = fixture(true, 'net_fixed', completed);
  assert.deepEqual(await replay.actions['subscription.command']!({ request }, { actor, config, commandKey }),
    { ok: true, value: { ...completed, status: 'replayed', originalStatus: 'applied' } });
  assertApplySteps(replay.calls, commandKey, ['receipt','COMMIT']);
  assert.deepEqual(JSON.parse(String(replay.calls[3]!.values?.[4])), [{ clientId: id(2), subscriptionId: id(1), action: completed.action, payload }]);
});
